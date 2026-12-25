import { createHash, randomUUID } from 'node:crypto'

import {
  BrowserWindow,
  dialog,
  ipcMain,
  screen,
  session,
  WebContentsView,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Rectangle,
} from 'electron'

import type {
  MiniAppBridgeErrorCode,
  MiniAppLaunchCoordinates,
  MiniAppMessageAppendResult,
  MiniAppPresenterSignal,
  MiniAppSurfaceWindowSpec,
  MiniAppWindowOptions,
  MiniAppWindowPatch,
  MiniAppWindowState,
} from '@tiny-bunny/core-contract'

import { MINIAPP_IPC_CHANNELS, type ShellLayoutMode } from './channels.js'
import { CoreHttpError, type CoreManager } from './core-manager.js'

const MAX_MESSAGE_APPEND_LENGTH = 100_000
const MIN_WINDOW_DIM = 200
const MAX_WINDOW_DIM = 10_000
const DEFAULT_POPOUT_WIDTH = 960
const DEFAULT_POPOUT_HEIGHT = 700
const DEFAULT_MIN_WIDTH = 480
const DEFAULT_MIN_HEIGHT = 360
const MAX_401_RETRIES_PER_WINDOW = 2
const RETRY_WINDOW_MS = 10_000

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

export interface MessageAppendConfirmRequest {
  readonly appId: string
  readonly displayName: string
  readonly text: string
}

export interface MiniAppViewManagerOptions {
  readonly coreManager: CoreManager
  readonly getMainWindow: () => BrowserWindow | null
  readonly miniAppPreloadPath: string
  /** Optional confirmation hook (defaults to per-call native `dialog.showMessageBox`). */
  readonly confirmMessageAppend?: (request: MessageAppendConfirmRequest) => Promise<boolean>
  /** Optional headless/offscreen visibility override for automated verification. */
  readonly showPopoutWindows?: boolean
}

interface ManagedMiniAppSurface {
  readonly appId: string
  readonly windowId: string
  readonly webContentsId: number
  readonly partition: string
  readonly view: WebContentsView
  coords: MiniAppLaunchCoordinates
  mode: 'inline' | 'window'
  modeTransitionInFlight: boolean
  popoutWindow: BrowserWindow | null
  popoutVisible: boolean
  popoutResizable: boolean
  popoutFrame: boolean
  popoutTransparent: boolean
  popoutAlwaysOnTop: boolean
  popoutClickThrough: boolean
  popoutSkipTaskbar: boolean
  popoutMinWidth: number
  popoutMinHeight: number
  lastInlineBounds: Rectangle | null
  closingPopout: boolean
  disposing: boolean
  unauthorizedRecoveryPromise: Promise<void> | null
  unauthorizedRecoveryTimestamps: number[]
  lastDraftAppend?: MiniAppMessageAppendResult
}

interface MiniAppIpcResult<T> {
  readonly ok: boolean
  readonly value?: T
  readonly errorCode?: MiniAppBridgeErrorCode
}

function okResult<T>(value: T): MiniAppIpcResult<T> {
  return { ok: true, value }
}

function errResult(errorCode: MiniAppBridgeErrorCode): MiniAppIpcResult<never> {
  return { ok: false, errorCode }
}

function sanitizePartitionId(appId: string): string {
  const trimmed = appId.trim()
  const prefix = (trimmed.replace(/[^a-zA-Z0-9._-]/gu, '_') || 'unknown').slice(0, 48)
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 12)
  return `${prefix}-${digest}`
}

export function buildMiniAppPartition(appId: string): string {
  return `persist:miniapp-${sanitizePartitionId(appId)}`
}

function parseExactLoopbackOrigin(origin: string): { origin: string; port: string } | null {
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port) {
      return null
    }
    return { origin: parsed.origin, port: parsed.port }
  } catch {
    return null
  }
}

function isExactLoopbackOriginUrl(targetUrl: string, expectedOrigin: string): boolean {
  const expected = parseExactLoopbackOrigin(expectedOrigin)
  if (!expected) return false
  try {
    const parsed = new URL(targetUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'ws:') return false
    if (parsed.hostname !== '127.0.0.1') return false
    return parsed.port === expected.port
  } catch {
    return false
  }
}

function isExactHttpNavigationUrl(targetUrl: string, expectedOrigin: string): boolean {
  const expected = parseExactLoopbackOrigin(expectedOrigin)
  if (!expected) return false
  try {
    const parsed = new URL(targetUrl)
    return (
      parsed.protocol === 'http:' &&
      parsed.hostname === '127.0.0.1' &&
      parsed.port === expected.port
    )
  } catch {
    return false
  }
}

export function validateLaunchCoordinates(coords: MiniAppLaunchCoordinates): {
  readonly expectedOrigin: string
  readonly entryUrl: string
} {
  const expected = parseExactLoopbackOrigin(coords.origin)
  if (!expected || Number(expected.port) !== coords.port) {
    throw new Error(`Refusing invalid loopback MiniApp origin: ${coords.origin}`)
  }
  if (
    !coords.loopbackHeader ||
    typeof coords.loopbackHeader.name !== 'string' ||
    !coords.loopbackHeader.name.trim() ||
    typeof coords.loopbackHeader.value !== 'string' ||
    !coords.loopbackHeader.value.trim()
  ) {
    throw new Error(`Refusing MiniApp launch without valid loopback credential header.`)
  }
  const rawPath = typeof coords.surfacePath === 'string' ? coords.surfacePath.trim() : ''
  if (
    !rawPath ||
    rawPath.includes('\\') ||
    rawPath.includes('//') ||
    rawPath.includes('@') ||
    rawPath.includes('?') ||
    rawPath.includes('#') ||
    /[\x00-\x1f\x7f]/u.test(rawPath)
  ) {
    throw new Error(`Refusing unsafe MiniApp surface path: ${coords.surfacePath}`)
  }
  const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  if (normalizedPath === '/__mavis' || normalizedPath.startsWith('/__mavis/')) {
    throw new Error(`Refusing Host-reserved MiniApp surface path: ${normalizedPath}`)
  }
  let resolved: URL
  try {
    resolved = new URL(normalizedPath, expected.origin)
  } catch {
    throw new Error(`Refusing unparseable MiniApp surface URL: ${normalizedPath}`)
  }
  if (resolved.origin !== expected.origin) {
    throw new Error(`Refusing cross-origin MiniApp surface URL: ${resolved.origin}`)
  }
  return {
    expectedOrigin: expected.origin,
    entryUrl: resolved.toString(),
  }
}

function buildSurfaceEntryUrl(coords: MiniAppLaunchCoordinates): string {
  return validateLaunchCoordinates(coords).entryUrl
}

function clampDim(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

function overlapsAnyDisplay(rect: Rectangle): boolean {
  const displays = screen.getAllDisplays()
  if (displays.length === 0) return true
  const right = rect.x + rect.width
  const bottom = rect.y + rect.height
  return displays.some((display) => {
    const b = display.bounds
    const overlapW = Math.min(right, b.x + b.width) - Math.max(rect.x, b.x)
    const overlapH = Math.min(bottom, b.y + b.height) - Math.max(rect.y, b.y)
    return overlapW > 0 && overlapH > 0
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function mapCoreErrorToBridgeCode(
  error: unknown,
  fallback: MiniAppBridgeErrorCode,
): MiniAppBridgeErrorCode {
  if (error instanceof CoreHttpError) {
    const code = (error.errorCode ?? '').toUpperCase()
    const msg = error.message.toLowerCase()
    if (code === 'NOT_ALLOWED' || msg === 'not_allowed') {
      return 'not_allowed'
    }
    if (code === 'NOT_PERMITTED' || msg === 'not_permitted') {
      return 'not_permitted'
    }
    if (code === 'TEXT_TOO_LARGE' || msg === 'text_too_large') {
      return 'text_too_large'
    }
    if (code === 'TARGET_UNAVAILABLE' || msg === 'target_unavailable') {
      return 'target_unavailable'
    }
    if (code === 'BUSY' || msg === 'busy') {
      return 'busy'
    }
    if (
      code === 'VALIDATION_ERROR' ||
      code === 'INVALID_REQUEST' ||
      msg === 'invalid_request'
    ) {
      return 'invalid_request'
    }
    if (error.statusCode === 403) return 'not_permitted'
    if (error.statusCode === 413) return 'text_too_large'
    if (error.statusCode === 404) return 'target_unavailable'
    if (error.statusCode === 409) return 'busy'
    if (error.statusCode === 400) return 'invalid_request'
  }
  return fallback
}

/**
 * Owns every isolated MiniApp `WebContentsView`, its dedicated `persist:miniapp-<id>` session,
 * exact-origin loopback credential injection, cross-origin navigation blocking, 401 generation
 * recovery, `mode: 'window'` popout `BrowserWindow` lifecycle, and verified preload bridge IPC.
 *
 * Security invariant: launch coordinates, `viewToken`s, and loopback credentials stay strictly
 * inside Electron Main and NEVER enter the Shell UI Renderer.
 */
export class MiniAppViewManager {
  private readonly coreManager: CoreManager
  private readonly getMainWindow: () => BrowserWindow | null
  private readonly miniAppPreloadPath: string
  private readonly confirmMessageAppend: (request: MessageAppendConfirmRequest) => Promise<boolean>
  private readonly showPopoutWindows: boolean

  private readonly surfaces = new Map<string, ManagedMiniAppSurface>()
  private readonly surfaceByWebContentsId = new Map<number, ManagedMiniAppSurface>()
  private readonly openSequenceByApp = new Map<string, number>()
  private activeInlineAppId: string | null = null
  private currentShellLayoutMode: ShellLayoutMode = 'narrow'
  private boundMainWindow: BrowserWindow | null = null
  private disposed = false

  private readonly onMainWindowResizeBound = () => {
    this.syncInlineBounds()
  }

  constructor(options: MiniAppViewManagerOptions) {
    this.coreManager = options.coreManager
    this.getMainWindow = options.getMainWindow
    this.miniAppPreloadPath = options.miniAppPreloadPath
    this.showPopoutWindows = options.showPopoutWindows ?? true
    this.confirmMessageAppend =
      options.confirmMessageAppend ?? ((request) => this.showNativeAppendConfirmation(request))

    this.registerIpcHandlers()
  }

  getActiveInlineAppId(): string | null {
    return this.activeInlineAppId
  }

  /** Test/verification introspection (Main-process only; never exposed over Shell IPC). */
  getSurfaceHandle(appId: string):
    | {
        readonly appId: string
        readonly windowId: string
        readonly partition: string
        readonly mode: 'inline' | 'window'
        readonly view: WebContentsView
        readonly popoutWindow: BrowserWindow | null
        readonly origin: string
        readonly generation: string
      }
    | undefined {
    const surface = this.surfaces.get(appId)
    if (!surface || surface.disposing) return undefined
    return {
      appId: surface.appId,
      windowId: surface.windowId,
      partition: surface.partition,
      mode: surface.mode,
      view: surface.view,
      popoutWindow: surface.popoutWindow,
      origin: surface.coords.origin,
      generation: surface.coords.generation,
    }
  }

  onShellLayoutModeChange(mode: ShellLayoutMode): void {
    this.currentShellLayoutMode = mode
    if (mode !== 'desk') {
      this.detachInlineViewsFromMainWindow()
      return
    }
    if (this.activeInlineAppId) {
      const surface = this.surfaces.get(this.activeInlineAppId)
      if (surface && surface.mode === 'inline') {
        this.attachInlineSurface(surface)
      }
    }
  }

  private nextOpenSeq(appId: string): number {
    const next = (this.openSequenceByApp.get(appId) ?? 0) + 1
    this.openSequenceByApp.set(appId, next)
    return next
  }

  private isOpenSeqCurrent(appId: string, seq: number): boolean {
    return !this.disposed && this.openSequenceByApp.get(appId) === seq
  }

  async openMiniApp(appId: string): Promise<void> {
    if (this.disposed) return
    const seq = this.nextOpenSeq(appId)
    const viewToken = await this.coreManager.openMiniApp(appId)
    if (!this.isOpenSeqCurrent(appId, seq)) return
    if (!viewToken) {
      throw new Error(`Core did not return a viewToken when opening MiniApp "${appId}".`)
    }
    await this.openWithViewTokenInternal(appId, viewToken, seq)
  }

  async openFromSignal(signal: MiniAppPresenterSignal): Promise<void> {
    if (this.disposed) return
    if (signal.kind === 'close') {
      await this.closeMiniApp(signal.appId)
      return
    }
    if (signal.kind === 'generation.changed') {
      await this.handleGenerationChanged(signal.appId, signal.generation)
      return
    }
    if (signal.kind === 'open') {
      if (signal.viewToken) {
        await this.openWithViewToken(signal.appId, signal.viewToken)
      } else {
        await this.openMiniApp(signal.appId)
      }
    }
  }

  async handleGenerationChanged(appId: string, newGeneration?: string): Promise<void> {
    if (this.disposed) return
    const surface = this.surfaces.get(appId)
    if (!surface || surface.disposing) return
    if (newGeneration && surface.coords.generation === newGeneration) return
    await this.recoverFromUnauthorized(appId, surface.coords.generation)
  }

  async openWithViewToken(appId: string, viewToken: string): Promise<void> {
    if (this.disposed) return
    const seq = this.nextOpenSeq(appId)
    await this.openWithViewTokenInternal(appId, viewToken, seq)
  }

  private async openWithViewTokenInternal(
    appId: string,
    viewToken: string,
    seq: number,
  ): Promise<void> {
    if (!this.isOpenSeqCurrent(appId, seq)) return
    const coords = await this.coreManager.redeemMiniAppLaunch(appId, viewToken)
    if (!this.isOpenSeqCurrent(appId, seq)) return
    await this.mountOrReloadSurface(coords, seq)
  }

  async closeMiniApp(appId: string): Promise<void> {
    // Advance the per-app open sequence immediately so any in-flight open/redeem/mount aborts.
    this.nextOpenSeq(appId)
    const surface = this.surfaces.get(appId)
    if (!surface || surface.disposing) {
      if (this.activeInlineAppId === appId) {
        this.activeInlineAppId = null
      }
      return
    }
    surface.disposing = true
    this.surfaces.delete(appId)
    this.surfaceByWebContentsId.delete(surface.webContentsId)
    if (this.activeInlineAppId === appId) {
      this.activeInlineAppId = null
    }

    // Clear webRequest hooks bound to this isolated partition so no credentials linger.
    try {
      const viewSession = session.fromPartition(surface.partition)
      viewSession.webRequest.onBeforeSendHeaders(null)
      viewSession.webRequest.onCompleted(null)
    } catch {
      // Ignore session teardown errors.
    }

    this.detachViewFromMainWindow(surface.view)

    if (surface.popoutWindow && !surface.popoutWindow.isDestroyed()) {
      surface.closingPopout = true
      try {
        surface.popoutWindow.contentView.removeChildView(surface.view)
      } catch {
        // Ignore view detachment errors.
      }
      surface.popoutWindow.destroy()
      surface.popoutWindow = null
    }

    try {
      const wc = surface.view.webContents
      if (wc && !wc.isDestroyed()) {
        wc.close({ waitForBeforeUnload: false })
      }
    } catch {
      // Ignore webContents close errors.
    }
  }

  async disposeAll(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.unregisterIpcHandlers()
    if (this.boundMainWindow && !this.boundMainWindow.isDestroyed()) {
      this.boundMainWindow.removeListener('resize', this.onMainWindowResizeBound)
    }
    this.boundMainWindow = null
    for (const appId of [...this.surfaces.keys()]) {
      await this.closeMiniApp(appId)
    }
  }

  private async mountOrReloadSurface(coords: MiniAppLaunchCoordinates, seq: number): Promise<void> {
    if (!this.isOpenSeqCurrent(coords.appId, seq)) return
    const targetUrl = buildSurfaceEntryUrl(coords)
    const existing = this.surfaces.get(coords.appId)

    if (
      existing &&
      !existing.disposing &&
      existing.view.webContents &&
      !existing.view.webContents.isDestroyed()
    ) {
      const generationChanged =
        existing.coords.generation !== coords.generation ||
        existing.coords.origin !== coords.origin ||
        existing.coords.loopbackHeader.value !== coords.loopbackHeader.value
      existing.coords = coords
      if (existing.popoutWindow && !existing.popoutWindow.isDestroyed()) {
        existing.popoutWindow.setTitle(coords.displayName)
      }
      if (existing.mode === 'inline') {
        this.activeInlineAppId = coords.appId
        this.attachInlineSurface(existing)
      } else if (existing.popoutWindow && !existing.popoutWindow.isDestroyed()) {
        if (this.showPopoutWindows) {
          existing.popoutWindow.show()
          existing.popoutWindow.focus()
        }
      }
      if (generationChanged || existing.view.webContents.getURL() !== targetUrl) {
        await existing.view.webContents.loadURL(targetUrl)
      }
      return
    }

    const partition = buildMiniAppPartition(coords.appId)
    const viewSession = session.fromPartition(partition)

    // Deny privileged Chromium permission requests by default inside MiniApp views.
    viewSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false)
    })

    const view = new WebContentsView({
      webPreferences: {
        preload: this.miniAppPreloadPath,
        partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: false,
      },
    })

    const webContentsId = view.webContents.id
    const spec = coords.surfaceWindow
    const surface: ManagedMiniAppSurface = {
      appId: coords.appId,
      windowId: `mw-${randomUUID().slice(0, 12)}`,
      webContentsId,
      partition,
      view,
      coords,
      mode: 'inline',
      modeTransitionInFlight: false,
      popoutWindow: null,
      popoutVisible: true,
      popoutResizable: spec?.resizable ?? true,
      popoutFrame: spec?.frame ?? true,
      popoutTransparent: spec?.transparent === true && spec?.frame === false,
      popoutAlwaysOnTop: false,
      popoutClickThrough: false,
      popoutSkipTaskbar: spec?.skipTaskbar ?? false,
      popoutMinWidth: clampDim(spec?.minWidth ?? DEFAULT_MIN_WIDTH, MIN_WINDOW_DIM, MAX_WINDOW_DIM),
      popoutMinHeight: clampDim(
        spec?.minHeight ?? DEFAULT_MIN_HEIGHT,
        MIN_WINDOW_DIM,
        MAX_WINDOW_DIM,
      ),
      lastInlineBounds: null,
      closingPopout: false,
      disposing: false,
      unauthorizedRecoveryPromise: null,
      unauthorizedRecoveryTimestamps: [],
    }

    this.surfaces.set(coords.appId, surface)
    this.surfaceByWebContentsId.set(webContentsId, surface)

    // Inject per-generation loopback credential ONLY to exact `http(s?->http)/ws://127.0.0.1:<port>/*`.
    viewSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = { ...details.requestHeaders }
      const current = this.surfaces.get(coords.appId)
      const headerName = current?.coords.loopbackHeader.name
      const headerValue = current?.coords.loopbackHeader.value
      const expectedOrigin = current?.coords.origin

      if (headerName) {
        const lower = headerName.toLowerCase()
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === lower) {
            delete headers[key]
          }
        }
      }

      if (
        headerName &&
        headerValue &&
        expectedOrigin &&
        isExactLoopbackOriginUrl(details.url, expectedOrigin)
      ) {
        headers[headerName] = headerValue
      }
      callback({ requestHeaders: headers })
    })

    // Detect 401 from bound loopback origin (stale generation after plugin restart) and rotate.
    viewSession.webRequest.onCompleted((details) => {
      if (details.statusCode !== 401) return
      const current = this.surfaces.get(coords.appId)
      if (!current || current.disposing) return
      if (details.webContentsId !== current.webContentsId) return
      if (!isExactLoopbackOriginUrl(details.url, current.coords.origin)) return
      void this.recoverFromUnauthorized(coords.appId, current.coords.generation)
    })

    // Strictly block popups, cross-origin navigations, and cross-origin redirects.
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view.webContents.on('will-navigate', (event, url) => {
      const current = this.surfaces.get(coords.appId)
      if (!current || !isExactHttpNavigationUrl(url, current.coords.origin)) {
        event.preventDefault()
      }
    })
    view.webContents.on('will-redirect', (event, url) => {
      const current = this.surfaces.get(coords.appId)
      if (!current || !isExactHttpNavigationUrl(url, current.coords.origin)) {
        event.preventDefault()
      }
    })
    view.webContents.on('will-frame-navigate', (event) => {
      const current = this.surfaces.get(coords.appId)
      if (!current || !isExactHttpNavigationUrl(event.url, current.coords.origin)) {
        event.preventDefault()
      }
    })

    // Ctrl+W / Cmd+W in popped-out window returns the MiniApp view smoothly back to inline.
    view.webContents.on('before-input-event', (event, input) => {
      const current = this.surfaces.get(coords.appId)
      if (!current || current.mode !== 'window') return
      const isCloseShortcut =
        input.type === 'keyDown' &&
        input.key.toLowerCase() === 'w' &&
        (input.control || input.meta) &&
        !input.alt &&
        !input.shift
      if (isCloseShortcut) {
        event.preventDefault()
        void this.returnToInline(coords.appId)
      }
    })

    view.webContents.once('destroyed', () => {
      this.surfaceByWebContentsId.delete(webContentsId)
    })

    if (!this.isOpenSeqCurrent(coords.appId, seq)) {
      await this.closeMiniApp(coords.appId)
      return
    }

    this.activeInlineAppId = coords.appId
    this.attachInlineSurface(surface)
    await view.webContents.loadURL(targetUrl)
    if (!this.isOpenSeqCurrent(coords.appId, seq)) {
      if (this.surfaces.get(coords.appId) === surface) {
        await this.closeMiniApp(coords.appId)
      }
    }
  }

  private async recoverFromUnauthorized(appId: string, staleGeneration: string): Promise<void> {
    const surface = this.surfaces.get(appId)
    if (!surface || surface.disposing || this.disposed) return
    if (surface.unauthorizedRecoveryPromise) {
      return surface.unauthorizedRecoveryPromise
    }

    const now = Date.now()
    surface.unauthorizedRecoveryTimestamps = surface.unauthorizedRecoveryTimestamps.filter(
      (ts) => now - ts < RETRY_WINDOW_MS,
    )
    if (surface.unauthorizedRecoveryTimestamps.length >= MAX_401_RETRIES_PER_WINDOW) {
      return
    }
    surface.unauthorizedRecoveryTimestamps.push(now)

    const task = (async () => {
      try {
        const viewToken = await this.coreManager.openMiniApp(appId)
        if (!viewToken || surface.disposing || this.disposed) return
        const nextCoords = await this.coreManager.redeemMiniAppLaunch(appId, viewToken)
        if (surface.disposing || this.disposed) return
        const current = this.surfaces.get(appId)
        if (!current || current !== surface) return
        current.coords = nextCoords
        const wc = current.view.webContents
        if (wc && !wc.isDestroyed()) {
          const targetUrl = buildSurfaceEntryUrl(nextCoords)
          await wc.loadURL(targetUrl)
        }
      } catch {
        // Leave page in 401 state if runtime is permanently unavailable.
      }
    })().finally(() => {
      if (surface.unauthorizedRecoveryPromise === task) {
        surface.unauthorizedRecoveryPromise = null
      }
    })

    surface.unauthorizedRecoveryPromise = task
    return task
  }

  private ensureMainWindowResizeHook(win: BrowserWindow): void {
    if (this.boundMainWindow === win) return
    if (this.boundMainWindow && !this.boundMainWindow.isDestroyed()) {
      this.boundMainWindow.removeListener('resize', this.onMainWindowResizeBound)
    }
    this.boundMainWindow = win
    win.on('resize', this.onMainWindowResizeBound)
  }

  private computeInlineBounds(win: BrowserWindow): Rectangle {
    const content = win.getContentBounds()
    const chatRailWidth = Math.min(420, Math.max(320, Math.round(content.width * 0.4)))
    const x = Math.min(chatRailWidth, Math.max(0, content.width - MIN_WINDOW_DIM))
    const width = Math.max(MIN_WINDOW_DIM, content.width - x)
    const height = Math.max(MIN_WINDOW_DIM, content.height)
    return { x, y: 0, width, height }
  }

  private detachViewFromMainWindow(view: WebContentsView): void {
    const win = this.getMainWindow()
    if (!win || win.isDestroyed()) return
    try {
      win.contentView.removeChildView(view)
    } catch {
      // View may not currently be attached.
    }
  }

  private detachInlineViewsFromMainWindow(): void {
    for (const surface of this.surfaces.values()) {
      if (surface.mode === 'inline') {
        this.detachViewFromMainWindow(surface.view)
      }
    }
  }

  private attachInlineSurface(surface: ManagedMiniAppSurface): void {
    if (surface.mode !== 'inline' || surface.disposing) return
    if (this.currentShellLayoutMode !== 'desk') return
    const win = this.getMainWindow()
    if (!win || win.isDestroyed()) return
    this.ensureMainWindowResizeHook(win)

    // Detach any other inline MiniApp view before attaching the active one.
    for (const other of this.surfaces.values()) {
      if (other !== surface && other.mode === 'inline') {
        this.detachViewFromMainWindow(other.view)
      }
    }

    const bounds = this.computeInlineBounds(win)
    surface.lastInlineBounds = bounds
    try {
      win.contentView.addChildView(surface.view)
    } catch {
      // Ignore if already attached.
    }
    surface.view.setBounds(bounds)
  }

  private syncInlineBounds(): void {
    if (this.currentShellLayoutMode !== 'desk' || !this.activeInlineAppId) return
    const surface = this.surfaces.get(this.activeInlineAppId)
    if (!surface || surface.mode !== 'inline' || surface.disposing) return
    const win = this.getMainWindow()
    if (!win || win.isDestroyed()) return
    const bounds = this.computeInlineBounds(win)
    surface.lastInlineBounds = bounds
    surface.view.setBounds(bounds)
  }

  private buildWindowState(surface: ManagedMiniAppSurface): MiniAppWindowState {
    if (surface.mode === 'inline' || !surface.popoutWindow || surface.popoutWindow.isDestroyed()) {
      return { mode: 'inline' }
    }
    const bounds = surface.popoutWindow.getBounds()
    const options: MiniAppWindowOptions = {
      width: bounds.width,
      height: bounds.height,
      minWidth: surface.popoutMinWidth,
      minHeight: surface.popoutMinHeight,
      x: bounds.x,
      y: bounds.y,
      visible: surface.popoutVisible,
      resizable: surface.popoutResizable,
      frame: surface.popoutFrame,
      transparent: surface.popoutTransparent,
      alwaysOnTop: surface.popoutAlwaysOnTop,
      clickThrough: surface.popoutClickThrough,
      skipTaskbar: surface.popoutSkipTaskbar,
    }
    return { mode: 'window', window: options }
  }

  private emitWindowState(surface: ManagedMiniAppSurface): void {
    const wc = surface.view.webContents
    if (surface.disposing || !wc || wc.isDestroyed()) return
    const state = this.buildWindowState(surface)
    try {
      wc.send(MINIAPP_IPC_CHANNELS.windowStateChanged, state)
    } catch {
      // Ignore send errors on closing webContents.
    }
  }

  private assertWindowPatchPermissions(
    spec: MiniAppSurfaceWindowSpec | undefined,
    patch: MiniAppWindowPatch,
  ): MiniAppBridgeErrorCode | null {
    if (patch.alwaysOnTop === true && spec?.alwaysOnTop !== true) {
      return 'not_permitted'
    }
    if (patch.clickThrough === true && spec?.clickThrough !== true) {
      return 'not_permitted'
    }
    return null
  }

  private async popOutToWindow(
    surface: ManagedMiniAppSurface,
    patch: MiniAppWindowPatch,
  ): Promise<MiniAppIpcResult<MiniAppWindowState>> {
    const spec = surface.coords.surfaceWindow
    const permissionError = this.assertWindowPatchPermissions(spec, patch)
    if (permissionError) return errResult(permissionError)

    const minWidth = clampDim(spec?.minWidth ?? DEFAULT_MIN_WIDTH, MIN_WINDOW_DIM, MAX_WINDOW_DIM)
    const minHeight = clampDim(
      spec?.minHeight ?? DEFAULT_MIN_HEIGHT,
      MIN_WINDOW_DIM,
      MAX_WINDOW_DIM,
    )
    const rawWidth =
      patch.width ?? spec?.width ?? surface.lastInlineBounds?.width ?? DEFAULT_POPOUT_WIDTH
    const rawHeight =
      patch.height ?? spec?.height ?? surface.lastInlineBounds?.height ?? DEFAULT_POPOUT_HEIGHT
    if (
      !Number.isFinite(rawWidth) ||
      !Number.isFinite(rawHeight) ||
      rawWidth < MIN_WINDOW_DIM ||
      rawWidth > MAX_WINDOW_DIM ||
      rawHeight < MIN_WINDOW_DIM ||
      rawHeight > MAX_WINDOW_DIM
    ) {
      return errResult('invalid_request')
    }
    const width = Math.max(minWidth, Math.round(rawWidth))
    const height = Math.max(minHeight, Math.round(rawHeight))
    const effectiveMinWidth = Math.min(minWidth, width)
    const effectiveMinHeight = Math.min(minHeight, height)

    const resizable = patch.resizable ?? spec?.resizable ?? true
    const frame = spec?.frame ?? true
    const transparent = spec?.transparent === true && frame === false
    const alwaysOnTop = patch.alwaysOnTop ?? (spec?.alwaysOnTop === true ? true : false)
    const clickThrough = patch.clickThrough ?? (spec?.clickThrough === true ? true : false)
    const skipTaskbar = patch.skipTaskbar ?? spec?.skipTaskbar ?? false
    const visible = patch.visible ?? true

    let x: number | undefined
    let y: number | undefined
    if (patch.x !== undefined || patch.y !== undefined) {
      const primaryBounds = screen.getPrimaryDisplay().workArea
      const candidateX =
        patch.x !== undefined
          ? Math.round(patch.x)
          : Math.round(primaryBounds.x + (primaryBounds.width - width) / 2)
      const candidateY =
        patch.y !== undefined
          ? Math.round(patch.y)
          : Math.round(primaryBounds.y + (primaryBounds.height - height) / 2)
      if (!overlapsAnyDisplay({ x: candidateX, y: candidateY, width, height })) {
        return errResult('invalid_request')
      }
      x = candidateX
      y = candidateY
    }

    this.detachViewFromMainWindow(surface.view)

    const popout = new BrowserWindow({
      width,
      height,
      minWidth: effectiveMinWidth,
      minHeight: effectiveMinHeight,
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      resizable,
      frame,
      transparent,
      alwaysOnTop,
      skipTaskbar,
      title: surface.coords.displayName,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: transparent ? '#00000000' : '#ffffff',
    })

    surface.popoutWindow = popout
    surface.mode = 'window'
    surface.popoutVisible = visible
    surface.popoutResizable = resizable
    surface.popoutFrame = frame
    surface.popoutTransparent = transparent
    surface.popoutAlwaysOnTop = alwaysOnTop
    surface.popoutClickThrough = clickThrough
    surface.popoutSkipTaskbar = skipTaskbar
    surface.popoutMinWidth = effectiveMinWidth
    surface.popoutMinHeight = effectiveMinHeight
    surface.closingPopout = false

    popout.contentView.addChildView(surface.view)
    const syncPopoutViewBounds = () => {
      const wc = surface.view.webContents
      if (popout.isDestroyed() || !wc || wc.isDestroyed()) return
      const content = popout.getContentBounds()
      surface.view.setBounds({
        x: 0,
        y: 0,
        width: Math.max(1, content.width),
        height: Math.max(1, content.height),
      })
    }
    syncPopoutViewBounds()

    if (clickThrough) {
      popout.setIgnoreMouseEvents(true, { forward: true })
    }

    if (visible && this.showPopoutWindows) {
      popout.show()
    }

    popout.on('resize', () => {
      syncPopoutViewBounds()
      this.emitWindowState(surface)
    })
    popout.on('move', () => {
      this.emitWindowState(surface)
    })
    popout.on('show', () => {
      surface.popoutVisible = true
      this.emitWindowState(surface)
    })
    popout.on('hide', () => {
      surface.popoutVisible = false
      this.emitWindowState(surface)
    })
    popout.on('close', (event) => {
      if (surface.disposing || surface.closingPopout) return
      event.preventDefault()
      void this.returnToInline(surface.appId)
    })

    const nextState = this.buildWindowState(surface)
    this.emitWindowState(surface)
    void this.coreManager
      .callMiniAppBridge(surface.appId, { method: 'window.update', args: { state: nextState } })
      .catch(() => undefined)
    return okResult(nextState)
  }

  async returnToInline(appId: string): Promise<MiniAppIpcResult<MiniAppWindowState>> {
    const surface = this.surfaces.get(appId)
    if (!surface || surface.disposing) return errResult('invalid_request')
    if (surface.mode === 'inline') {
      return okResult({ mode: 'inline' })
    }

    const popout = surface.popoutWindow
    surface.popoutWindow = null
    surface.mode = 'inline'
    surface.popoutAlwaysOnTop = false
    surface.popoutClickThrough = false
    surface.popoutVisible = true

    if (popout && !popout.isDestroyed()) {
      surface.closingPopout = true
      try {
        popout.contentView.removeChildView(surface.view)
      } catch {
        // Ignore detachment errors.
      }
      popout.destroy()
    }

    if (this.activeInlineAppId === appId || !this.activeInlineAppId) {
      this.activeInlineAppId = appId
      this.attachInlineSurface(surface)
    }

    const nextState: MiniAppWindowState = { mode: 'inline' }
    this.emitWindowState(surface)
    void this.coreManager
      .callMiniAppBridge(surface.appId, { method: 'window.update', args: { state: nextState } })
      .catch(() => undefined)
    return okResult(nextState)
  }

  private applyPopoutPatch(
    surface: ManagedMiniAppSurface,
    patch: MiniAppWindowPatch,
  ): MiniAppIpcResult<MiniAppWindowState> {
    const popout = surface.popoutWindow
    if (!popout || popout.isDestroyed()) return errResult('inline_mode')

    const permissionError = this.assertWindowPatchPermissions(surface.coords.surfaceWindow, patch)
    if (permissionError) return errResult(permissionError)

    const nextResizable = patch.resizable ?? surface.popoutResizable
    if ((patch.width !== undefined || patch.height !== undefined) && !nextResizable) {
      return errResult('invalid_request')
    }

    const currentBounds = popout.getBounds()
    const nextWidth =
      patch.width !== undefined ? Math.round(patch.width) : currentBounds.width
    const nextHeight =
      patch.height !== undefined ? Math.round(patch.height) : currentBounds.height
    if (
      patch.width !== undefined &&
      (nextWidth < surface.popoutMinWidth || nextWidth > MAX_WINDOW_DIM)
    ) {
      return errResult('invalid_request')
    }
    if (
      patch.height !== undefined &&
      (nextHeight < surface.popoutMinHeight || nextHeight > MAX_WINDOW_DIM)
    ) {
      return errResult('invalid_request')
    }

    const nextX = patch.x !== undefined ? Math.round(patch.x) : currentBounds.x
    const nextY = patch.y !== undefined ? Math.round(patch.y) : currentBounds.y
    if (
      (patch.x !== undefined || patch.y !== undefined) &&
      !overlapsAnyDisplay({ x: nextX, y: nextY, width: nextWidth, height: nextHeight })
    ) {
      return errResult('invalid_request')
    }

    if (patch.resizable !== undefined) {
      surface.popoutResizable = patch.resizable
      popout.setResizable(patch.resizable)
    }
    if (
      patch.width !== undefined ||
      patch.height !== undefined ||
      patch.x !== undefined ||
      patch.y !== undefined
    ) {
      popout.setBounds({ x: nextX, y: nextY, width: nextWidth, height: nextHeight })
    }
    if (patch.alwaysOnTop !== undefined) {
      surface.popoutAlwaysOnTop = patch.alwaysOnTop
      popout.setAlwaysOnTop(patch.alwaysOnTop)
    }
    if (patch.clickThrough !== undefined) {
      surface.popoutClickThrough = patch.clickThrough
      popout.setIgnoreMouseEvents(patch.clickThrough, { forward: true })
    }
    if (patch.skipTaskbar !== undefined) {
      surface.popoutSkipTaskbar = patch.skipTaskbar
      popout.setSkipTaskbar(patch.skipTaskbar)
    }
    if (patch.visible !== undefined) {
      surface.popoutVisible = patch.visible
      if (patch.visible) {
        if (this.showPopoutWindows) popout.show()
      } else {
        popout.hide()
      }
    }

    const nextState = this.buildWindowState(surface)
    this.emitWindowState(surface)
    void this.coreManager
      .callMiniAppBridge(surface.appId, { method: 'window.update', args: { state: nextState } })
      .catch(() => undefined)
    return okResult(nextState)
  }

  private async showNativeAppendConfirmation(
    request: MessageAppendConfirmRequest,
  ): Promise<boolean> {
    const preview =
      request.text.length > 600
        ? `${request.text.slice(0, 600)}\n…（共 ${request.text.length} 字符）`
        : request.text
    const parent = this.getMainWindow()
    const dialogOptions = {
      type: 'question' as const,
      buttons: ['取消', '追加到输入框'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: '确认追加消息草稿',
      message: `「${request.displayName}」请求将以下内容追加到当前对话输入框（仅追加未发送草稿，不会自动发送）：`,
      detail: preview || '（空文本）',
    }
    const result =
      parent && !parent.isDestroyed()
        ? await dialog.showMessageBox(parent, dialogOptions)
        : await dialog.showMessageBox(dialogOptions)
    return result.response === 1
  }

  private resolveTrustedMiniAppSender(
    event: IpcMainInvokeEvent | IpcMainEvent,
  ): ManagedMiniAppSurface | null {
    const surface = this.surfaceByWebContentsId.get(event.sender.id)
    if (!surface || surface.disposing) return null
    if (event.sender !== surface.view.webContents) return null
    if (event.senderFrame !== event.sender.mainFrame) return null
    const frameUrl = event.senderFrame?.url || event.sender.getURL()
    if (!isExactHttpNavigationUrl(frameUrl, surface.coords.origin)) {
      return null
    }
    return surface
  }

  private readonly onBootstrap = (event: IpcMainEvent): void => {
    const surface = this.resolveTrustedMiniAppSender(event)
    if (!surface) {
      event.returnValue = null
      return
    }
    event.returnValue = {
      windowId: surface.windowId,
      expectedOrigin: surface.coords.origin,
    }
  }

  private readonly onMessageAppend = async (
    event: IpcMainInvokeEvent,
    payload: unknown,
  ): Promise<MiniAppIpcResult<void>> => {
    const surface = this.resolveTrustedMiniAppSender(event)
    if (!surface) return errResult('not_allowed')
    if (!isPlainObject(payload) || typeof payload.text !== 'string') {
      return errResult('invalid_request')
    }
    const text = payload.text
    if (text.length > MAX_MESSAGE_APPEND_LENGTH) {
      return errResult('text_too_large')
    }

    let approved = false
    try {
      approved = await this.confirmMessageAppend({
        appId: surface.appId,
        displayName: surface.coords.displayName,
        text,
      })
    } catch {
      return errResult('user_cancelled')
    }
    if (!approved) {
      return errResult('user_cancelled')
    }

    try {
      const result = await this.coreManager.callMiniAppBridge<MiniAppMessageAppendResult>(
        surface.appId,
        {
          method: 'message.append',
          args: { text, confirmed: true },
        },
      )
      surface.lastDraftAppend = result
      return okResult(undefined)
    } catch (error) {
      return errResult(mapCoreErrorToBridgeCode(error, 'result_unknown'))
    }
  }

  private readonly onWindowGetState = (
    event: IpcMainInvokeEvent,
  ): MiniAppIpcResult<MiniAppWindowState> => {
    const surface = this.resolveTrustedMiniAppSender(event)
    if (!surface) return errResult('not_allowed')
    return okResult(this.buildWindowState(surface))
  }

  private readonly onWindowUpdate = async (
    event: IpcMainInvokeEvent,
    payload: unknown,
  ): Promise<MiniAppIpcResult<MiniAppWindowState>> => {
    const surface = this.resolveTrustedMiniAppSender(event)
    if (!surface) return errResult('not_allowed')
    if (!isPlainObject(payload) || !isPlainObject(payload.patch)) {
      return errResult('invalid_request')
    }

    const rawPatch = payload.patch
    for (const key of Object.keys(rawPatch)) {
      if (!ALLOWED_WINDOW_PATCH_KEYS.has(key)) {
        return errResult('invalid_request')
      }
    }
    const patch = rawPatch as MiniAppWindowPatch
    const userGesture = payload.userGesture === true

    const targetMode = patch.mode
    if (targetMode !== undefined) {
      if (targetMode !== 'inline' && targetMode !== 'window') {
        return errResult('invalid_request')
      }
      if (!userGesture) {
        return errResult('not_permitted')
      }
      if (surface.modeTransitionInFlight) {
        return errResult('busy')
      }
      if (targetMode === 'window' && surface.mode === 'inline') {
        surface.modeTransitionInFlight = true
        try {
          return await this.popOutToWindow(surface, patch)
        } finally {
          surface.modeTransitionInFlight = false
        }
      }
      if (targetMode === 'inline' && surface.mode === 'window') {
        const extraKeys = Object.keys(patch).filter((k) => k !== 'mode')
        if (extraKeys.length > 0) {
          return errResult('inline_mode')
        }
        surface.modeTransitionInFlight = true
        try {
          return await this.returnToInline(surface.appId)
        } finally {
          surface.modeTransitionInFlight = false
        }
      }
    }

    if (surface.mode === 'inline') {
      const nonModeKeys = Object.keys(patch).filter((k) => k !== 'mode')
      if (nonModeKeys.length > 0) {
        return errResult('inline_mode')
      }
      return okResult({ mode: 'inline' })
    }

    return this.applyPopoutPatch(surface, patch)
  }

  private readonly onWindowFocus = (
    event: IpcMainInvokeEvent,
    payload: unknown,
  ): MiniAppIpcResult<void> => {
    const surface = this.resolveTrustedMiniAppSender(event)
    if (!surface) return errResult('not_allowed')
    if (!isPlainObject(payload) || payload.userGesture !== true) {
      return errResult('not_permitted')
    }
    if (surface.mode === 'window' && surface.popoutWindow && !surface.popoutWindow.isDestroyed()) {
      if (surface.popoutWindow.isMinimized()) surface.popoutWindow.restore()
      if (this.showPopoutWindows) {
        surface.popoutWindow.show()
        surface.popoutWindow.focus()
      }
      return okResult(undefined)
    }
    const win = this.getMainWindow()
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
    return okResult(undefined)
  }

  private readonly onAgentCall = async (
    event: IpcMainInvokeEvent,
    payload: unknown,
  ): Promise<MiniAppIpcResult<unknown>> => {
    const surface = this.resolveTrustedMiniAppSender(event)
    if (!surface) return errResult('not_allowed')
    if (!isPlainObject(payload) || typeof payload.method !== 'string') {
      return errResult('invalid_request')
    }
    if (!payload.method.startsWith('agent.')) {
      return errResult('invalid_request')
    }
    try {
      const result = await this.coreManager.callMiniAppBridge(surface.appId, {
        method: payload.method as `agent.${string}`,
        args: payload.args ?? {},
      })
      return okResult(result)
    } catch (error) {
      return errResult(mapCoreErrorToBridgeCode(error, 'not_permitted'))
    }
  }

  private registerIpcHandlers(): void {
    ipcMain.on(MINIAPP_IPC_CHANNELS.bootstrap, this.onBootstrap)
    ipcMain.handle(MINIAPP_IPC_CHANNELS.messageAppend, this.onMessageAppend)
    ipcMain.handle(MINIAPP_IPC_CHANNELS.windowGetState, this.onWindowGetState)
    ipcMain.handle(MINIAPP_IPC_CHANNELS.windowUpdate, this.onWindowUpdate)
    ipcMain.handle(MINIAPP_IPC_CHANNELS.windowFocus, this.onWindowFocus)
    ipcMain.handle(MINIAPP_IPC_CHANNELS.agentCall, this.onAgentCall)
  }

  private unregisterIpcHandlers(): void {
    ipcMain.removeListener(MINIAPP_IPC_CHANNELS.bootstrap, this.onBootstrap)
    ipcMain.removeHandler(MINIAPP_IPC_CHANNELS.messageAppend)
    ipcMain.removeHandler(MINIAPP_IPC_CHANNELS.windowGetState)
    ipcMain.removeHandler(MINIAPP_IPC_CHANNELS.windowUpdate)
    ipcMain.removeHandler(MINIAPP_IPC_CHANNELS.windowFocus)
    ipcMain.removeHandler(MINIAPP_IPC_CHANNELS.agentCall)
  }
}
