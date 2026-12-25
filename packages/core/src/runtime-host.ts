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

export type TinyBunnyRuntimeProfile = 'desktop' | 'cli';

export type TinyBunnyRuntimeConfig = LocalRuntimeConfig & {
  bunny?: {
    enabled?: boolean;
    helperAgents?: boolean;
    verdictGate?: boolean;
    memory?: {
      enabled?: boolean;
    };
  };
};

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
  configTransform?: (config: TinyBunnyRuntimeConfig) => TinyBunnyRuntimeConfig,
): TinyBunnyRuntimeConfig {
  const base = getDefaultLocalRuntimeConfig() as TinyBunnyRuntimeConfig;
  const projected: TinyBunnyRuntimeConfig = {
    ...base,
    dataDir,
    bunny: {
      ...base.bunny,
      enabled: enableBunny,
    },
    ...(profile === 'cli'
      ? {
          memory: {
            ...base.memory,
            enabled: false,
          },
        }
      : {}),
  };
  const transformed = configTransform ? configTransform(projected) : projected;
  return {
    ...transformed,
    dataDir,
  };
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

  enforceZeroTelemetryEnvironment();
  applyIsolatedDataDirEnvironment(dataDir);
  mkdirSync(dataDir, { recursive: true });
  resetDefaultLocalRuntimeConfig();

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
    isContextWindowUsageEnabled: () => true,
    telemetry: NOOP_TELEMETRY,
    metricsReporter: NOOP_METRICS_REPORTER,
    configGetter: () =>
      buildRuntimeConfig(dataDir, enableBunny, profile, options.configTransform),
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
