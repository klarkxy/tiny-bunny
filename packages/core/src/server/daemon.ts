import {
  enforceZeroTelemetryEnvironment,
  resolveIsolatedDataDir,
} from '../data-dir.js';
import type { CoreRuntimeMode } from './core-state.js';
import { type RunningCoreServer, startCoreServer } from './http-server.js';

export interface CoreDaemonCliOptions {
  readonly dataDir?: string;
  readonly host: string;
  readonly port: number;
  readonly runtimeMode: CoreRuntimeMode;
  readonly help: boolean;
}

function requireOptionValue(flag: string, value: string | undefined): string {
  if (value === undefined || value.trim() === '' || value.startsWith('--')) {
    throw new Error(`Option ${flag} requires a non-empty value.`);
  }
  return value;
}

function parsePort(raw: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`Invalid port value: ${raw}`);
  }
  return num;
}

const BLOCKED_PROD_CORE_ENV_FRAGMENTS = [
  'OFFLINE',
  'TEST',
  'MOCK',
  'SIMULAT',
  'VERIFY',
] as const;

function scrubProductionCoreProcessEnv(
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (!upper.startsWith('TINY_BUNNY_')) continue;
    if (
      BLOCKED_PROD_CORE_ENV_FRAGMENTS.some((fragment) =>
        upper.includes(fragment),
      )
    ) {
      delete env[key];
    }
  }
}

export function parseCoreDaemonArgs(
  argv: readonly string[],
): CoreDaemonCliOptions {
  let dataDir: string | undefined;
  let host = '127.0.0.1';
  let port = 0;
  let runtimeMode: CoreRuntimeMode = 'auto';
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--data-dir') {
      dataDir = requireOptionValue('--data-dir', argv[++i]);
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = requireOptionValue(
        '--data-dir',
        arg.slice('--data-dir='.length),
      );
    } else if (arg === '--host') {
      host = requireOptionValue('--host', argv[++i]);
    } else if (arg.startsWith('--host=')) {
      host = requireOptionValue('--host', arg.slice('--host='.length));
    } else if (arg === '--port') {
      port = parsePort(requireOptionValue('--port', argv[++i]));
    } else if (arg.startsWith('--port=')) {
      port = parsePort(
        requireOptionValue('--port', arg.slice('--port='.length)),
      );
    } else if (arg === '--offline') {
      if (
        !(
          typeof __TINY_BUNNY_CORE_VERIFY_BUILD__ === 'undefined' ||
          __TINY_BUNNY_CORE_VERIFY_BUILD__
        )
      ) {
        throw new Error(
          'Option --offline is only supported in the verification core daemon build.',
        );
      }
      runtimeMode = 'offline';
    } else if (arg === '--runtime' || arg === '--live') {
      runtimeMode = 'live';
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      throw new Error(`Unknown core-daemon argument: ${arg}`);
    }
  }

  return { dataDir, host, port, runtimeMode, help };
}

function printUsage(): void {
  const isVerifyCore =
    typeof __TINY_BUNNY_CORE_VERIFY_BUILD__ === 'undefined' ||
    __TINY_BUNNY_CORE_VERIFY_BUILD__;
  console.log(
    [
      'Tiny Bunny Core Daemon (HTTP + SSE Sidecar)',
      '',
      'Usage:',
      isVerifyCore
        ? '  node scripts/run-electron-node.mjs dist/core/core-daemon-verify.js [--data-dir <dir>] [--port <0|port>] [--offline|--live]'
        : '  node scripts/run-electron-node.mjs dist/core/core-daemon.js [--data-dir <dir>] [--port <0|port>] [--live]',
      '',
      'Notes:',
      '  - Listens on 127.0.0.1:0 by default and writes <dataDir>/ipc.json atomically.',
      '  - Never prints ownerToken to stdout/stderr.',
      '  - Refuses ~/.minimax and enforces zero telemetry.',
    ].join('\n'),
  );
}

export async function runCoreDaemon(
  argv: readonly string[] = process.argv.slice(2),
): Promise<RunningCoreServer | undefined> {
  const options = parseCoreDaemonArgs(argv);
  if (options.help) {
    printUsage();
    return undefined;
  }

  if (
    !(
      typeof __TINY_BUNNY_CORE_VERIFY_BUILD__ === 'undefined' ||
      __TINY_BUNNY_CORE_VERIFY_BUILD__
    )
  ) {
    scrubProductionCoreProcessEnv(process.env);
  }
  enforceZeroTelemetryEnvironment();
  const dataDir = resolveIsolatedDataDir(options.dataDir);

  let running: RunningCoreServer | undefined;
  let shuttingDown = false;
  let signalsCleaned = false;

  const onSigInt = () => {
    void shutdown('SIGINT');
  };
  const onSigTerm = () => {
    void shutdown('SIGTERM');
  };
  const cleanupSignals = () => {
    if (signalsCleaned) return;
    signalsCleaned = true;
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  const shutdown = async (signalLabel: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[tiny-bunny-core] shutting down (${signalLabel})...`);
    try {
      await running?.close();
    } catch (error) {
      console.error('[tiny-bunny-core] error during shutdown:', error);
      process.exitCode = 1;
    } finally {
      cleanupSignals();
    }
  };

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    running = await startCoreServer({
      dataDir,
      host: options.host,
      port: options.port,
      runtimeMode: options.runtimeMode,
      onShutdownRequested: () => {
        shuttingDown = true;
        console.log('[tiny-bunny-core] shutdown requested via /v1/shutdown');
      },
      onClosed: cleanupSignals,
    });
    if (shuttingDown) {
      await running.close();
      return undefined;
    }
  } catch (error) {
    cleanupSignals();
    throw error;
  }

  const originalClose = running.close.bind(running);

  // Never log ownerToken.
  console.log(
    `[tiny-bunny-core] ready origin=${running.origin} pid=${running.descriptor.pid} ` +
      `dataDir=${running.engine.dataDir} mode=${running.engine.isLiveRuntimeActive ? 'live' : 'offline'}`,
  );

  return {
    ...running,
    close: async () => {
      try {
        await originalClose();
      } finally {
        cleanupSignals();
      }
    },
  };
}
