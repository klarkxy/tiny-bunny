import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type {
  MiniAppAgentCallerContext,
  MiniAppAgentHostBridge,
} from '@mavis/local-runtime-v2';
import type {
  MiniAppAgentAccessScope,
  MiniAppAgentAgentOption,
  MiniAppAgentAgents,
  MiniAppAgentCreateResult,
  MiniAppAgentErrorCode,
  MiniAppAgentModelOption,
  MiniAppAgentModelSelection,
  MiniAppAgentModels,
  MiniAppAgentPageErrorCode,
  MiniAppAgentPageErrorPayload,
  MiniAppAgentQuestionAnswer,
  MiniAppAgentQuestionMode,
  MiniAppAgentQuestionnaire,
  MiniAppAgentRunEvent,
  MiniAppAgentRunResult,
  MiniAppAgentRunStatus,
  MiniAppAgentSessionInfo,
  MiniAppAgentSessionsResult,
} from '@tiny-bunny/core-contract';

import { normalizeAppDetailAgentName } from '../agents/app-detail.js';

export const MAX_AGENT_RUN_TEXT_LENGTH = 100_000;
export const DEFAULT_AGENT_CONCURRENCY = 4;
export const MIN_AGENT_CONCURRENCY = 1;
export const MAX_AGENT_CONCURRENCY = 32;
export const QUEUE_MULTIPLIER = 4;

const NODE_TO_PAGE_ERROR_CODE: Readonly<
  Record<MiniAppAgentErrorCode, MiniAppAgentPageErrorCode>
> = Object.freeze({
  NOT_PERMITTED: 'not_permitted',
  BUSY: 'busy',
  SESSION_NOT_FOUND: 'session_not_found',
  INVALID_ARGUMENTS: 'invalid_request',
  AGENT_UNAVAILABLE: 'runtime_unavailable',
  REQUEST_CANCELLED: 'cancelled',
  AGENT_OUTCOME_UNKNOWN: 'result_unknown',
  REQUEST_NOT_FOUND: 'request_not_found',
});

const ERROR_HTTP_STATUS: Readonly<Record<MiniAppAgentErrorCode, number>> =
  Object.freeze({
    INVALID_ARGUMENTS: 400,
    NOT_PERMITTED: 403,
    SESSION_NOT_FOUND: 404,
    REQUEST_NOT_FOUND: 404,
    BUSY: 409,
    REQUEST_CANCELLED: 499,
    AGENT_OUTCOME_UNKNOWN: 500,
    AGENT_UNAVAILABLE: 503,
  });

export class MiniAppAgentGatewayError extends Error {
  readonly code: MiniAppAgentErrorCode;
  readonly pageCode: MiniAppAgentPageErrorCode;
  readonly retryable: boolean;
  readonly reason?: 'session_busy' | 'queue_full';
  readonly httpStatus: number;

  constructor(
    code: MiniAppAgentErrorCode,
    message?: string,
    options: {
      readonly retryable?: boolean;
      readonly reason?: 'session_busy' | 'queue_full';
    } = {},
  ) {
    const pageCode = NODE_TO_PAGE_ERROR_CODE[code];
    super(message || pageCode);
    this.name = 'MiniAppAgentGatewayError';
    this.code = code;
    this.pageCode = pageCode;
    // AGENT_OUTCOME_UNKNOWN is NEVER retryable.
    this.retryable =
      code === 'AGENT_OUTCOME_UNKNOWN'
        ? false
        : (options.retryable ??
          (code === 'BUSY' ||
            code === 'AGENT_UNAVAILABLE' ||
            code === 'REQUEST_CANCELLED'));
    this.reason = code === 'BUSY' ? options.reason : undefined;
    this.httpStatus = ERROR_HTTP_STATUS[code];
  }

  toPagePayload(): MiniAppAgentPageErrorPayload {
    return {
      code: this.pageCode,
      nodeCode: this.code,
      message: this.pageCode,
      retryable: this.retryable,
      ...(this.reason ? { reason: this.reason } : {}),
    };
  }

  toNodePayload(): {
    readonly code: MiniAppAgentErrorCode;
    readonly message: string;
    readonly retryable: boolean;
    readonly reason?: 'session_busy' | 'queue_full';
  } {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.reason ? { reason: this.reason } : {}),
    };
  }
}

export class MiniAppAgentOutcomeUnknownError extends Error {
  constructor(message = 'Agent turn outcome could not be confirmed.') {
    super(message);
    this.name = 'MiniAppAgentOutcomeUnknownError';
  }
}

export interface MiniAppAgentManifestMeta {
  readonly agentAccess?: readonly MiniAppAgentAccessScope[];
  readonly agentConcurrency?: number;
}

export interface MiniAppAgentHiddenSession {
  readonly sessionId: string;
  readonly ownerPluginId: string;
  readonly agent: string;
  readonly workspaceDir: string;
  model: MiniAppAgentModelSelection;
  readonly createdAtMs: number;
  updatedAtMs: number;
  readonly origin: 'node' | 'page';
  readonly hostSessionId?: string;
  openedInSidePanel: boolean;
  /** Runtime backing session id when connected to live local-runtime-v2. */
  runtimeSessionId?: string;
  pendingQuestion?: {
    readonly requestId: string;
    readonly mode: MiniAppAgentQuestionMode;
    readonly request: MiniAppAgentQuestionnaire;
    readonly contextTag?: string;
  };
  /** Turn history summary kept purely in private MiniApp session store (never Bunny main). */
  turnCount: number;
  lastAssistantText?: string;
}

export interface MiniAppAgentPermissionPrompt {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly requestId: string;
  readonly toolName: string;
  readonly toolInput?: string;
  readonly reason: string;
}

export interface MiniAppAgentPermissionDecisionResult {
  readonly decision: 'allowOnce' | 'deny';
  readonly autoDenied: boolean;
}

export interface MiniAppAgentExecutorTurnInput {
  readonly kind: 'run' | 'answer';
  readonly appId: string;
  readonly session: Readonly<MiniAppAgentHiddenSession>;
  readonly turnId: string;
  readonly model: MiniAppAgentModelSelection;
  readonly text?: string;
  readonly answers?: readonly MiniAppAgentQuestionAnswer[];
  readonly answeredQuestionId?: string;
  readonly answeredQuestionContextTag?: string;
  readonly signal: AbortSignal;
  readonly emitEvent: (event: MiniAppAgentRunEvent) => void;
  readonly requestPermission: (
    prompt: MiniAppAgentPermissionPrompt,
  ) => Promise<MiniAppAgentPermissionDecisionResult>;
  readonly registerChildSession: (childSessionId: string) => void;
}

export interface MiniAppAgentExecutorTurnOutput {
  readonly status: MiniAppAgentRunStatus;
  readonly text?: string;
  readonly error?: { readonly code: string; readonly message: string };
  readonly pendingQuestion?: {
    readonly requestId: string;
    readonly mode: MiniAppAgentQuestionMode;
    readonly request: MiniAppAgentQuestionnaire;
    readonly contextTag?: string;
  };
  readonly runtimeSessionId?: string;
}

export interface MiniAppAgentTurnExecutor {
  executeTurn(
    input: MiniAppAgentExecutorTurnInput,
  ): Promise<MiniAppAgentExecutorTurnOutput>;
}

export interface MiniAppAgentGatewayHostCallbacks {
  readonly getManifestMeta: (
    appId: string,
  ) => MiniAppAgentManifestMeta | undefined;
  readonly getActiveGeneration?: (appId: string) => string | undefined;
  readonly getModels: (input: {
    readonly appId: string;
    readonly isPage: boolean;
    readonly inChat?: boolean;
    readonly hostSessionId?: string;
  }) => MiniAppAgentModels;
  readonly getAgents: (input: {
    readonly appId: string;
    readonly isPage: boolean;
    readonly inChat?: boolean;
    readonly hostSessionId?: string;
  }) => readonly MiniAppAgentAgentOption[];
  readonly resolveHostWorkspaceDir?: (input: {
    readonly appId: string;
    readonly hostSessionId?: string;
    readonly inChat?: boolean;
  }) => string | undefined;
  readonly getCurrentHostSession?: (input: {
    readonly appId: string;
    readonly hostSessionId?: string;
    readonly inChat?: boolean;
  }) => MiniAppAgentSessionInfo | undefined;
  readonly getUserSessionById?: (
    sessionId: string,
  ) => MiniAppAgentSessionInfo | undefined;
  readonly listUserSessions?: () => readonly MiniAppAgentSessionInfo[];
  readonly onOpenSessionInSidePanel?: (input: {
    readonly appId: string;
    readonly sessionId: string;
    readonly hostSessionId?: string;
  }) => void;
  /**
   * Returns true only when a live Host side-panel permission card consumer is actively
   * attached for this session and capable of settling `permission.requested`.
   * Defaults to false so runs without `onEvent` never deadlock after `agent.open()`.
   */
  readonly canSidePanelAnswerPermissions?: (input: {
    readonly appId: string;
    readonly sessionId: string;
  }) => boolean;
  /** Optional live runtime executor; if omitted or returning undefined, falls back only when offline test executor is explicitly enabled. */
  readonly getLiveExecutor?: () => MiniAppAgentTurnExecutor | undefined;
}

export interface MiniAppAgentCallContext {
  readonly appId: string;
  readonly caller: 'node' | 'page';
  readonly generation?: string;
  readonly hostSessionId?: string;
  readonly inChat?: boolean;
  /** Trusted host-side fallback manifest metadata (used by U4 Node IPC caller context). */
  readonly manifestOverride?: MiniAppAgentManifestMeta;
}

export interface MiniAppAgentRunCallInput extends MiniAppAgentCallContext {
  readonly text: string;
  readonly sessionId?: string;
  readonly model?: MiniAppAgentModelSelection;
  readonly agent?: string;
  readonly requestId?: string;
  readonly hasEventListener?: boolean;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
}

export interface MiniAppAgentAnswerCallInput extends MiniAppAgentCallContext {
  readonly sessionId: string;
  readonly requestId: string;
  readonly answers: readonly MiniAppAgentQuestionAnswer[];
  readonly model?: MiniAppAgentModelSelection;
  readonly cancelRequestId?: string;
  readonly hasEventListener?: boolean;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
}

export interface MiniAppAgentReplyCallInput extends MiniAppAgentCallContext {
  readonly sessionId: string;
  readonly requestId: string;
  readonly decision: 'allowOnce' | 'deny';
}

export interface MiniAppAgentCreateCallInput extends MiniAppAgentCallContext {
  readonly agent?: string;
}

export interface MiniAppAgentOpenCallInput extends MiniAppAgentCallContext {
  readonly sessionId: string;
}

export interface MiniAppAgentCancelCallInput {
  readonly appId: string;
  readonly requestId?: string;
  readonly cancelAll?: boolean;
  readonly generation?: string;
  readonly caller?: 'node' | 'page';
}

export interface MiniAppAgentSessionReadInput extends MiniAppAgentCallContext {
  readonly sessionId?: string;
}

interface PersistedGrantsFile {
  schemaVersion: 1;
  updatedAt: string;
  grants: Record<
    string,
    {
      readonly agentAccess: readonly MiniAppAgentAccessScope[];
      readonly agentConcurrency: number;
      readonly updatedAt: string;
    }
  >;
}

interface PersistedSessionRecord {
  readonly sessionId: string;
  readonly ownerPluginId: string;
  readonly agent: string;
  readonly workspaceDir: string;
  readonly model: MiniAppAgentModelSelection;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly origin: 'node' | 'page';
  readonly hostSessionId?: string;
  readonly runtimeSessionId?: string;
  readonly turnCount: number;
  readonly lastAssistantText?: string;
}

interface PersistedSessionsFile {
  schemaVersion: 1;
  sessions: PersistedSessionRecord[];
}

interface ActiveRunHandle {
  readonly runId: string;
  readonly appId: string;
  readonly source: 'node' | 'page';
  readonly caller: 'node' | 'page';
  readonly generation?: string;
  readonly externalRequestId?: string;
  readonly sessionId?: string;
  readonly hasEventListener: boolean;
  readonly controller: AbortController;
  state: 'queued' | 'running' | 'settled';
  cancelFromQueue?: () => void;
}

interface QueuedWaiter {
  readonly handle: ActiveRunHandle;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

interface AppSlotState {
  activeCount: number;
  readonly queue: QueuedWaiter[];
}

interface PendingPermissionEntry {
  readonly appId: string;
  readonly source: 'node' | 'page';
  readonly generation?: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly rootSessionId: string;
  readonly runId: string;
  readonly hasEventListener: boolean;
  readonly resolve: (result: MiniAppAgentPermissionDecisionResult) => void;
  settled: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, payload, 'utf8');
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
            // brief Windows rename backoff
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
      // ignore
    }
    throw error;
  }
}

function cloneModelSelection(
  model: MiniAppAgentModelSelection,
): MiniAppAgentModelSelection {
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    // Preserve `variant: ''` explicitly — distinct from absent `variant`.
    ...(model.variant !== undefined ? { variant: model.variant } : {}),
    ...(model.thinking !== undefined
      ? { thinking: { effort: model.thinking.effort } }
      : {}),
  };
}

function delayAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Deterministic offline MiniApp Agent executor used when no cloud API key is configured.
 * Exercises the complete event lifecycle (streaming deltas, committed messages, tool calls,
 * permission approval/denial/auto-deny, delegated child permissions, questionnaires, answer
 * continuation, unobserved answer outcome, delays, and confirmed/unconfirmed abort) with zero
 * network calls.
 */
export class DeterministicOfflineMiniAppAgentExecutor
  implements MiniAppAgentTurnExecutor
{
  async executeTurn(
    input: MiniAppAgentExecutorTurnInput,
  ): Promise<MiniAppAgentExecutorTurnOutput> {
    const {
      session,
      turnId,
      model,
      signal,
      emitEvent,
      requestPermission,
      registerChildSession,
    } = input;

    if (input.kind === 'answer') {
      if (input.answeredQuestionContextTag === 'answer-unobserved') {
        throw new MiniAppAgentOutcomeUnknownError(
          'Answer was recorded, but continuation turn was not observed.',
        );
      }

      const answerSummary = (input.answers ?? [])
        .map((a) =>
          a.skipped
            ? `${a.stepId}:skipped`
            : a.selectedOther
              ? `${a.stepId}:other(${a.otherText ?? ''})`
              : `${a.stepId}:[${a.selectedOptionIds.join(',')}]`,
        )
        .join('; ');
      const replyText = `[offline-continuation:${session.agent}] answered(${input.answeredQuestionId}): ${answerSummary}`;

      emitEvent({
        type: 'text.delta',
        sessionId: session.sessionId,
        turnId,
        text: replyText,
      });
      emitEvent({
        type: 'message.committed',
        sessionId: session.sessionId,
        turnId,
        text: replyText,
      });
      return {
        status: 'finished',
        text: replyText,
      };
    }

    const text = input.text ?? '';

    // 1. Deterministic delay directive: `[M4_TEST:DELAY:<ms>]` or `[slow]` (used by --verify-m4-shell)
    const delayMatch = /\[M4_TEST:DELAY:(\d+)\]/u.exec(text);
    const slowMs = delayMatch
      ? Math.min(10_000, Math.max(10, Number(delayMatch[1])))
      : text.includes('[slow]')
        ? 1_500
        : 0;
    if (slowMs > 0) {
      const completed = await delayAbortable(slowMs, signal);
      if (!completed || signal.aborted) {
        return { status: 'aborted' };
      }
    }

    // 2. Unconfirmed abort directive: `[M4_TEST:ABORT_UNCONFIRMED]`
    if (text.includes('[M4_TEST:ABORT_UNCONFIRMED]')) {
      const completed = await delayAbortable(5_000, signal);
      if (!completed || signal.aborted) {
        throw new MiniAppAgentOutcomeUnknownError(
          'Host could not confirm abort of in-flight turn.',
        );
      }
    }

    // 3. Deterministic error directive: `[M4_TEST:ERROR]`
    if (text.includes('[M4_TEST:ERROR]')) {
      return {
        status: 'error',
        error: {
          code: 'OFFLINE_TEST_ERROR',
          message: 'Simulated deterministic model execution error.',
        },
      };
    }

    // 4. Permission approval directive (root or delegated child session)
    if (
      text.includes('[M4_TEST:PERMISSION]') ||
      text.includes('[M4_TEST:CHILD_PERMISSION]')
    ) {
      const isChild = text.includes('[M4_TEST:CHILD_PERMISSION]');
      const targetSessionId = isChild
        ? `${session.sessionId}-child-${randomUUID().slice(0, 6)}`
        : session.sessionId;
      const targetTurnId = isChild
        ? `turn-child-${randomUUID().slice(0, 6)}`
        : turnId;
      if (isChild) {
        registerChildSession(targetSessionId);
      }
      const permReqId = `perm-${randomUUID().slice(0, 8)}`;

      emitEvent({
        type: 'tool.started',
        sessionId: session.sessionId,
        turnId,
        name: isChild ? 'delegate_bash' : 'bash',
      });

      const decisionResult = await requestPermission({
        sessionId: targetSessionId,
        turnId: targetTurnId,
        requestId: permReqId,
        toolName: isChild ? 'delegate_bash' : 'bash',
        toolInput: '{"command":"echo m4-verify"}',
        reason: isChild
          ? 'Delegated child session requires one-time approval.'
          : 'Tool call requires one-time approval.',
      });

      if (signal.aborted) {
        return { status: 'aborted' };
      }

      const ok = decisionResult.decision === 'allowOnce';
      emitEvent({
        type: 'tool.finished',
        sessionId: session.sessionId,
        turnId,
        name: isChild ? 'delegate_bash' : 'bash',
        ok,
      });

      const replyText = ok
        ? `[offline:${session.agent}] permission=allowOnce (child=${isChild})`
        : decisionResult.autoDenied
          ? `[offline:${session.agent}] permission=auto-denied (no listener or open panel)`
          : `[offline:${session.agent}] permission=deny (child=${isChild})`;
      emitEvent({
        type: 'text.delta',
        sessionId: session.sessionId,
        turnId,
        text: replyText,
      });
      emitEvent({
        type: 'message.committed',
        sessionId: session.sessionId,
        turnId,
        text: replyText,
      });
      return {
        status: 'finished',
        text: replyText,
      };
    }

    // 5. Questionnaire directive: `[M4_TEST:QUESTION]` or `[M4_TEST:ANSWER_UNOBSERVED]`
    if (
      text.includes('[M4_TEST:QUESTION]') ||
      text.includes('[M4_TEST:ANSWER_UNOBSERVED]')
    ) {
      const qId = `q-${randomUUID().slice(0, 8)}`;
      const questionnaire: MiniAppAgentQuestionnaire = {
        schemaVersion: 2,
        id: qId,
        title: 'M4 Verification Questionnaire',
        mode: 'questionnaire',
        steps: [
          {
            id: 'step-1',
            header: 'Output mode',
            question: 'Choose the verification output format',
            selectionMode: 'single',
            options: [
              { id: 'compact', label: 'Compact summary' },
              { id: 'detailed', label: 'Detailed report' },
            ],
            allowOther: true,
          },
        ],
      };
      emitEvent({
        type: 'question.requested',
        sessionId: session.sessionId,
        turnId,
        requestId: qId,
        mode: 'questionnaire',
        request: questionnaire,
      });
      // Keep the session's single-run slot held briefly while `question.requested` is delivered
      // over IPC/SSE so premature `answer()` calls deterministically reject with BUSY(session_busy).
      const settled = await delayAbortable(150, signal);
      if (!settled || signal.aborted) {
        return { status: 'aborted' };
      }
      return {
        status: 'finished',
        pendingQuestion: {
          requestId: qId,
          mode: 'questionnaire',
          request: questionnaire,
          ...(text.includes('[M4_TEST:ANSWER_UNOBSERVED]')
            ? { contextTag: 'answer-unobserved' }
            : {}),
        },
      };
    }

    // 6. Standard deterministic turn with streaming deltas + tool cycle
    emitEvent({
      type: 'tool.started',
      sessionId: session.sessionId,
      turnId,
      name: 'workspace_inspect',
    });
    const ticked = await delayAbortable(5, signal);
    if (!ticked || signal.aborted) {
      return { status: 'aborted' };
    }
    emitEvent({
      type: 'tool.finished',
      sessionId: session.sessionId,
      turnId,
      name: 'workspace_inspect',
      ok: true,
    });

    const variantTag =
      model.variant !== undefined
        ? ` variant=${JSON.stringify(model.variant)}`
        : '';
    const effortTag = model.thinking?.effort
      ? ` effort=${model.thinking.effort}`
      : '';
    const chunks = [
      `[offline:${session.agent}] `,
      `model=${model.providerId}/${model.modelId}${variantTag}${effortTag} | `,
      `echo: ${text.slice(0, 200)}`,
    ];
    for (const chunk of chunks) {
      if (signal.aborted) return { status: 'aborted' };
      emitEvent({
        type: 'text.delta',
        sessionId: session.sessionId,
        turnId,
        text: chunk,
      });
    }
    const finalText = chunks.join('');
    emitEvent({
      type: 'message.committed',
      sessionId: session.sessionId,
      turnId,
      text: finalText,
    });
    return {
      status: 'finished',
      text: finalText,
    };
  }
}

/**
 * Unified Core Agent Gateway serving both Node-side `context.agent` (via U4 IPC bridge)
 * and Page-side `window.mcode.miniapp.agent` (via Core HTTP/SSE routes).
 */
export class MiniAppAgentGateway {
  readonly dataDir: string;
  readonly grantsPath: string;
  readonly sessionsPath: string;

  private readonly callbacks: MiniAppAgentGatewayHostCallbacks;
  private readonly offlineExecutor: MiniAppAgentTurnExecutor;
  private readonly allowOfflineTestExecutor: boolean;

  private readonly persistedGrants: PersistedGrantsFile;
  private readonly ownedSessions = new Map<string, MiniAppAgentHiddenSession>();
  /** Delegated child sessionId -> ownerPluginId for child permission replies. */
  private readonly childSessionOwners = new Map<string, string>();
  /** Active or queued run per sessionId (strict 1-turn-at-a-time per session). */
  private readonly sessionBusyRuns = new Map<string, string>();
  /** Per-app concurrency slots & FIFO queue. */
  private readonly appSlots = new Map<string, AppSlotState>();
  /** Active/queued handles indexed by internal runId. */
  private readonly activeRuns = new Map<string, ActiveRunHandle>();
  /** Active/queued page handles indexed by `${appId}:${externalRequestId}`. */
  private readonly activeExternalRequests = new Map<string, ActiveRunHandle>();
  /** Pending permission asks indexed by `${appId}:${requestId}`. */
  private readonly pendingPermissions = new Map<
    string,
    PendingPermissionEntry
  >();

  constructor(options: {
    readonly dataDir: string;
    readonly callbacks: MiniAppAgentGatewayHostCallbacks;
    readonly offlineExecutor?: MiniAppAgentTurnExecutor;
    /**
     * Enables the deterministic offline test executor when no live runtime executor is active.
     * Defaults to `false` so production `auto`/`live` runs fail with `AGENT_UNAVAILABLE` rather
     * than returning synthetic responses or interpreting `[M4_TEST:*]` directives.
     */
    readonly allowOfflineTestExecutor?: boolean;
  }) {
    this.dataDir = options.dataDir;
    this.grantsPath = path.join(this.dataDir, 'miniapp-agent-grants.json');
    this.sessionsPath = path.join(this.dataDir, 'miniapp-agent-sessions.json');
    this.callbacks = options.callbacks;
    this.offlineExecutor =
      options.offlineExecutor ?? new DeterministicOfflineMiniAppAgentExecutor();
    this.allowOfflineTestExecutor =
      options.allowOfflineTestExecutor ?? options.offlineExecutor !== undefined;
    this.persistedGrants = this.loadGrants();
    this.loadSessions();
  }

  private loadGrants(): PersistedGrantsFile {
    if (existsSync(this.grantsPath)) {
      try {
        const parsed = JSON.parse(
          readFileSync(this.grantsPath, 'utf8'),
        ) as Partial<PersistedGrantsFile>;
        if (
          parsed.grants &&
          typeof parsed.grants === 'object' &&
          !Array.isArray(parsed.grants)
        ) {
          return {
            schemaVersion: 1,
            updatedAt:
              typeof parsed.updatedAt === 'string'
                ? parsed.updatedAt
                : new Date().toISOString(),
            grants: { ...parsed.grants },
          };
        }
      } catch {
        // Fall through to clean state.
      }
    }
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      grants: {},
    };
  }

  private persistGrants(): void {
    this.persistedGrants.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.grantsPath, this.persistedGrants);
  }

  private loadSessions(): void {
    if (!existsSync(this.sessionsPath)) return;
    try {
      const parsed = JSON.parse(
        readFileSync(this.sessionsPath, 'utf8'),
      ) as Partial<PersistedSessionsFile>;
      if (!Array.isArray(parsed.sessions)) return;
      for (const item of parsed.sessions) {
        if (!item || typeof item !== 'object') continue;
        if (
          typeof item.sessionId !== 'string' ||
          typeof item.ownerPluginId !== 'string' ||
          typeof item.agent !== 'string' ||
          typeof item.workspaceDir !== 'string' ||
          !item.model
        ) {
          continue;
        }
        this.ownedSessions.set(item.sessionId, {
          sessionId: item.sessionId,
          ownerPluginId: item.ownerPluginId,
          agent: item.agent,
          workspaceDir: item.workspaceDir,
          model: cloneModelSelection(item.model),
          createdAtMs:
            typeof item.createdAtMs === 'number'
              ? item.createdAtMs
              : Date.now(),
          updatedAtMs:
            typeof item.updatedAtMs === 'number'
              ? item.updatedAtMs
              : Date.now(),
          origin: item.origin === 'page' ? 'page' : 'node',
          ...(typeof item.hostSessionId === 'string'
            ? { hostSessionId: item.hostSessionId }
            : {}),
          openedInSidePanel: false,
          ...(typeof item.runtimeSessionId === 'string'
            ? { runtimeSessionId: item.runtimeSessionId }
            : {}),
          turnCount: typeof item.turnCount === 'number' ? item.turnCount : 0,
          ...(typeof item.lastAssistantText === 'string'
            ? { lastAssistantText: item.lastAssistantText }
            : {}),
        });
      }
    } catch {
      // Ignore corrupt hidden session metadata file.
    }
  }

  private persistSessions(): void {
    const records: PersistedSessionRecord[] = [
      ...this.ownedSessions.values(),
    ].map((s) => ({
      sessionId: s.sessionId,
      ownerPluginId: s.ownerPluginId,
      agent: s.agent,
      workspaceDir: s.workspaceDir,
      model: cloneModelSelection(s.model),
      createdAtMs: s.createdAtMs,
      updatedAtMs: s.updatedAtMs,
      origin: s.origin,
      ...(s.hostSessionId ? { hostSessionId: s.hostSessionId } : {}),
      ...(s.runtimeSessionId ? { runtimeSessionId: s.runtimeSessionId } : {}),
      turnCount: s.turnCount,
      ...(s.lastAssistantText !== undefined
        ? { lastAssistantText: s.lastAssistantText }
        : {}),
    }));
    writeJsonAtomic(this.sessionsPath, {
      schemaVersion: 1,
      sessions: records,
    } satisfies PersistedSessionsFile);
  }

  /**
   * Synchronizes and persists a MiniApp's manifest-declared Agent authorization state in `<dataDir>`.
   */
  syncGrant(appId: string, meta: MiniAppAgentManifestMeta | undefined): void {
    const trimmed = appId.trim();
    if (!trimmed) return;
    const scopes = this.normalizeAccessScopes(meta?.agentAccess);
    const concurrency = this.normalizeConcurrency(meta?.agentConcurrency);
    const existing = this.persistedGrants.grants[trimmed];
    if (scopes.length === 0) {
      if (existing) {
        delete this.persistedGrants.grants[trimmed];
        this.persistGrants();
      }
      return;
    }
    const unchanged =
      existing &&
      existing.agentConcurrency === concurrency &&
      existing.agentAccess.length === scopes.length &&
      existing.agentAccess.every((s, idx) => s === scopes[idx]);
    if (unchanged) return;
    this.persistedGrants.grants[trimmed] = {
      agentAccess: scopes,
      agentConcurrency: concurrency,
      updatedAt: new Date().toISOString(),
    };
    this.persistGrants();
  }

  getPersistedGrant(appId: string):
    | {
        readonly agentAccess: readonly MiniAppAgentAccessScope[];
        readonly agentConcurrency: number;
        readonly updatedAt: string;
      }
    | undefined {
    return this.persistedGrants.grants[appId.trim()];
  }

  /** Returns true when `sessionId` is a private hidden MiniApp session (never shown in user lists). */
  isHiddenSession(sessionId: string): boolean {
    return this.ownedSessions.has(sessionId);
  }

  getHiddenSession(
    appId: string,
    sessionId: string,
  ): Readonly<MiniAppAgentHiddenSession> | undefined {
    const session = this.ownedSessions.get(sessionId);
    if (!session || session.ownerPluginId !== appId) return undefined;
    return session;
  }

  private normalizeAccessScopes(
    raw: readonly MiniAppAgentAccessScope[] | undefined,
  ): readonly MiniAppAgentAccessScope[] {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: MiniAppAgentAccessScope[] = [];
    for (const scope of raw) {
      if (
        (scope === 'session.run' || scope === 'session.read') &&
        !out.includes(scope)
      ) {
        out.push(scope);
      }
    }
    return out;
  }

  private normalizeConcurrency(raw: number | undefined): number {
    if (
      typeof raw === 'number' &&
      Number.isInteger(raw) &&
      raw >= MIN_AGENT_CONCURRENCY &&
      raw <= MAX_AGENT_CONCURRENCY
    ) {
      return raw;
    }
    return DEFAULT_AGENT_CONCURRENCY;
  }

  private resolveManifestAndAssertAccess(
    ctx: MiniAppAgentCallContext,
    requiredScope: MiniAppAgentAccessScope,
  ): {
    readonly appId: string;
    readonly access: readonly MiniAppAgentAccessScope[];
    readonly concurrency: number;
  } {
    const appId = ctx.appId.trim();
    if (!appId) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'MiniApp appId is required.',
      );
    }

    // Check stale generation before executing (restarted/retired process or page).
    if (ctx.generation !== undefined && this.callbacks.getActiveGeneration) {
      const currentGen = this.callbacks.getActiveGeneration(appId);
      if (currentGen !== undefined && currentGen !== ctx.generation) {
        throw new MiniAppAgentGatewayError(
          'AGENT_UNAVAILABLE',
          'MiniApp process generation is stale; runtime restarted.',
          { retryable: true },
        );
      }
    }

    const meta = this.callbacks.getManifestMeta(appId) ?? ctx.manifestOverride;
    const access = this.normalizeAccessScopes(meta?.agentAccess);
    const concurrency = this.normalizeConcurrency(meta?.agentConcurrency);
    this.syncGrant(appId, meta);

    if (!access.includes(requiredScope)) {
      throw new MiniAppAgentGatewayError(
        'NOT_PERMITTED',
        `MiniApp "${appId}" does not declare agentAccess "${requiredScope}".`,
        { retryable: false },
      );
    }
    return { appId, access, concurrency };
  }

  private resolveDefaultAgentName(ctx: MiniAppAgentCallContext): string {
    const agents = this.listAvailableAgents(ctx);
    const primary = agents.find((a) => a.primary);
    return primary?.name ?? normalizeAppDetailAgentName(ctx.appId);
  }

  private listAvailableAgents(
    ctx: MiniAppAgentCallContext,
  ): readonly MiniAppAgentAgentOption[] {
    const raw = this.callbacks.getAgents({
      appId: ctx.appId,
      isPage: ctx.caller === 'page',
      inChat: ctx.inChat,
      hostSessionId: ctx.hostSessionId,
    });
    // Never expose alias `main`.
    return raw.filter((a) => a.name.trim().toLowerCase() !== 'main');
  }

  private validateRequestedAgent(
    ctx: MiniAppAgentCallContext,
    agent: unknown,
  ): string {
    if (typeof agent !== 'string' || !agent.trim()) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'agent must be a non-empty string.',
      );
    }
    const trimmed = agent.trim();
    if (trimmed.toLowerCase() === 'main') {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'The alias "main" is not accepted as an agent name.',
      );
    }
    const available = this.listAvailableAgents(ctx);
    const matched = available.find((a) => a.name === trimmed);
    if (!matched) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        `Unknown agent "${trimmed}". Choose a canonical name returned by agents().`,
      );
    }
    return matched.name;
  }

  private validateModelSelection(
    ctx: MiniAppAgentCallContext,
    raw: unknown,
  ): MiniAppAgentModelSelection {
    if (!isPlainObject(raw)) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'model must be an object.',
      );
    }
    const allowedKeys = new Set([
      'providerId',
      'modelId',
      'variant',
      'thinking',
    ]);
    for (const key of Object.keys(raw)) {
      if (!allowedKeys.has(key)) {
        throw new MiniAppAgentGatewayError(
          'INVALID_ARGUMENTS',
          `Unexpected field "${key}" in model selection.`,
        );
      }
    }
    const providerId =
      typeof raw.providerId === 'string' ? raw.providerId.trim() : '';
    const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
    if (!providerId || !modelId) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'model.providerId and model.modelId must be non-empty strings.',
      );
    }

    const catalog = this.callbacks.getModels({
      appId: ctx.appId,
      isPage: ctx.caller === 'page',
      inChat: ctx.inChat,
      hostSessionId: ctx.hostSessionId,
    });
    const matchedOption: MiniAppAgentModelOption | undefined =
      catalog.models.find(
        (entry) => entry.providerId === providerId && entry.modelId === modelId,
      );
    if (!matchedOption) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        `Model "${providerId}/${modelId}" is not in the available models() catalog.`,
      );
    }

    let variant: string | undefined;
    if ('variant' in raw && raw.variant !== undefined) {
      if (typeof raw.variant !== 'string') {
        throw new MiniAppAgentGatewayError(
          'INVALID_ARGUMENTS',
          'model.variant must be a string.',
        );
      }
      if (
        matchedOption.variants &&
        matchedOption.variants.length > 0 &&
        !matchedOption.variants.includes(raw.variant)
      ) {
        throw new MiniAppAgentGatewayError(
          'INVALID_ARGUMENTS',
          `Model variant "${raw.variant}" is not supported by ${providerId}/${modelId}.`,
        );
      }
      // Explicitly preserve `''` (thinking off) distinct from absent `variant`.
      variant = raw.variant;
    }

    let thinking: { readonly effort: string } | undefined;
    if ('thinking' in raw && raw.thinking !== undefined) {
      if (
        !isPlainObject(raw.thinking) ||
        typeof raw.thinking.effort !== 'string'
      ) {
        throw new MiniAppAgentGatewayError(
          'INVALID_ARGUMENTS',
          'model.thinking must be an object with string effort.',
        );
      }
      const effort = raw.thinking.effort.trim();
      if (!effort) {
        throw new MiniAppAgentGatewayError(
          'INVALID_ARGUMENTS',
          'model.thinking.effort must not be empty.',
        );
      }
      if (
        matchedOption.thinking?.efforts &&
        matchedOption.thinking.efforts.length > 0 &&
        !matchedOption.thinking.efforts.includes(effort)
      ) {
        throw new MiniAppAgentGatewayError(
          'INVALID_ARGUMENTS',
          `Thinking effort "${effort}" is not supported by ${providerId}/${modelId}.`,
        );
      }
      thinking = { effort };
    }

    return {
      providerId,
      modelId,
      ...(variant !== undefined ? { variant } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
    };
  }

  private resolveMiniAppOwnAgentDir(appId: string, agentName: string): string {
    const dir = path.join(this.dataDir, 'agents', agentName, 'miniapps', appId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private createHiddenSession(
    ctx: MiniAppAgentCallContext,
    explicitAgent?: string,
    explicitModel?: MiniAppAgentModelSelection,
  ): MiniAppAgentHiddenSession {
    const agent =
      explicitAgent !== undefined
        ? this.validateRequestedAgent(ctx, explicitAgent)
        : this.resolveDefaultAgentName(ctx);

    const catalog = this.callbacks.getModels({
      appId: ctx.appId,
      isPage: ctx.caller === 'page',
      inChat: ctx.inChat,
      hostSessionId: ctx.hostSessionId,
    });
    const baseModel =
      ctx.caller === 'page' && ctx.inChat && catalog.host
        ? catalog.host
        : catalog.default;
    const model = explicitModel
      ? cloneModelSelection(explicitModel)
      : cloneModelSelection(baseModel);

    const hostDir =
      ctx.caller === 'page' && ctx.inChat
        ? this.callbacks.resolveHostWorkspaceDir?.({
            appId: ctx.appId,
            hostSessionId: ctx.hostSessionId,
            inChat: ctx.inChat,
          })
        : undefined;
    const workspaceDir = hostDir?.trim()
      ? hostDir.trim()
      : this.resolveMiniAppOwnAgentDir(ctx.appId, agent);

    const now = Date.now();
    const sessionId = `ma_sess_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const session: MiniAppAgentHiddenSession = {
      sessionId,
      ownerPluginId: ctx.appId,
      agent,
      workspaceDir,
      model,
      createdAtMs: now,
      updatedAtMs: now,
      origin: ctx.caller,
      ...(ctx.hostSessionId ? { hostSessionId: ctx.hostSessionId } : {}),
      openedInSidePanel: false,
      turnCount: 0,
    };
    this.ownedSessions.set(sessionId, session);
    this.persistSessions();
    return session;
  }

  private getOwnedSessionOrThrow(
    appId: string,
    sessionId: string,
  ): MiniAppAgentHiddenSession {
    const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!trimmed) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'sessionId must be a non-empty string.',
      );
    }
    const session = this.ownedSessions.get(trimmed);
    if (!session || session.ownerPluginId !== appId) {
      throw new MiniAppAgentGatewayError(
        'SESSION_NOT_FOUND',
        `Session "${trimmed}" does not belong to MiniApp "${appId}".`,
        { retryable: false },
      );
    }
    return session;
  }

  private validateExternalRequestId(
    appId: string,
    requestId: unknown,
  ): string | undefined {
    if (requestId === undefined) return undefined;
    if (
      typeof requestId !== 'string' ||
      requestId.length < 1 ||
      requestId.length > 128
    ) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'requestId must be a string of 1 to 128 characters.',
      );
    }
    const key = `${appId}:${requestId}`;
    if (this.activeExternalRequests.has(key)) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        `Duplicate active requestId "${requestId}".`,
      );
    }
    return requestId;
  }

  private getOrCreateSlotState(appId: string): AppSlotState {
    let slot = this.appSlots.get(appId);
    if (!slot) {
      slot = { activeCount: 0, queue: [] };
      this.appSlots.set(appId, slot);
    }
    return slot;
  }

  private async acquireRunSlot(input: {
    readonly appId: string;
    readonly maxConcurrency: number;
    readonly handle: ActiveRunHandle;
    readonly sessionIdForQueueEvent?: string;
    readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
  }): Promise<void> {
    const slot = this.getOrCreateSlotState(input.appId);
    if (input.handle.controller.signal.aborted) {
      throw new MiniAppAgentGatewayError(
        'REQUEST_CANCELLED',
        'Request was cancelled before start.',
        {
          retryable: true,
        },
      );
    }

    if (slot.activeCount < input.maxConcurrency) {
      slot.activeCount += 1;
      input.handle.state = 'running';
      return;
    }

    const maxQueueLen = QUEUE_MULTIPLIER * input.maxConcurrency;
    if (slot.queue.length >= maxQueueLen) {
      throw new MiniAppAgentGatewayError(
        'BUSY',
        `Agent run queue is full for MiniApp "${input.appId}" (limit ${maxQueueLen}).`,
        { retryable: true, reason: 'queue_full' },
      );
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        handle: input.handle,
        resolve: () => {
          input.handle.controller.signal.removeEventListener('abort', onAbort);
          input.handle.cancelFromQueue = undefined;
          input.handle.state = 'running';
          resolve();
        },
        reject: (err) => {
          input.handle.controller.signal.removeEventListener('abort', onAbort);
          input.handle.cancelFromQueue = undefined;
          reject(err);
        },
      };

      const cancelFromQueue = () => {
        const idx = slot.queue.indexOf(waiter);
        if (idx >= 0) {
          slot.queue.splice(idx, 1);
          waiter.reject(
            new MiniAppAgentGatewayError(
              'REQUEST_CANCELLED',
              'Queued agent run was cancelled before execution.',
              { retryable: true },
            ),
          );
        }
      };

      const onAbort = () => cancelFromQueue();
      input.handle.cancelFromQueue = cancelFromQueue;
      slot.queue.push(waiter);
      const position = slot.queue.length;
      input.handle.controller.signal.addEventListener('abort', onAbort, {
        once: true,
      });

      // Emit `run.queued` once with 1-based position.
      try {
        input.onEvent?.({
          type: 'run.queued',
          ...(input.sessionIdForQueueEvent
            ? { sessionId: input.sessionIdForQueueEvent }
            : {}),
          position,
        });
      } catch {
        // Isolate observer callback errors.
      }
    });
  }

  private releaseRunSlot(appId: string): void {
    const slot = this.appSlots.get(appId);
    if (!slot) return;
    while (slot.queue.length > 0) {
      const next = slot.queue.shift();
      if (!next) break;
      if (next.handle.controller.signal.aborted) {
        next.reject(
          new MiniAppAgentGatewayError(
            'REQUEST_CANCELLED',
            'Queued agent run was cancelled before execution.',
            { retryable: true },
          ),
        );
        continue;
      }
      // Hand slot directly to next waiter (activeCount stays unchanged).
      next.resolve();
      return;
    }
    slot.activeCount = Math.max(0, slot.activeCount - 1);
  }

  models(ctx: MiniAppAgentCallContext): MiniAppAgentModels {
    this.resolveManifestAndAssertAccess(ctx, 'session.run');
    const result = this.callbacks.getModels({
      appId: ctx.appId,
      isPage: ctx.caller === 'page',
      inChat: ctx.inChat,
      hostSessionId: ctx.hostSessionId,
    });
    return {
      models: result.models.map((m) => ({
        providerId: m.providerId,
        modelId: m.modelId,
        displayName: m.displayName,
        ...(m.variants ? { variants: [...m.variants] } : {}),
        ...(m.thinking
          ? {
              thinking: {
                efforts: [...m.thinking.efforts],
                ...(m.thinking.default ? { default: m.thinking.default } : {}),
              },
            }
          : {}),
      })),
      default: cloneModelSelection(result.default),
      ...(ctx.caller === 'page' && ctx.inChat && result.host
        ? { host: cloneModelSelection(result.host) }
        : {}),
    };
  }

  agents(ctx: MiniAppAgentCallContext): MiniAppAgentAgents {
    this.resolveManifestAndAssertAccess(ctx, 'session.run');
    return {
      agents: this.listAvailableAgents(ctx).map((a) => ({
        name: a.name,
        displayName: a.displayName,
        primary: a.primary,
      })),
    };
  }

  create(input: MiniAppAgentCreateCallInput): MiniAppAgentCreateResult {
    this.resolveManifestAndAssertAccess(input, 'session.run');
    const session = this.createHiddenSession(input, input.agent);
    return { sessionId: session.sessionId };
  }

  open(input: MiniAppAgentOpenCallInput): void {
    const { appId } = this.resolveManifestAndAssertAccess(input, 'session.run');
    if (input.caller === 'page' && input.inChat === false) {
      throw new MiniAppAgentGatewayError(
        'NOT_PERMITTED',
        'agent.open() requires the MiniApp to be open in a chat.',
        { retryable: false },
      );
    }
    const session = this.getOwnedSessionOrThrow(appId, input.sessionId);
    session.openedInSidePanel = true;
    this.callbacks.onOpenSessionInSidePanel?.({
      appId,
      sessionId: session.sessionId,
      hostSessionId: input.hostSessionId,
    });
  }

  /**
   * Notifies the gateway that the user closed a session tab opened via `open(sessionId)`.
   * Any waiting permission without an `onEvent` listener is immediately auto-denied.
   */
  closeOpenedSession(appId: string, sessionId: string): void {
    const session = this.ownedSessions.get(sessionId);
    if (!session || session.ownerPluginId !== appId) return;
    session.openedInSidePanel = false;
    for (const [key, entry] of [...this.pendingPermissions.entries()]) {
      if (
        entry.appId === appId &&
        entry.rootSessionId === sessionId &&
        !entry.hasEventListener &&
        !entry.settled
      ) {
        entry.settled = true;
        if (this.pendingPermissions.get(key) === entry) {
          this.pendingPermissions.delete(key);
        }
        entry.resolve({ decision: 'deny', autoDenied: true });
      }
    }
  }

  reply(input: MiniAppAgentReplyCallInput): void {
    const { appId } = this.resolveManifestAndAssertAccess(input, 'session.run');
    if (input.decision !== 'allowOnce' && input.decision !== 'deny') {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'reply.decision must be "allowOnce" or "deny" (allowAlways is never permitted).',
      );
    }
    const sessionId =
      typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    const requestId =
      typeof input.requestId === 'string' ? input.requestId.trim() : '';
    if (!sessionId || !requestId) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'reply requires non-empty sessionId and requestId.',
      );
    }

    const key = `${appId}:${requestId}`;
    const pending = this.pendingPermissions.get(key);
    const ownsRootSession =
      this.ownedSessions.get(sessionId)?.ownerPluginId === appId;
    const ownsChildSession = this.childSessionOwners.get(sessionId) === appId;

    if (!ownsRootSession && !ownsChildSession) {
      throw new MiniAppAgentGatewayError(
        'SESSION_NOT_FOUND',
        `Session "${sessionId}" is not owned by MiniApp "${appId}".`,
      );
    }

    if (!pending || pending.settled || pending.sessionId !== sessionId) {
      throw new MiniAppAgentGatewayError(
        'REQUEST_NOT_FOUND',
        `Permission request "${requestId}" is unknown or already settled.`,
      );
    }

    pending.settled = true;
    if (this.pendingPermissions.get(key) === pending) {
      this.pendingPermissions.delete(key);
    }
    pending.resolve({
      decision: input.decision,
      autoDenied: false,
    });
  }

  async run(input: MiniAppAgentRunCallInput): Promise<MiniAppAgentRunResult> {
    const { appId, concurrency } = this.resolveManifestAndAssertAccess(
      input,
      'session.run',
    );

    if (typeof input.text !== 'string' || input.text.length === 0) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'run.text must be a non-empty string.',
      );
    }
    if (input.text.length > MAX_AGENT_RUN_TEXT_LENGTH) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        `run.text exceeds maximum length of ${MAX_AGENT_RUN_TEXT_LENGTH} UTF-16 code units.`,
      );
    }

    // Passing `agent` when continuing an existing session is strictly INVALID_ARGUMENTS.
    if (input.sessionId !== undefined && input.agent !== undefined) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'A session never changes its agent; omit "agent" when continuing an existing sessionId.',
      );
    }

    const validatedModel =
      input.model !== undefined
        ? this.validateModelSelection(input, input.model)
        : undefined;
    const externalRequestId = this.validateExternalRequestId(
      appId,
      input.requestId,
    );

    // Validate agent upfront (before slot acquisition) if starting a new session.
    const validatedAgent =
      input.sessionId === undefined && input.agent !== undefined
        ? this.validateRequestedAgent(input, input.agent)
        : undefined;

    // Validate ownership & single-turn-per-session lock when continuing an existing session.
    let existingSession: MiniAppAgentHiddenSession | undefined;
    if (input.sessionId !== undefined) {
      existingSession = this.getOwnedSessionOrThrow(appId, input.sessionId);
      if (this.sessionBusyRuns.has(existingSession.sessionId)) {
        throw new MiniAppAgentGatewayError(
          'BUSY',
          `Session "${existingSession.sessionId}" already has a turn in progress.`,
          { retryable: true, reason: 'session_busy' },
        );
      }
    }

    return this.executeScheduledTurn({
      kind: 'run',
      ctx: input,
      appId,
      maxConcurrency: concurrency,
      existingSession,
      validatedAgent,
      validatedModel,
      externalRequestId,
      text: input.text,
      hasEventListener: input.hasEventListener ?? Boolean(input.onEvent),
      signal: input.signal,
      onEvent: input.onEvent,
    });
  }

  async answer(
    input: MiniAppAgentAnswerCallInput,
  ): Promise<MiniAppAgentRunResult> {
    const { appId, concurrency } = this.resolveManifestAndAssertAccess(
      input,
      'session.run',
    );

    const session = this.getOwnedSessionOrThrow(appId, input.sessionId);
    const questionRequestId =
      typeof input.requestId === 'string' ? input.requestId.trim() : '';
    if (!questionRequestId) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'answer requires a non-empty questionnaire requestId/questionId.',
      );
    }
    if (!Array.isArray(input.answers) || input.answers.length === 0) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        'answer.answers must be a non-empty array.',
      );
    }
    for (let i = 0; i < input.answers.length; i += 1) {
      const ans = input.answers[i];
      if (
        !isPlainObject(ans) ||
        typeof ans.stepId !== 'string' ||
        !ans.stepId.trim() ||
        !Array.isArray(ans.selectedOptionIds) ||
        !ans.selectedOptionIds.every((id) => typeof id === 'string') ||
        typeof ans.selectedOther !== 'boolean' ||
        (ans.otherText !== undefined && typeof ans.otherText !== 'string') ||
        (ans.skipped !== undefined && typeof ans.skipped !== 'boolean')
      ) {
        throw new MiniAppAgentGatewayError(
          'INVALID_ARGUMENTS',
          `answer.answers[${i}] has invalid shape.`,
        );
      }
    }

    const validatedModel =
      input.model !== undefined
        ? this.validateModelSelection(input, input.model)
        : undefined;
    const externalRequestId = this.validateExternalRequestId(
      appId,
      input.cancelRequestId,
    );

    // Calling `answer` while the paused `run` still holds the session slot MUST reject with BUSY.
    if (this.sessionBusyRuns.has(session.sessionId)) {
      throw new MiniAppAgentGatewayError(
        'BUSY',
        `Session "${session.sessionId}" still has an active run in flight; await the paused run before calling answer.`,
        { retryable: true, reason: 'session_busy' },
      );
    }

    if (
      !session.pendingQuestion ||
      session.pendingQuestion.requestId !== questionRequestId
    ) {
      throw new MiniAppAgentGatewayError(
        'REQUEST_NOT_FOUND',
        `Questionnaire "${questionRequestId}" is unknown or already settled for session "${session.sessionId}".`,
      );
    }

    return this.executeScheduledTurn({
      kind: 'answer',
      ctx: input,
      appId,
      maxConcurrency: concurrency,
      existingSession: session,
      validatedModel,
      externalRequestId,
      answers: input.answers,
      questionRequestId,
      hasEventListener: input.hasEventListener ?? Boolean(input.onEvent),
      signal: input.signal,
      onEvent: input.onEvent,
    });
  }

  private async executeScheduledTurn(params: {
    readonly kind: 'run' | 'answer';
    readonly ctx: MiniAppAgentCallContext;
    readonly appId: string;
    readonly maxConcurrency: number;
    readonly existingSession?: MiniAppAgentHiddenSession;
    readonly validatedAgent?: string;
    readonly validatedModel?: MiniAppAgentModelSelection;
    readonly externalRequestId?: string;
    readonly text?: string;
    readonly answers?: readonly MiniAppAgentQuestionAnswer[];
    readonly questionRequestId?: string;
    readonly hasEventListener: boolean;
    readonly signal?: AbortSignal;
    readonly onEvent?: (event: MiniAppAgentRunEvent) => void;
  }): Promise<MiniAppAgentRunResult> {
    const runId = `run_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const controller = new AbortController();

    const onExternalAbort = () => controller.abort();
    if (params.signal) {
      if (params.signal.aborted) {
        controller.abort();
      } else {
        params.signal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }

    const handle: ActiveRunHandle = {
      runId,
      appId: params.appId,
      source: params.ctx.caller,
      caller: params.ctx.caller,
      generation: params.ctx.generation,
      externalRequestId: params.externalRequestId,
      sessionId: params.existingSession?.sessionId,
      hasEventListener: params.hasEventListener,
      controller,
      state: 'queued',
    };

    const externalKey = params.externalRequestId
      ? `${params.appId}:${params.externalRequestId}`
      : undefined;
    this.activeRuns.set(runId, handle);
    if (externalKey) {
      this.activeExternalRequests.set(externalKey, handle);
    }

    let lockedSessionId: string | undefined;
    if (params.existingSession) {
      lockedSessionId = params.existingSession.sessionId;
      this.sessionBusyRuns.set(lockedSessionId, runId);
    }

    let slotAcquired = false;
    try {
      await this.acquireRunSlot({
        appId: params.appId,
        maxConcurrency: params.maxConcurrency,
        handle,
        sessionIdForQueueEvent: params.existingSession?.sessionId,
        onEvent: params.onEvent,
      });
      slotAcquired = true;

      if (controller.signal.aborted) {
        throw new MiniAppAgentGatewayError(
          'REQUEST_CANCELLED',
          'Request cancelled before turn started.',
        );
      }

      // Resolve or create hidden session now that slot is acquired.
      let session: MiniAppAgentHiddenSession;
      if (params.existingSession) {
        session = params.existingSession;
        if (params.validatedModel) {
          session.model = cloneModelSelection(params.validatedModel);
        }
      } else {
        session = this.createHiddenSession(
          params.ctx,
          params.validatedAgent,
          params.validatedModel,
        );
        lockedSessionId = session.sessionId;
        this.sessionBusyRuns.set(lockedSessionId, runId);
      }

      // For `answer`, atomically verify and consume the pending questionnaire.
      let answeredContextTag: string | undefined;
      if (params.kind === 'answer') {
        if (
          !session.pendingQuestion ||
          session.pendingQuestion.requestId !== params.questionRequestId
        ) {
          throw new MiniAppAgentGatewayError(
            'REQUEST_NOT_FOUND',
            `Questionnaire "${params.questionRequestId}" is no longer pending.`,
          );
        }
        answeredContextTag = session.pendingQuestion.contextTag;
        session.pendingQuestion = undefined;
      } else {
        // Starting a fresh `run` clears any stale unanswered questionnaire on that session.
        session.pendingQuestion = undefined;
      }

      const executor =
        this.callbacks.getLiveExecutor?.() ??
        (this.allowOfflineTestExecutor ? this.offlineExecutor : undefined);
      if (!executor) {
        throw new MiniAppAgentGatewayError(
          'AGENT_UNAVAILABLE',
          'MiniApp Agent runtime is unavailable; configure a model API key to run Agent turns.',
          { retryable: true },
        );
      }

      const turnId = `turn_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const activeModel = cloneModelSelection(session.model);

      const emittedQuestionIds = new Set<string>();
      const safeEmit = (event: MiniAppAgentRunEvent): void => {
        if (event.type === 'question.requested') {
          emittedQuestionIds.add(event.requestId);
        }
        try {
          params.onEvent?.(event);
        } catch {
          // Never allow user callback error to crash Core gateway.
        }
      };

      safeEmit({
        type: 'turn.started',
        sessionId: session.sessionId,
        turnId,
        model: activeModel,
      });

      const runPermissions: PendingPermissionEntry[] = [];
      const requestPermission = async (
        prompt: MiniAppAgentPermissionPrompt,
      ): Promise<MiniAppAgentPermissionDecisionResult> => {
        if (controller.signal.aborted) {
          return { decision: 'deny', autoDenied: true };
        }
        const sidePanelCanAnswer =
          session.openedInSidePanel &&
          Boolean(
            this.callbacks.canSidePanelAnswerPermissions?.({
              appId: params.appId,
              sessionId: session.sessionId,
            }),
          );
        const canAnswer = params.hasEventListener || sidePanelCanAnswer;
        if (!canAnswer) {
          return { decision: 'deny', autoDenied: true };
        }

        return new Promise<MiniAppAgentPermissionDecisionResult>((resolve) => {
          const permKey = `${params.appId}:${prompt.requestId}`;
          const entry: PendingPermissionEntry = {
            appId: params.appId,
            source: params.ctx.caller,
            generation: params.ctx.generation,
            requestId: prompt.requestId,
            sessionId: prompt.sessionId,
            rootSessionId: session.sessionId,
            runId,
            hasEventListener: params.hasEventListener,
            settled: false,
            resolve: (result) => {
              controller.signal.removeEventListener('abort', onAbortPerm);
              resolve(result);
            },
          };
          const onAbortPerm = () => {
            if (entry.settled) return;
            entry.settled = true;
            if (this.pendingPermissions.get(permKey) === entry) {
              this.pendingPermissions.delete(permKey);
            }
            entry.resolve({ decision: 'deny', autoDenied: true });
          };
          controller.signal.addEventListener('abort', onAbortPerm, {
            once: true,
          });
          this.pendingPermissions.set(permKey, entry);
          runPermissions.push(entry);

          safeEmit({
            type: 'permission.requested',
            sessionId: prompt.sessionId,
            ...(prompt.turnId ? { turnId: prompt.turnId } : {}),
            requestId: prompt.requestId,
            toolName: prompt.toolName,
            ...(prompt.toolInput !== undefined
              ? { toolInput: prompt.toolInput }
              : {}),
            reason: prompt.reason,
          });
        });
      };

      let output: MiniAppAgentExecutorTurnOutput;
      try {
        output = await executor.executeTurn({
          kind: params.kind,
          appId: params.appId,
          session,
          turnId,
          model: activeModel,
          text: params.text,
          answers: params.answers,
          answeredQuestionId: params.questionRequestId,
          answeredQuestionContextTag: answeredContextTag,
          signal: controller.signal,
          emitEvent: safeEmit,
          requestPermission,
          registerChildSession: (childId) => {
            this.childSessionOwners.set(childId, params.appId);
          },
        });
      } catch (error) {
        if (error instanceof MiniAppAgentGatewayError) throw error;
        if (error instanceof MiniAppAgentOutcomeUnknownError) {
          throw new MiniAppAgentGatewayError(
            'AGENT_OUTCOME_UNKNOWN',
            error.message,
            {
              retryable: false,
            },
          );
        }
        if (params.kind === 'answer') {
          throw new MiniAppAgentGatewayError(
            'AGENT_OUTCOME_UNKNOWN',
            error instanceof Error
              ? error.message
              : 'Answer continuation outcome unknown.',
            { retryable: false },
          );
        }
        throw new MiniAppAgentGatewayError(
          'AGENT_OUTCOME_UNKNOWN',
          error instanceof Error
            ? error.message
            : 'Agent execution outcome unknown.',
          { retryable: false },
        );
      } finally {
        // Release any lingering permission entries belonging to this run (identity-checked).
        for (const entry of runPermissions) {
          if (!entry.settled) {
            entry.settled = true;
            const permKey = `${entry.appId}:${entry.requestId}`;
            if (this.pendingPermissions.get(permKey) === entry) {
              this.pendingPermissions.delete(permKey);
            }
            entry.resolve({ decision: 'deny', autoDenied: true });
          }
        }
      }

      if (output.runtimeSessionId) {
        session.runtimeSessionId = output.runtimeSessionId;
      }
      session.turnCount += 1;
      session.updatedAtMs = Date.now();
      if (output.text !== undefined) {
        session.lastAssistantText = output.text;
      }
      if (output.pendingQuestion) {
        session.pendingQuestion = output.pendingQuestion;
        if (!emittedQuestionIds.has(output.pendingQuestion.requestId)) {
          safeEmit({
            type: 'question.requested',
            sessionId: session.sessionId,
            turnId,
            requestId: output.pendingQuestion.requestId,
            mode: output.pendingQuestion.mode,
            request: output.pendingQuestion.request,
          });
        }
      }
      this.persistSessions();

      safeEmit({
        type: 'turn.finished',
        sessionId: session.sessionId,
        turnId,
        status: output.status,
        ...(output.text !== undefined ? { text: output.text } : {}),
        ...(output.error ? { error: output.error } : {}),
      });

      return {
        sessionId: session.sessionId,
        turnId,
        model: activeModel,
        status: output.status,
        ...(output.text !== undefined ? { text: output.text } : {}),
        ...(output.error ? { error: output.error } : {}),
        ...(output.pendingQuestion
          ? {
              pendingQuestion: {
                requestId: output.pendingQuestion.requestId,
                mode: output.pendingQuestion.mode,
                request: output.pendingQuestion.request,
              },
            }
          : {}),
      };
    } finally {
      handle.state = 'settled';
      if (params.signal) {
        params.signal.removeEventListener('abort', onExternalAbort);
      }
      this.activeRuns.delete(runId);
      if (
        externalKey &&
        this.activeExternalRequests.get(externalKey) === handle
      ) {
        this.activeExternalRequests.delete(externalKey);
      }
      if (
        lockedSessionId &&
        this.sessionBusyRuns.get(lockedSessionId) === runId
      ) {
        this.sessionBusyRuns.delete(lockedSessionId);
      }
      if (slotAcquired) {
        this.releaseRunSlot(params.appId);
      }
    }
  }

  /**
   * Cancels one active/queued run by `requestId`, or all active/queued runs for an app/generation.
   * Page-scoped `cancelAll: true` cancels ONLY `source === 'page'` runs so Node-side `context.agent`
   * background runs survive page reloads/closes.
   * Unknown or already-finished `requestId` values are silently ignored per spec.
   */
  cancel(input: MiniAppAgentCancelCallInput): void {
    const appId = input.appId.trim();
    if (!appId) return;

    if (input.cancelAll) {
      this.cancelAppRuns(appId, input.generation, input.caller);
      return;
    }

    if (typeof input.requestId === 'string' && input.requestId.trim()) {
      const key = `${appId}:${input.requestId.trim()}`;
      const handle = this.activeExternalRequests.get(key);
      if (!handle) return;
      if (input.caller && handle.source !== input.caller) return;
      if (handle.state === 'queued' && handle.cancelFromQueue) {
        handle.cancelFromQueue();
      } else {
        handle.controller.abort();
      }
    }
  }

  /**
   * Cancels all in-flight and queued runs (both page and node) on process stop/restart/rotation.
   */
  cancelProcessRuns(appId: string, generation?: string): void {
    this.cancelAppRuns(appId, generation, undefined);
  }

  /**
   * Immediately cancels in-flight and queued runs for a MiniApp, optionally scoped by
   * `generation` and/or `source` (`'page'` vs `'node'`).
   */
  cancelAppRuns(
    appId: string,
    generation?: string,
    source?: 'node' | 'page',
  ): void {
    const trimmed = appId.trim();
    for (const handle of [...this.activeRuns.values()]) {
      if (handle.appId !== trimmed) continue;
      if (source !== undefined && handle.source !== source) continue;
      if (
        generation !== undefined &&
        handle.generation !== undefined &&
        handle.generation !== generation
      ) {
        continue;
      }
      if (handle.state === 'queued' && handle.cancelFromQueue) {
        handle.cancelFromQueue();
      } else {
        handle.controller.abort();
      }
    }
    for (const [key, entry] of [...this.pendingPermissions.entries()]) {
      if (entry.appId !== trimmed) continue;
      if (source !== undefined && entry.source !== source) continue;
      if (entry.settled) continue;
      const run = this.activeRuns.get(entry.runId);
      const entryGen = run?.generation ?? entry.generation;
      if (
        generation !== undefined &&
        entryGen !== undefined &&
        entryGen !== generation
      ) {
        continue;
      }
      entry.settled = true;
      if (this.pendingPermissions.get(key) === entry) {
        this.pendingPermissions.delete(key);
      }
      entry.resolve({ decision: 'deny', autoDenied: true });
    }
  }

  /** 3.1.4 `session.read`: read current host chat (`session()`) or a single visible user session (`session(sessionId)`). */
  session(input: MiniAppAgentSessionReadInput): MiniAppAgentSessionInfo {
    this.resolveManifestAndAssertAccess(input, 'session.read');

    const requestedId =
      typeof input.sessionId === 'string' && input.sessionId.trim()
        ? input.sessionId.trim()
        : undefined;

    if (!requestedId) {
      if (input.inChat !== true) {
        throw new MiniAppAgentGatewayError(
          'NOT_PERMITTED',
          'agent.session() with no argument requires the MiniApp to be open in a chat.',
          { retryable: false },
        );
      }
      const current = this.callbacks.getCurrentHostSession?.({
        appId: input.appId,
        hostSessionId: input.hostSessionId,
        inChat: input.inChat,
      });
      if (!current) {
        throw new MiniAppAgentGatewayError(
          'NOT_PERMITTED',
          'No active host chat session is associated with this MiniApp view.',
          { retryable: false },
        );
      }
      return current;
    }

    // Never expose hidden private MiniApp sessions via `session.read`.
    if (this.ownedSessions.has(requestedId)) {
      throw new MiniAppAgentGatewayError(
        'SESSION_NOT_FOUND',
        `Session "${requestedId}" was not found.`,
      );
    }

    const found = this.callbacks.getUserSessionById?.(requestedId);
    if (!found) {
      throw new MiniAppAgentGatewayError(
        'SESSION_NOT_FOUND',
        `Session "${requestedId}" was not found.`,
      );
    }
    return found;
  }

  /** 3.1.4 `session.read`: list visible user sessions (excluding all hidden MiniApp sessions). */
  sessions(ctx: MiniAppAgentCallContext): MiniAppAgentSessionsResult {
    this.resolveManifestAndAssertAccess(ctx, 'session.read');
    const all = this.callbacks.listUserSessions?.() ?? [];
    return {
      sessions: all.filter((s) => !this.ownedSessions.has(s.sessionId)),
    };
  }

  /**
   * Builds the U4 `MiniAppAgentHostBridge` adapter injected into `@mavis/local-runtime-v2`
   * so Node-side `context.agent` IPC calls route directly through this Core Agent Gateway.
   */
  createHostBridge(): MiniAppAgentHostBridge {
    const toContext = (
      caller: MiniAppAgentCallerContext,
    ): MiniAppAgentCallContext => ({
      appId: caller.pluginId,
      caller: 'node',
      generation: caller.processGeneration,
      manifestOverride: {
        agentAccess: caller.agentAccess,
        ...(caller.agentConcurrency !== undefined
          ? { agentConcurrency: caller.agentConcurrency }
          : {}),
      },
    });

    return {
      run: (caller, input, options) =>
        this.run({
          ...toContext(caller),
          text: input.text,
          ...(input.sessionId !== undefined
            ? { sessionId: input.sessionId }
            : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.agent !== undefined ? { agent: input.agent } : {}),
          hasEventListener: options.hasEventListener,
          signal: options.signal,
          onEvent: options.onEvent,
        }),
      answer: (caller, input, options) =>
        this.answer({
          ...toContext(caller),
          sessionId: input.sessionId,
          requestId: input.requestId,
          answers: input.answers,
          ...(input.model !== undefined ? { model: input.model } : {}),
          hasEventListener: options.hasEventListener,
          signal: options.signal,
          onEvent: options.onEvent,
        }),
      reply: async (caller, input) => {
        this.reply({
          ...toContext(caller),
          sessionId: input.sessionId,
          requestId: input.requestId,
          decision: input.decision,
        });
      },
      models: async (caller) => {
        const res = this.models(toContext(caller));
        return {
          models: res.models,
          default: res.default,
        };
      },
      agents: async (caller) => this.agents(toContext(caller)),
      create: async (caller, input) =>
        this.create({
          ...toContext(caller),
          ...(input?.agent !== undefined ? { agent: input.agent } : {}),
        }),
      onProcessClosed: ({ pluginId, processGeneration }) => {
        this.cancelProcessRuns(pluginId, processGeneration);
      },
    };
  }

  /** Cancels all active runs and clears transient runtime maps on Core shutdown. */
  close(): void {
    for (const handle of [...this.activeRuns.values()]) {
      if (handle.state === 'queued' && handle.cancelFromQueue) {
        handle.cancelFromQueue();
      } else {
        handle.controller.abort();
      }
    }
    for (const [key, entry] of [...this.pendingPermissions.entries()]) {
      if (!entry.settled) {
        entry.settled = true;
        this.pendingPermissions.delete(key);
        entry.resolve({ decision: 'deny', autoDenied: true });
      }
    }
    this.activeRuns.clear();
    this.activeExternalRequests.clear();
    this.sessionBusyRuns.clear();
    this.appSlots.clear();
  }
}
