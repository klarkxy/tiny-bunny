import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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
  enforceZeroTelemetryEnvironment,
  resolveIsolatedDataDir,
} from './data-dir.js';
import { createTinyBunnyRuntimeHost } from './runtime-host.js';
import type { RunnableCliModelCatalog } from './server/cli-account-service.js';
import { startCoreServer } from './server/http-server.js';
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
  resolveWindowsSafeCommand,
  toPublicExternalWorkerProbe,
  unpackCmdShim,
  unpackPs1Shim,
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

function runGitChecked(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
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
      backendId: 'acp:claude',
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
      backendId: 'acp:claude',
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
    backendId: 'acp:claude' as const,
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
  assert.ok(all8Buckets.includes('backend:external-acp'));
  assert.ok(all8Buckets.includes('adapter:acp:claude'));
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
      adapterLimits: { 'acp:claude': 1, 'acp:gemini': 2 },
      backendLimits: { builtin: 3, 'external-acp': 2 },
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

  // Acquire slot 1 on acp:claude.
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

  // Run 2 on acp:claude must queue with blockedBy=['adapter:acp:claude'] and ZERO partial reservation on global.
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
  assert.deepEqual(r2.blockedBy, ['adapter:acp:claude']);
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
  r1.lease.release(); // adapter:acp:claude is now free, but provider:anthropic:api-key is in 2000ms cooldown!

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

  // P2 regression: getOccupancySnapshot() reflects active profileMaxConcurrencyOverride limit.
  scheduler.updateConfig({ globalMaxConcurrent: 4 });
  const overrideRun = scheduler.tryAcquireOrEnqueue({
    runId: 'override-limit-run',
    profileId: 'custom-tight-profile',
    target: builtinTarget,
    access: 'read',
    profileMaxConcurrencyOverride: 1,
  });
  assert.equal(overrideRun.acquired, true);
  const overrideBucket = scheduler
    .getOccupancySnapshot()
    .buckets.find((b) => b.bucketKey === 'profile:custom-tight-profile');
  assert.equal(overrideBucket?.limit, 1);
  overrideRun.lease.release();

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
  assert.throws(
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
  assert.throws(
    () =>
      manager.createWorktree({
        ownerId: '../escape',
        label: 'worker',
        sourcePath: repoDir,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'PATH_TRAVERSAL_REJECTED',
  );

  const created = manager.createWorktree({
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
  assert.throws(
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
  assert.throws(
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
  const dirtyStatus = manager.inspectSafety({
    kind: 'share',
    path: retained.path,
    baseRevision: retained.baseRevision,
    lifecycle: retained.lifecycle,
    hasActiveOwner: false,
  });
  assert.equal(dirtyStatus.dirty, true);
  assert.throws(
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
  const unmergedStatus = manager.inspectSafety({
    kind: 'share',
    path: retained.path,
    baseRevision: retained.baseRevision,
    lifecycle: retained.lifecycle,
    hasActiveOwner: false,
  });
  assert.equal(unmergedStatus.dirty, false);
  assert.equal(unmergedStatus.unmergedCommits, 1);
  assert.throws(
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
  const cleaned = manager.cleanupWorktree({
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
  const pruned = manager.pruneWorktrees(repoDir);
  assert.equal(pruned.pruned, true);

  // P1 regression: fail-closed when Git inspection errors on an existing directory inside worktree root.
  const corruptedDir = path.join(manager.getWorktreeBaseRoot(), 'wt-corrupt-1');
  mkdirSync(corruptedDir, { recursive: true });
  writeFileSync(
    path.join(corruptedDir, '.git'),
    'gitdir: /nonexistent/broken\n',
    'utf8',
  );
  const corruptSafety = manager.inspectSafety({
    kind: 'share',
    path: corruptedDir,
    lifecycle: 'retained',
    hasActiveOwner: false,
  });
  assert.equal(corruptSafety.inspectionFailed, true);
  assert.equal(corruptSafety.dirty, true);
  assert.throws(
    () =>
      manager.cleanupWorktree({
        kind: 'share',
        path: corruptedDir,
        sourcePath: repoDir,
        lifecycle: 'retained',
        hasActiveOwner: false,
      }),
    (err: unknown) =>
      err instanceof HttpError && err.code === 'WORKSPACE_HAS_UNMERGED_WORK',
  );
  rmSync(corruptedDir, { recursive: true, force: true });

  // P1 regression: refuse non-managed branches (`main`, flag-injection `--all`) and invalid baseRevision.
  assert.throws(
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
  assert.throws(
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
  assert.throws(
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
  const fakePm = new WindowsSafeProcessManager({
    dataDir: path.join(dataDir, 'pid-reuse-test'),
    pidStartTimeToleranceMs: 2_000,
    isPidAlive: (pid) => pid === 40001 || pid === 40002 || pid === 40003,
    queryProcessStartTimeMs: async (pid) => {
      if (pid === 40001) return 1_700_000_060_000; // Reused PID: 60s newer than persisted!
      if (pid === 40002) return 1_700_000_000_500; // Matches persisted within tolerance
      if (pid === 40003) return 1_700_000_000_100; // Pooled daemon matching start time
      return undefined;
    },
    killProcessTree: async (pid) => {
      killedPids.push(pid);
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
          ownership: 'per-run',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'legit-orphan-run',
          pid: 40002,
          processStartTimeMs: 1_700_000_000_000,
          ownership: 'per-session',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'pooled-survivor',
          pid: 40003,
          processStartTimeMs: 1_700_000_000_000,
          ownership: 'pooled-daemon',
          startedAt: new Date(1_700_000_000_000).toISOString(),
        },
        {
          runId: 'already-dead',
          pid: 49999,
          processStartTimeMs: 1_700_000_000_000,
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
    'Must ONLY kill verified non-pooled orphan',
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
    recovery.find((a) => a.runId === 'already-dead')?.outcome,
    'already-exited',
  );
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
      backendId: 'acp:claude',
      waitingSlotPolicy: 'release-llm-keep-process',
      processOwnership: 'per-session',
      probe: async () => ({
        backendId: 'acp:claude',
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
    assert.equal(adaptersPayload.adapters.length, 1);
    assert.equal(adaptersPayload.adapters[0]?.backendId, 'acp:claude');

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
        backendId: 'acp:claude',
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
    await server.engine.stopTask('task-cancel-probe');
    assert.ok(
      observedLabels.includes('running:正在停止…'),
      `Expected transient cancelling projection, got: ${observedLabels.join(', ')}`,
    );
    assert.equal(
      server.engine.getTaskWorkerState('task-cancel-probe'),
      'stopped',
    );
  } finally {
    await server.close();
  }
}

async function main(): Promise<void> {
  enforceZeroTelemetryEnvironment();
  const dataDir = resolveIsolatedDataDir(
    undefined,
    `workers-verify-${Date.now()}`,
  );
  mkdirSync(dataDir, { recursive: true });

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
    } catch {
      // Best-effort cleanup on Windows when SQLite WAL handles linger briefly.
    }
  }
}

main().catch((error) => {
  console.error('verify:workers FAILED:', error);
  process.exit(1);
});
