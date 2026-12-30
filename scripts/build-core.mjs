import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const vendorRoot = path.join(root, 'vendor/minimax-code');
const outdir = path.join(root, 'dist/core');

if (!existsSync(path.join(vendorRoot, 'package.json'))) {
  throw new Error(
    'Missing vendor/minimax-code submodule. Run `pnpm run sync:upstream` (or `git submodule update --init vendor/minimax-code`) first.',
  );
}

const [
  { copyLocalRuntimeAssets },
  { shouldCopyTuiRuntimeResource },
  { readExtraction },
] = await Promise.all([
  import('../vendor/minimax-code/scripts/lib/local-runtime-assets.mjs'),
  import('../vendor/minimax-code/scripts/lib/tui-package-privacy.mjs'),
  import('../vendor/minimax-code/scripts/lib/release-metadata.mjs'),
]);

const rootManifest = JSON.parse(
  readFileSync(path.join(root, 'package.json'), 'utf8'),
);

// Collect all workspace source packages (upstream vendor packages + local packages/*).
const packages = new Map();
const extraction = readExtraction(vendorRoot);
for (const relDir of extraction.packageRoots) {
  const fullDir = path.join(vendorRoot, relDir);
  const manifestPath = path.join(fullDir, 'package.json');
  if (!existsSync(manifestPath)) continue;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  packages.set(manifest.name, { directory: fullDir, manifest });
}

const localPackagesDir = path.join(root, 'packages');
if (existsSync(localPackagesDir)) {
  for (const entry of readdirSync(localPackagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const fullDir = path.join(localPackagesDir, entry.name);
    const manifestPath = path.join(fullDir, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    packages.set(manifest.name, { directory: fullDir, manifest });
  }
}

// Resolve workspace imports directly to TypeScript sources so upstream packages do not need prebuilding.
const sourcePlugin = {
  name: 'tiny-bunny-workspace-sources',
  setup(bundler) {
    bundler.onResolve({ filter: /^[^./]/ }, ({ path: specifier }) => {
      const parts = specifier.split('/');
      const name = specifier.startsWith('@')
        ? parts.slice(0, 2).join('/')
        : parts[0];
      const pkg = packages.get(name);
      if (!pkg) return undefined;

      const subpath =
        specifier === name ? '.' : `.${specifier.slice(name.length)}`;
      const exportsField = pkg.manifest.exports;
      const exported =
        exportsField?.[subpath] ?? (subpath === '.' ? exportsField : undefined);
      const target =
        (typeof exported === 'string'
          ? exported
          : (exported?.types ?? exported?.import ?? exported?.default)) ??
        (subpath === '.'
          ? (pkg.manifest.types ?? pkg.manifest.main)
          : undefined);
      if (typeof target !== 'string' || !target.startsWith('./')) {
        throw new Error(`Unmapped workspace export: ${specifier}`);
      }

      const source = target
        .replace(/^\.\/dist\//u, './src/')
        .replace(/\.d\.ts$/u, '.ts')
        .replace(/\.js$/u, '.ts');
      const resolved = path.resolve(pkg.directory, source);
      if (
        path.relative(pkg.directory, resolved).startsWith('..') ||
        !existsSync(resolved)
      ) {
        throw new Error(
          `Missing workspace source for ${specifier}: ${resolved}`,
        );
      }
      return { path: resolved };
    });
  },
};

// Keep chunks and top-level entries anchored to dist/core while preserving
// each top-level entry's real import.meta.url for direct CLI entrypoint checks.
const bundleBanner =
  'import { createRequire as __tb_cR } from "module"; ' +
  'import { basename as __tb_basename, dirname as __tb_dirname, join as __tb_join } from "path"; ' +
  'import { fileURLToPath as __tb_fileURLToPath, pathToFileURL as __tb_pathToFileURL } from "url"; ' +
  'const __tb_rawModuleUrl = import.meta.url; ' +
  'const __tb_currentModuleDir = __tb_dirname(__tb_fileURLToPath(__tb_rawModuleUrl)); ' +
  'const __tb_isChunk = __tb_basename(__tb_currentModuleDir) === "chunks"; ' +
  'const __tb_bundleRoot = __tb_isChunk ? __tb_dirname(__tb_currentModuleDir) : __tb_currentModuleDir; ' +
  'const __tb_bundleEntryUrl = __tb_isChunk ? __tb_pathToFileURL(__tb_join(__tb_bundleRoot, "index.js")).href : __tb_rawModuleUrl; ' +
  'const require = __tb_cR(__tb_bundleEntryUrl); ' +
  'var __dirname = __tb_bundleRoot;';

// Self-contained banner for standalone child-process / worker entrypoints:
// preserves real `import.meta.url` so direct CLI/IPC entrypoint guards always match.
const standaloneBanner =
  'import { createRequire as __tb_cR } from "module"; ' +
  'import { dirname as __tb_dirname } from "path"; ' +
  'import { fileURLToPath as __tb_fileURLToPath } from "url"; ' +
  'const require = __tb_cR(import.meta.url); ' +
  'var __dirname = __tb_dirname(__tb_fileURLToPath(import.meta.url));';

const productionCoreEntries = {
  'core-daemon': 'packages/core/src/core-daemon.ts',
};

const sharedCoreEntries = {
  index: 'packages/core/src/index.ts',
  'headless-smoke': 'packages/core/src/headless-smoke.ts',
  'core-daemon-verify': 'packages/core/src/core-daemon-verify.ts',
  'm1-server-verify': 'packages/core/src/m1-server-verify.ts',
  'p1-account-verify': 'packages/core/src/p1-account-verify.ts',
  'p1-security-verify': 'packages/core/src/p1-security-verify.ts',
  'p1-chat-verify': 'packages/core/src/p1-chat-verify.ts',
  'p1-extensions-verify': 'packages/core/src/p1-extensions-verify.ts',
  'p2-bridges-verify': 'packages/core/src/p2-bridges-verify.ts',
  'm3-verify': 'packages/core/src/m3-verify.ts',
  'm4-verify': 'packages/core/src/m4-verify.ts',
  'w0-reliability-verify': 'packages/core/src/w0-reliability-verify.ts',
  'w2-roles-collab-verify': 'packages/core/src/w2-roles-collab-verify.ts',
  'w2-board-artifacts-access-verify':
    'packages/core/src/w2-board-artifacts-access-verify.ts',
  'w2-queue-verify': 'packages/core/src/w2-queue-verify.ts',
  'workers-foundation-verify': 'packages/core/src/workers-foundation-verify.ts',
  'external-workers-verify': 'packages/core/src/external-workers-verify.ts',
  'swarm-v2-verify': 'packages/core/src/swarm-v2-verify.ts',
};

const standaloneWorkerEntries = {
  'quickjs-worker':
    'vendor/minimax-code/packages/harness/src/agent-host/runner/ptc/quickjs-worker.ts',
  'browser-program-worker':
    'vendor/minimax-code/packages/local-runtime-v2/src/service/browser-use/program/browser-program-worker.ts',
  'host-runner':
    'vendor/minimax-code/packages/local-runtime-v2/src/service/miniapp/process/node-runtime/host-runner.ts',
};

const allEntries = {
  ...productionCoreEntries,
  ...sharedCoreEntries,
  ...standaloneWorkerEntries,
};

for (const [name, relPath] of Object.entries(allEntries)) {
  const fullPath = path.join(root, relPath);
  if (!existsSync(fullPath)) {
    throw new Error(`Missing core build entry "${name}": ${relPath}`);
  }
}

const externalModules = [
  'better-sqlite3',
  '@mariozechner/clipboard',
  '@vscode/ripgrep',
  '@larksuiteoapi/node-sdk',
  'electron',
];

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

const version = rootManifest.version ?? '0.1.0';
const commonDefines = {
  __CLI_VERSION__: JSON.stringify(version),
  __CLI_CHANNEL__: '"source"',
  __IS_NPM_BUILD__: 'true',
  __BUILD_PROFILE__: '"tiny-bunny"',
  __TUI_BUILD_ENV__: '"prod"',
  __TUI_BUILD_VARIANT__: '"standard"',
  __TUI_NPM_DIST_TAG__: '"latest"',
};

const [sharedResult, productionCoreResults, workerResults] = await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: sharedCoreEntries,
    external: externalModules,
    outdir,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    sourcemap: true,
    chunkNames: 'chunks/[name]-[hash]',
    banner: { js: bundleBanner },
    plugins: [sourcePlugin],
    metafile: true,
    define: {
      'import.meta.url': '__tb_bundleEntryUrl',
      __TINY_BUNNY_CORE_VERIFY_BUILD__: 'true',
      ...commonDefines,
    },
    logLevel: 'info',
  }),
  Promise.all(
    Object.entries(productionCoreEntries).map(([name, relPath]) =>
      build({
        absWorkingDir: root,
        entryPoints: { [name]: relPath },
        external: externalModules,
        outdir,
        bundle: true,
        splitting: false,
        minifySyntax: true,
        format: 'esm',
        platform: 'node',
        target: 'node24',
        sourcemap: true,
        banner: { js: standaloneBanner },
        plugins: [sourcePlugin],
        metafile: true,
        define: {
          __TINY_BUNNY_CORE_VERIFY_BUILD__: 'false',
          ...commonDefines,
        },
        logLevel: 'info',
      }),
    ),
  ),
  Promise.all(
    Object.entries(standaloneWorkerEntries).map(([name, relPath]) =>
      build({
        absWorkingDir: root,
        entryPoints: { [name]: relPath },
        external: externalModules,
        outdir,
        bundle: true,
        splitting: false,
        format: 'esm',
        platform: 'node',
        target: 'node24',
        sourcemap: true,
        banner: { js: standaloneBanner },
        plugins: [sourcePlugin],
        metafile: true,
        define: {
          __TINY_BUNNY_CORE_VERIFY_BUILD__: 'false',
          ...commonDefines,
        },
        logLevel: 'info',
      }),
    ),
  ),
]);

const mergedMetafile = {
  inputs: Object.assign(
    {},
    sharedResult.metafile.inputs,
    ...productionCoreResults.map((item) => item.metafile.inputs),
    ...workerResults.map((item) => item.metafile.inputs),
  ),
  outputs: Object.assign(
    {},
    sharedResult.metafile.outputs,
    ...productionCoreResults.map((item) => item.metafile.outputs),
    ...workerResults.map((item) => item.metafile.outputs),
  ),
};

// Copy local-runtime + local-runtime-v2 canonical assets (agents, prompts, skills, models-dev catalog).
copyLocalRuntimeAssets({
  repositoryRoot: vendorRoot,
  outputDir: outdir,
  filter: shouldCopyTuiRuntimeResource,
  excludedBuiltinSkillNames: [],
});

// Copy sandbox-runtime platform vendor binaries when present.
for (const name of ['seccomp', 'srt-win', 'java-proxy-agent']) {
  const src = path.join(vendorRoot, 'third_party/sandbox-runtime/vendor', name);
  if (existsSync(src)) {
    cpSync(src, path.join(outdir, 'vendor', name), { recursive: true });
  }
}

// Copy WASM sidecars expected beside bundled modules.
const piRequire = createRequire(
  path.join(
    vendorRoot,
    'third_party/pi-mono/packages/coding-agent/package.json',
  ),
);
const photonWasm = piRequire.resolve(
  '@silvia-odwyer/photon-node/photon_rs_bg.wasm',
);
cpSync(photonWasm, path.join(outdir, 'photon_rs_bg.wasm'));

const localRuntimeV2Require = createRequire(
  path.join(vendorRoot, 'packages/local-runtime-v2/package.json'),
);
const quickJsRequire = createRequire(
  localRuntimeV2Require.resolve('quickjs-emscripten'),
);
const quickJsWasm = quickJsRequire.resolve(
  '@jitl/quickjs-wasmfile-release-sync/wasm',
);
cpSync(quickJsWasm, path.join(outdir, 'emscripten-module.wasm'));

writeFileSync(
  path.join(outdir, 'package.json'),
  JSON.stringify(
    {
      name: '@tiny-bunny/core-bundle',
      version,
      type: 'module',
      private: true,
    },
    null,
    2,
  ) + '\n',
);

writeFileSync(
  path.join(outdir, 'metafile.json'),
  JSON.stringify(mergedMetafile, null, 2) + '\n',
);

console.log(
  `Built Tiny Bunny Core ${version} (${Object.keys(allEntries).length} entries, ${Object.keys(mergedMetafile.inputs).length} source inputs) -> ${path.relative(root, outdir)}`,
);
