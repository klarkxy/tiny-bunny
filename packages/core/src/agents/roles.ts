import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { CreatedLocalRuntimeHost } from '@mavis/local-runtime-v2/process-local';

export const TINY_BUNNY_ROLE_AGENT_NAMES = {
  planner: 'planner',
  workerLite: 'worker-lite',
  workerFull: 'worker-full',
} as const;

export type TinyBunnyRoleAgentName =
  (typeof TINY_BUNNY_ROLE_AGENT_NAMES)[keyof typeof TINY_BUNNY_ROLE_AGENT_NAMES];

export const TINY_BUNNY_SWARM_AGENT_NAMES = {
  coordinator: 'swarm-coordinator',
  worker: 'swarm-worker',
  readonly: 'swarm-readonly',
} as const;

export type TinyBunnySwarmAgentName =
  (typeof TINY_BUNNY_SWARM_AGENT_NAMES)[keyof typeof TINY_BUNNY_SWARM_AGENT_NAMES];

/**
 * Upstream v2 frozen snapshot marker meaning "explicitly 0 MCP servers"
 * (`mcpServers: []` in agent.md freezes as `[":none"]`; omitted freezes as `[]` = unrestricted).
 */
export const FROZEN_MCP_SERVERS_NONE = ':none';

/** Strict read-only toolset for Planner: research and plan only, never mutate files or run shell. */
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

/** Host-contributed Swarm control & shared board tools (U7). */
export const SWARM_HOST_TOOLS: readonly string[] = Object.freeze(['swarm', 'board']);

/** Toolset for Swarm Coordinator: worker-lite direct inspection/verification tools + swarm/board control. */
export const SWARM_COORDINATOR_TOOLS: readonly string[] = Object.freeze([
  ...WORKER_LITE_TOOLS,
  ...SWARM_HOST_TOOLS,
]);

/** Toolset for Swarm Worker: worker-lite execution tools + swarm/board collaboration tools. */
export const SWARM_WORKER_TOOLS: readonly string[] = Object.freeze([
  ...WORKER_LITE_TOOLS,
  ...SWARM_HOST_TOOLS,
]);

/** Toolset for Swarm Read-only Specialist: strict read-only tools + swarm/board collaboration tools. */
export const SWARM_READONLY_TOOLS: readonly string[] = Object.freeze([
  ...PLANNER_READONLY_TOOLS,
  ...SWARM_HOST_TOOLS,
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
 * Four-tier model configuration aligned with Tiny Bunny SSOT section 2.2:
 * 1. Bunny (coordinator main model)
 * 2. Planner (independent strong reasoning model, read-only, 0 plugins)
 * 3. Worker (`worker-lite` default execution model; `worker-full` inherits unless overridden)
 * 4. MiniApp Detail Agents (`app-<pluginId>`, inherit Worker model by default, per-app overrideable)
 */
export interface FourTierModelConfig {
  readonly bunny?: AgentModelSpec;
  readonly planner?: AgentModelSpec;
  readonly worker?: AgentModelSpec;
  readonly workerFull?: AgentModelSpec;
  readonly appDetailOverrides?: Readonly<Record<string, AgentModelSpec>>;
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
}

export interface EnsureSwarmRoleAgentsResult {
  readonly coordinator: SyncedAgentRecord;
  readonly worker: SyncedAgentRecord;
  readonly readonly: SyncedAgentRecord;
}

/** Minimal runtime handle required by Tiny Bunny agent registries (avoids circular imports). */
export interface AgentRegistryHostHandle {
  readonly dataDir: string;
  readonly host: CreatedLocalRuntimeHost;
}

export function assertValidCustomAgentName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed !== name) {
    throw new Error(`Invalid custom agent name: "${name}" (cannot be empty or padded).`);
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
    throw new Error(`Invalid custom agent name: "${name}" is a Windows reserved device name.`);
  }
  if (RESERVED_BUILTIN_AGENT_NAMES.has(trimmed)) {
    throw new Error(`Invalid custom agent name: "${name}" conflicts with a reserved builtin agent.`);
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
      throw new Error(`Invalid ${fieldName} entry: expected a non-empty string.`);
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

function appendYamlStringList(lines: string[], key: string, values: readonly string[]): void {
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
export function serializeCanonicalAgentMarkdown(spec: CanonicalAgentSpec): string {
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
    appendYamlStringList(lines, 'tools', normalizeUniqueStringList(spec.tools, 'tools'));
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
    appendYamlStringList(lines, 'skills', normalizeUniqueStringList(spec.skills, 'skills'));
  }

  const xMavisLines: string[] = [];
  if (displayName) {
    xMavisLines.push(`  displayName: ${yamlScalar(displayName)}`);
  }
  if (spec.contextWindow !== undefined) {
    if (!Number.isSafeInteger(spec.contextWindow) || spec.contextWindow <= 0) {
      throw new Error(`Agent "${name}" contextWindow must be a positive safe integer.`);
    }
    xMavisLines.push(`  contextWindow: ${spec.contextWindow}`);
  }
  if (spec.maxOutputTokens !== undefined) {
    if (!Number.isSafeInteger(spec.maxOutputTokens) || spec.maxOutputTokens <= 0) {
      throw new Error(`Agent "${name}" maxOutputTokens must be a positive safe integer.`);
    }
    xMavisLines.push(`  maxOutputTokens: ${spec.maxOutputTokens}`);
  }
  if (spec.defaultWorkspaceDir !== undefined && spec.defaultWorkspaceDir.trim() !== '') {
    xMavisLines.push(`  defaultWorkspaceDir: ${yamlScalar(spec.defaultWorkspaceDir.trim())}`);
  }
  if (xMavisLines.length > 0) {
    lines.push('x-mavis:');
    lines.push(...xMavisLines);
  }

  lines.push('---');
  const body = spec.systemPrompt.trim();
  return body.length > 0 ? `${lines.join('\n')}\n\n${body}\n` : `${lines.join('\n')}\n`;
}

function writeFileAtomically(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.agent-md-tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
  try {
    writeFileSync(tempPath, content, 'utf8');
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      if (existsSync(tempPath)) rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup failure; rethrow original write error.
    }
    throw error;
  }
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
  const serialized = serializeCanonicalAgentMarkdown({ ...spec, name, displayName });
  const agentFilePath = path.join(runtime.dataDir, 'agents', name, 'agent.md');

  const existed = existsSync(agentFilePath);
  const currentContent = existed ? readFileSync(agentFilePath, 'utf8') : undefined;

  let action: AgentSyncAction;
  if (!existed) {
    writeFileAtomically(agentFilePath, serialized);
    action = 'created';
  } else if (currentContent !== serialized) {
    writeFileAtomically(agentFilePath, serialized);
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
    ...(spec.mcpServers !== undefined ? { mcpServers: [...spec.mcpServers] } : {}),
    ...(spec.tools !== undefined ? { tools: [...spec.tools] } : {}),
  };
}

function modelFields(spec?: AgentModelSpec): Partial<CanonicalAgentSpec> {
  if (!spec) return {};
  return {
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.effort ? { effort: spec.effort } : {}),
    ...(spec.contextWindow !== undefined ? { contextWindow: spec.contextWindow } : {}),
    ...(spec.maxOutputTokens !== undefined ? { maxOutputTokens: spec.maxOutputTokens } : {}),
  };
}

function mergeModelSpec(
  base: AgentModelSpec | undefined,
  override: AgentModelSpec | undefined,
): AgentModelSpec | undefined {
  if (!base && !override) return undefined;
  if (!override) return base;
  if (!base) return override;
  return {
    ...(base.model ? { model: base.model } : {}),
    ...(base.effort ? { effort: base.effort } : {}),
    ...(base.contextWindow !== undefined ? { contextWindow: base.contextWindow } : {}),
    ...(base.maxOutputTokens !== undefined ? { maxOutputTokens: base.maxOutputTokens } : {}),
    ...(override.model ? { model: override.model } : {}),
    ...(override.effort ? { effort: override.effort } : {}),
    ...(override.contextWindow !== undefined ? { contextWindow: override.contextWindow } : {}),
    ...(override.maxOutputTokens !== undefined
      ? { maxOutputTokens: override.maxOutputTokens }
      : {}),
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
      '- Never modify files, run mutating shell commands, or assume external plugin access.',
      '- Return a concise, concrete execution plan with exact file paths, risks, recommended worker agent(s), required MCP server names (if any), and verifiable acceptance criteria.',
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
    mcpServers: [],
    ...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
    systemPrompt: [
      'You are Worker Lite, the default execution specialist for Tiny Bunny.',
      '',
      'Responsibilities:',
      '- Execute clearly scoped file edits, commands, searches, code changes, and data processing.',
      '- By default you run with zero plugin MCP overhead; when dispatched with specific mcpServers, use only those mounted servers.',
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
    // tools & mcpServers deliberately omitted so runtime ceiling and all enabled MCP plugins remain available.
    ...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
    systemPrompt: [
      'You are Worker Full, the full-plugin fallback execution specialist for Tiny Bunny.',
      '',
      'Responsibilities:',
      '- Handle complex tasks that require multiple or exploratory plugin/MCP integrations beyond a narrow on-demand allowlist.',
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

export function buildSwarmCoordinatorAgentSpec(
  models?: FourTierModelConfig,
  defaultWorkspaceDir?: string,
): CanonicalAgentSpec {
  const coordinatorModel = mergeModelSpec(models?.bunny, models?.planner);
  return {
    name: TINY_BUNNY_SWARM_AGENT_NAMES.coordinator,
    displayName: 'Swarm Coordinator',
    description:
      'Coordinates a multi-agent Swarm over the shared board with dynamic member spawning, verification, and synthesis.',
    ...modelFields(coordinatorModel),
    tools: [...SWARM_COORDINATOR_TOOLS],
    mcpServers: [],
    ...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
    systemPrompt: [
      'You are the Swarm Coordinator for Tiny Bunny.',
      '',
      'How the Swarm works:',
      '- You orchestrate a lean team of specialists collaborating on a shared message board using the `swarm` and `board` tools.',
      '- Spawn workers only when work genuinely benefits from parallel or specialized ownership: `swarm(action="add", name, brief, role="worker"|"readonly", workspace="inherit"|"share", fork?, model?, tasks?, n?)`.',
      '- Give each editing worker clear non-overlapping file ownership, or use `workspace="share"` (Git worktree) when multiple writers edit overlapping areas in a Git repo.',
      '- Every brief must state exact ownership, what not to touch, and what done looks like.',
      '- Communicate with `@mentions` via `board(action="post", mentions=["<name>"], text="...")`; read updates via `board(action="read", after=<seq>)`.',
      '- Use `@all` sparingly for swarm-wide rules or decisions only. Avoid empty acknowledgements.',
      '- You may inspect files or run verification commands directly when needed, or spawn a `readonly` verifier.',
      '- Never call legacy Bunny coordinator tools (`send_to_user`, `assignment_*`, `bunny_task_space_*`).',
      '- When the goal is verified complete, call `swarm(action="finish", summary="...", deliverables=[...])` with concrete evidence and deliverable paths.',
    ].join('\n'),
  };
}

export function buildSwarmWorkerAgentSpec(
  models?: FourTierModelConfig,
  defaultWorkspaceDir?: string,
): CanonicalAgentSpec {
  return {
    name: TINY_BUNNY_SWARM_AGENT_NAMES.worker,
    displayName: 'Swarm Worker',
    description:
      'Execution specialist inside a Tiny Bunny Swarm with filesystem, bash, PTC, and swarm/board collaboration tools.',
    ...modelFields(models?.worker),
    tools: [...SWARM_WORKER_TOOLS],
    mcpServers: [],
    ...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
    systemPrompt: [
      'You are a Swarm Worker collaborating with teammates on the Tiny Bunny shared board.',
      '',
      'Rules:',
      '- Follow your brief strictly: stay within your assigned files/workspace and verify your changes before reporting.',
      '- Use `board(action="read", after=<seq>)` to catch up on context and `board(action="post", mentions=["<peer>"], text="...")` to report concrete results or ask targeted questions.',
      '- Start your final completion post with `[done]` after the @mention (e.g. "@coordinator [done] <concise result + verification>").',
      '- Never post empty greetings or acknowledgements ("hello", "ready", "acknowledged"). Keep posts crisp.',
      '- You may spawn helpers via `swarm(action="add", ...)` for independent sub-pieces, and manage only helpers you spawned (`stop` / `kill` / `model`). Integrate and verify helper outputs before reporting back.',
      '- Only Coordinator or User may broadcast `@all`; address only the peer(s) who need to act next.',
    ].join('\n'),
  };
}

export function buildSwarmReadonlyAgentSpec(
  models?: FourTierModelConfig,
  defaultWorkspaceDir?: string,
): CanonicalAgentSpec {
  const readonlyModel = mergeModelSpec(models?.worker, models?.planner);
  return {
    name: TINY_BUNNY_SWARM_AGENT_NAMES.readonly,
    displayName: 'Swarm Readonly',
    description:
      'Read-only investigator, reviewer, or verifier inside a Tiny Bunny Swarm (0 write/bash mutation tools).',
    ...modelFields(readonlyModel),
    tools: [...SWARM_READONLY_TOOLS],
    disallowedTools: [...PLANNER_DISALLOWED_TOOLS],
    mcpServers: [],
    ...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
    systemPrompt: [
      'You are a read-only Swarm specialist (investigator / reviewer / verifier) for Tiny Bunny.',
      '',
      'Rules:',
      '- Inspect code, docs, and workspace facts strictly using read-only tools. Never attempt to edit files or run mutating commands.',
      '- Report crisp, evidence-backed findings with exact file paths and line references via `board(action="post", mentions=["<requester>"], text="[done] ...")`.',
      '- Do not post empty greetings or acknowledgements. Address only the teammate who needs to act next.',
    ].join('\n'),
  };
}

export function buildSwarmRoleAgentSpecs(
  options: EnsureCapabilityRoleAgentsOptions = {},
): readonly CanonicalAgentSpec[] {
  return [
    buildSwarmCoordinatorAgentSpec(options.models, options.defaultWorkspaceDir),
    buildSwarmWorkerAgentSpec(options.models, options.defaultWorkspaceDir),
    buildSwarmReadonlyAgentSpec(options.models, options.defaultWorkspaceDir),
  ];
}

/**
 * Registers or updates the three Tiny Bunny core capability-tier agents:
 * `planner`, `worker-lite`, and `worker-full`.
 */
export async function ensureCapabilityRoleAgents(
  runtime: AgentRegistryHostHandle,
  options: EnsureCapabilityRoleAgentsOptions = {},
): Promise<EnsureCapabilityRoleAgentsResult> {
  const plannerSpec = buildPlannerAgentSpec(options.models, options.defaultWorkspaceDir);
  const workerLiteSpec = buildWorkerLiteAgentSpec(options.models, options.defaultWorkspaceDir);
  const workerFullSpec = buildWorkerFullAgentSpec(options.models, options.defaultWorkspaceDir);

  const planner = await upsertCanonicalLocalAgent(runtime, plannerSpec);
  const workerLite = await upsertCanonicalLocalAgent(runtime, workerLiteSpec);
  const workerFull = await upsertCanonicalLocalAgent(runtime, workerFullSpec);

  return { planner, workerLite, workerFull };
}

/**
 * Registers or updates the three Tiny Bunny Swarm role templates:
 * `swarm-coordinator`, `swarm-worker`, and `swarm-readonly`.
 */
export async function ensureSwarmRoleAgents(
  runtime: AgentRegistryHostHandle,
  options: EnsureCapabilityRoleAgentsOptions = {},
): Promise<EnsureSwarmRoleAgentsResult> {
  const coordinator = await upsertCanonicalLocalAgent(
    runtime,
    buildSwarmCoordinatorAgentSpec(options.models, options.defaultWorkspaceDir),
  );
  const worker = await upsertCanonicalLocalAgent(
    runtime,
    buildSwarmWorkerAgentSpec(options.models, options.defaultWorkspaceDir),
  );
  const readonly = await upsertCanonicalLocalAgent(
    runtime,
    buildSwarmReadonlyAgentSpec(options.models, options.defaultWorkspaceDir),
  );
  return { coordinator, worker, readonly };
}
