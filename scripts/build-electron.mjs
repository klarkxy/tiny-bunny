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
const outdir = path.join(root, 'dist/electron');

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
    '@tiny-bunny/shared-contract/mock-data',
    path.join(root, 'packages/shared-contract/src/mock-data.ts'),
  ],
  [
    '@tiny-bunny/core-contract',
    path.join(root, 'packages/core-contract/src/index.ts'),
  ],
]);

const workspaceSourcePlugin = {
  name: 'tiny-bunny-electron-workspace-sources',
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

const mainEntry = path.join(root, 'packages/electron/src/main.ts');
const preloadEntry = path.join(root, 'packages/electron/src/preload.ts');
const miniAppPreloadEntry = path.join(
  root,
  'packages/electron/src/miniapp-preload.ts',
);
for (const entry of [mainEntry, preloadEntry, miniAppPreloadEntry]) {
  if (!existsSync(entry)) {
    throw new Error(
      `Missing Electron build entry: ${path.relative(root, entry)}`,
    );
  }
}

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: [mainEntry],
    outfile: path.join(outdir, 'main.js'),
    external: ['electron'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    sourcemap: true,
    plugins: [workspaceSourcePlugin],
    logLevel: 'info',
  }),
  // Sandboxed Electron preload scripts must be CommonJS (.cjs) so contextIsolation + sandbox works reliably.
  build({
    absWorkingDir: root,
    entryPoints: [preloadEntry],
    outfile: path.join(outdir, 'preload.cjs'),
    external: ['electron'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    sourcemap: true,
    plugins: [workspaceSourcePlugin],
    logLevel: 'info',
  }),
  build({
    absWorkingDir: root,
    entryPoints: [miniAppPreloadEntry],
    outfile: path.join(outdir, 'miniapp-preload.cjs'),
    external: ['electron'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    sourcemap: true,
    plugins: [workspaceSourcePlugin],
    logLevel: 'info',
  }),
]);

writeFileSync(
  path.join(outdir, 'package.json'),
  JSON.stringify(
    {
      name: '@tiny-bunny/electron-bundle',
      version,
      type: 'module',
      private: true,
    },
    null,
    2,
  ) + '\n',
);

console.log(
  `Built Tiny Bunny Electron ${version} (main.js + preload.cjs + miniapp-preload.cjs) -> ${path.relative(root, outdir)}`,
);
