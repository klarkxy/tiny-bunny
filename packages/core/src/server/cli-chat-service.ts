import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { QuestionnaireStatus } from '@mavis/protocol/local';
import type {
  CoreCliGoalState,
  CoreExecuteCommandInput,
  CoreUpdateSessionInput,
} from '@tiny-bunny/core-contract';
import type {
  ChatMessage,
  CliBtwInput,
  CliBtwResult,
  CliChatFlag,
  CliChatFlagState,
  CliChatSendInput,
  CliCommandResult,
  CliGoal,
  CliGoalInput,
  CliGoalPatch,
  CliPlanState,
  CliRewindPreview,
  CliRewindResult,
  CliSession,
  CliSessionForkInput,
  CliSessionList,
  CliSessionListQuery,
  CliSessionRewindInput,
  CliSessionTree,
  CliSlashCommand,
  CliUsageSummary,
  CliUsageTotals,
  CompactionInput,
  CompactionResult,
  ConversationId,
  SendConversationInput,
  SendConversationResult,
} from '@tiny-bunny/shared-contract';
import type { TinyBunnyRuntimeHost } from '../runtime-host.js';
import { HttpError } from './validation.js';

const SESSION_HANDLE_PREFIX = 'session:';
const REWIND_PREVIEW_TTL_MS = 2 * 60_000;
const MAX_REWIND_PREVIEWS = 50;
const MAX_BTW_RECORDS = 100;
const MAX_ACTIVE_BTW_RECORDS = 32;
const BTW_SIDE_SESSION_PURPOSE = 'peek_btw_session';
const SAFE_HANDLE_RE = /^session:[a-f0-9]{16}$/u;
const SAFE_MINIAPP_CONV_RE = /^miniapp:[A-Za-z0-9._-]{1,128}$/u;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/** 8 TUI internal commands — excluded from default slash completion and never allowed to bypass confirmation. */
const INTERNAL_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'archive',
  'config',
  'decision',
  'allow',
  'always',
  'deny',
  'permissions',
  'stop',
]);

export interface SendConversationRuntimeExtras {
  readonly clientIntent?: 'plan-entry' | 'plan-exit';
  readonly reviewRequest?: { readonly scope: string };
  readonly promptPrefix?: string;
}

export interface CliChatServiceDeps {
  readonly dataDir: string;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly getBunnyMainSessionId: () => string | undefined;
  readonly getBunnyAgentName: () => string;
  readonly isHiddenRuntimeSessionId: (runtimeSessionId: string) => boolean;
  readonly resolveConversationRuntimeSessionId: (
    conversationId: string,
  ) => Promise<
    { readonly sessionId: string; readonly agentName: string } | undefined
  >;
  readonly isConversationBusy: (conversationId: string) => boolean;
  readonly getConversationQueueCount: (conversationId: string) => number;
  readonly isMiniMaxSignedIn: () => boolean;
  readonly sendConversationMessage: (
    conversationId: string,
    input: SendConversationInput,
    extras?: SendConversationRuntimeExtras,
  ) => Promise<SendConversationResult>;
  readonly compactConversation: (
    conversationId: string,
    input: CompactionInput,
  ) => Promise<CompactionResult>;
  readonly getConversationMessages: (
    conversationId: string,
  ) => readonly ChatMessage[];
  readonly resolveConversationSkillScope?: (
    conversationId: string,
  ) => Promise<
    { readonly agentName?: string; readonly workspaceDir?: string } | undefined
  >;
}

interface PersistedSessionHandlesFile {
  version: 1;
  /** Maps opaque public handle `session:<16hex>` -> runtime sessionId. */
  handleToRuntime: Record<string, string>;
}

interface PersistedChatFlagsFile {
  version: 1;
  ptc: {
    configured: boolean;
    explicit: boolean;
    pendingSync: boolean;
  };
  promptSuggestion: {
    configured: boolean;
    explicit: boolean;
    pendingSync: boolean;
  };
}

interface StoredRewindPreview {
  readonly previewId: string;
  readonly sessionHandle: string;
  readonly runtimeSessionId: string;
  readonly messageId: string;
  readonly includeFileChanges: boolean;
  readonly expectedSessionRevision: string;
  readonly hasConflicts: boolean;
  readonly unsupported: boolean;
  readonly expiresAtMs: number;
}

interface StoredBtwRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly promptText: string;
  state: CliBtwResult['state'];
  text?: string;
  readonly createdAtMs: number;
}

function writeJsonAtomic(filePath: string, data: unknown, mode?: number): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, payload, {
      encoding: 'utf8',
      ...(mode ? { mode } : {}),
    });
    let lastError: unknown;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        renameSync(tempPath, filePath);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (
          attempt < 5 &&
          (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        ) {
          const until = Date.now() + 20 * attempt;
          while (Date.now() < until) {
            // brief backoff for Windows file lock
          }
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function toIsoTimestamp(ms?: number): string {
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
    return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

function sanitizeFileLabel(rawPath: string): string {
  const trimmed = rawPath.trim().replaceAll('\\', '/');
  if (!trimmed) return 'file';
  // Never leak absolute host paths, drive letters, or home directories to Shell UI.
  const base = path.posix.basename(trimmed);
  const parent = path.posix.basename(path.posix.dirname(trimmed));
  if (
    parent &&
    parent !== '.' &&
    parent !== '/' &&
    !/^[A-Za-z]:$/u.test(parent)
  ) {
    return `${parent}/${base}`;
  }
  return base || 'file';
}

function mapGoalState(rawStatus: unknown): CliGoal['state'] {
  switch (rawStatus) {
    case 'active':
      return 'active';
    case 'paused':
    case 'blocked':
      return 'paused';
    case 'complete':
    case 'completed':
      return 'completed';
    case 'budget_limited':
    case 'usage_limited':
      return 'budget-exhausted';
    default:
      return 'active';
  }
}

function mapRawGoal(raw: Record<string, unknown>): CliGoal {
  const id =
    typeof raw.goalId === 'string' && raw.goalId.trim()
      ? raw.goalId.trim()
      : 'goal';
  const objective = typeof raw.objective === 'string' ? raw.objective : '';
  const state = mapGoalState(raw.status);
  const tokenBudget =
    typeof raw.tokenBudget === 'number' &&
    Number.isFinite(raw.tokenBudget) &&
    raw.tokenBudget > 0
      ? Math.floor(raw.tokenBudget)
      : undefined;
  const tokensUsed =
    typeof raw.tokensUsed === 'number' &&
    Number.isFinite(raw.tokensUsed) &&
    raw.tokensUsed >= 0
      ? Math.floor(raw.tokensUsed)
      : undefined;
  return {
    id,
    objective,
    state,
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
  };
}

function splitQualifiedModel(rawModel?: string): {
  providerId: string;
  modelId: string;
} {
  const trimmed = rawModel?.trim() ?? '';
  if (!trimmed) return { providerId: 'unknown', modelId: 'unknown' };
  const slash = trimmed.indexOf('/');
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      providerId: trimmed.slice(0, slash).trim(),
      modelId: trimmed.slice(slash + 1).trim(),
    };
  }
  return { providerId: 'default', modelId: trimmed };
}

function extractOutputTokensPerSecond(
  rows: readonly Record<string, unknown>[],
): number | undefined {
  let totalOutputTokens = 0;
  let totalDurationSec = 0;
  for (const row of rows) {
    const out = typeof row.outputTokens === 'number' ? row.outputTokens : 0;
    if (out <= 0 || typeof row.rawJson !== 'string' || !row.rawJson.trim())
      continue;
    try {
      const parsed = JSON.parse(row.rawJson) as Record<string, unknown>;
      const durationMs =
        typeof parsed.durationMs === 'number'
          ? parsed.durationMs
          : typeof parsed.elapsedMs === 'number'
            ? parsed.elapsedMs
            : typeof parsed.latencyMs === 'number'
              ? parsed.latencyMs
              : undefined;
      if (durationMs && Number.isFinite(durationMs) && durationMs > 0) {
        totalOutputTokens += out;
        totalDurationSec += durationMs / 1000;
      }
    } catch {
      // ignore unparseable rawJson
    }
  }
  if (totalDurationSec <= 0 || totalOutputTokens <= 0) return undefined;
  return Math.round((totalOutputTokens / totalDurationSec) * 10) / 10;
}

function mapRuntimeError(error: unknown, fallbackMessage: string): HttpError {
  if (error instanceof HttpError) return error;
  const status =
    typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : typeof (error as { statusCode?: unknown })?.statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
  const code =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code
      : typeof (error as { key?: unknown })?.key === 'string'
        ? (error as { key: string }).key
        : undefined;
  const message =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : fallbackMessage;
  if (status === 400)
    return new HttpError(400, code || 'VALIDATION_ERROR', message);
  if (status === 403) return new HttpError(403, code || 'FORBIDDEN', message);
  if (status === 404) return new HttpError(404, code || 'NOT_FOUND', message);
  if (status === 409) return new HttpError(409, code || 'CONFLICT', message);
  if (status === 501)
    return new HttpError(501, code || 'NOT_SUPPORTED', message);
  if (status === 503)
    return new HttpError(503, code || 'RUNTIME_UNAVAILABLE', message);
  return new HttpError(502, code || 'RUNTIME_ERROR', message);
}

function formatReviewPromptPrefix(
  review: NonNullable<CliChatSendInput['reviewRequest']>,
): string {
  switch (review.kind) {
    case 'uncommitted':
      return review.includeUntracked
        ? '[Code Review Request: uncommitted changes including untracked files]'
        : '[Code Review Request: uncommitted tracked changes only (excluding untracked files)]';
    case 'base':
      return `[Code Review Request: diff against base ref "${review.ref}"]`;
    case 'commit':
      return `[Code Review Request: inspect commit "${review.ref}"]`;
    case 'custom':
      return `[Code Review Request: ${review.instructions}]`;
  }
}

function normalizeP1ConversationId(raw: string): ConversationId {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'conversationId must not be empty.',
    );
  }
  if (trimmed === 'bunny') return 'bunny';
  if (SAFE_MINIAPP_CONV_RE.test(trimmed)) {
    const appId = trimmed.slice('miniapp:'.length);
    if (FORBIDDEN_KEYS.has(appId)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid conversationId "${raw}".`,
      );
    }
    return trimmed;
  }
  if (SAFE_HANDLE_RE.test(trimmed)) return trimmed;
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    `Invalid conversationId "${raw}".`,
  );
}

function mapUpstreamMessages(
  rawMessages: readonly Record<string, unknown>[],
): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let idx = 0; idx < rawMessages.length; idx += 1) {
    const m = rawMessages[idx];
    const role = typeof m.role === 'string' ? m.role : '';
    if (role !== 'user' && role !== 'assistant') continue;
    const id =
      typeof m.msgId === 'string' && m.msgId.trim()
        ? m.msgId.trim()
        : typeof m.id === 'string' && m.id.trim()
          ? m.id.trim()
          : `msg-${idx}`;
    const at = toIsoTimestamp(
      typeof m.timestamp === 'number' ? m.timestamp : undefined,
    );
    const text =
      typeof m.editContent === 'string' && role === 'user'
        ? m.editContent
        : typeof m.msgContent === 'string'
          ? m.msgContent
          : '';
    if (role === 'user') {
      out.push({
        id,
        at,
        kind: 'user',
        text,
        attachments: [],
        folders: [],
      });
    } else {
      out.push({
        id,
        at,
        kind: 'assistant',
        phase: 'final',
        text,
        artifacts: [],
      });
    }
  }
  return out;
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

export class CliChatService {
  private readonly deps: CliChatServiceDeps;
  private readonly handlesFilePath: string;
  private readonly flagsFilePath: string;
  private handleToRuntime = new Map<string, string>();
  private runtimeToHandle = new Map<string, string>();
  private flagsState: PersistedChatFlagsFile;
  /** Effective PTC value observed when the live runtime booted (changes apply on next-context). */
  private runtimeBootPtcEffective?: boolean;
  private readonly planActiveByConversation = new Map<string, boolean>();
  private readonly rewindPreviews = new Map<string, StoredRewindPreview>();
  private readonly btwById = new Map<string, StoredBtwRecord>();
  private readonly btwByRequestKey = new Map<string, string>();
  private readonly sessionWriteLocks = new Map<string, Promise<void>>();
  private flagMutationChain: Promise<void> = Promise.resolve();

  constructor(deps: CliChatServiceDeps) {
    this.deps = deps;
    this.handlesFilePath = path.join(
      deps.dataDir,
      'private-chat-sessions.json',
    );
    this.flagsFilePath = path.join(deps.dataDir, 'private-chat-flags.json');
    this.loadPersistedHandles();
    this.flagsState = this.loadPersistedFlags();
  }

  private loadPersistedHandles(): void {
    if (!existsSync(this.handlesFilePath)) return;
    try {
      const parsed = JSON.parse(
        readFileSync(this.handlesFilePath, 'utf8'),
      ) as Partial<PersistedSessionHandlesFile>;
      if (
        parsed.handleToRuntime &&
        typeof parsed.handleToRuntime === 'object'
      ) {
        for (const [handle, runtimeId] of Object.entries(
          parsed.handleToRuntime,
        )) {
          if (
            !FORBIDDEN_KEYS.has(handle) &&
            SAFE_HANDLE_RE.test(handle) &&
            typeof runtimeId === 'string' &&
            runtimeId.trim().length > 0
          ) {
            this.handleToRuntime.set(handle, runtimeId.trim());
            this.runtimeToHandle.set(runtimeId.trim(), handle);
          }
        }
      }
    } catch {
      // Ignore corrupt handle map; fresh handles are deterministic per (dataDir, runtimeSessionId).
    }
  }

  private persistHandles(): void {
    const obj: Record<string, string> = {};
    for (const [handle, runtimeId] of this.handleToRuntime.entries()) {
      obj[handle] = runtimeId;
    }
    writeJsonAtomic(
      this.handlesFilePath,
      { version: 1, handleToRuntime: obj },
      0o600,
    );
  }

  private issueHandleForRuntimeSession(
    runtimeSessionId: string,
  ): ConversationId {
    const existing = this.runtimeToHandle.get(runtimeSessionId);
    if (existing) return existing;
    const digest = createHash('sha256')
      .update(`${this.deps.dataDir}|${runtimeSessionId}`)
      .digest('hex')
      .slice(0, 16);
    const handle = `${SESSION_HANDLE_PREFIX}${digest}`;
    this.handleToRuntime.set(handle, runtimeSessionId);
    this.runtimeToHandle.set(runtimeSessionId, handle);
    this.persistHandles();
    return handle;
  }

  toPublicSessionHandle(runtimeSessionId: string): ConversationId | undefined {
    const trimmed = runtimeSessionId.trim();
    if (!trimmed) return undefined;
    const bunnyId = this.deps.getBunnyMainSessionId();
    if (bunnyId && trimmed === bunnyId) return 'bunny';
    if (this.deps.isHiddenRuntimeSessionId(trimmed)) return undefined;
    return this.issueHandleForRuntimeSession(trimmed);
  }

  resolveVisibleSessionForExtensions(rawHandle: string):
    | {
        readonly handle: ConversationId;
        readonly runtimeSessionId: string;
      }
    | undefined {
    const trimmed = rawHandle.trim();
    if (!SAFE_HANDLE_RE.test(trimmed)) return undefined;
    const runtimeSessionId = this.handleToRuntime.get(trimmed);
    if (
      !runtimeSessionId ||
      this.deps.isHiddenRuntimeSessionId(runtimeSessionId)
    ) {
      return undefined;
    }
    return { handle: trimmed, runtimeSessionId };
  }

  private resolveVisibleSessionHandle(rawHandle: string): {
    readonly handle: ConversationId;
    readonly runtimeSessionId: string;
  } {
    const trimmed = rawHandle.trim();
    if (!SAFE_HANDLE_RE.test(trimmed)) {
      throw new HttpError(
        404,
        'SESSION_NOT_FOUND',
        `Visible session "${rawHandle}" was not found.`,
      );
    }
    const runtimeSessionId = this.handleToRuntime.get(trimmed);
    if (
      !runtimeSessionId ||
      this.deps.isHiddenRuntimeSessionId(runtimeSessionId)
    ) {
      throw new HttpError(
        404,
        'SESSION_NOT_FOUND',
        `Visible session "${rawHandle}" was not found.`,
      );
    }
    return { handle: trimmed, runtimeSessionId };
  }

  isVisibleSessionRecord(raw: Record<string, unknown>): boolean {
    return this.isSessionVisible(raw);
  }

  private isSessionVisible(raw: Record<string, unknown>): boolean {
    const sessionId =
      typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
    if (!sessionId) return false;
    if (this.deps.isHiddenRuntimeSessionId(sessionId)) return false;
    if (raw.visibility === 'hidden') return false;
    const purpose = typeof raw.purpose === 'string' ? raw.purpose : '';
    if (
      purpose === BTW_SIDE_SESSION_PURPOSE ||
      purpose.startsWith('peek_') ||
      purpose.startsWith('miniapp') ||
      purpose === 'bunny_root'
    ) {
      return false;
    }
    const agentName = typeof raw.agentName === 'string' ? raw.agentName : '';
    if (agentName.startsWith('app-')) return false;
    const sessionKind = raw.sessionKind;
    if (
      sessionKind === 'subagent' ||
      sessionKind === 'worker' ||
      sessionKind === 'background'
    ) {
      return false;
    }
    return true;
  }

  private mapVisibleSession(
    raw: Record<string, unknown>,
  ): CliSession | undefined {
    if (!this.isSessionVisible(raw)) return undefined;
    const runtimeSessionId = String(raw.sessionId).trim();
    const handle = this.issueHandleForRuntimeSession(runtimeSessionId);
    const title =
      typeof raw.title === 'string' && raw.title.trim()
        ? raw.title.trim()
        : '未命名对话';
    const updatedAt = toIsoTimestamp(
      typeof raw.updatedAt === 'number'
        ? raw.updatedAt
        : typeof raw.createdAt === 'number'
          ? raw.createdAt
          : undefined,
    );
    return {
      id: handle,
      title,
      updatedAt,
      archived: raw.archived === true,
    };
  }

  private loadPersistedFlags(): PersistedChatFlagsFile {
    const fallback: PersistedChatFlagsFile = {
      version: 1,
      ptc: { configured: true, explicit: false, pendingSync: false },
      promptSuggestion: {
        configured: false,
        explicit: false,
        pendingSync: false,
      },
    };
    if (!existsSync(this.flagsFilePath)) return fallback;
    try {
      const parsed = JSON.parse(
        readFileSync(this.flagsFilePath, 'utf8'),
      ) as Partial<PersistedChatFlagsFile>;
      return {
        version: 1,
        ptc: {
          configured:
            typeof parsed.ptc?.configured === 'boolean'
              ? parsed.ptc.configured
              : true,
          explicit: parsed.ptc?.explicit === true,
          pendingSync: parsed.ptc?.pendingSync === true,
        },
        promptSuggestion: {
          configured:
            typeof parsed.promptSuggestion?.configured === 'boolean'
              ? parsed.promptSuggestion.configured
              : false,
          explicit: parsed.promptSuggestion?.explicit === true,
          pendingSync: parsed.promptSuggestion?.pendingSync === true,
        },
      };
    } catch {
      return fallback;
    }
  }

  private commitFlags(next: PersistedChatFlagsFile): void {
    writeJsonAtomic(this.flagsFilePath, next, 0o600);
    this.flagsState = next;
  }

  getPersistedPtcEnabled(): boolean | undefined {
    return this.flagsState.ptc.explicit
      ? this.flagsState.ptc.configured
      : undefined;
  }

  getPersistedPromptSuggestionEnabled(): boolean | undefined {
    return this.flagsState.promptSuggestion.explicit
      ? this.flagsState.promptSuggestion.configured
      : undefined;
  }

  async syncPersistedFlagsToLiveHost(
    host: TinyBunnyRuntimeHost,
  ): Promise<void> {
    if (this.flagsState.ptc.explicit || this.flagsState.ptc.pendingSync) {
      let livePtc: boolean | undefined;
      try {
        const readVal = await host.cliService.getPtcEnabled();
        if (typeof readVal === 'boolean') livePtc = readVal;
      } catch {
        // Proceed to reconcile below.
      }
      if (
        livePtc !== this.flagsState.ptc.configured ||
        this.flagsState.ptc.pendingSync
      ) {
        try {
          const applied = await host.cliService.setPtcEnabled(
            this.flagsState.ptc.configured,
          );
          const nextConfigured =
            typeof applied === 'boolean'
              ? applied
              : this.flagsState.ptc.configured;
          if (
            this.flagsState.ptc.pendingSync ||
            nextConfigured !== this.flagsState.ptc.configured ||
            !this.flagsState.ptc.explicit
          ) {
            this.commitFlags({
              ...this.flagsState,
              ptc: {
                configured: nextConfigured,
                explicit: true,
                pendingSync: false,
              },
            });
          }
        } catch {
          if (!this.flagsState.ptc.pendingSync) {
            try {
              this.commitFlags({
                ...this.flagsState,
                ptc: {
                  ...this.flagsState.ptc,
                  pendingSync: true,
                },
              });
            } catch {
              // Best-effort flag marker update.
            }
          }
        }
      }
    }

    if (
      this.flagsState.promptSuggestion.explicit ||
      this.flagsState.promptSuggestion.pendingSync
    ) {
      let liveSugg: boolean | undefined;
      try {
        const readVal = await host.cliService.getPromptSuggestionEnabled();
        if (typeof readVal === 'boolean') liveSugg = readVal;
      } catch {
        // Proceed to reconcile below.
      }
      if (
        liveSugg !== this.flagsState.promptSuggestion.configured ||
        this.flagsState.promptSuggestion.pendingSync
      ) {
        try {
          const applied = await host.cliService.setPromptSuggestionEnabled(
            this.flagsState.promptSuggestion.configured,
          );
          const nextConfigured =
            typeof applied === 'boolean'
              ? applied
              : this.flagsState.promptSuggestion.configured;
          if (
            this.flagsState.promptSuggestion.pendingSync ||
            nextConfigured !== this.flagsState.promptSuggestion.configured ||
            !this.flagsState.promptSuggestion.explicit
          ) {
            this.commitFlags({
              ...this.flagsState,
              promptSuggestion: {
                configured: nextConfigured,
                explicit: true,
                pendingSync: false,
              },
            });
          }
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (
            /cannot update config field\s+"promptSuggestion\.enabled"/iu.test(
              message,
            ) &&
            liveSugg === this.flagsState.promptSuggestion.configured
          ) {
            if (this.flagsState.promptSuggestion.pendingSync) {
              try {
                this.commitFlags({
                  ...this.flagsState,
                  promptSuggestion: {
                    ...this.flagsState.promptSuggestion,
                    pendingSync: false,
                  },
                });
              } catch {
                // Keep pendingSync=true for next boot.
              }
            }
          } else if (!this.flagsState.promptSuggestion.pendingSync) {
            try {
              this.commitFlags({
                ...this.flagsState,
                promptSuggestion: {
                  ...this.flagsState.promptSuggestion,
                  pendingSync: true,
                },
              });
            } catch {
              // Keep pendingSync=true for next boot.
            }
          }
        }
      }
    }

    try {
      const currentPtc = await host.cliService.getPtcEnabled();
      if (typeof currentPtc === 'boolean') {
        this.runtimeBootPtcEffective = currentPtc;
      }
    } catch {
      // ignore
    }
  }

  private async withSessionWriteLock<T>(
    sessionHandle: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.sessionWriteLocks.get(sessionHandle) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = previous.then(
      () => gate,
      () => gate,
    );
    this.sessionWriteLocks.set(sessionHandle, nextChain);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionWriteLocks.get(sessionHandle) === nextChain) {
        this.sessionWriteLocks.delete(sessionHandle);
      }
    }
  }

  private async resolveTargetRuntimeSession(
    rawConversationId: string,
  ): Promise<{
    readonly conversationId: ConversationId;
    readonly sessionId?: string;
    readonly agentName: string;
  }> {
    const conversationId = normalizeP1ConversationId(rawConversationId);
    if (conversationId.startsWith(SESSION_HANDLE_PREFIX)) {
      const { runtimeSessionId } =
        this.resolveVisibleSessionHandle(conversationId);
      const host = this.deps.getLiveRuntimeHost();
      let agentName = this.deps.getBunnyAgentName();
      if (host) {
        try {
          const info = await host.cliService.getSession({
            id: runtimeSessionId,
          });
          if (
            info.session &&
            !this.isSessionVisible(
              info.session as unknown as Record<string, unknown>,
            )
          ) {
            throw new HttpError(
              404,
              'SESSION_NOT_FOUND',
              `Visible session "${conversationId}" was not found.`,
            );
          }
          if (info.session?.agentName) agentName = info.session.agentName;
        } catch (error) {
          if (error instanceof HttpError) throw error;
        }
      }
      return { conversationId, sessionId: runtimeSessionId, agentName };
    }
    const resolved =
      await this.deps.resolveConversationRuntimeSessionId(conversationId);
    return {
      conversationId,
      ...(resolved ? { sessionId: resolved.sessionId } : {}),
      agentName: resolved?.agentName ?? this.deps.getBunnyAgentName(),
    };
  }

  private async requireLiveHost(): Promise<TinyBunnyRuntimeHost> {
    const host =
      this.deps.getLiveRuntimeHost() ?? (await this.deps.ensureLiveRuntime());
    if (!host) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        'Live runtime is unavailable for this operation.',
      );
    }
    return host;
  }

  // ---------------------------------------------------------------------------
  // 1. Typed Send (Plan / Review) & Plan State
  // ---------------------------------------------------------------------------

  async send(
    rawConversationId: string,
    input: CliChatSendInput,
  ): Promise<SendConversationResult> {
    const conversationId = normalizeP1ConversationId(rawConversationId);
    if (input.clientIntent && input.reviewRequest) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'clientIntent and reviewRequest cannot both be set on the same send.',
      );
    }

    const extras: SendConversationRuntimeExtras = {
      ...(input.clientIntent ? { clientIntent: input.clientIntent.kind } : {}),
      ...(input.reviewRequest
        ? {
            reviewRequest: { scope: 'local_changes' },
            promptPrefix: formatReviewPromptPrefix(input.reviewRequest),
          }
        : {}),
    };

    if (conversationId.startsWith(SESSION_HANDLE_PREFIX)) {
      const { handle, runtimeSessionId } =
        this.resolveVisibleSessionHandle(conversationId);
      const host = await this.requireLiveHost();
      return this.withSessionWriteLock(handle, async () => {
        const baseText = input.text.trim();
        const content = extras.promptPrefix
          ? baseText
            ? `${extras.promptPrefix}\n\n${baseText}`
            : extras.promptPrefix
          : baseText;
        const opened = await host.cliService.sendMessage({
          id: runtimeSessionId,
          content,
          turnId: `sess-${randomUUID().slice(0, 8)}`,
          ...(extras.clientIntent ? { clientIntent: extras.clientIntent } : {}),
          ...(extras.reviewRequest
            ? { reviewRequest: extras.reviewRequest }
            : {}),
        });
        if (!opened.ok) {
          throw new HttpError(
            opened.status >= 400 ? opened.status : 502,
            opened.body.key || 'RUNTIME_ERROR',
            opened.body.message || 'Runtime rejected turn.',
          );
        }
        if (input.clientIntent) {
          this.planActiveByConversation.set(
            conversationId,
            input.clientIntent.kind === 'plan-entry',
          );
        }
        return {
          deliveryMode: 'send',
          requestId: input.requestId,
        };
      });
    }

    const result = await this.deps.sendConversationMessage(
      conversationId,
      {
        requestId: input.requestId,
        text: input.text,
        attachments: input.attachments,
        folders: input.folders,
        ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
      },
      extras,
    );
    if (input.clientIntent) {
      this.planActiveByConversation.set(
        conversationId,
        input.clientIntent.kind === 'plan-entry',
      );
    }
    return result;
  }

  async getPlan(rawConversationId: string): Promise<CliPlanState> {
    const target = await this.resolveTargetRuntimeSession(rawConversationId);
    const host = this.deps.getLiveRuntimeHost();
    if (!host) {
      return {
        available: false,
        active:
          this.planActiveByConversation.get(target.conversationId) === true,
      };
    }

    let available = false;
    try {
      available =
        host.cliService.getPlanModeCapabilities().entryEnabled === true;
    } catch {
      available = false;
    }

    let active =
      this.planActiveByConversation.get(target.conversationId) === true;
    let latestReview: CliPlanState['latestReview'];

    if (target.sessionId) {
      try {
        const sessionInfo = await host.cliService.getSession({
          id: target.sessionId,
        });
        const mode = (
          sessionInfo.session as { interactionMode?: unknown } | undefined
        )?.interactionMode;
        if (mode === 'plan') {
          active = true;
        } else if (mode === 'default') {
          active = false;
        }
      } catch {
        // Retain tracked state if session lookup fails.
      }
      try {
        const reviewResp = await host.cliService.getLatestPlanReview({
          name: target.agentName,
          sessionId: target.sessionId,
        });
        const req = reviewResp.request;
        if (req?.id) {
          const status: 'pending' | 'answered' | 'dismissed' =
            req.status === QuestionnaireStatus.Pending
              ? 'pending'
              : req.status === QuestionnaireStatus.Answered
                ? 'answered'
                : 'dismissed';
          latestReview = {
            requestId: req.id,
            status,
          };
        }
      } catch {
        // Optional latest plan review.
      }
    }

    return {
      available,
      active,
      ...(latestReview ? { latestReview } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Goal Lifecycle
  // ---------------------------------------------------------------------------

  async getGoal(rawConversationId: string): Promise<CoreCliGoalState> {
    const target = await this.resolveTargetRuntimeSession(rawConversationId);
    const host = this.deps.getLiveRuntimeHost();
    if (!host) {
      return { enabled: false };
    }
    let enabled = false;
    try {
      enabled = host.cliService.isGoalEnabled();
    } catch {
      return { enabled: false };
    }
    if (!enabled || !target.sessionId) {
      return { enabled };
    }
    try {
      const rawGoal = await host.cliService.getGoal(target.sessionId);
      if (!rawGoal) return { enabled: true };
      return {
        enabled: true,
        goal: mapRawGoal(rawGoal as unknown as Record<string, unknown>),
      };
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to load conversation goal.');
    }
  }

  async createGoal(
    rawConversationId: string,
    input: CliGoalInput,
  ): Promise<CliGoal> {
    const target = await this.resolveTargetRuntimeSession(rawConversationId);
    const host = await this.requireLiveHost();
    if (!host.cliService.isGoalEnabled()) {
      throw new HttpError(
        409,
        'GOAL_DISABLED',
        'Goals are not enabled in the current runtime.',
      );
    }
    if (!target.sessionId) {
      throw new HttpError(
        409,
        'SESSION_NOT_READY',
        'No active runtime session is bound to this conversation yet.',
      );
    }
    try {
      const created = await host.cliService.createGoal({
        sessionId: target.sessionId,
        objective: input.objective,
        ...(input.tokenBudget !== undefined
          ? { tokenBudget: input.tokenBudget }
          : {}),
      });
      return mapRawGoal(created as unknown as Record<string, unknown>);
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to create conversation goal.');
    }
  }

  async updateGoal(
    rawConversationId: string,
    goalId: string,
    patch: CliGoalPatch,
  ): Promise<CliGoal> {
    const target = await this.resolveTargetRuntimeSession(rawConversationId);
    const host = await this.requireLiveHost();
    if (!host.cliService.isGoalEnabled()) {
      throw new HttpError(
        409,
        'GOAL_DISABLED',
        'Goals are not enabled in the current runtime.',
      );
    }
    if (!target.sessionId) {
      throw new HttpError(
        404,
        'GOAL_NOT_FOUND',
        `Goal "${goalId}" was not found.`,
      );
    }
    const existing = await host.cliService
      .getGoal(target.sessionId)
      .catch(() => undefined);
    const existingId = (existing as { goalId?: unknown } | undefined)?.goalId;
    if (!existing || existingId !== goalId) {
      throw new HttpError(
        404,
        'GOAL_NOT_FOUND',
        `Goal "${goalId}" was not found.`,
      );
    }
    try {
      const updated = await host.cliService.patchGoal(target.sessionId, {
        ...(patch.objective !== undefined
          ? { objective: patch.objective }
          : {}),
        ...(patch.tokenBudget !== undefined
          ? { tokenBudget: patch.tokenBudget }
          : {}),
        ...(patch.state !== undefined ? { status: patch.state } : {}),
      });
      return mapRawGoal(updated as unknown as Record<string, unknown>);
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to update conversation goal.');
    }
  }

  async deleteGoal(rawConversationId: string, goalId: string): Promise<void> {
    const target = await this.resolveTargetRuntimeSession(rawConversationId);
    const host = await this.requireLiveHost();
    if (!host.cliService.isGoalEnabled()) {
      throw new HttpError(
        409,
        'GOAL_DISABLED',
        'Goals are not enabled in the current runtime.',
      );
    }
    if (!target.sessionId) {
      throw new HttpError(
        404,
        'GOAL_NOT_FOUND',
        `Goal "${goalId}" was not found.`,
      );
    }
    const existing = await host.cliService
      .getGoal(target.sessionId)
      .catch(() => undefined);
    const existingId = (existing as { goalId?: unknown } | undefined)?.goalId;
    if (!existing || existingId !== goalId) {
      throw new HttpError(
        404,
        'GOAL_NOT_FOUND',
        `Goal "${goalId}" was not found.`,
      );
    }
    try {
      await host.cliService.clearGoal(target.sessionId);
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to clear conversation goal.');
    }
  }

  // ---------------------------------------------------------------------------
  // 3. /usage Real Usage Summary (never fabricate costUsd: 0 when unpriced!)
  // ---------------------------------------------------------------------------

  async getUsage(rawConversationId: string): Promise<CliUsageSummary> {
    const target = await this.resolveTargetRuntimeSession(rawConversationId);
    const host = this.deps.getLiveRuntimeHost();
    if (!host || !target.sessionId) {
      return {
        totals: { inputTokens: 0, outputTokens: 0 },
        byModel: [],
      };
    }
    try {
      const [usageResp, summaryResp] = await Promise.all([
        host.cliService.getSessionUsage({ id: target.sessionId }),
        host.cliService
          .getSessionUsageSummary({ id: target.sessionId })
          .catch(() => undefined),
      ]);
      const rows = (usageResp.rows ?? []) as unknown as Record<
        string,
        unknown
      >[];
      const byModelMap = new Map<
        string,
        {
          providerId: string;
          modelId: string;
          inputTokens: number;
          outputTokens: number;
          cacheReadTokens: number;
          cacheWriteTokens: number;
          hasCacheRead: boolean;
          hasCacheWrite: boolean;
          costUsd: number;
          hasPricedCost: boolean;
        }
      >();

      let rowInputTotal = 0;
      let rowOutputTotal = 0;
      let rowCacheReadTotal = 0;
      let rowCacheWriteTotal = 0;
      let anyCacheRead = false;
      let anyCacheWrite = false;
      let rowCostTotal = 0;
      let anyPricedRow = false;

      for (const row of rows) {
        const inputTokens =
          typeof row.inputTokens === 'number' &&
          Number.isFinite(row.inputTokens)
            ? Math.max(0, Math.floor(row.inputTokens))
            : 0;
        const outputTokens =
          typeof row.outputTokens === 'number' &&
          Number.isFinite(row.outputTokens)
            ? Math.max(0, Math.floor(row.outputTokens))
            : 0;
        const cacheReadTokens =
          typeof row.cacheReadTokens === 'number' &&
          Number.isFinite(row.cacheReadTokens)
            ? Math.max(0, Math.floor(row.cacheReadTokens))
            : undefined;
        const cacheWriteTokens =
          typeof row.cacheWriteTokens === 'number' &&
          Number.isFinite(row.cacheWriteTokens)
            ? Math.max(0, Math.floor(row.cacheWriteTokens))
            : undefined;
        // Strict pricing honesty: treat costUsd as known ONLY when a positive finite dollar cost
        // is reported by the pricing engine; never turn missing/unpriced rows into $0.
        const rawCost =
          typeof row.costUsd === 'number' &&
          Number.isFinite(row.costUsd) &&
          row.costUsd > 0
            ? row.costUsd
            : undefined;

        rowInputTotal += inputTokens;
        rowOutputTotal += outputTokens;
        if (cacheReadTokens !== undefined) {
          rowCacheReadTotal += cacheReadTokens;
          anyCacheRead = true;
        }
        if (cacheWriteTokens !== undefined) {
          rowCacheWriteTotal += cacheWriteTokens;
          anyCacheWrite = true;
        }
        if (rawCost !== undefined) {
          rowCostTotal += rawCost;
          anyPricedRow = true;
        }

        const { providerId, modelId } = splitQualifiedModel(
          typeof row.model === 'string' ? row.model : undefined,
        );
        const key = `${providerId}/${modelId}`;
        const acc = byModelMap.get(key) ?? {
          providerId,
          modelId,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          hasCacheRead: false,
          hasCacheWrite: false,
          costUsd: 0,
          hasPricedCost: false,
        };
        acc.inputTokens += inputTokens;
        acc.outputTokens += outputTokens;
        if (cacheReadTokens !== undefined) {
          acc.cacheReadTokens += cacheReadTokens;
          acc.hasCacheRead = true;
        }
        if (cacheWriteTokens !== undefined) {
          acc.cacheWriteTokens += cacheWriteTokens;
          acc.hasCacheWrite = true;
        }
        if (rawCost !== undefined) {
          acc.costUsd += rawCost;
          acc.hasPricedCost = true;
        }
        byModelMap.set(key, acc);
      }

      const summary = summaryResp ?? usageResp.summary;
      const totalInput =
        typeof summary?.inputTokens === 'number' &&
        Number.isFinite(summary.inputTokens)
          ? Math.max(0, Math.floor(summary.inputTokens))
          : rowInputTotal;
      const totalOutput =
        typeof summary?.outputTokens === 'number' &&
        Number.isFinite(summary.outputTokens)
          ? Math.max(0, Math.floor(summary.outputTokens))
          : rowOutputTotal;
      const totalCacheRead =
        typeof summary?.cacheReadTokens === 'number' &&
        Number.isFinite(summary.cacheReadTokens) &&
        (summary.cacheReadTokens > 0 || anyCacheRead)
          ? Math.floor(summary.cacheReadTokens)
          : anyCacheRead
            ? rowCacheReadTotal
            : undefined;
      const totalCacheWrite =
        typeof summary?.cacheWriteTokens === 'number' &&
        Number.isFinite(summary.cacheWriteTokens) &&
        (summary.cacheWriteTokens > 0 || anyCacheWrite)
          ? Math.floor(summary.cacheWriteTokens)
          : anyCacheWrite
            ? rowCacheWriteTotal
            : undefined;

      const summaryPricedCost =
        typeof summary?.costUsd === 'number' &&
        Number.isFinite(summary.costUsd) &&
        summary.costUsd > 0
          ? summary.costUsd
          : undefined;
      const totalCostUsd =
        summaryPricedCost ?? (anyPricedRow ? rowCostTotal : undefined);

      const totals: CliUsageTotals = {
        inputTokens: totalInput,
        outputTokens: totalOutput,
        ...(totalCacheRead !== undefined
          ? { cacheReadTokens: totalCacheRead }
          : {}),
        ...(totalCacheWrite !== undefined
          ? { cacheWriteTokens: totalCacheWrite }
          : {}),
        ...(totalCostUsd !== undefined ? { costUsd: totalCostUsd } : {}),
      };

      const byModel = [...byModelMap.values()].map((item) => ({
        providerId: item.providerId,
        modelId: item.modelId,
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        ...(item.hasCacheRead ? { cacheReadTokens: item.cacheReadTokens } : {}),
        ...(item.hasCacheWrite
          ? { cacheWriteTokens: item.cacheWriteTokens }
          : {}),
        ...(item.hasPricedCost ? { costUsd: item.costUsd } : {}),
      }));

      const outputTokensPerSecond = extractOutputTokensPerSecond(rows);
      return {
        totals,
        byModel,
        ...(outputTokensPerSecond !== undefined
          ? { outputTokensPerSecond }
          : {}),
      };
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to read session usage summary.');
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Visible Sessions, Tree, Read, Update/Archive, Fork, Rewind Preview/Apply, Edit
  // ---------------------------------------------------------------------------

  async listSessions(query: CliSessionListQuery = {}): Promise<CliSessionList> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) {
      return { sessions: [] };
    }
    const q = query.q?.trim().toLowerCase() ?? '';
    const includeArchived = query.includeArchived === true;
    try {
      const page = await host.cliService.listSessions({
        name: this.deps.getBunnyAgentName(),
        includeHidden: false,
        includeArchived,
        limit: 100,
        ...(query.cursor ? { cursor: query.cursor } : {}),
      });
      const sessions: CliSession[] = [];
      for (const raw of page.sessions ?? []) {
        const mapped = this.mapVisibleSession(
          raw as unknown as Record<string, unknown>,
        );
        if (!mapped) continue;
        if (!includeArchived && mapped.archived) continue;
        if (q && !mapped.title.toLowerCase().includes(q)) continue;
        sessions.push(mapped);
      }
      return {
        sessions,
        ...(page.hasMore && page.nextCursor
          ? { nextCursor: page.nextCursor }
          : {}),
      };
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to list sessions.');
    }
  }

  async getSessionTree(rawSessionId: string): Promise<CliSessionTree> {
    const { runtimeSessionId } = this.resolveVisibleSessionHandle(rawSessionId);
    const host = await this.requireLiveHost();
    try {
      const info = await host.cliService.getSession({ id: runtimeSessionId });
      const rootMapped = info.session
        ? this.mapVisibleSession(
            info.session as unknown as Record<string, unknown>,
          )
        : undefined;
      if (!rootMapped) {
        throw new HttpError(
          404,
          'SESSION_NOT_FOUND',
          `Visible session "${rawSessionId}" was not found.`,
        );
      }

      const treePage = await host.cliService.getSessionTree({
        name: info.session?.agentName || this.deps.getBunnyAgentName(),
        includeHidden: false,
        includeArchived: true,
        limit: 200,
      });

      const byRuntimeId = new Map<string, CliSession>();
      const childrenByParent = new Map<string, string[]>();
      byRuntimeId.set(runtimeSessionId, rootMapped);

      for (const node of treePage.sessions ?? []) {
        const rawSession = node.session as unknown as Record<string, unknown>;
        const mapped = this.mapVisibleSession(rawSession);
        const nodeId =
          typeof rawSession.sessionId === 'string' ? rawSession.sessionId : '';
        if (mapped && nodeId) {
          byRuntimeId.set(nodeId, mapped);
          const parentId =
            typeof rawSession.parentSessionId === 'string'
              ? rawSession.parentSessionId
              : '';
          if (parentId) {
            const list = childrenByParent.get(parentId) ?? [];
            if (!list.includes(nodeId)) list.push(nodeId);
            childrenByParent.set(parentId, list);
          }
        }
        for (const child of node.childSessions ?? []) {
          const rawChild = child as unknown as Record<string, unknown>;
          const childMapped = this.mapVisibleSession(rawChild);
          const childId =
            typeof rawChild.sessionId === 'string' ? rawChild.sessionId : '';
          if (childMapped && childId && nodeId) {
            byRuntimeId.set(childId, childMapped);
            const list = childrenByParent.get(nodeId) ?? [];
            if (!list.includes(childId)) list.push(childId);
            childrenByParent.set(nodeId, list);
          }
        }
      }

      const visited = new Set<string>();
      const buildNode = (rtId: string): CliSessionTree => {
        visited.add(rtId);
        const session = byRuntimeId.get(rtId);
        if (!session) {
          throw new Error(
            `Missing runtime session "${rtId}" while building tree.`,
          );
        }
        const childIds = childrenByParent.get(rtId) ?? [];
        const children: CliSessionTree[] = [];
        for (const childId of childIds) {
          if (visited.has(childId) || !byRuntimeId.has(childId)) continue;
          children.push(buildNode(childId));
        }
        return { session, children };
      };

      return buildNode(runtimeSessionId);
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to read session tree.');
    }
  }

  async readSession(rawSessionId: string): Promise<readonly ChatMessage[]> {
    const { runtimeSessionId } = this.resolveVisibleSessionHandle(rawSessionId);
    const host = await this.requireLiveHost();
    try {
      const info = await host.cliService.getSession({ id: runtimeSessionId });
      if (
        !info.session ||
        !this.isSessionVisible(
          info.session as unknown as Record<string, unknown>,
        )
      ) {
        throw new HttpError(
          404,
          'SESSION_NOT_FOUND',
          `Visible session "${rawSessionId}" was not found.`,
        );
      }
      const resp = await host.cliService.getMessages({
        id: runtimeSessionId,
        limit: 200,
      });
      return mapUpstreamMessages(
        (resp.messages ?? []) as unknown as Record<string, unknown>[],
      );
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to read session messages.');
    }
  }

  async updateSession(
    rawSessionId: string,
    patch: CoreUpdateSessionInput,
  ): Promise<CliSession> {
    const { handle, runtimeSessionId } =
      this.resolveVisibleSessionHandle(rawSessionId);
    const host = await this.requireLiveHost();
    if (patch.title === undefined && patch.archived === undefined) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'At least one of title or archived must be provided.',
      );
    }
    return this.withSessionWriteLock(handle, async () => {
      try {
        const info = await host.cliService.getSession({ id: runtimeSessionId });
        if (
          !info.session ||
          !this.isSessionVisible(
            info.session as unknown as Record<string, unknown>,
          )
        ) {
          throw new HttpError(
            404,
            'SESSION_NOT_FOUND',
            `Visible session "${rawSessionId}" was not found.`,
          );
        }
        if (patch.title !== undefined) {
          await host.cliService.updateSession({
            id: runtimeSessionId,
            title: patch.title,
          });
        }
        if (patch.archived !== undefined) {
          await host.cliService.archiveSession({
            id: runtimeSessionId,
            archived: patch.archived,
          });
        }
        const refreshed = await host.cliService.getSession({
          id: runtimeSessionId,
        });
        const mapped = refreshed.session
          ? this.mapVisibleSession(
              refreshed.session as unknown as Record<string, unknown>,
            )
          : undefined;
        if (!mapped) {
          throw new HttpError(
            500,
            'INTERNAL_ERROR',
            'Updated session could not be read back.',
          );
        }
        return mapped;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to update session.');
      }
    });
  }

  async forkSession(
    rawSessionId: string,
    input: CliSessionForkInput,
  ): Promise<CliSession> {
    const { handle, runtimeSessionId } =
      this.resolveVisibleSessionHandle(rawSessionId);
    const host = await this.requireLiveHost();
    return this.withSessionWriteLock(handle, async () => {
      try {
        const info = await host.cliService.getSession({ id: runtimeSessionId });
        if (
          !info.session ||
          !this.isSessionVisible(
            info.session as unknown as Record<string, unknown>,
          )
        ) {
          throw new HttpError(
            404,
            'SESSION_NOT_FOUND',
            `Visible session "${rawSessionId}" was not found.`,
          );
        }
        const options = await host.cliService.getSessionForkOptions({
          id: runtimeSessionId,
          ...(input.messageId ? { assistantMessageId: input.messageId } : {}),
        });
        if (!options.canFork) {
          throw new HttpError(
            409,
            'FORK_UNAVAILABLE',
            options.unavailableReason ||
              'Session cannot be forked in its current state.',
          );
        }
        if (input.isolateWorktree && !options.worktreeEligible) {
          throw new HttpError(
            409,
            'WORKTREE_UNAVAILABLE',
            options.worktreeUnavailableReason ||
              'Isolated worktree fork is unavailable for this session.',
          );
        }
        const forked = await host.cliService.forkSession({
          id: runtimeSessionId,
          ...(input.messageId ? { assistantMessageId: input.messageId } : {}),
          clientRequestId: `fork-${randomUUID().slice(0, 12)}`,
          useSuggestedTitle: true,
          createIsolatedWorktree: input.isolateWorktree === true,
        });
        const mapped = forked.session
          ? this.mapVisibleSession(
              forked.session as unknown as Record<string, unknown>,
            )
          : undefined;
        if (!mapped) {
          throw new HttpError(
            502,
            'FORK_FAILED',
            'Runtime did not return a visible forked session.',
          );
        }
        return mapped;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to fork session.');
      }
    });
  }

  private pruneExpiredRewindPreviews(): void {
    const now = Date.now();
    for (const [id, entry] of this.rewindPreviews.entries()) {
      if (entry.expiresAtMs <= now) {
        this.rewindPreviews.delete(id);
      }
    }
    while (this.rewindPreviews.size > MAX_REWIND_PREVIEWS) {
      const oldest = this.rewindPreviews.keys().next().value;
      if (!oldest) break;
      this.rewindPreviews.delete(oldest);
    }
  }

  private async computeSessionRevision(
    host: TinyBunnyRuntimeHost,
    runtimeSessionId: string,
  ): Promise<{
    readonly revision: string;
    readonly messages: readonly Record<string, unknown>[];
  }> {
    const resp = await host.cliService.getMessages({
      id: runtimeSessionId,
      limit: 500,
    });
    const messages = (resp.messages ?? []) as unknown as Record<
      string,
      unknown
    >[];
    const hash = createHash('sha256');
    hash.update(
      stableStringify({
        runtimeSessionId,
        lastMsgId: resp.lastMsgId ?? null,
        count: messages.length,
        messages: messages.map((m) => ({
          msgId: m.msgId ?? m.id ?? null,
          role: m.role ?? null,
          msgContent: m.msgContent ?? null,
          content: m.content ?? null,
          editContent: m.editContent ?? null,
          timestamp: m.timestamp ?? null,
          updatedAt: m.updatedAt ?? null,
          editedAt: m.editedAt ?? null,
          status: m.status ?? null,
          attachments: m.attachments ?? null,
          parts: m.parts ?? null,
          toolCalls: m.toolCalls ?? null,
        })),
      }),
    );
    const revision = hash.digest('hex').slice(0, 32);
    return { revision, messages };
  }

  async previewRewind(
    rawSessionId: string,
    input: CliSessionRewindInput,
  ): Promise<CliRewindPreview> {
    const { handle, runtimeSessionId } =
      this.resolveVisibleSessionHandle(rawSessionId);
    const host = await this.requireLiveHost();

    return this.withSessionWriteLock(handle, async () => {
      this.pruneExpiredRewindPreviews();

      try {
        const info = await host.cliService.getSession({ id: runtimeSessionId });
        if (
          !info.session ||
          !this.isSessionVisible(
            info.session as unknown as Record<string, unknown>,
          )
        ) {
          throw new HttpError(
            404,
            'SESSION_NOT_FOUND',
            `Visible session "${rawSessionId}" was not found.`,
          );
        }
        const { revision, messages } = await this.computeSessionRevision(
          host,
          runtimeSessionId,
        );
        const targetIdx = messages.findIndex(
          (m) => String(m.msgId ?? '') === input.messageId && m.role === 'user',
        );
        if (targetIdx < 0) {
          throw new HttpError(
            404,
            'MESSAGE_NOT_FOUND',
            `User message "${input.messageId}" was not found in this session.`,
          );
        }
        const messagesAffected = Math.max(1, messages.length - targetIdx);

        const files: Array<{
          readonly id: string;
          readonly label: string;
          readonly state: 'ready' | 'conflict' | 'unavailable';
        }> = [];
        let hasConflicts = false;
        let unsupported = false;

        if (input.includeFileChanges) {
          try {
            const previewResp = await host.cliService.getSessionRewindPreview({
              id: runtimeSessionId,
              userMessageId: input.messageId,
            });
            // Merge statuses across all turns for each file path before deduplicating:
            // any turn reporting `skipped` or `conflict` wins over `ready`.
            const fileStates = new Map<string, 'ready' | 'conflict'>();
            for (const turn of previewResp.turns ?? []) {
              for (const f of turn.files ?? []) {
                const rawFilePath =
                  typeof f.filePath === 'string' ? f.filePath : '';
                if (!rawFilePath) continue;
                const isConflict =
                  f.skipped === true ||
                  (f as { status?: unknown }).status === 'conflict';
                const prev = fileStates.get(rawFilePath);
                fileStates.set(
                  rawFilePath,
                  prev === 'conflict' || isConflict ? 'conflict' : 'ready',
                );
              }
            }
            for (const [rawFilePath, state] of fileStates.entries()) {
              if (state === 'conflict') hasConflicts = true;
              const fileId = `file-${createHash('sha256')
                .update(`${runtimeSessionId}|${rawFilePath}`)
                .digest('hex')
                .slice(0, 12)}`;
              files.push({
                id: fileId,
                label: sanitizeFileLabel(rawFilePath),
                state,
              });
            }
          } catch (error) {
            const mapped = mapRuntimeError(
              error,
              'Rewind file preview failed.',
            );
            if (mapped.status === 501) {
              unsupported = true;
              files.push({
                id: 'file-unsupported',
                label: '文件变更回退当前不可用',
                state: 'unavailable',
              });
            } else {
              throw mapped;
            }
          }
        }

        const previewId = `rwnd-${randomUUID().slice(0, 16)}`;
        const expiresAtMs = Date.now() + REWIND_PREVIEW_TTL_MS;
        this.rewindPreviews.set(previewId, {
          previewId,
          sessionHandle: handle,
          runtimeSessionId,
          messageId: input.messageId,
          includeFileChanges: input.includeFileChanges,
          expectedSessionRevision: revision,
          hasConflicts,
          unsupported,
          expiresAtMs,
        });

        return {
          previewId,
          expiresAt: new Date(expiresAtMs).toISOString(),
          messagesAffected,
          files,
        };
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to preview session rewind.');
      }
    });
  }

  async rewindSession(
    rawSessionId: string,
    previewId: string,
  ): Promise<CliRewindResult> {
    const { handle, runtimeSessionId } =
      this.resolveVisibleSessionHandle(rawSessionId);
    const host = await this.requireLiveHost();

    return this.withSessionWriteLock(handle, async () => {
      this.pruneExpiredRewindPreviews();
      const entry = this.rewindPreviews.get(previewId);
      if (
        !entry ||
        entry.sessionHandle !== handle ||
        entry.runtimeSessionId !== runtimeSessionId
      ) {
        return { status: 'rejected', reason: 'stale' };
      }
      if (Date.now() > entry.expiresAtMs) {
        this.rewindPreviews.delete(previewId);
        return { status: 'rejected', reason: 'stale' };
      }
      if (entry.unsupported) {
        this.rewindPreviews.delete(previewId);
        return { status: 'rejected', reason: 'unsupported' };
      }

      // Revalidate session revision immediately before applying rewind.
      const { revision: currentRevision } = await this.computeSessionRevision(
        host,
        runtimeSessionId,
      );
      if (currentRevision !== entry.expectedSessionRevision) {
        this.rewindPreviews.delete(previewId);
        return { status: 'rejected', reason: 'stale' };
      }
      if (entry.includeFileChanges && entry.hasConflicts) {
        return { status: 'rejected', reason: 'conflict' };
      }

      try {
        const result = await host.cliService.rewindSession({
          id: runtimeSessionId,
          userMessageId: entry.messageId,
          clientRequestId: entry.previewId,
          rewindTurnDiff: entry.includeFileChanges,
        });
        this.rewindPreviews.delete(previewId);
        if (result.turnDiffRewind?.status === 'conflict') {
          return { status: 'rejected', reason: 'conflict' };
        }
        if (result.rewound !== true) {
          return { status: 'rejected', reason: 'stale' };
        }
        return { status: 'applied' };
      } catch (error) {
        this.rewindPreviews.delete(previewId);
        const mapped = mapRuntimeError(error, 'Failed to rewind session.');
        if (mapped.status === 501)
          return { status: 'rejected', reason: 'unsupported' };
        if (mapped.status === 409) {
          return {
            status: 'rejected',
            reason: /conflict/iu.test(mapped.message) ? 'conflict' : 'stale',
          };
        }
        throw mapped;
      }
    });
  }

  async editMessage(
    rawSessionId: string,
    messageId: string,
    text: string,
  ): Promise<void> {
    const { handle, runtimeSessionId } =
      this.resolveVisibleSessionHandle(rawSessionId);
    const host = await this.requireLiveHost();
    const trimmed = text.trim();
    if (!trimmed) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Edited message text must not be empty.',
      );
    }
    return this.withSessionWriteLock(handle, async () => {
      try {
        const info = await host.cliService.getSession({ id: runtimeSessionId });
        if (
          !info.session ||
          !this.isSessionVisible(
            info.session as unknown as Record<string, unknown>,
          )
        ) {
          throw new HttpError(
            404,
            'SESSION_NOT_FOUND',
            `Visible session "${rawSessionId}" was not found.`,
          );
        }
        await host.cliService.editSessionMessage({
          id: runtimeSessionId,
          userMessageId: messageId,
          clientRequestId: `edit-${randomUUID().slice(0, 12)}`,
          content: trimmed,
        });
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to edit session message.');
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 5. /btw Side Question (idempotent by requestId, zero parent pollution)
  // ---------------------------------------------------------------------------

  private pruneTerminalBtwRecords(): void {
    let terminalCount = 0;
    for (const rec of this.btwById.values()) {
      if (rec.state !== 'running') terminalCount += 1;
    }
    if (terminalCount <= MAX_BTW_RECORDS) return;
    for (const [id, rec] of this.btwById.entries()) {
      if (terminalCount <= MAX_BTW_RECORDS) break;
      if (rec.state === 'running') continue;
      this.btwById.delete(id);
      const reqKey = `${rec.conversationId}|${rec.requestId}`;
      if (this.btwByRequestKey.get(reqKey) === id) {
        this.btwByRequestKey.delete(reqKey);
      }
      terminalCount -= 1;
    }
  }

  private countRunningBtwRecords(): number {
    let active = 0;
    for (const rec of this.btwById.values()) {
      if (rec.state === 'running') active += 1;
    }
    return active;
  }

  private toBtwView(record: StoredBtwRecord): CliBtwResult {
    return {
      id: record.id,
      state: record.state,
      ...(record.text !== undefined ? { text: record.text } : {}),
    };
  }

  async askBtw(
    rawConversationId: string,
    input: CliBtwInput,
  ): Promise<CliBtwResult> {
    const target = await this.resolveTargetRuntimeSession(rawConversationId);
    const reqKey = `${target.conversationId}|${input.requestId}`;
    const existingId = this.btwByRequestKey.get(reqKey);
    if (existingId) {
      const existing = this.btwById.get(existingId);
      if (existing) {
        if (existing.promptText !== input.text) {
          throw new HttpError(
            409,
            'REQUEST_ID_CONFLICT',
            'requestId was already used for a different side question.',
          );
        }
        return this.toBtwView(existing);
      }
    }

    if (this.countRunningBtwRecords() >= MAX_ACTIVE_BTW_RECORDS) {
      throw new HttpError(
        429,
        'TOO_MANY_ACTIVE_BTW',
        'Too many side questions are currently running. Please wait for one to finish.',
      );
    }

    this.pruneTerminalBtwRecords();
    const id = `btw-${randomUUID().slice(0, 12)}`;
    const record: StoredBtwRecord = {
      id,
      conversationId: target.conversationId,
      requestId: input.requestId,
      promptText: input.text,
      state: 'running',
      createdAtMs: Date.now(),
    };
    this.btwById.set(id, record);
    this.btwByRequestKey.set(reqKey, id);

    const host = this.deps.getLiveRuntimeHost();
    if (!host || !target.sessionId) {
      // Deterministic isolated offline side reply — never touches parent messages or turns.
      const parentMessages = this.deps.getConversationMessages(
        target.conversationId,
      );
      const lastMsg = parentMessages.at(-1);
      const lastParent =
        lastMsg && 'text' in lastMsg ? lastMsg.text.trim() : undefined;
      const contextHint = lastParent
        ? `（已参考当前对话最近上下文）`
        : '（当前对话尚无历史上下文）';
      record.state = 'finished';
      record.text = `${contextHint}旁问已收到：「${input.text}」。当前处于离线模式，未中断主对话。`;
      this.pruneTerminalBtwRecords();
      return this.toBtwView(record);
    }

    // Live side session via upstream `peek_btw_session` (inherits latest complete prefix,
    // never interrupts parent turn, never pollutes parent messages).
    try {
      const created = await host.cliService.createSession({
        name: target.agentName,
        parentSessionId: target.sessionId,
        purpose: BTW_SIDE_SESSION_PURPOSE,
        title: `旁问：${input.text.slice(0, 40)}`,
      });
      const sideSessionId = created.sessionId ?? created.session?.sessionId;
      if (!sideSessionId) {
        throw new Error('Runtime did not return a side session ID.');
      }

      const opened = await host.cliService.sendMessage({
        id: sideSessionId,
        content: input.text,
        turnId: `btw-${randomUUID().slice(0, 8)}`,
      });
      if (!opened.ok) {
        record.state = 'failed';
        record.text = opened.body.message || 'Side question failed.';
        return this.toBtwView(record);
      }

      let accumulated = '';
      for await (const frame of opened.source) {
        if (!frame.dataJson || frame.dataJson === '[DONE]') continue;
        try {
          const parsed = JSON.parse(frame.dataJson) as Record<string, unknown>;
          if (parsed.type === 'agent_message') {
            const msg = parsed.agent_message as
              | Record<string, unknown>
              | undefined;
            if (msg?.role === 'assistant' && typeof msg.content === 'string') {
              accumulated = msg.content;
            }
          } else if (
            parsed.type === 'delta' &&
            typeof parsed.text === 'string'
          ) {
            accumulated += parsed.text;
          } else if (
            parsed.type === 'text_delta' &&
            typeof parsed.delta === 'string'
          ) {
            accumulated += parsed.delta;
          }
        } catch {
          // ignore non-JSON frame
        }
      }
      record.state = 'finished';
      record.text = accumulated.trim() || '旁问已完成。';
      return this.toBtwView(record);
    } catch (error) {
      // If upstream side-fork fails (e.g. parent has 0 messages or offline model), stay honest and
      // never touch parent conversation state.
      record.state = 'failed';
      record.text =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : '旁问执行失败。';
      return this.toBtwView(record);
    } finally {
      this.pruneTerminalBtwRecords();
    }
  }

  async getBtw(
    rawConversationId: string,
    btwId: string,
  ): Promise<CliBtwResult> {
    const conversationId = normalizeP1ConversationId(rawConversationId);
    const record = this.btwById.get(btwId.trim());
    if (!record || record.conversationId !== conversationId) {
      throw new HttpError(
        404,
        'BTW_NOT_FOUND',
        `Side question "${btwId}" was not found.`,
      );
    }
    return this.toBtwView(record);
  }

  // ---------------------------------------------------------------------------
  // 6. Feature Flags (`ptc` & `promptSuggestion`)
  // ---------------------------------------------------------------------------

  async getFlag(flag: CliChatFlag): Promise<CliChatFlagState> {
    const host = this.deps.getLiveRuntimeHost();
    if (flag === 'ptc') {
      let liveVal: boolean | undefined;
      if (host) {
        try {
          const readVal = await host.cliService.getPtcEnabled();
          if (typeof readVal === 'boolean') liveVal = readVal;
        } catch {
          // Fall back to persisted state.
        }
      }
      const configured = this.flagsState.ptc.explicit
        ? this.flagsState.ptc.configured
        : (liveVal ?? this.flagsState.ptc.configured);
      const effective =
        this.runtimeBootPtcEffective !== undefined
          ? this.runtimeBootPtcEffective
          : (liveVal ?? configured);
      return {
        configured,
        effective,
        applies: 'next-context',
      };
    }

    let liveVal: boolean | undefined;
    if (host) {
      try {
        const readVal = await host.cliService.getPromptSuggestionEnabled();
        if (typeof readVal === 'boolean') liveVal = readVal;
      } catch {
        // Fall back to persisted state.
      }
    }
    const configured = this.flagsState.promptSuggestion.explicit
      ? this.flagsState.promptSuggestion.configured
      : (liveVal ?? this.flagsState.promptSuggestion.configured);
    const effective = liveVal !== undefined ? liveVal : configured;
    return {
      configured,
      effective,
      applies: 'now',
    };
  }

  async setFlag(
    flag: CliChatFlag,
    enabled: boolean,
  ): Promise<CliChatFlagState> {
    const previous = this.flagMutationChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.flagMutationChain = previous.then(
      () => gate,
      () => gate,
    );
    await previous.catch(() => undefined);

    try {
      const host = this.deps.getLiveRuntimeHost();
      if (flag === 'ptc') {
        const prevFlags = this.flagsState;
        // Persist first with `pendingSync: true` so disk/configTransform reflect the intent
        // atomically before mutating live runtime; rollback if live application fails.
        this.commitFlags({
          ...this.flagsState,
          ptc: { configured: enabled, explicit: true, pendingSync: true },
        });
        let applied = enabled;
        if (host) {
          try {
            const res = await host.cliService.setPtcEnabled(enabled);
            if (typeof res === 'boolean') applied = res;
          } catch (error) {
            try {
              this.commitFlags(prevFlags);
            } catch {
              // Keep pendingSync: true on disk for deterministic next-boot reconciliation.
            }
            throw mapRuntimeError(error, 'Failed to update PTC flag.');
          }
          try {
            this.commitFlags({
              ...this.flagsState,
              ptc: { configured: applied, explicit: true, pendingSync: false },
            });
          } catch {
            // Disk already holds configured=enabled with pendingSync=true for deterministic recovery.
          }
        }
        const effective =
          this.runtimeBootPtcEffective !== undefined
            ? this.runtimeBootPtcEffective
            : applied;
        return {
          configured: applied,
          effective,
          applies: 'next-context',
        };
      }

      const prevFlags = this.flagsState;
      // Persist first with `pendingSync: true` so a write failure never leaves live runtime diverged.
      this.commitFlags({
        ...this.flagsState,
        promptSuggestion: {
          configured: enabled,
          explicit: true,
          pendingSync: true,
        },
      });
      let applied = enabled;
      if (host) {
        try {
          const res = await host.cliService.setPromptSuggestionEnabled(enabled);
          if (typeof res === 'boolean') applied = res;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (
            /cannot update config field\s+"promptSuggestion\.enabled"/iu.test(
              message,
            )
          ) {
            // Upstream local-runtime updateConfig whitelist omits `promptSuggestion.enabled`.
            // Persisting in Core's private-chat-flags.json + projecting via `configTransform`
            // keeps `host.cliService.getPromptSuggestionEnabled()` authoritative immediately and
            // across restarts with zero upstream patches.
            applied = enabled;
          } else {
            try {
              this.commitFlags(prevFlags);
            } catch {
              // Keep pendingSync: true on disk for deterministic next-boot reconciliation.
            }
            throw mapRuntimeError(
              error,
              'Failed to update prompt suggestion flag.',
            );
          }
        }
        try {
          this.commitFlags({
            ...this.flagsState,
            promptSuggestion: {
              configured: applied,
              explicit: true,
              pendingSync: false,
            },
          });
        } catch {
          // Disk already holds configured=enabled with pendingSync=true for deterministic recovery.
        }
      }
      let effective = applied;
      if (host) {
        try {
          const liveVal = await host.cliService.getPromptSuggestionEnabled();
          if (typeof liveVal === 'boolean') effective = liveVal;
        } catch {
          // fall back to applied
        }
      }
      return {
        configured: applied,
        effective,
        applies: 'now',
      };
    } finally {
      release();
    }
  }

  // ---------------------------------------------------------------------------
  // 7. P1 Slash Commands Catalog & Execution
  // ---------------------------------------------------------------------------

  async listCommands(
    rawConversationId: string,
  ): Promise<readonly CliSlashCommand[]> {
    const conversationId = normalizeP1ConversationId(rawConversationId);
    const busy = this.deps.isConversationBusy(conversationId);
    const queueCount = this.deps.getConversationQueueCount(conversationId);
    const signedIn = this.deps.isMiniMaxSignedIn();
    const idleReason = '当前正在回复，请等待完成或先停止后再执行。';

    const makeBuiltin = (
      name: string,
      description: string,
      opts: {
        readonly aliases?: readonly string[];
        readonly available?: boolean;
        readonly unavailableReason?: string;
        readonly source?: 'builtin' | 'bunny';
      } = {},
    ): CliSlashCommand => {
      const available = opts.available ?? true;
      return {
        id: `${opts.source ?? 'builtin'}:${name}`,
        name,
        aliases: opts.aliases ?? [],
        source: opts.source ?? 'builtin',
        description,
        availability: available ? 'available' : 'unavailable',
        ...(!available && opts.unavailableReason
          ? { unavailableReason: opts.unavailableReason }
          : {}),
      };
    };

    const commands: CliSlashCommand[] = [
      // Conversation / history drawer P1 commands
      makeBuiltin('new', '开启新对话并归档当前段（需确认）', {
        aliases: ['clear'],
        available: !busy,
        unavailableReason: idleReason,
      }),
      makeBuiltin('sessions', '查找、切换或管理历史会话', {
        aliases: ['resume'],
        available: !busy,
        unavailableReason: idleReason,
      }),
      makeBuiltin('history', '查看历史对话记录与纯净归档'),
      makeBuiltin('fork', '从当前会话分叉出新分支', {
        available: !busy,
        unavailableReason: idleReason,
      }),
      makeBuiltin('rewind', '预览并回退到历史消息节点', {
        available: !busy,
        unavailableReason: idleReason,
      }),
      makeBuiltin('edit', '编辑历史用户消息并重新生成', {
        available: !busy,
        unavailableReason: idleReason,
      }),
      makeBuiltin('retry', '重试上一条失败回复', {
        available: !busy,
        unavailableReason: idleReason,
      }),
      makeBuiltin('rename', '重命名当前会话', {
        available: !busy,
        unavailableReason: idleReason,
      }),
      makeBuiltin('compact', '压缩当前上下文释放空间', {
        available: !busy,
        unavailableReason: idleReason,
      }),
      makeBuiltin('btw', '发起不中断主任务的旁问', {
        aliases: ['side'],
      }),
      makeBuiltin('parent', '返回父会话', {
        available: conversationId.startsWith(SESSION_HANDLE_PREFIX),
        unavailableReason: '当前对话没有父会话。',
      }),
      makeBuiltin('transcript', '查看完整对话记录'),
      makeBuiltin('copy', '复制最新答复为 Markdown'),
      makeBuiltin('export', '导出当前对话为 Markdown'),

      // Task / Plan / Goal / Review / Queue / Usage P1 commands
      makeBuiltin('goal', '创建或管理当前会话目标与预算'),
      makeBuiltin('plan', '进入/退出计划模式或查看最新计划'),
      makeBuiltin('review', '评审本地未提交或指定范围代码改动'),
      makeBuiltin('tasks', '查看后台任务与执行进度'),
      makeBuiltin('steer', '在回复进行中直接插话纠偏', {
        available: busy,
        unavailableReason: '仅在当前正在回复时可用。',
      }),
      makeBuiltin('queue', '查看或编辑待发送排队消息', {
        available: busy || queueCount > 0,
        unavailableReason: '当前没有运行中回复或排队消息。',
      }),
      makeBuiltin('context', '查看当前上下文占用'),
      makeBuiltin('usage', '查看用量统计与费用明细', {
        aliases: ['cost'],
      }),
      makeBuiltin('add-dir', '授权本地文件夹并加入目录补全'),

      // Settings / Capabilities P1 commands
      makeBuiltin('model', '切换模型或调整思考档位'),
      makeBuiltin('advisor', '开关或切换独立顾问模型'),
      makeBuiltin('provider', '管理模型来源与接口配置'),
      makeBuiltin('status', '查看账号与登录状态'),
      makeBuiltin('login', '登录 MiniMax 账号', {
        available: !signedIn,
        unavailableReason: '当前已登录 MiniMax 账号。',
      }),
      makeBuiltin('logout', '退出 MiniMax 账号登录', {
        available: signedIn,
        unavailableReason: '当前尚未登录 MiniMax 账号。',
      }),
      makeBuiltin('permission', '切换权限模式或管理持久规则'),
      makeBuiltin('plugins', '管理插件与小程序'),
      makeBuiltin('skills', '查看与管理技能'),
      makeBuiltin('mcp', '查看与配置外部连接（MCP）'),
      makeBuiltin('settings', '打开设置与高级开关'),
      makeBuiltin('suggestions', '开启或关闭下一句输入建议'),
      makeBuiltin('reload', '重新加载配置与扩展', {
        available: !busy,
        unavailableReason: idleReason,
      }),
    ];

    // Bunny dynamic commands when in Bunny main conversation
    if (conversationId === 'bunny') {
      commands.push(
        makeBuiltin('new-bunny', '开始全新 Bunny 对话段（需确认）', {
          source: 'bunny',
        }),
        makeBuiltin('space', '查看或切换 Bunny 事项空间', { source: 'bunny' }),
        makeBuiltin('library', '查看 Bunny 成果库', { source: 'bunny' }),
      );
    }

    // Dynamic runtime skills (never overriding built-in command names)
    const host = this.deps.getLiveRuntimeHost();
    if (host) {
      const takenNames = new Set<string>(INTERNAL_SLASH_COMMANDS);
      for (const cmd of commands) {
        takenNames.add(cmd.name.toLowerCase());
        for (const alias of cmd.aliases) takenNames.add(alias.toLowerCase());
      }
      try {
        const skillScope = await this.deps
          .resolveConversationSkillScope?.(conversationId)
          .catch(() => undefined);
        const skillsResp = await host.cliService.listRuntimeSkills({
          ...(skillScope?.agentName ? { agentName: skillScope.agentName } : {}),
          ...(skillScope?.workspaceDir
            ? { workspaceDir: skillScope.workspaceDir }
            : {}),
        });
        const skillItems = Array.isArray(skillsResp)
          ? skillsResp
          : Array.isArray((skillsResp as { skills?: unknown })?.skills)
            ? (skillsResp as { skills: unknown[] }).skills
            : [];
        for (const item of skillItems) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const rawName = typeof rec.name === 'string' ? rec.name.trim() : '';
          if (!rawName || takenNames.has(rawName.toLowerCase())) continue;
          if (rec.enabled === false) continue;
          takenNames.add(rawName.toLowerCase());
          const desc =
            typeof rec.description === 'string' && rec.description.trim()
              ? rec.description.trim()
              : `运行技能 /${rawName}`;
          commands.push({
            id: `skill:${rawName}`,
            name: rawName,
            aliases: [],
            source: 'skill',
            description: desc,
            availability: 'available',
          });
        }
      } catch {
        // Skills listing is best-effort.
      }
    }

    return commands;
  }

  async executeCommand(
    rawConversationId: string,
    input: CoreExecuteCommandInput,
  ): Promise<CliCommandResult> {
    const conversationId = normalizeP1ConversationId(rawConversationId);
    const rawId = input.commandId.trim();
    const args = input.args.trim();
    if (!rawId) {
      return { status: 'rejected', reason: 'invalid-arguments' };
    }

    // Normalize both `builtin:usage`, `usage`, `cost`, `skill:foo`, `bunny:new-bunny`.
    const colonIdx = rawId.indexOf(':');
    const prefix = colonIdx > 0 ? rawId.slice(0, colonIdx) : '';
    const bareName = (
      colonIdx > 0 ? rawId.slice(colonIdx + 1) : rawId
    ).toLowerCase();

    // Protect the 8 internal commands: never bypass confirmation!
    if (INTERNAL_SLASH_COMMANDS.has(bareName)) {
      if (bareName === 'permissions' || bareName === 'config') {
        return { status: 'open-panel', panel: 'security' };
      }
      return { status: 'rejected', reason: 'confirmation-required' };
    }

    const catalog = await this.listCommands(conversationId);
    const matched = catalog.find(
      (cmd) =>
        cmd.id.toLowerCase() === rawId.toLowerCase() ||
        cmd.name.toLowerCase() === bareName ||
        cmd.aliases.some((alias) => alias.toLowerCase() === bareName),
    );
    if (!matched) {
      return { status: 'rejected', reason: 'not-available' };
    }
    if (matched.availability !== 'available') {
      return { status: 'rejected', reason: 'not-available' };
    }

    if (matched.source === 'skill' || prefix === 'skill') {
      const prompt = args ? `/${matched.name} ${args}` : `/${matched.name}`;
      await this.send(conversationId, {
        requestId: `cmd-skill-${randomUUID().slice(0, 12)}`,
        text: prompt,
        attachments: [],
        folders: [],
      });
      return { status: 'handled' };
    }

    switch (matched.name) {
      case 'new':
      case 'new-bunny':
        return { status: 'rejected', reason: 'confirmation-required' };

      case 'usage':
      case 'context':
        return { status: 'open-panel', panel: 'usage' };

      case 'sessions':
      case 'history':
      case 'fork':
      case 'rewind':
      case 'edit':
      case 'transcript':
      case 'parent':
      case 'copy':
      case 'export':
      case 'retry':
      case 'rename':
        return { status: 'open-panel', panel: 'sessions' };

      case 'tasks':
      case 'space':
      case 'library':
      case 'queue':
        return { status: 'open-panel', panel: 'tasks' };

      case 'model':
      case 'advisor':
      case 'provider':
      case 'status':
      case 'login':
      case 'logout':
        return { status: 'open-panel', panel: 'account' };

      case 'permission':
      case 'add-dir':
      case 'settings':
      case 'reload':
        return { status: 'open-panel', panel: 'security' };

      case 'plugins':
      case 'skills':
      case 'mcp':
        return { status: 'open-panel', panel: 'extensions' };

      case 'suggestions': {
        if (!args) return { status: 'open-panel', panel: 'security' };
        const lower = args.toLowerCase();
        if (lower === 'on' || lower === 'off') {
          await this.setFlag('promptSuggestion', lower === 'on');
          return { status: 'handled' };
        }
        return { status: 'rejected', reason: 'invalid-arguments' };
      }

      case 'compact': {
        await this.deps.compactConversation(conversationId, {
          ...(args ? { customInstructions: args } : {}),
        });
        return { status: 'handled' };
      }

      case 'btw': {
        if (!args) return { status: 'open-panel', panel: 'sessions' };
        await this.askBtw(conversationId, {
          requestId: `cmd-btw-${randomUUID().slice(0, 12)}`,
          text: args,
        });
        return { status: 'handled' };
      }

      case 'steer': {
        if (!args) return { status: 'rejected', reason: 'invalid-arguments' };
        await this.send(conversationId, {
          requestId: `cmd-steer-${randomUUID().slice(0, 12)}`,
          deliveryMode: 'steer',
          text: args,
          attachments: [],
          folders: [],
        });
        return { status: 'handled' };
      }

      case 'plan': {
        const lower = args.toLowerCase();
        if (!lower || lower === 'status' || lower === 'view') {
          return { status: 'open-panel', panel: 'tasks' };
        }
        if (lower === 'on' || lower === 'off') {
          await this.send(conversationId, {
            requestId: `cmd-plan-${randomUUID().slice(0, 12)}`,
            text: lower === 'on' ? '进入计划模式' : '退出计划模式',
            attachments: [],
            folders: [],
            clientIntent: { kind: lower === 'on' ? 'plan-entry' : 'plan-exit' },
          });
          return { status: 'handled' };
        }
        return { status: 'rejected', reason: 'invalid-arguments' };
      }

      case 'review': {
        const reviewRequest = !args
          ? ({ kind: 'uncommitted', includeUntracked: true } as const)
          : ({ kind: 'custom', instructions: args } as const);
        await this.send(conversationId, {
          requestId: `cmd-review-${randomUUID().slice(0, 12)}`,
          text: args || '请评审当前未提交改动',
          attachments: [],
          folders: [],
          reviewRequest,
        });
        return { status: 'handled' };
      }

      case 'goal': {
        if (!args) return { status: 'open-panel', panel: 'tasks' };
        const lower = args.toLowerCase();
        const cur = await this.getGoal(conversationId);
        if (!cur.enabled)
          return { status: 'rejected', reason: 'not-available' };
        if (lower === 'pause' || lower === 'resume') {
          if (!cur.goal) return { status: 'rejected', reason: 'not-available' };
          await this.updateGoal(conversationId, cur.goal.id, {
            state: lower === 'pause' ? 'paused' : 'active',
          });
          return { status: 'handled' };
        }
        if (lower === 'clear') {
          if (!cur.goal) return { status: 'rejected', reason: 'not-available' };
          await this.deleteGoal(conversationId, cur.goal.id);
          return { status: 'handled' };
        }
        await this.createGoal(conversationId, { objective: args });
        return { status: 'handled' };
      }

      default:
        return { status: 'rejected', reason: 'not-available' };
    }
  }
}
