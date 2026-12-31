import type { Timestamp } from './conversation.js';
import type { Cursor } from './events.js';
import type { SwarmLimits } from './swarm.js';
import type { Task } from './workspace.js';

export type ExternalBackendId =
  | 'acp:agy'
  | 'acp:gemini'
  | 'acp:claude'
  | 'acp:codex'
  | 'acp:opencode'
  | 'native:claude-sdk'
  | 'native:codex-app-server'
  | `cli-ndjson:${'agy' | 'codex' | 'claude' | 'gemini'}`;

export type AuthMode = 'api-key' | 'cloud-iam' | 'local-cli-session';

export type WorkerCostTier = 'low' | 'medium' | 'high';

export type WorkerRoleHint =
  'bunny' | 'planner' | 'worker' | 'detail' | 'verifier' | 'custom';

export type WorkerRoutingMode =
  'static-roles' | 'profiles-only' | 'profiles-and-allowlist';

export type WorkerAccessMode = 'read' | 'read-write';

export type WorkerSandboxMode =
  'read-only' | 'workspace-write' | 'host-controlled';

export type WorkerApprovalPolicy =
  'host-interactive' | 'auto-edit' | 'read-only';

/**
 * Task lifecycle state for Unified Worker orchestration.
 * Wave 3 promoted `'cancelling'` directly into `Task['state']`.
 */
export type WorkerTaskState = Task['state'];

export interface BuiltinWorkerTargetSpec {
  readonly kind: 'builtin';
  readonly providerId: string;
  readonly modelId: string;
  /** `''` explicitly disables thinking; omitted inherits model default. */
  readonly variant?: string;
  readonly effort?: string;
  readonly agentName?: string;
  readonly access?: WorkerAccessMode;
  readonly authMode?: AuthMode;
}

export interface ExternalWorkerModelSpec {
  readonly providerId?: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly effort?: string;
}

export interface ExternalWorkerTargetSpec {
  readonly kind: 'external';
  readonly backendId: ExternalBackendId;
  readonly authMode: AuthMode;
  readonly model?: ExternalWorkerModelSpec;
  readonly access: WorkerAccessMode;
  readonly sandboxMode: WorkerSandboxMode;
  readonly approvalPolicy: WorkerApprovalPolicy;
  /** Strictly sourced from user-persisted profile settings; NEVER accepted from LLM dispatch input. */
  readonly extraArgs?: readonly string[];
}

export type WorkerTargetSpec =
  BuiltinWorkerTargetSpec | ExternalWorkerTargetSpec;

export interface WorkerProfile {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly enabled: boolean;
  /** True when projected automatically from the 4 static role models (`bunny`/`planner`/`worker`/`detail`). */
  readonly builtinDefault?: boolean;
  readonly roleHint: WorkerRoleHint;
  readonly target: WorkerTargetSpec;
  readonly costTier: WorkerCostTier;
  readonly strengths?: readonly string[];
  readonly fallbackProfileIds?: readonly string[];
  readonly maxConcurrencyOverride?: number;
  readonly budgetCapUsdPerTask?: number;
}

export interface WorkerBuiltinProfileOverride {
  readonly enabled?: boolean;
  readonly maxConcurrencyOverride?: number;
  readonly fallbackProfileIds?: readonly string[];
}

export interface WorkerRoutingPolicy {
  /** Default `'profiles-only'` prevents hallucinated model strings and runaway billing. */
  readonly mode: WorkerRoutingMode;
  readonly autoFallback: boolean;
  /** Defaults to `false`: fallback chains must NEVER silently upgrade `costTier` (`low` -> `high`). */
  readonly allowCostTierUpgradeOnFallback?: boolean;
  /** Qualified `<providerId>/<modelId>` allowlist used only when `mode === 'profiles-and-allowlist'`. */
  readonly modelAllowlist?: readonly string[];
  /** Qualified `<providerId>/<modelId>` denylist always rejected across dynamic routing. */
  readonly modelDenylist?: readonly string[];
}

export type WorkerConcurrencyDimension =
  | 'global'
  | 'backend'
  | 'adapter'
  | 'provider'
  | 'model'
  | 'profile'
  | 'external-pool'
  | 'workspace';

export interface WorkerConcurrencyConfig {
  /** Global max concurrent workers across all dimensions (default: 4, valid range: 1..32). */
  readonly globalMaxConcurrent: number;
  /** Per-backend-kind limits (e.g. `builtin`, `external-acp`, `external-native`, `external-cli`). */
  readonly backendLimits: Readonly<Record<string, number>>;
  /** Per-external-adapter limits keyed by `ExternalBackendId` (e.g. `acp:claude: 2`). */
  readonly adapterLimits: Readonly<Record<string, number>>;
  /**
   * Per `<providerId>:<authMode>` or wildcard `*:<authMode>` limits.
   * Defaults `*:local-cli-session` conservatively to 1..2.
   */
  readonly providerAuthLimits: Readonly<Record<string, number>>;
  /** Per `<providerId>/<modelId>` or `<modelId>` limits. */
  readonly modelLimits: Readonly<Record<string, number>>;
  /** Per `profileId` limits. */
  readonly profileLimits: Readonly<Record<string, number>>;
  /** Maximum total resident external worker processes in the pool (default: 4, range: 1..32). */
  readonly externalPoolMaxProcesses: number;
  /** Idle TTL in milliseconds before pooled external worker processes are recycled (default: 300_000). */
  readonly externalPoolIdleTtlMs: number;
}

export interface WorkerSettings {
  readonly routingPolicy: WorkerRoutingPolicy;
  readonly concurrency: WorkerConcurrencyConfig;
  readonly customProfiles: readonly WorkerProfile[];
  readonly builtinProfileOverrides?: Readonly<
    Record<string, WorkerBuiltinProfileOverride>
  >;
  /**
   * Optional explicit absolute base directory for isolated worker/swarm Git worktrees.
   * Defaults to `<parent of dataDir>/<basename(dataDir)>-worktrees` outside `dataDir`.
   * Applied on Core startup; changes take effect after restarting Core.
   */
  readonly worktreeRoot?: string;
  /** Optional default per-swarm limits (`maxTurns`, `maxMembers`, `maxStallNudges`, `maxBodyChars`). */
  readonly swarmLimits?: SwarmLimits;
}

export interface WorkerBucketOccupancy {
  readonly bucketKey: string;
  readonly dimension: WorkerConcurrencyDimension;
  readonly limit: number;
  readonly active: number;
  /** Occupancy mirrored from external/native execution systems (e.g. native Bunny assignments). */
  readonly mirroredActive: number;
  /** Number of queued runs currently blocked by this bucket. */
  readonly queued: number;
  /** ISO timestamp until which this bucket is cooled down after 429 rate-limiting. */
  readonly cooldownUntil?: Timestamp;
}

export interface WorkerOccupancySnapshot {
  readonly updatedAt: Timestamp;
  readonly globalActive: number;
  readonly globalMirroredActive: number;
  readonly globalLimit: number;
  readonly queuedCount: number;
  readonly waitingCount: number;
  readonly buckets: readonly WorkerBucketOccupancy[];
}

/**
 * Renderer-safe public external adapter probe snapshot.
 * Host-private fields such as `resolvedExecutable` MUST NEVER exist on this contract.
 */
export interface ExternalWorkerProbePublic {
  readonly backendId: ExternalBackendId;
  readonly available: boolean;
  readonly healthy: boolean;
  readonly version?: string;
  readonly authStatus: 'ready' | 'unauthenticated' | 'unknown' | 'unsupported';
  readonly supportsDynamicModel: boolean;
  readonly supportsEffort: boolean;
  readonly reason?: string;
  readonly checkedAt: Timestamp;
}

export interface WorkerProfilesResponse {
  readonly routingPolicy: WorkerRoutingPolicy;
  /** Full effective catalog: built-in 4-tier role profiles + validated custom profiles. */
  readonly profiles: readonly WorkerProfile[];
  /** Persisted user-defined custom profiles only. */
  readonly customProfiles: readonly WorkerProfile[];
  readonly builtinProfileOverrides?: Readonly<
    Record<string, WorkerBuiltinProfileOverride>
  >;
}

export interface WorkerProfilesUpdateInput {
  readonly routingPolicy?: WorkerRoutingPolicy;
  readonly customProfiles?: readonly WorkerProfile[];
  readonly builtinProfileOverrides?: Readonly<
    Record<string, WorkerBuiltinProfileOverride>
  >;
}

export type WorkerLimitRecordUpdate = Readonly<Record<string, number | null>>;

export interface WorkerConcurrencyUpdateInput {
  readonly globalMaxConcurrent?: number;
  readonly backendLimits?: WorkerLimitRecordUpdate;
  readonly adapterLimits?: WorkerLimitRecordUpdate;
  readonly providerAuthLimits?: WorkerLimitRecordUpdate;
  readonly modelLimits?: WorkerLimitRecordUpdate;
  readonly profileLimits?: WorkerLimitRecordUpdate;
  readonly externalPoolMaxProcesses?: number;
  readonly externalPoolIdleTtlMs?: number;
}

export interface WorkerAdaptersResponse {
  /** Strictly Renderer-safe public adapter probes (never includes `resolvedExecutable`). */
  readonly adapters: readonly ExternalWorkerProbePublic[];
}

export interface RetainedWorktreeRecord {
  readonly id: string;
  readonly swarmId: string;
  readonly swarmTitle: string;
  readonly memberId: string;
  readonly memberName: string;
  readonly sourceWorkspacePath: string;
  readonly worktreePath: string;
  readonly branch?: string;
  readonly baseRevision?: string;
  readonly reason: string;
  readonly retainedAt: Timestamp;
  readonly existsOnDisk: boolean;
  readonly hasActiveOwner: boolean;
  readonly dirty: boolean;
  readonly unmergedCommits: number;
  readonly inspectionFailed: boolean;
  readonly diffStat?: string;
}

export interface RetainedWorktreesResponse {
  readonly worktrees: readonly RetainedWorktreeRecord[];
}

export interface RetainedWorktreeCleanupInput {
  readonly force?: boolean;
}

export interface RetainedWorktreeCleanupResult {
  readonly id: string;
  readonly worktreePath: string;
  readonly cleaned: boolean;
  readonly forced: boolean;
}

/**
 * Worker-scoped SSE event union, promoted into `CoreEvent` in Wave 3.
 */
export type WorkerCoreEvent =
  | {
      readonly cursor?: Cursor;
      readonly at: Timestamp;
      readonly type: 'worker.occupancy.changed';
      readonly occupancy: WorkerOccupancySnapshot;
    }
  | {
      readonly cursor: Cursor;
      readonly at: Timestamp;
      readonly type: 'worker.task.state';
      readonly taskId: string;
      readonly state: WorkerTaskState;
      readonly resolvedProfileId?: string;
      readonly fallbackFrom?: string;
    };
