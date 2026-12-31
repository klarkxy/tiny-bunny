// Local desktop dev launcher: builds Core + Electron once, serves the Renderer through the Vite
// dev server (HMR), then launches the Electron Shell pointed at it via TINY_BUNNY_RENDERER_URL.
//
// Usage:
//   pnpm run dev                  # build core + electron, start vite, launch electron
//   pnpm run dev -- --skip-build  # reuse existing dist/core + dist/electron artifacts
//   pnpm run dev -- --port 5180   # custom renderer dev-server port (loopback only, 1..65535)
//   pnpm run dev -- --port=5180   # equivalent --port=<n> form
//
// Data directory: honours TINY_BUNNY_DATA_DIR when set; otherwise falls back to the Electron
// Shell's unpackaged dev default (see packages/electron/src/shell-runtime.ts).
//
// Process & Core daemon lifecycle:
// - Quitting Electron normally lets the Shell gracefully stop any Core daemon it started.
// - Stopping this launcher via SIGINT/SIGTERM/SIGHUP terminates the Vite and Electron process
//   trees (on Windows via taskkill /T /F; on POSIX via process-group SIGTERM, waiting until
//   both tracked children and their process groups drain, then escalating to SIGKILL — covering
//   any Core daemon spawned inside Electron's process group).
// - Any pre-existing Core daemon that Electron attached to (H5 daemon reuse mode) is not owned
//   by this launcher and continues running in the background.
//
// Core / Electron source changes require restarting this script; Renderer changes hot-reload.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveElectronBinary } from './lib/electron-binary.mjs';

export const DEFAULT_PORT = 5173;
export const REQUIRED_SKIP_BUILD_ARTIFACTS = [
  'dist/core/core-daemon.js',
  'dist/electron/main.js',
  'dist/electron/preload.cjs',
  'dist/electron/miniapp-preload.cjs',
];

export const USAGE_TEXT = [
  'Usage: pnpm run dev [-- [options]]',
  '',
  'Options:',
  '  --skip-build          Reuse existing dist/core and dist/electron bundles',
  '  --port <n>            Loopback Vite dev-server port (1..65535, default: 5173)',
  '  --port=<n>            Same as --port <n>',
  '  -h, --help            Show this usage message',
].join('\n');

const root = fileURLToPath(new URL('../', import.meta.url));
const rendererDir = path.join(root, 'packages/renderer');

function parsePortValue(rawValue) {
  if (typeof rawValue !== 'string' || !/^[1-9]\d*$/.test(rawValue)) {
    throw new Error(
      `Invalid --port value: ${JSON.stringify(rawValue ?? '')} (expected integer 1..65535).`,
    );
  }
  const port = Number(rawValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid --port value: ${rawValue} (expected integer 1..65535).`,
    );
  }
  return port;
}

export function parseDevArgs(argv) {
  let port = DEFAULT_PORT;
  let seenPort = false;
  let skipBuild = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-build') {
      if (skipBuild) {
        throw new Error('Duplicate argument: --skip-build');
      }
      skipBuild = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      if (help) {
        throw new Error('Duplicate argument: --help');
      }
      help = true;
      continue;
    }
    if (arg === '--port') {
      if (seenPort) {
        throw new Error('Duplicate argument: --port');
      }
      if (i + 1 >= argv.length) {
        throw new Error(
          'Missing value for --port (expected integer 1..65535).',
        );
      }
      seenPort = true;
      i += 1;
      port = parsePortValue(argv[i]);
      continue;
    }
    if (arg.startsWith('--port=')) {
      if (seenPort) {
        throw new Error('Duplicate argument: --port');
      }
      seenPort = true;
      port = parsePortValue(arg.slice('--port='.length));
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { port, skipBuild, help };
}

export function findMissingSkipBuildArtifacts(repoRoot = root) {
  return REQUIRED_SKIP_BUILD_ARTIFACTS.filter(
    (relPath) => !existsSync(path.join(repoRoot, relPath)),
  );
}

export function resolveChildExitCode(code, signal) {
  if (typeof code === 'number') {
    return code;
  }
  if (typeof signal === 'string' && signal.length > 0) {
    const signalNumber = os.constants.signals[signal];
    if (typeof signalNumber === 'number') {
      return 128 + signalNumber;
    }
    return 1;
  }
  return 1;
}

export async function waitForRenderer(url, timeoutMs, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    retryDelayMs = 300,
    probeTimeoutMs = 2_000,
    isShuttingDown = () => false,
  } = options;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (isShuttingDown()) return false;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const perRequestTimeoutMs = Math.max(
      1,
      Math.min(probeTimeoutMs, remainingMs),
    );
    try {
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(perRequestTimeoutMs),
      });
      if (res?.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => undefined);
      }
      if (res?.ok) return true;
    } catch {
      // Not up yet or timed out; retry until deadline.
    }
    if (isShuttingDown()) return false;
    const sleepMs = Math.min(retryDelayMs, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }
  return false;
}

function isChildAlive(child) {
  return Boolean(child && child.exitCode === null && child.signalCode === null);
}

function isPosixProcessGroupAlive(pid, killProcess) {
  if (!pid) return false;
  try {
    killProcess(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function signalPosixProcessGroup(pid, signal, killProcess) {
  if (!pid) return false;
  try {
    killProcess(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function signalPosixChildTree(child, signal, killProcess) {
  if (child.pid && signalPosixProcessGroup(child.pid, signal, killProcess)) {
    return;
  }
  try {
    child.kill?.(signal);
  } catch {
    // Already exited.
  }
}

async function waitForChildrenExit(liveChildren, timeoutMs) {
  const pending = liveChildren.filter(isChildAlive);
  if (pending.length === 0 || timeoutMs <= 0) return;
  await new Promise((resolve) => {
    let remaining = pending.length;
    const listeners = [];
    const cleanup = () => {
      clearTimeout(timer);
      for (const [child, handler] of listeners) {
        child.off?.('exit', handler);
      }
      resolve();
    };
    const timer = setTimeout(cleanup, timeoutMs);
    for (const child of pending) {
      const onExit = () => {
        remaining -= 1;
        if (remaining <= 0) {
          cleanup();
        }
      };
      listeners.push([child, onExit]);
      child.once?.('exit', onExit);
    }
  });
}

async function waitForPosixGroupsToDrain(
  groupPids,
  timeoutMs,
  pollIntervalMs,
  killProcess,
) {
  if (groupPids.length === 0 || timeoutMs <= 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const anyAlive = groupPids.some((pid) =>
      isPosixProcessGroupAlive(pid, killProcess),
    );
    if (!anyAlive) return;
    const sleepMs = Math.min(
      pollIntervalMs,
      Math.max(0, deadline - Date.now()),
    );
    if (sleepMs <= 0) break;
    // Keep the event loop ref'd while awaiting shutdown drain so Node never exits early
    // before SIGKILL escalation and process.exit(code) run.
    await new Promise((resolve) => {
      setTimeout(resolve, sleepMs);
    });
  }
}

export async function terminateManagedChildren(children, options = {}) {
  const {
    platform = process.platform,
    gracefulTimeoutMs = 5_000,
    killTimeoutMs = 1_000,
    pollIntervalMs = 50,
    extraPosixGroupPids = [],
    systemRoot = process.env.SystemRoot ?? 'C:\\Windows',
    killProcess = process.kill,
    spawnSyncImpl = spawnSync,
  } = options;

  const liveChildren = [...children].filter(isChildAlive);

  if (platform === 'win32') {
    for (const child of liveChildren) {
      if (!child.pid) continue;
      spawnSyncImpl(
        path.join(systemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        { stdio: 'ignore', windowsHide: true },
      );
    }
    return;
  }

  const groupPidSet = new Set();
  for (const child of liveChildren) {
    if (child.pid) groupPidSet.add(child.pid);
  }
  for (const pid of extraPosixGroupPids) {
    if (Number.isInteger(pid) && pid > 0) groupPidSet.add(pid);
  }
  const groupPids = [...groupPidSet];
  if (liveChildren.length === 0 && groupPids.length === 0) return;

  const signaledPids = new Set();
  for (const child of liveChildren) {
    signalPosixChildTree(child, 'SIGTERM', killProcess);
    if (child.pid) signaledPids.add(child.pid);
  }
  for (const pid of groupPids) {
    if (!signaledPids.has(pid)) {
      signalPosixProcessGroup(pid, 'SIGTERM', killProcess);
    }
  }

  const gracefulDeadline = Date.now() + gracefulTimeoutMs;
  await waitForChildrenExit(liveChildren, gracefulTimeoutMs);
  await waitForPosixGroupsToDrain(
    groupPids,
    Math.max(0, gracefulDeadline - Date.now()),
    pollIntervalMs,
    killProcess,
  );

  const stubbornChildren = liveChildren.filter(isChildAlive);
  const stubbornGroupPids = groupPids.filter((pid) =>
    isPosixProcessGroupAlive(pid, killProcess),
  );
  if (stubbornChildren.length === 0 && stubbornGroupPids.length === 0) return;

  const killedPids = new Set();
  for (const child of stubbornChildren) {
    signalPosixChildTree(child, 'SIGKILL', killProcess);
    if (child.pid) killedPids.add(child.pid);
  }
  for (const pid of stubbornGroupPids) {
    if (!killedPids.has(pid)) {
      signalPosixProcessGroup(pid, 'SIGKILL', killProcess);
    }
  }

  const killDeadline = Date.now() + killTimeoutMs;
  await waitForChildrenExit(stubbornChildren, killTimeoutMs);
  await waitForPosixGroupsToDrain(
    stubbornGroupPids,
    Math.max(0, killDeadline - Date.now()),
    pollIntervalMs,
    killProcess,
  );
}

function terminateChildrenSync(children) {
  const liveChildren = [...children].filter(isChildAlive);
  if (liveChildren.length === 0) return;
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    for (const child of liveChildren) {
      if (!child.pid) continue;
      try {
        spawnSync(
          path.join(systemRoot, 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'],
          { stdio: 'ignore', windowsHide: true },
        );
      } catch {
        // Best-effort cleanup during synchronous exit.
      }
    }
    return;
  }
  for (const child of liveChildren) {
    signalPosixChildTree(child, 'SIGTERM', process.kill);
  }
}

function fail(message) {
  console.error(`[dev] ${message}`);
  process.exit(1);
}

function isDirectEntrypoint(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const resolveCanonical = (filePath) => {
    const resolved = path.resolve(filePath);
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  const selfPath = resolveCanonical(fileURLToPath(metaUrl));
  const entryPath = resolveCanonical(argv1);
  if (process.platform === 'win32') {
    return selfPath.toLowerCase() === entryPath.toLowerCase();
  }
  return selfPath === entryPath;
}

async function main() {
  let parsedArgs;
  try {
    parsedArgs = parseDevArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `[dev] ${error instanceof Error ? error.message : String(error)}`,
    );
    console.error(USAGE_TEXT);
    process.exit(1);
  }

  if (parsedArgs.help) {
    console.log(USAGE_TEXT);
    process.exit(0);
  }

  const { port, skipBuild } = parsedArgs;
  const rendererUrl = `http://127.0.0.1:${port}/`;

  // --- Preflight -----------------------------------------------------------------------------
  if (process.env.ELECTRON_RUN_AS_NODE) {
    console.warn(
      '[dev] ELECTRON_RUN_AS_NODE is set in your shell; it will be removed for the GUI Shell process.',
    );
  }
  if (!existsSync(path.join(root, 'vendor/minimax-code/package.json'))) {
    fail(
      'vendor/minimax-code is not initialised. Run `pnpm run sync:upstream` and `pnpm install --frozen-lockfile` first.',
    );
  }

  let electronBinary;
  try {
    electronBinary = resolveElectronBinary(root);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  // nodeLinker is `hoisted`, so Vite may live in the workspace root node_modules.
  const viteBin =
    [
      path.join(rendererDir, 'node_modules/vite/bin/vite.js'),
      path.join(root, 'node_modules/vite/bin/vite.js'),
    ].find((candidate) => existsSync(candidate)) ??
    path.join(rendererDir, 'node_modules/vite/bin/vite.js');
  if (!existsSync(viteBin)) {
    fail(
      `Vite not found at ${path.relative(root, viteBin)}. Run \`pnpm install --frozen-lockfile\` first.`,
    );
  }

  // --- Build Core + Electron (Renderer is served by Vite) ------------------------------------
  if (!skipBuild) {
    for (const script of [
      'scripts/build-core.mjs',
      'scripts/build-electron.mjs',
    ]) {
      console.log(`[dev] node ${script}`);
      const result = spawnSync(process.execPath, [path.join(root, script)], {
        cwd: root,
        stdio: 'inherit',
      });
      if (result.error) {
        fail(`${script} failed to start: ${result.error.message}`);
      }
      if (result.signal) {
        console.error(`[dev] ${script} terminated by signal ${result.signal}.`);
        process.exit(resolveChildExitCode(null, result.signal));
      }
      if (result.status !== 0) {
        fail(`${script} failed (exit ${result.status}).`);
      }
    }
  } else {
    const missingArtifacts = findMissingSkipBuildArtifacts(root);
    if (missingArtifacts.length > 0) {
      fail(
        `--skip-build requested but required build artifacts are missing: ${missingArtifacts.join(', ')}. Run without --skip-build (or run \`pnpm run build:core && pnpm run build:electron\`) first.`,
      );
    }
  }

  // --- Child process management --------------------------------------------------------------
  const children = new Set();
  const activePosixGroupPids = new Set();
  const usePosixProcessGroup = process.platform !== 'win32';
  let shuttingDown = false;
  let forceKilling = false;

  async function shutdown(code, { extraPosixGroupPids = [] } = {}) {
    for (const pid of extraPosixGroupPids) {
      if (Number.isInteger(pid) && pid > 0) activePosixGroupPids.add(pid);
    }
    if (shuttingDown) {
      if (!forceKilling && usePosixProcessGroup) {
        forceKilling = true;
        for (const child of children) {
          if (isChildAlive(child)) {
            signalPosixChildTree(child, 'SIGKILL', process.kill);
          }
        }
        for (const pid of activePosixGroupPids) {
          signalPosixProcessGroup(pid, 'SIGKILL', process.kill);
        }
      }
      return;
    }
    shuttingDown = true;
    await terminateManagedChildren(children, {
      extraPosixGroupPids: [...activePosixGroupPids],
    });
    process.exit(code);
  }

  process.on('SIGINT', () => {
    void shutdown(resolveChildExitCode(null, 'SIGINT'));
  });
  process.on('SIGTERM', () => {
    void shutdown(resolveChildExitCode(null, 'SIGTERM'));
  });
  if (usePosixProcessGroup) {
    process.on('SIGHUP', () => {
      void shutdown(resolveChildExitCode(null, 'SIGHUP'));
    });
  }
  process.on('exit', () => {
    terminateChildrenSync(children);
  });

  // --- Vite dev server -----------------------------------------------------------------------
  console.log(`[dev] starting renderer dev server at ${rendererUrl}`);
  const vite = spawn(
    process.execPath,
    [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: rendererDir,
      stdio: 'inherit',
      env: process.env,
      detached: usePosixProcessGroup,
    },
  );
  children.add(vite);
  vite.once('error', (error) => {
    children.delete(vite);
    if (!shuttingDown) {
      console.error(`[dev] failed to launch Vite: ${error.message}`);
      void shutdown(1);
    }
  });
  vite.once('exit', (code, signal) => {
    children.delete(vite);
    if (!shuttingDown) {
      const reason = signal ? `signal ${signal}` : `code ${code}`;
      console.error(`[dev] vite exited (${reason}); stopping.`);
      void shutdown(resolveChildExitCode(code, signal) || 1);
    }
  });

  const rendererReady = await waitForRenderer(rendererUrl, 60_000, {
    isShuttingDown: () => shuttingDown,
  });
  if (shuttingDown) return;
  if (!rendererReady) {
    console.error(
      `[dev] renderer dev server did not respond at ${rendererUrl}.`,
    );
    await shutdown(1);
    return;
  }

  // --- Electron Shell ------------------------------------------------------------------------
  const shellEnv = { ...process.env, TINY_BUNNY_RENDERER_URL: rendererUrl };
  delete shellEnv.ELECTRON_RUN_AS_NODE;

  console.log(
    `[dev] launching Electron Shell (data dir: ${process.env.TINY_BUNNY_DATA_DIR?.trim() || 'Shell dev fallback'})`,
  );
  const electron = spawn(
    electronBinary,
    [path.join(root, 'dist/electron/main.js')],
    {
      cwd: root,
      stdio: 'inherit',
      env: shellEnv,
      detached: usePosixProcessGroup,
    },
  );
  children.add(electron);
  electron.once('error', (error) => {
    children.delete(electron);
    if (!shuttingDown) {
      console.error(`[dev] failed to launch Electron: ${error.message}`);
      void shutdown(1);
    }
  });
  electron.once('exit', (code, signal) => {
    children.delete(electron);
    if (shuttingDown) return;
    const exitCode = resolveChildExitCode(code, signal);
    const reason = signal
      ? `signal ${signal} (exit code ${exitCode})`
      : `code ${code}`;
    console.log(
      `[dev] Electron exited (${reason}); stopping renderer dev server.`,
    );
    const extraPosixGroupPids = [];
    if (usePosixProcessGroup && exitCode !== 0 && electron.pid) {
      extraPosixGroupPids.push(electron.pid);
      console.log(
        '[dev] Cleaning up Electron process group for any Electron-owned Core daemon (pre-existing external Core daemons remain running in background).',
      );
    }
    void shutdown(exitCode, { extraPosixGroupPids });
  });
}

if (isDirectEntrypoint(import.meta.url)) {
  main().catch((error) => {
    console.error(
      `[dev] unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    process.exit(1);
  });
}
