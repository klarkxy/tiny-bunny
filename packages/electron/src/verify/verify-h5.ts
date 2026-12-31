import { readFileSync } from 'node:fs';

import type { ElectronShellController } from '../shell-runtime.js';
import {
  resolveVerifyCoreEntry,
  runVerifyEntrypoint,
  type UntestedCheck,
  waitForWindowClosed,
  waitForWindowLoad,
} from './harness.js';

/**
 * Dedicated H5 Electron shell verification entrypoint (`pnpm run verify:electron-h5`):
 * - Spawns verification Core sidecar (`core-daemon-verify.js`) in explicit `--offline` mode via
 *   ELECTRON_RUN_AS_NODE=1 in an isolated dataDir (with online LLM credentials stripped) and
 *   verifies ownerToken never reaches Renderer.
 * - Verifies real Tray setup, menu labels, persistence across Shell window close, and teardown.
 * - Opens Shell window #1, receives snapshot + SSE events from a wish.
 * - Destroys Shell window #1 while Core sidecar remains alive.
 * - Mutates Core state while Shell is closed (wish + turn-over).
 * - Reopens Shell window #2 and verifies lossless resume from afterCursor + pure history archive.
 * - Explicitly reports online/network-dependent checks in `untestedChecks`.
 */
async function waitForBunnyIdle(
  manager: {
    getSnapshot(): Promise<{ state: { bunny: { status: { state: string } } } }>;
  },
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await manager.getSnapshot();
    if (snap.state.bunny.status.state === 'idle') {
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for Bunny conversation to become idle.`,
  );
}

async function runVerifyH5(controller: ElectronShellController): Promise<void> {
  const manager = controller.coreManager;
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

  const untestedChecks: UntestedCheck[] = [
    {
      id: 'online-llm-streaming-and-oauth',
      area: 'network',
      reason:
        'H5 verification strips online provider credentials and executes strictly offline; live network LLM streaming and provider OAuth are not exercised.',
    },
  ];

  // 0. Exercise real Tray setup and verify Core PID status label in tray menu.
  const trayBeforeClose = controller.setupTray();
  if (!trayBeforeClose.created || !trayBeforeClose.alive) {
    throw new Error(
      `Expected native Tray to be created and alive: ${JSON.stringify(trayBeforeClose)}`,
    );
  }
  if (!trayBeforeClose.statusLabel.includes(String(corePidBeforeClose))) {
    throw new Error(
      `Expected tray status label to include Core PID ${corePidBeforeClose}, got: ${trayBeforeClose.statusLabel}`,
    );
  }
  if (
    !trayBeforeClose.itemLabels.includes('打开 Tiny Bunny') ||
    !trayBeforeClose.itemLabels.includes('退出 Tiny Bunny')
  ) {
    throw new Error(
      `Expected tray menu to include open/quit entries, got: ${JSON.stringify(trayBeforeClose.itemLabels)}`,
    );
  }

  // 1. First Shell window opens and verifies secure preload + snapshot + SSE.
  const win1 = controller.createShellWindow({ showOnReady: false });
  await waitForWindowLoad(win1);

  const phase1 = (await win1.webContents.executeJavaScript(`(async () => {
    const hasBridge = Boolean(
      window.tinyBunny &&
      typeof window.tinyBunny.getSnapshot === 'function' &&
      typeof window.tinyBunny.realtime?.send === 'function'
    );
    const noLegacyIngress =
      typeof window.tinyBunny?.wish === 'undefined' &&
      typeof window.tinyBunny?.chatMiniApp === 'undefined';
    const noArbitraryPathResolve = typeof window.tinyBunny?.resolveDroppedPaths === 'undefined';
    const leakedToken = JSON.stringify(Object.keys(window.tinyBunny || {})).includes(${JSON.stringify(ownerToken)})
      || document.documentElement.innerHTML.includes(${JSON.stringify(ownerToken)});
    const snap = await window.tinyBunny.getSnapshot();
    const received = [];
    const unsub = window.tinyBunny.subscribe({ afterCursor: snap.cursor }, (ev) => {
      received.push(ev);
    });
    const req = {
      requestId: 'h5-window-1-req-1',
      deliveryMode: 'send',
      text: 'H5-window-1-wish',
      attachments: [],
      folders: [],
    };
    const firstSend = await window.tinyBunny.realtime.send('bunny', req);
    const replaySend = await window.tinyBunny.realtime.send('bunny', req);
    const dedupeMatched =
      firstSend.requestId === 'h5-window-1-req-1' &&
      replaySend.requestId === 'h5-window-1-req-1' &&
      replaySend.deliveryMode === firstSend.deliveryMode;
    const miniAppSend = await window.tinyBunny.realtime.send('miniapp:h5-demo', {
      requestId: 'h5-miniapp-req-1',
      deliveryMode: 'send',
      text: 'H5-window-1-miniapp-msg',
      attachments: [],
      folders: [],
    });
    const miniAppUnifiedOk =
      miniAppSend.requestId === 'h5-miniapp-req-1' &&
      miniAppSend.deliveryMode === 'send';
    const deadline = Date.now() + 5000;
    while (
      !received.some((e) => typeof e?.cursor === 'string' && e.cursor.length > 0) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const durableEvents = received.filter(
      (e) => typeof e?.cursor === 'string' && e.cursor.length > 0,
    );
    const lastCursor = durableEvents.length
      ? durableEvents[durableEvents.length - 1].cursor
      : snap.cursor;
    unsub();
    return {
      hasBridge,
      noLegacyIngress,
      dedupeMatched,
      miniAppUnifiedOk,
      noArbitraryPathResolve,
      leakedToken,
      initialCursor: snap.cursor,
      eventCount: received.length,
      lastCursor,
    };
  })()`)) as {
    hasBridge: boolean;
    noLegacyIngress: boolean;
    dedupeMatched: boolean;
    miniAppUnifiedOk: boolean;
    noArbitraryPathResolve: boolean;
    leakedToken: boolean;
    initialCursor: string;
    eventCount: number;
    lastCursor: string;
  };

  if (!phase1.hasBridge)
    throw new Error('window.tinyBunny realtime bridge missing in Renderer.');
  if (!phase1.noLegacyIngress) {
    throw new Error(
      'REGRESSION (#51): window.tinyBunny must not expose legacy wish or chatMiniApp.',
    );
  }
  if (!phase1.dedupeMatched) {
    throw new Error(
      'REGRESSION (#51): duplicate requestId on realtime.send did not return idempotent result.',
    );
  }
  if (!phase1.miniAppUnifiedOk) {
    throw new Error(
      'REGRESSION (#51): MiniApp unified realtime.send did not return expected result.',
    );
  }
  if (!phase1.noArbitraryPathResolve) {
    throw new Error(
      'SECURITY FAILURE: window.tinyBunny must not expose arbitrary resolveDroppedPaths.',
    );
  }
  if (phase1.leakedToken)
    throw new Error('SECURITY FAILURE: ownerToken leaked into Renderer.');

  // 2. Close Shell window completely; Core sidecar & Tray MUST remain alive.
  await waitForWindowClosed(win1);
  if (controller.getMainWindow() !== null) {
    throw new Error('Shell window reference was not cleared on close.');
  }
  const statusAfterClose = manager.getStatus();
  if (
    !statusAfterClose.running ||
    statusAfterClose.pid !== corePidBeforeClose
  ) {
    throw new Error(
      'Core sidecar did not stay alive after Shell window closed.',
    );
  }
  const trayAfterClose = controller.getTraySummary();
  if (!trayAfterClose.alive) {
    throw new Error('Tray did not remain alive after Shell window closed.');
  }

  // 3. Emit events while Shell window is closed via unified Realtime ingress.
  //    Wait for Phase 1's non-blocking turn to settle so plain `deliveryMode: 'send'` is deterministic.
  await waitForBunnyIdle(manager);
  await manager.sendConversationMessage('bunny', {
    requestId: 'h5-background-req-1',
    deliveryMode: 'send',
    text: 'H5-background-while-closed',
    attachments: [],
    folders: [],
  });
  await waitForBunnyIdle(manager);
  const beforeTurnOverSnapshot = await manager.getSnapshot();
  const preTurnOverSegmentId = beforeTurnOverSnapshot.state.bunny.segmentId;
  const phase1BunnyUserMsgs =
    beforeTurnOverSnapshot.state.bunny.messages.filter(
      (m) => m.kind === 'user' && m.text === 'H5-window-1-wish',
    );
  if (phase1BunnyUserMsgs.length !== 1) {
    throw new Error(
      `REGRESSION (#51): duplicate requestId produced ${phase1BunnyUserMsgs.length} Bunny user messages (expected exactly 1).`,
    );
  }
  const leakedMiniAppIntoBunny =
    beforeTurnOverSnapshot.state.bunny.messages.some(
      (m) => m.kind === 'user' && m.text === 'H5-window-1-miniapp-msg',
    );
  if (leakedMiniAppIntoBunny) {
    throw new Error(
      'REGRESSION (#51): MiniApp message leaked into Bunny conversation state.',
    );
  }
  const miniAppDetail = await manager.getMiniAppDetail('h5-demo');
  if (
    !miniAppDetail.messages.some(
      (m) => m.kind === 'user' && m.text === 'H5-window-1-miniapp-msg',
    )
  ) {
    throw new Error(
      'REGRESSION (#51): MiniApp unified send did not land in MiniApp detail state.',
    );
  }
  const turnOverReceipt = await manager.prepareTurnOver('bunny');
  const turnOverOutcome = await manager.confirmTurnOver('bunny', {
    confirmationId: turnOverReceipt.confirmationId,
  });
  if (turnOverOutcome.status !== 'turned-over') {
    throw new Error(
      `H5 two-step Bunny turn-over failed: ${JSON.stringify(turnOverOutcome)}`,
    );
  }
  const afterCloseSnapshot = await manager.getSnapshot();

  // 4. Reopen a brand-new Shell window and verify lossless SSE cursor replay + snapshot sync.
  const win2 = controller.createShellWindow({ showOnReady: false });
  await waitForWindowLoad(win2);

  const phase2 = (await win2.webContents.executeJavaScript(`(async () => {
    const targetSegmentId = ${JSON.stringify(preTurnOverSegmentId)};
    const replayed = [];
    const hasBackgroundBunnyEvent = () => replayed.some((ev) =>
      ev &&
      ev.type === 'message.upsert' &&
      ev.source?.kind === 'bunny' &&
      ev.segmentId === targetSegmentId &&
      ev.message?.kind === 'user' &&
      ev.message?.text === 'H5-background-while-closed'
    );
    const unsub = window.tinyBunny.subscribe({ afterCursor: ${JSON.stringify(phase1.lastCursor)} }, (ev) => {
      replayed.push(ev);
    });
    const deadline = Date.now() + 5000;
    while (!hasBackgroundBunnyEvent() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const snap = await window.tinyBunny.getSnapshot();
    const history = await window.tinyBunny.searchHistory('H5-background-while-closed');
    const historySegmentMatched = history.some((entry) =>
      entry &&
      entry.source?.kind === 'bunny' &&
      entry.segmentId === targetSegmentId &&
      typeof entry.text === 'string' &&
      entry.text.includes('H5-background-while-closed')
    );
    const queriedPage = typeof window.tinyBunny.queryHistory === 'function'
      ? await window.tinyBunny.queryHistory('H5-background-while-closed', { scope: 'bunny', limit: 10 })
      : null;
    const matchedBgEntry = queriedPage?.items?.find((entry) =>
      entry &&
      entry.role === 'user' &&
      entry.source?.kind === 'bunny' &&
      entry.segmentId === targetSegmentId
    );
    const locatedContext =
      matchedBgEntry && typeof window.tinyBunny.locateHistoryEntry === 'function'
        ? await window.tinyBunny.locateHistoryEntry(matchedBgEntry.id, 2)
        : null;
    const historyQueryLocateMatched = Boolean(
      locatedContext &&
      locatedContext.entry?.id === matchedBgEntry?.id &&
      locatedContext.location?.source?.kind === 'bunny' &&
      locatedContext.location?.segmentId === targetSegmentId
    );
    unsub();
    return {
      replayedCount: replayed.length,
      replayedTypes: replayed.map((e) => e.type),
      replayedBackgroundBunny: hasBackgroundBunnyEvent(),
      resumedCursor: snap.cursor,
      historyMatches: history.length,
      historySegmentMatched,
      historyQueryLocateMatched,
    };
  })()`)) as {
    replayedCount: number;
    replayedTypes: string[];
    replayedBackgroundBunny: boolean;
    resumedCursor: string;
    historyMatches: number;
    historySegmentMatched: boolean;
    historyQueryLocateMatched: boolean;
  };

  await waitForWindowClosed(win2);

  if (phase2.replayedCount === 0 || !phase2.replayedBackgroundBunny) {
    throw new Error(
      `H5 FAILED: Reopened Shell window did not replay Bunny background message.upsert for segment ${preTurnOverSegmentId}.`,
    );
  }
  if (phase2.historyMatches === 0 || !phase2.historySegmentMatched) {
    throw new Error(
      `H5 FAILED: Pure history archive did not capture Bunny background wish for segment ${preTurnOverSegmentId}.`,
    );
  }
  if (!phase2.historyQueryLocateMatched) {
    throw new Error(
      `H5 FAILED (#42): window.tinyBunny.queryHistory / locateHistoryEntry did not resolve segment ${preTurnOverSegmentId}.`,
    );
  }

  // 5. Shut down Core and verify Tray is cleanly destroyed.
  await controller.shutdownCoreOnce();
  const trayAfterShutdown = controller.getTraySummary();
  if (trayAfterShutdown.alive) {
    throw new Error('Tray was not destroyed during graceful shutdown.');
  }

  const report = {
    ok: true,
    networkMode: 'offline',
    corePid: corePidBeforeClose,
    coreStayedAliveAfterClose: statusAfterClose.pid === corePidBeforeClose,
    ownerTokenIsolated: !phase1.leakedToken,
    tray: {
      created: trayBeforeClose.created,
      statusLabel: trayBeforeClose.statusLabel,
      itemLabels: trayBeforeClose.itemLabels,
      aliveAfterWindowClose: trayAfterClose.alive,
      destroyedOnShutdown: !trayAfterShutdown.alive,
    },
    phase1,
    phase2,
    latestCursor: afterCloseSnapshot.cursor,
    untestedChecks,
  };
  console.log(JSON.stringify(report, null, 2));
}

runVerifyEntrypoint({
  prefix: 'h5-shell',
  coreManagerOptions: {
    coreEntryPath: resolveVerifyCoreEntry(),
    runtimeMode: 'offline',
  },
  run: runVerifyH5,
});
