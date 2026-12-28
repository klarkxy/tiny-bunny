import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  McpAuthStartResult,
  McpAuthState,
  McpAuthStateView,
  McpAuthTarget,
} from '@mavis/local-runtime-v2/cli-service';
import {
  InstalledPluginSource,
  type InstalledPluginSummary,
  type PluginMarketplaceSummary,
  type SkillInfo,
} from '@mavis/protocol/local';

type LocalMcpSessionServer = Parameters<
  TinyBunnyRuntimeHost['cliService']['configureSessionMcpServers']
>[0]['servers'][number];
type LocalMcpServerConfig = LocalMcpSessionServer['config'];

interface LocalMcpPublicServerCapability {
  readonly name: string;
  readonly enabled: boolean;
  readonly transport: 'stdio' | 'http' | 'sse' | 'none';
  readonly description?: string;
  readonly status:
    | 'available'
    | 'configured'
    | 'disabled'
    | 'error'
    | 'unavailable';
  readonly available: boolean;
  readonly error?: string;
  readonly sourceKind: 'builtin' | 'configured';
  readonly sourceScope?: 'project' | 'session';
  readonly managed: boolean;
  readonly tools: readonly {
    readonly name: string;
    readonly description?: string;
  }[];
}

import type {
  CoreMcpAuthStartResponse,
  CoreMcpServerCreateInput,
  CoreMcpServerEditMeta,
  CoreMcpServerUpdateInput,
  CorePluginInstallInput,
  CoreSkillPreviewInput,
} from '@tiny-bunny/core-contract';
import type {
  CliInstalledPlugin,
  CliMcpAuthAttempt,
  CliMcpAuthState,
  CliMcpProbeResult,
  CliMcpServer,
  CliMcpSessionOverride,
  CliMcpTransport,
  CliPluginListing,
  CliSkill,
  CliSkillHubCatalog,
  CliSkillHubItem,
  CliSkillOrigin,
  CliSkillPreview,
  Connection,
  ConversationId,
} from '@tiny-bunny/shared-contract';
import type { TinyBunnyRuntimeHost } from '../runtime-host.js';
import { HttpError } from './validation.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const RESERVED_ORIGIN_PREFIXES = [
  'project:',
  'plugin:',
  'builtin:',
  'user:',
] as const;
const SAFE_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const SAFE_PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u;
function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasForbiddenHeaderValueChar(text: string): boolean {
  return text.includes('\r') || text.includes('\n') || text.includes('\0');
}

const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_LOCAL_PLUGIN_FILES = 2_000;
const MAX_LOCAL_PLUGIN_BYTES = 50 * 1024 * 1024;
const SKILL_PREVIEW_TTL_MS = 5 * 60_000;
const MAX_SKILL_PREVIEWS = 50;
const MCP_ATTEMPT_TTL_MS = 15 * 60_000;
const MAX_MCP_ATTEMPTS = 100;

const VALID_TRANSPORTS: ReadonlySet<CliMcpTransport> = new Set([
  'stdio',
  'http',
  'streamable-http',
  'sse',
]);

export interface VisibleConversationSessionContext {
  readonly conversationId: ConversationId;
  readonly sessionId: string;
  readonly workspaceDir?: string;
  readonly agentName?: string;
}

export interface CliExtensionsServiceDeps {
  readonly dataDir: string;
  readonly isOfflineMode: () => boolean;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly getBunnyMainSessionId: () => string | undefined;
  readonly getBunnyAgentName: () => string;
  readonly resolveVisibleConversationSession: (
    conversationId: string,
  ) => Promise<VisibleConversationSessionContext | undefined>;
  readonly stopMiniAppIfRunning: (appId: string) => Promise<void>;
  readonly removeMiniAppFromBoard: (appId: string) => void;
  readonly refreshRuntimeCapabilities: () => Promise<void>;
  readonly syncAuthoritativeConnection: (connection: Connection) => void;
  readonly removeAuthoritativeConnection: (id: string) => void;
  readonly listConnections: () => readonly Connection[];
  readonly hasBoardMiniApp: (appId: string) => boolean;
  readonly onSkillsChanged?: () => void;
}

interface PersistedExtensionsState {
  readonly version: 1;
  readonly sessionMcpOverrides: Record<string, readonly string[]>;
  readonly managedPluginConnectionIds: readonly string[];
  readonly managedPluginConnectionIdsInitialized: boolean;
}

interface InternalMcpEntry {
  readonly view: CliMcpServer;
  readonly serverName: string;
  readonly authTarget?: McpAuthTarget;
  readonly isOfficialPlugin?: boolean;
  readonly runtimeTools?: readonly string[];
  readonly sessionConfig?: LocalMcpServerConfig;
}

interface InternalSkillRecord {
  readonly view: CliSkill;
  readonly name: string;
  readonly locationUri?: string;
  readonly agentName?: string;
}

interface CachedSkillHubItem {
  readonly id: string;
  readonly rawName: string;
  readonly name: string;
  readonly description: string;
  readonly sourceUrl: string;
  readonly publisherSourceType?: number;
  readonly creatorInfo?: unknown;
}

interface StoredSkillPreview {
  readonly previewId: string;
  readonly sourceType: 'catalog' | 'url';
  readonly url: string;
  readonly rawSkillName?: string;
  readonly catalogId?: string;
  readonly subPath?: string;
  readonly repoUrl?: string;
  readonly branch?: string;
  readonly sha?: string;
  readonly name: string;
  readonly description: string;
  readonly sourceLabel: string;
  readonly isFromGit: boolean;
  readonly publisherSourceType?: number;
  readonly creatorInfo?: unknown;
  readonly expiresAtMs: number;
  consumed: boolean;
}

interface TrackedMcpAttempt {
  readonly serverId: string;
  readonly createdAtMs: number;
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode,
  });
  try {
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

function normalizePathForCompare(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const normCandidate = normalizePathForCompare(candidate);
  const normParent = normalizePathForCompare(parent);
  if (normCandidate === normParent) return true;
  const rel = path.relative(normParent, normCandidate);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function mapRuntimeError(error: unknown, fallbackMessage: string): HttpError {
  if (error instanceof HttpError) return error;
  const record = error as
    | { status?: unknown; code?: unknown; message?: unknown }
    | undefined;
  const message =
    typeof record?.message === 'string' && record.message.trim()
      ? record.message.trim()
      : fallbackMessage;
  const code =
    typeof record?.code === 'string' && record.code.trim()
      ? record.code.trim()
      : undefined;
  const status =
    typeof record?.status === 'number' &&
    record.status >= 400 &&
    record.status < 600
      ? record.status
      : undefined;

  if (code === 'MCP_SERVER_NOT_FOUND' || code === 'PLUGIN_NOT_FOUND') {
    return new HttpError(404, code, message);
  }
  if (code === 'MCP_SERVER_EXISTS' || code === 'MCP_SERVER_CONFLICT') {
    return new HttpError(409, code, message);
  }
  if (code === 'MCP_CONFIG_INVALID') {
    return new HttpError(400, code, message);
  }
  if (code === 'PLUGIN_AUTH_REQUIRED') {
    return new HttpError(401, code, '请先登录官方账号后再访问插件市场。');
  }
  if (code === 'PLUGIN_AUTH_SYNC_TIMEOUT') {
    return new HttpError(503, code, '账号状态同步超时，请稍后重试。');
  }
  if (code === 'LOCAL_PLUGIN_INSTALL_UNSUPPORTED') {
    return new HttpError(400, code, message);
  }
  if (status) {
    return new HttpError(status, code ?? 'RUNTIME_ERROR', message);
  }
  if (/not found/iu.test(message))
    return new HttpError(404, code ?? 'NOT_FOUND', message);
  if (/already exists|conflict/iu.test(message))
    return new HttpError(409, code ?? 'CONFLICT', message);
  if (/invalid|required|must|unsupported/iu.test(message)) {
    return new HttpError(400, code ?? 'VALIDATION_ERROR', message);
  }
  return new HttpError(502, code ?? 'RUNTIME_ERROR', message);
}

function normalizeTransport(raw: unknown): CliMcpTransport {
  if (
    raw === 'stdio' ||
    raw === 'http' ||
    raw === 'streamable-http' ||
    raw === 'sse'
  ) {
    return raw;
  }
  return 'http';
}

function mapMcpAuthState(
  rawState: McpAuthState | undefined,
  transport: CliMcpTransport,
  isOfficialPlugin = false,
): CliMcpAuthState {
  if (transport === 'stdio' || isOfficialPlugin) return 'not-required';
  switch (rawState) {
    case 'not_required':
    case 'static':
      return 'not-required';
    case 'needs_auth':
      return 'not-connected';
    case 'authorizing':
      return 'authorizing';
    case 'authorized':
      return 'connected';
    case 'needs_reauth':
      return 'expired';
    case 'failed':
      return 'failed';
    case 'unknown':
    case undefined:
      return 'unavailable';
  }
}

function hasReservedOriginPrefix(name: string): boolean {
  const lower = name.toLowerCase();
  return RESERVED_ORIGIN_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function validateServerName(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    FORBIDDEN_KEYS.has(trimmed) ||
    !SAFE_SERVER_NAME_RE.test(trimmed)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MCP 服务器名称不合法，仅允许字母、数字及 . _ : @ -（1–128 字符）。',
    );
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MCP 服务器名称不允许包含路径字符。',
    );
  }
  if (hasReservedOriginPrefix(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MCP 服务器名称不能以保留来源前缀（project: / plugin: / builtin: / user:）开头。',
    );
  }
  return trimmed;
}

function validateTimeoutMs(
  value: number | null | undefined,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < MIN_TIMEOUT_MS ||
    value > MAX_TIMEOUT_MS
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `超时时间必须为 ${MIN_TIMEOUT_MS} 到 ${MAX_TIMEOUT_MS} 毫秒之间的整数。`,
    );
  }
  return value;
}

function validateRemoteMcpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChars(trimmed) || /\s/u.test(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MCP 服务地址格式无效，不能包含空白或控制字符。',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MCP 服务地址必须是合法的 URL。',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MCP 服务地址仅支持 http:// 或 https:// 协议。',
    );
  }
  return trimmed;
}

function validateStdioCommand(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'stdio 命令不能为空且不能包含控制字符。',
    );
  }
  return trimmed;
}

function validateStdioArgs(
  args: readonly string[] | undefined,
): string[] | undefined {
  if (args === undefined) return undefined;
  if (!Array.isArray(args)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'args 必须是字符串数组。');
  }
  const out: string[] = [];
  for (const item of args) {
    if (typeof item !== 'string' || item.includes('\u0000')) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'args 中存在无效参数项。');
    }
    out.push(item);
  }
  return out;
}

function validateEnvRecord(
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  if (typeof env !== 'object' || env === null || Array.isArray(env)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'env 必须是键值对对象。');
  }
  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const [key, value] of Object.entries(env)) {
    if (FORBIDDEN_KEYS.has(key) || !ENV_KEY_RE.test(key)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `环境变量名 "${key}" 不合法。`,
      );
    }
    if (typeof value !== 'string' || value.includes('\u0000')) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `环境变量 "${key}" 的值无效。`,
      );
    }
    out[key] = value;
  }
  return { ...out };
}

function validateHeadersRecord(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  if (
    typeof headers !== 'object' ||
    headers === null ||
    Array.isArray(headers)
  ) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'headers 必须是键值对对象。');
  }
  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const [key, value] of Object.entries(headers)) {
    const trimmedKey = key.trim();
    if (
      !trimmedKey ||
      FORBIDDEN_KEYS.has(trimmedKey) ||
      !HEADER_NAME_RE.test(trimmedKey)
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `请求头名称 "${key}" 不合法。`,
      );
    }
    if (typeof value !== 'string' || hasForbiddenHeaderValueChar(value)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `请求头 "${trimmedKey}" 的值包含非法换行或空字符。`,
      );
    }
    out[trimmedKey] = value;
  }
  return { ...out };
}

function validateCallbackUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '授权回调链接无效。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'VALIDATION_ERROR', '授权回调链接不是合法 URL。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      '授权回调链接仅支持 http/https。',
    );
  }
  return trimmed;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (lower === 'localhost' || lower === '::1') return true;
  if (isIP(lower) === 4 && lower.startsWith('127.')) return true;
  return false;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateOrDisallowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (!lower) return true;
  const ipVersion = isIP(lower);
  if (ipVersion === 0) {
    // Domain name rules only: never reject public domains such as `fcode.example.org`.
    if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
    if (lower.endsWith('.local') || lower.endsWith('.internal')) return true;
    return false;
  }
  if (ipVersion === 4) {
    return isPrivateIpv4(lower);
  }
  // IPv6 literal checks
  const zoneStripped = lower.split('%')[0] ?? lower;
  if (
    zoneStripped === '::1' ||
    zoneStripped === '::' ||
    zoneStripped === '0:0:0:0:0:0:0:1'
  ) {
    return true;
  }
  const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(zoneStripped);
  if (mappedV4) {
    return isPrivateIpv4(mappedV4[1]);
  }
  const firstHextet = zoneStripped.split(':')[0] ?? '';
  if (firstHextet.length > 0 && /^[0-9a-f]+$/u.test(firstHextet)) {
    const val = Number.parseInt(firstHextet, 16);
    // fc00::/7 (ULA: fc00..fdff) and fe80::/10 (link-local: fe80..febf)
    if ((val & 0xfe00) === 0xfc00 || (val & 0xffc0) === 0xfe80) {
      return true;
    }
  }
  return false;
}

function validateRemoteSkillUrl(rawUrl: string): {
  readonly url: string;
  readonly sourceLabel: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChars(trimmed) || /\s/u.test(trimmed)) {
    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      '技能链接无效，不能包含空白或控制字符。',
    );
  }
  if (
    /^[a-zA-Z]:[\\/]/u.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.toLowerCase().startsWith('file:')
  ) {
    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      '技能预览仅支持远端 HTTPS 链接，不支持本地文件路径。',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      '技能链接不是合法的远端地址。',
    );
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'INVALID_SKILL_URL', '技能链接不允许内嵌凭据。');
  }

  const allowLocalTest =
    process.env.TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL === '1';
  if (parsed.protocol === 'https:') {
    if (!allowLocalTest && isPrivateOrDisallowedHost(parsed.hostname)) {
      throw new HttpError(
        400,
        'INVALID_SKILL_URL',
        '不允许从本机或内网地址导入技能。',
      );
    }
  } else if (
    parsed.protocol === 'http:' &&
    allowLocalTest &&
    isLoopbackHost(parsed.hostname)
  ) {
    // Allowed strictly under explicit test environment variable for offline verification stubs.
  } else {
    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      '技能预览仅支持安全的 HTTPS 链接。',
    );
  }

  const safeLabel =
    `${parsed.origin}${parsed.pathname}`.replace(/\/+$/u, '') || parsed.origin;
  return { url: trimmed, sourceLabel: safeLabel };
}

function readJsonObjectSafe(
  filePath: string,
): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function readRawUserMcpDocument(
  dataDir: string,
): Record<string, Record<string, unknown>> {
  const filePath = path.join(dataDir, 'mcp.json');
  const parsed = readJsonObjectSafe(filePath);
  if (!parsed) return {};
  const servers =
    parsed.mcpServers &&
    typeof parsed.mcpServers === 'object' &&
    !Array.isArray(parsed.mcpServers)
      ? (parsed.mcpServers as Record<string, unknown>)
      : parsed.servers &&
          typeof parsed.servers === 'object' &&
          !Array.isArray(parsed.servers)
        ? (parsed.servers as Record<string, unknown>)
        : parsed;

  const out: Record<string, Record<string, unknown>> = Object.create(
    null,
  ) as Record<string, Record<string, unknown>>;
  for (const [key, val] of Object.entries(servers)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      out[key] = val as Record<string, unknown>;
    }
  }
  return out;
}

function readRawStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function readLocalPluginManifest(dirPath: string):
  | {
      readonly name: string;
      readonly displayName?: string;
      readonly description?: string;
      readonly version?: string;
      readonly hasMiniApp: boolean;
    }
  | undefined {
  const candidates = [
    path.join(dirPath, '.minimax-plugin', 'plugin.json'),
    path.join(dirPath, 'plugin.json'),
    path.join(dirPath, '.codex-plugin', 'plugin.json'),
    path.join(dirPath, '.claude-plugin', 'plugin.json'),
  ];
  let manifest: Record<string, unknown> | undefined;
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      if (lstatSync(candidate).isSymbolicLink()) return undefined;
    } catch {
      return undefined;
    }
    const parsed = readJsonObjectSafe(candidate);
    if (parsed) {
      manifest = parsed;
      break;
    }
  }
  if (!manifest) return undefined;
  const rawName = typeof manifest.name === 'string' ? manifest.name.trim() : '';
  if (
    !rawName ||
    FORBIDDEN_KEYS.has(rawName) ||
    !SAFE_PLUGIN_NAME_RE.test(rawName)
  ) {
    return undefined;
  }
  const hasMiniApp =
    existsSync(path.join(dirPath, 'miniapp', 'miniapp.json')) ||
    existsSync(path.join(dirPath, 'liveboard', 'liveboard.json'));
  return {
    name: rawName,
    ...(typeof manifest.displayName === 'string' && manifest.displayName.trim()
      ? { displayName: manifest.displayName.trim() }
      : {}),
    ...(typeof manifest.description === 'string' && manifest.description.trim()
      ? { description: manifest.description.trim() }
      : {}),
    ...(typeof manifest.version === 'string' && manifest.version.trim()
      ? { version: manifest.version.trim() }
      : {}),
    hasMiniApp,
  };
}

function copyDirectorySafelyNoSymlinks(
  sourceRoot: string,
  destRoot: string,
): { readonly fileCount: number; readonly totalBytes: number } {
  const state = { fileCount: 0, totalBytes: 0 };

  const walk = (srcDir: string, dstDir: string): void => {
    mkdirSync(dstDir, { recursive: true });
    const entries = readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '..' || entry.name === '.git')
        continue;
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      const lst = lstatSync(srcPath);
      if (lst.isSymbolicLink()) {
        throw new HttpError(
          400,
          'SYMLINK_NOT_ALLOWED',
          `本地插件目录不允许包含符号链接：${entry.name}`,
        );
      }
      if (lst.isDirectory()) {
        walk(srcPath, dstPath);
      } else if (lst.isFile()) {
        state.fileCount += 1;
        state.totalBytes += lst.size;
        if (state.fileCount > MAX_LOCAL_PLUGIN_FILES) {
          throw new HttpError(
            400,
            'PLUGIN_PACKAGE_TOO_LARGE',
            `本地插件文件数超过上限（${MAX_LOCAL_PLUGIN_FILES}）。`,
          );
        }
        if (state.totalBytes > MAX_LOCAL_PLUGIN_BYTES) {
          throw new HttpError(
            400,
            'PLUGIN_PACKAGE_TOO_LARGE',
            '本地插件体积超过 50 MiB 上限。',
          );
        }
        copyFileSync(srcPath, dstPath);
      } else {
        throw new HttpError(
          400,
          'INVALID_PLUGIN_ENTRY',
          `本地插件目录包含不支持的特殊文件：${entry.name}`,
        );
      }
    }
  };

  walk(sourceRoot, destRoot);
  return state;
}

function mapSkillOrigin(skill: SkillInfo): CliSkillOrigin {
  const sourceKind =
    typeof (skill as { sourceKind?: unknown }).sourceKind === 'string'
      ? ((skill as { sourceKind?: string }).sourceKind ?? '').toLowerCase()
      : '';
  const scope = String(skill.scope ?? '').toLowerCase();
  if (sourceKind.startsWith('builtin') || scope === 'builtin') {
    return 'builtin';
  }
  if (
    sourceKind === 'plugin' ||
    sourceKind.startsWith('plugin-') ||
    scope === 'plugin'
  ) {
    return 'plugin';
  }
  if (
    sourceKind === 'workspace' ||
    sourceKind === 'project' ||
    scope === 'workspace' ||
    scope === 'project'
  ) {
    return 'workspace';
  }
  return 'user';
}

function buildSkillId(
  origin: CliSkillOrigin,
  name: string,
  locationUri?: string,
): string {
  const safeName = name.trim();
  if (!locationUri) return `skill:${origin}:${safeName}`;
  const hash = createHash('sha256')
    .update(`${origin}|${safeName}|${locationUri}`)
    .digest('hex')
    .slice(0, 8);
  return `skill:${origin}:${safeName}:${hash}`;
}

export class CliExtensionsService {
  private readonly deps: CliExtensionsServiceDeps;
  private readonly stateFilePath: string;
  private state: PersistedExtensionsState;
  private mcpMutationChain: Promise<void> = Promise.resolve();
  private pluginMutationChain: Promise<void> = Promise.resolve();
  private skillMutationChain: Promise<void> = Promise.resolve();
  private readonly activeMcpAttempts = new Map<string, TrackedMcpAttempt>();
  private readonly skillRecordsById = new Map<string, InternalSkillRecord>();
  private readonly skillHubCacheById = new Map<string, CachedSkillHubItem>();
  private readonly skillPreviews = new Map<string, StoredSkillPreview>();

  constructor(deps: CliExtensionsServiceDeps) {
    this.deps = deps;
    this.stateFilePath = path.join(
      deps.dataDir,
      'private-extensions-state.json',
    );
    this.state = this.loadPersistedState();
  }

  private loadPersistedState(): PersistedExtensionsState {
    const fallback: PersistedExtensionsState = {
      version: 1,
      sessionMcpOverrides: {},
      managedPluginConnectionIds: [],
      managedPluginConnectionIdsInitialized: false,
    };
    if (!existsSync(this.stateFilePath)) return fallback;
    try {
      const parsed = JSON.parse(
        readFileSync(this.stateFilePath, 'utf8'),
      ) as Partial<PersistedExtensionsState>;
      const overrides: Record<string, readonly string[]> = Object.create(
        null,
      ) as Record<string, readonly string[]>;
      if (
        parsed.sessionMcpOverrides &&
        typeof parsed.sessionMcpOverrides === 'object'
      ) {
        for (const [convId, list] of Object.entries(
          parsed.sessionMcpOverrides,
        )) {
          if (FORBIDDEN_KEYS.has(convId) || !Array.isArray(list)) continue;
          const cleaned = [
            ...new Set(
              list.filter(
                (x): x is string =>
                  typeof x === 'string' && x.trim().length > 0,
              ),
            ),
          ];
          overrides[convId] = cleaned;
        }
      }
      const managedIds = Array.isArray(parsed.managedPluginConnectionIds)
        ? [
            ...new Set(
              parsed.managedPluginConnectionIds.filter(
                (x): x is string =>
                  typeof x === 'string' && x.trim().length > 0,
              ),
            ),
          ]
        : [];
      return {
        version: 1,
        sessionMcpOverrides: { ...overrides },
        managedPluginConnectionIds: managedIds,
        managedPluginConnectionIdsInitialized:
          parsed.managedPluginConnectionIdsInitialized === true,
      };
    } catch {
      return fallback;
    }
  }

  /**
   * Synchronously derives the next persisted state from the latest in-memory `this.state`,
   * writes atomically to disk, and commits in memory so concurrent MCP/plugin mutations never
   * clobber each other's fields.
   */
  private updateState(
    updater: (current: PersistedExtensionsState) => PersistedExtensionsState,
  ): PersistedExtensionsState {
    const next = updater(this.state);
    writeJsonAtomic(this.stateFilePath, next, 0o600);
    this.state = next;
    return next;
  }

  private async enqueueMcpMutation<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mcpMutationChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.mcpMutationChain = prev.then(
      () => gate,
      () => gate,
    );
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async enqueuePluginMutation<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.pluginMutationChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pluginMutationChain = prev.then(
      () => gate,
      () => gate,
    );
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async enqueueSkillMutation<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.skillMutationChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.skillMutationChain = prev.then(
      () => gate,
      () => gate,
    );
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async requireLiveHost(): Promise<TinyBunnyRuntimeHost> {
    const host =
      this.deps.getLiveRuntimeHost() ?? (await this.deps.ensureLiveRuntime());
    if (!host) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        '实时运行时当前不可用，请先配置模型来源或启动运行时。',
      );
    }
    return host;
  }

  private getMcpAdapter(host: TinyBunnyRuntimeHost) {
    return host.host.apiHost.mcpService.createMavisAdapter(
      (_type, _payload) => {
        void this.deps.refreshRuntimeCapabilities().catch(() => undefined);
      },
    );
  }

  /** Clears tracked OAuth attempts when the live runtime host is reloaded or closed. */
  clearActiveMcpAttempts(): void {
    this.activeMcpAttempts.clear();
  }

  private pruneActiveMcpAttempts(): void {
    const now = Date.now();
    for (const [attemptId, tracked] of this.activeMcpAttempts.entries()) {
      if (now - tracked.createdAtMs > MCP_ATTEMPT_TTL_MS) {
        this.activeMcpAttempts.delete(attemptId);
      }
    }
    while (this.activeMcpAttempts.size > MAX_MCP_ATTEMPTS) {
      const oldest = this.activeMcpAttempts.keys().next().value;
      if (!oldest) break;
      this.activeMcpAttempts.delete(oldest);
    }
  }

  private removeAttemptsForServer(
    serverId: string,
    keepAttemptId?: string,
  ): void {
    for (const [attemptId, tracked] of this.activeMcpAttempts.entries()) {
      if (tracked.serverId === serverId && attemptId !== keepAttemptId) {
        this.activeMcpAttempts.delete(attemptId);
      }
    }
  }

  private findActiveAttemptIdForServer(serverId: string): string | undefined {
    for (const [attemptId, tracked] of this.activeMcpAttempts.entries()) {
      if (tracked.serverId === serverId) {
        return attemptId;
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // 1. MCP Server Discovery, CRUD, Session Override, OAuth & Honest Probe
  // ---------------------------------------------------------------------------

  private async collectMcpInventory(
    host: TinyBunnyRuntimeHost,
    options: {
      readonly sessionId?: string;
      readonly workspaceDir?: string;
      readonly strictUserList?: boolean;
    } = {},
  ): Promise<readonly InternalMcpEntry[]> {
    this.pruneActiveMcpAttempts();
    const adapter = this.getMcpAdapter(host);
    const targetSessionId =
      options.sessionId ?? this.deps.getBunnyMainSessionId();

    const userListPromise = options.strictUserList
      ? adapter.listServers({})
      : adapter.listServers({}).catch(() => ({ servers: [] as unknown[] }));

    const [userListResp, capsResp, authStatesResp, installedPluginsResp] =
      await Promise.all([
        userListPromise,
        host.cliService
          .listMcpServers({
            ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          })
          .catch(() => ({ servers: [] as LocalMcpPublicServerCapability[] })),
        host.cliService
          .listMcpAuthStates({
            ...(targetSessionId ? { sessionId: targetSessionId } : {}),
            ...(options.workspaceDir
              ? { workspaceRoot: options.workspaceDir }
              : {}),
          })
          .catch(() => ({ states: [] as McpAuthStateView[] })),
        host.cliService
          .listInstalledPlugins({ limit: 200 })
          .catch(() => ({ plugins: [] as InstalledPluginSummary[] })),
      ]);

    const authByUser = new Map<string, McpAuthStateView>();
    const authByProject = new Map<string, McpAuthStateView>();
    const authByPlugin = new Map<string, McpAuthStateView>();
    for (const view of authStatesResp.states ?? []) {
      if (view.target.kind === 'user') {
        authByUser.set(view.target.serverName, view);
      } else if (view.target.kind === 'project') {
        authByProject.set(view.target.serverName, view);
      } else if (view.target.kind === 'plugin') {
        authByPlugin.set(
          `${view.target.pluginName}:${view.target.serverName}`,
          view,
        );
      }
    }

    const officialPluginNames = new Set<string>();
    for (const plugin of installedPluginsResp.plugins ?? []) {
      if (plugin.source === InstalledPluginSource.OFFICIAL) {
        officialPluginNames.add(plugin.name.trim().toLowerCase());
      }
    }

    const capsList = ((
      capsResp as { servers?: LocalMcpPublicServerCapability[] }
    ).servers ?? []) as LocalMcpPublicServerCapability[];
    const capByName = new Map<string, LocalMcpPublicServerCapability>();
    for (const cap of capsList) {
      if (cap.sourceScope === 'session') continue;
      capByName.set(
        `${cap.sourceKind}:${cap.sourceScope ?? 'user'}:${cap.name}`,
        cap,
      );
    }

    const rawUserDocs = readRawUserMcpDocument(this.deps.dataDir);
    const entries: InternalMcpEntry[] = [];
    const seenIds = new Set<string>();

    // 1. User configured MCP servers (origin: 'user', editable: true)
    // If a pre-existing user entry uses a reserved origin prefix, namespace it under `user:<name>`
    // so it NEVER shadows read-only project/plugin/builtin IDs.
    const userServers = (userListResp.servers ?? []) as Array<{
      readonly name?: string;
      readonly enabled?: boolean;
      readonly transport?: string;
      readonly authState?: McpAuthState;
    }>;
    for (const summary of userServers) {
      const name = typeof summary.name === 'string' ? summary.name.trim() : '';
      if (!name) continue;
      const viewId = hasReservedOriginPrefix(name) ? `user:${name}` : name;
      if (seenIds.has(viewId)) continue;
      seenIds.add(viewId);
      const detailResp = await adapter
        .getServer({ name })
        .catch(() => ({ server: undefined }));
      const safeDetail = detailResp.server as
        | {
            readonly enabled?: boolean;
            readonly config?: {
              readonly transport?: string;
              readonly timeoutMs?: number;
            };
          }
        | undefined;
      const transport = normalizeTransport(
        safeDetail?.config?.transport ?? summary.transport,
      );
      const enabled = safeDetail?.enabled ?? summary.enabled ?? true;
      const timeoutMs =
        typeof safeDetail?.config?.timeoutMs === 'number'
          ? safeDetail.config.timeoutMs
          : undefined;
      const authView = authByUser.get(name);
      const auth = mapMcpAuthState(
        authView?.authState ?? summary.authState,
        transport,
        false,
      );
      if (auth !== 'authorizing') {
        this.removeAttemptsForServer(viewId);
      }
      const cap = capByName.get(`configured:user:${name}`);
      const runtimeTools = (cap?.tools ?? [])
        .map((t) => t.name)
        .filter(
          (n): n is string => typeof n === 'string' && n.trim().length > 0,
        );
      const rawCfg = rawUserDocs[name];

      entries.push({
        view: {
          id: viewId,
          name,
          transport,
          origin: 'user',
          enabled,
          editable: true,
          auth,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
        serverName: name,
        ...(transport !== 'stdio'
          ? { authTarget: { kind: 'user', serverName: name } }
          : {}),
        ...(runtimeTools.length > 0 ? { runtimeTools } : {}),
        ...(rawCfg
          ? {
              sessionConfig: this.toSessionServerConfig(
                transport,
                rawCfg,
                enabled,
              ),
            }
          : {}),
      });
    }

    // 2. Project MCP servers (origin: 'project', editable: false)
    let projectWorkspaceRoot = options.workspaceDir;
    if (!projectWorkspaceRoot && targetSessionId) {
      const sessionInfo = await host.cliService
        .getSession({ id: targetSessionId })
        .catch(() => undefined);
      projectWorkspaceRoot = sessionInfo?.session?.workspaceDir;
    }
    for (const cap of capsList) {
      if (cap.sourceScope !== 'project') continue;
      const id = `project:${cap.name}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const transport = normalizeTransport(cap.transport);
      const authView = authByProject.get(cap.name);
      const auth = mapMcpAuthState(authView?.authState, transport, false);
      if (auth !== 'authorizing') {
        this.removeAttemptsForServer(id);
      }
      const runtimeTools = (cap.tools ?? [])
        .map((t) => t.name)
        .filter(
          (n): n is string => typeof n === 'string' && n.trim().length > 0,
        );
      entries.push({
        view: {
          id,
          name: cap.name,
          transport,
          origin: 'project',
          enabled: cap.enabled,
          editable: false,
          auth,
        },
        serverName: cap.name,
        ...(transport !== 'stdio' && targetSessionId && projectWorkspaceRoot
          ? {
              authTarget: {
                kind: 'project',
                serverName: cap.name,
                sessionId: targetSessionId,
                workspaceRoot: projectWorkspaceRoot,
              },
            }
          : {}),
        ...(runtimeTools.length > 0 ? { runtimeTools } : {}),
      });
    }

    // 3. Plugin MCP servers (from auth views + installed plugin manifests)
    for (const [key, authView] of authByPlugin.entries()) {
      if (authView.target.kind !== 'plugin') continue;
      const id = `plugin:${key}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const isOfficial =
        authView.target.pluginSource === 'official' ||
        officialPluginNames.has(authView.target.pluginName.toLowerCase());
      const auth = mapMcpAuthState(authView.authState, 'http', isOfficial);
      if (auth !== 'authorizing') {
        this.removeAttemptsForServer(id);
      }
      entries.push({
        view: {
          id,
          name: `${authView.target.pluginName} / ${authView.target.serverName}`,
          transport: 'http',
          origin: 'plugin',
          enabled: true,
          editable: false,
          auth,
        },
        serverName: authView.target.serverName,
        isOfficialPlugin: isOfficial,
        ...(isOfficial ? {} : { authTarget: authView.target }),
      });
    }

    for (const plugin of installedPluginsResp.plugins ?? []) {
      const mcpNames = ((plugin as { mcpServerNames?: readonly string[] })
        .mcpServerNames ?? []) as readonly string[];
      const isOfficial = plugin.source === InstalledPluginSource.OFFICIAL;
      for (const srvName of mcpNames) {
        const cleanSrv = srvName.trim();
        if (!cleanSrv) continue;
        const id = `plugin:${plugin.name}:${cleanSrv}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        entries.push({
          view: {
            id,
            name: `${plugin.displayName || plugin.name} / ${cleanSrv}`,
            transport: 'http',
            origin: 'plugin',
            enabled: plugin.enabled === true,
            editable: false,
            auth: isOfficial ? 'not-required' : 'unavailable',
          },
          serverName: cleanSrv,
          isOfficialPlugin: isOfficial,
        });
      }
    }

    // 4. Builtin MCP servers (origin: 'builtin', editable: false, auth: 'not-required')
    for (const cap of capsList) {
      if (cap.sourceKind !== 'builtin') continue;
      const id = `builtin:${cap.name}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const transport = normalizeTransport(cap.transport);
      const runtimeTools = (cap.tools ?? [])
        .map((t) => t.name)
        .filter(
          (n): n is string => typeof n === 'string' && n.trim().length > 0,
        );
      entries.push({
        view: {
          id,
          name: cap.name,
          transport,
          origin: 'builtin',
          enabled: cap.enabled,
          editable: false,
          auth: 'not-required',
        },
        serverName: cap.name,
        ...(runtimeTools.length > 0 ? { runtimeTools } : {}),
      });
    }

    return entries;
  }

  private toSessionServerConfig(
    transport: CliMcpTransport,
    raw: Record<string, unknown>,
    enabled: boolean,
  ): LocalMcpServerConfig {
    const timeout =
      typeof raw.timeoutMs === 'number'
        ? raw.timeoutMs
        : typeof raw.timeout === 'number'
          ? raw.timeout
          : undefined;
    if (transport === 'stdio') {
      const args = Array.isArray(raw.args)
        ? raw.args.filter((x): x is string => typeof x === 'string')
        : undefined;
      const env = readRawStringRecord(raw.env);
      return {
        type: 'stdio',
        ...(typeof raw.command === 'string' ? { command: raw.command } : {}),
        ...(args ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
        enabled,
      };
    }
    const headers = readRawStringRecord(raw.headers);
    return {
      type: transport,
      ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      enabled,
    };
  }

  /** Strict exact `view.id` match only — never falls back across origins by bare server name. */
  private async resolveMcpEntry(
    host: TinyBunnyRuntimeHost,
    rawId: string,
  ): Promise<InternalMcpEntry> {
    const trimmed = rawId.trim();
    if (!trimmed) {
      throw new HttpError(
        404,
        'MCP_SERVER_NOT_FOUND',
        '未找到指定的 MCP 服务器。',
      );
    }
    const inventory = await this.collectMcpInventory(host, {
      strictUserList: true,
    });
    const exact = inventory.find((item) => item.view.id === trimmed);
    if (exact) return exact;
    throw new HttpError(
      404,
      'MCP_SERVER_NOT_FOUND',
      `未找到 MCP 服务器 "${trimmed}"。`,
    );
  }

  async listMcpServers(): Promise<readonly CliMcpServer[]> {
    const host = await this.requireLiveHost();
    const inventory = await this.collectMcpInventory(host, {
      strictUserList: true,
    });
    return inventory.map((entry) => entry.view);
  }

  async getMcpServer(id: string): Promise<CliMcpServer> {
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    return entry.view;
  }

  /** Main-only safe metadata for prefilling trusted MCP editor window (NEVER exposes secret values). */
  async getMcpServerEditMeta(id: string): Promise<CoreMcpServerEditMeta> {
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    if (entry.view.origin !== 'user') {
      throw new HttpError(
        403,
        'MCP_NOT_EDITABLE',
        '仅个人配置的外部工具可编辑，项目/插件/内置工具只读。',
      );
    }
    const adapter = this.getMcpAdapter(host);
    const detailResp = await adapter.getServer({ name: entry.serverName });
    const safe = detailResp.server as
      | {
          readonly name?: string;
          readonly enabled?: boolean;
          readonly config?: {
            readonly transport?: string;
            readonly command?: string;
            readonly args?: readonly string[];
            readonly envKeys?: readonly string[];
            readonly endpoint?: string;
            readonly headerKeys?: readonly string[];
            readonly timeoutMs?: number;
          };
        }
      | undefined;
    if (!safe?.config) {
      throw new HttpError(
        404,
        'MCP_SERVER_NOT_FOUND',
        `未找到 MCP 服务器 "${id}"。`,
      );
    }
    const rawDoc = readRawUserMcpDocument(this.deps.dataDir)[entry.serverName];
    const configuredUrl =
      typeof rawDoc?.url === 'string' && rawDoc.url.trim()
        ? rawDoc.url.trim()
        : safe.config.endpoint;
    const transport = normalizeTransport(safe.config.transport);

    return {
      id: entry.view.id,
      name: entry.serverName,
      transport,
      enabled: safe.enabled ?? entry.view.enabled,
      editable: true,
      ...(typeof safe.config.timeoutMs === 'number'
        ? { timeoutMs: safe.config.timeoutMs }
        : {}),
      ...(transport === 'stdio'
        ? {
            ...(typeof safe.config.command === 'string'
              ? { command: safe.config.command }
              : {}),
            ...(Array.isArray(safe.config.args)
              ? { args: [...safe.config.args] }
              : {}),
            ...(Array.isArray(safe.config.envKeys)
              ? { envKeys: [...safe.config.envKeys] }
              : {}),
          }
        : {
            ...(configuredUrl ? { url: configuredUrl } : {}),
            ...(Array.isArray(safe.config.headerKeys)
              ? { headerKeys: [...safe.config.headerKeys] }
              : {}),
          }),
    };
  }

  async createMcpServer(
    input: CoreMcpServerCreateInput,
  ): Promise<CliMcpServer> {
    const name = validateServerName(input.name);
    if (!VALID_TRANSPORTS.has(input.transport)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `不支持的传输方式 "${String(input.transport)}"。`,
      );
    }
    const timeoutMs = validateTimeoutMs(input.timeoutMs);
    const enabled = input.enabled ?? true;

    let payload:
      | {
          name: string;
          transport: 'stdio';
          command: string;
          args?: string[];
          env?: Record<string, string>;
          timeoutMs?: number;
          enabled: boolean;
        }
      | {
          name: string;
          transport: 'http' | 'streamable-http' | 'sse';
          url: string;
          headers?: Record<string, string>;
          timeoutMs?: number;
          enabled: boolean;
        };

    if (input.transport === 'stdio') {
      if (input.url !== undefined || input.headers !== undefined) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'stdio 外部工具不能设置 URL 或请求头。',
        );
      }
      const command = validateStdioCommand(input.command ?? '');
      const args = validateStdioArgs(input.args);
      const env = validateEnvRecord(input.env);
      payload = {
        name,
        transport: 'stdio',
        command,
        ...(args !== undefined ? { args } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        enabled,
      };
    } else {
      if (
        input.command !== undefined ||
        input.args !== undefined ||
        input.env !== undefined
      ) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          '远程外部工具不能设置 stdio 命令、参数或环境变量。',
        );
      }
      const url = validateRemoteMcpUrl(input.url ?? '');
      const headers = validateHeadersRecord(input.headers);
      payload = {
        name,
        transport: input.transport,
        url,
        ...(headers !== undefined ? { headers } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        enabled,
      };
    }

    return this.enqueueMcpMutation(async () => {
      const host = await this.requireLiveHost();
      const adapter = this.getMcpAdapter(host);
      try {
        await adapter.createServer(payload);
      } catch (error) {
        throw mapRuntimeError(error, '创建 MCP 服务器失败。');
      }
      await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
      return this.getMcpServer(name);
    });
  }

  async updateMcpServer(
    id: string,
    input: CoreMcpServerUpdateInput,
  ): Promise<CliMcpServer> {
    return this.enqueueMcpMutation(async () => {
      const host = await this.requireLiveHost();
      const entry = await this.resolveMcpEntry(host, id);
      if (entry.view.origin !== 'user') {
        throw new HttpError(
          403,
          'MCP_NOT_EDITABLE',
          '仅个人配置的外部工具可修改，项目/插件/内置工具不允许修改。',
        );
      }

      if (input.name !== undefined && input.name.trim() !== entry.serverName) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          '不支持直接重命名已有 MCP 服务器，请新建后删除旧项。',
        );
      }

      const nextTransport = input.transport ?? entry.view.transport;
      if (!VALID_TRANSPORTS.has(nextTransport)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `不支持的传输方式 "${String(nextTransport)}"。`,
        );
      }
      const isSwitchingTransport = nextTransport !== entry.view.transport;
      const isSwitchingFromStdio =
        entry.view.transport === 'stdio' && nextTransport !== 'stdio';
      const isSwitchingBetweenRemote =
        entry.view.transport !== 'stdio' &&
        nextTransport !== 'stdio' &&
        nextTransport !== entry.view.transport;
      const hasTimeoutField = Object.hasOwn(input, 'timeoutMs');
      const validatedTimeout =
        input.timeoutMs === null ? null : validateTimeoutMs(input.timeoutMs);

      const rawExisting =
        readRawUserMcpDocument(this.deps.dataDir)[entry.serverName] ?? {};
      const adapter = this.getMcpAdapter(host);

      if (nextTransport === 'stdio') {
        if (
          input.url !== undefined ||
          input.headers !== undefined ||
          input.removeHeaderKeys?.length ||
          input.clearHeaders
        ) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'stdio 外部工具不能设置 URL 或请求头。',
          );
        }
        const command =
          input.command !== undefined
            ? validateStdioCommand(input.command)
            : isSwitchingTransport
              ? validateStdioCommand('')
              : undefined;
        const args = validateStdioArgs(input.args);
        const envPatch = validateEnvRecord(input.env);
        const removeEnvKeys = (input.removeEnvKeys ?? [])
          .map((k) => k.trim())
          .filter(Boolean);

        let mergedEnv: Record<string, string> | undefined;
        if (input.clearEnv || isSwitchingTransport) {
          mergedEnv = { ...(envPatch ?? {}) };
        } else if (envPatch !== undefined || removeEnvKeys.length > 0) {
          const existingEnv = readRawStringRecord(rawExisting.env);
          for (const key of removeEnvKeys) {
            delete existingEnv[key];
          }
          mergedEnv = { ...existingEnv, ...(envPatch ?? {}) };
        }

        const effectiveTimeout = hasTimeoutField
          ? validatedTimeout
          : isSwitchingTransport
            ? entry.view.timeoutMs
            : undefined;

        try {
          await adapter.updateServer({
            name: entry.serverName,
            ...(isSwitchingTransport ? { transport: 'stdio' } : {}),
            ...(command !== undefined ? { command } : {}),
            ...(args !== undefined ? { args } : {}),
            ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
            ...(hasTimeoutField ||
            (isSwitchingTransport && effectiveTimeout !== undefined)
              ? { timeoutMs: effectiveTimeout }
              : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          });
        } catch (error) {
          throw mapRuntimeError(error, '更新 MCP 服务器失败。');
        }
      } else {
        if (
          input.command !== undefined ||
          input.args !== undefined ||
          input.env !== undefined ||
          input.removeEnvKeys?.length ||
          input.clearEnv
        ) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            '远程外部工具不能设置 stdio 命令、参数或环境变量。',
          );
        }
        const existingUrl =
          typeof rawExisting.url === 'string' && rawExisting.url.trim()
            ? rawExisting.url.trim()
            : '';
        const url =
          input.url !== undefined
            ? validateRemoteMcpUrl(input.url)
            : isSwitchingFromStdio
              ? validateRemoteMcpUrl('')
              : isSwitchingBetweenRemote
                ? validateRemoteMcpUrl(existingUrl)
                : undefined;
        const headersPatch = validateHeadersRecord(input.headers);
        const removeHeaderKeys = (input.removeHeaderKeys ?? [])
          .map((k) => k.trim())
          .filter(Boolean);

        let mergedHeaders: Record<string, string> | undefined;
        if (input.clearHeaders || isSwitchingFromStdio) {
          mergedHeaders = { ...(headersPatch ?? {}) };
        } else if (
          headersPatch !== undefined ||
          removeHeaderKeys.length > 0 ||
          isSwitchingBetweenRemote
        ) {
          // Switching between remote transports (http / streamable-http / sse) MUST carry forward
          // preserved headers explicitly because upstream `createInputForTransportSwitch` drops
          // headers when omitted.
          const existingHeaders = readRawStringRecord(rawExisting.headers);
          const removeLower = new Set(
            removeHeaderKeys.map((k) => k.toLowerCase()),
          );
          for (const key of Object.keys(existingHeaders)) {
            if (removeLower.has(key.toLowerCase())) {
              delete existingHeaders[key];
            }
          }
          if (headersPatch) {
            for (const [k, v] of Object.entries(headersPatch)) {
              for (const existingKey of Object.keys(existingHeaders)) {
                if (existingKey.toLowerCase() === k.toLowerCase()) {
                  delete existingHeaders[existingKey];
                }
              }
              existingHeaders[k] = v;
            }
          }
          mergedHeaders = existingHeaders;
        }

        const effectiveTimeout = hasTimeoutField
          ? validatedTimeout
          : isSwitchingBetweenRemote
            ? entry.view.timeoutMs
            : undefined;

        try {
          await adapter.updateServer({
            name: entry.serverName,
            ...(isSwitchingTransport ? { transport: nextTransport } : {}),
            ...(url !== undefined ? { url } : {}),
            ...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
            ...(hasTimeoutField ||
            (isSwitchingBetweenRemote && effectiveTimeout !== undefined)
              ? { timeoutMs: effectiveTimeout }
              : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          });
        } catch (error) {
          throw mapRuntimeError(error, '更新 MCP 服务器失败。');
        }
      }

      await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
      return this.getMcpServer(entry.view.id);
    });
  }

  async setMcpServerEnabled(
    id: string,
    enabled: boolean,
  ): Promise<CliMcpServer> {
    return this.updateMcpServer(id, { enabled });
  }

  private buildSessionServerEntries(
    serverIds: readonly string[],
    inventory: readonly InternalMcpEntry[],
  ): {
    readonly dedupedIds: readonly string[];
    readonly servers: readonly LocalMcpSessionServer[];
  } {
    const byId = new Map<string, InternalMcpEntry>();
    for (const item of inventory) {
      byId.set(item.view.id, item);
    }

    const dedupedIds: string[] = [];
    const seen = new Set<string>();
    const servers: LocalMcpSessionServer[] = [];

    for (const rawServerId of serverIds) {
      const trimmed = typeof rawServerId === 'string' ? rawServerId.trim() : '';
      if (!trimmed) {
        throw new HttpError(
          400,
          'INVALID_MCP_SERVER_ID',
          'MCP 服务器 ID 不能为空。',
        );
      }
      const matched = byId.get(trimmed);
      if (!matched) {
        throw new HttpError(
          400,
          'INVALID_MCP_SERVER_ID',
          `无效或不存在的 MCP 服务器 "${trimmed}"。`,
        );
      }
      if (seen.has(matched.view.id)) continue;
      seen.add(matched.view.id);
      dedupedIds.push(matched.view.id);
      servers.push({
        name: matched.serverName,
        config: matched.sessionConfig ?? {
          type: matched.view.transport,
          enabled: matched.view.enabled,
        },
      });
    }

    return { dedupedIds, servers };
  }

  async deleteMcpServer(id: string): Promise<void> {
    return this.enqueueMcpMutation(async () => {
      const host = await this.requireLiveHost();
      const entry = await this.resolveMcpEntry(host, id);
      if (entry.view.origin !== 'user') {
        throw new HttpError(
          403,
          'MCP_NOT_EDITABLE',
          '仅个人配置的外部工具可删除，项目/插件/内置工具不允许删除。',
        );
      }
      const adapter = this.getMcpAdapter(host);
      try {
        const res = await adapter.deleteServer({ name: entry.serverName });
        if (!res.success) {
          throw new HttpError(
            404,
            'MCP_SERVER_NOT_FOUND',
            `未找到 MCP 服务器 "${id}"。`,
          );
        }
      } catch (error) {
        throw mapRuntimeError(error, '删除 MCP 服务器失败。');
      }

      this.removeAttemptsForServer(entry.view.id);

      // Prune deleted server ID from any persisted `replace` session overrides (preserving
      // empty `replace: []` distinct from `inherit`) and re-sync live runtime sessions.
      const nextOverrides: Record<string, readonly string[]> = {
        ...this.state.sessionMcpOverrides,
      };
      const affectedConversations: Array<{
        readonly conversationId: string;
        readonly nextIds: readonly string[];
      }> = [];
      for (const [convId, serverIds] of Object.entries(nextOverrides)) {
        if (!serverIds.includes(entry.view.id)) continue;
        const filtered = serverIds.filter((sid) => sid !== entry.view.id);
        nextOverrides[convId] = filtered;
        affectedConversations.push({
          conversationId: convId,
          nextIds: filtered,
        });
      }
      if (affectedConversations.length > 0) {
        for (const item of affectedConversations) {
          const resolved = await this.deps
            .resolveVisibleConversationSession(item.conversationId)
            .catch(() => undefined);
          if (!resolved) continue;
          const inv = await this.collectMcpInventory(host, {
            sessionId: resolved.sessionId,
            workspaceDir: resolved.workspaceDir,
          });
          const validIds = item.nextIds.filter((sid) =>
            inv.some((e) => e.view.id === sid),
          );
          nextOverrides[item.conversationId] = validIds;
          const { servers } = this.buildSessionServerEntries(validIds, inv);
          await host.cliService
            .configureSessionMcpServers({
              sessionId: resolved.sessionId,
              servers: [...servers],
            })
            .catch(() => undefined);
        }
        this.updateState((current) => ({
          ...current,
          sessionMcpOverrides: nextOverrides,
        }));
      }

      await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
    });
  }

  /**
   * Honest probe: NEVER treats upstream `public-facade.ts`'s placeholder `tools: []` or static
   * `listToolsLive` fallback as a passing test. For user-configured servers, always runs
   * `desktopBridges.mcpLive.testConfiguredServer` first and only enumerates `listToolsLive`
   * when that real live connection test succeeds.
   */
  async probeMcpServer(id: string): Promise<CliMcpProbeResult> {
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    if (!entry.view.enabled) {
      return {
        state: 'unavailable',
        reason: '该外部工具已停用，请先启用后再检查连接。',
      };
    }

    if (entry.isOfficialPlugin) {
      return {
        state: 'unavailable',
        reason: '官方插件连接由官方账号托管，暂不支持独立实时工具枚举探测。',
      };
    }

    // Live bridge path for user-configured servers (stdio or remote):
    // Always verify live connection via `testConfiguredServer` BEFORE calling `listToolsLive`,
    // because upstream `listToolsLive` falls back to static mcp.json config when no pool exists.
    let userLivePoolUnavailable = false;
    const mcpLive = host.host.desktopBridges?.mcpLive;
    if (entry.view.origin === 'user' && mcpLive) {
      let testResult: Awaited<ReturnType<typeof mcpLive.testConfiguredServer>>;
      try {
        testResult = await mcpLive.testConfiguredServer(entry.serverName);
      } catch (error) {
        const msg =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : '';
        return {
          state: 'failed',
          reason: msg || '连接检查失败，请确认配置、地址与网络状态。',
        };
      }

      if (testResult.success) {
        try {
          const liveTools = await mcpLive.listToolsLive(entry.serverName);
          const toolNames = [
            ...new Set(
              liveTools
                .map((tool) =>
                  typeof tool?.name === 'string' ? tool.name.trim() : '',
                )
                .filter(Boolean),
            ),
          ];
          return {
            state: 'connected',
            toolNames,
          };
        } catch (error) {
          const msg =
            error instanceof Error && error.message.trim()
              ? error.message.trim()
              : '';
          return {
            state: 'failed',
            reason: msg
              ? `已连通外部工具，但获取实时工具列表失败：${msg}`
              : '已连通外部工具，但实时获取工具列表失败，请稍后重试。',
          };
        }
      }

      if (testResult.errorCode === 'MCP_SERVER_DISABLED') {
        return {
          state: 'unavailable',
          reason: '该外部工具已停用，请先启用后再检查连接。',
        };
      }
      if (testResult.errorCode === 'MCP_AUTH_REQUIRED') {
        return {
          state: 'failed',
          reason: '该外部工具需要先完成授权后才能连接。',
        };
      }
      if (testResult.errorCode !== 'MCP_CONNECTION_UNAVAILABLE') {
        return {
          state: 'failed',
          reason:
            testResult.errorMessage?.trim() ||
            '无法连接到该外部工具，请检查配置、地址、网络或凭据。',
        };
      }
      // When the runtime connection pool is disabled (`MCP_CONNECTION_UNAVAILABLE`),
      // bypass static `runtimeTools` and allow remote auth-target check below to surface auth failures,
      // but NEVER fake `connected`.
      userLivePoolUnavailable = true;
      if (entry.view.transport === 'stdio') {
        return {
          state: 'unavailable',
          reason:
            '当前运行时未开启实时 MCP 连接池，暂不支持独立探测本地命令型工具。',
        };
      }
    }

    if (
      !userLivePoolUnavailable &&
      entry.runtimeTools &&
      entry.runtimeTools.length > 0
    ) {
      return {
        state: 'connected',
        toolNames: [...entry.runtimeTools],
      };
    }

    if (entry.view.transport === 'stdio') {
      return {
        state: 'unavailable',
        reason: '本地命令型外部工具暂不支持独立连接探测，将在对话调用时启动。',
      };
    }

    if (entry.authTarget) {
      try {
        const testRes = await host.cliService.testMcpAuthTarget(
          entry.authTarget,
        );
        if (testRes.errorCode === 'MCP_AUTH_REQUIRED') {
          return {
            state: 'failed',
            reason: '该外部工具需要先完成授权后才能连接。',
          };
        }
        if (testRes.errorCode) {
          return {
            state: 'failed',
            reason: '无法连接到该外部工具，请检查地址、网络或凭据配置。',
          };
        }
        return {
          state: 'unavailable',
          reason:
            '连接与鉴权检查已通过，但当前运行时尚未开放实时工具列表枚举。',
        };
      } catch (error) {
        const msg =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : '';
        return {
          state: 'failed',
          reason: msg || '连接检查失败，请确认地址与网络状态。',
        };
      }
    }

    return {
      state: 'unavailable',
      reason: '当前运行时尚未开放此外部工具的实时连接探测。',
    };
  }

  async getSessionMcp(
    rawConversationId: string,
  ): Promise<CliMcpSessionOverride> {
    const host = await this.requireLiveHost();
    const resolved =
      await this.deps.resolveVisibleConversationSession(rawConversationId);
    if (!resolved) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '仅支持对可见用户对话配置 MCP 范围，不允许操作隐藏、已失效或插件私有会话。',
      );
    }
    const stored = this.state.sessionMcpOverrides[resolved.conversationId];
    if (!stored) {
      return { kind: 'inherit' };
    }
    // Filter out any externally deleted server IDs while preserving empty `replace: []` vs `inherit`.
    const inventory = await this.collectMcpInventory(host, {
      sessionId: resolved.sessionId,
      workspaceDir: resolved.workspaceDir,
    });
    const validSet = new Set(inventory.map((item) => item.view.id));
    const filtered = stored.filter((sid) => validSet.has(sid));
    if (filtered.length !== stored.length) {
      try {
        this.updateState((current) => ({
          ...current,
          sessionMcpOverrides: {
            ...current.sessionMcpOverrides,
            [resolved.conversationId]: filtered,
          },
        }));
      } catch {
        // Best-effort cleanup on read.
      }
    }
    return { kind: 'replace', serverIds: filtered };
  }

  async setSessionMcp(
    rawConversationId: string,
    input: CliMcpSessionOverride,
  ): Promise<CliMcpSessionOverride> {
    return this.enqueueMcpMutation(async () => {
      const host = await this.requireLiveHost();
      const resolved =
        await this.deps.resolveVisibleConversationSession(rawConversationId);
      if (!resolved) {
        throw new HttpError(
          403,
          'SESSION_NOT_ALLOWED',
          '仅支持对可见用户对话配置 MCP 范围，不允许操作隐藏、已失效或插件私有会话。',
        );
      }

      const previousOverride =
        this.state.sessionMcpOverrides[resolved.conversationId];

      const restorePreviousRuntime = async (
        preloadedInventory?: readonly InternalMcpEntry[],
      ): Promise<void> => {
        try {
          if (!previousOverride) {
            await host.cliService.clearSessionMcpServers(resolved.sessionId);
          } else {
            const inv =
              preloadedInventory ??
              (await this.collectMcpInventory(host, {
                sessionId: resolved.sessionId,
                workspaceDir: resolved.workspaceDir,
              }));
            const prevValid = previousOverride.filter((sid) =>
              inv.some((item) => item.view.id === sid),
            );
            const { servers } = this.buildSessionServerEntries(prevValid, inv);
            await host.cliService.configureSessionMcpServers({
              sessionId: resolved.sessionId,
              servers: [...servers],
            });
          }
        } catch {
          // Best-effort runtime rollback.
        }
      };

      // Restoring `{ kind: 'inherit' }` must NOT depend on reading the personal MCP list.
      if (input.kind === 'inherit') {
        await host.cliService.clearSessionMcpServers(resolved.sessionId);
        try {
          this.updateState((current) => {
            const nextOverrides = { ...current.sessionMcpOverrides };
            delete nextOverrides[resolved.conversationId];
            return {
              ...current,
              sessionMcpOverrides: nextOverrides,
            };
          });
        } catch (error) {
          await restorePreviousRuntime();
          throw mapRuntimeError(
            error,
            '持久化会话 MCP 范围失败，已恢复原状态。',
          );
        }
        return { kind: 'inherit' };
      }

      const inventory = await this.collectMcpInventory(host, {
        sessionId: resolved.sessionId,
        workspaceDir: resolved.workspaceDir,
        strictUserList: true,
      });
      const { dedupedIds, servers } = this.buildSessionServerEntries(
        input.serverIds,
        inventory,
      );

      await host.cliService.configureSessionMcpServers({
        sessionId: resolved.sessionId,
        servers: [...servers],
      });
      try {
        this.updateState((current) => ({
          ...current,
          sessionMcpOverrides: {
            ...current.sessionMcpOverrides,
            [resolved.conversationId]: dedupedIds,
          },
        }));
      } catch (error) {
        await restorePreviousRuntime(inventory);
        throw mapRuntimeError(error, '持久化会话 MCP 范围失败，已恢复原状态。');
      }
      return { kind: 'replace', serverIds: [...dedupedIds] };
    });
  }

  async getMcpAuth(id: string): Promise<CliMcpAuthAttempt> {
    this.pruneActiveMcpAttempts();
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    if (
      entry.isOfficialPlugin ||
      entry.view.origin === 'builtin' ||
      entry.view.transport === 'stdio'
    ) {
      this.removeAttemptsForServer(entry.view.id);
      return { state: 'not-required' };
    }
    const bunnySessionId = this.deps.getBunnyMainSessionId();
    let states: readonly McpAuthStateView[];
    try {
      const resp = await host.cliService.listMcpAuthStates({
        ...(bunnySessionId ? { sessionId: bunnySessionId } : {}),
      });
      states = resp.states ?? [];
    } catch (error) {
      // Preserve active attempt tracking on transient query failure so in-flight cancel stays usable.
      throw mapRuntimeError(error, '查询 MCP 授权状态失败。');
    }
    const matched = states.find((s) =>
      this.matchesAuthTarget(s.target, entry.authTarget),
    );
    const state = mapMcpAuthState(
      matched?.authState,
      entry.view.transport,
      false,
    );
    let resolvedAttemptId = matched?.attemptId;
    if (state !== 'authorizing') {
      this.removeAttemptsForServer(entry.view.id);
    } else if (resolvedAttemptId) {
      this.removeAttemptsForServer(entry.view.id, resolvedAttemptId);
      this.activeMcpAttempts.set(resolvedAttemptId, {
        serverId: entry.view.id,
        createdAtMs: Date.now(),
      });
    } else {
      resolvedAttemptId = this.findActiveAttemptIdForServer(entry.view.id);
    }
    return {
      state,
      ...(resolvedAttemptId ? { attemptId: resolvedAttemptId } : {}),
    };
  }

  async startMcpAuth(
    id: string,
    force = false,
  ): Promise<CoreMcpAuthStartResponse> {
    this.pruneActiveMcpAttempts();
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    if (entry.isOfficialPlugin) {
      throw new HttpError(
        403,
        'OFFICIAL_PLUGIN_AUTH_MANAGED',
        '官方插件使用官方账号鉴权，不支持单独套用用户 OAuth。',
      );
    }
    if (
      !entry.authTarget ||
      entry.view.transport === 'stdio' ||
      entry.view.origin === 'builtin'
    ) {
      throw new HttpError(
        400,
        'MCP_AUTH_NOT_SUPPORTED',
        '该外部工具不需要或不适用网页 OAuth 授权。',
      );
    }

    let result: McpAuthStartResult;
    try {
      result = await host.cliService.startMcpAuth(entry.authTarget, { force });
    } catch (error) {
      throw mapRuntimeError(error, '启动 MCP 授权失败。');
    }

    if (result.status === 'pending') {
      this.removeAttemptsForServer(entry.view.id, result.attemptId);
      this.activeMcpAttempts.set(result.attemptId, {
        serverId: entry.view.id,
        createdAtMs: Date.now(),
      });
      this.pruneActiveMcpAttempts();
      return {
        attempt: { state: 'authorizing', attemptId: result.attemptId },
        launch: {
          authUrl: result.authUrl,
          requiresConfirmation: result.requiresConfirmation,
          ...(result.confirmation?.sourceLabel
            ? { sourceLabel: result.confirmation.sourceLabel }
            : {}),
          ...(result.confirmation?.serverOrigin
            ? { serverOrigin: result.confirmation.serverOrigin }
            : {}),
          ...(result.confirmation?.issuer
            ? { issuer: result.confirmation.issuer }
            : {}),
          ...(result.confirmation?.authorizationHost
            ? { authorizationHost: result.confirmation.authorizationHost }
            : {}),
        },
      };
    }
    this.removeAttemptsForServer(entry.view.id);
    if (result.status === 'already_authorized') {
      return { attempt: { state: 'connected' } };
    }
    if (result.status === 'unsupported') {
      return { attempt: { state: 'not-required' } };
    }
    return { attempt: { state: 'failed' } };
  }

  async completeMcpAuth(
    id: string,
    attemptId: string,
    callbackUrl: string,
  ): Promise<CliMcpAuthAttempt> {
    this.pruneActiveMcpAttempts();
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    const trimmedAttempt = attemptId.trim();
    if (!trimmedAttempt) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'attemptId 不能为空。');
    }
    const tracked = this.activeMcpAttempts.get(trimmedAttempt);
    if (tracked && tracked.serverId !== entry.view.id) {
      throw new HttpError(
        409,
        'ATTEMPT_MISMATCH',
        '授权尝试与目标外部工具不匹配。',
      );
    }
    const validCallback = validateCallbackUrl(callbackUrl);
    try {
      const completed = await host.cliService.completeMcpAuth(
        trimmedAttempt,
        validCallback,
      );
      this.activeMcpAttempts.delete(trimmedAttempt);
      return {
        state: mapMcpAuthState(
          completed.state.authState,
          entry.view.transport,
          false,
        ),
      };
    } catch (error) {
      throw mapRuntimeError(error, '完成 MCP 授权失败。');
    }
  }

  async cancelMcpAuth(
    id: string,
    attemptId: string,
  ): Promise<CliMcpAuthAttempt> {
    this.pruneActiveMcpAttempts();
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    const trimmedAttempt = attemptId.trim();
    if (!trimmedAttempt) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'attemptId 不能为空。');
    }
    const tracked = this.activeMcpAttempts.get(trimmedAttempt);
    if (tracked && tracked.serverId !== entry.view.id) {
      throw new HttpError(
        409,
        'ATTEMPT_MISMATCH',
        '授权尝试与目标外部工具不匹配。',
      );
    }
    try {
      await host.cliService.cancelMcpAuth(trimmedAttempt);
      this.activeMcpAttempts.delete(trimmedAttempt);
      return await this.getMcpAuth(entry.view.id);
    } catch (error) {
      throw mapRuntimeError(error, '取消 MCP 授权失败。');
    }
  }

  async clearMcpAuth(id: string): Promise<CliMcpAuthAttempt> {
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    if (entry.isOfficialPlugin) {
      throw new HttpError(
        403,
        'OFFICIAL_PLUGIN_AUTH_MANAGED',
        '官方插件鉴权由官方账号托管，请在账号页退出登录。',
      );
    }
    if (
      !entry.authTarget ||
      entry.view.transport === 'stdio' ||
      entry.view.origin === 'builtin'
    ) {
      throw new HttpError(
        400,
        'MCP_AUTH_NOT_SUPPORTED',
        '该外部工具不支持清除 OAuth 授权。',
      );
    }
    try {
      const cleared = await host.cliService.clearMcpAuth(entry.authTarget);
      this.removeAttemptsForServer(entry.view.id);
      return {
        state: mapMcpAuthState(
          cleared.state.authState,
          entry.view.transport,
          false,
        ),
      };
    } catch (error) {
      throw mapRuntimeError(error, '清除 MCP 授权失败。');
    }
  }

  async setMcpClientSecret(
    id: string,
    secret: string | null,
  ): Promise<{ readonly configured: boolean }> {
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    if (entry.view.origin !== 'user' || entry.view.transport === 'stdio') {
      throw new HttpError(
        403,
        'MCP_AUTH_NOT_SUPPORTED',
        '仅个人配置的远程外部工具支持设置客户端密钥。',
      );
    }
    const cleanSecret =
      typeof secret === 'string' && secret.trim() ? secret.trim() : undefined;
    try {
      await host.cliService.setMcpUserClientSecret(
        entry.serverName,
        cleanSecret,
      );
      return { configured: Boolean(cleanSecret) };
    } catch (error) {
      throw mapRuntimeError(error, '保存 MCP 客户端密钥失败。');
    }
  }

  private matchesAuthTarget(
    actual: McpAuthTarget,
    expected: McpAuthTarget | undefined,
  ): boolean {
    if (!expected || actual.kind !== expected.kind) return false;
    if (actual.kind === 'user' && expected.kind === 'user') {
      return actual.serverName === expected.serverName;
    }
    if (actual.kind === 'project' && expected.kind === 'project') {
      return actual.serverName === expected.serverName;
    }
    if (actual.kind === 'plugin' && expected.kind === 'plugin') {
      return (
        actual.serverName === expected.serverName &&
        actual.pluginName === expected.pluginName
      );
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 2. Plugins & MiniApp Lifecycle + Settings Connections Sync
  // ---------------------------------------------------------------------------

  private mapMarketplaceListing(
    item: PluginMarketplaceSummary,
    source: 'marketplace' | 'local',
  ): CliPluginListing {
    return {
      id: item.name,
      name: item.displayName?.trim() || item.name,
      source,
      ...(item.description?.trim()
        ? { description: item.description.trim() }
        : {}),
      ...(item.version?.trim() ? { version: item.version.trim() } : {}),
    };
  }

  private async mapInstalledPlugins(
    host: TinyBunnyRuntimeHost,
    rawPlugins: readonly InstalledPluginSummary[],
  ): Promise<readonly CliInstalledPlugin[]> {
    const miniAppIds = new Set<string>();
    const listedMiniApps = await host.host.application?.miniApps
      ?.list()
      .catch(() => undefined);
    for (const app of listedMiniApps?.miniApps ?? []) {
      if (app.pluginId?.trim()) miniAppIds.add(app.pluginId.trim());
    }
    const pluginsRoot = path.join(this.deps.dataDir, 'plugins');
    if (existsSync(pluginsRoot)) {
      try {
        for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const meta = readLocalPluginManifest(
            path.join(pluginsRoot, entry.name),
          );
          if (meta?.hasMiniApp) miniAppIds.add(meta.name);
        }
      } catch {
        // ignore scan errors
      }
    }

    return rawPlugins.map((plugin) => {
      const source: 'marketplace' | 'local' =
        plugin.source === InstalledPluginSource.OFFICIAL
          ? 'marketplace'
          : 'local';
      const rawStatus = String(
        (plugin as { status?: unknown }).status ?? '',
      ).toLowerCase();
      const forbidden = (plugin as { forbidden?: unknown }).forbidden === true;
      const state: CliInstalledPlugin['state'] =
        forbidden ||
        rawStatus === 'error' ||
        rawStatus === 'invalid' ||
        rawStatus === 'needs_attention'
          ? 'needs-attention'
          : plugin.enabled
            ? 'enabled'
            : 'disabled';
      const hasMiniApp =
        miniAppIds.has(plugin.name) ||
        Boolean((plugin as { hasMiniApp?: unknown }).hasMiniApp);

      return {
        id: plugin.name,
        name: plugin.displayName?.trim() || plugin.name,
        source,
        ...(plugin.description?.trim()
          ? { description: plugin.description.trim() }
          : {}),
        ...(plugin.version?.trim() ? { version: plugin.version.trim() } : {}),
        state,
        hasMiniApp,
      };
    });
  }

  /**
   * Reconciles plugin-managed Settings connections against a COMPLETE authoritative plugin list
   * (including when `plugins` is empty), removing connections whose plugins disappeared externally
   * while leaving non-plugin connections untouched.
   */
  private syncInstalledPluginsToSettingsConnections(
    plugins: readonly CliInstalledPlugin[],
  ): void {
    const currentIds = new Set(plugins.map((p) => p.id));
    for (const prevManagedId of this.state.managedPluginConnectionIds) {
      if (!currentIds.has(prevManagedId)) {
        this.deps.removeAuthoritativeConnection(prevManagedId);
      }
    }
    // On first authoritative reconciliation (including empty plugin list) after upgrade from
    // legacy state lacking `managedPluginConnectionIdsInitialized`, prune any stale legacy
    // plugin-origin connections that were removed outside the app.
    if (!this.state.managedPluginConnectionIdsInitialized) {
      for (const existingConn of this.deps.listConnections()) {
        if (currentIds.has(existingConn.id)) continue;
        if (
          existingConn.kind === 'plugin' ||
          (existingConn.kind === 'miniapp' &&
            !this.deps.hasBoardMiniApp(existingConn.id))
        ) {
          this.deps.removeAuthoritativeConnection(existingConn.id);
        }
      }
    }
    for (const plugin of plugins) {
      this.deps.syncAuthoritativeConnection({
        id: plugin.id,
        kind: plugin.hasMiniApp ? 'miniapp' : 'plugin',
        name: plugin.name,
        enabled: plugin.state === 'enabled',
        state:
          plugin.state === 'needs-attention'
            ? 'needs-attention'
            : plugin.state === 'enabled'
              ? 'connected'
              : 'disconnected',
      });
    }
    const nextManagedIds = [...currentIds].sort();
    const prevSorted = [...this.state.managedPluginConnectionIds].sort();
    const changed =
      !this.state.managedPluginConnectionIdsInitialized ||
      nextManagedIds.length !== prevSorted.length ||
      nextManagedIds.some((id, idx) => id !== prevSorted[idx]);
    if (changed) {
      try {
        this.updateState((current) => ({
          ...current,
          managedPluginConnectionIds: nextManagedIds,
          managedPluginConnectionIdsInitialized: true,
        }));
      } catch {
        // Best-effort tracking write.
      }
    }
  }

  async listMarketplacePlugins(
    query?: string,
  ): Promise<readonly CliPluginListing[]> {
    const host = await this.requireLiveHost();
    try {
      const resp = await host.cliService.listMarketplacePlugins({
        source: InstalledPluginSource.OFFICIAL,
        ...(query?.trim() ? { keyword: query.trim() } : {}),
        limit: 100,
      });
      return (resp.plugins ?? []).map((p) =>
        this.mapMarketplaceListing(p, 'marketplace'),
      );
    } catch (error) {
      throw mapRuntimeError(error, '读取官方插件市场失败。');
    }
  }

  async listLocalPlugins(query?: string): Promise<readonly CliPluginListing[]> {
    const host = await this.requireLiveHost();
    try {
      const resp = await host.cliService.listMarketplacePlugins({
        source: InstalledPluginSource.LOCAL,
        ...(query?.trim() ? { keyword: query.trim() } : {}),
        limit: 100,
      });
      return (resp.plugins ?? []).map((p) =>
        this.mapMarketplaceListing(p, 'local'),
      );
    } catch (error) {
      throw mapRuntimeError(error, '扫描本地插件失败。');
    }
  }

  async listInstalledPlugins(): Promise<readonly CliInstalledPlugin[]> {
    const host = await this.requireLiveHost();
    try {
      const resp = await host.cliService.listInstalledPlugins({ limit: 200 });
      return await this.mapInstalledPlugins(host, resp.plugins ?? []);
    } catch (error) {
      throw mapRuntimeError(error, '读取已安装插件列表失败。');
    }
  }

  async installPlugin(
    input: CorePluginInstallInput,
  ): Promise<CliInstalledPlugin> {
    return this.enqueuePluginMutation(async () => {
      const host = await this.requireLiveHost();

      if (input.source === 'marketplace') {
        const listingId = input.listingId.trim();
        if (!listingId) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            '缺少要安装的插件标识。',
          );
        }
        try {
          await host.cliService.installPlugin({
            pluginName: listingId,
            source: InstalledPluginSource.OFFICIAL,
          });
        } catch (error) {
          throw mapRuntimeError(error, `安装市场插件 "${listingId}" 失败。`);
        }
        await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
        const installed = await this.listInstalledPlugins();
        this.syncInstalledPluginsToSettingsConnections(installed);
        const found = installed.find(
          (p) => p.id === listingId && p.source === 'marketplace',
        );
        if (!found) {
          throw new HttpError(
            502,
            'PLUGIN_INSTALL_FAILED',
            `插件 "${listingId}" 安装后未出现在列表中。`,
          );
        }
        this.deps.onSkillsChanged?.();
        return found;
      }

      if ('listingId' in input) {
        const listingId = input.listingId.trim();
        if (!listingId) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            '缺少要启用的本地插件标识。',
          );
        }
        try {
          await host.cliService.enablePlugin({
            pluginName: listingId,
            source: InstalledPluginSource.LOCAL,
          });
        } catch (error) {
          throw mapRuntimeError(error, `启用本地插件 "${listingId}" 失败。`);
        }
        await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
        const installed = await this.listInstalledPlugins();
        this.syncInstalledPluginsToSettingsConnections(installed);
        const found = installed.find(
          (p) => p.id === listingId && p.source === 'local',
        );
        if (!found) {
          throw new HttpError(
            404,
            'PLUGIN_NOT_FOUND',
            `未找到本地插件 "${listingId}"。`,
          );
        }
        this.deps.onSkillsChanged?.();
        return found;
      }

      // Controlled local directory import — preserve verbatim OS path without calling `.trim()`.
      const rawDir = input.localDirectoryPath;
      if (!rawDir?.trim() || hasControlChars(rawDir)) {
        throw new HttpError(
          400,
          'INVALID_PLUGIN_DIR',
          '本地插件目录路径无效。',
        );
      }
      if (!existsSync(rawDir)) {
        throw new HttpError(
          404,
          'INVALID_PLUGIN_DIR',
          '指定的本地插件目录不存在。',
        );
      }
      const sourceLstat = lstatSync(rawDir);
      if (sourceLstat.isSymbolicLink()) {
        throw new HttpError(
          400,
          'SYMLINK_NOT_ALLOWED',
          '不支持直接导入符号链接目录。',
        );
      }
      if (!sourceLstat.isDirectory()) {
        throw new HttpError(
          400,
          'INVALID_PLUGIN_DIR',
          '所选路径不是有效目录。',
        );
      }
      const canonicalSource = realpathSync(rawDir);
      const canonicalDataDir = existsSync(this.deps.dataDir)
        ? realpathSync(this.deps.dataDir)
        : path.resolve(this.deps.dataDir);
      const homeMinimaxDir = path.join(os.homedir(), '.minimax');

      if (
        isPathInsideOrEqual(canonicalSource, canonicalDataDir) ||
        isPathInsideOrEqual(canonicalDataDir, canonicalSource)
      ) {
        throw new HttpError(
          403,
          'PRIVATE_PATH_FORBIDDEN',
          '不允许从应用私有数据目录内导入插件。',
        );
      }
      if (isPathInsideOrEqual(canonicalSource, homeMinimaxDir)) {
        throw new HttpError(
          403,
          'PRIVATE_PATH_FORBIDDEN',
          '不允许从 ~/.minimax 目录导入插件。',
        );
      }

      const manifest = readLocalPluginManifest(canonicalSource);
      if (!manifest) {
        throw new HttpError(
          400,
          'INVALID_PLUGIN_MANIFEST',
          '所选目录缺少合法的插件清单（.minimax-plugin/plugin.json、plugin.json、.codex-plugin/plugin.json 或 .claude-plugin/plugin.json）。',
        );
      }

      // Check existing installed plugins (marketplace or local) for same-name conflict BEFORE copying.
      const existingInstalled = await this.listInstalledPlugins();
      const conflictPlugin = existingInstalled.find(
        (p) => p.id === manifest.name,
      );
      if (conflictPlugin) {
        throw new HttpError(
          409,
          'PLUGIN_ALREADY_INSTALLED',
          conflictPlugin.source === 'marketplace'
            ? `已存在同名市场插件 "${manifest.name}"，请先卸载后再导入本地版本。`
            : `本地插件 "${manifest.name}" 已存在，请先卸载后再重新导入。`,
        );
      }

      const pluginsRoot = path.join(this.deps.dataDir, 'plugins');
      mkdirSync(pluginsRoot, { recursive: true });
      const targetDir = path.join(pluginsRoot, manifest.name);
      if (existsSync(targetDir)) {
        throw new HttpError(
          409,
          'PLUGIN_ALREADY_INSTALLED',
          `本地插件 "${manifest.name}" 目录已存在，请先卸载后再重新导入。`,
        );
      }

      const stagingDir = path.join(
        pluginsRoot,
        `.staging-${randomUUID().slice(0, 12)}`,
      );
      let createdTargetDir: string | undefined;
      try {
        copyDirectorySafelyNoSymlinks(canonicalSource, stagingDir);
        renameSync(stagingDir, targetDir);
        createdTargetDir = targetDir;
      } catch (error) {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        throw mapRuntimeError(error, '复制本地插件目录失败。');
      }

      const rollbackTargetDir = async (): Promise<void> => {
        if (!createdTargetDir) return;
        const dirToRemove = createdTargetDir;
        createdTargetDir = undefined;
        await host.cliService
          .uninstallPlugin({
            pluginName: manifest.name,
            source: InstalledPluginSource.LOCAL,
          })
          .catch(() => undefined);
        try {
          rmSync(dirToRemove, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
        try {
          this.deps.removeAuthoritativeConnection(manifest.name);
        } catch {
          // ignore cleanup failure
        }
        await host.cliService.refreshPlugins().catch(() => undefined);
        await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
      };

      try {
        await host.cliService.refreshPlugins();
        const afterRefresh = await this.listInstalledPlugins();
        const discoveredLocal = afterRefresh.find(
          (p) => p.id === manifest.name && p.source === 'local',
        );
        if (!discoveredLocal) {
          await rollbackTargetDir();
          throw new HttpError(
            400,
            'INVALID_PLUGIN_MANIFEST',
            `本地插件 "${manifest.name}" 未通过运行时清单校验，请确认 plugin.json、图标与资源完整。`,
          );
        }
        if (discoveredLocal.state !== 'enabled') {
          await host.cliService.enablePlugin({
            pluginName: manifest.name,
            source: InstalledPluginSource.LOCAL,
          });
        }
        const installed = await this.listInstalledPlugins();
        const found = installed.find(
          (p) => p.id === manifest.name && p.source === 'local',
        );
        if (!found) {
          await rollbackTargetDir();
          throw new HttpError(
            502,
            'PLUGIN_INSTALL_FAILED',
            `本地插件 "${manifest.name}" 启用后未在已安装列表中回读到。`,
          );
        }
        await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
        this.syncInstalledPluginsToSettingsConnections(installed);
        // Only clear rollback guard after durable connection sync succeeds so retries never hit 409.
        createdTargetDir = undefined;
        try {
          this.deps.onSkillsChanged?.();
        } catch {
          // Best-effort post-commit notification.
        }
        return found;
      } catch (error) {
        await rollbackTargetDir();
        throw mapRuntimeError(
          error,
          `导入本地插件 "${manifest.name}" 后刷新失败。`,
        );
      }
    });
  }

  async setPluginEnabled(
    id: string,
    enabled: boolean,
  ): Promise<CliInstalledPlugin> {
    return this.enqueuePluginMutation(async () => {
      const host = await this.requireLiveHost();
      const trimmedId = id.trim();
      const rawInstalled = await host.cliService.listInstalledPlugins({
        limit: 200,
      });
      const target = (rawInstalled.plugins ?? []).find(
        (p) => p.name === trimmedId,
      );
      if (!target) {
        throw new HttpError(
          404,
          'PLUGIN_NOT_FOUND',
          `未找到已安装插件 "${trimmedId}"。`,
        );
      }

      if (!enabled) {
        // Propagate real stop errors so we never disable a plugin while its MiniApp failed to stop.
        await this.deps.stopMiniAppIfRunning(trimmedId);
      }

      try {
        if (enabled) {
          await host.cliService.enablePlugin({
            pluginName: trimmedId,
            source: target.source,
          });
        } else {
          await host.cliService.disablePlugin({
            pluginName: trimmedId,
            source: target.source,
          });
        }
      } catch (error) {
        throw mapRuntimeError(
          error,
          `${enabled ? '启用' : '停用'}插件 "${trimmedId}" 失败。`,
        );
      }

      if (!enabled) {
        this.deps.removeMiniAppFromBoard(trimmedId);
      }
      await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
      const installed = await this.listInstalledPlugins();
      this.syncInstalledPluginsToSettingsConnections(installed);
      this.deps.onSkillsChanged?.();
      const updated = installed.find((p) => p.id === trimmedId);
      if (!updated) {
        throw new HttpError(
          502,
          'PLUGIN_NOT_FOUND',
          `插件 "${trimmedId}" 更新后未回读到状态。`,
        );
      }
      return updated;
    });
  }

  /**
   * Called by `TinyBunnyCoreEngine.updateSettings({ kind: 'connection', id, enabled })` so toggling a
   * plugin connection genuinely enables/disables the runtime plugin instead of falling back to local
   * settings metadata when runtime is unavailable or fails to query.
   */
  async trySyncPluginConnectionToggle(
    id: string,
    enabled: boolean,
  ): Promise<boolean> {
    const trimmedId = id.trim();
    const existingConn = this.deps
      .listConnections()
      .find((c) => c.id === trimmedId);
    const isKnownManagedPlugin =
      this.state.managedPluginConnectionIds.includes(trimmedId);
    const hasPluginDirOnDisk =
      SAFE_PLUGIN_NAME_RE.test(trimmedId) &&
      existsSync(path.join(this.deps.dataDir, 'plugins', trimmedId));
    // Before the first authoritative plugin sync completes, any pre-existing Settings connection
    // could belong to a legacy pre-upgrade plugin and must never fall back to a fake local toggle.
    const isLegacyUnreconciledConnection =
      !this.state.managedPluginConnectionIdsInitialized &&
      Boolean(existingConn);
    const isPluginBackedConnection =
      isKnownManagedPlugin ||
      existingConn?.kind === 'plugin' ||
      isLegacyUnreconciledConnection ||
      hasPluginDirOnDisk;

    if (this.deps.isOfflineMode()) {
      if (isPluginBackedConnection) {
        throw new HttpError(
          503,
          'RUNTIME_UNAVAILABLE',
          '离线模式下无法启停运行时插件，请先启动运行时。',
        );
      }
      return false;
    }

    let rawInstalled: { readonly plugins?: readonly InstalledPluginSummary[] };
    try {
      const host = await this.requireLiveHost();
      rawInstalled = await host.cliService.listInstalledPlugins({ limit: 200 });
    } catch (error) {
      if (isPluginBackedConnection) {
        throw mapRuntimeError(
          error,
          `读取已安装插件列表失败，无法确认连接 "${trimmedId}" 归属。`,
        );
      }
      // Confirmed non-plugin connections (or unknown IDs that will 404 in settings) are not blocked.
      return false;
    }

    const exists = (rawInstalled.plugins ?? []).some(
      (p) => p.name === trimmedId,
    );
    if (exists) {
      await this.setPluginEnabled(trimmedId, enabled);
      return true;
    }
    if (isKnownManagedPlugin || existingConn?.kind === 'plugin') {
      throw new HttpError(
        404,
        'PLUGIN_NOT_FOUND',
        `插件 "${trimmedId}" 已不在已安装列表中，请刷新插件列表后重试。`,
      );
    }
    return false;
  }

  async uninstallPlugin(id: string): Promise<void> {
    return this.enqueuePluginMutation(async () => {
      const host = await this.requireLiveHost();
      const trimmedId = id.trim();
      const rawInstalled = await host.cliService.listInstalledPlugins({
        limit: 200,
      });
      const target = (rawInstalled.plugins ?? []).find(
        (p) => p.name === trimmedId,
      );
      if (!target) {
        throw new HttpError(
          404,
          'PLUGIN_NOT_FOUND',
          `未找到已安装插件 "${trimmedId}"。`,
        );
      }

      // Gracefully stop any running MiniApp first; propagate real stop failures to abort uninstall.
      await this.deps.stopMiniAppIfRunning(trimmedId);

      try {
        await host.cliService.uninstallPlugin({
          pluginName: trimmedId,
          source: target.source,
        });
      } catch (error) {
        throw mapRuntimeError(error, `卸载插件 "${trimmedId}" 失败。`);
      }

      this.deps.removeMiniAppFromBoard(trimmedId);
      this.deps.removeAuthoritativeConnection(trimmedId);
      const nextManaged = this.state.managedPluginConnectionIds.filter(
        (item) => item !== trimmedId,
      );
      if (nextManaged.length !== this.state.managedPluginConnectionIds.length) {
        try {
          this.updateState((current) => ({
            ...current,
            managedPluginConnectionIds:
              current.managedPluginConnectionIds.filter(
                (item) => item !== trimmedId,
              ),
          }));
        } catch {
          // Best-effort tracking update.
        }
      }
      await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
      this.deps.onSkillsChanged?.();
    });
  }

  async refreshPlugins(): Promise<readonly CliInstalledPlugin[]> {
    return this.enqueuePluginMutation(async () => {
      const host = await this.requireLiveHost();
      try {
        await host.cliService.refreshPlugins();
      } catch (error) {
        throw mapRuntimeError(error, '刷新插件目录失败。');
      }
      await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
      const installed = await this.listInstalledPlugins();
      this.syncInstalledPluginsToSettingsConnections(installed);
      this.deps.onSkillsChanged?.();
      return installed;
    });
  }

  async syncConnectionsFromInstalledPlugins(): Promise<void> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return;
    const resp = await host.cliService.listInstalledPlugins({ limit: 200 });
    const installed = await this.mapInstalledPlugins(host, resp.plugins ?? []);
    this.syncInstalledPluginsToSettingsConnections(installed);
  }

  // ---------------------------------------------------------------------------
  // 3. Skills & SkillHub
  // ---------------------------------------------------------------------------

  private pruneExpiredSkillPreviews(): void {
    const now = Date.now();
    for (const [id, entry] of this.skillPreviews.entries()) {
      if (entry.expiresAtMs <= now || entry.consumed) {
        this.skillPreviews.delete(id);
      }
    }
    while (this.skillPreviews.size > MAX_SKILL_PREVIEWS) {
      const oldest = this.skillPreviews.keys().next().value;
      if (!oldest) break;
      this.skillPreviews.delete(oldest);
    }
  }

  async listSkills(conversationId?: string): Promise<readonly CliSkill[]> {
    const host = await this.requireLiveHost();

    let agentName = this.deps.getBunnyAgentName();
    let workspaceDir: string | undefined;
    if (conversationId?.trim()) {
      const resolved = await this.deps.resolveVisibleConversationSession(
        conversationId.trim(),
      );
      if (resolved) {
        if (resolved.agentName) agentName = resolved.agentName;
        workspaceDir = resolved.workspaceDir;
      }
    }

    const [globalListedResp, agentListedResp, runtimeResp] = await Promise.all([
      host.cliService.listSkills({
        limit: 500,
      }),
      agentName !== 'mavis'
        ? host.cliService
            .listSkills({
              agentName,
              limit: 500,
            })
            .catch(() => ({ skills: [] as SkillInfo[] }))
        : Promise.resolve({ skills: [] as SkillInfo[] }),
      host.cliService
        .listRuntimeSkills({
          agentName,
          ...(workspaceDir ? { workspaceDir } : {}),
        })
        .catch(() => ({ skills: [] as SkillInfo[] })),
    ]);

    const seenKeys = new Set<string>();
    const out: CliSkill[] = [];

    const ingest = (skill: SkillInfo, forceOrigin?: CliSkillOrigin): void => {
      const name = typeof skill.name === 'string' ? skill.name.trim() : '';
      if (!name) return;
      const origin = forceOrigin ?? mapSkillOrigin(skill);
      const locationUri =
        typeof skill.locationUri === 'string' && skill.locationUri.trim()
          ? skill.locationUri.trim()
          : undefined;
      const dedupeKey = `${origin}|${name}|${locationUri ?? ''}`;
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);

      const id = buildSkillId(origin, name, locationUri);
      const editable = origin === 'user' || origin === 'workspace';
      const view: CliSkill = {
        id,
        name: skill.displayName?.trim() || name,
        description:
          skill.displayDescription?.trim() || skill.description?.trim() || '',
        origin,
        enabled: skill.enabled !== false,
        editable,
      };
      this.skillRecordsById.set(id, {
        view,
        name,
        ...(locationUri ? { locationUri } : {}),
        ...(skill.agentName ? { agentName: skill.agentName } : {}),
      });
      out.push(view);
    };

    for (const skill of globalListedResp.skills ?? []) {
      ingest(skill);
    }
    for (const skill of agentListedResp.skills ?? []) {
      ingest(skill);
    }
    for (const skill of runtimeResp.skills ?? []) {
      const origin = mapSkillOrigin(skill);
      const name = typeof skill.name === 'string' ? skill.name.trim() : '';
      if (!name) continue;
      const alreadyPresent = out.some(
        (existing) =>
          existing.origin === origin &&
          this.skillRecordsById.get(existing.id)?.name === name,
      );
      if (!alreadyPresent) {
        ingest(skill, origin);
      }
    }

    return out;
  }

  async setSkillEnabled(id: string, enabled: boolean): Promise<CliSkill> {
    return this.enqueueSkillMutation(async () => {
      const host = await this.requireLiveHost();
      const trimmedId = id.trim();
      if (!this.skillRecordsById.has(trimmedId)) {
        await this.listSkills();
      }
      const record = this.skillRecordsById.get(trimmedId);
      if (!record) {
        throw new HttpError(
          404,
          'SKILL_NOT_FOUND',
          `未找到技能 "${trimmedId}"。`,
        );
      }
      if (record.view.origin === 'builtin') {
        throw new HttpError(
          403,
          'BUILTIN_SKILL_PROTECTED',
          '内置技能受系统保护，不允许停用或修改。',
        );
      }
      if (record.view.origin === 'plugin') {
        throw new HttpError(
          403,
          'PLUGIN_SKILL_MANAGED',
          '插件技能随所属插件统一管理，请在插件页启停。',
        );
      }

      const result = await host.host.apiHost.skillService.setSkillEnabled(
        {
          skillName: record.name,
          ...(record.locationUri ? { locationUri: record.locationUri } : {}),
          ...(record.agentName ? { agentName: record.agentName } : {}),
        },
        enabled,
      );
      if (!result) {
        throw new HttpError(
          404,
          'SKILL_NOT_FOUND',
          `未能更新技能 "${record.name}" 状态。`,
        );
      }

      const refreshed = await this.listSkills();
      this.deps.onSkillsChanged?.();
      const updated = refreshed.find((s) => s.id === trimmedId);
      if (updated) return updated;
      const fallbackView: CliSkill = {
        ...record.view,
        enabled: result.enabled,
      };
      this.skillRecordsById.set(trimmedId, { ...record, view: fallbackView });
      return fallbackView;
    });
  }

  async listSkillHub(query?: string): Promise<CliSkillHubCatalog> {
    const host =
      this.deps.getLiveRuntimeHost() ??
      (await this.deps.ensureLiveRuntime().catch(() => undefined));
    if (!host) {
      return {
        state: 'unavailable',
        reason: '实时运行时未启动，技能库暂不可用。',
      };
    }

    const cfg = host.host.apiHost.configGetter() as {
      skillHub?: { enabled?: boolean };
    };
    if (cfg.skillHub?.enabled === false) {
      return {
        state: 'disabled',
        reason: '技能库已在当前配置中关闭。',
      };
    }

    try {
      const resp = await host.host.apiHost.skillService.listSkillHub({
        ...(query?.trim() ? { keyword: query.trim() } : {}),
        limit: 50,
      });
      const items: CliSkillHubItem[] = [];
      for (const raw of resp.skills ?? []) {
        const rec = raw as unknown as Record<string, unknown>;
        const id =
          typeof rec.id === 'number' || typeof rec.id === 'string'
            ? String(rec.id)
            : typeof rec.name === 'string'
              ? rec.name
              : '';
        const rawName = typeof rec.name === 'string' ? rec.name.trim() : '';
        const name =
          typeof rec.display_name === 'string' && rec.display_name.trim()
            ? rec.display_name.trim()
            : rawName;
        if (!id || !name) continue;
        const description =
          typeof rec.description === 'string' ? rec.description.trim() : '';
        const sourceUrl =
          typeof rec.source_url === 'string' && rec.source_url.trim()
            ? rec.source_url.trim()
            : typeof rec.url === 'string' && rec.url.trim()
              ? rec.url.trim()
              : `local-skill-hub://${encodeURIComponent(rawName || name)}`;

        this.skillHubCacheById.set(id, {
          id,
          rawName: rawName || name,
          name,
          description,
          sourceUrl,
          ...(typeof rec.publisher_source_type === 'number'
            ? { publisherSourceType: rec.publisher_source_type }
            : {}),
          ...(rec.creator_info !== undefined
            ? { creatorInfo: rec.creator_info }
            : {}),
        });
        items.push({ id, name, description });
      }
      return { state: 'available', items };
    } catch (error) {
      const message = error instanceof Error ? error.message.trim() : '';
      if (/disabled|not enabled|not configured/iu.test(message)) {
        return {
          state: 'disabled',
          reason: message || '技能库当前未启用。',
        };
      }
      return {
        state: 'unavailable',
        reason: message || '技能库服务当前不可达，请稍后重试。',
      };
    }
  }

  async previewSkill(source: CoreSkillPreviewInput): Promise<CliSkillPreview> {
    const host = await this.requireLiveHost();
    this.pruneExpiredSkillPreviews();

    if ('catalogId' in source) {
      const catalogId = source.catalogId.trim();
      if (!catalogId) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'catalogId 不能为空。');
      }
      if (!this.skillHubCacheById.has(catalogId)) {
        const hub = await this.listSkillHub();
        if (hub.state !== 'available') {
          throw new HttpError(503, 'SKILL_HUB_UNAVAILABLE', hub.reason);
        }
      }
      const item = this.skillHubCacheById.get(catalogId);
      if (!item) {
        throw new HttpError(
          404,
          'SKILL_HUB_ITEM_NOT_FOUND',
          `技能库中未找到条目 "${catalogId}"。`,
        );
      }

      const previewId = `skprv-${randomUUID().slice(0, 16)}`;
      const stored: StoredSkillPreview = {
        previewId,
        sourceType: 'catalog',
        catalogId: item.id,
        rawSkillName: item.rawName,
        url: item.sourceUrl,
        name: item.name,
        description: item.description,
        sourceLabel: `技能库 · ${item.name}`,
        isFromGit: false,
        ...(item.publisherSourceType !== undefined
          ? { publisherSourceType: item.publisherSourceType }
          : {}),
        ...(item.creatorInfo !== undefined
          ? { creatorInfo: item.creatorInfo }
          : {}),
        expiresAtMs: Date.now() + SKILL_PREVIEW_TTL_MS,
        consumed: false,
      };
      this.skillPreviews.set(previewId, stored);
      return {
        previewId,
        name: stored.name,
        description: stored.description,
        sourceLabel: stored.sourceLabel,
      };
    }

    const { url, sourceLabel } = validateRemoteSkillUrl(source.url);
    try {
      const previewResp = await host.host.apiHost.skillService.previewSkill({
        url,
      });
      const candidates = previewResp.candidates ?? [];
      if (candidates.length === 0) {
        throw new HttpError(
          404,
          'SKILL_PREVIEW_EMPTY',
          '该链接中未发现可安装的技能定义。',
        );
      }
      if (candidates.length > 1) {
        throw new HttpError(
          400,
          'AMBIGUOUS_SKILL_SOURCE',
          `该链接包含 ${candidates.length} 个技能候选，请提供指向单个技能目录的具体链接后再预览安装。`,
        );
      }
      const candidate = candidates[0];
      const rawSkillName =
        candidate.name?.trim() ||
        path.basename(candidate.sub_path || url) ||
        undefined;
      const name = rawSkillName || '未命名技能';
      const description = candidate.description?.trim() || '';
      const previewId = `skprv-${randomUUID().slice(0, 16)}`;
      const stored: StoredSkillPreview = {
        previewId,
        sourceType: 'url',
        url,
        ...(rawSkillName ? { rawSkillName } : {}),
        ...(candidate.sub_path ? { subPath: candidate.sub_path } : {}),
        ...(previewResp.repo_info?.repo_url
          ? { repoUrl: previewResp.repo_info.repo_url }
          : {}),
        ...(previewResp.repo_info?.branch
          ? { branch: previewResp.repo_info.branch }
          : {}),
        ...(previewResp.repo_info?.sha
          ? { sha: previewResp.repo_info.sha }
          : {}),
        name,
        description,
        sourceLabel,
        isFromGit: true,
        expiresAtMs: Date.now() + SKILL_PREVIEW_TTL_MS,
        consumed: false,
      };
      this.skillPreviews.set(previewId, stored);
      return {
        previewId,
        name: stored.name,
        description: stored.description,
        sourceLabel: stored.sourceLabel,
      };
    } catch (error) {
      throw mapRuntimeError(error, '预览远端技能失败。');
    }
  }

  async installSkill(previewId: string): Promise<CliSkill> {
    return this.enqueueSkillMutation(async () => {
      const host = await this.requireLiveHost();
      const trimmed = previewId.trim();
      const entry = this.skillPreviews.get(trimmed);
      if (!entry || entry.consumed) {
        throw new HttpError(
          409,
          'SKILL_PREVIEW_INVALID',
          '技能预览凭据不存在或已使用，请重新预览后再安装。',
        );
      }
      if (Date.now() > entry.expiresAtMs) {
        this.skillPreviews.delete(trimmed);
        throw new HttpError(
          409,
          'SKILL_PREVIEW_EXPIRED',
          '技能预览已过期，请重新预览后再安装。',
        );
      }

      const preInstallIds = new Set<string>(
        [...this.skillRecordsById.values()]
          .filter((r) => r.view.origin === 'user')
          .map((r) => r.view.id),
      );

      // Strictly single-use: consume before executing so concurrent or repeated calls are rejected.
      entry.consumed = true;
      this.skillPreviews.delete(trimmed);

      let installedRec: Record<string, unknown>;
      try {
        const installPayload: Record<string, unknown> = {
          url: entry.url,
          displayName: entry.name,
          isFromGit: entry.isFromGit,
          ...(entry.rawSkillName ? { name: entry.rawSkillName } : {}),
          ...(entry.subPath ? { subPath: entry.subPath } : {}),
          ...(entry.publisherSourceType !== undefined
            ? { publisherSourceType: entry.publisherSourceType }
            : {}),
          ...(entry.creatorInfo !== undefined
            ? { creatorInfo: entry.creatorInfo }
            : {}),
        };
        const res = await host.host.apiHost.skillService.installSkill(
          installPayload as Parameters<
            typeof host.host.apiHost.skillService.installSkill
          >[0],
        );
        installedRec = (res.skill ?? {}) as Record<string, unknown>;
      } catch (error) {
        throw mapRuntimeError(error, '安装技能失败。');
      }

      const installedName =
        typeof installedRec.name === 'string' && installedRec.name.trim()
          ? installedRec.name.trim()
          : entry.rawSkillName;
      const rawLocationPath =
        typeof installedRec.location === 'string' &&
        installedRec.location.trim()
          ? installedRec.location.trim()
          : undefined;
      const installedLocationUri =
        typeof installedRec.locationUri === 'string' &&
        installedRec.locationUri.trim()
          ? installedRec.locationUri.trim()
          : typeof installedRec.location_uri === 'string' &&
              installedRec.location_uri.trim()
            ? installedRec.location_uri.trim()
            : rawLocationPath
              ? pathToFileURL(
                  existsSync(rawLocationPath)
                    ? realpathSync(rawLocationPath)
                    : rawLocationPath,
                ).href.replace(/^file:/u, 'files:')
              : undefined;

      // Read back from authoritative skill registry (bounded retry on transient failure);
      // NEVER fabricate an unregistered synthetic CliSkill on miss/error.
      let refreshed: readonly CliSkill[] | undefined;
      let lastReadError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          refreshed = await this.listSkills();
          break;
        } catch (err) {
          lastReadError = err;
        }
      }
      if (!refreshed) {
        throw mapRuntimeError(
          lastReadError,
          '技能安装已完成，但回读技能列表失败，请刷新后确认安装状态。',
        );
      }

      this.deps.onSkillsChanged?.();

      const userSkills = refreshed.filter((s) => s.origin === 'user');
      // 1. Exact locationUri match (strongest identity)
      if (installedLocationUri) {
        const byLoc = userSkills.find(
          (s) =>
            this.skillRecordsById.get(s.id)?.locationUri ===
            installedLocationUri,
        );
        if (byLoc) return byLoc;
      }

      // 2. Exact raw skill name match among `origin === 'user'` skills
      if (installedName) {
        const nameMatches = userSkills.filter(
          (s) => this.skillRecordsById.get(s.id)?.name === installedName,
        );
        if (nameMatches.length === 1) {
          return nameMatches[0];
        }
        if (nameMatches.length > 1) {
          const newlyAdded = nameMatches.filter(
            (s) => !preInstallIds.has(s.id),
          );
          if (newlyAdded.length === 1) return newlyAdded[0];
        }
      }

      // 3. Authoritative direct lookup via `skillService.getSkill` (reads the freshly refreshed
      // default global handle when a previously cached agent handle hasn't observed the write yet).
      if (installedName && installedLocationUri) {
        const direct = await host.host.apiHost.skillService
          .getSkill({
            skillName: installedName,
            locationUri: installedLocationUri,
          })
          .catch(() => undefined);
        if (direct?.skill) {
          const origin = mapSkillOrigin(direct.skill);
          if (origin === 'user') {
            const locUri =
              typeof direct.skill.locationUri === 'string' &&
              direct.skill.locationUri.trim()
                ? direct.skill.locationUri.trim()
                : installedLocationUri;
            const id = buildSkillId(origin, direct.skill.name.trim(), locUri);
            const view: CliSkill = {
              id,
              name:
                direct.skill.displayName?.trim() || direct.skill.name.trim(),
              description:
                direct.skill.displayDescription?.trim() ||
                direct.skill.description?.trim() ||
                '',
              origin,
              enabled: direct.skill.enabled !== false,
              editable: true,
            };
            this.skillRecordsById.set(id, {
              view,
              name: direct.skill.name.trim(),
              locationUri: locUri,
              ...(direct.skill.agentName
                ? { agentName: direct.skill.agentName }
                : {}),
            });
            return view;
          }
        }
      }

      throw new HttpError(
        502,
        'SKILL_INSTALL_UNVERIFIED',
        '技能安装后未能唯一定位已注册记录，请刷新技能列表确认。',
      );
    });
  }
}
