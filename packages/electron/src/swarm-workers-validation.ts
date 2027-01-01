import type {
  AuthMode,
  BuiltinWorkerTargetSpec,
  ExternalBackendId,
  ExternalWorkerModelSpec,
  ExternalWorkerProbePublic,
  ExternalWorkerTargetSpec,
  PermissionReply,
  RetainedWorktreeCleanupInput,
  SwarmLimitsOverride,
  SwarmMessageKind,
  SwarmMessagesQuery,
  SwarmMode,
  SwarmPostMessageInput,
  SwarmPriority,
  SwarmStartInput,
  SwarmWorkspaceKind,
  WorkerAccessMode,
  WorkerApprovalPolicy,
  WorkerBuiltinProfileOverride,
  WorkerConcurrencyUpdateInput,
  WorkerCostTier,
  WorkerProfile,
  WorkerProfilesUpdateInput,
  WorkerRoleHint,
  WorkerRoutingMode,
  WorkerRoutingPolicy,
  WorkerSandboxMode,
  WorkerTargetSpec,
} from '@tiny-bunny/shared-contract';

const FORBIDDEN_RECORD_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

const VALID_CONCURRENCY_KEYS = new Set([
  'globalMaxConcurrent',
  'backendLimits',
  'adapterLimits',
  'providerAuthLimits',
  'modelLimits',
  'profileLimits',
  'externalPoolMaxProcesses',
  'externalPoolIdleTtlMs',
]);

const VALID_PROFILES_UPDATE_KEYS = new Set([
  'routingPolicy',
  'customProfiles',
  'builtinProfileOverrides',
]);

const VALID_ROUTING_POLICY_KEYS = new Set([
  'mode',
  'autoFallback',
  'allowCostTierUpgradeOnFallback',
  'modelAllowlist',
  'modelDenylist',
]);

const VALID_ROUTING_MODES = new Set<WorkerRoutingMode>([
  'static-roles',
  'profiles-only',
  'profiles-and-allowlist',
]);

const VALID_AUTH_MODES = new Set<AuthMode>([
  'api-key',
  'cloud-iam',
  'local-cli-session',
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

const VALID_SWARM_MODES = new Set<SwarmMode>(['direct-worker', 'team']);
const VALID_SWARM_WORKSPACES = new Set<SwarmWorkspaceKind>([
  'inherit',
  'share',
]);
const VALID_SWARM_PRIORITIES = new Set<SwarmPriority>([
  'low',
  'normal',
  'high',
  'urgent',
]);
const VALID_SWARM_START_KEYS = new Set([
  'mode',
  'goal',
  'title',
  'sourceConversationId',
  'workspacePath',
  'profileId',
  'model',
  'reasoningEffort',
  'variant',
  'access',
  'workspace',
  'priority',
  'workerName',
  'limits',
]);
const VALID_SWARM_LIMIT_KEYS = new Set([
  'maxTurns',
  'maxMembers',
  'maxStallNudges',
  'maxBodyChars',
]);
const VALID_SWARM_POST_OPTION_KEYS = new Set(['mentions', 'kind']);
const VALID_SWARM_POST_KINDS = new Set<
  Extract<SwarmMessageKind, 'post' | 'decision' | 'system'>
>(['post', 'decision', 'system']);

const VALID_AUTH_STATUSES = new Set<ExternalWorkerProbePublic['authStatus']>([
  'ready',
  'unauthenticated',
  'unknown',
  'unsupported',
]);

const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 32;
const MIN_IDLE_TTL_MS = 5_000;
const MAX_IDLE_TTL_MS = 3_600_000;
const MAX_CUSTOM_PROFILES = 64;

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,63}$/u;
const RESERVED_BUILTIN_PROFILE_IDS = new Set([
  'builtin:bunny',
  'builtin:planner',
  'builtin:worker',
  'builtin:detail',
]);
const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/u;
const RESERVED_WORKER_NAMES = new Set(['all', 'coordinator', 'user', 'system']);

const VALID_REASONING_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
] as const;
const VALID_REASONING_EFFORT_SET = new Set<string>(VALID_REASONING_EFFORTS);
const EXTERNAL_BACKEND_SUPPORTED_EFFORTS: Readonly<
  Record<ExternalBackendId, ReadonlySet<string>>
> = {
  'acp:agy': new Set(['minimal', 'low', 'medium', 'high', 'xhigh']),
  'acp:gemini': new Set(['minimal', 'low', 'medium', 'high']),
  'acp:opencode': new Set(['minimal', 'low', 'medium', 'high', 'xhigh']),
  'native:claude-sdk': new Set(['low', 'medium', 'high']),
  'native:codex-app-server': new Set([
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
  ]),
};

const SAFE_PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/u;
const STRICT_POSITIVE_DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/u;
const CODEX_CANONICAL_CONFIG_KEY_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/u;
const SAFE_EXACT_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const CLAUDE_ALLOWED_BOOLEAN_FLAGS = new Set<string>([
  '--strict-mcp-config',
  '--no-session-persistence',
  '--disable-slash-commands',
]);
const GEMINI_ALLOWED_BOOLEAN_FLAGS = new Set<string>(['--sandbox']);
const CODEX_ALLOWED_REASONING_SUMMARIES = new Set<string>([
  'auto',
  'concise',
  'detailed',
  'none',
]);
const CODEX_ALLOWED_VERBOSITIES = new Set<string>(['low', 'medium', 'high']);

function assertSafeProviderId(value: unknown, field: string): string {
  const trimmed = assertNonEmptyTrimmedString(value, field, 128);
  if (!SAFE_PROVIDER_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${field}: must not start with "-" and must contain only safe identifier characters.`,
    );
  }
  return trimmed;
}

function assertOptionalSafeProviderId(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  return assertSafeProviderId(value, field);
}

function assertSafeModelId(value: unknown, field: string): string {
  const trimmed = assertNonEmptyTrimmedString(value, field, 160);
  if (!SAFE_MODEL_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${field}: must not start with "-" and must contain only safe identifier characters.`,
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

function assertOptionalQualifiedModelSpec(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = assertNonEmptyTrimmedString(value, field, 256);
  if (trimmed.startsWith('-') || hasWhitespaceOrControlChar(trimmed)) {
    throw new Error(
      `Invalid ${field}: must not start with "-" or contain whitespace/control characters.`,
    );
  }
  const slash = trimmed.indexOf('/');
  if (slash >= 0) {
    const providerPart = trimmed.slice(0, slash);
    const modelPart = trimmed.slice(slash + 1);
    if (
      !SAFE_PROVIDER_ID_RE.test(providerPart) ||
      !SAFE_MODEL_ID_RE.test(modelPart)
    ) {
      throw new Error(
        `Invalid ${field}: expected safe "<providerId>/<modelId>" without leading "-".`,
      );
    }
  } else if (!SAFE_MODEL_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${field}: must not start with "-" and must contain only safe identifier characters.`,
    );
  }
  return trimmed;
}

function assertOptionalEffortToken(
  value: unknown,
  field: string,
  backendId?: ExternalBackendId,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${field}: expected string.`);
  }
  const normalized = value.trim().toLowerCase();
  if (
    !normalized ||
    normalized.startsWith('-') ||
    !VALID_REASONING_EFFORT_SET.has(normalized)
  ) {
    throw new Error(
      `Invalid ${field}: expected one of ${VALID_REASONING_EFFORTS.join(', ')}.`,
    );
  }
  if (
    backendId &&
    !EXTERNAL_BACKEND_SUPPORTED_EFFORTS[backendId].has(normalized)
  ) {
    throw new Error(
      `Invalid ${field}: "${normalized}" is not supported by backend "${backendId}".`,
    );
  }
  return normalized;
}

function parsePositiveBudgetString(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!STRICT_POSITIVE_DECIMAL_RE.test(trimmed)) return undefined;
  const val = Number(trimmed);
  return Number.isFinite(val) && val > 0 && val <= 10_000 ? val : undefined;
}

function parseTomlStringArrayLiteral(
  rawVal: string,
): readonly string[] | undefined {
  const trimmed = rawVal.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    return undefined;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/u.test(inner[i] ?? '')) i += 1;
    if (i >= inner.length) break;
    const quote = inner[i];
    if (quote !== '"' && quote !== "'") return undefined;
    i += 1;
    let value = '';
    let closed = false;
    while (i < inner.length) {
      const ch = inner[i];
      if (quote === '"' && ch === '\\') {
        if (i + 1 >= inner.length) return undefined;
        value += inner[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) {
        closed = true;
        i += 1;
        break;
      }
      value += ch;
      i += 1;
    }
    if (!closed) return undefined;
    items.push(value);
    while (i < inner.length && /\s/u.test(inner[i] ?? '')) i += 1;
    if (i < inner.length) {
      if (inner[i] !== ',') return undefined;
      i += 1;
    }
  }
  return items;
}

function parseTomlSimpleScalar(rawVal: string): string | undefined {
  const trimmed = rawVal.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    if (trimmed.length < 2 || trimmed[trimmed.length - 1] !== quote) {
      return undefined;
    }
    const inner = trimmed.slice(1, -1);
    if (inner.includes(quote) || (quote === '"' && inner.includes('\\'))) {
      return undefined;
    }
    return inner;
  }
  if (/^[a-z0-9_-]+$/iu.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function isAllowedCodexConfigOverride(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx <= 0) return false;
  const rawKey = trimmed.slice(0, eqIdx).trim();
  const rawVal = trimmed.slice(eqIdx + 1).trim();
  if (!rawKey || !rawVal) return false;
  if (
    /["'[\]{}\\\s]/u.test(rawKey) ||
    !CODEX_CANONICAL_CONFIG_KEY_RE.test(rawKey)
  ) {
    return false;
  }
  switch (rawKey) {
    case 'shell_environment_policy.inherit': {
      const scalar = parseTomlSimpleScalar(rawVal)?.toLowerCase();
      return scalar === 'none' || scalar === 'core';
    }
    case 'shell_environment_policy.ignore_default_excludes':
      return rawVal.toLowerCase() === 'false';
    case 'shell_environment_policy.exclude': {
      const items = parseTomlStringArrayLiteral(rawVal);
      return Boolean(
        items && items.length > 0 && items.every((s) => s.trim().length > 0),
      );
    }
    case 'shell_environment_policy.include_only': {
      const items = parseTomlStringArrayLiteral(rawVal);
      return Boolean(
        items &&
          items.length > 0 &&
          items.every((s) => SAFE_EXACT_ENV_NAME_RE.test(s)),
      );
    }
    case 'model_reasoning_effort': {
      const scalar = parseTomlSimpleScalar(rawVal)?.toLowerCase();
      return scalar !== undefined && VALID_REASONING_EFFORT_SET.has(scalar);
    }
    case 'model_reasoning_summary': {
      const scalar = parseTomlSimpleScalar(rawVal)?.toLowerCase();
      return (
        scalar !== undefined && CODEX_ALLOWED_REASONING_SUMMARIES.has(scalar)
      );
    }
    case 'model_verbosity': {
      const scalar = parseTomlSimpleScalar(rawVal)?.toLowerCase();
      return scalar !== undefined && CODEX_ALLOWED_VERBOSITIES.has(scalar);
    }
    case 'hide_agent_reasoning':
    case 'show_raw_agent_reasoning': {
      const lower = rawVal.toLowerCase();
      return lower === 'true' || lower === 'false';
    }
    default:
      return false;
  }
}

function assertAllowedExtraArgsForBackend(
  backendId: ExternalBackendId,
  extraArgs: readonly string[],
  field: string,
): readonly string[] {
  if (extraArgs.length === 0) return extraArgs;
  switch (backendId) {
    case 'native:codex-app-server': {
      for (let i = 0; i < extraArgs.length; i += 1) {
        const arg = extraArgs[i] ?? '';
        if (arg === '-c' || arg === '--config') {
          const nextVal = extraArgs[i + 1];
          if (nextVal === undefined || !isAllowedCodexConfigOverride(nextVal)) {
            throw new Error(
              `Invalid ${field}: "${arg}${nextVal !== undefined ? ` ${nextVal}` : ''}" is not permitted by the "${backendId}" allowlist.`,
            );
          }
          i += 1;
          continue;
        }
        if (arg.startsWith('-c=') || arg.startsWith('--config=')) {
          const val = arg.slice(arg.indexOf('=') + 1);
          if (!isAllowedCodexConfigOverride(val)) {
            throw new Error(
              `Invalid ${field}: "${arg}" is not permitted by the "${backendId}" allowlist.`,
            );
          }
          continue;
        }
        if (arg.startsWith('-c') && arg.length > 2) {
          const val = arg.slice(2);
          if (!isAllowedCodexConfigOverride(val)) {
            throw new Error(
              `Invalid ${field}: "${arg}" is not permitted by the "${backendId}" allowlist.`,
            );
          }
          continue;
        }
        throw new Error(
          `Invalid ${field}: "${arg}" is not permitted by the "${backendId}" allowlist.`,
        );
      }
      return extraArgs;
    }
    case 'native:claude-sdk': {
      for (let i = 0; i < extraArgs.length; i += 1) {
        const arg = extraArgs[i] ?? '';
        if (CLAUDE_ALLOWED_BOOLEAN_FLAGS.has(arg)) continue;
        if (arg === '--max-budget-usd') {
          const nextVal = extraArgs[i + 1];
          if (
            nextVal === undefined ||
            parsePositiveBudgetString(nextVal) === undefined
          ) {
            throw new Error(
              `Invalid ${field}: "${arg}" requires a positive budget <= 10000.`,
            );
          }
          i += 1;
          continue;
        }
        if (arg.startsWith('--max-budget-usd=')) {
          if (
            parsePositiveBudgetString(arg.slice('--max-budget-usd='.length)) ===
            undefined
          ) {
            throw new Error(
              `Invalid ${field}: "${arg}" requires a positive budget <= 10000.`,
            );
          }
          continue;
        }
        if (arg === '--fallback-model') {
          const nextVal = extraArgs[i + 1];
          if (nextVal === undefined || !SAFE_MODEL_ID_RE.test(nextVal)) {
            throw new Error(
              `Invalid ${field}: "${arg}" requires a safe model ID.`,
            );
          }
          i += 1;
          continue;
        }
        if (arg.startsWith('--fallback-model=')) {
          const val = arg.slice('--fallback-model='.length);
          if (!SAFE_MODEL_ID_RE.test(val)) {
            throw new Error(
              `Invalid ${field}: "${arg}" requires a safe model ID.`,
            );
          }
          continue;
        }
        throw new Error(
          `Invalid ${field}: "${arg}" is not permitted by the "${backendId}" allowlist.`,
        );
      }
      return extraArgs;
    }
    case 'acp:gemini': {
      for (const arg of extraArgs) {
        if (!GEMINI_ALLOWED_BOOLEAN_FLAGS.has(arg)) {
          throw new Error(
            `Invalid ${field}: "${arg}" is not permitted by the "${backendId}" allowlist.`,
          );
        }
      }
      return extraArgs;
    }
    case 'acp:agy':
    case 'acp:opencode':
      throw new Error(
        `Invalid ${field}: "${extraArgs[0] ?? ''}" is not permitted by the "${backendId}" allowlist.`,
      );
    default:
      throw new Error(
        `Invalid ${field}: "${extraArgs[0] ?? ''}" is not permitted by the "${backendId}" allowlist.`,
      );
  }
}

function assertOptionalWorkerName(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${field}: expected string.`);
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized || !WORKER_NAME_PATTERN.test(normalized)) {
    throw new Error(
      `Invalid ${field}: must match /^[a-z0-9][a-z0-9_-]{0,23}$/.`,
    );
  }
  if (
    RESERVED_WORKER_NAMES.has(normalized) ||
    normalized.startsWith('coordinator-')
  ) {
    throw new Error(`Invalid ${field}: "${normalized}" is reserved.`);
  }
  return normalized;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`Invalid ${label}: unexpected field "${key}".`);
    }
  }
}

function assertNonEmptyTrimmedString(
  value: unknown,
  field: string,
  maxLength = 4_000,
): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${field}: expected non-empty string.`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new Error(
      `Invalid ${field}: expected non-empty string (<= ${maxLength} chars).`,
    );
  }
  return trimmed;
}

function assertOptionalTrimmedString(
  value: unknown,
  field: string,
  maxLength = 4_000,
): string | undefined {
  if (value === undefined) return undefined;
  return assertNonEmptyTrimmedString(value, field, maxLength);
}

function assertSafeStringList(
  value: unknown,
  field: string,
  maxItems = 64,
  maxItemLength = 160,
): readonly string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new Error(
      `Invalid ${field}: expected string array (<= ${maxItems} items).`,
    );
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string') {
      throw new Error(`Invalid ${field}[${i}]: expected string.`);
    }
    const trimmed = item.trim();
    if (
      !trimmed ||
      trimmed.length > maxItemLength ||
      /[\r\n\0]/u.test(trimmed)
    ) {
      throw new Error(
        `Invalid ${field}[${i}]: expected single-line non-empty string.`,
      );
    }
    out.push(trimmed);
  }
  return out;
}

function assertConcurrencyInt(
  value: unknown,
  field: string,
  min = MIN_CONCURRENCY,
  max = MAX_CONCURRENCY,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `Invalid ${field}: expected integer between ${min} and ${max}.`,
    );
  }
  return value;
}

function assertLimitRecord(
  value: unknown,
  field: string,
  allowedKeys?: ReadonlySet<string>,
): Record<string, number | null> {
  if (!isPlainRecord(value)) {
    throw new Error(`Invalid ${field}: expected plain object.`);
  }
  const out: Record<string, number | null> = {};
  const entries = Object.entries(value);
  if (entries.length > 256) {
    throw new Error(`Invalid ${field}: too many entries.`);
  }
  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim();
    if (
      !key ||
      key.length > 160 ||
      FORBIDDEN_RECORD_KEYS.has(key) ||
      /[\r\n\0]/u.test(key) ||
      (allowedKeys && !allowedKeys.has(key))
    ) {
      const hint = allowedKeys
        ? ` Allowed keys: ${Array.from(allowedKeys).join(', ')}.`
        : '';
      throw new Error(`Invalid ${field} key "${rawKey}".${hint}`);
    }
    const parsedVal =
      rawVal === null
        ? null
        : assertConcurrencyInt(rawVal, `${field}["${key}"]`);
    if (Object.hasOwn(out, key) && out[key] !== parsedVal) {
      throw new Error(
        `Invalid ${field}: conflicting values for duplicate key "${key}".`,
      );
    }
    out[key] = parsedVal;
  }
  return out;
}

/**
 * Validates path-segment identifiers (`swarmId`, `decisionId`, `memberId`) before
 * interpolating them into Core HTTP URLs with `encodeURIComponent`.
 * Rejects empty values, slashes, traversal dots, control characters, and encoded separators.
 */
export function assertSafePathSegment(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${field}: expected non-empty string.`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new Error(`Invalid ${field}: expected 1..128 characters.`);
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    /[/\\\0\r\n]/u.test(trimmed) ||
    /%2f|%5c|%2e/iu.test(trimmed)
  ) {
    throw new Error(
      `Invalid ${field}: path separators and traversal segments are forbidden.`,
    );
  }
  return trimmed;
}

export function assertWorkerConcurrencyUpdateInput(
  raw: unknown,
): WorkerConcurrencyUpdateInput {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid concurrency update: expected plain object.');
  }
  assertAllowedKeys(raw, VALID_CONCURRENCY_KEYS, 'concurrency update');

  const out: {
    globalMaxConcurrent?: number;
    backendLimits?: Record<string, number | null>;
    adapterLimits?: Record<string, number | null>;
    providerAuthLimits?: Record<string, number | null>;
    modelLimits?: Record<string, number | null>;
    profileLimits?: Record<string, number | null>;
    externalPoolMaxProcesses?: number;
    externalPoolIdleTtlMs?: number;
  } = {};

  if (raw.globalMaxConcurrent !== undefined) {
    out.globalMaxConcurrent = assertConcurrencyInt(
      raw.globalMaxConcurrent,
      'globalMaxConcurrent',
    );
  }
  if (raw.backendLimits !== undefined) {
    out.backendLimits = assertLimitRecord(
      raw.backendLimits,
      'backendLimits',
      VALID_BACKEND_KINDS,
    );
  }
  if (raw.adapterLimits !== undefined) {
    out.adapterLimits = assertLimitRecord(
      raw.adapterLimits,
      'adapterLimits',
      VALID_EXTERNAL_BACKENDS,
    );
  }
  if (raw.providerAuthLimits !== undefined) {
    out.providerAuthLimits = assertLimitRecord(
      raw.providerAuthLimits,
      'providerAuthLimits',
    );
  }
  if (raw.modelLimits !== undefined) {
    out.modelLimits = assertLimitRecord(raw.modelLimits, 'modelLimits');
  }
  if (raw.profileLimits !== undefined) {
    out.profileLimits = assertLimitRecord(raw.profileLimits, 'profileLimits');
  }
  if (raw.externalPoolMaxProcesses !== undefined) {
    out.externalPoolMaxProcesses = assertConcurrencyInt(
      raw.externalPoolMaxProcesses,
      'externalPoolMaxProcesses',
    );
  }
  if (raw.externalPoolIdleTtlMs !== undefined) {
    out.externalPoolIdleTtlMs = assertConcurrencyInt(
      raw.externalPoolIdleTtlMs,
      'externalPoolIdleTtlMs',
      MIN_IDLE_TTL_MS,
      MAX_IDLE_TTL_MS,
    );
  }
  return out;
}

function assertWorkerRoutingPolicy(raw: unknown): WorkerRoutingPolicy {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid routingPolicy: expected plain object.');
  }
  assertAllowedKeys(raw, VALID_ROUTING_POLICY_KEYS, 'routingPolicy');
  if (
    typeof raw.mode !== 'string' ||
    !VALID_ROUTING_MODES.has(raw.mode as WorkerRoutingMode)
  ) {
    throw new Error('Invalid routingPolicy.mode.');
  }
  if (typeof raw.autoFallback !== 'boolean') {
    throw new Error('Invalid routingPolicy.autoFallback: expected boolean.');
  }
  if (
    raw.allowCostTierUpgradeOnFallback !== undefined &&
    typeof raw.allowCostTierUpgradeOnFallback !== 'boolean'
  ) {
    throw new Error(
      'Invalid routingPolicy.allowCostTierUpgradeOnFallback: expected boolean.',
    );
  }
  const modelAllowlist =
    raw.modelAllowlist !== undefined
      ? assertSafeStringList(
          raw.modelAllowlist,
          'routingPolicy.modelAllowlist',
          128,
        )
      : undefined;
  const modelDenylist =
    raw.modelDenylist !== undefined
      ? assertSafeStringList(
          raw.modelDenylist,
          'routingPolicy.modelDenylist',
          128,
        )
      : undefined;

  return {
    mode: raw.mode as WorkerRoutingMode,
    autoFallback: raw.autoFallback,
    ...(raw.allowCostTierUpgradeOnFallback !== undefined
      ? { allowCostTierUpgradeOnFallback: raw.allowCostTierUpgradeOnFallback }
      : {}),
    ...(modelAllowlist !== undefined ? { modelAllowlist } : {}),
    ...(modelDenylist !== undefined ? { modelDenylist } : {}),
  };
}

function assertExternalWorkerModelSpec(
  raw: unknown,
  field: string,
  backendId: ExternalBackendId,
): ExternalWorkerModelSpec {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid ${field}: expected plain object.`);
  }
  assertAllowedKeys(
    raw,
    new Set(['providerId', 'modelId', 'variant', 'effort']),
    field,
  );
  const modelId = assertSafeModelId(raw.modelId, `${field}.modelId`);
  const providerId = assertOptionalSafeProviderId(
    raw.providerId,
    `${field}.providerId`,
  );
  let variant: string | undefined;
  if (raw.variant !== undefined) {
    if (typeof raw.variant !== 'string' || raw.variant.length > 64) {
      throw new Error(`Invalid ${field}.variant: expected string.`);
    }
    variant = raw.variant;
  }
  const effort = assertOptionalEffortToken(
    raw.effort,
    `${field}.effort`,
    backendId,
  );
  return {
    ...(providerId ? { providerId } : {}),
    modelId,
    ...(variant !== undefined ? { variant } : {}),
    ...(effort ? { effort } : {}),
  };
}

function assertWorkerTargetSpec(raw: unknown, field: string): WorkerTargetSpec {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid ${field}: expected plain object.`);
  }
  if (raw.kind === 'builtin') {
    assertAllowedKeys(
      raw,
      new Set([
        'kind',
        'providerId',
        'modelId',
        'variant',
        'effort',
        'agentName',
        'access',
        'authMode',
      ]),
      field,
    );
    const providerId = assertSafeProviderId(
      raw.providerId,
      `${field}.providerId`,
    );
    const modelId = assertSafeModelId(raw.modelId, `${field}.modelId`);
    let variant: string | undefined;
    if (raw.variant !== undefined) {
      if (typeof raw.variant !== 'string' || raw.variant.length > 64) {
        throw new Error(`Invalid ${field}.variant: expected string.`);
      }
      variant = raw.variant;
    }
    const effort = assertOptionalEffortToken(raw.effort, `${field}.effort`);
    const agentName = assertOptionalTrimmedString(
      raw.agentName,
      `${field}.agentName`,
      128,
    );
    let access: WorkerAccessMode | undefined;
    if (raw.access !== undefined) {
      if (
        typeof raw.access !== 'string' ||
        !VALID_ACCESS_MODES.has(raw.access as WorkerAccessMode)
      ) {
        throw new Error(`Invalid ${field}.access.`);
      }
      access = raw.access as WorkerAccessMode;
    }
    let authMode: AuthMode | undefined;
    if (raw.authMode !== undefined) {
      if (
        typeof raw.authMode !== 'string' ||
        !VALID_AUTH_MODES.has(raw.authMode as AuthMode)
      ) {
        throw new Error(`Invalid ${field}.authMode.`);
      }
      authMode = raw.authMode as AuthMode;
    }
    const spec: BuiltinWorkerTargetSpec = {
      kind: 'builtin',
      providerId,
      modelId,
      ...(variant !== undefined ? { variant } : {}),
      ...(effort ? { effort } : {}),
      ...(agentName ? { agentName } : {}),
      ...(access ? { access } : {}),
      ...(authMode ? { authMode } : {}),
    };
    return spec;
  }

  if (raw.kind === 'external') {
    assertAllowedKeys(
      raw,
      new Set([
        'kind',
        'backendId',
        'authMode',
        'model',
        'access',
        'sandboxMode',
        'approvalPolicy',
        'extraArgs',
      ]),
      field,
    );
    if (
      typeof raw.backendId !== 'string' ||
      !VALID_EXTERNAL_BACKENDS.has(raw.backendId as ExternalBackendId)
    ) {
      throw new Error(`Invalid ${field}.backendId.`);
    }
    if (
      typeof raw.authMode !== 'string' ||
      !VALID_AUTH_MODES.has(raw.authMode as AuthMode)
    ) {
      throw new Error(`Invalid ${field}.authMode.`);
    }
    if (
      typeof raw.access !== 'string' ||
      !VALID_ACCESS_MODES.has(raw.access as WorkerAccessMode)
    ) {
      throw new Error(`Invalid ${field}.access.`);
    }
    if (
      typeof raw.sandboxMode !== 'string' ||
      !VALID_SANDBOX_MODES.has(raw.sandboxMode as WorkerSandboxMode)
    ) {
      throw new Error(`Invalid ${field}.sandboxMode.`);
    }
    if (
      typeof raw.approvalPolicy !== 'string' ||
      !VALID_APPROVAL_POLICIES.has(raw.approvalPolicy as WorkerApprovalPolicy)
    ) {
      throw new Error(`Invalid ${field}.approvalPolicy.`);
    }
    const backendId = raw.backendId as ExternalBackendId;
    const model =
      raw.model !== undefined
        ? assertExternalWorkerModelSpec(raw.model, `${field}.model`, backendId)
        : undefined;
    const extraArgs =
      raw.extraArgs !== undefined
        ? assertAllowedExtraArgsForBackend(
            backendId,
            assertSafeStringList(raw.extraArgs, `${field}.extraArgs`, 32, 256),
            `${field}.extraArgs`,
          )
        : undefined;
    const spec: ExternalWorkerTargetSpec = {
      kind: 'external',
      backendId,
      authMode: raw.authMode as AuthMode,
      ...(model ? { model } : {}),
      access: raw.access as WorkerAccessMode,
      sandboxMode: raw.sandboxMode as WorkerSandboxMode,
      approvalPolicy: raw.approvalPolicy as WorkerApprovalPolicy,
      ...(extraArgs ? { extraArgs } : {}),
    };
    return spec;
  }

  throw new Error(`Invalid ${field}.kind: expected "builtin" or "external".`);
}

function assertWorkerProfile(raw: unknown, field: string): WorkerProfile {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid ${field}: expected plain object.`);
  }
  assertAllowedKeys(
    raw,
    new Set([
      'id',
      'name',
      'description',
      'enabled',
      'builtinDefault',
      'roleHint',
      'target',
      'costTier',
      'strengths',
      'fallbackProfileIds',
      'maxConcurrencyOverride',
      'budgetCapUsdPerTask',
    ]),
    field,
  );
  const id = assertNonEmptyTrimmedString(raw.id, `${field}.id`, 64);
  if (
    !PROFILE_ID_PATTERN.test(id) ||
    FORBIDDEN_RECORD_KEYS.has(id) ||
    RESERVED_BUILTIN_PROFILE_IDS.has(id)
  ) {
    throw new Error(
      `Invalid ${field}.id "${id}": must match /^[a-z0-9][a-z0-9:._-]{0,63}$/ and not use a reserved built-in ID.`,
    );
  }
  const name = assertNonEmptyTrimmedString(raw.name, `${field}.name`, 80);
  const description = assertOptionalTrimmedString(
    raw.description,
    `${field}.description`,
    280,
  );
  if (typeof raw.enabled !== 'boolean') {
    throw new Error(`Invalid ${field}.enabled: expected boolean.`);
  }
  if (
    typeof raw.roleHint !== 'string' ||
    !VALID_ROLE_HINTS.has(raw.roleHint as WorkerRoleHint)
  ) {
    throw new Error(`Invalid ${field}.roleHint.`);
  }
  if (
    typeof raw.costTier !== 'string' ||
    !VALID_COST_TIERS.has(raw.costTier as WorkerCostTier)
  ) {
    throw new Error(`Invalid ${field}.costTier.`);
  }
  const target = assertWorkerTargetSpec(raw.target, `${field}.target`);
  const strengths =
    raw.strengths !== undefined
      ? assertSafeStringList(raw.strengths, `${field}.strengths`, 16, 64)
      : undefined;
  const fallbackProfileIds =
    raw.fallbackProfileIds !== undefined
      ? assertSafeStringList(
          raw.fallbackProfileIds,
          `${field}.fallbackProfileIds`,
          16,
          64,
        )
      : undefined;
  const maxConcurrencyOverride =
    raw.maxConcurrencyOverride !== undefined
      ? assertConcurrencyInt(
          raw.maxConcurrencyOverride,
          `${field}.maxConcurrencyOverride`,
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
      throw new Error(
        `Invalid ${field}.budgetCapUsdPerTask: expected positive number <= 10000.`,
      );
    }
    budgetCapUsdPerTask = raw.budgetCapUsdPerTask;
  }

  return {
    id,
    name,
    ...(description ? { description } : {}),
    enabled: raw.enabled,
    roleHint: raw.roleHint as WorkerRoleHint,
    target,
    costTier: raw.costTier as WorkerCostTier,
    ...(strengths ? { strengths } : {}),
    ...(fallbackProfileIds ? { fallbackProfileIds } : {}),
    ...(maxConcurrencyOverride !== undefined ? { maxConcurrencyOverride } : {}),
    ...(budgetCapUsdPerTask !== undefined ? { budgetCapUsdPerTask } : {}),
  };
}

function assertBuiltinProfileOverrides(
  raw: unknown,
): Readonly<Record<string, WorkerBuiltinProfileOverride>> {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid builtinProfileOverrides: expected plain object.');
  }
  const out: Record<string, WorkerBuiltinProfileOverride> = {};
  for (const [key, val] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || FORBIDDEN_RECORD_KEYS.has(trimmedKey)) {
      throw new Error(`Invalid builtinProfileOverrides key "${key}".`);
    }
    if (!isPlainRecord(val)) {
      throw new Error(
        `Invalid builtinProfileOverrides["${trimmedKey}"]: expected object.`,
      );
    }
    assertAllowedKeys(
      val,
      new Set(['enabled', 'maxConcurrencyOverride', 'fallbackProfileIds']),
      `builtinProfileOverrides["${trimmedKey}"]`,
    );
    const entry: {
      enabled?: boolean;
      maxConcurrencyOverride?: number;
      fallbackProfileIds?: readonly string[];
    } = {};
    if (val.enabled !== undefined) {
      if (typeof val.enabled !== 'boolean') {
        throw new Error(
          `Invalid builtinProfileOverrides["${trimmedKey}"].enabled.`,
        );
      }
      entry.enabled = val.enabled;
    }
    if (val.maxConcurrencyOverride !== undefined) {
      entry.maxConcurrencyOverride = assertConcurrencyInt(
        val.maxConcurrencyOverride,
        `builtinProfileOverrides["${trimmedKey}"].maxConcurrencyOverride`,
      );
    }
    if (val.fallbackProfileIds !== undefined) {
      entry.fallbackProfileIds = assertSafeStringList(
        val.fallbackProfileIds,
        `builtinProfileOverrides["${trimmedKey}"].fallbackProfileIds`,
        16,
        64,
      );
    }
    if (
      Object.hasOwn(out, trimmedKey) &&
      JSON.stringify(out[trimmedKey]) !== JSON.stringify(entry)
    ) {
      throw new Error(
        `Invalid builtinProfileOverrides: conflicting values for duplicate key "${trimmedKey}".`,
      );
    }
    out[trimmedKey] = entry;
  }
  return out;
}

export function assertWorkerProfilesUpdateInput(
  raw: unknown,
): WorkerProfilesUpdateInput {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid worker profiles update: expected plain object.');
  }
  assertAllowedKeys(raw, VALID_PROFILES_UPDATE_KEYS, 'worker profiles update');

  const out: {
    routingPolicy?: WorkerRoutingPolicy;
    customProfiles?: readonly WorkerProfile[];
    builtinProfileOverrides?: Readonly<
      Record<string, WorkerBuiltinProfileOverride>
    >;
  } = {};

  if (raw.routingPolicy !== undefined) {
    out.routingPolicy = assertWorkerRoutingPolicy(raw.routingPolicy);
  }
  if (raw.customProfiles !== undefined) {
    if (
      !Array.isArray(raw.customProfiles) ||
      raw.customProfiles.length > MAX_CUSTOM_PROFILES
    ) {
      throw new Error(
        `Invalid customProfiles: expected array (<= ${MAX_CUSTOM_PROFILES} items).`,
      );
    }
    out.customProfiles = raw.customProfiles.map((item, idx) =>
      assertWorkerProfile(item, `customProfiles[${idx}]`),
    );
  }
  if (raw.builtinProfileOverrides !== undefined) {
    out.builtinProfileOverrides = assertBuiltinProfileOverrides(
      raw.builtinProfileOverrides,
    );
  }
  return out;
}

/**
 * Defense-in-depth projection guaranteeing only Renderer-safe public probe fields
 * cross the Electron IPC boundary (never `resolvedExecutable` or host paths).
 */
export function sanitizePublicExternalWorkerProbe(
  raw: unknown,
): ExternalWorkerProbePublic | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (
    typeof raw.backendId !== 'string' ||
    !VALID_EXTERNAL_BACKENDS.has(raw.backendId as ExternalBackendId)
  ) {
    return undefined;
  }
  const authStatus: ExternalWorkerProbePublic['authStatus'] =
    typeof raw.authStatus === 'string' &&
    VALID_AUTH_STATUSES.has(
      raw.authStatus as ExternalWorkerProbePublic['authStatus'],
    )
      ? (raw.authStatus as ExternalWorkerProbePublic['authStatus'])
      : 'unknown';
  const version =
    typeof raw.version === 'string' && raw.version.trim()
      ? raw.version.trim()
      : undefined;
  const reason =
    typeof raw.reason === 'string' && raw.reason.trim()
      ? raw.reason.trim()
      : undefined;
  const checkedAt =
    typeof raw.checkedAt === 'string' && raw.checkedAt.trim()
      ? raw.checkedAt.trim()
      : new Date().toISOString();

  return {
    backendId: raw.backendId as ExternalBackendId,
    available: Boolean(raw.available),
    healthy: Boolean(raw.healthy),
    ...(version ? { version } : {}),
    authStatus,
    supportsDynamicModel: Boolean(raw.supportsDynamicModel),
    supportsEffort: Boolean(raw.supportsEffort),
    ...(reason ? { reason } : {}),
    checkedAt,
  };
}

export function assertSwarmStartInput(raw: unknown): SwarmStartInput {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid startSwarm input: expected plain object.');
  }
  assertAllowedKeys(raw, VALID_SWARM_START_KEYS, 'startSwarm input');
  const goal = assertNonEmptyTrimmedString(raw.goal, 'goal', 32_000);
  let mode: SwarmMode | undefined;
  if (raw.mode !== undefined) {
    if (
      typeof raw.mode !== 'string' ||
      !VALID_SWARM_MODES.has(raw.mode as SwarmMode)
    ) {
      throw new Error('Invalid mode: expected "direct-worker" or "team".');
    }
    mode = raw.mode as SwarmMode;
  }
  const title = assertOptionalTrimmedString(raw.title, 'title', 120);
  const sourceConversationId = assertOptionalTrimmedString(
    raw.sourceConversationId,
    'sourceConversationId',
    160,
  );
  const workspacePath = assertOptionalTrimmedString(
    raw.workspacePath,
    'workspacePath',
    2_048,
  );
  const profileId = assertOptionalTrimmedString(
    raw.profileId,
    'profileId',
    128,
  );
  const model = assertOptionalQualifiedModelSpec(raw.model, 'model');
  const reasoningEffort = assertOptionalEffortToken(
    raw.reasoningEffort,
    'reasoningEffort',
  );
  let variant: string | undefined;
  if (raw.variant !== undefined) {
    if (typeof raw.variant !== 'string' || raw.variant.length > 64) {
      throw new Error('Invalid variant: expected string.');
    }
    variant = raw.variant;
  }
  let access: WorkerAccessMode | undefined;
  if (raw.access !== undefined) {
    if (
      typeof raw.access !== 'string' ||
      !VALID_ACCESS_MODES.has(raw.access as WorkerAccessMode)
    ) {
      throw new Error('Invalid access: expected "read" or "read-write".');
    }
    access = raw.access as WorkerAccessMode;
  }
  let workspace: SwarmWorkspaceKind | undefined;
  if (raw.workspace !== undefined) {
    if (
      typeof raw.workspace !== 'string' ||
      !VALID_SWARM_WORKSPACES.has(raw.workspace as SwarmWorkspaceKind)
    ) {
      throw new Error('Invalid workspace: expected "inherit" or "share".');
    }
    workspace = raw.workspace as SwarmWorkspaceKind;
  }
  let priority: SwarmPriority | undefined;
  if (raw.priority !== undefined) {
    if (
      typeof raw.priority !== 'string' ||
      !VALID_SWARM_PRIORITIES.has(raw.priority as SwarmPriority)
    ) {
      throw new Error('Invalid priority.');
    }
    priority = raw.priority as SwarmPriority;
  }
  const workerName = assertOptionalWorkerName(raw.workerName, 'workerName');
  const limits =
    raw.limits !== undefined
      ? assertSwarmLimitsOverride(raw.limits)
      : undefined;

  return {
    goal,
    ...(mode ? { mode } : {}),
    ...(title ? { title } : {}),
    ...(sourceConversationId ? { sourceConversationId } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(profileId ? { profileId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(variant !== undefined ? { variant } : {}),
    ...(access ? { access } : {}),
    ...(workspace ? { workspace } : {}),
    ...(priority ? { priority } : {}),
    ...(workerName ? { workerName } : {}),
    ...(limits ? { limits } : {}),
  };
}

export function assertSwarmLimitsOverride(raw: unknown): SwarmLimitsOverride {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid limits: expected plain object.');
  }
  assertAllowedKeys(raw, VALID_SWARM_LIMIT_KEYS, 'limits');
  const out: {
    maxTurns?: number;
    maxMembers?: number;
    maxStallNudges?: number;
    maxBodyChars?: number;
  } = {};
  if (raw.maxTurns !== undefined) {
    out.maxTurns = assertConcurrencyInt(
      raw.maxTurns,
      'limits.maxTurns',
      1,
      1000,
    );
  }
  if (raw.maxMembers !== undefined) {
    out.maxMembers = assertConcurrencyInt(
      raw.maxMembers,
      'limits.maxMembers',
      1,
      64,
    );
  }
  if (raw.maxStallNudges !== undefined) {
    out.maxStallNudges = assertConcurrencyInt(
      raw.maxStallNudges,
      'limits.maxStallNudges',
      1,
      100,
    );
  }
  if (raw.maxBodyChars !== undefined) {
    out.maxBodyChars = assertConcurrencyInt(
      raw.maxBodyChars,
      'limits.maxBodyChars',
      128,
      200_000,
    );
  }
  return out;
}

export function assertSwarmFinishSummary(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  return assertOptionalTrimmedString(raw, 'summary', 32_000);
}

export function assertRetainedWorktreeCleanupOptions(
  raw: unknown,
): RetainedWorktreeCleanupInput {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw)) {
    throw new Error(
      'Invalid cleanupRetainedWorktree options: expected plain object.',
    );
  }
  assertAllowedKeys(raw, new Set(['force']), 'cleanupRetainedWorktree options');
  if (raw.force !== undefined && typeof raw.force !== 'boolean') {
    throw new Error('Invalid cleanupRetainedWorktree.force: expected boolean.');
  }
  return raw.force !== undefined ? { force: raw.force } : {};
}

export function assertSwarmMessagesQuery(
  sinceSeq: unknown,
  limit: unknown,
): SwarmMessagesQuery {
  const out: { since?: number; limit?: number } = {};
  if (sinceSeq !== undefined) {
    if (
      typeof sinceSeq !== 'number' ||
      !Number.isSafeInteger(sinceSeq) ||
      sinceSeq < 0
    ) {
      throw new Error('Invalid sinceSeq: expected non-negative safe integer.');
    }
    out.since = sinceSeq;
  }
  if (limit !== undefined) {
    if (
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 200
    ) {
      throw new Error('Invalid limit: expected integer between 1 and 200.');
    }
    out.limit = limit;
  }
  return out;
}

export function assertSwarmPostMessagePayload(
  text: unknown,
  options: unknown,
): SwarmPostMessageInput {
  const body = assertNonEmptyTrimmedString(text, 'text', 64_000);
  if (options === undefined) {
    return { text: body };
  }
  if (!isPlainRecord(options)) {
    throw new Error('Invalid postSwarmMessage options: expected plain object.');
  }
  assertAllowedKeys(
    options,
    VALID_SWARM_POST_OPTION_KEYS,
    'postSwarmMessage options',
  );
  const mentions =
    options.mentions !== undefined
      ? assertSafeStringList(options.mentions, 'options.mentions', 64, 64)
      : undefined;
  let kind: SwarmPostMessageInput['kind'];
  if (options.kind !== undefined) {
    if (
      typeof options.kind !== 'string' ||
      !VALID_SWARM_POST_KINDS.has(
        options.kind as Extract<
          SwarmMessageKind,
          'post' | 'decision' | 'system'
        >,
      )
    ) {
      throw new Error('Invalid options.kind.');
    }
    kind = options.kind as SwarmPostMessageInput['kind'];
  }
  return {
    text: body,
    ...(mentions ? { mentions } : {}),
    ...(kind ? { kind } : {}),
  };
}

export function assertSwarmDeleteOptions(raw: unknown): {
  readonly force?: boolean;
} {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid deleteSwarm options: expected plain object.');
  }
  assertAllowedKeys(raw, new Set(['force']), 'deleteSwarm options');
  if (raw.force !== undefined && typeof raw.force !== 'boolean') {
    throw new Error('Invalid deleteSwarm.force: expected boolean.');
  }
  return raw.force !== undefined ? { force: raw.force } : {};
}

export function assertSwarmDecisionsOptions(raw: unknown): {
  readonly pendingOnly?: boolean;
} {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid listSwarmDecisions options: expected object.');
  }
  assertAllowedKeys(
    raw,
    new Set(['pendingOnly']),
    'listSwarmDecisions options',
  );
  if (raw.pendingOnly !== undefined && typeof raw.pendingOnly !== 'boolean') {
    throw new Error('Invalid pendingOnly: expected boolean.');
  }
  return raw.pendingOnly !== undefined ? { pendingOnly: raw.pendingOnly } : {};
}

export function assertSwarmDecisionReply(decision: unknown): PermissionReply {
  if (decision !== 'allow-once' && decision !== 'deny') {
    throw new Error(
      'Invalid Swarm decision reply: strictly expected "allow-once" or "deny".',
    );
  }
  return decision;
}
