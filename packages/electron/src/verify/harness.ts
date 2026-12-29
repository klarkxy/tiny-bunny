import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { app, type BrowserWindow, type WebContents } from 'electron';

import {
  assertSafeElectronDataDir,
  type CoreManager,
  type CoreManagerOptions,
} from '../core-manager.js';
import type { MiniAppViewManagerOptions } from '../miniapp-view-manager.js';
import {
  bootstrapShellRuntime,
  type ElectronShellController,
} from '../shell-runtime.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

const ONLINE_PROVIDER_ENV_KEYS = new Set([
  'MINIMAX_API_KEY',
  'MINIMAX_CODING_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'TINY_BUNNY_OPENAI_API_KEY',
  'TINY_BUNNY_OPENAI_BASE_URL',
  'TINY_BUNNY_OPENAI_MODEL',
]);

export interface UntestedCheck {
  readonly id: string;
  readonly area: string;
  readonly reason: string;
}

export interface MiniAppSampleSpec {
  readonly pluginId: string;
  readonly relPath: string;
}

export interface IsolatedVerifyDataDir {
  readonly dataDir: string;
  readonly autoCreated: boolean;
  cleanup(): void;
}

export function stripOnlineModelEnvVars(
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const key of Object.keys(env)) {
    if (ONLINE_PROVIDER_ENV_KEYS.has(key.toUpperCase())) {
      delete env[key];
    }
  }
}

export function resolveVerifyCoreEntry(): string {
  const candidates = [
    path.resolve(moduleDir, '../core/core-daemon-verify.js'),
    path.resolve(moduleDir, '../../dist/core/core-daemon-verify.js'),
    path.resolve(process.cwd(), 'dist/core/core-daemon-verify.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Missing verification Core daemon bundle (core-daemon-verify.js). Run \`pnpm run build:core\` first.`,
  );
}

export function createIsolatedVerifyDataDir(
  prefix: string,
): IsolatedVerifyDataDir {
  const explicit = process.env.TINY_BUNNY_DATA_DIR?.trim();
  if (explicit) {
    const resolved = assertSafeElectronDataDir(explicit);
    for (const activeMarker of [
      'ipc.json',
      'config.yaml',
      'settings.json',
      'auth.json',
    ]) {
      if (existsSync(path.join(resolved, activeMarker))) {
        throw new Error(
          `Refusing to run offline verification against non-fresh TINY_BUNNY_DATA_DIR (${resolved} already contains ${activeMarker}). Pass a fresh empty directory or unset TINY_BUNNY_DATA_DIR.`,
        );
      }
    }
    return {
      dataDir: resolved,
      autoCreated: false,
      cleanup: () => undefined,
    };
  }

  let rawDir: string;
  if (process.platform === 'win32' && existsSync('H:\\')) {
    const winTempBase = 'H:\\Temp\\tiny-bunny-dev';
    mkdirSync(winTempBase, { recursive: true });
    rawDir = mkdtempSync(path.join(winTempBase, `${prefix}-`));
  } else {
    // Use mkdtempSync directly under tmpdir() so each user owns an exclusive directory
    // without colliding on a shared fixed parent folder on multi-user Linux hosts.
    rawDir = mkdtempSync(path.join(tmpdir(), `tiny-bunny-${prefix}-`));
  }
  const resolved = assertSafeElectronDataDir(rawDir);

  let cleaned = false;
  return {
    dataDir: resolved,
    autoCreated: true,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try {
        rmSync(resolved, {
          recursive: true,
          force: true,
          maxRetries: 6,
          retryDelay: 120,
        });
      } catch {
        // Best-effort cleanup of auto-created verification directory.
      }
    },
  };
}

export function resolveMiniAppReferenceRoot(): string {
  const explicit = process.env.TINY_BUNNY_MINIAPP_SAMPLES_DIR?.trim();
  if (explicit && existsSync(explicit)) return path.resolve(explicit);

  const candidates = [
    'H:\\Reference\\MiniMax-Code-MiniApps',
    'H:\\Code\\MiniMax-Code-MiniApps',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    'Unable to locate MiniMax-Code-MiniApps sample repo. Set TINY_BUNNY_MINIAPP_SAMPLES_DIR.',
  );
}

export function stageMiniAppSamples(
  dataDir: string,
  samples: readonly MiniAppSampleSpec[],
  suiteLabel: string,
): readonly string[] {
  const refRoot = resolveMiniAppReferenceRoot();
  const pluginsRoot = path.join(dataDir, 'plugins');
  mkdirSync(pluginsRoot, { recursive: true });
  const installed: string[] = [];
  for (const sample of samples) {
    const src = path.join(refRoot, sample.relPath);
    if (!existsSync(src)) {
      throw new Error(
        `Missing required ${suiteLabel} sample in reference repo: ${sample.relPath}`,
      );
    }
    const dest = path.join(pluginsRoot, sample.pluginId);
    rmSync(dest, { recursive: true, force: true });
    cpSync(src, dest, { recursive: true });
    installed.push(sample.pluginId);
  }
  return installed;
}

export function waitForWebContentsLoad(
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

export function waitForWindowLoad(win: BrowserWindow): Promise<void> {
  return waitForWebContentsLoad(win.webContents);
}

export function waitForWindowClosed(win: BrowserWindow): Promise<void> {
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

export interface VerifyEntrypointOptions {
  readonly prefix: string;
  readonly coreManagerOptions?: Omit<
    CoreManagerOptions,
    'dataDir' | 'fallbackDataDir'
  >;
  readonly miniAppViewOptions?: Pick<
    MiniAppViewManagerOptions,
    'confirmMessageAppend' | 'showPopoutWindows'
  >;
  readonly beforeCoreStart?: (coreManager: CoreManager) => void | Promise<void>;
  readonly run: (controller: ElectronShellController) => Promise<void>;
}

export function runVerifyEntrypoint(options: VerifyEntrypointOptions): void {
  // Offline verification suites must never inherit live LLM credentials or trigger billable calls.
  stripOnlineModelEnvVars(process.env);
  const isolated = createIsolatedVerifyDataDir(options.prefix);

  void bootstrapShellRuntime({
    allowMultiInstance: true,
    instantResize: true,
    keepRunningWhenAllWindowsClosed: true,
    failOnCoreStartupError: true,
    coreManagerOptions: {
      ...options.coreManagerOptions,
      dataDir: isolated.dataDir,
    },
    miniAppViewOptions: options.miniAppViewOptions,
    beforeCoreStart: options.beforeCoreStart,
    onReady: async (controller) => {
      let exitCode = 0;
      let shutdownCompleted = false;
      try {
        await options.run(controller);
      } catch (error) {
        exitCode = 1;
        console.error(
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error),
        );
      } finally {
        shutdownCompleted = await controller.shutdownCoreWithTimeout(8_000);
        if (shutdownCompleted) {
          isolated.cleanup();
        } else {
          console.error(
            `[tiny-bunny-verify] Core shutdown timed out; preserving ${isolated.dataDir} to avoid removing files under a live process.`,
          );
        }
      }
      app.exit(exitCode);
    },
  }).catch((error) => {
    console.error(
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    const stillRunning = Boolean(
      error &&
        typeof error === 'object' &&
        'coreChildStillRunning' in error &&
        (error as { coreChildStillRunning?: unknown }).coreChildStillRunning ===
          true,
    );
    if (!stillRunning) {
      isolated.cleanup();
    } else {
      console.error(
        `[tiny-bunny-verify] Core child did not confirm exit on startup failure; preserving ${isolated.dataDir}.`,
      );
    }
    app.exit(1);
  });
}
