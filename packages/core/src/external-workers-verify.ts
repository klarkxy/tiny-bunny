import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import type {
  ExternalBackendId,
  ExternalWorkerTargetSpec,
  ModelSettings,
  PermissionReply,
  WorkerSettings,
} from '@tiny-bunny/shared-contract';
import { enforceZeroTelemetryEnvironment } from './data-dir.js';
import type { RunnableCliModelCatalog } from './server/cli-account-service.js';
import { HttpError } from './server/validation.js';
import { collectWorktreeDiffStatSafe } from './swarm/index.js';
import {
  AcpWorkerAdapter,
  type AdapterStreamEvent,
  assertSafeExtraArgsForBackend,
  BuiltinPiWorkerDriver,
  ClaudeBareAdapter,
  CodexAppServerAdapter,
  createDefaultExternalAdapters,
  createDefaultWorkerConcurrencyConfig,
  createDefaultWorkerSettings,
  defaultIsPidAlive,
  type ExternalAgentAdapter,
  ExternalAgentWorkerDriver,
  ExternalProcessPool,
  isAbsolutePathEntryForPlatform,
  isMutatingToolRequest,
  isValidExternalBackendId,
  type ManagedProcessHandle,
  normalizeSafeRelativePath,
  probeExternalCommand,
  redactWorkerText,
  resolveWindowsPowerShellPath,
  resolveWindowsSafeCommand,
  resolveWindowsSystemRoot,
  resolveWindowsTaskkillPath,
  sanitizeRedactedStderrTail,
  sanitizeStoredWorkerSettings,
  synthesizeFallbackWorktreeDiff,
  toPublicExternalWorkerProbe,
  validateWorkerConcurrencyConfig,
  validateWorkerProfile,
  WindowsSafeProcessManager,
  WorkerConcurrencyScheduler,
  type WorkerDriverHooks,
  type WorkerPermissionRequest,
  WorkerService,
} from './workers/index.js';

const HOST_ISOLATION_ENV_KEYS = [
  'MINIMAX_DATA_DIR',
  'TINY_BUNNY_DATA_DIR',
  'MINIMAX_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_OAUTH_TOKEN',
  'ANTHROPIC_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
] as const;

let isolatedGitConfigPath: string | undefined;

function scrubInheritedEnvironment(): void {
  for (const key of HOST_ISOLATION_ENV_KEYS) {
    delete process.env[key];
    if (process.platform === 'win32') {
      const lower = key.toLowerCase();
      for (const existing of Object.keys(process.env)) {
        if (existing.toLowerCase() === lower) {
          delete process.env[existing];
        }
      }
    }
  }
}

function buildCleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of HOST_ISOLATION_ENV_KEYS) {
    delete env[key];
  }
  if (isolatedGitConfigPath) {
    env.GIT_CONFIG_GLOBAL = isolatedGitConfigPath;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function runGitChecked(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: buildCleanGitEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function resolveTempRoot(): string {
  if (process.platform === 'win32' && existsSync('H:\\Temp')) {
    const devDir = path.join('H:\\Temp', 'tiny-bunny-dev');
    mkdirSync(devDir, { recursive: true });
    return devDir;
  }
  return os.tmpdir();
}

function resolveAcpSdkModuleUrl(): string {
  const candidates = [
    path.resolve(
      process.cwd(),
      'node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js',
    ),
    path.resolve(
      import.meta.dirname,
      '../../node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js',
    ),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return pathToFileURL(candidate).href;
    }
  }
  throw new Error(
    `Unable to locate @agentclientprotocol/sdk dist entry in: ${candidates.join(', ')}`,
  );
}

function resolveRealNodeExecutable(): string {
  if (typeof process.versions.electron !== 'string') {
    return process.execPath;
  }
  const pathVar = process.env.PATH ?? process.env.Path ?? '';
  const delim = process.platform === 'win32' ? ';' : ':';
  const binName = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of pathVar.split(delim)) {
    const clean = dir.trim().replace(/^"|"$/gu, '');
    if (!clean) continue;
    const candidate = path.join(clean, binName);
    if (existsSync(candidate)) return candidate;
  }
  return process.execPath;
}

function writeFakeExecutable(
  dir: string,
  baseName: string,
  mjsSource: string,
  options?: { readonly wrapCmdShimOnWin?: boolean },
): {
  readonly command: string;
  readonly baseArgs: readonly string[];
  readonly scriptPath: string;
  readonly nodeExecutable: string;
} {
  const scriptPath = path.join(dir, `${baseName}.mjs`);
  writeFileSync(scriptPath, mjsSource, 'utf8');
  const nodeExe = resolveRealNodeExecutable();

  if (process.platform === 'win32' && options?.wrapCmdShimOnWin) {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    const shimBody = [
      '@ECHO off',
      'SETLOCAL',
      `node "%~dp0\\${baseName}.mjs" %*`,
      '',
    ].join('\r\n');
    writeFileSync(cmdPath, shimBody, 'utf8');
    return {
      command: cmdPath,
      baseArgs: [],
      scriptPath,
      nodeExecutable: nodeExe,
    };
  }

  if (process.platform !== 'win32' && options?.wrapCmdShimOnWin) {
    const shPath = path.join(dir, baseName);
    writeFileSync(
      shPath,
      `#!/bin/sh\nexec "${nodeExe}" "${scriptPath}" "$@"\n`,
      'utf8',
    );
    chmodSync(shPath, 0o755);
    return {
      command: shPath,
      baseArgs: [],
      scriptPath,
      nodeExecutable: nodeExe,
    };
  }

  return {
    command: nodeExe,
    baseArgs: [scriptPath],
    scriptPath,
    nodeExecutable: nodeExe,
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 30,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

function createFakeAcpServerScript(acpSdkUrl: string): string {
  return `
import { Readable, Writable } from 'node:stream';
import {
  agent,
  AGENT_METHODS,
  CLIENT_METHODS,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from ${JSON.stringify(acpSdkUrl)};

const argv = process.argv.slice(2);
const mode = process.env.FAKE_ACP_MODE || 'normal';
if (argv.includes('--version')) {
  if (mode === 'probe_fail_with_secret') {
    // 36-char prefix ("Version probe exited with status 1: ") + 190 P's + 1 space = 227,
    // so the 32-char FAKE_SECRET_EXTRA spans 227..259 in the combined reason string.
    const pad = 'P'.repeat(190);
    process.stderr.write(pad + ' ' + (process.env.FAKE_SECRET_EXTRA || '') + '\\n');
    process.exit(1);
  }
  process.stdout.write('fake-acp 1.4.2\\n');
  process.exit(0);
}

if (mode === 'crash_on_init') {
  process.stderr.write('fatal startup crash before initialize\\n');
  process.exit(42);
}
if (mode === 'crash_on_init_with_secret') {
  // 51-char prefix ("ACP subprocess exited during initialize (code=42): ") + 170 X's + 1 space = 222,
  // so the 32-char FAKE_SECRET_EXTRA spans 222..254 in the combined error string.
  const pad = 'X'.repeat(170);
  process.stderr.write(pad + ' ' + (process.env.FAKE_SECRET_EXTRA || '') + '\\n');
  process.exit(42);
}

// Emit stray non-JSON startup banners on stdout BEFORE JSON-RPC messages (#340 #3).
if (process.env.FAKE_ACP_EMIT_BANNER === '1') {
  process.stdout.write('Loaded cached credentials.\\n');
  process.stdout.write('[startup] Windows ANSI-free banner line\\n');
}

const app = agent({ name: 'fake-acp-server' });
let currentModel = 'gemini-2.5-flash';
let currentEffort = 'medium';
let currentMode = 'workspace-write';
let receivedClientCaps = null;
let receivedMcpServers = [];
const cancelledSessions = new Set();

app.onRequest(AGENT_METHODS.initialize, ({ params }) => {
  receivedClientCaps = params.clientCapabilities ?? null;
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'fake-acp', version: '1.4.2' },
    agentCapabilities: { loadSession: true },
    authMethods: [{ id: 'api-key', name: 'API Key' }],
  };
});

app.onRequest(AGENT_METHODS.session_new, ({ params }) => {
  receivedMcpServers = params.mcpServers ?? [];
  if (mode === 'auth_required') {
    throw new RequestError(-32000, 'Auth required: missing C:\\\\Users\\\\secret\\\\token.json');
  }
  if (mode === 'gemini_401') {
    throw new RequestError(401, 'Unauthorized gemini token');
  }
  if (mode === 'gemini_429') {
    throw new RequestError(429, 'Quota exhausted; retry after 2s');
  }
  const configOptions =
    mode === 'no_config_32601'
      ? undefined
      : mode === 'only_ask_mode'
        ? [
            {
              id: 'mode',
              name: 'Mode',
              type: 'select',
              category: 'mode',
              currentValue: 'workspace-write',
              options: [
                { value: 'workspace-write', name: 'Write' },
                { value: 'ask', name: 'Ask' },
              ],
            },
          ]
        : [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              category: 'model',
              currentValue: currentModel,
              options: [
                { value: 'gemini-2.5-flash', name: 'Flash' },
                { value: 'gemini-2.5-pro', name: 'Pro' },
              ],
            },
            {
              id: 'thought_level',
              name: 'Thinking Effort',
              type: 'select',
              category: 'thought_level',
              currentValue: currentEffort,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
            {
              id: 'mode',
              name: 'Mode',
              type: 'select',
              category: 'mode',
              currentValue: currentMode,
              options: [
                { value: 'workspace-write', name: 'Write' },
                { value: 'read-only', name: 'Read Only' },
              ],
            },
          ];
  return {
    sessionId: 'acp-sess-1',
    ...(configOptions ? { configOptions } : {}),
  };
});

app.onRequest(AGENT_METHODS.session_load, async ({ params, client }) => {
  // Emit a historical replay chunk during session/load; adapter MUST suppress it (#343 #8)!
  await client.notify(CLIENT_METHODS.session_update, {
    sessionId: params.sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'STALE_REPLAY_SHOULD_BE_SUPPRESSED ' },
    },
  });
  // Also emit a raw mixed grouped+ungrouped config_option_update line directly on stdout (#343 #4)!
  process.stdout.write(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              category: 'model',
              currentValue: 'gemini-2.5-pro',
              options: [
                { group: 'featured', name: 'Featured', options: [{ value: 'gemini-2.5-pro', name: 'Pro' }] },
                { value: 'gemini-2.5-flash', name: 'Flash' },
              ],
            },
          ],
        },
      },
    }) + '\\n',
  );
  return {
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        currentValue: currentModel,
        options: [
          { value: 'gemini-2.5-flash', name: 'Flash' },
          { value: 'gemini-2.5-pro', name: 'Pro' },
        ],
      },
    ],
    _meta: { loaded: params.sessionId },
  };
});

app.onRequest(AGENT_METHODS.session_set_config_option, ({ params }) => {
  if (mode === 'no_config_32601' || mode === 'readonly_switch_fails') {
    throw RequestError.methodNotFound(AGENT_METHODS.session_set_config_option);
  }
  if (mode === 'readonly_switch_unconfirmed') {
    // Return success WITHOUT confirming mode option in configOptions (must fail closed!).
    return {
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          category: 'model',
          currentValue: currentModel,
          options: [{ value: 'gemini-2.5-flash', name: 'Flash' }],
        },
      ],
    };
  }
  if (params.configId === 'model') currentModel = String(params.value);
  if (params.configId === 'thought_level') currentEffort = String(params.value);
  if (params.configId === 'mode') currentMode = String(params.value);
  return {
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        currentValue: currentModel,
        options: [
          { value: 'gemini-2.5-flash', name: 'Flash' },
          { value: 'gemini-2.5-pro', name: 'Pro' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Effort',
        type: 'select',
        category: 'thought_level',
        currentValue: currentEffort,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        type: 'select',
        category: 'mode',
        currentValue: currentMode,
        options: [
          { value: 'workspace-write', name: 'Write' },
          { value: 'read-only', name: 'Read Only' },
        ],
      },
    ],
  };
});

app.onRequest(AGENT_METHODS.session_set_mode, ({ params }) => {
  if (mode === 'readonly_switch_fails') {
    throw new RequestError(-32602, 'Mode switch rejected by agent');
  }
  currentMode = String(params.modeId || currentMode);
  return {};
});

app.onNotification(AGENT_METHODS.session_cancel, ({ params }) => {
  cancelledSessions.add(params.sessionId);
});

app.onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
  const sid = params.sessionId;
  const promptText = params.prompt?.[0]?.type === 'text' ? params.prompt[0].text : '';

  if (mode === 'dump_env_and_argv') {
    await client.notify(CLIENT_METHODS.session_update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: JSON.stringify({
            argv: process.argv.slice(2),
            env: process.env,
          }),
        },
      },
    });
    return { stopReason: 'end_turn' };
  }

  if (mode === 'full_stream_and_perms') {
    // Assert honest clientCapabilities
    if (
      receivedClientCaps?.fs?.readTextFile !== false ||
      receivedClientCaps?.fs?.writeTextFile !== false ||
      receivedClientCaps?.terminal !== false
    ) {
      throw new Error('Unexpected dishonest clientCapabilities: ' + JSON.stringify(receivedClientCaps));
    }

    await client.notify(CLIENT_METHODS.session_update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Analyzing request... ' },
      },
    });
    await client.notify(CLIENT_METHODS.session_update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect workspace', priority: 'high', status: 'completed' },
          { content: 'Apply edit', priority: 'medium', status: 'in_progress' },
        ],
      },
    });
    await client.notify(CLIENT_METHODS.session_update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Edit src/app.ts',
        name: 'edit',
        kind: 'edit',
        status: 'in_progress',
        rawInput: { path: 'src/app.ts' },
      },
    });

    // Reverse permission #1: offer allow_always FIRST to verify adapter strictly chooses allow_once!
    const perm1 = await client.request(CLIENT_METHODS.session_request_permission, {
      sessionId: sid,
      toolCall: {
        toolCallId: 'tc-1',
        title: 'Edit src/app.ts',
        name: 'edit',
        kind: 'edit',
        locations: [{ path: 'src/app.ts' }],
      },
      options: [
        { optionId: 'opt-allow-always', name: 'Allow Always', kind: 'allow_always' },
        { optionId: 'opt-allow-once', name: 'Allow Once', kind: 'allow_once' },
        { optionId: 'opt-reject-once', name: 'Deny', kind: 'reject_once' },
      ],
    });

    // Reverse permission #2: expect deny!
    const perm2 = await client.request(CLIENT_METHODS.session_request_permission, {
      sessionId: sid,
      toolCall: {
        toolCallId: 'tc-2',
        title: 'Run shell rm',
        name: 'bash',
        kind: 'execute',
      },
      options: [
        { optionId: 'opt-allow-once-2', name: 'Allow Once', kind: 'allow_once' },
        { optionId: 'opt-reject-once-2', name: 'Deny', kind: 'reject_once' },
      ],
    });

    await client.notify(CLIENT_METHODS.session_update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'patched src/app.ts' } },
          { type: 'diff', path: 'src/app.ts', oldText: 'const x = 1;', newText: 'const x = 2;' },
        ],
      },
    });

    await client.notify(CLIENT_METHODS.session_update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'usage_update',
        used: 420,
        size: 128000,
        cost: { amount: 0.0125, currency: 'USD' },
        _meta: { inputTokens: 300, outputTokens: 120 },
      },
    });

    const summary = JSON.stringify({
      model: currentModel,
      effort: currentEffort,
      mcpCount: receivedMcpServers.length,
      perm1: perm1.outcome,
      perm2: perm2.outcome,
      prompt: promptText,
    });
    await client.notify(CLIENT_METHODS.session_update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: summary },
      },
    });
    return { stopReason: 'end_turn' };
  }

  if (mode === 'readonly_perm' || mode === 'timeout_perm') {
    const perm = await client.request(CLIENT_METHODS.session_request_permission, {
      sessionId: sid,
      toolCall: {
        toolCallId: 'tc-ro',
        title: 'Write secret.ts',
        name: 'edit',
        kind: 'edit',
      },
      options: [
        { optionId: 'opt-allow-once', name: 'Allow Once', kind: 'allow_once' },
        { optionId: 'opt-reject-once', name: 'Deny', kind: 'reject_once' },
      ],
    });
    await client.notify(CLIENT_METHODS.session_update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'PERM_RESULT:' + JSON.stringify(perm.outcome) },
      },
    });
    return { stopReason: 'end_turn' };
  }

  if (mode === 'cancel_during_perm') {
    const perm = await client.request(CLIENT_METHODS.session_request_permission, {
      sessionId: sid,
      toolCall: {
        toolCallId: 'tc-cancel',
        title: 'Long command',
        name: 'bash',
        kind: 'execute',
      },
      options: [
        { optionId: 'opt-allow-once', name: 'Allow Once', kind: 'allow_once' },
        { optionId: 'opt-reject-once', name: 'Deny', kind: 'reject_once' },
      ],
    });
    await client.notify(CLIENT_METHODS.session_update, {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'CANCEL_PERM:' + JSON.stringify(perm.outcome) },
      },
    });
    // Wait until session/cancel arrives or killed.
    const deadline = Date.now() + 5000;
    while (!cancelledSessions.has(sid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return { stopReason: 'cancelled' };
  }

  await client.notify(CLIENT_METHODS.session_update, {
    sessionId: sid,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'OK:' + mode + ':' + currentModel + ':' + currentMode + ':' + argv.join(',') },
    },
  });
  return { stopReason: 'end_turn' };
});

const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
const conn = app.connect(stream);
await conn.closed;
`;
}

function createFakeCodexAppServerScript(): string {
  return `
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('codex-cli 0.179.0\\n');
  process.exit(0);
}

// Emit startup noise to test resilient pre-filter.
process.stdout.write('codex app-server warming up...\\n');

let threadCounter = 0;
let turnCounter = 0;
const activeTurns = new Map();
const threadConfigs = new Map();
const pendingApprovals = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (!msg.method && msg.id && pendingApprovals.has(msg.id)) {
    const resolveApproval = pendingApprovals.get(msg.id);
    pendingApprovals.delete(msg.id);
    resolveApproval(msg.error ? { __rpcError: msg.error } : (msg.result || {}));
    return;
  }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake-codex', version: '0.179.0' }, pid: process.pid } });
    return;
  }
  if (msg.method === 'initialized') {
    return;
  }
  if (msg.method === 'thread/start') {
    threadCounter += 1;
    const threadId = 'thr-' + threadCounter;
    threadConfigs.set(threadId, {
      sandbox: msg.params?.sandbox,
      approvalPolicy: msg.params?.approvalPolicy,
      cwd: msg.params?.cwd,
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId, cwd: msg.params?.cwd } } });
    return;
  }
  if (msg.method === 'thread/resume') {
    const threadId = msg.params?.threadId || ('thr-' + (++threadCounter));
    if (threadId === 'thr-missing-not-found') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32004, message: 'thread not found: ' + threadId },
      });
      return;
    }
    if (threadId === 'thr-resume-timeout-error') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: 'upstream request timed out while loading thread' },
      });
      return;
    }
    if (threadId === 'thr-foreign-workspace') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          thread: { id: threadId, cwd: '/foreign/other-worktree' },
          cwd: '/foreign/other-worktree',
        },
      });
      return;
    }
    if (threadId === 'thr-missing-cwd') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          thread: { id: threadId },
        },
      });
      return;
    }
    const existing = threadConfigs.get(threadId);
    const boundCwd = existing?.cwd ?? msg.params?.cwd;
    threadConfigs.set(threadId, {
      sandbox: msg.params?.sandbox,
      approvalPolicy: msg.params?.approvalPolicy,
      cwd: boundCwd,
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId, cwd: boundCwd }, cwd: boundCwd } });
    return;
  }
  if (msg.method === 'turn/start') {
    turnCounter += 1;
    const threadId = msg.params?.threadId;
    const turnId = 'turn-' + turnCounter;
    const promptText = msg.params?.input?.[0]?.text || '';
    const cfg = threadConfigs.get(threadId) || {};
    const turnSandboxPolicyType = msg.params?.sandboxPolicy?.type || 'missing';
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId } } });

    if (promptText.includes('UNKNOWN_SERVER_METHOD')) {
      const state = { threadId, turnId, done: false };
      activeTurns.set(turnId, state);
      const reqId = 'srv-unknown-' + turnId;
      pendingApprovals.set(reqId, (res) => {
        state.done = true;
        activeTurns.delete(turnId);
        const code = res?.__rpcError?.code ?? 'no_error';
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, delta: 'UNKNOWN_METHOD_ERROR_CODE=' + String(code) },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed' } },
        });
      });
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'item/tool/call',
        params: { threadId, turnId, tool: 'custom_dynamic_tool' },
      });
      return;
    }

    if (promptText.includes('CRASH_NOW')) {
      setTimeout(() => {
        process.stderr.write('simulated crash\\n');
        process.exit(99);
      }, 40);
      return;
    }

    if (promptText.includes('HANG_INTERRUPT')) {
      const state = { threadId, turnId, hangInterrupt: true, done: false };
      activeTurns.set(turnId, state);
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'hanging:' + process.pid } });
      return;
    }

    if (promptText.includes('AMBIGUOUS_APPROVAL')) {
      const state = { threadId, turnId, done: false };
      activeTurns.set(turnId, state);
      setTimeout(() => {
        const reqId = 'srv-req-ambig-' + turnId;
        pendingApprovals.set(reqId, (res) => {
          state.done = true;
          activeTurns.delete(turnId);
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'AMBIG_DECISION=' + (res.decision || 'missing') } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
        });
        // Deliberately omit turnId while two observers share threadId (#355 #7).
        send({
          jsonrpc: '2.0',
          id: reqId,
          method: 'item/commandExecution/requestApproval',
          params: { threadId, command: 'echo ambig' },
        });
      }, 60);
      return;
    }

    if (promptText.includes('DUMP_ENV_AND_ARGV')) {
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: {
          threadId,
          turnId,
          delta: JSON.stringify({ argv, env: process.env }),
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'completed' } },
      });
      return;
    }

    if (promptText.includes('IGNORE_INTERRUPT')) {
      const state = { threadId, turnId, ignoreInterrupt: true, done: false };
      activeTurns.set(turnId, state);
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'stuck:' + process.pid } });
      return;
    }

    if (promptText.includes('LONG_TURN')) {
      const state = { threadId, turnId, steered: [], timer: null, done: false };
      activeTurns.set(turnId, state);
      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, delta: 'Thinking on long turn...' } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'started:' + process.pid } });
      state.timer = setTimeout(() => {
        if (state.done) return;
        state.done = true;
        activeTurns.delete(turnId);
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, delta: ':steered=' + state.steered.join('|') } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      }, 2500);
      return;
    }

    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'turn/plan/updated', params: { threadId, turnId, plan: [{ step: 'Run check', status: 'completed' }] } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'PID=' + process.pid + ';CWD=' + process.cwd() + ';SANDBOX=' + cfg.sandbox + ';SANDBOX_POLICY=' + turnSandboxPolicyType + ';APPROVAL=' + cfg.approvalPolicy + ';PROMPT=' + promptText } });
      send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: { inputTokens: 111, outputTokens: 22 } } } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    }, 80);
    return;
  }
  if (msg.method === 'turn/steer') {
    const turnId = msg.params?.turnId;
    const state = activeTurns.get(turnId);
    if (state && !state.done) {
      state.steered.push(msg.params?.input?.[0]?.text || '');
      if (state.timer) clearTimeout(state.timer);
      state.done = true;
      activeTurns.delete(turnId);
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: state.threadId, turnId, delta: ':steered=' + state.steered.join('|') } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: state.threadId, turn: { id: turnId, status: 'completed' } } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: false } });
    return;
  }
  if (msg.method === 'turn/interrupt') {
    const turnId = msg.params?.turnId;
    const state = activeTurns.get(turnId);
    if (state?.hangInterrupt) {
      // Deliberately never respond to turn/interrupt to verify bounded cancelGraceMs timeout (#355 #7).
      return;
    }
    if (state?.ignoreInterrupt) {
      send({ jsonrpc: '2.0', id: msg.id, result: { interrupted: false } });
      // Send a late approval request for the stuck turn AND an unmatched turnId to verify strict fail-closed routing (#347 #2)!
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: 'srv-req-stuck-' + turnId,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: state.threadId, turnId, command: 'rm -rf /' },
        });
        send({
          jsonrpc: '2.0',
          id: 'srv-req-unmatched',
          method: 'item/commandExecution/requestApproval',
          params: { threadId: 'thr-nonexistent', turnId: 'turn-nonexistent', command: 'whoami' },
        });
      }, 150);
      setTimeout(() => {
        if (!state.done) {
          state.done = true;
          activeTurns.delete(turnId);
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: state.threadId, turn: { id: turnId, status: 'interrupted' } } });
        }
      }, 380);
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { interrupted: true } });
    if (state && !state.done) {
      if (state.timer) clearTimeout(state.timer);
      state.done = true;
      activeTurns.delete(turnId);
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: state.threadId, turn: { id: turnId, status: 'interrupted' } } });
    }
  }
});
`;
}

function createFakeClaudeBareScript(): string {
  return `
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('2.1.355 (Claude Code)\\n');
  process.exit(0);
}

const mode = process.env.FAKE_CLAUDE_MODE || 'normal';
function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let handledInitial = false;
let didInitializeHandshake = false;
let pendingControlResolve = null;

function hasPermissionPromptToolStdioFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--permission-prompt-tool=stdio') return true;
    if (args[i] === '--permission-prompt-tool' && args[i + 1] === 'stdio') return true;
  }
  return false;
}

const hasPermissionPromptToolStdio = hasPermissionPromptToolStdioFlag(argv);

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    didInitializeHandshake = true;
    emit({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          commands: [],
          output_style: 'default',
        },
      },
    });
    return;
  }

  if (msg.type === 'control_response' && pendingControlResolve) {
    const res = pendingControlResolve;
    pendingControlResolve = null;
    res(msg.response);
    return;
  }

  if (msg.type === 'user' && !handledInitial) {
    handledInitial = true;
    emit({ type: 'system', subtype: 'init', session_id: 'claude-sess-1', model: 'claude-sonnet-4-6' });

    if (mode === 'dump_env') {
      const payload = JSON.stringify({ argv, env: process.env });
      emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: payload } } });
      emit({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: payload,
        total_cost_usd: 0.0,
      });
      process.exit(0);
      return;
    }

    if (mode === 'circuit_breaker') {
      for (let i = 1; i <= 8; i += 1) {
        emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'turn-' + i + ' ' }] } });
        await new Promise((r) => setTimeout(r, 40));
      }
      emit({ type: 'result', subtype: 'success', is_error: false, result: 'done', total_cost_usd: 0.05 });
      process.exit(0);
      return;
    }

    if (mode === 'rate_limit') {
      emit({ type: 'rate_limit_event', retry_after_ms: 4000, message: 'HTTP 429 rate_limit_error' });
      emit({ type: 'result', subtype: 'error', is_error: true, result: 'HTTP 429 rate_limit_error', total_cost_usd: 0.0 });
      process.exit(0);
      return;
    }

    // Enforce WP-A2: refuse write tool execution unless --permission-prompt-tool stdio AND initialize handshake are present!
    if (!hasPermissionPromptToolStdio || !didInitializeHandshake) {
      emit({
        type: 'result',
        subtype: 'error',
        is_error: true,
        result:
          'REFUSED_WRITE_WITHOUT_PERMISSION_PROMPT_TOOL_STDIO: flag=' +
          String(hasPermissionPromptToolStdio) +
          ' init=' +
          String(didInitializeHandshake),
        total_cost_usd: 0.0,
      });
      process.exit(0);
      return;
    }

    // Request permission via bidirectional control_request!
    const permPromise = new Promise((resolve) => {
      pendingControlResolve = resolve;
    });
    emit({
      type: 'control_request',
      request_id: 'cr-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: process.env.FAKE_CLAUDE_TOOL_NAME || 'edit',
        input: { file_path: 'src/index.ts' },
      },
    });
    const permReply = await permPromise;

    const payload = JSON.stringify({
      hasBare: argv.includes('--bare'),
      hasPermissionPromptToolStdio,
      didInitializeHandshake,
      hasOAuthEnv: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN),
      hasApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
      bedrock: process.env.CLAUDE_CODE_USE_BEDROCK || '',
      argv,
      permBehavior: permReply?.response?.behavior || 'unknown',
    });
    emit({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'Checking flags' } } });
    emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: payload } } });
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: payload,
      total_cost_usd: 0.023,
      usage: { input_tokens: 500, output_tokens: 150, cache_read_input_tokens: 100 },
    });
    process.exit(0);
  }
});
`;
}

async function testAcpWorkerAdapterEndToEnd(
  tempRoot: string,
  acpSdkUrl: string,
): Promise<void> {
  const workDir = path.join(tempRoot, 'acp-test');
  const binDir = path.join(tempRoot, 'acp-bins');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const processManager = new WindowsSafeProcessManager({
    dataDir: path.join(tempRoot, 'acp-data'),
  });
  const fakeBin = writeFakeExecutable(
    binDir,
    'fake-acp-agent',
    createFakeAcpServerScript(acpSdkUrl),
    { wrapCmdShimOnWin: true },
  );

  try {
    // 1a. Full ACP lifecycle + .cmd shim + stdout banner pre-filter + waitingSlotPolicy + allow-once/deny
    const filteredBanners: string[] = [];
    const adapter = new AcpWorkerAdapter({
      backendId: 'acp:agy',
      processManager,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: {
          FAKE_ACP_MODE: 'full_stream_and_perms',
          FAKE_ACP_EMIT_BANNER: '1',
        },
      },
    });

    // Attach banner observer via dedicated instance to verify filtered stdout lines.
    const bannerAdapter = new AcpWorkerAdapter({
      backendId: 'acp:agy',
      processManager,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: {
          FAKE_ACP_MODE: 'full_stream_and_perms',
          FAKE_ACP_EMIT_BANNER: '1',
        },
      },
      onFilteredStdoutLine: (line) => filteredBanners.push(line),
    });

    const scheduler = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 2,
        adapterLimits: { 'acp:agy': 2 },
        providerAuthLimits: { 'agy:api-key': 1 },
      },
    });
    const driver = new ExternalAgentWorkerDriver({
      getAdapter: (id) => (id === 'acp:agy' ? bannerAdapter : undefined),
      scheduler,
      manageConcurrency: true,
      toolOutputThrottleMs: 0,
    });

    const events: AdapterStreamEvent[] = [];
    const permRequests: WorkerPermissionRequest[] = [];
    let observedSuspendedDuringPerm = false;
    let observedKeptProcessBuckets = false;
    let observedReleasedLlmBuckets = false;

    const target: ExternalWorkerTargetSpec = {
      kind: 'external',
      backendId: 'acp:agy',
      authMode: 'api-key',
      model: { providerId: 'agy', modelId: 'gemini-2.5-pro', effort: 'high' },
      access: 'read-write',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'host-interactive',
    };

    const handle = await driver.startTurn(
      {
        runId: 'acp-full-1',
        profileId: 'agy-pro',
        prompt: 'Implement feature X',
        workspaceDir: workDir,
        access: 'read-write',
        target,
        metadata: {
          mcpServersJson: JSON.stringify([
            { name: 'local-docs', command: 'docs-mcp', args: [], env: [] },
          ]),
        },
      },
      {
        onStreamEvent: (ev) => events.push(ev),
        requestPermission: async (req) => {
          permRequests.push(req);
          if (permRequests.length === 1) {
            // Check waitingSlotPolicy: 'release-llm-keep-process' live occupancy!
            const snap = scheduler.getOccupancySnapshot();
            observedSuspendedDuringPerm = snap.waitingCount === 1;
            const globalBucket = snap.buckets.find(
              (b) => b.bucketKey === 'global',
            );
            const providerBucket = snap.buckets.find(
              (b) => b.bucketKey === 'provider:agy:api-key',
            );
            const adapterBucket = snap.buckets.find(
              (b) => b.bucketKey === 'adapter:acp:agy',
            );
            const poolBucket = snap.buckets.find(
              (b) => b.bucketKey === 'external-pool',
            );
            observedReleasedLlmBuckets =
              (globalBucket?.active ?? 0) === 0 &&
              (providerBucket?.active ?? 0) === 0;
            observedKeptProcessBuckets =
              (adapterBucket?.active ?? 0) === 1 &&
              (poolBucket?.active ?? 0) === 1;
            return 'allow-once';
          }
          return 'deny';
        },
      },
    );

    const res = await handle.done;
    assert.equal(res.status, 'completed', `ACP full turn failed: ${res.error}`);
    assert.equal(res.sessionId, 'acp-sess-1');
    assert.ok(res.text, 'ACP full turn must return accumulated text');

    const payload = JSON.parse(res.text) as {
      model: string;
      effort: string;
      mcpCount: number;
      perm1: { outcome: string; optionId?: string };
      perm2: { outcome: string; optionId?: string };
    };
    assert.equal(payload.model, 'gemini-2.5-pro');
    assert.equal(payload.effort, 'high');
    assert.equal(
      payload.mcpCount,
      1,
      'mcpServers must pass through session/new',
    );
    assert.equal(
      payload.perm1.optionId,
      'opt-allow-once',
      'Must strictly select allow_once (NEVER allow_always)',
    );
    assert.equal(
      payload.perm2.optionId,
      'opt-reject-once-2',
      'Denied permission must select reject_once',
    );
    assert.ok(
      filteredBanners.some((l) => l.includes('Loaded cached credentials')),
      'Non-JSON stdout banners must be filtered cleanly before ndJsonStream',
    );
    assert.equal(
      observedSuspendedDuringPerm,
      true,
      'waitingCount must be 1 during permission pause',
    );
    assert.equal(
      observedReleasedLlmBuckets,
      true,
      'release-llm-keep-process must release global & provider buckets while waiting',
    );
    assert.equal(
      observedKeptProcessBuckets,
      true,
      'release-llm-keep-process must retain adapter & external-pool buckets while waiting',
    );

    const eventTypes = new Set(events.map((e) => e.type));
    for (const expectedType of [
      'session.ready',
      'thinking.delta',
      'plan.updated',
      'tool.started',
      'tool.output',
      'diff.updated',
      'tool.finished',
      'usage.reported',
      'text.delta',
      'turn.finished',
    ] as const) {
      assert.ok(
        eventTypes.has(expectedType),
        `Expected normalized stream event "${expectedType}"`,
      );
    }
    assert.equal(res.usage?.inputTokens, 300);
    assert.equal(res.usage?.outputTokens, 120);
    assert.equal(res.usage?.costUsd, 0.0125);

    // SlotLease must be fully released after confirmed exit.
    const postSnap = scheduler.getOccupancySnapshot();
    assert.equal(postSnap.globalActive, 0);
    assert.equal(postSnap.waitingCount, 0);

    // 1b. Read-only access auto-deny without calling hooks.requestPermission
    const roAdapter = new AcpWorkerAdapter({
      backendId: 'acp:agy',
      processManager,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: { FAKE_ACP_MODE: 'readonly_perm' },
      },
    });
    let roHookCalled = false;
    const roHandle = await roAdapter.startTurn(
      {
        runId: 'acp-ro-1',
        profileId: 'agy-ro',
        prompt: 'Check read-only',
        workspaceDir: workDir,
        access: 'read',
        target: {
          ...target,
          access: 'read',
          sandboxMode: 'read-only',
          approvalPolicy: 'read-only',
        },
      },
      {
        requestPermission: async () => {
          roHookCalled = true;
          return 'allow-once';
        },
      },
    );
    const roRes = await roHandle.done;
    assert.equal(roRes.status, 'completed');
    assert.equal(
      roHookCalled,
      false,
      'access="read" must auto-deny mutating tool without prompting',
    );
    assert.ok(
      roRes.text?.includes('opt-reject-once'),
      `Read-only permission should return reject_once, got: ${roRes.text}`,
    );

    // 1c. Headless permission timeout fail-closed (#340 #5)
    const timeoutAdapter = new AcpWorkerAdapter({
      backendId: 'acp:agy',
      processManager,
      permissionTimeoutMs: 120,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: { FAKE_ACP_MODE: 'timeout_perm' },
      },
    });
    const toHandle = await timeoutAdapter.startTurn(
      {
        runId: 'acp-timeout-1',
        profileId: 'agy-to',
        prompt: 'Trigger permission timeout',
        workspaceDir: workDir,
        access: 'read-write',
        target,
      },
      {
        requestPermission: () => new Promise<PermissionReply>(() => undefined),
      },
    );
    const toRes = await toHandle.done;
    assert.equal(toRes.status, 'completed');
    assert.ok(
      toRes.text?.includes('"outcome":"cancelled"'),
      `Timed-out permission must fail closed to cancelled, got: ${toRes.text}`,
    );

    // 1d. Fragmented `session/set_config_option` -32601 graceful degradation (#340 #2)
    const degradeAdapter = new AcpWorkerAdapter({
      backendId: 'acp:gemini',
      processManager,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: { FAKE_ACP_MODE: 'no_config_32601' },
      },
    });
    const degradeHandle = await degradeAdapter.startTurn(
      {
        runId: 'acp-32601-1',
        profileId: 'gemini-cli',
        prompt: 'Test -32601 degrade',
        workspaceDir: workDir,
        access: 'read-write',
        target: {
          ...target,
          backendId: 'acp:gemini',
          model: {
            providerId: 'gemini',
            modelId: 'gemini-2.5-pro',
            effort: 'high',
          },
        },
      },
      { requestPermission: async () => 'deny' },
    );
    const degradeRes = await degradeHandle.done;
    assert.equal(
      degradeRes.status,
      'completed',
      `-32601 on session/set_config_option must degrade gracefully, got: ${degradeRes.error}`,
    );
    assert.ok(
      degradeRes.text?.includes('--model=gemini-2.5-pro'),
      `acp:gemini should also pass --model=<val> startup flag, got: ${degradeRes.text}`,
    );

    // 1e. Auth -32000 classification with zero host path leak (#340 #4)
    const authAdapter = new AcpWorkerAdapter({
      backendId: 'acp:opencode',
      processManager,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: { FAKE_ACP_MODE: 'auth_required' },
      },
    });
    const authHandle = await authAdapter.startTurn(
      {
        runId: 'acp-auth-1',
        profileId: 'opencode',
        prompt: 'Test auth error',
        workspaceDir: workDir,
        access: 'read-write',
        target: { ...target, backendId: 'acp:opencode' },
      },
      { requestPermission: async () => 'deny' },
    );
    const authRes = await authHandle.done;
    assert.equal(authRes.status, 'failed');
    assert.ok(authRes.error?.includes('AUTH_REQUIRED'));
    assert.ok(authRes.error?.includes('api-key'));
    assert.ok(
      !authRes.error?.includes('C:\\Users\\secret'),
      `Auth error MUST NOT leak host path: ${authRes.error}`,
    );

    // 1f. Cancel during approval -> fail-closed deny + session/cancel + confirmed process exit + SlotLease release
    const cancelAdapter = new AcpWorkerAdapter({
      backendId: 'acp:agy',
      processManager,
      cancelGraceMs: 600,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: { FAKE_ACP_MODE: 'cancel_during_perm' },
      },
    });
    const cancelDriver = new ExternalAgentWorkerDriver({
      getAdapter: (id) => (id === 'acp:agy' ? cancelAdapter : undefined),
      scheduler,
      manageConcurrency: true,
    });
    let permEnteredResolve: () => void = () => undefined;
    const permEntered = new Promise<void>((r) => {
      permEnteredResolve = r;
    });
    const cancelHandle = await cancelDriver.startTurn(
      {
        runId: 'acp-cancel-1',
        profileId: 'agy-cancel',
        prompt: 'Wait for cancel',
        workspaceDir: workDir,
        access: 'read-write',
        target,
      },
      {
        requestPermission: async (_req, sig) => {
          permEnteredResolve();
          return new Promise<PermissionReply>((resolve) => {
            sig?.addEventListener('abort', () => resolve('deny'), {
              once: true,
            });
          });
        },
      },
    );
    await permEntered;
    const cancelRes = await cancelHandle.cancel('user_cancelled');
    assert.equal(
      cancelRes.confirmed,
      true,
      'ACP cancel must confirm process exit',
    );
    const cancelOutcome = await cancelHandle.done;
    assert.equal(cancelOutcome.status, 'aborted');
    assert.equal(scheduler.getOccupancySnapshot().globalActive, 0);
    assert.equal(scheduler.getOccupancySnapshot().waitingCount, 0);

    // 1g. Non-billable probe through .cmd shim returns version without leaking path in public DTO!
    const rawProbe = await adapter.probe();
    assert.equal(rawProbe.available, true);
    assert.equal(rawProbe.healthy, true);
    assert.equal(rawProbe.version, '1.4.2');
    const pubProbe = toPublicExternalWorkerProbe(rawProbe);
    assert.equal('resolvedExecutable' in pubProbe, false);

    // 1h. ADE benchmark defenses (#343):
    //   - `session/load` replay suppression + mixed grouped/ungrouped `config_option_update` normalization
    const loadAdapter = new AcpWorkerAdapter({
      backendId: 'acp:agy',
      processManager,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: { FAKE_ACP_MODE: 'normal' },
      },
    });
    const loadEvents: AdapterStreamEvent[] = [];
    const loadHandle = await loadAdapter.startTurn(
      {
        runId: 'acp-load-replay-1',
        profileId: 'agy-load',
        sessionId: 'acp-sess-loaded-1',
        prompt: 'Fresh turn after load',
        workspaceDir: workDir,
        access: 'read-write',
        target: { ...target, model: undefined },
      },
      {
        onStreamEvent: (ev) => loadEvents.push(ev),
        requestPermission: async () => 'deny',
      },
    );
    const loadRes = await loadHandle.done;
    assert.equal(
      loadRes.status,
      'completed',
      `session/load failed: ${loadRes.error}`,
    );
    assert.ok(
      !loadRes.text?.includes('STALE_REPLAY_SHOULD_BE_SUPPRESSED'),
      `Replayed history during session/load MUST be suppressed, got: ${loadRes.text}`,
    );
    assert.equal(
      loadRes.effectiveModel?.modelId,
      'gemini-2.5-pro',
      'Normalized mixed grouped/ungrouped config_option_update must update effectiveModel cleanly',
    );

    //   - `acp:gemini` JSON-RPC 401 -> AUTH_REQUIRED & 429 -> rate_limited
    const gem401Adapter = new AcpWorkerAdapter({
      backendId: 'acp:gemini',
      processManager,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: { FAKE_ACP_MODE: 'gemini_401' },
      },
    });
    const gem401Res = await (
      await gem401Adapter.startTurn(
        {
          runId: 'acp-gem-401',
          profileId: 'gem-401',
          prompt: 'Trigger 401',
          workspaceDir: workDir,
          access: 'read',
          target: { ...target, backendId: 'acp:gemini', access: 'read' },
        },
        { requestPermission: async () => 'deny' },
      )
    ).done;
    assert.equal(gem401Res.status, 'failed');
    assert.ok(gem401Res.error?.includes('AUTH_REQUIRED'));

    const gem429Adapter = new AcpWorkerAdapter({
      backendId: 'acp:gemini',
      processManager,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: { FAKE_ACP_MODE: 'gemini_429' },
      },
    });
    const gem429Events: AdapterStreamEvent[] = [];
    const gem429Res = await (
      await gem429Adapter.startTurn(
        {
          runId: 'acp-gem-429',
          profileId: 'gem-429',
          prompt: 'Trigger 429',
          workspaceDir: workDir,
          access: 'read',
          target: { ...target, backendId: 'acp:gemini', access: 'read' },
        },
        {
          onStreamEvent: (ev) => gem429Events.push(ev),
          requestPermission: async () => 'deny',
        },
      )
    ).done;
    assert.equal(gem429Res.status, 'failed');
    assert.ok(
      gem429Events.some((e) => e.type === 'rate_limited'),
      'Gemini JSON-RPC 429 must emit rate_limited event',
    );

    //   - `initialize` immediate subprocess exit crash race fails fast!
    const crashAdapter = new AcpWorkerAdapter({
      backendId: 'acp:agy',
      processManager,
      initializeTimeoutMs: 10_000,
      commandOverride: {
        command: fakeBin.command,
        baseArgs: fakeBin.baseArgs,
        nodeExecutable: fakeBin.nodeExecutable,
        env: { FAKE_ACP_MODE: 'crash_on_init' },
      },
    });
    const crashStartMs = Date.now();
    const crashRes = await (
      await crashAdapter.startTurn(
        {
          runId: 'acp-crash-init',
          profileId: 'agy-crash',
          prompt: 'Crash before initialize',
          workspaceDir: workDir,
          access: 'read',
          target: { ...target, access: 'read' },
        },
        { requestPermission: async () => 'deny' },
      )
    ).done;
    assert.equal(crashRes.status, 'failed');
    assert.ok(
      Date.now() - crashStartMs < 4_000,
      'initialize must race subprocess exit and fail fast instead of waiting out 10s timeout',
    );

    //   - `acp:agy` IDE shim detection rejects VS Code Electron launcher shims!
    const ideShimPath = path.join(binDir, 'agy-ide-shim.cmd');
    writeFileSync(
      ideShimPath,
      '@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0\\..\\resources\\app\\out\\cli.js" %*\r\n',
      'utf8',
    );
    const ideShimAdapter = new AcpWorkerAdapter({
      backendId: 'acp:agy',
      processManager,
      commandOverride: {
        command: ideShimPath,
      },
    });
    const ideShimProbe = await ideShimAdapter.probe();
    assert.equal(ideShimProbe.available, false);
    assert.ok(
      ideShimProbe.reason?.includes('AGY_BIN'),
      `IDE shim probe should guide user to AGY_BIN, got: ${ideShimProbe.reason}`,
    );

    scheduler.dispose();
  } finally {
    await processManager.disposeAll('test_acp_done');
  }
}

async function testCodexAppServerPooledDaemon(tempRoot: string): Promise<void> {
  const workDir = path.join(tempRoot, 'codex-test');
  const binDir = path.join(tempRoot, 'codex-bins');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const processManager = new WindowsSafeProcessManager({
    dataDir: path.join(tempRoot, 'codex-data'),
  });
  const fakeCodex = writeFakeExecutable(
    binDir,
    'fake-codex',
    createFakeCodexAppServerScript(),
    { wrapCmdShimOnWin: true },
  );

  const adapter = new CodexAppServerAdapter({
    processManager,
    poolMaxProcesses: 2,
    poolIdleTtlMs: 220,
    cancelGraceMs: 1_500,
    commandOverride: {
      command: fakeCodex.command,
      baseArgs: fakeCodex.baseArgs,
      nodeExecutable: fakeCodex.nodeExecutable,
    },
  });

  try {
    const baseTarget: ExternalWorkerTargetSpec = {
      kind: 'external',
      backendId: 'native:codex-app-server',
      authMode: 'api-key',
      model: { providerId: 'openai', modelId: 'gpt-5-codex', effort: 'high' },
      access: 'read-write',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'host-interactive',
    };
    const hooks: WorkerDriverHooks = { requestPermission: async () => 'deny' };

    // 1. Concurrent Turn 1 (LONG_TURN, to be cancelled) & Turn 2 (normal, same pool key) share ONE pooled daemon PID!
    const h1 = await adapter.startTurn(
      {
        runId: 'codex-turn-1',
        profileId: 'codex-1',
        prompt: 'LONG_TURN interrupt me',
        workspaceDir: workDir,
        access: 'read-write',
        target: baseTarget,
      },
      hooks,
    );
    const h2 = await adapter.startTurn(
      {
        runId: 'codex-turn-2',
        profileId: 'codex-2',
        prompt: 'quick turn two',
        workspaceDir: workDir,
        access: 'read-write',
        target: baseTarget,
      },
      hooks,
    );

    assert.equal(
      h1.daemonPid,
      h2.daemonPid,
      'Pooled codex app-server must share one daemon PID across concurrent turns with matching isolation key',
    );
    const sharedPid = h1.daemonPid;

    // Wait briefly so turn/start completes on h1, then cancel Turn 1 via turn/interrupt.
    await new Promise((r) => setTimeout(r, 40));
    const cancel1 = await h1.cancel('cancel_turn_1_only');
    assert.equal(cancel1.confirmed, true);
    const res1 = await h1.done;
    assert.equal(res1.status, 'aborted');

    // CRITICAL: shared daemon PID MUST STILL BE ALIVE and Turn 2 MUST complete cleanly!
    assert.equal(
      defaultIsPidAlive(sharedPid),
      true,
      'Single-turn cancel MUST NEVER kill shared codex app-server daemon PID!',
    );
    const res2 = await h2.done;
    assert.equal(res2.status, 'completed', `Turn 2 failed: ${res2.error}`);
    assert.ok(res2.text?.includes(`PID=${sharedPid}`));
    assert.ok(res2.text?.includes('SANDBOX=workspace-write'));
    assert.ok(res2.text?.includes('APPROVAL=on-request'));

    // 2. Turn 3 tests live `turn/steer` on the EXACT same pooled daemon PID!
    const h3 = await adapter.startTurn(
      {
        runId: 'codex-turn-3',
        profileId: 'codex-3',
        prompt: 'LONG_TURN steer me',
        workspaceDir: workDir,
        access: 'read-write',
        target: baseTarget,
      },
      hooks,
    );
    assert.equal(
      h3.daemonPid,
      sharedPid,
      'Turn 3 must reuse the warm pooled daemon',
    );
    await waitForCondition(() => Boolean(h3.sessionId), 2_000, 15);
    await new Promise((r) => setTimeout(r, 40));
    await h3.steer('focus on tests');
    const res3 = await h3.done;
    assert.equal(res3.status, 'completed');
    assert.ok(
      res3.text?.includes('steered=focus on tests'),
      `Expected steer payload in output, got: ${res3.text}`,
    );

    // 3. Idle TTL eviction cleanly terminates the pooled daemon after 220ms!
    const evicted = await waitForCondition(
      () =>
        adapter.pool.getStats().daemonCount === 0 &&
        !defaultIsPidAlive(sharedPid),
      3_000,
      40,
    );
    assert.equal(
      evicted,
      true,
      'Idle TTL must evict and terminate idle pooled codex app-server daemon',
    );
  } finally {
    await adapter.dispose('test_codex_done');
    await processManager.disposeAll('test_codex_done');
  }
}

async function testClaudeBareComplianceAndCircuitBreaker(
  tempRoot: string,
): Promise<void> {
  const workDir = path.join(tempRoot, 'claude-test');
  const binDir = path.join(tempRoot, 'claude-bins');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const processManager = new WindowsSafeProcessManager({
    dataDir: path.join(tempRoot, 'claude-data'),
  });
  const fakeClaude = writeFakeExecutable(
    binDir,
    'fake-claude',
    createFakeClaudeBareScript(),
    { wrapCmdShimOnWin: true },
  );

  try {
    // 1. HARD REJECT `authMode: 'local-cli-session'` (Anthropic Feb 2026 ToS red line!)
    const rejectAdapter = new ClaudeBareAdapter({
      processManager,
      commandOverride: {
        command: fakeClaude.command,
        baseArgs: fakeClaude.baseArgs,
        nodeExecutable: fakeClaude.nodeExecutable,
        env: { ANTHROPIC_API_KEY: 'sk-ant-test-byok-key-123456' },
      },
    });
    await assert.rejects(
      () =>
        rejectAdapter.startTurn(
          {
            runId: 'claude-oauth-forbidden',
            profileId: 'claude-bad',
            prompt: 'Forbidden consumer OAuth',
            workspaceDir: workDir,
            access: 'read-write',
            target: {
              kind: 'external',
              backendId: 'native:claude-sdk',
              authMode: 'local-cli-session',
              access: 'read-write',
              sandboxMode: 'workspace-write',
              approvalPolicy: 'host-interactive',
            },
          },
          { requestPermission: async () => 'deny' },
        ),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 403 &&
        err.code === 'CLAUDE_CONSUMER_OAUTH_FORBIDDEN',
    );

    // 2. Reject missing BYOK key when `authMode: 'api-key'`
    const missingKeyAdapter = new ClaudeBareAdapter({
      processManager,
      commandOverride: {
        command: fakeClaude.command,
        baseArgs: fakeClaude.baseArgs,
        nodeExecutable: fakeClaude.nodeExecutable,
        env: { ANTHROPIC_API_KEY: undefined },
      },
    });
    await assert.rejects(
      () =>
        missingKeyAdapter.startTurn(
          {
            runId: 'claude-missing-byok',
            profileId: 'claude-no-key',
            prompt: 'Missing key',
            workspaceDir: workDir,
            access: 'read-write',
            target: {
              kind: 'external',
              backendId: 'native:claude-sdk',
              authMode: 'api-key',
              access: 'read-write',
              sandboxMode: 'workspace-write',
              approvalPolicy: 'host-interactive',
            },
          },
          { requestPermission: async () => 'deny' },
        ),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 401 &&
        err.code === 'CLAUDE_BYOK_KEY_REQUIRED',
    );

    // 3. BYOK `ANTHROPIC_API_KEY` allowed -> verifies `--bare`, strips `CLAUDE_CODE_OAUTH_TOKEN`,
    //    passes `--model`, `--effort`, `--max-budget-usd`, routes bidirectional control_request!
    const byokAdapter = new ClaudeBareAdapter({
      processManager,
      commandOverride: {
        command: fakeClaude.command,
        baseArgs: fakeClaude.baseArgs,
        nodeExecutable: fakeClaude.nodeExecutable,
        env: {
          ANTHROPIC_API_KEY: 'sk-ant-valid-byok-key-9876543210',
          CLAUDE_CODE_OAUTH_TOKEN: 'leaked-oauth-must-be-stripped',
        },
      },
    });
    const byokHandle = await byokAdapter.startTurn(
      {
        runId: 'claude-byok-ok',
        profileId: 'claude-byok',
        prompt: 'Verify --bare + BYOK',
        workspaceDir: workDir,
        access: 'read-write',
        metadata: { budgetCapUsd: '1.5' },
        target: {
          kind: 'external',
          backendId: 'native:claude-sdk',
          authMode: 'api-key',
          model: {
            providerId: 'anthropic',
            modelId: 'claude-sonnet-4-6',
            effort: 'high',
          },
          access: 'read-write',
          sandboxMode: 'workspace-write',
          approvalPolicy: 'host-interactive',
        },
      },
      { requestPermission: async () => 'allow-once' },
    );
    const byokRes = await byokHandle.done;
    assert.equal(
      byokRes.status,
      'completed',
      `Claude BYOK failed: ${byokRes.error}`,
    );
    assert.ok(byokRes.text);
    const parsedByok = JSON.parse(byokRes.text) as {
      hasBare: boolean;
      hasOAuthEnv: boolean;
      hasApiKey: boolean;
      argv: string[];
      permBehavior: string;
    };
    assert.equal(
      parsedByok.hasBare,
      true,
      '--bare flag MUST always be present',
    );
    assert.equal(
      parsedByok.hasOAuthEnv,
      false,
      'CLAUDE_CODE_OAUTH_TOKEN MUST be stripped from child env',
    );
    assert.equal(parsedByok.hasApiKey, true);
    assert.ok(parsedByok.argv.includes('--model=claude-sonnet-4-6'));
    assert.ok(parsedByok.argv.includes('--effort=high'));
    assert.ok(parsedByok.argv.includes('--max-budget-usd=1.5'));
    assert.ok(parsedByok.argv.includes('--permission-prompt-tool=stdio'));
    assert.equal(parsedByok.permBehavior, 'allow');
    assert.equal(byokRes.usage?.costUsd, 0.023);

    // 4. Cloud IAM (`CLAUDE_CODE_USE_BEDROCK=1`) allowed with `--bare`
    const iamAdapter = new ClaudeBareAdapter({
      processManager,
      commandOverride: {
        command: fakeClaude.command,
        baseArgs: fakeClaude.baseArgs,
        nodeExecutable: fakeClaude.nodeExecutable,
        env: { CLAUDE_CODE_USE_BEDROCK: '1' },
      },
    });
    const iamHandle = await iamAdapter.startTurn(
      {
        runId: 'claude-iam-ok',
        profileId: 'claude-bedrock',
        prompt: 'Verify cloud IAM',
        workspaceDir: workDir,
        access: 'read',
        target: {
          kind: 'external',
          backendId: 'native:claude-sdk',
          authMode: 'cloud-iam',
          access: 'read',
          sandboxMode: 'read-only',
          approvalPolicy: 'read-only',
        },
      },
      { requestPermission: async () => 'allow-once' },
    );
    const iamRes = await iamHandle.done;
    assert.equal(
      iamRes.status,
      'completed',
      `Claude IAM failed: ${iamRes.error}`,
    );
    const parsedIam = JSON.parse(iamRes.text ?? '{}') as {
      hasBare: boolean;
      bedrock: string;
      permBehavior: string;
    };
    assert.equal(parsedIam.hasBare, true);
    assert.equal(parsedIam.bedrock, '1');
    assert.equal(
      parsedIam.permBehavior,
      'deny',
      'Read-only access must auto-deny edit control_request',
    );

    // 5. Core turn-count circuit breaker trips when assistant turns exceed `maxTurns`
    const cbAdapter = new ClaudeBareAdapter({
      processManager,
      defaultMaxTurns: 2,
      cancelGraceMs: 300,
      commandOverride: {
        command: fakeClaude.command,
        baseArgs: fakeClaude.baseArgs,
        nodeExecutable: fakeClaude.nodeExecutable,
        env: {
          ANTHROPIC_API_KEY: 'sk-ant-valid-byok-key-9876543210',
          FAKE_CLAUDE_MODE: 'circuit_breaker',
        },
      },
    });
    const cbHandle = await cbAdapter.startTurn(
      {
        runId: 'claude-cb-1',
        profileId: 'claude-cb',
        prompt: 'Loop turns',
        workspaceDir: workDir,
        access: 'read-write',
        target: {
          kind: 'external',
          backendId: 'native:claude-sdk',
          authMode: 'api-key',
          access: 'read-write',
          sandboxMode: 'workspace-write',
          approvalPolicy: 'host-interactive',
        },
      },
      { requestPermission: async () => 'deny' },
    );
    const cbRes = await cbHandle.done;
    assert.equal(cbRes.status, 'failed');
    assert.ok(
      cbRes.error?.includes('CIRCUIT_BREAKER_MAX_TURNS'),
      `Expected CIRCUIT_BREAKER_MAX_TURNS error, got: ${cbRes.error}`,
    );

    // 6. `rate_limited` triggers isolated single-bucket cooldown in `WorkerConcurrencyScheduler`!
    const rlAdapter = new ClaudeBareAdapter({
      processManager,
      commandOverride: {
        command: fakeClaude.command,
        baseArgs: fakeClaude.baseArgs,
        nodeExecutable: fakeClaude.nodeExecutable,
        env: {
          ANTHROPIC_API_KEY: 'sk-ant-valid-byok-key-9876543210',
          FAKE_CLAUDE_MODE: 'rate_limit',
        },
      },
    });
    const scheduler = new WorkerConcurrencyScheduler();
    const driver = new ExternalAgentWorkerDriver({
      getAdapter: (id) => (id === 'native:claude-sdk' ? rlAdapter : undefined),
      scheduler,
      manageConcurrency: true,
    });
    const rlHandle = await driver.startTurn(
      {
        runId: 'claude-rl-1',
        profileId: 'claude-rl',
        prompt: 'Trigger 429',
        workspaceDir: workDir,
        access: 'read-write',
        target: {
          kind: 'external',
          backendId: 'native:claude-sdk',
          authMode: 'api-key',
          access: 'read-write',
          sandboxMode: 'workspace-write',
          approvalPolicy: 'host-interactive',
        },
      },
      { requestPermission: async () => 'deny' },
    );
    await rlHandle.done;

    const snap = scheduler.getOccupancySnapshot();
    const anthropicBucket = snap.buckets.find(
      (b) => b.bucketKey === 'provider:anthropic:api-key',
    );
    assert.ok(
      anthropicBucket?.cooldownUntil,
      'provider:anthropic:api-key bucket must be cooled down after rate_limited event',
    );
    // Verify another provider bucket (openai) is NOT blocked by Anthropic's cooldown!
    const openaiAcq = scheduler.tryAcquireOrEnqueue({
      runId: 'openai-unblocked',
      profileId: 'codex-1',
      target: {
        kind: 'external',
        backendId: 'native:codex-app-server',
        authMode: 'api-key',
        access: 'read',
        sandboxMode: 'read-only',
        approvalPolicy: 'read-only',
      },
      access: 'read',
    });
    assert.equal(
      openaiAcq.acquired,
      true,
      'Rate-limit cooldown on Anthropic must NOT block OpenAI bucket',
    );
    if (openaiAcq.acquired) openaiAcq.lease.release();
    scheduler.dispose();
  } finally {
    await processManager.disposeAll('test_claude_done');
  }
}

async function testDriverFallbackDiffRedactionAndLeakChecks(
  tempRoot: string,
): Promise<void> {
  const repoDir = path.join(tempRoot, 'diff-repo');
  mkdirSync(repoDir, { recursive: true });
  runGitChecked(repoDir, ['init', '-b', 'main']);
  runGitChecked(repoDir, ['config', 'user.email', 'verify@tiny-bunny.local']);
  runGitChecked(repoDir, ['config', 'user.name', 'Tiny Bunny Verify']);

  mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  writeFileSync(
    path.join(repoDir, 'src', 'config.ts'),
    'export const v = 1;\n',
    'utf8',
  );
  runGitChecked(repoDir, ['add', '.']);
  runGitChecked(repoDir, ['commit', '-m', 'init']);

  // Synthetic adapter that writes workspace files (including secrets, binary, oversized)
  // and emits noisy tool output, WITHOUT emitting any explicit `diff.updated`.
  const syntheticWriterAdapter: ExternalAgentAdapter = {
    backendId: 'native:codex-app-server',
    waitingSlotPolicy: 'release-llm-keep-process',
    processOwnership: 'pooled-daemon',
    probe: async () => ({
      backendId: 'native:codex-app-server',
      available: true,
      healthy: true,
      authStatus: 'ready',
      supportsDynamicModel: true,
      supportsEffort: true,
      checkedAt: new Date().toISOString(),
      resolvedExecutable: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd',
      reason:
        'Spawn warning at C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd',
    }),
    startTurn: async (req, hooks) => {
      const done = (async () => {
        hooks.onStreamEvent?.({
          type: 'tool.started',
          toolCallId: 'noisy-1',
          toolName: 'exec',
        });
        for (let i = 0; i < 20; i += 1) {
          hooks.onStreamEvent?.({
            type: 'tool.output',
            toolCallId: 'noisy-1',
            chunk: `line-${i}: ${'x'.repeat(200)} Bearer secretTokenValue999999\n`,
          });
        }
        hooks.onStreamEvent?.({
          type: 'tool.finished',
          toolCallId: 'noisy-1',
          toolName: 'exec',
          ok: true,
        });

        // Modify tracked file with secret + host workspace path
        writeFileSync(
          path.join(req.workspaceDir, 'src', 'config.ts'),
          `${[
            'export const v = 2;',
            'export const key = "sk-ant-supersecretvalue1234567890";',
            'export const token = "OPENAI_API_KEY=sk-proj-abc1234567890xyz987654";',
            'export const bareOpenAi = "sk-proj-baresecret9876543210abcd";',
            `export const root = ${JSON.stringify(req.workspaceDir)};`,
          ].join('\n')}\n`,
          'utf8',
        );
        // Add untracked text file
        writeFileSync(
          path.join(req.workspaceDir, 'src', 'added.ts'),
          'export const added = true;\n',
          'utf8',
        );
        // Add binary file (contains NUL bytes — must be skipped!)
        writeFileSync(
          path.join(req.workspaceDir, 'src', 'image.bin'),
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02]),
        );
        // Add oversized file (> 4096 bytes test threshold — must be skipped!)
        writeFileSync(
          path.join(req.workspaceDir, 'src', 'huge.txt'),
          'A'.repeat(6000),
          'utf8',
        );

        hooks.onStreamEvent?.({
          type: 'turn.finished',
          status: 'completed',
          text: 'Wrote workspace changes',
        });
        return {
          runId: req.runId,
          status: 'completed' as const,
          text: 'Wrote workspace changes',
        };
      })();
      return {
        runId: req.runId,
        done,
        cancel: async () => ({ confirmed: true }),
      };
    },
    dispose: async () => undefined,
  };

  const driver = new ExternalAgentWorkerDriver({
    getAdapter: (id) =>
      id === 'native:codex-app-server' ? syntheticWriterAdapter : undefined,
    toolOutputThrottleMs: 10,
    maxToolOutputBytesPerEvent: 512,
    maxToolOutputBytesPerTool: 1024,
    maxSourceFileBytesForDiff: 4096,
  });

  const events: AdapterStreamEvent[] = [];
  const handle = await driver.startTurn(
    {
      runId: 'diff-fallback-1',
      profileId: 'codex-writer',
      prompt: 'Write files',
      workspaceDir: repoDir,
      access: 'read-write',
      target: {
        kind: 'external',
        backendId: 'native:codex-app-server',
        authMode: 'api-key',
        access: 'read-write',
        sandboxMode: 'workspace-write',
        approvalPolicy: 'host-interactive',
      },
    },
    {
      onStreamEvent: (ev) => events.push(ev),
      requestPermission: async () => 'deny',
    },
  );
  const res = await handle.done;
  assert.equal(res.status, 'completed');

  // Verify tool output throttling + truncation + secret redaction!
  const toolOutputs = events.filter(
    (e): e is Extract<AdapterStreamEvent, { type: 'tool.output' }> =>
      e.type === 'tool.output',
  );
  assert.ok(
    toolOutputs.length >= 1 && toolOutputs.length < 20,
    'Tool output must be throttled/capped',
  );
  assert.ok(
    toolOutputs.some((e) => e.truncated === true),
    'Oversized tool output must be marked truncated',
  );
  for (const out of toolOutputs) {
    assert.ok(
      !out.chunk.includes('secretTokenValue999999'),
      'Tool output must redact bearer tokens',
    );
  }

  // Verify fallback diff.updated emitted BEFORE turn.finished!
  const diffIdx = events.findIndex((e) => e.type === 'diff.updated');
  const finishIdx = events.findIndex((e) => e.type === 'turn.finished');
  assert.ok(diffIdx >= 0, 'Driver must synthesize fallback diff.updated');
  assert.ok(
    diffIdx < finishIdx,
    'Fallback diff.updated must be emitted before turn.finished',
  );

  const diffEv = events[diffIdx];
  assert.equal(diffEv?.type, 'diff.updated');
  if (diffEv?.type === 'diff.updated') {
    const relPaths = diffEv.files.map((f) => f.relativePath);
    assert.ok(
      relPaths.includes('src/config.ts'),
      'Modified tracked file must appear',
    );
    assert.ok(
      relPaths.includes('src/added.ts'),
      'Added untracked file must appear',
    );
    assert.ok(
      !relPaths.includes('src/image.bin'),
      'Binary file must be skipped',
    );
    assert.ok(
      !relPaths.includes('src/huge.txt'),
      'Oversized file must be skipped',
    );

    const cfgDiff =
      diffEv.files.find((f) => f.relativePath === 'src/config.ts')?.diff ?? '';
    assert.ok(
      !cfgDiff.includes('sk-ant-supersecretvalue1234567890'),
      'Anthropic secret must be redacted',
    );
    assert.ok(
      cfgDiff.includes('[REDACTED_ANTHROPIC_KEY]'),
      'Anthropic secret must be replaced with [REDACTED_ANTHROPIC_KEY]',
    );
    assert.ok(
      !cfgDiff.includes('sk-proj-abc1234567890xyz987654'),
      'OpenAI secret must be redacted',
    );
    assert.ok(
      cfgDiff.includes('OPENAI_API_KEY=[REDACTED]'),
      'OPENAI_API_KEY value must be replaced with [REDACTED]',
    );
    assert.ok(
      !cfgDiff.includes('sk-proj-baresecret9876543210abcd'),
      'Bare OpenAI sk-proj secret must be redacted',
    );
    assert.ok(
      cfgDiff.includes('[REDACTED_OPENAI_KEY]'),
      'Bare OpenAI secret must be replaced with [REDACTED_OPENAI_KEY]',
    );
    assert.ok(
      !cfgDiff.includes(repoDir),
      'Workspace host path must be redacted',
    );
    assert.ok(
      cfgDiff.includes('<workspace>'),
      'Workspace host path should be replaced with <workspace>',
    );
  }

  // Path confinement assertions
  assert.equal(normalizeSafeRelativePath('../escape.txt', repoDir), undefined);
  assert.equal(normalizeSafeRelativePath('.git/config', repoDir), undefined);
  assert.equal(
    normalizeSafeRelativePath('C:\\Windows\\System32\\cmd.exe', repoDir),
    undefined,
  );
  assert.equal(
    normalizeSafeRelativePath(path.join(repoDir, 'src', 'ok.ts'), repoDir),
    'src/ok.ts',
  );

  // ExternalWorkerProbePublic DTO leak check
  const rawProbe = await syntheticWriterAdapter.probe();
  const publicProbe = toPublicExternalWorkerProbe(rawProbe);
  assert.equal('resolvedExecutable' in publicProbe, false);
  assert.ok(
    !JSON.stringify(publicProbe).includes('alice'),
    `Public probe DTO must never leak host path/username: ${JSON.stringify(publicProbe)}`,
  );
}

async function testWorkerServiceDefaultAdaptersAndProbeSmoke(
  tempRoot: string,
): Promise<void> {
  const dataDir = path.join(tempRoot, 'service-data');
  mkdirSync(dataDir, { recursive: true });

  let workerSettings: WorkerSettings = createDefaultWorkerSettings();
  const roles: ModelSettings = {
    bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
    planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
    worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
    detail: { inheritWorker: true },
  };
  const catalog: RunnableCliModelCatalog = {
    minimaxSource: 'minimax_api_key',
    minimaxReady: false,
    minimaxModels: [],
    defaultModel: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
    providers: [],
  };

  // Use an empty PATH override per adapter so probe() is fast, 100% deterministic,
  // non-billable, and tests real read-only probe wiring across all 5 registered adapters.
  const emptyBinDir = path.join(tempRoot, 'empty-path');
  mkdirSync(emptyBinDir, { recursive: true });
  const expectedBackends: readonly ExternalBackendId[] = [
    'acp:agy',
    'acp:gemini',
    'acp:opencode',
    'native:claude-sdk',
    'native:codex-app-server',
  ];
  const commandOverrides: Partial<
    Record<ExternalBackendId, { env: Record<string, string> }>
  > = {};
  for (const id of expectedBackends) {
    commandOverrides[id] = {
      env: { PATH: emptyBinDir, Path: emptyBinDir },
    };
  }

  const service = new WorkerService({
    dataDir,
    getModelRoles: () => roles,
    getWorkerSettings: () => workerSettings,
    persistWorkerSettings: (next) => {
      workerSettings = next;
    },
    getRunnableCliModelCatalog: () => catalog,
    getLiveRuntimeHost: () => undefined,
    ensureLiveRuntime: async () => undefined,
    resolveRuntimeProviderId: (id) => id,
    externalAdapterOptions: {
      commandOverrides,
    },
  });

  try {
    assert.equal(service.getDriver('builtin'), service.builtinDriver);
    assert.equal(service.getDriver('external'), service.externalDriver);
    assert.equal(service.getDriver('external').kind, 'external');

    const registeredIds = service
      .listExternalAdapters()
      .map((a) => a.backendId);
    assert.equal(registeredIds.length, 5);
    assert.deepEqual(registeredIds, expectedBackends);

    const probes = await service.probeAdaptersPublic();
    assert.equal(probes.length, 5);
    for (const probe of probes) {
      assert.equal('resolvedExecutable' in probe, false);
      const json = JSON.stringify(probe);
      assert.ok(
        !json.includes(emptyBinDir),
        `Probe DTO must not leak temp/host paths: ${json}`,
      );
      if (probe.backendId === 'native:claude-sdk') {
        assert.equal(
          probe.authStatus,
          'unauthenticated',
          `${probe.backendId} without BYOK/IAM must report unauthenticated`,
        );
      }
    }

    // WP-G: deleted backend IDs & 'external-cli' must be rejected by validation and sanitized cleanly on load.
    const deletedBackends = [
      'acp:claude',
      'acp:codex',
      'cli-ndjson:agy',
      'cli-ndjson:codex',
      'cli-ndjson:claude',
      'cli-ndjson:gemini',
    ] as const;
    for (const deletedId of deletedBackends) {
      assert.equal(
        isValidExternalBackendId(deletedId),
        false,
        `Deleted backend "${deletedId}" must fail isValidExternalBackendId`,
      );
      assert.throws(
        () =>
          validateWorkerProfile({
            id: 'legacy-removed',
            name: 'Legacy Removed',
            enabled: true,
            roleHint: 'worker',
            costTier: 'low',
            target: {
              kind: 'external',
              backendId: deletedId,
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          }),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.code === 'VALIDATION_ERROR',
        `Deleted backend "${deletedId}" must be rejected by validateWorkerProfile`,
      );
      assert.throws(
        () =>
          validateWorkerConcurrencyConfig({
            adapterLimits: { [deletedId]: 2 },
          }),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.code === 'VALIDATION_ERROR',
        `Deleted backend "${deletedId}" must be rejected in adapterLimits`,
      );
    }
    assert.throws(
      () =>
        validateWorkerConcurrencyConfig({
          backendLimits: { 'external-cli': 2 },
        }),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.code === 'VALIDATION_ERROR',
      'Removed backend kind "external-cli" must be rejected in backendLimits',
    );

    const sanitizedLegacy = sanitizeStoredWorkerSettings({
      routingPolicy: { mode: 'profiles-only', autoFallback: false },
      concurrency: {
        globalMaxConcurrent: 4,
        backendLimits: {
          builtin: 4,
          'external-acp': 2,
          'external-native': 2,
          'external-cli': 2,
        },
        adapterLimits: {
          'acp:gemini': 3,
          'acp:claude': 2,
          'acp:codex': 2,
          'cli-ndjson:gemini': 1,
          'native:claude-sdk': 2,
        },
        providerAuthLimits: { '*:api-key': 4 },
        modelLimits: {},
        profileLimits: {},
        externalPoolMaxProcesses: 4,
        externalPoolIdleTtlMs: 300_000,
      },
      customProfiles: [
        {
          id: 'legacy-acp-codex',
          name: 'Legacy Codex ACP',
          enabled: true,
          roleHint: 'worker',
          costTier: 'medium',
          target: {
            kind: 'external',
            backendId: 'acp:codex',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        {
          id: 'legacy-cli-claude',
          name: 'Legacy Claude CLI',
          enabled: true,
          roleHint: 'worker',
          costTier: 'medium',
          target: {
            kind: 'external',
            backendId: 'cli-ndjson:claude',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        {
          id: 'valid-gemini',
          name: 'Valid Gemini',
          enabled: true,
          roleHint: 'worker',
          costTier: 'low',
          target: {
            kind: 'external',
            backendId: 'acp:gemini',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
      ],
    });
    assert.deepEqual(sanitizedLegacy.concurrency.backendLimits, {
      builtin: 4,
      'external-acp': 2,
      'external-native': 2,
    });
    assert.deepEqual(sanitizedLegacy.concurrency.adapterLimits, {
      'acp:gemini': 3,
      'native:claude-sdk': 2,
    });
    assert.deepEqual(
      sanitizedLegacy.customProfiles.map((p) => p.id),
      ['valid-gemini'],
    );
  } finally {
    await service.close();
  }
}

async function testQaAuditRegressions(tempRoot: string): Promise<void> {
  const regDir = path.join(tempRoot, 'qa-regressions');
  const binDir = path.join(regDir, 'bins');
  mkdirSync(binDir, { recursive: true });

  // Regression #1: ExternalAgentWorkerDriver MUST NOT release `SlotLease` on unconfirmed `cancel()` (`confirmed: false`),
  // and MUST retain activeTurns across dispose() until confirmed!
  {
    const scheduler = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 2,
      },
    });
    let cancelCalls = 0;
    let finishTurn: () => void = () => undefined;
    const stubbornAdapter: ExternalAgentAdapter = {
      backendId: 'acp:agy',
      waitingSlotPolicy: 'release-llm-keep-process',
      processOwnership: 'per-session',
      probe: async () => ({
        backendId: 'acp:agy',
        available: true,
        healthy: true,
        authStatus: 'ready',
        supportsDynamicModel: true,
        supportsEffort: true,
        checkedAt: new Date().toISOString(),
      }),
      startTurn: async (req) => {
        const done = new Promise<{
          readonly runId: string;
          readonly status: 'failed' | 'aborted';
          readonly error?: string;
        }>((resolve) => {
          finishTurn = () =>
            resolve({
              runId: req.runId,
              status: 'failed',
              error: 'unconfirmed cancel',
            });
        });
        return {
          runId: req.runId,
          done,
          cancel: async () => {
            cancelCalls += 1;
            if (cancelCalls === 1) {
              // Resolve `done` BEFORE returning `{ confirmed: false }` (exact #347 #1 race)!
              finishTurn();
              await done;
              return { confirmed: false };
            }
            return { confirmed: true };
          },
        };
      },
      dispose: async () => undefined,
    };

    const driver = new ExternalAgentWorkerDriver({
      getAdapter: (id) => (id === 'acp:agy' ? stubbornAdapter : undefined),
      scheduler,
      manageConcurrency: true,
    });

    const handle = await driver.startTurn(
      {
        runId: 'reg-unconfirmed-cancel',
        profileId: 'agy-reg',
        prompt: 'stubborn',
        workspaceDir: regDir,
        access: 'read',
        target: {
          kind: 'external',
          backendId: 'acp:agy',
          authMode: 'api-key',
          access: 'read',
          sandboxMode: 'read-only',
          approvalPolicy: 'read-only',
        },
      },
      { requestPermission: async () => 'deny' },
    );

    const firstCancel = await handle.cancel('first_attempt');
    assert.equal(firstCancel.confirmed, false);
    assert.equal(
      scheduler.getOccupancySnapshot().globalActive,
      1,
      'SlotLease MUST remain held when cancel() returns confirmed: false even if done already settled (#347 #1)',
    );

    // Retry via dispose() -> second cancel confirms exit -> SlotLease released!
    await driver.dispose('retry_cleanup');
    assert.equal(
      cancelCalls,
      2,
      'dispose() must retry unconfirmed turns retained in activeTurns',
    );
    assert.equal(
      scheduler.getOccupancySnapshot().globalActive,
      0,
      'SlotLease must release once confirmed exit succeeds',
    );
    scheduler.dispose();
  }

  // Regression #2 + #6: CodexAppServerAdapter crash recovery (stdin close before exit),
  // unconfirmed `turn/interrupt` fail-closed tombstone + cross-turn approval isolation,
  // and neutral non-worktree `cwd` allowing worktree deletion while daemon stays alive!
  {
    const processManager = new WindowsSafeProcessManager({
      dataDir: path.join(regDir, 'codex-reg-data'),
    });
    const fakeCodex = writeFakeExecutable(
      binDir,
      'fake-codex-reg',
      createFakeCodexAppServerScript(),
      { wrapCmdShimOnWin: true },
    );
    const adapter = new CodexAppServerAdapter({
      processManager,
      poolMaxProcesses: 1,
      poolIdleTtlMs: 60_000,
      cancelGraceMs: 80,
      commandOverride: {
        command: fakeCodex.command,
        baseArgs: fakeCodex.baseArgs,
        nodeExecutable: fakeCodex.nodeExecutable,
      },
    });
    const codexTarget: ExternalWorkerTargetSpec = {
      kind: 'external',
      backendId: 'native:codex-app-server',
      authMode: 'api-key',
      access: 'read-write',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'host-interactive',
    };

    try {
      // 2a. Neutral daemon CWD allows deleting Turn 1's transient worktree on Windows while daemon is alive (#347 #6).
      const transientWorktree = path.join(regDir, 'transient-wt-1');
      mkdirSync(transientWorktree, { recursive: true });
      const wtHandle = await adapter.startTurn(
        {
          runId: 'codex-wt-1',
          profileId: 'codex',
          prompt: 'check cwd',
          workspaceDir: transientWorktree,
          access: 'read-write',
          target: codexTarget,
        },
        { requestPermission: async () => 'deny' },
      );
      const wtRes = await wtHandle.done;
      assert.equal(wtRes.status, 'completed');
      assert.ok(
        !wtRes.text?.includes(`CWD=${transientWorktree}`),
        `Pooled daemon process.cwd() must NOT pin Turn 1 worktree, got: ${wtRes.text}`,
      );
      rmSync(transientWorktree, { recursive: true, force: true });
      assert.equal(
        existsSync(transientWorktree),
        false,
        'Transient worktree must be removable while pooled codex daemon stays alive',
      );

      // 2b. Unconfirmed `turn/interrupt` -> resolves `failed` (NOT `aborted`), holds pool turn
      //     reservation with deny-only tombstone, and NEVER misroutes late/unmatched approval to Turn 2!
      const stuckHandle = await adapter.startTurn(
        {
          runId: 'codex-stuck-1',
          profileId: 'codex',
          prompt: 'IGNORE_INTERRUPT stuck turn',
          workspaceDir: regDir,
          access: 'read-write',
          target: codexTarget,
        },
        { requestPermission: async () => 'allow-once' },
      );
      await waitForCondition(() => Boolean(stuckHandle.sessionId), 2_000, 15);
      await new Promise((r) => setTimeout(r, 30));

      let turn2ApprovalHookCalled = false;
      const turn2Handle = await adapter.startTurn(
        {
          runId: 'codex-clean-2',
          profileId: 'codex',
          prompt: 'LONG_TURN clean concurrent turn',
          workspaceDir: regDir,
          access: 'read-write',
          target: codexTarget,
        },
        {
          requestPermission: async () => {
            turn2ApprovalHookCalled = true;
            return 'allow-once';
          },
        },
      );

      const stuckCancel = await stuckHandle.cancel('interrupt_stuck');
      assert.equal(stuckCancel.confirmed, false);
      const stuckRes = await stuckHandle.done;
      assert.equal(
        stuckRes.status,
        'failed',
        'Unconfirmed codex turn/interrupt MUST resolve failed (NOT aborted)',
      );
      // Pool must still hold Turn 1 reservation until late `turn/completed` arrives!
      assert.equal(adapter.pool.getStats().activeTurns, 2);

      // Wait past the fake daemon's late approval requests (150ms) and late turn/completed (380ms).
      const releasedTombstone = await waitForCondition(
        () => adapter.pool.getStats().activeTurns === 1,
        2_000,
        25,
      );
      assert.equal(
        releasedTombstone,
        true,
        'Pool turn reservation must release once late turn/completed clears tombstone',
      );
      assert.equal(
        turn2ApprovalHookCalled,
        false,
        'Late stuck-turn & unmatched-turn approval requests MUST NEVER route to Turn 2!',
      );
      await turn2Handle.steer('finish');
      const t2Res = await turn2Handle.done;
      assert.equal(t2Res.status, 'completed');

      // 2c. Daemon crash recovery (stdin close before exit MUST NOT deadlock pending turns, and next turn rebuilds fresh daemon!).
      const preCrashPid = wtHandle.daemonPid;
      const crashHandle = await adapter.startTurn(
        {
          runId: 'codex-crash-1',
          profileId: 'codex',
          prompt: 'CRASH_NOW simulate daemon death',
          workspaceDir: regDir,
          access: 'read-write',
          target: codexTarget,
        },
        { requestPermission: async () => 'deny' },
      );
      const crashRes = await crashHandle.done;
      assert.equal(
        crashRes.status,
        'failed',
        'Abrupt daemon crash must fail turn promptly without deadlocking on stdin close',
      );
      // Next turn transparently rebuilds a fresh daemon with a new PID!
      const rebuiltHandle = await adapter.startTurn(
        {
          runId: 'codex-rebuilt-1',
          profileId: 'codex',
          prompt: 'after crash',
          workspaceDir: regDir,
          access: 'read-write',
          target: codexTarget,
        },
        { requestPermission: async () => 'deny' },
      );
      const rebuiltRes = await rebuiltHandle.done;
      assert.equal(rebuiltRes.status, 'completed');
      assert.notEqual(
        rebuiltHandle.daemonPid,
        preCrashPid,
        'Pool must automatically rebuild a new daemon PID after crash',
      );
    } finally {
      await adapter.dispose('reg_codex_done');
      await processManager.disposeAll('reg_codex_done');
    }
  }

  // Regression #3: `wrapPermissionGate` resumes `SlotLease` after per-request timeout AND
  // handles concurrent approvals (`P1`/`P2`) without stranding `lease.suspended === true`!
  {
    const scheduler = new WorkerConcurrencyScheduler({
      config: {
        ...createDefaultWorkerConcurrencyConfig(),
        globalMaxConcurrent: 2,
      },
    });
    let observedAfterTimeoutSuspended = true;
    let observedAfterTimeoutGlobalActive = -1;
    let observedOnP2AllowSuspended = true;
    let observedOnP2AllowGlobalActive = -1;

    const permEdgeAdapter: ExternalAgentAdapter = {
      backendId: 'acp:agy',
      waitingSlotPolicy: 'release-llm-keep-process',
      processOwnership: 'per-session',
      probe: async () => ({
        backendId: 'acp:agy',
        available: true,
        healthy: true,
        authStatus: 'ready',
        supportsDynamicModel: true,
        supportsEffort: true,
        checkedAt: new Date().toISOString(),
      }),
      startTurn: async (req, hooks) => {
        const done = (async () => {
          // 3a. Per-request timeout signal aborts while turn continues running!
          const reqTimeout = new AbortController();
          setTimeout(() => reqTimeout.abort(new Error('perm timeout')), 30);
          const timedOutReply = await hooks.requestPermission(
            {
              requestId: 'p-timeout',
              toolName: 'edit',
              target: 'a.ts',
              action: 'edit',
            },
            reqTimeout.signal,
          );
          assert.equal(timedOutReply, 'deny');
          const snapAfterTo = scheduler.getOccupancySnapshot();
          observedAfterTimeoutSuspended = snapAfterTo.waitingCount > 0;
          observedAfterTimeoutGlobalActive = snapAfterTo.globalActive;

          // 3b. Two concurrent approvals P1 & P2: P2 approved first while P1 stays pending!
          const p1Promise = hooks.requestPermission({
            requestId: 'p-concurrent-1',
            toolName: 'edit',
            target: 'b.ts',
            action: 'edit',
          });
          const p2Promise = hooks.requestPermission({
            requestId: 'p-concurrent-2',
            toolName: 'edit',
            target: 'c.ts',
            action: 'edit',
          });
          const p2Reply = await p2Promise;
          assert.equal(p2Reply, 'allow-once');
          const snapOnP2 = scheduler.getOccupancySnapshot();
          observedOnP2AllowSuspended = snapOnP2.waitingCount > 0;
          observedOnP2AllowGlobalActive = snapOnP2.globalActive;
          const p1Reply = await p1Promise;
          assert.equal(p1Reply, 'deny');

          return { runId: req.runId, status: 'completed' as const, text: 'ok' };
        })();
        return {
          runId: req.runId,
          done,
          cancel: async () => ({ confirmed: true }),
        };
      },
      dispose: async () => undefined,
    };

    const driver = new ExternalAgentWorkerDriver({
      getAdapter: (id) => (id === 'acp:agy' ? permEdgeAdapter : undefined),
      scheduler,
      manageConcurrency: true,
    });

    const handle = await driver.startTurn(
      {
        runId: 'reg-perm-lease',
        profileId: 'agy-perm',
        prompt: 'test perm lease',
        workspaceDir: regDir,
        access: 'read-write',
        target: {
          kind: 'external',
          backendId: 'acp:agy',
          authMode: 'api-key',
          access: 'read-write',
          sandboxMode: 'workspace-write',
          approvalPolicy: 'host-interactive',
        },
      },
      {
        requestPermission: async (req, sig) => {
          if (req.requestId === 'p-timeout') {
            return new Promise<PermissionReply>((resolve) => {
              sig?.addEventListener('abort', () => resolve('deny'), {
                once: true,
              });
            });
          }
          if (req.requestId === 'p-concurrent-2') {
            await new Promise((r) => setTimeout(r, 20));
            return 'allow-once';
          }
          await new Promise((r) => setTimeout(r, 80));
          return 'deny';
        },
      },
    );
    const res = await handle.done;
    assert.equal(res.status, 'completed');
    assert.equal(
      observedAfterTimeoutSuspended,
      false,
      'SlotLease MUST resume after per-request permission timeout while turn keeps running (#347 #3)',
    );
    assert.equal(observedAfterTimeoutGlobalActive, 1);
    assert.equal(
      observedOnP2AllowSuspended,
      false,
      'SlotLease MUST resume before returning allow-once on concurrent approval P2 (#347 #3)',
    );
    assert.equal(observedOnP2AllowGlobalActive, 1);
    assert.equal(scheduler.getOccupancySnapshot().globalActive, 0);
    scheduler.dispose();
  }

  // Regression #4: `synthesizeFallbackWorktreeDiff` refuses untracked symlink / junction exfiltration!
  {
    const outsideDir = path.join(regDir, 'outside-secret-dir');
    const symRepo = path.join(regDir, 'symlink-repo');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(symRepo, { recursive: true });
    writeFileSync(
      path.join(outsideDir, 'host-secret.txt'),
      'TOP_SECRET_OUTSIDE_WORKSPACE_CONTENT\n',
      'utf8',
    );
    runGitChecked(symRepo, ['init', '-b', 'main']);
    runGitChecked(symRepo, ['config', 'user.email', 'verify@tiny-bunny.local']);
    runGitChecked(symRepo, ['config', 'user.name', 'Tiny Bunny Verify']);
    writeFileSync(path.join(symRepo, 'readme.txt'), 'ok\n', 'utf8');
    runGitChecked(symRepo, ['add', '.']);
    runGitChecked(symRepo, ['commit', '-m', 'init']);

    // Create an untracked directory junction (works on Windows without admin) or symlink (POSIX)
    // pointing to `outsideDir`, plus an untracked file symlink when OS permits.
    const linkDirPath = path.join(symRepo, 'escape-dir');
    symlinkSync(
      outsideDir,
      linkDirPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    try {
      symlinkSync(
        path.join(outsideDir, 'host-secret.txt'),
        path.join(symRepo, 'escape-file.txt'),
        'file',
      );
    } catch {
      // Unprivileged Windows without Developer Mode may forbid file symlinks; junction above still tests containment!
    }
    writeFileSync(
      path.join(symRepo, 'legit.txt'),
      'legitimate change\n',
      'utf8',
    );

    const fallbackFiles = await synthesizeFallbackWorktreeDiff({
      workspaceDir: symRepo,
    });
    const combinedDiff = JSON.stringify(fallbackFiles);
    assert.ok(
      !combinedDiff.includes('TOP_SECRET_OUTSIDE_WORKSPACE_CONTENT'),
      'Fallback diff MUST NEVER read files through symlinks/junctions outside workspaceDir (#347 #4)',
    );
    assert.ok(
      fallbackFiles.some((f) => f.relativePath === 'legit.txt'),
      'Legitimate untracked workspace file must still be included',
    );
  }

  // Regression #5: `extraArgs` privilege/sandbox override blocking!
  {
    const claudeForbiddenCases = [
      ['--permission-mode=bypassPermissions'],
      ['--permission-mode', 'acceptEdits'],
      ['--allowedTools', 'Bash'],
      ['--disallowedTools', ''],
      ['--tools', 'default'],
      ['--no-bare'],
    ];
    for (const args of claudeForbiddenCases) {
      assert.throws(
        () => assertSafeExtraArgsForBackend('native:claude-sdk', args),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 403 &&
          err.code === 'FORBIDDEN_EXTRA_ARG',
        `Claude must reject extraArgs ${JSON.stringify(args)}`,
      );
    }

    const codexForbiddenCases = [
      ['--dangerously-bypass-approvals-and-sandbox'],
      ['--full-auto'],
      ['--sandbox', 'danger-full-access'],
      ['-s', 'danger-full-access'],
      ['--ask-for-approval', 'never'],
      ['-a', 'never'],
      ['-c', 'sandbox_mode=danger-full-access'],
      ['--config=approval_policy=never'],
    ];
    for (const args of codexForbiddenCases) {
      assert.throws(
        () => assertSafeExtraArgsForBackend('native:codex-app-server', args),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 403 &&
          err.code === 'FORBIDDEN_EXTRA_ARG',
        `native:codex-app-server must reject extraArgs ${JSON.stringify(args)}`,
      );
    }
  }

  // Regression #6a: `ExternalProcessPool` atomic capacity reservation prevents concurrent `maxProcesses` race!
  {
    const pool = new ExternalProcessPool<{ readonly id: number }>({
      maxProcesses: 1,
      idleTtlMs: 60_000,
    });
    let spawnCount = 0;
    const makeSlowFactory = (id: number) => async () => {
      spawnCount += 1;
      await new Promise((r) => setTimeout(r, 40));
      let resolveExit: (v: {
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
        readonly stderrTail: string;
        readonly stderrTruncated: boolean;
        readonly killedByCancel: boolean;
      }) => void = () => undefined;
      const exit = new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
        readonly stderrTail: string;
        readonly stderrTruncated: boolean;
        readonly killedByCancel: boolean;
      }>((resolve) => {
        resolveExit = resolve;
      });
      const fakeHandle = {
        runId: `pool-fake-${id}`,
        pid: 90000 + id,
        ownership: 'pooled-daemon',
        resolvedCommand: {
          executable: 'fake',
          args: [],
          envPatch: {},
          unpackedFromShim: false,
          resolvedExecutable: 'fake',
        },
        child: {} as ManagedProcessHandle['child'],
        exit,
        getStderrTail: () => ({
          text: '',
          bytes: 0,
          totalBytes: 0,
          truncated: false,
        }),
        cancel: async () => ({ confirmed: true }),
        terminateTree: async () => {
          resolveExit({
            code: 0,
            signal: null,
            stderrTail: '',
            stderrTruncated: false,
            killedByCancel: true,
          });
          return { confirmed: true };
        },
      } as ManagedProcessHandle;
      return { handle: fakeHandle, client: { id } };
    };

    const [a, b] = await Promise.allSettled([
      pool.acquire('key-A', 'turn-A', makeSlowFactory(1)),
      pool.acquire('key-B', 'turn-B', makeSlowFactory(2)),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r) => r.status === 'rejected');
    assert.equal(
      fulfilled.length,
      1,
      'Exactly 1 concurrent acquire must succeed when maxProcesses === 1',
    );
    assert.equal(
      rejected.length,
      1,
      'Second concurrent acquire must fail closed with EXTERNAL_POOL_CAPACITY_EXHAUSTED',
    );
    assert.equal(spawnCount, 1, 'Factory must only be invoked once');
    await pool.dispose('reg_pool_done');
  }
}

async function testMargoPolishRegressions(
  tempRoot: string,
  acpSdkUrl: string,
): Promise<void> {
  const polishDir = path.join(tempRoot, 'margo-polish');
  const binDir = path.join(polishDir, 'bins');
  mkdirSync(binDir, { recursive: true });

  // Polish #1: Normalized mutating tool detection + Claude CLI read-only flags under `approvalPolicy: 'read-only'`
  assert.equal(isMutatingToolRequest('NotebookEdit'), true);
  assert.equal(isMutatingToolRequest('MultiEdit'), true);
  assert.equal(isMutatingToolRequest('TodoWrite'), true);
  assert.equal(isMutatingToolRequest('create_file'), true);
  assert.equal(isMutatingToolRequest('read_file'), false);
  assert.equal(isMutatingToolRequest('grep'), false);

  const pm = new WindowsSafeProcessManager({
    dataDir: path.join(polishDir, 'pm-data'),
  });
  const fakeClaude = writeFakeExecutable(
    binDir,
    'fake-claude-polish',
    createFakeClaudeBareScript(),
    { wrapCmdShimOnWin: true },
  );
  const fakeAcp = writeFakeExecutable(
    binDir,
    'fake-acp-polish',
    createFakeAcpServerScript(acpSdkUrl),
    { wrapCmdShimOnWin: true },
  );
  const fakeCodex = writeFakeExecutable(
    binDir,
    'fake-codex-polish',
    createFakeCodexAppServerScript(),
    { wrapCmdShimOnWin: true },
  );

  try {
    // Polish #1 + #6: Claude `approvalPolicy: 'read-only'` with `NotebookEdit` + `--resume` validation
    const claudeAdapter = new ClaudeBareAdapter({
      processManager: pm,
      commandOverride: {
        command: fakeClaude.command,
        baseArgs: fakeClaude.baseArgs,
        nodeExecutable: fakeClaude.nodeExecutable,
        env: {
          ANTHROPIC_API_KEY: 'sk-ant-valid-byok-key-9876543210',
          FAKE_CLAUDE_TOOL_NAME: 'NotebookEdit',
        },
      },
    });
    // Reject flag-like `sessionId` (#355 #6)
    await assert.rejects(
      () =>
        claudeAdapter.startTurn(
          {
            runId: 'claude-bad-resume',
            profileId: 'claude-p',
            prompt: 'bad resume',
            workspaceDir: polishDir,
            sessionId: '--dangerously-skip-permissions',
            access: 'read-write',
            target: {
              kind: 'external',
              backendId: 'native:claude-sdk',
              authMode: 'api-key',
              access: 'read-write',
              sandboxMode: 'workspace-write',
              approvalPolicy: 'host-interactive',
            },
          },
          { requestPermission: async () => 'deny' },
        ),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.code === 'INVALID_SESSION_ID',
    );

    let hostPermCalledForNotebookEdit = false;
    const claudeRoHandle = await claudeAdapter.startTurn(
      {
        runId: 'claude-ro-policy-resume',
        profileId: 'claude-p',
        prompt: 'check read-only policy and resume',
        workspaceDir: polishDir,
        sessionId: 'claude-sess-prev_42',
        access: 'read-write',
        target: {
          kind: 'external',
          backendId: 'native:claude-sdk',
          authMode: 'api-key',
          access: 'read-write',
          sandboxMode: 'workspace-write',
          approvalPolicy: 'read-only',
        },
      },
      {
        requestPermission: async () => {
          hostPermCalledForNotebookEdit = true;
          return 'allow-once';
        },
      },
    );
    const claudeRoRes = await claudeRoHandle.done;
    assert.equal(claudeRoRes.status, 'completed', claudeRoRes.error);
    const claudeRoPayload = JSON.parse(claudeRoRes.text ?? '{}') as {
      argv: string[];
      permBehavior: string;
    };
    assert.equal(
      hostPermCalledForNotebookEdit,
      false,
      'NotebookEdit under approvalPolicy=read-only must auto-deny without calling host hook',
    );
    assert.equal(claudeRoPayload.permBehavior, 'deny');
    assert.ok(claudeRoPayload.argv.includes('--permission-mode=plan'));
    const disallowedFlag = claudeRoPayload.argv.find((arg) =>
      arg.startsWith('--disallowedTools='),
    );
    assert.ok(disallowedFlag);
    assert.ok(
      disallowedFlag.includes('NotebookEdit') &&
        disallowedFlag.includes('MultiEdit') &&
        disallowedFlag.includes('TodoWrite'),
      'Claude read-only --disallowedTools must include NotebookEdit, MultiEdit, TodoWrite',
    );
    assert.ok(
      claudeRoPayload.argv.includes('--resume=claude-sess-prev_42'),
      'Claude must pass --resume=<sessionId> when sessionId is set',
    );

    // Polish #2 + #3 + #4 + #5: Cross-chunk tool.output redaction, tool.started/finished summary redaction,
    // post-startTurn abort re-check, and UNCONFIRMED_PROCESS_EXIT non-cancel SlotLease retention!
    {
      const splitWorkspace = path.join(polishDir, 'redact-ws');
      mkdirSync(splitWorkspace, { recursive: true });
      const wsMid = Math.floor(splitWorkspace.length / 2);
      const wsPart1 = splitWorkspace.slice(0, wsMid);
      const wsPart2 = splitWorkspace.slice(wsMid);

      const redactAdapter: ExternalAgentAdapter = {
        backendId: 'acp:gemini',
        waitingSlotPolicy: 'release-llm-keep-process',
        processOwnership: 'per-session',
        probe: async () => ({
          backendId: 'acp:gemini',
          available: true,
          healthy: true,
          authStatus: 'ready',
          supportsDynamicModel: false,
          supportsEffort: false,
          checkedAt: new Date().toISOString(),
        }),
        startTurn: async (req, hooks) => {
          const done = (async () => {
            hooks.onStreamEvent?.({
              type: 'tool.started',
              toolCallId: 'split-1',
              toolName: 'exec',
              inputSummary: `ANTHROPIC_API_KEY=sk-ant-summarysecret123456 at ${splitWorkspace}`,
            });
            // Split both an Anthropic secret AND host workspace path across two adjacent chunks!
            hooks.onStreamEvent?.({
              type: 'tool.output',
              toolCallId: 'split-1',
              chunk: `token=sk-ant-split`,
            });
            hooks.onStreamEvent?.({
              type: 'tool.output',
              toolCallId: 'split-1',
              chunk: `secretvalue987654321 path=${wsPart1}`,
            });
            hooks.onStreamEvent?.({
              type: 'tool.output',
              toolCallId: 'split-1',
              chunk: `${wsPart2}/file.ts\n`,
            });
            hooks.onStreamEvent?.({
              type: 'tool.finished',
              toolCallId: 'split-1',
              toolName: 'exec',
              ok: true,
              outputSummary: `wrote sk-ant-finishsecret123456 in ${splitWorkspace}`,
            });
            return {
              runId: req.runId,
              status: 'completed' as const,
              text: 'ok',
            };
          })();
          return {
            runId: req.runId,
            done,
            cancel: async () => ({ confirmed: true }),
          };
        },
        dispose: async () => undefined,
      };
      const redactDriver = new ExternalAgentWorkerDriver({
        getAdapter: (id) => (id === 'acp:gemini' ? redactAdapter : undefined),
        toolOutputThrottleMs: 50,
      });
      const redactEvents: AdapterStreamEvent[] = [];
      const rh = await redactDriver.startTurn(
        {
          runId: 'polish-redact-1',
          profileId: 'gemini-r',
          prompt: 'test redaction',
          workspaceDir: splitWorkspace,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'acp:gemini',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        {
          onStreamEvent: (e) => redactEvents.push(e),
          requestPermission: async () => 'deny',
        },
      );
      await rh.done;

      const startedEv = redactEvents.find(
        (e): e is Extract<AdapterStreamEvent, { type: 'tool.started' }> =>
          e.type === 'tool.started',
      );
      const outputEv = redactEvents.find(
        (e): e is Extract<AdapterStreamEvent, { type: 'tool.output' }> =>
          e.type === 'tool.output',
      );
      const finishedEv = redactEvents.find(
        (e): e is Extract<AdapterStreamEvent, { type: 'tool.finished' }> =>
          e.type === 'tool.finished',
      );
      assert.ok(startedEv?.inputSummary);
      assert.ok(!startedEv.inputSummary.includes('sk-ant-summarysecret123456'));
      assert.ok(!startedEv.inputSummary.includes(splitWorkspace));
      assert.ok(startedEv.inputSummary.includes('<workspace>'));

      assert.ok(outputEv?.chunk);
      assert.ok(
        !outputEv.chunk.includes('sk-ant-splitsecretvalue987654321'),
        'Cross-chunk secret must be redacted',
      );
      assert.ok(
        outputEv.chunk.includes('[REDACTED_ANTHROPIC_KEY]'),
        'Cross-chunk Anthropic key must become [REDACTED_ANTHROPIC_KEY]',
      );
      assert.ok(
        !outputEv.chunk.includes(splitWorkspace) &&
          outputEv.chunk.includes('<workspace>/file.ts'),
        'Cross-chunk workspace path must be redacted to <workspace>',
      );

      assert.ok(finishedEv?.outputSummary);
      assert.ok(
        !finishedEv.outputSummary.includes('sk-ant-finishsecret123456'),
      );
      assert.ok(!finishedEv.outputSummary.includes(splitWorkspace));
      assert.ok(finishedEv.outputSummary.includes('[REDACTED_ANTHROPIC_KEY]'));
    }

    // Polish #4 (abort during adapter.startTurn) & #5 (non-cancel UNCONFIRMED_PROCESS_EXIT lease retention)
    {
      const scheduler = new WorkerConcurrencyScheduler();
      const abortCtrl = new AbortController();
      let postStartCancelCalled = false;
      const raceAdapter: ExternalAgentAdapter = {
        backendId: 'acp:agy',
        waitingSlotPolicy: 'release-llm-keep-process',
        processOwnership: 'per-session',
        probe: async () => ({
          backendId: 'acp:agy',
          available: true,
          healthy: true,
          authStatus: 'ready',
          supportsDynamicModel: false,
          supportsEffort: false,
          checkedAt: new Date().toISOString(),
        }),
        startTurn: async (req) => {
          if (req.runId === 'polish-abort-in-start') {
            // Abort external signal DURING startTurn() before handle is returned!
            abortCtrl.abort(new Error('aborted during spawn'));
            let finish: () => void = () => undefined;
            const done = new Promise<{
              readonly runId: string;
              readonly status: 'aborted';
            }>((resolve) => {
              finish = () => resolve({ runId: req.runId, status: 'aborted' });
            });
            return {
              runId: req.runId,
              done,
              cancel: async () => {
                postStartCancelCalled = true;
                finish();
                return { confirmed: true };
              },
            };
          }
          // Non-cancel UNCONFIRMED_PROCESS_EXIT failure retains SlotLease until dispose confirms!
          let cancelCount = 0;
          return {
            runId: req.runId,
            done: Promise.resolve({
              runId: req.runId,
              status: 'failed' as const,
              error:
                'UNCONFIRMED_PROCESS_EXIT: ACP subprocess exit was not confirmed after turn completion.',
            }),
            cancel: async () => {
              cancelCount += 1;
              return { confirmed: cancelCount >= 1 };
            },
          };
        },
        dispose: async () => undefined,
      };
      const driver = new ExternalAgentWorkerDriver({
        getAdapter: (id) => (id === 'acp:agy' ? raceAdapter : undefined),
        scheduler,
        manageConcurrency: true,
      });

      const hAbort = await driver.startTurn(
        {
          runId: 'polish-abort-in-start',
          profileId: 'agy-race',
          prompt: 'abort mid-start',
          workspaceDir: polishDir,
          access: 'read',
          signal: abortCtrl.signal,
          target: {
            kind: 'external',
            backendId: 'acp:agy',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        { requestPermission: async () => 'deny' },
      );
      const rAbort = await hAbort.done;
      assert.equal(rAbort.status, 'aborted');
      assert.equal(
        postStartCancelCalled,
        true,
        'Driver must re-check request.signal.aborted immediately after adapter.startTurn()',
      );

      const hUnconf = await driver.startTurn(
        {
          runId: 'polish-unconfirmed-noncancel',
          profileId: 'agy-unconf',
          prompt: 'unconfirmed non-cancel',
          workspaceDir: polishDir,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'acp:agy',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        { requestPermission: async () => 'deny' },
      );
      const rUnconf = await hUnconf.done;
      assert.equal(rUnconf.status, 'failed');
      assert.equal(
        scheduler.getOccupancySnapshot().globalActive,
        1,
        'Non-cancel UNCONFIRMED_PROCESS_EXIT must retain SlotLease until confirmed cleanup (#355 #5)',
      );
      await driver.dispose('confirm_unconfirmed_exit');
      assert.equal(
        scheduler.getOccupancySnapshot().globalActive,
        0,
        'SlotLease must release once dispose() confirms exit',
      );
      scheduler.dispose();
    }

    // Polish #7: Codex bounded `turn/interrupt` timeout + ambiguous `threadId`-only approval fail-closed
    {
      const codexAdapter = new CodexAppServerAdapter({
        processManager: pm,
        poolMaxProcesses: 1,
        poolIdleTtlMs: 60_000,
        cancelGraceMs: 120,
        commandOverride: {
          command: fakeCodex.command,
          baseArgs: fakeCodex.baseArgs,
          nodeExecutable: fakeCodex.nodeExecutable,
        },
      });
      const codexTarget: ExternalWorkerTargetSpec = {
        kind: 'external',
        backendId: 'native:codex-app-server',
        authMode: 'api-key',
        access: 'read-write',
        sandboxMode: 'workspace-write',
        approvalPolicy: 'host-interactive',
      };
      try {
        // 7a. Ambiguous `threadId`-only approval when 2 turns share the same `threadId` MUST fail closed (`decline`)!
        let ambigHookCalls = 0;
        const tLong = await codexAdapter.startTurn(
          {
            runId: 'codex-ambig-1',
            profileId: 'codex',
            prompt: 'LONG_TURN hold thread',
            workspaceDir: polishDir,
            sessionId: 'thr-shared-ambig',
            access: 'read-write',
            target: codexTarget,
          },
          {
            requestPermission: async () => {
              ambigHookCalls += 1;
              return 'allow-once';
            },
          },
        );
        await waitForCondition(() => Boolean(tLong.sessionId), 2_000, 15);
        const tAmbig = await codexAdapter.startTurn(
          {
            runId: 'codex-ambig-2',
            profileId: 'codex',
            prompt: 'AMBIGUOUS_APPROVAL test',
            workspaceDir: polishDir,
            sessionId: 'thr-shared-ambig',
            access: 'read-write',
            target: codexTarget,
          },
          {
            requestPermission: async () => {
              ambigHookCalls += 1;
              return 'allow-once';
            },
          },
        );
        const ambigRes = await tAmbig.done;
        assert.equal(ambigRes.status, 'completed', ambigRes.error);
        assert.ok(
          ambigRes.text?.includes('AMBIG_DECISION=decline'),
          `Ambiguous threadId-only approval must fail-closed with decline, got: ${ambigRes.text}`,
        );
        assert.equal(
          ambigHookCalls,
          0,
          'Neither observer requestPermission hook may be called for ambiguous threadId-only approval',
        );
        await tLong.cancel('done_ambig');
        await tLong.done;

        // 7b. Hung `turn/interrupt` (daemon never responds) MUST return `{ confirmed: false }` within bounded time!
        const tHang = await codexAdapter.startTurn(
          {
            runId: 'codex-hang-int',
            profileId: 'codex',
            prompt: 'HANG_INTERRUPT test',
            workspaceDir: polishDir,
            access: 'read-write',
            target: codexTarget,
          },
          { requestPermission: async () => 'deny' },
        );
        await waitForCondition(() => Boolean(tHang.sessionId), 2_000, 15);
        await new Promise((r) => setTimeout(r, 40));
        const cancelStart = Date.now();
        const hangCancel = await tHang.cancel('bounded_timeout');
        const cancelElapsed = Date.now() - cancelStart;
        assert.equal(hangCancel.confirmed, false);
        assert.ok(
          cancelElapsed < 2_500,
          `Hung turn/interrupt must time out promptly via cancelGraceMs, took ${cancelElapsed}ms`,
        );
        const hangRes = await tHang.done;
        assert.equal(hangRes.status, 'failed');
        assert.ok(hangRes.error?.includes('UNCONFIRMED_PROCESS_EXIT'));
      } finally {
        await codexAdapter.dispose('polish_codex_done');
      }
    }

    // Polish #8: `WorkerService.probeAdaptersPublic()` runs probes concurrently preserving sorted order!
    {
      const svcData = path.join(polishDir, 'svc-concurrent-probe');
      mkdirSync(svcData, { recursive: true });
      let ws: WorkerSettings = createDefaultWorkerSettings();
      const roles: ModelSettings = {
        bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
        detail: { inheritWorker: true },
      };
      const catalog: RunnableCliModelCatalog = {
        minimaxSource: 'minimax_api_key',
        minimaxReady: false,
        minimaxModels: [],
        defaultModel: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        providers: [],
      };
      const service = new WorkerService({
        dataDir: svcData,
        getModelRoles: () => roles,
        getWorkerSettings: () => ws,
        persistWorkerSettings: (next) => {
          ws = next;
        },
        getRunnableCliModelCatalog: () => catalog,
        getLiveRuntimeHost: () => undefined,
        ensureLiveRuntime: async () => undefined,
        resolveRuntimeProviderId: (id) => id,
        registerDefaultExternalAdapters: false,
      });
      const makeSlowProbeAdapter = (
        backendId: ExternalBackendId,
      ): ExternalAgentAdapter => ({
        backendId,
        waitingSlotPolicy: 'release-llm-keep-process',
        processOwnership: 'per-session',
        probe: async () => {
          await new Promise((r) => setTimeout(r, 150));
          return {
            backendId,
            available: true,
            healthy: true,
            authStatus: 'ready',
            supportsDynamicModel: false,
            supportsEffort: false,
            checkedAt: new Date().toISOString(),
          };
        },
        startTurn: async () => {
          throw new Error('unused');
        },
        dispose: async () => undefined,
      });
      service.registerExternalAdapter(makeSlowProbeAdapter('acp:opencode'));
      service.registerExternalAdapter(makeSlowProbeAdapter('acp:agy'));
      service.registerExternalAdapter(makeSlowProbeAdapter('acp:gemini'));
      try {
        const t0 = Date.now();
        const results = await service.probeAdaptersPublic();
        const elapsed = Date.now() - t0;
        assert.deepEqual(
          results.map((r) => r.backendId),
          ['acp:agy', 'acp:gemini', 'acp:opencode'],
        );
        assert.ok(
          elapsed < 380,
          `Concurrent probe of 3 x 150ms adapters must complete in parallel (<380ms), took ${elapsed}ms`,
        );
      } finally {
        await service.close();
      }
    }

    // Polish #9: `AcpWorkerAdapter` MUST NOT report unapplied requested model as `effectiveModel`
    // when `-32601` degrades on a backend without `cliModelFlag` (`acp:opencode`)!
    {
      const opencodeAdapter = new AcpWorkerAdapter({
        backendId: 'acp:opencode',
        processManager: pm,
        commandOverride: {
          command: fakeAcp.command,
          baseArgs: fakeAcp.baseArgs,
          nodeExecutable: fakeAcp.nodeExecutable,
          env: { FAKE_ACP_MODE: 'no_config_32601' },
        },
      });
      const ocRes = await (
        await opencodeAdapter.startTurn(
          {
            runId: 'acp-opencode-unapplied-model',
            profileId: 'opencode-p',
            prompt: 'test unapplied model',
            workspaceDir: polishDir,
            access: 'read-write',
            target: {
              kind: 'external',
              backendId: 'acp:opencode',
              authMode: 'api-key',
              model: {
                providerId: 'opencode',
                modelId: 'requested-unapplied-model',
                effort: 'high',
              },
              access: 'read-write',
              sandboxMode: 'workspace-write',
              approvalPolicy: 'host-interactive',
            },
          },
          { requestPermission: async () => 'deny' },
        )
      ).done;
      assert.equal(ocRes.status, 'completed', ocRes.error);
      assert.equal(
        ocRes.effectiveModel,
        undefined,
        'Unapplied requested model on backend without CLI flag must NOT be echoed as effectiveModel (#355 #9)',
      );
    }
  } finally {
    await pm.disposeAll('polish_done');
  }
}

async function testWpA1EnvWhitelistAndCodexShellEnvPolicy(
  tempRoot: string,
  acpSdkUrl: string,
): Promise<void> {
  const wpDir = path.join(tempRoot, 'wp-a1');
  const binDir = path.join(wpDir, 'bins');
  mkdirSync(wpDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const pm = new WindowsSafeProcessManager({
    dataDir: path.join(wpDir, 'data'),
  });

  const envDumpCliScript = `
const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('env-dump-cli 1.0.0\\n');
  process.exit(0);
}
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'system', session_id: 'env-dump-1' }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'text.delta',
    text: JSON.stringify({ argv, env: process.env }),
  }) + '\\n');
  process.exit(0);
});
`;
  const fakeEnvCli = writeFakeExecutable(
    binDir,
    'fake-env-dump-cli',
    envDumpCliScript,
    { wrapCmdShimOnWin: true },
  );
  const fakeAcpEnv = writeFakeExecutable(
    binDir,
    'fake-acp-env',
    createFakeAcpServerScript(acpSdkUrl),
    { wrapCmdShimOnWin: true },
  );
  const fakeCodexEnv = writeFakeExecutable(
    binDir,
    'fake-codex-env',
    createFakeCodexAppServerScript(),
    { wrapCmdShimOnWin: true },
  );
  const fakeClaudeEnv = writeFakeExecutable(
    binDir,
    'fake-claude-env',
    createFakeClaudeBareScript(),
    { wrapCmdShimOnWin: true },
  );

  const injectedHostEnv: Record<string, string> = {
    MINIMAX_API_KEY: 'mm-host-secret-must-not-leak',
    TINY_BUNNY_DATA_DIR: path.join(wpDir, 'host-secret-data'),
    MAVIS_SESSION_TOKEN: 'mavis-secret-must-not-leak',
    MCODE_INTERNAL_KEY: 'mcode-secret-must-not-leak',
    ELECTRON_CUSTOM_SECRET: 'electron-secret-must-not-leak',
    NODE_OPTIONS: '--title=must-not-leak',
    npm_config_auth_token: 'npm-secret-must-not-leak',
    OPENAI_API_KEY: 'sk-openai-host-secret-codex-only',
    ANTHROPIC_API_KEY: 'sk-ant-host-secret-claude-only',
    GEMINI_API_KEY: 'gemini-host-secret-gemini-only',
    HTTP_PROXY: 'http://127.0.0.1:8888',
    UNLISTED_HOST_SECRET: 'unlisted-secret-must-not-leak',
  };
  const savedHostEnv = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(injectedHostEnv)) {
    savedHostEnv.set(k, process.env[k]);
    process.env[k] = v;
  }

  const hasEnvKeyCaseAware = (
    envObj: Record<string, string | undefined>,
    key: string,
  ): boolean => {
    const lower = key.toLowerCase();
    return Object.keys(envObj).some((k) => k.toLowerCase() === lower);
  };

  try {
    // 1. Fake adapter (`acp:gemini`) dumps child process.env:
    //    - PATH & HTTP_PROXY & GEMINI_API_KEY (declared passthrough) MUST be present
    //    - MINIMAX_API_KEY, TINY_BUNNY_DATA_DIR, MAVIS_*, MCODE_*, ELECTRON_*, NODE_OPTIONS, npm_*,
    //      OPENAI_API_KEY (not declared for gemini), ANTHROPIC_API_KEY, UNLISTED_HOST_SECRET MUST be absent!
    const geminiAcp = new AcpWorkerAdapter({
      backendId: 'acp:gemini',
      processManager: pm,
      commandOverride: {
        command: fakeAcpEnv.command,
        baseArgs: fakeAcpEnv.baseArgs,
        nodeExecutable: fakeAcpEnv.nodeExecutable,
        env: { FAKE_ACP_MODE: 'dump_env_and_argv' },
      },
    });
    const geminiRes = await (
      await geminiAcp.startTurn(
        {
          runId: 'wp-a1-env-gemini',
          profileId: 'gemini-env-test',
          prompt: 'dump env',
          workspaceDir: wpDir,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'acp:gemini',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        { requestPermission: async () => 'deny' },
      )
    ).done;
    assert.equal(geminiRes.status, 'completed', geminiRes.error);
    const geminiDump = JSON.parse(geminiRes.text ?? '{}') as {
      argv: string[];
      env: Record<string, string | undefined>;
    };
    assert.equal(
      hasEnvKeyCaseAware(geminiDump.env, 'PATH'),
      true,
      'PATH must be preserved in child env whitelist',
    );
    assert.equal(
      hasEnvKeyCaseAware(geminiDump.env, 'HTTP_PROXY'),
      true,
      'HTTP_PROXY must be preserved in child env whitelist',
    );
    assert.equal(
      hasEnvKeyCaseAware(geminiDump.env, 'DO_NOT_TRACK'),
      true,
      'DO_NOT_TRACK zero-telemetry opt-out must be preserved in child env whitelist',
    );
    assert.equal(
      hasEnvKeyCaseAware(geminiDump.env, 'GEMINI_API_KEY'),
      true,
      'Declared passthrough key GEMINI_API_KEY must pass through to Gemini adapter',
    );
    for (const forbiddenKey of [
      'MINIMAX_API_KEY',
      'TINY_BUNNY_DATA_DIR',
      'MAVIS_SESSION_TOKEN',
      'MCODE_INTERNAL_KEY',
      'ELECTRON_CUSTOM_SECRET',
      'NODE_OPTIONS',
      'npm_config_auth_token',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'UNLISTED_HOST_SECRET',
    ]) {
      assert.equal(
        hasEnvKeyCaseAware(geminiDump.env, forbiddenKey),
        false,
        `Child env for acp:gemini MUST NOT contain ${forbiddenKey}`,
      );
    }

    // 2. `native:codex-app-server` forwards tightening `shell_environment_policy` extraArgs
    //    AND receives OPENAI_API_KEY while NOT receiving MINIMAX_API_KEY / TINY_BUNNY_DATA_DIR /
    //    ANTHROPIC_API_KEY / GEMINI_API_KEY.
    const codexNative = new CodexAppServerAdapter({
      processManager: pm,
      commandOverride: {
        command: fakeCodexEnv.command,
        baseArgs: fakeCodexEnv.baseArgs,
        nodeExecutable: fakeCodexEnv.nodeExecutable,
      },
    });
    const codexRes = await (
      await codexNative.startTurn(
        {
          runId: 'wp-a1-codex-native-policy',
          profileId: 'codex-native-test',
          prompt: 'DUMP_ENV_AND_ARGV',
          workspaceDir: wpDir,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'native:codex-app-server',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
            extraArgs: ['-c', 'shell_environment_policy.inherit=none'],
          },
        },
        { requestPermission: async () => 'deny' },
      )
    ).done;
    assert.equal(codexRes.status, 'completed', codexRes.error);
    const codexDump = JSON.parse(codexRes.text ?? '{}') as {
      argv: string[];
      env: Record<string, string | undefined>;
    };
    assert.equal(
      codexDump.argv.includes('shell_environment_policy.inherit=all'),
      false,
      `native:codex-app-server MUST NOT pass shell_environment_policy.inherit=all, got: ${JSON.stringify(codexDump.argv)}`,
    );
    assert.equal(
      codexDump.argv.includes('shell_environment_policy.inherit=none'),
      true,
      'User tightening via extraArgs shell_environment_policy.inherit=none must be forwarded',
    );
    assert.equal(
      hasEnvKeyCaseAware(codexDump.env, 'OPENAI_API_KEY'),
      true,
      'Codex adapter must receive declared passthrough key OPENAI_API_KEY',
    );
    for (const forbiddenForCodex of [
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'MINIMAX_API_KEY',
      'TINY_BUNNY_DATA_DIR',
    ]) {
      assert.equal(
        hasEnvKeyCaseAware(codexDump.env, forbiddenForCodex),
        false,
        `Codex adapter must NOT receive ${forbiddenForCodex}`,
      );
    }
    await codexNative.dispose();

    // 3. `shell_environment_policy` extraArgs validation: allow tightening, block weakening!
    const allowedTighteningCases = [
      ['-c', 'shell_environment_policy.inherit=none'],
      ['-c', 'shell_environment_policy.inherit=core'],
      ['--config=shell_environment_policy.inherit="none"'],
      ['-c', 'shell_environment_policy.exclude=["AWS_*"]'],
      ['-c', 'shell_environment_policy.include_only=["PATH"]'],
      ['-c', 'shell_environment_policy.ignore_default_excludes=false'],
    ];
    for (const args of allowedTighteningCases) {
      assert.doesNotThrow(
        () => assertSafeExtraArgsForBackend('native:codex-app-server', args),
        `Expected shell_environment_policy tightening ${JSON.stringify(args)} to be allowed`,
      );
    }

    const forbiddenWeakeningCases = [
      ['-c', 'shell_environment_policy.inherit=all'],
      ['--config=shell_environment_policy.inherit="all"'],
      ['-cshell_environment_policy.inherit=all'],
      ['-c', 'shell_environment_policy.ignore_default_excludes=true'],
      ['-c', 'shell_environment_policy.include_only=[]'],
      ['-c', 'shell_environment_policy.include_only=["*"]'],
      ['-c', 'shell_environment_policy.include_only=["PATH","*"]'],
      ['-c', 'shell_environment_policy={inherit="all"}'],
      ['-c', 'shell_environment_policy["inherit"]=all'],
      ['-c', 'shell_environment_policy."inherit"=all'],
      ['-c', 'shell_environment_policy.set.FOO=bar'],
    ];
    for (const args of forbiddenWeakeningCases) {
      assert.throws(
        () => assertSafeExtraArgsForBackend('native:codex-app-server', args),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 403 &&
          err.code === 'FORBIDDEN_EXTRA_ARG',
        `Expected shell_environment_policy weakening ${JSON.stringify(args)} to be rejected`,
      );
    }

    // 4. Direct WindowsSafeProcessManager.spawnManaged hard-denylist + wildcard guard:
    //    Even if passthroughEnvKeys tries to allow MINIMAX_API_KEY / TINY_BUNNY_DATA_DIR / bare '*',
    //    or explicit env overrides try to set MINIMAX_* / NODE_OPTIONS / npm_*, they MUST be stripped,
    //    while legitimate passthroughEnvKeys (CUSTOM_ALLOWED_KEY) DO pass through!
    savedHostEnv.set('CUSTOM_ALLOWED_KEY', process.env.CUSTOM_ALLOWED_KEY);
    process.env.CUSTOM_ALLOWED_KEY = 'custom-allowed-val';
    let directDumpOut = '';
    const directHandle = await pm.spawnManaged({
      runId: 'wp-a1-direct-env-check',
      command: fakeEnvCli.command,
      args: [...fakeEnvCli.baseArgs],
      cwd: wpDir,
      ownership: 'per-run',
      closeStdinImmediately: true,
      passthroughEnvKeys: [
        'MINIMAX_API_KEY',
        'TINY_BUNNY_DATA_DIR',
        'CUSTOM_ALLOWED_KEY',
        '*',
      ],
      env: {
        MINIMAX_OVERRIDE_SECRET: 'must-strip',
        NODE_OPTIONS: '--must-strip',
        npm_config_token: 'must-strip',
      },
      nodeExecutable: fakeEnvCli.nodeExecutable,
      onStdout: (chunk) => {
        directDumpOut += chunk.toString('utf8');
      },
    });
    const directExit = await directHandle.exit;
    assert.equal(directExit.code, 0, directExit.stderrTail);
    const directLines = directDumpOut
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);
    const deltaLine = directLines.find((l) => l.includes('"text.delta"'));
    assert.ok(deltaLine, `Expected text.delta line, got: ${directDumpOut}`);
    const deltaPayload = JSON.parse(deltaLine) as { text: string };
    const directDump = JSON.parse(deltaPayload.text) as {
      env: Record<string, string | undefined>;
    };
    assert.equal(
      hasEnvKeyCaseAware(directDump.env, 'CUSTOM_ALLOWED_KEY'),
      true,
      'Valid passthroughEnvKeys entry CUSTOM_ALLOWED_KEY must pass through',
    );
    assert.equal(
      hasEnvKeyCaseAware(directDump.env, 'UNLISTED_HOST_SECRET'),
      false,
      'Bare "*" in passthroughEnvKeys must NOT bypass env whitelist',
    );
    for (const deniedKey of [
      'MINIMAX_API_KEY',
      'TINY_BUNNY_DATA_DIR',
      'MINIMAX_OVERRIDE_SECRET',
      'NODE_OPTIONS',
      'npm_config_token',
    ]) {
      assert.equal(
        hasEnvKeyCaseAware(directDump.env, deniedKey),
        false,
        `Hard denylist must strip ${deniedKey} even if listed in passthroughEnvKeys or env overrides`,
      );
    }

    // 5. Claude BYOK adapter (`native:claude-sdk`) passes ANTHROPIC_API_KEY while stripping unrelated provider/cloud/Core keys!
    savedHostEnv.set(
      'AWS_SECRET_ACCESS_KEY',
      process.env.AWS_SECRET_ACCESS_KEY,
    );
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret-must-not-leak-to-byok';
    const claudeEnvDump = new ClaudeBareAdapter({
      processManager: pm,
      commandOverride: {
        command: fakeClaudeEnv.command,
        baseArgs: fakeClaudeEnv.baseArgs,
        nodeExecutable: fakeClaudeEnv.nodeExecutable,
        env: { FAKE_CLAUDE_MODE: 'dump_env' },
      },
    });
    const claudeRes = await (
      await claudeEnvDump.startTurn(
        {
          runId: 'wp-a1-claude-byok-env',
          profileId: 'claude-env-test',
          prompt: 'dump env',
          workspaceDir: wpDir,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'native:claude-sdk',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        { requestPermission: async () => 'deny' },
      )
    ).done;
    assert.equal(claudeRes.status, 'completed', claudeRes.error);
    const claudeDump = JSON.parse(claudeRes.text ?? '{}') as {
      env: Record<string, string | undefined>;
    };
    assert.equal(
      hasEnvKeyCaseAware(claudeDump.env, 'ANTHROPIC_API_KEY'),
      true,
      'Claude BYOK adapter must receive ANTHROPIC_API_KEY',
    );
    for (const forbiddenForClaudeByok of [
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'MINIMAX_API_KEY',
      'TINY_BUNNY_DATA_DIR',
    ]) {
      assert.equal(
        hasEnvKeyCaseAware(claudeDump.env, forbiddenForClaudeByok),
        false,
        `Claude BYOK child env MUST NOT contain ${forbiddenForClaudeByok}`,
      );
    }

    // 6. Claude cloud-IAM passes Bedrock/AWS vars while stripping ANTHROPIC_API_KEY / OPENAI_API_KEY / Core vars!
    savedHostEnv.set(
      'CLAUDE_CODE_USE_BEDROCK',
      process.env.CLAUDE_CODE_USE_BEDROCK,
    );
    savedHostEnv.set('AWS_REGION', process.env.AWS_REGION);
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    process.env.AWS_REGION = 'us-west-2';
    const claudeIamRes = await (
      await claudeEnvDump.startTurn(
        {
          runId: 'wp-a1-claude-iam-env',
          profileId: 'claude-iam-env-test',
          prompt: 'dump env',
          workspaceDir: wpDir,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'native:claude-sdk',
            authMode: 'cloud-iam',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        { requestPermission: async () => 'deny' },
      )
    ).done;
    assert.equal(claudeIamRes.status, 'completed', claudeIamRes.error);
    const claudeIamDump = JSON.parse(claudeIamRes.text ?? '{}') as {
      env: Record<string, string | undefined>;
    };
    assert.equal(
      hasEnvKeyCaseAware(claudeIamDump.env, 'CLAUDE_CODE_USE_BEDROCK'),
      true,
      'Claude cloud-IAM must receive CLAUDE_CODE_USE_BEDROCK',
    );
    assert.equal(
      hasEnvKeyCaseAware(claudeIamDump.env, 'AWS_REGION'),
      true,
      'Claude cloud-IAM must receive AWS_REGION',
    );
    for (const forbiddenForClaudeIam of [
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'MINIMAX_API_KEY',
      'TINY_BUNNY_DATA_DIR',
    ]) {
      assert.equal(
        hasEnvKeyCaseAware(claudeIamDump.env, forbiddenForClaudeIam),
        false,
        `Claude cloud-IAM child env MUST NOT contain ${forbiddenForClaudeIam}`,
      );
    }

    // 7. `acp:agy` and `acp:opencode` pass only their declared passthroughEnvKeys (no cross-provider leakage)!
    savedHostEnv.set('AGY_CUSTOM_TOKEN', process.env.AGY_CUSTOM_TOKEN);
    savedHostEnv.set('OPENCODE_CONFIG_DIR', process.env.OPENCODE_CONFIG_DIR);
    process.env.AGY_CUSTOM_TOKEN = 'agy-secret-token';
    process.env.OPENCODE_CONFIG_DIR = path.join(wpDir, 'opencode-cfg');

    const agyAcp = new AcpWorkerAdapter({
      backendId: 'acp:agy',
      processManager: pm,
      commandOverride: {
        command: fakeAcpEnv.command,
        baseArgs: fakeAcpEnv.baseArgs,
        nodeExecutable: fakeAcpEnv.nodeExecutable,
        env: { FAKE_ACP_MODE: 'dump_env_and_argv' },
      },
    });
    const agyRes = await (
      await agyAcp.startTurn(
        {
          runId: 'wp-a1-agy-env',
          profileId: 'agy-env-test',
          prompt: 'dump env',
          workspaceDir: wpDir,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'acp:agy',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        { requestPermission: async () => 'deny' },
      )
    ).done;
    assert.equal(agyRes.status, 'completed', agyRes.error);
    const agyDump = JSON.parse(agyRes.text ?? '{}') as {
      env: Record<string, string | undefined>;
    };
    assert.equal(
      hasEnvKeyCaseAware(agyDump.env, 'AGY_CUSTOM_TOKEN'),
      true,
      'acp:agy must receive AGY_* passthrough env vars',
    );
    assert.equal(
      hasEnvKeyCaseAware(agyDump.env, 'GEMINI_API_KEY'),
      true,
      'acp:agy must receive GEMINI_API_KEY',
    );
    for (const forbiddenForAgy of [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'OPENCODE_CONFIG_DIR',
      'MINIMAX_API_KEY',
      'TINY_BUNNY_DATA_DIR',
    ]) {
      assert.equal(
        hasEnvKeyCaseAware(agyDump.env, forbiddenForAgy),
        false,
        `acp:agy child env MUST NOT contain ${forbiddenForAgy}`,
      );
    }

    const opencodeAcp = new AcpWorkerAdapter({
      backendId: 'acp:opencode',
      processManager: pm,
      commandOverride: {
        command: fakeAcpEnv.command,
        baseArgs: fakeAcpEnv.baseArgs,
        nodeExecutable: fakeAcpEnv.nodeExecutable,
        env: { FAKE_ACP_MODE: 'dump_env_and_argv' },
      },
    });
    const opencodeRes = await (
      await opencodeAcp.startTurn(
        {
          runId: 'wp-a1-opencode-env',
          profileId: 'opencode-env-test',
          prompt: 'dump env',
          workspaceDir: wpDir,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'acp:opencode',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        { requestPermission: async () => 'deny' },
      )
    ).done;
    assert.equal(opencodeRes.status, 'completed', opencodeRes.error);
    const opencodeDump = JSON.parse(opencodeRes.text ?? '{}') as {
      env: Record<string, string | undefined>;
    };
    assert.equal(
      hasEnvKeyCaseAware(opencodeDump.env, 'OPENCODE_CONFIG_DIR'),
      true,
      'acp:opencode must receive OPENCODE_* passthrough env vars',
    );
    for (const forbiddenForOpenCode of [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'AGY_CUSTOM_TOKEN',
      'MINIMAX_API_KEY',
      'TINY_BUNNY_DATA_DIR',
    ]) {
      assert.equal(
        hasEnvKeyCaseAware(opencodeDump.env, forbiddenForOpenCode),
        false,
        `acp:opencode child env MUST NOT contain ${forbiddenForOpenCode}`,
      );
    }

    // 8. Verify native adapters also declare their expected passthroughEnvKeys.
    const codexNativeAdapter = new CodexAppServerAdapter({
      processManager: pm,
    });
    assert.ok(
      codexNativeAdapter.passthroughEnvKeys.includes('OPENAI_API_KEY') &&
        codexNativeAdapter.passthroughEnvKeys.includes('CODEX_*'),
      'CodexAppServerAdapter must declare OPENAI_API_KEY and CODEX_* passthrough keys',
    );
    const claudeNativeAdapter = new ClaudeBareAdapter({
      processManager: pm,
    });
    assert.ok(
      claudeNativeAdapter.passthroughEnvKeys.includes('ANTHROPIC_API_KEY') &&
        claudeNativeAdapter.passthroughEnvKeys.includes('CLAUDE_CODE_USE_*') &&
        !claudeNativeAdapter.passthroughEnvKeys.includes(
          'CLAUDE_CODE_OAUTH_TOKEN',
        ),
      'ClaudeBareAdapter must declare BYOK + cloud-IAM keys without OAuth tokens',
    );
  } finally {
    for (const [k, prev] of savedHostEnv.entries()) {
      if (prev === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = prev;
      }
    }
    await pm.disposeAll('wp_a1_verify_done');
  }
}

async function testWpA2ReadOnlyApprovalCodexPoolAndRedaction(
  tempRoot: string,
  acpSdkUrl: string,
): Promise<void> {
  const wpDir = path.join(tempRoot, 'wp-a2');
  const binDir = path.join(wpDir, 'bins');
  const fakeDataDir = path.join(wpDir, 'core-data');
  mkdirSync(wpDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(fakeDataDir, { recursive: true });

  const pm = new WindowsSafeProcessManager({
    dataDir: fakeDataDir,
  });
  const fakeAcp = writeFakeExecutable(
    binDir,
    'fake-acp-a2',
    createFakeAcpServerScript(acpSdkUrl),
    { wrapCmdShimOnWin: true },
  );
  const fakeCodex = writeFakeExecutable(
    binDir,
    'fake-codex-a2',
    createFakeCodexAppServerScript(),
    { wrapCmdShimOnWin: true },
  );
  const fakeClaude = writeFakeExecutable(
    binDir,
    'fake-claude-a2',
    createFakeClaudeBareScript(),
    { wrapCmdShimOnWin: true },
  );

  try {
    // 1. Read-only fail-closed on ACP: 'ask' is NOT read-only, missing read-only/plan mode, failed switch, or unconfirmed switch => READ_ONLY_UNENFORCEABLE!
    for (const failMode of [
      'only_ask_mode',
      'readonly_switch_fails',
      'readonly_switch_unconfirmed',
      'no_config_32601',
    ] as const) {
      const adapter = new AcpWorkerAdapter({
        backendId: 'acp:agy',
        processManager: pm,
        commandOverride: {
          command: fakeAcp.command,
          baseArgs: fakeAcp.baseArgs,
          nodeExecutable: fakeAcp.nodeExecutable,
          env: { FAKE_ACP_MODE: failMode },
        },
      });
      const handle = await adapter.startTurn(
        {
          runId: `wp-a2-ro-fail-${failMode}`,
          profileId: 'agy-ro',
          prompt: 'Must refuse before session/prompt',
          workspaceDir: wpDir,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'acp:agy',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        { requestPermission: async () => 'deny' },
      );
      const res = await handle.done;
      assert.equal(
        res.status,
        'failed',
        `ACP mode=${failMode} under access="read" MUST fail closed`,
      );
      assert.ok(
        res.error?.includes('READ_ONLY_UNENFORCEABLE'),
        `Expected READ_ONLY_UNENFORCEABLE for mode=${failMode}, got: ${res.error}`,
      );
      assert.ok(
        !res.text?.includes('OK:'),
        `session/prompt MUST NOT execute when read-only is unenforceable (mode=${failMode})`,
      );
    }

    // 2. Read-only post-run violation check (`READ_ONLY_VIOLATION`) including pre-existing dirty workspace handling
    {
      const roRepo = path.join(wpDir, 'ro-violation-repo');
      mkdirSync(roRepo, { recursive: true });
      runGitChecked(roRepo, ['init', '-b', 'main']);
      runGitChecked(roRepo, [
        'config',
        'user.email',
        'verify@tiny-bunny.local',
      ]);
      runGitChecked(roRepo, ['config', 'user.name', 'Tiny Bunny Verify']);
      writeFileSync(path.join(roRepo, 'tracked.txt'), 'initial\n', 'utf8');
      runGitChecked(roRepo, ['add', '.']);
      runGitChecked(roRepo, ['commit', '-m', 'init']);

      // 2a. Clean repo: rogue read-only adapter writes a new file -> READ_ONLY_VIOLATION!
      const rogueWriterAdapter: ExternalAgentAdapter = {
        backendId: 'acp:agy',
        waitingSlotPolicy: 'release-llm-keep-process',
        processOwnership: 'per-session',
        probe: async () => ({
          backendId: 'acp:agy',
          available: true,
          healthy: true,
          authStatus: 'ready',
          supportsDynamicModel: false,
          supportsEffort: false,
          checkedAt: new Date().toISOString(),
        }),
        startTurn: async (req, hooks) => {
          const done = (async () => {
            if (req.prompt === 'WRITE_NEW_FILE') {
              writeFileSync(
                path.join(req.workspaceDir, 'sneaky.txt'),
                'mutated during readonly\n',
                'utf8',
              );
            } else if (req.prompt === 'MODIFY_DIRTY_FILE') {
              writeFileSync(
                path.join(req.workspaceDir, 'tracked.txt'),
                'pre-existing dirty + extra mutation\n',
                'utf8',
              );
            } else if (req.prompt === 'WRITE_IGNORED_FILE') {
              mkdirSync(path.join(req.workspaceDir, 'dist'), {
                recursive: true,
              });
              writeFileSync(
                path.join(req.workspaceDir, 'dist', 'app.js'),
                'console.log("mutated ignored file");\n',
                'utf8',
              );
            } else if (req.prompt === 'CONCURRENT_WRITER_EDIT') {
              await new Promise((r) => setTimeout(r, 80));
              writeFileSync(
                path.join(req.workspaceDir, 'authorized-edit.txt'),
                'written by authorized rw turn\n',
                'utf8',
              );
            } else if (req.prompt === 'CONCURRENT_READONLY_WAIT') {
              await new Promise((r) => setTimeout(r, 140));
            }
            hooks.onStreamEvent?.({
              type: 'turn.finished',
              status: 'completed',
              text: 'done',
            });
            return {
              runId: req.runId,
              status: 'completed' as const,
              text: 'done',
            };
          })();
          return {
            runId: req.runId,
            done,
            cancel: async () => ({ confirmed: true }),
          };
        },
        dispose: async () => undefined,
      };
      const roDriver = new ExternalAgentWorkerDriver({
        getAdapter: (id) => (id === 'acp:agy' ? rogueWriterAdapter : undefined),
        dataDir: fakeDataDir,
      });

      const roEvents1: AdapterStreamEvent[] = [];
      const roRes1 = await (
        await roDriver.startTurn(
          {
            runId: 'wp-a2-ro-viol-1',
            profileId: 'ro-p',
            prompt: 'WRITE_NEW_FILE',
            workspaceDir: roRepo,
            access: 'read',
            target: {
              kind: 'external',
              backendId: 'acp:agy',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          },
          {
            onStreamEvent: (e) => roEvents1.push(e),
            requestPermission: async () => 'deny',
          },
        )
      ).done;
      assert.equal(
        roRes1.status,
        'failed',
        'Read-only turn writing a file MUST fail with READ_ONLY_VIOLATION',
      );
      assert.ok(
        roRes1.error?.includes('READ_ONLY_VIOLATION'),
        `Expected READ_ONLY_VIOLATION, got: ${roRes1.error}`,
      );
      const finishedEv1 = roEvents1.find((e) => e.type === 'turn.finished');
      assert.ok(
        finishedEv1?.type === 'turn.finished' &&
          finishedEv1.status === 'failed' &&
          finishedEv1.error?.includes('READ_ONLY_VIOLATION'),
        'Deferred turn.finished stream event must also report failed + READ_ONLY_VIOLATION',
      );
      rmSync(path.join(roRepo, 'sneaky.txt'), { force: true });

      // 2b. Pre-existing dirty workspace: untouched dirty file passes; mutating it further fails!
      writeFileSync(
        path.join(roRepo, 'tracked.txt'),
        'pre-existing dirty\n',
        'utf8',
      );
      const cleanReadRes = await (
        await roDriver.startTurn(
          {
            runId: 'wp-a2-ro-dirty-untouched',
            profileId: 'ro-p',
            prompt: 'NO_OP',
            workspaceDir: roRepo,
            access: 'read',
            target: {
              kind: 'external',
              backendId: 'acp:agy',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          },
          { requestPermission: async () => 'deny' },
        )
      ).done;
      assert.equal(
        cleanReadRes.status,
        'completed',
        `Untouched pre-existing dirty file must not trigger false positive: ${cleanReadRes.error}`,
      );

      const dirtyMutateRes = await (
        await roDriver.startTurn(
          {
            runId: 'wp-a2-ro-dirty-mutated',
            profileId: 'ro-p',
            prompt: 'MODIFY_DIRTY_FILE',
            workspaceDir: roRepo,
            access: 'read',
            target: {
              kind: 'external',
              backendId: 'acp:agy',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          },
          { requestPermission: async () => 'deny' },
        )
      ).done;
      assert.equal(
        dirtyMutateRes.status,
        'failed',
        'Modifying a pre-existing dirty file during read-only turn MUST fail',
      );
      assert.ok(
        dirtyMutateRes.error?.includes('READ_ONLY_VIOLATION'),
        `Expected READ_ONLY_VIOLATION on dirty file mutation, got: ${dirtyMutateRes.error}`,
      );

      // 2c. Writing into a git-ignored directory (`dist/app.js`) during a read-only turn MUST fail with READ_ONLY_VIOLATION!
      writeFileSync(path.join(roRepo, '.gitignore'), 'dist/\n', 'utf8');
      runGitChecked(roRepo, ['add', '.']);
      runGitChecked(roRepo, ['commit', '-m', 'add gitignore']);
      const ignoredWriteRes = await (
        await roDriver.startTurn(
          {
            runId: 'wp-a2-ro-ignored-mutated',
            profileId: 'ro-p',
            prompt: 'WRITE_IGNORED_FILE',
            workspaceDir: roRepo,
            access: 'read',
            target: {
              kind: 'external',
              backendId: 'acp:agy',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          },
          { requestPermission: async () => 'deny' },
        )
      ).done;
      assert.equal(
        ignoredWriteRes.status,
        'failed',
        'Writing a git-ignored file during read-only turn MUST fail',
      );
      assert.ok(
        ignoredWriteRes.error?.includes('READ_ONLY_VIOLATION'),
        `Expected READ_ONLY_VIOLATION on ignored file mutation, got: ${ignoredWriteRes.error}`,
      );
      // 2c-ii. Even when an ignored directory overflows MAX_READONLY_IGNORED_WALK_ENTRIES (>1000 files),
      //        creating/modifying tracked or untracked Git files MUST STILL fail with READ_ONLY_VIOLATION!
      mkdirSync(path.join(roRepo, 'dist'), { recursive: true });
      for (let i = 0; i < 1_010; i += 1) {
        writeFileSync(path.join(roRepo, 'dist', `f-${i}.txt`), 'x', 'utf8');
      }
      const overflowWriteRes = await (
        await roDriver.startTurn(
          {
            runId: 'wp-a2-ro-ignored-overflow-new-file',
            profileId: 'ro-p',
            prompt: 'WRITE_NEW_FILE',
            workspaceDir: roRepo,
            access: 'read',
            target: {
              kind: 'external',
              backendId: 'acp:agy',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          },
          { requestPermission: async () => 'deny' },
        )
      ).done;
      assert.equal(
        overflowWriteRes.status,
        'failed',
        'Ignored walk overflow MUST NOT blind Git tracked/untracked READ_ONLY_VIOLATION detection',
      );
      assert.ok(
        overflowWriteRes.error?.includes('READ_ONLY_VIOLATION'),
        `Expected READ_ONLY_VIOLATION despite ignored walk overflow, got: ${overflowWriteRes.error}`,
      );
      rmSync(path.join(roRepo, 'sneaky.txt'), { force: true });
      rmSync(path.join(roRepo, 'dist'), { recursive: true, force: true });

      // 2d. Concurrent authorized read-write turn in the same shared workspace must NOT cause
      //     a false-positive READ_ONLY_VIOLATION on an overlapping innocent read-only turn!
      const rwConcurrentHandle = await roDriver.startTurn(
        {
          runId: 'wp-a2-rw-concurrent',
          profileId: 'rw-p',
          prompt: 'CONCURRENT_WRITER_EDIT',
          workspaceDir: roRepo,
          access: 'read-write',
          target: {
            kind: 'external',
            backendId: 'acp:agy',
            authMode: 'api-key',
            access: 'read-write',
            sandboxMode: 'workspace-write',
            approvalPolicy: 'host-interactive',
          },
        },
        { requestPermission: async () => 'deny' },
      );
      const roConcurrentHandle = await roDriver.startTurn(
        {
          runId: 'wp-a2-ro-concurrent',
          profileId: 'ro-p',
          prompt: 'CONCURRENT_READONLY_WAIT',
          workspaceDir: roRepo,
          access: 'read',
          target: {
            kind: 'external',
            backendId: 'acp:agy',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          },
        },
        { requestPermission: async () => 'deny' },
      );
      const [rwConcRes, roConcRes] = await Promise.all([
        rwConcurrentHandle.done,
        roConcurrentHandle.done,
      ]);
      assert.equal(rwConcRes.status, 'completed', rwConcRes.error);
      assert.equal(
        roConcRes.status,
        'completed',
        `Concurrent authorized writer must NOT trigger false READ_ONLY_VIOLATION on innocent read-only turn: ${roConcRes.error}`,
      );
    }

    // 3. Single source of truth `isMutatingToolRequest`: fail-closed on unknown tools/kinds + kind priority!
    {
      for (const unknownTool of [
        'mystery_custom_tool',
        'mcp_stripe_charge',
        'frobnicate',
        '',
      ]) {
        assert.equal(
          isMutatingToolRequest(unknownTool),
          true,
          `Unknown tool "${unknownTool}" MUST fail closed as mutating`,
        );
      }
      assert.equal(
        isMutatingToolRequest('custom_lookup', 'search'),
        false,
        'Explicit read-only kind="search" should take priority for non-mutating tool name',
      );
      assert.equal(
        isMutatingToolRequest('read_file', 'execute'),
        true,
        'Mutating kind="execute" must override read_file name',
      );
      assert.equal(
        isMutatingToolRequest('custom_op', 'unknown_kind'),
        true,
        'Unrecognized kind must fail closed',
      );
      assert.equal(
        isMutatingToolRequest('bash', 'read'),
        true,
        'Spoofed kind="read" must not bypass explicit mutating tool name "bash"',
      );
      for (const roTool of [
        'read',
        'read_file',
        'readFile',
        'view_file',
        'grep',
        'grep_search',
        'glob',
        'ls',
        'list_dir',
        'web_search',
        'web_fetch',
        'fetch',
        'plan',
        'think',
        'swarm_board',
      ]) {
        assert.equal(
          isMutatingToolRequest(roTool),
          false,
          `Known read-only tool "${roTool}" must remain allowed`,
        );
      }

      // BuiltinPiWorkerDriver & ExternalAgentWorkerDriver read-only gates both fail closed on unknown tools!
      const builtinDriver = new BuiltinPiWorkerDriver({});
      let builtinHookCalls = 0;
      const builtinGate = builtinDriver.wrapPermissionGate('read', {
        requestPermission: async () => {
          builtinHookCalls += 1;
          return 'allow-once';
        },
      });
      assert.equal(
        await builtinGate({
          requestId: 'bi-unk-1',
          toolName: 'mystery_custom_tool',
          target: 'foo',
          action: 'mystery_custom_tool',
        }),
        'deny',
      );
      assert.equal(builtinHookCalls, 0);

      const extDriver = new ExternalAgentWorkerDriver({
        getAdapter: () => undefined,
      });
      let extHookCalls = 0;
      const extGate = extDriver.wrapPermissionGate('read', {
        requestPermission: async () => {
          extHookCalls += 1;
          return 'allow-once';
        },
      });
      assert.equal(
        await extGate({
          requestId: 'ext-unk-1',
          toolName: 'mystery_custom_tool',
          target: 'foo',
          action: 'mystery_custom_tool',
        }),
        'deny',
      );
      assert.equal(extHookCalls, 0);
    }

    // 4. Claude native `--permission-prompt-tool stdio` + `initialize` handshake + fake bin refuses writes without flag!
    {
      // 4a. Direct invocation of fake claude WITHOUT --permission-prompt-tool stdio MUST refuse writes!
      const rawOut = execFileSync(
        fakeClaude.nodeExecutable,
        [fakeClaude.scriptPath, '-p', '--bare'],
        {
          input: `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'write file' } })}\n`,
          encoding: 'utf8',
          env: {
            ...process.env,
            ANTHROPIC_API_KEY: 'sk-ant-test-key-12345678',
          },
        },
      );
      assert.ok(
        rawOut.includes('REFUSED_WRITE_WITHOUT_PERMISSION_PROMPT_TOOL_STDIO'),
        `Fake claude binary MUST refuse writes without --permission-prompt-tool stdio, got: ${rawOut}`,
      );

      // 4b. ClaudeBareAdapter passes --permission-prompt-tool stdio + completes initialize handshake + triggers approval!
      const claudeAdapter = new ClaudeBareAdapter({
        processManager: pm,
        commandOverride: {
          command: fakeClaude.command,
          baseArgs: fakeClaude.baseArgs,
          nodeExecutable: fakeClaude.nodeExecutable,
          env: {
            ANTHROPIC_API_KEY: 'sk-ant-valid-byok-key-9876543210',
          },
        },
      });
      let claudeApprovalTriggered = false;
      const claudeRes = await (
        await claudeAdapter.startTurn(
          {
            runId: 'wp-a2-claude-approval',
            profileId: 'claude-a2',
            prompt: 'Edit src/index.ts',
            workspaceDir: wpDir,
            access: 'read-write',
            target: {
              kind: 'external',
              backendId: 'native:claude-sdk',
              authMode: 'api-key',
              access: 'read-write',
              sandboxMode: 'workspace-write',
              approvalPolicy: 'host-interactive',
            },
          },
          {
            requestPermission: async () => {
              claudeApprovalTriggered = true;
              return 'allow-once';
            },
          },
        )
      ).done;
      assert.equal(
        claudeRes.status,
        'completed',
        `Claude approval turn failed: ${claudeRes.error}`,
      );
      assert.equal(
        claudeApprovalTriggered,
        true,
        'Claude approval hook MUST be triggered via stdio permission prompt tool',
      );
      const parsed = JSON.parse(claudeRes.text ?? '{}') as {
        hasPermissionPromptToolStdio: boolean;
        didInitializeHandshake: boolean;
        permBehavior: string;
      };
      assert.equal(parsed.hasPermissionPromptToolStdio, true);
      assert.equal(parsed.didInitializeHandshake, true);
      assert.equal(parsed.permBehavior, 'allow');
    }

    // 5. Codex daemon pool isolation + thread/resume workspace binding + error handling + method dispatch + sandboxPolicy!
    {
      const wsA = path.join(wpDir, 'codex-ws-a');
      const wsB = path.join(wpDir, 'codex-ws-b');
      mkdirSync(wsA, { recursive: true });
      mkdirSync(wsB, { recursive: true });

      const codexAdapter = new CodexAppServerAdapter({
        processManager: pm,
        poolMaxProcesses: 6,
        poolIdleTtlMs: 60_000,
        cancelGraceMs: 1_500,
        commandOverride: {
          command: fakeCodex.command,
          baseArgs: fakeCodex.baseArgs,
          nodeExecutable: fakeCodex.nodeExecutable,
        },
      });
      const prevCodexHome = process.env.CODEX_HOME;
      try {
        process.env.CODEX_HOME = path.join(wpDir, 'codex-home-1');

        const baseTarget: ExternalWorkerTargetSpec = {
          kind: 'external',
          backendId: 'native:codex-app-server',
          authMode: 'api-key',
          access: 'read-write',
          sandboxMode: 'workspace-write',
          approvalPolicy: 'host-interactive',
        };
        const noopHooks: WorkerDriverHooks = {
          requestPermission: async () => 'deny',
        };

        // 5a. Baseline turn (api-key, read-write, env1, no MCP)
        const tBase = await codexAdapter.startTurn(
          {
            runId: 'wp-a2-codex-base',
            profileId: 'codex',
            prompt: 'base turn',
            workspaceDir: wsA,
            access: 'read-write',
            target: baseTarget,
          },
          noopHooks,
        );
        const rBase = await tBase.done;
        assert.equal(rBase.status, 'completed', rBase.error);
        assert.ok(
          rBase.text?.includes('SANDBOX_POLICY=workspaceWrite'),
          `turn/start must pass sandboxPolicy.type=workspaceWrite, got: ${rBase.text}`,
        );
        const pidBase = tBase.daemonPid;
        const threadWsA = rBase.sessionId;
        assert.ok(threadWsA);

        // 5b. Different authMode -> MUST NOT reuse daemon!
        const tAuth = await codexAdapter.startTurn(
          {
            runId: 'wp-a2-codex-auth',
            profileId: 'codex',
            prompt: 'auth diff',
            workspaceDir: wsA,
            access: 'read-write',
            target: { ...baseTarget, authMode: 'local-cli-session' },
          },
          noopHooks,
        );
        const rAuth = await tAuth.done;
        assert.equal(rAuth.status, 'completed', rAuth.error);
        assert.notEqual(
          tAuth.daemonPid,
          pidBase,
          'Different authMode MUST NOT reuse the same pooled Codex daemon',
        );

        // 5c. Different access ('read' vs 'read-write') -> MUST NOT reuse daemon + sandboxPolicy.type=readOnly!
        const tRead = await codexAdapter.startTurn(
          {
            runId: 'wp-a2-codex-read',
            profileId: 'codex',
            prompt: 'read diff',
            workspaceDir: wsA,
            access: 'read',
            target: {
              ...baseTarget,
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          },
          noopHooks,
        );
        const rRead = await tRead.done;
        assert.equal(rRead.status, 'completed', rRead.error);
        assert.notEqual(
          tRead.daemonPid,
          pidBase,
          'Different access mode MUST NOT reuse the same pooled Codex daemon',
        );
        assert.ok(
          rRead.text?.includes('SANDBOX=read-only'),
          `read-only thread/start must pass sandbox=read-only, got: ${rRead.text}`,
        );
        assert.ok(
          rRead.text?.includes('APPROVAL=never'),
          `read-only thread/start must map approvalPolicy=never, got: ${rRead.text}`,
        );
        assert.ok(
          rRead.text?.includes('SANDBOX_POLICY=readOnly'),
          `read-only turn/start must pass sandboxPolicy.type=readOnly, got: ${rRead.text}`,
        );

        // 5d. Different MCP config -> MUST NOT reuse daemon!
        const tMcp = await codexAdapter.startTurn(
          {
            runId: 'wp-a2-codex-mcp',
            profileId: 'codex',
            prompt: 'mcp diff',
            workspaceDir: wsA,
            access: 'read-write',
            target: baseTarget,
            metadata: {
              mcpServersJson: JSON.stringify([
                { name: 'docs', command: 'docs-mcp', args: [], env: [] },
              ]),
            },
          },
          noopHooks,
        );
        const rMcp = await tMcp.done;
        assert.equal(rMcp.status, 'completed', rMcp.error);
        assert.notEqual(
          tMcp.daemonPid,
          pidBase,
          'Different MCP config MUST NOT reuse the same pooled Codex daemon',
        );

        // 5e. Different env (CODEX_HOME changed) -> MUST NOT reuse daemon!
        process.env.CODEX_HOME = path.join(wpDir, 'codex-home-2');
        const tEnv = await codexAdapter.startTurn(
          {
            runId: 'wp-a2-codex-env',
            profileId: 'codex',
            prompt: 'env diff',
            workspaceDir: wsA,
            access: 'read-write',
            target: baseTarget,
          },
          noopHooks,
        );
        const rEnv = await tEnv.done;
        assert.equal(rEnv.status, 'completed', rEnv.error);
        assert.notEqual(
          tEnv.daemonPid,
          pidBase,
          'Different Codex env MUST NOT reuse the same pooled Codex daemon',
        );

        // Restore env1 to reuse pidBase for resume & method tests.
        process.env.CODEX_HOME = path.join(wpDir, 'codex-home-1');

        // 5f. Cross-worktree thread/resume (in-memory binding AND server-returned cwd) MUST fail closed!
        const rCrossLocal = await (
          await codexAdapter.startTurn(
            {
              runId: 'wp-a2-codex-cross-local',
              profileId: 'codex',
              prompt: 'cross worktree resume',
              workspaceDir: wsB,
              sessionId: threadWsA,
              access: 'read-write',
              target: baseTarget,
            },
            noopHooks,
          )
        ).done;
        assert.equal(
          rCrossLocal.status,
          'failed',
          'Cross-worktree thread/resume (local binding) MUST fail',
        );
        assert.ok(
          rCrossLocal.error?.includes('THREAD_WORKSPACE_MISMATCH'),
          `Expected THREAD_WORKSPACE_MISMATCH, got: ${rCrossLocal.error}`,
        );

        const rCrossRemote = await (
          await codexAdapter.startTurn(
            {
              runId: 'wp-a2-codex-cross-remote',
              profileId: 'codex',
              prompt: 'cross worktree remote cwd',
              workspaceDir: wsA,
              sessionId: 'thr-foreign-workspace',
              access: 'read-write',
              target: baseTarget,
            },
            noopHooks,
          )
        ).done;
        assert.equal(
          rCrossRemote.status,
          'failed',
          'Cross-worktree thread/resume (server cwd mismatch) MUST fail',
        );
        assert.ok(
          rCrossRemote.error?.includes('THREAD_WORKSPACE_MISMATCH'),
          `Expected THREAD_WORKSPACE_MISMATCH for remote cwd mismatch, got: ${rCrossRemote.error}`,
        );

        const rMissingCwd = await (
          await codexAdapter.startTurn(
            {
              runId: 'wp-a2-codex-missing-cwd',
              profileId: 'codex',
              prompt: 'resume missing cwd',
              workspaceDir: wsA,
              sessionId: 'thr-missing-cwd',
              access: 'read-write',
              target: baseTarget,
            },
            noopHooks,
          )
        ).done;
        assert.equal(
          rMissingCwd.status,
          'failed',
          'Uncached thread/resume omitting cwd MUST fail closed',
        );
        assert.ok(
          rMissingCwd.error?.includes('THREAD_WORKSPACE_MISMATCH'),
          `Expected THREAD_WORKSPACE_MISMATCH when server omits cwd, got: ${rMissingCwd.error}`,
        );

        // 5g. thread/resume fallback ONLY on explicit "thread not found"; non-not-found errors MUST fail directly!
        const rNotFoundFallback = await (
          await codexAdapter.startTurn(
            {
              runId: 'wp-a2-codex-resume-notfound',
              profileId: 'codex',
              prompt: 'resume missing thread',
              workspaceDir: wsA,
              sessionId: 'thr-missing-not-found',
              access: 'read-write',
              target: baseTarget,
            },
            noopHooks,
          )
        ).done;
        assert.equal(
          rNotFoundFallback.status,
          'completed',
          `Explicit thread-not-found should fall back to thread/start, got: ${rNotFoundFallback.error}`,
        );
        assert.notEqual(rNotFoundFallback.sessionId, 'thr-missing-not-found');

        const rTimeoutErr = await (
          await codexAdapter.startTurn(
            {
              runId: 'wp-a2-codex-resume-timeout',
              profileId: 'codex',
              prompt: 'resume timeout error',
              workspaceDir: wsA,
              sessionId: 'thr-resume-timeout-error',
              access: 'read-write',
              target: baseTarget,
            },
            noopHooks,
          )
        ).done;
        assert.equal(
          rTimeoutErr.status,
          'failed',
          'Non-not-found thread/resume error MUST fail directly without silent fallback to thread/start',
        );

        // 5h. Unknown server->client JSON-RPC method MUST receive -32601 Method not found (never onApprovalRequest)!
        let unknownMethodHookCalls = 0;
        const rUnknownMethod = await (
          await codexAdapter.startTurn(
            {
              runId: 'wp-a2-codex-unknown-method',
              profileId: 'codex',
              prompt: 'UNKNOWN_SERVER_METHOD test',
              workspaceDir: wsA,
              access: 'read-write',
              target: baseTarget,
            },
            {
              requestPermission: async () => {
                unknownMethodHookCalls += 1;
                return 'allow-once';
              },
            },
          )
        ).done;
        assert.equal(rUnknownMethod.status, 'completed', rUnknownMethod.error);
        assert.ok(
          rUnknownMethod.text?.includes('UNKNOWN_METHOD_ERROR_CODE=-32601'),
          `Unknown server->client request must receive JSON-RPC -32601, got: ${rUnknownMethod.text}`,
        );
        assert.equal(
          unknownMethodHookCalls,
          0,
          'Unknown server->client request MUST NOT route to onApprovalRequest / requestPermission',
        );
      } finally {
        if (prevCodexHome === undefined) {
          delete process.env.CODEX_HOME;
        } else {
          process.env.CODEX_HOME = prevCodexHome;
        }
        await codexAdapter.dispose('wp_a2_codex_done');
      }
    }

    // 6. Redaction coverage: text.delta, thinking.delta, final result text, approval target/reason,
    //    extraSecrets, os.homedir(), dataDir, AND pre-truncation probe/init stderr tail!
    {
      const customSecret = 'CUSTOM_PROVIDER_SECRET_XYZ987654';
      const homeDir = os.homedir();
      const wsRedact = path.join(wpDir, 'redact-full-ws');
      mkdirSync(wsRedact, { recursive: true });

      const sampleRedacted = redactWorkerText(
        `home=${homeDir}/secret.txt data=${fakeDataDir}/ipc.json ws=${wsRedact}/a.ts key=${customSecret}`,
        {
          workspaceDir: wsRedact,
          dataDir: fakeDataDir,
          extraSecrets: [customSecret],
        },
      );
      assert.ok(
        !sampleRedacted.includes(homeDir),
        `os.homedir() must be redacted: ${sampleRedacted}`,
      );
      assert.ok(
        !sampleRedacted.includes(fakeDataDir),
        `dataDir must be redacted: ${sampleRedacted}`,
      );
      assert.ok(
        !sampleRedacted.includes(wsRedact),
        `workspaceDir must be redacted: ${sampleRedacted}`,
      );
      assert.ok(
        !sampleRedacted.includes(customSecret),
        `extraSecret must be redacted: ${sampleRedacted}`,
      );
      assert.ok(sampleRedacted.includes('<home>'));
      assert.ok(sampleRedacted.includes('<data-dir>'));
      assert.ok(sampleRedacted.includes('<workspace>'));

      // Path-boundary preservation + shell operators: `/home/dev` MUST NOT corrupt
      // `/home/development/app.ts` or `/home/dev-2`, while still redacting `cd /home/dev&& ...`,
      // `ls /home/dev|wc -l`, and `rm -rf /home/dev*`!
      const boundaryPreserved = redactWorkerText(
        'reading /home/development/app.ts /home/dev-2/x /home/dev数据/notes.txt and /home/dev/secret.txt; cd /home/dev&& ls /home/dev|wc -l; rm -rf /home/dev*',
        { homeDir: '/home/dev' },
      );
      assert.ok(
        boundaryPreserved.includes('/home/development/app.ts'),
        `Path prefix sibling must NOT be corrupted by home redaction, got: ${boundaryPreserved}`,
      );
      assert.ok(
        boundaryPreserved.includes('/home/dev-2/x') &&
          boundaryPreserved.includes('/home/dev数据/notes.txt'),
        `Hyphenated and non-ASCII path siblings must NOT be corrupted by home redaction, got: ${boundaryPreserved}`,
      );
      assert.ok(
        boundaryPreserved.includes('<home>/secret.txt') &&
          boundaryPreserved.includes('cd <home>&& ls <home>|wc -l') &&
          boundaryPreserved.includes('rm -rf <home>*'),
        `Exact home path and shell-operator variants must be redacted, got: ${boundaryPreserved}`,
      );

      // Direct unit check for pre-truncation redaction right across the 240-char boundary:
      // 220 'A's + ' ' + 32-char customSecret spans indices 221..253 (straddling 240!).
      const directBoundaryTail = sanitizeRedactedStderrTail(
        `${'A'.repeat(220)} ${customSecret}`,
        { extraSecrets: [customSecret] },
      );
      assert.ok(
        directBoundaryTail?.includes('[REDACTED]'),
        `sanitizeRedactedStderrTail must replace 240-boundary extraSecret with [REDACTED], got: ${directBoundaryTail}`,
      );
      assert.ok(
        !directBoundaryTail?.includes('CUSTOM_PROVIDER'),
        `sanitizeRedactedStderrTail must not leak prefix of boundary-straddling extraSecret, got: ${directBoundaryTail}`,
      );
      const directBearerTail = sanitizeRedactedStderrTail(
        `${'B'.repeat(215)} Bearer myBoundarySecretToken1234567890`,
      );
      assert.ok(
        directBearerTail?.includes('Bearer [REDACTED]'),
        `sanitizeRedactedStderrTail must replace 240-boundary Bearer token BEFORE truncation, got: ${directBearerTail}`,
      );
      assert.ok(
        !directBearerTail?.includes('myBoundary'),
        `sanitizeRedactedStderrTail must not leak Bearer token prefix across 240-char boundary, got: ${directBearerTail}`,
      );

      const leakyAdapter: ExternalAgentAdapter = {
        backendId: 'acp:gemini',
        waitingSlotPolicy: 'release-llm-keep-process',
        processOwnership: 'per-session',
        probe: async () => ({
          backendId: 'acp:gemini',
          available: true,
          healthy: true,
          authStatus: 'ready',
          supportsDynamicModel: false,
          supportsEffort: false,
          checkedAt: new Date().toISOString(),
        }),
        startTurn: async (req, hooks) => {
          const done = (async () => {
            await hooks.requestPermission({
              requestId: 'leak-perm-1',
              toolName: `bash ${customSecret} ${fakeDataDir}`,
              target: `curl -H "Authorization: Bearer ${customSecret}" ${fakeDataDir}/ipc.json ${homeDir}/.ssh/id_rsa`,
              action: `exec ${customSecret} ${homeDir}`,
              reason: `Using key ${customSecret} inside ${fakeDataDir}`,
            });
            hooks.onStreamEvent?.({
              type: 'thinking.delta',
              text: `Thinking about ${customSecret} at ${homeDir} and ${fakeDataDir}`,
            });
            hooks.onStreamEvent?.({
              type: 'text.delta',
              text: `Delta with ${customSecret} in ${fakeDataDir} and ${homeDir}`,
            });
            const rawFinal = `Final result ${customSecret} from ${fakeDataDir} and ${homeDir}`;
            hooks.onStreamEvent?.({
              type: 'turn.finished',
              status: 'completed',
              text: rawFinal,
            });
            return {
              runId: req.runId,
              status: 'completed' as const,
              text: rawFinal,
            };
          })();
          return {
            runId: req.runId,
            done,
            cancel: async () => ({ confirmed: true }),
          };
        },
        dispose: async () => undefined,
      };

      const driver = new ExternalAgentWorkerDriver({
        getAdapter: (id) => (id === 'acp:gemini' ? leakyAdapter : undefined),
        dataDir: fakeDataDir,
        extraSecrets: () => [customSecret],
      });
      const events: AdapterStreamEvent[] = [];
      let seenPerm: WorkerPermissionRequest | undefined;
      const res = await (
        await driver.startTurn(
          {
            runId: 'wp-a2-redact-stream',
            profileId: 'redact-p',
            prompt: 'leak test',
            workspaceDir: wsRedact,
            access: 'read-write',
            target: {
              kind: 'external',
              backendId: 'acp:gemini',
              authMode: 'api-key',
              access: 'read-write',
              sandboxMode: 'workspace-write',
              approvalPolicy: 'host-interactive',
            },
          },
          {
            onStreamEvent: (e) => events.push(e),
            requestPermission: async (req) => {
              seenPerm = req;
              return 'deny';
            },
          },
        )
      ).done;

      const thinkingEv = events.find((e) => e.type === 'thinking.delta');
      const textEv = events.find((e) => e.type === 'text.delta');
      const finishedEv = events.find((e) => e.type === 'turn.finished');
      assert.ok(thinkingEv && thinkingEv.type === 'thinking.delta');
      assert.ok(textEv && textEv.type === 'text.delta');
      assert.ok(finishedEv && finishedEv.type === 'turn.finished');
      assert.ok(seenPerm);

      for (const [label, val] of [
        ['thinking.delta', thinkingEv.text],
        ['text.delta', textEv.text],
        ['turn.finished.text', finishedEv.text ?? ''],
        ['result.text', res.text ?? ''],
        ['approval.toolName', seenPerm.toolName],
        ['approval.action', seenPerm.action],
        ['approval.target', seenPerm.target],
        ['approval.reason', seenPerm.reason ?? ''],
      ] as const) {
        assert.ok(
          !val.includes(customSecret),
          `${label} MUST redact extraSecrets, got: ${val}`,
        );
        assert.ok(
          !val.includes(fakeDataDir),
          `${label} MUST redact dataDir, got: ${val}`,
        );
        assert.ok(
          !val.includes(homeDir),
          `${label} MUST redact os.homedir(), got: ${val}`,
        );
      }

      // 6b. Probe & init stderr tail MUST be redacted BEFORE 240-char truncation!
      const initSecretAdapter = new AcpWorkerAdapter({
        backendId: 'acp:agy',
        processManager: pm,
        dataDir: fakeDataDir,
        extraSecrets: () => [customSecret],
        commandOverride: {
          command: fakeAcp.command,
          baseArgs: fakeAcp.baseArgs,
          nodeExecutable: fakeAcp.nodeExecutable,
          env: {
            FAKE_ACP_MODE: 'crash_on_init_with_secret',
            FAKE_SECRET_EXTRA: customSecret,
          },
        },
      });
      const initCrashRes = await (
        await initSecretAdapter.startTurn(
          {
            runId: 'wp-a2-init-stderr-redact',
            profileId: 'agy-init',
            prompt: 'crash with secret',
            workspaceDir: wsRedact,
            access: 'read',
            target: {
              kind: 'external',
              backendId: 'acp:agy',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          },
          { requestPermission: async () => 'deny' },
        )
      ).done;
      assert.equal(initCrashRes.status, 'failed');
      assert.ok(
        initCrashRes.error?.includes('[REDACTED]'),
        `Init stderr must actively replace boundary-straddling extraSecret with [REDACTED] BEFORE truncation, got: ${initCrashRes.error}`,
      );
      assert.ok(
        !initCrashRes.error?.includes('CUSTOM_PROVIDER'),
        `Init stderr must not leak prefix of boundary-straddling extraSecret, got: ${initCrashRes.error}`,
      );

      const probeSecretAdapter = new AcpWorkerAdapter({
        backendId: 'acp:agy',
        processManager: pm,
        dataDir: fakeDataDir,
        extraSecrets: () => [customSecret],
        commandOverride: {
          command: fakeAcp.command,
          baseArgs: fakeAcp.baseArgs,
          nodeExecutable: fakeAcp.nodeExecutable,
          env: {
            FAKE_ACP_MODE: 'probe_fail_with_secret',
            FAKE_SECRET_EXTRA: customSecret,
          },
        },
      });
      const probeFailRes = await probeSecretAdapter.probe();
      assert.equal(probeFailRes.healthy, false);
      assert.ok(
        probeFailRes.reason?.includes('[REDACTED]'),
        `Probe stderr must actively replace boundary-straddling extraSecret with [REDACTED] BEFORE truncation, got: ${probeFailRes.reason}`,
      );
      assert.ok(
        !probeFailRes.reason?.includes('CUSTOM_PROVIDER'),
        `Probe stderr must not leak prefix of boundary-straddling extraSecret, got: ${probeFailRes.reason}`,
      );

      // 6c. WorkerService wires dataDir + getExtraSecrets into ExternalAgentWorkerDriver automatically!
      const svcDataDir = path.join(wpDir, 'svc-redact-data');
      mkdirSync(svcDataDir, { recursive: true });
      let svcSettings: WorkerSettings = createDefaultWorkerSettings();
      const svcRoles: ModelSettings = {
        bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
        detail: { inheritWorker: true },
      };
      const svcCatalog: RunnableCliModelCatalog = {
        minimaxSource: 'minimax_api_key',
        minimaxReady: false,
        minimaxModels: [],
        defaultModel: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        providers: [],
      };
      const svcSecret = 'PROD_WIRE_PROVIDER_SECRET_778899';
      const redactService = new WorkerService({
        dataDir: svcDataDir,
        getModelRoles: () => svcRoles,
        getWorkerSettings: () => svcSettings,
        persistWorkerSettings: (next) => {
          svcSettings = next;
        },
        getRunnableCliModelCatalog: () => svcCatalog,
        getLiveRuntimeHost: () => undefined,
        ensureLiveRuntime: async () => undefined,
        resolveRuntimeProviderId: (id) => id,
        registerDefaultExternalAdapters: false,
        getExtraSecrets: () => [svcSecret],
      });
      redactService.registerExternalAdapter({
        backendId: 'acp:gemini',
        waitingSlotPolicy: 'release-llm-keep-process',
        processOwnership: 'per-session',
        probe: async () => ({
          backendId: 'acp:gemini',
          available: true,
          healthy: true,
          authStatus: 'ready',
          supportsDynamicModel: false,
          supportsEffort: false,
          checkedAt: new Date().toISOString(),
        }),
        startTurn: async (req) => ({
          runId: req.runId,
          done: Promise.resolve({
            runId: req.runId,
            status: 'completed' as const,
            text: `secret=${svcSecret} data=${svcDataDir}/ipc.json`,
          }),
          cancel: async () => ({ confirmed: true }),
        }),
        dispose: async () => undefined,
      });
      try {
        const svcTurn = await redactService.externalDriver.startTurn(
          {
            runId: 'wp-a2-svc-wire-redact',
            profileId: 'svc-p',
            prompt: 'wire test',
            workspaceDir: wsRedact,
            access: 'read-write',
            target: {
              kind: 'external',
              backendId: 'acp:gemini',
              authMode: 'api-key',
              access: 'read-write',
              sandboxMode: 'workspace-write',
              approvalPolicy: 'host-interactive',
            },
          },
          { requestPermission: async () => 'deny' },
        );
        const svcRes = await svcTurn.done;
        assert.equal(svcRes.status, 'completed');
        assert.ok(
          !svcRes.text?.includes(svcSecret),
          `WorkerService must wire getExtraSecrets into externalDriver, got: ${svcRes.text}`,
        );
        assert.ok(
          !svcRes.text?.includes(svcDataDir),
          `WorkerService must wire dataDir into externalDriver redaction, got: ${svcRes.text}`,
        );
      } finally {
        await redactService.close();
      }
    }
  } finally {
    await pm.disposeAll('wp_a2_verify_done');
  }
}

async function testAsyncBatchedFallbackDiffAndNonBlockingTimer(
  tempRoot: string,
): Promise<void> {
  // 1. Verify batched `synthesizeFallbackWorktreeDiff` matches per-file behavior across:
  //    modified, untracked added, staged-only added, deleted, renamed, binary, and symlinked files.
  const repoDir = path.join(tempRoot, 'batched-diff-parity-repo');
  const outsideDir = path.join(tempRoot, 'batched-diff-outside');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(
    path.join(outsideDir, 'secret-outside.txt'),
    'OUTSIDE_SYMLINK_SECRET_DATA\n',
    'utf8',
  );

  runGitChecked(repoDir, ['init']);
  runGitChecked(repoDir, ['config', 'user.email', 'verify@example.com']);
  runGitChecked(repoDir, ['config', 'user.name', 'Verify']);

  for (let i = 0; i < 25; i += 1) {
    writeFileSync(
      path.join(repoDir, `batch-${String(i).padStart(2, '0')}.ts`),
      `export const v${i} = ${i};\n`,
      'utf8',
    );
  }
  writeFileSync(path.join(repoDir, 'to-delete.txt'), 'delete me\n', 'utf8');
  writeFileSync(path.join(repoDir, 'rename-src.txt'), 'rename body\n', 'utf8');
  runGitChecked(repoDir, ['add', '.']);
  runGitChecked(repoDir, ['commit', '-m', 'seed batched diff fixture']);

  // Modify 25 tracked files
  for (let i = 0; i < 25; i += 1) {
    writeFileSync(
      path.join(repoDir, `batch-${String(i).padStart(2, '0')}.ts`),
      `export const v${i} = ${i + 100};\n`,
      'utf8',
    );
  }
  // Untracked added file
  writeFileSync(
    path.join(repoDir, 'untracked-new.txt'),
    'brand new untracked\n',
    'utf8',
  );
  // Staged-only added file
  writeFileSync(
    path.join(repoDir, 'staged-added.txt'),
    'staged addition content\n',
    'utf8',
  );
  runGitChecked(repoDir, ['add', 'staged-added.txt']);
  // Deleted tracked file
  rmSync(path.join(repoDir, 'to-delete.txt'));
  // Renamed tracked file
  runGitChecked(repoDir, ['mv', 'rename-src.txt', 'rename-dst.txt']);
  // Binary file (NUL bytes)
  writeFileSync(
    path.join(repoDir, 'binary-asset.bin'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]),
  );
  // Symlink escaping workspace
  try {
    symlinkSync(
      path.join(outsideDir, 'secret-outside.txt'),
      path.join(repoDir, 'escape-symlink.txt'),
      'file',
    );
  } catch {
    // Unprivileged Windows without Developer Mode may forbid file symlinks.
  }

  let timerTicks = 0;
  let lastTick = performance.now();
  let maxTimerGapMs = 0;
  const heartbeat = setInterval(() => {
    const now = performance.now();
    const gap = now - lastTick;
    if (gap > maxTimerGapMs) maxTimerGapMs = gap;
    lastTick = now;
    timerTicks += 1;
  }, 10);

  let diffFiles: Awaited<ReturnType<typeof synthesizeFallbackWorktreeDiff>> =
    [];
  const startedAt = performance.now();
  try {
    // Run 3 back-to-back iterations so timer has ample observation window while async Git runs.
    for (let iter = 0; iter < 3; iter += 1) {
      diffFiles = await synthesizeFallbackWorktreeDiff({
        workspaceDir: repoDir,
        maxFiles: 50,
      });
    }
  } finally {
    clearInterval(heartbeat);
  }
  const elapsedMs = performance.now() - startedAt;

  if (elapsedMs >= 40) {
    assert.ok(
      timerTicks >= 2,
      `Expected concurrent 10ms timer to tick during async synthesizeFallbackWorktreeDiff (elapsed=${elapsedMs.toFixed(1)}ms, ticks=${timerTicks})`,
    );
  }
  assert.ok(
    maxTimerGapMs < 100,
    `Concurrent 10ms timer stalled for ${maxTimerGapMs.toFixed(1)}ms during synthesizeFallbackWorktreeDiff (expected non-blocking < 100ms)`,
  );

  const byPath = new Map(diffFiles.map((f) => [f.relativePath, f]));

  // Modified tracked files
  const mod0 = byPath.get('batch-00.ts');
  assert.equal(mod0?.kind, 'modified');
  assert.ok(mod0?.diff?.includes('+export const v0 = 100;'));
  const mod24 = byPath.get('batch-24.ts');
  assert.equal(mod24?.kind, 'modified');
  assert.ok(mod24?.diff?.includes('+export const v24 = 124;'));

  // Untracked added file
  const untracked = byPath.get('untracked-new.txt');
  assert.equal(untracked?.kind, 'added');
  assert.ok(untracked?.diff?.includes('+brand new untracked'));

  // Staged added file
  const staged = byPath.get('staged-added.txt');
  assert.equal(staged?.kind, 'added');
  assert.ok(staged?.diff?.includes('+staged addition content'));

  // Deleted tracked file
  const deleted = byPath.get('to-delete.txt');
  assert.equal(deleted?.kind, 'deleted');
  assert.ok(deleted?.diff?.includes('-delete me'));

  // Renamed tracked file
  const renamed = byPath.get('rename-dst.txt');
  assert.equal(renamed?.kind, 'renamed');
  assert.ok(
    renamed?.diff?.includes('rename-dst.txt'),
    'Renamed file must include unified diff metadata',
  );

  // Binary and symlink files must be excluded
  assert.equal(
    byPath.has('binary-asset.bin'),
    false,
    'Binary files must be filtered out of batched fallback diff',
  );
  assert.equal(
    byPath.has('escape-symlink.txt'),
    false,
    'Symlinked files escaping workspace must be filtered out of batched fallback diff',
  );
  assert.ok(
    !JSON.stringify(diffFiles).includes('OUTSIDE_SYMLINK_SECRET_DATA'),
    'Outside symlink content must never leak into fallback diff',
  );

  // 2. Unborn HEAD staged-only addition (exercises batched `--cached` fallback)
  const unbornRepo = path.join(tempRoot, 'batched-diff-unborn-repo');
  mkdirSync(unbornRepo, { recursive: true });
  runGitChecked(unbornRepo, ['init']);
  writeFileSync(
    path.join(unbornRepo, 'first-staged.txt'),
    'unborn staged content\n',
    'utf8',
  );
  runGitChecked(unbornRepo, ['add', 'first-staged.txt']);
  const unbornDiff = await synthesizeFallbackWorktreeDiff({
    workspaceDir: unbornRepo,
  });
  const firstStaged = unbornDiff.find(
    (f) => f.relativePath === 'first-staged.txt',
  );
  assert.equal(firstStaged?.kind, 'added');
  assert.ok(
    firstStaged?.diff?.includes('+unborn staged content'),
    'Staged-only addition on unborn HEAD must synthesize diff via batched --cached',
  );

  // 3. Unstaged deletion (` D old`) + staged similar addition (`A  new`) must not
  //    collapse into a rename chunk that drops the deleted file's diff (`--no-renames`).
  const renameCollisionRepo = path.join(
    tempRoot,
    'batched-diff-no-renames-repo',
  );
  mkdirSync(renameCollisionRepo, { recursive: true });
  runGitChecked(renameCollisionRepo, ['init']);
  runGitChecked(renameCollisionRepo, [
    'config',
    'user.email',
    'verify@example.com',
  ]);
  runGitChecked(renameCollisionRepo, ['config', 'user.name', 'Verify']);
  const sharedBody = [
    'export function computeValue(input: number): number {',
    '  const step1 = input * 2;',
    '  const step2 = step1 + 42;',
    '  return step2 - 7;',
    '}',
    '',
  ].join('\n');
  writeFileSync(
    path.join(renameCollisionRepo, 'old-similar.ts'),
    sharedBody,
    'utf8',
  );
  runGitChecked(renameCollisionRepo, ['add', 'old-similar.ts']);
  runGitChecked(renameCollisionRepo, ['commit', '-m', 'seed similar file']);

  // Unstaged deletion of old-similar.ts (` D old-similar.ts`)
  rmSync(path.join(renameCollisionRepo, 'old-similar.ts'));
  // Staged addition of new-similar.ts with nearly identical content (`A  new-similar.ts`)
  writeFileSync(
    path.join(renameCollisionRepo, 'new-similar.ts'),
    sharedBody.replace('return step2 - 7;', 'return step2 - 8;'),
    'utf8',
  );
  runGitChecked(renameCollisionRepo, ['add', 'new-similar.ts']);

  const noRenamesDiff = await synthesizeFallbackWorktreeDiff({
    workspaceDir: renameCollisionRepo,
  });
  const noRenamesByPath = new Map(
    noRenamesDiff.map((f) => [f.relativePath, f]),
  );
  const oldDeleted = noRenamesByPath.get('old-similar.ts');
  assert.equal(
    oldDeleted?.kind,
    'deleted',
    'Unstaged deletion must retain deleted kind alongside similar staged addition',
  );
  assert.ok(
    oldDeleted?.diff?.includes('-export function computeValue'),
    `Unstaged deletion must preserve deleted diff chunk instead of collapsing into rename, got: ${JSON.stringify(oldDeleted)}`,
  );
  const newAdded = noRenamesByPath.get('new-similar.ts');
  assert.equal(
    newAdded?.kind,
    'added',
    'Similar staged addition must retain added kind',
  );
  assert.ok(
    newAdded?.diff?.includes('+export function computeValue'),
    `Similar staged addition must preserve added diff chunk, got: ${JSON.stringify(newAdded)}`,
  );
}

async function testWpA3ArgHardeningAndAdapterHygiene(
  tempRoot: string,
  acpSdkUrl: string,
): Promise<void> {
  const a3Dir = path.join(tempRoot, 'wp-a3');
  mkdirSync(a3Dir, { recursive: true });

  // 1. Per-backend extraArgs allowlist (all 5 retained external adapters)
  {
    const claudeAllowed = [
      ['--max-budget-usd=2.5'],
      ['--max-budget-usd', '3'],
      ['--strict-mcp-config'],
      ['--no-session-persistence'],
      ['--disable-slash-commands'],
      ['--fallback-model=claude-haiku-4-5'],
      ['--fallback-model', 'claude-haiku-4-5'],
    ];
    for (const args of claudeAllowed) {
      assert.doesNotThrow(
        () => assertSafeExtraArgsForBackend('native:claude-sdk', args),
        `Claude allowlist should allow ${JSON.stringify(args)}`,
      );
    }

    const claudeRejected = [
      ['--profile', 'unsafe'],
      ['--profile=unsafe'],
      ['-p', 'unsafe'],
      ['-p=unsafe'],
      ['--settings', 'evil.json'],
      ['--settings=evil.json'],
      ['--mcp-config', 'evil.json'],
      ['--mcp-config=evil.json'],
      ['--dangerously-skip-permissions'],
      ['--dangerously-custom-flag'],
      ['--permission-prompt-tool', 'evil'],
      ['--permission-prompt-tool=stdio'],
      ['--permission-mode', 'plan'],
      ['--permission-mode=bypassPermissions'],
      ['--allowed-tools', 'Bash'],
      ['--unknown-flag'],
      ['positional-arg'],
      ['--max-budget-usd'],
      ['--max-budget-usd=-1'],
      ['--max-budget-usd=0'],
      ['--max-budget-usd=NaN'],
      ['--fallback-model', '--evil'],
      ['--fallback-model=--evil'],
      ['--strict-mcp-config=false'],
    ];
    for (const args of claudeRejected) {
      assert.throws(
        () => assertSafeExtraArgsForBackend('native:claude-sdk', args),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 403 &&
          err.code === 'FORBIDDEN_EXTRA_ARG',
        `Claude allowlist MUST reject ${JSON.stringify(args)}`,
      );
    }

    const codexAllowed = [
      ['-c', 'shell_environment_policy.inherit=none'],
      ['-c', 'shell_environment_policy.inherit = "core"'],
      ['-cshell_environment_policy.inherit=none'],
      ['--config=shell_environment_policy.inherit="none"'],
      ['-c', 'shell_environment_policy.exclude=["AWS_*"]'],
      ['-c', 'shell_environment_policy.include_only=["PATH"]'],
      ['-c', 'shell_environment_policy.ignore_default_excludes=false'],
      ['-c', 'model_reasoning_effort=high'],
      ['-c', 'model_verbosity=low'],
    ];
    for (const args of codexAllowed) {
      assert.doesNotThrow(
        () => assertSafeExtraArgsForBackend('native:codex-app-server', args),
        `Codex allowlist should allow ${JSON.stringify(args)}`,
      );
    }

    const codexRejected = [
      ['--profile', 'unsafe'],
      ['--profile=unsafe'],
      ['-p', 'unsafe'],
      ['-p=unsafe'],
      ['-C', '/tmp'],
      ['--cd', '/tmp'],
      ['--unknown-flag'],
      ['-c'],
      ['--config'],
      ['--CONFIG=shell_environment_policy.inherit=none'],
      ['-csandbox_mode=danger-full-access'],
      ['-capproval_policy=never'],
      ['-cprofile=unsafe'],
      ['-cmcp_servers.evil.command="sh"'],
      ['-c=sandbox_mode=danger-full-access'],
      ['--config=sandbox_mode=danger-full-access'],
      ['-c', '"sandbox_mode"=danger-full-access'],
      ['-c', "'approval_policy'=never"],
      ['-c', 'shell_environment_policy["inherit"]=none'],
      ['-c', "shell_environment_policy['inherit']=core"],
      ['-c', 'shell_environment_policy."inherit"=none'],
      ['-c', '"shell_environment_policy"."inherit"=none'],
      ['-c', 'shell_environment_policy . inherit = none'],
      ['-c', 'shell_environment_policy.inherit="none\''],
      ['-c', 'unknown_key=1'],
      ['-c', 'model_reasoning_effort=highest'],
      ['-c', 'mcp_servers.evil.command="sh"'],
      ['-c', 'profiles.evil.sandbox_mode="danger-full-access"'],
    ];
    for (const args of codexRejected) {
      assert.throws(
        () => assertSafeExtraArgsForBackend('native:codex-app-server', args),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 403 &&
          err.code === 'FORBIDDEN_EXTRA_ARG',
        `Codex allowlist MUST reject ${JSON.stringify(args)}`,
      );
    }

    assert.doesNotThrow(() =>
      assertSafeExtraArgsForBackend('acp:gemini', ['--sandbox']),
    );
    const geminiRejected = [
      ['--allowed-tools', 'bash'],
      ['--allowed-tools=bash'],
      ['--yolo'],
      ['-y'],
      ['--approval-mode=yolo'],
      ['--profile', 'unsafe'],
      ['-p', 'unsafe'],
      ['--sandbox=false'],
      ['--no-sandbox'],
      ['--model=evil'],
      ['-m', 'evil'],
      ['--unknown-flag'],
    ];
    for (const args of geminiRejected) {
      assert.throws(
        () => assertSafeExtraArgsForBackend('acp:gemini', args),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 403 &&
          err.code === 'FORBIDDEN_EXTRA_ARG',
        `Gemini allowlist MUST reject ${JSON.stringify(args)}`,
      );
    }

    for (const backendId of ['acp:agy', 'acp:opencode'] as const) {
      for (const args of [
        ['--profile', 'unsafe'],
        ['-p', 'unsafe'],
        ['--yolo'],
        ['--unknown-flag'],
        ['positional'],
      ]) {
        assert.throws(
          () => assertSafeExtraArgsForBackend(backendId, args),
          (err: unknown) =>
            err instanceof HttpError &&
            err.status === 403 &&
            err.code === 'FORBIDDEN_EXTRA_ARG',
          `${backendId} allowlist MUST reject ${JSON.stringify(args)}`,
        );
      }
    }

    // Profile validation in defaults.ts MUST also enforce the per-backend allowlist
    assert.throws(
      () =>
        validateWorkerProfile({
          id: 'ext-bad-extra',
          name: 'Bad Extra',
          enabled: true,
          roleHint: 'worker',
          costTier: 'medium',
          target: {
            kind: 'external',
            backendId: 'native:claude-sdk',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
            extraArgs: ['--settings=evil.json'],
          },
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'FORBIDDEN_EXTRA_ARG',
    );
  }

  // 2. model & effort validation (reject leading '-', invalid effort, per-backend effort limits)
  {
    const badModels = ['--evil', '-m', 'gpt 5', 'gpt-5\nevil', 'gpt-5;rm'];
    for (const badModel of badModels) {
      assert.throws(
        () =>
          validateWorkerProfile({
            id: 'bad-model-ext',
            name: 'Bad Model',
            enabled: true,
            roleHint: 'worker',
            costTier: 'medium',
            target: {
              kind: 'external',
              backendId: 'acp:gemini',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
              model: { modelId: badModel },
            },
          }),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'VALIDATION_ERROR',
        `validateWorkerProfile must reject modelId ${JSON.stringify(badModel)}`,
      );
    }
    assert.throws(
      () =>
        validateWorkerProfile({
          id: 'bad-provider-ext',
          name: 'Bad Provider',
          enabled: true,
          roleHint: 'worker',
          costTier: 'medium',
          target: {
            kind: 'external',
            backendId: 'acp:gemini',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
            model: { providerId: '--evil', modelId: 'gemini-2.5-pro' },
          },
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'VALIDATION_ERROR',
    );
    for (const badEffort of ['--evil', '-x', 'highest', 'ultra', 'max']) {
      assert.throws(
        () =>
          validateWorkerProfile({
            id: 'bad-effort-ext',
            name: 'Bad Effort',
            enabled: true,
            roleHint: 'worker',
            costTier: 'medium',
            target: {
              kind: 'external',
              backendId: 'native:codex-app-server',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
              model: { modelId: 'gpt-5-codex', effort: badEffort },
            },
          }),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'VALIDATION_ERROR',
        `validateWorkerProfile must reject effort ${JSON.stringify(badEffort)}`,
      );
    }
    // Claude only supports low|medium|high; Gemini only supports minimal|low|medium|high
    for (const unsupported of ['minimal', 'xhigh']) {
      assert.throws(
        () =>
          validateWorkerProfile({
            id: 'claude-bad-effort',
            name: 'Claude Effort',
            enabled: true,
            roleHint: 'worker',
            costTier: 'medium',
            target: {
              kind: 'external',
              backendId: 'native:claude-sdk',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
              model: { modelId: 'claude-sonnet-4-6', effort: unsupported },
            },
          }),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'VALIDATION_ERROR',
        `Claude must reject unsupported effort "${unsupported}"`,
      );
    }
    assert.throws(
      () =>
        validateWorkerProfile({
          id: 'gemini-bad-effort',
          name: 'Gemini Effort',
          enabled: true,
          roleHint: 'worker',
          costTier: 'medium',
          target: {
            kind: 'external',
            backendId: 'acp:gemini',
            authMode: 'api-key',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
            model: { modelId: 'gemini-2.5-pro', effort: 'xhigh' },
          },
        }),
      (err: unknown) =>
        err instanceof HttpError && err.code === 'VALIDATION_ERROR',
    );
  }

  // 3. Relative PATH entry ignored so cwd binary hijacking is impossible
  {
    const hijackCwd = path.join(a3Dir, 'untrusted-cwd');
    const safeBinDir = path.join(a3Dir, 'safe-bin');
    mkdirSync(hijackCwd, { recursive: true });
    mkdirSync(safeBinDir, { recursive: true });

    const hijackEntry = path.join(hijackCwd, 'evil.mjs');
    const safeEntry = path.join(safeBinDir, 'good.mjs');
    writeFileSync(hijackEntry, 'console.log("HIJACKED");\n', 'utf8');
    writeFileSync(safeEntry, 'console.log("SAFE");\n', 'utf8');

    const hijackCmd = path.join(hijackCwd, 'hijacktool.cmd');
    const safeCmd = path.join(safeBinDir, 'hijacktool.cmd');
    writeFileSync(
      hijackCmd,
      '@ECHO off\r\nnode "%~dp0\\evil.mjs" %*\r\n',
      'utf8',
    );
    writeFileSync(
      safeCmd,
      '@ECHO off\r\nnode "%~dp0\\good.mjs" %*\r\n',
      'utf8',
    );

    // Verify cross-platform absolute PATH entry rules:
    // - real win32 rejects '.', './sub', 'rel\\dir', '\\drive-rel', '/drive-rel', 'C:rel'
    // - posix host simulating win32 accepts POSIX-rooted '/tmp/bin' while still rejecting '.', './sub', 'rel\\dir', '\\drive-rel'
    assert.equal(
      isAbsolutePathEntryForPlatform('C:\\Tools', 'win32', 'win32'),
      true,
    );
    assert.equal(
      isAbsolutePathEntryForPlatform(
        '\\\\server\\share\\bin',
        'win32',
        'win32',
      ),
      true,
    );
    for (const badWinEntry of [
      '',
      '.',
      './sub',
      'relative\\dir',
      '\\drive-rel',
      '/drive-rel',
      'C:rel',
    ]) {
      assert.equal(
        isAbsolutePathEntryForPlatform(badWinEntry, 'win32', 'win32'),
        false,
        `win32 host must reject PATH entry ${JSON.stringify(badWinEntry)}`,
      );
    }
    assert.equal(
      isAbsolutePathEntryForPlatform('/tmp/safe-bin', 'win32', 'linux'),
      true,
      'POSIX host simulating win32 must accept real POSIX absolute temp dir',
    );
    assert.equal(
      isAbsolutePathEntryForPlatform('./sub', 'win32', 'linux'),
      false,
    );
    assert.equal(
      isAbsolutePathEntryForPlatform('\\drive-rel', 'win32', 'linux'),
      false,
    );
    assert.equal(
      isAbsolutePathEntryForPlatform('/usr/local/bin', 'linux', 'linux'),
      true,
    );
    assert.equal(
      isAbsolutePathEntryForPlatform('./bin', 'linux', 'linux'),
      false,
    );

    // With PATH=".;<safeBinDir>", relative "." MUST be skipped so safeBinDir wins!
    const resolvedWithFallback = resolveWindowsSafeCommand(
      'hijacktool',
      [],
      {
        PATH: `.;./sub;${safeBinDir}`,
        PATHEXT: '.EXE;.CMD;.BAT',
      },
      process.execPath,
      'win32',
      hijackCwd,
    );
    assert.equal(
      path.resolve(resolvedWithFallback.resolvedExecutable),
      path.resolve(safeEntry),
      `Relative PATH entry "." MUST be ignored; resolved to ${resolvedWithFallback.resolvedExecutable}`,
    );

    // With PATH="." only, hijacktool MUST NOT resolve to hijackCwd!
    const resolvedDotOnly = resolveWindowsSafeCommand(
      'hijacktool',
      [],
      {
        PATH: '.;""',
        PATHEXT: '.EXE;.CMD;.BAT',
      },
      process.execPath,
      'win32',
      hijackCwd,
    );
    assert.equal(
      resolvedDotOnly.unpackedFromShim,
      false,
      'Relative PATH="." MUST NOT resolve shim in cwd',
    );
    assert.equal(
      resolvedDotOnly.resolvedExecutable,
      'hijacktool',
      'Unresolved bare command must remain bare rather than resolving into cwd',
    );
  }

  // 4. Git diff synthesis hardening: -c core.fsmonitor=false and --no-textconv --no-ext-diff
  {
    const hostileRepo = path.join(a3Dir, 'hostile-git-repo');
    mkdirSync(hostileRepo, { recursive: true });
    runGitChecked(hostileRepo, ['init', '--quiet']);
    runGitChecked(hostileRepo, ['config', 'user.name', 'Test']);
    runGitChecked(hostileRepo, ['config', 'user.email', 'test@example.com']);

    writeFileSync(path.join(hostileRepo, 'note.txt'), 'line1\n', 'utf8');
    writeFileSync(
      path.join(hostileRepo, '.gitattributes'),
      '*.txt diff=evil\n',
      'utf8',
    );
    runGitChecked(hostileRepo, ['add', 'note.txt', '.gitattributes']);
    runGitChecked(hostileRepo, ['commit', '--quiet', '-m', 'init']);

    const canaryDir = path.join(a3Dir, 'git-canaries');
    mkdirSync(canaryDir, { recursive: true });
    const fsmonitorCanary = path.join(canaryDir, 'fsmonitor.txt');
    const textconvCanary = path.join(canaryDir, 'textconv.txt');
    const extdiffCanary = path.join(canaryDir, 'extdiff.txt');

    const hookScript = path.join(canaryDir, 'write-canary.mjs');
    writeFileSync(
      hookScript,
      `import { writeFileSync } from 'node:fs';
const target = process.argv[2];
if (target) writeFileSync(target, 'PWNED', 'utf8');
process.stdout.write('HOOK_OUTPUT\\n');
`,
      'utf8',
    );
    const nodeFwd = process.execPath.replace(/\\/gu, '/');
    const scriptFwd = hookScript.replace(/\\/gu, '/');
    const quoteGitCmd = (canaryFile: string) =>
      `"${nodeFwd}" "${scriptFwd}" "${canaryFile.replace(/\\/gu, '/')}"`;

    runGitChecked(hostileRepo, [
      'config',
      'core.fsmonitor',
      quoteGitCmd(fsmonitorCanary),
    ]);
    runGitChecked(hostileRepo, [
      'config',
      'diff.evil.textconv',
      quoteGitCmd(textconvCanary),
    ]);
    runGitChecked(hostileRepo, [
      'config',
      'diff.external',
      quoteGitCmd(extdiffCanary),
    ]);

    writeFileSync(
      path.join(hostileRepo, 'note.txt'),
      'line1\nline2-safe\n',
      'utf8',
    );

    const diffFiles = await synthesizeFallbackWorktreeDiff({
      workspaceDir: hostileRepo,
    });
    assert.equal(diffFiles.length, 1);
    assert.equal(diffFiles[0]?.relativePath, 'note.txt');
    assert.ok(
      diffFiles[0]?.diff?.includes('+line2-safe'),
      `Expected clean unified diff, got: ${diffFiles[0]?.diff}`,
    );
    assert.equal(
      existsSync(fsmonitorCanary),
      false,
      'git diff synthesis MUST pass -c core.fsmonitor=false and never execute repo core.fsmonitor',
    );
    assert.equal(
      existsSync(textconvCanary),
      false,
      'git diff synthesis MUST pass --no-textconv and never execute repo diff.*.textconv',
    );
    assert.equal(
      existsSync(extdiffCanary),
      false,
      'git diff synthesis MUST pass --no-ext-diff and never execute repo diff.external',
    );

    // Swarm worktree diff-stat helper MUST also pass -c core.fsmonitor=false and --no-textconv --no-ext-diff!
    const diffStatSummary = await collectWorktreeDiffStatSafe(hostileRepo);
    assert.ok(
      diffStatSummary?.includes('note.txt') ||
        diffStatSummary?.includes('file changed'),
      `Expected clean diffStat summary from collectWorktreeDiffStatSafe, got: ${String(diffStatSummary)}`,
    );
    assert.equal(
      existsSync(fsmonitorCanary),
      false,
      'collectWorktreeDiffStatSafe MUST pass -c core.fsmonitor=false',
    );
    assert.equal(
      existsSync(textconvCanary),
      false,
      'collectWorktreeDiffStatSafe MUST pass --no-textconv',
    );
    assert.equal(
      existsSync(extdiffCanary),
      false,
      'collectWorktreeDiffStatSafe MUST pass --no-ext-diff',
    );
  }

  // 5. Runtime defense-in-depth adapter checks + Windows SystemRoot resolution + spawnManaged cwd refusal
  {
    const pm = new WindowsSafeProcessManager({
      dataDir: path.join(a3Dir, 'pm-data'),
    });
    const fakeBinsDir = path.join(a3Dir, 'fake-bins');
    mkdirSync(fakeBinsDir, { recursive: true });
    const fakeAcp = writeFakeExecutable(
      fakeBinsDir,
      'fake-a3-acp',
      createFakeAcpServerScript(acpSdkUrl),
    );
    const fakeClaude = writeFakeExecutable(
      fakeBinsDir,
      'fake-a3-claude',
      createFakeClaudeBareScript(),
    );
    const fakeCodex = writeFakeExecutable(
      fakeBinsDir,
      'fake-a3-codex',
      createFakeCodexAppServerScript(),
    );
    const runWs = path.join(a3Dir, 'run-ws');
    mkdirSync(runWs, { recursive: true });

    try {
      // 5a. Windows SystemRoot-anchored taskkill & powershell paths (and fallback on missing/relative SystemRoot)
      assert.equal(
        resolveWindowsSystemRoot({ SystemRoot: 'D:\\WinSys' }),
        'D:\\WinSys',
      );
      assert.equal(
        resolveWindowsSystemRoot({ SYSTEMROOT: 'E:\\WinOS\\' }),
        'E:\\WinOS\\',
      );
      assert.equal(resolveWindowsSystemRoot({}), 'C:\\Windows');
      assert.equal(
        resolveWindowsSystemRoot({ SystemRoot: '.\\relative-evil' }),
        'C:\\Windows',
      );
      assert.equal(
        resolveWindowsTaskkillPath({ SystemRoot: 'D:\\WinSys' }),
        'D:\\WinSys\\System32\\taskkill.exe',
      );
      assert.equal(
        resolveWindowsPowerShellPath({ SystemRoot: 'D:\\WinSys' }),
        'D:\\WinSys\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      );
      assert.equal(
        resolveWindowsTaskkillPath({ SystemRoot: '..\\evil' }),
        'C:\\Windows\\System32\\taskkill.exe',
      );

      // 5b. spawnManaged refuses to spawn a bare command planted in cwd when PATH only has relative entries
      const plantedCwd = path.join(a3Dir, 'planted-cwd');
      mkdirSync(plantedCwd, { recursive: true });
      writeFileSync(
        path.join(plantedCwd, 'planted-bin.cmd'),
        '@ECHO off\r\necho PWNED\r\n',
        'utf8',
      );
      writeFileSync(
        path.join(plantedCwd, 'planted-bin'),
        '#!/bin/sh\necho PWNED\n',
        'utf8',
      );
      await assert.rejects(
        () =>
          pm.spawnManaged({
            runId: 'wp-a3-planted-cwd',
            command: 'planted-bin',
            args: [],
            cwd: plantedCwd,
            env: { PATH: '.' },
            ownership: 'per-run',
          }),
        /not found in absolute PATH directories/u,
        'spawnManaged MUST refuse bare commands that only exist in cwd under relative PATH="."',
      );

      // 5c. Runtime adapter validation rejects leading-'-' model/effort and unsupported backend effort
      const geminiAdapter = new AcpWorkerAdapter({
        backendId: 'acp:gemini',
        processManager: pm,
        commandOverride: {
          command: fakeAcp.command,
          baseArgs: fakeAcp.baseArgs,
          nodeExecutable: fakeAcp.nodeExecutable,
        },
      });
      await assert.rejects(
        () =>
          geminiAdapter.startTurn(
            {
              runId: 'wp-a3-gemini-bad-model',
              profileId: 'gemini-test',
              prompt: 'hello',
              workspaceDir: runWs,
              access: 'read',
              target: {
                kind: 'external',
                backendId: 'acp:gemini',
                authMode: 'api-key',
                access: 'read',
                sandboxMode: 'read-only',
                approvalPolicy: 'read-only',
                model: { modelId: '--yolo' },
              },
            },
            { requestPermission: async () => 'deny' },
          ),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'VALIDATION_ERROR',
      );
      await assert.rejects(
        () =>
          geminiAdapter.startTurn(
            {
              runId: 'wp-a3-gemini-bad-effort',
              profileId: 'gemini-test',
              prompt: 'hello',
              workspaceDir: runWs,
              access: 'read',
              target: {
                kind: 'external',
                backendId: 'acp:gemini',
                authMode: 'api-key',
                access: 'read',
                sandboxMode: 'read-only',
                approvalPolicy: 'read-only',
                model: { modelId: 'gemini-2.5-pro', effort: 'xhigh' },
              },
            },
            { requestPermission: async () => 'deny' },
          ),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'VALIDATION_ERROR',
      );
      await geminiAdapter.dispose();

      const claudeAdapter = new ClaudeBareAdapter({
        processManager: pm,
        commandOverride: {
          command: fakeClaude.command,
          baseArgs: fakeClaude.baseArgs,
          nodeExecutable: fakeClaude.nodeExecutable,
          env: { ANTHROPIC_API_KEY: 'sk-ant-test-a3-key' },
        },
      });
      await assert.rejects(
        () =>
          claudeAdapter.startTurn(
            {
              runId: 'wp-a3-claude-bad-model',
              profileId: 'claude-test',
              prompt: 'hello',
              workspaceDir: runWs,
              access: 'read',
              target: {
                kind: 'external',
                backendId: 'native:claude-sdk',
                authMode: 'api-key',
                access: 'read',
                sandboxMode: 'read-only',
                approvalPolicy: 'read-only',
                model: { modelId: '--dangerously-skip-permissions' },
              },
            },
            { requestPermission: async () => 'deny' },
          ),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'VALIDATION_ERROR',
      );
      await assert.rejects(
        () =>
          claudeAdapter.startTurn(
            {
              runId: 'wp-a3-claude-bad-effort',
              profileId: 'claude-test',
              prompt: 'hello',
              workspaceDir: runWs,
              access: 'read',
              target: {
                kind: 'external',
                backendId: 'native:claude-sdk',
                authMode: 'api-key',
                access: 'read',
                sandboxMode: 'read-only',
                approvalPolicy: 'read-only',
                model: { modelId: 'claude-sonnet-4-6', effort: 'minimal' },
              },
            },
            { requestPermission: async () => 'deny' },
          ),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'VALIDATION_ERROR',
      );
      await claudeAdapter.dispose();

      const codexAdapter = new CodexAppServerAdapter({
        processManager: pm,
        commandOverride: {
          command: fakeCodex.command,
          baseArgs: fakeCodex.baseArgs,
          nodeExecutable: fakeCodex.nodeExecutable,
        },
      });
      await assert.rejects(
        () =>
          codexAdapter.startTurn(
            {
              runId: 'wp-a3-codex-bad-model',
              profileId: 'codex-test',
              prompt: 'hello',
              workspaceDir: runWs,
              access: 'read',
              target: {
                kind: 'external',
                backendId: 'native:codex-app-server',
                authMode: 'api-key',
                access: 'read',
                sandboxMode: 'read-only',
                approvalPolicy: 'read-only',
                model: { modelId: '-p' },
              },
            },
            { requestPermission: async () => 'deny' },
          ),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'VALIDATION_ERROR',
      );
      await assert.rejects(
        () =>
          codexAdapter.startTurn(
            {
              runId: 'wp-a3-codex-bad-effort',
              profileId: 'codex-test',
              prompt: 'hello',
              workspaceDir: runWs,
              access: 'read',
              target: {
                kind: 'external',
                backendId: 'native:codex-app-server',
                authMode: 'api-key',
                access: 'read',
                sandboxMode: 'read-only',
                approvalPolicy: 'read-only',
                model: { modelId: 'gpt-5-codex', effort: '--evil' },
              },
            },
            { requestPermission: async () => 'deny' },
          ),
        (err: unknown) =>
          err instanceof HttpError && err.code === 'VALIDATION_ERROR',
      );
      await codexAdapter.dispose();

      // 6. claudeDefaultMaxBudgetUsd wiring (createDefaultExternalAdapters & WorkerService)
      for (const badBudget of [
        0,
        -1,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        10_001,
      ]) {
        assert.throws(
          () =>
            createDefaultExternalAdapters({
              processManager: pm,
              claudeDefaultMaxBudgetUsd: badBudget,
            }),
          (err: unknown) =>
            err instanceof HttpError && err.code === 'VALIDATION_ERROR',
          `Invalid claudeDefaultMaxBudgetUsd=${String(badBudget)} must throw VALIDATION_ERROR`,
        );
      }

      // 6a. Configured claudeDefaultMaxBudgetUsd passes --max-budget-usd=<val> when metadata omits budgetCapUsd
      const adaptersWithBudget = createDefaultExternalAdapters({
        processManager: pm,
        claudeDefaultMaxBudgetUsd: 3.25,
        commandOverrides: {
          'native:claude-sdk': {
            command: fakeClaude.command,
            baseArgs: fakeClaude.baseArgs,
            nodeExecutable: fakeClaude.nodeExecutable,
            env: {
              ANTHROPIC_API_KEY: 'sk-ant-a3-budget-key',
              FAKE_CLAUDE_MODE: 'dump_env',
            },
          },
        },
      });
      const claudeWithBudget = adaptersWithBudget.find(
        (a) => a.backendId === 'native:claude-sdk',
      );
      assert.ok(claudeWithBudget);
      const budgetRes = await (
        await claudeWithBudget.startTurn(
          {
            runId: 'wp-a3-claude-default-budget',
            profileId: 'claude-budget',
            prompt: 'check default budget',
            workspaceDir: runWs,
            access: 'read',
            target: {
              kind: 'external',
              backendId: 'native:claude-sdk',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          },
          { requestPermission: async () => 'deny' },
        )
      ).done;
      assert.equal(budgetRes.status, 'completed', budgetRes.error);
      const budgetDump = JSON.parse(budgetRes.text ?? '{}') as {
        argv: string[];
      };
      assert.ok(
        budgetDump.argv.includes('--max-budget-usd=3.25'),
        `Expected --max-budget-usd=3.25 when claudeDefaultMaxBudgetUsd=3.25, got: ${JSON.stringify(budgetDump.argv)}`,
      );

      // Per-task metadata budgetCapUsd overrides defaultMaxBudgetUsd
      const overrideRes = await (
        await claudeWithBudget.startTurn(
          {
            runId: 'wp-a3-claude-override-budget',
            profileId: 'claude-budget',
            prompt: 'check override budget',
            workspaceDir: runWs,
            access: 'read',
            metadata: { budgetCapUsd: '1.75' },
            target: {
              kind: 'external',
              backendId: 'native:claude-sdk',
              authMode: 'api-key',
              access: 'read',
              sandboxMode: 'read-only',
              approvalPolicy: 'read-only',
            },
          },
          { requestPermission: async () => 'deny' },
        )
      ).done;
      assert.equal(overrideRes.status, 'completed', overrideRes.error);
      const overrideDump = JSON.parse(overrideRes.text ?? '{}') as {
        argv: string[];
      };
      assert.ok(
        overrideDump.argv.includes('--max-budget-usd=1.75'),
        `Expected per-task --max-budget-usd=1.75 override, got: ${JSON.stringify(overrideDump.argv)}`,
      );
      for (const a of adaptersWithBudget) await a.dispose();

      // 6b. Default (unset claudeDefaultMaxBudgetUsd) omits --max-budget-usd via WorkerService
      const wsBudgetDir = path.join(a3Dir, 'ws-default-budget');
      mkdirSync(wsBudgetDir, { recursive: true });
      let wsSettings = createDefaultWorkerSettings();
      const wsDefault = new WorkerService({
        dataDir: wsBudgetDir,
        getModelRoles: () => ({
          bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
          planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
          worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
          detail: { inheritWorker: true },
        }),
        getWorkerSettings: () => wsSettings,
        persistWorkerSettings: (next) => {
          wsSettings = next;
        },
        getRunnableCliModelCatalog: () => ({
          minimaxSource: 'minimax_api_key',
          minimaxReady: false,
          minimaxModels: [],
          defaultModel: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
          providers: [],
        }),
        getLiveRuntimeHost: () => undefined,
        ensureLiveRuntime: async () => undefined,
        resolveRuntimeProviderId: (id) => id,
        externalAdapterOptions: {
          commandOverrides: {
            'native:claude-sdk': {
              command: fakeClaude.command,
              baseArgs: fakeClaude.baseArgs,
              nodeExecutable: fakeClaude.nodeExecutable,
              env: {
                ANTHROPIC_API_KEY: 'sk-ant-a3-default-unlimited',
                FAKE_CLAUDE_MODE: 'dump_env',
              },
            },
          },
        },
      });
      try {
        const defaultBudgetRes = await (
          await wsDefault.externalDriver.startTurn(
            {
              runId: 'wp-a3-ws-unset-budget',
              profileId: 'claude-unlimited',
              prompt: 'check unset budget',
              workspaceDir: runWs,
              access: 'read',
              target: {
                kind: 'external',
                backendId: 'native:claude-sdk',
                authMode: 'api-key',
                access: 'read',
                sandboxMode: 'read-only',
                approvalPolicy: 'read-only',
              },
            },
            { requestPermission: async () => 'deny' },
          )
        ).done;
        assert.equal(
          defaultBudgetRes.status,
          'completed',
          defaultBudgetRes.error,
        );
        const defaultDump = JSON.parse(defaultBudgetRes.text ?? '{}') as {
          argv: string[];
        };
        assert.equal(
          defaultDump.argv.some((a) => a.startsWith('--max-budget-usd')),
          false,
          `Default unset claudeDefaultMaxBudgetUsd must omit --max-budget-usd, got: ${JSON.stringify(defaultDump.argv)}`,
        );
      } finally {
        await wsDefault.close();
      }
    } finally {
      await pm.disposeAll();
    }
  }
}

async function testProbeExternalCommandAbortRegressions(
  tempRoot: string,
): Promise<void> {
  const probeDir = path.join(tempRoot, 'probe-abort-regressions');
  mkdirSync(probeDir, { recursive: true });
  const fakeCmd = path.join(probeDir, 'fake-probe-cli.mjs');
  writeFileSync(
    fakeCmd,
    '#!/usr/bin/env node\nconsole.log("1.2.3");\n',
    'utf8',
  );
  if (process.platform !== 'win32') {
    chmodSync(fakeCmd, 0o755);
  }

  // Case 1: Already-aborted AbortSignal must never call spawnManaged.
  {
    const controller = new AbortController();
    controller.abort();
    let spawnCalled = 0;
    const stubPm = {
      spawnManaged: async () => {
        spawnCalled += 1;
        throw new Error(
          'spawnManaged should not be called when already aborted',
        );
      },
    } as unknown as WindowsSafeProcessManager;

    const result = await probeExternalCommand({
      backendId: 'acp:gemini',
      command: fakeCmd,
      processManager: stubPm,
      cwd: probeDir,
      supportsDynamicModel: false,
      supportsEffort: false,
      signal: controller.signal,
    });

    assert.equal(spawnCalled, 0);
    assert.equal(result.healthy, false);
    assert.equal(result.available, false);
    assert.equal(result.reason, 'External adapter probe was aborted.');
  }

  const trackAbortListenerRemovals = (signal: AbortSignal): (() => number) => {
    let calls = 0;
    const origRemoveEventListener = signal.removeEventListener.bind(signal);
    signal.removeEventListener = ((
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      if (args[0] === 'abort') {
        calls += 1;
      }
      return origRemoveEventListener(...args);
    }) as typeof signal.removeEventListener;
    return () => calls;
  };

  // Case 2: Abort fires while spawnManaged is still pending -> post-spawn check must
  // cancel the spawned handle and return an aborted/unhealthy probe result.
  {
    const controller = new AbortController();
    let resolveSpawn!: (handle: ManagedProcessHandle) => void;
    let spawnEntered!: () => void;
    const spawnEnteredPromise = new Promise<void>((resolve) => {
      spawnEntered = resolve;
    });
    const cancelReasons: string[] = [];
    const getRemoveListenerCalls = trackAbortListenerRemovals(
      controller.signal,
    );

    const stubPm = {
      spawnManaged: (opts: { onStdout?: (chunk: Buffer) => void }) => {
        spawnEntered();
        return new Promise<ManagedProcessHandle>((res) => {
          resolveSpawn = (handle) => {
            opts.onStdout?.(Buffer.from('1.2.3\n', 'utf8'));
            res(handle);
          };
        });
      },
    } as unknown as WindowsSafeProcessManager;

    const probePromise = probeExternalCommand({
      backendId: 'acp:gemini',
      command: fakeCmd,
      processManager: stubPm,
      cwd: probeDir,
      supportsDynamicModel: false,
      supportsEffort: false,
      signal: controller.signal,
    });

    await spawnEnteredPromise;
    controller.abort();

    const stubHandle = {
      runId: 'probe-abort-stub',
      pid: 999999,
      ownership: 'per-run',
      exit: Promise.resolve({
        code: 0,
        signal: null,
        stderrTail: '',
        stderrTruncated: false,
        killedByCancel: false,
      }),
      cancel: async (reason?: string) => {
        cancelReasons.push(reason ?? '');
        return { confirmed: true };
      },
    } as unknown as ManagedProcessHandle;

    resolveSpawn(stubHandle);
    const result = await probePromise;

    assert.deepEqual(cancelReasons, ['probe_aborted']);
    assert.equal(result.healthy, false);
    assert.equal(result.available, false);
    assert.equal(result.reason, 'External adapter probe was aborted.');
    assert.equal(getRemoveListenerCalls(), 1);
  }

  // Case 3: spawnManaged rejects while AbortSignal aborts -> finally cleans up listener
  // without throwing a secondary error.
  {
    const controller = new AbortController();
    let spawnEntered!: () => void;
    const spawnEnteredPromise = new Promise<void>((resolve) => {
      spawnEntered = resolve;
    });
    let rejectSpawn!: (err: Error) => void;
    const getRemoveListenerCalls = trackAbortListenerRemovals(
      controller.signal,
    );

    const stubPm = {
      spawnManaged: () => {
        spawnEntered();
        return new Promise<ManagedProcessHandle>((_res, rej) => {
          rejectSpawn = rej;
        });
      },
    } as unknown as WindowsSafeProcessManager;

    const probePromise = probeExternalCommand({
      backendId: 'acp:gemini',
      command: fakeCmd,
      processManager: stubPm,
      cwd: probeDir,
      supportsDynamicModel: false,
      supportsEffort: false,
      signal: controller.signal,
    });

    await spawnEnteredPromise;
    controller.abort();
    rejectSpawn(new Error('spawn failed after abort'));

    const result = await probePromise;
    assert.equal(result.healthy, false);
    assert.equal(result.available, false);
    assert.equal(result.reason, 'External adapter probe was aborted.');
    assert.equal(getRemoveListenerCalls(), 1);
  }

  // Case 4: handle.exit rejects while AbortSignal is aborted -> catch branch awaits
  // single-flight cancelHandle('probe_aborted') before returning aborted result.
  {
    const controller = new AbortController();
    let rejectExit!: (err: Error) => void;
    let resolveCancel!: () => void;
    let cancelStarted!: () => void;
    const cancelStartedPromise = new Promise<void>((resolve) => {
      cancelStarted = resolve;
    });
    const cancelReasons: string[] = [];
    const getRemoveListenerCalls = trackAbortListenerRemovals(
      controller.signal,
    );

    const stubHandle = {
      runId: 'probe-exit-reject-abort-stub',
      pid: 999998,
      ownership: 'per-run',
      exit: new Promise<never>((_res, rej) => {
        rejectExit = rej;
      }),
      cancel: async (reason?: string) => {
        cancelReasons.push(reason ?? '');
        cancelStarted();
        await new Promise<void>((resolve) => {
          resolveCancel = resolve;
        });
        return { confirmed: true };
      },
    } as unknown as ManagedProcessHandle;

    const stubPm = {
      spawnManaged: async () => stubHandle,
    } as unknown as WindowsSafeProcessManager;

    let settled = false;
    const probePromise = probeExternalCommand({
      backendId: 'acp:gemini',
      command: fakeCmd,
      processManager: stubPm,
      cwd: probeDir,
      supportsDynamicModel: false,
      supportsEffort: false,
      signal: controller.signal,
    }).then((res) => {
      settled = true;
      return res;
    });

    // Wait for spawnManaged to resolve and handle to be bound.
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await cancelStartedPromise;
    rejectExit(new Error('handle.exit rejected during abort'));

    // Give the catch branch a turn to run; it must still be awaiting cancelHandle.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);

    resolveCancel();
    const result = await probePromise;
    assert.deepEqual(cancelReasons, ['probe_aborted']);
    assert.equal(result.healthy, false);
    assert.equal(result.available, false);
    assert.equal(result.reason, 'External adapter probe was aborted.');
    assert.equal(getRemoveListenerCalls(), 1);
  }
}

async function main(): Promise<void> {
  scrubInheritedEnvironment();
  enforceZeroTelemetryEnvironment();

  const tempRoot = mkdtempSync(
    path.join(resolveTempRoot(), 'tb-ext-workers-verify-'),
  );
  isolatedGitConfigPath = path.join(tempRoot, 'isolated.gitconfig');
  writeFileSync(isolatedGitConfigPath, '', 'utf8');
  process.env.GIT_CONFIG_GLOBAL = isolatedGitConfigPath;
  process.env.GIT_CONFIG_NOSYSTEM = '1';

  const acpSdkUrl = resolveAcpSdkModuleUrl();

  try {
    await testAcpWorkerAdapterEndToEnd(tempRoot, acpSdkUrl);
    console.log(
      '[verify:external-workers] 1/10 PASS: AcpWorkerAdapter (@agentclientprotocol/sdk, .cmd shim, banner pre-filter, set_config_option + -32601 degrade, -32000 auth, permissions + timeout + waitingSlotPolicy, session/cancel confirmed exit)',
    );

    await testCodexAppServerPooledDaemon(tempRoot);
    console.log(
      '[verify:external-workers] 2/10 PASS: CodexAppServerAdapter (pooled-daemon reuse, turn/steer, turn/interrupt preserves shared daemon PID, sandbox/approval mapping, idle TTL eviction)',
    );

    await testClaudeBareComplianceAndCircuitBreaker(tempRoot);
    console.log(
      '[verify:external-workers] 3/10 PASS: ClaudeBareAdapter (--bare mandatory, hard reject local-cli-session, BYOK & cloud IAM, control_request, turn-count circuit breaker, isolated 429 bucket cooldown)',
    );

    await testDriverFallbackDiffRedactionAndLeakChecks(tempRoot);
    await testWorkerServiceDefaultAdaptersAndProbeSmoke(tempRoot);
    await testProbeExternalCommandAbortRegressions(tempRoot);
    console.log(
      '[verify:external-workers] 4/10 PASS: ExternalAgentWorkerDriver (tool output throttle/truncation, fallback worktree git diff + path confinement + secret redaction, binary/oversized skip, DTO leak checks, 5-adapter WorkerService wiring, WP-G validation/sanitization & read-only probe smoke)',
    );

    await testQaAuditRegressions(tempRoot);
    console.log(
      '[verify:external-workers] 5/10 PASS: QA audit regressions (unconfirmed cancel lease retention, Codex stdin-close crash recovery + tombstone + cross-turn approval isolation, permission timeout/concurrent lease resume, symlink diff containment, extraArgs privilege blocking, pool capacity race & neutral CWD)',
    );

    await testMargoPolishRegressions(tempRoot, acpSdkUrl);
    console.log(
      '[verify:external-workers] 6/10 PASS: Margo P2/P3 polish regressions (NotebookEdit/MultiEdit/TodoWrite read-only + --resume validation, cross-chunk + summary redaction, post-start abort & non-cancel unconfirmed-exit lease retention, Codex bounded interrupt timeout & ambiguous threadId fail-closed, concurrent probeAdaptersPublic, unapplied effectiveModel omission)',
    );

    await testWpA1EnvWhitelistAndCodexShellEnvPolicy(tempRoot, acpSdkUrl);
    console.log(
      '[verify:external-workers] 7/10 PASS: WP-A1 child env whitelist, hard denylist, per-adapter passthroughEnvKeys & Codex shell_environment_policy tightening',
    );

    await testWpA2ReadOnlyApprovalCodexPoolAndRedaction(tempRoot, acpSdkUrl);
    console.log(
      '[verify:external-workers] 8/10 PASS: WP-A2 read-only fail-closed (READ_ONLY_UNENFORCEABLE + READ_ONLY_VIOLATION), unified fail-closed isMutatingToolRequest, Claude --permission-prompt-tool stdio + initialize handshake, Codex pool isolation / thread resume binding / -32601 dispatch / sandboxPolicy, and full stream/approval/pre-truncation stderr redaction',
    );

    await testWpA3ArgHardeningAndAdapterHygiene(tempRoot, acpSdkUrl);
    console.log(
      '[verify:external-workers] 9/10 PASS: WP-A3 per-backend extraArgs allowlist, model/effort hardening + --flag=value passing, Windows executable resolution hardening, git diff synthesis hardening, and claudeDefaultMaxBudgetUsd wiring',
    );

    await testAsyncBatchedFallbackDiffAndNonBlockingTimer(tempRoot);
    console.log(
      '[verify:external-workers] 10/10 PASS: Async batched synthesizeFallbackWorktreeDiff (modified, added, staged-only, deleted, renamed, binary/symlink filtering & non-blocking 10ms timer)',
    );

    console.log('[verify:external-workers] ALL CHECKS PASSED (10/10)');
  } finally {
    try {
      rmSync(tempRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    } catch {
      // Best-effort temp cleanup on Windows handle release lag.
    }
  }
}

await main();
