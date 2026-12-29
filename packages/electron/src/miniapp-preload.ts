import type {
  MiniAppAgentAgents,
  MiniAppAgentModels,
  MiniAppAgentRunEvent,
  MiniAppAgentRunResult,
  MiniAppAgentSessionInfo,
  MiniAppAgentSessionsResult,
  MiniAppBridgeErrorCode,
  MiniAppWindowPatch,
  MiniAppWindowState,
} from '@tiny-bunny/core-contract';
import { contextBridge, type IpcRendererEvent, ipcRenderer } from 'electron';

import { MINIAPP_IPC_CHANNELS } from './channels.js';

const MAX_MESSAGE_APPEND_LENGTH = 100_000;
const MAX_AGENT_REQUEST_ID_LENGTH = 128;

const ALLOWED_WINDOW_PATCH_KEYS = new Set([
  'mode',
  'width',
  'height',
  'x',
  'y',
  'visible',
  'resizable',
  'alwaysOnTop',
  'clickThrough',
  'skipTaskbar',
]);

const KNOWN_ERROR_CODES = new Set<MiniAppBridgeErrorCode>([
  'user_cancelled',
  'invalid_request',
  'text_too_large',
  'not_allowed',
  'target_unavailable',
  'not_permitted',
  'inline_mode',
  'busy',
  'session_not_found',
  'runtime_unavailable',
  'cancelled',
  'result_unknown',
  'request_not_found',
]);

interface MiniAppPreloadBootstrap {
  readonly windowId: string;
  readonly expectedOrigin: string;
}

interface MiniAppIpcResult<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly errorCode?: MiniAppBridgeErrorCode;
  readonly retryable?: boolean;
  readonly reason?: 'session_busy' | 'queue_full';
  readonly forwardedEvents?: number;
}

interface MiniAppBridgeErrorMeta {
  readonly retryable?: boolean;
  readonly reason?: 'session_busy' | 'queue_full';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function makeBridgeError(
  code: MiniAppBridgeErrorCode,
  meta?: MiniAppBridgeErrorMeta,
): Error {
  const err = new Error(code) as Error & {
    retryable?: boolean;
    reason?: 'session_busy' | 'queue_full';
  };
  if (code === 'result_unknown') {
    err.retryable = false;
  } else if (typeof meta?.retryable === 'boolean') {
    err.retryable = meta.retryable;
  }
  if (meta?.reason === 'session_busy' || meta?.reason === 'queue_full') {
    err.reason = meta.reason;
  }
  return err;
}

function generatePageInstanceId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID().replace(/-/gu, '').slice(0, 12);
    }
  } catch {
    // Fall back to timestamp + random suffix below.
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeErrorCode(
  raw: unknown,
  fallback: MiniAppBridgeErrorCode,
): MiniAppBridgeErrorCode {
  if (
    typeof raw === 'string' &&
    KNOWN_ERROR_CODES.has(raw as MiniAppBridgeErrorCode)
  ) {
    return raw as MiniAppBridgeErrorCode;
  }
  return fallback;
}

function isTopLevelSameOrigin(expectedOrigin: string): boolean {
  try {
    return window.top === window && window.location.origin === expectedOrigin;
  } catch {
    return false;
  }
}

function hasUserActivation(): boolean {
  try {
    const activation = (
      navigator as Navigator & { userActivation?: { isActive?: boolean } }
    ).userActivation;
    return activation?.isActive === true;
  } catch {
    return false;
  }
}

function cloneWindowState(state: MiniAppWindowState): MiniAppWindowState {
  if (state.mode === 'inline') {
    return { mode: 'inline' };
  }
  return {
    mode: 'window',
    window: { ...state.window },
  };
}

function validateWindowPatch(raw: unknown): MiniAppWindowPatch {
  if (!isPlainObject(raw)) {
    throw makeBridgeError('invalid_request');
  }
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_WINDOW_PATCH_KEYS.has(key)) {
      throw makeBridgeError('invalid_request');
    }
    if (value === undefined) continue;
    switch (key) {
      case 'mode':
        if (value !== 'inline' && value !== 'window') {
          throw makeBridgeError('invalid_request');
        }
        patch.mode = value;
        break;
      case 'width':
      case 'height':
      case 'x':
      case 'y':
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw makeBridgeError('invalid_request');
        }
        patch[key] = value;
        break;
      case 'visible':
      case 'resizable':
      case 'alwaysOnTop':
      case 'clickThrough':
      case 'skipTaskbar':
        if (typeof value !== 'boolean') {
          throw makeBridgeError('invalid_request');
        }
        patch[key] = value;
        break;
    }
  }
  return patch as MiniAppWindowPatch;
}

function installMiniAppClientBridge(): void {
  // Strictly expose ONLY in the MiniApp's own top-level document on its exact loopback origin.
  if (window.top !== window) return;

  let bootstrap: MiniAppPreloadBootstrap | null = null;
  try {
    const raw = ipcRenderer.sendSync(MINIAPP_IPC_CHANNELS.bootstrap) as unknown;
    if (
      isPlainObject(raw) &&
      typeof raw.windowId === 'string' &&
      raw.windowId.length > 0 &&
      typeof raw.expectedOrigin === 'string' &&
      raw.expectedOrigin.length > 0
    ) {
      bootstrap = {
        windowId: raw.windowId,
        expectedOrigin: raw.expectedOrigin,
      };
    }
  } catch {
    return;
  }

  if (!bootstrap || !isTopLevelSameOrigin(bootstrap.expectedOrigin)) {
    return;
  }

  const expectedOrigin = bootstrap.expectedOrigin;
  const windowId = bootstrap.windowId;

  const assertOriginContext = (): void => {
    if (!isTopLevelSameOrigin(expectedOrigin)) {
      throw makeBridgeError('not_allowed');
    }
  };

  const unwrapResult = <T>(
    response: MiniAppIpcResult<T> | undefined,
    fallbackCode: MiniAppBridgeErrorCode,
  ): T => {
    if (response?.ok) {
      return response.value as T;
    }
    throw makeBridgeError(
      normalizeErrorCode(response?.errorCode, fallbackCode),
      {
        retryable: response?.retryable,
        reason: response?.reason,
      },
    );
  };

  // ---- window.mcode.miniapp.message ----
  const messageApi = Object.freeze({
    async append(text: string): Promise<void> {
      assertOriginContext();
      if (typeof text !== 'string') {
        throw makeBridgeError('invalid_request');
      }
      if (text.length > MAX_MESSAGE_APPEND_LENGTH) {
        throw makeBridgeError('text_too_large');
      }
      let response: MiniAppIpcResult<void> | undefined;
      try {
        response = (await ipcRenderer.invoke(
          MINIAPP_IPC_CHANNELS.messageAppend,
          {
            text,
          },
        )) as MiniAppIpcResult<void>;
      } catch {
        throw makeBridgeError('result_unknown');
      }
      unwrapResult(response, 'result_unknown');
    },
  });

  // ---- window.mcode.miniapp.window (with same-animation-frame update coalescing) ----
  const stateListeners = new Set<(state: MiniAppWindowState) => void>();

  const onWindowStateChanged = (
    _event: IpcRendererEvent,
    nextState: MiniAppWindowState,
  ) => {
    if (!isTopLevelSameOrigin(expectedOrigin)) return;
    if (!nextState || typeof nextState !== 'object') return;
    for (const listener of [...stateListeners]) {
      try {
        listener(cloneWindowState(nextState));
      } catch {
        // Isolate listener failures.
      }
    }
  };
  ipcRenderer.on(MINIAPP_IPC_CHANNELS.windowStateChanged, onWindowStateChanged);

  let pendingPatch: MiniAppWindowPatch = {};
  let pendingUserGesture = false;
  let pendingWaiters: Array<{
    resolve: (state: MiniAppWindowState) => void;
    reject: (error: Error) => void;
  }> = [];
  let flushScheduled = false;
  let pendingRafId: number | null = null;
  let pendingFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const flushWindowUpdateBatch = (): void => {
    if (!flushScheduled) return;
    flushScheduled = false;
    if (pendingRafId !== null) {
      cancelAnimationFrame(pendingRafId);
      pendingRafId = null;
    }
    if (pendingFallbackTimer !== null) {
      clearTimeout(pendingFallbackTimer);
      pendingFallbackTimer = null;
    }
    const patch = pendingPatch;
    const userGesture = pendingUserGesture;
    const waiters = pendingWaiters;
    pendingPatch = {};
    pendingUserGesture = false;
    pendingWaiters = [];

    if (waiters.length === 0) return;

    if (!isTopLevelSameOrigin(expectedOrigin)) {
      const err = makeBridgeError('not_allowed');
      for (const waiter of waiters) waiter.reject(err);
      return;
    }

    void ipcRenderer
      .invoke(MINIAPP_IPC_CHANNELS.windowUpdate, { patch, userGesture })
      .then((response: MiniAppIpcResult<MiniAppWindowState> | undefined) => {
        try {
          const state = unwrapResult(response, 'result_unknown');
          for (const waiter of waiters) {
            waiter.resolve(cloneWindowState(state));
          }
        } catch (error) {
          const err =
            error instanceof Error ? error : makeBridgeError('result_unknown');
          for (const waiter of waiters) waiter.reject(err);
        }
      })
      .catch(() => {
        const err = makeBridgeError('result_unknown');
        for (const waiter of waiters) waiter.reject(err);
      });
  };

  const windowApi = Object.freeze({
    id: windowId,

    async getState(): Promise<MiniAppWindowState> {
      assertOriginContext();
      let response: MiniAppIpcResult<MiniAppWindowState> | undefined;
      try {
        response = (await ipcRenderer.invoke(
          MINIAPP_IPC_CHANNELS.windowGetState,
        )) as MiniAppIpcResult<MiniAppWindowState>;
      } catch {
        throw makeBridgeError('result_unknown');
      }
      return cloneWindowState(unwrapResult(response, 'result_unknown'));
    },

    update(patch: MiniAppWindowPatch): Promise<MiniAppWindowState> {
      try {
        assertOriginContext();
        const validated = validateWindowPatch(patch);
        const gesture = hasUserActivation();
        if (validated.mode !== undefined && !gesture) {
          return Promise.reject(makeBridgeError('not_permitted'));
        }
        pendingPatch = { ...pendingPatch, ...validated };
        if (gesture) pendingUserGesture = true;
        return new Promise<MiniAppWindowState>((resolve, reject) => {
          pendingWaiters.push({ resolve, reject });
          if (!flushScheduled) {
            flushScheduled = true;
            // Pair rAF (visible-frame coalescing) with a 16ms timer fallback so hidden/minimized
            // windows (where Chromium suspends rAF, e.g. after `visible: false`) never stall.
            pendingRafId = requestAnimationFrame(flushWindowUpdateBatch);
            pendingFallbackTimer = setTimeout(flushWindowUpdateBatch, 16);
          }
        });
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : makeBridgeError('invalid_request'),
        );
      }
    },

    async focus(): Promise<void> {
      assertOriginContext();
      if (!hasUserActivation()) {
        throw makeBridgeError('not_permitted');
      }
      let response: MiniAppIpcResult<void> | undefined;
      try {
        response = (await ipcRenderer.invoke(MINIAPP_IPC_CHANNELS.windowFocus, {
          userGesture: true,
        })) as MiniAppIpcResult<void>;
      } catch {
        throw makeBridgeError('result_unknown');
      }
      unwrapResult(response, 'result_unknown');
    },

    onDidChangeState(listener: (state: MiniAppWindowState) => void): {
      dispose(): void;
    } {
      assertOriginContext();
      if (typeof listener !== 'function') {
        throw makeBridgeError('invalid_request');
      }
      stateListeners.add(listener);
      let disposed = false;
      return Object.freeze({
        dispose(): void {
          if (disposed) return;
          disposed = true;
          stateListeners.delete(listener);
        },
      });
    },
  });

  // ---- window.mcode.miniapp.agent (M4 full page Agent Gateway + 3.1.4 session.read) ----
  const pageInstanceId = generatePageInstanceId();
  interface ActiveAgentStreamState {
    readonly listener: (event: MiniAppAgentRunEvent) => void;
    receivedCount: number;
    doneReceived: boolean;
    targetCount?: number;
    resolveDrain?: (completed: boolean) => void;
  }
  const activeAgentStreams = new Map<string, ActiveAgentStreamState>();
  const activeAgentRequestIds = new Set<string>();
  let nextAgentStreamSeq = 1;

  const onAgentStreamEvent = (
    _event: IpcRendererEvent,
    payload: {
      readonly streamId?: string;
      readonly event?: MiniAppAgentRunEvent;
      readonly done?: boolean;
    },
  ) => {
    if (!isTopLevelSameOrigin(expectedOrigin)) return;
    if (!payload || typeof payload.streamId !== 'string') return;
    const stream = activeAgentStreams.get(payload.streamId);
    if (!stream) return;
    if (payload.done === true) {
      stream.doneReceived = true;
      if (
        stream.targetCount === undefined ||
        stream.receivedCount >= stream.targetCount
      ) {
        const done = stream.resolveDrain;
        stream.resolveDrain = undefined;
        done?.(true);
      }
      return;
    }
    if (!payload.event) return;
    stream.receivedCount += 1;
    try {
      stream.listener(payload.event);
    } catch {
      // Isolate page listener exceptions.
    }
    if (
      stream.targetCount !== undefined &&
      stream.receivedCount >= stream.targetCount
    ) {
      const done = stream.resolveDrain;
      stream.resolveDrain = undefined;
      done?.(true);
    }
  };
  ipcRenderer.on(MINIAPP_IPC_CHANNELS.agentStreamEvent, onAgentStreamEvent);

  const cancelAllActiveAgentRuns = () => {
    if (activeAgentRequestIds.size === 0 && activeAgentStreams.size === 0)
      return;
    for (const stream of activeAgentStreams.values()) {
      const done = stream.resolveDrain;
      stream.resolveDrain = undefined;
      done?.(false);
    }
    activeAgentStreams.clear();
    activeAgentRequestIds.clear();
    try {
      ipcRenderer.send(MINIAPP_IPC_CHANNELS.agentCancel, { cancelAll: true });
    } catch {
      // Ignore send errors while tearing down page.
    }
  };
  window.addEventListener('pagehide', cancelAllActiveAgentRuns);
  window.addEventListener('beforeunload', cancelAllActiveAgentRuns);

  const assertAgentOrigin = (): void => {
    if (!isTopLevelSameOrigin(expectedOrigin)) {
      throw makeBridgeError('not_permitted');
    }
  };

  const invokeAgentUnary = async <T>(
    method: string,
    args: unknown,
    fallback: MiniAppBridgeErrorCode = 'runtime_unavailable',
  ): Promise<T> => {
    assertAgentOrigin();
    let response: MiniAppIpcResult<T> | undefined;
    try {
      response = (await ipcRenderer.invoke(MINIAPP_IPC_CHANNELS.agentCall, {
        method,
        args,
      })) as MiniAppIpcResult<T>;
    } catch {
      throw makeBridgeError(fallback);
    }
    return unwrapResult(response, fallback);
  };

  const invokeAgentStream = async (
    method: 'agent.run' | 'agent.answer',
    args: Record<string, unknown>,
    options: unknown,
  ): Promise<MiniAppAgentRunResult> => {
    assertAgentOrigin();
    if (options !== undefined && !isPlainObject(options)) {
      throw makeBridgeError('invalid_request');
    }
    const onEvent = isPlainObject(options) ? options.onEvent : undefined;
    if (onEvent !== undefined && typeof onEvent !== 'function') {
      throw makeBridgeError('invalid_request');
    }

    let requestId: string;
    if (args.requestId !== undefined) {
      if (
        typeof args.requestId !== 'string' ||
        args.requestId.length < 1 ||
        args.requestId.length > MAX_AGENT_REQUEST_ID_LENGTH
      ) {
        throw makeBridgeError('invalid_request');
      }
      if (activeAgentRequestIds.has(args.requestId)) {
        throw makeBridgeError('invalid_request');
      }
      requestId = args.requestId;
    } else {
      requestId = `pg-${pageInstanceId}-${nextAgentStreamSeq}`;
    }

    const streamId = `as-${pageInstanceId}-${nextAgentStreamSeq++}`;
    activeAgentRequestIds.add(requestId);
    const streamState: ActiveAgentStreamState | undefined =
      typeof onEvent === 'function'
        ? {
            listener: onEvent as (event: MiniAppAgentRunEvent) => void,
            receivedCount: 0,
            doneReceived: false,
          }
        : undefined;
    if (streamState) {
      activeAgentStreams.set(streamId, streamState);
    }

    try {
      let response: MiniAppIpcResult<MiniAppAgentRunResult> | undefined;
      try {
        response = (await ipcRenderer.invoke(
          MINIAPP_IPC_CHANNELS.agentStreamStart,
          {
            method,
            streamId,
            requestId,
            hasEventListener: typeof onEvent === 'function',
            args: { ...args, requestId },
          },
        )) as MiniAppIpcResult<MiniAppAgentRunResult>;
      } catch {
        throw makeBridgeError('result_unknown');
      }
      // Electron's `ipcRenderer.invoke` reply and `webContents.send` events traverse separate
      // Mojo pipes, so trailing events sent just before returning can arrive right after the
      // invoke promise settles. Wait for either the exact forwarded event count or the ordered
      // same-channel `done: true` sentinel before unregistering the listener.
      const expectedEvents =
        typeof response?.forwardedEvents === 'number' &&
        response.forwardedEvents > 0
          ? response.forwardedEvents
          : 0;
      if (streamState && streamState.receivedCount < expectedEvents) {
        const drained = await new Promise<boolean>((resolve) => {
          let settled = false;
          const finish = (completed: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            streamState.resolveDrain = undefined;
            resolve(completed);
          };
          const timer = setTimeout(() => finish(false), 5_000);
          streamState.targetCount = expectedEvents;
          streamState.resolveDrain = finish;
          if (streamState.receivedCount >= expectedEvents) {
            finish(true);
          }
        });
        if (!drained && streamState.receivedCount < expectedEvents) {
          throw makeBridgeError('result_unknown');
        }
      }
      return unwrapResult(response, 'result_unknown');
    } finally {
      activeAgentStreams.delete(streamId);
      activeAgentRequestIds.delete(requestId);
    }
  };

  const agentApi = Object.freeze({
    async run(
      input: unknown,
      options?: unknown,
    ): Promise<MiniAppAgentRunResult> {
      assertAgentOrigin();
      if (!isPlainObject(input) || typeof input.text !== 'string') {
        throw makeBridgeError('invalid_request');
      }
      if (input.text.length > MAX_MESSAGE_APPEND_LENGTH) {
        throw makeBridgeError('invalid_request');
      }
      return invokeAgentStream('agent.run', input, options);
    },

    async reply(input: unknown): Promise<void> {
      assertAgentOrigin();
      if (
        !isPlainObject(input) ||
        typeof input.sessionId !== 'string' ||
        !input.sessionId.trim() ||
        typeof input.requestId !== 'string' ||
        !input.requestId.trim() ||
        (input.decision !== 'allowOnce' && input.decision !== 'deny')
      ) {
        throw makeBridgeError('invalid_request');
      }
      await invokeAgentUnary<void>('agent.reply', input, 'runtime_unavailable');
    },

    async answer(
      input: unknown,
      options?: unknown,
    ): Promise<MiniAppAgentRunResult> {
      assertAgentOrigin();
      if (
        !isPlainObject(input) ||
        typeof input.sessionId !== 'string' ||
        !input.sessionId.trim() ||
        typeof input.questionId !== 'string' ||
        !input.questionId.trim() ||
        !Array.isArray(input.answers)
      ) {
        throw makeBridgeError('invalid_request');
      }
      return invokeAgentStream('agent.answer', input, options);
    },

    cancel(requestId: string): void {
      if (!isTopLevelSameOrigin(expectedOrigin)) return;
      if (typeof requestId !== 'string' || !requestId.trim()) return;
      try {
        ipcRenderer.send(MINIAPP_IPC_CHANNELS.agentCancel, { requestId });
      } catch {
        // Unknown or finished ids do nothing.
      }
    },

    async open(sessionId: string): Promise<void> {
      assertAgentOrigin();
      if (typeof sessionId !== 'string' || !sessionId.trim()) {
        throw makeBridgeError('invalid_request');
      }
      await invokeAgentUnary<void>(
        'agent.open',
        { sessionId },
        'runtime_unavailable',
      );
    },

    models(): Promise<MiniAppAgentModels> {
      return invokeAgentUnary<MiniAppAgentModels>(
        'agent.models',
        {},
        'runtime_unavailable',
      );
    },

    agents(): Promise<MiniAppAgentAgents> {
      return invokeAgentUnary<MiniAppAgentAgents>(
        'agent.agents',
        {},
        'runtime_unavailable',
      );
    },

    async create(input?: unknown): Promise<{ readonly sessionId: string }> {
      assertAgentOrigin();
      if (input !== undefined && !isPlainObject(input)) {
        throw makeBridgeError('invalid_request');
      }
      return invokeAgentUnary<{ readonly sessionId: string }>(
        'agent.create',
        input ?? {},
        'runtime_unavailable',
      );
    },

    async session(sessionId?: string): Promise<MiniAppAgentSessionInfo> {
      assertAgentOrigin();
      if (
        sessionId !== undefined &&
        (typeof sessionId !== 'string' || !sessionId.trim())
      ) {
        throw makeBridgeError('invalid_request');
      }
      return invokeAgentUnary<MiniAppAgentSessionInfo>(
        'agent.session',
        sessionId !== undefined ? { sessionId } : {},
        'runtime_unavailable',
      );
    },

    sessions(): Promise<MiniAppAgentSessionsResult> {
      return invokeAgentUnary<MiniAppAgentSessionsResult>(
        'agent.sessions',
        {},
        'runtime_unavailable',
      );
    },
  });

  contextBridge.exposeInMainWorld(
    'mcode',
    Object.freeze({
      miniapp: Object.freeze({
        message: messageApi,
        window: windowApi,
        agent: agentApi,
      }),
    }),
  );
}

installMiniAppClientBridge();
