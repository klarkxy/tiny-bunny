import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  truncateSync,
} from 'node:fs';
import { appendFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import type {
  ConversationId,
  ConversationQueue,
  ConversationQueueEvent,
  CoreEvent,
  Cursor,
} from '@tiny-bunny/shared-contract';

import { HttpError } from './validation.js';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
export type CoreEventPayload = DistributiveOmit<CoreEvent, 'cursor' | 'at'>;

interface StoredEventRecord {
  readonly seq: number;
  readonly cursor: Cursor;
  readonly event: CoreEvent;
}

interface SseClient {
  readonly res: ServerResponse;
  lastSentSeq: number;
  readonly heartbeat: ReturnType<typeof setInterval>;
}

const EPOCH_CURSOR_REGEX = /^ev-([A-Za-z0-9]+)-(\d+)$/u;
const LEGACY_CURSOR_REGEX = /^ev-(\d+)$/u;
const DEFAULT_MAX_RETAINED_EVENTS = 2_000;
export const DEFAULT_MAX_PENDING_LINES = 10_000;
export const STARTUP_SEQ_MARGIN = 1_000;
const MAX_OVERFLOWED_EPOCH_HISTORY = 64;
const HEARTBEAT_INTERVAL_MS = 15_000;
const TAIL_READ_CHUNK_BYTES = 64 * 1024;
const MIN_ESTIMATED_EVENT_LINE_BYTES = 64;
// Batched async writes flush every 10ms without per-batch fsync. Up to ~10ms of
// in-flight events may be lost on an unclean crash; per-startup cursor epoch
// rotation plus STARTUP_SEQ_MARGIN forces clients to resync from /v1/snapshot.
const FLUSH_BATCH_DELAY_MS = 10;
const WRITE_RETRY_MAX_DELAY_MS = 1_000;
const MAX_BATCH_LINES = 256;
const RENAME_MAX_ATTEMPTS = 5;
const RENAME_RETRY_BASE_DELAY_MS = 20;

let compactionTempSeq = 0;

function generateEpoch(): string {
  return randomBytes(6).toString('hex');
}

function extractDiskCursorSeq(cursor: unknown): number {
  if (typeof cursor !== 'string') return NaN;
  const epochMatch = EPOCH_CURSOR_REGEX.exec(cursor);
  if (epochMatch) return Number(epochMatch[2]);
  const legacyMatch = LEGACY_CURSOR_REGEX.exec(cursor);
  if (legacyMatch) return Number(legacyMatch[1]);
  return NaN;
}

export async function renameWithRetry(
  src: string,
  dest: string,
  maxAttempts = RENAME_MAX_ATTEMPTS,
  renameFn: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await renameFn(src, dest);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (
        attempt < maxAttempts &&
        (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
      ) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, RENAME_RETRY_BASE_DELAY_MS * attempt);
        });
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export interface CoreEventLogOptions {
  readonly maxRetainedEvents?: number;
  readonly maxPendingLines?: number;
}

export interface ParsedCursor {
  readonly epoch?: string;
  readonly seq: number;
}

export function parseCursor(cursor: string): ParsedCursor {
  const trimmed = cursor.trim();
  const epochMatch = EPOCH_CURSOR_REGEX.exec(trimmed);
  if (epochMatch) {
    const seq = Number(epochMatch[2]);
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new HttpError(
        400,
        'INVALID_CURSOR',
        `Invalid cursor sequence: "${cursor}".`,
      );
    }
    return { epoch: epochMatch[1], seq };
  }
  const legacyMatch = LEGACY_CURSOR_REGEX.exec(trimmed);
  if (legacyMatch) {
    const seq = Number(legacyMatch[1]);
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new HttpError(
        400,
        'INVALID_CURSOR',
        `Invalid cursor sequence: "${cursor}".`,
      );
    }
    return { seq };
  }
  throw new HttpError(
    400,
    'INVALID_CURSOR',
    `Invalid cursor format: "${cursor}".`,
  );
}

export function parseCursorSequence(cursor: string): number {
  return parseCursor(cursor).seq;
}

export function formatCursor(seq: number, epoch?: string): Cursor {
  return epoch ? `ev-${epoch}-${seq}` : `ev-${seq}`;
}

function formatSseFrame(event: CoreEvent, cursor: Cursor): string {
  return `id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`;
}

function countNewlinesInBuffer(buf: Buffer, end: number): number {
  let count = 0;
  let pos = 0;
  while (pos < end) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0 || nl >= end) break;
    count += 1;
    pos = nl + 1;
  }
  return count;
}

/**
 * Monotonic cursor-indexed event log with lossless `afterCursor` replay and live SSE fan-out.
 * Persisted as bounded JSONL under `<dataDir>/events.jsonl` so cursors remain monotonic across restarts.
 */
export class CoreEventLog {
  readonly filePath: string;
  private readonly maxRetainedEvents: number;
  private readonly maxPendingLines: number;
  private readonly compactionWatermark: number;
  private readonly retainedRing: Array<StoredEventRecord | undefined>;
  private retainedHead = 0;
  private retainedSize = 0;
  private readonly clients = new Set<SseClient>();
  private epoch: string;
  private minEpochSeq = 0;
  private seq = 0;
  private readonly overflowedEpochs = new Set<string>();
  private pendingOverflowDrops = 0;
  private writeQueue: Promise<void> = Promise.resolve();
  private lastWriteError: Error | undefined;
  private consecutiveWriteErrors = 0;
  private dirEnsured = false;
  private pendingLines: string[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private drainScheduled = false;
  private persistedLineCount = 0;
  private needsCompaction = false;

  constructor(dataDir: string, options: CoreEventLogOptions = {}) {
    this.filePath = path.join(dataDir, 'events.jsonl');
    this.maxRetainedEvents =
      typeof options.maxRetainedEvents === 'number' &&
      Number.isInteger(options.maxRetainedEvents) &&
      options.maxRetainedEvents > 0
        ? options.maxRetainedEvents
        : DEFAULT_MAX_RETAINED_EVENTS;
    this.maxPendingLines =
      typeof options.maxPendingLines === 'number' &&
      Number.isInteger(options.maxPendingLines) &&
      options.maxPendingLines > 0
        ? options.maxPendingLines
        : DEFAULT_MAX_PENDING_LINES;
    this.compactionWatermark = this.maxRetainedEvents * 2;
    this.retainedRing = new Array<StoredEventRecord | undefined>(
      this.maxRetainedEvents,
    );
    this.epoch = generateEpoch();
    const maxSeqOnDisk = this.loadFromDisk();
    this.seq = maxSeqOnDisk + STARTUP_SEQ_MARGIN;
    this.minEpochSeq = this.seq;
  }

  get currentEpoch(): string {
    return this.epoch;
  }

  get pendingLineCount(): number {
    return this.pendingLines.length;
  }

  get overflowDropCount(): number {
    return this.pendingOverflowDrops;
  }

  private nextUniqueEpoch(): string {
    let next = generateEpoch();
    while (next === this.epoch || this.overflowedEpochs.has(next)) {
      next = generateEpoch();
    }
    return next;
  }

  private rememberOverflowedEpoch(epoch: string): void {
    this.overflowedEpochs.add(epoch);
    if (this.overflowedEpochs.size > MAX_OVERFLOWED_EPOCH_HISTORY) {
      const oldest = this.overflowedEpochs.values().next().value;
      if (oldest !== undefined) {
        this.overflowedEpochs.delete(oldest);
      }
    }
  }

  private handlePendingLinesOverflow(): void {
    const dropped = this.pendingLines.length;
    this.pendingLines.length = 0;
    this.pendingOverflowDrops += dropped;
    this.needsCompaction = true;
    this.rememberOverflowedEpoch(this.epoch);
    this.epoch = this.nextUniqueEpoch();
    this.minEpochSeq = this.seq;
  }

  private pushRetained(record: StoredEventRecord): void {
    if (this.retainedSize < this.maxRetainedEvents) {
      const writeIdx =
        (this.retainedHead + this.retainedSize) % this.maxRetainedEvents;
      this.retainedRing[writeIdx] = record;
      this.retainedSize += 1;
      return;
    }
    this.retainedRing[this.retainedHead] = record;
    this.retainedHead = (this.retainedHead + 1) % this.maxRetainedEvents;
  }

  private earliestRetained(): StoredEventRecord | undefined {
    if (this.retainedSize === 0) return undefined;
    return this.retainedRing[this.retainedHead];
  }

  private forEachRetained(fn: (record: StoredEventRecord) => void): void {
    for (let i = 0; i < this.retainedSize; i += 1) {
      const record =
        this.retainedRing[(this.retainedHead + i) % this.maxRetainedEvents];
      if (record) fn(record);
    }
  }

  private snapshotRetainedJsonl(): { content: string; count: number } {
    if (this.retainedSize === 0) {
      return { content: '', count: 0 };
    }
    const lines: string[] = [];
    for (let i = 0; i < this.retainedSize; i += 1) {
      const record =
        this.retainedRing[(this.retainedHead + i) % this.maxRetainedEvents];
      if (record) {
        lines.push(`${JSON.stringify(record.event)}\n`);
      }
    }
    return { content: lines.join(''), count: lines.length };
  }

  private loadFromDisk(): number {
    if (!existsSync(this.filePath)) return 0;

    const fd = openSync(this.filePath, 'r');
    let fileSize = 0;
    let maxSeqOnDisk = 0;
    let endsWithNewline = false;
    let lastValidLineEnd: number | undefined;
    let lastLineWasValid = false;
    let hadTrailingCorruption = false;
    let firstNonEmptyLineHandled = false;
    let scannedLines = 0;
    let stoppedEarly = false;
    let earliestScannedOffset = 0;
    const collectedReverse: StoredEventRecord[] = [];

    try {
      fileSize = fstatSync(fd).size;
      if (fileSize === 0) return 0;

      const chunkBuf = Buffer.allocUnsafe(
        Math.min(TAIL_READ_CHUNK_BYTES, fileSize),
      );
      let readEnd = fileSize;
      let carryParts: Buffer[] = [];
      let carryEndOffset = fileSize;
      let carryHasNewline = false;
      let isLastFileLine = true;

      const processLine = (
        lineBuf: Buffer,
        lineEnd: number,
        hasNewline: boolean,
      ): boolean => {
        scannedLines += 1;
        const isLastLine = isLastFileLine;
        isLastFileLine = false;

        const trimmed = lineBuf.toString('utf8').trim();
        if (!trimmed) {
          if (hasNewline && lastValidLineEnd === undefined) {
            lastValidLineEnd = lineEnd;
          }
          return false;
        }

        const isFinalContentLine = !firstNonEmptyLineHandled;
        firstNonEmptyLineHandled = true;

        try {
          const event = JSON.parse(trimmed) as CoreEvent;
          const eventSeq =
            event && typeof event === 'object'
              ? extractDiskCursorSeq(event.cursor)
              : NaN;
          if (
            Number.isSafeInteger(eventSeq) &&
            eventSeq > 0 &&
            typeof event.cursor === 'string'
          ) {
            if (eventSeq > maxSeqOnDisk) maxSeqOnDisk = eventSeq;
            collectedReverse.push({
              seq: eventSeq,
              cursor: event.cursor,
              event,
            });
            if (lastValidLineEnd === undefined) {
              lastValidLineEnd = lineEnd;
            }
            if (isFinalContentLine) {
              lastLineWasValid = true;
            }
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

        return collectedReverse.length >= this.maxRetainedEvents;
      };

      const assembleLineBuffer = (headSlice: Buffer): Buffer => {
        if (carryParts.length === 0) return headSlice;
        carryParts.reverse();
        const firstCarry = carryParts[0];
        const combined =
          headSlice.length > 0
            ? Buffer.concat([headSlice, ...carryParts])
            : carryParts.length === 1 && firstCarry !== undefined
              ? firstCarry
              : Buffer.concat(carryParts);
        carryParts = [];
        return combined;
      };

      while (readEnd > 0) {
        const readStart = Math.max(0, readEnd - chunkBuf.length);
        const bytesToRead = readEnd - readStart;
        let bytesRead = 0;
        while (bytesRead < bytesToRead) {
          const n = readSync(
            fd,
            chunkBuf,
            bytesRead,
            bytesToRead - bytesRead,
            readStart + bytesRead,
          );
          if (n <= 0) break;
          bytesRead += n;
        }
        if (bytesRead === 0) break;

        let segmentEnd = bytesRead;
        if (readEnd === fileSize) {
          endsWithNewline = chunkBuf[bytesRead - 1] === 0x0a;
          if (endsWithNewline) {
            segmentEnd = bytesRead - 1;
            carryHasNewline = true;
          } else {
            carryHasNewline = false;
          }
          carryEndOffset = fileSize;
        }

        while (segmentEnd > 0) {
          const nlIdx = chunkBuf.lastIndexOf(0x0a, segmentEnd - 1);
          if (nlIdx < 0) {
            // Line continues into earlier chunk; copy slice since chunkBuf will be reused.
            carryParts.push(Buffer.from(chunkBuf.subarray(0, segmentEnd)));
            segmentEnd = 0;
            break;
          }

          const headSlice = chunkBuf.subarray(nlIdx + 1, segmentEnd);
          const lineBuf = assembleLineBuffer(headSlice);
          const lineEnd = carryEndOffset;
          const hasNewline = carryHasNewline;

          carryEndOffset = readStart + nlIdx + 1;
          carryHasNewline = true;
          segmentEnd = nlIdx;

          if (processLine(lineBuf, lineEnd, hasNewline)) {
            stoppedEarly = true;
            earliestScannedOffset = readStart + nlIdx + 1;
            if (readStart === 0) {
              // Count remaining lines in the already-read prefix for exact line count.
              // nlIdx >= 0 always terminates a preceding line (including when nlIdx === 0 for a leading empty line).
              const remainingLines =
                countNewlinesInBuffer(chunkBuf, segmentEnd) + 1;
              scannedLines += remainingLines;
              earliestScannedOffset = 0;
              stoppedEarly = false;
            }
            break;
          }
        }

        if (
          stoppedEarly ||
          (readStart === 0 && collectedReverse.length >= this.maxRetainedEvents)
        ) {
          break;
        }

        readEnd = readStart;
      }

      if (
        !stoppedEarly &&
        readEnd === 0 &&
        (carryParts.length > 0 || carryEndOffset > 0)
      ) {
        if (collectedReverse.length < this.maxRetainedEvents) {
          const lineBuf = assembleLineBuffer(Buffer.alloc(0));
          processLine(lineBuf, carryEndOffset, carryHasNewline);
        }
      }
    } finally {
      closeSync(fd);
    }

    const effectiveLastValidEnd = lastValidLineEnd ?? 0;
    try {
      if (hadTrailingCorruption && effectiveLastValidEnd < fileSize) {
        truncateSync(this.filePath, effectiveLastValidEnd);
      } else if (lastLineWasValid && !endsWithNewline) {
        appendFileSync(this.filePath, '\n', 'utf8');
      }
    } catch {
      // Best-effort tail repair on startup.
    }

    for (let i = collectedReverse.length - 1; i >= 0; i -= 1) {
      const record = collectedReverse[i];
      if (record) {
        this.pushRetained(record);
      }
    }

    if (stoppedEarly && earliestScannedOffset > 0) {
      const tailBytesRead = Math.max(1, fileSize - earliestScannedOffset);
      const avgTailLineBytes = tailBytesRead / Math.max(1, scannedLines);
      // Use a conservative bytes-per-line floor so uneven legacy files (short older events + long
      // recent events) never underestimate persistedLineCount and skip startup compaction.
      const conservativeBytesPerLine = Math.max(
        1,
        Math.min(avgTailLineBytes, MIN_ESTIMATED_EVENT_LINE_BYTES),
      );
      const estimatedUnreadLines = Math.max(
        1,
        Math.ceil(earliestScannedOffset / conservativeBytesPerLine),
      );
      this.persistedLineCount = scannedLines + estimatedUnreadLines;
    } else {
      this.persistedLineCount = hadTrailingCorruption
        ? Math.max(0, scannedLines - 1)
        : scannedLines;
    }

    if (this.persistedLineCount > this.compactionWatermark) {
      this.needsCompaction = true;
      this.scheduleFlush();
    }

    return maxSeqOnDisk;
  }

  private async ensureDir(): Promise<void> {
    if (this.dirEnsured) return;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    this.dirEnsured = true;
  }

  private scheduleFlush(delayMs = FLUSH_BATCH_DELAY_MS): void {
    if (this.drainScheduled || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.enqueueDrain();
    }, delayMs);
    this.flushTimer.unref?.();
  }

  private enqueueDrain(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    const runDrain = async (): Promise<void> => {
      let hadError = false;
      try {
        hadError = !(await this.drainPendingWrites());
      } finally {
        this.drainScheduled = false;
        if (this.pendingLines.length > 0 || this.needsCompaction) {
          const delayMs = hadError
            ? Math.min(
                WRITE_RETRY_MAX_DELAY_MS,
                FLUSH_BATCH_DELAY_MS *
                  2 ** Math.min(this.consecutiveWriteErrors, 7),
              )
            : FLUSH_BATCH_DELAY_MS;
          this.scheduleFlush(delayMs);
        }
      }
    };
    this.writeQueue = this.writeQueue.then(runDrain, runDrain);
  }

  private async drainPendingWrites(): Promise<boolean> {
    const shouldCompact =
      this.needsCompaction ||
      this.persistedLineCount + this.pendingLines.length >
        this.compactionWatermark;

    if (shouldCompact) {
      this.pendingLines.length = 0;
      const { content, count } = this.snapshotRetainedJsonl();
      const tmpPath = path.join(
        path.dirname(this.filePath),
        `events.jsonl.${process.pid}.${++compactionTempSeq}.tmp`,
      );
      try {
        await this.ensureDir();
        await writeFile(tmpPath, content, 'utf8');
        await renameWithRetry(tmpPath, this.filePath);
        this.persistedLineCount = count;
        this.needsCompaction = false;
        this.lastWriteError = undefined;
        this.consecutiveWriteErrors = 0;
        return true;
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        this.needsCompaction = true;
        this.consecutiveWriteErrors += 1;
        this.lastWriteError =
          error instanceof Error ? error : new Error(String(error));
        return false;
      }
    }

    if (this.pendingLines.length === 0) return true;

    const batch = this.pendingLines.splice(0);
    const payload = batch.join('');
    try {
      await this.ensureDir();
      await appendFile(this.filePath, payload, 'utf8');
      this.persistedLineCount += batch.length;
      this.lastWriteError = undefined;
      this.consecutiveWriteErrors = 0;
      return true;
    } catch (error) {
      // Restore the failed batch at the head of pendingLines while respecting the
      // pendingLines memory cap. If restoring would exceed maxPendingLines, drop
      // the pending buffer, schedule compaction, and rotate epoch to force 409 resync.
      if (batch.length + this.pendingLines.length > this.maxPendingLines) {
        this.pendingOverflowDrops += batch.length;
        this.handlePendingLinesOverflow();
      } else {
        this.pendingLines = batch.concat(this.pendingLines);
      }
      this.consecutiveWriteErrors += 1;
      this.lastWriteError =
        error instanceof Error ? error : new Error(String(error));
      return false;
    }
  }

  currentCursor(): Cursor {
    return formatCursor(this.seq, this.epoch);
  }

  activeClientCount(): number {
    return this.clients.size;
  }

  getRetainedEvents(): readonly CoreEvent[] {
    const result: CoreEvent[] = [];
    this.forEachRetained((record) => {
      result.push(record.event);
    });
    return result;
  }

  emit(payload: CoreEventPayload, at = new Date().toISOString()): CoreEvent {
    if (this.pendingLines.length >= this.maxPendingLines) {
      this.handlePendingLinesOverflow();
    }
    const nextSeq = ++this.seq;
    const cursor = formatCursor(nextSeq, this.epoch);
    const event: CoreEvent = {
      ...payload,
      cursor,
      at,
    } as CoreEvent;

    this.pushRetained({ seq: nextSeq, cursor, event });

    const line = `${JSON.stringify(event)}\n`;
    this.pendingLines.push(line);
    if (this.pendingLines.length >= MAX_BATCH_LINES) {
      this.enqueueDrain();
    } else {
      this.scheduleFlush();
    }

    const frame = formatSseFrame(event, cursor);
    for (const client of [...this.clients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.detachClient(client);
        continue;
      }
      if (nextSeq <= client.lastSentSeq) continue;
      try {
        client.res.write(frame);
        client.lastSentSeq = nextSeq;
      } catch {
        this.detachClient(client);
      }
    }

    return event;
  }

  /**
   * Fans out a live, high-frequency ephemeral event (e.g. `message.delta`,
   * `worker.occupancy.changed`) to connected SSE clients WITHOUT a `cursor`,
   * WITHOUT advancing the monotonic sequence, writing to `events.jsonl`,
   * or evicting durable events (`message.upsert`, `task.changed`, `swarm.*`) from the replay ring.
   */
  broadcastEphemeral(
    payload: CoreEventPayload,
    at = new Date().toISOString(),
  ): void {
    if (this.clients.size === 0) return;
    const event = {
      ...payload,
      at,
    } as CoreEvent;
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of [...this.clients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.detachClient(client);
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        this.detachClient(client);
      }
    }
  }

  private validateReplayCursor(afterCursor: Cursor): number {
    const parsed = parseCursor(afterCursor);
    if (!parsed.epoch) {
      throw new HttpError(
        409,
        'CURSOR_RESYNC_REQUIRED',
        `Legacy cursor "${afterCursor}" lacks instance epoch; fetch /v1/snapshot to resync.`,
        {
          reason: 'legacy_cursor',
          afterCursor,
          currentCursor: this.currentCursor(),
        },
      );
    }
    if (parsed.epoch !== this.epoch) {
      const reason = this.overflowedEpochs.has(parsed.epoch)
        ? 'buffer_overflow'
        : 'epoch_mismatch';
      throw new HttpError(
        409,
        'CURSOR_RESYNC_REQUIRED',
        `Cursor "${afterCursor}" does not match current instance epoch "${this.epoch}"; fetch /v1/snapshot to resync.`,
        {
          reason,
          afterCursor,
          currentCursor: this.currentCursor(),
        },
      );
    }
    const afterSeq = parsed.seq;
    if (afterSeq < this.minEpochSeq) {
      throw new HttpError(
        409,
        'CURSOR_RESYNC_REQUIRED',
        `Cursor "${afterCursor}" precedes current epoch start "${formatCursor(this.minEpochSeq, this.epoch)}"; fetch /v1/snapshot to resync.`,
        {
          reason: 'epoch_mismatch',
          afterCursor,
          currentCursor: this.currentCursor(),
        },
      );
    }
    if (afterSeq > this.seq) {
      throw new HttpError(
        409,
        'CURSOR_RESYNC_REQUIRED',
        `Cursor "${afterCursor}" is ahead of server cursor "${this.currentCursor()}"; fetch /v1/snapshot to resync.`,
        {
          reason: 'ahead',
          afterCursor,
          currentCursor: this.currentCursor(),
        },
      );
    }
    const earliest = this.earliestRetained();
    if (earliest && earliest.seq > this.minEpochSeq) {
      const earliestRetainedSeq = earliest.seq;
      if (afterSeq < earliestRetainedSeq - 1) {
        throw new HttpError(
          410,
          'CURSOR_EXPIRED',
          `Cursor "${afterCursor}" fell outside retained event window (earliest resumable cursor is "${formatCursor(earliestRetainedSeq - 1, this.epoch)}"); fetch /v1/snapshot to resync.`,
          {
            reason: 'evicted',
            afterCursor,
            earliestCursor: formatCursor(earliestRetainedSeq - 1, this.epoch),
            currentCursor: this.currentCursor(),
          },
        );
      }
    }
    return afterSeq;
  }

  listAfter(afterCursor?: Cursor): readonly CoreEvent[] {
    if (!afterCursor) return [];
    const afterSeq = this.validateReplayCursor(afterCursor);
    const result: CoreEvent[] = [];
    this.forEachRetained((record) => {
      if (record.seq > afterSeq) {
        result.push(record.event);
      }
    });
    return result;
  }

  /**
   * Attaches an HTTP response as an SSE stream.
   * When `afterCursor` is supplied, validates it against the retained window and replays all events strictly after that cursor before live streaming.
   * Rejects stale/legacy/ahead cursors (409) or evicted cursors (410) instead of silently dropping events.
   * When omitted, starts at the live edge.
   */
  attachSseClient(
    res: ServerResponse,
    afterCursor?: Cursor,
    initialEphemeralPayloads?: readonly CoreEventPayload[],
  ): () => void {
    const replayAfterSeq =
      afterCursor !== undefined
        ? this.validateReplayCursor(afterCursor)
        : undefined;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    res.write(`: connected cursor=${this.currentCursor()}\n\n`);

    let lastSentSeq = replayAfterSeq ?? this.seq;

    if (replayAfterSeq !== undefined) {
      this.forEachRetained((record) => {
        if (record.seq <= replayAfterSeq) return;
        res.write(formatSseFrame(record.event, record.cursor));
        lastSentSeq = record.seq;
      });
    }

    if (initialEphemeralPayloads && initialEphemeralPayloads.length > 0) {
      const now = new Date().toISOString();
      for (const payload of initialEphemeralPayloads) {
        if (res.writableEnded || res.destroyed) break;
        const event = {
          ...payload,
          at: now,
        } as CoreEvent;
        try {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        } catch {
          return () => undefined;
        }
      }
    }

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        this.detachClient(client);
        return;
      }
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        this.detachClient(client);
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    const client: SseClient = { res, lastSentSeq, heartbeat };
    this.clients.add(client);

    const cleanup = (): void => {
      this.detachClient(client);
    };
    res.once('close', cleanup);
    res.once('error', cleanup);

    return cleanup;
  }

  private detachClient(client: SseClient): void {
    clearInterval(client.heartbeat);
    this.clients.delete(client);
  }

  async flush(): Promise<void> {
    while (true) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      if (this.pendingLines.length > 0 || this.needsCompaction) {
        this.enqueueDrain();
      }
      await this.writeQueue;
      if (this.lastWriteError) {
        const error = this.lastWriteError;
        this.lastWriteError = undefined;
        throw error;
      }
      if (this.pendingLines.length === 0 && !this.needsCompaction) {
        return;
      }
    }
  }

  closeAll(): void {
    for (const client of [...this.clients]) {
      this.detachClient(client);
      try {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.end();
        }
      } catch {
        // Ignore socket write error on shutdown.
      }
    }
  }
}

interface StoredQueueEventRecord {
  readonly seq: number;
  readonly event: ConversationQueueEvent;
}

interface QueueSseClient {
  readonly res: ServerResponse;
  lastSentSeq: number;
  readonly heartbeat: ReturnType<typeof setInterval>;
}

interface QueueStreamEntry {
  seq: number;
  retained: StoredQueueEventRecord[];
  clients: Set<QueueSseClient>;
}

const QUEUE_CURSOR_REGEX = /^qev-(\d+)$/u;

function parseQueueCursorSequence(cursor: string): number {
  const match = QUEUE_CURSOR_REGEX.exec(cursor.trim());
  if (!match) {
    throw new HttpError(
      400,
      'INVALID_CURSOR',
      `Invalid queue cursor format: "${cursor}".`,
    );
  }
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new HttpError(
      400,
      'INVALID_CURSOR',
      `Invalid queue cursor sequence: "${cursor}".`,
    );
  }
  return seq;
}

function formatQueueCursor(seq: number): Cursor {
  return `qev-${seq}`;
}

function formatQueueSseFrame(event: ConversationQueueEvent): string {
  return `id: ${event.cursor}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Per-conversation SSE event stream for `ConversationQueueEvent` (`queue.changed`)
 * with monotonic cursors, lossless `afterCursor` replay, and heartbeat keep-alive.
 */
export class ConversationQueueEventHub {
  private readonly maxRetainedPerConversation: number;
  private readonly streams = new Map<ConversationId, QueueStreamEntry>();

  constructor(maxRetainedPerConversation = 500) {
    this.maxRetainedPerConversation = maxRetainedPerConversation;
  }

  get streamCount(): number {
    return this.streams.size;
  }

  private getOrCreate(conversationId: ConversationId): QueueStreamEntry {
    let entry = this.streams.get(conversationId);
    if (!entry) {
      entry = { seq: 0, retained: [], clients: new Set() };
      this.streams.set(conversationId, entry);
    }
    return entry;
  }

  currentCursor(conversationId: ConversationId): Cursor {
    const entry = this.streams.get(conversationId);
    return formatQueueCursor(entry?.seq ?? 0);
  }

  emit(
    queue: ConversationQueue,
    at = new Date().toISOString(),
  ): ConversationQueueEvent {
    const entry = this.getOrCreate(queue.conversationId);
    const nextSeq = ++entry.seq;
    const event: ConversationQueueEvent = {
      type: 'queue.changed',
      cursor: formatQueueCursor(nextSeq),
      at,
      queue,
    };

    entry.retained.push({ seq: nextSeq, event });
    if (entry.retained.length > this.maxRetainedPerConversation) {
      entry.retained.shift();
    }

    const frame = formatQueueSseFrame(event);
    for (const client of [...entry.clients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.detachClient(queue.conversationId, entry, client);
        continue;
      }
      if (nextSeq <= client.lastSentSeq) continue;
      try {
        client.res.write(frame);
        client.lastSentSeq = nextSeq;
      } catch {
        this.detachClient(queue.conversationId, entry, client);
      }
    }

    return event;
  }

  attachSseClient(
    conversationId: ConversationId,
    res: ServerResponse,
    afterCursor?: Cursor,
  ): () => void {
    const existing = this.streams.get(conversationId);
    const currentSeq = existing?.seq ?? 0;
    const retained = existing?.retained ?? [];
    let replayAfterSeq: number | undefined;
    if (afterCursor !== undefined) {
      const parsed = parseQueueCursorSequence(afterCursor);
      if (parsed > currentSeq) {
        throw new HttpError(
          409,
          'CURSOR_RESYNC_REQUIRED',
          `Queue cursor "${afterCursor}" is ahead of server cursor "${formatQueueCursor(currentSeq)}".`,
        );
      }
      if (retained.length > 0) {
        const earliest = retained[0].seq;
        if (parsed < earliest - 1) {
          throw new HttpError(
            410,
            'CURSOR_EXPIRED',
            `Queue cursor "${afterCursor}" fell outside retained window.`,
          );
        }
      }
      replayAfterSeq = parsed;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    res.write(`: connected cursor=${formatQueueCursor(currentSeq)}\n\n`);

    let lastSentSeq = replayAfterSeq ?? currentSeq;
    if (replayAfterSeq !== undefined) {
      for (const record of retained) {
        if (record.seq <= replayAfterSeq) continue;
        res.write(formatQueueSseFrame(record.event));
        lastSentSeq = record.seq;
      }
    }

    const entry = existing ?? this.getOrCreate(conversationId);
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        this.detachClient(conversationId, entry, client);
        return;
      }
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        this.detachClient(conversationId, entry, client);
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    const client: QueueSseClient = { res, lastSentSeq, heartbeat };
    entry.clients.add(client);

    const cleanup = (): void => {
      this.detachClient(conversationId, entry, client);
    };
    res.once('close', cleanup);
    res.once('error', cleanup);
    return cleanup;
  }

  private detachClient(
    conversationId: ConversationId,
    entry: QueueStreamEntry,
    client: QueueSseClient,
  ): void {
    clearInterval(client.heartbeat);
    entry.clients.delete(client);
    if (
      entry.clients.size === 0 &&
      entry.retained.length === 0 &&
      entry.seq === 0 &&
      this.streams.get(conversationId) === entry
    ) {
      this.streams.delete(conversationId);
    }
  }

  closeAll(): void {
    for (const [conversationId, entry] of [...this.streams.entries()]) {
      for (const client of [...entry.clients]) {
        this.detachClient(conversationId, entry, client);
        try {
          if (!client.res.writableEnded && !client.res.destroyed) {
            client.res.end();
          }
        } catch {
          // ignore
        }
      }
    }
    this.streams.clear();
  }
}
