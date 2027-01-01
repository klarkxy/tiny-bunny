// The host's fetch is shared with MCP, OAuth, uploads and other services. Only
// gate inference POSTs. A provider here is a network origin, across models and
// sessions. Never use credentials, query strings or model input as queue keys.
function providerOf(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  const request = input instanceof Request ? input : undefined;
  if ((init?.method ?? request?.method)?.toUpperCase() !== 'POST') return;
  const url = URL.parse(request?.url ?? String(input));
  if (
    url &&
    /(?:\/(?:chat\/completions|responses|v1\/messages)|:(?:streamGenerateContent|generateContent))\/?$/i.test(
      url.pathname,
    )
  ) {
    return url.origin;
  }
}

const MAX_CONCURRENT = 4;
const MAX_WAITING = 128;
const IDLE_MS = 10 * 60_000;

function retryAt(response: Response): number {
  const now = Date.now();
  const value = response.headers.get('retry-after')?.trim();
  if (value) {
    const until = /^\d+(?:\.\d+)?$/.test(value)
      ? now + Number(value) * 1000
      : Date.parse(value);
    if (Number.isFinite(until) && until >= now) return until;
  }
  return now + 1000;
}

class ProviderQueue {
  private limit = MAX_CONCURRENT;
  private active = 0;
  private epoch = 0;
  private successes = 0;
  private blockedUntil = 0;
  private timer?: NodeJS.Timeout;
  private readonly waiting = new Set<() => void>();

  acquire(signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    if (this.waiting.size >= MAX_WAITING) {
      throw new Error('Model provider queue is full');
    }
    return new Promise((resolve, reject) => {
      const admit = () => {
        signal.removeEventListener('abort', abort);
        this.active++;
        resolve(this.epoch);
      };
      const abort = () => {
        this.waiting.delete(admit);
        this.drain();
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.waiting.add(admit);
      this.drain();
    });
  }

  private drain() {
    clearTimeout(this.timer);
    for (const admit of this.waiting) {
      if (this.active >= this.limit) break;
      const delay = this.blockedUntil - Date.now();
      if (delay > 0) {
        this.timer = setTimeout(
          () => this.drain(),
          Math.min(delay, 2 ** 31 - 1),
        );
        break;
      }
      this.waiting.delete(admit);
      admit();
    }
  }

  release(
    epoch: number,
    result: 'success' | 'neutral' | 'congestion',
    until = 0,
  ) {
    this.active--;
    // A burst can extend Retry-After, but should halve the window only once.
    this.blockedUntil = Math.max(this.blockedUntil, until);
    if (result === 'congestion') {
      this.successes = 0;
      if (epoch === this.epoch) {
        this.epoch++;
        this.limit = Math.max(1, Math.floor(this.limit / 2));
      }
    } else if (
      result === 'success' &&
      epoch === this.epoch &&
      this.limit < MAX_CONCURRENT &&
      ++this.successes >= Math.max(2, this.limit)
    ) {
      this.limit++;
      this.successes = 0;
    }
    this.drain();
  }
}

export function createProviderGate(transport: typeof fetch = globalThis.fetch) {
  const queues = new Map<string, ProviderQueue>();
  const shutdown = new AbortController();

  const fetchImpl: typeof fetch = async (input, init) => {
    const key = providerOf(input, init);
    if (!key) return transport(input, init);
    const caller =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const idle = new AbortController();
    const signal = AbortSignal.any([
      shutdown.signal,
      idle.signal,
      ...(caller ? [caller] : []),
    ]);
    signal.throwIfAborted();
    const queue = queues.get(key) ?? new ProviderQueue();
    queues.set(key, queue);
    const epoch = await queue.acquire(signal);
    let released = false;
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const timer = setTimeout(() => {
      idle.abort(new DOMException('Model stream stalled', 'TimeoutError'));
    }, IDLE_MS).unref();
    const release = (
      result: 'success' | 'neutral' | 'congestion',
      until = 0,
    ) => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      queue.release(epoch, result, until);
    };
    const aborted = Promise.withResolvers<never>();
    const abort = () => {
      release(idle.signal.aborted ? 'congestion' : 'neutral');
      body?.error(signal.reason);
      void reader?.cancel(signal.reason).catch(() => {});
      aborted.reject(signal.reason);
    };
    try {
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      // Retry policy belongs to the runtime. Dispatch each attempt exactly once.
      const response = await Promise.race([
        aborted.promise,
        transport(input, { ...init, signal }),
      ]);
      signal.throwIfAborted();
      if (!response.ok || !response.body) {
        const busy = [408, 429, 500, 502, 503, 504, 529].includes(
          response.status,
        );
        release(
          busy ? 'congestion' : response.ok ? 'success' : 'neutral',
          busy ? retryAt(response) : 0,
        );
        return response;
      }

      // Keep the permit through EOF, including slow SSE reads. Pull on demand
      // so wrapping a response never buffers an entire completion.
      timer.refresh();
      reader = response.body.getReader();
      const source = reader;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
        },
        async pull(controller) {
          try {
            const chunk = await source.read();
            if (released) return;
            if (chunk.done) {
              release('success');
              controller.close();
            } else {
              timer.refresh();
              controller.enqueue(chunk.value);
            }
          } catch (error) {
            release('congestion');
            controller.error(error);
          }
        },
        cancel(reason) {
          release('neutral');
          return source.cancel(reason);
        },
      });
      return new Response(stream, response);
    } catch (error) {
      release(signal.aborted ? 'neutral' : 'congestion');
      throw error;
    }
  };

  return {
    fetchImpl,
    close() {
      shutdown.abort();
      queues.clear();
    },
  };
}
