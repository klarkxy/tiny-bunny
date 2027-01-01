import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type {
  ExternalWorkerTargetSpec,
  SwarmMemberRecord,
  SwarmRecord,
  WorkerTargetSpec,
} from '@tiny-bunny/shared-contract';
import { parseBucketDimension } from '../workers/concurrency-scheduler.js';
import type {
  AdapterStreamEvent,
  ExternalAgentAdapter,
  ExternalTurnRequest,
  SlotLease,
  WorkerDriver,
  WorkerDriverHooks,
  WorkerRunHandle,
  WorkerRunResult,
  WorkerTurnRequest,
} from '../workers/contracts.js';
import {
  normalizeModelLimitKey,
  normalizeProviderAuthLimitKey,
  normalizeWorkerProviderId,
} from '../workers/defaults.js';
import type { WorkerService } from '../workers/service.js';
import {
  formatDirectWorkerPrompt,
  formatInboxBatchPrompt,
  formatTeamInitialBriefPrompt,
  RESTART_RESUME_PROMPT_PREFIX,
} from './board.js';
import type { SwarmDecisionInbox } from './decision-inbox.js';
import {
  type ClaimedDeliveryBatchItem,
  type SwarmMemberInternalRecord,
  type SwarmStore,
  toPublicSwarmMember,
} from './store.js';

export type ExternalWorkerDriverResolver = (
  target: ExternalWorkerTargetSpec,
) => WorkerDriver | undefined;

export interface SwarmSchedulerHooks {
  readonly onMemberUpdated?: (member: SwarmMemberRecord) => void;
  readonly onDirectWorkerFinished?: (input: {
    readonly swarmId: string;
    readonly member: SwarmMemberInternalRecord;
    readonly result: WorkerRunResult;
  }) => void | Promise<void>;
  readonly onTeamTurnCompleted?: (input: {
    readonly swarmId: string;
    readonly member: SwarmMemberInternalRecord;
    readonly runId: string;
    readonly result: WorkerRunResult;
    readonly postedDuringRun: boolean;
    readonly diffStat?: string;
  }) => void;
  readonly onTeamMemberFailed?: (input: {
    readonly swarmId: string;
    readonly member: SwarmMemberInternalRecord;
    readonly error: string;
  }) => void;
  readonly onTurnLimitReached?: (input: {
    readonly swarmId: string;
    readonly turnCount: number;
    readonly maxTurns: number;
  }) => void;
  readonly isMemberSwitching?: (memberId: string) => boolean;
  readonly hasUnthrottledPendingDelivery?: (
    swarmId: string,
    memberId: string,
  ) => boolean;
  readonly onPostSystemNotice?: (notice: {
    readonly swarmId: string;
    readonly body: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }) => void;
  readonly onSchedulerError?: (info: {
    readonly swarmId: string;
    readonly memberId: string;
    readonly runId: string;
    readonly error: string;
  }) => void;
}

export interface SwarmSchedulerOptions {
  readonly store: SwarmStore;
  readonly workerService: WorkerService;
  readonly decisionInbox: SwarmDecisionInbox;
  readonly hooks?: SwarmSchedulerHooks;
  readonly builtinDriverOverride?: WorkerDriver;
  readonly externalDriver?: WorkerDriver;
  readonly externalDriverResolver?: ExternalWorkerDriverResolver;
  readonly shutdownAbortTimeoutMs?: number;
  /** Interval for periodic reaper checking `unconfirmedRuns` (default: 10_000ms). */
  readonly unconfirmedReapIntervalMs?: number;
  /** Max age before forcing `terminateTree` and reclaiming an unconfirmed cancel (default: 60_000ms). */
  readonly unconfirmedMaxAgeMs?: number;
  /** Optional PID liveness checker override (defaults to `workerService.processManager.isPidAlive`). */
  readonly isPidAlive?: (pid: number) => boolean;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

interface ActiveMemberRun {
  readonly runId: string;
  readonly swarmId: string;
  readonly memberId: string;
  readonly generation: number;
  readonly controller: AbortController;
  readonly donePromise: Promise<void>;
  phase: 'queued' | 'running' | 'finishing';
  cancelQueuedWaiter?: () => boolean;
  lease?: SlotLease;
  handle?: WorkerRunHandle;
  claimedDeliveryIds: string[];
  postedDuringRun: boolean;
  stopKind?: 'manual' | 'killed' | 'shutdown';
  cancelConfirmed: boolean;
  doneSettled: boolean;
  doneUnconfirmedExit: boolean;
  unconfirmedSinceMs?: number;
  orphaned?: boolean;
  reaping?: boolean;
  suppressImmediateFollowup?: boolean;
}

const DEFAULT_SHUTDOWN_ABORT_TIMEOUT_MS = 5_000;
export const DEFAULT_UNCONFIRMED_REAP_INTERVAL_MS = 10_000;
export const DEFAULT_UNCONFIRMED_MAX_AGE_MS = 60_000;

const GIT_ENV_STRIP_KEYS = [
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

function buildCleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_STRIP_KEYS) {
    delete env[key];
    if (process.platform === 'win32') {
      const lower = key.toLowerCase();
      for (const existing of Object.keys(env)) {
        if (existing.toLowerCase() === lower) {
          delete env[existing];
        }
      }
    }
  }
  return env;
}

const execFileAsync = promisify(execFile);
const DIFF_STAT_MAX_BUFFER = 2 * 1024 * 1024;

/**
 * Collects a short, sanitized `git diff --stat` + untracked file count summary for an isolated
 * worktree so external/leaf workers automatically attach diff evidence when posting to the board.
 */
export async function collectWorktreeDiffStatSafe(
  worktreePath: string | undefined,
): Promise<string | undefined> {
  if (!worktreePath) return undefined;
  try {
    const env = buildCleanGitEnv();
    // WP-A3: Disable untrusted repo fsmonitor/textconv/ext-diff hooks on worktree git calls.
    const { stdout: diffStatRaw } = await execFileAsync(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        'diff',
        '--no-textconv',
        '--no-ext-diff',
        '--stat',
        'HEAD',
      ],
      {
        cwd: worktreePath,
        env,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: DIFF_STAT_MAX_BUFFER,
      },
    );
    const diffStat = diffStatRaw.trim();
    if (diffStat) {
      const lastLine = diffStat.split(/\r?\n/u).pop()?.trim();
      if (lastLine) return lastLine.slice(0, 240);
    }
    const { stdout: statusRaw } = await execFileAsync(
      'git',
      ['-c', 'core.fsmonitor=false', 'status', '--porcelain'],
      {
        cwd: worktreePath,
        env,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: DIFF_STAT_MAX_BUFFER,
      },
    );
    const status = statusRaw.trim();
    if (!status) return undefined;
    const changedLines = status
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    return changedLines.length > 0
      ? `${changedLines.length} working-tree change(s)`
      : undefined;
  } catch {
    return undefined;
  }
}

function wrapExternalAdapterAsDriver(
  adapter: ExternalAgentAdapter,
): WorkerDriver {
  return {
    kind: 'external',
    waitingSlotPolicy: adapter.waitingSlotPolicy,
    processOwnership: adapter.processOwnership,
    startTurn(
      request: WorkerTurnRequest,
      hooks: WorkerDriverHooks,
    ): Promise<WorkerRunHandle> {
      if (request.target.kind !== 'external') {
        return Promise.reject(
          new Error(
            `External adapter "${adapter.backendId}" cannot run builtin target.`,
          ),
        );
      }
      const extReq: ExternalTurnRequest = {
        ...request,
        target: request.target,
      };
      return adapter.startTurn(extReq, hooks);
    },
    dispose(reason?: string): Promise<void> {
      return adapter.dispose(reason);
    },
  };
}

function isUnconfirmedExitResult(res: WorkerRunResult): boolean {
  if (res.status !== 'failed' || !res.error) return false;
  return (
    res.error.includes('UNCONFIRMED_PROCESS_EXIT') ||
    /did not confirm aborting/iu.test(res.error)
  );
}

/**
 * Neutralizes `@token` sequences in interpolated error messages before posting a
 * system board notice so `extractMentions` cannot wake unrelated members or `@all`.
 */
function sanitizeNoticeErrorText(raw: string): string {
  return raw.replace(/@(?=[a-z0-9])/giu, '@\u200b');
}

function normalizeRateLimitBucketHint(rawHint: string): string {
  const trimmed = rawHint.trim();
  if (trimmed.startsWith('provider:')) {
    return `provider:${normalizeProviderAuthLimitKey(trimmed.slice('provider:'.length))}`;
  }
  if (trimmed.startsWith('model:')) {
    return `model:${normalizeModelLimitKey(trimmed.slice('model:'.length))}`;
  }
  return trimmed;
}

function inferRateLimitBucketKey(
  member: SwarmMemberInternalRecord,
  leaseBuckets: readonly string[],
  bucketHint?: string,
): string {
  if (bucketHint?.trim()) {
    const normalizedHint = normalizeRateLimitBucketHint(bucketHint);
    const dim = parseBucketDimension(normalizedHint);
    if (
      dim !== 'global' &&
      dim !== 'workspace' &&
      dim !== 'external-pool' &&
      leaseBuckets.includes(normalizedHint)
    ) {
      return normalizedHint;
    }
  }
  if (member.target.kind === 'builtin') {
    const providerId = normalizeWorkerProviderId(member.target.providerId);
    const authMode = member.target.authMode ?? 'api-key';
    return `provider:${providerId}:${authMode}`;
  }
  return `adapter:${member.target.backendId}`;
}

/**
 * Unified Swarm v2 Turn Scheduler driving BOTH `direct-worker` and `team` modes:
 * - Resolves drivers across built-in `BuiltinPiWorkerDriver` and pluggable external `WorkerDriver`s
 *   (fail-closed when unavailable; zero offline simulation).
 * - Acquires atomic 8-dim `SlotLease` from `WorkerConcurrencyScheduler` with work-conserving
 *   queueing and backpressure (`queuePosition` / `blockedBy`).
 * - Releases `SlotLease` strictly AFTER confirmed worker exit.
 * - Routes every permission gate through `SwarmDecisionInbox` with `waitingSlotPolicy` suspend/resume
 *   and strict fail-closed `access: 'read'` enforcement.
 * - Strictly separates `shutdown()` (`dispatched -> pending`, bounded abort timeout, closed-DB guards)
 *   from `stop()` / `kill()` (`canceled`).
 */
export class SwarmScheduler {
  private readonly store: SwarmStore;
  private readonly workerService: WorkerService;
  private readonly decisionInbox: SwarmDecisionInbox;
  private readonly hooks: SwarmSchedulerHooks;
  private readonly shutdownAbortTimeoutMs: number;
  private readonly unconfirmedReapIntervalMs: number;
  private readonly unconfirmedMaxAgeMs: number;
  private readonly checkPidAlive: (pid: number) => boolean;
  private readonly now: () => number;

  private builtinDriverOverride?: WorkerDriver;
  private externalDriver?: WorkerDriver;
  private externalDriverResolver?: ExternalWorkerDriverResolver;

  private readonly activeRuns = new Map<string, ActiveMemberRun>();
  /** Tracks runs whose cancellation was NOT confirmed by the driver (retried by cancel/reaper/shutdown; blocks revival & worktree cleanup). */
  private readonly unconfirmedRuns = new Map<string, ActiveMemberRun>();
  /** Tracks unconfirmed runs detached from deleted swarms so `unconfirmedRuns` stays clean while reaper/shutdown still reclaim them. */
  private readonly orphanedRuns = new Map<string, ActiveMemberRun>();
  /**
   * Tracks members whose run was force-reclaimed by the reaper WITHOUT confirmed process exit
   * (`termConfirmed === false`), so worktree cleanup continues to fail-closed (409 WORKTREE_OWNER_ACTIVE)
   * until `handle.done` settles cleanly or the tracked OS PID is confirmed dead.
   */
  private readonly unconfirmedExitMembers = new Map<
    string,
    { readonly entry: ActiveMemberRun; readonly pid?: number }
  >();
  private readonly memberLastCompletedSeq = new Map<string, number>();
  /** Tracks members paused by restart recovery so their first resumed turn prepends a workspace-verification notice. */
  private readonly pendingRestartNoticeMemberIds = new Set<string>();
  private readonly pendingRecoveryTimers = new Set<
    ReturnType<typeof setTimeout>
  >();
  private unconfirmedReaperTimer?: ReturnType<typeof setInterval>;
  private shuttingDown = false;

  constructor(options: SwarmSchedulerOptions) {
    this.store = options.store;
    this.workerService = options.workerService;
    this.decisionInbox = options.decisionInbox;
    this.hooks = options.hooks ?? {};
    this.builtinDriverOverride = options.builtinDriverOverride;
    this.externalDriver = options.externalDriver;
    this.externalDriverResolver = options.externalDriverResolver;
    this.shutdownAbortTimeoutMs =
      options.shutdownAbortTimeoutMs && options.shutdownAbortTimeoutMs > 0
        ? options.shutdownAbortTimeoutMs
        : DEFAULT_SHUTDOWN_ABORT_TIMEOUT_MS;
    this.unconfirmedReapIntervalMs =
      options.unconfirmedReapIntervalMs && options.unconfirmedReapIntervalMs > 0
        ? options.unconfirmedReapIntervalMs
        : DEFAULT_UNCONFIRMED_REAP_INTERVAL_MS;
    this.unconfirmedMaxAgeMs =
      options.unconfirmedMaxAgeMs && options.unconfirmedMaxAgeMs > 0
        ? options.unconfirmedMaxAgeMs
        : DEFAULT_UNCONFIRMED_MAX_AGE_MS;
    this.checkPidAlive =
      options.isPidAlive ??
      ((pid: number) => this.workerService.processManager.isPidAlive(pid));
    this.now = options.now ?? (() => Date.now());
    if (!this.store.isClosed()) {
      for (const memberId of this.store.listRestartStoppedMemberIds()) {
        this.pendingRestartNoticeMemberIds.add(memberId);
      }
    }
  }

  setBuiltinDriverOverride(driver: WorkerDriver | undefined): void {
    this.builtinDriverOverride = driver;
  }

  setExternalDriver(driver: WorkerDriver | undefined): void {
    this.externalDriver = driver;
  }

  setExternalDriverResolver(
    resolver: ExternalWorkerDriverResolver | undefined,
  ): void {
    this.externalDriverResolver = resolver;
  }

  isMemberActiveOrQueued(memberId: string): boolean {
    return this.activeRuns.has(memberId) || this.unconfirmedRuns.has(memberId);
  }

  /**
   * Returns `true` if `memberId` still has an active, queued, unconfirmed, detached
   * orphaned, or force-reclaimed-without-confirmed-exit run whose OS process may still
   * be using the member's worktree directory.
   */
  hasLiveOrOrphanedRunForMember(memberId: string): boolean {
    if (this.isMemberActiveOrQueued(memberId)) return true;
    for (const run of this.orphanedRuns.values()) {
      if (run.memberId === memberId) return true;
    }
    const unconfirmedExit = this.unconfirmedExitMembers.get(memberId);
    if (unconfirmedExit) {
      const { entry, pid } = unconfirmedExit;
      if (
        (entry.doneSettled && !entry.doneUnconfirmedExit) ||
        (pid !== undefined && !this.checkPidAlive(pid))
      ) {
        this.unconfirmedExitMembers.delete(memberId);
        return false;
      }
      return true;
    }
    return false;
  }

  hasUnconfirmedRun(memberId: string): boolean {
    return this.unconfirmedRuns.has(memberId);
  }

  /** Marks that a team member explicitly posted to the board during its active turn. */
  markMemberPostedDuringActiveRun(memberId: string): void {
    const active = this.activeRuns.get(memberId);
    if (active) {
      active.postedDuringRun = true;
    }
  }

  resolveDriver(target: WorkerTargetSpec): WorkerDriver | undefined {
    if (target.kind === 'builtin') {
      return this.builtinDriverOverride ?? this.workerService.builtinDriver;
    }
    const fromResolver = this.externalDriverResolver?.(target);
    if (fromResolver) return fromResolver;
    if (this.externalDriver) return this.externalDriver;
    const serviceWithExternalDriver = this.workerService as WorkerService & {
      readonly externalDriver?: WorkerDriver;
      readonly getDriver?: (
        kind: 'builtin' | 'external',
      ) => WorkerDriver | undefined;
    };
    const fromWorkerService =
      serviceWithExternalDriver.getDriver?.('external') ??
      serviceWithExternalDriver.externalDriver;
    if (fromWorkerService) return fromWorkerService;
    const registeredAdapter = this.workerService.getExternalAdapter(
      target.backendId,
    );
    if (registeredAdapter) {
      return wrapExternalAdapterAsDriver(registeredAdapter);
    }
    return undefined;
  }

  private emitMemberUpdated(member: SwarmMemberInternalRecord): void {
    try {
      this.hooks.onMemberUpdated?.(toPublicSwarmMember(member));
    } catch {
      // Isolate observer callback failures.
    }
  }

  private emitSchedulerError(info: {
    readonly swarmId: string;
    readonly memberId: string;
    readonly runId: string;
    readonly error: string;
  }): void {
    try {
      this.hooks.onSchedulerError?.(info);
    } catch {
      // Isolate observer callback failures.
    }
  }

  private scheduleSetupRecoveryRetry(input: {
    readonly swarmId: string;
    readonly memberId: string;
    readonly runId: string;
    readonly retryableState: 'pending' | 'waiting';
    readonly claimedDeliveryIds: readonly string[];
    readonly errorMessage: string;
    deliveriesReverted: boolean;
    memberReset: boolean;
    attempt?: number;
  }): void {
    const delaysMs = [250, 1_000, 3_000] as const;
    const attempt = input.attempt ?? 0;
    const delayMs = delaysMs[attempt];
    if (delayMs === undefined || this.shuttingDown || this.store.isClosed()) {
      return;
    }
    const timer = setTimeout(() => {
      this.pendingRecoveryTimers.delete(timer);
      if (this.shuttingDown || this.store.isClosed()) return;
      if (!input.deliveriesReverted && input.claimedDeliveryIds.length > 0) {
        try {
          this.store.revertDeliveriesToPending(input.claimedDeliveryIds);
          input.deliveriesReverted = true;
        } catch (err) {
          console.error(
            `[SwarmScheduler] Deferred delivery revert attempt ${attempt + 1} failed for "${input.memberId}":`,
            err,
          );
        }
      }
      if (!input.memberReset) {
        try {
          const current = this.store.getMemberInternal(input.memberId);
          if (
            current?.state !== 'working' ||
            current.activeRunId !== input.runId
          ) {
            input.memberReset = true;
          } else {
            const reverted = this.store.updateMember(input.memberId, {
              state: input.retryableState,
              stopReason: null,
              activeRunId: null,
              queuePosition: null,
              blockedBy: null,
              lastError: input.errorMessage,
            });
            input.memberReset = Boolean(reverted);
            if (reverted) {
              this.emitMemberUpdated(reverted);
            }
          }
        } catch (err) {
          console.error(
            `[SwarmScheduler] Deferred member reset attempt ${attempt + 1} failed for "${input.memberId}":`,
            err,
          );
        }
      }
      if (!input.deliveriesReverted || !input.memberReset) {
        this.scheduleSetupRecoveryRetry({
          ...input,
          attempt: attempt + 1,
        });
      }
    }, delayMs);
    timer.unref?.();
    this.pendingRecoveryTimers.add(timer);
  }

  private clearUnconfirmedBlockedBy(memberId: string): void {
    if (this.store.isClosed()) return;
    try {
      const current = this.store.getMemberInternal(memberId);
      if (
        current &&
        current.blockedBy?.length === 1 &&
        current.blockedBy[0] === 'unconfirmed-cancel'
      ) {
        const cleared = this.store.updateMember(memberId, { blockedBy: null });
        if (cleared) {
          this.emitMemberUpdated(cleared);
        }
      }
    } catch (error) {
      console.error(
        `[SwarmScheduler] Failed to clear blockedBy for member "${memberId}":`,
        error,
      );
    }
  }

  private trackUnconfirmedRun(entry: ActiveMemberRun): void {
    if (entry.doneSettled && !entry.doneUnconfirmedExit) {
      if (this.unconfirmedRuns.get(entry.memberId) === entry) {
        this.unconfirmedRuns.delete(entry.memberId);
      }
      if (this.orphanedRuns.get(entry.runId) === entry) {
        this.orphanedRuns.delete(entry.runId);
      }
      entry.lease?.release();
      if (!entry.orphaned) {
        this.clearUnconfirmedBlockedBy(entry.memberId);
      }
      this.stopReaperIfIdle();
      return;
    }
    entry.unconfirmedSinceMs ??= this.now();
    if (entry.orphaned) {
      this.orphanedRuns.set(entry.runId, entry);
    } else {
      this.unconfirmedRuns.set(entry.memberId, entry);
    }
    this.ensureUnconfirmedReaperStarted();
  }

  private ensureUnconfirmedReaperStarted(): void {
    if (this.shuttingDown || this.unconfirmedReaperTimer !== undefined) return;
    if (this.unconfirmedRuns.size === 0 && this.orphanedRuns.size === 0) return;
    this.unconfirmedReaperTimer = setInterval(() => {
      void this.reapUnconfirmedRunsNow().catch((error: unknown) => {
        console.error(
          '[SwarmScheduler] Unconfirmed reaper tick failed:',
          error,
        );
      });
    }, this.unconfirmedReapIntervalMs);
    this.unconfirmedReaperTimer.unref?.();
  }

  private stopReaperIfIdle(): void {
    if (
      this.unconfirmedRuns.size === 0 &&
      this.orphanedRuns.size === 0 &&
      this.unconfirmedReaperTimer !== undefined
    ) {
      clearInterval(this.unconfirmedReaperTimer);
      this.unconfirmedReaperTimer = undefined;
    }
  }

  private getTrackedPidForRun(entry: ActiveMemberRun): number | undefined {
    if (
      typeof entry.handle?.pid === 'number' &&
      Number.isInteger(entry.handle.pid) &&
      entry.handle.pid > 0
    ) {
      return entry.handle.pid;
    }
    return this.workerService.processManager.getRunProcessInfo(entry.runId)
      ?.pid;
  }

  private reclaimUnconfirmedEntry(
    entry: ActiveMemberRun,
    isOrphan: boolean,
  ): void {
    if (isOrphan) {
      this.orphanedRuns.delete(entry.runId);
    } else {
      if (this.unconfirmedRuns.get(entry.memberId) === entry) {
        this.unconfirmedRuns.delete(entry.memberId);
      }
      if (this.activeRuns.get(entry.memberId) === entry) {
        this.activeRuns.delete(entry.memberId);
      }
    }
    entry.cancelConfirmed = true;
    entry.lease?.release();
    if (!isOrphan) {
      this.clearUnconfirmedBlockedBy(entry.memberId);
      this.maybeRescheduleAfterReclaim(entry.swarmId, entry.memberId);
    }
    this.stopReaperIfIdle();
  }

  private maybeRescheduleAfterReclaim(swarmId: string, memberId: string): void {
    if (this.shuttingDown || this.store.isClosed()) return;
    try {
      const latestSwarm = this.store.getSwarm(swarmId);
      const latestMember = this.store.getMemberInternal(memberId);
      if (
        latestSwarm?.status === 'active' &&
        latestMember &&
        latestMember.state !== 'killed' &&
        !(
          latestMember.state === 'stopped' &&
          latestMember.stopReason === 'manual'
        ) &&
        !(
          latestMember.state === 'stopped' &&
          latestMember.stopReason === 'failure'
        )
      ) {
        const hasEligiblePending = this.hooks.hasUnthrottledPendingDelivery
          ? this.hooks.hasUnthrottledPendingDelivery(swarmId, memberId)
          : (this.store.countPendingDeliveriesByMember(swarmId).get(memberId) ??
              0) > 0;
        if (hasEligiblePending) {
          queueMicrotask(() => {
            this.scheduleMember(swarmId, memberId);
          });
        }
      }
    } catch (error) {
      console.error(
        `[SwarmScheduler] Failed to reschedule member "${memberId}" after reclaim:`,
        error,
      );
    }
  }

  private attachHandleDoneObserver(
    entry: ActiveMemberRun,
    handle: WorkerRunHandle,
  ): void {
    void handle.done.then(
      (res) => {
        try {
          entry.doneSettled = true;
          entry.doneUnconfirmedExit = isUnconfirmedExitResult(res);
          if (!entry.doneUnconfirmedExit) {
            if (
              this.unconfirmedExitMembers.get(entry.memberId)?.entry === entry
            ) {
              this.unconfirmedExitMembers.delete(entry.memberId);
            }
            if (this.unconfirmedRuns.get(entry.memberId) === entry) {
              this.reclaimUnconfirmedEntry(entry, false);
            } else if (this.orphanedRuns.get(entry.runId) === entry) {
              this.reclaimUnconfirmedEntry(entry, true);
            }
          }
        } catch (error) {
          console.error(
            `[SwarmScheduler] handle.done observer failed for run "${entry.runId}":`,
            error,
          );
        }
      },
      () => {
        try {
          entry.doneSettled = true;
          entry.doneUnconfirmedExit = false;
          if (
            this.unconfirmedExitMembers.get(entry.memberId)?.entry === entry
          ) {
            this.unconfirmedExitMembers.delete(entry.memberId);
          }
          if (this.unconfirmedRuns.get(entry.memberId) === entry) {
            this.reclaimUnconfirmedEntry(entry, false);
          } else if (this.orphanedRuns.get(entry.runId) === entry) {
            this.reclaimUnconfirmedEntry(entry, true);
          }
        } catch (error) {
          console.error(
            `[SwarmScheduler] handle.done rejection observer failed for run "${entry.runId}":`,
            error,
          );
        }
      },
    );
  }

  /**
   * Periodic reaper for unconfirmed cancellations:
   * - If `handle.done` has settled cleanly -> release lease immediately.
   * - If OS PID is known and no longer alive -> release lease immediately.
   * - If unconfirmed age exceeds `unconfirmedMaxAgeMs` (default 60s) -> force `terminateTree` and release lease.
   */
  async reapUnconfirmedRunsNow(): Promise<void> {
    const candidates: Array<{
      readonly entry: ActiveMemberRun;
      readonly isOrphan: boolean;
    }> = [];
    for (const entry of this.unconfirmedRuns.values()) {
      candidates.push({ entry, isOrphan: false });
    }
    for (const entry of this.orphanedRuns.values()) {
      candidates.push({ entry, isOrphan: true });
    }
    if (candidates.length === 0) {
      this.stopReaperIfIdle();
      return;
    }

    const nowMs = this.now();
    for (const { entry, isOrphan } of candidates) {
      if (entry.reaping) continue;

      try {
        if (entry.doneSettled && !entry.doneUnconfirmedExit) {
          this.reclaimUnconfirmedEntry(entry, isOrphan);
          continue;
        }

        const pid = this.getTrackedPidForRun(entry);
        if (pid !== undefined && !this.checkPidAlive(pid)) {
          this.reclaimUnconfirmedEntry(entry, isOrphan);
          continue;
        }

        const sinceMs = entry.unconfirmedSinceMs ?? nowMs;
        if (nowMs - sinceMs >= this.unconfirmedMaxAgeMs) {
          entry.reaping = true;
          try {
            let termConfirmed = false;
            if (entry.handle?.terminateTree) {
              const res = await entry.handle
                .terminateTree('unconfirmed_cancel_timeout')
                .catch(() => ({ confirmed: false }));
              termConfirmed = res.confirmed;
            } else if (
              this.workerService.processManager.hasActiveRun(entry.runId)
            ) {
              const res = await this.workerService.processManager
                .forceTerminateRun(entry.runId, 'unconfirmed_cancel_timeout')
                .catch(() => ({ confirmed: false }));
              termConfirmed = res.confirmed;
            } else if (entry.handle) {
              const res = await entry.handle
                .cancel('unconfirmed_cancel_timeout')
                .catch(() => ({ confirmed: false }));
              termConfirmed = res.confirmed;
            }
            if (!termConfirmed) {
              const warnMsg = `Force-reclaimed unconfirmed cancelled run "${entry.runId}" for member "${entry.memberId}" after ${Math.round((nowMs - sinceMs) / 1000)}s without confirmed exit.`;
              console.warn(`[SwarmScheduler] ${warnMsg}`);
              this.unconfirmedExitMembers.set(entry.memberId, {
                entry,
                ...(pid !== undefined ? { pid } : {}),
              });
              this.emitSchedulerError({
                swarmId: entry.swarmId,
                memberId: entry.memberId,
                runId: entry.runId,
                error: warnMsg,
              });
            }
            this.reclaimUnconfirmedEntry(entry, isOrphan);
          } finally {
            entry.reaping = false;
          }
        }
      } catch (error) {
        console.error(
          `[SwarmScheduler] Failed while reaping unconfirmed run "${entry.runId}":`,
          error,
        );
      }
    }
    this.stopReaperIfIdle();
  }

  /**
   * Cleans up scheduler tracking for a deleted swarm:
   * - Removes `unconfirmedRuns` and `memberLastCompletedSeq` entries for the swarm's members.
   * - Immediately releases leases whose `handle.done` settled or whose OS PID is dead.
   * - Moves any still-live stubborn unconfirmed run into `orphanedRuns` so the reaper and
   *   `shutdown()` still reclaim it without leaking entries in `unconfirmedRuns`.
   */
  cleanupSwarmRuns(swarmId: string, memberIds: readonly string[]): void {
    const memberSet = new Set(memberIds);
    for (const memberId of memberSet) {
      this.memberLastCompletedSeq.delete(memberId);
      this.pendingRestartNoticeMemberIds.delete(memberId);
    }
    for (const [memberId, entry] of [...this.unconfirmedRuns.entries()]) {
      if (entry.swarmId !== swarmId && !memberSet.has(memberId)) continue;
      this.unconfirmedRuns.delete(memberId);
      if (this.activeRuns.get(memberId) === entry) {
        this.activeRuns.delete(memberId);
      }
      entry.orphaned = true;
      const pid = this.getTrackedPidForRun(entry);
      const deadOrSettled =
        (entry.doneSettled && !entry.doneUnconfirmedExit) ||
        (pid !== undefined && !this.checkPidAlive(pid));
      if (deadOrSettled) {
        entry.cancelConfirmed = true;
        entry.lease?.release();
      } else {
        entry.unconfirmedSinceMs ??= this.now();
        this.orphanedRuns.set(entry.runId, entry);
        this.ensureUnconfirmedReaperStarted();
      }
    }
    this.stopReaperIfIdle();
  }

  /**
   * Schedules an eligible member to run its next batch of pending board deliveries.
   * Non-blocking: enqueues into the 8-dim `WorkerConcurrencyScheduler` when buckets are saturated.
   */
  scheduleMember(swarmId: string, memberId: string): void {
    if (this.shuttingDown || this.store.isClosed()) return;
    if (this.unconfirmedRuns.has(memberId)) {
      const blockedMember = this.store.getMemberInternal(memberId);
      if (
        blockedMember &&
        blockedMember.swarmId === swarmId &&
        !(
          blockedMember.blockedBy?.length === 1 &&
          blockedMember.blockedBy[0] === 'unconfirmed-cancel'
        )
      ) {
        const updated = this.store.updateMember(memberId, {
          blockedBy: ['unconfirmed-cancel'],
        });
        if (updated) {
          this.emitMemberUpdated(updated);
        }
      }
      return;
    }
    if (this.activeRuns.has(memberId)) {
      return;
    }
    if (this.hooks.isMemberSwitching?.(memberId)) {
      return;
    }

    const swarm = this.store.getSwarm(swarmId);
    if (swarm?.status !== 'active') return;

    const member = this.store.getMemberInternal(memberId);
    if (!member || member.swarmId !== swarmId) return;
    if (member.state === 'killed') return;
    if (member.state === 'stopped' && member.stopReason === 'manual') return;

    const pendingCounts = this.store.countPendingDeliveriesByMember(swarmId);
    if ((pendingCounts.get(memberId) ?? 0) === 0) return;

    const runId = `srun-${randomUUID().slice(0, 12)}`;
    const controller = new AbortController();

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const entry: ActiveMemberRun = {
      runId,
      swarmId,
      memberId,
      generation: member.generation,
      controller,
      donePromise,
      phase: 'queued',
      claimedDeliveryIds: [],
      postedDuringRun: false,
      cancelConfirmed: false,
      doneSettled: false,
      doneUnconfirmedExit: false,
    };
    this.activeRuns.set(memberId, entry);

    void this.executeMemberRun(swarm, member, entry)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          `[SwarmScheduler] Unexpected error in member run "${entry.runId}" (swarm=${swarmId}, member=${memberId}):`,
          error,
        );
        if (
          entry.lease &&
          !entry.lease.released &&
          !this.unconfirmedRuns.has(memberId) &&
          !this.orphanedRuns.has(entry.runId)
        ) {
          entry.lease.release();
        }
        this.emitSchedulerError({
          swarmId,
          memberId,
          runId: entry.runId,
          error: message,
        });
      })
      .finally(() => {
        try {
          if (this.activeRuns.get(memberId) === entry) {
            this.activeRuns.delete(memberId);
          }
        } finally {
          resolveDone();
        }

        // If more pending deliveries arrived while this member was running, schedule next batch
        // (respecting directed ping-pong cooldowns so a throttled pair is never re-woken early).
        try {
          if (
            !this.shuttingDown &&
            !this.store.isClosed() &&
            !entry.stopKind &&
            !entry.suppressImmediateFollowup
          ) {
            const latestSwarm = this.store.getSwarm(swarmId);
            const latestMember = this.store.getMemberInternal(memberId);
            if (
              latestSwarm?.status === 'active' &&
              latestMember &&
              latestMember.state !== 'killed' &&
              !(
                latestMember.state === 'stopped' &&
                latestMember.stopReason === 'manual'
              ) &&
              !(
                latestMember.state === 'stopped' &&
                latestMember.stopReason === 'failure'
              )
            ) {
              const hasEligiblePending = this.hooks
                .hasUnthrottledPendingDelivery
                ? this.hooks.hasUnthrottledPendingDelivery(swarmId, memberId)
                : (this.store
                    .countPendingDeliveriesByMember(swarmId)
                    .get(memberId) ?? 0) > 0;
              if (hasEligiblePending) {
                queueMicrotask(() => {
                  this.scheduleMember(swarmId, memberId);
                });
              }
            }
          }
        } catch (followupError) {
          const message =
            followupError instanceof Error
              ? followupError.message
              : String(followupError);
          console.error(
            `[SwarmScheduler] Post-run follow-up check failed for member "${memberId}":`,
            followupError,
          );
          this.emitSchedulerError({
            swarmId,
            memberId,
            runId: entry.runId,
            error: message,
          });
        }
      });
  }

  private async executeMemberRun(
    initialSwarm: SwarmRecord,
    initialMember: SwarmMemberInternalRecord,
    entry: ActiveMemberRun,
  ): Promise<void> {
    let member = initialMember;
    const driver = this.resolveDriver(member.target);
    if (!driver) {
      const errorMessage =
        member.target.kind === 'external'
          ? `No external WorkerDriver is registered for backend "${member.target.backendId}" (fail-closed).`
          : 'Builtin WorkerDriver is unavailable (fail-closed).';
      await this.failMemberRunBeforeStart(
        initialSwarm,
        member,
        entry,
        errorMessage,
      );
      return;
    }

    const effectiveWorkspaceDir =
      member.workspaceKind === 'share' && member.worktreePath
        ? member.worktreePath
        : initialSwarm.rootWorkspacePath;

    const resolvedWaitingSlotPolicy =
      member.target.kind === 'external'
        ? (this.workerService.getExternalAdapter(member.target.backendId)
            ?.waitingSlotPolicy ?? driver.waitingSlotPolicy)
        : driver.waitingSlotPolicy;

    // 1. Atomic 8-dimension concurrency slot acquisition (all-or-nothing, work-conserving).
    let lease: SlotLease;
    try {
      const acquireResult = this.workerService.scheduler.tryAcquireOrEnqueue({
        runId: entry.runId,
        profileId: member.profileId,
        target: member.target,
        access: member.access,
        workspaceDir: effectiveWorkspaceDir,
        isIsolatedGitWorktree:
          member.workspaceKind === 'share' && Boolean(member.worktreePath),
        priority: member.priority,
        waitingSlotPolicy: resolvedWaitingSlotPolicy,
        signal: entry.controller.signal,
        onScheduleEvent: (schedEvent) => {
          if (this.store.isClosed() || entry.stopKind) return;
          if (schedEvent.type === 'run.queued') {
            const updated = this.store.updateMember(member.id, {
              queuePosition: schedEvent.queuePosition,
              blockedBy: schedEvent.blockedBy,
            });
            if (updated) {
              member = updated;
              this.emitMemberUpdated(updated);
            }
          }
        },
      });

      if (acquireResult.acquired) {
        lease = acquireResult.lease;
      } else {
        entry.cancelQueuedWaiter = acquireResult.cancel;
        if (!this.store.isClosed() && !entry.stopKind) {
          const queuedUpdated = this.store.updateMember(member.id, {
            queuePosition: acquireResult.queuePosition,
            blockedBy: acquireResult.blockedBy,
          });
          if (queuedUpdated) {
            member = queuedUpdated;
            this.emitMemberUpdated(queuedUpdated);
          }
        }
        lease = await acquireResult.wait;
      }
    } catch (error) {
      // Cancelled while queued, disposed, or aborted before acquiring slot.
      if (this.shuttingDown || this.store.isClosed() || entry.stopKind) {
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      await this.failMemberRunBeforeStart(initialSwarm, member, entry, msg);
      return;
    }

    entry.lease = lease;
    entry.cancelQueuedWaiter = undefined;

    // Guard if stopped/killed/shutting down right as the lease arrived.
    if (this.shuttingDown || this.store.isClosed() || entry.stopKind) {
      lease.release();
      return;
    }

    let latestSwarm: SwarmRecord;
    let claimed: readonly ClaimedDeliveryBatchItem[];
    let turnRequest: WorkerTurnRequest;
    let driverHooks: WorkerDriverHooks;
    let turnBudget:
      | {
          readonly allowed: boolean;
          readonly turnCount: number;
          readonly maxTurns: number;
        }
      | undefined;
    let turnBudgetConsumed = false;
    let resumedAfterRestart = false;

    try {
      // Re-read member & swarm state after queueing to verify generation and active status.
      const recheckedSwarm = this.store.getSwarm(initialSwarm.id);
      const latestMember = this.store.getMemberInternal(member.id);
      if (
        recheckedSwarm?.status !== 'active' ||
        !latestMember ||
        latestMember.generation !== entry.generation ||
        latestMember.state === 'killed' ||
        (latestMember.state === 'stopped' &&
          latestMember.stopReason === 'manual')
      ) {
        lease.release();
        return;
      }
      latestSwarm = recheckedSwarm;
      member = latestMember;
      resumedAfterRestart =
        member.stopReason === 'restart' ||
        this.pendingRestartNoticeMemberIds.has(member.id);

      // 2. Atomically claim pending deliveries (`pending -> dispatched`).
      claimed = this.store.claimPendingDeliveries(member.id, entry.runId);
      if (claimed.length === 0) {
        // Nothing left to deliver; clear queue markers and release slot cleanly.
        const cleared = this.store.updateMember(member.id, {
          queuePosition: null,
          blockedBy: null,
        });
        if (cleared) this.emitMemberUpdated(cleared);
        lease.release();
        return;
      }

      entry.claimedDeliveryIds = claimed.map((item) => item.delivery.id);

      // Enforce per-swarm `maxTurns` BEFORE launching the turn.
      turnBudget = this.store.incrementSwarmTurnCountIfUnderLimit(
        latestSwarm.id,
      );
      if (!turnBudget.allowed) {
        this.store.revertDeliveriesToPending(entry.claimedDeliveryIds);
        const cleared = this.store.updateMember(member.id, {
          queuePosition: null,
          blockedBy: null,
        });
        if (cleared) this.emitMemberUpdated(cleared);
        lease.release();
        entry.suppressImmediateFollowup = true;
        try {
          this.hooks.onTurnLimitReached?.({
            swarmId: latestSwarm.id,
            turnCount: turnBudget.turnCount,
            maxTurns: turnBudget.maxTurns,
          });
        } catch {
          // Isolate limit callback failures.
        }
        return;
      }
      turnBudgetConsumed = true;

      entry.phase = 'running';

      const workingMember = this.store.updateMember(member.id, {
        state: 'working',
        stopReason: null,
        activeRunId: entry.runId,
        queuePosition: null,
        blockedBy: null,
        lastError: null,
      });
      if (workingMember) {
        member = workingMember;
        this.emitMemberUpdated(workingMember);
      }

      // 3. Build prompt from claimed deliveries & member mode.
      const prompt = this.buildTurnPrompt(
        latestSwarm,
        member,
        effectiveWorkspaceDir,
        claimed,
        resumedAfterRestart,
      );

      turnRequest = {
        runId: entry.runId,
        profileId: member.profileId,
        prompt,
        workspaceDir: effectiveWorkspaceDir,
        access: member.access,
        target: member.target,
        ...(member.runtimeSessionId
          ? { sessionId: member.runtimeSessionId }
          : {}),
        title: `Swarm ${latestSwarm.title} — ${member.name}`,
        signal: entry.controller.signal,
        metadata: {
          swarmId: latestSwarm.id,
          memberId: member.id,
          memberName: member.name,
          swarmMode: latestSwarm.mode,
        },
      };

      driverHooks = {
        onStreamEvent: (streamEvent: AdapterStreamEvent) => {
          if (this.store.isClosed()) return;
          if (streamEvent.type === 'session.ready' && streamEvent.sessionId) {
            const bound = this.store.updateMember(member.id, {
              runtimeSessionId: streamEvent.sessionId,
              ...(streamEvent.model
                ? { resolvedModel: streamEvent.model }
                : {}),
            });
            if (bound) {
              member = bound;
              this.emitMemberUpdated(bound);
            }
          } else if (streamEvent.type === 'rate_limited') {
            const bucketKey = inferRateLimitBucketKey(
              member,
              lease.buckets,
              streamEvent.bucketHint,
            );
            this.workerService.scheduler.recordRateLimit(bucketKey, {
              ...(streamEvent.retryAfterMs !== undefined
                ? { retryAfterMs: streamEvent.retryAfterMs }
                : {}),
            });
          }
        },
        requestPermission: (permReq, permSignal) => {
          return this.decisionInbox.requestApproval({
            swarmId: latestSwarm.id,
            memberId: member.id,
            memberName: member.name,
            access: member.access,
            request: permReq,
            lease,
            signal: entry.controller.signal,
            ...(permSignal && permSignal !== entry.controller.signal
              ? { requestSignal: permSignal }
              : {}),
          });
        },
      };
    } catch (setupError) {
      // Never leak SlotLease or consume `maxTurns` budget if setup between acquire and startTurn throws!
      lease.release();
      if (turnBudgetConsumed && !this.store.isClosed()) {
        try {
          this.store.decrementSwarmTurnCount(initialSwarm.id);
        } catch {
          // Best-effort turn budget rollback.
        }
      }
      entry.suppressImmediateFollowup = true;
      const message =
        setupError instanceof Error ? setupError.message : String(setupError);
      console.error(
        `[SwarmScheduler] Setup failed before startTurn for member "${member.name}" (${member.id}):`,
        setupError,
      );
      if (!this.store.isClosed()) {
        let deliveriesReverted = entry.claimedDeliveryIds.length === 0;
        let memberReset = false;
        if (entry.claimedDeliveryIds.length > 0) {
          try {
            this.store.revertDeliveriesToPending(entry.claimedDeliveryIds);
            deliveriesReverted = true;
          } catch (revertError) {
            console.error(
              `[SwarmScheduler] Failed to revert deliveries for "${member.id}":`,
              revertError,
            );
          }
        }
        const retryableState =
          initialMember.state === 'pending' ? 'pending' : 'waiting';
        try {
          const reverted = this.store.updateMember(member.id, {
            state: retryableState,
            stopReason: null,
            activeRunId: null,
            queuePosition: null,
            blockedBy: null,
            lastError: message,
          });
          memberReset = Boolean(reverted);
          if (reverted) {
            this.emitMemberUpdated(reverted);
          }
        } catch (stateError) {
          console.error(
            `[SwarmScheduler] Failed to reset member "${member.id}" to retryable state:`,
            stateError,
          );
        }
        if (!deliveriesReverted || !memberReset) {
          this.scheduleSetupRecoveryRetry({
            swarmId: initialSwarm.id,
            memberId: member.id,
            runId: entry.runId,
            retryableState,
            claimedDeliveryIds: [...entry.claimedDeliveryIds],
            errorMessage: message,
            deliveriesReverted,
            memberReset,
          });
        }
        try {
          const safeMessage = sanitizeNoticeErrorText(message);
          const recoverySummary =
            deliveriesReverted && memberReset
              ? 'Deliveries were returned to pending for retry.'
              : `Automatic recovery was incomplete (deliveriesReverted=${deliveriesReverted}, memberReset=${memberReset}); restart or manual retry may be required.`;
          this.hooks.onPostSystemNotice?.({
            swarmId: initialSwarm.id,
            body: `Scheduler failed before starting turn for member "${member.name}": ${safeMessage}. ${recoverySummary}`,
            metadata: {
              kind: 'scheduler_setup_error',
              memberId: member.id,
              runId: entry.runId,
              deliveriesReverted,
              memberReset,
            },
          });
        } catch {
          // Isolate board notification error.
        }
      }
      this.emitSchedulerError({
        swarmId: initialSwarm.id,
        memberId: member.id,
        runId: entry.runId,
        error: message,
      });
      return;
    }

    // 4. Invoke unified WorkerDriver.startTurn (fail-closed on startup throw).
    let handle: WorkerRunHandle;
    try {
      handle = await driver.startTurn(turnRequest, driverHooks);
    } catch (error) {
      lease.release();
      if (turnBudgetConsumed && !this.store.isClosed()) {
        try {
          this.store.decrementSwarmTurnCount(latestSwarm.id);
        } catch {
          // Best-effort turn budget rollback when turn never started.
        }
      }
      if (this.shuttingDown || entry.stopKind === 'shutdown') {
        if (!this.store.isClosed()) {
          this.store.revertDeliveriesToPending(entry.claimedDeliveryIds);
        }
        return;
      }
      if (entry.stopKind === 'manual' || entry.stopKind === 'killed') {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      await this.handleFailedTurnOutcome(latestSwarm, member, {
        runId: entry.runId,
        status: 'failed',
        error: message,
      });
      return;
    }

    entry.handle = handle;
    if (resumedAfterRestart) {
      this.pendingRestartNoticeMemberIds.delete(member.id);
    }
    this.attachHandleDoneObserver(entry, handle);
    if (
      handle.sessionId &&
      !this.store.isClosed() &&
      handle.sessionId !== member.runtimeSessionId
    ) {
      const bound = this.store.updateMember(member.id, {
        runtimeSessionId: handle.sessionId,
      });
      if (bound) {
        member = bound;
        this.emitMemberUpdated(bound);
      }
    }

    // If stop/kill/shutdown raced right while `startTurn` was resolving, cancel immediately!
    if (this.shuttingDown || entry.stopKind) {
      const cancelRes = await handle
        .cancel(entry.stopKind ?? 'shutdown')
        .catch(() => ({ confirmed: false }));
      if (
        cancelRes.confirmed ||
        (entry.doneSettled && !entry.doneUnconfirmedExit)
      ) {
        entry.cancelConfirmed = true;
        if (this.unconfirmedRuns.get(member.id) === entry) {
          this.unconfirmedRuns.delete(member.id);
        }
        if (this.orphanedRuns.get(entry.runId) === entry) {
          this.orphanedRuns.delete(entry.runId);
        }
        lease.release();
        if (!entry.orphaned) {
          this.clearUnconfirmedBlockedBy(member.id);
        }
        this.stopReaperIfIdle();
      } else {
        // Strict release-after-confirmed-exit: keep in `unconfirmedRuns` and retain SlotLease
        // until done settles, PID dies, or reaper/retryable cancel reclaims it.
        this.trackUnconfirmedRun(entry);
      }
      return;
    }

    // 5. Await turn completion.
    let result: WorkerRunResult;
    try {
      result = await handle.done;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = {
        runId: entry.runId,
        status: 'failed',
        error: message,
        ...(member.runtimeSessionId
          ? { sessionId: member.runtimeSessionId }
          : {}),
      };
    }

    entry.doneSettled = true;
    const hasUnconfirmedProcessExit = isUnconfirmedExitResult(result);
    entry.doneUnconfirmedExit = hasUnconfirmedProcessExit;
    entry.phase = 'finishing';

    // Once `handle.done` has settled (unless the driver explicitly reported UNCONFIRMED_PROCESS_EXIT),
    // treat the process/turn as exited and release the SlotLease cleanly.
    if (!hasUnconfirmedProcessExit || entry.cancelConfirmed) {
      if (this.unconfirmedRuns.get(member.id) === entry) {
        this.unconfirmedRuns.delete(member.id);
      }
      if (this.orphanedRuns.get(entry.runId) === entry) {
        this.orphanedRuns.delete(entry.runId);
      }
      lease.release();
      if (!entry.orphaned) {
        this.clearUnconfirmedBlockedBy(member.id);
      }
      this.stopReaperIfIdle();
    } else {
      this.trackUnconfirmedRun(entry);
    }

    // Never touch a closed store or overwrite newer generations / shutdown / manual stop / terminal swarm state!
    if (this.shuttingDown || this.store.isClosed()) {
      return;
    }
    if (entry.stopKind === 'shutdown') {
      return;
    }

    const postMember = this.store.getMemberInternal(member.id);
    const postSwarm = this.store.getSwarm(latestSwarm.id);
    if (!postMember || postSwarm?.status !== 'active') return;

    if (
      entry.stopKind === 'manual' ||
      entry.stopKind === 'killed' ||
      postMember.generation !== entry.generation ||
      postMember.state === 'killed' ||
      (postMember.state === 'stopped' && postMember.stopReason === 'manual')
    ) {
      return;
    }

    const resolvedModelStr = result.effectiveModel
      ? `${result.effectiveModel.providerId}/${result.effectiveModel.modelId}`
      : postMember.resolvedModel;

    if (result.status === 'completed') {
      this.store.completeDeliveries(entry.claimedDeliveryIds);
      const maxSeq = claimed.reduce(
        (acc, item) => Math.max(acc, item.message.seq),
        0,
      );
      if (maxSeq > 0) {
        this.memberLastCompletedSeq.set(postMember.id, maxSeq);
      }

      const nextState =
        postSwarm.mode === 'direct-worker' ? 'stopped' : 'waiting';
      const nextStopReason =
        postSwarm.mode === 'direct-worker' ? 'completed' : null;
      const updated = this.store.updateMember(postMember.id, {
        state: nextState,
        stopReason: nextStopReason,
        activeRunId: null,
        queuePosition: null,
        blockedBy: null,
        ...(result.sessionId ? { runtimeSessionId: result.sessionId } : {}),
        ...(resolvedModelStr ? { resolvedModel: resolvedModelStr } : {}),
        ...(result.text !== undefined ? { lastOutput: result.text } : {}),
        lastError: null,
      });
      const finalMember = updated ?? postMember;
      if (updated) this.emitMemberUpdated(updated);

      if (postSwarm.mode === 'direct-worker') {
        try {
          await this.hooks.onDirectWorkerFinished?.({
            swarmId: postSwarm.id,
            member: finalMember,
            result,
          });
        } catch {
          // Isolate completion callback failures from scheduler state machine.
        }
      } else {
        const diffStat =
          finalMember.workspaceKind === 'share'
            ? await collectWorktreeDiffStatSafe(finalMember.worktreePath)
            : undefined;
        try {
          this.hooks.onTeamTurnCompleted?.({
            swarmId: postSwarm.id,
            member: finalMember,
            runId: entry.runId,
            result,
            postedDuringRun: entry.postedDuringRun,
            ...(diffStat ? { diffStat } : {}),
          });
        } catch {
          // Isolate completion callback failures from scheduler state machine.
        }
        // If live persisted `turn_count` has reached `maxTurns` and the swarm is still active
        // (i.e. coordinator did not call `finish` during this turn, and no concurrent turn
        // rollback lowered `turn_count` below `maxTurns`), transition swarm to `stopped(limit)` + reflow!
        if (!this.store.isClosed() && turnBudget) {
          const afterTurnSwarm = this.store.getSwarm(postSwarm.id);
          const liveTurnCount = afterTurnSwarm?.turnCount ?? 0;
          const liveMaxTurns =
            afterTurnSwarm?.limits?.maxTurns ?? turnBudget.maxTurns;
          if (
            afterTurnSwarm?.status === 'active' &&
            liveTurnCount >= liveMaxTurns
          ) {
            entry.suppressImmediateFollowup = true;
            try {
              this.hooks.onTurnLimitReached?.({
                swarmId: postSwarm.id,
                turnCount: liveTurnCount,
                maxTurns: liveMaxTurns,
              });
            } catch {
              // Isolate limit callback failures.
            }
          }
        }
      }
      return;
    }

    if (result.status === 'aborted') {
      // Aborted without explicit manual stop/kill -> leave deliveries pending if shutting down,
      // otherwise mark failed/stopped cleanly.
      const abortMessage = result.error ?? 'Worker turn was aborted.';
      const updated = this.store.updateMember(postMember.id, {
        state: 'stopped',
        stopReason: 'failure',
        activeRunId: null,
        queuePosition: null,
        blockedBy: null,
        lastError: abortMessage,
      });
      const finalMember = updated ?? postMember;
      if (updated) this.emitMemberUpdated(updated);
      this.store.cancelDeliveriesForMember(postMember.id);
      if (postSwarm.mode === 'direct-worker') {
        try {
          await this.hooks.onDirectWorkerFinished?.({
            swarmId: postSwarm.id,
            member: finalMember,
            result: {
              ...result,
              status: 'failed',
              error: abortMessage,
            },
          });
        } catch {
          // Isolate completion callback failures from scheduler state machine.
        }
      } else {
        try {
          this.hooks.onTeamMemberFailed?.({
            swarmId: postSwarm.id,
            member: finalMember,
            error: abortMessage,
          });
        } catch {
          // Isolate failure callback errors from scheduler state machine.
        }
      }
      return;
    }

    // status === 'failed'
    await this.handleFailedTurnOutcome(postSwarm, postMember, result);
  }

  private async failMemberRunBeforeStart(
    swarm: SwarmRecord,
    member: SwarmMemberInternalRecord,
    entry: ActiveMemberRun,
    errorMessage: string,
  ): Promise<void> {
    if (this.store.isClosed()) return;
    this.store.cancelDeliveriesForMember(member.id);
    const updated = this.store.updateMember(member.id, {
      state: 'stopped',
      stopReason: 'failure',
      activeRunId: null,
      queuePosition: null,
      blockedBy: null,
      lastError: errorMessage,
    });
    const finalMember = updated ?? member;
    if (updated) this.emitMemberUpdated(updated);
    if (swarm.mode === 'direct-worker') {
      try {
        await this.hooks.onDirectWorkerFinished?.({
          swarmId: swarm.id,
          member: finalMember,
          result: {
            runId: entry.runId,
            status: 'failed',
            error: errorMessage,
          },
        });
      } catch {
        // Isolate completion callback failures from scheduler state machine.
      }
    } else {
      try {
        this.hooks.onTeamMemberFailed?.({
          swarmId: swarm.id,
          member: finalMember,
          error: errorMessage,
        });
      } catch {
        // Isolate failure callback errors from scheduler state machine.
      }
    }
  }

  private async handleFailedTurnOutcome(
    swarm: SwarmRecord,
    member: SwarmMemberInternalRecord,
    result: WorkerRunResult,
  ): Promise<void> {
    if (this.store.isClosed()) return;
    const errorMessage = result.error?.trim() || 'Worker turn failed.';
    this.store.cancelDeliveriesForMember(member.id);
    const updated = this.store.updateMember(member.id, {
      state: 'stopped',
      stopReason: 'failure',
      activeRunId: null,
      queuePosition: null,
      blockedBy: null,
      ...(result.sessionId ? { runtimeSessionId: result.sessionId } : {}),
      lastError: errorMessage,
    });
    const finalMember = updated ?? member;
    if (updated) this.emitMemberUpdated(updated);
    if (swarm.mode === 'direct-worker') {
      try {
        await this.hooks.onDirectWorkerFinished?.({
          swarmId: swarm.id,
          member: finalMember,
          result: { ...result, status: 'failed', error: errorMessage },
        });
      } catch {
        // Isolate completion callback failures from scheduler state machine.
      }
    } else {
      try {
        this.hooks.onTeamMemberFailed?.({
          swarmId: swarm.id,
          member: finalMember,
          error: errorMessage,
        });
      } catch {
        // Isolate failure callback errors from scheduler state machine.
      }
    }
  }

  private buildTurnPrompt(
    swarm: SwarmRecord,
    member: SwarmMemberInternalRecord,
    workspacePath: string,
    claimed: readonly ClaimedDeliveryBatchItem[],
    resumedAfterRestart = false,
  ): string {
    const first = claimed[0];
    const briefItem = claimed.find((c) => c.message.kind === 'brief');
    const hasCompletedBefore =
      this.memberLastCompletedSeq.has(member.id) ||
      this.store.hasDeliveredDeliveryForMember(member.id);
    const isInitialBrief = briefItem !== undefined && !hasCompletedBefore;

    let body: string;
    if (swarm.mode === 'direct-worker') {
      body = formatDirectWorkerPrompt({
        title: swarm.title,
        goal: briefItem?.message.body ?? first?.message.body ?? member.brief,
        workerName: member.name,
        workspacePath,
        workspaceKind: member.workspaceKind,
        ...(member.branch ? { branch: member.branch } : {}),
        access: member.access,
      });
    } else if (isInitialBrief && briefItem) {
      const parentName = member.parentMemberId
        ? this.store.getMemberInternal(member.parentMemberId)?.name
        : undefined;
      const additionalMessages = claimed
        .filter((c) => c.delivery.id !== briefItem.delivery.id)
        .map((c) => c.message);
      body = formatTeamInitialBriefPrompt({
        swarmTitle: swarm.title,
        swarmGoal: swarm.goal,
        memberName: member.name,
        role: member.role,
        workspacePath,
        workspaceKind: member.workspaceKind,
        ...(member.branch ? { branch: member.branch } : {}),
        access: member.access,
        brief: member.brief,
        briefSeq: briefItem.message.seq,
        ...(parentName ? { parentName } : {}),
        ...(additionalMessages.length > 0 ? { additionalMessages } : {}),
      });
    } else {
      body = formatInboxBatchPrompt({
        swarmTitle: swarm.title,
        memberName: member.name,
        role: member.role,
        messages: claimed.map((c) => c.message),
      });
    }

    return resumedAfterRestart
      ? `${RESTART_RESUME_PROMPT_PREFIX}\n\n${body}`
      : body;
  }

  /**
   * Manually stops or kills a single member's active/queued run:
   * - Cancels queued waiter immediately (releases nothing since no slot was held).
   * - Fails-closed all pending decisions for that member.
   * - Invokes `handle.cancel(...)` on active runs and releases `SlotLease` ONLY after confirmed exit!
   */
  async cancelMemberRun(
    memberId: string,
    kind: 'manual' | 'killed',
  ): Promise<{ readonly confirmed: boolean }> {
    this.decisionInbox.cancelPendingForMember(
      memberId,
      kind === 'killed' ? 'member_killed' : 'member_stopped',
    );
    const active =
      this.activeRuns.get(memberId) ?? this.unconfirmedRuns.get(memberId);
    if (!active) {
      return { confirmed: true };
    }

    active.stopKind = kind;
    active.controller.abort();

    if (active.cancelQueuedWaiter) {
      active.cancelQueuedWaiter();
      await active.donePromise.catch(() => undefined);
      if (this.unconfirmedRuns.get(memberId) === active) {
        this.unconfirmedRuns.delete(memberId);
      }
      return { confirmed: true };
    }

    if (active.handle) {
      if (active.doneSettled && !active.doneUnconfirmedExit) {
        active.cancelConfirmed = true;
        if (this.unconfirmedRuns.get(memberId) === active) {
          this.unconfirmedRuns.delete(memberId);
        }
        active.lease?.release();
        this.clearUnconfirmedBlockedBy(memberId);
        this.stopReaperIfIdle();
        await active.donePromise.catch(() => undefined);
        return { confirmed: true };
      }
      const reason = kind === 'killed' ? 'member_killed' : 'manual_stop';
      const cancelRes = await active.handle
        .cancel(reason)
        .catch(() => ({ confirmed: false }));
      if (
        cancelRes.confirmed ||
        (active.doneSettled && !active.doneUnconfirmedExit)
      ) {
        active.cancelConfirmed = true;
        if (this.unconfirmedRuns.get(memberId) === active) {
          this.unconfirmedRuns.delete(memberId);
        }
        active.lease?.release();
        this.clearUnconfirmedBlockedBy(memberId);
        this.stopReaperIfIdle();
        await active.donePromise.catch(() => undefined);
        return { confirmed: true };
      }
      // Driver has NOT confirmed exit: track in `unconfirmedRuns` and NEVER release `active.lease`
      // until `handle.done` settles, PID dies, or reaper/retryable cancel reclaims it.
      this.trackUnconfirmedRun(active);
      return { confirmed: false };
    }

    // Still in brief window between lease acquire and handle return: wait for `donePromise`
    // and reflect whether cancellation actually confirmed once `startTurn()` settled.
    await active.donePromise.catch(() => undefined);
    const confirmed =
      !active.handle ||
      active.cancelConfirmed ||
      (active.doneSettled && !active.doneUnconfirmedExit);
    if (!confirmed) {
      this.trackUnconfirmedRun(active);
    } else {
      if (this.unconfirmedRuns.get(memberId) === active) {
        this.unconfirmedRuns.delete(memberId);
      }
      active.lease?.release();
      this.clearUnconfirmedBlockedBy(memberId);
      this.stopReaperIfIdle();
    }
    return { confirmed };
  }

  /**
   * Graceful Core shutdown (PR #55 E3 fix):
   * - Never marks active/queued work as `canceled`!
   * - Fails-closed pending Swarm decisions (`shutdown`).
   * - Cancels queued waiters and awaits all active AND previously unconfirmed driver
   *   `cancel('shutdown')` calls inside a single bounded timeout.
   * - Reverts ALL `dispatched` deliveries back to `pending` and pauses `working` members
   *   as `stopped(stopReason = 'restart')` BEFORE `SwarmStore.close()`.
   */
  async shutdown(timeoutMs?: number): Promise<{
    readonly revertedDeliveries: number;
    readonly pausedMembers: number;
  }> {
    this.shuttingDown = true;
    if (this.unconfirmedReaperTimer !== undefined) {
      clearInterval(this.unconfirmedReaperTimer);
      this.unconfirmedReaperTimer = undefined;
    }
    for (const timer of this.pendingRecoveryTimers) {
      clearTimeout(timer);
    }
    this.pendingRecoveryTimers.clear();
    const effectiveTimeout =
      timeoutMs && timeoutMs > 0 ? timeoutMs : this.shutdownAbortTimeoutMs;

    this.decisionInbox.cancelAllPending('shutdown');

    const seen = new Set<ActiveMemberRun>();
    const toAbort: ActiveMemberRun[] = [];
    for (const active of this.activeRuns.values()) {
      if (!seen.has(active)) {
        seen.add(active);
        toAbort.push(active);
      }
    }
    for (const unconfirmed of this.unconfirmedRuns.values()) {
      if (!seen.has(unconfirmed)) {
        seen.add(unconfirmed);
        toAbort.push(unconfirmed);
      }
    }
    for (const orphaned of this.orphanedRuns.values()) {
      if (!seen.has(orphaned)) {
        seen.add(orphaned);
        toAbort.push(orphaned);
      }
    }

    const abortCalls: Promise<unknown>[] = [];

    for (const active of toAbort) {
      active.stopKind = 'shutdown';
      active.controller.abort();
      if (active.cancelQueuedWaiter) {
        active.cancelQueuedWaiter();
        abortCalls.push(active.donePromise.catch(() => undefined));
      } else if (active.handle) {
        const handle = active.handle;
        const lease = active.lease;
        abortCalls.push(
          handle
            .cancel('shutdown')
            .then((res) => {
              if (
                res.confirmed ||
                (active.doneSettled && !active.doneUnconfirmedExit)
              ) {
                active.cancelConfirmed = true;
                if (this.unconfirmedRuns.get(active.memberId) === active) {
                  this.unconfirmedRuns.delete(active.memberId);
                }
                if (this.orphanedRuns.get(active.runId) === active) {
                  this.orphanedRuns.delete(active.runId);
                }
                lease?.release();
                if (!active.orphaned) {
                  this.clearUnconfirmedBlockedBy(active.memberId);
                }
              }
            })
            .catch(() => undefined),
        );
      } else {
        abortCalls.push(active.donePromise.catch(() => undefined));
      }
    }

    if (abortCalls.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(abortCalls),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, effectiveTimeout);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    // Closed-DB guard: persist shutdown resumption state strictly while DB is still open.
    if (this.store.isClosed()) {
      return { revertedDeliveries: 0, pausedMembers: 0 };
    }
    const unconfirmedRunIds: string[] = [];
    const unconfirmedMemberIds: string[] = [];
    for (const active of toAbort) {
      const confirmed =
        !active.handle ||
        active.cancelConfirmed ||
        (active.doneSettled && !active.doneUnconfirmedExit);
      if (!confirmed) {
        unconfirmedRunIds.push(active.runId);
        unconfirmedMemberIds.push(active.memberId);
      }
    }
    return this.store.revertDispatchedToPendingForShutdown({
      excludeRunIds: unconfirmedRunIds,
      excludeMemberIds: unconfirmedMemberIds,
    });
  }

  /** Waits for all currently active/queued member runs to settle (deterministic test helper). */
  async waitForIdle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.activeRuns.size > 0 && Date.now() < deadline) {
      const promises = [...this.activeRuns.values()].map((r) => r.donePromise);
      await Promise.race([
        Promise.allSettled(promises),
        new Promise<void>((resolve) => {
          const remaining = Math.max(10, deadline - Date.now());
          const t = setTimeout(resolve, remaining);
          t.unref?.();
        }),
      ]);
      // Allow microtask rescheduling of follow-up deliveries.
      await new Promise((r) => setTimeout(r, 15));
    }
  }
}
