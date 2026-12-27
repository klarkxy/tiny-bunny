import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import type {
  FileDiffInfoView,
  TurnDiffView,
} from '@mavis/protocol/local';
import type {
  CoreHookCreateInput,
  CoreHookDefinitionInput,
  CoreHookDeleteInput,
  CoreHookEditMeta,
  CoreHookScopeToggleInput,
  CoreHookToggleInput,
  CoreHookUpdateInput,
} from '@tiny-bunny/core-contract';
import type {
  CliCronDefinition,
  CliCronInput,
  CliCronPage,
  CliCronPageQuery,
  CliCronRun,
  CliCronSchedule,
  CliCronSessionTarget,
  CliDiffFile,
  CliHookEntry,
  CliHookList,
  CliHookScope,
  CliHookScopeRef,
  CliMemoryChange,
  CliMemoryProfile,
  CliMemoryRole,
  CliMemoryState,
  CliMemoryTopic,
  CliMemoryTopicDetail,
  CliSandboxViolation,
  CliSessionDiff,
  CliTurnDiff,
  CliTurnDiffMutationResult,
  CliTurnDiffSelector,
  ConversationId,
  ModelRef,
} from '@tiny-bunny/shared-contract';
import { TINY_BUNNY_ROLE_AGENT_NAMES } from '../agents/index.js';
import type { TinyBunnyRuntimeHost } from '../runtime-host.js';
import type { VisibleConversationSessionContext } from './cli-extensions-service.js';
import { HttpError } from './validation.js';

const MAX_DIFF_FILES = 100;
const MAX_PATCH_BYTES_PER_FILE = 32 * 1024;
const MAX_TOTAL_PATCH_BYTES = 256 * 1024;
const MAX_MEMORY_PROFILE_BYTES = 256 * 1024;
const MAX_CRON_TRIGGER_CACHE = 200;
const CRON_TRIGGER_CACHE_TTL_MS = 10 * 60_000;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const SAFE_CHANGESET_ID_RE = /^[A-Za-z0-9._:@-]{1,160}$/u;
const SAFE_TOPIC_HANDLE_RE = /^topic_[0-9a-f]{16}$/u;
const VALID_MEMORY_ROLES: ReadonlySet<CliMemoryRole> = new Set(['bunny', 'planner', 'worker']);

const VALID_VIOLATION_OPERATIONS: ReadonlySet<CliSandboxViolation['operation']> = new Set([
  'delete_denied',
  'write_denied',
  'read_denied',
  'network_denied',
  'local_access_denied',
  'unknown',
]);

const VALID_VIOLATION_SOURCES: ReadonlySet<CliSandboxViolation['source']> = new Set([
  'profile',
  'proxy',
  'backend',
  'runtime',
]);

const VALID_VIOLATION_TARGETS: ReadonlySet<CliSandboxViolation['target']> = new Set([
  'workspace',
  'git',
  'runtime-data',
  'session-temp',
  'filesystem-other',
  'network',
  'local-service',
  'unknown',
]);

export interface CliBridgesServiceDeps {
  readonly dataDir: string;
  readonly isOfflineMode: () => boolean;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly getBunnyAgentName: () => string;
  readonly getBunnyMainSessionId: () => string | undefined;
  readonly resolveVisibleConversationSession: (
    conversationId: string,
  ) => Promise<VisibleConversationSessionContext | undefined>;
  readonly toPublicSessionHandle: (runtimeSessionId: string) => ConversationId | undefined;
  readonly resolveAuthorizedFolderPath: (folderId: string) => string;
  readonly toRuntimeProviderId?: (providerId: string) => string;
}

interface CachedCronTrigger {
  readonly createdAtMs: number;
  readonly promise: Promise<CliCronRun>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapBridgeError(error: unknown, fallbackMessage: string): HttpError {
  if (error instanceof HttpError) return error;
  const rec = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown } | undefined;
  const code = typeof rec?.code === 'string' && rec.code.trim() ? rec.code.trim() : undefined;
  const message =
    typeof rec?.message === 'string' && rec.message.trim()
      ? rec.message.trim()
      : fallbackMessage;

  if (code === 'LOCAL_HOOK_CONFIG_CONFLICT') {
    return new HttpError(409, code, message);
  }
  if (code === 'LOCAL_HOOK_NOT_FOUND' || code === 'CRON_NOT_FOUND' || code === 'SESSION_NOT_FOUND') {
    return new HttpError(404, code, message);
  }
  if (
    code === 'LOCAL_HOOK_SCOPE_INVALID' ||
    code === 'LOCAL_HOOK_PROJECT_DIR_INVALID' ||
    code === 'LOCAL_HOOK_DEFINITION_INVALID' ||
    code === 'LOCAL_HOOK_CONFIG_INVALID' ||
    code === 'LOCAL_HOOK_LIMIT_EXCEEDED' ||
    code === 'CRON_VALIDATION_ERROR' ||
    code === 'INVALID_SCHEDULE'
  ) {
    return new HttpError(400, code, message);
  }
  const status =
    typeof rec?.status === 'number'
      ? rec.status
      : typeof rec?.statusCode === 'number'
        ? rec.statusCode
        : undefined;
  if (status && status >= 400 && status < 600) {
    return new HttpError(status, code ?? 'BRIDGE_ERROR', message);
  }
  if (/not found/iu.test(message)) {
    return new HttpError(404, code ?? 'NOT_FOUND', message);
  }
  if (/conflict|revision/iu.test(message)) {
    return new HttpError(409, code ?? 'CONFLICT', message);
  }
  if (/invalid|required|must be|unsupported/iu.test(message)) {
    return new HttpError(400, code ?? 'VALIDATION_ERROR', message);
  }
  return new HttpError(502, code ?? 'BRIDGE_ERROR', message);
}

function parseModelRefFromRuntime(raw: string | null | undefined): ModelRef | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) {
    return { providerId: 'minimax', modelId: trimmed };
  }
  return {
    providerId: trimmed.slice(0, slashIdx),
    modelId: trimmed.slice(slashIdx + 1),
  };
}

function formatModelRefForRuntime(
  ref: ModelRef | null | undefined,
  toRuntimeProviderId?: (providerId: string) => string,
): string | null | undefined {
  if (ref === undefined) return undefined;
  if (ref === null) return null;
  const rawProvider = ref.providerId.trim();
  const modelId = ref.modelId.trim();
  if (!rawProvider || !modelId || CONTROL_CHAR_RE.test(rawProvider) || CONTROL_CHAR_RE.test(modelId)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '定时任务模型配置无效。');
  }
  const providerId = toRuntimeProviderId ? toRuntimeProviderId(rawProvider) : rawProvider;
  return `${providerId}/${modelId}`;
}

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function validateCronSchedule(schedule: CliCronSchedule): CliCronSchedule {
  if (schedule.kind === 'once') {
    if (
      typeof schedule.runAtMs !== 'number' ||
      !Number.isFinite(schedule.runAtMs) ||
      schedule.runAtMs <= 0
    ) {
      throw new HttpError(400, 'VALIDATION_ERROR', '一次性定时任务需要有效的触发时间戳。');
    }
    return { kind: 'once', runAtMs: Math.trunc(schedule.runAtMs) };
  }
  if (schedule.kind === 'recurring') {
    const expression = schedule.expression.trim();
    const timezone = schedule.timezone.trim();
    if (!expression || CONTROL_CHAR_RE.test(expression)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '周期定时任务缺少有效的 Cron 表达式。');
    }
    if (!timezone || CONTROL_CHAR_RE.test(timezone)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '周期定时任务缺少有效的时区名称。');
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      throw new HttpError(400, 'VALIDATION_ERROR', `无效的时区 "${timezone}"。`);
    }
    if (schedule.maxRuns !== undefined) {
      if (!Number.isInteger(schedule.maxRuns) || schedule.maxRuns < 1) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'maxRuns 必须是大于 0 的整数。');
      }
    }
    return {
      kind: 'recurring',
      expression,
      timezone,
      ...(schedule.maxRuns !== undefined ? { maxRuns: schedule.maxRuns } : {}),
    };
  }
  throw new HttpError(400, 'VALIDATION_ERROR', '不支持的定时任务调度类型。');
}

function mapDiffKind(status?: string): CliDiffFile['kind'] {
  const lower = (status ?? '').trim().toLowerCase();
  if (lower === 'added' || lower === 'add' || lower === 'a' || lower === 'created') return 'added';
  if (lower === 'modified' || lower === 'modify' || lower === 'm' || lower === 'changed') {
    return 'modified';
  }
  if (lower === 'deleted' || lower === 'delete' || lower === 'd' || lower === 'removed') {
    return 'deleted';
  }
  if (lower === 'renamed' || lower === 'rename' || lower === 'r') return 'renamed';
  return 'unknown';
}

function isPathInsideWorkspace(candidateAbs: string, workspaceAbs: string): boolean {
  const normCandidate =
    process.platform === 'win32'
      ? path.resolve(candidateAbs).toLowerCase()
      : path.resolve(candidateAbs);
  const normWorkspace =
    process.platform === 'win32'
      ? path.resolve(workspaceAbs).toLowerCase()
      : path.resolve(workspaceAbs);
  if (normCandidate === normWorkspace) return false;
  const rel = path.relative(normWorkspace, normCandidate);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Normalizes and confines a diff file path to a workspace-relative POSIX path.
 * Returns `undefined` if the path is external, absolute outside the workspace, or traverses `..`.
 */
function normalizeSafeRelativePath(rawFile: string, workspaceDir?: string): string | undefined {
  const trimmed = rawFile.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return undefined;

  let relCandidate: string;
  const isWinDrive = /^[A-Za-z]:[\\/]/u.test(trimmed);
  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  const isPosixAbs = trimmed.startsWith('/');

  if (isWinDrive || isUnc || isPosixAbs || path.isAbsolute(trimmed)) {
    if (!workspaceDir) return undefined;
    const absWorkspace = path.resolve(workspaceDir);
    const absCandidate = path.resolve(trimmed);
    if (!isPathInsideWorkspace(absCandidate, absWorkspace)) {
      return undefined;
    }
    relCandidate = path.relative(absWorkspace, absCandidate);
  } else {
    relCandidate = trimmed;
  }

  const posixNormalized = path.posix.normalize(relCandidate.replaceAll('\\', '/'));
  const cleaned = posixNormalized.replace(/^\.\//u, '');
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned === '..' ||
    cleaned.startsWith('../') ||
    cleaned.startsWith('/') ||
    /^[A-Za-z]:/u.test(cleaned) ||
    cleaned.split('/').some((seg) => seg === '..')
  ) {
    return undefined;
  }
  return cleaned;
}

function renderUnifiedPatchText(file: FileDiffInfoView): string | undefined {
  if (typeof file.diff === 'string' && file.diff.length > 0) {
    return file.diff;
  }
  if (file.patch && Array.isArray(file.patch.hunks) && file.patch.hunks.length > 0) {
    const lines: string[] = [];
    for (const hunk of file.patch.hunks) {
      lines.push(
        `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      );
      if (Array.isArray(hunk.lines)) {
        for (const line of hunk.lines) {
          lines.push(line);
        }
      }
    }
    return lines.join('\n');
  }
  return undefined;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function redactPatchText(
  rawPatch: string,
  hostRoots: { readonly workspaceDir?: string; readonly dataDir: string; readonly homeDir: string },
): string {
  let text = rawPatch;

  // Replace known host root paths (both native separators and forward-slash variants).
  const rootReplacements: Array<[string | undefined, string]> = [
    [hostRoots.workspaceDir, '<workspace>'],
    [hostRoots.dataDir, '<data>'],
    [hostRoots.homeDir, '<home>'],
  ];
  for (const [root, placeholder] of rootReplacements) {
    if (!root || root.length < 3) continue;
    const variants = new Set([root, root.replaceAll('\\', '/')]);
    for (const variant of variants) {
      const re = new RegExp(escapeRegExp(variant), process.platform === 'win32' ? 'giu' : 'gu');
      text = text.replace(re, placeholder);
    }
  }

  // Redact common credentials / API keys / tokens inside diff lines.
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, 'Bearer [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/gu, '[REDACTED]')
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|authorization)\b\s*[:=]\s*["']?)([^"'\r\n\s]{6,})(["']?)/giu,
      '$1[REDACTED]$3',
    );

  return text;
}

function truncateUtf8(input: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: input.length > 0 };
  const buf = Buffer.from(input, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text: input, truncated: false };
  }
  let end = maxBytes;
  // Back off UTF-8 continuation bytes so we never split a multi-byte character.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

function computeTopicHandle(role: CliMemoryRole, agentName: string, rawTopicName: string): string {
  const digest = createHash('sha256')
    .update(`${role}\0${agentName}\0${rawTopicName}`)
    .digest('hex')
    .slice(0, 16);
  return `topic_${digest}`;
}

export class CliBridgesService {
  private readonly deps: CliBridgesServiceDeps;
  private readonly cronTriggerCache = new Map<string, CachedCronTrigger>();
  private memoryConfigChain: Promise<void> = Promise.resolve();

  constructor(deps: CliBridgesServiceDeps) {
    this.deps = deps;
  }

  private async requireLiveHost(): Promise<TinyBunnyRuntimeHost> {
    if (this.deps.isOfflineMode()) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        '离线模式下暂不可用，请先启用实时运行时。',
      );
    }
    const host = this.deps.getLiveRuntimeHost() ?? (await this.deps.ensureLiveRuntime());
    if (!host) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        '实时运行时当前不可用，请先配置模型来源或启动运行时。',
      );
    }
    return host;
  }

  private async requireCronService() {
    const host = await this.requireLiveHost();
    const cron = host.host.desktopBridges?.cron;
    if (!cron) {
      throw new HttpError(
        503,
        'CRON_UNAVAILABLE',
        '当前运行时未开放定时任务（Cron V2）能力。',
      );
    }
    return { host, cron };
  }

  private async requireHookConfig() {
    const host = await this.requireLiveHost();
    const hookConfig = host.host.desktopBridges?.hookConfig;
    if (!hookConfig) {
      throw new HttpError(
        503,
        'HOOKS_UNAVAILABLE',
        '当前运行时未开放钩子配置管理能力。',
      );
    }
    return { host, hookConfig };
  }

  private async requireDiffBridge() {
    const host = await this.requireLiveHost();
    const diff = host.host.desktopBridges?.diff;
    if (!diff) {
      throw new HttpError(
        503,
        'DIFF_UNAVAILABLE',
        '当前运行时未开放会话变更对比能力。',
      );
    }
    return { host, diff };
  }

  // ---------------------------------------------------------------------------
  // 1. Cron V2
  // ---------------------------------------------------------------------------

  private mapCronTargetToPublic(
    target: { readonly mode: 'new' } | { readonly mode: 'sessionId'; readonly sessionId?: string },
  ): CliCronSessionTarget {
    if (target.mode === 'sessionId' && target.sessionId) {
      const publicHandle = this.deps.toPublicSessionHandle(target.sessionId);
      if (publicHandle) {
        return { mode: 'sessionId', sessionId: publicHandle };
      }
    }
    return { mode: 'new' };
  }

  private async resolveCronSessionTargetForRuntime(
    target: CliCronSessionTarget,
  ): Promise<{ readonly mode: 'new' } | { readonly mode: 'sessionId'; readonly sessionId: string }> {
    if (target.mode === 'new') {
      return { mode: 'new' };
    }
    const rawId = typeof target.sessionId === 'string' ? target.sessionId.trim() : '';
    if (!rawId) {
      throw new HttpError(400, 'VALIDATION_ERROR', '指定会话模式必须提供可见会话标识。');
    }
    const resolved = await this.deps.resolveVisibleConversationSession(rawId);
    if (!resolved) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '定时任务只能绑定可见用户会话，不允许绑定隐藏、小程序或已失效会话。',
      );
    }
    return { mode: 'sessionId', sessionId: resolved.sessionId };
  }

  private mapCronDefinitionView(view: {
    readonly cronId: string;
    readonly name: string;
    readonly prompt: string;
    readonly schedule:
      | { readonly kind: 'once'; readonly runAtMs: number }
      | {
          readonly kind: 'recurring';
          readonly expression: string;
          readonly timezone?: string;
          readonly maxRuns?: number;
        };
    readonly enabled: boolean;
    readonly sessionTarget:
      | { readonly mode: 'new' }
      | { readonly mode: 'sessionId'; readonly sessionId?: string };
    readonly model?: string | null;
    readonly nextRunAtMs?: number;
    readonly createdAtMs: number;
    readonly updatedAtMs: number;
    readonly consumedAtMs?: number;
  }): CliCronDefinition {
    const schedule: CliCronSchedule =
      view.schedule.kind === 'once'
        ? { kind: 'once', runAtMs: view.schedule.runAtMs }
        : {
            kind: 'recurring',
            expression: view.schedule.expression,
            timezone: view.schedule.timezone?.trim() || defaultTimezone(),
            ...(view.schedule.maxRuns !== undefined ? { maxRuns: view.schedule.maxRuns } : {}),
          };
    const model = parseModelRefFromRuntime(view.model);
    return {
      cronId: view.cronId,
      name: view.name,
      prompt: view.prompt,
      schedule,
      sessionTarget: this.mapCronTargetToPublic(view.sessionTarget),
      ...(model !== undefined ? { model } : {}),
      enabled: view.enabled,
      ...(view.nextRunAtMs !== undefined ? { nextRunAtMs: view.nextRunAtMs } : {}),
      createdAtMs: view.createdAtMs,
      updatedAtMs: view.updatedAtMs,
      ...(view.consumedAtMs !== undefined ? { consumedAtMs: view.consumedAtMs } : {}),
    };
  }

  private mapCronRunView(view: {
    readonly runId: string;
    readonly cronId: string;
    readonly triggerSource: 'manual' | 'scheduled';
    readonly sessionId?: string;
    readonly status: 'pending' | 'delivered' | 'failed';
    readonly createdAtMs: number;
    readonly deliveredAtMs?: number;
    readonly failedAtMs?: number;
    readonly errorCode?: string;
  }): CliCronRun {
    const publicSessionId = view.sessionId
      ? this.deps.toPublicSessionHandle(view.sessionId)
      : undefined;
    const base = {
      runId: view.runId,
      cronId: view.cronId,
      triggerSource: view.triggerSource,
      ...(publicSessionId ? { sessionId: publicSessionId } : {}),
      createdAtMs: view.createdAtMs,
    };
    if (view.status === 'delivered') {
      return {
        ...base,
        status: 'delivered',
        ...(view.deliveredAtMs !== undefined ? { deliveredAtMs: view.deliveredAtMs } : {}),
      };
    }
    if (view.status === 'failed') {
      return {
        ...base,
        status: 'failed',
        ...(view.failedAtMs !== undefined ? { failedAtMs: view.failedAtMs } : {}),
        ...(view.errorCode ? { errorCode: view.errorCode } : {}),
      };
    }
    return {
      ...base,
      status: 'pending',
    };
  }

  private pruneCronTriggerCache(): void {
    const now = Date.now();
    for (const [key, entry] of this.cronTriggerCache.entries()) {
      if (now - entry.createdAtMs > CRON_TRIGGER_CACHE_TTL_MS) {
        this.cronTriggerCache.delete(key);
      }
    }
    while (this.cronTriggerCache.size > MAX_CRON_TRIGGER_CACHE) {
      const oldest = this.cronTriggerCache.keys().next().value;
      if (!oldest) break;
      this.cronTriggerCache.delete(oldest);
    }
  }

  async listCronDefinitions(query: CliCronPageQuery = {}): Promise<CliCronPage<CliCronDefinition>> {
    const { cron } = await this.requireCronService();
    const limit =
      query.limit !== undefined ? Math.min(100, Math.max(1, Math.trunc(query.limit))) : undefined;
    try {
      const page = cron.listDefinitions({
        includeDeleted: false,
        ...(query.cursor?.trim() ? { cursor: query.cursor.trim() } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return {
        items: page.items.map((item) => this.mapCronDefinitionView(item)),
        hasMore: Boolean(page.hasMore),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    } catch (error) {
      throw mapBridgeError(error, '读取定时任务列表失败。');
    }
  }

  async getCronDefinition(cronId: string): Promise<CliCronDefinition> {
    const { cron } = await this.requireCronService();
    const trimmedId = cronId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'cronId 不能为空。');
    }
    let found;
    try {
      found = cron.getDefinition(trimmedId);
    } catch (error) {
      throw mapBridgeError(error, '读取定时任务详情失败。');
    }
    if (!found || found.deletedAtMs !== undefined) {
      throw new HttpError(404, 'CRON_NOT_FOUND', `未找到定时任务 "${trimmedId}"。`);
    }
    return this.mapCronDefinitionView(found);
  }

  async createCronDefinition(input: CliCronInput): Promise<CliCronDefinition> {
    const { cron } = await this.requireCronService();
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    if (!name || CONTROL_CHAR_RE.test(name)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '定时任务名称不能为空。');
    }
    if (!prompt) {
      throw new HttpError(400, 'VALIDATION_ERROR', '定时任务提示词不能为空。');
    }
    const schedule = validateCronSchedule(input.schedule);
    const sessionTarget = await this.resolveCronSessionTargetForRuntime(input.sessionTarget);
    const model = formatModelRefForRuntime(input.model, this.deps.toRuntimeProviderId);

    try {
      const created = await cron.createDefinition(
        {
          name,
          agentName: this.deps.getBunnyAgentName(),
          prompt,
          schedule,
          sessionTarget,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(model !== undefined ? { model } : {}),
        },
        { mutationSource: 'ui' },
      );
      return this.mapCronDefinitionView(created);
    } catch (error) {
      throw mapBridgeError(error, '创建定时任务失败。');
    }
  }

  async updateCronDefinition(
    cronId: string,
    patch: Partial<CliCronInput>,
  ): Promise<CliCronDefinition> {
    const { cron } = await this.requireCronService();
    const trimmedId = cronId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'cronId 不能为空。');
    }
    const existing = cron.getDefinition(trimmedId);
    if (!existing || existing.deletedAtMs !== undefined) {
      throw new HttpError(404, 'CRON_NOT_FOUND', `未找到定时任务 "${trimmedId}"。`);
    }

    const nextName = patch.name !== undefined ? patch.name.trim() : undefined;
    if (nextName !== undefined && (!nextName || CONTROL_CHAR_RE.test(nextName))) {
      throw new HttpError(400, 'VALIDATION_ERROR', '定时任务名称无效。');
    }
    const nextPrompt = patch.prompt !== undefined ? patch.prompt.trim() : undefined;
    if (nextPrompt !== undefined && !nextPrompt) {
      throw new HttpError(400, 'VALIDATION_ERROR', '定时任务提示词不能为空。');
    }
    const nextSchedule = patch.schedule !== undefined ? validateCronSchedule(patch.schedule) : undefined;
    const nextSessionTarget =
      patch.sessionTarget !== undefined
        ? await this.resolveCronSessionTargetForRuntime(patch.sessionTarget)
        : undefined;
    const hasModelKey = Object.prototype.hasOwnProperty.call(patch, 'model');
    const nextModel = hasModelKey
      ? formatModelRefForRuntime(patch.model, this.deps.toRuntimeProviderId)
      : undefined;

    try {
      const updated = await cron.updateDefinition(
        {
          cronId: trimmedId,
          ...(nextName !== undefined ? { name: nextName } : {}),
          ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
          ...(nextSchedule !== undefined ? { schedule: nextSchedule } : {}),
          ...(nextSessionTarget !== undefined ? { sessionTarget: nextSessionTarget } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(hasModelKey ? { model: nextModel ?? null } : {}),
        },
        { mutationSource: 'ui' },
      );
      return this.mapCronDefinitionView(updated);
    } catch (error) {
      throw mapBridgeError(error, '更新定时任务失败。');
    }
  }

  async deleteCronDefinition(cronId: string): Promise<void> {
    const { cron } = await this.requireCronService();
    const trimmedId = cronId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'cronId 不能为空。');
    }
    const existing = cron.getDefinition(trimmedId);
    if (!existing || existing.deletedAtMs !== undefined) {
      throw new HttpError(404, 'CRON_NOT_FOUND', `未找到定时任务 "${trimmedId}"。`);
    }
    try {
      await cron.deleteDefinition({ cronId: trimmedId }, { mutationSource: 'ui' });
    } catch (error) {
      throw mapBridgeError(error, '删除定时任务失败。');
    }
  }

  async setCronEnabled(cronId: string, enabled: boolean): Promise<CliCronDefinition> {
    return this.updateCronDefinition(cronId, { enabled });
  }

  async triggerCronRun(cronId: string, requestId: string): Promise<CliCronRun> {
    const { cron } = await this.requireCronService();
    const trimmedId = cronId.trim();
    const trimmedReqId = requestId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'cronId 不能为空。');
    }
    if (!trimmedReqId || trimmedReqId.length > 128 || CONTROL_CHAR_RE.test(trimmedReqId)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '手动触发定时任务必须提供有效的 requestId。');
    }

    this.pruneCronTriggerCache();
    const cacheKey = `${trimmedId}\0${trimmedReqId}`;
    const existingCached = this.cronTriggerCache.get(cacheKey);
    if (existingCached) {
      return existingCached.promise;
    }

    const promise = (async () => {
      const def = cron.getDefinition(trimmedId);
      if (!def || def.deletedAtMs !== undefined) {
        throw new HttpError(404, 'CRON_NOT_FOUND', `未找到定时任务 "${trimmedId}"。`);
      }
      try {
        const run = await cron.triggerManualRun(trimmedId, {
          triggerSource: 'ui',
          requestId: trimmedReqId,
        });
        return this.mapCronRunView(run);
      } catch (error) {
        throw mapBridgeError(error, '手动触发定时任务失败。');
      }
    })();

    this.cronTriggerCache.set(cacheKey, { createdAtMs: Date.now(), promise });
    try {
      return await promise;
    } catch (error) {
      // Do not cache transient errors under this requestId so caller can safely retry.
      this.cronTriggerCache.delete(cacheKey);
      throw error;
    }
  }

  async listCronRuns(cronId: string, query: CliCronPageQuery = {}): Promise<CliCronPage<CliCronRun>> {
    const { cron } = await this.requireCronService();
    const trimmedId = cronId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'cronId 不能为空。');
    }
    const existing = cron.getDefinition(trimmedId);
    if (!existing || existing.deletedAtMs !== undefined) {
      throw new HttpError(404, 'CRON_NOT_FOUND', `未找到定时任务 "${trimmedId}"。`);
    }
    const limit =
      query.limit !== undefined ? Math.min(100, Math.max(1, Math.trunc(query.limit))) : undefined;
    try {
      const page = cron.listRuns({
        cronId: trimmedId,
        ...(query.cursor?.trim() ? { cursor: query.cursor.trim() } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return {
        items: page.items.map((item) => this.mapCronRunView(item)),
        hasMore: Boolean(page.hasMore),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    } catch (error) {
      throw mapBridgeError(error, '读取定时任务运行历史失败。');
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Hooks Management (Zero raw command / configPath leakage to Renderer)
  // ---------------------------------------------------------------------------

  private resolveHookScope(
    scope: CliHookScope,
    folderId?: string,
  ): {
    readonly runtimeRef: { readonly scope: 'user' } | { readonly scope: 'project'; readonly projectDir: string };
    readonly publicRef: CliHookScopeRef;
  } {
    if (scope === 'user') {
      if (folderId !== undefined && folderId.trim().length > 0) {
        throw new HttpError(400, 'VALIDATION_ERROR', '用户级钩子不允许指定项目文件夹。');
      }
      return {
        runtimeRef: { scope: 'user' },
        publicRef: { scope: 'user' },
      };
    }
    if (scope === 'project') {
      const trimmedFolder = typeof folderId === 'string' ? folderId.trim() : '';
      if (!trimmedFolder) {
        throw new HttpError(400, 'VALIDATION_ERROR', '项目级钩子必须指定已授权的项目文件夹。');
      }
      const projectDir = this.deps.resolveAuthorizedFolderPath(trimmedFolder);
      return {
        runtimeRef: { scope: 'project', projectDir },
        publicRef: { scope: 'project', folderId: trimmedFolder },
      };
    }
    throw new HttpError(400, 'VALIDATION_ERROR', '无效的钩子作用域（仅支持 user 或 project）。');
  }

  private mapHookEntryToPublic(entry: {
    readonly hookId: string;
    readonly definition: {
      readonly event: string;
      readonly name?: string;
      readonly timeoutSeconds?: number;
    };
    readonly enabled: boolean;
    readonly errorCode?: string;
  }): CliHookEntry {
    return {
      hookId: entry.hookId,
      ...(entry.definition.name?.trim() ? { name: entry.definition.name.trim() } : {}),
      event: entry.definition.event,
      enabled: entry.enabled,
      ...(entry.definition.timeoutSeconds !== undefined
        ? { timeoutSeconds: entry.definition.timeoutSeconds }
        : {}),
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    };
  }

  private mapHookListToPublic(
    view: {
      readonly config: {
        readonly revision: string;
        readonly enabled: boolean;
        readonly errorCode?: 'LOCAL_HOOK_CONFIG_INVALID';
      };
      readonly hooks: ReadonlyArray<{
        readonly hookId: string;
        readonly definition: {
          readonly event: string;
          readonly name?: string;
          readonly timeoutSeconds?: number;
        };
        readonly enabled: boolean;
        readonly errorCode?: string;
      }>;
    },
    publicRef: CliHookScopeRef,
  ): CliHookList {
    return {
      ...publicRef,
      revision: view.config.revision,
      enabled: view.config.enabled,
      hooks: view.hooks.map((h) => this.mapHookEntryToPublic(h)),
      ...(view.config.errorCode === 'LOCAL_HOOK_CONFIG_INVALID'
        ? { errorCode: 'LOCAL_HOOK_CONFIG_INVALID' as const }
        : {}),
    };
  }

  private validateHookDefinitionInput(def: CoreHookDefinitionInput): CoreHookDefinitionInput {
    const event = def.event.trim();
    const command = def.command.trim();
    if (!event || CONTROL_CHAR_RE.test(event)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '钩子事件类型不能为空。');
    }
    if (!command || CONTROL_CHAR_RE.test(command)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '钩子执行命令不能为空。');
    }
    const matcher = def.matcher !== undefined ? def.matcher.trim() : undefined;
    if (matcher !== undefined && CONTROL_CHAR_RE.test(matcher)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'matcher 包含非法控制字符。');
    }
    const commandWindows =
      def.commandWindows !== undefined ? def.commandWindows.trim() : undefined;
    if (commandWindows !== undefined && CONTROL_CHAR_RE.test(commandWindows)) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'commandWindows 包含非法控制字符。');
    }
    const name = def.name !== undefined ? def.name.trim() : undefined;
    if (name !== undefined && CONTROL_CHAR_RE.test(name)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '钩子名称包含非法控制字符。');
    }
    if (def.timeoutSeconds !== undefined) {
      if (
        typeof def.timeoutSeconds !== 'number' ||
        !Number.isInteger(def.timeoutSeconds) ||
        def.timeoutSeconds < 1 ||
        def.timeoutSeconds > 10
      ) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'timeoutSeconds 必须是 1 到 10 秒之间的整数。');
      }
    }
    return {
      event,
      command,
      ...(matcher ? { matcher } : {}),
      ...(commandWindows ? { commandWindows } : {}),
      ...(def.timeoutSeconds !== undefined ? { timeoutSeconds: def.timeoutSeconds } : {}),
      ...(name ? { name } : {}),
    };
  }

  async listHooks(scope: CliHookScope, folderId?: string): Promise<CliHookList> {
    const { hookConfig } = await this.requireHookConfig();
    const { runtimeRef, publicRef } = this.resolveHookScope(scope, folderId);
    try {
      const view = await hookConfig.list(runtimeRef);
      return this.mapHookListToPublic(view, publicRef);
    } catch (error) {
      throw mapBridgeError(error, '读取钩子列表失败。');
    }
  }

  /** Main-only edit prefill metadata; NEVER forward `definition` or `configPath` to Renderer. */
  async getHookEditMeta(
    scope: CliHookScope,
    folderId?: string,
    hookId?: string,
  ): Promise<CoreHookEditMeta> {
    const { hookConfig } = await this.requireHookConfig();
    const { runtimeRef, publicRef } = this.resolveHookScope(scope, folderId);
    let view;
    try {
      view = await hookConfig.list(runtimeRef);
    } catch (error) {
      throw mapBridgeError(error, '读取钩子编辑信息失败。');
    }
    const trimmedHookId = hookId?.trim();
    if (!trimmedHookId) {
      return {
        scope: publicRef.scope,
        ...(publicRef.scope === 'project' ? { folderId: publicRef.folderId } : {}),
        revision: view.config.revision,
      };
    }
    const found = view.hooks.find((h) => h.hookId === trimmedHookId);
    if (!found) {
      throw new HttpError(404, 'LOCAL_HOOK_NOT_FOUND', `未找到钩子 "${trimmedHookId}"。`);
    }
    return {
      scope: publicRef.scope,
      ...(publicRef.scope === 'project' ? { folderId: publicRef.folderId } : {}),
      revision: view.config.revision,
      hookId: found.hookId,
      enabled: found.enabled,
      definition: {
        event: found.definition.event,
        command: found.definition.command,
        ...(found.definition.matcher !== undefined ? { matcher: found.definition.matcher } : {}),
        ...(found.definition.commandWindows !== undefined
          ? { commandWindows: found.definition.commandWindows }
          : {}),
        ...(found.definition.timeoutSeconds !== undefined
          ? { timeoutSeconds: found.definition.timeoutSeconds }
          : {}),
        ...(found.definition.name !== undefined ? { name: found.definition.name } : {}),
      },
    };
  }

  async createHook(input: CoreHookCreateInput): Promise<CliHookList & { readonly hookId: string }> {
    const { hookConfig } = await this.requireHookConfig();
    const { runtimeRef, publicRef } = this.resolveHookScope(
      input.scope,
      input.scope === 'project' ? input.folderId : undefined,
    );
    const definition = this.validateHookDefinitionInput(input.definition);
    try {
      const result = await hookConfig.create(runtimeRef, input.expectedRevision, definition);
      return {
        ...this.mapHookListToPublic(result, publicRef),
        hookId: result.hookId,
      };
    } catch (error) {
      throw mapBridgeError(error, '创建钩子失败。');
    }
  }

  async updateHook(
    hookId: string,
    input: CoreHookUpdateInput,
  ): Promise<CliHookList & { readonly hookId: string }> {
    const { hookConfig } = await this.requireHookConfig();
    const trimmedId = hookId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'hookId 不能为空。');
    }
    const { runtimeRef, publicRef } = this.resolveHookScope(
      input.scope,
      input.scope === 'project' ? input.folderId : undefined,
    );
    const definition = this.validateHookDefinitionInput(input.definition);
    try {
      const result = await hookConfig.update(
        runtimeRef,
        trimmedId,
        input.expectedRevision,
        definition,
      );
      return {
        ...this.mapHookListToPublic(result, publicRef),
        hookId: result.hookId,
      };
    } catch (error) {
      throw mapBridgeError(error, '更新钩子失败。');
    }
  }

  async deleteHook(hookId: string, input: CoreHookDeleteInput): Promise<CliHookList> {
    const { hookConfig } = await this.requireHookConfig();
    const trimmedId = hookId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'hookId 不能为空。');
    }
    const { runtimeRef, publicRef } = this.resolveHookScope(
      input.scope,
      input.scope === 'project' ? input.folderId : undefined,
    );
    try {
      const result = await hookConfig.delete(runtimeRef, trimmedId, input.expectedRevision);
      return this.mapHookListToPublic(result, publicRef);
    } catch (error) {
      throw mapBridgeError(error, '删除钩子失败。');
    }
  }

  async setHookEnabled(hookId: string, input: CoreHookToggleInput): Promise<CliHookList> {
    const { hookConfig } = await this.requireHookConfig();
    const trimmedId = hookId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'hookId 不能为空。');
    }
    const { runtimeRef, publicRef } = this.resolveHookScope(
      input.scope,
      input.scope === 'project' ? input.folderId : undefined,
    );
    try {
      const result = await hookConfig.setHookEnabled(
        runtimeRef,
        trimmedId,
        input.enabled,
        input.expectedRevision,
      );
      return this.mapHookListToPublic(result, publicRef);
    } catch (error) {
      throw mapBridgeError(error, '切换钩子启停状态失败。');
    }
  }

  async setHookScopeEnabled(input: CoreHookScopeToggleInput): Promise<CliHookList> {
    const { hookConfig } = await this.requireHookConfig();
    const { runtimeRef, publicRef } = this.resolveHookScope(
      input.scope,
      input.scope === 'project' ? input.folderId : undefined,
    );
    try {
      const result = await hookConfig.setScopeEnabled(
        runtimeRef,
        input.enabled,
        input.expectedRevision,
      );
      return this.mapHookListToPublic(result, publicRef);
    } catch (error) {
      throw mapBridgeError(error, '切换钩子作用域开关失败。');
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Session & Turn Diff (Confined workspace-relative paths + redacted & capped)
  // ---------------------------------------------------------------------------

  private sanitizeDiffFiles(
    rawFiles: readonly FileDiffInfoView[] | undefined,
    workspaceDir?: string,
  ): CliSessionDiff {
    const list = Array.isArray(rawFiles) ? rawFiles : [];
    const files: CliDiffFile[] = [];
    let truncated = false;
    let remainingTotalBytes = MAX_TOTAL_PATCH_BYTES;
    const hostRoots = {
      workspaceDir,
      dataDir: this.deps.dataDir,
      homeDir: os.homedir(),
    };

    for (const item of list) {
      if (files.length >= MAX_DIFF_FILES) {
        truncated = true;
        break;
      }
      if (item.external === true) {
        truncated = true;
        continue;
      }
      const safePath = normalizeSafeRelativePath(item.file ?? '', workspaceDir);
      if (!safePath) {
        truncated = true;
        continue;
      }

      const rawPatch = renderUnifiedPatchText(item);
      let patch: string | undefined;
      let fileTruncated = item.previewState === 'truncated';
      if (rawPatch !== undefined) {
        const redacted = redactPatchText(rawPatch, hostRoots);
        const cap = Math.min(MAX_PATCH_BYTES_PER_FILE, remainingTotalBytes);
        const capped = truncateUtf8(redacted, cap);
        patch = capped.text;
        remainingTotalBytes = Math.max(0, remainingTotalBytes - Buffer.byteLength(capped.text, 'utf8'));
        if (capped.truncated) {
          fileTruncated = true;
        }
      }
      if (fileTruncated) {
        truncated = true;
      }

      files.push({
        relativePath: safePath,
        kind: mapDiffKind(item.status),
        ...(typeof item.additions === 'number' && Number.isFinite(item.additions)
          ? { additions: item.additions }
          : {}),
        ...(typeof item.deletions === 'number' && Number.isFinite(item.deletions)
          ? { deletions: item.deletions }
          : {}),
        ...(patch !== undefined ? { patch } : {}),
        truncated: fileTruncated,
      });
    }

    return { files, truncated };
  }

  private mapTurnDiffView(
    view: Pick<TurnDiffView, 'fileChanges' | 'changeSetId' | 'canUndo' | 'canReapply' | 'undoable'>,
    workspaceDir?: string,
  ): CliTurnDiff {
    const base = this.sanitizeDiffFiles(view.fileChanges, workspaceDir);
    const changeSetId =
      typeof view.changeSetId === 'string' && SAFE_CHANGESET_ID_RE.test(view.changeSetId.trim())
        ? view.changeSetId.trim()
        : undefined;
    return {
      ...base,
      ...(changeSetId ? { changeSetId } : {}),
      canUndo: Boolean(view.canUndo ?? view.undoable),
      canReapply: Boolean(view.canReapply),
    };
  }

  async getSessionDiff(conversationId: string, messageId?: string): Promise<CliSessionDiff> {
    const { diff } = await this.requireDiffBridge();
    const resolved = await this.deps.resolveVisibleConversationSession(conversationId);
    if (!resolved) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '仅支持查看可见用户对话的文件变更，不允许访问隐藏或小程序私有会话。',
      );
    }
    try {
      const resp = await diff.getSessionDiff({} as never, {
        id: resolved.sessionId,
        ...(messageId?.trim() ? { messageId: messageId.trim() } : {}),
      });
      return this.sanitizeDiffFiles(resp.diffs, resolved.workspaceDir);
    } catch (error) {
      throw mapBridgeError(error, '读取会话文件变更失败。');
    }
  }

  async getTurnDiff(conversationId: string, selector: CliTurnDiffSelector): Promise<CliTurnDiff> {
    const { diff } = await this.requireDiffBridge();
    const resolved = await this.deps.resolveVisibleConversationSession(conversationId);
    if (!resolved) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '仅支持查看可见用户对话的单轮变更。',
      );
    }
    const req: Record<string, unknown> = { id: resolved.sessionId };
    if ('turnId' in selector && typeof selector.turnId === 'string' && selector.turnId.trim()) {
      req.turnId = selector.turnId.trim();
    } else if (
      'assistantMessageId' in selector &&
      typeof selector.assistantMessageId === 'string' &&
      selector.assistantMessageId.trim()
    ) {
      req.assistantMessageId = selector.assistantMessageId.trim();
    } else if (
      'changeSetId' in selector &&
      typeof selector.changeSetId === 'string' &&
      SAFE_CHANGESET_ID_RE.test(selector.changeSetId.trim())
    ) {
      req.changeSetId = selector.changeSetId.trim();
    } else {
      throw new HttpError(400, 'VALIDATION_ERROR', '缺少有效的单轮变更选择器。');
    }

    try {
      const resp = await diff.getTurnDiff({} as never, req as never);
      return this.mapTurnDiffView(resp, resolved.workspaceDir);
    } catch (error) {
      throw mapBridgeError(error, '读取单轮文件变更失败。');
    }
  }

  private mapTurnDiffMutationError(error: unknown): CliTurnDiffMutationResult {
    const rec = error as { status?: unknown; code?: unknown; message?: unknown } | undefined;
    const code = typeof rec?.code === 'string' ? rec.code : '';
    const status = typeof rec?.status === 'number' ? rec.status : 0;
    if (code === 'TURN_DIFF_CONFLICT' || status === 409) {
      return { success: false, code: 'conflict' };
    }
    if (code === 'TURN_DIFF_NOT_FOUND' || code === 'SESSION_NOT_FOUND' || status === 404) {
      return { success: false, code: 'not-found' };
    }
    if (code === 'OPENCODE_DIFF_UNAVAILABLE' || code === 'DIFF_UNAVAILABLE' || status === 503) {
      return { success: false, code: 'unavailable' };
    }
    return { success: false, code: 'failed' };
  }

  async revertTurnDiff(
    conversationId: string,
    changeSetId: string,
  ): Promise<CliTurnDiffMutationResult> {
    const { diff } = await this.requireDiffBridge();
    const resolved = await this.deps.resolveVisibleConversationSession(conversationId);
    if (!resolved) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '仅支持对可见用户对话执行变更撤销。',
      );
    }
    const safeChangeSetId = changeSetId.trim();
    if (!SAFE_CHANGESET_ID_RE.test(safeChangeSetId)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '无效的 changeSetId。');
    }
    try {
      const resp = await diff.revertTurnDiff({} as never, {
        id: resolved.sessionId,
        changeSetId: safeChangeSetId,
      });
      if (!resp.success) {
        return { success: false, code: 'failed' };
      }
      return {
        success: true,
        ...(resp.turnDiff
          ? { turnDiff: this.mapTurnDiffView(resp.turnDiff, resolved.workspaceDir) }
          : {}),
      };
    } catch (error) {
      return this.mapTurnDiffMutationError(error);
    }
  }

  async reapplyTurnDiff(
    conversationId: string,
    changeSetId: string,
  ): Promise<CliTurnDiffMutationResult> {
    const { diff } = await this.requireDiffBridge();
    const resolved = await this.deps.resolveVisibleConversationSession(conversationId);
    if (!resolved) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '仅支持对可见用户对话执行变更重做。',
      );
    }
    const safeChangeSetId = changeSetId.trim();
    if (!SAFE_CHANGESET_ID_RE.test(safeChangeSetId)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '无效的 changeSetId。');
    }
    try {
      const resp = await diff.reapplyTurnDiff({} as never, {
        id: resolved.sessionId,
        changeSetId: safeChangeSetId,
      });
      if (!resp.success) {
        return { success: false, code: 'failed' };
      }
      return {
        success: true,
        turnDiff: this.mapTurnDiffView(resp, resolved.workspaceDir),
      };
    } catch (error) {
      return this.mapTurnDiffMutationError(error);
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Layered Memory Config, User/Agent Profiles & Role-Bound Opaque Topics
  // ---------------------------------------------------------------------------

  private resolveMemoryRoleAgentName(role: string): { readonly role: CliMemoryRole; readonly agentName: string } {
    const trimmed = role.trim() as CliMemoryRole;
    if (!VALID_MEMORY_ROLES.has(trimmed)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `不支持的角色资料标识 "${role}"（仅支持 bunny / planner / worker）。`,
      );
    }
    if (trimmed === 'bunny') {
      return { role: 'bunny', agentName: this.deps.getBunnyAgentName() };
    }
    if (trimmed === 'planner') {
      return { role: 'planner', agentName: TINY_BUNNY_ROLE_AGENT_NAMES.planner };
    }
    return { role: 'worker', agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite };
  }

  private projectMemoryStateFromHost(host: TinyBunnyRuntimeHost | undefined): CliMemoryState {
    if (!host) {
      return {
        legacy: { enabled: false, proactive: false },
        v2: {
          enabled: false,
          writeEnabled: false,
          recallEnabled: false,
          runtimeStatus: 'unavailable',
        },
        bunny: { enabled: false },
      };
    }
    const cfg = host.host.apiHost.configGetter() as {
      memory?: {
        enabled?: boolean;
        proactive?: boolean;
        v2_enabled?: boolean;
        v2?: {
          enabled?: boolean;
          writeEnabled?: boolean;
          recallEnabled?: boolean;
        };
      };
      bunny?: { memory?: { enabled?: boolean } };
    };
    const mem = cfg.memory;
    const bunnyMem = cfg.bunny?.memory;
    const v2Enabled =
      typeof mem?.v2_enabled === 'boolean'
        ? mem.v2_enabled
        : typeof mem?.v2?.enabled === 'boolean'
          ? mem.v2.enabled
          : false;
    return {
      legacy: {
        enabled: Boolean(mem?.enabled),
        proactive: Boolean(mem?.proactive),
      },
      v2: {
        enabled: v2Enabled,
        writeEnabled: Boolean(mem?.v2?.writeEnabled),
        recallEnabled: Boolean(mem?.v2?.recallEnabled),
        // Honest status: never report `active` without verified end-to-end capture -> merge -> recall.
        runtimeStatus: 'configurable-only',
      },
      bunny: {
        enabled: bunnyMem?.enabled === true,
      },
    };
  }

  async getMemoryConfig(): Promise<CliMemoryState> {
    if (this.deps.isOfflineMode()) {
      return this.projectMemoryStateFromHost(undefined);
    }
    const host = this.deps.getLiveRuntimeHost() ?? (await this.deps.ensureLiveRuntime());
    return this.projectMemoryStateFromHost(host);
  }

  async updateMemoryConfig(change: CliMemoryChange): Promise<CliMemoryState> {
    const prev = this.memoryConfigChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.memoryConfigChain = prev.then(() => gate, () => gate);
    await prev.catch(() => undefined);

    try {
      const host = await this.requireLiveHost();
      const updates: Array<{ readonly field: string; readonly set: boolean }> = [];

      if (change.legacy !== undefined) {
        if (!isPlainRecord(change.legacy)) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'memory.legacy 必须是对象。');
        }
        if (change.legacy.enabled !== undefined) {
          if (typeof change.legacy.enabled !== 'boolean') {
            throw new HttpError(400, 'VALIDATION_ERROR', 'legacy.enabled 必须是布尔值。');
          }
          updates.push({ field: 'memory.enabled', set: change.legacy.enabled });
        }
        if (change.legacy.proactive !== undefined) {
          if (typeof change.legacy.proactive !== 'boolean') {
            throw new HttpError(400, 'VALIDATION_ERROR', 'legacy.proactive 必须是布尔值。');
          }
          updates.push({ field: 'memory.proactive', set: change.legacy.proactive });
        }
      }

      if (change.v2 !== undefined) {
        if (!isPlainRecord(change.v2)) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'memory.v2 必须是对象。');
        }
        if (change.v2.enabled !== undefined) {
          if (typeof change.v2.enabled !== 'boolean') {
            throw new HttpError(400, 'VALIDATION_ERROR', 'v2.enabled 必须是布尔值。');
          }
          updates.push({ field: 'memory.v2_enabled', set: change.v2.enabled });
        }
        if (change.v2.writeEnabled !== undefined) {
          if (typeof change.v2.writeEnabled !== 'boolean') {
            throw new HttpError(400, 'VALIDATION_ERROR', 'v2.writeEnabled 必须是布尔值。');
          }
          updates.push({ field: 'memory.v2.writeEnabled', set: change.v2.writeEnabled });
        }
        if (change.v2.recallEnabled !== undefined) {
          if (typeof change.v2.recallEnabled !== 'boolean') {
            throw new HttpError(400, 'VALIDATION_ERROR', 'v2.recallEnabled 必须是布尔值。');
          }
          updates.push({ field: 'memory.v2.recallEnabled', set: change.v2.recallEnabled });
        }
      }

      if (change.bunny !== undefined) {
        if (!isPlainRecord(change.bunny)) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'memory.bunny 必须是对象。');
        }
        if (change.bunny.enabled !== undefined) {
          if (typeof change.bunny.enabled !== 'boolean') {
            throw new HttpError(400, 'VALIDATION_ERROR', 'bunny.enabled 必须是布尔值。');
          }
          updates.push({ field: 'bunny.memory.enabled', set: change.bunny.enabled });
        }
      }

      // Apply only explicitly requested dotted fields so legacy / v2 / bunny never clobber each other.
      for (const item of updates) {
        try {
          await host.host.apiHost.updateConfig({ field: item.field, set: item.set });
        } catch (error) {
          throw mapBridgeError(error, `更新记忆配置项 "${item.field}" 失败。`);
        }
      }

      return this.projectMemoryStateFromHost(host);
    } finally {
      release();
    }
  }

  private validateMemoryProfileContent(content: string): string {
    if (typeof content !== 'string') {
      throw new HttpError(400, 'VALIDATION_ERROR', '资料内容必须是字符串。');
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_MEMORY_PROFILE_BYTES) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '资料内容不能超过 256 KB。');
    }
    return content;
  }

  async getUserMemory(): Promise<CliMemoryProfile> {
    const host = await this.requireLiveHost();
    try {
      const res = await host.host.apiHost.memoryFacade.getUserMemory();
      return { content: res.content };
    } catch (error) {
      throw mapBridgeError(error, '读取个人资料失败。');
    }
  }

  async writeUserMemory(content: string): Promise<CliMemoryProfile> {
    const host = await this.requireLiveHost();
    const safeContent = this.validateMemoryProfileContent(content);
    try {
      const res = await host.host.apiHost.memoryFacade.writeUserMemoryForManagement(safeContent);
      return { content: res.content };
    } catch (error) {
      throw mapBridgeError(error, '保存个人资料失败。');
    }
  }

  async getAgentMemory(role: string): Promise<CliMemoryProfile> {
    const host = await this.requireLiveHost();
    const { agentName } = this.resolveMemoryRoleAgentName(role);
    try {
      const res = await host.host.apiHost.memoryFacade.getAgentMemory(agentName);
      return { content: res.content };
    } catch (error) {
      throw mapBridgeError(error, '读取角色资料失败。');
    }
  }

  async writeAgentMemory(role: string, content: string): Promise<CliMemoryProfile> {
    const host = await this.requireLiveHost();
    const { agentName } = this.resolveMemoryRoleAgentName(role);
    const safeContent = this.validateMemoryProfileContent(content);
    try {
      const res = await host.host.apiHost.memoryFacade.writeMemoryForManagement(
        agentName,
        safeContent,
      );
      return { content: res.content };
    } catch (error) {
      throw mapBridgeError(error, '保存角色资料失败。');
    }
  }

  async listMemoryTopics(role: string): Promise<readonly CliMemoryTopic[]> {
    const host = await this.requireLiveHost();
    const { role: safeRole, agentName } = this.resolveMemoryRoleAgentName(role);
    try {
      const topics = await host.host.apiHost.memoryFacade.listTopics(agentName);
      return topics.map((t) => ({
        topicId: computeTopicHandle(safeRole, agentName, t.name),
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
      }));
    } catch (error) {
      throw mapBridgeError(error, '读取记忆话题列表失败。');
    }
  }

  async getMemoryTopic(role: string, topicId: string): Promise<CliMemoryTopicDetail> {
    const host = await this.requireLiveHost();
    const { role: safeRole, agentName } = this.resolveMemoryRoleAgentName(role);
    const trimmedTopicId = topicId.trim();
    if (!SAFE_TOPIC_HANDLE_RE.test(trimmedTopicId)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '无效的话题标识。');
    }
    try {
      const topics = await host.host.apiHost.memoryFacade.listTopics(agentName);
      const matched = topics.find(
        (t) => computeTopicHandle(safeRole, agentName, t.name) === trimmedTopicId,
      );
      if (!matched) {
        throw new HttpError(404, 'TOPIC_NOT_FOUND', '未找到该角色下的对应记忆话题。');
      }
      const detail = await host.host.apiHost.memoryFacade.getTopic(agentName, matched.name);
      return {
        topicId: trimmedTopicId,
        name: matched.name,
        ...(detail.description ? { description: detail.description } : {}),
        content: detail.body,
      };
    } catch (error) {
      throw mapBridgeError(error, '读取记忆话题详情失败。');
    }
  }

  async deleteMemoryTopic(role: string, topicId: string): Promise<void> {
    const host = await this.requireLiveHost();
    const { role: safeRole, agentName } = this.resolveMemoryRoleAgentName(role);
    const trimmedTopicId = topicId.trim();
    if (!SAFE_TOPIC_HANDLE_RE.test(trimmedTopicId)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '无效的话题标识。');
    }
    try {
      const topics = await host.host.apiHost.memoryFacade.listTopics(agentName);
      const matched = topics.find(
        (t) => computeTopicHandle(safeRole, agentName, t.name) === trimmedTopicId,
      );
      if (!matched) {
        throw new HttpError(404, 'TOPIC_NOT_FOUND', '未找到该角色下的对应记忆话题。');
      }
      await host.host.apiHost.memoryFacade.deleteTopic(agentName, matched.name);
    } catch (error) {
      throw mapBridgeError(error, '删除记忆话题失败。');
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Sanitized Sandbox Violations (Zero paths / commands / sessionIds)
  // ---------------------------------------------------------------------------

  async listSandboxViolations(): Promise<readonly CliSandboxViolation[]> {
    if (this.deps.isOfflineMode()) return [];
    const host = this.deps.getLiveRuntimeHost();
    const bridge = host?.host.desktopBridges?.sandbox;
    if (!bridge) return [];
    const rawList = bridge.violations();
    const sanitized: CliSandboxViolation[] = [];
    for (const item of rawList) {
      if (
        typeof item.sequence !== 'number' ||
        !Number.isFinite(item.sequence) ||
        typeof item.timestampMs !== 'number' ||
        !Number.isFinite(item.timestampMs)
      ) {
        continue;
      }
      const operation: CliSandboxViolation['operation'] = VALID_VIOLATION_OPERATIONS.has(
        item.operation,
      )
        ? item.operation
        : 'unknown';
      const source: CliSandboxViolation['source'] = VALID_VIOLATION_SOURCES.has(item.source)
        ? item.source
        : 'runtime';
      const target: CliSandboxViolation['target'] = VALID_VIOLATION_TARGETS.has(item.target)
        ? item.target
        : 'unknown';
      sanitized.push({
        sequence: Math.trunc(item.sequence),
        timestampMs: Math.trunc(item.timestampMs),
        operation,
        source,
        target,
        ...(typeof item.withinInvocationRoots === 'boolean'
          ? { withinInvocationRoots: item.withinInvocationRoots }
          : {}),
      });
    }
    return sanitized;
  }
}
