import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  truncateSync,
} from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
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
  readonly event: CoreEvent;
}

interface SseClient {
  readonly res: ServerResponse;
  lastSentSeq: number;
  readonly heartbeat: ReturnType<typeof setInterval>;
}

const CURSOR_REGEX = /^ev-(\d+)$/u;
const DEFAULT_MAX_RETAINED_EVENTS = 2_000;
const HEARTBEAT_INTERVAL_MS = 15_000;

export interface CoreEventLogOptions {
  readonly maxRetainedEvents?: number;
}

export function parseCursorSequence(cursor: string): number {
  const match = CURSOR_REGEX.exec(cursor.trim());
  if (!match) {
    throw new HttpError(
      400,
      'INVALID_CURSOR',
      `Invalid cursor format: "${cursor}".`,
    );
  }
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new HttpError(
      400,
      'INVALID_CURSOR',
      `Invalid cursor sequence: "${cursor}".`,
    );
  }
  return seq;
}

export function formatCursor(seq: number): Cursor {
  return `ev-${seq}`;
}

function formatSseFrame(event: CoreEvent): string {
  return `id: ${event.cursor}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Monotonic cursor-indexed event log with lossless `afterCursor` replay and live SSE fan-out.
 * Persisted as append-only JSONL under `<dataDir>/events.jsonl` so cursors remain monotonic across restarts.
 */
export class CoreEventLog {
  readonly filePath: string;
  private readonly maxRetainedEvents: number;
  private readonly retained: StoredEventRecord[] = [];
  private readonly clients = new Set<SseClient>();
  private seq = 0;
  private writeQueue: Promise<void> = Promise.resolve();
  private lastWriteError: Error | undefined;

  constructor(dataDir: string, options: CoreEventLogOptions = {}) {
    this.filePath = path.join(dataDir, 'events.jsonl');
    this.maxRetainedEvents =
      typeof options.maxRetainedEvents === 'number' &&
      Number.isInteger(options.maxRetainedEvents) &&
      options.maxRetainedEvents > 0
        ? options.maxRetainedEvents
        : DEFAULT_MAX_RETAINED_EVENTS;
    this.loadFromDisk();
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
      const trimmed = rawBuf
        .subarray(offset, nlIdx >= 0 ? nlIdx : rawBuf.length)
        .toString('utf8')
        .trim();
      const isLastLine = nlIdx < 0 || lineEnd === rawBuf.length;

      if (!trimmed) {
        if (nlIdx >= 0) lastValidLineEnd = lineEnd;
        offset = lineEnd;
        continue;
      }

      try {
        const event = JSON.parse(trimmed) as CoreEvent;
        const match =
          event && typeof event === 'object' && typeof event.cursor === 'string'
            ? CURSOR_REGEX.exec(event.cursor)
            : null;
        const eventSeq = match ? Number(match[1]) : NaN;
        if (Number.isSafeInteger(eventSeq) && eventSeq > 0) {
          if (eventSeq > this.seq) this.seq = eventSeq;
          this.retained.push({ seq: eventSeq, event });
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

    try {
      if (hadTrailingCorruption && lastValidLineEnd < rawBuf.length) {
        truncateSync(this.filePath, lastValidLineEnd);
      } else if (lastLineWasValid && rawBuf[rawBuf.length - 1] !== 0x0a) {
        appendFileSync(this.filePath, '\n', 'utf8');
      }
    } catch {
      // Best-effort tail repair on startup.
    }

    if (this.retained.length > this.maxRetainedEvents) {
      this.retained.splice(0, this.retained.length - this.maxRetainedEvents);
    }
  }

  currentCursor(): Cursor {
    return formatCursor(this.seq);
  }

  activeClientCount(): number {
    return this.clients.size;
  }

  emit(payload: CoreEventPayload, at = new Date().toISOString()): CoreEvent {
    const nextSeq = ++this.seq;
    const event: CoreEvent = {
      ...payload,
      cursor: formatCursor(nextSeq),
      at,
    } as CoreEvent;

    this.retained.push({ seq: nextSeq, event });
    if (this.retained.length > this.maxRetainedEvents) {
      this.retained.shift();
    }

    const line = `${JSON.stringify(event)}\n`;
    const runWrite = async (): Promise<void> => {
      try {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        await appendFile(this.filePath, line, 'utf8');
      } catch (error) {
        this.lastWriteError =
          error instanceof Error ? error : new Error(String(error));
      }
    };
    this.writeQueue = this.writeQueue.then(runWrite, runWrite);

    const frame = formatSseFrame(event);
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

  private validateReplayCursor(afterCursor: Cursor): number {
    const afterSeq = parseCursorSequence(afterCursor);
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
    if (this.retained.length > 0) {
      const earliestRetainedSeq = this.retained[0].seq;
      if (afterSeq < earliestRetainedSeq - 1) {
        throw new HttpError(
          410,
          'CURSOR_EXPIRED',
          `Cursor "${afterCursor}" fell outside retained event window (earliest resumable cursor is "${formatCursor(earliestRetainedSeq - 1)}"); fetch /v1/snapshot to resync.`,
          {
            reason: 'evicted',
            afterCursor,
            earliestCursor: formatCursor(earliestRetainedSeq - 1),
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
    return this.retained
      .filter((record) => record.seq > afterSeq)
      .map((record) => record.event);
  }

  /**
   * Attaches an HTTP response as an SSE stream.
   * When `afterCursor` is supplied, validates it against the retained window and replays all events strictly after that cursor before live streaming.
   * Rejects ahead-of-head (409) or evicted (410) cursors instead of silently dropping events.
   * When omitted, starts at the live edge.
   */
  attachSseClient(res: ServerResponse, afterCursor?: Cursor): () => void {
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
      for (const record of this.retained) {
        if (record.seq <= replayAfterSeq) continue;
        res.write(formatSseFrame(record.event));
        lastSentSeq = record.seq;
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
    await this.writeQueue;
    if (this.lastWriteError) {
      const error = this.lastWriteError;
      this.lastWriteError = undefined;
      throw error;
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

export function ensureEventLogDirSync(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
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
  private readonly streams = new Map<
    ConversationId,
    {
      seq: number;
      retained: StoredQueueEventRecord[];
      clients: Set<QueueSseClient>;
    }
  >();

  constructor(maxRetainedPerConversation = 500) {
    this.maxRetainedPerConversation = maxRetainedPerConversation;
  }

  private getOrCreate(conversationId: ConversationId) {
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
        this.detachClient(entry.clients, client);
        continue;
      }
      if (nextSeq <= client.lastSentSeq) continue;
      try {
        client.res.write(frame);
        client.lastSentSeq = nextSeq;
      } catch {
        this.detachClient(entry.clients, client);
      }
    }

    return event;
  }

  attachSseClient(
    conversationId: ConversationId,
    res: ServerResponse,
    afterCursor?: Cursor,
  ): () => void {
    const entry = this.getOrCreate(conversationId);
    let replayAfterSeq: number | undefined;
    if (afterCursor !== undefined) {
      const parsed = parseQueueCursorSequence(afterCursor);
      if (parsed > entry.seq) {
        throw new HttpError(
          409,
          'CURSOR_RESYNC_REQUIRED',
          `Queue cursor "${afterCursor}" is ahead of server cursor "${formatQueueCursor(entry.seq)}".`,
        );
      }
      if (entry.retained.length > 0) {
        const earliest = entry.retained[0].seq;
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
    res.write(`: connected cursor=${formatQueueCursor(entry.seq)}\n\n`);

    let lastSentSeq = replayAfterSeq ?? entry.seq;
    if (replayAfterSeq !== undefined) {
      for (const record of entry.retained) {
        if (record.seq <= replayAfterSeq) continue;
        res.write(formatQueueSseFrame(record.event));
        lastSentSeq = record.seq;
      }
    }

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        this.detachClient(entry.clients, client);
        return;
      }
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        this.detachClient(entry.clients, client);
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    const client: QueueSseClient = { res, lastSentSeq, heartbeat };
    entry.clients.add(client);

    const cleanup = (): void => {
      this.detachClient(entry.clients, client);
    };
    res.once('close', cleanup);
    res.once('error', cleanup);
    return cleanup;
  }

  private detachClient(
    clients: Set<QueueSseClient>,
    client: QueueSseClient,
  ): void {
    clearInterval(client.heartbeat);
    clients.delete(client);
  }

  closeAll(): void {
    for (const entry of this.streams.values()) {
      for (const client of [...entry.clients]) {
        this.detachClient(entry.clients, client);
        try {
          if (!client.res.writableEnded && !client.res.destroyed) {
            client.res.end();
          }
        } catch {
          // ignore
        }
      }
    }
  }
}
