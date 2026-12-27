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
  /** Verifies live session visibility before issuing an opaque public handle; returns undefined for deleted/hidden sessions. */
  readonly toVisiblePublicSessionHandle: (
    runtimeSessionId: string,
  ) => Promise<ConversationId | undefined>;
  readonly resolveAuthorizedFolderPath: (folderId: string) => string;
  readonly getFolderGrantAccess: (folderId: string) => 'read' | 'read-write' | undefined;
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
}

const MAX_CRON_TRIGGER_INFLIGHT = 64;
const MAX_INSPECTED_TURN_DIFFS = 200;
const INSPECTED_TURN_DIFF_TTL_MS = 30 * 60_000;
const SENSITIVE_KEY_SUFFIX_RE =
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|owner[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|secret|token|authorization|cookie|x-api-key)$/iu;
const HARMLESS_SECRET_LITERAL_RE = /^(?:true|false|null|undefined|\[REDACTED\])$/iu;
const MAX_SENSITIVE_KEY_TAIL_LEN = 32;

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

function isRelativeInsideRoot(rel: string, sep: string): boolean {
  if (!rel || rel === '.' || rel === '..') return false;
  if (rel.startsWith(`..${sep}`)) return false;
  const parts = rel.split(/[\\/]/u);
  return !parts.some((seg) => seg === '..');
}

function isWindowsAbsolutePath(rawPath: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/u.test(rawPath) ||
    rawPath.startsWith('\\\\') ||
    /^\/\/[^\\/]+[\\/]+[^\\/]+/u.test(rawPath)
  );
}

function toWin32Path(rawPath: string): string {
  return rawPath.startsWith('//') ? `\\\\${rawPath.slice(2).replaceAll('/', '\\')}` : rawPath;
}

/**
 * Normalizes and confines a diff file path to a workspace-relative POSIX path.
 * Distinguishes Windows (drive / `\\server\share` / `//server/share`) vs POSIX absolute path
 * syntax BEFORE resolving so `///posix/path` retains POSIX case-sensitive semantics and foreign
 * paths (e.g. `D:\external\a.txt` on POSIX) are never joined into cwd.
 */
function normalizeSafeRelativePath(rawFile: string, workspaceDir?: string): string | undefined {
  const trimmed = rawFile.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return undefined;

  let relCandidate: string;
  const isWinAbs = isWindowsAbsolutePath(trimmed);
  const isPosixAbs = trimmed.startsWith('/') && !isWinAbs;

  if (isWinAbs) {
    if (!workspaceDir || !isWindowsAbsolutePath(workspaceDir)) return undefined;
    const absWorkspace = path.win32.resolve(toWin32Path(workspaceDir));
    const absCandidate = path.win32.resolve(toWin32Path(trimmed));
    const rel = path.win32.relative(absWorkspace.toLowerCase(), absCandidate.toLowerCase());
    if (!isRelativeInsideRoot(rel, path.win32.sep) || path.win32.isAbsolute(rel)) {
      return undefined;
    }
    // Preserve original casing by computing relative on the resolved non-lowercased paths.
    relCandidate = path.win32.relative(absWorkspace, absCandidate);
  } else if (isPosixAbs) {
    if (!workspaceDir) return undefined;
    const wsPosixAbs = workspaceDir.startsWith('/') && !isWindowsAbsolutePath(workspaceDir);
    if (!wsPosixAbs) return undefined;
    const absWorkspace = path.posix.resolve(workspaceDir);
    const absCandidate = path.posix.resolve(trimmed);
    const rel = path.posix.relative(absWorkspace, absCandidate);
    if (!isRelativeInsideRoot(rel, path.posix.sep) || path.posix.isAbsolute(rel)) {
      return undefined;
    }
    relCandidate = rel;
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

function isUrlQueryContext(line: string, fullKeyStart: number, eqIdx: number, valStart: number): boolean {
  if (line[eqIdx] !== '=' || valStart !== eqIdx + 1 || fullKeyStart <= 0) return false;
  // Require no whitespace between key and `=`.
  if (fullKeyStart > eqIdx) return false;
  const prev = line[fullKeyStart - 1];
  if (prev === '?') return true;
  if (prev !== '&') return false;
  // Verify `?` appears earlier in the same whitespace-free URL token.
  for (let k = fullKeyStart - 2; k >= 0; k -= 1) {
    const ch = line[k]!;
    if (ch === ' ' || ch === '\t' || ch === '"' || ch === "'") return false;
    if (ch === '?') return true;
  }
  return false;
}

function isUrlQueryDelimiter(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '"' ||
    ch === "'" ||
    ch === '&' ||
    ch === '#' ||
    ch === ')' ||
    ch === '>'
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
    ch === ')'
  );
}

/**
 * Single-line strictly O(N) separator-anchored scanner for sensitive config assignments.
 * Because `redactSensitiveAssignmentsLinear` isolates every line independently, trailing
 * backslashes can never cross line boundaries and unclosed quotes are unconditionally masked
 * to the end of the current line.
 */
function redactSensitiveAssignmentsLine(line: string): string {
  const len = line.length;
  let out = '';
  let lastEmit = 0;
  let i = 0;
  let seenStructuralOpen = false;

  while (i < len) {
    const ch = line[i]!;
    if (ch === '{' || ch === '[') {
      seenStructuralOpen = true;
      i += 1;
      continue;
    }
    if (ch !== ':' && ch !== '=') {
      i += 1;
      continue;
    }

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
    while (fullKeyStart > 0 && isKeyIdentifierCode(line.charCodeAt(fullKeyStart - 1))) {
      fullKeyStart -= 1;
    }
    const tailStart = Math.max(fullKeyStart, keyEnd - MAX_SENSITIVE_KEY_TAIL_LEN);
    if (keyEnd === fullKeyStart || !SENSITIVE_KEY_SUFFIX_RE.test(line.slice(tailStart, keyEnd))) {
      // Non-sensitive key: NEVER consume its value so nested secrets inside strings/JSON are scanned.
      i += 1;
      continue;
    }

    // Sensitive key confirmed: advance past `:`/`=` and optional horizontal whitespace.
    let v = i + 1;
    while (v < len && (line[v] === ' ' || line[v] === '\t')) {
      v += 1;
    }
    if (v >= len) {
      i += 1;
      continue;
    }

    const valCh = line[v]!;

    // Case A: Backslash-escaped quoted value (e.g. `\"secret\"` or multi-level `\\\"secret\\\"`).
    if (valCh === '\\') {
      let openBs = 0;
      while (v + openBs < len && line[v + openBs] === '\\') {
        openBs += 1;
      }
      if (v + openBs < len && (line[v + openBs] === '"' || line[v + openBs] === "'")) {
        const q = line[v + openBs]!;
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
            if (bsEnd < len && line[bsEnd] === q) {
              // Only close when backslash run matches opening escape depth AND is followed by a valid boundary.
              if (bsCount === openBs && isEscapedQuoteAfterBoundary(line[bsEnd + 1])) {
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
          out += line.slice(lastEmit, v) + `${prefix}[REDACTED]${prefix}`;
          lastEmit = j;
          i = j;
          continue;
        }
        // Unclosed escaped quote: unconditionally mask to end of current line.
        out += line.slice(lastEmit, v) + `${prefix}[REDACTED]`;
        lastEmit = len;
        i = len;
        continue;
      }
    }

    // Case B: Regular quoted value (`"..."` or `'...'`).
    if (valCh === '"' || valCh === "'") {
      const q = valCh;
      let j = v + 1;
      let closed = false;
      while (j < len) {
        if (line[j] === '\\') {
          j = Math.min(len, j + 2);
          continue;
        }
        if (line[j] === q) {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        out += line.slice(lastEmit, v) + `${q}[REDACTED]${q}`;
        lastEmit = j;
        i = j;
        continue;
      }
      // Unclosed quote (including trailing `\` or cross-window truncation): mask to end of line.
      out += line.slice(lastEmit, v) + `${q}[REDACTED]`;
      lastEmit = len;
      i = len;
      continue;
    }

    // Case C: Bare unquoted value. Distinguish URL query parameters from general config assignments
    // so punctuation like `&`, `)`, `[`, `#` in unquoted secrets never terminates redaction early.
    const urlQuery =
      !hadSpaceBeforeSep && !keyHadQuote && isUrlQueryContext(line, fullKeyStart, i, v);
    let j = v;
    if (urlQuery) {
      while (j < len && !isUrlQueryDelimiter(line[j]!)) {
        j += 1;
      }
    } else {
      while (j < len) {
        const cur = line[j]!;
        if (cur === ' ' || cur === '\t' || cur === '"' || cur === "'") {
          break;
        }
        // Never stop at zero length on punctuation; only allow structural endings after >=1 char.
        if (j > v) {
          if (cur === ';') break;
          if (seenStructuralOpen && (cur === ',' || cur === '}' || cur === ']')) break;
        }
        j += 1;
      }
    }
    if (j > v) {
      const bareVal = line.slice(v, j);
      if (!HARMLESS_SECRET_LITERAL_RE.test(bareVal)) {
        out += line.slice(lastEmit, v) + '[REDACTED]';
        lastEmit = j;
      }
      i = j;
      continue;
    }

    i += 1;
  }

  if (lastEmit === 0) return line;
  return out + line.slice(lastEmit);
}

/**
 * Strictly O(N) line-isolated scanner for sensitive config assignments.
 * Preserves exact line separators (`\r\n`, `\n`, `\r`) and guarantees no line can interfere
 * with scanning of subsequent lines.
 */
function redactSensitiveAssignmentsLinear(input: string): string {
  const len = input.length;
  let out = '';
  let lineStart = 0;
  let changed = false;

  while (lineStart < len) {
    let lineEnd = lineStart;
    while (lineEnd < len && input[lineEnd] !== '\n' && input[lineEnd] !== '\r') {
      lineEnd += 1;
    }
    const line = input.slice(lineStart, lineEnd);
    const redactedLine = redactSensitiveAssignmentsLine(line);
    if (redactedLine !== line) changed = true;
    out += redactedLine;
    if (lineEnd < len) {
      if (input[lineEnd] === '\r' && lineEnd + 1 < len && input[lineEnd + 1] === '\n') {
        out += '\r\n';
        lineStart = lineEnd + 2;
      } else {
        out += input[lineEnd]!;
        lineStart = lineEnd + 1;
      }
    } else {
      lineStart = len;
    }
  }

  return changed ? out : input;
}

function collectHostRootVariants(hostRoots: {
  readonly workspaceDir?: string;
  readonly dataDir: string;
  readonly homeDir: string;
}): Array<{ readonly variants: readonly string[]; readonly placeholder: string }> {
  const rootReplacements: Array<[string | undefined, string]> = [
    [hostRoots.workspaceDir, '<workspace>'],
    [hostRoots.dataDir, '<data>'],
    [hostRoots.homeDir, '<home>'],
  ];
  const groups: Array<{ readonly variants: readonly string[]; readonly placeholder: string }> = [];
  for (const [root, placeholder] of rootReplacements) {
    if (!root || root.length < 3) continue;
    const variants = [
      ...new Set([root.replaceAll('\\', '\\\\'), root, root.replaceAll('\\', '/')]),
    ].sort((a, b) => b.length - a.length);
    groups.push({ variants, placeholder });
  }
  return groups;
}

function maxHostRootVariantLength(hostRoots: {
  readonly workspaceDir?: string;
  readonly dataDir: string;
  readonly homeDir: string;
}): number {
  let maxLen = 0;
  for (const group of collectHostRootVariants(hostRoots)) {
    for (const variant of group.variants) {
      if (variant.length > maxLen) maxLen = variant.length;
    }
  }
  return maxLen;
}

function redactPatchText(
  rawPatch: string,
  hostRoots: { readonly workspaceDir?: string; readonly dataDir: string; readonly homeDir: string },
  options?: { readonly preTruncated?: boolean },
): string {
  let text = rawPatch;
  const rootGroups = collectHostRootVariants(hostRoots);
  const caseInsensitiveRoots = process.platform === 'win32';

  // Replace known host root paths across native, forward-slash, and JSON-escaped double-backslash forms.
  for (const group of rootGroups) {
    for (const variant of group.variants) {
      const re = new RegExp(escapeRegExp(variant), caseInsensitiveRoots ? 'giu' : 'gu');
      text = text.replace(re, group.placeholder);
    }
  }

  // If input was pre-truncated at the scan window boundary, strip any partial host root prefix at the tail
  // using original-string Unicode regex match length so case-expanding chars never damage prior code units.
  if (options?.preTruncated && text.length >= 3) {
    let bestStripLen = 0;
    for (const group of rootGroups) {
      for (const variant of group.variants) {
        const chars = Array.from(variant);
        const maxChars = Math.min(chars.length - 1, text.length);
        for (let count = maxChars; count >= 3; count -= 1) {
          const prefix = chars.slice(0, count).join('');
          const re = new RegExp(`${escapeRegExp(prefix)}$`, caseInsensitiveRoots ? 'iu' : 'u');
          const match = re.exec(text);
          if (match) {
            if (match[0].length > bestStripLen) {
              bestStripLen = match[0].length;
            }
            break;
          }
        }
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
  private readonly cronTriggerInFlight = new Map<string, Promise<CliCronRun>>();
  private readonly cronTriggerCompleted = new Map<string, CompletedCronTrigger>();
  private readonly inspectedTurnDiffs = new Map<string, InspectedTurnDiffRecord>();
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

  private async resolveCronTargetToPublic(
    target: { readonly mode: 'new' } | { readonly mode: 'sessionId'; readonly sessionId?: string },
  ): Promise<{ readonly accessible: true; readonly target: CliCronSessionTarget } | { readonly accessible: false }> {
    if (target.mode === 'new') {
      return { accessible: true, target: { mode: 'new' } };
    }
    if (!target.sessionId) {
      return { accessible: false };
    }
    const publicHandle = await this.deps.toVisiblePublicSessionHandle(target.sessionId);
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
            ...(view.schedule.maxRuns !== undefined ? { maxRuns: view.schedule.maxRuns } : {}),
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
      ...(view.nextRunAtMs !== undefined ? { nextRunAtMs: view.nextRunAtMs } : {}),
      createdAtMs: view.createdAtMs,
      updatedAtMs: view.updatedAtMs,
      ...(view.consumedAtMs !== undefined ? { consumedAtMs: view.consumedAtMs } : {}),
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
        publicSessionId = await this.deps.toVisiblePublicSessionHandle(view.sessionId);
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
      const items: CliCronDefinition[] = [];
      for (const item of page.items) {
        const resolved = await this.resolveCronTargetToPublic(item.sessionTarget);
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
    let found;
    try {
      found = cron.getDefinition(trimmedId);
    } catch (error) {
      throw mapBridgeError(error, '读取定时任务详情失败。');
    }
    if (!found || found.deletedAtMs !== undefined) {
      throw new HttpError(404, 'CRON_NOT_FOUND', `未找到定时任务 "${trimmedId}"。`);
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
      // Reuse the already-verified canonical submitted target when the runtime echoes the same binding
      // so a transient post-create lookup glitch never fails an already-committed creation.
      const canonicalSubmittedTarget: CliCronSessionTarget =
        input.sessionTarget.mode === 'new'
          ? { mode: 'new' }
          : { mode: 'sessionId', sessionId: input.sessionTarget.sessionId.trim() };
      const targetMatchesSubmitted =
        (created.sessionTarget.mode === 'new' && canonicalSubmittedTarget.mode === 'new') ||
        (created.sessionTarget.mode === 'sessionId' &&
          sessionTarget.mode === 'sessionId' &&
          created.sessionTarget.sessionId === sessionTarget.sessionId);
      if (targetMatchesSubmitted) {
        return this.mapCronDefinitionViewWithTarget(created, canonicalSubmittedTarget);
      }
      const resolved = await this.resolveCronTargetToPublic(created.sessionTarget);
      if (!resolved.accessible) {
        throw new HttpError(403, 'SESSION_NOT_ALLOWED', '定时任务目标会话不可访问。');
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
      throw new HttpError(404, 'CRON_NOT_FOUND', `未找到定时任务 "${trimmedId}"。`);
    }

    const existingTargetCheck = await this.resolveCronTargetToPublic(existing.sessionTarget);
    const isSafeDisableOnly =
      patch.enabled === false &&
      patch.name === undefined &&
      patch.prompt === undefined &&
      patch.schedule === undefined &&
      patch.sessionTarget === undefined &&
      !Object.prototype.hasOwnProperty.call(patch, 'model');

    if (!existingTargetCheck.accessible && !isSafeDisableOnly && patch.sessionTarget === undefined) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '该定时任务绑定的目标会话已失效或不可访问，请先停用、删除或显式改绑有效会话。',
      );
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
      const finalTarget = await this.resolveCronTargetToPublic(updated.sessionTarget);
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
      throw new HttpError(429, 'TOO_MANY_REQUESTS', '同时执行中的手动定时任务过多，请稍后重试。');
    }

    const promise = (async () => {
      const def = cron.getDefinition(trimmedId);
      if (!def || def.deletedAtMs !== undefined) {
        throw new HttpError(404, 'CRON_NOT_FOUND', `未找到定时任务 "${trimmedId}"。`);
      }
      const targetCheck = await this.resolveCronTargetToPublic(def.sessionTarget);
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
        return await this.mapCronRunView(run, { tolerateSessionLookupFailure: true });
      } catch (error) {
        throw mapBridgeError(error, '手动触发定时任务失败。');
      }
    })();

    this.cronTriggerInFlight.set(cacheKey, promise);
    try {
      const run = await promise;
      if (this.cronTriggerInFlight.get(cacheKey) === promise) {
        this.cronTriggerInFlight.delete(cacheKey);
        this.cronTriggerCompleted.set(cacheKey, { createdAtMs: Date.now(), run });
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
    const targetCheck = await this.resolveCronTargetToPublic(existing.sessionTarget);
    if (!targetCheck.accessible) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '该定时任务绑定的目标会话已失效或不可访问。',
      );
    }
    const limit =
      query.limit !== undefined ? Math.min(100, Math.max(1, Math.trunc(query.limit))) : undefined;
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
      if (accessMode === 'write') {
        const grantAccess = this.deps.getFolderGrantAccess(trimmedFolder);
        if (grantAccess !== 'read-write') {
          throw new HttpError(
            403,
            'FOLDER_READ_ONLY',
            '当前项目文件夹仅为只读授权，修改自动化钩子需要先升级为读写授权。',
          );
        }
      }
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
    const { runtimeRef, publicRef } = this.resolveHookScope(scope, folderId, 'read');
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
    const { runtimeRef, publicRef } = this.resolveHookScope(scope, folderId, 'write');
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
      'write',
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
      'write',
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
      'write',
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
      'write',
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
      'write',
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
        const cap = Math.min(MAX_PATCH_BYTES_PER_FILE, remainingTotalBytes);
        if (cap <= 0) {
          patch = '';
          fileTruncated = rawPatch.length > 0;
        } else {
          // Bound input BEFORE running redaction so giant/minified files cannot stall Core,
          // reserving extra bytes for host-root context and handling cross-window quotes safely.
          const rootMarginBytes = maxHostRootVariantLength(hostRoots) * 4;
          const scanWindowBytes = cap * 2 + 4096 + rootMarginBytes;
          const preCapped = truncateUtf8(rawPatch, scanWindowBytes);
          const redacted = redactPatchText(preCapped.text, hostRoots, {
            preTruncated: preCapped.truncated,
          });
          const capped = truncateUtf8(redacted, cap);
          patch = capped.text;
          remainingTotalBytes = Math.max(0, remainingTotalBytes - Buffer.byteLength(capped.text, 'utf8'));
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
  ): void {
    this.pruneInspectedTurnDiffs();
    if (!turnDiff.changeSetId) return;
    const key = `${runtimeSessionId}\0${turnDiff.changeSetId}`;
    // Do not register previews whose files were all filtered out as external/out-of-workspace.
    if (!options.allowEmptyFiles && turnDiff.files.length === 0 && turnDiff.truncated) {
      this.inspectedTurnDiffs.delete(key);
      return;
    }
    if (!turnDiff.canUndo && !turnDiff.canReapply) {
      this.inspectedTurnDiffs.delete(key);
      return;
    }
    this.inspectedTurnDiffs.set(key, {
      canUndo: turnDiff.canUndo,
      canReapply: turnDiff.canReapply,
      expiresAtMs: Date.now() + INSPECTED_TURN_DIFF_TTL_MS,
    });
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
    const readers = this.activeTurnDiffReads.get(runtimeSessionId);
    if (!readers || readers.size === 0) return;
    for (const readerSet of readers) {
      for (const id of changeSetIds) {
        if (id) readerSet.add(id);
      }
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

    const readOnce = async (): Promise<{ readonly mapped: CliTurnDiff; readonly mutatedMidFlight: boolean }> => {
      const mutatedIds = new Set<string>();
      let readers = this.activeTurnDiffReads.get(resolved.sessionId);
      if (!readers) {
        readers = new Set();
        this.activeTurnDiffReads.set(resolved.sessionId, readers);
      }
      readers.add(mutatedIds);
      try {
        const resp = await diff.getTurnDiff({} as never, req as never);
        const mapped = this.mapTurnDiffView(resp, resolved.workspaceDir);
        const mutatedMidFlight = Boolean(mapped.changeSetId && mutatedIds.has(mapped.changeSetId));
        // Perform eligibility registration synchronously before releasing the reader guard in `finally`
        // so no queued mutation microtask can interleave and get overwritten by a stale preview.
        if (!mutatedMidFlight) {
          this.recordInspectedTurnDiff(resolved.sessionId, mapped);
        }
        return { mapped, mutatedMidFlight };
      } finally {
        readers.delete(mutatedIds);
        if (readers.size === 0) {
          this.activeTurnDiffReads.delete(resolved.sessionId);
        }
      }
    };

    try {
      let attempt = await readOnce();
      if (attempt.mutatedMidFlight) {
        // Re-fetch once if this exact changeSet mutated mid-flight so the caller gets fresh state.
        attempt = await readOnce();
      }
      if (!attempt.mutatedMidFlight) {
        return attempt.mapped;
      }
      // Still racing on the same changeSet: never return actionable buttons for an unregistered preview.
      return {
        ...attempt.mapped,
        canUndo: false,
        canReapply: false,
      };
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
      this.notifyTurnDiffMutated(resolved.sessionId, [safeChangeSetId, nextTurnDiff?.changeSetId]);
      if (nextTurnDiff && nextTurnDiff.changeSetId) {
        this.recordInspectedTurnDiff(resolved.sessionId, nextTurnDiff, { allowEmptyFiles: true });
      }
      return {
        success: true,
        ...(nextTurnDiff ? { turnDiff: nextTurnDiff } : {}),
      };
    } catch (error) {
      const mappedErr = this.mapTurnDiffMutationError(error);
      if (!mappedErr.success && (mappedErr.code === 'not-found' || mappedErr.code === 'conflict')) {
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
      this.notifyTurnDiffMutated(resolved.sessionId, [safeChangeSetId, nextTurnDiff.changeSetId]);
      if (nextTurnDiff.changeSetId) {
        this.recordInspectedTurnDiff(resolved.sessionId, nextTurnDiff, { allowEmptyFiles: true });
      }
      return {
        success: true,
        turnDiff: nextTurnDiff,
      };
    } catch (error) {
      const mappedErr = this.mapTurnDiffMutationError(error);
      if (!mappedErr.success && (mappedErr.code === 'not-found' || mappedErr.code === 'conflict')) {
        this.notifyTurnDiffMutated(resolved.sessionId, [safeChangeSetId]);
        this.inspectedTurnDiffs.delete(key);
      }
      return mappedErr;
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
