import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { CoreManager } from '../src/core-manager.ts';
import {
  buildCoreChildEnv,
  findForbiddenProductionFlag,
  isBlockedProductionEnvKey,
  scrubBlockedProductionProcessEnv,
} from '../src/env-guard.ts';

describe('Production Electron env/CLI guards and Core daemon attachment isolation', () => {
  const cleanupDirs: string[] = [];
  const cleanupServers: http.Server[] = [];
  const cleanupManagers: CoreManager[] = [];

  afterEach(async () => {
    while (cleanupManagers.length > 0) {
      await cleanupManagers.pop()?.stop();
    }
    while (cleanupServers.length > 0) {
      const server = cleanupServers.pop();
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects all --verify* and --offline* flag variants while permitting normal Chromium flags', () => {
    for (const forbidden of [
      '--verify',
      '--verify-h5',
      '--verify-m3-shell',
      '--verify-m4-shell',
      '--VERIFY_H5',
      '--verify=1',
      '--offline',
      '--offline=1',
      '--offlineMode=1',
      '--OFFLINE_TEST',
    ]) {
      assert.equal(
        findForbiddenProductionFlag(['dist/electron/main.js', forbidden]),
        forbidden,
      );
    }

    assert.equal(
      findForbiddenProductionFlag([
        'dist/electron/main.js',
        '--user-data-dir=/tmp/tb',
        '--no-sandbox',
        '--enable-logging',
      ]),
      undefined,
    );
  });

  it('strips blocked test/offline/verify/core-entry env vars case-insensitively', () => {
    const poisoned: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      TINY_BUNNY_OFFLINE_TEST_EXECUTOR: '1',
      tiny_bunny_offline_test_executor: '1',
      TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR: '1',
      TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL: '1',
      TINY_BUNNY_CORE_ENTRY: '/tmp/hijack.js',
      TINY_BUNNY_ALLOW_MULTI_INSTANCE: '1',
      TINY_BUNNY_MINIAPP_SAMPLES_DIR: '/tmp/samples',
      MINIMAX_PROFILE: 'dev',
      TINY_BUNNY_ENABLE_RUNTIME: '1',
    };

    assert.equal(
      isBlockedProductionEnvKey('tiny_bunny_offline_test_executor'),
      true,
    );
    assert.equal(isBlockedProductionEnvKey('TINY_BUNNY_ENABLE_RUNTIME'), false);

    const childEnv = buildCoreChildEnv(poisoned, '/tmp/isolated-data', {
      TINY_BUNNY_OFFLINE_TEST_EXECUTOR: '1',
    });
    assert.equal(childEnv.TINY_BUNNY_OFFLINE_TEST_EXECUTOR, undefined);
    assert.equal(childEnv.tiny_bunny_offline_test_executor, undefined);
    assert.equal(childEnv.TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR, undefined);
    assert.equal(childEnv.TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL, undefined);
    assert.equal(childEnv.TINY_BUNNY_CORE_ENTRY, undefined);
    assert.equal(childEnv.TINY_BUNNY_ALLOW_MULTI_INSTANCE, undefined);
    assert.equal(childEnv.TINY_BUNNY_MINIAPP_SAMPLES_DIR, undefined);
    assert.equal(childEnv.MINIMAX_PROFILE, undefined);
    assert.equal(childEnv.TINY_BUNNY_ENABLE_RUNTIME, '1');
    assert.equal(childEnv.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(childEnv.TINY_BUNNY_DATA_DIR, '/tmp/isolated-data');

    const removed = scrubBlockedProductionProcessEnv(poisoned);
    assert.ok(removed.includes('TINY_BUNNY_OFFLINE_TEST_EXECUTOR'));
    assert.ok(removed.includes('tiny_bunny_offline_test_executor'));
    assert.equal(poisoned.TINY_BUNNY_OFFLINE_TEST_EXECUTOR, undefined);
    assert.equal(poisoned.TINY_BUNNY_ENABLE_RUNTIME, '1');
  });

  it('refuses to attach production CoreManager to a running verification/offline-test Core daemon without removing its ipc.json', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'tiny-bunny-prod-attach-'));
    cleanupDirs.push(dataDir);

    const server = http.createServer((req, res) => {
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            pid: process.pid,
            mode: 'offline',
            verifyBuild: true,
            offlineTestExecutorEnabled: true,
            cursor: '0',
            startedAt: new Date().toISOString(),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanupServers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (server.address() as AddressInfo).port;

    const ipcPath = path.join(dataDir, 'ipc.json');
    const ipcPayload = JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      origin: `http://127.0.0.1:${port}`,
      port,
      ownerToken: 'verify-tok',
    });
    writeFileSync(ipcPath, ipcPayload, 'utf8');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    await assert.rejects(
      () => cm.ensureRunning(),
      /Refusing to attach production Electron to verification\/offline-test Core daemon/,
    );
    assert.equal(
      existsSync(ipcPath),
      true,
      'must not delete live verification daemon ipc.json',
    );
    assert.equal(readFileSync(ipcPath, 'utf8'), ipcPayload);
  });
});
