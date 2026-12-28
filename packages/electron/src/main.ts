import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  app,
  BrowserWindow,
  Menu,
  protocol,
  screen,
  Tray,
  type WebContents,
} from 'electron';

import type { ShellLayoutMode } from './channels.js';
import { CoreManager, type CoreStatus } from './core-manager.js';
import { registerIpcBridge } from './ipc-bridge.js';
import {
  buildMiniAppPartition,
  type MessageAppendConfirmRequest,
  MiniAppViewManager,
} from './miniapp-view-manager.js';
import { createTrayIcon } from './tray-icon.js';

process.env.MCODE_DISABLE_TELEMETRY = '1';
process.env.DO_NOT_TRACK = '1';

// Register isolated Main-process prompt schemes before app.whenReady() so Fetch API works inside trusted prompt windows.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'tiny-bunny-prompt',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: false,
    },
  },
  {
    scheme: 'tiny-bunny-mcp',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: false,
    },
  },
  {
    scheme: 'tiny-bunny-hook',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: false,
    },
  },
]);

const LAYOUT_WIDTHS: Record<ShellLayoutMode, number> = {
  narrow: 460,
  expanded: 860,
  desk: 1040,
};
const DEFAULT_HEIGHT = 780;
const MIN_WIDTH = 380;
const MIN_HEIGHT = 560;
const RESIZE_DURATION_MS = 160;
const RESIZE_STEPS = 10;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const verifyH5Mode = process.argv.includes('--verify-h5');
const verifyM3ShellMode = process.argv.includes('--verify-m3-shell');
const verifyM4ShellMode = process.argv.includes('--verify-m4-shell');
if (verifyM4ShellMode) {
  process.env.TINY_BUNNY_OFFLINE_TEST_EXECUTOR = '1';
}
const automatedVerifyMode =
  verifyH5Mode || verifyM3ShellMode || verifyM4ShellMode;
const allowMultiInstance =
  automatedVerifyMode || process.env.TINY_BUNNY_ALLOW_MULTI_INSTANCE === '1';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let coreManager: CoreManager | null = null;
let miniAppViewManager: MiniAppViewManager | null = null;
let disposeBridge: (() => void) | null = null;
let disposeMiniAppSignals: (() => void) | null = null;
let resizeTimer: ReturnType<typeof setTimeout> | null = null;
let currentLayoutMode: ShellLayoutMode = 'narrow';
let keepInTray = true;
let isQuitting = false;
let shutdownPromise: Promise<void> | null = null;

function resolveRendererEntry():
  | { kind: 'url'; target: string }
  | { kind: 'file'; target: string } {
  const devUrl = process.env.TINY_BUNNY_RENDERER_URL?.trim();
  if (devUrl) {
    let parsed: URL;
    try {
      parsed = new URL(devUrl);
    } catch {
      throw new Error(`Invalid TINY_BUNNY_RENDERER_URL: ${devUrl}`);
    }
    if (
      parsed.protocol !== 'http:' ||
      (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')
    ) {
      throw new Error(
        `Refusing non-loopback TINY_BUNNY_RENDERER_URL: ${devUrl}`,
      );
    }
    return { kind: 'url', target: parsed.toString() };
  }

  const candidates = [
    path.resolve(moduleDir, '../renderer/index.html'),
    path.resolve(moduleDir, '../../dist/renderer/index.html'),
    path.resolve(process.cwd(), 'dist/renderer/index.html'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { kind: 'file', target: candidate };
    }
  }
  return { kind: 'file', target: candidates[0] };
}

function resolvePreloadPath(): string {
  const candidates = [
    path.resolve(moduleDir, 'preload.cjs'),
    path.resolve(process.cwd(), 'dist/electron/preload.cjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function resolveMiniAppPreloadPath(): string {
  const candidates = [
    path.resolve(moduleDir, 'miniapp-preload.cjs'),
    path.resolve(process.cwd(), 'dist/electron/miniapp-preload.cjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function cancelResizeAnimation(): void {
  if (resizeTimer) {
    clearTimeout(resizeTimer);
    resizeTimer = null;
  }
}

function animateWindowWidth(win: BrowserWindow, mode: ShellLayoutMode): void {
  currentLayoutMode = mode;
  if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
  cancelResizeAnimation();

  const startBounds = win.getBounds();
  const display = screen.getDisplayMatching(startBounds);
  const workArea = display.workArea;
  const desiredWidth = Math.min(LAYOUT_WIDTHS[mode], workArea.width);
  if (Math.abs(startBounds.width - desiredWidth) <= 2) return;

  const targetX = Math.max(
    workArea.x,
    Math.min(startBounds.x, workArea.x + workArea.width - desiredWidth),
  );

  if (automatedVerifyMode) {
    win.setBounds({
      x: Math.round(targetX),
      y: startBounds.y,
      width: Math.round(desiredWidth),
      height: startBounds.height,
    });
    miniAppViewManager?.onShellLayoutModeChange(mode);
    return;
  }

  let step = 0;
  const intervalMs = Math.max(
    12,
    Math.round(RESIZE_DURATION_MS / RESIZE_STEPS),
  );
  const tick = () => {
    resizeTimer = null;
    if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
    step += 1;
    const progress = Math.min(1, step / RESIZE_STEPS);
    // Cubic ease-out for calm width transition between Bunny narrow rail and expanded/desk panes.
    const eased = 1 - (1 - progress) ** 3;
    const width = Math.round(
      startBounds.width + (desiredWidth - startBounds.width) * eased,
    );
    const x = Math.round(startBounds.x + (targetX - startBounds.x) * eased);
    win.setBounds({
      x,
      y: startBounds.y,
      width,
      height: startBounds.height,
    });
    if (step < RESIZE_STEPS) {
      resizeTimer = setTimeout(tick, intervalMs);
    } else {
      miniAppViewManager?.onShellLayoutModeChange(mode);
    }
  };
  tick();
}

function isAllowedRendererNavigation(
  targetUrl: string,
  entry: { kind: 'url'; target: string } | { kind: 'file'; target: string },
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  if (entry.kind === 'url') {
    const expected = new URL(entry.target);
    return (
      parsed.protocol === expected.protocol && parsed.origin === expected.origin
    );
  }
  if (parsed.protocol !== 'file:') return false;
  try {
    const targetPath = path.resolve(fileURLToPath(parsed));
    const expectedPath = path.resolve(entry.target);
    return process.platform === 'win32'
      ? targetPath.toLowerCase() === expectedPath.toLowerCase()
      : targetPath === expectedPath;
  } catch {
    return false;
  }
}

function createShellWindow(
  options: { showOnReady?: boolean } = {},
): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (options.showOnReady !== false) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    return mainWindow;
  }

  const preloadPath = resolvePreloadPath();
  const rendererEntry = resolveRendererEntry();
  const initialWidth = LAYOUT_WIDTHS[currentLayoutMode];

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
  });

  mainWindow = win;

  // Never permit arbitrary popups, external navigation, or redirects inside the Shell window.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedRendererNavigation(targetUrl, rendererEntry)) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isAllowedRendererNavigation(targetUrl, rendererEntry)) {
      event.preventDefault();
    }
  });

  win.once('ready-to-show', () => {
    if (options.showOnReady !== false && !win.isDestroyed()) {
      win.show();
    }
  });

  // Closing the window destroys ONLY the Shell BrowserWindow; Core sidecar stays alive (H5).
  win.on('closed', () => {
    cancelResizeAnimation();
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  if (rendererEntry.kind === 'url') {
    void win.loadURL(rendererEntry.target);
  } else {
    void win.loadFile(rendererEntry.target);
  }

  return win;
}

function updateTrayMenu(status?: CoreStatus): void {
  if (!tray) return;
  const effective = status ?? coreManager?.getStatus();
  const statusLabel = effective?.running
    ? `Core 运行中${effective.pid ? ` (PID ${effective.pid})` : ''}`
    : 'Core 启动中…';

  const menu = Menu.buildFromTemplate([
    {
      label: '打开 Tiny Bunny',
      click: () => {
        createShellWindow({ showOnReady: true });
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
        void quitAppGracefully();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function setupTray(): void {
  if (tray || automatedVerifyMode) return;
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Tiny Bunny');
  tray.on('click', () => {
    createShellWindow({ showOnReady: true });
  });
  tray.on('double-click', () => {
    createShellWindow({ showOnReady: true });
  });
  updateTrayMenu();
}

async function shutdownCoreOnce(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    disposeMiniAppSignals?.();
    disposeMiniAppSignals = null;
    disposeBridge?.();
    disposeBridge = null;
    if (miniAppViewManager) {
      await miniAppViewManager.disposeAll();
      miniAppViewManager = null;
    }
    if (tray) {
      tray.destroy();
      tray = null;
    }
    if (coreManager) {
      await coreManager.stop();
    }
  })();
  return shutdownPromise;
}

async function quitAppGracefully(): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.close();
  }
  await shutdownCoreOnce();
  app.quit();
}

function waitForWebContentsLoad(
  wc: WebContents,
  timeoutMs = 15_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const hasLoadedUrl = () => {
      const url = wc.getURL();
      return Boolean(url && url !== 'about:blank');
    };
    if (!wc.isLoadingMainFrame() && hasLoadedUrl()) {
      resolve();
      return;
    }
    let settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.removeListener('did-finish-load', onLoad);
      wc.removeListener('did-stop-loading', onLoad);
      wc.removeListener('dom-ready', onDomReady);
      wc.removeListener('did-fail-load', onFail);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      done(
        new Error(`Timed out waiting for webContents load (${wc.getURL()})`),
      );
    }, timeoutMs);
    const onLoad = () => {
      if (hasLoadedUrl()) done();
    };
    const onDomReady = () => {
      if (hasLoadedUrl() && !wc.isLoadingMainFrame()) done();
    };
    const onFail = (
      _event: Electron.Event,
      code: number,
      desc: string,
      validatedURL: string,
    ) => {
      // Ignore ERR_ABORTED (-3) caused by an intentional redirect/reload.
      if (code === -3) return;
      done(
        new Error(
          `WebContents failed to load ${validatedURL} (${code}): ${desc}`,
        ),
      );
    };
    wc.on('did-finish-load', onLoad);
    wc.on('did-stop-loading', onLoad);
    wc.on('dom-ready', onDomReady);
    wc.on('did-fail-load', onFail);

    // `loadURL()` often resolves right after `did-finish-load` while `isLoadingMainFrame()` is
    // briefly still true; probe `document.readyState` so we never wait forever for a past event.
    if (hasLoadedUrl()) {
      void wc
        .executeJavaScript('document.readyState')
        .then((readyState: unknown) => {
          if (readyState === 'complete' || readyState === 'interactive') {
            done();
          }
        })
        .catch(() => undefined);
    }
  });
}

async function shutdownCoreWithTimeout(timeoutMs = 8_000): Promise<void> {
  await Promise.race([
    shutdownCoreOnce().catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref();
    }),
  ]);
}

function waitForWindowLoad(win: BrowserWindow): Promise<void> {
  return waitForWebContentsLoad(win.webContents);
}

function resolveMiniAppReferenceRoot(): string {
  const explicit = process.env.TINY_BUNNY_MINIAPP_SAMPLES_DIR?.trim();
  if (explicit && existsSync(explicit)) return path.resolve(explicit);
  const defaultRef = 'H:\\Reference\\MiniMax-Code-MiniApps';
  if (existsSync(defaultRef)) return defaultRef;
  throw new Error(
    'Unable to locate MiniMax-Code-MiniApps sample repo. Set TINY_BUNNY_MINIAPP_SAMPLES_DIR.',
  );
}

function stageM3ShellSamples(dataDir: string): readonly string[] {
  const refRoot = resolveMiniAppReferenceRoot();
  const samples: Array<{
    readonly pluginId: string;
    readonly relPath: string;
  }> = [
    { pluginId: 'hello-miniapp', relPath: 'examples/hello-miniapp' },
    {
      pluginId: 'timezone-guard',
      relPath: 'plugins/liuchen19960902/timezone-guard',
    },
    { pluginId: 'repo-xray', relPath: 'plugins/yujiachen-y/repo-xray' },
  ];
  const pluginsRoot = path.join(dataDir, 'plugins');
  mkdirSync(pluginsRoot, { recursive: true });
  const installed: string[] = [];
  for (const sample of samples) {
    const src = path.join(refRoot, sample.relPath);
    if (!existsSync(src)) {
      throw new Error(
        `Missing required M3 shell sample in reference repo: ${sample.relPath}`,
      );
    }
    const dest = path.join(pluginsRoot, sample.pluginId);
    rmSync(dest, { recursive: true, force: true });
    cpSync(src, dest, { recursive: true });
    installed.push(sample.pluginId);
  }
  return installed;
}

function stageM4ShellSamples(dataDir: string): readonly string[] {
  const refRoot = resolveMiniAppReferenceRoot();
  const samples: Array<{
    readonly pluginId: string;
    readonly relPath: string;
  }> = [
    { pluginId: 'hello-miniapp', relPath: 'examples/hello-miniapp' },
    { pluginId: 'cq-viewer', relPath: 'plugins/hanzijie/cq-viewer' },
    { pluginId: 'momo-collab', relPath: 'plugins/amszuidas/momo-collab' },
  ];
  const pluginsRoot = path.join(dataDir, 'plugins');
  mkdirSync(pluginsRoot, { recursive: true });
  const installed: string[] = [];
  for (const sample of samples) {
    const src = path.join(refRoot, sample.relPath);
    if (!existsSync(src)) {
      throw new Error(
        `Missing required M4 shell sample in reference repo: ${sample.relPath}`,
      );
    }
    const dest = path.join(pluginsRoot, sample.pluginId);
    rmSync(dest, { recursive: true, force: true });
    cpSync(src, dest, { recursive: true });
    installed.push(sample.pluginId);
  }
  return installed;
}

/**
 * Automated M3 Electron shell verification (`electron dist/electron/main.js --verify-m3-shell`):
 * - Stages `hello-miniapp`, `timezone-guard`, and `repo-xray` into an isolated dataDir (never `~/.minimax`).
 * - Verifies `hello-miniapp` isolated WebContentsView first paint, partition isolation, `window.mcode.miniapp`,
 *   `agent.*` returning `not_permitted`, cross-origin navigation blocking, and Shell UI zero-credential isolation.
 * - Verifies `message.append` per-call confirmation boundary (`text_too_large`, `user_cancelled`, confirmed append).
 * - Verifies `timezone-guard` and `repo-xray` popout (`mode: 'window'`) with `surface.window` constraints,
 *   same-frame `update` coalescing, `onDidChangeState`, and return to inline (`mode: 'inline'`) preserving `window.id`.
 */
async function runVerifyM3Shell(
  manager: CoreManager,
  viewManager: MiniAppViewManager,
  confirmState: {
    nextDecision: boolean;
    readonly calls: Array<{ appId: string; textLength: number }>;
  },
): Promise<void> {
  const ipcRaw = readFileSync(manager.ipcPath, 'utf8');
  const parsedIpc = JSON.parse(ipcRaw) as {
    pid?: number;
    ownerToken?: string;
    port?: number;
  };
  const ownerToken = parsedIpc.ownerToken ?? '';
  if (!ownerToken) {
    throw new Error(
      'Core did not produce a valid ipc.json descriptor with ownerToken.',
    );
  }

  const win = createShellWindow({ showOnReady: false });
  await waitForWindowLoad(win);
  animateWindowWidth(win, 'desk');

  // 1. Open `hello-miniapp` and verify isolated WebContentsView first paint + preload bridge.
  await viewManager.openMiniApp('hello-miniapp');
  const helloHandle = viewManager.getSurfaceHandle('hello-miniapp');
  if (!helloHandle) {
    throw new Error('hello-miniapp WebContentsView was not mounted.');
  }
  await waitForWebContentsLoad(helloHandle.view.webContents);
  const expectedHelloPartition = buildMiniAppPartition('hello-miniapp');
  if (helloHandle.partition !== expectedHelloPartition) {
    throw new Error(
      `Unexpected hello-miniapp partition: ${helloHandle.partition} !== ${expectedHelloPartition}`,
    );
  }

  const helloProbe =
    (await helloHandle.view.webContents.executeJavaScript(`(async () => {
    const bodyText = (document.body?.innerText || '').trim();
    const hasMessageAppend = typeof window.mcode?.miniapp?.message?.append === 'function';
    const hasWindowHandle = typeof window.mcode?.miniapp?.window?.update === 'function';
    const windowId = window.mcode?.miniapp?.window?.id || '';

    let agentError = '';
    try {
      await window.mcode.miniapp.agent.run({ text: 'ping' });
    } catch (e) {
      agentError = e instanceof Error ? e.message : String(e);
    }

    let tooLargeError = '';
    try {
      await window.mcode.miniapp.message.append('x'.repeat(100001));
    } catch (e) {
      tooLargeError = e instanceof Error ? e.message : String(e);
    }

    return {
      urlOrigin: window.location.origin,
      title: document.title,
      bodyLength: bodyText.length,
      hasMessageAppend,
      hasWindowHandle,
      windowId,
      agentError,
      tooLargeError,
    };
  })()`)) as {
      urlOrigin: string;
      title: string;
      bodyLength: number;
      hasMessageAppend: boolean;
      hasWindowHandle: boolean;
      windowId: string;
      agentError: string;
      tooLargeError: string;
    };

  if (helloProbe.bodyLength === 0)
    throw new Error('hello-miniapp rendered empty body.');
  if (!helloProbe.hasMessageAppend)
    throw new Error('window.mcode.miniapp.message.append missing.');
  if (!helloProbe.hasWindowHandle)
    throw new Error('window.mcode.miniapp.window missing.');
  if (helloProbe.agentError !== 'not_permitted') {
    throw new Error(
      `Expected agent.run to reject with not_permitted, got: ${helloProbe.agentError}`,
    );
  }
  if (helloProbe.tooLargeError !== 'text_too_large') {
    throw new Error(
      `Expected >100k message.append to reject with text_too_large, got: ${helloProbe.tooLargeError}`,
    );
  }
  if (confirmState.calls.length !== 0) {
    throw new Error(
      'Oversized message.append must reject before prompting confirmation.',
    );
  }

  // 2. Verify per-call confirmation boundary: first deny -> user_cancelled, then approve -> ok + composer.draft.appended event.
  const draftAppendedEvents: Array<{ conversationId: string; text: string }> =
    [];
  const snapshotBeforeAppend = await manager.getSnapshot();
  const unsubscribeDraftEvents = manager.subscribeEvents(
    { afterCursor: snapshotBeforeAppend.cursor },
    (ev) => {
      if (ev.type === 'composer.draft.appended') {
        draftAppendedEvents.push({
          conversationId: ev.conversationId,
          text: ev.text,
        });
      }
    },
  );

  let deniedError = '';
  try {
    confirmState.nextDecision = false;
    deniedError =
      (await helloHandle.view.webContents.executeJavaScript(`(async () => {
      try {
        await window.mcode.miniapp.message.append('draft-cancelled');
        return '';
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    })()`)) as string;
    if (deniedError !== 'user_cancelled') {
      throw new Error(
        `Expected cancelled append to reject user_cancelled, got: ${deniedError}`,
      );
    }

    confirmState.nextDecision = true;
    const approvedError =
      (await helloHandle.view.webContents.executeJavaScript(`(async () => {
      try {
        await window.mcode.miniapp.message.append('draft-confirmed-m3');
        return '';
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    })()`)) as string;
    if (approvedError !== '') {
      throw new Error(
        `Expected confirmed append to succeed, got error: ${approvedError}`,
      );
    }
    const promptCount = Number(confirmState.calls.length);
    if (promptCount !== 2) {
      throw new Error(
        `Expected 2 per-call confirmations, observed ${promptCount}.`,
      );
    }

    const draftDeadline = Date.now() + 5_000;
    while (draftAppendedEvents.length === 0 && Date.now() < draftDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const matchedDraftEvent = draftAppendedEvents.find(
      (ev) =>
        ev.conversationId === 'hello-miniapp' &&
        ev.text === 'draft-confirmed-m3',
    );
    if (!matchedDraftEvent) {
      throw new Error(
        `Expected composer.draft.appended event for hello-miniapp, observed: ${JSON.stringify(draftAppendedEvents)}`,
      );
    }
  } finally {
    unsubscribeDraftEvents();
  }

  // 3. Verify cross-origin navigation is genuinely blocked (`will-frame-navigate` / `will-navigate` defaultPrevented === true).
  const urlBeforeNav = helloHandle.view.webContents.getURL();
  let crossOriginNavObserved = false;
  let crossOriginDefaultPrevented = false;
  const observeCrossOriginNav = (event: Electron.Event, targetUrl: string) => {
    if (targetUrl.startsWith('https://example.invalid')) {
      crossOriginNavObserved = true;
      if (event.defaultPrevented) {
        crossOriginDefaultPrevented = true;
      }
    }
  };
  const observeCrossOriginFrameNav = (
    event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>,
  ) => {
    if (event.isMainFrame && event.url.startsWith('https://example.invalid')) {
      crossOriginNavObserved = true;
      if (event.defaultPrevented) {
        crossOriginDefaultPrevented = true;
      }
    }
  };
  helloHandle.view.webContents.on('will-navigate', observeCrossOriginNav);
  helloHandle.view.webContents.on(
    'will-frame-navigate',
    observeCrossOriginFrameNav,
  );
  try {
    await helloHandle.view.webContents.executeJavaScript(`(() => {
      try { window.location.href = 'https://example.invalid/'; } catch {}
    })()`);
    const navDeadline = Date.now() + 2_000;
    while (!crossOriginNavObserved && Date.now() < navDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
  } finally {
    if (
      helloHandle.view.webContents &&
      !helloHandle.view.webContents.isDestroyed()
    ) {
      helloHandle.view.webContents.removeListener(
        'will-navigate',
        observeCrossOriginNav,
      );
      helloHandle.view.webContents.removeListener(
        'will-frame-navigate',
        observeCrossOriginFrameNav,
      );
    }
  }
  if (!crossOriginNavObserved || !crossOriginDefaultPrevented) {
    throw new Error(
      `SECURITY FAILURE: expected cross-origin navigation to be intercepted (observed=${crossOriginNavObserved}, defaultPrevented=${crossOriginDefaultPrevented}).`,
    );
  }
  if (helloHandle.view.webContents.getURL() !== urlBeforeNav) {
    throw new Error(
      'SECURITY FAILURE: MiniApp WebContentsView navigated cross-origin.',
    );
  }

  // 4. Verify Shell UI Renderer has zero access to ownerToken, viewToken, or MiniApp origin/credentials.
  const shellIsolation = (await win.webContents.executeJavaScript(`(() => {
    const html = document.documentElement.innerHTML;
    const keys = Object.keys(window.tinyBunny || {}).join(',');
    const hasOwnerToken = html.includes(${JSON.stringify(ownerToken)}) || keys.includes(${JSON.stringify(ownerToken)});
    const hasMiniAppOrigin = html.includes(${JSON.stringify(helloHandle.origin)});
    const hasMcodeInShell = typeof window.mcode !== 'undefined';
    return { hasOwnerToken, hasMiniAppOrigin, hasMcodeInShell };
  })()`)) as {
    hasOwnerToken: boolean;
    hasMiniAppOrigin: boolean;
    hasMcodeInShell: boolean;
  };

  if (
    shellIsolation.hasOwnerToken ||
    shellIsolation.hasMiniAppOrigin ||
    shellIsolation.hasMcodeInShell
  ) {
    throw new Error(
      `SECURITY FAILURE: Shell isolation violated: ${JSON.stringify(shellIsolation)}`,
    );
  }

  // 5. Verify popout (`mode: 'window'`) & return to inline on `timezone-guard` and `repo-xray`.
  const expectedPopoutSizes: Record<
    'timezone-guard' | 'repo-xray',
    { width: number; height: number }
  > = {
    'timezone-guard': { width: 560, height: 860 },
    'repo-xray': { width: 1360, height: 900 },
  };
  const popoutResults: Array<Record<string, unknown>> = [];
  for (const appId of ['timezone-guard', 'repo-xray'] as const) {
    await viewManager.openMiniApp(appId);
    const handle = viewManager.getSurfaceHandle(appId);
    if (!handle) throw new Error(`${appId} WebContentsView was not mounted.`);
    await waitForWebContentsLoad(handle.view.webContents);

    const nonGestureError = (await handle.view.webContents.executeJavaScript(
      `(async () => {
      try {
        await window.mcode.miniapp.window.update({ mode: 'window' });
        return '';
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    })()`,
      false,
    )) as string;
    if (nonGestureError !== 'not_permitted') {
      throw new Error(
        `${appId}: non-gesture mode change must fail with not_permitted, got: ${nonGestureError}`,
      );
    }

    // Pop out via user gesture + verify same-frame update coalescing and onDidChangeState.
    const popoutProbe = (await handle.view.webContents.executeJavaScript(
      `(async () => {
      const idBefore = window.mcode.miniapp.window.id;
      const observed = [];
      const sub = window.mcode.miniapp.window.onDidChangeState((s) => observed.push(s.mode));
      const p1 = window.mcode.miniapp.window.update({ mode: 'window' });
      const p2 = window.mcode.miniapp.window.update({ skipTaskbar: false });
      const [s1, s2] = await Promise.all([p1, p2]);

      let alwaysOnTopError = '';
      try {
        await window.mcode.miniapp.window.update({ alwaysOnTop: true });
      } catch (e) {
        alwaysOnTopError = e instanceof Error ? e.message : String(e);
      }

      let frameError = '';
      try {
        await window.mcode.miniapp.window.update({ frame: false });
      } catch (e) {
        frameError = e instanceof Error ? e.message : String(e);
      }

      sub.dispose();
      return {
        bodyLength: (document.body?.innerText || '').trim().length,
        idBefore,
        modeAfterPopout: s1.mode,
        coalescedSameMode: s1.mode === s2.mode,
        popoutWidth: s1.mode === 'window' ? s1.window.width : 0,
        popoutHeight: s1.mode === 'window' ? s1.window.height : 0,
        observedModes: observed,
        alwaysOnTopError,
        frameError,
      };
    })()`,
      true,
    )) as {
      bodyLength: number;
      idBefore: string;
      modeAfterPopout: string;
      coalescedSameMode: boolean;
      popoutWidth: number;
      popoutHeight: number;
      observedModes: string[];
      alwaysOnTopError: string;
      frameError: string;
    };

    const expectedSize = expectedPopoutSizes[appId];
    if (popoutProbe.bodyLength === 0)
      throw new Error(`${appId} rendered empty body.`);
    if (
      popoutProbe.modeAfterPopout !== 'window' ||
      !popoutProbe.coalescedSameMode
    ) {
      throw new Error(`${appId} failed to pop out into window mode.`);
    }
    if (
      popoutProbe.popoutWidth !== expectedSize.width ||
      popoutProbe.popoutHeight !== expectedSize.height
    ) {
      throw new Error(
        `${appId}: expected popout size ${expectedSize.width}x${expectedSize.height}, got ${popoutProbe.popoutWidth}x${popoutProbe.popoutHeight}`,
      );
    }
    if (!popoutProbe.observedModes.includes('window')) {
      throw new Error(
        `${appId}: onDidChangeState did not observe "window" mode (${JSON.stringify(popoutProbe.observedModes)})`,
      );
    }
    if (popoutProbe.alwaysOnTopError !== 'not_permitted') {
      throw new Error(
        `${appId}: alwaysOnTop above manifest ceiling must fail with not_permitted, got: ${popoutProbe.alwaysOnTopError}`,
      );
    }
    if (popoutProbe.frameError !== 'invalid_request') {
      throw new Error(
        `${appId}: runtime frame change must fail with invalid_request, got: ${popoutProbe.frameError}`,
      );
    }

    // Return to inline via user gesture and assert stable opaque window.id + onDidChangeState.
    const inlineProbe = (await handle.view.webContents.executeJavaScript(
      `(async () => {
      const observed = [];
      const sub = window.mcode.miniapp.window.onDidChangeState((s) => observed.push(s.mode));
      const next = await window.mcode.miniapp.window.update({ mode: 'inline' });
      const live = await window.mcode.miniapp.window.getState();
      sub.dispose();
      return {
        idAfterReturn: window.mcode.miniapp.window.id,
        nextMode: next.mode,
        liveMode: live.mode,
        observedReturnModes: observed,
      };
    })()`,
      true,
    )) as {
      idAfterReturn: string;
      nextMode: string;
      liveMode: string;
      observedReturnModes: string[];
    };

    if (
      inlineProbe.nextMode !== 'inline' ||
      inlineProbe.liveMode !== 'inline'
    ) {
      throw new Error(`${appId} did not return cleanly to inline mode.`);
    }
    if (!inlineProbe.observedReturnModes.includes('inline')) {
      throw new Error(
        `${appId}: onDidChangeState did not observe "inline" mode (${JSON.stringify(inlineProbe.observedReturnModes)})`,
      );
    }
    if (inlineProbe.idAfterReturn !== popoutProbe.idBefore) {
      throw new Error(
        `${appId}: window.id changed across popout/return lifecycle.`,
      );
    }

    popoutResults.push({
      appId,
      partition: handle.partition,
      bodyLength: popoutProbe.bodyLength,
      popoutSize: {
        width: popoutProbe.popoutWidth,
        height: popoutProbe.popoutHeight,
      },
      observedModes: [
        ...popoutProbe.observedModes,
        ...inlineProbe.observedReturnModes,
      ],
      nonGestureRejected: nonGestureError,
      alwaysOnTopCeilingRejected: popoutProbe.alwaysOnTopError,
      frameMutationRejected: popoutProbe.frameError,
      returnedInline: true,
      stableWindowId: true,
    });

    await viewManager.closeMiniApp(appId);
    await manager.stopMiniApp(appId);
  }

  await viewManager.closeMiniApp('hello-miniapp');
  await manager.stopMiniApp('hello-miniapp');
  await waitForWindowClosed(win);

  console.log(
    JSON.stringify(
      {
        ok: true,
        shellIsolation,
        helloMiniApp: {
          partition: helloHandle.partition,
          bodyLength: helloProbe.bodyLength,
          hasMessageAppend: helloProbe.hasMessageAppend,
          hasWindowHandle: helloProbe.hasWindowHandle,
          agentRejected: helloProbe.agentError,
          crossOriginNavObserved,
          crossOriginBlocked: crossOriginDefaultPrevented,
        },
        messageAppendBoundary: {
          oversizedRejected: helloProbe.tooLargeError,
          deniedRejected: deniedError,
          confirmedSucceeded: true,
          draftEventEmitted: true,
          confirmationPromptsCount: confirmState.calls.length,
        },
        popoutApps: popoutResults,
      },
      null,
      2,
    ),
  );
}

function waitForWindowClosed(win: BrowserWindow): Promise<void> {
  return new Promise((resolve) => {
    if (win.isDestroyed()) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (!win.isDestroyed()) {
        try {
          win.destroy();
        } catch {
          // ignore
        }
      }
      finish();
    }, 3_000);
    timer.unref();
    win.once('closed', finish);
    win.close();
  });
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
  const ipcRaw = readFileSync(manager.ipcPath, 'utf8');
  const parsedIpc = JSON.parse(ipcRaw) as {
    pid?: number;
    ownerToken?: string;
    port?: number;
  };
  const ownerToken = parsedIpc.ownerToken ?? '';
  const corePidBeforeClose = manager.getStatus().pid;
  if (!corePidBeforeClose || !ownerToken) {
    throw new Error(
      'Core did not produce a valid ipc.json descriptor with pid and ownerToken.',
    );
  }

  // 1. First Shell window opens and verifies secure preload + snapshot + SSE.
  const win1 = createShellWindow({ showOnReady: false });
  await waitForWindowLoad(win1);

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
    hasBridge: boolean;
    noArbitraryPathResolve: boolean;
    leakedToken: boolean;
    initialCursor: string;
    eventCount: number;
    lastCursor: string;
  };

  if (!phase1.hasBridge)
    throw new Error('window.tinyBunny bridge missing in Renderer.');
  if (!phase1.noArbitraryPathResolve) {
    throw new Error(
      'SECURITY FAILURE: window.tinyBunny must not expose arbitrary resolveDroppedPaths.',
    );
  }
  if (phase1.leakedToken)
    throw new Error('SECURITY FAILURE: ownerToken leaked into Renderer.');

  // 2. Close Shell window completely; Core sidecar MUST remain running.
  await waitForWindowClosed(win1);
  if (mainWindow !== null)
    throw new Error('Shell window reference was not cleared on close.');
  const statusAfterClose = manager.getStatus();
  if (
    !statusAfterClose.running ||
    statusAfterClose.pid !== corePidBeforeClose
  ) {
    throw new Error(
      'Core sidecar did not stay alive after Shell window closed.',
    );
  }

  // 3. Emit events while Shell window is closed.
  await manager.wish({
    text: 'H5-background-while-closed',
    attachments: [],
    folders: [],
  });
  await manager.turnOver();
  const afterCloseSnapshot = await manager.getSnapshot();

  // 4. Reopen a brand-new Shell window and verify lossless SSE cursor replay + snapshot sync.
  const win2 = createShellWindow({ showOnReady: false });
  await waitForWindowLoad(win2);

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
    replayedCount: number;
    replayedTypes: string[];
    resumedCursor: string;
    historyMatches: number;
  };

  await waitForWindowClosed(win2);

  if (phase2.replayedCount === 0) {
    throw new Error(
      'H5 FAILED: Reopened Shell window did not replay missed SSE events from afterCursor.',
    );
  }
  if (phase2.historyMatches === 0) {
    throw new Error(
      'H5 FAILED: Pure history archive did not capture background wish across turn-over.',
    );
  }

  const report = {
    ok: true,
    corePid: corePidBeforeClose,
    coreStayedAliveAfterClose: statusAfterClose.pid === corePidBeforeClose,
    ownerTokenIsolated: !phase1.leakedToken,
    phase1,
    phase2,
    latestCursor: afterCloseSnapshot.cursor,
  };
  console.log(JSON.stringify(report, null, 2));
}

/**
 * Automated M4 Electron shell verification (`electron dist/electron/main.js --verify-m4-shell`):
 * - Stages `cq-viewer` (`session.run` + `session.read`), `momo-collab` (`session.run` only),
 *   and `hello-miniapp` (no `agentAccess`) into an isolated temporary dataDir.
 * - Verifies concurrent `openMiniApp` calls do not close the active view (M3 round-2 P2 fix).
 * - Verifies `cq-viewer` 3.1.4 `agent.session()` & `agent.sessions()` succeed, while
 *   `inChat=false` rejects `agent.session()` with `not_permitted`, and MiniApps without
 *   `session.read` (`hello-miniapp`, `momo-collab`) reject `agent.session()` / `agent.sessions()`
 *   with `not_permitted`.
 * - Verifies page `agent.models()`, `agent.agents()`, `agent.create()`, `agent.run()` with
 *   real-time `onEvent` streaming, `agent.open(sessionId)`, and `agent.cancel(requestId)`.
 * - Verifies reloading the MiniApp page automatically cancels in-flight Agent runs and releases
 *   the session slot.
 * - Verifies H5 Shell close & reopen restores `DetailState.draft` into the live composer input.
 */
async function runVerifyM4Shell(
  manager: CoreManager,
  viewManager: MiniAppViewManager,
  confirmState: {
    nextDecision: boolean;
    readonly calls: Array<{ appId: string; textLength: number }>;
  },
): Promise<void> {
  const win1 = createShellWindow({ showOnReady: false });
  await waitForWindowLoad(win1);
  animateWindowWidth(win1, 'desk');

  // 1. Concurrent openMiniApp regression check (M3 round-2 P2): overlapping opens must leave
  //    the active WebContentsView mounted and usable.
  await Promise.all([
    viewManager.openMiniApp('cq-viewer'),
    viewManager.openMiniApp('cq-viewer'),
  ]);
  const cqHandle = viewManager.getSurfaceHandle('cq-viewer');
  if (!cqHandle) {
    throw new Error(
      'cq-viewer WebContentsView was closed or missing after concurrent openMiniApp.',
    );
  }
  await waitForWebContentsLoad(cqHandle.view.webContents);

  // 2. Verify cq-viewer `session.read`: `agent.session()` and `agent.sessions()` succeed.
  const cqSessionRead =
    (await cqHandle.view.webContents.executeJavaScript(`(async () => {
    const agent = window.mcode?.miniapp?.agent;
    if (!agent || typeof agent.session !== 'function' || typeof agent.sessions !== 'function') {
      throw new Error('window.mcode.miniapp.agent.session/sessions missing');
    }
    const current = await agent.session();
    const list = await agent.sessions();
    const byId = await agent.session(current.sessionId);
    return {
      sessionId: current.sessionId,
      hasWorkspaceDir: typeof current.workspaceDir === 'string' && current.workspaceDir.length > 0,
      hasCreatedAtMs: typeof current.createdAtMs === 'number' && current.createdAtMs > 0,
      hasAgent: typeof current.agent === 'string' && current.agent.length > 0,
      listCount: Array.isArray(list?.sessions) ? list.sessions.length : -1,
      byIdMatches: byId?.sessionId === current.sessionId,
    };
  })()`)) as {
      sessionId: string;
      hasWorkspaceDir: boolean;
      hasCreatedAtMs: boolean;
      hasAgent: boolean;
      listCount: number;
      byIdMatches: boolean;
    };

  if (
    !cqSessionRead.sessionId ||
    !cqSessionRead.hasWorkspaceDir ||
    !cqSessionRead.hasCreatedAtMs ||
    !cqSessionRead.hasAgent ||
    cqSessionRead.listCount < 1 ||
    !cqSessionRead.byIdMatches
  ) {
    throw new Error(
      `cq-viewer session.read probe failed: ${JSON.stringify(cqSessionRead)}`,
    );
  }

  // Verify `agent.session()` rejects with `not_permitted` when MiniApp is not open in a chat.
  viewManager.setSurfaceInChat('cq-viewer', false);
  const outOfChatSessionErr =
    (await cqHandle.view.webContents.executeJavaScript(`(async () => {
    try {
      await window.mcode.miniapp.agent.session();
      return '';
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  })()`)) as string;
  viewManager.setSurfaceInChat('cq-viewer', true);
  if (outOfChatSessionErr !== 'not_permitted') {
    throw new Error(
      `Expected out-of-chat agent.session() to reject not_permitted, got: ${outOfChatSessionErr}`,
    );
  }

  // 3. Verify page `agent.models()`, `agent.agents()`, `agent.create()`, `agent.run()` + `onEvent`,
  //    `agent.open(sessionId)`, and `agent.cancel(requestId)` on `cq-viewer`.
  const cqAgentApiProbe =
    (await cqHandle.view.webContents.executeJavaScript(`(async () => {
    const agent = window.mcode.miniapp.agent;
    const models = await agent.models();
    const agents = await agent.agents();
    const created = await agent.create();
    const events = [];
    const runResult = await agent.run(
      { text: 'M4 page smoke check', sessionId: created.sessionId },
      { onEvent: (ev) => events.push(ev.type) },
    );
    await agent.open(created.sessionId);

    // Explicit cancel(requestId): issue a run with a deterministic requestId and cancel it
    // on first streaming event (or immediately if still queued/starting).
    let cancelOutcome = '';
    const cancelReqId = 'm4-shell-cancel-req-1';
    const cancelEvents = [];
    try {
      const p = agent.run(
        { text: 'M4 cancel check [slow]', sessionId: created.sessionId, requestId: cancelReqId },
        {
          onEvent: (ev) => {
            cancelEvents.push(ev.type);
            if (cancelEvents.length === 1) {
              agent.cancel(cancelReqId);
            }
          },
        },
      );
      setTimeout(() => agent.cancel(cancelReqId), 20);
      const res = await p;
      cancelOutcome = 'resolved:' + res.status;
    } catch (e) {
      cancelOutcome = 'rejected:' + (e instanceof Error ? e.message : String(e));
    }

    // Calling cancel on an unknown/finished requestId must be a silent no-op.
    agent.cancel('unknown-nonexistent-id');

    return {
      modelCount: Array.isArray(models?.models) ? models.models.length : 0,
      hasDefaultModel: Boolean(models?.default?.providerId && models?.default?.modelId),
      agentCount: Array.isArray(agents?.agents) ? agents.agents.length : 0,
      createdSessionId: created.sessionId,
      runStatus: runResult.status,
      runSessionId: runResult.sessionId,
      eventTypes: events,
      cancelOutcome,
      cancelEventCount: cancelEvents.length,
    };
  })()`)) as {
      modelCount: number;
      hasDefaultModel: boolean;
      agentCount: number;
      createdSessionId: string;
      runStatus: string;
      runSessionId: string;
      eventTypes: string[];
      cancelOutcome: string;
      cancelEventCount: number;
    };

  if (!cqAgentApiProbe.hasDefaultModel || cqAgentApiProbe.modelCount < 1) {
    throw new Error(
      `agent.models() returned invalid catalog: ${JSON.stringify(cqAgentApiProbe)}`,
    );
  }
  if (cqAgentApiProbe.agentCount < 1) {
    throw new Error(
      `agent.agents() returned empty list: ${JSON.stringify(cqAgentApiProbe)}`,
    );
  }
  if (
    !cqAgentApiProbe.createdSessionId ||
    cqAgentApiProbe.runSessionId !== cqAgentApiProbe.createdSessionId
  ) {
    throw new Error(
      `agent.create()/run() session mismatch: ${JSON.stringify(cqAgentApiProbe)}`,
    );
  }
  if (cqAgentApiProbe.runStatus !== 'finished') {
    throw new Error(
      `Expected finished run status, got: ${JSON.stringify(cqAgentApiProbe)}`,
    );
  }
  if (
    !cqAgentApiProbe.eventTypes.includes('turn.started') ||
    !cqAgentApiProbe.eventTypes.includes('turn.finished')
  ) {
    throw new Error(
      `Expected onEvent to receive turn.started and turn.finished, got: ${JSON.stringify(cqAgentApiProbe.eventTypes)}`,
    );
  }
  if (
    cqAgentApiProbe.cancelOutcome !== 'resolved:aborted' &&
    cqAgentApiProbe.cancelOutcome !== 'rejected:cancelled'
  ) {
    throw new Error(
      `Expected cancel(requestId) to abort or cancel run, got: ${cqAgentApiProbe.cancelOutcome}`,
    );
  }

  // 4. Verify page reload automatically cancels in-flight Agent runs and releases the session.
  const reloadSessionId = cqAgentApiProbe.createdSessionId;
  await cqHandle.view.webContents.executeJavaScript(`(() => {
    window.__m4ReloadRun = window.mcode.miniapp.agent
      .run(
        { text: 'M4 reload auto-cancel [slow]', sessionId: ${JSON.stringify(reloadSessionId)}, requestId: 'm4-reload-req' },
        { onEvent: () => {} },
      )
      .catch(() => undefined);
    return true;
  })()`);

  // Give IPC a brief beat so the in-flight run registers in MiniAppViewManager before reload.
  const registerDeadline = Date.now() + 1_500;
  while (
    (viewManager.getSurfaceHandle('cq-viewer')?.activeAgentRunCount ?? 0) ===
      0 &&
    Date.now() < registerDeadline
  ) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const activeBeforeReload =
    viewManager.getSurfaceHandle('cq-viewer')?.activeAgentRunCount ?? 0;
  if (activeBeforeReload < 1) {
    throw new Error(
      `Expected at least 1 active in-flight run before page reload (activeBeforeReload=${activeBeforeReload}).`,
    );
  }

  cqHandle.view.webContents.reload();
  await waitForWebContentsLoad(cqHandle.view.webContents);

  const clearDeadline = Date.now() + 3_000;
  while (
    (viewManager.getSurfaceHandle('cq-viewer')?.activeAgentRunCount ?? 0) > 0 &&
    Date.now() < clearDeadline
  ) {
    await new Promise((r) => setTimeout(r, 30));
  }
  const activeAfterReload =
    viewManager.getSurfaceHandle('cq-viewer')?.activeAgentRunCount ?? 0;
  if (activeAfterReload !== 0) {
    throw new Error(
      `Expected page reload to cancel all in-flight runs (activeAfterReload=${activeAfterReload}).`,
    );
  }

  // Follow-up run on the same session after reload must succeed (not stuck in `busy`).
  const postReloadStatus =
    (await cqHandle.view.webContents.executeJavaScript(`(async () => {
    const res = await window.mcode.miniapp.agent.run({
      text: 'M4 post-reload follow-up',
      sessionId: ${JSON.stringify(reloadSessionId)},
    });
    return res.status;
  })()`)) as string;
  if (postReloadStatus !== 'finished') {
    throw new Error(
      `Expected post-reload follow-up run on same session to finish, got: ${postReloadStatus}`,
    );
  }

  await viewManager.closeMiniApp('cq-viewer');
  await manager.stopMiniApp('cq-viewer');

  // 5. Verify MiniApps without `session.read` reject `agent.session()` / `agent.sessions()` with `not_permitted`.
  await viewManager.openMiniApp('momo-collab');
  const momoHandle = viewManager.getSurfaceHandle('momo-collab');
  if (!momoHandle)
    throw new Error('momo-collab WebContentsView was not mounted.');
  await waitForWebContentsLoad(momoHandle.view.webContents);

  const momoPermissionProbe =
    (await momoHandle.view.webContents.executeJavaScript(`(async () => {
    const agent = window.mcode.miniapp.agent;
    const modelsOk = Boolean((await agent.models())?.default?.modelId);
    let sessionErr = '';
    try {
      await agent.session();
    } catch (e) {
      sessionErr = e instanceof Error ? e.message : String(e);
    }
    let sessionsErr = '';
    try {
      await agent.sessions();
    } catch (e) {
      sessionsErr = e instanceof Error ? e.message : String(e);
    }
    return { modelsOk, sessionErr, sessionsErr };
  })()`)) as { modelsOk: boolean; sessionErr: string; sessionsErr: string };

  if (!momoPermissionProbe.modelsOk) {
    throw new Error(
      'momo-collab (session.run) should be allowed to call agent.models().',
    );
  }
  if (
    momoPermissionProbe.sessionErr !== 'not_permitted' ||
    momoPermissionProbe.sessionsErr !== 'not_permitted'
  ) {
    throw new Error(
      `momo-collab without session.read must reject session()/sessions() with not_permitted: ${JSON.stringify(momoPermissionProbe)}`,
    );
  }
  await viewManager.closeMiniApp('momo-collab');
  await manager.stopMiniApp('momo-collab');

  // 6. Verify `hello-miniapp` (no `agentAccess`) rejects both `agent.run` and `agent.session` with `not_permitted`,
  //    AND verify H5 draft persistence across Shell window close & reopen.
  await viewManager.openMiniApp('hello-miniapp');
  const helloHandle = viewManager.getSurfaceHandle('hello-miniapp');
  if (!helloHandle)
    throw new Error('hello-miniapp WebContentsView was not mounted.');
  await waitForWebContentsLoad(helloHandle.view.webContents);

  confirmState.nextDecision = true;
  const draftText = 'M4-H5-persisted-draft-check';
  const helloProbe =
    (await helloHandle.view.webContents.executeJavaScript(`(async () => {
    let runErr = '';
    try {
      await window.mcode.miniapp.agent.run({ text: 'denied' });
    } catch (e) {
      runErr = e instanceof Error ? e.message : String(e);
    }
    let sessionErr = '';
    try {
      await window.mcode.miniapp.agent.session();
    } catch (e) {
      sessionErr = e instanceof Error ? e.message : String(e);
    }
    await window.mcode.miniapp.message.append(${JSON.stringify(draftText)});
    return { runErr, sessionErr };
  })()`)) as { runErr: string; sessionErr: string };

  if (
    helloProbe.runErr !== 'not_permitted' ||
    helloProbe.sessionErr !== 'not_permitted'
  ) {
    throw new Error(
      `hello-miniapp without agentAccess must reject agent calls with not_permitted: ${JSON.stringify(helloProbe)}`,
    );
  }

  await viewManager.closeMiniApp('hello-miniapp');

  // Close Shell window #1 completely while Core stays alive, then open Shell window #2
  // and verify `detail.draft` is returned by Core snapshot AND hydrated into the Renderer composer.
  const corePidBeforeClose = manager.getStatus().pid;
  await waitForWindowClosed(win1);
  if (manager.getStatus().pid !== corePidBeforeClose) {
    throw new Error(
      'Core sidecar did not stay alive across H5 shell close during M4 verification.',
    );
  }

  const win2 = createShellWindow({ showOnReady: false });
  await waitForWindowLoad(win2);

  const h5DraftProbe = (await win2.webContents.executeJavaScript(`(async () => {
    const snap = await window.tinyBunny.getSnapshot();
    const snapshotDraft = snap.state?.details?.['hello-miniapp']?.draft || '';
    const detail = await window.tinyBunny.getMiniAppDetail('hello-miniapp');

    // Open MiniApps panel and enter hello-miniapp in Renderer UI to verify composer hydration.
    const miniAppsBtn = document.querySelector('button[title="小程序"]');
    if (miniAppsBtn instanceof HTMLButtonElement) miniAppsBtn.click();
    await new Promise((r) => setTimeout(r, 120));
    const appButtons = [...document.querySelectorAll('button')];
    const targetBtn = appButtons.find((b) => (b.textContent || '').includes('Hello') || (b.textContent || '').includes('hello-miniapp'));
    if (targetBtn instanceof HTMLButtonElement) targetBtn.click();
    await new Promise((r) => setTimeout(r, 200));
    const textarea = document.querySelector('textarea');
    const composerValue = textarea instanceof HTMLTextAreaElement ? textarea.value : '';

    return {
      snapshotDraft,
      detailDraft: detail?.draft || '',
      composerValue,
    };
  })()`)) as {
    snapshotDraft: string;
    detailDraft: string;
    composerValue: string;
  };

  await viewManager.closeMiniApp('hello-miniapp');
  await manager.stopMiniApp('hello-miniapp');
  await waitForWindowClosed(win2);

  if (
    h5DraftProbe.snapshotDraft !== draftText ||
    h5DraftProbe.detailDraft !== draftText
  ) {
    throw new Error(
      `H5 draft was not persisted in Core DetailState: ${JSON.stringify(h5DraftProbe)}`,
    );
  }
  if (h5DraftProbe.composerValue !== draftText) {
    throw new Error(
      `H5 draft was not hydrated into Renderer composer on reopen: ${JSON.stringify(h5DraftProbe)}`,
    );
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        concurrentOpenSafe: true,
        cqViewerSessionRead: cqSessionRead,
        outOfChatSessionRejected: outOfChatSessionErr,
        cqViewerAgentApi: cqAgentApiProbe,
        reloadAutoCancel: {
          activeBeforeReload,
          activeAfterReload,
          postReloadStatus,
        },
        noSessionReadDenied: {
          momoCollab: momoPermissionProbe,
          helloMiniApp: helloProbe,
        },
        h5DraftRestored: {
          matched: true,
          length: h5DraftProbe.composerValue.length,
        },
      },
      null,
      2,
    ),
  );
}

async function bootstrap(): Promise<void> {
  if (!allowMultiInstance && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  app.on('second-instance', () => {
    createShellWindow({ showOnReady: true });
  });

  app.on('window-all-closed', () => {
    // H5: keep Core resident in tray when Shell window closes unless user explicitly exits.
    if (!automatedVerifyMode && (isQuitting || !keepInTray)) {
      void quitAppGracefully();
    }
  });

  app.on('activate', () => {
    createShellWindow({ showOnReady: true });
  });

  app.on('before-quit', (event) => {
    if (!shutdownPromise) {
      event.preventDefault();
      isQuitting = true;
      void shutdownCoreOnce().finally(() => {
        app.quit();
      });
    }
  });

  await app.whenReady();

  const verifyShellDataDirPrefix = verifyM4ShellMode
    ? `m4-shell-${Date.now()}`
    : verifyM3ShellMode
      ? `m3-shell-${Date.now()}`
      : undefined;
  const fallbackDataDir =
    process.platform === 'win32' && existsSync('H:\\') && !app.isPackaged
      ? path.join(
          'H:\\Temp\\tiny-bunny-dev',
          verifyShellDataDirPrefix ?? 'desktop',
        )
      : path.join(
          app.getPath('userData'),
          verifyShellDataDirPrefix ?? 'core-data',
        );

  coreManager = new CoreManager({ fallbackDataDir });
  coreManager.onStatusChange((status) => updateTrayMenu(status));

  const autoCreatedVerifyShellDataDir =
    (verifyM3ShellMode || verifyM4ShellMode) &&
    !process.env.TINY_BUNNY_DATA_DIR?.trim()
      ? coreManager.dataDir
      : undefined;
  const cleanupAutoVerifyShellDataDir = () => {
    if (!autoCreatedVerifyShellDataDir) return;
    try {
      rmSync(autoCreatedVerifyShellDataDir, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 120,
      });
    } catch {
      // Best-effort cleanup of auto-created verification directory.
    }
  };

  if (verifyM3ShellMode) {
    stageM3ShellSamples(coreManager.dataDir);
  } else if (verifyM4ShellMode) {
    stageM4ShellSamples(coreManager.dataDir);
  }

  const shellConfirmState = {
    nextDecision: true,
    calls: [] as Array<{ appId: string; textLength: number }>,
  };

  miniAppViewManager = new MiniAppViewManager({
    coreManager,
    getMainWindow: () => mainWindow,
    miniAppPreloadPath: resolveMiniAppPreloadPath(),
    showPopoutWindows: !(verifyM3ShellMode || verifyM4ShellMode),
    ...(verifyM3ShellMode || verifyM4ShellMode
      ? {
          confirmMessageAppend: async (req: MessageAppendConfirmRequest) => {
            shellConfirmState.calls.push({
              appId: req.appId,
              textLength: req.text.length,
            });
            return shellConfirmState.nextDecision;
          },
        }
      : {}),
  });

  disposeBridge = registerIpcBridge({
    coreManager,
    miniAppViewManager,
    getMainWindow: () => mainWindow,
    onLayoutModeChange: (mode) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        animateWindowWidth(mainWindow, mode);
      } else {
        currentLayoutMode = mode;
      }
      miniAppViewManager?.onShellLayoutModeChange(mode);
    },
    onPreferencesChange: (preferences) => {
      keepInTray = preferences.keepInTray;
    },
  });

  try {
    await coreManager.ensureRunning();
    const settings = await coreManager.getSettings();
    keepInTray = settings.preferences.keepInTray;
    disposeMiniAppSignals = coreManager.subscribeMiniAppSignals((signal) => {
      void miniAppViewManager?.openFromSignal(signal).catch((err) => {
        console.error(
          `[tiny-bunny-electron] MiniApp signal handling error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    });
  } catch (error) {
    if (automatedVerifyMode) {
      console.error(
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      );
      await shutdownCoreWithTimeout(8_000);
      cleanupAutoVerifyShellDataDir();
      app.exit(1);
      return;
    }
    // Keep Shell launchable in graceful degraded mode even if Core is still starting or unavailable.
    console.error(
      `[tiny-bunny-electron] Core startup warning: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (verifyH5Mode) {
    try {
      await runVerifyH5(coreManager);
      await shutdownCoreOnce();
      app.exit(0);
    } catch (error) {
      console.error(
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      );
      await shutdownCoreOnce();
      app.exit(1);
    }
    return;
  }

  if (verifyM3ShellMode) {
    let exitCode = 0;
    try {
      await runVerifyM3Shell(
        coreManager,
        miniAppViewManager,
        shellConfirmState,
      );
    } catch (error) {
      exitCode = 1;
      console.error(
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      );
    } finally {
      await shutdownCoreWithTimeout(8_000);
      cleanupAutoVerifyShellDataDir();
    }
    app.exit(exitCode);
    return;
  }

  if (verifyM4ShellMode) {
    let exitCode = 0;
    try {
      await runVerifyM4Shell(
        coreManager,
        miniAppViewManager,
        shellConfirmState,
      );
    } catch (error) {
      exitCode = 1;
      console.error(
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      );
    } finally {
      await shutdownCoreWithTimeout(8_000);
      cleanupAutoVerifyShellDataDir();
    }
    app.exit(exitCode);
    return;
  }

  setupTray();
  createShellWindow({ showOnReady: true });
  updateTrayMenu();
}

void bootstrap();
