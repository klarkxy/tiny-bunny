import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import type { CreateLocalRuntimeHostOptions } from '@mavis/local-runtime-v2/process-local';

import { writeTextAtomic } from '../fs/atomic-write.js';
import { normalizeAppDetailAgentName } from './app-detail.js';
import {
  type AgentModelSpec,
  assertValidQualifiedModel,
  NATIVE_BUILTIN_ROLE_NAMES,
  type NativeBuiltinRoleName,
  normalizeUniqueStringList,
  TINY_BUNNY_ROLE_AGENT_NAMES,
  type TinyBunnyRoleAgentName,
} from './roles.js';

export const CAPABILITY_CATALOG_BLOCK_START =
  '<!-- tiny-bunny:capability-catalog:start -->';
export const CAPABILITY_CATALOG_BLOCK_END =
  '<!-- tiny-bunny:capability-catalog:end -->';

export interface CapabilityCatalogPluginEntry {
  /** Plugin / MiniApp / MCP logical ID. */
  readonly id: string;
  /** Optional display title. */
  readonly name?: string;
  /** Concise one-sentence summary of what this plugin/MCP does. */
  readonly summary: string;
  /** Exact MCP server name(s) to pass into `assignment_create(..., mcpServers=[...])`. Defaults to `[id]`. */
  readonly mcpServers?: readonly string[];
  /** Entry category for routing hints. */
  readonly kind?: 'miniapp' | 'mcp' | 'plugin';
  /** Optional custom detail agent name override (defaults to `app-<id>` when `kind === 'miniapp'`). */
  readonly detailAgentName?: string;
}

export interface RenderCapabilityCatalogOptions {
  /** Maximum characters kept for each plugin's one-sentence summary (default: 140). */
  readonly maxSummaryChars?: number;
  /** Default task agent name advertised in routing rules (default: `worker-lite`). */
  readonly defaultTaskAgent?: string;
  /** Parameter name for on-demand MCP allowlist in `assignment_create` (default: `mcpServers`). */
  readonly mcpServersParamName?: string;
  /** Optional compact `## Available Worker Profiles & Dynamic Routing` Markdown summary rendered by WorkerProfileRegistry. */
  readonly workerProfilesSummary?: string;
}

export interface DynamicDispatchRequest {
  /** True for complex, ambiguous, cross-file, or architectural tasks that should plan first. */
  readonly complex?: boolean;
  /** True when the user or Space already provided a concrete plan (skips Planner invocation). */
  readonly hasExistingPlan?: boolean;
  /** True when continuing routine rework on an existing implementation (skips Planner invocation). */
  readonly isRoutineRework?: boolean;
  /** True when the goal needs multi-worker parallel execution + independent verification under one Supervisor Assignment. */
  readonly multiWorker?: boolean;
  /** True when this dispatch is strictly read-only independent verification of an existing deliverable. */
  readonly verifyOnly?: boolean;
  /** True when the user is working directly inside a specific MiniApp detail workspace. */
  readonly miniAppPluginId?: string;
  /** Specific plugin IDs or MCP server names required for this single task. */
  readonly requiredPlugins?: readonly string[];
  /** True only when the task needs broad/exploratory multi-plugin access. */
  readonly requireAllPlugins?: boolean;
}

export interface DynamicDispatchPlan {
  readonly agent: TinyBunnyRoleAgentName | NativeBuiltinRoleName | string;
  /**
   * - `undefined`: inherit the target agent's own `mcpServers` config
   * - `[]`: explicitly pin to 0 plugins (`[":none"]` frozen)
   * - `["srvA", ...]`: per-dispatch on-demand MCP allowlist
   */
  readonly mcpServers?: readonly string[];
  readonly reason: string;
}

export interface PlannerHandoffBrief {
  /** Verbatim user request / intent. */
  readonly userWords: string;
  /** Concrete task objective. */
  readonly goal: string;
  /** Explicit authorized workspace directories, tools, or action boundaries. */
  readonly authorization: string;
  /** Constraints and out-of-scope rules. */
  readonly constraints?: readonly string[];
  /** Optional project / Space context summary (`context.md` brief, repo structure, known facts). */
  readonly projectContext?: string;
  /** Optional prior plan summary when replanning after assumption change or fresh reopen. */
  readonly priorPlanSummary?: string;
  /** Optional path to an existing plan artifact when replanning. */
  readonly priorPlanPath?: string;
  /** Required explanation when replanning: which assumption changed and why. */
  readonly replanReason?: string;
  /** Optional target artifact path for an authorized writer/owner to persist a long plan (read-only Planner returns markdown only). */
  readonly planArtifactPath?: string;
}

export interface SupervisorCollaborationBrief {
  /** Verbatim user request / intent. */
  readonly userWords: string;
  /** Concrete top-level objective owned by this single Supervisor Assignment. */
  readonly goal: string;
  /** Verifiable completion criteria before reporting back to Bunny. */
  readonly doneWhen: readonly string[];
  /** Explicit authorized workspace/folder/action scope. */
  readonly authorization: string;
  /** Optional constraints and out-of-scope rules. */
  readonly constraints?: readonly string[];
  /** Optional project / Space context summary. */
  readonly projectContext?: string;
  /** Optional existing concrete plan text (when present, Supervisor executes directly without invoking Planner). */
  readonly existingPlan?: string;
  /** Optional path to an existing plan file artifact. */
  readonly planArtifactPath?: string;
  /** Optional explicit user-selected verification model/effort passed to `task(agent_name="verifier", model, effort)`. */
  readonly verifierModel?: Pick<AgentModelSpec, 'model' | 'effort'>;
}

const MAX_CATALOG_NAME_CHARS = 80;
const MAX_CATALOG_ID_CHARS = 64;

function stripHtmlCommentDelimiters(raw: string): string {
  let current = raw;
  let prev = '';
  while (current !== prev) {
    prev = current;
    current = current.replace(/<!--|-->/gu, ' ');
  }
  return current;
}

/**
 * Strips HTML comment delimiters (`<!--` / `-->`), backticks, Markdown formatting controls,
 * and control characters so untrusted plugin metadata cannot break catalog framing or inject
 * prompt/Markdown structures.
 */
function replaceControlCharsWithSpace(input: string): string {
  let result = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    result += code <= 0x1f || code === 0x7f ? ' ' : input[i];
  }
  return result;
}

function sanitizeCatalogInlineText(
  raw: string,
  maxChars: number,
  fallback: string,
): string {
  const cleaned = replaceControlCharsWithSpace(stripHtmlCommentDelimiters(raw))
    .replace(/[`*_~[\]#>|\\]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Renders the compact one-sentence-per-plugin capability catalog and Bunny dispatch routing rules.
 * Designed to keep Bunny's main prompt lean while making on-demand `mcpServers` selection explicit.
 */
export function renderCapabilityCatalog(
  entries: readonly CapabilityCatalogPluginEntry[],
  options: RenderCapabilityCatalogOptions = {},
): string {
  const maxSummaryChars = options.maxSummaryChars ?? 140;
  const defaultTaskAgent =
    options.defaultTaskAgent?.trim() || TINY_BUNNY_ROLE_AGENT_NAMES.workerLite;
  const mcpParam = options.mcpServersParamName?.trim() || 'mcpServers';

  const lines: string[] = [
    '# Tiny Bunny Capability Tiers & On-Demand Plugin Routing',
    '',
    'Scope: This routing policy applies to the Bunny coordinator. Execution agents (planner / worker-lite / worker-full / mavis / app-*) follow their own role instructions.',
    '',
    '## Agent Tier Selection',
    `- Simple, clear execution (file edits, scripts, commands, self-contained tasks): dispatch directly to \`${defaultTaskAgent}\` (0 plugins by default; lowest token cost; never wake \`${TINY_BUNNY_ROLE_AGENT_NAMES.planner}\`).`,
    `- Complex, ambiguous, or multi-file work needing design/research first (and no user plan exists yet): dispatch to \`${TINY_BUNNY_ROLE_AGENT_NAMES.planner}\` (read-only, 0 plugins, dedicated reasoning model) to produce a concrete plan, then execute via \`${defaultTaskAgent}\`.`,
    `- Multi-worker complex collaboration needing parallel execution + independent verification: dispatch ONE native built-in \`${NATIVE_BUILTIN_ROLE_NAMES.supervisor}\` Assignment (\`assignment_create(agent_name="${NATIVE_BUILTIN_ROLE_NAMES.supervisor}", ...)\`). On upstream 83d6ef8, built-in \`${NATIVE_BUILTIN_ROLE_NAMES.supervisor}\` is the authoritative non-coordinator agent with native \`task\`/\`task_append\`/\`task_query\`/\`task_output\`/\`task_stop\` while holding zero \`assignment_*\` tools; custom agents (\`${defaultTaskAgent}\`, \`${TINY_BUNNY_ROLE_AGENT_NAMES.workerFull}\`, \`${TINY_BUNNY_ROLE_AGENT_NAMES.planner}\`) do not expose \`task\`/\`task_append\`.`,
    `- Inside \`${NATIVE_BUILTIN_ROLE_NAMES.supervisor}\`, reuse native built-in \`${NATIVE_BUILTIN_ROLE_NAMES.explore}\` (read-only mapping), \`${NATIVE_BUILTIN_ROLE_NAMES.worker}\` or \`${defaultTaskAgent}\` (disjoint write-scoped execution), custom \`${TINY_BUNNY_ROLE_AGENT_NAMES.planner}\` (read-only planning on reasoning model), and built-in \`${NATIVE_BUILTIN_ROLE_NAMES.verifier}\` (read-only independent verification; never edits project files; supports explicit \`model\`/\`effort\`).`,
    `- Tasks requiring specific plugin/MCP tools: dispatch \`assignment_create(agent_name="${defaultTaskAgent}", ${mcpParam}=["<server>"])\` with ONLY the exact MCP server name(s) listed below.`,
    `- Broad/exploratory multi-plugin tasks where exact servers cannot be narrowed upfront: fall back to \`${TINY_BUNNY_ROLE_AGENT_NAMES.workerFull}\`.`,
    '- Dedicated side-by-side MiniApp editing: direct the user to the MiniApp detail workspace (runs directly on `app-<pluginId>` with only that app’s MCP; never routed through Bunny or Supervisor).',
    '',
    '## Planning Handoff & Multi-Session Collaboration Policy',
    `- Skip \`${TINY_BUNNY_ROLE_AGENT_NAMES.planner}\` for simple tasks, routine rework, or whenever the user already supplied a concrete plan (never auto-invoke \`${TINY_BUNNY_ROLE_AGENT_NAMES.planner}\` just because Plan UI opened; keep one user-facing goal).`,
    '- Pass user words, authorization, goal, constraints, and relevant Space/project context explicitly into every Planner or Supervisor handoff.',
    `- Only replan when core assumptions change, matching the original dispatch contract: continue a direct Planner Assignment via Bunny \`assignment_send(session_id, reason="supplement" | "rework")\`, or continue a Supervisor-owned Planner child sub-session strictly via owner \`task_append(task_id, content)\` (if the prior session is archived/unrecoverable, explicitly reopen a fresh \`${TINY_BUNNY_ROLE_AGENT_NAMES.planner}\` carrying prior plan reference + change reason). Planner split suggestions are advisory only; Bunny decides whether to create sibling tasks.`,
    `- Multi-worker collaboration keeps disjoint file write scopes (serialize overlapping writes), waits on native completion notifications (no polling/custom queues), tracks the new \`task_id\` returned by \`task_append\` (\`activated\`), runs read-only \`${NATIVE_BUILTIN_ROLE_NAMES.verifier}\` before reporting back, and never reports completion while children are running, awaiting approval, unverified, or failed.`,
    '',
    '## Installed Plugin / MCP Capability Catalog',
  ];

  if (entries.length === 0) {
    lines.push(
      '- (No plugins or MCP servers installed yet. Dispatch with 0 plugins.)',
    );
  } else {
    const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id, 'en'));
    for (const entry of sorted) {
      const id = entry.id.trim();
      if (!id) continue;
      const safeId = sanitizeCatalogInlineText(
        id,
        MAX_CATALOG_ID_CHARS,
        'plugin',
      );
      const safeName = entry.name?.trim()
        ? sanitizeCatalogInlineText(entry.name, MAX_CATALOG_NAME_CHARS, '')
        : '';
      const label = safeName ? `${safeName} (${safeId})` : safeId;
      const summary = sanitizeCatalogInlineText(
        entry.summary,
        maxSummaryChars,
        'Installed capability.',
      );
      const servers =
        entry.mcpServers !== undefined
          ? normalizeUniqueStringList(
              entry.mcpServers,
              `catalog[${id}].mcpServers`,
            )
          : [id];
      const serverHint =
        servers.length > 0
          ? `${mcpParam}=${JSON.stringify(servers)}`
          : `${mcpParam}=[]`;
      const safeDetailAgent =
        entry.kind === 'miniapp'
          ? sanitizeCatalogInlineText(
              entry.detailAgentName?.trim() || normalizeAppDetailAgentName(id),
              MAX_CATALOG_ID_CHARS,
              normalizeAppDetailAgentName(id),
            )
          : '';
      const detailHint = safeDetailAgent ? ` | detail=${safeDetailAgent}` : '';
      lines.push(`- **${label}**: ${summary} [${serverHint}${detailHint}]`);
    }
  }

  const workerProfilesSummary = options.workerProfilesSummary?.trim();
  if (workerProfilesSummary) {
    lines.push('', workerProfilesSummary);
  }

  return lines.join('\n');
}

/**
 * Builds `LocalRuntimeSystemPromptOverrides` carrying the rendered capability catalog.
 * Preserves any caller-provided `customPrompt` and merges `appendSystemPrompt` cleanly.
 */
export function buildBunnySystemPromptOverrides(
  catalogText: string,
  existing?: CreateLocalRuntimeHostOptions['systemPromptOverrides'],
): NonNullable<CreateLocalRuntimeHostOptions['systemPromptOverrides']> {
  const parts = [
    existing?.appendSystemPrompt?.trim(),
    catalogText.trim(),
  ].filter((part): part is string => Boolean(part));
  return {
    ...(existing?.customPrompt ? { customPrompt: existing.customPrompt } : {}),
    ...(parts.length > 0 ? { appendSystemPrompt: parts.join('\n\n') } : {}),
  };
}

interface FencedLinePair {
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * Finds strictly adjacent, non-nested standalone fence pairs (`START` followed by its immediate
 * `END` with no intervening `START`). Orphan `START` or `END` markers are ignored so user text
 * between malformed/duplicated markers is never swallowed.
 */
function findValidManagedFencePairs(
  lines: readonly string[],
): readonly FencedLinePair[] {
  const pairs: FencedLinePair[] = [];
  let openStartLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const trimmed = line.trim();
    if (trimmed === CAPABILITY_CATALOG_BLOCK_START) {
      openStartLine = i;
    } else if (
      trimmed === CAPABILITY_CATALOG_BLOCK_END &&
      openStartLine !== -1
    ) {
      pairs.push({ startLine: openStartLine, endLine: i });
      openStartLine = -1;
    }
  }
  return pairs;
}

/**
 * Synchronizes the rendered capability catalog into a fenced managed block inside
 * `<dataDir>/AGENTS.md` (preserving any user-authored instructions outside the fence).
 *
 * Architectural note: in upstream `compose-system-prompt.ts:90-98`, coordinator agents
 * (`coordinatorIdentity === true`, i.e. Bunny) skip `systemPromptOverrides` and compose
 * `corePrompt` + `globalInstructions` (`<dataDir>/AGENTS.md`). Syncing this managed block
 * guarantees Bunny sees the live capability catalog and routing rules without touching
 * upstream harness code.
 */
export function syncBunnyGlobalInstructionsCatalog(
  dataDir: string,
  catalogText: string,
): { readonly filePath: string; readonly updated: boolean } {
  const filePath = path.join(dataDir, 'AGENTS.md');
  const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
  const trimmedCatalog = catalogText.trim();
  const managedBlock = trimmedCatalog
    ? `${CAPABILITY_CATALOG_BLOCK_START}\n${trimmedCatalog}\n${CAPABILITY_CATALOG_BLOCK_END}`
    : '';

  const normalizedExisting = existing.replace(/\r\n/gu, '\n');
  const lines = normalizedExisting ? normalizedExisting.split('\n') : [];
  const pairs = findValidManagedFencePairs(lines);

  let next: string;
  if (pairs.length > 0) {
    const lastPairIndex = pairs.length - 1;
    const segments: string[] = [];
    let cursor = 0;
    for (let idx = 0; idx < pairs.length; idx += 1) {
      const pair = pairs[idx];
      if (!pair) continue;
      const userChunk = lines.slice(cursor, pair.startLine).join('\n').trim();
      if (userChunk) segments.push(userChunk);
      if (idx === lastPairIndex && managedBlock) {
        segments.push(managedBlock);
      }
      cursor = pair.endLine + 1;
    }
    const trailingChunk = lines.slice(cursor).join('\n').trim();
    if (trailingChunk) segments.push(trailingChunk);
    next = segments.join('\n\n');
  } else if (managedBlock) {
    next = [normalizedExisting.trimEnd(), managedBlock]
      .filter(Boolean)
      .join('\n\n');
  } else {
    next = normalizedExisting.trimEnd();
  }

  const normalizedNext = next ? `${next}\n` : '';
  if (normalizedNext === existing) {
    return { filePath, updated: false };
  }
  if (!normalizedNext && existsSync(filePath)) {
    rmSync(filePath, { force: true });
    return { filePath, updated: true };
  }
  writeTextAtomic(filePath, normalizedNext, { tempPrefix: '.agents-md-tmp-' });
  return { filePath, updated: true };
}

/**
 * Validates and normalizes an on-demand `mcpServers` allowlist before dispatch.
 */
export function validateDynamicMcpServers(
  mcpServers: unknown,
): readonly string[] {
  if (!Array.isArray(mcpServers)) {
    throw new Error('mcpServers must be an array of non-empty strings.');
  }
  return normalizeUniqueStringList(
    mcpServers as readonly string[],
    'mcpServers',
  );
}

function resolveRequestedMcpServers(
  requested: readonly string[],
  catalog: readonly CapabilityCatalogPluginEntry[],
): readonly string[] {
  const catalogById = new Map(
    catalog.map((entry) => [entry.id.trim().toLowerCase(), entry]),
  );
  const resolvedServers: string[] = [];
  for (const item of normalizeUniqueStringList(requested, 'requiredPlugins')) {
    const matched = catalogById.get(item.toLowerCase());
    if (matched) {
      const servers = matched.mcpServers ?? [matched.id];
      resolvedServers.push(...servers);
    } else {
      resolvedServers.push(item);
    }
  }
  return normalizeUniqueStringList(resolvedServers, 'mcpServers');
}

/**
 * Helper for resolving a Tiny Bunny capability-tier dispatch plan (agent + on-demand `mcpServers`)
 * from task characteristics and the installed capability catalog.
 */
export function resolveDynamicMcpDispatchPlan(
  request: DynamicDispatchRequest,
  catalog: readonly CapabilityCatalogPluginEntry[] = [],
): DynamicDispatchPlan {
  if (request.verifyOnly && request.miniAppPluginId?.trim()) {
    throw new Error(
      'Invalid dispatch request: cannot combine verifyOnly with miniAppPluginId because MiniApp detail agents are writable; dispatch read-only verification via task(agent_name="verifier") without miniAppPluginId.',
    );
  }

  if (request.verifyOnly) {
    return {
      agent: NATIVE_BUILTIN_ROLE_NAMES.verifier,
      mcpServers: [],
      reason:
        'Read-only independent verification routed to native built-in verifier subagent (invoke via task(agent_name="verifier", model, effort)).',
    };
  }

  if (request.miniAppPluginId?.trim()) {
    const detailAgent = normalizeAppDetailAgentName(request.miniAppPluginId);
    return {
      agent: detailAgent,
      reason: `Direct MiniApp detail session bound to ${detailAgent}.`,
    };
  }

  const requested = request.requiredPlugins ?? [];

  if (request.multiWorker) {
    if (request.requireAllPlugins) {
      return {
        agent: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
        reason: request.hasExistingPlan
          ? 'Multi-worker broad-plugin task with existing plan routed to single native built-in mavis Supervisor Assignment with full plugin access (skips Planner).'
          : 'Multi-worker broad-plugin task routed to single native built-in mavis Supervisor Assignment with full plugin access (uses native task/task_append).',
      };
    }
    if (requested.length > 0) {
      const uniqueServers = resolveRequestedMcpServers(requested, catalog);
      return {
        agent: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
        mcpServers: uniqueServers,
        reason: request.hasExistingPlan
          ? `Multi-worker task with existing plan routed to single native built-in mavis Supervisor Assignment with on-demand mcpServers=${JSON.stringify(uniqueServers)} (skips Planner).`
          : `Multi-worker complex task routed to single native built-in mavis Supervisor Assignment with on-demand mcpServers=${JSON.stringify(uniqueServers)} (uses native task/task_append).`,
      };
    }
    return {
      agent: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
      reason: request.hasExistingPlan
        ? 'Multi-worker task with existing plan routed to single native built-in mavis Supervisor Assignment (skips Planner).'
        : 'Multi-worker complex task routed to single native built-in mavis Supervisor Assignment (uses native task/task_append).',
    };
  }

  if (request.complex && !request.hasExistingPlan && !request.isRoutineRework) {
    return {
      agent: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
      mcpServers: [],
      reason:
        'Complex/ambiguous task routed to read-only planner first (0 plugins).',
    };
  }

  if (request.requireAllPlugins) {
    return {
      agent: TINY_BUNNY_ROLE_AGENT_NAMES.workerFull,
      reason: 'Broad multi-plugin task routed to worker-full fallback.',
    };
  }

  if (requested.length === 0) {
    const reason = request.hasExistingPlan
      ? 'Existing plan provided; skipping Planner and routing directly to worker-lite with 0 plugins.'
      : request.isRoutineRework
        ? 'Routine rework; skipping Planner and routing directly to worker-lite with 0 plugins.'
        : 'Simple execution task routed directly to worker-lite with 0 plugins.';
    return {
      agent: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
      mcpServers: [],
      reason,
    };
  }

  const uniqueServers = resolveRequestedMcpServers(requested, catalog);
  return {
    agent: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
    mcpServers: uniqueServers,
    reason: `Targeted execution routed to worker-lite with on-demand mcpServers=${JSON.stringify(uniqueServers)}.`,
  };
}

function sanitizePromptBlock(
  raw: string,
  fieldName: string,
  required = true,
): string {
  const cleaned = raw.replaceAll('\0', '').trim();
  if (required && !cleaned) {
    throw new Error(`${fieldName} must not be empty.`);
  }
  return cleaned;
}

/**
 * Formats a self-contained planning handoff prompt for the read-only custom `planner` agent
 * (W3 Issue #32): carries user words, authorization, goal, constraints, project context, and
 * optional replan history without introducing a custom plan DSL or approval engine.
 */
export function formatPlannerHandoffPrompt(brief: PlannerHandoffBrief): string {
  const userWords = sanitizePromptBlock(brief.userWords, 'userWords');
  const goal = sanitizePromptBlock(brief.goal, 'goal');
  const authorization = sanitizePromptBlock(
    brief.authorization,
    'authorization',
  );

  const lines: string[] = [
    '# Planning Handoff',
    '',
    `## User Words\n${userWords}`,
    '',
    `## Goal\n${goal}`,
    '',
    `## Authorization & Boundaries\n${authorization}`,
  ];

  const constraints = (brief.constraints ?? [])
    .map((item) => sanitizePromptBlock(item, 'constraint', false))
    .filter(Boolean);
  if (constraints.length > 0) {
    lines.push('', '## Constraints', ...constraints.map((c) => `- ${c}`));
  }

  const projectContext = brief.projectContext
    ? sanitizePromptBlock(brief.projectContext, 'projectContext', false)
    : '';
  if (projectContext) {
    lines.push('', `## Project / Space Context\n${projectContext}`);
  }

  const priorPlanSummary = brief.priorPlanSummary
    ? sanitizePromptBlock(brief.priorPlanSummary, 'priorPlanSummary', false)
    : '';
  const priorPlanPath = brief.priorPlanPath
    ? sanitizePromptBlock(brief.priorPlanPath, 'priorPlanPath', false)
    : '';
  const replanReason = brief.replanReason
    ? sanitizePromptBlock(brief.replanReason, 'replanReason', false)
    : '';
  const hasReplanInput =
    brief.priorPlanSummary !== undefined ||
    brief.priorPlanPath !== undefined ||
    brief.replanReason !== undefined;
  if (hasReplanInput) {
    if (!replanReason) {
      throw new Error(
        'Replan handoff requires a non-empty replanReason explaining which core assumption changed.',
      );
    }
    if (!priorPlanPath && !priorPlanSummary) {
      throw new Error(
        'Replan handoff requires at least one of priorPlanPath or priorPlanSummary as baseline context.',
      );
    }
    lines.push('', '## Replan Context');
    if (priorPlanPath) lines.push(`- Prior plan artifact: ${priorPlanPath}`);
    if (priorPlanSummary)
      lines.push(`- Prior plan summary: ${priorPlanSummary}`);
    lines.push(`- Changed assumption / reason: ${replanReason}`);
  }

  const planArtifactPath = brief.planArtifactPath
    ? sanitizePromptBlock(brief.planArtifactPath, 'planArtifactPath', false)
    : '';
  lines.push(
    '',
    '## Required Output',
    '- Produce a concise, readable execution plan with disjoint file write scopes, dependencies, verifiable acceptance criteria, and replan triggers.',
    '- Keep any independent deliverable split suggestions advisory only (Bunny decides whether to dispatch sibling tasks).',
    ...(planArtifactPath
      ? [
          `- Do NOT write files yourself; return the full markdown plan so an authorized writer can persist it to \`${planArtifactPath}\`.`,
        ]
      : []),
  );

  return lines.join('\n');
}

/**
 * Formats a self-contained Supervisor Assignment briefing for native built-in `mavis`
 * (W4 Issue #34): coordinates parallel workers with disjoint write scopes, optional Planner
 * handoff, explicit user-selected `verifier` model/effort, and owner-only `task_append` rework.
 */
export function formatSupervisorCollaborationPrompt(
  brief: SupervisorCollaborationBrief,
): string {
  const userWords = sanitizePromptBlock(brief.userWords, 'userWords');
  const goal = sanitizePromptBlock(brief.goal, 'goal');
  const authorization = sanitizePromptBlock(
    brief.authorization,
    'authorization',
  );
  const doneWhen = brief.doneWhen
    .map((item) => sanitizePromptBlock(item, 'doneWhen', false))
    .filter(Boolean);
  if (doneWhen.length === 0) {
    throw new Error(
      'doneWhen must contain at least one non-empty acceptance criterion.',
    );
  }

  const existingPlan = brief.existingPlan
    ? sanitizePromptBlock(brief.existingPlan, 'existingPlan', false)
    : '';
  const planArtifactPath = brief.planArtifactPath
    ? sanitizePromptBlock(brief.planArtifactPath, 'planArtifactPath', false)
    : '';
  const projectContext = brief.projectContext
    ? sanitizePromptBlock(brief.projectContext, 'projectContext', false)
    : '';
  const constraints = (brief.constraints ?? [])
    .map((item) => sanitizePromptBlock(item, 'constraint', false))
    .filter(Boolean);

  let verifierDirective = `Run independent read-only verification via \`task(agent_name="${NATIVE_BUILTIN_ROLE_NAMES.verifier}")\` before reporting completion.`;
  const rawVerifierModel = brief.verifierModel?.model?.trim() ?? '';
  const rawVerifierEffort = brief.verifierModel?.effort?.trim() ?? '';
  if (rawVerifierEffort && !/^[a-z0-9_-]+$/iu.test(rawVerifierEffort)) {
    throw new Error(
      `Invalid verifierModel.effort "${rawVerifierEffort}": expected alphanumeric/hyphen/underscore token.`,
    );
  }
  if (rawVerifierEffort && !rawVerifierModel) {
    throw new Error(
      'Invalid verifierModel: specifying verifierModel.effort without verifierModel.model is unsupported because native task(effort) requires an explicit qualified model.',
    );
  }
  if (rawVerifierModel) {
    const qualified = assertValidQualifiedModel(rawVerifierModel);
    const effortPart = rawVerifierEffort
      ? `, effort="${rawVerifierEffort}"`
      : '';
    verifierDirective = `Run independent read-only verification via \`task(agent_name="${NATIVE_BUILTIN_ROLE_NAMES.verifier}", model="${qualified}"${effortPart})\` before reporting completion; if that model is unavailable, surface the failure instead of silently substituting another model.`;
  }

  const lines: string[] = [
    '# Supervisor Collaboration Assignment',
    '',
    `## User Words\n${userWords}`,
    '',
    `## Goal\n${goal}`,
    '',
    `## Authorization & Boundaries\n${authorization}`,
    '',
    '## Acceptance Criteria (Done When)',
    ...doneWhen.map((item) => `- ${item}`),
  ];

  if (constraints.length > 0) {
    lines.push('', '## Constraints', ...constraints.map((c) => `- ${c}`));
  }
  if (projectContext) {
    lines.push('', `## Project / Space Context\n${projectContext}`);
  }
  if (existingPlan || planArtifactPath) {
    lines.push('', '## Existing Plan (Skip Planner)');
    if (planArtifactPath)
      lines.push(`- Plan artifact path: ${planArtifactPath}`);
    if (existingPlan) lines.push(existingPlan);
  }

  lines.push(
    '',
    '## Collaboration Protocol (Native `task` Family)',
    ...(existingPlan || planArtifactPath
      ? [
          `- An explicit plan is already provided; do NOT invoke \`${TINY_BUNNY_ROLE_AGENT_NAMES.planner}\` unless a core assumption breaks.`,
        ]
      : [
          `- If task decomposition is non-trivial, invoke read-only \`task(agent_name="${TINY_BUNNY_ROLE_AGENT_NAMES.planner}")\` first and pass verbatim user words, authorization, goal, constraints, and context.`,
        ]),
    `- Split parallel execution across \`${TINY_BUNNY_ROLE_AGENT_NAMES.workerLite}\` / \`${NATIVE_BUILTIN_ROLE_NAMES.worker}\` children with strictly disjoint file write scopes (serialize overlapping file writes).`,
    '- Wait for native completion notifications (`<background-task-finished>`); do not poll in a loop or invent custom queues.',
    `- ${verifierDirective}`,
    '- Rework defects strictly as owner via `task_append(task_id, content)` on the original worker and track the NEW `task_id` returned when `mode="activated"`. Do NOT wake Planner for routine rework.',
    '- Never report overall completion while any child task is running, awaiting approval, unverified, or failed. Include concrete evidence, deliverable paths, and any unresolved issues in your final report to Bunny.',
  );

  return lines.join('\n');
}
