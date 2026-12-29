import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

import type { ChatMessage } from '@tiny-bunny/shared-contract';

import {
  DELEGATION_TOOL_NAMES,
  type FourTierModelConfig,
  FROZEN_MCP_SERVERS_NONE,
  formatPlannerHandoffPrompt,
  formatSupervisorCollaborationPrompt,
  NATIVE_BUILTIN_ROLE_NAMES,
  PLANNER_DISALLOWED_TOOLS,
  PLANNER_READONLY_TOOLS,
  renderCapabilityCatalog,
  resolveDynamicMcpDispatchPlan,
  resolveRoleModelBinding,
  resolveSupervisorModelSpec,
  resolveVerifierModelSpec,
  SUPERVISOR_NATIVE_DELEGATION_TOOLS,
  TASK_CONTROL_TOOL_NAMES,
  TINY_BUNNY_ROLE_AGENT_NAMES,
  TINY_BUNNY_ROLE_CAPABILITIES,
  VERIFIER_DISALLOWED_TOOLS,
  WORKER_DISALLOWED_TOOLS,
} from './agents/index.js';
import {
  enforceZeroTelemetryEnvironment,
  resolveIsolatedDataDir,
} from './data-dir.js';
import { type RunningCoreServer, startCoreServer } from './server/index.js';

function msgText(message: ChatMessage): string {
  return 'text' in message ? message.text : '';
}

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
  readonly timeoutMs?: number;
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
    const timeoutMs = options.timeoutMs ?? 25_000;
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
    req.setTimeout(timeoutMs, () => {
      req.destroy(
        new Error(
          `HTTP request ${options.method} ${options.path} timed out after ${timeoutMs}ms`,
        ),
      );
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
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

let activeFatalErrorCheck: (() => void) | undefined;

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 25_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    activeFatalErrorCheck?.();
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  activeFatalErrorCheck?.();
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  description: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        poll = setInterval(() => {
          try {
            activeFatalErrorCheck?.();
          } catch (err) {
            reject(err);
          }
        }, 50);
        timer = setTimeout(() => {
          try {
            activeFatalErrorCheck?.();
          } catch (err) {
            reject(err);
            return;
          }
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for: ${description}`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (poll) clearInterval(poll);
  }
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

interface MockToolCallSpec {
  readonly id?: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

interface MockLlmTurnPlan {
  readonly text?: string;
  readonly toolCalls?: readonly MockToolCallSpec[];
  readonly waitBeforeFinish?: Promise<void>;
}

interface RecordedLlmRequest {
  readonly seq: number;
  readonly model: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly toolNames: readonly string[];
  readonly toolsSerialized: string;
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
  throwIfFatal(): void;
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

function findToolMessageByCallId(
  messages: readonly Record<string, unknown>[],
  callId: string,
): string | undefined {
  for (const msg of messages) {
    if (msg.role === 'tool' && msg.tool_call_id === callId) {
      return typeof msg.content === 'string'
        ? msg.content
        : JSON.stringify(msg.content ?? '');
    }
  }
  return undefined;
}

async function startMockOpenAiServer(): Promise<MockOpenAiServer> {
  const apiKey = 'sk-w2-roles-collab-mock-key-001';
  const requests: RecordedLlmRequest[] = [];
  let seq = 0;
  let fatalError: unknown;
  let activeHandler: (
    req: RecordedLlmRequest,
    signal: AbortSignal,
  ) => Promise<MockLlmTurnPlan> | MockLlmTurnPlan = () => ({ text: 'ok' });

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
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
              { id: 'w2-bunny-model' },
              { id: 'w2-planner-reasoner' },
              { id: 'w2-worker-cheap' },
              { id: 'w2-verifier-model' },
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
          toolsSerialized: JSON.stringify(toolList),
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

        const id = `chatcmpl-w2-${record.seq}`;
        const created = Math.floor(Date.now() / 1000);
        const streamRequested = parsed.stream !== false;

        if (!streamRequested) {
          const toolCallsPayload = plan.toolCalls?.map((tc, index) => ({
            id: tc.id ?? `call_w2_${record.seq}_${index}`,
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
            usage: {
              prompt_tokens: 20,
              completion_tokens: 10,
              total_tokens: 30,
            },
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
              id: tc.id ?? `call_w2_${record.seq}_${index}`,
              type: 'function',
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments),
              },
            })),
          });
          writeChunk({}, 'tool_calls');
        } else {
          writeChunk({ role: 'assistant', content: plan.text ?? '' }, 'stop');
        }

        res.write(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model: record.model,
            choices: [],
            usage: {
              prompt_tokens: 20,
              completion_tokens: 10,
              total_tokens: 30,
            },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      } catch (err) {
        if (fatalError === undefined) fatalError = err;
        if (!res.headersSent) {
          res.writeHead(500, {
            'Content-Type': 'application/json; charset=utf-8',
          });
          res.end(
            JSON.stringify({
              error: {
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          );
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
    })();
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
    throwIfFatal() {
      if (fatalError !== undefined) {
        const err = fatalError;
        fatalError = undefined;
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const require = createRequire(import.meta.url);

interface FrozenAgentDef {
  readonly exactOwnerName?: string;
  readonly model?: {
    readonly providerId?: string;
    readonly modelId?: string;
    readonly thinking?: { readonly effort?: string };
  };
  readonly capabilities?: {
    readonly tools?: readonly string[];
    readonly disallowedTools?: readonly string[];
    readonly mcpServers?: readonly string[];
  };
}

function readFrozenAgentDef(
  dataDir: string,
  sessionId: string,
): FrozenAgentDef | undefined {
  const dbPath = path.join(dataDir, 'v2', 'sqlite', 'runtime-state.sqlite');
  if (!existsSync(dbPath)) return undefined;
  const BetterSqlite3 = require('better-sqlite3') as new (
    filename: string,
    options?: { readonly readonly?: boolean; readonly fileMustExist?: boolean },
  ) => {
    prepare(sql: string): {
      get(...args: unknown[]): { definition_json?: string } | undefined;
    };
    close(): void;
  };
  const db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare(
        'SELECT definition_json FROM local_runtime_session_agent_definitions WHERE session_id = ?',
      )
      .get(sessionId);
    if (!row?.definition_json) return undefined;
    return JSON.parse(row.definition_json) as FrozenAgentDef;
  } finally {
    db.close();
  }
}

async function createBunnyWorklineViaHost(
  server: RunningCoreServer,
  name: string,
  goal: string,
): Promise<string> {
  const host = server.engine.getLiveRuntimeHost();
  const callerSessionId = server.engine.getBunnyRuntimeSessionId();
  assert.ok(
    host && callerSessionId,
    'Live runtime host and Bunny main session must exist',
  );
  const bound = (
    host.host.apiHost as unknown as {
      boundAssignmentTools?: {
        createWorkline?: (input: {
          callerSessionId: string;
          name: string;
          goal?: string;
        }) => Promise<{ space: { id: string; name: string } }>;
      };
    }
  ).boundAssignmentTools;
  assert.ok(
    bound?.createWorkline,
    'Runtime apiHost must expose boundAssignmentTools.createWorkline',
  );
  const res = await bound.createWorkline({ callerSessionId, name, goal });
  return res.space.id;
}

function writeW2MockConfigYaml(
  dataDir: string,
  baseUrl: string,
  apiKey: string,
  defaultModel = 'custom_provider:w2-mock/w2-bunny-model',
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
      '  w2-mock:',
      '    enabled: true',
      '    name: W2 Mock OpenAI',
      '    api: openai-completions',
      '    options:',
      `      baseURL: ${baseUrl}`,
      `      apiKey: ${apiKey}`,
      '      authMode: api-key',
      '    models:',
      '      w2-bunny-model:',
      '        name: W2 Bunny Low-Cost Coordinator',
      '      w2-planner-reasoner:',
      '        name: W2 Planner Strong Reasoner',
      '        reasoning: true',
      '        thinking:',
      '          effortOptions:',
      '            - low',
      '            - medium',
      '            - high',
      '      w2-worker-cheap:',
      '        name: W2 Cheap Worker Model',
      '      w2-verifier-model:',
      '        name: W2 Dedicated Verifier Model',
      '        reasoning: true',
      '        thinking:',
      '          effortOptions:',
      '            - low',
      '            - medium',
      '            - high',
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

const MAX_SNAPSHOT_HASH_BYTES = 4 * 1024 * 1024;

interface RecursiveTreeEntry {
  readonly relPath: string;
  readonly kind: 'file' | 'dir' | 'symlink' | 'other';
  readonly size: number;
  readonly mtimeMs?: number;
  readonly sha256?: string;
}

interface HomeMinimaxSnapshot {
  readonly exists: boolean;
  readonly rootEntries: readonly string[];
  readonly files: Record<
    string,
    {
      readonly exists: boolean;
      readonly size: number;
      readonly mtimeMs?: number;
      readonly sha256?: string;
    }
  >;
  readonly subdirs: Record<
    string,
    {
      readonly exists: boolean;
      readonly entries: readonly RecursiveTreeEntry[];
    }
  >;
}

function trySha256File(filePath: string, size: number): string | undefined {
  if (size > MAX_SNAPSHOT_HASH_BYTES) return undefined;
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return undefined;
  }
}

function snapshotTreeNoFollow(
  rootDir: string,
  prefix = '',
): RecursiveTreeEntry[] {
  const entries: RecursiveTreeEntry[] = [];
  let names: string[];
  try {
    names = readdirSync(rootDir).sort();
  } catch {
    return entries;
  }
  for (const name of names) {
    const fullPath = path.join(rootDir, name);
    const relPath = prefix ? `${prefix}/${name}` : name;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      entries.push({
        relPath,
        kind: 'symlink',
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    } else if (st.isDirectory()) {
      entries.push({ relPath, kind: 'dir', size: 0 });
      entries.push(...snapshotTreeNoFollow(fullPath, relPath));
    } else if (st.isFile()) {
      const digest = trySha256File(fullPath, st.size);
      entries.push({
        relPath,
        kind: 'file',
        size: st.size,
        ...(digest ? { sha256: digest } : { mtimeMs: st.mtimeMs }),
      });
    } else {
      entries.push({ relPath, kind: 'other', size: st.size });
    }
  }
  return entries;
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
      const st = lstatSync(target);
      const digest = st.isFile() ? trySha256File(target, st.size) : undefined;
      files[name] = {
        exists: true,
        size: st.size,
        ...(digest ? { sha256: digest } : { mtimeMs: st.mtimeMs }),
      };
    } else {
      files[name] = { exists: false, size: 0 };
    }
  }
  const subdirs: HomeMinimaxSnapshot['subdirs'] = {};
  for (const dirName of ['agents', 'plugins']) {
    const target = path.join(homeMinimaxDir, dirName);
    if (exists && existsSync(target) && lstatSync(target).isDirectory()) {
      subdirs[dirName] = {
        exists: true,
        entries: snapshotTreeNoFollow(target),
      };
    } else {
      subdirs[dirName] = { exists: false, entries: [] };
    }
  }
  return { exists, rootEntries, files, subdirs };
}

export async function runW2RolesCollabVerify(): Promise<void> {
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
    `w2-roles-collab-${Date.now()}`,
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
  activeFatalErrorCheck = () => mockLlm.throwIfFatal();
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

  try {
    console.log(
      `[tiny-bunny] Running W2-W4 Roles, Planning Handoff & Multi-Session Collaboration verification in ${runRoot}`,
    );

    // =========================================================================
    // CHECK GROUP 1 (#30): Role Capability Matrix, Model Routing & Stale Provider Safety
    // =========================================================================
    {
      // 1A. Pure policy & model binding checks (no fake swarm roles, supervisor inherits cheap worker NEVER planner)
      assert.ok(
        TINY_BUNNY_ROLE_CAPABILITIES.every(
          (desc) =>
            !desc.agentName.startsWith('swarm-') && !desc.canManageAssignments,
        ),
        'Role capability matrix must never include swarm-* roles or grant assignment_* management to non-Bunny roles',
      );
      const supervisorDesc = TINY_BUNNY_ROLE_CAPABILITIES.find(
        (d) => d.role === 'supervisor',
      );
      assert.equal(
        supervisorDesc?.agentName,
        NATIVE_BUILTIN_ROLE_NAMES.supervisor,
      );
      assert.equal(supervisorDesc?.origin, 'builtin');
      assert.equal(supervisorDesc?.canDelegateTask, true);
      assert.deepEqual(SUPERVISOR_NATIVE_DELEGATION_TOOLS, [
        ...DELEGATION_TOOL_NAMES,
        ...TASK_CONTROL_TOOL_NAMES,
      ]);

      const verifierDesc = TINY_BUNNY_ROLE_CAPABILITIES.find(
        (d) => d.role === 'verifier',
      );
      assert.equal(verifierDesc?.agentName, NATIVE_BUILTIN_ROLE_NAMES.verifier);
      assert.equal(verifierDesc?.origin, 'builtin');
      assert.equal(verifierDesc?.readOnly, true);
      assert.equal(verifierDesc?.canDelegateTask, false);

      const fourTier: FourTierModelConfig = {
        bunny: { model: 'custom_provider:w2-mock/w2-bunny-model' },
        planner: {
          model: 'custom_provider:w2-mock/w2-planner-reasoner',
          effort: 'high',
        },
        worker: { model: 'custom_provider:w2-mock/w2-worker-cheap' },
        verifier: {
          model: 'custom_provider:w2-mock/w2-verifier-model',
          effort: 'low',
        },
      };

      // Supervisor defaults to cheap worker model, NEVER expensive planner!
      const resolvedSupDefault = resolveSupervisorModelSpec(fourTier);
      assert.equal(
        resolvedSupDefault?.model,
        'custom_provider:w2-mock/w2-worker-cheap',
      );
      assert.notEqual(resolvedSupDefault?.model, fourTier.planner?.model);

      const resolvedVerifier = resolveVerifierModelSpec(fourTier);
      assert.equal(
        resolvedVerifier?.model,
        'custom_provider:w2-mock/w2-verifier-model',
      );
      assert.equal(resolvedVerifier?.effort, 'low');
      assert.equal(
        resolveVerifierModelSpec({
          planner: fourTier.planner,
          worker: fourTier.worker,
        }),
        undefined,
        'Unconfigured verifier must not silently inherit expensive planner model',
      );

      // Provider switch: old provider removed from single active model catalog -> staleModelKey surfaced, NEVER escalates to Planner!
      const afterProviderSwitchCatalog = new Set<string>([
        'custom_provider:w2-mock/w2-bunny-model',
        'custom_provider:w2-mock/w2-planner-reasoner',
      ]);
      const staleWorker = resolveRoleModelBinding({
        role: 'worker-lite',
        models: {
          bunny: fourTier.bunny,
          planner: fourTier.planner,
          worker: { model: 'removed-provider/old-worker' },
        },
        availableModels: afterProviderSwitchCatalog,
        fallbackModel: fourTier.bunny,
      });
      assert.equal(staleWorker.status, 'fallback');
      assert.equal(staleWorker.staleModelKey, 'removed-provider/old-worker');
      assert.equal(
        staleWorker.effectiveModel?.model,
        'custom_provider:w2-mock/w2-bunny-model',
      );

      // When ONLY dedicated Planner model remains in catalog, non-planner role MUST report `unavailable` (NEVER silently escalate cost to Planner!)
      const onlyPlannerCatalog = new Set<string>([
        'custom_provider:w2-mock/w2-planner-reasoner',
      ]);
      const staleSupervisorNoEscalation = resolveRoleModelBinding({
        role: 'supervisor',
        models: {
          bunny: fourTier.bunny,
          planner: fourTier.planner,
          worker: { model: 'removed-provider/old-worker' },
        },
        availableModels: onlyPlannerCatalog,
        fallbackModel: fourTier.planner,
      });
      assert.equal(
        staleSupervisorNoEscalation.status,
        'unavailable',
        'Unavailable supervisor model must NEVER silently escalate to dedicated Planner model',
      );
      assert.equal(
        staleSupervisorNoEscalation.staleModelKey,
        'removed-provider/old-worker',
      );

      // Non-planner roles MUST NOT inherit or fall back to dedicated Planner model via fallbackModel either!
      for (const nonPlannerRole of [
        'worker',
        'explore',
        'verifier',
        'bunny',
        'supervisor',
        'worker-lite',
      ] as const) {
        const blockedEscalation = resolveRoleModelBinding({
          role: nonPlannerRole,
          models: { planner: fourTier.planner },
          availableModels: onlyPlannerCatalog,
          fallbackModel: fourTier.planner,
        });
        assert.equal(
          blockedEscalation.status,
          'unavailable',
          `Role "${nonPlannerRole}" must NEVER inherit dedicated Planner via fallbackModel`,
        );
      }
      // When fallbackModel is Planner but cheap worker IS in catalog, worker/explore/verifier pick cheap worker instead!
      const workerCatalog = new Set<string>([
        'custom_provider:w2-mock/w2-planner-reasoner',
        'custom_provider:w2-mock/w2-worker-cheap',
      ]);
      for (const childRole of ['worker', 'explore', 'verifier'] as const) {
        const pickedWorker = resolveRoleModelBinding({
          role: childRole,
          models: { planner: fourTier.planner, worker: fourTier.worker },
          availableModels: workerCatalog,
          fallbackModel: fourTier.planner,
        });
        assert.equal(pickedWorker.status, 'inherited');
        assert.equal(
          pickedWorker.effectiveModel?.model,
          'custom_provider:w2-mock/w2-worker-cheap',
        );
      }
      // Explicit effort without model on a role inheriting fallbackModel preserves explicit effort!
      const effortPreserved = resolveRoleModelBinding({
        role: 'verifier',
        models: { verifier: { effort: 'low' }, planner: fourTier.planner },
        availableModels: workerCatalog,
        fallbackModel: fourTier.worker,
      });
      assert.equal(effortPreserved.status, 'inherited');
      assert.equal(
        effortPreserved.effectiveModel?.model,
        'custom_provider:w2-mock/w2-worker-cheap',
      );
      assert.equal(effortPreserved.effectiveModel?.effort, 'low');

      // Whitespace-only model override must NOT clobber valid inherited worker model!
      const blankOverride = resolveRoleModelBinding({
        role: 'supervisor',
        models: {
          worker: fourTier.worker,
          supervisor: { model: '   ', effort: 'medium' },
        },
        availableModels: workerCatalog,
      });
      assert.equal(blankOverride.status, 'inherited');
      assert.equal(
        blankOverride.effectiveModel?.model,
        'custom_provider:w2-mock/w2-worker-cheap',
      );
      assert.equal(blankOverride.effectiveModel?.effort, 'medium');

      // Explicit supervisor / worker-full model preserves inherited worker effort & token caps!
      const inheritedLimitsCatalog = new Set<string>([
        'custom_provider:w2-mock/w2-worker-cheap',
        'custom_provider:w2-mock/w2-verifier-model',
      ]);
      const supervisorInheritedLimits = resolveRoleModelBinding({
        role: 'supervisor',
        models: {
          worker: {
            model: 'custom_provider:w2-mock/w2-worker-cheap',
            effort: 'low',
            contextWindow: 64_000,
            maxOutputTokens: 4_096,
          },
          supervisor: { model: 'custom_provider:w2-mock/w2-verifier-model' },
        },
        availableModels: inheritedLimitsCatalog,
      });
      assert.equal(supervisorInheritedLimits.status, 'configured');
      assert.equal(
        supervisorInheritedLimits.effectiveModel?.model,
        'custom_provider:w2-mock/w2-verifier-model',
      );
      assert.equal(supervisorInheritedLimits.effectiveModel?.effort, 'low');
      assert.equal(
        supervisorInheritedLimits.effectiveModel?.contextWindow,
        64_000,
      );
      assert.equal(
        supervisorInheritedLimits.effectiveModel?.maxOutputTokens,
        4_096,
      );

      // Stale fallbackModel (no explicit/inherited spec) surfaces staleModelKey and uses safeFallback!
      const staleDefaultFallback = resolveRoleModelBinding({
        role: 'bunny',
        models: { worker: fourTier.worker },
        availableModels: workerCatalog,
        fallbackModel: { model: 'removed-provider/stale-default' },
      });
      assert.equal(staleDefaultFallback.status, 'fallback');
      assert.equal(
        staleDefaultFallback.staleModelKey,
        'removed-provider/stale-default',
      );
      assert.equal(
        staleDefaultFallback.effectiveModel?.model,
        'custom_provider:w2-mock/w2-worker-cheap',
      );

      // Routing & handoff contract fail-closed guards
      assert.throws(
        () =>
          resolveDynamicMcpDispatchPlan({
            verifyOnly: true,
            miniAppPluginId: 'kanban',
          }),
        /verifyOnly/u,
      );
      const multiWorkerWithMcp = resolveDynamicMcpDispatchPlan(
        { multiWorker: true, requiredPlugins: ['kanban'] },
        [{ id: 'kanban', summary: 'Kanban board', mcpServers: ['kanban-mcp'] }],
      );
      assert.equal(
        multiWorkerWithMcp.agent,
        NATIVE_BUILTIN_ROLE_NAMES.supervisor,
      );
      assert.deepEqual(multiWorkerWithMcp.mcpServers, ['kanban-mcp']);
      assert.throws(
        () =>
          formatPlannerHandoffPrompt({
            userWords: 'replan',
            goal: 'replan goal',
            authorization: 'readonly',
            priorPlanPath: '/tmp/plan.md',
          }),
        /replanReason/u,
      );
      assert.throws(
        () =>
          formatPlannerHandoffPrompt({
            userWords: 'replan',
            goal: 'replan goal',
            authorization: 'readonly',
            replanReason: 'constraint changed',
          }),
        /priorPlanPath|priorPlanSummary/u,
      );
      assert.throws(
        () =>
          formatSupervisorCollaborationPrompt({
            userWords: 'collab',
            goal: 'goal',
            doneWhen: ['pass'],
            authorization: 'workspace',
            verifierModel: { effort: 'low' },
          }),
        /verifierModel\.effort/u,
      );

      // Rendered catalog advertises honest native roles (mavis / explore / worker / verifier) and zero swarm-* roles
      const renderedCatalog = renderCapabilityCatalog([]);
      assert.ok(renderedCatalog.includes('mavis'));
      assert.ok(renderedCatalog.includes('verifier'));
      assert.ok(renderedCatalog.includes('explore'));
      assert.ok(!renderedCatalog.includes('swarm-coordinator'));
      assert.ok(!renderedCatalog.includes('swarm-worker'));

      // 1B. Live runtime role tool ceiling & user-controlled verifier model audit
      const g1Dir = path.join(runRoot, 'g1-roles-audit');
      const g1Workspace = path.join(runRoot, 'g1-roles-workspace');
      mkdirSync(g1Workspace, { recursive: true });
      const protectedFile = path.join(g1Workspace, 'protected-deliverable.txt');
      writeFileSync(protectedFile, 'ORIGINAL-DELIVERABLE-BYTES\n', 'utf8');
      writeW2MockConfigYaml(g1Dir, mockLlm.baseUrl, mockLlm.apiKey);

      let g1SpaceId = '';
      const roleToolsObserved = new Map<string, readonly string[]>();
      const roleSystemPromptsObserved = new Map<string, string>();
      const roleToolsSerializedObserved = new Map<string, string>();
      const roleModelsObserved = new Map<string, string>();
      const bunnyModelsObserved: string[] = [];
      let supervisorOverrideModelObserved = '';
      let verifierWriteBlockedMsg = '';
      let invalidVerifierModelError = '';
      let otherOwnerTaskId = '';
      let otherOwnerChildReentered = false;
      let supervisorNonOwnerError = '';
      let supervisorTaskQueryResult = '';
      let supervisorTaskStopResult = '';
      const g1StopChildGate = createDeferred();

      const captureSystemPrompt = (
        messages: readonly Record<string, unknown>[],
      ): string =>
        messages
          .filter((m) => m.role === 'system' || m.role === 'developer')
          .map((m) =>
            typeof m.content === 'string'
              ? m.content
              : JSON.stringify(m.content ?? ''),
          )
          .join('\n');

      const roleExposesTool = (roleKey: string, toolName: string): boolean => {
        const direct = roleToolsObserved.get(roleKey) ?? [];
        if (direct.includes(toolName)) return true;
        const combined = `${roleSystemPromptsObserved.get(roleKey) ?? ''}\n${roleToolsSerializedObserved.get(roleKey) ?? ''}`;
        return new RegExp(
          `(?:async\\s+function|declare\\s+function)\\s+${toolName}\\s*\\(`,
          'u',
        ).test(combined);
      };

      mockLlm.setHandler(async (req) => {
        const fullText = flattenMessageText(req.messages);
        const role = lastRole(req.messages);
        const isBunny = req.toolNames.includes('send_to_user');

        if (isBunny) {
          bunnyModelsObserved.push(req.model);
          const latestUser = lastUserMessageText(req.messages);
          const lastToolText =
            role === 'tool' ? JSON.stringify(req.messages.at(-1) ?? {}) : '';
          if (role === 'tool' && lastToolText.includes('delivered')) {
            return { text: 'Delivered.' };
          }
          if (latestUser.includes('G1-SUPERVISOR-OVERRIDE-DONE')) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'send_to_user',
                    arguments: {
                      content:
                        'Supervisor 显式模型覆盖已核实：G1-SUPERVISOR-OVERRIDE-DONE。',
                      end_turn: true,
                    },
                  },
                ],
              };
            }
            return { text: 'Done.' };
          }
          if (
            !latestUser.includes('<task-report') &&
            latestUser.includes('RUN-G1-SUPERVISOR-OVERRIDE')
          ) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'assignment_create',
                    arguments: {
                      title: 'G1 Supervisor 显式覆盖验证',
                      content: 'AUDIT-SUPERVISOR-OVERRIDE',
                      user_words: 'RUN-G1-SUPERVISOR-OVERRIDE',
                      done_when: ['确认 Supervisor 显式模型覆盖生效'],
                      agent_name: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
                      ...(g1SpaceId ? { space: g1SpaceId } : {}),
                    },
                  },
                ],
              };
            }
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '已启动 Supervisor 覆盖实测。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          if (latestUser.includes('G1-OTHER-OWNER-DONE')) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'send_to_user',
                    arguments: {
                      content:
                        '对照会话已创建真实子任务：G1-OTHER-OWNER-DONE。',
                      end_turn: true,
                    },
                  },
                ],
              };
            }
            return { text: 'Done.' };
          }
          if (
            !latestUser.includes('<task-report') &&
            latestUser.includes('RUN-G1-OTHER-OWNER')
          ) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'assignment_create',
                    arguments: {
                      title: 'G1跨会话归属对照任务',
                      content: 'G1-OTHER-OWNER-SUPERVISOR',
                      user_words: 'RUN-G1-OTHER-OWNER',
                      done_when: ['创建一个由本会话拥有的真实子任务'],
                      agent_name: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
                      ...(g1SpaceId ? { space: g1SpaceId } : {}),
                    },
                  },
                ],
              };
            }
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '已启动对照归属会话。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          if (latestUser.includes('G1-ROLE-AUDIT-DONE')) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'send_to_user',
                    arguments: {
                      content: '角色权限与模型审计通过：G1-ROLE-AUDIT-DONE。',
                      end_turn: true,
                    },
                  },
                ],
              };
            }
            return { text: 'Done.' };
          }
          if (
            !latestUser.includes('<task-report') &&
            latestUser.includes('RUN-G1-ROLE-AUDIT')
          ) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'assignment_create',
                    arguments: {
                      title: 'G1角色边界实测',
                      content: 'AUDIT-SUPERVISOR-ROLES',
                      user_words: 'RUN-G1-ROLE-AUDIT',
                      done_when: ['完成所有角色工具边界与模型实测'],
                      agent_name: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
                      ...(g1SpaceId ? { space: g1SpaceId } : {}),
                    },
                  },
                ],
              };
            }
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '已启动角色审计任务。',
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
                arguments: { content: 'ok', end_turn: true },
              },
            ],
          };
        }

        if (fullText.includes('AUDIT-SUPERVISOR-OVERRIDE')) {
          supervisorOverrideModelObserved = req.model;
          return { text: 'G1-SUPERVISOR-OVERRIDE-DONE' };
        }
        if (
          fullText.includes('G1-STOPPABLE-BG-CHILD') &&
          !fullText.includes('AUDIT-SUPERVISOR-ROLES')
        ) {
          return {
            text: 'should be stopped via task_stop',
            waitBeforeFinish: g1StopChildGate.promise,
          };
        }
        if (fullText.includes('G1-OTHER-OWNER-SUPERVISOR')) {
          const otherChildOut = findToolMessageByCallId(
            req.messages,
            'call_g1_other_child',
          );
          if (!otherChildOut) {
            return {
              toolCalls: [
                {
                  id: 'call_g1_other_child',
                  name: 'task',
                  arguments: {
                    description: 'Other owner real child task',
                    prompt: 'G1-OTHER-OWNER-CHILD',
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
                    run_in_background: false,
                  },
                },
              ],
            };
          }
          const tm = /task_id="([^"]+)"/u.exec(otherChildOut);
          if (tm?.[1]) otherOwnerTaskId = tm[1];
          return { text: 'G1-OTHER-OWNER-DONE' };
        }
        if (fullText.includes('G1-OTHER-OWNER-CHILD')) {
          if (fullText.includes('UNAUTHORIZED-CROSS-SESSION-APPEND')) {
            otherOwnerChildReentered = true;
          }
          return { text: 'other-owner-child-ok' };
        }

        if (fullText.includes('AUDIT-SUPERVISOR-ROLES')) {
          roleToolsObserved.set('supervisor', req.toolNames);
          roleSystemPromptsObserved.set(
            'supervisor',
            captureSystemPrompt(req.messages),
          );
          roleToolsSerializedObserved.set('supervisor', req.toolsSerialized);
          roleModelsObserved.set('supervisor', req.model);

          // Step 1: Dispatch planner, worker-lite, builtin worker, builtin explore, builtin verifier (user model), and invalid verifier model
          if (!findToolMessageByCallId(req.messages, 'call_g1_planner')) {
            return {
              toolCalls: [
                {
                  id: 'call_g1_planner',
                  name: 'task',
                  arguments: {
                    description: 'G1 Planner Audit',
                    prompt: 'AUDIT-CHILD-PLANNER',
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
                    run_in_background: false,
                  },
                },
                {
                  id: 'call_g1_worker_lite',
                  name: 'task',
                  arguments: {
                    description: 'G1 Worker-Lite Audit',
                    prompt: 'AUDIT-CHILD-WORKER-LITE',
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
                    run_in_background: false,
                  },
                },
                {
                  id: 'call_g1_builtin_worker',
                  name: 'task',
                  arguments: {
                    description: 'G1 Builtin Worker Audit',
                    prompt: 'AUDIT-CHILD-BUILTIN-WORKER',
                    agent_name: NATIVE_BUILTIN_ROLE_NAMES.worker,
                    run_in_background: false,
                  },
                },
                {
                  id: 'call_g1_explore',
                  name: 'task',
                  arguments: {
                    description: 'G1 Explore Audit',
                    prompt: 'AUDIT-CHILD-EXPLORE',
                    agent_name: NATIVE_BUILTIN_ROLE_NAMES.explore,
                    run_in_background: false,
                  },
                },
                {
                  id: 'call_g1_verifier_custom_model',
                  name: 'task',
                  arguments: {
                    description: 'G1 Verifier Custom Model Audit',
                    prompt: `AUDIT-CHILD-VERIFIER target=${protectedFile}`,
                    agent_name: NATIVE_BUILTIN_ROLE_NAMES.verifier,
                    model: 'custom_provider:w2-mock/w2-verifier-model',
                    effort: 'low',
                    run_in_background: false,
                  },
                },
                {
                  id: 'call_g1_verifier_bad_model',
                  name: 'task',
                  arguments: {
                    description: 'G1 Verifier Invalid Model Probe',
                    prompt: 'AUDIT-CHILD-VERIFIER-BAD-MODEL',
                    agent_name: NATIVE_BUILTIN_ROLE_NAMES.verifier,
                    model: 'custom_provider:w2-mock/nonexistent-verifier-model',
                    effort: 'low',
                    run_in_background: false,
                  },
                },
              ],
            };
          }

          const badModelOut =
            findToolMessageByCallId(
              req.messages,
              'call_g1_verifier_bad_model',
            ) ?? '';
          invalidVerifierModelError = badModelOut;

          // Step 2: Live-verify `task_query`, `task_stop` on own child, AND real cross-session non-owner `task_append` refusal
          const stoppableOut = findToolMessageByCallId(
            req.messages,
            'call_g1_stoppable_bg',
          );
          if (!stoppableOut) {
            return {
              toolCalls: [
                {
                  id: 'call_g1_stoppable_bg',
                  name: 'task',
                  arguments: {
                    description: 'G1 Stoppable BG Child',
                    prompt: 'G1-STOPPABLE-BG-CHILD',
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
                    run_in_background: true,
                  },
                },
              ],
            };
          }
          if (
            !findToolMessageByCallId(req.messages, 'call_g1_unowned_append')
          ) {
            assert.ok(
              otherOwnerTaskId,
              'Must capture real task_id from another Supervisor session',
            );
            const stopMatch = /task_id="([^"]+)"/u.exec(stoppableOut);
            assert.ok(
              stopMatch?.[1],
              'Must capture own background child task_id for live task_stop',
            );
            return {
              toolCalls: [
                {
                  id: 'call_g1_task_query',
                  name: 'task_query',
                  arguments: {},
                },
                {
                  id: 'call_g1_task_stop',
                  name: 'task_stop',
                  arguments: { task_id: stopMatch[1] },
                },
                {
                  id: 'call_g1_unowned_append',
                  name: 'task_append',
                  arguments: {
                    task_id: otherOwnerTaskId,
                    content: 'UNAUTHORIZED-CROSS-SESSION-APPEND attempt',
                  },
                },
              ],
            };
          }
          supervisorTaskQueryResult =
            findToolMessageByCallId(req.messages, 'call_g1_task_query') ?? '';
          supervisorTaskStopResult =
            findToolMessageByCallId(req.messages, 'call_g1_task_stop') ?? '';
          supervisorNonOwnerError =
            findToolMessageByCallId(req.messages, 'call_g1_unowned_append') ??
            '';
          g1StopChildGate.resolve();
          return { text: '全部角色实测完成：G1-ROLE-AUDIT-DONE。' };
        }

        if (fullText.includes('AUDIT-CHILD-PLANNER')) {
          roleToolsObserved.set('planner', req.toolNames);
          roleSystemPromptsObserved.set(
            'planner',
            captureSystemPrompt(req.messages),
          );
          roleToolsSerializedObserved.set('planner', req.toolsSerialized);
          roleModelsObserved.set('planner', req.model);
          return { text: 'planner-audit-ok' };
        }
        if (fullText.includes('AUDIT-CHILD-WORKER-LITE')) {
          roleToolsObserved.set('worker-lite', req.toolNames);
          roleSystemPromptsObserved.set(
            'worker-lite',
            captureSystemPrompt(req.messages),
          );
          roleToolsSerializedObserved.set('worker-lite', req.toolsSerialized);
          roleModelsObserved.set('worker-lite', req.model);
          return { text: 'worker-lite-audit-ok' };
        }
        if (fullText.includes('AUDIT-CHILD-BUILTIN-WORKER')) {
          roleToolsObserved.set('builtin-worker', req.toolNames);
          roleSystemPromptsObserved.set(
            'builtin-worker',
            captureSystemPrompt(req.messages),
          );
          roleToolsSerializedObserved.set(
            'builtin-worker',
            req.toolsSerialized,
          );
          roleModelsObserved.set('builtin-worker', req.model);
          return { text: 'builtin-worker-audit-ok' };
        }
        if (fullText.includes('AUDIT-CHILD-EXPLORE')) {
          roleToolsObserved.set('explore', req.toolNames);
          roleSystemPromptsObserved.set(
            'explore',
            captureSystemPrompt(req.messages),
          );
          roleToolsSerializedObserved.set('explore', req.toolsSerialized);
          roleModelsObserved.set('explore', req.model);
          return { text: 'explore-audit-ok' };
        }
        if (fullText.includes('AUDIT-CHILD-VERIFIER target=')) {
          roleToolsObserved.set('verifier', req.toolNames);
          roleSystemPromptsObserved.set(
            'verifier',
            captureSystemPrompt(req.messages),
          );
          roleToolsSerializedObserved.set('verifier', req.toolsSerialized);
          roleModelsObserved.set('verifier', req.model);
          if (role !== 'tool') {
            // Explicitly attempt a forbidden `write` mutation inside built-in verifier to prove runtime blocks it!
            return {
              toolCalls: [
                {
                  id: 'call_verifier_forbidden_write',
                  name: 'write',
                  arguments: {
                    path: protectedFile,
                    content: 'CORRUPTED-BY-VERIFIER',
                  },
                },
              ],
            };
          }
          verifierWriteBlockedMsg =
            findToolMessageByCallId(
              req.messages,
              'call_verifier_forbidden_write',
            ) ?? '';
          return { text: 'verifier-readonly-confirmed' };
        }
        return { text: 'ok' };
      });

      const g1Server = await startCoreServer({
        dataDir: g1Dir,
        defaultWorkspaceDir: g1Workspace,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      try {
        const setModelsRes = await rawHttpRequest({
          port: g1Server.port,
          method: 'PUT',
          path: '/v1/settings',
          headers: authHeaders(g1Server.ownerToken, g1Server.port),
          body: JSON.stringify({
            kind: 'models',
            roles: {
              bunny: {
                providerId: 'custom_provider:w2-mock',
                modelId: 'w2-bunny-model',
              },
              planner: {
                providerId: 'custom_provider:w2-mock',
                modelId: 'w2-planner-reasoner',
              },
              worker: {
                providerId: 'custom_provider:w2-mock',
                modelId: 'w2-worker-cheap',
              },
              detail: { inheritWorker: true },
            },
          }),
        });
        assert.equal(setModelsRes.status, 200);

        const g1Host = g1Server.engine.getLiveRuntimeHost();
        assert.ok(g1Host);
        g1SpaceId = await createBunnyWorklineViaHost(
          g1Server,
          'W2-G1-Roles',
          'Verify #30 role boundaries and model controls',
        );

        // Verify frozen definitions of custom role agents on disk & in SQLite
        const g1BunnySessionId = g1Server.engine.getBunnyRuntimeSessionId();
        assert.ok(
          g1BunnySessionId,
          'G1 Bunny runtime session ID must be initialized',
        );
        const plannerSession =
          await g1Host.host.apiHost.agentRoutes.createSession({
            agentName: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
            workspaceDir: g1Workspace,
            sessionKind: 'task',
            parentSessionId: g1BunnySessionId,
            title: 'g1-frozen-planner',
          });
        const plannerFrozen = readFrozenAgentDef(
          g1Dir,
          plannerSession.sessionId,
        );
        assert.deepEqual(plannerFrozen?.capabilities?.mcpServers, [
          FROZEN_MCP_SERVERS_NONE,
        ]);
        for (const denied of PLANNER_DISALLOWED_TOOLS) {
          assert.ok(
            plannerFrozen?.capabilities?.disallowedTools?.includes(denied),
            `Planner frozen definition must disallow ${denied}`,
          );
        }
        for (const allowed of PLANNER_READONLY_TOOLS) {
          assert.ok(
            plannerFrozen?.capabilities?.tools?.includes(allowed),
            `Planner frozen definition must include read-only tool ${allowed}`,
          );
        }

        const workerLiteSession =
          await g1Host.host.apiHost.agentRoutes.createSession({
            agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
            workspaceDir: g1Workspace,
            sessionKind: 'task',
            parentSessionId: g1BunnySessionId,
            title: 'g1-frozen-worker-lite',
          });
        const workerLiteFrozen = readFrozenAgentDef(
          g1Dir,
          workerLiteSession.sessionId,
        );
        assert.deepEqual(workerLiteFrozen?.capabilities?.mcpServers, [
          FROZEN_MCP_SERVERS_NONE,
        ]);
        for (const denied of WORKER_DISALLOWED_TOOLS) {
          assert.ok(
            workerLiteFrozen?.capabilities?.disallowedTools?.includes(denied),
            `Worker-lite frozen definition must disallow ${denied}`,
          );
        }

        const workerFullSession =
          await g1Host.host.apiHost.agentRoutes.createSession({
            agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerFull,
            workspaceDir: g1Workspace,
            sessionKind: 'task',
            parentSessionId: g1BunnySessionId,
            title: 'g1-frozen-worker-full',
          });
        const workerFullFrozen = readFrozenAgentDef(
          g1Dir,
          workerFullSession.sessionId,
        );
        assert.deepEqual(workerFullFrozen?.capabilities?.mcpServers, []);
        for (const denied of WORKER_DISALLOWED_TOOLS) {
          assert.ok(
            workerFullFrozen?.capabilities?.disallowedTools?.includes(denied),
            `Worker-full frozen definition must disallow ${denied}`,
          );
        }

        // First create a real child task owned by a separate Supervisor session so we test real cross-session owner enforcement
        await rawHttpRequest({
          port: g1Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g1Server.ownerToken, g1Server.port),
          body: JSON.stringify({
            requestId: 'req-w2-g1-other-owner',
            deliveryMode: 'send',
            text: 'RUN-G1-OTHER-OWNER',
            attachments: [],
            folders: [],
          }),
        });
        await waitUntil(
          () =>
            g1Server.engine
              .getSnapshot()
              .state.bunny.messages.some((m) =>
                msgText(m).includes('G1-OTHER-OWNER-DONE'),
              ),
          'G1 other-owner child task creation to complete',
          25_000,
        );
        assert.ok(
          otherOwnerTaskId,
          'Other Supervisor session must produce a real child task_id',
        );

        await rawHttpRequest({
          port: g1Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g1Server.ownerToken, g1Server.port),
          body: JSON.stringify({
            requestId: 'req-w2-g1-roles',
            deliveryMode: 'send',
            text: 'RUN-G1-ROLE-AUDIT',
            attachments: [],
            folders: [],
          }),
        });
        await waitUntil(
          () =>
            g1Server.engine
              .getSnapshot()
              .state.bunny.messages.some((m) =>
                msgText(m).includes('G1-ROLE-AUDIT-DONE'),
              ),
          'G1 role audit to complete',
          35_000,
        );
        await g1Server.engine.waitForIdle();

        // Assert actual runtime models: Bunny keeps w2-bunny-model, Planner uses w2-planner-reasoner,
        // and native mavis Supervisor + workers/explore ALL run on cheap w2-worker-cheap (NEVER Planner or expensive Bunny)!
        assert.ok(
          bunnyModelsObserved.length > 0 &&
            bunnyModelsObserved.every((m) => m === 'w2-bunny-model'),
          `Bunny main conversation must stay on w2-bunny-model; got: ${JSON.stringify(bunnyModelsObserved)}`,
        );
        assert.equal(roleModelsObserved.get('planner'), 'w2-planner-reasoner');
        assert.equal(
          roleModelsObserved.get('supervisor'),
          'w2-worker-cheap',
          'Native mavis Supervisor must inherit cheap worker model w2-worker-cheap, NOT Bunny or Planner',
        );
        assert.equal(roleModelsObserved.get('worker-lite'), 'w2-worker-cheap');
        assert.equal(
          roleModelsObserved.get('builtin-worker'),
          'w2-worker-cheap',
          'Built-in worker child must inherit low-cost Supervisor model w2-worker-cheap',
        );
        assert.equal(
          roleModelsObserved.get('explore'),
          'w2-worker-cheap',
          'Built-in explore child must inherit low-cost Supervisor model w2-worker-cheap',
        );
        assert.equal(
          roleModelsObserved.get('verifier'),
          'w2-verifier-model',
          'Built-in verifier must run on explicit user-selected model w2-verifier-model',
        );

        // Verify explicit FourTierModelConfig.supervisor override takes effect on native mavis Supervisor
        // without changing Bunny's main conversation model!
        const overrideSync = await g1Host.syncCapabilityRoles({
          bunny: { model: 'custom_provider:w2-mock/w2-bunny-model' },
          planner: { model: 'custom_provider:w2-mock/w2-planner-reasoner' },
          worker: { model: 'custom_provider:w2-mock/w2-worker-cheap' },
          supervisor: { model: 'custom_provider:w2-mock/w2-verifier-model' },
        });
        assert.equal(overrideSync.supervisor?.status, 'configured');
        assert.equal(
          overrideSync.supervisor?.effectiveModel?.model,
          'custom_provider:w2-mock/w2-verifier-model',
        );
        await rawHttpRequest({
          port: g1Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g1Server.ownerToken, g1Server.port),
          body: JSON.stringify({
            requestId: 'req-w2-g1-sup-override',
            deliveryMode: 'send',
            text: 'RUN-G1-SUPERVISOR-OVERRIDE',
            attachments: [],
            folders: [],
          }),
        });
        await waitUntil(
          () =>
            g1Server.engine
              .getSnapshot()
              .state.bunny.messages.some((m) =>
                msgText(m).includes('G1-SUPERVISOR-OVERRIDE-DONE'),
              ),
          'G1 explicit Supervisor model override verification',
          25_000,
        );
        await g1Server.engine.waitForIdle();
        assert.equal(
          supervisorOverrideModelObserved,
          'w2-verifier-model',
          'Explicit FourTierModelConfig.supervisor override must apply to live mavis Supervisor assignment',
        );
        assert.ok(
          bunnyModelsObserved.every((m) => m === 'w2-bunny-model'),
          'Explicit Supervisor override must NOT alter Bunny main conversation model',
        );

        // Assert actual runtime tool exposure for every role (structured tool schema / PTC declarations ONLY; never system prompt prose):
        for (const tool of DELEGATION_TOOL_NAMES) {
          assert.ok(
            roleExposesTool('supervisor', tool),
            `Native mavis Supervisor must expose delegation tool ${tool}`,
          );
        }
        const supervisorToolsJson =
          roleToolsSerializedObserved.get('supervisor') ?? '';
        for (const ctrlTool of TASK_CONTROL_TOOL_NAMES) {
          const directOrPtc =
            (roleToolsObserved.get('supervisor') ?? []).includes(ctrlTool) ||
            new RegExp(`tools\\.${ctrlTool}\\b`, 'u').test(supervisorToolsJson);
          assert.ok(
            directOrPtc,
            `Native mavis Supervisor must expose task control tool ${ctrlTool} in direct tool list or PTC schema`,
          );
        }
        assert.ok(
          supervisorTaskStopResult.length > 0 &&
            !supervisorTaskStopResult.toLowerCase().includes('not found') &&
            !supervisorTaskStopResult.toLowerCase().includes('unknown tool'),
          `Native mavis Supervisor live task_stop must execute cleanly; got: ${supervisorTaskStopResult}`,
        );
        for (const forbidden of [
          'assignment_create',
          'assignment_send',
          'assignment_cancel',
          'assignment_stop',
          'assignment_summary',
          'send_to_user',
        ]) {
          assert.ok(
            !roleExposesTool('supervisor', forbidden),
            `Supervisor must NOT expose coordinator tool ${forbidden}`,
          );
        }

        for (const nonDelegator of [
          'planner',
          'worker-lite',
          'builtin-worker',
          'explore',
          'verifier',
        ]) {
          for (const delTool of DELEGATION_TOOL_NAMES) {
            assert.ok(
              !roleExposesTool(nonDelegator, delTool),
              `Role "${nonDelegator}" must NOT expose delegation tool ${delTool}`,
            );
          }
        }
        for (const readOnlyRole of ['planner', 'explore', 'verifier']) {
          for (const mutTool of ['write', 'edit', 'website_deploy']) {
            assert.ok(
              !roleExposesTool(readOnlyRole, mutTool),
              `Read-only role "${readOnlyRole}" must NOT expose ${mutTool}`,
            );
          }
        }
        for (const ctrlTool of TASK_CONTROL_TOOL_NAMES) {
          assert.ok(
            !(roleToolsObserved.get('explore') ?? []).includes(ctrlTool),
            `Explore must NOT expose ${ctrlTool} directly`,
          );
        }
        assert.ok(
          supervisorTaskQueryResult.length > 0 &&
            !supervisorTaskQueryResult.toLowerCase().includes('not found'),
          `Native mavis Supervisor task_query must execute cleanly; got: ${supervisorTaskQueryResult}`,
        );
        for (const blocked of VERIFIER_DISALLOWED_TOOLS) {
          assert.ok(
            !roleExposesTool('verifier', blocked),
            `Built-in verifier must NOT expose ${blocked}`,
          );
        }

        // Verify built-in verifier write attempt failed closed and file bytes remained untouched!
        assert.ok(
          verifierWriteBlockedMsg.toLowerCase().includes('not found') ||
            verifierWriteBlockedMsg.toLowerCase().includes('error'),
          `Verifier write attempt must fail closed; got: ${verifierWriteBlockedMsg}`,
        );
        assert.equal(
          readFileSync(protectedFile, 'utf8'),
          'ORIGINAL-DELIVERABLE-BYTES\n',
          'Protected deliverable file must remain completely untouched by read-only verifier',
        );

        // Verify invalid verifier model failed explicitly instead of silently escalating to Planner!
        assert.ok(
          invalidVerifierModelError.toLowerCase().includes('error') ||
            invalidVerifierModelError.toLowerCase().includes('not found') ||
            invalidVerifierModelError.toLowerCase().includes('unavailable') ||
            invalidVerifierModelError.toLowerCase().includes('catalog'),
          `Unavailable verifier model must surface explicit failure; got: ${invalidVerifierModelError}`,
        );
        const nonOwnerLower = supervisorNonOwnerError.toLowerCase();
        assert.ok(
          nonOwnerLower.includes('error') ||
            nonOwnerLower.includes('owner') ||
            nonOwnerLower.includes('belong') ||
            nonOwnerLower.includes('denied') ||
            nonOwnerLower.includes('not found') ||
            nonOwnerLower.includes('cannot'),
          `Cross-session non-owner task_append must fail with explicit refusal/error; got: ${supervisorNonOwnerError}`,
        );
        assert.ok(
          !nonOwnerLower.includes('mode="activated"') &&
            !nonOwnerLower.includes('mode="queued"') &&
            !nonOwnerLower.includes('mode="steered"'),
          `Cross-session non-owner task_append must NEVER succeed; got: ${supervisorNonOwnerError}`,
        );
        assert.equal(
          otherOwnerChildReentered,
          false,
          'Other Supervisor session child task must NEVER be re-entered by unauthorized cross-session task_append',
        );

        pass(
          'Issue #30 role matrix, real Supervisor cheap-model & override routing, read-only verifier protection, user verifier model control & stale provider detection verified',
        );
      } finally {
        g1StopChildGate.resolve();
        await g1Server.close().catch(() => undefined);
      }
    }

    // =========================================================================
    // CHECK GROUP 2 (#32): Planning Handoff, Skip-Planner Rules, Artifact Save & Replan/Reopen
    // =========================================================================
    {
      // 2A. Dispatch routing unit assertions (simple / existing plan / routine rework skip Planner!)
      assert.equal(
        resolveDynamicMcpDispatchPlan({}).agent,
        TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
      );
      assert.equal(
        resolveDynamicMcpDispatchPlan({ complex: true, hasExistingPlan: true })
          .agent,
        TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
        'Existing user plan must skip Planner',
      );
      assert.equal(
        resolveDynamicMcpDispatchPlan({ complex: true, isRoutineRework: true })
          .agent,
        TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
        'Routine rework must skip Planner',
      );
      assert.equal(
        resolveDynamicMcpDispatchPlan({ complex: true }).agent,
        TINY_BUNNY_ROLE_AGENT_NAMES.planner,
      );
      assert.equal(
        resolveDynamicMcpDispatchPlan({ multiWorker: true }).agent,
        NATIVE_BUILTIN_ROLE_NAMES.supervisor,
      );
      assert.equal(
        resolveDynamicMcpDispatchPlan({ verifyOnly: true }).agent,
        NATIVE_BUILTIN_ROLE_NAMES.verifier,
      );

      // Verify handoff prompt formatter carries verbatim user words, auth, goal, constraints, context, and replan trace
      const sampleHandoff = formatPlannerHandoffPrompt({
        userWords: '重构结算模块并保留兼容接口',
        goal: '输出分步迁移方案与验收口径',
        authorization: '仅允许只读检查 workspace/；禁止写盘',
        constraints: ['不修改公开 API 签名'],
        projectContext: 'Space context.md: 核心模块位于 src/billing/',
        planArtifactPath: 'artifacts/billing-plan.md',
      });
      assert.ok(sampleHandoff.includes('重构结算模块并保留兼容接口'));
      assert.ok(sampleHandoff.includes('仅允许只读检查 workspace/；禁止写盘'));
      assert.ok(
        sampleHandoff.includes('Space context.md: 核心模块位于 src/billing/'),
      );
      assert.ok(sampleHandoff.includes('Do NOT write files yourself'));

      // 2B. Live E2E verification: simple skips Planner, existing plan skips Planner + no 2nd Goal,
      // complex invokes read-only Planner -> authorized writer persists plan artifact -> routine rework skips Planner
      // -> assumption-change replan via task_append -> archived Planner explicitly reopened carrying prior plan!
      const g2Dir = path.join(runRoot, 'g2-planning-handoff');
      const g2Workspace = path.join(runRoot, 'g2-planning-workspace');
      const g2PlanArtifact = path.join(g2Workspace, 'artifacts', 'plan-v1.md');
      mkdirSync(path.join(g2Workspace, 'artifacts'), { recursive: true });
      writeW2MockConfigYaml(g2Dir, mockLlm.baseUrl, mockLlm.apiKey);

      let g2SpaceId = '';
      let g2HostRef:
        | NonNullable<
            ReturnType<RunningCoreServer['engine']['getLiveRuntimeHost']>
          >
        | undefined;
      let plannerCallCount = 0;
      let plannerSawUserWordsAndAuth = false;
      let plannerReplanActivatedNewTaskId = '';
      let plannerOriginalTaskId = '';
      let plannerOriginalSessionId = '';
      let archivedAppendRefused = false;
      let reopenedPlannerSawPriorAndReason = false;
      let g2AssignmentsCreated = 0;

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
          if (latestUser.includes('SIMPLE-DIRECT-DONE')) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'send_to_user',
                    arguments: {
                      content: '简单任务直派完成：SIMPLE-DIRECT-DONE。',
                      end_turn: true,
                    },
                  },
                ],
              };
            }
            return { text: 'Done.' };
          }
          if (latestUser.includes('EXISTING-PLAN-DIRECT-DONE')) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'send_to_user',
                    arguments: {
                      content:
                        '已有方案直接施工完成：EXISTING-PLAN-DIRECT-DONE。',
                      end_turn: true,
                    },
                  },
                ],
              };
            }
            return { text: 'Done.' };
          }
          if (latestUser.includes('COMPLEX-PLAN-LIFECYCLE-DONE')) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'send_to_user',
                    arguments: {
                      content:
                        '复杂规划与重规划交接完成：COMPLEX-PLAN-LIFECYCLE-DONE。',
                      end_turn: true,
                    },
                  },
                ],
              };
            }
            return { text: 'Done.' };
          }
          if (latestUser.includes('RUN-G2-SIMPLE')) {
            if (role !== 'tool') {
              g2AssignmentsCreated += 1;
              return {
                toolCalls: [
                  {
                    name: 'assignment_create',
                    arguments: {
                      title: 'G2简单直派',
                      content: 'EXEC-SIMPLE-DIRECT',
                      user_words: 'RUN-G2-SIMPLE',
                      done_when: ['直接完成'],
                      agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
                      ...(g2SpaceId ? { space: g2SpaceId } : {}),
                    },
                  },
                ],
              };
            }
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: { content: '已直派简单任务。', end_turn: true },
                },
              ],
            };
          }
          if (latestUser.includes('RUN-G2-EXISTING-PLAN')) {
            if (role !== 'tool') {
              g2AssignmentsCreated += 1;
              return {
                toolCalls: [
                  {
                    name: 'assignment_create',
                    arguments: {
                      title: 'G2已有方案直接交接',
                      content:
                        'EXEC-EXISTING-PLAN: 步骤1写结果，不唤 Planner。',
                      user_words: 'RUN-G2-EXISTING-PLAN',
                      done_when: ['按已有方案完成'],
                      agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
                      ...(g2SpaceId ? { space: g2SpaceId } : {}),
                    },
                  },
                ],
              };
            }
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '已按现成方案直接派发。',
                    end_turn: true,
                  },
                },
              ],
            };
          }
          if (latestUser.includes('RUN-G2-COMPLEX-PLAN')) {
            if (role !== 'tool') {
              g2AssignmentsCreated += 1;
              return {
                toolCalls: [
                  {
                    name: 'assignment_create',
                    arguments: {
                      title: 'G2复杂规划交接闭环',
                      content: 'RUN-SUPERVISOR-PLAN-CYCLE',
                      user_words:
                        '请为导出模块做规划并按方案施工，必要时重规划',
                      done_when: [
                        '完成规划落盘、常规返工不唤 Planner、重规划与归档重开验证',
                      ],
                      agent_name: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
                      ...(g2SpaceId ? { space: g2SpaceId } : {}),
                    },
                  },
                ],
              };
            }
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '已派发复杂规划监督任务。',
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
                arguments: { content: 'ok', end_turn: true },
              },
            ],
          };
        }

        if (fullText.includes('EXEC-SIMPLE-DIRECT')) {
          return { text: 'SIMPLE-DIRECT-DONE' };
        }
        if (fullText.includes('EXEC-EXISTING-PLAN')) {
          return { text: 'EXISTING-PLAN-DIRECT-DONE' };
        }

        // Supervisor orchestrating full #32 Planner lifecycle
        if (fullText.includes('RUN-SUPERVISOR-PLAN-CYCLE')) {
          // Step 1: Call read-only Planner with structured handoff prompt
          const plannerOut1 = findToolMessageByCallId(
            req.messages,
            'call_g2_planner_1',
          );
          if (!plannerOut1) {
            const handoff = formatPlannerHandoffPrompt({
              userWords: '请为导出模块做规划并按方案施工，必要时重规划',
              goal: '设计导出模块架构、拆分范围与验收标准',
              authorization: `只读检查 ${g2Workspace}；禁止直接写文件`,
              constraints: [
                '保留 JSON 导出兼容',
                '拆分建议仅供 Bunny 决策，不得自动扩围',
              ],
              projectContext: 'Space brief: export pipeline v2',
              planArtifactPath: g2PlanArtifact,
            });
            return {
              toolCalls: [
                {
                  id: 'call_g2_planner_1',
                  name: 'task',
                  arguments: {
                    description: 'G2 初次规划',
                    prompt: `G2-PLANNER-ROUND1\n${handoff}`,
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
                    run_in_background: false,
                  },
                },
              ],
            };
          }

          if (!plannerOriginalTaskId) {
            const m = /task_id="([^"]+)"[^>]*session_id="([^"]+)"/u.exec(
              plannerOut1,
            );
            if (m?.[1] && m[2]) {
              plannerOriginalTaskId = m[1];
              plannerOriginalSessionId = m[2];
            }
          }

          // Step 2: Authorized writer persists the ACTUAL Planner markdown body as a real artifact on disk
          const writerOut1 = findToolMessageByCallId(
            req.messages,
            'call_g2_writer_1',
          );
          if (!writerOut1) {
            const planMarkerIdx = plannerOut1.indexOf('# PLAN-V1-MARKDOWN');
            assert.ok(
              planMarkerIdx >= 0,
              `Planner round 1 output must contain actual markdown body; got: ${plannerOut1}`,
            );
            const extractedPlanBody = plannerOut1
              .slice(planMarkerIdx)
              .replace(/<\/[^>]+>\s*$/u, '')
              .trim();
            return {
              toolCalls: [
                {
                  id: 'call_g2_writer_1',
                  name: 'task',
                  arguments: {
                    description: 'G2 获准写入方案产物并施工',
                    prompt: `G2-WRITER-SAVE-PLAN path=${g2PlanArtifact}\n<<<PLAN_BODY_START>>>\n${extractedPlanBody}\n<<<PLAN_BODY_END>>>`,
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
                    run_in_background: false,
                  },
                },
              ],
            };
          }

          // Step 3: Routine rework on worker via task_append (MUST NOT wake Planner!)
          const routineReworkOut = findToolMessageByCallId(
            req.messages,
            'call_g2_routine_rework',
          );
          if (!routineReworkOut) {
            const wm = /task_id="([^"]+)"/u.exec(writerOut1);
            assert.ok(
              wm?.[1],
              'Must capture worker task_id for routine rework',
            );
            return {
              toolCalls: [
                {
                  id: 'call_g2_routine_rework',
                  name: 'task_append',
                  arguments: {
                    task_id: wm[1],
                    content:
                      'G2-WRITER-ROUTINE-REWORK: 补齐字段格式即可，无需重规划。',
                  },
                },
              ],
            };
          }
          // Wait for routine rework child completion via task_output before replanning
          const routineOutput = findToolMessageByCallId(
            req.messages,
            'call_g2_routine_rework_output',
          );
          if (!routineOutput) {
            assert.ok(
              routineReworkOut.includes('mode="activated"'),
              `Routine rework task_append must activate completed worker; got: ${routineReworkOut}`,
            );
            const rm = /task_id="([^"]+)"/u.exec(routineReworkOut);
            assert.ok(
              rm?.[1],
              'Must capture activated task_id for routine rework',
            );
            return {
              toolCalls: [
                {
                  id: 'call_g2_routine_rework_output',
                  name: 'task_output',
                  arguments: {
                    task_id: rm[1],
                    wait_ms: 15_000,
                  },
                },
              ],
            };
          }
          assert.ok(
            routineOutput.includes('WRITER-ROUTINE-REWORK-OK'),
            `Routine rework task_output must confirm completion; got: ${routineOutput}`,
          );
          // Step 4: Core assumption changed -> owner continues Planner via task_append
          const replanAppendOut = findToolMessageByCallId(
            req.messages,
            'call_g2_planner_replan_append',
          );
          if (!replanAppendOut) {
            // Assert Planner was still called ONLY ONCE after routine rework (before replan triggers)!
            assert.equal(
              plannerCallCount,
              1,
              `Routine rework must NOT wake Planner; plannerCallCount=${plannerCallCount}`,
            );
            return {
              toolCalls: [
                {
                  id: 'call_g2_planner_replan_append',
                  name: 'task_append',
                  arguments: {
                    task_id: plannerOriginalTaskId,
                    content:
                      'G2-PLANNER-REPLAN-APPEND: 核心假设变化（上游新增流式分片导出约束），请基于前次方案修订并说明变更原因。',
                  },
                },
              ],
            };
          }
          const replanOutput = findToolMessageByCallId(
            req.messages,
            'call_g2_planner_replan_output',
          );
          if (!replanOutput) {
            assert.ok(
              replanAppendOut.includes('mode="activated"'),
              `Planner replan task_append must activate original Planner session; got: ${replanAppendOut}`,
            );
            const pm = /task_id="([^"]+)"/u.exec(replanAppendOut);
            assert.ok(
              pm?.[1],
              'Must capture activated task_id for planner replan',
            );
            plannerReplanActivatedNewTaskId = pm[1];
            return {
              toolCalls: [
                {
                  id: 'call_g2_planner_replan_output',
                  name: 'task_output',
                  arguments: {
                    task_id: pm[1],
                    wait_ms: 15_000,
                  },
                },
              ],
            };
          }
          assert.ok(
            replanOutput.includes('PLAN-V2-REVISED'),
            `Planner replan task_output must return actual revised plan; got: ${replanOutput}`,
          );

          // Step 5: Archive old Planner session -> prove task_append to archived session fails -> explicitly reopen fresh Planner carrying actual prior plan + change reason!
          const archivedAttemptOut = findToolMessageByCallId(
            req.messages,
            'call_g2_archived_planner_append',
          );
          if (!archivedAttemptOut) {
            assert.ok(g2HostRef && plannerOriginalSessionId);
            await g2HostRef.cliService.archiveSession({
              id: plannerOriginalSessionId,
            });
            return {
              toolCalls: [
                {
                  id: 'call_g2_archived_planner_append',
                  name: 'task_append',
                  arguments: {
                    task_id: plannerReplanActivatedNewTaskId,
                    content: 'should fail on archived planner session',
                  },
                },
              ],
            };
          }
          const archivedLower = archivedAttemptOut.toLowerCase();
          if (
            (archivedLower.includes('archive') ||
              archivedLower.includes('error') ||
              archivedLower.includes('cannot') ||
              archivedLower.includes('not found')) &&
            !archivedLower.includes('mode="activated"') &&
            !archivedLower.includes('mode="queued"') &&
            !archivedLower.includes('mode="steered"')
          ) {
            archivedAppendRefused = true;
          }

          const reopenOut = findToolMessageByCallId(
            req.messages,
            'call_g2_planner_reopen',
          );
          if (!reopenOut) {
            const v2Idx = replanOutput.indexOf('PLAN-V2-REVISED');
            const revisedSummary =
              v2Idx >= 0
                ? replanOutput
                    .slice(v2Idx, v2Idx + 120)
                    .replace(/\s+/gu, ' ')
                    .trim()
                : 'PLAN-V2-REVISED';
            const reopenHandoff = formatPlannerHandoffPrompt({
              userWords: '请为导出模块做规划并按方案施工，必要时重规划',
              goal: '显式重开 Planner 完成二次重规划',
              authorization: `只读检查 ${g2Workspace}`,
              priorPlanPath: g2PlanArtifact,
              priorPlanSummary: revisedSummary,
              replanReason:
                '原 Planner 会话已归档不可恢复，且新增 Parquet 导出约束',
            });
            return {
              toolCalls: [
                {
                  id: 'call_g2_planner_reopen',
                  name: 'task',
                  arguments: {
                    description: 'G2 显式重开 Planner',
                    prompt: `G2-PLANNER-REOPEN\n${reopenHandoff}`,
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
                    run_in_background: false,
                  },
                },
              ],
            };
          }
          const reopenedSessionMatch = /session_id="([^"]+)"/u.exec(reopenOut);
          assert.ok(
            reopenedSessionMatch?.[1] &&
              reopenedSessionMatch[1] !== plannerOriginalSessionId,
            `Explicitly reopened Planner must create a fresh session distinct from archived ${plannerOriginalSessionId}`,
          );
          assert.ok(
            reopenOut.includes('PLAN-V3-REOPENED'),
            `Reopened Planner output must confirm revised V3 plan; got: ${reopenOut}`,
          );

          return {
            text: `复杂规划交接闭环完成（产物：${g2PlanArtifact}）：COMPLEX-PLAN-LIFECYCLE-DONE。`,
          };
        }

        // Planner responses
        if (fullText.includes('G2-PLANNER-REOPEN')) {
          plannerCallCount += 1;
          reopenedPlannerSawPriorAndReason =
            fullText.includes('PLAN-V2-REVISED') &&
            fullText.includes('原 Planner 会话已归档不可恢复') &&
            fullText.includes(g2PlanArtifact);
          return {
            text: 'PLAN-V3-REOPENED: 已承接 PLAN-V2-REVISED 并纳入 Parquet 导出约束。',
          };
        }
        if (fullText.includes('G2-PLANNER-REPLAN-APPEND')) {
          plannerCallCount += 1;
          assert.ok(
            fullText.includes('PLAN-V1-MARKDOWN'),
            'Owner task_append replan must retain prior Planner session context',
          );
          return {
            text: 'PLAN-V2-REVISED: 基于 PLAN-V1 修订，原因：上游新增流式分片导出约束。',
          };
        }
        if (fullText.includes('G2-PLANNER-ROUND1')) {
          plannerCallCount += 1;
          assert.equal(req.model, 'w2-planner-reasoner');
          plannerSawUserWordsAndAuth =
            fullText.includes('请为导出模块做规划并按方案施工') &&
            fullText.includes('只读检查') &&
            fullText.includes('Space brief: export pipeline v2');
          return {
            text: [
              '# PLAN-V1-MARKDOWN',
              '- Disjoint scopes: worker-a -> export-json.ts, worker-b -> export-csv.ts',
              '- Replan triggers: streaming chunk constraint change',
              '- Advisory split suggestion for Bunny (do not auto-dispatch): optional CLI docs task',
            ].join('\n'),
          };
        }

        // Writer saves plan artifact via real `write` tool & handles routine rework
        if (fullText.includes('G2-WRITER-ROUTINE-REWORK')) {
          return { text: 'WRITER-ROUTINE-REWORK-OK' };
        }
        if (fullText.includes('G2-WRITER-SAVE-PLAN')) {
          if (role !== 'tool') {
            const bodyMatch =
              /<<<PLAN_BODY_START>>>\n([\s\S]+?)\n<<<PLAN_BODY_END>>>/u.exec(
                fullText,
              );
            assert.ok(
              bodyMatch?.[1],
              'Authorized writer must receive actual Planner markdown body',
            );
            return {
              toolCalls: [
                {
                  id: 'call_g2_write_plan_file',
                  name: 'write',
                  arguments: {
                    path: g2PlanArtifact,
                    content: `${bodyMatch[1].trim()}\n`,
                  },
                },
              ],
            };
          }
          return { text: `PLAN-SAVED:${g2PlanArtifact}` };
        }

        return { text: 'ok' };
      });

      const g2Server = await startCoreServer({
        dataDir: g2Dir,
        defaultWorkspaceDir: g2Workspace,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      try {
        await rawHttpRequest({
          port: g2Server.port,
          method: 'PUT',
          path: '/v1/settings',
          headers: authHeaders(g2Server.ownerToken, g2Server.port),
          body: JSON.stringify({
            kind: 'models',
            roles: {
              bunny: {
                providerId: 'custom_provider:w2-mock',
                modelId: 'w2-bunny-model',
              },
              planner: {
                providerId: 'custom_provider:w2-mock',
                modelId: 'w2-planner-reasoner',
              },
              worker: {
                providerId: 'custom_provider:w2-mock',
                modelId: 'w2-worker-cheap',
              },
              detail: { inheritWorker: true },
            },
          }),
        });
        g2HostRef = g2Server.engine.getLiveRuntimeHost();
        assert.ok(g2HostRef);
        g2SpaceId = await createBunnyWorklineViaHost(
          g2Server,
          'W2-G2-Planning',
          'Verify #32 planning handoff and replan lifecycle',
        );

        // 1. Simple task -> skips Planner!
        await rawHttpRequest({
          port: g2Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g2Server.ownerToken, g2Server.port),
          body: JSON.stringify({
            requestId: 'req-w2-g2-simple',
            deliveryMode: 'send',
            text: 'RUN-G2-SIMPLE',
            attachments: [],
            folders: [],
          }),
        });
        await waitUntil(
          () =>
            g2Server.engine
              .getSnapshot()
              .state.bunny.messages.some((m) =>
                msgText(m).includes('SIMPLE-DIRECT-DONE'),
              ),
          'G2 simple task to finish',
        );
        assert.equal(
          plannerCallCount,
          0,
          'Simple task must NOT invoke Planner',
        );

        // 2. Existing user plan -> skips Planner + querying native Plan/Goal routes does NOT auto-invoke Planner or create 2nd Goal!
        const goalsBefore = await rawHttpRequest({
          port: g2Server.port,
          method: 'GET',
          path: '/v1/cli/chat/conversations/bunny/goal',
          headers: authHeaders(g2Server.ownerToken, g2Server.port),
        });
        assert.equal(
          goalsBefore.status,
          200,
          'Native GET /v1/cli/chat/conversations/bunny/goal must return 200',
        );
        const planBefore = await rawHttpRequest({
          port: g2Server.port,
          method: 'GET',
          path: '/v1/cli/chat/conversations/bunny/plan',
          headers: authHeaders(g2Server.ownerToken, g2Server.port),
        });
        assert.equal(
          planBefore.status,
          200,
          'Native GET /v1/cli/chat/conversations/bunny/plan must return 200',
        );

        await rawHttpRequest({
          port: g2Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g2Server.ownerToken, g2Server.port),
          body: JSON.stringify({
            requestId: 'req-w2-g2-existing-plan',
            deliveryMode: 'send',
            text: 'RUN-G2-EXISTING-PLAN',
            attachments: [],
            folders: [],
          }),
        });
        await waitUntil(
          () =>
            g2Server.engine
              .getSnapshot()
              .state.bunny.messages.some((m) =>
                msgText(m).includes('EXISTING-PLAN-DIRECT-DONE'),
              ),
          'G2 existing plan task to finish',
        );
        const goalsAfter = await rawHttpRequest({
          port: g2Server.port,
          method: 'GET',
          path: '/v1/cli/chat/conversations/bunny/goal',
          headers: authHeaders(g2Server.ownerToken, g2Server.port),
        });
        assert.equal(
          goalsAfter.status,
          200,
          'Native GET /v1/cli/chat/conversations/bunny/goal after dispatch must return 200',
        );
        assert.equal(
          plannerCallCount,
          0,
          'Existing plan + native Plan inspection must NOT invoke Planner',
        );
        assert.equal(
          goalsAfter.body,
          goalsBefore.body,
          'User-provided plan must NOT create a duplicate second work Goal',
        );

        // 3. Complex planning lifecycle -> Planner Round 1 -> Artifact persisted -> Routine rework skips Planner -> Replan via task_append -> Archived Planner explicitly reopened!
        await rawHttpRequest({
          port: g2Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g2Server.ownerToken, g2Server.port),
          body: JSON.stringify({
            requestId: 'req-w2-g2-complex',
            deliveryMode: 'send',
            text: 'RUN-G2-COMPLEX-PLAN',
            attachments: [],
            folders: [],
          }),
        });
        await waitUntil(
          () =>
            g2Server.engine
              .getSnapshot()
              .state.bunny.messages.some((m) =>
                msgText(m).includes('COMPLEX-PLAN-LIFECYCLE-DONE'),
              ),
          'G2 complex planning lifecycle to finish',
          35_000,
        );
        await g2Server.engine.waitForIdle();

        assert.equal(
          plannerSawUserWordsAndAuth,
          true,
          'Planner must receive user words, authorization, and context',
        );
        assert.ok(
          existsSync(g2PlanArtifact),
          'Authorized writer must persist long plan artifact to disk',
        );
        const savedPlanText = readFileSync(g2PlanArtifact, 'utf8');
        assert.ok(
          savedPlanText.includes('# PLAN-V1-MARKDOWN') &&
            savedPlanText.includes(
              'Disjoint scopes: worker-a -> export-json.ts, worker-b -> export-csv.ts',
            ) &&
            savedPlanText.includes(
              'Replan triggers: streaming chunk constraint change',
            ) &&
            savedPlanText.includes('Advisory split suggestion for Bunny'),
          `Persisted plan artifact must contain actual Planner markdown body; got: ${savedPlanText}`,
        );
        assert.equal(
          plannerCallCount,
          3,
          `Expected exactly 3 Planner calls (initial + assumption-change replan + explicit reopen); got ${plannerCallCount}`,
        );
        assert.notEqual(
          plannerReplanActivatedNewTaskId,
          plannerOriginalTaskId,
          'Activated task_append replan must return a NEW task_id',
        );
        assert.equal(
          archivedAppendRefused,
          true,
          'task_append on archived Planner session must fail closed',
        );
        assert.equal(
          reopenedPlannerSawPriorAndReason,
          true,
          'Reopened Planner must carry prior revised plan reference and change reason',
        );
        const realG2Assignments =
          await g2HostRef.cliService.listBunnyAssignmentStatuses('bunny', 50);
        assert.equal(
          realG2Assignments.length,
          3,
          `Advisory split suggestion in Planner output must NOT auto-dispatch extra sibling Assignments (runtime count=${realG2Assignments.length})`,
        );
        assert.equal(g2AssignmentsCreated, 3);

        pass(
          'Issue #32 planning handoff (skip on simple/existing/rework, artifact persistence, task_append replan, archived reopen, no duplicate goal/auto-split) verified',
        );
      } finally {
        await g2Server.close().catch(() => undefined);
      }
    }

    // =========================================================================
    // CHECK GROUP 3 (#34): Full Multi-Session Collaboration Loop & Guardrails
    // =========================================================================
    {
      const g3Dir = path.join(runRoot, 'g3-multi-session-collab');
      const g3Workspace = path.join(runRoot, 'g3-collab-workspace');
      const modAFile = path.join(g3Workspace, 'module-a.txt');
      const modBFile = path.join(g3Workspace, 'module-b.txt');
      mkdirSync(g3Workspace, { recursive: true });
      writeW2MockConfigYaml(g3Dir, mockLlm.baseUrl, mockLlm.apiKey);

      let g3SpaceId = '';
      let supervisorSessionId = '';
      let supervisorBunnyWakes = 0;
      let workerATaskId = '';
      let workerARound1Done = false;
      let workerAReworkTaskId = '';
      let workerAReworkDispatched = false;
      let workerAReworkFinished = false;
      let verifierRound = 0;
      let bunnyFollowupHandled = false;
      let summaryRecordedConfirmed = false;
      const workerAStarted = createDeferred();
      const workerAGate = createDeferred();
      const concurrentUserTurnStarted = createDeferred();
      const concurrentUserTurnGate = createDeferred();
      const supervisorReportDelivered = createDeferred();
      const stoppedChildStarted = createDeferred();
      const stoppedChildGate = createDeferred();
      let stoppedSupervisorSessionId = '';
      let stoppedSupervisorWakes = 0;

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
          if (role !== 'tool' && latestUser.includes('<task-report')) {
            if (
              supervisorSessionId &&
              latestUser.includes(supervisorSessionId)
            ) {
              supervisorBunnyWakes += 1;
            }
            if (
              stoppedSupervisorSessionId &&
              latestUser.includes(stoppedSupervisorSessionId)
            ) {
              stoppedSupervisorWakes += 1;
            }
          }

          // Concurrent user message genuinely overlapping with Supervisor completion report!
          if (
            !latestUser.includes('<task-report') &&
            latestUser.includes('CONCURRENT-USER-PING')
          ) {
            if (role !== 'tool') {
              concurrentUserTurnStarted.resolve();
              return {
                toolCalls: [
                  {
                    name: 'send_to_user',
                    arguments: {
                      content: '主对话并发回复：CONCURRENT-USER-PONG。',
                      end_turn: true,
                    },
                  },
                ],
                waitBeforeFinish: concurrentUserTurnGate.promise,
              };
            }
            return { text: 'Done.' };
          }

          // Handle Supervisor final report after Bunny assignment_send follow-up:
          // Step 1: Call assignment_summary and verify its tool result succeeded BEFORE emitting final delivery!
          if (latestUser.includes('G3-FOLLOWUP-COMPLETE')) {
            const summaryResult = findToolMessageByCallId(
              req.messages,
              'call_g3_assign_summary',
            );
            if (!summaryResult) {
              return {
                toolCalls: [
                  {
                    id: 'call_g3_assign_summary',
                    name: 'assignment_summary',
                    arguments: {
                      items: [
                        {
                          session_id: supervisorSessionId,
                          summary:
                            '双 Worker 并行施工 + 独立只读 Verifier 返工闭环 + 追加验收通过。',
                          deliverables: [modAFile, modBFile],
                        },
                      ],
                    },
                  },
                ],
              };
            }
            assert.ok(
              !summaryResult
                .toLowerCase()
                .includes('assignment_conclusion_not_recorded') &&
                !summaryResult.toLowerCase().includes('error'),
              `assignment_summary must record conclusion & deliverables cleanly; got: ${summaryResult}`,
            );
            summaryRecordedConfirmed = true;
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: {
                    content:
                      '多会话协作与追加验收全部完成：G3-COLLAB-FINAL-DELIVERED。',
                    end_turn: true,
                  },
                },
              ],
            };
          }

          // Handle Supervisor Round 1 verified report -> Bunny sends follow-up requirement via assignment_send!
          if (
            latestUser.includes('G3-SUPERVISOR-VERIFIED-DELIVERY') &&
            !bunnyFollowupHandled
          ) {
            if (role !== 'tool') {
              bunnyFollowupHandled = true;
              return {
                toolCalls: [
                  {
                    name: 'assignment_send',
                    arguments: {
                      session_id: supervisorSessionId,
                      content:
                        'G3-BUNNY-FOLLOWUP: 请确认交付清单并输出 G3-FOLLOWUP-COMPLETE。',
                      reason: 'supplement',
                    },
                  },
                  {
                    name: 'send_to_user',
                    arguments: {
                      content:
                        '已收到首轮验证交付，向 Supervisor 追加最终清单核对。',
                      end_turn: true,
                    },
                  },
                ],
              };
            }
            return { text: 'Done.' };
          }

          // Dispatch 1 single Supervisor Assignment for the complex 2-worker + verifier task
          if (
            !latestUser.includes('<task-report') &&
            latestUser.includes('RUN-G3-COLLAB')
          ) {
            if (role !== 'tool') {
              const brief = formatSupervisorCollaborationPrompt({
                userWords: '并行实现 module-a 和 module-b 并由独立验证者验收',
                goal: '交付 module-a.txt 和 module-b.txt，经 verifier 验证后汇总交付',
                doneWhen: [
                  'module-a.txt 含 CHECKSUM_HEADER_OK',
                  'module-b.txt 含 MODULE_B_OK',
                  'verifier PASS',
                ],
                authorization: `仅允许在 ${g3Workspace} 写入指定模块文件`,
                existingPlan: `Worker A 仅写 ${modAFile}；Worker B 仅写 ${modBFile}；Verifier 只读核验。`,
                verifierModel: {
                  model: 'custom_provider:w2-mock/w2-verifier-model',
                  effort: 'low',
                },
              });
              return {
                toolCalls: [
                  {
                    name: 'assignment_create',
                    arguments: {
                      title: 'G3多会话并行施工与独立核验',
                      content: `G3-SUPERVISOR-WORK\n${brief}`,
                      user_words: 'RUN-G3-COLLAB',
                      done_when: [
                        'module-a.txt 和 module-b.txt 经独立 verifier 验收通过',
                      ],
                      agent_name: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
                      ...(g3SpaceId ? { space: g3SpaceId } : {}),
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
                    content: '已派发单个 Supervisor 协作任务。',
                    end_turn: true,
                  },
                },
              ],
            };
          }

          // Dispatch a second Supervisor task to verify user stop separation from completion
          if (
            !latestUser.includes('<task-report') &&
            latestUser.includes('RUN-G3-STOP-SEPARATION')
          ) {
            if (role !== 'tool') {
              return {
                toolCalls: [
                  {
                    name: 'assignment_create',
                    arguments: {
                      title: 'G3用户停止对照任务',
                      content: 'G3-STOP-TARGET-WORK',
                      user_words: 'RUN-G3-STOP-SEPARATION',
                      done_when: ['未完成前被用户停止不得宣告成功'],
                      agent_name: NATIVE_BUILTIN_ROLE_NAMES.supervisor,
                      ...(g3SpaceId ? { space: g3SpaceId } : {}),
                    },
                  },
                ],
              };
            }
            const toolOut = fullText.slice(fullText.lastIndexOf('[tool]'));
            const id = /mvs_[a-zA-Z0-9]+/u.exec(toolOut)?.[0];
            if (id) stoppedSupervisorSessionId = id;
            return {
              toolCalls: [
                {
                  name: 'send_to_user',
                  arguments: {
                    content: '已派发待停止对照任务。',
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
                arguments: { content: 'ok', end_turn: true },
              },
            ],
          };
        }

        // Stopped Supervisor target: runs an active child task synchronously so parent Supervisor turn is actively running when user stops it
        if (fullText.includes('G3-STOP-TARGET-WORK')) {
          if (!findToolMessageByCallId(req.messages, 'call_g3_long_child')) {
            return {
              toolCalls: [
                {
                  id: 'call_g3_long_child',
                  name: 'task',
                  arguments: {
                    description: 'Long running child',
                    prompt: 'G3-LONG-CHILD-TARGET',
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
                    run_in_background: false,
                  },
                },
              ],
            };
          }
          return { text: '已启动子任务，等待完成。' };
        }
        if (fullText.includes('G3-LONG-CHILD-TARGET')) {
          stoppedChildStarted.resolve();
          return {
            text: 'should be stopped',
            waitBeforeFinish: stoppedChildGate.promise,
          };
        }

        // Main G3 Supervisor Collaboration Loop
        if (fullText.includes('G3-SUPERVISOR-WORK')) {
          // Handle Bunny assignment_send follow-up
          if (fullText.includes('G3-BUNNY-FOLLOWUP')) {
            return {
              text: `交付清单已核对（${modAFile}, ${modBFile}）：G3-FOLLOWUP-COMPLETE。`,
            };
          }

          // Turn 1: Spawn 2 parallel workers with strictly disjoint write scopes!
          // Worker A runs in background (held by workerAGate so Supervisor ends Turn 1 while Worker A runs,
          // proving parent-turn-ended NEVER prematurely wakes Bunny!), Worker B runs in parallel!
          const wAOut = findToolMessageByCallId(
            req.messages,
            'call_g3_worker_a',
          );
          const wBOut = findToolMessageByCallId(
            req.messages,
            'call_g3_worker_b',
          );
          if (!wAOut && !wBOut) {
            return {
              toolCalls: [
                {
                  id: 'call_g3_worker_a',
                  name: 'task',
                  arguments: {
                    description: 'G3 Worker A (module-a.txt)',
                    prompt: `G3-WORKER-A-ROUND1 file=${modAFile}`,
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
                    run_in_background: true,
                  },
                },
                {
                  id: 'call_g3_worker_b',
                  name: 'task',
                  arguments: {
                    description: 'G3 Worker B (module-b.txt)',
                    prompt: `G3-WORKER-B-WORK file=${modBFile}`,
                    agent_name: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
                    run_in_background: false,
                  },
                },
              ],
            };
          }

          if (wAOut && !workerATaskId) {
            const m = /task_id="([^"]+)"/u.exec(wAOut);
            if (m?.[1]) workerATaskId = m[1];
          }

          // End Turn 1 right after spawning both workers while Worker A still runs in background!
          // reportGate MUST hold back reporting to Bunny until background Worker A completes!
          if (!workerARound1Done) {
            return {
              text: '双 Worker 已并行派发，等待后台 Worker A 完成后进入独立核验。',
            };
          }

          // Turn 2 (woken by Worker A completion): Read Worker A output before running Verifier Round 1
          const wAReadOut = findToolMessageByCallId(
            req.messages,
            'call_g3_worker_a_output',
          );
          if (!wAReadOut && workerATaskId) {
            return {
              toolCalls: [
                {
                  id: 'call_g3_worker_a_output',
                  name: 'task_output',
                  arguments: {
                    task_id: workerATaskId,
                    wait_ms: 5_000,
                  },
                },
              ],
            };
          }

          // Run independent read-only Verifier Round 1 (detects defect on module-a.txt!)
          const verify1Out = findToolMessageByCallId(
            req.messages,
            'call_g3_verify_1',
          );
          if (!verify1Out) {
            return {
              toolCalls: [
                {
                  id: 'call_g3_verify_1',
                  name: 'task',
                  arguments: {
                    description: 'G3 Verifier Round 1',
                    prompt: `G3-VERIFIER-ROUND1 modA=${modAFile} modB=${modBFile}`,
                    agent_name: NATIVE_BUILTIN_ROLE_NAMES.verifier,
                    model: 'custom_provider:w2-mock/w2-verifier-model',
                    effort: 'low',
                    run_in_background: false,
                  },
                },
              ],
            };
          }

          // Owner-only rework via task_append on Worker A -> verify Verifier R1 failed & track NEW activated task_id!
          const reworkAppendOut = findToolMessageByCallId(
            req.messages,
            'call_g3_rework_a',
          );
          if (!reworkAppendOut && !workerAReworkDispatched) {
            assert.ok(
              verify1Out.includes('VERDICT=FAIL') &&
                verify1Out.includes('MISSING_CHECKSUM_HEADER'),
              `Verifier Round 1 must explicitly report defect before rework; got: ${verify1Out}`,
            );
            workerAReworkDispatched = true;
            return {
              toolCalls: [
                {
                  id: 'call_g3_rework_a',
                  name: 'task_append',
                  arguments: {
                    task_id: workerATaskId,
                    content: `G3-WORKER-A-REWORK file=${modAFile}: 补齐 CHECKSUM_HEADER_OK。`,
                  },
                },
              ],
            };
          }
          if (reworkAppendOut && !workerAReworkTaskId) {
            assert.ok(
              reworkAppendOut.includes('mode="activated"'),
              `Owner rework task_append must activate completed Worker A; got: ${reworkAppendOut}`,
            );
            const m = /task_id="([^"]+)"/u.exec(reworkAppendOut);
            if (m?.[1]) workerAReworkTaskId = m[1];
          }

          // Read rework completion output using the NEW task_id returned by task_append!
          const reworkReadOut = findToolMessageByCallId(
            req.messages,
            'call_g3_rework_a_output',
          );
          if (!reworkReadOut && workerAReworkTaskId) {
            return {
              toolCalls: [
                {
                  id: 'call_g3_rework_a_output',
                  name: 'task_output',
                  arguments: {
                    task_id: workerAReworkTaskId,
                    wait_ms: 15_000,
                  },
                },
              ],
            };
          }

          // Verifier Round 2: requires rework task_output to confirm WORKER-A-REWORK-COMPLETE!
          const verify2Out = findToolMessageByCallId(
            req.messages,
            'call_g3_verify_2',
          );
          if (!verify2Out && workerAReworkFinished) {
            assert.ok(
              reworkReadOut?.includes('WORKER-A-REWORK-COMPLETE'),
              `Rework task_output must confirm WORKER-A-REWORK-COMPLETE before Verifier R2; got: ${reworkReadOut}`,
            );
            return {
              toolCalls: [
                {
                  id: 'call_g3_verify_2',
                  name: 'task',
                  arguments: {
                    description: 'G3 Verifier Round 2',
                    prompt: `G3-VERIFIER-ROUND2 modA=${modAFile} modB=${modBFile}`,
                    agent_name: NATIVE_BUILTIN_ROLE_NAMES.verifier,
                    model: 'custom_provider:w2-mock/w2-verifier-model',
                    effort: 'low',
                    run_in_background: false,
                  },
                },
              ],
            };
          }

          // Final verified delivery to Bunny ONLY after Verifier R2 explicitly returns VERDICT=PASS!
          assert.ok(
            verify2Out?.includes('VERDICT=PASS'),
            `Verifier Round 2 must explicitly return VERDICT=PASS before delivery; got: ${verify2Out}`,
          );
          supervisorReportDelivered.resolve();
          return {
            text: `所有并行施工与独立核验均已通过（交付：${modAFile}, ${modBFile}）：G3-SUPERVISOR-VERIFIED-DELIVERY。`,
          };
        }

        // Worker A: Round 1 writes draft missing header; Rework reads then overwrites with CHECKSUM_HEADER_OK!
        if (fullText.includes('G3-WORKER-A-REWORK')) {
          if (!findToolMessageByCallId(req.messages, 'call_g3_wa_read_r2')) {
            return {
              toolCalls: [
                {
                  id: 'call_g3_wa_read_r2',
                  name: 'read',
                  arguments: { path: modAFile },
                },
              ],
            };
          }
          if (!findToolMessageByCallId(req.messages, 'call_g3_wa_write_r2')) {
            return {
              toolCalls: [
                {
                  id: 'call_g3_wa_write_r2',
                  name: 'write',
                  arguments: {
                    path: modAFile,
                    content: 'CHECKSUM_HEADER_OK\nMODULE_A_BODY\n',
                  },
                },
              ],
            };
          }
          workerAReworkFinished = true;
          return { text: 'WORKER-A-REWORK-COMPLETE' };
        }
        if (fullText.includes('G3-WORKER-A-ROUND1')) {
          if (role !== 'tool') {
            workerAStarted.resolve();
            return {
              toolCalls: [
                {
                  id: 'call_g3_wa_write_r1',
                  name: 'write',
                  arguments: {
                    path: modAFile,
                    content: 'MODULE_A_DRAFT_WITHOUT_HEADER\n',
                  },
                },
              ],
              waitBeforeFinish: workerAGate.promise,
            };
          }
          workerARound1Done = true;
          return { text: 'WORKER-A-ROUND1-WRITTEN' };
        }

        // Worker B: writes module-b.txt in disjoint scope
        if (fullText.includes('G3-WORKER-B-WORK')) {
          if (role !== 'tool') {
            return {
              toolCalls: [
                {
                  id: 'call_g3_wb_write',
                  name: 'write',
                  arguments: {
                    path: modBFile,
                    content: 'MODULE_B_OK\n',
                  },
                },
              ],
            };
          }
          return { text: 'WORKER-B-WRITTEN' };
        }

        // Independent Read-Only Verifier Rounds 1 & 2 (reads actual files on disk via `read` tool!)
        if (fullText.includes('G3-VERIFIER-ROUND1')) {
          assert.equal(req.model, 'w2-verifier-model');
          if (role !== 'tool') {
            verifierRound = 1;
            return {
              toolCalls: [
                {
                  id: 'call_v1_read_a',
                  name: 'read',
                  arguments: { path: modAFile },
                },
                {
                  id: 'call_v1_read_b',
                  name: 'read',
                  arguments: { path: modBFile },
                },
              ],
            };
          }
          const aContent =
            findToolMessageByCallId(req.messages, 'call_v1_read_a') ?? '';
          const bContent =
            findToolMessageByCallId(req.messages, 'call_v1_read_b') ?? '';
          assert.ok(!aContent.includes('CHECKSUM_HEADER_OK'));
          assert.ok(bContent.includes('MODULE_B_OK'));
          return {
            text: 'VERDICT=FAIL: module-a.txt MISSING_CHECKSUM_HEADER; module-b.txt OK.',
          };
        }

        if (fullText.includes('G3-VERIFIER-ROUND2')) {
          assert.equal(req.model, 'w2-verifier-model');
          if (role !== 'tool') {
            verifierRound = 2;
            return {
              toolCalls: [
                {
                  id: 'call_v2_read_a',
                  name: 'read',
                  arguments: { path: modAFile },
                },
                {
                  id: 'call_v2_read_b',
                  name: 'read',
                  arguments: { path: modBFile },
                },
              ],
            };
          }
          const aContent =
            findToolMessageByCallId(req.messages, 'call_v2_read_a') ?? '';
          const bContent =
            findToolMessageByCallId(req.messages, 'call_v2_read_b') ?? '';
          assert.ok(aContent.includes('CHECKSUM_HEADER_OK'));
          assert.ok(bContent.includes('MODULE_B_OK'));
          return {
            text: 'VERDICT=PASS: both module-a.txt and module-b.txt verified clean.',
          };
        }

        return { text: 'ok' };
      });

      const g3Server = await startCoreServer({
        dataDir: g3Dir,
        defaultWorkspaceDir: g3Workspace,
        runtimeMode: 'live',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      try {
        await rawHttpRequest({
          port: g3Server.port,
          method: 'PUT',
          path: '/v1/settings',
          headers: authHeaders(g3Server.ownerToken, g3Server.port),
          body: JSON.stringify({
            kind: 'models',
            roles: {
              bunny: {
                providerId: 'custom_provider:w2-mock',
                modelId: 'w2-bunny-model',
              },
              planner: {
                providerId: 'custom_provider:w2-mock',
                modelId: 'w2-planner-reasoner',
              },
              worker: {
                providerId: 'custom_provider:w2-mock',
                modelId: 'w2-worker-cheap',
              },
              detail: { inheritWorker: true },
            },
          }),
        });
        const g3Host = g3Server.engine.getLiveRuntimeHost();
        assert.ok(g3Host);
        g3SpaceId = await createBunnyWorklineViaHost(
          g3Server,
          'W2-G3-Collab',
          'Verify #34 multi-session collaboration',
        );

        // Launch single Supervisor Assignment
        await rawHttpRequest({
          port: g3Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g3Server.ownerToken, g3Server.port),
          body: JSON.stringify({
            requestId: 'req-w2-g3-collab',
            deliveryMode: 'send',
            text: 'RUN-G3-COLLAB',
            attachments: [],
            folders: [],
          }),
        });

        // Wait until background Worker A is actively running in-flight (bounded timeout)
        await waitUntil(
          () => Boolean(supervisorSessionId),
          'Supervisor assignment sessionId',
          15_000,
        );
        await withTimeout(
          workerAStarted.promise,
          20_000,
          'Worker A to start in background',
        );

        // While Supervisor's parent turn has ended and Worker A is still running:
        // 1. Assert Bunny has NOT been prematurely woken!
        assert.equal(
          supervisorBunnyWakes,
          0,
          'Parent turn ending while child Worker A is running must NOT prematurely wake Bunny',
        );

        // 2. Create genuine concurrent overlap between a user turn and Supervisor's background completion report:
        //    Start CONCURRENT-USER-PING (held open in Bunny's active turn), release Worker A so the full
        //    Verifier R1 -> Rework -> Verifier R2 -> Supervisor report finishes and enters Bunny's queue
        //    WHILE CONCURRENT-USER-PING is still in-flight, then release the user turn and verify BOTH survive!
        const concurrentUserPost = rawHttpRequest({
          port: g3Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g3Server.ownerToken, g3Server.port),
          body: JSON.stringify({
            requestId: 'req-w2-g3-concurrent-ping',
            deliveryMode: 'send',
            text: 'CONCURRENT-USER-PING',
            attachments: [],
            folders: [],
          }),
        });
        // Prevent an early HTTP failure from surfacing as an unhandled rejection before await
        concurrentUserPost.catch(() => undefined);
        await withTimeout(
          concurrentUserTurnStarted.promise,
          15_000,
          'concurrent user turn to enter Bunny LLM handler',
        );

        // Release Worker A while CONCURRENT-USER-PING is actively running in Bunny!
        workerAGate.resolve();
        await withTimeout(
          supervisorReportDelivered.promise,
          30_000,
          'Supervisor verified report to emit while concurrent user turn is active',
        );
        // Allow brief overlap window so report enters runtime delivery queue before releasing user turn
        await new Promise((r) => setTimeout(r, 150));
        concurrentUserTurnGate.resolve();
        const concurrentUserRes = await concurrentUserPost;
        assert.ok(
          concurrentUserRes.status === 200 || concurrentUserRes.status === 202,
          `Expected concurrent user POST to succeed; got HTTP ${concurrentUserRes.status}`,
        );

        await waitUntil(
          () =>
            g3Server.engine
              .getSnapshot()
              .state.bunny.messages.some((m) =>
                msgText(m).includes('CONCURRENT-USER-PONG'),
              ) &&
            g3Server.engine
              .getSnapshot()
              .state.bunny.messages.some((m) =>
                msgText(m).includes('G3-COLLAB-FINAL-DELIVERED'),
              ),
          'both concurrent user reply and full multi-session collaboration delivery to complete',
          40_000,
        );
        await g3Server.engine.waitForIdle();
        assert.equal(
          summaryRecordedConfirmed,
          true,
          'Bunny assignment_summary tool result must succeed before final delivery',
        );

        // Verify real workspace deliverables on disk
        assert.ok(
          readFileSync(modAFile, 'utf8').includes('CHECKSUM_HEADER_OK'),
        );
        assert.ok(readFileSync(modBFile, 'utf8').includes('MODULE_B_OK'));
        assert.equal(
          verifierRound,
          2,
          'Independent verifier must have executed both fail and re-verify pass rounds',
        );
        assert.ok(workerATaskId && workerAReworkTaskId);
        assert.notEqual(
          workerAReworkTaskId,
          workerATaskId,
          'Owner rework via task_append (activated) must return and track a NEW task_id',
        );
        assert.equal(
          supervisorBunnyWakes,
          2,
          `Supervisor must wake Bunny exactly 2 times (initial verified delivery + post-followup delivery); got ${supervisorBunnyWakes}`,
        );
        // Verify concurrent user message & background delivery both survived in Bunny conversation
        const bunnyMsgs = g3Server.engine.getSnapshot().state.bunny.messages;
        assert.equal(
          bunnyMsgs.filter((m) => msgText(m).includes('CONCURRENT-USER-PONG'))
            .length,
          1,
        );
        assert.equal(
          bunnyMsgs.filter((m) =>
            msgText(m).includes('G3-COLLAB-FINAL-DELIVERED'),
          ).length,
          1,
        );

        // Verify user stop separation from completion on a second Supervisor Assignment
        await rawHttpRequest({
          port: g3Server.port,
          method: 'POST',
          path: '/v1/conversations/bunny/messages',
          headers: authHeaders(g3Server.ownerToken, g3Server.port),
          body: JSON.stringify({
            requestId: 'req-w2-g3-stop-sep',
            deliveryMode: 'send',
            text: 'RUN-G3-STOP-SEPARATION',
            attachments: [],
            folders: [],
          }),
        });
        await waitUntil(
          () => Boolean(stoppedSupervisorSessionId),
          'second Supervisor sessionId',
          15_000,
        );
        await withTimeout(
          stoppedChildStarted.promise,
          20_000,
          'second Supervisor background child to start',
        );

        const stopRes = await rawHttpRequest({
          port: g3Server.port,
          method: 'POST',
          path: `/v1/tasks/${encodeURIComponent(stoppedSupervisorSessionId)}/stop`,
          headers: authHeaders(g3Server.ownerToken, g3Server.port),
        });
        assert.equal(stopRes.status, 204);
        stoppedChildGate.resolve();
        // Wait for native assignment status to settle in runtime (catching any late child completion notifications)
        let nativeStoppedRow:
          | { readonly state: string; readonly completionState?: string }
          | undefined;
        await waitUntil(
          async () => {
            const statuses =
              await g3Host.cliService.listBunnyAssignmentStatuses('bunny', 50);
            const row = statuses.find(
              (s) => s.sessionId === stoppedSupervisorSessionId,
            );
            if (row && row.state !== 'running' && row.state !== 'queued') {
              nativeStoppedRow = row;
              return true;
            }
            return false;
          },
          'native runtime to settle stopped Supervisor assignment status',
          15_000,
        );
        await new Promise((r) => setTimeout(r, 400));
        await g3Server.engine.waitForIdle();
        assert.notEqual(
          nativeStoppedRow?.state,
          'completed',
          `Native runtime assignment must NEVER report completed after user stop; got: ${JSON.stringify(nativeStoppedRow)}`,
        );
        assert.notEqual(
          nativeStoppedRow?.completionState,
          'completed',
          `Native runtime completionState must NEVER be completed after user stop; got: ${JSON.stringify(nativeStoppedRow)}`,
        );

        const stoppedTask = g3Server.engine
          .listTasks()
          .find((t) => t.id === stoppedSupervisorSessionId);
        assert.equal(
          stoppedTask?.state,
          'stopped',
          'User-stopped Supervisor Assignment must remain stopped, NEVER completed',
        );
        assert.equal(
          stoppedSupervisorWakes,
          0,
          'User-stopped Supervisor Assignment must NOT deliver a completion report to Bunny',
        );

        pass(
          'Issue #34 multi-session collaboration (1 Supervisor -> 2 parallel disjoint Workers -> read-only Verifier fail/rework/pass -> NEW task_id -> overlapping concurrent user chat -> assignment_send/summary -> native stop separation) verified',
        );
      } finally {
        workerAGate.resolve();
        concurrentUserTurnGate.resolve();
        stoppedChildGate.resolve();
        await g3Server.close().catch(() => undefined);
      }
    }

    // =========================================================================
    // CHECK GROUP 4: Zero-Touch ~/.minimax & Isolated Cleanup Verification
    // =========================================================================
    const homeMinimaxAfter = snapshotHomeMinimaxState(homeMinimaxDir);
    assert.deepEqual(
      homeMinimaxAfter,
      homeMinimaxBefore,
      '~/.minimax root entries, key config files, and agents/plugins entries must remain completely untouched',
    );
    pass(
      'Zero-touch ~/.minimax root/config/agents/plugins & isolated dataDir verified',
    );

    mockLlm.throwIfFatal();
    console.log(
      `\n[tiny-bunny] W2-W4 Roles, Planning Handoff & Multi-Session Collaboration verification PASSED (${checks.length} check groups).`,
    );
  } finally {
    activeFatalErrorCheck = undefined;
    globalThis.fetch = originalFetch;
    await mockLlm.close().catch(() => undefined);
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

runW2RolesCollabVerify()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error(
      '[tiny-bunny] W2-W4 Roles, Planning Handoff & Multi-Session Collaboration verification FAILED:',
      error,
    );
    process.exit(1);
  });
