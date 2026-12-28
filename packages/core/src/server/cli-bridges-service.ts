import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import type { FileDiffInfoView, TurnDiffView } from '@mavis/protocol/local';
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
function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      return true;
    }
  }
  return false;
}
const CONTROL_CHAR_RE = { test: hasControlChars };
const SAFE_CHANGESET_ID_RE = /^[A-Za-z0-9._:@-]{1,160}$/u;
const SAFE_TOPIC_HANDLE_RE = /^topic_[0-9a-f]{16}$/u;
const VALID_MEMORY_ROLES: ReadonlySet<CliMemoryRole> = new Set([
  'bunny',
  'planner',
  'worker',
]);

const VALID_VIOLATION_OPERATIONS: ReadonlySet<
  CliSandboxViolation['operation']
> = new Set([
  'delete_denied',
  'write_denied',
  'read_denied',
  'network_denied',
  'local_access_denied',
  'unknown',
]);

const VALID_VIOLATION_SOURCES: ReadonlySet<CliSandboxViolation['source']> =
  new Set(['profile', 'proxy', 'backend', 'runtime']);

const VALID_VIOLATION_TARGETS: ReadonlySet<CliSandboxViolation['target']> =
  new Set([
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
  /** Verifies live session visibility before issuing an opaque public handle; returns undefined for deleted/hidden sessions. */
  readonly toVisiblePublicSessionHandle: (
    runtimeSessionId: string,
  ) => Promise<ConversationId | undefined>;
  readonly resolveAuthorizedFolderPath: (folderId: string) => string;
  readonly getFolderGrantAccess: (
    folderId: string,
  ) => 'read' | 'read-write' | undefined;
  readonly getFolderGrantGeneration: (folderId: string) => number | undefined;
  readonly toRuntimeProviderId?: (providerId: string) => string;
}

interface CompletedCronTrigger {
  readonly createdAtMs: number;
  readonly run: CliCronRun;
}

interface InspectedTurnDiffRecord {
  readonly canUndo: boolean;
  readonly canReapply: boolean;
  readonly expiresAtMs: number;
  readonly mutationVersion: number;
}

const MAX_CRON_TRIGGER_INFLIGHT = 64;
const MAX_INSPECTED_TURN_DIFFS = 200;
const INSPECTED_TURN_DIFF_TTL_MS = 30 * 60_000;
const SENSITIVE_KEY_SUFFIX_RE =
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|owner[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|secret|token|authorization|cookie|x-api-key)$/iu;
const HARMLESS_SECRET_LITERAL_RE =
  /^(?:true|false|null|undefined|\[REDACTED\])$/iu;
const MAX_SENSITIVE_KEY_TAIL_LEN = 32;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapBridgeError(error: unknown, fallbackMessage: string): HttpError {
  if (error instanceof HttpError) return error;
  const rec = error as
    | {
        status?: unknown;
        statusCode?: unknown;
        code?: unknown;
        message?: unknown;
      }
    | undefined;
  const code =
    typeof rec?.code === 'string' && rec.code.trim()
      ? rec.code.trim()
      : undefined;
  const message =
    typeof rec?.message === 'string' && rec.message.trim()
      ? rec.message.trim()
      : fallbackMessage;

  if (code === 'LOCAL_HOOK_CONFIG_CONFLICT') {
    return new HttpError(409, code, message);
  }
  if (
    code === 'LOCAL_HOOK_NOT_FOUND' ||
    code === 'CRON_NOT_FOUND' ||
    code === 'SESSION_NOT_FOUND'
  ) {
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

function parseModelRefFromRuntime(
  raw: string | null | undefined,
): ModelRef | null | undefined {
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
  if (
    !rawProvider ||
    !modelId ||
    CONTROL_CHAR_RE.test(rawProvider) ||
    CONTROL_CHAR_RE.test(modelId)
  ) {
    throw new HttpError(400, 'VALIDATION_ERROR', '定时任务模型配置无效。');
  }
  const providerId = toRuntimeProviderId
    ? toRuntimeProviderId(rawProvider)
    : rawProvider;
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
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '一次性定时任务需要有效的触发时间戳。',
      );
    }
    return { kind: 'once', runAtMs: Math.trunc(schedule.runAtMs) };
  }
  if (schedule.kind === 'recurring') {
    const expression = schedule.expression.trim();
    const timezone = schedule.timezone.trim();
    if (!expression || CONTROL_CHAR_RE.test(expression)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '周期定时任务缺少有效的 Cron 表达式。',
      );
    }
    if (!timezone || CONTROL_CHAR_RE.test(timezone)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '周期定时任务缺少有效的时区名称。',
      );
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `无效的时区 "${timezone}"。`,
      );
    }
    if (schedule.maxRuns !== undefined) {
      if (!Number.isInteger(schedule.maxRuns) || schedule.maxRuns < 1) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'maxRuns 必须是大于 0 的整数。',
        );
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
  if (
    lower === 'added' ||
    lower === 'add' ||
    lower === 'a' ||
    lower === 'created'
  )
    return 'added';
  if (
    lower === 'modified' ||
    lower === 'modify' ||
    lower === 'm' ||
    lower === 'changed'
  ) {
    return 'modified';
  }
  if (
    lower === 'deleted' ||
    lower === 'delete' ||
    lower === 'd' ||
    lower === 'removed'
  ) {
    return 'deleted';
  }
  if (lower === 'renamed' || lower === 'rename' || lower === 'r')
    return 'renamed';
  return 'unknown';
}

function isRelativeInsideRoot(rel: string, sep: string): boolean {
  if (!rel || rel === '.' || rel === '..') return false;
  if (rel.startsWith(`..${sep}`)) return false;
  const parts = rel.split(/[\\/]/u);
  return !parts.some((seg) => seg === '..');
}

function isUnambiguousWindowsAbsolutePath(rawPath: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(rawPath) || rawPath.startsWith('\\\\');
}

function isForwardSlashUncLike(rawPath: string): boolean {
  return /^\/\/[^\\/]+[\\/]+[^\\/]+/u.test(rawPath);
}

function isWindowsAbsolutePath(rawPath: string): boolean {
  return (
    isUnambiguousWindowsAbsolutePath(rawPath) || isForwardSlashUncLike(rawPath)
  );
}

function toWin32Path(rawPath: string): string {
  return rawPath.startsWith('//')
    ? `\\\\${rawPath.slice(2).replaceAll('/', '\\')}`
    : rawPath;
}

/**
 * Normalizes and confines a diff file path to a workspace-relative POSIX path.
 * Determines workspace path semantics FIRST so ambiguous `//...` file paths (e.g. `//srv//team/a.ts`
 * in a POSIX `/srv/team` workspace vs `//nas//share/project/a.ts` in a Windows UNC workspace)
 * follow the workspace's root rules while rejecting foreign-OS absolute paths.
 */
function normalizeSafeRelativePath(
  rawFile: string,
  workspaceDir?: string,
): string | undefined {
  const trimmed = rawFile.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return undefined;

  let relCandidate: string;
  const wsIsWin = Boolean(workspaceDir && isWindowsAbsolutePath(workspaceDir));
  const wsIsPosix = Boolean(workspaceDir?.startsWith('/') && !wsIsWin);

  if (wsIsWin && workspaceDir) {
    if (isWindowsAbsolutePath(trimmed)) {
      const absWorkspace = path.win32.resolve(toWin32Path(workspaceDir));
      const absCandidate = path.win32.resolve(toWin32Path(trimmed));
      const rel = path.win32.relative(
        absWorkspace.toLowerCase(),
        absCandidate.toLowerCase(),
      );
      if (
        !isRelativeInsideRoot(rel, path.win32.sep) ||
        path.win32.isAbsolute(rel)
      ) {
        return undefined;
      }
      // Preserve original casing by computing relative on the resolved non-lowercased paths.
      relCandidate = path.win32.relative(absWorkspace, absCandidate);
    } else if (trimmed.startsWith('/')) {
      return undefined;
    } else {
      relCandidate = trimmed;
    }
  } else if (wsIsPosix && workspaceDir) {
    if (isUnambiguousWindowsAbsolutePath(trimmed)) {
      return undefined;
    }
    if (trimmed.startsWith('/')) {
      const absWorkspace = path.posix.resolve(workspaceDir);
      const absCandidate = path.posix.resolve(trimmed);
      const rel = path.posix.relative(absWorkspace, absCandidate);
      if (
        !isRelativeInsideRoot(rel, path.posix.sep) ||
        path.posix.isAbsolute(rel)
      ) {
        return undefined;
      }
      relCandidate = rel;
    } else {
      relCandidate = trimmed;
    }
  } else {
    if (isUnambiguousWindowsAbsolutePath(trimmed) || trimmed.startsWith('/')) {
      return undefined;
    }
    relCandidate = trimmed;
  }

  const posixNormalized = path.posix.normalize(
    relCandidate.replaceAll('\\', '/'),
  );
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
  if (
    file.patch &&
    Array.isArray(file.patch.hunks) &&
    file.patch.hunks.length > 0
  ) {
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

function isKeyIdentifierCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 45 || // -
    code === 46 // .
  );
}

function isEscapedQuoteAfterBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === ',' ||
    ch === '}' ||
    ch === ']' ||
    ch === ';' ||
    ch === ' ' ||
    ch === '\t' ||
    ch === '"' ||
    ch === "'" ||
    ch === ')' ||
    ch === '\\'
  );
}

/**
 * Checks whether a run of `bsCount` backslashes immediately preceding quote `q` closes an
 * escaped-quoted string opened with `openBs` backslashes (e.g., 1-layer JSON `\"`, 2-layer `\\\"`).
 * At escape depth L where `openBs = 2^L - 1` and `unit = openBs + 1 = 2^L`, a literal trailing
 * backslash in the inner string contributes `unit` backslashes in the outer string, so a closing
 * quote has an EVEN count of inner backslashes `(bsCount - openBs) / unit`, whereas an escaped
 * quote inside the secret has an ODD count.
 */
function isMatchingEscapedClosingQuote(
  openBs: number,
  bsCount: number,
): boolean {
  if (bsCount < openBs) return false;
  if (((openBs + 1) & openBs) === 0) {
    const unit = openBs + 1;
    const rem = bsCount - openBs;
    if (rem % unit !== 0) return false;
    return (rem / unit) % 2 === 0;
  }
  return bsCount === openBs;
}

function countTrailingBackslashes(
  text: string,
  minIdx: number,
  endIdx: number,
): number {
  let count = 0;
  for (let k = endIdx - 1; k >= minIdx && text[k] === '\\'; k -= 1) {
    count += 1;
  }
  return count;
}

/**
 * Returns true if `prefix` ends with a sensitive config assignment (`<sensitiveKey>[:=]\s*`),
 * used to prevent an unclosed quote continuation from swallowing a new sensitive assignment's
 * opening quote on the next line and leaving its value unredacted.
 */
function endsWithSensitiveAssignment(prefix: string): boolean {
  let pos = prefix.length - 1;
  while (pos >= 0 && (prefix[pos] === ' ' || prefix[pos] === '\t')) {
    pos -= 1;
  }
  if (pos < 0 || (prefix[pos] !== ':' && prefix[pos] !== '=')) return false;
  let left = pos - 1;
  while (left >= 0 && (prefix[left] === ' ' || prefix[left] === '\t')) {
    left -= 1;
  }
  if (left >= 0 && (prefix[left] === '"' || prefix[left] === "'")) {
    left -= 1;
    while (left >= 0 && prefix[left] === '\\') {
      left -= 1;
    }
  }
  const keyEnd = left + 1;
  let fullKeyStart = keyEnd;
  while (
    fullKeyStart > 0 &&
    isKeyIdentifierCode(prefix.charCodeAt(fullKeyStart - 1))
  ) {
    fullKeyStart -= 1;
  }
  if (keyEnd === fullKeyStart) return false;
  const tailStart = Math.max(fullKeyStart, keyEnd - MAX_SENSITIVE_KEY_TAIL_LEN);
  return SENSITIVE_KEY_SUFFIX_RE.test(prefix.slice(tailStart, keyEnd));
}

type DiffLinePrefix = '+' | '-' | ' ' | '';

type PendingRedactionContinuation =
  | {
      readonly kind: 'quoted';
      readonly quote: '"' | "'";
      readonly diffPrefix: DiffLinePrefix;
    }
  | {
      readonly kind: 'escaped-quoted';
      readonly quote: '"' | "'";
      readonly openBs: number;
      readonly diffPrefix: DiffLinePrefix;
    }
  | {
      readonly kind: 'bare';
      readonly diffPrefix: DiffLinePrefix;
    };

function isUnifiedDiffHeaderLine(line: string): boolean {
  return (
    line.startsWith('@@ ') ||
    line.startsWith('+++ ') ||
    line.startsWith('--- ') ||
    line.startsWith('diff --git ') ||
    line.startsWith('\\ No newline')
  );
}

function splitDiffLinePrefix(line: string): {
  readonly diffPrefix: DiffLinePrefix;
  readonly body: string;
  readonly isHeader: boolean;
} {
  if (isUnifiedDiffHeaderLine(line)) {
    return { diffPrefix: '', body: line, isHeader: true };
  }
  const first = line[0];
  if (first === '+' || first === '-' || first === ' ') {
    return { diffPrefix: first, body: line.slice(1), isHeader: false };
  }
  return { diffPrefix: '', body: line, isHeader: false };
}

function scanQuotedValueFrom(
  line: string,
  v: number,
  quote: '"' | "'",
  diffPrefix: DiffLinePrefix,
): {
  readonly replacement: string;
  readonly nextIndex: number;
  readonly continuation: PendingRedactionContinuation | null;
  readonly closed: boolean;
} {
  const len = line.length;
  let j = v + 1;
  let closed = false;
  let endsWithLineContinuation = false;
  while (j < len) {
    if (line[j] === '\\') {
      if (j + 1 >= len) {
        endsWithLineContinuation = true;
        j = len;
        break;
      }
      j += 2;
      continue;
    }
    if (line[j] === quote) {
      j += 1;
      closed = true;
      break;
    }
    j += 1;
  }
  if (closed) {
    return {
      replacement: `${quote}[REDACTED]${quote}`,
      nextIndex: j,
      continuation: null,
      closed: true,
    };
  }
  return {
    replacement: endsWithLineContinuation
      ? `${quote}[REDACTED]\\`
      : `${quote}[REDACTED]`,
    nextIndex: len,
    continuation: endsWithLineContinuation
      ? { kind: 'quoted', quote, diffPrefix }
      : null,
    closed: false,
  };
}

function scanEscapedQuotedValueFrom(
  line: string,
  v: number,
  openBs: number,
  quote: '"' | "'",
  diffPrefix: DiffLinePrefix,
): {
  readonly replacement: string;
  readonly nextIndex: number;
  readonly continuation: PendingRedactionContinuation | null;
  readonly closed: boolean;
} {
  const len = line.length;
  const prefix = line.slice(v, v + openBs + 1);
  let j = v + openBs + 1;
  let closed = false;
  while (j < len) {
    if (line[j] === '\\') {
      let bsEnd = j;
      while (bsEnd < len && line[bsEnd] === '\\') {
        bsEnd += 1;
      }
      const bsCount = bsEnd - j;
      if (bsEnd < len && line[bsEnd] === quote) {
        if (
          isMatchingEscapedClosingQuote(openBs, bsCount) &&
          isEscapedQuoteAfterBoundary(line[bsEnd + 1])
        ) {
          j = bsEnd + 1;
          closed = true;
          break;
        }
        j = bsEnd + 1;
        continue;
      }
      j = bsEnd;
      continue;
    }
    j += 1;
  }
  if (closed) {
    return {
      replacement: `${prefix}[REDACTED]${prefix}`,
      nextIndex: j,
      continuation: null,
      closed: true,
    };
  }
  const trailingBs = countTrailingBackslashes(line, v + openBs + 1, len);
  const continues = trailingBs % 2 === 1;
  return {
    replacement: continues ? `${prefix}[REDACTED]\\` : `${prefix}[REDACTED]`,
    nextIndex: len,
    continuation: continues
      ? { kind: 'escaped-quoted', quote, openBs, diffPrefix }
      : null,
    closed: false,
  };
}

/**
 * Single-line strictly O(N) forward lexical scanner for sensitive config assignments.
 * Tracks URL query context, enclosing quotes, and balanced container stacks (`{`, `[`, `(`)
 * in O(1) per character without backward rescans, and reports explicit backslash line
 * continuations back to `redactSensitiveAssignmentsLinear`.
 */
function redactSensitiveAssignmentsBody(
  line: string,
  diffPrefix: DiffLinePrefix,
): {
  readonly text: string;
  readonly continuation: PendingRedactionContinuation | null;
} {
  const len = line.length;
  let out = '';
  let lastEmit = 0;
  let i = 0;
  let continuation: PendingRedactionContinuation | null = null;

  // Strictly O(1) per-character forward lexical state.
  let consecutiveBs = 0;
  let enclosingQuote: '"' | "'" | '`' | null = null;
  let quoteStackBase = -1;
  const containerStack: Array<'{' | '[' | '('> = [];
  let angleOpen = false;
  let lastTokenBreak = -1;
  let lastTokenBreakChar = '';
  let lastTokenBreakEscBs = 0;
  let lastQuestion = -1;

  const advanceLexicalChar = (idx: number): void => {
    const ch = line.charAt(idx);
    if (ch === '\\') {
      consecutiveBs += 1;
      return;
    }
    const prevBs = consecutiveBs;
    consecutiveBs = 0;

    if (ch === '"' || ch === "'" || ch === '`') {
      lastTokenBreak = idx;
      lastTokenBreakChar = ch;
      lastTokenBreakEscBs = prevBs;
      if (enclosingQuote === null) {
        const prevCode = idx > 0 ? line.charCodeAt(idx - 1) : 0;
        const isApostrophe =
          ch === "'" &&
          prevBs === 0 &&
          ((prevCode >= 65 && prevCode <= 90) ||
            (prevCode >= 97 && prevCode <= 122) ||
            (prevCode >= 48 && prevCode <= 57));
        if (prevBs === 0 && !isApostrophe) {
          enclosingQuote = ch;
          quoteStackBase = containerStack.length;
        }
      } else if (ch === enclosingQuote && prevBs % 2 === 0) {
        enclosingQuote = null;
        if (quoteStackBase >= 0 && containerStack.length > quoteStackBase) {
          containerStack.length = quoteStackBase;
        }
        quoteStackBase = -1;
      }
      return;
    }

    if (ch === ' ' || ch === '\t') {
      lastTokenBreak = idx;
      lastTokenBreakChar = ch;
      lastTokenBreakEscBs = 0;
      return;
    }
    if (ch === '?') {
      lastQuestion = idx;
      return;
    }
    if (ch === '<') {
      lastTokenBreak = idx;
      lastTokenBreakChar = '<';
      lastTokenBreakEscBs = 0;
      if (enclosingQuote === null) angleOpen = true;
      return;
    }
    if (ch === '>') {
      if (enclosingQuote === null) angleOpen = false;
      return;
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      containerStack.push(ch);
      if (ch === '(') {
        lastTokenBreak = idx;
        lastTokenBreakChar = '(';
        lastTokenBreakEscBs = 0;
      }
      return;
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      const want = ch === '}' ? '{' : ch === ']' ? '[' : '(';
      if (
        containerStack.length > 0 &&
        containerStack[containerStack.length - 1] === want
      ) {
        containerStack.pop();
      }
    }
  };

  while (i < len) {
    const ch = line.charAt(i);
    if (ch !== ':' && ch !== '=') {
      advanceLexicalChar(i);
      i += 1;
      continue;
    }

    // Reset backslash run at `:` / `=` separator.
    consecutiveBs = 0;

    // Walk left past optional horizontal whitespace and optional closing key quote (at any escape depth).
    let left = i - 1;
    while (left >= 0 && (line[left] === ' ' || line[left] === '\t')) {
      left -= 1;
    }
    const hadSpaceBeforeSep = left !== i - 1;
    let keyHadQuote = false;
    if (left >= 0 && (line[left] === '"' || line[left] === "'")) {
      keyHadQuote = true;
      left -= 1;
      while (left >= 0 && line[left] === '\\') {
        left -= 1;
      }
    }

    // Walk back across the identifier to find full start (each ident char visited at most once)
    // and test only the trailing suffix window (<= MAX_SENSITIVE_KEY_TAIL_LEN chars).
    const keyEnd = left + 1;
    let fullKeyStart = keyEnd;
    while (
      fullKeyStart > 0 &&
      isKeyIdentifierCode(line.charCodeAt(fullKeyStart - 1))
    ) {
      fullKeyStart -= 1;
    }
    const tailStart = Math.max(
      fullKeyStart,
      keyEnd - MAX_SENSITIVE_KEY_TAIL_LEN,
    );
    if (
      keyEnd === fullKeyStart ||
      !SENSITIVE_KEY_SUFFIX_RE.test(line.slice(tailStart, keyEnd))
    ) {
      // Non-sensitive key: NEVER consume its value so nested secrets inside strings/JSON are scanned.
      i += 1;
      continue;
    }

    // Sensitive key confirmed: advance past `:`/`=` and optional horizontal whitespace.
    let v = i + 1;
    while (v < len && (line[v] === ' ' || line[v] === '\t')) {
      advanceLexicalChar(v);
      v += 1;
    }
    if (v >= len) {
      i += 1;
      continue;
    }

    const valCh = line.charAt(v);

    // Case A: Backslash-escaped quoted value (e.g. `\"secret\"` or multi-level `\\\"secret\\\"`).
    if (valCh === '\\') {
      let openBs = 0;
      while (v + openBs < len && line[v + openBs] === '\\') {
        openBs += 1;
      }
      if (
        v + openBs < len &&
        (line[v + openBs] === '"' || line[v + openBs] === "'")
      ) {
        const q = line[v + openBs] as '"' | "'";
        const scanned = scanEscapedQuotedValueFrom(
          line,
          v,
          openBs,
          q,
          diffPrefix,
        );
        out += line.slice(lastEmit, v) + scanned.replacement;
        lastEmit = scanned.nextIndex;
        i = scanned.nextIndex;
        continuation = scanned.continuation;
        if (scanned.closed) {
          lastTokenBreak = scanned.nextIndex - 1;
          lastTokenBreakChar = q;
          lastTokenBreakEscBs = openBs;
          consecutiveBs = 0;
        }
        continue;
      }
    }

    // Case B: Regular quoted value (`"..."` or `'...'`).
    if (valCh === '"' || valCh === "'") {
      const q = valCh;
      const scanned = scanQuotedValueFrom(line, v, q, diffPrefix);
      out += line.slice(lastEmit, v) + scanned.replacement;
      lastEmit = scanned.nextIndex;
      i = scanned.nextIndex;
      continuation = scanned.continuation;
      if (scanned.closed) {
        lastTokenBreak = scanned.nextIndex - 1;
        lastTokenBreakChar = q;
        lastTokenBreakEscBs = 0;
        consecutiveBs = 0;
      }
      continue;
    }

    // Case C: Bare unquoted value. Distinguish URL query parameters in O(1) using forward state
    // so quoted URLs never stop early on `>`, while unquoted `<...>` / `(...)` URLs and compact
    // container calls (`configure(apiKey=fixture,timeout=30)`) stop cleanly at structural boundaries.
    const prevKeyChar = fullKeyStart > 0 ? line[fullKeyStart - 1] : '';
    const isUrlQuery =
      !hadSpaceBeforeSep &&
      !keyHadQuote &&
      ch === '=' &&
      v === i + 1 &&
      fullKeyStart > 0 &&
      (prevKeyChar === '?' ||
        (prevKeyChar === '&' &&
          lastQuestion > lastTokenBreak &&
          lastQuestion < fullKeyStart));

    let j = v;
    if (isUrlQuery) {
      const tokenStartedWithQuote =
        lastTokenBreakChar === '"' ||
        lastTokenBreakChar === "'" ||
        lastTokenBreakChar === '`';
      const activeUrlQuote = tokenStartedWithQuote
        ? (lastTokenBreakChar as '"' | "'" | '`')
        : enclosingQuote;
      const activeUrlQuoteEscBs = tokenStartedWithQuote
        ? lastTokenBreakEscBs
        : 0;
      const allowAngleStop =
        activeUrlQuote === null && (angleOpen || lastTokenBreakChar === '<');
      const allowParenStop =
        activeUrlQuote === null &&
        containerStack.length > 0 &&
        containerStack[containerStack.length - 1] === '(';

      while (j < len) {
        const cur = line.charAt(j);
        if (cur === ' ' || cur === '\t' || cur === '&' || cur === '#') {
          break;
        }
        if (activeUrlQuote !== null) {
          if (activeUrlQuoteEscBs > 0 && cur === '\\') {
            let bsEnd = j;
            while (bsEnd < len && line[bsEnd] === '\\') {
              bsEnd += 1;
            }
            if (
              bsEnd < len &&
              line[bsEnd] === activeUrlQuote &&
              isMatchingEscapedClosingQuote(activeUrlQuoteEscBs, bsEnd - j)
            ) {
              break;
            }
            j = bsEnd;
            continue;
          }
          if (
            cur === activeUrlQuote ||
            (enclosingQuote !== null && cur === enclosingQuote)
          ) {
            break;
          }
        } else {
          if (cur === '"' || cur === "'") break;
          if (cur === '>' && allowAngleStop) break;
          if (cur === ')' && allowParenStop) break;
        }
        j += 1;
      }
    } else {
      const topContainer =
        containerStack.length > 0
          ? containerStack[containerStack.length - 1]
          : undefined;
      let localParen = 0;
      let localBrace = 0;
      let localBracket = 0;
      while (j < len) {
        const cur = line.charAt(j);
        if (cur === ' ' || cur === '\t' || cur === '"' || cur === "'") {
          break;
        }
        // Never stop at zero length on punctuation; only allow structural endings after >=1 char.
        if (j > v) {
          if (cur === ';') break;
          if (topContainer !== undefined) {
            if (
              cur === ',' &&
              localParen === 0 &&
              localBrace === 0 &&
              localBracket === 0
            ) {
              break;
            }
            if (cur === '(') {
              localParen += 1;
            } else if (cur === ')') {
              if (localParen > 0) {
                localParen -= 1;
              } else if (topContainer === '(') {
                break;
              }
            } else if (cur === '{') {
              localBrace += 1;
            } else if (cur === '}') {
              if (localBrace > 0) {
                localBrace -= 1;
              } else if (topContainer === '{') {
                break;
              }
            } else if (cur === '[') {
              localBracket += 1;
            } else if (cur === ']') {
              if (localBracket > 0) {
                localBracket -= 1;
              } else if (topContainer === '[') {
                break;
              }
            }
          }
        }
        j += 1;
      }
    }
    if (j > v) {
      const bareVal = line.slice(v, j);
      if (!HARMLESS_SECRET_LITERAL_RE.test(bareVal)) {
        const trailingBs =
          !isUrlQuery && j === len ? countTrailingBackslashes(line, v, len) : 0;
        const continues = trailingBs % 2 === 1;
        out +=
          line.slice(lastEmit, v) + (continues ? '[REDACTED]\\' : '[REDACTED]');
        lastEmit = j;
        if (continues) {
          continuation = { kind: 'bare', diffPrefix };
        }
      }
      i = j;
      continue;
    }

    i += 1;
  }

  if (lastEmit === 0) return { text: line, continuation };
  return { text: out + line.slice(lastEmit), continuation };
}

function applyContinuationToLineBody(
  body: string,
  cont: PendingRedactionContinuation,
): {
  readonly text: string;
  readonly continuation: PendingRedactionContinuation | null;
} {
  const len = body.length;
  if (cont.kind === 'quoted') {
    let j = 0;
    let closeIdx = -1;
    let endsWithLineContinuation = false;
    while (j < len) {
      if (body[j] === '\\') {
        if (j + 1 >= len) {
          endsWithLineContinuation = true;
          j = len;
          break;
        }
        j += 2;
        continue;
      }
      if (body[j] === cont.quote) {
        closeIdx = j;
        break;
      }
      j += 1;
    }
    if (closeIdx < 0) {
      return {
        text: endsWithLineContinuation ? '[REDACTED]\\' : '[REDACTED]',
        continuation: endsWithLineContinuation ? cont : null,
      };
    }
    const consumed = body.slice(0, closeIdx);
    // If the text before the quote is actually a new sensitive assignment (e.g. comment `// token = "a\`
    // followed by `const apiKey = "secret"`), also redact the quoted value starting at `closeIdx`!
    if (endsWithSensitiveAssignment(consumed)) {
      const nextVal = scanQuotedValueFrom(
        body,
        closeIdx,
        cont.quote,
        cont.diffPrefix,
      );
      if (!nextVal.closed) {
        return {
          text: `[REDACTED]${nextVal.replacement}`,
          continuation: nextVal.continuation,
        };
      }
      const rest = redactSensitiveAssignmentsBody(
        body.slice(nextVal.nextIndex),
        cont.diffPrefix,
      );
      return {
        text: `[REDACTED]${nextVal.replacement}${rest.text}`,
        continuation: rest.continuation,
      };
    }
    const rest = redactSensitiveAssignmentsBody(
      body.slice(closeIdx + 1),
      cont.diffPrefix,
    );
    return {
      text: `[REDACTED]${cont.quote}${rest.text}`,
      continuation: rest.continuation,
    };
  }

  if (cont.kind === 'escaped-quoted') {
    let j = 0;
    let closeEnd = -1;
    let closeStart = -1;
    while (j < len) {
      if (body[j] === '\\') {
        let bsEnd = j;
        while (bsEnd < len && body[bsEnd] === '\\') {
          bsEnd += 1;
        }
        if (
          bsEnd < len &&
          body[bsEnd] === cont.quote &&
          isMatchingEscapedClosingQuote(cont.openBs, bsEnd - j) &&
          isEscapedQuoteAfterBoundary(body[bsEnd + 1])
        ) {
          closeStart = j;
          closeEnd = bsEnd + 1;
          break;
        }
        j = bsEnd;
        continue;
      }
      j += 1;
    }
    if (closeEnd < 0) {
      const trailingBs = countTrailingBackslashes(body, 0, len);
      const continues = trailingBs % 2 === 1;
      return {
        text: continues ? '[REDACTED]\\' : '[REDACTED]',
        continuation: continues ? cont : null,
      };
    }
    const prefix = `${'\\'.repeat(cont.openBs)}${cont.quote}`;
    const consumed = body.slice(0, closeStart);
    if (endsWithSensitiveAssignment(consumed)) {
      const nextVal = scanEscapedQuotedValueFrom(
        body,
        closeStart,
        cont.openBs,
        cont.quote,
        cont.diffPrefix,
      );
      if (!nextVal.closed) {
        return {
          text: `[REDACTED]${nextVal.replacement}`,
          continuation: nextVal.continuation,
        };
      }
      const rest = redactSensitiveAssignmentsBody(
        body.slice(nextVal.nextIndex),
        cont.diffPrefix,
      );
      return {
        text: `[REDACTED]${nextVal.replacement}${rest.text}`,
        continuation: rest.continuation,
      };
    }
    const rest = redactSensitiveAssignmentsBody(
      body.slice(closeEnd),
      cont.diffPrefix,
    );
    return {
      text: `[REDACTED]${prefix}${rest.text}`,
      continuation: rest.continuation,
    };
  }

  // Bare unquoted line continuation (e.g. `.env` / shell `API_KEY=left\` + `right`).
  let j = 0;
  while (j < len && body[j] !== ' ' && body[j] !== '\t' && body[j] !== ';') {
    j += 1;
  }
  const trailingBs = j === len ? countTrailingBackslashes(body, 0, len) : 0;
  const continues = trailingBs % 2 === 1;
  if (continues) {
    return { text: '[REDACTED]\\', continuation: cont };
  }
  const rest = redactSensitiveAssignmentsBody(body.slice(j), cont.diffPrefix);
  return {
    text: (j > 0 ? '[REDACTED]' : '') + rest.text,
    continuation: rest.continuation,
  };
}

/**
 * Strictly O(N) unified-diff-aware scanner for sensitive config assignments.
 * Preserves exact line separators (`\r\n`, `\n`, `\r`) and diff prefixes (`+`, `-`, ` `),
 * isolating ordinary lines while propagating masking strictly across explicit backslash
 * line continuations belonging to the same unified diff stream.
 */
function redactSensitiveAssignmentsLinear(input: string): string {
  const len = input.length;
  let out = '';
  let lineStart = 0;
  let changed = false;
  let activeContinuation: PendingRedactionContinuation | null = null;
  let contextBranchContinuation: PendingRedactionContinuation | null = null;

  while (lineStart < len) {
    let lineEnd = lineStart;
    while (
      lineEnd < len &&
      input[lineEnd] !== '\n' &&
      input[lineEnd] !== '\r'
    ) {
      lineEnd += 1;
    }
    const rawLine = input.slice(lineStart, lineEnd);
    const { diffPrefix, body, isHeader } = splitDiffLinePrefix(rawLine);

    let redactedLine: string;
    if (isHeader) {
      activeContinuation = null;
      contextBranchContinuation = null;
      redactedLine = rawLine;
    } else {
      let matchingCont: PendingRedactionContinuation | null = null;
      if (activeContinuation) {
        if (activeContinuation.diffPrefix === diffPrefix) {
          matchingCont = activeContinuation;
        } else if (
          activeContinuation.diffPrefix === ' ' &&
          (diffPrefix === '-' || diffPrefix === '+')
        ) {
          matchingCont = { ...activeContinuation, diffPrefix };
          if (diffPrefix === '-') {
            contextBranchContinuation = {
              ...activeContinuation,
              diffPrefix: '+',
            };
          }
        }
      }
      if (!matchingCont && contextBranchContinuation && diffPrefix === '+') {
        matchingCont = contextBranchContinuation;
        contextBranchContinuation = null;
      } else if (diffPrefix !== '-' && diffPrefix !== '+') {
        contextBranchContinuation = null;
      }

      if (matchingCont) {
        const res = applyContinuationToLineBody(body, matchingCont);
        redactedLine = diffPrefix + res.text;
        activeContinuation = res.continuation;
      } else {
        activeContinuation = null;
        if (diffPrefix !== '-') {
          contextBranchContinuation = null;
        }
        const res = redactSensitiveAssignmentsBody(body, diffPrefix);
        redactedLine = diffPrefix + res.text;
        activeContinuation = res.continuation;
        if (activeContinuation && diffPrefix === ' ') {
          contextBranchContinuation = {
            ...activeContinuation,
            diffPrefix: '+',
          };
        }
      }
    }

    if (redactedLine !== rawLine) changed = true;
    out += redactedLine;
    if (lineEnd < len) {
      if (
        input[lineEnd] === '\r' &&
        lineEnd + 1 < len &&
        input[lineEnd + 1] === '\n'
      ) {
        out += '\r\n';
        lineStart = lineEnd + 2;
      } else {
        out += input.charAt(lineEnd);
        lineStart = lineEnd + 1;
      }
    } else {
      lineStart = len;
    }
  }

  return changed ? out : input;
}

const SEP_TOKEN = -1;

interface CompiledHostRootMatcher {
  readonly placeholder: string;
  readonly replaceRe: RegExp;
  readonly isWin: boolean;
  readonly isUnc: boolean;
  readonly caseInsensitive: boolean;
  /** Canonical KMP pattern: collapsed separator runs as `SEP_TOKEN` and code points (case-folded for Windows). */
  readonly pattern: readonly number[];
  readonly lps: readonly number[];
  readonly rawLength: number;
}

interface PreparedHostRootRedactor {
  readonly matchers: readonly CompiledHostRootMatcher[];
  readonly maxRootLength: number;
}

function foldUnicodeCodePoint(cp: number): number {
  const ch = String.fromCodePoint(cp);
  const lower = ch.toLowerCase();
  const folded = lower.codePointAt(0);
  if (
    folded !== undefined &&
    (lower.length === 1 || (lower.length === 2 && folded > 0xffff))
  ) {
    return folded;
  }
  return cp;
}

function buildKmpLps(pattern: readonly number[]): number[] {
  const n = pattern.length;
  const lps = new Array<number>(n).fill(0);
  let k = 0;
  for (let i = 1; i < n; i += 1) {
    while (k > 0 && pattern[i] !== pattern[k]) {
      k = lps[k - 1] ?? 0;
    }
    if (pattern[i] === pattern[k]) {
      k += 1;
      lps[i] = k;
    }
  }
  return lps;
}

function compileHostRootMatcher(
  root: string,
  placeholder: string,
): CompiledHostRootMatcher | undefined {
  const trimmed = root.trim();
  if (trimmed.length < 3) return undefined;

  const isWin = isWindowsAbsolutePath(trimmed);
  const isUnc =
    isWin && (trimmed.startsWith('\\\\') || isForwardSlashUncLike(trimmed));
  const caseInsensitive = isWin;

  let replacePattern: string;
  const patternTokens: number[] = [];

  if (isWin) {
    const winNormalized = toWin32Path(trimmed);
    const sepRe = '[\\\\/]+';
    if (isUnc) {
      const stripped = winNormalized
        .replace(/^[\\/]+/u, '')
        .replace(/[\\/]+$/u, '');
      const segments = stripped.split(/[\\/]+/u).filter(Boolean);
      if (segments.length < 2) return undefined;
      replacePattern = `[\\\\/]{2,}${segments.map(escapeRegExp).join(sepRe)}`;
      patternTokens.push(SEP_TOKEN);
      for (const [s, seg] of segments.entries()) {
        if (s > 0) patternTokens.push(SEP_TOKEN);
        for (const ch of seg) {
          const cp = ch.codePointAt(0);
          if (cp !== undefined) patternTokens.push(foldUnicodeCodePoint(cp));
        }
      }
    } else {
      const driveMatch = /^([A-Za-z]:)[\\/]*(.*)$/u.exec(winNormalized);
      if (!driveMatch?.[1] || driveMatch[2] === undefined) return undefined;
      const drive = driveMatch[1];
      const rest = driveMatch[2].replace(/[\\/]+$/u, '');
      const segments = rest ? rest.split(/[\\/]+/u).filter(Boolean) : [];
      replacePattern =
        segments.length > 0
          ? `${escapeRegExp(drive)}${sepRe}${segments.map(escapeRegExp).join(sepRe)}`
          : `${escapeRegExp(drive)}${sepRe}`;
      for (const ch of drive) {
        const cp = ch.codePointAt(0);
        if (cp !== undefined) patternTokens.push(foldUnicodeCodePoint(cp));
      }
      patternTokens.push(SEP_TOKEN);
      for (const [s, seg] of segments.entries()) {
        if (s > 0) patternTokens.push(SEP_TOKEN);
        for (const ch of seg) {
          const cp = ch.codePointAt(0);
          if (cp !== undefined) patternTokens.push(foldUnicodeCodePoint(cp));
        }
      }
    }
  } else if (trimmed.startsWith('/')) {
    const stripped = trimmed.replace(/^\/+/u, '').replace(/\/+$/u, '');
    const segments = stripped.split(/\/+/u).filter(Boolean);
    if (segments.length === 0) return undefined;
    replacePattern = `\\/+${segments.map(escapeRegExp).join('\\/+')}`;
    patternTokens.push(SEP_TOKEN);
    for (const [s, seg] of segments.entries()) {
      if (s > 0) patternTokens.push(SEP_TOKEN);
      for (const ch of seg) {
        const cp = ch.codePointAt(0);
        if (cp !== undefined) patternTokens.push(cp);
      }
    }
  } else {
    replacePattern = escapeRegExp(trimmed);
    for (const ch of trimmed) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined) patternTokens.push(cp);
    }
  }

  return {
    placeholder,
    replaceRe: new RegExp(replacePattern, caseInsensitive ? 'giu' : 'gu'),
    isWin,
    isUnc,
    caseInsensitive,
    pattern: patternTokens,
    lps: buildKmpLps(patternTokens),
    rawLength: trimmed.length,
  };
}

function prepareHostRootRedactor(hostRoots: {
  readonly workspaceDir?: string;
  readonly dataDir: string;
  readonly homeDir: string;
}): PreparedHostRootRedactor {
  const candidates: Array<[string | undefined, string]> = [
    [hostRoots.workspaceDir, '<workspace>'],
    [hostRoots.dataDir, '<data>'],
    [hostRoots.homeDir, '<home>'],
  ];
  const matchers: CompiledHostRootMatcher[] = [];
  let maxRootLength = 0;
  for (const [root, placeholder] of candidates) {
    if (!root) continue;
    const compiled = compileHostRootMatcher(root, placeholder);
    if (!compiled) continue;
    matchers.push(compiled);
    if (compiled.rawLength > maxRootLength) {
      maxRootLength = compiled.rawLength;
    }
  }
  return { matchers, maxRootLength };
}

function countCodePointsFrom(text: string, startIdx: number): number {
  let count = 0;
  for (let i = startIdx; i < text.length; ) {
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    count += 1;
    i += cp > 0xffff ? 2 : 1;
  }
  return count;
}

/**
 * Finds the longest suffix of `text` (>= 3 code points) that matches a prefix of `matcher`
 * under separator-equivalence and case rules, in O(|tail|) worst-case time via precomputed KMP.
 */
function matchTruncatedTailPrefixLength(
  text: string,
  matcher: CompiledHostRootMatcher,
): number {
  const pat = matcher.pattern;
  if (pat.length === 0 || text.length < 3) return 0;

  const isSepChar = matcher.isWin
    ? (code: number) => code === 47 || code === 92 // `/` or `\`
    : (code: number) => code === 47; // `/`

  // Collect up to `pat.length` collapsed tokens from the end of `text` walking backwards.
  const revTokens: number[] = [];
  const revStarts: number[] = [];
  const revRunLens: number[] = [];
  let idx = text.length;
  while (idx > 0 && revTokens.length < pat.length) {
    const lastUnit = text.charCodeAt(idx - 1);
    if (isSepChar(lastUnit)) {
      const runEnd = idx;
      while (idx > 0 && isSepChar(text.charCodeAt(idx - 1))) {
        idx -= 1;
      }
      revTokens.push(SEP_TOKEN);
      revStarts.push(idx);
      revRunLens.push(runEnd - idx);
      continue;
    }
    // Decode UTF-16 code point backwards (handle surrogate pair if present).
    let start = idx - 1;
    if (
      start > 0 &&
      lastUnit >= 0xdc00 &&
      lastUnit <= 0xdfff &&
      text.charCodeAt(start - 1) >= 0xd800 &&
      text.charCodeAt(start - 1) <= 0xdbff
    ) {
      start -= 1;
    }
    const rawCp = text.codePointAt(start) ?? 0;
    const tok = matcher.caseInsensitive ? foldUnicodeCodePoint(rawCp) : rawCp;
    revTokens.push(tok);
    revStarts.push(start);
    revRunLens.push(1);
    idx = start;
  }

  const streamLen = revTokens.length;
  if (streamLen === 0) return 0;

  // Run KMP forward over the reversed buffer (`rev[streamLen - 1 - t]`).
  let k = 0;
  for (let t = 0; t < streamLen; t += 1) {
    const tok = revTokens[streamLen - 1 - t];
    if (tok === undefined) continue;
    while (k > 0 && pat[k] !== tok) {
      k = matcher.lps[k - 1] ?? 0;
    }
    if (pat[k] === tok) {
      k += 1;
      if (k === pat.length && t < streamLen - 1) {
        k = matcher.lps[k - 1] ?? 0;
      }
    }
  }

  // Pick the longest valid prefix match (k tokens ending at `text.length`).
  while (k > 0) {
    const startStreamIdx = streamLen - k;
    const revIdx = streamLen - 1 - startStreamIdx;
    const startTextIdx = revStarts[revIdx];
    const startRunLen = revRunLens[revIdx];
    const uncOk =
      !matcher.isUnc ||
      (pat[0] === SEP_TOKEN && startRunLen !== undefined && startRunLen >= 2);
    if (
      startTextIdx !== undefined &&
      uncOk &&
      countCodePointsFrom(text, startTextIdx) >= 3
    ) {
      return text.length - startTextIdx;
    }
    k = matcher.lps[k - 1] ?? 0;
  }
  return 0;
}

function redactPatchText(
  rawPatch: string,
  redactor: PreparedHostRootRedactor,
  options?: { readonly preTruncated?: boolean },
): string {
  let text = rawPatch;

  // Replace known host root paths (native, forward-slash, repeated separators & JSON-escaped).
  for (const matcher of redactor.matchers) {
    matcher.replaceRe.lastIndex = 0;
    text = text.replace(matcher.replaceRe, matcher.placeholder);
  }

  // If input was pre-truncated at the scan window boundary, strip any partial host root prefix at the tail
  // using precompiled KMP prefix matchers (strictly O(L), exact UTF-16 slice boundaries).
  if (options?.preTruncated && text.length >= 3) {
    let bestStripLen = 0;
    for (const matcher of redactor.matchers) {
      const stripLen = matchTruncatedTailPrefixLength(text, matcher);
      if (stripLen > bestStripLen) {
        bestStripLen = stripLen;
      }
    }
    if (bestStripLen > 0) {
      text = text.slice(0, text.length - bestStripLen);
    }
  }

  // Redact bearer tokens, known provider key prefixes, and sensitive config assignments in O(N).
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, 'Bearer [REDACTED]')
    .replace(
      /\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/gu,
      '[REDACTED]',
    );

  return redactSensitiveAssignmentsLinear(text);
}

function truncateUtf8(
  input: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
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

function computeTopicHandle(
  role: CliMemoryRole,
  agentName: string,
  rawTopicName: string,
): string {
  const digest = createHash('sha256')
    .update(`${role}\0${agentName}\0${rawTopicName}`)
    .digest('hex')
    .slice(0, 16);
  return `topic_${digest}`;
}

export class CliBridgesService {
  private readonly deps: CliBridgesServiceDeps;
  private readonly cronTriggerInFlight = new Map<string, Promise<CliCronRun>>();
  private readonly cronTriggerCompleted = new Map<
    string,
    CompletedCronTrigger
  >();
  private readonly inspectedTurnDiffs = new Map<
    string,
    InspectedTurnDiffRecord
  >();
  private readonly turnDiffMutationVersions = new Map<string, number>();
  private readonly activeTurnDiffReads = new Map<string, Set<Set<string>>>();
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
    const host =
      this.deps.getLiveRuntimeHost() ?? (await this.deps.ensureLiveRuntime());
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

  private async resolveCronTargetToPublic(
    target:
      | { readonly mode: 'new' }
      | { readonly mode: 'sessionId'; readonly sessionId?: string },
  ): Promise<
    | { readonly accessible: true; readonly target: CliCronSessionTarget }
    | { readonly accessible: false }
  > {
    if (target.mode === 'new') {
      return { accessible: true, target: { mode: 'new' } };
    }
    if (!target.sessionId) {
      return { accessible: false };
    }
    const publicHandle = await this.deps.toVisiblePublicSessionHandle(
      target.sessionId,
    );
    if (!publicHandle) {
      return { accessible: false };
    }
    return {
      accessible: true,
      target: { mode: 'sessionId', sessionId: publicHandle },
    };
  }

  private async resolveCronSessionTargetForRuntime(
    target: CliCronSessionTarget,
  ): Promise<
    | { readonly mode: 'new' }
    | { readonly mode: 'sessionId'; readonly sessionId: string }
  > {
    if (target.mode === 'new') {
      return { mode: 'new' };
    }
    const rawId =
      typeof target.sessionId === 'string' ? target.sessionId.trim() : '';
    if (!rawId) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '指定会话模式必须提供可见会话标识。',
      );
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

  private mapCronDefinitionViewWithTarget(
    view: {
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
      readonly model?: string | null;
      readonly nextRunAtMs?: number;
      readonly createdAtMs: number;
      readonly updatedAtMs: number;
      readonly consumedAtMs?: number;
    },
    sessionTarget: CliCronSessionTarget,
  ): CliCronDefinition {
    const schedule: CliCronSchedule =
      view.schedule.kind === 'once'
        ? { kind: 'once', runAtMs: view.schedule.runAtMs }
        : {
            kind: 'recurring',
            expression: view.schedule.expression,
            timezone: view.schedule.timezone?.trim() || defaultTimezone(),
            ...(view.schedule.maxRuns !== undefined
              ? { maxRuns: view.schedule.maxRuns }
              : {}),
          };
    const model = parseModelRefFromRuntime(view.model);
    return {
      cronId: view.cronId,
      name: view.name,
      prompt: view.prompt,
      schedule,
      sessionTarget,
      ...(model !== undefined ? { model } : {}),
      enabled: view.enabled,
      ...(view.nextRunAtMs !== undefined
        ? { nextRunAtMs: view.nextRunAtMs }
        : {}),
      createdAtMs: view.createdAtMs,
      updatedAtMs: view.updatedAtMs,
      ...(view.consumedAtMs !== undefined
        ? { consumedAtMs: view.consumedAtMs }
        : {}),
    };
  }

  private async mapCronRunView(
    view: {
      readonly runId: string;
      readonly cronId: string;
      readonly triggerSource: 'manual' | 'scheduled';
      readonly sessionId?: string;
      readonly status: 'pending' | 'delivered' | 'failed';
      readonly createdAtMs: number;
      readonly deliveredAtMs?: number;
      readonly failedAtMs?: number;
      readonly errorCode?: string;
    },
    options?: { readonly tolerateSessionLookupFailure?: boolean },
  ): Promise<CliCronRun> {
    let publicSessionId: string | undefined;
    if (view.sessionId) {
      try {
        publicSessionId = await this.deps.toVisiblePublicSessionHandle(
          view.sessionId,
        );
      } catch (error) {
        if (!options?.tolerateSessionLookupFailure) {
          throw error;
        }
        publicSessionId = undefined;
      }
    }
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
        ...(view.deliveredAtMs !== undefined
          ? { deliveredAtMs: view.deliveredAtMs }
          : {}),
      };
    }
    if (view.status === 'failed') {
      return {
        ...base,
        status: 'failed',
        ...(view.failedAtMs !== undefined
          ? { failedAtMs: view.failedAtMs }
          : {}),
        ...(view.errorCode ? { errorCode: view.errorCode } : {}),
      };
    }
    return {
      ...base,
      status: 'pending',
    };
  }

  /** Evicts only completed trigger results; never evicts an in-flight manual trigger promise. */
  private pruneCompletedCronTriggers(): void {
    const now = Date.now();
    for (const [key, entry] of this.cronTriggerCompleted.entries()) {
      if (now - entry.createdAtMs > CRON_TRIGGER_CACHE_TTL_MS) {
        this.cronTriggerCompleted.delete(key);
      }
    }
    while (this.cronTriggerCompleted.size > MAX_CRON_TRIGGER_CACHE) {
      const oldest = this.cronTriggerCompleted.keys().next().value;
      if (!oldest) break;
      this.cronTriggerCompleted.delete(oldest);
    }
  }

  async listCronDefinitions(
    query: CliCronPageQuery = {},
  ): Promise<CliCronPage<CliCronDefinition>> {
    const { cron } = await this.requireCronService();
    const limit =
      query.limit !== undefined
        ? Math.min(100, Math.max(1, Math.trunc(query.limit)))
        : undefined;
    try {
      const page = cron.listDefinitions({
        includeDeleted: false,
        ...(query.cursor?.trim() ? { cursor: query.cursor.trim() } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      const items: CliCronDefinition[] = [];
      for (const item of page.items) {
        const resolved = await this.resolveCronTargetToPublic(
          item.sessionTarget,
        );
        // Never silently disguise an inaccessible/hidden session target as `{ mode: 'new' }`.
        if (!resolved.accessible) continue;
        items.push(this.mapCronDefinitionViewWithTarget(item, resolved.target));
      }
      return {
        items,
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
    let found: ReturnType<typeof cron.getDefinition>;
    try {
      found = cron.getDefinition(trimmedId);
    } catch (error) {
      throw mapBridgeError(error, '读取定时任务详情失败。');
    }
    if (!found || found.deletedAtMs !== undefined) {
      throw new HttpError(
        404,
        'CRON_NOT_FOUND',
        `未找到定时任务 "${trimmedId}"。`,
      );
    }
    const resolved = await this.resolveCronTargetToPublic(found.sessionTarget);
    if (!resolved.accessible) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '该定时任务绑定的目标会话已失效或不可访问，仅允许停用、删除或改绑有效会话。',
      );
    }
    return this.mapCronDefinitionViewWithTarget(found, resolved.target);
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
    const sessionTarget = await this.resolveCronSessionTargetForRuntime(
      input.sessionTarget,
    );
    const model = formatModelRefForRuntime(
      input.model,
      this.deps.toRuntimeProviderId,
    );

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
      // Reuse the already-verified canonical submitted target when the runtime echoes the same binding
      // so a transient post-create lookup glitch never fails an already-committed creation.
      const canonicalSubmittedTarget: CliCronSessionTarget =
        input.sessionTarget.mode === 'new'
          ? { mode: 'new' }
          : {
              mode: 'sessionId',
              sessionId: input.sessionTarget.sessionId.trim(),
            };
      const targetMatchesSubmitted =
        (created.sessionTarget.mode === 'new' &&
          canonicalSubmittedTarget.mode === 'new') ||
        (created.sessionTarget.mode === 'sessionId' &&
          sessionTarget.mode === 'sessionId' &&
          created.sessionTarget.sessionId === sessionTarget.sessionId);
      if (targetMatchesSubmitted) {
        return this.mapCronDefinitionViewWithTarget(
          created,
          canonicalSubmittedTarget,
        );
      }
      const resolved = await this.resolveCronTargetToPublic(
        created.sessionTarget,
      );
      if (!resolved.accessible) {
        throw new HttpError(
          403,
          'SESSION_NOT_ALLOWED',
          '定时任务目标会话不可访问。',
        );
      }
      return this.mapCronDefinitionViewWithTarget(created, resolved.target);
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
      throw new HttpError(
        404,
        'CRON_NOT_FOUND',
        `未找到定时任务 "${trimmedId}"。`,
      );
    }

    const existingTargetCheck = await this.resolveCronTargetToPublic(
      existing.sessionTarget,
    );
    const isSafeDisableOnly =
      patch.enabled === false &&
      patch.name === undefined &&
      patch.prompt === undefined &&
      patch.schedule === undefined &&
      patch.sessionTarget === undefined &&
      !Object.hasOwn(patch, 'model');

    if (
      !existingTargetCheck.accessible &&
      !isSafeDisableOnly &&
      patch.sessionTarget === undefined
    ) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '该定时任务绑定的目标会话已失效或不可访问，请先停用、删除或显式改绑有效会话。',
      );
    }

    const nextName = patch.name !== undefined ? patch.name.trim() : undefined;
    if (
      nextName !== undefined &&
      (!nextName || CONTROL_CHAR_RE.test(nextName))
    ) {
      throw new HttpError(400, 'VALIDATION_ERROR', '定时任务名称无效。');
    }
    const nextPrompt =
      patch.prompt !== undefined ? patch.prompt.trim() : undefined;
    if (nextPrompt !== undefined && !nextPrompt) {
      throw new HttpError(400, 'VALIDATION_ERROR', '定时任务提示词不能为空。');
    }
    const nextSchedule =
      patch.schedule !== undefined
        ? validateCronSchedule(patch.schedule)
        : undefined;
    const nextSessionTarget =
      patch.sessionTarget !== undefined
        ? await this.resolveCronSessionTargetForRuntime(patch.sessionTarget)
        : undefined;
    const hasModelKey = Object.hasOwn(patch, 'model');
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
          ...(nextSessionTarget !== undefined
            ? { sessionTarget: nextSessionTarget }
            : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(hasModelKey ? { model: nextModel ?? null } : {}),
        },
        { mutationSource: 'ui' },
      );
      const finalTarget = await this.resolveCronTargetToPublic(
        updated.sessionTarget,
      );
      return this.mapCronDefinitionViewWithTarget(
        updated,
        finalTarget.accessible
          ? finalTarget.target
          : { mode: 'sessionId', sessionId: 'session:unavailable' },
      );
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
      throw new HttpError(
        404,
        'CRON_NOT_FOUND',
        `未找到定时任务 "${trimmedId}"。`,
      );
    }
    try {
      await cron.deleteDefinition(
        { cronId: trimmedId },
        { mutationSource: 'ui' },
      );
    } catch (error) {
      throw mapBridgeError(error, '删除定时任务失败。');
    }
  }

  async setCronEnabled(
    cronId: string,
    enabled: boolean,
  ): Promise<CliCronDefinition> {
    return this.updateCronDefinition(cronId, { enabled });
  }

  async triggerCronRun(cronId: string, requestId: string): Promise<CliCronRun> {
    const { cron } = await this.requireCronService();
    const trimmedId = cronId.trim();
    const trimmedReqId = requestId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'cronId 不能为空。');
    }
    if (
      !trimmedReqId ||
      trimmedReqId.length > 128 ||
      CONTROL_CHAR_RE.test(trimmedReqId)
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '手动触发定时任务必须提供有效的 requestId。',
      );
    }

    this.pruneCompletedCronTriggers();
    const cacheKey = `${trimmedId}\0${trimmedReqId}`;
    const existingInFlight = this.cronTriggerInFlight.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }
    const existingCompleted = this.cronTriggerCompleted.get(cacheKey);
    if (existingCompleted) {
      return existingCompleted.run;
    }
    if (this.cronTriggerInFlight.size >= MAX_CRON_TRIGGER_INFLIGHT) {
      throw new HttpError(
        429,
        'TOO_MANY_REQUESTS',
        '同时执行中的手动定时任务过多，请稍后重试。',
      );
    }

    const promise = (async () => {
      const def = cron.getDefinition(trimmedId);
      if (!def || def.deletedAtMs !== undefined) {
        throw new HttpError(
          404,
          'CRON_NOT_FOUND',
          `未找到定时任务 "${trimmedId}"。`,
        );
      }
      const targetCheck = await this.resolveCronTargetToPublic(
        def.sessionTarget,
      );
      if (!targetCheck.accessible) {
        throw new HttpError(
          403,
          'SESSION_NOT_ALLOWED',
          '该定时任务绑定的目标会话已失效或不可访问，无法触发运行。',
        );
      }
      try {
        const run = await cron.triggerManualRun(trimmedId, {
          triggerSource: 'ui',
          requestId: trimmedReqId,
        });
        // Once the manual run has been dispatched, tolerate transient session-handle lookup errors
        // by omitting optional `sessionId` so the committed result is still cached for idempotency.
        return await this.mapCronRunView(run, {
          tolerateSessionLookupFailure: true,
        });
      } catch (error) {
        throw mapBridgeError(error, '手动触发定时任务失败。');
      }
    })();

    this.cronTriggerInFlight.set(cacheKey, promise);
    try {
      const run = await promise;
      if (this.cronTriggerInFlight.get(cacheKey) === promise) {
        this.cronTriggerInFlight.delete(cacheKey);
        this.cronTriggerCompleted.set(cacheKey, {
          createdAtMs: Date.now(),
          run,
        });
        this.pruneCompletedCronTriggers();
      }
      return run;
    } catch (error) {
      if (this.cronTriggerInFlight.get(cacheKey) === promise) {
        this.cronTriggerInFlight.delete(cacheKey);
      }
      throw error;
    }
  }

  async listCronRuns(
    cronId: string,
    query: CliCronPageQuery = {},
  ): Promise<CliCronPage<CliCronRun>> {
    const { cron } = await this.requireCronService();
    const trimmedId = cronId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'cronId 不能为空。');
    }
    const existing = cron.getDefinition(trimmedId);
    if (!existing || existing.deletedAtMs !== undefined) {
      throw new HttpError(
        404,
        'CRON_NOT_FOUND',
        `未找到定时任务 "${trimmedId}"。`,
      );
    }
    const targetCheck = await this.resolveCronTargetToPublic(
      existing.sessionTarget,
    );
    if (!targetCheck.accessible) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '该定时任务绑定的目标会话已失效或不可访问。',
      );
    }
    const limit =
      query.limit !== undefined
        ? Math.min(100, Math.max(1, Math.trunc(query.limit)))
        : undefined;
    try {
      const page = cron.listRuns({
        cronId: trimmedId,
        ...(query.cursor?.trim() ? { cursor: query.cursor.trim() } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      const items: CliCronRun[] = [];
      for (const item of page.items) {
        items.push(await this.mapCronRunView(item));
      }
      return {
        items,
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
    folderId: string | undefined,
    accessMode: 'read' | 'write',
    expectedGrantGeneration?: number,
  ): {
    readonly runtimeRef:
      | { readonly scope: 'user' }
      | { readonly scope: 'project'; readonly projectDir: string };
    readonly publicRef: CliHookScopeRef;
    readonly grantGeneration?: number;
  } {
    if (scope === 'user') {
      if (folderId !== undefined && folderId.trim().length > 0) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          '用户级钩子不允许指定项目文件夹。',
        );
      }
      if (expectedGrantGeneration !== undefined) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          '用户级钩子不允许指定授权代次。',
        );
      }
      return {
        runtimeRef: { scope: 'user' },
        publicRef: { scope: 'user' },
      };
    }
    if (scope === 'project') {
      const trimmedFolder = typeof folderId === 'string' ? folderId.trim() : '';
      if (!trimmedFolder) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          '项目级钩子必须指定已授权的项目文件夹。',
        );
      }
      const projectDir = this.deps.resolveAuthorizedFolderPath(trimmedFolder);
      const grantGeneration = this.deps.getFolderGrantGeneration(trimmedFolder);
      if (accessMode === 'write') {
        const grantAccess = this.deps.getFolderGrantAccess(trimmedFolder);
        if (grantAccess !== 'read-write') {
          throw new HttpError(
            403,
            'FOLDER_READ_ONLY',
            '当前项目文件夹仅为只读授权，修改自动化钩子需要先升级为读写授权。',
          );
        }
        if (expectedGrantGeneration !== undefined) {
          if (
            !Number.isInteger(expectedGrantGeneration) ||
            expectedGrantGeneration < 1
          ) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'expectedGrantGeneration 必须是正整数。',
            );
          }
          if (
            grantGeneration === undefined ||
            grantGeneration !== expectedGrantGeneration
          ) {
            throw new HttpError(
              409,
              'FOLDER_GRANT_STALE',
              '目标项目文件夹授权已变更，请刷新并重新确认授权后再修改钩子。',
            );
          }
        }
      }
      return {
        runtimeRef: { scope: 'project', projectDir },
        publicRef: { scope: 'project', folderId: trimmedFolder },
        ...(grantGeneration !== undefined ? { grantGeneration } : {}),
      };
    }
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      '无效的钩子作用域（仅支持 user 或 project）。',
    );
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
      ...(entry.definition.name?.trim()
        ? { name: entry.definition.name.trim() }
        : {}),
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

  private validateHookDefinitionInput(
    def: CoreHookDefinitionInput,
  ): CoreHookDefinitionInput {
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
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'matcher 包含非法控制字符。',
      );
    }
    const commandWindows =
      def.commandWindows !== undefined ? def.commandWindows.trim() : undefined;
    if (commandWindows !== undefined && CONTROL_CHAR_RE.test(commandWindows)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'commandWindows 包含非法控制字符。',
      );
    }
    const name = def.name !== undefined ? def.name.trim() : undefined;
    if (name !== undefined && CONTROL_CHAR_RE.test(name)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '钩子名称包含非法控制字符。',
      );
    }
    if (def.timeoutSeconds !== undefined) {
      if (
        typeof def.timeoutSeconds !== 'number' ||
        !Number.isInteger(def.timeoutSeconds) ||
        def.timeoutSeconds < 1 ||
        def.timeoutSeconds > 10
      ) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'timeoutSeconds 必须是 1 到 10 秒之间的整数。',
        );
      }
    }
    return {
      event,
      command,
      ...(matcher ? { matcher } : {}),
      ...(commandWindows ? { commandWindows } : {}),
      ...(def.timeoutSeconds !== undefined
        ? { timeoutSeconds: def.timeoutSeconds }
        : {}),
      ...(name ? { name } : {}),
    };
  }

  async listHooks(
    scope: CliHookScope,
    folderId?: string,
  ): Promise<CliHookList> {
    const { hookConfig } = await this.requireHookConfig();
    const { runtimeRef, publicRef } = this.resolveHookScope(
      scope,
      folderId,
      'read',
    );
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
    const { runtimeRef, publicRef, grantGeneration } = this.resolveHookScope(
      scope,
      folderId,
      'write',
    );
    let view: Awaited<ReturnType<typeof hookConfig.list>>;
    try {
      view = await hookConfig.list(runtimeRef);
    } catch (error) {
      throw mapBridgeError(error, '读取钩子编辑信息失败。');
    }
    const trimmedHookId = hookId?.trim();
    if (!trimmedHookId) {
      return {
        scope: publicRef.scope,
        ...(publicRef.scope === 'project'
          ? { folderId: publicRef.folderId }
          : {}),
        ...(publicRef.scope === 'project' && grantGeneration !== undefined
          ? { grantGeneration }
          : {}),
        revision: view.config.revision,
      };
    }
    const found = view.hooks.find((h) => h.hookId === trimmedHookId);
    if (!found) {
      throw new HttpError(
        404,
        'LOCAL_HOOK_NOT_FOUND',
        `未找到钩子 "${trimmedHookId}"。`,
      );
    }
    return {
      scope: publicRef.scope,
      ...(publicRef.scope === 'project'
        ? { folderId: publicRef.folderId }
        : {}),
      ...(publicRef.scope === 'project' && grantGeneration !== undefined
        ? { grantGeneration }
        : {}),
      revision: view.config.revision,
      hookId: found.hookId,
      enabled: found.enabled,
      definition: {
        event: found.definition.event,
        command: found.definition.command,
        ...(found.definition.matcher !== undefined
          ? { matcher: found.definition.matcher }
          : {}),
        ...(found.definition.commandWindows !== undefined
          ? { commandWindows: found.definition.commandWindows }
          : {}),
        ...(found.definition.timeoutSeconds !== undefined
          ? { timeoutSeconds: found.definition.timeoutSeconds }
          : {}),
        ...(found.definition.name !== undefined
          ? { name: found.definition.name }
          : {}),
      },
    };
  }

  async createHook(
    input: CoreHookCreateInput,
  ): Promise<CliHookList & { readonly hookId: string }> {
    const { hookConfig } = await this.requireHookConfig();
    const { runtimeRef, publicRef } = this.resolveHookScope(
      input.scope,
      input.scope === 'project' ? input.folderId : undefined,
      'write',
      input.expectedGrantGeneration,
    );
    const definition = this.validateHookDefinitionInput(input.definition);
    try {
      const result = await hookConfig.create(
        runtimeRef,
        input.expectedRevision,
        definition,
      );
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
      'write',
      input.expectedGrantGeneration,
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

  async deleteHook(
    hookId: string,
    input: CoreHookDeleteInput,
  ): Promise<CliHookList> {
    const { hookConfig } = await this.requireHookConfig();
    const trimmedId = hookId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'hookId 不能为空。');
    }
    const { runtimeRef, publicRef } = this.resolveHookScope(
      input.scope,
      input.scope === 'project' ? input.folderId : undefined,
      'write',
      input.expectedGrantGeneration,
    );
    try {
      const result = await hookConfig.delete(
        runtimeRef,
        trimmedId,
        input.expectedRevision,
      );
      return this.mapHookListToPublic(result, publicRef);
    } catch (error) {
      throw mapBridgeError(error, '删除钩子失败。');
    }
  }

  async setHookEnabled(
    hookId: string,
    input: CoreHookToggleInput,
  ): Promise<CliHookList> {
    const { hookConfig } = await this.requireHookConfig();
    const trimmedId = hookId.trim();
    if (!trimmedId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'hookId 不能为空。');
    }
    const { runtimeRef, publicRef } = this.resolveHookScope(
      input.scope,
      input.scope === 'project' ? input.folderId : undefined,
      'write',
      input.expectedGrantGeneration,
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

  async setHookScopeEnabled(
    input: CoreHookScopeToggleInput,
  ): Promise<CliHookList> {
    const { hookConfig } = await this.requireHookConfig();
    const { runtimeRef, publicRef } = this.resolveHookScope(
      input.scope,
      input.scope === 'project' ? input.folderId : undefined,
      'write',
      input.expectedGrantGeneration,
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
    const rootRedactor = prepareHostRootRedactor(hostRoots);
    const rootMarginBytes = rootRedactor.maxRootLength * 4;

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
        const cap = Math.min(MAX_PATCH_BYTES_PER_FILE, remainingTotalBytes);
        if (cap <= 0) {
          patch = '';
          fileTruncated = rawPatch.length > 0;
        } else {
          // Bound input BEFORE running redaction so giant/minified files cannot stall Core,
          // reserving extra bytes for host-root context and handling cross-window quotes safely.
          const scanWindowBytes = cap * 2 + 4096 + rootMarginBytes;
          const preCapped = truncateUtf8(rawPatch, scanWindowBytes);
          const redacted = redactPatchText(preCapped.text, rootRedactor, {
            preTruncated: preCapped.truncated,
          });
          const capped = truncateUtf8(redacted, cap);
          patch = capped.text;
          remainingTotalBytes = Math.max(
            0,
            remainingTotalBytes - Buffer.byteLength(capped.text, 'utf8'),
          );
          if (preCapped.truncated || capped.truncated) {
            fileTruncated = true;
          }
        }
      }
      if (fileTruncated) {
        truncated = true;
      }

      files.push({
        relativePath: safePath,
        kind: mapDiffKind(item.status),
        ...(typeof item.additions === 'number' &&
        Number.isFinite(item.additions)
          ? { additions: item.additions }
          : {}),
        ...(typeof item.deletions === 'number' &&
        Number.isFinite(item.deletions)
          ? { deletions: item.deletions }
          : {}),
        ...(patch !== undefined ? { patch } : {}),
        truncated: fileTruncated,
      });
    }

    return { files, truncated };
  }

  private mapTurnDiffView(
    view: Pick<
      TurnDiffView,
      'fileChanges' | 'changeSetId' | 'canUndo' | 'canReapply' | 'undoable'
    >,
    workspaceDir?: string,
  ): CliTurnDiff {
    const base = this.sanitizeDiffFiles(view.fileChanges, workspaceDir);
    const changeSetId =
      typeof view.changeSetId === 'string' &&
      SAFE_CHANGESET_ID_RE.test(view.changeSetId.trim())
        ? view.changeSetId.trim()
        : undefined;
    return {
      ...base,
      ...(changeSetId ? { changeSetId } : {}),
      canUndo: Boolean(view.canUndo ?? view.undoable),
      canReapply: Boolean(view.canReapply),
    };
  }

  async getSessionDiff(
    conversationId: string,
    messageId?: string,
  ): Promise<CliSessionDiff> {
    const { diff } = await this.requireDiffBridge();
    const resolved =
      await this.deps.resolveVisibleConversationSession(conversationId);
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

  private pruneInspectedTurnDiffs(): void {
    const now = Date.now();
    for (const [key, rec] of this.inspectedTurnDiffs.entries()) {
      if (rec.expiresAtMs <= now) {
        this.inspectedTurnDiffs.delete(key);
      }
    }
    while (this.inspectedTurnDiffs.size > MAX_INSPECTED_TURN_DIFFS) {
      const oldest = this.inspectedTurnDiffs.keys().next().value;
      if (!oldest) break;
      this.inspectedTurnDiffs.delete(oldest);
    }
  }

  private recordInspectedTurnDiff(
    runtimeSessionId: string,
    turnDiff: CliTurnDiff,
    options: { readonly allowEmptyFiles?: boolean } = {},
  ): number | undefined {
    this.pruneInspectedTurnDiffs();
    if (!turnDiff.changeSetId) return undefined;
    const key = `${runtimeSessionId}\0${turnDiff.changeSetId}`;
    // Do not register previews whose files were all filtered out as external/out-of-workspace.
    if (
      !options.allowEmptyFiles &&
      turnDiff.files.length === 0 &&
      turnDiff.truncated
    ) {
      this.inspectedTurnDiffs.delete(key);
      return undefined;
    }
    if (!turnDiff.canUndo && !turnDiff.canReapply) {
      this.inspectedTurnDiffs.delete(key);
      return undefined;
    }
    const mutationVersion = this.turnDiffMutationVersions.get(key) ?? 0;
    this.inspectedTurnDiffs.set(key, {
      canUndo: turnDiff.canUndo,
      canReapply: turnDiff.canReapply,
      expiresAtMs: Date.now() + INSPECTED_TURN_DIFF_TTL_MS,
      mutationVersion,
    });
    return mutationVersion;
  }

  private requireInspectedTurnDiff(
    runtimeSessionId: string,
    changeSetId: string,
    action: 'revert' | 'reapply',
  ): CliTurnDiffMutationResult | undefined {
    this.pruneInspectedTurnDiffs();
    const key = `${runtimeSessionId}\0${changeSetId}`;
    const record = this.inspectedTurnDiffs.get(key);
    if (!record) {
      return { success: false, code: 'not-found' };
    }
    if (action === 'revert' && !record.canUndo) {
      return { success: false, code: 'conflict' };
    }
    if (action === 'reapply' && !record.canReapply) {
      return { success: false, code: 'conflict' };
    }
    return undefined;
  }

  private notifyTurnDiffMutated(
    runtimeSessionId: string,
    changeSetIds: readonly (string | undefined)[],
  ): void {
    const seen = new Set<string>();
    for (const id of changeSetIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const key = `${runtimeSessionId}\0${id}`;
      this.turnDiffMutationVersions.set(
        key,
        (this.turnDiffMutationVersions.get(key) ?? 0) + 1,
      );
      while (
        this.turnDiffMutationVersions.size >
        MAX_INSPECTED_TURN_DIFFS * 2
      ) {
        const oldestKey = this.turnDiffMutationVersions.keys().next().value;
        if (!oldestKey) break;
        this.turnDiffMutationVersions.delete(oldestKey);
      }
    }
    const readers = this.activeTurnDiffReads.get(runtimeSessionId);
    if (!readers || readers.size === 0) return;
    for (const readerSet of readers) {
      for (const id of seen) {
        readerSet.add(id);
      }
    }
  }

  async getTurnDiff(
    conversationId: string,
    selector: CliTurnDiffSelector,
  ): Promise<CliTurnDiff> {
    const { diff } = await this.requireDiffBridge();
    const resolved =
      await this.deps.resolveVisibleConversationSession(conversationId);
    if (!resolved) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '仅支持查看可见用户对话的单轮变更。',
      );
    }
    const req: Record<string, unknown> = { id: resolved.sessionId };
    if (
      'turnId' in selector &&
      typeof selector.turnId === 'string' &&
      selector.turnId.trim()
    ) {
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
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '缺少有效的单轮变更选择器。',
      );
    }

    try {
      let lastMapped: CliTurnDiff | undefined;
      for (let attemptIdx = 0; attemptIdx < 2; attemptIdx += 1) {
        const mutatedIds = new Set<string>();
        let readers = this.activeTurnDiffReads.get(resolved.sessionId);
        if (!readers) {
          readers = new Set();
          this.activeTurnDiffReads.set(resolved.sessionId, readers);
        }
        readers.add(mutatedIds);
        let resp: TurnDiffView;
        try {
          resp = await diff.getTurnDiff({} as never, req as never);
        } finally {
          readers.delete(mutatedIds);
          if (readers.size === 0) {
            this.activeTurnDiffReads.delete(resolved.sessionId);
          }
        }

        // Synchronously map, check mid-flight mutations, register eligibility, and verify
        // current eligibility version without any intervening `await` so no concurrent
        // revert/reapply microtask can interleave between registration and return.
        const mapped = this.mapTurnDiffView(resp, resolved.workspaceDir);
        lastMapped = mapped;
        const mutatedMidFlight = Boolean(
          mapped.changeSetId && mutatedIds.has(mapped.changeSetId),
        );
        if (mutatedMidFlight) {
          continue;
        }
        const capturedVersion = this.recordInspectedTurnDiff(
          resolved.sessionId,
          mapped,
        );
        const allFilesFiltered = mapped.files.length === 0 && mapped.truncated;
        if (
          mapped.changeSetId &&
          !allFilesFiltered &&
          (mapped.canUndo || mapped.canReapply)
        ) {
          const key = `${resolved.sessionId}\0${mapped.changeSetId}`;
          const currentVersion = this.turnDiffMutationVersions.get(key) ?? 0;
          const currentRecord = this.inspectedTurnDiffs.get(key);
          if (
            capturedVersion === undefined ||
            currentVersion !== capturedVersion ||
            !currentRecord ||
            currentRecord.canUndo !== mapped.canUndo ||
            currentRecord.canReapply !== mapped.canReapply
          ) {
            continue;
          }
        }
        return mapped;
      }

      // Still racing on the same changeSet: never return stale actionable buttons.
      return {
        ...(lastMapped ?? { files: [], truncated: false }),
        canUndo: false,
        canReapply: false,
      };
    } catch (error) {
      throw mapBridgeError(error, '读取单轮文件变更失败。');
    }
  }

  private mapTurnDiffMutationError(error: unknown): CliTurnDiffMutationResult {
    const rec = error as
      | { status?: unknown; code?: unknown; message?: unknown }
      | undefined;
    const code = typeof rec?.code === 'string' ? rec.code : '';
    const status = typeof rec?.status === 'number' ? rec.status : 0;
    if (code === 'TURN_DIFF_CONFLICT' || status === 409) {
      return { success: false, code: 'conflict' };
    }
    if (
      code === 'TURN_DIFF_NOT_FOUND' ||
      code === 'SESSION_NOT_FOUND' ||
      status === 404
    ) {
      return { success: false, code: 'not-found' };
    }
    if (
      code === 'OPENCODE_DIFF_UNAVAILABLE' ||
      code === 'DIFF_UNAVAILABLE' ||
      status === 503
    ) {
      return { success: false, code: 'unavailable' };
    }
    return { success: false, code: 'failed' };
  }

  async revertTurnDiff(
    conversationId: string,
    changeSetId: string,
  ): Promise<CliTurnDiffMutationResult> {
    const { diff } = await this.requireDiffBridge();
    const resolved =
      await this.deps.resolveVisibleConversationSession(conversationId);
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
    const precheckError = this.requireInspectedTurnDiff(
      resolved.sessionId,
      safeChangeSetId,
      'revert',
    );
    if (precheckError) {
      return precheckError;
    }
    const key = `${resolved.sessionId}\0${safeChangeSetId}`;
    try {
      const resp = await diff.revertTurnDiff({} as never, {
        id: resolved.sessionId,
        changeSetId: safeChangeSetId,
      });
      if (!resp.success) {
        return { success: false, code: 'failed' };
      }
      // Invalidate original changeSet record & notify in-flight readers targeting this changeSet.
      this.inspectedTurnDiffs.delete(key);
      const nextTurnDiff = resp.turnDiff
        ? this.mapTurnDiffView(resp.turnDiff, resolved.workspaceDir)
        : undefined;
      this.notifyTurnDiffMutated(resolved.sessionId, [
        safeChangeSetId,
        nextTurnDiff?.changeSetId,
      ]);
      if (nextTurnDiff?.changeSetId) {
        this.recordInspectedTurnDiff(resolved.sessionId, nextTurnDiff, {
          allowEmptyFiles: true,
        });
      }
      return {
        success: true,
        ...(nextTurnDiff ? { turnDiff: nextTurnDiff } : {}),
      };
    } catch (error) {
      const mappedErr = this.mapTurnDiffMutationError(error);
      if (
        !mappedErr.success &&
        (mappedErr.code === 'not-found' || mappedErr.code === 'conflict')
      ) {
        this.notifyTurnDiffMutated(resolved.sessionId, [safeChangeSetId]);
        this.inspectedTurnDiffs.delete(key);
      }
      return mappedErr;
    }
  }

  async reapplyTurnDiff(
    conversationId: string,
    changeSetId: string,
  ): Promise<CliTurnDiffMutationResult> {
    const { diff } = await this.requireDiffBridge();
    const resolved =
      await this.deps.resolveVisibleConversationSession(conversationId);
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
    const precheckError = this.requireInspectedTurnDiff(
      resolved.sessionId,
      safeChangeSetId,
      'reapply',
    );
    if (precheckError) {
      return precheckError;
    }
    const key = `${resolved.sessionId}\0${safeChangeSetId}`;
    try {
      const resp = await diff.reapplyTurnDiff({} as never, {
        id: resolved.sessionId,
        changeSetId: safeChangeSetId,
      });
      if (!resp.success) {
        return { success: false, code: 'failed' };
      }
      // Invalidate original changeSet record & notify in-flight readers targeting this changeSet.
      this.inspectedTurnDiffs.delete(key);
      const nextTurnDiff = this.mapTurnDiffView(resp, resolved.workspaceDir);
      this.notifyTurnDiffMutated(resolved.sessionId, [
        safeChangeSetId,
        nextTurnDiff.changeSetId,
      ]);
      if (nextTurnDiff.changeSetId) {
        this.recordInspectedTurnDiff(resolved.sessionId, nextTurnDiff, {
          allowEmptyFiles: true,
        });
      }
      return {
        success: true,
        turnDiff: nextTurnDiff,
      };
    } catch (error) {
      const mappedErr = this.mapTurnDiffMutationError(error);
      if (
        !mappedErr.success &&
        (mappedErr.code === 'not-found' || mappedErr.code === 'conflict')
      ) {
        this.notifyTurnDiffMutated(resolved.sessionId, [safeChangeSetId]);
        this.inspectedTurnDiffs.delete(key);
      }
      return mappedErr;
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Layered Memory Config, User/Agent Profiles & Role-Bound Opaque Topics
  // ---------------------------------------------------------------------------

  private resolveMemoryRoleAgentName(role: string): {
    readonly role: CliMemoryRole;
    readonly agentName: string;
  } {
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
      return {
        role: 'planner',
        agentName: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
      };
    }
    return {
      role: 'worker',
      agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
    };
  }

  private projectMemoryStateFromHost(
    host: TinyBunnyRuntimeHost | undefined,
  ): CliMemoryState {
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
    const host =
      this.deps.getLiveRuntimeHost() ?? (await this.deps.ensureLiveRuntime());
    return this.projectMemoryStateFromHost(host);
  }

  async updateMemoryConfig(change: CliMemoryChange): Promise<CliMemoryState> {
    const prev = this.memoryConfigChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.memoryConfigChain = prev.then(
      () => gate,
      () => gate,
    );
    await prev.catch(() => undefined);

    try {
      const host = await this.requireLiveHost();
      const updates: Array<{ readonly field: string; readonly set: boolean }> =
        [];

      if (change.legacy !== undefined) {
        if (!isPlainRecord(change.legacy)) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'memory.legacy 必须是对象。',
          );
        }
        if (change.legacy.enabled !== undefined) {
          if (typeof change.legacy.enabled !== 'boolean') {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'legacy.enabled 必须是布尔值。',
            );
          }
          updates.push({ field: 'memory.enabled', set: change.legacy.enabled });
        }
        if (change.legacy.proactive !== undefined) {
          if (typeof change.legacy.proactive !== 'boolean') {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'legacy.proactive 必须是布尔值。',
            );
          }
          updates.push({
            field: 'memory.proactive',
            set: change.legacy.proactive,
          });
        }
      }

      if (change.v2 !== undefined) {
        if (!isPlainRecord(change.v2)) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'memory.v2 必须是对象。',
          );
        }
        if (change.v2.enabled !== undefined) {
          if (typeof change.v2.enabled !== 'boolean') {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'v2.enabled 必须是布尔值。',
            );
          }
          updates.push({ field: 'memory.v2_enabled', set: change.v2.enabled });
        }
        if (change.v2.writeEnabled !== undefined) {
          if (typeof change.v2.writeEnabled !== 'boolean') {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'v2.writeEnabled 必须是布尔值。',
            );
          }
          updates.push({
            field: 'memory.v2.writeEnabled',
            set: change.v2.writeEnabled,
          });
        }
        if (change.v2.recallEnabled !== undefined) {
          if (typeof change.v2.recallEnabled !== 'boolean') {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'v2.recallEnabled 必须是布尔值。',
            );
          }
          updates.push({
            field: 'memory.v2.recallEnabled',
            set: change.v2.recallEnabled,
          });
        }
      }

      if (change.bunny !== undefined) {
        if (!isPlainRecord(change.bunny)) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'memory.bunny 必须是对象。',
          );
        }
        if (change.bunny.enabled !== undefined) {
          if (typeof change.bunny.enabled !== 'boolean') {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'bunny.enabled 必须是布尔值。',
            );
          }
          updates.push({
            field: 'bunny.memory.enabled',
            set: change.bunny.enabled,
          });
        }
      }

      // Commit all requested dotted memory fields in ONE atomic config lock & file write
      // so a write failure never leaves half-applied memory settings on disk.
      if (updates.length > 0) {
        const batchPayload: Record<string, boolean> = {};
        for (const item of updates) {
          batchPayload[item.field] = item.set;
        }
        try {
          await host.host.apiHost.updateConfig(batchPayload);
        } catch (error) {
          throw mapBridgeError(error, '原子更新记忆配置失败，已保留原配置。');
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
      throw new HttpError(
        413,
        'PAYLOAD_TOO_LARGE',
        '资料内容不能超过 256 KB。',
      );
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
      const res =
        await host.host.apiHost.memoryFacade.writeUserMemoryForManagement(
          safeContent,
        );
      return { content: res.content };
    } catch (error) {
      throw mapBridgeError(error, '保存个人资料失败。');
    }
  }

  async getAgentMemory(role: string): Promise<CliMemoryProfile> {
    const host = await this.requireLiveHost();
    const { agentName } = this.resolveMemoryRoleAgentName(role);
    try {
      const res =
        await host.host.apiHost.memoryFacade.getAgentMemory(agentName);
      return { content: res.content };
    } catch (error) {
      throw mapBridgeError(error, '读取角色资料失败。');
    }
  }

  async writeAgentMemory(
    role: string,
    content: string,
  ): Promise<CliMemoryProfile> {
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

  async getMemoryTopic(
    role: string,
    topicId: string,
  ): Promise<CliMemoryTopicDetail> {
    const host = await this.requireLiveHost();
    const { role: safeRole, agentName } = this.resolveMemoryRoleAgentName(role);
    const trimmedTopicId = topicId.trim();
    if (!SAFE_TOPIC_HANDLE_RE.test(trimmedTopicId)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '无效的话题标识。');
    }
    try {
      const topics = await host.host.apiHost.memoryFacade.listTopics(agentName);
      const matched = topics.find(
        (t) =>
          computeTopicHandle(safeRole, agentName, t.name) === trimmedTopicId,
      );
      if (!matched) {
        throw new HttpError(
          404,
          'TOPIC_NOT_FOUND',
          '未找到该角色下的对应记忆话题。',
        );
      }
      const detail = await host.host.apiHost.memoryFacade.getTopic(
        agentName,
        matched.name,
      );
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
        (t) =>
          computeTopicHandle(safeRole, agentName, t.name) === trimmedTopicId,
      );
      if (!matched) {
        throw new HttpError(
          404,
          'TOPIC_NOT_FOUND',
          '未找到该角色下的对应记忆话题。',
        );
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
      const operation: CliSandboxViolation['operation'] =
        VALID_VIOLATION_OPERATIONS.has(item.operation)
          ? item.operation
          : 'unknown';
      const source: CliSandboxViolation['source'] = VALID_VIOLATION_SOURCES.has(
        item.source,
      )
        ? item.source
        : 'runtime';
      const target: CliSandboxViolation['target'] = VALID_VIOLATION_TARGETS.has(
        item.target,
      )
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
