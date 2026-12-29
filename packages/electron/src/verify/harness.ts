import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { app, type BrowserWindow, type WebContents } from 'electron'

import { assertSafeElectronDataDir, type CoreManager, type CoreManagerOptions } from '../core-manager.js'
import type { MiniAppViewManagerOptions } from '../miniapp-view-manager.js'
import { bootstrapShellRuntime, type ElectronShellController } from '../shell-runtime.js'

export interface UntestedCheck {
  readonly id: string
  readonly area: string
  readonly reason: string
}

export interface MiniAppSampleSpec {
  readonly pluginId: string
  readonly relPath: string
}

export interface IsolatedVerifyDataDir {
  readonly dataDir: string
  readonly autoCreated: boolean
  cleanup(): void
}

export function createIsolatedVerifyDataDir(prefix: string): IsolatedVerifyDataDir {
  const explicit = process.env.TINY_BUNNY_DATA_DIR?.trim()
  if (explicit) {
    const resolved = assertSafeElectronDataDir(explicit)
    return {
      dataDir: resolved,
      autoCreated: false,
      cleanup: () => undefined,
    }
  }

  const folderName = `${prefix}-${Date.now()}-${process.pid}`
  const baseDir =
    process.platform === 'win32' && existsSync('H:\\')
      ? 'H:\\Temp\\tiny-bunny-dev'
      : path.join(tmpdir(), 'tiny-bunny-verify')
  const resolved = assertSafeElectronDataDir(path.join(baseDir, folderName))
  mkdirSync(resolved, { recursive: true })

  let cleaned = false
  return {
    dataDir: resolved,
    autoCreated: true,
    cleanup: () => {
      if (cleaned) return
      cleaned = true
      try {
        rmSync(resolved, {
          recursive: true,
          force: true,
          maxRetries: 6,
          retryDelay: 120,
        })
      } catch {
        // Best-effort cleanup of auto-created verification directory.
      }
    },
  }
}

export function resolveMiniAppReferenceRoot(): string {
  const explicit = process.env.TINY_BUNNY_MINIAPP_SAMPLES_DIR?.trim()
  if (explicit && existsSync(explicit)) return path.resolve(explicit)

  const candidates = [
    'H:\\Reference\\MiniMax-Code-MiniApps',
    'H:\\Code\\MiniMax-Code-MiniApps',
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    'Unable to locate MiniMax-Code-MiniApps sample repo. Set TINY_BUNNY_MINIAPP_SAMPLES_DIR.',
  )
}

export function stageMiniAppSamples(
  dataDir: string,
  samples: readonly MiniAppSampleSpec[],
  suiteLabel: string,
): readonly string[] {
  const refRoot = resolveMiniAppReferenceRoot()
  const pluginsRoot = path.join(dataDir, 'plugins')
  mkdirSync(pluginsRoot, { recursive: true })
  const installed: string[] = []
  for (const sample of samples) {
    const src = path.join(refRoot, sample.relPath)
    if (!existsSync(src)) {
      throw new Error(`Missing required ${suiteLabel} sample in reference repo: ${sample.relPath}`)
    }
    const dest = path.join(pluginsRoot, sample.pluginId)
    rmSync(dest, { recursive: true, force: true })
    cpSync(src, dest, { recursive: true })
    installed.push(sample.pluginId)
  }
  return installed
}

export function waitForWebContentsLoad(wc: WebContents, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const hasLoadedUrl = () => {
      const url = wc.getURL()
      return Boolean(url && url !== 'about:blank')
    }
    if (!wc.isLoadingMainFrame() && hasLoadedUrl()) {
      resolve()
      return
    }
    let settled = false
    const done = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      wc.removeListener('did-finish-load', onLoad)
      wc.removeListener('did-stop-loading', onLoad)
      wc.removeListener('dom-ready', onDomReady)
      wc.removeListener('did-fail-load', onFail)
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => {
      done(new Error(`Timed out waiting for webContents load (${wc.getURL()})`))
    }, timeoutMs)
    const onLoad = () => {
      if (hasLoadedUrl()) done()
    }
    const onDomReady = () => {
      if (hasLoadedUrl() && !wc.isLoadingMainFrame()) done()
    }
    const onFail = (_event: Electron.Event, code: number, desc: string, validatedURL: string) => {
      // Ignore ERR_ABORTED (-3) caused by an intentional redirect/reload.
      if (code === -3) return
      done(new Error(`WebContents failed to load ${validatedURL} (${code}): ${desc}`))
    }
    wc.on('did-finish-load', onLoad)
    wc.on('did-stop-loading', onLoad)
    wc.on('dom-ready', onDomReady)
    wc.on('did-fail-load', onFail)

    // `loadURL()` often resolves right after `did-finish-load` while `isLoadingMainFrame()` is
    // briefly still true; probe `document.readyState` so we never wait forever for a past event.
    if (hasLoadedUrl()) {
      void wc
        .executeJavaScript('document.readyState')
        .then((readyState: unknown) => {
          if (readyState === 'complete' || readyState === 'interactive') {
            done()
          }
        })
        .catch(() => undefined)
    }
  })
}

export function waitForWindowLoad(win: BrowserWindow): Promise<void> {
  return waitForWebContentsLoad(win.webContents)
}

export function waitForWindowClosed(win: BrowserWindow): Promise<void> {
  return new Promise((resolve) => {
    if (win.isDestroyed()) {
      resolve()
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      if (!win.isDestroyed()) {
        try {
          win.destroy()
        } catch {
          // ignore
        }
      }
      finish()
    }, 3_000)
    timer.unref()
    win.once('closed', finish)
    win.close()
  })
}

export function hasConfiguredOnlineModelEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.MINIMAX_API_KEY?.trim() ||
      env.TINY_BUNNY_OPENAI_API_KEY?.trim() ||
      (env.TINY_BUNNY_OPENAI_BASE_URL?.trim() && env.TINY_BUNNY_OPENAI_MODEL?.trim()),
  )
}

export interface VerifyEntrypointOptions {
  readonly prefix: string
  readonly coreManagerOptions?: Omit<CoreManagerOptions, 'dataDir' | 'fallbackDataDir'>
  readonly miniAppViewOptions?: Pick<
    MiniAppViewManagerOptions,
    'confirmMessageAppend' | 'showPopoutWindows'
  >
  readonly beforeCoreStart?: (coreManager: CoreManager) => void | Promise<void>
  readonly run: (controller: ElectronShellController) => Promise<void>
}

export function runVerifyEntrypoint(options: VerifyEntrypointOptions): void {
  const isolated = createIsolatedVerifyDataDir(options.prefix)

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
      let exitCode = 0
      try {
        await options.run(controller)
      } catch (error) {
        exitCode = 1
        console.error(error instanceof Error ? error.stack ?? error.message : String(error))
      } finally {
        await controller.shutdownCoreWithTimeout(8_000)
        isolated.cleanup()
      }
      app.exit(exitCode)
    },
  }).catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    isolated.cleanup()
    app.exit(1)
  })
}
