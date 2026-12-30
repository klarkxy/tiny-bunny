import type {
  ExternalBackendId,
  ExternalWorkerProbePublic,
  ModelSettings,
  WorkerBuiltinProfileOverride,
  WorkerCostTier,
  WorkerProfile,
  WorkerRoutingMode,
  WorkerRoutingPolicy,
  WorkerSettings,
} from '@tiny-bunny/shared-contract';
import type { RunnableCliModelCatalog } from '../server/cli-account-service.js';
import {
  BUILTIN_DEFAULT_PROFILE_IDS,
  checkProfileDenylist,
  createDefaultWorkerSettings,
  isBuiltinTargetAccessCompatible,
  normalizeWorkerProviderId,
} from './defaults.js';

export interface WorkerProfileHealth {
  readonly healthy: boolean;
  readonly reason?: string;
}

export interface EvaluatedWorkerProfile {
  readonly profile: WorkerProfile;
  readonly health: WorkerProfileHealth;
}

export interface WorkerProfileRegistryDeps {
  readonly getModelRoles: () => ModelSettings;
  readonly getWorkerSettings: () => WorkerSettings;
  readonly getRunnableCliModelCatalog: () => RunnableCliModelCatalog;
  readonly getExternalAdapterProbe?: (
    backendId: ExternalBackendId,
  ) => ExternalWorkerProbePublic | undefined;
}

const MAX_SUMMARY_FIELD_CHARS = 80;
const MAX_SUMMARY_DESC_CHARS = 120;

function stripHtmlCommentDelimiters(raw: string): string {
  let current = raw;
  let prev = '';
  while (current !== prev) {
    prev = current;
    current = current.replace(/<!--|-->/gu, ' ');
  }
  return current;
}

function stripControlCharsAndComments(raw: string): string {
  let stripped = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    stripped += code <= 0x1f || code === 0x7f ? ' ' : raw[i];
  }
  return stripHtmlCommentDelimiters(stripped);
}

function sanitizeInlineMarkdown(
  raw: string,
  maxChars: number,
  fallback: string,
): string {
  const cleaned = stripControlCharsAndComments(raw)
    .replace(/[`*_~[\]#>|\\]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Formats a machine-readable identifier (profile ID or model key) as a Markdown inline
 * code span WITHOUT replacing underscores, colons, or slashes, and without truncating.
 */
function formatInlineCodeIdentifier(raw: string, fallback: string): string {
  const clean = stripControlCharsAndComments(raw).trim();
  const value = clean || fallback;
  let longestBacktickRun = 0;
  let currentRun = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '`') {
      currentRun += 1;
      if (currentRun > longestBacktickRun) longestBacktickRun = currentRun;
    } else {
      currentRun = 0;
    }
  }
  const fence = '`'.repeat(longestBacktickRun + 1);
  const needsPadding =
    value.startsWith('`') ||
    value.endsWith('`') ||
    value.startsWith(' ') ||
    value.endsWith(' ');
  return needsPadding
    ? `${fence} ${value} ${fence}`
    : `${fence}${value}${fence}`;
}

export function isBuiltinModelRunnableInCatalog(
  providerId: string,
  modelId: string,
  catalog: RunnableCliModelCatalog,
): { readonly runnable: boolean; readonly reason?: string } {
  const normalizedProvider = normalizeWorkerProviderId(providerId);
  const trimmedModel = modelId.trim();
  if (!normalizedProvider || !trimmedModel) {
    return { runnable: false, reason: 'Missing providerId or modelId.' };
  }
  if (normalizedProvider === 'minimax') {
    if (!catalog.minimaxReady) {
      return {
        runnable: false,
        reason: 'MiniMax credentials or OAuth session are not configured.',
      };
    }
    if (!catalog.minimaxModels.includes(trimmedModel)) {
      return {
        runnable: false,
        reason: `Model "${trimmedModel}" is not in the runnable MiniMax catalog.`,
      };
    }
    return { runnable: true };
  }
  const provider = catalog.providers.find(
    (entry) => entry.id === normalizedProvider,
  );
  if (!provider?.keyConfigured) {
    return {
      runnable: false,
      reason: `Provider "${normalizedProvider}" is not configured or enabled.`,
    };
  }
  if (!provider.models.includes(trimmedModel)) {
    return {
      runnable: false,
      reason: `Model "${normalizedProvider}/${trimmedModel}" is not in the runnable provider catalog.`,
    };
  }
  return { runnable: true };
}

function applyBuiltinOverride(
  base: WorkerProfile,
  override: WorkerBuiltinProfileOverride | undefined,
): WorkerProfile {
  if (!override) return base;
  return {
    ...base,
    ...(override.enabled !== undefined ? { enabled: override.enabled } : {}),
    ...(override.maxConcurrencyOverride !== undefined
      ? { maxConcurrencyOverride: override.maxConcurrencyOverride }
      : {}),
    ...(override.fallbackProfileIds !== undefined
      ? { fallbackProfileIds: [...override.fallbackProfileIds] }
      : {}),
  };
}

/**
 * Projects the 4 static role models (`bunny`, `planner`, `worker`, `detail`) into built-in
 * default WorkerProfiles so all legacy 4-tier configurations seamlessly work with dynamic routing.
 */
export function projectBuiltinRoleProfiles(
  roles: ModelSettings,
  overrides?: Readonly<Record<string, WorkerBuiltinProfileOverride>>,
): readonly WorkerProfile[] {
  const detailModel = roles.detail.inheritWorker
    ? roles.worker
    : roles.detail.model;

  const bunny: WorkerProfile = {
    id: BUILTIN_DEFAULT_PROFILE_IDS.bunny,
    name: 'Bunny Coordinator',
    description: 'Default built-in coordinator model profile.',
    enabled: true,
    builtinDefault: true,
    roleHint: 'bunny',
    costTier: 'medium',
    strengths: ['coordination', 'user-communication'],
    target: {
      kind: 'builtin',
      providerId: normalizeWorkerProviderId(roles.bunny.providerId),
      modelId: roles.bunny.modelId.trim(),
      agentName: 'bunny',
      access: 'read-write',
      authMode: 'api-key',
    },
  };

  const planner: WorkerProfile = {
    id: BUILTIN_DEFAULT_PROFILE_IDS.planner,
    name: 'Planner (Read-Only)',
    description:
      'Built-in read-only reasoning model for architecture and task decomposition.',
    enabled: true,
    builtinDefault: true,
    roleHint: 'planner',
    costTier: 'high',
    strengths: ['planning', 'architecture', 'read-only-analysis'],
    target: {
      kind: 'builtin',
      providerId: normalizeWorkerProviderId(roles.planner.providerId),
      modelId: roles.planner.modelId.trim(),
      agentName: 'planner',
      access: 'read',
      authMode: 'api-key',
    },
  };

  const worker: WorkerProfile = {
    id: BUILTIN_DEFAULT_PROFILE_IDS.worker,
    name: 'Worker (Default)',
    description:
      'Built-in execution worker model for general coding and task execution.',
    enabled: true,
    builtinDefault: true,
    roleHint: 'worker',
    costTier: 'low',
    strengths: ['implementation', 'scripting', 'fast-iteration'],
    target: {
      kind: 'builtin',
      providerId: normalizeWorkerProviderId(roles.worker.providerId),
      modelId: roles.worker.modelId.trim(),
      agentName: 'worker-lite',
      access: 'read-write',
      authMode: 'api-key',
    },
  };

  const detail: WorkerProfile = {
    id: BUILTIN_DEFAULT_PROFILE_IDS.detail,
    name: 'MiniApp Detail',
    description:
      'Built-in MiniApp detail worker model (inherits worker unless overridden).',
    enabled: true,
    builtinDefault: true,
    roleHint: 'detail',
    costTier: 'low',
    strengths: ['miniapp-editing', 'document-refinement'],
    target: {
      kind: 'builtin',
      providerId: normalizeWorkerProviderId(detailModel.providerId),
      modelId: detailModel.modelId.trim(),
      access: 'read-write',
      authMode: 'api-key',
    },
  };

  return [
    applyBuiltinOverride(bunny, overrides?.[BUILTIN_DEFAULT_PROFILE_IDS.bunny]),
    applyBuiltinOverride(
      planner,
      overrides?.[BUILTIN_DEFAULT_PROFILE_IDS.planner],
    ),
    applyBuiltinOverride(
      worker,
      overrides?.[BUILTIN_DEFAULT_PROFILE_IDS.worker],
    ),
    applyBuiltinOverride(
      detail,
      overrides?.[BUILTIN_DEFAULT_PROFILE_IDS.detail],
    ),
  ];
}

export class WorkerProfileRegistry {
  private readonly deps: WorkerProfileRegistryDeps;

  constructor(deps: WorkerProfileRegistryDeps) {
    this.deps = deps;
  }

  /**
   * Lists all effective WorkerProfiles (4 auto-projected built-in defaults + user custom profiles).
   */
  listProfiles(): readonly WorkerProfile[] {
    const roles = this.deps.getModelRoles();
    const settings =
      this.deps.getWorkerSettings() ?? createDefaultWorkerSettings();
    const builtins = projectBuiltinRoleProfiles(
      roles,
      settings.builtinProfileOverrides,
    );
    const seen = new Set(builtins.map((p) => p.id));
    const merged: WorkerProfile[] = [...builtins];
    for (const custom of settings.customProfiles) {
      if (!seen.has(custom.id)) {
        seen.add(custom.id);
        merged.push(custom);
      }
    }
    return merged;
  }

  getProfile(profileId: string): WorkerProfile | undefined {
    const id = profileId.trim();
    if (!id) return undefined;
    return this.listProfiles().find((p) => p.id === id);
  }

  evaluateProfileHealth(profile: WorkerProfile): WorkerProfileHealth {
    if (profile.target.kind === 'builtin') {
      const catalog = this.deps.getRunnableCliModelCatalog();
      const check = isBuiltinModelRunnableInCatalog(
        profile.target.providerId,
        profile.target.modelId,
        catalog,
      );
      return check.runnable
        ? { healthy: true }
        : {
            healthy: false,
            ...(check.reason ? { reason: check.reason } : {}),
          };
    }

    const probe = this.deps.getExternalAdapterProbe?.(profile.target.backendId);
    if (!probe) {
      return {
        healthy: false,
        reason: `External adapter "${profile.target.backendId}" is not registered or probed.`,
      };
    }
    if (!probe.available) {
      return {
        healthy: false,
        reason:
          probe.reason ||
          `External adapter "${profile.target.backendId}" is unavailable on this host.`,
      };
    }
    if (!probe.healthy) {
      return {
        healthy: false,
        reason:
          probe.reason ||
          `External adapter "${profile.target.backendId}" reported unhealthy status.`,
      };
    }
    if (probe.authStatus === 'unauthenticated') {
      return {
        healthy: false,
        reason:
          probe.reason ||
          `External adapter "${profile.target.backendId}" is not authenticated.`,
      };
    }
    return { healthy: true };
  }

  listEvaluatedProfiles(): readonly EvaluatedWorkerProfile[] {
    return this.listProfiles().map((profile) => ({
      profile,
      health: this.evaluateProfileHealth(profile),
    }));
  }

  listHealthyEnabledProfiles(): readonly WorkerProfile[] {
    return this.listEvaluatedProfiles()
      .filter((entry) => entry.profile.enabled && entry.health.healthy)
      .map((entry) => entry.profile);
  }

  getExternalAdapterProbe(
    backendId: ExternalBackendId,
  ): ExternalWorkerProbePublic | undefined {
    return this.deps.getExternalAdapterProbe?.(backendId);
  }

  /**
   * Lists profiles actually selectable under the active (or specified) `WorkerRoutingPolicy`:
   * enabled, healthy, compatible with its declared access mode, not blocked by `modelDenylist`,
   * and restricted to built-in default roles when `policy.mode === 'static-roles'`.
   */
  listSelectableProfiles(
    policyOverride?: WorkerRoutingPolicy,
  ): readonly WorkerProfile[] {
    const settings =
      this.deps.getWorkerSettings() ?? createDefaultWorkerSettings();
    const policy = policyOverride ?? settings.routingPolicy;
    return this.listHealthyEnabledProfiles().filter((profile) => {
      if (policy.mode === 'static-roles' && profile.builtinDefault !== true) {
        return false;
      }
      if (
        profile.target.kind === 'builtin' &&
        !isBuiltinTargetAccessCompatible(profile.target)
      ) {
        return false;
      }
      return checkProfileDenylist(profile, policy) === undefined;
    });
  }

  /**
   * Lists all runnable `<providerId>/<modelId>` identifiers currently available in `CliAccountService`.
   */
  listRunnableBuiltinModelKeys(): readonly string[] {
    const catalog = this.deps.getRunnableCliModelCatalog();
    const out: string[] = [];
    if (catalog.minimaxReady) {
      for (const modelId of catalog.minimaxModels) {
        out.push(`minimax/${modelId}`);
      }
    }
    for (const provider of catalog.providers) {
      if (!provider.keyConfigured) continue;
      for (const modelId of provider.models) {
        out.push(`${provider.id}/${modelId}`);
      }
    }
    return out;
  }

  /**
   * Renders a compact (~30 tokens/profile) Markdown section for `<dataDir>/AGENTS.md`
   * advertising ONLY enabled & healthy worker profiles under the active routing mode.
   */
  renderAgentsMdSummary(options?: {
    readonly routingMode?: WorkerRoutingMode;
  }): string {
    const settings =
      this.deps.getWorkerSettings() ?? createDefaultWorkerSettings();
    const mode = options?.routingMode ?? settings.routingPolicy.mode;
    const effectivePolicy: WorkerRoutingPolicy = {
      ...settings.routingPolicy,
      mode,
    };
    const selectableProfiles = this.listSelectableProfiles(effectivePolicy);

    const lines: string[] = [
      '## Available Worker Profiles & Dynamic Routing',
      `- Routing mode: \`${mode}\`${
        mode === 'static-roles'
          ? ' (dynamic profile/model override disabled; select by static role hint only: bunny/planner/worker/detail)'
          : mode === 'profiles-only'
            ? ' (select strictly from enabled healthy profile IDs below; raw model strings forbidden)'
            : ' (select from enabled healthy profile IDs below, or allowlisted runnable `<provider>/<model>` specs)'
      }.`,
    ];

    if (selectableProfiles.length === 0) {
      lines.push(
        '- (No enabled healthy worker profiles are currently runnable under the active routing policy; configure model credentials, routing policy, or external adapters first.)',
      );
      return lines.join('\n');
    }

    const tierOrder: Record<WorkerCostTier, number> = {
      low: 0,
      medium: 1,
      high: 2,
    };
    const sorted = [...selectableProfiles].sort((a, b) => {
      const tierDiff = tierOrder[a.costTier] - tierOrder[b.costTier];
      if (tierDiff !== 0) return tierDiff;
      return a.id.localeCompare(b.id, 'en');
    });

    for (const profile of sorted) {
      const codeId = formatInlineCodeIdentifier(profile.id, 'worker');
      const safeName = sanitizeInlineMarkdown(
        profile.name,
        MAX_SUMMARY_FIELD_CHARS,
        sanitizeInlineMarkdown(profile.id, MAX_SUMMARY_FIELD_CHARS, 'worker'),
      );
      const targetDesc =
        profile.target.kind === 'builtin'
          ? `builtin ${formatInlineCodeIdentifier(
              `${profile.target.providerId}/${profile.target.modelId}`,
              'model',
            )}`
          : `external ${formatInlineCodeIdentifier(
              profile.target.backendId,
              'external',
            )}${
              profile.target.model
                ? ` (${formatInlineCodeIdentifier(
                    profile.target.model.providerId
                      ? `${profile.target.model.providerId}/${profile.target.model.modelId}`
                      : profile.target.model.modelId,
                    'model',
                  )})`
                : ''
            }`;
      const strengths =
        profile.strengths && profile.strengths.length > 0
          ? `; strengths=${profile.strengths
              .slice(0, 4)
              .map((s) => sanitizeInlineMarkdown(s, 32, ''))
              .filter(Boolean)
              .join(',')}`
          : '';
      const desc = profile.description
        ? ` — ${sanitizeInlineMarkdown(profile.description, MAX_SUMMARY_DESC_CHARS, '')}`
        : '';
      const selectorLead =
        mode === 'static-roles'
          ? `role=${profile.roleHint} (${codeId})`
          : codeId;
      lines.push(
        `- ${selectorLead} (${safeName}): ${targetDesc} [tier=${profile.costTier}; role=${profile.roleHint}${strengths}]${desc}`,
      );
    }

    return lines.join('\n');
  }
}
