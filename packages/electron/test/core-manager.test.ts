import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { CoreHttpError, CoreManager } from '../src/core-manager.ts'

interface RecordedRequest {
  readonly method: string
  readonly path: string
  readonly auth: string | undefined
}

interface MockCoreServer {
  readonly server: http.Server
  readonly port: number
  readonly requests: RecordedRequest[]
  ownerToken: string
  close(): Promise<void>
  destroySockets(): void
}

async function startMockCoreServer(options: {
  ownerToken: string
  onRequest?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ) => boolean | Promise<boolean>
}): Promise<MockCoreServer> {
  const requests: RecordedRequest[] = []
  const sockets = new Set<import('node:net').Socket>()
  let currentToken = options.ownerToken

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const auth = req.headers.authorization
    requests.push({
      method: req.method ?? 'GET',
      path: url.pathname,
      auth,
    })

    if (auth !== `Bearer ${currentToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Invalid token' } }))
      return
    }

    if (options.onRequest) {
      const handled = await options.onRequest(req, res, url)
      if (handled) return
    }

    if (req.method === 'GET' && url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          mode: 'offline',
          cursor: '0',
          startedAt: new Date().toISOString(),
        }),
      )
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([]))
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not found' }))
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port

  return {
    server,
    port,
    requests,
    get ownerToken() {
      return currentToken
    },
    set ownerToken(next: string) {
      currentToken = next
    },
    destroySockets() {
      for (const socket of sockets) {
        socket.destroy()
      }
    },
    async close() {
      for (const socket of sockets) {
        socket.destroy()
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function writeIpcDescriptor(dataDir: string, port: number, ownerToken: string): void {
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
  )
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

describe('CoreManager probing and reactive retry', () => {
  const cleanupDirs: string[] = []
  const cleanupServers: MockCoreServer[] = []
  const cleanupManagers: CoreManager[] = []

  function makeDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'tiny-bunny-cm-test-'))
    cleanupDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (cleanupManagers.length > 0) {
      await cleanupManagers.pop()!.stop()
    }
    while (cleanupServers.length > 0) {
      await cleanupServers.pop()!.close()
    }
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('startup ensureRunning and attachOrSpawn probe GET /v1/health and never call GET /v1/snapshot', async () => {
    const dataDir = makeDataDir()
    const srv = await startMockCoreServer({ ownerToken: 'tok-1' })
    cleanupServers.push(srv)
    writeIpcDescriptor(dataDir, srv.port, 'tok-1')

    const cm = new CoreManager({ dataDir })
    cleanupManagers.push(cm)

    await cm.ensureRunning()
    assert.deepEqual(
      srv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health'],
    )
    assert.equal(srv.requests[0]?.auth, 'Bearer tok-1')

    // Calling ensureRunning() again explicitly verifies liveness with GET /v1/health.
    await cm.ensureRunning()
    assert.deepEqual(
      srv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'GET /v1/health'],
    )
    assert.equal(
      srv.requests.filter((r) => r.path === '/v1/snapshot').length,
      0,
    )
  })

  it('cached CoreManager.request issues zero /v1/snapshot and zero /v1/health probes', async () => {
    const dataDir = makeDataDir()
    const srv = await startMockCoreServer({ ownerToken: 'tok-cached' })
    cleanupServers.push(srv)
    writeIpcDescriptor(dataDir, srv.port, 'tok-cached')

    const cm = new CoreManager({ dataDir })
    cleanupManagers.push(cm)

    // First call attaches (1 GET /v1/health) then executes GET /v1/tasks.
    const first = await cm.listTasks()
    assert.deepEqual(first, [])
    assert.deepEqual(
      srv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'GET /v1/tasks'],
    )

    // Subsequent calls on cached descriptor issue zero probes.
    srv.requests.length = 0
    const second = await cm.listTasks()
    const third = await cm.listTasks()
    assert.deepEqual(second, [])
    assert.deepEqual(third, [])
    assert.deepEqual(
      srv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/tasks', 'GET /v1/tasks'],
    )
    assert.equal(srv.requests.filter((r) => r.path === '/v1/health').length, 0)
    assert.equal(srv.requests.filter((r) => r.path === '/v1/snapshot').length, 0)
  })

  it('request recovers from 401 credential rotation and dead daemon restart', async () => {
    const dataDir = makeDataDir()
    const srv1 = await startMockCoreServer({ ownerToken: 'tok-v1' })
    cleanupServers.push(srv1)
    writeIpcDescriptor(dataDir, srv1.port, 'tok-v1')

    const cm = new CoreManager({ dataDir })
    cleanupManagers.push(cm)

    await cm.listTasks()

    // 1. Simulate credential rotation (401 on cached token, new token in ipc.json).
    srv1.ownerToken = 'tok-v2'
    writeIpcDescriptor(dataDir, srv1.port, 'tok-v2')
    srv1.requests.length = 0

    await cm.listTasks()
    assert.deepEqual(
      srv1.requests.map((r) => `${r.method} ${r.path} (${r.auth})`),
      [
        'GET /v1/tasks (Bearer tok-v1)',
        'GET /v1/health (Bearer tok-v2)',
        'GET /v1/tasks (Bearer tok-v2)',
      ],
    )

    // 2. Simulate daemon death (ECONNREFUSED) + restart on a new port.
    await srv1.close()
    const srv2 = await startMockCoreServer({ ownerToken: 'tok-v3' })
    cleanupServers.push(srv2)
    writeIpcDescriptor(dataDir, srv2.port, 'tok-v3')

    await cm.listTasks()
    assert.deepEqual(
      srv2.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'GET /v1/tasks'],
    )
  })

  it('streamMiniAppAgentPost retries once on pre-stream 401 and ECONNREFUSED, but never after SSE headers', async () => {
    const dataDir = makeDataDir()
    let agentPostCount = 0
    let dropMidStream = false
    let pendingMidStreamResponse: http.ServerResponse | undefined

    const makeAgentHandler =
      () =>
      (req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean => {
        if (req.method === 'POST' && url.pathname === '/v1/miniapps/app-1/agent/run') {
          agentPostCount += 1
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.flushHeaders()
          res.write(
            `data: ${JSON.stringify({ type: 'event', event: { type: 'text_delta', delta: 'hi' } })}\n\n`,
          )
          if (dropMidStream) {
            pendingMidStreamResponse = res
            return true
          }
          res.write(
            `data: ${JSON.stringify({
              type: 'result',
              result: { sessionId: 's1', text: 'done' },
            })}\n\n`,
          )
          res.end()
          return true
        }
        return false
      }

    const srv1 = await startMockCoreServer({
      ownerToken: 'tok-a1',
      onRequest: makeAgentHandler(),
    })
    cleanupServers.push(srv1)
    writeIpcDescriptor(dataDir, srv1.port, 'tok-a1')

    const cm = new CoreManager({ dataDir })
    cleanupManagers.push(cm)

    // Prime cached descriptor.
    await cm.ensureRunning()

    // 1. Pre-stream 401 -> invalidates stale descriptor and retries once.
    srv1.ownerToken = 'tok-a2'
    writeIpcDescriptor(dataDir, srv1.port, 'tok-a2')
    const events1: unknown[] = []
    const res1 = await cm.streamMiniAppAgentRun(
      'app-1',
      { prompt: 'hello' } as never,
      (ev) => events1.push(ev),
    )
    assert.deepEqual(res1, { sessionId: 's1', text: 'done' })
    assert.equal(events1.length, 1)
    assert.equal(agentPostCount, 1)

    // 2. Pre-stream ECONNREFUSED -> invalidates stale descriptor and retries once on new daemon.
    await srv1.close()
    const srv2 = await startMockCoreServer({
      ownerToken: 'tok-a3',
      onRequest: makeAgentHandler(),
    })
    cleanupServers.push(srv2)
    writeIpcDescriptor(dataDir, srv2.port, 'tok-a3')

    const events2: unknown[] = []
    const res2 = await cm.streamMiniAppAgentRun(
      'app-1',
      { prompt: 'hello again' } as never,
      (ev) => events2.push(ev),
    )
    assert.deepEqual(res2, { sessionId: 's1', text: 'done' })
    assert.equal(events2.length, 1)
    assert.equal(agentPostCount, 2)

    // 3. Mid-stream drop AFTER SSE headers and an event frame arrive -> MUST NOT retry!
    dropMidStream = true
    const countBefore = agentPostCount
    const events3: unknown[] = []
    await assert.rejects(
      () =>
        cm.streamMiniAppAgentRun('app-1', { prompt: 'side effect' } as never, (ev) => {
          events3.push(ev)
          pendingMidStreamResponse?.socket?.destroy()
        }),
      (err: unknown) =>
        err instanceof CoreHttpError &&
        err.statusCode === 502 &&
        err.errorCode === 'AGENT_OUTCOME_UNKNOWN',
    )
    assert.equal(events3.length, 1)
    assert.equal(agentPostCount, countBefore + 1)
  })

  it('subscribeEvents and subscribeMiniAppSignals invalidate stale descriptor on transport error and reconnect', async () => {
    const dataDir = makeDataDir()

    const srv1 = await startMockCoreServer({
      ownerToken: 'tok-sse1',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({ type: 'connected', cursor: 'c1', at: new Date().toISOString() })}\n\n`,
          )
          return true
        }
        if (req.method === 'GET' && url.pathname === '/v1/miniapps/signals') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({ kind: 'opened', appId: 'app-old' })}\n\n`,
          )
          return true
        }
        return false
      },
    })
    cleanupServers.push(srv1)
    writeIpcDescriptor(dataDir, srv1.port, 'tok-sse1')

    const cm = new CoreManager({ dataDir })
    cleanupManagers.push(cm)

    const receivedEvents: string[] = []
    const receivedSignals: string[] = []

    const unsubEvents = cm.subscribeEvents({}, (ev) => receivedEvents.push(ev.cursor))
    const unsubSignals = cm.subscribeMiniAppSignals((sig) => receivedSignals.push(sig.appId))

    await waitFor(() => receivedEvents.includes('c1') && receivedSignals.includes('app-old'))

    // Kill srv1 abruptly (transport error) and start srv2 with new port/token.
    await srv1.close()

    const srv2 = await startMockCoreServer({
      ownerToken: 'tok-sse2',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({ type: 'connected', cursor: 'c2', at: new Date().toISOString() })}\n\n`,
          )
          return true
        }
        if (req.method === 'GET' && url.pathname === '/v1/miniapps/signals') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({ kind: 'opened', appId: 'app-new' })}\n\n`,
          )
          return true
        }
        return false
      },
    })
    cleanupServers.push(srv2)
    writeIpcDescriptor(dataDir, srv2.port, 'tok-sse2')

    await waitFor(() => receivedEvents.includes('c2') && receivedSignals.includes('app-new'))
    assert.equal(srv2.requests.filter((r) => r.path === '/v1/snapshot').length, 0)
    assert.ok(srv2.requests.some((r) => r.path === '/v1/health'))

    unsubEvents()
    unsubSignals()
  })

  it('concurrent recovery does not discard a freshly attached descriptor', async () => {
    const dataDir = makeDataDir()
    const srv1 = await startMockCoreServer({ ownerToken: 'tok-c1' })
    cleanupServers.push(srv1)
    writeIpcDescriptor(dataDir, srv1.port, 'tok-c1')

    const cm = new CoreManager({ dataDir })
    cleanupManagers.push(cm)
    await cm.ensureRunning()

    // Kill srv1 and bring up srv2.
    await srv1.close()
    const srv2 = await startMockCoreServer({ ownerToken: 'tok-c2' })
    cleanupServers.push(srv2)
    writeIpcDescriptor(dataDir, srv2.port, 'tok-c2')

    // Issue two concurrent requests against the dead cached descriptor.
    const [r1, r2] = await Promise.all([cm.listTasks(), cm.listTasks()])
    assert.deepEqual(r1, [])
    assert.deepEqual(r2, [])

    // Both recovered via a single attach (1 GET /v1/health on srv2), and descriptor remains cached.
    assert.equal(srv2.requests.filter((r) => r.path === '/v1/health').length, 1)
    assert.equal(srv2.requests.filter((r) => r.path === '/v1/tasks').length, 2)

    // Next call uses cached descriptor directly with zero probes.
    srv2.requests.length = 0
    await cm.listTasks()
    assert.deepEqual(
      srv2.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/tasks'],
    )
  })

  it('non-idempotent writes do not retry on ECONNRESET but invalidate stale descriptor; idempotent writes with requestId retry safely', async () => {
    const dataDir = makeDataDir()
    let wishCount = 0
    let sendMsgAttempts = 0
    let agentRunCount = 0
    let dropNextWrite = true

    const srv1 = await startMockCoreServer({
      ownerToken: 'tok-w1',
      onRequest: (req, res, url) => {
        if (req.method === 'POST' && url.pathname === '/v1/wish') {
          wishCount += 1
          if (dropNextWrite) {
            dropNextWrite = false
            req.socket.destroy()
            return true
          }
          res.writeHead(204)
          res.end()
          return true
        }
        if (req.method === 'POST' && url.pathname === '/v1/conversations/bunny/messages') {
          sendMsgAttempts += 1
          if (sendMsgAttempts === 1) {
            req.socket.destroy()
            return true
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ mode: 'started', requestId: 'req-idempotent-1' }))
          return true
        }
        if (req.method === 'POST' && url.pathname === '/v1/miniapps/app-1/agent/run') {
          agentRunCount += 1
          req.socket.destroy()
          return true
        }
        return false
      },
    })
    cleanupServers.push(srv1)
    writeIpcDescriptor(dataDir, srv1.port, 'tok-w1')

    const cm = new CoreManager({ dataDir })
    cleanupManagers.push(cm)
    await cm.ensureRunning()

    // 1. Non-idempotent POST /v1/wish encountering ECONNRESET MUST NOT auto-retry.
    await assert.rejects(() => cm.wish({ text: 'do once', attachments: [], folders: [] } as never))
    assert.equal(wishCount, 1, 'non-idempotent POST must not auto-retry after ECONNRESET')

    // Descriptor was still invalidated so the next call re-proves /v1/health and succeeds cleanly.
    srv1.requests.length = 0
    await cm.wish({ text: 'explicit retry', attachments: [], folders: [] } as never)
    assert.equal(wishCount, 2)
    assert.deepEqual(
      srv1.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'POST /v1/wish'],
    )

    // 2. Idempotent POST /v1/conversations/bunny/messages carrying requestId retries safely on ECONNRESET.
    const msgRes = await cm.sendConversationMessage('bunny', {
      text: 'hello',
      attachments: [],
      folders: [],
      requestId: 'req-idempotent-1',
    } as never)
    assert.equal(sendMsgAttempts, 2)
    assert.equal((msgRes as unknown as { requestId?: string }).requestId, 'req-idempotent-1')

    // 3. Non-idempotent streamMiniAppAgentRun encountering pre-header ECONNRESET MUST NOT auto-retry.
    await assert.rejects(
      () => cm.streamMiniAppAgentRun('app-1', { prompt: 'once only' } as never),
      (err: unknown) => err instanceof CoreHttpError && err.errorCode === 'AGENT_UNAVAILABLE',
    )
    assert.equal(agentRunCount, 1, 'streamMiniAppAgentPost must not auto-retry on ECONNRESET')
  })

  it('replyMiniAppAgent carrying requestId does NOT auto-retry on ECONNRESET (no requestId heuristic)', async () => {
    const dataDir = makeDataDir()
    let replyAttempts = 0

    const srv = await startMockCoreServer({
      ownerToken: 'tok-reply',
      onRequest: (req, res, url) => {
        if (req.method === 'POST' && url.pathname === '/v1/miniapps/app-1/agent/reply') {
          replyAttempts += 1
          if (replyAttempts === 1) {
            // Simulate Core settling the permission and resetting the connection before response.
            req.socket.destroy()
            return true
          }
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              error: { code: 'REQUEST_NOT_FOUND', message: 'Permission request already settled' },
            }),
          )
          return true
        }
        return false
      },
    })
    cleanupServers.push(srv)
    writeIpcDescriptor(dataDir, srv.port, 'tok-reply')

    const cm = new CoreManager({ dataDir })
    cleanupManagers.push(cm)
    await cm.ensureRunning()

    await assert.rejects(
      () =>
        cm.replyMiniAppAgent('app-1', {
          requestId: 'perm-req-123',
          decision: 'allowOnce',
        } as never),
      (err: unknown) => !(err instanceof CoreHttpError && err.statusCode === 404),
    )
    assert.equal(
      replyAttempts,
      1,
      'replyMiniAppAgent must not retry on ECONNRESET even though body has requestId',
    )
  })

  it('request timeout invalidates stale descriptor, retries GET once, and does not retry non-idempotent POST', async () => {
    const dataDir = makeDataDir()
    let wedgedWishCount = 0

    const wedgedSrv = await startMockCoreServer({
      ownerToken: 'tok-wedged',
      onRequest: (req, _res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/tasks') {
          // Accept TCP connection and hang forever without responding.
          return true
        }
        if (req.method === 'POST' && url.pathname === '/v1/wish') {
          wedgedWishCount += 1
          return true
        }
        return false
      },
    })
    cleanupServers.push(wedgedSrv)
    writeIpcDescriptor(dataDir, wedgedSrv.port, 'tok-wedged')

    const cm = new CoreManager({ dataDir, requestTimeoutMs: 150 })
    cleanupManagers.push(cm)
    await cm.ensureRunning()

    // Bring up a healthy replacement Core and update ipc.json.
    const healthySrv = await startMockCoreServer({
      ownerToken: 'tok-healthy',
      onRequest: (req, res, url) => {
        if (req.method === 'POST' && url.pathname === '/v1/wish') {
          res.writeHead(204)
          res.end()
          return true
        }
        return false
      },
    })
    cleanupServers.push(healthySrv)
    writeIpcDescriptor(dataDir, healthySrv.port, 'tok-healthy')

    // 1. GET times out on wedgedSrv, invalidates descriptor, attaches to healthySrv, and succeeds.
    const tasks = await cm.listTasks()
    assert.deepEqual(tasks, [])
    assert.deepEqual(
      healthySrv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'GET /v1/tasks'],
    )

    // 2. Non-idempotent POST timing out on a wedged Core does NOT auto-retry,
    //    but invalidates the stale descriptor so the subsequent call recovers cleanly.
    const cm2 = new CoreManager({ dataDir, requestTimeoutMs: 150 })
    cleanupManagers.push(cm2)
    writeIpcDescriptor(dataDir, wedgedSrv.port, 'tok-wedged')
    await cm2.ensureRunning()
    writeIpcDescriptor(dataDir, healthySrv.port, 'tok-healthy')
    healthySrv.requests.length = 0

    await assert.rejects(
      () => cm2.wish({ text: 'timed out wish', attachments: [], folders: [] } as never),
      (err: unknown) =>
        err instanceof Error && (err as NodeJS.ErrnoException).code === 'ETIMEDOUT',
    )
    assert.equal(wedgedWishCount, 1, 'timed-out non-idempotent POST must not auto-retry')

    // Next call re-probes /v1/health and succeeds on healthySrv without hanging.
    await cm2.wish({ text: 'after timeout', attachments: [], folders: [] } as never)
    assert.deepEqual(
      healthySrv.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v1/health', 'POST /v1/wish'],
    )
  })

  it('graceful SSE end verifies cached descriptor before reconnecting without spurious onError', async () => {
    const dataDir = makeDataDir()
    let activeSseRes: http.ServerResponse | undefined

    const srv1 = await startMockCoreServer({
      ownerToken: 'tok-grace1',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({ type: 'connected', cursor: 'g1', at: new Date().toISOString() })}\n\n`,
          )
          activeSseRes = res
          return true
        }
        return false
      },
    })
    cleanupServers.push(srv1)
    writeIpcDescriptor(dataDir, srv1.port, 'tok-grace1')

    const cm = new CoreManager({ dataDir })
    cleanupManagers.push(cm)

    const cursors: string[] = []
    const errors: Error[] = []
    const unsub = cm.subscribeEvents(
      {},
      (ev) => cursors.push(ev.cursor),
      (err) => errors.push(err),
    )

    await waitFor(() => cursors.includes('g1'))

    // Simulate graceful Core shutdown: end SSE stream cleanly, close srv1, start srv2.
    activeSseRes?.end()
    await srv1.close()

    const srv2 = await startMockCoreServer({
      ownerToken: 'tok-grace2',
      onRequest: (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/v1/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({ type: 'connected', cursor: 'g2', at: new Date().toISOString() })}\n\n`,
          )
          return true
        }
        return false
      },
    })
    cleanupServers.push(srv2)
    writeIpcDescriptor(dataDir, srv2.port, 'tok-grace2')

    await waitFor(() => cursors.includes('g2'))
    assert.equal(
      errors.length,
      0,
      `graceful SSE end should verify descriptor before reconnect with zero spurious errors, got: ${errors.map((e) => e.message).join(', ')}`,
    )
    assert.ok(srv2.requests.some((r) => r.path === '/v1/health'))

    unsub()
  })

  it('transient SSE stream error preserves ownedSidecar so stop() still shuts down spawned child', async () => {
    const dataDir = makeDataDir()
    const fakeCorePath = path.join(dataDir, 'fake-core.cjs')
    writeFileSync(
      fakeCorePath,
      `
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const dataDirIdx = process.argv.indexOf('--data-dir');
const dataDir = dataDirIdx >= 0 ? process.argv[dataDirIdx + 1] : process.cwd();
const token = 'owned-tok-1';
let sseCount = 0;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.headers.authorization !== 'Bearer ' + token) {
    res.writeHead(401);
    res.end();
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/events') {
    sseCount += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ type: 'connected', cursor: 'owned-' + sseCount, at: new Date().toISOString() }) + '\\n\\n');
    if (sseCount === 1) {
      // Simulate transient socket reset on first SSE connection while Core remains healthy.
      setTimeout(() => req.socket.destroy(), 50);
    }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/shutdown') {
    res.writeHead(204);
    res.end(() => {
      server.close(() => process.exit(0));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  fs.writeFileSync(
    path.join(dataDir, 'ipc.json'),
    JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      origin: 'http://127.0.0.1:' + port,
      port,
      ownerToken: token,
    }),
    'utf8',
  );
});
`,
      'utf8',
    )

    const cm = new CoreManager({ dataDir, coreEntryPath: fakeCorePath, startupTimeoutMs: 5_000 })
    cleanupManagers.push(cm)

    await cm.ensureRunning()
    const initialStatus = cm.getStatus()
    assert.equal(initialStatus.managedByUs, true)
    assert.ok(initialStatus.pid)

    const cursors: string[] = []
    const unsub = cm.subscribeEvents({}, (ev) => cursors.push(ev.cursor))

    // Wait for initial SSE connection, transient reset, and successful reconnect.
    await waitFor(() => cursors.includes('owned-1') && cursors.includes('owned-2'))

    // Even after transient SSE reset + reconnect, managedByUs MUST remain true.
    assert.equal(cm.getStatus().managedByUs, true)

    unsub()
    await cm.stop()

    // Owned child process must have exited cleanly via /v1/shutdown.
    const pid = initialStatus.pid!
    await waitFor(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    })
  })
})
