import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';

import type { CoreSnapshot } from '@tiny-bunny/core-contract';
import type {
  CoreEvent,
  DetailState,
  HistoryEntry,
  Settings,
} from '@tiny-bunny/shared-contract';
import { PermissionReply as RuntimePermissionReply } from '@mavis/protocol/local';

import { resolveIsolatedDataDir } from './data-dir.js';
import { PureHistoryStore } from './history/index.js';
import {
  getIpcDescriptorPath,
  parseCursorSequence,
  readIpcDescriptor,
  startCoreServer,
  type RuntimeReplyBridge,
} from './server/index.js';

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
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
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

interface SseStreamHandle {
  readonly events: CoreEvent[];
  waitFor(predicate: (events: readonly CoreEvent[]) => boolean, timeoutMs?: number): Promise<void>;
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
          reject(new Error(`SSE connection failed with HTTP ${res.statusCode}`));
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

export async function runM1ServerVerify(options: {
  readonly dataDir?: string;
  readonly keepDataDir?: boolean;
} = {}): Promise<M1VerifyReport> {
  const autoTemp = !options.dataDir;
  const dataDir = resolveIsolatedDataDir(options.dataDir, `m1-verify-${Date.now()}`);
  const checks: string[] = [];
  const pass = (label: string) => {
    checks.push(label);
    console.log(`[PASS] ${label}`);
  };

  let server1 = await startCoreServer({
    dataDir,
    runtimeMode: 'offline',
  });
  let server2: Awaited<ReturnType<typeof startCoreServer>> | undefined;

  try {
    const authHeaders = (token: string, port: number, extra: Record<string, string> = {}) => ({
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extra,
    });

    // 1. ipc.json atomic write & structure
    const ipc = readIpcDescriptor(dataDir);
    assert.ok(ipc, 'ipc.json must exist after server startup');
    assert.equal(ipc.schemaVersion, 1);
    assert.equal(ipc.pid, process.pid);
    assert.equal(ipc.port, server1.port);
    assert.equal(ipc.origin, `http://127.0.0.1:${server1.port}`);
    assert.equal(ipc.ownerToken, server1.ownerToken);
    assert.ok(ipc.ownerToken.length >= 32, 'ownerToken must be high entropy');
    assert.ok(!Number.isNaN(Date.parse(ipc.startedAt)), 'startedAt must be valid ISO timestamp');
    pass('ipc.json atomic descriptor written with pid/port/origin/ownerToken/startedAt');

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
    pass('401 Unauthorized enforced on missing/wrong/query-param tokens across REST and SSE');

    // 3. Host header & Origin forgery rejection (403)
    for (const forgedHost of ['evil.example.com', '127.0.0.1.evil.com', '127.0.0.1:1']) {
      const forged = await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/snapshot',
        headers: {
          Host: forgedHost,
          Authorization: `Bearer ${server1.ownerToken}`,
        },
      });
      assert.equal(forged.status, 403, `Expected 403 for forged Host ${forgedHost}`);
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
    pass('403 Forbidden enforced on forged Host and cross-origin Origin headers');

    // 4. Clean initial snapshot (zero mock data, zero token leak)
    const snapRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/snapshot',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(snapRes.status, 200);
    assert.ok(!snapRes.body.includes(server1.ownerToken), 'ownerToken must never appear in snapshot');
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
        preferences: { theme: 'dark', keepInTray: true, history: { searchable: false } },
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

    const secretKeyValue = 'sk-verify-secret-never-echo-998877';
    const okKey = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        kind: 'set-key',
        providerId: 'openai',
        value: secretKeyValue,
      }),
    });
    assert.equal(okKey.status, 200);
    assert.ok(!okKey.body.includes(secretKeyValue), 'BYOK key must never be echoed in settings');
    const openaiProvider = okKey.json<Settings>().models.providers.find((p) => p.id === 'openai');
    assert.equal(openaiProvider?.keyConfigured, true);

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
    assert.ok(!okGrant.body.includes(dataDir), 'Canonical host path must stay private in Core');
    const granted = okGrant.json<Settings>().files.folders.find((g) => g.folder.id === 'f1');
    assert.ok(granted && !Number.isNaN(Date.parse(granted.grantedAt)), 'Core must assign grantedAt');
    pass('Settings & folder-grant runtime validation enforced (telemetry:false, write-only BYOK, Core grantedAt)');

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
    assert.ok(!snapAfterOpen.body.includes(viewToken), 'viewToken must never appear in ShellState');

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
    const calBefore = detailBeforeTurnOver.plugins.find((p) => p.id === 'calendar');
    assert.equal(calBefore?.selected, true);
    assert.equal(calBefore?.active, false, 'Staged plugin must not be active until turn-over');

    const appChatRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/miniapps/notes/chat',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ text: 'Polish MiniAppDraft heading', attachments: [], folders: [] }),
    });
    assert.equal(appChatRes.status, 204);
    await server1.engine.waitForIdle();

    const appTurnOver = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/miniapps/notes/turn-over',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({}),
    });
    assert.equal(appTurnOver.status, 204);

    const detailAfterTurnOver = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/miniapps/notes/detail',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<DetailState>();
    const calAfter = detailAfterTurnOver.plugins.find((p) => p.id === 'calendar');
    assert.equal(calAfter?.active, true, 'Staged plugin must become active after turn-over');
    assert.equal(detailAfterTurnOver.messages.length, 0);
    pass('MiniApp viewToken isolation, staged plugin activation on turn-over, and detail archiving verified');

    // 7. Bunny wish + noise injection + turn-over Pure History + case-insensitive search
    const wishRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/wish',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        text: 'Draft AlphaReport for Spring Launch',
        attachments: [],
        folders: [{ id: 'f1', name: 'Workspace', kind: 'repository' }],
      }),
    });
    assert.equal(wishRes.status, 204);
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

    const turnOverRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/turn-over',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(turnOverRes.status, 204);

    const lowerSearch = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/history/search?q=alphareport',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<HistoryEntry[]>();
    assert.ok(lowerSearch.length >= 2, 'Case-insensitive lowercase search must match user + final assistant');

    const upperSearch = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/history/search?q=SPRING%20LAUNCH',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<HistoryEntry[]>();
    assert.ok(upperSearch.length >= 2, 'Case-insensitive uppercase multi-term search must match');

    const miniAppSearch = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/history/search?q=miniappdraft',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<HistoryEntry[]>();
    assert.ok(
      miniAppSearch.some((e) => e.source.kind === 'miniapp' && e.source.appId === 'notes'),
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
        entry.role === 'user' || (entry.role === 'assistant' && entry.phase === 'final'),
        'Pure History must only contain user and final assistant entries',
      );
      assert.ok(!entry.text.includes('NOISE_TOKEN_NEVER_ARCHIVE'));
    }
    assert.ok(existsSync(server1.engine.history.filePath), 'pure-history.jsonl must be persisted');
    const historyDiskText = readFileSync(server1.engine.history.filePath, 'utf8');
    assert.ok(!historyDiskText.includes('NOISE_TOKEN_NEVER_ARCHIVE'));
    pass('Turn-over Pure History archive + case-insensitive search + noise stripping verified');

    // 8. SSE disconnect & reconnect lossless resumption with afterCursor (H5)
    const sse1 = await openSseStream({ port: server1.port, token: server1.ownerToken });
    const wishBeforeDisconnect = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/wish',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ text: 'Before Shell disconnect', attachments: [], folders: [] }),
    });
    assert.equal(wishBeforeDisconnect.status, 204);
    await sse1.waitFor((evts) =>
      evts.some(
        (e) =>
          e.type === 'message.upsert' &&
          e.message.kind === 'assistant' &&
          e.message.phase === 'final',
      ),
    );
    await server1.engine.waitForIdle();
    const resumeCursor = sse1.events[sse1.events.length - 1].cursor;
    await sse1.close();

    // Emit multiple events while zero SSE clients are connected (Shell window closed).
    const wishWhileClosed = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/wish',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ text: 'While Shell closed H5', attachments: [], folders: [] }),
    });
    assert.equal(wishWhileClosed.status, 204);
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
        ) && evts.some((e) => e.type === 'miniapp.changed' && e.app.state === 'stopped'),
    );

    const resumeSeq = parseCursorSequence(resumeCursor);
    const seenCursors = new Set<string>();
    let prevSeq = resumeSeq;
    for (const evt of sse2.events) {
      assert.ok(!seenCursors.has(evt.cursor), `Duplicate cursor replayed: ${evt.cursor}`);
      seenCursors.add(evt.cursor);
      const curSeq = parseCursorSequence(evt.cursor);
      assert.equal(curSeq, prevSeq + 1, `Gap or out-of-order cursor: expected ${prevSeq + 1}, got ${curSeq}`);
      prevSeq = curSeq;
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
      evts.some((e) => e.type === 'miniapp.changed' && e.app.state === 'running'),
    );
    await sse2.close();
    pass('SSE disconnect + afterCursor lossless replay + live continuation (H5) verified');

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
    assert.ok(!existsSync(getIpcDescriptorPath(dataDir)), 'ipc.json must be removed on clean shutdown');

    server2 = await startCoreServer({
      dataDir,
      runtimeMode: 'offline',
    });
    assert.notEqual(server2.ownerToken, oldToken, 'Restart must rotate ownerToken');

    const oldTokenRejected = await rawHttpRequest({
      port: server2.port,
      method: 'GET',
      path: '/v1/snapshot',
      headers: authHeaders(oldToken, server2.port),
    });
    assert.equal(oldTokenRejected.status, 401, 'Old ownerToken must be rejected after restart');

    const snapAfterRestart = (
      await rawHttpRequest({
        port: server2.port,
        method: 'GET',
        path: '/v1/snapshot',
        headers: authHeaders(server2.ownerToken, server2.port),
      })
    ).json<CoreSnapshot>();
    assert.equal(snapAfterRestart.cursor, cursorBeforeRestart, 'Event cursor must persist across restart');
    assert.equal(snapAfterRestart.state.bunny.segmentId, segmentBeforeRestart);
    assert.equal(snapAfterRestart.state.settings.preferences.theme, 'dark');
    assert.equal(snapAfterRestart.state.settings.preferences.telemetry, false);
    assert.ok(snapAfterRestart.state.settings.files.folders.some((f) => f.folder.id === 'f1'));

    const historyAfterRestart = (
      await rawHttpRequest({
        port: server2.port,
        method: 'GET',
        path: '/v1/history/search?q=alphareport',
        headers: authHeaders(server2.ownerToken, server2.port),
      })
    ).json<HistoryEntry[]>();
    assert.ok(historyAfterRestart.length >= 2, 'Pure History must survive restart');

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
      parseCursorSequence(snapPostEvent.cursor) > parseCursorSequence(cursorBeforeRestart),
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
    assert.ok(!existsSync(getIpcDescriptorPath(dataDir)), '/v1/shutdown must remove ipc.json cleanly');
    pass('Shutdown, token rotation, state/history/cursor persistence across restart, and /v1/shutdown verified');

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
        path: '/v1/wish',
        headers: authHeaders(raceServer.ownerToken, raceServer.port),
        body: JSON.stringify({ text: 'RaceWishInFlight', attachments: [], folders: [] }),
      });
      assert.equal(raceWish.status, 204);
      // Immediately trigger turn-over without waiting for offline streaming reply to finish.
      const raceTurnOver = await rawHttpRequest({
        port: raceServer.port,
        method: 'POST',
        path: '/v1/turn-over',
        headers: authHeaders(raceServer.ownerToken, raceServer.port),
      });
      assert.equal(raceTurnOver.status, 204);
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
      pass('P1 #3 concurrent wish + immediate turn-over serialization verified (zero cross-segment leak)');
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
        rtServer.engine.getSnapshot().state.cards.find((c) => c.id === 'rt-perm-1')?.state,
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
        rtServer.engine.getSnapshot().state.cards.find((c) => c.id === 'rt-q-1')?.state,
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
      assert.ok(lastQuestPayload && (lastQuestPayload as { schemaVersion?: number }).schemaVersion === 2);
      assert.equal(
        rtServer.engine.getSnapshot().state.cards.find((c) => c.id === 'rt-q-1')?.state,
        'answered',
      );
      pass('P1 #2 runtime permission/questionnaire projection and confirmed reply semantics verified');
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
    assert.equal(histStore.count(), 0, 'Failed disk append must not pollute in-memory entries or seenIds');
    rmSync(histStore.filePath, { recursive: true, force: true });

    const retried = await histStore.appendEntries([testEntry]);
    assert.equal(retried.length, 1);
    assert.equal(histStore.count(), 1, 'Retrying after transient disk failure must succeed without dropping history');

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
    assert.equal(reloadedStore.count(), 2, 'Repaired JSONL tail must allow subsequent appends to parse cleanly');
    pass('P1 #1 PureHistoryStore commit-after-write rollback and JSONL tail repair verified');

    // 13. P2: Event log cursor out-of-window (410) / ahead-of-head (409) & realpath ~/.minimax guard
    const winDir = path.join(dataDir, 'window-check');
    const winServer = await startCoreServer({
      dataDir: winDir,
      runtimeMode: 'offline',
      writeIpcFile: false,
      maxRetainedEvents: 3,
    });
    try {
      for (let i = 0; i < 6; i += 1) {
        winServer.engine.events.emit({
          type: 'notice.read',
          noticeId: `ev-win-${i}`,
        });
      }
      const evictedRes = await rawHttpRequest({
        port: winServer.port,
        method: 'GET',
        path: '/v1/events?afterCursor=ev-1',
        headers: authHeaders(winServer.ownerToken, winServer.port),
      });
      assert.equal(evictedRes.status, 410, 'Evicted afterCursor must return 410 CURSOR_EXPIRED');

      const aheadRes = await rawHttpRequest({
        port: winServer.port,
        method: 'GET',
        path: '/v1/events?afterCursor=ev-9999',
        headers: authHeaders(winServer.ownerToken, winServer.port),
      });
      assert.equal(aheadRes.status, 409, 'Ahead-of-head afterCursor must return 409 CURSOR_RESYNC_REQUIRED');

      const minimaxDir = path.join(homedir(), '.minimax');
      const minimaxForbidden = await rawHttpRequest({
        port: winServer.port,
        method: 'POST',
        path: '/v1/folders/grants',
        headers: authHeaders(winServer.ownerToken, winServer.port),
        body: JSON.stringify({
          folder: { id: 'bad-home', name: '.minimax', kind: 'folder' },
          path: process.platform === 'win32' ? `\\\\?\\${minimaxDir}` : minimaxDir,
          access: 'read',
        }),
      });
      assert.equal(minimaxForbidden.status, 400, 'Granting ~/.minimax (including \\\\?\\ prefix) must be rejected');
      pass('P2 cursor window eviction (410), ahead-of-head (409), and realpath ~/.minimax grant guard verified');
    } finally {
      await winServer.close();
    }

    // 14. Custom BYOK provider endpoint/models configuration, strict URL validation & persistence
    const byokDir = path.join(dataDir, 'custom-provider-check');
    const savedEnv: Record<string, string | undefined> = {
      MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      TINY_BUNNY_OPENAI_API_KEY: process.env.TINY_BUNNY_OPENAI_API_KEY,
      TINY_BUNNY_OPENAI_BASE_URL: process.env.TINY_BUNNY_OPENAI_BASE_URL,
      TINY_BUNNY_OPENAI_MODEL: process.env.TINY_BUNNY_OPENAI_MODEL,
    };
    for (const key of Object.keys(savedEnv)) {
      delete process.env[key];
    }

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
      const customDefault = initialSettings.models.providers.find((p) => p.id === 'custom-openai');
      const openaiDefault = initialSettings.models.providers.find((p) => p.id === 'openai');
      assert.ok(customDefault, 'Default providers must include custom-openai');
      assert.equal(customDefault.supportsCustomEndpoint, true);
      assert.equal(openaiDefault?.supportsCustomEndpoint, true);

      // Invalid URLs and unexpected secret fields must be rejected with 400.
      for (const badUrl of [
        'ftp://127.0.0.1:8080/v1',
        'javascript:alert(1)',
        'not-a-valid-url',
        'http://user:pass@127.0.0.1:8080/v1',
      ]) {
        const badRes = await rawHttpRequest({
          port: byokServer1.port,
          method: 'PUT',
          path: '/v1/settings',
          headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
          body: JSON.stringify({
            kind: 'configure-provider',
            providerId: 'custom-openai',
            baseUrl: badUrl,
          }),
        });
        assert.equal(badRes.status, 400, `Invalid baseUrl "${badUrl}" must return 400`);
      }

      const badExtraSecretField = await rawHttpRequest({
        port: byokServer1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
        body: JSON.stringify({
          kind: 'configure-provider',
          providerId: 'custom-openai',
          baseUrl: 'http://127.0.0.1:18080/v1',
          apiKey: 'sk-must-be-rejected',
        }),
      });
      assert.equal(
        badExtraSecretField.status,
        400,
        'configure-provider must reject unexpected apiKey field',
      );

      // Prototype-pollution keys, unknown providers, and non-custom-endpoint providers must be rejected with 400.
      for (const badProviderId of [
        'constructor',
        '__proto__',
        'prototype',
        'unknown-provider',
        'minimax',
        'anthropic',
      ]) {
        const badProviderRes = await rawHttpRequest({
          port: byokServer1.port,
          method: 'PUT',
          path: '/v1/settings',
          headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
          body: JSON.stringify({
            kind: 'configure-provider',
            providerId: badProviderId,
            models: ['bad/model'],
          }),
        });
        assert.equal(
          badProviderRes.status,
          400,
          `configure-provider must reject providerId "${badProviderId}" with 400`,
        );
      }

      // Unknown providers and prototype keys must also be rejected for set-key / remove-key.
      for (const badKeyProviderId of ['unknown-provider', 'constructor', '__proto__', 'prototype']) {
        const badSetKeyRes = await rawHttpRequest({
          port: byokServer1.port,
          method: 'PUT',
          path: '/v1/settings',
          headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
          body: JSON.stringify({
            kind: 'set-key',
            providerId: badKeyProviderId,
            value: 'sk-should-be-rejected',
          }),
        });
        assert.equal(
          badSetKeyRes.status,
          400,
          `set-key must reject unknown/forbidden providerId "${badKeyProviderId}" with 400`,
        );

        const badRemoveKeyRes = await rawHttpRequest({
          port: byokServer1.port,
          method: 'PUT',
          path: '/v1/settings',
          headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
          body: JSON.stringify({
            kind: 'remove-key',
            providerId: badKeyProviderId,
          }),
        });
        assert.equal(
          badRemoveKeyRes.status,
          400,
          `remove-key must reject unknown/forbidden providerId "${badKeyProviderId}" with 400`,
        );
      }

      // Non-loopback custom endpoint without an API key must NOT be emitted into custom_provider or mapped,
      // and custom-openai must NEVER borrow OPENAI_API_KEY from the environment.
      process.env.OPENAI_API_KEY = 'sk-env-openai-must-not-leak-to-custom';
      const remoteNoKeyRes = await rawHttpRequest({
        port: byokServer1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
        body: JSON.stringify({
          kind: 'configure-provider',
          providerId: 'custom-openai',
          baseUrl: 'https://api.example.com/v1',
          models: ['remote/flash'],
        }),
      });
      assert.equal(remoteNoKeyRes.status, 200);
      assert.equal(
        byokServer1.engine.settings.getApiKey('custom-openai'),
        undefined,
        'custom-openai must never borrow OPENAI_API_KEY from environment',
      );
      const envOpenAiRuntimeMap = byokServer1.engine.settings.getCustomProvidersForRuntime();
      assert.equal(
        envOpenAiRuntimeMap['custom-openai'],
        undefined,
        'Non-loopback provider without API key must not produce a custom_provider runtime entry',
      );
      assert.equal(
        byokServer1.engine.settings.toRuntimeProviderId('custom-openai'),
        'custom-openai',
        'Non-loopback provider without API key must not prematurely map to custom_provider:*',
      );
      // Official openai with API key and empty baseUrl must enter custom_provider with default official baseURL
      // and serve as fallback when minimax has no key.
      assert.equal(
        envOpenAiRuntimeMap.openai?.api,
        'openai-completions',
        'Official openai with API key must enter custom_provider runtime map',
      );
      assert.equal(
        envOpenAiRuntimeMap.openai?.options?.baseURL,
        'https://api.openai.com/v1',
        'Official openai without custom baseUrl must default to https://api.openai.com/v1',
      );
      assert.equal(
        envOpenAiRuntimeMap.openai?.options?.apiKey,
        'sk-env-openai-must-not-leak-to-custom',
      );
      assert.equal(
        byokServer1.engine.settings.toRuntimeProviderId('openai'),
        'custom_provider:openai',
      );
      assert.equal(
        byokServer1.engine.settings.hasConfiguredLiveProvider(),
        true,
        'Official openai with API key and empty baseUrl must count as a configured live provider',
      );
      assert.deepEqual(
        byokServer1.engine.settings.resolveRunnableModelRef({
          providerId: 'minimax',
          modelId: 'MiniMax-M2.7',
        }),
        { providerId: 'openai', modelId: 'gpt-5' },
        'When only official openai key is configured, unconfigured minimax must fall back to openai',
      );
      delete process.env.OPENAI_API_KEY;
      assert.equal(
        byokServer1.engine.settings.getCustomProvidersForRuntime().openai,
        undefined,
      );
      assert.equal(
        byokServer1.engine.settings.hasConfiguredLiveProvider(),
        false,
        'Non-loopback provider without API key must not count as a configured live provider',
      );

      // Valid configure-provider persists baseUrl + deduplicated trimmed models.
      const okConfigure = await rawHttpRequest({
        port: byokServer1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
        body: JSON.stringify({
          kind: 'configure-provider',
          providerId: 'custom-openai',
          baseUrl: 'http://127.0.0.1:18080/v1',
          models: ['  gateway/flash  ', 'gateway/pro', 'gateway/flash', '   '],
        }),
      });
      assert.equal(okConfigure.status, 200);
      const configured = okConfigure
        .json<Settings>()
        .models.providers.find((p) => p.id === 'custom-openai');
      assert.equal(configured?.baseUrl, 'http://127.0.0.1:18080/v1');
      assert.deepEqual(configured?.models, ['gateway/flash', 'gateway/pro']);
      assert.equal(
        byokServer1.engine.settings.toRuntimeProviderId('custom-openai'),
        'custom_provider:custom-openai',
      );
      assert.equal(byokServer1.engine.settings.hasConfiguredLiveProvider(), true);
      const runtimeMap = byokServer1.engine.settings.getCustomProvidersForRuntime();
      assert.equal(runtimeMap['custom-openai']?.api, 'openai-completions');
      assert.equal(runtimeMap['custom-openai']?.options?.baseURL, 'http://127.0.0.1:18080/v1');
      assert.equal(runtimeMap['custom-openai']?.options?.apiKey, 'local-byok');

      // Official OpenAI with API key and empty baseUrl enters custom_provider with official default URL
      // and keeps its own model instead of falling back to custom-openai.
      const setOpenAiKey = await rawHttpRequest({
        port: byokServer1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
        body: JSON.stringify({
          kind: 'set-key',
          providerId: 'openai',
          value: 'sk-openai-official-key-check',
        }),
      });
      assert.equal(setOpenAiKey.status, 200);
      const unifiedOpenAiMap = byokServer1.engine.settings.getCustomProvidersForRuntime();
      assert.equal(
        unifiedOpenAiMap.openai?.options?.baseURL,
        'https://api.openai.com/v1',
        'Official openai saved key with empty baseUrl must inject default official endpoint',
      );
      assert.equal(
        unifiedOpenAiMap.openai?.options?.apiKey,
        'sk-openai-official-key-check',
      );
      assert.deepEqual(
        byokServer1.engine.settings.resolveRunnableModelRef({
          providerId: 'openai',
          modelId: 'gpt-5',
        }),
        { providerId: 'openai', modelId: 'gpt-5' },
        'Official openai with API key and no baseUrl must not fall back to custom-openai',
      );
      assert.equal(
        byokServer1.engine.settings.toRuntimeProviderId('openai'),
        'custom_provider:openai',
        'Official openai with API key must map through unified custom_provider:openai route',
      );

      // Storing an API key stays in private-secrets.json and never enters settings.json.
      const customSecret = 'sk-custom-byok-never-in-settings-json';
      const setCustomKey = await rawHttpRequest({
        port: byokServer1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(byokServer1.ownerToken, byokServer1.port),
        body: JSON.stringify({
          kind: 'set-key',
          providerId: 'custom-openai',
          value: customSecret,
        }),
      });
      assert.equal(setCustomKey.status, 200);
      const settingsJsonText = readFileSync(byokServer1.engine.settings.settingsPath, 'utf8');
      assert.ok(
        !settingsJsonText.includes(customSecret),
        'API key must never be persisted into settings.json',
      );

      await byokServer1.close();

      // Restart and verify persisted baseUrl + models survive, and explicit empty baseUrl suppresses env fallback.
      process.env.TINY_BUNNY_OPENAI_BASE_URL = 'http://127.0.0.1:19999/v1';
      process.env.TINY_BUNNY_OPENAI_MODEL = 'env/fallback-model';
      byokServer2 = await startCoreServer({
        dataDir: byokDir,
        runtimeMode: 'offline',
        writeIpcFile: false,
      });
      const persistedSettings = (
        await rawHttpRequest({
          port: byokServer2.port,
          method: 'GET',
          path: '/v1/settings',
          headers: authHeaders(byokServer2.ownerToken, byokServer2.port),
        })
      ).json<Settings>();
      const persistedCustom = persistedSettings.models.providers.find(
        (p) => p.id === 'custom-openai',
      );
      assert.equal(persistedCustom?.baseUrl, 'http://127.0.0.1:18080/v1');
      assert.deepEqual(persistedCustom?.models, ['gateway/flash', 'gateway/pro']);

      const clearedRes = await rawHttpRequest({
        port: byokServer2.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(byokServer2.ownerToken, byokServer2.port),
        body: JSON.stringify({
          kind: 'configure-provider',
          providerId: 'custom-openai',
          baseUrl: '',
        }),
      });
      assert.equal(clearedRes.status, 200);
      const clearedCustom = clearedRes
        .json<Settings>()
        .models.providers.find((p) => p.id === 'custom-openai');
      assert.equal(
        clearedCustom?.baseUrl,
        '',
        'Explicitly clearing baseUrl must suppress environment variable fallback',
      );
      pass('Custom provider configure-provider persistence, URL validation, secret separation & env fallback suppression verified');
    } finally {
      await byokServer1.close().catch(() => undefined);
      await byokServer2?.close().catch(() => undefined);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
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
      rmSync(dataDir, { recursive: true, force: true });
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
  })
  .catch((error) => {
    console.error('\n[tiny-bunny] M1 Core server verification FAILED:', error);
    process.exitCode = 1;
  });
