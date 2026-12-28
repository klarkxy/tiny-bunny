import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type {
  CoreMcpServerCreateInput,
  CoreMcpServerEditMeta,
  CoreMcpServerUpdateInput,
} from '@tiny-bunny/core-contract';
import type {
  CliMcpServerEdit,
  CliMcpTransport,
} from '@tiny-bunny/shared-contract';
import { BrowserWindow, session, shell } from 'electron';

import { assertSafeElectronDataDir } from './core-manager.js';

export type McpConfigSecretMode = 'keep' | 'merge' | 'replace' | 'clear';

export interface ValidatedMcpConfigDraft {
  readonly name: string;
  readonly transport: CliMcpTransport;
  readonly enabled: boolean;
  readonly timeoutMs?: number | null;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly envMode: McpConfigSecretMode;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly headersMode: McpConfigSecretMode;
}

export interface McpConfigPromptInitial {
  readonly mode: 'create' | 'update';
  readonly meta?: CoreMcpServerEditMeta;
}

export interface McpOAuthPromptParams {
  readonly serverName: string;
  readonly authUrl: string;
  readonly sourceLabel?: string;
  readonly authorizationHost?: string;
  readonly requiresConfirmation?: boolean;
}

export type McpOAuthPromptOutcome =
  | { readonly action: 'complete'; readonly callbackUrl: string }
  | { readonly action: 'continue' }
  | { readonly action: 'cancel' };

export interface McpConfigManagerOptions {
  readonly getParentWindow: () => BrowserWindow | null;
  readonly ttlMs?: number;
  readonly promptConfig?: (
    initial: McpConfigPromptInitial,
  ) => Promise<ValidatedMcpConfigDraft | undefined>;
  readonly openExternal?: (url: string) => Promise<void>;
}

interface StoredMcpConfigEntry {
  readonly mode: 'create' | 'update';
  readonly serverId?: string;
  readonly draft: ValidatedMcpConfigDraft;
  readonly expiresAt: number;
}

interface StoredLocalPluginEntry {
  readonly directoryPath: string;
  readonly name: string;
  readonly expiresAt: number;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MAX_STORED_ENTRIES = 24;
const MAX_NAME_LENGTH = 128;
const MAX_COMMAND_LENGTH = 1_024;
const MAX_ARGS_COUNT = 128;
const MAX_ARG_LENGTH = 2_048;
const MAX_KV_ENTRIES = 64;
const MAX_KV_VALUE_LENGTH = 4_096;
const MAX_CALLBACK_URL_LENGTH = 4_096;
const MAX_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 1_000;

const VALID_TRANSPORTS = new Set<CliMcpTransport>([
  'stdio',
  'http',
  'streamable-http',
  'sse',
]);
const VALID_SECRET_MODES = new Set<McpConfigSecretMode>([
  'keep',
  'merge',
  'replace',
  'clear',
]);
const SAFE_MCP_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const FORBIDDEN_MCP_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
const RESERVED_MCP_ORIGIN_PREFIXES = [
  'project:',
  'plugin:',
  'builtin:',
  'user:',
] as const;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const PLUGIN_MANIFEST_CANDIDATES = [
  '.minimax-plugin/plugin.json',
  'plugin.json',
  '.codex-plugin/plugin.json',
  '.claude-plugin/plugin.json',
] as const;

const MCP_PROMPT_SCHEME = 'tiny-bunny-mcp';
const MCP_PROMPT_HOST = 'editor';
const MCP_ENTRY_URL = `${MCP_PROMPT_SCHEME}://${MCP_PROMPT_HOST}/entry`;
const MCP_SUBMIT_URL = `${MCP_PROMPT_SCHEME}://${MCP_PROMPT_HOST}/submit`;
const MCP_CANCEL_URL = `${MCP_PROMPT_SCHEME}://${MCP_PROMPT_HOST}/cancel`;
const MCP_OPEN_URL = `${MCP_PROMPT_SCHEME}://${MCP_PROMPT_HOST}/open-external`;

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

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === '127.0.0.1' ||
    lower === 'localhost' ||
    lower === '[::1]' ||
    lower === '::1'
  );
}

export function assertSafeMcpRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new Error('请填写有效的服务地址（不能包含换行或控制字符）。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      '服务地址格式无效，请填写完整的 https:// 或本机 http:// 地址。',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('服务地址仅支持 https:// 或本机 http:// 协议。');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error('非本机远程服务地址仅支持 https:// 协议。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('服务地址中不能内嵌账号或密码，请使用请求头配置凭据。');
  }
  return parsed.toString();
}

export function assertSafeMcpAuthUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new Error('授权链接无效，已拒绝打开。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('授权链接格式无效，已拒绝打开。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('授权链接仅支持 https:// 或本机回环 http:// 协议。');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      '已拦截非本机明文 HTTP 授权链接，仅允许 HTTPS 或本机回环地址。',
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('授权链接不能包含内嵌账号密码。');
  }
  return parsed.toString();
}

function isSameOrSubpath(targetPath: string, rootPath: string): boolean {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRoot = path.resolve(rootPath);
  const normTarget =
    process.platform === 'win32'
      ? resolvedTarget.toLowerCase()
      : resolvedTarget;
  const normRoot =
    process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const rel = path.relative(normRoot, normTarget);
  return (
    rel === '' ||
    (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
  );
}

function parseKeyValueLines(
  rawText: string,
  separator: '=' | ':',
  label: string,
): Readonly<Record<string, string>> {
  const lines = rawText
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > MAX_KV_ENTRIES) {
    throw new Error(`${label}条目数不能超过 ${MAX_KV_ENTRIES} 项。`);
  }
  const out: Record<string, string> = {};
  for (const line of lines) {
    const idx = line.indexOf(separator);
    if (idx <= 0) {
      throw new Error(
        `${label}格式无效：「${line}」，请使用「键${separator}值」格式。`,
      );
    }
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!key || hasControlChars(key) || hasControlChars(value)) {
      throw new Error(`${label}的键或值包含非法字符。`);
    }
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`${label}包含保留键名「${key}」。`);
    }
    if (separator === '=' && !ENV_KEY_RE.test(key)) {
      throw new Error(
        `环境变量名「${key}」不合法，仅允许字母、数字、下划线、点或连字符。`,
      );
    }
    if (separator === ':' && !HEADER_NAME_RE.test(key)) {
      throw new Error(`请求头名称「${key}」包含非法字符。`);
    }
    if (value.length > MAX_KV_VALUE_LENGTH) {
      throw new Error(`${label}「${key}」的值超过长度限制。`);
    }
    out[key] = value;
  }
  return out;
}

function validateSubmittedPayload(
  raw: unknown,
  mode: 'create' | 'update',
  previousMeta?: CoreMcpServerEditMeta,
): ValidatedMcpConfigDraft {
  if (!raw || typeof raw !== 'object') {
    throw new Error('提交的数据格式无效。');
  }
  const body = raw as Record<string, unknown>;

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (mode === 'update' && previousMeta) {
    if (name !== previousMeta.name) {
      throw new Error('不支持修改已有外部工具的名称，请保持原名称不变。');
    }
  } else {
    if (
      !name ||
      name.length > MAX_NAME_LENGTH ||
      FORBIDDEN_MCP_NAMES.has(name) ||
      !SAFE_MCP_SERVER_NAME_RE.test(name)
    ) {
      throw new Error(
        '工具名称须以英文字母或数字开头，仅可包含字母、数字和 . _ : @ -（最多 128 字符，如 my-knowledge-base）。',
      );
    }
    if (name.includes('..') || name.includes('/') || name.includes('\\')) {
      throw new Error('工具名称不允许包含连续点号（..）或路径分隔符。');
    }
    const lowerName = name.toLowerCase();
    if (
      RESERVED_MCP_ORIGIN_PREFIXES.some((prefix) =>
        lowerName.startsWith(prefix),
      )
    ) {
      throw new Error(
        '工具名称不能使用保留前缀 project:、plugin:、builtin: 或 user:。',
      );
    }
  }

  const transport = body.transport;
  if (
    typeof transport !== 'string' ||
    !VALID_TRANSPORTS.has(transport as CliMcpTransport)
  ) {
    throw new Error('请选择有效的连接方式。');
  }
  const validTransport = transport as CliMcpTransport;

  const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;

  let timeoutMs: number | null | undefined;
  const rawTimeout =
    body.timeoutMs !== undefined && body.timeoutMs !== null
      ? String(body.timeoutMs).trim()
      : '';
  if (rawTimeout !== '') {
    const parsedTimeout = Number(rawTimeout);
    if (
      !Number.isInteger(parsedTimeout) ||
      parsedTimeout < MIN_TIMEOUT_MS ||
      parsedTimeout > MAX_TIMEOUT_MS
    ) {
      throw new Error(
        `超时时间需为 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} 毫秒之间的整数。`,
      );
    }
    timeoutMs = parsedTimeout;
  } else if (mode === 'update') {
    timeoutMs = null;
  }

  const previousTransport = previousMeta?.transport;
  const transportChanged =
    mode === 'update' &&
    previousTransport !== undefined &&
    previousTransport !== validTransport;

  if (validTransport === 'stdio') {
    const command = typeof body.command === 'string' ? body.command.trim() : '';
    if ((mode === 'create' || transportChanged) && !command) {
      throw new Error('本机程序模式需要填写启动命令。');
    }
    if (
      command &&
      (command.length > MAX_COMMAND_LENGTH || hasControlChars(command))
    ) {
      throw new Error('启动命令长度超限或包含非法字符。');
    }

    const argsModified =
      mode === 'create' || transportChanged || body.argsModified === true;
    let args: string[] | undefined;
    if (argsModified) {
      const argsText = typeof body.argsText === 'string' ? body.argsText : '';
      args = argsText === '' ? [] : argsText.split(/\r?\n/u);
      if (args.length > MAX_ARGS_COUNT) {
        throw new Error(`启动参数不能超过 ${MAX_ARGS_COUNT} 项。`);
      }
      for (const arg of args) {
        if (arg.length > MAX_ARG_LENGTH || arg.includes('\u0000')) {
          throw new Error('启动参数长度超限或包含非法空字符。');
        }
      }
    }

    const rawEnvMode =
      typeof body.envMode === 'string' &&
      VALID_SECRET_MODES.has(body.envMode as McpConfigSecretMode)
        ? (body.envMode as McpConfigSecretMode)
        : mode === 'update'
          ? 'keep'
          : 'replace';
    const envText = typeof body.envText === 'string' ? body.envText : '';
    const env =
      rawEnvMode === 'keep' || rawEnvMode === 'clear'
        ? undefined
        : parseKeyValueLines(envText, '=', '环境变量');

    return {
      name,
      transport: validTransport,
      enabled,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(command ? { command } : {}),
      ...(args !== undefined ? { args } : {}),
      ...(env !== undefined ? { env } : {}),
      envMode: rawEnvMode,
      headersMode: 'keep',
    };
  }

  const switchingToRemote = mode === 'update' && previousTransport === 'stdio';
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if ((mode === 'create' || switchingToRemote) && !rawUrl) {
    throw new Error('远程服务模式需要填写服务地址。');
  }
  const url = rawUrl ? assertSafeMcpRemoteUrl(rawUrl) : undefined;

  const rawHeadersMode =
    typeof body.headersMode === 'string' &&
    VALID_SECRET_MODES.has(body.headersMode as McpConfigSecretMode)
      ? (body.headersMode as McpConfigSecretMode)
      : mode === 'update'
        ? 'keep'
        : 'replace';
  const headersText =
    typeof body.headersText === 'string' ? body.headersText : '';
  const headers =
    rawHeadersMode === 'keep' || rawHeadersMode === 'clear'
      ? undefined
      : parseKeyValueLines(headersText, ':', '请求头');

  return {
    name,
    transport: validTransport,
    enabled,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(url ? { url } : {}),
    ...(headers !== undefined ? { headers } : {}),
    envMode: 'keep',
    headersMode: rawHeadersMode,
  };
}

export function toCoreMcpCreateInput(
  draft: ValidatedMcpConfigDraft,
): CoreMcpServerCreateInput {
  return {
    name: draft.name,
    transport: draft.transport,
    enabled: draft.enabled,
    ...(typeof draft.timeoutMs === 'number'
      ? { timeoutMs: draft.timeoutMs }
      : {}),
    ...(draft.command ? { command: draft.command } : {}),
    ...(draft.args ? { args: draft.args } : {}),
    ...(draft.env && Object.keys(draft.env).length > 0
      ? { env: draft.env }
      : {}),
    ...(draft.url ? { url: draft.url } : {}),
    ...(draft.headers && Object.keys(draft.headers).length > 0
      ? { headers: draft.headers }
      : {}),
  };
}

export function toCoreMcpUpdateInput(
  draft: ValidatedMcpConfigDraft,
): CoreMcpServerUpdateInput {
  return {
    name: draft.name,
    transport: draft.transport,
    enabled: draft.enabled,
    ...(draft.timeoutMs !== undefined ? { timeoutMs: draft.timeoutMs } : {}),
    ...(draft.command ? { command: draft.command } : {}),
    ...(draft.args ? { args: draft.args } : {}),
    ...(draft.envMode === 'clear'
      ? { clearEnv: true }
      : draft.envMode === 'replace'
        ? { clearEnv: true, ...(draft.env ? { env: draft.env } : {}) }
        : draft.envMode === 'merge' && draft.env
          ? { env: draft.env }
          : {}),
    ...(draft.url ? { url: draft.url } : {}),
    ...(draft.headersMode === 'clear'
      ? { clearHeaders: true }
      : draft.headersMode === 'replace'
        ? {
            clearHeaders: true,
            ...(draft.headers ? { headers: draft.headers } : {}),
          }
        : draft.headersMode === 'merge' && draft.headers
          ? { headers: draft.headers }
          : {}),
  };
}

function buildMcpEditorHtml(
  initial: McpConfigPromptInitial,
  nonce: string,
): string {
  const isUpdate = initial.mode === 'update';
  const meta = initial.meta;
  const title = isUpdate ? '编辑外部工具配置' : '新增外部工具配置';
  const initialTransport: CliMcpTransport =
    meta?.transport ?? 'streamable-http';
  const initialName = meta?.name ?? '';
  const initialEnabled = meta?.enabled ?? true;
  const initialTimeout =
    meta?.timeoutMs !== undefined ? String(meta.timeoutMs) : '';
  const initialCommand = meta?.command ?? '';
  const initialArgsText = meta?.args?.length ? meta.args.join('\n') : '';
  const initialUrl = meta?.url ?? '';
  const envKeysNote = meta?.envKeys?.length
    ? `当前已保存键名（不回显值）：${meta.envKeys.join('、')}`
    : '';
  const headerKeysNote = meta?.headerKeys?.length
    ? `当前已保存键名（不回显值）：${meta.headerKeys.join('、')}`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src ${MCP_PROMPT_SCHEME}://${MCP_PROMPT_HOST};" />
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
    textarea { resize: vertical; min-height: 62px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    input:focus, select:focus, textarea:focus { border-color: var(--rose); }
    .section { display: flex; flex-direction: column; gap: 8px; padding: 10px 11px; border-radius: 11px; background: var(--alt); border: 1px solid var(--line); }
    .hidden { display: none !important; }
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
  <p class="desc">${
    isUpdate
      ? '敏感环境变量与请求头不会回显。默认保留原有敏感配置，仅在你明确选择「补充/覆盖」「完全替换」或「清空」时改动。'
      : '启动命令、环境变量与访问请求头仅在本机安全窗口采集并直接交给核心服务，不会经过页面。'
  }</p>
  <form id="mcp-form" autocomplete="off">
    <div class="row">
      <label class="field">
        工具名称${isUpdate ? '（不可修改）' : ''}
        <input id="name-input" type="text" maxlength="128" placeholder="例如 my-knowledge-base" value="${escapeHtml(initialName)}"${isUpdate ? ' readonly' : ''} required />
        ${isUpdate ? '' : '<small>英文或数字开头，支持字母、数字及 . _ @ -</small>'}
      </label>
      <label class="field">
        连接方式
        <select id="transport-select">
          <option value="streamable-http"${initialTransport === 'streamable-http' ? ' selected' : ''}>远程流式服务（Streamable HTTP）</option>
          <option value="http"${initialTransport === 'http' ? ' selected' : ''}>远程接口（HTTP）</option>
          <option value="sse"${initialTransport === 'sse' ? ' selected' : ''}>实时事件流（SSE）</option>
          <option value="stdio"${initialTransport === 'stdio' ? ' selected' : ''}>本机程序（标准输入输出）</option>
        </select>
      </label>
    </div>

    <div class="row">
      <label class="field">
        超时时间（毫秒，可选）
        <input id="timeout-input" type="number" min="1000" max="600000" step="1" placeholder="留空使用默认" value="${escapeHtml(initialTimeout)}" />
      </label>
      <label class="check" style="margin-top: 18px;">
        <input id="enabled-input" type="checkbox"${initialEnabled ? ' checked' : ''} />
        <span>保存后立即启用</span>
      </label>
    </div>

    <div id="stdio-section" class="section${initialTransport === 'stdio' ? '' : ' hidden'}">
      <label class="field">
        启动命令${isUpdate ? '（留空则保留原命令）' : ''}
        <input id="command-input" type="text" placeholder="例如 npx 或 python" value="${escapeHtml(initialCommand)}" />
      </label>
      <label class="field">
        启动参数（每行一个，可选）
        <textarea id="args-input" placeholder="-y&#10;@modelcontextprotocol/server-filesystem">${escapeHtml(initialArgsText)}</textarea>
      </label>
      ${
        isUpdate
          ? `<label class="field">
              敏感环境变量处理方式
              <select id="env-mode-select">
                <option value="keep" selected>保留原有环境变量不变</option>
                <option value="merge">补充或覆盖以下条目（保留其余原项）</option>
                <option value="replace">完全替换为以下条目</option>
                <option value="clear">清空全部环境变量</option>
              </select>
              ${envKeysNote ? `<small>${escapeHtml(envKeysNote)}</small>` : ''}
            </label>`
          : ''
      }
      <label class="field" id="env-text-wrap">
        环境变量（每行一项 KEY=VALUE，可选）
        <textarea id="env-input" placeholder="API_TOKEN=你的凭据"></textarea>
      </label>
    </div>

    <div id="remote-section" class="section${initialTransport === 'stdio' ? ' hidden' : ''}">
      <label class="field">
        服务地址${isUpdate ? '（留空则保留原地址）' : ''}
        <input id="url-input" type="text" placeholder="例如 https://mcp.example.com/mcp" value="${escapeHtml(initialUrl)}" />
        <small>非本机地址仅支持 https:// 协议，不能内嵌账号密码。</small>
      </label>
      ${
        isUpdate
          ? `<label class="field">
              敏感请求头处理方式
              <select id="headers-mode-select">
                <option value="keep" selected>保留原有请求头不变</option>
                <option value="merge">补充或覆盖以下条目（保留其余原项）</option>
                <option value="replace">完全替换为以下条目</option>
                <option value="clear">清空全部请求头</option>
              </select>
              ${headerKeysNote ? `<small>${escapeHtml(headerKeysNote)}</small>` : ''}
            </label>`
          : ''
      }
      <label class="field" id="headers-text-wrap">
        自定义请求头（每行一项 Name: Value，可选）
        <textarea id="headers-input" placeholder="Authorization: Bearer 你的令牌"></textarea>
      </label>
    </div>

    <div class="err" id="err-box" role="alert"></div>
    <div class="actions">
      <button type="button" id="cancel-btn">取消</button>
      <button type="submit" class="primary" id="submit-btn">${isUpdate ? '确认更新' : '确认创建'}</button>
    </div>
  </form>
  <script nonce="${nonce}">
    (() => {
      const nonce = ${safeInlineJson(nonce)};
      const isUpdate = ${safeInlineJson(isUpdate)};
      const form = document.getElementById('mcp-form');
      const nameInput = document.getElementById('name-input');
      const transportSelect = document.getElementById('transport-select');
      const timeoutInput = document.getElementById('timeout-input');
      const enabledInput = document.getElementById('enabled-input');
      const stdioSection = document.getElementById('stdio-section');
      const remoteSection = document.getElementById('remote-section');
      const commandInput = document.getElementById('command-input');
      const argsInput = document.getElementById('args-input');
      const envModeSelect = document.getElementById('env-mode-select');
      const envTextWrap = document.getElementById('env-text-wrap');
      const envInput = document.getElementById('env-input');
      const urlInput = document.getElementById('url-input');
      const headersModeSelect = document.getElementById('headers-mode-select');
      const headersTextWrap = document.getElementById('headers-text-wrap');
      const headersInput = document.getElementById('headers-input');
      const errBox = document.getElementById('err-box');
      const cancelBtn = document.getElementById('cancel-btn');
      const submitBtn = document.getElementById('submit-btn');
      let busy = false;
      let argsModified = false;

      argsInput.addEventListener('input', () => {
        argsModified = true;
      });

      const syncVisibility = () => {
        const isStdio = transportSelect.value === 'stdio';
        stdioSection.classList.toggle('hidden', !isStdio);
        remoteSection.classList.toggle('hidden', isStdio);
        if (envModeSelect && envTextWrap) {
          const hideEnv = envModeSelect.value === 'keep' || envModeSelect.value === 'clear';
          envTextWrap.classList.toggle('hidden', hideEnv);
        }
        if (headersModeSelect && headersTextWrap) {
          const hideHeaders = headersModeSelect.value === 'keep' || headersModeSelect.value === 'clear';
          headersTextWrap.classList.toggle('hidden', hideHeaders);
        }
      };

      transportSelect.addEventListener('change', syncVisibility);
      if (envModeSelect) envModeSelect.addEventListener('change', syncVisibility);
      if (headersModeSelect) headersModeSelect.addEventListener('change', syncVisibility);
      syncVisibility();

      const cancel = async () => {
        if (busy) return;
        busy = true;
        submitBtn.disabled = true;
        cancelBtn.disabled = true;
        try {
          await fetch(${JSON.stringify(MCP_CANCEL_URL)}, {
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
            transport: transportSelect.value,
            enabled: enabledInput.checked,
            timeoutMs: timeoutInput.value,
            command: commandInput.value,
            argsText: argsInput.value,
            argsModified,
            envMode: envModeSelect ? envModeSelect.value : (isUpdate ? 'keep' : 'replace'),
            envText: envInput.value,
            url: urlInput.value,
            headersMode: headersModeSelect ? headersModeSelect.value : (isUpdate ? 'keep' : 'replace'),
            headersText: headersInput.value,
          };
          const res = await fetch(${JSON.stringify(MCP_SUBMIT_URL)}, {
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

function buildMcpAuthPromptHtml(
  params: McpOAuthPromptParams,
  safeUrl: string,
  nonce: string,
): string {
  const hostNote = params.authorizationHost
    ? `授权域名：${params.authorizationHost}`
    : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src ${MCP_PROMPT_SCHEME}://${MCP_PROMPT_HOST};" />
  <title>外部工具网页授权</title>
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
    body { background: var(--paper); color: var(--ink); padding: 18px 20px; display: flex; flex-direction: column; gap: 11px; user-select: none; }
    h1 { font-size: 16px; font-weight: 600; }
    p { font-size: 12px; color: var(--muted); }
    .url-box { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 10px; background: var(--alt); border: 1px solid var(--line); }
    .url-text { flex: 1; min-width: 0; font-size: 11.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; user-select: text; }
    input { width: 100%; padding: 8px 10px; border-radius: 9px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); font-size: 12.5px; outline: none; }
    input:focus { border-color: var(--rose); }
    .err { color: var(--rose); font-size: 12px; min-height: 16px; }
    .actions { display: flex; justify-content: flex-end; gap: 8px; }
    button { border: 1px solid var(--line); background: var(--surface); color: var(--ink); border-radius: 9px; padding: 7px 13px; font-size: 13px; cursor: pointer; }
    button:hover { background: var(--alt); }
    button.primary { background: var(--rose); border-color: var(--rose); color: var(--on); font-weight: 600; }
  </style>
</head>
<body>
  <h1>授权外部工具「${escapeHtml(params.serverName)}」</h1>
  <p>请核对下方授权地址后在浏览器中完成登录。若网页未自动跳回，可将回调地址粘贴到下方输入框提交。${hostNote ? `（${escapeHtml(hostNote)}）` : ''}</p>
  <div class="url-box">
    <span class="url-text" title="${escapeHtml(safeUrl)}">${escapeHtml(safeUrl)}</span>
    <button type="button" id="copy-btn">复制链接</button>
    <button type="button" id="open-btn">打开授权页</button>
  </div>
  <form id="auth-form" autocomplete="off">
    <input id="callback-input" type="text" placeholder="可选：如网页未自动回调，请粘贴完整回调地址" />
    <div class="err" id="err-box" role="alert"></div>
    <div class="actions">
      <button type="button" id="cancel-btn">取消授权</button>
      <button type="submit" class="primary" id="submit-btn">已完成网页授权</button>
    </div>
  </form>
  <script nonce="${nonce}">
    (() => {
      const nonce = ${safeInlineJson(nonce)};
      const safeUrl = ${safeInlineJson(safeUrl)};
      const copyBtn = document.getElementById('copy-btn');
      const openBtn = document.getElementById('open-btn');
      const cancelBtn = document.getElementById('cancel-btn');
      const form = document.getElementById('auth-form');
      const callbackInput = document.getElementById('callback-input');
      const errBox = document.getElementById('err-box');
      let busy = false;

      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(safeUrl);
          copyBtn.textContent = '已复制';
          setTimeout(() => { copyBtn.textContent = '复制链接'; }, 1400);
        } catch {
          errBox.textContent = '复制失败，请手动选中上方链接复制。';
        }
      });

      openBtn.addEventListener('click', async () => {
        errBox.textContent = '';
        openBtn.disabled = true;
        try {
          const res = await fetch(${JSON.stringify(MCP_OPEN_URL)}, {
            method: 'POST',
            headers: { 'X-Prompt-Nonce': nonce },
          });
          if (!res.ok) {
            const detail = (await res.text().catch(() => '')).trim();
            errBox.textContent = detail || '无法自动打开浏览器，请点击「复制链接」后手动在浏览器中完成授权。';
          }
        } catch {
          errBox.textContent = '无法自动打开浏览器，请点击「复制链接」后手动在浏览器中完成授权。';
        } finally {
          openBtn.disabled = false;
        }
      });
      cancelBtn.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        try {
          await fetch(${JSON.stringify(MCP_CANCEL_URL)}, {
            method: 'POST',
            headers: { 'X-Prompt-Nonce': nonce },
          });
        } catch { window.close(); }
      });
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (busy) return;
        busy = true;
        errBox.textContent = '';
        try {
          const res = await fetch(${JSON.stringify(MCP_SUBMIT_URL)}, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Prompt-Nonce': nonce },
            body: JSON.stringify({ callbackUrl: callbackInput.value }),
          });
          if (!res.ok) {
            errBox.textContent = (await res.text().catch(() => '')) || '提交失败，请重试。';
            busy = false;
          }
        } catch {
          errBox.textContent = '提交失败，请重试。';
          busy = false;
        }
      });
    })();
  </script>
</body>
</html>`;
}

async function openIsolatedMcpEditorWindow(
  parent: BrowserWindow | null,
  initial: McpConfigPromptInitial,
): Promise<ValidatedMcpConfigDraft | undefined> {
  const nonce = randomBytes(24).toString('hex');
  const partition = `temp:tiny-bunny-mcp-${randomUUID()}`;
  const editorSession = session.fromPartition(partition, { cache: false });
  const html = buildMcpEditorHtml(initial, nonce);

  return new Promise<ValidatedMcpConfigDraft | undefined>((resolve) => {
    let settled = false;
    let win: BrowserWindow | null = null;

    const cleanupAndResolve = (value: ValidatedMcpConfigDraft | undefined) => {
      if (settled) return;
      settled = true;
      try {
        editorSession.protocol.unhandle(MCP_PROMPT_SCHEME);
      } catch {
        // Ignore if already unmounted.
      }
      void editorSession.clearStorageData().catch(() => undefined);
      if (win && !win.isDestroyed()) {
        try {
          win.close();
        } catch {
          // Ignore close errors.
        }
      }
      win = null;
      resolve(value);
    };

    editorSession.protocol.handle(MCP_PROMPT_SCHEME, async (request) => {
      const url = request.url;
      if (request.method === 'GET' && url === MCP_ENTRY_URL) {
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

      if (request.method === 'POST' && url === MCP_CANCEL_URL) {
        queueMicrotask(() => cleanupAndResolve(undefined));
        return new Response('cancelled', { status: 200 });
      }

      if (request.method === 'POST' && url === MCP_SUBMIT_URL) {
        try {
          const parsed = (await request.json()) as unknown;
          const validated = validateSubmittedPayload(
            parsed,
            initial.mode,
            initial.meta,
          );
          queueMicrotask(() => cleanupAndResolve(validated));
          return new Response('ok', { status: 200 });
        } catch (err) {
          return new Response(
            err instanceof Error ? err.message : '配置内容无效，请检查后重试。',
            { status: 400 },
          );
        }
      }

      return new Response('Not Found', { status: 404 });
    });

    win = new BrowserWindow({
      width: 520,
      height: initial.mode === 'update' ? 610 : 540,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      modal: Boolean(parent && !parent.isDestroyed()),
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      title:
        initial.mode === 'update' ? '编辑外部工具配置' : '新增外部工具配置',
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
      if (targetUrl !== MCP_ENTRY_URL) event.preventDefault();
    });
    win.webContents.on('will-redirect', (event, targetUrl) => {
      if (targetUrl !== MCP_ENTRY_URL) event.preventDefault();
    });
    win.once('ready-to-show', () => {
      if (win && !win.isDestroyed()) {
        win.show();
        win.focus();
      }
    });
    win.once('closed', () => cleanupAndResolve(undefined));
    void win.loadURL(MCP_ENTRY_URL).catch(() => cleanupAndResolve(undefined));
  });
}

async function openIsolatedMcpAuthWindow(
  parent: BrowserWindow | null,
  params: McpOAuthPromptParams,
  openExternalFn: (url: string) => Promise<void>,
): Promise<McpOAuthPromptOutcome> {
  const safeUrl = assertSafeMcpAuthUrl(params.authUrl);
  const nonce = randomBytes(24).toString('hex');
  const partition = `temp:tiny-bunny-mcp-auth-${randomUUID()}`;
  const authSession = session.fromPartition(partition, { cache: false });
  const html = buildMcpAuthPromptHtml(params, safeUrl, nonce);

  return new Promise<McpOAuthPromptOutcome>((resolve) => {
    let settled = false;
    let win: BrowserWindow | null = null;

    const cleanupAndResolve = (outcome: McpOAuthPromptOutcome) => {
      if (settled) return;
      settled = true;
      try {
        authSession.protocol.unhandle(MCP_PROMPT_SCHEME);
      } catch {
        // Ignore if already unmounted.
      }
      void authSession.clearStorageData().catch(() => undefined);
      if (win && !win.isDestroyed()) {
        try {
          win.close();
        } catch {
          // Ignore close errors.
        }
      }
      win = null;
      resolve(outcome);
    };

    authSession.protocol.handle(MCP_PROMPT_SCHEME, async (request) => {
      const url = request.url;
      if (request.method === 'GET' && url === MCP_ENTRY_URL) {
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
      if (request.method === 'POST' && url === MCP_OPEN_URL) {
        try {
          await openExternalFn(safeUrl);
          return new Response('ok', { status: 200 });
        } catch (err) {
          return new Response(
            err instanceof Error
              ? `无法打开浏览器：${err.message}`
              : '无法自动打开浏览器，请复制链接手动打开。',
            { status: 500 },
          );
        }
      }
      if (request.method === 'POST' && url === MCP_CANCEL_URL) {
        queueMicrotask(() => cleanupAndResolve({ action: 'cancel' }));
        return new Response('cancelled', { status: 200 });
      }
      if (request.method === 'POST' && url === MCP_SUBMIT_URL) {
        try {
          const parsed = (await request.json()) as { callbackUrl?: unknown };
          const rawCallback =
            typeof parsed?.callbackUrl === 'string'
              ? parsed.callbackUrl.trim()
              : '';
          if (!rawCallback) {
            queueMicrotask(() => cleanupAndResolve({ action: 'continue' }));
            return new Response('ok', { status: 200 });
          }
          if (
            rawCallback.length > MAX_CALLBACK_URL_LENGTH ||
            hasControlChars(rawCallback)
          ) {
            return new Response('回调地址格式无效。', { status: 400 });
          }
          assertSafeMcpAuthUrl(rawCallback);
          queueMicrotask(() =>
            cleanupAndResolve({ action: 'complete', callbackUrl: rawCallback }),
          );
          return new Response('ok', { status: 200 });
        } catch (err) {
          return new Response(
            err instanceof Error ? err.message : '回调地址格式无效。',
            { status: 400 },
          );
        }
      }
      return new Response('Not Found', { status: 404 });
    });

    win = new BrowserWindow({
      width: 480,
      height: 310,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      modal: Boolean(parent && !parent.isDestroyed()),
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      title: `授权 ${params.serverName}`,
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        session: authSession,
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
      if (targetUrl !== MCP_ENTRY_URL) event.preventDefault();
    });
    win.webContents.on('will-redirect', (event, targetUrl) => {
      if (targetUrl !== MCP_ENTRY_URL) event.preventDefault();
    });
    win.once('ready-to-show', () => {
      if (win && !win.isDestroyed()) {
        win.show();
        win.focus();
      }
    });
    win.once('closed', () => cleanupAndResolve({ action: 'cancel' }));
    void win
      .loadURL(MCP_ENTRY_URL)
      .catch(() => cleanupAndResolve({ action: 'cancel' }));
  });
}

export class MainMcpConfigManager {
  private readonly getParentWindow: () => BrowserWindow | null;
  private readonly ttlMs: number;
  private readonly promptConfigImpl: (
    initial: McpConfigPromptInitial,
  ) => Promise<ValidatedMcpConfigDraft | undefined>;
  private readonly openExternalImpl: (url: string) => Promise<void>;
  private readonly store = new Map<string, StoredMcpConfigEntry>();
  private promptInFlight = false;

  constructor(options: McpConfigManagerOptions) {
    this.getParentWindow = options.getParentWindow;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.openExternalImpl =
      options.openExternal ??
      ((url: string) => shell.openExternal(assertSafeMcpAuthUrl(url)));
    this.promptConfigImpl =
      options.promptConfig ??
      ((initial) =>
        openIsolatedMcpEditorWindow(this.getParentWindow(), initial));
  }

  private pruneExpired(now = Date.now()): void {
    for (const [id, entry] of this.store) {
      if (entry.expiresAt <= now) this.store.delete(id);
    }
    while (this.store.size > MAX_STORED_ENTRIES) {
      const oldestKey = this.store.keys().next().value;
      if (!oldestKey) break;
      this.store.delete(oldestKey);
    }
  }

  async openExternalAuthUrl(rawUrl: string): Promise<void> {
    const safeUrl = assertSafeMcpAuthUrl(rawUrl);
    await this.openExternalImpl(safeUrl);
  }

  async promptOAuthLaunch(
    params: McpOAuthPromptParams,
  ): Promise<McpOAuthPromptOutcome> {
    if (this.promptInFlight) {
      throw new Error(
        '已有一个外部工具配置或授权窗口正在打开，请先完成或关闭。',
      );
    }
    this.promptInFlight = true;
    try {
      return await openIsolatedMcpAuthWindow(
        this.getParentWindow(),
        params,
        this.openExternalImpl,
      );
    } finally {
      this.promptInFlight = false;
    }
  }

  async beginEdit(
    initial: McpConfigPromptInitial,
  ): Promise<CliMcpServerEdit | undefined> {
    if (this.promptInFlight) {
      throw new Error('已有一个外部工具配置窗口正在打开，请先完成或关闭。');
    }
    this.promptInFlight = true;
    try {
      const draft = await this.promptConfigImpl(initial);
      if (!draft) return undefined;

      this.pruneExpired();
      const configEditId = `mcp-${randomUUID()}`;
      this.store.set(configEditId, {
        mode: initial.mode,
        ...(initial.meta ? { serverId: initial.meta.id } : {}),
        draft,
        expiresAt: Date.now() + this.ttlMs,
      });

      return {
        configEditId,
        name: draft.name,
        enabled: draft.enabled,
        ...(typeof draft.timeoutMs === 'number'
          ? { timeoutMs: draft.timeoutMs }
          : {}),
      };
    } finally {
      this.promptInFlight = false;
    }
  }

  consumeEdit(
    configEditId: string,
    expectedMode: 'create' | 'update',
    expectedServerId?: string,
  ): ValidatedMcpConfigDraft {
    const trimmed = configEditId.trim();
    if (!trimmed) {
      throw new Error('缺少有效的外部工具配置凭据，请重新打开编辑窗口确认。');
    }
    this.pruneExpired();
    const entry = this.store.get(trimmed);
    // Single-use: always delete on lookup attempt to prevent replay/probing.
    this.store.delete(trimmed);
    if (!entry) {
      throw new Error('外部工具配置已过期或已被使用，请重新打开编辑窗口确认。');
    }
    if (entry.mode !== expectedMode) {
      throw new Error('配置凭据与当前操作类型不匹配，请重新编辑确认。');
    }
    if (expectedMode === 'update' && entry.serverId !== expectedServerId) {
      throw new Error('配置凭据与目标工具不匹配，已作废，请重新编辑确认。');
    }
    return entry.draft;
  }

  dispose(): void {
    this.store.clear();
  }
}

/**
 * Main-process-only TTL + single-use registry for user-picked local plugin directories.
 * Never exposes host paths to the Renderer.
 */
export class MainLocalPluginSelectionStore {
  private readonly ttlMs: number;
  private readonly store = new Map<string, StoredLocalPluginEntry>();

  constructor(ttlMs = DEFAULT_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  private pruneExpired(now = Date.now()): void {
    for (const [id, entry] of this.store) {
      if (entry.expiresAt <= now) this.store.delete(id);
    }
    while (this.store.size > MAX_STORED_ENTRIES) {
      const oldestKey = this.store.keys().next().value;
      if (!oldestKey) break;
      this.store.delete(oldestKey);
    }
  }

  registerSelectedDirectory(
    rawPath: string,
    coreDataDir: string,
  ): { readonly packageSelectionId: string; readonly name: string } {
    // Preserve exact native OS path characters (including trailing spaces on POSIX).
    if (
      typeof rawPath !== 'string' ||
      rawPath.length === 0 ||
      rawPath.includes('\0') ||
      !existsSync(rawPath)
    ) {
      throw new Error('所选本地插件目录不存在。');
    }
    const sourceLstat = lstatSync(rawPath);
    if (sourceLstat.isSymbolicLink()) {
      throw new Error('不支持直接导入符号链接目录作为本地插件。');
    }
    const canonical = realpathSync(rawPath);
    if (!statSync(canonical).isDirectory()) {
      throw new Error('请选择有效的插件目录。');
    }
    assertSafeElectronDataDir(canonical);
    if (isSameOrSubpath(canonical, coreDataDir)) {
      throw new Error('不能导入核心数据目录内的路径作为本地插件。');
    }

    let hasManifest = false;
    for (const rel of PLUGIN_MANIFEST_CANDIDATES) {
      const candidate = path.join(canonical, rel);
      if (!existsSync(candidate)) continue;
      try {
        const lstat = lstatSync(candidate);
        if (lstat.isSymbolicLink() || lstat.isDirectory()) continue;
        const realFile = realpathSync(candidate);
        if (
          statSync(realFile).isFile() &&
          isSameOrSubpath(realFile, canonical)
        ) {
          hasManifest = true;
          break;
        }
      } catch {
        // Ignore unreadable candidate.
      }
    }
    if (!hasManifest) {
      throw new Error(
        '所选目录缺少有效的插件清单文件（.minimax-plugin/plugin.json、plugin.json、.codex-plugin/plugin.json 或 .claude-plugin/plugin.json）。',
      );
    }

    this.pruneExpired();
    const packageSelectionId = `plugsel-${randomUUID()}`;
    const name = path.basename(canonical) || 'local-plugin';
    this.store.set(packageSelectionId, {
      directoryPath: canonical,
      name,
      expiresAt: Date.now() + this.ttlMs,
    });
    return { packageSelectionId, name };
  }

  consumeSelection(packageSelectionId: string): string {
    const trimmed = packageSelectionId.trim();
    if (!trimmed) {
      throw new Error('缺少有效的本地插件选择凭据，请重新选择目录。');
    }
    this.pruneExpired();
    const entry = this.store.get(trimmed);
    this.store.delete(trimmed);
    if (!entry) {
      throw new Error('本地插件目录选择已过期或已被使用，请重新选择目录。');
    }
    return entry.directoryPath;
  }

  dispose(): void {
    this.store.clear();
  }
}
