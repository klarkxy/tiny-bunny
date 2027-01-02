import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import { MainLocalPluginSelectionStore } from '../src/local-plugin-selection-store.ts';
import {
  canonicalizeExistingRealPath,
  canonicalizePathWithExistingAncestor,
  isSameOrSubpath,
  stripWindowsExtendedPrefix,
} from '../src/path-utils.ts';

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

function tryCreateFileSymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, 'file');
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (
      process.platform === 'win32' &&
      (code === 'EPERM' || code === 'EACCES')
    ) {
      return false;
    }
    throw err;
  }
}

function createErrnoError(
  code: string,
  message: string,
): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
  try {
    return fn();
  } finally {
    if (descriptor) {
      Object.defineProperty(process, 'platform', descriptor);
    }
  }
}

describe('Electron native realpath helpers and local plugin validation', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    mock.restoreAll();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stripWindowsExtendedPrefix normalizes drive and UNC extended prefixes on win32 only', () => {
    assert.equal(
      stripWindowsExtendedPrefix(
        '\\\\?\\C:\\Users\\RunnerAdmin\\workspace\\file.txt',
        'win32',
      ),
      'C:\\Users\\RunnerAdmin\\workspace\\file.txt',
    );
    assert.equal(
      stripWindowsExtendedPrefix(
        '\\\\?\\UNC\\fileserver\\share\\plugins\\demo',
        'win32',
      ),
      '\\\\fileserver\\share\\plugins\\demo',
    );
    assert.equal(
      stripWindowsExtendedPrefix('C:\\Users\\RunnerAdmin\\file.txt', 'win32'),
      'C:\\Users\\RunnerAdmin\\file.txt',
    );
    assert.equal(
      stripWindowsExtendedPrefix(
        '\\\\?\\C:\\Users\\RunnerAdmin\\file.txt',
        'linux',
      ),
      '\\\\?\\C:\\Users\\RunnerAdmin\\file.txt',
    );
    assert.equal(
      stripWindowsExtendedPrefix(
        '\\\\?\\UNC\\server\\share\\file.txt',
        'darwin',
      ),
      '\\\\?\\UNC\\server\\share\\file.txt',
    );
  });

  it('canonicalizeExistingRealPath uses realpathSync.native, strips extended prefixes, and preserves ENOENT/ENOTDIR', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tb-electron-path-utils-'));
    cleanupDirs.push(root);
    const canonicalRoot = canonicalizeExistingRealPath(root);

    const longDir = path.join(canonicalRoot, 'RunnerAdmin');
    mkdirSync(longDir, { recursive: true });
    const filePath = path.join(longDir, 'sample.txt');
    writeFileSync(filePath, 'ok\n', 'utf8');

    const shortAlias = path.join(canonicalRoot, 'RUNNER~1');
    symlinkSync(longDir, shortAlias, DIR_LINK_TYPE);

    assert.equal(
      canonicalizeExistingRealPath(path.join(shortAlias, 'sample.txt')),
      filePath,
    );

    assert.throws(
      () => canonicalizeExistingRealPath(path.join(longDir, 'missing.txt')),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT',
    );
    assert.throws(
      () => canonicalizeExistingRealPath(path.join(filePath, 'nested.txt')),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOTDIR',
    );

    // Strips \\?\ and \\?\UNC\ returned by realpathSync.native on win32.
    const nativeMock = mock.method(
      realpathSync,
      'native',
      () => '\\\\?\\UNC\\fileserver\\share\\RunnerAdmin\\sample.txt',
    );
    const strippedUnc = withPlatform('win32', () =>
      canonicalizeExistingRealPath(
        '\\\\fileserver\\share\\RUNNER~1\\sample.txt',
      ),
    );
    assert.equal(strippedUnc, '\\\\fileserver\\share\\RunnerAdmin\\sample.txt');
    assert.equal(nativeMock.mock.callCount(), 1);
    nativeMock.mock.restore();

    // Falls back to JS realpathSync only on non-missing errors.
    mock.method(realpathSync, 'native', () => {
      throw createErrnoError('ENOSYS', 'native realpath unavailable');
    });
    assert.equal(canonicalizeExistingRealPath(filePath), filePath);
  });

  it('canonicalizePathWithExistingAncestor and isSameOrSubpath normalize aliases and non-existent descendants', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tb-electron-ancestor-'));
    cleanupDirs.push(root);
    const canonicalRoot = canonicalizeExistingRealPath(root);

    const longDir = path.join(canonicalRoot, 'RunnerAdmin');
    mkdirSync(longDir, { recursive: true });
    const shortAlias = path.join(canonicalRoot, 'RUNNER~1');
    symlinkSync(longDir, shortAlias, DIR_LINK_TYPE);

    assert.equal(
      canonicalizePathWithExistingAncestor(
        path.join(shortAlias, 'future', 'nested'),
      ),
      path.join(longDir, 'future', 'nested'),
    );
    assert.equal(
      isSameOrSubpath(path.join(shortAlias, 'future'), longDir),
      true,
    );
    assert.equal(
      isSameOrSubpath(path.join(canonicalRoot, 'RunnerAdmin..other'), longDir),
      false,
    );
  });

  it('MainLocalPluginSelectionStore canonicalizes short/long plugin paths identically and blocks private/symlink escapes', (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'tb-electron-plugin-sel-'));
    cleanupDirs.push(root);
    const canonicalRoot = canonicalizeExistingRealPath(root);

    const longDir = path.join(canonicalRoot, 'RunnerAdmin');
    const coreDataDir = path.join(longDir, 'core-data');
    const validPluginDir = path.join(longDir, 'demo-plugin');
    mkdirSync(coreDataDir, { recursive: true });
    mkdirSync(validPluginDir, { recursive: true });
    writeFileSync(
      path.join(validPluginDir, 'plugin.json'),
      JSON.stringify({ name: 'demo-plugin', version: '0.1.0' }),
      'utf8',
    );

    const shortAlias = path.join(canonicalRoot, 'RUNNER~1');
    symlinkSync(longDir, shortAlias, DIR_LINK_TYPE);

    const store = new MainLocalPluginSelectionStore();
    const longSel = store.registerSelectedDirectory(
      validPluginDir,
      coreDataDir,
    );
    const shortSel = store.registerSelectedDirectory(
      path.join(shortAlias, 'demo-plugin'),
      path.join(shortAlias, 'core-data'),
    );
    const longCanonical = store.consumeSelection(longSel.packageSelectionId);
    const shortCanonical = store.consumeSelection(shortSel.packageSelectionId);
    assert.equal(shortCanonical, longCanonical);
    assert.equal(shortCanonical, validPluginDir);

    // Plugin inside coreDataDir via short-path alias must be rejected.
    const pluginInCoreData = path.join(coreDataDir, 'inside-core');
    mkdirSync(pluginInCoreData, { recursive: true });
    writeFileSync(
      path.join(pluginInCoreData, 'plugin.json'),
      JSON.stringify({ name: 'inside-core', version: '0.1.0' }),
      'utf8',
    );
    assert.throws(
      () =>
        store.registerSelectedDirectory(
          path.join(shortAlias, 'core-data', 'inside-core'),
          coreDataDir,
        ),
      /不能导入核心数据目录内的路径/,
    );

    // Direct symlink/junction plugin directory must be rejected.
    const symlinkPluginDir = path.join(canonicalRoot, 'linked-plugin');
    symlinkSync(validPluginDir, symlinkPluginDir, DIR_LINK_TYPE);
    assert.throws(
      () => store.registerSelectedDirectory(symlinkPluginDir, coreDataDir),
      /不支持直接导入符号链接目录/,
    );

    // Escaping manifest via directory junction (.minimax-plugin -> outside dir) must be rejected
    // (works without elevated symlink privileges on Windows).
    const escapingJunctionPlugin = path.join(
      longDir,
      'escape-junction-manifest-plugin',
    );
    mkdirSync(escapingJunctionPlugin, { recursive: true });
    symlinkSync(
      validPluginDir,
      path.join(escapingJunctionPlugin, '.minimax-plugin'),
      DIR_LINK_TYPE,
    );
    assert.throws(
      () =>
        store.registerSelectedDirectory(escapingJunctionPlugin, coreDataDir),
      /缺少有效的插件清单文件/,
    );

    // Escaping file symlink manifest must be rejected when file symlinks are permitted.
    const escapingManifestPlugin = path.join(longDir, 'escape-manifest-plugin');
    mkdirSync(escapingManifestPlugin, { recursive: true });
    if (
      tryCreateFileSymlink(
        path.join(validPluginDir, 'plugin.json'),
        path.join(escapingManifestPlugin, 'plugin.json'),
      )
    ) {
      assert.throws(
        () =>
          store.registerSelectedDirectory(escapingManifestPlugin, coreDataDir),
        /缺少有效的插件清单文件/,
      );
    } else {
      t.diagnostic(
        'Skipped file-symlink manifest escape check on unprivileged Windows (EPERM/EACCES); directory-junction escape verified.',
      );
    }

    // Simulated 8.3 path expanding inside ~/.minimax must be rejected.
    const minimaxAliasPlugin = path.join(canonicalRoot, 'MINIMA~1-plugin');
    mkdirSync(minimaxAliasPlugin, { recursive: true });
    writeFileSync(
      path.join(minimaxAliasPlugin, 'plugin.json'),
      JSON.stringify({ name: 'evil-minimax', version: '0.1.0' }),
      'utf8',
    );
    const canonicalHomeMinimax = canonicalizePathWithExistingAncestor(
      path.join(homedir(), '.minimax'),
    );
    const originalNative = realpathSync.native;
    mock.method(
      realpathSync,
      'native',
      (
        p: Parameters<typeof realpathSync.native>[0],
        opts?: Parameters<typeof realpathSync.native>[1],
      ) => {
        if (String(p) === minimaxAliasPlugin) {
          return path.join(canonicalHomeMinimax, 'evil-minimax');
        }
        return originalNative(p, opts as never);
      },
    );
    assert.throws(
      () => store.registerSelectedDirectory(minimaxAliasPlugin, coreDataDir),
      /\.minimax/u,
    );
  });
});
