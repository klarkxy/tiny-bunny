import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { PermissionReply as RuntimePermissionReply } from '@mavis/protocol/local';
import type { CoreSnapshot } from '@tiny-bunny/core-contract';
import type {
  AttachmentRef,
  CompactionResult,
  ConversationQueue,
  ConversationQueueEvent,
  CoreEvent,
  DetailState,
  HistoryEntry,
  HistoryEntryContext,
  HistorySearchPage,
  SendConversationResult,
  Settings,
  TurnOverConfirmation,
  TurnOverResult,
} from '@tiny-bunny/shared-contract';

import { resolveIsolatedDataDir } from './data-dir.js';
import { verifyAtomicWrite } from './fs/atomic-write-verify.js';
import {
  extractPureHistoryEntries,
  InvalidHistoryCursorError,
  PureHistoryStore,
  sanitizeHistoryEntry,
} from './history/index.js';
import type { LocalRuntimeHostToolContributor } from './runtime-host.js';
import { renameWithRetry } from './server/event-log.js';
import {
  CoreEventLog,
  formatCursor,
  getIpcDescriptorPath,
  parseCursor,
  parseCursorSequence,
  type RuntimeLifecycleBridge,
  type RuntimeReplyBridge,
  readIpcDescriptor,
  STARTUP_SEQ_MARGIN,
  startCoreServer,
  TinyBunnyCoreEngine,
} from './server/index.js';
import { HttpError } from './server/validation.js';

async function verifyOwnChatAfterReset(engine: TinyBunnyCoreEngine) {
  await engine.waitForIdle();
  const internal = engine as unknown as {
    bunnyMainSessionId?: string;
    bunnyAgentName?: string;
    state: { bunnySegmentProjectId?: string | null };
    createComposedHostToolContributor(): LocalRuntimeHostToolContributor;
  };
  const contribute = internal.createComposedHostToolContributor();
  const root = {
    sessionId: 'owner',
    agentName: 'bunny',
    turnId: 'recall',
    workspaceDir: process.cwd(),
  };
  const findTool = async (context: typeof root) =>
    (await contribute(context)).find(
      (tool) => tool.def.name === 'read_own_chat',
    );
  assert.equal(await findTool(root), undefined);
  internal.bunnyMainSessionId = root.sessionId;
  internal.bunnyAgentName = root.agentName;
  assert.equal(await findTool({ ...root, sessionId: 'worker' }), undefined);
  assert.equal(await findTool({ ...root, agentName: 'worker' }), undefined);
  const tool = await findTool(root);
  assert.ok(tool?.def.ptcDirectOnly);
  const call = (input: Record<string, unknown>, sessionId = root.sessionId) =>
    tool.impl.execute(
      { sessionId, turnId: root.turnId, toolCallId: 'read' } as never,
      input,
    );
  assert.equal((await call({}, 'worker')).isError, true);
  assert.equal((await call({ projectId: 'other' })).isError, true);
  assert.equal((await call({ limit: 99 })).isError, true);
  assert.equal((await call({ cursor: '!bad' })).isError, true);
  assert.doesNotMatch(
    JSON.stringify(engine.getSnapshot().state.bunny.messages),
    /KeepThisContextOnFailure|ArchiveOnly/,
  );
  assert.match(
    (await call({ query: 'KeepThisContextOnFailure' })).text,
    /bunny-seg-1/,
  );

  const user: HistoryEntry = {
    id: 'archived-user',
    segmentId: 'prior',
    at: '2025-01-01T00:00:00Z',
    source: { kind: 'bunny' },
    role: 'user',
    text: 'ArchiveOnly question',
    artifacts: [],
  };
  const reply: HistoryEntry = {
    ...user,
    id: 'archived-reply',
    role: 'assistant',
    phase: 'final',
    text: `ArchiveOnly ${'x'.repeat(4100)} END_OF_REPLY`,
    at: '2025-01-01T00:00:02Z',
  };
  await engine.history.appendEntries([
    user,
    reply,
    {
      ...user,
      id: 'mini',
      source: { kind: 'miniapp', appId: 'draftapp' },
      text: 'ArchiveOnly PRIVATE',
    },
    { ...user, id: 'foreign', projectId: 'other', text: 'ArchiveOnly PRIVATE' },
    {
      ...reply,
      id: 'report',
      entryKind: 'report',
      text: 'ArchiveOnly PRIVATE',
      at: '2025-01-01T00:00:01Z',
    },
  ]);
  const query = 'ArchiveOnly';
  const first = JSON.parse((await call({ query, limit: 1 })).text);
  assert.equal(first.totalMatched, 2);
  const originals = JSON.parse((await call({ query, role: 'user' })).text);
  assert.equal(originals.totalMatched, 1);
  assert.equal(originals.items[0].id, user.id);
  assert.equal((await call({ query, role: 'tool' })).isError, true);
  const tail = JSON.parse(
    (await call({ query: 'END_OF_REPLY', role: 'assistant' })).text,
  );
  assert.match(tail.items[0].text, /END_OF_REPLY/);
  assert.ok(tail.items[0].offset > 0);
  assert.equal(first.items[0].id, reply.id);
  assert.equal(first.items[0].text.length, 512);
  assert.ok(first.nextCursor);
  const next = JSON.parse(
    (await call({ query, cursor: first.nextCursor })).text,
  );
  assert.deepEqual(
    next.items.map((item: { id: string }) => item.id),
    [user.id],
  );
  const around = reply.id;
  const context = JSON.parse((await call({ around, radius: 1 })).text);
  assert.equal(context.before[0].id, user.id);
  assert.equal(context.entry.nextOffset, 4096);
  assert.doesNotMatch(
    JSON.stringify(context),
    /PRIVATE|END_OF_REPLY|artifacts/,
  );
  assert.match(
    (await call({ around, offset: context.entry.nextOffset })).text,
    /END_OF_REPLY/,
  );
  for (const id of ['mini', 'foreign', 'report']) {
    assert.equal((await call({ around: id })).isError, true);
  }
  internal.state.bunnySegmentProjectId = 'other';
  assert.equal((await call({ around })).isError, true);
  assert.match((await call({ query })).text, /PRIVATE/);
  internal.state.bunnySegmentProjectId = null;
  assert.equal(await engine.deleteHistoryEntry(around), 1);
  assert.equal((await call({ around })).isError, true);
  assert.doesNotMatch((await call({ query })).text, /archived-reply|PRIVATE/);
  const original = `${'ﬃ'.repeat(600)}ＡＢＣ${'y'.repeat(800)}`;
  await engine.history.appendEntries([
    { ...user, id: 'normalized-match', text: original },
  ]);
  const normalized = JSON.parse((await call({ query: 'ABC' })).text);
  const hit = normalized.items.find(
    (item: HistoryEntry) => item.id === 'normalized-match',
  );
  assert.match(hit.text, /ＡＢＣ/);
  assert.equal(hit.text, original.slice(hit.offset, hit.nextOffset));
  internal.bunnyMainSessionId = 'rotated';
  assert.equal((await call({ query })).isError, true);
}

async function verifySessionRecovery(root: string) {
  const dataDir = path.join(root, 'session-recovery');
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'state.json');
  const backups = () =>
    readdirSync(dataDir).filter((name) => name.startsWith('state.corrupt-'));
  const open = () =>
    startCoreServer({ dataDir, runtimeMode: 'offline', writeIpcFile: false });
  const truncated = '{"schemaVersion":1,"bunny":';
  writeFileSync(file, truncated);
  const fresh = await open();
  try {
    const copies = backups();
    assert.equal(copies.length, 1);
    const [backup] = copies;
    assert.ok(backup);
    assert.equal(readFileSync(path.join(dataDir, backup), 'utf8'), truncated);
    const messages = fresh.engine.getSnapshot().state.bunny.messages;
    assert.ok(
      messages.some(
        (m) => m.kind === 'notice' && m.text.includes('找以前的对话'),
      ),
    );
  } finally {
    await fresh.close();
  }
  const message = {
    id: 'kept',
    at: '2026-01-01T00:00:00Z',
    kind: 'user',
    text: 'kept original',
    attachments: [],
    folders: [],
  };
  const detail = {
    source: { kind: 'miniapp', appId: 'notes' },
    sessionId: 'notes-session',
    segmentId: 'notes-1',
    plugins: [],
    status: { state: 'idle', label: '我在' },
    messages: [null, { ...message, id: 'notes-message' }],
  };
  const partial = JSON.stringify({
    schemaVersion: 1,
    bunny: {
      segmentId: 'bunny-seg-2',
      messages: [message, null, { ...message, text: 45 }],
    },
    details: { notes: detail, broken: null },
    mode: { kind: 'miniapp', appId: 'broken' },
    board: { tasks: [null] },
    queues: { bunny: { revisionSeq: 1, messages: [null] } },
    sessionMessages: { broken: [null] },
  });
  writeFileSync(file, partial);
  for (let n = 0; n < 2; n++) {
    const server = await open();
    try {
      const state = server.engine.getSnapshot().state;
      assert.equal(state.mode.kind, 'bunny');
      assert.deepEqual(
        state.bunny.messages.filter((m) => m.kind === 'user'),
        [message],
      );
      assert.equal(
        state.bunny.messages.filter((m) => m.kind === 'notice').length,
        1,
      );
      assert.deepEqual(
        state.details.notes?.messages.map((m) => m.id),
        ['notes-message'],
      );
      assert.equal(state.details.broken, undefined);
      assert.equal(backups().length, 2);
      assert.ok(
        backups().some(
          (name) => readFileSync(path.join(dataDir, name), 'utf8') === partial,
        ),
      );
    } finally {
      await server.close();
    }
  }
}

interface RawHttpResult {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
  json<T = unknown>(): T;
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (
      options.body !== undefined &&
      !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')
    ) {
      headers['Content-Length'] = String(
        Buffer.byteLength(options.body, 'utf8'),
      );
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json<T = unknown>(): T {
              return JSON.parse(body) as T;
            },
          });
        });
      },
    );
    req.once('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function confirmConversationTurnOver(options: {
  readonly port: number;
  readonly token: string;
  readonly conversationId: string;
}): Promise<TurnOverResult> {
  const headers = {
    Authorization: `Bearer ${options.token}`,
    Host: `127.0.0.1:${options.port}`,
  };
  const encodedId = encodeURIComponent(options.conversationId);
  const prepRes = await rawHttpRequest({
    port: options.port,
    method: 'POST',
    path: `/v1/conversations/${encodedId}/turn-over/prepare`,
    headers,
  });
  assert.equal(prepRes.status, 200);
  const prep = prepRes.json<TurnOverConfirmation>();
  const confirmRes = await rawHttpRequest({
    port: options.port,
    method: 'POST',
    path: `/v1/conversations/${encodedId}/turn-over`,
    headers,
    body: JSON.stringify({ confirmationId: prep.confirmationId }),
  });
  assert.equal(confirmRes.status, 200);
  return confirmRes.json<TurnOverResult>();
}

interface SseStreamHandle {
  readonly events: CoreEvent[];
  waitFor(
    predicate: (events: readonly CoreEvent[]) => boolean,
    timeoutMs?: number,
  ): Promise<void>;
  close(): Promise<void>;
}

function openSseStream(options: {
  readonly port: number;
  readonly token: string;
  readonly afterCursor?: string;
}): Promise<SseStreamHandle> {
  return new Promise((resolve, reject) => {
    const query = options.afterCursor
      ? `?afterCursor=${encodeURIComponent(options.afterCursor)}`
      : '';
    const events: CoreEvent[] = [];
    const waiters = new Set<() => void>();
    let buffer = '';
    let closed = false;

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: 'GET',
        path: `/v1/events${query}`,
        headers: {
          Host: `127.0.0.1:${options.port}`,
          Authorization: `Bearer ${options.token}`,
          Accept: 'text/event-stream',
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(
            new Error(`SSE connection failed with HTTP ${res.statusCode}`),
          );
          res.resume();
          return;
        }

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let sepIdx = buffer.indexOf('\n\n');
          while (sepIdx >= 0) {
            const rawBlock = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            sepIdx = buffer.indexOf('\n\n');

            const dataLines: string[] = [];
            for (const line of rawBlock.split(/\r?\n/u)) {
              if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
            if (dataLines.length > 0) {
              const parsed = JSON.parse(dataLines.join('\n')) as CoreEvent;
              events.push(parsed);
              for (const notify of [...waiters]) notify();
            }
          }
        });

        const handle: SseStreamHandle = {
          events,
          waitFor(predicate, timeoutMs = 5_000) {
            if (predicate(events)) return Promise.resolve();
            return new Promise<void>((resWait, rejWait) => {
              const timer = setTimeout(() => {
                waiters.delete(check);
                rejWait(
                  new Error(
                    `Timed out waiting for SSE condition after ${timeoutMs}ms (received ${events.length} events).`,
                  ),
                );
              }, timeoutMs);
              const check = () => {
                if (predicate(events)) {
                  clearTimeout(timer);
                  waiters.delete(check);
                  resWait();
                }
              };
              waiters.add(check);
            });
          },
          close() {
            if (closed) return Promise.resolve();
            closed = true;
            return new Promise<void>((resClose) => {
              res.once('close', () => resClose());
              req.destroy();
              res.destroy();
              setTimeout(resClose, 20);
            });
          },
        };

        resolve(handle);
      },
    );

    req.once('error', (err) => {
      if (!closed) reject(err);
    });
    req.end();
  });
}

export interface M1VerifyReport {
  readonly passed: true;
  readonly dataDir: string;
  readonly checks: readonly string[];
}

export async function runM1ServerVerify(
  options: { readonly dataDir?: string; readonly keepDataDir?: boolean } = {},
): Promise<M1VerifyReport> {
  const autoTemp = !options.dataDir;
  const dataDir = resolveIsolatedDataDir(
    options.dataDir,
    `m1-verify-${Date.now()}`,
  );
  const checks: string[] = [];
  const pass = (label: string) => {
    checks.push(label);
    console.log(`[PASS] ${label}`);
  };

  const server1 = await startCoreServer({
    dataDir,
    runtimeMode: 'offline',
  });
  let server2: Awaited<ReturnType<typeof startCoreServer>> | undefined;

  try {
    const authHeaders = (
      token: string,
      port: number,
      extra: Record<string, string> = {},
    ) => ({
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extra,
    });

    // 1. ipc.json atomic write & structure
    await verifySessionRecovery(dataDir);
    pass(
      'Corrupt session quarantine, intact message recovery and clean restart',
    );
    verifyAtomicWrite(dataDir);
    pass(
      'Shared atomic text/JSON writer (parent mkdir, 0o600 mode, EPERM/EBUSY/EACCES retry, failure .tmp cleanup) verified',
    );

    const ipc = readIpcDescriptor(dataDir);
    assert.ok(ipc, 'ipc.json must exist after server startup');
    assert.equal(ipc.schemaVersion, 1);
    assert.equal(ipc.pid, process.pid);
    assert.equal(ipc.port, server1.port);
    assert.equal(ipc.origin, `http://127.0.0.1:${server1.port}`);
    assert.equal(ipc.ownerToken, server1.ownerToken);
    assert.ok(ipc.ownerToken.length >= 32, 'ownerToken must be high entropy');
    assert.ok(
      !Number.isNaN(Date.parse(ipc.startedAt)),
      'startedAt must be valid ISO timestamp',
    );
    pass(
      'ipc.json atomic descriptor written with pid/port/origin/ownerToken/startedAt',
    );

    // 2. Auth rejection (401)
    const noAuth = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/snapshot',
      headers: { Host: `127.0.0.1:${server1.port}` },
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/snapshot',
      headers: authHeaders('wrong-token', server1.port),
    });
    assert.equal(badAuth.status, 401);

    const queryTokenAuth = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: `/v1/snapshot?token=${server1.ownerToken}`,
      headers: { Host: `127.0.0.1:${server1.port}` },
    });
    assert.equal(queryTokenAuth.status, 401);

    const unauthEvents = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/events',
      headers: { Host: `127.0.0.1:${server1.port}` },
    });
    assert.equal(unauthEvents.status, 401);
    pass(
      '401 Unauthorized enforced on missing/wrong/query-param tokens across REST and SSE',
    );

    // 3. Host header & Origin forgery rejection (403)
    for (const forgedHost of [
      'evil.example.com',
      '127.0.0.1.evil.com',
      '127.0.0.1:1',
    ]) {
      const forged = await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/snapshot',
        headers: {
          Host: forgedHost,
          Authorization: `Bearer ${server1.ownerToken}`,
        },
      });
      assert.equal(
        forged.status,
        403,
        `Expected 403 for forged Host ${forgedHost}`,
      );
    }

    const forgedOrigin = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/snapshot',
      headers: {
        Host: `127.0.0.1:${server1.port}`,
        Origin: 'https://evil.example.com',
        Authorization: `Bearer ${server1.ownerToken}`,
      },
    });
    assert.equal(forgedOrigin.status, 403);

    const localhostOk = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/health',
      headers: {
        Host: `localhost:${server1.port}`,
        Authorization: `Bearer ${server1.ownerToken}`,
      },
    });
    assert.equal(localhostOk.status, 200);
    pass(
      '403 Forbidden enforced on forged Host and cross-origin Origin headers',
    );

    // 4. Clean initial snapshot (zero mock data, zero token leak)
    const snapRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/snapshot',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(snapRes.status, 200);
    assert.ok(
      !snapRes.body.includes(server1.ownerToken),
      'ownerToken must never appear in snapshot',
    );
    const snap = snapRes.json<CoreSnapshot>();
    assert.equal(snap.state.bunny.messages.length, 0);
    assert.equal(snap.state.board.tasks.length, 0);
    assert.equal(snap.state.board.miniapps.length, 0);
    assert.equal(snap.state.settings.preferences.telemetry, false);
    pass('Clean initial snapshot with zero mock data and zero token leakage');

    // 5. Runtime schema validation on /v1/settings and /v1/folders/grants
    const badTelemetry = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        kind: 'preferences',
        preferences: { theme: 'dark', keepInTray: true, telemetry: true },
      }),
    });
    assert.equal(badTelemetry.status, 400);

    const badHistory = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        kind: 'preferences',
        preferences: {
          theme: 'dark',
          keepInTray: true,
          history: { searchable: false },
        },
      }),
    });
    assert.equal(badHistory.status, 400);

    const badKind = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'disable-security' }),
    });
    assert.equal(badKind.status, 400);

    const badGrantWithGrantedAt = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/folders/grants',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        folder: { id: 'f1', name: 'Workspace', kind: 'repository' },
        path: dataDir,
        access: 'read-write',
        grantedAt: '2020-01-01T00:00:00.000Z',
      }),
    });
    assert.equal(badGrantWithGrantedAt.status, 400);

    const badGrantRelativePath = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/folders/grants',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        folder: { id: 'f1', name: 'Workspace', kind: 'repository' },
        path: './relative/path',
        access: 'read',
      }),
    });
    assert.equal(badGrantRelativePath.status, 400);

    assert.equal(snap.state.settings.preferences.palette, undefined);
    const customPalette = {
      preset: 'custom',
      accent: '#aBCdef',
      background: '#012345',
    };
    const putPalette = (palette: unknown) =>
      rawHttpRequest({
        port: server1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({ kind: 'preferences', preferences: { palette } }),
      });
    for (const invalid of [
      null,
      { ...customPalette, preset: 'unknown' },
      { ...customPalette, accent: '#abc' },
      { ...customPalette, background: '#12345678' },
      { ...customPalette, background: 'tomato' },
      { ...customPalette, extra: true },
    ]) {
      assert.equal((await putPalette(invalid)).status, 400);
    }
    assert.equal((await putPalette(customPalette)).status, 200);
    const forestPalette = { ...customPalette, preset: 'forest' };
    const forestResponse = await putPalette({
      ...forestPalette,
      accent: '#000000',
      background: '#ffffff',
    });
    assert.equal(forestResponse.status, 200);
    assert.deepEqual(forestResponse.json<Settings>().preferences, {
      ...snap.state.settings.preferences,
      palette: forestPalette,
    });

    const okPrefs = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        kind: 'preferences',
        preferences: { theme: 'dark', keepInTray: true },
      }),
    });
    assert.equal(okPrefs.status, 200);
    const updatedPrefs = okPrefs.json<Settings>();
    assert.equal(updatedPrefs.preferences.theme, 'dark');
    assert.equal(updatedPrefs.preferences.telemetry, false);

    // Legacy BYOK / custom-provider settings writes must be rejected now that CliAccountService owns all credentials.
    for (const legacyPayload of [
      {
        kind: 'set-key',
        providerId: 'openai',
        value: 'sk-verify-secret-never-echo-998877',
      },
      { kind: 'remove-key', providerId: 'openai' },
      {
        kind: 'configure-provider',
        providerId: 'custom-openai',
        baseUrl: 'http://127.0.0.1:18080/v1',
        models: ['legacy/model'],
      },
    ]) {
      const rejectedLegacy = await rawHttpRequest({
        port: server1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify(legacyPayload),
      });
      assert.equal(
        rejectedLegacy.status,
        400,
        `Legacy SettingsChange kind "${legacyPayload.kind}" must be rejected with 400`,
      );
      assert.ok(
        !rejectedLegacy.body.includes('sk-verify-secret-never-echo-998877'),
        'Rejected legacy secret payload must never be echoed in error responses',
      );
    }

    const okGrant = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/folders/grants',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        folder: { id: 'f1', name: 'Workspace', kind: 'repository' },
        path: dataDir,
        access: 'read-write',
      }),
    });
    assert.equal(okGrant.status, 200);
    assert.ok(
      !okGrant.body.includes(dataDir),
      'Canonical host path must stay private in Core',
    );
    const granted = okGrant
      .json<Settings>()
      .files.folders.find((g) => g.folder.id === 'f1');
    assert.ok(
      granted && !Number.isNaN(Date.parse(granted.grantedAt)),
      'Core must assign grantedAt',
    );
    pass(
      'Settings & folder-grant runtime validation enforced (telemetry:false, legacy BYOK rejected, Core grantedAt)',
    );

    // 6. MiniApp open (viewToken isolation), plugins staging, chat, turn-over
    const openRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/miniapps/notes/open',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(openRes.status, 200);
    const { viewToken } = openRes.json<{ viewToken: string }>();
    assert.ok(viewToken.length >= 32, 'openMiniApp must return a viewToken');

    const snapAfterOpen = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/snapshot',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.ok(
      !snapAfterOpen.body.includes(viewToken),
      'viewToken must never appear in ShellState',
    );

    const stagePlugins = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/miniapps/notes/plugins',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ pluginIds: ['notes', 'calendar'] }),
    });
    assert.equal(stagePlugins.status, 204);

    const detailBeforeTurnOver = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/miniapps/notes/detail',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<DetailState>();
    const calBefore = detailBeforeTurnOver.plugins.find(
      (p) => p.id === 'calendar',
    );
    assert.equal(calBefore?.selected, true);
    assert.equal(
      calBefore?.active,
      false,
      'Staged plugin must not be active until turn-over',
    );

    const appChatRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/conversations/miniapp%3Anotes/messages',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        requestId: 'm1-notes-send-1',
        deliveryMode: 'send',
        text: 'Polish MiniAppDraft heading',
        attachments: [],
        folders: [],
      }),
    });
    assert.equal(appChatRes.status, 200);
    await server1.engine.waitForIdle();

    // Legacy single-step unconfirmed MiniApp turn-over route must be removed (404).
    const legacyMiniAppTurnOver = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/miniapps/notes/turn-over',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({}),
    });
    assert.equal(legacyMiniAppTurnOver.status, 404);

    const appTurnOver = await confirmConversationTurnOver({
      port: server1.port,
      token: server1.ownerToken,
      conversationId: 'miniapp:notes',
    });
    assert.equal(appTurnOver.status, 'turned-over');

    const detailAfterTurnOver = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/miniapps/notes/detail',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<DetailState>();
    const calAfter = detailAfterTurnOver.plugins.find(
      (p) => p.id === 'calendar',
    );
    assert.equal(
      calAfter?.active,
      true,
      'Staged plugin must become active after turn-over',
    );
    assert.equal(detailAfterTurnOver.messages.length, 0);
    pass(
      'MiniApp viewToken isolation, staged plugin activation on turn-over, and detail archiving verified',
    );

    // 7. Bunny send + noise injection + turn-over Pure History + case-insensitive search
    const wishRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/conversations/bunny/messages',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        requestId: 'm1-bunny-send-1',
        deliveryMode: 'send',
        text: 'Draft AlphaReport for Spring Launch',
        attachments: [],
        folders: [{ id: 'f1', name: 'Workspace', kind: 'repository' }],
      }),
    });
    assert.equal(wishRes.status, 200);
    await server1.engine.waitForIdle();

    // Publish cards & notices to verify endpoints and ensure non-allowlisted items stay out of Pure History.
    const nowIso = new Date().toISOString();
    server1.engine.publishCard({
      id: 'perm-1',
      at: nowIso,
      kind: 'permission',
      source: { kind: 'bunny' },
      requester: 'Bunny',
      target: 'budget.xlsx',
      action: 'Replace file',
      state: 'pending',
    });
    server1.engine.publishCard({
      id: 'q-1',
      at: nowIso,
      kind: 'question',
      source: { kind: 'bunny' },
      requester: 'Bunny',
      target: 'AlphaReport',
      action: 'Target audience?',
      state: 'pending',
      questions: [
        {
          id: 'aud',
          kind: 'single',
          required: true,
          prompt: 'Audience',
          options: [{ id: 'team', label: 'Team' }],
        },
      ],
    });
    server1.engine.publishNotice({
      id: 'notice-1',
      at: nowIso,
      text: 'Background notice NOISE_TOKEN_NEVER_ARCHIVE',
      target: { kind: 'request', requestId: 'perm-1' },
    });

    const permReply = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/permissions/perm-1',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ reply: 'allow-once' }),
    });
    assert.equal(permReply.status, 204);
    const permDup = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/permissions/perm-1',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ reply: 'deny' }),
    });
    assert.equal(permDup.status, 409);

    const qReply = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/questions/q-1',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        answers: [{ questionId: 'aud', kind: 'single', optionId: 'team' }],
      }),
    });
    assert.equal(qReply.status, 204);

    const noticeRead = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/notices/notice-1/read',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(noticeRead.status, 204);

    // Legacy single-step unconfirmed Bunny turn-over route must be removed (404).
    const legacyTurnOverRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/turn-over',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(legacyTurnOverRes.status, 404);

    const turnOverRes = await confirmConversationTurnOver({
      port: server1.port,
      token: server1.ownerToken,
      conversationId: 'bunny',
    });
    assert.equal(turnOverRes.status, 'turned-over');

    const lowerSearch = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/history/search?q=alphareport',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<HistoryEntry[]>();
    assert.ok(
      lowerSearch.length >= 2,
      'Case-insensitive lowercase search must match user + final assistant',
    );

    const upperSearch = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/history/search?q=SPRING%20LAUNCH',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<HistoryEntry[]>();
    assert.ok(
      upperSearch.length >= 2,
      'Case-insensitive uppercase multi-term search must match',
    );

    const miniAppSearch = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/history/search?q=miniappdraft',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<HistoryEntry[]>();
    assert.ok(
      miniAppSearch.some(
        (e) => e.source.kind === 'miniapp' && e.source.appId === 'notes',
      ),
      'MiniApp turn-over history must carry miniapp source',
    );

    const allHistory = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/history/search?q=',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<HistoryEntry[]>();
    for (const entry of allHistory) {
      assert.ok(
        entry.role === 'user' ||
          (entry.role === 'assistant' && entry.phase === 'final'),
        'Pure History must only contain user and final assistant entries',
      );
      assert.ok(!entry.text.includes('NOISE_TOKEN_NEVER_ARCHIVE'));
    }
    assert.ok(
      existsSync(server1.engine.history.filePath),
      'pure-history.jsonl must be persisted',
    );
    const historyDiskText = readFileSync(
      server1.engine.history.filePath,
      'utf8',
    );
    assert.ok(!historyDiskText.includes('NOISE_TOKEN_NEVER_ARCHIVE'));
    pass(
      'Turn-over Pure History archive + case-insensitive search + noise stripping verified',
    );

    // 8. SSE disconnect & reconnect lossless resumption with afterCursor (H5)
    const sse1 = await openSseStream({
      port: server1.port,
      token: server1.ownerToken,
    });
    const wishBeforeDisconnect = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/conversations/bunny/messages',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        requestId: 'm1-h5-before-disconnect',
        deliveryMode: 'send',
        text: 'Before Shell disconnect',
        attachments: [],
        folders: [],
      }),
    });
    assert.equal(wishBeforeDisconnect.status, 200);
    await sse1.waitFor((evts) =>
      evts.some(
        (e) =>
          e.type === 'message.upsert' &&
          e.message.kind === 'assistant' &&
          e.message.phase === 'final',
      ),
    );
    await server1.engine.waitForIdle();
    const durableSse1Events = sse1.events.filter(
      (evt): evt is CoreEvent & { cursor: string } =>
        typeof evt.cursor === 'string' && evt.cursor.length > 0,
    );
    const lastDurableSse1 = durableSse1Events[durableSse1Events.length - 1];
    assert.ok(
      lastDurableSse1,
      'Expected at least one durable SSE event before disconnect',
    );
    const resumeCursor = lastDurableSse1.cursor;
    await sse1.close();

    // Emit multiple events while zero SSE clients are connected (Shell window closed).
    const wishWhileClosed = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/conversations/bunny/messages',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        requestId: 'm1-h5-while-closed',
        deliveryMode: 'send',
        text: 'While Shell closed H5',
        attachments: [],
        folders: [],
      }),
    });
    assert.equal(wishWhileClosed.status, 200);
    await server1.engine.waitForIdle();

    const stopMiniAppRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/miniapps/notes/stop',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(stopMiniAppRes.status, 204);

    // Reconnect SSE #2 with afterCursor
    const sse2 = await openSseStream({
      port: server1.port,
      token: server1.ownerToken,
      afterCursor: resumeCursor,
    });
    await sse2.waitFor(
      (evts) =>
        evts.some(
          (e) =>
            e.type === 'message.upsert' &&
            e.message.kind === 'user' &&
            e.message.text === 'While Shell closed H5',
        ) &&
        evts.some(
          (e) => e.type === 'miniapp.changed' && e.app.state === 'stopped',
        ),
    );

    const resumeSeq = parseCursorSequence(resumeCursor);
    const seenCursors = new Set<string>();
    let prevSeq = resumeSeq;
    const durableEvents = sse2.events.filter(
      (evt) =>
        evt.type !== 'worker.occupancy.changed' && evt.type !== 'message.delta',
    );
    for (const evt of durableEvents) {
      assert.ok(
        typeof evt.cursor === 'string' && evt.cursor.length > 0,
        `Durable event ${evt.type} must carry a non-empty cursor`,
      );
      assert.ok(
        !seenCursors.has(evt.cursor),
        `Duplicate cursor replayed: ${evt.cursor}`,
      );
      seenCursors.add(evt.cursor);
      const curSeq = parseCursorSequence(evt.cursor);
      assert.equal(
        curSeq,
        prevSeq + 1,
        `Gap or out-of-order cursor: expected ${prevSeq + 1}, got ${curSeq}`,
      );
      prevSeq = curSeq;
    }
    const ephemeralOccupancyEvents = sse2.events.filter(
      (evt) => evt.type === 'worker.occupancy.changed',
    );
    assert.ok(
      ephemeralOccupancyEvents.length >= 1,
      'Reconnected SSE client should receive an initial ephemeral worker.occupancy.changed snapshot',
    );
    for (const occEvt of ephemeralOccupancyEvents) {
      assert.equal(
        occEvt.cursor,
        undefined,
        'Ephemeral occupancy frame must omit cursor',
      );
      assert.equal(
        'cursor' in occEvt,
        false,
        'Ephemeral occupancy JSON must not include a cursor property',
      );
    }

    // Confirm live streaming continues on the same reconnected SSE stream.
    const liveReopen = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/miniapps/notes/open',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(liveReopen.status, 200);
    await sse2.waitFor((evts) =>
      evts.some(
        (e) => e.type === 'miniapp.changed' && e.app.state === 'running',
      ),
    );
    await sse2.close();
    pass(
      'SSE disconnect + afterCursor lossless replay + live continuation (H5) verified',
    );

    // 9. Shutdown + Restart continuity on the same dataDir
    const snapBeforeRestart = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/snapshot',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CoreSnapshot>();
    const oldToken = server1.ownerToken;
    const cursorBeforeRestart = snapBeforeRestart.cursor;
    const segmentBeforeRestart = snapBeforeRestart.state.bunny.segmentId;

    await server1.close();
    assert.ok(
      !existsSync(getIpcDescriptorPath(dataDir)),
      'ipc.json must be removed on clean shutdown',
    );

    server2 = await startCoreServer({
      dataDir,
      runtimeMode: 'offline',
    });
    assert.notEqual(
      server2.ownerToken,
      oldToken,
      'Restart must rotate ownerToken',
    );

    const oldTokenRejected = await rawHttpRequest({
      port: server2.port,
      method: 'GET',
      path: '/v1/snapshot',
      headers: authHeaders(oldToken, server2.port),
    });
    assert.equal(
      oldTokenRejected.status,
      401,
      'Old ownerToken must be rejected after restart',
    );

    const snapAfterRestart = (
      await rawHttpRequest({
        port: server2.port,
        method: 'GET',
        path: '/v1/snapshot',
        headers: authHeaders(server2.ownerToken, server2.port),
      })
    ).json<CoreSnapshot>();
    assert.notEqual(
      parseCursor(snapAfterRestart.cursor).epoch,
      parseCursor(cursorBeforeRestart).epoch,
      'Restart must rotate cursor epoch to force resync of stale clients',
    );
    assert.equal(
      parseCursorSequence(snapAfterRestart.cursor),
      parseCursorSequence(cursorBeforeRestart) + STARTUP_SEQ_MARGIN,
      'Restart cursor seq must advance by STARTUP_SEQ_MARGIN above max persisted seq',
    );
    const staleCursorAfterRestart = await rawHttpRequest({
      port: server2.port,
      method: 'GET',
      path: `/v1/events?afterCursor=${encodeURIComponent(cursorBeforeRestart)}`,
      headers: authHeaders(server2.ownerToken, server2.port),
    });
    assert.equal(
      staleCursorAfterRestart.status,
      409,
      'Pre-restart cursor with stale epoch must return HTTP 409 CURSOR_RESYNC_REQUIRED',
    );
    assert.equal(snapAfterRestart.state.bunny.segmentId, segmentBeforeRestart);
    assert.equal(snapAfterRestart.state.settings.preferences.theme, 'dark');
    assert.deepEqual(
      snapAfterRestart.state.settings.preferences.palette,
      forestPalette,
    );
    assert.equal(snapAfterRestart.state.settings.preferences.telemetry, false);
    assert.ok(
      snapAfterRestart.state.settings.files.folders.some(
        (f) => f.folder.id === 'f1',
      ),
    );

    const historyAfterRestart = (
      await rawHttpRequest({
        port: server2.port,
        method: 'GET',
        path: '/v1/history/search?q=alphareport',
        headers: authHeaders(server2.ownerToken, server2.port),
      })
    ).json<HistoryEntry[]>();
    assert.ok(
      historyAfterRestart.length >= 2,
      'Pure History must survive restart',
    );

    // Trigger post-restart event and ensure cursor advances monotonically.
    const postRestartStop = await rawHttpRequest({
      port: server2.port,
      method: 'POST',
      path: '/v1/stop',
      headers: authHeaders(server2.ownerToken, server2.port),
    });
    assert.equal(postRestartStop.status, 204);
    const snapPostEvent = (
      await rawHttpRequest({
        port: server2.port,
        method: 'GET',
        path: '/v1/snapshot',
        headers: authHeaders(server2.ownerToken, server2.port),
      })
    ).json<CoreSnapshot>();
    assert.ok(
      parseCursorSequence(snapPostEvent.cursor) >
        parseCursorSequence(cursorBeforeRestart),
      'Post-restart event cursor must strictly advance',
    );

    // Verify authenticated /v1/shutdown endpoint cleans up ipc.json cleanly.
    const shutdownRes = await rawHttpRequest({
      port: server2.port,
      method: 'POST',
      path: '/v1/shutdown',
      headers: authHeaders(server2.ownerToken, server2.port),
    });
    assert.equal(shutdownRes.status, 202);
    // Wait briefly for server2 close sequence to finish.
    const deadline = Date.now() + 3_000;
    while (existsSync(getIpcDescriptorPath(dataDir)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(
      !existsSync(getIpcDescriptorPath(dataDir)),
      '/v1/shutdown must remove ipc.json cleanly',
    );
    pass(
      'Shutdown, token rotation, state/history/cursor persistence across restart, and /v1/shutdown verified',
    );

    // 10. P1 #3: Concurrent wish + immediate turn-over serialization (no cross-segment reply leak)
    const raceDir = path.join(dataDir, 'race-check');
    const raceServer = await startCoreServer({
      dataDir: raceDir,
      runtimeMode: 'offline',
      writeIpcFile: false,
    });
    try {
      const raceWish = await rawHttpRequest({
        port: raceServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(raceServer.ownerToken, raceServer.port),
        body: JSON.stringify({
          requestId: 'm1-race-send-1',
          deliveryMode: 'send',
          text: 'RaceWishInFlight',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(raceWish.status, 200);
      // Immediately trigger engine-level turn-over without waiting for offline streaming reply to finish.
      await raceServer.engine.turnOverBunny('manual');
      // Wait beyond offline streaming delay to prove no stale reply leaks into bunny-seg-2.
      await new Promise((r) => setTimeout(r, 60));
      const raceSnap = (
        await rawHttpRequest({
          port: raceServer.port,
          method: 'GET',
          path: '/v1/snapshot',
          headers: authHeaders(raceServer.ownerToken, raceServer.port),
        })
      ).json<CoreSnapshot>();
      assert.equal(raceSnap.state.bunny.segmentId, 'bunny-seg-2');
      assert.equal(
        raceSnap.state.bunny.messages.length,
        0,
        'In-flight turn must be aborted and drained so zero messages leak into the new segment',
      );
      pass(
        'P1 #3 concurrent wish + immediate turn-over serialization verified (zero cross-segment leak)',
      );
    } finally {
      await raceServer.close();
    }

    // 11. P1 #2: Runtime permission & questionnaire event projection + confirmed reply round-trip
    const rtDir = path.join(dataDir, 'runtime-cards-check');
    let permAttempt = 0;
    let questAttempt = 0;
    let lastPermReply: number | undefined;
    let lastQuestPayload: unknown;
    const mockBridge: RuntimeReplyBridge = {
      async replyPermission(input) {
        permAttempt += 1;
        lastPermReply = input.reply;
        if (permAttempt === 1) return { success: false };
        return { success: true };
      },
      async replyQuestionnaire(input) {
        questAttempt += 1;
        lastQuestPayload = input;
        if (questAttempt === 1) {
          return {
            ok: false,
            requestId: input.requestId,
            sessionId: 'sess-rt',
            answeredAt: Date.now(),
          };
        }
        return {
          ok: true,
          requestId: input.requestId,
          sessionId: 'sess-rt',
          answeredAt: Date.now(),
        };
      },
    };
    const rtServer = await startCoreServer({
      dataDir: rtDir,
      runtimeMode: 'offline',
      writeIpcFile: false,
      runtimeReplyBridge: mockBridge,
    });
    try {
      await rtServer.engine.handleRuntimeGlobalEvent({
        type: 'permission.ask',
        payload: {
          requestId: 'rt-perm-1',
          sessionId: 'sess-rt',
          agentName: 'bunny',
          toolName: 'write_file',
          ruleContents: ['report.md'],
          reason: 'Write report',
          allowAlwaysSupported: false,
          createdAt: Date.now(),
        },
      });
      await rtServer.engine.handleRuntimeGlobalEvent({
        type: 'questionnaire.ask',
        payload: {
          requestId: 'rt-q-1',
          sessionId: 'sess-rt',
          agentName: 'bunny',
          request: {
            schemaVersion: 2,
            id: 'rt-q-1',
            title: 'Confirm style',
            steps: [
              {
                id: 'tone',
                question: 'Choose tone',
                selectionMode: 'single',
                options: [{ id: 'brief', label: 'Brief' }],
                allowOther: true,
                otherPlaceholder: 'Others...',
                required: true,
              },
            ],
          },
        },
      });

      // First permission reply fails at runtime -> 502 and card MUST stay pending.
      const permFail = await rawHttpRequest({
        port: rtServer.port,
        method: 'POST',
        path: '/v1/permissions/rt-perm-1',
        headers: authHeaders(rtServer.ownerToken, rtServer.port),
        body: JSON.stringify({ reply: 'allow-once' }),
      });
      assert.equal(permFail.status, 502);
      const snapAfterPermFail = rtServer.engine.getSnapshot();
      assert.equal(
        snapAfterPermFail.state.cards.find((c) => c.id === 'rt-perm-1')?.state,
        'pending',
        'Card must stay pending when runtime fails to confirm',
      );

      // Second permission reply succeeds -> 204, uses RuntimePermissionReply.AllowOnce (0), card becomes answered.
      const permOk = await rawHttpRequest({
        port: rtServer.port,
        method: 'POST',
        path: '/v1/permissions/rt-perm-1',
        headers: authHeaders(rtServer.ownerToken, rtServer.port),
        body: JSON.stringify({ reply: 'allow-once' }),
      });
      assert.equal(permOk.status, 204);
      assert.equal(lastPermReply, RuntimePermissionReply.AllowOnce);
      assert.equal(
        rtServer.engine
          .getSnapshot()
          .state.cards.find((c) => c.id === 'rt-perm-1')?.state,
        'answered',
      );

      // First questionnaire reply fails at runtime -> 502 and card MUST stay pending.
      const qFail = await rawHttpRequest({
        port: rtServer.port,
        method: 'POST',
        path: '/v1/questions/rt-q-1',
        headers: authHeaders(rtServer.ownerToken, rtServer.port),
        body: JSON.stringify({
          answers: [{ questionId: 'tone', kind: 'single', optionId: 'brief' }],
        }),
      });
      assert.equal(qFail.status, 502);
      assert.equal(
        rtServer.engine.getSnapshot().state.cards.find((c) => c.id === 'rt-q-1')
          ?.state,
        'pending',
      );

      // Second questionnaire reply succeeds -> 204 and card becomes answered.
      const qOk = await rawHttpRequest({
        port: rtServer.port,
        method: 'POST',
        path: '/v1/questions/rt-q-1',
        headers: authHeaders(rtServer.ownerToken, rtServer.port),
        body: JSON.stringify({
          answers: [{ questionId: 'tone', kind: 'single', optionId: 'brief' }],
        }),
      });
      assert.equal(qOk.status, 204);
      assert.ok(
        lastQuestPayload &&
          (lastQuestPayload as { schemaVersion?: number }).schemaVersion === 2,
      );
      assert.equal(
        rtServer.engine.getSnapshot().state.cards.find((c) => c.id === 'rt-q-1')
          ?.state,
        'answered',
      );
      pass(
        'P1 #2 runtime permission/questionnaire projection and confirmed reply semantics verified',
      );
    } finally {
      await rtServer.close();
    }

    // 12. P1 #1: PureHistoryStore commit-after-write & corrupt trailing JSONL repair
    const histFailDir = path.join(dataDir, 'hist-atomicity');
    const histStore = new PureHistoryStore({ dataDir: histFailDir });
    // Create a directory at pure-history.jsonl path to deterministically force appendFile failure.
    mkdirSync(histStore.filePath, { recursive: true });
    const testEntry: HistoryEntry = {
      id: 'hist-retry-1',
      at: new Date().toISOString(),
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      role: 'user',
      text: 'Must survive disk write retry',
      artifacts: [],
    };
    await assert.rejects(() => histStore.appendEntries([testEntry]));
    assert.equal(
      histStore.count(),
      0,
      'Failed disk append must not pollute in-memory entries or seenIds',
    );
    assert.equal(
      histStore.search('survive').length,
      0,
      'Failed disk append must not pollute in-memory search index',
    );
    rmSync(histStore.filePath, { recursive: true, force: true });

    const retried = await histStore.appendEntries([testEntry]);
    assert.equal(retried.length, 1);
    assert.equal(
      histStore.count(),
      1,
      'Retrying after transient disk failure must succeed without dropping history',
    );

    // Simulate crash leaving corrupt partial JSON line at EOF without newline.
    appendFileSync(histStore.filePath, '{"id":"corrupt-partial', 'utf8');
    const repairedStore = new PureHistoryStore({ dataDir: histFailDir });
    assert.equal(repairedStore.count(), 1);
    await repairedStore.appendEntries([
      {
        ...testEntry,
        id: 'hist-after-repair-2',
        text: 'Clean append after tail truncation',
      },
    ]);
    const reloadedStore = new PureHistoryStore({ dataDir: histFailDir });
    assert.equal(
      reloadedStore.count(),
      2,
      'Repaired JSONL tail must allow subsequent appends to parse cleanly',
    );
    pass(
      'P1 #1 PureHistoryStore commit-after-write rollback and JSONL tail repair verified',
    );

    // 12b. PureHistoryStore presorted index: multi-token search, interleaved timestamps, tie-breaking, source filter & limit clamping
    const histIndexDir = path.join(dataDir, 'hist-search-index');
    const idxStore = new PureHistoryStore({ dataDir: histIndexDir });
    const interleavedEntries: HistoryEntry[] = [
      {
        id: 'idx-mid',
        at: '2026-03-01T10:00:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-alpha',
        role: 'user',
        text: 'Spring Market Budget Overview',
        artifacts: [{ id: 'art-budget', title: 'Vendor Sheet' }],
      },
      {
        id: 'idx-old',
        at: '2026-03-01T09:00:00.000Z',
        source: { kind: 'miniapp', appId: 'notes' },
        segmentId: 'seg-beta',
        role: 'assistant',
        phase: 'final',
        text: 'Spring market checklist for notes app',
        artifacts: [],
      },
      {
        id: 'idx-tie-1',
        at: '2026-03-01T12:00:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-gamma',
        role: 'user',
        text: 'First arrival at noon with identical timestamp',
        artifacts: [],
      },
      {
        id: 'idx-tie-2',
        at: '2026-03-01T12:00:00.000Z',
        source: { kind: 'miniapp', appId: 'sheets' },
        segmentId: 'seg-gamma',
        role: 'assistant',
        phase: 'final',
        text: 'Second arrival at noon with identical timestamp',
        artifacts: [{ id: 'art-noon', title: 'Noon Summary' }],
      },
      {
        id: 'idx-interleaved-mid-2',
        at: '2026-03-01T11:00:00.000Z',
        source: { kind: 'miniapp', appId: 'notes' },
        segmentId: 'seg-delta',
        role: 'user',
        text: 'Midday spring market update',
        artifacts: [],
      },
    ];
    await idxStore.appendEntries(interleavedEntries);

    const assertIndexOrdering = (store: PureHistoryStore, label: string) => {
      // Interleaved timestamps + identical-timestamp tie-breaking (newest arrival wins)
      const all = store.listAll();
      assert.deepEqual(
        all.map((e) => e.id),
        [
          'idx-tie-2',
          'idx-tie-1',
          'idx-interleaved-mid-2',
          'idx-mid',
          'idx-old',
        ],
        `${label}: entries must be ordered newest-first with arrival-order tie-breaking`,
      );

      // Multi-token case-insensitive matching across text, segmentId, source, and artifact fields
      const multiToken = store.search('SPRING vendor seg-alpha');
      assert.deepEqual(
        multiToken.map((e) => e.id),
        ['idx-mid'],
        `${label}: multi-token search must match across text, artifact title, and segmentId`,
      );
      const miniappToken = store.search('miniapp sheets art-noon');
      assert.deepEqual(
        miniappToken.map((e) => e.id),
        ['idx-tie-2'],
        `${label}: multi-token search must match source appId and artifact id`,
      );

      // Source filtering
      const notesOnly = store.search('spring', {
        source: { kind: 'miniapp', appId: 'notes' },
      });
      assert.deepEqual(
        notesOnly.map((e) => e.id),
        ['idx-interleaved-mid-2', 'idx-old'],
        `${label}: source filter must isolate matching miniapp entries newest-first`,
      );
      const bunnyOnly = store.search('', { source: { kind: 'bunny' } });
      assert.deepEqual(
        bunnyOnly.map((e) => e.id),
        ['idx-tie-1', 'idx-mid'],
        `${label}: source filter must isolate bunny entries newest-first`,
      );

      // Limit truncation
      const limited = store.search('', { limit: 2 });
      assert.deepEqual(
        limited.map((e) => e.id),
        ['idx-tie-2', 'idx-tie-1'],
        `${label}: limit must return only the top N newest entries`,
      );
    };

    assertIndexOrdering(idxStore, 'in-memory');
    const reloadedIdxStore = new PureHistoryStore({ dataDir: histIndexDir });
    assertIndexOrdering(reloadedIdxStore, 'reloaded-from-disk');

    // Limit clamping (>500 clamped to 500; <=0 or non-finite defaults to 200)
    const clampDir = path.join(dataDir, 'hist-limit-clamp');
    const clampStore = new PureHistoryStore({ dataDir: clampDir });
    const bulkEntries: HistoryEntry[] = [];
    const bulkBase = Date.parse('2026-04-01T00:00:00.000Z');
    for (let i = 0; i < 550; i += 1) {
      bulkEntries.push({
        id: `bulk-${i}`,
        at: new Date(bulkBase + i * 1000).toISOString(),
        source: { kind: 'bunny' },
        segmentId: 'seg-bulk',
        role: 'user',
        text: `Bulk history entry ${i}`,
        artifacts: [],
      });
    }
    await clampStore.appendEntries(bulkEntries);
    assert.equal(
      clampStore.search('', { limit: 999 }).length,
      500,
      'limit > 500 must clamp to 500',
    );
    assert.equal(
      clampStore.search('', { limit: 0.5 }).length,
      0,
      'fractional limit in (0, 1) must floor to 0 results',
    );
    assert.equal(
      clampStore.search('', { limit: 0 }).length,
      200,
      'limit <= 0 must default to 200',
    );
    assert.equal(
      clampStore.search('', { limit: Number.NaN }).length,
      200,
      'non-finite limit must default to 200',
    );
    assert.equal(
      clampStore.listAll().length,
      200,
      'listAll() default limit must be 200',
    );
    assert.equal(
      clampStore.listAll()[0]?.id,
      'bulk-549',
      'listAll() must return newest entry first',
    );

    // CJK short-word, multi-token mixed CJK/ASCII/PR-number & Chinese artifact title regression
    const cjkDir = path.join(dataDir, 'hist-cjk-search');
    const cjkStore = new PureHistoryStore({ dataDir: cjkDir });
    await cjkStore.appendEntries([
      {
        id: 'cjk-1',
        at: '2026-04-02T09:00:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-cjk',
        role: 'user',
        text: '请处理跨终端审批与 PR #42 的历史定位问题',
        artifacts: [{ id: 'art-zh-1', title: '审批记录清单' }],
      },
      {
        id: 'cjk-2',
        at: '2026-04-02T10:00:00.000Z',
        source: { kind: 'miniapp', appId: 'paper' },
        segmentId: 'seg-cjk',
        role: 'assistant',
        phase: 'final',
        text: '已完成预算表修订，等待最终审批。',
        artifacts: [],
      },
    ]);
    const assertCjkSearch = (store: PureHistoryStore, label: string) => {
      assert.deepEqual(
        store.search('审批').map((e) => e.id),
        ['cjk-2', 'cjk-1'],
        `${label}: two-character CJK short word must match newest-first`,
      );
      assert.deepEqual(
        store.search('跨终端').map((e) => e.id),
        ['cjk-1'],
        `${label}: three-character CJK phrase must match`,
      );
      assert.deepEqual(
        store.search('预算').map((e) => e.id),
        ['cjk-2'],
        `${label}: CJK substring inside sentence must match`,
      );
      assert.deepEqual(
        store.search('审批 #42 pr').map((e) => e.id),
        ['cjk-1'],
        `${label}: mixed CJK + PR number + case-insensitive ASCII tokens must match`,
      );
      assert.deepEqual(
        store.search('记录清单').map((e) => e.id),
        ['cjk-1'],
        `${label}: Chinese artifact title must be indexed`,
      );
      assert.deepEqual(
        store.search('审批，#42').map((e) => e.id),
        ['cjk-1'],
        `${label}: CJK comma-separated tokens must match (#42)`,
      );
      assert.deepEqual(
        store.search('跨终端、审批').map((e) => e.id),
        ['cjk-1'],
        `${label}: CJK ideographic comma-separated tokens must match (#42)`,
      );
      assert.deepEqual(
        store.search('＃42　ＰＲ').map((e) => e.id),
        ['cjk-1'],
        `${label}: NFKC full-width PR/number query must match (#42)`,
      );
      assert.deepEqual(
        store.search('不存在的关键字').map((e) => e.id),
        [],
        `${label}: non-matching query must return empty array (#42)`,
      );
    };
    assertCjkSearch(cjkStore, 'cjk-in-memory');
    assertCjkSearch(
      new PureHistoryStore({ dataDir: cjkDir }),
      'cjk-reloaded-from-disk',
    );

    // #42: Tool sentinel stripping, multi-dimensional scope/project/session filters,
    // stable cursor pagination, same-scope session/turn location, and durable atomic deletion.
    const w1HistDir = path.join(dataDir, 'hist-w1-search');
    const w1HistStore = new PureHistoryStore({ dataDir: w1HistDir });

    // 12b-1: Sanitizer & extractor strictly strip tool/reasoning/streaming/notice noise
    const extracted = extractPureHistoryEntries(
      { kind: 'bunny' },
      'seg-alpha',
      [
        {
          kind: 'user',
          id: 'ext-user-1',
          at: '2026-04-03T08:00:00.000Z',
          text: '检查 klarkxy/tiny-bunny PR #42 的 context.md 改动',
          attachments: [],
          folders: [],
          // Inject non-allowlisted fields via cast to verify sanitizer drops them
          ...({
            toolCalls: [
              { name: 'bash', secret: 'TOOL_SENTINEL_MUST_NOT_INDEX' },
            ],
            reasoning: 'REASONING_SENTINEL_MUST_NOT_INDEX',
            mcpPayload: 'MCP_SENTINEL_MUST_NOT_INDEX',
          } as Record<string, unknown>),
        },
        {
          kind: 'progress',
          id: 'ext-progress-drop',
          at: '2026-04-03T08:00:10.000Z',
          taskId: 'PROGRESS_SENTINEL_MUST_NOT_INDEX',
        },
        {
          kind: 'assistant',
          id: 'ext-streaming-drop',
          at: '2026-04-03T08:00:20.000Z',
          phase: 'streaming',
          text: 'STREAMING_SENTINEL_MUST_NOT_INDEX',
          artifacts: [],
        },
        {
          kind: 'notice',
          id: 'ext-notice-drop',
          at: '2026-04-03T08:00:30.000Z',
          text: 'NOTICE_SENTINEL_MUST_NOT_INDEX',
          tone: 'info',
        },
        {
          kind: 'assistant',
          id: 'ext-assistant-1',
          at: '2026-04-03T08:01:00.000Z',
          phase: 'final',
          text: '已确认 klarkxy/tiny-bunny PR #42 的 context.md 与 demo-app 索引隔离正常。',
          artifacts: [{ id: 'art-42', title: '审查报告' }],
        },
      ],
      {
        sessionId: 'sess-alpha-1',
        projectId: 'proj-alpha',
        turnIdsByMessageId: {
          'ext-user-1': 'turn-1',
          'ext-assistant-1': 'turn-1',
        },
      },
    );
    assert.deepEqual(
      extracted.map((e) => e.id),
      ['hist-seg-alpha-ext-user-1', 'hist-seg-alpha-ext-assistant-1'],
      '#42: extractPureHistoryEntries must keep only user + final assistant entries',
    );
    const firstExtracted = extracted[0];
    assert.ok(firstExtracted, 'Expected first extracted history entry');
    const sanitizedDirect = sanitizeHistoryEntry({
      ...firstExtracted,
      ...({ toolOutput: 'RAW_TOOL_OUTPUT_SENTINEL' } as Record<
        string,
        unknown
      >),
    } as HistoryEntry);
    assert.equal(
      'toolOutput' in (sanitizedDirect as unknown as Record<string, unknown>),
      false,
    );
    assert.equal(
      'toolCalls' in (firstExtracted as unknown as Record<string, unknown>),
      false,
    );
    assert.equal(
      'reasoning' in (firstExtracted as unknown as Record<string, unknown>),
      false,
    );
    assert.equal(firstExtracted.sessionId, 'sess-alpha-1');
    assert.equal(firstExtracted.projectId, 'proj-alpha');
    assert.equal(firstExtracted.turnId, 'turn-1');
    // Multi-turn segment extraction must NEVER stamp a single turnId across unmapped messages
    const multiTurnExtracted = extractPureHistoryEntries(
      { kind: 'bunny' },
      'seg-multi',
      [
        {
          kind: 'user',
          id: 'mt-1',
          at: '2026-04-03T07:00:00.000Z',
          text: '第一轮提问？',
          attachments: [],
          folders: [],
        },
        {
          kind: 'user',
          id: 'mt-2',
          at: '2026-04-03T07:01:00.000Z',
          text: '第二轮无轮次标注',
          attachments: [],
          folders: [],
        },
      ],
      { sessionId: 'sess-multi', turnIdsByMessageId: { 'mt-1': 'turn-m1' } },
    );
    assert.equal(multiTurnExtracted[0]?.turnId, 'turn-m1');
    assert.equal(multiTurnExtracted[1]?.turnId, undefined);

    await w1HistStore.appendEntries([
      ...extracted,
      {
        id: 'alpha-turn-2',
        at: '2026-04-03T08:02:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-alpha',
        sessionId: 'sess-alpha-1',
        projectId: 'proj-alpha',
        turnId: 'turn-2',
        role: 'user',
        text: '继续核对 demo-app 在 proj-alpha 下的分页状态',
        artifacts: [],
      },
      {
        id: 'alpha-turn-3',
        at: '2026-04-03T08:03:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-alpha',
        sessionId: 'sess-alpha-1',
        projectId: 'proj-alpha',
        turnId: 'turn-3',
        role: 'assistant',
        phase: 'final',
        text: 'demo-app 分页状态已全部通过。',
        artifacts: [],
      },
      {
        id: 'beta-same-name',
        at: '2026-04-03T08:04:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-beta',
        sessionId: 'sess-beta-1',
        projectId: 'proj-beta',
        turnId: 'turn-b1',
        role: 'user',
        text: '检查同名目录 demo-app 在 proj-beta 下的构建配置',
        artifacts: [],
      },
      {
        id: 'mini-notes-1',
        at: '2026-04-03T08:05:00.000Z',
        source: { kind: 'miniapp', appId: 'notes' },
        segmentId: 'seg-notes',
        sessionId: 'sess-notes-1',
        projectId: 'proj-alpha',
        turnId: 'turn-n1',
        role: 'assistant',
        phase: 'final',
        text: 'MiniApp notes 记录：demo-app 发布说明',
        artifacts: [{ id: 'art-note', title: '发布说明' }],
      },
    ]);

    const assertW1HistoryFeatures = (
      store: PureHistoryStore,
      label: string,
    ) => {
      // Tool/reasoning/progress/streaming/notice sentinels must never be searchable
      for (const sentinel of [
        'TOOL_SENTINEL_MUST_NOT_INDEX',
        'REASONING_SENTINEL_MUST_NOT_INDEX',
        'MCP_SENTINEL_MUST_NOT_INDEX',
        'PROGRESS_SENTINEL_MUST_NOT_INDEX',
        'STREAMING_SENTINEL_MUST_NOT_INDEX',
        'NOTICE_SENTINEL_MUST_NOT_INDEX',
      ]) {
        assert.deepEqual(
          store.search(sentinel),
          [],
          `${label}: sentinel "${sentinel}" must never be indexed`,
        );
      }

      // Mixed repo path + PR number + filename matching
      assert.deepEqual(
        store.search('klarkxy/tiny-bunny #42 context.md').map((e) => e.id),
        ['hist-seg-alpha-ext-assistant-1', 'hist-seg-alpha-ext-user-1'],
        `${label}: repo path + PR number + filename tokens must match newest-first`,
      );

      // Multi-dimensional filters & same-basename repo isolation via projectId
      assert.deepEqual(
        store
          .search('demo-app', { scope: 'bunny', projectId: 'proj-alpha' })
          .map((e) => e.id),
        ['alpha-turn-3', 'alpha-turn-2', 'hist-seg-alpha-ext-assistant-1'],
        `${label}: scope=bunny + projectId=proj-alpha must exclude proj-beta & miniapp`,
      );
      assert.deepEqual(
        store
          .search('demo-app', { scope: 'bunny', projectId: 'proj-beta' })
          .map((e) => e.id),
        ['beta-same-name'],
        `${label}: same-basename repo proj-beta must isolate cleanly from proj-alpha`,
      );
      assert.deepEqual(
        store
          .search('demo-app', { scope: 'miniapp', appId: 'notes' })
          .map((e) => e.id),
        ['mini-notes-1'],
        `${label}: scope=miniapp + appId filter must isolate MiniApp notes`,
      );
      assert.deepEqual(
        store
          .search('demo-app', { role: 'user', sessionId: 'sess-alpha-1' })
          .map((e) => e.id),
        ['alpha-turn-2'],
        `${label}: role + sessionId filter must match exact turn`,
      );
      assert.deepEqual(
        store.search('', { hasArtifacts: true }).map((e) => e.id),
        ['mini-notes-1', 'hist-seg-alpha-ext-assistant-1'],
        `${label}: hasArtifacts=true filter must match only entries with artifacts`,
      );
      assert.deepEqual(
        store
          .search('', {
            since: '2026-04-03T08:02:00.000Z',
            until: '2026-04-03T08:04:00.000Z',
          })
          .map((e) => e.id),
        ['beta-same-name', 'alpha-turn-3', 'alpha-turn-2'],
        `${label}: since/until inclusive window must filter accurately`,
      );

      // Same-scope session/turn location & context expansion (must NOT cross session/project/source)
      const located = store.locateEntry('alpha-turn-2', { contextRadius: 1 });
      assert.ok(located, `${label}: locateEntry must find existing entry`);
      assert.equal(located.entry.id, 'alpha-turn-2');
      assert.deepEqual(located.location, {
        entryId: 'alpha-turn-2',
        source: { kind: 'bunny' },
        segmentId: 'seg-alpha',
        sessionId: 'sess-alpha-1',
        projectId: 'proj-alpha',
        turnId: 'turn-2',
        at: '2026-04-03T08:02:00.000Z',
      });
      assert.deepEqual(
        located.before.map((e) => e.id),
        ['hist-seg-alpha-ext-assistant-1'],
        `${label}: locateEntry before must return chronological preceding turn in same scope`,
      );
      assert.deepEqual(
        located.after.map((e) => e.id),
        ['alpha-turn-3'],
        `${label}: locateEntry after must return chronological following turn in same scope`,
      );
      const locatedFull = store.locateEntry('alpha-turn-2', {
        contextRadius: 10,
      });
      assert.deepEqual(
        [
          ...(locatedFull?.before.map((e) => e.id) ?? []),
          locatedFull?.entry.id,
          ...(locatedFull?.after.map((e) => e.id) ?? []),
        ],
        [
          'hist-seg-alpha-ext-user-1',
          'hist-seg-alpha-ext-assistant-1',
          'alpha-turn-2',
          'alpha-turn-3',
        ],
        `${label}: locateEntry must never leak other sessions, projects, or MiniApp entries`,
      );
      assert.equal(store.locateEntry('non-existent-entry'), undefined);
    };

    assertW1HistoryFeatures(w1HistStore, 'w1-in-memory');
    assertW1HistoryFeatures(
      new PureHistoryStore({ dataDir: w1HistDir }),
      'w1-reloaded-from-disk',
    );

    // 12b-2: Stable cursor pagination even when a newer entry arrives between pages
    const page1 = w1HistStore.searchPage('', { limit: 2 });
    assert.deepEqual(
      page1.items.map((e) => e.id),
      ['mini-notes-1', 'beta-same-name'],
      'searchPage page 1 must return newest 2 items',
    );
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor, 'searchPage page 1 must return nextCursor');

    // Insert a brand-new entry while user is paging; page 2 must not duplicate or skip items
    await w1HistStore.appendEntries([
      {
        id: 'newest-during-paging',
        at: '2026-04-03T09:00:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-alpha',
        sessionId: 'sess-alpha-1',
        projectId: 'proj-alpha',
        role: 'user',
        text: '翻页期间新插入的记录',
        artifacts: [],
      },
    ]);
    const page2 = w1HistStore.searchPage('', {
      limit: 2,
      cursor: page1.nextCursor,
    });
    assert.deepEqual(
      page2.items.map((e) => e.id),
      ['alpha-turn-3', 'alpha-turn-2'],
      'searchPage page 2 must stay anchored to page 1 cursor despite newer writes',
    );
    assert.equal(page2.hasMore, true);
    const page3 = w1HistStore.searchPage('', {
      limit: 2,
      cursor: page2.nextCursor,
    });
    assert.deepEqual(
      page3.items.map((e) => e.id),
      ['hist-seg-alpha-ext-assistant-1', 'hist-seg-alpha-ext-user-1'],
      'searchPage page 3 must return remaining oldest items',
    );
    assert.equal(page3.hasMore, false);
    assert.equal(page3.nextCursor, undefined);
    // Fractional limit < 1 in searchPage must never report hasMore=true without a cursor
    const zeroLimitPage = w1HistStore.searchPage('', { limit: 0.5 });
    assert.deepEqual(zeroLimitPage.items, []);
    assert.equal(zeroLimitPage.hasMore, false);
    assert.equal(zeroLimitPage.nextCursor, undefined);
    // Malformed & invalid-timestamp cursors must fail closed
    for (const badCursor of [
      'not-a-valid-cursor!',
      Buffer.from(
        JSON.stringify({ at: 'zzz', id: 'missing', seq: 0 }),
        'utf8',
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ at: '2026-02-30T00:00:00Z', id: 'missing', seq: 0 }),
        'utf8',
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ at: '2026-04-03T08:00:00.000Z', id: 'missing' }),
        'utf8',
      ).toString('base64url'),
    ]) {
      assert.throws(
        () => w1HistStore.searchPage('', { cursor: badCursor }),
        /Invalid history search cursor/u,
        `Malformed cursor "${badCursor}" must fail closed`,
      );
    }

    // 12b-2b: Punctuation-only query must match literal punctuation, never degrade into match-all
    const punctDir = path.join(dataDir, 'hist-punct-search');
    const punctStore = new PureHistoryStore({ dataDir: punctDir });
    await punctStore.appendEntries([
      {
        id: 'punct-plain',
        at: '2026-04-03T10:00:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-p',
        role: 'user',
        text: '审批完成',
        artifacts: [],
      },
      {
        id: 'punct-question',
        at: '2026-04-03T10:01:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-p',
        role: 'user',
        text: '需要继续吗？',
        artifacts: [],
      },
    ]);
    assert.deepEqual(
      punctStore.search('？').map((e) => e.id),
      ['punct-question'],
      'Punctuation-only query "？" must match only entries containing "?"/"？"',
    );
    assert.deepEqual(
      punctStore.search('！？'),
      [],
      'Non-matching punctuation-only query must return empty array',
    );

    // 12b-2c: Same-timestamp cursor deletion fallback must NOT skip remaining same-timestamp entries
    const tieCursorDir = path.join(dataDir, 'hist-tie-cursor');
    const tieCursorStore = new PureHistoryStore({ dataDir: tieCursorDir });
    await tieCursorStore.appendEntries([
      {
        id: 'tie-A',
        at: '2026-04-03T08:00:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-tie',
        role: 'user',
        text: 'tie A',
        artifacts: [],
      },
      {
        id: 'tie-B',
        at: '2026-04-03T08:00:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-tie',
        role: 'user',
        text: 'tie B',
        artifacts: [],
      },
      {
        id: 'tie-C',
        at: '2026-04-03T08:00:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-tie',
        role: 'user',
        text: 'tie C',
        artifacts: [],
      },
    ]);
    const tiePage1 = tieCursorStore.searchPage('', { limit: 1 });
    assert.deepEqual(
      tiePage1.items.map((e) => e.id),
      ['tie-C'],
    );
    assert.ok(tiePage1.nextCursor);
    await tieCursorStore.deleteEntries(['tie-C']);
    const tiePage2 = tieCursorStore.searchPage('', {
      limit: 2,
      cursor: tiePage1.nextCursor,
    });
    assert.deepEqual(
      tiePage2.items.map((e) => e.id),
      ['tie-B', 'tie-A'],
      'Deleting same-timestamp cursor item must still return remaining same-timestamp entries',
    );

    // 12b-2d: Transitive timestamp comparator across valid offset timestamps & unparseable timestamps
    const mixedTsDir = path.join(dataDir, 'hist-mixed-ts');
    const mixedTsStore = new PureHistoryStore({ dataDir: mixedTsDir });
    await mixedTsStore.appendEntries([
      {
        id: 'ts-B',
        at: '2026-04-03T09:00:00Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-ts',
        role: 'user',
        text: 'ts B',
        artifacts: [],
      },
      {
        id: 'ts-A',
        at: '2026-04-03T10:00:00+02:00',
        source: { kind: 'bunny' },
        segmentId: 'seg-ts',
        role: 'user',
        text: 'ts A',
        artifacts: [],
      },
      {
        id: 'ts-C-broken',
        at: '2026-04-03T09:30:broken',
        source: { kind: 'bunny' },
        segmentId: 'seg-ts',
        role: 'user',
        text: 'ts C broken',
        artifacts: [],
      },
    ]);
    const inMemMixedOrder = mixedTsStore.listAll().map((e) => e.id);
    const reloadedMixedOrder = new PureHistoryStore({ dataDir: mixedTsDir })
      .listAll()
      .map((e) => e.id);
    assert.deepEqual(
      inMemMixedOrder,
      ['ts-B', 'ts-A', 'ts-C-broken'],
      'Valid timestamps must sort chronologically ahead of unparseable timestamps',
    );
    assert.deepEqual(
      reloadedMixedOrder,
      inMemMixedOrder,
      'In-memory and disk-reloaded order must stay identical for mixed timestamps',
    );
    // Self-generated cursor landing on a legacy non-ISO entry must still paginate cleanly
    await mixedTsStore.appendEntries([
      {
        id: 'ts-D-broken-older',
        at: '2026-04-03T09:00:broken',
        source: { kind: 'bunny' },
        segmentId: 'seg-ts',
        role: 'user',
        text: 'ts D older broken',
        artifacts: [],
      },
    ]);
    const mixedPage1 = mixedTsStore.searchPage('', { limit: 3 });
    assert.deepEqual(
      mixedPage1.items.map((e) => e.id),
      ['ts-B', 'ts-A', 'ts-C-broken'],
    );
    assert.equal(mixedPage1.hasMore, true);
    assert.ok(mixedPage1.nextCursor);
    const mixedPage2 = mixedTsStore.searchPage('', {
      limit: 3,
      cursor: mixedPage1.nextCursor,
    });
    assert.deepEqual(
      mixedPage2.items.map((e) => e.id),
      ['ts-D-broken-older'],
      'Self-generated cursor on legacy non-ISO timestamp entry must continue pagination',
    );
    assert.equal(mixedPage2.hasMore, false);
    // Explicit until bound must exclude unparseable timestamps
    assert.deepEqual(
      mixedTsStore.search('', { until: '2020-01-01T00:00:00Z' }),
      [],
      'Explicit until bound must never return entries with unparseable timestamps',
    );
    // Sub-millisecond ISO timestamp filtering precision
    const subMsDir = path.join(dataDir, 'hist-subms');
    const subMsStore = new PureHistoryStore({ dataDir: subMsDir });
    await subMsStore.appendEntries([
      {
        id: 'subms-early',
        at: '2026-04-03T08:00:00.123100Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-subms',
        role: 'user',
        text: 'subms early',
        artifacts: [],
      },
      {
        id: 'subms-late',
        at: '2026-04-03T08:00:00.123900Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-subms',
        role: 'user',
        text: 'subms late',
        artifacts: [],
      },
    ]);
    assert.deepEqual(
      subMsStore
        .search('', { since: '2026-04-03T08:00:00.123500Z' })
        .map((e) => e.id),
      ['subms-late'],
      'Sub-millisecond since filter must exclude earlier sub-millisecond entries',
    );
    assert.deepEqual(
      subMsStore
        .search('', { until: '2026-04-03T08:00:00.123500Z' })
        .map((e) => e.id),
      ['subms-early'],
      'Sub-millisecond until filter must exclude later sub-millisecond entries',
    );
    assert.deepEqual(
      subMsStore
        .search('', {
          since: '2026-04-03T08:00:00.123100Z',
          until: '2026-04-03T08:00:00.123100Z',
        })
        .map((e) => e.id),
      ['subms-early'],
      'Exact sub-millisecond since/until bounds must match inclusive boundary entry',
    );
    assert.deepEqual(
      subMsStore
        .search('', {
          since: '2026-04-03T08:00:00.123500Z',
          until: '2026-04-03T08:00:00.123900Z',
        })
        .map((e) => e.id),
      ['subms-late'],
      'Sub-millisecond since/until window must include exact upper bound entry',
    );
    assert.deepEqual(
      subMsStore.search('', {
        since: '2026-04-03T08:00:00.123200Z',
        until: '2026-04-03T08:00:00.123800Z',
      }),
      [],
      'Sub-millisecond window between entries must return empty array',
    );

    // Invalid since/until bounds and reversed since > until windows with valid & invalid cursors
    const validIsoCursor = Buffer.from(
      JSON.stringify({
        at: '2026-04-03T08:00:00.123900Z',
        id: 'missing-anchor',
        seq: 0,
      }),
      'utf8',
    ).toString('base64url');
    const nonIsoMissingCursor = Buffer.from(
      JSON.stringify({
        at: 'not-a-timestamp',
        id: 'missing-anchor',
        seq: 0,
      }),
      'utf8',
    ).toString('base64url');
    for (const impossibleOpts of [
      { since: 'invalid-date' },
      { until: 'invalid-date' },
      {
        since: '2026-04-03T08:00:00.123900Z',
        until: '2026-04-03T08:00:00.123100Z',
      },
    ]) {
      assert.deepEqual(
        subMsStore.search('', impossibleOpts),
        [],
        'Impossible date filter must return empty array from search',
      );
      const emptyPage = subMsStore.searchPage('', impossibleOpts);
      assert.deepEqual(emptyPage, {
        items: [],
        hasMore: false,
        totalMatched: 0,
      });
      const emptyWithValidCursor = subMsStore.searchPage('', {
        ...impossibleOpts,
        cursor: validIsoCursor,
      });
      assert.deepEqual(emptyWithValidCursor, {
        items: [],
        hasMore: false,
        totalMatched: 0,
      });
      assert.throws(
        () =>
          subMsStore.searchPage('', {
            ...impossibleOpts,
            cursor: '!!!malformed-cursor!!!',
          }),
        InvalidHistoryCursorError,
        'Malformed cursor must still throw InvalidHistoryCursorError on impossible date filters',
      );
      assert.throws(
        () =>
          subMsStore.searchPage('', {
            ...impossibleOpts,
            cursor: nonIsoMissingCursor,
          }),
        InvalidHistoryCursorError,
        'Missing non-ISO cursor anchor must still throw InvalidHistoryCursorError on impossible date filters',
      );
    }

    // Identical-timestamp chronological appends preserve newest-first seq ordering, pagination & locateEntry
    const sameTsDir = path.join(dataDir, 'hist-same-ts');
    const sameTsStore = new PureHistoryStore({ dataDir: sameTsDir });
    const sharedAt = '2026-04-03T10:00:00.000Z';
    await sameTsStore.appendEntries([
      {
        id: 'same-ts-1',
        at: sharedAt,
        source: { kind: 'bunny' },
        segmentId: 'seg-same-ts',
        role: 'user',
        text: 'same timestamp 1',
        artifacts: [],
      },
      {
        id: 'same-ts-2',
        at: sharedAt,
        source: { kind: 'bunny' },
        segmentId: 'seg-same-ts',
        role: 'assistant',
        phase: 'final',
        text: 'same timestamp 2',
        artifacts: [],
      },
    ]);
    await sameTsStore.appendEntries([
      {
        id: 'same-ts-3',
        at: sharedAt,
        source: { kind: 'bunny' },
        segmentId: 'seg-same-ts',
        role: 'user',
        text: 'same timestamp 3',
        artifacts: [],
      },
      {
        id: 'same-ts-4',
        at: sharedAt,
        source: { kind: 'bunny' },
        segmentId: 'seg-same-ts',
        role: 'assistant',
        phase: 'final',
        text: 'same timestamp 4',
        artifacts: [],
      },
    ]);
    assert.deepEqual(
      sameTsStore.listAll().map((e) => e.id),
      ['same-ts-4', 'same-ts-3', 'same-ts-2', 'same-ts-1'],
      'Identical-timestamp chronological appends must sort newest-first by monotonic seq',
    );
    const sameTsPage1 = sameTsStore.searchPage('', {
      limit: 2,
      since: sharedAt,
      until: sharedAt,
    });
    assert.deepEqual(
      sameTsPage1.items.map((e) => e.id),
      ['same-ts-4', 'same-ts-3'],
    );
    assert.equal(sameTsPage1.totalMatched, 4);
    assert.equal(sameTsPage1.hasMore, true);
    assert.ok(sameTsPage1.nextCursor);
    const sameTsPage2 = sameTsStore.searchPage('', {
      limit: 2,
      since: sharedAt,
      until: sharedAt,
      cursor: sameTsPage1.nextCursor,
    });
    assert.deepEqual(
      sameTsPage2.items.map((e) => e.id),
      ['same-ts-2', 'same-ts-1'],
    );
    assert.equal(sameTsPage2.hasMore, false);
    const locatedSameTs = sameTsStore.locateEntry('same-ts-2', {
      contextRadius: 2,
    });
    assert.deepEqual(
      locatedSameTs?.before.map((e) => e.id),
      ['same-ts-1'],
      'locateEntry before slice must remain oldest-first for identical timestamps',
    );
    assert.deepEqual(
      locatedSameTs?.after.map((e) => e.id),
      ['same-ts-3', 'same-ts-4'],
      'locateEntry after slice must remain oldest-first for identical timestamps',
    );
    assert.deepEqual(
      new PureHistoryStore({ dataDir: sameTsDir }).listAll().map((e) => e.id),
      ['same-ts-4', 'same-ts-3', 'same-ts-2', 'same-ts-1'],
      'Identical-timestamp seq ordering must survive disk reload',
    );

    // 12b-2e: Symmetric locateEntry scope matching (no cross-session leakage for legacy entries)
    const symDir = path.join(dataDir, 'hist-sym-locate');
    const symStore = new PureHistoryStore({ dataDir: symDir });
    await symStore.appendEntries([
      {
        id: 'sym-sess-A',
        at: '2026-04-03T11:00:00.000Z',
        source: { kind: 'miniapp', appId: 'notes' },
        segmentId: 'seg-shared',
        sessionId: 'sess-A',
        role: 'user',
        text: 'session A message',
        artifacts: [],
      },
      {
        id: 'sym-legacy',
        at: '2026-04-03T11:01:00.000Z',
        source: { kind: 'miniapp', appId: 'notes' },
        segmentId: 'seg-shared',
        role: 'user',
        text: 'legacy message without sessionId',
        artifacts: [],
      },
      {
        id: 'sym-sess-B',
        at: '2026-04-03T11:02:00.000Z',
        source: { kind: 'miniapp', appId: 'notes' },
        segmentId: 'seg-shared',
        sessionId: 'sess-B',
        role: 'user',
        text: 'session B message',
        artifacts: [],
      },
    ]);
    const locatedLegacy = symStore.locateEntry('sym-legacy', {
      contextRadius: 2,
    });
    assert.deepEqual(
      locatedLegacy?.before,
      [],
      'Legacy entry must not pull in session A',
    );
    assert.deepEqual(
      locatedLegacy?.after,
      [],
      'Legacy entry must not pull in session B',
    );
    const locatedSessA = symStore.locateEntry('sym-sess-A', {
      contextRadius: 2,
    });
    assert.deepEqual(
      locatedSessA?.after,
      [],
      'Session A entry must not pull in legacy or session B',
    );

    // 12b-2f: Sibling PureHistoryStore instance deleting old entry must NOT clobber newer sibling append
    const siblingDir = path.join(dataDir, 'hist-sibling-delete');
    const storeA = new PureHistoryStore({ dataDir: siblingDir });
    await storeA.appendEntries([
      {
        id: 'sib-a',
        at: '2026-04-03T12:00:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-sib',
        role: 'user',
        text: 'record a',
        artifacts: [],
      },
    ]);
    const storeB = new PureHistoryStore({ dataDir: siblingDir });
    await storeA.appendEntries([
      {
        id: 'sib-b',
        at: '2026-04-03T12:01:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-sib',
        role: 'user',
        text: 'record b written by A after B opened',
        artifacts: [],
      },
    ]);
    assert.equal(await storeB.deleteEntries(['sib-a']), 1);
    assert.equal(
      storeA.locateEntry('sib-a'),
      undefined,
      'Sibling storeA must immediately drop sib-a deleted by storeB',
    );
    assert.deepEqual(
      storeA.listAll().map((e) => e.id),
      ['sib-b'],
      'Sibling storeA must immediately observe deletion committed by storeB',
    );
    const reAppended = await storeA.appendEntries([
      {
        id: 'sib-a',
        at: '2026-04-03T12:02:00.000Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-sib',
        role: 'user',
        text: 're-archived a',
        artifacts: [],
      },
    ]);
    assert.equal(
      reAppended.length,
      1,
      'Sibling storeA must allow re-archiving deleted id',
    );
    assert.deepEqual(
      new PureHistoryStore({ dataDir: siblingDir }).listAll().map((e) => e.id),
      ['sib-a', 'sib-b'],
      'Sibling store delete and subsequent re-append must stay consistent across disk reload',
    );

    // 12b-3: Durable atomic deletion + disk reload consistency
    const deletedCount = await w1HistStore.deleteEntries([
      'beta-same-name',
      'newest-during-paging',
      'never-existed',
    ]);
    assert.equal(
      deletedCount,
      2,
      'deleteEntries must report exact deleted count',
    );
    assert.equal(w1HistStore.locateEntry('beta-same-name'), undefined);
    assert.deepEqual(w1HistStore.search('proj-beta'), []);
    const reloadedAfterDelete = new PureHistoryStore({ dataDir: w1HistDir });
    assert.equal(reloadedAfterDelete.locateEntry('beta-same-name'), undefined);
    assert.equal(
      reloadedAfterDelete.locateEntry('newest-during-paging'),
      undefined,
    );
    assert.deepEqual(
      reloadedAfterDelete.listAll().map((e) => e.id),
      [
        'mini-notes-1',
        'alpha-turn-3',
        'alpha-turn-2',
        'hist-seg-alpha-ext-assistant-1',
        'hist-seg-alpha-ext-user-1',
      ],
      'Deleted entries must remain absent after reloading from disk',
    );

    pass(
      'PureHistoryStore presorted index, CJK/NFKC tokenization, multi-dimensional filters, stable cursor pagination, locateEntry & atomic delete (#42) verified',
    );

    // 13. P2: Event log cursor out-of-window (410) / ahead-of-head (409) & realpath ~/.minimax guard
    const winDir = path.join(dataDir, 'window-check');
    const winServer = await startCoreServer({
      dataDir: winDir,
      runtimeMode: 'offline',
      writeIpcFile: false,
      maxRetainedEvents: 3,
    });
    try {
      const initialWinCursor = winServer.engine.events.currentCursor();
      for (let i = 0; i < 6; i += 1) {
        winServer.engine.events.emit({
          type: 'notice.read',
          noticeId: `ev-win-${i}`,
        });
      }
      const evictedRes = await rawHttpRequest({
        port: winServer.port,
        method: 'GET',
        path: `/v1/events?afterCursor=${encodeURIComponent(initialWinCursor)}`,
        headers: authHeaders(winServer.ownerToken, winServer.port),
      });
      assert.equal(
        evictedRes.status,
        410,
        'Evicted afterCursor must return 410 CURSOR_EXPIRED',
      );

      const aheadCursor = formatCursor(
        parseCursorSequence(winServer.engine.events.currentCursor()) + 9999,
        winServer.engine.events.currentEpoch,
      );
      const aheadRes = await rawHttpRequest({
        port: winServer.port,
        method: 'GET',
        path: `/v1/events?afterCursor=${encodeURIComponent(aheadCursor)}`,
        headers: authHeaders(winServer.ownerToken, winServer.port),
      });
      assert.equal(
        aheadRes.status,
        409,
        'Ahead-of-head afterCursor must return 409 CURSOR_RESYNC_REQUIRED',
      );

      const minimaxDir = path.join(homedir(), '.minimax');
      const minimaxForbidden = await rawHttpRequest({
        port: winServer.port,
        method: 'POST',
        path: '/v1/folders/grants',
        headers: authHeaders(winServer.ownerToken, winServer.port),
        body: JSON.stringify({
          folder: { id: 'bad-home', name: '.minimax', kind: 'folder' },
          path:
            process.platform === 'win32' ? `\\\\?\\${minimaxDir}` : minimaxDir,
          access: 'read',
        }),
      });
      assert.equal(
        minimaxForbidden.status,
        400,
        'Granting ~/.minimax (including \\\\?\\ prefix) must be rejected',
      );
      pass(
        'P2 cursor window eviction (410), ahead-of-head (409), and realpath ~/.minimax grant guard verified',
      );
    } finally {
      await winServer.close();
    }

    // 13b. WP-D: Instance-epoch cursor format, stale/legacy epoch 409, ephemeral message.delta without cursor, and pendingLines overflow -> 409
    const wpdDir = path.join(dataDir, 'wpd-event-log-resync');
    const wpdServer = await startCoreServer({
      dataDir: wpdDir,
      runtimeMode: 'offline',
      offlineTurnDelayMs: 10,
      writeIpcFile: false,
      maxRetainedEvents: 3,
    });
    try {
      const initCursor = wpdServer.engine.events.currentCursor();
      assert.match(
        initCursor,
        /^ev-[A-Za-z0-9]+-\d+$/u,
        `Core cursor must use epoch format ev-<epoch>-<seq>, got ${initCursor}`,
      );
      assert.ok(
        parseCursorSequence(initCursor) >= 1_000,
        `Startup cursor seq must include safety margin (>= 1000), got ${initCursor}`,
      );

      // Legacy ev-<seq> cursor and stale-epoch cursor MUST return HTTP 409 CURSOR_RESYNC_REQUIRED.
      const legacyCursorRes = await rawHttpRequest({
        port: wpdServer.port,
        method: 'GET',
        path: '/v1/events?afterCursor=ev-1',
        headers: authHeaders(wpdServer.ownerToken, wpdServer.port),
      });
      assert.equal(
        legacyCursorRes.status,
        409,
        'Legacy ev-<seq> cursor must return 409 CURSOR_RESYNC_REQUIRED',
      );

      const staleEpochRes = await rawHttpRequest({
        port: wpdServer.port,
        method: 'GET',
        path: '/v1/events?afterCursor=ev-staleepoch00-1001',
        headers: authHeaders(wpdServer.ownerToken, wpdServer.port),
      });
      assert.equal(
        staleEpochRes.status,
        409,
        'Stale-epoch cursor must return 409 CURSOR_RESYNC_REQUIRED',
      );

      // Emit a durable marker, then open SSE and stream an offline wish + many ephemeral message.delta frames.
      const durableMarker = wpdServer.engine.events.emit({
        type: 'notice.read',
        noticeId: 'wpd-marker-before-deltas',
      });
      const cursorBeforeDeltas = durableMarker.cursor;
      const wpdSse = await openSseStream({
        port: wpdServer.port,
        token: wpdServer.ownerToken,
        afterCursor: initCursor,
      });
      try {
        // Trigger a real offline turn (which emits message.delta + terminal message.upsert)
        // AND flood > maxRetainedEvents ephemeral message.delta frames.
        for (let i = 0; i < 10; i += 1) {
          wpdServer.engine.events.broadcastEphemeral({
            type: 'message.delta',
            source: { kind: 'bunny' },
            segmentId: 'seg-wpd',
            messageId: 'msg-wpd-flood',
            text: `delta-${i}`,
          });
        }
        const cursorAfterFlood = wpdServer.engine.events.currentCursor();
        assert.equal(
          cursorAfterFlood,
          cursorBeforeDeltas,
          'Ephemeral message.delta flood must NOT advance durable cursor',
        );

        const wishRes = await rawHttpRequest({
          port: wpdServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(wpdServer.ownerToken, wpdServer.port),
          body: JSON.stringify({
            requestId: 'wpd-ephemeral-delta-req',
            deliveryMode: 'send',
            text: 'WP-D ephemeral delta check',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(wishRes.status, 200);
        await wpdSse.waitFor(
          (evts) =>
            evts.some(
              (e) =>
                e.type === 'message.upsert' &&
                e.message.kind === 'assistant' &&
                e.message.phase === 'final',
            ) && evts.some((e) => e.type === 'message.delta'),
        );
        await wpdServer.engine.waitForIdle();

        const deltaEvents = wpdSse.events.filter(
          (e) => e.type === 'message.delta',
        );
        assert.ok(
          deltaEvents.length >= 11,
          'Connected SSE client must still receive live ephemeral message.delta frames',
        );
        for (const deltaEvt of deltaEvents) {
          assert.equal(
            deltaEvt.cursor,
            undefined,
            'Ephemeral message.delta frames must NOT carry a cursor',
          );
          assert.equal(
            'cursor' in deltaEvt,
            false,
            'Ephemeral message.delta JSON must omit cursor property',
          );
        }
      } finally {
        await wpdSse.close();
      }

      // Verify durable window was NOT evicted and events.jsonl was NOT polluted by 20+
      // ephemeral message.delta frames even while an active SSE client is attached.
      const windowCheckDir = path.join(dataDir, 'wpd-delta-no-evict');
      const noEvictServer = await startCoreServer({
        dataDir: windowCheckDir,
        runtimeMode: 'offline',
        writeIpcFile: false,
        maxRetainedEvents: 3,
      });
      try {
        const baseCursor = noEvictServer.engine.events.currentCursor();
        noEvictServer.engine.events.emit({
          type: 'notice.read',
          noticeId: 'keep-1',
        });
        noEvictServer.engine.events.emit({
          type: 'notice.read',
          noticeId: 'keep-2',
        });
        const activeSse = await openSseStream({
          port: noEvictServer.port,
          token: noEvictServer.ownerToken,
        });
        try {
          assert.ok(
            noEvictServer.engine.events.activeClientCount() >= 1,
            'SSE client must be attached so broadcastEphemeral exercises its full fan-out path',
          );
          for (let i = 0; i < 20; i += 1) {
            noEvictServer.engine.events.broadcastEphemeral({
              type: 'message.delta',
              source: { kind: 'bunny' },
              segmentId: 'seg-1',
              messageId: 'm-1',
              text: `d-${i}`,
            });
          }
          await activeSse.waitFor(
            (evts) =>
              evts.filter((e) => e.type === 'message.delta').length >= 20,
          );
        } finally {
          await activeSse.close();
        }
        const kept = noEvictServer.engine.events.listAfter(baseCursor);
        assert.equal(
          kept.length,
          2,
          'Ephemeral message.delta events with active SSE client must never evict durable events from retained window',
        );
        await noEvictServer.engine.events.flush();
        const persistedRaw = readFileSync(
          noEvictServer.engine.events.filePath,
          'utf8',
        );
        assert.equal(
          persistedRaw.includes('"message.delta"'),
          false,
          'Ephemeral message.delta must never be persisted to events.jsonl',
        );
      } finally {
        await noEvictServer.close();
      }

      // Verify pendingLines buffer cap invalidates older cursors with 409 instead of unbounded growth.
      const overflowDir = path.join(dataDir, 'wpd-pending-overflow');
      const overflowLog = new CoreEventLog(overflowDir, {
        maxRetainedEvents: 50,
        maxPendingLines: 5,
      });
      // Block disk writes by creating a directory at events.jsonl so pendingLines cannot flush.
      mkdirSync(overflowLog.filePath, { recursive: true });
      const preOverflowCursor = overflowLog.emit({
        type: 'notice.read',
        noticeId: 'pre-overflow-1',
      }).cursor;
      for (let i = 0; i < 12; i += 1) {
        overflowLog.emit({
          type: 'notice.read',
          noticeId: `overflow-${i}`,
        });
      }
      assert.throws(
        () => overflowLog.listAfter(preOverflowCursor),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 409 &&
          err.code === 'CURSOR_RESYNC_REQUIRED',
        'Pre-overflow cursor must fail with HTTP 409 CURSOR_RESYNC_REQUIRED after pendingLines cap exceeded',
      );
      rmSync(overflowLog.filePath, { recursive: true, force: true });
      await overflowLog.flush();

      pass(
        'WP-D epoch cursors, stale/legacy 409, ephemeral message.delta without cursor, and pendingLines cap verified',
      );
    } finally {
      await wpdServer.close();
    }

    // 14. Custom BYOK provider endpoint/models configuration, strict URL validation & persistence
    const byokDir = path.join(dataDir, 'single-model-catalog-check');
    const savedEnv: Record<string, string | undefined> = {
      MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
      MINIMAX_CODING_API_KEY: process.env.MINIMAX_CODING_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      TINY_BUNNY_OPENAI_API_KEY: process.env.TINY_BUNNY_OPENAI_API_KEY,
      TINY_BUNNY_OPENAI_BASE_URL: process.env.TINY_BUNNY_OPENAI_BASE_URL,
      TINY_BUNNY_OPENAI_MODEL: process.env.TINY_BUNNY_OPENAI_MODEL,
    };
    for (const key of Object.keys(savedEnv)) {
      delete process.env[key];
    }

    // Seed stale legacy apiKeys in private-secrets.json to prove SettingsStore never resurrects them.
    mkdirSync(byokDir, { recursive: true });
    writeFileSync(
      path.join(byokDir, 'private-secrets.json'),
      `${JSON.stringify(
        {
          apiKeys: {
            minimax: 'sk-legacy-never-resurrect',
            openai: 'sk-legacy-openai-never-resurrect',
          },
          removedEnvProviders: [],
          folderPaths: {},
          folderGrantGenerations: {},
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    const byokServer1 = await startCoreServer({
      dataDir: byokDir,
      runtimeMode: 'offline',
      writeIpcFile: false,
    });
    let byokServer2: Awaited<ReturnType<typeof startCoreServer>> | undefined;
    try {
      const initialSettings = (
        await rawHttpRequest({
          port: byokServer1.port,
          method: 'GET',
          path: '/v1/settings',
          headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
        })
      ).json<Settings>();
      assert.deepEqual(
        initialSettings.models.providers.map((p) => p.id),
        ['minimax'],
        'Unified provider catalog on fresh install must expose only canonical minimax without legacy providers',
      );
      assert.equal(
        initialSettings.models.providers[0]?.keyConfigured,
        false,
        'Legacy private-secrets.json apiKeys must never mark minimax configured',
      );
      assert.deepEqual(
        initialSettings.models.providers[0]?.models,
        [],
        'Unconfigured minimax must expose no runnable models',
      );
      assert.equal(
        byokServer1.engine.cliAccount.hasRunnableRuntimeSource(),
        false,
        'Stale legacy private-secrets.json keys must not produce a runnable live model source',
      );

      // Environment MINIMAX_API_KEY activates MiniMax in memory without writing secrets to disk.
      const envSecret = 'sk-env-minimax-secret-never-on-disk';
      process.env.MINIMAX_API_KEY = envSecret;
      const envSettingsRes = await rawHttpRequest({
        port: byokServer1.port,
        method: 'GET',
        path: '/v1/settings',
        headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
      });
      assert.equal(envSettingsRes.status, 200);
      assert.ok(
        !envSettingsRes.body.includes(envSecret),
        'Env secret must never leak into GET /v1/settings',
      );
      const envMinimax = envSettingsRes
        .json<Settings>()
        .models.providers.find((p) => p.id === 'minimax');
      assert.equal(envMinimax?.keyConfigured, true);
      assert.ok(
        (envMinimax?.models.length ?? 0) > 0,
        'Configured env MiniMax must expose official catalog models',
      );
      assert.equal(
        byokServer1.engine.cliAccount.hasRunnableRuntimeSource(),
        true,
      );

      // Update role model binding and verify persistence across restart with zero secret leakage.
      const roleUpdateRes = await rawHttpRequest({
        port: byokServer1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
        body: JSON.stringify({
          kind: 'models',
          roles: {
            bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
            planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
            worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
            detail: { inheritWorker: true },
          },
        }),
      });
      assert.equal(roleUpdateRes.status, 200);
      const settingsJsonText = readFileSync(
        byokServer1.engine.settings.settingsPath,
        'utf8',
      );
      assert.ok(
        !settingsJsonText.includes(envSecret),
        'Env secret must never be written to settings.json',
      );
      assert.ok(
        !settingsJsonText.includes('"providers"'),
        'settings.json must not duplicate provider catalogs',
      );

      await byokServer1.close();
      delete process.env.MINIMAX_API_KEY;

      byokServer2 = await startCoreServer({
        dataDir: byokDir,
        runtimeMode: 'offline',
        writeIpcFile: false,
      });
      const restartedSettings = (
        await rawHttpRequest({
          port: byokServer2.port,
          method: 'GET',
          path: '/v1/settings',
          headers: authHeaders(byokServer2.ownerToken, byokServer2.port),
        })
      ).json<Settings>();
      assert.equal(
        restartedSettings.models.roles.bunny.modelId,
        'MiniMax-M2.5',
      );
      assert.equal(
        restartedSettings.models.providers.find((p) => p.id === 'minimax')
          ?.keyConfigured,
        false,
        'Removing MINIMAX_API_KEY before restart must honestly show minimax unconfigured',
      );
      pass(
        'Single-source model catalog, zero legacy key resurrection, env BYOK isolation & role persistence verified',
      );
    } finally {
      await byokServer1.close().catch(() => undefined);
      await byokServer2?.close().catch(() => undefined);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    // 15. P0: Production capability tiers + dual MiniApp hidden runtime session isolation & rotation
    const savedP0LiveEnv: Record<string, string | undefined> = {
      MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
      MINIMAX_CODING_API_KEY: process.env.MINIMAX_CODING_API_KEY,
    };
    delete process.env.MINIMAX_API_KEY;
    delete process.env.MINIMAX_CODING_API_KEY;
    const p0LiveDir = path.join(dataDir, 'p0-live-tiers-check');
    let failLiveHiddenSessionRotation = false;
    let liveHiddenSessionSeq = 0;
    const p0LiveServer = await startCoreServer({
      dataDir: p0LiveDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
      runtimeLifecycleBridge: {
        async createHiddenSession({ appId, agentName, workspaceDir }) {
          if (failLiveHiddenSessionRotation) {
            throw new Error(
              `simulated hidden session rotation failure for ${appId}`,
            );
          }
          const host = p0LiveServer.engine.getLiveRuntimeHost();
          assert.ok(host, 'Live host must exist during createHiddenSession');
          const created = await host.cliService.createSession({
            name: agentName,
            workspaceDir,
            visibility: 'hidden',
            title: `${appId}-live-${++liveHiddenSessionSeq}`,
          });
          assert.ok(created.sessionId, 'Runtime must return hidden sessionId');
          return { sessionId: created.sessionId };
        },
      },
    });
    try {
      assert.equal(
        p0LiveServer.engine.isLiveRuntimeActive,
        true,
        'Live runtime must start for P0 tiers check',
      );
      const tiers = p0LiveServer.engine.capabilityTiers;
      assert.ok(
        tiers,
        'Production ensureLiveRuntime must enable capabilityTiers',
      );
      assert.equal(
        tiers.defaultTaskAgent,
        'worker-lite',
        'defaultTaskAgent must be worker-lite',
      );
      assert.equal(
        tiers.roles.planner.name,
        'planner',
        'planner capability role must be provisioned',
      );
      assert.equal(
        tiers.roles.workerLite.name,
        'worker-lite',
        'worker-lite capability role must be provisioned',
      );
      assert.equal(
        tiers.roles.workerFull.name,
        'worker-full',
        'worker-full capability role must be provisioned',
      );

      const liveHost = p0LiveServer.engine.getLiveRuntimeHost();
      assert.ok(
        liveHost,
        'Live runtime host must be accessible for verification',
      );
      const bunnySessionId = p0LiveServer.engine.getBunnyRuntimeSessionId();
      assert.ok(
        bunnySessionId,
        'Bunny main sessionId must exist in live runtime',
      );

      const alphaBinding =
        await p0LiveServer.engine.ensureMiniAppHiddenRuntimeSession(
          'alpha-app',
        );
      const betaBinding =
        await p0LiveServer.engine.ensureMiniAppHiddenRuntimeSession('beta-app');
      assert.ok(
        alphaBinding && betaBinding,
        'Both MiniApps must bind dedicated hidden runtime sessions',
      );
      assert.equal(alphaBinding.agentName, 'app-alpha-app');
      assert.equal(betaBinding.agentName, 'app-beta-app');
      assert.notEqual(
        alphaBinding.runtimeSessionId,
        betaBinding.runtimeSessionId,
        'Dual MiniApp detail sessions must be strictly isolated',
      );
      assert.notEqual(
        alphaBinding.runtimeSessionId,
        bunnySessionId,
        'MiniApp detail session must never reuse Bunny main session',
      );
      assert.notEqual(
        betaBinding.runtimeSessionId,
        bunnySessionId,
        'MiniApp detail session must never reuse Bunny main session',
      );

      const alphaRuntimeSession = await liveHost.cliService.getSession({
        id: alphaBinding.runtimeSessionId,
      });
      const betaRuntimeSession = await liveHost.cliService.getSession({
        id: betaBinding.runtimeSessionId,
      });
      assert.equal(alphaRuntimeSession.session?.visibility, 'hidden');
      assert.equal(betaRuntimeSession.session?.visibility, 'hidden');

      // Upstream/hidden session IDs must never be addressable via public conversation routes.
      const rejectHiddenRoute = await rawHttpRequest({
        port: p0LiveServer.port,
        method: 'GET',
        path: `/v1/conversations/${encodeURIComponent(alphaBinding.runtimeSessionId)}/queue`,
        headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
      });
      assert.equal(
        rejectHiddenRoute.status,
        404,
        'Hidden runtime sessionId must not be accepted as a public conversation handle',
      );

      // Stage an extra plugin on alpha-app, force hidden session creation failure, and verify rollback
      // restores both Core detail plugins and runtime sync fingerprint without drift.
      const stageExtraRes = await rawHttpRequest({
        port: p0LiveServer.port,
        method: 'PUT',
        path: '/v1/miniapps/alpha-app/plugins',
        headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
        body: JSON.stringify({ pluginIds: ['extra-rollback-mcp'] }),
      });
      assert.equal(stageExtraRes.status, 204);

      failLiveHiddenSessionRotation = true;
      const prepAlphaFail = (
        await rawHttpRequest({
          port: p0LiveServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aalpha-app/turn-over/prepare',
          headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
        })
      ).json<TurnOverConfirmation>();
      const alphaFailTurnOver = (
        await rawHttpRequest({
          port: p0LiveServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aalpha-app/turn-over',
          headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
          body: JSON.stringify({
            confirmationId: prepAlphaFail.confirmationId,
          }),
        })
      ).json<TurnOverResult>();
      assert.deepEqual(alphaFailTurnOver, {
        status: 'failed',
        code: 'reset-failed',
        preservedSegmentId: 'miniapp-alpha-app-seg-1',
      });
      assert.equal(
        p0LiveServer.engine.getMiniAppHiddenRuntimeSessionId('alpha-app'),
        alphaBinding.runtimeSessionId,
        'Failed MiniApp turn-over must preserve previous hidden runtime session',
      );
      const rolledBackFingerprint =
        p0LiveServer.engine.getLastAppDetailsSyncFingerprint();
      assert.ok(
        rolledBackFingerprint &&
          !rolledBackFingerprint.includes('extra-rollback-mcp'),
        'MiniApp turn-over failure must roll back runtime app details and clear staged plugin fingerprint drift',
      );
      failLiveHiddenSessionRotation = false;

      // Turn-over on alpha-app must rotate its hidden runtime session without disturbing beta-app.
      const prepAlpha = (
        await rawHttpRequest({
          port: p0LiveServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aalpha-app/turn-over/prepare',
          headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
        })
      ).json<TurnOverConfirmation>();
      const alphaTurnOver = (
        await rawHttpRequest({
          port: p0LiveServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aalpha-app/turn-over',
          headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
          body: JSON.stringify({ confirmationId: prepAlpha.confirmationId }),
        })
      ).json<TurnOverResult>();
      assert.equal(alphaTurnOver.status, 'turned-over');
      const rotatedAlphaId =
        p0LiveServer.engine.getMiniAppHiddenRuntimeSessionId('alpha-app');
      assert.ok(
        rotatedAlphaId,
        'alpha-app must receive a new hidden runtime session after turn-over',
      );
      assert.notEqual(
        rotatedAlphaId,
        alphaBinding.runtimeSessionId,
        'alpha-app hidden runtime session must rotate on turn-over',
      );
      assert.ok(
        p0LiveServer.engine
          .getLastAppDetailsSyncFingerprint()
          ?.includes('extra-rollback-mcp'),
        'Subsequent successful MiniApp turn-over must activate staged plugin cleanly after rollback',
      );
      assert.equal(
        p0LiveServer.engine.getMiniAppHiddenRuntimeSessionId('beta-app'),
        betaBinding.runtimeSessionId,
        'Rotating alpha-app must not disturb beta-app hidden session',
      );

      // #12: Late permission prompt from a retired MiniApp hidden session must NOT become a worker card.
      const cardCountBeforeLate =
        p0LiveServer.engine.getSnapshot().state.cards.length;
      await p0LiveServer.engine.handleRuntimeGlobalEvent({
        type: 'permission.ask',
        payload: {
          requestId: 'perm-retired-alpha',
          sessionId: alphaBinding.runtimeSessionId,
          agentName: 'app-alpha-app',
          toolName: 'bash',
          toolDescription: 'echo stale',
        },
      });
      assert.equal(
        p0LiveServer.engine.getSnapshot().state.cards.length,
        cardCountBeforeLate,
        'Late permission prompt from a retired MiniApp hidden session must be ignored',
      );

      // #16: Prototype-polluting appId like `constructor` must be rejected with 400.
      const protoRes = await rawHttpRequest({
        port: p0LiveServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Aconstructor/turn-over/prepare',
        headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
      });
      assert.equal(protoRes.status, 400);

      // #2 singleflight: Concurrent hidden session creation for same app must return identical binding.
      const [gamma1, gamma2] = await Promise.all([
        p0LiveServer.engine.ensureMiniAppHiddenRuntimeSession('gamma-app'),
        p0LiveServer.engine.ensureMiniAppHiddenRuntimeSession('gamma-app'),
      ]);
      assert.ok(
        gamma1 && gamma2 && gamma1.runtimeSessionId === gamma2.runtimeSessionId,
      );

      // #53: In live mode, native upstream queue is the single source of truth with NO silent fallback
      // to Core's local `state.queues`. Enqueueing without any runnable live model must fail closed (503).
      assert.equal(
        p0LiveServer.engine.cliAccount.hasRunnableRuntimeSource(),
        false,
        'Isolated P0 live server must have no runnable runtime source before fail-closed 503 enqueue check',
      );
      const liveEnqRes = await rawHttpRequest({
        port: p0LiveServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
        body: JSON.stringify({
          requestId: 'req-live-queue-no-model',
          deliveryMode: 'enqueue',
          text: 'MustFailClosedWithoutRunnableModel',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(
        liveEnqRes.status,
        503,
        'Live enqueue without a runnable model must fail closed with 503 instead of writing to a local fallback queue',
      );
      const liveQueueRead = (
        await rawHttpRequest({
          port: p0LiveServer.port,
          method: 'GET',
          path: '/v1/conversations/bunny/queue',
          headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
        })
      ).json<ConversationQueue>();
      assert.equal(
        liveQueueRead.messages.length,
        0,
        'Native queue projection must stay clean after fail-closed 503 enqueue',
      );

      // #17 & #11: Model changes against unified CliAccountService provider catalog refresh
      // capabilityTiers.roles immediately and clearing detail override resets fingerprint.
      const createRolesProviderRes = await rawHttpRequest({
        port: p0LiveServer.port,
        method: 'POST',
        path: '/v1/cli/account/providers',
        headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
        body: JSON.stringify({
          name: 'Roles Override Local Provider',
          protocol: 'openai-completions',
          baseUrl: 'http://127.0.0.1:18089/v1',
          models: [
            { id: 'gpt-5-planner-override' },
            { id: 'gpt-5-detail-override' },
          ],
          enabled: true,
        }),
      });
      assert.equal(
        createRolesProviderRes.status,
        200,
        createRolesProviderRes.body,
      );
      const rolesProviderId = createRolesProviderRes.json<{ id: string }>().id;

      const currentModels = p0LiveServer.engine.getSettings().models.roles;
      const updateModelsRes = await rawHttpRequest({
        port: p0LiveServer.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
        body: JSON.stringify({
          kind: 'models',
          roles: {
            ...currentModels,
            planner: {
              providerId: rolesProviderId,
              modelId: 'gpt-5-planner-override',
            },
            detail: {
              inheritWorker: false,
              model: {
                providerId: rolesProviderId,
                modelId: 'gpt-5-detail-override',
              },
            },
          },
        }),
      });
      assert.equal(updateModelsRes.status, 200);
      assert.ok(
        p0LiveServer.engine.capabilityTiers?.roles.planner.model?.includes(
          'gpt-5-planner-override',
        ),
        'capabilityTiers.roles must refresh immediately when role models change',
      );
      assert.ok(
        p0LiveServer.engine
          .getLastAppDetailsSyncFingerprint()
          ?.includes('gpt-5-detail-override'),
      );
      await rawHttpRequest({
        port: p0LiveServer.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(p0LiveServer.ownerToken, p0LiveServer.port),
        body: JSON.stringify({
          kind: 'models',
          roles: {
            ...currentModels,
            detail: { inheritWorker: true },
          },
        }),
      });
      assert.ok(
        !p0LiveServer.engine
          .getLastAppDetailsSyncFingerprint()
          ?.includes('gpt-5-detail-override'),
        'Switching detail back to inheritWorker must clear detail override from runtime sync',
      );

      await p0LiveServer.close();

      // #2: Restart Core on the same dataDir and verify beta-app reuses its persisted hidden runtime session.
      const p0LiveRestarted = await startCoreServer({
        dataDir: p0LiveDir,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      try {
        const restoredBeta =
          await p0LiveRestarted.engine.ensureMiniAppHiddenRuntimeSession(
            'beta-app',
          );
        assert.equal(
          restoredBeta?.runtimeSessionId,
          betaBinding.runtimeSessionId,
          'MiniApp hidden runtime session must persist and be verified/reused across Core restarts',
        );
        const queueAfterLiveRestart = (
          await rawHttpRequest({
            port: p0LiveRestarted.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(
              p0LiveRestarted.ownerToken,
              p0LiveRestarted.port,
            ),
          })
        ).json<ConversationQueue>();
        assert.equal(queueAfterLiveRestart.messages.length, 0);
      } finally {
        await p0LiveRestarted.close().catch(() => undefined);
      }
      pass(
        'P0 capability tiers, role/override sync, dual MiniApp hidden session persistence/isolation/rotation/rollback verified',
      );
    } finally {
      await p0LiveServer.close().catch(() => undefined);
      for (const [key, value] of Object.entries(savedP0LiveEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    // 16. P0: Native attachment registration (image/video/file) & folder grant revocation real rejection
    const p0AttDir = path.join(dataDir, 'p0-attachments-data');
    // Sibling directory sharing the `p0-attachments-data` prefix verifies prefix-sibling paths are NOT falsely blocked.
    const p0FixturesDir = path.join(dataDir, 'p0-attachments-data-fixtures');
    const p0SubFolder = path.join(p0FixturesDir, 'granted-workspace');
    mkdirSync(p0SubFolder, { recursive: true });
    const pngPath = path.join(p0FixturesDir, 'sample.png');
    const mp4Path = path.join(p0FixturesDir, 'clip.mp4');
    const txtPath = path.join(p0FixturesDir, 'notes.txt');
    writeFileSync(
      pngPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
    );
    writeFileSync(
      mp4Path,
      Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
        0x00, 0x00,
      ]),
    );
    writeFileSync(txtPath, 'tiny bunny p0 attachment test', 'utf8');

    const p0AttServer = await startCoreServer({
      dataDir: p0AttDir,
      runtimeMode: 'offline',
      writeIpcFile: false,
    });
    try {
      // Any file inside Core dataDir (including non-private-* files like settings.json and `..` prefixed files)
      // must be blocked from attachment registration.
      const dotDotInsideDataDir = path.join(p0AttDir, '..inside-datadir.txt');
      writeFileSync(dotDotInsideDataDir, 'must stay blocked', 'utf8');
      const settingsJsonPath = p0AttServer.engine.settings.settingsPath;
      const forbiddenDataDirPaths = [
        settingsJsonPath,
        dotDotInsideDataDir,
        ...(process.platform === 'win32'
          ? [settingsJsonPath.toUpperCase()]
          : []),
      ];
      for (const forbiddenPath of forbiddenDataDirPaths) {
        const blockedRes = await rawHttpRequest({
          port: p0AttServer.port,
          method: 'POST',
          path: '/v1/attachments/register',
          headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
          body: JSON.stringify({ source: 'picker', paths: [forbiddenPath] }),
        });
        assert.equal(
          blockedRes.status,
          400,
          `Attachment registration must reject Core dataDir file "${forbiddenPath}" with 400`,
        );
        assert.equal(
          blockedRes.json<{ error?: { code?: string } }>().error?.code,
          'FORBIDDEN_PATH',
        );
      }
      const regRes = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/attachments/register',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          source: 'picker',
          paths: [pngPath, mp4Path, txtPath],
        }),
      });
      assert.equal(regRes.status, 200);
      assert.ok(
        !regRes.body.includes(p0FixturesDir) &&
          !regRes.body.includes('filePath'),
        'Registered AttachmentRef response must never leak local host paths',
      );
      const refs = regRes.json<AttachmentRef[]>();
      assert.equal(refs.length, 3);
      assert.equal(refs[0].kind, 'image');
      assert.equal(refs[0].mimeType, 'image/png');
      assert.equal(refs[1].kind, 'video');
      assert.equal(refs[1].mimeType, 'video/mp4');
      assert.equal(refs[2].kind, 'file');
      assert.equal(refs[2].mimeType, 'text/plain');

      // #8 & #9: Matroska EBML DocType stays video/x-matroska, and magic bytes override misleading .mp4 extension.
      const mkvPath = path.join(p0FixturesDir, 'movie.mkv');
      const disguisedPdfPath = path.join(p0FixturesDir, 'disguised.mp4');
      writeFileSync(
        mkvPath,
        Buffer.concat([
          Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88]),
          Buffer.from('matroska', 'ascii'),
        ]),
      );
      writeFileSync(
        disguisedPdfPath,
        Buffer.from('%PDF-1.7\n1 0 obj\n', 'ascii'),
      );
      const mimeEdgeRes = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/attachments/register',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          source: 'picker',
          paths: [mkvPath, disguisedPdfPath],
        }),
      });
      assert.equal(mimeEdgeRes.status, 200);
      const mimeEdgeRefs = mimeEdgeRes.json<AttachmentRef[]>();
      assert.equal(mimeEdgeRefs[0].mimeType, 'video/x-matroska');
      assert.equal(mimeEdgeRefs[0].kind, 'video');
      assert.equal(
        mimeEdgeRefs[1].mimeType,
        'application/pdf',
        'Magic-byte PDF classification must take priority over misleading .mp4 extension',
      );
      assert.equal(mimeEdgeRefs[1].kind, 'file');

      // Directory must be rejected by attachment registration (must use folder grants instead).
      const dirAsAttRes = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/attachments/register',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({ source: 'drop', paths: [p0SubFolder] }),
      });
      assert.equal(dirAsAttRes.status, 400);

      // Missing & relative paths must be rejected.
      const missingAttRes = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/attachments/register',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          source: 'picker',
          paths: [path.join(p0FixturesDir, 'does-not-exist.png')],
        }),
      });
      assert.equal(missingAttRes.status, 400);

      // Unregistered attachment ID or smuggled path field must be rejected on send.
      const spoofedAttRes = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          requestId: 'req-spoof-att',
          text: 'Check spoof',
          attachments: [
            {
              id: 'att-forged-id',
              name: 'x.png',
              mimeType: 'image/png',
              sizeBytes: 10,
              kind: 'image',
            },
          ],
          folders: [],
        }),
      });
      assert.equal(spoofedAttRes.status, 400);

      const smugglePathRes = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          requestId: 'req-smuggle-path',
          text: 'Check path smuggling',
          attachments: [{ ...refs[0], filePath: pngPath }],
          folders: [],
        }),
      });
      assert.equal(smugglePathRes.status, 400);

      // Grant folder -> message with registered attachments + authorized folder succeeds.
      const grantP0 = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/folders/grants',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          folder: { id: 'f-p0', name: 'GrantedWorkspace', kind: 'folder' },
          path: p0SubFolder,
          access: 'read',
        }),
      });
      assert.equal(grantP0.status, 200);
      assert.ok(p0AttServer.engine.resolveAuthorizedFolderPath('f-p0'));

      const sendWithAttAndFolder = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          requestId: 'req-valid-att-folder',
          text: 'Inspect attached files',
          attachments: [
            {
              ...refs[0],
              mimeType: 'text/plain',
              sizeBytes: 999_999,
              kind: 'file',
            },
            refs[1],
          ],
          folders: [{ id: 'f-p0', name: 'GrantedWorkspace', kind: 'folder' }],
        }),
      });
      assert.equal(sendWithAttAndFolder.status, 200);
      await p0AttServer.engine.waitForIdle();
      const snapWithAtt = p0AttServer.engine.getSnapshot();
      const sentUserMsg = snapWithAtt.state.bunny.messages.find(
        (m) => m.kind === 'user',
      );
      assert.ok(sentUserMsg && sentUserMsg.kind === 'user');
      assert.equal(
        sentUserMsg.attachmentRefs?.[0]?.kind,
        'image',
        'Core must overwrite client-tampered attachment metadata with authoritative disk-revalidated values',
      );
      assert.equal(sentUserMsg.attachmentRefs?.[0]?.mimeType, 'image/png');

      // Revoke folder -> subsequent folder resolution & messages referencing f-p0 must be rejected (403).
      const revokeP0 = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({ kind: 'revoke-folder', folderId: 'f-p0' }),
      });
      assert.equal(revokeP0.status, 200);
      assert.equal(
        p0AttServer.engine.settings.getFolderPath('f-p0'),
        undefined,
      );
      assert.throws(() =>
        p0AttServer.engine.resolveAuthorizedFolderPath('f-p0'),
      );

      const sendAfterRevoke = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          requestId: 'req-revoked-folder',
          text: 'Should be rejected',
          attachments: [],
          folders: [{ id: 'f-p0', name: 'GrantedWorkspace', kind: 'folder' }],
        }),
      });
      assert.equal(
        sendAfterRevoke.status,
        403,
        'Messages referencing a revoked folder must be genuinely rejected with 403',
      );

      // #51: Legacy /v1/wish and /v1/miniapps/:id/chat routes must be completely removed (404),
      // and MiniApp unified /v1/conversations/miniapp%3A<id>/messages must enforce folder/attachment
      // authorization, requestId idempotency, busy send/steer/enqueue, and Bunny/MiniApp isolation.
      const removedWishRes = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/wish',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          text: 'Removed legacy wish route',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(
        removedWishRes.status,
        404,
        'Legacy POST /v1/wish must return 404 (#51)',
      );

      const removedMiniAppChatRes = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/miniapps/notes/chat',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          text: 'Removed legacy miniapp chat route',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(
        removedMiniAppChatRes.status,
        404,
        'Legacy POST /v1/miniapps/:id/chat must return 404 (#51)',
      );

      const miniAppRevokedRes = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          requestId: 'req-miniapp-revoked-folder',
          deliveryMode: 'send',
          text: 'Should be rejected for MiniApp',
          attachments: [],
          folders: [{ id: 'f-p0', name: 'GrantedWorkspace', kind: 'folder' }],
        }),
      });
      assert.equal(
        miniAppRevokedRes.status,
        403,
        'MiniApp unified ingress must reject revoked folder with 403 (#51)',
      );

      // Verify MiniApp unified send + duplicate requestId dedupe + conflicting reuse 409 + Bunny isolation
      const miniAppSendBody = JSON.stringify({
        requestId: 'req-miniapp-unified-1',
        deliveryMode: 'send',
        text: 'Unified MiniApp Notes prompt',
        attachments: [],
        folders: [],
      });
      const miniAppSend1 = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: miniAppSendBody,
      });
      assert.equal(miniAppSend1.status, 200, miniAppSend1.body);
      const miniAppSendDup = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: miniAppSendBody,
      });
      assert.equal(miniAppSendDup.status, 200, miniAppSendDup.body);
      assert.deepEqual(miniAppSendDup.json(), miniAppSend1.json());

      const miniAppSendConflict = await rawHttpRequest({
        port: p0AttServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        body: JSON.stringify({
          requestId: 'req-miniapp-unified-1',
          deliveryMode: 'send',
          text: 'Conflicting payload with reused requestId',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(
        miniAppSendConflict.status,
        409,
        'Conflicting payload with reused requestId on MiniApp must return 409 (#51)',
      );
      await p0AttServer.engine.waitForIdle();
      const notesDetailAfterDup = (
        await rawHttpRequest({
          port: p0AttServer.port,
          method: 'GET',
          path: '/v1/miniapps/notes/detail',
          headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        })
      ).json<DetailState>();
      const notesUserMsgs = notesDetailAfterDup.messages.filter(
        (m) => m.kind === 'user',
      );
      assert.equal(
        notesUserMsgs.length,
        1,
        'Duplicate requestId on MiniApp unified ingress must NOT execute twice (#51)',
      );
      const bunnySnapAfterMiniApp = (
        await rawHttpRequest({
          port: p0AttServer.port,
          method: 'GET',
          path: '/v1/snapshot',
          headers: authHeaders(p0AttServer.ownerToken, p0AttServer.port),
        })
      ).json<CoreSnapshot>();
      assert.equal(
        bunnySnapAfterMiniApp.state.bunny.messages.some(
          (m) =>
            m.kind === 'user' &&
            m.text.includes('Unified MiniApp Notes prompt'),
        ),
        false,
        'MiniApp unified messages must remain strictly isolated from Bunny main conversation (#51)',
      );
      pass(
        'P0 attachment registration (image/video/file), path isolation, revoke-folder rejection & #51 unified Bunny/MiniApp ingress verified',
      );
    } finally {
      await p0AttServer.close().catch(() => undefined);
    }

    // 17. P0: Non-destructive send/steer/enqueue + queue CRUD + revision conflicts + SSE + auto-drain
    const p0QueueDir = path.join(dataDir, 'p0-queue-check');
    const p0QueueServer = await startCoreServer({
      dataDir: p0QueueDir,
      runtimeMode: 'offline',
      offlineTurnDelayMs: 600,
      writeIpcFile: false,
    });
    const queueSseEvents: ConversationQueueEvent[] = [];
    let queueSseReq: http.ClientRequest | undefined;
    let queueSseRes: http.IncomingMessage | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: p0QueueServer.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue/events',
            headers: {
              Host: `127.0.0.1:${p0QueueServer.port}`,
              Authorization: `Bearer ${p0QueueServer.ownerToken}`,
              Accept: 'text/event-stream',
            },
          },
          (res) => {
            queueSseRes = res;
            if (res.statusCode !== 200) {
              reject(new Error(`Queue SSE returned ${res.statusCode}`));
              return;
            }
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              buf += chunk;
              let sep = buf.indexOf('\n\n');
              while (sep >= 0) {
                const raw = buf.slice(0, sep);
                buf = buf.slice(sep + 2);
                const dataLines = raw
                  .split(/\r?\n/u)
                  .filter((l) => l.startsWith('data:'))
                  .map((l) => l.slice(5).trim());
                if (dataLines.length > 0) {
                  queueSseEvents.push(
                    JSON.parse(dataLines.join('\n')) as ConversationQueueEvent,
                  );
                }
                sep = buf.indexOf('\n\n');
              }
            });
            resolve();
          },
        );
        req.on('error', reject);
        req.end();
        queueSseReq = req;
      });

      // Start Turn 1 (slow offline turn so subsequent inputs arrive while busy).
      const turn1Send = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-turn-1',
          deliveryMode: 'send',
          text: 'TurnOneActive',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(turn1Send.status, 200);
      assert.equal(
        turn1Send.json<SendConversationResult>().deliveryMode,
        'send',
      );

      // Idempotent replay with same requestId succeeds; conflicting payload gets 409.
      const turn1Replay = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-turn-1',
          deliveryMode: 'send',
          text: 'TurnOneActive',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(turn1Replay.status, 200);
      const turn1Conflict = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-turn-1',
          deliveryMode: 'send',
          text: 'DifferentPayloadConflict',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(turn1Conflict.status, 409);

      // Plain send while busy MUST fail with 409 without aborting Turn 1.
      const busyPlainSend = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-plain-busy',
          deliveryMode: 'send',
          text: 'MustNotKillTurn1',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(busyPlainSend.status, 409);

      // Non-destructive steer while busy injects into active turn without killing it.
      const steerRes = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-steer-1',
          deliveryMode: 'steer',
          text: 'SteerHintMidTurn',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(steerRes.status, 200);
      assert.equal(
        steerRes.json<SendConversationResult>().deliveryMode,
        'steer',
      );

      // Enqueue 3 messages while Turn 1 is still running.
      const enq1 = (
        await rawHttpRequest({
          port: p0QueueServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
          body: JSON.stringify({
            requestId: 'req-q-1',
            deliveryMode: 'enqueue',
            text: 'QueuedFirst',
            attachments: [],
            folders: [],
          }),
        })
      ).json<SendConversationResult>();
      const enq2 = (
        await rawHttpRequest({
          port: p0QueueServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
          body: JSON.stringify({
            requestId: 'req-q-2',
            deliveryMode: 'enqueue',
            text: 'QueuedSecond',
            attachments: [],
            folders: [],
          }),
        })
      ).json<SendConversationResult>();
      const enq3 = (
        await rawHttpRequest({
          port: p0QueueServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
          body: JSON.stringify({
            requestId: 'req-q-3',
            deliveryMode: 'enqueue',
            text: 'QueuedThird',
            attachments: [],
            folders: [],
          }),
        })
      ).json<SendConversationResult>();
      assert.equal(enq1.deliveryMode, 'enqueue');
      assert.equal(enq2.deliveryMode, 'enqueue');
      assert.equal(enq3.deliveryMode, 'enqueue');
      const q1Id = enq1.message.id;
      const q2Id = enq2.message.id;
      const q3Id = enq3.message.id;

      const listedQueue = (
        await rawHttpRequest({
          port: p0QueueServer.port,
          method: 'GET',
          path: '/v1/conversations/bunny/queue',
          headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        })
      ).json<ConversationQueue>();
      assert.deepEqual(
        listedQueue.messages.map((m) => m.id),
        [q1Id, q2Id, q3Id],
      );

      // Stale expectedRevision rejected with 409; incomplete reorder rejected with 409.
      const stalePatch = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'PATCH',
        path: `/v1/conversations/bunny/queue/${encodeURIComponent(q2Id)}`,
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          expectedRevision: 'qrev-0',
          content: { text: 'StaleEdit', attachments: [], folders: [] },
        }),
      });
      assert.equal(stalePatch.status, 409);

      const incompleteReorder = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'PUT',
        path: '/v1/conversations/bunny/queue/order',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          expectedRevision: listedQueue.revision,
          messageIds: [q2Id, q1Id],
        }),
      });
      assert.equal(incompleteReorder.status, 409);

      // Valid edit -> reorder -> delete chain.
      const editedQueueRes = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'PATCH',
        path: `/v1/conversations/bunny/queue/${encodeURIComponent(q2Id)}`,
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          expectedRevision: listedQueue.revision,
          content: { text: 'QueuedSecondEdited', attachments: [], folders: [] },
        }),
      });
      assert.equal(
        editedQueueRes.status,
        200,
        `PATCH queue expected 200, got ${editedQueueRes.status}: ${editedQueueRes.body}`,
      );
      const editedQueue = editedQueueRes.json<ConversationQueue>();
      assert.equal(editedQueue.messages[1]?.text, 'QueuedSecondEdited');

      const reorderedQueueRes = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'PUT',
        path: '/v1/conversations/bunny/queue/order',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          expectedRevision: editedQueue.revision,
          messageIds: [q2Id, q1Id, q3Id],
        }),
      });
      assert.equal(
        reorderedQueueRes.status,
        200,
        `PUT queue/order expected 200, got ${reorderedQueueRes.status}: ${reorderedQueueRes.body}`,
      );
      const reorderedQueue = reorderedQueueRes.json<ConversationQueue>();
      assert.deepEqual(
        reorderedQueue.messages.map((m) => m.id),
        [q2Id, q1Id, q3Id],
      );

      const deletedQueueRes = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'DELETE',
        path: `/v1/conversations/bunny/queue/${encodeURIComponent(q3Id)}`,
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({ expectedRevision: reorderedQueue.revision }),
      });
      assert.equal(
        deletedQueueRes.status,
        200,
        `DELETE queue expected 200, got ${deletedQueueRes.status}: ${deletedQueueRes.body}`,
      );
      const deletedQueue = deletedQueueRes.json<ConversationQueue>();
      assert.deepEqual(
        deletedQueue.messages.map((m) => m.id),
        [q2Id, q1Id],
      );

      // Wait for Turn 1 + all auto-drained queued turns to settle completely.
      await p0QueueServer.engine.waitForIdle();

      const finalQueue = (
        await rawHttpRequest({
          port: p0QueueServer.port,
          method: 'GET',
          path: '/v1/conversations/bunny/queue',
          headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        })
      ).json<ConversationQueue>();
      assert.equal(
        finalQueue.messages.length,
        0,
        'Queued messages must auto-drain after active turn finishes',
      );

      const assistantReplies = p0QueueServer.engine
        .getSnapshot()
        .state.bunny.messages.filter((m) => m.kind === 'assistant')
        .map((m) => (m.kind === 'assistant' ? m.text : ''));
      assert.equal(
        assistantReplies.length,
        3,
        'Turn 1 + 2 remaining queued messages must all complete',
      );
      assert.ok(
        assistantReplies[0].includes('TurnOneActive') &&
          assistantReplies[0].includes('SteerHintMidTurn'),
        'Active Turn 1 must finish non-destructively and reflect steered input',
      );
      assert.ok(
        assistantReplies[1].includes('QueuedSecondEdited'),
        'Reordered & edited q2 must auto-drain before q1',
      );
      assert.ok(
        assistantReplies[2].includes('QueuedFirst'),
        'q1 must auto-drain after q2',
      );
      assert.ok(
        queueSseEvents.length >= 5,
        'Queue SSE stream must deliver queue.changed snapshots for mutations and auto-drain',
      );

      // #51: MiniApp unified Realtime ingress must support busy 409, steer, enqueue, idempotency,
      // failed-send clean state, and strict isolation from Bunny conversation/queue.
      const bunnyMsgCountBeforeMiniApp =
        p0QueueServer.engine.getSnapshot().state.bunny.messages.length;
      const miniAppTurn1 = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-miniapp-turn-1',
          deliveryMode: 'send',
          text: 'MiniAppTurnOneActive',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(miniAppTurn1.status, 200);
      assert.equal(
        miniAppTurn1.json<SendConversationResult>().deliveryMode,
        'send',
      );

      // Duplicate requestId while running is idempotent.
      const miniAppTurn1Replay = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-miniapp-turn-1',
          deliveryMode: 'send',
          text: 'MiniAppTurnOneActive',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(miniAppTurn1Replay.status, 200);

      // Plain send while MiniApp is busy must return 409 without killing Turn 1 or mutating messages.
      const miniAppBusySend = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-miniapp-busy-fail',
          deliveryMode: 'send',
          text: 'MiniAppMustNotKillTurn1',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(miniAppBusySend.status, 409);

      // Steer and enqueue on MiniApp while busy.
      const miniAppSteer = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-miniapp-steer-1',
          deliveryMode: 'steer',
          text: 'MiniAppSteerHint',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(miniAppSteer.status, 200);
      assert.equal(
        miniAppSteer.json<SendConversationResult>().deliveryMode,
        'steer',
      );

      const miniAppEnqueue = await rawHttpRequest({
        port: p0QueueServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0QueueServer.ownerToken, p0QueueServer.port),
        body: JSON.stringify({
          requestId: 'req-miniapp-enq-1',
          deliveryMode: 'enqueue',
          text: 'MiniAppQueuedFollowUp',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(miniAppEnqueue.status, 200);
      assert.equal(
        miniAppEnqueue.json<SendConversationResult>().deliveryMode,
        'enqueue',
      );

      await p0QueueServer.engine.waitForIdle();
      const miniAppDetailAfterQueue =
        p0QueueServer.engine.getMiniAppDetail('notes');
      const miniAppAssistantReplies = miniAppDetailAfterQueue.messages
        .filter((m) => m.kind === 'assistant')
        .map((m) => (m.kind === 'assistant' ? m.text : ''));
      assert.equal(
        miniAppAssistantReplies.length,
        2,
        'MiniApp Turn 1 + 1 queued turn must both complete',
      );
      assert.ok(
        miniAppAssistantReplies[0].includes('MiniAppTurnOneActive') &&
          miniAppAssistantReplies[0].includes('MiniAppSteerHint'),
        'MiniApp active Turn 1 must finish non-destructively and reflect steered input',
      );
      assert.ok(
        miniAppAssistantReplies[1].includes('MiniAppQueuedFollowUp'),
        'MiniApp queued message must auto-drain after active turn finishes',
      );
      assert.ok(
        !miniAppDetailAfterQueue.messages.some(
          (m) => m.kind === 'user' && m.text === 'MiniAppMustNotKillTurn1',
        ),
        'Rejected 409 busy send must leave MiniApp conversation history clean',
      );
      assert.equal(
        p0QueueServer.engine.getSnapshot().state.bunny.messages.length,
        bunnyMsgCountBeforeMiniApp,
        'MiniApp send/steer/enqueue must never leak into Bunny conversation messages',
      );

      pass(
        'P0 non-destructive send/steer/enqueue (Bunny & MiniApp), queue CRUD, revision guards, SSE & auto-drain verified',
      );
    } finally {
      queueSseRes?.destroy();
      queueSseReq?.destroy();
      await p0QueueServer.close().catch(() => undefined);
    }

    // 18. P0: Three explicit stop scopes (stopCurrent / stopTask / stopAll) leave queues & other scopes intact
    const p0StopDir = path.join(dataDir, 'p0-stop-scopes-check');
    const p0StopServer = await startCoreServer({
      dataDir: p0StopDir,
      runtimeMode: 'offline',
      offlineTurnDelayMs: 300,
      writeIpcFile: false,
    });
    try {
      const nowIso = new Date().toISOString();
      p0StopServer.engine.publishTask({
        id: 'task-stop-a',
        title: 'Task A',
        label: '正在处理中',
        state: 'running',
        updatedAt: nowIso,
        sessionId: 'sess-task-a',
        artifacts: [],
      });
      p0StopServer.engine.publishTask({
        id: 'task-stop-b',
        title: 'Task B',
        label: '正在处理中',
        state: 'running',
        updatedAt: nowIso,
        sessionId: 'sess-task-b',
        artifacts: [],
      });

      // Launch concurrent turns in bunny and miniapp:notes, plus enqueue one pending bunny message.
      await rawHttpRequest({
        port: p0StopServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
        body: JSON.stringify({
          requestId: 'req-stop-bunny-1',
          deliveryMode: 'send',
          text: 'StopTargetBunny',
          attachments: [],
          folders: [],
        }),
      });
      await rawHttpRequest({
        port: p0StopServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
        body: JSON.stringify({
          requestId: 'req-stop-bunny-q1',
          deliveryMode: 'enqueue',
          text: 'MustSurviveStop',
          attachments: [],
          folders: [],
        }),
      });
      await rawHttpRequest({
        port: p0StopServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
        body: JSON.stringify({
          requestId: 'req-stop-notes-1',
          deliveryMode: 'send',
          text: 'NotesMustKeepRunning',
          attachments: [],
          folders: [],
        }),
      });

      // 1) stopCurrent(bunny) stops ONLY bunny; notes finishes, tasks stay running, queue stays intact.
      const stopBunnyRes = await rawHttpRequest({
        port: p0StopServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/stop',
        headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
      });
      assert.equal(stopBunnyRes.status, 204);
      await p0StopServer.engine.waitForIdle();

      const snapAfterStopCurrent = p0StopServer.engine.getSnapshot();
      assert.equal(snapAfterStopCurrent.state.bunny.status.state, 'stopped');
      assert.ok(
        snapAfterStopCurrent.state.details.notes?.messages.some(
          (m) =>
            m.kind === 'assistant' && m.text.includes('NotesMustKeepRunning'),
        ),
        'stopCurrent(bunny) must not abort miniapp:notes active turn',
      );
      assert.equal(
        snapAfterStopCurrent.state.board.tasks.find(
          (t) => t.id === 'task-stop-a',
        )?.state,
        'running',
      );
      assert.equal(
        snapAfterStopCurrent.state.board.tasks.find(
          (t) => t.id === 'task-stop-b',
        )?.state,
        'running',
      );
      const queueAfterStopCurrent = (
        await rawHttpRequest({
          port: p0StopServer.port,
          method: 'GET',
          path: '/v1/conversations/bunny/queue',
          headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
        })
      ).json<ConversationQueue>();
      assert.equal(
        queueAfterStopCurrent.messages.length,
        1,
        'stopCurrent must preserve pending queue entries',
      );

      // 2) stopTask(task-stop-a) stops ONLY task-stop-a; task-stop-b stays running; unknown task -> 404.
      const stopUnknownTask = await rawHttpRequest({
        port: p0StopServer.port,
        method: 'POST',
        path: '/v1/tasks/no-such-task/stop',
        headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
      });
      assert.equal(stopUnknownTask.status, 404);

      const stopTaskARes = await rawHttpRequest({
        port: p0StopServer.port,
        method: 'POST',
        path: '/v1/tasks/task-stop-a/stop',
        headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
      });
      assert.equal(stopTaskARes.status, 204);
      const tasksAfterStopA = p0StopServer.engine.listTasks();
      assert.equal(
        tasksAfterStopA.find((t) => t.id === 'task-stop-a')?.state,
        'stopped',
      );
      assert.equal(
        tasksAfterStopA.find((t) => t.id === 'task-stop-b')?.state,
        'running',
      );

      // 3) stopAll() stops remaining running turns & task-stop-b while STILL preserving pending queues.
      await rawHttpRequest({
        port: p0StopServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
        body: JSON.stringify({
          requestId: 'req-stop-all-bunny',
          deliveryMode: 'send',
          text: 'StopAllTarget',
          attachments: [],
          folders: [],
        }),
      });
      const stopAllRes = await rawHttpRequest({
        port: p0StopServer.port,
        method: 'POST',
        path: '/v1/stop',
        headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
      });
      assert.equal(stopAllRes.status, 204);
      assert.equal(
        p0StopServer.engine.listTasks().find((t) => t.id === 'task-stop-b')
          ?.state,
        'stopped',
      );
      const queueAfterStopAll = (
        await rawHttpRequest({
          port: p0StopServer.port,
          method: 'GET',
          path: '/v1/conversations/bunny/queue',
          headers: authHeaders(p0StopServer.ownerToken, p0StopServer.port),
        })
      ).json<ConversationQueue>();
      assert.equal(
        queueAfterStopAll.messages.length,
        1,
        'stopAll must not delete pending queue entries',
      );
      pass(
        'P0 three explicit stop scopes (stopCurrent / stopTask / stopAll) verified',
      );
    } finally {
      await p0StopServer.close().catch(() => undefined);
    }

    // 19. P0: Compaction vs confirmed turn-over (bunny_user_reset, receipt expiry, failure rollback preserving context/draft/queue)
    const p0LifecycleDir = path.join(dataDir, 'p0-compact-turnover-check');
    let failReset = true;
    let failHiddenSession = true;
    const recordedCompactions: Array<{
      reason?: string;
      customInstructions?: string;
    }> = [];
    const clearedUpstreamQueueSessions: string[] = [];
    const lifecycleBridge: RuntimeLifecycleBridge = {
      async requestCompaction(req) {
        recordedCompactions.push({
          ...(req.reason ? { reason: req.reason } : {}),
          ...(req.customInstructions
            ? { customInstructions: req.customInstructions }
            : {}),
        });
        if (req.reason === 'bunny_user_reset') {
          if (failReset) {
            return {
              success: false,
              code: 'local_bunny_reset_write_failed',
              error: 'simulated disk write failure',
            };
          }
          return { success: true, sessionId: req.id };
        }
        return {
          success: true,
          sessionId: req.id,
          tokensBefore: 1200,
          tokensAfter: 420,
        };
      },
      async clearSessionQueue(sessionId) {
        clearedUpstreamQueueSessions.push(sessionId);
      },
      async createHiddenSession({ appId }) {
        if (failHiddenSession) {
          throw new Error(`simulated hidden session failure for ${appId}`);
        }
        return { sessionId: `hidden-${appId}-rotated` };
      },
    };
    const p0LifecycleServer = await startCoreServer({
      dataDir: p0LifecycleDir,
      runtimeMode: 'offline',
      turnOverConfirmationTtlMs: 250,
      runtimeLifecycleBridge: lifecycleBridge,
      writeIpcFile: false,
    });
    const lifecycleSse = await openSseStream({
      port: p0LifecycleServer.port,
      token: p0LifecycleServer.ownerToken,
    });
    try {
      // Seed Bunny conversation + pending queue entry.
      await rawHttpRequest({
        port: p0LifecycleServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(
          p0LifecycleServer.ownerToken,
          p0LifecycleServer.port,
        ),
        body: JSON.stringify({
          requestId: 'req-lc-1',
          deliveryMode: 'send',
          text: 'KeepThisContextOnFailure',
          attachments: [],
          folders: [],
        }),
      });
      await p0LifecycleServer.engine.waitForIdle();
      await rawHttpRequest({
        port: p0LifecycleServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(
          p0LifecycleServer.ownerToken,
          p0LifecycleServer.port,
        ),
        body: JSON.stringify({
          requestId: 'req-lc-q1',
          deliveryMode: 'enqueue',
          text: 'PreserveQueuedItemOnResetFailure',
          attachments: [],
          folders: [],
        }),
      });

      // Compaction preserves segmentId & messages while forwarding customInstructions.
      const compactRes = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/compact',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
          body: JSON.stringify({
            customInstructions: 'Preserve architectural decisions',
          }),
        })
      ).json<CompactionResult>();
      assert.deepEqual(compactRes, {
        status: 'compacted',
        beforeTokens: 1200,
        afterTokens: 420,
      });
      assert.equal(
        recordedCompactions[0]?.customInstructions,
        'Preserve architectural decisions',
      );
      assert.equal(recordedCompactions[0]?.reason, undefined);
      assert.equal(
        p0LifecycleServer.engine.getSnapshot().state.bunny.segmentId,
        'bunny-seg-1',
      );

      // Confirmed turn-over when runtime bunny_user_reset FAILS: must NOT switch segment, must preserve context & queue, ZERO segment.changed.
      const prepFail = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/turn-over/prepare',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
        })
      ).json<TurnOverConfirmation>();
      const failedTurnOver = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/turn-over',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
          body: JSON.stringify({ confirmationId: prepFail.confirmationId }),
        })
      ).json<TurnOverResult>();
      assert.deepEqual(failedTurnOver, {
        status: 'failed',
        code: 'reset-failed',
        preservedSegmentId: 'bunny-seg-1',
      });
      assert.equal(recordedCompactions[1]?.reason, 'bunny_user_reset');
      assert.equal(
        p0LifecycleServer.engine.getSnapshot().state.bunny.segmentId,
        'bunny-seg-1',
      );
      assert.ok(
        p0LifecycleServer.engine
          .getSnapshot()
          .state.bunny.messages.some(
            (m) => m.kind === 'user' && m.text === 'KeepThisContextOnFailure',
          ),
        'Context messages must remain preserved when runtime reset fails',
      );
      const preservedQueue = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'GET',
          path: '/v1/conversations/bunny/queue',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
        })
      ).json<ConversationQueue>();
      assert.equal(
        preservedQueue.messages.length,
        1,
        'Pending queue must remain preserved when reset fails',
      );
      assert.equal(
        clearedUpstreamQueueSessions.length,
        0,
        'Upstream session queue must NOT be cleared when bunny_user_reset fails',
      );
      assert.equal(
        lifecycleSse.events.filter((e) => e.type === 'segment.changed').length,
        0,
        'No segment.changed event may be emitted on turn-over failure',
      );

      // Confirmation receipt is single-use and expires after TTL.
      const replayReceipt = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/turn-over',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
          body: JSON.stringify({ confirmationId: prepFail.confirmationId }),
        })
      ).json<TurnOverResult>();
      assert.equal(replayReceipt.status, 'failed');
      assert.equal(replayReceipt.code, 'confirmation-expired');

      const expiringPrep = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/turn-over/prepare',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
        })
      ).json<TurnOverConfirmation>();
      await new Promise((r) => setTimeout(r, 300));
      const expiredRes = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/turn-over',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
          body: JSON.stringify({ confirmationId: expiringPrep.confirmationId }),
        })
      ).json<TurnOverResult>();
      assert.equal(expiredRes.status, 'failed');
      assert.equal(expiredRes.code, 'confirmation-expired');

      // MiniApp turn-over failure preserves draft, context & queue.
      await rawHttpRequest({
        port: p0LifecycleServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Adraftapp/messages',
        headers: authHeaders(
          p0LifecycleServer.ownerToken,
          p0LifecycleServer.port,
        ),
        body: JSON.stringify({
          requestId: 'req-lc-app-1',
          deliveryMode: 'send',
          text: 'KeepMiniAppContext',
          attachments: [],
          folders: [],
        }),
      });
      await p0LifecycleServer.engine.waitForIdle();
      await rawHttpRequest({
        port: p0LifecycleServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Adraftapp/messages',
        headers: authHeaders(
          p0LifecycleServer.ownerToken,
          p0LifecycleServer.port,
        ),
        body: JSON.stringify({
          requestId: 'req-lc-app-q1',
          deliveryMode: 'enqueue',
          text: 'PreserveMiniAppQueue',
          attachments: [],
          folders: [],
        }),
      });
      await rawHttpRequest({
        port: p0LifecycleServer.port,
        method: 'POST',
        path: '/v1/miniapps/draftapp/bridge',
        headers: authHeaders(
          p0LifecycleServer.ownerToken,
          p0LifecycleServer.port,
        ),
        body: JSON.stringify({
          method: 'message.append',
          args: { text: 'PreserveDraftOnFail', confirmed: true },
        }),
      });
      const prepAppFail = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Adraftapp/turn-over/prepare',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
        })
      ).json<TurnOverConfirmation>();
      const appTurnOverFail = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Adraftapp/turn-over',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
          body: JSON.stringify({ confirmationId: prepAppFail.confirmationId }),
        })
      ).json<TurnOverResult>();
      assert.equal(appTurnOverFail.status, 'failed');
      assert.equal(appTurnOverFail.code, 'reset-failed');
      const appDetailAfterFail =
        p0LifecycleServer.engine.getMiniAppDetail('draftapp');
      assert.equal(appDetailAfterFail.draft, 'PreserveDraftOnFail');
      assert.equal(appDetailAfterFail.segmentId, 'miniapp-draftapp-seg-1');
      assert.equal(
        (
          await p0LifecycleServer.engine.listConversationQueue(
            'miniapp:draftapp',
          )
        ).messages.length,
        1,
      );

      // Once runtime reset succeeds, confirmed turn-over commits bunny-seg-2 cleanly.
      failReset = false;
      failHiddenSession = false;
      const prepSuccess = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/turn-over/prepare',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
        })
      ).json<TurnOverConfirmation>();
      const okTurnOver = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/turn-over',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
          body: JSON.stringify({ confirmationId: prepSuccess.confirmationId }),
        })
      ).json<TurnOverResult>();
      assert.deepEqual(okTurnOver, {
        status: 'turned-over',
        previousSegmentId: 'bunny-seg-1',
        segmentId: 'bunny-seg-2',
      });
      assert.deepEqual(
        clearedUpstreamQueueSessions,
        ['bunny'],
        'Confirmed Bunny turn-over must clear upstream session queue before committing the new segment',
      );
      const queueAfterBunnyTurnOver = (
        await rawHttpRequest({
          port: p0LifecycleServer.port,
          method: 'GET',
          path: '/v1/conversations/bunny/queue',
          headers: authHeaders(
            p0LifecycleServer.ownerToken,
            p0LifecycleServer.port,
          ),
        })
      ).json<ConversationQueue>();
      assert.equal(
        queueAfterBunnyTurnOver.messages.length,
        0,
        'Local Bunny queue must be empty after confirmed turn-over',
      );
      await lifecycleSse.waitFor((evts) =>
        evts.some(
          (e) => e.type === 'segment.changed' && e.segmentId === 'bunny-seg-2',
        ),
      );
      await verifyOwnChatAfterReset(p0LifecycleServer.engine);
      pass(
        'read_own_chat archive recall after reset, pagination, isolation and deletion verified',
      );
      pass(
        'P0 compaction vs confirmed turn-over (bunny_user_reset, receipt TTL & failure rollback preserving draft/queue) verified',
      );
    } finally {
      await lifecycleSse.close();
      await p0LifecycleServer.close().catch(() => undefined);
    }

    // 20. P0 Margo R1 regression suite: honest offline compaction (#4), idle steer -> send (#25),
    // persisted dedupe & full folder fingerprint (#21/#24), draft-preserving auto-dequeue & broken-item skip (#22/#23),
    // per-conversation card isolation & working status preservation (#28/#47).
    const p0R1Dir = path.join(dataDir, 'p0-r1-regressions');
    const p0R1FolderA = path.join(dataDir, 'p0-r1-folder-a');
    mkdirSync(p0R1FolderA, { recursive: true });
    const p0R1Server = await startCoreServer({
      dataDir: p0R1Dir,
      runtimeMode: 'offline',
      offlineTurnDelayMs: 180,
      writeIpcFile: false,
    });
    let p0R1Restarted: Awaited<ReturnType<typeof startCoreServer>> | undefined;
    try {
      // #4: Empty offline compaction returns not-needed; non-empty offline compaction returns runtime-unavailable (never fake compacted).
      const emptyCompact = (
        await rawHttpRequest({
          port: p0R1Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/compact',
          headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
          body: JSON.stringify({}),
        })
      ).json<CompactionResult>();
      assert.deepEqual(emptyCompact, { status: 'not-needed' });

      // #25: Idle steer must report deliveryMode: 'send'.
      const idleSteer = (
        await rawHttpRequest({
          port: p0R1Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
          body: JSON.stringify({
            requestId: 'req-idle-steer',
            deliveryMode: 'steer',
            text: 'IdleSteerTurn',
            attachments: [],
            folders: [],
          }),
        })
      ).json<SendConversationResult>();
      assert.equal(idleSteer.deliveryMode, 'send');
      await p0R1Server.engine.waitForIdle();

      const nonEmptyOfflineCompact = (
        await rawHttpRequest({
          port: p0R1Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/compact',
          headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
          body: JSON.stringify({}),
        })
      ).json<CompactionResult>();
      assert.deepEqual(
        nonEmptyOfflineCompact,
        { status: 'failed', code: 'runtime-unavailable' },
        'Offline Core without live runtime must never fabricate fake compaction savings',
      );

      // #24: Full folder metadata (name/kind) participates in requestId conflict detection.
      await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/folders/grants',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({
          folder: { id: 'f-r1', name: 'FolderA', kind: 'folder' },
          path: p0R1FolderA,
          access: 'read',
        }),
      });
      const firstFolderEnq = await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({
          requestId: 'req-folder-fp',
          deliveryMode: 'enqueue',
          text: 'Check folder fingerprint',
          attachments: [],
          folders: [{ id: 'f-r1', name: 'FolderA', kind: 'folder' }],
        }),
      });
      assert.equal(firstFolderEnq.status, 200);
      const changedFolderNameConflict = await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({
          requestId: 'req-folder-fp',
          deliveryMode: 'enqueue',
          text: 'Check folder fingerprint',
          attachments: [],
          folders: [{ id: 'f-r1', name: 'RenamedFolderA', kind: 'folder' }],
        }),
      });
      assert.equal(changedFolderNameConflict.status, 409);

      // #22 & #23: Auto-dequeue preserves later-appended MiniApp draft & skips broken queued item to run next valid item.
      await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Adraftkeep/messages',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({
          requestId: 'req-dk-1',
          deliveryMode: 'send',
          text: 'DraftKeepTurn1',
          attachments: [],
          folders: [],
        }),
      });
      await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Adraftkeep/messages',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({
          requestId: 'req-dk-broken',
          deliveryMode: 'enqueue',
          text: 'BrokenRevokedFolderItem',
          attachments: [],
          folders: [{ id: 'f-r1', name: 'FolderA', kind: 'folder' }],
        }),
      });
      await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Adraftkeep/messages',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({
          requestId: 'req-dk-valid',
          deliveryMode: 'enqueue',
          text: 'ValidAfterBrokenItem',
          attachments: [],
          folders: [],
        }),
      });
      // Append fresh draft AFTER enqueueing, and revoke f-r1 before Turn 1 finishes.
      await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/miniapps/draftkeep/bridge',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({
          method: 'message.append',
          args: { text: 'FreshLaterDraftMustSurvive', confirmed: true },
        }),
      });
      await rawHttpRequest({
        port: p0R1Server.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({ kind: 'revoke-folder', folderId: 'f-r1' }),
      });
      await p0R1Server.engine.waitForIdle();

      const draftKeepDetail = p0R1Server.engine.getMiniAppDetail('draftkeep');
      assert.equal(
        draftKeepDetail.draft,
        'FreshLaterDraftMustSurvive',
        'Auto-dequeue must never wipe a MiniApp draft appended after the message was queued',
      );
      assert.ok(
        draftKeepDetail.messages.some(
          (m) =>
            m.kind === 'assistant' && m.text.includes('ValidAfterBrokenItem'),
        ),
        'A queued item failing revalidation must not stall subsequent valid queued items',
      );

      // #47: Resolving a permission card while Bunny's turn is still active keeps Bunny status as `working`.
      await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({
          requestId: 'req-card-working',
          deliveryMode: 'send',
          text: 'RunningWhileCardResolves',
          attachments: [],
          folders: [],
        }),
      });
      p0R1Server.engine.publishCard({
        id: 'card-mid-turn',
        at: new Date().toISOString(),
        kind: 'permission',
        source: { kind: 'bunny' },
        requester: 'Bunny',
        target: 'read README.md',
        action: 'read',
        state: 'pending',
      });
      assert.equal(
        p0R1Server.engine.getSnapshot().state.bunny.status.state,
        'waiting',
      );
      await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/permissions/card-mid-turn',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({ reply: 'allow-once' }),
      });
      assert.equal(
        p0R1Server.engine.getSnapshot().state.bunny.status.state,
        'working',
        'Resolving a card while a turn is still active must restore working status instead of idle',
      );
      await p0R1Server.engine.waitForIdle();

      // #21: Request dedupe & pending queue survive Core restart.
      await rawHttpRequest({
        port: p0R1Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0R1Server.ownerToken, p0R1Server.port),
        body: JSON.stringify({
          requestId: 'req-restart-dedupe',
          deliveryMode: 'enqueue',
          text: 'SurviveRestartDedupe',
          attachments: [],
          folders: [],
        }),
      });
      await p0R1Server.close();

      p0R1Restarted = await startCoreServer({
        dataDir: p0R1Dir,
        runtimeMode: 'offline',
        writeIpcFile: false,
      });
      const replayAfterRestart = await rawHttpRequest({
        port: p0R1Restarted.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0R1Restarted.ownerToken, p0R1Restarted.port),
        body: JSON.stringify({
          requestId: 'req-restart-dedupe',
          deliveryMode: 'enqueue',
          text: 'SurviveRestartDedupe',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(replayAfterRestart.status, 200);
      const conflictAfterRestart = await rawHttpRequest({
        port: p0R1Restarted.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0R1Restarted.ownerToken, p0R1Restarted.port),
        body: JSON.stringify({
          requestId: 'req-restart-dedupe',
          deliveryMode: 'enqueue',
          text: 'MutatedPayloadAfterRestart',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(conflictAfterRestart.status, 409);
      const restartedQueue = (
        await rawHttpRequest({
          port: p0R1Restarted.port,
          method: 'GET',
          path: '/v1/conversations/bunny/queue',
          headers: authHeaders(p0R1Restarted.ownerToken, p0R1Restarted.port),
        })
      ).json<ConversationQueue>();
      assert.equal(
        restartedQueue.messages.filter((m) => m.text === 'SurviveRestartDedupe')
          .length,
        1,
        'Persisted requestId dedupe must prevent duplicate enqueue after Core restart',
      );
      pass(
        'P0 Margo R1 regressions (honest offline compact, idle steer, persisted dedupe, draft-safe auto-dequeue & working status after card) verified',
      );
    } finally {
      await p0R1Server.close().catch(() => undefined);
      await p0R1Restarted?.close().catch(() => undefined);
    }

    // 21. P0 Margo R2 blockers & P2 regressions:
    // (1) Cross-file atomic MiniApp turn-over when `private-runtime-sessions.json` write fails + strict startup segment matching
    // (2) Lost hidden session after restart: transient getSession error preserves binding; confirmed missing rebuilds & replays segment context once
    // (3) Symlink swap of registered attachment rejected with ATTACHMENT_CHANGED
    // (4) ISO BMFF `ftyp` msf1 HEIF classified as image/heif; unknown brand falls back to extension
    const p0R2AtomicDir = path.join(dataDir, 'p0-r2-atomic-turnover');
    let failRuntimeSessionPersist = false;
    let hiddenSeq = 0;
    const p0R2AtomicServer = await startCoreServer({
      dataDir: p0R2AtomicDir,
      runtimeMode: 'offline',
      writeIpcFile: false,
      runtimeLifecycleBridge: {
        async createHiddenSession({ appId }) {
          hiddenSeq += 1;
          return { sessionId: `hidden-${appId}-${hiddenSeq}` };
        },
        beforePersistRuntimeSessions() {
          if (failRuntimeSessionPersist) {
            throw new Error(
              'EIO: simulated private-runtime-sessions.json write failure',
            );
          }
        },
      },
    });
    const p0R2AtomicSse = await openSseStream({
      port: p0R2AtomicServer.port,
      token: p0R2AtomicServer.ownerToken,
    });
    let p0R2AtomicRestarted:
      | Awaited<ReturnType<typeof startCoreServer>>
      | undefined;
    try {
      // Seed atomicapp seg-1 and cleanly turn over once so seg-2 has an active persisted hidden binding.
      await rawHttpRequest({
        port: p0R2AtomicServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Aatomicapp/messages',
        headers: authHeaders(
          p0R2AtomicServer.ownerToken,
          p0R2AtomicServer.port,
        ),
        body: JSON.stringify({
          requestId: 'req-r2-atomic-seed',
          deliveryMode: 'send',
          text: 'InitialSeg1',
          attachments: [],
          folders: [],
        }),
      });
      await p0R2AtomicServer.engine.waitForIdle();
      const prepSeed = (
        await rawHttpRequest({
          port: p0R2AtomicServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aatomicapp/turn-over/prepare',
          headers: authHeaders(
            p0R2AtomicServer.ownerToken,
            p0R2AtomicServer.port,
          ),
        })
      ).json<TurnOverConfirmation>();
      const okSeed = (
        await rawHttpRequest({
          port: p0R2AtomicServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aatomicapp/turn-over',
          headers: authHeaders(
            p0R2AtomicServer.ownerToken,
            p0R2AtomicServer.port,
          ),
          body: JSON.stringify({ confirmationId: prepSeed.confirmationId }),
        })
      ).json<TurnOverResult>();
      assert.equal(okSeed.status, 'turned-over');
      assert.equal(
        p0R2AtomicServer.engine.getMiniAppDetail('atomicapp').segmentId,
        'miniapp-atomicapp-seg-2',
      );
      const seg2BindingId =
        p0R2AtomicServer.engine.getMiniAppHiddenRuntimeSessionId('atomicapp');
      assert.equal(seg2BindingId, 'hidden-atomicapp-1');

      // Add a message + queued item in seg-2, then fail `private-runtime-sessions.json` write during turn-over.
      await rawHttpRequest({
        port: p0R2AtomicServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Aatomicapp/messages',
        headers: authHeaders(
          p0R2AtomicServer.ownerToken,
          p0R2AtomicServer.port,
        ),
        body: JSON.stringify({
          requestId: 'req-r2-atomic-s2',
          deliveryMode: 'send',
          text: 'MustSurvivePrivateWriteFail',
          attachments: [],
          folders: [],
        }),
      });
      await p0R2AtomicServer.engine.waitForIdle();
      await rawHttpRequest({
        port: p0R2AtomicServer.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Aatomicapp/messages',
        headers: authHeaders(
          p0R2AtomicServer.ownerToken,
          p0R2AtomicServer.port,
        ),
        body: JSON.stringify({
          requestId: 'req-r2-atomic-q2',
          deliveryMode: 'enqueue',
          text: 'QueuedMustSurvivePrivateWriteFail',
          attachments: [],
          folders: [],
        }),
      });

      const segEventsBeforeFail = p0R2AtomicSse.events.filter(
        (e) => e.type === 'segment.changed',
      ).length;
      const prepFailWrite = (
        await rawHttpRequest({
          port: p0R2AtomicServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aatomicapp/turn-over/prepare',
          headers: authHeaders(
            p0R2AtomicServer.ownerToken,
            p0R2AtomicServer.port,
          ),
        })
      ).json<TurnOverConfirmation>();
      failRuntimeSessionPersist = true;
      const failedWriteRes = (
        await rawHttpRequest({
          port: p0R2AtomicServer.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aatomicapp/turn-over',
          headers: authHeaders(
            p0R2AtomicServer.ownerToken,
            p0R2AtomicServer.port,
          ),
          body: JSON.stringify({
            confirmationId: prepFailWrite.confirmationId,
          }),
        })
      ).json<TurnOverResult>();
      failRuntimeSessionPersist = false;

      assert.deepEqual(
        failedWriteRes,
        {
          status: 'failed',
          code: 'reset-failed',
          preservedSegmentId: 'miniapp-atomicapp-seg-2',
        },
        'MiniApp turn-over must fail cleanly when private-runtime-sessions.json write fails',
      );
      const detailAfterWriteFail =
        p0R2AtomicServer.engine.getMiniAppDetail('atomicapp');
      assert.equal(detailAfterWriteFail.segmentId, 'miniapp-atomicapp-seg-2');
      assert.ok(
        detailAfterWriteFail.messages.some(
          (m) => m.kind === 'user' && m.text === 'MustSurvivePrivateWriteFail',
        ),
        'Original MiniApp messages must remain intact when private-runtime-sessions.json write fails',
      );
      const queueAfterWriteFail =
        await p0R2AtomicServer.engine.listConversationQueue(
          'miniapp:atomicapp',
        );
      assert.equal(
        queueAfterWriteFail.messages.length,
        1,
        'Original MiniApp queue must remain intact when private-runtime-sessions.json write fails',
      );
      assert.equal(
        p0R2AtomicServer.engine.getMiniAppHiddenRuntimeSessionId('atomicapp'),
        seg2BindingId,
        'Original hidden session binding must remain active when private-runtime-sessions.json write fails',
      );
      assert.equal(
        p0R2AtomicSse.events.filter((e) => e.type === 'segment.changed').length,
        segEventsBeforeFail,
        'Zero segment.changed events may be emitted when private-runtime-sessions.json write fails',
      );

      // Verify strict startup segment matching & crash recovery between Phase 2 and Phase 3:
      // Simulate state.json already on seg-3 while private-runtime-sessions.json still has active=seg-2
      // and bySegment contains seg-3, PLUS a mismatched stale app entry with no matching segment.
      await p0R2AtomicServer.close();
      const stateFilePath = path.join(p0R2AtomicDir, 'state.json');
      const rawState = JSON.parse(readFileSync(stateFilePath, 'utf8')) as {
        details: Record<string, DetailState>;
        miniAppSegmentSeq: Record<string, number>;
      };
      const existingAtomicApp = rawState.details.atomicapp;
      assert.ok(existingAtomicApp, 'Expected atomicapp detail state');
      rawState.details.atomicapp = {
        ...existingAtomicApp,
        segmentId: 'miniapp-atomicapp-seg-3',
      };
      rawState.miniAppSegmentSeq.atomicapp = 3;
      rawState.details.staleapp = {
        conversationId: 'miniapp:staleapp',
        source: { kind: 'miniapp', appId: 'staleapp' },
        sessionId: 'miniapp-staleapp-session',
        segmentId: 'miniapp-staleapp-seg-2',
        status: { state: 'idle', label: '我在' },
        plugins: [],
        messages: [],
      };
      writeFileSync(
        stateFilePath,
        `${JSON.stringify(rawState, null, 2)}\n`,
        'utf8',
      );
      writeFileSync(
        path.join(p0R2AtomicDir, 'private-runtime-sessions.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            active: {
              atomicapp: {
                runtimeSessionId: 'hidden-atomicapp-1',
                segmentId: 'miniapp-atomicapp-seg-2',
                agentName: 'app-atomicapp',
              },
              staleapp: {
                runtimeSessionId: 'hidden-staleapp-old',
                segmentId: 'miniapp-staleapp-seg-1',
                agentName: 'app-staleapp',
              },
            },
            bySegment: {
              'atomicapp::miniapp-atomicapp-seg-2': {
                runtimeSessionId: 'hidden-atomicapp-1',
                segmentId: 'miniapp-atomicapp-seg-2',
                agentName: 'app-atomicapp',
              },
              'atomicapp::miniapp-atomicapp-seg-3': {
                runtimeSessionId: 'hidden-atomicapp-3',
                segmentId: 'miniapp-atomicapp-seg-3',
                agentName: 'app-atomicapp',
              },
            },
            retired: {},
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      p0R2AtomicRestarted = await startCoreServer({
        dataDir: p0R2AtomicDir,
        runtimeMode: 'offline',
        writeIpcFile: false,
      });
      assert.equal(
        p0R2AtomicRestarted.engine.getMiniAppHiddenRuntimeSessionId(
          'atomicapp',
        ),
        'hidden-atomicapp-3',
        'Startup recovery must activate the bySegment binding matching committed state.json segmentId',
      );
      assert.equal(
        p0R2AtomicRestarted.engine.getMiniAppHiddenRuntimeSessionId('staleapp'),
        undefined,
        'Startup loader must quarantine mismatched segment bindings instead of activating them',
      );
    } finally {
      await p0R2AtomicSse.close();
      await p0R2AtomicServer.close().catch(() => undefined);
      await p0R2AtomicRestarted?.close().catch(() => undefined);
    }

    // (2) Lost hidden session after restart: transient getSession error preserves binding,
    // confirmed missing session rebuilds with needsContextReplay & replays prior segment dialogue once.
    const p0R2ReplayDir = path.join(dataDir, 'p0-r2-context-replay');
    const p0R2Live1 = await startCoreServer({
      dataDir: p0R2ReplayDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    let p0R2Live2: Awaited<ReturnType<typeof startCoreServer>> | undefined;
    try {
      const configureReplayProvider = await rawHttpRequest({
        port: p0R2Live1.port,
        method: 'POST',
        path: '/v1/cli/account/providers',
        headers: authHeaders(p0R2Live1.ownerToken, p0R2Live1.port),
        body: JSON.stringify({
          name: 'Replay Local Provider',
          protocol: 'openai-completions',
          baseUrl: 'http://127.0.0.1:18080/v1',
          models: [{ id: 'r2-test-model' }],
          enabled: true,
        }),
      });
      assert.equal(
        configureReplayProvider.status,
        200,
        `Expected 200 creating replay provider via CliAccountService, got ${configureReplayProvider.status}: ${configureReplayProvider.body}`,
      );
      assert.equal(
        p0R2Live1.engine.cliAccount.hasRunnableRuntimeSource(),
        true,
      );
      const seededBinding =
        await p0R2Live1.engine.ensureMiniAppHiddenRuntimeSession('replayapp');
      assert.ok(
        seededBinding?.runtimeSessionId,
        'Initial live hidden session must be created',
      );
      const liveHost1 = p0R2Live1.engine.getLiveRuntimeHost();
      assert.ok(liveHost1, 'Live runtime host must be active');

      // Spy live sendMessage on run 1 to record Turn 1 (project codename ORION-7749) into segment history without network.
      const origSend1 = liveHost1.cliService.sendMessage.bind(
        liveHost1.cliService,
      );
      liveHost1.cliService.sendMessage = (async () => ({
        ok: true as const,
        source: (async function* () {
          yield {
            dataJson: JSON.stringify({
              type: 'agent_message',
              agent_message: {
                role: 'assistant',
                content: 'Recorded project codename ORION-7749.',
              },
            }),
          };
          yield { dataJson: '[DONE]' };
        })(),
      })) as typeof liveHost1.cliService.sendMessage;

      await rawHttpRequest({
        port: p0R2Live1.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Areplayapp/messages',
        headers: authHeaders(p0R2Live1.ownerToken, p0R2Live1.port),
        body: JSON.stringify({
          requestId: 'req-r2-replay-t1',
          deliveryMode: 'send',
          text: 'Remember project codename ORION-7749 for this segment.',
          attachments: [],
          folders: [],
        }),
      });
      await p0R2Live1.engine.waitForIdle();
      liveHost1.cliService.sendMessage = origSend1;
      await p0R2Live1.close();

      // Restart Core on same dataDir with live runtime.
      p0R2Live2 = await startCoreServer({
        dataDir: p0R2ReplayDir,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      // Boot live host cleanly by ensuring another session first so `getLiveRuntimeHost()` is populated.
      await p0R2Live2.engine.ensureMiniAppHiddenRuntimeSession('bootstrap-app');
      const liveHost2 = p0R2Live2.engine.getLiveRuntimeHost();
      assert.ok(liveHost2, 'Restarted live runtime host must be active');
      assert.equal(
        p0R2Live2.engine.getMiniAppHiddenRuntimeSessionId('replayapp'),
        seededBinding.runtimeSessionId,
      );

      // Transient getSession failure must NOT overwrite or discard the persisted binding.
      const origGetSession2 = liveHost2.cliService.getSession.bind(
        liveHost2.cliService,
      );
      liveHost2.cliService.getSession = (async () => {
        throw new Error('SQLITE_BUSY: transient database lock');
      }) as typeof liveHost2.cliService.getSession;
      const liveServer2 = p0R2Live2;
      await assert.rejects(
        () => liveServer2.engine.ensureMiniAppHiddenRuntimeSession('replayapp'),
        /SQLITE_BUSY/,
      );
      assert.equal(
        p0R2Live2.engine.getMiniAppHiddenRuntimeSessionId('replayapp'),
        seededBinding.runtimeSessionId,
        'Transient getSession error must preserve original persisted hidden session binding',
      );
      liveHost2.cliService.getSession = origGetSession2;

      // Delete the persisted upstream hidden session so real `getSession` throws 404 SESSION_NOT_FOUND.
      await liveHost2.cliService.deleteSession({
        id: seededBinding.runtimeSessionId,
      });

      const capturedSends: Array<{
        readonly id: string;
        readonly content: string;
      }> = [];
      liveHost2.cliService.sendMessage = (async (req: {
        id: string;
        content: string;
      }) => {
        capturedSends.push({ id: req.id, content: req.content });
        return {
          ok: true as const,
          source: (async function* () {
            yield {
              dataJson: JSON.stringify({
                type: 'agent_message',
                agent_message: {
                  role: 'assistant',
                  content: 'Acknowledged with recovered context.',
                },
              }),
            };
            yield { dataJson: '[DONE]' };
          })(),
        };
      }) as typeof liveHost2.cliService.sendMessage;

      await rawHttpRequest({
        port: p0R2Live2.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Areplayapp/messages',
        headers: authHeaders(p0R2Live2.ownerToken, p0R2Live2.port),
        body: JSON.stringify({
          requestId: 'req-r2-replay-t2',
          deliveryMode: 'send',
          text: 'What is our project codename?',
          attachments: [],
          folders: [],
        }),
      });
      await p0R2Live2.engine.waitForIdle();

      const rebuiltBinding =
        p0R2Live2.engine.getMiniAppHiddenRuntimeSessionBinding('replayapp');
      assert.ok(rebuiltBinding, 'Rebuilt hidden session binding must exist');
      assert.notEqual(
        rebuiltBinding.runtimeSessionId,
        seededBinding.runtimeSessionId,
        'Lost hidden session must be replaced with a fresh hidden session ID',
      );
      assert.equal(
        rebuiltBinding.needsContextReplay,
        undefined,
        'needsContextReplay flag must be cleared once the first recovered turn succeeds',
      );
      assert.equal(capturedSends.length, 1);
      assert.equal(capturedSends[0]?.id, rebuiltBinding.runtimeSessionId);
      assert.ok(
        capturedSends[0]?.content.includes('[上下文恢复：本段此前对话记录]'),
        'First turn on a rebuilt hidden session must prepend segment context recovery header',
      );
      assert.ok(
        capturedSends[0]?.content.includes('ORION-7749'),
        'Segment context recovery must replay prior segment dialogue (codename ORION-7749)',
      );
      assert.ok(
        capturedSends[0]?.content.includes(
          'Recorded project codename ORION-7749.',
        ),
        'Segment context recovery must include prior assistant reply',
      );
      assert.ok(
        capturedSends[0]?.content.endsWith('What is our project codename?'),
        'Current turn prompt must appear after the recovered context header without duplication',
      );

      // Subsequent Turn 3 must NOT re-inject the context recovery prefix.
      await rawHttpRequest({
        port: p0R2Live2.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Areplayapp/messages',
        headers: authHeaders(p0R2Live2.ownerToken, p0R2Live2.port),
        body: JSON.stringify({
          requestId: 'req-r2-replay-t3',
          deliveryMode: 'send',
          text: 'Continue with step two.',
          attachments: [],
          folders: [],
        }),
      });
      await p0R2Live2.engine.waitForIdle();
      assert.equal(capturedSends.length, 2);
      assert.ok(
        !capturedSends[1]?.content.includes('[上下文恢复：本段此前对话记录]'),
        'Subsequent turns after context replay must not re-inject recovery prefix',
      );
    } finally {
      await p0R2Live1.close().catch(() => undefined);
      await p0R2Live2?.close().catch(() => undefined);
    }

    // (3) Symlink replacement rejected on revalidation & (4) HEIF msf1 + unknown ISO BMFF brand classification.
    const p0R2AttDir = path.join(dataDir, 'p0-r2-att-regressions');
    const p0R2FixtureDir = path.join(dataDir, 'p0-r2-att-fixtures');
    mkdirSync(p0R2FixtureDir, { recursive: true });
    const heifMsf1Path = path.join(p0R2FixtureDir, 'burst.heif');
    writeFileSync(
      heifMsf1Path,
      Buffer.from([
        0x00,
        0x00,
        0x00,
        0x18,
        0x66,
        0x74,
        0x79,
        0x70, // size + 'ftyp'
        0x6d,
        0x73,
        0x66,
        0x31,
        0x00,
        0x00,
        0x00,
        0x00, // 'msf1' + minor
        0x6d,
        0x73,
        0x66,
        0x31,
        0x68,
        0x65,
        0x76,
        0x63, // compatible brands
      ]),
    );
    const m4aUnknownBrandPath = path.join(p0R2FixtureDir, 'voice.m4a');
    writeFileSync(
      m4aUnknownBrandPath,
      Buffer.from([
        0x00,
        0x00,
        0x00,
        0x14,
        0x66,
        0x74,
        0x79,
        0x70, // size + 'ftyp'
        0x4d,
        0x34,
        0x41,
        0x20,
        0x00,
        0x00,
        0x00,
        0x00, // 'M4A '
        0x4d,
        0x34,
        0x41,
        0x20,
      ]),
    );
    const origSwapDir = path.join(p0R2FixtureDir, 'orig-dir');
    const swappedOtherDir = path.join(p0R2FixtureDir, 'other-dir');
    mkdirSync(origSwapDir, { recursive: true });
    mkdirSync(swappedOtherDir, { recursive: true });
    const origSwapPath = path.join(origSwapDir, 'orig-target.txt');
    const swappedSecretPath = path.join(swappedOtherDir, 'orig-target.txt');
    writeFileSync(origSwapPath, 'original benign text', 'utf8');
    writeFileSync(swappedSecretPath, 'swapped target content', 'utf8');

    const p0R2AttServer = await startCoreServer({
      dataDir: p0R2AttDir,
      runtimeMode: 'offline',
      writeIpcFile: false,
    });
    try {
      const regHeifRes = await rawHttpRequest({
        port: p0R2AttServer.port,
        method: 'POST',
        path: '/v1/attachments/register',
        headers: authHeaders(p0R2AttServer.ownerToken, p0R2AttServer.port),
        body: JSON.stringify({
          source: 'picker',
          paths: [heifMsf1Path, m4aUnknownBrandPath, origSwapPath],
        }),
      });
      assert.equal(
        regHeifRes.status,
        200,
        `Expected 200 registering R2 fixtures, got ${regHeifRes.body}`,
      );
      const r2Refs = regHeifRes.json<AttachmentRef[]>();
      assert.equal(r2Refs.length, 3);
      assert.equal(
        r2Refs[0]?.kind,
        'image',
        'HEIF file with msf1 ftyp brand must classify as image',
      );
      assert.equal(r2Refs[0]?.mimeType, 'image/heif');
      assert.equal(
        r2Refs[1]?.kind,
        'file',
        'Unknown ISO BMFF brand (M4A) must fall back to extension instead of video/mp4',
      );

      // Replace registered file (or its parent directory via unprivileged Windows NTFS junction)
      // with a link pointing to another target -> must reject with ATTACHMENT_CHANGED.
      const registeredRef = r2Refs[2];
      assert.ok(registeredRef, 'Expected third registered attachment ref');
      unlinkSync(origSwapPath);
      try {
        symlinkSync(swappedSecretPath, origSwapPath, 'file');
      } catch (symlinkErr) {
        const code = (symlinkErr as NodeJS.ErrnoException | undefined)?.code;
        if (process.platform === 'win32' && code === 'EPERM') {
          rmSync(origSwapDir, { recursive: true, force: true });
          symlinkSync(swappedOtherDir, origSwapDir, 'junction');
        } else {
          throw symlinkErr;
        }
      }
      const sendSwappedRes = await rawHttpRequest({
        port: p0R2AttServer.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(p0R2AttServer.ownerToken, p0R2AttServer.port),
        body: JSON.stringify({
          requestId: 'req-r2-symlink-swap',
          deliveryMode: 'send',
          text: 'Try sending symlink-swapped file',
          attachments: [registeredRef],
          folders: [],
        }),
      });
      assert.equal(
        sendSwappedRes.status,
        400,
        `Symlink-swapped attachment must be rejected with 400, got ${sendSwappedRes.status}: ${sendSwappedRes.body}`,
      );
      assert.equal(
        sendSwappedRes.json<{ error?: { code?: string } }>().error?.code,
        'ATTACHMENT_CHANGED',
      );
      pass(
        'P0 Margo R2 regressions (atomic MiniApp turn-over, lost hidden session context replay, symlink swap & msf1 HEIF) verified',
      );
    } finally {
      await p0R2AttServer.close().catch(() => undefined);
    }

    // -----------------------------------------------------------------------
    // 22. Dirty-checked batched sync & manifest mtime/size cache regression
    // -----------------------------------------------------------------------
    const syncBenchDataDir = path.join(dataDir, 'sync-dirty-batch-verify');
    mkdirSync(syncBenchDataDir, { recursive: true });
    const syncEngine = new TinyBunnyCoreEngine({
      dataDir: syncBenchDataDir,
      runtimeMode: 'offline',
    });
    try {
      const ITEM_COUNT = 50;
      const pluginsRoot = path.join(syncBenchDataDir, 'plugins');
      mkdirSync(pluginsRoot, { recursive: true });

      for (let i = 0; i < ITEM_COUNT; i += 1) {
        const id = `sync-app-${String(i).padStart(2, '0')}`;
        const pkgRoot = path.join(pluginsRoot, id);
        mkdirSync(path.join(pkgRoot, '.minimax-plugin'), { recursive: true });
        mkdirSync(path.join(pkgRoot, 'miniapp'), { recursive: true });
        writeFileSync(
          path.join(pkgRoot, '.minimax-plugin', 'plugin.json'),
          JSON.stringify({
            name: id,
            displayName: `Sync App ${i}`,
            description: `Initial description ${i}`,
            category: 'tools',
          }),
          'utf8',
        );
        writeFileSync(
          path.join(pkgRoot, 'miniapp', 'miniapp.json'),
          JSON.stringify({
            surface: { window: { width: 800, height: 600 } },
            agentAccess: ['session.read'],
            agentConcurrency: 2,
          }),
          'utf8',
        );
      }

      const baseTime = 1_760_000_000_000;
      const liveMiniApps: Array<{
        pluginId: string;
        displayName?: string;
        description?: string;
        runtime: { status: string; errorCode?: string };
      }> = Array.from({ length: ITEM_COUNT }, (_, i) => ({
        pluginId: `sync-app-${String(i).padStart(2, '0')}`,
        runtime: { status: 'stopped' },
      }));

      const dispatchedTasks: Array<{
        sessionId: string;
        title: string;
        status: string;
        assignmentCompletionState: string;
        updatedAtMs: number;
      }> = Array.from({ length: ITEM_COUNT }, (_, i) => ({
        sessionId: `sync-task-${String(i).padStart(2, '0')}`,
        title: `Sync Task ${i}`,
        status: 'running',
        assignmentCompletionState: 'running',
        updatedAtMs: baseTime + i * 1000,
      }));

      const fakeHost = {
        host: {
          application: {
            miniApps: {
              list: async () => ({ miniApps: liveMiniApps }),
            },
          },
        },
        cliService: {
          listDispatchedTaskSessions: async () => dispatchedTasks,
        },
        syncAppDetails: async () => undefined,
        syncCapabilityCatalog: async () => undefined,
      };

      const internal = syncEngine as unknown as {
        bunnyMainSessionId?: string;
        persistState: () => void;
        settings: {
          persistSettings: () => void;
          applyChange: (change: unknown) => unknown;
          syncConnection: (
            conn: unknown,
            options?: { persist?: boolean },
          ) => boolean;
          hasPendingPersist: () => boolean;
          flushSettings: () => void;
        };
        events: {
          emit: (payload: { type: string; [key: string]: unknown }) => unknown;
        };
        miniAppSurfaceWindows: Map<string, { width?: number; height?: number }>;
        miniAppAgentAccess: Map<string, string[]>;
        miniAppAgentConcurrency: Map<string, number>;
        miniAppAgentGateway: { syncGrant: (id: string, meta: unknown) => void };
        syncMiniAppsFromLiveRuntime: (host: unknown) => Promise<void>;
        syncTasksFromLiveRuntime: (host: unknown) => Promise<void>;
      };
      internal.bunnyMainSessionId = 'bunny-sync-verify-main';

      let stateWrites = 0;
      let settingsWrites = 0;
      let taskEvents = 0;
      let miniAppEvents = 0;

      const origPersistState = internal.persistState.bind(syncEngine);
      internal.persistState = () => {
        stateWrites += 1;
        return origPersistState();
      };
      const origPersistSettings = internal.settings.persistSettings.bind(
        internal.settings,
      );
      internal.settings.persistSettings = () => {
        settingsWrites += 1;
        return origPersistSettings();
      };
      const origEmit = internal.events.emit.bind(internal.events);
      internal.events.emit = (payload) => {
        if (payload?.type === 'task.changed') taskEvents += 1;
        if (payload?.type === 'miniapp.changed') miniAppEvents += 1;
        return origEmit(payload);
      };

      const resetCounters = () => {
        stateWrites = 0;
        settingsWrites = 0;
        taskEvents = 0;
        miniAppEvents = 0;
      };

      // Initial MiniApp sync: 50 new MiniApps -> 1 batched state.json write, 0 settings.json writes (#49 single source)
      resetCounters();
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        1,
        'Initial 50-item MiniApp sync must batch into 1 state.json write',
      );
      assert.equal(
        settingsWrites,
        0,
        'Runtime MiniApp sync must never duplicate-write settings.json',
      );
      assert.equal(miniAppEvents, ITEM_COUNT);

      // Second MiniApp sync with 0 changes -> 0 writes, 0 events
      resetCounters();
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        0,
        'Unchanged 50-item MiniApp sync must perform 0 state.json writes',
      );
      assert.equal(
        settingsWrites,
        0,
        'Unchanged 50-item MiniApp sync must perform 0 settings.json writes',
      );
      assert.equal(
        miniAppEvents,
        0,
        'Unchanged 50-item MiniApp sync must emit 0 miniapp.changed events',
      );

      // Single MiniApp change -> 1 state write, 0 settings writes
      const firstMiniApp = liveMiniApps[0];
      assert.ok(firstMiniApp, 'Expected first live MiniApp');
      firstMiniApp.runtime = { status: 'failed', errorCode: 'BOOM' };
      resetCounters();
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        1,
        'Single-change MiniApp sync must perform 1 state.json write',
      );
      assert.equal(
        settingsWrites,
        0,
        'Single-change MiniApp sync must not write settings.json',
      );
      assert.equal(miniAppEvents, 1);

      // 10 of 50 MiniApps change -> 1 state write, 0 settings writes
      for (let i = 0; i < 10; i += 1) {
        const app = liveMiniApps[i];
        if (app) app.displayName = `Renamed App ${i}`;
      }
      resetCounters();
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        1,
        '10-of-50 changed MiniApp sync must perform exactly 1 state.json write',
      );
      assert.equal(
        settingsWrites,
        0,
        '10-of-50 changed MiniApp sync must not write settings.json',
      );
      assert.equal(miniAppEvents, 10);

      // Standalone non-plugin SettingsStore connection batching & dirty-checked persistence
      resetCounters();
      assert.equal(
        internal.settings.syncConnection(
          {
            id: 'standalone-conn-01',
            kind: 'miniapp',
            name: 'Standalone Connection',
            enabled: true,
            state: 'connected',
          },
          { persist: false },
        ),
        true,
      );
      assert.equal(internal.settings.hasPendingPersist(), true);
      internal.settings.flushSettings();
      assert.equal(
        settingsWrites,
        1,
        'Deferred non-plugin connection must flush in 1 settings.json write',
      );
      assert.equal(internal.settings.hasPendingPersist(), false);
      resetCounters();
      internal.settings.applyChange({
        kind: 'connection',
        id: 'standalone-conn-01',
        enabled: false,
      });
      assert.equal(
        settingsWrites,
        1,
        'SettingsStore.applyChange must immediately persist settings.json',
      );
      resetCounters();
      assert.equal(
        internal.settings.syncConnection(
          {
            id: 'standalone-conn-01',
            kind: 'miniapp',
            name: 'Standalone Connection',
            enabled: true,
            state: 'connected',
          },
          { persist: true },
        ),
        false,
        'Disabled non-plugin connection must stay clean across unchanged syncConnection',
      );
      assert.equal(settingsWrites, 0);
      const disabledConn = syncEngine
        .getSettings()
        .connections.find((c) => c.id === 'standalone-conn-01');
      assert.equal(disabledConn?.enabled, false);
      assert.equal(disabledConn?.state, 'disconnected');

      // Manifest stat cache invalidation split into two independent steps:
      // Step 1: modify ONLY plugin.json -> verify plugin metadata reloads while miniapp.json stays intact
      const app00Root = path.join(pluginsRoot, 'sync-app-00');
      const app00PluginJson = path.join(
        app00Root,
        '.minimax-plugin',
        'plugin.json',
      );
      const app00MiniAppJson = path.join(app00Root, 'miniapp', 'miniapp.json');
      firstMiniApp.displayName = undefined;
      writeFileSync(
        app00PluginJson,
        JSON.stringify({
          name: 'sync-app-00',
          displayName: 'Manifest Reloaded App 0',
          description: 'Updated description from plugin.json',
          category: 'analytics',
        }),
        'utf8',
      );
      const futureTime1 = new Date(Date.now() + 5_000);
      utimesSync(app00PluginJson, futureTime1, futureTime1);
      resetCounters();
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(stateWrites, 1);
      assert.equal(settingsWrites, 0);
      const reloadedApp = syncEngine
        .getSnapshot()
        .state.board.miniapps.find((a) => a.id === 'sync-app-00');
      assert.equal(reloadedApp?.name, 'Manifest Reloaded App 0');
      assert.equal(
        reloadedApp?.purpose,
        'Updated description from plugin.json',
      );
      assert.equal(reloadedApp?.category, 'analytics');
      assert.equal(
        internal.miniAppSurfaceWindows.get('sync-app-00')?.width,
        800,
      );
      assert.equal(internal.miniAppAgentConcurrency.get('sync-app-00'), 2);

      // Step 2: modify ONLY miniapp.json -> verify surface/agent metadata reloads independently
      writeFileSync(
        app00MiniAppJson,
        JSON.stringify({
          surface: { window: { width: 1280, height: 720 } },
          agentAccess: ['session.read', 'session.run'],
          agentConcurrency: 6,
        }),
        'utf8',
      );
      const futureTime2 = new Date(Date.now() + 10_000);
      utimesSync(app00MiniAppJson, futureTime2, futureTime2);
      resetCounters();
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        0,
        'Surface-only miniapp.json edit must not rewrite unchanged board state',
      );
      assert.equal(settingsWrites, 0);
      assert.equal(
        internal.miniAppSurfaceWindows.get('sync-app-00')?.width,
        1280,
      );
      assert.equal(internal.miniAppAgentConcurrency.get('sync-app-00'), 6);
      assert.deepEqual(internal.miniAppAgentAccess.get('sync-app-00'), [
        'session.read',
        'session.run',
      ]);

      // Corrupted miniapp/miniapp.json must still fall back to valid liveboard/liveboard.json
      const app03Root = path.join(pluginsRoot, 'sync-app-03');
      const app03MiniAppJson = path.join(app03Root, 'miniapp', 'miniapp.json');
      const app03LiveboardDir = path.join(app03Root, 'liveboard');
      const app03LiveboardJson = path.join(app03LiveboardDir, 'liveboard.json');
      mkdirSync(app03LiveboardDir, { recursive: true });
      writeFileSync(app03MiniAppJson, '{corrupted-json', 'utf8');
      writeFileSync(
        app03LiveboardJson,
        JSON.stringify({
          surface: { window: { width: 960, height: 640 } },
          agentAccess: ['session.read'],
          agentConcurrency: 3,
        }),
        'utf8',
      );
      const futureTime3 = new Date(Date.now() + 15_000);
      utimesSync(app03MiniAppJson, futureTime3, futureTime3);
      utimesSync(app03LiveboardJson, futureTime3, futureTime3);
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        internal.miniAppSurfaceWindows.get('sync-app-03')?.width,
        960,
        'Corrupted miniapp.json must fall back to liveboard.json surface window',
      );
      assert.deepEqual(
        internal.miniAppAgentAccess.get('sync-app-03'),
        ['session.read'],
        'Corrupted miniapp.json must fall back to liveboard.json agentAccess',
      );
      assert.equal(
        internal.miniAppAgentConcurrency.get('sync-app-03'),
        3,
        'Corrupted miniapp.json must fall back to liveboard.json agentConcurrency',
      );

      // Updating liveboard.json while miniapp.json stays corrupted must invalidate cache
      writeFileSync(
        app03LiveboardJson,
        JSON.stringify({
          surface: { window: { width: 1024, height: 700 } },
          agentAccess: ['session.read', 'session.run'],
          agentConcurrency: 4,
        }),
        'utf8',
      );
      const futureTime4 = new Date(Date.now() + 20_000);
      utimesSync(app03LiveboardJson, futureTime4, futureTime4);
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        internal.miniAppSurfaceWindows.get('sync-app-03')?.width,
        1024,
      );
      assert.equal(internal.miniAppAgentConcurrency.get('sync-app-03'), 4);

      // Repairing miniapp.json must invalidate cache and take precedence over liveboard.json
      writeFileSync(
        app03MiniAppJson,
        JSON.stringify({
          surface: { window: { width: 1440, height: 900 } },
          agentAccess: ['session.run'],
          agentConcurrency: 8,
        }),
        'utf8',
      );
      const futureTime5 = new Date(Date.now() + 25_000);
      utimesSync(app03MiniAppJson, futureTime5, futureTime5);
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        internal.miniAppSurfaceWindows.get('sync-app-03')?.width,
        1440,
      );
      assert.equal(internal.miniAppAgentConcurrency.get('sync-app-03'), 8);
      assert.deepEqual(internal.miniAppAgentAccess.get('sync-app-03'), [
        'session.run',
      ]);

      // Batched flush failure retry: persistState failure must retry on next 0-change sync.
      const retryMiniApp = liveMiniApps[4];
      assert.ok(retryMiniApp, 'Expected fifth live MiniApp');
      retryMiniApp.displayName = 'Retry State App 4';
      let failNextStatePersist = true;
      internal.persistState = () => {
        if (failNextStatePersist) {
          failNextStatePersist = false;
          throw new Error('simulated state.json write failure');
        }
        stateWrites += 1;
        return origPersistState();
      };
      resetCounters();
      await assert.rejects(
        () => internal.syncMiniAppsFromLiveRuntime(fakeHost),
        /simulated state\.json write failure/,
      );
      assert.equal(stateWrites, 0);
      assert.equal(settingsWrites, 0);
      resetCounters();
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        1,
        'Next 0-change sync must retry pending state.json persist',
      );
      assert.equal(settingsWrites, 0);
      resetCounters();
      await internal.syncMiniAppsFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        0,
        'Subsequent 0-change sync must be clean after retry succeeds',
      );
      assert.equal(settingsWrites, 0);

      // Batched flush failure retry for SettingsStore standalone connections:
      let failNextSettingsPersist = true;
      internal.settings.persistSettings = () => {
        if (failNextSettingsPersist) {
          failNextSettingsPersist = false;
          throw new Error('simulated settings.json write failure');
        }
        settingsWrites += 1;
        return origPersistSettings();
      };
      resetCounters();
      internal.settings.syncConnection(
        {
          id: 'standalone-conn-02',
          kind: 'miniapp',
          name: 'Retry Settings Connection',
          enabled: true,
          state: 'connected',
        },
        { persist: false },
      );
      assert.throws(
        () => internal.settings.flushSettings(),
        /simulated settings\.json write failure/,
      );
      assert.equal(internal.settings.hasPendingPersist(), true);
      assert.equal(settingsWrites, 0);
      internal.settings.flushSettings();
      assert.equal(
        settingsWrites,
        1,
        'Retry flushSettings must persist pending non-plugin connection',
      );
      assert.equal(internal.settings.hasPendingPersist(), false);

      // Mid-loop exception in syncMiniAppsFromLiveRuntime must still flush partial state.json mutations in finally
      firstMiniApp.displayName = 'Partial Flush App 0';
      const origSyncGrant = internal.miniAppAgentGateway.syncGrant.bind(
        internal.miniAppAgentGateway,
      );
      let failOnceOnApp01 = true;
      internal.miniAppAgentGateway.syncGrant = (id, meta) => {
        if (failOnceOnApp01 && id === 'sync-app-01') {
          failOnceOnApp01 = false;
          throw new Error('simulated mid-loop syncGrant failure');
        }
        return origSyncGrant(id, meta);
      };
      resetCounters();
      try {
        await assert.rejects(
          () => internal.syncMiniAppsFromLiveRuntime(fakeHost),
          /simulated mid-loop syncGrant failure/,
        );
      } finally {
        internal.miniAppAgentGateway.syncGrant = origSyncGrant;
      }
      assert.equal(
        stateWrites,
        1,
        'Mid-loop exception must still flush partial state.json changes',
      );
      assert.equal(
        settingsWrites,
        0,
        'Mid-loop exception must not write settings.json',
      );

      // Initial 50-task sync -> 1 batched state write, 50 task.changed events
      resetCounters();
      await internal.syncTasksFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        1,
        'Initial 50-item task sync must batch into 1 state.json write',
      );
      assert.equal(taskEvents, ITEM_COUNT);

      // Unchanged 50-task sync -> 0 state writes, 0 task.changed events
      resetCounters();
      await internal.syncTasksFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        0,
        'Unchanged 50-item task sync must perform 0 state.json writes',
      );
      assert.equal(
        taskEvents,
        0,
        'Unchanged 50-item task sync must emit 0 task.changed events',
      );

      // Single task change -> 1 state write, 1 task.changed event
      const firstDispatchedTask = dispatchedTasks[0];
      assert.ok(firstDispatchedTask, 'Expected first dispatched task');
      firstDispatchedTask.assignmentCompletionState = 'completed';
      firstDispatchedTask.updatedAtMs = baseTime + 500_000;
      resetCounters();
      await internal.syncTasksFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        1,
        'Single-change task sync must perform 1 state.json write',
      );
      assert.equal(
        taskEvents,
        1,
        'Single-change task sync must emit 1 task.changed event',
      );

      // 5 of 50 tasks change -> 1 state write, 5 task.changed events
      for (let i = 1; i <= 5; i += 1) {
        const task = dispatchedTasks[i];
        if (task) {
          task.title = `Updated Task ${i}`;
          task.updatedAtMs = baseTime + 600_000 + i * 1000;
        }
      }
      resetCounters();
      await internal.syncTasksFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        1,
        '5-of-50 changed task sync must perform exactly 1 state.json write',
      );
      assert.equal(
        taskEvents,
        5,
        '5-of-50 changed task sync must emit exactly 5 task.changed events',
      );

      // Task sync persistState failure must retry on next 0-change sync without duplicating task.changed
      const retryDispatchedTask = dispatchedTasks[6];
      assert.ok(retryDispatchedTask, 'Expected seventh dispatched task');
      retryDispatchedTask.title = 'Retry Task 6';
      retryDispatchedTask.updatedAtMs = baseTime + 650_000;
      let failNextTaskPersist = true;
      internal.persistState = () => {
        if (failNextTaskPersist) {
          failNextTaskPersist = false;
          throw new Error('simulated task state.json write failure');
        }
        stateWrites += 1;
        return origPersistState();
      };
      resetCounters();
      await assert.rejects(
        () => internal.syncTasksFromLiveRuntime(fakeHost),
        /simulated task state\.json write failure/,
      );
      assert.equal(stateWrites, 0);
      assert.equal(taskEvents, 1);
      resetCounters();
      await internal.syncTasksFromLiveRuntime(fakeHost);
      assert.equal(
        stateWrites,
        1,
        'Next 0-change task sync must retry pending state.json persist',
      );
      assert.equal(
        taskEvents,
        0,
        'Retry persist must not re-emit task.changed for unchanged tasks',
      );
      resetCounters();
      await internal.syncTasksFromLiveRuntime(fakeHost);
      assert.equal(stateWrites, 0);
      assert.equal(taskEvents, 0);

      // Single-item mutations outside sync loops still persist immediately
      resetCounters();
      syncEngine.publishTask({
        id: 'single-task-direct',
        title: 'Direct Task',
        label: '正在处理中',
        state: 'running',
        updatedAt: new Date(baseTime + 700_000).toISOString(),
        sessionId: 'single-task-direct',
        artifacts: [{ id: 'art-1', title: 'Report' }],
      });
      assert.equal(
        stateWrites,
        1,
        'Single publishTask mutation must persist state.json immediately',
      );
      assert.equal(taskEvents, 1);

      resetCounters();
      syncEngine.publishTask({
        id: 'single-task-direct',
        title: 'Direct Task',
        label: '正在处理中',
        state: 'running',
        updatedAt: new Date(baseTime + 700_000).toISOString(),
        sessionId: 'single-task-direct',
        artifacts: [{ id: 'art-1', title: 'Report' }],
      });
      assert.equal(
        stateWrites,
        0,
        'Identical publishTask must skip state.json write',
      );
      assert.equal(
        taskEvents,
        0,
        'Identical publishTask must skip task.changed emission',
      );

      // Artifact extra-field mutation must not be masked by isTaskEqual
      resetCounters();
      syncEngine.publishTask({
        id: 'single-task-direct',
        title: 'Direct Task',
        label: '正在处理中',
        state: 'running',
        updatedAt: new Date(baseTime + 700_000).toISOString(),
        sessionId: 'single-task-direct',
        artifacts: [
          { id: 'art-1', title: 'Report', summary: 'Updated summary' } as {
            id: string;
            title: string;
          },
        ],
      });
      assert.equal(
        stateWrites,
        1,
        'Artifact extra-field change must trigger state.json write',
      );
      assert.equal(
        taskEvents,
        1,
        'Artifact extra-field change must emit task.changed',
      );

      resetCounters();
      await syncEngine.openMiniApp('sync-app-02');
      assert.ok(
        stateWrites >= 1,
        'openMiniApp must immediately persist state.json',
      );
      resetCounters();
      await syncEngine.stopMiniApp('sync-app-02');
      assert.equal(
        stateWrites,
        1,
        'stopMiniApp must immediately persist state.json',
      );

      pass(
        'Dirty-checked batched MiniApp/task sync and manifest mtime/size cache verified',
      );
    } finally {
      await syncEngine.close().catch(() => undefined);
    }

    // Event log compaction, backward chunk tail-reads, UTF-8 boundary safety, and tail repair
    const eventLogDir = path.join(dataDir, 'event-log-compaction-check');
    const maxRetained = 50;
    const totalEmitted = maxRetained * 2 + 30; // 130 > 2 * maxRetained
    const utf8Filler = '你好世界🚀TinyBunny边界测试'.repeat(80); // ~2.5 KiB per event -> >300 KiB total across 64 KiB chunks
    const eventLog1 = new CoreEventLog(eventLogDir, {
      maxRetainedEvents: maxRetained,
    });
    const eventLog1StartSeq = parseCursorSequence(eventLog1.currentCursor());
    for (let i = 1; i <= totalEmitted; i += 1) {
      eventLog1.emit({
        type: 'composer.draft.appended',
        conversationId: `conv-${i}`,
        text: `chunk-${i}-${utf8Filler}`,
      });
    }
    await eventLog1.flush();

    const compactedRaw = readFileSync(eventLog1.filePath, 'utf8');
    assert.ok(
      Buffer.byteLength(compactedRaw, 'utf8') > 128 * 1024,
      'Compacted UTF-8 fixture must exceed 128 KiB so backward tail read crosses multiple 64 KiB chunk boundaries',
    );
    const compactedLines = compactedRaw
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    assert.ok(
      compactedLines.length <= maxRetained,
      `Expected events.jsonl to compact to <= ${maxRetained} lines, got ${compactedLines.length}`,
    );
    assert.equal(
      readdirSync(eventLogDir).filter((name) => name.endsWith('.tmp')).length,
      0,
      'Compaction must not leave stale .tmp files behind',
    );

    // Same-epoch replay within eventLog1 must return exact retained window.
    const earliestResumable1 = formatCursor(
      eventLog1StartSeq + totalEmitted - maxRetained,
      eventLog1.currentEpoch,
    );
    const replayed1 = eventLog1.listAfter(earliestResumable1);
    assert.equal(replayed1.length, maxRetained);

    // Append trailing partial JSON corruption and verify reload repairs tail, rotates epoch, and advances seq by STARTUP_SEQ_MARGIN.
    appendFileSync(
      eventLog1.filePath,
      '{"cursor":"ev-999999","type":"notice.read"',
      'utf8',
    );
    const eventLog2 = new CoreEventLog(eventLogDir, {
      maxRetainedEvents: maxRetained,
    });
    assert.notEqual(
      eventLog2.currentEpoch,
      eventLog1.currentEpoch,
      'Reloaded CoreEventLog must generate a new instance epoch',
    );
    assert.equal(
      parseCursorSequence(eventLog2.currentCursor()),
      eventLog1StartSeq + totalEmitted + STARTUP_SEQ_MARGIN,
    );
    assert.throws(
      () => eventLog2.listAfter(earliestResumable1),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 409 &&
        err.code === 'CURSOR_RESYNC_REQUIRED',
      'Reloaded CoreEventLog must reject previous-epoch cursor with HTTP 409',
    );
    const repairedTailRaw = readFileSync(eventLog2.filePath, 'utf8');
    assert.ok(
      repairedTailRaw.endsWith('\n'),
      'Repaired events.jsonl must end with newline',
    );
    const repairedLines = repairedTailRaw.trim().split('\n');
    assert.equal(
      repairedLines.length,
      maxRetained,
      'Trailing partial JSON corruption must be truncated on reload',
    );
    const loadedRetained2 = eventLog2.getRetainedEvents();
    assert.equal(
      loadedRetained2.length,
      maxRetained,
      'Reloaded CoreEventLog must decode exact retained window into memory via backward 64 KiB tail reads',
    );
    for (let idx = 0; idx < loadedRetained2.length; idx += 1) {
      const expectedOrdinal = totalEmitted - maxRetained + 1 + idx;
      const expectedSeq = eventLog1StartSeq + expectedOrdinal;
      const ev = loadedRetained2[idx];
      assert.equal(
        ev?.cursor,
        formatCursor(expectedSeq, eventLog1.currentEpoch),
      );
      assert.equal(
        ev?.type === 'composer.draft.appended' ? ev.text : '',
        `chunk-${expectedOrdinal}-${utf8Filler}`,
        `Multibyte UTF-8 payload at seq ${expectedSeq} decoded by loadFromDisk across 64 KiB chunk boundaries must stay intact`,
      );
    }

    // Legacy oversized file exceeding 2 * maxRetainedEvents with missing trailing newline + corruption.
    const legacyDir = path.join(dataDir, 'event-log-legacy-compact');
    mkdirSync(legacyDir, { recursive: true });
    const legacyCount = maxRetained * 2 + 25;
    const legacyLines: string[] = [];
    for (let i = 1; i <= legacyCount; i += 1) {
      legacyLines.push(
        JSON.stringify({
          cursor: `ev-${i}`,
          at: '2026-01-01T00:00:00.000Z',
          type: 'composer.draft.appended',
          conversationId: `legacy-${i}`,
          text: `legacy-${i}-${utf8Filler}`,
        }),
      );
    }
    writeFileSync(
      path.join(legacyDir, 'events.jsonl'),
      `${legacyLines.join('\n')}\n{"cursor":"ev-broken"`,
      'utf8',
    );
    const legacyLog = new CoreEventLog(legacyDir, {
      maxRetainedEvents: maxRetained,
    });
    assert.equal(
      parseCursorSequence(legacyLog.currentCursor()),
      legacyCount + STARTUP_SEQ_MARGIN,
    );
    await legacyLog.flush();
    const legacyCompactedLines = readFileSync(legacyLog.filePath, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    assert.equal(
      legacyCompactedLines.length,
      maxRetained,
      `Legacy oversized events.jsonl must compact on startup to ${maxRetained} lines`,
    );
    const legacyReloaded = new CoreEventLog(legacyDir, {
      maxRetainedEvents: maxRetained,
    });
    assert.equal(
      parseCursorSequence(legacyReloaded.currentCursor()),
      legacyCount + STARTUP_SEQ_MARGIN,
    );
    assert.equal(
      legacyReloaded.getRetainedEvents().length,
      maxRetained,
      'Reloaded legacy CoreEventLog must retain exact compacted window in memory',
    );
    assert.throws(
      () => legacyReloaded.listAfter(`ev-${legacyCount - maxRetained}`),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 409 &&
        err.code === 'CURSOR_RESYNC_REQUIRED',
      'Legacy cursor format without epoch must return 409 CURSOR_RESYNC_REQUIRED',
    );

    // Uneven legacy file (many short early lines + large recent lines): must not underestimate line count and skip compaction.
    const unevenDir = path.join(dataDir, 'event-log-uneven-legacy');
    mkdirSync(unevenDir, { recursive: true });
    const unevenEarlyCount = maxRetained * 4; // 200 short lines (~90 B each)
    const unevenTotalCount = unevenEarlyCount + maxRetained; // 250 total > 100 watermark
    const unevenLines: string[] = [];
    for (let i = 1; i <= unevenEarlyCount; i += 1) {
      unevenLines.push(
        JSON.stringify({
          cursor: `ev-${i}`,
          at: '2026-01-01T00:00:00.000Z',
          type: 'notice.read',
          noticeId: `n-${i}`,
        }),
      );
    }
    const largeDeltaPayload = 'X'.repeat(4096);
    for (let i = unevenEarlyCount + 1; i <= unevenTotalCount; i += 1) {
      unevenLines.push(
        JSON.stringify({
          cursor: `ev-${i}`,
          at: '2026-01-01T00:00:00.000Z',
          type: 'composer.draft.appended',
          conversationId: `uneven-${i}`,
          text: largeDeltaPayload,
        }),
      );
    }
    writeFileSync(
      path.join(unevenDir, 'events.jsonl'),
      `${unevenLines.join('\n')}\n`,
      'utf8',
    );
    const unevenLog = new CoreEventLog(unevenDir, {
      maxRetainedEvents: maxRetained,
    });
    assert.equal(
      parseCursorSequence(unevenLog.currentCursor()),
      unevenTotalCount + STARTUP_SEQ_MARGIN,
    );
    await unevenLog.flush();
    const unevenCompactedLines = readFileSync(unevenLog.filePath, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    assert.equal(
      unevenCompactedLines.length,
      maxRetained,
      `Uneven legacy events.jsonl must compact on startup to ${maxRetained} lines`,
    );

    // Leading empty line (\n at byte 0) with readStart === 0 must be counted accurately toward persistedLineCount.
    const leadingEmptyDir = path.join(dataDir, 'event-log-leading-empty');
    mkdirSync(leadingEmptyDir, { recursive: true });
    const leadingEmptyContent =
      [
        '',
        JSON.stringify({
          cursor: 'ev-1',
          at: '2026-01-01T00:00:00.000Z',
          type: 'notice.read',
          noticeId: 'lead-1',
        }),
        JSON.stringify({
          cursor: 'ev-2',
          at: '2026-01-01T00:00:00.000Z',
          type: 'notice.read',
          noticeId: 'lead-2',
        }),
      ].join('\n') + '\n';
    writeFileSync(
      path.join(leadingEmptyDir, 'events.jsonl'),
      leadingEmptyContent,
      'utf8',
    );
    const leadingEmptyLog = new CoreEventLog(leadingEmptyDir, {
      maxRetainedEvents: 2,
    });
    // File has 3 lines (1 leading empty + 2 events); emitting 2 more reaches 5 > watermark (4) -> must compact to 2.
    leadingEmptyLog.emit({ type: 'notice.read', noticeId: 'lead-3' });
    leadingEmptyLog.emit({ type: 'notice.read', noticeId: 'lead-4' });
    await leadingEmptyLog.flush();
    const leadingEmptyLinesAfter = readFileSync(
      leadingEmptyLog.filePath,
      'utf8',
    )
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    assert.equal(
      leadingEmptyLinesAfter.length,
      2,
      'Leading empty line must be included in persistedLineCount so watermark compaction triggers on time',
    );

    // Transient appendFile failure must preserve failed batch + mid-flight emits, reject flush, and auto-retry once recovered.
    const appendFailDir = path.join(dataDir, 'event-log-append-retry');
    const appendFailLog = new CoreEventLog(appendFailDir, {
      maxRetainedEvents: maxRetained,
    });
    const appendStartCursor = appendFailLog.currentCursor();
    const appendStartSeq = parseCursorSequence(appendStartCursor);
    mkdirSync(appendFailLog.filePath, { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      appendFailLog.emit({ type: 'notice.read', noticeId: `retry-${i}` });
    }
    await assert.rejects(
      () => appendFailLog.flush(),
      'First flush during appendFile failure must reject',
    );
    appendFailLog.emit({ type: 'notice.read', noticeId: 'retry-6' });
    appendFailLog.emit({ type: 'notice.read', noticeId: 'retry-7' });
    await assert.rejects(
      () => appendFailLog.flush(),
      'Subsequent flush while appendFile still fails must reject instead of silently dropping events',
    );
    rmSync(appendFailLog.filePath, { recursive: true, force: true });
    // Wait for scheduled background retry (or verify flush succeeds) and confirm all 7 events survive.
    const retryDeadline = Date.now() + 2_000;
    while (Date.now() < retryDeadline) {
      if (existsSync(appendFailLog.filePath)) {
        const persisted = readFileSync(appendFailLog.filePath, 'utf8')
          .trim()
          .split('\n')
          .filter((line) => line.length > 0);
        if (persisted.length === 7) break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    await appendFailLog.flush();
    const persistedRetryLines = readFileSync(appendFailLog.filePath, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as CoreEvent);
    assert.equal(
      persistedRetryLines.length,
      7,
      'All 7 events (failed batch + mid-flight emits) must be persisted',
    );
    assert.deepEqual(
      persistedRetryLines.map((e) => e.cursor),
      [1, 2, 3, 4, 5, 6, 7].map((n) =>
        formatCursor(appendStartSeq + n, appendFailLog.currentEpoch),
      ),
    );
    const appendRecovered = new CoreEventLog(appendFailDir, {
      maxRetainedEvents: maxRetained,
    });
    assert.equal(
      parseCursorSequence(appendRecovered.currentCursor()),
      appendStartSeq + 7 + STARTUP_SEQ_MARGIN,
    );
    assert.deepEqual(
      appendRecovered.getRetainedEvents().map((e) => e.cursor),
      [1, 2, 3, 4, 5, 6, 7].map((n) =>
        formatCursor(appendStartSeq + n, appendFailLog.currentEpoch),
      ),
      'Reloaded CoreEventLog must decode all 7 recovered events in order from disk',
    );

    // Windows transient rename lock retry helper verification (EPERM / EBUSY / EACCES).
    let transientAttempts = 0;
    const transientCodes = ['EPERM', 'EBUSY', 'EACCES'] as const;
    await renameWithRetry('src.tmp', 'events.jsonl', 5, async () => {
      const code = transientCodes[transientAttempts];
      transientAttempts += 1;
      if (code) {
        const err = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      }
    });
    assert.equal(
      transientAttempts,
      4,
      'renameWithRetry must retry EPERM/EBUSY/EACCES until success',
    );

    let exhaustedAttempts = 0;
    await assert.rejects(
      () =>
        renameWithRetry('src.tmp', 'events.jsonl', 3, async () => {
          exhaustedAttempts += 1;
          const err = new Error(
            'simulated persistent EBUSY',
          ) as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }),
      { code: 'EBUSY' },
    );
    assert.equal(
      exhaustedAttempts,
      3,
      'renameWithRetry must stop after maxAttempts',
    );

    let nonRetryableAttempts = 0;
    await assert.rejects(
      () =>
        renameWithRetry('src.tmp', 'events.jsonl', 5, async () => {
          nonRetryableAttempts += 1;
          const err = new Error('simulated ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }),
      { code: 'ENOENT' },
    );
    assert.equal(
      nonRetryableAttempts,
      1,
      'renameWithRetry must not retry non-lock errors like ENOENT',
    );

    // Missing trailing newline repair on valid final line.
    const noNlDir = path.join(dataDir, 'event-log-no-trailing-nl');
    mkdirSync(noNlDir, { recursive: true });
    writeFileSync(
      path.join(noNlDir, 'events.jsonl'),
      JSON.stringify({
        cursor: 'ev-1',
        at: '2026-01-01T00:00:00.000Z',
        type: 'notice.read',
        noticeId: 'n-1',
      }),
      'utf8',
    );
    const noNlLog = new CoreEventLog(noNlDir, {
      maxRetainedEvents: maxRetained,
    });
    const noNlStartSeq = parseCursorSequence(noNlLog.currentCursor());
    assert.equal(noNlStartSeq, 1 + STARTUP_SEQ_MARGIN);
    noNlLog.emit({ type: 'notice.read', noticeId: 'n-2' });
    await noNlLog.flush();
    const noNlLines = readFileSync(noNlLog.filePath, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    assert.equal(
      noNlLines.length,
      2,
      'Missing trailing newline must be repaired before appending next event',
    );
    const noNlReloaded = new CoreEventLog(noNlDir, {
      maxRetainedEvents: maxRetained,
    });
    assert.equal(
      parseCursorSequence(noNlReloaded.currentCursor()),
      noNlStartSeq + 1 + STARTUP_SEQ_MARGIN,
    );
    pass(
      'CoreEventLog compaction, tail-only reads, multibyte UTF-8 chunk boundaries, and tail repair verified',
    );

    // 25. #39 & #42: Automatic per-turn/stopped/failed/crash-recovery archiving, sentinel stripping,
    //     unexecuted-draft exclusion, and HTTP /v1/history/query + /context + DELETE end-to-end.
    const w3HistDir = path.join(dataDir, 'w3-history-e2e');
    const w3WorkspaceDir = path.join(dataDir, 'w3-workspace-project');
    mkdirSync(w3WorkspaceDir, { recursive: true });
    const w3Server = await startCoreServer({
      dataDir: w3HistDir,
      runtimeMode: 'offline',
      offlineTurnDelayMs: 250,
      defaultWorkspaceDir: w3WorkspaceDir,
      writeIpcFile: false,
    });
    let w3Restarted: Awaited<ReturnType<typeof startCoreServer>> | undefined;
    try {
      // (a) Thinking & tool sentinels must never enter Pure History or search index.
      const sentinelAppended = await w3Server.engine.history.appendEntries([
        {
          id: 'w3-sentinel-mixed',
          at: '2026-04-04T08:00:00.000Z',
          source: { kind: 'bunny' },
          segmentId: 'seg-w3-s',
          role: 'assistant',
          phase: 'final',
          text: 'İstanbul <think>THINK_SENTINEL_NEVER_ARCHIVE</think>可见结论：审批 klarkxy/tiny-bunny #42 已通过</think><tool_call>TOOL_SENTINEL_NEVER_ARCHIVE</tool_call></tool_call>',
          artifacts: [{ id: 'art-w3-1', title: '跨终端发布清单' }],
          projectId: 'proj-w3-a',
        },
        {
          id: 'w3-sentinel-only',
          at: '2026-04-04T08:00:01.000Z',
          source: { kind: 'bunny' },
          segmentId: 'seg-w3-s',
          role: 'assistant',
          phase: 'final',
          text: '<thinking>ONLY_THINKING_SENTINEL</thinking><tool_result>RAW_TOOL_OUTPUT_SENTINEL</tool_result>',
          artifacts: [],
        },
      ]);
      assert.equal(
        sentinelAppended.length,
        1,
        'Purely thinking/tool entry must be dropped completely',
      );
      assert.equal(
        sentinelAppended[0]?.text,
        'İstanbul 可见结论：审批 klarkxy/tiny-bunny #42 已通过',
        'Forbidden thinking/tool XML blocks and stray closing tags must be stripped without Unicode index drift',
      );
      const sentinelSearch = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=THINK_SENTINEL_NEVER_ARCHIVE',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        sentinelSearch.totalMatched,
        0,
        'Thinking sentinel must never be searchable',
      );
      const toolSentinelSearch = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=TOOL_SENTINEL_NEVER_ARCHIVE',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        toolSentinelSearch.totalMatched,
        0,
        'Tool sentinel must never be searchable',
      );
      const rawDiskAfterSentinel = readFileSync(
        w3Server.engine.history.filePath,
        'utf8',
      );
      assert.ok(!rawDiskAfterSentinel.includes('THINK_SENTINEL_NEVER_ARCHIVE'));
      assert.ok(!rawDiskAfterSentinel.includes('TOOL_SENTINEL_NEVER_ARCHIVE'));
      assert.ok(!rawDiskAfterSentinel.includes('ONLY_THINKING_SENTINEL'));
      assert.ok(!rawDiskAfterSentinel.includes('RAW_TOOL_OUTPUT_SENTINEL'));

      // (a2) Crossed forbidden tags, quoted `/>` attributes, artifact title sanitization, and
      //      user-mode literal tag preservation (`0dce8435dc72`, `e46868a37370`, `a13a71c7f010`, `836e39bd00df`).
      const advancedSanitized = await w3Server.engine.history.appendEntries([
        {
          id: 'w3-crossed-quoted',
          at: '2026-04-04T07:59:10.000Z',
          source: { kind: 'bunny' },
          segmentId: 'seg-w3-s',
          role: 'assistant',
          phase: 'final',
          text: '<think>A<tool_call path="a/>b">CROSSED_TOOL_SECRET</think>STILL_SECRET</tool_call><tool_call path=foo/>UNQUOTED_SLASH_SECRET</tool_call>VISIBLE_CROSSED_OK<thi<think/>nk>SPLICED_SECRET',
          artifacts: [
            {
              id: 'art-clean-1',
              title: '<think>HIDDEN_ART_THINK</think>清洗后成果标题',
            },
            {
              id: 'art-drop-only-xml',
              title: '<tool_call>ONLY_XML_ART</tool_call>',
            },
            { id: '<bad-art-id>', title: '非法ID应丢弃' },
          ],
        },
        {
          id: 'w3-user-literal-tag',
          at: '2026-04-04T07:59:11.000Z',
          source: { kind: 'bunny' },
          segmentId: 'seg-w3-s',
          role: 'user',
          text: '<system-reminder>SYS_HIDE</system-reminder>讨论未闭合 <think> 标签和 `<tool_call>` 语法后半段保留\n  ~~~\n  <system-reminder>CODE_EXAMPLE_KEPT\n  ~~~\n尾部原话保留',
          artifacts: [],
        },
      ]);
      assert.equal(advancedSanitized.length, 2);
      assert.equal(advancedSanitized[0]?.text, 'VISIBLE_CROSSED_OK');
      assert.deepEqual(advancedSanitized[0]?.artifacts, [
        { id: 'art-clean-1', title: '清洗后成果标题' },
      ]);
      assert.equal(
        advancedSanitized[1]?.text,
        '讨论未闭合 <think> 标签和 `<tool_call>` 语法后半段保留\n  ~~~\n  <system-reminder>CODE_EXAMPLE_KEPT\n  ~~~\n尾部原话保留',
        'User prose discussing literal <think>, inline `<tool_call>`, or indented ~~~ fenced code blocks must be preserved while stripping external internal control XML',
      );
      const rawDiskAfterAdvanced = readFileSync(
        w3Server.engine.history.filePath,
        'utf8',
      );
      assert.ok(!rawDiskAfterAdvanced.includes('CROSSED_TOOL_SECRET'));
      assert.ok(!rawDiskAfterAdvanced.includes('STILL_SECRET'));
      assert.ok(!rawDiskAfterAdvanced.includes('UNQUOTED_SLASH_SECRET'));
      assert.ok(!rawDiskAfterAdvanced.includes('SPLICED_SECRET'));
      assert.ok(!rawDiskAfterAdvanced.includes('HIDDEN_ART_THINK'));
      assert.ok(!rawDiskAfterAdvanced.includes('ONLY_XML_ART'));
      assert.ok(!rawDiskAfterAdvanced.includes('SYS_HIDE'));
      // Remove synthetic fixture entries before artifactOnly count assertions below.
      await w3Server.engine.deleteHistoryEntry('w3-crossed-quoted');
      await w3Server.engine.deleteHistoryEntry('w3-user-literal-tag');

      // (b) Completed Bunny & MiniApp turns archive immediately WITHOUT manual turn-over,
      //     and unexecuted MiniApp drafts are NEVER archived.
      w3Server.engine.miniAppGateway.restoreDraft(
        'notes',
        'UNEXECUTED_DRAFT_NEVER_ARCHIVE',
      );
      const bunnyTurnRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: JSON.stringify({
          requestId: 'w3-bunny-auto-1',
          deliveryMode: 'send',
          text: '请确认跨终端审批状态 klarkxy/tiny-bunny #42',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(bunnyTurnRes.status, 200);
      const miniAppTurnRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: JSON.stringify({
          requestId: 'w3-miniapp-auto-1',
          deliveryMode: 'send',
          text: '请整理 MiniApp 随手写版本说明',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(miniAppTurnRes.status, 200);
      await w3Server.engine.waitForIdle();

      const autoArchivedBunny = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path:
            '/v1/history/query?q=' +
            encodeURIComponent('跨终端 审批 #42') +
            '&scope=bunny',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.ok(
        autoArchivedBunny.items.some(
          (e) => e.role === 'user' && e.entryKind === 'user' && e.projectId,
        ),
        'Bunny turn must be auto-archived immediately after completion without manual turn-over',
      );
      assert.ok(
        autoArchivedBunny.items.some(
          (e) => e.role === 'assistant' && e.phase === 'final',
        ),
        'Bunny final reply must be auto-archived immediately after completion',
      );
      const autoArchivedMiniApp = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path:
            '/v1/history/query?scope=miniapp&appId=notes&q=' +
            encodeURIComponent('随手写版本说明'),
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        autoArchivedMiniApp.items.filter((e) => e.role === 'user').length,
        1,
        'MiniApp turn must be auto-archived without manual turn-over',
      );
      const draftSearch = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=UNEXECUTED_DRAFT_NEVER_ARCHIVE',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        draftSearch.totalMatched,
        0,
        'Unexecuted MiniApp draft must never be archived',
      );

      // (b2) Pinned segment projectId stays stable even if an unrelated folder is granted mid-segment,
      //      and MiniApp Pure History uses public sessionId (never exposing hidden runtime session IDs).
      const initialBunnyProjectId = autoArchivedBunny.items.find(
        (e) => e.role === 'user',
      )?.projectId;
      assert.ok(
        initialBunnyProjectId,
        'Bunny segment with defaultWorkspaceDir must pin a projectId',
      );
      const unrelatedFolderDir = path.join(
        w3HistDir,
        'unrelated-granted-folder',
      );
      mkdirSync(unrelatedFolderDir, { recursive: true });
      const grantUnrelatedRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/folders/grants',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: JSON.stringify({
          folder: {
            id: 'f-unrelated-w3',
            name: 'UnrelatedFolder',
            kind: 'folder',
          },
          path: unrelatedFolderDir,
          access: 'read',
        }),
      });
      assert.equal(grantUnrelatedRes.status, 200);
      const afterGrantTurnRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: JSON.stringify({
          requestId: 'w3-bunny-pinned-proj-2',
          deliveryMode: 'send',
          text: 'W3_PINNED_PROJECT_STAYS_STABLE_AFTER_GRANT',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(afterGrantTurnRes.status, 200);
      await w3Server.engine.waitForIdle();
      const pinnedAfterGrant = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_PINNED_PROJECT_STAYS_STABLE_AFTER_GRANT&role=user',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        pinnedAfterGrant.items[0]?.projectId,
        initialBunnyProjectId,
        'Granting an unrelated folder mid-segment must not split the active segment across projectIds',
      );
      assert.equal(
        autoArchivedMiniApp.items[0]?.sessionId,
        w3Server.engine.getMiniAppDetail('notes').sessionId,
        'MiniApp Pure History must record the public detail sessionId (never hidden runtime IDs)',
      );

      // (c) Stopped/aborted turn without final reply archives user prompt + terminationReason:'aborted'.
      const slowAbortSend = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: JSON.stringify({
          requestId: 'w3-bunny-abort-1',
          deliveryMode: 'send',
          text: 'W3_ABORTED_TURN_PROMPT',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(slowAbortSend.status, 200);
      const stopRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/stop',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: '{}',
      });
      assert.equal(stopRes.status, 204);
      await w3Server.engine.waitForIdle();

      const abortedQuery = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?entryKind=termination&terminationReason=aborted',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        abortedQuery.items.length,
        1,
        'Explicitly stopped turn must record a termination history entry with terminationReason=aborted',
      );
      const abortedUserQuery = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_ABORTED_TURN_PROMPT&role=user',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        abortedUserQuery.items.length,
        1,
        'Aborted turn must preserve the original user prompt in Pure History',
      );

      // (d) Manual turn-over afterward must produce ZERO duplicate entries.
      const totalBeforeTurnOver = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=&limit=500',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>().totalMatched;
      const w3TurnOver = await confirmConversationTurnOver({
        port: w3Server.port,
        token: w3Server.ownerToken,
        conversationId: 'bunny',
      });
      assert.equal(w3TurnOver.status, 'turned-over');
      const totalAfterTurnOver = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=&limit=500',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>().totalMatched;
      assert.equal(
        totalAfterTurnOver,
        totalBeforeTurnOver,
        'Manual turn-over after automatic per-turn archiving must never duplicate archived entries',
      );

      // (e) HTTP pagination, validation guards (400), /context locate (200 & 404), and DELETE consistency.
      const page1 = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?limit=2',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(page1.items.length, 2);
      assert.equal(page1.hasMore, true);
      assert.ok(page1.nextCursor);
      if (!page1.nextCursor) {
        throw new Error('Expected page1.nextCursor to be defined');
      }
      const page2 = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: `/v1/history/query?limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.ok(page2.items.length >= 1);
      assert.ok(
        !page2.items.some((item) =>
          page1.items.some((p1) => p1.id === item.id),
        ),
        'Cursor pagination page 2 must not repeat page 1 items',
      );

      const badCursorRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'GET',
        path: '/v1/history/query?cursor=not-valid-cursor!!!',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
      });
      assert.equal(
        badCursorRes.status,
        400,
        'Malformed history cursor must return 400',
      );

      const badScopeRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'GET',
        path: '/v1/history/query?scope=unknown-scope',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
      });
      assert.equal(
        badScopeRes.status,
        400,
        'Unknown history scope must return 400',
      );

      const badRolledDateRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'GET',
        path:
          '/v1/history/query?since=' +
          encodeURIComponent('2026-02-30T00:00:00Z'),
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
      });
      assert.equal(
        badRolledDateRes.status,
        400,
        'Rolled calendar date must be rejected with 400',
      );

      const badNoTzDateRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'GET',
        path: '/v1/history/query?until=' + encodeURIComponent('2026-04-04'),
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
      });
      assert.equal(
        badNoTzDateRes.status,
        400,
        'Timezone-less timestamp must be rejected with 400',
      );

      // Add a second MiniApp (`other-notes`) sharing the same keyword so `source=miniapp:notes`
      // genuinely proves appId discrimination, plus a positive `source=bunny` check.
      const otherMiniAppTurnRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Aother-notes/messages',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: JSON.stringify({
          requestId: 'w3-other-miniapp-src-1',
          deliveryMode: 'send',
          text: '请整理 MiniApp 随手写版本说明（另一个小程序）',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(otherMiniAppTurnRes.status, 200);
      await w3Server.engine.waitForIdle();

      const sourceNotesQuery = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path:
            '/v1/history/query?source=' +
            encodeURIComponent('miniapp:notes') +
            '&q=' +
            encodeURIComponent('随手写版本说明'),
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        sourceNotesQuery.items.length,
        2,
        'source=miniapp:notes must return both user prompt and final reply exclusively from notes',
      );
      assert.ok(
        sourceNotesQuery.items.every(
          (e) => e.source.kind === 'miniapp' && e.source.appId === 'notes',
        ),
        'source=miniapp:notes must exclude other MiniApps matching the same keyword',
      );
      const sourceBunnyQuery = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path:
            '/v1/history/query?source=bunny&q=' +
            encodeURIComponent('跨终端 审批 #42'),
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.ok(
        sourceBunnyQuery.items.length >= 1 &&
          sourceBunnyQuery.items.every((e) => e.source.kind === 'bunny'),
        'source=bunny must return Bunny entries while excluding MiniApp entries',
      );
      const sourceConflictQuery = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?source=bunny&scope=miniapp',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        sourceConflictQuery.totalMatched,
        0,
        'Conflicting source=bunny & scope=miniapp must intersect to empty set',
      );
      const badSourceRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'GET',
        path: '/v1/history/query?source=invalid',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
      });
      assert.equal(
        badSourceRes.status,
        400,
        'Invalid source parameter must return 400',
      );

      const artifactOnly = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?hasArtifacts=true',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.deepEqual(
        artifactOnly.items.map((e) => e.id),
        ['w3-sentinel-mixed'],
        'hasArtifacts=true must return only entries with artifact refs',
      );

      const firstAbortedUser = abortedUserQuery.items[0];
      if (!firstAbortedUser) {
        throw new Error('Expected abortedUserQuery to contain an item');
      }
      const locatedRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'GET',
        path: `/v1/history/entries/${encodeURIComponent(firstAbortedUser.id)}/context?radius=2`,
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
      });
      assert.equal(locatedRes.status, 200);
      const locatedCtx = locatedRes.json<HistoryEntryContext>();
      assert.equal(locatedCtx.location.source.kind, 'bunny');
      assert.ok(
        locatedCtx.after.some((e) => e.terminationReason === 'aborted'),
        'Context around aborted prompt must include the sibling termination entry',
      );

      const missingCtxRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'GET',
        path: '/v1/history/entries/non-existent-entry-id/context',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
      });
      assert.equal(missingCtxRes.status, 404);

      const deleteRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'DELETE',
        path: '/v1/history/entries/w3-sentinel-mixed',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
      });
      assert.equal(deleteRes.status, 200);
      assert.equal(deleteRes.json<{ deleted: number }>().deleted, 1);
      const afterDeleteQuery = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?hasArtifacts=true',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        afterDeleteQuery.totalMatched,
        0,
        'Deleted history entry must vanish from HTTP query immediately',
      );

      // (e2) P1 regression: deleting an auto-archived ACTIVE-SEGMENT entry must NEVER resurrect on
      //      next turn in the same segment, manual turn-over, shutdown, or restart!
      const activeDelSend = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: JSON.stringify({
          requestId: 'w3-active-delete-1',
          deliveryMode: 'send',
          text: 'W3_DELETE_ACTIVE_SEGMENT_NO_RESURRECT',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(activeDelSend.status, 200);
      await w3Server.engine.waitForIdle();
      const activeToDelete = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_DELETE_ACTIVE_SEGMENT_NO_RESURRECT&role=user',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(activeToDelete.items.length, 1);
      const firstActiveToDelete = activeToDelete.items[0];
      if (!firstActiveToDelete) {
        throw new Error('Expected activeToDelete to contain an item');
      }
      const deletedActiveEntryId = firstActiveToDelete.id;
      const deleteActiveRes = await rawHttpRequest({
        port: w3Server.port,
        method: 'DELETE',
        path: `/v1/history/entries/${encodeURIComponent(deletedActiveEntryId)}`,
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
      });
      assert.equal(deleteActiveRes.status, 200);
      assert.equal(deleteActiveRes.json<{ deleted: number }>().deleted, 1);

      // Follow-up turn in the SAME active segment + manual turn-over must NOT resurrect the deleted entry.
      const followUpSameSeg = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: JSON.stringify({
          requestId: 'w3-active-delete-followup-1',
          deliveryMode: 'send',
          text: 'W3_SAME_SEGMENT_FOLLOWUP_TURN',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(followUpSameSeg.status, 200);
      await w3Server.engine.waitForIdle();
      const stillGoneSameSeg = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_DELETE_ACTIVE_SEGMENT_NO_RESURRECT&role=user',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        stillGoneSameSeg.totalMatched,
        0,
        'Deleted active-segment entry must NOT resurrect after a subsequent turn in the same segment',
      );
      const turnOverAfterActiveDelete = await confirmConversationTurnOver({
        port: w3Server.port,
        token: w3Server.ownerToken,
        conversationId: 'bunny',
      });
      assert.equal(turnOverAfterActiveDelete.status, 'turned-over');
      const stillGoneAfterTurnOver = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_DELETE_ACTIVE_SEGMENT_NO_RESURRECT&role=user',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        stillGoneAfterTurnOver.totalMatched,
        0,
        'Deleted active-segment entry must NOT resurrect on manual turn-over',
      );

      // (f) Real pre-close disk-write failure retry (on a non-reconstructable termination entry)
      //     + durable `pendingHistoryEntries` crash durability + active-segment crash-recovery backfill.
      const histFilePath = w3Server.engine.history.filePath;
      const histBackup = readFileSync(histFilePath, 'utf8');
      rmSync(histFilePath, { force: true });
      mkdirSync(histFilePath, { recursive: true });
      try {
        const failDiskSend = await rawHttpRequest({
          port: w3Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
          body: JSON.stringify({
            requestId: 'w3-disk-fail-retry-1',
            deliveryMode: 'send',
            text: 'W3_DISK_RETRY_RECOVERED',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(failDiskSend.status, 200);
        // Stop mid-turn while disk write fails so a non-reconstructable termination entry enters pendingHistoryEntries!
        const failDiskStop = await rawHttpRequest({
          port: w3Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/stop',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
          body: '{}',
        });
        assert.equal(failDiskStop.status, 204);
        await w3Server.engine.waitForIdle();
        const stagedOnDisk = JSON.parse(
          readFileSync(path.join(w3HistDir, 'state.json'), 'utf8'),
        ) as {
          pendingHistoryEntries?: Array<{
            terminationReason?: string;
            text?: string;
          }>;
        };
        assert.ok(
          (stagedOnDisk.pendingHistoryEntries ?? []).some(
            (e) => e.terminationReason === 'aborted',
          ),
          'Failed termination entry must be durably staged in state.json pendingHistoryEntries',
        );
      } finally {
        rmSync(histFilePath, { recursive: true, force: true });
        writeFileSync(histFilePath, histBackup, 'utf8');
      }

      // Trigger an archive in ANOTHER conversation (miniapp:notes) BEFORE close()/turn-over
      // to genuinely exercise the retry buffer rather than shutdown/startup segment backfill!
      const triggerRetrySend = await rawHttpRequest({
        port: w3Server.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Anotes/messages',
        headers: authHeaders(w3Server.ownerToken, w3Server.port),
        body: JSON.stringify({
          requestId: 'w3-trigger-retry-other-conv-1',
          deliveryMode: 'send',
          text: 'W3_OTHER_CONV_TRIGGERS_RETRY',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(triggerRetrySend.status, 200);
      await w3Server.engine.waitForIdle();

      const retryRecoveredBeforeClose = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_DISK_RETRY_RECOVERED&role=user',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        retryRecoveredBeforeClose.items.length,
        1,
        'Transient disk failure must retry and commit BEFORE close() or turn-over',
      );
      const firstRetryRecovered = retryRecoveredBeforeClose.items[0];
      if (!firstRetryRecovered) {
        throw new Error(
          'Expected retryRecoveredBeforeClose to contain an item',
        );
      }
      const retryCtxBeforeClose = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: `/v1/history/entries/${encodeURIComponent(firstRetryRecovered.id)}/context?radius=2`,
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistoryEntryContext>();
      assert.ok(
        retryCtxBeforeClose.after.some(
          (e) => e.terminationReason === 'aborted',
        ),
        'Retried aborted termination entry must be recovered BEFORE close() or turn-over',
      );

      // (g) Same-timestamp cursor stability across delete + restart (`e9799e68fe08`).
      const sameTs = '2026-04-04T09:30:00.000Z';
      await w3Server.engine.history.appendEntries([
        {
          id: 'w3-samets-a',
          at: sameTs,
          source: { kind: 'bunny' },
          segmentId: 'seg-samets',
          role: 'user',
          text: 'SAMETS_TOKEN_A',
          artifacts: [],
        },
        {
          id: 'w3-samets-b',
          at: sameTs,
          source: { kind: 'bunny' },
          segmentId: 'seg-samets',
          role: 'user',
          text: 'SAMETS_TOKEN_B',
          artifacts: [],
        },
        {
          id: 'w3-samets-c',
          at: sameTs,
          source: { kind: 'bunny' },
          segmentId: 'seg-samets',
          role: 'user',
          text: 'SAMETS_TOKEN_C',
          artifacts: [],
        },
      ]);
      const sameTsPage1 = (
        await rawHttpRequest({
          port: w3Server.port,
          method: 'GET',
          path: '/v1/history/query?q=SAMETS_TOKEN&limit=2',
          headers: authHeaders(w3Server.ownerToken, w3Server.port),
        })
      ).json<HistorySearchPage>();
      assert.deepEqual(
        sameTsPage1.items.map((i) => i.id),
        ['w3-samets-c', 'w3-samets-b'],
      );
      const sameTsCursor = sameTsPage1.nextCursor;
      assert.ok(sameTsCursor);
      if (!sameTsCursor) {
        throw new Error('Expected sameTsPage1.nextCursor to be defined');
      }
      await w3Server.engine.deleteHistoryEntry('w3-samets-b');
      await w3Server.engine.deleteHistoryEntry('w3-samets-a');

      await w3Server.close();

      // Inject an unarchived persisted message AND a staged pendingHistoryEntry into state.json
      // to simulate pre-archive crash, then restart Core and verify BOTH recover once!
      const rawW3State = JSON.parse(
        readFileSync(path.join(w3HistDir, 'state.json'), 'utf8'),
      ) as {
        bunny: { segmentId: string; messages: Array<Record<string, unknown>> };
        pendingHistoryEntries?: Array<Record<string, unknown>>;
      };
      rawW3State.bunny.messages.push({
        id: 'msg-u-crash-backfill-1',
        at: '2026-04-04T09:00:00.000Z',
        kind: 'user',
        text: 'W3_CRASH_BACKFILL_RECOVERED',
        attachments: [],
        folders: [],
      });
      rawW3State.pendingHistoryEntries = [
        ...(rawW3State.pendingHistoryEntries ?? []),
        {
          id: 'hist-crash-pending-term-1',
          at: '2026-04-04T09:00:01.000Z',
          source: { kind: 'bunny' },
          segmentId: rawW3State.bunny.segmentId,
          role: 'assistant',
          phase: 'final',
          entryKind: 'termination',
          terminationReason: 'interrupted',
          text: 'W3_CRASH_PENDING_TERM_REPLAYED',
          artifacts: [],
        },
      ];
      writeFileSync(
        path.join(w3HistDir, 'state.json'),
        `${JSON.stringify(rawW3State, null, 2)}\n`,
        'utf8',
      );

      w3Restarted = await startCoreServer({
        dataDir: w3HistDir,
        runtimeMode: 'offline',
        defaultWorkspaceDir: w3WorkspaceDir,
        writeIpcFile: false,
      });
      await w3Restarted.engine.waitForIdle();
      const sameTsPage2AfterRestart = (
        await rawHttpRequest({
          port: w3Restarted.port,
          method: 'GET',
          path: `/v1/history/query?q=SAMETS_TOKEN&limit=2&cursor=${encodeURIComponent(sameTsCursor)}`,
          headers: authHeaders(w3Restarted.ownerToken, w3Restarted.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        sameTsPage2AfterRestart.items.length,
        0,
        'Same-timestamp cursor after deleting cursor item and restarting Core must not repeat already-returned items',
      );
      const pendingTermReplayed = (
        await rawHttpRequest({
          port: w3Restarted.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_CRASH_PENDING_TERM_REPLAYED&entryKind=termination&terminationReason=interrupted',
          headers: authHeaders(w3Restarted.ownerToken, w3Restarted.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        pendingTermReplayed.items.length,
        1,
        'Durably staged pendingHistoryEntries termination record must replay on startup with terminationReason intact',
      );
      const retryRecovered = (
        await rawHttpRequest({
          port: w3Restarted.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_DISK_RETRY_RECOVERED&role=user',
          headers: authHeaders(w3Restarted.ownerToken, w3Restarted.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        retryRecovered.items.length,
        1,
        'Transient disk archive failure must retry and survive restart without loss or duplication',
      );
      const crashBackfilled = (
        await rawHttpRequest({
          port: w3Restarted.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_CRASH_BACKFILL_RECOVERED&role=user',
          headers: authHeaders(w3Restarted.ownerToken, w3Restarted.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        crashBackfilled.items.length,
        1,
        'Unarchived active-segment messages persisted in state.json must backfill automatically on startup',
      );
      const deletedStillGone = (
        await rawHttpRequest({
          port: w3Restarted.port,
          method: 'GET',
          path: '/v1/history/query?hasArtifacts=true',
          headers: authHeaders(w3Restarted.ownerToken, w3Restarted.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        deletedStillGone.totalMatched,
        0,
        'Deleted entry must remain absent after Core restart',
      );
      const deletedActiveStillGone = (
        await rawHttpRequest({
          port: w3Restarted.port,
          method: 'GET',
          path: '/v1/history/query?q=W3_DELETE_ACTIVE_SEGMENT_NO_RESURRECT&role=user',
          headers: authHeaders(w3Restarted.ownerToken, w3Restarted.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        deletedActiveStillGone.totalMatched,
        0,
        'Deleted active-segment entry must remain absent after Core shutdown & restart',
      );

      // (h) Genuine no-defaultWorkspaceDir segment projectId pinning regression (`f39283207bb8` & `8a1d04ce607a`):
      //     1. Segment starting in isolated default workspace pins `null` -> granting a folder mid-segment
      //        must NOT hijack that segment into the newly granted project.
      //     2. After turn-over, the new segment pins `f-proj-a` -> revoking `f-proj-a` and granting `f-proj-b`
      //        mid-segment must keep `f-proj-a` pinned for the entire segment.
      const pinTestDir = path.join(dataDir, 'w3-pin-project-check');
      const projADir = path.join(pinTestDir, 'proj-a');
      const projBDir = path.join(pinTestDir, 'proj-b');
      mkdirSync(projADir, { recursive: true });
      mkdirSync(projBDir, { recursive: true });
      const pinServer = await startCoreServer({
        dataDir: pinTestDir,
        runtimeMode: 'offline',
        writeIpcFile: false,
      });
      try {
        // Segment 1: isolated default workspace (no grants, no defaultWorkspaceDir) -> projectId === undefined
        const isoTurn1 = await rawHttpRequest({
          port: pinServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(pinServer.ownerToken, pinServer.port),
          body: JSON.stringify({
            requestId: 'pin-iso-1',
            deliveryMode: 'send',
            text: 'PIN_ISO_TURN_1',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(isoTurn1.status, 200);
        await pinServer.engine.waitForIdle();
        // Grant proj-a MID-SEGMENT while segment 1 is still active -> segment 1 stays pinned to isolated workspace!
        const grantARes = await rawHttpRequest({
          port: pinServer.port,
          method: 'POST',
          path: '/v1/folders/grants',
          headers: authHeaders(pinServer.ownerToken, pinServer.port),
          body: JSON.stringify({
            folder: { id: 'f-proj-a', name: 'ProjA', kind: 'repository' },
            path: projADir,
            access: 'read-write',
          }),
        });
        assert.equal(grantARes.status, 200);
        const isoTurn2 = await rawHttpRequest({
          port: pinServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(pinServer.ownerToken, pinServer.port),
          body: JSON.stringify({
            requestId: 'pin-iso-2',
            deliveryMode: 'send',
            text: 'PIN_ISO_TURN_2_MUST_STAY_UNATTACHED',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(isoTurn2.status, 200);
        await pinServer.engine.waitForIdle();
        const isoTurn2Hist = (
          await rawHttpRequest({
            port: pinServer.port,
            method: 'GET',
            path: '/v1/history/query?q=PIN_ISO_TURN_2_MUST_STAY_UNATTACHED&role=user',
            headers: authHeaders(pinServer.ownerToken, pinServer.port),
          })
        ).json<HistorySearchPage>();
        assert.equal(
          isoTurn2Hist.items.length,
          1,
          'Isolated workspace turn must be archived and queryable',
        );
        assert.equal(
          isoTurn2Hist.items[0]?.projectId,
          undefined,
          'Segment pinned to isolated default workspace must NOT be hijacked by a later folder grant',
        );

        // Turn over -> Segment 2 starts with f-proj-a granted -> pins f-proj-a!
        const pinTurnOver = await confirmConversationTurnOver({
          port: pinServer.port,
          token: pinServer.ownerToken,
          conversationId: 'bunny',
        });
        assert.equal(pinTurnOver.status, 'turned-over');
        assert.equal(
          pinServer.engine.getSnapshot().state.bunny.projectId,
          'f-proj-a',
          'Snapshot must expose the active workspace projectId after turn-over',
        );
        const seg2Turn1 = await rawHttpRequest({
          port: pinServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(pinServer.ownerToken, pinServer.port),
          body: JSON.stringify({
            requestId: 'pin-seg2-1',
            deliveryMode: 'send',
            text: 'PIN_SEG2_TURN_1_PROJA',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(seg2Turn1.status, 200);
        await pinServer.engine.waitForIdle();
        // Revoke f-proj-a and grant f-proj-b mid-segment -> Segment 2 MUST stay pinned to f-proj-a!
        await rawHttpRequest({
          port: pinServer.port,
          method: 'DELETE',
          path: '/v1/folders/grants/f-proj-a',
          headers: authHeaders(pinServer.ownerToken, pinServer.port),
        });
        await rawHttpRequest({
          port: pinServer.port,
          method: 'POST',
          path: '/v1/folders/grants',
          headers: authHeaders(pinServer.ownerToken, pinServer.port),
          body: JSON.stringify({
            folder: { id: 'f-proj-b', name: 'ProjB', kind: 'repository' },
            path: projBDir,
            access: 'read-write',
          }),
        });
        assert.equal(
          pinServer.engine.getSnapshot().state.bunny.projectId,
          'f-proj-a',
          'Snapshot must continue exposing the pinned segment projectId even after folder grants change',
        );
        const seg2Turn2 = await rawHttpRequest({
          port: pinServer.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(pinServer.ownerToken, pinServer.port),
          body: JSON.stringify({
            requestId: 'pin-seg2-2',
            deliveryMode: 'send',
            text: 'PIN_SEG2_TURN_2_STAYS_PROJA',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(seg2Turn2.status, 200);
        await pinServer.engine.waitForIdle();
        const seg2Turn2Hist = (
          await rawHttpRequest({
            port: pinServer.port,
            method: 'GET',
            path: '/v1/history/query?q=PIN_SEG2_TURN_2_STAYS_PROJA&role=user',
            headers: authHeaders(pinServer.ownerToken, pinServer.port),
          })
        ).json<HistorySearchPage>();
        assert.equal(
          seg2Turn2Hist.items.length,
          1,
          'Pinned f-proj-a turn must be archived and queryable',
        );
        assert.equal(
          seg2Turn2Hist.items[0]?.projectId,
          'f-proj-a',
          'Revoking first folder and granting another mid-segment must keep the segment pinned to f-proj-a',
        );

        // Verify `__default__` project filter isolates unattached default-workspace entries from granted projects.
        const defaultOnlyHist = (
          await rawHttpRequest({
            port: pinServer.port,
            method: 'GET',
            path: '/v1/history/query?projectId=__default__',
            headers: authHeaders(pinServer.ownerToken, pinServer.port),
          })
        ).json<HistorySearchPage>();
        assert.ok(
          defaultOnlyHist.items.some((e) =>
            e.text.includes('PIN_ISO_TURN_2_MUST_STAY_UNATTACHED'),
          ),
          'projectId=__default__ must return isolated default-workspace entries',
        );
        assert.ok(
          defaultOnlyHist.items.every((e) => e.projectId === undefined),
          'projectId=__default__ must strictly exclude granted-project entries',
        );
      } finally {
        await pinServer.close().catch(() => undefined);
      }

      pass(
        'W3 Pure History auto-archiving (turns/aborts/retry/crash-backfill, sentinel stripping) & HTTP /v1/history/query/context/delete (#39, #42) verified',
      );
    } finally {
      await w3Server.close().catch(() => undefined);
      await w3Restarted?.close().catch(() => undefined);
    }

    return {
      passed: true,
      dataDir,
      checks,
    };
  } finally {
    await server1.close().catch(() => undefined);
    await server2?.close().catch(() => undefined);
    if (autoTemp && !options.keepDataDir) {
      try {
        rmSync(dataDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // Best-effort cleanup on Windows when SQLite/logger handles settle asynchronously.
      }
    }
  }
}

function parseVerifyArgs(argv: readonly string[]): {
  dataDir?: string;
  keepDataDir: boolean;
} {
  let dataDir: string | undefined;
  let keepDataDir = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      dataDir = argv[++i];
    } else if (arg?.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--keep-data-dir') {
      keepDataDir = true;
    }
  }
  return { dataDir, keepDataDir };
}

const parsed = parseVerifyArgs(process.argv.slice(2));
runM1ServerVerify(parsed)
  .then((report) => {
    console.log(
      `\n[tiny-bunny] M1 Core server verification PASSED (${report.checks.length} check groups).`,
    );
    process.exit(0);
  })
  .catch((error) => {
    console.error('\n[tiny-bunny] M1 Core server verification FAILED:', error);
    process.exit(1);
  });
