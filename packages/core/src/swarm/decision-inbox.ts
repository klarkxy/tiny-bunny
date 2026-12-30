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

const READONLY_DENIED_TOOL_TOKEN_PATTERN =
  /(?:^|[_.:/\s-])(?:write|edit|editor|patch|create|update|replace|delete|remove|unlink|mkdir|rmdir|move|rename|chmod|chown|truncate|append|insert|bash|shell|powershell|pwsh|cmd|exec|execute|terminal|run_command|command|spawn|deploy|website_deploy|computer|install|uninstall|commit|push|merge|rebase|checkout|reset)(?:$|[_.:/\s-])/iu;

const READONLY_DENIED_COMPACT_TOOLS: ReadonlySet<string> = new Set([
  'writefile',
  'createfile',
  'editfile',
  'deletefile',
  'updatefile',
  'multiedit',
  'notebookedit',
  'todowrite',
  'applypatch',
  'strreplaceeditor',
  'runcommand',
  'shellcommand',
  'bashcommand',
  'websitedeploy',
]);

function matchesMutatingToolToken(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Split camelCase / PascalCase boundaries so `writeFile`, `NotebookEdit`, `MultiEdit`,
  // `TodoWrite`, `create_file`, `str_replace_editor` are all caught reliably without false positives on reads.
  const snakeNormalized = trimmed
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1_$2')
    .toLowerCase();
  if (READONLY_DENIED_TOOL_TOKEN_PATTERN.test(snakeNormalized)) {
    return true;
  }
  const compact = trimmed.toLowerCase().replace(/[^a-z0-9]/gu, '');
  return READONLY_DENIED_COMPACT_TOOLS.has(compact);
}

export function isMutatingToolForReadOnlyGuard(
  toolName: string,
  action?: string,
): boolean {
  if (matchesMutatingToolToken(toolName)) return true;
  if (action && matchesMutatingToolToken(action)) return true;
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
  /** Turn-level abort signal (member stop/kill/shutdown). */
  readonly signal?: AbortSignal;
  /** Optional per-request abort signal (e.g. adapter prompt timeout) that does NOT abort the whole turn. */
  readonly requestSignal?: AbortSignal;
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
  private readonly pendingCountByLease = new WeakMap<SlotLease, number>();
  private readonly inFlightResumeByLease = new WeakMap<
    SlotLease,
    Promise<void>
  >();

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

  /**
   * Coalesces concurrent `resumeFromWaiting()` calls on the same `SlotLease` so two
   * simultaneous `'allow-once'` resolutions share one atomic slot reacquisition instead of
   * tripping `WorkerConcurrencyScheduler`'s single-in-flight-resume guard.
   */
  private resumeLeaseCoalesced(
    lease: SlotLease,
    turnSignal?: AbortSignal,
  ): Promise<void> {
    const existing = this.inFlightResumeByLease.get(lease);
    if (existing) {
      return existing;
    }
    const promise = lease
      .resumeFromWaiting(turnSignal)
      .then(() => undefined)
      .finally(() => {
        if (this.inFlightResumeByLease.get(lease) === promise) {
          this.inFlightResumeByLease.delete(lease);
        }
      });
    this.inFlightResumeByLease.set(lease, promise);
    return promise;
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
    const turnSignal = input.signal;
    const reqSignal =
      input.requestSignal && input.requestSignal !== turnSignal
        ? input.requestSignal
        : undefined;

    if (this.store.isClosed() || turnSignal?.aborted || reqSignal?.aborted) {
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

    // Track concurrent pending approvals per lease: keep the lease suspended whenever
    // at least one human decision is outstanding so waitingSlotPolicy frees slots reliably.
    const lease = input.lease;
    if (lease && !lease.released) {
      const prevCount = this.pendingCountByLease.get(lease) ?? 0;
      this.pendingCountByLease.set(lease, prevCount + 1);
      if (!lease.suspended) {
        lease.suspendForWaiting();
      }
    }

    const timeoutMs =
      input.timeoutMs && input.timeoutMs > 0
        ? input.timeoutMs
        : this.defaultTimeoutMs;

    const reply = await new Promise<PermissionReply>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const handleAbortSignal = (reason: string) => {
        if (settled) return;
        const canceled = this.store.resolveDecisionIfPending({
          decisionId: decision.id,
          state: 'canceled',
          reply: 'deny',
          resolutionReason: reason,
        });
        if (canceled) {
          this.safeEmitResolved(canceled);
        }
        finish('deny');
      };
      const onTurnAbort = () => handleAbortSignal('turn_aborted');
      const onRequestAbort = () => handleAbortSignal('request_aborted');

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (turnSignal) {
          turnSignal.removeEventListener('abort', onTurnAbort);
        }
        if (reqSignal) {
          reqSignal.removeEventListener('abort', onRequestAbort);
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

      if (turnSignal) {
        if (turnSignal.aborted) {
          onTurnAbort();
          return;
        }
        turnSignal.addEventListener('abort', onTurnAbort, { once: true });
      }
      if (reqSignal) {
        if (reqSignal.aborted) {
          onRequestAbort();
          return;
        }
        reqSignal.addEventListener('abort', onRequestAbort, { once: true });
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

    // Decrement concurrent pending count for this lease. Resume concurrency slots ONLY when
    // ALL pending approvals for this lease have settled (`remaining === 0`), gated strictly on
    // `turnSignal` (NOT per-request `reqSignal`) so a per-request timeout while the turn continues
    // still reacquires slots once no other approvals remain pending.
    if (lease) {
      const remaining = Math.max(
        0,
        (this.pendingCountByLease.get(lease) ?? 1) - 1,
      );
      if (remaining === 0) {
        this.pendingCountByLease.delete(lease);
      } else {
        this.pendingCountByLease.set(lease, remaining);
      }

      if (!lease.released && lease.suspended) {
        if (turnSignal?.aborted || this.store.isClosed()) {
          return 'deny';
        }
        if (remaining === 0) {
          try {
            await this.resumeLeaseCoalesced(lease, turnSignal);
          } catch {
            // Failed or aborted while reacquiring slots -> fail-closed deny.
            return 'deny';
          }
          // If a new approval arrived while `resumeLeaseCoalesced` was awaiting slots,
          // re-suspend immediately so waitingSlotPolicy stays accurate.
          if (
            (this.pendingCountByLease.get(lease) ?? 0) > 0 &&
            !lease.released &&
            !lease.suspended
          ) {
            lease.suspendForWaiting();
          }
        }
      }
    }

    if (turnSignal?.aborted || reqSignal?.aborted || this.store.isClosed()) {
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
