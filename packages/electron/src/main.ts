import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { app, BrowserWindow, Menu, screen, Tray } from 'electron'

import type { ShellLayoutMode } from './channels.js'
import { CoreManager, type CoreStatus } from './core-manager.js'
import { registerIpcBridge } from './ipc-bridge.js'
import { createTrayIcon } from './tray-icon.js'

process.env.MCODE_DISABLE_TELEMETRY = '1'
process.env.DO_NOT_TRACK = '1'

const LAYOUT_WIDTHS: Record<ShellLayoutMode, number> = {
  narrow: 460,
  expanded: 860,
  desk: 1040,
}
const DEFAULT_HEIGHT = 780
const MIN_WIDTH = 380
const MIN_HEIGHT = 560
const RESIZE_DURATION_MS = 160
const RESIZE_STEPS = 10

const moduleDir = path.dirname(fileURLToPath(import.meta.url))
const verifyH5Mode = process.argv.includes('--verify-h5')
const allowMultiInstance =
  verifyH5Mode || process.env.TINY_BUNNY_ALLOW_MULTI_INSTANCE === '1'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let coreManager: CoreManager | null = null
let disposeBridge: (() => void) | null = null
let resizeTimer: ReturnType<typeof setTimeout> | null = null
let currentLayoutMode: ShellLayoutMode = 'narrow'
let keepInTray = true
let isQuitting = false
let shutdownPromise: Promise<void> | null = null

function resolveRendererEntry(): { kind: 'url'; target: string } | { kind: 'file'; target: string } {
  const devUrl = process.env.TINY_BUNNY_RENDERER_URL?.trim()
  if (devUrl) {
    let parsed: URL
    try {
      parsed = new URL(devUrl)
    } catch {
      throw new Error(`Invalid TINY_BUNNY_RENDERER_URL: ${devUrl}`)
    }
    if (
      parsed.protocol !== 'http:' ||
      (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')
    ) {
      throw new Error(`Refusing non-loopback TINY_BUNNY_RENDERER_URL: ${devUrl}`)
    }
    return { kind: 'url', target: parsed.toString() }
  }

  const candidates = [
    path.resolve(moduleDir, '../renderer/index.html'),
    path.resolve(moduleDir, '../../dist/renderer/index.html'),
    path.resolve(process.cwd(), 'dist/renderer/index.html'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { kind: 'file', target: candidate }
    }
  }
  return { kind: 'file', target: candidates[0]! }
}

function resolvePreloadPath(): string {
  const candidates = [
    path.resolve(moduleDir, 'preload.cjs'),
    path.resolve(process.cwd(), 'dist/electron/preload.cjs'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]!
}

function cancelResizeAnimation(): void {
  if (resizeTimer) {
    clearTimeout(resizeTimer)
    resizeTimer = null
  }
}

function animateWindowWidth(win: BrowserWindow, mode: ShellLayoutMode): void {
  currentLayoutMode = mode
  if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return
  cancelResizeAnimation()

  const startBounds = win.getBounds()
  const display = screen.getDisplayMatching(startBounds)
  const workArea = display.workArea
  const desiredWidth = Math.min(LAYOUT_WIDTHS[mode], workArea.width)
  if (Math.abs(startBounds.width - desiredWidth) <= 2) return

  const targetX = Math.max(
    workArea.x,
    Math.min(startBounds.x, workArea.x + workArea.width - desiredWidth),
  )

  if (verifyH5Mode) {
    win.setBounds({
      x: Math.round(targetX),
      y: startBounds.y,
      width: Math.round(desiredWidth),
      height: startBounds.height,
    })
    return
  }

  let step = 0
  const intervalMs = Math.max(12, Math.round(RESIZE_DURATION_MS / RESIZE_STEPS))
  const tick = () => {
    resizeTimer = null
    if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return
    step += 1
    const progress = Math.min(1, step / RESIZE_STEPS)
    // Cubic ease-out for calm width transition between Bunny narrow rail and expanded/desk panes.
    const eased = 1 - Math.pow(1 - progress, 3)
    const width = Math.round(startBounds.width + (desiredWidth - startBounds.width) * eased)
    const x = Math.round(startBounds.x + (targetX - startBounds.x) * eased)
    win.setBounds({
      x,
      y: startBounds.y,
      width,
      height: startBounds.height,
    })
    if (step < RESIZE_STEPS) {
      resizeTimer = setTimeout(tick, intervalMs)
    }
  }
  tick()
}

function isAllowedRendererNavigation(
  targetUrl: string,
  entry: { kind: 'url'; target: string } | { kind: 'file'; target: string },
): boolean {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return false
  }
  if (entry.kind === 'url') {
    const expected = new URL(entry.target)
    return parsed.protocol === expected.protocol && parsed.origin === expected.origin
  }
  if (parsed.protocol !== 'file:') return false
  try {
    const targetPath = path.resolve(fileURLToPath(parsed))
    const expectedPath = path.resolve(entry.target)
    return process.platform === 'win32'
      ? targetPath.toLowerCase() === expectedPath.toLowerCase()
      : targetPath === expectedPath
  } catch {
    return false
  }
}

function createShellWindow(options: { showOnReady?: boolean } = {}): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (options.showOnReady !== false) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
    return mainWindow
  }

  const preloadPath = resolvePreloadPath()
  const rendererEntry = resolveRendererEntry()
  const initialWidth = LAYOUT_WIDTHS[currentLayoutMode]

  const win = new BrowserWindow({
    width: initialWidth,
    height: DEFAULT_HEIGHT,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: 'Tiny Bunny',
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#f7f3eb',
    icon: createTrayIcon(),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  })

  mainWindow = win

  // Never permit arbitrary popups, external navigation, or redirects inside the Shell window.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedRendererNavigation(targetUrl, rendererEntry)) {
      event.preventDefault()
    }
  })
  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isAllowedRendererNavigation(targetUrl, rendererEntry)) {
      event.preventDefault()
    }
  })

  win.once('ready-to-show', () => {
    if (options.showOnReady !== false && !win.isDestroyed()) {
      win.show()
    }
  })

  // Closing the window destroys ONLY the Shell BrowserWindow; Core sidecar stays alive (H5).
  win.on('closed', () => {
    cancelResizeAnimation()
    if (mainWindow === win) {
      mainWindow = null
    }
  })

  if (rendererEntry.kind === 'url') {
    void win.loadURL(rendererEntry.target)
  } else {
    void win.loadFile(rendererEntry.target)
  }

  return win
}

function updateTrayMenu(status?: CoreStatus): void {
  if (!tray) return
  const effective = status ?? coreManager?.getStatus()
  const statusLabel = effective?.running
    ? `Core 运行中${effective.pid ? ` (PID ${effective.pid})` : ''}`
    : 'Core 启动中…'

  const menu = Menu.buildFromTemplate([
    {
      label: '打开 Tiny Bunny',
      click: () => {
        createShellWindow({ showOnReady: true })
      },
    },
    {
      label: statusLabel,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '退出 Tiny Bunny',
      click: () => {
        void quitAppGracefully()
      },
    },
  ])
  tray.setContextMenu(menu)
}

function setupTray(): void {
  if (tray || verifyH5Mode) return
  tray = new Tray(createTrayIcon())
  tray.setToolTip('Tiny Bunny')
  tray.on('click', () => {
    createShellWindow({ showOnReady: true })
  })
  tray.on('double-click', () => {
    createShellWindow({ showOnReady: true })
  })
  updateTrayMenu()
}

async function shutdownCoreOnce(): Promise<void> {
  if (shutdownPromise) return shutdownPromise
  shutdownPromise = (async () => {
    disposeBridge?.()
    disposeBridge = null
    if (tray) {
      tray.destroy()
      tray = null
    }
    if (coreManager) {
      await coreManager.stop()
    }
  })()
  return shutdownPromise
}

async function quitAppGracefully(): Promise<void> {
  if (isQuitting) return
  isQuitting = true
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.close()
  }
  await shutdownCoreOnce()
  app.quit()
}

function waitForWindowLoad(win: BrowserWindow): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!win.webContents.isLoadingMainFrame() && win.webContents.getURL()) {
      resolve()
      return
    }
    const onFinish = () => {
      cleanup()
      resolve()
    }
    const onFail = (_event: Electron.Event, code: number, desc: string) => {
      cleanup()
      reject(new Error(`Renderer failed to load (${code}): ${desc}`))
    }
    const cleanup = () => {
      win.webContents.removeListener('did-finish-load', onFinish)
      win.webContents.removeListener('did-fail-load', onFail)
    }
    win.webContents.once('did-finish-load', onFinish)
    win.webContents.once('did-fail-load', onFail)
  })
}

function waitForWindowClosed(win: BrowserWindow): Promise<void> {
  return new Promise((resolve) => {
    if (win.isDestroyed()) {
      resolve()
      return
    }
    win.once('closed', () => resolve())
    win.close()
  })
}

/**
 * Automated H5 verification run inside real Electron (`electron dist/electron/main.js --verify-h5`):
 * - Spawns Core via ELECTRON_RUN_AS_NODE=1 and checks ownerToken never reaches Renderer.
 * - Opens Shell window, receives snapshot + SSE events from a wish.
 * - Destroys Shell window while Core sidecar remains alive.
 * - Mutates Core state while Shell is closed (wish + turn-over).
 * - Reopens a fresh Shell window and verifies lossless resume from cursor + snapshot.
 * - Gracefully shuts down Core and exits 0.
 */
async function runVerifyH5(manager: CoreManager): Promise<void> {
  const ipcRaw = readFileSync(manager.ipcPath, 'utf8')
  const parsedIpc = JSON.parse(ipcRaw) as { pid?: number; ownerToken?: string; port?: number }
  const ownerToken = parsedIpc.ownerToken ?? ''
  const corePidBeforeClose = manager.getStatus().pid
  if (!corePidBeforeClose || !ownerToken) {
    throw new Error('Core did not produce a valid ipc.json descriptor with pid and ownerToken.')
  }

  // 1. First Shell window opens and verifies secure preload + snapshot + SSE.
  const win1 = createShellWindow({ showOnReady: false })
  await waitForWindowLoad(win1)

  const phase1 = (await win1.webContents.executeJavaScript(`(async () => {
    const hasBridge = Boolean(window.tinyBunny && typeof window.tinyBunny.getSnapshot === 'function');
    const noArbitraryPathResolve = typeof window.tinyBunny?.resolveDroppedPaths === 'undefined';
    const leakedToken = JSON.stringify(Object.keys(window.tinyBunny || {})).includes(${JSON.stringify(ownerToken)})
      || document.documentElement.innerHTML.includes(${JSON.stringify(ownerToken)});
    const snap = await window.tinyBunny.getSnapshot();
    const received = [];
    const unsub = window.tinyBunny.subscribe({ afterCursor: snap.cursor }, (ev) => {
      received.push(ev);
    });
    await window.tinyBunny.wish({ text: 'H5-window-1-wish', attachments: [], folders: [] });
    const deadline = Date.now() + 5000;
    while (received.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const lastCursor = received.length ? received[received.length - 1].cursor : snap.cursor;
    unsub();
    return { hasBridge, noArbitraryPathResolve, leakedToken, initialCursor: snap.cursor, eventCount: received.length, lastCursor };
  })()`)) as {
    hasBridge: boolean
    noArbitraryPathResolve: boolean
    leakedToken: boolean
    initialCursor: string
    eventCount: number
    lastCursor: string
  }

  if (!phase1.hasBridge) throw new Error('window.tinyBunny bridge missing in Renderer.')
  if (!phase1.noArbitraryPathResolve) {
    throw new Error('SECURITY FAILURE: window.tinyBunny must not expose arbitrary resolveDroppedPaths.')
  }
  if (phase1.leakedToken) throw new Error('SECURITY FAILURE: ownerToken leaked into Renderer.')

  // 2. Close Shell window completely; Core sidecar MUST remain running.
  await waitForWindowClosed(win1)
  if (mainWindow !== null) throw new Error('Shell window reference was not cleared on close.')
  const statusAfterClose = manager.getStatus()
  if (!statusAfterClose.running || statusAfterClose.pid !== corePidBeforeClose) {
    throw new Error('Core sidecar did not stay alive after Shell window closed.')
  }

  // 3. Emit events while Shell window is closed.
  await manager.wish({ text: 'H5-background-while-closed', attachments: [], folders: [] })
  await manager.turnOver()
  const afterCloseSnapshot = await manager.getSnapshot()

  // 4. Reopen a brand-new Shell window and verify lossless SSE cursor replay + snapshot sync.
  const win2 = createShellWindow({ showOnReady: false })
  await waitForWindowLoad(win2)

  const phase2 = (await win2.webContents.executeJavaScript(`(async () => {
    const replayed = [];
    const unsub = window.tinyBunny.subscribe({ afterCursor: ${JSON.stringify(phase1.lastCursor)} }, (ev) => {
      replayed.push(ev);
    });
    const deadline = Date.now() + 5000;
    while (replayed.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const snap = await window.tinyBunny.getSnapshot();
    const history = await window.tinyBunny.searchHistory('H5-background-while-closed');
    unsub();
    return {
      replayedCount: replayed.length,
      replayedTypes: replayed.map((e) => e.type),
      resumedCursor: snap.cursor,
      historyMatches: history.length,
    };
  })()`)) as {
    replayedCount: number
    replayedTypes: string[]
    resumedCursor: string
    historyMatches: number
  }

  await waitForWindowClosed(win2)

  if (phase2.replayedCount === 0) {
    throw new Error('H5 FAILED: Reopened Shell window did not replay missed SSE events from afterCursor.')
  }
  if (phase2.historyMatches === 0) {
    throw new Error('H5 FAILED: Pure history archive did not capture background wish across turn-over.')
  }

  const report = {
    ok: true,
    corePid: corePidBeforeClose,
    coreStayedAliveAfterClose: statusAfterClose.pid === corePidBeforeClose,
    ownerTokenIsolated: !phase1.leakedToken,
    phase1,
    phase2,
    latestCursor: afterCloseSnapshot.cursor,
  }
  console.log(JSON.stringify(report, null, 2))
}

async function bootstrap(): Promise<void> {
  if (!allowMultiInstance && !app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  app.on('second-instance', () => {
    createShellWindow({ showOnReady: true })
  })

  app.on('window-all-closed', () => {
    // H5: keep Core resident in tray when Shell window closes unless user explicitly exits.
    if (!verifyH5Mode && (isQuitting || !keepInTray)) {
      void quitAppGracefully()
    }
  })

  app.on('activate', () => {
    createShellWindow({ showOnReady: true })
  })

  app.on('before-quit', (event) => {
    if (!shutdownPromise) {
      event.preventDefault()
      isQuitting = true
      void shutdownCoreOnce().finally(() => {
        app.quit()
      })
    }
  })

  await app.whenReady()

  const fallbackDataDir =
    process.platform === 'win32' && existsSync('H:\\') && !app.isPackaged
      ? path.join('H:\\Temp\\tiny-bunny-dev', 'desktop')
      : path.join(app.getPath('userData'), 'core-data')

  coreManager = new CoreManager({ fallbackDataDir })
  coreManager.onStatusChange((status) => updateTrayMenu(status))

  disposeBridge = registerIpcBridge({
    coreManager,
    getMainWindow: () => mainWindow,
    onLayoutModeChange: (mode) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        animateWindowWidth(mainWindow, mode)
      } else {
        currentLayoutMode = mode
      }
    },
    onPreferencesChange: (preferences) => {
      keepInTray = preferences.keepInTray
    },
  })

  try {
    await coreManager.ensureRunning()
    const settings = await coreManager.getSettings()
    keepInTray = settings.preferences.keepInTray
  } catch (error) {
    if (verifyH5Mode) {
      console.error(error instanceof Error ? error.stack ?? error.message : String(error))
      await shutdownCoreOnce()
      app.exit(1)
      return
    }
    // Keep Shell launchable in graceful degraded mode even if Core is still starting or unavailable.
    console.error(
      `[tiny-bunny-electron] Core startup warning: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }

  if (verifyH5Mode) {
    try {
      await runVerifyH5(coreManager)
      await shutdownCoreOnce()
      app.exit(0)
    } catch (error) {
      console.error(error instanceof Error ? error.stack ?? error.message : String(error))
      await shutdownCoreOnce()
      app.exit(1)
    }
    return
  }

  setupTray()
  createShellWindow({ showOnReady: true })
  updateTrayMenu()
}

void bootstrap()
