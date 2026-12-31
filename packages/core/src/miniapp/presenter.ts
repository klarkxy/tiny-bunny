import type { ServerResponse } from 'node:http';
import type { CreateLocalRuntimeHostOptions } from '@mavis/local-runtime-v2/process-local';
import type { MiniAppPresenterSignal } from '@tiny-bunny/core-contract';

export type UpstreamMiniAppPresenter = NonNullable<
  CreateLocalRuntimeHostOptions['miniAppSurface']
>;

export interface MiniAppPresenterOpenResult {
  readonly viewToken?: string;
  readonly generation?: string;
}

export interface TinyBunnyMiniAppPresenterOptions {
  /**
   * Invoked when the upstream Agent `miniapp` tool requests opening a plugin surface.
   * Should activate (or reuse) the MiniApp and return a one-time `viewToken` + `generation`.
   */
  readonly onOpen: (input: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly signal?: AbortSignal;
  }) => Promise<MiniAppPresenterOpenResult>;
  /**
   * Invoked when the upstream Agent `miniapp` tool stops/closes a plugin surface.
   */
  readonly onClose: (input: { readonly pluginId: string }) => Promise<void>;
  /** Optional SSE heartbeat interval in ms (default 15,000). */
  readonly heartbeatIntervalMs?: number;
}

interface SignalSseClient {
  readonly res: ServerResponse;
  readonly heartbeat: ReturnType<typeof setInterval>;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;

function formatSignalSseFrame(signal: MiniAppPresenterSignal): string {
  return `data: ${JSON.stringify(signal)}\n\n`;
}

/**
 * Implements upstream `MiniAppPresenter` (`open` / `close`) and owns the Main-process-only
 * SSE signal stream (`GET /v1/miniapps/signals`).
 *
 * Security boundary: signals may carry one-time `viewToken`s and MUST ONLY be delivered
 * over the authenticated Main-only `/v1/miniapps/signals` stream—never via `/v1/events`
 * or `ShellState`.
 */
export class TinyBunnyMiniAppPresenter implements UpstreamMiniAppPresenter {
  private readonly onOpen: TinyBunnyMiniAppPresenterOptions['onOpen'];
  private readonly onClose: TinyBunnyMiniAppPresenterOptions['onClose'];
  private readonly heartbeatIntervalMs: number;
  private readonly sseClients = new Set<SignalSseClient>();
  private readonly listeners = new Set<
    (signal: MiniAppPresenterSignal) => void
  >();

  constructor(options: TinyBunnyMiniAppPresenterOptions) {
    this.onOpen = options.onOpen;
    this.onClose = options.onClose;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  }

  activeClientCount(): number {
    return this.sseClients.size;
  }

  subscribe(listener: (signal: MiniAppPresenterSignal) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  attachSignalClient(res: ServerResponse): () => void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.flushHeaders?.();
    res.write(`: miniapp-signals connected ${Date.now()}\n\n`);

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
    }, this.heartbeatIntervalMs);
    heartbeat.unref?.();

    const client: SignalSseClient = { res, heartbeat };
    this.sseClients.add(client);

    const cleanup = (): void => {
      this.detachClient(client);
    };
    res.once('close', cleanup);
    res.once('error', cleanup);
    return cleanup;
  }

  emitSignal(signal: MiniAppPresenterSignal): void {
    const frame = formatSignalSseFrame(signal);
    for (const client of [...this.sseClients]) {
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
    for (const listener of [...this.listeners]) {
      try {
        listener(signal);
      } catch {
        // Ignore observer errors so presenter delivery stays isolated.
      }
    }
  }

  async open(input: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    input.signal?.throwIfAborted();
    const opened = await this.onOpen(input);
    input.signal?.throwIfAborted();
    this.emitSignal({
      kind: 'open',
      appId: input.pluginId,
      sessionId: input.sessionId,
      ...(opened.viewToken ? { viewToken: opened.viewToken } : {}),
      ...(opened.generation ? { generation: opened.generation } : {}),
      at: new Date().toISOString(),
    });
  }

  async close(input: { readonly pluginId: string }): Promise<void> {
    await this.onClose(input);
    this.emitSignal({
      kind: 'close',
      appId: input.pluginId,
      at: new Date().toISOString(),
    });
  }

  notifyClose(
    appId: string,
    options?: { readonly clearStorage?: boolean },
  ): void {
    this.emitSignal({
      kind: 'close',
      appId,
      ...(options?.clearStorage ? { clearStorage: true } : {}),
      at: new Date().toISOString(),
    });
  }

  notifyGenerationChanged(input: {
    readonly appId: string;
    readonly generation?: string;
  }): void {
    this.emitSignal({
      kind: 'generation.changed',
      appId: input.appId,
      ...(input.generation ? { generation: input.generation } : {}),
      at: new Date().toISOString(),
    });
  }

  closeAll(): void {
    for (const client of [...this.sseClients]) {
      this.detachClient(client);
      try {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.end();
        }
      } catch {
        // Ignore socket close errors on shutdown.
      }
    }
  }

  private detachClient(client: SignalSseClient): void {
    clearInterval(client.heartbeat);
    this.sseClients.delete(client);
  }
}
