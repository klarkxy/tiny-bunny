import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  type AgentModelSpec,
  type AgentRegistryHostHandle,
  assertValidCustomAgentName,
  type CanonicalAgentSpec,
  normalizeUniqueStringList,
  type SyncedAgentRecord,
  upsertCanonicalLocalAgent,
  WORKER_LITE_TOOLS,
} from './roles.js';

export const APP_DETAIL_AGENT_PREFIX = 'app-';
const MAX_APP_DETAIL_AGENT_NAME_LENGTH = 64;

export interface MiniAppDetailDescriptor {
  /** Plugin / MiniApp identifier (e.g. `kanban`, `doc-studio`). */
  readonly pluginId: string;
  /** Human-readable MiniApp display name. */
  readonly displayName?: string;
  /** One-sentence description of the MiniApp's purpose. */
  readonly description?: string;
  /**
   * Own MCP server name(s) published by this MiniApp.
   * When omitted, `syncAppDetailAgents` attempts to discover matching MCP server names
   * from the live runtime, falling back to `[pluginId]` if none are published yet.
   * Passing `[]` explicitly pins the detail agent to 0 MCP servers.
   */
  readonly mcpServers?: readonly string[];
  /** Optional extra MCP server allowlist added by the user/UI (takes effect on next turn-over). */
  readonly extraMcpServers?: readonly string[];
  /** Optional per-app model override; defaults to inheriting the Worker model. */
  readonly model?: AgentModelSpec;
}

export interface SyncAppDetailAgentsOptions {
  /**
   * Explicit MiniApp descriptors. When omitted, installed MiniApps are discovered from
   * `runtime.host.application?.miniApps?.list()`.
   */
  readonly miniApps?: readonly MiniAppDetailDescriptor[];
  /** Default Worker model inherited by all `app-<id>` agents unless overridden. */
  readonly workerModel?: AgentModelSpec;
  /** Per-pluginId model overrides (`pluginId` -> `AgentModelSpec`). */
  readonly modelOverrides?: Readonly<Record<string, AgentModelSpec>>;
  /** Per-pluginId additional MCP server allowlist (`pluginId` -> `string[]`). */
  readonly extraMcpByPluginId?: Readonly<Record<string, readonly string[]>>;
  readonly defaultWorkspaceDir?: string;
}

export interface SyncedAppDetailAgentRecord extends SyncedAgentRecord {
  readonly pluginId: string;
  readonly ownMcpServers: readonly string[];
  readonly extraMcpServers: readonly string[];
  readonly inheritedWorkerModel: boolean;
}

export interface SyncAppDetailAgentsResult {
  readonly synced: readonly SyncedAppDetailAgentRecord[];
  /** Existing `app-*` custom agents under `<dataDir>/agents` that are no longer in the active manifest. */
  readonly staleAgentNames: readonly string[];
}

/**
 * Deterministically maps a MiniApp `pluginId` to a valid custom agent name `app-<id>`
 * conforming to upstream `STRICT_AGENT_NAME_PATTERN` (`/^[a-z][a-z0-9_-]*$/`, <= 64 chars).
 */
export function normalizeAppDetailAgentName(pluginId: string): string {
  const trimmed = pluginId.trim();
  if (!trimmed) {
    throw new Error(
      'MiniApp pluginId cannot be empty when building an app detail agent name.',
    );
  }
  const lowered = trimmed.toLowerCase();
  const sanitized = lowered
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  const baseBody = sanitized || 'miniapp';
  const simpleCandidate = `${APP_DETAIL_AGENT_PREFIX}${baseBody}`;
  const needsDisambiguationHash =
    baseBody !== trimmed ||
    simpleCandidate.length > MAX_APP_DETAIL_AGENT_NAME_LENGTH;

  if (!needsDisambiguationHash) {
    return assertValidCustomAgentName(simpleCandidate);
  }

  const hashSuffix = createHash('sha256')
    .update(trimmed, 'utf8')
    .digest('hex')
    .slice(0, 6);
  const maxBodyLen =
    MAX_APP_DETAIL_AGENT_NAME_LENGTH -
    APP_DETAIL_AGENT_PREFIX.length -
    1 -
    hashSuffix.length;
  const truncatedBody =
    baseBody.slice(0, Math.max(1, maxBodyLen)).replace(/-+$/gu, '') || 'app';
  return assertValidCustomAgentName(
    `${APP_DETAIL_AGENT_PREFIX}${truncatedBody}-${hashSuffix}`,
  );
}

function mergeAppModelSpec(
  workerModel: AgentModelSpec | undefined,
  override: AgentModelSpec | undefined,
): { readonly effective?: AgentModelSpec; readonly inherited: boolean } {
  const hasExplicitOverride = Boolean(
    override &&
      (override.model !== undefined ||
        override.effort !== undefined ||
        override.contextWindow !== undefined ||
        override.maxOutputTokens !== undefined),
  );
  if (!hasExplicitOverride) {
    return {
      ...(workerModel ? { effective: workerModel } : {}),
      inherited: true,
    };
  }
  const merged: AgentModelSpec = {
    ...(workerModel?.model ? { model: workerModel.model } : {}),
    ...(workerModel?.effort ? { effort: workerModel.effort } : {}),
    ...(workerModel?.contextWindow !== undefined
      ? { contextWindow: workerModel.contextWindow }
      : {}),
    ...(workerModel?.maxOutputTokens !== undefined
      ? { maxOutputTokens: workerModel.maxOutputTokens }
      : {}),
    ...(override?.model ? { model: override.model } : {}),
    ...(override?.effort ? { effort: override.effort } : {}),
    ...(override?.contextWindow !== undefined
      ? { contextWindow: override.contextWindow }
      : {}),
    ...(override?.maxOutputTokens !== undefined
      ? { maxOutputTokens: override.maxOutputTokens }
      : {}),
  };
  return { effective: merged, inherited: false };
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function collectPluginManifestMcpServers(pluginRoot: string): string[] {
  const servers: string[] = [];
  const pushUnique = (name: unknown) => {
    if (typeof name !== 'string') return;
    const trimmed = name.trim();
    if (trimmed && !servers.includes(trimmed)) {
      servers.push(trimmed);
    }
  };

  // 1. MiniApp manifest: `miniapp/miniapp.json` (or legacy `liveboard/liveboard.json`) `mcpEndpoints[].server`
  for (const rel of ['miniapp/miniapp.json', 'liveboard/liveboard.json']) {
    const manifest = readJsonObject(path.join(pluginRoot, rel));
    const endpoints = manifest?.mcpEndpoints;
    if (Array.isArray(endpoints)) {
      for (const endpoint of endpoints) {
        if (endpoint && typeof endpoint === 'object') {
          pushUnique((endpoint as { server?: unknown }).server);
        }
      }
    }
  }

  // 2. Plugin MCP declarations: `.mcp.json`, `.minimax-plugin/plugin.json`, `plugin.json`
  for (const rel of [
    '.mcp.json',
    '.minimax-plugin/plugin.json',
    'plugin.json',
  ]) {
    const doc = readJsonObject(path.join(pluginRoot, rel));
    if (!doc) continue;
    const mcpServers = doc.mcpServers;
    if (
      mcpServers &&
      typeof mcpServers === 'object' &&
      !Array.isArray(mcpServers)
    ) {
      for (const key of Object.keys(mcpServers as Record<string, unknown>)) {
        pushUnique(key);
      }
    } else if (Array.isArray(mcpServers)) {
      for (const entry of mcpServers) {
        if (typeof entry === 'string') {
          pushUnique(entry);
        } else if (entry && typeof entry === 'object') {
          pushUnique((entry as { name?: unknown }).name);
        }
      }
    }
  }

  return servers;
}

function candidatePluginRoots(dataDir: string, pluginId: string): string[] {
  const pluginsBase = path.join(dataDir, 'plugins');
  return [
    path.join(pluginsBase, pluginId),
    path.join(pluginsBase, 'local', pluginId),
    path.join(pluginsBase, 'official', pluginId),
  ];
}

/**
 * Discovers MCP server names owned by each installed MiniApp plugin.
 *
 * Note: upstream `LocalMcpPublicFacade.listLocalMcpServers` / `listMcpCapabilities`
 * strip `pluginName`/`pluginId` in their public projections (`toPublicSummary`), so we
 * read installed plugin manifests (`miniapp/miniapp.json` `mcpEndpoints[].server` and
 * `.mcp.json` / `plugin.json` `mcpServers`) as the primary ownership source and cross-check
 * against live `listMcpCapabilities({})` server names.
 */
async function discoverRuntimeMcpServersByPlugin(
  runtime: AgentRegistryHostHandle,
  pluginIds: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const result = new Map<string, string[]>();

  for (const pluginId of pluginIds) {
    const found: string[] = [];
    for (const root of candidatePluginRoots(runtime.dataDir, pluginId)) {
      if (!existsSync(root)) continue;
      for (const serverName of collectPluginManifestMcpServers(root)) {
        if (!found.includes(serverName)) found.push(serverName);
      }
    }
    if (found.length > 0) {
      result.set(pluginId, found);
    }
  }

  const mcpFacade = runtime.host.application?.mcp;
  if (!mcpFacade || pluginIds.length === 0) return result;
  try {
    const caps = await mcpFacade.listMcpCapabilities({});
    const liveServerNames = new Set(
      (caps.servers ?? [])
        .map((server) => server.name.trim())
        .filter((name): name is string => name.length > 0),
    );
    for (const pluginId of pluginIds) {
      if (result.has(pluginId)) continue;
      if (liveServerNames.has(pluginId)) {
        result.set(pluginId, [pluginId]);
      }
    }
  } catch {
    // Best-effort discovery: offline hosts or uninitialized MCP layers fall back cleanly.
  }
  return result;
}

/**
 * Discovers installed MiniApps from the runtime host and enriches them with any
 * published MCP server names belonging to each plugin.
 */
export async function discoverInstalledMiniApps(
  runtime: AgentRegistryHostHandle,
): Promise<readonly MiniAppDetailDescriptor[]> {
  const miniAppsApi = runtime.host.application?.miniApps;
  if (!miniAppsApi) return [];
  const { miniApps } = await miniAppsApi.list();
  const pluginIds = miniApps.map((app) => app.pluginId);
  const mcpByPlugin = await discoverRuntimeMcpServersByPlugin(
    runtime,
    pluginIds,
  );
  return miniApps.map((app) => {
    const discoveredMcp = mcpByPlugin.get(app.pluginId);
    return {
      pluginId: app.pluginId,
      ...(app.displayName ? { displayName: app.displayName } : {}),
      ...(app.description ? { description: app.description } : {}),
      ...(discoveredMcp && discoveredMcp.length > 0
        ? { mcpServers: discoveredMcp }
        : {}),
    };
  });
}

export function buildAppDetailAgentSpec(input: {
  readonly app: MiniAppDetailDescriptor;
  readonly ownMcpServers: readonly string[];
  readonly extraMcpServers: readonly string[];
  readonly effectiveModel?: AgentModelSpec;
  readonly defaultWorkspaceDir?: string;
}): CanonicalAgentSpec {
  const agentName = normalizeAppDetailAgentName(input.app.pluginId);
  const title = input.app.displayName?.trim() || input.app.pluginId;
  const combinedMcpServers = normalizeUniqueStringList(
    [...input.ownMcpServers, ...input.extraMcpServers],
    'mcpServers',
  );
  const summary =
    input.app.description?.trim() ||
    `Dedicated side-by-side detail agent bound to MiniApp "${title}".`;

  return {
    name: agentName,
    displayName: `${title} Detail`,
    description: `MiniApp detail agent for ${input.app.pluginId} (${summary})`,
    ...(input.effectiveModel?.model
      ? { model: input.effectiveModel.model }
      : {}),
    ...(input.effectiveModel?.effort
      ? { effort: input.effectiveModel.effort }
      : {}),
    ...(input.effectiveModel?.contextWindow !== undefined
      ? { contextWindow: input.effectiveModel.contextWindow }
      : {}),
    ...(input.effectiveModel?.maxOutputTokens !== undefined
      ? { maxOutputTokens: input.effectiveModel.maxOutputTokens }
      : {}),
    tools: [...WORKER_LITE_TOOLS],
    mcpServers: combinedMcpServers,
    ...(input.defaultWorkspaceDir
      ? { defaultWorkspaceDir: input.defaultWorkspaceDir }
      : {}),
    systemPrompt: [
      `You are the dedicated MiniApp detail agent for "${title}" (pluginId: ${input.app.pluginId}).`,
      '',
      'Operating boundary:',
      '- Work directly side-by-side with the user on this MiniApp without routing through the Bunny main thread.',
      `- Your mounted MCP allowlist is strictly scoped to: ${combinedMcpServers.length > 0 ? combinedMcpServers.join(', ') : '(none)'}.`,
      '- Keep edits and tool calls focused on the current MiniApp workflow and produce clean deliverables.',
    ].join('\n'),
  };
}

function listExistingAppDetailAgentNames(dataDir: string): string[] {
  const agentsDir = path.join(dataDir, 'agents');
  if (!existsSync(agentsDir)) return [];
  const names: string[] = [];
  for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(APP_DETAIL_AGENT_PREFIX)) continue;
    if (existsSync(path.join(agentsDir, entry.name, 'agent.md'))) {
      names.push(entry.name);
    }
  }
  return names.sort();
}

/**
 * Generates or updates one `app-<pluginId>` detail agent per installed MiniApp.
 *
 * Each detail agent uses the `worker-lite` tool profile plus strictly that MiniApp's own MCP
 * server(s) (and any optional extra MCP allowlist), inherits the Worker model by default, and
 * supports per-app model overrides. Existing active sessions remain frozen until turn-over
 * ("换段生效").
 */
export async function syncAppDetailAgents(
  runtime: AgentRegistryHostHandle,
  options: SyncAppDetailAgentsOptions = {},
): Promise<SyncAppDetailAgentsResult> {
  const apps = options.miniApps ?? (await discoverInstalledMiniApps(runtime));
  const mcpByPlugin =
    options.miniApps === undefined
      ? undefined
      : await discoverRuntimeMcpServersByPlugin(
          runtime,
          apps
            .filter((app) => app.mcpServers === undefined)
            .map((app) => app.pluginId),
        );

  const synced: SyncedAppDetailAgentRecord[] = [];
  const activeAgentNames = new Set<string>();

  for (const app of apps) {
    const pluginMcp = mcpByPlugin?.get(app.pluginId);
    const ownMcpServers =
      app.mcpServers !== undefined
        ? normalizeUniqueStringList(
            app.mcpServers,
            `miniApps[${app.pluginId}].mcpServers`,
          )
        : normalizeUniqueStringList(
            pluginMcp?.length ? pluginMcp : [app.pluginId],
            `miniApps[${app.pluginId}].mcpServers`,
          );

    const extraMcpServers = normalizeUniqueStringList(
      [
        ...(app.extraMcpServers ?? []),
        ...(options.extraMcpByPluginId?.[app.pluginId] ?? []),
      ],
      `extraMcpServers[${app.pluginId}]`,
    );

    const override = app.model ?? options.modelOverrides?.[app.pluginId];
    const { effective, inherited } = mergeAppModelSpec(
      options.workerModel,
      override,
    );

    const spec = buildAppDetailAgentSpec({
      app,
      ownMcpServers,
      extraMcpServers,
      effectiveModel: effective,
      defaultWorkspaceDir: options.defaultWorkspaceDir,
    });
    const record = await upsertCanonicalLocalAgent(runtime, spec);
    activeAgentNames.add(record.name);
    synced.push({
      ...record,
      pluginId: app.pluginId,
      ownMcpServers,
      extraMcpServers,
      inheritedWorkerModel: inherited,
    });
  }

  const staleAgentNames = listExistingAppDetailAgentNames(
    runtime.dataDir,
  ).filter((name) => !activeAgentNames.has(name));

  return { synced, staleAgentNames };
}
