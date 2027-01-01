import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { HttpError } from '../../server/validation.js';
import type {
  AdapterStreamEvent,
  AdapterUsageReport,
  ExternalAgentAdapter,
  ExternalTurnRequest,
  ExternalWorkerProbe,
  ProcessOwnership,
  WaitingSlotPolicy,
  WorkerDriverHooks,
  WorkerEffectiveModel,
  WorkerRunHandle,
  WorkerRunResult,
} from '../contracts.js';
import {
  BoundedByteRingBuffer,
  type ManagedProcessHandle,
  type WindowsSafeProcessManager,
} from '../process-manager.js';
import {
  assertClaudeCompliance,
  assertSafeExtraArgsForBackend,
  assertValidModelSpecForBackend,
  BoundedLineSplitter,
  buildChildEnvHygienePatch,
  buildTimeoutAbortSignal,
  DEFAULT_ACP_INIT_TIMEOUT_MS,
  DEFAULT_DIAGNOSTIC_RING_BYTES,
  DEFAULT_PERMISSION_TIMEOUT_MS,
  detectRateLimitInfo,
  type ExternalCommandOverride,
  getDefaultPassthroughEnvKeysForBackend,
  isMutatingToolRequest,
  mergeAdapterEnv,
  probeExternalCommand,
  redactWorkerText,
  resolveEffectiveAccess,
  resolveEffectiveProcessEnv,
  sanitizeRedactedStderrTail,
  validateOptionalMaxBudgetUsd,
} from './common.js';

export const DEFAULT_CLAUDE_MAX_TURNS = 25;

const SAFE_CLAUDE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

function validateClaudeResumeSessionId(
  rawSessionId: string | undefined,
): string | undefined {
  const trimmed = rawSessionId?.trim();
  if (!trimmed) return undefined;
  if (!SAFE_CLAUDE_SESSION_ID_RE.test(trimmed)) {
    throw new HttpError(
      400,
      'INVALID_SESSION_ID',
      `Invalid Claude sessionId "${rawSessionId}": must match ${SAFE_CLAUDE_SESSION_ID_RE.source} and must not start with "-".`,
    );
  }
  return trimmed;
}

export interface ClaudeBareAdapterOptions {
  readonly processManager: WindowsSafeProcessManager;
  readonly commandOverride?: ExternalCommandOverride;
  readonly defaultMaxTurns?: number;
  readonly defaultMaxBudgetUsd?: number;
  readonly cancelGraceMs?: number;
  readonly initializeTimeoutMs?: number;
  readonly permissionTimeoutMs?: number;
  readonly dataDir?: string;
  readonly extraSecrets?: () => readonly string[];
  readonly onFilteredStdoutLine?: (line: string) => void;
}

function safeEmitStream(
  hooks: WorkerDriverHooks,
  event: AdapterStreamEvent,
): void {
  try {
    hooks.onStreamEvent?.(event);
  } catch {
    // Isolate observer exceptions.
  }
}

function parsePositiveNumber(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const val = Number.parseFloat(raw.trim());
  return Number.isFinite(val) && val > 0 ? val : undefined;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const val = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(val) && val > 0 ? val : undefined;
}

function parseClaudeUsage(
  rawUsage: unknown,
  totalCostUsd?: unknown,
): AdapterUsageReport | undefined {
  const rec =
    rawUsage && typeof rawUsage === 'object' && !Array.isArray(rawUsage)
      ? (rawUsage as Record<string, unknown>)
      : undefined;
  const inputTokens =
    typeof rec?.input_tokens === 'number' ? rec.input_tokens : undefined;
  const outputTokens =
    typeof rec?.output_tokens === 'number' ? rec.output_tokens : undefined;
  const cacheReadTokens =
    typeof rec?.cache_read_input_tokens === 'number'
      ? rec.cache_read_input_tokens
      : undefined;
  const cacheWriteTokens =
    typeof rec?.cache_creation_input_tokens === 'number'
      ? rec.cache_creation_input_tokens
      : undefined;
  const costUsd =
    typeof totalCostUsd === 'number' && Number.isFinite(totalCostUsd)
      ? totalCostUsd
      : typeof rec?.total_cost_usd === 'number' &&
          Number.isFinite(rec.total_cost_usd)
        ? rec.total_cost_usd
        : undefined;

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/**
 * Phase 2 Native Claude Code `--bare` BYOK streaming runner (`native:claude-sdk`):
 * - Strictly enforces Anthropic Feb 2026 ToS red line: ALWAYS passes `--bare` and requires
 *   BYOK `ANTHROPIC_API_KEY` (`authMode: 'api-key'`) or cloud IAM (`bedrock`/`vertex`/`foundry`),
 *   HARD-REJECTING `authMode === 'local-cli-session'` consumer Pro/Max OAuth!
 * - Uses bidirectional `--input-format stream-json --output-format stream-json --verbose`.
 * - Enforces a Core turn-count circuit breaker (since Claude 2.1.x CLI has no `--max-turns`).
 * - Supports `--model`, `--effort`, `--max-budget-usd`, reverse permission control requests,
 *   and `per-run` confirmed tree-kill cancellation via `WindowsSafeProcessManager`.
 */
export class ClaudeBareAdapter implements ExternalAgentAdapter {
  readonly backendId = 'native:claude-sdk' as const;
  readonly waitingSlotPolicy: WaitingSlotPolicy = 'release-llm-keep-process';
  readonly processOwnership: ProcessOwnership = 'per-run';
  readonly passthroughEnvKeys: readonly string[];

  private readonly processManager: WindowsSafeProcessManager;
  private readonly commandOverride?: ExternalCommandOverride;
  private readonly defaultMaxTurns: number;
  private readonly defaultMaxBudgetUsd?: number;
  private readonly cancelGraceMs: number;
  private readonly initializeTimeoutMs: number;
  private readonly permissionTimeoutMs: number;
  private readonly dataDir?: string;
  private readonly extraSecrets?: () => readonly string[];
  private readonly onFilteredStdoutLine?: (line: string) => void;
  private readonly activeHandles = new Map<string, WorkerRunHandle>();
  private disposed = false;

  constructor(options: ClaudeBareAdapterOptions) {
    this.processManager = options.processManager;
    this.commandOverride = options.commandOverride;
    this.passthroughEnvKeys = getDefaultPassthroughEnvKeysForBackend(
      this.backendId,
    );
    this.defaultMaxTurns = Math.max(
      1,
      Math.trunc(options.defaultMaxTurns ?? DEFAULT_CLAUDE_MAX_TURNS),
    );
    this.defaultMaxBudgetUsd = validateOptionalMaxBudgetUsd(
      options.defaultMaxBudgetUsd,
      'defaultMaxBudgetUsd',
    );
    this.cancelGraceMs = options.cancelGraceMs ?? 3_000;
    this.initializeTimeoutMs =
      options.initializeTimeoutMs ?? DEFAULT_ACP_INIT_TIMEOUT_MS;
    this.permissionTimeoutMs =
      options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    this.dataDir = options.dataDir;
    this.extraSecrets = options.extraSecrets;
    this.onFilteredStdoutLine = options.onFilteredStdoutLine;
  }

  async probe(signal?: AbortSignal): Promise<ExternalWorkerProbe> {
    const command = this.commandOverride?.command ?? 'claude';
    return probeExternalCommand({
      backendId: this.backendId,
      command,
      processManager: this.processManager,
      supportsDynamicModel: true,
      supportsEffort: true,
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
        'ClaudeBareAdapter has been disposed.',
      );
    }
    if (request.target.backendId !== this.backendId) {
      throw new HttpError(
        400,
        'ADAPTER_BACKEND_MISMATCH',
        `ClaudeBareAdapter cannot execute backend "${request.target.backendId}".`,
      );
    }
    if (request.signal?.aborted) {
      throw new HttpError(
        499,
        'TURN_ABORTED',
        `Claude turn "${request.runId}" was aborted before launch.`,
      );
    }

    const effectiveAccess = resolveEffectiveAccess(
      request.access,
      request.target.access,
    );
    const effectiveEnv = resolveEffectiveProcessEnv(this.commandOverride?.env);

    // COMPLIANCE RED LINE: hard-reject `local-cli-session` and require BYOK / cloud IAM.
    const compliance = assertClaudeCompliance(
      this.backendId,
      request.target.authMode,
      effectiveEnv,
    );

    const validatedExtraArgs = assertSafeExtraArgsForBackend(
      this.backendId,
      request.target.extraArgs,
    );
    const validatedModel = assertValidModelSpecForBackend(
      this.backendId,
      request.target.model,
    );

    const maxTurns =
      parsePositiveInt(request.metadata?.maxTurns) ?? this.defaultMaxTurns;
    const maxBudgetUsd =
      parsePositiveNumber(request.metadata?.budgetCapUsd) ??
      this.defaultMaxBudgetUsd;

    const resumeSessionId = validateClaudeResumeSessionId(request.sessionId);

    const command = this.commandOverride?.command ?? 'claude';
    const baseArgs = this.commandOverride?.baseArgs ?? [];
    const spawnArgs: string[] = [
      ...baseArgs,
      '-p',
      '--bare',
      '--input-format=stream-json',
      '--output-format=stream-json',
      '--permission-prompt-tool=stdio',
      '--verbose',
    ];

    if (resumeSessionId) {
      spawnArgs.push(`--resume=${resumeSessionId}`);
    }
    if (validatedModel?.modelId) {
      spawnArgs.push(`--model=${validatedModel.modelId}`);
    }
    if (validatedModel?.effort) {
      spawnArgs.push(`--effort=${validatedModel.effort}`);
    }
    if (maxBudgetUsd !== undefined) {
      spawnArgs.push(`--max-budget-usd=${maxBudgetUsd}`);
    }
    if (
      effectiveAccess === 'read' ||
      request.target.approvalPolicy === 'read-only'
    ) {
      spawnArgs.push(
        '--permission-mode=plan',
        '--disallowedTools=Edit,Write,NotebookEdit,MultiEdit,TodoWrite,Bash',
      );
    }
    for (const extra of validatedExtraArgs) {
      spawnArgs.push(extra);
    }

    const childEnv = mergeAdapterEnv(
      buildChildEnvHygienePatch(),
      this.commandOverride?.env,
      compliance.envPatch,
    );
    const workspaceAbs = path.resolve(request.workspaceDir);
    const diagnosticRing = new BoundedByteRingBuffer(
      DEFAULT_DIAGNOSTIC_RING_BYTES,
    );

    const turnAbort = new AbortController();
    let cancelRequested = false;
    let circuitBreakerError: string | undefined;
    let sessionId: string | undefined = request.sessionId?.trim() || undefined;
    let modelId: string | undefined = validatedModel?.modelId;
    let streamedText = '';
    let finalResultText: string | undefined;
    let resultError: string | undefined;
    let latestUsage: AdapterUsageReport | undefined;
    let turnCount = 0;
    let sawStreamDeltaInCurrentTurn = false;
    const toolNames = new Map<string, string>();
    let managedHandle: ManagedProcessHandle | undefined;

    const writeStdinJson = (payload: unknown): void => {
      const stdin = managedHandle?.child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return;
      try {
        stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      } catch {
        // Ignore EPIPE when child has already exited.
      }
    };

    const endChildStdin = (): void => {
      const stdin = managedHandle?.child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return;
      try {
        stdin.end();
      } catch {
        // ignore
      }
    };

    const handleControlRequest = async (
      msg: Record<string, unknown>,
    ): Promise<void> => {
      const requestId = String(msg.request_id ?? randomUUID().slice(0, 8));
      const reqObj =
        msg.request && typeof msg.request === 'object'
          ? (msg.request as Record<string, unknown>)
          : {};
      const subtype = String(reqObj.subtype ?? '');

      if (subtype !== 'can_use_tool') {
        writeStdinJson({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: requestId,
            error: `Unsupported control_request subtype "${subtype}".`,
          },
        });
        return;
      }

      const toolName = String(reqObj.tool_name ?? 'tool');
      const input =
        reqObj.input && typeof reqObj.input === 'object'
          ? (reqObj.input as Record<string, unknown>)
          : {};
      const target =
        typeof input.file_path === 'string'
          ? input.file_path
          : typeof input.path === 'string'
            ? input.path
            : typeof input.command === 'string'
              ? input.command
              : toolName;

      const replyDeny = (reasonText: string) => {
        writeStdinJson({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: {
              behavior: 'deny',
              message: reasonText,
            },
          },
        });
      };

      if (
        cancelRequested ||
        turnAbort.signal.aborted ||
        request.signal?.aborted
      ) {
        replyDeny('Turn was cancelled.');
        return;
      }

      if (
        (effectiveAccess === 'read' ||
          request.target.approvalPolicy === 'read-only') &&
        isMutatingToolRequest(toolName)
      ) {
        replyDeny('Mutating tool denied under read-only access policy.');
        return;
      }

      const timeoutGuard = buildTimeoutAbortSignal(
        turnAbort.signal,
        this.permissionTimeoutMs,
      );
      try {
        const decision = await Promise.race([
          hooks.requestPermission(
            {
              requestId: `claude-perm-${requestId}`,
              toolName,
              target,
              action: toolName,
              ...(typeof reqObj.description === 'string' &&
              reqObj.description.trim()
                ? { reason: reqObj.description.trim() }
                : {}),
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

        if (
          cancelRequested ||
          turnAbort.signal.aborted ||
          timeoutGuard.signal.aborted ||
          timeoutGuard.didTimeout()
        ) {
          replyDeny('Permission request cancelled or timed out.');
          return;
        }

        if (decision === 'allow-once') {
          writeStdinJson({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: requestId,
              response: {
                behavior: 'allow',
                updatedInput: input,
              },
            },
          });
          return;
        }
        replyDeny('Denied by host permission gate.');
      } catch {
        replyDeny('Permission gate error (fail-closed).');
      } finally {
        timeoutGuard.cleanup();
      }
    };

    const emitRateLimit = (text: string, retryAfterMs?: number): void => {
      const redactOpts = {
        workspaceDir: workspaceAbs,
        dataDir: this.dataDir,
        extraSecrets: this.extraSecrets?.(),
      };
      const detected = detectRateLimitInfo(text, redactOpts);
      const providerId = validatedModel?.providerId ?? 'anthropic';
      safeEmitStream(hooks, {
        type: 'rate_limited',
        ...(retryAfterMs !== undefined
          ? { retryAfterMs }
          : detected.retryAfterMs !== undefined
            ? { retryAfterMs: detected.retryAfterMs }
            : {}),
        bucketHint: `provider:${providerId}:${request.target.authMode}`,
        message:
          detected.message ??
          redactWorkerText(text, redactOpts)
            .replace(/[\r\n\0]+/gu, ' ')
            .slice(0, 240),
      });
    };

    const initRequestId = `claude-init-${randomUUID().slice(0, 8)}`;
    let resolveInitHandshake:
      | ((
          outcome:
            | { readonly ok: true }
            | { readonly ok: false; readonly error: string },
        ) => void)
      | undefined;
    let initHandshakeSettled = false;
    const initHandshakePromise = new Promise<
      { readonly ok: true } | { readonly ok: false; readonly error: string }
    >((resolve) => {
      resolveInitHandshake = (outcome) => {
        if (initHandshakeSettled) return;
        initHandshakeSettled = true;
        resolve(outcome);
      };
    });

    const handleNdjsonLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        diagnosticRing.append(Buffer.from(`${trimmed}\n`, 'utf8'));
        this.onFilteredStdoutLine?.(trimmed);
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        diagnosticRing.append(Buffer.from(`${trimmed}\n`, 'utf8'));
        this.onFilteredStdoutLine?.(trimmed);
        return;
      }

      const msg = parsed as Record<string, unknown>;
      const msgType = String(msg.type ?? '');

      if (msgType === 'system') {
        if (typeof msg.session_id === 'string' && msg.session_id.trim()) {
          sessionId = msg.session_id.trim();
        }
        if (typeof msg.model === 'string' && msg.model.trim()) {
          modelId = msg.model.trim();
        }
        if (sessionId) {
          safeEmitStream(hooks, {
            type: 'session.ready',
            sessionId,
            ...(modelId ? { model: modelId } : {}),
          });
        }
        return;
      }

      if (msgType === 'stream_event') {
        const inner =
          msg.event && typeof msg.event === 'object'
            ? (msg.event as Record<string, unknown>)
            : undefined;
        const delta =
          inner?.delta && typeof inner.delta === 'object'
            ? (inner.delta as Record<string, unknown>)
            : undefined;
        if (
          delta?.type === 'thinking_delta' &&
          typeof delta.thinking === 'string'
        ) {
          sawStreamDeltaInCurrentTurn = true;
          safeEmitStream(hooks, {
            type: 'thinking.delta',
            text: delta.thinking,
          });
        } else if (
          delta?.type === 'text_delta' &&
          typeof delta.text === 'string'
        ) {
          sawStreamDeltaInCurrentTurn = true;
          streamedText += delta.text;
          safeEmitStream(hooks, { type: 'text.delta', text: delta.text });
        }
        return;
      }

      if (msgType === 'assistant') {
        turnCount += 1;
        if (turnCount > maxTurns && !circuitBreakerError) {
          circuitBreakerError = `CIRCUIT_BREAKER_MAX_TURNS: Claude turn exceeded Core safety ceiling (${maxTurns} turns).`;
          if (!turnAbort.signal.aborted) {
            turnAbort.abort(new Error(circuitBreakerError));
          }
          void managedHandle?.cancel('max_turns_circuit_breaker');
          return;
        }

        const message =
          msg.message && typeof msg.message === 'object'
            ? (msg.message as Record<string, unknown>)
            : undefined;
        const content = Array.isArray(message?.content) ? message.content : [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (
            b.type === 'thinking' &&
            typeof b.thinking === 'string' &&
            !sawStreamDeltaInCurrentTurn
          ) {
            safeEmitStream(hooks, { type: 'thinking.delta', text: b.thinking });
          } else if (
            b.type === 'text' &&
            typeof b.text === 'string' &&
            !sawStreamDeltaInCurrentTurn
          ) {
            streamedText += b.text;
            safeEmitStream(hooks, { type: 'text.delta', text: b.text });
          } else if (b.type === 'tool_use') {
            const toolCallId = String(b.id ?? randomUUID().slice(0, 8));
            const toolName = String(b.name ?? 'tool');
            toolNames.set(toolCallId, toolName);
            let inputSummary: string | undefined;
            if (b.input !== undefined) {
              try {
                inputSummary = JSON.stringify(b.input).slice(0, 240);
              } catch {
                // ignore
              }
            }
            safeEmitStream(hooks, {
              type: 'tool.started',
              toolCallId,
              toolName,
              ...(inputSummary ? { inputSummary } : {}),
            });
          }
        }
        sawStreamDeltaInCurrentTurn = false;
        const usage = parseClaudeUsage(message?.usage);
        if (usage) {
          latestUsage = usage;
          safeEmitStream(hooks, { type: 'usage.reported', usage });
        }
        return;
      }

      if (msgType === 'user') {
        const message =
          msg.message && typeof msg.message === 'object'
            ? (msg.message as Record<string, unknown>)
            : undefined;
        const content = Array.isArray(message?.content) ? message.content : [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type !== 'tool_result') continue;
          const toolCallId = String(b.tool_use_id ?? 'claude-tool');
          const toolName = toolNames.get(toolCallId) ?? 'tool';
          const outText =
            typeof b.content === 'string'
              ? b.content
              : Array.isArray(b.content)
                ? b.content
                    .map((item) =>
                      item &&
                      typeof item === 'object' &&
                      typeof (item as { text?: unknown }).text === 'string'
                        ? (item as { text: string }).text
                        : '',
                    )
                    .filter(Boolean)
                    .join('\n')
                : '';
          if (outText) {
            safeEmitStream(hooks, {
              type: 'tool.output',
              toolCallId,
              chunk: outText,
            });
          }
          safeEmitStream(hooks, {
            type: 'tool.finished',
            toolCallId,
            toolName,
            ok: b.is_error !== true,
            ...(outText ? { outputSummary: outText.slice(0, 240) } : {}),
          });
        }
        return;
      }

      if (msgType === 'control_request') {
        void handleControlRequest(msg);
        return;
      }

      if (msgType === 'control_response') {
        const respObj =
          msg.response && typeof msg.response === 'object'
            ? (msg.response as Record<string, unknown>)
            : {};
        const respReqId = String(respObj.request_id ?? msg.request_id ?? '');
        if (respReqId === initRequestId) {
          const subtype = String(respObj.subtype ?? '');
          if (subtype === 'success') {
            resolveInitHandshake?.({ ok: true });
          } else {
            const errMsg =
              typeof respObj.error === 'string' && respObj.error.trim()
                ? respObj.error.trim()
                : `Claude control initialize failed (subtype=${subtype || 'unknown'}).`;
            resolveInitHandshake?.({ ok: false, error: errMsg });
          }
        }
        return;
      }

      if (msgType === 'rate_limit_event') {
        const retryMs =
          typeof msg.retry_after_ms === 'number' &&
          Number.isFinite(msg.retry_after_ms)
            ? msg.retry_after_ms
            : typeof msg.retry_after_seconds === 'number' &&
                Number.isFinite(msg.retry_after_seconds)
              ? Math.trunc(msg.retry_after_seconds * 1_000)
              : undefined;
        const errMsg =
          typeof msg.message === 'string'
            ? msg.message
            : 'Claude rate limit exceeded (429)';
        emitRateLimit(errMsg, retryMs);
        return;
      }

      if (msgType === 'error') {
        const errText =
          typeof msg.error === 'string'
            ? msg.error
            : typeof msg.message === 'string'
              ? msg.message
              : 'Claude stream error';
        if (detectRateLimitInfo(errText).rateLimited) {
          emitRateLimit(errText);
        }
        const redactOpts = {
          workspaceDir: workspaceAbs,
          dataDir: this.dataDir,
          extraSecrets: this.extraSecrets?.(),
        };
        resultError =
          sanitizeRedactedStderrTail(errText, redactOpts) ??
          redactWorkerText(errText, redactOpts);
        return;
      }

      if (msgType === 'result') {
        if (typeof msg.session_id === 'string' && msg.session_id.trim()) {
          sessionId = msg.session_id.trim();
        }
        const usage = parseClaudeUsage(msg.usage, msg.total_cost_usd);
        if (usage) {
          latestUsage = usage;
          safeEmitStream(hooks, { type: 'usage.reported', usage });
        }
        if (msg.is_error === true) {
          const rawErr =
            typeof msg.result === 'string' && msg.result.trim()
              ? msg.result.trim()
              : typeof msg.error === 'string' && msg.error.trim()
                ? msg.error.trim()
                : 'Claude turn reported an error.';
          if (detectRateLimitInfo(rawErr).rateLimited) {
            emitRateLimit(rawErr);
          }
          const redactOpts = {
            workspaceDir: workspaceAbs,
            dataDir: this.dataDir,
            extraSecrets: this.extraSecrets?.(),
          };
          resultError =
            sanitizeRedactedStderrTail(rawErr, redactOpts) ??
            redactWorkerText(rawErr, redactOpts);
        } else if (typeof msg.result === 'string') {
          finalResultText = msg.result;
        }
        endChildStdin();
      }
    };

    const splitter = new BoundedLineSplitter(handleNdjsonLine, {
      onOversizedLine: () => {
        diagnosticRing.append(
          Buffer.from('[dropped oversized claude stdout line]\n', 'utf8'),
        );
      },
    });

    const turnPassthroughEnvKeys = getDefaultPassthroughEnvKeysForBackend(
      this.backendId,
      request.target.authMode,
    );

    managedHandle = await this.processManager.spawnManaged({
      runId: request.runId,
      command,
      args: spawnArgs,
      cwd: workspaceAbs,
      env: childEnv,
      passthroughEnvKeys: turnPassthroughEnvKeys,
      ownership: this.processOwnership,
      cancelGraceMs: this.cancelGraceMs,
      nodeExecutable: this.commandOverride?.nodeExecutable,
      onStdout: (chunk) => splitter.push(chunk),
      onGracefulCancel: () => {
        endChildStdin();
      },
    });

    const cancelTurn = async (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      cancelRequested = true;
      if (!turnAbort.signal.aborted) {
        turnAbort.abort(new Error(reason ?? 'cancelled'));
      }
      if (!managedHandle) return { confirmed: true };
      return managedHandle.cancel(reason ?? 'cancelled');
    };

    const onExternalAbort = () => {
      void cancelTurn('signal_aborted');
    };
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });
    if (request.signal?.aborted) {
      void cancelTurn('signal_aborted');
    } else {
      // Send bidirectional stream-json `initialize` control handshake first (required for
      // `--permission-prompt-tool stdio` reverse permission approval routing).
      writeStdinJson({
        type: 'control_request',
        request_id: initRequestId,
        request: {
          subtype: 'initialize',
        },
      });
    }

    const done = (async (): Promise<WorkerRunResult> => {
      try {
        if (!cancelRequested && !turnAbort.signal.aborted) {
          const initGuard = buildTimeoutAbortSignal(
            turnAbort.signal,
            this.initializeTimeoutMs,
          );
          try {
            const initOutcome = await Promise.race([
              initHandshakePromise,
              managedHandle.exit.then((exit) => {
                const tail = sanitizeRedactedStderrTail(exit.stderrTail, {
                  workspaceDir: workspaceAbs,
                  dataDir: this.dataDir,
                  extraSecrets: this.extraSecrets?.(),
                });
                return {
                  ok: false as const,
                  error: `Claude bare runner exited during control initialize (code=${String(exit.code)})${tail ? `: ${tail}` : ''}.`,
                };
              }),
              new Promise<{ readonly ok: false; readonly error: string }>(
                (resolve) => {
                  if (initGuard.signal.aborted) {
                    resolve({
                      ok: false,
                      error: initGuard.didTimeout()
                        ? `Claude control initialize timed out after ${this.initializeTimeoutMs}ms.`
                        : 'Claude control initialize was aborted.',
                    });
                    return;
                  }
                  initGuard.signal.addEventListener(
                    'abort',
                    () =>
                      resolve({
                        ok: false,
                        error: initGuard.didTimeout()
                          ? `Claude control initialize timed out after ${this.initializeTimeoutMs}ms.`
                          : 'Claude control initialize was aborted.',
                      }),
                    { once: true },
                  );
                },
              ),
            ]);

            if (!initOutcome.ok) {
              if (!cancelRequested && !turnAbort.signal.aborted) {
                resultError =
                  sanitizeRedactedStderrTail(initOutcome.error, {
                    workspaceDir: workspaceAbs,
                    dataDir: this.dataDir,
                    extraSecrets: this.extraSecrets?.(),
                  }) ?? initOutcome.error;
                await managedHandle
                  .cancel('claude_initialize_failed')
                  .catch(() => undefined);
              }
            } else if (!cancelRequested && !turnAbort.signal.aborted) {
              // Handshake confirmed: dispatch initial user prompt over stdin.
              writeStdinJson({
                type: 'user',
                message: {
                  role: 'user',
                  content: request.prompt,
                },
              });
            }
          } finally {
            initGuard.cleanup();
          }
        }

        const exit = await managedHandle.exit;
        splitter.flush();

        const effectiveModel: WorkerEffectiveModel | undefined = modelId
          ? {
              providerId: validatedModel?.providerId ?? 'anthropic',
              modelId,
              ...(validatedModel?.effort
                ? { effort: validatedModel.effort }
                : {}),
            }
          : undefined;
        const text = (finalResultText ?? streamedText).trim();

        if (circuitBreakerError) {
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: 'failed',
            ...(text ? { text } : {}),
            error: circuitBreakerError,
          });
          return {
            runId: request.runId,
            status: 'failed',
            ...(text ? { text } : {}),
            error: circuitBreakerError,
            ...(sessionId ? { sessionId } : {}),
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }

        if (cancelRequested) {
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: 'aborted',
            ...(text ? { text } : {}),
          });
          return {
            runId: request.runId,
            status: 'aborted',
            ...(text ? { text } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }

        if (resultError) {
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: 'failed',
            ...(text ? { text } : {}),
            error: resultError,
          });
          return {
            runId: request.runId,
            status: 'failed',
            ...(text ? { text } : {}),
            error: resultError,
            ...(sessionId ? { sessionId } : {}),
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }

        if (exit.killedByCancel) {
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: 'aborted',
            ...(text ? { text } : {}),
          });
          return {
            runId: request.runId,
            status: 'aborted',
            ...(text ? { text } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }

        if (exit.code !== 0) {
          const stderrText = exit.stderrTail.trim();
          if (detectRateLimitInfo(stderrText).rateLimited) {
            emitRateLimit(stderrText);
          }
          const err =
            sanitizeRedactedStderrTail(stderrText, {
              workspaceDir: workspaceAbs,
              dataDir: this.dataDir,
              extraSecrets: this.extraSecrets?.(),
            }) ?? `Claude bare runner exited with code ${String(exit.code)}.`;
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: 'failed',
            ...(text ? { text } : {}),
            error: err,
          });
          return {
            runId: request.runId,
            status: 'failed',
            ...(text ? { text } : {}),
            error: err,
            ...(sessionId ? { sessionId } : {}),
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }

        safeEmitStream(hooks, {
          type: 'turn.finished',
          status: 'completed',
          ...(text ? { text } : {}),
        });
        return {
          runId: request.runId,
          status: 'completed',
          ...(text ? { text } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(effectiveModel ? { effectiveModel } : {}),
          ...(latestUsage ? { usage: latestUsage } : {}),
        };
      } finally {
        request.signal?.removeEventListener('abort', onExternalAbort);
        this.activeHandles.delete(request.runId);
      }
    })();

    const runHandle: WorkerRunHandle = {
      runId: request.runId,
      get sessionId() {
        return sessionId;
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

  async dispose(reason = 'claude_adapter_disposed'): Promise<void> {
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
