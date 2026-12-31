import path from 'node:path';
import type { WorkerAccessMode } from '@tiny-bunny/shared-contract';
import { HttpError } from '../../server/validation.js';
import {
  type AdapterStreamEvent,
  type AdapterUsageReport,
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
import {
  BoundedByteRingBuffer,
  type ManagedProcessHandle,
  resolveWindowsSafeCommand,
  type WindowsSafeProcessManager,
} from '../process-manager.js';
import {
  assertClaudeCompliance,
  assertSafeExtraArgsForBackend,
  BoundedLineSplitter,
  buildChildEnvHygienePatch,
  DEFAULT_DIAGNOSTIC_RING_BYTES,
  detectAgyIdeShimCandidate,
  detectRateLimitInfo,
  type ExternalCommandOverride,
  isAgyIdeShimFile,
  mergeAdapterEnv,
  probeExternalCommand,
  redactWorkerText,
  resolveAdapterPassthroughEnvKeys,
  resolveAgyCommandCandidate,
  resolveEffectiveAccess,
  resolveEffectiveProcessEnv,
} from './common.js';

export type CliNdjsonBackendId =
  | 'cli-ndjson:agy'
  | 'cli-ndjson:codex'
  | 'cli-ndjson:claude'
  | 'cli-ndjson:gemini';

interface CliNdjsonDescriptor {
  readonly backendId: CliNdjsonBackendId;
  readonly command: string;
  readonly supportsDynamicModel: boolean;
  readonly supportsEffort: boolean;
  readonly buildArgs: (
    request: ExternalTurnRequest,
    effectiveAccess: WorkerAccessMode,
  ) => readonly string[];
  /** Positional arguments appended strictly AFTER `extraArgs` (e.g. `'-'` stdin marker for `codex exec`). */
  readonly trailingArgs?: readonly string[];
}

export const CLI_NDJSON_DESCRIPTORS: Readonly<
  Record<CliNdjsonBackendId, CliNdjsonDescriptor>
> = {
  'cli-ndjson:agy': {
    backendId: 'cli-ndjson:agy',
    command: 'agy',
    supportsDynamicModel: true,
    supportsEffort: true,
    buildArgs: (req, effectiveAccess) => {
      if (
        effectiveAccess === 'read' ||
        req.target.approvalPolicy === 'read-only'
      ) {
        throw new HttpError(
          400,
          'READONLY_UNSUPPORTED_FOR_CLI_NDJSON',
          'Backend "cli-ndjson:agy" cannot enforce read-only execution in stateless CLI mode; use "acp:agy" instead.',
        );
      }
      const args = ['-p', '--output-format', 'stream-json', '--no-server'];
      if (req.target.model?.modelId) {
        args.push('--model', req.target.model.modelId);
      }
      if (req.target.model?.effort) {
        args.push('--effort', req.target.model.effort);
      }
      return args;
    },
  },
  'cli-ndjson:codex': {
    backendId: 'cli-ndjson:codex',
    command: 'codex',
    supportsDynamicModel: true,
    supportsEffort: false,
    buildArgs: (req, effectiveAccess) => {
      const sandbox =
        effectiveAccess === 'read' ||
        req.target.sandboxMode === 'read-only' ||
        req.target.approvalPolicy === 'read-only'
          ? 'read-only'
          : 'workspace-write';
      const args = ['exec', '--json', '--sandbox', sandbox];
      if (req.target.model?.modelId) {
        args.push('-m', req.target.model.modelId);
      }
      return args;
    },
    // Positional `-` (read prompt from stdin) must appear AFTER any `extraArgs` flags (#347 #5).
    trailingArgs: ['-'],
  },
  'cli-ndjson:claude': {
    backendId: 'cli-ndjson:claude',
    command: 'claude',
    supportsDynamicModel: true,
    supportsEffort: true,
    buildArgs: (req, effectiveAccess) => {
      const args = [
        '-p',
        '--bare',
        '--output-format',
        'stream-json',
        '--verbose',
      ];
      if (req.target.model?.modelId) {
        args.push('--model', req.target.model.modelId);
      }
      if (req.target.model?.effort) {
        args.push('--effort', req.target.model.effort);
      }
      if (
        effectiveAccess === 'read' ||
        req.target.approvalPolicy === 'read-only'
      ) {
        args.push(
          '--permission-mode',
          'plan',
          '--disallowedTools',
          'Edit,Write,NotebookEdit,MultiEdit,TodoWrite,Bash',
        );
      }
      return args;
    },
  },
  'cli-ndjson:gemini': {
    backendId: 'cli-ndjson:gemini',
    command: 'gemini',
    supportsDynamicModel: true,
    supportsEffort: false,
    buildArgs: (req, effectiveAccess) => {
      const args = ['-p', '--output-format', 'stream-json'];
      if (req.target.model?.modelId) {
        args.push('-m', req.target.model.modelId);
      }
      if (
        effectiveAccess === 'read' ||
        req.target.approvalPolicy === 'read-only'
      ) {
        args.push('--approval-mode', 'plan');
      }
      return args;
    },
  },
};

export interface CliNdjsonAdapterOptions {
  readonly backendId: CliNdjsonBackendId;
  readonly processManager: WindowsSafeProcessManager;
  readonly commandOverride?: ExternalCommandOverride;
  readonly cancelGraceMs?: number;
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

function extractUsageFromRecord(
  obj: Record<string, unknown> | undefined,
): AdapterUsageReport | undefined {
  if (!obj) return undefined;
  const num = (key: string): number | undefined => {
    const val = obj[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
  };
  const inputTokens = num('input_tokens') ?? num('inputTokens');
  const outputTokens = num('output_tokens') ?? num('outputTokens');
  const cacheReadTokens =
    num('cache_read_input_tokens') ??
    num('cached_input_tokens') ??
    num('cacheReadTokens');
  const cacheWriteTokens =
    num('cache_creation_input_tokens') ?? num('cacheWriteTokens');
  const costUsd = num('total_cost_usd') ?? num('costUsd') ?? num('cost_usd');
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
 * Lightweight stateless one-shot NDJSON fallback adapter (`cli-ndjson:agy|codex|claude|gemini`):
 * - Always closes `child.stdin` immediately after writing the prompt (`closeStdinImmediately: true`)
 *   to prevent Windows stdin EOF deadlocks.
 * - Strictly enforces `--bare` + BYOK/cloud-IAM on `cli-ndjson:claude` (rejects `local-cli-session`).
 * - Supports `per-run` confirmed tree-kill cancellation via `WindowsSafeProcessManager`.
 */
export class CliNdjsonAdapter implements ExternalAgentAdapter {
  readonly backendId: CliNdjsonBackendId;
  readonly waitingSlotPolicy: WaitingSlotPolicy = 'release-llm-keep-process';
  readonly processOwnership: ProcessOwnership = 'per-run';
  readonly passthroughEnvKeys: readonly string[];

  private readonly descriptor: CliNdjsonDescriptor;
  private readonly processManager: WindowsSafeProcessManager;
  private readonly commandOverride?: ExternalCommandOverride;
  private readonly cancelGraceMs: number;
  private readonly onFilteredStdoutLine?: (line: string) => void;
  private readonly activeHandles = new Map<string, WorkerRunHandle>();
  private disposed = false;

  constructor(options: CliNdjsonAdapterOptions) {
    this.descriptor = CLI_NDJSON_DESCRIPTORS[options.backendId];
    this.backendId = this.descriptor.backendId;
    this.processManager = options.processManager;
    this.commandOverride = options.commandOverride;
    this.passthroughEnvKeys = resolveAdapterPassthroughEnvKeys(
      this.backendId,
      options.commandOverride?.passthroughEnvKeys,
    );
    this.cancelGraceMs = options.cancelGraceMs ?? 3_000;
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
      runVersionProbe: this.commandOverride?.runVersionProbe,
      versionProbeArgs: this.commandOverride?.versionProbeArgs,
      versionProbeTimeoutMs: this.commandOverride?.versionProbeTimeoutMs,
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
        `CLI NDJSON adapter "${this.backendId}" has been disposed.`,
      );
    }
    if (request.target.backendId !== this.backendId) {
      throw new HttpError(
        400,
        'ADAPTER_BACKEND_MISMATCH',
        `CLI NDJSON adapter "${this.backendId}" cannot execute backend "${request.target.backendId}".`,
      );
    }
    if (request.signal?.aborted) {
      throw new HttpError(
        499,
        'TURN_ABORTED',
        `CLI NDJSON turn "${request.runId}" was aborted before launch.`,
      );
    }

    const effectiveAccess = resolveEffectiveAccess(
      request.access,
      request.target.access,
    );
    const effectiveEnv = resolveEffectiveProcessEnv(this.commandOverride?.env);
    const compliance = assertClaudeCompliance(
      this.backendId,
      request.target.authMode,
      effectiveEnv,
    );

    const validatedExtraArgs = assertSafeExtraArgsForBackend(
      this.backendId,
      request.target.extraArgs,
    );

    const rawCommand = this.commandOverride?.command ?? this.descriptor.command;
    const command =
      this.backendId === 'cli-ndjson:agy'
        ? resolveAgyCommandCandidate(rawCommand, effectiveEnv)
        : rawCommand;

    if (this.backendId === 'cli-ndjson:agy') {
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

    const baseArgs = this.commandOverride?.baseArgs ?? [];
    const descriptorArgs = this.descriptor.buildArgs(request, effectiveAccess);
    const spawnArgs = [
      ...baseArgs,
      ...descriptorArgs,
      ...validatedExtraArgs,
      ...(this.descriptor.trailingArgs ?? []),
    ];

    const childEnv = mergeAdapterEnv(
      buildChildEnvHygienePatch(),
      this.commandOverride?.env,
      compliance.envPatch,
    );
    const workspaceAbs = path.resolve(request.workspaceDir);
    const diagnosticRing = new BoundedByteRingBuffer(
      DEFAULT_DIAGNOSTIC_RING_BYTES,
    );

    let cancelRequested = false;
    let sessionId: string | undefined = request.sessionId?.trim() || undefined;
    let streamedText = '';
    let finalResultText: string | undefined;
    let errorMessage: string | undefined;
    let latestUsage: AdapterUsageReport | undefined;

    const emitRateLimit = (text: string): void => {
      const rl = detectRateLimitInfo(text);
      const providerId =
        request.target.model?.providerId ??
        inferExternalProviderKey(this.backendId);
      safeEmitStream(hooks, {
        type: 'rate_limited',
        ...(rl.retryAfterMs !== undefined
          ? { retryAfterMs: rl.retryAfterMs }
          : {}),
        bucketHint: `provider:${providerId}:${request.target.authMode}`,
        ...(rl.message ? { message: rl.message } : {}),
      });
    };

    const handleLine = (rawLine: string): void => {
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

      const ev = parsed as Record<string, unknown>;
      const type = String(ev.type ?? '');

      if (type === 'system' || type === 'thread.started' || type === 'init') {
        const sid =
          (typeof ev.session_id === 'string' && ev.session_id.trim()) ||
          (typeof ev.thread_id === 'string' && ev.thread_id.trim()) ||
          (typeof ev.sessionId === 'string' && ev.sessionId.trim()) ||
          undefined;
        if (sid) {
          sessionId = sid;
          safeEmitStream(hooks, {
            type: 'session.ready',
            sessionId: sid,
            ...(request.target.model?.modelId
              ? { model: request.target.model.modelId }
              : {}),
          });
        }
        return;
      }

      if (type === 'thinking' || type === 'thinking.delta') {
        const text =
          typeof ev.text === 'string'
            ? ev.text
            : typeof ev.delta === 'string'
              ? ev.delta
              : '';
        if (text) safeEmitStream(hooks, { type: 'thinking.delta', text });
        return;
      }

      if (
        type === 'text' ||
        type === 'text.delta' ||
        type === 'delta' ||
        type === 'content_block_delta' ||
        type === 'message'
      ) {
        if (ev.role === 'user') return;
        const text =
          typeof ev.text === 'string'
            ? ev.text
            : typeof ev.delta === 'string'
              ? ev.delta
              : typeof ev.content === 'string'
                ? ev.content
                : '';
        if (text) {
          streamedText += text;
          safeEmitStream(hooks, { type: 'text.delta', text });
        }
        return;
      }

      if (type === 'assistant') {
        const message =
          ev.message && typeof ev.message === 'object'
            ? (ev.message as Record<string, unknown>)
            : undefined;
        const blocks = Array.isArray(message?.content) ? message.content : [];
        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') {
            streamedText += b.text;
            safeEmitStream(hooks, { type: 'text.delta', text: b.text });
          } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
            safeEmitStream(hooks, { type: 'thinking.delta', text: b.thinking });
          }
        }
        return;
      }

      if (type === 'item.completed') {
        const item =
          ev.item && typeof ev.item === 'object'
            ? (ev.item as Record<string, unknown>)
            : undefined;
        if (
          item &&
          (item.type === 'agent_message' ||
            item.type === 'assistant_message') &&
          typeof item.text === 'string'
        ) {
          streamedText += item.text;
          safeEmitStream(hooks, { type: 'text.delta', text: item.text });
        }
        return;
      }

      if (type === 'turn.completed' || type === 'usage') {
        const usageObj =
          ev.usage && typeof ev.usage === 'object'
            ? (ev.usage as Record<string, unknown>)
            : ev;
        const usage = extractUsageFromRecord(usageObj);
        if (usage) {
          latestUsage = usage;
          safeEmitStream(hooks, { type: 'usage.reported', usage });
        }
        return;
      }

      if (type === 'rate_limit_event' || type === 'rate_limited') {
        emitRateLimit(
          typeof ev.message === 'string' ? ev.message : 'Rate limit (429)',
        );
        return;
      }

      if (type === 'error' || type === 'turn.failed') {
        const errText =
          typeof ev.error === 'string'
            ? ev.error
            : typeof ev.message === 'string'
              ? ev.message
              : 'CLI NDJSON runner failed';
        if (detectRateLimitInfo(errText).rateLimited) {
          emitRateLimit(errText);
        }
        errorMessage =
          sanitizePublicProbeReason(errText) ??
          redactWorkerText(errText, { workspaceDir: workspaceAbs });
        return;
      }

      if (type === 'result') {
        const usageObj =
          ev.usage && typeof ev.usage === 'object'
            ? ({
                ...(ev.usage as Record<string, unknown>),
                ...(ev.total_cost_usd !== undefined
                  ? { total_cost_usd: ev.total_cost_usd }
                  : {}),
              } as Record<string, unknown>)
            : ev;
        const usage = extractUsageFromRecord(usageObj);
        if (usage) {
          latestUsage = usage;
          safeEmitStream(hooks, { type: 'usage.reported', usage });
        }
        if (ev.is_error === true) {
          const rawErr =
            typeof ev.result === 'string'
              ? ev.result
              : typeof ev.error === 'string'
                ? ev.error
                : 'CLI NDJSON turn failed';
          if (detectRateLimitInfo(rawErr).rateLimited) {
            emitRateLimit(rawErr);
          }
          errorMessage =
            sanitizePublicProbeReason(rawErr) ??
            redactWorkerText(rawErr, { workspaceDir: workspaceAbs });
        } else if (typeof ev.result === 'string') {
          finalResultText = ev.result;
        }
      }
    };

    const splitter = new BoundedLineSplitter(handleLine, {
      onOversizedLine: () => {
        diagnosticRing.append(
          Buffer.from('[dropped oversized cli-ndjson stdout line]\n', 'utf8'),
        );
      },
    });

    const turnPassthroughEnvKeys = resolveAdapterPassthroughEnvKeys(
      this.backendId,
      this.commandOverride?.passthroughEnvKeys,
      request.target.authMode,
    );

    const managedHandle: ManagedProcessHandle =
      await this.processManager.spawnManaged({
        runId: request.runId,
        command,
        args: spawnArgs,
        cwd: workspaceAbs,
        env: childEnv,
        passthroughEnvKeys: turnPassthroughEnvKeys,
        ownership: this.processOwnership,
        closeStdinImmediately: true,
        stdinText: request.prompt,
        cancelGraceMs: this.cancelGraceMs,
        nodeExecutable: this.commandOverride?.nodeExecutable,
        onStdout: (chunk) => splitter.push(chunk),
      });

    const cancelTurn = async (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      cancelRequested = true;
      return managedHandle.cancel(reason ?? 'cancelled');
    };

    const onExternalAbort = () => {
      void cancelTurn('signal_aborted');
    };
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });
    if (request.signal?.aborted) {
      void cancelTurn('signal_aborted');
    }

    const done = (async (): Promise<WorkerRunResult> => {
      try {
        const exit = await managedHandle.exit;
        splitter.flush();

        const effectiveModel: WorkerEffectiveModel | undefined = request.target
          .model?.modelId
          ? {
              providerId:
                request.target.model.providerId ??
                inferExternalProviderKey(this.backendId),
              modelId: request.target.model.modelId,
              ...(request.target.model.effort
                ? { effort: request.target.model.effort }
                : {}),
            }
          : undefined;
        const text = (finalResultText ?? streamedText).trim();

        if (cancelRequested || exit.killedByCancel) {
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

        if (errorMessage) {
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: 'failed',
            ...(text ? { text } : {}),
            error: errorMessage,
          });
          return {
            runId: request.runId,
            status: 'failed',
            ...(text ? { text } : {}),
            error: errorMessage,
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
            sanitizePublicProbeReason(stderrText) ??
            `CLI NDJSON backend "${this.backendId}" exited with code ${String(exit.code)}.`;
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

  async dispose(reason = 'cli_ndjson_adapter_disposed'): Promise<void> {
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
