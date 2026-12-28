import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';

import {
  type ReplyPermissionInput,
  type ReplyPermissionResult,
  PermissionReply as RuntimePermissionReply,
} from '@mavis/protocol/local';
import type {
  CoreReplyCliPermissionInput,
  CoreSetPermissionModeInput,
} from '@tiny-bunny/core-contract';
import type {
  CliPermissionDecision,
  CliPermissionMode,
  CliPermissionModeState,
  CliPermissionOptions,
  CliPermissionRule,
  CliPermissionRuleChange,
  CliPermissionRuleEffect,
  CliPermissionRuleInput,
  CliPermissionRules,
  CliPermissionRuleTarget,
  CliSandboxConfig,
  CliSandboxFilesystemMode,
  CliSandboxNetworkMode,
  CliSandboxStatus,
} from '@tiny-bunny/shared-contract';
import type {
  LocalPermissionAction,
  LocalPermissionMatcher,
  LocalPermissionRule,
  LocalPermissionRuleValue,
} from '../../../../vendor/minimax-code/packages/local-runtime-v2/src/service/permission/rules/rule-model.js';
import { LocalPermissionRuleStore } from '../../../../vendor/minimax-code/packages/local-runtime-v2/src/service/permission/rules/rules.js';
import type { TinyBunnyRuntimeHost } from '../runtime-host.js';
import type { SettingsStore } from './settings-store.js';
import { HttpError } from './validation.js';

export const CLI_PERMISSION_MODES: ReadonlySet<CliPermissionMode> = new Set([
  'default',
  'auto',
  'bypassPermissions',
  'acceptEdits',
  'off',
]);

export const CLI_PERMISSION_DECISIONS: ReadonlySet<CliPermissionDecision> =
  new Set(['allowOnce', 'allowAlways', 'deny']);

export const CLI_PERMISSION_RULE_EFFECTS: ReadonlySet<CliPermissionRuleEffect> =
  new Set(['allow', 'ask', 'deny']);

export const CLI_SANDBOX_FILESYSTEM_MODES: ReadonlySet<CliSandboxFilesystemMode> =
  new Set(['read_only', 'workspace_write', 'delete_guard', 'full_access']);

export const CLI_SANDBOX_NETWORK_MODES: ReadonlySet<CliSandboxNetworkMode> =
  new Set(['deny', 'allow_all']);

const ALL_PATH_ACTIONS: readonly LocalPermissionAction[] = [
  'read',
  'write',
  'delete',
  'execute',
  'network',
];

/** Tools that perform write/delete/execute operations and must not be allow-listed on read-only folders. */
const READ_ONLY_INCOMPATIBLE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'apply_patch',
  'delete',
  'remove',
  'rm',
  'mv',
  'move',
  'mkdir',
  'bash',
  'shell',
  'exec',
  'run_command',
  'run_code',
  'fs',
]);

function isWriteOrExecuteTool(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  if (READ_ONLY_INCOMPATIBLE_TOOLS.has(lower)) return true;
  return (
    lower.includes('write') ||
    lower.includes('edit') ||
    lower.includes('delete') ||
    lower.includes('remove') ||
    lower.includes('patch') ||
    lower.includes('bash') ||
    lower.includes('exec')
  );
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9_.:/@-]{1,128}$/u;
const SAFE_CONVERSATION_APP_RE = /^[A-Za-z0-9._-]{1,128}$/u;

export interface PendingPermissionCardInfo {
  readonly requestId: string;
  readonly state: 'pending' | 'answered' | 'expired';
  readonly agentName?: string;
  readonly allowAlwaysSupported: boolean;
}

export interface CliPermissionReplyBridge {
  replyPermission(input: ReplyPermissionInput): Promise<ReplyPermissionResult>;
}

/**
 * Optional platform sandbox enforcement adapter. Only when a real verified backend confirms
 * enforcement may `CliSecurityService` emit `state: 'enforced'`.
 */
export interface CliSandboxEnforcementAdapter {
  applyConfig(config: CliSandboxConfig): Promise<CliSandboxStatus>;
  getStatus(config: CliSandboxConfig): Promise<CliSandboxStatus>;
}

export interface CliSecurityServiceDeps {
  readonly dataDir: string;
  readonly settings: SettingsStore;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly getActiveReplyBridge: () => CliPermissionReplyBridge | undefined;
  readonly resolveAuthorizedFolderPath: (folderId: string) => string;
  readonly getPendingPermissionCard: (
    requestId: string,
  ) => PendingPermissionCardInfo | undefined;
  readonly markPermissionCardAnswered: (
    requestId: string,
    reply: 'allow-once' | 'deny',
  ) => void;
  readonly platform?: NodeJS.Platform;
  readonly sandboxAdapter?: CliSandboxEnforcementAdapter;
}

interface PersistedSecurityFile {
  version: 1;
  globalPermissionMode: CliPermissionMode;
  globalPermissionModeExplicit: boolean;
  globalPermissionModePendingSync: boolean;
  sandbox: CliSandboxConfig;
  sandboxPendingSync: boolean;
}

interface ConfirmedSandboxSnapshot {
  readonly host: TinyBunnyRuntimeHost;
  readonly configVersion: number;
  readonly generation: number;
  readonly config: CliSandboxConfig;
  readonly denyReadCount: number;
  readonly runtimeConfigKey: string;
}

interface PendingSandboxActivation {
  readonly host: TinyBunnyRuntimeHost;
  readonly configVersion: number;
  readonly config: CliSandboxConfig;
  readonly denyReadCount: number;
  readonly runtimeConfigKey: string;
  readonly expectedGeneration: number;
}

function canonicalSandboxRuntimeKey(
  candidate: Record<string, unknown>,
): string {
  const fsObj = (candidate.filesystem ?? {}) as {
    policy?: { mode?: unknown };
    denyRead?: unknown[];
    denyWrite?: unknown[];
  };
  const netObj = (candidate.network ?? {}) as {
    policy?: { mode?: unknown };
    deniedDomains?: unknown[];
  };
  return JSON.stringify({
    enabled: candidate.enabled === true,
    fsMode: typeof fsObj.policy?.mode === 'string' ? fsObj.policy.mode : '',
    denyRead: Array.isArray(fsObj.denyRead) ? fsObj.denyRead : [],
    denyWrite: Array.isArray(fsObj.denyWrite) ? fsObj.denyWrite : [],
    netMode: typeof netObj.policy?.mode === 'string' ? netObj.policy.mode : '',
    deniedDomains: Array.isArray(netObj.deniedDomains)
      ? netObj.deniedDomains
      : [],
    localAccess:
      typeof candidate.localAccess === 'string' ? candidate.localAccess : '',
  });
}

function doesBackendStatusMatchSubmittedPolicy(
  st: {
    readonly state: string;
    readonly effectiveBackend?: string;
    readonly filesystemMode?: CliSandboxFilesystemMode;
    readonly networkMode?: CliSandboxNetworkMode;
    readonly localAccess?: CliSandboxConfig['localAccess'];
    readonly deniedDomainRuleCount?: number;
    readonly denyReadRuleCount?: number;
  },
  submitted: CliSandboxConfig,
  submittedDenyReadCount: number,
): boolean {
  if (st.state !== 'ready') return false;
  if (typeof st.effectiveBackend !== 'string' || !st.effectiveBackend.trim())
    return false;
  if (
    st.filesystemMode !== undefined &&
    st.filesystemMode !== submitted.filesystem.mode
  ) {
    return false;
  }
  if (
    st.localAccess !== undefined &&
    st.localAccess !== submitted.localAccess
  ) {
    return false;
  }
  if (
    st.networkMode !== undefined &&
    st.networkMode !== submitted.network.mode
  ) {
    return false;
  }
  if (
    st.deniedDomainRuleCount !== undefined &&
    st.deniedDomainRuleCount !== submitted.network.deniedDomains.length
  ) {
    return false;
  }
  if (
    st.denyReadRuleCount !== undefined &&
    st.denyReadRuleCount !== submittedDenyReadCount
  ) {
    return false;
  }
  return true;
}

interface ResolvedRuleEntry {
  readonly view: CliPermissionRule;
  readonly rawRule?: LocalPermissionRule;
}

function defaultSandboxConfig(): CliSandboxConfig {
  return {
    enabled: false,
    filesystem: {
      mode: 'full_access',
      denyReadFolderIds: [],
      denyWriteFolderIds: [],
    },
    network: {
      mode: 'allow_all',
      deniedDomains: [],
    },
    localAccess: 'open',
  };
}

function cloneSandboxConfig(config: CliSandboxConfig): CliSandboxConfig {
  return {
    enabled: config.enabled,
    filesystem: {
      mode: config.filesystem.mode,
      denyReadFolderIds: [...config.filesystem.denyReadFolderIds],
      denyWriteFolderIds: [...config.filesystem.denyWriteFolderIds],
    },
    network: {
      mode: config.network.mode,
      deniedDomains: [...config.network.deniedDomains],
    },
    localAccess: config.localAccess,
  };
}

function writeJsonAtomic(filePath: string, data: unknown, mode?: number): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, payload, {
      encoding: 'utf8',
      ...(mode ? { mode } : {}),
    });
    let lastError: unknown;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        renameSync(tempPath, filePath);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (
          attempt < 5 &&
          (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        ) {
          const until = Date.now() + 20 * attempt;
          while (Date.now() < until) {
            // brief backoff for Windows file lock
          }
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function normalizePathForCompare(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = path.resolve(rawPath.replaceAll('\\', path.sep));
  const posix = resolved.split(path.sep).join('/').replace(/\/+$/u, '') || '/';
  return platform === 'win32' ? posix.toLowerCase() : posix;
}

function toFolderPathPattern(folderPath: string): string {
  const resolved = path.resolve(folderPath.replaceAll('\\', path.sep));
  const posix = resolved.split(path.sep).join('/').replace(/\/+$/u, '') || '/';
  return posix === '/' ? '/**' : `${posix}/**`;
}

function stripTrailingGlob(pattern: string): string {
  const normalized = pattern.replaceAll('\\', '/').replace(/\/+$/u, '');
  if (normalized.endsWith('/**/*')) return normalized.slice(0, -5) || '/';
  if (normalized.endsWith('/**')) return normalized.slice(0, -3) || '/';
  if (normalized.endsWith('/*')) return normalized.slice(0, -2) || '/';
  return normalized || '/';
}

/**
 * Extracts the static directory/path prefix occurring before the first glob metacharacter
 * (`*`, `?`, `[`) so revocation & downgrade cleanup catches nested rules like `/dir/**\/sub/*.txt`.
 */
function extractStaticGlobPrefix(pattern: string): string | undefined {
  const posix = pattern.replaceAll('\\', '/');
  const metaIdx = posix.search(/[*?[]/u);
  if (metaIdx < 0) {
    const trimmed = posix.replace(/\/+$/u, '');
    return trimmed || '/';
  }
  const beforeMeta = posix.slice(0, metaIdx);
  if (!beforeMeta) return undefined;
  const lastSlash = beforeMeta.lastIndexOf('/');
  if (lastSlash < 0) return undefined;
  if (lastSlash === 0) return '/';
  const dirPart = beforeMeta.slice(0, lastSlash);
  if (/^[A-Za-z]:$/u.test(dirPart)) {
    return `${dirPart}/`;
  }
  return dirPart;
}

function isSameOrSubpath(
  parentNormalized: string,
  candidateNormalized: string,
): boolean {
  if (candidateNormalized === parentNormalized) return true;
  if (parentNormalized === '/') return candidateNormalized.startsWith('/');
  return candidateNormalized.startsWith(`${parentNormalized}/`);
}

function isValidPermissionMode(value: unknown): value is CliPermissionMode {
  return (
    typeof value === 'string' &&
    CLI_PERMISSION_MODES.has(value as CliPermissionMode)
  );
}

export function normalizeConversationScopeId(
  conversationId?: string,
): string | undefined {
  if (conversationId === undefined) return undefined;
  const trimmed = conversationId.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'bunny') return 'bunny';
  if (trimmed.startsWith('miniapp:')) {
    const appId = trimmed.slice('miniapp:'.length);
    if (
      !appId ||
      FORBIDDEN_KEYS.has(appId) ||
      !SAFE_CONVERSATION_APP_RE.test(appId)
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid conversationId "${conversationId}".`,
      );
    }
    return `miniapp:${appId}`;
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    `Invalid conversationId "${conversationId}".`,
  );
}

function assertValidToolName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_TOOL_NAME_RE.test(trimmed) || trimmed.includes('..')) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Invalid permission rule toolName "${raw}".`,
    );
  }
  return trimmed;
}

function isValidDomainPattern(host: string): boolean {
  if (
    host.includes('://') ||
    host.includes('/') ||
    host.includes(':') ||
    /\s/u.test(host)
  ) {
    return false;
  }
  if (host === 'localhost') return true;
  if (host.startsWith('*.')) {
    const domain = host.slice(2);
    const parts = domain.split('.');
    return (
      parts.length >= 2 &&
      parts.every((part) => part.length > 0 && !part.includes('*'))
    );
  }
  if (host.includes('*')) return false;
  return host.includes('.') && !host.startsWith('.') && !host.endsWith('.');
}

function assertPort(port: string | undefined, pattern: string): void {
  if (port === undefined) return;
  const value = Number(port);
  if (
    !/^[1-9][0-9]{0,4}$/u.test(port) ||
    !Number.isInteger(value) ||
    value > 65_535
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Invalid sandbox.network.deniedDomains entry "${pattern}".`,
    );
  }
}

export function assertValidSandboxDeniedDomain(pattern: string): string {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 255) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Invalid sandbox.network.deniedDomains entry "${pattern}".`,
    );
  }
  const reject = () => {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Invalid sandbox.network.deniedDomains entry "${pattern}".`,
    );
  };
  const bracketedIpv6 = /^\[([^\]]+)\](?::(.+))?$/u.exec(trimmed);
  if (bracketedIpv6) {
    if (isIP(bracketedIpv6[1] ?? '') !== 6) reject();
    assertPort(bracketedIpv6[2], trimmed);
    return trimmed;
  }
  if ((trimmed.match(/:/gu) ?? []).length > 1) {
    reject();
  }
  const portSeparator = trimmed.lastIndexOf(':');
  const host = portSeparator > -1 ? trimmed.slice(0, portSeparator) : trimmed;
  const port =
    portSeparator > -1 ? trimmed.slice(portSeparator + 1) : undefined;
  assertPort(port, trimmed);
  if (host === '*') return trimmed;
  if (!isValidDomainPattern(host)) reject();
  return trimmed;
}

function canonicalMatcherFingerprint(
  value: LocalPermissionRuleValue,
  platform: NodeJS.Platform = process.platform,
): string {
  const matcher = value.matcher;
  if (!matcher || matcher.kind === 'tool') {
    return `${value.toolName}|tool`;
  }
  if (matcher.kind === 'command') {
    return `${value.toolName}|command|${matcher.pattern}`;
  }
  const actions = matcher.actions?.length
    ? [...matcher.actions].sort().join(',')
    : 'all';
  return `${value.toolName}|path|${normalizePathForCompare(stripTrailingGlob(matcher.pattern), platform)}|${actions}`;
}

function computeRuleId(
  source: CliPermissionRule['source'],
  effect: CliPermissionRuleEffect,
  key: string,
): string {
  const digest = createHash('sha256')
    .update(`${source}|${effect}|${key}`)
    .digest('hex')
    .slice(0, 16);
  return `rule-${digest}`;
}

function computeRulesRevision(rules: readonly CliPermissionRule[]): string {
  const canonical = rules.map((r) => ({
    id: r.id,
    source: r.source,
    editable: r.editable,
    effect: r.effect,
    target: r.target,
  }));
  const digest = createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex')
    .slice(0, 16);
  return `rev-${digest}`;
}

function unsupportedSandboxReason(platform: NodeJS.Platform): string {
  return `当前系统（${platform}）暂不支持操作系统级沙箱强制隔离，已保存的配置不会强制生效；权限模式与沙箱相互独立，关闭权限模式（off）不等于禁用工具。`;
}

function mapRuntimeError(error: unknown, fallbackMessage: string): HttpError {
  if (error instanceof HttpError) return error;
  const status =
    typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : 500;
  const message =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : fallbackMessage;
  if (status === 400) return new HttpError(400, 'VALIDATION_ERROR', message);
  if (status === 403) return new HttpError(403, 'FORBIDDEN', message);
  if (status === 404) return new HttpError(404, 'NOT_FOUND', message);
  if (status === 409) return new HttpError(409, 'CONFLICT', message);
  if (status === 503) return new HttpError(503, 'RUNTIME_UNAVAILABLE', message);
  return new HttpError(502, 'RUNTIME_ERROR', message);
}

export class CliSecurityService {
  private readonly deps: CliSecurityServiceDeps;
  private readonly securityFilePath: string;
  private readonly managedRulesPath: string;
  private readonly fallbackRuleStore: LocalPermissionRuleStore;
  private persisted: PersistedSecurityFile;
  private modeMutationChain: Promise<void> = Promise.resolve();
  private ruleMutationChain: Promise<void> = Promise.resolve();
  private sandboxMutationChain: Promise<void> = Promise.resolve();
  private sandboxUpdating = false;
  private sandboxConfigVersion = 0;
  private confirmedAppliedSandbox: ConfirmedSandboxSnapshot | undefined;
  private pendingActivationSandbox: PendingSandboxActivation | undefined;
  private readonly inFlightPermissionReplies = new Map<string, Promise<void>>();

  constructor(deps: CliSecurityServiceDeps) {
    this.deps = deps;
    this.securityFilePath = path.join(deps.dataDir, 'private-security.json');
    this.managedRulesPath = path.join(
      deps.dataDir,
      'managed-permission-rules.json',
    );
    this.fallbackRuleStore = new LocalPermissionRuleStore(() => deps.dataDir);
    this.persisted = this.loadPersistedSecurity();
  }

  private loadPersistedSecurity(): PersistedSecurityFile {
    const fallback: PersistedSecurityFile = {
      version: 1,
      globalPermissionMode: 'default',
      globalPermissionModeExplicit: false,
      globalPermissionModePendingSync: false,
      sandbox: defaultSandboxConfig(),
      sandboxPendingSync: false,
    };
    if (!existsSync(this.securityFilePath)) {
      return fallback;
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.securityFilePath, 'utf8'),
      ) as Partial<PersistedSecurityFile>;
      const globalPermissionMode = isValidPermissionMode(
        parsed.globalPermissionMode,
      )
        ? parsed.globalPermissionMode
        : 'default';
      const globalPermissionModeExplicit =
        parsed.globalPermissionModeExplicit === true;
      const globalPermissionModePendingSync =
        parsed.globalPermissionModePendingSync === true;
      const sandbox = this.sanitizeLoadedSandbox(parsed.sandbox);
      const sandboxPendingSync = parsed.sandboxPendingSync === true;
      return {
        version: 1,
        globalPermissionMode,
        globalPermissionModeExplicit,
        globalPermissionModePendingSync,
        sandbox,
        sandboxPendingSync,
      };
    } catch {
      return fallback;
    }
  }

  private sanitizeLoadedSandbox(raw: unknown): CliSandboxConfig {
    const def = defaultSandboxConfig();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return def;
    const obj = raw as Record<string, unknown>;
    const enabled =
      typeof obj.enabled === 'boolean' ? obj.enabled : def.enabled;
    const fsObj =
      obj.filesystem &&
      typeof obj.filesystem === 'object' &&
      !Array.isArray(obj.filesystem)
        ? (obj.filesystem as Record<string, unknown>)
        : {};
    const fsMode =
      typeof fsObj.mode === 'string' &&
      CLI_SANDBOX_FILESYSTEM_MODES.has(fsObj.mode as CliSandboxFilesystemMode)
        ? (fsObj.mode as CliSandboxFilesystemMode)
        : def.filesystem.mode;
    const denyReadFolderIds = Array.isArray(fsObj.denyReadFolderIds)
      ? [
          ...new Set(
            fsObj.denyReadFolderIds.filter(
              (x): x is string => typeof x === 'string' && x.trim().length > 0,
            ),
          ),
        ]
      : [];
    const denyWriteFolderIds = Array.isArray(fsObj.denyWriteFolderIds)
      ? [
          ...new Set(
            fsObj.denyWriteFolderIds.filter(
              (x): x is string => typeof x === 'string' && x.trim().length > 0,
            ),
          ),
        ]
      : [];
    const netObj =
      obj.network &&
      typeof obj.network === 'object' &&
      !Array.isArray(obj.network)
        ? (obj.network as Record<string, unknown>)
        : {};
    const netMode =
      typeof netObj.mode === 'string' &&
      CLI_SANDBOX_NETWORK_MODES.has(netObj.mode as CliSandboxNetworkMode)
        ? (netObj.mode as CliSandboxNetworkMode)
        : def.network.mode;
    const deniedDomains: string[] = [];
    if (Array.isArray(netObj.deniedDomains)) {
      for (const item of netObj.deniedDomains) {
        if (typeof item !== 'string') continue;
        try {
          const valid = assertValidSandboxDeniedDomain(item);
          if (!deniedDomains.includes(valid)) deniedDomains.push(valid);
        } catch {
          // Drop malformed persisted domain rather than failing boot.
        }
      }
    }
    const localAccess =
      obj.localAccess === 'restricted' || obj.localAccess === 'open'
        ? obj.localAccess
        : def.localAccess;
    return {
      enabled,
      filesystem: {
        mode: fsMode,
        denyReadFolderIds,
        denyWriteFolderIds,
      },
      network: {
        mode: netMode,
        deniedDomains,
      },
      localAccess,
    };
  }

  private commitPersistedSecurity(next: PersistedSecurityFile): void {
    writeJsonAtomic(this.securityFilePath, next, 0o600);
    this.persisted = next;
  }

  private async runSerialized<T>(
    chainGetter: () => Promise<void>,
    chainSetter: (next: Promise<void>) => void,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = chainGetter();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    chainSetter(
      previous.then(
        () => gate,
        () => gate,
      ),
    );
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  readExplicitConfigYamlPermissionMode(): CliPermissionMode | undefined {
    const configPath = path.join(this.deps.dataDir, 'config.yaml');
    if (!existsSync(configPath)) return undefined;
    try {
      const raw = readFileSync(configPath, 'utf8');
      const match =
        /^['"]?permissionMode['"]?[ \t]*:[ \t]*['"]?(default|auto|bypassPermissions|acceptEdits|off)['"]?(?:[ \t]*(?:#.*)?)$/mu.exec(
          raw,
        );
      if (match?.[1] && isValidPermissionMode(match[1])) {
        return match[1];
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  private async readGlobalPermissionMode(): Promise<CliPermissionMode> {
    const host = this.deps.getLiveRuntimeHost();
    if (host) {
      try {
        const raw = await host.cliService.getPermissionMode();
        if (isValidPermissionMode(raw)) {
          return raw;
        }
      } catch {
        // Fall through to persisted fallback.
      }
    }
    if (this.persisted.globalPermissionModePendingSync) {
      return this.persisted.globalPermissionMode;
    }
    const yamlMode = this.readExplicitConfigYamlPermissionMode();
    if (yamlMode) return yamlMode;
    return this.persisted.globalPermissionMode;
  }

  /**
   * Called by `CoreEngine.ensureLiveRuntime()` after the live host boots so a global permission
   * mode persisted while offline takes effect in the runtime (even if `config.yaml` held an older value).
   */
  async syncPersistedModeToLiveHost(host: TinyBunnyRuntimeHost): Promise<void> {
    if (!this.persisted.globalPermissionModePendingSync) return;
    try {
      const applied = await host.cliService.setPermissionMode({
        mode: this.persisted.globalPermissionMode,
      });
      const effective = isValidPermissionMode(applied)
        ? applied
        : this.persisted.globalPermissionMode;
      this.commitPersistedSecurity({
        ...this.persisted,
        globalPermissionMode: effective,
        globalPermissionModeExplicit: true,
        globalPermissionModePendingSync: false,
      });
    } catch {
      // Leave pendingSync=true so the next live boot retries cleanly.
    }
  }

  async getPermissionMode(
    conversationId?: string,
  ): Promise<CliPermissionModeState> {
    // Validate optional conversationId syntax even though runtime permission mode is process-wide.
    normalizeConversationScopeId(conversationId);
    const globalMode = await this.readGlobalPermissionMode();
    return {
      configured: globalMode,
      effective: globalMode,
    };
  }

  async setPermissionMode(
    input: CoreSetPermissionModeInput,
  ): Promise<CliPermissionModeState> {
    if (!isValidPermissionMode(input.mode)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'mode must be one of: default, auto, bypassPermissions, acceptEdits, off.',
      );
    }
    const scope = normalizeConversationScopeId(input.conversationId);
    if (scope) {
      throw new HttpError(
        400,
        'CONVERSATION_PERMISSION_MODE_UNSUPPORTED',
        '当前运行时权限模式为全局生效，暂不支持单独覆盖某个会话的权限模式。',
      );
    }
    return this.runSerialized(
      () => this.modeMutationChain,
      (next) => {
        this.modeMutationChain = next;
      },
      async () => {
        const host = this.deps.getLiveRuntimeHost();
        let effective: CliPermissionMode = input.mode;
        let pendingSync = true;
        if (host) {
          try {
            await host.cliService.setPermissionMode({ mode: input.mode });
            const readback = await host.cliService.getPermissionMode();
            if (isValidPermissionMode(readback)) {
              effective = readback;
            }
            pendingSync = false;
          } catch (error) {
            throw mapRuntimeError(
              error,
              'Failed to update runtime permission mode.',
            );
          }
        }
        const next: PersistedSecurityFile = {
          ...this.persisted,
          globalPermissionMode: effective,
          globalPermissionModeExplicit: true,
          globalPermissionModePendingSync: pendingSync,
        };
        this.commitPersistedSecurity(next);
        return {
          configured: effective,
          effective,
        };
      },
    );
  }

  async getPermissionOptions(requestId: string): Promise<CliPermissionOptions> {
    const trimmed = requestId.trim();
    if (!trimmed) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'requestId must not be empty.',
      );
    }
    const host = this.deps.getLiveRuntimeHost();
    if (host) {
      try {
        const pending = await host.cliService.listPendingPermissions({});
        const match = (pending.requests ?? []).find(
          (req) => req.requestId === trimmed,
        );
        if (match) {
          return {
            requestId: trimmed,
            allowAlwaysSupported: match.allowAlwaysSupported === true,
          };
        }
      } catch {
        // Fall through to local pending card state.
      }
    }
    const card = this.deps.getPendingPermissionCard(trimmed);
    if (!card) {
      throw new HttpError(
        404,
        'NOT_FOUND',
        `Permission request "${trimmed}" was not found.`,
      );
    }
    return {
      requestId: trimmed,
      allowAlwaysSupported:
        card.state === 'pending' && card.allowAlwaysSupported === true,
    };
  }

  async replyPermission(
    requestId: string,
    input: CoreReplyCliPermissionInput,
  ): Promise<void> {
    const trimmed = requestId.trim();
    if (!trimmed) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'requestId must not be empty.',
      );
    }
    if (!CLI_PERMISSION_DECISIONS.has(input.decision)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'decision must be one of: allowOnce, allowAlways, deny.',
      );
    }

    const existingFlight = this.inFlightPermissionReplies.get(trimmed);
    if (existingFlight) {
      throw new HttpError(
        409,
        'CONFLICT',
        `Permission request "${trimmed}" is already being processed.`,
      );
    }

    const run = (async () => {
      const host = this.deps.getLiveRuntimeHost();
      let livePending:
        | { readonly agentName: string; readonly allowAlwaysSupported: boolean }
        | undefined;
      if (host) {
        try {
          const pending = await host.cliService.listPendingPermissions({});
          const match = (pending.requests ?? []).find(
            (req) => req.requestId === trimmed,
          );
          if (match) {
            livePending = {
              agentName: match.agentName ?? 'bunny',
              allowAlwaysSupported: match.allowAlwaysSupported === true,
            };
          }
        } catch {
          // Fall back to tracked card state below.
        }
      }

      const card = this.deps.getPendingPermissionCard(trimmed);
      if (!livePending && !card) {
        throw new HttpError(
          404,
          'NOT_FOUND',
          `Permission request "${trimmed}" was not found.`,
        );
      }
      if (!livePending && card && card.state !== 'pending') {
        throw new HttpError(
          409,
          'CONFLICT',
          `Permission request "${trimmed}" is already ${card.state}.`,
        );
      }

      const allowAlwaysSupported = livePending
        ? livePending.allowAlwaysSupported
        : Boolean(card?.allowAlwaysSupported);
      if (input.decision === 'allowAlways' && !allowAlwaysSupported) {
        throw new HttpError(
          400,
          'ALLOW_ALWAYS_NOT_SUPPORTED',
          `Permission request "${trimmed}" does not support allowAlways; choose allowOnce or deny.`,
        );
      }

      const bridge = this.deps.getActiveReplyBridge();
      const targetAgentName = livePending?.agentName ?? card?.agentName;
      if (livePending || targetAgentName) {
        if (!bridge) {
          throw new HttpError(
            503,
            'RUNTIME_UNAVAILABLE',
            `Runtime is unavailable to deliver permission reply for "${trimmed}".`,
          );
        }
        const runtimeReply =
          input.decision === 'allowAlways'
            ? RuntimePermissionReply.AllowAlways
            : input.decision === 'allowOnce'
              ? RuntimePermissionReply.AllowOnce
              : RuntimePermissionReply.Deny;
        let result: ReplyPermissionResult;
        try {
          result = await bridge.replyPermission({
            name: targetAgentName ?? 'bunny',
            requestId: trimmed,
            reply: runtimeReply,
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          throw new HttpError(
            502,
            'RUNTIME_REPLY_FAILED',
            `Failed to deliver permission reply to runtime: ${message}`,
          );
        }
        if (result.success !== true) {
          throw new HttpError(
            409,
            'PERMISSION_NOT_PENDING',
            `Runtime did not confirm pending permission request "${trimmed}".`,
          );
        }
      }

      this.deps.markPermissionCardAnswered(
        trimmed,
        input.decision === 'deny' ? 'deny' : 'allow-once',
      );
    })().finally(() => {
      if (this.inFlightPermissionReplies.get(trimmed) === run) {
        this.inFlightPermissionReplies.delete(trimmed);
      }
    });

    this.inFlightPermissionReplies.set(trimmed, run);
    await run;
  }

  private getRuleStore(): Pick<
    LocalPermissionRuleStore,
    'listRules' | 'applyUpdate'
  > {
    const host = this.deps.getLiveRuntimeHost();
    if (host) {
      try {
        return host.host.apiHost.permissionRouteContext().permissionRules;
      } catch {
        // Fall through to standalone rule store bound to the same dataDir.
      }
    }
    return this.fallbackRuleStore;
  }

  private effectivePlatform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private buildAuthorizedFolderIndex(): Map<string, string> {
    const platform = this.effectivePlatform();
    const byNormalizedPath = new Map<string, string>();
    const folders = this.deps.settings.getSettings().files.folders;
    for (const grant of folders) {
      const hostPath = this.deps.settings.getFolderPath(grant.folder.id);
      if (!hostPath) continue;
      byNormalizedPath.set(
        normalizePathForCompare(hostPath, platform),
        grant.folder.id,
      );
    }
    return byNormalizedPath;
  }

  private getFolderGrantAccess(
    folderId: string,
  ): 'read' | 'read-write' | undefined {
    return this.deps.settings
      .getSettings()
      .files.folders.find((grant) => grant.folder.id === folderId)?.access;
  }

  private readManagedRules(
    folderIndex: ReadonlyMap<string, string>,
  ): CliPermissionRule[] {
    if (!existsSync(this.managedRulesPath)) return [];
    try {
      const parsed = JSON.parse(
        readFileSync(this.managedRulesPath, 'utf8'),
      ) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { rules?: unknown }).rules)
          ? (parsed as { rules: unknown[] }).rules
          : [];
      const result: CliPermissionRule[] = [];
      const seenIds = new Set<string>();
      for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const effect = rec.effect;
        if (
          typeof effect !== 'string' ||
          !CLI_PERMISSION_RULE_EFFECTS.has(effect as CliPermissionRuleEffect)
        ) {
          continue;
        }
        const rawTarget = rec.target;
        if (
          !rawTarget ||
          typeof rawTarget !== 'object' ||
          Array.isArray(rawTarget)
        )
          continue;
        const targetObj = rawTarget as Record<string, unknown>;
        const rawToolName =
          typeof targetObj.toolName === 'string'
            ? targetObj.toolName.trim()
            : '';
        if (!rawToolName || !SAFE_TOOL_NAME_RE.test(rawToolName)) continue;
        let target: CliPermissionRuleTarget;
        let key: string;
        if (
          targetObj.kind === 'folder' &&
          typeof targetObj.folderId === 'string'
        ) {
          const folderId = targetObj.folderId.trim();
          const hasGrant = [...folderIndex.values()].includes(folderId);
          if (!folderId || !hasGrant) continue;
          target = { kind: 'folder', toolName: rawToolName, folderId };
          key = `managed-folder|${rawToolName}|${folderId}`;
        } else if (targetObj.kind === 'tool') {
          target = { kind: 'tool', toolName: rawToolName };
          key = `managed-tool|${rawToolName}`;
        } else {
          continue;
        }
        const id = computeRuleId(
          'managed',
          effect as CliPermissionRuleEffect,
          key,
        );
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        result.push({
          id,
          source: 'managed',
          editable: false,
          effect: effect as CliPermissionRuleEffect,
          target,
        });
      }
      return result;
    } catch {
      return [];
    }
  }

  private async loadResolvedRules(): Promise<readonly ResolvedRuleEntry[]> {
    const store = this.getRuleStore();
    const platform = this.effectivePlatform();
    const folderIndex = this.buildAuthorizedFolderIndex();
    const rawRules = await store.listRules({ source: 'global' });
    const entries: ResolvedRuleEntry[] = [];
    const seenIds = new Set<string>();

    for (const raw of rawRules) {
      const matcher = raw.ruleValue.matcher;
      const toolName = raw.ruleValue.toolName;
      const effect = raw.ruleBehavior;
      const fingerprint = canonicalMatcherFingerprint(raw.ruleValue, platform);

      let source: CliPermissionRule['source'] = 'user';
      let target: CliPermissionRuleTarget = { kind: 'tool', toolName };
      let editable = true;

      if (matcher?.kind === 'path') {
        const basePath = normalizePathForCompare(
          stripTrailingGlob(matcher.pattern),
          platform,
        );
        const matchedFolderId = folderIndex.get(basePath);
        if (matchedFolderId) {
          source = 'workspace';
          target = { kind: 'folder', toolName, folderId: matchedFolderId };
        } else {
          // Never leak raw host filesystem paths to Shell UI for non-authorized/external rules,
          // and mark them read-only so users cannot accidentally edit/delete hidden external path rules.
          source = 'user';
          target = { kind: 'tool', toolName };
          editable = false;
        }
      }

      const id = computeRuleId(source, effect, fingerprint);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      entries.push({
        view: {
          id,
          source,
          editable,
          effect,
          target,
        },
        rawRule: raw,
      });
    }

    for (const managed of this.readManagedRules(folderIndex)) {
      if (seenIds.has(managed.id)) continue;
      seenIds.add(managed.id);
      entries.push({ view: managed });
    }

    return entries;
  }

  private buildRuntimeRuleValue(input: CliPermissionRuleInput): {
    readonly source: 'user' | 'workspace';
    readonly ruleValue: LocalPermissionRuleValue;
    readonly wirePayload: Record<string, unknown>;
  } {
    if (!CLI_PERMISSION_RULE_EFFECTS.has(input.effect)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'rule.effect must be one of: allow, ask, deny.',
      );
    }
    const toolName = assertValidToolName(input.target.toolName);
    if (input.target.kind === 'tool') {
      const matcher: LocalPermissionMatcher = { kind: 'tool' };
      return {
        source: 'user',
        ruleValue: { toolName, matcher },
        wirePayload: { tool_name: toolName, matcher },
      };
    }

    const folderId = input.target.folderId.trim();
    if (!folderId) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'rule.target.folderId must not be empty.',
      );
    }
    const authorizedPath = this.deps.resolveAuthorizedFolderPath(folderId);
    const access = this.getFolderGrantAccess(folderId) ?? 'read';
    let actions: readonly LocalPermissionAction[] = [...ALL_PATH_ACTIONS];
    if (access === 'read' && input.effect === 'allow') {
      if (isWriteOrExecuteTool(toolName)) {
        throw new HttpError(
          403,
          'FOLDER_READ_ONLY',
          `Folder "${folderId}" only has read-only access and cannot allow write/delete/execute tool "${toolName}".`,
        );
      }
      actions = ['read'];
    }
    const pattern = toFolderPathPattern(authorizedPath);
    const matcher: LocalPermissionMatcher = {
      kind: 'path',
      pattern,
      actions: [...actions],
    };
    return {
      source: 'workspace',
      ruleValue: { toolName, ruleContent: pattern, matcher },
      wirePayload: { tool_name: toolName, matcher },
    };
  }

  private toWireRulePayload(
    ruleValue: LocalPermissionRuleValue,
  ): Record<string, unknown> {
    if (ruleValue.matcher) {
      if (ruleValue.matcher.kind === 'path') {
        return {
          tool_name: ruleValue.toolName,
          matcher: {
            kind: 'path',
            pattern: ruleValue.matcher.pattern,
            actions: ruleValue.matcher.actions?.length
              ? [...ruleValue.matcher.actions]
              : [...ALL_PATH_ACTIONS],
          },
        };
      }
      return {
        tool_name: ruleValue.toolName,
        matcher: ruleValue.matcher,
      };
    }
    return {
      tool_name: ruleValue.toolName,
      ...(ruleValue.ruleContent
        ? { rule_content: ruleValue.ruleContent }
        : { matcher: { kind: 'tool' } }),
    };
  }

  async listRules(): Promise<CliPermissionRules> {
    try {
      const entries = await this.loadResolvedRules();
      const rules = entries.map((entry) => entry.view);
      return {
        revision: computeRulesRevision(rules),
        rules,
      };
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to read permission rules.');
    }
  }

  async changeRule(
    input: CliPermissionRuleChange,
  ): Promise<CliPermissionRules> {
    const expectedRevision = input.expectedRevision.trim();
    if (!expectedRevision) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'expectedRevision must not be empty.',
      );
    }
    return this.runSerialized(
      () => this.ruleMutationChain,
      (next) => {
        this.ruleMutationChain = next;
      },
      async () => {
        const entries = await this.loadResolvedRules();
        const currentViews = entries.map((entry) => entry.view);
        const currentRevision = computeRulesRevision(currentViews);
        if (expectedRevision !== currentRevision) {
          throw new HttpError(
            409,
            'REVISION_CONFLICT',
            `Permission rules revision mismatch: expected "${expectedRevision}", current is "${currentRevision}".`,
          );
        }

        const store = this.getRuleStore();
        const platform = this.effectivePlatform();
        if (input.kind === 'create') {
          const built = this.buildRuntimeRuleValue(input.rule);
          const candidateId = computeRuleId(
            built.source,
            input.rule.effect,
            canonicalMatcherFingerprint(built.ruleValue, platform),
          );
          if (entries.some((entry) => entry.view.id === candidateId)) {
            throw new HttpError(
              409,
              'DUPLICATE_RULE',
              'An identical permission rule already exists.',
            );
          }
          try {
            await store.applyUpdate({
              type: 'addRules',
              source: 'global',
              destination: 'global',
              behavior: input.rule.effect,
              rules: [built.wirePayload],
            });
          } catch (error) {
            throw mapRuntimeError(error, 'Failed to create permission rule.');
          }
        } else if (input.kind === 'delete') {
          const targetId = input.id.trim();
          const existing = entries.find((entry) => entry.view.id === targetId);
          if (!existing) {
            throw new HttpError(
              404,
              'NOT_FOUND',
              `Permission rule "${targetId}" was not found.`,
            );
          }
          if (!existing.view.editable || !existing.rawRule) {
            throw new HttpError(
              403,
              'RULE_NOT_EDITABLE',
              `Permission rule "${targetId}" is managed and cannot be deleted.`,
            );
          }
          try {
            await store.applyUpdate({
              type: 'removeRules',
              source: 'global',
              destination: 'global',
              behavior: existing.rawRule.ruleBehavior,
              rules: [this.toWireRulePayload(existing.rawRule.ruleValue)],
            });
          } catch (error) {
            throw mapRuntimeError(error, 'Failed to delete permission rule.');
          }
        } else {
          const targetId = input.id.trim();
          const existing = entries.find((entry) => entry.view.id === targetId);
          if (!existing) {
            throw new HttpError(
              404,
              'NOT_FOUND',
              `Permission rule "${targetId}" was not found.`,
            );
          }
          if (!existing.view.editable || !existing.rawRule) {
            throw new HttpError(
              403,
              'RULE_NOT_EDITABLE',
              `Permission rule "${targetId}" is managed and cannot be modified.`,
            );
          }
          const built = this.buildRuntimeRuleValue(input.rule);
          const nextId = computeRuleId(
            built.source,
            input.rule.effect,
            canonicalMatcherFingerprint(built.ruleValue, platform),
          );
          if (
            nextId !== targetId &&
            entries.some((entry) => entry.view.id === nextId)
          ) {
            throw new HttpError(
              409,
              'DUPLICATE_RULE',
              'An identical permission rule already exists.',
            );
          }
          if (nextId !== targetId) {
            const oldBehavior = existing.rawRule.ruleBehavior;
            const oldPayload = this.toWireRulePayload(
              existing.rawRule.ruleValue,
            );
            try {
              await store.applyUpdate({
                type: 'addRules',
                source: 'global',
                destination: 'global',
                behavior: input.rule.effect,
                rules: [built.wirePayload],
              });
            } catch (error) {
              throw mapRuntimeError(
                error,
                'Failed to save updated permission rule.',
              );
            }
            try {
              await store.applyUpdate({
                type: 'removeRules',
                source: 'global',
                destination: 'global',
                behavior: oldBehavior,
                rules: [oldPayload],
              });
            } catch (error) {
              // Best-effort rollback of the newly added replacement rule.
              await store
                .applyUpdate({
                  type: 'removeRules',
                  source: 'global',
                  destination: 'global',
                  behavior: input.rule.effect,
                  rules: [built.wirePayload],
                })
                .catch(() => undefined);
              throw mapRuntimeError(
                error,
                'Failed to remove superseded permission rule.',
              );
            }
          }
        }

        const updatedEntries = await this.loadResolvedRules();
        const updatedViews = updatedEntries.map((entry) => entry.view);
        return {
          revision: computeRulesRevision(updatedViews),
          rules: updatedViews,
        };
      },
    );
  }

  /**
   * Synchronizes permission rules when an existing folder grant is downgraded from `read-write`
   * to `read`: removes write/delete/execute allow rules targeting the folder or its subpaths and
   * tightens any remaining read-compatible allow rules to `actions: ['read']`.
   */
  async onFolderAccessDowngradedToRead(
    folderId: string,
    resolvedFolderPath?: string,
  ): Promise<void> {
    if (!folderId.trim() || !resolvedFolderPath) return;
    await this.runSerialized(
      () => this.ruleMutationChain,
      (next) => {
        this.ruleMutationChain = next;
      },
      async () => {
        const platform = this.effectivePlatform();
        const normalizedFolder = normalizePathForCompare(
          resolvedFolderPath,
          platform,
        );
        const store = this.getRuleStore();
        const rawRules = await store.listRules({ source: 'global' });
        const toRemove: Record<string, unknown>[] = [];
        const toTighten: Record<string, unknown>[] = [];
        for (const raw of rawRules) {
          if (raw.ruleBehavior !== 'allow') continue;
          const matcher = raw.ruleValue.matcher;
          if (matcher?.kind !== 'path') continue;
          const staticPrefix = extractStaticGlobPrefix(matcher.pattern);
          if (!staticPrefix) continue;
          const normalizedPrefix = normalizePathForCompare(
            staticPrefix,
            platform,
          );
          if (!isSameOrSubpath(normalizedFolder, normalizedPrefix)) continue;
          const hasNonReadAction =
            !matcher.actions ||
            matcher.actions.length === 0 ||
            matcher.actions.some((a) => a !== 'read');
          if (isWriteOrExecuteTool(raw.ruleValue.toolName)) {
            toRemove.push(this.toWireRulePayload(raw.ruleValue));
          } else if (hasNonReadAction) {
            toRemove.push(this.toWireRulePayload(raw.ruleValue));
            toTighten.push({
              tool_name: raw.ruleValue.toolName,
              matcher: {
                kind: 'path',
                pattern: matcher.pattern,
                actions: ['read'],
              },
            });
          }
        }
        try {
          if (toTighten.length > 0) {
            await store.applyUpdate({
              type: 'addRules',
              source: 'global',
              destination: 'global',
              behavior: 'allow',
              rules: toTighten,
            });
          }
          if (toRemove.length > 0) {
            await store.applyUpdate({
              type: 'removeRules',
              source: 'global',
              destination: 'global',
              behavior: 'allow',
              rules: toRemove,
            });
          }
        } catch (error) {
          throw mapRuntimeError(
            error,
            'Failed to tighten folder permission rules after read-only downgrade.',
          );
        }
      },
    );
  }

  /**
   * Synchronizes permission rules and sandbox folder references when a folder grant is revoked
   * so revoked folders cannot retain stale workspace rules (including nested glob patterns) or deny lists.
   */
  async onFolderRevoked(
    folderId: string,
    resolvedFolderPath?: string,
  ): Promise<void> {
    const trimmedId = folderId.trim();
    if (!trimmedId) return;

    await this.runSerialized(
      () => this.ruleMutationChain,
      (next) => {
        this.ruleMutationChain = next;
      },
      async () => {
        if (!resolvedFolderPath) return;
        const platform = this.effectivePlatform();
        const normalizedTarget = normalizePathForCompare(
          resolvedFolderPath,
          platform,
        );
        const store = this.getRuleStore();
        try {
          const rawRules = await store.listRules({ source: 'global' });
          const toRemoveByBehavior = new Map<
            CliPermissionRuleEffect,
            Record<string, unknown>[]
          >();
          for (const raw of rawRules) {
            const matcher = raw.ruleValue.matcher;
            if (matcher?.kind !== 'path') continue;
            const staticPrefix = extractStaticGlobPrefix(matcher.pattern);
            if (!staticPrefix) continue;
            const normalizedPrefix = normalizePathForCompare(
              staticPrefix,
              platform,
            );
            if (!isSameOrSubpath(normalizedTarget, normalizedPrefix)) continue;
            const list = toRemoveByBehavior.get(raw.ruleBehavior) ?? [];
            list.push(this.toWireRulePayload(raw.ruleValue));
            toRemoveByBehavior.set(raw.ruleBehavior, list);
          }
          for (const [behavior, rules] of toRemoveByBehavior.entries()) {
            if (rules.length === 0) continue;
            await store.applyUpdate({
              type: 'removeRules',
              source: 'global',
              destination: 'global',
              behavior,
              rules,
            });
          }
        } catch (error) {
          throw mapRuntimeError(
            error,
            'Failed to remove permission rules for revoked folder.',
          );
        }
      },
    );

    await this.runSerialized(
      () => this.sandboxMutationChain,
      (next) => {
        this.sandboxMutationChain = next;
      },
      async () => {
        const cur = this.persisted.sandbox;
        const nextDenyRead = cur.filesystem.denyReadFolderIds.filter(
          (id) => id !== trimmedId,
        );
        const nextDenyWrite = cur.filesystem.denyWriteFolderIds.filter(
          (id) => id !== trimmedId,
        );
        if (
          nextDenyRead.length === cur.filesystem.denyReadFolderIds.length &&
          nextDenyWrite.length === cur.filesystem.denyWriteFolderIds.length
        ) {
          return;
        }
        const nextSandbox: CliSandboxConfig = {
          ...cur,
          filesystem: {
            ...cur.filesystem,
            denyReadFolderIds: nextDenyRead,
            denyWriteFolderIds: nextDenyWrite,
          },
        };
        this.commitSandboxPersistedState(nextSandbox, true);
        this.sandboxUpdating = true;
        try {
          await this.evaluateSandboxStatus(nextSandbox, true);
        } catch {
          // Retain `sandboxPendingSync: true` so the next runtime sync retries automatically.
        } finally {
          this.sandboxUpdating = false;
        }
      },
    );
  }

  private validateSandboxConfig(raw: CliSandboxConfig): CliSandboxConfig {
    if (typeof raw.enabled !== 'boolean') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'sandbox.enabled must be a boolean.',
      );
    }
    if (!CLI_SANDBOX_FILESYSTEM_MODES.has(raw.filesystem.mode)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'sandbox.filesystem.mode must be one of: read_only, workspace_write, delete_guard, full_access.',
      );
    }
    if (!CLI_SANDBOX_NETWORK_MODES.has(raw.network.mode)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'sandbox.network.mode must be "deny" or "allow_all".',
      );
    }
    if (raw.localAccess !== 'open' && raw.localAccess !== 'restricted') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'sandbox.localAccess must be "open" or "restricted".',
      );
    }

    const denyReadFolderIds: string[] = [];
    for (const folderId of raw.filesystem.denyReadFolderIds) {
      const trimmed = folderId.trim();
      if (!trimmed) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'sandbox.filesystem.denyReadFolderIds must not contain empty values.',
        );
      }
      this.deps.resolveAuthorizedFolderPath(trimmed);
      if (!denyReadFolderIds.includes(trimmed)) denyReadFolderIds.push(trimmed);
    }

    const denyWriteFolderIds: string[] = [];
    for (const folderId of raw.filesystem.denyWriteFolderIds) {
      const trimmed = folderId.trim();
      if (!trimmed) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'sandbox.filesystem.denyWriteFolderIds must not contain empty values.',
        );
      }
      this.deps.resolveAuthorizedFolderPath(trimmed);
      if (!denyWriteFolderIds.includes(trimmed))
        denyWriteFolderIds.push(trimmed);
    }

    const deniedDomains: string[] = [];
    for (const domain of raw.network.deniedDomains) {
      const valid = assertValidSandboxDeniedDomain(domain);
      if (!deniedDomains.includes(valid)) deniedDomains.push(valid);
    }

    return {
      enabled: raw.enabled,
      filesystem: {
        mode: raw.filesystem.mode,
        denyReadFolderIds,
        denyWriteFolderIds,
      },
      network: {
        mode: raw.network.mode,
        deniedDomains,
      },
      localAccess: raw.localAccess,
    };
  }

  private commitSandboxPersistedState(
    nextSandbox: CliSandboxConfig,
    pendingSync: boolean,
  ): number {
    this.sandboxConfigVersion += 1;
    // Invalidate any prior initializing activation immediately so an older config finishing
    // initialization can never clear `sandboxPendingSync` for this newer config.
    this.pendingActivationSandbox = undefined;
    this.commitPersistedSecurity({
      ...this.persisted,
      sandbox: nextSandbox,
      sandboxPendingSync: pendingSync,
    });
    return this.sandboxConfigVersion;
  }

  private getGrantedFolderIdSet(): Set<string> {
    return new Set(
      this.deps.settings
        .getSettings()
        .files.folders.map((grant) => grant.folder.id),
    );
  }

  private buildUpstreamSandboxCandidate(configured: CliSandboxConfig): {
    readonly candidate: Record<string, unknown>;
    readonly unresolvedGrantedFolderIds: readonly string[];
  } {
    const grantsConfirmed =
      this.deps.settings.isFolderGrantsSnapshotConfirmed();
    const grantedIds = this.getGrantedFolderIdSet();
    const denyRead: string[] = [];
    const denyWrite: string[] = [];
    const unresolvedGrantedFolderIds: string[] = [];

    for (const folderId of configured.filesystem.denyReadFolderIds) {
      if (!grantsConfirmed) {
        // settings.json failed to read/parse: never treat unconfirmed folder IDs as revoked.
        unresolvedGrantedFolderIds.push(folderId);
        continue;
      }
      if (!grantedIds.has(folderId)) {
        // Confirmed revoked grant: omit from runtime deny list.
        continue;
      }
      try {
        denyRead.push(this.deps.resolveAuthorizedFolderPath(folderId));
      } catch {
        // Folder is still granted in settings.json, but private path mapping is temporarily unreadable.
        unresolvedGrantedFolderIds.push(folderId);
      }
    }
    for (const folderId of configured.filesystem.denyWriteFolderIds) {
      if (!grantsConfirmed) {
        unresolvedGrantedFolderIds.push(folderId);
        continue;
      }
      if (!grantedIds.has(folderId)) {
        continue;
      }
      try {
        denyWrite.push(this.deps.resolveAuthorizedFolderPath(folderId));
      } catch {
        unresolvedGrantedFolderIds.push(folderId);
      }
    }
    return {
      candidate: {
        enabled: configured.enabled,
        filesystem: {
          policy: { mode: configured.filesystem.mode },
          denyRead,
          denyWrite,
        },
        network: {
          policy: { mode: configured.network.mode },
          deniedDomains: [...configured.network.deniedDomains],
        },
        localAccess: configured.localAccess,
      },
      unresolvedGrantedFolderIds,
    };
  }

  /**
   * Called by `CoreEngine.ensureLiveRuntime()` (and after `reloadLiveRuntime()`) so any sandbox
   * configuration saved before the live runtime booted, OR any enabled sandbox lacking a confirmed
   * snapshot on this new host (including after Core restart or legacy persisted files), is
   * reconciled against current folder grants, persisted to `config.yaml`, and applied/verified on
   * `desktopBridges.sandbox`.
   */
  async syncPersistedSandboxToLiveHost(
    host: TinyBunnyRuntimeHost,
  ): Promise<void> {
    const needsSyncCheck = () =>
      this.persisted.sandboxPendingSync ||
      (this.persisted.sandbox.enabled &&
        (!this.confirmedAppliedSandbox ||
          this.confirmedAppliedSandbox.host !== host ||
          this.confirmedAppliedSandbox.configVersion !==
            this.sandboxConfigVersion));
    if (!needsSyncCheck()) return;
    await this.runSerialized(
      () => this.sandboxMutationChain,
      (next) => {
        this.sandboxMutationChain = next;
      },
      async () => {
        if (!needsSyncCheck()) return;
        const activeHost = this.deps.getLiveRuntimeHost();
        if (activeHost && activeHost !== host) return;

        const platform = this.deps.platform ?? process.platform;
        const cur = cloneSandboxConfig(this.persisted.sandbox);
        const grantsConfirmed =
          this.deps.settings.isFolderGrantsSnapshotConfirmed();
        let nextSandbox = cur;

        if (grantsConfirmed) {
          // Only prune folder IDs that are genuinely revoked from a confirmed settings.json load;
          // never delete active grants whose private path mapping is merely temporarily unreadable.
          const grantedIds = this.getGrantedFolderIdSet();
          const prunedDenyRead = cur.filesystem.denyReadFolderIds.filter((id) =>
            grantedIds.has(id),
          );
          const prunedDenyWrite = cur.filesystem.denyWriteFolderIds.filter(
            (id) => grantedIds.has(id),
          );
          nextSandbox = {
            ...cur,
            filesystem: {
              ...cur.filesystem,
              denyReadFolderIds: prunedDenyRead,
              denyWriteFolderIds: prunedDenyWrite,
            },
          };
          if (
            prunedDenyRead.length !== cur.filesystem.denyReadFolderIds.length ||
            prunedDenyWrite.length !== cur.filesystem.denyWriteFolderIds.length
          ) {
            this.commitSandboxPersistedState(nextSandbox, true);
          }
        } else if (
          cur.filesystem.denyReadFolderIds.length > 0 ||
          cur.filesystem.denyWriteFolderIds.length > 0
        ) {
          // settings.json failed to load: preserve folder restrictions & keep pending sync without
          // mutating private-security.json or submitting a stripped policy to config.yaml.
          this.confirmedAppliedSandbox = undefined;
          this.pendingActivationSandbox = undefined;
          if (!this.persisted.sandboxPendingSync) {
            this.commitPersistedSecurity({
              ...this.persisted,
              sandboxPendingSync: true,
            });
          }
          return;
        }
        this.sandboxUpdating = true;
        try {
          await this.evaluateLiveRuntimeSandboxBridge(
            nextSandbox,
            true,
            platform,
            host,
          );
        } catch {
          // Keep `sandboxPendingSync: true` if sync failed so a future attempt can retry.
        } finally {
          this.sandboxUpdating = false;
        }
      },
    );
  }

  /** Clears cached applied/pending sandbox snapshots when the live runtime host is torn down/reloaded. */
  clearConfirmedSandboxSnapshot(): void {
    this.confirmedAppliedSandbox = undefined;
    this.pendingActivationSandbox = undefined;
  }

  private async evaluateLiveRuntimeSandboxBridge(
    configured: CliSandboxConfig,
    applyToBridge: boolean,
    platform: NodeJS.Platform,
    explicitHost?: TinyBunnyRuntimeHost,
  ): Promise<CliSandboxStatus | undefined> {
    const host = explicitHost ?? this.deps.getLiveRuntimeHost();
    const bridge = host?.host.desktopBridges?.sandbox;
    if (!host || !bridge) return undefined;

    const capturedConfigVersion = this.sandboxConfigVersion;
    const safeConfigured = cloneSandboxConfig(configured);
    const { candidate, unresolvedGrantedFolderIds } =
      this.buildUpstreamSandboxCandidate(safeConfigured);

    if (safeConfigured.enabled && unresolvedGrantedFolderIds.length > 0) {
      // Never submit a weakened deny list when granted folder paths cannot be resolved.
      this.confirmedAppliedSandbox = undefined;
      this.pendingActivationSandbox = undefined;
      if (!this.persisted.sandboxPendingSync) {
        this.commitPersistedSecurity({
          ...this.persisted,
          sandboxPendingSync: true,
        });
      }
      return {
        platform,
        configured: safeConfigured,
        state: 'unavailable',
        reason:
          '部分授权目录路径暂时无法解析，为避免弱化隔离策略，沙箱尚未确认生效，请稍后重试。',
      };
    }

    const submittedRuntimeConfigKey = canonicalSandboxRuntimeKey(candidate);
    const submittedDenyReadCount = Array.isArray(
      (candidate.filesystem as { denyRead?: unknown } | undefined)?.denyRead,
    )
      ? (candidate.filesystem as { denyRead: unknown[] }).denyRead.length
      : 0;

    if (applyToBridge) {
      // Persist validated sandbox settings to runtime config.yaml via U6 narrow config allowlist.
      // Never swallow write errors: keep `sandboxPendingSync: true` and propagate failure!
      try {
        await host.host.apiHost.updateConfig({
          field: 'sandbox',
          set: candidate,
        });
      } catch (error) {
        if (!this.persisted.sandboxPendingSync) {
          this.commitPersistedSecurity({
            ...this.persisted,
            sandboxPendingSync: true,
          });
        }
        throw mapRuntimeError(error, '写入运行时沙箱配置失败。');
      }
    }

    if (!safeConfigured.enabled) {
      if (applyToBridge) {
        try {
          await bridge.applyConfig(candidate);
        } catch (error) {
          const rec = error as { code?: unknown } | undefined;
          const errCode = typeof rec?.code === 'string' ? rec.code : undefined;
          const isUnsupported =
            platform === 'win32' ||
            errCode === 'SANDBOX_UNSUPPORTED_PLATFORM' ||
            errCode === 'UNSUPPORTED_PLATFORM';
          if (!isUnsupported) {
            if (!this.persisted.sandboxPendingSync) {
              this.commitPersistedSecurity({
                ...this.persisted,
                sandboxPendingSync: true,
              });
            }
            throw mapRuntimeError(error, '停用运行时沙箱失败。');
          }
        }
        if (this.sandboxConfigVersion === capturedConfigVersion) {
          this.confirmedAppliedSandbox = undefined;
          this.pendingActivationSandbox = undefined;
          if (this.persisted.sandboxPendingSync) {
            this.commitPersistedSecurity({
              ...this.persisted,
              sandboxPendingSync: false,
            });
          }
        }
      }
      if (this.persisted.sandboxPendingSync) {
        return {
          platform,
          configured: safeConfigured,
          state: 'pending',
          reason: '沙箱停用配置尚未同步到运行时，请稍后重试。',
        };
      }
      return {
        platform,
        configured: safeConfigured,
        state: 'disabled',
      };
    }

    // Explicit Windows platform constraint takes precedence over any simulated/real backend state.
    if (platform === 'win32') {
      if (applyToBridge) {
        await bridge.applyConfig(candidate).catch(() => undefined);
        if (this.sandboxConfigVersion === capturedConfigVersion) {
          this.confirmedAppliedSandbox = undefined;
          this.pendingActivationSandbox = undefined;
          if (this.persisted.sandboxPendingSync) {
            this.commitPersistedSecurity({
              ...this.persisted,
              sandboxPendingSync: false,
            });
          }
        }
      }
      return {
        platform,
        configured: safeConfigured,
        state: 'unsupported',
        reason: unsupportedSandboxReason(platform),
      };
    }

    const previousConfirmedOnHost =
      this.confirmedAppliedSandbox?.host === host
        ? this.confirmedAppliedSandbox
        : undefined;
    const beforeStatus = applyToBridge ? bridge.status() : undefined;

    let applySucceeded = false;
    let applyFailed = false;
    let applyErrorCode: string | undefined;
    let applyErrorMessage: string | undefined;
    let applyResultObj:
      | {
          readonly effectiveGeneration?: unknown;
          readonly activation?: unknown;
          readonly changedFields?: unknown;
        }
      | undefined;
    if (applyToBridge) {
      try {
        const rawRes = (await bridge.applyConfig(candidate)) as unknown;
        if (rawRes && typeof rawRes === 'object' && !Array.isArray(rawRes)) {
          applyResultObj = rawRes as {
            readonly effectiveGeneration?: unknown;
            readonly activation?: unknown;
            readonly changedFields?: unknown;
          };
        }
        applySucceeded = true;
      } catch (error) {
        applyFailed = true;
        const rec = error as { code?: unknown; message?: unknown } | undefined;
        applyErrorCode = typeof rec?.code === 'string' ? rec.code : undefined;
        applyErrorMessage =
          typeof rec?.message === 'string' && rec.message.trim()
            ? rec.message.trim()
            : undefined;
      }
    }

    const activeHostAfterApply = this.deps.getLiveRuntimeHost();
    const isHostAndVersionStillCurrent =
      (!activeHostAfterApply || activeHostAfterApply === host) &&
      this.sandboxConfigVersion === capturedConfigVersion;
    const st = bridge.status();
    const isUnsupported =
      applyErrorCode === 'SANDBOX_UNSUPPORTED_PLATFORM' ||
      applyErrorCode === 'UNSUPPORTED_PLATFORM' ||
      st.lastErrorCode === 'SANDBOX_UNSUPPORTED_PLATFORM' ||
      !st.desiredBackend;

    if (applyToBridge) {
      if (applyFailed) {
        // Any exception (including plain Error without `.code`) must NEVER record a confirmed snapshot.
        if (this.sandboxConfigVersion === capturedConfigVersion) {
          this.confirmedAppliedSandbox = undefined;
          this.pendingActivationSandbox = undefined;
          if (isUnsupported) {
            if (this.persisted.sandboxPendingSync) {
              this.commitPersistedSecurity({
                ...this.persisted,
                sandboxPendingSync: false,
              });
            }
          } else if (!this.persisted.sandboxPendingSync) {
            this.commitPersistedSecurity({
              ...this.persisted,
              sandboxPendingSync: true,
            });
          }
        }
      } else if (applySucceeded && isHostAndVersionStillCurrent) {
        const resultGen =
          typeof applyResultObj?.effectiveGeneration === 'number' &&
          Number.isFinite(applyResultObj.effectiveGeneration)
            ? applyResultObj.effectiveGeneration
            : undefined;
        const resultActivation =
          typeof applyResultObj?.activation === 'string'
            ? applyResultObj.activation
            : undefined;
        const resultChangedFields = Array.isArray(applyResultObj?.changedFields)
          ? applyResultObj.changedFields.filter(
              (f): f is string => typeof f === 'string',
            )
          : undefined;

        const runtimeConfigChanged =
          previousConfirmedOnHost !== undefined &&
          previousConfirmedOnHost.runtimeConfigKey !==
            submittedRuntimeConfigKey;
        const generationAdvanced =
          resultGen !== undefined &&
          beforeStatus !== undefined &&
          resultGen > beforeStatus.effectiveGeneration;
        const changedFieldsConfirmed =
          !runtimeConfigChanged ||
          (resultChangedFields !== undefined && resultChangedFields.length > 0);
        const initializingResultConfirmed =
          resultGen !== undefined &&
          resultActivation !== 'disabled-retiring' &&
          generationAdvanced &&
          changedFieldsConfirmed;
        const applyResultConfirmed =
          initializingResultConfirmed && st.effectiveGeneration === resultGen;

        if (
          applyResultConfirmed &&
          doesBackendStatusMatchSubmittedPolicy(
            st,
            safeConfigured,
            submittedDenyReadCount,
          )
        ) {
          this.confirmedAppliedSandbox = {
            host,
            configVersion: capturedConfigVersion,
            generation: st.effectiveGeneration,
            config: cloneSandboxConfig(safeConfigured),
            denyReadCount: submittedDenyReadCount,
            runtimeConfigKey: submittedRuntimeConfigKey,
          };
          this.pendingActivationSandbox = undefined;
          if (this.persisted.sandboxPendingSync) {
            this.commitPersistedSecurity({
              ...this.persisted,
              sandboxPendingSync: false,
            });
          }
        } else if (st.state === 'initializing' && initializingResultConfirmed) {
          this.confirmedAppliedSandbox = undefined;
          this.pendingActivationSandbox = {
            host,
            configVersion: capturedConfigVersion,
            config: cloneSandboxConfig(safeConfigured),
            denyReadCount: submittedDenyReadCount,
            runtimeConfigKey: submittedRuntimeConfigKey,
            expectedGeneration: resultGen,
          };
          if (!this.persisted.sandboxPendingSync) {
            this.commitPersistedSecurity({
              ...this.persisted,
              sandboxPendingSync: true,
            });
          }
        } else if (isUnsupported) {
          this.confirmedAppliedSandbox = undefined;
          this.pendingActivationSandbox = undefined;
          if (this.persisted.sandboxPendingSync) {
            this.commitPersistedSecurity({
              ...this.persisted,
              sandboxPendingSync: false,
            });
          }
        } else {
          // Backend reported `ready` with mismatched/stale policy, missing generation/changedFields
          // confirmation, or `failed`: never mark as enforced.
          this.confirmedAppliedSandbox = undefined;
          this.pendingActivationSandbox = undefined;
          if (!this.persisted.sandboxPendingSync) {
            this.commitPersistedSecurity({
              ...this.persisted,
              sandboxPendingSync: true,
            });
          }
        }
      }
    } else if (
      isHostAndVersionStillCurrent &&
      this.pendingActivationSandbox &&
      this.pendingActivationSandbox.host === host &&
      this.pendingActivationSandbox.configVersion ===
        this.sandboxConfigVersion &&
      st.effectiveGeneration ===
        this.pendingActivationSandbox.expectedGeneration &&
      doesBackendStatusMatchSubmittedPolicy(
        st,
        this.pendingActivationSandbox.config,
        this.pendingActivationSandbox.denyReadCount,
      )
    ) {
      // Backend finished initializing on the same host & config version with matching policy -> promote.
      this.confirmedAppliedSandbox = {
        host,
        configVersion: this.pendingActivationSandbox.configVersion,
        generation: st.effectiveGeneration,
        config: cloneSandboxConfig(this.pendingActivationSandbox.config),
        denyReadCount: this.pendingActivationSandbox.denyReadCount,
        runtimeConfigKey: this.pendingActivationSandbox.runtimeConfigKey,
      };
      this.pendingActivationSandbox = undefined;
      if (this.persisted.sandboxPendingSync) {
        this.commitPersistedSecurity({
          ...this.persisted,
          sandboxPendingSync: false,
        });
      }
    }

    if (
      !applyFailed &&
      !this.persisted.sandboxPendingSync &&
      this.confirmedAppliedSandbox &&
      this.confirmedAppliedSandbox.host === host &&
      this.confirmedAppliedSandbox.configVersion ===
        this.sandboxConfigVersion &&
      this.confirmedAppliedSandbox.generation === st.effectiveGeneration &&
      doesBackendStatusMatchSubmittedPolicy(
        st,
        this.confirmedAppliedSandbox.config,
        this.confirmedAppliedSandbox.denyReadCount,
      )
    ) {
      const applied = this.confirmedAppliedSandbox.config;
      const effectiveBackend = st.effectiveBackend?.trim();
      if (!effectiveBackend) {
        return {
          platform,
          configured: safeConfigured,
          state: 'unavailable',
          reason: 'Sandbox backend reported active without backend identifier.',
        };
      }
      return {
        platform,
        configured: safeConfigured,
        state: 'enforced',
        backend: effectiveBackend,
        effective: {
          enabled: true,
          filesystem: {
            mode: st.filesystemMode ?? applied.filesystem.mode,
            denyReadFolderIds: [...applied.filesystem.denyReadFolderIds],
            denyWriteFolderIds: [...applied.filesystem.denyWriteFolderIds],
          },
          network: {
            mode: st.networkMode ?? applied.network.mode,
            deniedDomains: [...applied.network.deniedDomains],
          },
          localAccess: st.localAccess ?? applied.localAccess,
        },
      };
    }

    if (
      !applyFailed &&
      st.state !== 'failed' &&
      (st.state === 'initializing' ||
        (this.pendingActivationSandbox?.host === host &&
          this.pendingActivationSandbox.configVersion ===
            this.sandboxConfigVersion) ||
        (this.persisted.sandboxPendingSync && !applyToBridge))
    ) {
      return {
        platform,
        configured: safeConfigured,
        state: 'pending',
        reason: '沙箱运行时正在同步或初始化，尚未确认强制生效。',
      };
    }

    if (isUnsupported) {
      return {
        platform,
        configured: safeConfigured,
        state: 'unsupported',
        reason: unsupportedSandboxReason(platform),
      };
    }

    return {
      platform,
      configured: safeConfigured,
      state: 'unavailable',
      reason:
        applyErrorMessage ||
        (st.state === 'failed'
          ? '沙箱后端初始化或运行失败，尚未确认强制生效，请检查运行环境后重试。'
          : applySucceeded
            ? '沙箱后端当前报告的策略或代际与已提交配置不一致，尚未确认生效。'
            : '沙箱后端当前不可用，尚未确认强制生效。'),
    };
  }

  private async evaluateSandboxStatus(
    configured: CliSandboxConfig,
    applyToAdapter: boolean,
  ): Promise<CliSandboxStatus> {
    const platform = this.deps.platform ?? process.platform;
    const safeConfigured = cloneSandboxConfig(configured);

    if (this.deps.sandboxAdapter) {
      if (!safeConfigured.enabled) {
        if (applyToAdapter) {
          try {
            await this.deps.sandboxAdapter.applyConfig(safeConfigured);
          } catch {
            // Disabling sandbox must always report disabled honestly.
          }
          if (this.persisted.sandboxPendingSync) {
            this.commitPersistedSecurity({
              ...this.persisted,
              sandboxPendingSync: false,
            });
          }
        }
        return {
          platform,
          configured: safeConfigured,
          state: 'disabled',
        };
      }
      try {
        const adapterStatus = applyToAdapter
          ? await this.deps.sandboxAdapter.applyConfig(safeConfigured)
          : await this.deps.sandboxAdapter.getStatus(safeConfigured);
        if (applyToAdapter && this.persisted.sandboxPendingSync) {
          this.commitPersistedSecurity({
            ...this.persisted,
            sandboxPendingSync: false,
          });
        }
        if (
          adapterStatus.state === 'enforced' &&
          typeof adapterStatus.backend === 'string' &&
          adapterStatus.backend.trim().length > 0
        ) {
          return {
            platform,
            configured: safeConfigured,
            state: 'enforced',
            backend: adapterStatus.backend.trim(),
            effective: cloneSandboxConfig(adapterStatus.effective),
          };
        }
        if (
          adapterStatus.state === 'unsupported' ||
          adapterStatus.state === 'unavailable' ||
          adapterStatus.state === 'pending'
        ) {
          return {
            platform,
            configured: safeConfigured,
            state: adapterStatus.state,
            reason: adapterStatus.reason || unsupportedSandboxReason(platform),
          };
        }
      } catch (error) {
        return {
          platform,
          configured: safeConfigured,
          state: 'unavailable',
          reason:
            error instanceof Error && error.message.trim()
              ? error.message.trim()
              : unsupportedSandboxReason(platform),
        };
      }
    }

    const runtimeStatus = await this.evaluateLiveRuntimeSandboxBridge(
      safeConfigured,
      applyToAdapter,
      platform,
    );
    if (runtimeStatus) {
      return runtimeStatus;
    }

    // Live runtime host is not started yet (e.g. auto mode before first boot or during reload).
    if (!safeConfigured.enabled) {
      return {
        platform,
        configured: safeConfigured,
        state: 'disabled',
      };
    }

    if (platform === 'win32') {
      return {
        platform,
        configured: safeConfigured,
        state: 'unsupported',
        reason: unsupportedSandboxReason(platform),
      };
    }

    if (this.persisted.sandboxPendingSync) {
      return {
        platform,
        configured: safeConfigured,
        state: 'pending',
        reason: '沙箱配置已保存，将在实时运行时启动后自动同步生效。',
      };
    }

    // Never fabricate `enforced` on Windows or any host without a verified active backend.
    return {
      platform,
      configured: safeConfigured,
      state: 'unsupported',
      reason: unsupportedSandboxReason(platform),
    };
  }

  async getSandbox(): Promise<CliSandboxStatus> {
    const platform = this.deps.platform ?? process.platform;
    // Never report newly saved unconfirmed deny lists as `effective` while an update is in flight.
    if (this.sandboxUpdating) {
      return {
        platform,
        configured: cloneSandboxConfig(this.persisted.sandbox),
        state: 'pending',
        reason: '沙箱配置正在同步应用，尚未确认生效。',
      };
    }
    return this.evaluateSandboxStatus(this.persisted.sandbox, false);
  }

  async configureSandbox(config: CliSandboxConfig): Promise<CliSandboxStatus> {
    return this.runSerialized(
      () => this.sandboxMutationChain,
      (next) => {
        this.sandboxMutationChain = next;
      },
      async () => {
        const validated = this.validateSandboxConfig(config);
        this.sandboxUpdating = true;
        try {
          this.commitSandboxPersistedState(validated, true);
          return await this.evaluateSandboxStatus(validated, true);
        } finally {
          this.sandboxUpdating = false;
        }
      },
    );
  }
}
