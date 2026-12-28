import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(root, 'package.json'));
const force = process.argv.includes('--force');

const electronBinary = require('electron');
if (typeof electronBinary !== 'string' || !electronBinary) {
  throw new Error(
    'Electron binary not found. Run `pnpm install` first (ensure `electron` build script is allowed).',
  );
}

const electronPkg = JSON.parse(
  readFileSync(require.resolve('electron/package.json'), 'utf8'),
);
const electronVersion = electronPkg.version;

const betterSqlitePkgPath = require.resolve('better-sqlite3/package.json');
const betterSqliteDir = path.dirname(betterSqlitePkgPath);
const betterSqliteRequire = createRequire(betterSqlitePkgPath);

function probeBetterSqliteInElectron() {
  try {
    const out = execFileSync(
      electronBinary,
      [
        '-e',
        [
          "const Database = require('better-sqlite3');",
          "const db = new Database(':memory:');",
          "const row = db.prepare('SELECT 1 AS ok').get();",
          'db.close();',
          'if (!row || row.ok !== 1) process.exit(2);',
          'console.log("ABI=" + process.versions.modules + " node=" + process.versions.node);',
        ].join(' '),
      ],
      {
        cwd: root,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ).trim();
    return { ok: true, info: out };
  } catch (error) {
    return {
      ok: false,
      detail:
        error?.stderr?.toString?.('utf8')?.trim() ||
        (error instanceof Error ? error.message : String(error)),
    };
  }
}

if (!force) {
  const initialProbe = probeBetterSqliteInElectron();
  if (initialProbe.ok) {
    console.log(
      `better-sqlite3 already matches Electron ${electronVersion} (${initialProbe.info}).`,
    );
    process.exit(0);
  }
}

console.log(
  `Aligning better-sqlite3 native addon to Electron ${electronVersion} (${process.platform}-${process.arch})...`,
);

let aligned = false;
try {
  const prebuildInstallBin = betterSqliteRequire.resolve(
    'prebuild-install/bin.js',
  );
  execFileSync(
    process.execPath,
    [
      prebuildInstallBin,
      '--runtime=electron',
      `--target=${electronVersion}`,
      `--arch=${process.arch}`,
      '--force',
    ],
    {
      cwd: betterSqliteDir,
      stdio: 'inherit',
    },
  );
  aligned = true;
} catch {
  console.warn(
    `prebuild-install did not find a prebuilt binary for Electron ${electronVersion}; falling back to @electron/rebuild...`,
  );
}

if (!aligned) {
  const rebuildCli = require.resolve('@electron/rebuild/lib/cli.js');
  execFileSync(
    process.execPath,
    [
      rebuildCli,
      '--force',
      '--version',
      electronVersion,
      '--arch',
      process.arch,
      '--only',
      'better-sqlite3',
      '--module-dir',
      root,
    ],
    {
      cwd: root,
      stdio: 'inherit',
    },
  );
}

const verified = probeBetterSqliteInElectron();
if (!verified.ok) {
  throw new Error(
    `better-sqlite3 still failed to load in Electron ${electronVersion}: ${verified.detail}`,
  );
}

console.log(
  `Verified better-sqlite3 in Electron ${electronVersion} (${verified.info}).`,
);
