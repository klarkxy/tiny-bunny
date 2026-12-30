import { randomBytes, randomUUID } from 'node:crypto';
import type { CliProviderProtocol } from '@tiny-bunny/shared-contract';
import { BrowserWindow, session, shell } from 'electron';

export type CredentialEditTarget =
  | { readonly kind: 'minimax' }
  | {
      readonly kind: 'custom';
      readonly providerId?: string;
      readonly protocol: CliProviderProtocol;
      readonly baseUrl: string;
    };

export interface CredentialPromptWindowOptions {
  readonly mode?: 'secret' | 'device-confirm';
  readonly title: string;
  readonly heading: string;
  readonly description: string;
  readonly placeholder?: string;
  readonly confirmLabel: string;
  readonly secretInput?: boolean;
  readonly maxLength?: number;
  readonly externalUrl?: string;
  readonly externalUrlLabel?: string;
  readonly userCode?: string;
}

export interface CredentialManagerOptions {
  readonly getParentWindow: () => BrowserWindow | null;
  readonly ttlMs?: number;
  readonly promptSecret?: (
    options: CredentialPromptWindowOptions,
  ) => Promise<string | undefined>;
  readonly openExternal?: (url: string) => Promise<void>;
}

interface StoredCredentialEntry {
  readonly secret: string;
  readonly targetSignature: string;
  readonly expiresAt: number;
}

const DEFAULT_CREDENTIAL_TTL_MS = 5 * 60 * 1000;
const MAX_STORED_CREDENTIALS = 32;
const MAX_API_KEY_LENGTH = 4_096;
const VALID_PROTOCOLS = new Set<CliProviderProtocol>([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]);

const PROMPT_SCHEME = 'tiny-bunny-prompt';
const PROMPT_HOST = 'prompt';
const PROMPT_ENTRY_URL = `${PROMPT_SCHEME}://${PROMPT_HOST}/entry`;
const PROMPT_SUBMIT_URL = `${PROMPT_SCHEME}://${PROMPT_HOST}/submit`;
const PROMPT_CANCEL_URL = `${PROMPT_SCHEME}://${PROMPT_HOST}/cancel`;
const PROMPT_OPEN_URL = `${PROMPT_SCHEME}://${PROMPT_HOST}/open-external`;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function assertSafeExternalHttpsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('授权链接为空，已拒绝打开。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('授权链接格式无效，已拒绝打开。');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('仅允许打开 HTTPS 安全授权链接。');
  }
  return parsed.toString();
}

export function normalizeProviderBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('请填写有效的接口地址。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      '接口地址格式无效，请填写完整的 http:// 或 https:// 地址。',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('接口地址仅支持 https:// 或本机 http:// 协议。');
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    hostname === '::1';
  if (parsed.protocol === 'http:' && !isLoopback) {
    throw new Error(
      '非本机接口地址仅支持 https:// 协议，请改用 HTTPS 后再录入密钥。',
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('接口地址中不能内嵌账号或密码。');
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${normalizedPath}${parsed.search}`;
}

export function buildCredentialTargetSignature(
  target: CredentialEditTarget,
): string {
  if (target.kind === 'minimax') {
    return 'minimax';
  }
  if (!VALID_PROTOCOLS.has(target.protocol)) {
    throw new Error(`不支持的接口协议：${String(target.protocol)}`);
  }
  const normalizedBaseUrl = normalizeProviderBaseUrl(target.baseUrl);
  const providerId =
    typeof target.providerId === 'string' ? target.providerId.trim() : '';
  return `custom|${providerId}|${target.protocol}|${normalizedBaseUrl}`;
}

function buildPromptHtml(
  options: CredentialPromptWindowOptions,
  nonce: string,
): string {
  const isDeviceConfirm = options.mode === 'device-confirm';
  const secretInput = options.secretInput !== false;
  const maxLength = options.maxLength ?? MAX_API_KEY_LENGTH;
  const hasExternalUrl = Boolean(options.externalUrl);
  const safeExternalUrl = options.externalUrl
    ? escapeHtml(options.externalUrl)
    : '';
  const safeExternalLabel = escapeHtml(
    options.externalUrlLabel ?? '在浏览器中打开授权页',
  );
  const safeUserCode = options.userCode?.trim()
    ? escapeHtml(options.userCode.trim())
    : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src ${PROMPT_SCHEME}://${PROMPT_HOST};" />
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
      font: 14px/1.6 'Noto Sans SC', 'Microsoft YaHei UI', 'PingFang SC', sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--paper);
      color: var(--ink);
      padding: 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      user-select: none;
    }
    h1 { font-size: 16px; font-weight: 600; }
    p { font-size: 12.5px; color: var(--muted); line-height: 1.55; }
    .url-box, .code-box {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      border-radius: 10px;
      background: var(--alt);
      border: 1px solid var(--line);
    }
    .url-text {
      flex: 1;
      min-width: 0;
      font-size: 11.5px;
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      user-select: text;
    }
    .code-value {
      flex: 1;
      font: 600 18px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      letter-spacing: 0.14em;
      color: var(--rose);
      user-select: text;
    }
    form { display: flex; flex-direction: column; gap: 12px; }
    .field { display: flex; gap: 8px; align-items: center; }
    input {
      flex: 1;
      min-width: 0;
      padding: 9px 11px;
      border-radius: 10px;
      border: 1px solid var(--line);
      background: var(--surface);
      color: var(--ink);
      font-size: 13px;
      outline: none;
    }
    input:focus { border-color: var(--rose); }
    .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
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
    .err { color: var(--rose); font-size: 12px; min-height: 18px; }
  </style>
</head>
<body>
  <h1>${escapeHtml(options.heading)}</h1>
  <p>${escapeHtml(options.description)}</p>
  ${
    hasExternalUrl
      ? `<div class="url-box">
          <span class="url-text" id="url-text" title="${safeExternalUrl}">${safeExternalUrl}</span>
          <button type="button" id="copy-url">复制链接</button>
          <button type="button" id="open-url">${safeExternalLabel}</button>
        </div>`
      : ''
  }
  ${
    safeUserCode
      ? `<div class="code-box">
          <span class="code-value" id="user-code">${safeUserCode}</span>
          <button type="button" id="copy-code">复制核对码</button>
        </div>`
      : ''
  }
  <form id="prompt-form" autocomplete="off">
    ${
      isDeviceConfirm
        ? ''
        : `<div class="field">
            <input
              id="secret-input"
              type="${secretInput ? 'password' : 'text'}"
              autocomplete="off"
              spellcheck="false"
              placeholder="${escapeHtml(options.placeholder ?? '')}"
              autofocus
            />
            ${secretInput ? '<button type="button" id="toggle-vis">显示</button>' : ''}
          </div>`
    }
    <div class="err" id="err-box" role="alert"></div>
    <div class="actions">
      <button type="button" id="cancel-btn">取消</button>
      <button type="submit" class="primary" id="submit-btn"${isDeviceConfirm ? '' : ' disabled'}>${escapeHtml(options.confirmLabel)}</button>
    </div>
  </form>
  <script nonce="${nonce}">
    (() => {
      const nonce = ${safeInlineJson(nonce)};
      const isDeviceConfirm = ${safeInlineJson(isDeviceConfirm)};
      const maxLength = ${safeInlineJson(maxLength)};
      const externalUrl = ${safeInlineJson(options.externalUrl ?? '')};
      const userCode = ${safeInlineJson(options.userCode?.trim() ?? '')};
      const input = document.getElementById('secret-input');
      const submitBtn = document.getElementById('submit-btn');
      const cancelBtn = document.getElementById('cancel-btn');
      const form = document.getElementById('prompt-form');
      const errBox = document.getElementById('err-box');
      const toggleBtn = document.getElementById('toggle-vis');
      const openUrlBtn = document.getElementById('open-url');
      const copyUrlBtn = document.getElementById('copy-url');
      const copyCodeBtn = document.getElementById('copy-code');
      let busy = false;

      const syncState = () => {
        if (isDeviceConfirm) {
          submitBtn.disabled = busy;
          cancelBtn.disabled = busy;
          return;
        }
        const trimmedLen = input ? input.value.trim().length : 0;
        submitBtn.disabled = busy || trimmedLen === 0 || trimmedLen > maxLength;
        cancelBtn.disabled = busy;
      };
      if (input) {
        input.addEventListener('input', () => {
          errBox.textContent = '';
          if (input.value.trim().length > maxLength) {
            errBox.textContent = '输入长度不能超过 ' + maxLength + ' 个字符。';
          }
          syncState();
        });
      }
      if (toggleBtn && input) {
        toggleBtn.addEventListener('click', () => {
          const showing = input.type === 'text';
          input.type = showing ? 'password' : 'text';
          toggleBtn.textContent = showing ? '显示' : '隐藏';
          input.focus();
        });
      }
      const copyText = async (text, btn, idleLabel) => {
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = '已复制';
          setTimeout(() => { btn.textContent = idleLabel; }, 1400);
        } catch {
          errBox.textContent = '复制失败，请手动选中复制。';
        }
      };
      if (copyUrlBtn && externalUrl) {
        copyUrlBtn.addEventListener('click', () => void copyText(externalUrl, copyUrlBtn, '复制链接'));
      }
      if (copyCodeBtn && userCode) {
        copyCodeBtn.addEventListener('click', () => void copyText(userCode, copyCodeBtn, '复制核对码'));
      }
      if (openUrlBtn) {
        openUrlBtn.addEventListener('click', () => {
          void fetch(${JSON.stringify(PROMPT_OPEN_URL)}, {
            method: 'POST',
            headers: { 'X-Prompt-Nonce': nonce },
          }).catch(() => undefined);
        });
      }
      const cancel = async () => {
        if (busy) return;
        busy = true;
        syncState();
        try {
          const res = await fetch(${JSON.stringify(PROMPT_CANCEL_URL)}, {
            method: 'POST',
            headers: { 'X-Prompt-Nonce': nonce },
          });
          if (!res.ok) {
            window.close();
            busy = false;
            syncState();
            errBox.textContent = '取消请求未完成，请重试或直接关闭窗口。';
          }
        } catch {
          window.close();
          busy = false;
          syncState();
          errBox.textContent = '取消请求未完成，请重试或直接关闭窗口。';
        }
      };
      cancelBtn.addEventListener('click', () => void cancel());
      window.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          void cancel();
        }
      });
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (busy) return;
        let value = 'confirmed';
        if (!isDeviceConfirm) {
          value = input ? input.value.trim() : '';
          if (!value) return;
          if (value.length > maxLength) {
            errBox.textContent = '输入长度不能超过 ' + maxLength + ' 个字符。';
            return;
          }
        }
        busy = true;
        errBox.textContent = '';
        syncState();
        try {
          const res = await fetch(${JSON.stringify(PROMPT_SUBMIT_URL)}, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'X-Prompt-Nonce': nonce,
            },
            body: JSON.stringify({ value }),
          });
          if (!res.ok) {
            const detail = (await res.text().catch(() => '')).trim();
            errBox.textContent = detail || '提交失败，请重试。';
            busy = false;
            syncState();
          }
        } catch {
          errBox.textContent = '提交失败，请重试。';
          busy = false;
          syncState();
        }
      });
      if (input) input.focus();
      else submitBtn.focus();
    })();
  </script>
</body>
</html>`;
}

async function openIsolatedPromptWindow(
  parent: BrowserWindow | null,
  options: CredentialPromptWindowOptions,
  openExternalFn: (url: string) => Promise<void>,
): Promise<string | undefined> {
  const safeExternalUrl = options.externalUrl
    ? assertSafeExternalHttpsUrl(options.externalUrl)
    : undefined;
  const isDeviceConfirm = options.mode === 'device-confirm';
  const maxLength = options.maxLength ?? MAX_API_KEY_LENGTH;
  const nonce = randomBytes(24).toString('hex');
  const partition = `temp:tiny-bunny-cred-${randomUUID()}`;
  const promptSession = session.fromPartition(partition, { cache: false });
  const html = buildPromptHtml(
    {
      ...options,
      ...(safeExternalUrl ? { externalUrl: safeExternalUrl } : {}),
    },
    nonce,
  );

  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    let win: BrowserWindow | null = null;

    const cleanupAndResolve = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      try {
        promptSession.protocol.unhandle(PROMPT_SCHEME);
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

    promptSession.protocol.handle(PROMPT_SCHEME, async (request) => {
      const url = request.url;
      if (request.method === 'GET' && url === PROMPT_ENTRY_URL) {
        return new Response(html, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }

      const providedNonce = request.headers.get('x-prompt-nonce');
      if (providedNonce !== nonce) {
        return new Response('Forbidden', { status: 403 });
      }

      if (
        request.method === 'POST' &&
        url === PROMPT_OPEN_URL &&
        safeExternalUrl
      ) {
        void openExternalFn(safeExternalUrl).catch(() => undefined);
        return new Response('ok', { status: 200 });
      }

      if (request.method === 'POST' && url === PROMPT_CANCEL_URL) {
        queueMicrotask(() => cleanupAndResolve(undefined));
        return new Response('cancelled', { status: 200 });
      }

      if (request.method === 'POST' && url === PROMPT_SUBMIT_URL) {
        try {
          const parsed = (await request.json()) as { value?: unknown };
          if (isDeviceConfirm) {
            queueMicrotask(() => cleanupAndResolve('confirmed'));
            return new Response('ok', { status: 200 });
          }
          const raw =
            typeof parsed?.value === 'string' ? parsed.value.trim() : '';
          if (!raw) {
            return new Response('请输入有效内容。', { status: 400 });
          }
          if (raw.length > maxLength) {
            return new Response(`输入长度不能超过 ${maxLength} 个字符。`, {
              status: 400,
            });
          }
          queueMicrotask(() => cleanupAndResolve(raw));
          return new Response('ok', { status: 200 });
        } catch {
          return new Response('请求格式无效，请重试。', { status: 400 });
        }
      }

      return new Response('Not Found', { status: 404 });
    });

    const hasUserCode = Boolean(options.userCode?.trim());
    win = new BrowserWindow({
      width: 460,
      height: isDeviceConfirm
        ? hasUserCode
          ? 310
          : 260
        : safeExternalUrl
          ? 310
          : 255,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      modal: Boolean(parent && !parent.isDestroyed()),
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      title: options.title,
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        session: promptSession,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: false,
      },
    });

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (targetUrl !== PROMPT_ENTRY_URL) {
        event.preventDefault();
      }
    });
    win.webContents.on('will-redirect', (event, targetUrl) => {
      if (targetUrl !== PROMPT_ENTRY_URL) {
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
      cleanupAndResolve(undefined);
    });

    void win.loadURL(PROMPT_ENTRY_URL).catch(() => {
      cleanupAndResolve(undefined);
    });
  });
}

/**
 * Main-process-only manager for trusted credential entry & manual OAuth code collection.
 *
 * Security invariants:
 * - Plaintext API keys and OAuth codes never pass through the Shell UI Renderer.
 * - Each `credentialEditId` is single-use, short-lived, and strictly bound to `(kind, providerId, protocol, baseUrl)`.
 * - Any target mismatch immediately invalidates the handle.
 */
export class MainCredentialManager {
  private readonly getParentWindow: () => BrowserWindow | null;
  private readonly ttlMs: number;
  private readonly promptSecretImpl: (
    options: CredentialPromptWindowOptions,
  ) => Promise<string | undefined>;
  private readonly openExternalImpl: (url: string) => Promise<void>;
  private readonly store = new Map<string, StoredCredentialEntry>();
  private promptInFlight = false;

  constructor(options: CredentialManagerOptions) {
    this.getParentWindow = options.getParentWindow;
    this.ttlMs = options.ttlMs ?? DEFAULT_CREDENTIAL_TTL_MS;
    this.openExternalImpl =
      options.openExternal ??
      ((url: string) => shell.openExternal(assertSafeExternalHttpsUrl(url)));
    this.promptSecretImpl =
      options.promptSecret ??
      ((promptOptions) =>
        openIsolatedPromptWindow(
          this.getParentWindow(),
          promptOptions,
          this.openExternalImpl,
        ));
  }

  private pruneExpired(now = Date.now()): void {
    for (const [id, entry] of this.store) {
      if (entry.expiresAt <= now) {
        this.store.delete(id);
      }
    }
    while (this.store.size > MAX_STORED_CREDENTIALS) {
      const oldestKey = this.store.keys().next().value;
      if (!oldestKey) break;
      this.store.delete(oldestKey);
    }
  }

  async openExternalAuthorizationUrl(rawUrl: string): Promise<void> {
    const safeUrl = assertSafeExternalHttpsUrl(rawUrl);
    await this.openExternalImpl(safeUrl);
  }

  async beginCredentialEdit(
    target: CredentialEditTarget,
  ): Promise<{ readonly credentialEditId: string } | undefined> {
    const signature = buildCredentialTargetSignature(target);
    if (this.promptInFlight) {
      throw new Error('已有一个密钥录入窗口正在打开，请先完成或关闭。');
    }
    this.promptInFlight = true;
    try {
      const promptOptions: CredentialPromptWindowOptions =
        target.kind === 'minimax'
          ? {
              mode: 'secret',
              title: '安全录入 MiniMax API 密钥',
              heading: '录入 MiniMax API 密钥',
              description:
                '密钥仅在本机安全窗口内采集并直接写入核心存储，不会经过页面或被回显（最多 4096 字符）。',
              placeholder: '粘贴你的 MiniMax API 密钥',
              confirmLabel: '确认使用',
              secretInput: true,
              maxLength: MAX_API_KEY_LENGTH,
            }
          : {
              mode: 'secret',
              title: '安全录入服务商 API 密钥',
              heading: '录入模型来源 API 密钥',
              description: `此密钥将绑定到接口地址 ${normalizeProviderBaseUrl(target.baseUrl)}（${target.protocol}），更改地址或协议后需重新确认（最多 4096 字符）。`,
              placeholder: '粘贴该服务商的 API 密钥',
              confirmLabel: '确认使用',
              secretInput: true,
              maxLength: MAX_API_KEY_LENGTH,
            };

      const secret = await this.promptSecretImpl(promptOptions);
      if (!secret) return undefined;

      this.pruneExpired();
      const credentialEditId = `cred-${randomUUID()}`;
      this.store.set(credentialEditId, {
        secret,
        targetSignature: signature,
        expiresAt: Date.now() + this.ttlMs,
      });
      return { credentialEditId };
    } finally {
      this.promptInFlight = false;
    }
  }

  /**
   * Atomically consumes a short-lived handle bound to the exact target.
   * Any mismatch or expiry deletes the handle immediately.
   */
  consumeCredentialEdit(
    credentialEditId: string,
    expectedTarget: CredentialEditTarget,
  ): string {
    const trimmedId = credentialEditId.trim();
    if (!trimmedId) {
      throw new Error('缺少有效的密钥录入凭据，请重新录入密钥。');
    }
    this.pruneExpired();
    const entry = this.store.get(trimmedId);
    // Single-use: always delete on lookup attempt (even on mismatch) to prevent probing/replay.
    this.store.delete(trimmedId);
    if (!entry) {
      throw new Error('密钥录入已过期或已被使用，请重新录入密钥。');
    }
    const expectedSignature = buildCredentialTargetSignature(expectedTarget);
    if (entry.targetSignature !== expectedSignature) {
      throw new Error(
        '接口地址或协议已变更，原录入的密钥已作废，请重新确认录入。',
      );
    }
    return entry.secret;
  }

  async promptDeviceAuthorizationConfirmation(params: {
    readonly providerLabel: string;
    readonly authorizationUrl: string;
    readonly userCode?: string;
    readonly autoOpenedBrowser?: boolean;
  }): Promise<boolean> {
    const safeUrl = assertSafeExternalHttpsUrl(params.authorizationUrl);
    if (this.promptInFlight) {
      throw new Error('已有一个授权窗口正在打开，请先完成或关闭。');
    }
    this.promptInFlight = true;
    try {
      const desc = params.autoOpenedBrowser
        ? params.userCode?.trim()
          ? '已为你打开浏览器授权页。请在网页核对或输入下方核对码完成登录，再点击「我已完成网页授权」。'
          : '已为你打开浏览器授权页。在网页完成登录后，点击「我已完成网页授权」即可。'
        : params.userCode?.trim()
          ? '请复制或打开下方授权链接，并在网页输入核对码完成登录，完成后点击「我已完成网页授权」。'
          : '请复制或打开下方授权链接在浏览器完成登录，完成后点击「我已完成网页授权」。';
      const result = await this.promptSecretImpl({
        mode: 'device-confirm',
        title: `${params.providerLabel} 账号授权`,
        heading: `完成 ${params.providerLabel} 网页授权`,
        description: desc,
        confirmLabel: '我已完成网页授权',
        externalUrl: safeUrl,
        externalUrlLabel: '打开授权页',
        ...(params.userCode?.trim()
          ? { userCode: params.userCode.trim() }
          : {}),
      });
      return result === 'confirmed';
    } finally {
      this.promptInFlight = false;
    }
  }

  dispose(): void {
    this.store.clear();
  }
}
