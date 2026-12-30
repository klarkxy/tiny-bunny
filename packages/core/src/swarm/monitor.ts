import type { SwarmMessage } from '@tiny-bunny/shared-contract';
import type { SwarmStore } from './store.js';

export const DEFAULT_PING_PONG_THRESHOLD = 6;
export const DEFAULT_PING_PONG_WINDOW_MS = 60_000;
export const DEFAULT_PING_PONG_COOLDOWN_MS = 30_000;
export const DEFAULT_STALL_QUIET_WINDOW_MS = 90_000;
export const DEFAULT_MONITOR_INTERVAL_MS = 15_000;

export interface SwarmMonitorHooks {
  readonly isMemberActiveOrQueued: (memberId: string) => boolean;
  readonly scheduleMember: (swarmId: string, memberId: string) => void;
  readonly getPendingDecisionCount: (swarmId: string) => number;
  readonly postSystemNotice: (input: {
    readonly swarmId: string;
    readonly mentionNames: readonly string[];
    readonly body: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }) => void;
  readonly emitMonitorAlert?: (input: {
    readonly swarmId: string;
    readonly reason: 'ping-pong' | 'stall';
    readonly detail: string;
  }) => void;
}

export interface SwarmMonitorOptions {
  readonly store: SwarmStore;
  readonly hooks: SwarmMonitorHooks;
  readonly pingPongThreshold?: number;
  readonly pingPongWindowMs?: number;
  readonly pingPongCooldownMs?: number;
  readonly stallQuietWindowMs?: number;
  readonly tickIntervalMs?: number;
  readonly nowMs?: () => number;
}

export interface DirectedPingPongCheckResult {
  readonly throttled: boolean;
  readonly blockedRecipientIds: readonly string[];
  readonly pairNames?: readonly [string, string];
}

export interface SwarmMonitorTickReport {
  readonly nudgedPendingMembers: number;
  readonly stallWakeups: number;
}

function canonicalPairKey(swarmId: string, aId: string, bId: string): string {
  return aId < bId ? `${swarmId}:${aId}:${bId}` : `${swarmId}:${bId}:${aId}`;
}

function hasDoneMarker(body: string): boolean {
  return /\[done\]/iu.test(body);
}

/**
 * Checks whether a historical board message explicitly directed a peer mention
 * to `targetName` (excluding `@all` broadcasts, group-only broadcasts, and messages lacking exact target mention).
 */
function messageDirectedToMember(
  msg: SwarmMessage,
  targetNameLower: string,
): boolean {
  if (msg.authorType !== 'member') return false;
  if (msg.kind === 'finish' || msg.kind === 'system') return false;
  if (hasDoneMarker(msg.body)) return false;
  if (msg.mentions.includes('all')) return false;
  for (const mention of msg.mentions) {
    if (mention.toLowerCase() === targetNameLower) return true;
  }
  return false;
}

/**
 * Swarm v2 Directed Monitor:
 * - Directed `(author -> mentionRecipient)` ping-pong loop detector:
 *   Tracks alternating directed edges `A -> B`, `B -> A`, `A -> B`, `B -> A`...
 *   Eliminates PR #55's undirected false positives (e.g. `A -> C`, `B -> C`, or `A -> B`, `B -> coordinator`).
 * - Stall detection:
 *   Ignores manually stopped (`stopReason === 'manual'`) and `killed` members' stale deliveries
 *   so stale deliveries never suppress legitimate stall recovery alerts.
 * - Non-blocking alert & system notice emission.
 */
export class SwarmMonitor {
  private readonly store: SwarmStore;
  private readonly hooks: SwarmMonitorHooks;
  private readonly pingPongThreshold: number;
  private readonly pingPongWindowMs: number;
  private readonly pingPongCooldownMs: number;
  private readonly stallQuietWindowMs: number;
  private readonly tickIntervalMs: number;
  private readonly nowMs: () => number;

  private readonly throttledPairsUntil = new Map<string, number>();
  private readonly lastPingPongAlertSeq = new Map<string, number>();
  private readonly lastStallNudgeSeq = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: SwarmMonitorOptions) {
    this.store = options.store;
    this.hooks = options.hooks;
    this.pingPongThreshold =
      options.pingPongThreshold && options.pingPongThreshold >= 2
        ? options.pingPongThreshold
        : DEFAULT_PING_PONG_THRESHOLD;
    this.pingPongWindowMs =
      options.pingPongWindowMs && options.pingPongWindowMs > 0
        ? options.pingPongWindowMs
        : DEFAULT_PING_PONG_WINDOW_MS;
    this.pingPongCooldownMs =
      options.pingPongCooldownMs && options.pingPongCooldownMs > 0
        ? options.pingPongCooldownMs
        : DEFAULT_PING_PONG_COOLDOWN_MS;
    this.stallQuietWindowMs =
      options.stallQuietWindowMs && options.stallQuietWindowMs > 0
        ? options.stallQuietWindowMs
        : DEFAULT_STALL_QUIET_WINDOW_MS;
    this.tickIntervalMs =
      options.tickIntervalMs && options.tickIntervalMs > 0
        ? options.tickIntervalMs
        : DEFAULT_MONITOR_INTERVAL_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch {
        // Never allow background monitor scan failures to crash Core.
      }
    }, this.tickIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Returns `true` when directed ping-pong cooldown between `memberAId` and `memberBId`
   * is still active at `now`. Expired entries are pruned lazily.
   */
  isPairThrottled(
    swarmId: string,
    memberAId: string,
    memberBId: string,
    now = this.nowMs(),
  ): boolean {
    const key = canonicalPairKey(swarmId, memberAId, memberBId);
    const until = this.throttledPairsUntil.get(key);
    if (until === undefined) return false;
    if (until <= now) {
      this.throttledPairsUntil.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Returns `true` when `memberId` has at least one pending delivery whose author is NOT
   * currently in directed ping-pong cooldown with `memberId`.
   */
  hasUnthrottledPendingDelivery(
    swarmId: string,
    memberId: string,
    now = this.nowMs(),
  ): boolean {
    if (this.store.isClosed()) return false;
    const pendingAuthorsByMember =
      this.store.listPendingDeliveryAuthorIdsByMember(swarmId);
    const pendingAuthors = pendingAuthorsByMember.get(memberId);
    if (!pendingAuthors || pendingAuthors.size === 0) return false;
    return [...pendingAuthors].some(
      (authorId) =>
        authorId === null ||
        !this.isPairThrottled(swarmId, authorId, memberId, now),
    );
  }

  /**
   * Evaluates directed `(author -> recipient)` ping-pong loops right after a member posts.
   * Returns any recipient member IDs whose auto-wake should be throttled due to a live loop.
   */
  checkDirectedPingPong(input: {
    readonly swarmId: string;
    readonly authorMemberId: string;
    readonly recipientMemberIds: readonly string[];
    readonly message: SwarmMessage;
  }): DirectedPingPongCheckResult {
    if (this.store.isClosed()) {
      return { throttled: false, blockedRecipientIds: [] };
    }
    if (
      input.message.authorType !== 'member' ||
      input.message.kind === 'finish' ||
      input.message.kind === 'system' ||
      hasDoneMarker(input.message.body) ||
      input.message.mentions.includes('all') ||
      input.recipientMemberIds.length === 0
    ) {
      return { throttled: false, blockedRecipientIds: [] };
    }

    const now = this.nowMs();
    const members = this.store.listMembersInternal(input.swarmId);
    const memberById = new Map(members.map((m) => [m.id, m]));
    const author = memberById.get(input.authorMemberId);
    if (!author) {
      return { throttled: false, blockedRecipientIds: [] };
    }
    const authorNameLower = author.name.toLowerCase();

    const recentMessages = this.store.listMessages(input.swarmId, {
      limit: 64,
    });
    const cutoffMs = now - this.pingPongWindowMs;

    const blockedRecipientIds: string[] = [];
    let detectedPairNames: readonly [string, string] | undefined;

    for (const recipientId of input.recipientMemberIds) {
      if (recipientId === input.authorMemberId) continue;
      const recipient = memberById.get(recipientId);
      if (!recipient) continue;

      const key = canonicalPairKey(
        input.swarmId,
        input.authorMemberId,
        recipientId,
      );
      if (
        this.isPairThrottled(
          input.swarmId,
          input.authorMemberId,
          recipientId,
          now,
        )
      ) {
        blockedRecipientIds.push(recipientId);
        detectedPairNames ??= [author.name, recipient.name];
        continue;
      }

      const recipientNameLower = recipient.name.toLowerCase();

      // Collect strictly directed edges between (author <-> recipient) inside the time window.
      // Any message between them containing `[done]` resets the chain.
      type DirectedEdge = {
        readonly fromId: string;
        readonly toId: string;
        readonly seq: number;
      };
      const directedChain: DirectedEdge[] = [];

      for (const msg of recentMessages) {
        const ts = Date.parse(msg.createdAt);
        if (Number.isFinite(ts) && ts < cutoffMs) continue;
        if (
          msg.authorMemberId !== input.authorMemberId &&
          msg.authorMemberId !== recipientId
        ) {
          continue;
        }
        // If either party posted `[done]` toward the other, break prior loop chain.
        if (hasDoneMarker(msg.body)) {
          directedChain.length = 0;
          continue;
        }
        if (
          msg.authorMemberId === input.authorMemberId &&
          messageDirectedToMember(msg, recipientNameLower)
        ) {
          directedChain.push({
            fromId: input.authorMemberId,
            toId: recipientId,
            seq: msg.seq,
          });
        } else if (
          msg.authorMemberId === recipientId &&
          messageDirectedToMember(msg, authorNameLower)
        ) {
          directedChain.push({
            fromId: recipientId,
            toId: input.authorMemberId,
            seq: msg.seq,
          });
        }
      }

      if (directedChain.length < this.pingPongThreshold) {
        continue;
      }

      // Count trailing strictly alternating directed hops: A->B, B->A, A->B, B->A...
      let alternatingHops = 1;
      for (let i = directedChain.length - 1; i > 0; i -= 1) {
        const curr = directedChain[i];
        const prev = directedChain[i - 1];
        if (!curr || !prev) break;
        if (curr.fromId === prev.toId && curr.toId === prev.fromId) {
          alternatingHops += 1;
        } else {
          break;
        }
      }

      if (alternatingHops < this.pingPongThreshold) {
        continue;
      }

      blockedRecipientIds.push(recipientId);
      detectedPairNames ??= [author.name, recipient.name];
      this.throttledPairsUntil.set(key, now + this.pingPongCooldownMs);

      const latestSeq = input.message.seq;
      if (this.lastPingPongAlertSeq.get(key) !== latestSeq) {
        this.lastPingPongAlertSeq.set(key, latestSeq);
        const detail = `Detected directed ping-pong (${alternatingHops} alternating directed messages between ${author.name} and ${recipient.name} with no [done] progress). Auto-wake between this pair is paused for ${Math.round(this.pingPongCooldownMs / 1000)}s.`;
        try {
          this.hooks.emitMonitorAlert?.({
            swarmId: input.swarmId,
            reason: 'ping-pong',
            detail,
          });
        } catch {
          // Non-blocking alert emission.
        }
        const swarm = this.store.getSwarm(input.swarmId);
        const coordinator = swarm?.coordinatorMemberId
          ? memberById.get(swarm.coordinatorMemberId)
          : undefined;
        const coordinatorIsInThrottledPair =
          coordinator !== undefined &&
          (coordinator.id === input.authorMemberId ||
            coordinator.id === recipientId);
        if (
          coordinator &&
          !coordinatorIsInThrottledPair &&
          coordinator.state !== 'killed' &&
          !(
            coordinator.state === 'stopped' &&
            coordinator.stopReason === 'manual'
          )
        ) {
          this.hooks.postSystemNotice({
            swarmId: input.swarmId,
            mentionNames: [coordinator.name],
            body: `@${coordinator.name} [monitor] ${detail} Please inspect and direct next steps.`,
            metadata: {
              monitorReason: 'ping-pong',
              pair: [author.name, recipient.name],
              latestSeq,
            },
          });
        } else if (coordinatorIsInThrottledPair) {
          // Coordinator itself is part of the throttled pair: log the notice on the board
          // WITHOUT @mentioning/re-waking the coordinator during its own cooldown window.
          this.hooks.postSystemNotice({
            swarmId: input.swarmId,
            mentionNames: [],
            body: `[monitor] ${detail} Auto-wake is suppressed during cooldown.`,
            metadata: {
              monitorReason: 'ping-pong',
              pair: [author.name, recipient.name],
              latestSeq,
              coordinatorWakeSuppressed: true,
            },
          });
        }
      }
    }

    return {
      throttled: blockedRecipientIds.length > 0,
      blockedRecipientIds,
      ...(detectedPairNames ? { pairNames: detectedPairNames } : {}),
    };
  }

  /**
   * Runs one deterministic scan across all active swarms:
   * 1. Nudges waiting or restart-stopped members that have pending deliveries (never nudging
   *    manually stopped or killed members).
   * 2. Detects all-idle stalls in active `team` swarms while ignoring manually stopped/killed
   *    members' stale deliveries, and emits non-blocking coordinator wakeups.
   */
  tick(): SwarmMonitorTickReport {
    if (this.store.isClosed()) {
      return { nudgedPendingMembers: 0, stallWakeups: 0 };
    }
    let nudgedPendingMembers = 0;
    let stallWakeups = 0;
    const now = this.nowMs();

    for (const swarm of this.store.listSwarms()) {
      if (swarm.status !== 'active') continue;
      const members = this.store.listMembersInternal(swarm.id);
      const pendingAuthorsByMember =
        this.store.listPendingDeliveryAuthorIdsByMember(swarm.id);

      // 1. Nudge eligible idle/restart-stopped members with pending Inbox deliveries,
      //    strictly honoring active directed ping-pong pair cooldowns (skip members whose
      //    ONLY pending deliveries originate from a currently throttled partner until cooldown expires).
      for (const member of members) {
        if (member.state === 'killed') continue;
        if (member.state === 'stopped' && member.stopReason === 'manual') {
          continue;
        }
        const pendingAuthors = pendingAuthorsByMember.get(member.id);
        if (!pendingAuthors || pendingAuthors.size === 0) continue;
        const hasUnthrottledDelivery = [...pendingAuthors].some(
          (authorId) =>
            authorId === null ||
            !this.isPairThrottled(swarm.id, authorId, member.id, now),
        );
        if (!hasUnthrottledDelivery) continue;
        if (this.hooks.isMemberActiveOrQueued(member.id)) continue;
        if (
          member.state === 'pending' ||
          member.state === 'waiting' ||
          (member.state === 'stopped' && member.stopReason === 'restart')
        ) {
          this.hooks.scheduleMember(swarm.id, member.id);
          nudgedPendingMembers += 1;
        }
      }

      // 2. All-idle stall detection applies to `team` swarms with a live coordinator.
      if (swarm.mode !== 'team' || !swarm.coordinatorMemberId) continue;

      const anyActive = members.some(
        (m) => m.state === 'working' || this.hooks.isMemberActiveOrQueued(m.id),
      );
      if (anyActive) continue;

      // Ignores stale deliveries belonging to manually stopped or killed members!
      if (this.store.countActiveDeliveriesForSwarm(swarm.id) > 0) continue;
      if (this.hooks.getPendingDecisionCount(swarm.id) > 0) continue;

      const lastSeq = this.store.getLastMessageSeq(swarm.id);
      if (lastSeq <= 0) continue;
      if (this.lastStallNudgeSeq.get(swarm.id) === lastSeq) continue;

      const lastMsg = this.store.getMessageBySeq(swarm.id, lastSeq);
      const lastActivityMs = Math.max(
        Date.parse(swarm.updatedAt) || 0,
        lastMsg ? Date.parse(lastMsg.createdAt) || 0 : 0,
      );
      if (now - lastActivityMs < this.stallQuietWindowMs) continue;

      const coordinator = members.find(
        (m) => m.id === swarm.coordinatorMemberId,
      );
      if (!coordinator || coordinator.state === 'killed') continue;
      if (
        coordinator.state === 'stopped' &&
        coordinator.stopReason === 'manual'
      ) {
        continue;
      }

      const statusSummary = members
        .map(
          (m) =>
            `${m.name}:${m.state}${m.stopReason ? `(${m.stopReason})` : ''}`,
        )
        .join(', ');
      const detail = `Swarm "${swarm.title}" has been idle since #${lastSeq} (${statusSummary}).`;

      this.lastStallNudgeSeq.set(swarm.id, lastSeq);
      try {
        this.hooks.emitMonitorAlert?.({
          swarmId: swarm.id,
          reason: 'stall',
          detail,
        });
      } catch {
        // Non-blocking alert emission.
      }
      this.hooks.postSystemNotice({
        swarmId: swarm.id,
        mentionNames: [coordinator.name],
        body: `@${coordinator.name} [monitor] ${detail} Assign the next step or call swarm(action="finish", ...) if the goal is complete.`,
        metadata: {
          monitorReason: 'all-idle-stall',
          observedSeq: lastSeq,
        },
      });
      this.lastStallNudgeSeq.set(
        swarm.id,
        this.store.getLastMessageSeq(swarm.id),
      );
      stallWakeups += 1;
    }

    return { nudgedPendingMembers, stallWakeups };
  }
}
