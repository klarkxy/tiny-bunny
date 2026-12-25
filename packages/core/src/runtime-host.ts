import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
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

function normalizePathForComparison(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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
 * or the primary `H:\Code\tiny-bunny` repository directory.
 */
export function assertSafeIsolatedDataDir(dataDir: string): string {
  const trimmed = dataDir.trim();
  if (!trimmed) {
    throw new Error('Tiny Bunny requires a non-empty isolated MINIMAX_DATA_DIR.');
  }
  const resolved = path.resolve(trimmed);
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

/**
 * Resolves the isolated MINIMAX_DATA_DIR for Tiny Bunny headless or desktop runs.
 */
export function resolveIsolatedDataDir(explicitDataDir?: string, runId?: string): string {
  const candidate =
    explicitDataDir?.trim() ||
    process.env.TINY_BUNNY_DATA_DIR?.trim() ||
    process.env.MINIMAX_DATA_DIR?.trim();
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
        closed = true;
        await host.apiHost.close();
      },
    };
  } catch (error) {
    try {
      await host.apiHost.close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Tiny Bunny runtime host startup cleanup failed.',
      );
    }
    throw error;
  }
}
