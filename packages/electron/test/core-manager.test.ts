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
})
