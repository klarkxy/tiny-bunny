import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import {
  createLocalRuntimeHostV2,
  getDefaultLocalRuntimeConfig,
  resetDefaultLocalRuntimeConfig,
} from '@mavis/local-runtime-v2';
import type {
  CreateLocalRuntimeHostOptions,
  CreatedLocalRuntimeHost,
  LocalRuntimeConfig,
} from '@mavis/local-runtime-v2/process-local';
import type { CliService } from '@mavis/local-runtime-v2/cli-service';

import {
  TINY_BUNNY_ROLE_AGENT_NAMES,
  buildBunnySystemPromptOverrides,
  ensureCapabilityRoleAgents,
  renderCapabilityCatalog,
  syncAppDetailAgents,
  syncBunnyGlobalInstructionsCatalog,
  type CapabilityCatalogPluginEntry,
  type EnsureCapabilityRoleAgentsResult,
  type FourTierModelConfig,
  type MiniAppDetailDescriptor,
  type RenderCapabilityCatalogOptions,
  type SyncAppDetailAgentsOptions,
  type SyncAppDetailAgentsResult,
} from './agents/index.js';

export type TinyBunnyRuntimeProfile = 'desktop' | 'cli';

export type TinyBunnyRuntimeConfig = LocalRuntimeConfig & {
  bunny?: {
    enabled?: boolean;
    helperAgents?: boolean;
    verdictGate?: boolean;
    /** U5: default task agent dispatched when Bunny omits `agent_name` (e.g. `worker-lite`). */
    defaultTaskAgent?: string;
    memory?: {
      enabled?: boolean;
    };
  };
};

export interface TinyBunnyCapabilityTiersState {
  readonly roles: EnsureCapabilityRoleAgentsResult;
  readonly appDetails: SyncAppDetailAgentsResult;
  readonly catalogText: string;
  readonly defaultTaskAgent: string;
  readonly globalInstructionsPath?: string;
}

export interface TinyBunnyRuntimeHostOptions {
  /**
   * Explicit isolated MINIMAX_DATA_DIR. Defaults to `H:\Temp\tiny-bunny-dev\<runId>` on Windows
   * (when `H:\` exists) or `<tmpdir>/tiny-bunny-dev/<runId>` elsewhere.
   * Passing `~/.minimax` or `H:\Code\tiny-bunny` is rejected unconditionally.
   */
  readonly dataDir?: string;
  /** Optional suffix used when auto-generating an isolated dataDir. */
  readonly runId?: string;
  /**
   * Runtime surface profile:
   * - `'desktop'` (default): `runtimeOwnerKind: 'electron'`, `capabilityProfile: undefined`
   *   (enables MiniApp Supervisor, interactive surface, and full desktop capabilities).
   * - `'cli'`: `runtimeOwnerKind: 'tui'`, `capabilityProfile: 'cli'`, `cliEmbedded: true`
   *   (mirrors upstream CLI/TUI restricted profile for comparison probes).
   */
  readonly profile?: TinyBunnyRuntimeProfile;
  /** Default workspace directory passed to the runtime host. */
  readonly defaultWorkspaceDir?: string;
  /** Enable Bunny coordinator in runtime config (default: true). */
  readonly enableBunny?: boolean;
  /** Enable live MCP servers (default: true). */
  readonly enableLiveMcp?: boolean;
  /** Optional MiniApp presenter bridge (required only for `miniapp.open`). */
  readonly miniAppSurface?: CreateLocalRuntimeHostOptions['miniAppSurface'];
  /** Optional app version label stamped into runtime metadata. */
  readonly appVersion?: string;
  /**
   * Enable M2 capability tiers (`planner` / `worker-lite` / `worker-full` + `app-<id>`
   * detail agents + Bunny capability catalog injection). Defaults to `false` so M0
   * `smoke:probe` remains 100% backwards-compatible.
   */
  readonly enableCapabilityTiers?: boolean;
  /**
   * Default task agent configured for Bunny when `assignment_create` omits `agent_name` (U5).
   * Defaults to `'worker-lite'` when `enableCapabilityTiers` is true.
   */
  readonly defaultTaskAgent?: string;
  /** Four-tier model configuration (Bunny / Planner / Worker / MiniApp Detail Agents). */
  readonly models?: FourTierModelConfig;
  /** Explicit MiniApp descriptors to materialize into `app-<pluginId>` detail agents. */
  readonly miniApps?: readonly MiniAppDetailDescriptor[];
  /** Explicit plugin/MCP entries rendered into the compact Bunny capability catalog. */
  readonly capabilityCatalogPlugins?: readonly CapabilityCatalogPluginEntry[];
  /** Rendering options for `renderCapabilityCatalog`. */
  readonly capabilityCatalogOptions?: RenderCapabilityCatalogOptions;
  /**
   * Optional launch-scoped systemPromptOverrides passed into local-runtime-v2.
   * When `enableCapabilityTiers` is enabled, the rendered capability catalog is merged into
   * `appendSystemPrompt` (and optionally also mirrored to `<dataDir>/AGENTS.md` so Bunny's
   * coordinator prompt receives it).
   */
  readonly systemPromptOverrides?: CreateLocalRuntimeHostOptions['systemPromptOverrides'];
  /**
   * Mirror the rendered capability catalog into a fenced block inside `<dataDir>/AGENTS.md`
   * (upstream Bunny coordinator reads `globalInstructions` rather than `systemPromptOverrides`).
   * Defaults to `true` when `enableCapabilityTiers` is enabled.
   */
  readonly injectCapabilityCatalogToGlobalInstructions?: boolean;
  /** Enable Programmatic Tool Calling (`beta.ptc`) for new sessions (needed for worker-lite `run_code`). */
  readonly enablePtc?: boolean;
  /** Optional config transformer applied after base defaults and isolation guards. */
  readonly configTransform?: (config: TinyBunnyRuntimeConfig) => TinyBunnyRuntimeConfig;
}

export interface TinyBunnyRuntimeHost {
  readonly host: CreatedLocalRuntimeHost;
  readonly cliService: CliService;
  readonly dataDir: string;
  readonly profile: TinyBunnyRuntimeProfile;
  readonly runtimeOwnerKind: 'electron' | 'tui';
  readonly capabilityProfile: 'cli' | undefined;
  readonly telemetryDisabled: true;
  readonly capabilityTiers?: TinyBunnyCapabilityTiersState;
  /** Re-renders and syncs the Bunny capability catalog to `<dataDir>/AGENTS.md`. */
  syncCapabilityCatalog(
    entries?: readonly CapabilityCatalogPluginEntry[],
    catalogOptions?: RenderCapabilityCatalogOptions,
  ): Promise<string>;
  /** Re-syncs `app-<pluginId>` detail agents (changes apply on next turn-over / new session). */
  syncAppDetails(options?: SyncAppDetailAgentsOptions): Promise<SyncAppDetailAgentsResult>;
  close(): Promise<void>;
}

const NOOP_TELEMETRY: NonNullable<CreateLocalRuntimeHostOptions['telemetry']> = () => undefined;

const NOOP_METRICS_REPORTER: NonNullable<CreateLocalRuntimeHostOptions['metricsReporter']> = {
  async reportBatch() {
    return { accepted: 0 };
  },
};

/** Tracks the last dataDir written to process.env by this module so subsequent calls don't reuse it implicitly. */
let lastSelfAppliedDataDir: string | undefined;

function canonicalizePathWithExistingAncestor(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  const trailingSegments: string[] = [];
  let current = resolved;

  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    trailingSegments.unshift(path.basename(current));
    current = parent;
  }

  let realBase = current;
  if (existsSync(current)) {
    try {
      realBase = realpathSync.native(current);
    } catch {
      try {
        realBase = realpathSync(current);
      } catch {
        realBase = current;
      }
    }
  }

  return trailingSegments.length > 0 ? path.join(realBase, ...trailingSegments) : realBase;
}

function normalizePathForComparison(inputPath: string): string {
  const canonical = canonicalizePathWithExistingAncestor(inputPath);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isSameOrSubpath(candidatePath: string, forbiddenRoot: string): boolean {
  const candidate = normalizePathForComparison(candidatePath);
  const root = normalizePathForComparison(forbiddenRoot);
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Guards against accidentally sharing or mutating the user's `~/.minimax` profile
 * or the primary `H:\Code\tiny-bunny` repository directory (including via symlinks,
 * junctions, or Windows 8.3 short paths).
 */
export function assertSafeIsolatedDataDir(dataDir: string): string {
  const trimmed = dataDir.trim();
  if (!trimmed) {
    throw new Error('Tiny Bunny requires a non-empty isolated MINIMAX_DATA_DIR.');
  }
  const resolved = canonicalizePathWithExistingAncestor(trimmed);
  const userMinimaxDir = path.join(homedir(), '.minimax');
  if (isSameOrSubpath(resolved, userMinimaxDir)) {
    throw new Error(
      `Refusing to start Tiny Bunny with dataDir inside user ~/.minimax (${resolved}). ` +
        'Use an isolated directory under H:\\Temp\\tiny-bunny-dev\\<runId>.',
    );
  }
  if (process.platform === 'win32' && isSameOrSubpath(resolved, 'H:\\Code\\tiny-bunny')) {
    throw new Error(
      `Refusing to start Tiny Bunny with dataDir inside H:\\Code\\tiny-bunny (${resolved}).`,
    );
  }
  return resolved;
}

function readExternalMinimaxDataDirEnv(): string | undefined {
  const envValue = process.env.MINIMAX_DATA_DIR?.trim();
  if (!envValue) return undefined;
  if (
    lastSelfAppliedDataDir !== undefined &&
    normalizePathForComparison(envValue) === normalizePathForComparison(lastSelfAppliedDataDir)
  ) {
    return undefined;
  }
  return envValue;
}

/**
 * Resolves the isolated MINIMAX_DATA_DIR for Tiny Bunny headless or desktop runs.
 * Ignores `MINIMAX_DATA_DIR` values written earlier in this same process by `createTinyBunnyRuntimeHost`
 * so creating a second host without an explicit `dataDir` always gets a fresh directory.
 */
export function resolveIsolatedDataDir(explicitDataDir?: string, runId?: string): string {
  const candidate =
    explicitDataDir?.trim() ||
    process.env.TINY_BUNNY_DATA_DIR?.trim() ||
    readExternalMinimaxDataDirEnv();
  if (candidate) {
    return assertSafeIsolatedDataDir(candidate);
  }
  const suffix =
    runId?.trim() ||
    `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const devRoot =
    process.platform === 'win32' && existsSync('H:\\')
      ? 'H:\\Temp\\tiny-bunny-dev'
      : path.join(tmpdir(), 'tiny-bunny-dev');
  return assertSafeIsolatedDataDir(path.join(devRoot, suffix));
}

/**
 * Forces zero-telemetry environment flags before initializing local-runtime-v2.
 */
export function enforceZeroTelemetryEnvironment(): void {
  process.env.MCODE_DISABLE_TELEMETRY = '1';
  process.env.DO_NOT_TRACK = '1';
}

function applyIsolatedDataDirEnvironment(dataDir: string): void {
  lastSelfAppliedDataDir = dataDir;
  process.env.MINIMAX_DATA_DIR = dataDir;
  process.env.MAVIS_DATA_DIR = dataDir;
  delete process.env.MINIMAX_PROFILE;
  delete process.env.MAVIS_LOCAL_RUNTIME_V2_FORCE_LEGACY;
}

function buildRuntimeConfig(
  dataDir: string,
  enableBunny: boolean,
  profile: TinyBunnyRuntimeProfile,
  options: {
    readonly defaultTaskAgent?: string;
    readonly enablePtc?: boolean;
    readonly configTransform?: (config: TinyBunnyRuntimeConfig) => TinyBunnyRuntimeConfig;
  } = {},
): TinyBunnyRuntimeConfig {
  const base = getDefaultLocalRuntimeConfig() as TinyBunnyRuntimeConfig;
  const projected: TinyBunnyRuntimeConfig = {
    ...base,
    dataDir,
    bunny: {
      ...base.bunny,
      enabled: enableBunny,
      ...(options.defaultTaskAgent ? { defaultTaskAgent: options.defaultTaskAgent } : {}),
    },
    ...(options.enablePtc !== undefined && base.beta
      ? {
          beta: {
            ...base.beta,
            ptc: options.enablePtc,
          },
        }
      : {}),
    ...(profile === 'cli'
      ? {
          memory: {
            ...base.memory,
            enabled: false,
          },
        }
      : {}),
  };
  const transformed = options.configTransform ? options.configTransform(projected) : projected;
  return {
    ...transformed,
    dataDir,
  };
}

function buildCatalogEntriesFromInputs(
  explicitPlugins: readonly CapabilityCatalogPluginEntry[] | undefined,
  miniApps: readonly MiniAppDetailDescriptor[] | undefined,
): readonly CapabilityCatalogPluginEntry[] {
  const byId = new Map<string, CapabilityCatalogPluginEntry>();
  for (const app of miniApps ?? []) {
    const id = app.pluginId.trim();
    if (!id) continue;
    byId.set(id.toLowerCase(), {
      id,
      ...(app.displayName ? { name: app.displayName } : {}),
      summary: app.description?.trim() || `MiniApp "${app.displayName ?? id}".`,
      ...(app.mcpServers !== undefined ? { mcpServers: app.mcpServers } : {}),
      kind: 'miniapp',
    });
  }
  for (const entry of explicitPlugins ?? []) {
    const id = entry.id.trim();
    if (!id) continue;
    byId.set(id.toLowerCase(), entry);
  }
  return [...byId.values()];
}

/**
 * Aligns catalog entries with the actual MCP server names resolved/frozen onto each synced
 * `app-<pluginId>` detail agent so Bunny's catalog never disagrees with the detail agent snapshot.
 */
function alignCatalogEntriesWithSyncedAppDetails(
  baseEntries: readonly CapabilityCatalogPluginEntry[],
  syncedApps: SyncAppDetailAgentsResult['synced'],
): readonly CapabilityCatalogPluginEntry[] {
  const byId = new Map<string, CapabilityCatalogPluginEntry>();
  for (const entry of baseEntries) {
    const id = entry.id.trim();
    if (!id) continue;
    byId.set(id.toLowerCase(), entry);
  }
  for (const synced of syncedApps) {
    const key = synced.pluginId.trim().toLowerCase();
    if (!key) continue;
    const resolvedMcp = synced.mcpServers ?? [...synced.ownMcpServers, ...synced.extraMcpServers];
    const existing = byId.get(key);
    if (existing) {
      byId.set(key, {
        ...existing,
        mcpServers: [...resolvedMcp],
        ...(existing.kind === 'miniapp' || existing.kind === undefined
          ? { kind: 'miniapp' as const, detailAgentName: synced.name }
          : {}),
      });
    } else {
      byId.set(key, {
        id: synced.pluginId,
        name: synced.displayName,
        summary: `MiniApp detail capability for ${synced.pluginId}.`,
        mcpServers: [...resolvedMcp],
        kind: 'miniapp',
        detailAgentName: synced.name,
      });
    }
  }
  return [...byId.values()];
}

/**
 * Creates a process-local Tiny Bunny Runtime V2 host with:
 * - strictly isolated `MINIMAX_DATA_DIR` (never touching `~/.minimax`);
 * - zero telemetry (`MCODE_DISABLE_TELEMETRY=1`, `DO_NOT_TRACK=1`, noop telemetry & metrics);
 * - selectable `'desktop'` (`runtimeOwnerKind: 'electron'`) or `'cli'` (`capabilityProfile: 'cli'`) profile.
 */
export async function createTinyBunnyRuntimeHost(
  options: TinyBunnyRuntimeHostOptions = {},
): Promise<TinyBunnyRuntimeHost> {
  const profile: TinyBunnyRuntimeProfile = options.profile ?? 'desktop';
  const dataDir = resolveIsolatedDataDir(options.dataDir, options.runId);
  const enableBunny = options.enableBunny !== false;
  const enableCapabilityTiers = options.enableCapabilityTiers === true;
  const effectiveDefaultTaskAgent =
    options.defaultTaskAgent?.trim() ||
    (enableCapabilityTiers ? TINY_BUNNY_ROLE_AGENT_NAMES.workerLite : undefined);
  const injectGlobalCatalog =
    options.injectCapabilityCatalogToGlobalInstructions ?? enableCapabilityTiers;

  enforceZeroTelemetryEnvironment();
  applyIsolatedDataDirEnvironment(dataDir);
  mkdirSync(dataDir, { recursive: true });
  resetDefaultLocalRuntimeConfig();

  const initialCatalogEntries = buildCatalogEntriesFromInputs(
    options.capabilityCatalogPlugins,
    options.miniApps,
  );
  const catalogRenderOptions: RenderCapabilityCatalogOptions = {
    ...(effectiveDefaultTaskAgent ? { defaultTaskAgent: effectiveDefaultTaskAgent } : {}),
    ...options.capabilityCatalogOptions,
  };
  const initialCatalogText = enableCapabilityTiers
    ? renderCapabilityCatalog(initialCatalogEntries, catalogRenderOptions)
    : undefined;

  const effectiveSystemPromptOverrides =
    initialCatalogText !== undefined
      ? buildBunnySystemPromptOverrides(initialCatalogText, options.systemPromptOverrides)
      : options.systemPromptOverrides;

  let globalInstructionsPath: string | undefined;
  if (injectGlobalCatalog && initialCatalogText !== undefined) {
    globalInstructionsPath = syncBunnyGlobalInstructionsCatalog(
      dataDir,
      initialCatalogText,
    ).filePath;
  }

  const runtimeOwnerKind: 'electron' | 'tui' = profile === 'cli' ? 'tui' : 'electron';
  const capabilityProfile: 'cli' | undefined = profile === 'cli' ? 'cli' : undefined;

  const hostOptions: CreateLocalRuntimeHostOptions = {
    dataDir,
    runtimeOwnerKind,
    ...(capabilityProfile ? { capabilityProfile } : {}),
    runtimeMode: 'clean',
    legacyOpencodeEnabled: false,
    enableLiveMcp: options.enableLiveMcp !== false,
    appVersion: options.appVersion ?? '0.1.0-m0',
    ...(options.defaultWorkspaceDir ? { defaultWorkspaceDir: options.defaultWorkspaceDir } : {}),
    ...(options.miniAppSurface ? { miniAppSurface: options.miniAppSurface } : {}),
    ...(effectiveSystemPromptOverrides
      ? { systemPromptOverrides: effectiveSystemPromptOverrides }
      : {}),
    ...(effectiveDefaultTaskAgent
      ? { bunnyDefaultTaskAgent: effectiveDefaultTaskAgent }
      : {}),
    isContextWindowUsageEnabled: () => true,
    telemetry: NOOP_TELEMETRY,
    metricsReporter: NOOP_METRICS_REPORTER,
    configGetter: () =>
      buildRuntimeConfig(dataDir, enableBunny, profile, {
        ...(effectiveDefaultTaskAgent ? { defaultTaskAgent: effectiveDefaultTaskAgent } : {}),
        ...(options.enablePtc !== undefined ? { enablePtc: options.enablePtc } : {}),
        ...(options.configTransform ? { configTransform: options.configTransform } : {}),
      }),
    capabilities:
      profile === 'cli'
        ? {
            cliEmbedded: true,
            electronHost: false,
          }
        : {
            electronHost: true,
            cliEmbedded: false,
          },
  };

  const host = await createLocalRuntimeHostV2(hostOptions);

  try {
    await host.ready;
    if (!host.cliService) {
      throw new Error('Tiny Bunny local-runtime-v2 host did not expose CliService.');
    }
    await host.apiHost.ensureBuiltinAgents();

    const registryHandle = { dataDir, host };
    let currentCatalogEntries: readonly CapabilityCatalogPluginEntry[] = initialCatalogEntries;
    let currentRoles: EnsureCapabilityRoleAgentsResult | undefined;
    let currentAppDetails: SyncAppDetailAgentsResult | undefined;
    let currentCatalogText: string | undefined = initialCatalogText;
    let currentGlobalInstructionsPath: string | undefined = globalInstructionsPath;

    if (enableCapabilityTiers) {
      currentRoles = await ensureCapabilityRoleAgents(registryHandle, {
        models: options.models,
        defaultWorkspaceDir: options.defaultWorkspaceDir,
      });
      currentAppDetails = await syncAppDetailAgents(registryHandle, {
        ...(options.miniApps !== undefined ? { miniApps: options.miniApps } : {}),
        ...(options.models?.worker ? { workerModel: options.models.worker } : {}),
        ...(options.models?.appDetailOverrides
          ? { modelOverrides: options.models.appDetailOverrides }
          : {}),
        ...(options.defaultWorkspaceDir ? { defaultWorkspaceDir: options.defaultWorkspaceDir } : {}),
      });

      currentCatalogEntries = alignCatalogEntriesWithSyncedAppDetails(
        initialCatalogEntries,
        currentAppDetails.synced,
      );

      currentCatalogText = renderCapabilityCatalog(currentCatalogEntries, catalogRenderOptions);
      if (injectGlobalCatalog) {
        currentGlobalInstructionsPath = syncBunnyGlobalInstructionsCatalog(
          dataDir,
          currentCatalogText,
        ).filePath;
      }
    }

    const buildCapabilityTiersSnapshot = (): TinyBunnyCapabilityTiersState | undefined => {
      if (!enableCapabilityTiers || !currentRoles || !currentAppDetails) return undefined;
      return {
        roles: currentRoles,
        appDetails: currentAppDetails,
        catalogText: currentCatalogText ?? '',
        defaultTaskAgent: effectiveDefaultTaskAgent ?? TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
        ...(currentGlobalInstructionsPath
          ? { globalInstructionsPath: currentGlobalInstructionsPath }
          : {}),
      };
    };

    let closed = false;
    let closingPromise: Promise<void> | undefined;
    return {
      host,
      cliService: host.cliService,
      dataDir,
      profile,
      runtimeOwnerKind,
      capabilityProfile,
      telemetryDisabled: true,
      get capabilityTiers(): TinyBunnyCapabilityTiersState | undefined {
        return buildCapabilityTiersSnapshot();
      },
      syncCapabilityCatalog: async (entries, overrideCatalogOptions) => {
        if (entries !== undefined) {
          currentCatalogEntries = entries;
        }
        const text = renderCapabilityCatalog(currentCatalogEntries, {
          ...catalogRenderOptions,
          ...overrideCatalogOptions,
        });
        currentCatalogText = text;
        if (injectGlobalCatalog) {
          currentGlobalInstructionsPath = syncBunnyGlobalInstructionsCatalog(dataDir, text).filePath;
        }
        return text;
      },
      syncAppDetails: async (syncOptions = {}) => {
        const nextAppDetails = await syncAppDetailAgents(registryHandle, {
          ...(options.models?.worker ? { workerModel: options.models.worker } : {}),
          ...(options.models?.appDetailOverrides
            ? { modelOverrides: options.models.appDetailOverrides }
            : {}),
          ...(options.defaultWorkspaceDir
            ? { defaultWorkspaceDir: options.defaultWorkspaceDir }
            : {}),
          ...syncOptions,
        });
        currentAppDetails = nextAppDetails;
        currentCatalogEntries = alignCatalogEntriesWithSyncedAppDetails(
          currentCatalogEntries,
          nextAppDetails.synced,
        );
        return nextAppDetails;
      },
      close: async () => {
        if (closed) return;
        if (!closingPromise) {
          closingPromise = host.apiHost
            .close()
            .then(() => {
              closed = true;
            })
            .finally(() => {
              closingPromise = undefined;
            });
        }
        await closingPromise;
      },
    };
  } catch (error) {
    try {
      await host.apiHost.close();
    } catch (cleanupError) {
      const startupSummary = error instanceof Error ? error.message : String(error);
      const cleanupSummary =
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      throw new AggregateError(
        [error, cleanupError],
        `Tiny Bunny runtime host startup failed (${startupSummary}); cleanup also failed (${cleanupSummary}).`,
      );
    }
    throw error;
  }
}
