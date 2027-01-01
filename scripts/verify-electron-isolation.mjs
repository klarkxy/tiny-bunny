import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const electronOutDir = path.join(root, 'dist/electron');
const coreOutDir = path.join(root, 'dist/core');
const prodMainPath = path.join(electronOutDir, 'main.js');
const prodMetafilePath = path.join(electronOutDir, 'metafile.json');
const prodCoreDaemonPath = path.join(coreOutDir, 'core-daemon.js');
const prodCoreMetafilePath = path.join(coreOutDir, 'metafile.json');
const require = createRequire(path.join(root, 'package.json'));

const cliArgs = new Set(process.argv.slice(2));
const staticOnly = cliArgs.has('--static-only');
const requireRuntime = cliArgs.has('--require-runtime');
if (staticOnly && requireRuntime) {
  console.error(
    'Invalid arguments: --static-only and --require-runtime are mutually exclusive.',
  );
  process.exit(2);
}

const FORBIDDEN_ELECTRON_BUNDLE_TOKENS = [
  '--verify-h5',
  '--verify-m3-shell',
  '--verify-m4-shell',
  'runVerifyH5',
  'runVerifyM3Shell',
  'runVerifyM4Shell',
  'runVerifyEntrypoint',
  'stageM3ShellSamples',
  'stageM4ShellSamples',
  'stageMiniAppSamples',
  'resolveMiniAppReferenceRoot',
  'TINY_BUNNY_OFFLINE_TEST_EXECUTOR',
  'TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR',
  'TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL',
  'TINY_BUNNY_MINIAPP_SAMPLES_DIR',
  'TINY_BUNNY_ALLOW_MULTI_INSTANCE',
  'TINY_BUNNY_CORE_ENTRY',
  'MiniMax-Code-MiniApps',
  'hello-miniapp',
  'timezone-guard',
  'repo-xray',
  'cq-viewer',
  'momo-collab',
  'shellConfirmState',
  'childEnvOverrides',
  'beforeCoreStart',
  'instantResize',
  'allowMultiInstance',
  'mock-data',
  'mockBoard',
  'mockCards',
  'mockShell',
  '__TINY_BUNNY_ELECTRON_VERIFY_BUILD__',
];

const FORBIDDEN_CORE_DAEMON_TOKENS = [
  'DeterministicOfflineMiniAppAgentExecutor',
  '[M4_TEST:DELAY:',
  '[M4_TEST:PERMISSION]',
  '[M4_TEST:QUESTION]',
  'core-daemon-verify',
  '__TINY_BUNNY_CORE_VERIFY_BUILD__',
];

const FORBIDDEN_INPUT_PATTERNS = [
  /packages\/electron\/src\/verify\//i,
  /shared-contract\/src\/mock-data/i,
  /[-/]verify\.ts$/i,
  /headless-smoke\.ts$/i,
];

const REQUIRED_ELECTRON_OUTPUTS = [
  {
    output: 'dist/electron/main.js',
    entryPoint: 'packages/electron/src/main.ts',
    requiredInputs: [
      'packages/electron/src/main.ts',
      'packages/electron/src/shell-runtime.ts',
      'packages/electron/src/env-guard.ts',
    ],
  },
  {
    output: 'dist/electron/preload.cjs',
    entryPoint: 'packages/electron/src/preload.ts',
    requiredInputs: ['packages/electron/src/preload.ts'],
  },
  {
    output: 'dist/electron/miniapp-preload.cjs',
    entryPoint: 'packages/electron/src/miniapp-preload.ts',
    requiredInputs: ['packages/electron/src/miniapp-preload.ts'],
  },
];

function normalizePath(p) {
  return String(p).replaceAll('\\', '/');
}

function checkStaticIsolation() {
  assert.ok(
    existsSync(electronOutDir),
    'Missing dist/electron directory. Run `pnpm run build:electron` first.',
  );
  for (const requiredFile of [
    'main.js',
    'preload.cjs',
    'miniapp-preload.cjs',
    'package.json',
    'metafile.json',
  ]) {
    assert.ok(
      existsSync(path.join(electronOutDir, requiredFile)),
      `Missing production Electron artifact: dist/electron/${requiredFile}`,
    );
  }

  // 1. dist/electron must contain ONLY production files, never verify bundles.
  const outFiles = readdirSync(electronOutDir);
  const allowedProdFiles = new Set([
    'main.js',
    'main.js.map',
    'preload.cjs',
    'preload.cjs.map',
    'miniapp-preload.cjs',
    'miniapp-preload.cjs.map',
    'package.json',
    'metafile.json',
  ]);
  const unexpectedFiles = outFiles.filter(
    (file) => !allowedProdFiles.has(file),
  );
  assert.deepEqual(
    unexpectedFiles,
    [],
    `Unexpected non-production files in dist/electron: ${unexpectedFiles.join(', ')}`,
  );

  // 2. Inspect esbuild production dependency graph (dist/electron/metafile.json) completely.
  const metafile = JSON.parse(readFileSync(prodMetafilePath, 'utf8'));
  assert.ok(
    metafile &&
      typeof metafile === 'object' &&
      metafile.inputs &&
      metafile.outputs,
    'dist/electron/metafile.json must contain inputs and outputs records.',
  );
  const inputPaths = Object.keys(metafile.inputs).map(normalizePath);
  const normalizedOutputs = new Map(
    Object.entries(metafile.outputs).map(([k, v]) => [normalizePath(k), v]),
  );

  for (const req of REQUIRED_ELECTRON_OUTPUTS) {
    const outRecord = normalizedOutputs.get(req.output);
    assert.ok(
      outRecord && typeof outRecord === 'object',
      `Production metafile missing required output record: ${req.output}`,
    );
    assert.equal(
      normalizePath(outRecord.entryPoint ?? ''),
      req.entryPoint,
      `Unexpected entryPoint for ${req.output}: ${outRecord.entryPoint}`,
    );
    const outInputs = Object.keys(outRecord.inputs ?? {}).map(normalizePath);
    assert.ok(
      outInputs.length > 0,
      `Production metafile output ${req.output} must list non-empty inputs.`,
    );
    for (const requiredInput of req.requiredInputs) {
      assert.ok(
        outInputs.includes(requiredInput),
        `Production metafile output ${req.output} missing required input: ${requiredInput}`,
      );
      assert.ok(
        inputPaths.includes(requiredInput),
        `Production metafile top-level inputs missing required input: ${requiredInput}`,
      );
    }
    const forbiddenOutInputs = outInputs.filter((inputPath) =>
      FORBIDDEN_INPUT_PATTERNS.some((pattern) => pattern.test(inputPath)),
    );
    assert.deepEqual(
      forbiddenOutInputs,
      [],
      `Production output ${req.output} pulled in forbidden inputs: ${forbiddenOutInputs.join(', ')}`,
    );
  }

  const forbiddenInputs = inputPaths.filter((inputPath) =>
    FORBIDDEN_INPUT_PATTERNS.some((pattern) => pattern.test(inputPath)),
  );
  assert.deepEqual(
    forbiddenInputs,
    [],
    `Production Electron dependency graph pulled in test/verify/mock inputs: ${forbiddenInputs.join(', ')}`,
  );

  const forbiddenOutputs = [...normalizedOutputs.keys()].filter(
    (outPath) =>
      !outPath.endsWith('.map') &&
      !/^dist\/electron\/(main\.js|preload\.cjs|miniapp-preload\.cjs)$/.test(
        outPath,
      ),
  );
  assert.deepEqual(
    forbiddenOutputs,
    [],
    `Unexpected outputs in production Electron metafile: ${forbiddenOutputs.join(', ')}`,
  );

  // 3. Verify scripts/build-electron.mjs does not map mock-data.
  const buildScriptText = readFileSync(
    path.join(root, 'scripts/build-electron.mjs'),
    'utf8',
  );
  assert.equal(
    buildScriptText.includes('@tiny-bunny/shared-contract/mock-data'),
    false,
    'scripts/build-electron.mjs must not resolve @tiny-bunny/shared-contract/mock-data.',
  );

  // 4. Inspect bundled Electron JS files for any forbidden test harness, flag, env var, or mock symbols.
  const bundleFiles = ['main.js', 'preload.cjs', 'miniapp-preload.cjs'];
  for (const fileName of bundleFiles) {
    const content = readFileSync(path.join(electronOutDir, fileName), 'utf8');
    const found = FORBIDDEN_ELECTRON_BUNDLE_TOKENS.filter((token) =>
      content.includes(token),
    );
    assert.deepEqual(
      found,
      [],
      `Production bundle dist/electron/${fileName} contains forbidden test/verify tokens: ${found.join(', ')}`,
    );
  }

  // 5. Inspect production Core daemon bundle (`dist/core/core-daemon.js`) and its metafile entry.
  assert.ok(
    existsSync(prodCoreDaemonPath) && existsSync(prodCoreMetafilePath),
    'Missing dist/core/core-daemon.js or dist/core/metafile.json. Run `pnpm run build:core` first.',
  );
  const coreMetafile = JSON.parse(readFileSync(prodCoreMetafilePath, 'utf8'));
  const coreOutputs = new Map(
    Object.entries(coreMetafile.outputs ?? {}).map(([k, v]) => [
      normalizePath(k),
      v,
    ]),
  );
  const coreDaemonOut = coreOutputs.get('dist/core/core-daemon.js');
  assert.ok(
    coreDaemonOut && typeof coreDaemonOut === 'object',
    'dist/core/metafile.json missing production dist/core/core-daemon.js record.',
  );
  assert.equal(
    normalizePath(coreDaemonOut.entryPoint ?? ''),
    'packages/core/src/core-daemon.ts',
    `Unexpected core-daemon entryPoint: ${coreDaemonOut.entryPoint}`,
  );
  const coreDaemonInputs = Object.keys(coreDaemonOut.inputs ?? {}).map(
    normalizePath,
  );
  assert.ok(
    coreDaemonInputs.includes('packages/core/src/core-daemon.ts') &&
      coreDaemonInputs.includes('packages/core/src/server/daemon.ts'),
    'dist/core/metafile.json core-daemon output must record core-daemon.ts and server/daemon.ts inputs.',
  );
  const forbiddenCoreInputs = coreDaemonInputs.filter((inputPath) =>
    /core-daemon-verify\.ts$|[-/]verify\.ts$|headless-smoke\.ts$/i.test(
      inputPath,
    ),
  );
  assert.deepEqual(
    forbiddenCoreInputs,
    [],
    `Production dist/core/core-daemon.js pulled in verification inputs: ${forbiddenCoreInputs.join(', ')}`,
  );
  assert.ok(
    Array.isArray(coreDaemonOut.imports),
    'dist/core/metafile.json core-daemon output must contain an imports array.',
  );
  const nonExternalCoreImports = coreDaemonOut.imports
    .filter((imp) => !imp.external)
    .map((imp) => normalizePath(imp.path ?? ''));
  assert.deepEqual(
    nonExternalCoreImports,
    [],
    `Production dist/core/core-daemon.js must be standalone without non-external local JS imports: ${nonExternalCoreImports.join(', ')}`,
  );

  const coreDaemonContent = readFileSync(prodCoreDaemonPath, 'utf8');
  const foundCoreTokens = FORBIDDEN_CORE_DAEMON_TOKENS.filter((token) =>
    coreDaemonContent.includes(token),
  );
  assert.deepEqual(
    foundCoreTokens,
    [],
    `Production dist/core/core-daemon.js contains forbidden offline test executor tokens: ${foundCoreTokens.join(', ')}`,
  );

  return {
    outputFiles: outFiles.sort(),
    sourceInputCount: inputPaths.length,
    scannedBundles: [...bundleFiles, '../core/core-daemon.js'],
    forbiddenElectronTokensChecked: FORBIDDEN_ELECTRON_BUNDLE_TOKENS.length,
    forbiddenCoreTokensChecked: FORBIDDEN_CORE_DAEMON_TOKENS.length,
  };
}

function resolveElectronBinary() {
  const electronBinary = require('electron');
  if (typeof electronBinary !== 'string' || electronBinary.length === 0) {
    throw new Error(
      'Resolved `electron` package did not return an executable path.',
    );
  }
  return electronBinary;
}

function makeTempDir(label) {
  if (process.platform === 'win32' && existsSync('H:\\')) {
    const baseDir = 'H:\\Temp\\tiny-bunny-dev';
    mkdirSync(baseDir, { recursive: true });
    return mkdtempSync(path.join(baseDir, `${label}-`));
  }
  // Use mkdtempSync directly under tmpdir() so multi-user Linux hosts never collide on a shared directory.
  return mkdtempSync(path.join(tmpdir(), `tiny-bunny-${label}-`));
}

function cleanupDir(dir) {
  if (!dir) return;
  try {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 150,
    });
  } catch {
    // Best-effort cleanup.
  }
}

function buildCleanBaseEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'ELECTRON_RUN_AS_NODE' ||
      upper === 'MINIMAX_API_KEY' ||
      upper === 'MINIMAX_CODING_API_KEY' ||
      upper === 'OPENAI_API_KEY' ||
      upper === 'ANTHROPIC_API_KEY' ||
      upper === 'GEMINI_API_KEY' ||
      upper === 'TINY_BUNNY_OPENAI_API_KEY' ||
      upper === 'TINY_BUNNY_OPENAI_BASE_URL' ||
      upper === 'TINY_BUNNY_OPENAI_MODEL' ||
      upper === 'MINIMAX_DATA_DIR' ||
      upper === 'TINY_BUNNY_DATA_DIR' ||
      upper === 'MINIMAX_PROFILE'
    ) {
      delete env[key];
    }
  }
  return env;
}

function stageProbePlugin(dataDir) {
  const probePluginRoot = path.join(dataDir, 'plugins', 'prod-isolation-probe');
  mkdirSync(path.join(probePluginRoot, '.minimax-plugin'), { recursive: true });
  mkdirSync(path.join(probePluginRoot, 'miniapp', 'node'), { recursive: true });
  writeFileSync(
    path.join(probePluginRoot, '.minimax-plugin', 'plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      name: 'prod-isolation-probe',
      displayName: 'Production Isolation Probe',
      version: '0.1.0',
      description:
        'Synthetic manifest used to verify production offline executor rejection.',
    }),
  );
  writeFileSync(
    path.join(probePluginRoot, 'miniapp', 'miniapp.json'),
    JSON.stringify({
      schemaVersion: 1,
      artifacts: { node: ['./miniapp/node'] },
      runtime: {
        kind: 'process',
        entry: './miniapp/node/server.mjs',
        lifecycle: 'on-demand',
      },
      surface: { path: '/' },
      agentAccess: ['session.run'],
    }),
  );
  writeFileSync(
    path.join(probePluginRoot, 'miniapp', 'node', 'server.mjs'),
    'export default {}\n',
  );
}

function runElectronFlagRefusalCheck(electronBinary, flag) {
  return new Promise((resolve, reject) => {
    const userDataDir = makeTempDir('prod-flag-refusal');
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      cleanupDir(userDataDir);
      if (error) reject(error);
      else resolve(value);
    };

    const child = spawn(
      electronBinary,
      [prodMainPath, `--user-data-dir=${userDataDir}`, flag],
      {
        cwd: root,
        env: buildCleanBaseEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    const timeout = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(
        new Error(
          `Production main.js did not reject CLI switch "${flag}" within 10s (stdout=${stdout.trim()} stderr=${stderr.trim()}).`,
        ),
      );
    }, 10_000);

    child.once('error', (err) => {
      finish(err);
    });

    // Wait for `close` (not `exit`) so stdout/stderr pipes are fully flushed before checking stderr.
    child.once('close', (code, signal) => {
      if (code !== 2) {
        finish(
          new Error(
            `Expected production main.js with "${flag}" to exit with code 2, got code=${code} signal=${signal} stderr=${stderr.trim()}`,
          ),
        );
        return;
      }
      if (
        !stderr.includes('Refusing unsupported verification/offline switch')
      ) {
        finish(
          new Error(
            `Expected refusal message on stderr for "${flag}", got: ${stderr.trim()}`,
          ),
        );
        return;
      }
      finish(undefined, { flag, exitCode: code });
    });
  });
}

function runDirectCoreOfflineFlagRefusalCheck(electronBinary) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(value);
    };

    const child = spawn(electronBinary, [prodCoreDaemonPath, '--offline'], {
      cwd: root,
      env: {
        ...buildCleanBaseEnv(),
        ELECTRON_RUN_AS_NODE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    const timeout = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(
        new Error(
          `Production core-daemon.js did not reject --offline within 10s: ${stderr.trim()}`,
        ),
      );
    }, 10_000);

    child.once('error', (err) => finish(err));
    child.once('close', (code, signal) => {
      if (code === 0 || code === null) {
        finish(
          new Error(
            `Expected production core-daemon.js --offline to exit non-zero, got code=${code} signal=${signal}`,
          ),
        );
        return;
      }
      if (
        !stderr.includes('only supported in the verification core daemon build')
      ) {
        finish(
          new Error(
            `Expected --offline refusal message from production core-daemon.js, got: ${stderr.trim()}`,
          ),
        );
        return;
      }
      finish(undefined, { flag: '--offline', exitCode: code });
    });
  });
}

function rawCoreRequest({
  port,
  ownerToken,
  method,
  routePath,
  body,
  timeoutMs = 10_000,
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = {
      Authorization: `Bearer ${ownerToken}`,
      Accept: 'application/json',
      Host: `127.0.0.1:${port}`,
    };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    let req;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (error) reject(error);
      else resolve(value);
    };

    const deadlineTimer = setTimeout(() => {
      const err = new Error(
        `Request timeout (${timeoutMs}ms): ${method} ${routePath}`,
      );
      try {
        req?.destroy(err);
      } catch {
        // ignore
      }
      finish(err);
    }, timeoutMs);
    deadlineTimer.unref();

    req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: routePath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.once('error', (err) => finish(err));
        res.once('aborted', () =>
          finish(new Error(`Core response aborted: ${method} ${routePath}`)),
        );
        res.once('close', () => {
          if (!res.complete) {
            finish(
              new Error(
                `Core closed response prematurely: ${method} ${routePath}`,
              ),
            );
          }
        });
        res.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          let json;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          finish(undefined, { status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.once('timeout', () => {
      const err = new Error(`Socket timeout: ${method} ${routePath}`);
      req.destroy(err);
      finish(err);
    });
    req.once('error', (err) => finish(err));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function tryReadIpcDescriptor(ipcPath) {
  if (!existsSync(ipcPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(ipcPath, 'utf8'));
    if (parsed?.port && parsed?.ownerToken) return parsed;
  } catch {
    // Still writing or unreadable.
  }
  return undefined;
}

async function runDirectCorePoisonedEnvCheck(electronBinary) {
  let dataDir;
  let child;
  let spawnError;
  let discoveredDescriptor;

  try {
    dataDir = makeTempDir('prod-core-direct-data');
    stageProbePlugin(dataDir);

    const poisonedEnv = {
      ...buildCleanBaseEnv(),
      ELECTRON_RUN_AS_NODE: '1',
      TINY_BUNNY_DATA_DIR: dataDir,
      TINY_BUNNY_OFFLINE_TEST_EXECUTOR: '1',
      TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR: '1',
      tiny_bunny_offline_test_executor: '1',
      TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL: '1',
    };

    child = spawn(electronBinary, [prodCoreDaemonPath, '--data-dir', dataDir], {
      cwd: root,
      env: poisonedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stderrChunks = [];
    child.stderr?.on('data', (chunk) => {
      stderrChunks.push(chunk.toString('utf8'));
      if (stderrChunks.length > 32) stderrChunks.shift();
    });
    child.stdout?.on('data', () => undefined);
    child.once('error', (err) => {
      spawnError = err;
    });

    const ipcPath = path.join(dataDir, 'ipc.json');
    const deadline = Date.now() + 25_000;
    let readyHealth;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(
          `Failed to spawn production core-daemon.js: ${spawnError.message}`,
        );
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `Production core-daemon.js exited unexpectedly (code=${child.exitCode} signal=${child.signalCode}): ${stderrChunks.join('').trim()}`,
        );
      }
      const parsed = tryReadIpcDescriptor(ipcPath);
      if (parsed && (!child.pid || parsed.pid === child.pid)) {
        discoveredDescriptor = parsed;
        try {
          const health = await rawCoreRequest({
            port: parsed.port,
            ownerToken: parsed.ownerToken,
            method: 'GET',
            routePath: '/v1/health',
            timeoutMs: 3_000,
          });
          if (
            health.status === 200 &&
            (!child.pid || health.json?.pid === child.pid)
          ) {
            readyHealth = health.json;
            break;
          }
        } catch {
          // Core still initializing.
        }
      }
      await delay(150);
    }

    assert.ok(
      discoveredDescriptor && readyHealth,
      `Timed out waiting for direct production core-daemon.js (${ipcPath}). stderr=${stderrChunks.join('').trim()}`,
    );
    assert.equal(
      readyHealth.verifyBuild,
      false,
      `Production core health verifyBuild must be false: ${JSON.stringify(readyHealth)}`,
    );
    assert.equal(
      readyHealth.offlineTestExecutorEnabled,
      false,
      `Production core health offlineTestExecutorEnabled must be false: ${JSON.stringify(readyHealth)}`,
    );

    const runRes = await rawCoreRequest({
      port: discoveredDescriptor.port,
      ownerToken: discoveredDescriptor.ownerToken,
      method: 'POST',
      routePath: '/v1/miniapps/prod-isolation-probe/agent/run',
      body: {
        text: 'direct-prod-core-must-never-simulate-success',
        inChat: true,
      },
    });
    assert.equal(
      runRes.status,
      503,
      `SECURITY FAILURE: Direct production core-daemon.js enabled simulated executor under poisoned env! status=${runRes.status} body=${runRes.text}`,
    );
    assert.equal(
      runRes.json?.error?.code,
      'runtime_unavailable',
      `Expected runtime_unavailable error code, got: ${runRes.text}`,
    );

    return {
      corePid: discoveredDescriptor.pid,
      healthVerifyBuild: readyHealth.verifyBuild,
      healthOfflineTestExecutorEnabled: readyHealth.offlineTestExecutorEnabled,
      offlineExecutorStatus: runRes.status,
      offlineExecutorErrorCode: runRes.json?.error?.code,
    };
  } finally {
    if (!discoveredDescriptor && dataDir) {
      discoveredDescriptor = tryReadIpcDescriptor(
        path.join(dataDir, 'ipc.json'),
      );
    }
    if (discoveredDescriptor) {
      await rawCoreRequest({
        port: discoveredDescriptor.port,
        ownerToken: discoveredDescriptor.ownerToken,
        method: 'POST',
        routePath: '/v1/shutdown',
        body: {},
        timeoutMs: 3_000,
      }).catch(() => undefined);
    }
    // Direct Core child is exclusively owned via `child` ChildProcess handle; never signal cached PIDs.
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      await waitForExit(child, 4_000);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        await waitForExit(child, 2_000);
      }
    }
    cleanupDir(dataDir);
  }
}

async function runLivePoisonedEnvCheck(electronBinary) {
  assert.ok(
    existsSync(prodCoreDaemonPath),
    'Missing dist/core/core-daemon.js. Run `pnpm run build:core` before live isolation check.',
  );

  let dataDir;
  let userDataDir;
  let child;
  let spawnError;
  let discoveredDescriptor;

  try {
    dataDir = makeTempDir('prod-env-isolation-data');
    userDataDir = makeTempDir('prod-env-isolation-userdata');
    stageProbePlugin(dataDir);

    const poisonedEnv = {
      ...buildCleanBaseEnv(),
      TINY_BUNNY_DATA_DIR: dataDir,
      TINY_BUNNY_OFFLINE_TEST_EXECUTOR: '1',
      TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR: '1',
      tiny_bunny_offline_test_executor: '1',
      TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL: '1',
      TINY_BUNNY_CORE_ENTRY: path.join(dataDir, 'nonexistent-hijack-core.js'),
    };

    // Spawn in its own process group on POSIX so cleanup terminates the entire
    // Electron + Core process tree cleanly even if Electron dies before writing ipc.json.
    const usePosixProcessGroup = process.platform !== 'win32';
    child = spawn(
      electronBinary,
      [prodMainPath, `--user-data-dir=${userDataDir}`],
      {
        cwd: root,
        env: poisonedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: usePosixProcessGroup,
      },
    );

    const stderrChunks = [];
    child.stderr?.on('data', (chunk) => {
      stderrChunks.push(chunk.toString('utf8'));
      if (stderrChunks.length > 32) stderrChunks.shift();
    });
    child.stdout?.on('data', () => undefined);
    child.once('error', (err) => {
      spawnError = err;
    });

    const ipcPath = path.join(dataDir, 'ipc.json');
    const deadline = Date.now() + 25_000;
    let readyDescriptor;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(
          `Failed to spawn production Electron: ${spawnError.message}`,
        );
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `Production Electron exited unexpectedly (code=${child.exitCode} signal=${child.signalCode}) before Core became ready: ${stderrChunks.join('').trim()}`,
        );
      }
      const parsed = tryReadIpcDescriptor(ipcPath);
      if (parsed) {
        discoveredDescriptor = parsed;
        try {
          const snap = await rawCoreRequest({
            port: parsed.port,
            ownerToken: parsed.ownerToken,
            method: 'GET',
            routePath: '/v1/snapshot',
            timeoutMs: 3_000,
          });
          if (snap.status === 200) {
            readyDescriptor = parsed;
            break;
          }
        } catch {
          // Core still initializing.
        }
      }
      await delay(150);
    }

    assert.ok(
      readyDescriptor,
      `Timed out waiting for production Electron Core sidecar (${ipcPath}). stderr=${stderrChunks.join('').trim()}`,
    );

    const runRes = await rawCoreRequest({
      port: readyDescriptor.port,
      ownerToken: readyDescriptor.ownerToken,
      method: 'POST',
      routePath: '/v1/miniapps/prod-isolation-probe/agent/run',
      body: {
        text: 'production-must-never-simulate-success',
        inChat: true,
      },
    });

    assert.equal(
      runRes.status,
      503,
      `SECURITY FAILURE: Production Electron enabled simulated executor under poisoned env! status=${runRes.status} body=${runRes.text}`,
    );
    const errorCode = runRes.json?.error?.code;
    assert.equal(
      errorCode,
      'runtime_unavailable',
      `Expected runtime_unavailable error code, got: ${runRes.text}`,
    );

    return {
      corePid: readyDescriptor.pid,
      coreEntryHijackBlocked: true,
      offlineExecutorStatus: runRes.status,
      offlineExecutorErrorCode: errorCode,
    };
  } finally {
    if (!discoveredDescriptor && dataDir) {
      discoveredDescriptor = tryReadIpcDescriptor(
        path.join(dataDir, 'ipc.json'),
      );
    }
    if (discoveredDescriptor) {
      await rawCoreRequest({
        port: discoveredDescriptor.port,
        ownerToken: discoveredDescriptor.ownerToken,
        method: 'POST',
        routePath: '/v1/shutdown',
        body: {},
        timeoutMs: 3_000,
      }).catch(() => undefined);
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      const resolveWindowsTaskkillPath = () => {
        const raw =
          Object.entries(process.env)
            .find(([key]) => key.toLowerCase() === 'systemroot')?.[1]
            ?.trim() || 'C:\\Windows';
        const systemRoot =
          /^[A-Za-z]:[\\/]/u.test(raw) && !/[\0\r\n]/u.test(raw)
            ? path.win32.normalize(raw)
            : 'C:\\Windows';
        return path.win32.join(systemRoot, 'System32', 'taskkill.exe');
      };
      const killTree = (sig) => {
        if (process.platform === 'win32' && child.pid) {
          const result = spawnSync(
            resolveWindowsTaskkillPath(),
            ['/PID', String(child.pid), '/T', '/F'],
            {
              stdio: 'ignore',
              windowsHide: true,
              timeout: 10_000,
            },
          );
          if (!result.error && result.status === 0) {
            return;
          }
          console.warn(
            `[verify-electron-isolation] taskkill.exe failed for PID ${child.pid} (status=${result.status ?? 'null'} signal=${result.signal ?? 'null'}${result.error ? ` error=${result.error.message}` : ''}); falling back to child.kill(${sig}), which may not terminate descendant Core processes.`,
          );
        } else if (process.platform !== 'win32' && child.pid) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {
            // Fall back to direct child kill.
          }
        }
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      };
      killTree('SIGTERM');
      await waitForExit(child, 5_000);
      if (child.exitCode === null && child.signalCode === null) {
        killTree('SIGKILL');
        await waitForExit(child, 2_000);
      }
    }
    // On POSIX, also signal the process group even if the leader exited early while Core was initializing.
    if (process.platform !== 'win32' && child?.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // Process group already empty.
      }
    }
    cleanupDir(dataDir);
    cleanupDir(userDataDir);
  }
}

async function main() {
  const staticSummary = checkStaticIsolation();
  const untestedChecks = [];
  let coreDaemonDirectSummary = null;
  let runtimeSummary = null;

  if (!staticOnly) {
    const electronBinary = resolveElectronBinary();
    // Direct production Core daemon checks use ELECTRON_RUN_AS_NODE=1 and need no GUI display.
    const coreOfflineRefused =
      await runDirectCoreOfflineFlagRefusalCheck(electronBinary);
    const corePoisonedEnv = await runDirectCorePoisonedEnvCheck(electronBinary);
    coreDaemonDirectSummary = {
      coreOfflineRefused,
      corePoisonedEnv,
    };

    const canRunElectronGui =
      process.platform === 'win32' ||
      process.platform === 'darwin' ||
      Boolean(process.env.DISPLAY);

    if (requireRuntime && !canRunElectronGui) {
      throw new Error(
        'Live Electron GUI runtime isolation check requested (--require-runtime), but DISPLAY is unavailable on Linux.',
      );
    }

    if (canRunElectronGui) {
      const refusedFlags = [];
      for (const flag of [
        '--verify-h5',
        '--verify-m3-shell',
        '--verify-m4-shell',
        '--VERIFY_H5',
        '--verify=1',
        '--offline',
        '--offline=1',
        '--offlineMode=1',
      ]) {
        refusedFlags.push(
          await runElectronFlagRefusalCheck(electronBinary, flag),
        );
      }
      const poisonedEnvResult = await runLivePoisonedEnvCheck(electronBinary);
      runtimeSummary = {
        refusedFlags,
        poisonedEnvResult,
      };
    } else {
      untestedChecks.push({
        id: 'live-electron-gui-cli-and-env-isolation',
        area: 'runtime',
        reason:
          'Skipped live Electron GUI spawn because DISPLAY is unset in headless Linux environment.',
      });
    }
  } else {
    untestedChecks.push({
      id: 'live-electron-and-core-runtime-isolation',
      area: 'runtime',
      reason:
        'Skipped live Electron/Core spawn because --static-only was requested.',
    });
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        staticSummary,
        coreDaemonDirectSummary,
        runtimeSummary,
        untestedChecks,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
