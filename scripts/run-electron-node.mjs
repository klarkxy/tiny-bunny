import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(path.join(root, "package.json"));

const cliArgs = process.argv.slice(2);
if (cliArgs.length === 0) {
  console.error(
    "Usage: node scripts/run-electron-node.mjs <script-path> [...args]",
  );
  process.exit(1);
}

let electronBinary;
try {
  electronBinary = require("electron");
} catch (error) {
  console.error(
    "Electron is not installed yet. Run `pnpm install` before launching Tiny Bunny Core.",
  );
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

if (typeof electronBinary !== "string" || electronBinary.length === 0) {
  console.error("Resolved `electron` package did not return an executable path.");
  process.exit(1);
}

const childEnv = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: "1",
  MCODE_DISABLE_TELEMETRY: process.env.MCODE_DISABLE_TELEMETRY ?? "1",
};

const result = spawnSync(electronBinary, cliArgs, {
  cwd: process.cwd(),
  env: childEnv,
  stdio: "inherit",
});

if (result.error) {
  console.error(`Failed to launch Electron in Node mode: ${result.error.message}`);
  process.exit(1);
}

if (result.signal) {
  process.kill(process.pid, result.signal);
}

process.exit(result.status ?? 0);
