import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADVANCED_IPC_CHANNELS,
  filterIpcInvokeHandlers,
  IPC_CHANNELS,
  isAdvancedIpcEnabled,
} from '../src/channels.ts';
import {
  assertSafeElectronDataDir,
  CoreManager,
  resolveAppRepoRootFromDir,
  resolveElectronDataDir,
  resolveShellFallbackDataDir,
} from '../src/core-manager.ts';
import { createDraftStore } from '../src/draft-store.ts';
import {
  buildMiniAppPartition,
  clearMiniAppPartitionStorage,
} from '../src/miniapp-partition.ts';
import { assertSafePathSegment } from '../src/swarm-workers-validation.ts';

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : undefined;
}

async function startMockServer(options: {
  ownerToken: string;
  onRequest: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    body: unknown,
  ) => boolean | Promise<boolean>;
}) {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.headers.authorization !== `Bearer ${options.ownerToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }));
      return;
    }
    const body =
      req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
        ? await readJsonBody(req)
        : undefined;
    requests.push({
      method: req.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      body,
    });
    if (req.method === 'GET' && url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          mode: 'offline',
          cursor: 'ev-0',
          startedAt: new Date().toISOString(),
        }),
      );
      return;
    }
    const handled = await options.onRequest(req, res, url, body);
    if (!handled) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'NOT_FOUND',
            message: `Route not found: ${req.method} ${url.pathname}`,
          },
        }),
      );
    }
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeIpcDescriptor(
  dataDir: string,
  port: number,
  ownerToken: string,
): void {
  writeFileSync(
    path.join(dataDir, 'ipc.json'),
    JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      origin: `http://127.0.0.1:${port}`,
      port,
      ownerToken,
    }),
    'utf8',
  );
}

describe('WP-E Electron hygiene (dataDir, two-step turn-over compat, IPC gating, history delete, MiniApp partition cleanup)', () => {
  const cleanupDirs: string[] = [];
  const cleanupServers: Array<{ close(): Promise<void> }> = [];
  const cleanupManagers: CoreManager[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  };

  const encryption = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret' as const,
    encryptString: (value: string) => Buffer.from(value).reverse(),
    decryptString: (value: Buffer) => value.reverse().toString(),
  };

  it('isolates encrypted draft snapshots and removes admitted sends before a renderer receipt', () => {
    const dir = makeTempDir('bunny-drafts-');
    const store = createDraftStore(dir, encryption);
    const row = {
      key: 'bunny',
      draft: '',
      sends: [
        { requestId: 'first', draft: 'secret message', folders: ['grant'] },
      ],
    };
    store.save(row);
    const file = path.join(dir, 'composer-drafts-v1.enc');
    const bytes = readFileSync(file);
    assert.ok(!bytes.includes('secret message'));
    assert.ok(!encryption.decryptString(bytes).includes('grant'));
    assert.equal(
      createDraftStore(dir, encryption).load()[0]?.sends[0]?.draft,
      'secret message',
    );
    assert.deepEqual(
      createDraftStore(makeTempDir('other-drafts-'), encryption).load(),
      [],
    );
    store.admit('miniapp:other', 'first');
    assert.equal(store.load()[0]?.sends.length, 1);
    store.admit('bunny', 'first');
    assert.deepEqual(createDraftStore(dir, encryption).load(), []);
    store.save({ ...row, draft: 'new edit' });
    store.save({ ...row, draft: 'latest edit' });
    store.dispose();
    const restored = createDraftStore(dir, encryption).load();
    assert.equal(restored[0]?.draft, 'latest edit');
    assert.deepEqual(restored[0]?.sends, []);
  });

  const draft = { key: 'bunny', draft: 'private', sends: [] };

  it('rejects malformed updates without overwriting valid drafts or using plaintext', async () => {
    const dir = makeTempDir('bunny-drafts-');
    const file = path.join(dir, 'composer-drafts-v1.enc');
    const unavailable = createDraftStore(dir, {
      ...encryption,
      isEncryptionAvailable: () => false,
    });
    assert.equal(await unavailable.save(draft), 'unavailable');
    assert.equal(unavailable.load()[0]?.draft, 'private');
    assert.ok(!existsSync(file));
    writeFileSync(file, 'corrupt');
    const store = createDraftStore(dir, encryption);
    assert.deepEqual(store.load(), []);
    assert.equal(await store.save(draft), 'saved');
    for (const patch of [
      { key: '../../other' },
      { sends: [null] },
      { draft: 5 },
      { detailDraft: [] },
      { sends: [{ requestId: 'x', draft: 123 }] },
    ]) {
      assert.equal(await store.save({ ...draft, ...patch }), 'failed');
    }
    const locked = createDraftStore(dir, {
      ...encryption,
      decryptString() {
        throw new Error('key locked');
      },
    });
    assert.equal(await locked.save({ ...draft, draft: 'new' }), 'unavailable');
    locked.dispose();
    assert.equal(createDraftStore(dir, encryption).load()[0]?.draft, 'private');
  });

  it('round trips large detail drafts and pending sends and clears only stale oversized replacements', async () => {
    const dir = makeTempDir('bunny-drafts-');
    const store = createDraftStore(dir, encryption);
    const large = 'x'.repeat(131073);
    const sends = Array.from({ length: 33 }, (_, i) => ({
      requestId: `id-${i}`,
      draft: i ? 'other' : large,
    }));
    const row = {
      ...draft,
      draft: large,
      detailDraft: large,
      previousDetailDraft: large,
      sends,
    };
    assert.equal(await store.save(row), 'saved');
    assert.deepEqual(createDraftStore(dir, encryption).load(), [row]);
    assert.equal(
      await store.save({ ...draft, key: 'miniapp:other', draft: 'separate' }),
      'saved',
    );
    const huge = '兔'.repeat(350000);
    for (const patch of [
      { draft: huge },
      { detailDraft: huge },
      { previousDetailDraft: huge },
      { sends: [{ requestId: 'new', draft: huge }] },
      {
        sends: Array.from({ length: 1025 }, (_, i) => ({
          requestId: `id-${i}`,
          draft: 'ok',
        })),
      },
    ]) {
      assert.equal(await store.save(draft), 'saved');
      const pending = store.save({ ...draft, draft: 'in flight' });
      assert.equal(await store.save({ ...draft, ...patch }), 'limit');
      assert.equal(await pending, 'limit');
      assert.deepEqual(
        createDraftStore(dir, encryption)
          .load()
          .map((entry) => entry.draft),
        ['separate'],
      );
    }
  });

  it('never evicts another conversation at aggregate byte or entry capacity', async () => {
    const dir = makeTempDir('bunny-drafts-');
    const store = createDraftStore(dir, encryption);
    const text = 'x'.repeat(600000);
    assert.equal(await store.save({ ...draft, draft: text }), 'saved');
    assert.equal(
      await store.save({ ...draft, key: 'miniapp:other', draft: text }),
      'limit',
    );
    assert.equal(createDraftStore(dir, encryption).load()[0]?.draft, text);
    for (let i = 1; i < 64; i++)
      assert.equal(
        await store.save({ ...draft, key: `miniapp:${i}` }),
        'saved',
      );
    assert.equal(await store.save({ ...draft, key: 'miniapp:extra' }), 'limit');
    assert.equal(createDraftStore(dir, encryption).load().length, 64);
    assert.equal(
      await store.save({ ...draft, key: 'miniapp:1', draft: text }),
      'limit',
    );
    assert.equal(createDraftStore(dir, encryption).load().length, 63);
    assert.equal(store.load()[0]?.draft, text);
  });

  it('resolves concurrent saves on flush, including shutdown and synchronous admission', async () => {
    const dir = makeTempDir('bunny-drafts-');
    const store = createDraftStore(dir, encryption);
    await store.save(draft);
    const first = store.save({ ...draft, draft: 'one' });
    const second = store.save({ ...draft, draft: 'two' });
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(createDraftStore(dir, encryption).load()[0]?.draft, 'private');
    assert.deepEqual(await Promise.all([first, second]), ['saved', 'saved']);
    assert.equal(createDraftStore(dir, encryption).load()[0]?.draft, 'two');
    const row = { ...draft, sends: [{ requestId: 'pending', draft: 'sent' }] };
    await store.save(row);
    const during = store.save({ ...row, draft: 'new' });
    store.admit('bunny', 'pending');
    assert.equal(await during, 'saved');
    assert.deepEqual(createDraftStore(dir, encryption).load()[0]?.sends, []);
    const closing = store.save({ ...draft, draft: 'final' });
    store.dispose();
    assert.equal(await closing, 'saved');
    assert.equal(createDraftStore(dir, encryption).load()[0]?.draft, 'final');
  });

  it('retries rename locks, reports flush failures, cleans temp files and retries dirty state on dispose', async () => {
    const dir = makeTempDir('bunny-drafts-');
    const errors = ['EPERM', 'EBUSY', 'EACCES'];
    let attempts = 0;
    const store = createDraftStore(dir, encryption, (from, to) => {
      attempts++;
      const code = errors.shift();
      if (code) throw Object.assign(new Error('locked'), { code });
      renameSync(from, to);
    });
    assert.equal(await store.save(draft), 'saved');
    assert.equal(attempts, 4);
    errors.push(...Array(5).fill('EBUSY'));
    const first = store.save({ ...draft, draft: 'earlier' });
    const second = store.save({ ...draft, draft: 'latest' });
    assert.deepEqual(await Promise.all([first, second]), ['failed', 'failed']);
    assert.equal(attempts, 9);
    assert.deepEqual(readdirSync(dir), ['composer-drafts-v1.enc']);
    assert.equal(store.load()[0]?.draft, 'latest');
    assert.equal(createDraftStore(dir, encryption).load()[0]?.draft, 'private');
    store.dispose();
    assert.equal(createDraftStore(dir, encryption).load()[0]?.draft, 'latest');
    errors.push('EIO');
    assert.equal(
      await store.save({ ...draft, draft: '', sends: [] }),
      'failed',
    );
    assert.deepEqual(readdirSync(dir), ['composer-drafts-v1.enc']);
    assert.equal(await store.save({ ...draft, draft: '' }), 'saved');
    assert.deepEqual(createDraftStore(dir, encryption).load(), []);
  });

  afterEach(async () => {
    while (cleanupManagers.length > 0) {
      await cleanupManagers.pop()?.stop();
    }
    while (cleanupServers.length > 0) {
      await cleanupServers.pop()?.close();
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WP-E1: dynamically rejects app repo root and Git repos for Core dataDir, and resolves TINY_BUNNY_DEV_DATA_DIR without hardcoded H:\\ paths', () => {
    // App repo root resolved from this checkout (works in main repo OR any worktree on any OS).
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const appRepoRoot = path.resolve(testDir, '../../..');
    assert.throws(
      () => assertSafeElectronDataDir(path.join(appRepoRoot, 'some-data')),
      /repository|repo/i,
      'assertSafeElectronDataDir must reject paths inside the running app repository root',
    );

    // An unrelated user Git repository MUST still be permitted by assertSafeElectronDataDir
    // (used when users grant their own repos or import local plugins),
    // and resolveAppRepoRootFromDir MUST ignore non-tiny-bunny enclosing Git repos!
    const userRepo = makeTempDir('tb-user-git-repo-');
    execFileSync('git', ['init', '--quiet'], { cwd: userRepo });
    writeFileSync(
      path.join(userRepo, 'package.json'),
      JSON.stringify({ name: 'some-other-repo' }),
      'utf8',
    );
    const nestedAppDir = path.join(userRepo, 'tools', 'installed-copy');
    mkdirSync(nestedAppDir, { recursive: true });
    assert.equal(
      resolveAppRepoRootFromDir(nestedAppDir),
      undefined,
      'resolveAppRepoRootFromDir must ignore enclosing Git repos whose package.json name is not tiny-bunny',
    );
    assert.equal(
      resolveAppRepoRootFromDir(testDir)?.toLowerCase(),
      appRepoRoot.toLowerCase(),
      'resolveAppRepoRootFromDir must find the enclosing tiny-bunny checkout root',
    );
    assert.equal(
      assertSafeElectronDataDir(userRepo).toLowerCase(),
      path.resolve(userRepo).toLowerCase(),
    );
    assert.throws(
      () => resolveElectronDataDir(path.join(userRepo, 'core-data')),
      /Git repository/i,
      'resolveElectronDataDir must reject placing Core dataDir inside any Git repository',
    );

    // TINY_BUNNY_DEV_DATA_DIR env var & <userData>/core-data-dev fallback (zero hardcoded H:\)
    const devDir = makeTempDir('tb-dev-data-env-');
    const userDataDir = makeTempDir('tb-user-data-');

    const prevDataDir = process.env.TINY_BUNNY_DATA_DIR;
    const prevDevDir = process.env.TINY_BUNNY_DEV_DATA_DIR;
    try {
      delete process.env.TINY_BUNNY_DATA_DIR;
      process.env.TINY_BUNNY_DEV_DATA_DIR = devDir;
      assert.equal(
        resolveElectronDataDir().toLowerCase(),
        path.resolve(devDir).toLowerCase(),
      );

      delete process.env.TINY_BUNNY_DEV_DATA_DIR;
      const fallbackDefault = resolveElectronDataDir();
      assert.equal(
        fallbackDefault.toLowerCase(),
        path
          .resolve(path.join(tmpdir(), 'tiny-bunny-dev', 'desktop'))
          .toLowerCase(),
        `Default Electron dataDir must derive dynamically from os.tmpdir(), got ${fallbackDefault}`,
      );
      const userDataFallback = resolveElectronDataDir(
        undefined,
        path.join(userDataDir, 'core-data-dev'),
      );
      assert.equal(
        userDataFallback.toLowerCase(),
        path.resolve(path.join(userDataDir, 'core-data-dev')).toLowerCase(),
      );
    } finally {
      if (prevDataDir !== undefined) {
        process.env.TINY_BUNNY_DATA_DIR = prevDataDir;
      } else {
        delete process.env.TINY_BUNNY_DATA_DIR;
      }
      if (prevDevDir !== undefined) {
        process.env.TINY_BUNNY_DEV_DATA_DIR = prevDevDir;
      } else {
        delete process.env.TINY_BUNNY_DEV_DATA_DIR;
      }
    }

    // Shell fallback helper: dev reads TINY_BUNNY_DEV_DATA_DIR else <userData>/core-data-dev; packaged always <userData>/core-data
    assert.equal(
      resolveShellFallbackDataDir({
        isPackaged: false,
        userDataDir,
        devDataDirEnv: devDir,
      }),
      devDir,
    );
    assert.equal(
      resolveShellFallbackDataDir({
        isPackaged: false,
        userDataDir,
        devDataDirEnv: '',
      }),
      path.join(userDataDir, 'core-data-dev'),
    );
    assert.equal(
      resolveShellFallbackDataDir({
        isPackaged: true,
        userDataDir,
        devDataDirEnv: devDir,
      }),
      path.join(userDataDir, 'core-data'),
    );
  });

  it('WP-E2: two-step prepareTurnOver + confirmTurnOver replaces removed legacy turnOver/turnOverMiniApp wrappers', async () => {
    const dataDir = makeTempDir('tb-turnover-twostep-');
    let lastConfirmId = '';
    const mock = await startMockServer({
      ownerToken: 'tok-e2',
      onRequest: (req, res, url, body) => {
        if (
          req.method === 'POST' &&
          url.pathname === '/v1/conversations/bunny/turn-over/prepare'
        ) {
          lastConfirmId = 'to-bunny-1';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversationId: 'bunny',
              segmentId: 'bunny-seg-1',
              confirmationId: lastConfirmId,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          );
          return true;
        }
        if (
          req.method === 'POST' &&
          url.pathname === '/v1/conversations/bunny/turn-over'
        ) {
          const rec = body as { confirmationId?: string } | undefined;
          assert.equal(rec?.confirmationId, lastConfirmId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'turned-over',
              previousSegmentId: 'bunny-seg-1',
              segmentId: 'bunny-seg-2',
            }),
          );
          return true;
        }
        if (
          req.method === 'PUT' &&
          url.pathname === '/v1/miniapps/notes/plugins'
        ) {
          res.writeHead(204);
          res.end();
          return true;
        }
        if (
          req.method === 'POST' &&
          url.pathname === '/v1/conversations/miniapp%3Anotes/turn-over/prepare'
        ) {
          lastConfirmId = 'to-notes-1';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversationId: 'miniapp:notes',
              segmentId: 'notes-seg-1',
              confirmationId: lastConfirmId,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          );
          return true;
        }
        if (
          req.method === 'POST' &&
          url.pathname === '/v1/conversations/miniapp%3Anotes/turn-over'
        ) {
          const rec = body as { confirmationId?: string } | undefined;
          assert.equal(rec?.confirmationId, lastConfirmId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'turned-over',
              previousSegmentId: 'notes-seg-1',
              segmentId: 'notes-seg-2',
            }),
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(mock);
    writeIpcDescriptor(dataDir, mock.port, 'tok-e2');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);
    await cm.ensureRunning();
    mock.requests.length = 0;

    // Legacy single-step compat wrappers and channels must be removed after WP-UI-2 migration.
    assert.equal('turnOver' in cm, false);
    assert.equal('turnOverMiniApp' in cm, false);
    assert.equal('turnOver' in IPC_CHANNELS, false);
    assert.equal('turnOverMiniApp' in IPC_CHANNELS, false);

    const bunnyReceipt = await cm.prepareTurnOver('bunny');
    const bunnyResult = await cm.confirmTurnOver('bunny', {
      confirmationId: bunnyReceipt.confirmationId,
    });
    assert.equal(bunnyResult.status, 'turned-over');
    assert.deepEqual(
      mock.requests.map((r) => `${r.method} ${r.path}`),
      [
        'POST /v1/conversations/bunny/turn-over/prepare',
        'POST /v1/conversations/bunny/turn-over',
      ],
    );

    mock.requests.length = 0;
    await cm.updateMiniAppPlugins('notes', ['calendar']);
    const miniAppReceipt = await cm.prepareTurnOver('miniapp:notes');
    const miniAppResult = await cm.confirmTurnOver('miniapp:notes', {
      confirmationId: miniAppReceipt.confirmationId,
    });
    assert.equal(miniAppResult.status, 'turned-over');
    assert.deepEqual(
      mock.requests.map((r) => `${r.method} ${r.path}`),
      [
        'PUT /v1/miniapps/notes/plugins',
        'POST /v1/conversations/miniapp%3Anotes/turn-over/prepare',
        'POST /v1/conversations/miniapp%3Anotes/turn-over',
      ],
    );

    // Ensure unique channel names across all IPC_CHANNELS including historyDeleteEntry
    const channelValues = Object.values(IPC_CHANNELS);
    assert.equal(
      new Set(channelValues).size,
      channelValues.length,
      'IPC_CHANNELS must not contain duplicate channel names',
    );
  });

  it('WP-E3: gates unmounted IPC channels behind TINY_BUNNY_ADVANCED_IPC=1 while keeping all mounted channels active', () => {
    assert.equal(isAdvancedIpcEnabled({}), false);
    assert.equal(isAdvancedIpcEnabled({ TINY_BUNNY_ADVANCED_IPC: '0' }), false);
    assert.equal(
      isAdvancedIpcEnabled({ TINY_BUNNY_ADVANCED_IPC: 'true' }),
      false,
    );
    assert.equal(isAdvancedIpcEnabled({ TINY_BUNNY_ADVANCED_IPC: '1' }), true);

    const allEntries = Object.values(IPC_CHANNELS).map(
      (ch) => [ch, () => undefined] as const,
    );

    const defaultActive = new Set(
      filterIpcInvokeHandlers(allEntries, false).map(([ch]) => ch),
    );
    const advancedActive = new Set(
      filterIpcInvokeHandlers(allEntries, true).map(([ch]) => ch),
    );

    // Every gated channel MUST be excluded by default and included when enabled.
    const mustBeGated = [
      IPC_CHANNELS.cliChatForkSession,
      IPC_CHANNELS.cliChatPreviewRewind,
      IPC_CHANNELS.cliChatRewindSession,
      IPC_CHANNELS.cliChatEditMessage,
      IPC_CHANNELS.cliBridgesListCronDefinitions,
      IPC_CHANNELS.cliBridgesCreateCronDefinition,
      IPC_CHANNELS.cliBridgesListHooks,
      IPC_CHANNELS.cliBridgesCreateHook,
      IPC_CHANNELS.cliBridgesWriteUserMemory,
      IPC_CHANNELS.cliBridgesWriteAgentMemory,
      IPC_CHANNELS.cliBridgesDeleteMemoryTopic,
      IPC_CHANNELS.cliBridgesRevertTurnDiff,
      IPC_CHANNELS.cliBridgesReapplyTurnDiff,
    ];
    for (const ch of mustBeGated) {
      assert.ok(
        ADVANCED_IPC_CHANNELS.has(ch),
        `Expected ${ch} to be in ADVANCED_IPC_CHANNELS`,
      );
      assert.equal(
        defaultActive.has(ch),
        false,
        `Gated channel ${ch} must NOT be registered when TINY_BUNNY_ADVANCED_IPC is off`,
      );
      assert.equal(
        advancedActive.has(ch),
        true,
        `Gated channel ${ch} MUST be registered when TINY_BUNNY_ADVANCED_IPC=1`,
      );
    }

    // Every mounted Renderer channel MUST remain active when flag is off!
    const mustRemainMounted = [
      IPC_CHANNELS.getSnapshot,
      IPC_CHANNELS.historyDeleteEntry,
      IPC_CHANNELS.cliChatGetUsage,
      IPC_CHANNELS.cliChatAskBtw,
      IPC_CHANNELS.cliChatGetBtw,
      IPC_CHANNELS.cliChatListCommands,
      IPC_CHANNELS.cliChatExecuteCommand,
      IPC_CHANNELS.cliBridgesGetSessionDiff,
      IPC_CHANNELS.cliBridgesListSandboxViolations,
      IPC_CHANNELS.swarmList,
      IPC_CHANNELS.workersListProfiles,
    ];
    for (const ch of mustRemainMounted) {
      assert.equal(
        defaultActive.has(ch),
        true,
        `Mounted channel ${ch} must remain registered by default`,
      );
    }
  });

  it('WP-E4: exposes tiny-bunny:history:delete-entry and proxies DELETE /v1/history/entries/:id', async () => {
    assert.equal(
      IPC_CHANNELS.historyDeleteEntry,
      'tiny-bunny:history:delete-entry',
    );
    assert.throws(() => assertSafePathSegment('../secret', 'entryId'));
    assert.throws(() => assertSafePathSegment('a/b', 'entryId'));
    assert.equal(
      assertSafePathSegment('hist-entry-123', 'entryId'),
      'hist-entry-123',
    );

    const dataDir = makeTempDir('tb-hist-del-');
    const mock = await startMockServer({
      ownerToken: 'tok-e4',
      onRequest: (req, res, url) => {
        if (
          req.method === 'DELETE' &&
          url.pathname === '/v1/history/entries/hist-entry%3A123'
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ deleted: 1 }));
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(mock);
    writeIpcDescriptor(dataDir, mock.port, 'tok-e4');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);
    await cm.ensureRunning();
    mock.requests.length = 0;

    const result = await cm.deleteHistoryEntry('hist-entry:123');
    assert.deepEqual(result, { deleted: 1 });
    assert.deepEqual(
      mock.requests.map((r) => `${r.method} ${r.path}`),
      ['DELETE /v1/history/entries/hist-entry%3A123'],
    );
  });

  it('WP-E5: clearMiniAppPartitionStorage clears the exact persist:miniapp-<id> partition storage', async () => {
    const clearedPartitions: string[] = [];
    const expectedPartition = buildMiniAppPartition('repo-xray');
    assert.ok(expectedPartition.startsWith('persist:miniapp-repo-xray-'));

    await clearMiniAppPartitionStorage('repo-xray', (partition) => ({
      clearStorageData: async () => {
        clearedPartitions.push(partition);
      },
    }));

    assert.deepEqual(clearedPartitions, [expectedPartition]);

    // Ensure non-empty id validation doesn't crash on blank input
    await clearMiniAppPartitionStorage('   ', (partition) => ({
      clearStorageData: async () => {
        clearedPartitions.push(partition);
      },
    }));
    assert.deepEqual(clearedPartitions, [expectedPartition]);
  });
});
