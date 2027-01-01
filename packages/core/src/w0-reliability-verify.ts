import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

import type { CoreSnapshot } from '@tiny-bunny/core-contract';
import type {
  AttachmentRef,
  ChatMessage,
  ConversationQueue,
  CoreEvent,
  HistoryEntry,
  HistorySearchPage,
  Task,
} from '@tiny-bunny/shared-contract';

function msgText(message: ChatMessage): string {
  return 'text' in message ? message.text : '';
}

import {
  FROZEN_MCP_SERVERS_NONE,
  PLANNER_DISALLOWED_TOOLS,
  upsertCanonicalLocalAgent,
} from './agents/index.js';
import {
  enforceZeroTelemetryEnvironment,
  resolveIsolatedDataDir,
} from './data-dir.js';
import { verifyProviderGate } from './provider-gate-verify.js';
import { type RunningCoreServer, startCoreServer } from './server/index.js';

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
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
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
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

interface W0BoundAssignmentToolsLike {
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
    readonly agent?: string;
  }) => Promise<{ readonly sessionId: string }>;
}

async function createBunnySpaceForVerify(
  host: {
    readonly cliService: {
      getBunnyRoot(): Promise<{ readonly mainSessionId: string }>;
    };
    readonly host: { readonly apiHost: unknown };
  },
  input: { readonly name: string; readonly goal?: string },
): Promise<{ readonly id: string; readonly name: string }> {
  const bound = (
    host.host.apiHost as { boundAssignmentTools?: W0BoundAssignmentToolsLike }
  ).boundAssignmentTools;
  assert.ok(
    bound?.createWorkline,
    'Runtime apiHost must expose boundAssignmentTools.createWorkline',
  );
  const bunnyRoot = await host.cliService.getBunnyRoot();
  const created = await bound.createWorkline({
    callerSessionId: bunnyRoot.mainSessionId,
    name: input.name,
    ...(input.goal !== undefined ? { goal: input.goal } : {}),
  });
  return created.space;
}

async function createBunnyAssignmentForVerify(
  host: { readonly host: { readonly apiHost: unknown } },
  input: {
    readonly callerSessionId: string;
    readonly space?: string;
    readonly title: string;
    readonly content: string;
    readonly userWords: string;
    readonly doneWhen?: readonly string[];
    readonly agent?: string;
  },
): Promise<{ readonly sessionId: string }> {
  const bound = (
    host.host.apiHost as { boundAssignmentTools?: W0BoundAssignmentToolsLike }
  ).boundAssignmentTools;
  assert.ok(
    bound?.createAssignment,
    'Runtime apiHost must expose boundAssignmentTools.createAssignment',
  );
  return bound.createAssignment(input);
}

function authHeaders(token: string, port: number): Record<string, string> {
  return {
    Host: `127.0.0.1:${port}`,
    Origin: `http://127.0.0.1:${port}`,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

interface SseCollector {
  readonly events: CoreEvent[];
  close(): Promise<void>;
}

function connectSse(options: {
  readonly port: number;
  readonly token: string;
  readonly afterCursor?: string;
}): Promise<SseCollector> {
  return new Promise((resolve, reject) => {
    const events: CoreEvent[] = [];
    let buffer = '';
    const query = options.afterCursor
      ? `?afterCursor=${encodeURIComponent(options.afterCursor)}`
      : '';
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: 'GET',
        path: `/v1/events${query}`,
        headers: {
          Host: `127.0.0.1:${options.port}`,
          Origin: `http://127.0.0.1:${options.port}`,
          Authorization: `Bearer ${options.token}`,
          Accept: 'text/event-stream',
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(
            new Error(`SSE connection failed with status ${res.statusCode}`),
          );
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
                events.push(JSON.parse(dataLines.join('\n')) as CoreEvent);
              } catch {
                // ignore heartbeat/non-JSON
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

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 20_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

interface MockToolCallSpec {
  readonly id?: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

interface MockLlmTurnPlan {
  readonly text?: string;
  readonly toolCalls?: readonly MockToolCallSpec[];
  readonly httpStatus?: number;
  readonly httpErrorBody?: unknown;
  readonly waitBeforeFinish?: Promise<void>;
  readonly dropBeforeDone?: boolean;
  readonly emptyDone?: boolean;
}

interface RecordedLlmRequest {
  readonly seq: number;
  readonly model: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly toolNames: readonly string[];
  readonly rawBody: Record<string, unknown>;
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

function flattenMessageText(
  messages: readonly Record<string, unknown>[],
): string {
  const parts: string[] = [];
  for (const msg of messages) {
    const role = typeof msg.role === 'string' ? msg.role : '';
    if (role === 'system' || role === 'developer') continue;
    const content = msg.content;
    if (typeof content === 'string') {
      parts.push(`[${role}] ${content}`);
    } else if (Array.isArray(content)) {
      for (const item of content) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { text?: unknown }).text === 'string'
        ) {
          parts.push(`[${role}] ${(item as { text: string }).text}`);
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        const fn = (
          tc as { function?: { name?: unknown; arguments?: unknown } }
        )?.function;
        if (fn && typeof fn.name === 'string') {
          parts.push(
            `[tool_call:${fn.name}] ${typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? '')}`,
          );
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

function lastUserMessageText(
  messages: readonly Record<string, unknown>[],
): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== 'user') continue;
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((c) =>
          c &&
          typeof c === 'object' &&
          typeof (c as { text?: unknown }).text === 'string'
            ? (c as { text: string }).text
            : '',
        )
        .join('\n');
    }
  }
  return '';
}

async function startMockOpenAiServer(): Promise<MockOpenAiServer> {
  const apiKey = 'sk-w0-reliability-mock-key-001';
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
        data: [
          { id: 'w0-bunny-model' },
          { id: 'w0-planner-model' },
          { id: 'w0-worker-model' },
          { id: 'w0-supervisor-model' },
        ],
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
    req.on('close', () => {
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
      rawBody: parsed,
    };
    requests.push(record);

    const plan = await activeHandler(record, reqAbort.signal);
    if (process.env.W0_DEBUG === '1') {
      console.log(
        `[mock-llm] #${record.seq} model=${record.model} lastRole=${lastRole(record.messages)} tools=${JSON.stringify(record.toolNames)} -> toolCalls=${JSON.stringify(plan.toolCalls?.map((t) => t.name) ?? [])} text=${JSON.stringify((plan.text ?? '').slice(0, 60))}`,
      );
      if (lastRole(record.messages) === 'tool') {
        const lastMsg = record.messages.at(-1);
        console.log(
          `[mock-llm] #${record.seq} lastToolMsg=`,
          JSON.stringify(lastMsg).slice(0, 300),
        );
      }
    }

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

    if (plan.httpStatus && plan.httpStatus >= 400) {
      const payload = JSON.stringify(
        plan.httpErrorBody ?? { error: { message: `HTTP ${plan.httpStatus}` } },
      );
      res.writeHead(plan.httpStatus, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload, 'utf8'),
      });
      res.end(payload);
      return;
    }

    const id = `chatcmpl-w0-${record.seq}`;
    const created = Math.floor(Date.now() / 1000);
    const streamRequested = parsed.stream !== false;

    if (!streamRequested) {
      const toolCallsPayload = plan.toolCalls?.map((tc, index) => ({
        id: tc.id ?? `call_w0_${record.seq}_${index}`,
        type: 'function',
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        },
      }));
      const payload = JSON.stringify({
        id,
        object: 'chat.completion',
        created,
        model: record.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: plan.text ?? null,
              ...(toolCallsPayload && toolCallsPayload.length > 0
                ? { tool_calls: toolCallsPayload }
                : {}),
            },
            finish_reason:
              toolCallsPayload && toolCallsPayload.length > 0
                ? 'tool_calls'
                : 'stop',
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload, 'utf8'),
      });
      res.end(payload);
      return;
    }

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
      const chunk = {
        id,
        object: 'chat.completion.chunk',
        created,
        model: record.model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    if (plan.emptyDone) {
      writeChunk({ role: 'assistant', content: '' }, 'stop');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (plan.toolCalls && plan.toolCalls.length > 0) {
      writeChunk({
        role: 'assistant',
        tool_calls: plan.toolCalls.map((tc, index) => ({
          index,
          id: tc.id ?? `call_w0_${record.seq}_${index}`,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      });
      writeChunk({}, 'tool_calls');
    } else if (plan.text) {
      writeChunk({ role: 'assistant', content: plan.text });
      if (plan.dropBeforeDone) {
        res.destroy();
        return;
      }
      writeChunk({}, 'stop');
    } else {
      writeChunk({ role: 'assistant', content: '' }, 'stop');
    }

    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: record.model,
        choices: [],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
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

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

async function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface FrozenDefRow {
  readonly exactOwnerName?: string;
  readonly model?: { readonly providerId?: string; readonly modelId?: string };
  readonly capabilities?: {
    readonly tools?: readonly string[];
    readonly disallowedTools?: readonly string[];
    readonly mcpServers?: readonly string[];
  };
}

function readFrozenAgentDef(
  dataDir: string,
  sessionId: string,
): FrozenDefRow | undefined {
  const dbPath = path.join(dataDir, 'v2', 'sqlite', 'runtime-state.sqlite');
  if (!existsSync(dbPath)) return undefined;
  const req = createRequire(import.meta.url);
  const Database = req('better-sqlite3') as new (
    filename: string,
    opts?: { readonly?: boolean; fileMustExist?: boolean },
  ) => {
    prepare(sql: string): { get(...params: unknown[]): unknown };
    close(): void;
  };
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare(
        'SELECT definition_json FROM local_runtime_session_agent_definitions WHERE session_id = ?',
      )
      .get(sessionId) as { definition_json?: string } | undefined;
    return row?.definition_json
      ? (JSON.parse(row.definition_json) as FrozenDefRow)
      : undefined;
  } finally {
    db.close();
  }
}

function writeW0MockConfigYaml(
  dataDir: string,
  baseUrl: string,
  apiKey: string,
  defaultModel = 'custom_provider:w0-mock/w0-bunny-model',
): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'config.yaml'),
    [
      `defaultModel: ${defaultModel}`,
      'minimaxModelSource: token_plan',
      'beta:',
      '  ptc: false',
      'custom_provider:',
      '  w0-mock:',
      '    enabled: true',
      '    name: W0 Mock OpenAI',
      '    api: openai-completions',
      '    options:',
      `      baseURL: ${baseUrl}`,
      `      apiKey: ${apiKey}`,
      '      authMode: api-key',
      '    models:',
      '      w0-bunny-model:',
      '        name: W0 Bunny Model',
      '      w0-planner-model:',
      '        name: W0 Planner Model',
      '        reasoning: true',
      '      w0-worker-model:',
      '        name: W0 Worker Model',
      '      w0-supervisor-model:',
      '        name: W0 Supervisor Model',
      '',
    ].join('\n'),
    'utf8',
  );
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
  'TINY_BUNNY_OPENAI_API_KEY',
  'TINY_BUNNY_OPENAI_BASE_URL',
  'TINY_BUNNY_OPENAI_MODEL',
  'TINY_BUNNY_OFFLINE_TEST_EXECUTOR',
  'TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR',
] as const;

interface HomeMinimaxSnapshot {
  readonly exists: boolean;
  readonly rootEntries: readonly string[];
  readonly files: Record<
    string,
    {
      readonly exists: boolean;
      readonly size: number;
      readonly mtimeMs: number;
    }
  >;
  readonly subdirs: Record<
    string,
    { readonly exists: boolean; readonly entries: readonly string[] }
  >;
}

function snapshotHomeMinimaxState(homeMinimaxDir: string): HomeMinimaxSnapshot {
  const exists = existsSync(homeMinimaxDir);
  const rootEntries = exists ? readdirSync(homeMinimaxDir).sort() : [];
  const files: HomeMinimaxSnapshot['files'] = {};
  for (const name of [
    'config.yaml',
    '.config-state.json',
    'settings.json',
    'auth.json',
  ]) {
    const target = path.join(homeMinimaxDir, name);
    if (exists && existsSync(target)) {
      const st = statSync(target);
      files[name] = { exists: true, size: st.size, mtimeMs: st.mtimeMs };
    } else {
      files[name] = { exists: false, size: 0, mtimeMs: 0 };
    }
  }
  const subdirs: HomeMinimaxSnapshot['subdirs'] = {};
  for (const dirName of ['agents', 'plugins']) {
    const target = path.join(homeMinimaxDir, dirName);
    if (exists && existsSync(target)) {
      subdirs[dirName] = { exists: true, entries: readdirSync(target).sort() };
    } else {
      subdirs[dirName] = { exists: false, entries: [] };
    }
  }
  return { exists, rootEntries, files, subdirs };
}

export async function runW0ReliabilityVerify(): Promise<void> {
  // Snapshot and clear host model/data-dir env vars so offline verification is immune to
  // developer shell credentials (e.g. OPENAI_API_KEY, MINIMAX_API_KEY, TINY_BUNNY_DATA_DIR).
  const savedHostEnv = new Map<string, string | undefined>();
  for (const key of HOST_ISOLATION_ENV_KEYS) {
    savedHostEnv.set(key, process.env[key]);
    delete process.env[key];
  }

  enforceZeroTelemetryEnvironment();
  const homeMinimaxDir = path.join(homedir(), '.minimax');
  const homeMinimaxBefore = snapshotHomeMinimaxState(homeMinimaxDir);

  const baseRoot = resolveIsolatedDataDir(
    undefined,
    `w0-reliability-${Date.now()}`,
  );
  const baseRootExistedBefore = existsSync(baseRoot);
  mkdirSync(baseRoot, { recursive: true });
  const runRoot = mkdtempSync(path.join(baseRoot, 'suite-'));
  const checks: string[] = [];
  const pass = (label: string) => {
    checks.push(label);
    console.log(`  [PASS] ${label}`);
  };

  const mockLlm = await startMockOpenAiServer();
  const originalFetch = globalThis.fetch;
  // Block external DNS/network traffic (e.g. upstream *.example.invalid write-review probes)
  // so offline verification never stalls on OS DNS timeouts in local or CI environments.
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

  try {
    console.log(
      `[tiny-bunny] Running W0 Assignment Reliability verification in ${runRoot}`,
    );
    await verifyProviderGate();
    pass('Provider gate limits streams and honors Retry-After and aborts');

    // =========================================================================
    // CHECK GROUP 1: Upstream #669/#757 + Issue #56 End-to-End Report Reflow
    // =========================================================================
    const g1Dir = path.join(runRoot, 'g1-report-reflow');
    writeW0MockConfigYaml(g1Dir, mockLlm.baseUrl, mockLlm.apiKey);

    const workerRelease = createDeferred();
    const workerStarted = createDeferred();
    let g1SpaceId = '';
    let dispatchedSessionId = '';
    let bunnyReportWakes = 0;

    mockLlm.setHandler(async (req) => {
      const fullText = flattenMessageText(req.messages);
      const isBunny = req.toolNames.includes('send_to_user');
      const role = lastRole(req.messages);

      if (isBunny) {
        const latestUser = lastUserMessageText(req.messages);
        // If send_to_user already delivered in this turn, close cleanly.
        const lastToolText =
          role === 'tool' ? JSON.stringify(req.messages.at(-1) ?? {}) : '';
        if (role === 'tool' && lastToolText.includes('delivered')) {
          return { text: 'Delivered.' };
        }

        // Concurrent user follow-up message (newest turn!)
        if (latestUser.includes('顺便问个并发问题')) {
          if (role !== 'tool') {
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '并发问题已回答：CONCURRENT-USER-REPLY-OK。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          return { text: 'Done.' };
        }

        // Wake turn driven by real `<task-report>` from upstream report.service.ts
        if (
          latestUser.includes('<task-report') &&
          latestUser.includes('DELIVERABLE-W0-56')
        ) {
          if (role !== 'tool') {
            bunnyReportWakes += 1;
            const idMatch = /mvs_[a-zA-Z0-9]+/u.exec(latestUser);
            const targetId = idMatch?.[0] ?? dispatchedSessionId;
            return {
              toolCalls: [
                {
                  name: 'assignment_summary',
                  arguments: {
                    items: [
                      {
                        session_id: targetId,
                        summary: '已核对结果包含 DELIVERABLE-W0-56。',
                      },
                    ],
                  },
                },
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '后台任务已完成并核对：DELIVERABLE-W0-56。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          return { text: 'Completed report turn.' };
        }

        // Initial user wish -> dispatch background task via real assignment_create
        if (latestUser.includes('帮我分析数据并汇报')) {
          if (role !== 'tool') {
            return {
              toolCalls: [
                {
                  name: 'assignment_create',
                  arguments: {
                    title: 'W0数据分析任务',
                    content: '分析样本并输出包含 DELIVERABLE-W0-56 的结论。',
                    user_words: '帮我分析数据并汇报',
                    done_when: ['输出包含 DELIVERABLE-W0-56 的结论'],
                    agent_name: 'worker-lite',
                    ...(g1SpaceId ? { space: g1SpaceId } : {}),
                  },
                },
              ],
            };
          }
          const toolResultText = fullText.slice(fullText.lastIndexOf('[tool]'));
          const idMatch = /mvs_[a-zA-Z0-9]+/u.exec(toolResultText);
          if (idMatch) dispatchedSessionId = idMatch[0];
          return {
            toolCalls: [
              {
                name: 'send_to_user',
                arguments: {
                  content: '已派后台任务处理，完成后立刻向你汇报。',
                  end_turn: true,
                },
              },
            ],
          };
        }

        return {
          toolCalls: [
            {
              name: 'send_to_user',
              arguments: { content: '收到。', end_turn: true },
            },
          ],
        };
      }

      // MiniApp isolated session turn
      if (fullText.includes('ISOLATED-MINIAPP-CHECK')) {
        return { text: 'MiniApp 独立响应 OK。' };
      }

      // Dispatched background worker turn
      if (fullText.includes('DELIVERABLE-W0-56')) {
        workerStarted.resolve();
        await workerRelease.promise;
        return { text: '已完成样本分析，最终产物标识：DELIVERABLE-W0-56。' };
      }

      return { text: 'worker done' };
    });

    let g1Server1: RunningCoreServer | undefined = await startCoreServer({
      dataDir: g1Dir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    let g1Server2: RunningCoreServer | undefined;
    let g1Server3: RunningCoreServer | undefined;
    let sse1: SseCollector | undefined;
    let sse2: SseCollector | undefined;
    try {
      const snap0 = (
        await rawHttpRequest({
          port: g1Server1.port,
          method: 'GET',
          path: '/v1/snapshot',
          headers: authHeaders(g1Server1.ownerToken, g1Server1.port),
        })
      ).json<CoreSnapshot>();
      sse1 = await connectSse({
        port: g1Server1.port,
        token: g1Server1.ownerToken,
        afterCursor: snap0.cursor,
      });

      // Seed an isolated MiniApp session to prove #56 never leaks Bunny reports into MiniApps.
      const miniAppRes = await rawHttpRequest({
        port: g1Server1.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Aisolated-app/messages',
        headers: authHeaders(g1Server1.ownerToken, g1Server1.port),
        body: JSON.stringify({
          requestId: 'req-g1-miniapp',
          deliveryMode: 'send',
          text: 'ISOLATED-MINIAPP-CHECK',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(miniAppRes.status, 200);
      await g1Server1.engine.waitForIdle();

      const liveHostBoot1 = g1Server1.engine.getLiveRuntimeHost();
      assert.ok(liveHostBoot1);
      const g1Space = await createBunnySpaceForVerify(liveHostBoot1, {
        name: 'W0-G1-Space',
        goal: 'W0 report reflow verification',
      });
      g1SpaceId = g1Space.id;

      // Step 1: User sends one wish -> Bunny dispatches background task -> user turn ends.
      const wishSend = await rawHttpRequest({
        port: g1Server1.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g1Server1.ownerToken, g1Server1.port),
        body: JSON.stringify({
          requestId: 'req-g1-bunny-dispatch',
          deliveryMode: 'send',
          text: '帮我分析数据并汇报',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(wishSend.status, 200);
      await g1Server1.engine.waitForIdle();
      const g1NoticesAfterDispatch = g1Server1.engine
        .getSnapshot()
        .state.bunny.messages.filter((m) => m.kind === 'notice');
      assert.equal(
        g1NoticesAfterDispatch.length,
        0,
        `Unexpected Bunny error notices during dispatch: ${JSON.stringify(g1NoticesAfterDispatch)} (LLM reqs=${mockLlm.requests.length})`,
      );
      await withTimeout(
        workerStarted.promise,
        'dispatched worker turn to start',
      );

      // Verify task card reflects REAL AssignmentStatus `running` (Core Task Bug #1 fixed — NOT `failed`!)
      const activeG1Server1 = g1Server1;
      await waitUntil(async () => {
        const tasks = (
          await rawHttpRequest({
            port: activeG1Server1.port,
            method: 'GET',
            path: '/v1/tasks',
            headers: authHeaders(
              activeG1Server1.ownerToken,
              activeG1Server1.port,
            ),
          })
        ).json<Task[]>();
        return tasks.some((t) => t.state === 'running');
      }, 'dispatched task to appear as running (not mis-mapped to failed)');

      const runningTasks = (
        await rawHttpRequest({
          port: g1Server1.port,
          method: 'GET',
          path: '/v1/tasks',
          headers: authHeaders(g1Server1.ownerToken, g1Server1.port),
        })
      ).json<Task[]>();
      const activeTask = runningTasks.find((t) => t.state === 'running');
      assert.ok(activeTask, 'Active dispatched task must map to state=running');
      if (!dispatchedSessionId)
        dispatchedSessionId = activeTask.sessionId ?? activeTask.id;

      // Step 2: Release background worker -> real upstream status.service.ts (#669/#757) + report.service.ts
      // wakes Bunny with <task-report>, Bunny sends visible report via send_to_user -> Core projects into main chat!
      workerRelease.resolve();

      await waitUntil(
        () =>
          activeG1Server1.engine
            .getSnapshot()
            .state.bunny.messages.some(
              (m) =>
                m.kind === 'assistant' && m.text.includes('DELIVERABLE-W0-56'),
            ),
        'background task report to reflow into Bunny main conversation without any new user message',
        25_000,
      );
      await g1Server1.engine.waitForIdle();

      const snapAfterReport = g1Server1.engine.getSnapshot();
      const reportMatches = snapAfterReport.state.bunny.messages.filter(
        (m) => m.kind === 'assistant' && m.text.includes('DELIVERABLE-W0-56'),
      );
      assert.equal(
        reportMatches.length,
        1,
        `Report must appear exactly once in Bunny main conversation; got ${reportMatches.length}`,
      );
      assert.equal(
        bunnyReportWakes,
        1,
        `Bunny must be woken exactly once for the completed background task; got ${bunnyReportWakes}`,
      );
      await waitUntil(
        () =>
          sse1?.events.some(
            (ev) =>
              ev.type === 'message.upsert' &&
              ev.source.kind === 'bunny' &&
              ev.message.kind === 'assistant' &&
              ev.message.text.includes('DELIVERABLE-W0-56'),
          ) ?? false,
        'SSE stream to deliver message.upsert for the reflowed background report',
        5_000,
      );
      assert.ok(
        !snapAfterReport.state.bunny.messages.some(
          (m) =>
            msgText(m).includes('<task-report') ||
            msgText(m).includes('<wake') ||
            msgText(m).includes('<mcode-state') ||
            msgText(m).includes('已收到你的请求。'),
        ),
        'Main conversation must never leak raw internal wake XML or fake placeholder text',
      );
      // MiniApp isolation check
      const isolatedDetail = snapAfterReport.state.details['isolated-app'];
      assert.ok(isolatedDetail, 'Isolated MiniApp detail must exist');
      assert.ok(
        !isolatedDetail.messages.some((m) =>
          msgText(m).includes('DELIVERABLE-W0-56'),
        ),
        'MiniApp session must never receive Bunny background reports',
      );

      // Step 3: Silent wake turn produces ZERO messages & ZERO placeholders
      const countBeforeSilent =
        g1Server1.engine.getSnapshot().state.bunny.messages.length;
      const bunnySessionId1 = g1Server1.engine.getBunnyRuntimeSessionId();
      assert.ok(bunnySessionId1, 'Bunny main sessionId must be active');
      await g1Server1.engine.handleRuntimeGlobalEvent({
        type: 'session.finish',
        payload: {
          sessionId: bunnySessionId1,
          agentName: 'bunny',
          turnId: 'wake-silent-w0-1',
          status: 'finished',
          silent: true,
        },
      });
      await g1Server1.engine.waitForIdle();
      assert.equal(
        g1Server1.engine.getSnapshot().state.bunny.messages.length,
        countBeforeSilent,
        'Silent wake turn must produce zero messages and zero placeholders',
      );

      // Step 4: Concurrent report + new user message arrival both preserved in order
      const liveHost1 = g1Server1.engine.getLiveRuntimeHost();
      assert.ok(liveHost1);
      const origGetMessages1 = liveHost1.cliService.getMessages.bind(
        liveHost1.cliService,
      );
      const injectedExtraMessages: Array<{
        msgId: string;
        turnId: string;
        role: string;
        msgContent: string;
        timestamp: number;
      }> = [
        {
          msgId: 'msg-w0-concurrent-report',
          turnId: 'wake-concurrent-w0-1',
          role: 'assistant',
          msgContent: '并发后台汇报：CONCURRENT-REPORT-OK。',
          timestamp: Date.now(),
        },
      ];
      liveHost1.cliService.getMessages = (async (req) => {
        const base = await origGetMessages1(req);
        if (req.id !== bunnySessionId1) return base;
        return {
          ...base,
          messages: [
            ...(base.messages ?? []),
            ...injectedExtraMessages.map((item) => ({
              msgId: item.msgId,
              turnId: item.turnId,
              role: item.role,
              msgContent: item.msgContent,
              timestamp: item.timestamp,
              toolCalls: [],
              attachments: [],
            })),
          ],
        };
      }) as typeof liveHost1.cliService.getMessages;

      const cursorBeforeUiClose = g1Server1.engine.getSnapshot().cursor;
      await sse1.close();
      sse1 = undefined;

      // Fire concurrent user send AND background report session.finish simultaneously (while UI SSE is closed)
      await Promise.all([
        rawHttpRequest({
          port: g1Server1.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g1Server1.ownerToken, g1Server1.port),
          body: JSON.stringify({
            requestId: 'req-g1-concurrent-user',
            deliveryMode: 'send',
            text: '顺便问个并发问题',
            attachments: [],
            folders: [],
          }),
        }),
        g1Server1.engine.handleRuntimeGlobalEvent({
          type: 'session.finish',
          payload: {
            sessionId: bunnySessionId1,
            agentName: 'bunny',
            turnId: 'wake-concurrent-w0-1',
            status: 'finished',
          },
        }),
      ]);
      await g1Server1.engine.waitForIdle();

      // Reopen SSE with `afterCursor` to verify UI close/reopen receives missed concurrent report once!
      sse2 = await connectSse({
        port: g1Server1.port,
        token: g1Server1.ownerToken,
        afterCursor: cursorBeforeUiClose,
      });
      await waitUntil(
        () =>
          sse2?.events.some(
            (ev) =>
              ev.type === 'message.upsert' &&
              ev.source.kind === 'bunny' &&
              msgText(ev.message).includes('CONCURRENT-REPORT-OK'),
          ) ?? false,
        'reconnected SSE client to replay missed report from afterCursor',
      );
      await sse2.close();
      sse2 = undefined;

      const msgsAfterConcurrent =
        g1Server1.engine.getSnapshot().state.bunny.messages;
      assert.equal(
        msgsAfterConcurrent.filter((m) =>
          msgText(m).includes('CONCURRENT-REPORT-OK'),
        ).length,
        1,
        'Concurrent background report must appear exactly once',
      );
      assert.equal(
        msgsAfterConcurrent.filter((m) =>
          msgText(m).includes('顺便问个并发问题'),
        ).length,
        1,
        'Concurrent user message must be preserved',
      );
      assert.equal(
        msgsAfterConcurrent.filter((m) =>
          msgText(m).includes('CONCURRENT-USER-REPLY-OK'),
        ).length,
        1,
        'Concurrent user reply must be preserved',
      );

      // Step 5: Core restart preserves report with ZERO duplication AND backfills reports missed while Core was down
      liveHost1.cliService.getMessages = origGetMessages1;
      const g1RuntimeMsgsBeforeRestart = await origGetMessages1({
        id: bunnySessionId1,
        limit: 100,
      });
      const deliverableRuntimeMsg = (
        g1RuntimeMsgsBeforeRestart.messages ?? []
      ).find(
        (m) =>
          m.role === 'assistant' &&
          (m.msgContent ?? '').includes('DELIVERABLE-W0-56'),
      );
      assert.ok(
        deliverableRuntimeMsg,
        'Real runtime SQLite session must retain DELIVERABLE-W0-56 assistant message before restart',
      );
      await g1Server1.close();
      g1Server1 = undefined;

      // 5A. Normal restart preserves previously projected report with ZERO duplication
      g1Server2 = await startCoreServer({
        dataDir: g1Dir,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      await g1Server2.engine.waitForIdle();
      // WP-D: Pre-restart cursor from g1Server1 carries an old epoch and MUST return HTTP 409 on g1Server2.
      const staleEpochAfterRestartRes = await rawHttpRequest({
        port: g1Server2.port,
        method: 'GET',
        path: `/v1/events?afterCursor=${encodeURIComponent(cursorBeforeUiClose)}`,
        headers: authHeaders(g1Server2.ownerToken, g1Server2.port),
      });
      assert.equal(
        staleEpochAfterRestartRes.status,
        409,
        'WP-D: Stale-epoch cursor from previous Core instance must return HTTP 409 CURSOR_RESYNC_REQUIRED',
      );
      const msgsAfterRestart =
        g1Server2.engine.getSnapshot().state.bunny.messages;
      assert.equal(
        msgsAfterRestart.filter((m) => msgText(m).includes('DELIVERABLE-W0-56'))
          .length,
        1,
        'Core restart must not lose or duplicate previously projected reports',
      );

      // 5B. TRUE startup backfill WITHOUT any `session.finish` event:
      // Simulate Core having crashed before persisting `DELIVERABLE-W0-56` into `state.json`
      // while the completed report already exists in upstream SQLite -> restarting Core MUST
      // backfill it automatically during `syncFromLiveRuntime` with zero `session.finish`!
      await g1Server2.close();
      g1Server2 = undefined;
      const g1StatePath = path.join(g1Dir, 'state.json');
      const mutatedState = JSON.parse(readFileSync(g1StatePath, 'utf8')) as {
        bunny: { messages: ChatMessage[] };
        bunnyProjectedRuntimeMessageIds?: string[];
        bunnyProjectedRuntimeTurnIds?: string[];
      };
      mutatedState.bunny.messages = mutatedState.bunny.messages.filter(
        (m) => !msgText(m).includes('DELIVERABLE-W0-56'),
      );
      const removedMsgId = deliverableRuntimeMsg.msgId?.trim();
      const removedTurnId = deliverableRuntimeMsg.turnId?.trim();
      mutatedState.bunnyProjectedRuntimeMessageIds = (
        mutatedState.bunnyProjectedRuntimeMessageIds ?? []
      ).filter(
        (id) =>
          (removedMsgId ? id !== removedMsgId : true) &&
          !(removedTurnId && id.includes(removedTurnId)),
      );
      mutatedState.bunnyProjectedRuntimeTurnIds = (
        mutatedState.bunnyProjectedRuntimeTurnIds ?? []
      ).filter((id) => (removedTurnId ? id !== removedTurnId : true));
      writeFileSync(g1StatePath, JSON.stringify(mutatedState, null, 2), 'utf8');

      g1Server2 = await startCoreServer({
        dataDir: g1Dir,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      await g1Server2.engine.waitForIdle();
      const msgsAfterStartupBackfill =
        g1Server2.engine.getSnapshot().state.bunny.messages;
      assert.equal(
        msgsAfterStartupBackfill.filter((m) =>
          msgText(m).includes('DELIVERABLE-W0-56'),
        ).length,
        1,
        'Core startup syncFromLiveRuntime must automatically backfill missed SQLite report without any session.finish event',
      );

      // 5C. Duplicate `session.finish` idempotency + mixed visible/internal XML stripping
      const liveHost2 = g1Server2.engine.getLiveRuntimeHost();
      const bunnySessionId2 = g1Server2.engine.getBunnyRuntimeSessionId();
      assert.ok(liveHost2 && bunnySessionId2);
      const origGetMessages2 = liveHost2.cliService.getMessages.bind(
        liveHost2.cliService,
      );
      liveHost2.cliService.getMessages = (async (req) => {
        const base = await origGetMessages2(req);
        if (req.id !== bunnySessionId2) return base;
        return {
          ...base,
          messages: [
            ...(base.messages ?? []),
            {
              msgId: 'msg-w0-backfill-1',
              turnId: 'wake-backfill-w0-1',
              role: 'assistant',
              msgContent: '重复事件幂等验证：BACKFILL-RESTART-OK。',
              timestamp: Date.now(),
              toolCalls: [],
              attachments: [],
            },
            {
              msgId: 'msg-w0-mixed-xml',
              turnId: 'wake-backfill-w0-1',
              role: 'assistant',
              msgContent:
                '前文可见：MIXED-VISIBLE-BEFORE\n<task-report id="1"/>\n<wake>外层<wake>内层İ</wake>外层剩余INTERNAL_MIXED_SECRET</wake>\n后文可见：MIXED-VISIBLE-AFTER',
              timestamp: Date.now(),
              toolCalls: [],
              attachments: [],
            },
            {
              msgId: 'msg-w0-internal-xml-ignored',
              turnId: 'wake-backfill-w0-1',
              role: 'assistant',
              msgContent: '<task-report>INTERNAL_MUST_NOT_LEAK</task-report>',
              timestamp: Date.now(),
              toolCalls: [],
              attachments: [],
            },
          ],
        };
      }) as typeof liveHost2.cliService.getMessages;

      await g1Server2.engine.handleRuntimeGlobalEvent({
        type: 'session.finish',
        payload: {
          sessionId: bunnySessionId2,
          agentName: 'bunny',
          turnId: 'wake-backfill-w0-1',
          status: 'finished',
        },
      });
      // Fire duplicate finish event to verify idempotency
      await g1Server2.engine.handleRuntimeGlobalEvent({
        type: 'session.finish',
        payload: {
          sessionId: bunnySessionId2,
          agentName: 'bunny',
          turnId: 'wake-backfill-w0-1',
          status: 'finished',
        },
      });
      await g1Server2.engine.waitForIdle();
      const msgsAfterBackfill =
        g1Server2.engine.getSnapshot().state.bunny.messages;
      assert.equal(
        msgsAfterBackfill.filter((m) =>
          msgText(m).includes('BACKFILL-RESTART-OK'),
        ).length,
        1,
        'Duplicate session.finish must project report exactly once',
      );
      const mixedProjected = msgsAfterBackfill.filter(
        (m) =>
          msgText(m).includes('MIXED-VISIBLE-BEFORE') &&
          msgText(m).includes('MIXED-VISIBLE-AFTER'),
      );
      assert.equal(
        mixedProjected.length,
        1,
        'Mixed assistant text with embedded <task-report> must preserve visible text once',
      );
      assert.ok(
        !msgsAfterBackfill.some(
          (m) =>
            msgText(m).includes('INTERNAL_MUST_NOT_LEAK') ||
            msgText(m).includes('INTERNAL_MIXED_SECRET'),
        ),
        'Internal <task-report> XML (standalone or embedded) must never leak into user-facing conversation',
      );

      // Step 5B: Multi-message same-turnId mid-turn sync & missing-msgId sliding-window dedupe regression
      let multiTurnPhase: 1 | 2 = 1;
      const multiTurnTs = Date.now();
      liveHost2.cliService.getMessages = (async (req) => {
        const base = await origGetMessages2(req);
        if (req.id !== bunnySessionId2) return base;
        const shiftedPrefix =
          multiTurnPhase === 2
            ? Array.from({ length: 4 }, (_, i) => ({
                msgId: `msg-w0-shift-filler-${i}`,
                turnId: 'wake-shift-filler',
                role: 'user',
                msgContent: `shift filler ${i}`,
                timestamp: multiTurnTs - 1000 + i,
                toolCalls: [],
                attachments: [],
              }))
            : [];
        const multiMessages = [
          {
            // Intentionally omit `msgId` to verify window-independent fallback key!
            msgId: '',
            turnId: 'wake-multi-w0-1',
            role: 'assistant',
            msgContent: '多消息后台汇报第一段：MULTI-TURN-PART-1。',
            timestamp: multiTurnTs,
            toolCalls: [],
            attachments: [],
          },
          ...(multiTurnPhase === 2
            ? [
                {
                  msgId: '',
                  turnId: 'wake-multi-w0-1',
                  role: 'assistant',
                  msgContent: '多消息后台汇报终段：MULTI-TURN-PART-2。',
                  timestamp: multiTurnTs + 50,
                  toolCalls: [],
                  attachments: [],
                },
              ]
            : []),
        ];
        return {
          ...base,
          messages: [
            ...shiftedPrefix,
            ...(base.messages ?? []),
            ...multiMessages,
          ],
        };
      }) as typeof liveHost2.cliService.getMessages;

      // Interim sync BEFORE `wake-multi-w0-1` finishes (e.g. triggered by concurrent activity)
      await g1Server2.engine.handleRuntimeGlobalEvent({
        type: 'session.finish',
        payload: {
          sessionId: bunnySessionId2,
          agentName: 'bunny',
          status: 'finished',
        },
      });
      await g1Server2.engine.waitForIdle();
      assert.equal(
        g1Server2.engine
          .getSnapshot()
          .state.bunny.messages.filter((m) =>
            msgText(m).includes('MULTI-TURN-PART-1'),
          ).length,
        1,
        'Interim sync must project first message of an in-progress wake turn once',
      );

      // Now part 2 lands AND window indices shift by +4, followed by real `session.finish` for `wake-multi-w0-1` (twice)
      multiTurnPhase = 2;
      await g1Server2.engine.handleRuntimeGlobalEvent({
        type: 'session.finish',
        payload: {
          sessionId: bunnySessionId2,
          agentName: 'bunny',
          turnId: 'wake-multi-w0-1',
          status: 'finished',
        },
      });
      await g1Server2.engine.handleRuntimeGlobalEvent({
        type: 'session.finish',
        payload: {
          sessionId: bunnySessionId2,
          agentName: 'bunny',
          turnId: 'wake-multi-w0-1',
          status: 'finished',
        },
      });
      await g1Server2.engine.waitForIdle();
      const msgsAfterMultiTurn =
        g1Server2.engine.getSnapshot().state.bunny.messages;
      assert.equal(
        msgsAfterMultiTurn.filter((m) =>
          msgText(m).includes('MULTI-TURN-PART-1'),
        ).length,
        1,
        'Missing-msgId message must NEVER duplicate when sliding-window array index shifts',
      );
      assert.equal(
        msgsAfterMultiTurn.filter((m) =>
          msgText(m).includes('MULTI-TURN-PART-2'),
        ).length,
        1,
        'Second message of a multi-message wake turn must NEVER be swallowed by premature turnId blacklisting',
      );

      // Step 5b (#39): Projected Bunny background report must already be archived into Pure History
      // BEFORE manual turn-over (with entryKind='report') without waiting for turn-over.
      const preTurnOverReportHistory = (
        await rawHttpRequest({
          port: g1Server2.port,
          method: 'GET',
          path:
            '/v1/history/query?q=DELIVERABLE-W0-56&entryKind=report&taskId=' +
            encodeURIComponent(dispatchedSessionId),
          headers: authHeaders(g1Server2.ownerToken, g1Server2.port),
        })
      ).json<HistorySearchPage>();
      assert.equal(
        preTurnOverReportHistory.items.length,
        1,
        'Projected Bunny background report must be auto-archived immediately with entryKind=report and structured taskId',
      );
      assert.equal(
        preTurnOverReportHistory.items[0]?.taskId,
        dispatchedSessionId,
      );

      // Step 6: Turn over Bunny and verify BOTH previously projected reports AND any unprojected
      // background report pending at turn-over time flush into Pure History without internal XML.
      liveHost2.cliService.getMessages = (async (req) => {
        const base = await origGetMessages2(req);
        if (req.id !== bunnySessionId2) return base;
        return {
          ...base,
          messages: [
            ...(base.messages ?? []),
            {
              msgId: 'msg-w0-turnover-flush-1',
              turnId: 'wake-turnover-flush-w0-1',
              role: 'assistant',
              msgContent: '翻页前未回流汇报：TURNOVER-FLUSH-OK。',
              timestamp: Date.now(),
              toolCalls: [],
              attachments: [],
            },
          ],
        };
      }) as typeof liveHost2.cliService.getMessages;

      const prepRes = await rawHttpRequest({
        port: g1Server2.port,
        method: 'POST',
        path: '/v1/conversations/bunny/turn-over/prepare',
        headers: authHeaders(g1Server2.ownerToken, g1Server2.port),
      });
      assert.equal(prepRes.status, 200);
      const prep = prepRes.json<{ confirmationId: string }>();
      const turnOverRes = await rawHttpRequest({
        port: g1Server2.port,
        method: 'POST',
        path: '/v1/conversations/bunny/turn-over',
        headers: authHeaders(g1Server2.ownerToken, g1Server2.port),
        body: JSON.stringify({ confirmationId: prep.confirmationId }),
      });
      assert.equal(turnOverRes.status, 200);
      assert.equal(
        turnOverRes.json<{ status: string }>().status,
        'turned-over',
      );
      liveHost2.cliService.getMessages = origGetMessages2;

      const historyReport = (
        await rawHttpRequest({
          port: g1Server2.port,
          method: 'GET',
          path: '/v1/history/search?q=DELIVERABLE-W0-56',
          headers: authHeaders(g1Server2.ownerToken, g1Server2.port),
        })
      ).json<HistoryEntry[]>();
      assert.equal(
        historyReport.filter(
          (h) => h.role === 'assistant' && h.text.includes('DELIVERABLE-W0-56'),
        ).length,
        1,
        'Background report must appear exactly once in Pure History after turn-over (zero duplicates)',
      );
      const historyTurnoverFlush = (
        await rawHttpRequest({
          port: g1Server2.port,
          method: 'GET',
          path: '/v1/history/query?q=TURNOVER-FLUSH-OK&entryKind=report',
          headers: authHeaders(g1Server2.ownerToken, g1Server2.port),
        })
      ).json<HistorySearchPage>();
      assert.ok(
        historyTurnoverFlush.items.some(
          (h) =>
            h.role === 'assistant' &&
            h.entryKind === 'report' &&
            h.text.includes('TURNOVER-FLUSH-OK'),
        ),
        'Unprojected background report present at turn-over time must flush into Pure History preserving entryKind=report',
      );
      const historyInternalXml = (
        await rawHttpRequest({
          port: g1Server2.port,
          method: 'GET',
          path: '/v1/history/search?q=task-report',
          headers: authHeaders(g1Server2.ownerToken, g1Server2.port),
        })
      ).json<HistoryEntry[]>();
      assert.equal(
        historyInternalXml.length,
        0,
        'Pure History must never contain internal <task-report> content',
      );

      // Restart Core after turn-over -> previous segment's messages must NEVER resurrect into the fresh segment!
      await g1Server2.close();
      g1Server2 = undefined;
      g1Server3 = await startCoreServer({
        dataDir: g1Dir,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      await g1Server3.engine.waitForIdle();
      assert.equal(
        g1Server3.engine.getSnapshot().state.bunny.messages.length,
        0,
        'Restarting Core after turn-over must keep the new segment empty and never re-project archived reports',
      );
      pass(
        'U7 #669/#757 + Issue #56 end-to-end report reflow (once, SSE replay, silent turn, concurrency, restart dedupe, Pure History, MiniApp isolation)',
      );
    } finally {
      await sse1?.close().catch(() => undefined);
      await sse2?.close().catch(() => undefined);
      await g1Server1?.close().catch(() => undefined);
      await g1Server2?.close().catch(() => undefined);
      await g1Server3?.close().catch(() => undefined);
    }

    // =========================================================================
    // CHECK GROUP 2: Upstream #687 (`interruptTurn`) + Core Task Bugs (queued stop)
    // =========================================================================
    const g2Dir = path.join(runRoot, 'g2-interrupt-and-queued-stop');
    writeW0MockConfigYaml(g2Dir, mockLlm.baseUrl, mockLlm.apiKey);

    const runningTurnStarted = createDeferred();
    const runningTurnGate = createDeferred();
    mockLlm.setHandler(async (req) => {
      const fullText = flattenMessageText(req.messages);
      if (fullText.includes('LONG-RUNNING-INTERRUPT-TARGET')) {
        runningTurnStarted.resolve();
        return {
          text: 'should be aborted',
          waitBeforeFinish: runningTurnGate.promise,
        };
      }
      return { text: 'ok' };
    });

    const g2Server = await startCoreServer({
      dataDir: g2Dir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      const host = g2Server.engine.getLiveRuntimeHost();
      assert.ok(host, 'Live host must be active for Group 2');
      const bunnySessionId = g2Server.engine.getBunnyRuntimeSessionId();
      assert.ok(bunnySessionId, 'Bunny sessionId must exist for Group 2');
      const g2Space = await createBunnySpaceForVerify(host, {
        name: 'W0-G2-Space',
        goal: 'Test #687 interruptTurn and queued stopTask',
      });

      // 2A. Test #687 (`interruptTurn` wired to `turns.abort`) via REAL `boundAssignmentTools.stopAssignment`:
      // Before #687 fix, `v1-conversation-compat.ts` returned `{ status: 'not-running' }`, causing
      // `assignment_stop` on a running task to ALWAYS throw `ASSIGNMENT_NOT_RUNNING`!
      const boundTools = (
        host.host.apiHost as unknown as {
          boundAssignmentTools?: {
            stopAssignment?: (input: {
              callerSessionId: string;
              sessionId: string;
            }) => Promise<{ state?: string; assignment?: { state?: string } }>;
          };
        }
      ).boundAssignmentTools;
      assert.ok(
        boundTools?.stopAssignment,
        'Runtime apiHost must expose boundAssignmentTools.stopAssignment',
      );

      const runningAssigned = await createBunnyAssignmentForVerify(host, {
        callerSessionId: bunnySessionId,
        space: g2Space.id,
        title: 'Running Stop Target (#687)',
        content: 'LONG-RUNNING-INTERRUPT-TARGET',
        userWords: 'run until stopped',
        doneWhen: ['stopped cleanly'],
        agent: 'worker-lite',
      });
      await withTimeout(
        runningTurnStarted.promise,
        'running assignment turn to start for #687',
      );

      // Directly verify `turn-mismatch` branch of #687 `interruptTurn` with a stale turnId while running
      const runtimeConv = host.host.apiHost.runtimeConversation;
      assert.ok(
        runtimeConv?.ingress?.interruptTurn,
        'Runtime apiHost must expose runtimeConversation.ingress.interruptTurn',
      );
      const mismatchRes = await runtimeConv.ingress.interruptTurn({
        sessionId: runningAssigned.sessionId,
        turnId: 'stale-turn-id-w0-mismatch',
        reason: 'user_stop',
      });
      assert.equal(
        mismatchRes.status,
        'turn-mismatch',
        `interruptTurn with mismatched turnId while running must return turn-mismatch; got ${JSON.stringify(mismatchRes)}`,
      );

      const stopRes = await boundTools.stopAssignment({
        callerSessionId: bunnySessionId,
        sessionId: runningAssigned.sessionId,
      });
      const stoppedState = stopRes.assignment?.state ?? stopRes.state;
      assert.equal(
        stoppedState,
        'stopped',
        `assignment_stop on running task must abort via #687 interruptTurn and reach state=stopped; got ${JSON.stringify(stopRes)}`,
      );
      runningTurnGate.resolve();

      // Directly verify `not-running` branch on stopped/idle session AND `stopAssignment` rejection
      const notRunningRes = await runtimeConv.ingress.interruptTurn({
        sessionId: runningAssigned.sessionId,
        reason: 'user_stop',
      });
      assert.equal(
        notRunningRes.status,
        'not-running',
        `interruptTurn on already-stopped task must return not-running; got ${JSON.stringify(notRunningRes)}`,
      );
      const stopAssignment = boundTools.stopAssignment;
      assert.ok(stopAssignment, 'stopAssignment tool must be bound');
      await assert.rejects(
        () =>
          stopAssignment({
            callerSessionId: bunnySessionId,
            sessionId: runningAssigned.sessionId,
          }),
        (err: unknown) =>
          (err as { code?: string })?.code === 'ASSIGNMENT_NOT_RUNNING',
        'stopAssignment on idle/stopped task must reject with code=ASSIGNMENT_NOT_RUNNING',
      );

      // 2B. Test `stopTask` on a `queued` task calls `cancelBunnyAssignment` cleanly (NOT abortSession on unstarted turn)
      const cancelCalls: Array<{ sessionId: string; reason?: string }> = [];
      const abortCalls: string[] = [];
      const origCancel = host.cliService.cancelBunnyAssignment.bind(
        host.cliService,
      );
      const origAbort = host.cliService.abortSession.bind(host.cliService);

      host.cliService.cancelBunnyAssignment = (async (input) => {
        cancelCalls.push({ ...input });
        return {
          sessionId: input.sessionId,
          title: 'Queued Task',
          state: 'stopped',
          updatedAtMs: Date.now(),
          createdAtMs: Date.now(),
          pendingStart: false,
          completionState: 'cancelled',
        };
      }) as typeof host.cliService.cancelBunnyAssignment;
      host.cliService.abortSession = (async (req) => {
        abortCalls.push(req.id);
        return origAbort(req);
      }) as typeof host.cliService.abortSession;

      g2Server.engine.publishTask({
        id: 'queued-task-w0-1',
        title: 'Queued Task W0',
        label: '排队中',
        state: 'queued',
        updatedAt: new Date().toISOString(),
        sessionId: 'mvs_queued_w0_1',
        artifacts: [],
      });

      const stopQueuedRes = await rawHttpRequest({
        port: g2Server.port,
        method: 'POST',
        path: '/v1/tasks/queued-task-w0-1/stop',
        headers: authHeaders(g2Server.ownerToken, g2Server.port),
      });
      assert.equal(
        stopQueuedRes.status,
        204,
        'Stopping queued task must succeed with 204',
      );
      assert.equal(
        cancelCalls.length,
        1,
        'Stopping a queued task must invoke cancelBunnyAssignment',
      );
      assert.equal(cancelCalls[0]?.sessionId, 'mvs_queued_w0_1');
      assert.equal(
        abortCalls.length,
        0,
        'Stopping a queued task must NOT call abortSession on an unstarted session',
      );
      const stoppedQueuedTask = g2Server.engine
        .listTasks()
        .find((t) => t.id === 'queued-task-w0-1');
      assert.equal(stoppedQueuedTask?.state, 'stopped');

      // Also verify real `cancelBunnyAssignment` against a real assignment session created via `createBunnyAssignment`
      host.cliService.cancelBunnyAssignment = origCancel;
      host.cliService.abortSession = origAbort;

      const realAssigned = await createBunnyAssignmentForVerify(host, {
        callerSessionId: bunnySessionId,
        space: g2Space.id,
        title: 'Real Cancel Target',
        content: 'LONG-RUNNING-INTERRUPT-TARGET',
        userWords: 'stop me cleanly',
        doneWhen: ['cancelled'],
        agent: 'worker-lite',
      });
      const cancelledReal = await host.cliService.cancelBunnyAssignment({
        sessionId: realAssigned.sessionId,
        reason: 'User cancelled in W0 verify',
      });
      assert.equal(cancelledReal.completionState, 'cancelled');
      assert.equal(cancelledReal.pendingStart, false);

      pass(
        'U7 #687 interruptTurn (not-running/turn-mismatch/aborted) & queued stopTask cancelBunnyAssignment verified',
      );
    } finally {
      await g2Server.close().catch(() => undefined);
    }

    // =========================================================================
    // CHECK GROUP 3: Issue #45 Failure Semantics (Zero Production Fake Replies)
    // =========================================================================
    const g3Dir = path.join(runRoot, 'g3-no-fake-replies');
    const g3FixtureDir = path.join(runRoot, 'g3-fixtures');
    mkdirSync(g3FixtureDir, { recursive: true });
    const g3AttFile = path.join(g3FixtureDir, 'spec.txt');
    writeFileSync(g3AttFile, 'issue-45 attachment', 'utf8');
    const g3GrantedFolder = path.join(g3FixtureDir, 'workspace');
    mkdirSync(g3GrantedFolder, { recursive: true });

    const g3Server = await startCoreServer({
      dataDir: g3Dir,
      runtimeMode: 'auto',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      // Seed attachment, folder grant, and MiniApp draft BEFORE configuring any model
      const regAtt = (
        await rawHttpRequest({
          port: g3Server.port,
          method: 'POST',
          path: '/v1/attachments/register',
          headers: authHeaders(g3Server.ownerToken, g3Server.port),
          body: JSON.stringify({ source: 'picker', paths: [g3AttFile] }),
        })
      ).json<AttachmentRef[]>();
      assert.equal(regAtt.length, 1);

      const grantRes = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/folders/grants',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          folder: { id: 'g3-folder', kind: 'folder', name: 'G3 Workspace' },
          path: g3GrantedFolder,
          access: 'read',
        }),
      });
      assert.equal(grantRes.status, 200);

      // Seed a MiniApp draft so we prove pre-send rejection preserves the draft!
      g3Server.engine.miniAppGateway.restoreDraft(
        'draft-preserve-app',
        '未发送前必须保留草稿',
      );

      // 3A. No model configured -> Bunny & MiniApp MUST reject pre-send with 503 MODEL_NOT_CONFIGURED (ZERO fake final!)
      const noModelBunny = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          requestId: 'req-45-retryable-bunny',
          deliveryMode: 'send',
          text: '无模型时不得伪造回复',
          attachments: regAtt,
          folders: [{ id: 'g3-folder', kind: 'folder', name: 'G3 Workspace' }],
        }),
      });
      assert.equal(noModelBunny.status, 503);
      assert.equal(
        noModelBunny.json<{ error?: { code?: string } }>().error?.code,
        'MODEL_NOT_CONFIGURED',
      );

      const noModelMiniApp = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/miniapp%3Adraft-preserve-app/messages',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          requestId: 'req-45-retryable-app',
          deliveryMode: 'send',
          text: 'MiniApp 无模型时不得伪造回复',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(noModelMiniApp.status, 503);
      assert.equal(
        noModelMiniApp.json<{ error?: { code?: string } }>().error?.code,
        'MODEL_NOT_CONFIGURED',
      );
      assert.equal(
        g3Server.engine.getSnapshot().state.bunny.messages.length,
        0,
        'Pre-send rejection must not write any user or fake final message to Bunny',
      );
      assert.equal(
        g3Server.engine.miniAppGateway.getDraft('draft-preserve-app'),
        '未发送前必须保留草稿',
        'Pre-send rejection must preserve MiniApp draft',
      );

      // 3B. Fix provider config via native CliAccountService -> retry SAME requestId with attachment & folder
      // succeeds ONCE, and duplicate replay of the admitted requestId does NOT re-execute!
      const configRes = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/cli/account/providers',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          name: 'W0 Mock Local Provider',
          protocol: 'openai-completions',
          baseUrl: mockLlm.baseUrl,
          apiKey: mockLlm.apiKey,
          models: [{ id: 'w0-bunny-model' }],
          enabled: true,
        }),
      });
      assert.equal(configRes.status, 200, configRes.body);
      const createdProvider = configRes.json<{ id: string }>();
      assert.ok(createdProvider.id);
      const selectModelRes = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/cli/account/models/select',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          conversationId: 'bunny',
          selection: {
            providerId: createdProvider.id,
            modelId: 'w0-bunny-model',
          },
        }),
      });
      assert.equal(selectModelRes.status, 200, selectModelRes.body);

      const liveHost3 = g3Server.engine.getLiveRuntimeHost();
      assert.ok(
        liveHost3,
        'Configuring provider in auto mode must activate live runtime',
      );
      const origSendMessage3 = liveHost3.cliService.sendMessage.bind(
        liveHost3.cliService,
      );

      let g3SendCount = 0;
      let g3Mode:
        | 'ok'
        | 'quota-error'
        | 'empty-done'
        | 'truncated'
        | 'truncated-after-agent-message'
        | 'xml-only-chunks'
        | 'empty-with-task'
        | 'empty-with-card' = 'ok';

      liveHost3.cliService.sendMessage = (async () => {
        g3SendCount += 1;
        if (g3Mode === 'quota-error') {
          return {
            ok: true as const,
            source: (async function* () {
              yield {
                dataJson: JSON.stringify({
                  type: 'agent_message',
                  agent_message: {
                    role: 'assistant',
                    content: 'Quota exceeded (429)',
                    finish_reason: 'error',
                  },
                }),
              };
            })(),
          };
        }
        if (
          g3Mode === 'empty-done' ||
          g3Mode === 'empty-with-task' ||
          g3Mode === 'empty-with-card'
        ) {
          return {
            ok: true as const,
            source: (async function* () {
              yield { dataJson: '[DONE]' };
            })(),
          };
        }
        if (g3Mode === 'truncated') {
          return {
            ok: true as const,
            source: (async function* () {
              yield {
                dataJson: JSON.stringify({
                  type: 'agent_message_chunk',
                  agent_message_chunk: {
                    role: 'assistant',
                    content: '半截内容...',
                  },
                }),
              };
              // Stream ends unexpectedly WITHOUT [DONE] and WITHOUT final agent_message
            })(),
          };
        }
        if (g3Mode === 'truncated-after-agent-message') {
          return {
            ok: true as const,
            source: (async function* () {
              yield {
                dataJson: JSON.stringify({
                  type: 'agent_message',
                  agent_message: {
                    msg_id: 'msg-mid-drop-1',
                    role: 'assistant',
                    content: '中间态消息（随后断流）',
                  },
                }),
              };
              // Stream drops before [DONE]
            })(),
          };
        }
        if (g3Mode === 'xml-only-chunks') {
          return {
            ok: true as const,
            source: (async function* () {
              yield {
                dataJson: JSON.stringify({
                  type: 'agent_message_chunk',
                  agent_message_chunk: {
                    msg_id: 'msg-xml-only-1',
                    role: 'assistant',
                    content: '<task-report>',
                  },
                }),
              };
              yield {
                dataJson: JSON.stringify({
                  type: 'agent_message_chunk',
                  agent_message_chunk: {
                    msg_id: 'msg-xml-only-1',
                    role: 'assistant',
                    content: 'STREAM_INTERNAL_SECRET</task-report>',
                  },
                }),
              };
              yield {
                dataJson: JSON.stringify({
                  type: 'agent_message',
                  agent_message: {
                    msg_id: 'msg-xml-only-1',
                    role: 'assistant',
                    content:
                      '<task-report>STREAM_INTERNAL_SECRET</task-report>',
                  },
                }),
              };
              yield { dataJson: '[DONE]' };
            })(),
          };
        }
        return {
          ok: true as const,
          source: (async function* () {
            yield {
              dataJson: JSON.stringify({
                type: 'agent_message',
                agent_message: {
                  role: 'assistant',
                  content: '真实配置后回复 OK。',
                },
              }),
            };
            yield { dataJson: '[DONE]' };
          })(),
        };
      }) as typeof liveHost3.cliService.sendMessage;

      const retryBunny = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          requestId: 'req-45-retryable-bunny',
          deliveryMode: 'send',
          text: '无模型时不得伪造回复',
          attachments: regAtt,
          folders: [{ id: 'g3-folder', kind: 'folder', name: 'G3 Workspace' }],
        }),
      });
      assert.equal(
        retryBunny.status,
        200,
        'Retry with same requestId after fixing config must succeed',
      );
      await g3Server.engine.waitForIdle();
      assert.equal(g3SendCount, 1);

      // Replay admitted requestId -> MUST deduplicate and NOT execute a second time!
      const replayAdmitted = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          requestId: 'req-45-retryable-bunny',
          deliveryMode: 'send',
          text: '无模型时不得伪造回复',
          attachments: regAtt,
          folders: [{ id: 'g3-folder', kind: 'folder', name: 'G3 Workspace' }],
        }),
      });
      assert.equal(replayAdmitted.status, 200);
      await g3Server.engine.waitForIdle();
      assert.equal(
        g3SendCount,
        1,
        'Admitted requestId replay must never execute twice',
      );

      // 3C. Enqueue a pending message behind an active upstream turn and pause the native queue
      // via `stopCurrent` so `req-45-queue-keep` sits durably pending in upstream SQLite, then verify
      // quota-error, empty-done, and truncated streams NEVER write fake final, NEVER write
      // "已收到你的请求。", and NEVER silently consume the preserved native queue!
      const g3HoldTurnStarted = createDeferred();
      const g3HoldTurnGate = createDeferred();
      mockLlm.setHandler(async (req) => {
        const fullText = flattenMessageText(req.messages);
        if (fullText.includes('G3-HOLD-FOR-QUEUE-PAUSE')) {
          g3HoldTurnStarted.resolve();
          return { text: 'held', waitBeforeFinish: g3HoldTurnGate.promise };
        }
        return { text: 'ok' };
      });
      const syntheticSendMessage3 = liveHost3.cliService.sendMessage;
      liveHost3.cliService.sendMessage = origSendMessage3;

      const holdSend = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          requestId: 'req-45-hold-turn',
          deliveryMode: 'send',
          text: 'G3-HOLD-FOR-QUEUE-PAUSE',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(holdSend.status, 200);
      await withTimeout(
        g3HoldTurnStarted.promise,
        'hold turn to start before enqueueing',
      );

      const enqHold = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          requestId: 'req-45-queue-keep',
          deliveryMode: 'enqueue',
          text: '队列中不应被静默消费的消息',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(enqHold.status, 200);

      const stopHold = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/stop',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
      });
      assert.equal(stopHold.status, 204);
      g3HoldTurnGate.resolve();
      await g3Server.engine.waitForIdle();
      await waitUntil(async () => {
        const q = (
          await rawHttpRequest({
            port: g3Server.port,
            method: 'GET',
            path: '/v1/conversations/bunny/queue',
            headers: authHeaders(g3Server.ownerToken, g3Server.port),
          })
        ).json<ConversationQueue>();
        return q.messages.length === 1;
      }, 'native queue preserves pending item after stopping active turn');
      liveHost3.cliService.sendMessage = syntheticSendMessage3;

      const g3Sse = await connectSse({
        port: g3Server.port,
        token: g3Server.ownerToken,
        afterCursor: g3Server.engine.getSnapshot().cursor,
      });
      try {
        for (const failureCase of [
          {
            mode: 'quota-error' as const,
            reqId: 'req-45-quota',
            target: 'bunny',
          },
          {
            mode: 'empty-done' as const,
            reqId: 'req-45-empty',
            target: 'bunny',
          },
          {
            mode: 'truncated' as const,
            reqId: 'req-45-trunc',
            target: 'bunny',
          },
          {
            mode: 'truncated-after-agent-message' as const,
            reqId: 'req-45-trunc-am',
            target: 'bunny',
          },
          {
            mode: 'xml-only-chunks' as const,
            reqId: 'req-45-xml-only',
            target: 'bunny',
          },
          {
            mode: 'quota-error' as const,
            reqId: 'req-45-app-quota',
            target: 'miniapp%3Adraft-preserve-app',
          },
          {
            mode: 'empty-done' as const,
            reqId: 'req-45-app-empty',
            target: 'miniapp%3Adraft-preserve-app',
          },
          {
            mode: 'truncated' as const,
            reqId: 'req-45-app-trunc',
            target: 'miniapp%3Adraft-preserve-app',
          },
        ]) {
          g3Mode = failureCase.mode;
          const sseStartIdx = g3Sse.events.length;
          const finalsBefore =
            failureCase.target === 'bunny'
              ? g3Server.engine
                  .getSnapshot()
                  .state.bunny.messages.filter(
                    (m) => m.kind === 'assistant' && m.phase === 'final',
                  ).length
              : (
                  g3Server.engine.getSnapshot().state.details[
                    'draft-preserve-app'
                  ]?.messages ?? []
                ).filter((m) => m.kind === 'assistant' && m.phase === 'final')
                  .length;

          const sendFail = await rawHttpRequest({
            port: g3Server.port,
            method: 'POST',
            path: `/v1/conversations/${failureCase.target}/messages`,
            headers: authHeaders(g3Server.ownerToken, g3Server.port),
            body: JSON.stringify({
              requestId: failureCase.reqId,
              deliveryMode: 'send',
              text: `trigger ${failureCase.mode}`,
              attachments: [],
              folders: [],
            }),
          });
          assert.equal(sendFail.status, 200);
          await g3Server.engine.waitForIdle();

          const msgsAfter =
            failureCase.target === 'bunny'
              ? g3Server.engine.getSnapshot().state.bunny.messages
              : (g3Server.engine.getSnapshot().state.details[
                  'draft-preserve-app'
                ]?.messages ?? []);
          const statusAfter =
            failureCase.target === 'bunny'
              ? g3Server.engine.getSnapshot().state.bunny.status
              : g3Server.engine.getSnapshot().state.details[
                  'draft-preserve-app'
                ]?.status;
          const finalsAfter = msgsAfter.filter(
            (m) => m.kind === 'assistant' && m.phase === 'final',
          ).length;

          assert.equal(
            finalsAfter,
            finalsBefore,
            `${failureCase.target}/${failureCase.mode} must NEVER fabricate an assistant final message`,
          );
          assert.equal(
            statusAfter?.state,
            'failed',
            `${failureCase.target}/${failureCase.mode} must end in status=failed`,
          );
          assert.ok(
            !msgsAfter.some((m) => msgText(m).includes('已收到你的请求。')),
            `${failureCase.target}/${failureCase.mode} must never synthesize placeholder text`,
          );

          if (
            failureCase.mode === 'truncated' &&
            failureCase.target === 'bunny'
          ) {
            await waitUntil(
              () =>
                g3Sse.events
                  .slice(sseStartIdx)
                  .some(
                    (ev) =>
                      ev.type === 'message.upsert' &&
                      ev.message.kind === 'notice' &&
                      msgText(ev.message).includes('响应流意外中断'),
                  ),
              'SSE replacement notice after truncated delta',
            );
            const caseEvents = g3Sse.events.slice(sseStartIdx);
            const deltaEv = caseEvents.find(
              (ev) =>
                ev.type === 'message.delta' && ev.text.includes('半截内容'),
            );
            const noticeEv = caseEvents.find(
              (ev) =>
                ev.type === 'message.upsert' &&
                ev.message.kind === 'notice' &&
                msgText(ev.message).includes('响应流意外中断'),
            );
            assert.ok(deltaEv && deltaEv.type === 'message.delta');
            assert.equal(
              deltaEv.cursor,
              undefined,
              'WP-D: Live ephemeral message.delta must omit cursor',
            );
            assert.ok(noticeEv && noticeEv.type === 'message.upsert');
            assert.match(
              noticeEv.cursor,
              /^ev-[A-Za-z0-9]+-\d+$/u,
              'WP-D: Durable terminal message.upsert must carry epoch cursor',
            );
            assert.equal(
              noticeEv.message.id,
              deltaEv.messageId,
              'Truncated turn after message.delta must replace streaming bubble under the same messageId',
            );
          }

          if (failureCase.mode === 'xml-only-chunks') {
            await waitUntil(
              () =>
                g3Sse.events
                  .slice(sseStartIdx)
                  .some(
                    (ev) =>
                      ev.type === 'message.upsert' &&
                      ev.message.kind === 'notice' &&
                      msgText(ev.message).includes('模型未返回任何可见结果'),
                  ),
              'SSE error notice for xml-only-chunks',
            );
            const caseEvents = g3Sse.events.slice(sseStartIdx);
            assert.ok(
              !caseEvents.some(
                (ev) =>
                  ev.type === 'message.delta' &&
                  ev.text.includes('STREAM_INTERNAL_SECRET'),
              ),
              'Internal XML chunks must NEVER leak via message.delta SSE events',
            );
          }
        }
      } finally {
        await g3Sse.close().catch(() => undefined);
      }

      // Verify a late silent `session.finish` NEVER clobbers Bunny `failed` status back to `idle`!
      const g3BunnySessionId = g3Server.engine.getBunnyRuntimeSessionId();
      assert.ok(g3BunnySessionId);
      assert.equal(
        g3Server.engine.getSnapshot().state.bunny.status.state,
        'failed',
      );
      await g3Server.engine.handleRuntimeGlobalEvent({
        type: 'session.finish',
        payload: {
          sessionId: g3BunnySessionId,
          agentName: 'bunny',
          turnId: 'late-silent-turn-w0',
          silent: true,
          status: 'finished',
        },
      });
      await g3Server.engine.waitForIdle();
      assert.equal(
        g3Server.engine.getSnapshot().state.bunny.status.state,
        'failed',
        'Silent/no-op session.finish must NOT clobber Bunny failed status back to idle',
      );

      const queueAfterFailures = (
        await rawHttpRequest({
          port: g3Server.port,
          method: 'GET',
          path: '/v1/conversations/bunny/queue',
          headers: authHeaders(g3Server.ownerToken, g3Server.port),
        })
      ).json<ConversationQueue>();
      assert.equal(
        queueAfterFailures.messages.length,
        1,
        'Failed / unknown turns must never silently consume queued messages',
      );

      // 3D. Real background task vs real pending card during empty stream -> actual status (NO fake final!)
      g3Mode = 'empty-with-task';
      const origListAssignments3 =
        liveHost3.cliService.listBunnyAssignmentStatuses.bind(
          liveHost3.cliService,
        );
      liveHost3.cliService.listBunnyAssignmentStatuses = (async () => [
        {
          sessionId: 'real-open-bg-task',
          title: 'Open BG Task',
          state: 'running' as const,
          updatedAtMs: Date.now(),
          createdAtMs: Date.now(),
          pendingStart: false,
        },
      ]) as typeof liveHost3.cliService.listBunnyAssignmentStatuses;
      await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          requestId: 'req-45-bg-status',
          deliveryMode: 'send',
          text: 'check background status',
          attachments: [],
          folders: [],
        }),
      });
      await g3Server.engine.waitForIdle();
      liveHost3.cliService.listBunnyAssignmentStatuses = origListAssignments3;
      assert.equal(
        g3Server.engine.getSnapshot().state.bunny.status.state,
        'background',
        'Empty stream with real running background task must report status=background without fake final',
      );

      g3Mode = 'empty-with-card';
      g3Server.engine.publishCard({
        id: 'perm-card-w0-45',
        at: new Date().toISOString(),
        kind: 'permission',
        source: { kind: 'bunny' },
        requester: 'Bunny',
        target: 'bash',
        action: 'bash',
        state: 'pending',
      });
      await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          requestId: 'req-45-wait-status',
          deliveryMode: 'send',
          text: 'check waiting card status',
          attachments: [],
          folders: [],
        }),
      });
      await g3Server.engine.waitForIdle();
      assert.equal(
        g3Server.engine.getSnapshot().state.bunny.status.state,
        'waiting',
        'Empty stream with real pending permission card must report status=waiting without fake final',
      );

      // Verify a truncated stream (`!sawDone`) is NOT masked as `waiting` by a pre-existing unrelated card!
      g3Mode = 'truncated';
      await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({
          requestId: 'req-45-trunc-with-old-card',
          deliveryMode: 'send',
          text: 'truncated stream with pre-existing pending card',
          attachments: [],
          folders: [],
        }),
      });
      await g3Server.engine.waitForIdle();
      assert.equal(
        g3Server.engine.getSnapshot().state.bunny.status.state,
        'failed',
        'Truncated stream (!sawDone) must report failed even when an older unrelated pending card exists',
      );

      // Clear queue before testing offline explicit opt-in & Pure History cleanliness
      const g3PrepRes = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/turn-over/prepare',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
      });
      assert.equal(g3PrepRes.status, 200);
      const g3Prep = g3PrepRes.json<{ confirmationId: string }>();
      const g3ConfirmRes = await rawHttpRequest({
        port: g3Server.port,
        method: 'POST',
        path: '/v1/conversations/bunny/turn-over',
        headers: authHeaders(g3Server.ownerToken, g3Server.port),
        body: JSON.stringify({ confirmationId: g3Prep.confirmationId }),
      });
      assert.equal(g3ConfirmRes.status, 200);
      const fakeHistory = g3Server.engine.searchHistory('已收到你的请求');
      assert.equal(
        fakeHistory.length,
        0,
        'Pure History must contain zero fake placeholder replies',
      );

      // 3E. Explicit test-only offline opt-in still works cleanly
      const g3OfflineDir = path.join(runRoot, 'g3-offline-optin');
      const g3Offline = await startCoreServer({
        dataDir: g3OfflineDir,
        runtimeMode: 'offline',
        writeIpcFile: false,
      });
      try {
        const offRes = await rawHttpRequest({
          port: g3Offline.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g3Offline.ownerToken, g3Offline.port),
          body: JSON.stringify({
            requestId: 'req-45-offline-optin',
            deliveryMode: 'send',
            text: 'offline fixture check',
            attachments: [],
            folders: [],
          }),
        });
        assert.equal(offRes.status, 200);
        await g3Offline.engine.waitForIdle();
        assert.ok(
          g3Offline.engine
            .getSnapshot()
            .state.bunny.messages.some(
              (m) => m.kind === 'assistant' && m.phase === 'final',
            ),
          'Explicit runtimeMode=offline test fixture must still produce deterministic reply',
        );
      } finally {
        await g3Offline.close().catch(() => undefined);
      }

      pass(
        'Issue #45 failure semantics (pre-send rejection, draft preservation, retry/dedupe, quota/empty/truncated errors, queue safety, real background status, offline test opt-in)',
      );
    } finally {
      await g3Server.close().catch(() => undefined);
    }

    // =========================================================================
    // CHECK GROUP 4: Issue #28 Native Assignment + `task` Baseline Verification
    // =========================================================================
    const g4Dir = path.join(runRoot, 'g4-native-assignment-task-baseline');
    writeW0MockConfigYaml(g4Dir, mockLlm.baseUrl, mockLlm.apiKey);

    let g4SpaceId = '';
    let normalTaskSessionId = '';
    let normalReworkDispatched = false;
    let normalBunnyWakes = 0;
    let customSupervisorSessionId = '';
    let customSupervisorToolsSeen: readonly string[] = [];
    let customSupervisorTaskBlockedError = '';
    let supervisorSessionId = '';
    let supervisorBunnyWakes = 0;
    let supervisorToolsSeen: readonly string[] = [];
    let supervisorSystemPrompt = '';
    let supervisorModelSeen = '';
    const childModelsSeen = new Map<string, string>();
    const childTaskIds: Record<string, string> = {};
    const childSessionIds: Record<string, string> = {};
    const worker1Gate = createDeferred();
    const worker1Started = createDeferred();
    let worker1Round = 0;
    let worker1Round1Finished = false;
    let worker1Round2Finished = false;
    let steerDispatched = false;
    let activateDispatched = false;
    let steeredAppendObserved = false;
    let activatedAppendObserved = false;

    mockLlm.setHandler(async (req) => {
      const fullText = flattenMessageText(req.messages);
      const role = lastRole(req.messages);
      const isBunny = req.toolNames.includes('send_to_user');

      if (isBunny) {
        const latestUser = lastUserMessageText(req.messages);
        const lastToolText =
          role === 'tool' ? JSON.stringify(req.messages.at(-1) ?? {}) : '';
        if (role === 'tool' && lastToolText.includes('delivered')) {
          return { text: 'Delivered.' };
        }

        // Count EVERY Bunny `<task-report>` wake referencing either tracked assignment session
        // unconditionally (independent of final deliverable text) so premature wakes are caught.
        if (role !== 'tool' && latestUser.includes('<task-report')) {
          if (supervisorSessionId && latestUser.includes(supervisorSessionId)) {
            supervisorBunnyWakes += 1;
          }
          if (normalTaskSessionId && latestUser.includes(normalTaskSessionId)) {
            normalBunnyWakes += 1;
          }
        }

        // Handle Custom Supervisor Gap Probe report
        if (latestUser.includes('CUSTOM-SUPERVISOR-GAP-RECORDED')) {
          if (role !== 'tool') {
            const targetId =
              customSupervisorSessionId ||
              /mvs_[a-zA-Z0-9]+/u.exec(latestUser)?.[0] ||
              '';
            return {
              toolCalls: [
                {
                  name: 'assignment_summary',
                  arguments: {
                    items: [
                      {
                        session_id: targetId,
                        summary:
                          '已记录自定义 Agent 缺乏 task 授权的 83d6ef8 基线差距。',
                      },
                    ],
                  },
                },
                {
                  name: 'send_to_user',
                  arguments: {
                    content:
                      '自定义 Supervisor 能力边界已记录：CUSTOM-SUPERVISOR-GAP-RECORDED。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          return { text: 'Done.' };
        }

        // Dispatch Custom Supervisor Gap Probe (non-builtin custom agent `w0-supervisor`)
        if (latestUser.includes('RUN-G4-CUSTOM-SUPERVISOR')) {
          if (role !== 'tool') {
            return {
              toolCalls: [
                {
                  name: 'assignment_create',
                  arguments: {
                    title: 'G4自定义监督对照',
                    content:
                      '探测自定义 Agent 是否具备原生 task 委派权限 CUSTOM-SUPERVISOR-PROBE。',
                    user_words: 'RUN-G4-CUSTOM-SUPERVISOR',
                    done_when: ['如实汇报原生 task 可用性'],
                    agent_name: 'w0-supervisor',
                    ...(g4SpaceId ? { space: g4SpaceId } : {}),
                  },
                },
              ],
            };
          }
          const toolOut = fullText.slice(fullText.lastIndexOf('[tool]'));
          const id = /mvs_[a-zA-Z0-9]+/u.exec(toolOut)?.[0];
          if (id) customSupervisorSessionId = id;
          return {
            toolCalls: [
              {
                name: 'send_to_user',
                arguments: {
                  content: '已派自定义 Supervisor 探测任务。',
                  end_turn: true,
                },
              },
            ],
          };
        }

        // Handle Supervisor Assignment final report
        if (latestUser.includes('SUPERVISOR-ALL-DONE')) {
          if (role !== 'tool') {
            const targetId =
              supervisorSessionId ||
              /mvs_[a-zA-Z0-9]+/u.exec(latestUser)?.[0] ||
              '';
            return {
              toolCalls: [
                {
                  name: 'assignment_summary',
                  arguments: {
                    items: [
                      {
                        session_id: targetId,
                        summary: 'Supervisor 全链路协作验收通过。',
                      },
                    ],
                  },
                },
                {
                  name: 'send_to_user',
                  arguments: {
                    content:
                      'Supervisor 协作任务全部完成：SUPERVISOR-ALL-DONE。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          return { text: 'Done.' };
        }

        // Dispatch Native Builtin `mavis` Supervisor Assignment (authoritative builtin interactive agent; NO nested assignment_create)
        if (latestUser.includes('RUN-G4-SUPERVISOR')) {
          if (role !== 'tool') {
            return {
              toolCalls: [
                {
                  name: 'assignment_create',
                  arguments: {
                    title: 'G4监督任务',
                    content:
                      '执行 Supervisor 内部子任务协作 SUPERVISOR-TASK-WORK。',
                    user_words: 'RUN-G4-SUPERVISOR',
                    done_when: ['完成所有子任务整合与返工验证'],
                    agent_name: 'mavis',
                    ...(g4SpaceId ? { space: g4SpaceId } : {}),
                  },
                },
              ],
            };
          }
          const toolOut = fullText.slice(fullText.lastIndexOf('[tool]'));
          const id = /mvs_[a-zA-Z0-9]+/u.exec(toolOut)?.[0];
          if (id) supervisorSessionId = id;
          return {
            toolCalls: [
              {
                name: 'send_to_user',
                arguments: {
                  content: '已派 Supervisor 协作任务。',
                  end_turn: true,
                },
              },
            ],
          };
        }

        // Handle normal Assignment report + rework cycle
        if (latestUser.includes('NORMAL-R2-FINAL')) {
          if (role !== 'tool') {
            const targetId =
              normalTaskSessionId ||
              /mvs_[a-zA-Z0-9]+/u.exec(latestUser)?.[0] ||
              '';
            return {
              toolCalls: [
                {
                  name: 'assignment_summary',
                  arguments: {
                    items: [
                      {
                        session_id: targetId,
                        summary: '返工验证通过 NORMAL-R2-FINAL。',
                      },
                    ],
                  },
                },
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '普通任务返工已完成：NORMAL-R2-FINAL。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          return { text: 'Done.' };
        }

        if (latestUser.includes('NORMAL-R1-DRAFT') && !normalReworkDispatched) {
          if (role !== 'tool') {
            normalReworkDispatched = true;
            const targetId =
              normalTaskSessionId ||
              /mvs_[a-zA-Z0-9]+/u.exec(latestUser)?.[0] ||
              '';
            return {
              toolCalls: [
                {
                  name: 'assignment_send',
                  arguments: {
                    session_id: targetId,
                    content: '请补充返工标记 NORMAL-R2-FINAL。',
                    reason: 'rework',
                  },
                },
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '初稿需补充细节，已发回返工。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          return { text: 'Done.' };
        }

        // Handle post-restart continuation on normal Assignment (`continuable`)
        if (latestUser.includes('POST-RESTART-CONTINUED-OK')) {
          if (role !== 'tool') {
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: {
                    content:
                      '重启后续派任务已完成：POST-RESTART-CONTINUED-OK。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          return { text: 'Done.' };
        }

        if (latestUser.includes('POST-RESTART-CONTINUE')) {
          if (role !== 'tool') {
            return {
              toolCalls: [
                {
                  name: 'assignment_send',
                  arguments: {
                    session_id: normalTaskSessionId,
                    content: '重启后续派：请输出 POST-RESTART-CONTINUED-OK。',
                    reason: 'rework',
                  },
                },
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '已向重启前的普通任务续派后续指令。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          return { text: 'Done.' };
        }

        // Dispatch normal Assignment
        if (latestUser.includes('RUN-G4-NORMAL')) {
          if (role !== 'tool') {
            return {
              toolCalls: [
                {
                  name: 'assignment_create',
                  arguments: {
                    title: 'G4普通任务',
                    content: '执行普通基线任务 NORMAL-TASK-WORK。',
                    user_words: 'RUN-G4-NORMAL',
                    done_when: ['输出完整验收结果'],
                    agent_name: 'worker-lite',
                    ...(g4SpaceId ? { space: g4SpaceId } : {}),
                  },
                },
              ],
            };
          }
          const toolOut = fullText.slice(fullText.lastIndexOf('[tool]'));
          const id = /mvs_[a-zA-Z0-9]+/u.exec(toolOut)?.[0];
          if (id) normalTaskSessionId = id;
          return {
            toolCalls: [
              {
                name: 'send_to_user',
                arguments: { content: '已派普通对照任务。', end_turn: true },
              },
            ],
          };
        }

        return {
          toolCalls: [
            {
              name: 'send_to_user',
              arguments: { content: 'ok', end_turn: true },
            },
          ],
        };
      }

      // Custom Supervisor Gap Probe turns (proves `83d6ef8` isAuthoritativeMainProfile blocks `task` on custom agents)
      if (fullText.includes('CUSTOM-SUPERVISOR-PROBE')) {
        customSupervisorToolsSeen = req.toolNames;
        if (role !== 'tool') {
          return {
            toolCalls: [
              {
                name: 'task',
                arguments: {
                  description: 'probe',
                  prompt: 'probe',
                  agent_name: 'worker-lite',
                },
              },
            ],
          };
        }
        const toolOut = fullText.slice(fullText.lastIndexOf('[tool]'));
        customSupervisorTaskBlockedError = toolOut;
        return {
          text: '自定义 Agent 无法调用原生 task：CUSTOM-SUPERVISOR-GAP-RECORDED。',
        };
      }

      // Native Builtin `mavis` Supervisor turns
      if (fullText.includes('SUPERVISOR-TASK-WORK')) {
        supervisorToolsSeen = req.toolNames;
        supervisorModelSeen = req.model;
        supervisorSystemPrompt = req.messages
          .filter((m) => m.role === 'system' || m.role === 'developer')
          .map((m) =>
            typeof m.content === 'string'
              ? m.content
              : JSON.stringify(m.content ?? ''),
          )
          .join('\n');
        // Extract child `task_id` & `session_id` strictly by explicit `tool_call_id` (not positional order!)
        const callIdToSlot: Record<
          string,
          'planner' | 'worker1' | 'worker2' | 'verifier'
        > = {
          call_g4_planner: 'planner',
          call_g4_worker1: 'worker1',
          call_g4_worker2: 'worker2',
          call_g4_verifier: 'verifier',
        };
        for (const msg of req.messages) {
          if (msg.role !== 'tool') continue;
          const callId =
            typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
          const slot = callIdToSlot[callId];
          if (!slot) continue;
          const contentText =
            typeof msg.content === 'string'
              ? msg.content
              : JSON.stringify(msg.content ?? '');
          const match = /task_id="([^"]+)"[^>]*session_id="([^"]+)"/u.exec(
            contentText,
          );
          if (match?.[1] && match[2]) {
            childTaskIds[slot] = match[1];
            childSessionIds[slot] = match[2];
          }
        }

        if (fullText.includes('mode="steered"')) {
          steeredAppendObserved = true;
        }
        if (fullText.includes('mode="activated"')) {
          activatedAppendObserved = true;
        }

        // Turn 1, Step 1: Spawn planner + 2 workers + verifier using native `task` tool
        // (mix foreground + background so we exercise both `<task_result>` and `<task_background>`
        // without triggering upstream's 3-deliveries/60s burst throttle on 4 staggered fast mocks).
        if (!fullText.includes('<task_background') && !steerDispatched) {
          return {
            toolCalls: [
              {
                id: 'call_g4_planner',
                name: 'task',
                arguments: {
                  description: 'G4规划子任务',
                  prompt: 'CHILD-PLANNER-WORK: 输出计划 PLAN-OK。',
                  agent_name: 'planner',
                  run_in_background: false,
                },
              },
              {
                id: 'call_g4_worker1',
                name: 'task',
                arguments: {
                  description: 'G4施工子任务1',
                  prompt: 'CHILD-WORKER-1-WORK: 执行施工1。',
                  agent_name: 'worker-lite',
                  run_in_background: true,
                },
              },
              {
                id: 'call_g4_worker2',
                name: 'task',
                arguments: {
                  description: 'G4施工子任务2',
                  prompt: 'CHILD-WORKER-2-WORK: 执行施工2。',
                  agent_name: 'worker-lite',
                  run_in_background: false,
                },
              },
              {
                id: 'call_g4_verifier',
                name: 'task',
                arguments: {
                  description: 'G4验收子任务',
                  prompt: 'CHILD-VERIFIER-WORK: 核验结果 VERIFY-OK。',
                  agent_name: 'verifier',
                  run_in_background: false,
                },
              },
            ],
          };
        }

        // Turn 1, Step 2: Immediately after spawning 4 children, test `task_append` steered while worker1 is still running!
        if (!steerDispatched && childTaskIds.worker1) {
          steerDispatched = true;
          await worker1Started.promise;
          return {
            toolCalls: [
              {
                name: 'task_append',
                arguments: {
                  task_id: childTaskIds.worker1,
                  content: 'STEER-WORKER-1: 运行中插话补充条件。',
                },
              },
            ],
          };
        }

        // Turn 1, Step 3: Release worker1 after steered append returns; Supervisor ends Turn 1 while children still run
        // (proving reportGate does NOT wake Bunny prematurely while background children are active!)
        if (steerDispatched && !worker1Round1Finished) {
          worker1Gate.resolve();
          return {
            text: '已启动全部子任务并完成插话，等待所有子任务完成后汇总。',
          };
        }

        // Delivery Turn (after Round 1 children finish): test `task_append` activated on idle child!
        if (
          worker1Round1Finished &&
          !activateDispatched &&
          childTaskIds.worker1
        ) {
          activateDispatched = true;
          return {
            toolCalls: [
              {
                name: 'task_append',
                arguments: {
                  task_id: childTaskIds.worker1,
                  content: 'ACTIVATE-WORKER-1: 闲置返工续派。',
                },
              },
            ],
          };
        }

        // End Turn 2 right after activated append returns while rework child runs
        // (again proving reportGate holds back until activated rework finishes!)
        if (activateDispatched && !worker1Round2Finished) {
          return { text: '已向闲置子任务发起返工续派，等待返工完成。' };
        }

        // Final Delivery Turn (after activated rework round finishes): Supervisor produces final consolidated answer -> wakes Bunny ONCE!
        if (worker1Round2Finished) {
          return {
            text: '所有子任务均已由 Supervisor 汇总通过：SUPERVISOR-ALL-DONE。',
          };
        }

        return { text: '继续等待子任务完成。' };
      }

      // Normal worker turns (Round 1 + Rework Round 2 + Post-Restart Continuation)
      if (fullText.includes('NORMAL-TASK-WORK')) {
        const latestWorkerUser = lastUserMessageText(req.messages);
        if (latestWorkerUser.includes('POST-RESTART-CONTINUED-OK')) {
          return { text: '重启后续派完成：POST-RESTART-CONTINUED-OK。' };
        }
        if (latestWorkerUser.includes('请补充返工标记')) {
          return { text: '返工完成：NORMAL-R2-FINAL。' };
        }
        return { text: '初稿完成：NORMAL-R1-DRAFT。' };
      }

      // Child turns inside Supervisor Assignment
      if (fullText.includes('CHILD-PLANNER-WORK')) {
        childModelsSeen.set('planner', req.model);
        return { text: 'PLAN-OK: 方案已就绪。' };
      }
      if (fullText.includes('CHILD-WORKER-1-WORK')) {
        childModelsSeen.set('worker1', req.model);
        worker1Round += 1;
        if (worker1Round === 1) {
          worker1Started.resolve();
          await worker1Gate.promise;
          worker1Round1Finished = true;
          return { text: 'WORKER1-ROUND1-DONE' };
        }
        // Notice: steered append joins Round 1 as a second LLM call inside the SAME turn if steered arrived!
        if (!activateDispatched) {
          worker1Round1Finished = true;
          return { text: 'WORKER1-ROUND1-MERGED-STEER-DONE' };
        }
        worker1Round2Finished = true;
        return { text: 'WORKER1-ROUND2-REWORK-DONE' };
      }
      if (fullText.includes('CHILD-WORKER-2-WORK')) {
        childModelsSeen.set('worker2', req.model);
        return { text: 'WORKER2-DONE' };
      }
      if (fullText.includes('CHILD-VERIFIER-WORK')) {
        childModelsSeen.set('verifier', req.model);
        return { text: 'VERIFY-OK' };
      }

      return { text: 'child ok' };
    });

    let g4Server1: RunningCoreServer | undefined = await startCoreServer({
      dataDir: g4Dir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    let g4Server2: RunningCoreServer | undefined;
    try {
      // Configure distinct 4-tier models so Planner model != Supervisor model != Worker model!
      const setModelsRes = await rawHttpRequest({
        port: g4Server1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(g4Server1.ownerToken, g4Server1.port),
        body: JSON.stringify({
          kind: 'models',
          roles: {
            bunny: {
              providerId: 'custom_provider:w0-mock',
              modelId: 'w0-bunny-model',
            },
            planner: {
              providerId: 'custom_provider:w0-mock',
              modelId: 'w0-planner-model',
            },
            worker: {
              providerId: 'custom_provider:w0-mock',
              modelId: 'w0-worker-model',
            },
            detail: { inheritWorker: true },
          },
        }),
      });
      assert.equal(setModelsRes.status, 200);

      const g4Host1 = g4Server1.engine.getLiveRuntimeHost();
      assert.ok(g4Host1);
      const g4Space = await createBunnySpaceForVerify(g4Host1, {
        name: 'W0-G4-Space',
        goal: 'Issue #28 baseline verification',
      });
      g4SpaceId = g4Space.id;

      // Register custom Supervisor agent canonically (distinct model, full native tools, NO nested assignment_create)
      await upsertCanonicalLocalAgent(
        { dataDir: g4Dir, host: g4Host1.host },
        {
          name: 'w0-supervisor',
          displayName: 'W0 Supervisor',
          description:
            'Baseline verification supervisor using native task tool.',
          model: 'custom_provider:w0-mock/w0-supervisor-model',
          mcpServers: [],
          systemPrompt:
            'Coordinate child subagents with task / task_append / task_output.',
        },
      );

      // 4A. Normal Assignment + Rework Control
      await rawHttpRequest({
        port: g4Server1.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g4Server1.ownerToken, g4Server1.port),
        body: JSON.stringify({
          requestId: 'req-g4-normal',
          deliveryMode: 'send',
          text: 'RUN-G4-NORMAL',
          attachments: [],
          folders: [],
        }),
      });
      await waitUntil(
        () =>
          g4Server1?.engine
            .getSnapshot()
            .state.bunny.messages.some((m) =>
              msgText(m).includes('NORMAL-R2-FINAL'),
            ) ?? false,
        'normal assignment + rework cycle to complete and report back to Bunny',
        25_000,
      );
      assert.equal(
        normalBunnyWakes,
        2,
        'Normal Assignment + 1 rework must wake Bunny exactly 2 times',
      );
      const normalBunnyWakesPreRestart = normalBunnyWakes;

      // 4B. Native Builtin `mavis` Supervisor Assignment spawning planner + 2 workers + verifier + task_append steered/activated
      // (Runs on g4Server1 as report delivery #3 so we stay within upstream report.service.ts's 3-reports/60s rate limit.)
      await rawHttpRequest({
        port: g4Server1.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g4Server1.ownerToken, g4Server1.port),
        body: JSON.stringify({
          requestId: 'req-g4-supervisor',
          deliveryMode: 'send',
          text: 'RUN-G4-SUPERVISOR',
          attachments: [],
          folders: [],
        }),
      });
      await waitUntil(
        () =>
          g4Server1?.engine
            .getSnapshot()
            .state.bunny.messages.some((m) =>
              msgText(m).includes('SUPERVISOR-ALL-DONE'),
            ) ?? false,
        'native mavis supervisor assignment with planner/workers/verifier + task_append to report back to Bunny',
        35_000,
      );
      await g4Server1.engine.waitForIdle();

      assert.equal(
        supervisorBunnyWakes,
        1,
        `Supervisor Assignment must wake Bunny exactly once after all children finish (no premature wake); got ${supervisorBunnyWakes}`,
      );
      assert.ok(
        !supervisorToolsSeen.includes('assignment_create') &&
          !/\btools\.assignment_create\b|\basync\s+function\s+assignment_create\b/u.test(
            supervisorSystemPrompt,
          ),
        'Supervisor task session must NOT have nested assignment_create unlocked',
      );
      assert.ok(
        supervisorToolsSeen.includes('task') &&
          supervisorToolsSeen.includes('task_append'),
        `Native builtin mavis Supervisor task session must expose native task and task_append tools; direct=${JSON.stringify(supervisorToolsSeen)}`,
      );
      assert.ok(
        steeredAppendObserved && activatedAppendObserved,
        `Expected both steered (${steeredAppendObserved}) and activated (${activatedAppendObserved}) task_append modes`,
      );

      // 4C. Frozen Model & MCP Binding Evidence (verify Planner was NOT overridden by Supervisor/parent model!)
      assert.equal(
        childModelsSeen.get('planner'),
        'w0-planner-model',
        `Planner must execute on its own w0-planner-model, NOT overridden by parent supervisor model; saw ${childModelsSeen.get('planner')}`,
      );
      assert.equal(
        childModelsSeen.get('worker1'),
        'w0-worker-model',
        `Worker-lite child must execute on w0-worker-model; saw ${childModelsSeen.get('worker1')}`,
      );
      assert.ok(
        childSessionIds.planner &&
          childSessionIds.worker1 &&
          childSessionIds.worker2 &&
          childSessionIds.verifier,
        `All 4 Supervisor child sessions must be mapped by explicit tool_call_id; got ${JSON.stringify(childSessionIds)}`,
      );
      assert.equal(
        new Set([
          childSessionIds.planner,
          childSessionIds.worker1,
          childSessionIds.worker2,
          childSessionIds.verifier,
        ]).size,
        4,
        `All 4 Supervisor child sessions must be distinct; got ${JSON.stringify(childSessionIds)}`,
      );
      assert.equal(
        new Set([
          childTaskIds.planner,
          childTaskIds.worker1,
          childTaskIds.worker2,
          childTaskIds.verifier,
        ]).size,
        4,
        `All 4 Supervisor child task IDs must be distinct; got ${JSON.stringify(childTaskIds)}`,
      );
      const plannerFrozen = readFrozenAgentDef(g4Dir, childSessionIds.planner);
      assert.equal(plannerFrozen?.model?.modelId, 'w0-planner-model');
      assert.deepEqual(plannerFrozen?.capabilities?.mcpServers, [
        FROZEN_MCP_SERVERS_NONE,
      ]);
      for (const denied of PLANNER_DISALLOWED_TOOLS) {
        assert.ok(
          plannerFrozen?.capabilities?.disallowedTools?.includes(denied),
          `Planner frozen definition must disallow ${denied}`,
        );
      }

      // 4D. getSessionTree & getMessages coverage of hidden, archived, heterogeneous-model child sessions
      assert.ok(supervisorSessionId, 'Supervisor sessionId must be captured');
      const treeBeforeArchive = await g4Host1.cliService.getSessionTree({
        name: 'mavis',
        includeHidden: true,
        includeArchived: true,
        limit: 100,
      });
      const supervisorNodeBefore = (treeBeforeArchive.sessions ?? []).find(
        (entry) => entry.session.sessionId === supervisorSessionId,
      );
      assert.ok(
        supervisorNodeBefore,
        `getSessionTree(name='mavis', includeHidden=true) must locate supervisor session ${supervisorSessionId}`,
      );
      const childTreeIds = (supervisorNodeBefore.childSessions ?? []).map(
        (c) => c.sessionId,
      );
      assert.ok(
        childTreeIds.length >= 4,
        `getSessionTree must list all 4 child sessions (planner, 2 workers, verifier); got ${childTreeIds.length}`,
      );
      for (const slot of [
        'planner',
        'worker1',
        'worker2',
        'verifier',
      ] as const) {
        const slotSessionId = childSessionIds[slot];
        assert.ok(
          slotSessionId !== undefined && childTreeIds.includes(slotSessionId),
          `getSessionTree must contain mapped ${slot} session ${slotSessionId}`,
        );
      }
      const archivedChildId = childSessionIds.worker2;
      assert.ok(archivedChildId, 'worker2 child session must exist');
      await g4Host1.cliService.archiveSession({ id: archivedChildId });
      const treeAfterArchive = await g4Host1.cliService.getSessionTree({
        name: 'mavis',
        includeHidden: true,
        includeArchived: true,
        limit: 100,
      });
      const supervisorNodeAfterArchive = (treeAfterArchive.sessions ?? []).find(
        (entry) => entry.session.sessionId === supervisorSessionId,
      );
      assert.ok(
        (supervisorNodeAfterArchive?.childSessions ?? []).some(
          (c) => c.sessionId === archivedChildId,
        ),
        'getSessionTree(includeHidden=true, includeArchived=true) must still include archived child session',
      );
      const archivedChildMsgs = await g4Host1.cliService.getMessages({
        id: archivedChildId,
        limit: 50,
      });
      assert.ok(
        (archivedChildMsgs.messages?.length ?? 0) > 0,
        'Trusted Core getMessages must read archived child session messages',
      );

      // 4E. Cross-restart 3-state recovery check (queryable / continuable / restart-only)
      await g4Server1.close();
      g4Server1 = undefined;

      g4Server2 = await startCoreServer({
        dataDir: g4Dir,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      const g4Host2 = g4Server2.engine.getLiveRuntimeHost();
      assert.ok(g4Host2);
      const statusesAfterRestart =
        await g4Host2.cliService.listBunnyAssignmentStatuses('bunny', 50);
      assert.ok(
        statusesAfterRestart.some((s) => s.sessionId === normalTaskSessionId),
        'Restarted Core must still query normal Assignment status (queryable)',
      );
      assert.ok(
        statusesAfterRestart.some((s) => s.sessionId === supervisorSessionId),
        'Restarted Core must still query supervisor Assignment status (queryable)',
      );
      const treeAfterRestart = await g4Host2.cliService.getSessionTree({
        name: 'mavis',
        includeHidden: true,
        includeArchived: true,
        limit: 100,
      });
      const supervisorNodeAfterRestart = (treeAfterRestart.sessions ?? []).find(
        (entry) => entry.session.sessionId === supervisorSessionId,
      );
      const childTreeIdsAfterRestart = (
        supervisorNodeAfterRestart?.childSessions ?? []
      ).map((c) => c.sessionId);
      assert.ok(
        childTreeIdsAfterRestart.length >= 4,
        `getSessionTree must remain queryable across Core restart with all 4 children (including archived); got ${childTreeIdsAfterRestart.length}`,
      );
      for (const slot of [
        'planner',
        'worker1',
        'worker2',
        'verifier',
      ] as const) {
        const slotSessionId = childSessionIds[slot];
        assert.ok(
          slotSessionId !== undefined &&
            childTreeIdsAfterRestart.includes(slotSessionId),
          `Post-restart getSessionTree must still contain mapped ${slot} session ${slotSessionId}`,
        );
      }
      const archivedChildMsgsAfterRestart =
        await g4Host2.cliService.getMessages({
          id: archivedChildId,
          limit: 50,
        });
      assert.ok(
        (archivedChildMsgsAfterRestart.messages?.length ?? 0) > 0,
        'Restarted Core getMessages must still read archived child session messages',
      );
      // Verify `continuable`: idle/completed Assignment from before restart can still receive `assignment_send`!
      const continueAfterRestartRes = await rawHttpRequest({
        port: g4Server2.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g4Server2.ownerToken, g4Server2.port),
        body: JSON.stringify({
          requestId: 'req-g4-post-restart-continue',
          deliveryMode: 'send',
          text: 'POST-RESTART-CONTINUE',
          attachments: [],
          folders: [],
        }),
      });
      assert.equal(continueAfterRestartRes.status, 200);
      await waitUntil(
        () =>
          g4Server2?.engine
            .getSnapshot()
            .state.bunny.messages.some((m) =>
              msgText(m).includes('POST-RESTART-CONTINUED-OK'),
            ) ?? false,
        'post-restart assignment_send continuation to complete and report back to Bunny',
        25_000,
      );
      await g4Server2.engine.waitForIdle();

      // 4F. Custom Supervisor Gap Probe (empirical proof of 83d6ef8 `isAuthoritativeMainProfile` boundary;
      // executed on g4Server2 to keep each host instance within upstream's 3-reports/60s window).
      await rawHttpRequest({
        port: g4Server2.port,
        method: 'POST',
        path: '/v1/conversations/bunny/messages',
        headers: authHeaders(g4Server2.ownerToken, g4Server2.port),
        body: JSON.stringify({
          requestId: 'req-g4-custom-supervisor',
          deliveryMode: 'send',
          text: 'RUN-G4-CUSTOM-SUPERVISOR',
          attachments: [],
          folders: [],
        }),
      });
      await waitUntil(
        () =>
          g4Server2?.engine
            .getSnapshot()
            .state.bunny.messages.some((m) =>
              msgText(m).includes('CUSTOM-SUPERVISOR-GAP-RECORDED'),
            ) ?? false,
        'custom supervisor gap probe to report back to Bunny',
        25_000,
      );
      await g4Server2.engine.waitForIdle();
      assert.ok(
        !customSupervisorToolsSeen.includes('task') &&
          !customSupervisorToolsSeen.includes('assignment_create'),
        'Custom Agent (trustedBuiltin=false) must NOT expose task or nested assignment_create on unmodified 83d6ef8',
      );
      assert.ok(
        customSupervisorTaskBlockedError.includes('not found'),
        `Expected Custom Agent task call to fail closed on 83d6ef8; got: ${customSupervisorTaskBlockedError}`,
      );

      const normalBunnyWakesPostRestart =
        normalBunnyWakes - normalBunnyWakesPreRestart;
      assert.equal(
        normalBunnyWakesPostRestart,
        1,
        `Post-restart assignment_send continuation must wake Bunny exactly once; got ${normalBunnyWakesPostRestart}`,
      );

      console.log(
        '  [INFO] Issue #28 Baseline Matrix:',
        JSON.stringify({
          normalBunnyWakesPreRestart,
          normalBunnyWakesPostRestart,
          supervisorBunnyWakes,
          supervisorModelSeen,
          childModels: Object.fromEntries(childModelsSeen),
          steeredAppendObserved,
          activatedAppendObserved,
          childTreeCountBeforeArchive: childTreeIds.length,
          childTreeCountAfterRestart: childTreeIdsAfterRestart.length,
          nestedAssignmentUnlocked:
            supervisorToolsSeen.includes('assignment_create'),
          customAgentDelegationGap: {
            agentName: 'w0-supervisor',
            taskToolExposed: customSupervisorToolsSeen.includes('task'),
            reason:
              'upstream 83d6ef8 local-turn-tool-authority.ts isAuthoritativeMainProfile requires trustedBuiltin=true (mavis or coordinator)',
          },
          recoveryCategories: {
            verifiedOffline: {
              queryable: [
                'getSessionTree (post-restart)',
                'getMessages on archived child (post-restart)',
                'listBunnyAssignmentStatuses (post-restart)',
              ],
              continuable: [
                'assignment_send on completed/idle task (verified post-restart)',
              ],
            },
            untested: [
              'active-turn crash/restart interruption (ROUND_INTERRUPTED_BY_RESTART)',
            ],
          },
        }),
      );
      pass(
        'Issue #28 native Assignment + task baseline (normal + rework, supervisor + 4 children, task_append steered/activated, Planner model/MCP isolation, getSessionTree/getMessages, restart queryability)',
      );
    } finally {
      await g4Server1?.close().catch(() => undefined);
      await g4Server2?.close().catch(() => undefined);
    }

    // Final ~/.minimax untouched check (root entries, key config files, and agents/plugins subdirectories)
    const homeMinimaxAfter = snapshotHomeMinimaxState(homeMinimaxDir);
    assert.deepEqual(
      homeMinimaxAfter,
      homeMinimaxBefore,
      '~/.minimax root entries, key config files, and agents/plugins entries must remain completely untouched by W0 reliability verification',
    );
    const beforeAgents = new Set(
      homeMinimaxBefore.subdirs.agents?.entries ?? [],
    );
    const addedAgents = (homeMinimaxAfter.subdirs.agents?.entries ?? []).filter(
      (name) => !beforeAgents.has(name),
    );
    assert.equal(
      addedAgents.length,
      0,
      `~/.minimax/agents must have zero newly added entries; found ${JSON.stringify(addedAgents)}`,
    );
    pass(
      'Zero-touch ~/.minimax root/config/agents/plugins & isolated dataDir verified',
    );

    console.log(
      `\n[tiny-bunny] W0 Assignment Reliability verification PASSED (${checks.length} check groups).`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await mockLlm.close().catch(() => undefined);
    // Only recursively delete our own `runRoot` created via `mkdtempSync`; NEVER recursively
    // delete `baseRoot` so any external or shared parent directory is always safe.
    try {
      rmSync(runRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 80,
      });
    } catch {
      // best-effort cleanup of runRoot
    }
    if (!baseRootExistedBefore) {
      try {
        rmdirSync(baseRoot);
      } catch {
        // non-recursive: only removes baseRoot when completely empty
      }
    }
    for (const [key, value] of savedHostEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

runW0ReliabilityVerify()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error(
      '[tiny-bunny] W0 Assignment Reliability verification FAILED:',
      error,
    );
    process.exit(1);
  });
