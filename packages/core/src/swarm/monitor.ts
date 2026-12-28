import type { SwarmMessage } from '@tiny-bunny/shared-contract';

import type { SwarmScheduler } from './scheduler.js';
import type { SwarmStore } from './store.js';

export interface SwarmMonitorOptions {
  /** Periodic check interval in ms (default: 5_000; 0 disables background timer). */
  readonly intervalMs?: number;
  /** Quiet duration after last activity before waking Coordinator once for an all-idle active swarm (default: 30_000). */
  readonly stallQuietWindowMs?: number;
  /** Time window in which rapid alternating posts between two members trigger anti-ping-pong throttle (default: 60_000). */
  readonly pingPongWindowMs?: number;
  /** Minimum alternating exchanges between the same pair to trigger anti-ping-pong throttle (default: 6). */
  readonly pingPongThreshold?: number;
  /** Throttle cooldown duration per member pair in ms (default: 60_000). */
  readonly pingPongCooldownMs?: number;
  readonly nowMs?: () => number;
}

export interface SwarmMonitorHooks {
  getPendingApprovalCount(swarmId: string): number;
  postSystemNotice(input: {
    readonly swarmId: string;
    readonly mentionNames: readonly string[];
    readonly body: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): void;
}

export interface SwarmMonitorTickReport {
  readonly nudgedPendingMembers: number;
  readonly stallWakeups: number;
  readonly pingPongAlerts: number;
}

function pairKey(swarmId: string, a: string, b: string): string {
  return a < b ? `${swarmId}::${a}::${b}` : `${swarmId}::${b}::${a}`;
}

/**
 * Minimal deterministic Swarm Monitor (zero LLM calls, zero heavy ticket/workflow state machine):
 * 1. Nudges idle (`waiting` / `stopped(restart)`) targets that have pending deliveries in Core Inbox.
 * 2. Detects all-idle stalls in active swarms after a quiet window and wakes Coordinator ONCE per seq.
 * 3. Detects rapid zero-progress ping-pong exchanges between two members, throttles that pair,
 *    and alerts Coordinator once.
 */
export class SwarmMonitor {
  private readonly store: SwarmStore;
  private readonly scheduler: SwarmScheduler;
  private readonly hooks: SwarmMonitorHooks;
  private readonly intervalMs: number;
  private readonly stallQuietWindowMs: number;
  private readonly pingPongWindowMs: number;
  private readonly pingPongThreshold: number;
  private readonly pingPongCooldownMs: number;
  private readonly nowMs: () => number;

  private readonly lastStallNudgeSeq = new Map<string, number>();
  private readonly throttledPairsUntil = new Map<string, number>();
  private readonly lastPingPongAlertSeq = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    store: SwarmStore,
    scheduler: SwarmScheduler,
    hooks: SwarmMonitorHooks,
    options: SwarmMonitorOptions = {},
  ) {
    this.store = store;
    this.scheduler = scheduler;
    this.hooks = hooks;
    this.intervalMs = options.intervalMs ?? 5_000;
    this.stallQuietWindowMs = options.stallQuietWindowMs ?? 30_000;
    this.pingPongWindowMs = options.pingPongWindowMs ?? 60_000;
    this.pingPongThreshold = options.pingPongThreshold ?? 6;
    this.pingPongCooldownMs = options.pingPongCooldownMs ?? 60_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  start(): void {
    if (this.timer || this.intervalMs <= 0) return;
    this.timer = setInterval(() => {
      this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Checks whether automatic wakeup between `authorMemberId` and `recipientMemberId` is currently
   * throttled due to a detected zero-progress ping-pong loop.
   */
  isPairThrottled(swarmId: string, authorMemberId: string, recipientMemberId: string): boolean {
    const key = pairKey(swarmId, authorMemberId, recipientMemberId);
    const until = this.throttledPairsUntil.get(key);
    if (!until) return false;
    if (this.nowMs() >= until) {
      this.throttledPairsUntil.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Evaluates a newly posted board message for rapid alternating ping-pong between two members.
   * Returns `true` if the pair was just throttled (so caller skips auto-waking the peer and alerts Coordinator).
   */
  evaluatePingPongOnPost(swarmId: string, recentMessages: readonly SwarmMessage[]): {
    readonly throttled: boolean;
    readonly pairNames?: readonly [string, string];
  } {
    const now = this.nowMs();
    const posts = recentMessages.filter(
      (m) =>
        m.kind === 'post' &&
        Boolean(m.authorMemberId) &&
        now - Date.parse(m.createdAt) <= this.pingPongWindowMs,
    );
    if (posts.length < this.pingPongThreshold) {
      return { throttled: false };
    }

    const tail = posts.slice(-this.pingPongThreshold);
    const uniqueAuthors = [...new Set(tail.map((m) => m.authorMemberId!))];
    if (uniqueAuthors.length !== 2) {
      return { throttled: false };
    }

    // Must strictly alternate A -> B -> A -> B ... and carry no `[done]` progress marker.
    for (let i = 1; i < tail.length; i += 1) {
      if (tail[i]!.authorMemberId === tail[i - 1]!.authorMemberId) {
        return { throttled: false };
      }
    }
    if (tail.some((m) => /\[done\]/iu.test(m.body))) {
      return { throttled: false };
    }

    const [aId, bId] = [uniqueAuthors[0]!, uniqueAuthors[1]!];
    const key = pairKey(swarmId, aId, bId);
    const latestSeq = tail[tail.length - 1]!.seq;
    this.throttledPairsUntil.set(key, now + this.pingPongCooldownMs);

    const aName = tail.find((m) => m.authorMemberId === aId)?.authorName ?? aId;
    const bName = tail.find((m) => m.authorMemberId === bId)?.authorName ?? bId;

    if (this.lastPingPongAlertSeq.get(key) !== latestSeq) {
      this.lastPingPongAlertSeq.set(key, latestSeq);
      const swarm = this.store.getSwarm(swarmId);
      const coordinator = swarm ? this.store.getMember(swarm.coordinatorMemberId) : undefined;
      if (coordinator && coordinator.state !== 'killed') {
        this.hooks.postSystemNotice({
          swarmId,
          mentionNames: [coordinator.name],
          body: `@${coordinator.name} [monitor] Detected rapid ping-pong (${this.pingPongThreshold} alternating posts between ${aName} and ${bName} with no [done] progress). Auto-wake between this pair is paused for ${Math.round(this.pingPongCooldownMs / 1000)}s — please inspect and direct next steps.`,
          metadata: {
            monitorReason: 'ping-pong',
            pair: [aName, bName],
            latestSeq,
          },
        });
      }
    }

    return { throttled: true, pairNames: [aName, bName] };
  }

  /** Runs one deterministic scan across all active swarms. */
  tick(): SwarmMonitorTickReport {
    let nudgedPendingMembers = 0;
    let stallWakeups = 0;
    let pingPongAlerts = 0;
    const now = this.nowMs();

    for (const swarm of this.store.listSwarms()) {
      if (swarm.status !== 'active') continue;
      const members = this.store.listMembers(swarm.id);
      const pendingByMember = this.store.countPendingDeliveriesByMember(swarm.id);

      // 1. Nudge any idle revivable member with pending Inbox deliveries (skip unbound Phase-1 members).
      for (const member of members) {
        if (!member.runtimeSessionId) continue;
        const pendingCount = pendingByMember.get(member.id) ?? 0;
        if (pendingCount === 0) continue;
        if (this.scheduler.isMemberRunning(member.id)) continue;
        if (member.state === 'waiting' || (member.state === 'stopped' && member.stopReason === 'restart')) {
          this.scheduler.scheduleMember(swarm.id, member.id);
          nudgedPendingMembers += 1;
        }
      }

      // 2. Check all-idle stall condition in active swarm (skip while any non-killed member is still initializing).
      const anyInitializing = members.some(
        (m) => m.state !== 'killed' && !m.runtimeSessionId,
      );
      if (anyInitializing) continue;

      const anyWorking = members.some(
        (m) => m.state === 'working' || this.scheduler.isMemberRunning(m.id),
      );
      if (anyWorking) continue;
      if (this.store.countActiveDeliveriesForSwarm(swarm.id) > 0) continue;
      if (this.hooks.getPendingApprovalCount(swarm.id) > 0) continue;

      const lastSeq = this.store.getLastMessageSeq(swarm.id);
      if (lastSeq <= 0) continue;
      if (this.lastStallNudgeSeq.get(swarm.id) === lastSeq) continue;

      const lastMsg = this.store.getMessageBySeq(swarm.id, lastSeq);
      const lastActivityMs = Math.max(
        Date.parse(swarm.updatedAt) || 0,
        lastMsg ? Date.parse(lastMsg.createdAt) || 0 : 0,
      );
      if (now - lastActivityMs < this.stallQuietWindowMs) continue;

      const coordinator = members.find((m) => m.id === swarm.coordinatorMemberId);
      if (!coordinator || coordinator.state === 'killed') continue;
      if (coordinator.state === 'stopped' && coordinator.stopReason === 'manual') continue;

      const statusSummary = members
        .map((m) => `${m.name}:${m.state}${m.stopReason ? `(${m.stopReason})` : ''}`)
        .join(', ');

      this.lastStallNudgeSeq.set(swarm.id, lastSeq);
      this.hooks.postSystemNotice({
        swarmId: swarm.id,
        mentionNames: [coordinator.name],
        body: `@${coordinator.name} [monitor] Swarm has been idle since #${lastSeq} (${statusSummary}). Assign the next step, follow up on blocked work, or call swarm(action="finish", ...) if the goal is complete.`,
        metadata: {
          monitorReason: 'all-idle-stall',
          observedSeq: lastSeq,
        },
      });
      // Record the new seq after posting so we don't re-nudge on our own system notice.
      this.lastStallNudgeSeq.set(swarm.id, this.store.getLastMessageSeq(swarm.id));
      stallWakeups += 1;
    }

    return { nudgedPendingMembers, stallWakeups, pingPongAlerts };
  }
}
