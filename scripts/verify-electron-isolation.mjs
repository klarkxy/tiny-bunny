import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const electronOutDir = path.join(root, "dist/electron");
const prodMainPath = path.join(electronOutDir, "main.js");
const prodMetafilePath = path.join(electronOutDir, "metafile.json");
const require = createRequire(path.join(root, "package.json"));

const cliArgs = new Set(process.argv.slice(2));
const staticOnly = cliArgs.has("--static-only");
const requireRuntime = cliArgs.has("--require-runtime");

const FORBIDDEN_BUNDLE_TOKENS = [
  "--verify-h5",
  "--verify-m3-shell",
  "--verify-m4-shell",
  "runVerifyH5",
  "runVerifyM3Shell",
  "runVerifyM4Shell",
  "runVerifyEntrypoint",
  "stageM3ShellSamples",
  "stageM4ShellSamples",
  "stageMiniAppSamples",
  "resolveMiniAppReferenceRoot",
  "TINY_BUNNY_OFFLINE_TEST_EXECUTOR",
  "TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR",
  "TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL",
  "TINY_BUNNY_MINIAPP_SAMPLES_DIR",
  "TINY_BUNNY_ALLOW_MULTI_INSTANCE",
  "TINY_BUNNY_CORE_ENTRY",
  "MiniMax-Code-MiniApps",
  "hello-miniapp",
  "timezone-guard",
  "repo-xray",
  "cq-viewer",
  "momo-collab",
  "shellConfirmState",
  "childEnvOverrides",
  "beforeCoreStart",
  "instantResize",
  "allowMultiInstance",
  "mock-data",
  "mockBoard",
  "mockCards",
  "mockShell",
  "__TINY_BUNNY_ELECTRON_VERIFY_BUILD__",
];

const FORBIDDEN_INPUT_PATTERNS = [
  /packages\/electron\/src\/verify\//i,
  /shared-contract\/src\/mock-data/i,
  /[-/]verify\.ts$/i,
  /headless-smoke\.ts$/i,
];

function checkStaticIsolation() {
  assert.ok(
    existsSync(electronOutDir),
    "Missing dist/electron directory. Run `pnpm run build:electron` first.",
  );
  for (const requiredFile of [
    "main.js",
    "preload.cjs",
    "miniapp-preload.cjs",
    "package.json",
    "metafile.json",
  ]) {
    assert.ok(
      existsSync(path.join(electronOutDir, requiredFile)),
      `Missing production Electron artifact: dist/electron/${requiredFile}`,
    );
  }

  // 1. dist/electron must contain ONLY production files, never verify bundles.
  const outFiles = readdirSync(electronOutDir);
  const allowedProdFiles = new Set([
    "main.js",
    "main.js.map",
    "preload.cjs",
    "preload.cjs.map",
    "miniapp-preload.cjs",
    "miniapp-preload.cjs.map",
    "package.json",
    "metafile.json",
  ]);
  const unexpectedFiles = outFiles.filter((file) => !allowedProdFiles.has(file));
  assert.deepEqual(
    unexpectedFiles,
    [],
    `Unexpected non-production files in dist/electron: ${unexpectedFiles.join(", ")}`,
  );

  // 2. Inspect esbuild production dependency graph (metafile.json).
  const metafile = JSON.parse(readFileSync(prodMetafilePath, "utf8"));
  const inputPaths = Object.keys(metafile.inputs ?? {}).map((p) =>
    p.replaceAll("\\", "/"),
  );
  const outputPaths = Object.keys(metafile.outputs ?? {}).map((p) =>
    p.replaceAll("\\", "/"),
  );

  assert.ok(
    inputPaths.includes("packages/electron/src/main.ts"),
    "Production metafile must include packages/electron/src/main.ts",
  );
  assert.ok(
    inputPaths.includes("packages/electron/src/shell-runtime.ts"),
    "Production metafile must include shared packages/electron/src/shell-runtime.ts",
  );
  assert.ok(
    inputPaths.includes("packages/electron/src/env-guard.ts"),
    "Production metafile must include packages/electron/src/env-guard.ts",
  );

  const forbiddenInputs = inputPaths.filter((inputPath) =>
    FORBIDDEN_INPUT_PATTERNS.some((pattern) => pattern.test(inputPath)),
  );
  assert.deepEqual(
    forbiddenInputs,
    [],
    `Production Electron dependency graph pulled in test/verify/mock inputs: ${forbiddenInputs.join(", ")}`,
  );

  const forbiddenOutputs = outputPaths.filter(
    (outPath) => !outPath.endsWith(".map") && !/^dist\/electron\/(main\.js|preload\.cjs|miniapp-preload\.cjs)$/.test(outPath),
  );
  assert.deepEqual(
    forbiddenOutputs,
    [],
    `Unexpected outputs in production Electron metafile: ${forbiddenOutputs.join(", ")}`,
  );

  // 3. Verify scripts/build-electron.mjs does not map mock-data.
  const buildScriptText = readFileSync(
    path.join(root, "scripts/build-electron.mjs"),
    "utf8",
  );
  assert.equal(
    buildScriptText.includes("@tiny-bunny/shared-contract/mock-data"),
    false,
    "scripts/build-electron.mjs must not resolve @tiny-bunny/shared-contract/mock-data.",
  );

  // 4. Inspect bundled JS files for any forbidden test harness, flag, env var, or mock symbols.
  const bundleFiles = ["main.js", "preload.cjs", "miniapp-preload.cjs"];
  for (const fileName of bundleFiles) {
    const content = readFileSync(path.join(electronOutDir, fileName), "utf8");
    const found = FORBIDDEN_BUNDLE_TOKENS.filter((token) =>
      content.includes(token),
    );
    assert.deepEqual(
      found,
      [],
      `Production bundle dist/electron/${fileName} contains forbidden test/verify tokens: ${found.join(", ")}`,
    );
  }

  return {
    outputFiles: outFiles.sort(),
    sourceInputCount: inputPaths.length,
    scannedBundles: bundleFiles,
    forbiddenTokensChecked: FORBIDDEN_BUNDLE_TOKENS.length,
  };
}

function resolveElectronBinary() {
  const electronBinary = require("electron");
  if (typeof electronBinary !== "string" || electronBinary.length === 0) {
    throw new Error("Resolved `electron` package did not return an executable path.");
  }
  return electronBinary;
}

function makeTempDir(label) {
  const baseDir =
    process.platform === "win32" && existsSync("H:\\")
      ? "H:\\Temp\\tiny-bunny-dev"
      : path.join(tmpdir(), "tiny-bunny-verify");
  const dir = path.join(baseDir, `${label}-${Date.now()}-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  } catch {
    // Best-effort cleanup.
  }
}

function buildCleanBaseEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === "ELECTRON_RUN_AS_NODE" ||
      upper === "MINIMAX_API_KEY" ||
      upper === "OPENAI_API_KEY" ||
      upper === "ANTHROPIC_API_KEY" ||
      upper === "GEMINI_API_KEY" ||
      upper === "TINY_BUNNY_OPENAI_API_KEY" ||
      upper === "TINY_BUNNY_OPENAI_BASE_URL" ||
      upper === "TINY_BUNNY_OPENAI_MODEL" ||
      upper === "MINIMAX_DATA_DIR" ||
      upper === "TINY_BUNNY_DATA_DIR" ||
      upper === "MINIMAX_PROFILE"
    ) {
      delete env[key];
    }
  }
  return env;
}

function runElectronFlagRefusalCheck(electronBinary, flag) {
  return new Promise((resolve, reject) => {
    const userDataDir = makeTempDir("prod-flag-refusal");
    const child = spawn(
      electronBinary,
      [prodMainPath, `--user-data-dir=${userDataDir}`, flag],
      {
        cwd: root,
        env: buildCleanBaseEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    const timeout = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      cleanupDir(userDataDir);
      reject(
        new Error(
          `Production main.js did not reject CLI switch "${flag}" within 10s (stdout=${stdout.trim()} stderr=${stderr.trim()}).`,
        ),
      );
    }, 10_000);

    child.once("error", (err) => {
      clearTimeout(timeout);
      cleanupDir(userDataDir);
      reject(err);
    });

    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      cleanupDir(userDataDir);
      if (code !== 2) {
        reject(
          new Error(
            `Expected production main.js with "${flag}" to exit with code 2, got code=${code} signal=${signal} stderr=${stderr.trim()}`,
          ),
        );
        return;
      }
      if (!stderr.includes("Refusing unsupported verification/offline switch")) {
        reject(
          new Error(
            `Expected refusal message on stderr for "${flag}", got: ${stderr.trim()}`,
          ),
        );
        return;
      }
      resolve({ flag, exitCode: code });
    });
  });
}

function rawCoreRequest({ port, ownerToken, method, routePath, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = {
      Authorization: `Bearer ${ownerToken}`,
      Accept: "application/json",
      Host: `127.0.0.1:${port}`,
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: routePath,
        method,
        headers,
        timeout: 10_000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8").trim();
          let json;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`Request timeout: ${method} ${routePath}`)));
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function runLivePoisonedEnvCheck(electronBinary) {
  const coreEntryPath = path.join(root, "dist/core/core-daemon.js");
  assert.ok(
    existsSync(coreEntryPath),
    "Missing dist/core/core-daemon.js. Run `pnpm run build:core` before live isolation check.",
  );

  const dataDir = makeTempDir("prod-env-isolation-data");
  const userDataDir = makeTempDir("prod-env-isolation-userdata");

  // Stage a minimal MiniApp manifest declaring `agentAccess: ["session.run"]` so we can prove
  // the Core sidecar spawned by production dist/electron/main.js rejects MiniApp Agent runs
  // with AGENT_UNAVAILABLE (503) even when all offline test executor env vars are poisoned.
  const probePluginRoot = path.join(dataDir, "plugins", "prod-isolation-probe");
  mkdirSync(path.join(probePluginRoot, ".minimax-plugin"), { recursive: true });
  mkdirSync(path.join(probePluginRoot, "miniapp", "node"), { recursive: true });
  writeFileSync(
    path.join(probePluginRoot, ".minimax-plugin", "plugin.json"),
    JSON.stringify({
      schemaVersion: 1,
      name: "prod-isolation-probe",
      displayName: "Production Isolation Probe",
      version: "0.1.0",
      description: "Synthetic manifest used to verify production offline executor rejection.",
    }),
  );
  writeFileSync(
    path.join(probePluginRoot, "miniapp", "miniapp.json"),
    JSON.stringify({
      schemaVersion: 1,
      artifacts: { node: ["./miniapp/node"] },
      runtime: {
        kind: "process",
        entry: "./miniapp/node/server.mjs",
        lifecycle: "on-demand",
      },
      surface: { path: "/" },
      agentAccess: ["session.run"],
    }),
  );
  writeFileSync(
    path.join(probePluginRoot, "miniapp", "node", "server.mjs"),
    "export default {}\n",
  );

  const poisonedEnv = {
    ...buildCleanBaseEnv(),
    TINY_BUNNY_DATA_DIR: dataDir,
    TINY_BUNNY_OFFLINE_TEST_EXECUTOR: "1",
    TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR: "1",
    tiny_bunny_offline_test_executor: "1",
    TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL: "1",
    TINY_BUNNY_CORE_ENTRY: path.join(dataDir, "nonexistent-hijack-core.js"),
  };

  const child = spawn(
    electronBinary,
    [prodMainPath, `--user-data-dir=${userDataDir}`],
    {
      cwd: root,
      env: poisonedEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  const stderrChunks = [];
  child.stderr?.on("data", (chunk) => {
    stderrChunks.push(chunk.toString("utf8"));
    if (stderrChunks.length > 32) stderrChunks.shift();
  });

  let descriptor;
  try {
    const ipcPath = path.join(dataDir, "ipc.json");
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `Production Electron exited unexpectedly (code=${child.exitCode}) before Core became ready: ${stderrChunks.join("").trim()}`,
        );
      }
      if (existsSync(ipcPath)) {
        try {
          const parsed = JSON.parse(readFileSync(ipcPath, "utf8"));
          if (parsed?.port && parsed?.ownerToken) {
            const snap = await rawCoreRequest({
              port: parsed.port,
              ownerToken: parsed.ownerToken,
              method: "GET",
              routePath: "/v1/snapshot",
            });
            if (snap.status === 200) {
              descriptor = parsed;
              break;
            }
          }
        } catch {
          // Core still initializing.
        }
      }
      await delay(150);
    }

    assert.ok(
      descriptor,
      `Timed out waiting for production Electron Core sidecar (${ipcPath}). stderr=${stderrChunks.join("").trim()}`,
    );

    // Proves:
    // 1. TINY_BUNNY_CORE_ENTRY did NOT hijack Core startup (Core booted from built-in dist/core/core-daemon.js).
    // 2. Poisoned TINY_BUNNY_OFFLINE_TEST_EXECUTOR / TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR / lowercase variant
    //    were stripped before spawning Core, so MiniApp Agent run MUST fail with 503 runtime_unavailable / AGENT_UNAVAILABLE.
    const runRes = await rawCoreRequest({
      port: descriptor.port,
      ownerToken: descriptor.ownerToken,
      method: "POST",
      routePath: "/v1/miniapps/prod-isolation-probe/agent/run",
      body: {
        text: "production-must-never-simulate-success",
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
      "runtime_unavailable",
      `Expected runtime_unavailable error code, got: ${runRes.text}`,
    );

    return {
      corePid: descriptor.pid,
      coreEntryHijackBlocked: true,
      offlineExecutorStatus: runRes.status,
      offlineExecutorErrorCode: errorCode,
    };
  } finally {
    if (descriptor) {
      await rawCoreRequest({
        port: descriptor.port,
        ownerToken: descriptor.ownerToken,
        method: "POST",
        routePath: "/v1/shutdown",
        body: {},
      }).catch(() => undefined);
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    await waitForExit(child, 5_000);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await waitForExit(child, 2_000);
    }
    cleanupDir(dataDir);
    cleanupDir(userDataDir);
  }
}

async function main() {
  const staticSummary = checkStaticIsolation();
  const untestedChecks = [];
  let runtimeSummary = null;

  const canRunRuntime =
    !staticOnly &&
    (process.platform === "win32" ||
      process.platform === "darwin" ||
      Boolean(process.env.DISPLAY));

  if (requireRuntime && !canRunRuntime) {
    throw new Error(
      "Live Electron runtime isolation check requested (--require-runtime), but DISPLAY is unavailable on Linux.",
    );
  }

  if (canRunRuntime) {
    const electronBinary = resolveElectronBinary();
    const refusedFlags = [];
    for (const flag of [
      "--verify-h5",
      "--verify-m3-shell",
      "--verify-m4-shell",
      "--verify=1",
      "--offline",
      "--offline=1",
    ]) {
      refusedFlags.push(await runElectronFlagRefusalCheck(electronBinary, flag));
    }
    const poisonedEnvResult = await runLivePoisonedEnvCheck(electronBinary);
    runtimeSummary = {
      refusedFlags,
      poisonedEnvResult,
    };
  } else {
    untestedChecks.push({
      id: "live-electron-cli-and-env-isolation",
      area: "runtime",
      reason: staticOnly
        ? "Skipped live Electron spawn because --static-only was requested."
        : "Skipped live Electron spawn because DISPLAY is unset in headless Linux environment.",
    });
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        staticSummary,
        runtimeSummary,
        untestedChecks,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
