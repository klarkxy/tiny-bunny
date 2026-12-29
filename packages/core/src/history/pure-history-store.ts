import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import type {
  ArtifactRef,
  ChatMessage,
  Conversation,
  HistoryEntry,
  HistoryEntryContext,
  HistoryLocationRef,
  HistorySearchOptions,
  HistorySearchPage,
} from '@tiny-bunny/shared-contract';
import { writeTextAtomic } from '../fs/atomic-write.js';

export type PureHistorySearchOptions = HistorySearchOptions;

export interface PureHistoryStoreOptions {
  readonly dataDir: string;
}

export interface PureHistoryExtractMetadata {
  readonly sessionId?: string;
  readonly projectId?: string;
  /** Per-message turnId mapping keyed by ChatMessage.id (never broadcast one turnId across distinct turns). */
  readonly turnIdsByMessageId?: Readonly<Record<string, string>>;
}

interface DecodedHistoryCursor {
  readonly at: string;
  readonly id: string;
  readonly seq: number;
}

// Split search queries on whitespace and common CJK/ASCII separator punctuation while preserving
// repo slugs (`owner/repo`), hyphens (`tiny-bunny`), file names (`context.md`), and PR numbers (`#42`).
const QUERY_SEPARATOR_RE = /[\s,，。、；;：:！？!?（）()【】[\]「」『』《》〈〉"'“”‘’]+/u;
const STRICT_BASE64URL_RE = /^[A-Za-z0-9_-]+$/u;
const STRICT_ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const MAX_LOCATE_CONTEXT_RADIUS = 20;

// Serialize all disk mutations targeting the same canonical pure-history.jsonl across instances in-process.
const PURE_HISTORY_FILE_QUEUES = new Map<string, Promise<void>>();

function enqueuePureHistoryFileWrite<T>(canonicalFilePath: string, task: () => Promise<T>): Promise<T> {
  const previous = PURE_HISTORY_FILE_QUEUES.get(canonicalFilePath) ?? Promise.resolve();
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

function normalizeArtifacts(artifacts: readonly ArtifactRef[] | undefined): readonly ArtifactRef[] {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return [];
  const normalized: ArtifactRef[] = [];
  for (const item of artifacts) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!id || !title) continue;
    normalized.push({ id, title });
  }
  return normalized;
}

function normalizeConversation(source: unknown): Conversation | undefined {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const candidate = source as Record<string, unknown>;
  if (candidate.kind === 'bunny') {
    return { kind: 'bunny' };
  }
  if (candidate.kind === 'miniapp' && typeof candidate.appId === 'string' && candidate.appId.trim()) {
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

function isValidIsoTimestamp(value: string): boolean {
  return STRICT_ISO_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value));
}

function encodeHistoryCursor(cursor: DecodedHistoryCursor): string {
  return Buffer.from(
    JSON.stringify({ at: cursor.at, id: cursor.id, seq: cursor.seq }),
    'utf8',
  ).toString('base64url');
}

function decodeHistoryCursor(raw: string): DecodedHistoryCursor {
  if (!STRICT_BASE64URL_RE.test(raw)) {
    throw new Error('Invalid history search cursor.');
  }
  try {
    const decodedBuf = Buffer.from(raw, 'base64url');
    if (decodedBuf.toString('base64url') !== raw) {
      throw new Error('Invalid history search cursor.');
    }
    const parsed = JSON.parse(decodedBuf.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid history search cursor.');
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
  throw new Error('Invalid history search cursor.');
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
  const segmentId = typeof rec.segmentId === 'string' ? rec.segmentId.trim() : '';
  const source = normalizeConversation(rec.source);
  const text = typeof rec.text === 'string' ? rec.text.trim() : '';
  if (!id || !at || !segmentId || !source || !text) return undefined;

  const artifacts = normalizeArtifacts(rec.artifacts as readonly ArtifactRef[] | undefined);
  const sessionId = normalizeOptionalId(rec.sessionId);
  const projectId = normalizeOptionalId(rec.projectId);
  const turnId = normalizeOptionalId(rec.turnId);
  const optionalLocators = {
    ...(sessionId ? { sessionId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(turnId ? { turnId } : {}),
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
    };
  }
  if (rec.role === 'assistant' && rec.phase === 'final') {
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
    };
  }
  return undefined;
}

/**
 * Extracts Pure History entries from a conversation segment being turned over.
 * Allowlist: user original words + assistant final replies + timestamps + source + segmentId
 * (+ optional sessionId/projectId/turnId locators) + artifact pointers.
 * Everything else (streaming deltas, progress, permission/question cards, notices, turn-over markers, tool noise) is dropped.
 */
export function extractPureHistoryEntries(
  source: Conversation,
  segmentId: string,
  messages: readonly ChatMessage[],
  metadata?: PureHistoryExtractMetadata,
): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  const normalizedSource: Conversation =
    source.kind === 'bunny' ? { kind: 'bunny' } : { kind: 'miniapp', appId: source.appId };
  const sessionId = normalizeOptionalId(metadata?.sessionId);
  const projectId = normalizeOptionalId(metadata?.projectId);
  const turnIdsByMessageId = metadata?.turnIdsByMessageId;
  const sharedLocators = {
    ...(sessionId ? { sessionId } : {}),
    ...(projectId ? { projectId } : {}),
  };

  for (const message of messages) {
    const perMessageTurnId = normalizeOptionalId(turnIdsByMessageId?.[message.id]);
    const optionalLocators = {
      ...sharedLocators,
      ...(perMessageTurnId ? { turnId: perMessageTurnId } : {}),
    };
    if (message.kind === 'user') {
      const text = message.text.trim();
      if (!text) continue;
      entries.push({
        id: `hist-${segmentId}-${message.id}`,
        at: message.at,
        source: normalizedSource,
        segmentId,
        role: 'user',
        text,
        artifacts: [],
        ...optionalLocators,
      });
    } else if (message.kind === 'assistant' && message.phase === 'final') {
      const text = message.text.trim();
      if (!text) continue;
      entries.push({
        id: `hist-${segmentId}-${message.id}`,
        at: message.at,
        source: normalizedSource,
        segmentId,
        role: 'assistant',
        phase: 'final',
        text,
        artifacts: normalizeArtifacts(message.artifacts),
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
    artifacts: entry.artifacts.map((item) => ({ id: item.id, title: item.title })),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    ...(entry.turnId ? { turnId: entry.turnId } : {}),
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
    at: entry.at,
  };
}

interface IndexedHistoryRecord {
  readonly entry: HistoryEntry;
  readonly haystack: string;
  readonly atMs: number;
  readonly seq: number;
}

function parseTimestampMs(raw: string): number {
  return Date.parse(raw);
}

/**
 * Transitive total-order comparison for history timestamps:
 * - Valid finite timestamps always compare chronologically by epoch ms and sort newer than
 *   unparseable timestamps.
 * - Unparseable timestamps sit in a separate deterministic bucket ordered lexicographically.
 */
function compareTimestampKeys(aAt: string, aMs: number, bAt: string, bMs: number): number {
  const aValid = Number.isFinite(aMs);
  const bValid = Number.isFinite(bMs);
  if (aValid && bValid) {
    return aMs < bMs ? -1 : aMs > bMs ? 1 : 0;
  }
  if (aValid !== bValid) {
    return aValid ? 1 : -1;
  }
  return aAt < bAt ? -1 : aAt > bAt ? 1 : 0;
}

function compareRecordsNewestFirst(a: IndexedHistoryRecord, b: IndexedHistoryRecord): number {
  const cmp = compareTimestampKeys(a.entry.at, a.atMs, b.entry.at, b.atMs);
  if (cmp !== 0) {
    return -cmp;
  }
  return b.seq - a.seq;
}

function compareRecordsOldestFirst(a: IndexedHistoryRecord, b: IndexedHistoryRecord): number {
  const cmp = compareTimestampKeys(a.entry.at, a.atMs, b.entry.at, b.atMs);
  if (cmp !== 0) {
    return cmp;
  }
  return a.seq - b.seq;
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
      process.platform === 'win32' ? resolvedFilePath.toLowerCase() : resolvedFilePath;
    this.loadFromDisk();
  }

  private insertRecordSorted(record: IndexedHistoryRecord): void {
    const len = this.records.length;
    if (len === 0 || compareRecordsNewestFirst(record, this.records[0]!) <= 0) {
      this.records.unshift(record);
      return;
    }
    if (compareRecordsNewestFirst(record, this.records[len - 1]!) >= 0) {
      this.records.push(record);
      return;
    }
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareRecordsNewestFirst(this.records[mid]!, record) < 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    this.records.splice(lo, 0, record);
  }

  private readDurableEntriesFromDisk(repairTail: boolean): HistoryEntry[] {
    if (!existsSync(this.filePath)) return [];
    const rawBuf = readFileSync(this.filePath);
    if (rawBuf.length === 0) return [];

    const entries: HistoryEntry[] = [];
    const diskSeen = new Set<string>();
    let offset = 0;
    let lastValidLineEnd = 0;
    let lastLineWasValid = false;
    let hadTrailingCorruption = false;

    while (offset < rawBuf.length) {
      const nlIdx = rawBuf.indexOf(0x0a, offset);
      const lineEnd = nlIdx >= 0 ? nlIdx + 1 : rawBuf.length;
      const lineText = rawBuf.subarray(offset, nlIdx >= 0 ? nlIdx : rawBuf.length).toString('utf8');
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
            entries.push(sanitized);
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
      } catch {
        // Best-effort tail repair on startup.
      }
    }

    return entries;
  }

  private loadFromDisk(): void {
    const entries = this.readDurableEntriesFromDisk(true);
    if (entries.length === 0) return;

    const loaded: IndexedHistoryRecord[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      seen.add(entry.id);
      loaded.push({
        entry,
        haystack: buildSearchHaystack(entry),
        atMs: parseTimestampMs(entry.at),
        seq: this.nextSeq++,
      });
    }
    loaded.sort(compareRecordsNewestFirst);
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
   */
  async appendEntries(candidates: readonly HistoryEntry[]): Promise<readonly HistoryEntry[]> {
    return enqueuePureHistoryFileWrite(this.canonicalFilePath, async () => {
      const accepted: HistoryEntry[] = [];
      const batchSeen = new Set<string>();
      for (const candidate of candidates) {
        const sanitized = sanitizeHistoryEntry(candidate);
        if (!sanitized || this.seenIds.has(sanitized.id) || batchSeen.has(sanitized.id)) continue;
        batchSeen.add(sanitized.id);
        accepted.push(sanitized);
      }

      if (accepted.length === 0) return [];

      const payload = `${accepted.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
      await mkdir(path.dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, payload, 'utf8');

      // Commit to in-memory index ONLY after durable disk append succeeds.
      for (const entry of accepted) {
        this.seenIds.add(entry.id);
        this.insertRecordSorted({
          entry,
          haystack: buildSearchHaystack(entry),
          atMs: parseTimestampMs(entry.at),
          seq: this.nextSeq++,
        });
      }

      return accepted.map(cloneHistoryEntry);
    });
  }

  /**
   * Durably removes matching history entries by reloading the latest on-disk state inside the
   * per-file write queue, committing an atomic rewrite via `writeTextAtomic`, and swapping the
   * in-memory index cleanly (never losing entries appended by sibling instances and never using
   * stack-bounded variadic `push(...remaining)`).
   */
  async deleteEntries(ids: readonly string[]): Promise<number> {
    const targetIds = new Set(
      ids.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean),
    );
    if (targetIds.size === 0) return 0;

    return enqueuePureHistoryFileWrite(this.canonicalFilePath, async () => {
      const diskEntries = this.readDurableEntriesFromDisk(false);
      const remainingEntries = diskEntries.filter((entry) => !targetIds.has(entry.id));
      const removedCount = diskEntries.length - remainingEntries.length;
      if (removedCount === 0) return 0;

      const payload =
        remainingEntries.length > 0
          ? `${remainingEntries.map((entry) => JSON.stringify(entry)).join('\n')}\n`
          : '';

      writeTextAtomic(this.filePath, payload, {
        mode: 0o600,
        tempPrefix: '.pure-history-',
      });

      // Preserve existing in-memory `seq` values for surviving entries so in-flight cursors stay
      // monotonic when the cursor anchor itself was deleted, while assigning fresh `seq` values
      // for any entries appended by sibling instances.
      const existingSeqById = new Map<string, number>();
      for (let i = 0; i < this.records.length; i += 1) {
        const rec = this.records[i]!;
        existingSeqById.set(rec.entry.id, rec.seq);
      }

      const nextRecords: IndexedHistoryRecord[] = [];
      const nextSeenIds = new Set<string>();
      for (let i = 0; i < remainingEntries.length; i += 1) {
        const entry = remainingEntries[i]!;
        const seq = existingSeqById.get(entry.id) ?? this.nextSeq++;
        nextSeenIds.add(entry.id);
        nextRecords.push({
          entry,
          haystack: buildSearchHaystack(entry),
          atMs: parseTimestampMs(entry.at),
          seq,
        });
      }
      nextRecords.sort(compareRecordsNewestFirst);

      this.records = nextRecords;
      this.seenIds = nextSeenIds;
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
    const extracted = extractPureHistoryEntries(source, segmentId, messages, metadata);
    return this.appendEntries(extracted);
  }

  private matchesFilters(
    record: IndexedHistoryRecord,
    tokens: readonly string[],
    options: PureHistorySearchOptions,
  ): boolean {
    const entry = record.entry;
    if (options.scope && options.scope !== 'all') {
      if (entry.source.kind !== options.scope) return false;
    }
    if (options.source && !sameConversation(entry.source, options.source)) {
      return false;
    }
    const appIdFilter = normalizeOptionalId(options.appId);
    if (appIdFilter) {
      if (entry.source.kind !== 'miniapp' || entry.source.appId !== appIdFilter) return false;
    }
    const sessionIdFilter = normalizeOptionalId(options.sessionId);
    if (sessionIdFilter && entry.sessionId !== sessionIdFilter) {
      return false;
    }
    const segmentIdFilter = normalizeOptionalId(options.segmentId);
    if (segmentIdFilter && entry.segmentId !== segmentIdFilter) {
      return false;
    }
    const projectIdFilter = normalizeOptionalId(options.projectId);
    if (projectIdFilter && entry.projectId !== projectIdFilter) {
      return false;
    }
    if (options.role && entry.role !== options.role) {
      return false;
    }
    const sinceFilter = normalizeOptionalId(options.since);
    if (
      sinceFilter &&
      compareTimestampKeys(entry.at, record.atMs, sinceFilter, parseTimestampMs(sinceFilter)) < 0
    ) {
      return false;
    }
    const untilFilter = normalizeOptionalId(options.until);
    if (
      untilFilter &&
      compareTimestampKeys(entry.at, record.atMs, untilFilter, parseTimestampMs(untilFilter)) > 0
    ) {
      return false;
    }
    if (options.hasArtifacts === true && entry.artifacts.length === 0) {
      return false;
    }
    if (options.hasArtifacts === false && entry.artifacts.length > 0) {
      return false;
    }
    for (let t = 0; t < tokens.length; t += 1) {
      if (!record.haystack.includes(tokens[t]!)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Paginated, scope-filterable search across Pure History entries with stable cursor pagination.
   */
  searchPage(query: string, options: PureHistorySearchOptions = {}): HistorySearchPage {
    const limit = resolveEffectiveLimit(options.limit);
    const tokens = tokenizeHistoryQuery(query);
    const decodedCursor =
      typeof options.cursor === 'string' && options.cursor.trim().length > 0
        ? decodeHistoryCursor(options.cursor.trim())
        : undefined;

    const matched: IndexedHistoryRecord[] = [];
    for (let i = 0; i < this.records.length; i += 1) {
      const record = this.records[i]!;
      if (this.matchesFilters(record, tokens, options)) {
        matched.push(record);
      }
    }

    let startIndex = 0;
    if (decodedCursor) {
      const exactIdx = matched.findIndex(
        (rec) => rec.entry.id === decodedCursor.id && rec.entry.at === decodedCursor.at,
      );
      if (exactIdx >= 0) {
        startIndex = exactIdx + 1;
      } else {
        // Missing anchor: require a strict ISO-8601 cursor timestamp before applying timestamp
        // fallback so forged/invalid cursors (e.g. `{ at: "zzz", id: "missing" }`) fail closed,
        // while exact cursors emitted for existing legacy non-ISO records still paginate above.
        if (!isValidIsoTimestamp(decodedCursor.at)) {
          throw new Error('Invalid history search cursor.');
        }
        // Cursor item was deleted or filtered out: advance to the first item strictly after the
        // cursor in newest-first order (including remaining same-timestamp entries with lower seq).
        const cursorAtMs = parseTimestampMs(decodedCursor.at);
        const olderIdx = matched.findIndex((rec) => {
          const cmp = compareTimestampKeys(rec.entry.at, rec.atMs, decodedCursor.at, cursorAtMs);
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
    const last = slice.length > 0 ? slice[slice.length - 1]! : undefined;

    return {
      items: slice.map((rec) => cloneHistoryEntry(rec.entry)),
      ...(hasMore && last
        ? { nextCursor: encodeHistoryCursor({ at: last.entry.at, id: last.entry.id, seq: last.seq }) }
        : {}),
      hasMore,
      totalMatched: matched.length,
    };
  }

  /**
   * Case-insensitive substring/token search across Pure History entries, returned newest-first.
   * Preserves O(limit) early exit on the presorted index when no pagination cursor is provided.
   */
  search(query: string, options: PureHistorySearchOptions = {}): readonly HistoryEntry[] {
    if (typeof options.cursor === 'string' && options.cursor.trim().length > 0) {
      return this.searchPage(query, options).items;
    }
    const limit = resolveEffectiveLimit(options.limit);
    if (limit <= 0) return [];
    const tokens = tokenizeHistoryQuery(query);
    const results: HistoryEntry[] = [];
    for (let i = 0; i < this.records.length && results.length < limit; i += 1) {
      const record = this.records[i]!;
      if (this.matchesFilters(record, tokens, options)) {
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
    options: { readonly contextRadius?: number } = {},
  ): HistoryEntryContext | undefined {
    const trimmedId = entryId.trim();
    if (!trimmedId) return undefined;
    const targetRecord = this.records.find((rec) => rec.entry.id === trimmedId);
    if (!targetRecord) return undefined;

    const target = targetRecord.entry;
    const radius =
      typeof options.contextRadius === 'number' &&
      Number.isFinite(options.contextRadius) &&
      options.contextRadius >= 0
        ? Math.min(Math.floor(options.contextRadius), MAX_LOCATE_CONTEXT_RADIUS)
        : 2;

    const targetSessionId = target.sessionId ?? undefined;
    const sameScopeRecords = this.records
      .filter((rec) => {
        const entry = rec.entry;
        if (!sameConversation(entry.source, target.source)) return false;
        if ((entry.projectId ?? undefined) !== (target.projectId ?? undefined)) return false;
        const entrySessionId = entry.sessionId ?? undefined;
        if (targetSessionId !== undefined || entrySessionId !== undefined) {
          return entrySessionId === targetSessionId;
        }
        return entry.segmentId === target.segmentId;
      })
      .sort(compareRecordsOldestFirst);

    const targetPos = sameScopeRecords.findIndex((rec) => rec.entry.id === target.id);
    const beforeSlice =
      targetPos > 0 ? sameScopeRecords.slice(Math.max(0, targetPos - radius), targetPos) : [];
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
    await (PURE_HISTORY_FILE_QUEUES.get(this.canonicalFilePath) ?? Promise.resolve());
  }
}

export function ensureHistoryDirSync(dataDir: string): string {
  const dir = path.join(dataDir, 'history');
  mkdirSync(dir, { recursive: true });
  return dir;
}
