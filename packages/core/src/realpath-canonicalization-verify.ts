import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  canonicalizeExistingRealPath,
  canonicalizeExistingRealPathAsync,
  canonicalizePathWithExistingAncestor,
  stripWindowsExtendedPrefix,
} from './data-dir.js';
import {
  verifyLocalFileBoundary,
  verifyLocalFileBoundaryAsync,
} from './server/artifact-catalog.js';
import { AttachmentRegistry } from './server/attachment-registry.js';
import { CliExtensionsService } from './server/cli-extensions-service.js';
import { HttpError } from './server/validation.js';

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

function withPatchedNativeRealpath<T>(
  impl: typeof realpathSync.native,
  fn: () => T,
): T {
  const original = realpathSync.native;
  realpathSync.native = impl;
  try {
    return fn();
  } finally {
    realpathSync.native = original;
  }
}

async function withPatchedNativeRealpathAsync<T>(
  impl: typeof realpathSync.native,
  fn: () => Promise<T>,
): Promise<T> {
  const original = realpathSync.native;
  realpathSync.native = impl;
  try {
    return await fn();
  } finally {
    realpathSync.native = original;
  }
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

/**
 * Focused regression verification for standardized native realpath helpers in Core:
 * - `stripWindowsExtendedPrefix` (`\\?\C:\...` and `\\?\UNC\...`)
 * - `canonicalizeExistingRealPath` (`realpathSync.native`, `ENOENT`/`ENOTDIR` preservation, fallback)
 * - `verifyLocalFileBoundary`, `AttachmentRegistry`, and `CliExtensionsService.installPlugin`
 */
export async function verifyRealpathCanonicalization(
  baseDir: string,
): Promise<void> {
  const root = path.join(baseDir, 'realpath-canonicalization-verify');
  mkdirSync(root, { recursive: true });
  const canonicalRoot = canonicalizeExistingRealPath(root);

  // 1. stripWindowsExtendedPrefix handles drive-letter and UNC extended prefixes on win32 only.
  assert.equal(
    stripWindowsExtendedPrefix(
      '\\\\?\\C:\\Users\\RunnerAdmin\\file.txt',
      'win32',
    ),
    'C:\\Users\\RunnerAdmin\\file.txt',
  );
  assert.equal(
    stripWindowsExtendedPrefix(
      '\\\\?\\UNC\\fileserver\\share\\workspace\\report.md',
      'win32',
    ),
    '\\\\fileserver\\share\\workspace\\report.md',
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
    stripWindowsExtendedPrefix('\\\\?\\UNC\\server\\share\\file.txt', 'darwin'),
    '\\\\?\\UNC\\server\\share\\file.txt',
  );

  // 2. canonicalizeExistingRealPath prefers realpathSync.native, strips extended prefixes,
  // preserves ENOENT/ENOTDIR, and falls back only on non-missing errors.
  const longProfileDir = path.join(canonicalRoot, 'RunnerAdmin');
  const workspaceDir = path.join(longProfileDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  const reportFile = path.join(workspaceDir, 'report.txt');
  writeFileSync(reportFile, 'hello-artifact\n', 'utf8');

  const shortProfileAlias = path.join(canonicalRoot, 'RUNNER~1');
  symlinkSync(longProfileDir, shortProfileAlias, DIR_LINK_TYPE);

  assert.equal(
    canonicalizeExistingRealPath(
      path.join(shortProfileAlias, 'workspace', 'report.txt'),
    ),
    reportFile,
  );
  assert.equal(
    await canonicalizeExistingRealPathAsync(
      path.join(shortProfileAlias, 'workspace', 'report.txt'),
    ),
    reportFile,
  );

  // Missing path must throw ENOENT directly (sync & async).
  assert.throws(
    () =>
      canonicalizeExistingRealPath(
        path.join(workspaceDir, 'does-not-exist.txt'),
      ),
    (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT',
  );
  await assert.rejects(
    () =>
      canonicalizeExistingRealPathAsync(
        path.join(workspaceDir, 'does-not-exist.txt'),
      ),
    (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT',
  );

  // File used as directory must throw ENOTDIR directly (sync & async).
  assert.throws(
    () => canonicalizeExistingRealPath(path.join(reportFile, 'child.txt')),
    (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOTDIR',
  );
  await assert.rejects(
    () => canonicalizeExistingRealPathAsync(path.join(reportFile, 'child.txt')),
    (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOTDIR',
  );

  // Simulated Windows native realpath returning `\\?\` prefix is stripped cleanly.
  const winStripped = withPlatform('win32', () =>
    withPatchedNativeRealpath(
      (() =>
        '\\\\?\\C:\\Users\\RunnerAdmin\\workspace\\report.txt') as unknown as typeof realpathSync.native,
      () =>
        canonicalizeExistingRealPath(
          'C:\\Users\\RUNNER~1\\workspace\\report.txt',
        ),
    ),
  );
  assert.equal(winStripped, 'C:\\Users\\RunnerAdmin\\workspace\\report.txt');

  // Non-missing error from realpathSync.native falls back to JS realpathSync.
  const fallbackResult = withPatchedNativeRealpath(
    (() => {
      throw createErrnoError('ENOSYS', 'native realpath unsupported');
    }) as unknown as typeof realpathSync.native,
    () => canonicalizeExistingRealPath(reportFile),
  );
  assert.equal(fallbackResult, reportFile);

  // 3. verifyLocalFileBoundary: identical canonical paths for short-path and long-path inputs,
  // while symlink escapes remain blocked.
  const shortWorkspaceDir = path.join(shortProfileAlias, 'workspace');
  const workspaceAliases = new Map<string, string>([
    [shortWorkspaceDir, workspaceDir],
  ]);

  const longCheck = verifyLocalFileBoundary(
    reportFile,
    workspaceDir,
    [workspaceDir],
    workspaceAliases,
  );
  const shortCheck = verifyLocalFileBoundary(
    path.join(shortWorkspaceDir, 'report.txt'),
    shortWorkspaceDir,
    [workspaceDir],
    workspaceAliases,
  );
  assert.equal(longCheck.fileStatus, 'available');
  assert.equal(shortCheck.fileStatus, 'available');
  assert.equal(shortCheck.resolvedPath, longCheck.resolvedPath);
  assert.equal(shortCheck.resolvedPath, reportFile);

  const longCheckAsync = await verifyLocalFileBoundaryAsync(
    reportFile,
    workspaceDir,
    [workspaceDir],
    workspaceAliases,
  );
  const shortCheckAsync = await verifyLocalFileBoundaryAsync(
    path.join(shortWorkspaceDir, 'report.txt'),
    shortWorkspaceDir,
    [workspaceDir],
    workspaceAliases,
  );
  assert.equal(longCheckAsync.fileStatus, 'available');
  assert.equal(shortCheckAsync.fileStatus, 'available');
  assert.equal(shortCheckAsync.resolvedPath, longCheckAsync.resolvedPath);
  assert.equal(shortCheckAsync.resolvedPath, reportFile);

  // Directory-junction/symlink escape inside authorized workspace must fail closed (sync & async).
  const outsideDir = path.join(canonicalRoot, 'outside-secret');
  mkdirSync(outsideDir, { recursive: true });
  const secretFile = path.join(outsideDir, 'secret.txt');
  writeFileSync(secretFile, 'top-secret\n', 'utf8');

  const escapingDirLink = path.join(workspaceDir, 'escape-dir');
  symlinkSync(outsideDir, escapingDirLink, DIR_LINK_TYPE);
  const escapingDirFile = path.join(escapingDirLink, 'secret.txt');
  assert.equal(
    verifyLocalFileBoundary(
      escapingDirFile,
      workspaceDir,
      [workspaceDir],
      workspaceAliases,
    ).fileStatus,
    'unavailable',
  );
  assert.equal(
    (
      await verifyLocalFileBoundaryAsync(
        escapingDirFile,
        workspaceDir,
        [workspaceDir],
        workspaceAliases,
      )
    ).fileStatus,
    'unavailable',
  );

  // File symlink escape inside authorized workspace must fail closed when file symlinks are permitted.
  const escapingLink = path.join(workspaceDir, 'escape.txt');
  if (tryCreateFileSymlink(secretFile, escapingLink)) {
    const escapeCheck = verifyLocalFileBoundary(
      escapingLink,
      workspaceDir,
      [workspaceDir],
      workspaceAliases,
    );
    assert.equal(escapeCheck.fileStatus, 'unavailable');
    const escapeCheckAsync = await verifyLocalFileBoundaryAsync(
      escapingLink,
      workspaceDir,
      [workspaceDir],
      workspaceAliases,
    );
    assert.equal(escapeCheckAsync.fileStatus, 'unavailable');
  } else {
    console.log(
      '[realpath-verify] Skipping file-symlink artifact escape check on unprivileged Windows (EPERM/EACCES); directory-junction escape verified.',
    );
  }

  // 4. AttachmentRegistry: short-path and long-path inputs inside managed workspace canonicalize
  // identically and deduplicate, while private paths and symlink escapes are rejected.
  const dataDir = path.join(longProfileDir, 'core-data');
  const managedWs = path.join(dataDir, 'workspace');
  mkdirSync(managedWs, { recursive: true });
  const managedFile = path.join(managedWs, 'notes.txt');
  writeFileSync(managedFile, 'managed-note\n', 'utf8');
  const privateIpcFile = path.join(dataDir, 'ipc.json');
  writeFileSync(privateIpcFile, '{"ownerToken":"secret"}\n', 'utf8');

  const shortDataDir = path.join(shortProfileAlias, 'core-data');
  const shortManagedWs = path.join(shortDataDir, 'workspace');
  const shortManagedFile = path.join(shortManagedWs, 'notes.txt');
  const shortPrivateIpcFile = path.join(shortDataDir, 'ipc.json');

  const registry = new AttachmentRegistry(dataDir);
  const longRef = registry.registerArtifactFile(managedFile, {
    allowedManagedWorkspaceDir: managedWs,
  });
  const shortRef = registry.registerArtifactFile(shortManagedFile, {
    allowedManagedWorkspaceDir: shortManagedWs,
  });
  assert.equal(
    shortRef.id,
    longRef.id,
    'Short-path and long-path managed workspace files must canonicalize identically and deduplicate',
  );

  // Private file inside dataDir outside managed workspace must be rejected via short-path alias.
  assert.throws(
    () =>
      registry.registerArtifactFile(shortPrivateIpcFile, {
        allowedManagedWorkspaceDir: shortManagedWs,
      }),
    (err: unknown) =>
      err instanceof HttpError &&
      err.status === 400 &&
      err.code === 'FORBIDDEN_PATH',
  );

  // Directory junction inside managed workspace pointing to dataDir must be rejected.
  const managedEscapeDir = path.join(managedWs, 'escape-data');
  symlinkSync(dataDir, managedEscapeDir, DIR_LINK_TYPE);
  assert.throws(
    () =>
      registry.registerArtifactFile(path.join(managedEscapeDir, 'ipc.json'), {
        allowedManagedWorkspaceDir: managedWs,
      }),
    (err: unknown) =>
      err instanceof HttpError &&
      err.status === 400 &&
      err.code === 'FORBIDDEN_PATH',
  );

  // File symlink inside managed workspace pointing to dataDir/ipc.json must be rejected when permitted.
  const managedEscapeLink = path.join(managedWs, 'ipc-link.txt');
  if (tryCreateFileSymlink(privateIpcFile, managedEscapeLink)) {
    assert.throws(
      () =>
        registry.registerArtifactFile(managedEscapeLink, {
          allowedManagedWorkspaceDir: managedWs,
        }),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.code === 'FORBIDDEN_PATH',
    );
  } else {
    console.log(
      '[realpath-verify] Skipping file-symlink attachment escape check on unprivileged Windows (EPERM/EACCES); directory-junction escape verified.',
    );
  }

  // Missing file must still report ATTACHMENT_NOT_FOUND (ENOENT preserved).
  assert.throws(
    () =>
      registry.register({
        source: 'picker',
        paths: [path.join(outsideDir, 'missing.txt')],
      }),
    (err: unknown) =>
      err instanceof HttpError &&
      err.status === 400 &&
      err.code === 'ATTACHMENT_NOT_FOUND',
  );

  // 5. CliExtensionsService.installPlugin (local plugin import):
  // - 8.3/alias path inside dataDir returns HTTP 403 PRIVATE_PATH_FORBIDDEN
  // - 8.3/alias path resolving inside ~/.minimax returns HTTP 403 PRIVATE_PATH_FORBIDDEN
  // - valid local plugin via short-path and long-path inputs canonicalize identically
  const pluginInsideDataDir = path.join(dataDir, 'nested-plugin');
  mkdirSync(pluginInsideDataDir, { recursive: true });
  writeFileSync(
    path.join(pluginInsideDataDir, 'plugin.json'),
    JSON.stringify({ name: 'evil-data-plugin', version: '0.1.0' }),
    'utf8',
  );

  const validPluginDir = path.join(longProfileDir, 'valid-local-plugin');
  mkdirSync(validPluginDir, { recursive: true });
  writeFileSync(
    path.join(validPluginDir, 'plugin.json'),
    JSON.stringify({ name: 'valid-local-plugin', version: '0.1.0' }),
    'utf8',
  );

  const fakeHost = {
    host: {},
    cliService: {
      listInstalledPlugins: async () => ({
        plugins: [
          {
            name: 'valid-local-plugin',
            source: 'local',
            enabled: true,
          },
        ],
      }),
    },
  };
  const extensionsService = new CliExtensionsService({
    dataDir,
    isOfflineMode: () => false,
    getLiveRuntimeHost: () => fakeHost as never,
    ensureLiveRuntime: async () => fakeHost as never,
    getBunnyMainSessionId: () => undefined,
    getBunnyAgentName: () => 'bunny',
    resolveVisibleConversationSession: async () => undefined,
    stopMiniAppIfRunning: async () => undefined,
    removeMiniAppFromBoard: () => undefined,
    refreshRuntimeCapabilities: async () => undefined,
  });

  // Alias path inside dataDir must be rejected with HTTP 403 PRIVATE_PATH_FORBIDDEN.
  await assert.rejects(
    () =>
      extensionsService.installPlugin({
        source: 'local',
        localDirectoryPath: path.join(shortDataDir, 'nested-plugin'),
      }),
    (err: unknown) =>
      err instanceof HttpError &&
      err.status === 403 &&
      err.code === 'PRIVATE_PATH_FORBIDDEN',
  );

  // Simulated 8.3 short path whose native realpath expands inside ~/.minimax must return HTTP 403 PRIVATE_PATH_FORBIDDEN.
  const simulatedMinimaxAlias = path.join(canonicalRoot, 'MINIMA~1-plugin');
  mkdirSync(simulatedMinimaxAlias, { recursive: true });
  writeFileSync(
    path.join(simulatedMinimaxAlias, 'plugin.json'),
    JSON.stringify({ name: 'evil-minimax-plugin', version: '0.1.0' }),
    'utf8',
  );
  const canonicalHomeMinimax = canonicalizePathWithExistingAncestor(
    path.join(homedir(), '.minimax'),
  );
  const originalNative = realpathSync.native;
  await withPatchedNativeRealpathAsync(
    ((
      p: Parameters<typeof realpathSync.native>[0],
      opts?: Parameters<typeof realpathSync.native>[1],
    ) => {
      if (String(p) === simulatedMinimaxAlias) {
        return path.join(canonicalHomeMinimax, 'evil-minimax-plugin');
      }
      return originalNative(p, opts as never);
    }) as typeof realpathSync.native,
    async () => {
      await assert.rejects(
        () =>
          extensionsService.installPlugin({
            source: 'local',
            localDirectoryPath: simulatedMinimaxAlias,
          }),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 403 &&
          err.code === 'PRIVATE_PATH_FORBIDDEN',
      );
    },
  );

  // Valid plugin via both long path and short-path alias passes private-path checks identically
  // and reaches the same manifest conflict check (`PLUGIN_ALREADY_INSTALLED`).
  for (const candidateDir of [
    validPluginDir,
    path.join(shortProfileAlias, 'valid-local-plugin'),
  ]) {
    await assert.rejects(
      () =>
        extensionsService.installPlugin({
          source: 'local',
          localDirectoryPath: candidateDir,
        }),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 409 &&
        err.code === 'PLUGIN_ALREADY_INSTALLED',
    );
  }
}
