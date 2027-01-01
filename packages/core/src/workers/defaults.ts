import path from 'node:path';
import type {
  AuthMode,
  BuiltinWorkerTargetSpec,
  ExternalBackendId,
  ExternalWorkerTargetSpec,
  SwarmLimits,
  SwarmLimitsOverride,
  WorkerAccessMode,
  WorkerApprovalPolicy,
  WorkerBuiltinProfileOverride,
  WorkerConcurrencyConfig,
  WorkerCostTier,
  WorkerProfile,
  WorkerRoleHint,
  WorkerRoutingMode,
  WorkerRoutingPolicy,
  WorkerSandboxMode,
  WorkerSettings,
} from '@tiny-bunny/shared-contract';
import {
  NATIVE_BUILTIN_ROLE_NAMES,
  TINY_BUNNY_ROLE_AGENT_NAMES,
} from '../agents/roles.js';
import { HttpError } from '../server/validation.js';
import { assertSafeExtraArgsForBackend } from './adapters/common.js';
import {
  EXTERNAL_BACKEND_SUPPORTED_EFFORTS,
  isEffortSupportedByExternalBackend,
  isValidModelId,
  isValidProviderId,
  normalizeReasoningEffort,
  VALID_WORKER_REASONING_EFFORTS,
  type WorkerReasoningEffort,
} from './contracts.js';

export function validateSafeProviderId(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} must be a non-empty string.`,
    );
  }
  const trimmed = raw.trim();
  if (!isValidProviderId(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} "${trimmed}" must not start with "-" and must contain only safe identifier characters.`,
    );
  }
  return normalizeWorkerProviderId(trimmed);
}

export function validateSafeModelId(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} must be a non-empty string.`,
    );
  }
  const trimmed = raw.trim();
  if (!isValidModelId(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} "${trimmed}" must not start with "-" and must contain only safe identifier characters.`,
    );
  }
  return trimmed;
}

function hasWhitespaceOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/u.test(value);
}

/**
 * Validates an optional qualified `<providerId>/<modelId>` or model token supplied via Swarm API/tools.
 * Rejects leading `-`, whitespace/control chars, and invalid provider/model segments.
 */
export function validateOptionalQualifiedModelSpec(
  raw: unknown,
  label = 'model',
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be a string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.length > 256 ||
    trimmed.startsWith('-') ||
    hasWhitespaceOrControlChar(trimmed)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} "${trimmed}" must not start with "-" or contain whitespace/control characters.`,
    );
  }
  const slash = trimmed.indexOf('/');
  if (slash >= 0) {
    const providerPart = trimmed.slice(0, slash);
    const modelPart = trimmed.slice(slash + 1);
    if (!isValidProviderId(providerPart) || !isValidModelId(modelPart)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label} "${trimmed}" must be a safe "<providerId>/<modelId>" without leading "-" or unsafe characters.`,
      );
    }
  } else if (!isValidModelId(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} "${trimmed}" must not start with "-" and must contain only safe identifier characters.`,
    );
  }
  return trimmed;
}

/**
 * Single-source-of-truth validator for `effort` / `reasoningEffort` across Worker profiles,
 * WorkerRouter, and Swarm API/tools (WP-A3).
 */
export function validateOptionalReasoningEffort(
  raw: unknown,
  label = 'reasoningEffort',
  backendId?: ExternalBackendId,
): WorkerReasoningEffort | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} must be one of ${VALID_WORKER_REASONING_EFFORTS.join(', ')}.`,
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} must be one of ${VALID_WORKER_REASONING_EFFORTS.join(', ')}.`,
    );
  }
  const normalized = normalizeReasoningEffort(trimmed);
  if (!normalized) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} "${trimmed}" must be one of ${VALID_WORKER_REASONING_EFFORTS.join(', ')}.`,
    );
  }
  if (backendId && !isEffortSupportedByExternalBackend(backendId, normalized)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} "${normalized}" is not supported by backend "${backendId}" (supported: ${EXTERNAL_BACKEND_SUPPORTED_EFFORTS[backendId].join(', ')}).`,
    );
  }
  return normalized;
}

export const READONLY_BUILTIN_WORKER_AGENTS = new Set<string>([
  TINY_BUNNY_ROLE_AGENT_NAMES.planner,
  NATIVE_BUILTIN_ROLE_NAMES.verifier,
  NATIVE_BUILTIN_ROLE_NAMES.explore,
]);

export function isBuiltinTargetAccessCompatible(
  target: BuiltinWorkerTargetSpec,
): boolean {
  if (target.access !== 'read') return true;
  const explicitAgent = target.agentName?.trim();
  if (!explicitAgent) return true;
  return READONLY_BUILTIN_WORKER_AGENTS.has(explicitAgent);
}

export const MIN_WORKER_CONCURRENCY = 1;
export const MAX_WORKER_CONCURRENCY = 32;
export const DEFAULT_GLOBAL_MAX_CONCURRENT = 4;
export const DEFAULT_EXTERNAL_POOL_MAX_PROCESSES = 4;
export const DEFAULT_EXTERNAL_POOL_IDLE_TTL_MS = 300_000;
export const MIN_EXTERNAL_POOL_IDLE_TTL_MS = 5_000;
export const MAX_EXTERNAL_POOL_IDLE_TTL_MS = 3_600_000;
export const DEFAULT_LOCAL_CLI_SESSION_LIMIT = 2;
export const MAX_CUSTOM_WORKER_PROFILES = 64;

export const DEFAULT_SWARM_MAX_TURNS = 60;
export const MIN_SWARM_MAX_TURNS = 1;
export const MAX_SWARM_MAX_TURNS = 1_000;

export const DEFAULT_SWARM_MAX_MEMBERS = 8;
export const MIN_SWARM_MAX_MEMBERS = 1;
export const MAX_SWARM_MAX_MEMBERS = 64;

export const DEFAULT_SWARM_MAX_STALL_NUDGES = 3;
export const MIN_SWARM_MAX_STALL_NUDGES = 1;
export const MAX_SWARM_MAX_STALL_NUDGES = 100;

export const DEFAULT_SWARM_MAX_BODY_CHARS = 16_000;
export const MIN_SWARM_MAX_BODY_CHARS = 128;
export const MAX_SWARM_MAX_BODY_CHARS = 200_000;

export const DEFAULT_SWARM_LIMITS: SwarmLimits = {
  maxTurns: DEFAULT_SWARM_MAX_TURNS,
  maxMembers: DEFAULT_SWARM_MAX_MEMBERS,
  maxStallNudges: DEFAULT_SWARM_MAX_STALL_NUDGES,
  maxBodyChars: DEFAULT_SWARM_MAX_BODY_CHARS,
};

export function createDefaultSwarmLimits(): SwarmLimits {
  return { ...DEFAULT_SWARM_LIMITS };
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const VALID_AUTH_MODES = new Set<AuthMode>([
  'api-key',
  'cloud-iam',
  'local-cli-session',
]);

const VALID_ROUTING_MODES = new Set<WorkerRoutingMode>([
  'static-roles',
  'profiles-only',
  'profiles-and-allowlist',
]);

const VALID_COST_TIERS = new Set<WorkerCostTier>(['low', 'medium', 'high']);

const VALID_ROLE_HINTS = new Set<WorkerRoleHint>([
  'bunny',
  'planner',
  'worker',
  'detail',
  'verifier',
  'custom',
]);

const VALID_ACCESS_MODES = new Set<WorkerAccessMode>(['read', 'read-write']);

const VALID_SANDBOX_MODES = new Set<WorkerSandboxMode>([
  'read-only',
  'workspace-write',
  'host-controlled',
]);

const VALID_APPROVAL_POLICIES = new Set<WorkerApprovalPolicy>([
  'host-interactive',
  'auto-edit',
  'read-only',
]);

const VALID_EXTERNAL_BACKENDS = new Set<ExternalBackendId>([
  'acp:agy',
  'acp:gemini',
  'acp:opencode',
  'native:claude-sdk',
  'native:codex-app-server',
]);

const VALID_BACKEND_KINDS = new Set([
  'builtin',
  'external-acp',
  'external-native',
]);

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,63}$/u;

export const BUILTIN_DEFAULT_PROFILE_IDS = {
  bunny: 'builtin:bunny',
  planner: 'builtin:planner',
  worker: 'builtin:worker',
  detail: 'builtin:detail',
} as const;

export const RESERVED_BUILTIN_PROFILE_ID_SET = new Set<string>(
  Object.values(BUILTIN_DEFAULT_PROFILE_IDS),
);

export function createDefaultWorkerRoutingPolicy(): WorkerRoutingPolicy {
  return {
    mode: 'profiles-only',
    autoFallback: false,
    allowCostTierUpgradeOnFallback: false,
  };
}

export function createDefaultWorkerConcurrencyConfig(): WorkerConcurrencyConfig {
  return {
    globalMaxConcurrent: DEFAULT_GLOBAL_MAX_CONCURRENT,
    backendLimits: {
      builtin: 4,
      'external-acp': 2,
      'external-native': 2,
    },
    adapterLimits: {
      'acp:agy': 2,
      'acp:gemini': 2,
      'acp:opencode': 2,
      'native:claude-sdk': 2,
      'native:codex-app-server': 2,
    },
    providerAuthLimits: {
      '*:local-cli-session': DEFAULT_LOCAL_CLI_SESSION_LIMIT,
      '*:api-key': 4,
      '*:cloud-iam': 4,
    },
    modelLimits: {},
    profileLimits: {},
    externalPoolMaxProcesses: DEFAULT_EXTERNAL_POOL_MAX_PROCESSES,
    externalPoolIdleTtlMs: DEFAULT_EXTERNAL_POOL_IDLE_TTL_MS,
  };
}

export function createDefaultWorkerSettings(): WorkerSettings {
  return {
    routingPolicy: createDefaultWorkerRoutingPolicy(),
    concurrency: createDefaultWorkerConcurrencyConfig(),
    customProfiles: [],
  };
}

export function isValidExternalBackendId(
  value: unknown,
): value is ExternalBackendId {
  return (
    typeof value === 'string' &&
    VALID_EXTERNAL_BACKENDS.has(value as ExternalBackendId)
  );
}

export function normalizeWorkerProviderId(providerId: string): string {
  const trimmed = providerId.trim();
  return trimmed === 'minimax_api' ? 'minimax' : trimmed;
}

export function inferExternalProviderKey(backendId: ExternalBackendId): string {
  if (backendId === 'acp:agy') return 'agy';
  if (backendId === 'acp:gemini') return 'gemini';
  if (backendId === 'native:claude-sdk') return 'anthropic';
  if (backendId === 'native:codex-app-server') return 'openai';
  return 'opencode';
}

export function normalizeModelPattern(pattern: string): string {
  const trimmed = pattern.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0) return trimmed;
  return `${normalizeWorkerProviderId(trimmed.slice(0, slash))}/${trimmed.slice(slash + 1).trim()}`;
}

export function normalizeProviderAuthLimitKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= 0 || lastColon >= trimmed.length - 1) return trimmed;
  const providerPart = trimmed.slice(0, lastColon).trim();
  const authModePart = trimmed.slice(lastColon + 1).trim();
  const normalizedProvider =
    providerPart === '*' ? '*' : normalizeWorkerProviderId(providerPart);
  return `${normalizedProvider}:${authModePart}`;
}

export function normalizeModelLimitKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash >= trimmed.length - 1) return trimmed;
  const providerPart = normalizeWorkerProviderId(trimmed.slice(0, slash));
  const modelPart = trimmed.slice(slash + 1).trim();
  return `${providerPart}/${modelPart}`;
}

export function isModelBlockedByDenylist(
  qualifiedModel: string,
  modelId: string,
  denylist: readonly string[] | undefined,
): boolean {
  if (!denylist || denylist.length === 0) return false;
  for (const rawPattern of denylist) {
    const pattern = normalizeModelPattern(rawPattern);
    if (!pattern) continue;
    // Qualified patterns (`<provider>/<model>`) ONLY match the full qualified model key so
    // denying `openai/gpt-4o` never blocks `custom_provider:openrouter/openai/gpt-4o`.
    if (pattern.includes('/')) {
      if (pattern === qualifiedModel) return true;
    } else if (pattern === modelId) {
      return true;
    }
  }
  return false;
}

export function checkProfileDenylist(
  profile: WorkerProfile,
  policy: WorkerRoutingPolicy,
): string | undefined {
  const denylist = policy.modelDenylist;
  if (!denylist || denylist.length === 0) return undefined;
  if (profile.target.kind === 'builtin') {
    const modelId = profile.target.modelId.trim();
    const key = `${normalizeWorkerProviderId(profile.target.providerId)}/${modelId}`;
    if (isModelBlockedByDenylist(key, modelId, denylist)) {
      return `Model "${key}" is blocked by routingPolicy.modelDenylist.`;
    }
  } else if (profile.target.model?.modelId) {
    const modelId = profile.target.model.modelId.trim();
    const providerId = profile.target.model.providerId
      ? normalizeWorkerProviderId(profile.target.model.providerId)
      : inferExternalProviderKey(profile.target.backendId);
    const key = `${providerId}/${modelId}`;
    if (isModelBlockedByDenylist(key, modelId, denylist)) {
      return `Model "${key}" is blocked by routingPolicy.modelDenylist.`;
    }
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPositiveConcurrencyInt(
  value: unknown,
  field: string,
  min = MIN_WORKER_CONCURRENCY,
  max = MAX_WORKER_CONCURRENCY,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

function mergeValidatedLimitRecord(
  raw: unknown,
  base: Readonly<Record<string, number>>,
  field: string,
  normalizeKey?: (rawKey: string) => string,
  allowedKeys?: ReadonlySet<string>,
): Record<string, number> {
  if (raw === undefined) return { ...base };
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be an object.`);
  }
  const out: Record<string, number> = {};
  for (const [baseKey, baseVal] of Object.entries(base)) {
    const key = normalizeKey ? normalizeKey(baseKey.trim()) : baseKey.trim();
    if (key && (!allowedKeys || allowedKeys.has(key))) {
      out[key] = baseVal;
    }
  }
  const seenInPatch = new Map<string, number | null>();
  for (const [rawKey, val] of Object.entries(raw)) {
    const trimmed = rawKey.trim();
    const key = normalizeKey ? normalizeKey(trimmed) : trimmed;
    if (
      !key ||
      FORBIDDEN_KEYS.has(key) ||
      key.length > 160 ||
      (allowedKeys && !allowedKeys.has(key))
    ) {
      const hint = allowedKeys
        ? ` Allowed keys: ${Array.from(allowedKeys).join(', ')}.`
        : '';
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid key "${rawKey}" in ${field}.${hint}`,
      );
    }
    if (val === null) {
      if (seenInPatch.has(key) && seenInPatch.get(key) !== null) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `Conflicting concurrency limits in ${field} for canonical key "${key}".`,
        );
      }
      seenInPatch.set(key, null);
      delete out[key];
      continue;
    }
    const parsedVal = assertPositiveConcurrencyInt(val, `${field}["${key}"]`);
    if (seenInPatch.has(key) && seenInPatch.get(key) !== parsedVal) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Conflicting concurrency limits in ${field} for canonical key "${key}".`,
      );
    }
    seenInPatch.set(key, parsedVal);
    out[key] = parsedVal;
  }
  return out;
}

function sanitizeLimitRecord(
  raw: unknown,
  fallback: Readonly<Record<string, number>>,
  normalizeKey?: (rawKey: string) => string,
  isAllowedKey?: (key: string) => boolean,
): Record<string, number> {
  if (!isPlainRecord(raw)) {
    return { ...fallback };
  }
  const out: Record<string, number> = {};
  const exactCanonicalKeys = new Set<string>();
  for (const [rawKey, val] of Object.entries(raw)) {
    const trimmed = rawKey.trim();
    const key = normalizeKey ? normalizeKey(trimmed) : trimmed;
    if (!key || FORBIDDEN_KEYS.has(key) || key.length > 160) continue;
    if (isAllowedKey && !isAllowedKey(key)) continue;
    if (
      typeof val === 'number' &&
      Number.isInteger(val) &&
      val >= MIN_WORKER_CONCURRENCY &&
      val <= MAX_WORKER_CONCURRENCY
    ) {
      const isCanonical = trimmed === key;
      if (isCanonical || !exactCanonicalKeys.has(key)) {
        out[key] = val;
        if (isCanonical) {
          exactCanonicalKeys.add(key);
        }
      }
    }
  }
  return out;
}

function sanitizeOptionalStringList(
  raw: unknown,
  maxItems = 128,
  maxItemLen = 160,
): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= maxItems) break;
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxItemLen || /[\r\n\0]/u.test(trimmed)) {
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function validateOptionalStringList(
  raw: unknown,
  field: string,
  maxItems = 64,
  maxItemLen = 160,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be an array.`);
  }
  if (raw.length > maxItems) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} exceeds maximum length (${maxItems}).`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${field}[${i}] must be a string.`,
      );
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxItemLen || /[\r\n\0]/u.test(trimmed)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${field}[${i}] must be a single-line non-empty string (<= ${maxItemLen} chars).`,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function validateWorkerConcurrencyConfig(
  raw: unknown,
  base?: WorkerConcurrencyConfig,
): WorkerConcurrencyConfig {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Worker concurrency config must be an object.',
    );
  }
  const defaults = base ?? createDefaultWorkerConcurrencyConfig();
  const mergeRecordWithBase = base !== undefined;

  const globalMaxConcurrent =
    raw.globalMaxConcurrent !== undefined
      ? assertPositiveConcurrencyInt(
          raw.globalMaxConcurrent,
          'concurrency.globalMaxConcurrent',
        )
      : defaults.globalMaxConcurrent;

  const backendLimits =
    raw.backendLimits !== undefined
      ? mergeValidatedLimitRecord(
          raw.backendLimits,
          mergeRecordWithBase ? defaults.backendLimits : {},
          'concurrency.backendLimits',
          undefined,
          VALID_BACKEND_KINDS,
        )
      : { ...defaults.backendLimits };

  const adapterLimits =
    raw.adapterLimits !== undefined
      ? mergeValidatedLimitRecord(
          raw.adapterLimits,
          mergeRecordWithBase ? defaults.adapterLimits : {},
          'concurrency.adapterLimits',
          undefined,
          VALID_EXTERNAL_BACKENDS,
        )
      : { ...defaults.adapterLimits };

  const providerAuthLimits =
    raw.providerAuthLimits !== undefined
      ? mergeValidatedLimitRecord(
          raw.providerAuthLimits,
          mergeRecordWithBase ? defaults.providerAuthLimits : {},
          'concurrency.providerAuthLimits',
          normalizeProviderAuthLimitKey,
        )
      : { ...defaults.providerAuthLimits };

  const modelLimits =
    raw.modelLimits !== undefined
      ? mergeValidatedLimitRecord(
          raw.modelLimits,
          mergeRecordWithBase ? defaults.modelLimits : {},
          'concurrency.modelLimits',
          normalizeModelLimitKey,
        )
      : { ...defaults.modelLimits };

  const profileLimits =
    raw.profileLimits !== undefined
      ? mergeValidatedLimitRecord(
          raw.profileLimits,
          mergeRecordWithBase ? defaults.profileLimits : {},
          'concurrency.profileLimits',
        )
      : { ...defaults.profileLimits };

  const externalPoolMaxProcesses =
    raw.externalPoolMaxProcesses !== undefined
      ? assertPositiveConcurrencyInt(
          raw.externalPoolMaxProcesses,
          'concurrency.externalPoolMaxProcesses',
        )
      : defaults.externalPoolMaxProcesses;

  const externalPoolIdleTtlMs =
    raw.externalPoolIdleTtlMs !== undefined
      ? assertPositiveConcurrencyInt(
          raw.externalPoolIdleTtlMs,
          'concurrency.externalPoolIdleTtlMs',
          MIN_EXTERNAL_POOL_IDLE_TTL_MS,
          MAX_EXTERNAL_POOL_IDLE_TTL_MS,
        )
      : defaults.externalPoolIdleTtlMs;

  return {
    globalMaxConcurrent,
    backendLimits,
    adapterLimits,
    providerAuthLimits,
    modelLimits,
    profileLimits,
    externalPoolMaxProcesses,
    externalPoolIdleTtlMs,
  };
}

export function validateWorkerRoutingPolicy(raw: unknown): WorkerRoutingPolicy {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Worker routingPolicy must be an object.',
    );
  }
  const mode = raw.mode;
  if (
    typeof mode !== 'string' ||
    !VALID_ROUTING_MODES.has(mode as WorkerRoutingMode)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'routingPolicy.mode must be "static-roles", "profiles-only", or "profiles-and-allowlist".',
    );
  }
  if (raw.autoFallback !== undefined && typeof raw.autoFallback !== 'boolean') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'routingPolicy.autoFallback must be a boolean.',
    );
  }
  if (
    raw.allowCostTierUpgradeOnFallback !== undefined &&
    typeof raw.allowCostTierUpgradeOnFallback !== 'boolean'
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'routingPolicy.allowCostTierUpgradeOnFallback must be a boolean.',
    );
  }
  const modelAllowlist = validateOptionalStringList(
    raw.modelAllowlist,
    'routingPolicy.modelAllowlist',
    128,
    160,
  );
  const modelDenylist = validateOptionalStringList(
    raw.modelDenylist,
    'routingPolicy.modelDenylist',
    128,
    160,
  );

  return {
    mode: mode as WorkerRoutingMode,
    autoFallback: raw.autoFallback === true,
    allowCostTierUpgradeOnFallback: raw.allowCostTierUpgradeOnFallback === true,
    ...(modelAllowlist !== undefined ? { modelAllowlist } : {}),
    ...(modelDenylist !== undefined ? { modelDenylist } : {}),
  };
}

function validateBuiltinTargetSpec(
  raw: Record<string, unknown>,
  label: string,
): BuiltinWorkerTargetSpec {
  const providerId = validateSafeProviderId(
    raw.providerId,
    `${label}.providerId`,
  );
  const modelId = validateSafeModelId(raw.modelId, `${label}.modelId`);
  if (raw.variant !== undefined && typeof raw.variant !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.variant must be a string.`,
    );
  }
  const effort = validateOptionalReasoningEffort(raw.effort, `${label}.effort`);
  if (raw.agentName !== undefined) {
    if (typeof raw.agentName !== 'string' || !raw.agentName.trim()) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.agentName must be a non-empty string.`,
      );
    }
  }
  if (
    raw.access !== undefined &&
    (typeof raw.access !== 'string' ||
      !VALID_ACCESS_MODES.has(raw.access as WorkerAccessMode))
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.access must be "read" or "read-write".`,
    );
  }
  if (
    raw.authMode !== undefined &&
    (typeof raw.authMode !== 'string' ||
      !VALID_AUTH_MODES.has(raw.authMode as AuthMode))
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.authMode must be "api-key", "cloud-iam", or "local-cli-session".`,
    );
  }
  return {
    kind: 'builtin',
    providerId,
    modelId,
    ...(raw.variant !== undefined ? { variant: raw.variant } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(typeof raw.agentName === 'string'
      ? { agentName: raw.agentName.trim() }
      : {}),
    ...(raw.access !== undefined
      ? { access: raw.access as WorkerAccessMode }
      : {}),
    ...(raw.authMode !== undefined
      ? { authMode: raw.authMode as AuthMode }
      : {}),
  };
}

function validateExternalTargetSpec(
  raw: Record<string, unknown>,
  label: string,
): ExternalWorkerTargetSpec {
  if (!isValidExternalBackendId(raw.backendId)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.backendId is not a supported external backend.`,
    );
  }
  if (
    typeof raw.authMode !== 'string' ||
    !VALID_AUTH_MODES.has(raw.authMode as AuthMode)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.authMode must be "api-key", "cloud-iam", or "local-cli-session".`,
    );
  }
  if (
    typeof raw.access !== 'string' ||
    !VALID_ACCESS_MODES.has(raw.access as WorkerAccessMode)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.access must be "read" or "read-write".`,
    );
  }
  if (
    typeof raw.sandboxMode !== 'string' ||
    !VALID_SANDBOX_MODES.has(raw.sandboxMode as WorkerSandboxMode)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.sandboxMode must be "read-only", "workspace-write", or "host-controlled".`,
    );
  }
  if (
    typeof raw.approvalPolicy !== 'string' ||
    !VALID_APPROVAL_POLICIES.has(raw.approvalPolicy as WorkerApprovalPolicy)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.approvalPolicy must be "host-interactive", "auto-edit", or "read-only".`,
    );
  }

  let model: ExternalWorkerTargetSpec['model'];
  if (raw.model !== undefined) {
    if (!isPlainRecord(raw.model)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.model must be an object.`,
      );
    }
    const modelId = validateSafeModelId(
      raw.model.modelId,
      `${label}.model.modelId`,
    );
    const providerId =
      raw.model.providerId !== undefined
        ? validateSafeProviderId(
            raw.model.providerId,
            `${label}.model.providerId`,
          )
        : undefined;
    if (
      raw.model.variant !== undefined &&
      typeof raw.model.variant !== 'string'
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.model.variant must be a string.`,
      );
    }
    const effort = validateOptionalReasoningEffort(
      raw.model.effort,
      `${label}.model.effort`,
      raw.backendId,
    );
    model = {
      ...(providerId !== undefined ? { providerId } : {}),
      modelId,
      ...(raw.model.variant !== undefined
        ? { variant: raw.model.variant }
        : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
  }

  let extraArgs: readonly string[] | undefined;
  if (raw.extraArgs !== undefined) {
    if (!Array.isArray(raw.extraArgs) || raw.extraArgs.length > 32) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.extraArgs must be an array of up to 32 strings.`,
      );
    }
    const parsedArgs: string[] = [];
    for (let i = 0; i < raw.extraArgs.length; i += 1) {
      const arg = raw.extraArgs[i];
      if (
        typeof arg !== 'string' ||
        arg.length === 0 ||
        arg.length > 512 ||
        /[\r\n\0]/u.test(arg)
      ) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `${label}.extraArgs[${i}] must be a safe single-line string.`,
        );
      }
      parsedArgs.push(arg);
    }
    extraArgs = assertSafeExtraArgsForBackend(raw.backendId, parsedArgs);
  }

  return {
    kind: 'external',
    backendId: raw.backendId,
    authMode: raw.authMode as AuthMode,
    ...(model ? { model } : {}),
    access: raw.access as WorkerAccessMode,
    sandboxMode: raw.sandboxMode as WorkerSandboxMode,
    approvalPolicy: raw.approvalPolicy as WorkerApprovalPolicy,
    ...(extraArgs !== undefined ? { extraArgs } : {}),
  };
}

export function validateWorkerProfile(
  raw: unknown,
  label = 'workerProfile',
): WorkerProfile {
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  if (typeof raw.id !== 'string' || !PROFILE_ID_PATTERN.test(raw.id.trim())) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.id must match /^[a-z0-9][a-z0-9:._-]{0,63}$/.`,
    );
  }
  const id = raw.id.trim();
  if (FORBIDDEN_KEYS.has(id) || RESERVED_BUILTIN_PROFILE_ID_SET.has(id)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.id "${id}" is reserved for built-in default profiles.`,
    );
  }
  if (
    typeof raw.name !== 'string' ||
    !raw.name.trim() ||
    raw.name.trim().length > 80
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.name must be a non-empty string (<= 80 chars).`,
    );
  }
  if (
    raw.description !== undefined &&
    (typeof raw.description !== 'string' || raw.description.length > 280)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.description must be a string (<= 280 chars).`,
    );
  }
  if (typeof raw.enabled !== 'boolean') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.enabled must be a boolean.`,
    );
  }
  const roleHint =
    raw.roleHint !== undefined ? raw.roleHint : ('custom' as WorkerRoleHint);
  if (
    typeof roleHint !== 'string' ||
    !VALID_ROLE_HINTS.has(roleHint as WorkerRoleHint)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.roleHint must be one of bunny, planner, worker, detail, verifier, custom.`,
    );
  }
  if (
    typeof raw.costTier !== 'string' ||
    !VALID_COST_TIERS.has(raw.costTier as WorkerCostTier)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.costTier must be "low", "medium", or "high".`,
    );
  }
  if (!isPlainRecord(raw.target)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.target must be an object.`,
    );
  }
  const target =
    raw.target.kind === 'builtin'
      ? validateBuiltinTargetSpec(raw.target, `${label}.target`)
      : raw.target.kind === 'external'
        ? validateExternalTargetSpec(raw.target, `${label}.target`)
        : (() => {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              `${label}.target.kind must be "builtin" or "external".`,
            );
          })();

  const strengths = validateOptionalStringList(
    raw.strengths,
    `${label}.strengths`,
    16,
    80,
  );
  const fallbackProfileIds = validateOptionalStringList(
    raw.fallbackProfileIds,
    `${label}.fallbackProfileIds`,
    16,
    64,
  );
  const maxConcurrencyOverride =
    raw.maxConcurrencyOverride !== undefined
      ? assertPositiveConcurrencyInt(
          raw.maxConcurrencyOverride,
          `${label}.maxConcurrencyOverride`,
        )
      : undefined;

  let budgetCapUsdPerTask: number | undefined;
  if (raw.budgetCapUsdPerTask !== undefined) {
    if (
      typeof raw.budgetCapUsdPerTask !== 'number' ||
      !Number.isFinite(raw.budgetCapUsdPerTask) ||
      raw.budgetCapUsdPerTask <= 0 ||
      raw.budgetCapUsdPerTask > 10_000
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.budgetCapUsdPerTask must be a finite number in (0, 10000].`,
      );
    }
    budgetCapUsdPerTask = raw.budgetCapUsdPerTask;
  }

  return {
    id,
    name: raw.name.trim(),
    ...(typeof raw.description === 'string' && raw.description.trim()
      ? { description: raw.description.trim() }
      : {}),
    enabled: raw.enabled,
    roleHint: roleHint as WorkerRoleHint,
    target,
    costTier: raw.costTier as WorkerCostTier,
    ...(strengths !== undefined ? { strengths } : {}),
    ...(fallbackProfileIds !== undefined ? { fallbackProfileIds } : {}),
    ...(maxConcurrencyOverride !== undefined ? { maxConcurrencyOverride } : {}),
    ...(budgetCapUsdPerTask !== undefined ? { budgetCapUsdPerTask } : {}),
  };
}

export function validateCustomWorkerProfiles(
  raw: unknown,
): readonly WorkerProfile[] {
  if (!Array.isArray(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'customProfiles must be an array.',
    );
  }
  if (raw.length > MAX_CUSTOM_WORKER_PROFILES) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `customProfiles exceeds maximum limit of ${MAX_CUSTOM_WORKER_PROFILES} profiles.`,
    );
  }
  const seen = new Set<string>();
  const out: WorkerProfile[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const profile = validateWorkerProfile(raw[i], `customProfiles[${i}]`);
    if (seen.has(profile.id)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Duplicate custom worker profile id "${profile.id}".`,
      );
    }
    seen.add(profile.id);
    out.push(profile);
  }
  return out;
}

export function validateBuiltinProfileOverrides(
  raw: unknown,
): Readonly<Record<string, WorkerBuiltinProfileOverride>> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'builtinProfileOverrides must be an object.',
    );
  }
  const out: Record<string, WorkerBuiltinProfileOverride> = {};
  for (const [rawKey, entry] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (!RESERVED_BUILTIN_PROFILE_ID_SET.has(key)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Unknown built-in profile id "${rawKey}" in builtinProfileOverrides.`,
      );
    }
    if (!isPlainRecord(entry)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `builtinProfileOverrides["${key}"] must be an object.`,
      );
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `builtinProfileOverrides["${key}"].enabled must be a boolean.`,
      );
    }
    const maxConcurrencyOverride =
      entry.maxConcurrencyOverride !== undefined
        ? assertPositiveConcurrencyInt(
            entry.maxConcurrencyOverride,
            `builtinProfileOverrides["${key}"].maxConcurrencyOverride`,
          )
        : undefined;
    const fallbackProfileIds = validateOptionalStringList(
      entry.fallbackProfileIds,
      `builtinProfileOverrides["${key}"].fallbackProfileIds`,
      16,
      64,
    );
    out[key] = {
      ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
      ...(maxConcurrencyOverride !== undefined
        ? { maxConcurrencyOverride }
        : {}),
      ...(fallbackProfileIds !== undefined ? { fallbackProfileIds } : {}),
    };
  }
  return out;
}

function isSafeAbsoluteWorktreeRoot(candidate: string): boolean {
  if (candidate.length > 512 || /[\r\n\0]/u.test(candidate)) {
    return false;
  }
  if (!path.isAbsolute(candidate)) {
    return false;
  }
  return !candidate.split(/[\\/]+/u).some((segment) => segment === '..');
}

function validateOptionalWorktreeRoot(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'workers.worktreeRoot must be a string.',
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!isSafeAbsoluteWorktreeRoot(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'workers.worktreeRoot must be an absolute single-line path without ".." segments (<= 512 chars).',
    );
  }
  return trimmed;
}

function assertBoundedSwarmLimitInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

const VALID_SWARM_LIMIT_KEYS = new Set([
  'maxTurns',
  'maxMembers',
  'maxStallNudges',
  'maxBodyChars',
]);

export function validateSwarmLimitsOverride(
  raw: unknown,
  label = 'limits',
): SwarmLimitsOverride {
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  for (const key of Object.keys(raw)) {
    if (!VALID_SWARM_LIMIT_KEYS.has(key)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Unexpected field "${key}" in ${label}.`,
      );
    }
  }
  const out: {
    maxTurns?: number;
    maxMembers?: number;
    maxStallNudges?: number;
    maxBodyChars?: number;
  } = {};
  if (raw.maxTurns !== undefined) {
    out.maxTurns = assertBoundedSwarmLimitInt(
      raw.maxTurns,
      `${label}.maxTurns`,
      MIN_SWARM_MAX_TURNS,
      MAX_SWARM_MAX_TURNS,
    );
  }
  if (raw.maxMembers !== undefined) {
    out.maxMembers = assertBoundedSwarmLimitInt(
      raw.maxMembers,
      `${label}.maxMembers`,
      MIN_SWARM_MAX_MEMBERS,
      MAX_SWARM_MAX_MEMBERS,
    );
  }
  if (raw.maxStallNudges !== undefined) {
    out.maxStallNudges = assertBoundedSwarmLimitInt(
      raw.maxStallNudges,
      `${label}.maxStallNudges`,
      MIN_SWARM_MAX_STALL_NUDGES,
      MAX_SWARM_MAX_STALL_NUDGES,
    );
  }
  if (raw.maxBodyChars !== undefined) {
    out.maxBodyChars = assertBoundedSwarmLimitInt(
      raw.maxBodyChars,
      `${label}.maxBodyChars`,
      MIN_SWARM_MAX_BODY_CHARS,
      MAX_SWARM_MAX_BODY_CHARS,
    );
  }
  return out;
}

export function resolveSwarmLimits(
  base?: Partial<SwarmLimits>,
  override?: SwarmLimitsOverride,
): SwarmLimits {
  return {
    maxTurns: override?.maxTurns ?? base?.maxTurns ?? DEFAULT_SWARM_MAX_TURNS,
    maxMembers:
      override?.maxMembers ?? base?.maxMembers ?? DEFAULT_SWARM_MAX_MEMBERS,
    maxStallNudges:
      override?.maxStallNudges ??
      base?.maxStallNudges ??
      DEFAULT_SWARM_MAX_STALL_NUDGES,
    maxBodyChars:
      override?.maxBodyChars ??
      base?.maxBodyChars ??
      DEFAULT_SWARM_MAX_BODY_CHARS,
  };
}

export function sanitizeSwarmLimits(raw: unknown): SwarmLimits | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const maxTurns =
    typeof raw.maxTurns === 'number' &&
    Number.isInteger(raw.maxTurns) &&
    raw.maxTurns >= MIN_SWARM_MAX_TURNS &&
    raw.maxTurns <= MAX_SWARM_MAX_TURNS
      ? raw.maxTurns
      : DEFAULT_SWARM_MAX_TURNS;
  const maxMembers =
    typeof raw.maxMembers === 'number' &&
    Number.isInteger(raw.maxMembers) &&
    raw.maxMembers >= MIN_SWARM_MAX_MEMBERS &&
    raw.maxMembers <= MAX_SWARM_MAX_MEMBERS
      ? raw.maxMembers
      : DEFAULT_SWARM_MAX_MEMBERS;
  const maxStallNudges =
    typeof raw.maxStallNudges === 'number' &&
    Number.isInteger(raw.maxStallNudges) &&
    raw.maxStallNudges >= MIN_SWARM_MAX_STALL_NUDGES &&
    raw.maxStallNudges <= MAX_SWARM_MAX_STALL_NUDGES
      ? raw.maxStallNudges
      : DEFAULT_SWARM_MAX_STALL_NUDGES;
  const maxBodyChars =
    typeof raw.maxBodyChars === 'number' &&
    Number.isInteger(raw.maxBodyChars) &&
    raw.maxBodyChars >= MIN_SWARM_MAX_BODY_CHARS &&
    raw.maxBodyChars <= MAX_SWARM_MAX_BODY_CHARS
      ? raw.maxBodyChars
      : DEFAULT_SWARM_MAX_BODY_CHARS;
  return { maxTurns, maxMembers, maxStallNudges, maxBodyChars };
}

export function validateWorkerSettings(raw: unknown): WorkerSettings {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'workers settings must be an object.',
    );
  }
  const routingPolicy = validateWorkerRoutingPolicy(raw.routingPolicy);
  const concurrency = validateWorkerConcurrencyConfig(raw.concurrency);
  const customProfiles = validateCustomWorkerProfiles(raw.customProfiles);
  const builtinProfileOverrides = validateBuiltinProfileOverrides(
    raw.builtinProfileOverrides,
  );
  const worktreeRoot = validateOptionalWorktreeRoot(raw.worktreeRoot);
  const swarmLimits =
    raw.swarmLimits !== undefined
      ? resolveSwarmLimits(
          undefined,
          validateSwarmLimitsOverride(raw.swarmLimits, 'workers.swarmLimits'),
        )
      : undefined;
  return {
    routingPolicy,
    concurrency,
    customProfiles,
    ...(builtinProfileOverrides !== undefined
      ? { builtinProfileOverrides }
      : {}),
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    ...(swarmLimits !== undefined ? { swarmLimits } : {}),
  };
}

function tryRecoverPersistedProfileStrippingLegacyFields(raw: unknown):
  | {
      readonly profile: WorkerProfile;
      readonly strippedFields: readonly string[];
    }
  | undefined {
  if (!isPlainRecord(raw) || !isPlainRecord(raw.target)) {
    return undefined;
  }
  const strippedFields: string[] = [];
  const nextTarget: Record<string, unknown> = { ...raw.target };

  if (nextTarget.kind === 'external') {
    if (!isValidExternalBackendId(nextTarget.backendId)) {
      return undefined;
    }
    const backendId = nextTarget.backendId;
    if (nextTarget.extraArgs !== undefined) {
      try {
        if (!Array.isArray(nextTarget.extraArgs)) {
          throw new Error('non-array extraArgs');
        }
        assertSafeExtraArgsForBackend(
          backendId,
          nextTarget.extraArgs as readonly string[],
        );
      } catch {
        delete nextTarget.extraArgs;
        strippedFields.push('target.extraArgs');
      }
    }
    if (
      isPlainRecord(nextTarget.model) &&
      nextTarget.model.effort !== undefined
    ) {
      try {
        validateOptionalReasoningEffort(
          nextTarget.model.effort,
          'target.model.effort',
          backendId,
        );
      } catch {
        const nextModel: Record<string, unknown> = { ...nextTarget.model };
        delete nextModel.effort;
        nextTarget.model = nextModel;
        strippedFields.push('target.model.effort');
      }
    }
  } else if (nextTarget.kind === 'builtin') {
    if (nextTarget.effort !== undefined) {
      try {
        validateOptionalReasoningEffort(nextTarget.effort, 'target.effort');
      } catch {
        delete nextTarget.effort;
        strippedFields.push('target.effort');
      }
    }
  } else {
    return undefined;
  }

  if (strippedFields.length === 0) {
    return undefined;
  }
  try {
    const profile = validateWorkerProfile({ ...raw, target: nextTarget });
    return { profile, strippedFields };
  } catch {
    return undefined;
  }
}

/**
 * Tolerantly sanitizes persisted `workers` settings from `settings.json` on startup,
 * falling back cleanly to safe defaults on missing or corrupted subfields.
 */
export function sanitizeStoredWorkerSettings(raw: unknown): WorkerSettings {
  const defaults = createDefaultWorkerSettings();
  if (!isPlainRecord(raw)) {
    return defaults;
  }

  let routingPolicy = defaults.routingPolicy;
  if (isPlainRecord(raw.routingPolicy)) {
    const rawRp = raw.routingPolicy;
    const mode: WorkerRoutingMode =
      typeof rawRp.mode === 'string' &&
      VALID_ROUTING_MODES.has(rawRp.mode as WorkerRoutingMode)
        ? (rawRp.mode as WorkerRoutingMode)
        : defaults.routingPolicy.mode;
    const autoFallback =
      typeof rawRp.autoFallback === 'boolean'
        ? rawRp.autoFallback
        : defaults.routingPolicy.autoFallback;
    const allowCostTierUpgradeOnFallback =
      typeof rawRp.allowCostTierUpgradeOnFallback === 'boolean'
        ? rawRp.allowCostTierUpgradeOnFallback
        : defaults.routingPolicy.allowCostTierUpgradeOnFallback;
    const modelAllowlist = sanitizeOptionalStringList(
      rawRp.modelAllowlist,
      128,
      160,
    );
    const modelDenylist = sanitizeOptionalStringList(
      rawRp.modelDenylist,
      128,
      160,
    );
    routingPolicy = {
      mode,
      autoFallback,
      allowCostTierUpgradeOnFallback,
      ...(modelAllowlist !== undefined ? { modelAllowlist } : {}),
      ...(modelDenylist !== undefined ? { modelDenylist } : {}),
    };
  }

  const rawConc = isPlainRecord(raw.concurrency) ? raw.concurrency : undefined;
  const concurrency: WorkerConcurrencyConfig = rawConc
    ? {
        globalMaxConcurrent:
          typeof rawConc.globalMaxConcurrent === 'number' &&
          Number.isInteger(rawConc.globalMaxConcurrent) &&
          rawConc.globalMaxConcurrent >= MIN_WORKER_CONCURRENCY &&
          rawConc.globalMaxConcurrent <= MAX_WORKER_CONCURRENCY
            ? rawConc.globalMaxConcurrent
            : defaults.concurrency.globalMaxConcurrent,
        backendLimits: sanitizeLimitRecord(
          rawConc.backendLimits,
          defaults.concurrency.backendLimits,
          undefined,
          (key) => VALID_BACKEND_KINDS.has(key),
        ),
        adapterLimits: sanitizeLimitRecord(
          rawConc.adapterLimits,
          defaults.concurrency.adapterLimits,
          undefined,
          isValidExternalBackendId,
        ),
        providerAuthLimits: sanitizeLimitRecord(
          rawConc.providerAuthLimits,
          defaults.concurrency.providerAuthLimits,
          normalizeProviderAuthLimitKey,
        ),
        modelLimits: sanitizeLimitRecord(
          rawConc.modelLimits,
          defaults.concurrency.modelLimits,
        ),
        profileLimits: sanitizeLimitRecord(
          rawConc.profileLimits,
          defaults.concurrency.profileLimits,
        ),
        externalPoolMaxProcesses:
          typeof rawConc.externalPoolMaxProcesses === 'number' &&
          Number.isInteger(rawConc.externalPoolMaxProcesses) &&
          rawConc.externalPoolMaxProcesses >= MIN_WORKER_CONCURRENCY &&
          rawConc.externalPoolMaxProcesses <= MAX_WORKER_CONCURRENCY
            ? rawConc.externalPoolMaxProcesses
            : defaults.concurrency.externalPoolMaxProcesses,
        externalPoolIdleTtlMs:
          typeof rawConc.externalPoolIdleTtlMs === 'number' &&
          Number.isInteger(rawConc.externalPoolIdleTtlMs) &&
          rawConc.externalPoolIdleTtlMs >= MIN_EXTERNAL_POOL_IDLE_TTL_MS &&
          rawConc.externalPoolIdleTtlMs <= MAX_EXTERNAL_POOL_IDLE_TTL_MS
            ? rawConc.externalPoolIdleTtlMs
            : defaults.concurrency.externalPoolIdleTtlMs,
      }
    : defaults.concurrency;

  const customProfiles: WorkerProfile[] = [];
  if (Array.isArray(raw.customProfiles)) {
    const seen = new Set<string>();
    for (const item of raw.customProfiles) {
      if (customProfiles.length >= MAX_CUSTOM_WORKER_PROFILES) {
        break;
      }
      try {
        const validated = validateWorkerProfile(item);
        if (!seen.has(validated.id)) {
          seen.add(validated.id);
          customProfiles.push(validated);
        }
      } catch {
        // WP-A3 upgrade resilience: if a persisted profile only fails because of legacy
        // non-allowlisted `extraArgs` or an unsupported `effort`, strip ONLY those offending
        // fields and preserve the profile (with a warning) instead of silently deleting it.
        // Unsafe `modelId`/`providerId` or structurally invalid profiles are still dropped.
        const recovered = tryRecoverPersistedProfileStrippingLegacyFields(item);
        if (recovered && !seen.has(recovered.profile.id)) {
          seen.add(recovered.profile.id);
          customProfiles.push(recovered.profile);
          console.warn(
            `[workers] Stripped unsupported persisted field(s) (${recovered.strippedFields.join(', ')}) from custom worker profile "${recovered.profile.id}" during settings load.`,
          );
        } else {
          const idHint =
            isPlainRecord(item) && typeof item.id === 'string'
              ? item.id.trim()
              : '<unknown>';
          console.warn(
            `[workers] Dropped invalid persisted custom worker profile "${idHint}" during settings load.`,
          );
        }
      }
    }
  }

  let builtinProfileOverrides:
    | Readonly<Record<string, WorkerBuiltinProfileOverride>>
    | undefined;
  if (isPlainRecord(raw.builtinProfileOverrides)) {
    const sanitizedOverrides: Record<string, WorkerBuiltinProfileOverride> = {};
    for (const [rawKey, entry] of Object.entries(raw.builtinProfileOverrides)) {
      const key = rawKey.trim();
      if (!RESERVED_BUILTIN_PROFILE_ID_SET.has(key) || !isPlainRecord(entry)) {
        continue;
      }
      const enabled =
        typeof entry.enabled === 'boolean' ? entry.enabled : undefined;
      const maxConcurrencyOverride =
        typeof entry.maxConcurrencyOverride === 'number' &&
        Number.isInteger(entry.maxConcurrencyOverride) &&
        entry.maxConcurrencyOverride >= MIN_WORKER_CONCURRENCY &&
        entry.maxConcurrencyOverride <= MAX_WORKER_CONCURRENCY
          ? entry.maxConcurrencyOverride
          : undefined;
      const fallbackProfileIds = sanitizeOptionalStringList(
        entry.fallbackProfileIds,
        16,
        64,
      );
      if (
        enabled !== undefined ||
        maxConcurrencyOverride !== undefined ||
        fallbackProfileIds !== undefined
      ) {
        sanitizedOverrides[key] = {
          ...(enabled !== undefined ? { enabled } : {}),
          ...(maxConcurrencyOverride !== undefined
            ? { maxConcurrencyOverride }
            : {}),
          ...(fallbackProfileIds !== undefined ? { fallbackProfileIds } : {}),
        };
      }
    }
    if (Object.keys(sanitizedOverrides).length > 0) {
      builtinProfileOverrides = sanitizedOverrides;
    }
  }

  let worktreeRoot: string | undefined;
  if (typeof raw.worktreeRoot === 'string') {
    const trimmed = raw.worktreeRoot.trim();
    if (trimmed && isSafeAbsoluteWorktreeRoot(trimmed)) {
      worktreeRoot = trimmed;
    }
  }
  const swarmLimits = sanitizeSwarmLimits(raw.swarmLimits);

  return {
    routingPolicy,
    concurrency,
    customProfiles,
    ...(builtinProfileOverrides !== undefined
      ? { builtinProfileOverrides }
      : {}),
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    ...(swarmLimits !== undefined ? { swarmLimits } : {}),
  };
}
