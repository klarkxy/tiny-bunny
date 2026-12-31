import type {
  ExternalBackendId,
  ExternalWorkerProbePublic,
  ExternalWorkerTargetSpec,
  PermissionReply,
  WorkerAccessMode,
  WorkerTargetSpec,
} from '@tiny-bunny/shared-contract';

/**
 * Policy governing how concurrency slots behave while a worker pauses awaiting user approval/input.
 * - `'release-llm-keep-process'` / `'release-all'`: release LLM/quota buckets (`global`, `backend`,
 *   `provider`, `model`, `profile`) while ALWAYS retaining process & workspace buckets
 *   (`external-pool`, `adapter`, `workspace`) so same-directory write locks and live processes
 *   never contend during approval pauses. Reacquires released buckets atomically on resume.
 * - `'hold-all'`: keep every held bucket until run exit.
 */
export type WaitingSlotPolicy =
  'release-all' | 'release-llm-keep-process' | 'hold-all';

/**
 * OS process lifecycle ownership model for worker drivers and external adapters.
 * - `'per-run'`: dedicated child process spawned per turn; cancel escalates to tree kill.
 * - `'per-session'`: dedicated child process per session (e.g. `agy acp --process-per-session`); cancel kills tree.
 * - `'pooled-daemon'`: shared long-lived daemon (e.g. `codex app-server`); single-turn cancel NEVER kills daemon PID.
 */
export type ProcessOwnership = 'per-run' | 'per-session' | 'pooled-daemon';

export type WorkerPriority = 'low' | 'normal' | 'high' | 'urgent';

/**
 * Core-private external adapter probe result.
 * `resolvedExecutable` is strictly host-private and MUST be stripped via
 * `toPublicExternalWorkerProbe()` before crossing IPC/HTTP boundaries.
 */
export interface ExternalWorkerProbe extends ExternalWorkerProbePublic {
  readonly resolvedExecutable?: string;
}

const HOST_PATH_LEAK_RE =
  /(?:file:\/\/[^\s'"]*)|(?:[A-Za-z]:[\\/][^\s'"]*)|(?:\\\\[^\s'"]+)|(?:(?:^|[\s'"(=:,;[\]{}])\/(?:[^\s'"()]+))|(?:~[\\/][^\s'"]*)/iu;

/**
 * Classifies and sanitizes adapter probe error/reason text so host-private executable
 * paths or raw OS spawn errors NEVER leak across IPC/HTTP boundaries.
 */
export function sanitizePublicProbeReason(
  rawReason: string | undefined,
  privateExecutable?: string,
): string | undefined {
  if (typeof rawReason !== 'string') return undefined;
  const trimmed = rawReason.trim();
  if (!trimmed) return undefined;

  const lower = trimmed.toLowerCase();
  const containsPrivateExec =
    Boolean(privateExecutable?.trim()) &&
    trimmed.includes(privateExecutable?.trim() ?? '');
  const textWithoutHttpUrls = trimmed.replace(/\bhttps?:\/\/[^\s'"()]+/giu, '');
  const containsHostPath = HOST_PATH_LEAK_RE.test(textWithoutHttpUrls);

  if (containsPrivateExec || containsHostPath) {
    if (lower.includes('enoent') || lower.includes('not found')) {
      return 'External adapter executable was not found on this host.';
    }
    if (lower.includes('eacces') || lower.includes('eperm')) {
      return 'External adapter executable is not permitted to run on this host.';
    }
    if (lower.includes('timeout') || lower.includes('etimedout')) {
      return 'External adapter probe timed out.';
    }
    if (lower.includes('abort')) {
      return 'External adapter probe was aborted.';
    }
    return 'External adapter probe failed.';
  }

  // Strip control characters and clamp length for Renderer safety.
  const clean = trimmed.replace(/[\r\n\0]+/gu, ' ').slice(0, 240);
  return clean || undefined;
}

export function classifyPublicProbeErrorReason(error: unknown): string {
  const code =
    error && typeof error === 'object'
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === 'ENOENT') {
    return 'External adapter executable was not found on this host.';
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return 'External adapter executable is not permitted to run on this host.';
  }
  if (code === 'ETIMEDOUT') {
    return 'External adapter probe timed out.';
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  if (msg.includes('enoent') || msg.includes('not found')) {
    return 'External adapter executable was not found on this host.';
  }
  if (msg.includes('eacces') || msg.includes('eperm')) {
    return 'External adapter executable is not permitted to run on this host.';
  }
  if (msg.includes('timeout') || msg.includes('etimedout')) {
    return 'External adapter probe timed out.';
  }
  if (msg.includes('abort')) {
    return 'External adapter probe was aborted.';
  }
  return 'External adapter probe failed.';
}

/**
 * Projects a Core-internal `ExternalWorkerProbe` into the Renderer-safe `ExternalWorkerProbePublic` DTO,
 * strictly stripping `resolvedExecutable`, host paths, and any non-public properties.
 */
export function toPublicExternalWorkerProbe(
  probe: ExternalWorkerProbe,
): ExternalWorkerProbePublic {
  const safeReason = sanitizePublicProbeReason(
    probe.reason,
    probe.resolvedExecutable,
  );
  return {
    backendId: probe.backendId,
    available: probe.available,
    healthy: probe.healthy,
    ...(probe.version !== undefined ? { version: probe.version } : {}),
    authStatus: probe.authStatus,
    supportsDynamicModel: probe.supportsDynamicModel,
    supportsEffort: probe.supportsEffort,
    ...(safeReason !== undefined ? { reason: safeReason } : {}),
    checkedAt: probe.checkedAt,
  };
}

/**
 * Single-source permission approval request emitted by Worker drivers/adapters.
 * `action` is strictly required to align with `PermissionCard.action`.
 */
export interface WorkerPermissionRequest {
  readonly requestId: string;
  readonly toolName: string;
  readonly target: string;
  readonly action: string;
  readonly reason?: string;
  readonly items?: readonly string[];
}

export interface AdapterUsageReport {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly costUsd?: number;
}

export type AdapterStreamEvent =
  | {
      readonly type: 'session.ready';
      readonly sessionId: string;
      readonly model?: string;
    }
  | { readonly type: 'thinking.delta'; readonly text: string }
  | { readonly type: 'text.delta'; readonly text: string }
  | {
      readonly type: 'plan.updated';
      readonly steps: readonly {
        readonly title: string;
        readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
      }[];
    }
  | {
      readonly type: 'tool.started';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly inputSummary?: string;
    }
  | {
      readonly type: 'tool.output';
      readonly toolCallId: string;
      readonly chunk: string;
      readonly truncated?: boolean;
    }
  | {
      readonly type: 'tool.finished';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly ok: boolean;
      readonly outputSummary?: string;
    }
  | {
      readonly type: 'diff.updated';
      readonly files: readonly {
        readonly relativePath: string;
        readonly kind: 'added' | 'modified' | 'deleted' | 'renamed';
        readonly diff?: string;
      }[];
    }
  | { readonly type: 'usage.reported'; readonly usage: AdapterUsageReport }
  | {
      readonly type: 'rate_limited';
      readonly retryAfterMs?: number;
      readonly bucketHint?: string;
      readonly message?: string;
    }
  | {
      readonly type: 'turn.finished';
      readonly status: 'completed' | 'failed' | 'aborted';
      readonly text?: string;
      readonly error?: string;
    };

export type CoreScheduleEvent =
  | {
      readonly type: 'run.queued';
      readonly runId: string;
      readonly queuePosition: number;
      readonly blockedBy: readonly string[];
    }
  | {
      readonly type: 'run.started';
      readonly runId: string;
      readonly leaseId: string;
      readonly buckets: readonly string[];
    }
  | {
      readonly type: 'run.suspended';
      readonly runId: string;
      readonly policy: WaitingSlotPolicy;
      readonly releasedBuckets: readonly string[];
    }
  | {
      readonly type: 'run.resumed';
      readonly runId: string;
      readonly reacquiredBuckets: readonly string[];
    }
  | {
      readonly type: 'run.cancelling';
      readonly runId: string;
      readonly reason?: string;
    }
  | {
      readonly type: 'run.aborted';
      readonly runId: string;
      readonly confirmed: boolean;
      readonly reason?: string;
    };

export interface WorkerDriverHooks {
  readonly onStreamEvent?: (event: AdapterStreamEvent) => void;
  readonly onScheduleEvent?: (event: CoreScheduleEvent) => void;
  /**
   * Single-source permission approval gate.
   * Drivers/adapters MUST route every approval through this hook and accept strictly `'allow-once' | 'deny'`.
   */
  readonly requestPermission: (
    request: WorkerPermissionRequest,
    signal?: AbortSignal,
  ) => Promise<PermissionReply>;
}

export interface SlotLease {
  readonly leaseId: string;
  readonly runId: string;
  readonly buckets: readonly string[];
  readonly acquiredAtMs: number;
  readonly waitingSlotPolicy: WaitingSlotPolicy;
  readonly released: boolean;
  readonly suspended: boolean;
  /** Temporarily releases slots according to `waitingSlotPolicy` while waiting for user input. */
  suspendForWaiting(): readonly string[];
  /** Atomically reacquires slots released during `suspendForWaiting()`. */
  resumeFromWaiting(signal?: AbortSignal): Promise<readonly string[]>;
  /** Idempotently releases all currently held buckets. Must only be called after confirmed worker exit. */
  release(): void;
}

export interface WorkerEffectiveModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly effort?: string;
}

export interface WorkerRunResult {
  readonly runId: string;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly text?: string;
  readonly error?: string;
  readonly sessionId?: string;
  readonly effectiveModel?: WorkerEffectiveModel;
  readonly usage?: AdapterUsageReport;
}

export interface WorkerRunHandle {
  readonly runId: string;
  readonly sessionId?: string;
  /** Optional OS process ID for external worker runs (used by unconfirmed-cancel liveness reaper). */
  readonly pid?: number;
  readonly done: Promise<WorkerRunResult>;
  cancel(reason?: string): Promise<{ readonly confirmed: boolean }>;
  /** Optional forced process-tree termination hook (used when an unconfirmed cancel exceeds max age). */
  terminateTree?(reason?: string): Promise<{ readonly confirmed: boolean }>;
}

export interface WorkerTurnRequest {
  readonly runId: string;
  readonly profileId: string;
  readonly prompt: string;
  readonly workspaceDir: string;
  readonly access: WorkerAccessMode;
  readonly target: WorkerTargetSpec;
  readonly sessionId?: string;
  readonly title?: string;
  readonly signal?: AbortSignal;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface ExternalTurnRequest extends Omit<WorkerTurnRequest, 'target'> {
  readonly target: ExternalWorkerTargetSpec;
}

export interface WorkerDriver {
  readonly kind: 'builtin' | 'external';
  readonly waitingSlotPolicy: WaitingSlotPolicy;
  readonly processOwnership: ProcessOwnership;
  startTurn(
    request: WorkerTurnRequest,
    hooks: WorkerDriverHooks,
  ): Promise<WorkerRunHandle>;
  dispose(reason?: string): Promise<void>;
}

export interface ExternalAgentAdapter {
  readonly backendId: ExternalBackendId;
  readonly waitingSlotPolicy: WaitingSlotPolicy;
  readonly processOwnership: ProcessOwnership;
  /** Optional host env keys / trailing-`*` prefixes explicitly passed through to child processes. */
  readonly passthroughEnvKeys?: readonly string[];
  /** Runtime probe; `resolvedExecutable` must never leave Core/Main. */
  probe(signal?: AbortSignal): Promise<ExternalWorkerProbe>;
  startTurn(
    request: ExternalTurnRequest,
    hooks: WorkerDriverHooks,
  ): Promise<WorkerRunHandle>;
  dispose(reason?: string): Promise<void>;
}
