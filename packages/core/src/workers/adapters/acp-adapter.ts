import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  type ClientConnection,
  client as createAcpClientApp,
  type InitializeResponse,
  type McpServer,
  type NewSessionResponse,
  ndJsonStream,
  type PermissionOption,
  PROTOCOL_VERSION,
  type PromptResponse,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SessionUpdate,
  type ToolCall,
  type ToolCallContent,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import type {
  ExternalBackendId,
  ExternalWorkerTargetSpec,
} from '@tiny-bunny/shared-contract';
import { HttpError } from '../../server/validation.js';
import {
  type AdapterStreamEvent,
  type ExternalAgentAdapter,
  type ExternalTurnRequest,
  type ExternalWorkerProbe,
  type ProcessOwnership,
  sanitizePublicProbeReason,
  type WaitingSlotPolicy,
  type WorkerDriverHooks,
  type WorkerEffectiveModel,
  type WorkerRunHandle,
  type WorkerRunResult,
} from '../contracts.js';
import { inferExternalProviderKey } from '../defaults.js';
import type {
  ManagedProcessHandle,
  WindowsSafeProcessManager,
} from '../process-manager.js';
import { resolveWindowsSafeCommand } from '../process-manager.js';
import {
  assertSafeExtraArgsForBackend,
  buildChildEnvHygienePatch,
  buildTimeoutAbortSignal,
  createJsonRpcStdioBridge,
  DEFAULT_ACP_INIT_TIMEOUT_MS,
  DEFAULT_PERMISSION_TIMEOUT_MS,
  detectAgyIdeShimCandidate,
  detectRateLimitInfo,
  type ExternalCommandOverride,
  formatSimpleUnifiedDiff,
  getDefaultPassthroughEnvKeysForBackend,
  isAgyIdeShimFile,
  isMutatingToolRequest,
  mergeAdapterEnv,
  normalizeSafeRelativePath,
  probeExternalCommand,
  redactWorkerText,
  resolveAgyCommandCandidate,
  resolveEffectiveAccess,
  resolveEffectiveProcessEnv,
  sanitizeRedactedStderrTail,
} from './common.js';

export type AcpBackendId = 'acp:agy' | 'acp:gemini' | 'acp:opencode';

export interface AcpBackendDescriptor {
  readonly backendId: AcpBackendId;
  readonly command: string;
  readonly baseArgs: readonly string[];
  readonly processOwnership: ProcessOwnership;
  readonly waitingSlotPolicy: WaitingSlotPolicy;
  readonly supportsDynamicModel: boolean;
  readonly supportsEffort: boolean;
  /** Optional CLI startup model flag for adapters that accept initial model selection via argv (e.g. `gemini -m`). */
  readonly cliModelFlag?: string;
}

export const ACP_BACKEND_DESCRIPTORS: Readonly<
  Record<AcpBackendId, AcpBackendDescriptor>
> = {
  'acp:agy': {
    backendId: 'acp:agy',
    command: 'agy',
    baseArgs: ['acp', '--process-per-session'],
    processOwnership: 'per-session',
    waitingSlotPolicy: 'release-llm-keep-process',
    supportsDynamicModel: true,
    supportsEffort: true,
  },
  'acp:gemini': {
    backendId: 'acp:gemini',
    command: 'gemini',
    baseArgs: ['--acp'],
    processOwnership: 'per-session',
    waitingSlotPolicy: 'release-llm-keep-process',
    supportsDynamicModel: true,
    supportsEffort: true,
    cliModelFlag: '-m',
  },
  'acp:opencode': {
    backendId: 'acp:opencode',
    command: 'opencode',
    baseArgs: ['acp'],
    processOwnership: 'per-session',
    waitingSlotPolicy: 'release-llm-keep-process',
    supportsDynamicModel: true,
    supportsEffort: true,
  },
};

export interface AcpWorkerAdapterOptions {
  readonly backendId: AcpBackendId;
  readonly processManager: WindowsSafeProcessManager;
  readonly commandOverride?: ExternalCommandOverride;
  readonly cancelGraceMs?: number;
  /** Handshake timeout for `initialize` (defaults to 30s). */
  readonly initializeTimeoutMs?: number;
  /** Fail-closed timeout for reverse `session/request_permission` calls (default 5 min). */
  readonly permissionTimeoutMs?: number;
  readonly dataDir?: string;
  readonly extraSecrets?: () => readonly string[];
  /** Optional hook receiving non-JSON stdout lines filtered before `ndJsonStream`. */
  readonly onFilteredStdoutLine?: (line: string) => void;
}

function safeEmitStream(
  hooks: WorkerDriverHooks,
  event: AdapterStreamEvent,
): void {
  try {
    hooks.onStreamEvent?.(event);
  } catch {
    // Isolate observer exceptions so ACP connections and child processes never leak.
  }
}

function extractTextFromContentBlock(
  block: { readonly type?: string; readonly text?: string } | undefined,
): string {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'text' && typeof block.text === 'string') {
    return block.text;
  }
  return '';
}

function parseMcpServersMetadata(
  metadata: Readonly<Record<string, string>> | undefined,
): McpServer[] {
  const raw = metadata?.mcpServersJson?.trim();
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: McpServer[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.name !== 'string' || !rec.name.trim()) continue;
      if (rec.type === 'http' || rec.type === 'sse') {
        if (typeof rec.url === 'string' && rec.url.trim()) {
          const headers = Array.isArray(rec.headers)
            ? rec.headers
                .filter(
                  (h): h is { name: string; value: string } =>
                    Boolean(h) &&
                    typeof h === 'object' &&
                    typeof (h as { name?: unknown }).name === 'string' &&
                    typeof (h as { value?: unknown }).value === 'string',
                )
                .map((h) => ({ name: h.name, value: h.value }))
            : [];
          out.push({
            type: rec.type,
            name: rec.name.trim(),
            url: rec.url.trim(),
            headers,
          });
        }
      } else if (typeof rec.command === 'string' && rec.command.trim()) {
        const args = Array.isArray(rec.args)
          ? rec.args.filter((a): a is string => typeof a === 'string')
          : [];
        const env = Array.isArray(rec.env)
          ? rec.env
              .filter(
                (e): e is { name: string; value: string } =>
                  Boolean(e) &&
                  typeof e === 'object' &&
                  typeof (e as { name?: unknown }).name === 'string' &&
                  typeof (e as { value?: unknown }).value === 'string',
              )
              .map((e) => ({ name: e.name, value: e.value }))
          : [];
        out.push({
          name: rec.name.trim(),
          command: rec.command.trim(),
          args,
          env,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function filterMcpServersByCapabilities(
  servers: readonly McpServer[],
  capabilities: InitializeResponse['agentCapabilities'],
): McpServer[] {
  const mcpCaps = capabilities?.mcpCapabilities;
  return servers.filter((srv) => {
    if ('type' in srv && srv.type === 'http') return mcpCaps?.http === true;
    if ('type' in srv && srv.type === 'sse') return mcpCaps?.sse === true;
    return true;
  });
}

function isPlanOrReadOnlyModeChoice(id: string, name?: string): boolean {
  const lowerId = id.toLowerCase().trim();
  const lowerName = (name ?? '').toLowerCase().trim();
  // STRICT (WP-A2): NEVER treat 'ask' mode as read-only!
  return (
    lowerId === 'read-only' ||
    lowerId === 'readonly' ||
    lowerId === 'read_only' ||
    lowerId === 'plan' ||
    lowerId.endsWith('#plan') ||
    lowerName === 'plan' ||
    lowerName === 'read-only' ||
    lowerName === 'read only'
  );
}

function findMatchingOptionValue(
  option: SessionConfigOption,
  predicate: (value: string, name: string) => boolean,
): string | undefined {
  if (option.type !== 'select') return undefined;
  for (const item of option.options) {
    if ('group' in item && Array.isArray(item.options)) {
      const hit = item.options.find((opt) => predicate(opt.value, opt.name));
      if (hit) return hit.value;
    } else if ('value' in item && predicate(item.value, item.name)) {
      return item.value;
    }
  }
  return undefined;
}

function getJsonRpcErrorCode(error: unknown): number | undefined {
  if (error instanceof RequestError) {
    return error.code;
  }
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number' && Number.isInteger(code)) {
      return code;
    }
  }
  return undefined;
}

function findConfigOption(
  options: readonly SessionConfigOption[] | null | undefined,
  categories: readonly string[],
  ids: readonly string[],
): SessionConfigOption | undefined {
  if (!options || options.length === 0) return undefined;
  const categorySet = new Set(categories.map((c) => c.toLowerCase()));
  const idSet = new Set(ids.map((id) => id.toLowerCase()));

  const byCategory = options.find(
    (opt) => opt.category && categorySet.has(opt.category.toLowerCase()),
  );
  if (byCategory) return byCategory;

  return options.find((opt) => idSet.has(opt.id.toLowerCase()));
}

function configOptionAllowsValue(
  option: SessionConfigOption,
  value: string,
): boolean {
  if (option.type !== 'select') return false;
  for (const item of option.options) {
    if ('group' in item && Array.isArray(item.options)) {
      if (item.options.some((opt) => opt.value === value)) return true;
    } else if ('value' in item && item.value === value) {
      return true;
    }
  }
  return false;
}

function resolveModelConfigValue(
  option: SessionConfigOption,
  model: NonNullable<ExternalWorkerTargetSpec['model']>,
): string {
  const qualified = model.providerId
    ? `${model.providerId}/${model.modelId}`
    : model.modelId;
  if (configOptionAllowsValue(option, qualified)) return qualified;
  if (configOptionAllowsValue(option, model.modelId)) return model.modelId;
  return model.modelId;
}

function extractCurrentModelFromConfigOptions(
  options: readonly SessionConfigOption[] | null | undefined,
): string | undefined {
  const modelOpt = findConfigOption(options, ['model'], ['model', 'model_id']);
  if (modelOpt && modelOpt.type === 'select' && modelOpt.currentValue) {
    return modelOpt.currentValue;
  }
  return undefined;
}

function extractCurrentEffortFromConfigOptions(
  options: readonly SessionConfigOption[] | null | undefined,
): string | undefined {
  const effortOpt = findConfigOption(
    options,
    ['thought_level'],
    ['thought_level', 'effort', 'reasoning_effort', 'reasoning'],
  );
  if (effortOpt && effortOpt.type === 'select' && effortOpt.currentValue) {
    return effortOpt.currentValue;
  }
  return undefined;
}

function pickPermissionOption(
  options: readonly PermissionOption[],
  kind: 'allow_once' | 'reject_once' | 'reject_always',
): PermissionOption | undefined {
  return options.find((opt) => opt.kind === kind);
}

function extractToolSummary(
  rawInput: unknown,
  fallback?: string,
): string | undefined {
  if (rawInput === undefined || rawInput === null) return fallback;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    return trimmed ? trimmed.slice(0, 240) : fallback;
  }
  try {
    const serialized = JSON.stringify(rawInput);
    return serialized ? serialized.slice(0, 240) : fallback;
  } catch {
    return fallback;
  }
}

function extractUsageFromMeta(
  meta: Readonly<Record<string, unknown>> | null | undefined,
): {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly costUsd?: number;
} {
  if (!meta) return {};
  const readNum = (key: string): number | undefined => {
    const val = meta[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
  };
  const inputTokens = readNum('inputTokens') ?? readNum('input_tokens');
  const outputTokens = readNum('outputTokens') ?? readNum('output_tokens');
  const cacheReadTokens =
    readNum('cacheReadTokens') ?? readNum('cache_read_tokens');
  const cacheWriteTokens =
    readNum('cacheWriteTokens') ?? readNum('cache_write_tokens');
  const costUsd = readNum('costUsd') ?? readNum('cost_usd');
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function classifyAuthRequiredError(
  backendId: ExternalBackendId,
  initResponse: InitializeResponse | undefined,
  rawError: unknown,
): string {
  const methods = (initResponse?.authMethods ?? [])
    .map((m) => m.id)
    .filter((id) => typeof id === 'string' && id.trim().length > 0)
    .slice(0, 5);
  const methodsNote =
    methods.length > 0 ? ` Available auth methods: ${methods.join(', ')}.` : '';
  const rawMsg =
    rawError instanceof Error ? rawError.message : String(rawError);
  const safeDetail = sanitizePublicProbeReason(rawMsg);
  return `AUTH_REQUIRED: External ACP backend "${backendId}" requires authentication before starting a session.${methodsNote}${
    safeDetail ? ` (${safeDetail})` : ''
  }`;
}

/**
 * Unified Phase 1 ACP Worker Adapter powered by `@agentclientprotocol/sdk` and
 * `WindowsSafeProcessManager` (NEVER raw `child_process.spawn`).
 *
 * Supports `acp:agy`, `acp:gemini`, and `acp:opencode`.
 */
export class AcpWorkerAdapter implements ExternalAgentAdapter {
  readonly backendId: AcpBackendId;
  readonly waitingSlotPolicy: WaitingSlotPolicy;
  readonly processOwnership: ProcessOwnership;
  readonly passthroughEnvKeys: readonly string[];

  private readonly descriptor: AcpBackendDescriptor;
  private readonly processManager: WindowsSafeProcessManager;
  private readonly commandOverride?: ExternalCommandOverride;
  private readonly cancelGraceMs: number;
  private readonly initializeTimeoutMs?: number;
  private readonly permissionTimeoutMs: number;
  private readonly dataDir?: string;
  private readonly extraSecrets?: () => readonly string[];
  private readonly onFilteredStdoutLine?: (line: string) => void;
  private readonly activeHandles = new Map<string, WorkerRunHandle>();
  private disposed = false;

  constructor(options: AcpWorkerAdapterOptions) {
    this.descriptor = ACP_BACKEND_DESCRIPTORS[options.backendId];
    this.backendId = this.descriptor.backendId;
    this.waitingSlotPolicy = this.descriptor.waitingSlotPolicy;
    this.processOwnership = this.descriptor.processOwnership;
    this.passthroughEnvKeys = getDefaultPassthroughEnvKeysForBackend(
      this.backendId,
    );
    this.processManager = options.processManager;
    this.commandOverride = options.commandOverride;
    this.cancelGraceMs = options.cancelGraceMs ?? 3_000;
    this.initializeTimeoutMs = options.initializeTimeoutMs;
    this.permissionTimeoutMs =
      options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    this.dataDir = options.dataDir;
    this.extraSecrets = options.extraSecrets;
    this.onFilteredStdoutLine = options.onFilteredStdoutLine;
  }

  async probe(signal?: AbortSignal): Promise<ExternalWorkerProbe> {
    const command = this.commandOverride?.command ?? this.descriptor.command;
    return probeExternalCommand({
      backendId: this.backendId,
      command,
      processManager: this.processManager,
      supportsDynamicModel: this.descriptor.supportsDynamicModel,
      supportsEffort: this.descriptor.supportsEffort,
      env: this.commandOverride?.env,
      nodeExecutable: this.commandOverride?.nodeExecutable,
      dataDir: this.dataDir,
      extraSecrets: this.extraSecrets?.(),
      signal,
    });
  }

  async startTurn(
    request: ExternalTurnRequest,
    hooks: WorkerDriverHooks,
  ): Promise<WorkerRunHandle> {
    if (this.disposed) {
      throw new HttpError(
        503,
        'ADAPTER_DISPOSED',
        `ACP adapter "${this.backendId}" has been disposed.`,
      );
    }
    if (request.target.backendId !== this.backendId) {
      throw new HttpError(
        400,
        'ADAPTER_BACKEND_MISMATCH',
        `ACP adapter "${this.backendId}" cannot execute backend "${request.target.backendId}".`,
      );
    }
    if (request.signal?.aborted) {
      throw new HttpError(
        499,
        'TURN_ABORTED',
        `ACP turn "${request.runId}" was aborted before launch.`,
      );
    }

    const effectiveAccess = resolveEffectiveAccess(
      request.access,
      request.target.access,
    );
    const effectiveEnv = resolveEffectiveProcessEnv(this.commandOverride?.env);

    const validatedExtraArgs = assertSafeExtraArgsForBackend(
      this.backendId,
      request.target.extraArgs,
    );

    const rawCommand = this.commandOverride?.command ?? this.descriptor.command;
    const command =
      this.backendId === 'acp:agy'
        ? resolveAgyCommandCandidate(rawCommand, effectiveEnv)
        : rawCommand;

    // Alma pitfall #5: reject Antigravity VS Code IDE launcher shims before spawning.
    if (this.backendId === 'acp:agy') {
      if (
        detectAgyIdeShimCandidate(command, effectiveEnv, request.workspaceDir)
      ) {
        throw new HttpError(
          503,
          'AGY_IDE_SHIM_REJECTED',
          'Resolved agy command is an IDE launcher shim rather than the native CLI; set AGY_BIN to the CLI executable.',
        );
      }
      try {
        const preResolved = resolveWindowsSafeCommand(
          command,
          [],
          effectiveEnv,
          this.commandOverride?.nodeExecutable,
          process.platform,
          request.workspaceDir,
        );
        if (isAgyIdeShimFile(preResolved.resolvedExecutable)) {
          throw new HttpError(
            503,
            'AGY_IDE_SHIM_REJECTED',
            'Resolved agy command is an IDE launcher shim rather than the native CLI; set AGY_BIN to the CLI executable.',
          );
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
      }
    }

    const baseArgs = this.commandOverride?.baseArgs ?? this.descriptor.baseArgs;
    const spawnArgs: string[] = [...baseArgs];

    // Pass initial model via CLI flag where the ACP backend supports startup flags
    // (critical defense for fragmented `session/set_config_option` / `-32601` adapters like `gemini --acp`).
    if (this.descriptor.cliModelFlag && request.target.model?.modelId) {
      spawnArgs.push(
        this.descriptor.cliModelFlag,
        request.target.model.modelId,
      );
    }

    for (const extra of validatedExtraArgs) {
      spawnArgs.push(extra);
    }

    // Orca pitfall #5: `opencode` 1.x hangs on interactive question tool without ACP client env hints.
    const backendEnvHints: Record<string, string> =
      this.backendId === 'acp:opencode'
        ? {
            OPENCODE_CLIENT: 'acp',
            OPENCODE_ENABLE_QUESTION_TOOL: 'false',
          }
        : {};

    const childEnv = mergeAdapterEnv(
      buildChildEnvHygienePatch(),
      backendEnvHints,
      this.commandOverride?.env,
    );

    let rawLegacyModelsAdvertised = false;
    let rawLegacyCurrentModeId: string | undefined;
    let rawLegacyModes: readonly {
      readonly id: string;
      readonly name?: string;
    }[] = [];

    const bridge = createJsonRpcStdioBridge({
      onFilteredStdoutLine: this.onFilteredStdoutLine,
      onRawJsonRpcMessage: (raw) => {
        // Capture legacy top-level `models` / `modes` on `session/new` / `session/load` responses
        // BEFORE `@agentclientprotocol/sdk` v1 strict Zod parsing strips unknown fields (AionCore pitfall #6).
        const res =
          raw.result &&
          typeof raw.result === 'object' &&
          !Array.isArray(raw.result)
            ? (raw.result as Record<string, unknown>)
            : undefined;
        if (!res) return;
        if (Object.hasOwn(res, 'models') && res.models != null) {
          rawLegacyModelsAdvertised = true;
        }
        const modesObj =
          res.modes &&
          typeof res.modes === 'object' &&
          !Array.isArray(res.modes)
            ? (res.modes as Record<string, unknown>)
            : undefined;
        if (typeof modesObj?.currentModeId === 'string') {
          rawLegacyCurrentModeId = modesObj.currentModeId;
        }
        if (Array.isArray(modesObj?.availableModes)) {
          rawLegacyModes = modesObj.availableModes
            .filter(
              (m): m is Record<string, unknown> =>
                Boolean(m) &&
                typeof m === 'object' &&
                typeof (m as { id?: unknown }).id === 'string',
            )
            .map((m) => ({
              id: String(m.id),
              ...(typeof m.name === 'string' ? { name: m.name } : {}),
            }));
        }
      },
    });

    const turnAbort = new AbortController();
    let activeSessionId: string | undefined;
    let activeConnection: ClientConnection | undefined;
    let cancelRequested = false;
    let managedHandle: ManagedProcessHandle | undefined;

    const sendProtocolCancel = async (): Promise<void> => {
      cancelRequested = true;
      if (!turnAbort.signal.aborted) {
        turnAbort.abort(new Error('ACP turn cancelled'));
      }
      if (activeConnection && activeSessionId) {
        try {
          await activeConnection.agent.notify(AGENT_METHODS.session_cancel, {
            sessionId: activeSessionId,
          });
        } catch {
          // Connection may already be closing; processManager escalates to tree kill.
        }
      }
    };

    const turnPassthroughEnvKeys = getDefaultPassthroughEnvKeysForBackend(
      this.backendId,
      request.target.authMode,
    );

    managedHandle = await this.processManager.spawnManaged({
      runId: request.runId,
      command,
      args: spawnArgs,
      cwd: request.workspaceDir,
      env: childEnv,
      passthroughEnvKeys: turnPassthroughEnvKeys,
      ownership: this.processOwnership,
      cancelGraceMs: this.cancelGraceMs,
      nodeExecutable: this.commandOverride?.nodeExecutable,
      onStdout: bridge.onStdout,
      onGracefulCancel: async () => {
        await sendProtocolCancel();
      },
    });

    bridge.bindChildStdin(managedHandle.child.stdin);
    managedHandle.child.stdout?.once('end', () => bridge.finishInput());
    managedHandle.child.stdout?.once('close', () => bridge.finishInput());
    void managedHandle.exit.then(() => bridge.finishInput());

    const trackedToolNames = new Map<string, string>();
    const trackedToolStarted = new Set<string>();
    const workspaceAbs = path.resolve(request.workspaceDir);
    let accumulatedText = '';
    // Only report `effectiveModel` when advertised by the agent, confirmed applied via
    // `set_config_option`/`set_model`, or passed via startup CLI flag (#355 #9).
    let latestModelValue: string | undefined =
      this.descriptor.cliModelFlag && request.target.model?.modelId
        ? request.target.model.modelId
        : undefined;
    let latestEffortValue: string | undefined;
    let latestUsage: WorkerRunResult['usage'];
    let isReplayingHistory = false;
    let receivedConfigOptionUpdate = false;
    let configWriteRevision = 0;

    const emitToolContentAndDiffs = (
      toolCallId: string,
      content: readonly ToolCallContent[] | null | undefined,
    ): void => {
      if (!content || content.length === 0) return;
      const diffFiles: {
        readonly relativePath: string;
        readonly kind: 'added' | 'modified' | 'deleted' | 'renamed';
        readonly diff?: string;
      }[] = [];

      for (const item of content) {
        if (item.type === 'content') {
          const text = extractTextFromContentBlock(item.content);
          if (text) {
            safeEmitStream(hooks, {
              type: 'tool.output',
              toolCallId,
              chunk: text,
            });
          }
        } else if (item.type === 'diff') {
          const safeRel = normalizeSafeRelativePath(item.path, workspaceAbs);
          if (!safeRel) continue;
          const kind = item.oldText == null ? 'added' : 'modified';
          const rawDiff = formatSimpleUnifiedDiff(
            safeRel,
            item.oldText,
            item.newText,
          );
          diffFiles.push({
            relativePath: safeRel,
            kind,
            diff: redactWorkerText(rawDiff, {
              workspaceDir: workspaceAbs,
              dataDir: this.dataDir,
              extraSecrets: this.extraSecrets?.(),
            }),
          });
        }
      }

      if (diffFiles.length > 0) {
        safeEmitStream(hooks, {
          type: 'diff.updated',
          files: diffFiles,
        });
      }
    };

    const handleSessionUpdate = (notification: SessionNotification): void => {
      if (activeSessionId && notification.sessionId !== activeSessionId) {
        return;
      }
      const update: SessionUpdate = notification.update;

      // Suppress historical transcript replay updates bracketed by `session/load` so persisted
      // messages are never duplicated, while still accepting config/usage metadata updates (#343 #8).
      if (
        isReplayingHistory &&
        (update.sessionUpdate === 'agent_message_chunk' ||
          update.sessionUpdate === 'agent_thought_chunk' ||
          update.sessionUpdate === 'user_message_chunk' ||
          update.sessionUpdate === 'tool_call' ||
          update.sessionUpdate === 'tool_call_update' ||
          update.sessionUpdate === 'plan' ||
          update.sessionUpdate === 'plan_update')
      ) {
        return;
      }

      switch (update.sessionUpdate) {
        case 'agent_thought_chunk': {
          const text = extractTextFromContentBlock(update.content);
          if (text) {
            safeEmitStream(hooks, { type: 'thinking.delta', text });
          }
          break;
        }
        case 'agent_message_chunk': {
          const text = extractTextFromContentBlock(update.content);
          if (text) {
            accumulatedText += text;
            safeEmitStream(hooks, { type: 'text.delta', text });
          }
          break;
        }
        case 'plan': {
          const steps = update.entries.map((entry) => ({
            title: entry.content,
            status: entry.status,
          }));
          safeEmitStream(hooks, { type: 'plan.updated', steps });
          break;
        }
        case 'plan_update': {
          if (update.plan.type === 'items') {
            const steps = update.plan.entries.map((entry) => ({
              title: entry.content,
              status: entry.status,
            }));
            safeEmitStream(hooks, { type: 'plan.updated', steps });
          }
          break;
        }
        case 'tool_call': {
          const tc: ToolCall = update;
          const toolName =
            tc.name?.trim() || tc.title.trim() || tc.kind || 'tool';
          trackedToolNames.set(tc.toolCallId, toolName);
          if (!trackedToolStarted.has(tc.toolCallId)) {
            trackedToolStarted.add(tc.toolCallId);
            safeEmitStream(hooks, {
              type: 'tool.started',
              toolCallId: tc.toolCallId,
              toolName,
              inputSummary: extractToolSummary(tc.rawInput, tc.title),
            });
          }
          emitToolContentAndDiffs(tc.toolCallId, tc.content);
          if (tc.status === 'completed' || tc.status === 'failed') {
            safeEmitStream(hooks, {
              type: 'tool.finished',
              toolCallId: tc.toolCallId,
              toolName,
              ok: tc.status === 'completed',
              outputSummary: extractToolSummary(tc.rawOutput),
            });
          }
          break;
        }
        case 'tool_call_update': {
          const tcu: ToolCallUpdate = update;
          const toolName =
            tcu.name?.trim() ||
            trackedToolNames.get(tcu.toolCallId) ||
            tcu.title?.trim() ||
            tcu.kind ||
            'tool';
          trackedToolNames.set(tcu.toolCallId, toolName);
          if (!trackedToolStarted.has(tcu.toolCallId)) {
            trackedToolStarted.add(tcu.toolCallId);
            safeEmitStream(hooks, {
              type: 'tool.started',
              toolCallId: tcu.toolCallId,
              toolName,
              inputSummary: extractToolSummary(
                tcu.rawInput,
                tcu.title ?? undefined,
              ),
            });
          }
          emitToolContentAndDiffs(tcu.toolCallId, tcu.content);
          if (tcu.status === 'completed' || tcu.status === 'failed') {
            safeEmitStream(hooks, {
              type: 'tool.finished',
              toolCallId: tcu.toolCallId,
              toolName,
              ok: tcu.status === 'completed',
              outputSummary: extractToolSummary(tcu.rawOutput),
            });
          }
          break;
        }
        case 'usage_update': {
          const metaUsage = extractUsageFromMeta(update._meta);
          const costUsd =
            update.cost && update.cost.currency.toUpperCase() === 'USD'
              ? update.cost.amount
              : metaUsage.costUsd;
          const inputTokens =
            metaUsage.inputTokens ??
            (typeof update.used === 'number' && Number.isFinite(update.used)
              ? update.used
              : undefined);
          const usage = {
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(metaUsage.outputTokens !== undefined
              ? { outputTokens: metaUsage.outputTokens }
              : {}),
            ...(metaUsage.cacheReadTokens !== undefined
              ? { cacheReadTokens: metaUsage.cacheReadTokens }
              : {}),
            ...(metaUsage.cacheWriteTokens !== undefined
              ? { cacheWriteTokens: metaUsage.cacheWriteTokens }
              : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
          };
          latestUsage = usage;
          safeEmitStream(hooks, { type: 'usage.reported', usage });
          break;
        }
        case 'config_option_update': {
          receivedConfigOptionUpdate = true;
          const nextModel = extractCurrentModelFromConfigOptions(
            update.configOptions,
          );
          if (nextModel) latestModelValue = nextModel;
          const nextEffort = extractCurrentEffortFromConfigOptions(
            update.configOptions,
          );
          if (nextEffort) latestEffortValue = nextEffort;
          break;
        }
        case 'notice': {
          const noticeText =
            `${update.title} ${update.description ?? ''}`.trim();
          const rl = detectRateLimitInfo(noticeText, {
            workspaceDir: workspaceAbs,
            dataDir: this.dataDir,
            extraSecrets: this.extraSecrets?.(),
          });
          if (rl.rateLimited) {
            const providerId = request.target.model?.providerId
              ? request.target.model.providerId
              : inferExternalProviderKey(this.backendId);
            safeEmitStream(hooks, {
              type: 'rate_limited',
              ...(rl.retryAfterMs !== undefined
                ? { retryAfterMs: rl.retryAfterMs }
                : {}),
              bucketHint: `provider:${providerId}:${request.target.authMode}`,
              ...(rl.message ? { message: rl.message } : {}),
            });
          }
          break;
        }
        default:
          break;
      }
    };

    const denyPermissionResponse = (
      options: readonly PermissionOption[],
    ): RequestPermissionResponse => {
      const rejectOnce = pickPermissionOption(options, 'reject_once');
      if (rejectOnce) {
        return {
          outcome: { outcome: 'selected', optionId: rejectOnce.optionId },
        };
      }
      const rejectAlways = pickPermissionOption(options, 'reject_always');
      if (rejectAlways) {
        return {
          outcome: { outcome: 'selected', optionId: rejectAlways.optionId },
        };
      }
      return { outcome: { outcome: 'cancelled' } };
    };

    const handlePermissionRequest = async (
      params: RequestPermissionRequest,
      rpcSignal: AbortSignal,
    ): Promise<RequestPermissionResponse> => {
      if (
        cancelRequested ||
        turnAbort.signal.aborted ||
        rpcSignal.aborted ||
        request.signal?.aborted
      ) {
        return { outcome: { outcome: 'cancelled' } };
      }

      const tc = params.toolCall;
      const toolName =
        tc.name?.trim() || tc.title?.trim() || tc.kind || 'external_tool';
      const action = tc.kind?.trim() || toolName;
      const locations = (tc.locations ?? [])
        .map(
          (loc) =>
            normalizeSafeRelativePath(loc.path, workspaceAbs) ?? loc.path,
        )
        .filter(Boolean);
      const target = locations[0] ?? tc.title?.trim() ?? toolName;

      // Fail-closed read-only guard: mutating tools under access="read" or approvalPolicy="read-only"
      // are immediately denied without ever prompting or elevating privileges.
      if (
        (effectiveAccess === 'read' ||
          request.target.approvalPolicy === 'read-only') &&
        isMutatingToolRequest(toolName, tc.kind, action)
      ) {
        return denyPermissionResponse(params.options);
      }

      // Combine turn cancel, RPC cancel, and headless permission timeout (fail-closed!).
      const combinedController = new AbortController();
      const onLinkedAbort = () => {
        if (!combinedController.signal.aborted) {
          combinedController.abort();
        }
      };
      turnAbort.signal.addEventListener('abort', onLinkedAbort, { once: true });
      rpcSignal.addEventListener('abort', onLinkedAbort, { once: true });
      request.signal?.addEventListener('abort', onLinkedAbort, { once: true });

      const timeoutGuard = buildTimeoutAbortSignal(
        combinedController.signal,
        this.permissionTimeoutMs,
      );

      try {
        const decision = await Promise.race([
          hooks.requestPermission(
            {
              requestId: `acp-perm-${tc.toolCallId || randomUUID().slice(0, 8)}`,
              toolName,
              target,
              action,
              ...(tc.title?.trim() ? { reason: tc.title.trim() } : {}),
              ...(locations.length > 1 ? { items: locations } : {}),
            },
            timeoutGuard.signal,
          ),
          new Promise<'deny'>((resolve) => {
            if (timeoutGuard.signal.aborted) {
              resolve('deny');
              return;
            }
            timeoutGuard.signal.addEventListener(
              'abort',
              () => resolve('deny'),
              {
                once: true,
              },
            );
          }),
        ]);

        // Re-verify cancellation/timeout AFTER awaiting hook: never approve a cancelled/timed-out request!
        if (
          cancelRequested ||
          turnAbort.signal.aborted ||
          rpcSignal.aborted ||
          request.signal?.aborted ||
          timeoutGuard.signal.aborted ||
          timeoutGuard.didTimeout()
        ) {
          return { outcome: { outcome: 'cancelled' } };
        }

        if (decision === 'allow-once') {
          // STRICT: NEVER select `allow_always`! Require an explicit `allow_once` option.
          const allowOnce = pickPermissionOption(params.options, 'allow_once');
          if (allowOnce) {
            return {
              outcome: { outcome: 'selected', optionId: allowOnce.optionId },
            };
          }
          // Fail-closed if agent only offered `allow_always` without `allow_once`.
          return denyPermissionResponse(params.options);
        }

        return denyPermissionResponse(params.options);
      } catch {
        return denyPermissionResponse(params.options);
      } finally {
        timeoutGuard.cleanup();
        turnAbort.signal.removeEventListener('abort', onLinkedAbort);
        rpcSignal.removeEventListener('abort', onLinkedAbort);
        request.signal?.removeEventListener('abort', onLinkedAbort);
      }
    };

    const app = createAcpClientApp({ name: `tiny-bunny-${this.backendId}` });
    app.onNotification(CLIENT_METHODS.session_update, ({ params }) => {
      handleSessionUpdate(params);
    });
    app.onRequest(
      CLIENT_METHODS.session_request_permission,
      ({ params, signal }) => handlePermissionRequest(params, signal),
    );

    const stream = ndJsonStream(bridge.writable, bridge.readable);
    const connection = app.connect(stream);
    activeConnection = connection;

    let exitConfirmed = false;

    const shutdownChildAndConfirmExit = async (): Promise<boolean> => {
      try {
        connection.close();
      } catch {
        // ignore close errors
      }
      if (!managedHandle) {
        exitConfirmed = true;
        return true;
      }
      if (managedHandle.child.stdin && !managedHandle.child.stdin.destroyed) {
        try {
          managedHandle.child.stdin.end();
        } catch {
          // ignore
        }
      }
      // Give child a brief grace window to exit naturally on EOF before forcing tree termination.
      const naturalExit = await Promise.race([
        managedHandle.exit.then(() => true),
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 500);
          timer.unref?.();
        }),
      ]);
      if (naturalExit) {
        exitConfirmed = true;
        return true;
      }
      const killed = await managedHandle.terminateTree('acp_session_shutdown');
      if (killed.confirmed) {
        exitConfirmed = true;
      }
      return killed.confirmed;
    };

    const cancelTurn = async (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      cancelRequested = true;
      if (!turnAbort.signal.aborted) {
        turnAbort.abort(new Error(reason ?? 'cancelled'));
      }
      if (!managedHandle) {
        exitConfirmed = true;
        return { confirmed: true };
      }
      const res = await managedHandle.cancel(reason ?? 'cancelled');
      if (res.confirmed) {
        exitConfirmed = true;
      }
      try {
        connection.close();
      } catch {
        // ignore
      }
      return res;
    };

    const onExternalSignalAbort = () => {
      void cancelTurn('signal_aborted');
    };
    request.signal?.addEventListener('abort', onExternalSignalAbort, {
      once: true,
    });
    // Re-check abort immediately after spawnManaged + listener registration so aborts during spawn are never lost (#355 #4).
    if (request.signal?.aborted) {
      void cancelTurn('signal_aborted');
    }

    const buildEffectiveModel = (): WorkerEffectiveModel | undefined => {
      const modelId = latestModelValue?.trim();
      if (!modelId) return undefined;
      const providerId = request.target.model?.providerId
        ? request.target.model.providerId
        : inferExternalProviderKey(this.backendId);
      return {
        providerId,
        modelId,
        ...(latestEffortValue ? { effort: latestEffortValue } : {}),
      };
    };

    const sendCancelOpts = {
      cancellationSignal: turnAbort.signal,
      stopWaitingOnCancel: true,
    } as const;

    let initResponse: InitializeResponse | undefined;

    const done = (async (): Promise<WorkerRunResult> => {
      try {
        // 1. ACP `initialize` with honest `clientCapabilities`, raced against subprocess exit
        //    and handshake timeout budget.
        const initTimeoutMs =
          this.initializeTimeoutMs ?? DEFAULT_ACP_INIT_TIMEOUT_MS;
        const initGuard = buildTimeoutAbortSignal(
          turnAbort.signal,
          initTimeoutMs,
        );
        try {
          initResponse = await Promise.race([
            connection.agent.request(
              AGENT_METHODS.initialize,
              {
                protocolVersion: PROTOCOL_VERSION,
                clientCapabilities: {
                  fs: { readTextFile: false, writeTextFile: false },
                  terminal: false,
                  plan: {},
                },
                clientInfo: {
                  name: 'tiny-bunny',
                  title: 'Tiny Bunny',
                  version: '0.1.0',
                },
              },
              {
                cancellationSignal: initGuard.signal,
                stopWaitingOnCancel: true,
              },
            ),
            managedHandle.exit.then((exit) => {
              const tail = sanitizeRedactedStderrTail(exit.stderrTail, {
                workspaceDir: workspaceAbs,
                dataDir: this.dataDir,
                extraSecrets: this.extraSecrets?.(),
              });
              throw new Error(
                `ACP subprocess exited during initialize (code=${String(exit.code)})${tail ? `: ${tail}` : ''}.`,
              );
            }),
          ]);
        } finally {
          initGuard.cleanup();
        }

        const mcpServers = filterMcpServersByCapabilities(
          parseMcpServersMetadata(request.metadata),
          initResponse.agentCapabilities,
        );
        let sessionConfigOptions:
          | readonly SessionConfigOption[]
          | null
          | undefined;
        let legacyModelsAdvertised = false;

        // 2. `session/load` (bracketed with replay suppression when supported) or `session/new`.
        const requestedSessionId = request.sessionId?.trim();
        if (
          requestedSessionId &&
          initResponse.agentCapabilities?.loadSession === true
        ) {
          activeSessionId = requestedSessionId;
          isReplayingHistory = true;
          try {
            const loaded = await connection.agent.request(
              AGENT_METHODS.session_load,
              {
                sessionId: requestedSessionId,
                cwd: workspaceAbs,
                mcpServers,
              },
              sendCancelOpts,
            );
            sessionConfigOptions =
              loaded && typeof loaded === 'object'
                ? loaded.configOptions
                : undefined;
            legacyModelsAdvertised =
              rawLegacyModelsAdvertised ||
              Boolean(
                loaded &&
                  typeof loaded === 'object' &&
                  'models' in (loaded as Record<string, unknown>),
              );
          } finally {
            isReplayingHistory = false;
          }
        } else {
          const created: NewSessionResponse = await connection.agent.request(
            AGENT_METHODS.session_new,
            {
              cwd: workspaceAbs,
              mcpServers,
            },
            sendCancelOpts,
          );
          activeSessionId = created.sessionId;
          sessionConfigOptions = created.configOptions;
          legacyModelsAdvertised =
            rawLegacyModelsAdvertised ||
            Boolean('models' in (created as Record<string, unknown>));
        }

        if (!receivedConfigOptionUpdate) {
          const initialModel =
            extractCurrentModelFromConfigOptions(sessionConfigOptions);
          if (initialModel) latestModelValue = initialModel;
          const initialEffort =
            extractCurrentEffortFromConfigOptions(sessionConfigOptions);
          if (initialEffort) latestEffortValue = initialEffort;
        }

        // 3. Unified config/model/mode negotiation with monotonic revision guard and graceful
        //    `-32601` / `-32602` fallback across `set_config_option`, `set_model`, `set_mode` (#343 #6).
        const trySetConfigOption = async (
          configId: string,
          value: string,
        ): Promise<'applied' | 'method_not_found' | 'unsupported'> => {
          if (!activeSessionId) return 'unsupported';
          const rev = ++configWriteRevision;
          try {
            const updated = await connection.agent.request(
              AGENT_METHODS.session_set_config_option,
              {
                sessionId: activeSessionId,
                configId,
                value,
              },
              sendCancelOpts,
            );
            if (rev === configWriteRevision) {
              sessionConfigOptions = updated.configOptions;
              const nextModel =
                extractCurrentModelFromConfigOptions(sessionConfigOptions);
              if (nextModel) latestModelValue = nextModel;
              const nextEffort =
                extractCurrentEffortFromConfigOptions(sessionConfigOptions);
              if (nextEffort) latestEffortValue = nextEffort;
            }
            return 'applied';
          } catch (error) {
            const code = getJsonRpcErrorCode(error);
            if (code === -32601) return 'method_not_found';
            if (code === -32602) return 'unsupported';
            throw error;
          }
        };

        const tryLegacySetModelIfAdvertised = async (
          modelId: string,
        ): Promise<boolean> => {
          if (!activeSessionId || !legacyModelsAdvertised) return false;
          try {
            await connection.agent.request<
              unknown,
              { sessionId: string; modelId: string }
            >(
              'session/set_model',
              { sessionId: activeSessionId, modelId },
              sendCancelOpts,
            );
            latestModelValue = modelId;
            return true;
          } catch (error) {
            const code = getJsonRpcErrorCode(error);
            if (code === -32601 || code === -32602) {
              return false;
            }
            throw error;
          }
        };

        const tryLegacySetMode = async (modeId: string): Promise<boolean> => {
          if (!activeSessionId) return false;
          try {
            await connection.agent.request(
              AGENT_METHODS.session_set_mode,
              { sessionId: activeSessionId, modeId },
              sendCancelOpts,
            );
            return true;
          } catch (error) {
            const code = getJsonRpcErrorCode(error);
            if (code === -32601 || code === -32602) {
              return false;
            }
            throw error;
          }
        };

        if (request.target.model?.modelId && activeSessionId) {
          const modelOpt = findConfigOption(
            sessionConfigOptions,
            ['model'],
            ['model', 'model_id'],
          );
          if (modelOpt && modelOpt.type === 'select') {
            const targetVal = resolveModelConfigValue(
              modelOpt,
              request.target.model,
            );
            if (modelOpt.currentValue !== targetVal) {
              const status = await trySetConfigOption(modelOpt.id, targetVal);
              if (status === 'applied') {
                latestModelValue = targetVal;
              } else if (status === 'method_not_found') {
                await tryLegacySetModelIfAdvertised(
                  request.target.model.modelId,
                );
              }
            }
          } else if (
            !sessionConfigOptions ||
            sessionConfigOptions.length === 0
          ) {
            const status = await trySetConfigOption(
              'model',
              request.target.model.modelId,
            );
            if (status === 'applied') {
              latestModelValue = request.target.model.modelId;
            } else if (status === 'method_not_found') {
              await tryLegacySetModelIfAdvertised(request.target.model.modelId);
            }
          }
        }

        if (request.target.model?.effort && activeSessionId) {
          const effortOpt = findConfigOption(
            sessionConfigOptions,
            ['thought_level'],
            ['thought_level', 'effort', 'reasoning_effort', 'reasoning'],
          );
          if (effortOpt && effortOpt.type === 'select') {
            if (effortOpt.currentValue !== request.target.model.effort) {
              const status = await trySetConfigOption(
                effortOpt.id,
                request.target.model.effort,
              );
              if (status === 'applied') {
                latestEffortValue = request.target.model.effort;
              }
            }
          } else if (
            !sessionConfigOptions ||
            sessionConfigOptions.length === 0
          ) {
            await trySetConfigOption(
              'thought_level',
              request.target.model.effort,
            );
          }
        }

        // Enforce read-only / `#plan` URI mode FAIL-CLOSED when `effectiveAccess === 'read'`
        // or `approvalPolicy === 'read-only'` (WP-A2). If the agent neither declares a read-only/plan
        // mode nor confirms switching into it, refuse to run immediately with `READ_ONLY_UNENFORCEABLE`.
        if (
          activeSessionId &&
          (effectiveAccess === 'read' ||
            request.target.approvalPolicy === 'read-only')
        ) {
          let readOnlyEnforced = false;
          const modeOpt = findConfigOption(
            sessionConfigOptions,
            ['mode'],
            ['mode', 'permission_mode'],
          );
          if (modeOpt && modeOpt.type === 'select') {
            const readModeCandidate = findMatchingOptionValue(
              modeOpt,
              (val, name) => isPlanOrReadOnlyModeChoice(val, name),
            );
            if (readModeCandidate) {
              if (modeOpt.currentValue === readModeCandidate) {
                readOnlyEnforced = true;
              } else {
                const status = await trySetConfigOption(
                  modeOpt.id,
                  readModeCandidate,
                );
                if (status === 'applied') {
                  const refreshedModeOpt = findConfigOption(
                    sessionConfigOptions,
                    ['mode'],
                    ['mode', 'permission_mode'],
                  );
                  if (
                    refreshedModeOpt?.type === 'select' &&
                    typeof refreshedModeOpt.currentValue === 'string' &&
                    isPlanOrReadOnlyModeChoice(refreshedModeOpt.currentValue)
                  ) {
                    readOnlyEnforced = true;
                  }
                } else if (status === 'method_not_found') {
                  readOnlyEnforced = await tryLegacySetMode(readModeCandidate);
                }
              }
            }
          } else {
            const legacyReadMode = rawLegacyModes.find((m) =>
              isPlanOrReadOnlyModeChoice(m.id, m.name),
            );
            if (legacyReadMode) {
              if (
                rawLegacyCurrentModeId &&
                isPlanOrReadOnlyModeChoice(rawLegacyCurrentModeId)
              ) {
                readOnlyEnforced = true;
              } else {
                readOnlyEnforced = await tryLegacySetMode(legacyReadMode.id);
              }
            }
          }

          if (!readOnlyEnforced) {
            const shutdownOk = await shutdownChildAndConfirmExit();
            const baseErr = `READ_ONLY_UNENFORCEABLE: ACP backend "${this.backendId}" does not advertise or failed to switch into a read-only/plan mode; refusing to run under access="read".`;
            const finalErr =
              !shutdownOk && !exitConfirmed
                ? `UNCONFIRMED_PROCESS_EXIT: ${baseErr}`
                : baseErr;
            safeEmitStream(hooks, {
              type: 'turn.finished',
              status: 'failed',
              error: finalErr,
            });
            return {
              runId: request.runId,
              status: 'failed',
              error: finalErr,
              errorCode: 'READ_ONLY_UNENFORCEABLE',
              ...(activeSessionId ? { sessionId: activeSessionId } : {}),
              ...(buildEffectiveModel()
                ? { effectiveModel: buildEffectiveModel() }
                : {}),
              ...(latestUsage ? { usage: latestUsage } : {}),
            };
          }
        }

        safeEmitStream(hooks, {
          type: 'session.ready',
          sessionId: activeSessionId,
          ...(latestModelValue ? { model: latestModelValue } : {}),
        });

        // 4. `session/prompt`
        const promptResult: PromptResponse = await connection.agent.request(
          AGENT_METHODS.session_prompt,
          {
            sessionId: activeSessionId,
            prompt: [{ type: 'text', text: request.prompt }],
          },
          sendCancelOpts,
        );

        const shutdownConfirmed = await shutdownChildAndConfirmExit();

        const finalText = accumulatedText.trim();
        const effectiveModel = buildEffectiveModel();

        if (!shutdownConfirmed && !exitConfirmed) {
          const error =
            'UNCONFIRMED_PROCESS_EXIT: ACP subprocess exit was not confirmed after turn completion.';
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: 'failed',
            ...(finalText ? { text: finalText } : {}),
            error,
          });
          return {
            runId: request.runId,
            status: 'failed',
            ...(finalText ? { text: finalText } : {}),
            error,
            ...(activeSessionId ? { sessionId: activeSessionId } : {}),
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }

        if (cancelRequested || promptResult.stopReason === 'cancelled') {
          safeEmitStream(hooks, { type: 'turn.finished', status: 'aborted' });
          return {
            runId: request.runId,
            status: 'aborted',
            ...(finalText ? { text: finalText } : {}),
            ...(activeSessionId ? { sessionId: activeSessionId } : {}),
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }

        if (promptResult.stopReason === 'end_turn') {
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: 'completed',
            ...(finalText ? { text: finalText } : {}),
          });
          return {
            runId: request.runId,
            status: 'completed',
            ...(finalText ? { text: finalText } : {}),
            ...(activeSessionId ? { sessionId: activeSessionId } : {}),
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }

        const stopErr = `ACP turn stopped with reason "${promptResult.stopReason}".`;
        safeEmitStream(hooks, {
          type: 'turn.finished',
          status: 'failed',
          ...(finalText ? { text: finalText } : {}),
          error: stopErr,
        });
        return {
          runId: request.runId,
          status: 'failed',
          ...(finalText ? { text: finalText } : {}),
          error: stopErr,
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          ...(effectiveModel ? { effectiveModel } : {}),
          ...(latestUsage ? { usage: latestUsage } : {}),
        };
      } catch (error) {
        if (cancelRequested || turnAbort.signal.aborted) {
          const confirmed =
            exitConfirmed || (await shutdownChildAndConfirmExit());
          if (!confirmed) {
            const errMsg =
              'UNCONFIRMED_PROCESS_EXIT: ACP turn cancellation was not confirmed; subprocess tree termination remains pending.';
            safeEmitStream(hooks, {
              type: 'turn.finished',
              status: 'failed',
              ...(accumulatedText.trim()
                ? { text: accumulatedText.trim() }
                : {}),
              error: errMsg,
            });
            return {
              runId: request.runId,
              status: 'failed',
              error: errMsg,
              ...(accumulatedText.trim()
                ? { text: accumulatedText.trim() }
                : {}),
              ...(activeSessionId ? { sessionId: activeSessionId } : {}),
              ...(buildEffectiveModel()
                ? { effectiveModel: buildEffectiveModel() }
                : {}),
              ...(latestUsage ? { usage: latestUsage } : {}),
            };
          }
          safeEmitStream(hooks, { type: 'turn.finished', status: 'aborted' });
          return {
            runId: request.runId,
            status: 'aborted',
            ...(accumulatedText.trim() ? { text: accumulatedText.trim() } : {}),
            ...(activeSessionId ? { sessionId: activeSessionId } : {}),
            ...(buildEffectiveModel()
              ? { effectiveModel: buildEffectiveModel() }
              : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }

        const catchShutdownConfirmed = await shutdownChildAndConfirmExit();

        const rpcCode = getJsonRpcErrorCode(error);
        const rawMessage =
          error instanceof Error ? error.message : String(error);

        let sanitizedError: string;
        // Classify standard ACP `-32000` AND Gemini dialect HTTP `401` as `AUTH_REQUIRED` (#343 #5).
        if (rpcCode === -32000 || rpcCode === 401) {
          sanitizedError = classifyAuthRequiredError(
            this.backendId,
            initResponse,
            error,
          );
        } else {
          const redactOpts = {
            workspaceDir: workspaceAbs,
            dataDir: this.dataDir,
            extraSecrets: this.extraSecrets?.(),
          };
          const rl = detectRateLimitInfo(rawMessage, redactOpts);
          if (rpcCode === 429 || rl.rateLimited) {
            const providerId = request.target.model?.providerId
              ? request.target.model.providerId
              : inferExternalProviderKey(this.backendId);
            safeEmitStream(hooks, {
              type: 'rate_limited',
              ...(rl.retryAfterMs !== undefined
                ? { retryAfterMs: rl.retryAfterMs }
                : {}),
              bucketHint: `provider:${providerId}:${request.target.authMode}`,
              ...(rl.message
                ? { message: rl.message }
                : { message: 'ACP backend returned rate limit (429).' }),
            });
          }
          sanitizedError =
            sanitizeRedactedStderrTail(rawMessage, redactOpts) ??
            redactWorkerText(rawMessage, redactOpts);
          // On POSIX/Linux, stdout EOF ("ACP connection closed") can arrive before
          // child `close` settles `managedHandle.exit` during `initialize`. Because
          // `shutdownChildAndConfirmExit()` above has already drained stderr, attach
          // the pre-truncation redacted stderr tail when missing.
          if (
            !initResponse &&
            !/ACP subprocess exited during initialize/u.test(rawMessage)
          ) {
            const stderrTail = sanitizeRedactedStderrTail(
              managedHandle.getStderrTail().text,
              redactOpts,
            );
            if (stderrTail && !sanitizedError.includes(stderrTail)) {
              sanitizedError = `${sanitizedError}: ${stderrTail}`;
            }
          }
        }
        if (!catchShutdownConfirmed && !exitConfirmed) {
          sanitizedError = `UNCONFIRMED_PROCESS_EXIT: ${sanitizedError}`;
        }

        safeEmitStream(hooks, {
          type: 'turn.finished',
          status: 'failed',
          error: sanitizedError,
        });
        return {
          runId: request.runId,
          status: 'failed',
          error: sanitizedError,
          ...(accumulatedText.trim() ? { text: accumulatedText.trim() } : {}),
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          ...(buildEffectiveModel()
            ? { effectiveModel: buildEffectiveModel() }
            : {}),
          ...(latestUsage ? { usage: latestUsage } : {}),
        };
      } finally {
        request.signal?.removeEventListener('abort', onExternalSignalAbort);
        if (exitConfirmed) {
          this.activeHandles.delete(request.runId);
        }
      }
    })();

    const runHandle: WorkerRunHandle = {
      runId: request.runId,
      get sessionId() {
        return activeSessionId;
      },
      done,
      cancel: async (reason?: string) => {
        const res = await cancelTurn(reason);
        if (res.confirmed) {
          this.activeHandles.delete(request.runId);
          await done.catch(() => undefined);
        }
        return res;
      },
    };
    this.activeHandles.set(request.runId, runHandle);
    return runHandle;
  }

  async dispose(reason = 'adapter_disposed'): Promise<void> {
    this.disposed = true;
    const entries = [...this.activeHandles.entries()];
    await Promise.allSettled(
      entries.map(async ([runId, handle]) => {
        const res = await handle.cancel(reason);
        if (res.confirmed) {
          this.activeHandles.delete(runId);
        }
      }),
    );
  }
}
