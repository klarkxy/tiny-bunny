import type { SessionStreamFrameView } from '@mavis/local-runtime-v2/cli-service';
import { PermissionReply as RuntimePermissionReply } from '@mavis/protocol/local';
import type {
  BuiltinWorkerTargetSpec,
  PermissionReply,
} from '@tiny-bunny/shared-contract';
import {
  NATIVE_BUILTIN_ROLE_NAMES,
  TINY_BUNNY_ROLE_AGENT_NAMES,
} from '../../agents/roles.js';
import { canonicalizePathWithExistingAncestor } from '../../data-dir.js';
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

export interface BuiltinPiRuntimeGlobalEvent {
  readonly type: string;
  readonly payload?: unknown;
}

export interface BuiltinPiCliServiceLike {
  createSession(input: {
    readonly name: string;
    readonly workspaceDir: string;
    readonly visibility?: 'visible' | 'hidden';
    readonly title?: string;
  }): Promise<{ readonly sessionId?: string }>;
  getSession?(input: { readonly id: string }): Promise<
    | {
        readonly session?: {
          readonly agentName?: string;
          readonly workspaceDir?: string;
        };
      }
    | undefined
  >;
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
  watchEvents?(
    signal?: AbortSignal,
  ): AsyncIterable<BuiltinPiRuntimeGlobalEvent>;
  replyPermission?(input: {
    readonly name: string;
    readonly requestId: string;
    readonly reply: RuntimePermissionReply;
  }): Promise<{ readonly success?: boolean } | undefined>;
}

export interface BuiltinPiWorkerDriverDeps {
  readonly getLiveRuntimeHost?: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime?: () => Promise<TinyBunnyRuntimeHost | undefined>;
  /** Optional direct CliService injection for deterministic unit/contract verification. */
  readonly getCliService?: () => Promise<BuiltinPiCliServiceLike | undefined>;
  readonly resolveRuntimeProviderId?: (providerId: string) => string;
  /**
   * Optional host-level scoped permission interceptor (wired by CoreState) so runtime
   * `permission.ask` events for an active worker session route EXCLUSIVELY through
   * `wrapPermissionGate(effectiveAccess, hooks)` instead of generic Bunny permission cards.
   */
  readonly bindSessionPermissionHandler?: (
    sessionId: string,
    handler: (
      request: WorkerPermissionRequest,
      signal?: AbortSignal,
    ) => Promise<PermissionReply>,
  ) => () => void;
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
    const rawMsg =
      typeof event.error === 'string' && event.error.trim()
        ? event.error.trim()
        : typeof event.message === 'string' && event.message.trim()
          ? event.message.trim()
          : 'Builtin worker stream error';
    return { error: rawMsg };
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
      const contentSource = msg.msg_content_source ?? msg.msgContentSource;
      if (
        msg.finish_reason === 'error' ||
        msg.finishReason === 'error' ||
        contentSource === 'system_error'
      ) {
        return {
          error:
            typeof content === 'string' && content.trim()
              ? content.trim()
              : 'Assistant turn failed',
        };
      }
      if (typeof content === 'string' && content.trim()) {
        return { finalText: content };
      }
    }
  }

  return {};
}

function normalizeWorkspaceForCompare(dir: string): string {
  const canonical = canonicalizePathWithExistingAncestor(dir);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isModelSelectionEqual(
  actual: WorkerEffectiveModel,
  expected: WorkerEffectiveModel,
): boolean {
  if (
    normalizeWorkerProviderId(actual.providerId) !==
      normalizeWorkerProviderId(expected.providerId) ||
    actual.modelId !== expected.modelId
  ) {
    return false;
  }
  if (expected.variant !== undefined && actual.variant !== expected.variant) {
    return false;
  }
  if (expected.effort !== undefined && actual.effort !== expected.effort) {
    return false;
  }
  return true;
}

interface ActiveBuiltinTurnEntry {
  readonly controller: AbortController;
  cancelRuntime: (reason?: string) => Promise<{ readonly confirmed: boolean }>;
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
  private readonly activeTurns = new Map<string, ActiveBuiltinTurnEntry>();
  private readonly sessionModelLocks = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(deps: BuiltinPiWorkerDriverDeps) {
    this.deps = deps;
  }

  private async acquireSessionModelLock(
    sessionId: string,
  ): Promise<() => void> {
    const prev = this.sessionModelLocks.get(sessionId) ?? Promise.resolve();
    let releaseLock!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => current);
    this.sessionModelLocks.set(sessionId, tail);
    await prev.catch(() => undefined);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseLock();
      if (this.sessionModelLocks.get(sessionId) === tail) {
        this.sessionModelLocks.delete(sessionId);
      }
    };
  }

  private async withSessionModelLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const release = await this.acquireSessionModelLock(sessionId);
    try {
      return await fn();
    } finally {
      release();
    }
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
    return this.withSessionModelLock(sessionId, () =>
      this.selectAndVerifySessionModelUnlocked(cliService, sessionId, target),
    );
  }

  private async selectAndVerifySessionModelUnlocked(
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
    let priorCatalog: readonly unknown[];
    try {
      priorCatalog = await cliService.listModels({ sessionId });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new HttpError(
        502,
        'MODEL_SNAPSHOT_FAILED',
        `Failed to inspect prior model selection for session "${sessionId}": ${msg}`,
      );
    }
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
        if (!ok) return false;
        // Verify restored model + variant + effort on readback before claiming rolledBack: true.
        const afterRollbackCatalog = await cliService.listModels({
          sessionId,
        });
        const afterRollback =
          extractSelectedModelFromCatalog(afterRollbackCatalog);
        return Boolean(
          afterRollback && isModelSelectionEqual(afterRollback, priorSelection),
        );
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
      const rolledBack = await rollbackToPrior();
      const msg = error instanceof Error ? error.message : String(error);
      throw new HttpError(
        400,
        'MODEL_SELECT_FAILED',
        `Failed to select model "${runtimeProviderId}/${expectedModelId}" on session "${sessionId}": ${msg}`,
        { rolledBack },
      );
    }

    if (!selectOk) {
      const rolledBack = await rollbackToPrior();
      throw new HttpError(
        400,
        'MODEL_SELECT_FAILED',
        `Runtime rejected model selection "${runtimeProviderId}/${expectedModelId}" on session "${sessionId}".`,
        { rolledBack },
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

  private bindScopedPermissionGate(
    cliService: BuiltinPiCliServiceLike,
    sessionId: string,
    effectiveAccess: 'read' | 'read-write',
    hooks: WorkerDriverHooks,
    turnSignal: AbortSignal,
  ): () => void {
    const rawGate = this.wrapPermissionGate(effectiveAccess, hooks);
    const strictGate: WorkerDriverHooks['requestPermission'] = async (
      permRequest,
      signal,
    ) => {
      try {
        const decision = await rawGate(permRequest, signal ?? turnSignal);
        return decision === 'allow-once' ? 'allow-once' : 'deny';
      } catch {
        return 'deny';
      }
    };

    if (this.deps.bindSessionPermissionHandler) {
      return this.deps.bindSessionPermissionHandler(sessionId, strictGate);
    }

    if (
      typeof cliService.watchEvents === 'function' &&
      typeof cliService.replyPermission === 'function'
    ) {
      const watchAbort = new AbortController();
      const watchEvents = cliService.watchEvents.bind(cliService);
      const replyPermission = cliService.replyPermission.bind(cliService);
      void (async () => {
        try {
          for await (const event of watchEvents(watchAbort.signal)) {
            if (watchAbort.signal.aborted) break;
            if (event.type !== 'permission.ask') continue;
            const payload =
              event.payload &&
              typeof event.payload === 'object' &&
              !Array.isArray(event.payload)
                ? (event.payload as Record<string, unknown>)
                : undefined;
            if (!payload) continue;
            const eventSessionId =
              typeof payload.sessionId === 'string'
                ? payload.sessionId.trim()
                : '';
            if (eventSessionId !== sessionId) continue;
            const requestId =
              typeof payload.requestId === 'string'
                ? payload.requestId.trim()
                : '';
            if (!requestId) continue;
            const agentName =
              typeof payload.agentName === 'string' && payload.agentName.trim()
                ? payload.agentName.trim()
                : 'worker-lite';
            const toolName =
              typeof payload.toolName === 'string' && payload.toolName.trim()
                ? payload.toolName.trim()
                : 'tool';
            const ruleContents = Array.isArray(payload.ruleContents)
              ? payload.ruleContents.map((item) => String(item)).filter(Boolean)
              : [];
            const target =
              (typeof payload.toolDescription === 'string' &&
                payload.toolDescription.trim()) ||
              ruleContents[0] ||
              toolName;
            const reason =
              typeof payload.reason === 'string' && payload.reason.trim()
                ? payload.reason.trim()
                : undefined;

            const decision = await strictGate(
              {
                requestId,
                toolName,
                target,
                action: toolName,
                ...(reason ? { reason } : {}),
                ...(ruleContents.length > 1 ? { items: ruleContents } : {}),
              },
              turnSignal,
            );
            await replyPermission({
              name: agentName,
              requestId,
              reply:
                decision === 'allow-once'
                  ? RuntimePermissionReply.AllowOnce
                  : RuntimePermissionReply.Deny,
            }).catch(() => undefined);
          }
        } catch {
          // Stopped on abort or runtime close.
        }
      })();
      return () => {
        watchAbort.abort();
      };
    }

    throw new HttpError(
      503,
      'PERMISSION_GATE_UNAVAILABLE',
      `Cannot start builtin worker session "${sessionId}": no scoped runtime permission interceptor is available (fail-closed).`,
    );
  }

  async startTurn(
    request: WorkerTurnRequest,
    hooks: WorkerDriverHooks,
  ): Promise<WorkerRunHandle> {
    if (this.disposed) {
      throw new HttpError(
        503,
        'DRIVER_DISPOSED',
        'BuiltinPiWorkerDriver has been disposed and cannot accept new turns.',
      );
    }
    if (request.target.kind !== 'builtin') {
      throw new HttpError(
        400,
        'INVALID_DRIVER_TARGET',
        `BuiltinPiWorkerDriver cannot execute target kind "${request.target.kind}".`,
      );
    }
    if (request.signal?.aborted) {
      throw new HttpError(
        499,
        'TURN_ABORTED',
        `Builtin worker turn "${request.runId}" was aborted before initialization.`,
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

    const controller = new AbortController();
    let runtimeStarted = false;
    let runtimeTerminated = false;
    let runtimeAbortPromise:
      | Promise<{ readonly confirmed: boolean }>
      | undefined;

    let cliService: BuiltinPiCliServiceLike | undefined;
    let boundSessionId: string | undefined;

    const cancelRuntime = (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      controller.abort();
      if (!runtimeStarted || runtimeTerminated) {
        return Promise.resolve({ confirmed: true });
      }
      if (!cliService || !boundSessionId) {
        return Promise.resolve({ confirmed: false });
      }
      if (!runtimeAbortPromise) {
        const activeCli = cliService;
        const activeSessionId = boundSessionId;
        runtimeAbortPromise = activeCli
          .abortSession({
            id: activeSessionId,
            reason: reason ?? 'cancelled',
          })
          .then((res) => ({ confirmed: res?.success === true }))
          .catch(() => ({ confirmed: false }));
      }
      return runtimeAbortPromise;
    };

    const turnEntry: ActiveBuiltinTurnEntry = {
      controller,
      cancelRuntime,
    };
    this.activeTurns.set(request.runId, turnEntry);

    const onExternalAbort = () => {
      void cancelRuntime('signal_aborted');
    };
    if (request.signal) {
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const cleanupInitRegistration = () => {
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
      this.activeTurns.delete(request.runId);
    };

    const assertStillActive = () => {
      if (this.disposed) {
        throw new HttpError(
          503,
          'DRIVER_DISPOSED',
          `BuiltinPiWorkerDriver was disposed while initializing turn "${request.runId}".`,
        );
      }
      if (controller.signal.aborted || request.signal?.aborted) {
        throw new HttpError(
          499,
          'TURN_ABORTED',
          `Builtin worker turn "${request.runId}" was aborted during initialization.`,
        );
      }
    };

    let verified: VerifiedModelSelectionResult;
    let unbindPermission: (() => void) | undefined;
    let releaseSessionLock: (() => void) | undefined;

    try {
      cliService = await this.resolveCliService();
      assertStillActive();

      const requestedSessionId = request.sessionId?.trim();
      if (requestedSessionId) {
        // Verify existing session's frozen agent & canonical workspace BEFORE reusing it.
        if (typeof cliService.getSession !== 'function') {
          throw new HttpError(
            502,
            'SESSION_INSPECT_UNAVAILABLE',
            `Cannot safely reuse session "${requestedSessionId}": runtime does not support getSession inspection.`,
          );
        }
        const inspected = await cliService.getSession({
          id: requestedSessionId,
        });
        assertStillActive();
        if (!inspected?.session) {
          throw new HttpError(
            404,
            'SESSION_NOT_FOUND',
            `Cannot reuse builtin worker session "${requestedSessionId}": session was not found.`,
          );
        }
        const actualAgent = inspected.session.agentName?.trim();
        if (!actualAgent) {
          throw new HttpError(
            403,
            'SESSION_BINDING_MISMATCH',
            `Refusing to reuse session "${requestedSessionId}": bound agentName is unknown.`,
          );
        }
        if (
          effectiveAccess === 'read' &&
          !READONLY_BUILTIN_WORKER_AGENTS.has(actualAgent)
        ) {
          throw new HttpError(
            403,
            'READONLY_ACCESS_VIOLATION',
            `Refusing to reuse writable session "${requestedSessionId}" (agent="${actualAgent}") under access="read".`,
          );
        }
        const explicitRequestedAgent = request.target.agentName?.trim();
        if (explicitRequestedAgent && actualAgent !== explicitRequestedAgent) {
          throw new HttpError(
            409,
            'SESSION_AGENT_MISMATCH',
            `Session "${requestedSessionId}" is bound to agent "${actualAgent}", not requested "${explicitRequestedAgent}".`,
          );
        }
        const actualWorkspace = inspected.session.workspaceDir?.trim();
        if (
          !actualWorkspace ||
          normalizeWorkspaceForCompare(actualWorkspace) !==
            normalizeWorkspaceForCompare(request.workspaceDir)
        ) {
          throw new HttpError(
            409,
            'SESSION_WORKSPACE_MISMATCH',
            `Session "${requestedSessionId}" workspace "${actualWorkspace ?? ''}" does not match requested workspace "${request.workspaceDir}".`,
          );
        }
        boundSessionId = requestedSessionId;
      } else {
        const created = await cliService.createSession({
          name: agentName,
          workspaceDir: request.workspaceDir,
          visibility: 'hidden',
          title: request.title ?? `Worker ${request.profileId}`,
        });
        boundSessionId = created.sessionId?.trim();
        if (!boundSessionId) {
          throw new HttpError(
            502,
            'SESSION_CREATE_FAILED',
            `Runtime did not return a sessionId for builtin worker "${request.profileId}".`,
          );
        }
        assertStillActive();
      }

      // Hold the per-session model lock across select+verify AND initial sendMessage submission
      // so concurrent model writes cannot interleave before this turn is submitted.
      releaseSessionLock = await this.acquireSessionModelLock(boundSessionId);
      assertStillActive();

      verified = await this.selectAndVerifySessionModelUnlocked(
        cliService,
        boundSessionId,
        request.target,
      );
      assertStillActive();

      // Bind scoped single-source permission gate BEFORE sending the turn to runtime.
      unbindPermission = this.bindScopedPermissionGate(
        cliService,
        boundSessionId,
        effectiveAccess,
        hooks,
        controller.signal,
      );
      assertStillActive();
    } catch (error) {
      unbindPermission?.();
      releaseSessionLock?.();
      cleanupInitRegistration();
      throw error;
    }

    const activeCliService = cliService;
    const activeSessionId = boundSessionId;
    const activeUnbindPermission = unbindPermission;
    const activeReleaseSessionLock = releaseSessionLock;

    hooks.onStreamEvent?.({
      type: 'session.ready',
      sessionId: activeSessionId,
      model: `${verified.effectiveModel.providerId}/${verified.effectiveModel.modelId}`,
    });

    const done = (async (): Promise<WorkerRunResult> => {
      let iterator:
        | AsyncIterator<SessionStreamFrameView>
        | Iterator<SessionStreamFrameView>
        | undefined;
      let resolveAbort: (() => void) | undefined;

      try {
        if (controller.signal.aborted || this.disposed) {
          activeReleaseSessionLock?.();
          hooks.onStreamEvent?.({ type: 'turn.finished', status: 'aborted' });
          return {
            runId: request.runId,
            status: 'aborted',
            sessionId: activeSessionId,
            effectiveModel: verified.effectiveModel,
          };
        }

        runtimeStarted = true;
        let opened: Awaited<ReturnType<BuiltinPiCliServiceLike['sendMessage']>>;
        try {
          opened = await activeCliService.sendMessage({
            id: activeSessionId,
            content: request.prompt,
            turnId: request.runId,
          });
        } catch (error) {
          if (controller.signal.aborted) {
            await cancelRuntime('send_aborted');
            runtimeTerminated = true;
            hooks.onStreamEvent?.({ type: 'turn.finished', status: 'aborted' });
            return {
              runId: request.runId,
              status: 'aborted',
              sessionId: activeSessionId,
              effectiveModel: verified.effectiveModel,
            };
          }
          runtimeTerminated = true;
          const message =
            error instanceof Error ? error.message : String(error);
          hooks.onStreamEvent?.({
            type: 'turn.finished',
            status: 'failed',
            error: message,
          });
          return {
            runId: request.runId,
            status: 'failed',
            error: message,
            sessionId: activeSessionId,
            effectiveModel: verified.effectiveModel,
          };
        } finally {
          activeReleaseSessionLock?.();
        }

        if (!opened.ok) {
          runtimeTerminated = true;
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
            sessionId: activeSessionId,
            effectiveModel: verified.effectiveModel,
          };
        }

        let streamedText = '';
        let finalText = '';
        let streamCompleted = false;
        const source = opened.source;
        iterator =
          Symbol.asyncIterator in source
            ? source[Symbol.asyncIterator]()
            : source[Symbol.iterator]();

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

        while (true) {
          if (controller.signal.aborted) {
            await cancelRuntime('aborted');
            hooks.onStreamEvent?.({ type: 'turn.finished', status: 'aborted' });
            return {
              runId: request.runId,
              status: 'aborted',
              sessionId: activeSessionId,
              effectiveModel: verified.effectiveModel,
            };
          }
          const step = await Promise.race([
            Promise.resolve(iterator.next()),
            abortPromise,
          ]);
          if (step === 'aborted' || controller.signal.aborted) {
            await cancelRuntime('aborted');
            hooks.onStreamEvent?.({ type: 'turn.finished', status: 'aborted' });
            return {
              runId: request.runId,
              status: 'aborted',
              sessionId: activeSessionId,
              effectiveModel: verified.effectiveModel,
            };
          }
          if (step.done) break;
          const update = extractStreamUpdate(step.value);
          if (update.error) {
            runtimeTerminated = true;
            hooks.onStreamEvent?.({
              type: 'turn.finished',
              status: 'failed',
              error: update.error,
            });
            return {
              runId: request.runId,
              status: 'failed',
              error: update.error,
              sessionId: activeSessionId,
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
          if (update.done) {
            streamCompleted = true;
            break;
          }
        }

        runtimeTerminated = true;
        const text = (finalText || streamedText).trim();
        if (!streamCompleted) {
          const error =
            'Builtin worker response stream ended prematurely without [DONE] completion frame.';
          hooks.onStreamEvent?.({
            type: 'turn.finished',
            status: 'failed',
            ...(text ? { text } : {}),
            error,
          });
          return {
            runId: request.runId,
            status: 'failed',
            ...(text ? { text } : {}),
            error,
            sessionId: activeSessionId,
            effectiveModel: verified.effectiveModel,
          };
        }

        hooks.onStreamEvent?.({
          type: 'turn.finished',
          status: 'completed',
          ...(text ? { text } : {}),
        });
        return {
          runId: request.runId,
          status: 'completed',
          ...(text ? { text } : {}),
          sessionId: activeSessionId,
          effectiveModel: verified.effectiveModel,
        };
      } catch (error) {
        if (controller.signal.aborted) {
          await cancelRuntime('aborted');
          hooks.onStreamEvent?.({ type: 'turn.finished', status: 'aborted' });
          return {
            runId: request.runId,
            status: 'aborted',
            sessionId: activeSessionId,
            effectiveModel: verified.effectiveModel,
          };
        }
        runtimeTerminated = true;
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
          sessionId: activeSessionId,
          effectiveModel: verified.effectiveModel,
        };
      } finally {
        if (resolveAbort) {
          controller.signal.removeEventListener('abort', resolveAbort);
        }
        if (iterator?.return) {
          void Promise.resolve(iterator.return()).catch(() => undefined);
        }
        activeUnbindPermission?.();
        activeReleaseSessionLock?.();
        cleanupInitRegistration();
      }
    })();

    return {
      runId: request.runId,
      sessionId: activeSessionId,
      done,
      cancel: async (reason?: string) => {
        hooks.onScheduleEvent?.({
          type: 'run.cancelling',
          runId: request.runId,
          ...(reason ? { reason } : {}),
        });
        const { confirmed } = await cancelRuntime(reason ?? 'cancelled');
        await done.catch(() => undefined);
        hooks.onScheduleEvent?.({
          type: 'run.aborted',
          runId: request.runId,
          confirmed,
          ...(reason ? { reason } : {}),
        });
        return { confirmed };
      },
    };
  }

  async dispose(reason = 'driver_disposed'): Promise<void> {
    this.disposed = true;
    const active = [...this.activeTurns.values()];
    await Promise.allSettled(
      active.map((entry) => entry.cancelRuntime(reason)),
    );
    this.activeTurns.clear();
  }
}
