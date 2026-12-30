import { randomBytes, randomUUID } from 'node:crypto';
import type { CoreHookDefinitionInput } from '@tiny-bunny/core-contract';
import type { CliHookEdit, CliHookScope } from '@tiny-bunny/shared-contract';
import { BrowserWindow, session } from 'electron';

export interface HookEditMetaInitial {
  readonly mode: 'create' | 'update';
  readonly scope: CliHookScope;
  readonly folderId?: string;
  readonly folderName?: string;
  readonly grantGeneration?: number;
  /** Core-persisted folder grant generation (cross-instance authoritative). */
  readonly coreGrantGeneration?: number;
  readonly hookId?: string;
  readonly expectedRevision: string;
  readonly name?: string;
  readonly event?: string;
  readonly matcher?: string;
  readonly command?: string;
  readonly commandWindows?: string;
  readonly timeoutSeconds?: number;
}

export interface ValidatedHookConfigDraft {
  readonly name?: string;
  readonly event: string;
  readonly matcher?: string;
  readonly command: string;
  readonly commandWindows?: string;
  readonly timeoutSeconds?: number;
}

export function toCoreHookDefinitionInput(
  draft: ValidatedHookConfigDraft,
): CoreHookDefinitionInput {
  return {
    event: draft.event,
    command: draft.command,
    ...(draft.name ? { name: draft.name } : {}),
    ...(draft.matcher ? { matcher: draft.matcher } : {}),
    ...(draft.commandWindows ? { commandWindows: draft.commandWindows } : {}),
    ...(draft.timeoutSeconds !== undefined
      ? { timeoutSeconds: draft.timeoutSeconds }
      : {}),
  };
}

export interface HookConfigManagerOptions {
  readonly getParentWindow: () => BrowserWindow | null;
  readonly ttlMs?: number;
  readonly promptConfig?: (
    initial: HookEditMetaInitial,
  ) => Promise<ValidatedHookConfigDraft | undefined>;
  /** Optional Core lookup to verify authoritative persisted folder grant generation across instances. */
  readonly verifyProjectGrantGeneration?: (
    folderId: string,
  ) => Promise<number | undefined>;
}

interface StoredHookEditEntry {
  readonly senderId: number;
  readonly scope: CliHookScope;
  readonly folderId?: string;
  readonly grantGeneration?: number;
  readonly coreGrantGeneration?: number;
  readonly mode: 'create' | 'update';
  readonly hookId?: string;
  readonly expectedRevision: string;
  readonly draft: ValidatedHookConfigDraft;
  readonly expiresAtMs: number;
}

export interface ConsumedHookEditRecord {
  readonly draft: ValidatedHookConfigDraft;
  readonly coreGrantGeneration?: number;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MAX_STORED_ENTRIES = 24;
const MAX_NAME_LENGTH = 64;
const MAX_MATCHER_LENGTH = 512;
const MAX_COMMAND_LENGTH = 4_096;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 10;

const STANDARD_HOOK_EVENTS: readonly {
  readonly id: string;
  readonly label: string;
}[] = [
  { id: 'SessionStart', label: '会话开始时（SessionStart）' },
  { id: 'SessionEnd', label: '会话结束时（SessionEnd）' },
  { id: 'UserPromptSubmit', label: '提交消息前（UserPromptSubmit）' },
  { id: 'PreToolUse', label: '工具执行前（PreToolUse）' },
  { id: 'PermissionRequest', label: '请求权限时（PermissionRequest）' },
  { id: 'PostToolUse', label: '工具执行后（PostToolUse）' },
  { id: 'SubagentStart', label: '后台子任务启动（SubagentStart）' },
  { id: 'SubagentStop', label: '后台子任务结束（SubagentStop）' },
  { id: 'Stop', label: '回复结束时（Stop）' },
  { id: 'PreCompact', label: '压缩上下文前（PreCompact）' },
  { id: 'PostCompact', label: '压缩上下文后（PostCompact）' },
];

const VALID_HOOK_EVENTS = new Set(STANDARD_HOOK_EVENTS.map((item) => item.id));

const HOOK_PROMPT_SCHEME = 'tiny-bunny-hook';
const HOOK_PROMPT_HOST = 'editor';
const HOOK_ENTRY_URL = `${HOOK_PROMPT_SCHEME}://${HOOK_PROMPT_HOST}/entry`;
const HOOK_SUBMIT_URL = `${HOOK_PROMPT_SCHEME}://${HOOK_PROMPT_HOST}/submit`;
const HOOK_CANCEL_URL = `${HOOK_PROMPT_SCHEME}://${HOOK_PROMPT_HOST}/cancel`;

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

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateHookPayload(raw: unknown): ValidatedHookConfigDraft {
  if (!raw || typeof raw !== 'object') {
    throw new Error('提交的钩子配置格式无效。');
  }
  const body = raw as Record<string, unknown>;

  const event = typeof body.event === 'string' ? body.event.trim() : '';
  if (!event || !VALID_HOOK_EVENTS.has(event)) {
    throw new Error('请选择受支持的触发时机。');
  }

  const rawName = typeof body.name === 'string' ? body.name.trim() : '';
  if ([...rawName].length > MAX_NAME_LENGTH || hasControlChars(rawName)) {
    throw new Error(
      `钩子名称不能超过 ${MAX_NAME_LENGTH} 个字符且不能包含控制字符。`,
    );
  }

  const rawMatcher =
    typeof body.matcher === 'string' ? body.matcher.trim() : '';
  if (rawMatcher.length > MAX_MATCHER_LENGTH || hasControlChars(rawMatcher)) {
    throw new Error(
      `匹配条件不能超过 ${MAX_MATCHER_LENGTH} 个字符且不能包含控制字符。`,
    );
  }

  const command = typeof body.command === 'string' ? body.command.trim() : '';
  if (
    !command ||
    command.length > MAX_COMMAND_LENGTH ||
    command.includes('\u0000')
  ) {
    throw new Error(
      `执行命令不能为空，且长度不超过 ${MAX_COMMAND_LENGTH} 个字符。`,
    );
  }

  const rawCommandWindows =
    typeof body.commandWindows === 'string' ? body.commandWindows.trim() : '';
  if (
    rawCommandWindows.length > MAX_COMMAND_LENGTH ||
    rawCommandWindows.includes('\u0000')
  ) {
    throw new Error(
      `Windows 专用命令长度不能超过 ${MAX_COMMAND_LENGTH} 个字符。`,
    );
  }

  let timeoutSeconds: number | undefined;
  const rawTimeout =
    body.timeoutSeconds !== undefined && body.timeoutSeconds !== null
      ? String(body.timeoutSeconds).trim()
      : '';
  if (rawTimeout !== '') {
    const parsed = Number(rawTimeout);
    if (
      !Number.isInteger(parsed) ||
      parsed < MIN_TIMEOUT_SECONDS ||
      parsed > MAX_TIMEOUT_SECONDS
    ) {
      throw new Error(
        `超时时间需为 ${MIN_TIMEOUT_SECONDS}–${MAX_TIMEOUT_SECONDS} 秒之间的整数。`,
      );
    }
    timeoutSeconds = parsed;
  }

  return {
    ...(rawName ? { name: rawName } : {}),
    event,
    ...(rawMatcher ? { matcher: rawMatcher } : {}),
    command,
    ...(rawCommandWindows ? { commandWindows: rawCommandWindows } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
  };
}

function formatFolderShortTag(folderId: string): string {
  const compact = folderId.replace(/^folder-/u, '');
  return compact.slice(0, 6) || folderId.slice(0, 6);
}

function buildHookEditorHtml(
  initial: HookEditMetaInitial,
  nonce: string,
): string {
  const isUpdate = initial.mode === 'update';
  const title = isUpdate ? '编辑自动化钩子' : '新建自动化钩子';
  const folderTag = initial.folderId
    ? formatFolderShortTag(initial.folderId)
    : '';
  const scopeLabel =
    initial.scope === 'project'
      ? `项目文件夹（@${initial.folderName || '已授权项目'}${folderTag ? ` · ${folderTag}` : ''}）`
      : '个人全局配置';
  const initialEvent = initial.event?.trim() || 'PreToolUse';
  const hasStandardEvent = VALID_HOOK_EVENTS.has(initialEvent);
  const eventOptionsHtml = [
    ...(!hasStandardEvent
      ? [
          `<option value="${escapeHtml(initialEvent)}" disabled selected>原时机：${escapeHtml(initialEvent)}（不支持，请改选）</option>`,
        ]
      : []),
    ...STANDARD_HOOK_EVENTS.map(
      (item) =>
        `<option value="${escapeHtml(item.id)}"${item.id === initialEvent ? ' selected' : ''}>${escapeHtml(item.label)}</option>`,
    ),
  ].join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src ${HOOK_PROMPT_SCHEME}://${HOOK_PROMPT_HOST};" />
  <title>${escapeHtml(title)}</title>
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
    p.desc { font-size: 12px; color: var(--muted); }
    form { display: flex; flex-direction: column; gap: 10px; }
    label.field { display: flex; flex-direction: column; gap: 4px; font-size: 12.5px; color: var(--ink); }
    label.field small { color: var(--muted); font-size: 11.5px; }
    .row { display: flex; gap: 10px; align-items: center; }
    .row > .field { flex: 1; min-width: 0; }
    label.check { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; cursor: pointer; }
    input[type=text], input[type=number], select, textarea {
      width: 100%;
      padding: 7px 10px;
      border-radius: 9px;
      border: 1px solid var(--line);
      background: var(--surface);
      color: var(--ink);
      font: inherit;
      font-size: 12.5px;
      outline: none;
    }
    textarea { resize: vertical; min-height: 60px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    input:focus, select:focus, textarea:focus { border-color: var(--rose); }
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
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <p class="desc">作用范围：${escapeHtml(scopeLabel)}。钩子命令仅在本机安全窗口采集并直交核心服务，绝不暴露给前端页面。</p>
  <form id="hook-form" autocomplete="off">
    <div class="row">
      <label class="field">
        钩子名称（可选）
        <input id="name-input" type="text" maxlength="64" placeholder="例如 提交前代码检查" value="${escapeHtml(initial.name ?? '')}" />
      </label>
      <label class="field">
        触发时机
        <select id="event-select">${eventOptionsHtml}</select>
      </label>
    </div>

    <div class="row">
      <label class="field">
        匹配条件（可选）
        <input id="matcher-input" type="text" maxlength="512" placeholder="例如 Edit|Write 或留空匹配全部" value="${escapeHtml(initial.matcher ?? '')}" />
      </label>
      <label class="field" style="max-width: 160px;">
        超时秒数（可选）
        <input id="timeout-input" type="number" min="1" max="10" step="1" placeholder="1–10" value="${initial.timeoutSeconds !== undefined ? escapeHtml(String(initial.timeoutSeconds)) : ''}" />
      </label>
    </div>

    <label class="field">
      执行命令
      <textarea id="command-input" placeholder="例如 pnpm run lint" required>${escapeHtml(initial.command ?? '')}</textarea>
      <small>在对应时机自动执行的本机命令，请仅填写你信任的命令。</small>
    </label>

    <label class="field">
      Windows 专用命令（可选）
      <textarea id="command-win-input" placeholder="留空则在所有系统使用上方命令">${escapeHtml(initial.commandWindows ?? '')}</textarea>
    </label>

    <div class="err" id="err-box" role="alert"></div>
    <div class="actions">
      <button type="button" id="cancel-btn">取消</button>
      <button type="submit" class="primary" id="submit-btn">${isUpdate ? '确认更新' : '确认创建'}</button>
    </div>
  </form>
  <script nonce="${nonce}">
    (() => {
      const nonce = ${safeInlineJson(nonce)};
      const form = document.getElementById('hook-form');
      const nameInput = document.getElementById('name-input');
      const eventSelect = document.getElementById('event-select');
      const matcherInput = document.getElementById('matcher-input');
      const timeoutInput = document.getElementById('timeout-input');
      const commandInput = document.getElementById('command-input');
      const commandWinInput = document.getElementById('command-win-input');
      const errBox = document.getElementById('err-box');
      const cancelBtn = document.getElementById('cancel-btn');
      const submitBtn = document.getElementById('submit-btn');
      let busy = false;

      const cancel = async () => {
        if (busy) return;
        busy = true;
        submitBtn.disabled = true;
        cancelBtn.disabled = true;
        try {
          await fetch(${JSON.stringify(HOOK_CANCEL_URL)}, {
            method: 'POST',
            headers: { 'X-Prompt-Nonce': nonce },
          });
        } catch {
          window.close();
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
        errBox.textContent = '';
        busy = true;
        submitBtn.disabled = true;
        cancelBtn.disabled = true;
        try {
          const payload = {
            name: nameInput.value,
            event: eventSelect.value,
            matcher: matcherInput.value,
            timeoutSeconds: timeoutInput.value,
            command: commandInput.value,
            commandWindows: commandWinInput.value,
          };
          const res = await fetch(${JSON.stringify(HOOK_SUBMIT_URL)}, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'X-Prompt-Nonce': nonce,
            },
            body: JSON.stringify(payload),
          });
          if (!res.ok) {
            const detail = (await res.text().catch(() => '')).trim();
            errBox.textContent = detail || '保存失败，请检查填写内容。';
            busy = false;
            submitBtn.disabled = false;
            cancelBtn.disabled = false;
          }
        } catch {
          errBox.textContent = '提交失败，请重试。';
          busy = false;
          submitBtn.disabled = false;
          cancelBtn.disabled = false;
        }
      });

      nameInput.focus();
    })();
  </script>
</body>
</html>`;
}

async function openIsolatedHookEditorWindow(
  parent: BrowserWindow | null,
  initial: HookEditMetaInitial,
): Promise<ValidatedHookConfigDraft | undefined> {
  const nonce = randomBytes(24).toString('hex');
  const partition = `temp:tiny-bunny-hook-${randomUUID()}`;
  const editorSession = session.fromPartition(partition, { cache: false });
  const html = buildHookEditorHtml(initial, nonce);

  return new Promise<ValidatedHookConfigDraft | undefined>((resolve) => {
    let settled = false;
    let win: BrowserWindow | null = null;

    const cleanupAndResolve = (value: ValidatedHookConfigDraft | undefined) => {
      if (settled) return;
      settled = true;
      try {
        editorSession.protocol.unhandle(HOOK_PROMPT_SCHEME);
      } catch {
        // Ignore if already unmounted.
      }
      void editorSession.clearStorageData().catch(() => undefined);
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

    editorSession.protocol.handle(HOOK_PROMPT_SCHEME, async (request) => {
      const url = request.url;
      if (request.method === 'GET' && url === HOOK_ENTRY_URL) {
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

      if (request.method === 'POST' && url === HOOK_CANCEL_URL) {
        queueMicrotask(() => cleanupAndResolve(undefined));
        return new Response('cancelled', { status: 200 });
      }

      if (request.method === 'POST' && url === HOOK_SUBMIT_URL) {
        try {
          const parsed = (await request.json()) as unknown;
          const validated = validateHookPayload(parsed);
          queueMicrotask(() => cleanupAndResolve(validated));
          return new Response('ok', { status: 200 });
        } catch (err) {
          return new Response(
            err instanceof Error ? err.message : '钩子配置无效，请检查后重试。',
            { status: 400 },
          );
        }
      }

      return new Response('Not Found', { status: 404 });
    });

    win = new BrowserWindow({
      width: 520,
      height: 540,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      modal: Boolean(parent && !parent.isDestroyed()),
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      title: initial.mode === 'update' ? '编辑自动化钩子' : '新建自动化钩子',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        session: editorSession,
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
      if (targetUrl !== HOOK_ENTRY_URL) event.preventDefault();
    });
    win.webContents.on('will-redirect', (event, targetUrl) => {
      if (targetUrl !== HOOK_ENTRY_URL) event.preventDefault();
    });
    win.once('ready-to-show', () => {
      if (win && !win.isDestroyed()) {
        win.show();
        win.focus();
      }
    });
    win.once('closed', () => cleanupAndResolve(undefined));
    void win.loadURL(HOOK_ENTRY_URL).catch(() => cleanupAndResolve(undefined));
  });
}

/**
 * Main-process-only manager for trusted Hook command editing.
 *
 * Security invariants:
 * - Raw shell commands (`command`, `commandWindows`) and `configPath` NEVER pass through the Shell UI Renderer.
 * - Each `editId` is single-use, short-lived, and strictly bound to `(senderId, scope, folderId, mode, hookId, expectedRevision)`.
 * - Any mismatch immediately invalidates and deletes the handle.
 */
export class MainHookConfigManager {
  private readonly getParentWindow: () => BrowserWindow | null;
  private readonly ttlMs: number;
  private readonly promptConfigImpl: (
    initial: HookEditMetaInitial,
  ) => Promise<ValidatedHookConfigDraft | undefined>;
  private readonly verifyProjectGrantGenerationImpl?: (
    folderId: string,
  ) => Promise<number | undefined>;
  private readonly store = new Map<string, StoredHookEditEntry>();
  private readonly folderGrantGenerations = new Map<string, number>();
  private promptInFlight = false;
  private disposed = false;

  constructor(options: HookConfigManagerOptions) {
    this.getParentWindow = options.getParentWindow;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.promptConfigImpl =
      options.promptConfig ??
      ((initial) =>
        openIsolatedHookEditorWindow(this.getParentWindow(), initial));
    this.verifyProjectGrantGenerationImpl =
      options.verifyProjectGrantGeneration;
  }

  getFolderGrantGeneration(folderId: string): number {
    return this.folderGrantGenerations.get(folderId) ?? 0;
  }

  invalidateFolderGrant(folderId: string): number {
    const nextGen = this.getFolderGrantGeneration(folderId) + 1;
    this.folderGrantGenerations.set(folderId, nextGen);
    for (const [id, entry] of this.store) {
      if (entry.scope === 'project' && entry.folderId === folderId) {
        this.store.delete(id);
      }
    }
    return nextGen;
  }

  private pruneExpired(now = Date.now()): void {
    for (const [id, entry] of this.store) {
      if (entry.expiresAtMs <= now) this.store.delete(id);
    }
    while (this.store.size > MAX_STORED_ENTRIES) {
      const oldestKey = this.store.keys().next().value;
      if (!oldestKey) break;
      this.store.delete(oldestKey);
    }
  }

  async beginEdit(
    senderId: number,
    initial: HookEditMetaInitial,
  ): Promise<CliHookEdit | undefined> {
    if (this.disposed) {
      throw new Error('钩子编辑管理器已关闭，无法发起编辑。');
    }
    if (this.promptInFlight) {
      throw new Error('已有一个钩子编辑窗口正在打开，请先完成或关闭。');
    }
    const startGrantGeneration =
      initial.scope === 'project' && initial.folderId
        ? (initial.grantGeneration ??
          this.getFolderGrantGeneration(initial.folderId))
        : undefined;
    const startCoreGrantGeneration =
      initial.scope === 'project' && initial.folderId
        ? initial.coreGrantGeneration
        : undefined;
    if (
      initial.scope === 'project' &&
      initial.folderId &&
      initial.grantGeneration !== undefined &&
      this.getFolderGrantGeneration(initial.folderId) !==
        initial.grantGeneration
    ) {
      throw new Error('目标项目文件夹授权已变更，请重新确认授权后再编辑钩子。');
    }
    this.promptInFlight = true;
    try {
      const draft = await this.promptConfigImpl(initial);
      if (!draft || this.disposed) return undefined;

      if (
        initial.scope === 'project' &&
        initial.folderId &&
        this.getFolderGrantGeneration(initial.folderId) !== startGrantGeneration
      ) {
        throw new Error(
          '目标项目文件夹授权已变更，请重新确认授权后再编辑钩子。',
        );
      }
      if (
        initial.scope === 'project' &&
        initial.folderId &&
        startCoreGrantGeneration !== undefined &&
        this.verifyProjectGrantGenerationImpl
      ) {
        const currentCoreGrantGeneration =
          await this.verifyProjectGrantGenerationImpl(initial.folderId);
        if (currentCoreGrantGeneration !== startCoreGrantGeneration) {
          throw new Error(
            '目标项目文件夹授权已变更，请重新确认授权后再编辑钩子。',
          );
        }
      }

      if (this.disposed) return undefined;
      this.pruneExpired();
      const editId = `hook-${randomUUID()}`;
      const expiresAtMs = Date.now() + this.ttlMs;
      this.store.set(editId, {
        senderId,
        scope: initial.scope,
        ...(initial.folderId ? { folderId: initial.folderId } : {}),
        ...(startGrantGeneration !== undefined
          ? { grantGeneration: startGrantGeneration }
          : {}),
        ...(startCoreGrantGeneration !== undefined
          ? { coreGrantGeneration: startCoreGrantGeneration }
          : {}),
        mode: initial.mode,
        ...(initial.hookId ? { hookId: initial.hookId } : {}),
        expectedRevision: initial.expectedRevision,
        draft,
        expiresAtMs,
      });
      return { editId, expiresAtMs };
    } finally {
      this.promptInFlight = false;
    }
  }

  consumeEditRecord(
    editId: string,
    expected: {
      readonly senderId: number;
      readonly scope: CliHookScope;
      readonly folderId?: string;
      readonly grantGeneration?: number;
      readonly coreGrantGeneration?: number;
      readonly mode: 'create' | 'update';
      readonly hookId?: string;
      readonly expectedRevision: string;
    },
  ): ConsumedHookEditRecord {
    const trimmed = editId.trim();
    if (!trimmed) {
      throw new Error('缺少有效的钩子编辑凭据，请重新打开编辑窗口确认。');
    }
    this.pruneExpired();
    const entry = this.store.get(trimmed);
    // Single-use: always delete on lookup attempt to prevent replay/probing.
    this.store.delete(trimmed);
    if (!entry) {
      throw new Error('钩子编辑凭据已过期或已被使用，请重新打开编辑窗口确认。');
    }
    if (entry.senderId !== expected.senderId) {
      throw new Error('钩子编辑凭据归属不匹配，已作废。');
    }
    if (entry.scope !== expected.scope) {
      throw new Error('钩子作用范围已变更，原编辑凭据已作废，请重新编辑。');
    }
    if ((entry.folderId ?? '') !== (expected.folderId ?? '')) {
      throw new Error('目标项目文件夹已变更，原编辑凭据已作废，请重新编辑。');
    }
    if (expected.scope === 'project' && expected.folderId) {
      const currentGrantGeneration =
        expected.grantGeneration ??
        this.getFolderGrantGeneration(expected.folderId);
      if (entry.grantGeneration !== currentGrantGeneration) {
        throw new Error(
          '目标项目文件夹授权已变更，原编辑凭据已作废，请重新编辑确认。',
        );
      }
      if (
        entry.coreGrantGeneration !== undefined &&
        expected.coreGrantGeneration !== undefined &&
        entry.coreGrantGeneration !== expected.coreGrantGeneration
      ) {
        throw new Error(
          '目标项目文件夹授权已变更，原编辑凭据已作废，请重新编辑确认。',
        );
      }
    }
    if (entry.mode !== expected.mode) {
      throw new Error('钩子操作类型不匹配，原编辑凭据已作废。');
    }
    if (expected.mode === 'update' && entry.hookId !== expected.hookId) {
      throw new Error('目标钩子不匹配，原编辑凭据已作废。');
    }
    if (entry.expectedRevision !== expected.expectedRevision) {
      throw new Error('钩子列表版本已变化，请刷新列表后重新编辑确认。');
    }
    return {
      draft: entry.draft,
      ...(entry.coreGrantGeneration !== undefined
        ? { coreGrantGeneration: entry.coreGrantGeneration }
        : {}),
    };
  }

  consumeEdit(
    editId: string,
    expected: {
      readonly senderId: number;
      readonly scope: CliHookScope;
      readonly folderId?: string;
      readonly grantGeneration?: number;
      readonly coreGrantGeneration?: number;
      readonly mode: 'create' | 'update';
      readonly hookId?: string;
      readonly expectedRevision: string;
    },
  ): ValidatedHookConfigDraft {
    return this.consumeEditRecord(editId, expected).draft;
  }

  dispose(): void {
    this.disposed = true;
    this.store.clear();
    this.folderGrantGenerations.clear();
  }
}
