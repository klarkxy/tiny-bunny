import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  truncateSync,
} from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import type {
  ArtifactRef,
  ChatMessage,
  Conversation,
  HistoryEntry,
} from '@tiny-bunny/shared-contract';

export interface PureHistorySearchOptions {
  readonly source?: Conversation;
  readonly limit?: number;
}

export interface PureHistoryStoreOptions {
  readonly dataDir: string;
}

function normalizeArtifacts(
  artifacts: readonly ArtifactRef[] | undefined,
): readonly ArtifactRef[] {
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
  const text = typeof rec.text === 'string' ? rec.text.trim() : '';
  if (!id || !at || !segmentId || !source || !text) return undefined;

  const artifacts = normalizeArtifacts(
    rec.artifacts as readonly ArtifactRef[] | undefined,
  );

  if (rec.role === 'user') {
    return {
      id,
      at,
      source,
      segmentId,
      role: 'user',
      text,
      artifacts,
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
    };
  }
  return undefined;
}

/**
 * Extracts Pure History entries from a conversation segment being turned over.
 * Allowlist: user original words + assistant final replies + timestamps + source + segmentId + artifact pointers.
 * Everything else (streaming deltas, progress, permission/question cards, notices, turn-over markers, tool noise) is dropped.
 */
export function extractPureHistoryEntries(
  source: Conversation,
  segmentId: string,
  messages: readonly ChatMessage[],
): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  const normalizedSource: Conversation =
    source.kind === 'bunny'
      ? { kind: 'bunny' }
      : { kind: 'miniapp', appId: source.appId };

  for (const message of messages) {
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
  return parts.join('\n').toLowerCase();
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
  };
  if (entry.role === 'user') {
    return { ...base, role: 'user', text: entry.text };
  }
  return { ...base, role: 'assistant', phase: 'final', text: entry.text };
}

interface IndexedHistoryRecord {
  readonly entry: HistoryEntry;
  readonly haystack: string;
  readonly seq: number;
}

function compareRecordsNewestFirst(
  a: IndexedHistoryRecord,
  b: IndexedHistoryRecord,
): number {
  if (a.entry.at !== b.entry.at) {
    return a.entry.at > b.entry.at ? -1 : 1;
  }
  return b.seq - a.seq;
}

/**
 * Append-only, case-insensitive searchable Pure History store persisted as JSONL under `<dataDir>/history/pure-history.jsonl`.
 */
export class PureHistoryStore {
  readonly filePath: string;
  private readonly records: IndexedHistoryRecord[] = [];
  private readonly seenIds = new Set<string>();
  private nextSeq = 0;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: PureHistoryStoreOptions) {
    const historyDir = path.join(options.dataDir, 'history');
    this.filePath = path.join(historyDir, 'pure-history.jsonl');
    this.loadFromDisk();
  }

  private insertRecordSorted(record: IndexedHistoryRecord): void {
    const first = this.records[0];
    if (!first || compareRecordsNewestFirst(record, first) <= 0) {
      this.records.unshift(record);
      return;
    }
    const last = this.records[this.records.length - 1];
    if (last && compareRecordsNewestFirst(record, last) >= 0) {
      this.records.push(record);
      return;
    }
    let lo = 0;
    let hi = this.records.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const midRecord = this.records[mid];
      if (midRecord && compareRecordsNewestFirst(midRecord, record) < 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    this.records.splice(lo, 0, record);
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) return;
    const rawBuf = readFileSync(this.filePath);
    if (rawBuf.length === 0) return;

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
          if (!this.seenIds.has(sanitized.id)) {
            this.seenIds.add(sanitized.id);
            this.records.push({
              entry: sanitized,
              haystack: buildSearchHaystack(sanitized),
              seq: this.nextSeq++,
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

    this.records.sort(compareRecordsNewestFirst);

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

  count(): number {
    return this.records.length;
  }

  listAll(limit = 200): readonly HistoryEntry[] {
    return this.search('', { limit });
  }

  /**
   * Appends validated Pure History entries to disk first, committing to memory ONLY after disk write succeeds.
   */
  async appendEntries(
    candidates: readonly HistoryEntry[],
  ): Promise<readonly HistoryEntry[]> {
    const runWrite = async (): Promise<readonly HistoryEntry[]> => {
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

      const payload = `${accepted.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
      await mkdir(path.dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, payload, 'utf8');

      // Commit to in-memory index ONLY after durable disk append succeeds.
      for (const entry of accepted) {
        this.seenIds.add(entry.id);
        this.insertRecordSorted({
          entry,
          haystack: buildSearchHaystack(entry),
          seq: this.nextSeq++,
        });
      }

      return accepted.map(cloneHistoryEntry);
    };

    const next = this.writeQueue.then(runWrite, runWrite);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Extracts and archives all Pure History entries from a conversation segment on turn-over.
   */
  async archiveSegment(
    source: Conversation,
    segmentId: string,
    messages: readonly ChatMessage[],
  ): Promise<readonly HistoryEntry[]> {
    const extracted = extractPureHistoryEntries(source, segmentId, messages);
    return this.appendEntries(extracted);
  }

  /**
   * Case-insensitive substring/token search across Pure History entries, returned newest-first.
   */
  search(
    query: string,
    options: PureHistorySearchOptions = {},
  ): readonly HistoryEntry[] {
    const limit =
      typeof options.limit === 'number' &&
      Number.isFinite(options.limit) &&
      options.limit > 0
        ? Math.min(Math.floor(options.limit), 500)
        : 200;
    if (limit <= 0) return [];
    const normalizedQuery = query.trim().toLowerCase();
    const tokens = normalizedQuery
      ? normalizedQuery.split(/\s+/u).filter(Boolean)
      : [];
    const sourceFilter = options.source;

    const results: HistoryEntry[] = [];
    for (const record of this.records) {
      if (
        sourceFilter &&
        !sameConversation(record.entry.source, sourceFilter)
      ) {
        continue;
      }
      if (tokens.length > 0) {
        let matched = true;
        for (const token of tokens) {
          if (!record.haystack.includes(token)) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
      }
      results.push(cloneHistoryEntry(record.entry));
      if (results.length >= limit) break;
    }

    return results;
  }

  /** Ensures any pending disk writes are flushed before shutdown. */
  async flush(): Promise<void> {
    await this.writeQueue;
  }
}

export function ensureHistoryDirSync(dataDir: string): string {
  const dir = path.join(dataDir, 'history');
  mkdirSync(dir, { recursive: true });
  return dir;
}
