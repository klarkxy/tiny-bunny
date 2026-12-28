import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import type { CreateLocalRuntimeHostOptions } from '@mavis/local-runtime-v2/process-local';

import { normalizeAppDetailAgentName } from './app-detail.js';
import {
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
}

export interface DynamicDispatchRequest {
  /** True for complex, ambiguous, cross-file, or architectural tasks that should plan first. */
  readonly complex?: boolean;
  /** True when the user is working directly inside a specific MiniApp detail workspace. */
  readonly miniAppPluginId?: string;
  /** Specific plugin IDs or MCP server names required for this single task. */
  readonly requiredPlugins?: readonly string[];
  /** True only when the task needs broad/exploratory multi-plugin access. */
  readonly requireAllPlugins?: boolean;
}

export interface DynamicDispatchPlan {
  readonly agent: TinyBunnyRoleAgentName | string;
  /**
   * - `undefined`: inherit the target agent's own `mcpServers` config
   * - `[]`: explicitly pin to 0 plugins (`[":none"]` frozen)
   * - `["srvA", ...]`: per-dispatch on-demand MCP allowlist
   */
  readonly mcpServers?: readonly string[];
  readonly reason: string;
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
function replaceControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : text[i];
  }
  return out;
}

function sanitizeCatalogInlineText(
  raw: string,
  maxChars: number,
  fallback: string,
): string {
  const cleaned = replaceControlChars(stripHtmlCommentDelimiters(raw))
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
    'Scope: This routing policy applies to the Bunny coordinator. Execution agents (planner / worker-lite / worker-full / app-*) follow their own role instructions.',
    '',
    '## Agent Tier Selection',
    `- Simple, clear execution (file edits, scripts, commands, self-contained tasks): dispatch directly to \`${defaultTaskAgent}\` (0 plugins by default; lowest token cost).`,
    `- Complex, ambiguous, or multi-file work needing design/research first: dispatch to \`${TINY_BUNNY_ROLE_AGENT_NAMES.planner}\` (read-only, 0 plugins, dedicated reasoning model) to produce a concrete plan, then execute via \`${defaultTaskAgent}\`.`,
    `- Tasks requiring specific plugin/MCP tools: dispatch \`assignment_create(agent_name="${defaultTaskAgent}", ${mcpParam}=["<server>"])\` with ONLY the exact MCP server name(s) listed below.`,
    `- Broad/exploratory multi-plugin tasks where exact servers cannot be narrowed upfront: fall back to \`${TINY_BUNNY_ROLE_AGENT_NAMES.workerFull}\`.`,
    '- Dedicated side-by-side MiniApp editing: direct the user to the MiniApp detail workspace (runs directly on `app-<pluginId>` with only that app’s MCP).',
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

function writeFileAtomically(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.agents-md-tmp-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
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
    const trimmed = lines[i].trim();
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
  writeFileAtomically(filePath, normalizedNext);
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

/**
 * Helper for resolving a Tiny Bunny capability-tier dispatch plan (agent + on-demand `mcpServers`)
 * from task characteristics and the installed capability catalog.
 */
export function resolveDynamicMcpDispatchPlan(
  request: DynamicDispatchRequest,
  catalog: readonly CapabilityCatalogPluginEntry[] = [],
): DynamicDispatchPlan {
  if (request.miniAppPluginId?.trim()) {
    const detailAgent = normalizeAppDetailAgentName(request.miniAppPluginId);
    return {
      agent: detailAgent,
      reason: `Direct MiniApp detail session bound to ${detailAgent}.`,
    };
  }

  if (request.complex) {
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

  const requested = request.requiredPlugins ?? [];
  if (requested.length === 0) {
    return {
      agent: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
      mcpServers: [],
      reason:
        'Simple execution task routed directly to worker-lite with 0 plugins.',
    };
  }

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
  const uniqueServers = normalizeUniqueStringList(
    resolvedServers,
    'mcpServers',
  );
  return {
    agent: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
    mcpServers: uniqueServers,
    reason: `Targeted execution routed to worker-lite with on-demand mcpServers=${JSON.stringify(uniqueServers)}.`,
  };
}
