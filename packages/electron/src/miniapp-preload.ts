import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

import type {
  MiniAppBridgeErrorCode,
  MiniAppWindowPatch,
  MiniAppWindowState,
} from '@tiny-bunny/core-contract'

import { MINIAPP_IPC_CHANNELS } from './channels.js'

const MAX_MESSAGE_APPEND_LENGTH = 100_000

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
])

const KNOWN_ERROR_CODES = new Set<MiniAppBridgeErrorCode>([
  'user_cancelled',
  'invalid_request',
  'text_too_large',
  'not_allowed',
  'target_unavailable',
  'not_permitted',
  'inline_mode',
  'busy',
  'result_unknown',
])

interface MiniAppPreloadBootstrap {
  readonly windowId: string
  readonly expectedOrigin: string
}

interface MiniAppIpcResult<T> {
  readonly ok: boolean
  readonly value?: T
  readonly errorCode?: MiniAppBridgeErrorCode
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function makeBridgeError(code: MiniAppBridgeErrorCode): Error {
  return new Error(code)
}

function normalizeErrorCode(raw: unknown, fallback: MiniAppBridgeErrorCode): MiniAppBridgeErrorCode {
  if (typeof raw === 'string' && KNOWN_ERROR_CODES.has(raw as MiniAppBridgeErrorCode)) {
    return raw as MiniAppBridgeErrorCode
  }
  return fallback
}

function isTopLevelSameOrigin(expectedOrigin: string): boolean {
  try {
    return window.top === window && window.location.origin === expectedOrigin
  } catch {
    return false
  }
}

function hasUserActivation(): boolean {
  try {
    const activation = (navigator as Navigator & { userActivation?: { isActive?: boolean } })
      .userActivation
    return activation?.isActive === true
  } catch {
    return false
  }
}

function cloneWindowState(state: MiniAppWindowState): MiniAppWindowState {
  if (state.mode === 'inline') {
    return { mode: 'inline' }
  }
  return {
    mode: 'window',
    window: { ...state.window },
  }
}

function validateWindowPatch(raw: unknown): MiniAppWindowPatch {
  if (!isPlainObject(raw)) {
    throw makeBridgeError('invalid_request')
  }
  const patch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_WINDOW_PATCH_KEYS.has(key)) {
      throw makeBridgeError('invalid_request')
    }
    if (value === undefined) continue
    switch (key) {
      case 'mode':
        if (value !== 'inline' && value !== 'window') {
          throw makeBridgeError('invalid_request')
        }
        patch.mode = value
        break
      case 'width':
      case 'height':
      case 'x':
      case 'y':
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw makeBridgeError('invalid_request')
        }
        patch[key] = value
        break
      case 'visible':
      case 'resizable':
      case 'alwaysOnTop':
      case 'clickThrough':
      case 'skipTaskbar':
        if (typeof value !== 'boolean') {
          throw makeBridgeError('invalid_request')
        }
        patch[key] = value
        break
    }
  }
  return patch as MiniAppWindowPatch
}

function installMiniAppClientBridge(): void {
  // Strictly expose ONLY in the MiniApp's own top-level document on its exact loopback origin.
  if (window.top !== window) return

  let bootstrap: MiniAppPreloadBootstrap | null = null
  try {
    const raw = ipcRenderer.sendSync(MINIAPP_IPC_CHANNELS.bootstrap) as unknown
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
      }
    }
  } catch {
    return
  }

  if (!bootstrap || !isTopLevelSameOrigin(bootstrap.expectedOrigin)) {
    return
  }

  const expectedOrigin = bootstrap.expectedOrigin
  const windowId = bootstrap.windowId

  const assertOriginContext = (): void => {
    if (!isTopLevelSameOrigin(expectedOrigin)) {
      throw makeBridgeError('not_allowed')
    }
  }

  const unwrapResult = <T>(
    response: MiniAppIpcResult<T> | undefined,
    fallbackCode: MiniAppBridgeErrorCode,
  ): T => {
    if (response && response.ok) {
      return response.value as T
    }
    throw makeBridgeError(normalizeErrorCode(response?.errorCode, fallbackCode))
  }

  // ---- window.mcode.miniapp.message ----
  const messageApi = Object.freeze({
    async append(text: string): Promise<void> {
      assertOriginContext()
      if (typeof text !== 'string') {
        throw makeBridgeError('invalid_request')
      }
      if (text.length > MAX_MESSAGE_APPEND_LENGTH) {
        throw makeBridgeError('text_too_large')
      }
      let response: MiniAppIpcResult<void> | undefined
      try {
        response = (await ipcRenderer.invoke(MINIAPP_IPC_CHANNELS.messageAppend, {
          text,
        })) as MiniAppIpcResult<void>
      } catch {
        throw makeBridgeError('result_unknown')
      }
      unwrapResult(response, 'result_unknown')
    },
  })

  // ---- window.mcode.miniapp.window (with same-animation-frame update coalescing) ----
  const stateListeners = new Set<(state: MiniAppWindowState) => void>()

  const onWindowStateChanged = (_event: IpcRendererEvent, nextState: MiniAppWindowState) => {
    if (!isTopLevelSameOrigin(expectedOrigin)) return
    if (!nextState || typeof nextState !== 'object') return
    for (const listener of [...stateListeners]) {
      try {
        listener(cloneWindowState(nextState))
      } catch {
        // Isolate listener failures.
      }
    }
  }
  ipcRenderer.on(MINIAPP_IPC_CHANNELS.windowStateChanged, onWindowStateChanged)

  let pendingPatch: MiniAppWindowPatch = {}
  let pendingUserGesture = false
  let pendingWaiters: Array<{
    resolve: (state: MiniAppWindowState) => void
    reject: (error: Error) => void
  }> = []
  let flushScheduled = false
  let pendingRafId: number | null = null
  let pendingFallbackTimer: ReturnType<typeof setTimeout> | null = null

  const flushWindowUpdateBatch = (): void => {
    if (!flushScheduled) return
    flushScheduled = false
    if (pendingRafId !== null) {
      cancelAnimationFrame(pendingRafId)
      pendingRafId = null
    }
    if (pendingFallbackTimer !== null) {
      clearTimeout(pendingFallbackTimer)
      pendingFallbackTimer = null
    }
    const patch = pendingPatch
    const userGesture = pendingUserGesture
    const waiters = pendingWaiters
    pendingPatch = {}
    pendingUserGesture = false
    pendingWaiters = []

    if (waiters.length === 0) return

    if (!isTopLevelSameOrigin(expectedOrigin)) {
      const err = makeBridgeError('not_allowed')
      for (const waiter of waiters) waiter.reject(err)
      return
    }

    void ipcRenderer
      .invoke(MINIAPP_IPC_CHANNELS.windowUpdate, { patch, userGesture })
      .then((response: MiniAppIpcResult<MiniAppWindowState> | undefined) => {
        try {
          const state = unwrapResult(response, 'result_unknown')
          for (const waiter of waiters) {
            waiter.resolve(cloneWindowState(state))
          }
        } catch (error) {
          const err = error instanceof Error ? error : makeBridgeError('result_unknown')
          for (const waiter of waiters) waiter.reject(err)
        }
      })
      .catch(() => {
        const err = makeBridgeError('result_unknown')
        for (const waiter of waiters) waiter.reject(err)
      })
  }

  const windowApi = Object.freeze({
    id: windowId,

    async getState(): Promise<MiniAppWindowState> {
      assertOriginContext()
      let response: MiniAppIpcResult<MiniAppWindowState> | undefined
      try {
        response = (await ipcRenderer.invoke(
          MINIAPP_IPC_CHANNELS.windowGetState,
        )) as MiniAppIpcResult<MiniAppWindowState>
      } catch {
        throw makeBridgeError('result_unknown')
      }
      return cloneWindowState(unwrapResult(response, 'result_unknown'))
    },

    update(patch: MiniAppWindowPatch): Promise<MiniAppWindowState> {
      try {
        assertOriginContext()
        const validated = validateWindowPatch(patch)
        const gesture = hasUserActivation()
        if (validated.mode !== undefined && !gesture) {
          return Promise.reject(makeBridgeError('not_permitted'))
        }
        pendingPatch = { ...pendingPatch, ...validated }
        if (gesture) pendingUserGesture = true
        return new Promise<MiniAppWindowState>((resolve, reject) => {
          pendingWaiters.push({ resolve, reject })
          if (!flushScheduled) {
            flushScheduled = true
            // Pair rAF (visible-frame coalescing) with a 16ms timer fallback so hidden/minimized
            // windows (where Chromium suspends rAF, e.g. after `visible: false`) never stall.
            pendingRafId = requestAnimationFrame(flushWindowUpdateBatch)
            pendingFallbackTimer = setTimeout(flushWindowUpdateBatch, 16)
          }
        })
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : makeBridgeError('invalid_request'))
      }
    },

    async focus(): Promise<void> {
      assertOriginContext()
      if (!hasUserActivation()) {
        throw makeBridgeError('not_permitted')
      }
      let response: MiniAppIpcResult<void> | undefined
      try {
        response = (await ipcRenderer.invoke(MINIAPP_IPC_CHANNELS.windowFocus, {
          userGesture: true,
        })) as MiniAppIpcResult<void>
      } catch {
        throw makeBridgeError('result_unknown')
      }
      unwrapResult(response, 'result_unknown')
    },

    onDidChangeState(listener: (state: MiniAppWindowState) => void): { dispose(): void } {
      assertOriginContext()
      if (typeof listener !== 'function') {
        throw makeBridgeError('invalid_request')
      }
      stateListeners.add(listener)
      let disposed = false
      return Object.freeze({
        dispose(): void {
          if (disposed) return
          disposed = true
          stateListeners.delete(listener)
        },
      })
    },
  })

  // ---- window.mcode.miniapp.agent (M3 scope: forwards to Main/Core, rejects not_permitted) ----
  const invokeAgent = async (method: string, args: unknown): Promise<never> => {
    assertOriginContext()
    let response: MiniAppIpcResult<unknown> | undefined
    try {
      response = (await ipcRenderer.invoke(MINIAPP_IPC_CHANNELS.agentCall, {
        method,
        args,
      })) as MiniAppIpcResult<unknown>
    } catch {
      throw makeBridgeError('not_permitted')
    }
    throw makeBridgeError(normalizeErrorCode(response?.errorCode, 'not_permitted'))
  }

  const agentApi = Object.freeze({
    run: (input: unknown) => invokeAgent('agent.run', input),
    reply: (input: unknown) => invokeAgent('agent.reply', input),
    answer: (input: unknown) => invokeAgent('agent.answer', input),
    cancel: (_requestId: string): void => {
      // No-op in M3 (no active agent runs).
    },
    open: (sessionId: string) => invokeAgent('agent.open', { sessionId }),
    models: () => invokeAgent('agent.models', {}),
    agents: () => invokeAgent('agent.agents', {}),
    create: (input?: unknown) => invokeAgent('agent.create', input ?? {}),
  })

  contextBridge.exposeInMainWorld(
    'mcode',
    Object.freeze({
      miniapp: Object.freeze({
        message: messageApi,
        window: windowApi,
        agent: agentApi,
      }),
    }),
  )
}

installMiniAppClientBridge()
