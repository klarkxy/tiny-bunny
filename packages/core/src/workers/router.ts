import type {
  ExternalWorkerProbePublic,
  WorkerAccessMode,
  WorkerCostTier,
  WorkerProfile,
  WorkerRoleHint,
  WorkerRoutingPolicy,
  WorkerTargetSpec,
} from '@tiny-bunny/shared-contract';
import type { RunnableCliModelCatalog } from '../server/cli-account-service.js';
import {
  EXTERNAL_BACKEND_SUPPORTED_EFFORTS,
  isEffortSupportedByExternalBackend,
  isValidModelId,
  isValidProviderId,
  normalizeReasoningEffort,
  VALID_WORKER_REASONING_EFFORTS,
} from './contracts.js';
import {
  BUILTIN_DEFAULT_PROFILE_IDS,
  checkProfileDenylist,
  createDefaultWorkerRoutingPolicy,
  isModelBlockedByDenylist,
  normalizeModelPattern,
  normalizeWorkerProviderId,
  READONLY_BUILTIN_WORKER_AGENTS,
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
  | 'MODEL_NOT_RUNNABLE'
  | 'UNSUPPORTED_OVERRIDE'
  | 'ACCESS_CONSTRAINT_UNSATISFIED';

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

function hasWhitespaceOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/u.test(value);
}

function parseQualifiedModel(
  raw: string,
): { readonly providerId: string; readonly modelId: string } | undefined {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    hasWhitespaceOrControlChar(trimmed)
  ) {
    return undefined;
  }
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
  const rawProvider = trimmed.slice(0, slash).trim();
  const modelId = trimmed.slice(slash + 1).trim();
  if (!isValidProviderId(rawProvider) || !isValidModelId(modelId)) {
    return undefined;
  }
  const providerId = normalizeWorkerProviderId(rawProvider);
  if (!providerId) return undefined;
  return { providerId, modelId };
}

function applyTargetConstraints(
  target: WorkerTargetSpec,
  options: {
    readonly requiredAccess?: WorkerAccessMode;
    readonly effort?: string;
    readonly variant?: string;
    readonly rejectWritableFallback?: boolean;
    readonly externalProbe?: ExternalWorkerProbePublic;
  },
):
  | { readonly ok: true; readonly target: WorkerTargetSpec }
  | {
      readonly ok: false;
      readonly code: 'ACCESS_CONSTRAINT_UNSATISFIED' | 'UNSUPPORTED_OVERRIDE';
      readonly reason: string;
    } {
  let nextTarget: WorkerTargetSpec = target;
  const effectiveAccess: WorkerAccessMode =
    options.requiredAccess === 'read' || target.access === 'read'
      ? 'read'
      : (target.access ?? 'read-write');

  if (effectiveAccess === 'read') {
    if (options.rejectWritableFallback && target.access !== 'read') {
      return {
        ok: false,
        code: 'ACCESS_CONSTRAINT_UNSATISFIED',
        reason:
          'Fallback candidate does not declare read-only access and cannot replace a read-only profile.',
      };
    }
    if (nextTarget.kind === 'builtin') {
      const explicitAgent = nextTarget.agentName?.trim();
      if (explicitAgent && !READONLY_BUILTIN_WORKER_AGENTS.has(explicitAgent)) {
        return {
          ok: false,
          code: 'ACCESS_CONSTRAINT_UNSATISFIED',
          reason: `Builtin target uses writable agent "${explicitAgent}" and cannot satisfy read-only access.`,
        };
      }
      nextTarget = { ...nextTarget, access: 'read' };
    } else {
      nextTarget = {
        ...nextTarget,
        access: 'read',
        sandboxMode: 'read-only' as const,
        approvalPolicy: 'read-only' as const,
      };
    }
  } else if (options.requiredAccess) {
    nextTarget = { ...nextTarget, access: effectiveAccess };
  }

  const cleanEffortRaw = options.effort?.trim();
  const normalizedEffort = cleanEffortRaw
    ? normalizeReasoningEffort(cleanEffortRaw)
    : undefined;
  if (cleanEffortRaw && !normalizedEffort) {
    return {
      ok: false,
      code: 'UNSUPPORTED_OVERRIDE',
      reason: `Invalid reasoningEffort "${cleanEffortRaw}": expected one of ${VALID_WORKER_REASONING_EFFORTS.join(', ')}.`,
    };
  }
  const hasEffortOrVariant =
    Boolean(normalizedEffort) || options.variant !== undefined;
  if (!hasEffortOrVariant) {
    return { ok: true, target: nextTarget };
  }

  if (nextTarget.kind === 'builtin') {
    return {
      ok: true,
      target: {
        ...nextTarget,
        ...(normalizedEffort ? { effort: normalizedEffort } : {}),
        ...(options.variant !== undefined ? { variant: options.variant } : {}),
      },
    };
  }

  if (!nextTarget.model) {
    return {
      ok: false,
      code: 'UNSUPPORTED_OVERRIDE',
      reason: `External backend "${nextTarget.backendId}" has no explicit model and cannot apply requested reasoningEffort/variant overrides.`,
    };
  }
  if (normalizedEffort && options.externalProbe?.supportsEffort === false) {
    return {
      ok: false,
      code: 'UNSUPPORTED_OVERRIDE',
      reason: `External backend "${nextTarget.backendId}" does not support reasoningEffort overrides.`,
    };
  }
  if (
    normalizedEffort &&
    !isEffortSupportedByExternalBackend(nextTarget.backendId, normalizedEffort)
  ) {
    return {
      ok: false,
      code: 'UNSUPPORTED_OVERRIDE',
      reason: `External backend "${nextTarget.backendId}" does not support reasoningEffort "${normalizedEffort}" (supported: ${EXTERNAL_BACKEND_SUPPORTED_EFFORTS[nextTarget.backendId].join(', ')}).`,
    };
  }

  return {
    ok: true,
    target: {
      ...nextTarget,
      model: {
        ...nextTarget.model,
        ...(normalizedEffort ? { effort: normalizedEffort } : {}),
        ...(options.variant !== undefined ? { variant: options.variant } : {}),
      },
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
    const selectable = this.deps.registry.listSelectableProfiles(policy);
    const availableProfiles = summarizeAvailableProfiles(selectable);

    const requestedProfileId = request.workerProfileId?.trim() || undefined;
    const requestedModel = request.model?.trim() || undefined;

    if (
      request.reasoningEffort !== undefined &&
      request.reasoningEffort.trim() !== '' &&
      normalizeReasoningEffort(request.reasoningEffort) === undefined
    ) {
      return {
        ok: false,
        code: 'INVALID_MODEL_SPEC',
        message: `Invalid reasoningEffort "${request.reasoningEffort}": expected one of ${VALID_WORKER_REASONING_EFFORTS.join(', ')}.`,
        availableProfiles,
      };
    }

    if (
      requestedModel !== undefined &&
      (requestedModel.startsWith('-') ||
        hasWhitespaceOrControlChar(requestedModel))
    ) {
      return {
        ok: false,
        code: 'INVALID_MODEL_SPEC',
        message: `Invalid model "${requestedModel}": must not start with "-" or contain whitespace/control characters.`,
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

    const requiredAccess: WorkerAccessMode | undefined =
      request.access === 'read' || requested.target.access === 'read'
        ? 'read'
        : request.access;

    const health = this.deps.registry.evaluateProfileHealth(requested);
    const deniedReason =
      requested.enabled && health.healthy
        ? checkProfileDenylist(requested, policy)
        : undefined;

    let primaryCode: WorkerRouteErrorCode | undefined;
    let primaryReason: string | undefined;

    if (!requested.enabled) {
      primaryCode = 'PROFILE_DISABLED';
      primaryReason = `Worker profile "${requested.id}" is disabled.`;
    } else if (!health.healthy) {
      primaryCode = 'PROFILE_UNHEALTHY';
      primaryReason =
        health.reason ?? `Worker profile "${requested.id}" is unhealthy.`;
    } else if (deniedReason) {
      primaryCode = 'MODEL_DENIED';
      primaryReason = deniedReason;
    } else {
      const externalProbe =
        requested.target.kind === 'external'
          ? this.deps.registry.getExternalAdapterProbe(
              requested.target.backendId,
            )
          : undefined;
      const constrained = applyTargetConstraints(requested.target, {
        ...(requiredAccess ? { requiredAccess } : {}),
        ...(request.reasoningEffort !== undefined
          ? { effort: request.reasoningEffort }
          : {}),
        ...(request.variant !== undefined ? { variant: request.variant } : {}),
        ...(externalProbe ? { externalProbe } : {}),
      });
      if (constrained.ok) {
        return {
          ok: true,
          resolvedProfileId: requested.id,
          profile: requested,
          target: constrained.target,
          costTier: requested.costTier,
        };
      }
      primaryCode = constrained.code;
      primaryReason = constrained.reason;
    }

    if (!policy.autoFallback) {
      return {
        ok: false,
        code: primaryCode,
        message: primaryReason,
        availableProfiles,
      };
    }

    const fallbackOutcome = this.findControlledFallback(
      requested,
      policy,
      request,
      requiredAccess,
    );
    if (fallbackOutcome.selected && fallbackOutcome.target) {
      const selected = fallbackOutcome.selected;
      return {
        ok: true,
        resolvedProfileId: selected.id,
        fallbackFrom: requested.id,
        profile: selected,
        target: fallbackOutcome.target,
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
   * Strictly prevents:
   * - silent cost-tier upgrades (`low` -> `medium`/`high`, `medium` -> `high`) unless allowed;
   * - escalating a read-only origin/request into a read-write fallback;
   * - routing to custom profiles when `policy.mode === 'static-roles'`;
   * - silently dropping requested `reasoningEffort`/`variant` overrides.
   */
  private findControlledFallback(
    origin: WorkerProfile,
    policy: WorkerRoutingPolicy,
    request: WorkerRouteRequest,
    requiredAccess: WorkerAccessMode | undefined,
  ): {
    readonly selected?: WorkerProfile;
    readonly target?: WorkerTargetSpec;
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

      if (policy.mode === 'static-roles' && candidate.builtinDefault !== true) {
        rejected.push({
          profileId: candidate.id,
          reason:
            'Custom fallback profiles are forbidden while routingPolicy.mode is "static-roles".',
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

      const deniedReason = checkProfileDenylist(candidate, policy);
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

      const candidateProbe =
        candidate.target.kind === 'external'
          ? this.deps.registry.getExternalAdapterProbe(
              candidate.target.backendId,
            )
          : undefined;
      const constrained = applyTargetConstraints(candidate.target, {
        ...(requiredAccess ? { requiredAccess } : {}),
        ...(request.reasoningEffort !== undefined
          ? { effort: request.reasoningEffort }
          : {}),
        ...(request.variant !== undefined ? { variant: request.variant } : {}),
        ...(candidateProbe ? { externalProbe: candidateProbe } : {}),
        rejectWritableFallback: requiredAccess === 'read',
      });
      if (!constrained.ok) {
        rejected.push({
          profileId: candidate.id,
          reason: constrained.reason,
        });
        for (const nextId of candidate.fallbackProfileIds ?? []) {
          if (!visited.has(nextId)) queue.push(nextId);
        }
        continue;
      }

      return { selected: candidate, target: constrained.target, rejected };
    }

    return { rejected };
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
    if (
      isModelBlockedByDenylist(qualified, parsed.modelId, policy.modelDenylist)
    ) {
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
    const normalizedAdHocEffort = request.reasoningEffort?.trim()
      ? normalizeReasoningEffort(request.reasoningEffort)
      : undefined;
    const target: WorkerTargetSpec = {
      kind: 'builtin',
      providerId: parsed.providerId,
      modelId: parsed.modelId,
      ...(request.variant !== undefined ? { variant: request.variant } : {}),
      ...(normalizedAdHocEffort ? { effort: normalizedAdHocEffort } : {}),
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
