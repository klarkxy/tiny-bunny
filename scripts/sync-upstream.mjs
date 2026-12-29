import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const submoduleRelPath = 'vendor/minimax-code';
const submoduleDir = path.join(root, submoduleRelPath);
const patchesDir = path.join(root, 'patches/upstream');

const args = new Set(process.argv.slice(2));
const checkOnly = args.has('--check');
const resetSubmodule = args.has('--reset');

if (args.has('--help') || args.has('-h')) {
  console.log(
    [
      'Usage: node scripts/sync-upstream.mjs [--check] [--reset]',
      '',
      '  --check   Verify submodule HEAD matches pinned gitlink, working tree is clean, and check patches/upstream/*.patch.',
      '  --reset   Reset vendor/minimax-code to the pinned gitlink commit before re-applying all patches.',
    ].join('\n'),
  );
  process.exit(0);
}

if (checkOnly && resetSubmodule) {
  throw new Error('--reset cannot be combined with --check.');
}

function runGit(gitArgs, cwd = root, options = {}) {
  const hasInput = options.input !== undefined;
  const stdio = options.inherit
    ? hasInput
      ? ['pipe', 'inherit', 'inherit']
      : 'inherit'
    : [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'];
  return execFileSync('git', gitArgs, {
    cwd,
    encoding: 'utf8',
    input: options.input,
    stdio,
  });
}

function tryGit(gitArgs, cwd = root, options = {}) {
  try {
    runGit(gitArgs, cwd, options);
    return true;
  } catch {
    return false;
  }
}

function readNormalizedPatch(patchPath) {
  return readFileSync(patchPath, 'utf8').replace(/\r\n/gu, '\n');
}

function resolvePinnedGitlinkSha() {
  const fromHead = runGit(
    ['ls-tree', 'HEAD', '--', submoduleRelPath],
    root,
  ).trim();
  const headMatch = /^160000\s+commit\s+([0-9a-f]{40})\t/u.exec(fromHead);
  if (headMatch) {
    return headMatch[1];
  }

  const fromIndex = runGit(
    ['ls-files', '--stage', '--', submoduleRelPath],
    root,
  ).trim();
  const indexMatch = /^160000\s+([0-9a-f]{40})\s+\d+\t/u.exec(fromIndex);
  if (indexMatch) {
    return indexMatch[1];
  }

  throw new Error(
    `Unable to resolve pinned gitlink commit for ${submoduleRelPath} from HEAD or index.`,
  );
}

function readDirtyStatus() {
  return runGit(['status', '--porcelain'], submoduleDir).trim();
}

const pinnedSha = resolvePinnedGitlinkSha();

if (!existsSync(path.join(submoduleDir, '.git'))) {
  if (checkOnly) {
    throw new Error(
      `Submodule ${submoduleRelPath} is not initialized (expected ${pinnedSha}). Run \`pnpm run sync:upstream\` to initialize it.`,
    );
  }
  console.log(`Initializing submodule ${submoduleRelPath}...`);
  runGit(['submodule', 'update', '--init', submoduleRelPath], root, {
    inherit: true,
  });
}

if (resetSubmodule) {
  console.log(
    `Resetting ${submoduleRelPath} to pinned gitlink ${pinnedSha}...`,
  );
  if (!tryGit(['cat-file', '-e', `${pinnedSha}^{commit}`], submoduleDir)) {
    runGit(
      ['submodule', 'update', '--init', '--force', submoduleRelPath],
      root,
      {
        inherit: true,
      },
    );
  }
  runGit(['checkout', '--force', pinnedSha], submoduleDir, { inherit: true });
  runGit(['clean', '-fd'], submoduleDir, { inherit: true });
}

let headSha = runGit(['rev-parse', 'HEAD'], submoduleDir).trim();

if (headSha !== pinnedSha) {
  if (checkOnly) {
    throw new Error(
      `Submodule ${submoduleRelPath} HEAD (${headSha}) does not match pinned gitlink (${pinnedSha}). Run \`pnpm run sync:upstream -- --reset\` to align.`,
    );
  }
  const dirtyBeforeCheckout = readDirtyStatus();
  if (dirtyBeforeCheckout.length > 0) {
    throw new Error(
      `Submodule ${submoduleRelPath} HEAD (${headSha}) differs from pinned gitlink (${pinnedSha}) and has local modifications. Re-run with \`--reset\` to discard changes and align.`,
    );
  }
  console.log(
    `Aligning ${submoduleRelPath} from ${headSha} to pinned ${pinnedSha}...`,
  );
  if (!tryGit(['cat-file', '-e', `${pinnedSha}^{commit}`], submoduleDir)) {
    runGit(['submodule', 'update', '--init', submoduleRelPath], root, {
      inherit: true,
    });
  }
  runGit(['checkout', '--detach', pinnedSha], submoduleDir, { inherit: true });
  headSha = runGit(['rev-parse', 'HEAD'], submoduleDir).trim();
  if (headSha !== pinnedSha) {
    throw new Error(
      `Failed to align ${submoduleRelPath} to pinned gitlink ${pinnedSha} (current HEAD: ${headSha}).`,
    );
  }
}

console.log(
  `Upstream submodule ${submoduleRelPath} @ ${headSha} (matches pinned gitlink)`,
);

const patchFiles = existsSync(patchesDir)
  ? readdirSync(patchesDir)
      .filter((name) => name.endsWith('.patch'))
      .sort((a, b) => a.localeCompare(b, 'en'))
  : [];

const dirtyStatus = readDirtyStatus();

if (patchFiles.length === 0) {
  if (dirtyStatus.length > 0) {
    throw new Error(
      `Submodule ${submoduleRelPath} working tree is dirty with 0 patches configured:\n${dirtyStatus}`,
    );
  }
  console.log(
    'No upstream patches found in patches/upstream/ (0 to apply, working tree clean).',
  );
  process.exit(0);
}

const untrackedLines = dirtyStatus
  .split(/\r?\n/u)
  .filter((line) => line.startsWith('?? '));
if (checkOnly && untrackedLines.length > 0) {
  throw new Error(
    `Submodule ${submoduleRelPath} contains untracked files:\n${untrackedLines.join('\n')}`,
  );
}

console.log(
  `${checkOnly ? 'Checking' : 'Applying'} ${patchFiles.length} upstream patch(es) from patches/upstream/:`,
);

function collectPatchedFiles(patchContent) {
  const files = new Set();
  for (const line of patchContent.split('\n')) {
    if (line.startsWith('+++ b/')) {
      files.add(line.slice(6).trim());
    } else if (line.startsWith('--- a/')) {
      files.add(line.slice(6).trim());
    }
  }
  return files;
}

const allowedPatchedFiles = new Set();

for (const patchName of patchFiles) {
  const patchPath = path.join(patchesDir, patchName);
  const patchContent = readNormalizedPatch(patchPath);
  for (const relPath of collectPatchedFiles(patchContent)) {
    allowedPatchedFiles.add(relPath);
  }

  // Already applied cleanly?
  if (
    tryGit(['apply', '--reverse', '--check', '-'], submoduleDir, {
      input: patchContent,
    })
  ) {
    console.log(`  [ok]    ${patchName} (already applied)`);
    continue;
  }

  // Can apply cleanly?
  if (
    !tryGit(['apply', '--check', '-'], submoduleDir, { input: patchContent })
  ) {
    throw new Error(
      `Patch conflict: ${patchName} does not apply cleanly to ${submoduleRelPath} @ ${headSha}.`,
    );
  }

  if (checkOnly) {
    console.log(`  [ready] ${patchName} (clean apply verified)`);
    continue;
  }

  runGit(['apply', '--3way', '-'], submoduleDir, {
    inherit: true,
    input: patchContent,
  });
  console.log(`  [apply] ${patchName}`);
}

// Guard against stale tracked modifications left over from older trimmed patch revisions
// (e.g. an earlier U5 patch that edited files since removed from patches/upstream/).
// Inspect the union of staged (`diff --cached HEAD`) and unstaged (`diff`) tracked changes
// with `core.quotepath=false` so neither leading porcelain spaces nor reverted-in-worktree
// staged modifications (`MM`) can ever slip past.
const trackedDirtyFiles = new Set();
for (const args of [
  ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', 'HEAD'],
  ['-c', 'core.quotepath=false', 'diff', '--name-only'],
]) {
  const out = runGit(args, submoduleDir).trim();
  if (!out) continue;
  for (const line of out.split(/\r?\n/u)) {
    const relPath = line.trim();
    if (relPath) trackedDirtyFiles.add(relPath);
  }
}
if (trackedDirtyFiles.size > 0) {
  const unexpectedDirtyFiles = [...trackedDirtyFiles].filter(
    (relPath) => !allowedPatchedFiles.has(relPath),
  );
  if (unexpectedDirtyFiles.length > 0) {
    throw new Error(
      `Submodule ${submoduleRelPath} contains modified file(s) outside active patches/upstream/ (for example, stale hunks from an earlier patch revision):\n` +
        unexpectedDirtyFiles.map((f) => `  - ${f}`).join('\n') +
        `\nInspect your local changes in ${submoduleRelPath}, or run \`node scripts/sync-upstream.mjs --reset\` to cleanly re-apply active patches (note: \`--reset\` discards uncommitted local modifications in ${submoduleRelPath}).`,
    );
  }
}

console.log(
  checkOnly
    ? 'Upstream sync check passed.'
    : 'Upstream submodule and patches are up to date.',
);
