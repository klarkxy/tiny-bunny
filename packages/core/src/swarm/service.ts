import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type {
  SwarmAddMemberInput,
  SwarmAddMemberResult,
  SwarmCoordinatorMode,
  SwarmDetail,
  SwarmFinishInput,
  SwarmMember,
  SwarmMemberChatInput,
  SwarmMemberCounts,
  SwarmMemberMessage,
  SwarmMemberModelInput,
  SwarmMemberModelResult,
  SwarmMemberRole,
  SwarmMessage,
  SwarmPostMessageInput,
  SwarmStartInput,
  SwarmSummary,
  SwarmWorkspace,
  SwarmWorkspaceAccess,
  SwarmWorkspaceCleanupInput,
  SwarmWorkspaceCleanupResult,
  SwarmWorkspaceKind,
} from '@tiny-bunny/shared-contract';

import { TINY_BUNNY_SWARM_AGENT_NAMES } from '../agents/roles.js';
import { HttpError } from '../server/validation.js';
import {
  assertBroadcastAllowed,
  buildShardedMemberNames,
  extractMentions,
  formatInitialBriefPrompt,
  resolveMentionRecipientIds,
  validateSwarmMemberName,
} from './board.js';
import { SwarmMonitor, type SwarmMonitorOptions, type SwarmMonitorTickReport } from './monitor.js';
import {
  SwarmRuntimeAdapter,
  type SwarmModelSpecInput,
  type SwarmOfflineTurnExecutor,
} from './runtime.js';
import { SwarmScheduler } from './scheduler.js';
import {
  SwarmStore,
  type RestartRecoveryReport,
  type SwarmMemberRow,
  type SwarmRow,
  type SwarmWorkspaceRow,
} from './store.js';
import { createSwarmHostToolContributor } from './tools.js';
import { inspectGitWorkspace, SwarmWorkspaceManager } from './workspace.js';
import type { LocalRuntimeHostToolContributor } from '@mavis/local-runtime-v2/process-local';
import type { TinyBunnyRuntimeHost } from '../runtime-host.js';

export interface SwarmSourceSessionInfo {
  readonly sessionId: string;
  readonly conversationId?: string;
  readonly agentName: string;
  readonly workspaceDir?: string;
  readonly isBunnyMain: boolean;
}

export interface SwarmServiceDeps {
  readonly dataDir: string;
  readonly defaultWorkspaceDir?: string;
  readonly worktreeBaseRoot?: string;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly isOfflineMode: () => boolean;
  readonly getBunnyMainSessionId: () => string | undefined;
  readonly resolveRuntimeProviderId: (providerId: string) => string;
  readonly resolveSourceSession: (input: {
    readonly sourceConversationId?: string;
    readonly sourceSessionId?: string;
  }) => Promise<SwarmSourceSessionInfo | undefined>;
  readonly getPendingApprovalCountBySessionId: (runtimeSessionId: string) => number;
  readonly onSwarmUpdated: (summary: SwarmSummary) => void;
  readonly onSwarmMessage: (swarmId: string, message: SwarmMessage) => void;
  readonly onSwarmFinished?: (input: {
    readonly swarm: SwarmDetail;
    readonly summary: string;
    readonly deliverables: readonly string[];
  }) => void;
  readonly monitorOptions?: SwarmMonitorOptions;
  readonly offlineTurnExecutor?: SwarmOfflineTurnExecutor;
}

type BoardCaller =
  | { readonly kind: 'user' }
  | { readonly kind: 'system' }
  | { readonly kind: 'member'; readonly member: SwarmMemberRow };

function normalizeRole(raw?: SwarmAddMemberInput['role']): {
  readonly role: SwarmMemberRole;
  readonly defaultAccess: SwarmWorkspaceAccess;
} {
  if (raw === 'readonly' || raw === 'swarm-readonly') {
    return { role: TINY_BUNNY_SWARM_AGENT_NAMES.readonly, defaultAccess: 'read' };
  }
  if (raw === undefined || raw === 'worker' || raw === 'swarm-worker') {
    return { role: TINY_BUNNY_SWARM_AGENT_NAMES.worker, defaultAccess: 'write' };
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    `Unsupported member role "${String(raw)}". Use "worker" or "readonly".`,
  );
}

function deriveSwarmTitle(goal: string, explicitTitle?: string): string {
  const trimmed = explicitTitle?.trim();
  if (trimmed) return trimmed.slice(0, 120);
  const firstLine = goal
    .trim()
    .split(/\r?\n/u)[0]
    ?.replace(/\s+/gu, ' ')
    .trim();
  if (!firstLine) return 'Swarm Collaboration';
  return firstLine.length <= 64 ? firstLine : `${firstLine.slice(0, 63).trimEnd()}…`;
}

/**
 * Core Swarm Control Plane facade.
 * Owns SQLite persistence, workspace isolation, reliable delivery scheduling, deterministic monitor,
 * and U7 host tool contribution while keeping `core-state.ts` thin.
 */
export class SwarmService {
  readonly store: SwarmStore;
  readonly workspaceManager: SwarmWorkspaceManager;
  readonly runtime: SwarmRuntimeAdapter;
  readonly scheduler: SwarmScheduler;
  readonly monitor: SwarmMonitor;

  private readonly deps: SwarmServiceDeps;
  private readonly hostToolContributor: LocalRuntimeHostToolContributor;
  private readonly pendingPhaseTwoLaunches = new Set<Promise<void>>();
  private readonly revokedRuntimeSessionIds = new Set<string>();
  private readonly closeAbortController = new AbortController();
  private closed = false;

  constructor(deps: SwarmServiceDeps) {
    this.deps = deps;
    this.store = new SwarmStore(deps.dataDir);
    this.workspaceManager = new SwarmWorkspaceManager({
      ...(deps.worktreeBaseRoot ? { worktreeBaseRoot: deps.worktreeBaseRoot } : {}),
    });
    this.runtime = new SwarmRuntimeAdapter({
      getLiveRuntimeHost: deps.getLiveRuntimeHost,
      ensureLiveRuntime: deps.ensureLiveRuntime,
      isOfflineMode: deps.isOfflineMode,
      resolveRuntimeProviderId: deps.resolveRuntimeProviderId,
      ...(deps.offlineTurnExecutor ? { offlineTurnExecutor: deps.offlineTurnExecutor } : {}),
    });

    this.scheduler = new SwarmScheduler(this.store, {
      runMemberTurn: ({ swarm, member, turnId, prompt, signal }) =>
        this.runtime.runMemberTurn({ swarm, member, turnId, prompt, signal }),
      trySteerMemberTurn: ({ member, delivery, message }) =>
        this.runtime.trySteerMemberTurn({
          member,
          delivery,
          text: `[Urgent Swarm Update #${message.seq} from ${message.authorName}]\n${message.body}`,
        }),
      abortMemberRuntimeSession: (runtimeSessionId) => this.runtime.abortSession(runtimeSessionId),
      onSwarmUpdated: (swarmId) => this.emitSwarmUpdated(swarmId),
      onMemberTurnFailed: ({ swarmId, member, error }) => {
        const swarm = this.store.getSwarm(swarmId);
        if (!swarm || swarm.status !== 'active') return;
        const coordinator = this.store.getMember(swarm.coordinatorMemberId);
        if (!coordinator || coordinator.id === member.id || coordinator.state === 'killed') return;
        this.postBoardMessageInternal(
          swarmId,
          {
            text: `@${coordinator.name} [system] Member "${member.name}" stopped after turn failure: ${error}`,
            mentions: [coordinator.name],
            kind: 'system',
          },
          { kind: 'system' },
        );
      },
    });

    this.monitor = new SwarmMonitor(
      this.store,
      this.scheduler,
      {
        getPendingApprovalCount: (swarmId) => this.countPendingApprovalsForSwarm(swarmId),
        postSystemNotice: ({ swarmId, mentionNames, body, metadata }) => {
          this.postBoardMessageInternal(
            swarmId,
            {
              text: body,
              mentions: mentionNames,
              kind: 'system',
              metadata,
            },
            { kind: 'system' },
          );
        },
      },
      deps.monitorOptions,
    );

    this.hostToolContributor = createSwarmHostToolContributor(this);
  }

  getHostToolContributor(): LocalRuntimeHostToolContributor {
    return this.hostToolContributor;
  }

  /**
   * Startup recovery executed on Core initialization:
   * - Marks interrupted `working` members in active swarms as `stopped (restart)`.
   * - Resets orphaned `dispatched` deliveries to `pending`.
   * - Preserves `stopped (manual)` untouched.
   * - Starts deterministic monitor and schedules pending deliveries for revivable members.
   */
  recoverOnStartup(): RestartRecoveryReport {
    const report = this.store.recoverAfterRestart();
    this.monitor.start();

    for (const swarm of this.store.listSwarms()) {
      if (swarm.status !== 'active') continue;
      const members = this.store.listMembers(swarm.id);
      const pendingByMember = this.store.countPendingDeliveriesByMember(swarm.id);
      for (const member of members) {
        if ((pendingByMember.get(member.id) ?? 0) === 0) continue;
        if (
          member.state === 'waiting' ||
          (member.state === 'stopped' && member.stopReason === 'restart')
        ) {
          this.scheduler.scheduleMember(swarm.id, member.id);
        }
      }
    }
    return report;
  }

  tickMonitor(): SwarmMonitorTickReport {
    return this.monitor.tick();
  }

  findActiveMemberByRuntimeSessionId(runtimeSessionId: string): SwarmMemberRow | undefined {
    return this.store.findMemberByRuntimeSessionId(runtimeSessionId, { includeKilled: false });
  }

  isSwarmHiddenRuntimeSessionId(runtimeSessionId: string): boolean {
    if (!runtimeSessionId.trim()) return false;
    const member = this.store.findMemberByRuntimeSessionId(runtimeSessionId, { includeKilled: true });
    if (!member) return false;
    const swarm = this.store.getSwarm(member.swarmId);
    // Attached visible user sessions stay visible; forked / worker sessions are hidden Swarm sessions.
    if (
      swarm &&
      swarm.coordinatorMode === 'attach' &&
      member.id === swarm.coordinatorMemberId
    ) {
      return false;
    }
    return true;
  }

  isSessionEligibleToStartSwarm(runtimeSessionId: string, agentName: string): boolean {
    const sid = runtimeSessionId.trim();
    if (!sid) return false;
    if (this.revokedRuntimeSessionIds.has(sid)) return false;
    if (this.store.findMemberByRuntimeSessionId(sid, { includeKilled: true })) {
      return false;
    }
    const bunnyId = this.deps.getBunnyMainSessionId();
    if (bunnyId && sid === bunnyId) return true;
    if (agentName === 'bunny' || agentName === 'mavis' || agentName === 'main') return true;
    return false;
  }

  /** Returns Swarm tagging metadata when a runtime permission/question event belongs to a Swarm member. */
  resolveDecisionCardTag(runtimeSessionId: string):
    | { readonly swarmId: string; readonly memberId: string; readonly memberName: string }
    | undefined {
    if (!runtimeSessionId.trim()) return undefined;
    const member = this.store.findMemberByRuntimeSessionId(runtimeSessionId, { includeKilled: true });
    if (!member) return undefined;
    return {
      swarmId: member.swarmId,
      memberId: member.id,
      memberName: member.name,
    };
  }

  notifyPendingCardChanged(swarmId: string): void {
    this.emitSwarmUpdated(swarmId);
  }

  private countPendingApprovalsForSwarm(swarmId: string): number {
    let total = 0;
    for (const member of this.store.listMembers(swarmId)) {
      if (member.runtimeSessionId) {
        total += this.deps.getPendingApprovalCountBySessionId(member.runtimeSessionId);
      }
    }
    return total;
  }

  private projectWorkspace(row: SwarmWorkspaceRow): SwarmWorkspace {
    const hasActiveOwner = this.store.countActiveOwnersForWorkspace(row.id) > 0;
    const safety = this.workspaceManager.inspectSafety({
      kind: row.kind,
      path: row.path,
      baseRevision: row.baseRevision,
      lifecycle: row.lifecycle,
      hasActiveOwner,
    });
    return {
      id: row.id,
      swarmId: row.swarmId,
      kind: row.kind,
      path: row.path,
      ...(row.sourceWorkspaceId ? { sourceWorkspaceId: row.sourceWorkspaceId } : {}),
      ...(row.baseRevision ? { baseRevision: row.baseRevision } : {}),
      ...(row.branch ? { branch: row.branch } : {}),
      lifecycle: row.lifecycle,
      ...(row.kind === 'share' ? { dirty: safety.dirty, unmergedCommits: safety.unmergedCommits } : {}),
      ...(safety.retainReason ? { retainReason: safety.retainReason } : {}),
      canCleanup: safety.canCleanup,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private projectMember(
    row: SwarmMemberRow,
    workspacesById: ReadonlyMap<string, SwarmWorkspaceRow>,
    pendingDeliveriesByMember: ReadonlyMap<string, number>,
  ): SwarmMember {
    const ws = workspacesById.get(row.workspaceId);
    const pendingApprovals = row.runtimeSessionId
      ? this.deps.getPendingApprovalCountBySessionId(row.runtimeSessionId)
      : 0;
    return {
      id: row.id,
      swarmId: row.swarmId,
      name: row.name,
      role: row.role,
      brief: row.brief,
      ...(row.parentMemberId ? { parentMemberId: row.parentMemberId } : {}),
      ...(row.groupId ? { groupId: row.groupId } : {}),
      generation: row.generation,
      ...(row.model ? { model: row.model } : {}),
      workspaceId: row.workspaceId,
      workspaceKind: ws?.kind ?? 'inherit',
      ...(ws?.path ? { workspacePath: ws.path } : {}),
      ...(ws?.branch ? { workspaceBranch: ws.branch } : {}),
      ...(ws?.lifecycle ? { workspaceLifecycle: ws.lifecycle } : {}),
      access: row.access,
      state: row.state,
      stopReason: row.stopReason,
      ...(row.activeTurnId ? { activeTurnId: row.activeTurnId } : {}),
      ...(row.lastError ? { lastError: row.lastError } : {}),
      pendingApprovals,
      queuedDeliveries: pendingDeliveriesByMember.get(row.id) ?? 0,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private buildSwarmSummaryFromRow(swarm: SwarmRow): SwarmSummary {
    const workspaceRows = this.store.listWorkspaces(swarm.id);
    const workspacesById = new Map(workspaceRows.map((w) => [w.id, w]));
    const pendingByMember = this.store.countPendingDeliveriesByMember(swarm.id);
    const memberRows = this.store.listMembers(swarm.id);
    const members = memberRows.map((m) =>
      this.projectMember(m, workspacesById, pendingByMember),
    );

    let working = 0;
    let waiting = 0;
    let stopped = 0;
    let killed = 0;
    let pendingApprovals = 0;
    for (const m of members) {
      if (m.state === 'working') working += 1;
      else if (m.state === 'waiting') waiting += 1;
      else if (m.state === 'stopped') stopped += 1;
      else if (m.state === 'killed') killed += 1;
      pendingApprovals += m.pendingApprovals;
    }

    const memberCounts: SwarmMemberCounts = {
      total: members.length,
      working,
      waiting,
      stopped,
      killed,
    };

    return {
      id: swarm.id,
      title: swarm.title,
      goal: swarm.goal,
      coordinatorMemberId: swarm.coordinatorMemberId,
      coordinatorMode: swarm.coordinatorMode,
      ...(swarm.sourceConversationId ? { sourceConversationId: swarm.sourceConversationId } : {}),
      rootWorkspacePath: swarm.rootWorkspacePath,
      status: swarm.status,
      ...(swarm.summary !== undefined ? { summary: swarm.summary } : {}),
      memberCounts,
      pendingApprovals,
      lastSeq: this.store.getLastMessageSeq(swarm.id),
      members,
      createdAt: swarm.createdAt,
      updatedAt: swarm.updatedAt,
    };
  }

  listSwarms(): readonly SwarmSummary[] {
    return this.store.listSwarms().map((row) => this.buildSwarmSummaryFromRow(row));
  }

  getSwarmDetail(swarmId: string): SwarmDetail {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    const summary = this.buildSwarmSummaryFromRow(swarm);
    const workspaces = this.store.listWorkspaces(swarmId).map((w) => this.projectWorkspace(w));
    const messages = this.store.listMessages(swarmId, { limit: 200 });
    const pendingDeliveryCount = this.store.countActiveDeliveriesForSwarm(swarmId);
    return {
      ...summary,
      workspaces,
      messages,
      pendingDeliveryCount,
    };
  }

  private emitSwarmUpdated(swarmId: string): void {
    const row = this.store.getSwarm(swarmId);
    if (!row) return;
    this.deps.onSwarmUpdated(this.buildSwarmSummaryFromRow(row));
  }

  /**
   * Starts a new Swarm from Bunny (two-phase settled-boundary U6 fork when mid-turn, or immediate U6 fork
   * when idle), from a visible ordinary session (`fork` or `attach`), or standalone.
   */
  async startSwarm(
    input: SwarmStartInput,
    options: { readonly invokedFromToolSessionId?: string } = {},
  ): Promise<SwarmDetail> {
    const goal = input.goal.trim();
    if (!goal) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Swarm goal must not be empty.');
    }

    const sourceInfo = await this.deps.resolveSourceSession({
      sourceConversationId: input.sourceConversationId,
      sourceSessionId: options.invokedFromToolSessionId ?? input.sourceSessionId,
    });

    // Bunny main session MUST always fork into a hidden `swarm-coordinator` so Bunny never loses
    // responsiveness or mixes coordinator tools into its main thread.
    const effectiveMode: SwarmCoordinatorMode =
      sourceInfo?.isBunnyMain
        ? 'fork'
        : input.coordinatorMode === 'attach' && sourceInfo?.sessionId
          ? 'attach'
          : 'fork';

    if (effectiveMode === 'attach' && sourceInfo?.sessionId) {
      const existingMember = this.store.findMemberByRuntimeSessionId(sourceInfo.sessionId);
      if (existingMember) {
        throw new HttpError(
          409,
          'SESSION_ALREADY_IN_SWARM',
          `Session is already attached to Swarm "${existingMember.swarmId}" as "${existingMember.name}".`,
        );
      }
    }

    const rootWorkspacePath = path.resolve(
      input.workspacePath?.trim() ||
        sourceInfo?.workspaceDir?.trim() ||
        this.deps.defaultWorkspaceDir?.trim() ||
        process.cwd(),
    );
    const gitInfo = inspectGitWorkspace(rootWorkspacePath);

    const swarmId = `swarm-${randomUUID().slice(0, 10)}`;
    const coordinatorMemberId = `smem-${randomUUID().slice(0, 10)}`;
    const rootWorkspaceId = `sws-${randomUUID().slice(0, 10)}`;
    const title = deriveSwarmTitle(goal, input.title);
    const coordinatorBrief = formatInitialBriefPrompt({
      swarmTitle: title,
      swarmGoal: goal,
      memberName: 'coordinator',
      role: TINY_BUNNY_SWARM_AGENT_NAMES.coordinator,
      workspacePath: rootWorkspacePath,
      workspaceKind: 'inherit',
      brief: `Lead this Swarm to accomplish the goal:\n${goal}`,
      briefSeq: 1,
    });

    // Detect if Bunny / source session is currently mid-turn (e.g., calling `swarm(action="start")` via U7).
    const isMidTurnFork =
      effectiveMode === 'fork' &&
      Boolean(sourceInfo?.sessionId) &&
      (Boolean(options.invokedFromToolSessionId) ||
        (await this.runtime.hasActiveTurn(sourceInfo!.sessionId)));

    if (effectiveMode === 'attach' && sourceInfo?.sessionId) {
      const created = this.store.createSwarmWithCoordinator({
        swarmId,
        title,
        goal,
        coordinatorMemberId,
        coordinatorMode: 'attach',
        sourceSessionId: sourceInfo.sessionId,
        sourceConversationId: sourceInfo.conversationId ?? input.sourceConversationId,
        rootWorkspaceId,
        rootWorkspacePath,
        rootBaseRevision: gitInfo.headRevision,
        rootBranch: gitInfo.branch,
        coordinatorRuntimeSessionId: sourceInfo.sessionId,
        coordinatorBrief,
        // Attached session is already running or interactively driven; don't self-interrupt if mid-tool.
        enqueueInitialDelivery: !options.invokedFromToolSessionId,
      });

      if (input.model?.trim()) {
        const verified = await this.runtime.selectAndVerifySessionModel(sourceInfo.sessionId, {
          model: input.model.trim(),
        });
        this.store.updateMemberModel(coordinatorMemberId, verified.effectiveModel);
      }

      this.deps.onSwarmMessage(swarmId, created.message);
      this.emitSwarmUpdated(swarmId);
      if (!options.invokedFromToolSessionId) {
        this.scheduler.scheduleMember(swarmId, coordinatorMemberId);
      }
      return this.getSwarmDetail(swarmId);
    }

    if (isMidTurnFork && sourceInfo?.sessionId) {
      // Two-phase settled-boundary U6 fork:
      // Phase 1: commit Swarm + Coordinator metadata immediately and return to Bunny without deadlocking.
      const created = this.store.createSwarmWithCoordinator({
        swarmId,
        title,
        goal,
        coordinatorMemberId,
        coordinatorMode: 'fork',
        sourceSessionId: sourceInfo.sessionId,
        sourceConversationId: sourceInfo.conversationId ?? input.sourceConversationId,
        rootWorkspaceId,
        rootWorkspacePath,
        rootBaseRevision: gitInfo.headRevision,
        rootBranch: gitInfo.branch,
        coordinatorBrief,
        enqueueInitialDelivery: true,
      });

      this.deps.onSwarmMessage(swarmId, created.message);
      this.emitSwarmUpdated(swarmId);

      // Phase 2: wait for source turn to settle, then execute U6 role-migration fork and wake Coordinator!
      const phaseTwo = this.completeTwoPhaseCoordinatorFork({
        swarmId,
        coordinatorMemberId,
        sourceSessionId: sourceInfo.sessionId,
        sourceIsBunny: sourceInfo.isBunnyMain,
        workspaceDir: rootWorkspacePath,
        title,
        goal,
        model: input.model,
      }).finally(() => {
        this.pendingPhaseTwoLaunches.delete(phaseTwo);
      });
      this.pendingPhaseTwoLaunches.add(phaseTwo);

      return this.getSwarmDetail(swarmId);
    }

    // Immediate fork (or fresh coordinator session when no source session exists).
    const session = await this.runtime.createOrForkSession({
      agentName: TINY_BUNNY_SWARM_AGENT_NAMES.coordinator,
      workspaceDir: rootWorkspacePath,
      title: `Swarm: ${title}`,
      ...(input.model?.trim() ? { model: { model: input.model.trim() } } : {}),
      ...(sourceInfo?.sessionId
        ? {
            forkFromSessionId: sourceInfo.sessionId,
            roleMigration: sourceInfo.isBunnyMain ? 'coordinator-handoff' : 'none',
            appendUserText: `User started Swarm "${title}" with goal: ${goal}`,
            parentSessionId: sourceInfo.sessionId,
          }
        : {}),
      purpose: 'swarm-coordinator',
    });

    const created = this.store.createSwarmWithCoordinator({
      swarmId,
      title,
      goal,
      coordinatorMemberId,
      coordinatorMode: 'fork',
      sourceSessionId: sourceInfo?.sessionId,
      sourceConversationId: sourceInfo?.conversationId ?? input.sourceConversationId,
      rootWorkspaceId,
      rootWorkspacePath,
      rootBaseRevision: gitInfo.headRevision,
      rootBranch: gitInfo.branch,
      coordinatorRuntimeSessionId: session.runtimeSessionId,
      coordinatorModel: session.effectiveModel,
      coordinatorBrief,
      enqueueInitialDelivery: true,
    });

    this.deps.onSwarmMessage(swarmId, created.message);
    this.emitSwarmUpdated(swarmId);
    this.scheduler.scheduleMember(swarmId, coordinatorMemberId);

    return this.getSwarmDetail(swarmId);
  }

  private async completeTwoPhaseCoordinatorFork(input: {
    readonly swarmId: string;
    readonly coordinatorMemberId: string;
    readonly sourceSessionId: string;
    readonly sourceIsBunny: boolean;
    readonly workspaceDir: string;
    readonly title: string;
    readonly goal: string;
    readonly model?: string;
  }): Promise<void> {
    try {
      await this.runtime.waitForSessionSettled(
        input.sourceSessionId,
        15_000,
        this.closeAbortController.signal,
      );
      if (this.closed || this.closeAbortController.signal.aborted) return;
      const swarm = this.store.getSwarm(input.swarmId);
      const coord = this.store.getMember(input.coordinatorMemberId);
      if (!swarm || swarm.status !== 'active' || !coord || coord.state === 'killed') return;

      const session = await this.runtime.createOrForkSession({
        agentName: TINY_BUNNY_SWARM_AGENT_NAMES.coordinator,
        workspaceDir: input.workspaceDir,
        title: `Swarm: ${input.title}`,
        ...(input.model?.trim() ? { model: { model: input.model.trim() } } : {}),
        forkFromSessionId: input.sourceSessionId,
        roleMigration: input.sourceIsBunny ? 'coordinator-handoff' : 'none',
        appendUserText: `User started Swarm "${input.title}" with goal: ${input.goal}`,
        parentSessionId: input.sourceSessionId,
        purpose: 'swarm-coordinator',
      });

      this.store.bindMemberRuntimeSession(
        input.coordinatorMemberId,
        session.runtimeSessionId,
        session.effectiveModel,
      );
      this.emitSwarmUpdated(input.swarmId);
      this.scheduler.scheduleMember(input.swarmId, input.coordinatorMemberId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.store.updateMemberState(input.coordinatorMemberId, {
        state: 'stopped',
        stopReason: 'failure',
        activeTurnId: null,
        lastError: `Coordinator fork failed: ${msg}`,
      });
      this.emitSwarmUpdated(input.swarmId);
    }
  }

  /**
   * Adds one member, a sharded `tasks` group (`<name>-1..k`), or `n` homogeneous copies (`<name>-1..n`).
   * Workers may spawn helpers (`parent_member_id = callerMemberId`).
   */
  async addMembers(
    swarmId: string,
    input: SwarmAddMemberInput,
    callerMemberId?: string,
  ): Promise<SwarmAddMemberResult> {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    if (swarm.status !== 'active') {
      throw new HttpError(
        409,
        'SWARM_NOT_ACTIVE',
        `Cannot add members to Swarm "${swarmId}" because its status is "${swarm.status}".`,
      );
    }

    const brief = input.brief.trim();
    if (!brief) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Member brief must not be empty.');
    }

    if (input.tasks !== undefined && input.n !== undefined) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '"tasks" and "n" are mutually exclusive when adding members.',
      );
    }

    const callerMember = callerMemberId ? this.store.getMember(callerMemberId) : undefined;
    if (callerMemberId && (!callerMember || callerMember.swarmId !== swarmId || callerMember.state === 'killed')) {
      throw new HttpError(403, 'CALLER_NOT_ACTIVE_MEMBER', 'Caller is not an active member of this Swarm.');
    }

    const { role, defaultAccess } = normalizeRole(input.role);
    const access: SwarmWorkspaceAccess =
      role === TINY_BUNNY_SWARM_AGENT_NAMES.readonly ? 'read' : (input.access ?? defaultAccess);

    const workspaceKind: SwarmWorkspaceKind = input.workspace ?? 'inherit';
    if (workspaceKind === 'branch') {
      throw new HttpError(
        400,
        'WORKSPACE_BRANCH_UNSUPPORTED',
        'workspace="branch" isolated clones are not enabled in this milestone; use workspace="share" (Git worktree) or workspace="inherit".',
      );
    }
    if (workspaceKind !== 'inherit' && workspaceKind !== 'share') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Unsupported workspace kind "${String(workspaceKind)}". Use "inherit" or "share".`,
      );
    }

    // Build target spawn specs (single, tasks-sharded, or n-homogeneous).
    let groupId: string | undefined;
    const targets: Array<{ readonly name: string; readonly brief: string }> = [];
    if (input.tasks !== undefined) {
      if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
        throw new HttpError(400, 'VALIDATION_ERROR', '"tasks" must be a non-empty array of slice targets.');
      }
      const base = validateSwarmMemberName(input.name);
      groupId = base;
      const names = buildShardedMemberNames(base, input.tasks.length);
      for (let i = 0; i < names.length; i += 1) {
        const slice = String(input.tasks[i] ?? '').trim();
        if (!slice) {
          throw new HttpError(400, 'VALIDATION_ERROR', `tasks[${i}] must not be empty.`);
        }
        targets.push({
          name: names[i]!,
          brief: `${brief}\n\nAssigned slice (${i + 1}/${names.length}): ${slice}`,
        });
      }
    } else if (input.n !== undefined && input.n > 1) {
      const base = validateSwarmMemberName(input.name);
      groupId = base;
      const names = buildShardedMemberNames(base, input.n);
      for (const name of names) {
        targets.push({ name, brief });
      }
    } else {
      targets.push({
        name: validateSwarmMemberName(input.name),
        brief,
      });
    }

    // Check uniqueness upfront before creating any Git worktrees or sessions.
    for (const target of targets) {
      if (this.store.getMemberByName(swarmId, target.name)) {
        throw new HttpError(
          409,
          'MEMBER_NAME_EXISTS',
          `Swarm "${swarmId}" already has a member named "${target.name}".`,
        );
      }
    }

    // Resolve optional fork source member.
    let forkSourceMember: SwarmMemberRow | undefined;
    if (input.fork?.trim()) {
      const forkName = input.fork.trim().toLowerCase();
      forkSourceMember =
        forkName === 'coordinator'
          ? this.store.getMember(swarm.coordinatorMemberId)
          : this.store.getMemberByName(swarmId, forkName);
      if (!forkSourceMember || !forkSourceMember.runtimeSessionId) {
        throw new HttpError(
          400,
          'INVALID_FORK_SOURCE',
          `Fork source "${input.fork}" was not found or has no active runtime session in Swarm "${swarmId}".`,
        );
      }
    }

    const parentWorkspaceRow = callerMember
      ? this.store.getWorkspace(callerMember.workspaceId)
      : this.store.listWorkspaces(swarmId)[0];
    const parentWorkspacePath = parentWorkspaceRow?.path ?? swarm.rootWorkspacePath;

    const createdMemberIds: string[] = [];
    const authorName = callerMember?.name ?? 'user';

    for (const target of targets) {
      let workspaceId: string;
      let workspacePath: string;
      let createdShareWorktree:
        | { readonly id: string; readonly path: string; readonly baseRevision: string; readonly branch: string }
        | undefined;

      if (workspaceKind === 'share') {
        const worktree = this.workspaceManager.createShareWorktree({
          swarmId,
          memberName: target.name,
          sourcePath: parentWorkspacePath,
        });
        workspaceId = `sws-${randomUUID().slice(0, 10)}`;
        workspacePath = worktree.path;
        this.store.createWorkspace({
          id: workspaceId,
          swarmId,
          kind: 'share',
          path: worktree.path,
          sourceWorkspaceId: parentWorkspaceRow?.id,
          baseRevision: worktree.baseRevision,
          branch: worktree.branch,
          lifecycle: 'active',
        });
        createdShareWorktree = {
          id: workspaceId,
          path: worktree.path,
          baseRevision: worktree.baseRevision,
          branch: worktree.branch,
        };
      } else {
        workspaceId = parentWorkspaceRow?.id ?? this.store.listWorkspaces(swarmId)[0]!.id;
        workspacePath = parentWorkspacePath;
      }

      let session: Awaited<ReturnType<SwarmRuntimeAdapter['createOrForkSession']>>;
      let memberRow: SwarmMemberRow;
      try {
        session = await this.runtime.createOrForkSession({
          agentName: role,
          workspaceDir: workspacePath,
          title: `Swarm ${swarm.title}: ${target.name}`,
          ...(input.model?.trim() ? { model: { model: input.model.trim() } } : {}),
          ...(forkSourceMember?.runtimeSessionId
            ? {
                forkFromSessionId: forkSourceMember.runtimeSessionId,
                roleMigration: 'none',
                parentSessionId: forkSourceMember.runtimeSessionId,
              }
            : {}),
          purpose: role,
        });

        const memberId = `smem-${randomUUID().slice(0, 10)}`;
        memberRow = this.store.createMember({
          id: memberId,
          swarmId,
          name: target.name,
          role,
          brief: target.brief,
          parentMemberId: callerMember?.id ?? swarm.coordinatorMemberId,
          ...(groupId ? { groupId } : {}),
          runtimeSessionId: session.runtimeSessionId,
          model: session.effectiveModel,
          workspaceId,
          access,
        });
      } catch (spawnError) {
        // Roll back any freshly provisioned share worktree & workspace row so failed spawns never leak H:\Worktrees\swarm-*.
        if (createdShareWorktree) {
          try {
            this.store.deleteWorkspace(createdShareWorktree.id);
          } catch {
            // best-effort DB rollback
          }
          try {
            this.workspaceManager.cleanupShareWorktree({
              kind: 'share',
              path: createdShareWorktree.path,
              sourcePath: parentWorkspacePath,
              baseRevision: createdShareWorktree.baseRevision,
              branch: createdShareWorktree.branch,
              lifecycle: 'active',
              hasActiveOwner: false,
              force: true,
            });
          } catch {
            // best-effort worktree rollback
          }
        }
        throw spawnError;
      }

      const { message } = this.store.appendMessageWithDeliveries({
        swarmId,
        authorMemberId: callerMember?.id,
        authorName,
        kind: 'brief',
        mentions: [memberRow.name],
        body: `@${memberRow.name} ${target.brief}`,
        metadata: {
          briefForMemberId: memberRow.id,
          role,
          workspaceKind,
          workspacePath,
        },
        recipientMemberIds: [memberRow.id],
        deliveryMode: 'wake',
      });

      this.deps.onSwarmMessage(swarmId, message);
      createdMemberIds.push(memberRow.id);
    }

    this.emitSwarmUpdated(swarmId);
    for (const memberId of createdMemberIds) {
      this.scheduler.scheduleMember(swarmId, memberId);
    }

    const detail = this.getSwarmDetail(swarmId);
    const createdSet = new Set(createdMemberIds);
    return {
      swarm: detail,
      members: detail.members.filter((m) => createdSet.has(m.id)),
    };
  }

  postBoardMessage(
    swarmId: string,
    input: SwarmPostMessageInput,
    caller: BoardCaller = { kind: 'user' },
  ): SwarmMessage {
    return this.postBoardMessageInternal(swarmId, input, caller);
  }

  private postBoardMessageInternal(
    swarmId: string,
    input: {
      readonly text: string;
      readonly mentions?: readonly string[];
      readonly kind?: 'post' | 'decision' | 'system' | 'finish';
      readonly urgent?: boolean;
      readonly metadata?: Readonly<Record<string, unknown>>;
    },
    caller: BoardCaller,
  ): SwarmMessage {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    const body = input.text.trim();
    if (!body) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Board message text must not be empty.');
    }

    const authorType =
      caller.kind === 'member' ? caller.member.role : caller.kind;
    const mentions = extractMentions(body, input.mentions);
    assertBroadcastAllowed(mentions, authorType);

    const members = this.store.listMembers(swarmId);
    const authorMemberId = caller.kind === 'member' ? caller.member.id : undefined;
    const authorName = caller.kind === 'member' ? caller.member.name : caller.kind;

    const rawRecipients =
      swarm.status === 'active'
        ? resolveMentionRecipientIds({
            mentions,
            members,
            authorMemberId,
          })
        : [];

    // Check anti-ping-pong throttle before waking peers on rapid back-and-forth member posts.
    const recipientMemberIds: string[] = [];
    for (const recipientId of rawRecipients) {
      if (
        authorMemberId &&
        this.monitor.isPairThrottled(swarmId, authorMemberId, recipientId)
      ) {
        continue;
      }
      recipientMemberIds.push(recipientId);
    }

    const { message } = this.store.appendMessageWithDeliveries({
      swarmId,
      authorMemberId,
      authorName,
      kind: input.kind ?? 'post',
      mentions,
      body,
      metadata: input.metadata,
      recipientMemberIds,
      deliveryMode: input.urgent ? 'steer' : 'wake',
    });

    this.deps.onSwarmMessage(swarmId, message);
    this.emitSwarmUpdated(swarmId);

    // Evaluate ping-pong after appending so monitor can detect rapid alternating sequences.
    let throttledNow = false;
    if (caller.kind === 'member' && (input.kind ?? 'post') === 'post') {
      const recent = this.store.listMessages(swarmId, { limit: 16 });
      const evalRes = this.monitor.evaluatePingPongOnPost(swarmId, recent);
      throttledNow = evalRes.throttled;
    }

    if (swarm.status === 'active') {
      const allowManuallyStopped = caller.kind === 'user';
      const allowFailureRevive =
        caller.kind === 'user' ||
        (caller.kind === 'member' && caller.member.role === TINY_BUNNY_SWARM_AGENT_NAMES.coordinator);

      for (const recipientId of recipientMemberIds) {
        if (
          throttledNow &&
          authorMemberId &&
          this.monitor.isPairThrottled(swarmId, authorMemberId, recipientId)
        ) {
          continue;
        }
        this.scheduler.scheduleMember(swarmId, recipientId, {
          allowManuallyStopped,
          allowFailureRevive,
        });
      }
    }

    return message;
  }

  readBoardMessages(
    swarmId: string,
    options: { readonly after?: number; readonly limit?: number } = {},
  ): readonly SwarmMessage[] {
    if (!this.store.getSwarm(swarmId)) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    return this.store.listMessages(swarmId, {
      ...(options.after !== undefined ? { afterSeq: options.after } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
  }

  private requireMember(swarmId: string, memberIdOrName: string): SwarmMemberRow {
    const byId = this.store.getMember(memberIdOrName);
    if (byId && byId.swarmId === swarmId) return byId;
    const byName = this.store.getMemberByName(swarmId, memberIdOrName);
    if (byName && byName.swarmId === swarmId) return byName;
    throw new HttpError(
      404,
      'MEMBER_NOT_FOUND',
      `Member "${memberIdOrName}" was not found in Swarm "${swarmId}".`,
    );
  }

  private assertCanManageTarget(
    swarm: SwarmRow,
    target: SwarmMemberRow,
    callerMemberId: string | undefined,
    action: 'model' | 'stop' | 'kill',
  ): void {
    if (!callerMemberId) {
      // Trusted User / HTTP API caller.
      if (action === 'kill' && target.id === swarm.coordinatorMemberId) {
        throw new HttpError(
          400,
          'CANNOT_KILL_COORDINATOR',
          'Cannot kill the Swarm Coordinator directly; use finish to end the Swarm.',
        );
      }
      return;
    }

    const caller = this.store.getMember(callerMemberId);
    if (!caller || caller.swarmId !== swarm.id || caller.state === 'killed') {
      throw new HttpError(403, 'CALLER_NOT_ACTIVE_MEMBER', 'Caller is not an active Swarm member.');
    }

    if (action === 'kill' && target.id === swarm.coordinatorMemberId) {
      throw new HttpError(
        403,
        'CANNOT_KILL_COORDINATOR',
        'Cannot kill the Swarm Coordinator; call finish instead.',
      );
    }

    if (caller.id === swarm.coordinatorMemberId) {
      return;
    }

    if (action === 'model' && caller.id === target.id) {
      return;
    }

    if (target.parentMemberId === caller.id) {
      return;
    }

    throw new HttpError(
      403,
      'OWNERSHIP_VIOLATION',
      `Member "${caller.name}" cannot perform "${action}" on "${target.name}": workers may only manage helpers they spawned.`,
    );
  }

  async getMemberMessages(swarmId: string, memberId: string): Promise<readonly SwarmMemberMessage[]> {
    const member = this.requireMember(swarmId, memberId);
    return this.runtime.readMemberMessages(member.runtimeSessionId);
  }

  async chatMember(
    swarmId: string,
    memberId: string,
    input: SwarmMemberChatInput,
  ): Promise<SwarmMember> {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    if (swarm.status !== 'active') {
      throw new HttpError(409, 'SWARM_NOT_ACTIVE', `Swarm "${swarmId}" is already ${swarm.status}.`);
    }
    const member = this.requireMember(swarmId, memberId);
    if (member.state === 'killed') {
      throw new HttpError(409, 'MEMBER_KILLED', `Member "${member.name}" has been killed.`);
    }
    const text = input.text.trim();
    if (!text) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Chat message text must not be empty.');
    }

    const body = text.startsWith(`@${member.name}`) ? text : `@${member.name} ${text}`;
    this.postBoardMessageInternal(
      swarmId,
      {
        text: body,
        mentions: [member.name],
        kind: 'post',
        urgent: input.urgent,
        metadata: { directUserChat: true, targetMemberId: member.id },
      },
      { kind: 'user' },
    );

    const detail = this.getSwarmDetail(swarmId);
    return detail.members.find((m) => m.id === member.id)!;
  }

  async switchMemberModel(
    swarmId: string,
    memberIdOrName: string,
    input: SwarmMemberModelInput,
    callerMemberId?: string,
  ): Promise<SwarmMemberModelResult> {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    const target = this.requireMember(swarmId, memberIdOrName);
    this.assertCanManageTarget(swarm, target, callerMemberId, 'model');

    if (target.state === 'killed') {
      throw new HttpError(409, 'MEMBER_KILLED', `Cannot switch model on killed member "${target.name}".`);
    }
    const isSelf = callerMemberId === target.id;
    if (target.state === 'working' && !isSelf) {
      throw new HttpError(
        409,
        'MEMBER_BUSY',
        `Member "${target.name}" is currently working; wait until it is waiting or stopped before switching its model.`,
      );
    }
    if (!target.runtimeSessionId) {
      throw new HttpError(
        409,
        'MEMBER_SESSION_NOT_READY',
        `Member "${target.name}" does not have a bound runtime session yet.`,
      );
    }

    const spec: SwarmModelSpecInput = {
      ...(input.model ? { model: input.model } : {}),
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.variant !== undefined ? { variant: input.variant } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
    };

    const verified = await this.runtime.selectAndVerifySessionModel(target.runtimeSessionId, spec);
    this.store.updateMemberModel(target.id, verified.effectiveModel);
    this.emitSwarmUpdated(swarmId);

    const detail = this.getSwarmDetail(swarmId);
    return {
      member: detail.members.find((m) => m.id === target.id)!,
      effectiveModel: verified.effectiveModel,
    };
  }

  async stopMember(
    swarmId: string,
    memberIdOrName: string,
    callerMemberId?: string,
  ): Promise<SwarmMember> {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    const target = this.requireMember(swarmId, memberIdOrName);
    this.assertCanManageTarget(swarm, target, callerMemberId, 'stop');
    await this.scheduler.stopMember(swarmId, target.id);
    const detail = this.getSwarmDetail(swarmId);
    return detail.members.find((m) => m.id === target.id)!;
  }

  async killMember(
    swarmId: string,
    memberIdOrName: string,
    callerMemberId?: string,
  ): Promise<SwarmDetail> {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    const target = this.requireMember(swarmId, memberIdOrName);
    this.assertCanManageTarget(swarm, target, callerMemberId, 'kill');
    if (target.runtimeSessionId) {
      this.revokedRuntimeSessionIds.add(target.runtimeSessionId);
    }

    await this.scheduler.killMember(swarmId, target.id);

    // Kill is strictly decoupled from destructive worktree deletion:
    // mark orphaned `share` worktrees as `retained` so uncommitted/unmerged code is never lost!
    const ws = this.store.getWorkspace(target.workspaceId);
    if (ws && ws.kind === 'share' && ws.lifecycle === 'active') {
      const remainingOwners = this.store.countActiveOwnersForWorkspace(ws.id);
      if (remainingOwners === 0) {
        this.store.updateWorkspaceLifecycle(ws.id, 'retained');
      }
    }

    this.emitSwarmUpdated(swarmId);
    return this.getSwarmDetail(swarmId);
  }

  updateSwarmTitle(swarmId: string, title: string, callerMemberId?: string): SwarmDetail {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    if (callerMemberId && callerMemberId !== swarm.coordinatorMemberId) {
      throw new HttpError(
        403,
        'COORDINATOR_ONLY',
        'Only the Swarm Coordinator or User may rename the Swarm title.',
      );
    }
    const trimmed = title.trim();
    if (!trimmed) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Swarm title must not be empty.');
    }
    this.store.updateSwarmTitle(swarmId, trimmed.slice(0, 120));
    this.emitSwarmUpdated(swarmId);
    return this.getSwarmDetail(swarmId);
  }

  async finishSwarm(
    swarmId: string,
    input: SwarmFinishInput = {},
    callerMemberId?: string,
  ): Promise<SwarmDetail> {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    if (callerMemberId && callerMemberId !== swarm.coordinatorMemberId) {
      throw new HttpError(
        403,
        'COORDINATOR_ONLY',
        'Only the Swarm Coordinator or User may finish the Swarm.',
      );
    }

    const summary = input.summary?.trim() || `Swarm "${swarm.title}" finished.`;
    const deliverables = (input.deliverables ?? [])
      .map((item) => item.trim())
      .filter(Boolean);

    if (swarm.status !== 'finished') {
      this.store.finishSwarm(swarmId, summary);

      // Cancel pending deliveries and stop any non-caller active member turns cleanly (never deleting worktrees).
      const members = this.store.listMembers(swarmId);
      for (const member of members) {
        this.store.cancelDeliveriesForMember(member.id);
      }
      for (const member of members) {
        if (member.id === callerMemberId) continue;
        if (member.state === 'working' || this.scheduler.isMemberRunning(member.id)) {
          await this.scheduler.stopMember(swarmId, member.id);
        }
      }

      const authorMember = callerMemberId ? this.store.getMember(callerMemberId) : undefined;
      const bodyParts = [summary];
      if (deliverables.length > 0) {
        bodyParts.push(`Deliverables:\n${deliverables.map((d) => `- ${d}`).join('\n')}`);
      }
      const { message } = this.store.appendMessageWithDeliveries({
        swarmId,
        authorMemberId: authorMember?.id,
        authorName: authorMember?.name ?? 'user',
        kind: 'finish',
        mentions: [],
        body: bodyParts.join('\n\n'),
        metadata: { deliverables },
        recipientMemberIds: [],
        deliveryMode: 'wake',
      });

      this.deps.onSwarmMessage(swarmId, message);
      this.emitSwarmUpdated(swarmId);

      const detail = this.getSwarmDetail(swarmId);
      this.deps.onSwarmFinished?.({ swarm: detail, summary, deliverables });
      return detail;
    }

    return this.getSwarmDetail(swarmId);
  }

  cleanupWorkspace(
    swarmId: string,
    workspaceId: string,
    input: SwarmWorkspaceCleanupInput = {},
  ): SwarmWorkspaceCleanupResult {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) {
      throw new HttpError(404, 'SWARM_NOT_FOUND', `Swarm "${swarmId}" was not found.`);
    }
    const ws = this.store.getWorkspace(workspaceId);
    if (!ws || ws.swarmId !== swarmId) {
      throw new HttpError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${workspaceId}" was not found in Swarm "${swarmId}".`,
      );
    }
    const sourceWs = ws.sourceWorkspaceId ? this.store.getWorkspace(ws.sourceWorkspaceId) : undefined;
    const hasActiveOwner = this.store.countActiveOwnersForWorkspace(ws.id) > 0;

    const result = this.workspaceManager.cleanupShareWorktree({
      kind: ws.kind,
      path: ws.path,
      sourcePath: sourceWs?.path ?? swarm.rootWorkspacePath,
      baseRevision: ws.baseRevision,
      branch: ws.branch,
      lifecycle: ws.lifecycle,
      hasActiveOwner,
      force: input.force,
    });

    const updated = this.store.updateWorkspaceLifecycle(ws.id, result.lifecycle)!;
    this.emitSwarmUpdated(swarmId);
    return {
      workspace: this.projectWorkspace(updated),
      removed: result.removed,
    };
  }

  /** Trusted dispatcher for the U7 `swarm` host tool. Identity ALWAYS derives from `sessionId`. */
  async executeSwarmTool(
    sessionId: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const action = typeof rawInput.action === 'string' ? rawInput.action.trim() : '';
    const caller = this.store.findMemberByRuntimeSessionId(sessionId);

    if (action === 'start') {
      if (caller) {
        throw new HttpError(
          409,
          'ALREADY_IN_SWARM',
          `This session is already part of active Swarm "${caller.swarmId}" as "${caller.name}". Use add/status/finish instead.`,
        );
      }
      if (
        this.revokedRuntimeSessionIds.has(sessionId) ||
        this.store.findMemberByRuntimeSessionId(sessionId, { includeKilled: true })
      ) {
        throw new HttpError(
          403,
          'SESSION_REVOKED',
          `Session "${sessionId}" belongs to a revoked/killed Swarm member and cannot start a Swarm.`,
        );
      }
      const sourceInfo = await this.deps.resolveSourceSession({ sourceSessionId: sessionId });
      if (!sourceInfo || !this.isSessionEligibleToStartSwarm(sessionId, sourceInfo.agentName)) {
        throw new HttpError(
          403,
          'START_NOT_ELIGIBLE',
          `Session "${sessionId}" is not eligible to call swarm(action="start").`,
        );
      }
      const goal = typeof rawInput.goal === 'string' ? rawInput.goal : '';
      const title = typeof rawInput.title === 'string' ? rawInput.title : undefined;
      const coordinatorMode =
        rawInput.coordinatorMode === 'attach' || rawInput.coordinatorMode === 'fork'
          ? rawInput.coordinatorMode
          : undefined;
      const workspacePath =
        typeof rawInput.workspacePath === 'string' ? rawInput.workspacePath : undefined;
      const model = typeof rawInput.model === 'string' ? rawInput.model : undefined;

      const detail = await this.startSwarm(
        {
          goal,
          ...(title ? { title } : {}),
          ...(coordinatorMode ? { coordinatorMode } : {}),
          ...(workspacePath ? { workspacePath } : {}),
          ...(model ? { model } : {}),
        },
        { invokedFromToolSessionId: sessionId },
      );

      return {
        action: 'start',
        swarmId: detail.id,
        title: detail.title,
        status: detail.status,
        coordinatorMemberId: detail.coordinatorMemberId,
        coordinatorMode: detail.coordinatorMode,
        message: `Swarm "${detail.title}" (${detail.id}) launched. The dedicated Swarm Coordinator is taking over in the background while you stay available to the user.`,
      };
    }

    if (!caller) {
      throw new HttpError(
        403,
        'NOT_A_SWARM_MEMBER',
        `Session "${sessionId}" is not an active Swarm member. Call swarm(action="start", goal="...") first.`,
      );
    }

    const swarmId = caller.swarmId;

    switch (action) {
      case 'status': {
        const detail = this.getSwarmDetail(swarmId);
        return {
          action: 'status',
          swarmId: detail.id,
          title: detail.title,
          goal: detail.goal,
          status: detail.status,
          lastSeq: detail.lastSeq,
          pendingApprovals: detail.pendingApprovals,
          pendingDeliveryCount: detail.pendingDeliveryCount,
          members: detail.members.map((m) => ({
            id: m.id,
            name: m.name,
            role: m.role,
            state: m.state,
            stopReason: m.stopReason,
            model: m.model,
            workspaceKind: m.workspaceKind,
            workspacePath: m.workspacePath,
            workspaceBranch: m.workspaceBranch,
            queuedDeliveries: m.queuedDeliveries,
            pendingApprovals: m.pendingApprovals,
            parentMemberId: m.parentMemberId,
          })),
        };
      }
      case 'add': {
        const name = typeof rawInput.name === 'string' ? rawInput.name : '';
        const brief = typeof rawInput.brief === 'string' ? rawInput.brief : '';
        const tasks = Array.isArray(rawInput.tasks)
          ? rawInput.tasks.map((t) => String(t))
          : undefined;
        const n = typeof rawInput.n === 'number' ? rawInput.n : undefined;
        const added = await this.addMembers(
          swarmId,
          {
            name,
            brief,
            ...(typeof rawInput.role === 'string'
              ? { role: rawInput.role as SwarmAddMemberInput['role'] }
              : {}),
            ...(typeof rawInput.fork === 'string' ? { fork: rawInput.fork } : {}),
            ...(typeof rawInput.workspace === 'string'
              ? { workspace: rawInput.workspace as SwarmWorkspaceKind }
              : {}),
            ...(typeof rawInput.access === 'string'
              ? { access: rawInput.access as SwarmWorkspaceAccess }
              : {}),
            ...(typeof rawInput.model === 'string' ? { model: rawInput.model } : {}),
            ...(tasks !== undefined ? { tasks } : {}),
            ...(n !== undefined ? { n } : {}),
          },
          caller.id,
        );
        return {
          action: 'add',
          swarmId,
          members: added.members.map((m) => ({
            id: m.id,
            name: m.name,
            role: m.role,
            workspaceKind: m.workspaceKind,
            workspacePath: m.workspacePath,
            workspaceBranch: m.workspaceBranch,
            model: m.model,
          })),
        };
      }
      case 'model': {
        const targetRef =
          (typeof rawInput.member === 'string' && rawInput.member.trim()) ||
          (typeof rawInput.name === 'string' && rawInput.name.trim()) ||
          caller.id;
        const res = await this.switchMemberModel(
          swarmId,
          targetRef,
          {
            ...(typeof rawInput.model === 'string' ? { model: rawInput.model } : {}),
            ...(typeof rawInput.providerId === 'string' ? { providerId: rawInput.providerId } : {}),
            ...(typeof rawInput.modelId === 'string' ? { modelId: rawInput.modelId } : {}),
            ...(typeof rawInput.variant === 'string' ? { variant: rawInput.variant } : {}),
            ...(typeof rawInput.effort === 'string' ? { effort: rawInput.effort } : {}),
          },
          caller.id,
        );
        return {
          action: 'model',
          member: res.member.name,
          effectiveModel: res.effectiveModel,
        };
      }
      case 'stop': {
        const targetRef =
          (typeof rawInput.member === 'string' && rawInput.member.trim()) ||
          (typeof rawInput.name === 'string' && rawInput.name.trim()) ||
          '';
        if (!targetRef) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'action="stop" requires "member" (or "name").');
        }
        const stopped = await this.stopMember(swarmId, targetRef, caller.id);
        return {
          action: 'stop',
          member: stopped.name,
          state: stopped.state,
          stopReason: stopped.stopReason,
        };
      }
      case 'kill': {
        const targetRef =
          (typeof rawInput.member === 'string' && rawInput.member.trim()) ||
          (typeof rawInput.name === 'string' && rawInput.name.trim()) ||
          '';
        if (!targetRef) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'action="kill" requires "member" (or "name").');
        }
        const detail = await this.killMember(swarmId, targetRef, caller.id);
        const killed = detail.members.find(
          (m) => m.name === targetRef.toLowerCase() || m.id === targetRef,
        );
        return {
          action: 'kill',
          member: killed?.name ?? targetRef,
          state: killed?.state ?? 'killed',
          workspaceLifecycle: killed?.workspaceLifecycle,
        };
      }
      case 'title': {
        const title = typeof rawInput.title === 'string' ? rawInput.title : '';
        const updated = this.updateSwarmTitle(swarmId, title, caller.id);
        return { action: 'title', swarmId, title: updated.title };
      }
      case 'finish': {
        const summary = typeof rawInput.summary === 'string' ? rawInput.summary : undefined;
        const deliverables = Array.isArray(rawInput.deliverables)
          ? rawInput.deliverables.map((d) => String(d))
          : undefined;
        const finished = await this.finishSwarm(
          swarmId,
          {
            ...(summary ? { summary } : {}),
            ...(deliverables ? { deliverables } : {}),
          },
          caller.id,
        );
        return {
          action: 'finish',
          swarmId,
          status: finished.status,
          summary: finished.summary,
        };
      }
      default:
        throw new HttpError(400, 'VALIDATION_ERROR', `Unsupported swarm action "${action}".`);
    }
  }

  /** Trusted dispatcher for the U7 `board` host tool. Sender ALWAYS derives from `sessionId`. */
  async executeBoardTool(
    sessionId: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const caller = this.store.findMemberByRuntimeSessionId(sessionId);
    if (!caller) {
      throw new HttpError(
        403,
        'NOT_A_SWARM_MEMBER',
        `Session "${sessionId}" is not an active Swarm member.`,
      );
    }

    const action = typeof rawInput.action === 'string' ? rawInput.action.trim() : '';
    if (action === 'read') {
      const after = typeof rawInput.after === 'number' ? rawInput.after : undefined;
      const limit = typeof rawInput.limit === 'number' ? rawInput.limit : 20;
      const messages = this.readBoardMessages(caller.swarmId, { after, limit });
      return {
        action: 'read',
        swarmId: caller.swarmId,
        head: this.store.getLastMessageSeq(caller.swarmId),
        messages: messages.map((m) => ({
          seq: m.seq,
          author: m.authorName,
          kind: m.kind,
          mentions: m.mentions,
          body: m.body,
          createdAt: m.createdAt,
        })),
      };
    }

    if (action === 'post') {
      const text = typeof rawInput.text === 'string' ? rawInput.text : '';
      const mentions = Array.isArray(rawInput.mentions)
        ? rawInput.mentions.map((m) => String(m))
        : undefined;
      const kind = rawInput.kind === 'decision' ? 'decision' : 'post';
      const urgent = rawInput.urgent === true;
      const msg = this.postBoardMessage(
        caller.swarmId,
        {
          text,
          ...(mentions ? { mentions } : {}),
          kind,
          urgent,
        },
        { kind: 'member', member: caller },
      );
      return {
        action: 'post',
        swarmId: caller.swarmId,
        seq: msg.seq,
        author: msg.authorName,
        mentions: msg.mentions,
      };
    }

    throw new HttpError(400, 'VALIDATION_ERROR', `Unsupported board action "${action}".`);
  }

  async waitForIdle(swarmId?: string, timeoutMs = 30_000): Promise<void> {
    if (this.pendingPhaseTwoLaunches.size > 0) {
      await Promise.allSettled([...this.pendingPhaseTwoLaunches]);
    }
    if (swarmId) {
      await this.scheduler.waitForSwarmIdle(swarmId, timeoutMs);
      return;
    }
    for (const swarm of this.store.listSwarms()) {
      await this.scheduler.waitForSwarmIdle(swarm.id, timeoutMs);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeAbortController.abort();
    this.monitor.stop();
    await Promise.allSettled([...this.pendingPhaseTwoLaunches]);
    await this.scheduler.close();
    this.store.close();
  }
}
