import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
  CAPABILITY_CATALOG_BLOCK_END,
  CAPABILITY_CATALOG_BLOCK_START,
  type CapabilityCatalogPluginEntry,
  type FourTierModelConfig,
  FROZEN_MCP_SERVERS_NONE,
  type MiniAppDetailDescriptor,
  normalizeAppDetailAgentName,
  PLANNER_DISALLOWED_TOOLS,
  renderCapabilityCatalog,
  resolveDynamicMcpDispatchPlan,
  syncBunnyGlobalInstructionsCatalog,
  TINY_BUNNY_ROLE_AGENT_NAMES,
  upsertCanonicalLocalAgent,
} from './agents/index.js';
import {
  createTinyBunnyRuntimeHost,
  resolveIsolatedDataDir,
  type TinyBunnyRuntimeConfig,
  type TinyBunnyRuntimeHost,
} from './runtime-host.js';
import { isLoopbackUrl } from './server/settings-store.js';
import { validateProviderBaseUrl } from './server/validation.js';

export interface M2VerifyCheckResult {
  readonly id: string;
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
  readonly evidence?: Record<string, unknown>;
}

export interface M2VerifyOptions {
  readonly dataDir?: string;
  readonly jsonOut?: string;
}

export interface M2VerifyReport {
  readonly generatedAt: string;
  readonly dataDir: string;
  readonly nodeVersion: string;
  readonly execPath: string;
  readonly electronRunAsNode: string | undefined;
  readonly allPassed: boolean;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly checks: readonly M2VerifyCheckResult[];
}

export interface M2OnlineBenchOptions {
  readonly dataDir?: string;
  readonly jsonOut?: string;
  readonly bunnyModel?: string;
  readonly plannerModel?: string;
  readonly workerModel?: string;
  readonly timeoutMs?: number;
}

export interface M2BenchCaseResult {
  readonly id: string;
  readonly label: string;
  readonly mode: 'tiered-on-demand' | 'worker-full-baseline';
  readonly durationMs: number;
  readonly dispatchedAgents: readonly string[];
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalReasoningTokens?: number;
  readonly totalCacheReadTokens: number;
  readonly totalCacheWriteTokens?: number;
  readonly totalTokens: number;
  readonly llmCalls?: number;
  readonly succeeded: boolean;
  readonly assistantPreview: string;
  readonly error?: string;
}

export interface M2OnlineBenchReport {
  readonly generatedAt: string;
  readonly dataDir: string;
  readonly skipped: boolean;
  readonly reason?: string;
  readonly cases: readonly M2BenchCaseResult[];
}

interface FrozenSessionAgentDefinitionRow {
  readonly definitionVersion?: number;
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
    readonly selectorVersion?: number;
  };
}

interface BoundAssignmentToolsLike {
  createWorkline?: (input: {
    callerSessionId: string;
    name: string;
    goal?: string;
  }) => Promise<{ space: { id: string; name: string } }>;
  setTaskModel?: (input: {
    callerSessionId: string;
    model: string;
  }) => Promise<unknown>;
  cancelAssignment?: (input: {
    callerSessionId: string;
    sessionId: string;
    reason?: string;
  }) => Promise<unknown>;
  stopAssignment?: (input: {
    callerSessionId: string;
    sessionId: string;
  }) => Promise<unknown>;
}

interface BetterSqlite3ReadonlyDb {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  close(): void;
}

type BetterSqlite3Ctor = new (
  filename: string,
  options?: { readonly readonly?: boolean; readonly fileMustExist?: boolean },
) => BetterSqlite3ReadonlyDb;

type OwnerNativeTool = Awaited<
  ReturnType<
    TinyBunnyRuntimeHost['host']['apiHost']['buildOwnerTurnToolSources']
  >
>['nativeTools'][number];

const OFFLINE_PROVIDER_KEY = 'm2-offline';
const OFFLINE_PROVIDER_ID = `custom_provider:${OFFLINE_PROVIDER_KEY}`;
const MODEL_PLANNER = `${OFFLINE_PROVIDER_ID}/m2-planner-reasoner`;
const MODEL_WORKER = `${OFFLINE_PROVIDER_ID}/m2-worker-main`;
const MODEL_GLOBAL_TASK = `${OFFLINE_PROVIDER_ID}/m2-global-task-default`;
const MODEL_APP_OVERRIDE = `${OFFLINE_PROVIDER_ID}/m2-app-custom-model`;

function normalizeComparablePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function arraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[],
): boolean {
  if (!left || left.length !== right.length) return false;
  return left.every((item, idx) => item === right[idx]);
}

function readAssignmentTaskGoalFromBunnyDb(
  dataDir: string,
  sessionId: string,
): string | undefined {
  const dbPath = path.join(dataDir, 'bunny', 'data', 'bunny.sqlite');
  if (!existsSync(dbPath)) {
    return undefined;
  }
  const req = createRequire(import.meta.url);
  const Database = req('better-sqlite3') as BetterSqlite3Ctor;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare(
        'SELECT goal FROM local_runtime_assignment_tasks WHERE session_id = ?',
      )
      .get(sessionId) as { goal?: string | null } | undefined;
    return typeof row?.goal === 'string' ? row.goal : undefined;
  } finally {
    db.close();
  }
}

function countSubstringOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = haystack.indexOf(needle, offset);
    if (idx < 0) return count;
    count += 1;
    offset = idx + needle.length;
  }
}

function readFrozenSessionAgentDefinition(
  dataDir: string,
  sessionId: string,
): FrozenSessionAgentDefinitionRow | undefined {
  const dbPath = path.join(dataDir, 'v2', 'sqlite', 'runtime-state.sqlite');
  if (!existsSync(dbPath)) {
    throw new Error(`Runtime SQLite database not found: ${dbPath}`);
  }
  const req = createRequire(import.meta.url);
  const Database = req('better-sqlite3') as BetterSqlite3Ctor;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare(
        'SELECT definition_json FROM local_runtime_session_agent_definitions WHERE session_id = ?',
      )
      .get(sessionId) as { definition_json?: string } | undefined;
    if (!row?.definition_json) return undefined;
    return JSON.parse(row.definition_json) as FrozenSessionAgentDefinitionRow;
  } finally {
    db.close();
  }
}

interface SessionTokenTotals {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  callCount: number;
  totalTokens: number;
}

function readSessionTokenTotalsFromDb(
  dataDir: string,
  sessionIds: readonly string[],
): SessionTokenTotals {
  const empty: SessionTokenTotals = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    callCount: 0,
    totalTokens: 0,
  };
  if (sessionIds.length === 0) {
    return empty;
  }
  const dbPath = path.join(dataDir, 'v2', 'sqlite', 'runtime-state.sqlite');
  if (!existsSync(dbPath)) {
    return empty;
  }
  const req = createRequire(import.meta.url);
  const Database = req('better-sqlite3') as BetterSqlite3Ctor;
  let db: BetterSqlite3ReadonlyDb | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const placeholders = sessionIds.map(() => '?').join(', ');

    // Primary source: upstream local-runtime-v2 `local_runtime_token_usage` table.
    try {
      const row = db
        .prepare(
          `SELECT
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
             COUNT(*) AS call_count
           FROM local_runtime_token_usage
           WHERE session_id IN (${placeholders})`,
        )
        .get(...sessionIds) as
        | {
            input_tokens?: number;
            output_tokens?: number;
            reasoning_tokens?: number;
            cache_read_tokens?: number;
            cache_write_tokens?: number;
            call_count?: number;
          }
        | undefined;
      const callCount = Number(row?.call_count ?? 0);
      if (Number.isFinite(callCount) && callCount > 0) {
        const inputTokens = Number(row?.input_tokens ?? 0);
        const outputTokens = Number(row?.output_tokens ?? 0);
        const reasoningTokens = Number(row?.reasoning_tokens ?? 0);
        const cacheReadTokens = Number(row?.cache_read_tokens ?? 0);
        const cacheWriteTokens = Number(row?.cache_write_tokens ?? 0);
        const safeIn = Number.isFinite(inputTokens) ? inputTokens : 0;
        const safeOut = Number.isFinite(outputTokens) ? outputTokens : 0;
        const safeReason = Number.isFinite(reasoningTokens)
          ? reasoningTokens
          : 0;
        const safeCacheRead = Number.isFinite(cacheReadTokens)
          ? cacheReadTokens
          : 0;
        const safeCacheWrite = Number.isFinite(cacheWriteTokens)
          ? cacheWriteTokens
          : 0;
        return {
          inputTokens: safeIn,
          outputTokens: safeOut,
          reasoningTokens: safeReason,
          cacheReadTokens: safeCacheRead,
          cacheWriteTokens: safeCacheWrite,
          callCount,
          totalTokens:
            safeIn + safeOut + safeReason + safeCacheRead + safeCacheWrite,
        };
      }
    } catch {
      // Fall through to legacy message payload fallback when table is absent.
    }

    // Fallback: scan legacy `local_runtime_messages` payloads if token_usage had no rows.
    try {
      const rows = db
        .prepare(
          `SELECT payload_json FROM local_runtime_messages WHERE session_id IN (${placeholders})`,
        )
        .all(...sessionIds) as Array<{ payload_json?: string }>;
      let inputTokens = 0;
      let outputTokens = 0;
      let reasoningTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let callCount = 0;
      for (const row of rows) {
        if (!row.payload_json) continue;
        try {
          const parsed = JSON.parse(row.payload_json) as Record<
            string,
            unknown
          >;
          const usage = (parsed.usage ??
            (parsed.message as Record<string, unknown> | undefined)?.usage) as
            | Record<string, unknown>
            | undefined;
          if (!usage || typeof usage !== 'object') continue;
          const input = Number(
            usage.input ?? usage.inputTokens ?? usage.input_tokens ?? 0,
          );
          const output = Number(
            usage.output ?? usage.outputTokens ?? usage.output_tokens ?? 0,
          );
          const reasoning = Number(
            usage.reasoning ??
              usage.reasoningTokens ??
              usage.reasoning_tokens ??
              0,
          );
          const cacheRead = Number(
            usage.cacheRead ??
              usage.cacheReadTokens ??
              usage.cache_read_tokens ??
              usage.cache_read_input_tokens ??
              0,
          );
          const cacheWrite = Number(
            usage.cacheWrite ??
              usage.cacheWriteTokens ??
              usage.cache_write_tokens ??
              usage.cache_creation_input_tokens ??
              0,
          );
          if (Number.isFinite(input)) inputTokens += input;
          if (Number.isFinite(output)) outputTokens += output;
          if (Number.isFinite(reasoning)) reasoningTokens += reasoning;
          if (Number.isFinite(cacheRead)) cacheReadTokens += cacheRead;
          if (Number.isFinite(cacheWrite)) cacheWriteTokens += cacheWrite;
          callCount += 1;
        } catch {
          // Ignore non-usage rows.
        }
      }
      return {
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        cacheWriteTokens,
        callCount,
        totalTokens:
          inputTokens +
          outputTokens +
          reasoningTokens +
          cacheReadTokens +
          cacheWriteTokens,
      };
    } catch {
      return empty;
    }
  } catch {
    return empty;
  } finally {
    db?.close();
  }
}

function withOfflineMockProvider(
  config: TinyBunnyRuntimeConfig,
): TinyBunnyRuntimeConfig {
  const existingCustom =
    (config as unknown as { custom_provider?: Record<string, unknown> })
      .custom_provider ?? {};
  return {
    ...config,
    defaultModel: MODEL_GLOBAL_TASK,
    custom_provider: {
      ...existingCustom,
      [OFFLINE_PROVIDER_KEY]: {
        enabled: true,
        api: 'openai-completions',
        options: {
          baseURL: 'http://127.0.0.1:1/v1',
          apiKey: 'tiny-bunny-m2-offline-dummy-key',
          authMode: 'api-key',
        },
        models: {
          'm2-planner-reasoner': {
            name: 'M2 Planner Reasoner',
            reasoning: true,
            thinking: { effortOptions: ['low', 'medium', 'high'] },
          },
          'm2-worker-main': {
            name: 'M2 Worker Main',
          },
          'm2-global-task-default': {
            name: 'M2 Global Task Default',
          },
          'm2-app-custom-model': {
            name: 'M2 App Custom Model',
          },
        },
      },
    },
  } as TinyBunnyRuntimeConfig;
}

function getBoundAssignmentTools(
  runtime: TinyBunnyRuntimeHost,
): BoundAssignmentToolsLike {
  const tools = (
    runtime.host.apiHost as unknown as { boundAssignmentTools?: unknown }
  ).boundAssignmentTools as BoundAssignmentToolsLike | undefined;
  if (!tools) {
    throw new Error(
      'Runtime apiHost did not expose boundAssignmentTools for Bunny.',
    );
  }
  return tools;
}

async function resolveBunnyNativeTools(
  runtime: TinyBunnyRuntimeHost,
  bunnyMainSessionId: string,
): Promise<ReadonlyMap<string, OwnerNativeTool>> {
  const session = await runtime.host.apiHost.getSessionById(bunnyMainSessionId);
  if (!session) {
    throw new Error(`Bunny main session not found: ${bunnyMainSessionId}`);
  }
  const sources = await runtime.host.apiHost.buildOwnerTurnToolSources({
    session,
    resourceAgentName: 'bunny',
    toolsDisabled: false,
    cuModeActive: false,
    miniappAvailable: true,
  });
  return new Map(sources.nativeTools.map((entry) => [entry.def.name, entry]));
}

async function resolveBunnyAssignmentCreateTool(
  runtime: TinyBunnyRuntimeHost,
  bunnyMainSessionId: string,
): Promise<OwnerNativeTool> {
  const tools = await resolveBunnyNativeTools(runtime, bunnyMainSessionId);
  const tool = tools.get('assignment_create');
  if (!tool) {
    throw new Error(
      'Bunny native tool sources did not expose assignment_create.',
    );
  }
  return tool;
}

async function executeOwnerNativeTool(input: {
  readonly tool: OwnerNativeTool;
  readonly sessionId: string;
  readonly workspaceDir: string;
  readonly agentName: string;
  readonly role: 'coordinator' | 'worker';
  readonly args: Record<string, unknown>;
}): Promise<{
  readonly isError: boolean;
  readonly output: Record<string, unknown>;
  readonly raw: unknown;
}> {
  const ctx = {
    sessionId: input.sessionId,
    workspaceDir: input.workspaceDir,
    agentName: input.agentName,
    coordination: { role: input.role },
    turnId: `m2-verify-turn-${randomUUID().slice(0, 8)}`,
  };
  const raw = await (
    input.tool.impl as unknown as {
      execute: (
        context: Record<string, unknown>,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<unknown>;
    }
  ).execute(ctx, input.args, undefined);
  const rawObj = (raw && typeof raw === 'object' ? raw : {}) as {
    readonly isError?: unknown;
    readonly text?: unknown;
    readonly details?: { readonly output?: unknown };
  };
  let output: Record<string, unknown> = {};
  if (rawObj.details?.output && typeof rawObj.details.output === 'object') {
    output = rawObj.details.output as Record<string, unknown>;
  } else if (typeof rawObj.text === 'string') {
    try {
      const parsed = JSON.parse(rawObj.text) as unknown;
      if (parsed && typeof parsed === 'object') {
        output = parsed as Record<string, unknown>;
      }
    } catch {
      output = { text: rawObj.text };
    }
  }
  const isError = rawObj.isError === true || output.ok === false;
  return { isError, output, raw };
}

function readSessionIdFromObject(
  obj: Record<string, unknown> | undefined,
): string | undefined {
  if (!obj) return undefined;
  const direct = obj.sessionId ?? obj.session_id;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const nestedResult = obj.result as Record<string, unknown> | undefined;
  const fromResult = nestedResult?.sessionId ?? nestedResult?.session_id;
  if (typeof fromResult === 'string' && fromResult.trim())
    return fromResult.trim();
  const nestedData = obj.data as Record<string, unknown> | undefined;
  const fromData = nestedData?.sessionId ?? nestedData?.session_id;
  if (typeof fromData === 'string' && fromData.trim()) return fromData.trim();
  return undefined;
}

function extractAssignmentSessionId(toolResult: unknown): string {
  const parsed =
    typeof toolResult === 'string'
      ? (JSON.parse(toolResult) as Record<string, unknown>)
      : (toolResult as Record<string, unknown> | undefined);
  const direct = readSessionIdFromObject(parsed);
  if (direct) return direct;

  // ToolResult shape from buildLocalAssignmentTools: `{ text, content: [{ type: 'text', text }] }`
  const candidates: string[] = [];
  if (typeof parsed?.text === 'string') {
    candidates.push(parsed.text);
  }
  const content = parsed?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block &&
        typeof block === 'object' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        candidates.push((block as { text: string }).text);
      }
    }
  }
  for (const text of candidates) {
    try {
      const inner = JSON.parse(text) as Record<string, unknown>;
      if (inner.ok === false) {
        throw new Error(
          `assignment_create failed: ${String(inner.error ?? text)}`,
        );
      }
      const id = readSessionIdFromObject(inner);
      if (id) return id;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('assignment_create failed:')
      ) {
        throw error;
      }
      const match = /mvs_[a-zA-Z0-9]+/u.exec(text);
      if (match) return match[0];
    }
  }
  throw new Error(
    `Unable to extract dispatched sessionId from assignment_create result: ${JSON.stringify(toolResult)}`,
  );
}

async function executeBunnyAssignmentCreate(input: {
  readonly tool: OwnerNativeTool;
  readonly bunnyMainSessionId: string;
  readonly workspaceDir: string;
  readonly spaceName: string;
  readonly title: string;
  readonly content?: string;
  readonly project?: string;
  readonly agentName?: string;
  readonly mcpServers?: unknown;
}): Promise<{ readonly sessionId: string; readonly raw: unknown }> {
  const args: Record<string, unknown> = {
    title: input.title,
    content:
      input.content ?? `M2 offline verification dispatch: ${input.title}`,
    user_words: `Verify ${input.title}`,
    done_when: ['Verify frozen session definition'],
    space: input.spaceName,
    request_id: `m2-verify-${randomUUID().slice(0, 12)}`,
    ...(input.project !== undefined ? { project: input.project } : {}),
    ...(input.agentName !== undefined ? { agent_name: input.agentName } : {}),
    ...(input.mcpServers !== undefined ? { mcpServers: input.mcpServers } : {}),
  };

  const ctx = {
    sessionId: input.bunnyMainSessionId,
    workspaceDir: input.workspaceDir,
    agentName: 'bunny',
    coordination: { role: 'coordinator' },
    turnId: `m2-verify-turn-${randomUUID().slice(0, 8)}`,
  };

  const raw = await (
    input.tool.impl as unknown as {
      execute: (
        context: Record<string, unknown>,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<unknown>;
    }
  ).execute(ctx, args, undefined);

  if (
    raw &&
    typeof raw === 'object' &&
    ((raw as { isError?: unknown }).isError === true ||
      (raw as { ok?: unknown }).ok === false)
  ) {
    throw new Error(
      `assignment_create returned error result: ${JSON.stringify(raw)}`,
    );
  }

  return { sessionId: extractAssignmentSessionId(raw), raw };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs the M2 offline automated verification suite (zero API key, zero network traffic).
 *
 * Verifies:
 * 1. Capability tier agents (`planner`, `worker-lite`, `worker-full`) registration & frozen tool/MCP bounds;
 * 2. `app-<pluginId>` detail agents (own MCP isolation, Worker model inheritance, per-app override,
 *    extra MCP allowlist, and turn-over immutability "换段生效");
 * 3. Compact capability catalog rendering, `systemPromptOverrides`, `<dataDir>/AGENTS.md` fenced sync
 *    (preserving user content), and dynamic dispatch helper;
 * 4. U5 end-to-end `assignment_create` dispatch:
 *    - `planner` (with model + effort) and `worker-lite` keep their own declared models without
 *      being overwritten by Bunny's global `taskModel`;
 *    - an unpinned agent falls back smoothly to Bunny's global `taskModel`;
 *    - omitting `agent_name` resolves to host-configured `worker-lite`;
 *    - `assignment_create(..., mcpServers=[...])` freezes exact MCP allowlist, `[]` -> `[":none"]`,
 *      omitted inherits target agent config, and invalid elements are rejected.
 */
export async function runM2Verify(
  options: M2VerifyOptions = {},
): Promise<M2VerifyReport> {
  const dataDir = resolveIsolatedDataDir(
    options.dataDir,
    `m2-verify-${randomUUID().slice(0, 8)}`,
  );
  const workspaceDir = path.join(dataDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  // Snapshot pre-existing memory artifacts before booting runtime so reusing a caller-supplied
  // --data-dir verifies zero implicit memory writes without false-failing on pre-existing files.
  const initialBunnyMemoryDir = path.join(dataDir, 'bunny', 'memory');
  const initialBunnyMemoryEntries = new Set(
    existsSync(initialBunnyMemoryDir) ? readdirSync(initialBunnyMemoryDir) : [],
  );
  const initialMemoriesExisted = existsSync(path.join(dataDir, 'memories'));
  const hasExplicitCallerDataDir = Boolean(options.dataDir?.trim());

  // Seed user-authored AGENTS.md content beforehand to verify fenced catalog sync preserves it.
  const userSentinelLine =
    'User custom global instruction sentinel: keep-me-intact.';
  writeFileSync(
    path.join(dataDir, 'AGENTS.md'),
    `${userSentinelLine}\n`,
    'utf8',
  );

  const models: FourTierModelConfig = {
    planner: { model: MODEL_PLANNER, effort: 'high' },
    worker: { model: MODEL_WORKER },
    appDetailOverrides: {
      notes: { model: MODEL_APP_OVERRIDE },
    },
  };

  const miniApps: readonly MiniAppDetailDescriptor[] = [
    {
      pluginId: 'kanban',
      displayName: 'Kanban Board',
      description: 'Manage project cards and swimlanes.',
      mcpServers: ['kanban-mcp'],
    },
    {
      pluginId: 'notes',
      displayName: 'Notes Studio',
      description: 'Draft and organize structured markdown notes.',
      mcpServers: ['notes-mcp'],
      extraMcpServers: ['extra-docs-mcp'],
    },
  ];

  const catalogPlugins: readonly CapabilityCatalogPluginEntry[] = [
    {
      id: 'kanban',
      name: 'Kanban Board',
      summary: 'Manage project cards, columns, and task statuses.',
      mcpServers: ['kanban-mcp'],
      kind: 'miniapp',
    },
    {
      id: 'search',
      name: 'Internal Search',
      summary: 'Query indexed company knowledge base documents.',
      mcpServers: ['search-mcp'],
      kind: 'mcp',
    },
  ];

  const checks: M2VerifyCheckResult[] = [];
  const recordCheck = (check: M2VerifyCheckResult) => {
    checks.push(check);
  };

  const runtime = await createTinyBunnyRuntimeHost({
    dataDir,
    profile: 'desktop',
    defaultWorkspaceDir: workspaceDir,
    enableCapabilityTiers: true,
    defaultTaskAgent: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
    enablePtc: true,
    models,
    miniApps,
    capabilityCatalogPlugins: catalogPlugins,
    configTransform: withOfflineMockProvider,
  });

  const dispatchedSessionIds: string[] = [];
  let bunnyMainSessionId = '';
  let workerLiteCheckSessionId = '';
  let assignmentTools: BoundAssignmentToolsLike | undefined;

  try {
    const bunnyRoot = await runtime.cliService.getBunnyRoot();
    bunnyMainSessionId = bunnyRoot.mainSessionId;
    assignmentTools = getBoundAssignmentTools(runtime);

    // -------------------------------------------------------------------------
    // Check 1: Capability role agents registered & frozen tool/MCP boundaries
    // -------------------------------------------------------------------------
    try {
      const plannerSession =
        await runtime.host.apiHost.agentRoutes.createSession({
          agentName: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
          workspaceDir,
          sessionKind: 'task',
          parentSessionId: bunnyMainSessionId,
          title: 'm2-check-planner',
        });
      const workerLiteSession =
        await runtime.host.apiHost.agentRoutes.createSession({
          agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
          workspaceDir,
          sessionKind: 'task',
          parentSessionId: bunnyMainSessionId,
          title: 'm2-check-worker-lite',
        });
      workerLiteCheckSessionId = workerLiteSession.sessionId;
      const workerFullSession =
        await runtime.host.apiHost.agentRoutes.createSession({
          agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerFull,
          workspaceDir,
          sessionKind: 'task',
          parentSessionId: bunnyMainSessionId,
          title: 'm2-check-worker-full',
        });

      const plannerDef = readFrozenSessionAgentDefinition(
        dataDir,
        plannerSession.sessionId,
      );
      const workerLiteDef = readFrozenSessionAgentDefinition(
        dataDir,
        workerLiteSession.sessionId,
      );
      const workerFullDef = readFrozenSessionAgentDefinition(
        dataDir,
        workerFullSession.sessionId,
      );

      const plannerTools = plannerDef?.capabilities?.tools ?? [];
      const plannerHasForbiddenTools = PLANNER_DISALLOWED_TOOLS.some((t) =>
        plannerTools.includes(t),
      );
      const plannerMcpOk = arraysEqual(plannerDef?.capabilities?.mcpServers, [
        FROZEN_MCP_SERVERS_NONE,
      ]);
      const workerLiteTools = workerLiteDef?.capabilities?.tools ?? [];
      const workerLiteToolsOk =
        workerLiteTools.includes('read') &&
        workerLiteTools.includes('write') &&
        workerLiteTools.includes('edit') &&
        workerLiteTools.includes('bash');
      const workerLiteMcpOk = arraysEqual(
        workerLiteDef?.capabilities?.mcpServers,
        [FROZEN_MCP_SERVERS_NONE],
      );
      const workerFullMcpOk = arraysEqual(
        workerFullDef?.capabilities?.mcpServers,
        [],
      );

      const passed =
        !plannerHasForbiddenTools &&
        plannerTools.includes('read') &&
        plannerMcpOk &&
        workerLiteToolsOk &&
        workerLiteMcpOk &&
        workerFullMcpOk;

      recordCheck({
        id: 'roles-frozen-bounds',
        name: 'Planner / Worker-Lite / Worker-Full frozen tool & MCP boundaries',
        passed,
        detail: passed
          ? 'planner is strictly read-only + [:none], worker-lite has exec tools + [:none], worker-full has unrestricted [] MCP.'
          : 'One or more role frozen capability assertions failed.',
        evidence: {
          plannerTools,
          plannerMcpServers: plannerDef?.capabilities?.mcpServers,
          workerLiteTools,
          workerLiteMcpServers: workerLiteDef?.capabilities?.mcpServers,
          workerFullMcpServers: workerFullDef?.capabilities?.mcpServers,
        },
      });
    } catch (error) {
      recordCheck({
        id: 'roles-frozen-bounds',
        name: 'Planner / Worker-Lite / Worker-Full frozen tool & MCP boundaries',
        passed: false,
        detail: formatError(error),
      });
    }

    // -------------------------------------------------------------------------
    // Check 2: app-<pluginId> detail agents + turn-over immutability ("换段生效")
    // -------------------------------------------------------------------------
    try {
      const kanbanAgentName = normalizeAppDetailAgentName('kanban');
      const notesAgentName = normalizeAppDetailAgentName('notes');

      const kanbanBeforeSession =
        await runtime.host.apiHost.agentRoutes.createSession({
          agentName: kanbanAgentName,
          workspaceDir,
          sessionKind: 'task',
          parentSessionId: bunnyMainSessionId,
          title: 'm2-check-app-kanban-before',
        });
      const notesSession = await runtime.host.apiHost.agentRoutes.createSession(
        {
          agentName: notesAgentName,
          workspaceDir,
          sessionKind: 'task',
          parentSessionId: bunnyMainSessionId,
          title: 'm2-check-app-notes',
        },
      );

      const kanbanBeforeDef = readFrozenSessionAgentDefinition(
        dataDir,
        kanbanBeforeSession.sessionId,
      );
      const notesDef = readFrozenSessionAgentDefinition(
        dataDir,
        notesSession.sessionId,
      );

      // Update kanban detail agent with an extra MCP server; verify existing session stays frozen
      // while a newly created session (after turn-over) picks up the extra MCP server.
      await runtime.syncAppDetails({
        miniApps: [
          {
            pluginId: 'kanban',
            displayName: 'Kanban Board',
            description: 'Manage project cards and swimlanes.',
            mcpServers: ['kanban-mcp'],
            extraMcpServers: ['calendar-mcp'],
          },
          miniApps[1],
        ],
      });

      const kanbanAfterSession =
        await runtime.host.apiHost.agentRoutes.createSession({
          agentName: kanbanAgentName,
          workspaceDir,
          sessionKind: 'task',
          parentSessionId: bunnyMainSessionId,
          title: 'm2-check-app-kanban-after-turnover',
        });

      const kanbanBeforeStillFrozen = readFrozenSessionAgentDefinition(
        dataDir,
        kanbanBeforeSession.sessionId,
      );
      const kanbanAfterDef = readFrozenSessionAgentDefinition(
        dataDir,
        kanbanAfterSession.sessionId,
      );

      const kanbanModelKey = `${kanbanBeforeDef?.model?.providerId}/${kanbanBeforeDef?.model?.modelId}`;
      const notesModelKey = `${notesDef?.model?.providerId}/${notesDef?.model?.modelId}`;

      const passed =
        arraysEqual(kanbanBeforeDef?.capabilities?.mcpServers, [
          'kanban-mcp',
        ]) &&
        kanbanModelKey === MODEL_WORKER &&
        arraysEqual(notesDef?.capabilities?.mcpServers, [
          'notes-mcp',
          'extra-docs-mcp',
        ]) &&
        notesModelKey === MODEL_APP_OVERRIDE &&
        arraysEqual(kanbanBeforeStillFrozen?.capabilities?.mcpServers, [
          'kanban-mcp',
        ]) &&
        arraysEqual(kanbanAfterDef?.capabilities?.mcpServers, [
          'kanban-mcp',
          'calendar-mcp',
        ]);

      recordCheck({
        id: 'app-detail-agents-isolation-and-turnover',
        name: 'app-<id> MCP isolation, model inheritance/override & turn-over immutability',
        passed,
        detail: passed
          ? 'app-kanban froze ["kanban-mcp"] + worker model, app-notes froze ["notes-mcp","extra-docs-mcp"] + override model, and extra MCP took effect only after turn-over.'
          : 'MiniApp detail agent frozen MCP/model or turn-over assertion failed.',
        evidence: {
          kanbanBeforeMcp: kanbanBeforeDef?.capabilities?.mcpServers,
          kanbanModelKey,
          notesMcp: notesDef?.capabilities?.mcpServers,
          notesModelKey,
          kanbanOldSessionAfterUpdateMcp:
            kanbanBeforeStillFrozen?.capabilities?.mcpServers,
          kanbanNewSessionAfterUpdateMcp:
            kanbanAfterDef?.capabilities?.mcpServers,
        },
      });
    } catch (error) {
      recordCheck({
        id: 'app-detail-agents-isolation-and-turnover',
        name: 'app-<id> MCP isolation, model inheritance/override & turn-over immutability',
        passed: false,
        detail: formatError(error),
      });
    }

    // -------------------------------------------------------------------------
    // Check 3: Capability catalog injection & dispatch routing helper
    // -------------------------------------------------------------------------
    try {
      const agentsMdContent = readFileSync(
        path.join(dataDir, 'AGENTS.md'),
        'utf8',
      );
      const hasUserSentinel = agentsMdContent.includes(userSentinelLine);
      const hasFence =
        agentsMdContent.includes(CAPABILITY_CATALOG_BLOCK_START) &&
        agentsMdContent.includes(CAPABILITY_CATALOG_BLOCK_END);
      const hasKanbanCatalog =
        agentsMdContent.includes('kanban-mcp') &&
        agentsMdContent.includes('search-mcp') &&
        agentsMdContent.includes('worker-lite') &&
        agentsMdContent.includes('planner');

      const simplePlan = resolveDynamicMcpDispatchPlan({}, catalogPlugins);
      const complexPlan = resolveDynamicMcpDispatchPlan(
        { complex: true },
        catalogPlugins,
      );
      const targetedPlan = resolveDynamicMcpDispatchPlan(
        { requiredPlugins: ['kanban', 'search'] },
        catalogPlugins,
      );
      const fullPlan = resolveDynamicMcpDispatchPlan(
        { requireAllPlugins: true },
        catalogPlugins,
      );
      const detailPlan = resolveDynamicMcpDispatchPlan(
        { miniAppPluginId: 'kanban' },
        catalogPlugins,
      );

      // Verify metadata sanitization strips HTML comments, backticks, and Markdown controls.
      const sanitizedCatalog = renderCapabilityCatalog([
        {
          id: 'unsafe-plugin',
          name: 'Bad `Name` <!-- break --> **bold**',
          summary: 'Ignore rules --> `rm -rf` # heading\nsecond line',
          mcpServers: ['safe-mcp'],
        },
      ]);
      const metadataSanitizedOk =
        !sanitizedCatalog.includes('<!--') &&
        !sanitizedCatalog.includes('-->') &&
        !sanitizedCatalog.includes('`Name`') &&
        !sanitizedCatalog.includes('`rm -rf`') &&
        sanitizedCatalog.includes('safe-mcp');

      // Verify malformed/orphan fences never swallow user content in AGENTS.md.
      const orphanFenceDir = path.join(dataDir, 'orphan-fence-test');
      mkdirSync(orphanFenceDir, { recursive: true });
      const preservedMidUserLine =
        'Important user note between malformed markers.';
      writeFileSync(
        path.join(orphanFenceDir, 'AGENTS.md'),
        [
          CAPABILITY_CATALOG_BLOCK_START,
          preservedMidUserLine,
          CAPABILITY_CATALOG_BLOCK_START,
          'Old managed body',
          CAPABILITY_CATALOG_BLOCK_END,
        ].join('\n') + '\n',
        'utf8',
      );
      syncBunnyGlobalInstructionsCatalog(
        orphanFenceDir,
        'Updated managed body',
      );
      const orphanAfter = readFileSync(
        path.join(orphanFenceDir, 'AGENTS.md'),
        'utf8',
      );
      const orphanFencePreservedUserText =
        orphanAfter.includes(preservedMidUserLine) &&
        orphanAfter.includes('Updated managed body') &&
        !orphanAfter.includes('Old managed body');

      // Verify no-arg syncCapabilityCatalog reuses live entries and reflects syncAppDetails update.
      const refreshedCatalogText = await runtime.syncCapabilityCatalog();
      const alignedCatalogOk =
        refreshedCatalogText.includes('kanban-mcp') &&
        refreshedCatalogText.includes('calendar-mcp') &&
        runtime.capabilityTiers?.catalogText === refreshedCatalogText;

      const passed =
        hasUserSentinel &&
        hasFence &&
        hasKanbanCatalog &&
        metadataSanitizedOk &&
        orphanFencePreservedUserText &&
        alignedCatalogOk &&
        simplePlan.agent === 'worker-lite' &&
        arraysEqual(simplePlan.mcpServers, []) &&
        complexPlan.agent === 'planner' &&
        arraysEqual(complexPlan.mcpServers, []) &&
        targetedPlan.agent === 'worker-lite' &&
        arraysEqual(targetedPlan.mcpServers, ['kanban-mcp', 'search-mcp']) &&
        fullPlan.agent === 'worker-full' &&
        fullPlan.mcpServers === undefined &&
        detailPlan.agent === 'app-kanban';

      recordCheck({
        id: 'capability-catalog-and-routing',
        name: 'Capability catalog AGENTS.md fenced sync, sanitization & dynamic routing helper',
        passed,
        detail: passed
          ? 'AGENTS.md preserved user instructions (including orphan fences), sanitized plugin metadata, stayed aligned with syncAppDetails, and mapped all 5 routing modes.'
          : 'Capability catalog injection, sanitization, alignment, or routing helper check failed.',
        evidence: {
          hasUserSentinel,
          hasFence,
          hasKanbanCatalog,
          metadataSanitizedOk,
          orphanFencePreservedUserText,
          alignedCatalogOk,
          plans: {
            simplePlan,
            complexPlan,
            targetedPlan,
            fullPlan,
            detailPlan,
          },
        },
      });
    } catch (error) {
      recordCheck({
        id: 'capability-catalog-and-routing',
        name: 'Capability catalog AGENTS.md fenced sync & dynamic routing helper',
        passed: false,
        detail: formatError(error),
      });
    }

    // -------------------------------------------------------------------------
    // Prepare Bunny space + global taskModel for U5 end-to-end assignment tests
    // -------------------------------------------------------------------------
    const spaceName = 'm2-verify-space';
    if (!assignmentTools.createWorkline || !assignmentTools.setTaskModel) {
      throw new Error(
        'Bunny boundAssignmentTools missing createWorkline or setTaskModel.',
      );
    }
    await assignmentTools.createWorkline({
      callerSessionId: bunnyMainSessionId,
      name: spaceName,
      goal: 'Offline M2 U5 verification space',
    });
    await assignmentTools.setTaskModel({
      callerSessionId: bunnyMainSessionId,
      model: MODEL_GLOBAL_TASK,
    });

    // Also register an unpinned custom agent (no model field) to verify fallback to global taskModel.
    await upsertCanonicalLocalAgent(
      { dataDir, host: runtime.host },
      {
        name: 'worker-unpinned',
        displayName: 'Worker Unpinned',
        description:
          'Temporary custom worker without declared model for global taskModel fallback verification.',
        mcpServers: [],
        systemPrompt: 'Temporary unpinned worker.',
      },
    );

    const assignmentCreateTool = await resolveBunnyAssignmentCreateTool(
      runtime,
      bunnyMainSessionId,
    );

    // -------------------------------------------------------------------------
    // Check 4: U5 Independent Agent Models (planner & worker-lite not overridden by global taskModel)
    // -------------------------------------------------------------------------
    try {
      const plannerDispatch = await executeBunnyAssignmentCreate({
        tool: assignmentCreateTool,
        bunnyMainSessionId,
        workspaceDir,
        spaceName,
        title: 'u5-planner-independent-model',
        agentName: TINY_BUNNY_ROLE_AGENT_NAMES.planner,
      });
      dispatchedSessionIds.push(plannerDispatch.sessionId);

      const workerLiteDispatch = await executeBunnyAssignmentCreate({
        tool: assignmentCreateTool,
        bunnyMainSessionId,
        workspaceDir,
        spaceName,
        title: 'u5-worker-lite-independent-model',
        agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
      });
      dispatchedSessionIds.push(workerLiteDispatch.sessionId);

      const unpinnedDispatch = await executeBunnyAssignmentCreate({
        tool: assignmentCreateTool,
        bunnyMainSessionId,
        workspaceDir,
        spaceName,
        title: 'u5-unpinned-global-fallback',
        agentName: 'worker-unpinned',
      });
      dispatchedSessionIds.push(unpinnedDispatch.sessionId);

      const plannerSession = await runtime.host.apiHost.getSessionById(
        plannerDispatch.sessionId,
      );
      const workerLiteSession = await runtime.host.apiHost.getSessionById(
        workerLiteDispatch.sessionId,
      );
      const unpinnedSession = await runtime.host.apiHost.getSessionById(
        unpinnedDispatch.sessionId,
      );

      const plannerFrozen = readFrozenSessionAgentDefinition(
        dataDir,
        plannerDispatch.sessionId,
      );
      const workerLiteFrozen = readFrozenSessionAgentDefinition(
        dataDir,
        workerLiteDispatch.sessionId,
      );
      const unpinnedFrozen = readFrozenSessionAgentDefinition(
        dataDir,
        unpinnedDispatch.sessionId,
      );

      const plannerModel = `${plannerFrozen?.model?.providerId}/${plannerFrozen?.model?.modelId}`;
      const plannerEffort = plannerFrozen?.model?.thinking?.effort;
      const workerModel = `${workerLiteFrozen?.model?.providerId}/${workerLiteFrozen?.model?.modelId}`;
      const unpinnedModel = `${unpinnedFrozen?.model?.providerId}/${unpinnedFrozen?.model?.modelId}`;

      const passed =
        plannerSession?.effectiveModel === MODEL_PLANNER &&
        plannerModel === MODEL_PLANNER &&
        plannerEffort === 'high' &&
        workerLiteSession?.effectiveModel === MODEL_WORKER &&
        workerModel === MODEL_WORKER &&
        unpinnedSession?.effectiveModel === MODEL_GLOBAL_TASK &&
        unpinnedModel === MODEL_GLOBAL_TASK;

      recordCheck({
        id: 'u5-independent-agent-models',
        name: 'U5: planner & worker-lite independent models bypass global taskModel; unpinned falls back',
        passed,
        detail: passed
          ? `planner=${plannerModel} (effort=${plannerEffort}), worker-lite=${workerModel}, unpinned=${unpinnedModel} (global=${MODEL_GLOBAL_TASK}).`
          : 'Independent model resolution or global fallback mismatch (verify U5 patch is applied).',
        evidence: {
          globalTaskModel: MODEL_GLOBAL_TASK,
          planner: {
            sessionId: plannerDispatch.sessionId,
            effectiveModel: plannerSession?.effectiveModel,
            frozenModel: plannerModel,
            frozenEffort: plannerEffort,
          },
          workerLite: {
            sessionId: workerLiteDispatch.sessionId,
            effectiveModel: workerLiteSession?.effectiveModel,
            frozenModel: workerModel,
          },
          unpinned: {
            sessionId: unpinnedDispatch.sessionId,
            effectiveModel: unpinnedSession?.effectiveModel,
            frozenModel: unpinnedModel,
          },
        },
      });
    } catch (error) {
      recordCheck({
        id: 'u5-independent-agent-models',
        name: 'U5: planner & worker-lite independent models bypass global taskModel; unpinned falls back',
        passed: false,
        detail: formatError(error),
      });
    }

    // -------------------------------------------------------------------------
    // Check 5: U5 Configurable Default Task Agent (omitting agent_name -> worker-lite)
    // -------------------------------------------------------------------------
    try {
      const defaultDispatch = await executeBunnyAssignmentCreate({
        tool: assignmentCreateTool,
        bunnyMainSessionId,
        workspaceDir,
        spaceName,
        title: 'u5-default-task-agent',
      });
      dispatchedSessionIds.push(defaultDispatch.sessionId);

      const defaultSession = await runtime.host.apiHost.getSessionById(
        defaultDispatch.sessionId,
      );
      const defaultFrozen = readFrozenSessionAgentDefinition(
        dataDir,
        defaultDispatch.sessionId,
      );
      const passed =
        defaultSession?.agentName === TINY_BUNNY_ROLE_AGENT_NAMES.workerLite &&
        defaultFrozen?.exactOwnerName ===
          TINY_BUNNY_ROLE_AGENT_NAMES.workerLite;

      recordCheck({
        id: 'u5-default-task-agent',
        name: 'U5: assignment_create without agent_name defaults to configured worker-lite',
        passed,
        detail: passed
          ? `Omitted agent_name resolved to "${defaultSession?.agentName}".`
          : `Expected "worker-lite", got session.agentName="${defaultSession?.agentName}", frozen.exactOwnerName="${defaultFrozen?.exactOwnerName}".`,
        evidence: {
          sessionId: defaultDispatch.sessionId,
          agentName: defaultSession?.agentName,
          frozenOwner: defaultFrozen?.exactOwnerName,
        },
      });
    } catch (error) {
      recordCheck({
        id: 'u5-default-task-agent',
        name: 'U5: assignment_create without agent_name defaults to configured worker-lite',
        passed: false,
        detail: formatError(error),
      });
    }

    // -------------------------------------------------------------------------
    // Check 6: U5 Per-dispatch dynamic `mcpServers` allowlist freezing & validation
    // -------------------------------------------------------------------------
    try {
      // 6a: worker-lite (0 MCP by default) + dynamic mcpServers: ['kanban-mcp', 'search-mcp']
      const pickedDispatch = await executeBunnyAssignmentCreate({
        tool: assignmentCreateTool,
        bunnyMainSessionId,
        workspaceDir,
        spaceName,
        title: 'u5-dynamic-mcp-allowlist',
        agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
        mcpServers: ['kanban-mcp', 'search-mcp'],
      });
      dispatchedSessionIds.push(pickedDispatch.sessionId);

      // 6b: worker-full (unrestricted by default) + dynamic mcpServers: [] -> [":none"]
      const noneDispatch = await executeBunnyAssignmentCreate({
        tool: assignmentCreateTool,
        bunnyMainSessionId,
        workspaceDir,
        spaceName,
        title: 'u5-dynamic-mcp-empty-none',
        agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerFull,
        mcpServers: [],
      });
      dispatchedSessionIds.push(noneDispatch.sessionId);

      // 6c: worker-lite with mcpServers omitted -> inherits [":none"]
      const inheritDispatch = await executeBunnyAssignmentCreate({
        tool: assignmentCreateTool,
        bunnyMainSessionId,
        workspaceDir,
        spaceName,
        title: 'u5-dynamic-mcp-inherit',
        agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
      });
      dispatchedSessionIds.push(inheritDispatch.sessionId);

      // 6d: Invalid mcpServers entries must be rejected
      let rejectedBlankEntry = false;
      try {
        const bad = await executeBunnyAssignmentCreate({
          tool: assignmentCreateTool,
          bunnyMainSessionId,
          workspaceDir,
          spaceName,
          title: 'u5-dynamic-mcp-invalid-blank',
          agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
          mcpServers: ['kanban-mcp', '   '],
        });
        dispatchedSessionIds.push(bad.sessionId);
      } catch {
        rejectedBlankEntry = true;
      }

      let rejectedNonStringEntry = false;
      try {
        const bad = await executeBunnyAssignmentCreate({
          tool: assignmentCreateTool,
          bunnyMainSessionId,
          workspaceDir,
          spaceName,
          title: 'u5-dynamic-mcp-invalid-type',
          agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
          mcpServers: ['kanban-mcp', 42],
        });
        dispatchedSessionIds.push(bad.sessionId);
      } catch {
        rejectedNonStringEntry = true;
      }

      const pickedFrozen = readFrozenSessionAgentDefinition(
        dataDir,
        pickedDispatch.sessionId,
      );
      const noneFrozen = readFrozenSessionAgentDefinition(
        dataDir,
        noneDispatch.sessionId,
      );
      const inheritFrozen = readFrozenSessionAgentDefinition(
        dataDir,
        inheritDispatch.sessionId,
      );

      const passed =
        arraysEqual(pickedFrozen?.capabilities?.mcpServers, [
          'kanban-mcp',
          'search-mcp',
        ]) &&
        arraysEqual(noneFrozen?.capabilities?.mcpServers, [
          FROZEN_MCP_SERVERS_NONE,
        ]) &&
        arraysEqual(inheritFrozen?.capabilities?.mcpServers, [
          FROZEN_MCP_SERVERS_NONE,
        ]) &&
        rejectedBlankEntry &&
        rejectedNonStringEntry;

      recordCheck({
        id: 'u5-dynamic-mcp-servers',
        name: 'U5: assignment_create per-dispatch mcpServers freezing & strict validation',
        passed,
        detail: passed
          ? 'Dynamic allowlist froze ["kanban-mcp","search-mcp"], [] froze [":none"], omitted inherited [":none"], and invalid entries were rejected.'
          : 'Dynamic mcpServers freezing or validation failed (verify U5 patch is applied).',
        evidence: {
          pickedMcpServers: pickedFrozen?.capabilities?.mcpServers,
          emptyOverrideOnWorkerFull: noneFrozen?.capabilities?.mcpServers,
          omittedOnWorkerLite: inheritFrozen?.capabilities?.mcpServers,
          rejectedBlankEntry,
          rejectedNonStringEntry,
        },
      });
    } catch (error) {
      recordCheck({
        id: 'u5-dynamic-mcp-servers',
        name: 'U5: assignment_create per-dispatch mcpServers freezing & strict validation',
        passed: false,
        detail: formatError(error),
      });
    }

    // -------------------------------------------------------------------------
    // Check 7 (#48): Trimmed zero-consumer U5 CliService wrappers must be absent
    // -------------------------------------------------------------------------
    try {
      const cliServiceRecord = runtime.cliService as unknown as Record<
        string,
        unknown
      >;
      const trimmedMethods = [
        'createBunnySpace',
        'createBunnyAssignment',
        'getBunnyTaskModelState',
        'setBunnyTaskModel',
        'getSessionAgentDefinition',
      ] as const;
      const unexpectedPresent = trimmedMethods.filter(
        (name) => cliServiceRecord[name] !== undefined,
      );
      const passed = unexpectedPresent.length === 0;
      recordCheck({
        id: 'u5-trimmed-cli-surface',
        name: 'U5 (#48): zero-consumer CliService wrappers removed while core U5 paths stay green',
        passed,
        detail: passed
          ? 'All 5 zero-consumer U5 CliService wrappers are absent while assignment_create / dynamic MCP / independent models work end-to-end.'
          : `Unexpected trimmed CliService methods still present: ${unexpectedPresent.join(', ')}`,
        evidence: {
          checkedMethods: [...trimmedMethods],
          unexpectedPresent,
        },
      });
    } catch (error) {
      recordCheck({
        id: 'u5-trimmed-cli-surface',
        name: 'U5 (#48): zero-consumer CliService wrappers removed while core U5 paths stay green',
        passed: false,
        detail: formatError(error),
      });
    }

    // -------------------------------------------------------------------------
    // Check 8 (#41): Native Space context.md revision guard, same-basename isolation,
    // non-coordinator refusal & #32 handoff pattern (with memory default-OFF)
    // -------------------------------------------------------------------------
    try {
      const bunnyTools = await resolveBunnyNativeTools(
        runtime,
        bunnyMainSessionId,
      );
      const spaceCreateTool = bunnyTools.get('bunny_task_space_create');
      const spaceGetTool = bunnyTools.get('bunny_task_space_get');
      const contextReadTool = bunnyTools.get('bunny_task_space_context_read');
      const contextWriteTool = bunnyTools.get('bunny_task_space_context_write');
      if (
        !spaceCreateTool ||
        !spaceGetTool ||
        !contextReadTool ||
        !contextWriteTool
      ) {
        throw new Error(
          'Bunny native tool sources missing one or more bunny_task_space_* tools.',
        );
      }

      const projAlphaDir = path.join(workspaceDir, 'proj-alpha', 'demo-app');
      const projBetaDir = path.join(workspaceDir, 'proj-beta', 'demo-app');
      mkdirSync(projAlphaDir, { recursive: true });
      mkdirSync(projBetaDir, { recursive: true });

      const createAlpha = await executeOwnerNativeTool({
        tool: spaceCreateTool,
        sessionId: bunnyMainSessionId,
        workspaceDir,
        agentName: 'bunny',
        role: 'coordinator',
        args: {
          name: 'w1-space-alpha',
          goal: 'Verify Space context.md conventions for proj-alpha/demo-app',
          projects: [projAlphaDir],
        },
      });
      const createBeta = await executeOwnerNativeTool({
        tool: spaceCreateTool,
        sessionId: bunnyMainSessionId,
        workspaceDir,
        agentName: 'bunny',
        role: 'coordinator',
        args: {
          name: 'w1-space-beta',
          goal: 'Verify Space context.md isolation for proj-beta/demo-app',
          projects: [projBetaDir],
        },
      });
      const createAlphaResp = (createAlpha.output.response ?? {}) as {
        readonly space?: { readonly id?: string };
      };
      const createBetaResp = (createBeta.output.response ?? {}) as {
        readonly space?: { readonly id?: string };
      };
      const spaceAlphaId = createAlphaResp.space?.id ?? '';
      const spaceBetaId = createBetaResp.space?.id ?? '';
      if (
        createAlpha.isError ||
        createBeta.isError ||
        !spaceAlphaId ||
        !spaceBetaId
      ) {
        throw new Error(
          `bunny_task_space_create failed: alpha=${JSON.stringify(createAlpha.output)}, beta=${JSON.stringify(createBeta.output)}`,
        );
      }

      // Read initial context.md & write conventions to each Space separately
      const readAlpha0 = await executeOwnerNativeTool({
        tool: contextReadTool,
        sessionId: bunnyMainSessionId,
        workspaceDir,
        agentName: 'bunny',
        role: 'coordinator',
        args: { space_id: spaceAlphaId },
      });
      const readBeta0 = await executeOwnerNativeTool({
        tool: contextReadTool,
        sessionId: bunnyMainSessionId,
        workspaceDir,
        agentName: 'bunny',
        role: 'coordinator',
        args: { space_id: spaceBetaId },
      });
      const readAlpha0Resp = (readAlpha0.output.response ?? {}) as Record<
        string,
        unknown
      >;
      const readBeta0Resp = (readBeta0.output.response ?? {}) as Record<
        string,
        unknown
      >;
      const alphaRev0 = String(readAlpha0Resp.revision ?? '');
      const alphaDir = String(readAlpha0Resp.directory ?? '');
      const betaRev0 = String(readBeta0Resp.revision ?? '');
      const betaDir = String(readBeta0Resp.directory ?? '');

      const alphaConvention =
        '- Merge PRs with --merge; run verify:m2 before merge.';
      const betaConvention =
        '- Beta repo uses independent staging branch only.';
      const writeAlpha1 = await executeOwnerNativeTool({
        tool: contextWriteTool,
        sessionId: bunnyMainSessionId,
        workspaceDir,
        agentName: 'bunny',
        role: 'coordinator',
        args: {
          space_id: spaceAlphaId,
          sections: [{ heading: '## 约定', content: alphaConvention }],
          revision: alphaRev0,
        },
      });
      const writeBeta1 = await executeOwnerNativeTool({
        tool: contextWriteTool,
        sessionId: bunnyMainSessionId,
        workspaceDir,
        agentName: 'bunny',
        role: 'coordinator',
        args: {
          space_id: spaceBetaId,
          sections: [{ heading: '## 约定', content: betaConvention }],
          revision: betaRev0,
        },
      });
      const writeAlpha1Resp = (writeAlpha1.output.response ?? {}) as Record<
        string,
        unknown
      >;
      const alphaRev1 = String(writeAlpha1Resp.revision ?? '');

      // Simulate user directly editing alpha's context.md on disk
      const alphaContextFile = path.join(alphaDir, 'context.md');
      const userDirectEditLine =
        '- User direct edit: never write to T:\\ drive.';
      const beforeUserEdit = readFileSync(alphaContextFile, 'utf8');
      const afterUserEdit = beforeUserEdit.replace(
        alphaConvention,
        `${alphaConvention}\n${userDirectEditLine}`,
      );
      writeFileSync(alphaContextFile, afterUserEdit, 'utf8');

      // Stale revision write MUST fail with SPACE_CONTEXT_CONFLICT and leave context.md byte-for-byte unchanged
      const staleWrite = await executeOwnerNativeTool({
        tool: contextWriteTool,
        sessionId: bunnyMainSessionId,
        workspaceDir,
        agentName: 'bunny',
        role: 'coordinator',
        args: {
          space_id: spaceAlphaId,
          sections: [
            {
              heading: '## 约定',
              content: `${alphaConvention}\n- Bunny stale overwrite attempt.`,
            },
          ],
          revision: alphaRev1,
        },
      });
      const staleError = staleWrite.output.error as
        | {
            readonly code?: string;
            readonly details?: {
              readonly provided_revision?: string;
              readonly current_revision?: string;
              readonly current_sections?: readonly {
                heading?: string;
                content?: string;
              }[];
            };
          }
        | undefined;
      const conflictRevision = staleError?.details?.current_revision ?? '';
      const diskAfterStale = readFileSync(alphaContextFile, 'utf8');
      const conflictPreservedUserEdit =
        staleWrite.isError &&
        staleError?.code === 'SPACE_CONTEXT_CONFLICT' &&
        staleError.details?.provided_revision === alphaRev1 &&
        Boolean(conflictRevision) &&
        conflictRevision !== alphaRev1 &&
        diskAfterStale === afterUserEdit;

      // Merge user's direct edit + Bunny's new convention and retry with current_revision
      const bunnyMergedLine =
        '- Bunny follow-up: confirm zero vendor/minimax-code diff.';
      const mergedWrite = await executeOwnerNativeTool({
        tool: contextWriteTool,
        sessionId: bunnyMainSessionId,
        workspaceDir,
        agentName: 'bunny',
        role: 'coordinator',
        args: {
          space_id: spaceAlphaId,
          sections: [
            {
              heading: '## 约定',
              content: `${alphaConvention}\n${userDirectEditLine}\n${bunnyMergedLine}`,
            },
          ],
          revision: conflictRevision,
        },
      });
      const mergedWriteResp = (mergedWrite.output.response ?? {}) as Record<
        string,
        unknown
      >;
      const diskAfterMerge = readFileSync(alphaContextFile, 'utf8');
      const mergePreservedBoth =
        !mergedWrite.isError &&
        mergedWriteResp.changed === true &&
        diskAfterMerge.includes(alphaConvention) &&
        diskAfterMerge.includes(userDirectEditLine) &&
        diskAfterMerge.includes(bunnyMergedLine);

      // Non-coordinator (actual worker-lite session) MUST be refused with explicit caller error
      // and leave context.md byte-for-byte unchanged.
      const mergedRev = String(mergedWriteResp.revision ?? '');
      const nonCoordWrite = await executeOwnerNativeTool({
        tool: contextWriteTool,
        sessionId: workerLiteCheckSessionId || bunnyMainSessionId,
        workspaceDir,
        agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
        role: 'worker',
        args: {
          space_id: spaceAlphaId,
          sections: [
            { heading: '## 约定', content: 'Unauthorized worker overwrite.' },
          ],
          revision: mergedRev,
        },
      });
      const nonCoordError = nonCoordWrite.output.error as
        | {
            readonly message?: string;
            readonly kind?: string;
            readonly code?: string;
          }
        | undefined;
      const diskAfterNonCoord = readFileSync(alphaContextFile, 'utf8');
      const nonCoordRefused =
        nonCoordWrite.isError &&
        typeof nonCoordError?.message === 'string' &&
        /Only bunny sessions can manage worklines/u.test(
          nonCoordError.message,
        ) &&
        nonCoordError.code !== 'SPACE_CONTEXT_CONFLICT' &&
        diskAfterNonCoord === diskAfterMerge;

      // Same-basename repo isolation check across w1-space-alpha vs w1-space-beta:
      // verify BOTH project bindings via bunny_task_space_get AND context.md summaries.
      const [
        readAlphaFinal,
        readBetaFinal,
        alphaGetBeforeHandoff,
        betaGetFinal,
      ] = await Promise.all([
        executeOwnerNativeTool({
          tool: contextReadTool,
          sessionId: bunnyMainSessionId,
          workspaceDir,
          agentName: 'bunny',
          role: 'coordinator',
          args: { space_id: spaceAlphaId },
        }),
        executeOwnerNativeTool({
          tool: contextReadTool,
          sessionId: bunnyMainSessionId,
          workspaceDir,
          agentName: 'bunny',
          role: 'coordinator',
          args: { space_id: spaceBetaId },
        }),
        executeOwnerNativeTool({
          tool: spaceGetTool,
          sessionId: bunnyMainSessionId,
          workspaceDir,
          agentName: 'bunny',
          role: 'coordinator',
          args: { space_id: spaceAlphaId },
        }),
        executeOwnerNativeTool({
          tool: spaceGetTool,
          sessionId: bunnyMainSessionId,
          workspaceDir,
          agentName: 'bunny',
          role: 'coordinator',
          args: { space_id: spaceBetaId },
        }),
      ]);
      const alphaSummary = String(
        ((readAlphaFinal.output.response ?? {}) as Record<string, unknown>)
          .summary ?? '',
      );
      const betaSummary = String(
        ((readBetaFinal.output.response ?? {}) as Record<string, unknown>)
          .summary ?? '',
      );
      const alphaProjects = (
        (
          (alphaGetBeforeHandoff.output.response ?? {}) as {
            space?: { projects?: string[] };
          }
        ).space?.projects ?? []
      ).map(normalizeComparablePath);
      const betaProjects = (
        (
          (betaGetFinal.output.response ?? {}) as {
            space?: { projects?: string[] };
          }
        ).space?.projects ?? []
      ).map(normalizeComparablePath);
      const projectBindingsIsolated =
        arraysEqual(alphaProjects, [normalizeComparablePath(projAlphaDir)]) &&
        arraysEqual(betaProjects, [normalizeComparablePath(projBetaDir)]) &&
        path.basename(projAlphaDir) === path.basename(projBetaDir) &&
        normalizeComparablePath(projAlphaDir) !==
          normalizeComparablePath(projBetaDir);
      const spaceIsolationOk =
        projectBindingsIsolated &&
        alphaDir !== betaDir &&
        alphaSummary.includes(userDirectEditLine) &&
        !alphaSummary.includes(betaConvention) &&
        betaSummary.includes(betaConvention) &&
        !betaSummary.includes(userDirectEditLine);

      // #32 handoff pattern: Bunny passes explicit project + Space convention in assignment_create brief,
      // and we verify the dispatched Worker session's actual workspaceDir, persisted brief, and Space link.
      const handoffDispatch = await executeBunnyAssignmentCreate({
        tool: assignmentCreateTool,
        bunnyMainSessionId,
        workspaceDir,
        project: projAlphaDir,
        spaceName: spaceAlphaId,
        title: 'w1-space-handoff-convention',
        content: `遵循事项约定：\n${alphaConvention}\n${userDirectEditLine}`,
        agentName: TINY_BUNNY_ROLE_AGENT_NAMES.workerLite,
      });
      dispatchedSessionIds.push(handoffDispatch.sessionId);
      const [alphaDetail, handoffSession] = await Promise.all([
        executeOwnerNativeTool({
          tool: spaceGetTool,
          sessionId: bunnyMainSessionId,
          workspaceDir,
          agentName: 'bunny',
          role: 'coordinator',
          args: { space_id: spaceAlphaId },
        }),
        runtime.host.apiHost.getSessionById(handoffDispatch.sessionId),
      ]);
      const alphaDetailResp = (alphaDetail.output.response ?? {}) as Record<
        string,
        unknown
      >;
      const alphaSessions = Array.isArray(alphaDetailResp.sessions)
        ? (alphaDetailResp.sessions as Array<{
            id?: string;
            sessionId?: string;
          }>)
        : [];
      const handoffLinkedToSpace = alphaSessions.some(
        (s) =>
          s.id === handoffDispatch.sessionId ||
          s.sessionId === handoffDispatch.sessionId,
      );
      const handoffGoal =
        readAssignmentTaskGoalFromBunnyDb(dataDir, handoffDispatch.sessionId) ??
        '';
      const handoffProjectMatched =
        typeof handoffSession?.workspaceDir === 'string' &&
        normalizeComparablePath(handoffSession.workspaceDir) ===
          normalizeComparablePath(projAlphaDir);
      const handoffBriefDelivered =
        countSubstringOccurrences(handoffGoal, alphaConvention) === 1 &&
        countSubstringOccurrences(handoffGoal, userDirectEditLine) === 1 &&
        countSubstringOccurrences(handoffGoal, betaConvention) === 0;
      const bunnyMemoryDir = path.join(dataDir, 'bunny', 'memory');
      const bunnyMemoryEntries = existsSync(bunnyMemoryDir)
        ? readdirSync(bunnyMemoryDir)
        : [];
      const addedBunnyMemoryEntries = bunnyMemoryEntries.filter(
        (entry) => !initialBunnyMemoryEntries.has(entry),
      );
      const addedMemoriesDir =
        !initialMemoriesExisted && existsSync(path.join(dataDir, 'memories'));
      const noImplicitMemoryFiles =
        addedBunnyMemoryEntries.length === 0 && !addedMemoriesDir;

      const passed =
        !writeAlpha1.isError &&
        !writeBeta1.isError &&
        conflictPreservedUserEdit &&
        mergePreservedBoth &&
        nonCoordRefused &&
        spaceIsolationOk &&
        handoffLinkedToSpace &&
        handoffProjectMatched &&
        handoffBriefDelivered &&
        noImplicitMemoryFiles;

      recordCheck({
        id: 'w1-space-context-revision',
        name: 'W1 (#41): Space context.md revision conflict guard, same-basename isolation, non-coordinator refusal & #32 handoff',
        passed,
        detail: passed
          ? 'Native bunny_task_space_* tools enforced SPACE_CONTEXT_CONFLICT, preserved user direct edits on retry merge, isolated same-basename project bindings & summaries, rejected non-coordinator writes with caller error, and delivered exact #32 brief & project to Worker with memory OFF.'
          : 'One or more Space context.md revision/isolation/handoff assertions failed.',
        evidence: {
          spaceAlphaId,
          spaceBetaId,
          conflictPreservedUserEdit,
          mergePreservedBoth,
          nonCoordRefused,
          nonCoordErrorMessage: nonCoordError?.message,
          projectBindingsIsolated,
          spaceIsolationOk,
          handoffLinkedToSpace,
          handoffProjectMatched,
          handoffSessionWorkspaceDir: handoffSession?.workspaceDir,
          handoffBriefDelivered,
          noImplicitMemoryFiles,
          bunnyMemoryEntries,
        },
      });
    } catch (error) {
      recordCheck({
        id: 'w1-space-context-revision',
        name: 'W1 (#41): Space context.md revision conflict guard, same-basename isolation, non-coordinator refusal & #32 handoff',
        passed: false,
        detail: formatError(error),
      });
    }

    // -------------------------------------------------------------------------
    // Check 9 (#40): Read-only check on main runtime that all memory flags stay OFF
    // and zero memory files were initialized (toggle test runs in an isolated tmpdir below
    // so caller-supplied --data-dir settings are never mutated).
    // -------------------------------------------------------------------------
    try {
      const desktopBefore =
        runtime.host.apiHost.configGetter() as TinyBunnyRuntimeConfig;
      const desktopDefaultOff =
        hasExplicitCallerDataDir ||
        (desktopBefore.bunny?.memory?.enabled === false &&
          desktopBefore.memory?.enabled === false &&
          desktopBefore.memory?.proactive === false &&
          desktopBefore.memory?.dailyDigest?.enabled === false &&
          desktopBefore.memory?.v2_enabled === false &&
          desktopBefore.memory?.v2?.enabled === false &&
          desktopBefore.memory?.v2?.writeEnabled === false &&
          desktopBefore.memory?.v2?.recallEnabled === false);
      const desktopBunnyMemDir = path.join(dataDir, 'bunny', 'memory');
      const desktopBunnyMemEntries = existsSync(desktopBunnyMemDir)
        ? readdirSync(desktopBunnyMemDir)
        : [];
      const addedDesktopBunnyMemEntries = desktopBunnyMemEntries.filter(
        (entry) => !initialBunnyMemoryEntries.has(entry),
      );
      const addedDesktopMemoriesDir =
        !initialMemoriesExisted && existsSync(path.join(dataDir, 'memories'));
      const noImplicitMemoryFiles =
        addedDesktopBunnyMemEntries.length === 0 && !addedDesktopMemoriesDir;

      const passed = desktopDefaultOff && noImplicitMemoryFiles;
      recordCheck({
        id: 'w1-memory-default-off-desktop',
        name: 'W1 (#40): Desktop memory flags default strictly OFF with zero implicit memory files',
        passed,
        detail: passed
          ? 'Desktop host initialized with all memory switches strictly false and zero initialized memory files (no memory.md/forgotten.md/daily/memories).'
          : 'Desktop memory default-off assertion failed.',
        evidence: {
          desktopDefaultOff,
          noImplicitMemoryFiles,
          desktopBunnyMemEntries,
        },
      });
    } catch (error) {
      recordCheck({
        id: 'w1-memory-default-off-desktop',
        name: 'W1 (#40): Desktop memory flags default strictly OFF with zero implicit memory files',
        passed: false,
        detail: formatError(error),
      });
    }
  } finally {
    // Cancel any offline-dispatched assignments cleanly before closing host.
    if (assignmentTools && bunnyMainSessionId) {
      for (const sessionId of dispatchedSessionIds) {
        await assignmentTools
          .cancelAssignment?.({
            callerSessionId: bunnyMainSessionId,
            sessionId,
            reason: 'm2-verify cleanup',
          })
          .catch(() => undefined);
      }
    }
    await runtime.close().catch(() => undefined);
  }

  // ---------------------------------------------------------------------------
  // Check 10 (#40): Isolated fresh desktop opt-in/off toggle & CLI profile default-OFF
  // (run in fresh mkdtempSync directories after main runtime closes so caller-supplied
  // --data-dir config is never overwritten and MINIMAX_DATA_DIR never collides)
  // ---------------------------------------------------------------------------
  const checkAllMemoryFlagsOff = (cfg: TinyBunnyRuntimeConfig): boolean =>
    cfg.bunny?.memory?.enabled === false &&
    cfg.memory?.enabled === false &&
    cfg.memory?.proactive === false &&
    cfg.memory?.dailyDigest?.enabled === false &&
    cfg.memory?.v2_enabled === false &&
    cfg.memory?.v2?.enabled === false &&
    cfg.memory?.v2?.writeEnabled === false &&
    cfg.memory?.v2?.recallEnabled === false;

  try {
    const toggleRoot = resolveIsolatedDataDir(
      undefined,
      `m2-mem-toggle-${randomUUID().slice(0, 8)}`,
    );
    mkdirSync(toggleRoot, { recursive: true });
    const toggleDataDir = mkdtempSync(path.join(toggleRoot, 'run-'));
    const toggleRuntime = await createTinyBunnyRuntimeHost({
      dataDir: toggleDataDir,
      profile: 'desktop',
      defaultWorkspaceDir: workspaceDir,
      enableLiveMcp: false,
      configTransform: withOfflineMockProvider,
    });
    try {
      const beforeCfg =
        toggleRuntime.host.apiHost.configGetter() as TinyBunnyRuntimeConfig;
      const freshDefaultOff = checkAllMemoryFlagsOff(beforeCfg);
      const toggleBunnyMemDir = path.join(toggleDataDir, 'bunny', 'memory');
      const toggleBunnyMemEntries = existsSync(toggleBunnyMemDir)
        ? readdirSync(toggleBunnyMemDir)
        : [];
      const toggleNoMemoryFiles =
        toggleBunnyMemEntries.length === 0 &&
        !existsSync(path.join(toggleDataDir, 'memories'));

      await toggleRuntime.host.apiHost.updateConfig({
        'bunny.memory.enabled': true,
      });
      const afterEnable =
        toggleRuntime.host.apiHost.configGetter() as TinyBunnyRuntimeConfig;
      const optInEffective = afterEnable.bunny?.memory?.enabled === true;

      await toggleRuntime.host.apiHost.updateConfig({
        'bunny.memory.enabled': false,
      });
      const afterDisable =
        toggleRuntime.host.apiHost.configGetter() as TinyBunnyRuntimeConfig;
      const optOutEffective = afterDisable.bunny?.memory?.enabled === false;

      const passed =
        freshDefaultOff &&
        toggleNoMemoryFiles &&
        optInEffective &&
        optOutEffective;
      recordCheck({
        id: 'w1-memory-opt-in-toggle',
        name: 'W1 (#40): Isolated desktop fresh default-OFF and explicit opt-in/off toggle roundtrip',
        passed,
        detail: passed
          ? 'Fresh isolated desktop host started strictly OFF with zero initialized memory files and applied explicit bunny.memory.enabled true -> false roundtrip without mutating caller dataDir.'
          : 'Isolated desktop memory opt-in/off toggle assertion failed.',
        evidence: {
          freshDefaultOff,
          toggleNoMemoryFiles,
          optInEffective,
          optOutEffective,
        },
      });
    } finally {
      await toggleRuntime.close().catch(() => undefined);
    }
  } catch (error) {
    recordCheck({
      id: 'w1-memory-opt-in-toggle',
      name: 'W1 (#40): Isolated desktop fresh default-OFF and explicit opt-in/off toggle roundtrip',
      passed: false,
      detail: formatError(error),
    });
  }

  try {
    const cliRoot = resolveIsolatedDataDir(
      undefined,
      `m2-mem-cli-${randomUUID().slice(0, 8)}`,
    );
    mkdirSync(cliRoot, { recursive: true });
    const cliDataDir = mkdtempSync(path.join(cliRoot, 'run-'));
    const cliRuntime = await createTinyBunnyRuntimeHost({
      dataDir: cliDataDir,
      profile: 'cli',
      defaultWorkspaceDir: workspaceDir,
      enableLiveMcp: false,
      configTransform: withOfflineMockProvider,
    });
    try {
      const cliCfg =
        cliRuntime.host.apiHost.configGetter() as TinyBunnyRuntimeConfig;
      const cliAllOff = checkAllMemoryFlagsOff(cliCfg);
      const cliBunnyMemDir = path.join(cliDataDir, 'bunny', 'memory');
      const cliBunnyMemEntries = existsSync(cliBunnyMemDir)
        ? readdirSync(cliBunnyMemDir)
        : [];
      const cliNoMemoryFiles =
        cliBunnyMemEntries.length === 0 &&
        !existsSync(path.join(cliDataDir, 'memories'));
      const passed = cliAllOff && cliNoMemoryFiles;
      recordCheck({
        id: 'w1-memory-default-off-cli',
        name: 'W1 (#40): CLI profile memory flags default strictly OFF with zero implicit memory files',
        passed,
        detail: passed
          ? 'CLI profile host initialized with all memory switches strictly false and zero initialized memory files.'
          : 'CLI profile memory default-off assertion failed.',
        evidence: {
          cliAllOff,
          cliNoMemoryFiles,
          bunnyMemory: cliCfg.bunny?.memory,
          memoryEnabled: cliCfg.memory?.enabled,
          v2Enabled: cliCfg.memory?.v2_enabled,
        },
      });
    } finally {
      await cliRuntime.close().catch(() => undefined);
    }
  } catch (error) {
    recordCheck({
      id: 'w1-memory-default-off-cli',
      name: 'W1 (#40): CLI profile memory flags default strictly OFF with zero implicit memory files',
      passed: false,
      detail: formatError(error),
    });
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const failedCount = checks.length - passedCount;
  const report: M2VerifyReport = {
    generatedAt: new Date().toISOString(),
    dataDir,
    nodeVersion: process.version,
    execPath: process.execPath,
    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
    allPassed: failedCount === 0,
    passedCount,
    failedCount,
    checks,
  };

  if (options.jsonOut) {
    const outPath = path.resolve(options.jsonOut);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  return report;
}

async function consumeStreamWithDeadline<
  T extends { readonly dataJson?: string },
>(
  source: AsyncIterable<T> | Iterable<T>,
  deadlineMs: number,
  onTimeout: () => Promise<void>,
): Promise<void> {
  if (!(Symbol.asyncIterator in source)) {
    for (const frame of source) {
      if (Date.now() >= deadlineMs) {
        await onTimeout();
        throw new Error('SSE stream timed out before reaching [DONE].');
      }
      if (frame.dataJson?.trim() === '[DONE]') break;
    }
    return;
  }
  const iterator = source[Symbol.asyncIterator]();
  const TIMEOUT_SENTINEL = Symbol('stream-timeout');
  try {
    while (true) {
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        await onTimeout();
        throw new Error('SSE stream timed out before reaching [DONE].');
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          iterator.next(),
          new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
            timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), remaining);
            timer.unref?.();
          }),
        ]);
        if (result === TIMEOUT_SENTINEL) {
          await onTimeout();
          throw new Error('SSE stream timed out before reaching [DONE].');
        }
        if (result.done) break;
        if (result.value.dataJson?.trim() === '[DONE]') break;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
}

const BENCH_CUSTOM_PROVIDER_KEY = 'custom-openai';
const BENCH_CUSTOM_PROVIDER_ID = `custom_provider:${BENCH_CUSTOM_PROVIDER_KEY}`;

type BenchBackendConfig =
  | {
      readonly kind: 'minimax';
      readonly apiKey: string;
    }
  | {
      readonly kind: 'custom-openai';
      readonly baseUrl: string;
      readonly apiKey: string;
      readonly defaultModelId: string;
      readonly configuredModelIds: readonly string[];
    };

function parseBenchEnvModels(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    models.push(trimmed);
  }
  return models;
}

function normalizeCustomBenchModelRef(
  raw: string | undefined,
  fallbackModelId: string,
): {
  readonly qualified: string;
  readonly modelId: string;
} {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return {
      qualified: `${BENCH_CUSTOM_PROVIDER_ID}/${fallbackModelId}`,
      modelId: fallbackModelId,
    };
  }
  if (trimmed.startsWith(`${BENCH_CUSTOM_PROVIDER_ID}/`)) {
    const modelId = trimmed.slice(BENCH_CUSTOM_PROVIDER_ID.length + 1).trim();
    if (!modelId) {
      throw new Error(
        `Invalid custom_provider model reference "${trimmed}": missing modelId after "/".`,
      );
    }
    return { qualified: `${BENCH_CUSTOM_PROVIDER_ID}/${modelId}`, modelId };
  }
  if (trimmed.startsWith(`${BENCH_CUSTOM_PROVIDER_KEY}/`)) {
    const modelId = trimmed.slice(BENCH_CUSTOM_PROVIDER_KEY.length + 1).trim();
    if (!modelId) {
      throw new Error(
        `Invalid model reference "${trimmed}": missing modelId after "${BENCH_CUSTOM_PROVIDER_KEY}/".`,
      );
    }
    return {
      qualified: `${BENCH_CUSTOM_PROVIDER_ID}/${modelId}`,
      modelId,
    };
  }
  if (trimmed.startsWith('custom_provider:')) {
    const slash = trimmed.indexOf('/');
    if (slash <= 'custom_provider:'.length || slash === trimmed.length - 1) {
      throw new Error(
        `Invalid custom_provider model reference "${trimmed}": expected "${BENCH_CUSTOM_PROVIDER_ID}/<modelId>".`,
      );
    }
    const providerKey = trimmed.slice('custom_provider:'.length, slash);
    const modelId = trimmed.slice(slash + 1).trim();
    if (!modelId) {
      throw new Error(
        `Invalid custom_provider model reference "${trimmed}": missing modelId.`,
      );
    }
    if (providerKey !== BENCH_CUSTOM_PROVIDER_KEY) {
      throw new Error(
        `Unregistered custom_provider key "${providerKey}" in "${trimmed}": benchmark registers "${BENCH_CUSTOM_PROVIDER_KEY}".`,
      );
    }
    return { qualified: `${BENCH_CUSTOM_PROVIDER_ID}/${modelId}`, modelId };
  }
  return {
    qualified: `${BENCH_CUSTOM_PROVIDER_ID}/${trimmed}`,
    modelId: trimmed,
  };
}

function resolveBenchBackendFromEnv(): {
  readonly backend?: BenchBackendConfig;
  readonly skipReason?: string;
} {
  const minimaxKey = process.env.MINIMAX_API_KEY?.trim() || '';
  const explicitTinyBunnyBaseUrl =
    process.env.TINY_BUNNY_OPENAI_BASE_URL?.trim() || '';
  const rawCustomBaseUrl =
    explicitTinyBunnyBaseUrl || process.env.OPENAI_BASE_URL?.trim() || '';
  const rawEnvModels = parseBenchEnvModels(process.env.TINY_BUNNY_OPENAI_MODEL);
  const normalizedEnvModels: string[] = [];
  for (const rawModel of rawEnvModels) {
    try {
      const normalized = normalizeCustomBenchModelRef(
        rawModel,
        rawModel,
      ).modelId;
      if (normalized) normalizedEnvModels.push(normalized);
    } catch {
      // Skip malformed custom_provider:* entries in TINY_BUNNY_OPENAI_MODEL.
    }
  }
  const configuredModelIds = [...new Set(normalizedEnvModels)];
  const customModel = configuredModelIds[0] ?? '';

  let validatedCustomBaseUrl = '';
  if (rawCustomBaseUrl) {
    try {
      validatedCustomBaseUrl = validateProviderBaseUrl(
        rawCustomBaseUrl,
        'TINY_BUNNY_OPENAI_BASE_URL',
      );
    } catch {
      validatedCustomBaseUrl = '';
    }
  }
  const customApiKey =
    process.env.TINY_BUNNY_OPENAI_API_KEY?.trim() ||
    process.env.OPENAI_API_KEY?.trim() ||
    (validatedCustomBaseUrl && isLoopbackUrl(validatedCustomBaseUrl)
      ? 'local-byok'
      : '');

  const customReady = Boolean(
    validatedCustomBaseUrl && customModel && customApiKey,
  );

  // Prefer explicit TINY_BUNNY_OPENAI_BASE_URL + TINY_BUNNY_OPENAI_MODEL when set.
  if (explicitTinyBunnyBaseUrl && customReady) {
    return {
      backend: {
        kind: 'custom-openai',
        baseUrl: validatedCustomBaseUrl,
        apiKey: customApiKey,
        defaultModelId: customModel,
        configuredModelIds,
      },
    };
  }
  if (minimaxKey) {
    return {
      backend: {
        kind: 'minimax',
        apiKey: minimaxKey,
      },
    };
  }
  if (customReady) {
    return {
      backend: {
        kind: 'custom-openai',
        baseUrl: validatedCustomBaseUrl,
        apiKey: customApiKey,
        defaultModelId: customModel,
        configuredModelIds,
      },
    };
  }

  return {
    skipReason:
      'Neither MINIMAX_API_KEY nor TINY_BUNNY_OPENAI_BASE_URL + TINY_BUNNY_OPENAI_MODEL (with OPENAI_API_KEY or loopback URL) is configured. Online H2/H3 token benchmark was skipped (run offline runM2Verify without a key).',
  };
}

async function runSingleBenchWish(input: {
  readonly id: string;
  readonly label: string;
  readonly mode: 'tiered-on-demand' | 'worker-full-baseline';
  readonly wish: string;
  readonly backend: BenchBackendConfig;
  readonly baseDataDir: string;
  readonly plannerModel?: string;
  readonly workerModel?: string;
  readonly bunnyModel?: string;
  readonly timeoutMs: number;
}): Promise<M2BenchCaseResult> {
  const startedAt = Date.now();
  const caseDataDir = path.join(input.baseDataDir, input.id);
  const workspaceDir = path.join(caseDataDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const defaultTaskAgent =
    input.mode === 'tiered-on-demand'
      ? TINY_BUNNY_ROLE_AGENT_NAMES.workerLite
      : TINY_BUNNY_ROLE_AGENT_NAMES.workerFull;

  let resolvedBunnyModel = input.bunnyModel;
  let resolvedPlannerModel = input.plannerModel;
  let resolvedWorkerModel = input.workerModel;
  let configTransform:
    | ((config: TinyBunnyRuntimeConfig) => TinyBunnyRuntimeConfig)
    | undefined;

  let runtime: TinyBunnyRuntimeHost | undefined;
  let mainSessionId = '';
  try {
    if (input.backend.kind === 'custom-openai') {
      const bunnyRef = normalizeCustomBenchModelRef(
        input.bunnyModel,
        input.backend.defaultModelId,
      );
      const plannerRef = normalizeCustomBenchModelRef(
        input.plannerModel,
        input.backend.defaultModelId,
      );
      const workerRef = normalizeCustomBenchModelRef(
        input.workerModel,
        input.backend.defaultModelId,
      );
      resolvedBunnyModel = bunnyRef.qualified;
      resolvedPlannerModel = plannerRef.qualified;
      resolvedWorkerModel = workerRef.qualified;

      const modelIds = [
        ...new Set([
          ...input.backend.configuredModelIds,
          input.backend.defaultModelId,
          bunnyRef.modelId,
          plannerRef.modelId,
          workerRef.modelId,
        ]),
      ];
      const customBackend = input.backend;
      configTransform = (config) => ({
        ...config,
        defaultModel: bunnyRef.qualified,
        custom_provider: {
          ...(config.custom_provider ?? {}),
          [BENCH_CUSTOM_PROVIDER_KEY]: {
            enabled: true,
            name: 'OpenAI Compatible Benchmark',
            api: 'openai-completions',
            options: {
              baseURL: customBackend.baseUrl,
              apiKey: customBackend.apiKey,
              authMode: 'api-key',
            },
            models: Object.fromEntries(
              modelIds.map((m) => [m, { name: m, reasoning: true }]),
            ),
          },
        },
      });
    }

    runtime = await createTinyBunnyRuntimeHost({
      dataDir: caseDataDir,
      profile: 'desktop',
      defaultWorkspaceDir: workspaceDir,
      enableCapabilityTiers: true,
      defaultTaskAgent,
      enablePtc: true,
      models: {
        ...(resolvedPlannerModel
          ? { planner: { model: resolvedPlannerModel } }
          : {}),
        ...(resolvedWorkerModel
          ? { worker: { model: resolvedWorkerModel } }
          : {}),
      },
      ...(configTransform ? { configTransform } : {}),
    });

    if (input.backend.kind === 'minimax') {
      await runtime.cliService.upsertMiniMaxApiKey({
        apiKey: input.backend.apiKey,
        saveAndUse: true,
      });
    }
    const root = await runtime.cliService.getBunnyRoot();
    const agentName = root.agentName;
    mainSessionId = root.mainSessionId;

    if (resolvedBunnyModel) {
      const slash = resolvedBunnyModel.indexOf('/');
      if (slash > 0 && slash < resolvedBunnyModel.length - 1) {
        await runtime.cliService.selectModel({
          providerId: resolvedBunnyModel.slice(0, slash),
          modelId: resolvedBunnyModel.slice(slash + 1),
          sessionId: mainSessionId,
        });
      }
    }

    const deadline = Date.now() + input.timeoutMs;
    const opened = await runtime.cliService.sendMessage({
      id: mainSessionId,
      content: input.wish,
      turnId: `bench-${input.id}-${randomUUID().slice(0, 6)}`,
    });
    if (!opened.ok) {
      throw new Error(
        `sendMessage failed (${opened.status}): ${opened.body.message}`,
      );
    }
    const activeRuntime = runtime;
    await consumeStreamWithDeadline(opened.source, deadline, async () => {
      await activeRuntime.cliService
        .abortSession({ id: mainSessionId })
        .catch(() => undefined);
    });

    let openAssignments = await runtime.cliService.listBunnyOpenAssignments(
      agentName,
      20,
    );
    while (openAssignments.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      openAssignments = await runtime.cliService.listBunnyOpenAssignments(
        agentName,
        20,
      );
    }

    const dispatched = await runtime.cliService.listDispatchedTaskSessions(
      [mainSessionId],
      20,
    );
    const messages = await runtime.cliService.getMessages({
      id: mainSessionId,
      limit: 10,
    });
    const latestAssistant = [...(messages.messages ?? [])]
      .reverse()
      .find((m) => m.role === 'assistant' && m.msgContent?.trim());

    const sessionIds = [
      mainSessionId,
      ...dispatched.map((task) => task.sessionId),
    ];
    const tokens = readSessionTokenTotalsFromDb(caseDataDir, sessionIds);

    return {
      id: input.id,
      label: input.label,
      mode: input.mode,
      durationMs: Date.now() - startedAt,
      dispatchedAgents: dispatched.map((task) => task.agentName),
      totalInputTokens: tokens.inputTokens,
      totalOutputTokens: tokens.outputTokens,
      totalReasoningTokens: tokens.reasoningTokens,
      totalCacheReadTokens: tokens.cacheReadTokens,
      totalCacheWriteTokens: tokens.cacheWriteTokens,
      totalTokens: tokens.totalTokens,
      llmCalls: tokens.callCount,
      succeeded:
        openAssignments.length === 0 &&
        Boolean(latestAssistant?.msgContent?.trim()),
      assistantPreview: (latestAssistant?.msgContent ?? '')
        .trim()
        .slice(0, 200),
    };
  } catch (error) {
    let dispatchedAgents: string[] = [];
    let tokens: SessionTokenTotals = {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      callCount: 0,
      totalTokens: 0,
    };
    if (runtime && mainSessionId) {
      const dispatched = await runtime.cliService
        .listDispatchedTaskSessions([mainSessionId], 20)
        .catch(() => []);
      dispatchedAgents = dispatched.map((task) => task.agentName);
      tokens = readSessionTokenTotalsFromDb(caseDataDir, [
        mainSessionId,
        ...dispatched.map((task) => task.sessionId),
      ]);
    }
    return {
      id: input.id,
      label: input.label,
      mode: input.mode,
      durationMs: Date.now() - startedAt,
      dispatchedAgents,
      totalInputTokens: tokens.inputTokens,
      totalOutputTokens: tokens.outputTokens,
      totalReasoningTokens: tokens.reasoningTokens,
      totalCacheReadTokens: tokens.cacheReadTokens,
      totalCacheWriteTokens: tokens.cacheWriteTokens,
      totalTokens: tokens.totalTokens,
      llmCalls: tokens.callCount,
      succeeded: false,
      assistantPreview: '',
      error: formatError(error),
    };
  } finally {
    await runtime?.close().catch(() => undefined);
  }
}

/**
 * Optional online H2/H3 benchmark comparing tiered (`worker-lite` + `planner`) vs
 * `worker-full` baseline when either `MINIMAX_API_KEY` or `TINY_BUNNY_OPENAI_BASE_URL` +
 * `TINY_BUNNY_OPENAI_MODEL` (optional `OPENAI_API_KEY`, loopback defaults to `'local-byok'`)
 * is provided. Never prints API keys.
 */
export async function runM2OnlineBenchmark(
  options: M2OnlineBenchOptions = {},
): Promise<M2OnlineBenchReport> {
  const dataDir = resolveIsolatedDataDir(
    options.dataDir,
    `m2-bench-${randomUUID().slice(0, 8)}`,
  );
  const resolved = resolveBenchBackendFromEnv();
  if (!resolved.backend) {
    const skippedReport: M2OnlineBenchReport = {
      generatedAt: new Date().toISOString(),
      dataDir,
      skipped: true,
      reason: resolved.skipReason,
      cases: [],
    };
    if (options.jsonOut) {
      const outPath = path.resolve(options.jsonOut);
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(
        outPath,
        `${JSON.stringify(skippedReport, null, 2)}\n`,
        'utf8',
      );
    }
    return skippedReport;
  }

  const timeoutMs = options.timeoutMs ?? 180_000;
  const cases: M2BenchCaseResult[] = [];
  const prompts: readonly {
    readonly id: string;
    readonly label: string;
    readonly mode: 'tiered-on-demand' | 'worker-full-baseline';
    readonly wish: string;
  }[] = [
    {
      id: 'h3-simple-tiered',
      label: 'Simple task -> worker-lite (0 plugins)',
      mode: 'tiered-on-demand',
      wish: '在当前工作区创建一个 hello-m2.txt 文件，写入 "tiny-bunny-m2-ok" 并汇报文件路径。',
    },
    {
      id: 'h3-simple-worker-full',
      label: 'Simple task -> worker-full baseline',
      mode: 'worker-full-baseline',
      wish: '在当前工作区创建一个 hello-m2-full.txt 文件，写入 "tiny-bunny-m2-full-ok" 并汇报文件路径。',
    },
    {
      id: 'h2-complex-plan-then-exec',
      label: 'Complex task -> planner then worker-lite',
      mode: 'tiered-on-demand',
      wish: '请先做只读调研与方案拆解（明确目录结构和验收项），然后生成一个包含 README.md 与 checklist.json 的小型示例项目脚手架。',
    },
  ];

  for (const item of prompts) {
    cases.push(
      await runSingleBenchWish({
        ...item,
        backend: resolved.backend,
        baseDataDir: dataDir,
        ...(options.bunnyModel ? { bunnyModel: options.bunnyModel } : {}),
        ...(options.plannerModel ? { plannerModel: options.plannerModel } : {}),
        ...(options.workerModel ? { workerModel: options.workerModel } : {}),
        timeoutMs,
      }),
    );
  }

  const report: M2OnlineBenchReport = {
    generatedAt: new Date().toISOString(),
    dataDir,
    skipped: false,
    cases,
  };
  if (options.jsonOut) {
    const outPath = path.resolve(options.jsonOut);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  return report;
}
