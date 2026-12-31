import type { SessionStreamFrameView } from '@mavis/local-runtime-v2/cli-service';
import { PermissionReply as RuntimePermissionReply } from '@mavis/protocol/local';
import type {
  BuiltinWorkerTargetSpec,
  PermissionReply,
} from '@tiny-bunny/shared-contract';
import { TINY_BUNNY_ROLE_AGENT_NAMES } from '../../agents/roles.js';
import { canonicalizePathWithExistingAncestor } from '../../data-dir.js';
import type { TinyBunnyRuntimeHost } from '../../runtime-host.js';
import { HttpError } from '../../server/validation.js';
import { detectRateLimitInfo } from '../adapters/common.js';
import type {
  AdapterStreamEvent,
  CoreScheduleEvent,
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
import {
  normalizeWorkerProviderId,
  READONLY_BUILTIN_WORKER_AGENTS,
} from '../defaults.js';

export { READONLY_BUILTIN_WORKER_AGENTS } from '../defaults.js';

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
  if ((actual.variant ?? undefined) !== (expected.variant ?? undefined)) {
    return false;
  }
  if ((actual.effort ?? undefined) !== (expected.effort ?? undefined)) {
    return false;
  }
  return true;
}

function safeEmitStreamEvent(
  hooks: WorkerDriverHooks,
  event: AdapterStreamEvent,
): void {
  try {
    hooks.onStreamEvent?.(event);
  } catch {
    // Isolate observer exceptions so turn resources, locks, and permission bindings never leak.
  }
}

function maybeEmitBuiltinRateLimited(
  hooks: WorkerDriverHooks,
  target: BuiltinWorkerTargetSpec,
  rawErrorText: string,
): void {
  const rl = detectRateLimitInfo(rawErrorText);
  if (!rl.rateLimited) return;
  const providerId = normalizeWorkerProviderId(target.providerId);
  const authMode = target.authMode ?? 'api-key';
  safeEmitStreamEvent(hooks, {
    type: 'rate_limited',
    bucketHint: `provider:${providerId}:${authMode}`,
    ...(rl.retryAfterMs !== undefined ? { retryAfterMs: rl.retryAfterMs } : {}),
    ...(rl.message ? { message: rl.message } : {}),
  });
}

function safeEmitScheduleEvent(
  hooks: WorkerDriverHooks,
  event: CoreScheduleEvent,
): void {
  try {
    hooks.onScheduleEvent?.(event);
  } catch {
    // Isolate observer exceptions so cancellation confirmation always completes cleanly.
  }
}

// Shared per-(cliService, sessionId) coordination maps so even multiple driver instances
// sharing one runtime serialize model mutations and enforce exclusive active-turn ownership.
const sharedSessionModelLocks = new WeakMap<
  object,
  Map<string, Promise<void>>
>();
const sharedActiveSessionOwners = new WeakMap<object, Map<string, symbol>>();

function getSessionModelLocksMap(
  cliService: BuiltinPiCliServiceLike,
): Map<string, Promise<void>> {
  let map = sharedSessionModelLocks.get(cliService);
  if (!map) {
    map = new Map<string, Promise<void>>();
    sharedSessionModelLocks.set(cliService, map);
  }
  return map;
}

function getActiveSessionOwnersMap(
  cliService: BuiltinPiCliServiceLike,
): Map<string, symbol> {
  let map = sharedActiveSessionOwners.get(cliService);
  if (!map) {
    map = new Map<string, symbol>();
    sharedActiveSessionOwners.set(cliService, map);
  }
  return map;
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
 * - Enforces exclusive per-session active-turn ownership across the entire turn lifecycle.
 */
export class BuiltinPiWorkerDriver implements WorkerDriver {
  readonly kind = 'builtin' as const;
  readonly waitingSlotPolicy: WaitingSlotPolicy = 'release-all';
  readonly processOwnership: ProcessOwnership = 'per-session';

  private readonly deps: BuiltinPiWorkerDriverDeps;
  private readonly activeTurns = new Map<string, ActiveBuiltinTurnEntry>();
  private disposed = false;

  constructor(deps: BuiltinPiWorkerDriverDeps) {
    this.deps = deps;
  }

  private async acquireSessionModelLock(
    cliService: BuiltinPiCliServiceLike,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (signal?.aborted) {
      throw new HttpError(
        499,
        'TURN_ABORTED',
        `Aborted while waiting for session model lock on "${sessionId}".`,
      );
    }
    const locks = getSessionModelLocksMap(cliService);
    const prev = locks.get(sessionId) ?? Promise.resolve();
    let releaseLock!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => current);
    locks.set(sessionId, tail);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseLock();
      if (locks.get(sessionId) === tail) {
        locks.delete(sessionId);
      }
    };

    if (!signal) {
      await prev.catch(() => undefined);
      return release;
    }

    let onAbort: (() => void) | undefined;
    const abortWait = new Promise<'aborted'>((resolve) => {
      if (signal.aborted) {
        resolve('aborted');
        return;
      }
      onAbort = () => resolve('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      const outcome = await Promise.race([
        prev.catch(() => undefined).then(() => 'acquired' as const),
        abortWait,
      ]);
      if (outcome === 'aborted' || signal.aborted) {
        // Release our node ONLY after `prev` settles so we neither block later waiters nor
        // let them enter the critical section before `prev` finishes.
        void prev.catch(() => undefined).finally(() => release());
        throw new HttpError(
          499,
          'TURN_ABORTED',
          `Aborted while waiting for session model lock on "${sessionId}".`,
        );
      }
      return release;
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private async withSessionModelLock<T>(
    cliService: BuiltinPiCliServiceLike,
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const release = await this.acquireSessionModelLock(cliService, sessionId);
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
    return this.withSessionModelLock(cliService, sessionId, () =>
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
  ): {
    readonly unbind: () => void;
    readonly switchToFailClosedDenyOnly: () => void;
  } {
    const rawGate = this.wrapPermissionGate(effectiveAccess, hooks);
    let denyOnly = false;
    let unbound = false;

    const strictGate: WorkerDriverHooks['requestPermission'] = async (
      permRequest,
      signal,
    ) => {
      if (denyOnly || unbound || turnSignal.aborted || signal?.aborted) {
        return 'deny';
      }
      try {
        const decision = await rawGate(permRequest, signal ?? turnSignal);
        // Re-check cancellation/unbind AFTER awaiting the hook so a late approval after cancel
        // can NEVER authorize tool execution!
        if (denyOnly || unbound || turnSignal.aborted || signal?.aborted) {
          return 'deny';
        }
        return decision === 'allow-once' ? 'allow-once' : 'deny';
      } catch {
        return 'deny';
      }
    };

    if (this.deps.bindSessionPermissionHandler) {
      const releaseHostBinding = this.deps.bindSessionPermissionHandler(
        sessionId,
        strictGate,
      );
      return {
        unbind: () => {
          if (unbound) return;
          unbound = true;
          releaseHostBinding();
        },
        switchToFailClosedDenyOnly: () => {
          denyOnly = true;
        },
      };
    }

    if (
      typeof cliService.watchEvents === 'function' &&
      typeof cliService.replyPermission === 'function'
    ) {
      const watchAbort = new AbortController();
      const watchEvents = cliService.watchEvents.bind(cliService);
      const replyPermission = cliService.replyPermission.bind(cliService);
      const inFlightReqIds = new Set<string>();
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
            if (!requestId || inFlightReqIds.has(requestId)) continue;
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

            inFlightReqIds.add(requestId);
            void (async () => {
              try {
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
              } finally {
                inFlightReqIds.delete(requestId);
              }
            })();
          }
        } catch {
          // Stopped on abort or runtime close.
        }
      })();
      return {
        unbind: () => {
          if (unbound) return;
          unbound = true;
          watchAbort.abort();
        },
        switchToFailClosedDenyOnly: () => {
          denyOnly = true;
        },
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
    const builtinTarget = request.target;
    if (request.signal?.aborted) {
      throw new HttpError(
        499,
        'TURN_ABORTED',
        `Builtin worker turn "${request.runId}" was aborted before initialization.`,
      );
    }
    if (this.activeTurns.has(request.runId)) {
      throw new HttpError(
        409,
        'DUPLICATE_RUN_ID',
        `Builtin worker runId "${request.runId}" is already active.`,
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
    let sendInFlight = false;
    let runtimeTerminated = false;
    let runtimeAbortPromise:
      | Promise<{ readonly confirmed: boolean }>
      | undefined;
    let lastAbortResult: { readonly confirmed: boolean } | undefined;

    let cliService: BuiltinPiCliServiceLike | undefined;
    let boundSessionId: string | undefined;
    let releaseSessionOwnership: (() => void) | undefined;
    let permissionBinding:
      | {
          readonly unbind: () => void;
          readonly switchToFailClosedDenyOnly: () => void;
        }
      | undefined;
    let releaseSessionLock: (() => void) | undefined;

    let turnEntry!: ActiveBuiltinTurnEntry;
    const onExternalAbort = () => {
      void cancelRuntime('signal_aborted', { allowRetry: true });
    };

    const releaseAllTurnResources = () => {
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
      try {
        permissionBinding?.unbind();
      } catch {
        // Isolate host permission unbind failures so session lock/ownership cleanup always completes.
      } finally {
        releaseSessionLock?.();
        releaseSessionOwnership?.();
        if (this.activeTurns.get(request.runId) === turnEntry) {
          this.activeTurns.delete(request.runId);
        }
      }
    };

    const cancelRuntime = (
      reason?: string,
      options?: { readonly allowRetry?: boolean },
    ): Promise<{ readonly confirmed: boolean }> => {
      controller.abort();
      permissionBinding?.switchToFailClosedDenyOnly();
      if (!runtimeStarted || runtimeTerminated) {
        return Promise.resolve({ confirmed: true });
      }
      if (!cliService || !boundSessionId) {
        return Promise.resolve({ confirmed: false });
      }
      if (runtimeAbortPromise) {
        return runtimeAbortPromise;
      }
      if (lastAbortResult && !options?.allowRetry) {
        return Promise.resolve(lastAbortResult);
      }
      const activeCli = cliService;
      const activeSessionId = boundSessionId;
      // Snapshot whether sendMessage() was still in-flight when THIS abortSession() request
      // was dispatched: an abort initiated before sendMessage() finishes can never prove that
      // a late-arriving sendMessage() did not start a turn after the abort ran.
      const startedWhileSendInFlight = sendInFlight;
      const attempt = activeCli
        .abortSession({
          id: activeSessionId,
          reason: reason ?? 'cancelled',
        })
        .then((res) => {
          const confirmed =
            !startedWhileSendInFlight && !sendInFlight && res?.success === true;
          lastAbortResult = { confirmed };
          if (confirmed) {
            runtimeTerminated = true;
            releaseAllTurnResources();
          }
          if (runtimeAbortPromise === attempt) {
            runtimeAbortPromise = undefined;
          }
          return { confirmed };
        })
        .catch(() => {
          lastAbortResult = { confirmed: false };
          if (runtimeAbortPromise === attempt) {
            runtimeAbortPromise = undefined;
          }
          return { confirmed: false };
        });
      runtimeAbortPromise = attempt;
      return attempt;
    };

    turnEntry = {
      controller,
      cancelRuntime: (reason) => cancelRuntime(reason, { allowRetry: true }),
    };
    this.activeTurns.set(request.runId, turnEntry);

    if (request.signal) {
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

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
        const actualWorkspace = inspected.session.workspaceDir;
        if (
          typeof actualWorkspace !== 'string' ||
          actualWorkspace.trim().length === 0 ||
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

      // Claim exclusive active-turn ownership for this `(cliService, sessionId)` across the
      // ENTIRE turn lifecycle so concurrent turns can never overwrite/unbind our permission gate.
      const sessionOwners = getActiveSessionOwnersMap(cliService);
      if (sessionOwners.has(boundSessionId)) {
        throw new HttpError(
          409,
          'SESSION_BUSY',
          `Builtin worker session "${boundSessionId}" already has an active turn in progress.`,
        );
      }
      const ownerToken = Symbol('session-turn-owner');
      const claimedSessionId = boundSessionId;
      sessionOwners.set(claimedSessionId, ownerToken);
      releaseSessionOwnership = () => {
        if (sessionOwners.get(claimedSessionId) === ownerToken) {
          sessionOwners.delete(claimedSessionId);
        }
      };

      // Hold the per-session model lock across select+verify AND initial sendMessage submission
      // so concurrent model writes cannot interleave before this turn is submitted.
      releaseSessionLock = await this.acquireSessionModelLock(
        cliService,
        boundSessionId,
        controller.signal,
      );
      assertStillActive();

      verified = await this.selectAndVerifySessionModelUnlocked(
        cliService,
        boundSessionId,
        request.target,
      );
      assertStillActive();

      // Bind scoped single-source permission gate BEFORE sending the turn to runtime.
      permissionBinding = this.bindScopedPermissionGate(
        cliService,
        boundSessionId,
        effectiveAccess,
        hooks,
        controller.signal,
      );
      assertStillActive();

      // Emit session.ready safely INSIDE the init cleanup boundary with observer throw isolation.
      safeEmitStreamEvent(hooks, {
        type: 'session.ready',
        sessionId: boundSessionId,
        model: `${verified.effectiveModel.providerId}/${verified.effectiveModel.modelId}`,
      });
    } catch (error) {
      releaseAllTurnResources();
      throw error;
    }

    const activeCliService = cliService;
    const activeSessionId = boundSessionId;

    const done = (async (): Promise<WorkerRunResult> => {
      let iterator:
        | AsyncIterator<SessionStreamFrameView>
        | Iterator<SessionStreamFrameView>
        | undefined;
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

      const handleCancelledOutcome = async (
        reason: string,
      ): Promise<WorkerRunResult> => {
        const { confirmed } = await cancelRuntime(reason);
        if (confirmed) {
          runtimeTerminated = true;
          safeEmitStreamEvent(hooks, {
            type: 'turn.finished',
            status: 'aborted',
          });
          return {
            runId: request.runId,
            status: 'aborted',
            sessionId: activeSessionId,
            effectiveModel: verified.effectiveModel,
          };
        }
        const error =
          'Runtime did not confirm aborting builtin worker turn; session remains fail-closed.';
        safeEmitStreamEvent(hooks, {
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
      };

      try {
        if (controller.signal.aborted || this.disposed) {
          runtimeTerminated = true;
          releaseSessionLock?.();
          safeEmitStreamEvent(hooks, {
            type: 'turn.finished',
            status: 'aborted',
          });
          return {
            runId: request.runId,
            status: 'aborted',
            sessionId: activeSessionId,
            effectiveModel: verified.effectiveModel,
          };
        }

        runtimeStarted = true;
        sendInFlight = true;
        let opened: Awaited<ReturnType<BuiltinPiCliServiceLike['sendMessage']>>;
        try {
          const sendPromise = activeCliService.sendMessage({
            id: activeSessionId,
            content: request.prompt,
            turnId: request.runId,
          });
          const raceResult = await Promise.race([
            sendPromise.then((res) => ({ kind: 'sent' as const, res })),
            abortPromise.then(() => ({ kind: 'aborted' as const })),
          ]);
          if (raceResult.kind === 'aborted') {
            // Keep fail-closed protection held until sendPromise settles; if sendMessage later
            // starts a turn, close its iterator, wait for any pre-send abortSession() to finish,
            // and force a brand-new post-send abortSession() before releasing resources.
            void sendPromise.then(
              async (lateRes) => {
                sendInFlight = false;
                if (lateRes.ok) {
                  try {
                    const lateIter =
                      Symbol.asyncIterator in lateRes.source
                        ? lateRes.source[Symbol.asyncIterator]()
                        : lateRes.source[Symbol.iterator]();
                    if (lateIter.return) {
                      void Promise.resolve(lateIter.return()).catch(
                        () => undefined,
                      );
                    }
                  } catch {
                    // ignore iterator close failures
                  }
                  const staleAttempt = runtimeAbortPromise;
                  if (staleAttempt) {
                    await staleAttempt.catch(() => undefined);
                  }
                  await cancelRuntime('late_send_aborted', {
                    allowRetry: true,
                  });
                  return;
                }
                runtimeTerminated = true;
                releaseAllTurnResources();
              },
              () => {
                sendInFlight = false;
                runtimeTerminated = true;
                releaseAllTurnResources();
              },
            );
            return await handleCancelledOutcome('send_aborted');
          }
          sendInFlight = false;
          opened = raceResult.res;
        } catch (error) {
          sendInFlight = false;
          // A rejected/thrown sendMessage() cannot guarantee the runtime did not start
          // processing the turn before failing; require abortSession() confirmation before
          // releasing fail-closed permission protection and exclusive session ownership.
          if (controller.signal.aborted) {
            return await handleCancelledOutcome('send_aborted');
          }
          await cancelRuntime('send_failed');
          const message =
            error instanceof Error ? error.message : String(error);
          maybeEmitBuiltinRateLimited(hooks, builtinTarget, message);
          safeEmitStreamEvent(hooks, {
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
          releaseSessionLock?.();
        }

        if (!opened.ok) {
          runtimeTerminated = true;
          const error = `${opened.body.key}: ${opened.body.message}`;
          maybeEmitBuiltinRateLimited(hooks, builtinTarget, error);
          safeEmitStreamEvent(hooks, {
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

        while (true) {
          if (controller.signal.aborted) {
            return await handleCancelledOutcome('aborted');
          }
          const step = await Promise.race([
            Promise.resolve(iterator.next()),
            abortPromise,
          ]);
          if (step === 'aborted' || controller.signal.aborted) {
            return await handleCancelledOutcome('aborted');
          }
          if (step.done) break;
          const update = extractStreamUpdate(step.value);
          if (update.error) {
            runtimeTerminated = true;
            maybeEmitBuiltinRateLimited(hooks, builtinTarget, update.error);
            safeEmitStreamEvent(hooks, {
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
            safeEmitStreamEvent(hooks, {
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

        const text = (finalText || streamedText).trim();
        if (!streamCompleted) {
          // Premature EOF does not guarantee runtime finished; attempt runtime abort so no
          // runaway execution persists without a fail-closed permission guard.
          await cancelRuntime('premature_eof');
          const error =
            'Builtin worker response stream ended prematurely without [DONE] completion frame.';
          safeEmitStreamEvent(hooks, {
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

        runtimeTerminated = true;
        safeEmitStreamEvent(hooks, {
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
          return await handleCancelledOutcome('aborted');
        }
        // Local stream read failure does not prove runtime stopped: attempt abort before releasing.
        await cancelRuntime('stream_error');
        const message = error instanceof Error ? error.message : String(error);
        maybeEmitBuiltinRateLimited(hooks, builtinTarget, message);
        safeEmitStreamEvent(hooks, {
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
          try {
            void Promise.resolve(iterator.return()).catch(() => undefined);
          } catch {
            // Ignore synchronous iterator.return() failures so cleanup always finishes.
          }
        }
        releaseSessionLock?.();
        if (runtimeTerminated) {
          releaseAllTurnResources();
        } else {
          // Unconfirmed termination: keep fail-closed deny-only permission guard, exclusive
          // session ownership, and activeTurns retry entry until a subsequent cancel()/dispose()
          // confirms runtime exit.
          permissionBinding?.switchToFailClosedDenyOnly();
          if (request.signal) {
            request.signal.removeEventListener('abort', onExternalAbort);
          }
        }
      }
    })();

    return {
      runId: request.runId,
      sessionId: activeSessionId,
      done,
      cancel: async (reason?: string) => {
        safeEmitScheduleEvent(hooks, {
          type: 'run.cancelling',
          runId: request.runId,
          ...(reason ? { reason } : {}),
        });
        const { confirmed } = await cancelRuntime(reason ?? 'cancelled', {
          allowRetry: true,
        });
        await done.catch(() => undefined);
        safeEmitScheduleEvent(hooks, {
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
  }
}
