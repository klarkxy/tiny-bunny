import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import type {
  AttachmentRef,
  ChatMessage,
  ConversationQueue,
  ConversationQueueEvent,
  CoreEvent,
  SendConversationResult,
  TurnOverConfirmation,
  TurnOverResult,
} from '@tiny-bunny/shared-contract';

import { enforceZeroTelemetryEnvironment, resolveIsolatedDataDir } from './data-dir.js';
import { startCoreServer } from './server/index.js';

interface RawHttpResult {
  readonly status: number;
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
      headers['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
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
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          clearTimeout(timer);
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body,
            json<T = unknown>(): T {
              return JSON.parse(body) as T;
            },
          });
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`HTTP request timed out after 20s: ${options.method} ${options.path}`));
    }, 20_000);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function authHeaders(token: string, port: number): Record<string, string> {
  return {
    Host: `127.0.0.1:${port}`,
    Origin: `http://127.0.0.1:${port}`,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  readonly settled: () => boolean;
}

function createDeferred<T = void>(): Deferred<T> {
  let done = false;
  let resolveFn!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolve) => {
    resolveFn = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
  });
  return { promise, resolve: resolveFn, settled: () => done };
}

async function withTimeout<T>(
  promise: Promise<T>,
  description: string,
  timeoutMs = 20_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 20_000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

interface SseCollector<T> {
  readonly events: T[];
  close(): Promise<void>;
}

function connectSse<T>(options: {
  readonly port: number;
  readonly token: string;
  readonly path: string;
}): Promise<SseCollector<T>> {
  return new Promise((resolve, reject) => {
    const events: T[] = [];
    let buffer = '';
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: 'GET',
        path: options.path,
        headers: {
          Host: `127.0.0.1:${options.port}`,
          Origin: `http://127.0.0.1:${options.port}`,
          Authorization: `Bearer ${options.token}`,
          Accept: 'text/event-stream',
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`SSE ${options.path} returned ${res.statusCode}`));
          return;
        }
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let idx = buffer.indexOf('\n\n');
          while (idx >= 0) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const dataLines = frame
              .split(/\r?\n/u)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice('data:'.length).trim());
            if (dataLines.length > 0) {
              try {
                events.push(JSON.parse(dataLines.join('\n')) as T);
              } catch {
                // ignore heartbeat
              }
            }
            idx = buffer.indexOf('\n\n');
          }
        });
        resolve({
          events,
          close: () =>
            new Promise<void>((done) => {
              res.destroy();
              req.destroy();
              setTimeout(done, 15);
            }),
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function msgText(message: ChatMessage): string {
  return 'text' in message ? message.text : '';
}

function lastUserMessageText(messages: readonly Record<string, unknown>[]): string {
  const parts: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === 'assistant') break;
    if (msg?.role !== 'user') continue;
    if (typeof msg.content === 'string') {
      parts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      parts.push(
        msg.content
          .map((c) =>
            c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string'
              ? (c as { text: string }).text
              : '',
          )
          .join('\n'),
      );
    }
  }
  return parts.reverse().join('\n');
}

function flattenNonSystemText(messages: readonly Record<string, unknown>[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    const role = typeof msg.role === 'string' ? msg.role : '';
    if (role === 'system' || role === 'developer') continue;
    if (typeof msg.content === 'string') {
      parts.push(`[${role}] ${msg.content}`);
    } else if (Array.isArray(msg.content)) {
      for (const item of msg.content) {
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
          parts.push(`[${role}] ${(item as { text: string }).text}`);
        }
      }
    }
  }
  return parts.join('\n');
}

function lastRole(messages: readonly Record<string, unknown>[]): string {
  const last = messages.at(-1);
  return typeof last?.role === 'string' ? last.role : '';
}

interface MockToolCallSpec {
  readonly id?: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

interface MockLlmTurnPlan {
  readonly text?: string;
  readonly chunks?: readonly string[];
  readonly toolCalls?: readonly MockToolCallSpec[];
  readonly waitBeforeFinish?: Promise<void>;
}

interface RecordedLlmRequest {
  readonly seq: number;
  readonly model: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly toolNames: readonly string[];
}

interface MockOpenAiServer {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly requests: RecordedLlmRequest[];
  setHandler(
    handler: (
      req: RecordedLlmRequest,
      signal: AbortSignal,
    ) => Promise<MockLlmTurnPlan> | MockLlmTurnPlan,
  ): void;
  close(): Promise<void>;
}

async function startMockOpenAiServer(): Promise<MockOpenAiServer> {
  const apiKey = 'sk-w2-queue-verify-mock-key-001';
  const requests: RecordedLlmRequest[] = [];
  let seq = 0;
  let activeHandler: (
    req: RecordedLlmRequest,
    signal: AbortSignal,
  ) => Promise<MockLlmTurnPlan> | MockLlmTurnPlan = () => ({ text: 'mock ok' });

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer));
    }
    const rawText = Buffer.concat(chunks).toString('utf8');
    let parsed: Record<string, unknown> = {};
    if (rawText.trim()) {
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        // ignore
      }
    }

    if (method === 'GET' && pathname.endsWith('/models')) {
      const body = JSON.stringify({
        object: 'list',
        data: [{ id: 'w2-queue-model' }],
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
      });
      res.end(body);
      return;
    }

    if (method !== 'POST' || !pathname.endsWith('/chat/completions')) {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    const reqAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) reqAbort.abort();
    });

    const toolList = Array.isArray(parsed.tools) ? parsed.tools : [];
    const toolNames = toolList
      .map((t) => {
        if (!t || typeof t !== 'object') return '';
        const fn = (t as { function?: { name?: unknown } }).function;
        return typeof fn?.name === 'string' ? fn.name : '';
      })
      .filter(Boolean);

    const record: RecordedLlmRequest = {
      seq: ++seq,
      model: typeof parsed.model === 'string' ? parsed.model : '',
      messages: Array.isArray(parsed.messages)
        ? (parsed.messages as Record<string, unknown>[])
        : [],
      toolNames,
    };
    requests.push(record);

    const plan = await activeHandler(record, reqAbort.signal);

    if (plan.waitBeforeFinish) {
      await Promise.race([
        plan.waitBeforeFinish,
        new Promise<void>((resolve) => {
          if (reqAbort.signal.aborted) {
            resolve();
            return;
          }
          reqAbort.signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      ]);
      if (reqAbort.signal.aborted) {
        if (!res.writableEnded) res.destroy();
        return;
      }
    }

    const id = `chatcmpl-q-${record.seq}`;
    const created = Math.floor(Date.now() / 1000);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model: record.model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`,
      );
    };

    if (plan.toolCalls && plan.toolCalls.length > 0) {
      writeChunk({
        role: 'assistant',
        tool_calls: plan.toolCalls.map((tc, index) => ({
          index,
          id: tc.id ?? `call_q_${record.seq}_${index}`,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      });
      writeChunk({}, 'tool_calls');
    } else if (plan.chunks && plan.chunks.length > 0) {
      writeChunk({ role: 'assistant', content: plan.chunks[0] });
      for (const ch of plan.chunks.slice(1)) {
        await new Promise((r) => setTimeout(r, 15));
        writeChunk({ content: ch });
      }
      writeChunk({}, 'stop');
    } else {
      writeChunk({ role: 'assistant', content: plan.text ?? 'ok' });
      writeChunk({}, 'stop');
    }

    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: record.model,
        choices: [],
        usage: { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey,
    requests,
    setHandler(handler) {
      activeHandler = handler;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function writeMockConfigYaml(dataDir: string, baseUrl: string, apiKey: string): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'config.yaml'),
    [
      'defaultModel: custom_provider:w2q-mock/w2-queue-model',
      'minimaxModelSource: token_plan',
      'beta:',
      '  ptc: false',
      'custom_provider:',
      '  w2q-mock:',
      '    enabled: true',
      '    name: W2 Queue Mock OpenAI',
      '    api: openai-completions',
      '    options:',
      `      baseURL: ${baseUrl}`,
      `      apiKey: ${apiKey}`,
      '      authMode: api-key',
      '    models:',
      '      w2-queue-model:',
      '        name: W2 Queue Model',
      '',
    ].join('\n'),
    'utf8',
  );
}

function bunnyOrPlainReply(isBunny: boolean, text: string, chunks?: readonly string[]): MockLlmTurnPlan {
  if (isBunny) {
    return {
      toolCalls: [
        {
          name: 'send_to_user',
          arguments: { content: text, end_turn: true },
        },
      ],
    };
  }
  return chunks ? { chunks } : { text };
}

interface HomeMinimaxSnapshot {
  readonly exists: boolean;
  readonly entries: readonly string[];
  readonly configSha?: string;
}

function snapshotHomeMinimax(): HomeMinimaxSnapshot {
  const dir = path.join(homedir(), '.minimax');
  if (!existsSync(dir)) return { exists: false, entries: [] };
  const entries = readdirSync(dir).sort();
  const cfgPath = path.join(dir, 'config.yaml');
  let configSha: string | undefined;
  if (existsSync(cfgPath)) {
    try {
      const stat = lstatSync(cfgPath);
      if (stat.isFile() && stat.size <= 4 * 1024 * 1024) {
        configSha = createHash('sha256').update(readFileSync(cfgPath)).digest('hex');
      }
    } catch {
      // ignore unreadable host config
    }
  }
  return { exists: true, entries, ...(configSha ? { configSha } : {}) };
}

interface BoundAssignmentToolsLike {
  createWorkline?: (input: {
    readonly callerSessionId: string;
    readonly name: string;
    readonly goal?: string;
  }) => Promise<{ readonly space: { readonly id: string; readonly name: string } }>;
  createAssignment?: (input: {
    readonly callerSessionId: string;
    readonly space?: string;
    readonly title: string;
    readonly content: string;
    readonly userWords: string;
    readonly doneWhen?: readonly string[];
  }) => Promise<{ readonly sessionId: string }>;
}

const HOST_ISOLATION_ENV_KEYS = [
  'TINY_BUNNY_DATA_DIR',
  'MINIMAX_DATA_DIR',
  'MAVIS_DATA_DIR',
  'MINIMAX_PROFILE',
  'MINIMAX_API_KEY',
  'MINIMAX_CODING_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'TINY_BUNNY_OFFLINE_TEST_EXECUTOR',
  'TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR',
] as const;

export async function runW2QueueVerification(): Promise<void> {
  const savedEnv = new Map<string, string | undefined>();
  for (const key of HOST_ISOLATION_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  enforceZeroTelemetryEnvironment();

  const homeBefore = snapshotHomeMinimax();
  const runRoot = mkdtempSync(path.join(tmpdir(), 'tiny-bunny-w2-queue-'));
  const mockLlm = await startMockOpenAiServer();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : typeof input?.url === 'string'
            ? input.url
            : '';
    try {
      const parsed = new URL(rawUrl);
      if (
        parsed.hostname !== '127.0.0.1' &&
        parsed.hostname !== 'localhost' &&
        parsed.hostname !== '::1'
      ) {
        throw new TypeError(`Offline verification blocked external request: ${parsed.hostname}`);
      }
    } catch (err) {
      if (err instanceof TypeError && err.message.startsWith('Offline verification blocked')) {
        throw err;
      }
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  let passedGroups = 0;
  const pass = (label: string) => {
    passedGroups += 1;
    console.log(`  [PASS] ${label}`);
  };

  try {
    console.log(`[tiny-bunny] Running W2 Native Single Message Queue verification (#53) in ${runRoot}`);

    // =========================================================================
    // CHECK GROUP 1: Native Single Queue CRUD, Streaming Echo, Attachments,
    // `session.queue.updated`, Zero Dual-Write & Bunny/MiniApp Concurrency Isolation
    // =========================================================================
    {
      const g1Data = resolveIsolatedDataDir(path.join(runRoot, 'g1-data'));
      const g1Workspace = path.join(runRoot, 'g1-workspace');
      mkdirSync(g1Workspace, { recursive: true });
      writeMockConfigYaml(g1Data, mockLlm.baseUrl, mockLlm.apiKey);

      const sampleAttachmentPath = path.join(g1Workspace, 'spec.txt');
      writeFileSync(sampleAttachmentPath, 'native queue attachment payload', 'utf8');

      const server = await startCoreServer({
        dataDir: g1Data,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g1Workspace,
      });

      const bunnyEventsSse = await connectSse<CoreEvent>({
        port: server.port,
        token: server.ownerToken,
        path: '/v1/events',
      });
      const bunnyQueueSse = await connectSse<ConversationQueueEvent>({
        port: server.port,
        token: server.ownerToken,
        path: '/v1/conversations/bunny/queue/events',
      });
      const miniQueueSse = await connectSse<ConversationQueueEvent>({
        port: server.port,
        token: server.ownerToken,
        path: '/v1/conversations/miniapp%3Aalpha-queue/queue/events',
      });

      const bunnyT1Started = createDeferred();
      const bunnyT1Gate = createDeferred();
      const miniT1Started = createDeferred();
      const miniT1Gate = createDeferred();
      try {
        // Authorize workspace folder & register attachment handle.
        const grantRes = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/folders/grants',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            folder: { id: 'f-g1', name: 'G1Work', kind: 'folder' },
            path: g1Workspace,
            access: 'read-write',
          }),
        });
        assert.equal(grantRes.status, 200, `grant folder failed: ${grantRes.body}`);

        const regAttRes = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/attachments/register',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({ source: 'picker', paths: [sampleAttachmentPath] }),
        });
        assert.equal(regAttRes.status, 200, `register attachment failed: ${regAttRes.body}`);
        const registeredAtt = regAttRes.json<AttachmentRef[]>()[0]!;
        assert.ok(registeredAtt.id);

        const executedOrderBunny: string[] = [];
        const executedOrderMini: string[] = [];

        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);
          if (isBunny && role === 'tool') return { text: 'Delivered.' };

          if (latest.includes('G1-BUNNY-T1')) {
            bunnyT1Started.resolve();
            return { ...bunnyOrPlainReply(isBunny, 'G1-BUNNY-T1-REPLY'), waitBeforeFinish: bunnyT1Gate.promise };
          }
          if (latest.includes('G1-BUNNY-Q2-EDITED')) {
            executedOrderBunny.push('Q2-EDITED');
            return bunnyOrPlainReply(isBunny, 'G1-BUNNY-Q2-REPLY');
          }
          if (latest.includes('G1-BUNNY-Q1')) {
            executedOrderBunny.push('Q1');
            return bunnyOrPlainReply(isBunny, 'G1-BUNNY-Q1-REPLY');
          }
          if (latest.includes('G1-MINI-T1')) {
            miniT1Started.resolve();
            return { text: 'G1-MINI-T1-REPLY', waitBeforeFinish: miniT1Gate.promise };
          }
          if (latest.includes('G1-MINI-Q1')) {
            executedOrderMini.push('MINI-Q1');
            return { chunks: ['MINI-STREAM-A-', 'MINI-STREAM-B-END'] };
          }
          return bunnyOrPlainReply(isBunny, 'G1-DEFAULT-OK');
        });

        // Start Bunny T1 AND MiniApp T1 concurrently.
        const [bSend, mSend] = await Promise.all([
          rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g1-b-t1',
              deliveryMode: 'send',
              text: 'G1-BUNNY-T1',
              attachments: [],
              folders: [],
            }),
          }),
          rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/miniapp%3Aalpha-queue/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g1-m-t1',
              deliveryMode: 'send',
              text: 'G1-MINI-T1',
              attachments: [],
              folders: [],
            }),
          }),
        ]);
        assert.equal(bSend.status, 200);
        assert.equal(mSend.status, 200);
        await withTimeout(
          Promise.all([bunnyT1Started.promise, miniT1Started.promise]),
          'G1 Bunny T1 and MiniApp T1 to hit mock LLM',
        );

        // Plain send while busy MUST return 409 without mutating messages.
        const busySend = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g1-b-busy',
            deliveryMode: 'send',
            text: 'MUST-NOT-RUN',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(busySend.status, 409);

        // Enqueue Q1 (with attachment + folder), Q2, Q3 on Bunny and MINI-Q1 on MiniApp.
        const enqQ1 = (
          await rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g1-b-q1',
              deliveryMode: 'enqueue',
              text: 'G1-BUNNY-Q1',
              attachments: [registeredAtt],
              folders: [{ id: 'f-g1', name: 'G1Work', kind: 'folder' }],
            }),
          })
        ).json<SendConversationResult>();
        assert.equal(enqQ1.deliveryMode, 'enqueue');

        // Replay same requestId is idempotent and returns exact same native queue itemId.
        const enqQ1Replay = (
          await rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g1-b-q1',
              deliveryMode: 'enqueue',
              text: 'G1-BUNNY-Q1',
              attachments: [registeredAtt],
              folders: [{ id: 'f-g1', name: 'G1Work', kind: 'folder' }],
            }),
          })
        ).json<SendConversationResult>();
        assert.equal(enqQ1Replay.deliveryMode, 'enqueue');
        assert.equal(enqQ1Replay.message.id, enqQ1.message.id);

        const enqQ2 = (
          await rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g1-b-q2',
              deliveryMode: 'enqueue',
              text: 'G1-BUNNY-Q2',
              attachments: [],
              folders: [],
            }),
          })
        ).json<SendConversationResult>();
        const enqQ3 = (
          await rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g1-b-q3',
              deliveryMode: 'enqueue',
              text: 'G1-BUNNY-Q3',
              attachments: [],
              folders: [],
            }),
          })
        ).json<SendConversationResult>();
        const enqMini1 = (
          await rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/miniapp%3Aalpha-queue/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g1-m-q1',
              deliveryMode: 'enqueue',
              text: 'G1-MINI-Q1',
              attachments: [],
              folders: [],
            }),
          })
        ).json<SendConversationResult>();
        assert.equal(enqQ2.deliveryMode, 'enqueue');
        assert.equal(enqQ3.deliveryMode, 'enqueue');
        assert.equal(enqMini1.deliveryMode, 'enqueue');

        // Verify ZERO dual-write into `state.json` `queues`!
        const persistedState = JSON.parse(readFileSync(path.join(g1Data, 'state.json'), 'utf8')) as {
          queues?: Record<string, { messages?: unknown[] }>;
        };
        assert.equal(
          persistedState.queues?.bunny?.messages?.length ?? 0,
          0,
          'Live native queue must NOT dual-write queued items into state.json',
        );

        // Verify GET /queue returns clean public metadata (ZERO raw host path leak!) & isolation.
        const bQueue = (
          await rawHttpRequest({
            port: server.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<ConversationQueue>();
        assert.deepEqual(
          bQueue.messages.map((m) => m.id),
          [enqQ1.message.id, enqQ2.message.id, enqQ3.message.id],
        );
        assert.equal(bQueue.messages[0]?.text, 'G1-BUNNY-Q1');
        assert.equal(bQueue.messages[0]?.attachments[0]?.id, registeredAtt.id);
        assert.ok(
          !JSON.stringify(bQueue).includes(g1Workspace),
          'Public queue projection must NEVER leak raw host folder/file paths',
        );

        const mQueue = (
          await rawHttpRequest({
            port: server.port,
            method: 'GET',
            path: '/v1/conversations/miniapp%3Aalpha-queue/queue',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<ConversationQueue>();
        assert.deepEqual(
          mQueue.messages.map((m) => m.id),
          [enqMini1.message.id],
        );

        // Revision conflict (409) and stale reorder membership (409).
        const stalePatch = await rawHttpRequest({
          port: server.port,
          method: 'PATCH',
          path: `/v1/conversations/bunny/queue/${encodeURIComponent(enqQ2.message.id)}`,
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            expectedRevision: 'qrev-0',
            content: { text: 'STALE', attachments: [], folders: [] },
          }),
        });
        assert.equal(stalePatch.status, 409);

        const badReorder = await rawHttpRequest({
          port: server.port,
          method: 'PUT',
          path: '/v1/conversations/bunny/queue/order',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            expectedRevision: bQueue.revision,
            messageIds: [enqQ2.message.id, enqQ1.message.id],
          }),
        });
        assert.equal(badReorder.status, 409);

        // Edit Q2 -> Reorder [Q2, Q1, Q3] -> Delete Q3 directly against native SQLite queue!
        const patchRes = await rawHttpRequest({
          port: server.port,
          method: 'PATCH',
          path: `/v1/conversations/bunny/queue/${encodeURIComponent(enqQ2.message.id)}`,
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            expectedRevision: bQueue.revision,
            content: { text: 'G1-BUNNY-Q2-EDITED', attachments: [], folders: [] },
          }),
        });
        assert.equal(patchRes.status, 200, `PATCH failed: ${patchRes.body}`);
        const afterPatch = patchRes.json<ConversationQueue>();
        assert.equal(afterPatch.messages[1]?.text, 'G1-BUNNY-Q2-EDITED');

        const reorderRes = await rawHttpRequest({
          port: server.port,
          method: 'PUT',
          path: '/v1/conversations/bunny/queue/order',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            expectedRevision: afterPatch.revision,
            messageIds: [enqQ2.message.id, enqQ1.message.id, enqQ3.message.id],
          }),
        });
        assert.equal(reorderRes.status, 200, `PUT order failed: ${reorderRes.body}`);
        const afterReorder = reorderRes.json<ConversationQueue>();
        assert.deepEqual(
          afterReorder.messages.map((m) => m.id),
          [enqQ2.message.id, enqQ1.message.id, enqQ3.message.id],
        );

        const deleteRes = await rawHttpRequest({
          port: server.port,
          method: 'DELETE',
          path: `/v1/conversations/bunny/queue/${encodeURIComponent(enqQ3.message.id)}`,
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({ expectedRevision: afterReorder.revision }),
        });
        assert.equal(deleteRes.status, 200, `DELETE failed: ${deleteRes.body}`);
        assert.deepEqual(
          deleteRes.json<ConversationQueue>().messages.map((m) => m.id),
          [enqQ2.message.id, enqQ1.message.id],
        );

        // Release both T1 turns -> upstream QueueDispatcher drains Q2-EDITED then Q1 on Bunny AND MINI-Q1 on MiniApp!
        bunnyT1Gate.resolve();
        miniT1Gate.resolve();

        await waitUntil(
          () =>
            executedOrderBunny.length === 2 &&
            executedOrderMini.length === 1 &&
            server.engine.getSnapshot().state.bunny.messages.some(
              (m) => m.kind === 'assistant' && msgText(m).includes('G1-BUNNY-Q1-REPLY'),
            ) &&
            (server.engine.getSnapshot().state.details['alpha-queue']?.messages ?? []).some(
              (m) => m.kind === 'assistant' && msgText(m).includes('MINI-STREAM-B-END'),
            ),
          'native auto-drain of Bunny & MiniApp queues',
          20_000,
        );
        await server.engine.waitForIdle();

        assert.deepEqual(executedOrderBunny, ['Q2-EDITED', 'Q1']);
        assert.deepEqual(executedOrderMini, ['MINI-Q1']);

        // Verify MiniApp auto-dequeued turn streamed real `message.delta` SSE chunks!
        const miniDeltas = bunnyEventsSse.events
          .filter(
            (e): e is Extract<CoreEvent, { type: 'message.delta' }> =>
              e.type === 'message.delta' && e.source.kind === 'miniapp' && e.source.appId === 'alpha-queue',
          )
          .map((e) => e.text)
          .join('');
        assert.ok(
          miniDeltas.includes('MINI-STREAM-A-') && miniDeltas.includes('MINI-STREAM-B-END'),
          `MiniApp queued-drain turn must emit live streaming message.delta SSE, got: ${JSON.stringify(miniDeltas)}`,
        );

        // Verify no duplicate assistant replies in Bunny or MiniApp!
        const bunnyFinalReplies = server.engine
          .getSnapshot()
          .state.bunny.messages.filter((m) => m.kind === 'assistant')
          .map(msgText);
        assert.equal(
          bunnyFinalReplies.filter((t) => t.includes('G1-BUNNY-Q2-REPLY')).length,
          1,
          'Q2 reply must appear exactly once',
        );
        assert.equal(
          bunnyFinalReplies.filter((t) => t.includes('G1-BUNNY-Q1-REPLY')).length,
          1,
          'Q1 reply must appear exactly once',
        );

        // Verify both queues settled to empty via `session.queue.updated` + SSE.
        const finalBunnyQueue = (
          await rawHttpRequest({
            port: server.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<ConversationQueue>();
        assert.equal(finalBunnyQueue.messages.length, 0);
        assert.ok(bunnyQueueSse.events.length >= 4, 'Bunny queue SSE must receive queue.changed updates');
        assert.ok(miniQueueSse.events.length >= 2, 'MiniApp queue SSE must receive queue.changed updates');
      } finally {
        bunnyT1Gate.resolve();
        miniT1Gate.resolve();
        await bunnyEventsSse.close();
        await bunnyQueueSse.close();
        await miniQueueSse.close();
        await server.close();
      }
      pass('Group 1: Live native queue CRUD, attachments, streaming echo, session.queue.updated, zero dual-write & Bunny/MiniApp isolation verified');
    }

    // =========================================================================
    // CHECK GROUP 2: Steer End-of-Turn Race Fallback, Duplicate Receipt &
    // Zero Delete-Then-Copy Duplicate Window (At-Most-Once Execution)
    // =========================================================================
    {
      const g2Data = resolveIsolatedDataDir(path.join(runRoot, 'g2-data'));
      const g2Workspace = path.join(runRoot, 'g2-workspace');
      mkdirSync(g2Workspace, { recursive: true });
      writeMockConfigYaml(g2Data, mockLlm.baseUrl, mockLlm.apiKey);

      const server = await startCoreServer({
        dataDir: g2Data,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g2Workspace,
      });

      try {
        const host = server.engine.getLiveRuntimeHost();
        assert.ok(host);

        const t1Started = createDeferred();
        const t1Gate = createDeferred();
        let raceTargetExecCount = 0;
        let activatedExecCount = 0;

        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);
          if (isBunny && role === 'tool') return { text: 'Delivered.' };

          if (latest.includes('G2-HOLD-T1')) {
            t1Started.resolve();
            return { ...bunnyOrPlainReply(isBunny, 'G2-HOLD-T1-DONE'), waitBeforeFinish: t1Gate.promise };
          }
          if (latest.includes('G2-RACE-FALLBACK-TARGET')) {
            raceTargetExecCount += 1;
            return bunnyOrPlainReply(isBunny, `G2-RACE-EXEC-${raceTargetExecCount}`);
          }
          if (latest.includes('G2-STEER-ACTIVATED-TARGET')) {
            activatedExecCount += 1;
            return bunnyOrPlainReply(isBunny, `G2-ACTIVATED-EXEC-${activatedExecCount}`);
          }
          return bunnyOrPlainReply(isBunny, 'G2-OK');
        });

        const s1 = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g2-t1',
            deliveryMode: 'send',
            text: 'G2-HOLD-T1',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(s1.status, 200);
        await withTimeout(t1Started.promise, 'G2 T1 to start');

        // Spy on `deleteQueueItem` & simulate `steer({ raceFallback: 'queue' })` returning `mode: 'queued'`.
        const origSteer = host.cliService.steer.bind(host.cliService);
        const origDelete = host.cliService.deleteQueueItem.bind(host.cliService);
        let deleteCalledDuringSteer = false;
        let inSteerCall = false;
        let simulatedRaceOnce = false;

        host.cliService.deleteQueueItem = async (req) => {
          if (inSteerCall) deleteCalledDuringSteer = true;
          return origDelete(req);
        };
        host.cliService.steer = async (input) => {
          if (!simulatedRaceOnce && input.message?.content?.includes('G2-RACE-FALLBACK-TARGET')) {
            simulatedRaceOnce = true;
            assert.equal(input.raceFallback, 'queue', 'Busy steer must request raceFallback:"queue"');
            const enq = await host.cliService.enqueueMessage({
              id: input.sessionId,
              content: input.message.content,
              clientRequestId: `side-message:${input.producerId}:${input.idempotencyKey}`,
            });
            return {
              turnId: 'turn_simulated_race_fallback',
              mode: 'queued',
              queue: { itemId: enq.itemId!, position: enq.position ?? 1, ahead: 1 },
            };
          }
          return origSteer(input);
        };

        inSteerCall = true;
        const steerRes = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g2-race-steer-1',
            deliveryMode: 'steer',
            text: 'G2-RACE-FALLBACK-TARGET',
            attachments: [],
            folders: [],
          }),
        });
        inSteerCall = false;
        host.cliService.steer = origSteer;
        host.cliService.deleteQueueItem = origDelete;

        assert.equal(steerRes.status, 200);
        const steerPayload = steerRes.json<SendConversationResult>();
        assert.equal(steerPayload.deliveryMode, 'enqueue');
        assert.equal(
          deleteCalledDuringSteer,
          false,
          'Host MUST NEVER call deleteQueueItem + re-copy when steer returns mode:"queued"',
        );

        // Release T1 -> upstream QueueDispatcher executes G2-RACE-FALLBACK-TARGET EXACTLY ONCE!
        t1Gate.resolve();
        await waitUntil(
          () =>
            raceTargetExecCount >= 1 &&
            server.engine.getSnapshot().state.bunny.messages.some(
              (m) => m.kind === 'assistant' && msgText(m).includes('G2-RACE-EXEC-1'),
            ),
          'single execution of race-fallback steered item',
          15_000,
        );
        await server.engine.waitForIdle();
        await new Promise((r) => setTimeout(r, 200));

        assert.equal(
          raceTargetExecCount,
          1,
          `Steer race fallback MUST execute at most once, got ${raceTargetExecCount}`,
        );

        // Simulate a duplicate receipt replay (`mode: 'duplicate'`) from upstream when Core dedupe is absent.
        const origSteer2 = host.cliService.steer.bind(host.cliService);
        let duplicateSteerReturned = false;
        // Start another brief turn so steer takes the busy path
        const t2Started = createDeferred();
        const t2Gate = createDeferred();
        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);
          if (isBunny && role === 'tool') return { text: 'Delivered.' };
          if (latest.includes('G2-HOLD-T2')) {
            t2Started.resolve();
            return { ...bunnyOrPlainReply(isBunny, 'G2-HOLD-T2-DONE'), waitBeforeFinish: t2Gate.promise };
          }
          if (latest.includes('G2-STEER-ACTIVATED-TARGET')) {
            activatedExecCount += 1;
            return bunnyOrPlainReply(isBunny, `G2-ACTIVATED-EXEC-${activatedExecCount}`);
          }
          return bunnyOrPlainReply(isBunny, 'G2-OK');
        });
        await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g2-t2',
            deliveryMode: 'send',
            text: 'G2-HOLD-T2',
            attachments: [],
            folders: [],
          }),
        });
        await withTimeout(t2Started.promise, 'G2 T2 to start');

        host.cliService.steer = async () => {
          duplicateSteerReturned = true;
          return { turnId: 'turn_prior_receipt', mode: 'duplicate' };
        };
        const dupRes = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g2-dup-receipt-req',
            deliveryMode: 'steer',
            text: 'G2-DUP-RECEIPT-TEXT',
            attachments: [],
            folders: [],
          }),
        });
        host.cliService.steer = origSteer2;
        assert.equal(dupRes.status, 200);
        assert.equal(duplicateSteerReturned, true);
        assert.equal(
          server.engine
            .getSnapshot()
            .state.bunny.messages.filter((m) => m.kind === 'user' && msgText(m).includes('G2-DUP-RECEIPT-TEXT'))
            .length,
          0,
          'Upstream duplicate steer receipt must NOT append duplicate user history',
        );

        t2Gate.resolve();
        await server.engine.waitForIdle();
      } finally {
        await server.close();
      }
      pass('Group 2: Steer race-fallback (zero delete-then-copy), duplicate receipt idempotency & at-most-once execution verified');
    }

    // =========================================================================
    // CHECK GROUP 3: Concurrent User Message + Background Assignment `<task-report>`
    // Wake Arriving Simultaneously on Bunny Main Session (12-29 Comment)
    // =========================================================================
    {
      const g3Data = resolveIsolatedDataDir(path.join(runRoot, 'g3-data'));
      const g3Workspace = path.join(runRoot, 'g3-workspace');
      mkdirSync(g3Workspace, { recursive: true });
      writeMockConfigYaml(g3Data, mockLlm.baseUrl, mockLlm.apiKey);

      const server = await startCoreServer({
        dataDir: g3Data,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g3Workspace,
      });

      try {
        const host = server.engine.getLiveRuntimeHost();
        assert.ok(host);
        const bunnyRoot = await host.cliService.getBunnyRoot();
        const bound = (
          host.host.apiHost as unknown as { boundAssignmentTools?: BoundAssignmentToolsLike }
        ).boundAssignmentTools;
        assert.ok(bound?.createWorkline && bound?.createAssignment);

        const t1Started = createDeferred();
        const t1Gate = createDeferred();
        const workerStarted = createDeferred();
        const workerGate = createDeferred();
        const reportTurnStarted = createDeferred();
        const reportTurnGate = createDeferred();

        let userQueuedExecuted = 0;
        let reportWakeExecuted = 0;
        let secondUserQueuedExecuted = 0;

        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);

          if (!isBunny) {
            // Background worker session
            workerStarted.resolve();
            return { text: 'WORKER-G3-FINISHED-OK', waitBeforeFinish: workerGate.promise };
          }

          if (role === 'tool') return { text: 'Delivered.' };

          if (latest.includes('G3-HOLD-BUNNY-T1')) {
            t1Started.resolve();
            return { ...bunnyOrPlainReply(true, 'G3-BUNNY-T1-DONE'), waitBeforeFinish: t1Gate.promise };
          }
          if (latest.includes('G3-USER-CONCURRENT-Q1')) {
            userQueuedExecuted += 1;
            return bunnyOrPlainReply(true, 'G3-USER-Q1-ANSWERED');
          }
          if (latest.includes('G3-USER-BEHIND-REPORT-Q2')) {
            secondUserQueuedExecuted += 1;
            return bunnyOrPlainReply(true, 'G3-USER-Q2-AFTER-REPORT-ANSWERED');
          }
          if (latest.includes('WORKER-G3-FINISHED-OK') || latest.includes('task-report') || latest.includes('G3-BG-TASK')) {
            reportWakeExecuted += 1;
            reportTurnStarted.resolve();
            return {
              ...bunnyOrPlainReply(true, 'G3-TASK-REPORT-DELIVERED-TO-USER'),
              waitBeforeFinish: reportTurnGate.promise,
            };
          }
          return bunnyOrPlainReply(true, 'G3-FALLBACK-OK');
        });

        // 1. Start Bunny Turn 1 and hold it open.
        const startT1 = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g3-t1',
            deliveryMode: 'send',
            text: 'G3-HOLD-BUNNY-T1',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(startT1.status, 200);
        await withTimeout(t1Started.promise, 'G2 T1 to start');

        // 2. Dispatch a real background assignment worker while Bunny Turn 1 is active.
        const space = await bound.createWorkline({
          callerSessionId: bunnyRoot.mainSessionId,
          name: 'g3-race-space',
        });
        await bound.createAssignment({
          callerSessionId: bunnyRoot.mainSessionId,
          space: space.space.id,
          title: 'G3-BG-TASK',
          content: 'Finish background work for G3-BG-TASK',
          userWords: 'Run G3-BG-TASK',
          doneWhen: ['WORKER-G3-FINISHED-OK'],
        });
        await withTimeout(workerStarted.promise, 'G3 background worker to start');

        // 3. Enqueue user message Q1 into native queue AND finish the background worker WHILE Turn 1 is still active
        // so BOTH `QueueDispatcher` (Q1) and `report.service.ts` (`<task-report>`) wake on Turn 1's finish!
        const q1Res = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g3-user-q1',
            deliveryMode: 'enqueue',
            text: 'G3-USER-CONCURRENT-Q1',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(q1Res.status, 200);

        workerGate.resolve();
        // Give the worker a moment to finish and park its report in report.service.ts before releasing Turn 1.
        await new Promise((r) => setTimeout(r, 250));

        // 4. Release Turn 1 -> both Q1 and `<task-report>` race cleanly on upstream's single TurnRepository lock!
        t1Gate.resolve();

        // Wait until `<task-report>` wake turn is actively running on Bunny main session!
        await withTimeout(reportTurnStarted.promise, 'G3 report wake turn to start');

        // 5. WHILE `<task-report>` turn is running on Bunny main session:
        //    - Plain user `send` MUST be rejected with 409 CONVERSATION_BUSY (never clobbering `<task-report>`);
        //    - User `enqueue` MUST queue cleanly behind `<task-report>` and execute right after!
        const busyDuringReport = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g3-busy-during-report',
            deliveryMode: 'send',
            text: 'MUST-GET-409-DURING-REPORT',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(
          busyDuringReport.status,
          409,
          `Plain send during active task_report wake turn must return 409, got ${busyDuringReport.status}: ${busyDuringReport.body}`,
        );

        const q2DuringReport = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g3-user-q2',
            deliveryMode: 'enqueue',
            text: 'G3-USER-BEHIND-REPORT-Q2',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(q2DuringReport.status, 200);

        reportTurnGate.resolve();

        await waitUntil(
          () => {
            const replies = server.engine
              .getSnapshot()
              .state.bunny.messages.filter((m) => m.kind === 'assistant')
              .map(msgText);
            return (
              replies.some((t) => t.includes('G3-USER-Q1-ANSWERED')) &&
              replies.some((t) => t.includes('G3-TASK-REPORT-DELIVERED-TO-USER')) &&
              replies.some((t) => t.includes('G3-USER-Q2-AFTER-REPORT-ANSWERED'))
            );
          },
          'all three turns (user Q1, task_report wake, and user Q2 behind report) settled',
          25_000,
        );
        await server.engine.waitForIdle();

        assert.equal(userQueuedExecuted, 1, 'Concurrent user Q1 must execute exactly once');
        assert.equal(reportWakeExecuted, 1, 'Concurrent task_report wake must execute exactly once');
        assert.equal(secondUserQueuedExecuted, 1, 'User Q2 enqueued during task_report must execute exactly once');
      } finally {
        await server.close();
      }
      pass('Group 3: Concurrent user message + task_report wake race (neither lost nor consuming each other) verified');
    }

    // =========================================================================
    // CHECK GROUP 4: Approval Pause, Folder Authorization Revocation &
    // Turn-Over Protection of Non-User (`background-task`) Queue Items
    // =========================================================================
    {
      const g4Data = resolveIsolatedDataDir(path.join(runRoot, 'g4-data'));
      const g4Workspace = path.join(runRoot, 'g4-workspace');
      const g4Revokable = path.join(runRoot, 'g4-revokable-dir');
      mkdirSync(g4Workspace, { recursive: true });
      mkdirSync(g4Revokable, { recursive: true });
      writeMockConfigYaml(g4Data, mockLlm.baseUrl, mockLlm.apiKey);

      const server = await startCoreServer({
        dataDir: g4Data,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g4Workspace,
      });

      try {
        const host = server.engine.getLiveRuntimeHost();
        assert.ok(host);
        const bunnyRoot = await host.cliService.getBunnyRoot();

        // Grant revokable folder
        const grantRes = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/folders/grants',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            folder: { id: 'f-revokable', name: 'RevokableDir', kind: 'folder' },
            path: g4Revokable,
            access: 'read-write',
          }),
        });
        assert.equal(grantRes.status, 200);

        // 4A + 4B: Use MiniApp hidden session to trigger a real `permission.ask` pause + folder revocation!
        const t1Started = createDeferred();
        const t1Gate = createDeferred();
        let revokedItemExecuted = 0;
        let afterApprovalExecuted = 0;

        // First test 4B (folder revocation cancels native queued item BEFORE Turn 1 completes!)
        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);
          if (isBunny && role === 'tool') return { text: 'Delivered.' };
          if (latest.includes('G4-HOLD-FOR-REVOKE')) {
            t1Started.resolve();
            return { ...bunnyOrPlainReply(isBunny, 'G4-T1-DONE'), waitBeforeFinish: t1Gate.promise };
          }
          if (latest.includes('G4-MUST-BE-CANCELLED-ON-REVOKE') || latest.includes(g4Revokable)) {
            revokedItemExecuted += 1;
            return bunnyOrPlainReply(isBunny, 'SHOULD-NEVER-RUN');
          }
          if (latest.includes('G4-SURVIVING-CLEAN-ITEM')) {
            afterApprovalExecuted += 1;
            return bunnyOrPlainReply(isBunny, 'G4-SURVIVING-DONE');
          }
          return bunnyOrPlainReply(isBunny, 'G4-OK');
        });

        await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g4-t1',
            deliveryMode: 'send',
            text: 'G4-HOLD-FOR-REVOKE',
            attachments: [],
            folders: [],
          }),
        });
        await withTimeout(t1Started.promise, 'G2 T1 to start');

        // Enqueue 1 item referencing `f-revokable` and 1 clean item without folders.
        const revEnq = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g4-rev-item',
            deliveryMode: 'enqueue',
            text: 'G4-MUST-BE-CANCELLED-ON-REVOKE',
            attachments: [],
            folders: [{ id: 'f-revokable', name: 'RevokableDir', kind: 'folder' }],
          }),
        });
        assert.equal(revEnq.status, 200);

        const cleanEnq = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g4-clean-item',
            deliveryMode: 'enqueue',
            text: 'G4-SURVIVING-CLEAN-ITEM',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(cleanEnq.status, 200);
        const cleanItemId = cleanEnq.json<Extract<SendConversationResult, { deliveryMode: 'enqueue' }>>().message.id;

        // Revoke `f-revokable` BEFORE Turn 1 ends!
        const revokeRes = await rawHttpRequest({
          port: server.port,
          method: 'PUT',
          path: '/v1/settings',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({ kind: 'revoke-folder', folderId: 'f-revokable' }),
        });
        assert.equal(revokeRes.status, 200);

        // Verify queue now contains ONLY the clean item (revoked item immediately cancelled in native SQLite!).
        const qAfterRevoke = (
          await rawHttpRequest({
            port: server.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<ConversationQueue>();
        assert.deepEqual(
          qAfterRevoke.messages.map((m) => m.id),
          [cleanItemId],
          'Revoking folder authorization must immediately cancel queued items referencing that folder',
        );

        // Attempt to PATCH clean item to attach the now-revoked folder -> MUST reject with 403!
        const unauthorizedPatch = await rawHttpRequest({
          port: server.port,
          method: 'PATCH',
          path: `/v1/conversations/bunny/queue/${encodeURIComponent(cleanItemId)}`,
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            expectedRevision: qAfterRevoke.revision,
            content: {
              text: 'TRY-REVOKED-FOLDER',
              attachments: [],
              folders: [{ id: 'f-revokable', name: 'RevokableDir', kind: 'folder' }],
            },
          }),
        });
        assert.equal(unauthorizedPatch.status, 403, 'PATCH with revoked folder must fail with 403');

        // Release Turn 1 -> clean item executes, revoked item NEVER executes!
        t1Gate.resolve();
        await waitUntil(
          () =>
            afterApprovalExecuted === 1 &&
            server.engine.getSnapshot().state.bunny.messages.some(
              (m) => m.kind === 'assistant' && msgText(m).includes('G4-SURVIVING-DONE'),
            ),
          'clean item after folder revocation',
          15_000,
        );
        await server.engine.waitForIdle();
        assert.equal(revokedItemExecuted, 0, 'Revoked-folder queued item must NEVER execute');

        // 4A: Approval pause — trigger a real `permission.ask` on MiniApp turn (`bash`), enqueue Q_AFTER_APPROVAL,
        // verify Q_AFTER_APPROVAL stays queued until user approves, then auto-drains cleanly!
        let bashCalled = false;
        let afterPermExec = 0;
        mockLlm.setHandler(async (req) => {
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);
          if (latest.includes('G4-APPROVAL-TURN')) {
            if (!bashCalled && role !== 'tool') {
              bashCalled = true;
              return {
                toolCalls: [
                  {
                    name: 'bash',
                    arguments: { command: 'echo approval-probe-ok' },
                  },
                ],
              };
            }
            return { text: 'G4-APPROVAL-TURN-FINISHED' };
          }
          if (latest.includes('G4-QUEUED-DURING-APPROVAL')) {
            afterPermExec += 1;
            return { text: 'G4-AFTER-APPROVAL-DRAINED' };
          }
          return { text: 'G4-PERM-OK' };
        });

        // Switch security mode to 'default' and create an explicit `ask` rule for `bash`
        // so the MiniApp bash tool call deterministically triggers a real `permission.ask` card!
        const setModeRes = await rawHttpRequest({
          port: server.port,
          method: 'PUT',
          path: '/v1/cli/security/permission-mode',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({ mode: 'default' }),
        });
        assert.equal(setModeRes.status, 200, `set permission mode failed: ${setModeRes.status} ${setModeRes.body}`);
        const rules0 = (
          await rawHttpRequest({
            port: server.port,
            method: 'GET',
            path: '/v1/cli/security/rules',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<{ revision: string }>();
        const addAskRule = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/cli/security/rules/change',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            kind: 'create',
            expectedRevision: rules0.revision,
            rule: { effect: 'ask', target: { kind: 'tool', toolName: 'bash' } },
          }),
        });
        assert.equal(addAskRule.status, 200, `add ask rule failed: ${addAskRule.status} ${addAskRule.body}`);

        const permSend = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aperm-app/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g4-perm-t1',
            deliveryMode: 'send',
            text: 'G4-APPROVAL-TURN',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(permSend.status, 200);

        // Wait for the pending permission card to arrive!
        await waitUntil(
          () =>
            server.engine
              .getSnapshot()
              .state.cards.some(
                (c) =>
                  c.kind === 'permission' &&
                  c.state === 'pending' &&
                  c.source.kind === 'miniapp' &&
                  c.source.appId === 'perm-app',
              ),
          'pending permission card on perm-app',
          15_000,
        );
        const permCard = server.engine
          .getSnapshot()
          .state.cards.find(
            (c) =>
              c.kind === 'permission' &&
              c.state === 'pending' &&
              c.source.kind === 'miniapp' &&
              c.source.appId === 'perm-app',
          )!;

        // Enqueue Q_AFTER_APPROVAL while waiting on approval!
        const qDuringPerm = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/miniapp%3Aperm-app/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g4-perm-q1',
            deliveryMode: 'enqueue',
            text: 'G4-QUEUED-DURING-APPROVAL',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(qDuringPerm.status, 200);

        // Confirm queued item stays paused and does NOT execute while approval card is still pending.
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(afterPermExec, 0, 'Queued item must NOT run while approval card is pending');
        const permQueueBeforeReply = (
          await rawHttpRequest({
            port: server.port,
            method: 'GET',
            path: '/v1/conversations/miniapp%3Aperm-app/queue',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<ConversationQueue>();
        assert.equal(permQueueBeforeReply.messages.length, 1);

        // Deny the destructive probe command cleanly so Turn 1 settles -> queued item MUST auto-drain!
        const replyPerm = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: `/v1/permissions/${encodeURIComponent(permCard.id)}`,
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({ reply: 'deny' }),
        });
        assert.ok(
          replyPerm.status === 200 || replyPerm.status === 204,
          `reply permission failed: ${replyPerm.status} ${replyPerm.body}`,
        );

        await waitUntil(
          () =>
            afterPermExec === 1 &&
            (server.engine.getSnapshot().state.details['perm-app']?.messages ?? []).some(
              (m) => m.kind === 'assistant' && msgText(m).includes('G4-AFTER-APPROVAL-DRAINED'),
            ),
          'auto-drain after approval card answered',
          15_000,
        );
        await server.engine.waitForIdle();

        // 4C: Turn-over MUST NOT delete non-user (`background-task` / `communication`) queued items,
        // and user `reorderQueue` MUST preserve coexisting non-user queued items!
        const origListQ = host.cliService.listQueueMessages.bind(host.cliService);
        const origReorderQ = host.cliService.reorderQueue.bind(host.cliService);
        const origDeleteQ = host.cliService.deleteQueueItem.bind(host.cliService);

        const syntheticItems = [
          { itemId: 'api-item-1', sessionId: bunnyRoot.mainSessionId, status: 'queued', source: 'api', content: 'API-1', createdAt: Date.now() },
          { itemId: 'bg-sys-item-1', sessionId: bunnyRoot.mainSessionId, status: 'queued', source: 'background-task', content: 'SYS-BG-DO-NOT-DELETE', createdAt: Date.now() + 1 },
          { itemId: 'api-item-2', sessionId: bunnyRoot.mainSessionId, status: 'queued', source: 'api', content: 'API-2', createdAt: Date.now() + 2 },
        ];
        let capturedUpstreamReorder: string[] | undefined;
        const deletedUpstreamIds: string[] = [];

        host.cliService.listQueueMessages = async (req) => {
          if (req.id === bunnyRoot.mainSessionId) {
            return {
              paused: true,
              pendingCount: syntheticItems.length,
              items: syntheticItems.map((i) => ({ ...i })),
            };
          }
          return origListQ(req);
        };
        host.cliService.reorderQueue = async (req) => {
          if (req.id === bunnyRoot.mainSessionId) {
            capturedUpstreamReorder = [...req.itemIds];
            const byId = new Map(syntheticItems.map((i) => [i.itemId, i]));
            syntheticItems.splice(
              0,
              syntheticItems.length,
              ...req.itemIds.map((id) => byId.get(id)!),
            );
            return { items: syntheticItems.map((i) => ({ ...i })) };
          }
          return origReorderQ(req);
        };
        host.cliService.deleteQueueItem = async (req) => {
          if (req.id === bunnyRoot.mainSessionId) {
            deletedUpstreamIds.push(req.itemId);
            const idx = syntheticItems.findIndex((i) => i.itemId === req.itemId);
            if (idx >= 0) syntheticItems.splice(idx, 1);
            return {};
          }
          return origDeleteQ(req);
        };

        try {
          // GET /queue must expose ONLY the 2 `source: 'api'` items (hiding `bg-sys-item-1`).
          const visibleQ = (
            await rawHttpRequest({
              port: server.port,
              method: 'GET',
              path: '/v1/conversations/bunny/queue',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<ConversationQueue>();
          assert.deepEqual(
            visibleQ.messages.map((m) => m.id),
            ['api-item-1', 'api-item-2'],
            'GET /queue must project only user-manageable source:"api" items',
          );

          // Reorder [api-item-2, api-item-1] -> upstream order must preserve `bg-sys-item-1` in slot 1!
          const reorderWithSys = await rawHttpRequest({
            port: server.port,
            method: 'PUT',
            path: '/v1/conversations/bunny/queue/order',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              expectedRevision: visibleQ.revision,
              messageIds: ['api-item-2', 'api-item-1'],
            }),
          });
          assert.equal(reorderWithSys.status, 200);
          assert.deepEqual(
            capturedUpstreamReorder,
            ['api-item-2', 'bg-sys-item-1', 'api-item-1'],
            'Reorder must preserve non-api items in their original slots',
          );

          // Direct DELETE on non-api item must fail with 404!
          const delSys = await rawHttpRequest({
            port: server.port,
            method: 'DELETE',
            path: '/v1/conversations/bunny/queue/bg-sys-item-1',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({ expectedRevision: reorderWithSys.json<ConversationQueue>().revision }),
          });
          assert.equal(delSys.status, 404, 'User delete must never delete non-api queue items');

          // Turn-over Bunny -> MUST delete ONLY `api-item-2` and `api-item-1`, NEVER `bg-sys-item-1`!
          const prep = (
            await rawHttpRequest({
              port: server.port,
              method: 'POST',
              path: '/v1/conversations/bunny/turn-over/prepare',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<TurnOverConfirmation>();
          const turned = (
            await rawHttpRequest({
              port: server.port,
              method: 'POST',
              path: '/v1/conversations/bunny/turn-over',
              headers: authHeaders(server.ownerToken, server.port),
              body: JSON.stringify({ confirmationId: prep.confirmationId }),
            })
          ).json<TurnOverResult>();
          assert.equal(turned.status, 'turned-over');
          assert.deepEqual(
            deletedUpstreamIds.sort(),
            ['api-item-1', 'api-item-2'],
            'Turn-over must clear ONLY source:"api" queue items',
          );
          assert.deepEqual(
            syntheticItems.map((i) => i.itemId),
            ['bg-sys-item-1'],
            'Non-user background-task queue item MUST survive turn-over untouched',
          );
        } finally {
          host.cliService.listQueueMessages = origListQ;
          host.cliService.reorderQueue = origReorderQ;
          host.cliService.deleteQueueItem = origDeleteQ;
        }
      } finally {
        await server.close();
      }
      pass('Group 4: Approval pause, folder auth revocation cancellation & turn-over non-user queue preservation verified');
    }

    // =========================================================================
    // CHECK GROUP 5: Stop Pause, Restart Survival, Reconnect &
    // Crash Reconciliation (Confirmed Completed vs Unknown Execution State)
    // =========================================================================
    {
      const g5Data = resolveIsolatedDataDir(path.join(runRoot, 'g5-data'));
      const g5Workspace = path.join(runRoot, 'g5-workspace');
      mkdirSync(g5Workspace, { recursive: true });
      writeMockConfigYaml(g5Data, mockLlm.baseUrl, mockLlm.apiKey);

      let savedQueuedId = '';
      let completedTurnId = '';
      let bunnySessionId = '';

      // 5A-1: Start Turn 1, enqueue Q_SURVIVE, stopCurrent -> Q_SURVIVE stays paused in SQLite!
      const server1 = await startCoreServer({
        dataDir: g5Data,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g5Workspace,
      });
      try {
        const host1 = server1.engine.getLiveRuntimeHost();
        assert.ok(host1);
        bunnySessionId = (await host1.cliService.getBunnyRoot()).mainSessionId;

        // First run a normal completed turn so we have a real completed turnId in upstream SQLite for 5B-1!
        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          if (isBunny && role === 'tool') return { text: 'Delivered.' };
          return bunnyOrPlainReply(isBunny, 'G5-COMPLETED-BEFORE-CRASH-REPLY');
        });
        const directCompleted = await host1.cliService.sendMessage({
          id: bunnySessionId,
          content: 'G5-COMPLETED-BEFORE-CRASH-USER',
          turnId: 'wish-g5-completed-1',
        });
        assert.equal(directCompleted.ok, true);
        if (directCompleted.ok) {
          for await (const _ of directCompleted.source) {
            // drain
          }
        }
        completedTurnId = 'wish-g5-completed-1';

        const tStopStarted = createDeferred();
        const tStopGate = createDeferred();
        let surviveRanPrematurely = 0;

        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);
          if (isBunny && role === 'tool') return { text: 'Delivered.' };
          if (latest.includes('G5-STOP-TARGET')) {
            tStopStarted.resolve();
            return { ...bunnyOrPlainReply(isBunny, 'SHOULD-BE-ABORTED'), waitBeforeFinish: tStopGate.promise };
          }
          if (latest.includes('G5-SURVIVE-RESTART-ITEM')) {
            surviveRanPrematurely += 1;
            return bunnyOrPlainReply(isBunny, 'G5-SURVIVE-RAN');
          }
          return bunnyOrPlainReply(isBunny, 'G5-OK');
        });

        const sendStop = await rawHttpRequest({
          port: server1.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server1.ownerToken, server1.port),
          body: JSON.stringify({
            requestId: 'g5-stop-t1',
            deliveryMode: 'send',
            text: 'G5-STOP-TARGET',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(sendStop.status, 200);
        await withTimeout(tStopStarted.promise, 'G5 stop target turn to start');

        const enqSurvive = (
          await rawHttpRequest({
            port: server1.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server1.ownerToken, server1.port),
            body: JSON.stringify({
              requestId: 'g5-survive-req',
              deliveryMode: 'enqueue',
              text: 'G5-SURVIVE-RESTART-ITEM',
              attachments: [],
              folders: [],
            }),
          })
        ).json<SendConversationResult>();
        assert.equal(enqSurvive.deliveryMode, 'enqueue');
        savedQueuedId = enqSurvive.message.id;

        // Stop current turn -> queued item MUST NOT auto-run and MUST stay preserved!
        const stopRes = await rawHttpRequest({
          port: server1.port,
          method: 'POST',
          path: '/v1/conversations/bunny/stop',
          headers: authHeaders(server1.ownerToken, server1.port),
        });
        assert.equal(stopRes.status, 204);
        tStopGate.resolve();
        await server1.engine.waitForIdle();
        await new Promise((r) => setTimeout(r, 200));

        assert.equal(surviveRanPrematurely, 0, 'stopCurrent must NOT auto-drain paused queued items');
      } finally {
        await server1.close();
      }

      // Inject 2 simulated pre-crash in-flight operations into `private-queue-meta.json` before restart:
      //  (1) `op-g5-completed`: matches `completedTurnId` which ALREADY completed in SQLite (backfill ONCE, zero duplicate!)
      //  (2) `op-g5-unknown`: crashed mid-submit/turn with NO queued item & NO completed reply -> MUST surface UNKNOWN!
      const stateJsonPath = path.join(g5Data, 'state.json');
      const stateBeforeRestart = JSON.parse(readFileSync(stateJsonPath, 'utf8')) as {
        bunny: { segmentId: string; messages: ChatMessage[] };
        bunnyProjectedRuntimeTurnIds?: string[];
        bunnyProjectedRuntimeMessageIds?: string[];
      };
      // Remove `completedTurnId` from projected messages/turnIds so reconciliation genuinely backfills it!
      stateBeforeRestart.bunny.messages = stateBeforeRestart.bunny.messages.filter(
        (m) => !msgText(m).includes('G5-COMPLETED-BEFORE-CRASH-REPLY'),
      );
      stateBeforeRestart.bunnyProjectedRuntimeTurnIds = (
        stateBeforeRestart.bunnyProjectedRuntimeTurnIds ?? []
      ).filter((id) => id !== completedTurnId);
      stateBeforeRestart.bunnyProjectedRuntimeMessageIds = [];
      writeFileSync(stateJsonPath, JSON.stringify(stateBeforeRestart, null, 2), 'utf8');

      const metaPath = path.join(g5Data, 'private-queue-meta.json');
      const metaRaw = JSON.parse(readFileSync(metaPath, 'utf8')) as {
        inFlight: Record<string, unknown>;
      };
      metaRaw.inFlight['op-g5-completed'] = {
        id: 'op-g5-completed',
        conversationId: 'bunny',
        sessionId: bunnySessionId,
        segmentId: stateBeforeRestart.bunny.segmentId,
        requestId: 'g5-completed-req',
        turnId: completedTurnId,
        deliveryMode: 'send',
        text: 'G5-COMPLETED-BEFORE-CRASH-USER',
        at: new Date().toISOString(),
        phase: 'running',
      };
      metaRaw.inFlight['op-g5-unknown'] = {
        id: 'op-g5-unknown',
        conversationId: 'bunny',
        sessionId: bunnySessionId,
        segmentId: stateBeforeRestart.bunny.segmentId,
        requestId: 'g5-unknown-req',
        turnId: 'wish-g5-lost-turn-999',
        deliveryMode: 'send',
        text: 'G5-CRASHED-UNCONFIRMED-REQUEST',
        at: new Date().toISOString(),
        phase: 'running',
      };
      writeFileSync(metaPath, JSON.stringify(metaRaw, null, 2), 'utf8');

      // 5A-2 + 5B: Restart Core on same dataDir and verify reconciliation!
      let resumeKeepExecuted = 0;
      let surviveAfterResumeExecuted = 0;
      mockLlm.setHandler(async (req) => {
        const isBunny = req.toolNames.includes('send_to_user');
        const role = lastRole(req.messages);
        const latest = lastUserMessageText(req.messages);
        if (isBunny && role === 'tool') return { text: 'Delivered.' };
        if (latest.includes('G5-KEEP-AND-RESUME')) {
          resumeKeepExecuted += 1;
          return bunnyOrPlainReply(isBunny, 'G5-KEEP-AND-RESUME-DONE');
        }
        if (latest.includes('G5-SURVIVE-RESTART-ITEM')) {
          surviveAfterResumeExecuted += 1;
          return bunnyOrPlainReply(isBunny, 'G5-SURVIVE-DRAINED-AFTER-RESTART');
        }
        return bunnyOrPlainReply(isBunny, 'G5-OK');
      });

      const server2 = await startCoreServer({
        dataDir: g5Data,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g5Workspace,
      });
      try {
        // 1. Paused queued item survived restart in SQLite with clean public metadata!
        const queueAfterRestart = (
          await rawHttpRequest({
            port: server2.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(server2.ownerToken, server2.port),
          })
        ).json<ConversationQueue>();
        assert.deepEqual(
          queueAfterRestart.messages.map((m) => m.id),
          [savedQueuedId],
          'Native queued item must survive stop + restart intact',
        );
        assert.equal(queueAfterRestart.messages[0]?.text, 'G5-SURVIVE-RESTART-ITEM');

        // 2. Confirmed completed pre-crash turn was backfilled ONCE (zero duplicate history).
        const snap2 = server2.engine.getSnapshot().state.bunny;
        const backfilledReplies = snap2.messages.filter(
          (m) => m.kind === 'assistant' && msgText(m).includes('G5-COMPLETED-BEFORE-CRASH-REPLY'),
        );
        assert.equal(
          backfilledReplies.length,
          1,
          `Confirmed completed pre-crash turn must backfill exactly once, got ${backfilledReplies.length}`,
        );

        // 3. Unconfirmable pre-crash turn surfaced explicit UNKNOWN execution notice + failed status!
        const unknownNotices = snap2.messages.filter(
          (m) =>
            m.kind === 'notice' &&
            m.tone === 'error' &&
            m.text.includes('执行结果未知') &&
            m.text.includes('G5-CRASHED-UNCONFIRMED-REQUEST'),
        );
        assert.equal(
          unknownNotices.length,
          1,
          'Unconfirmable crashed request must surface explicit unknown-execution warning notice',
        );
        assert.equal(
          snap2.status.state,
          'failed',
          'Conversation status must NOT prematurely report idle/success when execution outcome is unknown',
        );
        assert.ok(
          snap2.status.label.includes('未知'),
          `Expected unknown status label, got: ${snap2.status.label}`,
        );

        // 4. Sending a new immediate message while paused/pending succeeds via pausedQueueAction:'keep'
        //    AND automatically resumes draining `G5-SURVIVE-RESTART-ITEM`!
        const keepRes = await rawHttpRequest({
          port: server2.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server2.ownerToken, server2.port),
          body: JSON.stringify({
            requestId: 'g5-keep-resume-req',
            deliveryMode: 'send',
            text: 'G5-KEEP-AND-RESUME',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(keepRes.status, 200, `keep-and-resume send failed: ${keepRes.status} ${keepRes.body}`);

        await waitUntil(
          () =>
            resumeKeepExecuted === 1 &&
            surviveAfterResumeExecuted === 1 &&
            server2.engine.getSnapshot().state.bunny.messages.some(
              (m) => m.kind === 'assistant' && msgText(m).includes('G5-SURVIVE-DRAINED-AFTER-RESTART'),
            ),
          'keep-and-resume + surviving queued item drained',
          20_000,
        );
        await server2.engine.waitForIdle();
      } finally {
        await server2.close();
      }

      // 5C: Restart a THIRD time -> verify unknown notice is NOT duplicated on subsequent restart!
      const server3 = await startCoreServer({
        dataDir: g5Data,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g5Workspace,
      });
      try {
        const unknownCount = server3.engine
          .getSnapshot()
          .state.bunny.messages.filter(
            (m) => m.kind === 'notice' && m.text.includes('G5-CRASHED-UNCONFIRMED-REQUEST'),
          ).length;
        assert.equal(unknownCount, 1, 'Reconciled unknown notice must NOT duplicate across restarts');
      } finally {
        await server3.close();
      }
      pass('Group 5: Stop pause, restart survival, pausedQueueAction resume & crash unknown-state reconciliation verified');
    }

    // =========================================================================
    // CHECK GROUP 6: Verifier P1/P2 Regressions (Observer Cleanup, Steer 4xx Mapping,
    // Cross-Conversation inFlight Isolation, Deterministic Fallback Revision & Enqueue Crash Window)
    // =========================================================================
    {
      const g6Data = resolveIsolatedDataDir(path.join(runRoot, 'g6-data'));
      const g6Workspace = path.join(runRoot, 'g6-workspace');
      mkdirSync(g6Workspace, { recursive: true });
      writeMockConfigYaml(g6Data, mockLlm.baseUrl, mockLlm.apiKey);

      const server = await startCoreServer({
        dataDir: g6Data,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g6Workspace,
      });
      const bHoldStarted = createDeferred();
      const bHoldGate = createDeferred();
      const mHoldStarted = createDeferred();
      const mHoldGate = createDeferred();

      try {
        const host = server.engine.getLiveRuntimeHost();
        assert.ok(host);
        const bunnySessionId = (await host.cliService.getBunnyRoot()).mainSessionId;

        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);
          if (isBunny && role === 'tool') return { text: 'Delivered.' };
          if (latest.includes('G6-SHARED-REQ-BUNNY')) {
            bHoldStarted.resolve();
            return { ...bunnyOrPlainReply(true, 'G6-BUNNY-DONE'), waitBeforeFinish: bHoldGate.promise };
          }
          if (latest.includes('G6-SHARED-REQ-MINI')) {
            mHoldStarted.resolve();
            return { text: 'G6-MINI-DONE', waitBeforeFinish: mHoldGate.promise };
          }
          return bunnyOrPlainReply(isBunny, 'G6-OK');
        });

        // P1-3: Same requestId across Bunny and MiniApp concurrently must create distinct inFlightOpIds!
        const [bRes, mRes] = await Promise.all([
          rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g6-shared-req-id',
              deliveryMode: 'send',
              text: 'G6-SHARED-REQ-BUNNY',
              attachments: [],
              folders: [],
            }),
          }),
          rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/miniapp%3Ag6-iso/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g6-shared-req-id',
              deliveryMode: 'send',
              text: 'G6-SHARED-REQ-MINI',
              attachments: [],
              folders: [],
            }),
          }),
        ]);
        assert.equal(bRes.status, 200);
        assert.equal(mRes.status, 200);
        await withTimeout(
          Promise.all([bHoldStarted.promise, mHoldStarted.promise]),
          'G6 concurrent Bunny + MiniApp turns with shared requestId',
        );

        const metaDuringBoth = JSON.parse(
          readFileSync(path.join(g6Data, 'private-queue-meta.json'), 'utf8'),
        ) as { inFlight?: Record<string, unknown> };
        assert.ok(
          metaDuringBoth.inFlight?.['op-req-bunny-g6-shared-req-id'],
          'Bunny inFlight record must be scoped by conversationId',
        );
        assert.ok(
          metaDuringBoth.inFlight?.['op-req-miniapp:g6-iso-g6-shared-req-id'],
          'MiniApp inFlight record must be scoped by conversationId without colliding with Bunny',
        );

        // P1-2: Live steer throwing upstream 4xx (READ_ONLY_SESSION) must map to 409 (NOT 500)
        // AND clear its inFlightOpId cleanly!
        const origSteer = host.cliService.steer.bind(host.cliService);
        host.cliService.steer = (async () => {
          const err = new Error('Session is read-only') as Error & { key?: string; status?: number };
          err.key = 'READ_ONLY_SESSION';
          err.status = 409;
          throw err;
        }) as typeof host.cliService.steer;
        try {
          const steer4xx = await rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g6-steer-4xx-req',
              deliveryMode: 'steer',
              text: 'G6-STEER-4XX',
              attachments: [],
              folders: [],
            }),
          });
          assert.equal(
            steer4xx.status,
            409,
            `Upstream 4xx steer rejection must map to 409 instead of 500; got ${steer4xx.status} ${steer4xx.body}`,
          );
          const metaAfterSteer4xx = JSON.parse(
            readFileSync(path.join(g6Data, 'private-queue-meta.json'), 'utf8'),
          ) as { inFlight?: Record<string, unknown> };
          assert.equal(
            metaAfterSteer4xx.inFlight?.['op-req-bunny-g6-steer-4xx-req'],
            undefined,
            'Deterministic 4xx steer rejection must clear inFlightOpId so restart never raises false UNKNOWN',
          );
        } finally {
          host.cliService.steer = origSteer;
        }

        // Release both turns cleanly.
        bHoldGate.resolve();
        mHoldGate.resolve();
        await withTimeout(server.engine.waitForIdle(), 'G6 waitForIdle after concurrent turns');

        // P1-4: Missing `createdAt` on an upstream item without metadata must NOT churn revision
        // or cause 409 QUEUE_REVISION_CONFLICT across repeated GET /queue + PATCH!
        const origListQ = host.cliService.listQueueMessages.bind(host.cliService);
        const origUpdateQ = host.cliService.updateQueueItem.bind(host.cliService);
        const noTimestampItems = [
          {
            itemId: 'g6-no-ts-item',
            sessionId: bunnySessionId,
            status: 'queued',
            source: 'api',
            content: 'G6-NO-CREATED-AT',
          },
        ];
        host.cliService.listQueueMessages = (async (req) => {
          if (req.id === bunnySessionId) {
            return {
              paused: true,
              pendingCount: noTimestampItems.length,
              items: noTimestampItems.map((i) => ({ ...i })),
            };
          }
          return origListQ(req);
        }) as typeof host.cliService.listQueueMessages;
        host.cliService.updateQueueItem = (async (req) => {
          if (req.id === bunnySessionId && req.itemId === 'g6-no-ts-item') {
            noTimestampItems[0]!.content = req.content ?? noTimestampItems[0]!.content;
            return { item: { ...noTimestampItems[0]! } };
          }
          return origUpdateQ(req);
        }) as typeof host.cliService.updateQueueItem;
        try {
          const read1 = (
            await rawHttpRequest({
              port: server.port,
              method: 'GET',
              path: '/v1/conversations/bunny/queue',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<ConversationQueue>();
          await new Promise((r) => setTimeout(r, 25));
          const read2 = (
            await rawHttpRequest({
              port: server.port,
              method: 'GET',
              path: '/v1/conversations/bunny/queue',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<ConversationQueue>();
          assert.equal(
            read2.revision,
            read1.revision,
            'Missing createdAt fallback must be deterministic and never churn revision across reads',
          );
          assert.equal(read2.messages[0]?.enqueuedAt, read1.messages[0]?.enqueuedAt);
          const patchNoTs = await rawHttpRequest({
            port: server.port,
            method: 'PATCH',
            path: '/v1/conversations/bunny/queue/g6-no-ts-item',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              expectedRevision: read2.revision,
              content: { text: 'G6-PATCHED-STABLY', attachments: [], folders: [] },
            }),
          });
          assert.equal(
            patchNoTs.status,
            200,
            `PATCH against item without createdAt must succeed without 409 loop; got ${patchNoTs.status} ${patchNoTs.body}`,
          );
        } finally {
          host.cliService.listQueueMessages = origListQ;
          host.cliService.updateQueueItem = origUpdateQ;
        }

        // P1-1: Early segment-change / abort inside `launchNativeRuntimeTurnObserver` (during `pendingLock`)
        // must clean up `activeNativeTurnObservers` so `waitForIdle()` resolves immediately without hanging!
        await server.engine.handleRuntimeGlobalEvent({
          type: 'session.start',
          payload: {
            sessionId: bunnySessionId,
            turnId: 'g6-early-exit-turn',
            source: 'queued-drain',
            queueItemIds: ['g6-early-item-1', 'g6-early-item-2'],
          },
        });
        // Immediately flip Bunny segment before observer finishes -> observer exits early via `finally`!
        const prepFlip = (
          await rawHttpRequest({
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/turn-over/prepare',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<TurnOverConfirmation>();
        const flipRes = await rawHttpRequest({
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/turn-over',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({ confirmationId: prepFlip.confirmationId }),
        });
        assert.equal(flipRes.status, 200);
        await withTimeout(
          server.engine.waitForIdle(),
          'P1-1 waitForIdle must NOT hang after early observer exit on segment change',
          10_000,
        );
      } finally {
        bHoldGate.resolve();
        mHoldGate.resolve();
        await server.close();
      }
      pass('Group 6: Verifier P1/P2 regressions (observer cleanup, steer 4xx mapping, cross-conv inFlight isolation, stable revision) verified');
    }

    // =========================================================================
    // CHECK GROUP 7: Zero-Touch ~/.minimax Verification
    // =========================================================================
    {
      const homeAfter = snapshotHomeMinimax();
      assert.deepEqual(
        homeAfter,
        homeBefore,
        'Offline W2 native queue verification must never touch ~/.minimax',
      );
      pass('Group 7: Zero-touch ~/.minimax & isolated dataDir verified');
    }

    console.log(
      `\n[tiny-bunny] W2 Native Single Message Queue verification PASSED (${passedGroups} check groups).`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await mockLlm.close().catch(() => undefined);
    try {
      rmSync(runRoot, { recursive: true, force: true });
    } catch {
      // Windows SQLite WAL handle cleanup best-effort
    }
    for (const [key, value] of savedEnv.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

runW2QueueVerification()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error('[tiny-bunny] W2 Native Single Message Queue verification FAILED:', error);
    process.exit(1);
  });
