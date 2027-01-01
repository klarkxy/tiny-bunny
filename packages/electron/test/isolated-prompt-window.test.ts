import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BrowserWindowConstructorOptions } from 'electron';

import {
  buildPromptDocumentHtml,
  buildPromptUrls,
  escapeHtml,
  hasControlChars,
  type IsolatedPromptNavigationEventLike,
  type IsolatedPromptRuntime,
  type IsolatedPromptSessionLike,
  type IsolatedPromptWindowLike,
  isLoopbackHost,
  openIsolatedPromptWindow,
  SingleUseTtlStore,
  safeInlineJson,
} from '../src/isolated-prompt-window.ts';

interface FakePromptHarness {
  readonly runtime: IsolatedPromptRuntime;
  readonly partitions: Array<{
    readonly partition: string;
    readonly options: { cache: boolean };
  }>;
  readonly unhandledSchemes: string[];
  readonly clearStorageCalls: number[];
  readonly windowOptions: BrowserWindowConstructorOptions[];
  readonly loadedUrls: string[];
  closeCount: number;
  showCount: number;
  focusCount: number;
  getHandler(
    scheme: string,
  ): ((request: Request) => Response | Promise<Response>) | undefined;
  getWindowOpenHandler(): (() => { action: 'deny' }) | undefined;
  emitWindowEvent(event: 'ready-to-show' | 'closed'): void;
  emitNavigation(
    event: 'will-navigate' | 'will-redirect',
    targetUrl: string,
  ): boolean;
}

function createFakePromptHarness(options?: {
  readonly failLoadUrl?: boolean;
}): FakePromptHarness {
  const partitions: Array<{
    readonly partition: string;
    readonly options: { cache: boolean };
  }> = [];
  const handlers = new Map<
    string,
    (request: Request) => Response | Promise<Response>
  >();
  const unhandledSchemes: string[] = [];
  const clearStorageCalls: number[] = [];
  const windowOptions: BrowserWindowConstructorOptions[] = [];
  const loadedUrls: string[] = [];
  const windowListeners = new Map<string, Array<() => void>>();
  const navListeners = new Map<
    string,
    Array<(event: IsolatedPromptNavigationEventLike, url: string) => void>
  >();
  let windowOpenHandler: (() => { action: 'deny' }) | undefined;
  let destroyed = false;

  const harness: FakePromptHarness = {
    partitions,
    unhandledSchemes,
    clearStorageCalls,
    windowOptions,
    loadedUrls,
    closeCount: 0,
    showCount: 0,
    focusCount: 0,
    getHandler: (scheme) => handlers.get(scheme),
    getWindowOpenHandler: () => windowOpenHandler,
    emitWindowEvent: (event) => {
      const listeners = windowListeners.get(event) ?? [];
      windowListeners.delete(event);
      for (const listener of listeners) {
        listener();
      }
    },
    emitNavigation: (event, targetUrl) => {
      let prevented = false;
      const navEvent: IsolatedPromptNavigationEventLike = {
        preventDefault() {
          prevented = true;
        },
      };
      for (const listener of navListeners.get(event) ?? []) {
        listener(navEvent, targetUrl);
      }
      return prevented;
    },
    runtime: {
      fromPartition(partition, opts): IsolatedPromptSessionLike {
        partitions.push({ partition, options: opts });
        return {
          protocol: {
            handle(scheme, handler) {
              handlers.set(scheme, handler);
            },
            unhandle(scheme) {
              unhandledSchemes.push(scheme);
              handlers.delete(scheme);
            },
          },
          async clearStorageData() {
            clearStorageCalls.push(Date.now());
          },
        };
      },
      createWindow(winOpts): IsolatedPromptWindowLike {
        windowOptions.push(winOpts);
        return {
          isDestroyed: () => destroyed,
          close() {
            harness.closeCount += 1;
            destroyed = true;
            harness.emitWindowEvent('closed');
          },
          show() {
            harness.showCount += 1;
          },
          focus() {
            harness.focusCount += 1;
          },
          async loadURL(url) {
            loadedUrls.push(url);
            if (options?.failLoadUrl) {
              throw new Error('load failed');
            }
          },
          once(event, listener) {
            const list = windowListeners.get(event) ?? [];
            list.push(listener);
            windowListeners.set(event, list);
          },
          webContents: {
            setWindowOpenHandler(handler) {
              windowOpenHandler = handler;
            },
            on(event, listener) {
              const list = navListeners.get(event) ?? [];
              list.push(listener);
              navListeners.set(event, list);
            },
          },
        };
      },
    },
  };

  return harness;
}

describe('isolated-prompt-window helpers', () => {
  it('escapes HTML special characters safely', () => {
    assert.equal(
      escapeHtml(`<script attr="x" & 'y'>`),
      '&lt;script attr=&quot;x&quot; &amp; &#39;y&#39;&gt;',
    );
    assert.equal(escapeHtml('plain text 123'), 'plain text 123');
  });

  it('serializes safe inline JSON without closing script tags or line separators', () => {
    const raw = { html: '</script><tag>\u2028\u2029' };
    const serialized = safeInlineJson(raw);
    assert.ok(!serialized.includes('</script>'));
    assert.ok(!serialized.includes('<'));
    assert.ok(!serialized.includes('>'));
    assert.ok(!serialized.includes('\u2028'));
    assert.ok(!serialized.includes('\u2029'));
    assert.deepEqual(JSON.parse(serialized), raw);
  });

  it('detects ASCII control characters accurately', () => {
    assert.equal(hasControlChars('normal-value_123'), false);
    assert.equal(hasControlChars('中文内容'), false);
    assert.equal(hasControlChars('line1\nline2'), true);
    assert.equal(hasControlChars('has\rreturn'), true);
    assert.equal(hasControlChars('has\u0000null'), true);
    assert.equal(hasControlChars('has\u007fdel'), true);
  });

  it('identifies loopback hostnames case-insensitively', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('LOCALHOST'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('127.0.0.2'), false);
    assert.equal(isLoopbackHost('example.com'), false);
  });

  it('builds consistent prompt URLs and CSP-hardened HTML document shell', () => {
    const urls = buildPromptUrls('tiny-bunny-prompt', 'prompt');
    assert.deepEqual(urls, {
      origin: 'tiny-bunny-prompt://prompt',
      entryUrl: 'tiny-bunny-prompt://prompt/entry',
      submitUrl: 'tiny-bunny-prompt://prompt/submit',
      cancelUrl: 'tiny-bunny-prompt://prompt/cancel',
      openExternalUrl: 'tiny-bunny-prompt://prompt/open-external',
    });

    const html = buildPromptDocumentHtml({
      title: 'Test <Prompt> & "Quote"',
      nonce: 'abc123',
      scheme: 'tiny-bunny-prompt',
      host: 'prompt',
      styles: '    .custom { color: red; }',
      bodyHtml: '  <h1>Hello</h1>',
      script: '    console.log(1);',
    });
    assert.ok(html.startsWith('<!doctype html>'));
    assert.ok(
      html.includes(
        `content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-abc123'; connect-src tiny-bunny-prompt://prompt;"`,
      ),
    );
    assert.ok(
      html.includes(
        '<title>Test &lt;Prompt&gt; &amp; &quot;Quote&quot;</title>',
      ),
    );
    assert.ok(html.includes('color-scheme: light dark;'));
    assert.ok(html.includes('.custom { color: red; }'));
    assert.ok(html.includes('<h1>Hello</h1>'));
    assert.ok(html.includes('<script nonce="abc123">'));
  });

  it('rejects malformed scheme, host, or nonce in buildPromptDocumentHtml', () => {
    const base = {
      title: 'Test',
      nonce: 'abc123',
      scheme: 'tiny-bunny-prompt',
      host: 'prompt',
      bodyHtml: '<h1>Hello</h1>',
      script: 'console.log(1);',
    };
    assert.throws(
      () => buildPromptDocumentHtml({ ...base, scheme: 'bad scheme;' }),
      RangeError,
    );
    assert.throws(
      () => buildPromptDocumentHtml({ ...base, scheme: '1invalid' }),
      RangeError,
    );
    assert.throws(
      () => buildPromptDocumentHtml({ ...base, host: 'prompt; script-src *' }),
      RangeError,
    );
    assert.throws(
      () => buildPromptDocumentHtml({ ...base, nonce: 'abc"><script>' }),
      RangeError,
    );
    assert.throws(
      () => buildPromptDocumentHtml({ ...base, nonce: '' }),
      RangeError,
    );
  });
});

describe('SingleUseTtlStore', () => {
  it('enforces single-use atomic delete-on-lookup and TTL expiry', () => {
    let now = 1_000;
    const store = new SingleUseTtlStore<string>({
      ttlMs: 500,
      maxEntries: 4,
      now: () => now,
    });

    const expiresAt = store.set('tok-1', 'secret-1');
    assert.equal(expiresAt, 1_500);
    assert.equal(store.size, 1);

    // First lookup succeeds and deletes immediately.
    assert.equal(store.consume('tok-1'), 'secret-1');
    assert.equal(store.size, 0);
    // Replay returns undefined.
    assert.equal(store.consume('tok-1'), undefined);

    // Expiry boundary: entry expires when now >= expiresAtMs.
    store.set('tok-2', 'secret-2');
    now = 1_499;
    assert.equal(store.consume('tok-2'), 'secret-2');

    store.set('tok-3', 'secret-3');
    now = 1_999; // expiresAtMs was 1_499 + 500 = 1_999
    assert.equal(store.consume('tok-3'), undefined);
    assert.equal(store.size, 0);
  });

  it('evicts oldest keys when capacity cap is exceeded', () => {
    let now = 10_000;
    const store = new SingleUseTtlStore<number>({
      ttlMs: 60_000,
      maxEntries: 3,
      now: () => now,
    });

    store.set('k1', 1);
    now += 1;
    store.set('k2', 2);
    now += 1;
    store.set('k3', 3);
    assert.equal(store.size, 3);

    now += 1;
    store.set('k4', 4);
    assert.equal(store.size, 3);

    // k1 was oldest and should be evicted.
    assert.equal(store.consume('k1'), undefined);
    assert.equal(store.consume('k2'), 2);
    assert.equal(store.consume('k3'), 3);
    assert.equal(store.consume('k4'), 4);
  });

  it('supports predicate-based invalidation and clear', () => {
    const store = new SingleUseTtlStore<{
      readonly scope: 'user' | 'project';
      readonly folderId?: string;
    }>({
      ttlMs: 60_000,
      maxEntries: 10,
      now: () => 1_000,
    });

    store.set('h1', { scope: 'project', folderId: 'folder-a' });
    store.set('h2', { scope: 'project', folderId: 'folder-b' });
    store.set('h3', { scope: 'user' });

    const removed = store.deleteWhere(
      (entry) => entry.scope === 'project' && entry.folderId === 'folder-a',
    );
    assert.equal(removed, 1);
    assert.equal(store.consume('h1'), undefined);
    assert.deepEqual(store.consume('h2'), {
      scope: 'project',
      folderId: 'folder-b',
    });
    assert.equal(store.size, 1);

    store.clear();
    assert.equal(store.size, 0);
    assert.equal(store.consume('h3'), undefined);
  });
});

describe('openIsolatedPromptWindow protocol and hardening contract', () => {
  it('enforces nonce validation, handles submit errors and success, hardens BrowserWindow, and cleans up once', async () => {
    const harness = createFakePromptHarness();
    let capturedNonce = '';
    const externalCalls: string[] = [];

    const promptPromise = openIsolatedPromptWindow<string | undefined>({
      parent: null,
      scheme: 'tiny-bunny-prompt',
      host: 'prompt',
      partitionPrefix: 'tiny-bunny-cred',
      width: 460,
      height: 255,
      title: 'Test Prompt',
      cancelValue: undefined,
      invalidJsonMessage: '请求格式无效，请重试。',
      buildHtml: (nonce) => {
        capturedNonce = nonce;
        return `<html>nonce=${nonce}</html>`;
      },
      onOpenExternal: () => {
        externalCalls.push('opened');
        return new Response('ok', { status: 200 });
      },
      onSubmit: (payload) => {
        const value = (payload as { value?: unknown })?.value;
        if (typeof value !== 'string' || !value.trim()) {
          return { ok: false, error: '请输入有效内容。' };
        }
        return { ok: true, value: value.trim() };
      },
      runtime: harness.runtime,
    });

    // Wait a tick for async initialization.
    await new Promise((resolve) => setImmediate(resolve));

    // Verify 24-byte hex nonce and ephemeral cacheless partition.
    assert.match(capturedNonce, /^[0-9a-f]{48}$/u);
    assert.equal(harness.partitions.length, 1);
    assert.ok(
      harness.partitions[0]?.partition.startsWith('temp:tiny-bunny-cred-'),
    );
    assert.deepEqual(harness.partitions[0]?.options, { cache: false });

    // Verify BrowserWindow hardening and navigation guards.
    assert.equal(harness.windowOptions.length, 1);
    assert.deepEqual(harness.windowOptions[0]?.webPreferences, {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    });
    assert.deepEqual(harness.getWindowOpenHandler()?.(), { action: 'deny' });
    assert.equal(
      harness.emitNavigation('will-navigate', 'https://evil.example/'),
      true,
    );
    assert.equal(
      harness.emitNavigation(
        'will-navigate',
        'tiny-bunny-prompt://prompt/entry',
      ),
      false,
    );
    assert.equal(
      harness.emitNavigation('will-redirect', 'https://evil.example/'),
      true,
    );

    harness.emitWindowEvent('ready-to-show');
    assert.equal(harness.showCount, 1);
    assert.equal(harness.focusCount, 1);

    const handler = harness.getHandler('tiny-bunny-prompt');
    assert.ok(handler);

    // GET /entry returns HTML with no-store.
    const entryRes = await handler(
      new Request('tiny-bunny-prompt://prompt/entry', { method: 'GET' }),
    );
    assert.equal(entryRes.status, 200);
    assert.equal(
      entryRes.headers.get('content-type'),
      'text/html; charset=utf-8',
    );
    assert.equal(entryRes.headers.get('cache-control'), 'no-store');
    assert.equal(await entryRes.text(), `<html>nonce=${capturedNonce}</html>`);

    // Missing/wrong nonce is rejected with 403.
    const forbiddenRes = await handler(
      new Request('tiny-bunny-prompt://prompt/submit', {
        method: 'POST',
        body: JSON.stringify({ value: 'secret' }),
      }),
    );
    assert.equal(forbiddenRes.status, 403);

    // POST /open-external invokes callback.
    const openRes = await handler(
      new Request('tiny-bunny-prompt://prompt/open-external', {
        method: 'POST',
        headers: { 'x-prompt-nonce': capturedNonce },
      }),
    );
    assert.equal(openRes.status, 200);
    assert.deepEqual(externalCalls, ['opened']);

    // Unknown route returns 404.
    const notFoundRes = await handler(
      new Request('tiny-bunny-prompt://prompt/unknown', {
        method: 'POST',
        headers: { 'x-prompt-nonce': capturedNonce },
      }),
    );
    assert.equal(notFoundRes.status, 404);

    // Invalid JSON returns 400 and keeps window alive.
    const badJsonRes = await handler(
      new Request('tiny-bunny-prompt://prompt/submit', {
        method: 'POST',
        headers: { 'x-prompt-nonce': capturedNonce },
        body: '{not-json',
      }),
    );
    assert.equal(badJsonRes.status, 400);
    assert.equal(await badJsonRes.text(), '请求格式无效，请重试。');
    assert.equal(harness.closeCount, 0);

    // Validation failure returns 400 and keeps window alive.
    const invalidRes = await handler(
      new Request('tiny-bunny-prompt://prompt/submit', {
        method: 'POST',
        headers: { 'x-prompt-nonce': capturedNonce },
        body: JSON.stringify({ value: '   ' }),
      }),
    );
    assert.equal(invalidRes.status, 400);
    assert.equal(await invalidRes.text(), '请输入有效内容。');
    assert.equal(harness.closeCount, 0);

    // Valid submit returns 200, resolves value, and runs cleanup once.
    const okRes = await handler(
      new Request('tiny-bunny-prompt://prompt/submit', {
        method: 'POST',
        headers: { 'x-prompt-nonce': capturedNonce },
        body: JSON.stringify({ value: '  api-key-123  ' }),
      }),
    );
    assert.equal(okRes.status, 200);
    assert.equal(await promptPromise, 'api-key-123');
    assert.deepEqual(harness.unhandledSchemes, ['tiny-bunny-prompt']);
    assert.equal(harness.clearStorageCalls.length, 1);
    assert.equal(harness.closeCount, 1);
  });

  it('returns 404 for /open-external when omitted and resolves cancelValue on /cancel', async () => {
    const harness = createFakePromptHarness();
    let capturedNonce = '';

    const promptPromise = openIsolatedPromptWindow<{ readonly action: string }>(
      {
        parent: null,
        scheme: 'tiny-bunny-hook',
        host: 'editor',
        partitionPrefix: 'tiny-bunny-hook',
        width: 520,
        height: 540,
        title: 'Hook Editor',
        cancelValue: { action: 'cancel' },
        buildHtml: (nonce) => {
          capturedNonce = nonce;
          return '<html>hook</html>';
        },
        onSubmit: () => ({ ok: true, value: { action: 'ok' } }),
        runtime: harness.runtime,
      },
    );

    await new Promise((resolve) => setImmediate(resolve));
    const handler = harness.getHandler('tiny-bunny-hook');
    assert.ok(handler);

    const openRes = await handler(
      new Request('tiny-bunny-hook://editor/open-external', {
        method: 'POST',
        headers: { 'x-prompt-nonce': capturedNonce },
      }),
    );
    assert.equal(openRes.status, 404);

    const cancelRes = await handler(
      new Request('tiny-bunny-hook://editor/cancel', {
        method: 'POST',
        headers: { 'x-prompt-nonce': capturedNonce },
      }),
    );
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(await promptPromise, { action: 'cancel' });
    assert.deepEqual(harness.unhandledSchemes, ['tiny-bunny-hook']);
  });

  it('cleans up idempotently when loadURL fails', async () => {
    const harness = createFakePromptHarness({ failLoadUrl: true });
    const result = await openIsolatedPromptWindow<string | undefined>({
      parent: null,
      scheme: 'tiny-bunny-mcp',
      host: 'editor',
      partitionPrefix: 'tiny-bunny-mcp',
      width: 520,
      height: 540,
      title: 'MCP Editor',
      cancelValue: undefined,
      buildHtml: () => '<html>mcp</html>',
      onSubmit: () => ({ ok: true, value: 'ok' }),
      runtime: harness.runtime,
    });

    assert.equal(result, undefined);
    assert.deepEqual(harness.unhandledSchemes, ['tiny-bunny-mcp']);
    assert.equal(harness.clearStorageCalls.length, 1);
    assert.equal(harness.closeCount, 1);
  });
});
