import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  AuthMode,
  WorkerAccessMode,
  WorkerBucketOccupancy,
  WorkerConcurrencyConfig,
  WorkerConcurrencyDimension,
  WorkerConcurrencyUpdateInput,
  WorkerOccupancySnapshot,
  WorkerTargetSpec,
} from '@tiny-bunny/shared-contract';
import { canonicalizePathWithExistingAncestor } from '../data-dir.js';
import type {
  CoreScheduleEvent,
  SlotLease,
  WaitingSlotPolicy,
  WorkerPriority,
} from './contracts.js';
import {
  createDefaultWorkerConcurrencyConfig,
  DEFAULT_LOCAL_CLI_SESSION_LIMIT,
  inferExternalProviderKey,
  normalizeWorkerProviderId,
  validateWorkerConcurrencyConfig,
} from './defaults.js';

export { inferExternalProviderKey } from './defaults.js';

export const DEFAULT_AGING_INTERVAL_MS = 60_000;
export const DEFAULT_RATE_LIMIT_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_RATE_LIMIT_MAX_BACKOFF_MS = 60_000;
export const DEFAULT_RATE_LIMIT_MAX_RETRY_AFTER_MS = 600_000;

const CASE_INSENSITIVE_FS =
  process.platform === 'win32' || process.platform === 'darwin';

const PRIORITY_WEIGHT: Record<WorkerPriority, number> = {
  low: 0,
  normal: 1,
  high: 2,
  urgent: 3,
};

export interface ConcurrencyAcquireRequest {
  readonly runId: string;
  readonly profileId: string;
  readonly target: WorkerTargetSpec;
  readonly access: WorkerAccessMode;
  readonly workspaceDir?: string;
  /** Isolated Git worktrees do not contend for a shared workspace write-lock. */
  readonly isIsolatedGitWorktree?: boolean;
  readonly priority?: WorkerPriority;
  readonly waitingSlotPolicy?: WaitingSlotPolicy;
  readonly signal?: AbortSignal;
  readonly onScheduleEvent?: (event: CoreScheduleEvent) => void;
}

export type ConcurrencyAcquireResult =
  | {
      readonly acquired: true;
      readonly queued: false;
      readonly lease: SlotLease;
    }
  | {
      readonly acquired: false;
      readonly queued: true;
      readonly queuePosition: number;
      readonly blockedBy: readonly string[];
      readonly wait: Promise<SlotLease>;
      readonly cancel: () => boolean;
    };

export interface WorkerConcurrencySchedulerOptions {
  readonly config?: WorkerConcurrencyConfig;
  readonly agingIntervalMs?: number;
  readonly rateLimitBaseBackoffMs?: number;
  readonly rateLimitMaxBackoffMs?: number;
  readonly now?: () => number;
  readonly onOccupancyChanged?: (snapshot: WorkerOccupancySnapshot) => void;
}

interface QueuedWaiter {
  readonly waiterId: string;
  readonly runId: string;
  readonly buckets: readonly string[];
  readonly basePriority: number;
  readonly queuedAtMs: number;
  readonly waitingSlotPolicy: WaitingSlotPolicy;
  readonly isResume: boolean;
  readonly onScheduleEvent?: (event: CoreScheduleEvent) => void;
  readonly resolve: (leaseOrBuckets: SlotLease | readonly string[]) => void;
  readonly reject: (error: Error) => void;
  cleanupAbort?: () => void;
  settled: boolean;
}

interface CooldownRecord {
  hits: number;
  untilMs: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveLeaseRecord {
  readonly leaseId: string;
  readonly runId: string;
  readonly allBuckets: readonly string[];
  readonly heldBuckets: Set<string>;
  readonly releasedWhileWaiting: Set<string>;
  readonly waitingSlotPolicy: WaitingSlotPolicy;
  readonly onScheduleEvent?: (event: CoreScheduleEvent) => void;
  readonly acquiredAtMs: number;
  suspended: boolean;
  released: boolean;
  pendingResumeToken?: symbol;
  pendingResumeCancel?: () => boolean;
  pendingResumePromise?: Promise<readonly string[]>;
}

export function classifyBackendKind(target: WorkerTargetSpec): string {
  if (target.kind === 'builtin') return 'builtin';
  if (target.backendId.startsWith('acp:')) return 'external-acp';
  if (target.backendId.startsWith('native:')) return 'external-native';
  return 'external-cli';
}

export function normalizeWorkspaceLockKey(workspaceDir: string): string {
  const canonical = canonicalizePathWithExistingAncestor(workspaceDir);
  return CASE_INSENSITIVE_FS ? canonical.toLowerCase() : canonical;
}

function isSameOrSubpathNormalized(parent: string, child: string): boolean {
  if (parent === child) return true;
  const sep = path.sep;
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child.startsWith(prefix);
}

/**
 * Returns true if two normalized workspace lock paths overlap (identical, or one is an ancestor of the other).
 * Uses path-separator boundary matching so sibling directories like `/repo` and `/repo-2` do not conflict.
 */
export function areWorkspacePathsConflicting(
  pathA: string,
  pathB: string,
): boolean {
  return (
    isSameOrSubpathNormalized(pathA, pathB) ||
    isSameOrSubpathNormalized(pathB, pathA)
  );
}

export function parseBucketDimension(
  bucketKey: string,
): WorkerConcurrencyDimension {
  if (bucketKey === 'global') return 'global';
  if (bucketKey === 'external-pool') return 'external-pool';
  if (bucketKey.startsWith('backend:')) return 'backend';
  if (bucketKey.startsWith('adapter:')) return 'adapter';
  if (bucketKey.startsWith('provider:')) return 'provider';
  if (bucketKey.startsWith('model:')) return 'model';
  if (bucketKey.startsWith('profile:')) return 'profile';
  return 'workspace';
}

/**
 * Buckets that MUST ALWAYS be kept alive during waiting/approval suspend (`keepOnWait` set).
 * Workspace write locks and live external process/adapter slots are never released on suspend
 * regardless of policy; only LLM/quota buckets (`global`, `backend`, `provider`, `model`, `profile`)
 * belong to `releaseOnWait`.
 */
function isKeepOnWaitBucket(bucketKey: string): boolean {
  const dim = parseBucketDimension(bucketKey);
  return dim === 'external-pool' || dim === 'adapter' || dim === 'workspace';
}

/**
 * Computes the complete, deduplicated set of concurrency buckets required across all 8 dimensions:
 * 1. `global`
 * 2. `backend:<kind>`
 * 3. `adapter:<backendId>` (external only)
 * 4. `provider:<providerId>:<authMode>`
 * 5. `model:<key>` (when model is known)
 * 6. `profile:<profileId>`
 * 7. `external-pool` (external only)
 * 8. `workspace:<normalizedKey>` (non-Git writable dir only; skipped for isolated Git worktrees or read-only tasks)
 */
export function computeRequiredConcurrencyBuckets(input: {
  readonly profileId: string;
  readonly target: WorkerTargetSpec;
  readonly access: WorkerAccessMode;
  readonly workspaceDir?: string;
  readonly isIsolatedGitWorktree?: boolean;
}): readonly string[] {
  const buckets: string[] = ['global'];
  const backendKind = classifyBackendKind(input.target);
  buckets.push(`backend:${backendKind}`);

  if (input.target.kind === 'external') {
    buckets.push(`adapter:${input.target.backendId}`);
    const providerId = input.target.model?.providerId
      ? normalizeWorkerProviderId(input.target.model.providerId)
      : inferExternalProviderKey(input.target.backendId);
    buckets.push(`provider:${providerId}:${input.target.authMode}`);
    if (input.target.model?.modelId) {
      const modelId = input.target.model.modelId.trim();
      if (modelId) {
        buckets.push(`model:${providerId}/${modelId}`);
      }
    }
    buckets.push(`profile:${input.profileId}`);
    buckets.push('external-pool');
  } else {
    const providerId = normalizeWorkerProviderId(input.target.providerId);
    const authMode: AuthMode = input.target.authMode ?? 'api-key';
    buckets.push(`provider:${providerId}:${authMode}`);
    buckets.push(`model:${providerId}/${input.target.modelId.trim()}`);
    buckets.push(`profile:${input.profileId}`);
  }

  if (
    input.access === 'read-write' &&
    input.isIsolatedGitWorktree !== true &&
    input.workspaceDir &&
    input.workspaceDir.trim().length > 0
  ) {
    // Pass the raw workspaceDir (without stripping trailing spaces) so symlinks and direct paths
    // to directories with trailing spaces on POSIX resolve to the identical canonical lock key.
    buckets.push(`workspace:${normalizeWorkspaceLockKey(input.workspaceDir)}`);
  }

  return [...new Set(buckets)];
}

/**
 * 8-dimension atomic all-or-nothing worker concurrency scheduler:
 * - Zero deadlocks via single-pass atomic check/reserve across all required buckets
 * - Non-blocking enqueue returning `{ queued, queuePosition, blockedBy, wait, cancel }`
 * - Work-conserving queue scan (skips tasks blocked by full buckets so ready tasks in other buckets proceed)
 * - Priority + 60s aging anti-starvation
 * - Per-bucket 429 exponential backoff cooldown isolated from other buckets
 * - Dynamic soft-drain resize
 * - `waitingSlotPolicy` suspend/resume (`release-all`, `release-llm-keep-process`, `hold-all`)
 * - Native active-assignment occupancy mirroring (`setExternalOccupancy`)
 * - Strict release-after-exit idempotency invariant
 */
export class WorkerConcurrencyScheduler {
  private config: WorkerConcurrencyConfig;
  private readonly agingIntervalMs: number;
  private readonly rateLimitBaseBackoffMs: number;
  private readonly rateLimitMaxBackoffMs: number;
  private readonly now: () => number;
  private readonly onOccupancyChanged?: (
    snapshot: WorkerOccupancySnapshot,
  ) => void;

  private readonly activeCounts = new Map<string, number>();
  private readonly externalSources = new Map<string, Map<string, number>>();
  private readonly mirroredTotals = new Map<string, number>();
  private readonly cooldowns = new Map<string, CooldownRecord>();
  private readonly activeLeases = new Map<string, ActiveLeaseRecord>();
  private readonly profileOverrides = new Map<string, number>();
  private readonly queue: QueuedWaiter[] = [];
  private disposed = false;

  constructor(options: WorkerConcurrencySchedulerOptions = {}) {
    this.config = options.config
      ? validateWorkerConcurrencyConfig(options.config)
      : createDefaultWorkerConcurrencyConfig();
    this.agingIntervalMs =
      options.agingIntervalMs && options.agingIntervalMs > 0
        ? options.agingIntervalMs
        : DEFAULT_AGING_INTERVAL_MS;
    this.rateLimitBaseBackoffMs =
      options.rateLimitBaseBackoffMs && options.rateLimitBaseBackoffMs > 0
        ? options.rateLimitBaseBackoffMs
        : DEFAULT_RATE_LIMIT_BASE_BACKOFF_MS;
    this.rateLimitMaxBackoffMs =
      options.rateLimitMaxBackoffMs && options.rateLimitMaxBackoffMs > 0
        ? options.rateLimitMaxBackoffMs
        : DEFAULT_RATE_LIMIT_MAX_BACKOFF_MS;
    this.now = options.now ?? (() => Date.now());
    this.onOccupancyChanged = options.onOccupancyChanged;
  }

  getConfig(): WorkerConcurrencyConfig {
    return {
      ...this.config,
      backendLimits: { ...this.config.backendLimits },
      adapterLimits: { ...this.config.adapterLimits },
      providerAuthLimits: { ...this.config.providerAuthLimits },
      modelLimits: { ...this.config.modelLimits },
      profileLimits: { ...this.config.profileLimits },
    };
  }

  /**
   * Dynamically resizes concurrency limits with soft-drain semantics:
   * - Never kills or revokes already running leases if limits shrink.
   * - Immediately wakes eligible queued waiters if limits grow.
   */
  updateConfig(next: WorkerConcurrencyUpdateInput): WorkerConcurrencyConfig {
    this.config = validateWorkerConcurrencyConfig(next, this.config);
    this.drainQueue();
    this.emitOccupancy();
    return this.getConfig();
  }

  /**
   * Synchronizes per-profile `maxConcurrencyOverride` declarations from the active profile registry
   * so admission, queueing, resume, and occupancy snapshots always agree on the current effective limit.
   */
  setProfileConcurrencyOverrides(
    overrides: Readonly<Record<string, number>>,
  ): void {
    this.applyProfileOverridesState(overrides);
    this.drainQueue();
    this.emitOccupancy();
  }

  /**
   * Atomically updates both concurrency limits (partial merge) and profile concurrency overrides
   * before running a single queue scan, preventing intermediate windows where relaxed overrides mix with stale caps.
   */
  updateConfigAndProfileOverrides(
    next: WorkerConcurrencyUpdateInput,
    overrides: Readonly<Record<string, number>>,
  ): WorkerConcurrencyConfig {
    const validated = validateWorkerConcurrencyConfig(next, this.config);
    this.config = validated;
    this.applyProfileOverridesState(overrides);
    this.drainQueue();
    this.emitOccupancy();
    return this.getConfig();
  }

  /**
   * Atomically replaces the full authoritative concurrency config (without merging onto the prior
   * in-memory config) and profile overrides, keeping live scheduler state identical to persisted settings.
   */
  replaceConfigAndProfileOverrides(
    next: WorkerConcurrencyConfig,
    overrides: Readonly<Record<string, number>>,
  ): WorkerConcurrencyConfig {
    const validated = validateWorkerConcurrencyConfig(next);
    this.config = validated;
    this.applyProfileOverridesState(overrides);
    this.drainQueue();
    this.emitOccupancy();
    return this.getConfig();
  }

  private applyProfileOverridesState(
    overrides: Readonly<Record<string, number>>,
  ): void {
    this.profileOverrides.clear();
    for (const [profileId, limit] of Object.entries(overrides)) {
      const key = profileId.trim();
      if (key && Number.isInteger(limit) && limit >= 1) {
        this.profileOverrides.set(key, limit);
      }
    }
  }

  /**
   * Mirrors external/native active execution occupancy (e.g. native Bunny assignments)
   * into the scheduler's buckets.
   *
   * NOTE: This mirror is **advisory only** — it does NOT participate in admission control
   * of native Bunny assignments themselves; it only reduces remaining capacity calculations
   * for Worker/Swarm tasks scheduled through this scheduler.
   */
  setExternalOccupancy(
    sourceKey: string,
    bucketCounts: Readonly<Record<string, number>>,
  ): void {
    const cleanSource = sourceKey.trim();
    if (!cleanSource) return;

    const prevMap = this.externalSources.get(cleanSource);
    const nextMap = new Map<string, number>();
    let decreased = false;

    for (const [bucketKey, rawCount] of Object.entries(bucketCounts)) {
      const count =
        typeof rawCount === 'number' && Number.isFinite(rawCount)
          ? Math.max(0, Math.trunc(rawCount))
          : 0;
      if (count > 0) {
        nextMap.set(bucketKey, count);
      }
    }

    const affectedBuckets = new Set<string>([
      ...(prevMap?.keys() ?? []),
      ...nextMap.keys(),
    ]);
    if (nextMap.size === 0) {
      this.externalSources.delete(cleanSource);
    } else {
      this.externalSources.set(cleanSource, nextMap);
    }

    for (const bucket of affectedBuckets) {
      const oldTotal = this.mirroredTotals.get(bucket) ?? 0;
      let newTotal = 0;
      for (const sourceBuckets of this.externalSources.values()) {
        newTotal += sourceBuckets.get(bucket) ?? 0;
      }
      if (newTotal > 0) {
        this.mirroredTotals.set(bucket, newTotal);
      } else {
        this.mirroredTotals.delete(bucket);
      }
      if (newTotal < oldTotal) {
        decreased = true;
      }
    }

    if (decreased) {
      this.drainQueue();
    }
    this.emitOccupancy();
  }

  /**
   * Applies isolated exponential backoff cooldown to a single rate-limited bucket (e.g. 429).
   * Other buckets remain unaffected and continue admitting work.
   */
  recordRateLimit(
    bucketKey: string,
    options?: { readonly retryAfterMs?: number },
  ): { readonly bucketKey: string; readonly cooldownUntilMs: number } {
    const nowMs = this.now();
    const existing = this.cooldowns.get(bucketKey);
    const hits = existing && existing.untilMs > nowMs ? existing.hits + 1 : 1;

    const maxExplicitRetryMs = Math.max(
      this.rateLimitMaxBackoffMs,
      DEFAULT_RATE_LIMIT_MAX_RETRY_AFTER_MS,
    );
    const explicitRetry =
      typeof options?.retryAfterMs === 'number' &&
      Number.isFinite(options.retryAfterMs) &&
      options.retryAfterMs > 0
        ? Math.min(maxExplicitRetryMs, Math.trunc(options.retryAfterMs))
        : undefined;
    const backoffMs =
      explicitRetry ??
      Math.min(
        this.rateLimitMaxBackoffMs,
        this.rateLimitBaseBackoffMs * 2 ** (hits - 1),
      );
    const untilMs = Math.max(existing?.untilMs ?? 0, nowMs + backoffMs);

    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    const record: CooldownRecord = { hits, untilMs };
    const armCooldownTimer = (delayMs: number) => {
      const timer = setTimeout(
        () => {
          if (this.disposed) return;
          const current = this.cooldowns.get(bucketKey);
          if (!current || current !== record) return;
          const remainingMs = current.untilMs - this.now();
          if (remainingMs > 0) {
            // Re-arm when timer fires slightly early or cooldown has not yet elapsed.
            armCooldownTimer(remainingMs);
            return;
          }
          current.timer = undefined;
          this.cooldowns.delete(bucketKey);
          this.drainQueue();
          this.emitOccupancy();
        },
        Math.max(1, delayMs),
      );
      timer.unref?.();
      record.timer = timer;
    };
    armCooldownTimer(untilMs - nowMs);
    this.cooldowns.set(bucketKey, record);
    this.emitOccupancy();
    return { bucketKey, cooldownUntilMs: untilMs };
  }

  /** Clears an active cooldown manually (useful on recovery/auth refresh). */
  clearRateLimit(bucketKey: string): void {
    const existing = this.cooldowns.get(bucketKey);
    if (!existing) return;
    if (existing.timer) clearTimeout(existing.timer);
    this.cooldowns.delete(bucketKey);
    this.drainQueue();
    this.emitOccupancy();
  }

  /**
   * Triggers a manual queue scan (also called automatically on release, resize, and cooldown expiry).
   * Useful when injecting a virtual clock in deterministic tests.
   */
  tick(): void {
    this.pruneExpiredCooldowns();
    this.drainQueue();
  }

  /**
   * Non-blocking atomic all-or-nothing acquisition across all 8 required buckets.
   * Immediately reserves every bucket if all have capacity and none are cooled down;
   * otherwise reserves ZERO buckets and enqueues into the work-conserving priority queue.
   */
  tryAcquireOrEnqueue(
    request: ConcurrencyAcquireRequest,
  ): ConcurrencyAcquireResult {
    if (this.disposed) {
      throw new Error('WorkerConcurrencyScheduler has been disposed.');
    }
    if (request.signal?.aborted) {
      throw new Error(
        `Worker run "${request.runId}" was aborted before scheduling.`,
      );
    }

    // Drain eligible queued waiters first (e.g. if a 429 cooldown just expired before setTimeout fired)
    // so new arrivals cannot jump ahead of urgent or aged waiters.
    if (this.queue.length > 0) {
      this.drainQueue();
    }

    // Re-check disposed & abort signal after drainQueue(), because synchronous schedule/occupancy
    // observers triggered while waking prior waiters may have aborted this request or disposed us.
    if (this.disposed) {
      throw new Error('WorkerConcurrencyScheduler has been disposed.');
    }
    if (request.signal?.aborted) {
      throw new Error(
        `Worker run "${request.runId}" was aborted before scheduling.`,
      );
    }

    const buckets = computeRequiredConcurrencyBuckets({
      profileId: request.profileId,
      target: request.target,
      access: request.access,
      ...(request.workspaceDir ? { workspaceDir: request.workspaceDir } : {}),
      ...(request.isIsolatedGitWorktree !== undefined
        ? { isIsolatedGitWorktree: request.isIsolatedGitWorktree }
        : {}),
    });

    const waitingSlotPolicy: WaitingSlotPolicy =
      request.waitingSlotPolicy ?? 'release-llm-keep-process';

    const blockedBy = this.findBlockingBuckets(buckets);
    if (blockedBy.length === 0) {
      const lease = this.issueLease({
        runId: request.runId,
        buckets,
        waitingSlotPolicy,
        onScheduleEvent: request.onScheduleEvent,
      });
      return { acquired: true, queued: false, lease };
    }

    const waiterId = `waiter-${randomUUID().slice(0, 12)}`;
    const basePriority = PRIORITY_WEIGHT[request.priority ?? 'normal'];
    const queuedAtMs = this.now();

    let resolveWait!: (lease: SlotLease) => void;
    let rejectWait!: (error: Error) => void;
    const wait = new Promise<SlotLease>((resolve, reject) => {
      resolveWait = resolve;
      rejectWait = reject;
    });

    const waiter: QueuedWaiter = {
      waiterId,
      runId: request.runId,
      buckets,
      basePriority,
      queuedAtMs,
      waitingSlotPolicy,
      isResume: false,
      ...(request.onScheduleEvent
        ? { onScheduleEvent: request.onScheduleEvent }
        : {}),
      resolve: (res) => resolveWait(res as SlotLease),
      reject: rejectWait,
      settled: false,
    };

    if (request.signal) {
      const onAbort = () => {
        this.cancelWaiter(waiter, 'aborted');
      };
      request.signal.addEventListener('abort', onAbort, { once: true });
      waiter.cleanupAbort = () => {
        request.signal?.removeEventListener('abort', onAbort);
      };
    }

    this.queue.push(waiter);
    const queuePosition = this.computeQueuePosition(waiter.waiterId);

    this.safeEmitScheduleEvent(request.onScheduleEvent, {
      type: 'run.queued',
      runId: request.runId,
      queuePosition,
      blockedBy,
    });
    this.emitOccupancy();

    return {
      acquired: false,
      queued: true,
      queuePosition,
      blockedBy,
      wait,
      cancel: () => this.cancelWaiter(waiter, 'cancelled'),
    };
  }

  getBucketLimit(bucketKey: string): number {
    const dim = parseBucketDimension(bucketKey);
    switch (dim) {
      case 'global':
        return this.config.globalMaxConcurrent;
      case 'external-pool':
        return this.config.externalPoolMaxProcesses;
      case 'workspace':
        return 1;
      case 'backend': {
        const key = bucketKey.slice('backend:'.length);
        return (
          this.config.backendLimits[key] ?? this.config.globalMaxConcurrent
        );
      }
      case 'adapter': {
        const key = bucketKey.slice('adapter:'.length);
        return (
          this.config.adapterLimits[key] ?? this.config.globalMaxConcurrent
        );
      }
      case 'provider': {
        const rest = bucketKey.slice('provider:'.length);
        const exact = this.config.providerAuthLimits[rest];
        if (exact !== undefined) return exact;
        const lastColon = rest.lastIndexOf(':');
        if (lastColon > 0) {
          const authMode = rest.slice(lastColon + 1);
          const wildcard = this.config.providerAuthLimits[`*:${authMode}`];
          if (wildcard !== undefined) return wildcard;
          if (authMode === 'local-cli-session') {
            return DEFAULT_LOCAL_CLI_SESSION_LIMIT;
          }
        }
        return this.config.globalMaxConcurrent;
      }
      case 'model': {
        const key = bucketKey.slice('model:'.length);
        const exact = this.config.modelLimits[key];
        if (exact !== undefined) return exact;
        if (key.startsWith('minimax/')) {
          const aliasKey = `minimax_api/${key.slice('minimax/'.length)}`;
          const byAlias = this.config.modelLimits[aliasKey];
          if (byAlias !== undefined) return byAlias;
        }
        const slash = key.indexOf('/');
        if (slash > 0) {
          const shortKey = key.slice(slash + 1);
          const byModelId = this.config.modelLimits[shortKey];
          if (byModelId !== undefined) return byModelId;
        }
        return this.config.globalMaxConcurrent;
      }
      case 'profile': {
        const key = bucketKey.slice('profile:'.length);
        const registeredOverride = this.profileOverrides.get(key);
        const configuredLimit = this.config.profileLimits[key];
        // Single source of truth for profile concurrency limit:
        // registryOverride (profile.maxConcurrencyOverride) ?? profileLimits[id] ?? globalMaxConcurrent.
        return (
          registeredOverride ??
          configuredLimit ??
          this.config.globalMaxConcurrent
        );
      }
    }
  }

  getOccupancySnapshot(): WorkerOccupancySnapshot {
    const nowMs = this.now();

    const bucketSet = new Set<string>(['global', 'external-pool']);
    for (const k of this.activeCounts.keys()) bucketSet.add(k);
    for (const k of this.mirroredTotals.keys()) bucketSet.add(k);
    for (const [k, record] of this.cooldowns.entries()) {
      if (record.untilMs > nowMs) {
        bucketSet.add(k);
      }
    }
    for (const k of Object.keys(this.config.backendLimits)) {
      bucketSet.add(`backend:${k}`);
    }
    for (const k of Object.keys(this.config.adapterLimits)) {
      bucketSet.add(`adapter:${k}`);
    }
    for (const k of Object.keys(this.config.providerAuthLimits)) {
      bucketSet.add(`provider:${k}`);
    }
    for (const k of Object.keys(this.config.modelLimits)) {
      bucketSet.add(`model:${k}`);
    }
    for (const k of Object.keys(this.config.profileLimits)) {
      bucketSet.add(`profile:${k}`);
    }
    for (const k of this.profileOverrides.keys()) {
      bucketSet.add(`profile:${k}`);
    }

    const queuedByBucket = new Map<string, number>();
    for (const waiter of this.queue) {
      if (waiter.settled) continue;
      const blockers = this.findBlockingBuckets(waiter.buckets);
      for (const b of blockers) {
        bucketSet.add(b);
        queuedByBucket.set(b, (queuedByBucket.get(b) ?? 0) + 1);
      }
      for (const b of waiter.buckets) {
        bucketSet.add(b);
      }
    }

    const buckets: WorkerBucketOccupancy[] = [...bucketSet]
      .sort((a, b) => a.localeCompare(b, 'en'))
      .map((bucketKey) => {
        const cooldown = this.cooldowns.get(bucketKey);
        const cooldownActive =
          cooldown !== undefined && cooldown.untilMs > nowMs;
        return {
          bucketKey,
          dimension: parseBucketDimension(bucketKey),
          limit: this.getBucketLimit(bucketKey),
          active: this.activeCounts.get(bucketKey) ?? 0,
          mirroredActive: this.mirroredTotals.get(bucketKey) ?? 0,
          queued: queuedByBucket.get(bucketKey) ?? 0,
          ...(cooldownActive
            ? { cooldownUntil: new Date(cooldown.untilMs).toISOString() }
            : {}),
        };
      });

    let waitingCount = 0;
    for (const lease of this.activeLeases.values()) {
      if (!lease.released && lease.suspended) {
        waitingCount += 1;
      }
    }

    return {
      updatedAt: new Date(nowMs).toISOString(),
      globalActive: this.activeCounts.get('global') ?? 0,
      globalMirroredActive: this.mirroredTotals.get('global') ?? 0,
      globalLimit: this.config.globalMaxConcurrent,
      queuedCount: this.queue.filter((w) => !w.settled).length,
      waitingCount,
      buckets,
    };
  }

  dispose(reason = 'Scheduler disposed'): void {
    this.disposed = true;
    for (const cooldown of this.cooldowns.values()) {
      if (cooldown.timer) clearTimeout(cooldown.timer);
    }
    this.cooldowns.clear();

    const pending = this.queue.splice(0, this.queue.length);
    for (const waiter of pending) {
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.cleanupAbort?.();
      waiter.reject(new Error(reason));
    }
  }

  private pruneExpiredCooldowns(): void {
    const nowMs = this.now();
    for (const [key, record] of this.cooldowns.entries()) {
      if (record.untilMs <= nowMs) {
        if (record.timer) clearTimeout(record.timer);
        this.cooldowns.delete(key);
      }
    }
  }

  private findConflictingWorkspaceBucket(
    requestedKey: string,
  ): string | undefined {
    const requestedPath = requestedKey.slice('workspace:'.length);
    for (const [heldKey, count] of this.activeCounts.entries()) {
      if (count > 0 && heldKey.startsWith('workspace:')) {
        if (
          areWorkspacePathsConflicting(
            requestedPath,
            heldKey.slice('workspace:'.length),
          )
        ) {
          return heldKey;
        }
      }
    }
    for (const [heldKey, count] of this.mirroredTotals.entries()) {
      if (count > 0 && heldKey.startsWith('workspace:')) {
        if (
          areWorkspacePathsConflicting(
            requestedPath,
            heldKey.slice('workspace:'.length),
          )
        ) {
          return heldKey;
        }
      }
    }
    return undefined;
  }

  private findBlockingBuckets(buckets: readonly string[]): string[] {
    const nowMs = this.now();
    const blockers: string[] = [];
    for (const bucketKey of buckets) {
      const cooldown = this.cooldowns.get(bucketKey);
      if (cooldown && cooldown.untilMs > nowMs) {
        blockers.push(bucketKey);
        continue;
      }
      if (parseBucketDimension(bucketKey) === 'workspace') {
        const conflicting = this.findConflictingWorkspaceBucket(bucketKey);
        if (conflicting) {
          if (!blockers.includes(conflicting)) {
            blockers.push(conflicting);
          }
          continue;
        }
      }
      const limit = this.getBucketLimit(bucketKey);
      const used =
        (this.activeCounts.get(bucketKey) ?? 0) +
        (this.mirroredTotals.get(bucketKey) ?? 0);
      if (used >= limit) {
        blockers.push(bucketKey);
      }
    }
    return blockers;
  }

  private reserveBucketsAtomically(buckets: readonly string[]): void {
    for (const bucketKey of buckets) {
      this.activeCounts.set(
        bucketKey,
        (this.activeCounts.get(bucketKey) ?? 0) + 1,
      );
    }
  }

  private releaseBuckets(buckets: Iterable<string>): void {
    for (const bucketKey of buckets) {
      const current = this.activeCounts.get(bucketKey) ?? 0;
      if (current <= 1) {
        this.activeCounts.delete(bucketKey);
      } else {
        this.activeCounts.set(bucketKey, current - 1);
      }
    }
  }

  private issueLease(input: {
    readonly runId: string;
    readonly buckets: readonly string[];
    readonly waitingSlotPolicy: WaitingSlotPolicy;
    readonly onScheduleEvent?: (event: CoreScheduleEvent) => void;
  }): SlotLease {
    this.reserveBucketsAtomically(input.buckets);
    const leaseId = `lease-${randomUUID().slice(0, 12)}`;
    const record: ActiveLeaseRecord = {
      leaseId,
      runId: input.runId,
      allBuckets: [...input.buckets],
      heldBuckets: new Set(input.buckets),
      releasedWhileWaiting: new Set(),
      waitingSlotPolicy: input.waitingSlotPolicy,
      ...(input.onScheduleEvent
        ? { onScheduleEvent: input.onScheduleEvent }
        : {}),
      acquiredAtMs: this.now(),
      suspended: false,
      released: false,
    };
    this.activeLeases.set(leaseId, record);
    const leaseFacade = this.createLeaseFacade(record);

    this.safeEmitScheduleEvent(input.onScheduleEvent, {
      type: 'run.started',
      runId: input.runId,
      leaseId,
      buckets: [...input.buckets],
    });
    this.emitOccupancy();

    return leaseFacade;
  }

  private createLeaseFacade(record: ActiveLeaseRecord): SlotLease {
    const scheduler = this;
    return {
      leaseId: record.leaseId,
      runId: record.runId,
      buckets: record.allBuckets,
      acquiredAtMs: record.acquiredAtMs,
      waitingSlotPolicy: record.waitingSlotPolicy,
      get released() {
        return record.released;
      },
      get suspended() {
        return record.suspended;
      },
      suspendForWaiting(): readonly string[] {
        return scheduler.suspendLease(record);
      },
      resumeFromWaiting(signal?: AbortSignal): Promise<readonly string[]> {
        return scheduler.resumeLease(record, signal);
      },
      release(): void {
        scheduler.releaseLease(record);
      },
    };
  }

  private suspendLease(record: ActiveLeaseRecord): readonly string[] {
    if (record.released || record.suspended) {
      return [];
    }
    record.suspended = true;
    const toRelease: string[] = [];

    // Converged waitingSlotPolicy semantics:
    // - 'hold-all': retain every bucket.
    // - 'release-llm-keep-process' | 'release-all': ALWAYS keep `keepOnWait` buckets
    //   (`workspace:*`, `external-pool`, `adapter:*`) and release only LLM/quota buckets
    //   (`global`, `backend`, `provider`, `model`, `profile`).
    if (record.waitingSlotPolicy !== 'hold-all') {
      for (const b of record.heldBuckets) {
        if (!isKeepOnWaitBucket(b)) {
          toRelease.push(b);
        }
      }
    }

    if (toRelease.length > 0) {
      for (const b of toRelease) {
        record.heldBuckets.delete(b);
        record.releasedWhileWaiting.add(b);
      }
      this.releaseBuckets(toRelease);
      this.drainQueue();
    }

    this.safeEmitScheduleEvent(record.onScheduleEvent, {
      type: 'run.suspended',
      runId: record.runId,
      policy: record.waitingSlotPolicy,
      releasedBuckets: toRelease,
    });
    this.emitOccupancy();
    return toRelease;
  }

  private resumeLease(
    record: ActiveLeaseRecord,
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    if (this.disposed) {
      return Promise.reject(
        new Error('WorkerConcurrencyScheduler has been disposed.'),
      );
    }
    if (record.released) {
      return Promise.reject(
        new Error(`SlotLease "${record.leaseId}" has already been released.`),
      );
    }
    if (!record.suspended) {
      return Promise.resolve([]);
    }
    if (record.pendingResumeToken || record.pendingResumePromise) {
      return Promise.reject(
        new Error(
          `SlotLease "${record.leaseId}" already has a resumeFromWaiting() operation in flight.`,
        ),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new Error(
          `SlotLease "${record.leaseId}" resume aborted before reacquisition.`,
        ),
      );
    }

    // Claim exclusive resume lock BEFORE any synchronous drainQueue()/observer callback
    // so re-entrant resumeFromWaiting() calls cannot double-reserve the same lease's slots.
    const token = Symbol('resume');
    record.pendingResumeToken = token;
    const clearToken = () => {
      if (record.pendingResumeToken === token) {
        record.pendingResumeToken = undefined;
        record.pendingResumeCancel = undefined;
        record.pendingResumePromise = undefined;
      }
    };

    try {
      // Drain any already-eligible waiters first before checking immediate resume capacity.
      if (this.queue.length > 0) {
        this.drainQueue();
      }

      // Re-verify all invariants after drainQueue(), since synchronous observers may have
      // disposed the scheduler, released the lease, or aborted the caller's signal.
      if (this.disposed) {
        clearToken();
        return Promise.reject(
          new Error('WorkerConcurrencyScheduler has been disposed.'),
        );
      }
      if (record.released) {
        clearToken();
        return Promise.reject(
          new Error(`SlotLease "${record.leaseId}" has already been released.`),
        );
      }
      if (!record.suspended || record.pendingResumeToken !== token) {
        clearToken();
        return Promise.resolve([]);
      }
      if (signal?.aborted) {
        clearToken();
        return Promise.reject(
          new Error(
            `SlotLease "${record.leaseId}" resume aborted before reacquisition.`,
          ),
        );
      }

      const needed = [...record.releasedWhileWaiting];
      if (needed.length === 0) {
        record.suspended = false;
        clearToken();
        this.safeEmitScheduleEvent(record.onScheduleEvent, {
          type: 'run.resumed',
          runId: record.runId,
          reacquiredBuckets: [],
        });
        this.emitOccupancy();
        return Promise.resolve([]);
      }

      const blockers = this.findBlockingBuckets(needed);
      if (blockers.length === 0) {
        this.reserveBucketsAtomically(needed);
        for (const b of needed) {
          record.releasedWhileWaiting.delete(b);
          record.heldBuckets.add(b);
        }
        record.suspended = false;
        clearToken();
        this.safeEmitScheduleEvent(record.onScheduleEvent, {
          type: 'run.resumed',
          runId: record.runId,
          reacquiredBuckets: needed,
        });
        this.emitOccupancy();
        return Promise.resolve(needed);
      }

      let resolveResume!: (buckets: readonly string[]) => void;
      let rejectResume!: (error: Error) => void;
      const resumePromise = new Promise<readonly string[]>(
        (resolve, reject) => {
          resolveResume = resolve;
          rejectResume = reject;
        },
      );

      const waiterId = `resume-${randomUUID().slice(0, 12)}`;
      const waiter: QueuedWaiter = {
        waiterId,
        runId: record.runId,
        buckets: needed,
        // Resuming an already-started waiting worker gets high priority to avoid starvation.
        basePriority: PRIORITY_WEIGHT.urgent,
        queuedAtMs: this.now(),
        waitingSlotPolicy: record.waitingSlotPolicy,
        isResume: true,
        resolve: () => {
          clearToken();
          if (record.released || !record.suspended) {
            // Lease was released or already resumed concurrently; immediately return reserved slots.
            this.releaseBuckets(needed);
            this.drainQueue();
            rejectResume(
              new Error(
                `SlotLease "${record.leaseId}" is no longer suspended while resuming.`,
              ),
            );
            return;
          }
          for (const b of needed) {
            record.releasedWhileWaiting.delete(b);
            record.heldBuckets.add(b);
          }
          record.suspended = false;
          resolveResume(needed);
          this.safeEmitScheduleEvent(record.onScheduleEvent, {
            type: 'run.resumed',
            runId: record.runId,
            reacquiredBuckets: needed,
          });
          this.emitOccupancy();
        },
        reject: (err) => {
          clearToken();
          rejectResume(err);
        },
        settled: false,
      };

      if (signal) {
        const onAbort = () => {
          this.cancelWaiter(waiter, 'resume-aborted');
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanupAbort = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      // Bind pendingResumePromise & pendingResumeCancel BEFORE emitting occupancy so a
      // synchronous abort inside onOccupancyChanged cleanly clears them without overwrite.
      record.pendingResumeCancel = () =>
        this.cancelWaiter(waiter, 'lease-released');
      record.pendingResumePromise = resumePromise;
      this.queue.push(waiter);
      this.emitOccupancy();

      return resumePromise;
    } catch (error) {
      clearToken();
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  private releaseLease(record: ActiveLeaseRecord): void {
    if (record.released) return;
    record.released = true;
    record.suspended = false;
    record.pendingResumeCancel?.();
    record.pendingResumeToken = undefined;
    record.pendingResumeCancel = undefined;
    record.pendingResumePromise = undefined;
    this.activeLeases.delete(record.leaseId);

    const toRelease = [...record.heldBuckets];
    record.heldBuckets.clear();
    record.releasedWhileWaiting.clear();
    if (toRelease.length > 0) {
      this.releaseBuckets(toRelease);
    }
    this.drainQueue();
    this.emitOccupancy();
  }

  private effectivePriority(waiter: QueuedWaiter, nowMs: number): number {
    const waitedMs = Math.max(0, nowMs - waiter.queuedAtMs);
    const agingBoost = Math.floor(waitedMs / this.agingIntervalMs);
    return waiter.basePriority + agingBoost;
  }

  private sortedQueueIndices(): number[] {
    const nowMs = this.now();
    const indices = this.queue
      .map((_, index) => index)
      .filter((index) => {
        const entry = this.queue[index];
        return entry !== undefined && !entry.settled;
      });
    indices.sort((aIdx, bIdx) => {
      const a = this.queue[aIdx];
      const b = this.queue[bIdx];
      if (!a || !b) return 0;
      const prioDiff =
        this.effectivePriority(b, nowMs) - this.effectivePriority(a, nowMs);
      if (prioDiff !== 0) return prioDiff;
      return a.queuedAtMs - b.queuedAtMs;
    });
    return indices;
  }

  private computeQueuePosition(waiterId: string): number {
    const sorted = this.sortedQueueIndices();
    for (let i = 0; i < sorted.length; i += 1) {
      const idx = sorted[i];
      if (idx !== undefined && this.queue[idx]?.waiterId === waiterId) {
        return i + 1;
      }
    }
    return sorted.length;
  }

  private cancelWaiter(waiter: QueuedWaiter, reason: string): boolean {
    if (waiter.settled) return false;
    waiter.settled = true;
    waiter.cleanupAbort?.();
    const idx = this.queue.indexOf(waiter);
    if (idx >= 0) {
      this.queue.splice(idx, 1);
    }
    waiter.reject(
      new Error(`Queued worker run "${waiter.runId}" cancelled (${reason}).`),
    );
    this.emitOccupancy();
    return true;
  }

  /**
   * Work-conserving atomic scan: inspects queued entries in aged-priority order,
   * skipping any entry blocked by full or cooled-down buckets so ready entries
   * targeting other buckets can proceed immediately without head-of-line blocking.
   */
  private drainQueue(): void {
    if (this.disposed || this.queue.length === 0) return;
    this.pruneExpiredCooldowns();

    let madeProgress = true;
    while (madeProgress && this.queue.length > 0) {
      madeProgress = false;
      const sorted = this.sortedQueueIndices();
      for (const idx of sorted) {
        const waiter = this.queue[idx];
        if (!waiter || waiter.settled) continue;

        const blockers = this.findBlockingBuckets(waiter.buckets);
        if (blockers.length > 0) {
          // Work-conserving: skip blocked waiter and inspect subsequent waiters.
          continue;
        }

        waiter.settled = true;
        waiter.cleanupAbort?.();
        const currentPos = this.queue.indexOf(waiter);
        if (currentPos >= 0) {
          this.queue.splice(currentPos, 1);
        }

        if (waiter.isResume) {
          this.reserveBucketsAtomically(waiter.buckets);
          waiter.resolve(waiter.buckets);
        } else {
          const lease = this.issueLease({
            runId: waiter.runId,
            buckets: waiter.buckets,
            waitingSlotPolicy: waiter.waitingSlotPolicy,
            onScheduleEvent: waiter.onScheduleEvent,
          });
          waiter.resolve(lease);
        }
        madeProgress = true;
        break;
      }
    }
  }

  private safeEmitScheduleEvent(
    cb: ((event: CoreScheduleEvent) => void) | undefined,
    event: CoreScheduleEvent,
  ): void {
    if (!cb) return;
    try {
      cb(event);
    } catch {
      // Isolate observer callback failures so scheduler leases and waiter promises never leak or hang.
    }
  }

  private emitOccupancy(): void {
    if (!this.onOccupancyChanged) return;
    try {
      this.onOccupancyChanged(this.getOccupancySnapshot());
    } catch {
      // Isolate observer callback failures so scheduler state transitions always complete safely.
    }
  }
}
