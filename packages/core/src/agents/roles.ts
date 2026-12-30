import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { CreatedLocalRuntimeHost } from '@mavis/local-runtime-v2/process-local';

import { writeTextAtomic } from '../fs/atomic-write.js';

export const TINY_BUNNY_ROLE_AGENT_NAMES = {
  planner: 'planner',
  workerLite: 'worker-lite',
  workerFull: 'worker-full',
} as const;

export type TinyBunnyRoleAgentName =
  (typeof TINY_BUNNY_ROLE_AGENT_NAMES)[keyof typeof TINY_BUNNY_ROLE_AGENT_NAMES];

/**
 * Upstream MiniMax Code (`83d6ef8`) trusted built-in role names reused directly by Tiny Bunny.
 * - `mavis`: ONLY non-coordinator agent in `83d6ef8` where `isAuthoritativeMainProfile` grants
 *   native `task`/`task_append`/`task_query`/`task_output`/`task_stop` while withholding all
 *   `COORDINATOR_ONLY_TOOL_NAMES` (`assignment_*`, `send_to_user`, `bunny_task_space_*`).
 * - `worker`: bounded execution subagent (`DELEGATION_TOOL_NAMES` stripped by `canonical-tool-policy.ts`).
 * - `explore`: read-only research/mapping subagent (`write`/`edit`/`website_deploy`/`task*`/Space-write/`computer_*` stripped).
 * - `verifier`: read-only independent verification subagent (`write`/`edit`/`website_deploy`/`task`/`task_append`/Space-write/`computer_*` stripped).
 */
export const NATIVE_BUILTIN_ROLE_NAMES = {
  supervisor: 'mavis',
  worker: 'worker',
  explore: 'explore',
  verifier: 'verifier',
} as const;

export type NativeBuiltinRoleName =
  (typeof NATIVE_BUILTIN_ROLE_NAMES)[keyof typeof NATIVE_BUILTIN_ROLE_NAMES];

export type RoleTierId =
  | 'bunny'
  | 'planner'
  | 'worker-lite'
  | 'worker-full'
  | 'supervisor'
  | 'worker'
  | 'explore'
  | 'verifier';

/**
 * Upstream v2 frozen snapshot marker meaning "explicitly 0 MCP servers"
 * (`mcpServers: []` in agent.md freezes as `[":none"]`; omitted freezes as `[]` = unrestricted).
 */
export const FROZEN_MCP_SERVERS_NONE = ':none';

/** Delegation tools gated to authoritative built-in main/coordinator profiles in upstream `83d6ef8`. */
export const DELEGATION_TOOL_NAMES: readonly string[] = Object.freeze([
  'task',
  'task_append',
]);

/** Task inspection/control tools paired with delegation for Supervisor orchestration. */
export const TASK_CONTROL_TOOL_NAMES: readonly string[] = Object.freeze([
  'task_query',
  'task_output',
  'task_stop',
]);

/** Full native task-family tools available to native built-in Supervisor (`mavis`), NEVER custom agents. */
export const SUPERVISOR_NATIVE_DELEGATION_TOOLS: readonly string[] =
  Object.freeze([...DELEGATION_TOOL_NAMES, ...TASK_CONTROL_TOOL_NAMES]);

/** Strict read-only toolset for Planner: research and plan only, never mutate files, run shell, or delegate. */
export const PLANNER_READONLY_TOOLS: readonly string[] = Object.freeze([
  'read',
  'grep',
  'glob',
  'web_fetch',
  'skill',
]);

/** Explicit deny list paired with PLANNER_READONLY_TOOLS as defense-in-depth. */
export const PLANNER_DISALLOWED_TOOLS: readonly string[] = Object.freeze([
  'write',
  'edit',
  'bash',
  'website_deploy',
  ...DELEGATION_TOOL_NAMES,
  ...TASK_CONTROL_TOOL_NAMES,
]);

/**
 * Default execution toolset for worker-lite and MiniApp detail agents:
 * filesystem + search + bash + web_fetch + skills + PTC script saving (`run_code` is
 * activated by session `toolCallMode: 'ptc'` over the allowed tools).
 */
export const WORKER_LITE_TOOLS: readonly string[] = Object.freeze([
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'glob',
  'web_fetch',
  'skill',
  'save_run_code_script',
]);

/** Explicit deny list confirming execution workers never gain task delegation tools. */
export const WORKER_DISALLOWED_TOOLS: readonly string[] = Object.freeze([
  ...DELEGATION_TOOL_NAMES,
  ...TASK_CONTROL_TOOL_NAMES,
]);

/**
 * Read-only inspection toolset matching upstream built-in `verifier` (`canonical-tool-policy.ts`):
 * inspect files and run read-only verification commands, never edit project files or delegate tasks.
 */
export const VERIFIER_READONLY_TOOLS: readonly string[] = Object.freeze([
  'read',
  'grep',
  'glob',
  'bash',
  'skill',
]);

/** Explicit write/mutation/delegation tools blocked on built-in `verifier` by upstream `canonical-tool-policy.ts`. */
export const VERIFIER_DISALLOWED_TOOLS: readonly string[] = Object.freeze([
  'write',
  'edit',
  'website_deploy',
  'ppt_preview',
  'todowrite',
  ...DELEGATION_TOOL_NAMES,
  'memory',
  'ask_user',
]);

const STRICT_AGENT_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/u;
const WINDOWS_RESERVED_AGENT_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
const MAX_AGENT_NAME_LENGTH = 64;
const RESERVED_BUILTIN_AGENT_NAMES = new Set([
  'mavis',
  'main',
  'bunny',
  'explore',
  'worker',
  'verifier',
]);

export interface AgentModelSpec {
  /** Source-qualified model key (`<providerId>/<modelId>`, e.g. `minimax/MiniMax-M2.7`). */
  readonly model?: string;
  /** Optional thinking effort level (e.g. `low`, `medium`, `high`, `highest`). */
  readonly effort?: string;
  /** Optional context window cap. */
  readonly contextWindow?: number;
  /** Optional max output tokens cap. */
  readonly maxOutputTokens?: number;
}

/**
 * Role model configuration aligned with Tiny Bunny SSOT section 2.2 and W2 Issue #30:
 * 1. Bunny (coordinator main model)
 * 2. Planner (independent strong reasoning model, read-only, 0 plugins)
 * 3. Worker (`worker-lite` default execution model; `worker-full` inherits unless overridden)
 * 4. MiniApp Detail Agents (`app-<pluginId>`, inherit Worker model by default, per-app overrideable)
 * 5. Supervisor (optional lightweight coordination model; inherits cheap `worker` by default, NEVER `planner`)
 * 6. Verifier (optional user-controlled model passed to built-in `verifier` via native `task(model, effort)` or subagent rules; NEVER silently escalates to `planner`)
 */
export interface FourTierModelConfig {
  readonly bunny?: AgentModelSpec;
  readonly planner?: AgentModelSpec;
  readonly worker?: AgentModelSpec;
  readonly workerFull?: AgentModelSpec;
  readonly supervisor?: AgentModelSpec;
  readonly verifier?: AgentModelSpec;
  readonly appDetailOverrides?: Readonly<Record<string, AgentModelSpec>>;
}

export interface RoleCapabilityDescriptor {
  readonly role: Exclude<RoleTierId, 'bunny'>;
  readonly agentName: string;
  readonly origin: 'custom' | 'builtin';
  readonly readOnly: boolean;
  readonly canDelegateTask: boolean;
  readonly canManageAssignments: boolean;
  readonly mcpPolicy: 'none' | 'on-demand' | 'all' | 'inherited';
  readonly modelInheritance:
    | 'planner'
    | 'worker'
    | 'worker-or-parent'
    | 'explicit-or-parent'
    | 'parent';
  readonly summary: string;
  readonly runtimeBoundaryNote: string;
}

/**
 * Honest capability matrix reflecting verified upstream `83d6ef8` + `U1–U7` runtime boundaries:
 * - No `swarm-coordinator`/`swarm-worker`/`swarm-readonly` role family.
 * - Custom agents (`trustedBuiltin=false`) cannot invoke `task`/`task_append`; multi-worker
 *   Supervisor orchestration uses trusted built-in `mavis` (`assignment_create(agent_name="mavis")`).
 * - Built-in `worker`, `explore`, and `verifier` are reused directly with native tool ceilings.
 */
export const TINY_BUNNY_ROLE_CAPABILITIES: readonly RoleCapabilityDescriptor[] =
  Object.freeze([
    Object.freeze({
      role: 'planner',
      agentName: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
      origin: 'custom',
      readOnly: true,
      canDelegateTask: false,
      canManageAssignments: false,
      mcpPolicy: 'none',
      modelInheritance: 'planner',
      summary:
        'Read-only research and task-decomposition specialist (0 plugins, dedicated reasoning model).',
      runtimeBoundaryNote:
        'Custom agent: strictly read-only, mcpServers=[":none"], no write/edit/bash/website_deploy/task tools.',
    }),
    Object.freeze({
      role: 'worker-lite',
      agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
      origin: 'custom',
      readOnly: false,
      canDelegateTask: false,
      canManageAssignments: false,
      mcpPolicy: 'on-demand',
      modelInheritance: 'worker',
      summary:
        'Default low-overhead execution worker (0 plugins by default; per-dispatch U5 mcpServers allowlist).',
      runtimeBoundaryNote:
        'Custom agent: bounded file/bash/PTC execution; no task delegation or assignment tools.',
    }),
    Object.freeze({
      role: 'worker-full',
      agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerFull,
      origin: 'custom',
      readOnly: false,
      canDelegateTask: false,
      canManageAssignments: false,
      mcpPolicy: 'all',
      modelInheritance: 'worker',
      summary:
        'Multi-plugin fallback worker with unrestricted enabled MCP access.',
      runtimeBoundaryNote:
        'Custom agent: full MCP access; explicitly denies task delegation and holds no assignment tools.',
    }),
    Object.freeze({
      role: 'supervisor',
      agentName: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
      origin: 'builtin',
      readOnly: false,
      canDelegateTask: true,
      canManageAssignments: false,
      mcpPolicy: 'inherited',
      modelInheritance: 'worker-or-parent',
      summary:
        'Native multi-session collaboration Supervisor (`mavis`) using native `task`/`task_append`.',
      runtimeBoundaryNote:
        'Trusted built-in (`isAuthoritativeMainProfile=true`): exposes native task/task_append/task_query/task_output/task_stop while withholding all coordinator assignment_* tools; `ensureCapabilityRoleAgents` binds its native Bunny task model to cheap `models.worker` (or explicit `models.supervisor` override), never `models.planner`, while Bunny main conversation keeps `models.bunny`.',
    }),
    Object.freeze({
      role: 'worker',
      agentName: NATIVE_BUILTIN_ROLE_NAMES.worker,
      origin: 'builtin',
      readOnly: false,
      canDelegateTask: false,
      canManageAssignments: false,
      mcpPolicy: 'inherited',
      modelInheritance: 'parent',
      summary:
        'Built-in bounded execution subagent for Supervisor `task` delegation.',
      runtimeBoundaryNote:
        'Built-in canonical role (`canonical-tool-policy.ts`): DELEGATION_TOOL_NAMES (`task`/`task_append`) stripped; never promoted to supervisor.',
    }),
    Object.freeze({
      role: 'explore',
      agentName: NATIVE_BUILTIN_ROLE_NAMES.explore,
      origin: 'builtin',
      readOnly: true,
      canDelegateTask: false,
      canManageAssignments: false,
      mcpPolicy: 'inherited',
      modelInheritance: 'parent',
      summary:
        'Built-in read-only repository investigation and evidence-gathering subagent.',
      runtimeBoundaryNote:
        'Built-in canonical role (`canonical-tool-policy.ts`): blocks write/edit/website_deploy/task*/Space-write/computer_*.',
    }),
    Object.freeze({
      role: 'verifier',
      agentName: NATIVE_BUILTIN_ROLE_NAMES.verifier,
      origin: 'builtin',
      readOnly: true,
      canDelegateTask: false,
      canManageAssignments: false,
      mcpPolicy: 'inherited',
      modelInheritance: 'explicit-or-parent',
      summary:
        'Built-in read-only independent verification subagent (supports explicit user-selected model/effort).',
      runtimeBoundaryNote:
        'Built-in canonical role (`canonical-tool-policy.ts`): blocks write/edit/website_deploy/task/task_append/Space-write/computer_*; model controlled via native task(model, effort) or subagentModelRules.',
    }),
  ]);

export type RoleModelBindingStatus =
  'configured' | 'inherited' | 'fallback' | 'unavailable';

export interface RoleModelBindingResolution {
  readonly role: RoleTierId;
  readonly configuredModel?: AgentModelSpec;
  readonly effectiveModel?: AgentModelSpec;
  readonly status: RoleModelBindingStatus;
  /** Set when a configured or inherited model key is absent from the active single model catalog (e.g. after switching Provider). */
  readonly staleModelKey?: string;
  readonly reason: string;
}

export interface CanonicalAgentSpec {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly model?: string;
  readonly effort?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  /** Undefined inherits runtime ceiling; `[]` disables all native tools. */
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  /** Undefined = unrestricted MCP (`[]` frozen); `[]` = 0 MCP (`[":none"]` frozen); `[...]` = allowlist. */
  readonly mcpServers?: readonly string[];
  readonly skills?: readonly string[];
  readonly defaultWorkspaceDir?: string;
  readonly systemPrompt: string;
}

export type AgentSyncAction = 'created' | 'updated' | 'unchanged';

export interface SyncedAgentRecord {
  readonly name: string;
  readonly displayName: string;
  readonly action: AgentSyncAction;
  readonly agentFilePath: string;
  readonly model?: string;
  readonly effort?: string;
  readonly mcpServers?: readonly string[];
  readonly tools?: readonly string[];
}

export interface EnsureCapabilityRoleAgentsOptions {
  readonly models?: FourTierModelConfig;
  readonly defaultWorkspaceDir?: string;
}

export interface EnsureCapabilityRoleAgentsResult {
  readonly planner: SyncedAgentRecord;
  readonly workerLite: SyncedAgentRecord;
  readonly workerFull: SyncedAgentRecord;
  /** Live resolution & binding status for native built-in `mavis` Supervisor (synced via Bunny task model). */
  readonly supervisor?: RoleModelBindingResolution;
  /** Unified single-catalog role model resolutions computed during sync. */
  readonly roleBindings?: Readonly<{
    readonly planner: RoleModelBindingResolution;
    readonly workerLite: RoleModelBindingResolution;
    readonly workerFull: RoleModelBindingResolution;
    readonly supervisor: RoleModelBindingResolution;
    readonly verifier: RoleModelBindingResolution;
  }>;
}

/** Minimal runtime handle required by Tiny Bunny agent registries (avoids circular imports). */
export interface AgentRegistryHostHandle {
  readonly dataDir: string;
  readonly host: CreatedLocalRuntimeHost;
}

export function assertValidCustomAgentName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed !== name) {
    throw new Error(
      `Invalid custom agent name: "${name}" (cannot be empty or padded).`,
    );
  }
  if (trimmed.length > MAX_AGENT_NAME_LENGTH) {
    throw new Error(
      `Invalid custom agent name: "${name}" exceeds max length ${MAX_AGENT_NAME_LENGTH}.`,
    );
  }
  if (!STRICT_AGENT_NAME_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid custom agent name: "${name}" must match /^[a-z][a-z0-9_-]*$/.`,
    );
  }
  if (WINDOWS_RESERVED_AGENT_NAMES.test(trimmed)) {
    throw new Error(
      `Invalid custom agent name: "${name}" is a Windows reserved device name.`,
    );
  }
  if (RESERVED_BUILTIN_AGENT_NAMES.has(trimmed)) {
    throw new Error(
      `Invalid custom agent name: "${name}" conflicts with a reserved builtin agent.`,
    );
  }
  return trimmed;
}

export function assertValidQualifiedModel(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.indexOf('/');
  if (
    !trimmed ||
    trimmed !== model ||
    /\s/u.test(trimmed) ||
    slash <= 0 ||
    slash === trimmed.length - 1
  ) {
    throw new Error(
      `Invalid agent model "${model}": must use non-whitespace "<providerId>/<modelId>" format.`,
    );
  }
  return trimmed;
}

export function normalizeUniqueStringList(
  values: readonly string[],
  fieldName: string,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(
        `Invalid ${fieldName} entry: expected a non-empty string.`,
      );
    }
    const trimmed = item.trim();
    const key = trimmed.normalize('NFKC').toLocaleLowerCase('en-US');
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return Object.freeze(out);
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function appendYamlStringList(
  lines: string[],
  key: string,
  values: readonly string[],
): void {
  if (values.length === 0) {
    lines.push(`${key}: []`);
    return;
  }
  lines.push(`${key}:`);
  for (const item of values) {
    lines.push(`  - ${yamlScalar(item)}`);
  }
}

/**
 * Renders a deterministic canonical `agent.md` document matching
 * `packages/local-runtime-v2/src/service/agent/storage/canonical-agent-config.ts`.
 */
export function serializeCanonicalAgentMarkdown(
  spec: CanonicalAgentSpec,
): string {
  const name = assertValidCustomAgentName(spec.name);
  const description = spec.description.trim();
  if (!description) {
    throw new Error(`Agent "${name}" requires a non-empty description.`);
  }
  const displayName = spec.displayName.trim() || name;

  const lines: string[] = [
    '---',
    `name: ${yamlScalar(name)}`,
    `description: ${yamlScalar(description)}`,
  ];

  if (spec.model !== undefined && spec.model.trim() !== '') {
    lines.push(`model: ${yamlScalar(assertValidQualifiedModel(spec.model))}`);
  }
  if (spec.effort !== undefined && spec.effort.trim() !== '') {
    lines.push(`effort: ${yamlScalar(spec.effort.trim())}`);
  }
  if (spec.tools !== undefined) {
    appendYamlStringList(
      lines,
      'tools',
      normalizeUniqueStringList(spec.tools, 'tools'),
    );
  }
  if (spec.disallowedTools !== undefined) {
    appendYamlStringList(
      lines,
      'disallowedTools',
      normalizeUniqueStringList(spec.disallowedTools, 'disallowedTools'),
    );
  }
  if (spec.mcpServers !== undefined) {
    appendYamlStringList(
      lines,
      'mcpServers',
      normalizeUniqueStringList(spec.mcpServers, 'mcpServers'),
    );
  }
  if (spec.skills !== undefined) {
    appendYamlStringList(
      lines,
      'skills',
      normalizeUniqueStringList(spec.skills, 'skills'),
    );
  }

  const xMavisLines: string[] = [];
  if (displayName) {
    xMavisLines.push(`  displayName: ${yamlScalar(displayName)}`);
  }
  if (spec.contextWindow !== undefined) {
    if (!Number.isSafeInteger(spec.contextWindow) || spec.contextWindow <= 0) {
      throw new Error(
        `Agent "${name}" contextWindow must be a positive safe integer.`,
      );
    }
    xMavisLines.push(`  contextWindow: ${spec.contextWindow}`);
  }
  if (spec.maxOutputTokens !== undefined) {
    if (
      !Number.isSafeInteger(spec.maxOutputTokens) ||
      spec.maxOutputTokens <= 0
    ) {
      throw new Error(
        `Agent "${name}" maxOutputTokens must be a positive safe integer.`,
      );
    }
    xMavisLines.push(`  maxOutputTokens: ${spec.maxOutputTokens}`);
  }
  if (
    spec.defaultWorkspaceDir !== undefined &&
    spec.defaultWorkspaceDir.trim() !== ''
  ) {
    xMavisLines.push(
      `  defaultWorkspaceDir: ${yamlScalar(spec.defaultWorkspaceDir.trim())}`,
    );
  }
  if (xMavisLines.length > 0) {
    lines.push('x-mavis:');
    lines.push(...xMavisLines);
  }

  lines.push('---');
  const body = spec.systemPrompt.trim();
  return body.length > 0
    ? `${lines.join('\n')}\n\n${body}\n`
    : `${lines.join('\n')}\n`;
}

/**
 * Idempotently creates or updates a Custom Agent via its canonical `<dataDir>/agents/<name>/agent.md`.
 *
 * Writes the canonical file atomically and verifies upstream visibility via `agentRoutes.getLocalAgent(name)`
 * (which parses and validates the canonical frontmatter including `model`, `effort`, `tools`,
 * `disallowedTools`, and `mcpServers` without invoking cloud content-safety checks).
 * Existing sessions keep their frozen `session_agent_definitions`; updates take effect on new
 * sessions / turn-over ("换段生效").
 */
export async function upsertCanonicalLocalAgent(
  runtime: AgentRegistryHostHandle,
  spec: CanonicalAgentSpec,
): Promise<SyncedAgentRecord> {
  const name = assertValidCustomAgentName(spec.name);
  const displayName = spec.displayName.trim() || name;
  const serialized = serializeCanonicalAgentMarkdown({
    ...spec,
    name,
    displayName,
  });
  const agentFilePath = path.join(runtime.dataDir, 'agents', name, 'agent.md');

  const existed = existsSync(agentFilePath);
  const currentContent = existed
    ? readFileSync(agentFilePath, 'utf8')
    : undefined;

  let action: AgentSyncAction;
  if (!existed) {
    writeTextAtomic(agentFilePath, serialized, {
      tempPrefix: '.agent-md-tmp-',
    });
    action = 'created';
  } else if (currentContent !== serialized) {
    writeTextAtomic(agentFilePath, serialized, {
      tempPrefix: '.agent-md-tmp-',
    });
    action = 'updated';
  } else {
    action = 'unchanged';
  }

  const resolved = await runtime.host.apiHost.agentRoutes.getLocalAgent(name);
  if (!resolved) {
    throw new Error(
      `Canonical custom agent "${name}" at ${agentFilePath} was not recognized by upstream LocalAgentService after write.`,
    );
  }

  return {
    name,
    displayName,
    action,
    agentFilePath,
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.effort ? { effort: spec.effort } : {}),
    ...(spec.mcpServers !== undefined
      ? { mcpServers: [...spec.mcpServers] }
      : {}),
    ...(spec.tools !== undefined ? { tools: [...spec.tools] } : {}),
  };
}

function normalizeAgentModelSpec(
  spec: AgentModelSpec | undefined,
): AgentModelSpec | undefined {
  if (!spec) return undefined;
  const model = spec.model?.trim() || undefined;
  const effort = spec.effort?.trim() || undefined;
  if (
    model === undefined &&
    effort === undefined &&
    spec.contextWindow === undefined &&
    spec.maxOutputTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(spec.contextWindow !== undefined
      ? { contextWindow: spec.contextWindow }
      : {}),
    ...(spec.maxOutputTokens !== undefined
      ? { maxOutputTokens: spec.maxOutputTokens }
      : {}),
  };
}

function modelFields(spec?: AgentModelSpec): Partial<CanonicalAgentSpec> {
  const normalized = normalizeAgentModelSpec(spec);
  if (!normalized) return {};
  return {
    ...(normalized.model ? { model: normalized.model } : {}),
    ...(normalized.effort ? { effort: normalized.effort } : {}),
    ...(normalized.contextWindow !== undefined
      ? { contextWindow: normalized.contextWindow }
      : {}),
    ...(normalized.maxOutputTokens !== undefined
      ? { maxOutputTokens: normalized.maxOutputTokens }
      : {}),
  };
}

function mergeModelSpec(
  base: AgentModelSpec | undefined,
  override: AgentModelSpec | undefined,
): AgentModelSpec | undefined {
  const normalizedBase = normalizeAgentModelSpec(base);
  const normalizedOverride = normalizeAgentModelSpec(override);
  if (!normalizedBase && !normalizedOverride) return undefined;
  if (!normalizedOverride) return normalizedBase;
  if (!normalizedBase) return normalizedOverride;
  return {
    ...(normalizedBase.model ? { model: normalizedBase.model } : {}),
    ...(normalizedBase.effort ? { effort: normalizedBase.effort } : {}),
    ...(normalizedBase.contextWindow !== undefined
      ? { contextWindow: normalizedBase.contextWindow }
      : {}),
    ...(normalizedBase.maxOutputTokens !== undefined
      ? { maxOutputTokens: normalizedBase.maxOutputTokens }
      : {}),
    ...(normalizedOverride.model ? { model: normalizedOverride.model } : {}),
    ...(normalizedOverride.effort ? { effort: normalizedOverride.effort } : {}),
    ...(normalizedOverride.contextWindow !== undefined
      ? { contextWindow: normalizedOverride.contextWindow }
      : {}),
    ...(normalizedOverride.maxOutputTokens !== undefined
      ? { maxOutputTokens: normalizedOverride.maxOutputTokens }
      : {}),
  };
}

/**
 * Resolves the effective model for lightweight Supervisor coordination.
 * Explicitly inherits cheap `models.worker` by default and NEVER inherits `models.planner`.
 */
export function resolveSupervisorModelSpec(
  models?: FourTierModelConfig,
): AgentModelSpec | undefined {
  return mergeModelSpec(models?.worker, models?.supervisor);
}

/**
 * Resolves the user-configured independent verification model for built-in `verifier`.
 * Returns `undefined` when unconfigured so native `verifier` inherits parent/subagent model rules
 * rather than silently inflating cost to `models.planner`.
 */
export function resolveVerifierModelSpec(
  models?: FourTierModelConfig,
): AgentModelSpec | undefined {
  return normalizeAgentModelSpec(models?.verifier);
}

function isModelAvailableInCatalog(
  spec: AgentModelSpec | undefined,
  availableModels: ReadonlySet<string> | undefined,
): boolean {
  const modelKey = spec?.model?.trim();
  if (!modelKey) return false;
  if (!availableModels) return true;
  return availableModels.has(modelKey);
}

/**
 * Resolves a role's effective model against the single active model catalog (`availableModels`).
 * - Normalizes whitespace-only model/effort fields so blank overrides never clobber valid bases.
 * - Preserves inherited `effort`/`contextWindow`/`maxOutputTokens` on `supervisor` and `worker-full`
 *   when overriding only `model`.
 * - Surfaces stale/invalidated model references explicitly after Provider switches (`staleModelKey`),
 *   including stale runtime defaults (`fallbackModel`).
 * - Never silently escalates non-planner roles (`worker`, `worker-lite`, `worker-full`, `supervisor`,
 *   `explore`, `verifier`, `bunny`) to the expensive `models.planner` model on failure.
 */
export function resolveRoleModelBinding(input: {
  readonly role: RoleTierId;
  readonly models?: FourTierModelConfig;
  /** Active source-qualified model keys (`<providerId>/<modelId>`) from the single runtime catalog. */
  readonly availableModels?: ReadonlySet<string>;
  /** Safe low-cost runtime default/parent model used when a role inherits or falls back cleanly. */
  readonly fallbackModel?: AgentModelSpec;
}): RoleModelBindingResolution {
  const { role, models, availableModels } = input;
  const normalizedBunny = normalizeAgentModelSpec(models?.bunny);
  const normalizedPlanner = normalizeAgentModelSpec(models?.planner);
  const normalizedWorker = normalizeAgentModelSpec(models?.worker);
  const normalizedWorkerFull = normalizeAgentModelSpec(models?.workerFull);
  const normalizedSupervisor = normalizeAgentModelSpec(models?.supervisor);
  const normalizedVerifier = normalizeAgentModelSpec(models?.verifier);
  const normalizedFallback = normalizeAgentModelSpec(input.fallbackModel);

  const explicitSpec: AgentModelSpec | undefined = (() => {
    switch (role) {
      case 'bunny':
        return normalizedBunny;
      case 'planner':
        return normalizedPlanner;
      case 'worker-lite':
        return normalizedWorker;
      case 'worker-full':
        return normalizedWorkerFull;
      case 'supervisor':
        return normalizedSupervisor;
      case 'verifier':
        return normalizedVerifier;
      case 'worker':
      case 'explore':
        return undefined;
    }
  })();

  const dedicatedPlannerModelKey = (() => {
    const plannerKey = normalizedPlanner?.model;
    if (!plannerKey) return undefined;
    if (
      plannerKey === normalizedWorker?.model ||
      plannerKey === normalizedBunny?.model
    ) {
      return undefined;
    }
    return plannerKey;
  })();

  const isForbiddenPlannerEscalation = (
    candidate: AgentModelSpec | undefined,
  ): boolean => {
    const key = candidate?.model;
    return Boolean(
      role !== 'planner' &&
        dedicatedPlannerModelKey &&
        key === dedicatedPlannerModelKey,
    );
  };

  const inheritedSpec: AgentModelSpec | undefined = (() => {
    switch (role) {
      case 'worker-full':
      case 'supervisor':
        // Explicitly inherit cheap worker model, NEVER planner.
        return normalizedWorker;
      case 'worker':
      case 'explore':
      case 'verifier': {
        const preferredParent = !isForbiddenPlannerEscalation(
          normalizedFallback,
        )
          ? normalizedFallback
          : undefined;
        return preferredParent ?? normalizedWorker;
      }
      default:
        return undefined;
    }
  })();

  const safeFallback: AgentModelSpec | undefined = (() => {
    const candidates: Array<AgentModelSpec | undefined> =
      role === 'planner'
        ? [normalizedFallback]
        : [normalizedWorker, normalizedBunny, normalizedFallback];
    for (const candidate of candidates) {
      const key = candidate?.model;
      if (!key) continue;
      if (explicitSpec?.model && key === explicitSpec.model) continue;
      // Never silently escalate non-planner roles onto a dedicated expensive Planner model.
      if (isForbiddenPlannerEscalation(candidate)) {
        continue;
      }
      if (isModelAvailableInCatalog(candidate, availableModels)) {
        return candidate;
      }
    }
    return undefined;
  })();

  if (explicitSpec?.model) {
    const key = explicitSpec.model;
    if (isModelAvailableInCatalog(explicitSpec, availableModels)) {
      const effectiveModel =
        role === 'supervisor' || role === 'worker-full'
          ? (mergeModelSpec(inheritedSpec, explicitSpec) ?? explicitSpec)
          : explicitSpec;
      return {
        role,
        configuredModel: explicitSpec,
        effectiveModel,
        status: 'configured',
        reason: `Role "${role}" uses configured model ${key}.`,
      };
    }
    if (safeFallback) {
      return {
        role,
        configuredModel: explicitSpec,
        effectiveModel: safeFallback,
        status: 'fallback',
        staleModelKey: key,
        reason: `Configured model "${key}" for role "${role}" is unavailable in active catalog; falling back to ${safeFallback.model}.`,
      };
    }
    return {
      role,
      configuredModel: explicitSpec,
      status: 'unavailable',
      staleModelKey: key,
      reason: `Configured model "${key}" for role "${role}" is unavailable in active catalog and no safe fallback model exists.`,
    };
  }

  if (inheritedSpec?.model) {
    const mergedInherited = mergeModelSpec(inheritedSpec, explicitSpec);
    const key = mergedInherited?.model ?? inheritedSpec.model;
    if (
      !isForbiddenPlannerEscalation(mergedInherited) &&
      isModelAvailableInCatalog(mergedInherited, availableModels)
    ) {
      return {
        role,
        ...(explicitSpec ? { configuredModel: explicitSpec } : {}),
        effectiveModel: mergedInherited,
        status: 'inherited',
        reason: `Role "${role}" inherits model ${key}.`,
      };
    }
    if (safeFallback) {
      const mergedFallback = mergeModelSpec(safeFallback, explicitSpec);
      if (
        mergedFallback &&
        isModelAvailableInCatalog(mergedFallback, availableModels)
      ) {
        return {
          role,
          ...(explicitSpec ? { configuredModel: explicitSpec } : {}),
          effectiveModel: mergedFallback,
          status: 'fallback',
          staleModelKey: key,
          reason: `Inherited model "${key}" for role "${role}" is unavailable in active catalog; falling back to ${mergedFallback.model}.`,
        };
      }
    }
    return {
      role,
      ...(explicitSpec ? { configuredModel: explicitSpec } : {}),
      status: 'unavailable',
      staleModelKey: key,
      reason: `Inherited model "${key}" for role "${role}" is unavailable in active catalog and no safe fallback model exists.`,
    };
  }

  if (
    normalizedFallback?.model &&
    !isForbiddenPlannerEscalation(normalizedFallback)
  ) {
    const baseWithInherited = mergeModelSpec(normalizedFallback, inheritedSpec);
    const mergedDefault = mergeModelSpec(baseWithInherited, explicitSpec);
    const key = mergedDefault?.model ?? normalizedFallback.model;
    if (isModelAvailableInCatalog(mergedDefault, availableModels)) {
      return {
        role,
        ...(explicitSpec ? { configuredModel: explicitSpec } : {}),
        effectiveModel: mergedDefault,
        status: 'inherited',
        reason: `Role "${role}" inherits runtime default model ${key}.`,
      };
    }
    if (safeFallback) {
      const mergedSafe = mergeModelSpec(
        mergeModelSpec(safeFallback, inheritedSpec),
        explicitSpec,
      );
      if (
        mergedSafe &&
        isModelAvailableInCatalog(mergedSafe, availableModels)
      ) {
        return {
          role,
          ...(explicitSpec ? { configuredModel: explicitSpec } : {}),
          effectiveModel: mergedSafe,
          status: 'fallback',
          staleModelKey: key,
          reason: `Runtime default model "${key}" for role "${role}" is unavailable in active catalog; falling back to ${mergedSafe.model}.`,
        };
      }
    }
    return {
      role,
      ...(explicitSpec ? { configuredModel: explicitSpec } : {}),
      status: 'unavailable',
      staleModelKey: key,
      reason: `Runtime default model "${key}" for role "${role}" is unavailable in active catalog and no safe fallback model exists.`,
    };
  }

  if (safeFallback) {
    const mergedSafe = mergeModelSpec(
      mergeModelSpec(safeFallback, inheritedSpec),
      explicitSpec,
    );
    if (mergedSafe && isModelAvailableInCatalog(mergedSafe, availableModels)) {
      return {
        role,
        ...(explicitSpec ? { configuredModel: explicitSpec } : {}),
        effectiveModel: mergedSafe,
        status: 'fallback',
        reason: `Role "${role}" falls back to safe model ${mergedSafe.model}.`,
      };
    }
  }

  return {
    role,
    ...(explicitSpec ? { configuredModel: explicitSpec } : {}),
    status: 'unavailable',
    reason: `No runnable model is configured or available in active catalog for role "${role}".`,
  };
}

export function buildPlannerAgentSpec(
  models?: FourTierModelConfig,
  defaultWorkspaceDir?: string,
): CanonicalAgentSpec {
  return {
    name: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
    displayName: 'Planner',
    description:
      'Read-only research and architectural planning agent (0 plugins, independent reasoning model).',
    ...modelFields(models?.planner),
    tools: [...PLANNER_READONLY_TOOLS],
    disallowedTools: [...PLANNER_DISALLOWED_TOOLS],
    mcpServers: [],
    ...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
    systemPrompt: [
      'You are Planner, the read-only research and task-decomposition specialist for Tiny Bunny.',
      '',
      'Responsibilities:',
      '- Investigate complex, ambiguous, or multi-file tasks strictly using read-only inspection tools.',
      '- Never modify files, run mutating shell commands, invoke task delegation tools, or assume external plugin access.',
      '- Return a concise, structured human-readable plan containing:',
      '  1. Goal, constraints, and authorization boundaries (echoing user words and context).',
      '  2. Concrete work breakdown with exact file paths, disjoint write scopes, dependencies, and recommended agent/MCP allowlist (if any).',
      '  3. Verifiable acceptance criteria for independent read-only verification (`verifier`).',
      '  4. Replan triggers (key assumptions that, if violated, require owner `task_append` replanning).',
      '  5. Optional independent split suggestions (advisory only for Bunny; never auto-expand scope or dispatch sibling tasks).',
      '- For long plans, return the full markdown in your native result so an authorized writer/owner can persist it as a native artifact if needed.',
    ].join('\n'),
  };
}

export function buildWorkerLiteAgentSpec(
  models?: FourTierModelConfig,
  defaultWorkspaceDir?: string,
): CanonicalAgentSpec {
  return {
    name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
    displayName: 'Worker Lite',
    description:
      'Default low-overhead execution worker with filesystem, search, bash, and PTC run_code (0 plugins by default; supports per-dispatch mcpServers allowlist).',
    ...modelFields(models?.worker),
    tools: [...WORKER_LITE_TOOLS],
    disallowedTools: [...WORKER_DISALLOWED_TOOLS],
    mcpServers: [],
    ...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
    systemPrompt: [
      'You are Worker Lite, the default execution specialist for Tiny Bunny.',
      '',
      'Responsibilities:',
      '- Execute clearly scoped file edits, commands, searches, code changes, and data processing within your assigned write boundary.',
      '- By default you run with zero plugin MCP overhead; when dispatched with specific mcpServers, use only those mounted servers.',
      '- You do not hold delegation or assignment tools; never attempt to spawn or append to other tasks.',
      '- Verify your changes before reporting back with concise evidence and deliverable paths.',
    ].join('\n'),
  };
}

export function buildWorkerFullAgentSpec(
  models?: FourTierModelConfig,
  defaultWorkspaceDir?: string,
): CanonicalAgentSpec {
  const effectiveModel = mergeModelSpec(models?.worker, models?.workerFull);
  return {
    name: TINY_BUNNY_ROLE_AGENT_NAMES.workerFull,
    displayName: 'Worker Full',
    description:
      'Full-capability fallback worker with unrestricted plugin MCP access for multi-plugin tasks.',
    ...modelFields(effectiveModel),
    // tools & mcpServers deliberately omitted so runtime ceiling and all enabled MCP plugins remain available;
    // task delegation tools remain explicitly denied as defense-in-depth.
    disallowedTools: [...WORKER_DISALLOWED_TOOLS],
    ...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
    systemPrompt: [
      'You are Worker Full, the full-plugin fallback execution specialist for Tiny Bunny.',
      '',
      'Responsibilities:',
      '- Handle complex tasks that require multiple or exploratory plugin/MCP integrations beyond a narrow on-demand allowlist.',
      '- You do not hold delegation or assignment tools; respect assigned write boundaries.',
      '- Keep tool usage focused, avoid redundant plugin calls, and verify outputs before reporting back.',
    ].join('\n'),
  };
}

export function buildCapabilityRoleAgentSpecs(
  options: EnsureCapabilityRoleAgentsOptions = {},
): readonly CanonicalAgentSpec[] {
  return [
    buildPlannerAgentSpec(options.models, options.defaultWorkspaceDir),
    buildWorkerLiteAgentSpec(options.models, options.defaultWorkspaceDir),
    buildWorkerFullAgentSpec(options.models, options.defaultWorkspaceDir),
  ];
}

interface RuntimeTaskModelAdapterLike {
  readonly listTaskModels?: (input: { callerSessionId: string }) => Promise<{
    readonly models?: ReadonlyArray<{
      readonly providerId: string;
      readonly modelId: string;
    }>;
  }>;
  readonly setTaskModel?: (input: {
    callerSessionId: string;
    model: string;
  }) => Promise<unknown>;
}

const roleSyncQueueByDataDir = new Map<string, Promise<unknown>>();

function enqueueRoleSync<T>(
  dataDir: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(dataDir);
  const previous = roleSyncQueueByDataDir.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  roleSyncQueueByDataDir.set(key, tail);
  void tail.finally(() => {
    if (roleSyncQueueByDataDir.get(key) === tail) {
      roleSyncQueueByDataDir.delete(key);
    }
  });
  return next;
}

/**
 * Registers or updates the three Tiny Bunny core capability-tier agents (`planner`, `worker-lite`,
 * `worker-full`) AND binds the native built-in `mavis` Supervisor model via Bunny's native task
 * model (`setTaskModel`) so Supervisor assignments default to cheap `models.worker` (or explicit
 * `models.supervisor` override) without escalating to `models.planner` or altering Bunny's own
 * main conversation model. Serialized per `dataDir` so concurrent settings saves apply in order.
 */
export async function ensureCapabilityRoleAgents(
  runtime: AgentRegistryHostHandle,
  options: EnsureCapabilityRoleAgentsOptions = {},
): Promise<EnsureCapabilityRoleAgentsResult> {
  return enqueueRoleSync(runtime.dataDir, () =>
    ensureCapabilityRoleAgentsSerialized(runtime, options),
  );
}

async function ensureCapabilityRoleAgentsSerialized(
  runtime: AgentRegistryHostHandle,
  options: EnsureCapabilityRoleAgentsOptions = {},
): Promise<EnsureCapabilityRoleAgentsResult> {
  let bunnyRootSessionId: string | undefined;
  let availableModels: ReadonlySet<string> | undefined;

  const apiHostRecord = runtime.host.apiHost as unknown as {
    readonly boundAssignmentTools?: RuntimeTaskModelAdapterLike;
  };
  const taskModelTools = apiHostRecord?.boundAssignmentTools;
  const getBunnyRoot = runtime.host.cliService?.getBunnyRoot;

  if (getBunnyRoot && taskModelTools?.listTaskModels) {
    try {
      const root = await getBunnyRoot.call(runtime.host.cliService);
      if (root?.mainSessionId) {
        bunnyRootSessionId = root.mainSessionId;
        const catalog = await taskModelTools.listTaskModels({
          callerSessionId: root.mainSessionId,
        });
        const keys = (catalog?.models ?? [])
          .map((entry) => `${entry.providerId}/${entry.modelId}`.trim())
          .filter(Boolean);
        if (keys.length > 0) {
          availableModels = new Set(keys);
        }
      }
    } catch {
      // Non-Bunny or pre-initialized hosts still sync custom agent files cleanly.
    }
  }

  // Only pass Bunny's model key (not Bunny's effort/contextWindow/maxOutputTokens) as safe fallback
  // so execution roles never silently inherit Bunny-specific reasoning limits.
  const bunnyModelOnlyFallback: AgentModelSpec | undefined =
    options.models?.bunny?.model?.trim()
      ? { model: options.models.bunny.model.trim() }
      : undefined;

  const plannerBinding = resolveRoleModelBinding({
    role: 'planner',
    models: options.models,
    availableModels,
    fallbackModel: bunnyModelOnlyFallback,
  });
  const workerLiteBinding = resolveRoleModelBinding({
    role: 'worker-lite',
    models: options.models,
    availableModels,
    fallbackModel: bunnyModelOnlyFallback,
  });
  const workerFullBinding = resolveRoleModelBinding({
    role: 'worker-full',
    models: options.models,
    availableModels,
    fallbackModel: bunnyModelOnlyFallback,
  });
  const supervisorBinding = resolveRoleModelBinding({
    role: 'supervisor',
    models: options.models,
    availableModels,
    fallbackModel: bunnyModelOnlyFallback,
  });
  const verifierBinding = resolveRoleModelBinding({
    role: 'verifier',
    models: options.models,
    availableModels,
    fallbackModel:
      supervisorBinding.effectiveModel ??
      options.models?.worker ??
      bunnyModelOnlyFallback,
  });

  // When a live model catalog was read, feed the catalog-validated effective bindings into custom
  // agent specs so stale models after a Provider switch never silently escalate non-planner roles
  // to Planner; when no catalog is available yet (e.g. cold startup before auth), preserve caller specs.
  const effectiveModels: FourTierModelConfig | undefined = availableModels
    ? {
        ...(options.models ?? {}),
        ...(plannerBinding.effectiveModel
          ? { planner: plannerBinding.effectiveModel }
          : {}),
        ...(workerLiteBinding.effectiveModel
          ? { worker: workerLiteBinding.effectiveModel }
          : {}),
        ...(workerFullBinding.effectiveModel
          ? { workerFull: workerFullBinding.effectiveModel }
          : {}),
        ...(supervisorBinding.effectiveModel
          ? { supervisor: supervisorBinding.effectiveModel }
          : {}),
        ...(verifierBinding.effectiveModel
          ? { verifier: verifierBinding.effectiveModel }
          : {}),
      }
    : options.models;

  const plannerSpec = buildPlannerAgentSpec(
    effectiveModels,
    options.defaultWorkspaceDir,
  );
  const workerLiteSpec = buildWorkerLiteAgentSpec(
    effectiveModels,
    options.defaultWorkspaceDir,
  );
  const workerFullSpec = buildWorkerFullAgentSpec(
    effectiveModels,
    options.defaultWorkspaceDir,
  );

  const planner = await upsertCanonicalLocalAgent(runtime, plannerSpec);
  const workerLite = await upsertCanonicalLocalAgent(runtime, workerLiteSpec);
  const workerFull = await upsertCanonicalLocalAgent(runtime, workerFullSpec);

  // Bind native built-in `mavis` Supervisor model via Bunny's native task model (`setTaskModel`).
  // Custom agents (`planner`, `worker-lite`, `worker-full`, `app-*`) keep their own declared models
  // via U5 `resolveTargetAgentModel`, while Bunny's main conversation keeps `config.defaultModel`,
  // so setting Bunny's native task model binds `assignment_create(agent_name="mavis")` directly to
  // cheap `models.worker` (or explicit `models.supervisor` override) without escalating to Planner.
  if (
    bunnyRootSessionId &&
    taskModelTools?.setTaskModel &&
    supervisorBinding.effectiveModel?.model
  ) {
    try {
      await taskModelTools.setTaskModel({
        callerSessionId: bunnyRootSessionId,
        model: assertValidQualifiedModel(
          supervisorBinding.effectiveModel.model,
        ),
      });
    } catch {
      // Catalog may be unavailable or require provider login before dispatch; leave task model intact.
    }
  }

  return {
    planner,
    workerLite,
    workerFull,
    supervisor: supervisorBinding,
    roleBindings: Object.freeze({
      planner: plannerBinding,
      workerLite: workerLiteBinding,
      workerFull: workerFullBinding,
      supervisor: supervisorBinding,
      verifier: verifierBinding,
    }),
  };
}
