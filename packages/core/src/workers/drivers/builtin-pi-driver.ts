import type { SessionStreamFrameView } from '@mavis/local-runtime-v2/cli-service';
import type { BuiltinWorkerTargetSpec } from '@tiny-bunny/shared-contract';
import {
  NATIVE_BUILTIN_ROLE_NAMES,
  TINY_BUNNY_ROLE_AGENT_NAMES,
} from '../../agents/roles.js';
import type { TinyBunnyRuntimeHost } from '../../runtime-host.js';
import { HttpError } from '../../server/validation.js';
import type {
  ProcessOwnership,
  WaitingSlotPolicy,
  WorkerDriver,
  WorkerDriverHooks,
  WorkerEffectiveModel,
  WorkerPermissionRequest,
  WorkerRunHandle,
  WorkerRunResult,
  WorkerTurnRequest,
} from '../contracts.js';
import { normalizeWorkerProviderId } from '../defaults.js';

/**
 * Strict set of built-in / custom agents verified to enforce read-only tool ceilings.
 * When `request.access === 'read'`, any agent outside this allowlist is refused.
 */
export const READONLY_BUILTIN_WORKER_AGENTS = new Set<string>([
  TINY_BUNNY_ROLE_AGENT_NAMES.planner,
  NATIVE_BUILTIN_ROLE_NAMES.verifier,
  NATIVE_BUILTIN_ROLE_NAMES.explore,
]);

const WRITE_OR_EXEC_TOOL_NAME_RE =
  /^(?:write|edit|multi_edit|bash|shell|exec|run_command|delete|remove|website_deploy|computer_)/iu;

export interface BuiltinPiCliServiceLike {
  createSession(input: {
    readonly name: string;
    readonly workspaceDir: string;
    readonly visibility?: 'visible' | 'hidden';
    readonly title?: string;
  }): Promise<{ readonly sessionId?: string }>;
  listModels(input?: {
    readonly sessionId?: string;
  }): Promise<readonly unknown[]>;
  selectModel(input: {
    readonly providerId: string;
    readonly modelId: string;
    readonly variant?: string;
    readonly thinking?: { readonly effort: string };
    readonly sessionId?: string;
  }): Promise<boolean>;
  sendMessage(input: {
    readonly id: string;
    readonly content: string;
    readonly turnId?: string;
  }): Promise<
    | {
        readonly ok: true;
        readonly source:
          | AsyncIterable<SessionStreamFrameView>
          | Iterable<SessionStreamFrameView>;
      }
    | {
        readonly ok: false;
        readonly body: { readonly key: string; readonly message: string };
      }
  >;
  abortSession(input: {
    readonly id: string;
    readonly reason?: string;
  }): Promise<{ readonly success?: boolean } | undefined>;
}

export interface BuiltinPiWorkerDriverDeps {
  readonly getLiveRuntimeHost?: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime?: () => Promise<TinyBunnyRuntimeHost | undefined>;
  /** Optional direct CliService injection for deterministic unit/contract verification. */
  readonly getCliService?: () => Promise<BuiltinPiCliServiceLike | undefined>;
  readonly resolveRuntimeProviderId?: (providerId: string) => string;
}

export interface VerifiedModelSelectionResult {
  readonly effectiveModel: WorkerEffectiveModel;
  readonly rolledBack: boolean;
}

function extractSelectedModelFromCatalog(
  catalog: readonly unknown[],
): WorkerEffectiveModel | undefined {
  const entry = catalog.find(
    (item) =>
      item &&
      typeof item === 'object' &&
      (item as Record<string, unknown>).selected === true,
  ) as Record<string, unknown> | undefined;

  if (
    !entry ||
    typeof entry.providerId !== 'string' ||
    typeof entry.modelId !== 'string'
  ) {
    return undefined;
  }

  const providerId = entry.providerId.trim();
  const modelId = entry.modelId.trim();
  if (!providerId || !modelId) return undefined;

  const variant =
    typeof entry.selectedVariant === 'string'
      ? entry.selectedVariant
      : typeof entry.variant === 'string'
        ? entry.variant
        : undefined;

  const thinkingObj =
    entry.thinking &&
    typeof entry.thinking === 'object' &&
    !Array.isArray(entry.thinking)
      ? (entry.thinking as Record<string, unknown>)
      : undefined;
  const rawEffort =
    typeof entry.selectedEffort === 'string'
      ? entry.selectedEffort
      : typeof entry.reasoningEffort === 'string'
        ? entry.reasoningEffort
        : typeof thinkingObj?.effort === 'string'
          ? thinkingObj.effort
          : typeof entry.effort === 'string'
            ? entry.effort
            : undefined;
  const effort = rawEffort?.trim() ? rawEffort.trim() : undefined;

  return {
    providerId,
    modelId,
    ...(variant !== undefined ? { variant } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

function extractStreamUpdate(frame: SessionStreamFrameView): {
  readonly textDelta?: string;
  readonly finalText?: string;
  readonly error?: string;
  readonly done?: boolean;
} {
  const payload = frame.dataJson?.trim();
  if (!payload) return {};
  if (payload === '[DONE]') return { done: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const event = parsed as Record<string, unknown>;

  if (event.type === 'error') {
    const msg =
      typeof event.error === 'string'
        ? event.error
        : typeof event.message === 'string'
          ? event.message
          : 'Builtin worker stream error';
    return { error: msg };
  }

  if (event.type === 6 || event.type === 'agent_message_chunk') {
    const chunk = (event.agent_message_chunk ?? event.agentMessageChunk) as
      | Record<string, unknown>
      | undefined;
    if (chunk && typeof chunk === 'object') {
      const content = chunk.msg_content ?? chunk.msgContent ?? chunk.content;
      if (typeof content === 'string' && content.length > 0) {
        return { textDelta: content };
      }
    }
  }

  if (event.type === 2 || event.type === 'agent_message') {
    const msg = (event.agent_message ?? event.agentMessage) as
      | Record<string, unknown>
      | undefined;
    if (msg && typeof msg === 'object' && msg.role === 'assistant') {
      const content = msg.msg_content ?? msg.msgContent ?? msg.content;
      if (msg.finish_reason === 'error' || msg.finishReason === 'error') {
        return {
          error:
            typeof content === 'string' ? content : 'Assistant turn failed',
        };
      }
      if (typeof content === 'string' && content.trim()) {
        return { finalText: content };
      }
    }
  }

  return {};
}

/**
 * Built-in `local-runtime-v2` multi-model WorkerDriver:
 * - Strictly fails closed when live runtime is unavailable (no fake offline success).
 * - Verifies BOTH selected `(providerId, modelId)` AND requested `variant` / `effort` on
 *   readback from `cliService.listModels({ sessionId })`, with atomic rollback to the prior
 *   session model on any mismatch or readback failure.
 * - Enforces `access === 'read'` read-only guard on both agent binding and permission requests.
 */
export class BuiltinPiWorkerDriver implements WorkerDriver {
  readonly kind = 'builtin' as const;
  readonly waitingSlotPolicy: WaitingSlotPolicy = 'release-all';
  readonly processOwnership: ProcessOwnership = 'per-session';

  private readonly deps: BuiltinPiWorkerDriverDeps;
  private readonly activeAbortControllers = new Map<string, AbortController>();

  constructor(deps: BuiltinPiWorkerDriverDeps) {
    this.deps = deps;
  }

  private async resolveCliService(): Promise<BuiltinPiCliServiceLike> {
    if (this.deps.getCliService) {
      const injected = await this.deps.getCliService();
      if (injected) return injected;
    }
    const host =
      this.deps.getLiveRuntimeHost?.() ??
      (await this.deps.ensureLiveRuntime?.());
    if (!host?.cliService) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        'BuiltinPiWorkerDriver requires an active local-runtime-v2 host (fail-closed).',
      );
    }
    return host.cliService as unknown as BuiltinPiCliServiceLike;
  }

  /**
   * Resolves the runtime agent name while enforcing the strict `access === 'read'` guard.
   */
  resolveAgentNameForRequest(
    target: BuiltinWorkerTargetSpec,
    access: 'read' | 'read-write',
  ): string {
    const effectiveAccess =
      access === 'read' || target.access === 'read' ? 'read' : 'read-write';
    const requestedAgent = target.agentName?.trim();

    if (effectiveAccess === 'read') {
      const candidate = requestedAgent || TINY_BUNNY_ROLE_AGENT_NAMES.planner;
      if (!READONLY_BUILTIN_WORKER_AGENTS.has(candidate)) {
        throw new HttpError(
          403,
          'READONLY_ACCESS_VIOLATION',
          `Refusing to run writable agent "${candidate}" under access="read". Permitted read-only agents: ${[...READONLY_BUILTIN_WORKER_AGENTS].join(', ')}.`,
        );
      }
      return candidate;
    }

    return requestedAgent || TINY_BUNNY_ROLE_AGENT_NAMES.workerLite;
  }

  /**
   * Wraps `hooks.requestPermission` with a defense-in-depth read-only guard so mutating tools
   * are automatically denied when `access === 'read'`.
   */
  wrapPermissionGate(
    access: 'read' | 'read-write',
    hooks: WorkerDriverHooks,
  ): WorkerDriverHooks['requestPermission'] {
    if (access !== 'read') {
      return hooks.requestPermission;
    }
    return async (request: WorkerPermissionRequest, signal?: AbortSignal) => {
      if (WRITE_OR_EXEC_TOOL_NAME_RE.test(request.toolName.trim())) {
        return 'deny';
      }
      return hooks.requestPermission(request, signal);
    };
  }

  /**
   * Applies `(providerId, modelId, variant?, effort?)` to `sessionId`, reads back `listModels`,
   * verifies EVERY requested field (model + variant + effort), and atomically rolls back to the
   * prior session selection on any failure or mismatch.
   */
  async selectAndVerifySessionModel(
    cliService: BuiltinPiCliServiceLike,
    sessionId: string,
    target: Pick<
      BuiltinWorkerTargetSpec,
      'providerId' | 'modelId' | 'variant' | 'effort'
    >,
  ): Promise<VerifiedModelSelectionResult> {
    const runtimeProviderId = this.deps.resolveRuntimeProviderId
      ? this.deps.resolveRuntimeProviderId(target.providerId)
      : target.providerId.trim();
    const expectedCanonicalProvider =
      normalizeWorkerProviderId(runtimeProviderId);
    const expectedModelId = target.modelId.trim();
    const expectedVariant = target.variant;
    const expectedEffort = target.effort?.trim() || undefined;

    if (!runtimeProviderId || !expectedModelId) {
      throw new HttpError(
        400,
        'INVALID_MODEL_SPEC',
        'Builtin worker target requires non-empty providerId and modelId.',
      );
    }

    // 1. Snapshot prior effective selection before mutation so mismatch can roll back atomically.
    const priorCatalog = await cliService
      .listModels({ sessionId })
      .catch(() => []);
    const priorSelection = extractSelectedModelFromCatalog(priorCatalog);

    const rollbackToPrior = async (): Promise<boolean> => {
      if (!priorSelection) return false;
      try {
        const ok = await cliService.selectModel({
          providerId: priorSelection.providerId,
          modelId: priorSelection.modelId,
          ...(priorSelection.variant !== undefined
            ? { variant: priorSelection.variant }
            : {}),
          ...(priorSelection.effort
            ? { thinking: { effort: priorSelection.effort } }
            : {}),
          sessionId,
        });
        return Boolean(ok);
      } catch {
        return false;
      }
    };

    // 2. Apply requested model + variant + effort.
    let selectOk: boolean;
    try {
      selectOk = await cliService.selectModel({
        providerId: runtimeProviderId,
        modelId: expectedModelId,
        ...(expectedVariant !== undefined ? { variant: expectedVariant } : {}),
        ...(expectedEffort ? { thinking: { effort: expectedEffort } } : {}),
        sessionId,
      });
    } catch (error) {
      await rollbackToPrior();
      const msg = error instanceof Error ? error.message : String(error);
      throw new HttpError(
        400,
        'MODEL_SELECT_FAILED',
        `Failed to select model "${runtimeProviderId}/${expectedModelId}" on session "${sessionId}": ${msg}`,
      );
    }

    if (!selectOk) {
      await rollbackToPrior();
      throw new HttpError(
        400,
        'MODEL_SELECT_FAILED',
        `Runtime rejected model selection "${runtimeProviderId}/${expectedModelId}" on session "${sessionId}".`,
      );
    }

    // 3. Read back effective selection and verify model + variant + effort.
    let readbackCatalog: readonly unknown[];
    try {
      readbackCatalog = await cliService.listModels({ sessionId });
    } catch (error) {
      const rolledBack = await rollbackToPrior();
      const msg = error instanceof Error ? error.message : String(error);
      throw new HttpError(
        502,
        'MODEL_READBACK_FAILED',
        `Model "${runtimeProviderId}/${expectedModelId}" readback failed (${msg}); rollback=${rolledBack}.`,
        { rolledBack },
      );
    }

    const effective = extractSelectedModelFromCatalog(readbackCatalog);
    if (!effective) {
      const rolledBack = await rollbackToPrior();
      throw new HttpError(
        502,
        'MODEL_SELECT_UNCONFIRMED',
        `Runtime did not confirm any selected model after switching session "${sessionId}"; rollback=${rolledBack}.`,
        { rolledBack },
      );
    }

    const mismatches: string[] = [];
    if (
      normalizeWorkerProviderId(effective.providerId) !==
        expectedCanonicalProvider ||
      effective.modelId !== expectedModelId
    ) {
      mismatches.push(
        `model expected "${expectedCanonicalProvider}/${expectedModelId}", got "${effective.providerId}/${effective.modelId}"`,
      );
    }
    if (
      expectedVariant !== undefined &&
      effective.variant !== expectedVariant
    ) {
      mismatches.push(
        `variant expected ${JSON.stringify(expectedVariant)}, got ${JSON.stringify(effective.variant)}`,
      );
    }
    if (expectedEffort !== undefined && effective.effort !== expectedEffort) {
      mismatches.push(
        `effort expected ${JSON.stringify(expectedEffort)}, got ${JSON.stringify(effective.effort)}`,
      );
    }

    if (mismatches.length > 0) {
      const rolledBack = await rollbackToPrior();
      throw new HttpError(
        409,
        'MODEL_SELECT_MISMATCH',
        `Session "${sessionId}" model readback mismatch (${mismatches.join('; ')}); rolled back to prior model=${rolledBack}.`,
        { mismatches, rolledBack, effective, prior: priorSelection },
      );
    }

    return { effectiveModel: effective, rolledBack: false };
  }

  async startTurn(
    request: WorkerTurnRequest,
    hooks: WorkerDriverHooks,
  ): Promise<WorkerRunHandle> {
    if (request.target.kind !== 'builtin') {
      throw new HttpError(
        400,
        'INVALID_DRIVER_TARGET',
        `BuiltinPiWorkerDriver cannot execute target kind "${request.target.kind}".`,
      );
    }

    const effectiveAccess =
      request.access === 'read' || request.target.access === 'read'
        ? 'read'
        : 'read-write';
    const agentName = this.resolveAgentNameForRequest(
      request.target,
      effectiveAccess,
    );
    const cliService = await this.resolveCliService();

    let sessionId = request.sessionId?.trim();
    if (!sessionId) {
      const created = await cliService.createSession({
        name: agentName,
        workspaceDir: request.workspaceDir,
        visibility: 'hidden',
        title: request.title ?? `Worker ${request.profileId}`,
      });
      sessionId = created.sessionId?.trim();
      if (!sessionId) {
        throw new HttpError(
          502,
          'SESSION_CREATE_FAILED',
          `Runtime did not return a sessionId for builtin worker "${request.profileId}".`,
        );
      }
    }

    const verified = await this.selectAndVerifySessionModel(
      cliService,
      sessionId,
      request.target,
    );

    hooks.onStreamEvent?.({
      type: 'session.ready',
      sessionId,
      model: `${verified.effectiveModel.providerId}/${verified.effectiveModel.modelId}`,
    });

    const controller = new AbortController();
    this.activeAbortControllers.set(request.runId, controller);
    if (request.signal) {
      if (request.signal.aborted) {
        controller.abort();
      } else {
        request.signal.addEventListener('abort', () => controller.abort(), {
          once: true,
        });
      }
    }

    const boundSessionId = sessionId;
    const done = (async (): Promise<WorkerRunResult> => {
      if (controller.signal.aborted) {
        hooks.onStreamEvent?.({ type: 'turn.finished', status: 'aborted' });
        return {
          runId: request.runId,
          status: 'aborted',
          sessionId: boundSessionId,
          effectiveModel: verified.effectiveModel,
        };
      }

      const opened = await cliService.sendMessage({
        id: boundSessionId,
        content: request.prompt,
        turnId: request.runId,
      });

      if (!opened.ok) {
        const error = `${opened.body.key}: ${opened.body.message}`;
        hooks.onStreamEvent?.({
          type: 'turn.finished',
          status: 'failed',
          error,
        });
        return {
          runId: request.runId,
          status: 'failed',
          error,
          sessionId: boundSessionId,
          effectiveModel: verified.effectiveModel,
        };
      }

      let streamedText = '';
      let finalText = '';
      const source = opened.source;
      const iterator:
        | AsyncIterator<SessionStreamFrameView>
        | Iterator<SessionStreamFrameView> =
        Symbol.asyncIterator in source
          ? source[Symbol.asyncIterator]()
          : source[Symbol.iterator]();

      let resolveAbort: (() => void) | undefined;
      const abortPromise = new Promise<'aborted'>((resolve) => {
        if (controller.signal.aborted) {
          resolve('aborted');
          return;
        }
        resolveAbort = () => resolve('aborted');
        controller.signal.addEventListener('abort', resolveAbort, {
          once: true,
        });
      });

      try {
        while (true) {
          if (controller.signal.aborted) {
            hooks.onStreamEvent?.({ type: 'turn.finished', status: 'aborted' });
            return {
              runId: request.runId,
              status: 'aborted',
              sessionId: boundSessionId,
              effectiveModel: verified.effectiveModel,
            };
          }
          const step = await Promise.race([
            Promise.resolve(iterator.next()),
            abortPromise,
          ]);
          if (step === 'aborted' || controller.signal.aborted) {
            hooks.onStreamEvent?.({ type: 'turn.finished', status: 'aborted' });
            return {
              runId: request.runId,
              status: 'aborted',
              sessionId: boundSessionId,
              effectiveModel: verified.effectiveModel,
            };
          }
          if (step.done) break;
          const update = extractStreamUpdate(step.value);
          if (update.error) {
            hooks.onStreamEvent?.({
              type: 'turn.finished',
              status: 'failed',
              error: update.error,
            });
            return {
              runId: request.runId,
              status: 'failed',
              error: update.error,
              sessionId: boundSessionId,
              effectiveModel: verified.effectiveModel,
            };
          }
          if (update.textDelta) {
            streamedText += update.textDelta;
            hooks.onStreamEvent?.({
              type: 'text.delta',
              text: update.textDelta,
            });
          }
          if (update.finalText) {
            finalText = update.finalText;
          }
          if (update.done) break;
        }
      } catch (error) {
        if (controller.signal.aborted) {
          hooks.onStreamEvent?.({ type: 'turn.finished', status: 'aborted' });
          return {
            runId: request.runId,
            status: 'aborted',
            sessionId: boundSessionId,
            effectiveModel: verified.effectiveModel,
          };
        }
        const message = error instanceof Error ? error.message : String(error);
        hooks.onStreamEvent?.({
          type: 'turn.finished',
          status: 'failed',
          error: message,
        });
        return {
          runId: request.runId,
          status: 'failed',
          error: message,
          sessionId: boundSessionId,
          effectiveModel: verified.effectiveModel,
        };
      } finally {
        if (resolveAbort) {
          controller.signal.removeEventListener('abort', resolveAbort);
        }
        if (controller.signal.aborted) {
          void Promise.resolve(iterator.return?.()).catch(() => undefined);
        }
        this.activeAbortControllers.delete(request.runId);
      }

      const text = (finalText || streamedText).trim();
      hooks.onStreamEvent?.({
        type: 'turn.finished',
        status: 'completed',
        ...(text ? { text } : {}),
      });
      return {
        runId: request.runId,
        status: 'completed',
        ...(text ? { text } : {}),
        sessionId: boundSessionId,
        effectiveModel: verified.effectiveModel,
      };
    })();

    return {
      runId: request.runId,
      sessionId: boundSessionId,
      done,
      cancel: async (reason?: string) => {
        hooks.onScheduleEvent?.({
          type: 'run.cancelling',
          runId: request.runId,
          ...(reason ? { reason } : {}),
        });
        controller.abort();
        await cliService
          .abortSession({ id: boundSessionId, reason: reason ?? 'cancelled' })
          .catch(() => undefined);
        await done.catch(() => undefined);
        hooks.onScheduleEvent?.({
          type: 'run.aborted',
          runId: request.runId,
          confirmed: true,
          ...(reason ? { reason } : {}),
        });
        return { confirmed: true };
      },
    };
  }

  async dispose(): Promise<void> {
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort();
    }
    this.activeAbortControllers.clear();
  }
}
