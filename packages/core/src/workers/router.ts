import type {
  WorkerAccessMode,
  WorkerCostTier,
  WorkerProfile,
  WorkerRoleHint,
  WorkerRoutingPolicy,
  WorkerTargetSpec,
} from '@tiny-bunny/shared-contract';
import type { RunnableCliModelCatalog } from '../server/cli-account-service.js';
import { inferExternalProviderKey } from './concurrency-scheduler.js';
import {
  BUILTIN_DEFAULT_PROFILE_IDS,
  createDefaultWorkerRoutingPolicy,
  normalizeWorkerProviderId,
} from './defaults.js';
import {
  isBuiltinModelRunnableInCatalog,
  type WorkerProfileRegistry,
} from './profile-registry.js';

export type WorkerRouteErrorCode =
  | 'DYNAMIC_ROUTING_DISABLED'
  | 'RAW_MODEL_OVERRIDE_FORBIDDEN'
  | 'UNKNOWN_PROFILE'
  | 'PROFILE_DISABLED'
  | 'PROFILE_UNHEALTHY'
  | 'NO_HEALTHY_FALLBACK'
  | 'INVALID_MODEL_SPEC'
  | 'MODEL_DENIED'
  | 'MODEL_NOT_ALLOWLISTED'
  | 'MODEL_NOT_RUNNABLE';

export interface AvailableWorkerProfileSummary {
  readonly id: string;
  readonly name: string;
  readonly roleHint: WorkerRoleHint;
  readonly costTier: WorkerCostTier;
  readonly targetKind: 'builtin' | 'external';
}

export interface RejectedFallbackCandidate {
  readonly profileId: string;
  readonly reason: string;
}

export interface WorkerRouteRequest {
  readonly workerProfileId?: string;
  /** Qualified `<providerId>/<modelId>`, only permitted in `profiles-and-allowlist` mode. */
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly variant?: string;
  readonly roleHint?: WorkerRoleHint;
  readonly access?: WorkerAccessMode;
}

export interface WorkerRouteSuccess {
  readonly ok: true;
  readonly resolvedProfileId: string;
  readonly fallbackFrom?: string;
  readonly profile: WorkerProfile;
  readonly target: WorkerTargetSpec;
  readonly costTier: WorkerCostTier;
  readonly rejectedFallbacks?: readonly RejectedFallbackCandidate[];
}

export interface WorkerRouteFailure {
  readonly ok: false;
  readonly code: WorkerRouteErrorCode;
  readonly message: string;
  readonly availableProfiles: readonly AvailableWorkerProfileSummary[];
  readonly runnableModels?: readonly string[];
  readonly rejectedFallbacks?: readonly RejectedFallbackCandidate[];
}

export type WorkerRouteResult = WorkerRouteSuccess | WorkerRouteFailure;

export interface WorkerRouterDeps {
  readonly registry: WorkerProfileRegistry;
  readonly getRoutingPolicy: () => WorkerRoutingPolicy;
  readonly getRunnableCliModelCatalog: () => RunnableCliModelCatalog;
}

const COST_TIER_RANK: Record<WorkerCostTier, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

function defaultProfileIdForRole(roleHint: WorkerRoleHint | undefined): string {
  switch (roleHint) {
    case 'bunny':
      return BUILTIN_DEFAULT_PROFILE_IDS.bunny;
    case 'planner':
      return BUILTIN_DEFAULT_PROFILE_IDS.planner;
    case 'detail':
      return BUILTIN_DEFAULT_PROFILE_IDS.detail;
    default:
      return BUILTIN_DEFAULT_PROFILE_IDS.worker;
  }
}

function summarizeAvailableProfiles(
  profiles: readonly WorkerProfile[],
): readonly AvailableWorkerProfileSummary[] {
  return profiles.map((p) => ({
    id: p.id,
    name: p.name,
    roleHint: p.roleHint,
    costTier: p.costTier,
    targetKind: p.target.kind,
  }));
}

function parseQualifiedModel(
  raw: string,
): { readonly providerId: string; readonly modelId: string } | undefined {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
  const providerId = normalizeWorkerProviderId(trimmed.slice(0, slash));
  const modelId = trimmed.slice(slash + 1).trim();
  if (!providerId || !modelId || modelId.includes('/')) return undefined;
  return { providerId, modelId };
}

function normalizeModelPattern(pattern: string): string {
  const trimmed = pattern.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0) return trimmed;
  return `${normalizeWorkerProviderId(trimmed.slice(0, slash))}/${trimmed.slice(slash + 1).trim()}`;
}

function applyOptionalEffortAndVariant(
  target: WorkerTargetSpec,
  effort: string | undefined,
  variant: string | undefined,
): WorkerTargetSpec {
  const cleanEffort = effort?.trim();
  if (!cleanEffort && variant === undefined) return target;
  if (target.kind === 'builtin') {
    return {
      ...target,
      ...(cleanEffort ? { effort: cleanEffort } : {}),
      ...(variant !== undefined ? { variant } : {}),
    };
  }
  if (!target.model) return target;
  return {
    ...target,
    model: {
      ...target.model,
      ...(cleanEffort ? { effort: cleanEffort } : {}),
      ...(variant !== undefined ? { variant } : {}),
    },
  };
}

/**
 * Enforces `WorkerRoutingPolicy` (`static-roles` / `profiles-only` / `profiles-and-allowlist`),
 * rejects hallucinated/disabled/unhealthy targets BEFORE worktree creation, and executes
 * controlled `fallbackProfileIds` chains that NEVER silently upgrade `costTier`.
 */
export class WorkerRouter {
  private readonly deps: WorkerRouterDeps;

  constructor(deps: WorkerRouterDeps) {
    this.deps = deps;
  }

  resolve(request: WorkerRouteRequest = {}): WorkerRouteResult {
    const policy =
      this.deps.getRoutingPolicy() ?? createDefaultWorkerRoutingPolicy();
    const healthyEnabled = this.deps.registry.listHealthyEnabledProfiles();
    const availableProfiles = summarizeAvailableProfiles(healthyEnabled);

    const requestedProfileId = request.workerProfileId?.trim() || undefined;
    const requestedModel = request.model?.trim() || undefined;

    if (
      request.reasoningEffort !== undefined &&
      request.reasoningEffort.trim() !== '' &&
      !/^[a-z0-9_-]{1,32}$/iu.test(request.reasoningEffort.trim())
    ) {
      return {
        ok: false,
        code: 'INVALID_MODEL_SPEC',
        message: `Invalid reasoningEffort "${request.reasoningEffort}": expected alphanumeric/hyphen/underscore token.`,
        availableProfiles,
      };
    }

    // Mode 1: static-roles — no dynamic profile or model overrides permitted.
    if (policy.mode === 'static-roles') {
      if (requestedProfileId || requestedModel) {
        return {
          ok: false,
          code: 'DYNAMIC_ROUTING_DISABLED',
          message:
            'Dynamic worker profile/model overrides are disabled while routingPolicy.mode is "static-roles".',
          availableProfiles,
        };
      }
      const staticId = defaultProfileIdForRole(request.roleHint);
      return this.resolveProfileById(
        staticId,
        request,
        policy,
        availableProfiles,
      );
    }

    // Mode 2: profiles-only (default) — raw model overrides forbidden.
    if (policy.mode === 'profiles-only') {
      if (requestedModel) {
        return {
          ok: false,
          code: 'RAW_MODEL_OVERRIDE_FORBIDDEN',
          message: `Raw model override "${requestedModel}" is forbidden in "profiles-only" mode. Choose an enabled workerProfileId from availableProfiles.`,
          availableProfiles,
        };
      }
      const targetId =
        requestedProfileId ?? defaultProfileIdForRole(request.roleHint);
      return this.resolveProfileById(
        targetId,
        request,
        policy,
        availableProfiles,
      );
    }

    // Mode 3: profiles-and-allowlist — supports both profile IDs and allowlisted runnable raw models.
    if (requestedModel) {
      return this.resolveAdHocModel(
        requestedModel,
        request,
        policy,
        availableProfiles,
      );
    }

    const targetId =
      requestedProfileId ?? defaultProfileIdForRole(request.roleHint);
    return this.resolveProfileById(
      targetId,
      request,
      policy,
      availableProfiles,
    );
  }

  private resolveProfileById(
    profileId: string,
    request: WorkerRouteRequest,
    policy: WorkerRoutingPolicy,
    availableProfiles: readonly AvailableWorkerProfileSummary[],
  ): WorkerRouteResult {
    const requested = this.deps.registry.getProfile(profileId);
    if (!requested) {
      // Never auto-fallback on completely unknown/hallucinated IDs: force fast structured correction.
      return {
        ok: false,
        code: 'UNKNOWN_PROFILE',
        message: `Worker profile "${profileId}" does not exist. Select one of the availableProfiles.`,
        availableProfiles,
      };
    }

    const health = this.deps.registry.evaluateProfileHealth(requested);
    const deniedReason =
      requested.enabled && health.healthy
        ? this.checkDenylistForProfile(requested, policy)
        : undefined;
    if (requested.enabled && health.healthy && !deniedReason) {
      return {
        ok: true,
        resolvedProfileId: requested.id,
        profile: requested,
        target: applyOptionalEffortAndVariant(
          requested.target,
          request.reasoningEffort,
          request.variant,
        ),
        costTier: requested.costTier,
      };
    }

    const primaryReason = !requested.enabled
      ? `Worker profile "${requested.id}" is disabled.`
      : deniedReason
        ? deniedReason
        : (health.reason ?? `Worker profile "${requested.id}" is unhealthy.`);
    const primaryCode: WorkerRouteErrorCode = !requested.enabled
      ? 'PROFILE_DISABLED'
      : deniedReason
        ? 'MODEL_DENIED'
        : 'PROFILE_UNHEALTHY';

    if (!policy.autoFallback) {
      return {
        ok: false,
        code: primaryCode,
        message: primaryReason,
        availableProfiles,
      };
    }

    const fallbackOutcome = this.findControlledFallback(requested, policy);
    if (fallbackOutcome.selected) {
      const selected = fallbackOutcome.selected;
      return {
        ok: true,
        resolvedProfileId: selected.id,
        fallbackFrom: requested.id,
        profile: selected,
        target: applyOptionalEffortAndVariant(
          selected.target,
          request.reasoningEffort,
          request.variant,
        ),
        costTier: selected.costTier,
        ...(fallbackOutcome.rejected.length > 0
          ? { rejectedFallbacks: fallbackOutcome.rejected }
          : {}),
      };
    }

    return {
      ok: false,
      code: 'NO_HEALTHY_FALLBACK',
      message: `${primaryReason} No eligible fallback profile succeeded.`,
      availableProfiles,
      ...(fallbackOutcome.rejected.length > 0
        ? { rejectedFallbacks: fallbackOutcome.rejected }
        : {}),
    };
  }

  /**
   * Walks `fallbackProfileIds` deterministically with cycle detection.
   * Strictly prevents silent cost-tier upgrades (`low` -> `medium`/`high`, `medium` -> `high`)
   * unless `policy.allowCostTierUpgradeOnFallback === true`.
   */
  private findControlledFallback(
    origin: WorkerProfile,
    policy: WorkerRoutingPolicy,
  ): {
    readonly selected?: WorkerProfile;
    readonly rejected: readonly RejectedFallbackCandidate[];
  } {
    const allowUpgrade = policy.allowCostTierUpgradeOnFallback === true;
    const maxAllowedRank = COST_TIER_RANK[origin.costTier];
    const visited = new Set<string>([origin.id]);
    const queue: string[] = [...(origin.fallbackProfileIds ?? [])];
    const rejected: RejectedFallbackCandidate[] = [];

    while (queue.length > 0) {
      const candidateId = queue.shift()?.trim();
      if (!candidateId || visited.has(candidateId)) continue;
      visited.add(candidateId);

      const candidate = this.deps.registry.getProfile(candidateId);
      if (!candidate) {
        rejected.push({
          profileId: candidateId,
          reason: 'Fallback profile does not exist.',
        });
        continue;
      }

      if (
        !allowUpgrade &&
        COST_TIER_RANK[candidate.costTier] > maxAllowedRank
      ) {
        rejected.push({
          profileId: candidate.id,
          reason: `Blocked silent cost-tier upgrade (${origin.costTier} -> ${candidate.costTier}).`,
        });
        continue;
      }

      const deniedReason = this.checkDenylistForProfile(candidate, policy);
      if (deniedReason) {
        rejected.push({ profileId: candidate.id, reason: deniedReason });
        for (const nextId of candidate.fallbackProfileIds ?? []) {
          if (!visited.has(nextId)) queue.push(nextId);
        }
        continue;
      }

      if (!candidate.enabled) {
        rejected.push({
          profileId: candidate.id,
          reason: 'Fallback profile is disabled.',
        });
        for (const nextId of candidate.fallbackProfileIds ?? []) {
          if (!visited.has(nextId)) queue.push(nextId);
        }
        continue;
      }

      const health = this.deps.registry.evaluateProfileHealth(candidate);
      if (!health.healthy) {
        rejected.push({
          profileId: candidate.id,
          reason: health.reason ?? 'Fallback profile is unhealthy.',
        });
        for (const nextId of candidate.fallbackProfileIds ?? []) {
          if (!visited.has(nextId)) queue.push(nextId);
        }
        continue;
      }

      return { selected: candidate, rejected };
    }

    return { rejected };
  }

  private checkDenylistForProfile(
    profile: WorkerProfile,
    policy: WorkerRoutingPolicy,
  ): string | undefined {
    const denylist = policy.modelDenylist;
    if (!denylist || denylist.length === 0) return undefined;
    const deniedSet = new Set(denylist.map(normalizeModelPattern));
    if (profile.target.kind === 'builtin') {
      const modelId = profile.target.modelId.trim();
      const key = `${normalizeWorkerProviderId(profile.target.providerId)}/${modelId}`;
      if (deniedSet.has(key) || deniedSet.has(modelId)) {
        return `Model "${key}" is blocked by routingPolicy.modelDenylist.`;
      }
    } else if (profile.target.model?.modelId) {
      const modelId = profile.target.model.modelId.trim();
      const providerId = profile.target.model.providerId
        ? normalizeWorkerProviderId(profile.target.model.providerId)
        : inferExternalProviderKey(profile.target.backendId);
      const key = `${providerId}/${modelId}`;
      if (deniedSet.has(key) || deniedSet.has(modelId)) {
        return `Model "${key}" is blocked by routingPolicy.modelDenylist.`;
      }
    }
    return undefined;
  }

  private resolveAdHocModel(
    rawModel: string,
    request: WorkerRouteRequest,
    policy: WorkerRoutingPolicy,
    availableProfiles: readonly AvailableWorkerProfileSummary[],
  ): WorkerRouteResult {
    const parsed = parseQualifiedModel(rawModel);
    const runnableModels = this.deps.registry.listRunnableBuiltinModelKeys();
    if (!parsed) {
      return {
        ok: false,
        code: 'INVALID_MODEL_SPEC',
        message: `Model "${rawModel}" must be formatted as "<providerId>/<modelId>".`,
        availableProfiles,
        runnableModels,
      };
    }

    const qualified = `${parsed.providerId}/${parsed.modelId}`;
    const denylist = (policy.modelDenylist ?? []).map(normalizeModelPattern);
    if (denylist.includes(qualified) || denylist.includes(parsed.modelId)) {
      return {
        ok: false,
        code: 'MODEL_DENIED',
        message: `Model "${qualified}" is blocked by routingPolicy.modelDenylist.`,
        availableProfiles,
        runnableModels,
      };
    }

    const allowlist = (policy.modelAllowlist ?? []).map(normalizeModelPattern);
    // Fail closed: `profiles-and-allowlist` requires an explicit non-empty allowlist match.
    if (allowlist.length === 0 || !allowlist.includes(qualified)) {
      return {
        ok: false,
        code: 'MODEL_NOT_ALLOWLISTED',
        message: `Model "${qualified}" is not permitted by routingPolicy.modelAllowlist.`,
        availableProfiles,
        runnableModels,
      };
    }

    const catalog = this.deps.getRunnableCliModelCatalog();
    const runnableCheck = isBuiltinModelRunnableInCatalog(
      parsed.providerId,
      parsed.modelId,
      catalog,
    );
    if (!runnableCheck.runnable) {
      return {
        ok: false,
        code: 'MODEL_NOT_RUNNABLE',
        message:
          runnableCheck.reason ??
          `Model "${qualified}" is not runnable in the current CLI account catalog.`,
        availableProfiles,
        runnableModels,
      };
    }

    const access: WorkerAccessMode = request.access ?? 'read-write';
    const target: WorkerTargetSpec = {
      kind: 'builtin',
      providerId: parsed.providerId,
      modelId: parsed.modelId,
      ...(request.variant !== undefined ? { variant: request.variant } : {}),
      ...(request.reasoningEffort?.trim()
        ? { effort: request.reasoningEffort.trim() }
        : {}),
      access,
      authMode: 'api-key',
    };
    const resolvedProfileId = `ad-hoc:${qualified}`;
    const syntheticProfile: WorkerProfile = {
      id: resolvedProfileId,
      name: qualified,
      enabled: true,
      roleHint: request.roleHint ?? 'worker',
      costTier: 'medium',
      target,
    };
    return {
      ok: true,
      resolvedProfileId,
      profile: syntheticProfile,
      target,
      costTier: syntheticProfile.costTier,
    };
  }
}
