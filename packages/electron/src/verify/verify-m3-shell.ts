import { readFileSync } from 'node:fs';

import {
  buildMiniAppPartition,
  type MessageAppendConfirmRequest,
} from '../miniapp-view-manager.js';
import type { ElectronShellController } from '../shell-runtime.js';
import {
  type MiniAppSampleSpec,
  runVerifyEntrypoint,
  stageMiniAppSamples,
  type UntestedCheck,
  waitForWebContentsLoad,
  waitForWindowClosed,
  waitForWindowLoad,
} from './harness.js';

const M3_SHELL_SAMPLES: readonly MiniAppSampleSpec[] = [
  { pluginId: 'hello-miniapp', relPath: 'examples/hello-miniapp' },
  {
    pluginId: 'timezone-guard',
    relPath: 'plugins/liuchen19960902/timezone-guard',
  },
  { pluginId: 'repo-xray', relPath: 'plugins/yujiachen-y/repo-xray' },
];

const shellConfirmState = {
  nextDecision: true,
  calls: [] as Array<{ appId: string; textLength: number }>,
};

/**
 * Dedicated M3 Electron shell verification entrypoint (`pnpm run verify:m3-shell`):
 * - Stages `hello-miniapp`, `timezone-guard`, and `repo-xray` into an isolated dataDir (never `~/.minimax`).
 * - Verifies `hello-miniapp` isolated WebContentsView first paint, partition isolation, `window.mcode.miniapp`,
 *   `agent.*` returning `not_permitted`, cross-origin navigation blocking, and Shell UI zero-credential isolation.
 * - Verifies `message.append` per-call confirmation boundary (`text_too_large`, `user_cancelled`, confirmed append).
 * - Verifies `timezone-guard` and `repo-xray` popout (`mode: 'window'`) with `surface.window` constraints,
 *   same-frame `update` coalescing, `onDidChangeState`, and return to inline (`mode: 'inline'`) preserving `window.id`.
 */
async function runVerifyM3Shell(
  controller: ElectronShellController,
): Promise<void> {
  const manager = controller.coreManager;
  const viewManager = controller.miniAppViewManager;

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

  const win = controller.createShellWindow({ showOnReady: false });
  await waitForWindowLoad(win);
  controller.animateWindowWidth(win, 'desk');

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
  if (shellConfirmState.calls.length !== 0) {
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
    shellConfirmState.nextDecision = false;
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

    shellConfirmState.nextDecision = true;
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
    const promptCount = Number(shellConfirmState.calls.length);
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

  const untestedChecks: UntestedCheck[] = [
    {
      id: 'remote-marketplace-install-and-external-network',
      area: 'network',
      reason:
        'M3 shell verification stages local pinned MiniApp fixtures offline; remote marketplace downloads and external network fetches are not exercised.',
    },
    {
      id: 'native-os-confirmation-dialog-ui',
      area: 'host-authorization',
      reason:
        'Per-call message.append confirmation boundary is verified via verify-build-only programmatic confirmation hook (native OS modal dialog is bypassed for headless determinism).',
    },
  ];

  console.log(
    JSON.stringify(
      {
        ok: true,
        networkMode: 'offline',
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
          confirmationPromptsCount: shellConfirmState.calls.length,
        },
        popoutApps: popoutResults,
        untestedChecks,
      },
      null,
      2,
    ),
  );
}

runVerifyEntrypoint({
  prefix: 'm3-shell',
  beforeCoreStart: (coreManager) => {
    stageMiniAppSamples(coreManager.dataDir, M3_SHELL_SAMPLES, 'M3 shell');
  },
  miniAppViewOptions: {
    showPopoutWindows: false,
    confirmMessageAppend: async (req: MessageAppendConfirmRequest) => {
      shellConfirmState.calls.push({
        appId: req.appId,
        textLength: req.text.length,
      });
      return shellConfirmState.nextDecision;
    },
  },
  run: runVerifyM3Shell,
});
