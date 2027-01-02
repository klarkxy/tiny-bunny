import { randomBytes, randomUUID } from 'node:crypto';
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  Session,
} from 'electron';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === '127.0.0.1' ||
    lower === 'localhost' ||
    lower === '[::1]' ||
    lower === '::1'
  );
}

export interface PromptUrls {
  readonly origin: string;
  readonly entryUrl: string;
  readonly submitUrl: string;
  readonly cancelUrl: string;
  readonly openExternalUrl: string;
}

export function buildPromptUrls(scheme: string, host: string): PromptUrls {
  const origin = `${scheme}://${host}`;
  return {
    origin,
    entryUrl: `${origin}/entry`,
    submitUrl: `${origin}/submit`,
    cancelUrl: `${origin}/cancel`,
    openExternalUrl: `${origin}/open-external`,
  };
}

export interface PromptDocumentHtmlOptions {
  readonly title: string;
  readonly nonce: string;
  readonly scheme: string;
  readonly host: string;
  readonly styles?: string;
  readonly bodyHtml: string;
  readonly script: string;
}

const PROMPT_SCHEME_RE = /^[a-z][a-z0-9+.-]*$/iu;
const PROMPT_HOST_RE = /^[a-z0-9.-]+$/iu;
const PROMPT_NONCE_RE = /^[A-Za-z0-9+/=_-]+$/u;

export function buildPromptDocumentHtml(
  options: PromptDocumentHtmlOptions,
): string {
  if (!PROMPT_SCHEME_RE.test(options.scheme)) {
    throw new RangeError(`Invalid prompt scheme: ${options.scheme}`);
  }
  if (!PROMPT_HOST_RE.test(options.host)) {
    throw new RangeError(`Invalid prompt host: ${options.host}`);
  }
  if (!PROMPT_NONCE_RE.test(options.nonce)) {
    throw new RangeError('Invalid prompt nonce');
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${options.nonce}'; connect-src ${options.scheme}://${options.host};" />
  <title>${escapeHtml(options.title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --paper: light-dark(#faf7f4, #161317);
      --surface: light-dark(#ffffff, #1f1a20);
      --alt: light-dark(#f3ece7, #282129);
      --line: light-dark(#e6dce0, #3e333c);
      --ink: light-dark(#2b2127, #f1e9ed);
      --muted: light-dark(#74636e, #bdaab6);
      --rose: light-dark(#a83862, #e58aaa);
      --on: light-dark(#ffffff, #3f001c);
      font: 13.5px/1.55 'Noto Sans SC', 'Microsoft YaHei UI', 'PingFang SC', sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--paper);
      color: var(--ink);
      padding: 18px 20px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      user-select: none;
    }
    h1 { font-size: 16px; font-weight: 600; }
    .err { color: var(--rose); font-size: 12px; min-height: 18px; }
    .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
    button {
      border: 1px solid var(--line);
      background: var(--surface);
      color: var(--ink);
      border-radius: 9px;
      padding: 7px 14px;
      font-size: 13px;
      cursor: pointer;
    }
    button:hover { background: var(--alt); }
    button.primary {
      background: var(--rose);
      border-color: var(--rose);
      color: var(--on);
      font-weight: 600;
    }
    button.primary:disabled { opacity: 0.45; cursor: default; }
${options.styles ?? ''}
  </style>
</head>
<body>
${options.bodyHtml}
  <script nonce="${options.nonce}">
${options.script}
  </script>
</body>
</html>`;
}

export type PromptSubmitResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string; readonly status?: number };

export interface IsolatedPromptSessionLike {
  readonly protocol: {
    handle(
      scheme: string,
      handler: (request: Request) => Response | Promise<Response>,
    ): void;
    unhandle(scheme: string): void;
  };
  clearStorageData(): Promise<void>;
}

export interface IsolatedPromptNavigationEventLike {
  preventDefault(): void;
}

export interface IsolatedPromptWindowLike {
  isDestroyed(): boolean;
  close(): void;
  show(): void;
  focus(): void;
  loadURL(url: string): Promise<void>;
  once(event: 'ready-to-show' | 'closed', listener: () => void): unknown;
  readonly webContents: {
    setWindowOpenHandler(handler: () => { action: 'deny' }): void;
    on(
      event: 'will-navigate' | 'will-redirect',
      listener: (event: IsolatedPromptNavigationEventLike, url: string) => void,
    ): unknown;
  };
}

export interface IsolatedPromptRuntime {
  fromPartition(
    partition: string,
    options: { cache: boolean },
  ): IsolatedPromptSessionLike;
  createWindow(
    options: BrowserWindowConstructorOptions,
    promptSession: IsolatedPromptSessionLike,
  ): IsolatedPromptWindowLike;
}

async function loadElectronPromptRuntime(): Promise<IsolatedPromptRuntime> {
  const { BrowserWindow: ElectronBrowserWindow, session } = await import(
    'electron'
  );
  return {
    fromPartition: (partition, opts) => session.fromPartition(partition, opts),
    createWindow: (windowOptions, promptSession) =>
      new ElectronBrowserWindow({
        ...windowOptions,
        webPreferences: {
          ...windowOptions.webPreferences,
          session: promptSession as Session,
        },
      }),
  };
}

export interface OpenIsolatedPromptWindowOptions<T> {
  readonly parent: BrowserWindow | null;
  readonly scheme: string;
  readonly host: string;
  readonly partitionPrefix: string;
  readonly width: number;
  readonly height: number;
  readonly title: string;
  readonly cancelValue: T;
  readonly buildHtml: (nonce: string) => string;
  readonly onSubmit: (
    payload: unknown,
  ) => PromptSubmitResult<T> | Promise<PromptSubmitResult<T>>;
  readonly onOpenExternal?: () => Response | Promise<Response>;
  readonly invalidJsonMessage?: string;
  readonly fallbackSubmitError?: string;
  readonly runtime?: IsolatedPromptRuntime;
}

export async function openIsolatedPromptWindow<T>(
  options: OpenIsolatedPromptWindowOptions<T>,
): Promise<T> {
  const urls = buildPromptUrls(options.scheme, options.host);
  const nonce = randomBytes(24).toString('hex');
  const html = options.buildHtml(nonce);
  const runtime = options.runtime ?? (await loadElectronPromptRuntime());
  const partition = `temp:${options.partitionPrefix}-${randomUUID()}`;
  const promptSession = runtime.fromPartition(partition, { cache: false });

  return new Promise<T>((resolve) => {
    let settled = false;
    let win: IsolatedPromptWindowLike | null = null;

    const cleanupAndResolve = (value: T) => {
      if (settled) return;
      settled = true;
      try {
        promptSession.protocol.unhandle(options.scheme);
      } catch {
        // Ignore if already unmounted.
      }
      void promptSession.clearStorageData().catch(() => undefined);
      if (win && !win.isDestroyed()) {
        try {
          win.close();
        } catch {
          // Ignore close error.
        }
      }
      win = null;
      resolve(value);
    };

    promptSession.protocol.handle(options.scheme, async (request) => {
      const url = request.url;
      if (request.method === 'GET' && url === urls.entryUrl) {
        return new Response(html, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }

      if (request.headers.get('x-prompt-nonce') !== nonce) {
        return new Response('Forbidden', { status: 403 });
      }

      if (
        request.method === 'POST' &&
        url === urls.openExternalUrl &&
        options.onOpenExternal
      ) {
        return await options.onOpenExternal();
      }

      if (request.method === 'POST' && url === urls.cancelUrl) {
        queueMicrotask(() => cleanupAndResolve(options.cancelValue));
        return new Response('cancelled', { status: 200 });
      }

      if (request.method === 'POST' && url === urls.submitUrl) {
        let parsed: unknown;
        try {
          parsed = await request.json();
        } catch (err) {
          return new Response(
            options.invalidJsonMessage ??
              (err instanceof Error
                ? err.message
                : (options.fallbackSubmitError ?? '请求格式无效，请重试。')),
            { status: 400 },
          );
        }
        try {
          const result = await options.onSubmit(parsed);
          if (!result.ok) {
            return new Response(result.error, {
              status: result.status ?? 400,
            });
          }
          queueMicrotask(() => cleanupAndResolve(result.value));
          return new Response('ok', { status: 200 });
        } catch (err) {
          return new Response(
            err instanceof Error
              ? err.message
              : (options.fallbackSubmitError ?? '请求格式无效，请重试。'),
            { status: 400 },
          );
        }
      }

      return new Response('Not Found', { status: 404 });
    });

    const hasLiveParent = Boolean(
      options.parent && !options.parent.isDestroyed(),
    );
    win = runtime.createWindow(
      {
        width: options.width,
        height: options.height,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        modal: hasLiveParent,
        parent: hasLiveParent && options.parent ? options.parent : undefined,
        title: options.title,
        autoHideMenuBar: true,
        show: false,
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          spellcheck: false,
        },
      },
      promptSession,
    );

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (targetUrl !== urls.entryUrl) {
        event.preventDefault();
      }
    });
    win.webContents.on('will-redirect', (event, targetUrl) => {
      if (targetUrl !== urls.entryUrl) {
        event.preventDefault();
      }
    });

    win.once('ready-to-show', () => {
      if (win && !win.isDestroyed()) {
        win.show();
        win.focus();
      }
    });
    win.once('closed', () => {
      cleanupAndResolve(options.cancelValue);
    });

    void win.loadURL(urls.entryUrl).catch(() => {
      cleanupAndResolve(options.cancelValue);
    });
  });
}

export interface SingleUseTtlStoreOptions {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly now?: () => number;
}

interface StoredTtlEntry<T> {
  readonly value: T;
  readonly expiresAtMs: number;
}

/**
 * Bounded single-use TTL store for short-lived main-process prompt handles.
 *
 * Security invariants:
 * - Expired entries are pruned before writes and lookups.
 * - Lookups atomically delete the handle regardless of outcome (single-use).
 * - Capacity is capped by evicting the oldest inserted keys first.
 */
export class SingleUseTtlStore<T> {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, StoredTtlEntry<T>>();

  constructor(options: SingleUseTtlStoreOptions) {
    this.ttlMs = options.ttlMs;
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries));
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  private evictOverflow(): void {
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  prune(now = this.now()): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAtMs <= now) {
        this.entries.delete(id);
      }
    }
    this.evictOverflow();
  }

  set(key: string, value: T, now = this.now()): number {
    this.prune(now);
    const expiresAtMs = now + this.ttlMs;
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAtMs });
    this.evictOverflow();
    return expiresAtMs;
  }

  consume(key: string, now = this.now()): T | undefined {
    this.prune(now);
    const entry = this.entries.get(key);
    this.entries.delete(key);
    return entry?.value;
  }

  deleteWhere(predicate: (value: T, key: string) => boolean): number {
    let deleted = 0;
    for (const [id, entry] of this.entries) {
      if (predicate(entry.value, id)) {
        this.entries.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }

  clear(): void {
    this.entries.clear();
  }
}
