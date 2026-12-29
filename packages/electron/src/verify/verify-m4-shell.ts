import type { MessageAppendConfirmRequest } from '../miniapp-view-manager.js';
import type { ElectronShellController } from '../shell-runtime.js';
import {
  type MiniAppSampleSpec,
  resolveVerifyCoreEntry,
  runVerifyEntrypoint,
  stageMiniAppSamples,
  type UntestedCheck,
  waitForWebContentsLoad,
  waitForWindowClosed,
  waitForWindowLoad,
} from './harness.js';

const M4_SHELL_SAMPLES: readonly MiniAppSampleSpec[] = [
  { pluginId: 'hello-miniapp', relPath: 'examples/hello-miniapp' },
  { pluginId: 'cq-viewer', relPath: 'plugins/hanzijie/cq-viewer' },
  { pluginId: 'momo-collab', relPath: 'plugins/amszuidas/momo-collab' },
];

const shellConfirmState = {
  nextDecision: true,
  calls: [] as Array<{ appId: string; textLength: number }>,
};

/**
 * Dedicated M4 Electron shell verification entrypoint (`pnpm run verify:m4-shell`):
 * - Explicitly opts into the offline test executor strictly via the verify-build-only
 *   `coreManagerOptions.childEnvOverrides` channel (unreachable in production `dist/electron/main.js`).
 * - Stages `cq-viewer` (`session.run` + `session.read`), `momo-collab` (`session.run` only),
 *   and `hello-miniapp` (no `agentAccess`) into an isolated temporary dataDir.
 * - Verifies concurrent `openMiniApp` safety, `cq-viewer` 3.1.4 `agent.session()` & `agent.sessions()`,
 *   out-of-chat and missing-scope rejections, page `agent.models/agents/create/run/open/cancel`,
 *   page reload auto-cancellation releasing the session slot, and H5 close/reopen draft restoration.
 */
async function runVerifyM4Shell(
  controller: ElectronShellController,
): Promise<void> {
  const manager = controller.coreManager;
  const viewManager = controller.miniAppViewManager;

  const win1 = controller.createShellWindow({ showOnReady: false });
  await waitForWindowLoad(win1);
  controller.animateWindowWidth(win1, 'desk');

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

  shellConfirmState.nextDecision = true;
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

  const win2 = controller.createShellWindow({ showOnReady: false });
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

  const untestedChecks: UntestedCheck[] = [
    {
      id: 'live-network-miniapp-agent-llm-turn',
      area: 'network',
      reason:
        'M4 shell verification runs MiniApp Agent turns against the verify-only offline test executor; live network LLM calls are not exercised.',
    },
    {
      id: 'native-os-confirmation-dialog-ui',
      area: 'host-authorization',
      reason:
        'Draft append confirmation uses verify-build-only programmatic confirmation hook for headless determinism.',
    },
  ];

  console.log(
    JSON.stringify(
      {
        ok: true,
        networkMode: 'offline',
        executorMode: 'offline-test-executor',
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
        untestedChecks,
      },
      null,
      2,
    ),
  );
}

runVerifyEntrypoint({
  prefix: 'm4-shell',
  coreManagerOptions: {
    coreEntryPath: resolveVerifyCoreEntry(),
    childEnvOverrides: {
      TINY_BUNNY_OFFLINE_TEST_EXECUTOR: '1',
    },
  },
  beforeCoreStart: (coreManager) => {
    stageMiniAppSamples(coreManager.dataDir, M4_SHELL_SAMPLES, 'M4 shell');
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
  run: runVerifyM4Shell,
});
