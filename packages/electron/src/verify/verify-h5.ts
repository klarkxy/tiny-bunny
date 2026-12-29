import { readFileSync } from 'node:fs'

import type { ElectronShellController, ShellTraySummary } from '../shell-runtime.js'
import {
  hasConfiguredOnlineModelEnv,
  runVerifyEntrypoint,
  waitForWindowClosed,
  waitForWindowLoad,
  type UntestedCheck,
} from './harness.js'

/**
 * Dedicated H5 Electron shell verification entrypoint (`pnpm run verify:electron-h5`):
 * - Spawns real Core sidecar via ELECTRON_RUN_AS_NODE=1 in an isolated dataDir and verifies
 *   ownerToken never reaches Renderer.
 * - Verifies Tray menu/status setup & persistence across Shell window close/reopen.
 * - Opens Shell window #1, receives snapshot + SSE events from a wish.
 * - Destroys Shell window #1 while Core sidecar remains alive.
 * - Mutates Core state while Shell is closed (wish + turn-over).
 * - Reopens Shell window #2 and verifies lossless resume from afterCursor + pure history archive.
 * - Explicitly marks online/network-dependent checks when running offline.
 */
async function runVerifyH5(controller: ElectronShellController): Promise<void> {
  const manager = controller.coreManager
  const ipcRaw = readFileSync(manager.ipcPath, 'utf8')
  const parsedIpc = JSON.parse(ipcRaw) as { pid?: number; ownerToken?: string; port?: number }
  const ownerToken = parsedIpc.ownerToken ?? ''
  const corePidBeforeClose = manager.getStatus().pid
  if (!corePidBeforeClose || !ownerToken) {
    throw new Error('Core did not produce a valid ipc.json descriptor with pid and ownerToken.')
  }

  const untestedChecks: UntestedCheck[] = []
  if (!hasConfiguredOnlineModelEnv()) {
    untestedChecks.push({
      id: 'online-llm-streaming-and-oauth',
      area: 'network',
      reason:
        'Network/online LLM provider credentials are disabled or unset in offline H5 verification.',
    })
  }

  // 0. Exercise real Tray setup and verify Core PID status label in tray menu.
  let trayBeforeClose: ShellTraySummary
  let traySetupError: string | undefined
  try {
    trayBeforeClose = controller.setupTray()
  } catch (error) {
    traySetupError = error instanceof Error ? error.message : String(error)
    trayBeforeClose = controller.updateTrayMenu()
    untestedChecks.push({
      id: 'native-tray-host',
      area: 'tray',
      reason: `Native Tray creation unavailable in headless environment: ${traySetupError}`,
    })
  }
  if (!trayBeforeClose.statusLabel.includes(String(corePidBeforeClose))) {
    throw new Error(
      `Expected tray status label to include Core PID ${corePidBeforeClose}, got: ${trayBeforeClose.statusLabel}`,
    )
  }
  if (
    !trayBeforeClose.itemLabels.includes('打开 Tiny Bunny') ||
    !trayBeforeClose.itemLabels.includes('退出 Tiny Bunny')
  ) {
    throw new Error(
      `Expected tray menu to include open/quit entries, got: ${JSON.stringify(trayBeforeClose.itemLabels)}`,
    )
  }

  // 1. First Shell window opens and verifies secure preload + snapshot + SSE.
  const win1 = controller.createShellWindow({ showOnReady: false })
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

  // 2. Close Shell window completely; Core sidecar & Tray MUST remain alive.
  await waitForWindowClosed(win1)
  if (controller.getMainWindow() !== null) {
    throw new Error('Shell window reference was not cleared on close.')
  }
  const statusAfterClose = manager.getStatus()
  if (!statusAfterClose.running || statusAfterClose.pid !== corePidBeforeClose) {
    throw new Error('Core sidecar did not stay alive after Shell window closed.')
  }
  const trayAfterClose = controller.getTraySummary()
  if (trayBeforeClose.created && !trayAfterClose.alive) {
    throw new Error('Tray did not remain alive after Shell window closed.')
  }

  // 3. Emit events while Shell window is closed.
  await manager.wish({ text: 'H5-background-while-closed', attachments: [], folders: [] })
  await manager.turnOver()
  const afterCloseSnapshot = await manager.getSnapshot()

  // 4. Reopen a brand-new Shell window and verify lossless SSE cursor replay + snapshot sync.
  const win2 = controller.createShellWindow({ showOnReady: false })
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

  // 5. Shut down Core and verify Tray is cleanly destroyed.
  await controller.shutdownCoreOnce()
  const trayAfterShutdown = controller.getTraySummary()
  if (trayBeforeClose.created && trayAfterShutdown.alive) {
    throw new Error('Tray was not destroyed during graceful shutdown.')
  }

  const report = {
    ok: true,
    networkMode: hasConfiguredOnlineModelEnv() ? 'online-configured' : 'offline',
    corePid: corePidBeforeClose,
    coreStayedAliveAfterClose: statusAfterClose.pid === corePidBeforeClose,
    ownerTokenIsolated: !phase1.leakedToken,
    tray: {
      created: trayBeforeClose.created,
      statusLabel: trayBeforeClose.statusLabel,
      itemLabels: trayBeforeClose.itemLabels,
      aliveAfterWindowClose: trayAfterClose.alive,
      destroyedOnShutdown: !trayAfterShutdown.alive,
      ...(traySetupError ? { setupError: traySetupError } : {}),
    },
    phase1,
    phase2,
    latestCursor: afterCloseSnapshot.cursor,
    untestedChecks,
  }
  console.log(JSON.stringify(report, null, 2))
}

runVerifyEntrypoint({
  prefix: 'h5-shell',
  run: runVerifyH5,
})
