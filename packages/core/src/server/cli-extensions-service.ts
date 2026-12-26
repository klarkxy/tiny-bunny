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
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  InstalledPluginSource,
  type InstalledPluginSummary,
  type PluginMarketplaceSummary,
  type SkillInfo,
} from '@mavis/protocol/local';
import type {
  McpAuthStartResult,
  McpAuthState,
  McpAuthStateView,
  McpAuthTarget,
} from '@mavis/local-runtime-v2/cli-service';

type LocalMcpSessionServer = Parameters<
  TinyBunnyRuntimeHost['cliService']['configureSessionMcpServers']
>[0]['servers'][number];
type LocalMcpServerConfig = LocalMcpSessionServer['config'];

interface LocalMcpPublicServerCapability {
  readonly name: string;
  readonly enabled: boolean;
  readonly transport: 'stdio' | 'http' | 'sse' | 'none';
  readonly description?: string;
  readonly status: 'available' | 'configured' | 'disabled' | 'error' | 'unavailable';
  readonly available: boolean;
  readonly error?: string;
  readonly sourceKind: 'builtin' | 'configured';
  readonly sourceScope?: 'project' | 'session';
  readonly managed: boolean;
  readonly tools: readonly { readonly name: string; readonly description?: string }[];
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
  CliMcpOrigin,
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
const SAFE_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const SAFE_PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const HEADER_VALUE_FORBIDDEN_RE = /[\r\n\u0000]/u;

const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_LOCAL_PLUGIN_FILES = 2_000;
const MAX_LOCAL_PLUGIN_BYTES = 50 * 1024 * 1024;
const SKILL_PREVIEW_TTL_MS = 5 * 60_000;
const MAX_SKILL_PREVIEWS = 50;

const VALID_TRANSPORTS: ReadonlySet<CliMcpTransport> = new Set([
  'stdio',
  'http',
  'streamable-http',
  'sse',
]);

export interface CliExtensionsServiceDeps {
  readonly dataDir: string;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly getBunnyMainSessionId: () => string | undefined;
  readonly getBunnyAgentName: () => string;
  readonly resolveVisibleConversationSession: (
    conversationId: string,
  ) => Promise<
    | {
        readonly conversationId: ConversationId;
        readonly sessionId: string;
        readonly workspaceDir?: string;
        readonly agentName?: string;
      }
    | undefined
  >;
  readonly stopMiniAppIfRunning: (appId: string) => Promise<void>;
  readonly refreshRuntimeCapabilities: () => Promise<void>;
  readonly syncAuthoritativeConnection: (connection: Connection) => void;
  readonly removeAuthoritativeConnection: (id: string) => void;
  readonly onSkillsChanged?: () => void;
}

interface PersistedExtensionsState {
  readonly version: 1;
  readonly sessionMcpOverrides: Record<string, readonly string[]>;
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
  readonly name: string;
  readonly description: string;
  readonly sourceLabel: string;
  readonly isFromGit: boolean;
  readonly publisherSourceType?: number;
  readonly creatorInfo?: unknown;
  readonly expiresAtMs: number;
  consumed: boolean;
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode });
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
  const record = error as { status?: unknown; code?: unknown; message?: unknown } | undefined;
  const message =
    typeof record?.message === 'string' && record.message.trim()
      ? record.message.trim()
      : fallbackMessage;
  const code = typeof record?.code === 'string' && record.code.trim() ? record.code.trim() : undefined;
  const status =
    typeof record?.status === 'number' && record.status >= 400 && record.status < 600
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
  if (/not found/iu.test(message)) return new HttpError(404, code ?? 'NOT_FOUND', message);
  if (/already exists|conflict/iu.test(message)) return new HttpError(409, code ?? 'CONFLICT', message);
  if (/invalid|required|must|unsupported/iu.test(message)) {
    return new HttpError(400, code ?? 'VALIDATION_ERROR', message);
  }
  return new HttpError(502, code ?? 'RUNTIME_ERROR', message);
}

function normalizeTransport(raw: unknown): CliMcpTransport {
  if (raw === 'stdio' || raw === 'http' || raw === 'streamable-http' || raw === 'sse') {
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

function validateServerName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed) || !SAFE_SERVER_NAME_RE.test(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MCP 服务器名称不合法，仅允许字母、数字及 . _ : @ -（1–128 字符）。',
    );
  }
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'MCP 服务器名称不允许包含路径字符。');
  }
  return trimmed;
}

function validateTimeoutMs(value: number | null | undefined): number | undefined {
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
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/u.test(trimmed)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'MCP 服务地址格式无效，不能包含空白或控制字符。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'VALIDATION_ERROR', 'MCP 服务地址必须是合法的 URL。');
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
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'stdio 命令不能为空且不能包含控制字符。');
  }
  return trimmed;
}

function validateStdioArgs(args: readonly string[] | undefined): string[] | undefined {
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
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(env)) {
    if (FORBIDDEN_KEYS.has(key) || !ENV_KEY_RE.test(key)) {
      throw new HttpError(400, 'VALIDATION_ERROR', `环境变量名 "${key}" 不合法。`);
    }
    if (typeof value !== 'string' || value.includes('\u0000')) {
      throw new HttpError(400, 'VALIDATION_ERROR', `环境变量 "${key}" 的值无效。`);
    }
    out[key] = value;
  }
  return { ...out };
}

function validateHeadersRecord(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'headers 必须是键值对对象。');
  }
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(headers)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || FORBIDDEN_KEYS.has(trimmedKey) || !HEADER_NAME_RE.test(trimmedKey)) {
      throw new HttpError(400, 'VALIDATION_ERROR', `请求头名称 "${key}" 不合法。`);
    }
    if (typeof value !== 'string' || HEADER_VALUE_FORBIDDEN_RE.test(value)) {
      throw new HttpError(400, 'VALIDATION_ERROR', `请求头 "${trimmedKey}" 的值包含非法换行或空字符。`);
    }
    out[trimmedKey] = value;
  }
  return { ...out };
}

function validateCallbackUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '授权回调链接无效。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'VALIDATION_ERROR', '授权回调链接不是合法 URL。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'VALIDATION_ERROR', '授权回调链接仅支持 http/https。');
  }
  return trimmed;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower.startsWith('127.')
  );
}

function isPrivateOrDisallowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (isLoopbackHost(lower)) return true;
  if (lower === '0.0.0.0' || lower === '::') return true;
  if (lower.endsWith('.local') || lower.endsWith('.internal')) return true;
  // Basic IPv4 RFC1918 / link-local rejection for remote Skill URLs.
  if (/^10\./u.test(lower) || /^192\.168\./u.test(lower) || /^169\.254\./u.test(lower)) {
    return true;
  }
  const m172 = /^172\.(\d+)\./u.exec(lower);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
    return true;
  }
  return false;
}

function validateRemoteSkillUrl(rawUrl: string): { readonly url: string; readonly sourceLabel: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/u.test(trimmed)) {
    throw new HttpError(400, 'INVALID_SKILL_URL', '技能链接无效，不能包含空白或控制字符。');
  }
  // Explicitly reject local filesystem paths & file:// scheme.
  if (
    /^[a-zA-Z]:[\\/]/u.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.toLowerCase().startsWith('file:')
  ) {
    throw new HttpError(400, 'INVALID_SKILL_URL', '技能预览仅支持远端 HTTPS 链接，不支持本地文件路径。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'INVALID_SKILL_URL', '技能链接不是合法的远端地址。');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'INVALID_SKILL_URL', '技能链接不允许内嵌凭据。');
  }

  const allowLocalTest = process.env.TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL === '1';
  if (parsed.protocol === 'https:') {
    if (!allowLocalTest && isPrivateOrDisallowedHost(parsed.hostname)) {
      throw new HttpError(400, 'INVALID_SKILL_URL', '不允许从本机或内网地址导入技能。');
    }
  } else if (parsed.protocol === 'http:' && allowLocalTest && isLoopbackHost(parsed.hostname)) {
    // Allowed strictly under explicit test environment variable for offline verification stubs.
  } else {
    throw new HttpError(400, 'INVALID_SKILL_URL', '技能预览仅支持安全的 HTTPS 链接。');
  }

  const safeLabel = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/u, '') || parsed.origin;
  return { url: trimmed, sourceLabel: safeLabel };
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | undefined {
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

function readRawUserMcpDocument(dataDir: string): Record<string, Record<string, unknown>> {
  const filePath = path.join(dataDir, 'mcp.json');
  const parsed = readJsonObjectSafe(filePath);
  if (!parsed) return {};
  const servers =
    parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? (parsed.mcpServers as Record<string, unknown>)
      : parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)
        ? (parsed.servers as Record<string, unknown>)
        : parsed;

  const out: Record<string, Record<string, unknown>> = Object.create(null) as Record<
    string,
    Record<string, unknown>
  >;
  for (const [key, val] of Object.entries(servers)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      out[key] = val as Record<string, unknown>;
    }
  }
  return out;
}

function readRawStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function readLocalPluginManifest(dirPath: string): {
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly version?: string;
  readonly hasMiniApp: boolean;
} | undefined {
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
  if (!rawName || FORBIDDEN_KEYS.has(rawName) || !SAFE_PLUGIN_NAME_RE.test(rawName)) {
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
      if (entry.name === '.' || entry.name === '..' || entry.name === '.git') continue;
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
  if (sourceKind === 'plugin' || sourceKind.startsWith('plugin-') || scope === 'plugin') {
    return 'plugin';
  }
  if (sourceKind === 'workspace' || sourceKind === 'project' || scope === 'workspace' || scope === 'project') {
    return 'workspace';
  }
  return 'user';
}

function buildSkillId(origin: CliSkillOrigin, name: string, locationUri?: string): string {
  const safeName = name.trim();
  if (!locationUri) return `skill:${origin}:${safeName}`;
  const hash = createHash('sha256').update(`${origin}|${safeName}|${locationUri}`).digest('hex').slice(0, 8);
  return `skill:${origin}:${safeName}:${hash}`;
}

export class CliExtensionsService {
  private readonly deps: CliExtensionsServiceDeps;
  private readonly stateFilePath: string;
  private state: PersistedExtensionsState;
  private mcpMutationChain: Promise<void> = Promise.resolve();
  private pluginMutationChain: Promise<void> = Promise.resolve();
  private skillMutationChain: Promise<void> = Promise.resolve();
  private readonly activeMcpAttempts = new Map<string, string>();
  private readonly skillRecordsById = new Map<string, InternalSkillRecord>();
  private readonly skillHubCacheById = new Map<string, CachedSkillHubItem>();
  private readonly skillPreviews = new Map<string, StoredSkillPreview>();

  constructor(deps: CliExtensionsServiceDeps) {
    this.deps = deps;
    this.stateFilePath = path.join(deps.dataDir, 'private-extensions-state.json');
    this.state = this.loadPersistedState();
  }

  private loadPersistedState(): PersistedExtensionsState {
    const fallback: PersistedExtensionsState = { version: 1, sessionMcpOverrides: {} };
    if (!existsSync(this.stateFilePath)) return fallback;
    try {
      const parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as Partial<PersistedExtensionsState>;
      const overrides: Record<string, readonly string[]> = Object.create(null) as Record<
        string,
        readonly string[]
      >;
      if (parsed.sessionMcpOverrides && typeof parsed.sessionMcpOverrides === 'object') {
        for (const [convId, list] of Object.entries(parsed.sessionMcpOverrides)) {
          if (FORBIDDEN_KEYS.has(convId) || !Array.isArray(list)) continue;
          const cleaned = [...new Set(list.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))];
          overrides[convId] = cleaned;
        }
      }
      return { version: 1, sessionMcpOverrides: { ...overrides } };
    } catch {
      return fallback;
    }
  }

  private persistState(): void {
    writeJsonAtomic(this.stateFilePath, this.state, 0o600);
  }

  private async enqueueMcpMutation<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mcpMutationChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.mcpMutationChain = prev.then(() => gate, () => gate);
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
    this.pluginMutationChain = prev.then(() => gate, () => gate);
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
    this.skillMutationChain = prev.then(() => gate, () => gate);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async requireLiveHost(): Promise<TinyBunnyRuntimeHost> {
    const host = this.deps.getLiveRuntimeHost() ?? (await this.deps.ensureLiveRuntime());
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
    return host.host.apiHost.mcpService.createMavisAdapter((_type, _payload) => {
      void this.deps.refreshRuntimeCapabilities().catch(() => undefined);
    });
  }

  // ---------------------------------------------------------------------------
  // 1. MCP Server Discovery, CRUD, Session Override, OAuth & Honest Probe
  // ---------------------------------------------------------------------------

  private async collectMcpInventory(host: TinyBunnyRuntimeHost): Promise<readonly InternalMcpEntry[]> {
    const adapter = this.getMcpAdapter(host);
    const bunnySessionId = this.deps.getBunnyMainSessionId();

    const [userListResp, capsResp, authStatesResp, installedPluginsResp] = await Promise.all([
      adapter.listServers({}).catch(() => ({ servers: [] as unknown[] })),
      host.cliService
        .listMcpServers({ ...(bunnySessionId ? { sessionId: bunnySessionId } : {}) })
        .catch(() => ({ servers: [] as LocalMcpPublicServerCapability[] })),
      host.cliService
        .listMcpAuthStates({ ...(bunnySessionId ? { sessionId: bunnySessionId } : {}) })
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
        authByPlugin.set(`${view.target.pluginName}:${view.target.serverName}`, view);
      }
    }

    const officialPluginNames = new Set<string>();
    for (const plugin of installedPluginsResp.plugins ?? []) {
      if (plugin.source === InstalledPluginSource.OFFICIAL) {
        officialPluginNames.add(plugin.name.trim().toLowerCase());
      }
    }

    const capsList = ((capsResp as { servers?: LocalMcpPublicServerCapability[] }).servers ??
      []) as LocalMcpPublicServerCapability[];
    const capByName = new Map<string, LocalMcpPublicServerCapability>();
    for (const cap of capsList) {
      if (cap.sourceScope === 'session') continue;
      capByName.set(`${cap.sourceKind}:${cap.sourceScope ?? 'user'}:${cap.name}`, cap);
    }

    const rawUserDocs = readRawUserMcpDocument(this.deps.dataDir);
    const entries: InternalMcpEntry[] = [];
    const seenIds = new Set<string>();

    // 1. User configured MCP servers (origin: 'user', editable: true)
    const userServers = (userListResp.servers ?? []) as Array<{
      readonly name?: string;
      readonly enabled?: boolean;
      readonly transport?: string;
      readonly authState?: McpAuthState;
    }>;
    for (const summary of userServers) {
      const name = typeof summary.name === 'string' ? summary.name.trim() : '';
      if (!name || seenIds.has(name)) continue;
      seenIds.add(name);
      const detailResp = await adapter.getServer({ name }).catch(() => ({ server: undefined }));
      const safeDetail = detailResp.server as
        | {
            readonly enabled?: boolean;
            readonly config?: {
              readonly transport?: string;
              readonly timeoutMs?: number;
            };
          }
        | undefined;
      const transport = normalizeTransport(safeDetail?.config?.transport ?? summary.transport);
      const timeoutMs =
        typeof safeDetail?.config?.timeoutMs === 'number'
          ? safeDetail.config.timeoutMs
          : undefined;
      const authView = authByUser.get(name);
      const auth = mapMcpAuthState(authView?.authState ?? summary.authState, transport, false);
      const cap = capByName.get(`configured:user:${name}`);
      const runtimeTools = (cap?.tools ?? [])
        .map((t) => t.name)
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0);
      const rawCfg = rawUserDocs[name];

      entries.push({
        view: {
          id: name,
          name,
          transport,
          origin: 'user',
          enabled: safeDetail?.enabled ?? summary.enabled ?? true,
          editable: true,
          auth,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
        serverName: name,
        ...(transport !== 'stdio' ? { authTarget: { kind: 'user', serverName: name } } : {}),
        ...(runtimeTools.length > 0 ? { runtimeTools } : {}),
        ...(rawCfg ? { sessionConfig: this.toSessionServerConfig(transport, rawCfg) } : {}),
      });
    }

    // 2. Project MCP servers (origin: 'project', editable: false)
    let projectWorkspaceRoot: string | undefined;
    if (bunnySessionId) {
      const sessionInfo = await host.cliService
        .getSession({ id: bunnySessionId })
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
      const runtimeTools = (cap.tools ?? [])
        .map((t) => t.name)
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0);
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
        ...(transport !== 'stdio' && bunnySessionId && projectWorkspaceRoot
          ? {
              authTarget: {
                kind: 'project',
                serverName: cap.name,
                sessionId: bunnySessionId,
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

    // Also include installed official/local plugins declaring MCP servers so official plugins are
    // visible with `origin: 'plugin'` and `auth: 'not-required'`.
    for (const plugin of installedPluginsResp.plugins ?? []) {
      const mcpNames = ((plugin as { mcpServerNames?: readonly string[] }).mcpServerNames ??
        []) as readonly string[];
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
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0);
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
        enabled: true,
      };
    }
    const headers = readRawStringRecord(raw.headers);
    return {
      type: transport,
      ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      enabled: true,
    };
  }

  private async resolveMcpEntry(
    host: TinyBunnyRuntimeHost,
    rawId: string,
  ): Promise<InternalMcpEntry> {
    const trimmed = rawId.trim();
    if (!trimmed) {
      throw new HttpError(404, 'MCP_SERVER_NOT_FOUND', '未找到指定的 MCP 服务器。');
    }
    const inventory = await this.collectMcpInventory(host);
    const exact = inventory.find((item) => item.view.id === trimmed);
    if (exact) return exact;
    const byName = inventory.find((item) => item.serverName === trimmed);
    if (byName) return byName;
    throw new HttpError(404, 'MCP_SERVER_NOT_FOUND', `未找到 MCP 服务器 "${trimmed}"。`);
  }

  async listMcpServers(): Promise<readonly CliMcpServer[]> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return [];
    const inventory = await this.collectMcpInventory(host);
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
      throw new HttpError(404, 'MCP_SERVER_NOT_FOUND', `未找到 MCP 服务器 "${id}"。`);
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
      ...(typeof safe.config.timeoutMs === 'number' ? { timeoutMs: safe.config.timeoutMs } : {}),
      ...(transport === 'stdio'
        ? {
            ...(typeof safe.config.command === 'string' ? { command: safe.config.command } : {}),
            ...(Array.isArray(safe.config.args) ? { args: [...safe.config.args] } : {}),
            ...(Array.isArray(safe.config.envKeys) ? { envKeys: [...safe.config.envKeys] } : {}),
          }
        : {
            ...(configuredUrl ? { url: configuredUrl } : {}),
            ...(Array.isArray(safe.config.headerKeys)
              ? { headerKeys: [...safe.config.headerKeys] }
              : {}),
          }),
    };
  }

  async createMcpServer(input: CoreMcpServerCreateInput): Promise<CliMcpServer> {
    const name = validateServerName(input.name);
    if (!VALID_TRANSPORTS.has(input.transport)) {
      throw new HttpError(400, 'VALIDATION_ERROR', `不支持的传输方式 "${String(input.transport)}"。`);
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
        throw new HttpError(400, 'VALIDATION_ERROR', 'stdio 外部工具不能设置 URL 或请求头。');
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
      if (input.command !== undefined || input.args !== undefined || input.env !== undefined) {
        throw new HttpError(400, 'VALIDATION_ERROR', '远程外部工具不能设置 stdio 命令、参数或环境变量。');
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

  async updateMcpServer(id: string, input: CoreMcpServerUpdateInput): Promise<CliMcpServer> {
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
        throw new HttpError(400, 'VALIDATION_ERROR', `不支持的传输方式 "${String(nextTransport)}"。`);
      }
      const isSwitchingTransport = nextTransport !== entry.view.transport;
      const hasTimeoutField = Object.prototype.hasOwnProperty.call(input, 'timeoutMs');
      const validatedTimeout =
        input.timeoutMs === null ? null : validateTimeoutMs(input.timeoutMs);

      const rawExisting = readRawUserMcpDocument(this.deps.dataDir)[entry.serverName] ?? {};
      const adapter = this.getMcpAdapter(host);

      if (nextTransport === 'stdio') {
        if (input.url !== undefined || input.headers !== undefined || input.removeHeaderKeys?.length || input.clearHeaders) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'stdio 外部工具不能设置 URL 或请求头。');
        }
        const command =
          input.command !== undefined
            ? validateStdioCommand(input.command)
            : isSwitchingTransport
              ? validateStdioCommand('')
              : undefined;
        const args = validateStdioArgs(input.args);
        const envPatch = validateEnvRecord(input.env);
        const removeEnvKeys = (input.removeEnvKeys ?? []).map((k) => k.trim()).filter(Boolean);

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

        try {
          await adapter.updateServer({
            name: entry.serverName,
            ...(isSwitchingTransport ? { transport: 'stdio' } : {}),
            ...(command !== undefined ? { command } : {}),
            ...(args !== undefined ? { args } : {}),
            ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
            ...(hasTimeoutField ? { timeoutMs: validatedTimeout } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          });
        } catch (error) {
          throw mapRuntimeError(error, '更新 MCP 服务器失败。');
        }
      } else {
        if (input.command !== undefined || input.args !== undefined || input.env !== undefined || input.removeEnvKeys?.length || input.clearEnv) {
          throw new HttpError(400, 'VALIDATION_ERROR', '远程外部工具不能设置 stdio 命令、参数或环境变量。');
        }
        const url =
          input.url !== undefined
            ? validateRemoteMcpUrl(input.url)
            : isSwitchingTransport
              ? validateRemoteMcpUrl('')
              : undefined;
        const headersPatch = validateHeadersRecord(input.headers);
        const removeHeaderKeys = (input.removeHeaderKeys ?? []).map((k) => k.trim()).filter(Boolean);

        let mergedHeaders: Record<string, string> | undefined;
        if (input.clearHeaders || isSwitchingTransport) {
          mergedHeaders = { ...(headersPatch ?? {}) };
        } else if (headersPatch !== undefined || removeHeaderKeys.length > 0) {
          const existingHeaders = readRawStringRecord(rawExisting.headers);
          const removeLower = new Set(removeHeaderKeys.map((k) => k.toLowerCase()));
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

        try {
          await adapter.updateServer({
            name: entry.serverName,
            ...(isSwitchingTransport ? { transport: nextTransport } : {}),
            ...(url !== undefined ? { url } : {}),
            ...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
            ...(hasTimeoutField ? { timeoutMs: validatedTimeout } : {}),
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

  async setMcpServerEnabled(id: string, enabled: boolean): Promise<CliMcpServer> {
    return this.updateMcpServer(id, { enabled });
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
          throw new HttpError(404, 'MCP_SERVER_NOT_FOUND', `未找到 MCP 服务器 "${id}"。`);
        }
      } catch (error) {
        throw mapRuntimeError(error, '删除 MCP 服务器失败。');
      }
      await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
    });
  }

  /**
   * Honest probe: NEVER treats upstream `public-facade.ts`'s placeholder `tools: []` as a passing test.
   * Only returns `connected` when real live-enumerated tool names exist; otherwise combines real
   * `testMcpAuthTarget` or honestly reports `unavailable` / `failed` with a clear reason.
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

    if (entry.runtimeTools && entry.runtimeTools.length > 0) {
      return {
        state: 'connected',
        toolNames: [...entry.runtimeTools],
      };
    }

    if (entry.isOfficialPlugin) {
      return {
        state: 'unavailable',
        reason: '官方插件连接由官方账号托管，暂不支持独立实时工具枚举探测。',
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
        const testRes = await host.cliService.testMcpAuthTarget(entry.authTarget);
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
          reason: '连接与鉴权检查已通过，但当前运行时尚未开放实时工具列表枚举。',
        };
      } catch (error) {
        const msg = error instanceof Error && error.message.trim() ? error.message.trim() : '';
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

  async getSessionMcp(rawConversationId: string): Promise<CliMcpSessionOverride> {
    const resolved = await this.deps.resolveVisibleConversationSession(rawConversationId);
    if (!resolved) {
      throw new HttpError(
        403,
        'SESSION_NOT_ALLOWED',
        '仅支持对可见用户对话配置 MCP 范围，不允许操作隐藏或插件私有会话。',
      );
    }
    const stored = this.state.sessionMcpOverrides[resolved.conversationId];
    if (!stored) {
      return { kind: 'inherit' };
    }
    return { kind: 'replace', serverIds: [...stored] };
  }

  async setSessionMcp(
    rawConversationId: string,
    input: CliMcpSessionOverride,
  ): Promise<CliMcpSessionOverride> {
    return this.enqueueMcpMutation(async () => {
      const host = await this.requireLiveHost();
      const resolved = await this.deps.resolveVisibleConversationSession(rawConversationId);
      if (!resolved) {
        throw new HttpError(
          403,
          'SESSION_NOT_ALLOWED',
          '仅支持对可见用户对话配置 MCP 范围，不允许操作隐藏或插件私有会话。',
        );
      }

      if (input.kind === 'inherit') {
        await host.cliService.clearSessionMcpServers(resolved.sessionId);
        const nextOverrides = { ...this.state.sessionMcpOverrides };
        delete nextOverrides[resolved.conversationId];
        this.state = { version: 1, sessionMcpOverrides: nextOverrides };
        this.persistState();
        return { kind: 'inherit' };
      }

      const inventory = await this.collectMcpInventory(host);
      const byId = new Map<string, InternalMcpEntry>();
      for (const item of inventory) {
        byId.set(item.view.id, item);
      }

      const dedupedIds: string[] = [];
      const seen = new Set<string>();
      const sessionServers: LocalMcpSessionServer[] = [];

      for (const rawServerId of input.serverIds) {
        const trimmed = typeof rawServerId === 'string' ? rawServerId.trim() : '';
        if (!trimmed) {
          throw new HttpError(400, 'INVALID_MCP_SERVER_ID', 'MCP 服务器 ID 不能为空。');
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
        sessionServers.push({
          name: matched.serverName,
          config: matched.sessionConfig ?? {
            type: matched.view.transport,
            enabled: matched.view.enabled,
          },
        });
      }

      await host.cliService.configureSessionMcpServers({
        sessionId: resolved.sessionId,
        servers: sessionServers,
      });

      this.state = {
        version: 1,
        sessionMcpOverrides: {
          ...this.state.sessionMcpOverrides,
          [resolved.conversationId]: dedupedIds,
        },
      };
      this.persistState();
      return { kind: 'replace', serverIds: dedupedIds };
    });
  }

  async getMcpAuth(id: string): Promise<CliMcpAuthAttempt> {
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    if (entry.isOfficialPlugin || entry.view.origin === 'builtin' || entry.view.transport === 'stdio') {
      return { state: 'not-required' };
    }
    const bunnySessionId = this.deps.getBunnyMainSessionId();
    const { states } = await host.cliService
      .listMcpAuthStates({ ...(bunnySessionId ? { sessionId: bunnySessionId } : {}) })
      .catch(() => ({ states: [] as McpAuthStateView[] }));
    const matched = states.find((s) => this.matchesAuthTarget(s.target, entry.authTarget));
    return {
      state: mapMcpAuthState(matched?.authState, entry.view.transport, false),
      ...(matched?.attemptId ? { attemptId: matched.attemptId } : {}),
    };
  }

  async startMcpAuth(id: string, force = false): Promise<CoreMcpAuthStartResponse> {
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    if (entry.isOfficialPlugin) {
      throw new HttpError(
        403,
        'OFFICIAL_PLUGIN_AUTH_MANAGED',
        '官方插件使用官方账号鉴权，不支持单独套用用户 OAuth。',
      );
    }
    if (!entry.authTarget || entry.view.transport === 'stdio' || entry.view.origin === 'builtin') {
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
      this.activeMcpAttempts.set(result.attemptId, entry.view.id);
      return {
        attempt: { state: 'authorizing', attemptId: result.attemptId },
        launch: {
          authUrl: result.authUrl,
          requiresConfirmation: result.requiresConfirmation,
          ...(result.confirmation?.sourceLabel ? { sourceLabel: result.confirmation.sourceLabel } : {}),
          ...(result.confirmation?.serverOrigin ? { serverOrigin: result.confirmation.serverOrigin } : {}),
          ...(result.confirmation?.issuer ? { issuer: result.confirmation.issuer } : {}),
          ...(result.confirmation?.authorizationHost
            ? { authorizationHost: result.confirmation.authorizationHost }
            : {}),
        },
      };
    }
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
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    const trimmedAttempt = attemptId.trim();
    if (!trimmedAttempt) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'attemptId 不能为空。');
    }
    const ownedServerId = this.activeMcpAttempts.get(trimmedAttempt);
    if (ownedServerId && ownedServerId !== entry.view.id) {
      throw new HttpError(409, 'ATTEMPT_MISMATCH', '授权尝试与目标外部工具不匹配。');
    }
    const validCallback = validateCallbackUrl(callbackUrl);
    try {
      const completed = await host.cliService.completeMcpAuth(trimmedAttempt, validCallback);
      this.activeMcpAttempts.delete(trimmedAttempt);
      return {
        state: mapMcpAuthState(completed.state.authState, entry.view.transport, false),
      };
    } catch (error) {
      throw mapRuntimeError(error, '完成 MCP 授权失败。');
    }
  }

  async cancelMcpAuth(id: string, attemptId: string): Promise<CliMcpAuthAttempt> {
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    const trimmedAttempt = attemptId.trim();
    if (!trimmedAttempt) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'attemptId 不能为空。');
    }
    const ownedServerId = this.activeMcpAttempts.get(trimmedAttempt);
    if (ownedServerId && ownedServerId !== entry.view.id) {
      throw new HttpError(409, 'ATTEMPT_MISMATCH', '授权尝试与目标外部工具不匹配。');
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
    if (!entry.authTarget || entry.view.transport === 'stdio' || entry.view.origin === 'builtin') {
      throw new HttpError(
        400,
        'MCP_AUTH_NOT_SUPPORTED',
        '该外部工具不支持清除 OAuth 授权。',
      );
    }
    try {
      const cleared = await host.cliService.clearMcpAuth(entry.authTarget);
      return {
        state: mapMcpAuthState(cleared.state.authState, entry.view.transport, false),
      };
    } catch (error) {
      throw mapRuntimeError(error, '清除 MCP 授权失败。');
    }
  }

  async setMcpClientSecret(id: string, secret: string | null): Promise<{ readonly configured: boolean }> {
    const host = await this.requireLiveHost();
    const entry = await this.resolveMcpEntry(host, id);
    if (entry.view.origin !== 'user' || entry.view.transport === 'stdio') {
      throw new HttpError(
        403,
        'MCP_AUTH_NOT_SUPPORTED',
        '仅个人配置的远程外部工具支持设置客户端密钥。',
      );
    }
    const cleanSecret = typeof secret === 'string' && secret.trim() ? secret.trim() : undefined;
    try {
      await host.cliService.setMcpUserClientSecret(entry.serverName, cleanSecret);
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
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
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
    // Also detect MiniApps on disabled local plugins under `<dataDir>/plugins`
    const pluginsRoot = path.join(this.deps.dataDir, 'plugins');
    if (existsSync(pluginsRoot)) {
      try {
        for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const meta = readLocalPluginManifest(path.join(pluginsRoot, entry.name));
          if (meta?.hasMiniApp) miniAppIds.add(meta.name);
        }
      } catch {
        // ignore scan errors
      }
    }

    return rawPlugins.map((plugin) => {
      const source: 'marketplace' | 'local' =
        plugin.source === InstalledPluginSource.OFFICIAL ? 'marketplace' : 'local';
      const rawStatus = String((plugin as { status?: unknown }).status ?? '').toLowerCase();
      const forbidden = (plugin as { forbidden?: unknown }).forbidden === true;
      const state: CliInstalledPlugin['state'] =
        forbidden || rawStatus === 'error' || rawStatus === 'invalid' || rawStatus === 'needs_attention'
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
        ...(plugin.description?.trim() ? { description: plugin.description.trim() } : {}),
        ...(plugin.version?.trim() ? { version: plugin.version.trim() } : {}),
        state,
        hasMiniApp,
      };
    });
  }

  private syncInstalledPluginsToSettingsConnections(
    plugins: readonly CliInstalledPlugin[],
  ): void {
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
  }

  async listMarketplacePlugins(query?: string): Promise<readonly CliPluginListing[]> {
    const host = await this.requireLiveHost();
    try {
      const resp = await host.cliService.listMarketplacePlugins({
        source: InstalledPluginSource.OFFICIAL,
        ...(query?.trim() ? { keyword: query.trim() } : {}),
        limit: 100,
      });
      return (resp.plugins ?? []).map((p) => this.mapMarketplaceListing(p, 'marketplace'));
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
      return (resp.plugins ?? []).map((p) => this.mapMarketplaceListing(p, 'local'));
    } catch (error) {
      throw mapRuntimeError(error, '扫描本地插件失败。');
    }
  }

  async listInstalledPlugins(): Promise<readonly CliInstalledPlugin[]> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return [];
    try {
      const resp = await host.cliService.listInstalledPlugins({ limit: 200 });
      return await this.mapInstalledPlugins(host, resp.plugins ?? []);
    } catch (error) {
      throw mapRuntimeError(error, '读取已安装插件列表失败。');
    }
  }

  async installPlugin(input: CorePluginInstallInput): Promise<CliInstalledPlugin> {
    return this.enqueuePluginMutation(async () => {
      const host = await this.requireLiveHost();

      if (input.source === 'marketplace') {
        const listingId = input.listingId.trim();
        if (!listingId) {
          throw new HttpError(400, 'VALIDATION_ERROR', '缺少要安装的插件标识。');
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
        const found = installed.find((p) => p.id === listingId);
        if (!found) {
          throw new HttpError(502, 'PLUGIN_INSTALL_FAILED', `插件 "${listingId}" 安装后未出现在列表中。`);
        }
        this.deps.onSkillsChanged?.();
        return found;
      }

      if ('listingId' in input) {
        const listingId = input.listingId.trim();
        if (!listingId) {
          throw new HttpError(400, 'VALIDATION_ERROR', '缺少要启用的本地插件标识。');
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
        const found = installed.find((p) => p.id === listingId);
        if (!found) {
          throw new HttpError(404, 'PLUGIN_NOT_FOUND', `未找到本地插件 "${listingId}"。`);
        }
        this.deps.onSkillsChanged?.();
        return found;
      }

      // Controlled local directory import (Main verified via native picker).
      const rawDir = input.localDirectoryPath.trim();
      if (!rawDir || CONTROL_CHAR_RE.test(rawDir)) {
        throw new HttpError(400, 'INVALID_PLUGIN_DIR', '本地插件目录路径无效。');
      }
      if (!existsSync(rawDir)) {
        throw new HttpError(404, 'INVALID_PLUGIN_DIR', '指定的本地插件目录不存在。');
      }
      const sourceLstat = lstatSync(rawDir);
      if (sourceLstat.isSymbolicLink()) {
        throw new HttpError(400, 'SYMLINK_NOT_ALLOWED', '不支持直接导入符号链接目录。');
      }
      if (!sourceLstat.isDirectory()) {
        throw new HttpError(400, 'INVALID_PLUGIN_DIR', '所选路径不是有效目录。');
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
          '所选目录缺少合法的插件清单（.minimax-plugin/plugin.json 或 plugin.json）。',
        );
      }

      const pluginsRoot = path.join(this.deps.dataDir, 'plugins');
      mkdirSync(pluginsRoot, { recursive: true });
      const targetDir = path.join(pluginsRoot, manifest.name);
      if (existsSync(targetDir)) {
        throw new HttpError(
          409,
          'PLUGIN_ALREADY_INSTALLED',
          `本地插件 "${manifest.name}" 已存在，请先卸载后再重新导入。`,
        );
      }

      const stagingDir = path.join(pluginsRoot, `.staging-${randomUUID().slice(0, 12)}`);
      try {
        copyDirectorySafelyNoSymlinks(canonicalSource, stagingDir);
        renameSync(stagingDir, targetDir);
      } catch (error) {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        throw mapRuntimeError(error, '复制本地插件目录失败。');
      }

      try {
        await host.cliService.refreshPlugins();
        const afterRefresh = await this.listInstalledPlugins();
        const existing = afterRefresh.find((p) => p.id === manifest.name);
        if (!existing) {
          try {
            rmSync(targetDir, { recursive: true, force: true });
            await host.cliService.refreshPlugins().catch(() => undefined);
          } catch {
            // ignore cleanup error
          }
          throw new HttpError(
            400,
            'INVALID_PLUGIN_MANIFEST',
            `本地插件 "${manifest.name}" 未通过运行时清单校验，请确认 plugin.json、图标与资源完整。`,
          );
        }
        if (existing.state !== 'enabled') {
          await host.cliService
            .enablePlugin({
              pluginName: manifest.name,
              source: InstalledPluginSource.LOCAL,
            })
            .catch(() => undefined);
        }
        await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
        const installed = await this.listInstalledPlugins();
        this.syncInstalledPluginsToSettingsConnections(installed);
        this.deps.onSkillsChanged?.();
        const found = installed.find((p) => p.id === manifest.name);
        if (!found) {
          throw new HttpError(
            502,
            'PLUGIN_INSTALL_FAILED',
            `本地插件 "${manifest.name}" 启用后未在已安装列表中回读到。`,
          );
        }
        return found;
      } catch (error) {
        throw mapRuntimeError(error, `导入本地插件 "${manifest.name}" 后刷新失败。`);
      }
    });
  }

  async setPluginEnabled(id: string, enabled: boolean): Promise<CliInstalledPlugin> {
    return this.enqueuePluginMutation(async () => {
      const host = await this.requireLiveHost();
      const trimmedId = id.trim();
      const rawInstalled = await host.cliService.listInstalledPlugins({ limit: 200 });
      const target = (rawInstalled.plugins ?? []).find((p) => p.name === trimmedId);
      if (!target) {
        throw new HttpError(404, 'PLUGIN_NOT_FOUND', `未找到已安装插件 "${trimmedId}"。`);
      }

      if (!enabled) {
        await this.deps.stopMiniAppIfRunning(trimmedId).catch(() => undefined);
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
        throw mapRuntimeError(error, `${enabled ? '启用' : '停用'}插件 "${trimmedId}" 失败。`);
      }

      await this.deps.refreshRuntimeCapabilities().catch(() => undefined);
      const installed = await this.listInstalledPlugins();
      this.syncInstalledPluginsToSettingsConnections(installed);
      this.deps.onSkillsChanged?.();
      const updated = installed.find((p) => p.id === trimmedId);
      if (!updated) {
        throw new HttpError(502, 'PLUGIN_NOT_FOUND', `插件 "${trimmedId}" 更新后未回读到状态。`);
      }
      return updated;
    });
  }

  /**
   * Called by `TinyBunnyCoreEngine.updateSettings({ kind: 'connection', id, enabled })` so toggling a
   * plugin connection in Settings genuinely enables/disables the runtime plugin instead of mutating
   * only local settings metadata. Returns `true` if handled as a runtime plugin.
   */
  async trySyncPluginConnectionToggle(id: string, enabled: boolean): Promise<boolean> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return false;
    const rawInstalled = await host.cliService
      .listInstalledPlugins({ limit: 200 })
      .catch(() => ({ plugins: [] as InstalledPluginSummary[] }));
    const exists = (rawInstalled.plugins ?? []).some((p) => p.name === id.trim());
    if (!exists) return false;
    await this.setPluginEnabled(id, enabled);
    return true;
  }

  async uninstallPlugin(id: string): Promise<void> {
    return this.enqueuePluginMutation(async () => {
      const host = await this.requireLiveHost();
      const trimmedId = id.trim();
      const rawInstalled = await host.cliService.listInstalledPlugins({ limit: 200 });
      const target = (rawInstalled.plugins ?? []).find((p) => p.name === trimmedId);
      if (!target) {
        throw new HttpError(404, 'PLUGIN_NOT_FOUND', `未找到已安装插件 "${trimmedId}"。`);
      }

      // Gracefully stop any running MiniApp before uninstalling its plugin.
      await this.deps.stopMiniAppIfRunning(trimmedId).catch(() => undefined);

      try {
        await host.cliService.uninstallPlugin({
          pluginName: trimmedId,
          source: target.source,
        });
      } catch (error) {
        throw mapRuntimeError(error, `卸载插件 "${trimmedId}" 失败。`);
      }

      this.deps.removeAuthoritativeConnection(trimmedId);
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
    const installed = await this.listInstalledPlugins();
    if (installed.length > 0) {
      this.syncInstalledPluginsToSettingsConnections(installed);
    }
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
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return [];

    let agentName = this.deps.getBunnyAgentName();
    let workspaceDir: string | undefined;
    if (conversationId?.trim()) {
      const resolved = await this.deps.resolveVisibleConversationSession(conversationId.trim());
      if (resolved) {
        if (resolved.agentName) agentName = resolved.agentName;
        workspaceDir = resolved.workspaceDir;
      }
    }

    const [listedResp, runtimeResp] = await Promise.all([
      host.cliService
        .listSkills({
          agentName,
          limit: 500,
        })
        .catch(() => ({ skills: [] as SkillInfo[] })),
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
        description: skill.displayDescription?.trim() || skill.description?.trim() || '',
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

    for (const skill of listedResp.skills ?? []) {
      ingest(skill);
    }
    for (const skill of runtimeResp.skills ?? []) {
      const origin = mapSkillOrigin(skill);
      const name = typeof skill.name === 'string' ? skill.name.trim() : '';
      if (!name) continue;
      // Only add runtime skills not already present by (origin, name)
      const alreadyPresent = out.some(
        (existing) => existing.origin === origin && this.skillRecordsById.get(existing.id)?.name === name,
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
        throw new HttpError(404, 'SKILL_NOT_FOUND', `未找到技能 "${trimmedId}"。`);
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
        throw new HttpError(404, 'SKILL_NOT_FOUND', `未能更新技能 "${record.name}" 状态。`);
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
    const host = this.deps.getLiveRuntimeHost();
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
        const name =
          typeof rec.display_name === 'string' && rec.display_name.trim()
            ? rec.display_name.trim()
            : typeof rec.name === 'string'
              ? rec.name.trim()
              : '';
        if (!id || !name) continue;
        const description =
          typeof rec.description === 'string' ? rec.description.trim() : '';
        const sourceUrl =
          typeof rec.source_url === 'string' && rec.source_url.trim()
            ? rec.source_url.trim()
            : typeof rec.url === 'string' && rec.url.trim()
              ? rec.url.trim()
              : `local-skill-hub://${encodeURIComponent(
                  typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : name,
                )}`;

        this.skillHubCacheById.set(id, {
          id,
          name,
          description,
          sourceUrl,
          ...(typeof rec.publisher_source_type === 'number'
            ? { publisherSourceType: rec.publisher_source_type }
            : {}),
          ...(rec.creator_info !== undefined ? { creatorInfo: rec.creator_info } : {}),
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
        throw new HttpError(404, 'SKILL_HUB_ITEM_NOT_FOUND', `技能库中未找到条目 "${catalogId}"。`);
      }

      const previewId = `skprv-${randomUUID().slice(0, 16)}`;
      const stored: StoredSkillPreview = {
        previewId,
        sourceType: 'catalog',
        url: item.sourceUrl,
        name: item.name,
        description: item.description,
        sourceLabel: `技能库 · ${item.name}`,
        isFromGit: false,
        ...(item.publisherSourceType !== undefined
          ? { publisherSourceType: item.publisherSourceType }
          : {}),
        ...(item.creatorInfo !== undefined ? { creatorInfo: item.creatorInfo } : {}),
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
      const previewResp = await host.host.apiHost.skillService.previewSkill({ url });
      const firstCandidate = previewResp.candidates?.[0];
      if (!firstCandidate) {
        throw new HttpError(404, 'SKILL_PREVIEW_EMPTY', '该链接中未发现可安装的技能定义。');
      }
      const name = firstCandidate.name?.trim() || path.basename(firstCandidate.sub_path || url) || '未命名技能';
      const description = firstCandidate.description?.trim() || '';
      const previewId = `skprv-${randomUUID().slice(0, 16)}`;
      const stored: StoredSkillPreview = {
        previewId,
        sourceType: 'url',
        url,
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

      // Strictly single-use: consume before executing so concurrent or repeated calls are rejected.
      entry.consumed = true;
      this.skillPreviews.delete(trimmed);

      try {
        const res = await host.host.apiHost.skillService.installSkill({
          url: entry.url,
          displayName: entry.name,
          isFromGit: entry.isFromGit,
          ...(entry.publisherSourceType !== undefined
            ? { publisherSourceType: entry.publisherSourceType }
            : {}),
          ...(entry.creatorInfo !== undefined ? { creatorInfo: entry.creatorInfo } : {}),
        });
        const installedRec = (res.skill ?? {}) as Record<string, unknown>;
        const installedName =
          typeof installedRec.name === 'string' && installedRec.name.trim()
            ? installedRec.name.trim()
            : entry.name;

        const refreshed = await this.listSkills();
        this.deps.onSkillsChanged?.();
        const found = refreshed.find((s) => {
          const rec = this.skillRecordsById.get(s.id);
          return rec?.name === installedName || s.name === entry.name;
        });
        if (found) return found;
        return {
          id: buildSkillId('user', installedName),
          name: entry.name,
          description: entry.description,
          origin: 'user',
          enabled: true,
          editable: true,
        };
      } catch (error) {
        throw mapRuntimeError(error, '安装技能失败。');
      }
    });
  }
}
