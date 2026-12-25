import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const submoduleRelPath = "vendor/minimax-code";
const submoduleDir = path.join(root, submoduleRelPath);
const patchesDir = path.join(root, "patches/upstream");

const args = new Set(process.argv.slice(2));
const checkOnly = args.has("--check");
const resetSubmodule = args.has("--reset");

if (args.has("--help") || args.has("-h")) {
  console.log(
    [
      "Usage: node scripts/sync-upstream.mjs [--check] [--reset]",
      "",
      "  --check   Verify submodule state and check patches/upstream/*.patch without modifying files.",
      "  --reset   Reset vendor/minimax-code to its pinned commit before re-applying all patches.",
    ].join("\n"),
  );
  process.exit(0);
}

function runGit(gitArgs, cwd = root, options = {}) {
  return execFileSync("git", gitArgs, {
    cwd,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

function tryGit(gitArgs, cwd = root) {
  try {
    runGit(gitArgs, cwd);
    return true;
  } catch {
    return false;
  }
}

if (!existsSync(path.join(submoduleDir, ".git"))) {
  if (checkOnly) {
    throw new Error(
      `Submodule ${submoduleRelPath} is not initialized. Run \`pnpm run sync:upstream\` to initialize it.`,
    );
  }
  console.log(`Initializing submodule ${submoduleRelPath}...`);
  runGit(["submodule", "update", "--init", submoduleRelPath], root, {
    inherit: true,
  });
}

const headSha = runGit(["rev-parse", "HEAD"], submoduleDir).trim();
console.log(`Upstream submodule ${submoduleRelPath} @ ${headSha}`);

if (resetSubmodule) {
  if (checkOnly) {
    throw new Error("--reset cannot be combined with --check.");
  }
  console.log(`Resetting ${submoduleRelPath} working tree to pinned HEAD...`);
  runGit(["checkout", "--force", "HEAD"], submoduleDir, { inherit: true });
  runGit(["clean", "-fd"], submoduleDir, { inherit: true });
}

const patchFiles = existsSync(patchesDir)
  ? readdirSync(patchesDir)
      .filter((name) => name.endsWith(".patch"))
      .sort((a, b) => a.localeCompare(b, "en"))
  : [];

if (patchFiles.length === 0) {
  console.log("No upstream patches found in patches/upstream/ (0 to apply).");
  process.exit(0);
}

console.log(
  `${checkOnly ? "Checking" : "Applying"} ${patchFiles.length} upstream patch(es) from patches/upstream/:`,
);

for (const patchName of patchFiles) {
  const patchPath = path.join(patchesDir, patchName);

  // Already applied cleanly?
  if (tryGit(["apply", "--reverse", "--check", patchPath], submoduleDir)) {
    console.log(`  [ok]    ${patchName} (already applied)`);
    continue;
  }

  // Can apply cleanly?
  if (!tryGit(["apply", "--check", patchPath], submoduleDir)) {
    throw new Error(
      `Patch conflict: ${patchName} does not apply cleanly to ${submoduleRelPath} @ ${headSha}.`,
    );
  }

  if (checkOnly) {
    console.log(`  [ready] ${patchName} (clean apply verified)`);
    continue;
  }

  runGit(["apply", "--3way", patchPath], submoduleDir, { inherit: true });
  console.log(`  [apply] ${patchName}`);
}

console.log(
  checkOnly
    ? "Upstream sync check passed."
    : "Upstream submodule and patches are up to date.",
);
