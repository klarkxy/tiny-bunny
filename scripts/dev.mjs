// Local desktop dev launcher: builds Core + Electron once, serves the Renderer through the Vite
// dev server (HMR), then launches the Electron Shell pointed at it via TINY_BUNNY_RENDERER_URL.
//
// Usage:
//   pnpm run dev                  # build core + electron, start vite, launch electron
//   pnpm run dev -- --skip-build  # reuse existing dist/core + dist/electron
//   pnpm run dev -- --port 5180   # custom renderer dev-server port (loopback only)
//
// Data directory: honours TINY_BUNNY_DATA_DIR when set; otherwise the Shell's unpackaged fallback
// is used (H:\Temp\tiny-bunny-dev\desktop on hosts with an H: drive, else <userData>/core-data).
// Core / Electron source changes require restarting this script; Renderer changes hot-reload.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(root, 'package.json'));
const rendererDir = path.join(root, 'packages/renderer');

const argv = process.argv.slice(2);
const skipBuild = argv.includes('--skip-build');
const portFlagIndex = argv.indexOf('--port');
const port =
  portFlagIndex >= 0 ? Number(argv[portFlagIndex + 1]) : Number(5173);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  console.error(`[dev] Invalid --port value: ${argv[portFlagIndex + 1]}`);
  process.exit(1);
}
const rendererUrl = `http://127.0.0.1:${port}/`;

function fail(message) {
  console.error(`[dev] ${message}`);
  process.exit(1);
}

// --- Preflight -------------------------------------------------------------------------------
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
  electronBinary = require('electron');
} catch {
  fail(
    'Electron is not installed. Run `pnpm install --frozen-lockfile` first.',
  );
}
if (typeof electronBinary !== 'string' || electronBinary.length === 0) {
  fail('Resolved `electron` package did not return an executable path.');
}

// nodeLinker is `hoisted`, so Vite may live in the workspace root node_modules.
const viteBin =
  [
    path.join(rendererDir, 'node_modules/vite/bin/vite.js'),
    path.join(root, 'node_modules/vite/bin/vite.js'),
  ].find((candidate) => existsSync(candidate)) ??
  path.join(root, 'node_modules/vite/bin/vite.js');
if (!existsSync(viteBin)) {
  fail(
    `Vite not found at ${path.relative(root, viteBin)}. Run \`pnpm install --frozen-lockfile\` first.`,
  );
}

// --- Build Core + Electron (Renderer is served by Vite) --------------------------------------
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
    if (result.status !== 0) fail(`${script} failed (exit ${result.status}).`);
  }
} else if (
  !existsSync(path.join(root, 'dist/core/index.js')) ||
  !existsSync(path.join(root, 'dist/electron/main.js'))
) {
  fail('--skip-build requested but dist/core or dist/electron is missing.');
}

// --- Child process management ----------------------------------------------------------------
const children = new Set();
let shuttingDown = false;

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    spawnSync(
      path.join(systemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'],
      { stdio: 'ignore', windowsHide: true },
    );
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // Already exited.
    }
  }
}

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) killTree(child);
  process.exit(code);
}

process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));

// --- Vite dev server -------------------------------------------------------------------------
console.log(`[dev] starting renderer dev server at ${rendererUrl}`);
const vite = spawn(
  process.execPath,
  [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
  { cwd: rendererDir, stdio: 'inherit', env: process.env },
);
children.add(vite);
vite.once('exit', (code) => {
  children.delete(vite);
  if (!shuttingDown) {
    console.error(`[dev] vite exited (code ${code}); stopping.`);
    shutdown(code ?? 1);
  }
});

async function waitForRenderer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shuttingDown) return false;
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

if (!(await waitForRenderer(rendererUrl, 60_000))) {
  console.error(`[dev] renderer dev server did not respond at ${rendererUrl}.`);
  shutdown(1);
}

// --- Electron Shell --------------------------------------------------------------------------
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
  },
);
children.add(electron);
electron.once('error', (error) => {
  console.error(`[dev] failed to launch Electron: ${error.message}`);
  shutdown(1);
});
electron.once('exit', (code) => {
  children.delete(electron);
  console.log(
    `[dev] Electron exited (code ${code}); stopping renderer dev server.`,
  );
  shutdown(code ?? 0);
});
