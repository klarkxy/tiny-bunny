import { randomUUID } from 'node:crypto';
import type { CoreHookDefinitionInput } from '@tiny-bunny/core-contract';
import type { CliHookEdit, CliHookScope } from '@tiny-bunny/shared-contract';
import type { BrowserWindow } from 'electron';

import {
  buildPromptDocumentHtml,
  buildPromptUrls,
  escapeHtml,
  hasControlChars,
  openIsolatedPromptWindow,
  SingleUseTtlStore,
  safeInlineJson,
} from './isolated-prompt-window.js';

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
const HOOK_PROMPT_URLS = buildPromptUrls(HOOK_PROMPT_SCHEME, HOOK_PROMPT_HOST);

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

  return buildPromptDocumentHtml({
    title,
    nonce,
    scheme: HOOK_PROMPT_SCHEME,
    host: HOOK_PROMPT_HOST,
    styles: `    p.desc { font-size: 12px; color: var(--muted); }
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
    input:focus, select:focus, textarea:focus { border-color: var(--rose); }`,
    bodyHtml: `  <h1>${escapeHtml(title)}</h1>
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
  </form>`,
    script: `    (() => {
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
          await fetch(${JSON.stringify(HOOK_PROMPT_URLS.cancelUrl)}, {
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
          const res = await fetch(${JSON.stringify(HOOK_PROMPT_URLS.submitUrl)}, {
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
    })();`,
  });
}

async function openIsolatedHookEditorWindow(
  parent: BrowserWindow | null,
  initial: HookEditMetaInitial,
): Promise<ValidatedHookConfigDraft | undefined> {
  return openIsolatedPromptWindow<ValidatedHookConfigDraft | undefined>({
    parent,
    scheme: HOOK_PROMPT_SCHEME,
    host: HOOK_PROMPT_HOST,
    partitionPrefix: 'tiny-bunny-hook',
    width: 520,
    height: 540,
    title: initial.mode === 'update' ? '编辑自动化钩子' : '新建自动化钩子',
    cancelValue: undefined,
    fallbackSubmitError: '钩子配置无效，请检查后重试。',
    buildHtml: (nonce) => buildHookEditorHtml(initial, nonce),
    onSubmit: (payload) => ({
      ok: true,
      value: validateHookPayload(payload),
    }),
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
  private readonly promptConfigImpl: (
    initial: HookEditMetaInitial,
  ) => Promise<ValidatedHookConfigDraft | undefined>;
  private readonly verifyProjectGrantGenerationImpl?: (
    folderId: string,
  ) => Promise<number | undefined>;
  private readonly store: SingleUseTtlStore<StoredHookEditEntry>;
  private readonly folderGrantGenerations = new Map<string, number>();
  private promptInFlight = false;
  private disposed = false;

  constructor(options: HookConfigManagerOptions) {
    this.getParentWindow = options.getParentWindow;
    this.store = new SingleUseTtlStore<StoredHookEditEntry>({
      ttlMs: options.ttlMs ?? DEFAULT_TTL_MS,
      maxEntries: MAX_STORED_ENTRIES,
    });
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
    this.store.deleteWhere(
      (entry) => entry.scope === 'project' && entry.folderId === folderId,
    );
    return nextGen;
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
      const editId = `hook-${randomUUID()}`;
      const expiresAtMs = this.store.set(editId, {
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
    const entry = this.store.consume(trimmed);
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
