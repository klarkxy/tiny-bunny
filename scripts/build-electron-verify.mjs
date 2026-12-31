import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const outdir = path.join(root, 'dist/electron-verify');

const rootManifest = JSON.parse(
  readFileSync(path.join(root, 'package.json'), 'utf8'),
);
const version = rootManifest.version ?? '0.1.0';

const workspacePackages = new Map([
  [
    '@tiny-bunny/shared-contract',
    path.join(root, 'packages/shared-contract/src/index.ts'),
  ],
  [
    '@tiny-bunny/core-contract',
    path.join(root, 'packages/core-contract/src/index.ts'),
  ],
]);

const workspaceSourcePlugin = {
  name: 'tiny-bunny-electron-verify-workspace-sources',
  setup(bundler) {
    bundler.onResolve({ filter: /^@tiny-bunny\// }, ({ path: specifier }) => {
      const target = workspacePackages.get(specifier);
      if (!target) return undefined;
      if (!existsSync(target)) {
        throw new Error(`Missing workspace source for ${specifier}: ${target}`);
      }
      return { path: target };
    });
  },
};

const ALL_VERIFY_ENTRIES = {
  'verify-h5': 'packages/electron/src/verify/verify-h5.ts',
  'verify-m3-shell': 'packages/electron/src/verify/verify-m3-shell.ts',
  'verify-m4-shell': 'packages/electron/src/verify/verify-m4-shell.ts',
  'ui-snapshots': 'packages/electron/src/verify/ui-snapshots.ts',
};

function parseSelectedEntries(argv) {
  let onlyTarget;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--only') {
      onlyTarget = argv[++i];
    } else if (arg?.startsWith('--only=')) {
      onlyTarget = arg.slice('--only='.length);
    } else if (arg) {
      throw new Error(`Unknown build-electron-verify argument: ${arg}`);
    }
  }

  if (onlyTarget !== undefined) {
    const relPath = ALL_VERIFY_ENTRIES[onlyTarget];
    if (!relPath) {
      throw new Error(
        `Unknown Electron verify target "${onlyTarget}". Expected one of: ${Object.keys(ALL_VERIFY_ENTRIES).join(', ')}`,
      );
    }
    return { cleanOutdir: false, entries: [[onlyTarget, relPath]] };
  }

  return { cleanOutdir: true, entries: Object.entries(ALL_VERIFY_ENTRIES) };
}

const { cleanOutdir, entries } = parseSelectedEntries(process.argv.slice(2));

for (const [name, relPath] of entries) {
  const fullPath = path.join(root, relPath);
  if (!existsSync(fullPath)) {
    throw new Error(`Missing Electron verify entry "${name}": ${relPath}`);
  }
}

if (cleanOutdir) {
  rmSync(outdir, { recursive: true, force: true });
}
mkdirSync(outdir, { recursive: true });

const verifyDefines = {
  __TINY_BUNNY_ELECTRON_VERIFY_BUILD__: 'true',
};

const results = await Promise.all(
  entries.map(async ([name, relPath]) => {
    const result = await build({
      absWorkingDir: root,
      entryPoints: [path.join(root, relPath)],
      outfile: path.join(outdir, `${name}.js`),
      external: ['electron'],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      sourcemap: true,
      metafile: true,
      define: verifyDefines,
      plugins: [workspaceSourcePlugin],
      logLevel: 'info',
    });
    return { name, metafile: result.metafile };
  }),
);

writeFileSync(
  path.join(outdir, 'package.json'),
  JSON.stringify(
    {
      name: '@tiny-bunny/electron-verify-bundle',
      version,
      type: 'module',
      private: true,
    },
    null,
    2,
  ) + '\n',
);

// Persist per-entry metafiles. On full rebuilds (`cleanOutdir`), also write a
// consistent merged `metafile.json`; on partial `--only` rebuilds, remove any
// stale merged `metafile.json` so shared module inputs are never mixed across builds.
for (const { name, metafile } of results) {
  writeFileSync(
    path.join(outdir, `metafile.${name}.json`),
    JSON.stringify(metafile, null, 2) + '\n',
  );
}

const mergedMetafilePath = path.join(outdir, 'metafile.json');
if (cleanOutdir) {
  const mergedInputs = {};
  const mergedOutputs = {};
  for (const { metafile } of results) {
    Object.assign(mergedInputs, metafile.inputs ?? {});
    Object.assign(mergedOutputs, metafile.outputs ?? {});
  }
  writeFileSync(
    mergedMetafilePath,
    JSON.stringify({ inputs: mergedInputs, outputs: mergedOutputs }, null, 2) +
      '\n',
  );
} else if (existsSync(mergedMetafilePath)) {
  rmSync(mergedMetafilePath, { force: true });
}

console.log(
  `Built Tiny Bunny Electron verify bundle ${version} (${entries.map(([name]) => `${name}.js`).join(', ')}) -> ${path.relative(root, outdir)}`,
);
