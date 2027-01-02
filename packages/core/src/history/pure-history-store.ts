import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  truncateSync,
} from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import type {
  ArtifactRef,
  ChatMessage,
  Conversation,
  HistoryEntry,
  HistoryEntryContext,
  HistoryEntryKind,
  HistoryLocationRef,
  HistorySearchOptions,
  HistorySearchPage,
  HistoryTerminationReason,
} from '@tiny-bunny/shared-contract';
import { writeTextAtomic } from '../fs/atomic-write.js';

/**
 * Storage retention boundaries across Tiny Bunny Core (aligned with #20, #39, #42, #43):
 * 1. Upstream native runtime (`v2/sqlite`, `v2/sessions`): authoritative execution transcript
 *    retaining complete tool call/result pairs and checkpoints. Tiny Bunny never physically
 *    deletes upstream rows, rewrites upstream SQLite tables, or breaks tool pairing.
 * 2. Event replay cache (`events.jsonl` via `CoreEventLog`): bounded sliding SSE transport
 *    window (`maxRetainedEvents`, compacted at 2x watermark); evicted cursors return 410.
 * 3. Pure History (`history/pure-history.jsonl` via `PureHistoryStore`): durable, allowlist-only
 *    user-visible archive containing user words, final assistant replies, follow-up reports,
 *    short termination conclusions, artifact refs, and session/project/turn locators. Thinking
 *    blocks, raw tool inputs/outputs, MCP payloads, streaming deltas, heartbeats, and unexecuted
 *    drafts are strictly excluded from disk and the in-memory search index.
 */

export type PureHistorySearchOptions = HistorySearchOptions & {
  /** Restrict matches to user and reply text, excluding reports and metadata. */
  readonly chatOnly?: boolean;
};

export interface PureHistoryStoreOptions {
  readonly dataDir: string;
}

export interface PureHistoryExtractMetadata {
  readonly sessionId?: string;
  readonly projectId?: string;
  /** Per-message turnId mapping keyed by ChatMessage.id (never broadcast one turnId across distinct turns). */
  readonly turnIdsByMessageId?: Readonly<Record<string, string>>;
  /** Per-message taskId mapping keyed by ChatMessage.id. */
  readonly taskIdsByMessageId?: Readonly<Record<string, string>>;
  /** Per-message entryKind override keyed by ChatMessage.id (e.g. `'report'`). */
  readonly entryKindsByMessageId?: Readonly<Record<string, HistoryEntryKind>>;
}

export interface CreateTerminationHistoryEntryInput {
  readonly source: Conversation;
  readonly segmentId: string;
  readonly anchorId: string;
  readonly at: string;
  readonly terminationReason: HistoryTerminationReason;
  readonly summary: string;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly turnId?: string;
  readonly taskId?: string;
}

interface DecodedHistoryCursor {
  readonly at: string;
  readonly id: string;
  readonly seq: number;
}

// Split search queries on whitespace and common CJK/ASCII separator punctuation while preserving
// repo slugs (`owner/repo`), hyphens (`tiny-bunny`), file names (`context.md`), and PR numbers (`#42`).
const QUERY_SEPARATOR_RE =
  /[\s,，。、；;：:！？!?（）()【】[\]「」『』《》〈〉"'“”‘’]+/u;
const STRICT_BASE64URL_RE = /^[A-Za-z0-9_-]+$/u;
const STRICT_ISO_TIMESTAMP_PARTS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/u;
const MAX_LOCATE_CONTEXT_RADIUS = 20;

// Serialize all disk mutations targeting the same canonical pure-history.jsonl across instances in-process,
// and keep sibling in-process PureHistoryStore instances synchronized on append/delete.
const PURE_HISTORY_FILE_QUEUES = new Map<string, Promise<void>>();
const PURE_HISTORY_FILE_INSTANCES = new Map<
  string,
  Set<WeakRef<PureHistoryStore>>
>();
const PURE_HISTORY_FILE_SEQ = new Map<string, number>();
const PURE_HISTORY_TAIL_NEEDS_REPAIR = new Set<string>();
const UNSCOPED_PROJECT_FILTER = '__default__';

function registerPureHistoryInstance(
  canonicalFilePath: string,
  instance: PureHistoryStore,
): void {
  let set = PURE_HISTORY_FILE_INSTANCES.get(canonicalFilePath);
  if (!set) {
    set = new Set();
    PURE_HISTORY_FILE_INSTANCES.set(canonicalFilePath, set);
  }
  set.add(new WeakRef(instance));
}

function livePureHistoryInstances(
  canonicalFilePath: string,
): PureHistoryStore[] {
  const set = PURE_HISTORY_FILE_INSTANCES.get(canonicalFilePath);
  if (!set) return [];
  const alive: PureHistoryStore[] = [];
  for (const ref of set) {
    const inst = ref.deref();
    if (inst) {
      alive.push(inst);
    } else {
      set.delete(ref);
    }
  }
  if (set.size === 0) {
    PURE_HISTORY_FILE_INSTANCES.delete(canonicalFilePath);
  }
  return alive;
}

function allocateFileSeq(canonicalFilePath: string, floor: number): number {
  const current = Math.max(
    PURE_HISTORY_FILE_SEQ.get(canonicalFilePath) ?? 0,
    floor,
  );
  PURE_HISTORY_FILE_SEQ.set(canonicalFilePath, current + 1);
  return current;
}

function bumpFileSeqFloor(canonicalFilePath: string, floor: number): void {
  const current = PURE_HISTORY_FILE_SEQ.get(canonicalFilePath) ?? 0;
  if (floor > current) {
    PURE_HISTORY_FILE_SEQ.set(canonicalFilePath, floor);
  }
}

function enqueuePureHistoryFileWrite<T>(
  canonicalFilePath: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous =
    PURE_HISTORY_FILE_QUEUES.get(canonicalFilePath) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  PURE_HISTORY_FILE_QUEUES.set(canonicalFilePath, settled);
  void settled.finally(() => {
    if (PURE_HISTORY_FILE_QUEUES.get(canonicalFilePath) === settled) {
      PURE_HISTORY_FILE_QUEUES.delete(canonicalFilePath);
    }
  });
  return next;
}

function normalizeOptionalId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeArtifacts(
  artifacts: readonly ArtifactRef[] | undefined,
): readonly ArtifactRef[] {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return [];
  const normalized: ArtifactRef[] = [];
  for (const item of artifacts) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const title =
      typeof item.title === 'string'
        ? sanitizePureHistoryText(item.title, { mode: 'strict' })
        : '';
    if (!id || !title || /[<>\r\n]/u.test(id)) continue;
    normalized.push({ id, title });
  }
  return normalized;
}

function normalizeConversation(source: unknown): Conversation | undefined {
  if (!source || typeof source !== 'object' || Array.isArray(source))
    return undefined;
  const candidate = source as Record<string, unknown>;
  if (candidate.kind === 'bunny') {
    return { kind: 'bunny' };
  }
  if (
    candidate.kind === 'miniapp' &&
    typeof candidate.appId === 'string' &&
    candidate.appId.trim()
  ) {
    return { kind: 'miniapp', appId: candidate.appId.trim() };
  }
  return undefined;
}

/**
 * Normalizes a search query into lowercase NFKC tokens supporting Chinese short words,
 * CJK/ASCII punctuation separators, mixed repo paths (`owner/repo`), and PR numbers (`#42`).
 * Non-empty punctuation-only queries fall back to exact normalized substring matching so
 * searching for punctuation (e.g. `？`) never degrades into an unfiltered match-all query.
 */
export function tokenizeHistoryQuery(query: string): readonly string[] {
  const normalized = query.normalize('NFKC').trim().toLowerCase();
  if (!normalized) return [];
  const tokens = normalized.split(QUERY_SEPARATOR_RE).filter(Boolean);
  return tokens.length > 0 ? tokens : [normalized];
}

interface TimestampSortKey {
  readonly raw: string;
  readonly valid: boolean;
  readonly ms: number;
  readonly subMsNanos: number;
}

/**
 * Parses a strict calendar-valid ISO 8601 timestamp with timezone offset (`Z` or `±HH:MM`)
 * preserving full sub-millisecond nanosecond precision (rejecting rolled dates like `2026-02-30`).
 */
function parseStrictIsoTimestampKey(raw: string): TimestampSortKey | undefined {
  const match = STRICT_ISO_TIMESTAMP_PARTS_RE.exec(raw);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? '';
  const tz = match[8];
  if (!tz) return undefined;
  const tzSign = match[9];
  const tzHour = match[10] ? Number(match[10]) : 0;
  const tzMinute = match[11] ? Number(match[11]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    return undefined;
  }

  const checkDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return undefined;
  }

  const fracPadded = fracRaw.padEnd(9, '0');
  const millis = Number(fracPadded.slice(0, 3));
  const subMsNanos = Number(fracPadded.slice(3, 9));
  let offsetMs = 0;
  if (tz !== 'Z') {
    const absOffsetMs = (tzHour * 60 + tzMinute) * 60_000;
    offsetMs = tzSign === '+' ? absOffsetMs : -absOffsetMs;
  }
  const ms =
    Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMs;
  if (!Number.isFinite(ms)) return undefined;
  return { raw, valid: true, ms, subMsNanos };
}

function parseTimestampKey(raw: string): TimestampSortKey {
  const strict = parseStrictIsoTimestampKey(raw);
  if (strict) return strict;
  const fallbackMs = Date.parse(raw);
  if (Number.isFinite(fallbackMs)) {
    return { raw, valid: true, ms: fallbackMs, subMsNanos: 0 };
  }
  return { raw, valid: false, ms: Number.NaN, subMsNanos: 0 };
}

export function isValidStrictHistoryTimestamp(value: string): boolean {
  return parseStrictIsoTimestampKey(value) !== undefined;
}

function isValidIsoTimestamp(value: string): boolean {
  return isValidStrictHistoryTimestamp(value);
}

function encodeHistoryCursor(cursor: DecodedHistoryCursor): string {
  return Buffer.from(
    JSON.stringify({ at: cursor.at, id: cursor.id, seq: cursor.seq }),
    'utf8',
  ).toString('base64url');
}

export class InvalidHistoryCursorError extends Error {
  constructor(message = 'Invalid history search cursor.') {
    super(message);
    this.name = 'InvalidHistoryCursorError';
  }
}

function decodeHistoryCursor(raw: string): DecodedHistoryCursor {
  if (!STRICT_BASE64URL_RE.test(raw)) {
    throw new InvalidHistoryCursorError();
  }
  try {
    const decodedBuf = Buffer.from(raw, 'base64url');
    if (decodedBuf.toString('base64url') !== raw) {
      throw new InvalidHistoryCursorError();
    }
    const parsed = JSON.parse(decodedBuf.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new InvalidHistoryCursorError();
    }
    const obj = parsed as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (
      keys.length === 3 &&
      typeof obj.at === 'string' &&
      obj.at.length > 0 &&
      obj.at === obj.at.trim() &&
      typeof obj.id === 'string' &&
      obj.id.length > 0 &&
      obj.id === obj.id.trim() &&
      typeof obj.seq === 'number' &&
      Number.isSafeInteger(obj.seq) &&
      obj.seq >= 0
    ) {
      return { at: obj.at, id: obj.id, seq: obj.seq };
    }
  } catch {
    // Fall through to throw below.
  }
  throw new InvalidHistoryCursorError();
}

const VALID_HISTORY_ENTRY_KINDS = new Set<HistoryEntryKind>([
  'user',
  'reply',
  'report',
  'termination',
]);
const VALID_TERMINATION_REASONS = new Set<HistoryTerminationReason>([
  'failed',
  'aborted',
  'interrupted',
  'no-reply',
]);
const INTERNAL_CONTROL_HISTORY_TAGS = new Set<string>([
  'task-report',
  'background-task-report',
  'wake',
  'mcode-state',
  'system-reminder',
  'task_notification',
]);
const MODEL_WRAPPER_HISTORY_TAGS = new Set<string>([
  'think',
  'thinking',
  'tool_call',
  'tool_result',
  'function_calls',
  'minimax:tool_call',
]);
const ALL_FORBIDDEN_PURE_HISTORY_TAGS = new Set<string>([
  ...INTERNAL_CONTROL_HISTORY_TAGS,
  ...MODEL_WRAPPER_HISTORY_TAGS,
]);

function normalizeEntryKind(value: unknown): HistoryEntryKind | undefined {
  if (typeof value !== 'string') return undefined;
  return VALID_HISTORY_ENTRY_KINDS.has(value as HistoryEntryKind)
    ? (value as HistoryEntryKind)
    : undefined;
}

function normalizeTerminationReason(
  value: unknown,
): HistoryTerminationReason | undefined {
  if (typeof value !== 'string') return undefined;
  return VALID_TERMINATION_REASONS.has(value as HistoryTerminationReason)
    ? (value as HistoryTerminationReason)
    : undefined;
}

/**
 * Strict 1:1 ASCII-only lowercasing (never expands multi-unit Unicode like U+0130 `İ`),
 * guaranteeing every character index matches the original UTF-16 string verbatim.
 */
function asciiLower(input: string): string {
  return input.replace(/[A-Z]/gu, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 32),
  );
}

function isTagNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 45 || // -
    code === 95 || // _
    code === 58 // :
  );
}

function isTagBoundaryChar(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === '>' ||
    ch === '/' ||
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r'
  );
}

function findQuoteAwareTagEnd(
  text: string,
  startIdx: number,
): { readonly end: number; readonly selfClosing: boolean } | undefined {
  let quote: '"' | "'" | null = null;
  let afterDelimiter = true;
  let selfClosingCandidate = false;
  for (let j = startIdx; j < text.length; j += 1) {
    const ch = text.charAt(j);
    if (quote) {
      if (ch === quote) {
        quote = null;
        afterDelimiter = true;
        selfClosingCandidate = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      afterDelimiter = false;
      selfClosingCandidate = false;
      continue;
    }
    if (ch === '>') {
      return { end: j, selfClosing: selfClosingCandidate };
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      afterDelimiter = true;
      continue;
    }
    if (ch === '/') {
      selfClosingCandidate = afterDelimiter;
      afterDelimiter = false;
      continue;
    }
    afterDelimiter = false;
    selfClosingCandidate = false;
  }
  return undefined;
}

function findClosingTagEnd(text: string, startIdx: number): number {
  for (let j = startIdx; j < text.length; j += 1) {
    const ch = text.charAt(j);
    if (ch === '>') return j;
    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      return -1;
    }
  }
  return -1;
}

/**
 * Single-pass O(N) unified lexical scanner across a forbidden tag set:
 * - Tracks open counts across ALL forbidden tags simultaneously so crossed tags like
 *   `<think><tool_call>secret</think>still</tool_call>` stay conservatively suppressed until
 *   every open forbidden region closes.
 * - Uses quote-aware attribute scanning so quoted `/>` or `>` values never prematurely close
 *   an opening tag.
 * - Removes stray closing tags and unclosed trailing opening blocks without quadratic rescanning.
 * - In `preserveMarkdownCode` mode (used for user prose), skips fenced code blocks and inline
 *   code spans so users quoting literal XML tags in examples retain their original words intact.
 */
function stripForbiddenTagsLinear(
  raw: string,
  forbiddenTags: ReadonlySet<string>,
  preserveMarkdownCode: boolean,
): string {
  const lower = asciiLower(raw);
  const openCounts = new Map<string, number>();
  let totalOpen = 0;
  const parts: string[] = [];
  let emitStart = 0;
  let i = 0;
  // Monotonically cached next delimiter positions so skipping literal `<think>` in user mode
  // NEVER rescans to EOF when backticks/tildes are absent (strict O(N) worst-case time).
  let cachedNextLt = raw.indexOf('<');
  let cachedNextTick = preserveMarkdownCode ? raw.indexOf('`') : -1;
  let cachedNextTilde = preserveMarkdownCode ? raw.indexOf('~') : -1;

  const advanceCached = (pos: number): number => {
    if (cachedNextLt >= 0 && cachedNextLt <= pos) {
      cachedNextLt = raw.indexOf('<', pos + 1);
    }
    if (!preserveMarkdownCode || totalOpen > 0) {
      return cachedNextLt >= 0 ? cachedNextLt : raw.length;
    }
    if (cachedNextTick >= 0 && cachedNextTick <= pos) {
      cachedNextTick = raw.indexOf('`', pos + 1);
    }
    if (cachedNextTilde >= 0 && cachedNextTilde <= pos) {
      cachedNextTilde = raw.indexOf('~', pos + 1);
    }
    let next = raw.length;
    if (cachedNextLt >= 0 && cachedNextLt < next) next = cachedNextLt;
    if (cachedNextTick >= 0 && cachedNextTick < next) next = cachedNextTick;
    if (cachedNextTilde >= 0 && cachedNextTilde < next) next = cachedNextTilde;
    return next;
  };

  // Lazy O(N) backtick run index by run length so messages containing many distinct
  // backtick lengths never scan quadratically when matching inline code spans.
  let backtickNextByPos: Map<number, number> | undefined;
  const ensureBacktickIndex = (): Map<number, number> => {
    if (backtickNextByPos) return backtickNextByPos;
    backtickNextByPos = new Map<number, number>();
    const openRunStartByLen = new Map<number, number>();
    let p = 0;
    while (p < raw.length) {
      if (raw[p] !== '`') {
        const nxt = raw.indexOf('`', p + 1);
        if (nxt < 0) break;
        p = nxt;
      }
      const start = p;
      while (p < raw.length && raw[p] === '`') p += 1;
      const len = p - start;
      const prevStart = openRunStartByLen.get(len);
      if (prevStart !== undefined) {
        backtickNextByPos.set(prevStart, p);
      }
      openRunStartByLen.set(len, start);
    }
    return backtickNextByPos;
  };
  const isStartOfCommonMarkFence = (pos: number): boolean => {
    let spaces = 0;
    let p = pos - 1;
    while (p >= 0 && raw[p] === ' ' && spaces < 3) {
      spaces += 1;
      p -= 1;
    }
    return p < 0 || raw[p] === '\n';
  };

  while (i < raw.length) {
    const ch = raw.charAt(i);

    // When preserving user Markdown code examples (only outside an already-open forbidden block),
    // skip fenced blocks (``` / ~~~ with 0–3 leading spaces) and matching inline backtick spans verbatim.
    if (preserveMarkdownCode && totalOpen === 0) {
      if ((ch === '`' || ch === '~') && isStartOfCommonMarkFence(i)) {
        let fenceLen = 0;
        while (i + fenceLen < raw.length && raw[i + fenceLen] === ch) {
          fenceLen += 1;
        }
        if (fenceLen >= 3) {
          const fenceChar = ch;
          const firstNl = raw.indexOf('\n', i + fenceLen);
          if (firstNl < 0) {
            i = raw.length;
            continue;
          }
          let scan = firstNl + 1;
          while (scan < raw.length) {
            let linePos = scan;
            let leadingSpaces = 0;
            while (
              linePos < raw.length &&
              raw[linePos] === ' ' &&
              leadingSpaces < 3
            ) {
              linePos += 1;
              leadingSpaces += 1;
            }
            let closeLen = 0;
            while (
              linePos + closeLen < raw.length &&
              raw[linePos + closeLen] === fenceChar
            ) {
              closeLen += 1;
            }
            const lineNl = raw.indexOf('\n', scan);
            const lineEnd = lineNl >= 0 ? lineNl : raw.length;
            if (
              closeLen >= fenceLen &&
              raw.slice(linePos + closeLen, lineEnd).trim().length === 0
            ) {
              scan = lineNl >= 0 ? lineNl + 1 : raw.length;
              break;
            }
            scan = lineNl >= 0 ? lineNl + 1 : raw.length;
          }
          i = scan;
          continue;
        }
      }
      if (ch === '`') {
        let tickLen = 0;
        while (i + tickLen < raw.length && raw[i + tickLen] === '`') {
          tickLen += 1;
        }
        const closedAt = ensureBacktickIndex().get(i);
        if (closedAt !== undefined && closedAt > i + tickLen) {
          i = closedAt;
          continue;
        }
        i += tickLen;
        continue;
      }
    }

    if (ch !== '<') {
      i = advanceCached(i);
      continue;
    }

    const isClose = raw[i + 1] === '/';
    const nameStart = i + (isClose ? 2 : 1);
    let nameEnd = nameStart;
    while (nameEnd < lower.length && isTagNameChar(lower.charAt(nameEnd))) {
      nameEnd += 1;
    }
    const tagName = lower.slice(nameStart, nameEnd);
    if (
      !tagName ||
      !forbiddenTags.has(tagName) ||
      !isTagBoundaryChar(raw[nameEnd])
    ) {
      i = advanceCached(i);
      continue;
    }

    if (isClose) {
      const closeEnd = findClosingTagEnd(raw, nameEnd);
      if (closeEnd < 0) {
        i = advanceCached(i);
        continue;
      }
      if (totalOpen === 0) {
        if (i > emitStart) parts.push(raw.slice(emitStart, i));
        i = closeEnd + 1;
        emitStart = i;
      } else {
        const cur = openCounts.get(tagName) ?? 0;
        if (cur > 0) {
          if (cur === 1) {
            openCounts.delete(tagName);
          } else {
            openCounts.set(tagName, cur - 1);
          }
          totalOpen -= 1;
        }
        i = closeEnd + 1;
        if (totalOpen === 0) {
          emitStart = i;
        }
      }
      continue;
    }

    const openParsed = findQuoteAwareTagEnd(raw, nameEnd);
    if (!openParsed) {
      // Unclosed forbidden opening tag: drop remainder conservatively.
      if (totalOpen === 0 && i > emitStart) {
        parts.push(raw.slice(emitStart, i));
      }
      totalOpen += 1;
      i = raw.length;
      break;
    }

    if (totalOpen === 0 && i > emitStart) {
      parts.push(raw.slice(emitStart, i));
    }
    if (openParsed.selfClosing) {
      i = openParsed.end + 1;
      if (totalOpen === 0) {
        emitStart = i;
      }
    } else {
      openCounts.set(tagName, (openCounts.get(tagName) ?? 0) + 1);
      totalOpen += 1;
      i = openParsed.end + 1;
    }
  }

  if (totalOpen === 0 && emitStart < raw.length) {
    parts.push(raw.slice(emitStart));
  }

  return parts
    .join('')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/**
 * Strips forbidden reasoning (`<think>`, `<thinking>`), internal runtime control XML
 * (`<task-report>`, `<wake>`, `<mcode-state>`, `<system-reminder>`, `<task_notification>`,
 * `<background-task-report>`), and raw tool wrappers from candidate Pure History text.
 * - `mode: 'strict'` (default, for assistant replies/reports/terminations/artifact titles):
 *   strips all reasoning, tool, and internal control XML tags in a single O(N) unified pass.
 * - `mode: 'user'` (for human user prompts): strips internal runtime control XML outside
 *   Markdown code blocks/spans while preserving literal tag syntax discussed by the user.
 */
export function sanitizePureHistoryText(
  raw: string,
  options?: { readonly mode?: 'strict' | 'user' },
): string {
  if (!raw) return '';
  const tags =
    options?.mode === 'user'
      ? INTERNAL_CONTROL_HISTORY_TAGS
      : ALL_FORBIDDEN_PURE_HISTORY_TAGS;
  const preserveCode = options?.mode === 'user';
  // Run to a bounded fixed point so splicing removed fragments (e.g. `<thi<think/>nk>`)
  // is strictly idempotent across initial append and subsequent disk reload.
  let current = stripForbiddenTagsLinear(raw, tags, preserveCode);
  for (let pass = 0; pass < 4 && current.includes('<'); pass += 1) {
    const next = stripForbiddenTagsLinear(current, tags, preserveCode);
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Strictly projects an unknown record through the Pure History allowlist.
 * Drops tool calls, MCP payloads, intermediate reasoning, streaming chunks, and unknown fields.
 */
export function sanitizeHistoryEntry(raw: unknown): HistoryEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  const at = typeof rec.at === 'string' ? rec.at.trim() : '';
  const segmentId =
    typeof rec.segmentId === 'string' ? rec.segmentId.trim() : '';
  const source = normalizeConversation(rec.source);
  const sanitizeMode = rec.role === 'user' ? 'user' : 'strict';
  const text =
    typeof rec.text === 'string'
      ? sanitizePureHistoryText(rec.text, { mode: sanitizeMode })
      : '';
  if (!id || !at || !segmentId || !source || !text) return undefined;

  const artifacts = normalizeArtifacts(
    rec.artifacts as readonly ArtifactRef[] | undefined,
  );
  const sessionId = normalizeOptionalId(rec.sessionId);
  const projectId = normalizeOptionalId(rec.projectId);
  const turnId = normalizeOptionalId(rec.turnId);
  const taskId = normalizeOptionalId(rec.taskId);
  const entryKind = normalizeEntryKind(rec.entryKind);
  const terminationReason = normalizeTerminationReason(rec.terminationReason);
  const optionalLocators = {
    ...(sessionId ? { sessionId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(taskId ? { taskId } : {}),
  };

  if (rec.role === 'user') {
    return {
      id,
      at,
      source,
      segmentId,
      role: 'user',
      text,
      artifacts,
      ...optionalLocators,
      ...(entryKind === 'user' ? { entryKind } : {}),
    };
  }
  if (rec.role === 'assistant' && rec.phase === 'final') {
    const resolvedEntryKind =
      entryKind && entryKind !== 'user'
        ? entryKind
        : terminationReason
          ? 'termination'
          : undefined;
    return {
      id,
      at,
      source,
      segmentId,
      role: 'assistant',
      phase: 'final',
      text,
      artifacts,
      ...optionalLocators,
      ...(resolvedEntryKind ? { entryKind: resolvedEntryKind } : {}),
      ...(terminationReason ? { terminationReason } : {}),
    };
  }
  return undefined;
}

/**
 * Builds a deterministic, allowlisted Pure History termination entry for a turn that ended
 * without producing a normal final assistant reply (failed, aborted, interrupted, or no-reply).
 */
export function createTerminationHistoryEntry(
  input: CreateTerminationHistoryEntryInput,
): HistoryEntry | undefined {
  const normalizedSource: Conversation =
    input.source.kind === 'bunny'
      ? { kind: 'bunny' }
      : { kind: 'miniapp', appId: input.source.appId };
  const anchorId = normalizeOptionalId(input.anchorId);
  const segmentId = normalizeOptionalId(input.segmentId);
  if (!anchorId || !segmentId) return undefined;
  return sanitizeHistoryEntry({
    id: `hist-${segmentId}-${anchorId}-term`,
    at: input.at,
    source: normalizedSource,
    segmentId,
    role: 'assistant',
    phase: 'final',
    text: input.summary,
    artifacts: [],
    entryKind: 'termination',
    terminationReason: input.terminationReason,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
  });
}

/**
 * Extracts Pure History entries from a conversation segment being archived.
 * Allowlist: user original words + assistant final replies + timestamps + source + segmentId
 * (+ optional sessionId/projectId/turnId/taskId locators) + artifact pointers.
 * Everything else (streaming deltas, progress, permission/question cards, notices, turn-over markers,
 * reasoning blocks, and tool noise) is dropped.
 */
export function extractPureHistoryEntries(
  source: Conversation,
  segmentId: string,
  messages: readonly ChatMessage[],
  metadata?: PureHistoryExtractMetadata,
): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  const normalizedSource: Conversation =
    source.kind === 'bunny'
      ? { kind: 'bunny' }
      : { kind: 'miniapp', appId: source.appId };
  const sessionId = normalizeOptionalId(metadata?.sessionId);
  const projectId = normalizeOptionalId(metadata?.projectId);
  const turnIdsByMessageId = metadata?.turnIdsByMessageId;
  const taskIdsByMessageId = metadata?.taskIdsByMessageId;
  const entryKindsByMessageId = metadata?.entryKindsByMessageId;
  const sharedLocators = {
    ...(sessionId ? { sessionId } : {}),
    ...(projectId ? { projectId } : {}),
  };

  for (const message of messages) {
    const perMessageTurnId = normalizeOptionalId(
      turnIdsByMessageId?.[message.id],
    );
    const perMessageTaskId = normalizeOptionalId(
      taskIdsByMessageId?.[message.id],
    );
    const perMessageKind = normalizeEntryKind(
      entryKindsByMessageId?.[message.id],
    );
    const optionalLocators = {
      ...sharedLocators,
      ...(perMessageTurnId ? { turnId: perMessageTurnId } : {}),
      ...(perMessageTaskId ? { taskId: perMessageTaskId } : {}),
    };
    if (message.kind === 'user') {
      const text = sanitizePureHistoryText(message.text, { mode: 'user' });
      if (!text) continue;
      entries.push({
        id: `hist-${segmentId}-${message.id}`,
        at: message.at,
        source: normalizedSource,
        segmentId,
        role: 'user',
        entryKind: 'user',
        text,
        artifacts: [],
        ...optionalLocators,
      });
    } else if (message.kind === 'assistant' && message.phase === 'final') {
      const text = sanitizePureHistoryText(message.text, { mode: 'strict' });
      if (!text) continue;
      const resolvedKind: HistoryEntryKind =
        perMessageKind && perMessageKind !== 'user' ? perMessageKind : 'reply';
      entries.push({
        id: `hist-${segmentId}-${message.id}`,
        at: message.at,
        source: normalizedSource,
        segmentId,
        role: 'assistant',
        phase: 'final',
        entryKind: resolvedKind,
        text,
        artifacts: normalizeArtifacts(message.artifacts),
        ...optionalLocators,
      });
    } else if (
      message.kind === 'notice' &&
      (perMessageKind === 'report' || message.reportKind === 'swarm')
    ) {
      const text = sanitizePureHistoryText(message.text, { mode: 'strict' });
      if (!text) continue;
      entries.push({
        id: `hist-${segmentId}-${message.id}`,
        at: message.at,
        source: normalizedSource,
        segmentId,
        role: 'assistant',
        phase: 'final',
        entryKind: 'report',
        text,
        artifacts: [],
        ...optionalLocators,
      });
    }
  }

  return entries;
}

function sameConversation(left: Conversation, right: Conversation): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'miniapp' && right.kind === 'miniapp') {
    return left.appId === right.appId;
  }
  return true;
}

function buildSearchHaystack(entry: HistoryEntry): string {
  const parts: string[] = [
    entry.text,
    entry.segmentId,
    entry.source.kind === 'bunny' ? 'bunny' : `miniapp ${entry.source.appId}`,
  ];
  for (const artifact of entry.artifacts) {
    parts.push(artifact.title);
    parts.push(artifact.id);
  }
  return parts.join('\n').normalize('NFKC').toLowerCase();
}

function cloneHistoryEntry(entry: HistoryEntry): HistoryEntry {
  const base = {
    id: entry.id,
    at: entry.at,
    source:
      entry.source.kind === 'bunny'
        ? ({ kind: 'bunny' } as const)
        : ({ kind: 'miniapp', appId: entry.source.appId } as const),
    segmentId: entry.segmentId,
    artifacts: entry.artifacts.map((item) => ({
      id: item.id,
      title: item.title,
    })),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    ...(entry.turnId ? { turnId: entry.turnId } : {}),
    ...(entry.taskId ? { taskId: entry.taskId } : {}),
    ...(entry.entryKind ? { entryKind: entry.entryKind } : {}),
    ...(entry.terminationReason
      ? { terminationReason: entry.terminationReason }
      : {}),
  };
  if (entry.role === 'user') {
    return { ...base, role: 'user', text: entry.text };
  }
  return { ...base, role: 'assistant', phase: 'final', text: entry.text };
}

function toLocationRef(entry: HistoryEntry): HistoryLocationRef {
  return {
    entryId: entry.id,
    source:
      entry.source.kind === 'bunny'
        ? { kind: 'bunny' }
        : { kind: 'miniapp', appId: entry.source.appId },
    segmentId: entry.segmentId,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    ...(entry.turnId ? { turnId: entry.turnId } : {}),
    ...(entry.taskId ? { taskId: entry.taskId } : {}),
    at: entry.at,
  };
}

interface IndexedHistoryRecord {
  readonly entry: HistoryEntry;
  readonly haystack: string;
  readonly tsKey: TimestampSortKey;
  readonly seq: number;
}

/**
 * Transitive total-order comparison for history timestamps:
 * - Valid timestamps compare chronologically with nanosecond precision and always sort newer than
 *   unparseable timestamps.
 * - Unparseable timestamps sit in a separate deterministic bucket ordered lexicographically.
 */
function compareTimestampKeys(
  a: TimestampSortKey,
  b: TimestampSortKey,
): number {
  if (a.valid && b.valid) {
    if (a.ms !== b.ms) return a.ms < b.ms ? -1 : 1;
    if (a.subMsNanos !== b.subMsNanos)
      return a.subMsNanos < b.subMsNanos ? -1 : 1;
    return 0;
  }
  if (a.valid !== b.valid) {
    return a.valid ? 1 : -1;
  }
  return a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0;
}

function compareRecordsOldestFirst(
  a: IndexedHistoryRecord,
  b: IndexedHistoryRecord,
): number {
  const cmp = compareTimestampKeys(a.tsKey, b.tsKey);
  if (cmp !== 0) {
    return cmp;
  }
  return a.seq - b.seq;
}

interface CompiledHistorySearchFilter {
  readonly chatOnly: boolean;
  readonly tokens: readonly string[];
  readonly scope: Conversation['kind'] | undefined;
  readonly source: Conversation | undefined;
  readonly appId: string | undefined;
  readonly sessionId: string | undefined;
  readonly segmentId: string | undefined;
  readonly projectId: string | undefined;
  readonly taskId: string | undefined;
  readonly role: HistoryEntry['role'] | undefined;
  readonly entryKind: HistoryEntryKind | undefined;
  readonly terminationReason: HistoryTerminationReason | undefined;
  readonly sinceKey: TimestampSortKey | undefined;
  readonly untilKey: TimestampSortKey | undefined;
  readonly hasArtifacts: boolean | undefined;
  readonly impossible: boolean;
}

function compileHistorySearchFilter(
  query: string,
  options: PureHistorySearchOptions,
): CompiledHistorySearchFilter {
  const sinceFilter = normalizeOptionalId(options.since);
  const untilFilter = normalizeOptionalId(options.until);
  let sinceKey: TimestampSortKey | undefined;
  let untilKey: TimestampSortKey | undefined;
  let impossible = false;

  if (sinceFilter) {
    sinceKey = parseTimestampKey(sinceFilter);
    if (!sinceKey.valid) {
      impossible = true;
    }
  }
  if (untilFilter) {
    untilKey = parseTimestampKey(untilFilter);
    if (!untilKey.valid) {
      impossible = true;
    }
  }
  if (
    !impossible &&
    sinceKey &&
    untilKey &&
    compareTimestampKeys(sinceKey, untilKey) > 0
  ) {
    impossible = true;
  }

  return {
    chatOnly: options.chatOnly === true,
    tokens: tokenizeHistoryQuery(query),
    scope: options.scope && options.scope !== 'all' ? options.scope : undefined,
    source: options.source,
    appId: normalizeOptionalId(options.appId),
    sessionId: normalizeOptionalId(options.sessionId),
    segmentId: normalizeOptionalId(options.segmentId),
    projectId: normalizeOptionalId(options.projectId),
    taskId: normalizeOptionalId(options.taskId),
    role: options.role,
    entryKind: options.entryKind,
    terminationReason: options.terminationReason,
    sinceKey,
    untilKey,
    hasArtifacts: options.hasArtifacts,
    impossible,
  };
}

function resolveEffectiveLimit(limit: number | undefined): number {
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0
    ? Math.min(Math.floor(limit), 500)
    : 200;
}

/**
 * Append-only, case-insensitive searchable Pure History store persisted as JSONL under `<dataDir>/history/pure-history.jsonl`.
 */
export class PureHistoryStore {
  readonly filePath: string;
  private readonly canonicalFilePath: string;
  private records: IndexedHistoryRecord[] = [];
  private seenIds = new Set<string>();
  private nextSeq = 0;

  constructor(options: PureHistoryStoreOptions) {
    const historyDir = path.join(options.dataDir, 'history');
    this.filePath = path.join(historyDir, 'pure-history.jsonl');
    const resolvedFilePath = path.resolve(this.filePath);
    this.canonicalFilePath =
      process.platform === 'win32'
        ? resolvedFilePath.toLowerCase()
        : resolvedFilePath;
    this.loadFromDisk();
    registerPureHistoryInstance(this.canonicalFilePath, this);
  }

  private applyAppendedRecords(
    appended: readonly IndexedHistoryRecord[],
  ): void {
    for (const record of appended) {
      if (this.seenIds.has(record.entry.id)) continue;
      this.seenIds.add(record.entry.id);
      this.insertRecordSorted(record);
      if (record.seq >= this.nextSeq) {
        this.nextSeq = record.seq + 1;
      }
    }
  }

  private replaceIndexSnapshot(
    nextRecords: readonly IndexedHistoryRecord[],
    nextSeenIds: ReadonlySet<string>,
    minNextSeq: number,
  ): void {
    this.records = [...nextRecords];
    this.seenIds = new Set(nextSeenIds);
    if (minNextSeq > this.nextSeq) {
      this.nextSeq = minNextSeq;
    }
  }

  private insertRecordSorted(record: IndexedHistoryRecord): void {
    const len = this.records.length;
    if (len === 0) {
      this.records.push(record);
      return;
    }
    const last = this.records[len - 1];
    if (last && compareRecordsOldestFirst(record, last) >= 0) {
      this.records.push(record);
      return;
    }
    const first = this.records[0];
    if (first && compareRecordsOldestFirst(record, first) <= 0) {
      this.records.unshift(record);
      return;
    }
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const midRecord = this.records[mid];
      if (midRecord && compareRecordsOldestFirst(midRecord, record) < 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    this.records.splice(lo, 0, record);
  }

  private readDurableRecordsFromDisk(
    repairTail: boolean,
    strictRepair = false,
  ): Array<{ readonly entry: HistoryEntry; readonly persistedSeq?: number }> {
    if (!existsSync(this.filePath)) return [];
    const rawBuf = readFileSync(this.filePath);
    if (rawBuf.length === 0) return [];

    const records: Array<{
      readonly entry: HistoryEntry;
      readonly persistedSeq?: number;
    }> = [];
    const diskSeen = new Set<string>();
    let offset = 0;
    let lastValidLineEnd = 0;
    let lastLineWasValid = false;
    let hadTrailingCorruption = false;

    while (offset < rawBuf.length) {
      const nlIdx = rawBuf.indexOf(0x0a, offset);
      const lineEnd = nlIdx >= 0 ? nlIdx + 1 : rawBuf.length;
      const lineText = rawBuf
        .subarray(offset, nlIdx >= 0 ? nlIdx : rawBuf.length)
        .toString('utf8');
      const trimmed = lineText.trim();
      const isLastLine = nlIdx < 0 || lineEnd === rawBuf.length;

      if (!trimmed) {
        if (nlIdx >= 0) {
          lastValidLineEnd = lineEnd;
        }
        offset = lineEnd;
        continue;
      }

      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const sanitized = sanitizeHistoryEntry(parsed);
        if (sanitized) {
          if (!diskSeen.has(sanitized.id)) {
            diskSeen.add(sanitized.id);
            const rawSeq =
              parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)._seq
                : undefined;
            const persistedSeq =
              typeof rawSeq === 'number' &&
              Number.isSafeInteger(rawSeq) &&
              rawSeq >= 0
                ? rawSeq
                : undefined;
            records.push({
              entry: sanitized,
              ...(persistedSeq !== undefined ? { persistedSeq } : {}),
            });
          }
          lastValidLineEnd = lineEnd;
          lastLineWasValid = true;
        } else if (isLastLine) {
          hadTrailingCorruption = true;
          lastLineWasValid = false;
        }
      } catch {
        if (isLastLine) {
          hadTrailingCorruption = true;
          lastLineWasValid = false;
        }
      }
      offset = lineEnd;
    }

    if (repairTail) {
      // Repair incomplete trailing fragment or missing trailing newline so subsequent JSONL appends stay intact.
      try {
        if (hadTrailingCorruption && lastValidLineEnd < rawBuf.length) {
          truncateSync(this.filePath, lastValidLineEnd);
        } else if (lastLineWasValid && rawBuf[rawBuf.length - 1] !== 0x0a) {
          appendFileSync(this.filePath, '\n', 'utf8');
        }
        PURE_HISTORY_TAIL_NEEDS_REPAIR.delete(this.canonicalFilePath);
      } catch (repairErr) {
        PURE_HISTORY_TAIL_NEEDS_REPAIR.add(this.canonicalFilePath);
        if (strictRepair) {
          throw repairErr;
        }
      }
    }

    return records;
  }

  private loadFromDisk(): void {
    const diskRecords = this.readDurableRecordsFromDisk(true);
    if (diskRecords.length === 0) return;

    const loaded: IndexedHistoryRecord[] = [];
    const seen = new Set<string>();
    let prevAssignedSeq = -1;
    for (const item of diskRecords) {
      const seq =
        item.persistedSeq !== undefined && item.persistedSeq > prevAssignedSeq
          ? item.persistedSeq
          : prevAssignedSeq + 1;
      prevAssignedSeq = seq;
      seen.add(item.entry.id);
      loaded.push({
        entry: item.entry,
        haystack: buildSearchHaystack(item.entry),
        tsKey: parseTimestampKey(item.entry.at),
        seq,
      });
    }
    this.nextSeq = Math.max(this.nextSeq, prevAssignedSeq + 1);
    bumpFileSeqFloor(this.canonicalFilePath, this.nextSeq);
    loaded.sort(compareRecordsOldestFirst);
    this.records = loaded;
    this.seenIds = seen;
  }

  count(): number {
    return this.records.length;
  }

  listAll(limit = 200): readonly HistoryEntry[] {
    return this.search('', { limit });
  }

  /**
   * Appends validated Pure History entries to disk first, committing to memory ONLY after disk write succeeds.
   * Rolls back any partial write tail inside the serialized per-file queue so retries never glue onto half-lines.
   */
  async appendEntries(
    candidates: readonly HistoryEntry[],
  ): Promise<readonly HistoryEntry[]> {
    return enqueuePureHistoryFileWrite(this.canonicalFilePath, async () => {
      const accepted: HistoryEntry[] = [];
      const batchSeen = new Set<string>();
      for (const candidate of candidates) {
        const sanitized = sanitizeHistoryEntry(candidate);
        if (
          !sanitized ||
          this.seenIds.has(sanitized.id) ||
          batchSeen.has(sanitized.id)
        )
          continue;
        batchSeen.add(sanitized.id);
        accepted.push(sanitized);
      }

      if (accepted.length === 0) return [];

      // If a prior partial write on any instance targeting this file could not be rolled back,
      // strictly repair the file tail before appending again so retries never glue onto a half-line.
      if (
        PURE_HISTORY_TAIL_NEEDS_REPAIR.has(this.canonicalFilePath) &&
        existsSync(this.filePath)
      ) {
        this.readDurableRecordsFromDisk(true, true);
      }

      // Allocate stable monotonic `_seq` values persisted alongside each JSONL record so
      // same-timestamp cursor pagination stays stable across delete rewrites and Core restarts.
      const staged = accepted.map((entry) => {
        const seq = allocateFileSeq(this.canonicalFilePath, this.nextSeq);
        if (seq >= this.nextSeq) {
          this.nextSeq = seq + 1;
        }
        return { entry, seq };
      });
      const payload = `${staged.map(({ entry, seq }) => JSON.stringify({ ...entry, _seq: seq })).join('\n')}\n`;

      await mkdir(path.dirname(this.filePath), { recursive: true });
      const preAppendSize = existsSync(this.filePath)
        ? statSync(this.filePath).size
        : 0;
      try {
        await appendFile(this.filePath, payload, 'utf8');
      } catch (writeErr) {
        // Safely roll back any partial tail written before the failure inside the serialized queue.
        try {
          if (existsSync(this.filePath)) {
            const currentSize = statSync(this.filePath).size;
            if (currentSize > preAppendSize) {
              truncateSync(this.filePath, preAppendSize);
            }
          }
          PURE_HISTORY_TAIL_NEEDS_REPAIR.delete(this.canonicalFilePath);
        } catch {
          PURE_HISTORY_TAIL_NEEDS_REPAIR.add(this.canonicalFilePath);
          try {
            this.readDurableRecordsFromDisk(true, true);
          } catch {
            // Keep file marked for repair so the next append across any instance must repair first.
          }
        }
        throw writeErr;
      }

      // Commit to in-memory index (and synchronize live sibling instances) ONLY after durable disk append succeeds.
      const appendedRecords: IndexedHistoryRecord[] = staged.map(
        ({ entry, seq }) => ({
          entry,
          haystack: buildSearchHaystack(entry),
          tsKey: parseTimestampKey(entry.at),
          seq,
        }),
      );

      const siblings = livePureHistoryInstances(this.canonicalFilePath);
      if (siblings.length === 0) {
        this.applyAppendedRecords(appendedRecords);
      } else {
        for (const inst of siblings) {
          inst.applyAppendedRecords(appendedRecords);
        }
      }

      return accepted.map(cloneHistoryEntry);
    });
  }

  /**
   * Durably removes matching history entries by reloading the latest on-disk state inside the
   * per-file write queue, committing an atomic rewrite via `writeTextAtomic`, and syncing all
   * live in-process sibling instances sharing the same canonical history file.
   */
  async deleteEntries(ids: readonly string[]): Promise<number> {
    const targetIds = new Set(
      ids
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean),
    );
    if (targetIds.size === 0) return 0;

    return enqueuePureHistoryFileWrite(this.canonicalFilePath, async () => {
      const diskRecords = this.readDurableRecordsFromDisk(false);
      const remainingRecords = diskRecords.filter(
        (rec) => !targetIds.has(rec.entry.id),
      );
      const removedCount = diskRecords.length - remainingRecords.length;
      if (removedCount === 0) return 0;

      // Preserve original monotonic `seq` values strictly in disk arrival order so surviving
      // entries never invert relative order and in-flight cursors stay consistent across restarts.
      const existingSeqById = new Map<string, number>();
      for (const rec of this.records) {
        existingSeqById.set(rec.entry.id, rec.seq);
      }

      const nextRecords: IndexedHistoryRecord[] = [];
      const nextSeenIds = new Set<string>();
      const diskLines: string[] = [];
      let prevAssignedSeq = -1;
      for (const item of remainingRecords) {
        const entry = item.entry;
        const candidateSeq = item.persistedSeq ?? existingSeqById.get(entry.id);
        const seq =
          candidateSeq !== undefined && candidateSeq > prevAssignedSeq
            ? candidateSeq
            : allocateFileSeq(
                this.canonicalFilePath,
                Math.max(this.nextSeq, prevAssignedSeq + 1),
              );
        prevAssignedSeq = seq;
        nextSeenIds.add(entry.id);
        diskLines.push(JSON.stringify({ ...entry, _seq: seq }));
        nextRecords.push({
          entry,
          haystack: buildSearchHaystack(entry),
          tsKey: parseTimestampKey(entry.at),
          seq,
        });
      }

      const payload = diskLines.length > 0 ? `${diskLines.join('\n')}\n` : '';
      writeTextAtomic(this.filePath, payload, {
        mode: 0o600,
        tempPrefix: '.pure-history-',
      });

      const nextFloor = Math.max(this.nextSeq, prevAssignedSeq + 1);
      bumpFileSeqFloor(this.canonicalFilePath, nextFloor);
      nextRecords.sort(compareRecordsOldestFirst);

      const siblings = livePureHistoryInstances(this.canonicalFilePath);
      if (siblings.length === 0) {
        this.replaceIndexSnapshot(nextRecords, nextSeenIds, nextFloor);
      } else {
        for (const inst of siblings) {
          inst.replaceIndexSnapshot(nextRecords, nextSeenIds, nextFloor);
        }
      }
      return removedCount;
    });
  }

  /**
   * Extracts and archives all Pure History entries from a conversation segment on turn-over.
   */
  async archiveSegment(
    source: Conversation,
    segmentId: string,
    messages: readonly ChatMessage[],
    metadata?: PureHistoryExtractMetadata,
  ): Promise<readonly HistoryEntry[]> {
    const extracted = extractPureHistoryEntries(
      source,
      segmentId,
      messages,
      metadata,
    );
    return this.appendEntries(extracted);
  }

  private resolveScanRange(filter: CompiledHistorySearchFilter): {
    readonly start: number;
    readonly end: number;
  } {
    const len = this.records.length;
    if (filter.impossible || len === 0) {
      return { start: 0, end: -1 };
    }

    let start = 0;
    let end = len - 1;

    if (filter.sinceKey) {
      const sinceKey = filter.sinceKey;
      let lo = 0;
      let hi = len;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const midRecord = this.records[mid];
        if (midRecord && compareTimestampKeys(midRecord.tsKey, sinceKey) < 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      start = lo;
    } else if (filter.untilKey) {
      // Unparseable timestamps sit at the front of the oldest-first array and cannot satisfy
      // explicit time-range bounds.
      let lo = 0;
      let hi = len;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const midRecord = this.records[mid];
        if (midRecord && !midRecord.tsKey.valid) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      start = lo;
    }

    if (filter.untilKey) {
      const untilKey = filter.untilKey;
      let lo = start;
      let hi = len;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const midRecord = this.records[mid];
        if (midRecord && compareTimestampKeys(midRecord.tsKey, untilKey) <= 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      end = lo - 1;
    }

    return { start, end };
  }

  private matchesFilters(
    record: IndexedHistoryRecord,
    filter: CompiledHistorySearchFilter,
  ): boolean {
    const entry = record.entry;
    if (filter.scope && entry.source.kind !== filter.scope) {
      return false;
    }
    if (filter.source && !sameConversation(entry.source, filter.source)) {
      return false;
    }
    if (filter.appId) {
      if (
        entry.source.kind !== 'miniapp' ||
        entry.source.appId !== filter.appId
      ) {
        return false;
      }
    }
    if (filter.sessionId && entry.sessionId !== filter.sessionId) {
      return false;
    }
    if (filter.segmentId && entry.segmentId !== filter.segmentId) {
      return false;
    }
    if (filter.projectId) {
      if (filter.projectId === UNSCOPED_PROJECT_FILTER) {
        if (entry.projectId !== undefined) return false;
      } else if (entry.projectId !== filter.projectId) {
        return false;
      }
    }
    if (filter.taskId && entry.taskId !== filter.taskId) {
      return false;
    }
    if (filter.role && entry.role !== filter.role) {
      return false;
    }
    if (filter.entryKind) {
      const effectiveKind: HistoryEntryKind =
        entry.entryKind ??
        (entry.role === 'user'
          ? 'user'
          : entry.terminationReason
            ? 'termination'
            : 'reply');
      if (effectiveKind !== filter.entryKind) {
        return false;
      }
    }
    if (
      filter.terminationReason &&
      entry.terminationReason !== filter.terminationReason
    ) {
      return false;
    }
    if (filter.sinceKey || filter.untilKey) {
      // Unparseable record timestamps cannot satisfy explicit time-range bounds.
      if (!record.tsKey.valid) return false;
      if (
        filter.sinceKey &&
        compareTimestampKeys(record.tsKey, filter.sinceKey) < 0
      ) {
        return false;
      }
      if (
        filter.untilKey &&
        compareTimestampKeys(record.tsKey, filter.untilKey) > 0
      ) {
        return false;
      }
    }
    if (filter.hasArtifacts === true && entry.artifacts.length === 0) {
      return false;
    }
    if (filter.hasArtifacts === false && entry.artifacts.length > 0) {
      return false;
    }
    if (
      filter.chatOnly &&
      entry.role === 'assistant' &&
      (entry.terminationReason || (entry.entryKind ?? 'reply') !== 'reply')
    ) {
      return false;
    }
    const haystack =
      filter.chatOnly && filter.tokens.length
        ? entry.text.normalize('NFKC').toLowerCase()
        : record.haystack;
    for (const token of filter.tokens) {
      if (!haystack.includes(token)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Paginated, scope-filterable search across Pure History entries with stable cursor pagination.
   */
  searchPage(
    query: string,
    options: PureHistorySearchOptions = {},
  ): HistorySearchPage {
    const limit = resolveEffectiveLimit(options.limit);
    const decodedCursor =
      typeof options.cursor === 'string' && options.cursor.trim().length > 0
        ? decodeHistoryCursor(options.cursor.trim())
        : undefined;
    const filter = compileHistorySearchFilter(query, options);

    const matched: IndexedHistoryRecord[] = [];
    if (!filter.impossible) {
      const { start, end } = this.resolveScanRange(filter);
      for (let i = end; i >= start; i -= 1) {
        const record = this.records[i];
        if (record && this.matchesFilters(record, filter)) {
          matched.push(record);
        }
      }
    }

    let startIndex = 0;
    if (decodedCursor) {
      const exactIdx = matched.findIndex(
        (rec) =>
          rec.entry.id === decodedCursor.id &&
          rec.entry.at === decodedCursor.at,
      );
      if (exactIdx >= 0) {
        startIndex = exactIdx + 1;
      } else {
        // Missing anchor: require a strict ISO-8601 cursor timestamp before applying timestamp
        // fallback so forged/invalid cursors (e.g. `{ at: "zzz", id: "missing" }`) fail closed,
        // while exact cursors emitted for existing legacy non-ISO records still paginate above.
        if (!isValidIsoTimestamp(decodedCursor.at)) {
          throw new InvalidHistoryCursorError();
        }
        // Cursor item was deleted or filtered out: advance to the first item strictly after the
        // cursor in newest-first order (including remaining same-timestamp entries with lower seq).
        const cursorTsKey = parseTimestampKey(decodedCursor.at);
        const olderIdx = matched.findIndex((rec) => {
          const cmp = compareTimestampKeys(rec.tsKey, cursorTsKey);
          return cmp < 0 || (cmp === 0 && rec.seq < decodedCursor.seq);
        });
        startIndex = olderIdx >= 0 ? olderIdx : matched.length;
      }
    }

    if (limit <= 0) {
      return {
        items: [],
        hasMore: false,
        totalMatched: matched.length,
      };
    }

    const slice = matched.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + slice.length < matched.length;
    const last = slice.at(-1);

    return {
      items: slice.map((rec) => cloneHistoryEntry(rec.entry)),
      ...(hasMore && last
        ? {
            nextCursor: encodeHistoryCursor({
              at: last.entry.at,
              id: last.entry.id,
              seq: last.seq,
            }),
          }
        : {}),
      hasMore,
      totalMatched: matched.length,
    };
  }

  /**
   * Case-insensitive substring/token search across Pure History entries, returned newest-first.
   * Preserves O(limit) early exit on the presorted index when no pagination cursor is provided.
   */
  search(
    query: string,
    options: PureHistorySearchOptions = {},
  ): readonly HistoryEntry[] {
    if (
      typeof options.cursor === 'string' &&
      options.cursor.trim().length > 0
    ) {
      return this.searchPage(query, options).items;
    }
    const limit = resolveEffectiveLimit(options.limit);
    if (limit <= 0) return [];
    const filter = compileHistorySearchFilter(query, options);
    if (filter.impossible) return [];
    const { start, end } = this.resolveScanRange(filter);
    const results: HistoryEntry[] = [];
    for (let i = end; i >= start && results.length < limit; i -= 1) {
      const record = this.records[i];
      if (!record) continue;
      if (this.matchesFilters(record, filter)) {
        results.push(cloneHistoryEntry(record.entry));
      }
    }
    return results;
  }

  /**
   * Locates a Pure History entry and expands surrounding turns strictly within the same
   * conversation, project, and session/segment scope (never leaking across projects).
   */
  locateEntry(
    entryId: string,
    options: {
      readonly contextRadius?: number;
      readonly filter?: Pick<
        PureHistorySearchOptions,
        'scope' | 'projectId' | 'chatOnly'
      >;
    } = {},
  ): HistoryEntryContext | undefined {
    const trimmedId = entryId.trim();
    if (!trimmedId) return undefined;
    const targetRecord = this.records.find((rec) => rec.entry.id === trimmedId);
    if (!targetRecord) return undefined;
    const filter =
      options.filter && compileHistorySearchFilter('', options.filter);
    if (filter && !this.matchesFilters(targetRecord, filter)) return undefined;

    const target = targetRecord.entry;
    const radius =
      typeof options.contextRadius === 'number' &&
      Number.isFinite(options.contextRadius) &&
      options.contextRadius >= 0
        ? Math.min(Math.floor(options.contextRadius), MAX_LOCATE_CONTEXT_RADIUS)
        : 2;

    const targetSessionId = target.sessionId ?? undefined;
    const sameScopeRecords = this.records.filter((rec) => {
      if (filter && !this.matchesFilters(rec, filter)) return false;
      const entry = rec.entry;
      if (filter?.chatOnly && entry.segmentId !== target.segmentId)
        return false;
      if (!sameConversation(entry.source, target.source)) return false;
      if ((entry.projectId ?? undefined) !== (target.projectId ?? undefined))
        return false;
      const entrySessionId = entry.sessionId ?? undefined;
      if (targetSessionId !== undefined || entrySessionId !== undefined) {
        return entrySessionId === targetSessionId;
      }
      return entry.segmentId === target.segmentId;
    });

    const targetPos = sameScopeRecords.findIndex(
      (rec) => rec.entry.id === target.id,
    );
    const beforeSlice =
      targetPos > 0
        ? sameScopeRecords.slice(Math.max(0, targetPos - radius), targetPos)
        : [];
    const afterSlice =
      targetPos >= 0 && targetPos + 1 < sameScopeRecords.length
        ? sameScopeRecords.slice(targetPos + 1, targetPos + 1 + radius)
        : [];

    return {
      entry: cloneHistoryEntry(target),
      location: toLocationRef(target),
      before: beforeSlice.map((rec) => cloneHistoryEntry(rec.entry)),
      after: afterSlice.map((rec) => cloneHistoryEntry(rec.entry)),
    };
  }

  /** Ensures any pending disk writes on this store's file are flushed before shutdown. */
  async flush(): Promise<void> {
    await (PURE_HISTORY_FILE_QUEUES.get(this.canonicalFilePath) ??
      Promise.resolve());
  }
}

export function ensureHistoryDirSync(dataDir: string): string {
  const dir = path.join(dataDir, 'history');
  mkdirSync(dir, { recursive: true });
  return dir;
}
