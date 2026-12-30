import type {
  PermissionReply,
  SwarmDecisionRecord,
  WorkerAccessMode,
} from '@tiny-bunny/shared-contract';
import { HttpError } from '../server/validation.js';
import type {
  SlotLease,
  WorkerPermissionRequest,
} from '../workers/contracts.js';
import type { SwarmStore } from './store.js';

export const DEFAULT_SWARM_DECISION_TIMEOUT_MS = 5 * 60_000;

const READONLY_DENIED_TOOL_PATTERN =
  /(?:^|[_.:-])(?:write|edit|multi_edit|patch|delete|remove|unlink|mkdir|rmdir|move|rename|chmod|chown|bash|shell|exec|terminal|run_command|website_deploy|computer)(?:$|[_.:-])/iu;

export function isMutatingToolForReadOnlyGuard(
  toolName: string,
  action?: string,
): boolean {
  const cleanTool = toolName.trim();
  if (READONLY_DENIED_TOOL_PATTERN.test(cleanTool)) return true;
  if (action && READONLY_DENIED_TOOL_PATTERN.test(action.trim())) return true;
  return false;
}

export interface SwarmDecisionInboxHooks {
  readonly onDecisionCreated?: (decision: SwarmDecisionRecord) => void;
  readonly onDecisionResolved?: (decision: SwarmDecisionRecord) => void;
}

export interface SwarmDecisionInboxOptions {
  readonly store: SwarmStore;
  readonly defaultTimeoutMs?: number;
  readonly hooks?: SwarmDecisionInboxHooks;
}

export interface SwarmApprovalRequestInput {
  readonly swarmId: string;
  readonly memberId: string;
  readonly memberName: string;
  readonly access: WorkerAccessMode;
  readonly request: WorkerPermissionRequest;
  readonly lease?: SlotLease;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

interface PendingWaiter {
  readonly decisionId: string;
  readonly swarmId: string;
  readonly memberId: string;
  readonly settle: (reply: PermissionReply) => void;
  readonly cleanup: () => void;
}

/**
 * Persistent `SwarmDecisionInbox` isolated from Bunny's main conversation queue:
 * - Persists every decision in SQLite (`swarm_decisions`) with `swarmMeta: { swarmId, memberId, memberName }`.
 * - Strictly accepts ONLY `'allow-once' | 'deny'` (never silent `allowAlways`).
 * - Fail-closed auto-`'deny'` on read-only violation, member stop/kill, swarm stop, shutdown, abort, or timeout.
 * - Single-resolution idempotency: first resolution wins atomically; duplicates receive 409.
 * - Integrates cleanly with `SlotLease.suspendForWaiting()` / `resumeFromWaiting()` so waiting
 *   for human approval frees concurrency buckets according to `waitingSlotPolicy` without leaking slots.
 */
export class SwarmDecisionInbox {
  private readonly store: SwarmStore;
  private readonly defaultTimeoutMs: number;
  private readonly hooks: SwarmDecisionInboxHooks;
  private readonly pendingWaiters = new Map<string, PendingWaiter>();

  constructor(options: SwarmDecisionInboxOptions) {
    this.store = options.store;
    this.defaultTimeoutMs =
      options.defaultTimeoutMs && options.defaultTimeoutMs > 0
        ? options.defaultTimeoutMs
        : DEFAULT_SWARM_DECISION_TIMEOUT_MS;
    this.hooks = options.hooks ?? {};
  }

  private safeEmitCreated(decision: SwarmDecisionRecord): void {
    try {
      this.hooks.onDecisionCreated?.(decision);
    } catch {
      // Never allow observer errors to break permission gating.
    }
  }

  private safeEmitResolved(decision: SwarmDecisionRecord): void {
    try {
      this.hooks.onDecisionResolved?.(decision);
    } catch {
      // Never allow observer errors to break permission gating.
    }
  }

  listDecisions(
    swarmId: string,
    options?: { readonly pendingOnly?: boolean },
  ): readonly SwarmDecisionRecord[] {
    return this.store.listDecisions(swarmId, options);
  }

  getDecision(decisionId: string): SwarmDecisionRecord | undefined {
    return this.store.getDecision(decisionId);
  }

  countPending(swarmId: string): number {
    return this.store.countPendingDecisions(swarmId);
  }

  /**
   * Routes a worker permission request through the persistent SwarmDecisionInbox.
   * Always returns strictly `'allow-once' | 'deny'` and fails closed on any cancellation/error.
   */
  async requestApproval(
    input: SwarmApprovalRequestInput,
  ): Promise<PermissionReply> {
    if (this.store.isClosed() || input.signal?.aborted) {
      return 'deny';
    }

    // Defense-in-depth E6 guard: immediately fail-closed deny mutating/exec tools under access="read"
    // without ever presenting an approval card to a human.
    if (
      input.access === 'read' &&
      isMutatingToolForReadOnlyGuard(
        input.request.toolName,
        input.request.action,
      )
    ) {
      const deniedRecord = this.store.createDecision({
        swarmId: input.swarmId,
        memberId: input.memberId,
        memberName: input.memberName,
        requestId: input.request.requestId,
        toolName: input.request.toolName,
        target: input.request.target,
        action: input.request.action,
        ...(input.request.reason ? { reason: input.request.reason } : {}),
        ...(input.request.items ? { items: input.request.items } : {}),
        state: 'denied',
        reply: 'deny',
        resolutionReason: 'readonly_access_violation',
      });
      this.safeEmitCreated(deniedRecord);
      this.safeEmitResolved(deniedRecord);
      return 'deny';
    }

    const decision = this.store.createDecision({
      swarmId: input.swarmId,
      memberId: input.memberId,
      memberName: input.memberName,
      requestId: input.request.requestId,
      toolName: input.request.toolName,
      target: input.request.target,
      action: input.request.action,
      ...(input.request.reason ? { reason: input.request.reason } : {}),
      ...(input.request.items ? { items: input.request.items } : {}),
      state: 'pending',
    });
    this.safeEmitCreated(decision);

    // Suspend concurrency slots per driver's waitingSlotPolicy while waiting for human input.
    const lease = input.lease;
    if (lease && !lease.released && !lease.suspended) {
      lease.suspendForWaiting();
    }

    const timeoutMs =
      input.timeoutMs && input.timeoutMs > 0
        ? input.timeoutMs
        : this.defaultTimeoutMs;

    const reply = await new Promise<PermissionReply>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const onAbort = () => {
        if (settled) return;
        const canceled = this.store.resolveDecisionIfPending({
          decisionId: decision.id,
          state: 'canceled',
          reply: 'deny',
          resolutionReason: 'turn_aborted',
        });
        if (canceled) {
          this.safeEmitResolved(canceled);
        }
        finish('deny');
      };

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (input.signal) {
          input.signal.removeEventListener('abort', onAbort);
        }
        this.pendingWaiters.delete(decision.id);
      };

      const finish = (outcome: PermissionReply) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome === 'allow-once' ? 'allow-once' : 'deny');
      };

      this.pendingWaiters.set(decision.id, {
        decisionId: decision.id,
        swarmId: input.swarmId,
        memberId: input.memberId,
        settle: finish,
        cleanup,
      });

      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        if (settled) return;
        const expired = this.store.resolveDecisionIfPending({
          decisionId: decision.id,
          state: 'expired',
          reply: 'deny',
          resolutionReason: 'decision_timeout',
        });
        if (expired) {
          this.safeEmitResolved(expired);
        }
        finish('deny');
      }, timeoutMs);
      timer.unref?.();
    });

    // If the turn is still alive and the lease was suspended, atomically reacquire released
    // concurrency slots BEFORE letting the worker resume execution.
    if (lease && !lease.released && lease.suspended) {
      if (input.signal?.aborted || this.store.isClosed()) {
        return 'deny';
      }
      try {
        await lease.resumeFromWaiting(input.signal);
      } catch {
        // Failed or aborted while reacquiring slots -> fail-closed deny.
        return 'deny';
      }
    }

    if (input.signal?.aborted || this.store.isClosed()) {
      return 'deny';
    }
    return reply;
  }

  /**
   * Resolves a pending decision with strict single-resolution idempotency.
   * Rejects any reply other than `'allow-once' | 'deny'` (never silent `allowAlways`).
   */
  resolveDecision(
    swarmId: string,
    decisionId: string,
    reply: PermissionReply,
  ): SwarmDecisionRecord {
    if (reply !== 'allow-once' && reply !== 'deny') {
      throw new HttpError(
        400,
        'INVALID_DECISION_REPLY',
        `Swarm decision reply must be strictly "allow-once" or "deny" (received "${String(reply)}").`,
      );
    }

    const existing = this.store.getDecision(decisionId);
    if (!existing || existing.swarmId !== swarmId) {
      throw new HttpError(
        404,
        'DECISION_NOT_FOUND',
        `Swarm decision "${decisionId}" was not found in swarm "${swarmId}".`,
      );
    }
    if (existing.state !== 'pending') {
      throw new HttpError(
        409,
        'DECISION_ALREADY_RESOLVED',
        `Swarm decision "${decisionId}" is already resolved (${existing.state}).`,
      );
    }

    const updated = this.store.resolveDecisionIfPending({
      decisionId,
      state: reply === 'allow-once' ? 'answered' : 'denied',
      reply,
      resolutionReason: 'user_resolved',
    });
    if (!updated) {
      throw new HttpError(
        409,
        'DECISION_ALREADY_RESOLVED',
        `Swarm decision "${decisionId}" was resolved concurrently.`,
      );
    }

    const waiter = this.pendingWaiters.get(decisionId);
    if (waiter) {
      waiter.settle(reply);
    }
    this.safeEmitResolved(updated);
    return updated;
  }

  cancelPendingForMember(
    memberId: string,
    reason = 'member_stopped',
  ): readonly SwarmDecisionRecord[] {
    const canceled = this.store.cancelPendingDecisionsWhere(
      { kind: 'member', memberId },
      reason,
      'canceled',
    );
    for (const dec of canceled) {
      const waiter = this.pendingWaiters.get(dec.id);
      if (waiter) waiter.settle('deny');
      this.safeEmitResolved(dec);
    }
    // Also settle any orphan in-memory waiters for this member.
    for (const waiter of [...this.pendingWaiters.values()]) {
      if (waiter.memberId === memberId) {
        waiter.settle('deny');
      }
    }
    return canceled;
  }

  cancelPendingForSwarm(
    swarmId: string,
    reason = 'swarm_stopped',
  ): readonly SwarmDecisionRecord[] {
    const canceled = this.store.cancelPendingDecisionsWhere(
      { kind: 'swarm', swarmId },
      reason,
      'canceled',
    );
    for (const dec of canceled) {
      const waiter = this.pendingWaiters.get(dec.id);
      if (waiter) waiter.settle('deny');
      this.safeEmitResolved(dec);
    }
    for (const waiter of [...this.pendingWaiters.values()]) {
      if (waiter.swarmId === swarmId) {
        waiter.settle('deny');
      }
    }
    return canceled;
  }

  cancelAllPending(reason = 'shutdown'): readonly SwarmDecisionRecord[] {
    const canceled = this.store.cancelPendingDecisionsWhere(
      { kind: 'all' },
      reason,
      'canceled',
    );
    for (const dec of canceled) {
      const waiter = this.pendingWaiters.get(dec.id);
      if (waiter) waiter.settle('deny');
      this.safeEmitResolved(dec);
    }
    for (const waiter of [...this.pendingWaiters.values()]) {
      waiter.settle('deny');
    }
    return canceled;
  }
}
