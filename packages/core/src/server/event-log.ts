import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import type { CoreEvent, Cursor } from '@tiny-bunny/shared-contract';

import { HttpError } from './validation.js';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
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
const MAX_RETAINED_EVENTS = 2_000;
const HEARTBEAT_INTERVAL_MS = 15_000;

export function parseCursorSequence(cursor: string): number {
  const match = CURSOR_REGEX.exec(cursor.trim());
  if (!match) {
    throw new HttpError(400, 'INVALID_CURSOR', `Invalid cursor format: "${cursor}".`);
  }
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new HttpError(400, 'INVALID_CURSOR', `Invalid cursor sequence: "${cursor}".`);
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
  private readonly retained: StoredEventRecord[] = [];
  private readonly clients = new Set<SseClient>();
  private seq = 0;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'events.jsonl');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) return;
    const raw = readFileSync(this.filePath, 'utf8');
    const lines = raw.split(/\r?\n/u);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = JSON.parse(trimmed) as CoreEvent;
        if (!event || typeof event !== 'object' || typeof event.cursor !== 'string') continue;
        const match = CURSOR_REGEX.exec(event.cursor);
        if (!match) continue;
        const eventSeq = Number(match[1]);
        if (!Number.isSafeInteger(eventSeq) || eventSeq <= 0) continue;
        if (eventSeq > this.seq) this.seq = eventSeq;
        this.retained.push({ seq: eventSeq, event });
      } catch {
        // Ignore truncated trailing line on restart recovery.
      }
    }
    if (this.retained.length > MAX_RETAINED_EVENTS) {
      this.retained.splice(0, this.retained.length - MAX_RETAINED_EVENTS);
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
    if (this.retained.length > MAX_RETAINED_EVENTS) {
      this.retained.shift();
    }

    const line = `${JSON.stringify(event)}\n`;
    const runWrite = async (): Promise<void> => {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, line, 'utf8');
    };
    const queued = this.writeQueue.then(runWrite, runWrite);
    this.writeQueue = queued.catch(() => undefined);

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

  listAfter(afterCursor?: Cursor): readonly CoreEvent[] {
    if (!afterCursor) return [];
    const afterSeq = parseCursorSequence(afterCursor);
    return this.retained.filter((record) => record.seq > afterSeq).map((record) => record.event);
  }

  /**
   * Attaches an HTTP response as an SSE stream.
   * When `afterCursor` is supplied, replays all retained events strictly after that cursor before live streaming.
   * When omitted, starts at the live edge.
   */
  attachSseClient(res: ServerResponse, afterCursor?: Cursor): () => void {
    const replayAfterSeq = afterCursor !== undefined ? parseCursorSequence(afterCursor) : undefined;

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
