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

import {
  enforceZeroTelemetryEnvironment,
  resolveIsolatedDataDir,
} from './data-dir.js';
import {
  buildInFlightOpId,
  computeAttachmentSignatureFromInputs,
  computeAttachmentSignatureFromUpstream,
  hasStructuredHostFolderSuffix,
  NativeQueueProjectionStore,
  sanitizeFallbackNativeQueueText,
  startCoreServer,
} from './server/index.js';
import {
  authHeaders,
  createDeferred,
  rawHttpRequest,
  waitUntil,
  withTimeout,
} from './verify-shared/primitives.js';

const VERIFY_HTTP_DEFAULTS = {
  timeoutMs: 20_000,
} as const;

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

function lastUserMessageText(
  messages: readonly Record<string, unknown>[],
): string {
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
            c &&
            typeof c === 'object' &&
            typeof (c as { text?: unknown }).text === 'string'
              ? (c as { text: string }).text
              : '',
          )
          .join('\n'),
      );
    }
  }
  return parts.reverse().join('\n');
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
  readonly waitBetweenChunks?: Promise<void>;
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
      chunks.push(
        typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : (chunk as Buffer),
      );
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
          reqAbort.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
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

    const writeChunk = (
      delta: Record<string, unknown>,
      finishReason: string | null = null,
    ) => {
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
      if (plan.waitBetweenChunks) {
        await Promise.race([
          plan.waitBetweenChunks,
          new Promise<void>((resolve) => {
            if (reqAbort.signal.aborted) {
              resolve();
              return;
            }
            reqAbort.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (reqAbort.signal.aborted) {
          res.end();
          return;
        }
      }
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

  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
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

function writeMockConfigYaml(
  dataDir: string,
  baseUrl: string,
  apiKey: string,
): void {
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

function bunnyOrPlainReply(
  isBunny: boolean,
  text: string,
  chunks?: readonly string[],
): MockLlmTurnPlan {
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
        configSha = createHash('sha256')
          .update(readFileSync(cfgPath))
          .digest('hex');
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
  }) => Promise<{
    readonly space: { readonly id: string; readonly name: string };
  }>;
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
        throw new TypeError(
          `Offline verification blocked external request: ${parsed.hostname}`,
        );
      }
    } catch (err) {
      if (
        err instanceof TypeError &&
        err.message.startsWith('Offline verification blocked')
      ) {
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
    console.log(
      `[tiny-bunny] Running W2 Native Single Message Queue verification (#53) in ${runRoot}`,
    );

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
      writeFileSync(
        sampleAttachmentPath,
        'native queue attachment payload',
        'utf8',
      );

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
          ...VERIFY_HTTP_DEFAULTS,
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
        assert.equal(
          grantRes.status,
          200,
          `grant folder failed: ${grantRes.body}`,
        );

        const regAttRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'POST',
          path: '/v1/attachments/register',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            source: 'picker',
            paths: [sampleAttachmentPath],
          }),
        });
        assert.equal(
          regAttRes.status,
          200,
          `register attachment failed: ${regAttRes.body}`,
        );
        const registeredAtt = regAttRes.json<AttachmentRef[]>()[0];
        assert.ok(registeredAtt?.id);

        const executedOrderBunny: string[] = [];
        const executedOrderMini: string[] = [];
        const miniStreamChunkGate = createDeferred();

        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);
          if (isBunny && role === 'tool') return { text: 'Delivered.' };

          if (latest.includes('G1-BUNNY-T1')) {
            bunnyT1Started.resolve();
            return {
              ...bunnyOrPlainReply(isBunny, 'G1-BUNNY-T1-REPLY'),
              waitBeforeFinish: bunnyT1Gate.promise,
            };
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
            return {
              text: 'G1-MINI-T1-REPLY',
              waitBeforeFinish: miniT1Gate.promise,
            };
          }
          if (latest.includes('G1-MINI-Q1')) {
            executedOrderMini.push('MINI-Q1');
            return {
              chunks: ['MINI-STREAM-A-', 'MINI-STREAM-B-END'],
              waitBetweenChunks: miniStreamChunkGate.promise,
            };
          }
          return bunnyOrPlainReply(isBunny, 'G1-DEFAULT-OK');
        });

        // Start Bunny T1 AND MiniApp T1 concurrently.
        const [bSend, mSend] = await Promise.all([
          rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
          ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
        const persistedState = JSON.parse(
          readFileSync(path.join(g1Data, 'state.json'), 'utf8'),
        ) as {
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
            ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
          ...VERIFY_HTTP_DEFAULTS,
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
          ...VERIFY_HTTP_DEFAULTS,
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
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'PATCH',
          path: `/v1/conversations/bunny/queue/${encodeURIComponent(enqQ2.message.id)}`,
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            expectedRevision: bQueue.revision,
            content: {
              text: 'G1-BUNNY-Q2-EDITED',
              attachments: [],
              folders: [],
            },
          }),
        });
        assert.equal(patchRes.status, 200, `PATCH failed: ${patchRes.body}`);
        const afterPatch = patchRes.json<ConversationQueue>();
        assert.equal(afterPatch.messages[1]?.text, 'G1-BUNNY-Q2-EDITED');

        const reorderRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'PUT',
          path: '/v1/conversations/bunny/queue/order',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            expectedRevision: afterPatch.revision,
            messageIds: [enqQ2.message.id, enqQ1.message.id, enqQ3.message.id],
          }),
        });
        assert.equal(
          reorderRes.status,
          200,
          `PUT order failed: ${reorderRes.body}`,
        );
        const afterReorder = reorderRes.json<ConversationQueue>();
        assert.deepEqual(
          afterReorder.messages.map((m) => m.id),
          [enqQ2.message.id, enqQ1.message.id, enqQ3.message.id],
        );

        const deleteRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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

        // Real-time streaming proof (Margo INFO #1): wait for first chunk `MINI-STREAM-A-`
        // to arrive over SSE while chunk 2 is STILL gated, asserting NO final reply exists yet!
        const readMiniDeltas = () =>
          bunnyEventsSse.events
            .filter(
              (e): e is Extract<CoreEvent, { type: 'message.delta' }> =>
                e.type === 'message.delta' &&
                e.source.kind === 'miniapp' &&
                e.source.appId === 'alpha-queue',
            )
            .map((e) => e.text)
            .join('');
        try {
          await waitUntil(
            () => readMiniDeltas().includes('MINI-STREAM-A-'),
            'MiniApp first live streaming delta MINI-STREAM-A- before turn completion',
            15_000,
          );
          assert.ok(
            !readMiniDeltas().includes('MINI-STREAM-B-END'),
            'Chunk 2 must still be gated when chunk 1 live delta is observed',
          );
          assert.ok(
            !(
              server.engine.getSnapshot().state.details['alpha-queue']
                ?.messages ?? []
            ).some(
              (m) =>
                m.kind === 'assistant' && msgText(m).includes('MINI-STREAM-A-'),
            ),
            'Final assistant message must NOT be committed yet while chunk 2 is still gated',
          );
        } finally {
          miniStreamChunkGate.resolve();
        }

        await waitUntil(
          () =>
            executedOrderBunny.length === 2 &&
            executedOrderMini.length === 1 &&
            server.engine
              .getSnapshot()
              .state.bunny.messages.some(
                (m) =>
                  m.kind === 'assistant' &&
                  msgText(m).includes('G1-BUNNY-Q1-REPLY'),
              ) &&
            (
              server.engine.getSnapshot().state.details['alpha-queue']
                ?.messages ?? []
            ).some(
              (m) =>
                m.kind === 'assistant' &&
                msgText(m).includes('MINI-STREAM-B-END'),
            ),
          'native auto-drain of Bunny & MiniApp queues',
          20_000,
        );
        await server.engine.waitForIdle();

        assert.deepEqual(executedOrderBunny, ['Q2-EDITED', 'Q1']);
        assert.deepEqual(executedOrderMini, ['MINI-Q1']);

        const miniDeltas = readMiniDeltas();
        assert.ok(
          miniDeltas.includes('MINI-STREAM-A-') &&
            miniDeltas.includes('MINI-STREAM-B-END'),
          `MiniApp queued-drain turn must emit live streaming message.delta SSE, got: ${JSON.stringify(miniDeltas)}`,
        );

        // Verify no duplicate assistant replies in Bunny or MiniApp!
        const bunnyFinalReplies = server.engine
          .getSnapshot()
          .state.bunny.messages.filter((m) => m.kind === 'assistant')
          .map(msgText);
        assert.equal(
          bunnyFinalReplies.filter((t) => t.includes('G1-BUNNY-Q2-REPLY'))
            .length,
          1,
          'Q2 reply must appear exactly once',
        );
        assert.equal(
          bunnyFinalReplies.filter((t) => t.includes('G1-BUNNY-Q1-REPLY'))
            .length,
          1,
          'Q1 reply must appear exactly once',
        );

        // Verify both queues settled to empty via `session.queue.updated` + SSE.
        const finalBunnyQueue = (
          await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<ConversationQueue>();
        assert.equal(finalBunnyQueue.messages.length, 0);
        assert.ok(
          bunnyQueueSse.events.length >= 4,
          'Bunny queue SSE must receive queue.changed updates',
        );
        assert.ok(
          miniQueueSse.events.length >= 2,
          'MiniApp queue SSE must receive queue.changed updates',
        );
      } finally {
        bunnyT1Gate.resolve();
        miniT1Gate.resolve();
        await bunnyEventsSse.close();
        await bunnyQueueSse.close();
        await miniQueueSse.close();
        await server.close();
      }
      pass(
        'Group 1: Live native queue CRUD, attachments, streaming echo, session.queue.updated, zero dual-write & Bunny/MiniApp isolation verified',
      );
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
            return {
              ...bunnyOrPlainReply(isBunny, 'G2-HOLD-T1-DONE'),
              waitBeforeFinish: t1Gate.promise,
            };
          }
          if (latest.includes('G2-RACE-FALLBACK-TARGET')) {
            raceTargetExecCount += 1;
            return bunnyOrPlainReply(
              isBunny,
              `G2-RACE-EXEC-${raceTargetExecCount}`,
            );
          }
          if (latest.includes('G2-STEER-ACTIVATED-TARGET')) {
            activatedExecCount += 1;
            return bunnyOrPlainReply(
              isBunny,
              `G2-ACTIVATED-EXEC-${activatedExecCount}`,
            );
          }
          return bunnyOrPlainReply(isBunny, 'G2-OK');
        });

        const s1 = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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
        const origDelete = host.cliService.deleteQueueItem.bind(
          host.cliService,
        );
        let deleteCalledDuringSteer = false;
        let inSteerCall = false;
        let simulatedRaceOnce = false;

        host.cliService.deleteQueueItem = async (req) => {
          if (inSteerCall) deleteCalledDuringSteer = true;
          return origDelete(req);
        };
        host.cliService.steer = async (input) => {
          if (
            !simulatedRaceOnce &&
            input.message?.content?.includes('G2-RACE-FALLBACK-TARGET')
          ) {
            simulatedRaceOnce = true;
            assert.equal(
              input.raceFallback,
              'queue',
              'Busy steer must request raceFallback:"queue"',
            );
            const enq = await host.cliService.enqueueMessage({
              id: input.sessionId,
              content: input.message.content,
              clientRequestId: `side-message:${input.producerId}:${input.idempotencyKey}`,
            });
            assert.ok(enq.itemId, 'enqueued fallback item must have itemId');
            return {
              turnId: 'turn_simulated_race_fallback',
              mode: 'queued',
              queue: {
                itemId: enq.itemId,
                position: enq.position ?? 1,
                ahead: 1,
              },
            };
          }
          return origSteer(input);
        };

        inSteerCall = true;
        const steerRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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
            server.engine
              .getSnapshot()
              .state.bunny.messages.some(
                (m) =>
                  m.kind === 'assistant' &&
                  msgText(m).includes('G2-RACE-EXEC-1'),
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
            return {
              ...bunnyOrPlainReply(isBunny, 'G2-HOLD-T2-DONE'),
              waitBeforeFinish: t2Gate.promise,
            };
          }
          if (latest.includes('G2-STEER-ACTIVATED-TARGET')) {
            activatedExecCount += 1;
            return bunnyOrPlainReply(
              isBunny,
              `G2-ACTIVATED-EXEC-${activatedExecCount}`,
            );
          }
          return bunnyOrPlainReply(isBunny, 'G2-OK');
        });
        await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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
          ...VERIFY_HTTP_DEFAULTS,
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
            .state.bunny.messages.filter(
              (m) =>
                m.kind === 'user' && msgText(m).includes('G2-DUP-RECEIPT-TEXT'),
            ).length,
          0,
          'Upstream duplicate steer receipt must NOT append duplicate user history',
        );

        t2Gate.resolve();
        await server.engine.waitForIdle();
      } finally {
        await server.close();
      }
      pass(
        'Group 2: Steer race-fallback (zero delete-then-copy), duplicate receipt idempotency & at-most-once execution verified',
      );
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
          host.host.apiHost as unknown as {
            boundAssignmentTools?: BoundAssignmentToolsLike;
          }
        ).boundAssignmentTools;
        assert.ok(bound?.createWorkline && bound?.createAssignment);

        const t1Started = createDeferred();
        const t1Gate = createDeferred();
        const workerStarted = createDeferred();
        const workerGate = createDeferred();
        const reportTurnStarted = createDeferred();
        const reportTurnGate = createDeferred();
        const idleWorkerStarted = createDeferred();
        const idleWorkerGate = createDeferred();
        const idleWakeReportStarted = createDeferred();
        const idleWakeReportGate = createDeferred();

        let userQueuedExecuted = 0;
        let reportWakeExecuted = 0;
        let secondUserQueuedExecuted = 0;
        let idleWakeReportExecuted = 0;
        let thirdUserQueuedExecuted = 0;

        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);

          if (!isBunny) {
            // Background worker sessions
            if (latest.includes('G3-IDLE-WAKE-TASK')) {
              idleWorkerStarted.resolve();
              return {
                text: 'WORKER-G3-IDLE-WAKE-OK',
                waitBeforeFinish: idleWorkerGate.promise,
              };
            }
            workerStarted.resolve();
            return {
              text: 'WORKER-G3-FINISHED-OK',
              waitBeforeFinish: workerGate.promise,
            };
          }

          if (role === 'tool') return { text: 'Delivered.' };

          if (latest.includes('G3-HOLD-BUNNY-T1')) {
            t1Started.resolve();
            return {
              ...bunnyOrPlainReply(true, 'G3-BUNNY-T1-DONE'),
              waitBeforeFinish: t1Gate.promise,
            };
          }
          if (latest.includes('G3-USER-CONCURRENT-Q1')) {
            userQueuedExecuted += 1;
            return bunnyOrPlainReply(true, 'G3-USER-Q1-ANSWERED');
          }
          if (latest.includes('G3-USER-BEHIND-REPORT-Q2')) {
            secondUserQueuedExecuted += 1;
            return bunnyOrPlainReply(true, 'G3-USER-Q2-AFTER-REPORT-ANSWERED');
          }
          if (latest.includes('G3-USER-DURING-IDLE-WAKE-Q3')) {
            thirdUserQueuedExecuted += 1;
            return bunnyOrPlainReply(
              true,
              'G3-USER-Q3-AFTER-IDLE-WAKE-ANSWERED',
            );
          }
          if (
            latest.includes('WORKER-G3-IDLE-WAKE-OK') ||
            latest.includes('G3-IDLE-WAKE-TASK')
          ) {
            idleWakeReportExecuted += 1;
            idleWakeReportStarted.resolve();
            return {
              ...bunnyOrPlainReply(true, 'G3-IDLE-WAKE-REPORT-DELIVERED'),
              waitBeforeFinish: idleWakeReportGate.promise,
            };
          }
          if (
            latest.includes('WORKER-G3-FINISHED-OK') ||
            latest.includes('task-report') ||
            latest.includes('G3-BG-TASK')
          ) {
            reportWakeExecuted += 1;
            reportTurnStarted.resolve();
            return {
              ...bunnyOrPlainReply(true, 'G3-TASK-REPORT-DELIVERED-TO-USER'),
              waitBeforeFinish: reportTurnGate.promise,
            };
          }
          return bunnyOrPlainReply(true, 'G3-FALLBACK-OK');
        });

        const g3Sse = await connectSse<CoreEvent>({
          port: server.port,
          token: server.ownerToken,
          path: '/v1/events',
        });
        const g3WatchAbort = new AbortController();
        const reportParked = createDeferred();
        let createdAssignSessionId = '';
        const g3EventWatch = (async () => {
          try {
            for await (const ev of host.cliService.watchEvents(
              g3WatchAbort.signal,
            )) {
              if (g3WatchAbort.signal.aborted) break;
              if (
                ev.type === 'assignment.updated' &&
                ev.payload &&
                typeof ev.payload === 'object'
              ) {
                const assignment = (
                  ev.payload as { assignment?: Record<string, unknown> }
                ).assignment;
                const sess = assignment?.session as
                  | { sessionId?: string }
                  | undefined;
                if (
                  assignment?.reportPending === true &&
                  (!createdAssignSessionId ||
                    sess?.sessionId === createdAssignSessionId)
                ) {
                  reportParked.resolve();
                }
              }
            }
          } catch {
            // Expected on abort during cleanup.
          }
        })();

        try {
          // 1. Start Bunny Turn 1 and hold it open.
          const startT1 = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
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
          const createdAssign = await bound.createAssignment({
            callerSessionId: bunnyRoot.mainSessionId,
            space: space.space.id,
            title: 'G3-BG-TASK',
            content: 'Finish background work for G3-BG-TASK',
            userWords: 'Run G3-BG-TASK',
            doneWhen: ['WORKER-G3-FINISHED-OK'],
          });
          createdAssignSessionId = createdAssign.sessionId;
          await withTimeout(
            workerStarted.promise,
            'G3 background worker to start',
          );

          // 3. Enqueue user message Q1 into native queue AND finish the background worker WHILE Turn 1 is still active
          // so BOTH `QueueDispatcher` (Q1) and `report.service.ts` (`<task-report>`) wake on Turn 1's finish!
          const q1Res = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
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
          // Deterministically wait until `report.service.ts` has ACTUALLY registered the completed
          // worker's report (`assignment.updated` with `reportPending === true`) AND parked it
          // waiting on busy Bunny Turn 1 while Q1 is ALSO still pending (`55f0023e7ac7`)!
          await withTimeout(
            reportParked.promise,
            'G3 background task report to register and park (reportPending=true) while T1 is busy',
            15_000,
          );
          assert.equal(
            reportWakeExecuted,
            0,
            'Background report wake must stay parked while Bunny Turn 1 is still active',
          );
          const qBeforeRelease = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: server.port,
              method: 'GET',
              path: '/v1/conversations/bunny/queue',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<ConversationQueue>();
          assert.ok(
            qBeforeRelease.messages.some(
              (m) => m.text === 'G3-USER-CONCURRENT-Q1',
            ),
            'Q1 must still be pending in native queue when T1 releases to race with parked <task-report>',
          );

          // 4. Release Turn 1 -> both Q1 and `<task-report>` race cleanly on upstream's single TurnRepository lock!
          t1Gate.resolve();

          // Wait until `<task-report>` wake turn is actively running on Bunny main session!
          await withTimeout(
            reportTurnStarted.promise,
            'G3 report wake turn to start',
          );

          // 5. WHILE `<task-report>` turn is running on Bunny main session:
          //    - Public `GET /v1/snapshot` MUST report `bunny.status.state === 'working'` so Renderer
          //      routes concurrent input through `enqueue`/`steer` instead of `send` (Refs #38);
          //    - Plain user `send` MUST be rejected with 409 CONVERSATION_BUSY (never clobbering `<task-report>`);
          //    - User `enqueue` MUST queue cleanly behind `<task-report>` and execute right after!
          await waitUntil(
            async () => {
              const snap = (
                await rawHttpRequest({
                  ...VERIFY_HTTP_DEFAULTS,
                  port: server.port,
                  method: 'GET',
                  path: '/v1/snapshot',
                  headers: authHeaders(server.ownerToken, server.port),
                })
              ).json<{ state: { bunny: { status: { state: string } } } }>();
              return snap.state.bunny.status.state === 'working';
            },
            'GET /v1/snapshot bunny.status.state === working during handoff task_report wake turn',
            10_000,
          );
          const busyDuringReport = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
                replies.some((t) =>
                  t.includes('G3-TASK-REPORT-DELIVERED-TO-USER'),
                ) &&
                replies.some((t) =>
                  t.includes('G3-USER-Q2-AFTER-REPORT-ANSWERED'),
                )
              );
            },
            'all three turns (user Q1, task_report wake, and user Q2 behind report) settled',
            25_000,
          );
          await server.engine.waitForIdle();

          assert.equal(
            userQueuedExecuted,
            1,
            'Concurrent user Q1 must execute exactly once',
          );
          assert.equal(
            reportWakeExecuted,
            1,
            'Concurrent task_report wake must execute exactly once',
          );
          assert.equal(
            secondUserQueuedExecuted,
            1,
            'User Q2 enqueued during task_report must execute exactly once',
          );

          // 6. Idle-to-wake `<task-report>` regression (exact #38 real-model bug):
          //    When Bunny is completely idle/background and an upstream background `<task-report>`
          //    wake turn starts on `bunnyMainSessionId`, Core MUST immediately transition
          //    `bunny.status.state` to `'working'` AND emit `status.changed` over SSE!
          await waitUntil(
            () => {
              if (
                server.engine.getSnapshot().state.bunny.status.state !== 'idle'
              ) {
                return false;
              }
              const sawQ2Final = g3Sse.events.some(
                (ev) =>
                  ev.type === 'message.upsert' &&
                  ev.source.kind === 'bunny' &&
                  ev.message.kind === 'assistant' &&
                  msgText(ev.message).includes(
                    'G3-USER-Q2-AFTER-REPORT-ANSWERED',
                  ),
              );
              if (!sawQ2Final) return false;
              const statusEvents = g3Sse.events.filter(
                (ev) =>
                  ev.type === 'status.changed' && ev.source.kind === 'bunny',
              );
              const lastStatus = statusEvents[statusEvents.length - 1];
              return Boolean(
                lastStatus &&
                  lastStatus.type === 'status.changed' &&
                  lastStatus.status.state === 'idle',
              );
            },
            'Bunny + SSE stream to settle completely to idle after Q2 before idle-to-wake test',
            10_000,
          );
          const sseCursorBeforeIdleWake = g3Sse.events.length;
          await bound.createAssignment({
            callerSessionId: bunnyRoot.mainSessionId,
            space: space.space.id,
            title: 'G3-IDLE-WAKE-TASK',
            content: 'Finish idle-wake work for G3-IDLE-WAKE-TASK',
            userWords: 'Run G3-IDLE-WAKE-TASK',
            doneWhen: ['WORKER-G3-IDLE-WAKE-OK'],
          });
          await withTimeout(
            idleWorkerStarted.promise,
            'G3 idle-wake worker to start',
          );
          idleWorkerGate.resolve();
          await withTimeout(
            idleWakeReportStarted.promise,
            'G3 idle-to-wake report turn to start',
          );

          await waitUntil(
            async () => {
              const snap = (
                await rawHttpRequest({
                  ...VERIFY_HTTP_DEFAULTS,
                  port: server.port,
                  method: 'GET',
                  path: '/v1/snapshot',
                  headers: authHeaders(server.ownerToken, server.port),
                })
              ).json<{ state: { bunny: { status: { state: string } } } }>();
              const sawWorkingSse = g3Sse.events
                .slice(sseCursorBeforeIdleWake)
                .some(
                  (ev) =>
                    ev.type === 'status.changed' &&
                    ev.source.kind === 'bunny' &&
                    ev.status.state === 'working',
                );
              return (
                snap.state.bunny.status.state === 'working' && sawWorkingSse
              );
            },
            'GET /v1/snapshot working + SSE status.changed(working) during idle-to-wake task_report',
            10_000,
          );

          const q3DuringIdleWake = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g3-user-q3-idle-wake',
              deliveryMode: 'enqueue',
              text: 'G3-USER-DURING-IDLE-WAKE-Q3',
              attachments: [],
              folders: [],
            }),
          });
          assert.equal(q3DuringIdleWake.status, 200);

          idleWakeReportGate.resolve();
          await waitUntil(
            () => {
              const replies = server.engine
                .getSnapshot()
                .state.bunny.messages.filter((m) => m.kind === 'assistant')
                .map(msgText);
              return (
                replies.some((t) =>
                  t.includes('G3-IDLE-WAKE-REPORT-DELIVERED'),
                ) &&
                replies.some((t) =>
                  t.includes('G3-USER-Q3-AFTER-IDLE-WAKE-ANSWERED'),
                ) &&
                server.engine.getSnapshot().state.bunny.status.state === 'idle'
              );
            },
            'idle-to-wake report + Q3 completed and Bunny returned to idle',
            20_000,
          );
          await server.engine.waitForIdle();
          assert.equal(
            idleWakeReportExecuted,
            1,
            'Idle-to-wake report must execute exactly once',
          );
          assert.equal(
            thirdUserQueuedExecuted,
            1,
            'User Q3 enqueued during idle-to-wake must execute once',
          );
        } finally {
          g3WatchAbort.abort();
          await g3EventWatch.catch(() => undefined);
          await g3Sse.close().catch(() => undefined);
        }
      } finally {
        await server.close();
      }
      pass(
        'Group 3: Concurrent user message + task_report wake race (neither lost nor consuming each other) verified',
      );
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
          ...VERIFY_HTTP_DEFAULTS,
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
            return {
              ...bunnyOrPlainReply(isBunny, 'G4-T1-DONE'),
              waitBeforeFinish: t1Gate.promise,
            };
          }
          if (
            latest.includes('G4-MUST-BE-CANCELLED-ON-REVOKE') ||
            latest.includes(g4Revokable)
          ) {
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
          ...VERIFY_HTTP_DEFAULTS,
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
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g4-rev-item',
            deliveryMode: 'enqueue',
            text: 'G4-MUST-BE-CANCELLED-ON-REVOKE',
            attachments: [],
            folders: [
              { id: 'f-revokable', name: 'RevokableDir', kind: 'folder' },
            ],
          }),
        });
        assert.equal(revEnq.status, 200);

        const cleanEnq = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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
        const cleanItemId =
          cleanEnq.json<
            Extract<SendConversationResult, { deliveryMode: 'enqueue' }>
          >().message.id;

        // Revoke `f-revokable` BEFORE Turn 1 ends!
        const revokeRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'PUT',
          path: '/v1/settings',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            kind: 'revoke-folder',
            folderId: 'f-revokable',
          }),
        });
        assert.equal(revokeRes.status, 200);

        // Verify queue now contains ONLY the clean item (revoked item immediately cancelled in native SQLite!).
        const qAfterRevoke = (
          await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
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
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'PATCH',
          path: `/v1/conversations/bunny/queue/${encodeURIComponent(cleanItemId)}`,
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            expectedRevision: qAfterRevoke.revision,
            content: {
              text: 'TRY-REVOKED-FOLDER',
              attachments: [],
              folders: [
                { id: 'f-revokable', name: 'RevokableDir', kind: 'folder' },
              ],
            },
          }),
        });
        assert.equal(
          unauthorizedPatch.status,
          403,
          'PATCH with revoked folder must fail with 403',
        );

        // Release Turn 1 -> clean item executes, revoked item NEVER executes!
        t1Gate.resolve();
        await waitUntil(
          () =>
            afterApprovalExecuted === 1 &&
            server.engine
              .getSnapshot()
              .state.bunny.messages.some(
                (m) =>
                  m.kind === 'assistant' &&
                  msgText(m).includes('G4-SURVIVING-DONE'),
              ),
          'clean item after folder revocation',
          15_000,
        );
        await server.engine.waitForIdle();
        assert.equal(
          revokedItemExecuted,
          0,
          'Revoked-folder queued item must NEVER execute',
        );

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
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'PUT',
          path: '/v1/cli/security/permission-mode',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({ mode: 'default' }),
        });
        assert.equal(
          setModeRes.status,
          200,
          `set permission mode failed: ${setModeRes.status} ${setModeRes.body}`,
        );
        const rules0 = (
          await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'GET',
            path: '/v1/cli/security/rules',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<{ revision: string }>();
        const addAskRule = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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
        assert.equal(
          addAskRule.status,
          200,
          `add ask rule failed: ${addAskRule.status} ${addAskRule.body}`,
        );

        const permSend = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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
          );
        assert.ok(permCard, 'pending permission card must exist on perm-app');

        // Enqueue Q_AFTER_APPROVAL while waiting on approval!
        const qDuringPerm = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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
        assert.equal(
          afterPermExec,
          0,
          'Queued item must NOT run while approval card is pending',
        );
        const permQueueBeforeReply = (
          await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'GET',
            path: '/v1/conversations/miniapp%3Aperm-app/queue',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<ConversationQueue>();
        assert.equal(permQueueBeforeReply.messages.length, 1);

        // Deny the destructive probe command cleanly so Turn 1 settles -> queued item MUST auto-drain!
        const replyPerm = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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
            (
              server.engine.getSnapshot().state.details['perm-app']?.messages ??
              []
            ).some(
              (m) =>
                m.kind === 'assistant' &&
                msgText(m).includes('G4-AFTER-APPROVAL-DRAINED'),
            ),
          'auto-drain after approval card answered',
          15_000,
        );
        await server.engine.waitForIdle();

        // 4C: Turn-over MUST NOT delete non-user (`background-task` / `communication`) queued items,
        // and user `reorderQueue` MUST preserve coexisting non-user queued items!
        const origListQ = host.cliService.listQueueMessages.bind(
          host.cliService,
        );
        const origReorderQ = host.cliService.reorderQueue.bind(host.cliService);
        const origDeleteQ = host.cliService.deleteQueueItem.bind(
          host.cliService,
        );

        const syntheticItems = [
          {
            itemId: 'api-item-1',
            sessionId: bunnyRoot.mainSessionId,
            status: 'queued',
            source: 'api',
            content: 'API-1',
            createdAt: Date.now(),
          },
          {
            itemId: 'bg-sys-item-1',
            sessionId: bunnyRoot.mainSessionId,
            status: 'queued',
            source: 'background-task',
            content: 'SYS-BG-DO-NOT-DELETE',
            createdAt: Date.now() + 1,
          },
          {
            itemId: 'api-item-2',
            sessionId: bunnyRoot.mainSessionId,
            status: 'queued',
            source: 'api',
            content: 'API-2',
            createdAt: Date.now() + 2,
          },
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
              ...req.itemIds.map((id) => {
                const found = byId.get(id);
                assert.ok(found, `synthetic item ${id} must exist`);
                return found;
              }),
            );
            return { items: syntheticItems.map((i) => ({ ...i })) };
          }
          return origReorderQ(req);
        };
        host.cliService.deleteQueueItem = async (req) => {
          if (req.id === bunnyRoot.mainSessionId) {
            deletedUpstreamIds.push(req.itemId);
            const idx = syntheticItems.findIndex(
              (i) => i.itemId === req.itemId,
            );
            if (idx >= 0) syntheticItems.splice(idx, 1);
            return {};
          }
          return origDeleteQ(req);
        };

        try {
          // GET /queue must expose ONLY the 2 `source: 'api'` items (hiding `bg-sys-item-1`).
          const visibleQ = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'DELETE',
            path: '/v1/conversations/bunny/queue/bg-sys-item-1',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              expectedRevision:
                reorderWithSys.json<ConversationQueue>().revision,
            }),
          });
          assert.equal(
            delSys.status,
            404,
            'User delete must never delete non-api queue items',
          );

          // Turn-over Bunny -> MUST delete ONLY `api-item-2` and `api-item-1`, NEVER `bg-sys-item-1`!
          const prep = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: server.port,
              method: 'POST',
              path: '/v1/conversations/bunny/turn-over/prepare',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<TurnOverConfirmation>();
          const turned = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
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
      pass(
        'Group 4: Approval pause, folder auth revocation cancellation & turn-over non-user queue preservation verified',
      );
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
      let revisionBeforeRestart = '';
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
            return {
              ...bunnyOrPlainReply(isBunny, 'SHOULD-BE-ABORTED'),
              waitBeforeFinish: tStopGate.promise,
            };
          }
          if (latest.includes('G5-SURVIVE-RESTART-ITEM')) {
            surviveRanPrematurely += 1;
            return bunnyOrPlainReply(isBunny, 'G5-SURVIVE-RAN');
          }
          return bunnyOrPlainReply(isBunny, 'G5-OK');
        });

        const sendStop = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
          ...VERIFY_HTTP_DEFAULTS,
          port: server1.port,
          method: 'POST',
          path: '/v1/conversations/bunny/stop',
          headers: authHeaders(server1.ownerToken, server1.port),
        });
        assert.equal(stopRes.status, 204);
        tStopGate.resolve();
        await server1.engine.waitForIdle();
        await new Promise((r) => setTimeout(r, 200));

        assert.equal(
          surviveRanPrematurely,
          0,
          'stopCurrent must NOT auto-drain paused queued items',
        );
        const queueBeforeRestart = (
          await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server1.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(server1.ownerToken, server1.port),
          })
        ).json<ConversationQueue>();
        revisionBeforeRestart = queueBeforeRestart.revision;
      } finally {
        await server1.close();
      }

      // Inject 2 simulated pre-crash in-flight operations into `private-queue-meta.json` before restart:
      //  (1) `op-g5-completed`: matches `completedTurnId` which ALREADY completed in SQLite (backfill ONCE, zero duplicate!)
      //  (2) `op-g5-unknown`: crashed mid-submit/turn with NO queued item & NO completed reply -> MUST surface UNKNOWN!
      const stateJsonPath = path.join(g5Data, 'state.json');
      const stateBeforeRestart = JSON.parse(
        readFileSync(stateJsonPath, 'utf8'),
      ) as {
        bunny: { segmentId: string; messages: ChatMessage[] };
        bunnyProjectedRuntimeTurnIds?: string[];
        bunnyProjectedRuntimeMessageIds?: string[];
      };
      // Remove `completedTurnId` from projected messages/turnIds so reconciliation genuinely backfills it!
      stateBeforeRestart.bunny.messages =
        stateBeforeRestart.bunny.messages.filter(
          (m) => !msgText(m).includes('G5-COMPLETED-BEFORE-CRASH-REPLY'),
        );
      stateBeforeRestart.bunnyProjectedRuntimeTurnIds = (
        stateBeforeRestart.bunnyProjectedRuntimeTurnIds ?? []
      ).filter((id) => id !== completedTurnId);
      stateBeforeRestart.bunnyProjectedRuntimeMessageIds = [];
      writeFileSync(
        stateJsonPath,
        JSON.stringify(stateBeforeRestart, null, 2),
        'utf8',
      );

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
            ...VERIFY_HTTP_DEFAULTS,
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
        assert.equal(
          queueAfterRestart.messages[0]?.text,
          'G5-SURVIVE-RESTART-ITEM',
        );
        assert.equal(
          queueAfterRestart.revision,
          revisionBeforeRestart,
          'Unchanged paused non-empty queue must preserve revision across restart (Margo P2 #18)',
        );
        const editWithPreRestartRev = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server2.port,
          method: 'PATCH',
          path: `/v1/conversations/bunny/queue/${encodeURIComponent(savedQueuedId)}`,
          headers: authHeaders(server2.ownerToken, server2.port),
          body: JSON.stringify({
            expectedRevision: revisionBeforeRestart,
            content: {
              text: 'G5-SURVIVE-RESTART-ITEM',
              attachments: [],
              folders: [],
            },
          }),
        });
        assert.equal(
          editWithPreRestartRev.status,
          200,
          `Edit using pre-restart revision must succeed without 409, got ${editWithPreRestartRev.status}: ${editWithPreRestartRev.body}`,
        );

        // 2. Confirmed completed pre-crash turn was backfilled ONCE (zero duplicate history).
        const snap2 = server2.engine.getSnapshot().state.bunny;
        const backfilledReplies = snap2.messages.filter(
          (m) =>
            m.kind === 'assistant' &&
            msgText(m).includes('G5-COMPLETED-BEFORE-CRASH-REPLY'),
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
          ...VERIFY_HTTP_DEFAULTS,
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
        assert.equal(
          keepRes.status,
          200,
          `keep-and-resume send failed: ${keepRes.status} ${keepRes.body}`,
        );

        await waitUntil(
          () =>
            resumeKeepExecuted === 1 &&
            surviveAfterResumeExecuted === 1 &&
            server2.engine
              .getSnapshot()
              .state.bunny.messages.some(
                (m) =>
                  m.kind === 'assistant' &&
                  msgText(m).includes('G5-SURVIVE-DRAINED-AFTER-RESTART'),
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
            (m) =>
              m.kind === 'notice' &&
              m.text.includes('G5-CRASHED-UNCONFIRMED-REQUEST'),
          ).length;
        assert.equal(
          unknownCount,
          1,
          'Reconciled unknown notice must NOT duplicate across restarts',
        );
      } finally {
        await server3.close();
      }
      pass(
        'Group 5: Stop pause, restart survival, pausedQueueAction resume & crash unknown-state reconciliation verified',
      );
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
        const bunnySessionId = (await host.cliService.getBunnyRoot())
          .mainSessionId;

        mockLlm.setHandler(async (req) => {
          const isBunny = req.toolNames.includes('send_to_user');
          const role = lastRole(req.messages);
          const latest = lastUserMessageText(req.messages);
          if (isBunny && role === 'tool') return { text: 'Delivered.' };
          if (latest.includes('G6-SHARED-REQ-BUNNY')) {
            bHoldStarted.resolve();
            return {
              ...bunnyOrPlainReply(true, 'G6-BUNNY-DONE'),
              waitBeforeFinish: bHoldGate.promise,
            };
          }
          if (latest.includes('G6-SHARED-REQ-MINI')) {
            mHoldStarted.resolve();
            return {
              text: 'G6-MINI-DONE',
              waitBeforeFinish: mHoldGate.promise,
            };
          }
          return bunnyOrPlainReply(isBunny, 'G6-OK');
        });

        // P1-3: Same requestId across Bunny and MiniApp concurrently must create distinct inFlightOpIds!
        const [bRes, mRes] = await Promise.all([
          rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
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
            ...VERIFY_HTTP_DEFAULTS,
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
          metaDuringBoth.inFlight?.[
            buildInFlightOpId('bunny', 'g6-shared-req-id')
          ],
          'Bunny inFlight record must be scoped by collision-free conversationId key',
        );
        assert.ok(
          metaDuringBoth.inFlight?.[
            buildInFlightOpId('miniapp:g6-iso', 'g6-shared-req-id')
          ],
          'MiniApp inFlight record must be scoped by collision-free conversationId key without colliding with Bunny',
        );

        // P1-2: Live steer throwing upstream 4xx (READ_ONLY_SESSION) must map to 409 (NOT 500)
        // AND clear its inFlightOpId cleanly!
        const origSteer = host.cliService.steer.bind(host.cliService);
        host.cliService.steer = (async () => {
          const err = new Error('Session is read-only') as Error & {
            key?: string;
            status?: number;
          };
          err.key = 'READ_ONLY_SESSION';
          err.status = 409;
          throw err;
        }) as typeof host.cliService.steer;
        try {
          const steer4xx = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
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
            metaAfterSteer4xx.inFlight?.[
              buildInFlightOpId('bunny', 'g6-steer-4xx-req')
            ],
            undefined,
            'Deterministic 4xx steer rejection must clear inFlightOpId so restart never raises false UNKNOWN',
          );
        } finally {
          host.cliService.steer = origSteer;
        }

        // Release both turns cleanly.
        bHoldGate.resolve();
        mHoldGate.resolve();
        await withTimeout(
          server.engine.waitForIdle(),
          'G6 waitForIdle after concurrent turns',
        );

        // P1-4: Missing `createdAt` on an upstream item without metadata must NOT churn revision
        // or cause 409 QUEUE_REVISION_CONFLICT across repeated GET /queue + PATCH!
        const origListQ = host.cliService.listQueueMessages.bind(
          host.cliService,
        );
        const origUpdateQ = host.cliService.updateQueueItem.bind(
          host.cliService,
        );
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
            const firstItem = noTimestampItems[0];
            assert.ok(firstItem, 'g6-no-ts-item must exist');
            firstItem.content = req.content ?? firstItem.content;
            return { item: { ...firstItem } };
          }
          return origUpdateQ(req);
        }) as typeof host.cliService.updateQueueItem;
        try {
          const read1 = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: server.port,
              method: 'GET',
              path: '/v1/conversations/bunny/queue',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<ConversationQueue>();
          await new Promise((r) => setTimeout(r, 25));
          const read2 = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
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
          assert.equal(
            read2.messages[0]?.enqueuedAt,
            read1.messages[0]?.enqueuedAt,
          );
          const patchNoTs = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'PATCH',
            path: '/v1/conversations/bunny/queue/g6-no-ts-item',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              expectedRevision: read2.revision,
              content: {
                text: 'G6-PATCHED-STABLY',
                attachments: [],
                folders: [],
              },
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

        // P1-1 / Margo INFO #3: Gated turn-over holds `turnOverInProgressByKey` BEFORE segment switches.
        // Inject `session.start` while turn-over is paused, verify `resumeSession` is NOT called,
        // then complete the segment flip and confirm `resumeSession` was NEVER called and `waitForIdle()` resolves!
        const origCompaction = host.cliService.requestCompaction.bind(
          host.cliService,
        );
        const origResume = host.cliService.resumeSession.bind(host.cliService);
        const turnOverPaused = createDeferred();
        const turnOverRelease = createDeferred();
        let resumeCallsDuringTurnOver = 0;
        host.cliService.requestCompaction = (async (req) => {
          turnOverPaused.resolve();
          await turnOverRelease.promise;
          return origCompaction(req);
        }) as typeof host.cliService.requestCompaction;
        host.cliService.resumeSession = (async (req) => {
          resumeCallsDuringTurnOver += 1;
          return origResume(req);
        }) as typeof host.cliService.resumeSession;
        try {
          const prepFlip = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: server.port,
              method: 'POST',
              path: '/v1/conversations/bunny/turn-over/prepare',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<TurnOverConfirmation>();
          const flipPromise = rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/turn-over',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({ confirmationId: prepFlip.confirmationId }),
          });
          await withTimeout(
            turnOverPaused.promise,
            'G6 turn-over to pause inside requestCompaction',
          );
          await server.engine.handleRuntimeGlobalEvent({
            type: 'session.start',
            payload: {
              sessionId: bunnySessionId,
              turnId: 'g6-early-exit-turn',
              source: 'queued-drain',
              queueItemIds: ['g6-early-item-1', 'g6-early-item-2'],
            },
          });
          await new Promise((r) => setTimeout(r, 30));
          assert.equal(
            resumeCallsDuringTurnOver,
            0,
            'Observer waiting on active turn-over gate must NOT call resumeSession before segment switches',
          );
          turnOverRelease.resolve();
          const flipRes = await flipPromise;
          assert.equal(
            flipRes.status,
            200,
            `Gated turn-over failed: ${flipRes.body}`,
          );
          await withTimeout(
            server.engine.waitForIdle(),
            'P1-1 waitForIdle must NOT hang after early observer exit on segment change',
            10_000,
          );
          assert.equal(
            resumeCallsDuringTurnOver,
            0,
            'Early-exiting observer after segment flip must NEVER invoke resumeSession',
          );
        } finally {
          host.cliService.requestCompaction = origCompaction;
          host.cliService.resumeSession = origResume;
          turnOverRelease.resolve();
        }

        // Margo P1 #2: Concurrent `POST /stop` while `enqueueMessage` holds the conversation lock
        // and triggers `session.start` (`queued-drain`) MUST NOT deadlock!
        const origEnqueue = host.cliService.enqueueMessage.bind(
          host.cliService,
        );
        const enqEntered = createDeferred();
        const enqRelease = createDeferred();
        host.cliService.enqueueMessage = (async (req) => {
          enqEntered.resolve();
          await enqRelease.promise;
          return origEnqueue(req);
        }) as typeof host.cliService.enqueueMessage;
        try {
          const enqReqPromise = rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              requestId: 'g6-p1-2-enq',
              deliveryMode: 'enqueue',
              text: 'G6-P1-2-NO-DEADLOCK',
              attachments: [],
              folders: [],
            }),
          });
          await withTimeout(
            enqEntered.promise,
            'P1 #2 enqueueMessage to enter',
          );
          // Fire `session.start` (`queued-drain`) AND concurrent `POST /stop` while enqueue holds lock!
          await server.engine.handleRuntimeGlobalEvent({
            type: 'session.start',
            payload: {
              sessionId: bunnySessionId,
              turnId: 'g6-p1-2-race-turn',
              source: 'queued-drain',
              queueItemIds: ['g6-p1-2-item'],
            },
          });
          const stopPromise = rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/stop',
            headers: authHeaders(server.ownerToken, server.port),
          });
          await new Promise((r) => setTimeout(r, 30));
          enqRelease.resolve();
          const [enqOutcome, stopOutcome] = await withTimeout(
            Promise.all([enqReqPromise, stopPromise]),
            'P1 #2 concurrent enqueue + queued-drain observer + stop must complete without deadlock',
            10_000,
          );
          assert.equal(
            enqOutcome.status,
            200,
            `P1 #2 enqueue failed: ${enqOutcome.body}`,
          );
          assert.equal(
            stopOutcome.status,
            204,
            `P1 #2 stop failed: ${stopOutcome.body}`,
          );
          await withTimeout(
            server.engine.waitForIdle(),
            'P1 #2 waitForIdle after stop',
            10_000,
          );
        } finally {
          host.cliService.enqueueMessage = origEnqueue;
          enqRelease.resolve();
        }

        // Margo Round 2 P0 critical (`0fb57c36176c`) + P2 #11:
        // Pause Bunny's queue cleanly (hold a turn -> enqueue [A, B] -> POST /stop so upstream
        // sets `paused: true` with [A, B] queued), then during confirmTurnOver let the 1st
        // `deleteQueueItem` (A) SUCCEED and fail the 2nd (B) with SQLite busy -> MUST return
        // `reset-failed`, preserve old segment, AND restore BOTH [A, B] in exact original FIFO order!
        const pauseHoldStarted = createDeferred();
        const pauseHoldGate = createDeferred();
        mockLlm.setHandler(async (req) => {
          if (lastRole(req.messages) === 'tool') return { text: 'Delivered.' };
          if (
            lastUserMessageText(req.messages).includes('G6-P0-HOLD-FOR-PAUSE')
          ) {
            pauseHoldStarted.resolve();
            return {
              ...bunnyOrPlainReply(true, 'G6-P0-HOLD-DONE'),
              waitBeforeFinish: pauseHoldGate.promise,
            };
          }
          return bunnyOrPlainReply(
            req.toolNames.includes('send_to_user'),
            'G6-OK',
          );
        });
        const holdForPauseRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g6-p0-hold-for-pause',
            deliveryMode: 'send',
            text: 'G6-P0-HOLD-FOR-PAUSE',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(holdForPauseRes.status, 200);
        await withTimeout(pauseHoldStarted.promise, 'G6 P0 hold turn to start');
        const enqRollbackA = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g6-p0-rollback-a',
            deliveryMode: 'enqueue',
            text: 'G6-P0-ROLLBACK-A',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(enqRollbackA.status, 200);
        const enqRollbackB = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g6-p0-rollback-b',
            deliveryMode: 'enqueue',
            text: 'G6-P0-ROLLBACK-B',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(enqRollbackB.status, 200);
        const stopToPauseRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/stop',
          headers: authHeaders(server.ownerToken, server.port),
        });
        assert.equal(stopToPauseRes.status, 204);
        pauseHoldGate.resolve();
        await withTimeout(
          server.engine.waitForIdle(),
          'G6 P0 waitForIdle after pausing queue',
          10_000,
        );
        const pausedSnap = await host.cliService.listQueueMessages({
          id: bunnySessionId,
        });
        assert.equal(
          pausedSnap.paused,
          true,
          'Bunny queue must be paused with [A, B] pending',
        );
        const origDelQ = host.cliService.deleteQueueItem.bind(host.cliService);
        const segBeforeFailedFlip =
          server.engine.getSnapshot().state.bunny.segmentId;
        let delCallCount = 0;
        host.cliService.deleteQueueItem = (async (req) => {
          delCallCount += 1;
          if (delCallCount === 1) {
            return origDelQ(req);
          }
          throw new Error(
            'simulated sqlite busy on 2nd delete during turn-over cleanup',
          );
        }) as typeof host.cliService.deleteQueueItem;
        try {
          const prepFailFlip = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: server.port,
              method: 'POST',
              path: '/v1/conversations/bunny/turn-over/prepare',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<TurnOverConfirmation>();
          const failFlipRes = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'POST',
            path: '/v1/conversations/bunny/turn-over',
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({
              confirmationId: prepFailFlip.confirmationId,
            }),
          });
          const failFlipBody = failFlipRes.json<TurnOverResult>();
          assert.equal(
            failFlipBody.status,
            'failed',
            'Partial queue cleanup failure must fail turn-over',
          );
          assert.equal(failFlipBody.code, 'reset-failed');
          assert.equal(
            server.engine.getSnapshot().state.bunny.segmentId,
            segBeforeFailedFlip,
            'Segment must stay preserved when queue cleanup fails partially',
          );
          assert.ok(
            delCallCount >= 2,
            'Test must exercise deleting item A before failing on item B',
          );
        } finally {
          host.cliService.deleteQueueItem = origDelQ;
        }
        const qAfterPartialFail = (
          await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<ConversationQueue>();
        const rollbackTexts = qAfterPartialFail.messages
          .filter((m) => m.text.startsWith('G6-P0-ROLLBACK-'))
          .map((m) => m.text);
        assert.deepEqual(
          rollbackTexts,
          ['G6-P0-ROLLBACK-A', 'G6-P0-ROLLBACK-B'],
          'Partial turn-over cleanup failure MUST restore deleted item A before surviving item B in exact FIFO order without data loss or duplication (Margo P0 0fb57c36176c)',
        );

        // Margo Round 3 P0 (`0fb57c36176c` recheck): an unattributed previously-projected item
        // transiently omitted from pass-0 `listQueueMessages` MUST be fetched via `getQueueItem`
        // BEFORE deletion so if a subsequent item's delete fails, it is ALSO faithfully restored!
        const restoredItemA = qAfterPartialFail.messages.find(
          (m) => m.text === 'G6-P0-ROLLBACK-A',
        );
        const restoredItemB = qAfterPartialFail.messages.find(
          (m) => m.text === 'G6-P0-ROLLBACK-B',
        );
        assert.ok(restoredItemA && restoredItemB);
        const g6NativeQueue = (
          server.engine as unknown as {
            nativeQueue: NativeQueueProjectionStore;
          }
        ).nativeQueue;
        g6NativeQueue.deleteItemMeta(restoredItemA.id);
        g6NativeQueue.deleteItemMeta(restoredItemB.id);
        const origListForP0Recheck = host.cliService.listQueueMessages.bind(
          host.cliService,
        );
        let p0ListPass = 0;
        let p0DelCount = 0;
        host.cliService.listQueueMessages = (async (req) => {
          const res = await origListForP0Recheck(req);
          p0ListPass += 1;
          if (p0ListPass === 1) {
            // Omit pass-0 listed items so targetIds comes purely from previouslyProjectedIds [A, B],
            // forcing `getQueueItem(A)` snapshot before `deleteQueueItem(A)` succeeds and `deleteQueueItem(B)` fails!
            return {
              ...res,
              items: [],
            };
          }
          return res;
        }) as typeof host.cliService.listQueueMessages;
        host.cliService.deleteQueueItem = (async (req) => {
          p0DelCount += 1;
          if (req.itemId === restoredItemA.id) {
            return origDelQ(req);
          }
          throw new Error(
            'simulated sqlite busy after deleting unattributed omitted item A',
          );
        }) as typeof host.cliService.deleteQueueItem;
        try {
          const prepUnattr = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: server.port,
              method: 'POST',
              path: '/v1/conversations/bunny/turn-over/prepare',
              headers: authHeaders(server.ownerToken, server.port),
            })
          ).json<TurnOverConfirmation>();
          const failUnattr = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: server.port,
              method: 'POST',
              path: '/v1/conversations/bunny/turn-over',
              headers: authHeaders(server.ownerToken, server.port),
              body: JSON.stringify({
                confirmationId: prepUnattr.confirmationId,
              }),
            })
          ).json<TurnOverResult>();
          assert.equal(failUnattr.status, 'failed');
          assert.equal(failUnattr.code, 'reset-failed');
          assert.ok(p0DelCount >= 2);
        } finally {
          host.cliService.listQueueMessages = origListForP0Recheck;
          host.cliService.deleteQueueItem = origDelQ;
        }
        const qAfterUnattrRollback = (
          await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(server.ownerToken, server.port),
          })
        ).json<ConversationQueue>();
        const unattrRollbackTexts = qAfterUnattrRollback.messages
          .filter((m) => m.text.startsWith('G6-P0-ROLLBACK-'))
          .map((m) => m.text);
        assert.equal(
          unattrRollbackTexts.length,
          2,
          'Unattributed transiently omitted item A MUST be snapshotted via getQueueItem before deletion and restored on partial failure (0fb57c36176c)',
        );
        assert.ok(
          unattrRollbackTexts.includes('G6-P0-ROLLBACK-A') &&
            unattrRollbackTexts.includes('G6-P0-ROLLBACK-B'),
          'Both unattributed item A and surviving item B must be preserved after partial failure rollback',
        );

        // Clean up the two paused test items before the active-turn abort test below.
        let cleanQ = qAfterUnattrRollback;
        for (const m of cleanQ.messages) {
          const delRes = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'DELETE',
            path: `/v1/conversations/bunny/queue/${encodeURIComponent(m.id)}`,
            headers: authHeaders(server.ownerToken, server.port),
            body: JSON.stringify({ expectedRevision: cleanQ.revision }),
          });
          assert.equal(delRes.status, 200);
          cleanQ = delRes.json<ConversationQueue>();
        }

        // Margo Round 2 P1 (`d3286eb94557`): failed `abortSession` during `turnOverBunny`
        // (`session_leave`) must reject turn-over AND preserve `inFlight` record + old segment!
        const abortFailStarted = createDeferred();
        const abortFailGate = createDeferred();
        mockLlm.setHandler(async (req) => {
          if (lastRole(req.messages) === 'tool') return { text: 'Delivered.' };
          if (
            lastUserMessageText(req.messages).includes('G6-ABORT-FAIL-TURNOVER')
          ) {
            abortFailStarted.resolve();
            return {
              ...bunnyOrPlainReply(true, 'G6-ABORT-FAIL-DONE'),
              waitBeforeFinish: abortFailGate.promise,
            };
          }
          return bunnyOrPlainReply(
            req.toolNames.includes('send_to_user'),
            'G6-OK',
          );
        });
        const abortFailSend = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(server.ownerToken, server.port),
          body: JSON.stringify({
            requestId: 'g6-abort-fail-req',
            deliveryMode: 'send',
            text: 'G6-ABORT-FAIL-TURNOVER',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(abortFailSend.status, 200);
        await withTimeout(
          abortFailStarted.promise,
          'G6 abort-fail turn to start',
        );
        const origAbortSess = host.cliService.abortSession.bind(
          host.cliService,
        );
        const segBeforeAbortFail =
          server.engine.getSnapshot().state.bunny.segmentId;
        host.cliService.abortSession = (async () => ({
          success: false,
        })) as typeof host.cliService.abortSession;
        try {
          await assert.rejects(
            () => server.engine.turnOverBunny('manual'),
            /did not confirm stop|STOP_FAILED/i,
            'turnOverBunny must refuse to flip segment when abortSession fails to confirm stop',
          );
          assert.equal(
            server.engine.getSnapshot().state.bunny.segmentId,
            segBeforeAbortFail,
            'Old segment must remain preserved when abortSession fails during turnOverBunny',
          );
          const metaAfterAbortFail = JSON.parse(
            readFileSync(path.join(g6Data, 'private-queue-meta.json'), 'utf8'),
          ) as { inFlight?: Record<string, unknown> };
          assert.ok(
            metaAfterAbortFail.inFlight?.[
              buildInFlightOpId('bunny', 'g6-abort-fail-req')
            ],
            'Failed session_leave abort must preserve inFlight reconciliation record (Margo P1 d3286eb94557)',
          );
        } finally {
          host.cliService.abortSession = origAbortSess;
          abortFailGate.resolve();
          await withTimeout(
            server.engine.waitForIdle(),
            'G6 waitForIdle after abort-fail test',
            10_000,
          );
        }

        // Margo Round 2 + Round 3 P1/P2 unit/store invariants:
        //  - Collision-free buildInFlightOpId (`a5a644fbe469`) + lone UTF-16 surrogate safety (`a0bb20d85d8e`)
        assert.notEqual(
          buildInFlightOpId('miniapp:a-b', 'c'),
          buildInFlightOpId('miniapp:a', 'b-c'),
          'Hyphenated conversationId + requestId must never collide in inFlight op IDs (a5a644fbe469)',
        );
        assert.ok(
          buildInFlightOpId('bunny', 'req-\ud800-surrogate').startsWith(
            'op-req:',
          ),
          'Lone UTF-16 surrogate in requestId must NOT throw URIError (a0bb20d85d8e)',
        );
        //  - P1 (`240fd8d218a4`): `repository` kind AND paths containing `]` must be detected & stripped!
        const repoFolderRaw =
          '用户正文\n[Folders: my-repo (repository: /home/alice/private-repo)]';
        assert.equal(
          hasStructuredHostFolderSuffix(repoFolderRaw),
          true,
          'repository folder kind with host path must be detected for revocation (240fd8d218a4)',
        );
        assert.equal(
          sanitizeFallbackNativeQueueText(repoFolderRaw),
          '用户正文',
          'repository folder kind host path must be stripped from public fallback projection (240fd8d218a4)',
        );
        const bracketPathRaw =
          '用户正文\n[Folders: docs (folder: /home/alice/project[2026]/docs)]';
        assert.equal(
          hasStructuredHostFolderSuffix(bracketPathRaw),
          true,
          'Folder path containing `]` must be detected for revocation (240fd8d218a4)',
        );
        assert.equal(
          sanitizeFallbackNativeQueueText(bracketPathRaw),
          '用户正文',
          'Folder path containing `]` must be stripped from public fallback projection (240fd8d218a4)',
        );
        //  - Multi-line trailing host suffix stripped (`P2 #13`) while multi-paragraph prose preserved (`9239db8cf840`, `1d578db03687`)
        const sanitizedMultiLine = sanitizeFallbackNativeQueueText(
          '用户正文\n[Folders: 资料\n项目 (folder: /home/alice/private)]\n[Attachments: 报告\n2026 (file)]',
        );
        assert.equal(
          sanitizedMultiLine,
          '用户正文',
          'Multi-line [Folders: ...] with newline in folder name must NEVER leak host path',
        );
        const proseWithMarkers =
          '请解释 [Folders: 示例] 和 [Attachments: 说明] 这两段格式';
        assert.equal(
          sanitizeFallbackNativeQueueText(proseWithMarkers),
          proseWithMarkers,
          'Mid-body prose mentioning [Folders: or [Attachments: must NEVER be truncated (9239db8cf840 / 1d578db03687)',
        );
        const proseMultiParaFolders =
          '说明\n[Folders: 示例]\n请解释 (folder: path)\n[结束]';
        assert.equal(
          hasStructuredHostFolderSuffix(proseMultiParaFolders),
          false,
          'Multi-paragraph prose with closed [Folders: ...] line must NOT trigger folder revocation (9239db8cf840)',
        );
        assert.equal(
          sanitizeFallbackNativeQueueText(proseMultiParaFolders),
          proseMultiParaFolders,
          'Multi-paragraph prose with closed [Folders: ...] line must NOT be truncated (9239db8cf840)',
        );
        const proseMultiParaAtts =
          '说明\n[Attachments: a (file)]\n请比较以下内容\n[示例]';
        assert.equal(
          sanitizeFallbackNativeQueueText(proseMultiParaAtts),
          proseMultiParaAtts,
          'Multi-paragraph prose with closed [Attachments: ...] line must NOT lose subsequent text (1d578db03687)',
        );
        assert.equal(
          hasStructuredHostFolderSuffix(proseWithMarkers),
          false,
          'Ordinary prose mentioning [Folders: must NOT trigger unattributed folder revocation (9239db8cf840)',
        );
        assert.equal(
          hasStructuredHostFolderSuffix(
            '正文\n[Folders: docs (folder: /secret/docs)]',
          ),
          true,
          'Trailing structured host [Folders: ... (folder: path)] block must be detected',
        );
        //  - Verified review prefix stripping including multi-line custom instructions (`e322205a25e1`)
        assert.equal(
          sanitizeFallbackNativeQueueText(
            '[Code Review Request: local_changes]\n\nCheck diff',
            {
              hasReviewRequest: true,
            },
          ),
          'Check diff',
          'Fallback projection must strip host review prefix when item.reviewRequest is present (e322205a25e1)',
        );
        assert.equal(
          sanitizeFallbackNativeQueueText(
            '[Code Review Request: line1\nline2]\n\nCheck diff',
            {
              hasReviewRequest: true,
            },
          ),
          'Check diff',
          'Fallback projection must strip multi-line custom review prefix when item.reviewRequest is present (e322205a25e1)',
        );
        assert.equal(
          sanitizeFallbackNativeQueueText(
            '[Code Review Request: local_changes]\n\nCheck diff',
            {
              hasReviewRequest: false,
            },
          ),
          '[Code Review Request: local_changes]\n\nCheck diff',
          'Fallback projection must keep literal text when item.reviewRequest is absent',
        );
        //  - Attachment signature parity (`224bd30e4034`)
        const sigInputA = computeAttachmentSignatureFromInputs([
          {
            meta: {
              attachmentType: 'file',
              fileName: 'spec.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 123,
            },
            local: {
              filePath: '/tmp/dir1/spec.pdf',
              desktopPath: '/tmp/dir1/spec.pdf',
            },
          },
        ]);
        const sigUpstreamA = computeAttachmentSignatureFromUpstream([
          {
            meta: {
              attachmentType: 'file',
              fileName: 'spec.pdf',
              mimeType: 'application/pdf',
            },
            local: { filePath: '/tmp/dir1/spec.pdf' },
          },
        ]);
        const sigUpstreamB = computeAttachmentSignatureFromUpstream([
          {
            meta: {
              attachmentType: 'file',
              fileName: 'spec.pdf',
              mimeType: 'application/pdf',
            },
            local: { filePath: '/tmp/dir2/spec.pdf' },
          },
        ]);
        assert.equal(
          sigInputA,
          sigUpstreamA,
          'AttachmentInput and AttachmentView signatures must match 1-to-1',
        );
        assert.notEqual(
          sigInputA,
          sigUpstreamB,
          'Different attachment paths with identical name/mime must be distinguished',
        );

        //  - Store invariants: rollback (`P2 #19`), loadDegraded guard (`208dc6df0ab8`),
        //    outer-key mismatch rejection (`97576e446bd0`), 500-cap self-eviction guard (`818f7f46912e`),
        //    per-conversation blockedUnknownRequests (`0f77e10cc5db`), single-bump revision (`a52a9fe121ea`).
        const rollbackDir = path.join(runRoot, 'g6-rollback-store');
        mkdirSync(rollbackDir, { recursive: true });
        const store = new NativeQueueProjectionStore(rollbackDir);
        const origPersist = store.persist.bind(store);
        store.persist = () => {
          throw new Error('simulated ENOSPC');
        };
        assert.throws(() => {
          store.recordInFlight({
            id: 'op-fail-enospc',
            conversationId: 'bunny',
            sessionId: 's1',
            segmentId: 'seg-1',
            deliveryMode: 'send',
            text: 'should rollback',
            at: new Date().toISOString(),
            phase: 'submitting',
          });
        }, /ENOSPC/);
        assert.equal(
          store.getInFlight('op-fail-enospc'),
          undefined,
          'Failed recordInFlight persist must roll back in-memory inFlight map (Margo P2 #19)',
        );
        store.persist = origPersist;

        // `818f7f46912e`: 501st item written via setItemMeta must NEVER self-evict!
        for (let i = 0; i < 501; i += 1) {
          store.setItemMeta(
            {
              itemId: `cap-item-${i}`,
              conversationId: 'bunny',
              sessionId: 's-cap',
              segmentId: 'seg-cap',
              requestId: `req-cap-${i}`,
              enqueuedAt: new Date().toISOString(),
              text: `item-${i}`,
              attachments: [],
              folders: [],
              folderGrantGenerations: {},
            },
            i === 500,
          );
        }
        assert.ok(
          store.getItemMeta('cap-item-500'),
          'Newly inserted 501st item must NEVER be self-evicted by 500-entry cap (818f7f46912e)',
        );

        // `0f77e10cc5db`: per-conversation blockedUnknownRequests survives 250 unknown ops in another conversation!
        store.markReconciledUnknown(
          buildInFlightOpId('bunny', 'u-bunny-keep'),
          {
            conversationId: 'bunny',
            requestId: 'u-bunny-keep',
          },
        );
        for (let i = 0; i < 250; i += 1) {
          store.markReconciledUnknown(
            buildInFlightOpId('miniapp:noisy', `u-noisy-${i}`),
            {
              conversationId: 'miniapp:noisy',
              requestId: `u-noisy-${i}`,
            },
          );
        }
        assert.equal(
          store.hasBlockedUnknownRequest('bunny', 'u-bunny-keep'),
          true,
          'Unknown request in bunny must NOT be evicted by 250 unknown entries in another conversation (0f77e10cc5db)',
        );

        // `a52a9fe121ea`: forceBumpOnlyIfRevisionStillSeq must NOT double-bump after concurrent refresh!
        const revStart = store.getRevisionSeq('miniapp:rev-test');
        const firstSync = store.applyUpstreamSnapshot('miniapp:rev-test', [
          {
            itemId: 'r1',
            sessionId: 'sr',
            status: 'queued',
            source: 'api',
            content: 'A',
            createdAt: 1000,
          },
        ]);
        assert.equal(firstSync.changed, true);
        const revAfterEvent = store.getRevisionSeq('miniapp:rev-test');
        assert.equal(revAfterEvent, revStart + 1);
        const secondSync = store.applyUpstreamSnapshot(
          'miniapp:rev-test',
          [
            {
              itemId: 'r1',
              sessionId: 'sr',
              status: 'queued',
              source: 'api',
              content: 'A',
              createdAt: 1000,
            },
          ],
          { forceBumpOnlyIfRevisionStillSeq: revStart },
        );
        assert.equal(
          secondSync.changed,
          false,
          'Concurrent event refresh already bumped revision -> no double bump (a52a9fe121ea)',
        );
        assert.equal(store.getRevisionSeq('miniapp:rev-test'), revAfterEvent);

        // `208dc6df0ab8` + `01ed45b3d0fb` + `db0288a76562`: unreadable existing private-queue-meta.json
        // enters loadDegraded guard, refuses overwrite WITHOUT leaking raw path/JSON error, AND still
        // allows read-only sanitized projection on non-empty queue!
        const degradedDir = path.join(runRoot, 'g6-degraded-store');
        mkdirSync(degradedDir, { recursive: true });
        writeFileSync(
          path.join(degradedDir, 'private-queue-meta.json'),
          '{corrupted-secret-json',
          'utf8',
        );
        const degradedStore = new NativeQueueProjectionStore(degradedDir);
        assert.equal(
          degradedStore.isLoadDegraded(),
          true,
          'Corrupted existing meta file must trigger loadDegraded guard (208dc6df0ab8)',
        );
        const degradedRead = degradedStore.applyUpstreamSnapshot('bunny', [
          {
            itemId: 'deg-1',
            sessionId: 'sd',
            status: 'queued',
            source: 'api',
            content: 'VisibleInDegraded',
            createdAt: 1000,
          },
        ]);
        assert.equal(
          degradedRead.queue.messages[0]?.text,
          'VisibleInDegraded',
          'Degraded read-only store must still project sanitized non-empty queue without throwing 500 (db0288a76562)',
        );
        assert.throws(
          () => degradedStore.persist(),
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            return (
              !msg.includes('corrupted-secret-json') &&
              !msg.includes(degradedDir) &&
              (err as { code?: string; status?: number }).code ===
                'QUEUE_META_LOAD_DEGRADED' &&
              (err as { status?: number }).status === 503
            );
          },
          'loadDegraded persist() must throw 503 QUEUE_META_LOAD_DEGRADED without leaking host path or raw JSON snippet (01ed45b3d0fb)',
        );

        // `799c9731964c`: partially corrupted pendingTurnOverClears must enter loadDegraded instead of dropping items!
        const corruptJournalDir = path.join(
          runRoot,
          'g6-corrupt-journal-store',
        );
        mkdirSync(corruptJournalDir, { recursive: true });
        writeFileSync(
          path.join(corruptJournalDir, 'private-queue-meta.json'),
          JSON.stringify({
            schemaVersion: 1,
            revisions: {},
            items: {},
            inFlight: {},
            pendingTurnOverClears: {
              'j-corrupt': {
                id: 'j-corrupt',
                conversationId: 'bunny',
                sessionId: 's1',
                segmentId: 'seg-1',
                at: new Date().toISOString(),
                deletedItems: [
                  {
                    originalItemId: 'ok-1',
                    originalIndex: 0,
                    content: 'A',
                    attachments: [],
                  },
                  { broken: true },
                ],
              },
            },
            reconciledUnknownIds: [],
          }),
          'utf8',
        );
        const corruptJournalStore = new NativeQueueProjectionStore(
          corruptJournalDir,
        );
        assert.equal(
          corruptJournalStore.isLoadDegraded(),
          true,
          'Partially corrupted pendingTurnOverClear journal must enter loadDegraded guard (799c9731964c)',
        );

        // `97576e446bd0`: outer-key vs inner-id mismatch must be rejected on load!
        const mismatchDir = path.join(runRoot, 'g6-mismatch-store');
        mkdirSync(mismatchDir, { recursive: true });
        writeFileSync(
          path.join(mismatchDir, 'private-queue-meta.json'),
          JSON.stringify({
            schemaVersion: 1,
            revisions: {},
            items: {},
            inFlight: {},
            pendingInvalidCancellations: {
              'outer-key-a': {
                itemId: 'inner-other-b',
                conversationId: 'bunny',
                sessionId: 's1',
                invalidFolderNames: ['f1'],
                at: new Date().toISOString(),
              },
            },
            reconciledUnknownIds: [],
          }),
          'utf8',
        );
        const mismatchStore = new NativeQueueProjectionStore(mismatchDir);
        assert.equal(
          mismatchStore.listPendingInvalidCancellations().length,
          0,
          'Mismatched outer-key vs inner itemId cancellation record must be ignored on load (97576e446bd0)',
        );
      } finally {
        bHoldGate.resolve();
        mHoldGate.resolve();
        await server.close();
      }

      // Margo P1 #1 + P1 #3 + P1 #4 + P2 #3 + P2 #10 + P2 #14 + P2 #2 end-to-end crash/recovery suite:
      {
        const g6bData = resolveIsolatedDataDir(path.join(runRoot, 'g6b-data'));
        const g6bWorkspace = path.join(runRoot, 'g6b-workspace');
        const g6bFolderA = path.join(g6bWorkspace, 'folder-a');
        const g6bFolderB = path.join(g6bWorkspace, 'folder-b');
        mkdirSync(g6bFolderA, { recursive: true });
        mkdirSync(g6bFolderB, { recursive: true });
        const g6bAttPath = path.join(g6bWorkspace, 'g6b-spec.txt');
        writeFileSync(g6bAttPath, 'spec payload', 'utf8');
        writeMockConfigYaml(g6bData, mockLlm.baseUrl, mockLlm.apiKey);

        const s1 = await startCoreServer({
          dataDir: g6bData,
          runtimeMode: 'live',
          enableLiveMcp: false,
          writeIpcFile: false,
          defaultWorkspaceDir: g6bWorkspace,
        });
        const directCrashStarted = createDeferred();
        const directCrashGate = createDeferred();
        let savedCrashFolderItemId = '';
        let savedEditItemId = '';
        let directCrashTurnId = '';
        let g6bBunnySessionId = '';
        let g6bAttRef!: AttachmentRef;
        try {
          const host1 = s1.engine.getLiveRuntimeHost();
          assert.ok(host1, 'live runtime host must be available on s1');
          g6bBunnySessionId = (await host1.cliService.getBunnyRoot())
            .mainSessionId;

          const gRes = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: s1.port,
            method: 'POST',
            path: '/v1/folders/grants',
            headers: authHeaders(s1.ownerToken, s1.port),
            body: JSON.stringify({
              folder: { id: 'f-g6b', name: 'G6BFolder', kind: 'folder' },
              path: g6bFolderA,
              access: 'read',
            }),
          });
          assert.equal(gRes.status, 200);
          const aRes = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: s1.port,
            method: 'POST',
            path: '/v1/attachments/register',
            headers: authHeaders(s1.ownerToken, s1.port),
            body: JSON.stringify({ source: 'picker', paths: [g6bAttPath] }),
          });
          assert.equal(aRes.status, 200);
          const registeredG6bAtt = aRes.json<AttachmentRef[]>()[0];
          assert.ok(registeredG6bAtt, 'g6b attachment must register');
          g6bAttRef = registeredG6bAtt;

          mockLlm.setHandler(async (req) => {
            const isBunny = req.toolNames.includes('send_to_user');
            const latest = lastUserMessageText(req.messages);
            if (latest.includes('G6B-HOLD-PAUSE')) {
              directCrashStarted.resolve();
              return {
                ...bunnyOrPlainReply(isBunny, 'G6B-NEVER-FINISH'),
                waitBeforeFinish: directCrashGate.promise,
              };
            }
            return bunnyOrPlainReply(isBunny, 'G6B-OK');
          });

          // Hold a MiniApp turn on `miniapp:g6b-paused`, enqueue items, and stop to pause its SQLite queue
          // independently of Bunny's direct-send mid-turn close check below!
          const holdRes = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: s1.port,
            method: 'POST',
            path: '/v1/conversations/miniapp%3Ag6b-paused/messages',
            headers: authHeaders(s1.ownerToken, s1.port),
            body: JSON.stringify({
              requestId: 'g6b-hold-1',
              deliveryMode: 'send',
              text: 'G6B-HOLD-PAUSE',
              attachments: [],
              folders: [],
            }),
          });
          assert.equal(holdRes.status, 200);
          await withTimeout(directCrashStarted.promise, 'G6B hold turn');

          const g6bMiniSession =
            await s1.engine.ensureMiniAppHiddenRuntimeSession('g6b-paused');
          assert.ok(
            g6bMiniSession,
            'miniapp hidden runtime session must exist for g6b-paused',
          );
          const g6bMiniSessionId = g6bMiniSession.runtimeSessionId;
          g6bBunnySessionId = g6bMiniSessionId;

          // Enqueue item to test P2 #14 crash-between-updateQueueItem-and-setItemMeta
          const enqEdit = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: s1.port,
              method: 'POST',
              path: '/v1/conversations/miniapp%3Ag6b-paused/messages',
              headers: authHeaders(s1.ownerToken, s1.port),
              body: JSON.stringify({
                requestId: 'g6b-enq-edit',
                deliveryMode: 'enqueue',
                text: 'G6B-OLD-DRAFT',
                attachments: [],
                folders: [],
              }),
            })
          ).json<SendConversationResult>();
          assert.equal(enqEdit.deliveryMode, 'enqueue');
          savedEditItemId = enqEdit.message.id;

          // Margo P2 #10: Re-granting folder mid-enqueue cancels stale-path item & returns 403!
          const origEnq1 = host1.cliService.enqueueMessage.bind(
            host1.cliService,
          );
          host1.cliService.enqueueMessage = (async (req) => {
            const res = await origEnq1(req);
            // Simulate concurrent folder re-bind to folderB right before enqueue returns!
            s1.engine.settings.grantHostFolder({
              folder: { id: 'f-g6b', name: 'G6BFolder', kind: 'folder' },
              path: g6bFolderB,
              access: 'read',
            });
            return res;
          }) as typeof host1.cliService.enqueueMessage;
          try {
            const raceRes = await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: s1.port,
              method: 'POST',
              path: '/v1/conversations/miniapp%3Ag6b-paused/messages',
              headers: authHeaders(s1.ownerToken, s1.port),
              body: JSON.stringify({
                requestId: 'g6b-toctou-enq',
                deliveryMode: 'enqueue',
                text: 'G6B-TOCTOU-STALE',
                attachments: [],
                folders: [{ id: 'f-g6b', name: 'G6BFolder', kind: 'folder' }],
              }),
            });
            assert.equal(
              raceRes.status,
              403,
              `TOCTOU folder re-grant during enqueue must cancel stale item and return 403, got ${raceRes.status} ${raceRes.body}`,
            );
          } finally {
            host1.cliService.enqueueMessage = origEnq1;
          }

          // Stop MiniApp turn to durably pause its SQLite queue, then enqueue item under current folderB grant.
          const stop1 = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: s1.port,
            method: 'POST',
            path: '/v1/conversations/miniapp%3Ag6b-paused/stop',
            headers: authHeaders(s1.ownerToken, s1.port),
          });
          assert.equal(stop1.status, 204);
          directCrashGate.resolve();
          await s1.engine.waitForIdle();

          const enqA2 = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: s1.port,
              method: 'POST',
              path: '/v1/conversations/miniapp%3Ag6b-paused/messages',
              headers: authHeaders(s1.ownerToken, s1.port),
              body: JSON.stringify({
                requestId: 'g6b-enq-folder-b',
                deliveryMode: 'enqueue',
                text: 'G6B-SHARED-TEXT',
                attachments: [g6bAttRef],
                folders: [{ id: 'f-g6b', name: 'G6BFolder', kind: 'folder' }],
              }),
            })
          ).json<SendConversationResult>();
          assert.equal(enqA2.deliveryMode, 'enqueue');
          savedCrashFolderItemId = enqA2.message.id;

          // Update SQLite directly for `savedEditItemId` to simulate crash between updateQueueItem & commitPendingEdit
          await host1.cliService.updateQueueItem({
            id: g6bMiniSessionId,
            itemId: savedEditItemId,
            content: 'G6B-NEW-PUBLISHED',
            attachments: [],
          });

          // Start a fresh direct send on BUNNY and CLOSE server mid-turn BEFORE model responds (Margo P1 #1 + P1 #3!)
          const midTurnStarted = createDeferred();
          const midTurnGate = createDeferred();
          mockLlm.setHandler(async (req) => {
            const isBunny = req.toolNames.includes('send_to_user');
            const latest = lastUserMessageText(req.messages);
            if (latest.includes('G6B-DIRECT-CLOSE-MIDTURN')) {
              midTurnStarted.resolve();
              return {
                ...bunnyOrPlainReply(isBunny, 'G6B-UNREACHABLE'),
                waitBeforeFinish: midTurnGate.promise,
              };
            }
            return bunnyOrPlainReply(isBunny, 'G6B-OK');
          });
          const directRes = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: s1.port,
            method: 'POST',
            path: '/v1/conversations/bunny/messages',
            headers: authHeaders(s1.ownerToken, s1.port),
            body: JSON.stringify({
              requestId: 'g6b-direct-close-req',
              deliveryMode: 'send',
              text: 'G6B-DIRECT-CLOSE-MIDTURN',
              attachments: [],
              folders: [],
            }),
          });
          assert.equal(directRes.status, 200);
          await withTimeout(
            midTurnStarted.promise,
            'G6B direct mid-turn to hit mock LLM',
          );

          // Close Core WHILE Bunny direct turn is mid-flight (P1 #1 + P1 #3)!
          const preCloseMeta = JSON.parse(
            readFileSync(path.join(g6bData, 'private-queue-meta.json'), 'utf8'),
          ) as { inFlight: Record<string, { turnId?: string }> };
          const directCloseOpId = buildInFlightOpId(
            'bunny',
            'g6b-direct-close-req',
          );
          directCrashTurnId =
            preCloseMeta.inFlight[directCloseOpId]?.turnId ?? '';
          assert.ok(
            directCrashTurnId,
            'Direct send must persist turnId in inFlight',
          );

          await s1.close();
          midTurnGate.resolve();
        } finally {
          directCrashGate.resolve();
          await s1.close().catch(() => undefined);
        }

        // Verify AFTER close() (Margo P1 #1 + P1 #3):
        //  (1) `bunnyProjectedRuntimeTurnIds` MUST NOT contain `directCrashTurnId`!
        //  (2) `private-queue-meta.json` MUST STILL contain `buildInFlightOpId('bunny', 'g6b-direct-close-req')`!
        const stateAfterClose = JSON.parse(
          readFileSync(path.join(g6bData, 'state.json'), 'utf8'),
        ) as {
          bunny: { segmentId: string };
          details: Record<string, { segmentId: string }>;
          bunnyProjectedRuntimeTurnIds?: string[];
        };
        assert.ok(
          !(stateAfterClose.bunnyProjectedRuntimeTurnIds ?? []).includes(
            directCrashTurnId,
          ),
          'Direct send closed mid-turn must NOT prematurely persist turnId into bunnyProjectedRuntimeTurnIds (Margo P1 #1)',
        );
        const metaAfterClosePath = path.join(
          g6bData,
          'private-queue-meta.json',
        );
        const metaAfterClose = JSON.parse(
          readFileSync(metaAfterClosePath, 'utf8'),
        ) as {
          items: Record<
            string,
            {
              itemId: string;
              conversationId: string;
              sessionId: string;
              segmentId: string;
              requestId: string;
              enqueuedAt: string;
              text: string;
              promptContent?: string;
              attachments: AttachmentRef[];
              folders: Array<{ id: string; name: string; kind: 'folder' }>;
              folderGrantGenerations: Record<string, number>;
            }
          >;
          inFlight: Record<string, unknown>;
          pendingEdits?: Record<string, unknown>;
        };
        assert.ok(
          metaAfterClose.inFlight[
            buildInFlightOpId('bunny', 'g6b-direct-close-req')
          ],
          'close() mid-turn must preserve inFlight record for restart reconciliation (Margo P1 #3)',
        );

        // Now simulate BOTH:
        //  (A) P1 #4 crash between `enqueueMessage` and `setItemMeta` on `savedCrashFolderItemId`
        //  (B) P2 #3 a second crashed request B with identical text `"G6B-SHARED-TEXT"` & NO attachments
        //      submitted BEFORE calling upstream (must NOT falsely match A's queued item!)
        //  (C) P2 #14 crash between `updateQueueItem` and `commitPendingEdit` on `savedEditItemId`
        const miniDetailAfterClose = stateAfterClose.details['g6b-paused'];
        assert.ok(
          miniDetailAfterClose,
          'g6b-paused detail must exist in stateAfterClose',
        );
        const miniSegId = miniDetailAfterClose.segmentId;
        const savedItemMeta = metaAfterClose.items[savedCrashFolderItemId];
        assert.ok(
          savedItemMeta,
          'savedCrashFolderItemId meta must exist before crash simulation',
        );
        delete metaAfterClose.items[savedCrashFolderItemId];
        const crashFolderOpId = buildInFlightOpId(
          'miniapp:g6b-paused',
          'g6b-enq-folder-b',
        );
        metaAfterClose.inFlight[crashFolderOpId] = {
          id: crashFolderOpId,
          conversationId: 'miniapp:g6b-paused',
          sessionId: g6bBunnySessionId,
          segmentId: miniSegId,
          requestId: 'g6b-enq-folder-b',
          deliveryMode: 'enqueue',
          text: savedItemMeta.text,
          promptContent: savedItemMeta.promptContent,
          attachments: savedItemMeta.attachments,
          folders: savedItemMeta.folders,
          folderGrantGenerations: savedItemMeta.folderGrantGenerations,
          priorQueueItemIds: [savedEditItemId],
          at: savedItemMeta.enqueuedAt,
          phase: 'submitting',
        };
        const dupCrashOpId = buildInFlightOpId(
          'miniapp:g6b-paused',
          'g6b-duplicate-text-crashed-b',
        );
        metaAfterClose.inFlight[dupCrashOpId] = {
          id: dupCrashOpId,
          conversationId: 'miniapp:g6b-paused',
          sessionId: g6bBunnySessionId,
          segmentId: miniSegId,
          requestId: 'g6b-duplicate-text-crashed-b',
          deliveryMode: 'enqueue',
          text: 'G6B-SHARED-TEXT',
          promptContent: 'G6B-SHARED-TEXT',
          attachments: [],
          folders: [],
          folderGrantGenerations: {},
          priorQueueItemIds: [savedEditItemId, savedCrashFolderItemId],
          at: new Date().toISOString(),
          phase: 'submitting',
        };
        const savedEditItemMeta = metaAfterClose.items[savedEditItemId];
        assert.ok(
          savedEditItemMeta,
          'savedEditItemId meta must exist before crash simulation',
        );
        metaAfterClose.pendingEdits = {
          ...(metaAfterClose.pendingEdits ?? {}),
          [savedEditItemId]: {
            itemId: savedEditItemId,
            conversationId: 'miniapp:g6b-paused',
            sessionId: g6bBunnySessionId,
            nextPromptContent: 'G6B-NEW-PUBLISHED',
            nextMeta: {
              ...savedEditItemMeta,
              text: 'G6B-NEW-PUBLISHED',
              promptContent: 'G6B-NEW-PUBLISHED',
            },
            at: new Date().toISOString(),
          },
        };
        writeFileSync(
          metaAfterClosePath,
          JSON.stringify(metaAfterClose, null, 2),
          'utf8',
        );

        // Restart Core on `g6bData` and assert ALL crash reconciliations!
        const s2 = await startCoreServer({
          dataDir: g6bData,
          runtimeMode: 'live',
          enableLiveMcp: false,
          writeIpcFile: false,
          defaultWorkspaceDir: g6bWorkspace,
        });
        try {
          const snap2Bunny = s2.engine.getSnapshot().state.bunny;
          const snap2Mini = s2.engine.getSnapshot().state.details['g6b-paused'];
          assert.ok(snap2Mini, 'g6b-paused detail must exist after restart');
          // 1. P1 #1 + P1 #3: Direct send closed mid-turn surfaced UNKNOWN_EXECUTION_STATUS!
          assert.ok(
            snap2Bunny.messages.some(
              (m) =>
                m.kind === 'notice' &&
                m.text.includes('执行结果未知') &&
                m.text.includes('G6B-DIRECT-CLOSE-MIDTURN'),
            ),
            'Direct send closed mid-turn must surface explicit unknown execution notice after restart (Margo P1 #1 + P1 #3)',
          );
          // 2. P2 #3: Duplicate-text crashed request B was NOT falsely matched to A -> surfaced UNKNOWN!
          assert.ok(
            snap2Mini.messages.some(
              (m) =>
                m.kind === 'notice' &&
                m.text.includes('执行结果未知') &&
                m.text.includes('G6B-SHARED-TEXT'),
            ),
            'Unconfirmed same-text request B must NOT be silently matched to item A (Margo P2 #3)',
          );
          // 3. P1 #4 + P2 #14: Queue recovered folder/attachment metadata for A AND reconciled edited text for editItem!
          const q2 = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: s2.port,
              method: 'GET',
              path: '/v1/conversations/miniapp%3Ag6b-paused/queue',
              headers: authHeaders(s2.ownerToken, s2.port),
            })
          ).json<ConversationQueue>();
          const recoveredA = q2.messages.find(
            (m) => m.id === savedCrashFolderItemId,
          );
          assert.ok(recoveredA, 'Recovered folder item A must remain in queue');
          assert.equal(
            recoveredA.attachments[0]?.id,
            g6bAttRef.id,
            'P1 #4 must restore attachment ref',
          );
          assert.equal(
            recoveredA.folders[0]?.id,
            'f-g6b',
            'P1 #4 must restore folder ref',
          );
          const reconciledEdit = q2.messages.find(
            (m) => m.id === savedEditItemId,
          );
          assert.equal(
            reconciledEdit?.text,
            'G6B-NEW-PUBLISHED',
            'P2 #14 must reconcile pending edit to new SQLite content instead of stale old text',
          );

          // 4. P1 #4 + P2 #2: Revoking `f-g6b` MUST find the crash-recovered item A!
          //    First simulate a transient `deleteQueueItem` failure -> must return 502, persist pending cancellation,
          //    and then succeed on retry once upstream recovers!
          const host2 = s2.engine.getLiveRuntimeHost();
          assert.ok(host2, 'live runtime host must be available on s2');
          const origDel2 = host2.cliService.deleteQueueItem.bind(
            host2.cliService,
          );
          host2.cliService.deleteQueueItem = (async () => {
            throw new Error('transient delete error');
          }) as typeof host2.cliService.deleteQueueItem;
          try {
            const failRevoke = await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: s2.port,
              method: 'PUT',
              path: '/v1/settings',
              headers: authHeaders(s2.ownerToken, s2.port),
              body: JSON.stringify({
                kind: 'revoke-folder',
                folderId: 'f-g6b',
              }),
            });
            assert.equal(
              failRevoke.status,
              502,
              `Transient delete failure on revoke-folder must return 502 QUEUE_AUTH_CANCEL_FAILED, got ${failRevoke.status}`,
            );
            // While cancellation is unresolved, immediate direct send MUST NOT resume the paused queue!
            const blockedResume = await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: s2.port,
              method: 'POST',
              path: '/v1/conversations/miniapp%3Ag6b-paused/messages',
              headers: authHeaders(s2.ownerToken, s2.port),
              body: JSON.stringify({
                requestId: 'g6b-blocked-resume',
                deliveryMode: 'send',
                text: 'G6B-MUST-NOT-RESUME-UNVERIFIED',
                attachments: [],
                folders: [],
              }),
            });
            assert.equal(
              blockedResume.status,
              503,
              `Queue resume must stay blocked (503) while invalid-folder cancellation is unresolved, got ${blockedResume.status}: ${blockedResume.body}`,
            );
          } finally {
            host2.cliService.deleteQueueItem = origDel2;
          }
          // Now upstream recovered -> next `GET /queue` refresh MUST automatically retry and cancel item A!
          const qAfterRetry = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: s2.port,
              method: 'GET',
              path: '/v1/conversations/miniapp%3Ag6b-paused/queue',
              headers: authHeaders(s2.ownerToken, s2.port),
            })
          ).json<ConversationQueue>();
          assert.ok(
            !qAfterRetry.messages.some((m) => m.id === savedCrashFolderItemId),
            'Recovered item A referencing revoked folder must be cancelled on automatic retry (Margo P1 #4 + P2 #2)',
          );

          // 5. P2 #15: Editing an item whose host metadata is missing while raw upstream carries attachments
          //    must refuse empty-array overwrite with 409 QUEUE_ITEM_METADATA_UNAVAILABLE!
          const origList2 = host2.cliService.listQueueMessages.bind(
            host2.cliService,
          );
          host2.cliService.listQueueMessages = (async (req) => ({
            ...(await origList2(req)),
            items: [
              {
                itemId: 'g6b-unattributed-att-item',
                sessionId: req.id,
                status: 'queued',
                source: 'api',
                content: 'TextWithHiddenAttachments',
                attachments: [{ meta: { fileName: 'secret.pdf' } }],
                createdAt: Date.now() - 500,
              },
            ],
            paused: true,
          })) as typeof host2.cliService.listQueueMessages;
          try {
            const qUnattr = (
              await rawHttpRequest({
                ...VERIFY_HTTP_DEFAULTS,
                port: s2.port,
                method: 'GET',
                path: '/v1/conversations/miniapp%3Ag6b-paused/queue',
                headers: authHeaders(s2.ownerToken, s2.port),
              })
            ).json<ConversationQueue>();
            const refuseEdit = await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: s2.port,
              method: 'PATCH',
              path: '/v1/conversations/miniapp%3Ag6b-paused/queue/g6b-unattributed-att-item',
              headers: authHeaders(s2.ownerToken, s2.port),
              body: JSON.stringify({
                expectedRevision: qUnattr.revision,
                content: {
                  text: 'OverwriteDropsAttachment',
                  attachments: [],
                  folders: [],
                },
              }),
            });
            assert.equal(
              refuseEdit.status,
              409,
              `Editing unattributed item with raw attachments using empty arrays must fail 409, got ${refuseEdit.status}: ${refuseEdit.body}`,
            );
          } finally {
            host2.cliService.listQueueMessages = origList2;
          }

          // 6. Margo Round 2 P1 (`34eaabf42d4f`): transient `listQueueMessages` failure during
          //    startup reconciliation MUST retain folder-bearing `inFlight` op (never drop/mark unknown),
          //    and subsequent `GET /queue` MUST recover folder metadata and cancel on revoked folder!
          const g6bFolder2Dir = path.join(runRoot, 'g6b-folder-2');
          mkdirSync(g6bFolder2Dir, { recursive: true });
          const grantF2Res = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: s2.port,
            method: 'POST',
            path: '/v1/folders/grants',
            headers: authHeaders(s2.ownerToken, s2.port),
            body: JSON.stringify({
              folder: { id: 'f-g6b-2', name: 'g6b-folder-2', kind: 'folder' },
              path: g6bFolder2Dir,
              access: 'read',
            }),
          });
          assert.equal(grantF2Res.status, 200);
          const enqF2Res = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: s2.port,
            method: 'POST',
            path: '/v1/conversations/miniapp%3Ag6b-paused/messages',
            headers: authHeaders(s2.ownerToken, s2.port),
            body: JSON.stringify({
              requestId: 'g6b-transient-list-fail-req',
              deliveryMode: 'enqueue',
              text: 'G6B-TRANSIENT-LIST-FAIL-FOLDER-ITEM',
              attachments: [],
              folders: [
                { id: 'f-g6b-2', name: 'g6b-folder-2', kind: 'folder' },
              ],
            }),
          });
          assert.equal(enqF2Res.status, 200);
          const f2ItemId = (
            enqF2Res.json<SendConversationResult>() as {
              message: { id: string };
            }
          ).message.id;
          // Simulate crash between enqueueMessage and setItemMeta by removing itemMeta and putting op back in inFlight!
          const s2EnginePriv = s2.engine as unknown as {
            nativeQueue: NativeQueueProjectionStore;
          };
          const f2Meta = s2EnginePriv.nativeQueue.getItemMeta(f2ItemId);
          assert.ok(
            f2Meta,
            'f2Meta must exist before transient list fail test',
          );
          s2EnginePriv.nativeQueue.deleteItemMeta(f2ItemId);
          const f2OpId = buildInFlightOpId(
            'miniapp:g6b-paused',
            'g6b-transient-list-fail-req',
          );
          s2EnginePriv.nativeQueue.recordInFlight({
            id: f2OpId,
            conversationId: 'miniapp:g6b-paused',
            sessionId: f2Meta.sessionId,
            segmentId: f2Meta.segmentId,
            requestId: 'g6b-transient-list-fail-req',
            deliveryMode: 'enqueue',
            text: f2Meta.text,
            promptContent: f2Meta.promptContent,
            attachments: [],
            folders: f2Meta.folders,
            folderGrantGenerations: f2Meta.folderGrantGenerations,
            priorQueueItemIds: [savedEditItemId],
            at: f2Meta.enqueuedAt,
            phase: 'submitting',
          });
          // Fail listQueueMessages during reconcileNativeQueuesAndInFlightOperations!
          host2.cliService.listQueueMessages = (async () => {
            throw new Error(
              'transient listQueueMessages failure during startup reconcile',
            );
          }) as typeof host2.cliService.listQueueMessages;
          try {
            await s2.engine.reconcileNativeQueuesAndInFlightOperations(host2);
          } finally {
            host2.cliService.listQueueMessages = origList2;
          }
          // Op MUST STILL BE RETAINED (not dropped / not marked unknown)!
          assert.ok(
            s2EnginePriv.nativeQueue.getInFlight(f2OpId),
            'Transient listQueueMessages failure on startup must retain folder-bearing inFlight op (Margo P1 34eaabf42d4f)',
          );
          // Now revoke `f-g6b-2` AND refresh queue -> MUST recover folder metadata from retained op & cancel item!
          const revokeF2 = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: s2.port,
            method: 'PUT',
            path: '/v1/settings',
            headers: authHeaders(s2.ownerToken, s2.port),
            body: JSON.stringify({
              kind: 'revoke-folder',
              folderId: 'f-g6b-2',
            }),
          });
          assert.equal(revokeF2.status, 200);
          const qAfterF2Recover = (
            await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: s2.port,
              method: 'GET',
              path: '/v1/conversations/miniapp%3Ag6b-paused/queue',
              headers: authHeaders(s2.ownerToken, s2.port),
            })
          ).json<ConversationQueue>();
          assert.ok(
            !qAfterF2Recover.messages.some((m) => m.id === f2ItemId),
            'After transient startup list failure recovers, GET /queue must recover folder auth & cancel revoked item (Margo P1 34eaabf42d4f)',
          );
          assert.equal(
            s2EnginePriv.nativeQueue.getInFlight(f2OpId),
            undefined,
            'Retained folder-bearing inFlight op must be cleared once matched & recovered',
          );
        } finally {
          await s2.close();
        }
      }
      pass(
        'Group 6: Verifier + Margo Round 1 P1/P2 regressions (direct-send crash, observer/stop deadlock, close() inFlight survival, crash-before-meta folder auth, TOCTOU re-grant, pending edit reconciliation, rollback & cleanup) verified',
      );
    }

    // =========================================================================
    // CHECK GROUP 6C: External Wake-Turn Busy Status Edge Cases (Refs #38)
    // =========================================================================
    {
      const g6cData = resolveIsolatedDataDir(path.join(runRoot, 'g6c-data'));
      const g6cWorkspace = path.join(runRoot, 'g6c-workspace');
      mkdirSync(g6cWorkspace, { recursive: true });
      writeMockConfigYaml(g6cData, mockLlm.baseUrl, mockLlm.apiKey);

      const s1 = await startCoreServer({
        dataDir: g6cData,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g6cWorkspace,
      });
      const sse = await connectSse<CoreEvent>({
        port: s1.port,
        token: s1.ownerToken,
        path: '/v1/events',
      });
      try {
        const host = s1.engine.getLiveRuntimeHost();
        assert.ok(host);
        const bunnyRoot = await host.cliService.getBunnyRoot();
        const bunnySid = bunnyRoot.mainSessionId;

        assert.equal(s1.engine.getSnapshot().state.bunny.status.state, 'idle');

        // 1. Silent external wake finish (`projected === 0`) MUST enter `working` and restore `idle`.
        const sseBeforeSilent = sse.events.length;
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.start',
          payload: {
            sessionId: bunnySid,
            turnId: 'g6c-wake-silent-1',
            source: 'communication',
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'working',
        );
        await waitUntil(
          () =>
            sse.events
              .slice(sseBeforeSilent)
              .some(
                (ev) =>
                  ev.type === 'status.changed' &&
                  ev.source.kind === 'bunny' &&
                  ev.status.state === 'working',
              ),
          'SSE status.changed(working) on silent external wake start',
          5_000,
        );
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.finish',
          payload: {
            sessionId: bunnySid,
            turnId: 'g6c-wake-silent-1',
            silent: true,
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'idle',
          'Silent external wake finish must restore idle instead of sticking in working',
        );

        // 2. `session.error` and `session.abort` exits MUST cleanly restore `idle`.
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.start',
          payload: { sessionId: bunnySid, turnId: 'g6c-wake-err-1' },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'working',
        );
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.error',
          payload: {
            sessionId: bunnySid,
            turnId: 'g6c-wake-err-1',
            error: 'simulated wake error',
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'idle',
          'External wake session.error must restore idle',
        );

        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.start',
          payload: { sessionId: bunnySid, turnId: 'g6c-wake-abort-1' },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'working',
        );
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.abort',
          payload: { sessionId: bunnySid, turnId: 'g6c-wake-abort-1' },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'idle',
          'External wake session.abort must restore idle',
        );

        // 3. Prior terminal `stopped` status MUST be preserved across silent/error wake & untracked finish.
        const stopRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: s1.port,
          method: 'POST',
          path: '/v1/conversations/bunny/stop',
          headers: authHeaders(s1.ownerToken, s1.port),
          body: JSON.stringify({}),
        });
        assert.equal(stopRes.status, 204);
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'stopped',
        );

        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.finish',
          payload: {
            sessionId: bunnySid,
            turnId: 'g6c-untracked-finish',
            silent: true,
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'stopped',
          'Untracked session.finish must never clobber stopped status',
        );

        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.start',
          payload: {
            sessionId: bunnySid,
            turnId: 'g6c-wake-over-stopped-1',
            source: 'background-task-delivery',
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'working',
        );
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.finish',
          payload: {
            sessionId: bunnySid,
            turnId: 'g6c-wake-over-stopped-1',
            silent: true,
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'stopped',
          'Silent wake over prior stopped status must restore stopped',
        );

        // 4. Late `session.finish(T1)` after newer `session.start(T2)` MUST NOT drop `working` early.
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.start',
          payload: { sessionId: bunnySid, turnId: 'g6c-wake-race-t1' },
        });
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.start',
          payload: { sessionId: bunnySid, turnId: 'g6c-wake-race-t2' },
        });
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.finish',
          payload: {
            sessionId: bunnySid,
            turnId: 'g6c-wake-race-t1',
            silent: true,
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'working',
          'Late finish of superseded wake turn T1 must NOT prematurely drop working while T2 is active',
        );
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.finish',
          payload: {
            sessionId: bunnySid,
            turnId: 'g6c-wake-race-t2',
            silent: true,
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'stopped',
          'Finishing T2 must restore pre-T1 priorStatus (stopped), not intermediate working',
        );

        // 4b. Pending worker permission card + `stopped` status during external wake MUST
        //     transition status to `waiting` (busy === true) instead of staying `stopped` (Margo P2 f656a7ea2f40).
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'permission.ask',
          payload: {
            requestId: 'g6c-worker-perm-1',
            sessionId: 'g6c-worker-session-1',
            agentName: 'worker',
            toolName: 'bash',
            command: 'echo hi',
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'waiting',
        );
        const stopWithPendingCard = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: s1.port,
          method: 'POST',
          path: '/v1/conversations/bunny/stop',
          headers: authHeaders(s1.ownerToken, s1.port),
          body: JSON.stringify({}),
        });
        assert.equal(stopWithPendingCard.status, 204);
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'stopped',
        );
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.start',
          payload: { sessionId: bunnySid, turnId: 'g6c-wake-with-card-1' },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'waiting',
          'External wake while worker approval card is pending must transition stopped -> waiting (busy)',
        );
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'permission.resolved',
          payload: { requestId: 'g6c-worker-perm-1', decision: 'deny' },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'working',
          'Resolving pending card while external wake is still running must transition to working',
        );
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.finish',
          payload: {
            sessionId: bunnySid,
            turnId: 'g6c-wake-with-card-1',
            silent: true,
          },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'stopped',
          'Finishing silent wake after card resolved must restore pre-wake stopped status',
        );

        // 5. Graceful `close()` mid-external-wake MUST restore non-working status before persisting `state.json`.
        await s1.engine.handleRuntimeGlobalEvent({
          type: 'session.start',
          payload: { sessionId: bunnySid, turnId: 'g6c-wake-close-1' },
        });
        assert.equal(
          s1.engine.getSnapshot().state.bunny.status.state,
          'working',
        );
      } finally {
        await sse.close().catch(() => undefined);
        await s1.close();
      }

      const stateJsonPath = path.join(g6cData, 'state.json');
      const persistedAfterClose = JSON.parse(
        readFileSync(stateJsonPath, 'utf8'),
      ) as {
        bunny: { status: { state: string; label: string } };
      };
      assert.equal(
        persistedAfterClose.bunny.status.state,
        'stopped',
        'Graceful close() mid-external-wake must restore prior status before persisting state.json',
      );

      // 6. Crash recovery: stale persisted `status.state === 'working'` with no active upstream turn
      //    MUST normalize cleanly on restart.
      persistedAfterClose.bunny.status = {
        state: 'working',
        label: '正在处理中',
      };
      writeFileSync(
        stateJsonPath,
        JSON.stringify(persistedAfterClose, null, 2),
        'utf8',
      );
      const s2 = await startCoreServer({
        dataDir: g6cData,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
        defaultWorkspaceDir: g6cWorkspace,
      });
      try {
        assert.equal(
          s2.engine.getSnapshot().state.bunny.status.state,
          'idle',
          'Restart reconciliation must clear stale persisted working status when upstream has no active turn',
        );
      } finally {
        await s2.close();
      }
      pass(
        'Group 6C: External wake-turn busy status edge cases (silent/error/abort exit, stopped preservation, superseded T1/T2 race, graceful close & crash recovery) verified',
      );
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
    console.error(
      '[tiny-bunny] W2 Native Single Message Queue verification FAILED:',
      error,
    );
    process.exit(1);
  });
