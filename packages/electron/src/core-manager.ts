import { type ChildProcess, spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CoreCliGoalState,
  CoreEditMessageInput,
  CoreExecuteCommandInput,
  CoreHookCreateInput,
  CoreHookDeleteInput,
  CoreHookEditMeta,
  CoreHookScopeToggleInput,
  CoreHookToggleInput,
  CoreHookUpdateInput,
  CoreIpcDescriptor,
  CoreMcpAuthCancelInput,
  CoreMcpAuthCompleteInput,
  CoreMcpAuthStartInput,
  CoreMcpAuthStartResponse,
  CoreMcpServerCreateInput,
  CoreMcpServerEditMeta,
  CoreMcpServerUpdateInput,
  CoreOAuthCancelInput,
  CoreOAuthCompleteInput,
  CoreOAuthLogoutInput,
  CoreOAuthLogoutResponse,
  CoreOAuthStartResponse,
  CorePluginInstallInput,
  CoreProviderDeleteInput,
  CoreProviderDiscoverInput,
  CoreProviderSaveCandidateInput,
  CoreProviderSecretDraft,
  CoreProviderTestInput,
  CoreProviderUpdateInput,
  CoreReplyCliPermissionInput,
  CoreRetainedWorktreeCleanupInput,
  CoreRetainedWorktreeCleanupResult,
  CoreRetainedWorktreesResponse,
  CoreRewindApplyInput,
  CoreSelectAdvisorInput,
  CoreSelectModelInput,
  CoreSetChatFlagInput,
  CoreSetEnabledInput,
  CoreSetMiniMaxApiKeyInput,
  CoreSetMiniMaxBaseUrlInput,
  CoreSetModelFavoriteInput,
  CoreSetPermissionModeInput,
  CoreSkillInstallInput,
  CoreSkillPreviewInput,
  CoreSnapshot,
  CoreTriggerCronRunInput,
  CoreTurnDiffMutationInput,
  CoreUpdateSessionInput,
  CoreWorkerAdaptersResponse,
  CoreWorkerConcurrencyResponse,
  CoreWorkerConcurrencyUpdateInput,
  CoreWorkerOccupancyResponse,
  CoreWorkerProfilesResponse,
  CoreWorkerProfilesUpdateInput,
  CoreWriteMemoryProfileInput,
  FolderGrantInput,
  MiniAppAgentAgents,
  MiniAppAgentAnswerGatewayRequest,
  MiniAppAgentCancelGatewayRequest,
  MiniAppAgentContextQuery,
  MiniAppAgentCreateGatewayRequest,
  MiniAppAgentCreateResult,
  MiniAppAgentModels,
  MiniAppAgentOpenGatewayRequest,
  MiniAppAgentReplyGatewayRequest,
  MiniAppAgentRunEvent,
  MiniAppAgentRunGatewayRequest,
  MiniAppAgentRunResult,
  MiniAppAgentSessionInfo,
  MiniAppAgentSessionQuery,
  MiniAppAgentSessionsResult,
  MiniAppAgentStreamFrame,
  MiniAppCall,
  MiniAppLaunchCoordinates,
  MiniAppOpenResponse,
  MiniAppPresenterSignal,
  RegisterAttachmentsInput,
} from '@tiny-bunny/core-contract';
import type {
  AttachmentRef,
  ChatMessage,
  CliAccountStatus,
  CliAdvisorState,
  CliBtwInput,
  CliBtwResult,
  CliChatFlag,
  CliChatFlagState,
  CliChatSendInput,
  CliCommandResult,
  CliCronDefinition,
  CliCronInput,
  CliCronPage,
  CliCronPageQuery,
  CliCronRun,
  CliGoal,
  CliGoalInput,
  CliGoalPatch,
  CliHookList,
  CliHookScope,
  CliInstalledPlugin,
  CliMcpAuthAttempt,
  CliMcpProbeResult,
  CliMcpServer,
  CliMcpSessionOverride,
  CliMemoryChange,
  CliMemoryProfile,
  CliMemoryRole,
  CliMemoryState,
  CliMemoryTopic,
  CliMemoryTopicDetail,
  CliModelOption,
  CliModelSelection,
  CliOAuthStartInput,
  CliOAuthState,
  CliPermissionModeState,
  CliPermissionOptions,
  CliPermissionRuleChange,
  CliPermissionRules,
  CliPlanState,
  CliPluginListing,
  CliProviderCandidate,
  CliProviderPreset,
  CliProviderTestResult,
  CliProviderView,
  CliRewindPreview,
  CliRewindResult,
  CliSandboxConfig,
  CliSandboxStatus,
  CliSandboxViolation,
  CliSession,
  CliSessionDiff,
  CliSessionForkInput,
  CliSessionList,
  CliSessionListQuery,
  CliSessionRewindInput,
  CliSessionTree,
  CliSkill,
  CliSkillHubCatalog,
  CliSkillPreview,
  CliSlashCommand,
  CliTurnDiff,
  CliTurnDiffMutationResult,
  CliTurnDiffSelector,
  CliUsageSummary,
  CompactionInput,
  CompactionResult,
  ConfirmTurnOverInput,
  ConversationId,
  ConversationQueue,
  ConversationQueueEvent,
  CoreEvent,
  CoreResyncRequiredEvent,
  DeleteQueuedMessageInput,
  DetailState,
  EventSubscription,
  ExternalWorkerProbePublic,
  HistoryEntry,
  HistoryEntryContext,
  HistorySearchOptions,
  HistorySearchPage,
  LibraryItem,
  MiniApp,
  MiniMaxModelSource,
  PermissionReply,
  PermissionResponse,
  QuestionResponse,
  ReorderQueuedMessagesInput,
  RetainedWorktreeRecord,
  SendConversationInput,
  SendConversationResult,
  Settings,
  SettingsChange,
  SwarmDecisionRecord,
  SwarmDeleteResult,
  SwarmMemberRecord,
  SwarmMessage,
  SwarmMessagesQuery,
  SwarmPostMessageInput,
  SwarmSnapshot,
  SwarmStartInput,
  SwarmSummary,
  Task,
  TurnOverConfirmation,
  TurnOverResult,
  UpdateQueuedMessageInput,
} from '@tiny-bunny/shared-contract';
import { buildCoreChildEnv } from './env-guard.ts';
import {
  computeTaskkillTimeoutMs,
  type ProcessTreeSignalDeps,
  signalPosixProcessTree,
  terminateProcessTree,
} from './process-tree.ts';
import {
  assertSafePathSegment,
  sanitizePublicExternalWorkerProbe,
} from './swarm-workers-validation.ts';

export interface CoreManagerOptions {
  /** Isolated data directory holding ipc.json, history, and runtime data. */
  readonly dataDir?: string;
  /** Path to compiled Core sidecar entrypoint (verify builds only; default: dist/core/core-daemon.js). */
  readonly coreEntryPath?: string;
  /** Working directory for the spawned Core process. */
  readonly cwd?: string;
  /** Startup timeout waiting for ipc.json and healthy /v1/health (ms). */
  readonly startupTimeoutMs?: number;
  /** Optional fallback directory when env vars are unset (e.g. Electron userData). */
  readonly fallbackDataDir?: string;
  /** Verify-build-only environment overrides applied after sanitizing inherited env vars. */
  readonly childEnvOverrides?: Readonly<Record<string, string>>;
  /** Verify-build-only explicit Core daemon runtime mode (e.g. `'offline'` for `verify-h5`). */
  readonly runtimeMode?: 'auto' | 'offline' | 'live';
}

export interface CoreStatus {
  readonly running: boolean;
  readonly pid?: number;
  readonly managedByUs: boolean;
  readonly dataDir: string;
}

export interface SubscribeEventsCallbacks {
  readonly onError?: (error: Error) => void;
  readonly onResyncRequired?: (event: CoreResyncRequiredEvent) => void;
}

const EPHEMERAL_CORE_EVENT_TYPES = new Set<string>([
  'message.delta',
  'worker.occupancy.changed',
]);

export class CoreHttpError extends Error {
  readonly statusCode: number;
  readonly errorCode?: string;
  readonly retryable?: boolean;
  readonly reason?: 'session_busy' | 'queue_full';
  constructor(
    statusCode: number,
    message: string,
    errorCode?: string,
    options?: {
      readonly retryable?: boolean;
      readonly reason?: 'session_busy' | 'queue_full';
    },
  ) {
    super(message);
    this.name = 'CoreHttpError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    if (typeof options?.retryable === 'boolean') {
      this.retryable = options.retryable;
    }
    if (
      options?.reason === 'session_busy' ||
      options?.reason === 'queue_full'
    ) {
      this.reason = options.reason;
    }
  }
}

function parseCoreHttpErrorBody(
  text: string,
  fallbackDetail: string,
): {
  readonly detail: string;
  readonly errorCode?: string;
  readonly retryable?: boolean;
  readonly reason?: 'session_busy' | 'queue_full';
} {
  let detail = fallbackDetail;
  let errorCode: string | undefined;
  let retryable: boolean | undefined;
  let reason: 'session_busy' | 'queue_full' | undefined;
  if (text) {
    try {
      const parsed = JSON.parse(text) as {
        error?:
          | string
          | {
              code?: string;
              message?: string;
              retryable?: unknown;
              reason?: unknown;
              details?: {
                retryable?: unknown;
                reason?: unknown;
                terminalNotice?: unknown;
              };
            };
        message?: string;
      };
      if (typeof parsed.error === 'string' && parsed.error) {
        detail = parsed.error;
      } else if (parsed.error && typeof parsed.error === 'object') {
        if (typeof parsed.error.code === 'string' && parsed.error.code) {
          errorCode = parsed.error.code;
        }
        if (typeof parsed.error.message === 'string' && parsed.error.message) {
          detail = parsed.error.message;
        }
        if (
          errorCode === 'HISTORY_UNAVAILABLE' &&
          typeof parsed.error.details?.terminalNotice === 'string' &&
          parsed.error.details.terminalNotice.trim().length > 0
        ) {
          const notice = parsed.error.details.terminalNotice.trim();
          if (!detail.includes(notice)) {
            detail = `${detail} ${notice}`;
          }
        }
        const rawRetryable =
          parsed.error.retryable ?? parsed.error.details?.retryable;
        if (typeof rawRetryable === 'boolean') {
          retryable = rawRetryable;
        }
        const rawReason = parsed.error.reason ?? parsed.error.details?.reason;
        if (rawReason === 'session_busy' || rawReason === 'queue_full') {
          reason = rawReason;
        }
      } else if (typeof parsed.message === 'string' && parsed.message) {
        detail = parsed.message;
      }
    } catch {
      // Keep plain text error body.
    }
  }
  return {
    detail,
    ...(errorCode ? { errorCode } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(reason ? { reason } : {}),
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const DEFAULT_STARTUP_TIMEOUT_MS = 25_000;
const SHUTDOWN_REQUEST_TIMEOUT_MS = 2_000;
const SHUTDOWN_SIGTERM_DELAY_MS = 1_200;
const SHUTDOWN_WAIT_MS = 5_000;
const SHUTDOWN_FINAL_WAIT_MS = 2_000;
const SHUTDOWN_TOTAL_BUDGET_MS = 7_500;
const RETRYABLE_TRANSPORT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
]);

function getTransportErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('code' in error)) return undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : undefined;
}

function isRetryableTransportError(error: unknown): boolean {
  const code = getTransportErrorCode(error);
  return code !== undefined && RETRYABLE_TRANSPORT_ERROR_CODES.has(code);
}

function isConnectionRefusedError(error: unknown): boolean {
  return getTransportErrorCode(error) === 'ECONNREFUSED';
}

function isTimeoutError(error: unknown): boolean {
  return getTransportErrorCode(error) === 'ETIMEDOUT';
}

function stripWindowsExtendedPrefix(inputPath: string): string {
  if (process.platform !== 'win32') return inputPath;
  if (inputPath.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${inputPath.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (inputPath.startsWith('\\\\?\\')) {
    return inputPath.slice('\\\\?\\'.length);
  }
  return inputPath;
}

function canonicalizePathWithExistingAncestor(inputPath: string): string {
  const resolved = path.resolve(stripWindowsExtendedPrefix(inputPath));
  const trailingSegments: string[] = [];
  let current = resolved;

  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    trailingSegments.unshift(path.basename(current));
    current = parent;
  }

  let realBase = current;
  if (existsSync(current)) {
    try {
      realBase = realpathSync.native(current);
    } catch {
      try {
        realBase = realpathSync(current);
      } catch {
        realBase = current;
      }
    }
  }

  return trailingSegments.length > 0
    ? path.join(realBase, ...trailingSegments)
    : realBase;
}

function normalizeForComparison(inputPath: string): string {
  const canonical = canonicalizePathWithExistingAncestor(inputPath);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isSameOrSubpath(
  candidatePath: string,
  forbiddenRoot: string,
): boolean {
  const candidate = normalizeForComparison(candidatePath);
  const root = normalizeForComparison(forbiddenRoot);
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function findEnclosingGitRepoRoot(dirPath: string): string | undefined {
  let current = canonicalizePathWithExistingAncestor(dirPath);
  for (;;) {
    if (existsSync(path.join(current, '.git'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

let cachedAppRepoRoot: string | null | undefined;

/**
 * Walks upward from `startDir` looking for the enclosing Tiny Bunny repository root
 * (a directory containing both `.git` and a `package.json` with `"name": "tiny-bunny"`).
 * Unrelated enclosing Git repositories are ignored and return `undefined`.
 */
export function resolveAppRepoRootFromDir(
  startDir: string,
): string | undefined {
  let current = canonicalizePathWithExistingAncestor(startDir);
  for (;;) {
    if (existsSync(path.join(current, '.git'))) {
      const pkgPath = path.join(current, 'package.json');
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
            name?: unknown;
          };
          if (pkg.name === 'tiny-bunny') {
            return current;
          }
        } catch {
          // Ignore unreadable package.json and continue walking upward.
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/**
 * Resolves the enclosing Tiny Bunny source repository root when running unpackaged
 * from a Git checkout (returns `undefined` in packaged builds outside any checkout).
 */
function resolveAppRepoRoot(): string | undefined {
  if (cachedAppRepoRoot !== undefined) {
    return cachedAppRepoRoot ?? undefined;
  }
  try {
    const resolved = resolveAppRepoRootFromDir(
      path.dirname(fileURLToPath(import.meta.url)),
    );
    cachedAppRepoRoot = resolved ?? null;
    return resolved;
  } catch {
    // Ignore path resolution failures in packaged/virtual environments.
  }
  cachedAppRepoRoot = null;
  return undefined;
}

export function assertSafeElectronDataDir(dataDir: string): string {
  const trimmed = dataDir.trim();
  if (!trimmed) {
    throw new Error(
      'Tiny Bunny Electron requires a non-empty isolated dataDir.',
    );
  }
  const resolved = canonicalizePathWithExistingAncestor(trimmed);
  const userMinimaxDir = path.join(homedir(), '.minimax');
  if (isSameOrSubpath(resolved, userMinimaxDir)) {
    throw new Error(`Refusing to share user ~/.minimax dataDir (${resolved}).`);
  }
  const appRepoRoot = resolveAppRepoRoot();
  if (appRepoRoot && isSameOrSubpath(resolved, appRepoRoot)) {
    throw new Error(
      `Refusing to place Core dataDir inside application repository root "${appRepoRoot}" (${resolved}).`,
    );
  }
  return resolved;
}

export function resolveShellFallbackDataDir(options: {
  readonly isPackaged: boolean;
  readonly userDataDir: string;
  readonly devDataDirEnv?: string;
}): string {
  if (options.isPackaged) {
    return path.join(options.userDataDir, 'core-data');
  }
  const devOverride = options.devDataDirEnv?.trim();
  return devOverride || path.join(options.userDataDir, 'core-data-dev');
}

export function resolveElectronDataDir(
  explicit?: string,
  fallback?: string,
): string {
  // Never read generic CLI MINIMAX_DATA_DIR to avoid colliding with mcode CLI profile/lease.
  const candidate =
    explicit?.trim() ||
    process.env.TINY_BUNNY_DATA_DIR?.trim() ||
    fallback?.trim() ||
    process.env.TINY_BUNNY_DEV_DATA_DIR?.trim() ||
    path.join(tmpdir(), 'tiny-bunny-dev', 'desktop');
  const resolved = assertSafeElectronDataDir(candidate);
  const enclosingGitRepo = findEnclosingGitRepoRoot(resolved);
  if (enclosingGitRepo) {
    throw new Error(
      `Refusing to place Core dataDir inside Git repository "${enclosingGitRepo}" (${resolved}).`,
    );
  }
  return resolved;
}

function resolveDefaultCoreEntry(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const fallback = path.resolve(moduleDir, '../core/core-daemon.js');
  const candidates = [
    fallback,
    path.resolve(moduleDir, '../../dist/core/core-daemon.js'),
    path.resolve(process.cwd(), 'dist/core/core-daemon.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return fallback;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

export function parseCoreIpcDescriptor(
  raw: unknown,
): CoreIpcDescriptor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== 1) return undefined;
  if (
    typeof record.pid !== 'number' ||
    !Number.isInteger(record.pid) ||
    record.pid <= 0
  ) {
    return undefined;
  }
  if (
    typeof record.port !== 'number' ||
    !Number.isInteger(record.port) ||
    record.port <= 0 ||
    record.port > 65535
  ) {
    return undefined;
  }
  if (
    typeof record.ownerToken !== 'string' ||
    record.ownerToken.trim().length === 0
  ) {
    return undefined;
  }
  if (typeof record.origin !== 'string') return undefined;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(record.origin);
  } catch {
    return undefined;
  }
  if (parsedUrl.protocol !== 'http:') return undefined;
  if (!LOOPBACK_HOSTS.has(parsedUrl.hostname)) return undefined;
  const urlPort = parsedUrl.port ? Number(parsedUrl.port) : 80;
  if (urlPort !== record.port) return undefined;

  return {
    schemaVersion: 1,
    pid: record.pid,
    origin: `http://${parsedUrl.hostname}:${record.port}`,
    port: record.port,
    ownerToken: record.ownerToken,
  };
}

function readDescriptorFile(ipcPath: string): CoreIpcDescriptor | undefined {
  if (!existsSync(ipcPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(ipcPath, 'utf8')) as unknown;
    return parseCoreIpcDescriptor(raw);
  } catch {
    return undefined;
  }
}

function tokensMatch(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length !== rightBuf.length) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

/**
 * Removes `ipc.json` only if its recorded `pid` and `ownerToken` still match
 * the terminated Core child.
 */
export function removeIpcDescriptorIfOwned(
  ipcPath: string,
  expectedPid: number,
  expectedOwnerToken: string,
): boolean {
  if (
    !Number.isInteger(expectedPid) ||
    expectedPid <= 0 ||
    !expectedOwnerToken
  ) {
    return false;
  }
  const current = readDescriptorFile(ipcPath);
  if (!current) return false;
  if (
    current.pid !== expectedPid ||
    !tokensMatch(current.ownerToken, expectedOwnerToken)
  ) {
    return false;
  }
  try {
    rmSync(ipcPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface TerminateChildOptions {
  readonly ipcPath?: string;
  readonly expectedPid?: number;
  readonly expectedOwnerToken?: string;
  readonly processTreeDeps?: ProcessTreeSignalDeps;
}

export async function terminateChildAndWait(
  child: ChildProcess,
  graceMs = 2_000,
  killMs = 2_000,
  options?: TerminateChildOptions,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;

  const platform = options?.processTreeDeps?.platform ?? process.platform;
  let forcedTermination = false;

  const exited = await new Promise<boolean>((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let finalTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (didExit: boolean) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (finalTimer) clearTimeout(finalTimer);
      child.removeListener('exit', onExit);
      resolve(didExit);
    };
    const onExit = () => finish(true);
    child.once('exit', onExit);

    const startForcedTermination = () => {
      if (settled) return;
      if (child.exitCode !== null || child.signalCode !== null) {
        finish(true);
        return;
      }
      forcedTermination = true;
      const alignedDeps: ProcessTreeSignalDeps = {
        ...options?.processTreeDeps,
        platform,
        taskkillTimeoutMs: computeTaskkillTimeoutMs(
          killMs,
          options?.processTreeDeps?.taskkillTimeoutMs,
        ),
      };
      const startedAt = performance.now();
      finalTimer = setTimeout(() => {
        finish(child.exitCode !== null || child.signalCode !== null);
      }, killMs);
      finalTimer.unref();

      void terminateProcessTree(child, alignedDeps).finally(() => {
        if (settled) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          finish(true);
          return;
        }
        if (performance.now() - startedAt >= killMs) {
          finish(false);
        }
      });
    };

    if (platform === 'win32') {
      // On Windows, `child.kill('SIGTERM')` maps to TerminateProcess on the single PID
      // and would orphan descendants. Terminate the entire process tree directly.
      startForcedTermination();
      return;
    }

    signalPosixProcessTree(child, 'SIGTERM', options?.processTreeDeps);
    killTimer = setTimeout(() => {
      startForcedTermination();
    }, graceMs);
    killTimer.unref();
  });

  if (
    forcedTermination &&
    exited &&
    options?.ipcPath &&
    options.expectedPid !== undefined &&
    options.expectedOwnerToken
  ) {
    removeIpcDescriptorIfOwned(
      options.ipcPath,
      options.expectedPid,
      options.expectedOwnerToken,
    );
  }

  return exited;
}

type ProbeDescriptorOutcome = 'ok' | 'unreachable' | 'incompatible';

interface ActiveSubscription {
  close(): void;
}

interface SseStreamOptions {
  buildPath: () => string;
  httpErrorPrefix: string;
  onFrame: (parsed: unknown) => void;
  onError?: (error: Error) => void;
  onDescriptorError?: () => void;
  onBeforeRequest?: (descriptor: CoreIpcDescriptor) => void;
  onHttpErrorStatus?: (statusCode: number | undefined) => void;
  onConnected?: (
    descriptor: CoreIpcDescriptor,
    isClosed: () => boolean,
  ) => void;
  onDisconnect?: () => void;
}

const verifyChildEnvOverridesByManager =
  typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
  __TINY_BUNNY_ELECTRON_VERIFY_BUILD__
    ? new WeakMap<CoreManager, Readonly<Record<string, string>>>()
    : undefined;

const verifyRuntimeModeByManager =
  typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
  __TINY_BUNNY_ELECTRON_VERIFY_BUILD__
    ? new WeakMap<CoreManager, 'auto' | 'offline' | 'live'>()
    : undefined;

/**
 * Owns the Core sidecar process lifecycle, ipc.json + ownerToken credentials,
 * MiniApp viewTokens, and authenticated loopback HTTP/SSE communication.
 *
 * Security invariant: ownerToken and viewTokens NEVER leave this Main-process class.
 */
export class CoreManager {
  readonly dataDir: string;
  readonly ipcPath: string;
  private readonly coreEntryPath: string;
  private readonly cwd: string;
  private readonly startupTimeoutMs: number;

  private descriptor: CoreIpcDescriptor | undefined;
  private child: ChildProcess | undefined;
  private ownedSidecar = false;
  private startPromise: Promise<CoreIpcDescriptor> | undefined;
  private stopping = false;
  private readonly miniAppViewTokens = new Map<string, string>();
  private readonly activeSubscriptions = new Set<ActiveSubscription>();
  private readonly statusListeners = new Set<(status: CoreStatus) => void>();

  constructor(options: CoreManagerOptions = {}) {
    this.dataDir = resolveElectronDataDir(
      options.dataDir,
      options.fallbackDataDir,
    );
    this.ipcPath = path.join(this.dataDir, 'ipc.json');
    this.coreEntryPath =
      typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
      __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
      options.coreEntryPath
        ? path.resolve(options.coreEntryPath)
        : resolveDefaultCoreEntry();
    this.cwd = options.cwd ?? path.dirname(path.dirname(this.coreEntryPath));
    this.startupTimeoutMs =
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    if (
      typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
      __TINY_BUNNY_ELECTRON_VERIFY_BUILD__
    ) {
      if (verifyChildEnvOverridesByManager && options.childEnvOverrides) {
        verifyChildEnvOverridesByManager.set(this, options.childEnvOverrides);
      }
      if (verifyRuntimeModeByManager && options.runtimeMode) {
        verifyRuntimeModeByManager.set(this, options.runtimeMode);
      }
    }
  }

  getStatus(): CoreStatus {
    return {
      running: Boolean(this.descriptor),
      pid: this.descriptor?.pid ?? this.child?.pid,
      managedByUs:
        this.ownedSidecar &&
        Boolean(this.child && this.child.exitCode === null),
      dataDir: this.dataDir,
    };
  }

  onStatusChange(listener: (status: CoreStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private emitStatus(): void {
    const status = this.getStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // Ignore observer errors.
      }
    }
  }

  /**
   * Main-internal lookup for future M3 MiniApp WebContentsView header injection.
   * Never exposed over Shell IPC.
   */
  getMiniAppViewToken(appId: string): string | undefined {
    return this.miniAppViewTokens.get(appId);
  }

  async ensureRunning(): Promise<void> {
    await this.ensureDescriptor(true);
  }

  private invalidateDescriptor(failed: CoreIpcDescriptor): void {
    if (this.descriptor === failed) {
      this.descriptor = undefined;
    }
  }

  private async ensureDescriptor(verify = false): Promise<CoreIpcDescriptor> {
    if (this.stopping) {
      throw new Error('CoreManager is shutting down.');
    }
    const cached = this.descriptor;
    if (cached) {
      if (!verify) {
        return cached;
      }
      const probe = await this.probeDescriptor(cached);
      if (probe === 'ok') {
        return cached;
      }
      this.invalidateDescriptor(cached);
      if (probe === 'incompatible') {
        throw new Error(
          `Refusing to attach production Electron to verification/offline-test Core daemon (pid=${cached.pid}, dataDir=${this.dataDir}). Stop the verification daemon or use a separate data directory.`,
        );
      }
      if (this.stopping) {
        throw new Error('CoreManager is shutting down.');
      }
      if (this.descriptor) {
        return this.descriptor;
      }
    }
    if (!this.startPromise) {
      this.startPromise = this.attachOrSpawn().finally(() => {
        this.startPromise = undefined;
      });
    }
    return this.startPromise;
  }

  private async attachOrSpawn(): Promise<CoreIpcDescriptor> {
    mkdirSync(this.dataDir, { recursive: true });

    // 1. Try attaching to an already running healthy Core daemon (supports H5 shell restarts).
    const existing = readDescriptorFile(this.ipcPath);
    if (existing && isProcessAlive(existing.pid)) {
      const probe = await this.probeDescriptor(existing);
      if (probe === 'ok') {
        this.descriptor = existing;
        if (!this.child || existing.pid !== this.child.pid) {
          this.ownedSidecar = false;
        }
        this.emitStatus();
        return existing;
      }
      if (probe === 'incompatible') {
        throw new Error(
          `Refusing to attach production Electron to verification/offline-test Core daemon (pid=${existing.pid}, dataDir=${this.dataDir}). Stop the verification daemon or use a separate data directory.`,
        );
      }
    }

    // 2. Remove stale ipc.json before spawning so we never read leftover credentials.
    if (existsSync(this.ipcPath)) {
      try {
        rmSync(this.ipcPath, { force: true });
      } catch {
        // Core daemon overwrites ipc.json atomically on startup.
      }
    }

    if (!existsSync(this.coreEntryPath)) {
      throw new Error(
        `Missing Tiny Bunny Core daemon bundle at ${this.coreEntryPath}. Run \`pnpm run build:core\` first.`,
      );
    }

    // 3. Spawn Core strictly via Electron executable in Node mode (ELECTRON_RUN_AS_NODE=1).
    const childEnv = buildCoreChildEnv(
      process.env,
      this.dataDir,
      typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
        __TINY_BUNNY_ELECTRON_VERIFY_BUILD__
        ? verifyChildEnvOverridesByManager?.get(this)
        : undefined,
    );

    const daemonArgs = [this.coreEntryPath, '--data-dir', this.dataDir];
    if (
      typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
      __TINY_BUNNY_ELECTRON_VERIFY_BUILD__
    ) {
      const verifyRuntimeMode = verifyRuntimeModeByManager?.get(this);
      if (verifyRuntimeMode === 'offline') {
        daemonArgs.push('--offline');
      } else if (verifyRuntimeMode === 'live') {
        daemonArgs.push('--live');
      }
    }

    const child = spawn(process.execPath, daemonArgs, {
      cwd: existsSync(this.cwd) ? this.cwd : process.cwd(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    this.child = child;
    this.ownedSidecar = true;

    const stderrChunks: string[] = [];
    let spawnError: Error | undefined;
    let exitedEarly = false;
    let exitSummary = '';

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString('utf8'));
      if (stderrChunks.length > 32) stderrChunks.shift();
    });
    child.stdout?.on('data', () => {
      // Drain stdout so the sidecar never blocks on a full pipe buffer.
    });
    child.once('error', (error) => {
      spawnError = error;
    });
    child.once('exit', (code, signal) => {
      exitedEarly = true;
      exitSummary = `code=${code ?? 'null'} signal=${signal ?? 'null'}`;
      if (this.child === child) {
        this.child = undefined;
        this.ownedSidecar = false;
      }
      if (this.descriptor?.pid === child.pid) {
        this.descriptor = undefined;
      }
      this.emitStatus();
    });

    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(
          `Failed to spawn Tiny Bunny Core: ${spawnError.message}`,
        );
      }
      if (exitedEarly) {
        const stderrTail = stderrChunks.join('').trim();
        throw new Error(
          `Tiny Bunny Core exited during startup (${exitSummary})${stderrTail ? `: ${stderrTail}` : ''}`,
        );
      }

      const candidate = readDescriptorFile(this.ipcPath);
      if (candidate && (!child.pid || candidate.pid === child.pid)) {
        const probe = await this.probeDescriptor(candidate);
        if (probe === 'ok') {
          this.descriptor = candidate;
          this.emitStatus();
          return candidate;
        }
        if (probe === 'incompatible') {
          const terminated = await terminateChildAndWait(
            child,
            undefined,
            undefined,
            {
              ipcPath: this.ipcPath,
              expectedPid: candidate.pid,
              expectedOwnerToken: candidate.ownerToken,
            },
          );
          const err = new Error(
            `Refusing to attach production Electron to verification/offline-test Core daemon (pid=${candidate.pid}, dataDir=${this.dataDir}).`,
          ) as Error & { coreChildStillRunning?: boolean };
          if (!terminated) err.coreChildStillRunning = true;
          throw err;
        }
      }
      await delay(100);
    }

    const stderrTail = stderrChunks.join('').trim();
    const staleCandidate = readDescriptorFile(this.ipcPath);
    const matchingCandidate =
      staleCandidate && (!child.pid || staleCandidate.pid === child.pid)
        ? staleCandidate
        : undefined;
    const terminated = await terminateChildAndWait(
      child,
      undefined,
      undefined,
      {
        ipcPath: this.ipcPath,
        expectedPid: matchingCandidate?.pid,
        expectedOwnerToken: matchingCandidate?.ownerToken,
      },
    );
    const timeoutErr = new Error(
      `Timed out waiting for Tiny Bunny Core (${this.ipcPath})${stderrTail ? `: ${stderrTail}` : ''}`,
    ) as Error & { coreChildStillRunning?: boolean };
    if (!terminated) timeoutErr.coreChildStillRunning = true;
    throw timeoutErr;
  }

  private async probeDescriptor(
    descriptor: CoreIpcDescriptor,
  ): Promise<ProbeDescriptorOutcome> {
    try {
      const health = await this.rawJsonRequest<{
        readonly ok?: unknown;
        readonly verifyBuild?: unknown;
        readonly offlineTestExecutorEnabled?: unknown;
      }>(descriptor, 'GET', '/v1/health', undefined, 2_500);
      if (
        !(
          typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
          __TINY_BUNNY_ELECTRON_VERIFY_BUILD__
        ) &&
        (health?.offlineTestExecutorEnabled === true ||
          health?.verifyBuild === true)
      ) {
        return 'incompatible';
      }
      return 'ok';
    } catch {
      return 'unreachable';
    }
  }

  private rawJsonRequest<T>(
    descriptor: CoreIpcDescriptor,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    routePath: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string | number> = {
        Authorization: `Bearer ${descriptor.ownerToken}`,
        Accept: 'application/json',
        Host: `127.0.0.1:${descriptor.port}`,
      };
      if (payload !== undefined) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: descriptor.port,
          path: routePath,
          method,
          headers,
          timeout: timeoutMs,
          // Avoid stale keep-alive socket reuse on write requests so dead-daemon errors
          // surface deterministically as ECONNREFUSED rather than ambiguous ECONNRESET.
          ...(method !== 'GET' ? { agent: false } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString('utf8').trim();
            if (status >= 200 && status < 300) {
              if (!text || status === 204) {
                resolve(undefined as T);
                return;
              }
              try {
                resolve(JSON.parse(text) as T);
              } catch (error) {
                reject(
                  new Error(
                    `Invalid JSON response from Core ${method} ${routePath}: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  ),
                );
              }
              return;
            }

            const parsedError = parseCoreHttpErrorBody(
              text,
              text || res.statusMessage || `HTTP ${status}`,
            );
            reject(
              new CoreHttpError(
                status,
                parsedError.detail,
                parsedError.errorCode,
                {
                  retryable: parsedError.retryable,
                  reason: parsedError.reason,
                },
              ),
            );
          });
        },
      );

      req.on('timeout', () => {
        const timeoutError = new Error(
          `Core request timed out: ${method} ${routePath}`,
        ) as NodeJS.ErrnoException;
        timeoutError.code = 'ETIMEDOUT';
        req.destroy(timeoutError);
      });
      req.on('error', (error) => reject(error));
      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    routePath: string,
    body?: unknown,
    options?: { readonly retryOnTransportError?: boolean },
  ): Promise<T> {
    let descriptor = await this.ensureDescriptor();
    try {
      return await this.rawJsonRequest<T>(descriptor, method, routePath, body);
    } catch (error) {
      const isAuthRetry =
        error instanceof CoreHttpError && error.statusCode === 401;
      const isTransportError = isRetryableTransportError(error);
      const isTimeout = isTimeoutError(error);
      const canRetryAmbiguousDrop =
        method === 'GET' || options?.retryOnTransportError === true;
      const isTransportRetry =
        options?.retryOnTransportError !== false &&
        isTransportError &&
        (isConnectionRefusedError(error) || canRetryAmbiguousDrop);
      if (isAuthRetry || isTransportError || isTimeout) {
        this.invalidateDescriptor(descriptor);
      }
      if ((!isAuthRetry && !isTransportRetry) || this.stopping) {
        throw error;
      }
      descriptor = await this.ensureDescriptor();
      return this.rawJsonRequest<T>(descriptor, method, routePath, body);
    }
  }

  // ---- Typed Core API methods ----

  getSnapshot(): Promise<CoreSnapshot> {
    return this.request<CoreSnapshot>('GET', '/v1/snapshot');
  }

  stopAll(): Promise<void> {
    return this.request<void>('POST', '/v1/stop', {});
  }

  registerAttachments(
    input: RegisterAttachmentsInput,
  ): Promise<readonly AttachmentRef[]> {
    return this.request<readonly AttachmentRef[]>(
      'POST',
      '/v1/attachments/register',
      input,
    );
  }

  sendConversationMessage(
    conversationId: ConversationId,
    input: SendConversationInput,
  ): Promise<SendConversationResult> {
    const hasDedupRequestId =
      typeof input.requestId === 'string' && input.requestId.trim().length > 0;
    return this.request<SendConversationResult>(
      'POST',
      `/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
      input,
      hasDedupRequestId ? { retryOnTransportError: true } : undefined,
    );
  }

  listQueue(conversationId: ConversationId): Promise<ConversationQueue> {
    return this.request<ConversationQueue>(
      'GET',
      `/v1/conversations/${encodeURIComponent(conversationId)}/queue`,
    );
  }

  updateQueuedMessage(
    conversationId: ConversationId,
    messageId: string,
    input: UpdateQueuedMessageInput,
  ): Promise<ConversationQueue> {
    return this.request<ConversationQueue>(
      'PATCH',
      `/v1/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}`,
      input,
    );
  }

  reorderQueuedMessages(
    conversationId: ConversationId,
    input: ReorderQueuedMessagesInput,
  ): Promise<ConversationQueue> {
    return this.request<ConversationQueue>(
      'PUT',
      `/v1/conversations/${encodeURIComponent(conversationId)}/queue/order`,
      input,
    );
  }

  deleteQueuedMessage(
    conversationId: ConversationId,
    messageId: string,
    input: DeleteQueuedMessageInput,
  ): Promise<ConversationQueue> {
    return this.request<ConversationQueue>(
      'DELETE',
      `/v1/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}`,
      input,
    );
  }

  stopCurrent(conversationId: ConversationId): Promise<void> {
    return this.request<void>(
      'POST',
      `/v1/conversations/${encodeURIComponent(conversationId)}/stop`,
      {},
    );
  }

  stopTask(taskId: string): Promise<void> {
    return this.request<void>(
      'POST',
      `/v1/tasks/${encodeURIComponent(taskId)}/stop`,
      {},
    );
  }

  compactConversation(
    conversationId: ConversationId,
    customInstructions?: string,
  ): Promise<CompactionResult> {
    const body: CompactionInput =
      customInstructions !== undefined ? { customInstructions } : {};
    return this.request<CompactionResult>(
      'POST',
      `/v1/conversations/${encodeURIComponent(conversationId)}/compact`,
      body,
    );
  }

  prepareTurnOver(
    conversationId: ConversationId,
  ): Promise<TurnOverConfirmation> {
    return this.request<TurnOverConfirmation>(
      'POST',
      `/v1/conversations/${encodeURIComponent(conversationId)}/turn-over/prepare`,
      {},
    );
  }

  confirmTurnOver(
    conversationId: ConversationId,
    input: ConfirmTurnOverInput,
  ): Promise<TurnOverResult> {
    return this.request<TurnOverResult>(
      'POST',
      `/v1/conversations/${encodeURIComponent(conversationId)}/turn-over`,
      input,
    );
  }

  // ---- P1-A: Account, OAuth, 4-protocol providers, model capabilities & advisor ----

  getCliAccountStatus(): Promise<CliAccountStatus> {
    return this.request<CliAccountStatus>('GET', '/v1/cli/account/status');
  }

  setMiniMaxModelSource(source: MiniMaxModelSource): Promise<CliAccountStatus> {
    return this.request<CliAccountStatus>(
      'PUT',
      '/v1/cli/account/minimax/source',
      { source },
    );
  }

  setMiniMaxApiKey(
    input: CoreSetMiniMaxApiKeyInput,
  ): Promise<CliAccountStatus> {
    return this.request<CliAccountStatus>(
      'PUT',
      '/v1/cli/account/minimax/api-key',
      input,
    );
  }

  removeMiniMaxApiKey(): Promise<CliAccountStatus> {
    return this.request<CliAccountStatus>(
      'DELETE',
      '/v1/cli/account/minimax/api-key',
    );
  }

  setMiniMaxBaseUrl(
    input: CoreSetMiniMaxBaseUrlInput,
  ): Promise<CliAccountStatus> {
    return this.request<CliAccountStatus>(
      'PUT',
      '/v1/cli/account/minimax/base-url',
      input,
    );
  }

  startCliOAuth(input: CliOAuthStartInput): Promise<CoreOAuthStartResponse> {
    return this.request<CoreOAuthStartResponse>(
      'POST',
      '/v1/cli/account/oauth/start',
      input,
    );
  }

  cancelCliOAuth(input: CoreOAuthCancelInput): Promise<CliOAuthState> {
    return this.request<CliOAuthState>(
      'POST',
      '/v1/cli/account/oauth/cancel',
      input,
    );
  }

  completeCliOAuth(input: CoreOAuthCompleteInput): Promise<CliOAuthState> {
    return this.request<CliOAuthState>(
      'POST',
      '/v1/cli/account/oauth/complete',
      input,
    );
  }

  logoutCliOAuth(
    input: CoreOAuthLogoutInput,
  ): Promise<CoreOAuthLogoutResponse> {
    return this.request<CoreOAuthLogoutResponse>(
      'POST',
      '/v1/cli/account/oauth/logout',
      input,
    );
  }

  listCliProviderPresets(): Promise<readonly CliProviderPreset[]> {
    return this.request<readonly CliProviderPreset[]>(
      'GET',
      '/v1/cli/account/provider-presets',
    );
  }

  listCliProviders(): Promise<readonly CliProviderView[]> {
    return this.request<readonly CliProviderView[]>(
      'GET',
      '/v1/cli/account/providers',
    );
  }

  createCliProvider(input: CoreProviderSecretDraft): Promise<CliProviderView> {
    return this.request<CliProviderView>(
      'POST',
      '/v1/cli/account/providers',
      input,
    );
  }

  updateCliProvider(
    id: string,
    input: CoreProviderUpdateInput,
  ): Promise<CliProviderView> {
    return this.request<CliProviderView>(
      'PUT',
      `/v1/cli/account/providers/${encodeURIComponent(id)}`,
      input,
    );
  }

  deleteCliProvider(id: string, input: CoreProviderDeleteInput): Promise<void> {
    return this.request<void>(
      'DELETE',
      `/v1/cli/account/providers/${encodeURIComponent(id)}`,
      input,
    );
  }

  discoverCliProviderModels(
    input: CoreProviderDiscoverInput,
  ): Promise<CliProviderCandidate> {
    return this.request<CliProviderCandidate>(
      'POST',
      '/v1/cli/account/providers/discover',
      input,
    );
  }

  saveCliProviderCandidate(
    candidateId: string,
    input: CoreProviderSaveCandidateInput,
  ): Promise<CliProviderView> {
    return this.request<CliProviderView>(
      'POST',
      `/v1/cli/account/providers/candidates/${encodeURIComponent(candidateId)}/save`,
      input,
      { retryOnTransportError: false },
    );
  }

  testCliProvider(
    id: string,
    input: CoreProviderTestInput,
  ): Promise<CliProviderTestResult> {
    return this.request<CliProviderTestResult>(
      'POST',
      `/v1/cli/account/providers/${encodeURIComponent(id)}/test`,
      input,
    );
  }

  listCliModels(conversationId?: string): Promise<readonly CliModelOption[]> {
    const query = conversationId
      ? `?conversationId=${encodeURIComponent(conversationId)}`
      : '';
    return this.request<readonly CliModelOption[]>(
      'GET',
      `/v1/cli/account/models${query}`,
    );
  }

  selectCliModel(input: CoreSelectModelInput): Promise<CliModelSelection> {
    return this.request<CliModelSelection>(
      'POST',
      '/v1/cli/account/models/select',
      input,
    );
  }

  setCliModelFavorite(
    input: CoreSetModelFavoriteInput,
  ): Promise<{ readonly favorite: boolean }> {
    return this.request<{ readonly favorite: boolean }>(
      'POST',
      '/v1/cli/account/models/favorite',
      input,
    );
  }

  getCliAdvisor(conversationId?: string): Promise<CliAdvisorState> {
    const query = conversationId
      ? `?conversationId=${encodeURIComponent(conversationId)}`
      : '';
    return this.request<CliAdvisorState>(
      'GET',
      `/v1/cli/account/advisor${query}`,
    );
  }

  setCliAdvisorEnabled(enabled: boolean): Promise<CliAdvisorState> {
    return this.request<CliAdvisorState>(
      'PUT',
      '/v1/cli/account/advisor/enabled',
      { enabled },
    );
  }

  selectCliAdvisor(input: CoreSelectAdvisorInput): Promise<CliAdvisorState> {
    return this.request<CliAdvisorState>(
      'PUT',
      '/v1/cli/account/advisor/model',
      input,
    );
  }

  // ---- P1-B: Permission mode, allowAlways, persistent rules & honest sandbox ----

  getCliPermissionMode(
    conversationId?: ConversationId,
  ): Promise<CliPermissionModeState> {
    const query = conversationId
      ? `?conversationId=${encodeURIComponent(conversationId)}`
      : '';
    return this.request<CliPermissionModeState>(
      'GET',
      `/v1/cli/security/permission-mode${query}`,
    );
  }

  setCliPermissionMode(
    input: CoreSetPermissionModeInput,
  ): Promise<CliPermissionModeState> {
    return this.request<CliPermissionModeState>(
      'PUT',
      '/v1/cli/security/permission-mode',
      input,
    );
  }

  getCliPermissionOptions(requestId: string): Promise<CliPermissionOptions> {
    return this.request<CliPermissionOptions>(
      'GET',
      `/v1/cli/security/permissions/${encodeURIComponent(requestId)}/options`,
    );
  }

  replyCliPermission(
    requestId: string,
    input: CoreReplyCliPermissionInput,
  ): Promise<void> {
    return this.request<void>(
      'POST',
      `/v1/cli/security/permissions/${encodeURIComponent(requestId)}/reply`,
      input,
    );
  }

  listCliPermissionRules(): Promise<CliPermissionRules> {
    return this.request<CliPermissionRules>('GET', '/v1/cli/security/rules');
  }

  changeCliPermissionRule(
    input: CliPermissionRuleChange,
  ): Promise<CliPermissionRules> {
    return this.request<CliPermissionRules>(
      'POST',
      '/v1/cli/security/rules/change',
      input,
    );
  }

  getCliSandbox(): Promise<CliSandboxStatus> {
    return this.request<CliSandboxStatus>('GET', '/v1/cli/security/sandbox');
  }

  configureCliSandbox(config: CliSandboxConfig): Promise<CliSandboxStatus> {
    return this.request<CliSandboxStatus>(
      'PUT',
      '/v1/cli/security/sandbox',
      config,
    );
  }

  // ---- P1-C: Plan/Goal/Review, /usage, sessions/fork/rewind/edit, /btw, flags & slash commands ----

  sendCliChat(
    conversationId: ConversationId,
    input: CliChatSendInput,
  ): Promise<SendConversationResult> {
    return this.request<SendConversationResult>(
      'POST',
      `/v1/cli/chat/conversations/${encodeURIComponent(conversationId)}/send`,
      input,
      { retryOnTransportError: false },
    );
  }

  getCliPlan(conversationId: ConversationId): Promise<CliPlanState> {
    return this.request<CliPlanState>(
      'GET',
      `/v1/cli/chat/conversations/${encodeURIComponent(conversationId)}/plan`,
    );
  }

  getCliGoal(conversationId: ConversationId): Promise<CoreCliGoalState> {
    return this.request<CoreCliGoalState>(
      'GET',
      `/v1/cli/chat/conversations/${encodeURIComponent(conversationId)}/goal`,
    );
  }

  createCliGoal(
    conversationId: ConversationId,
    input: CliGoalInput,
  ): Promise<CliGoal> {
    return this.request<CliGoal>(
      'POST',
      `/v1/cli/chat/conversations/${encodeURIComponent(conversationId)}/goal`,
      input,
      { retryOnTransportError: false },
    );
  }

  updateCliGoal(
    conversationId: ConversationId,
    goalId: string,
    input: CliGoalPatch,
  ): Promise<CliGoal> {
    return this.request<CliGoal>(
      'PATCH',
      `/v1/cli/chat/conversations/${encodeURIComponent(conversationId)}/goal/${encodeURIComponent(goalId)}`,
      input,
      { retryOnTransportError: false },
    );
  }

  deleteCliGoal(conversationId: ConversationId, goalId: string): Promise<void> {
    return this.request<void>(
      'DELETE',
      `/v1/cli/chat/conversations/${encodeURIComponent(conversationId)}/goal/${encodeURIComponent(goalId)}`,
      undefined,
      { retryOnTransportError: false },
    );
  }

  getCliUsage(conversationId: ConversationId): Promise<CliUsageSummary> {
    return this.request<CliUsageSummary>(
      'GET',
      `/v1/cli/chat/conversations/${encodeURIComponent(conversationId)}/usage`,
    );
  }

  listCliSessions(query?: CliSessionListQuery): Promise<CliSessionList> {
    const params = new URLSearchParams();
    if (query?.q !== undefined) params.set('q', query.q);
    if (query?.includeArchived !== undefined) {
      params.set('includeArchived', query.includeArchived ? 'true' : 'false');
    }
    if (query?.cursor !== undefined) params.set('cursor', query.cursor);
    const qs = params.toString();
    return this.request<CliSessionList>(
      'GET',
      `/v1/cli/chat/sessions${qs ? `?${qs}` : ''}`,
    );
  }

  getCliSessionTree(id: ConversationId): Promise<CliSessionTree> {
    return this.request<CliSessionTree>(
      'GET',
      `/v1/cli/chat/sessions/${encodeURIComponent(id)}/tree`,
    );
  }

  readCliSession(id: ConversationId): Promise<readonly ChatMessage[]> {
    return this.request<readonly ChatMessage[]>(
      'GET',
      `/v1/cli/chat/sessions/${encodeURIComponent(id)}/messages`,
    );
  }

  updateCliSession(
    id: ConversationId,
    patch: CoreUpdateSessionInput,
  ): Promise<CliSession> {
    return this.request<CliSession>(
      'PATCH',
      `/v1/cli/chat/sessions/${encodeURIComponent(id)}`,
      patch,
      { retryOnTransportError: false },
    );
  }

  forkCliSession(
    id: ConversationId,
    input: CliSessionForkInput,
  ): Promise<CliSession> {
    return this.request<CliSession>(
      'POST',
      `/v1/cli/chat/sessions/${encodeURIComponent(id)}/fork`,
      input,
      { retryOnTransportError: false },
    );
  }

  previewCliRewind(
    id: ConversationId,
    input: CliSessionRewindInput,
  ): Promise<CliRewindPreview> {
    return this.request<CliRewindPreview>(
      'POST',
      `/v1/cli/chat/sessions/${encodeURIComponent(id)}/rewind/preview`,
      input,
      { retryOnTransportError: false },
    );
  }

  rewindCliSession(
    id: ConversationId,
    input: CoreRewindApplyInput,
  ): Promise<CliRewindResult> {
    return this.request<CliRewindResult>(
      'POST',
      `/v1/cli/chat/sessions/${encodeURIComponent(id)}/rewind`,
      input,
      { retryOnTransportError: false },
    );
  }

  editCliMessage(
    id: ConversationId,
    messageId: string,
    input: CoreEditMessageInput,
  ): Promise<void> {
    return this.request<void>(
      'PATCH',
      `/v1/cli/chat/sessions/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`,
      input,
      { retryOnTransportError: false },
    );
  }

  askCliBtw(id: ConversationId, input: CliBtwInput): Promise<CliBtwResult> {
    return this.request<CliBtwResult>(
      'POST',
      `/v1/cli/chat/conversations/${encodeURIComponent(id)}/btw`,
      input,
      { retryOnTransportError: false },
    );
  }

  getCliBtw(id: ConversationId, btwId: string): Promise<CliBtwResult> {
    return this.request<CliBtwResult>(
      'GET',
      `/v1/cli/chat/conversations/${encodeURIComponent(id)}/btw/${encodeURIComponent(btwId)}`,
    );
  }

  getCliChatFlag(flag: CliChatFlag): Promise<CliChatFlagState> {
    return this.request<CliChatFlagState>(
      'GET',
      `/v1/cli/chat/flags/${encodeURIComponent(flag)}`,
    );
  }

  setCliChatFlag(
    flag: CliChatFlag,
    input: CoreSetChatFlagInput,
  ): Promise<CliChatFlagState> {
    return this.request<CliChatFlagState>(
      'PUT',
      `/v1/cli/chat/flags/${encodeURIComponent(flag)}`,
      input,
      { retryOnTransportError: false },
    );
  }

  listCliCommands(
    conversationId: ConversationId,
  ): Promise<readonly CliSlashCommand[]> {
    return this.request<readonly CliSlashCommand[]>(
      'GET',
      `/v1/cli/chat/conversations/${encodeURIComponent(conversationId)}/commands`,
    );
  }

  executeCliCommand(
    conversationId: ConversationId,
    input: CoreExecuteCommandInput,
  ): Promise<CliCommandResult> {
    return this.request<CliCommandResult>(
      'POST',
      `/v1/cli/chat/conversations/${encodeURIComponent(conversationId)}/commands/execute`,
      input,
      { retryOnTransportError: false },
    );
  }

  // ---- P1-D: Extensions Center — MCP, Plugins & MiniApps, Skills & SkillHub ----

  listCliMcpServers(): Promise<readonly CliMcpServer[]> {
    return this.request<readonly CliMcpServer[]>(
      'GET',
      '/v1/cli/extensions/mcp/servers',
    );
  }

  getCliMcpServer(id: string): Promise<CliMcpServer> {
    return this.request<CliMcpServer>(
      'GET',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}`,
    );
  }

  getCliMcpServerEditMeta(id: string): Promise<CoreMcpServerEditMeta> {
    return this.request<CoreMcpServerEditMeta>(
      'GET',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}/edit-meta`,
    );
  }

  createCliMcpServer(input: CoreMcpServerCreateInput): Promise<CliMcpServer> {
    return this.request<CliMcpServer>(
      'POST',
      '/v1/cli/extensions/mcp/servers',
      input,
      {
        retryOnTransportError: false,
      },
    );
  }

  updateCliMcpServer(
    id: string,
    input: CoreMcpServerUpdateInput,
  ): Promise<CliMcpServer> {
    return this.request<CliMcpServer>(
      'PUT',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}`,
      input,
      { retryOnTransportError: false },
    );
  }

  setCliMcpServerEnabled(
    id: string,
    input: CoreSetEnabledInput,
  ): Promise<CliMcpServer> {
    return this.request<CliMcpServer>(
      'PUT',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}/enabled`,
      input,
      { retryOnTransportError: false },
    );
  }

  deleteCliMcpServer(id: string): Promise<void> {
    return this.request<void>(
      'DELETE',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}`,
      undefined,
      { retryOnTransportError: false },
    );
  }

  probeCliMcpServer(id: string): Promise<CliMcpProbeResult> {
    return this.request<CliMcpProbeResult>(
      'POST',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}/probe`,
      {},
      { retryOnTransportError: false },
    );
  }

  getCliSessionMcp(
    conversationId: ConversationId,
  ): Promise<CliMcpSessionOverride> {
    return this.request<CliMcpSessionOverride>(
      'GET',
      `/v1/cli/extensions/mcp/sessions/${encodeURIComponent(conversationId)}`,
    );
  }

  setCliSessionMcp(
    conversationId: ConversationId,
    input: CliMcpSessionOverride,
  ): Promise<CliMcpSessionOverride> {
    return this.request<CliMcpSessionOverride>(
      'PUT',
      `/v1/cli/extensions/mcp/sessions/${encodeURIComponent(conversationId)}`,
      input,
      { retryOnTransportError: false },
    );
  }

  getCliMcpAuth(id: string): Promise<CliMcpAuthAttempt> {
    return this.request<CliMcpAuthAttempt>(
      'GET',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}/auth`,
    );
  }

  startCliMcpAuth(
    id: string,
    input: CoreMcpAuthStartInput = {},
  ): Promise<CoreMcpAuthStartResponse> {
    return this.request<CoreMcpAuthStartResponse>(
      'POST',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}/auth/start`,
      input,
      { retryOnTransportError: false },
    );
  }

  completeCliMcpAuth(
    id: string,
    input: CoreMcpAuthCompleteInput,
  ): Promise<CliMcpAuthAttempt> {
    return this.request<CliMcpAuthAttempt>(
      'POST',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}/auth/complete`,
      input,
      { retryOnTransportError: false },
    );
  }

  cancelCliMcpAuth(
    id: string,
    input: CoreMcpAuthCancelInput,
  ): Promise<CliMcpAuthAttempt> {
    return this.request<CliMcpAuthAttempt>(
      'POST',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}/auth/cancel`,
      input,
      { retryOnTransportError: false },
    );
  }

  clearCliMcpAuth(id: string): Promise<CliMcpAuthAttempt> {
    return this.request<CliMcpAuthAttempt>(
      'DELETE',
      `/v1/cli/extensions/mcp/servers/${encodeURIComponent(id)}/auth`,
      undefined,
      { retryOnTransportError: false },
    );
  }

  listCliMarketplacePlugins(q?: string): Promise<readonly CliPluginListing[]> {
    const query = q ? `?q=${encodeURIComponent(q)}` : '';
    return this.request<readonly CliPluginListing[]>(
      'GET',
      `/v1/cli/extensions/plugins/marketplace${query}`,
    );
  }

  listCliLocalPlugins(q?: string): Promise<readonly CliPluginListing[]> {
    const query = q ? `?q=${encodeURIComponent(q)}` : '';
    return this.request<readonly CliPluginListing[]>(
      'GET',
      `/v1/cli/extensions/plugins/local${query}`,
    );
  }

  listCliInstalledPlugins(): Promise<readonly CliInstalledPlugin[]> {
    return this.request<readonly CliInstalledPlugin[]>(
      'GET',
      '/v1/cli/extensions/plugins/installed',
    );
  }

  installCliPlugin(input: CorePluginInstallInput): Promise<CliInstalledPlugin> {
    return this.request<CliInstalledPlugin>(
      'POST',
      '/v1/cli/extensions/plugins/install',
      input,
      {
        retryOnTransportError: false,
      },
    );
  }

  setCliPluginEnabled(
    id: string,
    input: CoreSetEnabledInput,
  ): Promise<CliInstalledPlugin> {
    return this.request<CliInstalledPlugin>(
      'PUT',
      `/v1/cli/extensions/plugins/${encodeURIComponent(id)}/enabled`,
      input,
      { retryOnTransportError: false },
    );
  }

  uninstallCliPlugin(id: string): Promise<void> {
    return this.request<void>(
      'DELETE',
      `/v1/cli/extensions/plugins/${encodeURIComponent(id)}`,
      undefined,
      { retryOnTransportError: false },
    );
  }

  refreshCliPlugins(): Promise<readonly CliInstalledPlugin[]> {
    return this.request<readonly CliInstalledPlugin[]>(
      'POST',
      '/v1/cli/extensions/plugins/refresh',
      {},
      { retryOnTransportError: false },
    );
  }

  listCliSkills(conversationId?: ConversationId): Promise<readonly CliSkill[]> {
    const query = conversationId
      ? `?conversationId=${encodeURIComponent(conversationId)}`
      : '';
    return this.request<readonly CliSkill[]>(
      'GET',
      `/v1/cli/extensions/skills${query}`,
    );
  }

  setCliSkillEnabled(
    id: string,
    input: CoreSetEnabledInput,
  ): Promise<CliSkill> {
    return this.request<CliSkill>(
      'PUT',
      `/v1/cli/extensions/skills/${encodeURIComponent(id)}/enabled`,
      input,
      { retryOnTransportError: false },
    );
  }

  listCliSkillHub(q?: string): Promise<CliSkillHubCatalog> {
    const query = q ? `?q=${encodeURIComponent(q)}` : '';
    return this.request<CliSkillHubCatalog>(
      'GET',
      `/v1/cli/extensions/skills/hub${query}`,
    );
  }

  previewCliSkill(input: CoreSkillPreviewInput): Promise<CliSkillPreview> {
    return this.request<CliSkillPreview>(
      'POST',
      '/v1/cli/extensions/skills/preview',
      input,
      {
        retryOnTransportError: false,
      },
    );
  }

  installCliSkill(input: CoreSkillInstallInput): Promise<CliSkill> {
    return this.request<CliSkill>(
      'POST',
      '/v1/cli/extensions/skills/install',
      input,
      {
        retryOnTransportError: false,
      },
    );
  }

  listCliCronDefinitions(
    query?: CliCronPageQuery,
  ): Promise<CliCronPage<CliCronDefinition>> {
    const params = new URLSearchParams();
    if (query?.cursor) params.set('cursor', query.cursor);
    if (query?.limit !== undefined) params.set('limit', String(query.limit));
    const qs = params.toString();
    return this.request<CliCronPage<CliCronDefinition>>(
      'GET',
      `/v1/cli/bridges/cron/definitions${qs ? `?${qs}` : ''}`,
    );
  }

  getCliCronDefinition(cronId: string): Promise<CliCronDefinition> {
    return this.request<CliCronDefinition>(
      'GET',
      `/v1/cli/bridges/cron/definitions/${encodeURIComponent(cronId)}`,
    );
  }

  createCliCronDefinition(input: CliCronInput): Promise<CliCronDefinition> {
    return this.request<CliCronDefinition>(
      'POST',
      '/v1/cli/bridges/cron/definitions',
      input,
      {
        retryOnTransportError: false,
      },
    );
  }

  updateCliCronDefinition(
    cronId: string,
    input: Partial<CliCronInput>,
  ): Promise<CliCronDefinition> {
    return this.request<CliCronDefinition>(
      'PATCH',
      `/v1/cli/bridges/cron/definitions/${encodeURIComponent(cronId)}`,
      input,
      { retryOnTransportError: false },
    );
  }

  deleteCliCronDefinition(cronId: string): Promise<void> {
    return this.request<void>(
      'DELETE',
      `/v1/cli/bridges/cron/definitions/${encodeURIComponent(cronId)}`,
      undefined,
      { retryOnTransportError: false },
    );
  }

  setCliCronEnabled(
    cronId: string,
    input: CoreSetEnabledInput,
  ): Promise<CliCronDefinition> {
    return this.request<CliCronDefinition>(
      'PUT',
      `/v1/cli/bridges/cron/definitions/${encodeURIComponent(cronId)}/enabled`,
      input,
      { retryOnTransportError: false },
    );
  }

  triggerCliCronRun(
    cronId: string,
    input: CoreTriggerCronRunInput,
  ): Promise<CliCronRun> {
    return this.request<CliCronRun>(
      'POST',
      `/v1/cli/bridges/cron/definitions/${encodeURIComponent(cronId)}/run`,
      input,
      { retryOnTransportError: false },
    );
  }

  listCliCronRuns(
    cronId: string,
    query?: CliCronPageQuery,
  ): Promise<CliCronPage<CliCronRun>> {
    const params = new URLSearchParams();
    if (query?.cursor) params.set('cursor', query.cursor);
    if (query?.limit !== undefined) params.set('limit', String(query.limit));
    const qs = params.toString();
    return this.request<CliCronPage<CliCronRun>>(
      'GET',
      `/v1/cli/bridges/cron/definitions/${encodeURIComponent(cronId)}/runs${qs ? `?${qs}` : ''}`,
    );
  }

  listCliHooks(query: {
    readonly scope: CliHookScope;
    readonly folderId?: string;
  }): Promise<CliHookList> {
    const params = new URLSearchParams();
    params.set('scope', query.scope);
    if (query.folderId) params.set('folderId', query.folderId);
    return this.request<CliHookList>(
      'GET',
      `/v1/cli/bridges/hooks?${params.toString()}`,
    );
  }

  getCliHookEditMeta(query: {
    readonly scope: CliHookScope;
    readonly folderId?: string;
    readonly hookId?: string;
  }): Promise<CoreHookEditMeta> {
    const params = new URLSearchParams();
    params.set('scope', query.scope);
    if (query.folderId) params.set('folderId', query.folderId);
    if (query.hookId) params.set('hookId', query.hookId);
    return this.request<CoreHookEditMeta>(
      'GET',
      `/v1/cli/bridges/hooks/edit-meta?${params.toString()}`,
    );
  }

  createCliHook(
    input: CoreHookCreateInput,
  ): Promise<CliHookList & { readonly hookId: string }> {
    return this.request<CliHookList & { readonly hookId: string }>(
      'POST',
      '/v1/cli/bridges/hooks',
      input,
      { retryOnTransportError: false },
    );
  }

  updateCliHook(
    hookId: string,
    input: CoreHookUpdateInput,
  ): Promise<CliHookList & { readonly hookId: string }> {
    return this.request<CliHookList & { readonly hookId: string }>(
      'PUT',
      `/v1/cli/bridges/hooks/${encodeURIComponent(hookId)}`,
      input,
      { retryOnTransportError: false },
    );
  }

  deleteCliHook(
    hookId: string,
    input: CoreHookDeleteInput,
  ): Promise<CliHookList> {
    return this.request<CliHookList>(
      'DELETE',
      `/v1/cli/bridges/hooks/${encodeURIComponent(hookId)}`,
      input,
      { retryOnTransportError: false },
    );
  }

  setCliHookEnabled(
    hookId: string,
    input: CoreHookToggleInput,
  ): Promise<CliHookList> {
    return this.request<CliHookList>(
      'PUT',
      `/v1/cli/bridges/hooks/${encodeURIComponent(hookId)}/enabled`,
      input,
      { retryOnTransportError: false },
    );
  }

  setCliHookScopeEnabled(
    input: CoreHookScopeToggleInput,
  ): Promise<CliHookList> {
    return this.request<CliHookList>(
      'PUT',
      '/v1/cli/bridges/hooks/scope/enabled',
      input,
      { retryOnTransportError: false },
    );
  }

  getCliSessionDiff(
    id: ConversationId,
    messageId?: string,
  ): Promise<CliSessionDiff> {
    const query = messageId
      ? `?messageId=${encodeURIComponent(messageId)}`
      : '';
    return this.request<CliSessionDiff>(
      'GET',
      `/v1/cli/bridges/diff/conversations/${encodeURIComponent(id)}${query}`,
    );
  }

  getCliTurnDiff(
    id: ConversationId,
    selector: CliTurnDiffSelector,
  ): Promise<CliTurnDiff> {
    return this.request<CliTurnDiff>(
      'POST',
      `/v1/cli/bridges/diff/conversations/${encodeURIComponent(id)}/turn`,
      selector,
    );
  }

  revertCliTurnDiff(
    id: ConversationId,
    input: CoreTurnDiffMutationInput,
  ): Promise<CliTurnDiffMutationResult> {
    return this.request<CliTurnDiffMutationResult>(
      'POST',
      `/v1/cli/bridges/diff/conversations/${encodeURIComponent(id)}/revert`,
      input,
      { retryOnTransportError: false },
    );
  }

  reapplyCliTurnDiff(
    id: ConversationId,
    input: CoreTurnDiffMutationInput,
  ): Promise<CliTurnDiffMutationResult> {
    return this.request<CliTurnDiffMutationResult>(
      'POST',
      `/v1/cli/bridges/diff/conversations/${encodeURIComponent(id)}/reapply`,
      input,
      { retryOnTransportError: false },
    );
  }

  getCliMemoryConfig(): Promise<CliMemoryState> {
    return this.request<CliMemoryState>('GET', '/v1/cli/bridges/memory/config');
  }

  updateCliMemoryConfig(change: CliMemoryChange): Promise<CliMemoryState> {
    return this.request<CliMemoryState>(
      'PUT',
      '/v1/cli/bridges/memory/config',
      change,
      {
        retryOnTransportError: false,
      },
    );
  }

  getCliUserMemory(): Promise<CliMemoryProfile> {
    return this.request<CliMemoryProfile>('GET', '/v1/cli/bridges/memory/user');
  }

  writeCliUserMemory(
    input: CoreWriteMemoryProfileInput,
  ): Promise<CliMemoryProfile> {
    return this.request<CliMemoryProfile>(
      'PUT',
      '/v1/cli/bridges/memory/user',
      input,
      {
        retryOnTransportError: false,
      },
    );
  }

  getCliAgentMemory(role: CliMemoryRole): Promise<CliMemoryProfile> {
    return this.request<CliMemoryProfile>(
      'GET',
      `/v1/cli/bridges/memory/agents/${encodeURIComponent(role)}`,
    );
  }

  writeCliAgentMemory(
    role: CliMemoryRole,
    input: CoreWriteMemoryProfileInput,
  ): Promise<CliMemoryProfile> {
    return this.request<CliMemoryProfile>(
      'PUT',
      `/v1/cli/bridges/memory/agents/${encodeURIComponent(role)}`,
      input,
      { retryOnTransportError: false },
    );
  }

  listCliMemoryTopics(role: CliMemoryRole): Promise<readonly CliMemoryTopic[]> {
    return this.request<readonly CliMemoryTopic[]>(
      'GET',
      `/v1/cli/bridges/memory/agents/${encodeURIComponent(role)}/topics`,
    );
  }

  getCliMemoryTopic(
    role: CliMemoryRole,
    topicId: string,
  ): Promise<CliMemoryTopicDetail> {
    return this.request<CliMemoryTopicDetail>(
      'GET',
      `/v1/cli/bridges/memory/agents/${encodeURIComponent(role)}/topics/${encodeURIComponent(topicId)}`,
    );
  }

  deleteCliMemoryTopic(role: CliMemoryRole, topicId: string): Promise<void> {
    return this.request<void>(
      'DELETE',
      `/v1/cli/bridges/memory/agents/${encodeURIComponent(role)}/topics/${encodeURIComponent(topicId)}`,
      undefined,
      { retryOnTransportError: false },
    );
  }

  listCliSandboxViolations(): Promise<readonly CliSandboxViolation[]> {
    return this.request<readonly CliSandboxViolation[]>(
      'GET',
      '/v1/cli/bridges/sandbox/violations',
    );
  }

  replyPermission(id: string, input: PermissionResponse): Promise<void> {
    return this.request<void>(
      'POST',
      `/v1/permissions/${encodeURIComponent(id)}`,
      input,
    );
  }

  answerQuestions(id: string, input: QuestionResponse): Promise<void> {
    return this.request<void>(
      'POST',
      `/v1/questions/${encodeURIComponent(id)}`,
      input,
    );
  }

  listTasks(): Promise<readonly Task[]> {
    return this.request<readonly Task[]>('GET', '/v1/tasks');
  }

  listLibrary(): Promise<readonly LibraryItem[]> {
    return this.request<readonly LibraryItem[]>('GET', '/v1/library');
  }

  openArtifact(
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ): Promise<
    | {
        readonly mode: 'miniapp';
        readonly artifactId: string;
        readonly appId: string;
        readonly title: string;
        readonly kind?: import('@tiny-bunny/shared-contract').ArtifactKind;
        readonly spaceId?: string;
        readonly spaceName?: string;
        readonly attachment?: AttachmentRef;
      }
    | {
        readonly mode: 'link';
        readonly artifactId: string;
        readonly url: string;
        readonly title: string;
      }
    | {
        readonly mode: 'system';
        readonly artifactId: string;
        readonly title: string;
        readonly authorized: true;
        readonly hostPath?: string;
      }
  > {
    const shouldResolveSystemPath = mode === undefined || mode === 'system';
    return this.request(
      'POST',
      `/v1/artifacts/${encodeURIComponent(artifactId)}/open`,
      {
        ...(mode ? { mode } : {}),
        ...(shouldResolveSystemPath ? { resolveSystemPath: true } : {}),
      },
    );
  }

  searchHistory(q: string): Promise<readonly HistoryEntry[]> {
    return this.request<readonly HistoryEntry[]>(
      'GET',
      `/v1/history/search?q=${encodeURIComponent(q)}`,
    );
  }

  async queryHistory(
    q: string,
    options?: HistorySearchOptions,
  ): Promise<HistorySearchPage> {
    const params = new URLSearchParams();
    params.set('q', q);
    if (options?.scope) params.set('scope', options.scope);
    if (options?.source) {
      params.set(
        'source',
        options.source.kind === 'bunny'
          ? 'bunny'
          : `miniapp:${options.source.appId}`,
      );
    }
    if (options?.appId) params.set('appId', options.appId);
    if (options?.sessionId) params.set('sessionId', options.sessionId);
    if (options?.segmentId) params.set('segmentId', options.segmentId);
    if (options?.projectId) params.set('projectId', options.projectId);
    if (options?.taskId) params.set('taskId', options.taskId);
    if (options?.role) params.set('role', options.role);
    if (options?.entryKind) params.set('entryKind', options.entryKind);
    if (options?.terminationReason)
      params.set('terminationReason', options.terminationReason);
    if (options?.since) params.set('since', options.since);
    if (options?.until) params.set('until', options.until);
    if (typeof options?.hasArtifacts === 'boolean') {
      params.set('hasArtifacts', String(options.hasArtifacts));
    }
    if (options?.cursor) params.set('cursor', options.cursor);
    if (typeof options?.limit === 'number' && Number.isFinite(options.limit)) {
      params.set('limit', String(Math.floor(options.limit)));
    }
    try {
      return await this.request<HistorySearchPage>(
        'GET',
        `/v1/history/query?${params.toString()}`,
      );
    } catch (err) {
      // Graceful backward compatibility when attached to an older Core daemon without `/v1/history/query`.
      if (err instanceof CoreHttpError && err.statusCode === 404) {
        const isDefaultWorkspaceOnly =
          options?.projectId?.trim() === '__default__';
        const hasAdvancedFilters = Boolean(
          (options?.scope && options.scope !== 'all') ||
            options?.source ||
            options?.appId ||
            options?.sessionId ||
            options?.segmentId ||
            (options?.projectId && !isDefaultWorkspaceOnly) ||
            options?.taskId ||
            options?.role ||
            options?.entryKind ||
            options?.terminationReason ||
            options?.since ||
            options?.until ||
            options?.hasArtifacts !== undefined ||
            options?.cursor,
        );
        if (!hasAdvancedFilters) {
          const legacyItems = await this.searchHistory(q);
          const filtered = isDefaultWorkspaceOnly
            ? legacyItems.filter((item) => !item.projectId)
            : legacyItems;
          const limit =
            typeof options?.limit === 'number' &&
            Number.isFinite(options.limit) &&
            options.limit > 0
              ? Math.floor(options.limit)
              : undefined;
          const items =
            limit !== undefined ? filtered.slice(0, limit) : filtered;
          return {
            items,
            hasMore: items.length < filtered.length,
            totalMatched: filtered.length,
          };
        }
        throw new Error(
          '当前连接的 Core 服务版本较旧，不支持历史范围筛选或分页，请重启应用以更新 Core 服务。',
        );
      }
      throw err;
    }
  }

  async locateHistoryEntry(
    entryId: string,
    contextRadius?: number,
  ): Promise<HistoryEntryContext | null> {
    const suffix =
      typeof contextRadius === 'number' && Number.isFinite(contextRadius)
        ? `?radius=${encodeURIComponent(String(Math.floor(contextRadius)))}`
        : '';
    try {
      return await this.request<HistoryEntryContext>(
        'GET',
        `/v1/history/entries/${encodeURIComponent(entryId)}/context${suffix}`,
      );
    } catch (err) {
      if (err instanceof CoreHttpError && err.statusCode === 404) {
        if (/^Route not found:\s*GET\s+/iu.test(err.message)) {
          throw new Error(
            '当前连接的 Core 服务版本较旧，不支持历史前后文定位，请重启应用以更新 Core 服务。',
          );
        }
        return null;
      }
      throw err;
    }
  }

  deleteHistoryEntry(entryId: string): Promise<{ readonly deleted: number }> {
    return this.request<{ readonly deleted: number }>(
      'DELETE',
      `/v1/history/entries/${encodeURIComponent(entryId)}`,
    );
  }

  markNoticeRead(noticeId: string): Promise<void> {
    return this.request<void>(
      'POST',
      `/v1/notices/${encodeURIComponent(noticeId)}/read`,
      {},
    );
  }

  readMessages(sessionId: string): Promise<readonly ChatMessage[]> {
    return this.request<readonly ChatMessage[]>(
      'GET',
      `/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
    );
  }

  listMiniApps(): Promise<readonly MiniApp[]> {
    return this.request<readonly MiniApp[]>('GET', '/v1/miniapps');
  }

  getMiniAppDetail(appId: string): Promise<DetailState> {
    return this.request<DetailState>(
      'GET',
      `/v1/miniapps/${encodeURIComponent(appId)}/detail`,
    );
  }

  updateMiniAppPlugins(
    appId: string,
    pluginIds: readonly string[],
  ): Promise<void> {
    return this.request<void>(
      'PUT',
      `/v1/miniapps/${encodeURIComponent(appId)}/plugins`,
      { pluginIds },
    );
  }

  async openMiniApp(
    appId: string,
    options?: { readonly artifactId?: string },
  ): Promise<string> {
    const body = options?.artifactId?.trim()
      ? { artifactId: options.artifactId.trim() }
      : {};
    const result = await this.request<MiniAppOpenResponse>(
      'POST',
      `/v1/miniapps/${encodeURIComponent(appId)}/open`,
      body,
    );
    const token = result?.viewToken?.trim() ?? '';
    if (token) {
      this.miniAppViewTokens.set(appId, token);
    }
    return token;
  }

  /**
   * Main-process-only one-time redemption of `viewToken` into MiniApp launch coordinates
   * (origin, port, generation, loopback credential header, surface.window).
   */
  async redeemMiniAppLaunch(
    appId: string,
    viewToken: string,
  ): Promise<MiniAppLaunchCoordinates> {
    const trimmed = viewToken.trim();
    if (!trimmed) {
      throw new Error(
        `Missing viewToken when redeeming MiniApp launch for "${appId}".`,
      );
    }
    const coords = await this.request<MiniAppLaunchCoordinates>(
      'POST',
      `/v1/miniapps/${encodeURIComponent(appId)}/launch`,
      { viewToken: trimmed },
    );
    if (this.miniAppViewTokens.get(appId) === trimmed) {
      this.miniAppViewTokens.delete(appId);
    }
    return coords;
  }

  /**
   * Main-process-only bridge call to Core (`message.append`, `window.*`, `agent.*`).
   */
  callMiniAppBridge<Result = unknown>(
    appId: string,
    call: MiniAppCall,
  ): Promise<Result> {
    return this.request<Result>(
      'POST',
      `/v1/miniapps/${encodeURIComponent(appId)}/bridge`,
      call,
    );
  }

  private buildAgentQueryString(query?: MiniAppAgentSessionQuery): string {
    if (!query) return '';
    const params = new URLSearchParams();
    if (query.generation) params.set('generation', query.generation);
    if (query.hostSessionId) params.set('hostSessionId', query.hostSessionId);
    if (query.inChat !== undefined) params.set('inChat', query.inChat);
    if (query.sessionId !== undefined) params.set('sessionId', query.sessionId);
    const encoded = params.toString();
    return encoded ? `?${encoded}` : '';
  }

  private async streamMiniAppAgentPost(
    routePath: string,
    body: unknown,
    onEvent?: (event: MiniAppAgentRunEvent) => void,
    signal?: AbortSignal,
  ): Promise<MiniAppAgentRunResult> {
    if (signal?.aborted) {
      throw new CoreHttpError(409, 'cancelled', 'REQUEST_CANCELLED');
    }
    const payload = JSON.stringify(body);
    let descriptor = await this.ensureDescriptor();
    const first = await this.rawStreamMiniAppAgentPost(
      descriptor,
      routePath,
      payload,
      onEvent,
      signal,
    );
    if (first.ok) {
      return first.result;
    }
    if (first.invalidateDescriptor) {
      this.invalidateDescriptor(descriptor);
    }
    if (!first.retryableStaleDescriptor || this.stopping || signal?.aborted) {
      throw first.error;
    }
    descriptor = await this.ensureDescriptor();
    if (signal?.aborted) {
      throw new CoreHttpError(409, 'cancelled', 'REQUEST_CANCELLED');
    }
    const second = await this.rawStreamMiniAppAgentPost(
      descriptor,
      routePath,
      payload,
      onEvent,
      signal,
    );
    if (second.ok) {
      return second.result;
    }
    if (second.invalidateDescriptor) {
      this.invalidateDescriptor(descriptor);
    }
    throw second.error;
  }

  private rawStreamMiniAppAgentPost(
    descriptor: CoreIpcDescriptor,
    routePath: string,
    payload: string,
    onEvent?: (event: MiniAppAgentRunEvent) => void,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly result: MiniAppAgentRunResult }
    | {
        readonly ok: false;
        readonly error: Error;
        readonly retryableStaleDescriptor: boolean;
        readonly invalidateDescriptor: boolean;
      }
  > {
    return new Promise((resolve) => {
      let settled = false;
      let headersReceived = false;
      let terminalReceived = false;
      const finishOk = (result: MiniAppAgentRunResult) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve({ ok: true, result });
      };
      const finishError = (
        error: Error,
        retryableStaleDescriptor = false,
        invalidateDescriptor = retryableStaleDescriptor,
      ) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve({
          ok: false,
          error,
          retryableStaleDescriptor,
          invalidateDescriptor,
        });
      };

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: descriptor.port,
          path: routePath,
          method: 'POST',
          agent: false,
          headers: {
            Authorization: `Bearer ${descriptor.ownerToken}`,
            Accept: 'text/event-stream, application/json',
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(payload),
            Host: `127.0.0.1:${descriptor.port}`,
          },
        },
        (res) => {
          headersReceived = true;
          const status = res.statusCode ?? 0;
          const contentType = String(
            res.headers['content-type'] ?? '',
          ).toLowerCase();

          if (
            status < 200 ||
            status >= 300 ||
            !contentType.includes('text/event-stream')
          ) {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8').trim();
              if (status >= 200 && status < 300 && text) {
                try {
                  finishOk(JSON.parse(text) as MiniAppAgentRunResult);
                  return;
                } catch {
                  finishError(
                    new CoreHttpError(
                      502,
                      'result_unknown',
                      'AGENT_OUTCOME_UNKNOWN',
                    ),
                  );
                  return;
                }
              }
              const parsedError = parseCoreHttpErrorBody(
                text,
                text || res.statusMessage || `HTTP ${status}`,
              );
              finishError(
                new CoreHttpError(
                  status,
                  parsedError.detail,
                  parsedError.errorCode,
                  {
                    retryable: parsedError.retryable,
                    reason: parsedError.reason,
                  },
                ),
                status === 401,
              );
            });
            res.on('error', (error) => finishError(error));
            return;
          }

          let buffer = '';
          let dataLines: string[] = [];

          const flushFrame = () => {
            if (dataLines.length === 0) return;
            const rawData = dataLines.join('\n').trim();
            dataLines = [];
            if (!rawData) return;
            let frame: MiniAppAgentStreamFrame;
            try {
              frame = JSON.parse(rawData) as MiniAppAgentStreamFrame;
            } catch {
              return;
            }
            if (!frame || typeof frame !== 'object') return;
            if (frame.type === 'event') {
              try {
                onEvent?.(frame.event);
              } catch {
                // Isolate event callback errors.
              }
              return;
            }
            if (frame.type === 'result') {
              terminalReceived = true;
              finishOk(frame.result);
              return;
            }
            if (frame.type === 'error') {
              terminalReceived = true;
              const pageCode = frame.error?.code || 'result_unknown';
              const nodeCode = frame.error?.nodeCode;
              finishError(
                new CoreHttpError(500, pageCode, nodeCode ?? pageCode, {
                  retryable:
                    pageCode === 'result_unknown'
                      ? false
                      : frame.error?.retryable,
                  reason: frame.error?.reason,
                }),
              );
            }
          };

          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            if (settled) return;
            buffer += chunk.replace(/\r\n/g, '\n');
            let idx = buffer.indexOf('\n');
            while (idx !== -1) {
              const line = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 1);
              if (line === '') {
                flushFrame();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
              idx = buffer.indexOf('\n');
            }
          });

          res.on('end', () => {
            flushFrame();
            if (!terminalReceived && !settled) {
              finishError(
                signal?.aborted
                  ? new CoreHttpError(409, 'cancelled', 'REQUEST_CANCELLED')
                  : new CoreHttpError(
                      502,
                      'result_unknown',
                      'AGENT_OUTCOME_UNKNOWN',
                    ),
              );
            }
          });
          res.on('error', () => {
            finishError(
              signal?.aborted
                ? new CoreHttpError(409, 'cancelled', 'REQUEST_CANCELLED')
                : new CoreHttpError(
                    502,
                    'result_unknown',
                    'AGENT_OUTCOME_UNKNOWN',
                  ),
            );
          });
        },
      );

      const onAbort = () => {
        try {
          req.destroy();
        } catch {
          // Ignore destroy error.
        }
        finishError(new CoreHttpError(409, 'cancelled', 'REQUEST_CANCELLED'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('error', (reqError) => {
        if (signal?.aborted) {
          finishError(new CoreHttpError(409, 'cancelled', 'REQUEST_CANCELLED'));
          return;
        }
        const transportError = isRetryableTransportError(reqError);
        // Only retry non-idempotent streaming POST on ECONNREFUSED (TCP connection never accepted);
        // ECONNRESET/EPIPE may occur after Core received the body, so invalidate descriptor without retrying.
        finishError(
          new CoreHttpError(503, 'runtime_unavailable', 'AGENT_UNAVAILABLE'),
          !headersReceived && isConnectionRefusedError(reqError),
          transportError,
        );
      });
      req.write(payload);
      req.end();
    });
  }

  streamMiniAppAgentRun(
    appId: string,
    input: MiniAppAgentRunGatewayRequest,
    onEvent?: (event: MiniAppAgentRunEvent) => void,
    signal?: AbortSignal,
  ): Promise<MiniAppAgentRunResult> {
    return this.streamMiniAppAgentPost(
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/run`,
      input,
      onEvent,
      signal,
    );
  }

  streamMiniAppAgentAnswer(
    appId: string,
    input: MiniAppAgentAnswerGatewayRequest,
    onEvent?: (event: MiniAppAgentRunEvent) => void,
    signal?: AbortSignal,
  ): Promise<MiniAppAgentRunResult> {
    return this.streamMiniAppAgentPost(
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/answer`,
      input,
      onEvent,
      signal,
    );
  }

  replyMiniAppAgent(
    appId: string,
    input: MiniAppAgentReplyGatewayRequest,
  ): Promise<void> {
    return this.request<void>(
      'POST',
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/reply`,
      input,
    );
  }

  cancelMiniAppAgent(
    appId: string,
    input: MiniAppAgentCancelGatewayRequest,
  ): Promise<void> {
    return this.request<void>(
      'POST',
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/cancel`,
      input,
    );
  }

  openMiniAppAgentSession(
    appId: string,
    input: MiniAppAgentOpenGatewayRequest,
  ): Promise<void> {
    return this.request<void>(
      'POST',
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/open`,
      input,
    );
  }

  createMiniAppAgentSession(
    appId: string,
    input: MiniAppAgentCreateGatewayRequest,
  ): Promise<MiniAppAgentCreateResult> {
    return this.request<MiniAppAgentCreateResult>(
      'POST',
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/create`,
      input,
    );
  }

  getMiniAppAgentModels(
    appId: string,
    query?: MiniAppAgentContextQuery,
  ): Promise<MiniAppAgentModels> {
    return this.request<MiniAppAgentModels>(
      'GET',
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/models${this.buildAgentQueryString(query)}`,
    );
  }

  getMiniAppAgentAgents(
    appId: string,
    query?: MiniAppAgentContextQuery,
  ): Promise<MiniAppAgentAgents> {
    return this.request<MiniAppAgentAgents>(
      'GET',
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/agents${this.buildAgentQueryString(query)}`,
    );
  }

  getMiniAppAgentSession(
    appId: string,
    query?: MiniAppAgentSessionQuery,
  ): Promise<MiniAppAgentSessionInfo> {
    return this.request<MiniAppAgentSessionInfo>(
      'GET',
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/session${this.buildAgentQueryString(query)}`,
    );
  }

  getMiniAppAgentSessions(
    appId: string,
    query?: MiniAppAgentContextQuery,
  ): Promise<MiniAppAgentSessionsResult> {
    return this.request<MiniAppAgentSessionsResult>(
      'GET',
      `/v1/miniapps/${encodeURIComponent(appId)}/agent/sessions${this.buildAgentQueryString(query)}`,
    );
  }

  async stopMiniApp(appId: string): Promise<void> {
    this.miniAppViewTokens.delete(appId);
    await this.request<void>(
      'POST',
      `/v1/miniapps/${encodeURIComponent(appId)}/stop`,
      {},
    );
  }

  getSettings(): Promise<Settings> {
    return this.request<Settings>('GET', '/v1/settings');
  }

  updateSettings(change: SettingsChange): Promise<Settings> {
    return this.request<Settings>('PUT', '/v1/settings', change);
  }

  grantFolder(input: FolderGrantInput): Promise<Settings> {
    return this.request<Settings>('POST', '/v1/folders/grants', input);
  }

  // Unified Workers, External Adapters & 8-Dim Concurrency (M-S3)
  listWorkerProfiles(): Promise<CoreWorkerProfilesResponse> {
    return this.request<CoreWorkerProfilesResponse>(
      'GET',
      '/v1/workers/profiles',
    );
  }

  updateWorkerProfiles(
    input: CoreWorkerProfilesUpdateInput,
  ): Promise<CoreWorkerProfilesResponse> {
    return this.request<CoreWorkerProfilesResponse>(
      'PUT',
      '/v1/workers/profiles',
      input,
    );
  }

  getWorkerOccupancy(): Promise<CoreWorkerOccupancyResponse> {
    return this.request<CoreWorkerOccupancyResponse>(
      'GET',
      '/v1/workers/occupancy',
    );
  }

  getWorkerConcurrency(): Promise<CoreWorkerConcurrencyResponse> {
    return this.request<CoreWorkerConcurrencyResponse>(
      'GET',
      '/v1/workers/concurrency',
    );
  }

  updateWorkerConcurrency(
    input: CoreWorkerConcurrencyUpdateInput,
  ): Promise<CoreWorkerConcurrencyResponse> {
    return this.request<CoreWorkerConcurrencyResponse>(
      'PUT',
      '/v1/workers/concurrency',
      input,
    );
  }

  async listWorkerAdapters(): Promise<readonly ExternalWorkerProbePublic[]> {
    const raw = await this.request<CoreWorkerAdaptersResponse>(
      'GET',
      '/v1/workers/adapters',
    );
    const items = Array.isArray(raw?.adapters) ? raw.adapters : [];
    const sanitized: ExternalWorkerProbePublic[] = [];
    for (const item of items) {
      const safe = sanitizePublicExternalWorkerProbe(item);
      if (safe) sanitized.push(safe);
    }
    return sanitized;
  }

  async listRetainedWorktrees(): Promise<readonly RetainedWorktreeRecord[]> {
    const raw = await this.request<CoreRetainedWorktreesResponse>(
      'GET',
      '/v1/workers/retained-worktrees',
    );
    return Array.isArray(raw?.worktrees) ? raw.worktrees : [];
  }

  async cleanupRetainedWorktree(
    id: string,
    options?: CoreRetainedWorktreeCleanupInput,
  ): Promise<CoreRetainedWorktreeCleanupResult> {
    const safeId = assertSafePathSegment(id, 'worktreeId');
    return this.request<CoreRetainedWorktreeCleanupResult>(
      'POST',
      `/v1/workers/retained-worktrees/${encodeURIComponent(safeId)}/cleanup`,
      options ?? {},
    );
  }

  // Swarm v2 Orchestration & Decision Inbox (M-S3)
  listSwarms(): Promise<readonly SwarmSummary[]> {
    return this.request<readonly SwarmSummary[]>('GET', '/v1/swarms');
  }

  startSwarm(input: SwarmStartInput): Promise<SwarmSnapshot> {
    return this.request<SwarmSnapshot>('POST', '/v1/swarms', input);
  }

  async getSwarm(id: string): Promise<SwarmSnapshot> {
    const safeId = assertSafePathSegment(id, 'swarmId');
    return this.request<SwarmSnapshot>(
      'GET',
      `/v1/swarms/${encodeURIComponent(safeId)}`,
    );
  }

  async listSwarmMessages(
    id: string,
    query?: SwarmMessagesQuery,
  ): Promise<readonly SwarmMessage[]> {
    const safeId = assertSafePathSegment(id, 'swarmId');
    const params = new URLSearchParams();
    if (query?.since !== undefined) {
      params.set('since', String(query.since));
    }
    if (query?.limit !== undefined) {
      params.set('limit', String(query.limit));
    }
    const qs = params.toString();
    return this.request<readonly SwarmMessage[]>(
      'GET',
      `/v1/swarms/${encodeURIComponent(safeId)}/messages${qs ? `?${qs}` : ''}`,
    );
  }

  async postSwarmMessage(
    id: string,
    input: SwarmPostMessageInput,
  ): Promise<SwarmMessage> {
    const safeId = assertSafePathSegment(id, 'swarmId');
    return this.request<SwarmMessage>(
      'POST',
      `/v1/swarms/${encodeURIComponent(safeId)}/messages`,
      input,
    );
  }

  async stopSwarm(id: string): Promise<SwarmSnapshot> {
    const safeId = assertSafePathSegment(id, 'swarmId');
    return this.request<SwarmSnapshot>(
      'POST',
      `/v1/swarms/${encodeURIComponent(safeId)}/stop`,
      {},
    );
  }

  async finishSwarm(id: string, summary?: string): Promise<SwarmSnapshot> {
    const safeId = assertSafePathSegment(id, 'swarmId');
    return this.request<SwarmSnapshot>(
      'POST',
      `/v1/swarms/${encodeURIComponent(safeId)}/finish`,
      summary !== undefined ? { summary } : {},
    );
  }

  async stopSwarmMember(
    swarmId: string,
    memberId: string,
  ): Promise<SwarmMemberRecord> {
    const safeSwarmId = assertSafePathSegment(swarmId, 'swarmId');
    const safeMemberId = assertSafePathSegment(memberId, 'memberId');
    return this.request<SwarmMemberRecord>(
      'POST',
      `/v1/swarms/${encodeURIComponent(safeSwarmId)}/members/${encodeURIComponent(safeMemberId)}/stop`,
      {},
    );
  }

  async killSwarmMember(
    swarmId: string,
    memberId: string,
  ): Promise<SwarmSnapshot> {
    const safeSwarmId = assertSafePathSegment(swarmId, 'swarmId');
    const safeMemberId = assertSafePathSegment(memberId, 'memberId');
    return this.request<SwarmSnapshot>(
      'POST',
      `/v1/swarms/${encodeURIComponent(safeSwarmId)}/members/${encodeURIComponent(safeMemberId)}/kill`,
      {},
    );
  }

  async deleteSwarm(
    id: string,
    options?: { readonly force?: boolean },
  ): Promise<SwarmDeleteResult> {
    const safeId = assertSafePathSegment(id, 'swarmId');
    const qs = options?.force ? '?force=true' : '';
    return this.request<SwarmDeleteResult>(
      'DELETE',
      `/v1/swarms/${encodeURIComponent(safeId)}${qs}`,
    );
  }

  async listSwarmDecisions(
    id: string,
    options?: { readonly pendingOnly?: boolean },
  ): Promise<readonly SwarmDecisionRecord[]> {
    const safeId = assertSafePathSegment(id, 'swarmId');
    const qs = options?.pendingOnly ? '?pendingOnly=true' : '';
    return this.request<readonly SwarmDecisionRecord[]>(
      'GET',
      `/v1/swarms/${encodeURIComponent(safeId)}/decisions${qs}`,
    );
  }

  async replySwarmDecision(
    swarmId: string,
    decisionId: string,
    reply: PermissionReply,
  ): Promise<SwarmDecisionRecord> {
    const safeSwarmId = assertSafePathSegment(swarmId, 'swarmId');
    const safeDecisionId = assertSafePathSegment(decisionId, 'decisionId');
    return this.request<SwarmDecisionRecord>(
      'POST',
      `/v1/swarms/${encodeURIComponent(safeSwarmId)}/decisions/${encodeURIComponent(safeDecisionId)}`,
      { reply },
    );
  }

  private subscribeSseStream(options: SseStreamOptions): () => void {
    let closed = false;
    let currentReq: http.ClientRequest | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let backoffMs = 400;

    let isReconnect = false;

    const scheduleReconnect = () => {
      if (closed || this.stopping || reconnectTimer) return;
      isReconnect = true;
      const wait = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 5_000);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, wait);
    };

    const connect = async () => {
      if (closed || this.stopping) return;
      let descriptor: CoreIpcDescriptor;
      try {
        descriptor = await this.ensureDescriptor(isReconnect);
      } catch (error) {
        options.onDescriptorError?.();
        options.onError?.(
          error instanceof Error ? error : new Error(String(error)),
        );
        scheduleReconnect();
        return;
      }
      if (closed || this.stopping) return;

      options.onBeforeRequest?.(descriptor);

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: descriptor.port,
          path: options.buildPath(),
          method: 'GET',
          agent: false,
          headers: {
            Authorization: `Bearer ${descriptor.ownerToken}`,
            Accept: 'text/event-stream',
            'Cache-Control': 'no-cache',
            Host: `127.0.0.1:${descriptor.port}`,
          },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            if (res.statusCode === 401) {
              this.invalidateDescriptor(descriptor);
            }
            options.onHttpErrorStatus?.(res.statusCode);
            options.onError?.(
              new CoreHttpError(
                res.statusCode ?? 0,
                `${options.httpErrorPrefix} ${res.statusCode}`,
              ),
            );
            scheduleReconnect();
            return;
          }

          backoffMs = 400;
          options.onConnected?.(descriptor, () => closed);
          let buffer = '';
          let dataLines: string[] = [];

          const flushFrame = () => {
            if (dataLines.length === 0) return;
            const rawData = dataLines.join('\n').trim();
            dataLines = [];
            if (!rawData) return;
            try {
              const parsed: unknown = JSON.parse(rawData);
              options.onFrame(parsed);
            } catch {
              // Ignore malformed frames or heartbeats.
            }
          };

          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            if (closed) return;
            buffer += chunk.replace(/\r\n/g, '\n');
            let newlineIdx = buffer.indexOf('\n');
            while (newlineIdx !== -1) {
              const line = buffer.slice(0, newlineIdx);
              buffer = buffer.slice(newlineIdx + 1);
              if (line === '') {
                flushFrame();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
              newlineIdx = buffer.indexOf('\n');
            }
          });

          res.on('end', () => {
            flushFrame();
            if (!closed && !this.stopping) {
              options.onDisconnect?.();
              scheduleReconnect();
            }
          });
          res.on('error', (error) => {
            if (!closed && !this.stopping) {
              if (isConnectionRefusedError(error)) {
                this.invalidateDescriptor(descriptor);
              }
              options.onDisconnect?.();
              options.onError?.(error);
              scheduleReconnect();
            }
          });
        },
      );

      currentReq = req;
      req.on('error', (error) => {
        if (!closed && !this.stopping) {
          if (isConnectionRefusedError(error)) {
            this.invalidateDescriptor(descriptor);
          }
          options.onDisconnect?.();
          options.onError?.(error);
          scheduleReconnect();
        }
      });
      req.end();
    };

    const handle: ActiveSubscription = {
      close: () => {
        if (closed) return;
        closed = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
        if (currentReq) {
          try {
            currentReq.destroy();
          } catch {
            // Ignore stream abort errors.
          }
          currentReq = undefined;
        }
        this.activeSubscriptions.delete(handle);
      },
    };

    this.activeSubscriptions.add(handle);
    void connect();
    return () => handle.close();
  }

  /**
   * Opens an authenticated SSE stream (`GET /v1/events?afterCursor=...`) in Electron Main
   * and forwards parsed `CoreEvent` records to the caller. Automatically reconnects from
   * the latest applied durable cursor if the connection drops while active, and notifies
   * callers via `onResyncRequired` on HTTP 409/410 or Core instance changes.
   */
  subscribeEvents(
    options: EventSubscription,
    onEvent: (event: CoreEvent) => void,
    callbacksOrOnError?: ((error: Error) => void) | SubscribeEventsCallbacks,
  ): () => void {
    const callbacks: SubscribeEventsCallbacks =
      typeof callbacksOrOnError === 'function'
        ? { onError: callbacksOrOnError }
        : (callbacksOrOnError ?? {});
    let lastCursor = options.afterCursor;
    let connectedInstanceKey: string | undefined;
    let pendingInstanceChangeResync: CoreResyncRequiredEvent | undefined;

    const notifyResyncRequired = (signal: CoreResyncRequiredEvent): void => {
      try {
        callbacks.onResyncRequired?.(signal);
      } catch {
        // Ignore observer errors so SSE lifecycle cleanup remains intact.
      }
    };

    return this.subscribeSseStream({
      buildPath: () => {
        const query = lastCursor
          ? `?afterCursor=${encodeURIComponent(lastCursor)}`
          : '';
        return `/v1/events${query}`;
      },
      httpErrorPrefix: 'SSE returned HTTP',
      onError: callbacks.onError,
      onBeforeRequest: (descriptor) => {
        const instanceKey = `${descriptor.pid}:${descriptor.port}:${descriptor.ownerToken}`;
        if (connectedInstanceKey && connectedInstanceKey !== instanceKey) {
          const prevCursor =
            lastCursor ?? pendingInstanceChangeResync?.lastCursor;
          // Core restarted or switched instances; discard stale cursor and require authoritative snapshot resync.
          lastCursor = undefined;
          pendingInstanceChangeResync = {
            type: 'resync-required',
            reason: 'core-instance-changed',
            at: new Date().toISOString(),
            ...(prevCursor ? { lastCursor: prevCursor } : {}),
          };
        }
        connectedInstanceKey = instanceKey;
      },
      onHttpErrorStatus: (statusCode) => {
        if (statusCode === 409 || statusCode === 410) {
          const prevCursor = lastCursor;
          // Cursor epoch mismatched, overflowed, ahead, or evicted; resume from live edge on next retry
          // and signal the caller to fetch an authoritative /v1/snapshot.
          lastCursor = undefined;
          pendingInstanceChangeResync = undefined;
          notifyResyncRequired({
            type: 'resync-required',
            reason:
              statusCode === 410 ? 'cursor-expired' : 'cursor-resync-required',
            at: new Date().toISOString(),
            statusCode,
            ...(prevCursor ? { lastCursor: prevCursor } : {}),
          });
        }
      },
      onConnected: (_descriptor, isClosed) => {
        if (pendingInstanceChangeResync && !isClosed()) {
          const signal = pendingInstanceChangeResync;
          pendingInstanceChangeResync = undefined;
          notifyResyncRequired(signal);
        }
      },
      onFrame: (parsed) => {
        const event = parsed as CoreEvent;
        if (
          event &&
          typeof event === 'object' &&
          typeof event.type === 'string'
        ) {
          if (
            !EPHEMERAL_CORE_EVENT_TYPES.has(event.type) &&
            typeof event.cursor === 'string' &&
            event.cursor.length > 0
          ) {
            lastCursor = event.cursor;
          }
          onEvent(event);
        }
      },
    });
  }

  /**
   * Opens an authenticated SSE stream (`GET /v1/conversations/:id/queue/events`) in Electron Main
   * and forwards parsed `ConversationQueueEvent` records to the caller.
   */
  subscribeQueue(
    conversationId: ConversationId,
    options: EventSubscription,
    onEvent: (event: ConversationQueueEvent) => void,
    onError?: (error: Error) => void,
  ): () => void {
    let lastCursor = options.afterCursor;
    let connectedInstanceKey: string | undefined;
    let needsAuthoritativeSync = true;
    let syncSeq = 0;
    let connectionLiveEventSeq = 0;
    const encodedConversationId = encodeURIComponent(conversationId);

    const syncAuthoritativeQueue = async (
      descriptor: CoreIpcDescriptor,
      seq: number,
      startLiveEventSeq: number,
      isClosed: () => boolean,
    ) => {
      try {
        const queue = await this.rawJsonRequest<ConversationQueue>(
          descriptor,
          'GET',
          `/v1/conversations/${encodedConversationId}/queue`,
        );
        if (
          isClosed() ||
          this.stopping ||
          seq !== syncSeq ||
          connectionLiveEventSeq !== startLiveEventSeq
        ) {
          return;
        }
        if (queue && typeof queue === 'object') {
          onEvent({
            type: 'queue.changed',
            cursor: '',
            at: new Date().toISOString(),
            queue,
          });
        }
      } catch (error) {
        if (!isClosed() && !this.stopping && seq === syncSeq) {
          needsAuthoritativeSync = true;
          onError?.(error instanceof Error ? error : new Error(String(error)));
        }
      }
    };

    return this.subscribeSseStream({
      buildPath: () => {
        const query = lastCursor
          ? `?afterCursor=${encodeURIComponent(lastCursor)}`
          : '';
        return `/v1/conversations/${encodedConversationId}/queue/events${query}`;
      },
      httpErrorPrefix: 'Queue SSE returned HTTP',
      onError,
      onDescriptorError: () => {
        needsAuthoritativeSync = true;
      },
      onBeforeRequest: (descriptor) => {
        const instanceKey = `${descriptor.pid}:${descriptor.port}:${descriptor.ownerToken}`;
        if (connectedInstanceKey && connectedInstanceKey !== instanceKey) {
          // Core restarted or switched instances; discard stale cursor and force full snapshot resync.
          lastCursor = undefined;
          needsAuthoritativeSync = true;
        }
        connectedInstanceKey = instanceKey;
      },
      onHttpErrorStatus: (statusCode) => {
        if (statusCode === 401) {
          needsAuthoritativeSync = true;
        } else if (statusCode === 409 || statusCode === 410) {
          lastCursor = undefined;
          needsAuthoritativeSync = true;
        }
      },
      onConnected: (descriptor, isClosed) => {
        if (needsAuthoritativeSync || !lastCursor) {
          needsAuthoritativeSync = false;
          const seq = ++syncSeq;
          void syncAuthoritativeQueue(
            descriptor,
            seq,
            connectionLiveEventSeq,
            isClosed,
          );
        }
      },
      onFrame: (parsed) => {
        const event = parsed as ConversationQueueEvent;
        if (
          event &&
          typeof event === 'object' &&
          event.type === 'queue.changed' &&
          typeof event.cursor === 'string' &&
          event.queue &&
          typeof event.queue === 'object'
        ) {
          connectionLiveEventSeq += 1;
          lastCursor = event.cursor;
          onEvent(event);
        }
      },
      onDisconnect: () => {
        if (!lastCursor) needsAuthoritativeSync = true;
      },
    });
  }

  /**
   * Main-process-only SSE stream for MiniApp Presenter open/close and generation-rotation signals.
   * NEVER forward these signals (which may carry one-time `viewToken`s) to the Shell UI Renderer.
   */
  subscribeMiniAppSignals(
    onSignal: (signal: MiniAppPresenterSignal) => void,
    onError?: (error: Error) => void,
  ): () => void {
    return this.subscribeSseStream({
      buildPath: () => '/v1/miniapps/signals',
      httpErrorPrefix: 'MiniApp signals SSE returned HTTP',
      onError,
      onFrame: (parsed) => {
        const signal = parsed as MiniAppPresenterSignal;
        if (
          signal &&
          typeof signal === 'object' &&
          typeof signal.kind === 'string' &&
          typeof signal.appId === 'string'
        ) {
          onSignal(signal);
        }
      },
    });
  }

  /**
   * Gracefully shuts down the Core sidecar when the user explicitly exits the app
   * from the system tray (never called when merely closing the Shell window).
   */
  async stop(options?: {
    readonly platform?: NodeJS.Platform;
    readonly totalBudgetMs?: number;
    readonly shutdownWaitMs?: number;
    readonly sigtermDelayMs?: number;
    readonly finalWaitMs?: number;
    readonly processTreeDeps?: ProcessTreeSignalDeps;
  }): Promise<void> {
    this.stopping = true;
    for (const sub of [...this.activeSubscriptions]) {
      sub.close();
    }
    this.miniAppViewTokens.clear();

    const descriptor = this.descriptor;
    const child = this.child;
    const owned = this.ownedSidecar;
    this.child = undefined;
    this.descriptor = undefined;
    this.ownedSidecar = false;
    this.emitStatus();

    // Never terminate an externally managed Core daemon that this Electron instance did not spawn.
    if (!owned) {
      return;
    }

    const stopStartedAt = performance.now();
    let shutdownRequestSucceeded = false;
    if (descriptor) {
      try {
        await this.rawJsonRequest(
          descriptor,
          'POST',
          '/v1/shutdown',
          {},
          SHUTDOWN_REQUEST_TIMEOUT_MS,
        );
        shutdownRequestSucceeded = true;
      } catch {
        // Core may already be stopping or unreachable; fall back to process-tree termination below.
      }
    }

    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    const platform =
      options?.platform ??
      options?.processTreeDeps?.platform ??
      process.platform;
    const processTreeDeps: ProcessTreeSignalDeps | undefined =
      options?.processTreeDeps || options?.platform
        ? { ...options?.processTreeDeps, platform }
        : undefined;

    // Account for time already spent awaiting POST /v1/shutdown using a monotonic clock
    // so total stop() duration stays strictly under shutdownCoreWithTimeout's 8,000ms ceiling.
    const totalBudgetMs = options?.totalBudgetMs ?? SHUTDOWN_TOTAL_BUDGET_MS;
    const elapsedMs = Math.max(0, performance.now() - stopStartedAt);
    const remainingBudgetMs = Math.max(0, totalBudgetMs - elapsedMs);
    const requestedFinalWaitMs = options?.finalWaitMs ?? SHUTDOWN_FINAL_WAIT_MS;
    const effectiveFinalWaitMs = Math.max(
      1,
      Math.min(requestedFinalWaitMs, remainingBudgetMs),
    );
    const requestedShutdownWaitMs = options?.shutdownWaitMs ?? SHUTDOWN_WAIT_MS;
    const effectiveShutdownWaitMs = Math.max(
      0,
      Math.min(
        requestedShutdownWaitMs,
        remainingBudgetMs - effectiveFinalWaitMs,
      ),
    );
    const sigtermDelayMs = options?.sigtermDelayMs ?? SHUTDOWN_SIGTERM_DELAY_MS;

    let forcedTermination = false;

    const exited = await new Promise<boolean>((resolve) => {
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let finalTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (didExit: boolean) => {
        if (settled) return;
        settled = true;
        if (graceTimer) clearTimeout(graceTimer);
        if (killTimer) clearTimeout(killTimer);
        if (finalTimer) clearTimeout(finalTimer);
        child.removeListener('exit', onExit);
        resolve(didExit);
      };
      const onExit = () => finish(true);

      child.once('exit', onExit);

      const startForcedTermination = () => {
        if (settled) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          finish(true);
          return;
        }
        forcedTermination = true;
        const alignedDeps: ProcessTreeSignalDeps = {
          ...processTreeDeps,
          platform,
          taskkillTimeoutMs: computeTaskkillTimeoutMs(
            effectiveFinalWaitMs,
            processTreeDeps?.taskkillTimeoutMs,
          ),
        };
        const startedAt = performance.now();
        finalTimer = setTimeout(() => {
          finish(child.exitCode !== null || child.signalCode !== null);
        }, effectiveFinalWaitMs);

        void terminateProcessTree(child, alignedDeps).finally(() => {
          if (settled) return;
          if (child.exitCode !== null || child.signalCode !== null) {
            finish(true);
            return;
          }
          if (performance.now() - startedAt >= effectiveFinalWaitMs) {
            finish(false);
          }
        });
      };

      if (!shutdownRequestSucceeded || effectiveShutdownWaitMs <= 0) {
        // /v1/shutdown failed, no descriptor was available, or the grace budget is exhausted;
        // terminate the process tree immediately.
        startForcedTermination();
        return;
      }

      // On POSIX, send SIGTERM to the process group after a brief grace window if Core
      // hasn't exited yet. On Windows, skip SIGTERM because Node.js maps it to
      // TerminateProcess, which would hard-kill Core before workers.close() and ipc.json cleanup.
      if (platform !== 'win32' && sigtermDelayMs < effectiveShutdownWaitMs) {
        graceTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            signalPosixProcessTree(child, 'SIGTERM', processTreeDeps);
          }
        }, sigtermDelayMs);
      }

      killTimer = setTimeout(() => {
        startForcedTermination();
      }, effectiveShutdownWaitMs);
    });

    if (
      forcedTermination &&
      exited &&
      descriptor &&
      (!child.pid || descriptor.pid === child.pid)
    ) {
      removeIpcDescriptorIfOwned(
        this.ipcPath,
        descriptor.pid,
        descriptor.ownerToken,
      );
    }

    if (!exited) {
      throw new Error(
        `Owned Tiny Bunny Core child (pid=${child.pid ?? 'unknown'}) did not exit after SIGKILL.`,
      );
    }
  }
}
