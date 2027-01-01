import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  app,
  BrowserWindow,
  Menu,
  type MenuItemConstructorOptions,
  protocol,
  screen,
  Tray,
} from 'electron';

import type { ShellLayoutMode } from './channels.js';
import {
  CoreManager,
  type CoreManagerOptions,
  type CoreStatus,
  resolveShellFallbackDataDir,
} from './core-manager.js';
import { registerIpcBridge } from './ipc-bridge.js';
import {
  MiniAppViewManager,
  type MiniAppViewManagerOptions,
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
  expanded: 960,
  desk: 1040,
};
const DEFAULT_HEIGHT = 780;
const MIN_WIDTH = 380;
const MIN_HEIGHT = 560;
const RESIZE_DURATION_MS = 160;
const RESIZE_STEPS = 10;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export interface ShellTraySummary {
  readonly created: boolean;
  readonly alive: boolean;
  readonly statusLabel: string;
  readonly itemLabels: readonly string[];
}

export interface ElectronShellController {
  readonly coreManager: CoreManager;
  readonly miniAppViewManager: MiniAppViewManager;
  getMainWindow(): BrowserWindow | null;
  createShellWindow(options?: {
    readonly showOnReady?: boolean;
  }): BrowserWindow;
  animateWindowWidth(win: BrowserWindow, mode: ShellLayoutMode): void;
  setupTray(): ShellTraySummary;
  updateTrayMenu(status?: CoreStatus): ShellTraySummary;
  getTraySummary(): ShellTraySummary;
  shutdownCoreOnce(): Promise<void>;
  shutdownCoreWithTimeout(timeoutMs?: number): Promise<boolean>;
  quitAppGracefully(): Promise<void>;
}

export interface VerifyShellRuntimeOptions {
  readonly allowMultiInstance?: boolean;
  readonly instantResize?: boolean;
  readonly keepRunningWhenAllWindowsClosed?: boolean;
  readonly failOnCoreStartupError?: boolean;
  readonly coreManagerOptions?: CoreManagerOptions;
  readonly miniAppViewOptions?: Pick<
    MiniAppViewManagerOptions,
    'confirmMessageAppend' | 'showPopoutWindows'
  >;
  readonly beforeCoreStart?: (coreManager: CoreManager) => void | Promise<void>;
  readonly onReady?: (controller: ElectronShellController) => Promise<void>;
}

function resolveRendererEntry():
  | { kind: 'url'; target: string }
  | { kind: 'file'; target: string } {
  const devUrl = !app.isPackaged
    ? process.env.TINY_BUNNY_RENDERER_URL?.trim()
    : undefined;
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

  const primaryCandidate = path.resolve(moduleDir, '../renderer/index.html');
  const candidates = [
    primaryCandidate,
    path.resolve(moduleDir, '../../dist/renderer/index.html'),
    path.resolve(process.cwd(), 'dist/renderer/index.html'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { kind: 'file', target: candidate };
    }
  }
  return { kind: 'file', target: primaryCandidate };
}

function resolvePreloadPath(): string {
  const primaryCandidate = path.resolve(moduleDir, 'preload.cjs');
  const candidates = [
    primaryCandidate,
    path.resolve(moduleDir, '../electron/preload.cjs'),
    path.resolve(process.cwd(), 'dist/electron/preload.cjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return primaryCandidate;
}

function resolveMiniAppPreloadPath(): string {
  const primaryCandidate = path.resolve(moduleDir, 'miniapp-preload.cjs');
  const candidates = [
    primaryCandidate,
    path.resolve(moduleDir, '../electron/miniapp-preload.cjs'),
    path.resolve(process.cwd(), 'dist/electron/miniapp-preload.cjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return primaryCandidate;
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

export function buildTrayStatusLabel(status?: CoreStatus): string {
  return status?.running
    ? `Core 运行中${status.pid ? ` (PID ${status.pid})` : ''}`
    : 'Core 启动中…';
}

export function buildTrayMenuTemplate(options: {
  readonly status?: CoreStatus;
  readonly onOpen: () => void;
  readonly onQuit: () => void;
}): readonly MenuItemConstructorOptions[] {
  return [
    {
      label: '打开 Tiny Bunny',
      click: options.onOpen,
    },
    {
      label: buildTrayStatusLabel(options.status),
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '退出 Tiny Bunny',
      click: options.onQuit,
    },
  ];
}

export async function bootstrapShellRuntime(
  verifyOptions?: VerifyShellRuntimeOptions,
): Promise<void> {
  const effectiveVerifyOptions =
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__
      ? verifyOptions
      : undefined;
  const allowMultiInstance =
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    effectiveVerifyOptions?.allowMultiInstance === true;
  const instantResize =
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    effectiveVerifyOptions?.instantResize === true;
  const keepRunningWhenAllWindowsClosed =
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    effectiveVerifyOptions?.keepRunningWhenAllWindowsClosed === true;
  const failOnCoreStartupError =
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    effectiveVerifyOptions?.failOnCoreStartupError === true;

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
  let lastTrayStatusLabel = buildTrayStatusLabel(undefined);
  let lastTrayItemLabels: readonly string[] = [];

  const cancelResizeAnimation = (): void => {
    if (resizeTimer) {
      clearTimeout(resizeTimer);
      resizeTimer = null;
    }
  };

  const animateWindowWidth = (
    win: BrowserWindow,
    mode: ShellLayoutMode,
  ): void => {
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

    if (
      typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
      __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
      instantResize
    ) {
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
  };

  const createShellWindow = (
    options: { readonly showOnReady?: boolean } = {},
  ): BrowserWindow => {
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
  };

  const getTraySummary = (): ShellTraySummary => ({
    created: tray !== null,
    alive: tray !== null && !tray.isDestroyed(),
    statusLabel: lastTrayStatusLabel,
    itemLabels: lastTrayItemLabels,
  });

  const updateTrayMenu = (status?: CoreStatus): ShellTraySummary => {
    const effective = status ?? coreManager?.getStatus();
    const template = buildTrayMenuTemplate({
      status: effective,
      onOpen: () => {
        createShellWindow({ showOnReady: true });
      },
      onQuit: () => {
        void quitAppGracefully();
      },
    });
    lastTrayStatusLabel = buildTrayStatusLabel(effective);
    lastTrayItemLabels = template
      .map((item) => item.label)
      .filter((label): label is string => typeof label === 'string');

    if (tray && !tray.isDestroyed()) {
      const menu = Menu.buildFromTemplate([...template]);
      tray.setContextMenu(menu);
    }
    return getTraySummary();
  };

  const setupTray = (): ShellTraySummary => {
    if (!tray || tray.isDestroyed()) {
      tray = new Tray(createTrayIcon());
      tray.setToolTip('Tiny Bunny');
      tray.on('click', () => {
        createShellWindow({ showOnReady: true });
      });
      tray.on('double-click', () => {
        createShellWindow({ showOnReady: true });
      });
    }
    return updateTrayMenu();
  };

  const shutdownCoreOnce = async (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      try {
        disposeMiniAppSignals?.();
        disposeMiniAppSignals = null;
        disposeBridge?.();
        disposeBridge = null;
        if (miniAppViewManager) {
          await miniAppViewManager.disposeAll();
          miniAppViewManager = null;
        }
        if (tray) {
          if (!tray.isDestroyed()) {
            tray.destroy();
          }
          tray = null;
        }
      } finally {
        if (coreManager) {
          await coreManager.stop();
        }
      }
    })();
    return shutdownPromise;
  };

  const shutdownCoreWithTimeout = async (
    timeoutMs = 8_000,
  ): Promise<boolean> => {
    let completed = false;
    await Promise.race([
      shutdownCoreOnce()
        .then(() => {
          completed = true;
        })
        .catch(() => {
          completed = false;
        }),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    return completed;
  };

  const quitAppGracefully = async (): Promise<void> => {
    if (isQuitting) return;
    isQuitting = true;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close();
    }
    await shutdownCoreOnce();
    app.quit();
  };

  if (!allowMultiInstance && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  app.on('second-instance', () => {
    createShellWindow({ showOnReady: true });
  });

  app.on('window-all-closed', () => {
    // H5: keep Core resident in tray when Shell window closes unless user explicitly exits.
    if (!keepRunningWhenAllWindowsClosed && (isQuitting || !keepInTray)) {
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

  const defaultFallbackDataDir = resolveShellFallbackDataDir({
    isPackaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
    devDataDirEnv: process.env.TINY_BUNNY_DEV_DATA_DIR,
  });

  coreManager = new CoreManager({
    fallbackDataDir: defaultFallbackDataDir,
    ...(typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    effectiveVerifyOptions?.coreManagerOptions
      ? effectiveVerifyOptions.coreManagerOptions
      : {}),
  });
  coreManager.onStatusChange((status) => {
    updateTrayMenu(status);
  });

  if (
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    effectiveVerifyOptions?.beforeCoreStart
  ) {
    await effectiveVerifyOptions.beforeCoreStart(coreManager);
  }

  miniAppViewManager = new MiniAppViewManager({
    coreManager,
    getMainWindow: () => mainWindow,
    miniAppPreloadPath: resolveMiniAppPreloadPath(),
    ...(typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    effectiveVerifyOptions?.miniAppViewOptions
      ? effectiveVerifyOptions.miniAppViewOptions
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
    if (
      typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
      __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
      failOnCoreStartupError
    ) {
      await shutdownCoreWithTimeout(8_000);
      throw error;
    }
    // Keep Shell launchable in graceful degraded mode even if Core is still starting or unavailable.
    console.error(
      `[tiny-bunny-electron] Core startup warning: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    effectiveVerifyOptions?.onReady
  ) {
    const controller: ElectronShellController = {
      coreManager,
      miniAppViewManager,
      getMainWindow: () => mainWindow,
      createShellWindow,
      animateWindowWidth,
      setupTray,
      updateTrayMenu,
      getTraySummary,
      shutdownCoreOnce,
      shutdownCoreWithTimeout,
      quitAppGracefully,
    };
    await effectiveVerifyOptions.onReady(controller);
    return;
  }

  setupTray();
  createShellWindow({ showOnReady: true });
  updateTrayMenu();
}

export function bootstrapProductionShell(): Promise<void> {
  return bootstrapShellRuntime();
}
