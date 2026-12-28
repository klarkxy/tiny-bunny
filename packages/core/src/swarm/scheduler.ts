import { randomUUID } from 'node:crypto';

import type { SwarmMessage } from '@tiny-bunny/shared-contract';

import { formatDeliveriesInboxPrompt } from './board.js';
import type { SwarmDeliveryRow, SwarmMemberRow, SwarmRow, SwarmStore } from './store.js';

export interface SwarmTurnExecutionResult {
  readonly ok: boolean;
  readonly aborted?: boolean;
  readonly assistantText?: string;
  readonly error?: string;
}

export interface SwarmSteerAttemptResult {
  readonly steered: boolean;
  readonly upstreamQueueItemId?: string;
}

export interface SwarmSchedulerCallbacks {
  runMemberTurn(input: {
    readonly swarm: SwarmRow;
    readonly member: SwarmMemberRow;
    readonly turnId: string;
    readonly prompt: string;
    readonly messages: readonly SwarmMessage[];
    readonly signal: AbortSignal;
  }): Promise<SwarmTurnExecutionResult>;
  trySteerMemberTurn(input: {
    readonly swarm: SwarmRow;
    readonly member: SwarmMemberRow;
    readonly delivery: SwarmDeliveryRow;
    readonly message: SwarmMessage;
  }): Promise<SwarmSteerAttemptResult>;
  abortMemberRuntimeSession(runtimeSessionId: string): Promise<void>;
  onSwarmUpdated(swarmId: string): void;
  onMemberTurnFailed(input: {
    readonly swarmId: string;
    readonly member: SwarmMemberRow;
    readonly error: string;
  }): void;
}

interface ActiveTurnHandle {
  readonly turnId: string;
  readonly generation: number;
  readonly runtimeSessionId?: string;
  readonly abortController: AbortController;
  readonly promise: Promise<void>;
}

const DELIVERY_LEASE_MS = 5 * 60_000;
const CLOSE_DRAIN_TIMEOUT_MS = 3_000;

/**
 * Reliable Inbox Scheduler:
 * - SQLite `deliveries` is the sole logical queue truth.
 * - Coalesces pending deliveries into one structured prompt whenever a member is idle (`waiting`)
 *   or revivable (`stopped` with `stop_reason = 'restart'`).
 * - Never auto-revives a `stopped (manual)` member from model `@mentions` — only explicit user
 *   interaction (`allowManuallyStopped: true`) wakes a manually stopped member.
 * - Attempts non-destructive steer when an `urgent` (`mode = 'steer'`) delivery arrives for a
 *   `working` member, falling back cleanly to Core Inbox drain when the turn finishes.
 */
export class SwarmScheduler {
  private readonly store: SwarmStore;
  private readonly callbacks: SwarmSchedulerCallbacks;
  private readonly activeTurns = new Map<string, ActiveTurnHandle>();
  private readonly memberLocks = new Map<string, Promise<void>>();
  private closed = false;

  constructor(store: SwarmStore, callbacks: SwarmSchedulerCallbacks) {
    this.store = store;
    this.callbacks = callbacks;
  }

  isMemberRunning(memberId: string): boolean {
    return this.activeTurns.has(memberId);
  }

  private async withMemberLock<T>(memberId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.memberLocks.get(memberId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    this.memberLocks.set(memberId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.memberLocks.get(memberId) === tail) {
        this.memberLocks.delete(memberId);
      }
    }
  }

  /**
   * Schedules delivery drain (or steer) for a target member. Safe to call repeatedly.
   */
  scheduleMember(
    swarmId: string,
    memberId: string,
    options: { readonly allowManuallyStopped?: boolean; readonly allowFailureRevive?: boolean } = {},
  ): void {
    if (this.closed) return;
    void this.dispatchMember(swarmId, memberId, options).catch(() => undefined);
  }

  async dispatchMember(
    swarmId: string,
    memberId: string,
    options: { readonly allowManuallyStopped?: boolean; readonly allowFailureRevive?: boolean } = {},
  ): Promise<void> {
    if (this.closed) return;

    await this.withMemberLock(memberId, async () => {
      if (this.closed) return;
      const swarm = this.store.getSwarm(swarmId);
      if (!swarm || swarm.status !== 'active') return;
      const member = this.store.getMember(memberId);
      if (!member) return;

      if (member.state === 'killed') {
        this.store.cancelDeliveriesForMember(memberId);
        return;
      }

      if (!member.runtimeSessionId) {
        // Member session is still being created/forked (e.g. Phase-1 mid-turn Bunny fork); keep deliveries pending.
        return;
      }

      if (
        member.state === 'stopped' &&
        member.stopReason === 'manual' &&
        !options.allowManuallyStopped
      ) {
        // Never auto-revive a manually stopped member from another agent's @mention.
        return;
      }

      if (
        member.state === 'stopped' &&
        member.stopReason === 'failure' &&
        !options.allowFailureRevive
      ) {
        return;
      }

      if (this.activeTurns.has(memberId) || member.state === 'working') {
        // Member is currently running a turn: try urgent steer deliveries if any, keep normal deliveries queued in Inbox.
        const pending = this.store.listPendingDeliveriesForMember(memberId);
        const steerCandidates = pending.filter((d) => d.mode === 'steer');
        for (const del of steerCandidates) {
          const msg = this.store.getMessageById(del.messageId);
          if (!msg) continue;
          const steerRes = await this.callbacks
            .trySteerMemberTurn({ swarm, member, delivery: del, message: msg })
            .catch(() => ({ steered: false as const }));
          if (steerRes.steered) {
            this.store.markDeliveriesState([del.id], 'completed', {
              ...(steerRes.upstreamQueueItemId
                ? { upstreamQueueItemId: steerRes.upstreamQueueItemId }
                : {}),
            });
            this.callbacks.onSwarmUpdated(swarmId);
          }
        }
        return;
      }

      const turnId = `sturn-${randomUUID().slice(0, 10)}`;
      const claimed = this.store.claimPendingDeliveriesForTurn({
        memberId,
        turnId,
        leaseUntilMs: Date.now() + DELIVERY_LEASE_MS,
        allowManuallyStopped: options.allowManuallyStopped,
      });

      if (!claimed.member || claimed.deliveries.length === 0 || claimed.messages.length === 0) {
        return;
      }

      const activeMember = claimed.member;
      const claimedDeliveryIds = claimed.deliveries.map((d) => d.id);
      const prompt = formatDeliveriesInboxPrompt({
        memberName: activeMember.name,
        messages: claimed.messages,
      });

      const abortController = new AbortController();
      this.callbacks.onSwarmUpdated(swarmId);

      const turnPromise = (async () => {
        try {
          const result = await this.callbacks.runMemberTurn({
            swarm,
            member: activeMember,
            turnId,
            prompt,
            messages: claimed.messages,
            signal: abortController.signal,
          });

          const latest = this.store.getMember(memberId);
          const staleGeneration = !latest || latest.generation !== activeMember.generation;

          if (result.aborted || abortController.signal.aborted || staleGeneration) {
            if (latest?.state === 'killed') {
              this.store.markDeliveriesState(claimedDeliveryIds, 'canceled');
            } else {
              this.store.markDeliveriesState(claimedDeliveryIds, 'canceled');
            }
            return;
          }

          if (!result.ok) {
            const errMsg = result.error || 'Member turn failed.';
            this.store.markDeliveriesState(claimedDeliveryIds, 'failed');
            this.store.updateMemberState(memberId, {
              state: 'stopped',
              stopReason: 'failure',
              activeTurnId: null,
              lastError: errMsg,
            });
            this.callbacks.onSwarmUpdated(swarmId);
            this.callbacks.onMemberTurnFailed({
              swarmId,
              member: this.store.getMember(memberId) ?? activeMember,
              error: errMsg,
            });
            return;
          }

          this.store.markDeliveriesState(claimedDeliveryIds, 'completed');
          const afterTurn = this.store.getMember(memberId);
          if (
            afterTurn &&
            afterTurn.state === 'working' &&
            afterTurn.activeTurnId === turnId
          ) {
            this.store.updateMemberState(memberId, {
              state: 'waiting',
              stopReason: null,
              activeTurnId: null,
              lastError: null,
            });
            this.callbacks.onSwarmUpdated(swarmId);
          }
        } catch (error) {
          const latest = this.store.getMember(memberId);
          if (abortController.signal.aborted || latest?.state === 'killed') {
            this.store.markDeliveriesState(claimedDeliveryIds, 'canceled');
            return;
          }
          const errMsg = error instanceof Error ? error.message : String(error);
          this.store.markDeliveriesState(claimedDeliveryIds, 'failed');
          this.store.updateMemberState(memberId, {
            state: 'stopped',
            stopReason: 'failure',
            activeTurnId: null,
            lastError: errMsg,
          });
          this.callbacks.onSwarmUpdated(swarmId);
          this.callbacks.onMemberTurnFailed({
            swarmId,
            member: this.store.getMember(memberId) ?? activeMember,
            error: errMsg,
          });
        } finally {
          const current = this.activeTurns.get(memberId);
          if (current?.turnId === turnId) {
            this.activeTurns.delete(memberId);
          }
          // Drain any new deliveries that arrived in Core's Inbox while this member was working.
          const post = this.store.getMember(memberId);
          const postSwarm = this.store.getSwarm(swarmId);
          if (
            !this.closed &&
            postSwarm?.status === 'active' &&
            post &&
            post.state === 'waiting' &&
            this.store.listPendingDeliveriesForMember(memberId).length > 0
          ) {
            this.scheduleMember(swarmId, memberId);
          }
        }
      })();

      this.activeTurns.set(memberId, {
        turnId,
        generation: activeMember.generation,
        ...(activeMember.runtimeSessionId
          ? { runtimeSessionId: activeMember.runtimeSessionId }
          : {}),
        abortController,
        promise: turnPromise,
      });
    });
  }

  /**
   * Stops an active member turn cleanly and marks `state = 'stopped', stop_reason = 'manual'`.
   * Increments generation so late stream completions cannot overwrite the stopped state.
   */
  async stopMember(swarmId: string, memberId: string): Promise<SwarmMemberRow | undefined> {
    return this.withMemberLock(memberId, async () => {
      const member = this.store.getMember(memberId);
      if (!member || member.swarmId !== swarmId) return undefined;
      if (member.state === 'killed') return member;

      const active = this.activeTurns.get(memberId);
      if (active) {
        active.abortController.abort();
      }
      if (member.runtimeSessionId) {
        await this.callbacks.abortMemberRuntimeSession(member.runtimeSessionId).catch(() => undefined);
      }

      const updated = this.store.updateMemberState(memberId, {
        state: 'stopped',
        stopReason: 'manual',
        activeTurnId: null,
        incrementGeneration: true,
      });
      if (active) {
        await active.promise.catch(() => undefined);
      }
      this.callbacks.onSwarmUpdated(swarmId);
      return updated;
    });
  }

  /**
   * Permanently terminates a member, cancels pending deliveries, aborts any active turn,
   * and revokes its runtime session binding (decoupled from workspace deletion!).
   */
  async killMember(swarmId: string, memberId: string): Promise<SwarmMemberRow | undefined> {
    return this.withMemberLock(memberId, async () => {
      const member = this.store.getMember(memberId);
      if (!member || member.swarmId !== swarmId) return undefined;
      if (member.state === 'killed') return member;

      const active = this.activeTurns.get(memberId);
      if (active) {
        active.abortController.abort();
      }
      const runtimeSessionId = member.runtimeSessionId;
      if (runtimeSessionId) {
        await this.callbacks.abortMemberRuntimeSession(runtimeSessionId).catch(() => undefined);
      }

      this.store.cancelDeliveriesForMember(memberId);
      const updated = this.store.updateMemberState(memberId, {
        state: 'killed',
        stopReason: 'manual',
        activeTurnId: null,
        incrementGeneration: true,
        revokeRuntimeSession: true,
      });
      if (active) {
        await active.promise.catch(() => undefined);
      }
      this.callbacks.onSwarmUpdated(swarmId);
      return updated;
    });
  }

  async waitForSwarmIdle(swarmId: string, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const members = this.store.listMembers(swarmId);
      const running = members
        .map((m) => this.activeTurns.get(m.id)?.promise)
        .filter((p): p is Promise<void> => Boolean(p));
      if (running.length === 0) {
        // Also check if any idle revivable member still has pending deliveries ready to run.
        const hasRunnablePending = members.some((m) => {
          if (m.state === 'killed') return false;
          if (m.state === 'stopped' && (m.stopReason === 'manual' || m.stopReason === 'failure')) {
            return false;
          }
          return this.store.listPendingDeliveriesForMember(m.id).length > 0;
        });
        if (!hasRunnablePending) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
        continue;
      }
      await Promise.race([
        Promise.allSettled(running),
        new Promise((resolve) => setTimeout(resolve, 100)),
      ]);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const handles = [...this.activeTurns.values()];
    const abortCalls: Promise<void>[] = [];
    for (const handle of handles) {
      handle.abortController.abort();
      if (handle.runtimeSessionId) {
        abortCalls.push(
          this.callbacks.abortMemberRuntimeSession(handle.runtimeSessionId).catch(() => undefined),
        );
      }
    }
    if (abortCalls.length > 0) {
      await Promise.allSettled(abortCalls);
    }
    if (handles.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(handles.map((h) => h.promise)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, CLOSE_DRAIN_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    this.activeTurns.clear();
  }
}
