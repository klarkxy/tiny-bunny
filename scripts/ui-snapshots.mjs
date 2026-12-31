#!/usr/bin/env node
/**
 * Capture offline Electron UI snapshots across narrow, board, swarm, miniapps,
 * and settings views in both light and dark themes using a fresh temporary data dir.
 *
 * Output directory resolution:
 *   1. `process.env.TINY_BUNNY_UI_SNAPSHOT_DIR` (if set and non-empty)
 *   2. `<os.tmpdir()>/tiny-bunny-ui-snapshots/<git-short-sha>`
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveElectronBinary } from './lib/electron-binary.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function resolveGitShortSha() {
  try {
    return (
      execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || 'unknown'
    );
  } catch {
    return 'unknown';
  }
}

function buildSanitizedEnv(outputDir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.MINIMAX_DATA_DIR;
  delete env.TINY_BUNNY_DATA_DIR;
  delete env.MINIMAX_API_KEY;
  delete env.MINIMAX_CODING_API_KEY;
  delete env.OPENAI_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  delete env.GEMINI_API_KEY;
  env.TINY_BUNNY_UI_SNAPSHOT_DIR = outputDir;
  return env;
}

const explicitOutDir = process.env.TINY_BUNNY_UI_SNAPSHOT_DIR?.trim();
const outputDir =
  explicitOutDir && explicitOutDir.length > 0
    ? path.resolve(explicitOutDir)
    : path.join(tmpdir(), 'tiny-bunny-ui-snapshots', resolveGitShortSha());

mkdirSync(outputDir, { recursive: true });

// Build only the ui-snapshots Electron verify entrypoint.
const buildResult = spawnSync(
  process.execPath,
  [
    path.join(repoRoot, 'scripts/build-electron-verify.mjs'),
    '--only',
    'ui-snapshots',
  ],
  {
    cwd: repoRoot,
    stdio: 'inherit',
  },
);

if (buildResult.status !== 0) {
  process.exit(buildResult.status ?? 1);
}

const electronBinary = resolveElectronBinary(repoRoot);
const entryPath = path.join(repoRoot, 'dist/electron-verify/ui-snapshots.js');

const runResult = spawnSync(electronBinary, [entryPath], {
  cwd: repoRoot,
  env: buildSanitizedEnv(outputDir),
  stdio: 'inherit',
});

if (runResult.error) {
  console.error(runResult.error);
  process.exit(1);
}
process.exit(runResult.status ?? 1);
