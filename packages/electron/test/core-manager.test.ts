import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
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

import {
  CoreHttpError,
  CoreManager,
  removeIpcDescriptorIfOwned,
  terminateChildAndWait,
} from '../src/core-manager.ts';
import {
  computeTaskkillTimeoutMs,
  resolveWindowsTaskkillPath,
  signalPosixProcessTree,
  terminateProcessTree,
} from '../src/process-tree.ts';

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly auth: string | undefined;
}

interface MockCoreServer {
  readonly server: http.Server;
  readonly port: number;
  readonly requests: RecordedRequest[];
  ownerToken: string;
  close(): Promise<void>;
  destroySockets(): void;
}

async function startMockCoreServer(options: {
  ownerToken: string;
  onRequest?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ) => boolean | Promise<boolean>;
}): Promise<MockCoreServer> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<import('node:net').Socket>();
  let currentToken = options.ownerToken;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = req.headers.authorization;
    requests.push({
      method: req.method ?? 'GET',
      path: url.pathname,
      auth,
    });

    if (auth !== `Bearer ${currentToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'UNAUTHORIZED', message: 'Invalid token' },
        }),
      );
      return;
    }

    if (options.onRequest) {
      const handled = await options.onRequest(req, res, url);
      if (handled) return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          mode: 'offline',
          cursor: '0',
          startedAt: new Date().toISOString(),
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const port = (server.address() as AddressInfo).port;

  return {
    server,
    port,
    requests,
    get ownerToken() {
      return currentToken;
    },
    set ownerToken(next: string) {
      currentToken = next;
    },
    destroySockets() {
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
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

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('CoreManager probing and reactive retry', () => {
  const cleanupDirs: string[] = [];
  const cleanupServers: MockCoreServer[] = [];
  const cleanupManagers: CoreManager[] = [];

  function makeDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'tiny-bunny-cm-test-'));
    cleanupDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (cleanupManagers.length > 0) {
      const manager = cleanupManagers.pop();
      if (manager) await manager.stop();
    }
    while (cleanupServers.length > 0) {
      const server = cleanupServers.pop();
      if (server) await server.close();
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('startup ensureRunning and attachOrSpawn probe GET /v1/health and never call GET /v1/snapshot', async () => {
    const dataDir = makeDataDir();
    const srv = await startMockCoreServer({ ownerToken: 'tok-1' });
    cleanupServers.push(srv);
    writeIpcDescriptor(dataDir, srv.port, 'tok-1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    await cm.ensureRunning();
    assert.deepEqual(
      srv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health'],
    );
    assert.equal(srv.requests[0]?.auth, 'Bearer tok-1');

    // Calling ensureRunning() again explicitly verifies liveness with GET /v1/health.
    await cm.ensureRunning();
    assert.deepEqual(
      srv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'GET /v1/health'],
    );
    assert.equal(
      srv.requests.filter((r) => r.path === '/v1/snapshot').length,
      0,
    );
  });

  it('cached CoreManager.request issues zero /v1/snapshot and zero /v1/health probes', async () => {
    const dataDir = makeDataDir();
    const srv = await startMockCoreServer({ ownerToken: 'tok-cached' });
    cleanupServers.push(srv);
    writeIpcDescriptor(dataDir, srv.port, 'tok-cached');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    // First call attaches (1 GET /v1/health) then executes GET /v1/tasks.
    const first = await cm.listTasks();
    assert.deepEqual(first, []);
    assert.deepEqual(
      srv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'GET /v1/tasks'],
    );

    // Subsequent calls on cached descriptor issue zero probes.
    srv.requests.length = 0;
    const second = await cm.listTasks();
    const third = await cm.listTasks();
    assert.deepEqual(second, []);
    assert.deepEqual(third, []);
    assert.deepEqual(
      srv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/tasks', 'GET /v1/tasks'],
    );
    assert.equal(srv.requests.filter((r) => r.path === '/v1/health').length, 0);
    assert.equal(
      srv.requests.filter((r) => r.path === '/v1/snapshot').length,
      0,
    );
  });

  it('request recovers from 401 credential rotation and dead daemon restart', async () => {
    const dataDir = makeDataDir();
    const srv1 = await startMockCoreServer({ ownerToken: 'tok-v1' });
    cleanupServers.push(srv1);
    writeIpcDescriptor(dataDir, srv1.port, 'tok-v1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    await cm.listTasks();

    // 1. Simulate credential rotation (401 on cached token, new token in ipc.json).
    srv1.ownerToken = 'tok-v2';
    writeIpcDescriptor(dataDir, srv1.port, 'tok-v2');
    srv1.requests.length = 0;

    await cm.listTasks();
    assert.deepEqual(
      srv1.requests.map((r) => `${r.method} ${r.path} (${r.auth})`),
      [
        'GET /v1/tasks (Bearer tok-v1)',
        'GET /v1/health (Bearer tok-v2)',
        'GET /v1/tasks (Bearer tok-v2)',
      ],
    );

    // 2. Simulate daemon death (ECONNREFUSED) + restart on a new port.
    await srv1.close();
    const srv2 = await startMockCoreServer({ ownerToken: 'tok-v3' });
    cleanupServers.push(srv2);
    writeIpcDescriptor(dataDir, srv2.port, 'tok-v3');

    await cm.listTasks();
    assert.deepEqual(
      srv2.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'GET /v1/tasks'],
    );
  });

  it('streamMiniAppAgentPost retries once on pre-stream 401 and ECONNREFUSED, but never after SSE headers', async () => {
    const dataDir = makeDataDir();
    let agentPostCount = 0;
    let dropMidStream = false;
    let pendingMidStreamResponse: http.ServerResponse | undefined;

    const makeAgentHandler =
      () =>
      (
        req: http.IncomingMessage,
        res: http.ServerResponse,
        url: URL,
      ): boolean => {
        if (
          req.method === 'POST' &&
          url.pathname === '/v1/miniapps/app-1/agent/run'
        ) {
          agentPostCount += 1;
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.flushHeaders();
          res.write(
            `data: ${JSON.stringify({ type: 'event', event: { type: 'text_delta', delta: 'hi' } })}\n\n`,
          );
          if (dropMidStream) {
            pendingMidStreamResponse = res;
            return true;
          }
          res.write(
            `data: ${JSON.stringify({
              type: 'result',
              result: { sessionId: 's1', text: 'done' },
            })}\n\n`,
          );
          res.end();
          return true;
        }
        return false;
      };

    const srv1 = await startMockCoreServer({
      ownerToken: 'tok-a1',
      onRequest: makeAgentHandler(),
    });
    cleanupServers.push(srv1);
    writeIpcDescriptor(dataDir, srv1.port, 'tok-a1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    // Prime cached descriptor.
    await cm.ensureRunning();

    // 1. Pre-stream 401 -> invalidates stale descriptor and retries once.
    srv1.ownerToken = 'tok-a2';
    writeIpcDescriptor(dataDir, srv1.port, 'tok-a2');
    const events1: unknown[] = [];
    const res1 = await cm.streamMiniAppAgentRun(
      'app-1',
      { prompt: 'hello' } as never,
      (ev) => events1.push(ev),
    );
    assert.deepEqual(res1, { sessionId: 's1', text: 'done' });
    assert.equal(events1.length, 1);
    assert.equal(agentPostCount, 1);

    // 2. Pre-stream ECONNREFUSED -> invalidates stale descriptor and retries once on new daemon.
    await srv1.close();
    const srv2 = await startMockCoreServer({
      ownerToken: 'tok-a3',
      onRequest: makeAgentHandler(),
    });
    cleanupServers.push(srv2);
    writeIpcDescriptor(dataDir, srv2.port, 'tok-a3');

    const events2: unknown[] = [];
    const res2 = await cm.streamMiniAppAgentRun(
      'app-1',
      { prompt: 'hello again' } as never,
      (ev) => events2.push(ev),
    );
    assert.deepEqual(res2, { sessionId: 's1', text: 'done' });
    assert.equal(events2.length, 1);
    assert.equal(agentPostCount, 2);

    // 3. Mid-stream drop AFTER SSE headers and an event frame arrive -> MUST NOT retry!
    dropMidStream = true;
    const countBefore = agentPostCount;
    const events3: unknown[] = [];
    await assert.rejects(
      () =>
        cm.streamMiniAppAgentRun(
          'app-1',
          { prompt: 'side effect' } as never,
          (ev) => {
            events3.push(ev);
            pendingMidStreamResponse?.socket?.destroy();
          },
        ),
      (err: unknown) =>
        err instanceof CoreHttpError &&
        err.statusCode === 502 &&
        err.errorCode === 'AGENT_OUTCOME_UNKNOWN',
    );
    assert.equal(events3.length, 1);
    assert.equal(agentPostCount, countBefore + 1);
  });

  it('subscribeEvents and subscribeMiniAppSignals invalidate stale descriptor on transport error and reconnect', async () => {
    const dataDir = makeDataDir();

    const srv1 = await startMockCoreServer({
      ownerToken: 'tok-sse1',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ type: 'connected', cursor: 'c1', at: new Date().toISOString() })}\n\n`,
          );
          return true;
        }
        if (req.method === 'GET' && url.pathname === '/v1/miniapps/signals') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ kind: 'opened', appId: 'app-old' })}\n\n`,
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv1);
    writeIpcDescriptor(dataDir, srv1.port, 'tok-sse1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    const receivedEvents: string[] = [];
    const receivedSignals: string[] = [];

    const unsubEvents = cm.subscribeEvents({}, (ev) =>
      receivedEvents.push(ev.cursor),
    );
    const unsubSignals = cm.subscribeMiniAppSignals((sig) =>
      receivedSignals.push(sig.appId),
    );

    await waitFor(
      () =>
        receivedEvents.includes('c1') && receivedSignals.includes('app-old'),
    );

    // Kill srv1 abruptly (transport error) and start srv2 with new port/token.
    await srv1.close();

    const srv2 = await startMockCoreServer({
      ownerToken: 'tok-sse2',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ type: 'connected', cursor: 'c2', at: new Date().toISOString() })}\n\n`,
          );
          return true;
        }
        if (req.method === 'GET' && url.pathname === '/v1/miniapps/signals') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ kind: 'opened', appId: 'app-new' })}\n\n`,
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv2);
    writeIpcDescriptor(dataDir, srv2.port, 'tok-sse2');

    await waitFor(
      () =>
        receivedEvents.includes('c2') && receivedSignals.includes('app-new'),
    );
    assert.equal(
      srv2.requests.filter((r) => r.path === '/v1/snapshot').length,
      0,
    );
    assert.ok(srv2.requests.some((r) => r.path === '/v1/health'));

    unsubEvents();
    unsubSignals();
  });

  it('concurrent recovery does not discard a freshly attached descriptor', async () => {
    const dataDir = makeDataDir();
    const srv1 = await startMockCoreServer({ ownerToken: 'tok-c1' });
    cleanupServers.push(srv1);
    writeIpcDescriptor(dataDir, srv1.port, 'tok-c1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);
    await cm.ensureRunning();

    // Kill srv1 and bring up srv2.
    await srv1.close();
    const srv2 = await startMockCoreServer({ ownerToken: 'tok-c2' });
    cleanupServers.push(srv2);
    writeIpcDescriptor(dataDir, srv2.port, 'tok-c2');

    // Issue two concurrent requests against the dead cached descriptor.
    const [r1, r2] = await Promise.all([cm.listTasks(), cm.listTasks()]);
    assert.deepEqual(r1, []);
    assert.deepEqual(r2, []);

    // Both recovered via a single attach (1 GET /v1/health on srv2), and descriptor remains cached.
    assert.equal(
      srv2.requests.filter((r) => r.path === '/v1/health').length,
      1,
    );
    assert.equal(srv2.requests.filter((r) => r.path === '/v1/tasks').length, 2);

    // Next call uses cached descriptor directly with zero probes.
    srv2.requests.length = 0;
    await cm.listTasks();
    assert.deepEqual(
      srv2.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/tasks'],
    );
  });

  it('non-idempotent writes do not retry on ECONNRESET but invalidate stale descriptor; idempotent writes with requestId retry safely', async () => {
    const dataDir = makeDataDir();
    let turnOverCount = 0;
    let sendMsgAttempts = 0;
    let miniAppMsgAttempts = 0;
    let replyAttempts = 0;
    let agentRunCount = 0;
    let dropNextWrite = true;

    const srv1 = await startMockCoreServer({
      ownerToken: 'tok-w1',
      onRequest: (req, res, url) => {
        if (
          req.method === 'POST' &&
          url.pathname === '/v1/conversations/bunny/turn-over'
        ) {
          turnOverCount += 1;
          if (dropNextWrite) {
            dropNextWrite = false;
            req.socket.destroy();
            return true;
          }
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
          req.method === 'POST' &&
          url.pathname === '/v1/conversations/bunny/messages'
        ) {
          sendMsgAttempts += 1;
          if (sendMsgAttempts === 1) {
            req.socket.destroy();
            return true;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deliveryMode: 'send',
              requestId: 'req-idempotent-1',
            }),
          );
          return true;
        }
        if (
          req.method === 'POST' &&
          url.pathname === '/v1/conversations/miniapp%3Aapp-1/messages'
        ) {
          miniAppMsgAttempts += 1;
          if (miniAppMsgAttempts === 1) {
            req.socket.destroy();
            return true;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deliveryMode: 'send',
              requestId: 'req-miniapp-1',
            }),
          );
          return true;
        }
        if (
          req.method === 'POST' &&
          url.pathname === '/v1/miniapps/app-1/agent/reply'
        ) {
          replyAttempts += 1;
          req.socket.destroy();
          return true;
        }
        if (
          req.method === 'POST' &&
          url.pathname === '/v1/miniapps/app-1/agent/run'
        ) {
          agentRunCount += 1;
          req.socket.destroy();
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv1);
    writeIpcDescriptor(dataDir, srv1.port, 'tok-w1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);
    await cm.ensureRunning();

    // 1. Non-idempotent POST /v1/conversations/bunny/turn-over encountering ECONNRESET MUST NOT auto-retry.
    await assert.rejects(() =>
      cm.confirmTurnOver('bunny', { confirmationId: 'to-test-1' }),
    );
    assert.equal(
      turnOverCount,
      1,
      'non-idempotent POST must not auto-retry after ECONNRESET',
    );

    // Descriptor was still invalidated so the next call re-proves /v1/health and succeeds cleanly.
    srv1.requests.length = 0;
    const confirmed = await cm.confirmTurnOver('bunny', {
      confirmationId: 'to-test-2',
    });
    assert.equal(confirmed.status, 'turned-over');
    assert.equal(turnOverCount, 2);
    assert.deepEqual(
      srv1.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'POST /v1/conversations/bunny/turn-over'],
    );

    // 2. Idempotent POST /v1/conversations/:id/messages carrying requestId retries safely on ECONNRESET
    //    for both Bunny and MiniApp unified ingress (#51).
    const msgRes = await cm.sendConversationMessage('bunny', {
      text: 'hello',
      attachments: [],
      folders: [],
      requestId: 'req-idempotent-1',
    } as never);
    assert.equal(sendMsgAttempts, 2);
    assert.equal(
      (msgRes as unknown as { requestId?: string }).requestId,
      'req-idempotent-1',
    );

    const miniAppRes = await cm.sendConversationMessage('miniapp:app-1', {
      text: 'hello miniapp',
      attachments: [],
      folders: [],
      requestId: 'req-miniapp-1',
    } as never);
    assert.equal(miniAppMsgAttempts, 2);
    assert.equal(
      (miniAppRes as unknown as { requestId?: string }).requestId,
      'req-miniapp-1',
    );

    // 3. replyMiniAppAgent carries a permission requestId (NOT a dedup key) and MUST NOT retry on ECONNRESET.
    await assert.rejects(() =>
      cm.replyMiniAppAgent('app-1', {
        requestId: 'perm-req-1',
        decision: 'allowOnce',
      } as never),
    );
    assert.equal(
      replyAttempts,
      1,
      'replyMiniAppAgent must not auto-retry on ECONNRESET',
    );

    // 4. Non-idempotent streamMiniAppAgentRun encountering pre-header ECONNRESET MUST NOT auto-retry.
    await assert.rejects(
      () => cm.streamMiniAppAgentRun('app-1', { prompt: 'once only' } as never),
      (err: unknown) =>
        err instanceof CoreHttpError && err.errorCode === 'AGENT_UNAVAILABLE',
    );
    assert.equal(
      agentRunCount,
      1,
      'streamMiniAppAgentPost must not auto-retry on ECONNRESET',
    );
  });

  it('SSE reconnect verifies descriptor after graceful server shutdown without spurious ECONNREFUSED', async () => {
    const dataDir = makeDataDir();
    let activeSseRes: http.ServerResponse | undefined;

    const srv1 = await startMockCoreServer({
      ownerToken: 'tok-graceful-1',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          activeSseRes = res;
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ type: 'connected', cursor: 'g1', at: new Date().toISOString() })}\n\n`,
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv1);
    writeIpcDescriptor(dataDir, srv1.port, 'tok-graceful-1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    const cursors: string[] = [];
    const errors: Error[] = [];
    const unsub = cm.subscribeEvents({}, (ev) => cursors.push(ev.cursor), {
      onError: (err) => errors.push(err),
    });

    await waitFor(() => cursors.includes('g1'));

    // Simulate graceful Core shutdown: end SSE stream cleanly, close srv1, start srv2.
    const srv2 = await startMockCoreServer({
      ownerToken: 'tok-graceful-2',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ type: 'connected', cursor: 'g2', at: new Date().toISOString() })}\n\n`,
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv2);
    writeIpcDescriptor(dataDir, srv2.port, 'tok-graceful-2');
    activeSseRes?.end();
    await srv1.close();

    await waitFor(() => cursors.includes('g2'));
    assert.equal(
      errors.length,
      0,
      'graceful shutdown reconnect should verify descriptor without spurious errors',
    );

    unsub();
  });

  it('queryHistory serializes filter params and locateHistoryEntry returns null on 404', async () => {
    const dataDir = makeDataDir();
    const seenUrls: string[] = [];
    const srv = await startMockCoreServer({
      ownerToken: 'tok-hist-1',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/history/query') {
          seenUrls.push(url.pathname + url.search);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              items: [],
              hasMore: false,
              totalMatched: 0,
            }),
          );
          return true;
        }
        if (
          req.method === 'GET' &&
          url.pathname === '/v1/history/entries/hit-1/context'
        ) {
          seenUrls.push(url.pathname + url.search);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              entry: {
                id: 'hit-1',
                at: '2026-04-04T08:00:00.000Z',
                source: { kind: 'bunny' },
                segmentId: 'seg-1',
                role: 'user',
                text: '审批记录',
                artifacts: [],
              },
              location: {
                entryId: 'hit-1',
                source: { kind: 'bunny' },
                segmentId: 'seg-1',
                at: '2026-04-04T08:00:00.000Z',
              },
              before: [],
              after: [],
            }),
          );
          return true;
        }
        if (
          req.method === 'GET' &&
          url.pathname === '/v1/history/entries/missing-1/context'
        ) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { code: 'NOT_FOUND', message: 'not found' },
            }),
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);
    writeIpcDescriptor(dataDir, srv.port, 'tok-hist-1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    const page = await cm.queryHistory('跨终端', {
      scope: 'miniapp',
      source: { kind: 'miniapp', appId: 'notes' },
      appId: 'notes',
      hasArtifacts: true,
      limit: 25,
    });
    assert.equal(page.totalMatched, 0);
    assert.ok(seenUrls[0]?.includes('scope=miniapp'));
    assert.ok(seenUrls[0]?.includes('source=miniapp%3Anotes'));
    assert.ok(seenUrls[0]?.includes('appId=notes'));
    assert.ok(seenUrls[0]?.includes('hasArtifacts=true'));
    assert.ok(seenUrls[0]?.includes('limit=25'));

    const ctx = await cm.locateHistoryEntry('hit-1', 3);
    assert.equal(ctx?.entry.id, 'hit-1');
    assert.equal(seenUrls[1], '/v1/history/entries/hit-1/context?radius=3');

    const missing = await cm.locateHistoryEntry('missing-1');
    assert.equal(missing, null);
  });

  it('queryHistory and locateHistoryEntry handle legacy Core without new history routes gracefully', async () => {
    const dataDir = makeDataDir();
    const srv = await startMockCoreServer({
      ownerToken: 'tok-hist-legacy',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/history/search') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                id: 'legacy-1',
                at: '2026-04-04T08:00:00.000Z',
                source: { kind: 'bunny' },
                segmentId: 'seg-1',
                role: 'user',
                text: '旧版历史',
                artifacts: [],
              },
              {
                id: 'legacy-proj-1',
                at: '2026-04-04T08:01:00.000Z',
                source: { kind: 'bunny' },
                segmentId: 'seg-2',
                projectId: 'folder-a',
                role: 'user',
                text: '旧版项目历史',
                artifacts: [],
              },
            ]),
          );
          return true;
        }
        if (req.method === 'GET' && url.pathname.startsWith('/v1/history/')) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                code: 'NOT_FOUND',
                message: `Route not found: GET ${url.pathname}`,
              },
            }),
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);
    writeIpcDescriptor(dataDir, srv.port, 'tok-hist-legacy');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    const fallbackPage = await cm.queryHistory('旧版', { limit: 10 });
    assert.equal(fallbackPage.items.length, 2);
    assert.equal(fallbackPage.items[0]?.id, 'legacy-1');

    const defaultWorkspaceFallback = await cm.queryHistory('旧版', {
      projectId: '__default__',
      limit: 10,
    });
    assert.equal(defaultWorkspaceFallback.items.length, 1);
    assert.equal(defaultWorkspaceFallback.items[0]?.id, 'legacy-1');
    assert.equal(defaultWorkspaceFallback.totalMatched, 1);
    assert.equal(defaultWorkspaceFallback.hasMore, false);

    await assert.rejects(
      () => cm.queryHistory('旧版', { projectId: 'folder-a' }),
      /版本较旧/u,
    );
    await assert.rejects(
      () => cm.queryHistory('旧版', { scope: 'miniapp' }),
      /版本较旧/u,
    );
    await assert.rejects(() => cm.locateHistoryEntry('legacy-1'), /版本较旧/u);
  });

  it('surfaces HISTORY_UNAVAILABLE terminalNotice and forwards openMiniApp artifactId + mode-scoped resolveSystemPath', async () => {
    const dataDir = makeDataDir();
    const capturedBodies: Array<{
      path: string;
      body: Record<string, unknown>;
    }> = [];

    const srv = await startMockCoreServer({
      ownerToken: 'tok-art-1',
      onRequest: (req, res, url) => {
        if (
          req.method === 'GET' &&
          url.pathname === '/v1/sessions/child-failed/messages'
        ) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                code: 'HISTORY_UNAVAILABLE',
                message:
                  '会话 "child-failed" 的历史记录当前不可用（核心服务未连接实时运行时）。',
                details: {
                  terminalNotice:
                    '该子会话未产出最终答复（执行失败：子任务超时）。',
                },
              },
            }),
          );
          return true;
        }
        if (
          req.method === 'POST' &&
          (url.pathname === '/v1/artifacts/art-1/open' ||
            url.pathname === '/v1/miniapps/demo-app/open')
        ) {
          const chunks: Buffer[] = [];
          req.on('data', (c: Buffer) => chunks.push(c));
          req.on('end', () => {
            const parsed =
              chunks.length > 0
                ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
                    string,
                    unknown
                  >)
                : {};
            capturedBodies.push({ path: url.pathname, body: parsed });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            if (url.pathname.includes('/artifacts/')) {
              res.end(
                JSON.stringify({
                  mode: parsed.mode ?? 'system',
                  artifactId: 'art-1',
                  appId: 'demo-app',
                  title: 'Report',
                  authorized: true,
                }),
              );
            } else {
              res.end(JSON.stringify({ viewToken: 'vt-bound-1' }));
            }
          });
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);
    writeIpcDescriptor(dataDir, srv.port, 'tok-art-1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);
    await cm.ensureRunning();

    await assert.rejects(
      () => cm.readMessages('child-failed'),
      (err: unknown) =>
        err instanceof CoreHttpError &&
        err.errorCode === 'HISTORY_UNAVAILABLE' &&
        err.message.includes(
          '该子会话未产出最终答复（执行失败：子任务超时）。',
        ),
    );

    await cm.openArtifact('art-1', 'miniapp');
    await cm.openArtifact('art-1', 'system');
    await cm.openMiniApp('demo-app', { artifactId: 'art-1' });

    const miniAppOpenBody = capturedBodies.find(
      (b) => b.path === '/v1/artifacts/art-1/open' && b.body.mode === 'miniapp',
    );
    assert.equal(
      miniAppOpenBody?.body.resolveSystemPath,
      undefined,
      'miniapp open must not request resolveSystemPath',
    );
    const sysOpenBody = capturedBodies.find(
      (b) => b.path === '/v1/artifacts/art-1/open' && b.body.mode === 'system',
    );
    assert.equal(
      sysOpenBody?.body.resolveSystemPath,
      true,
      'system open must request resolveSystemPath',
    );
    const boundMiniAppBody = capturedBodies.find(
      (b) => b.path === '/v1/miniapps/demo-app/open',
    );
    assert.equal(
      boundMiniAppBody?.body.artifactId,
      'art-1',
      'openMiniApp must forward artifactId to Core',
    );
  });

  it('subscribeEvents emits resync-required on HTTP 410 and 409, clears stale cursor, and resumes at live edge', async () => {
    const dataDir = makeDataDir();
    const seenEventPaths: string[] = [];
    let nextStatus: 410 | 409 | 200 = 410;

    const srv = await startMockCoreServer({
      ownerToken: 'tok-resync-1',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          seenEventPaths.push(url.pathname + url.search);
          if (nextStatus === 410 || nextStatus === 409) {
            const status = nextStatus;
            nextStatus = 200;
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  code:
                    status === 410
                      ? 'CURSOR_EXPIRED'
                      : 'CURSOR_RESYNC_REQUIRED',
                  message: `Simulated HTTP ${status}`,
                },
              }),
            );
            return true;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ type: 'notice.read', noticeId: 'n-live', cursor: 'ev-ep1-1005', at: new Date().toISOString() })}\n\n`,
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);
    writeIpcDescriptor(dataDir, srv.port, 'tok-resync-1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    const resyncSignals: Array<{
      type: string;
      reason: string;
      statusCode?: number;
      lastCursor?: string;
    }> = [];
    const received: string[] = [];

    const unsub1 = cm.subscribeEvents(
      { afterCursor: 'ev-ep1-1001' },
      (ev) => {
        if (ev.cursor) received.push(ev.cursor);
      },
      {
        onResyncRequired: (signal) => resyncSignals.push(signal),
      },
    );

    await waitFor(
      () => resyncSignals.length >= 1 && received.includes('ev-ep1-1005'),
    );
    assert.equal(resyncSignals[0]?.type, 'resync-required');
    assert.equal(resyncSignals[0]?.reason, 'cursor-expired');
    assert.equal(resyncSignals[0]?.statusCode, 410);
    assert.equal(resyncSignals[0]?.lastCursor, 'ev-ep1-1001');
    assert.deepEqual(seenEventPaths, [
      '/v1/events?afterCursor=ev-ep1-1001',
      '/v1/events',
    ]);
    unsub1();

    // Now verify HTTP 409 (e.g. stale epoch / cursor ahead) also emits resync-required.
    seenEventPaths.length = 0;
    resyncSignals.length = 0;
    received.length = 0;
    nextStatus = 409;

    const unsub2 = cm.subscribeEvents(
      { afterCursor: 'ev-stale-1001' },
      (ev) => {
        if (ev.cursor) received.push(ev.cursor);
      },
      {
        onResyncRequired: (signal) => resyncSignals.push(signal),
      },
    );

    await waitFor(
      () => resyncSignals.length >= 1 && received.includes('ev-ep1-1005'),
    );
    assert.equal(resyncSignals[0]?.type, 'resync-required');
    assert.equal(resyncSignals[0]?.reason, 'cursor-resync-required');
    assert.equal(resyncSignals[0]?.statusCode, 409);
    assert.equal(resyncSignals[0]?.lastCursor, 'ev-stale-1001');
    assert.deepEqual(seenEventPaths, [
      '/v1/events?afterCursor=ev-stale-1001',
      '/v1/events',
    ]);
    unsub2();
  });

  it('subscribeEvents detects Core instance change, discards stale cursor, and emits resync-required', async () => {
    const dataDir = makeDataDir();
    let srv1SseRes: http.ServerResponse | undefined;
    const srv2EventPaths: string[] = [];

    const srv1 = await startMockCoreServer({
      ownerToken: 'tok-inst-1',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          srv1SseRes = res;
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ type: 'notice.read', noticeId: 'n-1', cursor: 'ev-inst1-1001', at: new Date().toISOString() })}\n\n`,
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv1);
    writeIpcDescriptor(dataDir, srv1.port, 'tok-inst-1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    const cursors: string[] = [];
    const resyncSignals: Array<{
      type: string;
      reason: string;
      lastCursor?: string;
    }> = [];

    const unsub = cm.subscribeEvents(
      {},
      (ev) => {
        if (ev.cursor) cursors.push(ev.cursor);
      },
      {
        onResyncRequired: (signal) => resyncSignals.push(signal),
      },
    );

    await waitFor(() => cursors.includes('ev-inst1-1001'));
    assert.equal(resyncSignals.length, 0);

    // Replace srv1 with a brand-new Core instance (new port + new ownerToken).
    const srv2 = await startMockCoreServer({
      ownerToken: 'tok-inst-2',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          srv2EventPaths.push(url.pathname + url.search);
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ type: 'notice.read', noticeId: 'n-2', cursor: 'ev-inst2-2001', at: new Date().toISOString() })}\n\n`,
          );
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv2);
    writeIpcDescriptor(dataDir, srv2.port, 'tok-inst-2');
    srv1SseRes?.end();
    await srv1.close();

    await waitFor(
      () => resyncSignals.length >= 1 && cursors.includes('ev-inst2-2001'),
    );
    assert.equal(resyncSignals[0]?.type, 'resync-required');
    assert.equal(resyncSignals[0]?.reason, 'core-instance-changed');
    assert.equal(resyncSignals[0]?.lastCursor, 'ev-inst1-1001');
    assert.deepEqual(
      srv2EventPaths,
      ['/v1/events'],
      'instance change must discard stale cursor instead of sending old afterCursor to new Core',
    );

    unsub();
  });

  it('subscribeEvents forwards ephemeral frames without cursor and never overwrites lastCursor from ephemeral frames', async () => {
    const dataDir = makeDataDir();
    const seenEventPaths: string[] = [];
    let attempt = 0;

    const srv = await startMockCoreServer({
      ownerToken: 'tok-eph-1',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          attempt += 1;
          seenEventPaths.push(url.pathname + url.search);
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (attempt === 1) {
            // 1. Durable event advances lastCursor to ev-ep1-1002
            res.write(
              `data: ${JSON.stringify({ type: 'notice.read', noticeId: 'd-1', cursor: 'ev-ep1-1002', at: new Date().toISOString() })}\n\n`,
            );
            // 2. Ephemeral message.delta with NO cursor must still be delivered
            res.write(
              `data: ${JSON.stringify({ type: 'message.delta', source: { kind: 'bunny' }, segmentId: 'seg-1', messageId: 'm-1', text: 'hello', at: new Date().toISOString() })}\n\n`,
            );
            // 3. Even a hypothetical ephemeral frame carrying a bogus cursor MUST NOT overwrite lastCursor
            res.write(
              `data: ${JSON.stringify({ type: 'worker.occupancy.changed', cursor: 'ev-bogus-9999', occupancy: { updatedAt: new Date().toISOString(), globalActive: 0, globalMirroredActive: 0, globalLimit: 4, queuedCount: 0, waitingCount: 0, buckets: [] }, at: new Date().toISOString() })}\n\n`,
            );
            // Close stream to trigger reconnect with lastCursor
            res.end();
          } else {
            res.write(
              `data: ${JSON.stringify({ type: 'notice.read', noticeId: 'd-2', cursor: 'ev-ep1-1003', at: new Date().toISOString() })}\n\n`,
            );
          }
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);
    writeIpcDescriptor(dataDir, srv.port, 'tok-eph-1');

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    const receivedTypes: string[] = [];
    const unsub = cm.subscribeEvents({}, (ev) => {
      receivedTypes.push(ev.type);
    });

    await waitFor(
      () => seenEventPaths.length >= 2 && receivedTypes.length >= 4,
    );
    assert.deepEqual(receivedTypes.slice(0, 4), [
      'notice.read',
      'message.delta',
      'worker.occupancy.changed',
      'notice.read',
    ]);
    assert.equal(
      seenEventPaths[1],
      '/v1/events?afterCursor=ev-ep1-1002',
      'reconnect must resume from last durable cursor, never overwritten by ephemeral frames',
    );
    unsub();
  });
});

class FakeChildProcess extends EventEmitter {
  readonly pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly killCalls: Array<NodeJS.Signals | number | undefined> = [];

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killCalls.push(signal);
    return true;
  }

  simulateExit(
    code: number | null = 0,
    signal: NodeJS.Signals | null = null,
  ): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }
}

function attachOwnedSidecarForTest(
  cm: CoreManager,
  child: ChildProcess,
  descriptor?: {
    readonly schemaVersion: 1;
    readonly pid: number;
    readonly origin: string;
    readonly port: number;
    readonly ownerToken: string;
  },
): void {
  const internal = cm as unknown as {
    child: ChildProcess | undefined;
    descriptor: typeof descriptor;
    ownedSidecar: boolean;
  };
  internal.child = child;
  internal.descriptor = descriptor;
  internal.ownedSidecar = true;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

describe('CoreManager Windows shutdown budget and process-tree fallback kill', () => {
  const cleanupDirs: string[] = [];
  const cleanupServers: MockCoreServer[] = [];
  const cleanupPids: number[] = [];

  function makeDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'tiny-bunny-cm-stop-test-'));
    cleanupDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (cleanupPids.length > 0) {
      const pid = cleanupPids.pop();
      if (pid && isPidAlive(pid)) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // already exited
          }
        }
      }
    }
    while (cleanupServers.length > 0) {
      const server = cleanupServers.pop();
      if (server) await server.close();
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('on win32, CoreManager.stop() skips the 1,200ms SIGTERM timer after POST /v1/shutdown succeeds and lets a 1,800ms shutdown exit cleanly', async () => {
    const dataDir = makeDataDir();
    const fakeChild = new FakeChildProcess(42_420);
    const taskkillCalls: Array<{
      file: string;
      args: readonly string[];
      windowsHide: boolean;
    }> = [];

    const srv = await startMockCoreServer({
      ownerToken: 'tok-win-grace',
      onRequest: (req, res, url) => {
        if (req.method === 'POST' && url.pathname === '/v1/shutdown') {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          // Simulate Core awaiting runtimeEventPump (1,500ms) + workers.close() (300ms) = 1,800ms.
          setTimeout(() => {
            rmSync(path.join(dataDir, 'ipc.json'), { force: true });
            fakeChild.simulateExit(0, null);
          }, 1_800);
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);

    const descriptor = {
      schemaVersion: 1 as const,
      pid: fakeChild.pid,
      origin: `http://127.0.0.1:${srv.port}`,
      port: srv.port,
      ownerToken: 'tok-win-grace',
    };
    writeFileSync(
      path.join(dataDir, 'ipc.json'),
      JSON.stringify(descriptor),
      'utf8',
    );

    const cm = new CoreManager({ dataDir });
    attachOwnedSidecarForTest(
      cm,
      fakeChild as unknown as ChildProcess,
      descriptor,
    );

    await cm.stop({
      platform: 'win32',
      processTreeDeps: {
        platform: 'win32',
        env: { SystemRoot: 'D:\\Windows' },
        execFileAsync: async (file, args, options) => {
          taskkillCalls.push({
            file,
            args,
            windowsHide: options.windowsHide,
          });
        },
      },
    });

    assert.equal(
      srv.requests.filter(
        (r) => r.method === 'POST' && r.path === '/v1/shutdown',
      ).length,
      1,
      'stop() must send POST /v1/shutdown',
    );
    assert.deepEqual(
      fakeChild.killCalls,
      [],
      'win32 stop() must NOT send SIGTERM at 1,200ms after POST /v1/shutdown succeeds',
    );
    assert.deepEqual(
      taskkillCalls,
      [],
      'clean 1,800ms exit must not trigger forced taskkill escalation',
    );
    assert.equal(existsSync(path.join(dataDir, 'ipc.json')), false);
  });

  it('on win32, CoreManager.stop() escalates to taskkill.exe /PID <pid> /T /F with windowsHide and removes matching ipc.json', async () => {
    const dataDir = makeDataDir();
    const fakeChild = new FakeChildProcess(51_510);
    const taskkillCalls: Array<{
      file: string;
      args: readonly string[];
      windowsHide: boolean;
    }> = [];

    const srv = await startMockCoreServer({
      ownerToken: 'tok-win-hung',
      onRequest: (req, res, url) => {
        if (req.method === 'POST' && url.pathname === '/v1/shutdown') {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          // Core hangs and ignores shutdown.
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);

    const descriptor = {
      schemaVersion: 1 as const,
      pid: fakeChild.pid,
      origin: `http://127.0.0.1:${srv.port}`,
      port: srv.port,
      ownerToken: 'tok-win-hung',
    };
    writeFileSync(
      path.join(dataDir, 'ipc.json'),
      JSON.stringify(descriptor),
      'utf8',
    );

    const cm = new CoreManager({ dataDir });
    attachOwnedSidecarForTest(
      cm,
      fakeChild as unknown as ChildProcess,
      descriptor,
    );

    await cm.stop({
      platform: 'win32',
      shutdownWaitMs: 120,
      finalWaitMs: 500,
      processTreeDeps: {
        platform: 'win32',
        env: { systemroot: 'E:\\WinOS' },
        execFileAsync: async (file, args, options) => {
          taskkillCalls.push({
            file,
            args,
            windowsHide: options.windowsHide,
          });
          fakeChild.simulateExit(1, null);
        },
      },
    });

    assert.equal(taskkillCalls.length, 1);
    assert.equal(taskkillCalls[0]?.file, 'E:\\WinOS\\System32\\taskkill.exe');
    assert.deepEqual(taskkillCalls[0]?.args, [
      '/PID',
      String(fakeChild.pid),
      '/T',
      '/F',
    ]);
    assert.equal(taskkillCalls[0]?.windowsHide, true);
    assert.deepEqual(fakeChild.killCalls, []);
    assert.equal(
      existsSync(path.join(dataDir, 'ipc.json')),
      false,
      'forced kill must remove stale ipc.json matching terminated child pid and ownerToken',
    );
  });

  it('on win32, CoreManager.stop() preserves ipc.json on forced kill when pid or ownerToken no longer matches', async () => {
    const dataDir = makeDataDir();
    const fakeChild = new FakeChildProcess(52_520);

    const srv = await startMockCoreServer({
      ownerToken: 'tok-old-owner',
      onRequest: (req, res, url) => {
        if (req.method === 'POST' && url.pathname === '/v1/shutdown') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'failed' }));
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);

    const descriptor = {
      schemaVersion: 1 as const,
      pid: fakeChild.pid,
      origin: `http://127.0.0.1:${srv.port}`,
      port: srv.port,
      ownerToken: 'tok-old-owner',
    };
    // Write a newer Core instance's ipc.json with a different ownerToken.
    const newerDescriptor = {
      schemaVersion: 1 as const,
      pid: fakeChild.pid,
      origin: `http://127.0.0.1:${srv.port}`,
      port: srv.port,
      ownerToken: 'tok-new-owner',
    };
    writeFileSync(
      path.join(dataDir, 'ipc.json'),
      JSON.stringify(newerDescriptor),
      'utf8',
    );

    const cm = new CoreManager({ dataDir });
    attachOwnedSidecarForTest(
      cm,
      fakeChild as unknown as ChildProcess,
      descriptor,
    );

    await cm.stop({
      platform: 'win32',
      finalWaitMs: 500,
      processTreeDeps: {
        platform: 'win32',
        execFileAsync: async () => {
          fakeChild.simulateExit(1, null);
        },
      },
    });

    assert.equal(
      existsSync(path.join(dataDir, 'ipc.json')),
      true,
      'ipc.json belonging to a different ownerToken must not be deleted',
    );
    assert.equal(
      JSON.parse(readFileSync(path.join(dataDir, 'ipc.json'), 'utf8'))
        .ownerToken,
      'tok-new-owner',
    );
  });

  it('terminateProcessTree falls back to child.kill(SIGKILL) when taskkill.exe fails on win32 and resolves SystemRoot safely', async () => {
    assert.equal(
      resolveWindowsTaskkillPath({ SystemRoot: 'C:\\Windows' }),
      'C:\\Windows\\System32\\taskkill.exe',
    );
    assert.equal(
      resolveWindowsTaskkillPath({ SystemRoot: 'relative\\path' }),
      'C:\\Windows\\System32\\taskkill.exe',
    );

    const fakeChild = new FakeChildProcess(61_610);
    await terminateProcessTree(fakeChild, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      execFileAsync: async () => {
        throw new Error('taskkill failed');
      },
    });

    assert.deepEqual(fakeChild.killCalls, ['SIGKILL']);
  });

  it('POSIX process-tree helpers signal -pid first and fall back to direct child.kill when process group fails', async () => {
    const fakeChild1 = new FakeChildProcess(71_710);
    const signaledPids: Array<{ pid: number; signal: unknown }> = [];

    signalPosixProcessTree(fakeChild1, 'SIGTERM', {
      platform: 'linux',
      killProcess: (pid, signal) => {
        signaledPids.push({ pid, signal });
        return true;
      },
    });
    await terminateProcessTree(fakeChild1, {
      platform: 'linux',
      killProcess: (pid, signal) => {
        signaledPids.push({ pid, signal });
        return true;
      },
    });

    assert.deepEqual(signaledPids, [
      { pid: -71_710, signal: 'SIGTERM' },
      { pid: -71_710, signal: 'SIGKILL' },
    ]);
    assert.deepEqual(fakeChild1.killCalls, []);

    const fakeChild2 = new FakeChildProcess(72_720);
    await terminateProcessTree(fakeChild2, {
      platform: 'linux',
      killProcess: () => {
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      },
    });
    assert.deepEqual(fakeChild2.killCalls, ['SIGKILL']);
  });

  it('terminateChildAndWait uses taskkill /PID /T /F on win32 without bare SIGTERM and cleans up owned ipc.json', async () => {
    const dataDir = makeDataDir();
    const ipcPath = path.join(dataDir, 'ipc.json');
    const fakeChild = new FakeChildProcess(81_810);
    writeFileSync(
      ipcPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: fakeChild.pid,
        origin: 'http://127.0.0.1:43210',
        port: 43210,
        ownerToken: 'tok-abort-win',
      }),
      'utf8',
    );

    const taskkillCalls: Array<{
      file: string;
      args: readonly string[];
      windowsHide: boolean;
    }> = [];

    const exited = await terminateChildAndWait(
      fakeChild as unknown as ChildProcess,
      500,
      500,
      {
        ipcPath,
        expectedPid: fakeChild.pid,
        expectedOwnerToken: 'tok-abort-win',
        processTreeDeps: {
          platform: 'win32',
          env: { SystemRoot: 'C:\\Windows' },
          execFileAsync: async (file, args, options) => {
            taskkillCalls.push({
              file,
              args,
              windowsHide: options.windowsHide,
            });
            fakeChild.simulateExit(1, null);
          },
        },
      },
    );

    assert.equal(exited, true);
    assert.deepEqual(
      fakeChild.killCalls,
      [],
      'win32 startup abort must not call bare child.kill(SIGTERM)',
    );
    assert.equal(taskkillCalls.length, 1);
    assert.equal(taskkillCalls[0]?.file, 'C:\\Windows\\System32\\taskkill.exe');
    assert.deepEqual(taskkillCalls[0]?.args, [
      '/PID',
      String(fakeChild.pid),
      '/T',
      '/F',
    ]);
    assert.equal(taskkillCalls[0]?.windowsHide, true);
    assert.equal(existsSync(ipcPath), false);
  });

  it('CoreManager.stop() subtracts POST /v1/shutdown elapsed time from the total monotonic shutdown budget', async () => {
    const dataDir = makeDataDir();
    const fakeChild = new FakeChildProcess(82_820);
    let taskkillInvokedAt: number | undefined;

    const srv = await startMockCoreServer({
      ownerToken: 'tok-win-budget',
      onRequest: (req, res, url) => {
        if (req.method === 'POST' && url.pathname === '/v1/shutdown') {
          // Simulate a slow /v1/shutdown response consuming ~220ms of the budget.
          setTimeout(() => {
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          }, 220);
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);

    const descriptor = {
      schemaVersion: 1 as const,
      pid: fakeChild.pid,
      origin: `http://127.0.0.1:${srv.port}`,
      port: srv.port,
      ownerToken: 'tok-win-budget',
    };
    writeFileSync(
      path.join(dataDir, 'ipc.json'),
      JSON.stringify(descriptor),
      'utf8',
    );

    const cm = new CoreManager({ dataDir });
    attachOwnedSidecarForTest(
      cm,
      fakeChild as unknown as ChildProcess,
      descriptor,
    );

    const startedAt = performance.now();
    await cm.stop({
      platform: 'win32',
      totalBudgetMs: 600,
      shutdownWaitMs: 500,
      finalWaitMs: 180,
      processTreeDeps: {
        platform: 'win32',
        execFileAsync: async () => {
          taskkillInvokedAt = performance.now() - startedAt;
          fakeChild.simulateExit(1, null);
        },
      },
    });
    const totalElapsedMs = performance.now() - startedAt;

    assert.ok(
      taskkillInvokedAt !== undefined,
      'taskkill.exe must be invoked when Core ignores shutdown',
    );
    // Without monotonic budget clamping, taskkill would fire at ~220 + 500 = 720ms.
    // With clamping (600 - 220 - 180 = 200ms grace), it fires around ~420ms.
    assert.ok(
      taskkillInvokedAt < 580,
      `expected monotonic budget to clamp grace window before 580ms, got ${Math.round(taskkillInvokedAt)}ms`,
    );
    assert.ok(
      totalElapsedMs < 650,
      `expected total stop() duration to stay within budget, got ${Math.round(totalElapsedMs)}ms`,
    );
    assert.equal(existsSync(path.join(dataDir, 'ipc.json')), false);
  });

  it('on win32, terminateChildAndWait aligns taskkill timeout below killMs so hung taskkill falls back to SIGKILL and cleans ipc.json', async () => {
    const dataDir = makeDataDir();
    const ipcPath = path.join(dataDir, 'ipc.json');
    const fakeChild = new FakeChildProcess(83_830);
    fakeChild.kill = (signal) => {
      fakeChild.killCalls.push(signal);
      if (signal === 'SIGKILL') {
        fakeChild.simulateExit(1, 'SIGKILL');
      }
      return true;
    };
    writeFileSync(
      ipcPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: fakeChild.pid,
        origin: 'http://127.0.0.1:43212',
        port: 43212,
        ownerToken: 'tok-hang-abort',
      }),
      'utf8',
    );

    const observedTimeouts: number[] = [];
    const killMs = 240;
    const exited = await terminateChildAndWait(
      fakeChild as unknown as ChildProcess,
      500,
      killMs,
      {
        ipcPath,
        expectedPid: fakeChild.pid,
        expectedOwnerToken: 'tok-hang-abort',
        processTreeDeps: {
          platform: 'win32',
          execFileAsync: async (_file, _args, options) => {
            observedTimeouts.push(options.timeout);
            // Simulate a hung taskkill.exe that never resolves on its own.
            await new Promise<void>(() => {});
          },
        },
      },
    );

    assert.equal(exited, true);
    assert.deepEqual(observedTimeouts, [computeTaskkillTimeoutMs(killMs)]);
    assert.ok(
      (observedTimeouts[0] ?? 0) < killMs,
      'taskkill timeout must be strictly shorter than killMs wait window',
    );
    assert.deepEqual(fakeChild.killCalls, ['SIGKILL']);
    assert.equal(existsSync(ipcPath), false);
  });

  it('on win32, CoreManager.stop() aligns taskkill timeout below finalWaitMs so hung taskkill falls back to SIGKILL without false timeout error', async () => {
    const dataDir = makeDataDir();
    const fakeChild = new FakeChildProcess(84_840);
    fakeChild.kill = (signal) => {
      fakeChild.killCalls.push(signal);
      if (signal === 'SIGKILL') {
        fakeChild.simulateExit(1, 'SIGKILL');
      }
      return true;
    };

    const srv = await startMockCoreServer({
      ownerToken: 'tok-hang-stop',
      onRequest: (req, res, url) => {
        if (req.method === 'POST' && url.pathname === '/v1/shutdown') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'shutdown failed' }));
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);

    const descriptor = {
      schemaVersion: 1 as const,
      pid: fakeChild.pid,
      origin: `http://127.0.0.1:${srv.port}`,
      port: srv.port,
      ownerToken: 'tok-hang-stop',
    };
    writeFileSync(
      path.join(dataDir, 'ipc.json'),
      JSON.stringify(descriptor),
      'utf8',
    );

    const cm = new CoreManager({ dataDir });
    attachOwnedSidecarForTest(
      cm,
      fakeChild as unknown as ChildProcess,
      descriptor,
    );

    const observedTimeouts: number[] = [];
    const finalWaitMs = 240;
    await cm.stop({
      platform: 'win32',
      finalWaitMs,
      processTreeDeps: {
        platform: 'win32',
        execFileAsync: async (_file, _args, options) => {
          observedTimeouts.push(options.timeout);
          // Simulate a hung taskkill.exe that never resolves on its own.
          await new Promise<void>(() => {});
        },
      },
    });

    assert.deepEqual(observedTimeouts, [computeTaskkillTimeoutMs(finalWaitMs)]);
    assert.ok(
      (observedTimeouts[0] ?? 0) < finalWaitMs,
      'taskkill timeout must be strictly shorter than finalWaitMs wait window',
    );
    assert.deepEqual(fakeChild.killCalls, ['SIGKILL']);
    assert.equal(existsSync(path.join(dataDir, 'ipc.json')), false);
  });

  it('computeTaskkillTimeoutMs and terminateProcessTree clamp fractional (0, 1) timeouts to 1ms instead of 0 or 10_000ms', async () => {
    assert.equal(computeTaskkillTimeoutMs(2_000, 0.5), 1);
    assert.equal(computeTaskkillTimeoutMs(2_000, 0.01), 1);
    assert.equal(computeTaskkillTimeoutMs(1, 0.5), 1);

    const fakeChild = new FakeChildProcess(84_841);
    const observedTimeouts: number[] = [];
    await terminateProcessTree(fakeChild, {
      platform: 'win32',
      taskkillTimeoutMs: computeTaskkillTimeoutMs(2_000, 0.5),
      execFileAsync: async (_file, _args, options) => {
        observedTimeouts.push(options.timeout);
      },
    });
    await terminateProcessTree(fakeChild, {
      platform: 'win32',
      taskkillTimeoutMs: 0.25,
      execFileAsync: async (_file, _args, options) => {
        observedTimeouts.push(options.timeout);
      },
    });
    assert.deepEqual(observedTimeouts, [1, 1]);
  });

  it('CoreManager.stop() preserves ipc.json when forced termination does not cause child exit', async () => {
    const dataDir = makeDataDir();
    const fakeChild = new FakeChildProcess(84_842);
    // Child ignores SIGKILL and never emits exit.
    fakeChild.kill = (signal) => {
      fakeChild.killCalls.push(signal);
      return true;
    };

    const srv = await startMockCoreServer({
      ownerToken: 'tok-no-exit',
      onRequest: (req, res, url) => {
        if (req.method === 'POST' && url.pathname === '/v1/shutdown') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'shutdown failed' }));
          return true;
        }
        return false;
      },
    });
    cleanupServers.push(srv);

    const descriptor = {
      schemaVersion: 1 as const,
      pid: fakeChild.pid,
      origin: `http://127.0.0.1:${srv.port}`,
      port: srv.port,
      ownerToken: 'tok-no-exit',
    };
    const ipcPath = path.join(dataDir, 'ipc.json');
    writeFileSync(ipcPath, JSON.stringify(descriptor), 'utf8');

    const cm = new CoreManager({ dataDir });
    attachOwnedSidecarForTest(
      cm,
      fakeChild as unknown as ChildProcess,
      descriptor,
    );

    await assert.rejects(
      () =>
        cm.stop({
          platform: 'win32',
          finalWaitMs: 60,
          processTreeDeps: {
            platform: 'win32',
            execFileAsync: async () => {
              throw new Error('taskkill failed');
            },
          },
        }),
      /did not exit after SIGKILL/,
    );
    assert.equal(existsSync(ipcPath), true);
  });

  it('CoreManager.stop() never terminates an externally managed Core daemon (ownedSidecar = false)', async () => {
    const dataDir = makeDataDir();
    const srv = await startMockCoreServer({ ownerToken: 'tok-external' });
    cleanupServers.push(srv);
    writeIpcDescriptor(dataDir, srv.port, 'tok-external');

    const cm = new CoreManager({ dataDir });
    await cm.ensureRunning();
    await cm.stop();

    assert.equal(
      srv.requests.filter((r) => r.path === '/v1/shutdown').length,
      0,
      'external Core daemon must not receive /v1/shutdown on stop()',
    );
    assert.equal(existsSync(path.join(dataDir, 'ipc.json')), true);
  });

  it('removeIpcDescriptorIfOwned only unlinks when both pid and ownerToken match', () => {
    const dataDir = makeDataDir();
    const ipcPath = path.join(dataDir, 'ipc.json');
    writeFileSync(
      ipcPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: 12_345,
        origin: 'http://127.0.0.1:41234',
        port: 41234,
        ownerToken: 'tok-exact',
      }),
      'utf8',
    );

    assert.equal(
      removeIpcDescriptorIfOwned(ipcPath, 99_999, 'tok-exact'),
      false,
    );
    assert.equal(
      removeIpcDescriptorIfOwned(ipcPath, 12_345, 'tok-wrong'),
      false,
    );
    assert.equal(existsSync(ipcPath), true);
    assert.equal(
      removeIpcDescriptorIfOwned(ipcPath, 12_345, 'tok-exact'),
      true,
    );
    assert.equal(existsSync(ipcPath), false);
  });

  if (process.platform !== 'win32') {
    it('on POSIX, forced CoreManager.stop() terminates both detached Core child and spawned grandchild processes', async () => {
      const dataDir = makeDataDir();
      const grandchildPidFile = path.join(dataDir, 'grandchild.pid');
      const childScript = `
        const { spawn } = require('node:child_process');
        const { writeFileSync } = require('node:fs');
        process.on('SIGTERM', () => {});
        const grand = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 10000);'], {
          stdio: 'ignore',
        });
        writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grand.pid), 'utf8');
        setInterval(() => {}, 10000);
      `;

      const child = spawn(process.execPath, ['-e', childScript], {
        detached: true,
        stdio: 'ignore',
      });
      assert.ok(child.pid, 'spawned child must have a pid');
      cleanupPids.push(child.pid);

      await waitFor(() => existsSync(grandchildPidFile));
      const grandchildPid = Number.parseInt(
        readFileSync(grandchildPidFile, 'utf8').trim(),
        10,
      );
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      cleanupPids.push(grandchildPid);
      assert.equal(isPidAlive(grandchildPid), true);

      const srv = await startMockCoreServer({
        ownerToken: 'tok-posix-tree',
        onRequest: (req, res, url) => {
          if (req.method === 'POST' && url.pathname === '/v1/shutdown') {
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return true;
          }
          return false;
        },
      });
      cleanupServers.push(srv);

      const descriptor = {
        schemaVersion: 1 as const,
        pid: child.pid,
        origin: `http://127.0.0.1:${srv.port}`,
        port: srv.port,
        ownerToken: 'tok-posix-tree',
      };
      writeFileSync(
        path.join(dataDir, 'ipc.json'),
        JSON.stringify(descriptor),
        'utf8',
      );

      const cm = new CoreManager({ dataDir });
      attachOwnedSidecarForTest(cm, child, descriptor);

      await cm.stop({
        sigtermDelayMs: 50,
        shutdownWaitMs: 120,
        finalWaitMs: 1_500,
      });

      await waitFor(() => !isPidAlive(grandchildPid), 3_000);
      assert.equal(isPidAlive(child.pid), false);
      assert.equal(isPidAlive(grandchildPid), false);
      assert.equal(existsSync(path.join(dataDir, 'ipc.json')), false);
    });

    it('on POSIX, terminateChildAndWait terminates both detached child and grandchild processes and removes owned ipc.json', async () => {
      const dataDir = makeDataDir();
      const ipcPath = path.join(dataDir, 'ipc.json');
      const grandchildPidFile = path.join(dataDir, 'abort-grandchild.pid');
      const childScript = `
        const { spawn } = require('node:child_process');
        const { writeFileSync } = require('node:fs');
        process.on('SIGTERM', () => {});
        const grand = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 10000);'], {
          stdio: 'ignore',
        });
        writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grand.pid), 'utf8');
        setInterval(() => {}, 10000);
      `;

      const child = spawn(process.execPath, ['-e', childScript], {
        detached: true,
        stdio: 'ignore',
      });
      assert.ok(child.pid, 'spawned child must have a pid');
      cleanupPids.push(child.pid);

      await waitFor(() => existsSync(grandchildPidFile));
      const grandchildPid = Number.parseInt(
        readFileSync(grandchildPidFile, 'utf8').trim(),
        10,
      );
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      cleanupPids.push(grandchildPid);
      assert.equal(isPidAlive(grandchildPid), true);

      writeFileSync(
        ipcPath,
        JSON.stringify({
          schemaVersion: 1,
          pid: child.pid,
          origin: 'http://127.0.0.1:43211',
          port: 43211,
          ownerToken: 'tok-abort-posix',
        }),
        'utf8',
      );

      const exited = await terminateChildAndWait(child, 80, 1_500, {
        ipcPath,
        expectedPid: child.pid,
        expectedOwnerToken: 'tok-abort-posix',
      });

      assert.equal(exited, true);
      await waitFor(() => !isPidAlive(grandchildPid), 3_000);
      assert.equal(isPidAlive(child.pid), false);
      assert.equal(isPidAlive(grandchildPid), false);
      assert.equal(existsSync(ipcPath), false);
    });
  }
});
