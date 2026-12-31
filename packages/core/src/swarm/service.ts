import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type {
  PermissionReply,
  SwarmAddMemberInput,
  SwarmAddMemberResult,
  SwarmBackendKind,
  SwarmCoreEvent,
  SwarmDecisionRecord,
  SwarmDeleteResult,
  SwarmMemberRecord,
  SwarmMemberRole,
  SwarmMessage,
  SwarmMessagesQuery,
  SwarmMode,
  SwarmPostMessageInput,
  SwarmPriority,
  SwarmRecord,
  SwarmSnapshot,
  SwarmStartInput,
  SwarmSummary,
  SwarmSwitchModelInput,
  SwarmWorkspaceKind,
  WorkerAccessMode,
  WorkerRoleHint,
  WorkerTargetSpec,
} from '@tiny-bunny/shared-contract';
import {
  assertSafeIsolatedDataDir,
  canonicalizePathWithExistingAncestor,
  isSameOrSubpath,
} from '../data-dir.js';
import type { LocalRuntimeHostToolContributor } from '../runtime-host.js';
import { HttpError } from '../server/validation.js';
import {
  classifyBackendKind,
  computeRequiredConcurrencyBuckets,
} from '../workers/concurrency-scheduler.js';
import type { WorkerDriver } from '../workers/contracts.js';
import {
  type BuiltinPiCliServiceLike,
  BuiltinPiWorkerDriver,
} from '../workers/drivers/builtin-pi-driver.js';
import type { WorkerRouteSuccess } from '../workers/router.js';
import type { WorkerService } from '../workers/service.js';
import {
  assertBroadcastAllowed,
  assertNoIdentitySpoofFields,
  buildShardedMemberNames,
  extractMentions,
  formatSwarmCompletionReflowText,
  resolveMentionRecipientIds,
  type SwarmCompletionReflowPayload,
  type SwarmReflowWorktreeSummary,
  validateSwarmMemberName,
} from './board.js';
import { SwarmDecisionInbox } from './decision-inbox.js';
import {
  SwarmMonitor,
  type SwarmMonitorOptions,
  type SwarmMonitorTickReport,
} from './monitor.js';
import {
  collectWorktreeDiffStatSafe,
  type ExternalWorkerDriverResolver,
  SwarmScheduler,
  type SwarmSchedulerOptions,
} from './scheduler.js';
import {
  computeSwarmMemberCounts,
  type SwarmMemberInternalRecord,
  type SwarmRestartRecoveryReport,
  SwarmStore,
  toPublicSwarmMember,
} from './store.js';
import {
  createSwarmHostToolContributor,
  type SwarmToolCallerScope,
} from './tools.js';

export type SwarmCoreEventPayload =
  | { readonly type: 'swarm.created'; readonly swarm: SwarmRecord }
  | { readonly type: 'swarm.updated'; readonly swarm: SwarmRecord }
  | { readonly type: 'swarm.deleted'; readonly swarmId: string }
  | {
      readonly type: 'swarm.member.updated';
      readonly member: SwarmMemberRecord;
    }
  | { readonly type: 'swarm.message.posted'; readonly message: SwarmMessage }
  | {
      readonly type: 'swarm.decision.created';
      readonly decision: SwarmDecisionRecord;
    }
  | {
      readonly type: 'swarm.decision.resolved';
      readonly decision: SwarmDecisionRecord;
    }
  | {
      readonly type: 'swarm.monitor.alert';
      readonly swarmId: string;
      readonly reason: 'ping-pong' | 'stall' | 'scheduler-error';
      readonly detail: string;
    };

export interface SwarmProfileCatalogItem {
  readonly id: string;
  readonly name: string;
  readonly roleHint: WorkerRoleHint;
  readonly costTier: 'low' | 'medium' | 'high';
  readonly backendKind: SwarmBackendKind;
  readonly targetSummary: string;
  readonly access: WorkerAccessMode;
  readonly strengths?: readonly string[];
  readonly maxConcurrency: number;
  readonly active: number;
  readonly availableHeadroom: number;
}

export interface SwarmProfilesCatalogResponse {
  readonly routingMode: string;
  readonly globalActive: number;
  readonly globalMirroredActive: number;
  readonly globalLimit: number;
  readonly globalAvailable: number;
  readonly queuedCount: number;
  readonly waitingCount: number;
  readonly profiles: readonly SwarmProfileCatalogItem[];
}

export interface SwarmServiceDeps {
  readonly dataDir: string;
  readonly workerService: WorkerService;
  readonly getDefaultWorkspaceDir: () => string;
  readonly getLiveCliService?: () => BuiltinPiCliServiceLike | undefined;
  readonly onCompletionReflow?: (
    payload: SwarmCompletionReflowPayload,
  ) => void | Promise<void>;
  readonly onSwarmEvent?: (event: SwarmCoreEvent) => void;
  readonly builtinDriverOverride?: WorkerDriver;
  readonly externalDriver?: WorkerDriver;
  readonly externalDriverResolver?: ExternalWorkerDriverResolver;
  readonly defaultDecisionTimeoutMs?: number;
  readonly shutdownAbortTimeoutMs?: number;
  readonly schedulerOptions?: Pick<
    SwarmSchedulerOptions,
    'unconfirmedReapIntervalMs' | 'unconfirmedMaxAgeMs' | 'isPidAlive' | 'now'
  >;
  readonly monitorOptions?: Pick<
    SwarmMonitorOptions,
    | 'pingPongThreshold'
    | 'pingPongWindowMs'
    | 'pingPongCooldownMs'
    | 'stallQuietWindowMs'
    | 'tickIntervalMs'
    | 'nowMs'
  >;
  readonly autoStartMonitor?: boolean;
}

function formatTargetModelSummary(target: WorkerTargetSpec): string {
  if (target.kind === 'builtin') {
    const base = `${target.providerId}/${target.modelId}`;
    const extras: string[] = [];
    if (target.variant !== undefined) extras.push(`variant=${target.variant}`);
    if (target.effort) extras.push(`effort=${target.effort}`);
    return extras.length > 0 ? `${base} (${extras.join(', ')})` : base;
  }
  const modelPart = target.model
    ? target.model.providerId
      ? `${target.model.providerId}/${target.model.modelId}`
      : target.model.modelId
    : undefined;
  return modelPart ? `${target.backendId}:${modelPart}` : target.backendId;
}

function toSwarmBackendKind(target: WorkerTargetSpec): SwarmBackendKind {
  return classifyBackendKind(target) as SwarmBackendKind;
}

function roleHintForSwarmRole(role: SwarmMemberRole): WorkerRoleHint {
  switch (role) {
    case 'coordinator':
      return 'bunny';
    case 'verifier':
    case 'readonly':
      // Built-in read-only default profile (`builtin:planner`) satisfies `access: 'read'`.
      return 'planner';
    default:
      return 'worker';
  }
}

function readOptionalTrimmedString(
  raw: unknown,
  field: string,
  maxLen = 4_000,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Field "${field}" must be a string.`,
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Field "${field}" exceeds maximum length (${maxLen}).`,
    );
  }
  return trimmed;
}

function readOptionalStringArray(
  raw: unknown,
  field: string,
  maxItems = 64,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Field "${field}" must be an array of strings.`,
    );
  }
  if (raw.length > maxItems) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Field "${field}" exceeds maximum length (${maxItems}).`,
    );
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'string' || !item.trim()) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Field "${field}[${i}]" must be a non-empty string.`,
      );
    }
    out.push(item.trim());
  }
  return out;
}

function deriveEffectiveAccess(
  role: SwarmMemberRole,
  requestedAccess?: WorkerAccessMode,
  routedTargetAccess?: WorkerAccessMode,
): WorkerAccessMode {
  if (
    role === 'readonly' ||
    role === 'verifier' ||
    requestedAccess === 'read' ||
    routedTargetAccess === 'read'
  ) {
    return 'read';
  }
  return 'read-write';
}

function normalizePriority(raw: unknown): SwarmPriority {
  if (raw === 'low' || raw === 'normal' || raw === 'high' || raw === 'urgent') {
    return raw;
  }
  return 'normal';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const SENSITIVE_HOME_SUBDIRS = ['.minimax', '.ssh', '.gnupg', '.aws'] as const;

/**
 * Validates a Swarm root workspace path:
 * - Rejects null bytes and non-existent or non-directory host paths.
 * - Rejects protected host directories (`~/.minimax`, `~/.ssh`, `~/.gnupg`, `~/.aws`,
 *   and `assertSafeIsolatedDataDir` guards when explicitly supplied by caller/LLM).
 */
function validateSwarmWorkspacePath(
  rawPath: string,
  options: { readonly isExplicitCallerOverride: boolean },
): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new HttpError(
      400,
      'INVALID_WORKSPACE_PATH',
      'Workspace path must be a non-empty directory path without null bytes.',
    );
  }
  const canonical = canonicalizePathWithExistingAncestor(trimmed);

  // Reject filesystem roots (`/`, `C:\`, etc.) and the user's home directory itself
  // (or any ancestor of home) so sensitive dotfiles can never be exposed as workspace children.
  const parsedRoot = path.parse(canonical).root;
  const isFsRoot =
    process.platform === 'win32'
      ? canonical.toLowerCase() === parsedRoot.toLowerCase()
      : canonical === parsedRoot;
  if (isFsRoot) {
    throw new HttpError(
      400,
      'INVALID_WORKSPACE_PATH',
      `Refusing to use filesystem root "${canonical}" as a Swarm workspace.`,
    );
  }

  const home = canonicalizePathWithExistingAncestor(homedir());
  if (isSameOrSubpath(home, canonical)) {
    throw new HttpError(
      400,
      'INVALID_WORKSPACE_PATH',
      'Refusing to use the user home directory or its ancestor as a Swarm workspace.',
    );
  }
  for (const subdir of SENSITIVE_HOME_SUBDIRS) {
    if (isSameOrSubpath(canonical, path.join(home, subdir))) {
      throw new HttpError(
        400,
        'INVALID_WORKSPACE_PATH',
        `Refusing to use protected directory "~/${subdir}" as a Swarm workspace.`,
      );
    }
  }

  if (options.isExplicitCallerOverride) {
    try {
      assertSafeIsolatedDataDir(canonical);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new HttpError(400, 'INVALID_WORKSPACE_PATH', msg);
    }
  }

  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(canonical);
  } catch {
    throw new HttpError(
      400,
      'INVALID_WORKSPACE_PATH',
      `Workspace path does not exist or is inaccessible: "${rawPath}".`,
    );
  }
  if (!stat.isDirectory()) {
    throw new HttpError(
      400,
      'INVALID_WORKSPACE_PATH',
      `Workspace path must be an existing directory, not a file: "${rawPath}".`,
    );
  }
  return canonical;
}

/**
 * Lightweight Swarm v2 Engine (`M-S1b`):
 * - Dual-mode orchestration: `direct-worker` (single-hop heterogenous/external dispatch)
 *   and `team` (independent Coordinator + shared Board + peer `@mention` + Directed Monitor).
 * - Unified routing via `WorkerRouter`, 8-dim concurrency via `WorkerConcurrencyScheduler`,
 *   isolated Git worktrees via `WorkspaceManager`, and persistent `SwarmDecisionInbox`.
 * - U8 `hostToolContributor` (`swarm` for Bunny/Coordinators, scoped `swarm_board` for team leaves).
 * - Main Conversation Completion Reflow aligned with Issue #56 / PR #59.
 */
export class SwarmService {
  readonly store: SwarmStore;
  readonly decisionInbox: SwarmDecisionInbox;
  readonly scheduler: SwarmScheduler;
  readonly monitor: SwarmMonitor;
  readonly recoveryReport: SwarmRestartRecoveryReport;

  private readonly deps: SwarmServiceDeps;
  private readonly eventListeners = new Set<(event: SwarmCoreEvent) => void>();
  private readonly switchingMembers = new Set<string>();
  private readonly pendingFinalizations = new Set<Promise<void>>();
  private eventSeq = 0;
  private closed = false;

  constructor(deps: SwarmServiceDeps) {
    this.deps = deps;
    this.store = new SwarmStore(deps.dataDir);
    this.recoveryReport = this.store.recoverAfterRestart();

    this.decisionInbox = new SwarmDecisionInbox({
      store: this.store,
      ...(deps.defaultDecisionTimeoutMs !== undefined
        ? { defaultTimeoutMs: deps.defaultDecisionTimeoutMs }
        : {}),
      hooks: {
        onDecisionCreated: (decision) => {
          this.emitEvent({ type: 'swarm.decision.created', decision });
        },
        onDecisionResolved: (decision) => {
          this.emitEvent({ type: 'swarm.decision.resolved', decision });
        },
      },
    });

    this.scheduler = new SwarmScheduler({
      store: this.store,
      workerService: deps.workerService,
      decisionInbox: this.decisionInbox,
      ...(deps.builtinDriverOverride
        ? { builtinDriverOverride: deps.builtinDriverOverride }
        : {}),
      ...(deps.externalDriver ? { externalDriver: deps.externalDriver } : {}),
      ...(deps.externalDriverResolver
        ? { externalDriverResolver: deps.externalDriverResolver }
        : {}),
      ...(deps.shutdownAbortTimeoutMs !== undefined
        ? { shutdownAbortTimeoutMs: deps.shutdownAbortTimeoutMs }
        : {}),
      ...deps.schedulerOptions,
      hooks: {
        onMemberUpdated: (member) => {
          this.emitEvent({ type: 'swarm.member.updated', member });
        },
        onDirectWorkerFinished: ({ swarmId, member, result }) => {
          this.handleDirectWorkerFinished(swarmId, member, result);
        },
        onTeamTurnCompleted: (info) => {
          this.handleTeamTurnCompleted(info);
        },
        isMemberSwitching: (memberId) => this.switchingMembers.has(memberId),
        hasUnthrottledPendingDelivery: (swarmId, memberId) =>
          this.monitor.hasUnthrottledPendingDelivery(swarmId, memberId),
        onPostSystemNotice: (notice) => {
          this.postSystemMessage(notice.swarmId, {
            text: notice.body,
            ...(notice.metadata ? { metadata: notice.metadata } : {}),
          });
        },
        onSchedulerError: (info) => {
          this.emitEvent({
            type: 'swarm.monitor.alert',
            swarmId: info.swarmId,
            reason: 'scheduler-error',
            detail: `Scheduler error on member "${info.memberId}" (run ${info.runId}): ${info.error}`,
          });
        },
      },
    });

    this.monitor = new SwarmMonitor({
      store: this.store,
      ...deps.monitorOptions,
      hooks: {
        isMemberActiveOrQueued: (memberId) =>
          this.scheduler.isMemberActiveOrQueued(memberId),
        scheduleMember: (swarmId, memberId) =>
          this.scheduler.scheduleMember(swarmId, memberId),
        getPendingDecisionCount: (swarmId) =>
          this.decisionInbox.countPending(swarmId),
        postSystemNotice: (notice) => {
          this.postSystemMessage(notice.swarmId, {
            text: notice.body,
            mentions: notice.mentionNames,
            metadata: notice.metadata,
          });
        },
        emitMonitorAlert: (alert) => {
          this.emitEvent({
            type: 'swarm.monitor.alert',
            swarmId: alert.swarmId,
            reason: alert.reason,
            detail: alert.detail,
          });
        },
      },
    });

    if (deps.autoStartMonitor !== false) {
      this.monitor.start();
    }

    // Replay completion reflow for any terminal swarms whose process crashed or closed
    // between terminal transition and `claimCompletionReflow` (deferred to next microtask so
    // CoreState finishes constructor initialization before `onCompletionReflow` fires).
    const pendingReflowSwarms = this.store.listTerminalSwarmsPendingReflow();
    if (pendingReflowSwarms.length > 0) {
      const replayTask = Promise.resolve()
        .then(() => {
          if (this.closed || this.store.isClosed()) return;
          for (const terminalSwarm of pendingReflowSwarms) {
            if (this.closed || this.store.isClosed()) break;
            this.emitCompletionReflowForTerminalSwarm(terminalSwarm);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.pendingFinalizations.delete(replayTask);
        });
      this.pendingFinalizations.add(replayTask);
    }
  }

  subscribeEvents(listener: (event: SwarmCoreEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitEvent(payload: SwarmCoreEventPayload): SwarmCoreEvent {
    const event: SwarmCoreEvent = {
      ...payload,
      cursor: `sev-${++this.eventSeq}`,
      at: new Date().toISOString(),
    };
    try {
      this.deps.onSwarmEvent?.(event);
    } catch {
      // Isolate callback failures.
    }
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures.
      }
    }
    return event;
  }

  setBuiltinDriverOverride(driver: WorkerDriver | undefined): void {
    this.scheduler.setBuiltinDriverOverride(driver);
  }

  setExternalDriver(driver: WorkerDriver | undefined): void {
    this.scheduler.setExternalDriver(driver);
  }

  setExternalDriverResolver(
    resolver: ExternalWorkerDriverResolver | undefined,
  ): void {
    this.scheduler.setExternalDriverResolver(resolver);
  }

  createHostToolContributor(): LocalRuntimeHostToolContributor {
    return createSwarmHostToolContributor(this);
  }

  findMemberByRuntimeSessionId(
    runtimeSessionId: string,
  ): SwarmMemberInternalRecord | undefined {
    if (this.store.isClosed()) return undefined;
    return this.store.findMemberByRuntimeSessionId(runtimeSessionId);
  }

  isTombstonedMemberSession(runtimeSessionId: string): boolean {
    if (this.store.isClosed()) return false;
    return this.store.isMemberSessionTombstoned(runtimeSessionId);
  }

  // --- Profile & Concurrency Headroom Discovery (`swarm(action="profiles")`) ---

  listAvailableProfilesCatalog(): SwarmProfilesCatalogResponse {
    const workerService = this.deps.workerService;
    const settings = workerService.getProfilesResponse();
    const selectable = workerService.registry.listSelectableProfiles(
      settings.routingPolicy,
    );
    const occupancy = workerService.getOccupancySnapshot();
    const bucketMap = new Map(occupancy.buckets.map((b) => [b.bucketKey, b]));

    const globalUsed = occupancy.globalActive + occupancy.globalMirroredActive;
    const globalAvailable = Math.max(0, occupancy.globalLimit - globalUsed);

    const profiles: SwarmProfileCatalogItem[] = selectable.map((profile) => {
      const access: WorkerAccessMode = profile.target.access ?? 'read-write';
      const buckets = computeRequiredConcurrencyBuckets({
        profileId: profile.id,
        target: profile.target,
        access,
        isIsolatedGitWorktree: true,
      });

      let bottleneckAvailable = globalAvailable;
      let profileLimit = workerService.scheduler.getBucketLimit(
        `profile:${profile.id}`,
      );
      let profileActive = 0;

      for (const bucketKey of buckets) {
        const occ = bucketMap.get(bucketKey);
        const limit =
          occ?.limit ?? workerService.scheduler.getBucketLimit(bucketKey);
        const used = (occ?.active ?? 0) + (occ?.mirroredActive ?? 0);
        const cooledDown = Boolean(occ?.cooldownUntil);
        const avail = cooledDown ? 0 : Math.max(0, limit - used);
        if (avail < bottleneckAvailable) {
          bottleneckAvailable = avail;
        }
        if (bucketKey === `profile:${profile.id}`) {
          profileLimit = limit;
          profileActive = used;
        }
      }

      return {
        id: profile.id,
        name: profile.name,
        roleHint: profile.roleHint,
        costTier: profile.costTier,
        backendKind: toSwarmBackendKind(profile.target),
        targetSummary: formatTargetModelSummary(profile.target),
        access,
        ...(profile.strengths && profile.strengths.length > 0
          ? { strengths: [...profile.strengths] }
          : {}),
        maxConcurrency: profileLimit,
        active: profileActive,
        availableHeadroom: bottleneckAvailable,
      };
    });

    return {
      routingMode: settings.routingPolicy.mode,
      globalActive: occupancy.globalActive,
      globalMirroredActive: occupancy.globalMirroredActive,
      globalLimit: occupancy.globalLimit,
      globalAvailable,
      queuedCount: occupancy.queuedCount,
      waitingCount: occupancy.waitingCount,
      profiles,
    };
  }

  // --- Route Resolution via WorkerRouter ---

  private resolveValidatedRoute(input: {
    readonly profileId?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly variant?: string;
    readonly roleHint?: WorkerRoleHint;
    readonly access?: WorkerAccessMode;
  }): WorkerRouteSuccess {
    const routed = this.deps.workerService.resolveRoute({
      ...(input.profileId ? { workerProfileId: input.profileId } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort
        ? { reasoningEffort: input.reasoningEffort }
        : {}),
      ...(input.variant !== undefined ? { variant: input.variant } : {}),
      ...(input.roleHint ? { roleHint: input.roleHint } : {}),
      ...(input.access ? { access: input.access } : {}),
    });
    if (!routed.ok) {
      throw new HttpError(400, routed.code, routed.message, {
        availableProfiles: routed.availableProfiles,
        ...(routed.runnableModels
          ? { runnableModels: routed.runnableModels }
          : {}),
        ...(routed.rejectedFallbacks
          ? { rejectedFallbacks: routed.rejectedFallbacks }
          : {}),
      });
    }
    return routed;
  }

  // --- Core Swarm Lifecycle Operations ---

  listSwarms(): readonly SwarmSummary[] {
    const swarms = this.store.listSwarms();
    return swarms.map((swarm) => this.buildSwarmSummary(swarm));
  }

  getSwarmSnapshot(swarmId: string): SwarmSnapshot {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    const members = this.store
      .listMembersInternal(swarmId)
      .map(toPublicSwarmMember);
    const messages = this.store.listMessages(swarmId, { limit: 200 });
    const decisions = this.decisionInbox.listDecisions(swarmId);
    const memberCounts = computeSwarmMemberCounts(members);
    const pendingDecisions = this.decisionInbox.countPending(swarmId);
    const lastSeq = this.store.getLastMessageSeq(swarmId);
    return {
      swarm,
      members,
      messages,
      decisions,
      memberCounts,
      pendingDecisions,
      lastSeq,
    };
  }

  private buildSwarmSummary(swarm: SwarmRecord): SwarmSummary {
    const members = this.store
      .listMembersInternal(swarm.id)
      .map(toPublicSwarmMember);
    return {
      ...swarm,
      memberCounts: computeSwarmMemberCounts(members),
      pendingDecisions: this.decisionInbox.countPending(swarm.id),
      lastSeq: this.store.getLastMessageSeq(swarm.id),
      members,
    };
  }

  private assertOpen(): void {
    if (this.closed || this.store.isClosed()) {
      throw new HttpError(
        503,
        'SWARM_SERVICE_CLOSED',
        'SwarmService has been shut down.',
      );
    }
  }

  /**
   * Starts a new Swarm in either `direct-worker` (single-hop) or `team` (Coordinator + Board) mode.
   * Validates routing through `WorkerRouter` BEFORE provisioning any Git worktree or SQLite rows.
   */
  startSwarm(input: SwarmStartInput): SwarmSnapshot {
    this.assertOpen();
    const goal = readOptionalTrimmedString(input.goal, 'goal', 32_000);
    if (!goal) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Swarm goal must be a non-empty string.',
      );
    }
    const mode: SwarmMode = input.mode ?? 'team';
    if (mode !== 'direct-worker' && mode !== 'team') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Unsupported swarm mode "${String(mode)}". Expected "direct-worker" or "team".`,
      );
    }
    if (
      input.access !== undefined &&
      input.access !== 'read' &&
      input.access !== 'read-write'
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Field "access" must be "read" or "read-write".',
      );
    }
    if (
      input.workspace !== undefined &&
      input.workspace !== 'inherit' &&
      input.workspace !== 'share'
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Field "workspace" must be "inherit" or "share".',
      );
    }

    const explicitTitle = readOptionalTrimmedString(input.title, 'title', 120);
    const title =
      explicitTitle || (goal.length > 60 ? `${goal.slice(0, 57)}...` : goal);
    const explicitWorkspacePath = readOptionalTrimmedString(
      input.workspacePath,
      'workspacePath',
      2_048,
    );
    const rootWorkspacePath = validateSwarmWorkspacePath(
      explicitWorkspacePath || this.deps.getDefaultWorkspaceDir(),
      { isExplicitCallerOverride: Boolean(explicitWorkspacePath) },
    );
    const sourceConversationId =
      readOptionalTrimmedString(
        input.sourceConversationId,
        'sourceConversationId',
        128,
      ) || 'bunny';
    const profileId = readOptionalTrimmedString(
      input.profileId,
      'profileId',
      128,
    );
    const model = readOptionalTrimmedString(input.model, 'model', 256);
    const reasoningEffort = readOptionalTrimmedString(
      input.reasoningEffort,
      'reasoningEffort',
      64,
    );
    if (input.variant !== undefined && typeof input.variant !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Field "variant" must be a string.',
      );
    }
    const priority = normalizePriority(input.priority);

    const workspaceKind: SwarmWorkspaceKind =
      input.workspace === 'share' ? 'share' : 'inherit';

    if (mode === 'direct-worker') {
      const workerName = validateSwarmMemberName(
        readOptionalTrimmedString(input.workerName, 'workerName', 64) ||
          'worker',
      );
      const effectiveAccess = deriveEffectiveAccess('worker', input.access);
      const routed = this.resolveValidatedRoute({
        ...(profileId ? { profileId } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(input.variant !== undefined ? { variant: input.variant } : {}),
        roleHint: 'worker',
        access: effectiveAccess,
      });

      const swarmId = `sw-${randomUUID().slice(0, 12)}`;
      let createdWorktree:
        | {
            readonly path: string;
            readonly branch: string;
            readonly baseRevision: string;
          }
        | undefined;
      if (workspaceKind === 'share') {
        const wt = this.deps.workerService.workspaceManager.createWorktree({
          ownerId: swarmId,
          label: workerName,
          sourcePath: rootWorkspacePath,
        });
        createdWorktree = {
          path: wt.path,
          branch: wt.branch,
          baseRevision: wt.baseRevision,
        };
      }

      let swarm: SwarmRecord;
      let member: SwarmMemberInternalRecord;
      try {
        swarm = this.store.createSwarm({
          id: swarmId,
          mode: 'direct-worker',
          title,
          goal,
          sourceConversationId,
          rootWorkspacePath,
        });

        member = this.store.createMember({
          swarmId: swarm.id,
          name: workerName,
          role: 'worker',
          brief: goal,
          profileId: routed.resolvedProfileId,
          ...(routed.fallbackFrom
            ? { fallbackFromProfileId: routed.fallbackFrom }
            : {}),
          resolvedModel: formatTargetModelSummary(routed.target),
          backendKind: toSwarmBackendKind(routed.target),
          target: routed.target,
          access: deriveEffectiveAccess(
            'worker',
            input.access,
            routed.target.access,
          ),
          workspaceKind,
          ...(createdWorktree
            ? {
                worktreePath: createdWorktree.path,
                branch: createdWorktree.branch,
                baseRevision: createdWorktree.baseRevision,
              }
            : {}),
          workspaceLifecycle: 'active',
          state: 'pending',
          priority,
        });
      } catch (error) {
        if (createdWorktree) {
          try {
            this.deps.workerService.workspaceManager.cleanupWorktree({
              kind: 'share',
              path: createdWorktree.path,
              sourcePath: rootWorkspacePath,
              baseRevision: createdWorktree.baseRevision,
              branch: createdWorktree.branch,
              lifecycle: 'retained',
              hasActiveOwner: false,
              force: true,
            });
          } catch {
            // Best-effort rollback of freshly provisioned worktree on DB failure.
          }
        }
        throw error;
      }

      this.emitEvent({ type: 'swarm.created', swarm });
      this.emitEvent({
        type: 'swarm.member.updated',
        member: toPublicSwarmMember(member),
      });

      const { message } = this.store.appendMessageWithDeliveries({
        swarmId: swarm.id,
        author: 'user',
        authorType: 'user',
        kind: 'brief',
        mentions: [member.name],
        body: goal,
        recipientMemberIds: [member.id],
      });
      this.emitEvent({ type: 'swarm.message.posted', message });

      this.scheduler.scheduleMember(swarm.id, member.id);
      return this.getSwarmSnapshot(swarm.id);
    }

    // Team mode: independent hidden Coordinator + shared Board.
    const coordinatorAccess = deriveEffectiveAccess(
      'coordinator',
      input.access,
    );
    const coordRoute = this.resolveValidatedRoute({
      ...(profileId ? { profileId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(input.variant !== undefined ? { variant: input.variant } : {}),
      roleHint: 'bunny',
      access: coordinatorAccess,
    });

    const swarmId = `sw-${randomUUID().slice(0, 12)}`;
    const coordinatorId = `mem-${randomUUID().slice(0, 12)}`;

    const swarm = this.store.createSwarm({
      id: swarmId,
      mode: 'team',
      title,
      goal,
      coordinatorMemberId: coordinatorId,
      sourceConversationId,
      rootWorkspacePath,
    });

    const coordinator = this.store.createMember({
      id: coordinatorId,
      swarmId: swarm.id,
      name: 'coordinator',
      role: 'coordinator',
      brief: goal,
      profileId: coordRoute.resolvedProfileId,
      ...(coordRoute.fallbackFrom
        ? { fallbackFromProfileId: coordRoute.fallbackFrom }
        : {}),
      resolvedModel: formatTargetModelSummary(coordRoute.target),
      backendKind: toSwarmBackendKind(coordRoute.target),
      target: coordRoute.target,
      access: deriveEffectiveAccess(
        'coordinator',
        input.access,
        coordRoute.target.access,
      ),
      workspaceKind: 'inherit',
      workspaceLifecycle: 'active',
      state: 'pending',
      priority,
    });

    this.emitEvent({ type: 'swarm.created', swarm });
    this.emitEvent({
      type: 'swarm.member.updated',
      member: toPublicSwarmMember(coordinator),
    });

    const { message } = this.store.appendMessageWithDeliveries({
      swarmId: swarm.id,
      author: 'user',
      authorType: 'user',
      kind: 'brief',
      mentions: ['coordinator'],
      body: `@coordinator ${goal}`,
      recipientMemberIds: [coordinator.id],
    });
    this.emitEvent({ type: 'swarm.message.posted', message });

    this.scheduler.scheduleMember(swarm.id, coordinator.id);
    return this.getSwarmSnapshot(swarm.id);
  }

  /**
   * Adds one or sharded (`tasks` / `n`) teammates to an active `team` swarm.
   * Validates routing via `WorkerRouter` BEFORE creating any Git worktrees.
   */
  addMembers(
    swarmId: string,
    input: SwarmAddMemberInput,
    options?: { readonly callerMemberId?: string },
  ): SwarmAddMemberResult {
    this.assertOpen();
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    if (swarm.status !== 'active') {
      throw new HttpError(
        409,
        'SWARM_NOT_ACTIVE',
        `Cannot add members to swarm "${swarmId}" in status "${swarm.status}".`,
      );
    }
    if (swarm.mode !== 'team') {
      throw new HttpError(
        400,
        'SWARM_MODE_FORBIDS_ADD',
        'Adding teammates is only permitted in "team" mode swarms (not "direct-worker").',
      );
    }

    const rawName = readOptionalTrimmedString(input.name, 'name', 64);
    if (!rawName) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Member name must be a non-empty string.',
      );
    }
    const baseBrief = readOptionalTrimmedString(input.brief, 'brief', 32_000);
    if (!baseBrief) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Member brief must be a non-empty string.',
      );
    }
    const role: SwarmMemberRole = input.role ?? 'worker';
    if (role === 'coordinator') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Cannot add a second coordinator member to a team swarm.',
      );
    }
    if (role !== 'worker' && role !== 'verifier' && role !== 'readonly') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid member role "${String(role)}". Expected "worker", "verifier", or "readonly".`,
      );
    }
    if (
      input.access !== undefined &&
      input.access !== 'read' &&
      input.access !== 'read-write'
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Field "access" must be "read" or "read-write".',
      );
    }
    if (
      input.workspace !== undefined &&
      input.workspace !== 'inherit' &&
      input.workspace !== 'share'
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Field "workspace" must be "inherit" or "share".',
      );
    }
    if (input.tasks !== undefined && input.n !== undefined) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Fields "tasks" and "n" are mutually exclusive.',
      );
    }
    const validatedTasks = readOptionalStringArray(input.tasks, 'tasks', 32);
    if (
      input.n !== undefined &&
      (typeof input.n !== 'number' ||
        !Number.isInteger(input.n) ||
        input.n < 1 ||
        input.n > 32)
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Field "n" must be an integer between 1 and 32.',
      );
    }

    const profileId = readOptionalTrimmedString(
      input.profileId,
      'profileId',
      128,
    );
    const model = readOptionalTrimmedString(input.model, 'model', 256);
    const reasoningEffort = readOptionalTrimmedString(
      input.reasoningEffort,
      'reasoningEffort',
      64,
    );
    if (input.variant !== undefined && typeof input.variant !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Field "variant" must be a string.',
      );
    }

    const workspaceKind: SwarmWorkspaceKind =
      input.workspace === 'share' ? 'share' : 'inherit';
    const priority = normalizePriority(input.priority);
    const effectiveAccess = deriveEffectiveAccess(role, input.access);

    // Validate routing BEFORE allocating worktrees or persisting rows!
    const routed = this.resolveValidatedRoute({
      ...(profileId ? { profileId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(input.variant !== undefined ? { variant: input.variant } : {}),
      roleHint: roleHintForSwarmRole(role),
      access: effectiveAccess,
    });

    interface PlannedSpawn {
      readonly name: string;
      readonly groupId?: string;
      readonly brief: string;
    }

    const planned: PlannedSpawn[] = [];
    if (validatedTasks && validatedTasks.length > 0) {
      const baseName = validateSwarmMemberName(rawName);
      const shardNames = buildShardedMemberNames(
        baseName,
        validatedTasks.length,
      );
      for (let i = 0; i < shardNames.length; i += 1) {
        const shardName = shardNames[i];
        const sliceTarget = validatedTasks[i];
        if (!shardName || !sliceTarget) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            `tasks[${i}] must be a non-empty string.`,
          );
        }
        planned.push({
          name: shardName,
          groupId: baseName,
          brief: `${baseBrief}\n\nAssigned slice: ${sliceTarget}`,
        });
      }
    } else if (input.n !== undefined) {
      const baseName = validateSwarmMemberName(rawName);
      const shardNames = buildShardedMemberNames(baseName, input.n);
      for (const shardName of shardNames) {
        planned.push({
          name: shardName,
          groupId: baseName,
          brief: baseBrief,
        });
      }
    } else {
      const singleName = validateSwarmMemberName(rawName);
      planned.push({ name: singleName, brief: baseBrief });
    }

    // Check duplicate names up front before creating any worktrees.
    const existingNames = new Set(
      this.store.listMembersInternal(swarmId).map((m) => m.name.toLowerCase()),
    );
    for (const item of planned) {
      if (existingNames.has(item.name.toLowerCase())) {
        throw new HttpError(
          409,
          'DUPLICATE_MEMBER_NAME',
          `Member "${item.name}" already exists in swarm "${swarmId}".`,
        );
      }
    }

    const callerMember = options?.callerMemberId
      ? this.store.getMemberInternal(options.callerMemberId)
      : undefined;

    let parentMemberId: string | undefined;
    if (input.parentMemberId !== undefined) {
      const cleanParentId = readOptionalTrimmedString(
        input.parentMemberId,
        'parentMemberId',
        128,
      );
      if (!cleanParentId) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Field "parentMemberId" must be a non-empty string when provided.',
        );
      }
      const parentMember = this.store.getMemberInternal(cleanParentId);
      if (!parentMember || parentMember.swarmId !== swarmId) {
        throw new HttpError(
          400,
          'INVALID_PARENT_MEMBER',
          `parentMemberId "${cleanParentId}" does not belong to swarm "${swarmId}".`,
        );
      }
      parentMemberId = parentMember.id;
    } else {
      parentMemberId = callerMember?.id ?? swarm.coordinatorMemberId;
    }

    const author = callerMember?.name ?? 'user';
    const authorType: 'member' | 'user' = callerMember ? 'member' : 'user';

    // Phase 1: Provision isolated worktrees for the whole batch before persisting any DB rows.
    // On any error mid-batch, roll back all worktrees already created in this call.
    type ProvisionedWorktree = {
      readonly path: string;
      readonly branch: string;
      readonly baseRevision: string;
    };
    const provisionedWorktrees: Array<ProvisionedWorktree | undefined> = [];
    const rollbackWorktrees = (): void => {
      for (const wt of provisionedWorktrees) {
        if (!wt) continue;
        try {
          this.deps.workerService.workspaceManager.cleanupWorktree({
            kind: 'share',
            path: wt.path,
            sourcePath: swarm.rootWorkspacePath,
            baseRevision: wt.baseRevision,
            branch: wt.branch,
            lifecycle: 'retained',
            hasActiveOwner: false,
            force: true,
          });
        } catch {
          // Best-effort rollback of freshly provisioned worktrees on batch failure.
        }
      }
    };

    try {
      for (const item of planned) {
        if (workspaceKind === 'share') {
          const wt = this.deps.workerService.workspaceManager.createWorktree({
            ownerId: swarm.id,
            label: item.name,
            sourcePath: swarm.rootWorkspacePath,
          });
          provisionedWorktrees.push({
            path: wt.path,
            branch: wt.branch,
            baseRevision: wt.baseRevision,
          });
        } else {
          provisionedWorktrees.push(undefined);
        }
      }
    } catch (error) {
      rollbackWorktrees();
      throw error;
    }

    // Phase 2: Persist ALL members and their brief deliveries in ONE atomic SQLite transaction.
    // If any insert fails (e.g. concurrent UNIQUE(swarm_id, name)), the DB transaction rolls back
    // completely and we clean up every worktree provisioned in Phase 1.
    const effectiveMemberAccess = deriveEffectiveAccess(
      role,
      input.access,
      routed.target.access,
    );
    const resolvedModelSummary = formatTargetModelSummary(routed.target);
    const backendKind = toSwarmBackendKind(routed.target);

    let batchResults: readonly {
      readonly member: SwarmMemberInternalRecord;
      readonly briefMessage: SwarmMessage;
    }[];
    try {
      batchResults = this.store.createMembersWithBriefsAtomic({
        swarmId: swarm.id,
        author,
        ...(callerMember ? { authorMemberId: callerMember.id } : {}),
        authorType,
        entries: planned.map((item, idx) => {
          const wt = provisionedWorktrees[idx];
          return {
            name: item.name,
            role,
            brief: item.brief,
            ...(parentMemberId ? { parentMemberId } : {}),
            ...(item.groupId ? { groupId: item.groupId } : {}),
            profileId: routed.resolvedProfileId,
            ...(routed.fallbackFrom
              ? { fallbackFromProfileId: routed.fallbackFrom }
              : {}),
            resolvedModel: resolvedModelSummary,
            backendKind,
            target: routed.target,
            access: effectiveMemberAccess,
            workspaceKind,
            ...(wt
              ? {
                  worktreePath: wt.path,
                  branch: wt.branch,
                  baseRevision: wt.baseRevision,
                }
              : {}),
            workspaceLifecycle: 'active',
            state: 'pending',
            priority,
          };
        }),
      });
    } catch (error) {
      rollbackWorktrees();
      throw error;
    }

    // Phase 3: Only after atomic commit succeeds, emit events and schedule runs.
    const createdMembers: SwarmMemberRecord[] = [];
    for (const { member, briefMessage } of batchResults) {
      const pubMember = toPublicSwarmMember(member);
      createdMembers.push(pubMember);
      this.emitEvent({ type: 'swarm.member.updated', member: pubMember });
      this.emitEvent({ type: 'swarm.message.posted', message: briefMessage });
      this.scheduler.scheduleMember(swarm.id, member.id);
    }

    return {
      swarm: this.getSwarmSnapshot(swarm.id),
      members: createdMembers,
    };
  }

  // --- Board Read & Anti-Spoofing Post ---

  listMessages(
    swarmId: string,
    query?: SwarmMessagesQuery & { readonly seqs?: readonly number[] },
  ): readonly SwarmMessage[] {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    return this.store.listMessages(swarmId, query);
  }

  postUserMessage(swarmId: string, input: SwarmPostMessageInput): SwarmMessage {
    this.assertOpen();
    const text = readOptionalTrimmedString(input.text, 'text', 64_000);
    if (!text) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Message text must be a non-empty string.',
      );
    }
    const mentions = readOptionalStringArray(input.mentions, 'mentions', 64);
    const kind = input.kind ?? 'post';
    if (kind !== 'post' && kind !== 'decision' && kind !== 'system') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid message kind "${String(kind)}". Expected "post", "decision", or "system".`,
      );
    }
    return this.postAuthenticatedMessage({
      swarmId,
      author: 'user',
      authorType: 'user',
      text,
      mentions,
      kind,
    });
  }

  postSystemMessage(
    swarmId: string,
    input: {
      readonly text: string;
      readonly mentions?: readonly string[];
      readonly metadata?: Readonly<Record<string, unknown>>;
    },
  ): SwarmMessage {
    return this.postAuthenticatedMessage({
      swarmId,
      author: 'system',
      authorType: 'system',
      text: input.text,
      mentions: input.mentions,
      kind: 'system',
      metadata: input.metadata,
    });
  }

  postMemberMessage(
    swarmId: string,
    authorMemberId: string,
    input: {
      readonly text: string;
      readonly mentions?: readonly string[];
      readonly kind?: 'post' | 'decision' | 'finish';
      readonly metadata?: Readonly<Record<string, unknown>>;
    },
  ): SwarmMessage {
    const authorMember = this.store.getMemberInternal(authorMemberId);
    if (!authorMember || authorMember.swarmId !== swarmId) {
      throw new HttpError(
        404,
        'MEMBER_NOT_FOUND',
        `Author member "${authorMemberId}" does not exist in swarm "${swarmId}".`,
      );
    }
    if (authorMember.state === 'killed') {
      throw new HttpError(
        403,
        'MEMBER_KILLED',
        `Killed member "${authorMember.name}" cannot post messages.`,
      );
    }

    this.scheduler.markMemberPostedDuringActiveRun(authorMember.id);

    const posted = this.postAuthenticatedMessage({
      swarmId,
      author: authorMember.name,
      authorMemberId: authorMember.id,
      authorType: 'member',
      authorRole: authorMember.role,
      text: input.text,
      mentions: input.mentions,
      kind: input.kind ?? 'post',
      metadata: input.metadata,
    });

    // If the Coordinator explicitly posts `[done]` (without directing another peer to continue),
    // treat the team swarm as reaching terminal completion and reflow to main conversation.
    if (
      authorMember.role === 'coordinator' &&
      (input.kind === 'finish' || /\[done\]/iu.test(posted.body))
    ) {
      const otherTargets = posted.mentions.filter(
        (m) => m !== 'coordinator' && m !== 'user',
      );
      if (otherTargets.length === 0) {
        this.scheduleFinalizeSwarm(swarmId, 'completed', posted.body, {
          excludeCancelMemberId: authorMember.id,
        });
      }
    }

    return posted;
  }

  private postAuthenticatedMessage(input: {
    readonly swarmId: string;
    readonly author: string;
    readonly authorMemberId?: string;
    readonly authorType: 'user' | 'system' | 'member';
    readonly authorRole?: SwarmMemberRole;
    readonly text: string;
    readonly mentions?: readonly string[];
    readonly kind: SwarmMessage['kind'];
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): SwarmMessage {
    const swarm = this.store.getSwarm(input.swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${input.swarmId}" was not found.`,
      );
    }
    const body = input.text?.trim();
    if (!body) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Message text must be a non-empty string.',
      );
    }

    const mentions = extractMentions(body, input.mentions);
    const permissionRole =
      input.authorType === 'member'
        ? (input.authorRole ?? 'worker')
        : input.authorType;
    assertBroadcastAllowed(mentions, permissionRole);

    const members = this.store.listMembersInternal(swarm.id);
    const rawRecipientIds =
      swarm.status === 'active'
        ? resolveMentionRecipientIds({
            mentions,
            members,
            ...(input.authorMemberId
              ? { authorMemberId: input.authorMemberId }
              : {}),
          })
        : [];

    // Persist the message first with all intended recipients; if directed ping-pong throttles
    // specific peer recipient(s), withhold auto-wake scheduling for those throttled recipients.
    const { message } = this.store.appendMessageWithDeliveries({
      swarmId: swarm.id,
      author: input.author,
      ...(input.authorMemberId ? { authorMemberId: input.authorMemberId } : {}),
      authorType: input.authorType,
      kind: input.kind,
      mentions,
      body,
      ...(input.metadata ? { metadata: input.metadata } : {}),
      recipientMemberIds: rawRecipientIds,
    });
    this.emitEvent({ type: 'swarm.message.posted', message });

    if (swarm.status !== 'active' || rawRecipientIds.length === 0) {
      return message;
    }

    let wakeRecipientIds = [...rawRecipientIds];
    if (input.authorType === 'member' && input.authorMemberId) {
      const check = this.monitor.checkDirectedPingPong({
        swarmId: swarm.id,
        authorMemberId: input.authorMemberId,
        recipientMemberIds: rawRecipientIds,
        message,
      });
      if (check.throttled && check.blockedRecipientIds.length > 0) {
        const blockedSet = new Set(check.blockedRecipientIds);
        wakeRecipientIds = wakeRecipientIds.filter((id) => !blockedSet.has(id));
      }
    }

    // Revive explicitly mentioned stopped members and schedule wakeups.
    const memberById = new Map(members.map((m) => [m.id, m]));
    for (const recipientId of wakeRecipientIds) {
      const targetMember = memberById.get(recipientId);
      if (!targetMember || targetMember.state === 'killed') continue;
      if (targetMember.state === 'stopped') {
        const revived = this.store.updateMember(targetMember.id, {
          state: 'waiting',
          stopReason: null,
        });
        if (revived) {
          this.emitEvent({
            type: 'swarm.member.updated',
            member: toPublicSwarmMember(revived),
          });
        }
      }
      this.scheduler.scheduleMember(swarm.id, recipientId);
    }

    return message;
  }

  // --- Model Hot-Switch with Readback Verification & Atomic Rollback ---

  async switchMemberModel(
    swarmId: string,
    memberIdOrName: string,
    input: SwarmSwitchModelInput,
  ): Promise<SwarmMemberRecord> {
    this.assertOpen();
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    if (swarm.status !== 'active') {
      throw new HttpError(
        409,
        'SWARM_NOT_ACTIVE',
        `Cannot switch member model in non-active swarm "${swarmId}" (status="${swarm.status}").`,
      );
    }
    const profileId = readOptionalTrimmedString(
      input.profileId,
      'profileId',
      128,
    );
    const model = readOptionalTrimmedString(input.model, 'model', 256);
    const reasoningEffort = readOptionalTrimmedString(
      input.reasoningEffort,
      'reasoningEffort',
      64,
    );
    if (input.variant !== undefined && typeof input.variant !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Field "variant" must be a string.',
      );
    }
    const variant = input.variant?.trim();

    const member = this.resolveMemberOrThrow(swarmId, memberIdOrName);
    if (member.state === 'killed') {
      throw new HttpError(
        409,
        'MEMBER_KILLED',
        `Cannot switch model of killed member "${member.name}".`,
      );
    }
    if (
      member.state === 'working' ||
      this.scheduler.isMemberActiveOrQueued(member.id) ||
      this.switchingMembers.has(member.id)
    ) {
      throw new HttpError(
        409,
        'MEMBER_BUSY',
        `Member "${member.name}" is currently working, queued, or switching models. Wait or stop it before switching models.`,
      );
    }

    const routed = this.resolveValidatedRoute({
      ...(profileId ? { profileId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(variant !== undefined ? { variant } : {}),
      roleHint: roleHintForSwarmRole(member.role),
      access: member.access,
    });

    const initialGeneration = member.generation;
    this.switchingMembers.add(member.id);
    try {
      // If switching a live builtin session to a builtin target, verify readback + atomic rollback!
      let verifiedModelStr = formatTargetModelSummary(routed.target);
      if (member.runtimeSessionId && routed.target.kind === 'builtin') {
        const cliService = this.deps.getLiveCliService?.();
        if (cliService) {
          const builtinDriver =
            this.deps.workerService.builtinDriver instanceof
            BuiltinPiWorkerDriver
              ? this.deps.workerService.builtinDriver
              : undefined;
          if (builtinDriver) {
            const verified = await builtinDriver.selectAndVerifySessionModel(
              cliService,
              member.runtimeSessionId,
              routed.target,
            );
            verifiedModelStr = `${verified.effectiveModel.providerId}/${verified.effectiveModel.modelId}`;
          }
        }
      }

      this.assertOpen();
      const postAwaitMember = this.store.getMemberInternal(member.id);
      if (!postAwaitMember || postAwaitMember.state === 'killed') {
        throw new HttpError(
          409,
          'MEMBER_KILLED',
          `Member "${member.name}" was killed while switching models.`,
        );
      }
      if (postAwaitMember.generation !== initialGeneration) {
        throw new HttpError(
          409,
          'MEMBER_STATE_CHANGED',
          `Member "${member.name}" changed state while switching models; retry with current state.`,
        );
      }

      // Reset `runtimeSessionId` whenever switching across target kinds OR different external backends
      // (e.g. `acp:claude` -> `acp:codex` share backendKind `'external-acp'` but MUST NOT reuse sessions!).
      const nextBackendKind = toSwarmBackendKind(routed.target);
      const resetSession =
        member.target.kind !== routed.target.kind ||
        (member.target.kind === 'external' &&
          routed.target.kind === 'external' &&
          member.target.backendId !== routed.target.backendId);

      const updated = this.store.updateMember(member.id, {
        profileId: routed.resolvedProfileId,
        fallbackFromProfileId: routed.fallbackFrom ?? null,
        resolvedModel: verifiedModelStr,
        backendKind: nextBackendKind,
        target: routed.target,
        access: deriveEffectiveAccess(
          member.role,
          member.access,
          routed.target.access,
        ),
        bumpGeneration: true,
        ...(resetSession ? { runtimeSessionId: null } : {}),
      });
      if (!updated) {
        throw new HttpError(
          404,
          'MEMBER_NOT_FOUND',
          `Member "${member.id}" disappeared during model switch.`,
        );
      }
      const pub = toPublicSwarmMember(updated);
      this.emitEvent({ type: 'swarm.member.updated', member: pub });
      return pub;
    } finally {
      this.switchingMembers.delete(member.id);
    }
  }

  // --- Stop / Kill / Finish / Delete / Title ---

  renameSwarm(swarmId: string, title: string): SwarmRecord {
    const clean = title.trim();
    if (!clean || clean.length > 120) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Swarm title must be a non-empty string up to 120 characters.',
      );
    }
    const updated = this.store.updateSwarm(swarmId, { title: clean });
    if (!updated) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    this.emitEvent({ type: 'swarm.updated', swarm: updated });
    return updated;
  }

  async stopMember(
    swarmId: string,
    memberIdOrName: string,
  ): Promise<SwarmMemberRecord> {
    this.assertOpen();
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    if (swarm.status !== 'active') {
      throw new HttpError(
        409,
        'SWARM_NOT_ACTIVE',
        `Cannot stop member in non-active swarm "${swarmId}" (status="${swarm.status}").`,
      );
    }
    const member = this.resolveMemberOrThrow(swarmId, memberIdOrName);
    if (member.state === 'killed') {
      throw new HttpError(
        409,
        'MEMBER_KILLED',
        `Member "${member.name}" is permanently killed.`,
      );
    }

    // Bump generation & mark manual stop + cancel deliveries BEFORE cancelling runtime
    // so any racing completion is ignored cleanly.
    this.store.cancelDeliveriesForMember(member.id);
    const updated = this.store.updateMember(member.id, {
      state: 'stopped',
      stopReason: 'manual',
      bumpGeneration: true,
      activeRunId: null,
      queuePosition: null,
      blockedBy: null,
    });

    await this.scheduler.cancelMemberRun(member.id, 'manual');

    const latest = this.store.getMemberInternal(member.id) ?? updated ?? member;
    const pub = toPublicSwarmMember(latest);
    this.emitEvent({ type: 'swarm.member.updated', member: pub });
    return pub;
  }

  /**
   * Permanently kills a member, cancels its deliveries & pending decisions (fail-closed),
   * waits for confirmed exit before slot release, and DECOUPLES `kill` from worktree deletion
   * (transitions `'share'` worktrees to `lifecycle = 'retained'` so dirty/unmerged work is preserved).
   */
  async killMember(
    swarmId: string,
    memberIdOrName: string,
  ): Promise<SwarmSnapshot> {
    this.assertOpen();
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    if (swarm.status !== 'active') {
      throw new HttpError(
        409,
        'SWARM_NOT_ACTIVE',
        `Cannot kill member in non-active swarm "${swarmId}" (status="${swarm.status}").`,
      );
    }
    const member = this.resolveMemberOrThrow(swarmId, memberIdOrName);
    if (member.role === 'coordinator') {
      throw new HttpError(
        400,
        'CANNOT_KILL_COORDINATOR',
        'Cannot kill the Swarm Coordinator directly; call stop or delete on the Swarm instead.',
      );
    }

    const nextLifecycle =
      member.workspaceKind === 'share'
        ? this.deps.workerService.workspaceManager.markOwnerTerminated({
            lifecycle: member.workspaceLifecycle,
          }).lifecycle
        : member.workspaceLifecycle;

    this.store.cancelDeliveriesForMember(member.id);
    const updated = this.store.updateMember(member.id, {
      state: 'killed',
      stopReason: 'manual',
      bumpGeneration: true,
      activeRunId: null,
      queuePosition: null,
      blockedBy: null,
      workspaceLifecycle: nextLifecycle,
    });

    await this.scheduler.cancelMemberRun(member.id, 'killed');

    if (updated) {
      this.emitEvent({
        type: 'swarm.member.updated',
        member: toPublicSwarmMember(updated),
      });
    }
    return this.getSwarmSnapshot(swarmId);
  }

  async stopSwarm(swarmId: string): Promise<SwarmSnapshot> {
    this.assertOpen();
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    // Terminal swarms are immutable: return current snapshot idempotently without overwriting
    // completed/failed status or member stopReason.
    if (swarm.status !== 'active') {
      return this.getSwarmSnapshot(swarmId);
    }

    const updatedSwarm = this.store.transitionSwarmFromActive(
      swarmId,
      'stopped',
    );
    if (!updatedSwarm) {
      // Lost concurrent race to finish/stop; return current terminal snapshot idempotently.
      return this.getSwarmSnapshot(swarmId);
    }
    this.emitEvent({ type: 'swarm.updated', swarm: updatedSwarm });

    this.store.cancelDeliveriesForSwarm(swarmId);
    this.decisionInbox.cancelPendingForSwarm(swarmId, 'swarm_stopped');

    const members = this.store.listMembersInternal(swarmId);
    for (const member of members) {
      if (member.state === 'killed') continue;
      const nextLifecycle =
        member.workspaceKind === 'share'
          ? this.deps.workerService.workspaceManager.markOwnerTerminated({
              lifecycle: member.workspaceLifecycle,
            }).lifecycle
          : member.workspaceLifecycle;
      const stopped = this.store.updateMember(member.id, {
        state: 'stopped',
        stopReason: 'manual',
        bumpGeneration: true,
        activeRunId: null,
        queuePosition: null,
        blockedBy: null,
        workspaceLifecycle: nextLifecycle,
      });
      if (stopped) {
        this.emitEvent({
          type: 'swarm.member.updated',
          member: toPublicSwarmMember(stopped),
        });
      }
    }

    await Promise.allSettled(
      members.map((m) => this.scheduler.cancelMemberRun(m.id, 'manual')),
    );

    return this.getSwarmSnapshot(swarmId);
  }

  async finishSwarm(
    swarmId: string,
    summary?: string,
    options?: { readonly authorMemberId?: string },
  ): Promise<SwarmSnapshot> {
    this.assertOpen();
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    if (swarm.status !== 'active') {
      throw new HttpError(
        409,
        'SWARM_NOT_ACTIVE',
        `Cannot finish swarm "${swarmId}" in status "${swarm.status}".`,
      );
    }
    const cleanSummary =
      summary?.trim() || swarm.summary || `Completed: ${swarm.goal}`;

    const authorMember = options?.authorMemberId
      ? this.store.getMemberInternal(options.authorMemberId)
      : undefined;

    const won = await this.finalizeSwarmAndReflowAsync(
      swarmId,
      'completed',
      cleanSummary,
      {
        ...(authorMember ? { excludeCancelMemberId: authorMember.id } : {}),
        finishMessage: {
          author: authorMember?.name ?? 'user',
          ...(authorMember ? { authorMemberId: authorMember.id } : {}),
          authorType: authorMember ? 'member' : 'user',
          body: `[done] ${cleanSummary}`,
        },
      },
    );
    if (!won) {
      const latest = this.store.getSwarm(swarmId);
      throw new HttpError(
        409,
        'SWARM_NOT_ACTIVE',
        `Cannot finish swarm "${swarmId}" in status "${latest?.status ?? 'missing'}".`,
      );
    }
    return this.getSwarmSnapshot(swarmId);
  }

  /**
   * Deletes a swarm after stopping active members.
   * Clean `'share'` worktrees are removed via `WorkspaceManager`; dirty, unmerged, or
   * still-active (unconfirmed cancel) worktrees are RETAINED safely on disk.
   */
  async deleteSwarm(
    swarmId: string,
    options?: { readonly force?: boolean },
  ): Promise<SwarmDeleteResult> {
    this.assertOpen();
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }

    const membersBefore = this.store.listMembersInternal(swarmId);
    const unconfirmedMemberIds = new Set<string>();

    if (swarm.status === 'active') {
      await this.stopSwarm(swarmId);
    } else {
      this.decisionInbox.cancelPendingForSwarm(swarmId, 'swarm_deleted');
    }

    // Retry cancellation for any active or previously unconfirmed members and track
    // any member whose driver still has not confirmed exit.
    const cancelChecks = await Promise.all(
      membersBefore.map(async (m) => ({
        memberId: m.id,
        res: await this.scheduler
          .cancelMemberRun(m.id, 'killed')
          .catch(() => ({ confirmed: false })),
      })),
    );
    for (const item of cancelChecks) {
      if (!item.res.confirmed) {
        unconfirmedMemberIds.add(item.memberId);
      }
    }

    const retainedWorktrees: string[] = [];
    const members = this.store.listMembersInternal(swarmId);
    for (const member of members) {
      if (member.workspaceKind !== 'share' || !member.worktreePath) continue;
      if (member.workspaceLifecycle === 'cleaned') continue;
      if (
        unconfirmedMemberIds.has(member.id) ||
        this.scheduler.isMemberActiveOrQueued(member.id)
      ) {
        // Strict P0 safety: never run `cleanupWorktree` on a worktree still held by an unconfirmed worker!
        retainedWorktrees.push(member.worktreePath);
        continue;
      }
      try {
        const safety = this.deps.workerService.workspaceManager.inspectSafety({
          kind: 'share',
          path: member.worktreePath,
          ...(member.baseRevision ? { baseRevision: member.baseRevision } : {}),
          lifecycle: 'retained',
          hasActiveOwner: false,
        });
        const hasUnsafeWork =
          safety.inspectionFailed || safety.dirty || safety.unmergedCommits > 0;
        if (hasUnsafeWork && !options?.force) {
          retainedWorktrees.push(member.worktreePath);
          continue;
        }
        this.deps.workerService.workspaceManager.cleanupWorktree({
          kind: 'share',
          path: member.worktreePath,
          sourcePath: swarm.rootWorkspacePath,
          ...(member.baseRevision ? { baseRevision: member.baseRevision } : {}),
          ...(member.branch ? { branch: member.branch } : {}),
          lifecycle: 'retained',
          hasActiveOwner: false,
          ...(options?.force ? { force: true } : {}),
        });
      } catch {
        // Fail-safe retention: never silently discard a worktree if safety check or removal fails.
        retainedWorktrees.push(member.worktreePath);
      }
    }

    // Record tombstones for every bound member session before deleting the swarm row
    // so a still-running zombie member session can NEVER escalate to top-level Bunny permissions.
    for (const member of members) {
      if (member.runtimeSessionId) {
        this.store.recordMemberSessionTombstone(
          member.runtimeSessionId,
          swarmId,
          member.id,
        );
      }
    }

    this.store.deleteSwarm(swarmId);
    this.scheduler.cleanupSwarmRuns(
      swarmId,
      members.map((m) => m.id),
    );
    this.emitEvent({ type: 'swarm.deleted', swarmId });
    return {
      deleted: true,
      swarmId,
      retainedWorktrees,
    };
  }

  // --- Decision Inbox Accessors ---

  listDecisions(
    swarmId: string,
    options?: { readonly pendingOnly?: boolean },
  ): readonly SwarmDecisionRecord[] {
    if (!this.store.getSwarm(swarmId)) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    return this.decisionInbox.listDecisions(swarmId, options);
  }

  resolveDecision(
    swarmId: string,
    decisionId: string,
    reply: PermissionReply,
  ): SwarmDecisionRecord {
    if (!this.store.getSwarm(swarmId)) {
      throw new HttpError(
        404,
        'SWARM_NOT_FOUND',
        `Swarm "${swarmId}" was not found.`,
      );
    }
    return this.decisionInbox.resolveDecision(swarmId, decisionId, reply);
  }

  // --- Completion Reflow & Scheduler Callbacks ---

  private handleDirectWorkerFinished(
    swarmId: string,
    member: SwarmMemberInternalRecord,
    result: {
      readonly status: 'completed' | 'failed' | 'aborted';
      readonly text?: string;
      readonly error?: string;
    },
  ): void {
    if (this.store.isClosed()) return;
    const swarm = this.store.getSwarm(swarmId);
    if (swarm?.status !== 'active') return;

    const ok = result.status === 'completed';
    const summaryText = ok
      ? result.text?.trim() || `Worker "${member.name}" completed successfully.`
      : `Worker "${member.name}" failed: ${result.error?.trim() || 'unknown error'}`;

    const diffStat =
      member.workspaceKind === 'share'
        ? collectWorktreeDiffStatSafe(member.worktreePath)
        : undefined;
    const boardBody = diffStat
      ? `${summaryText}\n\n[worktree diff: ${diffStat}]`
      : summaryText;

    const { message } = this.store.appendMessageWithDeliveries({
      swarmId,
      author: member.name,
      authorMemberId: member.id,
      authorType: 'member',
      kind: ok ? 'finish' : 'post',
      mentions: [],
      body: boardBody,
      recipientMemberIds: [],
    });
    this.emitEvent({ type: 'swarm.message.posted', message });

    this.scheduleFinalizeSwarm(
      swarmId,
      ok ? 'completed' : 'failed',
      summaryText,
      { excludeCancelMemberId: member.id },
    );
  }

  private handleTeamTurnCompleted(info: {
    readonly swarmId: string;
    readonly member: SwarmMemberInternalRecord;
    readonly runId: string;
    readonly result: {
      readonly status: 'completed' | 'failed' | 'aborted';
      readonly text?: string;
    };
    readonly postedDuringRun: boolean;
    readonly diffStat?: string;
  }): void {
    if (this.store.isClosed()) return;
    const swarm = this.store.getSwarm(info.swarmId);
    if (swarm?.status !== 'active') return;

    const rawText = info.result.text?.trim();
    if (info.postedDuringRun || !rawText) {
      return;
    }

    // Auto-post leaf / external worker output to the shared board with authenticated author!
    const existingMentions = extractMentions(rawText);
    let body = rawText;
    if (info.diffStat) {
      body = `${body}\n\n[worktree diff: ${info.diffStat}]`;
    }

    if (info.member.role !== 'coordinator' && existingMentions.length === 0) {
      const parentName = info.member.parentMemberId
        ? this.store.getMemberInternal(info.member.parentMemberId)?.name
        : undefined;
      const targetName = parentName || 'coordinator';
      body = `@${targetName} ${body}`;
    }

    try {
      this.postMemberMessage(info.swarmId, info.member.id, {
        text: body,
        kind:
          info.member.role === 'coordinator' && /\[done\]/iu.test(body)
            ? 'finish'
            : 'post',
      });
    } catch {
      // Never crash scheduler completion handler if post validation rejects (e.g. swarm closed concurrently).
    }
  }

  private scheduleFinalizeSwarm(
    swarmId: string,
    finalStatus: 'completed' | 'failed',
    summary: string,
    options?: { readonly excludeCancelMemberId?: string },
  ): void {
    const task = this.finalizeSwarmAndReflowAsync(
      swarmId,
      finalStatus,
      summary,
      options,
    )
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.pendingFinalizations.delete(task);
      });
    this.pendingFinalizations.add(task);
  }

  /**
   * Atomically transitions a swarm from `'active'` to terminal status (`completed` | `failed`),
   * persists terminal state on all non-killed members (including a calling Coordinator, while
   * keeping it excluded from cancellation), cancels and awaits all other active/queued worker
   * runs BEFORE snapshotting worktree diffs & emitting Main Conversation Completion Reflow.
   * Returns `true` if this call won the atomic `active -> terminal` transition.
   */
  private async finalizeSwarmAndReflowAsync(
    swarmId: string,
    finalStatus: 'completed' | 'failed',
    summary: string,
    options?: {
      readonly excludeCancelMemberId?: string;
      readonly finishMessage?: {
        readonly author: string;
        readonly authorMemberId?: string;
        readonly authorType: 'member' | 'user';
        readonly body: string;
      };
    },
  ): Promise<boolean> {
    if (this.store.isClosed()) return false;

    // Atomically claim the `active -> terminal` transition FIRST so concurrent finalizations
    // can NEVER overwrite each other's terminal status/summary or post duplicate finish messages.
    const updatedSwarm = this.store.transitionSwarmFromActive(
      swarmId,
      finalStatus,
      summary,
    );
    if (!updatedSwarm) {
      return false;
    }

    if (options?.finishMessage) {
      const { message } = this.store.appendMessageWithDeliveries({
        swarmId,
        author: options.finishMessage.author,
        ...(options.finishMessage.authorMemberId
          ? { authorMemberId: options.finishMessage.authorMemberId }
          : {}),
        authorType: options.finishMessage.authorType,
        kind: 'finish',
        mentions: [],
        body: options.finishMessage.body,
        recipientMemberIds: [],
      });
      this.emitEvent({ type: 'swarm.message.posted', message });
    }

    this.decisionInbox.cancelPendingForSwarm(
      swarmId,
      finalStatus === 'completed' ? 'swarm_completed' : 'swarm_failed',
    );
    this.store.cancelDeliveriesForSwarm(swarmId);
    this.emitEvent({ type: 'swarm.updated', swarm: updatedSwarm });

    const initialMembers = this.store.listMembersInternal(swarmId);
    const toCancelIds: string[] = [];
    for (const member of initialMembers) {
      if (member.state === 'killed') continue;
      const isExcludedCaller = member.id === options?.excludeCancelMemberId;
      if (
        !isExcludedCaller &&
        this.scheduler.isMemberActiveOrQueued(member.id)
      ) {
        toCancelIds.push(member.id);
      }
      // Persist terminal `stopped` state for EVERY non-killed member (including the calling
      // Coordinator, while keeping it out of `toCancelIds` so its own in-flight turn finishes cleanly).
      const stopped = this.store.updateMember(member.id, {
        state: 'stopped',
        stopReason: finalStatus === 'completed' ? 'completed' : 'failure',
        bumpGeneration: true,
        activeRunId: null,
        queuePosition: null,
        blockedBy: null,
      });
      if (stopped) {
        this.emitEvent({
          type: 'swarm.member.updated',
          member: toPublicSwarmMember(stopped),
        });
      }
    }

    // Wait for all other active/queued worker runs to stop BEFORE inspecting worktree diffs!
    if (toCancelIds.length > 0) {
      await Promise.allSettled(
        toCancelIds.map((memberId) =>
          this.scheduler.cancelMemberRun(memberId, 'manual'),
        ),
      );
    }

    if (this.store.isClosed()) return true;

    this.emitCompletionReflowForTerminalSwarm(updatedSwarm);
    return true;
  }

  /**
   * Snapshots worktrees and atomically claims & emits idempotent Main Conversation Completion
   * Reflow for a terminal (`completed` | `failed`) swarm. Reused by both live finalization
   * and restart recovery for any terminal swarm with `reflowed_at IS NULL`.
   */
  private emitCompletionReflowForTerminalSwarm(swarm: SwarmRecord): void {
    if (this.store.isClosed()) return;
    if (swarm.status !== 'completed' && swarm.status !== 'failed') return;

    const members = this.store.listMembersInternal(swarm.id);
    const worktrees: SwarmReflowWorktreeSummary[] = [];

    for (const member of members) {
      if (member.workspaceKind === 'share' && member.worktreePath) {
        const nextLifecycle =
          this.deps.workerService.workspaceManager.markOwnerTerminated({
            lifecycle: member.workspaceLifecycle,
          }).lifecycle;
        if (nextLifecycle !== member.workspaceLifecycle) {
          this.store.updateMember(member.id, {
            workspaceLifecycle: nextLifecycle,
          });
        }
        let dirty = false;
        let unmergedCommits = 0;
        try {
          const safety = this.deps.workerService.workspaceManager.inspectSafety(
            {
              kind: 'share',
              path: member.worktreePath,
              ...(member.baseRevision
                ? { baseRevision: member.baseRevision }
                : {}),
              lifecycle: nextLifecycle,
              hasActiveOwner: this.scheduler.isMemberActiveOrQueued(member.id),
            },
          );
          dirty = safety.dirty;
          unmergedCommits = safety.unmergedCommits;
        } catch {
          // Best-effort safety inspection for reflow summary.
        }
        const diffStat = collectWorktreeDiffStatSafe(member.worktreePath);
        worktrees.push({
          memberName: member.name,
          worktreePath: member.worktreePath,
          ...(member.branch ? { branch: member.branch } : {}),
          lifecycle: nextLifecycle,
          dirty,
          unmergedCommits,
          ...(diffStat ? { diffStat } : {}),
        });
      }
    }

    // Idempotent completion reflow into the owning Bunny main conversation.
    if (!this.store.claimCompletionReflow(swarm.id)) {
      return;
    }

    const refreshedMembers = this.store.listMembersInternal(swarm.id);
    const summaryText =
      swarm.summary?.trim() ||
      (swarm.status === 'completed'
        ? `Completed: ${swarm.goal}`
        : `Failed: ${swarm.goal}`);
    const basePayload = {
      swarmId: swarm.id,
      mode: swarm.mode,
      title: swarm.title,
      goal: swarm.goal,
      status: swarm.status,
      sourceConversationId: swarm.sourceConversationId,
      summary: summaryText,
      members: refreshedMembers.map((m) => ({
        name: m.name,
        role: m.role,
        profileId: m.profileId,
        ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
        backendKind: m.backendKind,
        state: m.state,
        ...(m.lastError ? { lastError: m.lastError } : {}),
      })),
      worktrees,
    };
    const reflowPayload: SwarmCompletionReflowPayload = {
      ...basePayload,
      formattedMessage: formatSwarmCompletionReflowText(basePayload),
    };

    try {
      void Promise.resolve(this.deps.onCompletionReflow?.(reflowPayload)).catch(
        () => undefined,
      );
    } catch {
      // Isolate reflow callback errors from scheduler state machine.
    }
  }

  // --- U8 Native Tool Dispatch (`swarm` & `swarm_board`) ---

  async executeSwarmTool(
    sessionId: string,
    rawInput: Record<string, unknown>,
    boundScope?: SwarmToolCallerScope,
  ): Promise<Record<string, unknown>> {
    assertNoIdentitySpoofFields(rawInput);
    const action =
      typeof rawInput.action === 'string' ? rawInput.action.trim() : '';
    const liveMember = this.findMemberByRuntimeSessionId(sessionId);

    // Fail-closed caller identity resolution:
    // - If the tool was contributed with a member scope, require the exact live member row to still exist
    //   (NEVER fall back to top-level Bunny permissions if the swarm/member was deleted!).
    // - Even without a boundScope, if `sessionId` was ever bound to a Swarm member (tombstone),
    //   refuse fallback to top-level Bunny permissions.
    let callerMember: SwarmMemberInternalRecord | undefined;
    if (boundScope?.kind === 'member') {
      if (
        !liveMember ||
        liveMember.id !== boundScope.memberId ||
        liveMember.swarmId !== boundScope.swarmId
      ) {
        throw new HttpError(
          403,
          'SWARM_MEMBER_SESSION_INVALID',
          'Swarm member session is no longer active or has been deleted; refusing to escalate permissions.',
        );
      }
      callerMember = liveMember;
    } else if (liveMember) {
      callerMember = liveMember;
    } else if (this.isTombstonedMemberSession(sessionId)) {
      throw new HttpError(
        403,
        'SWARM_MEMBER_SESSION_INVALID',
        'Deleted or revoked Swarm member session cannot invoke top-level Swarm control actions.',
      );
    } else if (!sessionId.trim()) {
      throw new HttpError(
        403,
        'SWARM_SESSION_REQUIRED',
        'Authenticated session ID is required for Swarm control actions.',
      );
    }

    // Leaf team members must NEVER invoke `swarm` control actions (anti-recursion guard).
    if (callerMember && callerMember.role !== 'coordinator') {
      throw new HttpError(
        403,
        'SWARM_CONTROL_FORBIDDEN',
        `Leaf member "${callerMember.name}" (role="${callerMember.role}") cannot invoke swarm control actions; use swarm_board(action="read" | "post") instead.`,
      );
    }

    // Reject mutating actions from a caller member whose swarm is no longer active.
    const mutatingActions = new Set([
      'add',
      'post',
      'model',
      'stop',
      'kill',
      'title',
      'finish',
    ]);
    if (callerMember && mutatingActions.has(action)) {
      const callerSwarm = this.store.getSwarm(callerMember.swarmId);
      if (callerSwarm?.status !== 'active') {
        throw new HttpError(
          409,
          'SWARM_NOT_ACTIVE',
          `Cannot execute swarm action "${action}" on non-active swarm "${callerMember.swarmId}" (status="${callerSwarm?.status ?? 'missing'}").`,
        );
      }
    }

    switch (action) {
      case 'profiles': {
        return { ...this.listAvailableProfilesCatalog() };
      }

      case 'start': {
        if (callerMember) {
          throw new HttpError(
            403,
            'NESTED_SWARM_FORBIDDEN',
            `Member "${callerMember.name}" is already inside swarm "${callerMember.swarmId}"; use action="add" to spawn teammates instead of nested swarms.`,
          );
        }
        const goal = typeof rawInput.goal === 'string' ? rawInput.goal : '';
        const mode =
          rawInput.mode === 'direct-worker' || rawInput.mode === 'team'
            ? rawInput.mode
            : undefined;
        const snapshot = this.startSwarm({
          ...(mode ? { mode } : {}),
          goal,
          ...(typeof rawInput.title === 'string'
            ? { title: rawInput.title }
            : {}),
          ...(typeof rawInput.workspace_path === 'string'
            ? { workspacePath: rawInput.workspace_path }
            : {}),
          ...(typeof rawInput.profile === 'string'
            ? { profileId: rawInput.profile }
            : typeof rawInput.profileId === 'string'
              ? { profileId: rawInput.profileId }
              : {}),
          ...(typeof rawInput.model === 'string'
            ? { model: rawInput.model }
            : {}),
          ...(typeof rawInput.reasoning_effort === 'string'
            ? { reasoningEffort: rawInput.reasoning_effort }
            : {}),
          ...(typeof rawInput.variant === 'string'
            ? { variant: rawInput.variant }
            : {}),
          ...(rawInput.access === 'read' || rawInput.access === 'read-write'
            ? { access: rawInput.access }
            : {}),
          ...(rawInput.workspace === 'inherit' || rawInput.workspace === 'share'
            ? { workspace: rawInput.workspace }
            : {}),
          ...(rawInput.priority
            ? { priority: normalizePriority(rawInput.priority) }
            : {}),
          ...(typeof rawInput.worker_name === 'string'
            ? { workerName: rawInput.worker_name }
            : {}),
          sourceConversationId: 'bunny',
        });
        return { snapshot };
      }

      case 'status': {
        const targetSwarmId = this.resolveToolSwarmId(callerMember, rawInput);
        if (targetSwarmId) {
          return {
            snapshot: this.getSwarmSnapshot(targetSwarmId),
            occupancy: this.deps.workerService.getOccupancySnapshot(),
          };
        }
        return {
          swarms: this.listSwarms(),
          occupancy: this.deps.workerService.getOccupancySnapshot(),
        };
      }

      case 'add': {
        const swarmId = this.requireToolSwarmId(callerMember, rawInput);
        const name = typeof rawInput.name === 'string' ? rawInput.name : '';
        const brief = typeof rawInput.brief === 'string' ? rawInput.brief : '';
        const role =
          rawInput.role === 'worker' ||
          rawInput.role === 'verifier' ||
          rawInput.role === 'readonly'
            ? rawInput.role
            : undefined;
        const tasks = Array.isArray(rawInput.tasks)
          ? rawInput.tasks.filter((t): t is string => typeof t === 'string')
          : undefined;
        const n =
          typeof rawInput.n === 'number' && Number.isInteger(rawInput.n)
            ? rawInput.n
            : undefined;

        const result = this.addMembers(
          swarmId,
          {
            name,
            brief,
            ...(role ? { role } : {}),
            ...(typeof rawInput.profile === 'string'
              ? { profileId: rawInput.profile }
              : typeof rawInput.profileId === 'string'
                ? { profileId: rawInput.profileId }
                : {}),
            ...(typeof rawInput.model === 'string'
              ? { model: rawInput.model }
              : {}),
            ...(typeof rawInput.reasoning_effort === 'string'
              ? { reasoningEffort: rawInput.reasoning_effort }
              : {}),
            ...(typeof rawInput.variant === 'string'
              ? { variant: rawInput.variant }
              : {}),
            ...(rawInput.access === 'read' || rawInput.access === 'read-write'
              ? { access: rawInput.access }
              : {}),
            ...(rawInput.workspace === 'inherit' ||
            rawInput.workspace === 'share'
              ? { workspace: rawInput.workspace }
              : {}),
            ...(rawInput.priority
              ? { priority: normalizePriority(rawInput.priority) }
              : {}),
            ...(tasks && tasks.length > 0 ? { tasks } : {}),
            ...(n !== undefined ? { n } : {}),
          },
          ...(callerMember ? [{ callerMemberId: callerMember.id }] : []),
        );
        return { ...result };
      }

      case 'post': {
        const swarmId = this.requireToolSwarmId(callerMember, rawInput);
        const text = typeof rawInput.text === 'string' ? rawInput.text : '';
        const mentions = Array.isArray(rawInput.mentions)
          ? rawInput.mentions.filter((m): m is string => typeof m === 'string')
          : undefined;
        const kind =
          rawInput.kind === 'decision' || rawInput.kind === 'post'
            ? rawInput.kind
            : 'post';
        const message = callerMember
          ? this.postMemberMessage(swarmId, callerMember.id, {
              text,
              ...(mentions ? { mentions } : {}),
              kind,
            })
          : this.postUserMessage(swarmId, {
              text,
              ...(mentions ? { mentions } : {}),
              kind,
            });
        return { message };
      }

      case 'read': {
        const swarmId = this.requireToolSwarmId(callerMember, rawInput);
        const since =
          typeof rawInput.since === 'number' && Number.isInteger(rawInput.since)
            ? rawInput.since
            : undefined;
        const limit =
          typeof rawInput.limit === 'number' && Number.isInteger(rawInput.limit)
            ? rawInput.limit
            : undefined;
        const seqs = Array.isArray(rawInput.seqs)
          ? rawInput.seqs.filter(
              (n): n is number => typeof n === 'number' && Number.isInteger(n),
            )
          : undefined;
        const messages = this.listMessages(swarmId, {
          ...(since !== undefined ? { since } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(seqs && seqs.length > 0 ? { seqs } : {}),
        });
        return { messages, lastSeq: this.store.getLastMessageSeq(swarmId) };
      }

      case 'model': {
        const swarmId = this.requireToolSwarmId(callerMember, rawInput);
        const memberTarget =
          (typeof rawInput.member === 'string' && rawInput.member.trim()) ||
          (typeof rawInput.name === 'string' && rawInput.name.trim()) ||
          callerMember?.id;
        if (!memberTarget) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'action="model" requires "member" (member name or ID).',
          );
        }
        const member = await this.switchMemberModel(swarmId, memberTarget, {
          ...(typeof rawInput.profile === 'string'
            ? { profileId: rawInput.profile }
            : typeof rawInput.profileId === 'string'
              ? { profileId: rawInput.profileId }
              : {}),
          ...(typeof rawInput.model === 'string'
            ? { model: rawInput.model }
            : {}),
          ...(typeof rawInput.reasoning_effort === 'string'
            ? { reasoningEffort: rawInput.reasoning_effort }
            : {}),
          ...(typeof rawInput.variant === 'string'
            ? { variant: rawInput.variant }
            : {}),
        });
        return { member };
      }

      case 'stop': {
        const swarmId = this.requireToolSwarmId(callerMember, rawInput);
        const memberTarget =
          (typeof rawInput.member === 'string' && rawInput.member.trim()) ||
          (typeof rawInput.name === 'string' && rawInput.name.trim()) ||
          undefined;
        if (memberTarget) {
          const member = await this.stopMember(swarmId, memberTarget);
          return { member };
        }
        const snapshot = await this.stopSwarm(swarmId);
        return { snapshot };
      }

      case 'kill': {
        const swarmId = this.requireToolSwarmId(callerMember, rawInput);
        const memberTarget =
          (typeof rawInput.member === 'string' && rawInput.member.trim()) ||
          (typeof rawInput.name === 'string' && rawInput.name.trim()) ||
          '';
        if (!memberTarget) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'action="kill" requires "member" (member name or ID).',
          );
        }
        const snapshot = await this.killMember(swarmId, memberTarget);
        return { snapshot };
      }

      case 'title': {
        const swarmId = this.requireToolSwarmId(callerMember, rawInput);
        const title = typeof rawInput.title === 'string' ? rawInput.title : '';
        const swarm = this.renameSwarm(swarmId, title);
        return { swarm };
      }

      case 'finish': {
        const swarmId = this.requireToolSwarmId(callerMember, rawInput);
        const summary =
          typeof rawInput.summary === 'string' ? rawInput.summary : undefined;
        const snapshot = await this.finishSwarm(
          swarmId,
          summary,
          ...(callerMember ? [{ authorMemberId: callerMember.id }] : []),
        );
        return { snapshot };
      }

      default:
        throw new HttpError(
          400,
          'INVALID_SWARM_ACTION',
          `Unknown swarm action "${action}". Valid actions: profiles, start, status, add, post, read, model, stop, kill, title, finish.`,
        );
    }
  }

  executeBoardTool(
    sessionId: string,
    rawInput: Record<string, unknown>,
    boundScope?: Extract<SwarmToolCallerScope, { kind: 'member' }>,
  ): Record<string, unknown> {
    assertNoIdentitySpoofFields(rawInput);
    const member = this.findMemberByRuntimeSessionId(sessionId);
    if (
      !member ||
      (boundScope &&
        (member.id !== boundScope.memberId ||
          member.swarmId !== boundScope.swarmId))
    ) {
      throw new HttpError(
        403,
        'NOT_A_SWARM_MEMBER',
        'swarm_board is only available to active Swarm team members.',
      );
    }
    const swarm = this.store.getSwarm(member.swarmId);
    if (swarm?.mode !== 'team') {
      throw new HttpError(
        403,
        'BOARD_UNAVAILABLE',
        'swarm_board is only available in active team mode swarms.',
      );
    }

    const action =
      typeof rawInput.action === 'string' ? rawInput.action.trim() : '';
    if (action === 'read') {
      const since =
        typeof rawInput.since === 'number' && Number.isInteger(rawInput.since)
          ? rawInput.since
          : undefined;
      const limit =
        typeof rawInput.limit === 'number' && Number.isInteger(rawInput.limit)
          ? rawInput.limit
          : undefined;
      const seqs = Array.isArray(rawInput.seqs)
        ? rawInput.seqs.filter(
            (n): n is number => typeof n === 'number' && Number.isInteger(n),
          )
        : undefined;
      const messages = this.listMessages(member.swarmId, {
        ...(since !== undefined ? { since } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(seqs && seqs.length > 0 ? { seqs } : {}),
      });
      return {
        messages,
        lastSeq: this.store.getLastMessageSeq(member.swarmId),
      };
    }

    if (action === 'post') {
      if (swarm.status !== 'active') {
        throw new HttpError(
          409,
          'SWARM_NOT_ACTIVE',
          `Cannot post to swarm_board on non-active swarm "${swarm.id}" (status="${swarm.status}").`,
        );
      }
      if (member.state === 'killed') {
        throw new HttpError(
          403,
          'MEMBER_KILLED',
          `Killed member "${member.name}" cannot post to swarm_board.`,
        );
      }
      if (member.state === 'stopped') {
        throw new HttpError(
          409,
          'MEMBER_STOPPED',
          `Stopped member "${member.name}" cannot post to swarm_board.`,
        );
      }
      const text = typeof rawInput.text === 'string' ? rawInput.text : '';
      const mentions = Array.isArray(rawInput.mentions)
        ? rawInput.mentions.filter((m): m is string => typeof m === 'string')
        : undefined;
      const kind = rawInput.kind === 'decision' ? 'decision' : 'post';
      const message = this.postMemberMessage(member.swarmId, member.id, {
        text,
        ...(mentions ? { mentions } : {}),
        kind,
      });
      return { message };
    }

    throw new HttpError(
      400,
      'INVALID_BOARD_ACTION',
      `Invalid swarm_board action "${action}". Expected "read" or "post".`,
    );
  }

  private resolveToolSwarmId(
    callerMember: SwarmMemberInternalRecord | undefined,
    rawInput: Record<string, unknown>,
  ): string | undefined {
    if (callerMember) {
      const requested =
        typeof rawInput.swarm_id === 'string'
          ? rawInput.swarm_id.trim()
          : undefined;
      if (requested && requested !== callerMember.swarmId) {
        throw new HttpError(
          403,
          'CROSS_SWARM_ACCESS_FORBIDDEN',
          `Coordinator "${callerMember.name}" cannot access foreign swarm "${requested}".`,
        );
      }
      return callerMember.swarmId;
    }
    if (typeof rawInput.swarm_id === 'string' && rawInput.swarm_id.trim()) {
      return rawInput.swarm_id.trim();
    }
    if (typeof rawInput.swarmId === 'string' && rawInput.swarmId.trim()) {
      return rawInput.swarmId.trim();
    }
    return undefined;
  }

  private requireToolSwarmId(
    callerMember: SwarmMemberInternalRecord | undefined,
    rawInput: Record<string, unknown>,
  ): string {
    const id = this.resolveToolSwarmId(callerMember, rawInput);
    if (!id) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'This swarm action requires "swarm_id".',
      );
    }
    return id;
  }

  private resolveMemberOrThrow(
    swarmId: string,
    memberIdOrName: string,
  ): SwarmMemberInternalRecord {
    const clean = memberIdOrName.trim();
    if (!clean) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Member identifier must be non-empty.',
      );
    }
    const byId = this.store.getMemberInternal(clean);
    if (byId && byId.swarmId === swarmId) return byId;
    const byName = this.store.getMemberByNameInternal(swarmId, clean);
    if (byName) return byName;
    throw new HttpError(
      404,
      'MEMBER_NOT_FOUND',
      `Member "${memberIdOrName}" was not found in swarm "${swarmId}".`,
    );
  }

  /** Triggers one deterministic monitor tick (useful in verification tests). */
  tickMonitor(): SwarmMonitorTickReport {
    return this.monitor.tick();
  }

  /** Waits for all active/queued Swarm runs and completion finalizations to finish (deterministic test helper). */
  async waitForIdle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.scheduler.waitForIdle(Math.max(50, deadline - Date.now()));
      if (this.pendingFinalizations.size === 0) {
        return;
      }
      await Promise.race([
        Promise.allSettled([...this.pendingFinalizations]),
        new Promise<void>((resolve) => {
          const remaining = Math.max(10, deadline - Date.now());
          const t = setTimeout(resolve, remaining);
          t.unref?.();
        }),
      ]);
    }
  }

  /**
   * Graceful shutdown:
   * 1. Stops monitor timer.
   * 2. Awaits scheduler shutdown (`dispatched -> pending`, fails-closed pending decisions,
   *    bounded abort wait, closed-DB guard).
   * 3. Awaits any in-flight completion finalizations/reflows (bounded) so terminal reflows
   *    are not silently dropped when closing Core.
   * 4. Closes `swarm.sqlite` cleanly AFTER all pending writes settle.
   */
  async shutdown(timeoutMs?: number): Promise<{
    readonly revertedDeliveries: number;
    readonly pausedMembers: number;
  }> {
    if (this.closed) {
      return { revertedDeliveries: 0, pausedMembers: 0 };
    }
    this.closed = true;
    this.monitor.stop();
    const report = await this.scheduler.shutdown(timeoutMs);
    if (this.pendingFinalizations.size > 0) {
      const finalizationBudgetMs = Math.max(
        100,
        Math.min(timeoutMs ?? 3_000, 3_000),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.pendingFinalizations]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, finalizationBudgetMs);
          timer.unref?.();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    this.store.close();
    this.eventListeners.clear();
    return report;
  }
}

export { isPlainRecord };
