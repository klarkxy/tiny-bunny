import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type {
  CoreWorkerAdaptersResponse,
  CoreWorkerProfilesResponse,
} from '@tiny-bunny/core-contract';
import type {
  DecisionCard,
  ExternalWorkerProbePublic,
  ModelSettings,
  Settings,
  WorkerConcurrencyConfig,
  WorkerOccupancySnapshot,
  WorkerProfile,
  WorkerSettings,
} from '@tiny-bunny/shared-contract';
import {
  canonicalizePathWithExistingAncestor,
  enforceZeroTelemetryEnvironment,
  isSameOrSubpath,
  resolveIsolatedDataDir,
} from './data-dir.js';
import { createTinyBunnyRuntimeHost } from './runtime-host.js';
import type { RunnableCliModelCatalog } from './server/cli-account-service.js';
import { countActiveNativeOccupancyTasks } from './server/core-state.js';
import { startCoreServer } from './server/http-server.js';
import { SettingsStore } from './server/settings-store.js';
import { HttpError } from './server/validation.js';
import {
  BUILTIN_DEFAULT_PROFILE_IDS,
  type BuiltinPiCliServiceLike,
  BuiltinPiWorkerDriver,
  computeRequiredConcurrencyBuckets,
  createDefaultWorkerConcurrencyConfig,
  createDefaultWorkerSettings,
  defaultIsPidAlive,
  type ExternalAgentAdapter,
  ExternalAgentWorkerDriver,
  findEnclosingGitRepoRoot,
  inspectGitWorkspace,
  parseLinuxProcStatStartTicks,
  resolveSafeWorktreeBaseRoot,
  resolveWindowsSafeCommand,
  sanitizeSlug,
  sanitizeStoredWorkerSettings,
  toPublicExternalWorkerProbe,
  unpackCmdShim,
  unpackPs1Shim,
  validateWorkerConcurrencyConfig,
  validateWorkerSettings,
  WindowsSafeProcessManager,
  WorkerConcurrencyScheduler,
  WorkerProfileRegistry,
  WorkerRouter,
  WorkspaceManager,
} from './workers/index.js';

interface RawHttpResult {
  readonly status: number;
  readonly body: string;
  json<T = unknown>(): T;
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (
      options.body !== undefined &&
      !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')
    ) {
      headers['Content-Length'] = String(
        Buffer.byteLength(options.body, 'utf8'),
      );
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body,
            json<T = unknown>(): T {
              return JSON.parse(body) as T;
            },
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function authHeaders(token: string, port: number): Record<string, string> {
  return {
    Host: `127.0.0.1:${port}`,
    Origin: `http://127.0.0.1:${port}`,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

const HOST_ISOLATION_ENV_KEYS = [
  'MINIMAX_DATA_DIR',
  'TINY_BUNNY_DATA_DIR',
  'MINIMAX_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
] as const;

let isolatedGitConfigPath: string | undefined;

function buildCleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of HOST_ISOLATION_ENV_KEYS) {
    delete env[key];
  }
  if (isolatedGitConfigPath) {
    env.GIT_CONFIG_GLOBAL = isolatedGitConfigPath;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function runGitChecked(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: buildCleanGitEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 40,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

function parsePorcelainWorktreePaths(porcelainOutput: string): string[] {
  const paths: string[] = [];
  for (const line of porcelainOutput.split(/\r?\n/u)) {
    if (line.startsWith('worktree ')) {
      paths.push(path.normalize(line.slice('worktree '.length).trim()));
    }
  }
  return paths;
}

function hasNormalizedPath(paths: readonly string[], target: string): boolean {
  const normTarget = path.normalize(target);
  return paths.some((candidate) =>
    process.platform === 'win32'
      ? candidate.toLowerCase() === normTarget.toLowerCase()
      : candidate === normTarget,
  );
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms: ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function createSampleCatalog(): RunnableCliModelCatalog {
  return {
    minimaxSource: 'minimax_api_key',
    minimaxReady: true,
    minimaxModels: ['MiniMax-M2.5', 'MiniMax-M2.7'],
    defaultModel: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
    providers: [
      {
        id: 'custom:openai',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        keyConfigured: true,
        models: ['gpt-5-mini', 'gpt-5-pro'],
      },
    ],
  };
}

function createSampleRoles(): ModelSettings {
  return {
    bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
    planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
    worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
    detail: { inheritWorker: true },
  };
}

async function testProfileRegistryAndAgentsMdSummary(): Promise<void> {
  let roles = createSampleRoles();
  let catalog = createSampleCatalog();
  const customFast: WorkerProfile = {
    id: 'fast-coder',
    name: 'Fast Coder <!-- inject -->',
    description: 'Low-cost fast edits `code`',
    enabled: true,
    roleHint: 'worker',
    costTier: 'low',
    strengths: ['edits', 'tests'],
    target: {
      kind: 'builtin',
      providerId: 'custom:openai',
      modelId: 'gpt-5-mini',
      access: 'read-write',
    },
  };
  const customExternal: WorkerProfile = {
    id: 'ext-agy',
    name: 'Antigravity ACP',
    enabled: true,
    roleHint: 'worker',
    costTier: 'medium',
    target: {
      kind: 'external',
      backendId: 'acp:agy',
      authMode: 'local-cli-session',
      access: 'read-write',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'host-interactive',
    },
  };
  const workerSettings: WorkerSettings = {
    ...createDefaultWorkerSettings(),
    customProfiles: [customFast, customExternal],
  };
  const probes = new Map<string, ExternalWorkerProbePublic>([
    [
      'acp:agy',
      {
        backendId: 'acp:agy',
        available: true,
        healthy: true,
        authStatus: 'ready',
        supportsDynamicModel: true,
        supportsEffort: true,
        checkedAt: new Date().toISOString(),
      },
    ],
  ]);

  const registry = new WorkerProfileRegistry({
    getModelRoles: () => roles,
    getWorkerSettings: () => workerSettings,
    getRunnableCliModelCatalog: () => catalog,
    getExternalAdapterProbe: (backendId) => probes.get(backendId),
  });

  const all = registry.listProfiles();
  assert.equal(all.length, 6, '4 built-in defaults + 2 custom profiles');
  const detailProfile = registry.getProfile(BUILTIN_DEFAULT_PROFILE_IDS.detail);
  assert.ok(detailProfile && detailProfile.target.kind === 'builtin');
  assert.equal(detailProfile.target.modelId, 'MiniMax-M2.5');

  // Verify non-inherited detail model projection.
  roles = {
    ...roles,
    detail: {
      inheritWorker: false,
      model: { providerId: 'custom:openai', modelId: 'gpt-5-mini' },
    },
  };
  const detailOverride = registry.getProfile(
    BUILTIN_DEFAULT_PROFILE_IDS.detail,
  );
  assert.ok(detailOverride && detailOverride.target.kind === 'builtin');
  assert.equal(detailOverride.target.providerId, 'custom:openai');
  assert.equal(detailOverride.target.modelId, 'gpt-5-mini');

  // Verify AGENTS.md summary sanitizes HTML comment markers & lists only healthy enabled profiles.
  const summary = registry.renderAgentsMdSummary();
  assert.ok(summary.includes('## Available Worker Profiles & Dynamic Routing'));
  assert.ok(summary.includes('`fast-coder`'));
  assert.ok(summary.includes('`ext-agy`'));
  assert.ok(
    !summary.includes('<!--'),
    'HTML comment delimiters must be stripped',
  );
  assert.ok(
    !summary.includes('-->'),
    'HTML comment delimiters must be stripped',
  );

  // Mark external probe unauthenticated -> drops from healthy list.
  probes.set('acp:agy', {
    backendId: 'acp:agy',
    available: true,
    healthy: true,
    authStatus: 'unauthenticated',
    supportsDynamicModel: true,
    supportsEffort: true,
    checkedAt: new Date().toISOString(),
  });
  assert.equal(registry.evaluateProfileHealth(customExternal).healthy, false);
  assert.ok(!registry.renderAgentsMdSummary().includes('`ext-agy`'));

  // Mark MiniMax unready -> builtin minimax profiles become unhealthy.
  catalog = { ...catalog, minimaxReady: false };
  const workerProfile = registry.getProfile(BUILTIN_DEFAULT_PROFILE_IDS.worker);
  assert.ok(workerProfile);
  assert.equal(registry.evaluateProfileHealth(workerProfile).healthy, false);
}

async function testWorkerRouterPoliciesAndCostTierGuard(): Promise<void> {
  const catalog = createSampleCatalog();
  const roles = createSampleRoles();
  const unhealthyLow: WorkerProfile = {
    id: 'low-unhealthy',
    name: 'Unhealthy Low',
    enabled: true,
    roleHint: 'worker',
    costTier: 'low',
    fallbackProfileIds: ['high-expensive', 'cycle-b', 'low-backup'],
    target: {
      kind: 'builtin',
      providerId: 'custom:missing',
      modelId: 'ghost-model',
    },
  };
  const cycleB: WorkerProfile = {
    id: 'cycle-b',
    name: 'Cycle Node',
    enabled: false,
    roleHint: 'worker',
    costTier: 'low',
    fallbackProfileIds: ['low-unhealthy'],
    target: {
      kind: 'builtin',
      providerId: 'minimax',
      modelId: 'MiniMax-M2.5',
    },
  };
  const highExpensive: WorkerProfile = {
    id: 'high-expensive',
    name: 'Expensive High',
    enabled: true,
    roleHint: 'planner',
    costTier: 'high',
    target: {
      kind: 'builtin',
      providerId: 'custom:openai',
      modelId: 'gpt-5-pro',
    },
  };
  const lowBackup: WorkerProfile = {
    id: 'low-backup',
    name: 'Low Backup',
    enabled: true,
    roleHint: 'worker',
    costTier: 'low',
    target: {
      kind: 'builtin',
      providerId: 'custom:openai',
      modelId: 'gpt-5-mini',
    },
  };
  const lowOnlyHighFallback: WorkerProfile = {
    id: 'low-only-high',
    name: 'Low Only High Fallback',
    enabled: true,
    roleHint: 'worker',
    costTier: 'low',
    fallbackProfileIds: ['high-expensive'],
    target: {
      kind: 'builtin',
      providerId: 'custom:missing',
      modelId: 'missing',
    },
  };

  let settings: WorkerSettings = {
    ...createDefaultWorkerSettings(),
    routingPolicy: {
      mode: 'profiles-only',
      autoFallback: false,
      allowCostTierUpgradeOnFallback: false,
    },
    customProfiles: [
      unhealthyLow,
      cycleB,
      highExpensive,
      lowBackup,
      lowOnlyHighFallback,
    ],
  };

  const registry = new WorkerProfileRegistry({
    getModelRoles: () => roles,
    getWorkerSettings: () => settings,
    getRunnableCliModelCatalog: () => catalog,
  });
  const router = new WorkerRouter({
    registry,
    getRoutingPolicy: () => settings.routingPolicy,
    getRunnableCliModelCatalog: () => catalog,
  });

  // 1. profiles-only forbids raw model overrides and hallucinated IDs with availableProfiles.
  const rawRejected = router.resolve({ model: 'custom:openai/gpt-5-mini' });
  assert.equal(rawRejected.ok, false);
  assert.equal(rawRejected.code, 'RAW_MODEL_OVERRIDE_FORBIDDEN');
  assert.ok(rawRejected.availableProfiles.length > 0);

  const hallucinated = router.resolve({ workerProfileId: 'nonexistent-ai' });
  assert.equal(hallucinated.ok, false);
  assert.equal(hallucinated.code, 'UNKNOWN_PROFILE');
  assert.ok(hallucinated.availableProfiles.some((p) => p.id === 'low-backup'));

  // 2. autoFallback=true: skips higher costTier ('high-expensive'), handles cycle ('cycle-b'), selects 'low-backup'.
  settings = {
    ...settings,
    routingPolicy: {
      mode: 'profiles-only',
      autoFallback: true,
      allowCostTierUpgradeOnFallback: false,
    },
  };
  const fallbackRes = router.resolve({ workerProfileId: 'low-unhealthy' });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.resolvedProfileId, 'low-backup');
  assert.equal(fallbackRes.fallbackFrom, 'low-unhealthy');
  assert.ok(
    fallbackRes.rejectedFallbacks?.some(
      (r) =>
        r.profileId === 'high-expensive' &&
        r.reason.includes('cost-tier upgrade'),
    ),
  );

  // Hallucinated ID STILL fails fast even when autoFallback=true.
  const hallucinatedWithFallback = router.resolve({
    workerProfileId: 'hallucinated-profile',
  });
  assert.equal(hallucinatedWithFallback.ok, false);
  assert.equal(hallucinatedWithFallback.code, 'UNKNOWN_PROFILE');

  // Low profile whose ONLY fallback is high-tier MUST fail unless allowCostTierUpgradeOnFallback=true.
  const blockedUpgrade = router.resolve({ workerProfileId: 'low-only-high' });
  assert.equal(blockedUpgrade.ok, false);
  assert.equal(blockedUpgrade.code, 'NO_HEALTHY_FALLBACK');

  settings = {
    ...settings,
    routingPolicy: {
      mode: 'profiles-only',
      autoFallback: true,
      allowCostTierUpgradeOnFallback: true,
    },
  };
  const optedInUpgrade = router.resolve({ workerProfileId: 'low-only-high' });
  assert.equal(optedInUpgrade.ok, true);
  assert.equal(optedInUpgrade.resolvedProfileId, 'high-expensive');
  assert.equal(optedInUpgrade.fallbackFrom, 'low-only-high');

  // 3. static-roles rejects dynamic overrides, allows default role resolution.
  settings = {
    ...settings,
    routingPolicy: { mode: 'static-roles', autoFallback: false },
  };
  const staticBlocked = router.resolve({ workerProfileId: 'low-backup' });
  assert.equal(staticBlocked.ok, false);
  assert.equal(staticBlocked.code, 'DYNAMIC_ROUTING_DISABLED');
  const staticOk = router.resolve({ roleHint: 'planner' });
  assert.equal(staticOk.ok, true);
  assert.equal(staticOk.resolvedProfileId, BUILTIN_DEFAULT_PROFILE_IDS.planner);

  // 4. profiles-and-allowlist validates allowlist, denylist, and runnable catalog.
  settings = {
    ...settings,
    routingPolicy: {
      mode: 'profiles-and-allowlist',
      autoFallback: false,
      modelAllowlist: ['custom:openai/gpt-5-mini', 'minimax/MiniMax-M2.7'],
      modelDenylist: ['minimax/MiniMax-M2.7'],
    },
  };
  const allowedAdHoc = router.resolve({
    model: 'custom:openai/gpt-5-mini',
    reasoningEffort: 'high',
    variant: 'concise',
  });
  assert.equal(allowedAdHoc.ok, true);
  assert.equal(
    allowedAdHoc.resolvedProfileId,
    'ad-hoc:custom:openai/gpt-5-mini',
  );
  assert.equal(allowedAdHoc.target.kind, 'builtin');
  assert.equal(allowedAdHoc.target.effort, 'high');
  assert.equal(allowedAdHoc.target.variant, 'concise');

  const deniedAdHoc = router.resolve({ model: 'minimax/MiniMax-M2.7' });
  assert.equal(deniedAdHoc.ok, false);
  assert.equal(deniedAdHoc.code, 'MODEL_DENIED');

  const unlistedAdHoc = router.resolve({ model: 'custom:openai/gpt-5-pro' });
  assert.equal(unlistedAdHoc.ok, false);
  assert.equal(unlistedAdHoc.code, 'MODEL_NOT_ALLOWLISTED');

  // 5. P1 regression: fail-closed modelAllowlist when omitted or empty [].
  settings = {
    ...settings,
    routingPolicy: {
      mode: 'profiles-and-allowlist',
      autoFallback: false,
      modelAllowlist: [],
    },
  };
  const emptyAllowlistRes = router.resolve({
    model: 'custom:openai/gpt-5-mini',
  });
  assert.equal(emptyAllowlistRes.ok, false);
  assert.equal(emptyAllowlistRes.code, 'MODEL_NOT_ALLOWLISTED');

  settings = {
    ...settings,
    routingPolicy: {
      mode: 'profiles-and-allowlist',
      autoFallback: false,
    },
  };
  const omittedAllowlistRes = router.resolve({
    model: 'custom:openai/gpt-5-mini',
  });
  assert.equal(omittedAllowlistRes.ok, false);
  assert.equal(omittedAllowlistRes.code, 'MODEL_NOT_ALLOWLISTED');

  // 6. P1 regression: external profile without target.model.providerId still honors modelDenylist
  //    AND deniedReason is preserved when autoFallback=true finds no eligible fallback.
  const extDeniedProfile: WorkerProfile = {
    id: 'ext-claude-no-provider',
    name: 'Claude External No Provider',
    enabled: true,
    roleHint: 'worker',
    costTier: 'low',
    fallbackProfileIds: [],
    target: {
      kind: 'external',
      backendId: 'native:claude-sdk',
      authMode: 'api-key',
      model: { modelId: 'claude-blocked-v1' },
      access: 'read',
      sandboxMode: 'read-only',
      approvalPolicy: 'read-only',
    },
  };
  const extRegistry = new WorkerProfileRegistry({
    getModelRoles: () => roles,
    getWorkerSettings: () => ({
      ...settings,
      customProfiles: [extDeniedProfile],
    }),
    getRunnableCliModelCatalog: () => catalog,
    getExternalAdapterProbe: () => ({
      backendId: 'native:claude-sdk',
      available: true,
      healthy: true,
      authStatus: 'ready',
      supportsDynamicModel: true,
      supportsEffort: true,
      checkedAt: new Date().toISOString(),
    }),
  });
  const extRouter = new WorkerRouter({
    registry: extRegistry,
    getRoutingPolicy: () => ({
      mode: 'profiles-only',
      autoFallback: true,
      modelDenylist: ['anthropic/claude-blocked-v1'],
    }),
    getRunnableCliModelCatalog: () => catalog,
  });
  const extDeniedRes = extRouter.resolve({
    workerProfileId: 'ext-claude-no-provider',
  });
  assert.equal(extDeniedRes.ok, false);
  assert.equal(extDeniedRes.code, 'NO_HEALTHY_FALLBACK');
  assert.ok(
    extDeniedRes.message.includes('routingPolicy.modelDenylist'),
    `Expected preserved denylist reason, got: ${extDeniedRes.message}`,
  );
}

async function testConcurrencySchedulerAll8Dimensions(
  scratchDir: string,
): Promise<void> {
  const nonGitDir = path.join(scratchDir, 'non-git-workspace');
  mkdirSync(nonGitDir, { recursive: true });

  const claudeTarget = {
    kind: 'external' as const,
    backendId: 'native:claude-sdk' as const,
    authMode: 'api-key' as const,
    model: { providerId: 'anthropic', modelId: 'claude-sonnet' },
    access: 'read-write' as const,
    sandboxMode: 'workspace-write' as const,
    approvalPolicy: 'host-interactive' as const,
  };
  const builtinTarget = {
    kind: 'builtin' as const,
    providerId: 'minimax',
    modelId: 'MiniMax-M2.5',
    authMode: 'api-key' as const,
  };

  // Verify all 8 bucket dimensions computed accurately.
  const all8Buckets = computeRequiredConcurrencyBuckets({
    profileId: 'ext-claude',
    target: claudeTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: false,
  });
  assert.equal(all8Buckets.length, 8);
  assert.ok(all8Buckets.includes('global'));
  assert.ok(all8Buckets.includes('backend:external-native'));
  assert.ok(all8Buckets.includes('adapter:native:claude-sdk'));
  assert.ok(all8Buckets.includes('provider:anthropic:api-key'));
  assert.ok(all8Buckets.includes('model:anthropic/claude-sonnet'));
  assert.ok(all8Buckets.includes('profile:ext-claude'));
  assert.ok(all8Buckets.includes('external-pool'));
  assert.ok(all8Buckets.some((b) => b.startsWith('workspace:')));

  // Workspace lock skipped for isolated Git worktrees and read-only tasks.
  const gitWorktreeBuckets = computeRequiredConcurrencyBuckets({
    profileId: 'ext-claude',
    target: claudeTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: true,
  });
  assert.ok(!gitWorktreeBuckets.some((b) => b.startsWith('workspace:')));

  const readOnlyBuckets = computeRequiredConcurrencyBuckets({
    profileId: 'ext-claude',
    target: claudeTarget,
    access: 'read',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: false,
  });
  assert.ok(!readOnlyBuckets.some((b) => b.startsWith('workspace:')));

  // Test atomic all-or-nothing + work-conserving scan + zero partial reservation.
  let virtualNow = 1_000_000;
  const scheduler = new WorkerConcurrencyScheduler({
    now: () => virtualNow,
    agingIntervalMs: 60_000,
    rateLimitBaseBackoffMs: 1_000,
    rateLimitMaxBackoffMs: 10_000,
    config: {
      ...createDefaultWorkerConcurrencyConfig(),
      globalMaxConcurrent: 3,
      adapterLimits: { 'native:claude-sdk': 1, 'acp:gemini': 2 },
      backendLimits: { builtin: 3, 'external-native': 2 },
      providerAuthLimits: {
        '*:local-cli-session': 1,
        'anthropic:api-key': 2,
        'minimax:api-key': 3,
      },
      modelLimits: { 'anthropic/claude-sonnet': 2 },
      profileLimits: { 'ext-claude': 2 },
      externalPoolMaxProcesses: 2,
    },
  });

  // Acquire slot 1 on native:claude-sdk.
  const r1 = scheduler.tryAcquireOrEnqueue({
    runId: 'run-1',
    profileId: 'ext-claude',
    target: claudeTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: true,
    waitingSlotPolicy: 'release-llm-keep-process',
  });
  assert.equal(r1.acquired, true);

  // Run 2 on native:claude-sdk must queue with blockedBy=['adapter:native:claude-sdk'] and ZERO partial reservation on global.
  const r2 = scheduler.tryAcquireOrEnqueue({
    runId: 'run-2',
    profileId: 'ext-claude',
    target: claudeTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: true,
  });
  assert.equal(r2.acquired, false);
  assert.equal(r2.queued, true);
  assert.equal(r2.queuePosition, 1);
  assert.deepEqual(r2.blockedBy, ['adapter:native:claude-sdk']);
  assert.equal(
    scheduler.getOccupancySnapshot().globalActive,
    1,
    'Blocked run must reserve 0 buckets atomically',
  );

  // Work-conserving: Run 3 on builtin skips past queued Run 2 and starts immediately!
  const r3 = scheduler.tryAcquireOrEnqueue({
    runId: 'run-3',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: true,
  });
  assert.equal(r3.acquired, true);
  assert.equal(scheduler.getOccupancySnapshot().globalActive, 2);

  // Cancel queued Run 2 cleanly.
  assert.equal(r2.cancel(), true);
  await assert.rejects(r2.wait, /cancelled/u);

  // Test 429 exponential backoff cooldown isolated to a single bucket.
  const cd1 = scheduler.recordRateLimit('provider:anthropic:api-key');
  assert.equal(cd1.cooldownUntilMs, virtualNow + 1_000);
  const cd2 = scheduler.recordRateLimit('provider:anthropic:api-key');
  assert.equal(cd2.cooldownUntilMs, virtualNow + 2_000);
  r1.lease.release(); // adapter:native:claude-sdk is now free, but provider:anthropic:api-key is in 2000ms cooldown!

  const r4 = scheduler.tryAcquireOrEnqueue({
    runId: 'run-4-cooled',
    profileId: 'ext-claude',
    target: claudeTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: true,
  });
  assert.equal(r4.acquired, false);
  assert.ok(r4.blockedBy.includes('provider:anthropic:api-key'));

  // Builtin minimax bucket is unaffected by Anthropic cooldown!
  const r5 = scheduler.tryAcquireOrEnqueue({
    runId: 'run-5-unaffected',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: true,
  });
  assert.equal(r5.acquired, true);

  // Advance virtual clock past cooldown and tick -> r4 acquires automatically!
  virtualNow += 2_500;
  scheduler.tick();
  const lease4 = await r4.wait;
  assert.equal(lease4.runId, 'run-4-cooled');

  // Test waitingSlotPolicy: 'release-llm-keep-process' + non-Git workspace write-lock!
  r3.lease.release();
  r5.lease.release();
  lease4.release();
  assert.equal(scheduler.getOccupancySnapshot().globalActive, 0);

  scheduler.updateConfig({ globalMaxConcurrent: 2 });
  const extWsRun = scheduler.tryAcquireOrEnqueue({
    runId: 'run-ext-ws',
    profileId: 'ext-claude',
    target: claudeTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: false,
    waitingSlotPolicy: 'release-llm-keep-process',
  });
  assert.equal(extWsRun.acquired, true);

  // Another writer on SAME non-Git dir is blocked by workspace:* lock (capacity 1).
  const sameWsRun = scheduler.tryAcquireOrEnqueue({
    runId: 'run-same-ws',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: false,
  });
  assert.equal(sameWsRun.acquired, false);
  assert.ok(sameWsRun.blockedBy.some((b) => b.startsWith('workspace:')));

  // Suspend extWsRun under 'release-llm-keep-process': global/provider/model freed, workspace & external-pool HELD!
  const releasedOnWait = extWsRun.lease.suspendForWaiting();
  assert.ok(releasedOnWait.includes('global'));
  assert.ok(releasedOnWait.includes('provider:anthropic:api-key'));
  assert.ok(!releasedOnWait.includes('external-pool'));
  assert.ok(!releasedOnWait.some((b) => b.startsWith('adapter:')));
  assert.ok(!releasedOnWait.some((b) => b.startsWith('workspace:')));
  const snapWhileWaiting = scheduler.getOccupancySnapshot();
  assert.equal(snapWhileWaiting.globalActive, 0);
  assert.equal(snapWhileWaiting.waitingCount, 1);
  assert.equal(
    snapWhileWaiting.buckets.find((b) => b.bucketKey === 'external-pool')
      ?.active,
    1,
  );
  // Same-workspace writer is STILL queued because workspace lock stayed held!
  assert.equal(snapWhileWaiting.queuedCount, 1);

  // Resume extWsRun -> reacquires global/LLM buckets cleanly.
  const reacquired = await extWsRun.lease.resumeFromWaiting();
  assert.ok(reacquired.includes('global'));
  assert.equal(scheduler.getOccupancySnapshot().globalActive, 1);

  // Release extWsRun -> same-workspace writer immediately acquires!
  extWsRun.lease.release();
  extWsRun.lease.release(); // idempotency check!
  const sameWsLease = await sameWsRun.wait;

  // Test waitingSlotPolicy: 'release-all'
  const releaseAllRun = scheduler.tryAcquireOrEnqueue({
    runId: 'run-release-all',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read-write',
    workspaceDir: nonGitDir,
    isIsolatedGitWorktree: true,
    waitingSlotPolicy: 'release-all',
  });
  assert.equal(releaseAllRun.acquired, true);
  const releasedAll = releaseAllRun.lease.suspendForWaiting();
  assert.ok(releasedAll.includes('global'));
  assert.equal(scheduler.getOccupancySnapshot().globalActive, 1); // only sameWsLease
  await releaseAllRun.lease.resumeFromWaiting();
  assert.equal(scheduler.getOccupancySnapshot().globalActive, 2);

  // Test waitingSlotPolicy: 'hold-all'
  sameWsLease.release();
  const holdAllRun = scheduler.tryAcquireOrEnqueue({
    runId: 'run-hold-all',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
    waitingSlotPolicy: 'hold-all',
  });
  assert.equal(holdAllRun.acquired, true);
  assert.deepEqual(holdAllRun.lease.suspendForWaiting(), []);
  assert.equal(scheduler.getOccupancySnapshot().globalActive, 2);
  assert.deepEqual(await holdAllRun.lease.resumeFromWaiting(), []);
  holdAllRun.lease.release();
  releaseAllRun.lease.release();

  // Test priority + 60s aging anti-starvation.
  scheduler.updateConfig({ globalMaxConcurrent: 1 });
  const blocker = scheduler.tryAcquireOrEnqueue({
    runId: 'blocker',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
  });
  assert.equal(blocker.acquired, true);

  const lowWaiter = scheduler.tryAcquireOrEnqueue({
    runId: 'low-aged',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
    priority: 'low',
  });
  assert.equal(lowWaiter.acquired, false);

  // Advance 185s -> low-aged gained +3 aging (effective priority 0 + 3 = 3), beating newly queued 'high' (2)!
  virtualNow += 185_000;
  const highWaiter = scheduler.tryAcquireOrEnqueue({
    runId: 'high-fresh',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
    priority: 'high',
  });
  assert.equal(highWaiter.acquired, false);

  const order: string[] = [];
  const lowDone = lowWaiter.wait.then((lease) => {
    order.push(lease.runId);
    lease.release();
  });
  const highDone = highWaiter.wait.then((lease) => {
    order.push(lease.runId);
    lease.release();
  });
  blocker.lease.release();
  await Promise.all([lowDone, highDone]);
  assert.deepEqual(
    order,
    ['low-aged', 'high-fresh'],
    '60s aging must prevent starvation of long-waiting low-priority runs',
  );

  // Test dynamic soft-drain resize (shrink never revokes active leases; grow wakes waiters).
  scheduler.updateConfig({ globalMaxConcurrent: 3 });
  const s1 = scheduler.tryAcquireOrEnqueue({
    runId: 'soft-1',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
  });
  const s2 = scheduler.tryAcquireOrEnqueue({
    runId: 'soft-2',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
  });
  const s3 = scheduler.tryAcquireOrEnqueue({
    runId: 'soft-3',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
  });
  assert.equal(s1.acquired, true);
  assert.equal(s2.acquired, true);
  assert.equal(s3.acquired, true);
  scheduler.updateConfig({ globalMaxConcurrent: 1 }); // Soft drain: all 3 stay active!
  assert.equal(scheduler.getOccupancySnapshot().globalActive, 3);
  const s4 = scheduler.tryAcquireOrEnqueue({
    runId: 'soft-4',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
  });
  assert.equal(s4.acquired, false);
  s1.lease.release();
  s2.lease.release();
  assert.equal(scheduler.getOccupancySnapshot().queuedCount, 1); // still 1 active == limit 1
  s3.lease.release();
  const leaseS4 = await s4.wait;
  leaseS4.release();

  // Test native active-assignment occupancy mirroring.
  scheduler.updateConfig({ globalMaxConcurrent: 2 });
  scheduler.setExternalOccupancy('native-bunny', { global: 2 });
  const mirroredBlocked = scheduler.tryAcquireOrEnqueue({
    runId: 'mirrored-blocked',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
  });
  assert.equal(mirroredBlocked.acquired, false);
  assert.equal(scheduler.getOccupancySnapshot().globalMirroredActive, 2);
  scheduler.setExternalOccupancy('native-bunny', {});
  const mirroredLease = await mirroredBlocked.wait;
  mirroredLease.release();

  // P1 regression: concurrent resumeFromWaiting() must reject duplicate calls & never leak slots.
  scheduler.updateConfig({ globalMaxConcurrent: 1 });
  const rLease = scheduler.tryAcquireOrEnqueue({
    runId: 'resume-dup-target',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
    waitingSlotPolicy: 'release-all',
  });
  assert.equal(rLease.acquired, true);
  rLease.lease.suspendForWaiting();
  const rBlocker = scheduler.tryAcquireOrEnqueue({
    runId: 'resume-dup-blocker',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
  });
  assert.equal(rBlocker.acquired, true);
  const firstResume = rLease.lease.resumeFromWaiting();
  await assert.rejects(
    rLease.lease.resumeFromWaiting(),
    /already has a resumeFromWaiting/u,
  );
  rBlocker.lease.release();
  await firstResume;
  assert.equal(scheduler.getOccupancySnapshot().globalActive, 1);
  rLease.lease.release();
  assert.equal(
    scheduler.getOccupancySnapshot().globalActive,
    0,
    'Concurrent resume rejection must leave 0 leaked slots',
  );

  // P1 regression: newcomer arriving after 429 cooldown expiry (before setTimeout fires) must NOT jump ahead of queued urgent waiter.
  scheduler.updateConfig({ globalMaxConcurrent: 1 });
  scheduler.recordRateLimit('provider:minimax:api-key', {
    retryAfterMs: 2_000,
  });
  const urgentQueued = scheduler.tryAcquireOrEnqueue({
    runId: 'urgent-after-429',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
    priority: 'urgent',
  });
  assert.equal(urgentQueued.acquired, false);
  // Advance virtual clock past cooldown WITHOUT calling tick() first!
  virtualNow += 2_500;
  const lowNewcomer = scheduler.tryAcquireOrEnqueue({
    runId: 'low-newcomer',
    profileId: 'builtin:worker',
    target: builtinTarget,
    access: 'read',
    priority: 'low',
  });
  assert.equal(
    lowNewcomer.acquired,
    false,
    'Low-priority newcomer must NOT jump ahead of already-queued urgent waiter after cooldown expires',
  );
  const urgentLease = await urgentQueued.wait;
  assert.equal(urgentLease.runId, 'urgent-after-429');
  urgentLease.release();
  const newcomerLease = await lowNewcomer.wait;
  newcomerLease.release();

  // Single source of truth for profile limit: registryOverride ?? profileLimits[id] ?? globalMaxConcurrent.
  scheduler.updateConfig({ globalMaxConcurrent: 4 });
  scheduler.setProfileConcurrencyOverrides({ 'custom-tight-profile': 1 });
  const overrideRun = scheduler.tryAcquireOrEnqueue({
    runId: 'override-limit-run',
    profileId: 'custom-tight-profile',
    target: builtinTarget,
    access: 'read',
  });
  assert.equal(overrideRun.acquired, true);
  const overrideBucket = scheduler
    .getOccupancySnapshot()
    .buckets.find((b) => b.bucketKey === 'profile:custom-tight-profile');
  assert.equal(overrideBucket?.limit, 1);
  overrideRun.lease.release();
  scheduler.setProfileConcurrencyOverrides({});

  scheduler.dispose();
}

async function testWorkspaceManagerHardening(dataDir: string): Promise<void> {
  const manager = new WorkspaceManager({ dataDir });
  const repoDir = path.join(dataDir, 'sample-git-repo');
  const nonGitDir = path.join(dataDir, 'sample-plain-dir');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(nonGitDir, { recursive: true });

  runGitChecked(repoDir, ['init']);
  runGitChecked(repoDir, ['config', 'user.email', 'verify@tiny-bunny.local']);
  runGitChecked(repoDir, ['config', 'user.name', 'Tiny Bunny Verify']);
  writeFileSync(path.join(repoDir, 'README.md'), '# hello\n', 'utf8');
  runGitChecked(repoDir, ['add', 'README.md']);
  runGitChecked(repoDir, ['commit', '-m', 'init']);

  // Non-Git directory rejected.
  await assert.rejects(
    () =>
      manager.createWorktree({
        ownerId: 'run-1',
        label: 'worker',
        sourcePath: nonGitDir,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'WORKSPACE_NOT_GIT',
  );

  // Path traversal tokens rejected.
  await assert.rejects(
    () =>
      manager.createWorktree({
        ownerId: '../escape',
        label: 'worker',
        sourcePath: repoDir,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'PATH_TRAVERSAL_REJECTED',
  );

  const created = await manager.createWorktree({
    ownerId: 'run-42',
    label: 'coder',
    sourcePath: repoDir,
  });
  assert.ok(existsSync(created.path));
  assert.ok(
    created.path
      .toLowerCase()
      .startsWith(manager.getWorktreeBaseRoot().toLowerCase()),
  );

  // Active owner cannot be cleaned up.
  await assert.rejects(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: created.path,
        sourcePath: repoDir,
        baseRevision: created.baseRevision,
        branch: created.branch,
        lifecycle: created.lifecycle,
        hasActiveOwner: true,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'WORKSPACE_IN_USE',
  );

  // Path traversal cleanup outside worktreeBaseRoot rejected!
  await assert.rejects(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: nonGitDir,
        sourcePath: repoDir,
        lifecycle: 'retained',
        hasActiveOwner: false,
        force: true,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'PATH_TRAVERSAL_REJECTED',
  );

  // Kill decoupled from directory deletion -> marks 'retained', keeps files on disk.
  const retained = manager.markOwnerTerminated(created);
  assert.equal(retained.lifecycle, 'retained');
  assert.ok(existsSync(retained.path));

  // Dirty file blocks non-force cleanup.
  writeFileSync(path.join(retained.path, 'wip.txt'), 'uncommitted\n', 'utf8');
  const dirtyStatus = await manager.inspectSafety({
    kind: 'share',
    path: retained.path,
    baseRevision: retained.baseRevision,
    lifecycle: retained.lifecycle,
    hasActiveOwner: false,
  });
  assert.equal(dirtyStatus.dirty, true);
  await assert.rejects(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: retained.path,
        sourcePath: repoDir,
        baseRevision: retained.baseRevision,
        branch: retained.branch,
        lifecycle: retained.lifecycle,
        hasActiveOwner: false,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
  );

  // Unmerged commit ALSO blocks non-force cleanup.
  runGitChecked(retained.path, ['add', 'wip.txt']);
  runGitChecked(retained.path, ['commit', '-m', 'worker wip']);
  const unmergedStatus = await manager.inspectSafety({
    kind: 'share',
    path: retained.path,
    baseRevision: retained.baseRevision,
    lifecycle: retained.lifecycle,
    hasActiveOwner: false,
  });
  assert.equal(unmergedStatus.dirty, false);
  assert.equal(unmergedStatus.unmergedCommits, 1);
  await assert.rejects(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: retained.path,
        sourcePath: repoDir,
        baseRevision: retained.baseRevision,
        branch: retained.branch,
        lifecycle: retained.lifecycle,
        hasActiveOwner: false,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
  );

  // Explicit force cleanup succeeds cleanly.
  const cleaned = await manager.cleanupWorktree({
    kind: 'share',
    path: retained.path,
    sourcePath: repoDir,
    baseRevision: retained.baseRevision,
    branch: retained.branch,
    lifecycle: retained.lifecycle,
    hasActiveOwner: false,
    force: true,
  });
  assert.equal(cleaned.removed, true);
  assert.equal(cleaned.lifecycle, 'cleaned');
  assert.equal(existsSync(retained.path), false);
  const pruned = await manager.pruneWorktrees(repoDir);
  assert.equal(pruned.pruned, true);

  // P1/P0 regression: unregistered broken dir fails closed with WORKSPACE_OWNERSHIP_MISMATCH,
  // and a real registered worktree with corrupted `.git` fails closed with WORKSPACE_HAS_UNMERGED_WORK.
  const corruptedDir = path.join(manager.getWorktreeBaseRoot(), 'wt-corrupt-1');
  mkdirSync(corruptedDir, { recursive: true });
  writeFileSync(
    path.join(corruptedDir, '.git'),
    'gitdir: /nonexistent/broken\n',
    'utf8',
  );
  const corruptSafety = await manager.inspectSafety({
    kind: 'share',
    path: corruptedDir,
    lifecycle: 'retained',
    hasActiveOwner: false,
  });
  assert.equal(corruptSafety.inspectionFailed, true);
  assert.equal(corruptSafety.dirty, true);
  await assert.rejects(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: corruptedDir,
        sourcePath: repoDir,
        lifecycle: 'retained',
        hasActiveOwner: false,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'WORKSPACE_OWNERSHIP_MISMATCH',
  );

  const corruptRegisteredWt = await manager.createWorktree({
    ownerId: 'corrupt-reg',
    label: 'coder',
    sourcePath: repoDir,
  });
  // Non-existent baseRevision causes git rev-list inspection failure -> must fail closed!
  await assert.rejects(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: corruptRegisteredWt.path,
        sourcePath: repoDir,
        baseRevision: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        branch: corruptRegisteredWt.branch,
        lifecycle: 'retained',
        hasActiveOwner: false,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
  );
  await manager.cleanupWorktree({
    kind: 'share',
    path: corruptRegisteredWt.path,
    sourcePath: repoDir,
    baseRevision: corruptRegisteredWt.baseRevision,
    branch: corruptRegisteredWt.branch,
    lifecycle: 'retained',
    hasActiveOwner: false,
    force: true,
  });
  rmSync(corruptedDir, { recursive: true, force: true });

  // P1 regression: refuse non-managed branches (`main`, flag-injection `--all`) and invalid baseRevision.
  await assert.rejects(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: retained.path,
        sourcePath: repoDir,
        branch: 'main',
        lifecycle: 'retained',
        hasActiveOwner: false,
        force: true,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'INVALID_WORKTREE_BRANCH',
  );
  await assert.rejects(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: retained.path,
        sourcePath: repoDir,
        branch: '--force',
        lifecycle: 'retained',
        hasActiveOwner: false,
        force: true,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'INVALID_WORKTREE_BRANCH',
  );
  await assert.rejects(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: retained.path,
        sourcePath: repoDir,
        baseRevision: '--all',
        lifecycle: 'retained',
        hasActiveOwner: false,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'INVALID_BASE_REVISION',
  );

  // WP-A1: default worktree root MUST be outside dataDir (not sharing a directory tree with ipc.json),
  // explicit worktreeBaseRoot inside dataDir MUST be rejected, and legacy `<dataDir>/worktrees` +
  // `.worktree-meta` MUST remain readable for inspectSafety & cleanupWorktree!
  const defaultBaseRoot = manager.getWorktreeBaseRoot();
  assert.equal(
    isSameOrSubpath(defaultBaseRoot, dataDir),
    false,
    `Default worktree base root "${defaultBaseRoot}" MUST be outside dataDir "${dataDir}"`,
  );
  assert.equal(
    isSameOrSubpath(created.path, dataDir),
    false,
    `Created worktree path "${created.path}" MUST NOT reside inside dataDir "${dataDir}"`,
  );
  assert.throws(
    () =>
      new WorkspaceManager({
        dataDir,
        worktreeBaseRoot: path.join(dataDir, 'nested-worktrees'),
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'FORBIDDEN_WORKTREE_ROOT',
    'Explicit worktreeBaseRoot inside dataDir must be rejected',
  );
  assert.throws(
    () =>
      new WorkspaceManager({
        dataDir,
        worktreeBaseRoot: 'relative-worktrees',
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'FORBIDDEN_WORKTREE_ROOT',
    'Relative explicit worktreeBaseRoot must be rejected',
  );
  assert.throws(
    () =>
      validateWorkerSettings({
        ...createDefaultWorkerSettings(),
        worktreeRoot: 'relative-worktrees',
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'VALIDATION_ERROR',
    'Relative workers.worktreeRoot must be rejected by validateWorkerSettings',
  );
  const sanitizedRelWorktreeRoot = sanitizeStoredWorkerSettings({
    ...createDefaultWorkerSettings(),
    worktreeRoot: 'relative-worktrees',
  });
  assert.equal(
    sanitizedRelWorktreeRoot.worktreeRoot,
    undefined,
    'sanitizeStoredWorkerSettings must drop relative workers.worktreeRoot',
  );

  // Backward-compatible legacy `<dataDir>/worktrees/.worktree-meta` lookup & cleanup
  const legacyRootDir = path.join(dataDir, 'legacy-wt-compat');
  const legacyDataDir = path.join(legacyRootDir, 'core-data');
  const legacyRepoDir = path.join(legacyRootDir, 'repo');
  mkdirSync(legacyDataDir, { recursive: true });
  mkdirSync(legacyRepoDir, { recursive: true });
  runGitChecked(legacyRepoDir, ['init']);
  runGitChecked(legacyRepoDir, [
    'config',
    'user.email',
    'verify@tiny-bunny.local',
  ]);
  runGitChecked(legacyRepoDir, ['config', 'user.name', 'Tiny Bunny Verify']);
  writeFileSync(path.join(legacyRepoDir, 'README.md'), 'legacy init\n', 'utf8');
  runGitChecked(legacyRepoDir, ['add', 'README.md']);
  runGitChecked(legacyRepoDir, ['commit', '-m', 'legacy init']);
  const legacyBaseRev = runGitChecked(legacyRepoDir, ['rev-parse', 'HEAD']);

  const legacyWorktreesDir = path.join(legacyDataDir, 'worktrees');
  const legacyWtPath = path.join(legacyWorktreesDir, 'wt-legacy-worker');
  const legacyBranch = 'worker/legacy/worker';
  mkdirSync(legacyWorktreesDir, { recursive: true });
  runGitChecked(legacyRepoDir, [
    'worktree',
    'add',
    '-b',
    legacyBranch,
    legacyWtPath,
    legacyBaseRev,
  ]);
  const resolvedLegacyWtPath =
    canonicalizePathWithExistingAncestor(legacyWtPath);
  const resolvedLegacyRepoRoot =
    canonicalizePathWithExistingAncestor(legacyRepoDir);
  const normalizedForHash =
    process.platform === 'win32'
      ? path.normalize(resolvedLegacyWtPath).toLowerCase()
      : path.normalize(resolvedLegacyWtPath);
  const metaHash = createHash('sha256')
    .update(normalizedForHash)
    .digest('hex')
    .slice(0, 24);
  const legacyMetaDir = path.join(legacyWorktreesDir, '.worktree-meta');
  mkdirSync(legacyMetaDir, { recursive: true });
  const legacyMetaFile = path.join(legacyMetaDir, `${metaHash}.json`);
  writeFileSync(
    legacyMetaFile,
    JSON.stringify({
      path: resolvedLegacyWtPath,
      repoRoot: resolvedLegacyRepoRoot,
      branch: legacyBranch,
      baseRevision: legacyBaseRev,
      createdAt: new Date().toISOString(),
    }),
    'utf8',
  );

  // Add an unmerged commit on detached HEAD in the legacy worktree so we prove
  // WorkspaceManager actually reads the legacy `.worktree-meta` baseRevision!
  runGitChecked(legacyWtPath, ['switch', '--detach']);
  writeFileSync(path.join(legacyWtPath, 'unmerged.txt'), 'wip\n', 'utf8');
  runGitChecked(legacyWtPath, ['add', 'unmerged.txt']);
  runGitChecked(legacyWtPath, ['commit', '-m', 'legacy detached commit']);
  const legacyDetachedHead = runGitChecked(legacyWtPath, ['rev-parse', 'HEAD']);

  const legacyWm = new WorkspaceManager({ dataDir: legacyDataDir });
  assert.equal(
    isSameOrSubpath(legacyWm.getWorktreeBaseRoot(), legacyDataDir),
    false,
    'WorkspaceManager default base root must be outside legacyDataDir',
  );
  const legacySafety = await legacyWm.inspectSafety({
    kind: 'share',
    path: legacyWtPath,
    baseRevision: legacyDetachedHead,
    lifecycle: 'retained',
    hasActiveOwner: false,
  });
  assert.equal(
    legacySafety.unmergedCommits,
    1,
    'inspectSafety must read legacy <dataDir>/worktrees/.worktree-meta baseRevision',
  );
  await assert.rejects(
    () =>
      legacyWm.cleanupWorktree({
        kind: 'share',
        path: legacyWtPath,
        sourcePath: legacyRepoDir,
        baseRevision: legacyDetachedHead,
        lifecycle: 'retained',
        hasActiveOwner: false,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
    'Non-force cleanup of legacy worktree with unmerged commits must be blocked via legacy .worktree-meta',
  );
  // Arbitrary files inside legacyDataDir (like ipc.json) outside legacy worktrees dir MUST STILL be rejected!
  writeFileSync(path.join(legacyDataDir, 'ipc.json'), '{}', 'utf8');
  await assert.rejects(
    () =>
      legacyWm.cleanupWorktree({
        kind: 'share',
        path: path.join(legacyDataDir, 'ipc.json'),
        sourcePath: legacyRepoDir,
        lifecycle: 'retained',
        hasActiveOwner: false,
        force: true,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'PATH_TRAVERSAL_REJECTED',
    'Files inside dataDir outside legacy worktrees directory must still be rejected',
  );
  // Force cleanup of legacy worktree succeeds and cleans up legacy .worktree-meta file!
  const legacyCleaned = await legacyWm.cleanupWorktree({
    kind: 'share',
    path: legacyWtPath,
    sourcePath: legacyRepoDir,
    lifecycle: 'retained',
    hasActiveOwner: false,
    force: true,
  });
  assert.equal(legacyCleaned.removed, true);
  assert.equal(existsSync(legacyWtPath), false);
  assert.equal(existsSync(legacyMetaFile), false);

  // Even if legacy `<dataDir>/worktrees` is replaced with a symlink/junction,
  // creating/inspecting/cleaning a worktree under the NEW sibling baseRoot MUST succeed cleanly,
  // while accessing a path under the symlinked legacy dir MUST fail closed!
  rmSync(legacyWorktreesDir, { recursive: true, force: true });
  const symlinkEscapeTarget = path.join(
    legacyRootDir,
    'outside-symlink-target',
  );
  mkdirSync(symlinkEscapeTarget, { recursive: true });
  symlinkSync(
    symlinkEscapeTarget,
    legacyWorktreesDir,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const newRootWt = await legacyWm.createWorktree({
    ownerId: 'new-root-ok',
    label: 'clean',
    sourcePath: legacyRepoDir,
  });
  const newRootCleaned = await legacyWm.cleanupWorktree({
    kind: 'share',
    path: newRootWt.path,
    sourcePath: legacyRepoDir,
    baseRevision: newRootWt.baseRevision,
    branch: newRootWt.branch,
    lifecycle: 'retained',
    hasActiveOwner: false,
  });
  assert.equal(
    newRootCleaned.removed,
    true,
    'Symlinked legacy <dataDir>/worktrees must not break cleanup of worktrees in the new baseRoot',
  );
  await assert.rejects(
    () =>
      legacyWm.inspectSafety({
        kind: 'share',
        path: path.join(legacyWorktreesDir, 'wt-escaped'),
        lifecycle: 'retained',
        hasActiveOwner: false,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'FORBIDDEN_WORKTREE_METADATA',
    'Inspecting a path under symlinked legacy <dataDir>/worktrees must fail closed',
  );
}

async function testWindowsSafeProcessManager(dataDir: string): Promise<void> {
  const shimDir = path.join(dataDir, 'fake-shims');
  mkdirSync(shimDir, { recursive: true });

  // 1. Real `.cmd` & `.ps1` npm shim unpacking + shell: false execution with metacharacters.
  const entryScript = path.join(shimDir, 'echo-worker.mjs');
  writeFileSync(
    entryScript,
    [
      'let stdin = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => { stdin += c; });',
      'process.stdin.on("end", () => {',
      '  process.stdout.write(JSON.stringify({',
      '    argv: process.argv.slice(2),',
      '    stdin,',
      '    NO_COLOR: process.env.NO_COLOR,',
      '    FORCE_COLOR: process.env.FORCE_COLOR,',
      '    PYTHONUTF8: process.env.PYTHONUTF8,',
      '  }));',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const cmdShim = path.join(shimDir, 'fake-cli.cmd');
  writeFileSync(
    cmdShim,
    [
      '@ECHO off',
      'SET dp0=%~dp0',
      '"%_prog%"  "%dp0%\\echo-worker.mjs" --shim-flag %*',
      '',
    ].join('\r\n'),
    'utf8',
  );

  const ps1Shim = path.join(shimDir, 'fake-cli.ps1');
  writeFileSync(
    ps1Shim,
    [
      '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
      '& "node$exe" "$basedir/echo-worker.mjs" --ps1-flag $args',
      '',
    ].join('\n'),
    'utf8',
  );

  const badCmdShim = path.join(shimDir, 'broken.cmd');
  writeFileSync(badCmdShim, '@echo off\r\necho hello\r\n', 'utf8');

  const unpackedCmd = unpackCmdShim(cmdShim);
  assert.equal(unpackedCmd.unpackedFromShim, true);
  assert.equal(
    path.resolve(unpackedCmd.resolvedExecutable),
    path.resolve(entryScript),
  );
  assert.deepEqual(unpackedCmd.args.slice(1), ['--shim-flag']);

  const unpackedPs1 = unpackPs1Shim(ps1Shim);
  assert.equal(unpackedPs1.unpackedFromShim, true);
  assert.equal(
    path.resolve(unpackedPs1.resolvedExecutable),
    path.resolve(entryScript),
  );
  assert.deepEqual(unpackedPs1.args.slice(1), ['--ps1-flag']);

  assert.throws(
    () => resolveWindowsSafeCommand(badCmdShim),
    /UNSAFE_SHIM_UNPACK_FAILED/u,
  );

  // P1 regression: Windows PATHEXT precedence picks `<bin>.cmd` over sibling extensionless `#!/bin/sh` shim.
  writeFileSync(
    path.join(shimDir, 'claude'),
    '#!/bin/sh\necho posix-shim\n',
    'utf8',
  );
  writeFileSync(
    path.join(shimDir, 'claude.cmd'),
    '@ECHO off\r\n"%_prog%" "%dp0%\\echo-worker.mjs" --from-cmd %*\r\n',
    'utf8',
  );
  const winResolvedClaude = resolveWindowsSafeCommand(
    'claude',
    ['--arg1'],
    {
      ...process.env,
      PATH: `${shimDir};${process.env.PATH ?? ''}`,
      PATHEXT: '.EXE;.COM;.CMD;.BAT;.PS1',
    },
    undefined,
    'win32',
  );
  assert.equal(winResolvedClaude.unpackedFromShim, true);
  assert.equal(
    path.resolve(winResolvedClaude.resolvedExecutable),
    path.resolve(entryScript),
  );
  assert.deepEqual(winResolvedClaude.args.slice(1), ['--from-cmd', '--arg1']);

  // P1 regression: real pnpm `.cmd` shims referencing extensionless Node scripts and `.exe` binaries.
  const extlessCli = path.join(shimDir, 'acorn-cli');
  writeFileSync(
    extlessCli,
    '#!/usr/bin/env node\nconsole.log("ok");\n',
    'utf8',
  );
  const extlessCmd = path.join(shimDir, 'acorn.CMD');
  writeFileSync(
    extlessCmd,
    '@ECHO off\r\n"%_prog%"  "%dp0%\\acorn-cli" --extless %*\r\n',
    'utf8',
  );
  const unpackedExtless = unpackCmdShim(extlessCmd);
  assert.equal(unpackedExtless.unpackedFromShim, true);
  assert.equal(
    path.resolve(unpackedExtless.resolvedExecutable),
    path.resolve(extlessCli),
  );
  assert.deepEqual(unpackedExtless.args.slice(1), ['--extless']);

  const fakeNativeExe = path.join(shimDir, 'biome-bin.exe');
  writeFileSync(fakeNativeExe, 'MZ', 'utf8');
  const exeWrapperCmd = path.join(shimDir, 'biome.CMD');
  writeFileSync(
    exeWrapperCmd,
    '@ECHO off\r\n"%~dp0\\biome-bin.exe" --check %*\r\n',
    'utf8',
  );
  const unpackedExe = unpackCmdShim(exeWrapperCmd);
  assert.equal(unpackedExe.unpackedFromShim, true);
  assert.equal(
    path.resolve(unpackedExe.executable),
    path.resolve(fakeNativeExe),
  );
  assert.deepEqual(unpackedExe.args, ['--check']);

  const pm = new WindowsSafeProcessManager({ dataDir });
  let capturedStdout = '';
  const shimHandle = await pm.spawnManaged({
    runId: 'run-cmd-shim',
    command: cmdShim,
    // Metacharacters that would execute under shell:true must arrive verbatim as argv!
    args: ['hello & echo INJECTED', '%PATH%'],
    cwd: shimDir,
    ownership: 'per-run',
    stdinText: 'prompt-via-stdin',
    closeStdinImmediately: true,
    onStdout: (chunk) => {
      capturedStdout += chunk.toString('utf8');
    },
  });
  const shimExit = await shimHandle.exit;
  assert.equal(shimExit.code, 0);
  const parsedOut = JSON.parse(capturedStdout) as {
    argv: string[];
    stdin: string;
    NO_COLOR: string;
    FORCE_COLOR: string;
    PYTHONUTF8: string;
  };
  assert.deepEqual(parsedOut.argv, [
    '--shim-flag',
    'hello & echo INJECTED',
    '%PATH%',
  ]);
  assert.equal(parsedOut.stdin, 'prompt-via-stdin');
  assert.equal(parsedOut.NO_COLOR, '1');
  assert.equal(parsedOut.FORCE_COLOR, '0');
  assert.equal(parsedOut.PYTHONUTF8, '1');

  // P1 regression: spawn ENOENT failure must reject cleanly without uncaught `'error'` crash,
  // and fast-exiting child with large stdinText must not emit unhandled `EPIPE`.
  await assert.rejects(
    pm.spawnManaged({
      runId: 'run-enoent-safe',
      command: path.join(shimDir, 'definitely-missing-binary-xyz.exe'),
      cwd: shimDir,
      ownership: 'per-run',
    }),
    /Failed to spawn process/u,
  );
  await new Promise((r) => setTimeout(r, 50));

  const fastExitScript = path.join(shimDir, 'fast-exit.mjs');
  writeFileSync(fastExitScript, 'process.exit(0);\n', 'utf8');
  const fastExitCmd = path.join(shimDir, 'fast-exit.cmd');
  writeFileSync(fastExitCmd, 'node "%~dp0\\fast-exit.mjs" %*\r\n', 'utf8');
  const fastExitHandle = await pm.spawnManaged({
    runId: 'run-fast-exit-epipe',
    command: fastExitCmd,
    cwd: shimDir,
    ownership: 'per-run',
    stdinText: 'A'.repeat(128 * 1024),
    closeStdinImmediately: true,
  });
  const fastExitRes = await fastExitHandle.exit;
  assert.equal(fastExitRes.code, 0);

  // 2. Bounded stderr ring buffer prevents 64KB pipe deadlock.
  const noisyScript = path.join(shimDir, 'noisy-stderr.mjs');
  writeFileSync(
    noisyScript,
    'for (let i = 0; i < 300; i += 1) { process.stderr.write("X".repeat(512) + "\\n"); }\n',
    'utf8',
  );
  const noisyCmd = path.join(shimDir, 'noisy.cmd');
  writeFileSync(noisyCmd, 'node "%~dp0\\noisy-stderr.mjs" %*\r\n', 'utf8');
  const noisyHandle = await pm.spawnManaged({
    runId: 'run-noisy-stderr',
    command: noisyCmd,
    cwd: shimDir,
    ownership: 'per-run',
    closeStdinImmediately: true,
    maxStderrBytes: 4096,
  });
  const noisyExit = await noisyHandle.exit;
  assert.equal(noisyExit.code, 0);
  assert.equal(noisyExit.stderrTruncated, true);
  assert.ok(noisyHandle.getStderrTail().bytes <= 4096);
  assert.ok(noisyHandle.getStderrTail().totalBytes > 100_000);

  // 3. Real child process tree cleanup (`taskkill /T /F` on Windows / PGID on POSIX).
  const treeParentScript = path.join(shimDir, 'tree-parent.mjs');
  writeFileSync(
    treeParentScript,
    [
      'import { spawn } from "node:child_process";',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {',
      '  env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },',
      '  stdio: "ignore",',
      '  windowsHide: true,',
      '});',
      'process.stdout.write(JSON.stringify({ grandchildPid: child.pid }) + "\\n");',
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
    'utf8',
  );
  const treeParentCmd = path.join(shimDir, 'tree-parent.cmd');
  writeFileSync(treeParentCmd, 'node "%~dp0\\tree-parent.mjs" %*\r\n', 'utf8');

  let treeStdout = '';
  let grandchildPid = 0;
  const treeHandle = await pm.spawnManaged({
    runId: 'run-tree-kill',
    command: treeParentCmd,
    cwd: shimDir,
    ownership: 'per-run',
    cancelGraceMs: 120,
    onStdout: (chunk) => {
      treeStdout += chunk.toString('utf8');
      const line = treeStdout.trim().split('\n')[0];
      if (line && !grandchildPid) {
        try {
          grandchildPid = (JSON.parse(line) as { grandchildPid: number })
            .grandchildPid;
        } catch {
          // wait for full line
        }
      }
    },
  });

  const gotGrandchild = await waitForCondition(() => grandchildPid > 0, 5_000);
  assert.equal(gotGrandchild, true, 'Expected parent to report grandchild PID');
  assert.equal(defaultIsPidAlive(treeHandle.pid), true);
  assert.equal(defaultIsPidAlive(grandchildPid), true);
  assert.ok(
    pm.readPersistedActiveRuns().some((r) => r.runId === 'run-tree-kill'),
    'active-runs.json must persist live run record',
  );

  const cancelRes = await treeHandle.cancel('verify-tree-kill');
  assert.equal(cancelRes.confirmed, true);
  const grandchildDead = await waitForCondition(
    () => !defaultIsPidAlive(grandchildPid),
    5_000,
  );
  assert.equal(
    grandchildDead,
    true,
    'Tree kill MUST terminate grandchild process as well as parent',
  );
  assert.equal(
    pm.readPersistedActiveRuns().some((r) => r.runId === 'run-tree-kill'),
    false,
  );

  // 4. `pooled-daemon` NEVER kills shared daemon PID on single-turn cancel.
  const daemonScript = path.join(shimDir, 'daemon-sleep.mjs');
  writeFileSync(daemonScript, 'setInterval(() => {}, 1000);\n', 'utf8');
  const daemonCmd = path.join(shimDir, 'daemon-sleep.cmd');
  writeFileSync(daemonCmd, 'node "%~dp0\\daemon-sleep.mjs" %*\r\n', 'utf8');

  let gracefulCancelInvoked = false;
  const daemonHandle = await pm.spawnManaged({
    runId: 'run-pooled-daemon',
    command: daemonCmd,
    cwd: shimDir,
    ownership: 'pooled-daemon',
    onGracefulCancel: () => {
      gracefulCancelInvoked = true;
    },
  });
  assert.equal(defaultIsPidAlive(daemonHandle.pid), true);
  const daemonCancel = await daemonHandle.cancel('turn-interrupt');
  assert.equal(daemonCancel.confirmed, true);
  assert.equal(gracefulCancelInvoked, true);
  assert.equal(
    defaultIsPidAlive(daemonHandle.pid),
    true,
    'pooled-daemon MUST remain alive after single-turn cancel',
  );
  await daemonHandle.terminateTree('verify-cleanup');
  assert.equal(
    await waitForCondition(() => !defaultIsPidAlive(daemonHandle.pid), 5_000),
    true,
  );

  // 5. Crash-recovery PID-reuse guard on `active-runs.json`.
  const killedPids: number[] = [];
  const alivePids = new Set<number>([40001, 40002, 40003, 40004]);
  const fakePm = new WindowsSafeProcessManager({
    dataDir: path.join(dataDir, 'pid-reuse-test'),
    pidStartTimeToleranceMs: 2_000,
    isPidAlive: (pid) => alivePids.has(pid),
    queryProcessStartTimeMs: async (pid) => {
      if (pid === 40001) return 1_700_000_060_000; // Reused PID: 60s newer than persisted!
      if (pid === 40002) return 1_700_000_000_500; // Matches persisted within tolerance
      if (pid === 40003) return 1_700_000_000_100; // Pooled daemon matching start time
      if (pid === 40004) return 1_700_000_000_000; // Legacy record missing processStartTimeSource
      return undefined;
    },
    killProcessTree: async (pid) => {
      killedPids.push(pid);
      alivePids.delete(pid);
    },
  });
  mkdirSync(path.dirname(fakePm.activeRunsPath), { recursive: true });
  writeFileSync(
    fakePm.activeRunsPath,
    JSON.stringify({
      schemaVersion: 1,
      runs: [
        {
          runId: 'reused-pid-run',
          pid: 40001,
          processStartTimeMs: 1_700_000_000_000,
          processStartTimeSource: 'os',
          ownership: 'per-run',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'legit-orphan-run',
          pid: 40002,
          processStartTimeMs: 1_700_000_000_000,
          processStartTimeSource: 'os',
          ownership: 'per-session',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'pooled-survivor',
          pid: 40003,
          processStartTimeMs: 1_700_000_000_000,
          processStartTimeSource: 'os',
          ownership: 'pooled-daemon',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'legacy-unknown-source',
          pid: 40004,
          processStartTimeMs: 1_700_000_000_000,
          ownership: 'per-run',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'already-dead',
          pid: 49999,
          processStartTimeMs: 1_700_000_000_000,
          processStartTimeSource: 'os',
          ownership: 'per-run',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
      ],
    }),
    'utf8',
  );

  const recovery = await fakePm.recoverOrphanedRuns();
  assert.deepEqual(
    killedPids,
    [40002],
    'Must ONLY kill OS-verified non-pooled orphan',
  );
  assert.equal(
    recovery.find((a) => a.runId === 'reused-pid-run')?.outcome,
    'skipped-pid-reused',
  );
  assert.equal(
    recovery.find((a) => a.runId === 'legit-orphan-run')?.outcome,
    'killed',
  );
  assert.equal(
    recovery.find((a) => a.runId === 'pooled-survivor')?.outcome,
    'skipped-pooled-daemon',
  );
  assert.equal(
    recovery.find((a) => a.runId === 'legacy-unknown-source')?.outcome,
    'skipped-start-time-unverifiable',
  );
  assert.equal(
    recovery.find((a) => a.runId === 'already-dead')?.outcome,
    'already-exited',
  );
  await fakePm.disposeAll();
}

async function testBuiltinPiDriverReadbackAndReadonly(): Promise<void> {
  let activeModel = {
    providerId: 'minimax',
    modelId: 'MiniMax-M2.5',
    selectedVariant: 'medium',
    selectedEffort: 'medium',
  };
  let corruptNextVariant: string | undefined;
  let corruptNextEffort: string | undefined;
  const selectCalls: unknown[] = [];

  const fakeCliService: BuiltinPiCliServiceLike = {
    createSession: async () => ({ sessionId: 'sess-driver-1' }),
    listModels: async () => [{ ...activeModel, selected: true }],
    selectModel: async (input) => {
      selectCalls.push(input);
      activeModel = {
        providerId: input.providerId,
        modelId: input.modelId,
        selectedVariant:
          corruptNextVariant !== undefined
            ? corruptNextVariant
            : (input.variant ?? activeModel.selectedVariant),
        selectedEffort:
          corruptNextEffort !== undefined
            ? corruptNextEffort
            : (input.thinking?.effort ?? activeModel.selectedEffort),
      };
      corruptNextVariant = undefined;
      corruptNextEffort = undefined;
      return true;
    },
    sendMessage: async () => ({
      ok: true,
      source: [
        {
          dataJson: JSON.stringify({
            type: 'agent_message_chunk',
            agent_message_chunk: { msg_content: 'Hello ' },
          }),
        },
        {
          dataJson: JSON.stringify({
            type: 'agent_message',
            agent_message: { role: 'assistant', msg_content: 'Hello world' },
          }),
        },
        { dataJson: '[DONE]' },
      ],
    }),
    abortSession: async () => ({ success: true }),
  };

  const driver = new BuiltinPiWorkerDriver({
    getCliService: async () => fakeCliService,
    bindSessionPermissionHandler: () => () => undefined,
  });

  // 1. Happy path verifies model + variant + effort.
  const verified = await driver.selectAndVerifySessionModel(
    fakeCliService,
    'sess-driver-1',
    {
      providerId: 'minimax',
      modelId: 'MiniMax-M2.7',
      variant: 'high',
      effort: 'high',
    },
  );
  assert.equal(verified.effectiveModel.modelId, 'MiniMax-M2.7');
  assert.equal(verified.effectiveModel.variant, 'high');
  assert.equal(verified.effectiveModel.effort, 'high');

  // 2. Variant mismatch triggers atomic rollback to MiniMax-M2.7/high/high!
  corruptNextVariant = 'low';
  await assert.rejects(
    driver.selectAndVerifySessionModel(fakeCliService, 'sess-driver-1', {
      providerId: 'custom:openai',
      modelId: 'gpt-5-pro',
      variant: 'concise',
      effort: 'high',
    }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'MODEL_SELECT_MISMATCH',
  );
  assert.equal(activeModel.providerId, 'minimax');
  assert.equal(activeModel.modelId, 'MiniMax-M2.7');
  assert.equal(activeModel.selectedVariant, 'high');
  assert.equal(activeModel.selectedEffort, 'high');

  // 3. Effort mismatch ALSO triggers atomic rollback!
  corruptNextEffort = 'low';
  await assert.rejects(
    driver.selectAndVerifySessionModel(fakeCliService, 'sess-driver-1', {
      providerId: 'custom:openai',
      modelId: 'gpt-5-mini',
      variant: 'high',
      effort: 'highest',
    }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'MODEL_SELECT_MISMATCH',
  );
  assert.equal(activeModel.modelId, 'MiniMax-M2.7');
  assert.equal(activeModel.selectedEffort, 'high');

  // 4. Readonly guard blocks writable agent under access='read' and auto-denies write tools.
  assert.throws(
    () =>
      driver.resolveAgentNameForRequest(
        {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.5',
          agentName: 'worker-lite',
        },
        'read',
      ),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'READONLY_ACCESS_VIOLATION',
  );
  assert.equal(
    driver.resolveAgentNameForRequest(
      { kind: 'builtin', providerId: 'minimax', modelId: 'MiniMax-M2.5' },
      'read',
    ),
    'planner',
  );
  let forwarded = false;
  const guardedPerm = driver.wrapPermissionGate('read', {
    requestPermission: async () => {
      forwarded = true;
      return 'allow-once';
    },
  });
  assert.equal(
    await guardedPerm({
      requestId: 'p1',
      toolName: 'write',
      target: 'a.ts',
      action: 'write file',
    }),
    'deny',
  );
  assert.equal(forwarded, false);
  assert.equal(
    await guardedPerm({
      requestId: 'p2',
      toolName: 'read',
      target: 'a.ts',
      action: 'read file',
    }),
    'allow-once',
  );
  assert.equal(forwarded, true);

  // 5. Fail-closed when no live runtime is available.
  const noHostDriver = new BuiltinPiWorkerDriver({});
  await assert.rejects(
    noHostDriver.startTurn(
      {
        runId: 'run-fail-closed',
        profileId: 'builtin:worker',
        prompt: 'test',
        workspaceDir: process.cwd(),
        access: 'read',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.5',
        },
      },
      { requestPermission: async () => 'deny' },
    ),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'RUNTIME_UNAVAILABLE',
  );

  // 6. Full startTurn streams text and returns completed result.
  const events: string[] = [];
  const runHandle = await driver.startTurn(
    {
      runId: 'run-ok',
      profileId: 'builtin:worker',
      prompt: 'hi',
      workspaceDir: process.cwd(),
      access: 'read',
      target: {
        kind: 'builtin',
        providerId: 'minimax',
        modelId: 'MiniMax-M2.7',
        variant: 'high',
        effort: 'high',
      },
    },
    {
      onStreamEvent: (ev) => events.push(ev.type),
      requestPermission: async () => 'deny',
    },
  );
  const runRes = await runHandle.done;
  assert.equal(runRes.status, 'completed');
  assert.equal(runRes.text, 'Hello world');
  assert.ok(events.includes('session.ready'));
  assert.ok(events.includes('text.delta'));
  assert.ok(events.includes('turn.finished'));
  assert.ok(selectCalls.length >= 4);
}

async function testU8HostToolContributorAndAgentsMd(
  dataDir: string,
): Promise<void> {
  const hostDir = path.join(dataDir, 'u8-live-host');
  mkdirSync(hostDir, { recursive: true });

  // Local loopback mock OpenAI-compatible server to capture the exact top-level `tools` sent on a PTC turn.
  const capturedToolNames: string[] = [];
  const mockLlmServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const body = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        ) as Record<string, unknown>;
        if (Array.isArray(body.tools)) {
          for (const tool of body.tools) {
            if (!tool || typeof tool !== 'object') continue;
            const rec = tool as Record<string, unknown>;
            const fn = rec.function as Record<string, unknown> | undefined;
            const name =
              typeof fn?.name === 'string'
                ? fn.name
                : typeof rec.name === 'string'
                  ? rec.name
                  : undefined;
            if (name) capturedToolNames.push(name);
          }
        }
      } catch {
        // ignore parse errors
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-u8-verify',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'u8-mock-model',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: 'u8-verified' },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-u8-verify',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'u8-mock-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) =>
    mockLlmServer.listen(0, '127.0.0.1', () => resolve()),
  );
  const llmAddr = mockLlmServer.address();
  assert.ok(llmAddr && typeof llmAddr === 'object');
  const mockBaseUrl = `http://127.0.0.1:${llmAddr.port}/v1`;

  writeFileSync(
    path.join(hostDir, 'config.yaml'),
    [
      'defaultModel: custom_provider:u8-mock/u8-mock-model',
      'minimaxModelSource: token_plan',
      'beta:',
      '  ptc: true',
      'custom_provider:',
      '  u8-mock:',
      '    enabled: true',
      '    name: U8 Mock OpenAI',
      '    api: openai-completions',
      '    options:',
      `      baseURL: ${mockBaseUrl}`,
      '      apiKey: test-u8-key',
      '      authMode: api-key',
      '    models:',
      '      u8-mock-model:',
      '        name: U8 Mock Model',
      '',
    ].join('\n'),
    'utf8',
  );

  const contributedContexts: string[] = [];
  const host = await createTinyBunnyRuntimeHost({
    dataDir: hostDir,
    profile: 'desktop',
    enableLiveMcp: false,
    enableCapabilityTiers: true,
    enablePtc: true,
    models: {
      bunny: { model: 'custom_provider:u8-mock/u8-mock-model' },
      planner: { model: 'custom_provider:u8-mock/u8-mock-model' },
      worker: { model: 'custom_provider:u8-mock/u8-mock-model' },
    },
    capabilityCatalogOptions: {
      workerProfilesSummary:
        '## Available Worker Profiles & Dynamic Routing\n- `builtin:worker` (Worker): builtin minimax/MiniMax-M2.5 [tier=low]',
    },
    hostToolContributor: (ctx) => {
      contributedContexts.push(`${ctx.agentName}:${ctx.sessionId}`);
      return [
        {
          def: {
            name: 'verify_u8_host_tool',
            description: 'Verification-only U8 host tool',
            schema: { type: 'object', properties: {} },
            ptcDirectOnly: true,
          },
          impl: {
            execute: async () => ({
              tool_name: 'verify_u8_host_tool',
              text: 'u8-ok',
              content: [{ type: 'text', text: 'u8-ok' }],
              details: {},
            }),
          },
          source: 'configured',
        },
      ];
    },
  });

  try {
    const agentsMdPath = path.join(host.dataDir, 'AGENTS.md');
    assert.ok(existsSync(agentsMdPath), 'AGENTS.md should be synced');
    const agentsMd = readFileSync(agentsMdPath, 'utf8');
    assert.ok(
      agentsMd.includes('## Available Worker Profiles & Dynamic Routing'),
      'AGENTS.md must include worker profiles section',
    );
    assert.ok(agentsMd.includes('`builtin:worker`'));

    // Run a single offline loopback turn on Bunny main session to verify live U8 tool contribution!
    const bunnyRoot = await host.cliService.getBunnyRoot();
    const sent = await host.cliService.sendMessage({
      id: bunnyRoot.mainSessionId,
      content: 'hello u8',
    });
    assert.equal(sent.ok, true, 'Loopback U8 verification turn must open');
    if (sent.ok) {
      for await (const frame of sent.source) {
        if (frame.dataJson?.trim() === '[DONE]') break;
      }
    }
    assert.ok(
      contributedContexts.length > 0,
      'Live local-runtime-v2 host must invoke U8 hostToolContributor during turn assembly',
    );
    assert.ok(
      capturedToolNames.includes('verify_u8_host_tool'),
      `Expected ptcDirectOnly U8 tool "verify_u8_host_tool" in top-level turn tools, got: ${capturedToolNames.join(', ')}`,
    );

    // Verify U8 hostToolContributor works cleanly via runtime's own exported helper & PTC policy.
    const { appendHostContributedTools } = await import(
      '../../../vendor/minimax-code/packages/local-runtime-v2/src/application/agent/host-tool-contribution.js'
    );
    const { isPtcDirectTool, isPtcChildTool } = await import(
      '../../../vendor/minimax-code/packages/harness/src/agent-host/runner/policy/local-turn-tool-ptc-policy.js'
    );
    const assembled = await appendHostContributedTools(
      [],
      () => [
        {
          def: {
            name: 'verify_u8_direct',
            description: 'Direct PTC tool',
            schema: { type: 'object', properties: {} },
            ptcDirectOnly: true,
          },
          impl: {
            execute: async () => ({
              tool_name: 'verify_u8_direct',
              text: 'ok',
              content: [{ type: 'text', text: 'ok' }],
              details: {},
            }),
          },
          source: 'configured',
        },
      ],
      {
        sessionId: 'sess-u8',
        turnId: 'turn-u8',
        agentName: 'bunny',
        workspaceDir: host.dataDir,
      },
    );
    assert.equal(assembled.length, 1);
    const tool = assembled[0];
    assert.ok(tool);
    assert.equal(isPtcDirectTool(tool), true);
    assert.equal(isPtcChildTool(tool), false);

    // Duplicate host tool names are rejected.
    await assert.rejects(
      appendHostContributedTools(
        assembled,
        () => [
          {
            def: {
              name: 'verify_u8_direct',
              description: 'Duplicate',
              schema: { type: 'object', properties: {} },
            },
            impl: {
              execute: async () => ({
                tool_name: 'verify_u8_direct',
                text: '',
                content: [],
                details: {},
              }),
            },
          },
        ],
        {
          sessionId: 'sess-u8',
          turnId: 'turn-u8',
          agentName: 'bunny',
          workspaceDir: host.dataDir,
        },
      ),
      /Duplicate host-contributed tool name/u,
    );
  } finally {
    await host.close();
    await new Promise<void>((resolve) => {
      mockLlmServer.closeAllConnections?.();
      mockLlmServer.close(() => resolve());
    });
  }
}

async function testCoreHttpWorkerRoutesAndDtoHygiene(
  dataDir: string,
): Promise<void> {
  const server = await startCoreServer({
    dataDir: path.join(dataDir, 'http-server'),
    runtimeMode: 'offline',
    enableLiveMcp: false,
    writeIpcFile: false,
  });

  try {
    // Register a mock external adapter whose Core-private probe carries `resolvedExecutable`.
    const secretExecutablePath = 'C:\\Users\\secret\\bin\\claude.exe';
    const mockAdapter: ExternalAgentAdapter = {
      backendId: 'native:claude-sdk',
      waitingSlotPolicy: 'release-llm-keep-process',
      processOwnership: 'per-session',
      probe: async () => ({
        backendId: 'native:claude-sdk',
        available: true,
        healthy: true,
        version: '2.1.355',
        authStatus: 'ready',
        supportsDynamicModel: true,
        supportsEffort: true,
        checkedAt: new Date().toISOString(),
        resolvedExecutable: secretExecutablePath,
      }),
      startTurn: async () => {
        throw new Error('not invoked in probe test');
      },
      dispose: async () => undefined,
    };
    server.engine.workers.registerExternalAdapter(mockAdapter);

    // Direct sanitizer check as well.
    const sanitized = toPublicExternalWorkerProbe(await mockAdapter.probe());
    assert.equal('resolvedExecutable' in sanitized, false);

    // 1. GET /v1/workers/adapters NEVER leaks resolvedExecutable!
    const adaptersRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/v1/workers/adapters',
      headers: authHeaders(server.ownerToken, server.port),
    });
    assert.equal(adaptersRes.status, 200);
    assert.ok(
      !adaptersRes.body.includes('resolvedExecutable'),
      'resolvedExecutable key MUST NEVER appear in /v1/workers/adapters response',
    );
    assert.ok(
      !adaptersRes.body.includes('claude.exe'),
      'Local executable path MUST NEVER leak in /v1/workers/adapters response',
    );
    const adaptersPayload = adaptersRes.json<CoreWorkerAdaptersResponse>();
    assert.ok(adaptersPayload.adapters.length >= 1);
    const claudeProbe = adaptersPayload.adapters.find(
      (entry) => entry.backendId === 'native:claude-sdk',
    );
    assert.ok(claudeProbe, 'native:claude-sdk adapter probe must be present');
    assert.equal(claudeProbe.healthy, true);

    // 2. GET /v1/workers/profiles returns 4 built-in defaults + profiles-only mode.
    const profilesRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/v1/workers/profiles',
      headers: authHeaders(server.ownerToken, server.port),
    });
    assert.equal(profilesRes.status, 200);
    const profilesData = profilesRes.json<CoreWorkerProfilesResponse>();
    assert.equal(profilesData.routingPolicy.mode, 'profiles-only');
    assert.equal(profilesData.profiles.length, 4);

    // 3. PUT /v1/workers/profiles persists custom profile + routingPolicy.
    const customProfile: WorkerProfile = {
      id: 'claude-reviewer',
      name: 'Claude Reviewer',
      enabled: true,
      roleHint: 'verifier',
      costTier: 'high',
      target: {
        kind: 'external',
        backendId: 'native:claude-sdk',
        authMode: 'api-key',
        access: 'read',
        sandboxMode: 'read-only',
        approvalPolicy: 'read-only',
      },
    };
    const putProfilesRes = await rawHttpRequest({
      port: server.port,
      method: 'PUT',
      path: '/v1/workers/profiles',
      headers: authHeaders(server.ownerToken, server.port),
      body: JSON.stringify({
        routingPolicy: {
          mode: 'profiles-only',
          autoFallback: true,
          allowCostTierUpgradeOnFallback: false,
        },
        customProfiles: [customProfile],
      }),
    });
    assert.equal(putProfilesRes.status, 200);
    const updatedProfiles = putProfilesRes.json<CoreWorkerProfilesResponse>();
    assert.equal(updatedProfiles.profiles.length, 5);
    assert.equal(updatedProfiles.routingPolicy.autoFallback, true);

    // 4. GET / PUT /v1/workers/concurrency + GET /v1/workers/occupancy.
    const getConcRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/v1/workers/concurrency',
      headers: authHeaders(server.ownerToken, server.port),
    });
    assert.equal(getConcRes.status, 200);
    assert.equal(
      getConcRes.json<WorkerConcurrencyConfig>().globalMaxConcurrent,
      4,
    );

    const badConcRes = await rawHttpRequest({
      port: server.port,
      method: 'PUT',
      path: '/v1/workers/concurrency',
      headers: authHeaders(server.ownerToken, server.port),
      body: JSON.stringify({ globalMaxConcurrent: 99 }),
    });
    assert.equal(badConcRes.status, 400);

    const putConcRes = await rawHttpRequest({
      port: server.port,
      method: 'PUT',
      path: '/v1/workers/concurrency',
      headers: authHeaders(server.ownerToken, server.port),
      body: JSON.stringify({
        globalMaxConcurrent: 6,
        providerAuthLimits: { '*:local-cli-session': 1, '*:api-key': 5 },
      }),
    });
    assert.equal(putConcRes.status, 200);
    assert.equal(
      putConcRes.json<WorkerConcurrencyConfig>().globalMaxConcurrent,
      6,
    );

    const occRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/v1/workers/occupancy',
      headers: authHeaders(server.ownerToken, server.port),
    });
    assert.equal(occRes.status, 200);
    const occ = occRes.json<WorkerOccupancySnapshot>();
    assert.equal(occ.globalLimit, 6);
    assert.equal(occ.globalActive, 0);

    // 5. GET /v1/settings reflects persisted workers configuration.
    const settingsRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/v1/settings',
      headers: authHeaders(server.ownerToken, server.port),
    });
    assert.equal(settingsRes.status, 200);
    const settings = settingsRes.json<Settings>();
    assert.equal(settings.workers?.concurrency.globalMaxConcurrent, 6);
    assert.equal(settings.workers?.customProfiles.length, 1);

    // 6. DecisionCard optional `swarmMeta` contract check.
    const swarmCard: DecisionCard = {
      kind: 'permission',
      id: 'card-swarm-1',
      at: new Date().toISOString(),
      source: { kind: 'bunny' },
      requester: 'worker-1',
      target: 'src/app.ts',
      action: 'edit file',
      state: 'pending',
      swarmMeta: {
        swarmId: 'swarm-1',
        memberId: 'mem-1',
        memberName: 'worker-1',
      },
    };
    assert.equal(swarmCard.swarmMeta?.memberName, 'worker-1');

    // 7. PUT /v1/settings with kind='workers' persists and synchronizes scheduler.
    const nextWorkerSettings: WorkerSettings = {
      ...createDefaultWorkerSettings(),
      concurrency: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 8,
      },
    };
    const putSettingsRes = await rawHttpRequest({
      port: server.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(server.ownerToken, server.port),
      body: JSON.stringify({
        kind: 'workers',
        workers: nextWorkerSettings,
      }),
    });
    assert.equal(putSettingsRes.status, 200);
    assert.equal(server.engine.workers.getOccupancySnapshot().globalLimit, 8);

    // 8. Internal 'cancelling' task state projection during stopTask().
    server.engine.publishTask({
      id: 'task-cancel-probe',
      title: 'Cancelling Probe',
      label: '正在处理中',
      state: 'running',
      updatedAt: new Date().toISOString(),
      artifacts: [],
      canStop: true,
    });
    assert.equal(
      server.engine.getTaskWorkerState('task-cancel-probe'),
      'running',
    );
    const observedLabels: string[] = [];
    const origEmit = server.engine.events.emit.bind(server.engine.events);
    server.engine.events.emit = (payload) => {
      if (
        payload.type === 'task.changed' &&
        payload.task.id === 'task-cancel-probe'
      ) {
        observedLabels.push(`${payload.task.state}:${payload.task.label}`);
      }
      return origEmit(payload);
    };
    // Seed mirrored occupancy = 1 before stopping to verify stopTask clears it immediately (b90baa826ef9 / 17063ab3b9a0).
    server.engine.workers.scheduler.setExternalOccupancy('native-bunny', {
      global: 1,
    });
    assert.equal(
      server.engine.workers.getOccupancySnapshot().globalMirroredActive,
      1,
    );
    await server.engine.stopTask('task-cancel-probe');
    assert.ok(
      observedLabels.includes('cancelling:正在停止…'),
      `Expected transient cancelling projection, got: ${observedLabels.join(', ')}`,
    );
    assert.equal(
      server.engine.getTaskWorkerState('task-cancel-probe'),
      'stopped',
    );
    assert.equal(
      server.engine.workers.getOccupancySnapshot().globalMirroredActive,
      0,
    );
  } finally {
    await server.close();
  }
}

async function testMargoHardeningRegressions(dataDir: string): Promise<void> {
  // 1. P0 7708f1c75771 & P2 c550cd36d661: atomic worker updates & scheduler sync after settings.json recovery.
  {
    const recoveryDir = path.join(dataDir, 'settings-recovery-p0');
    mkdirSync(recoveryDir, { recursive: true });
    const settingsPath = path.join(recoveryDir, 'settings.json');
    const persistedProfile: WorkerProfile = {
      id: 'recovered_fast',
      name: 'Recovered Fast',
      enabled: true,
      roleHint: 'worker',
      costTier: 'low',
      target: {
        kind: 'builtin',
        providerId: 'minimax',
        modelId: 'MiniMax-M2.5',
      },
    };
    const originalSettingsJson = JSON.stringify({
      models: {
        roles: createSampleRoles(),
      },
      connections: [],
      files: { folders: [] },
      preferences: { theme: 'system', keepInTray: true },
      workers: {
        routingPolicy: {
          mode: 'static-roles',
          autoFallback: false,
          allowCostTierUpgradeOnFallback: false,
        },
        concurrency: {
          ...createDefaultWorkerConcurrencyConfig(),
          globalMaxConcurrent: 1,
        },
        customProfiles: [persistedProfile],
      },
    });
    // Start with transiently corrupt settings.json on disk.
    writeFileSync(settingsPath, '{corrupted json', 'utf8');
    const server = await startCoreServer({
      dataDir: recoveryDir,
      runtimeMode: 'offline',
      port: 0,
    });
    try {
      // File recovers on disk; partial PUT /v1/workers/concurrency MUST NOT clobber customProfiles or routingPolicy!
      writeFileSync(settingsPath, originalSettingsJson, 'utf8');
      const putConcRes = await rawHttpRequest({
        port: server.port,
        method: 'PUT',
        path: '/v1/workers/concurrency',
        headers: authHeaders(server.ownerToken, server.port),
        body: JSON.stringify({ globalMaxConcurrent: 2 }),
      });
      assert.equal(putConcRes.status, 200);
      assert.equal(
        putConcRes.json<WorkerConcurrencyConfig>().globalMaxConcurrent,
        2,
      );
      const afterSettings = server.engine.getSettings();
      assert.equal(afterSettings.workers?.routingPolicy.mode, 'static-roles');
      assert.equal(afterSettings.workers?.customProfiles.length, 1);
      assert.equal(
        afterSettings.workers?.customProfiles[0]?.id,
        'recovered_fast',
      );
    } finally {
      await server.close();
    }

    // Verify P2 c550cd36d661: non-worker write recovering settings.json syncs scheduler concurrency too!
    const recoveryDir2 = path.join(dataDir, 'settings-recovery-p2');
    mkdirSync(recoveryDir2, { recursive: true });
    const settingsPath2 = path.join(recoveryDir2, 'settings.json');
    writeFileSync(settingsPath2, '{corrupted json', 'utf8');
    const server2 = await startCoreServer({
      dataDir: recoveryDir2,
      runtimeMode: 'offline',
      port: 0,
    });
    try {
      assert.equal(
        server2.engine.workers.getConcurrencyConfig().globalMaxConcurrent,
        4,
      );
      writeFileSync(settingsPath2, originalSettingsJson, 'utf8');
      await server2.engine.updateSettings({
        kind: 'models',
        roles: createSampleRoles(),
      });
      assert.equal(
        server2.engine.workers.getConcurrencyConfig().globalMaxConcurrent,
        1,
        'Recovering settings.json via non-worker write must sync worker scheduler concurrency',
      );
    } finally {
      await server2.close();
    }
  }

  // 2. P0 12567bf6d0ce, P0 dd820035fe17, P2 79f109c7cbcf: WorkspaceManager safety & ownership checks.
  {
    const wmRoot = path.join(dataDir, 'wm-hardening');
    const repoDir = path.join(wmRoot, 'repo');
    const wmDataDir = path.join(wmRoot, 'data');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(wmDataDir, { recursive: true });
    runGitChecked(repoDir, ['init']);
    runGitChecked(repoDir, ['config', 'user.email', 'verify@tiny-bunny.local']);
    runGitChecked(repoDir, ['config', 'user.name', 'Tiny Bunny Verify']);
    writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
    runGitChecked(repoDir, ['add', 'README.md']);
    runGitChecked(repoDir, ['commit', '-m', 'init']);

    const wm = new WorkspaceManager({ dataDir: wmDataDir });

    // P2 79f109c7cbcf: leading underscores sanitize cleanly so cleanup accepts created branch.
    const underscoreWt = await wm.createWorktree({
      ownerId: '_run1',
      label: '_coder',
      sourcePath: repoDir,
    });
    assert.match(
      underscoreWt.branch,
      /^worker\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/u,
    );
    const cleanedUnderscore = await wm.cleanupWorktree({
      kind: 'share',
      path: underscoreWt.path,
      sourcePath: repoDir,
      baseRevision: underscoreWt.baseRevision,
      branch: underscoreWt.branch,
      lifecycle: 'retained',
      hasActiveOwner: false,
    });
    assert.equal(cleanedUnderscore.removed, true);

    // P0 12567bf6d0ce + P0 dd820035fe17: detached HEAD commit + omitted baseRevision MUST fail closed,
    // and detached HEAD MUST NEVER delete a branch (even with force=true) because the branch name may
    // have been deleted and reused by another task!
    const detachedWt = await wm.createWorktree({
      ownerId: 'det1',
      label: 'worker',
      sourcePath: repoDir,
    });
    runGitChecked(detachedWt.path, ['switch', '--detach']);
    writeFileSync(path.join(detachedWt.path, 'unique.txt'), 'unique\n', 'utf8');
    runGitChecked(detachedWt.path, ['add', 'unique.txt']);
    runGitChecked(detachedWt.path, ['commit', '-m', 'detached-only']);
    await assert.rejects(
      () =>
        wm.cleanupWorktree({
          kind: 'share',
          path: detachedWt.path,
          sourcePath: repoDir,
          lifecycle: 'retained',
          hasActiveOwner: false,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
    );
    // Simulate another task deleting & recreating the same branch name while detachedWt is detached!
    runGitChecked(repoDir, ['branch', '-D', detachedWt.branch]);
    runGitChecked(repoDir, ['branch', detachedWt.branch]);
    await assert.rejects(
      () =>
        wm.cleanupWorktree({
          kind: 'share',
          path: detachedWt.path,
          sourcePath: repoDir,
          branch: detachedWt.branch,
          lifecycle: 'retained',
          hasActiveOwner: false,
          force: true,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'WORKSPACE_OWNERSHIP_MISMATCH',
    );
    assert.ok(
      runGitChecked(repoDir, ['branch', '--list', detachedWt.branch]).includes(
        detachedWt.branch,
      ),
      'Recreated branch must NOT be deleted when detached worktree no longer binds it',
    );
    // Omitting `branch` cleans up the detached worktree with explicit force=true while preserving the branch.
    await wm.cleanupWorktree({
      kind: 'share',
      path: detachedWt.path,
      sourcePath: repoDir,
      lifecycle: 'retained',
      hasActiveOwner: false,
      force: true,
    });
    assert.ok(
      runGitChecked(repoDir, ['branch', '--list', detachedWt.branch]).includes(
        detachedWt.branch,
      ),
    );
    runGitChecked(repoDir, ['branch', '-D', detachedWt.branch]);

    // P0 dd820035fe17: missing worktree with mismatched branch MUST NOT delete unrelated branch!
    runGitChecked(repoDir, ['branch', 'worker/run-b/coder']);
    const missingPath = path.join(wm.getWorktreeBaseRoot(), 'wt-run-a-coder');
    await assert.rejects(
      () =>
        wm.cleanupWorktree({
          kind: 'share',
          path: missingPath,
          sourcePath: repoDir,
          branch: 'worker/run-b/coder',
          lifecycle: 'retained',
          hasActiveOwner: false,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'WORKSPACE_OWNERSHIP_MISMATCH',
    );
    const branchStillThere = runGitChecked(repoDir, [
      'branch',
      '--list',
      'worker/run-b/coder',
    ]);
    assert.ok(
      branchStillThere.includes('worker/run-b/coder'),
      'Unrelated branch worker/run-b/coder must be preserved on ownership mismatch',
    );

    // P0 dd820035fe17 (recheck): missing dir externally pruned + reused branch name MUST fail even with force=true!
    const reusedWt = await wm.createWorktree({
      ownerId: 'reuse-a',
      label: 'task',
      sourcePath: repoDir,
    });
    rmSync(reusedWt.path, { recursive: true, force: true });
    runGitChecked(repoDir, ['worktree', 'prune']);
    runGitChecked(repoDir, ['branch', '-D', reusedWt.branch]);
    // Another task reuses the exact same branch name on a new commit.
    runGitChecked(repoDir, ['branch', reusedWt.branch]);
    await assert.rejects(
      () =>
        wm.cleanupWorktree({
          kind: 'share',
          path: reusedWt.path,
          sourcePath: repoDir,
          branch: reusedWt.branch,
          lifecycle: 'retained',
          hasActiveOwner: false,
          force: true,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'WORKSPACE_OWNERSHIP_MISMATCH',
    );
    assert.ok(
      runGitChecked(repoDir, ['branch', '--list', reusedWt.branch]).includes(
        reusedWt.branch,
      ),
      'Reused branch must NOT be deleted when live git worktree no longer binds it',
    );

    // P0 952e4a7c4ea0: missing detached-HEAD worktree with unique commit MUST block non-force cleanup,
    // and targeted missing-dir cleanup MUST NOT prune unrelated missing worktrees!
    const detMissingWt = await wm.createWorktree({
      ownerId: 'det-miss',
      label: 'one',
      sourcePath: repoDir,
    });
    const otherMissingWt = await wm.createWorktree({
      ownerId: 'det-miss',
      label: 'two',
      sourcePath: repoDir,
    });
    runGitChecked(detMissingWt.path, ['switch', '--detach']);
    writeFileSync(path.join(detMissingWt.path, 'det-only.txt'), 'x\n', 'utf8');
    runGitChecked(detMissingWt.path, ['add', 'det-only.txt']);
    runGitChecked(detMissingWt.path, ['commit', '-m', 'detached-missing-only']);
    const detachedHeadRev = runGitChecked(detMissingWt.path, [
      'rev-parse',
      'HEAD',
    ]);
    rmSync(detMissingWt.path, { recursive: true, force: true });
    rmSync(otherMissingWt.path, { recursive: true, force: true });
    // P0 dd820035fe17: missing detached worktree passing `branch` MUST fail even with force=true!
    runGitChecked(repoDir, ['branch', '-D', detMissingWt.branch]);
    runGitChecked(repoDir, ['branch', detMissingWt.branch]);
    await assert.rejects(
      () =>
        wm.cleanupWorktree({
          kind: 'share',
          path: detMissingWt.path,
          sourcePath: repoDir,
          baseRevision: detMissingWt.baseRevision,
          branch: detMissingWt.branch,
          lifecycle: 'retained',
          hasActiveOwner: false,
          force: true,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'WORKSPACE_OWNERSHIP_MISMATCH',
    );
    assert.ok(
      runGitChecked(repoDir, [
        'branch',
        '--list',
        detMissingWt.branch,
      ]).includes(detMissingWt.branch),
    );
    // Omitting `branch` still blocks non-force cleanup on unique detached HEAD commit!
    await assert.rejects(
      () =>
        wm.cleanupWorktree({
          kind: 'share',
          path: detMissingWt.path,
          sourcePath: repoDir,
          baseRevision: detMissingWt.baseRevision,
          lifecycle: 'retained',
          hasActiveOwner: false,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
    );
    // Passing caller-supplied baseRevision == detachedHeadRev MUST NOT bypass trackedRecord.baseRevision!
    await assert.rejects(
      () =>
        wm.cleanupWorktree({
          kind: 'share',
          path: detMissingWt.path,
          sourcePath: repoDir,
          baseRevision: detachedHeadRev,
          lifecycle: 'retained',
          hasActiveOwner: false,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
    );
    // Force cleanup of detMissingWt (without branch) removes ONLY detMissingWt and leaves otherMissingWt intact!
    await wm.cleanupWorktree({
      kind: 'share',
      path: detMissingWt.path,
      sourcePath: repoDir,
      baseRevision: detMissingWt.baseRevision,
      lifecycle: 'retained',
      hasActiveOwner: false,
      force: true,
    });
    const porcelainAfter = parsePorcelainWorktreePaths(
      runGitChecked(repoDir, ['worktree', 'list', '--porcelain']),
    );
    assert.equal(
      hasNormalizedPath(porcelainAfter, detMissingWt.path),
      false,
      'Targeted missing-worktree cleanup must remove target worktree from git worktree list',
    );
    assert.equal(
      hasNormalizedPath(porcelainAfter, otherMissingWt.path),
      true,
      'Targeted missing-worktree removal must NOT prune unrelated missing worktrees',
    );
    runGitChecked(repoDir, ['branch', '-D', detMissingWt.branch]);
    await wm.cleanupWorktree({
      kind: 'share',
      path: otherMissingWt.path,
      sourcePath: repoDir,
      baseRevision: otherMissingWt.baseRevision,
      branch: otherMissingWt.branch,
      lifecycle: 'retained',
      hasActiveOwner: false,
      force: true,
    });

    // P0 bf49f7e597cb: non-force missing-dir cleanup removes ONLY the targeted admin entry
    // without invoking `git worktree remove --force` and without pruning unrelated missing worktrees!
    const cleanMissingWt = await wm.createWorktree({
      ownerId: 'clean-miss',
      label: 'one',
      sourcePath: repoDir,
    });
    const siblingMissingWt = await wm.createWorktree({
      ownerId: 'clean-miss',
      label: 'two',
      sourcePath: repoDir,
    });
    rmSync(cleanMissingWt.path, { recursive: true, force: true });
    rmSync(siblingMissingWt.path, { recursive: true, force: true });
    const cleanedMissingNonForce = await wm.cleanupWorktree({
      kind: 'share',
      path: cleanMissingWt.path,
      sourcePath: repoDir,
      baseRevision: cleanMissingWt.baseRevision,
      branch: cleanMissingWt.branch,
      lifecycle: 'retained',
      hasActiveOwner: false,
      force: false,
    });
    assert.equal(cleanedMissingNonForce.removed, true);
    const porcelainNonForce = parsePorcelainWorktreePaths(
      runGitChecked(repoDir, ['worktree', 'list', '--porcelain']),
    );
    assert.equal(
      hasNormalizedPath(porcelainNonForce, cleanMissingWt.path),
      false,
      'Non-force missing-dir cleanup must unregister target worktree',
    );
    assert.equal(
      hasNormalizedPath(porcelainNonForce, siblingMissingWt.path),
      true,
      'Non-force missing-dir cleanup must preserve unrelated missing worktrees',
    );
    assert.equal(
      runGitChecked(repoDir, [
        'branch',
        '--list',
        cleanMissingWt.branch,
      ]).trim(),
      '',
      'Non-force missing-dir cleanup must delete owned clean branch',
    );
    await wm.cleanupWorktree({
      kind: 'share',
      path: siblingMissingWt.path,
      sourcePath: repoDir,
      baseRevision: siblingMissingWt.baseRevision,
      branch: siblingMissingWt.branch,
      lifecycle: 'retained',
      hasActiveOwner: false,
      force: false,
    });

    // P0 9c97448dbc44: legacy `.worktrees-registry.json` preserves original baseRevision (blocking caller
    // baseRevision bypass on detached HEAD), and corrupt legacy registry fails closed!
    const legacyWt = await wm.createWorktree({
      ownerId: 'legacy-u',
      label: 'task',
      sourcePath: repoDir,
    });
    runGitChecked(legacyWt.path, ['switch', '--detach']);
    writeFileSync(path.join(legacyWt.path, 'legacy.txt'), 'legacy\n', 'utf8');
    runGitChecked(legacyWt.path, ['add', 'legacy.txt']);
    runGitChecked(legacyWt.path, ['commit', '-m', 'legacy-detached-only']);
    const legacyHeadRev = runGitChecked(legacyWt.path, ['rev-parse', 'HEAD']);
    const metaDir = path.join(wm.getWorktreeBaseRoot(), '.worktree-meta');
    const legacyRegistryFile = path.join(
      wm.getWorktreeBaseRoot(),
      '.worktrees-registry.json',
    );
    rmSync(metaDir, { recursive: true, force: true });
    writeFileSync(
      legacyRegistryFile,
      JSON.stringify({
        schemaVersion: 1,
        worktrees: [
          {
            path: legacyWt.path,
            repoRoot: legacyWt.repoRoot,
            branch: legacyWt.branch,
            baseRevision: legacyWt.baseRevision,
            createdAt: new Date().toISOString(),
          },
        ],
      }),
      'utf8',
    );
    await assert.rejects(
      () =>
        wm.cleanupWorktree({
          kind: 'share',
          path: legacyWt.path,
          sourcePath: repoDir,
          baseRevision: legacyHeadRev,
          lifecycle: 'retained',
          hasActiveOwner: false,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
      'Legacy .worktrees-registry.json must prevent caller baseRevision bypass on detached HEAD',
    );
    // Corrupt legacy registry (when per-worktree meta is absent) MUST fail closed!
    rmSync(metaDir, { recursive: true, force: true });
    writeFileSync(legacyRegistryFile, '{corrupt legacy json', 'utf8');
    await assert.rejects(
      () =>
        wm.cleanupWorktree({
          kind: 'share',
          path: legacyWt.path,
          sourcePath: repoDir,
          baseRevision: legacyHeadRev,
          lifecycle: 'retained',
          hasActiveOwner: false,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
      'Corrupt legacy .worktrees-registry.json must fail closed for non-force cleanup',
    );
    rmSync(legacyRegistryFile, { force: true });
    await wm.cleanupWorktree({
      kind: 'share',
      path: legacyWt.path,
      sourcePath: repoDir,
      lifecycle: 'retained',
      hasActiveOwner: false,
      force: true,
    });
    runGitChecked(repoDir, ['branch', '-D', legacyWt.branch]);

    // Security P2 69ff7c6acd49: `.worktree-meta` replaced with symlink/junction MUST be rejected!
    const symDataDir = path.join(wmRoot, 'sym-data');
    const outsideDir = path.join(wmRoot, 'outside-meta-target');
    mkdirSync(symDataDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const symWm = new WorkspaceManager({ dataDir: symDataDir });
    mkdirSync(symWm.getWorktreeBaseRoot(), { recursive: true });
    symlinkSync(
      outsideDir,
      path.join(symWm.getWorktreeBaseRoot(), '.worktree-meta'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await assert.rejects(
      () =>
        symWm.createWorktree({
          ownerId: 'sym-test',
          label: 'escape',
          sourcePath: repoDir,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'FORBIDDEN_WORKTREE_METADATA',
    );
  }

  // 3. P1 6da538463e66 + P2 scheduler hardening (observer throw isolation, dispose resume, sync abort, snapshot override).
  {
    const sched = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 4,
        modelLimits: { 'anthropic/claude-sonnet': 1 },
      },
    });
    const r1 = sched.tryAcquireOrEnqueue({
      runId: 'ext-model-1',
      profileId: 'p-claude',
      access: 'read',
      target: {
        kind: 'external',
        backendId: 'native:claude-sdk',
        authMode: 'api-key',
        access: 'read',
        sandboxMode: 'read-only',
        approvalPolicy: 'read-only',
        model: { providerId: 'anthropic', modelId: 'claude-sonnet' },
      },
    });
    assert.equal(r1.acquired, true);
    const r2 = sched.tryAcquireOrEnqueue({
      runId: 'ext-model-2',
      profileId: 'p-claude',
      access: 'read',
      target: {
        kind: 'external',
        backendId: 'native:claude-sdk',
        authMode: 'api-key',
        access: 'read',
        sandboxMode: 'read-only',
        approvalPolicy: 'read-only',
        model: { modelId: 'claude-sonnet' }, // omitted providerId!
      },
    });
    assert.equal(
      r2.acquired,
      false,
      'External model omitting providerId must share model:anthropic/claude-sonnet bucket',
    );
    if (!r2.acquired) {
      assert.ok(r2.blockedBy.includes('model:anthropic/claude-sonnet'));
      r2.cancel();
      await assert.rejects(r2.wait);
    }
    if (r1.acquired) r1.lease.release();

    // P2 8457fcf530a7: throwing onScheduleEvent must NOT leak slots or hang queued wait!
    const schedThrow = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 1,
      },
    });
    const a = schedThrow.tryAcquireOrEnqueue({
      runId: 'throw-a',
      profileId: 'builtin:worker',
      access: 'read',
      target: {
        kind: 'builtin',
        providerId: 'minimax',
        modelId: 'MiniMax-M2.5',
      },
    });
    assert.equal(a.acquired, true);
    const b = schedThrow.tryAcquireOrEnqueue({
      runId: 'throw-b',
      profileId: 'builtin:worker',
      access: 'read',
      target: {
        kind: 'builtin',
        providerId: 'minimax',
        modelId: 'MiniMax-M2.5',
      },
      onScheduleEvent: (ev) => {
        if (ev.type === 'run.started') throw new Error('observer boom');
      },
    });
    assert.equal(b.acquired, false);
    if (a.acquired) a.lease.release();
    if (!b.acquired) {
      const bLease = await b.wait;
      bLease.release();
    }
    assert.equal(schedThrow.getOccupancySnapshot().globalActive, 0);

    // P2 b76e92c351f2 & 6c4b5f685230: sync abort during resume doesn't jam retries; dispose rejects resume.
    let abortOnQueued: AbortController | undefined;
    const schedResume = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 1,
      },
      onOccupancyChanged: (snap) => {
        if (snap.queuedCount === 1 && abortOnQueued) {
          const ctrl = abortOnQueued;
          abortOnQueued = undefined;
          ctrl.abort();
        }
      },
    });
    const ra = schedResume.tryAcquireOrEnqueue({
      runId: 'res-a',
      profileId: 'builtin:worker',
      access: 'read',
      waitingSlotPolicy: 'release-all',
      target: {
        kind: 'builtin',
        providerId: 'minimax',
        modelId: 'MiniMax-M2.5',
      },
    });
    assert.equal(ra.acquired, true);
    if (ra.acquired) {
      ra.lease.suspendForWaiting();
      const rb = schedResume.tryAcquireOrEnqueue({
        runId: 'res-b',
        profileId: 'builtin:worker',
        access: 'read',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.5',
        },
      });
      assert.equal(rb.acquired, true);
      abortOnQueued = new AbortController();
      await assert.rejects(ra.lease.resumeFromWaiting(abortOnQueued.signal));
      if (rb.acquired) rb.lease.release();
      // Retry MUST succeed instead of stuck 'already has a resumeFromWaiting() operation in flight'.
      const reacquired = await ra.lease.resumeFromWaiting();
      assert.ok(reacquired.includes('global'));
      ra.lease.suspendForWaiting();
      schedResume.dispose('shutdown');
      await assert.rejects(ra.lease.resumeFromWaiting());
      ra.lease.release();
    }

    // Single source of truth for profile limit: registryOverride ?? profileLimits[id] ?? globalMaxConcurrent,
    // and queued waiters dynamically read live limits without caching stale values!
    const schedOverride = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 4,
        profileLimits: { p: 3 },
      },
    });
    schedOverride.setProfileConcurrencyOverrides({ p: 1 });
    const o1 = schedOverride.tryAcquireOrEnqueue({
      runId: 'o1',
      profileId: 'p',
      access: 'read',
      target: {
        kind: 'builtin',
        providerId: 'minimax',
        modelId: 'MiniMax-M2.5',
      },
    });
    const o2 = schedOverride.tryAcquireOrEnqueue({
      runId: 'o2',
      profileId: 'p',
      access: 'read',
      target: {
        kind: 'builtin',
        providerId: 'minimax',
        modelId: 'MiniMax-M2.5',
      },
    });
    assert.equal(o1.acquired, true);
    assert.equal(o2.acquired, false);
    // Removing registry override immediately falls back to profileLimits.p (3) and wakes o2!
    schedOverride.setProfileConcurrencyOverrides({});
    const o2Lease = await o2.wait;
    const pBucket = schedOverride
      .getOccupancySnapshot()
      .buckets.find((bucket) => bucket.bucketKey === 'profile:p');
    assert.equal(pBucket?.limit, 3);
    assert.equal(pBucket?.active, 2);
    if (o1.acquired) o1.lease.release();
    o2Lease.release();
  }

  // 4. BuiltinPiWorkerDriver P1s (8bca8c0f527e, 47d9c21ae23d, b05c61f79d87, 4e6c446fcca5, 3cdfd193351b) & P2s.
  {
    const wsA = path.join(dataDir, 'ws-a');
    const wsB = path.join(dataDir, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    let abortCalls = 0;
    let abortSuccess = true;
    const permReplies: unknown[] = [];

    const makeMockCli = (
      streamFactory: () =>
        | AsyncIterable<{ dataJson?: string }>
        | Iterable<{ dataJson?: string }>,
    ): BuiltinPiCliServiceLike => ({
      createSession: async () => ({ sessionId: 'sess-new' }),
      getSession: async ({ id }) => {
        if (id === 'sess-writable-a') {
          return {
            session: { agentName: 'worker-lite', workspaceDir: wsA },
          };
        }
        return { session: { agentName: 'planner', workspaceDir: wsA } };
      },
      listModels: async () => [
        {
          providerId: 'minimax',
          modelId: 'MiniMax-M2.7',
          selected: true,
          selectedVariant: 'high',
          selectedEffort: 'high',
        },
      ],
      selectModel: async () => true,
      sendMessage: async () => ({
        ok: true,
        source: streamFactory(),
      }),
      abortSession: async () => {
        abortCalls += 1;
        return { success: abortSuccess };
      },
    });

    // P1 b05c61f79d87: fail closed when no permission interceptor is available.
    const unguardedDriver = new BuiltinPiWorkerDriver({
      getCliService: async () => makeMockCli(() => [{ dataJson: '[DONE]' }]),
    });
    await assert.rejects(
      unguardedDriver.startTurn(
        {
          runId: 'no-perm-gate',
          profileId: 'builtin:worker',
          prompt: 'hi',
          workspaceDir: wsA,
          access: 'read-write',
          target: {
            kind: 'builtin',
            providerId: 'minimax',
            modelId: 'MiniMax-M2.7',
          },
        },
        { requestPermission: async () => 'deny' },
      ),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'PERMISSION_GATE_UNAVAILABLE',
    );

    // P1 8bca8c0f527e: reusing writable session under access='read' OR wrong workspace fails closed!
    const reuseDriver = new BuiltinPiWorkerDriver({
      getCliService: async () => makeMockCli(() => [{ dataJson: '[DONE]' }]),
      bindSessionPermissionHandler: () => () => undefined,
    });
    await assert.rejects(
      reuseDriver.startTurn(
        {
          runId: 'reuse-ro-violation',
          profileId: 'builtin:planner',
          prompt: 'hi',
          workspaceDir: wsA,
          access: 'read',
          sessionId: 'sess-writable-a',
          target: {
            kind: 'builtin',
            providerId: 'minimax',
            modelId: 'MiniMax-M2.7',
          },
        },
        { requestPermission: async () => 'deny' },
      ),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'READONLY_ACCESS_VIOLATION',
    );
    await assert.rejects(
      reuseDriver.startTurn(
        {
          runId: 'reuse-ws-mismatch',
          profileId: 'builtin:planner',
          prompt: 'hi',
          workspaceDir: wsB,
          access: 'read',
          sessionId: 'sess-ro-a',
          target: {
            kind: 'builtin',
            providerId: 'minimax',
            modelId: 'MiniMax-M2.7',
          },
        },
        { requestPermission: async () => 'deny' },
      ),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'SESSION_WORKSPACE_MISMATCH',
    );

    // P1 4e6c446fcca5: premature EOF without [DONE] MUST fail, NOT complete!
    const eofDriver = new BuiltinPiWorkerDriver({
      getCliService: async () =>
        makeMockCli(() => [
          {
            dataJson: JSON.stringify({
              type: 'agent_message_chunk',
              agent_message_chunk: { msg_content: 'truncated...' },
            }),
          },
        ]),
      bindSessionPermissionHandler: () => () => undefined,
    });
    const eofHandle = await eofDriver.startTurn(
      {
        runId: 'premature-eof',
        profileId: 'builtin:planner',
        prompt: 'hi',
        workspaceDir: wsA,
        access: 'read',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.7',
        },
      },
      { requestPermission: async () => 'deny' },
    );
    const eofRes = await eofHandle.done;
    assert.equal(eofRes.status, 'failed');
    assert.ok(eofRes.error?.includes('[DONE]'));

    // P2 7eb183062d34: system_error assistant message MUST fail, NOT complete!
    const sysErrDriver = new BuiltinPiWorkerDriver({
      getCliService: async () =>
        makeMockCli(() => [
          {
            dataJson: JSON.stringify({
              type: 'agent_message',
              agent_message: {
                role: 'assistant',
                msg_content_source: 'system_error',
                msg_content: 'Quota exhausted',
              },
            }),
          },
          { dataJson: '[DONE]' },
        ]),
      bindSessionPermissionHandler: () => () => undefined,
    });
    const sysErrHandle = await sysErrDriver.startTurn(
      {
        runId: 'sys-err-msg',
        profileId: 'builtin:planner',
        prompt: 'hi',
        workspaceDir: wsA,
        access: 'read',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.7',
        },
      },
      { requestPermission: async () => 'deny' },
    );
    const sysErrRes = await sysErrHandle.done;
    assert.equal(sysErrRes.status, 'failed');
    assert.equal(sysErrRes.error, 'Quota exhausted');

    // P1 47d9c21ae23d & P1 3cdfd193351b: external signal invokes abortSession, and abortSession{success:false} => confirmed:false!
    const hangingStream = () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          dataJson: JSON.stringify({
            type: 'agent_message_chunk',
            agent_message_chunk: { msg_content: 'working' },
          }),
        };
        await new Promise(() => undefined);
      },
    });
    abortCalls = 0;
    abortSuccess = true;
    const sigDriver = new BuiltinPiWorkerDriver({
      getCliService: async () => makeMockCli(hangingStream),
      bindSessionPermissionHandler: () => () => undefined,
    });
    const extCtrl = new AbortController();
    const sigHandle = await sigDriver.startTurn(
      {
        runId: 'sig-abort-run',
        profileId: 'builtin:planner',
        prompt: 'hang',
        workspaceDir: wsA,
        access: 'read',
        signal: extCtrl.signal,
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.7',
        },
      },
      { requestPermission: async () => 'deny' },
    );
    await new Promise((r) => setTimeout(r, 20));
    extCtrl.abort();
    const sigRes = await sigHandle.done;
    assert.equal(sigRes.status, 'aborted');
    assert.equal(
      abortCalls,
      1,
      'External signal abort must call cliService.abortSession',
    );

    abortCalls = 0;
    abortSuccess = false;
    let sessionSeq = 0;
    const rejectAbortCli: BuiltinPiCliServiceLike = {
      ...makeMockCli(hangingStream),
      createSession: async () => ({ sessionId: `sess-abort-${++sessionSeq}` }),
    };
    const rejectAbortDriver = new BuiltinPiWorkerDriver({
      getCliService: async () => rejectAbortCli,
      bindSessionPermissionHandler: () => () => undefined,
    });
    const rejectAbortHandle = await rejectAbortDriver.startTurn(
      {
        runId: 'abort-false-run',
        profileId: 'builtin:planner',
        prompt: 'hang',
        workspaceDir: wsA,
        access: 'read',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.7',
        },
      },
      { requestPermission: async () => 'deny' },
    );
    await new Promise((r) => setTimeout(r, 20));
    const cancelRes = await rejectAbortHandle.cancel('stop');
    assert.equal(cancelRes.confirmed, false);
    assert.equal(abortCalls, 1);
    const unconfirmedDone = await rejectAbortHandle.done;
    assert.equal(
      unconfirmedDone.status,
      'failed',
      'Unconfirmed abortSession({success:false}) must resolve done as failed, NOT aborted',
    );
    // Retrying cancel() once runtime accepts abort MUST succeed and release session ownership!
    abortSuccess = true;
    const retryCancelRes = await rejectAbortHandle.cancel('retry-stop');
    assert.equal(retryCancelRes.confirmed, true);
    assert.equal(abortCalls, 2);

    // Security/Bug P2 eba30a124f6f + 88a436dec89d + Info 9cda82443cd1:
    // Early abortSession() that resolves AFTER sendMessage() MUST NOT confirm prematurely;
    // late_send_aborted must wait for the stale pre-send abort and issue a fresh abortSession()!
    let lateSendResolve:
      | ((
          value: Awaited<ReturnType<BuiltinPiCliServiceLike['sendMessage']>>,
        ) => void)
      | undefined;
    let firstAbortResolve:
      | ((value: { readonly success: boolean }) => void)
      | undefined;
    let lateSendAborts = 0;
    let latePermBound = false;
    const lateSendCli: BuiltinPiCliServiceLike = {
      ...makeMockCli(() => [{ dataJson: '[DONE]' }]),
      createSession: async () => ({ sessionId: 'sess-late-send' }),
      sendMessage: () =>
        new Promise((resolve) => {
          lateSendResolve = resolve;
        }),
      abortSession: () => {
        lateSendAborts += 1;
        if (lateSendAborts === 1) {
          return new Promise((resolve) => {
            firstAbortResolve = resolve;
          });
        }
        return Promise.resolve({ success: true });
      },
    };
    const lateSendDriver = new BuiltinPiWorkerDriver({
      getCliService: async () => lateSendCli,
      bindSessionPermissionHandler: () => {
        latePermBound = true;
        return () => {
          latePermBound = false;
        };
      },
    });
    const lateHandle = await lateSendDriver.startTurn(
      {
        runId: 'late-send-race-run',
        profileId: 'builtin:planner',
        prompt: 'slow send',
        workspaceDir: wsA,
        access: 'read',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.7',
        },
      },
      { requestPermission: async () => 'deny' },
    );
    try {
      await new Promise((r) => setTimeout(r, 10));
      // Start cancel while sendMessage is still in-flight (abort #1 stays pending).
      const earlyCancelPromise = lateHandle.cancel('cancel-during-send');
      assert.equal(
        await waitForCondition(() => lateSendAborts === 1, 2_000),
        true,
      );
      // Now sendMessage resolves BEFORE abort #1 returns!
      lateSendResolve?.({
        ok: true,
        source: [{ dataJson: '[DONE]' }],
      });
      lateSendResolve = undefined;
      // Now stale abort #1 resolves { success: true }: MUST still report confirmed: false
      // because it started while sendInFlight was true, and MUST trigger fresh abort #2!
      firstAbortResolve?.({ success: true });
      firstAbortResolve = undefined;
      const earlyCancel = await withTimeout(
        earlyCancelPromise,
        2_000,
        'lateHandle.cancel() must not block on pending sendMessage',
      );
      assert.equal(
        earlyCancel.confirmed,
        false,
        'Pre-send abortSession must not report confirmed: true even if sendMessage resolved first',
      );
      assert.equal(
        await waitForCondition(
          () => lateSendAborts === 2 && !latePermBound,
          2_000,
        ),
        true,
        'Late-resolving sendMessage must wait for stale abort and issue fresh late_send_aborted abort #2 before unbinding',
      );
    } finally {
      lateSendResolve?.({ ok: true, source: [{ dataJson: '[DONE]' }] });
      firstAbortResolve?.({ success: true });
    }

    // Bug P2 eabd7c51cd43 & b8ffbde79c34: synchronous sendMessage() throw and throwing unbind()
    // must BOTH release session ownership cleanly!
    let syncThrowCount = 0;
    const syncThrowCli: BuiltinPiCliServiceLike = {
      ...makeMockCli(() => [{ dataJson: '[DONE]' }]),
      createSession: async () => ({ sessionId: 'sess-sync-throw' }),
      getSession: async () => ({
        session: { agentName: 'planner', workspaceDir: wsA },
      }),
      sendMessage: () => {
        syncThrowCount += 1;
        if (syncThrowCount === 1) {
          throw new Error('sync send boom');
        }
        return Promise.resolve({
          ok: true,
          source: [{ dataJson: '[DONE]' }],
        });
      },
    };
    const syncThrowDriver = new BuiltinPiWorkerDriver({
      getCliService: async () => syncThrowCli,
      bindSessionPermissionHandler: () => () => {
        throw new Error('unbind boom');
      },
    });
    const syncThrowHandle = await syncThrowDriver.startTurn(
      {
        runId: 'sync-send-throw-1',
        profileId: 'builtin:planner',
        prompt: 'boom',
        workspaceDir: wsA,
        access: 'read',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.7',
        },
      },
      { requestPermission: async () => 'deny' },
    );
    const syncThrowRes = await syncThrowHandle.done;
    assert.equal(syncThrowRes.status, 'failed');
    assert.ok(syncThrowRes.error?.includes('sync send boom'));
    // Session MUST be released so a follow-up turn on the same sessionId succeeds cleanly!
    const followUpHandle = await syncThrowDriver.startTurn(
      {
        runId: 'sync-send-throw-2',
        profileId: 'builtin:planner',
        prompt: 'ok now',
        workspaceDir: wsA,
        access: 'read',
        sessionId: 'sess-sync-throw',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.7',
        },
      },
      { requestPermission: async () => 'deny' },
    );
    const followUpRes = await followUpHandle.done;
    assert.equal(followUpRes.status, 'completed');

    // P1 b05c61f79d87 + a5763400e403 + 48b8a9f57231 + 4c4053ad83b2 end-to-end CoreState checks!
    const permDir = path.join(dataDir, 'core-perm-intercept');
    mkdirSync(permDir, { recursive: true });
    const permServer = await startCoreServer({
      dataDir: permDir,
      runtimeMode: 'offline',
      port: 0,
      runtimeReplyBridge: {
        replyPermission: async (input) => {
          permReplies.push(input);
          return { success: true };
        },
        replyQuestionnaire: async (input) => ({
          ok: true,
          requestId: input.requestId,
          sessionId: 'sess-new',
          answeredAt: Date.now(),
        }),
      },
    });
    let releasePendingPerm: (() => void) | undefined;
    try {
      const receivedPermReqs: Array<{ readonly requestId: string }> = [];
      const pendingPermGate = new Promise<void>((resolve) => {
        releasePendingPerm = resolve;
      });
      const permCli: BuiltinPiCliServiceLike = {
        ...makeMockCli(() => ({
          async *[Symbol.asyncIterator]() {
            // Fire pending Worker permission.ask AND immediately fire a second unrelated Bunny event;
            // Core's global event pump MUST NOT block on the pending Worker human approval (48b8a9f57231)!
            await permServer.engine.handleRuntimeGlobalEvent({
              type: 'permission.ask',
              payload: {
                requestId: 'req-worker-1',
                sessionId: 'sess-new',
                agentName: 'worker-lite',
                toolName: 'bash',
                toolDescription: 'rm -rf /tmp/x',
              },
            });
            await permServer.engine.handleRuntimeGlobalEvent({
              type: 'permission.ask',
              payload: {
                requestId: 'req-bunny-unblocked',
                sessionId: 'sess-bunny-other',
                agentName: 'bunny',
                toolName: 'read',
                toolDescription: 'README.md',
              },
            });
            releasePendingPerm?.();
            await waitForCondition(() => permReplies.length >= 1, 2_000);
            yield { dataJson: '[DONE]' };
          },
        })),
        getSession: async () => ({
          session: { agentName: 'worker-lite', workspaceDir: wsA },
        }),
      };
      const scopedDriver = new BuiltinPiWorkerDriver({
        getCliService: async () => permCli,
        bindSessionPermissionHandler: (sid, handler) =>
          (
            permServer.engine as unknown as {
              bindWorkerSessionPermissionHandler: (
                s: string,
                h: typeof handler,
              ) => () => void;
            }
          ).bindWorkerSessionPermissionHandler(sid, handler),
      });
      const h = await scopedDriver.startTurn(
        {
          runId: 'worker-perm-run',
          profileId: 'builtin:worker',
          prompt: 'run bash',
          workspaceDir: wsA,
          access: 'read-write',
          target: {
            kind: 'builtin',
            providerId: 'minimax',
            modelId: 'MiniMax-M2.7',
          },
        },
        {
          // P1 4c4053ad83b2: throwing session.ready observer must be isolated and NOT leak locks/bindings!
          onStreamEvent: (ev) => {
            if (ev.type === 'session.ready') throw new Error('observer boom');
          },
          requestPermission: async (req) => {
            receivedPermReqs.push({ requestId: req.requestId });
            await pendingPermGate;
            return 'deny';
          },
        },
      );
      // P1 a5763400e403: concurrent turn targeting the same active sessionId MUST be rejected with SESSION_BUSY!
      await assert.rejects(
        scopedDriver.startTurn(
          {
            runId: 'worker-perm-concurrent-collision',
            profileId: 'builtin:worker',
            prompt: 'steal session',
            workspaceDir: wsA,
            access: 'read-write',
            sessionId: 'sess-new',
            target: {
              kind: 'builtin',
              providerId: 'minimax',
              modelId: 'MiniMax-M2.7',
            },
          },
          { requestPermission: async () => 'allow-once' },
        ),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'SESSION_BUSY',
      );
      await withTimeout(
        h.done,
        5_000,
        'Worker permission approval must not block Core global event pump',
      );
      // Assert outside the hook so assertion errors propagate cleanly (29a65aa3f381).
      assert.equal(receivedPermReqs.length, 1);
      assert.equal(receivedPermReqs[0]?.requestId, 'req-worker-1');
      assert.equal(permReplies.length, 1);
      const cards = permServer.engine.getSnapshot().state.cards;
      assert.equal(
        cards.some((c) => c.id === 'req-worker-1'),
        false,
        'Worker permission request must NOT leak as generic Bunny permission card',
      );
      assert.equal(
        cards.some((c) => c.id === 'req-bunny-unblocked'),
        true,
        'Unrelated Bunny permission event must be processed without blocking on pending Worker approval',
      );
    } finally {
      releasePendingPerm?.();
      await permServer.close();
    }

    // Bug P2 5ffb9d208754: synchronous throw from runtimeReplyBridge.replyPermission must NOT
    // surface as an unhandled Promise rejection!
    const syncPermThrowDir = path.join(dataDir, 'core-perm-sync-throw');
    mkdirSync(syncPermThrowDir, { recursive: true });
    let syncReplyAttempts = 0;
    const unhandledErrors: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledErrors.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const syncPermServer = await startCoreServer({
      dataDir: syncPermThrowDir,
      runtimeMode: 'offline',
      port: 0,
      runtimeReplyBridge: {
        replyPermission: () => {
          syncReplyAttempts += 1;
          throw new Error('sync bridge permission boom');
        },
        replyQuestionnaire: async (input) => ({
          ok: true,
          requestId: input.requestId,
          sessionId: 'sess-sync-perm',
          answeredAt: Date.now(),
        }),
      },
    });
    try {
      const unbindSyncPerm = (
        syncPermServer.engine as unknown as {
          bindWorkerSessionPermissionHandler: (
            s: string,
            h: () => Promise<'deny'>,
          ) => () => void;
        }
      ).bindWorkerSessionPermissionHandler(
        'sess-sync-perm',
        async () => 'deny',
      );
      try {
        await syncPermServer.engine.handleRuntimeGlobalEvent({
          type: 'permission.ask',
          payload: {
            requestId: 'req-sync-throw-1',
            sessionId: 'sess-sync-perm',
            agentName: 'worker-lite',
            toolName: 'bash',
            toolDescription: 'echo hi',
          },
        });
        assert.equal(
          await waitForCondition(() => syncReplyAttempts === 1, 2_000),
          true,
        );
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(
          unhandledErrors.length,
          0,
          'Synchronous throw in runtimeReplyBridge.replyPermission must never emit unhandledRejection',
        );
      } finally {
        unbindSyncPerm();
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await syncPermServer.close();
    }
  }

  // 5. Security P2 d238c55c1c74 (readonly fallback), ddab6c9d437b (probe path leak), router & registry P2s.
  {
    const catalogWithSlash: RunnableCliModelCatalog = {
      ...createSampleCatalog(),
      providers: [
        ...createSampleCatalog().providers,
        {
          id: 'custom_provider:openrouter',
          name: 'OpenRouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          keyConfigured: true,
          models: ['openai/gpt-4o'],
        },
      ],
    };
    const readonlyProfile: WorkerProfile = {
      id: 'review_only',
      name: 'Review Only',
      enabled: true,
      roleHint: 'verifier',
      costTier: 'low',
      fallbackProfileIds: ['builtin:worker'],
      target: {
        kind: 'builtin',
        providerId: 'minimax',
        modelId: 'Missing-Model',
        access: 'read',
      },
    };
    const slashProfile: WorkerProfile = {
      id: 'fast_coder',
      name: 'Fast Coder',
      enabled: true,
      roleHint: 'worker',
      costTier: 'low',
      target: {
        kind: 'builtin',
        providerId: 'custom_provider:openrouter',
        modelId: 'openai/gpt-4o',
      },
    };
    const extNoModelProfile: WorkerProfile = {
      id: 'ext_no_model',
      name: 'External No Model',
      enabled: true,
      roleHint: 'worker',
      costTier: 'low',
      target: {
        kind: 'external',
        backendId: 'native:claude-sdk',
        authMode: 'api-key',
        access: 'read-write',
        sandboxMode: 'workspace-write',
        approvalPolicy: 'host-interactive',
      },
    };
    let wsSettings: WorkerSettings = {
      routingPolicy: {
        mode: 'profiles-and-allowlist',
        autoFallback: true,
        allowCostTierUpgradeOnFallback: false,
        modelAllowlist: ['custom_provider:openrouter/openai/gpt-4o'],
        modelDenylist: ['minimax/MiniMax-M2.7'],
      },
      concurrency: createDefaultWorkerConcurrencyConfig(),
      customProfiles: [readonlyProfile, slashProfile, extNoModelProfile],
    };
    const reg = new WorkerProfileRegistry({
      getModelRoles: () => createSampleRoles(),
      getWorkerSettings: () => wsSettings,
      getRunnableCliModelCatalog: () => catalogWithSlash,
      getExternalAdapterProbe: (id) =>
        id === 'native:claude-sdk'
          ? {
              backendId: 'native:claude-sdk',
              available: true,
              healthy: true,
              authStatus: 'ready',
              supportsDynamicModel: true,
              supportsEffort: true,
              checkedAt: new Date().toISOString(),
            }
          : undefined,
    });
    const rtr = new WorkerRouter({
      registry: reg,
      getRoutingPolicy: () => wsSettings.routingPolicy,
      getRunnableCliModelCatalog: () => catalogWithSlash,
    });

    // Security P2 d238c55c1c74: read-only profile MUST NOT fall back to writable builtin:worker!
    const roFallback = rtr.resolve({ workerProfileId: 'review_only' });
    assert.equal(roFallback.ok, false);
    if (!roFallback.ok) {
      assert.equal(roFallback.code, 'NO_HEALTHY_FALLBACK');
    }

    // P2 727127ad3734: model IDs containing `/` route cleanly!
    const slashRoute = rtr.resolve({
      model: 'custom_provider:openrouter/openai/gpt-4o',
    });
    assert.equal(slashRoute.ok, true);

    // P2 7fef3e2a45de: external profile without `model` rejects reasoningEffort/variant instead of silently dropping.
    const extOverride = rtr.resolve({
      workerProfileId: 'ext_no_model',
      reasoningEffort: 'high',
    });
    assert.equal(extOverride.ok, false);

    // P2 2ab1ba6427ea & cb861a8716d7: AGENTS.md filters denylisted profiles and preserves exact underscores/colons/slashes!
    const summary = reg.renderAgentsMdSummary();
    assert.ok(summary.includes('`fast_coder`'));
    assert.ok(summary.includes('`custom_provider:openrouter/openai/gpt-4o`'));
    assert.ok(
      !summary.includes('`builtin:planner`'),
      'Denylisted builtin:planner must not appear in AGENTS.md summary',
    );

    // P2 11a36e66a31f: static-roles never falls back to custom profiles!
    wsSettings = {
      ...wsSettings,
      routingPolicy: {
        mode: 'static-roles',
        autoFallback: true,
        allowCostTierUpgradeOnFallback: false,
      },
      builtinProfileOverrides: {
        'builtin:worker': {
          enabled: false,
          fallbackProfileIds: ['fast_coder'],
        },
      },
    };
    const staticFallback = rtr.resolve({ roleHint: 'worker' });
    assert.equal(staticFallback.ok, false);

    // Security P2 ddab6c9d437b: backslash AND forward-slash host paths NEVER leak in public probe!
    const leakyProbe = toPublicExternalWorkerProbe({
      backendId: 'native:claude-sdk',
      available: false,
      healthy: false,
      authStatus: 'unknown',
      supportsDynamicModel: false,
      supportsEffort: false,
      resolvedExecutable: 'C:\\Users\\secret\\bin\\claude.exe',
      reason: 'spawn C:\\Users\\secret\\bin\\claude.exe ENOENT',
      checkedAt: new Date().toISOString(),
    });
    assert.equal('resolvedExecutable' in leakyProbe, false);
    assert.equal(leakyProbe.reason?.includes('secret'), false);
    assert.equal(leakyProbe.reason?.includes('claude.exe'), false);
    const leakyFwdSlashProbe = toPublicExternalWorkerProbe({
      backendId: 'native:claude-sdk',
      available: false,
      healthy: false,
      authStatus: 'unknown',
      supportsDynamicModel: false,
      supportsEffort: false,
      reason: 'spawn C:/Users/alice/bin/tool.exe ENOENT',
      checkedAt: new Date().toISOString(),
    });
    assert.equal(leakyFwdSlashProbe.reason?.includes('alice'), false);
    assert.equal(leakyFwdSlashProbe.reason?.includes('tool.exe'), false);
    const leakyColonPosixProbe = toPublicExternalWorkerProbe({
      backendId: 'native:claude-sdk',
      available: false,
      healthy: false,
      authStatus: 'unknown',
      supportsDynamicModel: false,
      supportsEffort: false,
      reason: 'ENOENT:/home/alice/bin/tool',
      checkedAt: new Date().toISOString(),
    });
    assert.equal(leakyColonPosixProbe.reason?.includes('/home/alice'), false);
    assert.equal(
      leakyColonPosixProbe.reason,
      'External adapter executable was not found on this host.',
    );
    // Security P2 faa8d6140e5c: `//`-prefixed host paths & `file:///` URIs MUST also be sanitized,
    // while harmless `https://` doc links stay preserved!
    const leakyDoubleSlashProbe = toPublicExternalWorkerProbe({
      backendId: 'native:claude-sdk',
      available: false,
      healthy: false,
      authStatus: 'unknown',
      supportsDynamicModel: false,
      supportsEffort: false,
      reason: 'ENOENT://home/alice/bin/tool',
      checkedAt: new Date().toISOString(),
    });
    assert.equal(leakyDoubleSlashProbe.reason?.includes('alice'), false);
    assert.equal(
      leakyDoubleSlashProbe.reason,
      'External adapter executable was not found on this host.',
    );
    const leakyFileUriProbe = toPublicExternalWorkerProbe({
      backendId: 'native:claude-sdk',
      available: false,
      healthy: false,
      authStatus: 'unknown',
      supportsDynamicModel: false,
      supportsEffort: false,
      reason: 'Failed to load file:///home/alice/bin/tool',
      checkedAt: new Date().toISOString(),
    });
    assert.equal(leakyFileUriProbe.reason?.includes('alice'), false);
    assert.equal(leakyFileUriProbe.reason, 'External adapter probe failed.');
    const safeHttpDocsProbe = toPublicExternalWorkerProbe({
      backendId: 'native:claude-sdk',
      available: false,
      healthy: false,
      authStatus: 'unauthenticated',
      supportsDynamicModel: false,
      supportsEffort: false,
      reason: 'Not logged in; see https://docs.example.com/auth',
      checkedAt: new Date().toISOString(),
    });
    assert.equal(
      safeHttpDocsProbe.reason,
      'Not logged in; see https://docs.example.com/auth',
    );
  }

  // 6. ProcessManager P2s (pre-entry flags, quoted args with spaces, dotted win32 bin, pooled-daemon cancel fail, retained records).
  {
    const pmDir = path.join(dataDir, 'pm-hardening');
    mkdirSync(pmDir, { recursive: true });
    const entryJs = path.join(pmDir, 'worker.js');
    writeFileSync(entryJs, 'console.log("ok");\n', 'utf8');

    // Pre-entry Node flags + quoted args with spaces + explicit empty arg ""
    const flagCmd = path.join(pmDir, 'flags.cmd');
    writeFileSync(
      flagCmd,
      '@ECHO off\r\nnode --no-warnings "%~dp0\\worker.js" --config "C:\\Program Files\\worker.json" "" %*\r\n',
      'utf8',
    );
    const unpackedFlags = unpackCmdShim(flagCmd, process.env, process.execPath);
    assert.deepEqual(unpackedFlags.args, [
      '--no-warnings',
      entryJs,
      '--config',
      'C:\\Program Files\\worker.json',
      '',
    ]);

    // Dotted Windows command resolves `.cmd` instead of sibling POSIX script!
    const dotPosix = path.join(pmDir, 'worker.cli');
    const dotCmd = path.join(pmDir, 'worker.cli.cmd');
    writeFileSync(dotPosix, '#!/bin/sh\necho posix\n', 'utf8');
    writeFileSync(
      dotCmd,
      '@ECHO off\r\nnode "%~dp0\\worker.js" %*\r\n',
      'utf8',
    );
    const resolvedDot = resolveWindowsSafeCommand(
      'worker.cli',
      [],
      { PATH: pmDir, PATHEXT: '.EXE;.CMD' },
      process.execPath,
      'win32',
    );
    assert.equal(resolvedDot.unpackedFromShim, true);
    assert.equal(resolvedDot.resolvedExecutable, entryJs);

    // Pooled daemon with missing or throwing onGracefulCancel returns confirmed: false!
    const pm = new WindowsSafeProcessManager({
      dataDir: path.join(pmDir, 'pm-data'),
    });
    const sleeper = path.join(pmDir, 'sleep.cjs');
    writeFileSync(sleeper, 'setInterval(() => {}, 1000);\n', 'utf8');
    const daemonFail = await pm.spawnManaged({
      runId: 'daemon-fail-cancel',
      command: 'node',
      args: [sleeper],
      cwd: pmDir,
      ownership: 'pooled-daemon',
      onGracefulCancel: async () => {
        throw new Error('protocol disconnected');
      },
    });
    const failCancel = await daemonFail.cancel('interrupt');
    assert.equal(failCancel.confirmed, false);
    assert.equal(defaultIsPidAlive(daemonFail.pid), true);
    await pm.disposeAll();

    // Already-exited handle MUST NOT invoke killProcessTree on cancel() or terminateTree()
    // even if isPidAlive returns true (simulating OS PID reuse after child exit).
    let exitedKillCalls = 0;
    const pmExited = new WindowsSafeProcessManager({
      dataDir: path.join(pmDir, 'pm-exited-guard'),
      isPidAlive: () => true,
      killProcessTree: async () => {
        exitedKillCalls += 1;
      },
    });
    const exitedHandle = await pmExited.spawnManaged({
      runId: 'already-exited-run',
      command: 'node',
      args: [entryJs],
      cwd: pmDir,
      ownership: 'per-run',
    });
    await exitedHandle.exit;
    const exitedCancel = await exitedHandle.cancel('after-exit');
    const exitedTerm = await exitedHandle.terminateTree('after-exit');
    assert.equal(exitedCancel.confirmed, true);
    assert.equal(exitedTerm.confirmed, true);
    assert.equal(
      exitedKillCalls,
      0,
      'cancel()/terminateTree() on an already-exited handle must never invoke killProcessTree',
    );
    await pmExited.disposeAll();
  }

  // 7. Defaults P2s (9e134b674d57, bfb6e43167ba, 044b848ea837, 98c8f66a3bd0, c3f67642b6b0).
  {
    const normalizedConc = validateWorkerConcurrencyConfig({
      providerAuthLimits: { 'minimax_api:api-key': 1 },
      modelLimits: { 'minimax_api/MiniMax-M2.7': 1 },
    });
    assert.equal(normalizedConc.providerAuthLimits['minimax:api-key'], 1);
    const aliasSched = new WorkerConcurrencyScheduler({
      config: normalizedConc,
    });
    assert.equal(aliasSched.getBucketLimit('model:minimax/MiniMax-M2.7'), 1);

    assert.throws(
      () =>
        validateWorkerSettings({
          routingPolicy: { mode: 'profiles-only', autoFallback: false },
          concurrency: {},
          customProfiles: null,
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'VALIDATION_ERROR',
    );

    const sanitizedPartial = sanitizeStoredWorkerSettings({
      routingPolicy: {
        mode: 'static-roles',
        autoFallback: 'not-a-bool',
        modelDenylist: ['minimax/MiniMax-M2.7'],
      },
      customProfiles: Array.from({ length: 70 }, (_, idx) => ({
        id: `prof-${idx}`,
        name: `Profile ${idx}`,
        enabled: true,
        roleHint: 'worker',
        costTier: 'low',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.5',
        },
      })),
    });
    assert.equal(sanitizedPartial.routingPolicy.mode, 'static-roles');
    assert.deepEqual(sanitizedPartial.routingPolicy.modelDenylist, [
      'minimax/MiniMax-M2.7',
    ]);
    assert.equal(sanitizedPartial.customProfiles.length, 64);

    // Confirm SettingsStore persists after sanitizing >64 profiles.
    const capDir = path.join(dataDir, 'cap-64-store');
    mkdirSync(capDir, { recursive: true });
    writeFileSync(
      path.join(capDir, 'settings.json'),
      JSON.stringify({
        workers: {
          routingPolicy: { mode: 'profiles-only', autoFallback: false },
          concurrency: createDefaultWorkerConcurrencyConfig(),
          customProfiles: Array.from({ length: 70 }, (_, idx) => ({
            id: `prof-${idx}`,
            name: `Profile ${idx}`,
            enabled: true,
            roleHint: 'worker',
            costTier: 'low',
            target: {
              kind: 'builtin',
              providerId: 'minimax',
              modelId: 'MiniMax-M2.5',
            },
          })),
        },
      }),
      'utf8',
    );
    const store = new SettingsStore(capDir);
    const updated = store.updateWorkerSettings((cur) => ({
      ...cur,
      concurrency: { ...cur.concurrency, globalMaxConcurrent: 2 },
    }));
    assert.equal(updated.concurrency.globalMaxConcurrent, 2);
    assert.equal(updated.customProfiles.length, 64);
  }
}

async function testWpEHygieneRegressions(dataDir: string): Promise<void> {
  // 1. WP-E1: resolveSafeWorktreeBaseRoot rejects placing worktrees inside ANY Git repository
  //    or any explicit excludedRepoRoots, while permitting normal isolated temp dirs.
  const eRoot = path.join(dataDir, 'wp-e-hygiene');
  mkdirSync(eRoot, { recursive: true });
  const anyRepo = path.join(eRoot, 'any-git-repo');
  mkdirSync(anyRepo, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: anyRepo });
  writeFileSync(path.join(anyRepo, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: anyRepo });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--quiet',
      '-m',
      'init',
    ],
    { cwd: anyRepo },
  );

  assert.equal(
    findEnclosingGitRepoRoot(path.join(anyRepo, 'nested', 'nonexistent')),
    findEnclosingGitRepoRoot(anyRepo),
    'findEnclosingGitRepoRoot must walk upward through nonexistent children to detect enclosing .git',
  );
  const eDataDir = path.join(eRoot, 'isolated-data');
  mkdirSync(eDataDir, { recursive: true });
  assert.throws(
    () =>
      resolveSafeWorktreeBaseRoot({
        dataDir: eDataDir,
        worktreeBaseRoot: path.join(anyRepo, 'worktrees'),
      }),
    (err: unknown) =>
      err instanceof HttpError &&
      err.code === 'FORBIDDEN_WORKTREE_ROOT' &&
      /inside Git repository/u.test(err.message),
    'resolveSafeWorktreeBaseRoot must reject placing worktree root inside any Git repo',
  );

  const nonGitExcluded = path.join(eRoot, 'excluded-root');
  mkdirSync(nonGitExcluded, { recursive: true });
  assert.throws(
    () =>
      resolveSafeWorktreeBaseRoot({
        dataDir: eDataDir,
        worktreeBaseRoot: path.join(nonGitExcluded, 'wt'),
        excludedRepoRoots: [nonGitExcluded],
      }),
    (err: unknown) =>
      err instanceof HttpError &&
      err.code === 'FORBIDDEN_WORKTREE_ROOT' &&
      /excluded repository root/u.test(err.message),
    'resolveSafeWorktreeBaseRoot must reject excludedRepoRoots',
  );

  // Normal temp dir outside any git repo succeeds.
  const okRoot = resolveSafeWorktreeBaseRoot({ dataDir: eDataDir });
  assert.ok(okRoot.endsWith('worktrees'));

  // 2. WP-E7: sanitizeSlug deterministic hash for distinct non-ASCII labels + bounded collision retry
  const slugA = sanitizeSlug('前端工程师', 20);
  const slugB = sanitizeSlug('后端工程师', 20);
  const slugA2 = sanitizeSlug('前端工程师', 20);
  assert.match(slugA, /^w-[0-9a-f]{8}$/u);
  assert.match(slugB, /^w-[0-9a-f]{8}$/u);
  assert.equal(slugA, slugA2, 'sanitizeSlug hash must be deterministic');
  assert.notEqual(
    slugA,
    slugB,
    'Distinct non-ASCII labels must not collapse to the same slug',
  );
  assert.equal(sanitizeSlug('   ', 20), 'worker');
  assert.equal(sanitizeSlug('alpha-worker', 20), 'alpha-worker');

  // Verify collision re-check retries past colliding dir & colliding git branch.
  const collisionDataDir = path.join(eRoot, 'collision-data');
  mkdirSync(collisionDataDir, { recursive: true });
  const suffixQueue = ['aaa111', 'bbb222', 'ccc333'];
  let suffixIdx = 0;
  const wm = new WorkspaceManager({
    dataDir: collisionDataDir,
    generateSuffix: () => suffixQueue[suffixIdx++] ?? 'zzz999',
  });
  const firstWt = await wm.createWorktree({
    sourcePath: anyRepo,
    ownerId: 'owner1',
    label: '前端工程师',
  });
  // Pre-occupy the first collision dir (`aaa111`) and pre-create the second collision branch (`bbb222`)
  const expectedShortLabel = sanitizeSlug('前端工程师', 20);
  const occupiedDir = path.join(
    path.dirname(firstWt.path),
    `wt-owner1-${expectedShortLabel}-aaa111`,
  );
  mkdirSync(occupiedDir, { recursive: true });
  execFileSync(
    'git',
    ['branch', `worker/owner1/${expectedShortLabel}-bbb222`],
    { cwd: anyRepo },
  );

  const secondWt = await wm.createWorktree({
    sourcePath: anyRepo,
    ownerId: 'owner1',
    label: '前端工程师',
  });
  assert.equal(
    secondWt.branch,
    `worker/owner1/${expectedShortLabel}-ccc333`,
    'createWorktree must re-check collisions and skip both occupied directory and existing branch',
  );
  assert.notEqual(secondWt.path, firstWt.path);

  // Exhausting all 16 collision attempts must throw WORKTREE_NAME_COLLISION.
  const exhaustWm = new WorkspaceManager({
    dataDir: collisionDataDir,
    generateSuffix: () => 'aaa111',
  });
  await assert.rejects(
    () =>
      exhaustWm.createWorktree({
        sourcePath: anyRepo,
        ownerId: 'owner1',
        label: '前端工程师',
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'WORKTREE_NAME_COLLISION',
    'createWorktree must fail cleanly with WORKTREE_NAME_COLLISION after bounded retries',
  );

  // Clean up worktrees created against anyRepo.
  await wm.cleanupWorktree({
    kind: 'share',
    path: firstWt.path,
    sourcePath: anyRepo,
    baseRevision: firstWt.baseRevision,
    branch: firstWt.branch,
    lifecycle: 'retained',
    hasActiveOwner: false,
    force: true,
  });
  await wm.cleanupWorktree({
    kind: 'share',
    path: secondWt.path,
    sourcePath: anyRepo,
    baseRevision: secondWt.baseRevision,
    branch: secondWt.branch,
    lifecycle: 'retained',
    hasActiveOwner: false,
    force: true,
  });

  // 3. WP-E8: Linux raw /proc/<pid>/stat start ticks parsing & drift-free orphan detection
  const statStandard =
    '12345 (node) S 1 12345 12345 0 -1 4194304 100 0 0 0 10 5 0 0 20 0 4 0 987654321 1000000 500';
  assert.equal(parseLinuxProcStatStartTicks(statStandard), 987654321);
  const statWeirdComm =
    '42 (my (app) worker) R 1 42 42 0 -1 4194304 1 2 3 4 5 6 7 8 9 10 11 12 44556677 1000 200';
  assert.equal(parseLinuxProcStatStartTicks(statWeirdComm), 44556677);
  assert.equal(
    parseLinuxProcStatStartTicks('corrupt-line-no-paren'),
    undefined,
  );

  const ticksDataDir = path.join(eRoot, 'linux-ticks-pm');
  mkdirSync(path.join(ticksDataDir, 'workers'), { recursive: true });
  const killedPids: number[] = [];

  // Persist 5 synthetic active-runs entries covering:
  //  - same bootId + exact tick match despite large ms drift -> MUST kill (ticks win over NTP/ms drift!)
  //  - same bootId + 1-tick mismatch despite identical ms -> MUST skip as pid-reused!
  //  - different bootId (host reboot!) + identical PID & ticks -> MUST skip as pid-reused (NEVER kill!)
  //  - dead/reused owner detected via ownerStartTicks mismatch -> MUST allow orphan kill!
  //  - legacy entry without processStartTicks -> MUST remain backward compatible via processStartTimeMs!
  const CURRENT_BOOT_ID = 'boot-uuid-current-2027';
  const PREVIOUS_BOOT_ID = 'boot-uuid-previous-2026';
  writeFileSync(
    path.join(ticksDataDir, 'workers', 'active-runs.json'),
    JSON.stringify({
      schemaVersion: 1,
      runs: [
        {
          runId: 'tick-exact-match',
          pid: 51001,
          processStartTimeMs: 1_700_000_000_000,
          processStartTimeSource: 'os',
          processStartTicks: 123_456,
          linuxBootId: CURRENT_BOOT_ID,
          ownership: 'per-run',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'tick-1-drift-reused',
          pid: 51002,
          processStartTimeMs: 1_700_000_000_000,
          processStartTimeSource: 'os',
          processStartTicks: 222_222,
          linuxBootId: CURRENT_BOOT_ID,
          ownership: 'per-run',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'cross-reboot-same-ticks',
          pid: 51005,
          processStartTimeMs: 1_700_000_000_000,
          processStartTimeSource: 'os',
          processStartTicks: 555_555,
          linuxBootId: PREVIOUS_BOOT_ID,
          ownership: 'per-run',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'owner-tick-reused-orphan',
          pid: 51003,
          processStartTimeMs: 1_700_000_000_000,
          processStartTimeSource: 'os',
          processStartTicks: 333_333,
          linuxBootId: CURRENT_BOOT_ID,
          ownerPid: 59999,
          ownerStartTimeMs: 1_700_000_000_000,
          ownerStartTicks: 888_888,
          ownership: 'per-run',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'legacy-ms-only',
          pid: 51004,
          processStartTimeMs: 1_700_000_000_000,
          processStartTimeSource: 'os',
          ownership: 'per-run',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
      ],
    }),
    'utf8',
  );

  const livePids = new Set([51001, 51002, 51003, 51004, 51005, 59999]);
  const tickPm = new WindowsSafeProcessManager({
    dataDir: ticksDataDir,
    isPidAlive: (pid) => livePids.has(pid),
    // Deliberately return huge ms drift for 51001 and exact ms for 51002 to prove ticks + bootId govern!
    queryProcessStartTimeMs: async (pid) => {
      if (pid === 51001) return 1_700_000_999_999;
      if (pid === 51002) return 1_700_000_000_000;
      if (pid === 51004) return 1_700_000_000_010;
      return 1_700_000_000_000;
    },
    queryLinuxBootId: () => CURRENT_BOOT_ID,
    queryLinuxProcessStartTicks: (pid) => {
      if (pid === 51001) return 123_456; // exact match in same boot
      if (pid === 51002) return 222_223; // +1 tick -> reused PID!
      if (pid === 51003) return 333_333; // exact match in same boot
      if (pid === 51005) return 555_555; // identical ticks, but different bootId!
      if (pid === 59999) return 999_999; // owner PID reused!
      return undefined;
    },
    killProcessTree: async (pid) => {
      killedPids.push(pid);
      livePids.delete(pid);
    },
  });

  const actions = await tickPm.recoverOrphanedRuns();
  const byId = new Map(actions.map((a) => [a.runId, a.outcome]));
  assert.equal(
    byId.get('tick-exact-match'),
    'killed',
    'Exact raw start-tick match in same boot must kill orphan even when ms conversion drifted',
  );
  assert.equal(
    byId.get('tick-1-drift-reused'),
    'skipped-pid-reused',
    'Even a 1-tick mismatch must refuse kill as PID reuse',
  );
  assert.equal(
    byId.get('cross-reboot-same-ticks'),
    'skipped-pid-reused',
    'Host reboot (linuxBootId mismatch) must refuse kill even if PID and start ticks coincide',
  );
  assert.equal(
    byId.get('owner-tick-reused-orphan'),
    'killed',
    'Owner PID reuse detected by ownerStartTicks mismatch must allow orphan cleanup',
  );
  assert.equal(
    byId.get('legacy-ms-only'),
    'killed',
    'Legacy active-runs.json entries without processStartTicks must stay backward compatible',
  );
  assert.deepEqual(
    killedPids.sort((a, b) => a - b),
    [51001, 51003, 51004],
  );

  // Verify spawn persists raw `processStartTicks`, `ownerStartTicks`, and `linuxBootId` into active-runs.json.
  const spawnTicksDir = path.join(eRoot, 'linux-ticks-spawn');
  mkdirSync(spawnTicksDir, { recursive: true });
  const spawnPm = new WindowsSafeProcessManager({
    dataDir: spawnTicksDir,
    queryLinuxBootId: () => CURRENT_BOOT_ID,
    queryLinuxProcessStartTicks: (pid) =>
      pid === process.pid ? 777_001 : 777_002,
  });
  const handle = await spawnPm.spawnManaged({
    runId: 'spawn-ticks-check',
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 5000)'],
    cwd: spawnTicksDir,
    ownership: 'per-run',
  });
  try {
    const persisted = spawnPm.readPersistedActiveRuns();
    const rec = persisted.find((r) => r.runId === 'spawn-ticks-check');
    assert.ok(rec, 'Spawned process must be persisted in active-runs.json');
    assert.equal(rec.processStartTimeSource, 'os');
    assert.equal(rec.processStartTicks, 777_002);
    assert.equal(rec.ownerStartTicks, 777_001);
    assert.equal(rec.linuxBootId, CURRENT_BOOT_ID);
  } finally {
    await handle.terminateTree('test-cleanup');
  }
}

async function testWpBSchedulerAndLeaseCorrectness(
  dataDir: string,
): Promise<void> {
  const virtualNow = 2_000_000;
  const dirA = path.join(dataDir, 'wpb-ws-parent');
  const dirSub = path.join(dirA, 'nested-child');
  const dirSibling = path.join(dataDir, 'wpb-ws-parent-sibling');
  mkdirSync(dirSub, { recursive: true });
  mkdirSync(dirSibling, { recursive: true });

  const builtinTarget = {
    kind: 'builtin' as const,
    providerId: 'minimax',
    modelId: 'MiniMax-M2.5',
  };

  // 1. Builtin writer A suspended under 'release-all' MUST retain workspace:* lock so writer B stays queued!
  {
    const sched = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 4,
      },
      now: () => virtualNow,
    });
    const writerA = sched.tryAcquireOrEnqueue({
      runId: 'wpb-writer-a',
      profileId: 'builtin:worker',
      target: builtinTarget,
      access: 'read-write',
      workspaceDir: dirA,
      isIsolatedGitWorktree: false,
      waitingSlotPolicy: 'release-all',
    });
    assert.equal(writerA.acquired, true);

    const writerB = sched.tryAcquireOrEnqueue({
      runId: 'wpb-writer-b',
      profileId: 'builtin:worker',
      target: builtinTarget,
      access: 'read-write',
      workspaceDir: dirA,
      isIsolatedGitWorktree: false,
      waitingSlotPolicy: 'release-all',
    });
    assert.equal(writerB.acquired, false);
    assert.ok(writerB.blockedBy.some((b) => b.startsWith('workspace:')));

    const released = writerA.lease.suspendForWaiting();
    assert.ok(
      released.includes('global'),
      'suspendForWaiting should release LLM/quota global bucket',
    );
    assert.ok(
      !released.some((b) => b.startsWith('workspace:')),
      'suspendForWaiting must NEVER release workspace:* write lock even under release-all',
    );
    assert.equal(
      sched.getOccupancySnapshot().queuedCount,
      1,
      'Same-directory writer B must remain queued while writer A is suspended in approval',
    );

    writerA.lease.release();
    const leaseB = await writerB.wait;
    leaseB.release();
    sched.dispose();
  }

  // 2. Workspace bucket prefix conflict (parent <-> child blocks, sibling does NOT block)
  {
    const sched = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 4,
      },
      now: () => virtualNow,
    });
    const parentWriter = sched.tryAcquireOrEnqueue({
      runId: 'wpb-parent',
      profileId: 'builtin:worker',
      target: builtinTarget,
      access: 'read-write',
      workspaceDir: dirA,
      isIsolatedGitWorktree: false,
    });
    assert.equal(parentWriter.acquired, true);

    const childWriter = sched.tryAcquireOrEnqueue({
      runId: 'wpb-child',
      profileId: 'builtin:worker',
      target: builtinTarget,
      access: 'read-write',
      workspaceDir: dirSub,
      isIsolatedGitWorktree: false,
    });
    assert.equal(
      childWriter.acquired,
      false,
      'Child workspace write must be blocked while parent workspace write lock is held',
    );
    assert.ok(childWriter.blockedBy.some((b) => b.startsWith('workspace:')));

    // Sibling with shared string prefix (`wpb-ws-parent-sibling` vs `wpb-ws-parent`) must NOT conflict!
    const siblingWriter = sched.tryAcquireOrEnqueue({
      runId: 'wpb-sibling',
      profileId: 'builtin:worker',
      target: builtinTarget,
      access: 'read-write',
      workspaceDir: dirSibling,
      isIsolatedGitWorktree: false,
    });
    assert.equal(
      siblingWriter.acquired,
      true,
      'Sibling directory with similar name prefix must NOT conflict on workspace write lock',
    );
    siblingWriter.lease.release();

    // Release parent -> child acquires -> now a new parent writer must be blocked by child!
    parentWriter.lease.release();
    const childLease = await childWriter.wait;
    const parentWriter2 = sched.tryAcquireOrEnqueue({
      runId: 'wpb-parent-2',
      profileId: 'builtin:worker',
      target: builtinTarget,
      access: 'read-write',
      workspaceDir: dirA,
      isIsolatedGitWorktree: false,
    });
    assert.equal(
      parentWriter2.acquired,
      false,
      'Parent workspace write must be blocked while child workspace write lock is held',
    );
    childLease.release();
    const parentLease2 = await parentWriter2.wait;
    parentLease2.release();
    sched.dispose();
  }

  // 3. Partial concurrency config update preserves defaults & explicit null deletes key
  {
    const base = createDefaultWorkerConcurrencyConfig();
    const partial = validateWorkerConcurrencyConfig(
      {
        adapterLimits: { 'native:claude-sdk': 3 },
        providerAuthLimits: { 'minimax:api-key': 1 },
        backendLimits: { builtin: 6 },
      },
      base,
    );
    assert.equal(partial.adapterLimits['native:claude-sdk'], 3);
    assert.equal(
      partial.adapterLimits['acp:gemini'],
      base.adapterLimits['acp:gemini'],
      'Partial adapterLimits update must preserve default entries for omitted adapters',
    );
    assert.equal(
      partial.providerAuthLimits['*:local-cli-session'],
      base.providerAuthLimits['*:local-cli-session'],
      'Partial providerAuthLimits update must preserve default wildcard entries',
    );
    assert.equal(
      partial.backendLimits['external-acp'],
      base.backendLimits['external-acp'],
      'Partial backendLimits update must preserve omitted backend defaults',
    );

    const removed = validateWorkerConcurrencyConfig(
      {
        adapterLimits: { 'native:claude-sdk': null },
      },
      partial,
    );
    assert.equal(
      Object.hasOwn(removed.adapterLimits, 'native:claude-sdk'),
      false,
      'Explicit null in partial concurrency update must delete the key',
    );
    assert.equal(
      removed.adapterLimits['acp:gemini'],
      base.adapterLimits['acp:gemini'],
      'Deleting one key with null must preserve sibling keys',
    );

    // End-to-end check through CoreServer + SettingsStore + WorkerService (`PUT /v1/workers/concurrency`):
    // Deleting a factory-default key with explicit `null` MUST survive SettingsStore.updateWorkerSettings
    // validation and disk persistence (must NOT be silently resurrected by factory defaults!).
    const concHttpDir = path.join(dataDir, 'wpb-conc-http-e2e');
    const concServer = await startCoreServer({
      dataDir: concHttpDir,
      port: 0,
      runtimeMode: 'offline',
      writeIpcFile: false,
    });
    try {
      const patchRes = await rawHttpRequest({
        port: concServer.port,
        method: 'PUT',
        path: '/v1/workers/concurrency',
        headers: authHeaders(concServer.ownerToken, concServer.port),
        body: JSON.stringify({
          adapterLimits: { 'native:claude-sdk': 3 },
        }),
      });
      assert.equal(patchRes.status, 200);
      const afterPatch = patchRes.json<WorkerConcurrencyConfig>();
      assert.equal(afterPatch.adapterLimits['native:claude-sdk'], 3);
      assert.equal(
        afterPatch.adapterLimits['acp:gemini'],
        base.adapterLimits['acp:gemini'],
        'PUT /v1/workers/concurrency partial adapterLimits must preserve omitted default keys',
      );

      const delKeyRes = await rawHttpRequest({
        port: concServer.port,
        method: 'PUT',
        path: '/v1/workers/concurrency',
        headers: authHeaders(concServer.ownerToken, concServer.port),
        body: JSON.stringify({
          adapterLimits: { 'acp:gemini': null },
          providerAuthLimits: { '*:cloud-iam': null },
        }),
      });
      assert.equal(delKeyRes.status, 200);
      const afterDel = delKeyRes.json<WorkerConcurrencyConfig>();
      assert.equal(
        Object.hasOwn(afterDel.adapterLimits, 'acp:gemini'),
        false,
        'Explicit null delete of factory-default adapterLimits key must persist through SettingsStore',
      );
      assert.equal(
        Object.hasOwn(afterDel.providerAuthLimits, '*:cloud-iam'),
        false,
        'Explicit null delete of factory-default providerAuthLimits key must persist through SettingsStore',
      );
      assert.equal(afterDel.adapterLimits['native:claude-sdk'], 3);
      assert.equal(
        afterDel.providerAuthLimits['*:local-cli-session'],
        base.providerAuthLimits['*:local-cli-session'],
      );

      const getAfterDel = await rawHttpRequest({
        port: concServer.port,
        method: 'GET',
        path: '/v1/workers/concurrency',
        headers: authHeaders(concServer.ownerToken, concServer.port),
      });
      assert.equal(getAfterDel.status, 200);
      const persistedConc = getAfterDel.json<WorkerConcurrencyConfig>();
      assert.equal(
        Object.hasOwn(persistedConc.adapterLimits, 'acp:gemini'),
        false,
      );
      assert.equal(
        Object.hasOwn(persistedConc.providerAuthLimits, '*:cloud-iam'),
        false,
      );
    } finally {
      await concServer.close();
    }
  }

  // 4. 429 retryAfterMs cap increased to 10 minutes (600_000ms), cooldown timer re-arms when
  //    now < untilMs, and BuiltinPiWorkerDriver emits rate_limited on 429
  {
    let rearmClock = virtualNow;
    const sched = new WorkerConcurrencyScheduler({ now: () => rearmClock });
    const cd5m = sched.recordRateLimit('provider:minimax:api-key', {
      retryAfterMs: 300_000,
    });
    assert.equal(
      cd5m.cooldownUntilMs,
      rearmClock + 300_000,
      'Explicit retryAfterMs up to 10 minutes must not be clamped to 60s',
    );
    const cd15m = sched.recordRateLimit('provider:anthropic:api-key', {
      retryAfterMs: 900_000,
    });
    assert.equal(
      cd15m.cooldownUntilMs,
      rearmClock + 600_000,
      'Explicit retryAfterMs must be capped at 10 minutes (600_000ms)',
    );

    // Cooldown expiry timer re-arm check: timer fires while virtual clock is still behind untilMs,
    // re-arms itself, and drains waiter once clock reaches untilMs (without manual tick()).
    sched.clearRateLimit('provider:minimax:api-key');
    sched.recordRateLimit('provider:minimax:api-key', { retryAfterMs: 25 });
    const blockedByRl = sched.tryAcquireOrEnqueue({
      runId: 'wpb-rearm-waiter',
      profileId: 'builtin:worker',
      target: builtinTarget,
      access: 'read',
    });
    assert.equal(blockedByRl.acquired, false);
    // Let first 25ms timer fire while rearmClock has NOT advanced -> must stay queued & re-arm!
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sched.getOccupancySnapshot().queuedCount, 1);
    // Now advance rearmClock past untilMs -> re-armed timer wakes waiter automatically!
    rearmClock += 30;
    const rearmedLease = await Promise.race([
      blockedByRl.wait,
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error('Re-armed cooldown timer did not wake queued waiter'),
            ),
          1_500,
        ),
      ),
    ]);
    assert.equal(rearmedLease.runId, 'wpb-rearm-waiter');
    rearmedLease.release();
    sched.dispose();

    const rateLimitEvents: Array<{
      readonly bucketHint?: string;
      readonly retryAfterMs?: number;
    }> = [];
    const mockCli429: BuiltinPiCliServiceLike = {
      createSession: async () => ({ sessionId: 'sess-429' }),
      listModels: async () => [
        { providerId: 'minimax_api', modelId: 'MiniMax-M2.5', selected: true },
      ],
      selectModel: async () => true,
      sendMessage: async () => ({
        ok: true,
        source: [
          {
            dataJson: JSON.stringify({
              type: 'error',
              message:
                'HTTP 429 Too Many Requests: rate limit exceeded, retry after 3s',
            }),
          },
        ],
      }),
      abortSession: async () => ({ success: true }),
    };
    const driver429 = new BuiltinPiWorkerDriver({
      getCliService: async () => mockCli429,
      bindSessionPermissionHandler: () => () => undefined,
    });
    const handle = await driver429.startTurn(
      {
        runId: 'builtin-429-run',
        profileId: 'builtin:worker',
        prompt: 'Trigger 429',
        workspaceDir: dirA,
        access: 'read',
        target: {
          kind: 'builtin',
          providerId: 'minimax_api',
          modelId: 'MiniMax-M2.5',
          agentName: 'planner',
        },
      },
      {
        requestPermission: async () => 'deny',
        onStreamEvent: (ev) => {
          if (ev.type === 'rate_limited') {
            rateLimitEvents.push({
              bucketHint: ev.bucketHint,
              retryAfterMs: ev.retryAfterMs,
            });
          }
        },
      },
    );
    const res = await handle.done;
    assert.equal(res.status, 'failed');
    assert.equal(
      rateLimitEvents.length,
      1,
      'BuiltinPiWorkerDriver must emit rate_limited stream event on 429 errors',
    );
    assert.equal(rateLimitEvents[0]?.bucketHint, 'provider:minimax:api-key');
    assert.equal(rateLimitEvents[0]?.retryAfterMs, 3_000);
  }

  // 5. ExternalAgentWorkerDriver treats plain Git repos as shared (acquires workspace lock)
  //    and ONLY skips workspace lock for WorkspaceManager-managed isolated worktrees!
  {
    const extTestRoot = path.join(dataDir, 'wpb-ext-isolation');
    const plainRepo = path.join(extTestRoot, 'plain-git-repo');
    mkdirSync(plainRepo, { recursive: true });
    runGitChecked(plainRepo, ['init']);
    runGitChecked(plainRepo, [
      'config',
      'user.email',
      'verify@tiny-bunny.local',
    ]);
    runGitChecked(plainRepo, ['config', 'user.name', 'Tiny Bunny Verify']);
    writeFileSync(path.join(plainRepo, 'a.txt'), 'hello\n', 'utf8');
    runGitChecked(plainRepo, ['add', 'a.txt']);
    runGitChecked(plainRepo, ['commit', '-m', 'init']);

    const wsMgr = new WorkspaceManager({ dataDir: extTestRoot });
    assert.equal(
      wsMgr.isManagedWorktree(plainRepo),
      false,
      'Plain user Git repository must NOT be treated as a managed isolated worktree',
    );
    const managedWt = await wsMgr.createWorktree({
      ownerId: 'wpb-ext-1',
      label: 'ext-worker',
      sourcePath: plainRepo,
    });
    assert.equal(
      wsMgr.isManagedWorktree(managedWt.path),
      true,
      'WorkspaceManager-created worktree MUST be recognized as a managed isolated worktree',
    );

    const extSched = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 4,
      },
    });
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let secondStarted = false;
    const stubAdapter: ExternalAgentAdapter = {
      backendId: 'acp:gemini',
      waitingSlotPolicy: 'release-llm-keep-process',
      processOwnership: 'per-session',
      probe: async () => ({
        backendId: 'acp:gemini',
        available: true,
        healthy: true,
        authStatus: 'ready',
        supportsDynamicModel: true,
        supportsEffort: false,
        checkedAt: new Date().toISOString(),
      }),
      startTurn: async (req) => {
        if (req.runId === 'ext-plain-2') {
          secondStarted = true;
        }
        return {
          runId: req.runId,
          done: (async () => {
            if (req.runId === 'ext-plain-1') {
              await firstHold;
            }
            return {
              runId: req.runId,
              status: 'completed' as const,
              text: 'ok',
            };
          })(),
          cancel: async () => ({ confirmed: true }),
        };
      },
      dispose: async () => undefined,
    };

    const extDriver = new ExternalAgentWorkerDriver({
      getAdapter: (id) => (id === 'acp:gemini' ? stubAdapter : undefined),
      scheduler: extSched,
      isManagedWorktree: (dir) => wsMgr.isManagedWorktree(dir),
      manageConcurrency: true,
    });
    const extTarget = {
      kind: 'external' as const,
      backendId: 'acp:gemini' as const,
      authMode: 'api-key' as const,
      access: 'read-write' as const,
      sandboxMode: 'workspace-write' as const,
      approvalPolicy: 'host-interactive' as const,
    };

    const h1 = await extDriver.startTurn(
      {
        runId: 'ext-plain-1',
        profileId: 'ext-gem',
        prompt: 'Write 1',
        workspaceDir: plainRepo,
        access: 'read-write',
        target: extTarget,
      },
      { requestPermission: async () => 'deny' },
    );
    const h2Promise = extDriver.startTurn(
      {
        runId: 'ext-plain-2',
        profileId: 'ext-gem',
        prompt: 'Write 2',
        workspaceDir: plainRepo,
        access: 'read-write',
        target: extTarget,
      },
      { requestPermission: async () => 'deny' },
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      secondStarted,
      false,
      'Second external writer on the same plain Git repo MUST queue on workspace write lock',
    );
    assert.equal(extSched.getOccupancySnapshot().queuedCount, 1);

    releaseFirst();
    await h1.done;
    const h2 = await h2Promise;
    await h2.done;
    assert.equal(secondStarted, true);
    assert.equal(extSched.getOccupancySnapshot().globalActive, 0);

    await wsMgr.cleanupWorktree({
      kind: 'share',
      path: managedWt.path,
      sourcePath: plainRepo,
      baseRevision: managedWt.baseRevision,
      branch: managedWt.branch,
      lifecycle: 'retained',
      hasActiveOwner: false,
      force: true,
    });
    extSched.dispose();
  }

  // 6. Native Bunny occupancy mirror counts ONLY 'running' tasks, NOT 'waiting' tasks!
  {
    const count = countActiveNativeOccupancyTasks([
      { state: 'running' },
      { state: 'waiting' },
      { state: 'queued' },
      { state: 'running', stateUnknown: true },
      { state: 'completed' },
      { state: 'running' },
    ]);
    assert.equal(
      count,
      2,
      'Native Bunny occupancy mirror must count ONLY known running tasks, NOT waiting/queued/unknown tasks',
    );
  }
}

async function testAsyncGitNonBlockingAndRepoMutationSerialization(
  dataDir: string,
): Promise<void> {
  // 1. Compound `inspectGitWorkspace` handles unborn HEAD (no commits) and normal HEAD cleanly.
  const unbornRepo = path.join(dataDir, 'async-git-unborn-repo');
  mkdirSync(unbornRepo, { recursive: true });
  runGitChecked(unbornRepo, ['init']);
  const unbornInfo = await inspectGitWorkspace(unbornRepo);
  assert.equal(unbornInfo.isGit, true, 'Unborn repo must be detected as Git');
  assert.ok(unbornInfo.repoRoot, 'Unborn repo must resolve repoRoot');
  assert.equal(
    unbornInfo.headRevision,
    undefined,
    'Unborn repo must not have headRevision',
  );

  const repoDir = path.join(dataDir, 'async-git-repo');
  mkdirSync(repoDir, { recursive: true });
  runGitChecked(repoDir, ['init']);
  runGitChecked(repoDir, ['config', 'user.email', 'verify@example.com']);
  runGitChecked(repoDir, ['config', 'user.name', 'Verify']);
  for (let i = 0; i < 30; i += 1) {
    writeFileSync(
      path.join(repoDir, `file-${String(i).padStart(2, '0')}.txt`),
      `initial content ${i}\n`,
      'utf8',
    );
  }
  runGitChecked(repoDir, ['add', '.']);
  runGitChecked(repoDir, ['commit', '-m', 'init async git test repo']);

  const committedInfo = await inspectGitWorkspace(repoDir);
  assert.equal(committedInfo.isGit, true);
  assert.ok(committedInfo.repoRoot);
  assert.ok(
    committedInfo.headRevision &&
      /^[0-9a-f]{7,64}$/iu.test(committedInfo.headRevision),
    'Committed repo must resolve hex headRevision in compound rev-parse',
  );
  assert.ok(committedInfo.branch, 'Committed repo must resolve branch name');

  // 2. Concurrent 10ms heartbeat timer must keep firing (no synchronous event-loop freeze)
  // while 4 worktrees are provisioned concurrently and serialized safely per repoRoot.
  const wmDataDir = path.join(dataDir, 'async-wm-data');
  mkdirSync(wmDataDir, { recursive: true });
  const wm = new WorkspaceManager({ dataDir: wmDataDir });

  let timerTicks = 0;
  let lastTick = performance.now();
  let maxTimerGapMs = 0;
  const heartbeat = setInterval(() => {
    const now = performance.now();
    const gap = now - lastTick;
    if (gap > maxTimerGapMs) maxTimerGapMs = gap;
    lastTick = now;
    timerTicks += 1;
  }, 10);

  let createdWorktrees: Awaited<
    ReturnType<WorkspaceManager['createWorktree']>
  >[] = [];
  const startedAt = performance.now();
  try {
    createdWorktrees = await Promise.all(
      [1, 2, 3, 4].map((idx) =>
        wm.createWorktree({
          ownerId: 'async-owner',
          label: `worker-${idx}`,
          sourcePath: repoDir,
          resolvedGit: committedInfo,
        }),
      ),
    );
    const safeties = await Promise.all(
      createdWorktrees.map((wt) =>
        wm.inspectSafety({
          kind: 'share',
          path: wt.path,
          baseRevision: wt.baseRevision,
          lifecycle: 'retained',
          hasActiveOwner: false,
        }),
      ),
    );
    for (const safety of safeties) {
      assert.equal(safety.exists, true);
      assert.equal(safety.dirty, false);
      assert.equal(safety.unmergedCommits, 0);
    }
    await Promise.all(
      createdWorktrees.map((wt, idx) =>
        wm.cleanupWorktree({
          kind: 'share',
          path: wt.path,
          sourcePath: repoDir,
          baseRevision: wt.baseRevision,
          branch: wt.branch,
          lifecycle: 'retained',
          hasActiveOwner: false,
          resolvedSourceGit: committedInfo,
          preflightSafety: safeties[idx],
        }),
      ),
    );
  } finally {
    clearInterval(heartbeat);
  }
  const totalElapsedMs = performance.now() - startedAt;

  assert.equal(createdWorktrees.length, 4);
  if (totalElapsedMs >= 40) {
    assert.ok(
      timerTicks >= 2,
      `Expected concurrent 10ms timer to fire during async Git worktree operations (elapsed=${totalElapsedMs.toFixed(1)}ms, ticks=${timerTicks})`,
    );
  }
  assert.ok(
    maxTimerGapMs < 100,
    `Concurrent 10ms timer was stalled for ${maxTimerGapMs.toFixed(1)}ms during async worktree provisioning/cleanup (expected non-blocking < 100ms)`,
  );
}

async function testWpA3RouterAndDefaultsHardening(): Promise<void> {
  const settings: WorkerSettings = {
    ...createDefaultWorkerSettings(),
    routingPolicy: {
      mode: 'profiles-and-allowlist',
      autoFallback: false,
      modelAllowlist: ['minimax/MiniMax-M2.5'],
    },
    customProfiles: [
      {
        id: 'claude-a3-router',
        name: 'Claude Router Test',
        enabled: true,
        roleHint: 'worker',
        costTier: 'high',
        target: {
          kind: 'external',
          backendId: 'native:claude-sdk',
          authMode: 'api-key',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
          access: 'read',
          sandboxMode: 'read-only',
          approvalPolicy: 'read-only',
        },
      },
    ],
  };
  const sampleCatalog = createSampleCatalog();
  const sampleRoles = createSampleRoles();
  const registry = new WorkerProfileRegistry({
    getModelRoles: () => sampleRoles,
    getWorkerSettings: () => settings,
    getRunnableCliModelCatalog: () => sampleCatalog,
    getExternalAdapterProbe: () => ({
      backendId: 'native:claude-sdk',
      available: true,
      healthy: true,
      authStatus: 'ready',
      supportsDynamicModel: true,
      supportsEffort: true,
      checkedAt: new Date().toISOString(),
    }),
  });
  const router = new WorkerRouter({
    registry,
    getRoutingPolicy: () => settings.routingPolicy,
    getRunnableCliModelCatalog: () => sampleCatalog,
  });

  // 1. Rejects leading-'-' model & invalid reasoningEffort in WorkerRouter.resolve
  const badModelRes = router.resolve({ model: '--evil/gpt-5' });
  assert.equal(badModelRes.ok, false);
  assert.equal(badModelRes.code, 'INVALID_MODEL_SPEC');

  const badModelIdRes = router.resolve({ model: 'minimax/--evil' });
  assert.equal(badModelIdRes.ok, false);
  assert.equal(badModelIdRes.code, 'INVALID_MODEL_SPEC');

  for (const badEffort of ['--evil', '-x', 'highest', 'ultra']) {
    const res = router.resolve({
      workerProfileId: 'builtin:worker',
      reasoningEffort: badEffort,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_MODEL_SPEC');
  }

  // 2. Rejects backend-unsupported effort (xhigh / minimal on native:claude-sdk)
  const claudeXhigh = router.resolve({
    workerProfileId: 'claude-a3-router',
    reasoningEffort: 'xhigh',
  });
  assert.equal(claudeXhigh.ok, false);
  assert.equal(claudeXhigh.code, 'UNSUPPORTED_OVERRIDE');

  // 3. Accepts supported effort on native:claude-sdk and normalizes case
  const claudeHigh = router.resolve({
    workerProfileId: 'claude-a3-router',
    reasoningEffort: 'HIGH',
  });
  assert.equal(claudeHigh.ok, true);
  assert.equal(
    claudeHigh.target.kind === 'external'
      ? claudeHigh.target.model?.effort
      : undefined,
    'high',
  );

  // 4. Persisted settings sanitization strips legacy disallowed extraArgs & unsupported effort
  //    while preserving the profile, and drops profiles with unsafe leading-'-' modelId.
  const sanitized = sanitizeStoredWorkerSettings({
    customProfiles: [
      {
        id: 'legacy-claude-upgrade',
        name: 'Legacy Claude',
        enabled: true,
        roleHint: 'worker',
        costTier: 'high',
        budgetCapUsdPerTask: 2.5,
        target: {
          kind: 'external',
          backendId: 'native:claude-sdk',
          authMode: 'api-key',
          model: {
            providerId: 'anthropic',
            modelId: 'claude-sonnet-4-6',
            effort: 'highest',
          },
          access: 'read',
          sandboxMode: 'read-only',
          approvalPolicy: 'read-only',
          extraArgs: ['--settings=legacy.json'],
        },
      },
      {
        id: 'unsafe-model-drop',
        name: 'Unsafe Model',
        enabled: true,
        roleHint: 'worker',
        costTier: 'medium',
        target: {
          kind: 'external',
          backendId: 'acp:gemini',
          authMode: 'api-key',
          model: { modelId: '--yolo' },
          access: 'read',
          sandboxMode: 'read-only',
          approvalPolicy: 'read-only',
        },
      },
    ],
  });
  assert.equal(
    sanitized.customProfiles.length,
    1,
    'Legacy profile should be preserved with offending fields stripped while unsafe modelId is dropped',
  );
  const kept = sanitized.customProfiles[0];
  assert.equal(kept?.id, 'legacy-claude-upgrade');
  assert.equal(kept?.budgetCapUsdPerTask, 2.5);
  assert.equal(kept?.target.kind, 'external');
  if (kept?.target.kind === 'external') {
    assert.equal(kept.target.extraArgs, undefined);
    assert.equal(kept.target.model?.modelId, 'claude-sonnet-4-6');
    assert.equal(kept.target.model?.effort, undefined);
  }
}

async function main(): Promise<void> {
  // Isolate from inherited host user data directories, credentials, and Git repo selectors
  // so standalone `pnpm run verify:workers` can NEVER touch or delete user data or external repos.
  for (const key of HOST_ISOLATION_ENV_KEYS) {
    delete process.env[key];
  }
  enforceZeroTelemetryEnvironment();
  const baseRoot = resolveIsolatedDataDir(
    undefined,
    `workers-verify-${Date.now()}`,
  );
  mkdirSync(baseRoot, { recursive: true });
  const dataDir = mkdtempSync(path.join(baseRoot, 'run-'));
  isolatedGitConfigPath = path.join(dataDir, '.empty-gitconfig');
  writeFileSync(isolatedGitConfigPath, '', 'utf8');
  process.env.GIT_CONFIG_GLOBAL = isolatedGitConfigPath;
  process.env.GIT_CONFIG_NOSYSTEM = '1';

  const checks: Array<{
    readonly name: string;
    readonly fn: () => Promise<void>;
  }> = [
    {
      name: '1. WorkerProfileRegistry & AGENTS.md summary',
      fn: () => testProfileRegistryAndAgentsMdSummary(),
    },
    {
      name: '2. WorkerRouter policies, anti-hallucination & cost-tier fallback guard',
      fn: () => testWorkerRouterPoliciesAndCostTierGuard(),
    },
    {
      name: '3. 8-dim atomic concurrency scheduler (work-conserving, aging, 429, soft-drain, 3 waitingSlotPolicies, mirror)',
      fn: () => testConcurrencySchedulerAll8Dimensions(dataDir),
    },
    {
      name: '4. WorkspaceManager (external Git worktree, decoupled kill, dirty/unmerged retain, path traversal guard)',
      fn: () => testWorkspaceManagerHardening(dataDir),
    },
    {
      name: '5. WindowsSafeProcessManager (.cmd/.ps1 unpack, shell:false, tree kill, stderr ring, pooled-daemon, PID-reuse guard)',
      fn: () => testWindowsSafeProcessManager(dataDir),
    },
    {
      name: '6. BuiltinPiWorkerDriver (model+variant+effort readback, atomic rollback, readonly guard, fail-closed)',
      fn: () => testBuiltinPiDriverReadbackAndReadonly(),
    },
    {
      name: '7. U8 hostToolContributor + ptcDirectOnly + AGENTS.md live runtime host',
      fn: () => testU8HostToolContributorAndAgentsMd(dataDir),
    },
    {
      name: '8. Core HTTP /v1/workers/* routes, settings persistence & DTO hygiene',
      fn: () => testCoreHttpWorkerRoutesAndDtoHygiene(dataDir),
    },
    {
      name: '9. Margo P0/P1/P2 hardening regressions (recovery, worktree ownership, permissions, stream EOF, shim args)',
      fn: () => testMargoHardeningRegressions(dataDir),
    },
    {
      name: '10. WP-B scheduler & lease correctness (workspace lock on suspend, prefix conflict, partial config merge, 429 cap & builtin detection)',
      fn: () => testWpBSchedulerAndLeaseCorrectness(dataDir),
    },
    {
      name: '11. WP-E hygiene regressions (generic Git repo worktree rejection, sanitizeSlug hash + collision retry, Linux raw start ticks)',
      fn: () => testWpEHygieneRegressions(dataDir),
    },
    {
      name: '12. WP-A3 WorkerRouter & defaults hardening (leading-dash model/effort rejection, strict effort enum & backend subset)',
      fn: () => testWpA3RouterAndDefaultsHardening(),
    },
    {
      name: '13. Async Git non-blocking timer regression, compound rev-parse & per-repo mutation serialization',
      fn: () => testAsyncGitNonBlockingAndRepoMutationSerialization(dataDir),
    },
  ];

  try {
    for (const check of checks) {
      await check.fn();
      console.log(`PASS: ${check.name}`);
    }
    console.log(
      `\nALL ${checks.length}/${checks.length} Unified Worker Foundation (M-S1a) verification checks PASSED.`,
    );
  } finally {
    try {
      rmSync(dataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      rmSync(`${dataDir}-worktrees`, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      // Only remove `baseRoot` if completely empty (safe under concurrent verify runs).
      try {
        rmdirSync(baseRoot);
      } catch {
        // Ignore non-empty baseRoot.
      }
    } catch {
      // Best-effort cleanup on Windows when SQLite WAL handles linger briefly.
    }
  }
}

main().catch((error) => {
  console.error('verify:workers FAILED:', error);
  process.exit(1);
});
