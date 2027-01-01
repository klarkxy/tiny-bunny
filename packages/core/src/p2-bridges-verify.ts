import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { CoreHookEditMeta } from '@tiny-bunny/core-contract';
import type {
  CliCronDefinition,
  CliCronPage,
  CliCronRun,
  CliHookList,
  CliMcpProbeResult,
  CliMemoryProfile,
  CliMemoryState,
  CliMemoryTopic,
  CliMemoryTopicDetail,
  CliSandboxStatus,
  CliSandboxViolation,
  CliSessionDiff,
  CliTurnDiff,
  CliTurnDiffMutationResult,
} from '@tiny-bunny/shared-contract';
import type { TinyBunnyRuntimeHost } from './runtime-host.js';
import {
  type RunningCoreServer,
  startCoreServer,
} from './server/http-server.js';
import {
  authHeaders,
  parseVerifyArgs,
  rawHttpRequest,
  resolveVerifyWorkspace,
  type VerifyCliOptions,
} from './verify-shared/primitives.js';

const VERIFY_HTTP_DEFAULTS = {
  defaultHostHeader: true,
  defaultBodyContentType: 'application/json; charset=utf-8',
} as const;

const VERIFY_AUTH_OPTIONS = {
  includeContentType: false,
} as const;

async function runP2BridgesVerify(cliOptions: VerifyCliOptions): Promise<void> {
  const {
    runRoot,
    subdirs: { dataDir, workspaceDir, projectDir },
  } = resolveVerifyWorkspace({
    prefix: 'p2-bridges',
    explicitDir: cliOptions.dataDir,
    baseMode: 'isolated-timestamp',
    subdirs: {
      dataDir: 'data',
      workspaceDir: 'workspace',
      projectDir: 'authorized-project',
    },
  });
  const homeMinimaxDir = path.join(os.homedir(), '.minimax');
  const homeMinimaxBefore = existsSync(homeMinimaxDir)
    ? statSync(homeMinimaxDir).mtimeMs
    : null;

  const checks: string[] = [];
  const pass = (label: string) => {
    checks.push(label);
    console.log(`[PASS] ${label}`);
  };

  let server1: RunningCoreServer | undefined;
  let server2: RunningCoreServer | undefined;

  try {
    server1 = await startCoreServer({
      dataDir,
      defaultWorkspaceDir: workspaceDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });

    const liveHost = await (
      server1.engine as unknown as {
        ensureLiveRuntime(): Promise<TinyBunnyRuntimeHost | undefined>;
      }
    ).ensureLiveRuntime();
    assert.ok(liveHost, 'Live runtime host must boot for P2-E verification');
    assert.ok(
      liveHost.host.desktopBridges,
      'U6 desktopBridges must be exposed on live runtime host',
    );
    assert.ok(
      liveHost.host.desktopBridges.cron,
      'U6 desktopBridges.cron must be present',
    );
    assert.ok(
      liveHost.host.desktopBridges.hookConfig,
      'U6 desktopBridges.hookConfig must be present',
    );
    assert.ok(
      liveHost.host.desktopBridges.mcpLive,
      'U6 desktopBridges.mcpLive must be present',
    );
    assert.ok(
      liveHost.host.desktopBridges.diff,
      'U6 desktopBridges.diff must be present',
    );
    assert.ok(
      liveHost.host.desktopBridges.sandbox,
      'U6 desktopBridges.sandbox must be present',
    );

    // -------------------------------------------------------------------------
    // 0. Non-Stub Real-Runtime Bridge Contract Verification (zero method overrides)
    // -------------------------------------------------------------------------
    const realSessionDiffRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/diff/conversations/bunny',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(realSessionDiffRes.status, 200, realSessionDiffRes.body);
    const realSessionDiff = realSessionDiffRes.json<CliSessionDiff>();
    assert.ok(
      Array.isArray(realSessionDiff.files),
      'Real diff.getSessionDiff must return files array',
    );
    assert.equal(typeof realSessionDiff.truncated, 'boolean');

    const realTurnDiffMissingRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/diff/conversations/bunny/turn',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ changeSetId: 'cs-real-runtime-nonexistent' }),
    });
    assert.ok(
      realTurnDiffMissingRes.status === 200 ||
        realTurnDiffMissingRes.status === 404,
      `Real diff.getTurnDiff contract must respond cleanly (200 or 404), got ${realTurnDiffMissingRes.status}: ${realTurnDiffMissingRes.body}`,
    );
    assert.ok(
      !realTurnDiffMissingRes.body.includes(dataDir) &&
        !realTurnDiffMissingRes.body.includes(workspaceDir),
      'Real diff.getTurnDiff response must not leak host paths',
    );

    const realSandboxGetRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/security/sandbox',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(realSandboxGetRes.status, 200, realSandboxGetRes.body);
    const realSandboxInitial = realSandboxGetRes.json<CliSandboxStatus>();
    assert.ok(
      [
        'disabled',
        'pending',
        'enforced',
        'unavailable',
        'unsupported',
      ].includes(realSandboxInitial.state),
      `Unexpected real sandbox state: ${realSandboxInitial.state}`,
    );

    const realViolationsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/sandbox/violations',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(realViolationsRes.status, 200, realViolationsRes.body);
    assert.ok(Array.isArray(realViolationsRes.json<CliSandboxViolation[]>()));
    pass(
      'Non-stub real-runtime diff & sandbox bridge contracts verified without runtime overrides',
    );

    // -------------------------------------------------------------------------
    // 1. Cron V2: CRUD, hidden session rejection, idempotent trigger, status honesty & restart readback
    // -------------------------------------------------------------------------
    const badTargetRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/cron/definitions',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        name: 'Forbidden MiniApp Target',
        prompt: 'Should fail',
        schedule: { kind: 'once', runAtMs: Date.now() + 3_600_000 },
        sessionTarget: { mode: 'sessionId', sessionId: 'miniapp:secret-app' },
      }),
    });
    assert.equal(
      badTargetRes.status,
      403,
      'Cron targeting miniapp hidden session must be rejected with 403',
    );

    const createCronRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/cron/definitions',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        name: 'Morning Digest',
        prompt: 'Summarize today tasks',
        schedule: {
          kind: 'recurring',
          expression: '0 9 * * *',
          timezone: 'Asia/Shanghai',
          maxRuns: 10,
        },
        sessionTarget: { mode: 'new' },
        enabled: true,
      }),
    });
    assert.equal(createCronRes.status, 200, createCronRes.body);
    const createdCron = createCronRes.json<CliCronDefinition>();
    assert.equal(createdCron.name, 'Morning Digest');
    assert.equal(createdCron.enabled, true);
    assert.equal(createdCron.schedule.kind, 'recurring');

    const listCronRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/cron/definitions?limit=10',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(listCronRes.status, 200);
    const cronPage = listCronRes.json<CliCronPage<CliCronDefinition>>();
    assert.ok(cronPage.items.some((c) => c.cronId === createdCron.cronId));

    const patchCronRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PATCH',
      path: `/v1/cli/bridges/cron/definitions/${encodeURIComponent(createdCron.cronId)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        name: 'Morning Digest Updated',
        sessionTarget: { mode: 'sessionId', sessionId: 'bunny' },
      }),
    });
    assert.equal(patchCronRes.status, 200, patchCronRes.body);
    const patchedCron = patchCronRes.json<CliCronDefinition>();
    assert.equal(patchedCron.name, 'Morning Digest Updated');
    assert.deepEqual(patchedCron.sessionTarget, {
      mode: 'sessionId',
      sessionId: 'bunny',
    });

    const disableCronRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/bridges/cron/definitions/${encodeURIComponent(createdCron.cronId)}/enabled`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableCronRes.status, 200);
    assert.equal(disableCronRes.json<CliCronDefinition>().enabled, false);

    // Trigger manual run with stable requestId twice -> must converge idempotently!
    const origTrigger = liveHost.host.desktopBridges.cron.triggerManualRun.bind(
      liveHost.host.desktopBridges.cron,
    );
    let triggerCallCount = 0;
    const bunnyRoot = await liveHost.cliService.getBunnyRoot();
    liveHost.host.desktopBridges.cron.triggerManualRun = (async (cid, ctx) => {
      triggerCallCount += 1;
      return {
        runId: `run-idemp-${ctx?.requestId ?? 'none'}`,
        cronId: cid,
        triggerSource: 'manual',
        sessionId: bunnyRoot.mainSessionId,
        status: 'delivered',
        createdAtMs: Date.now(),
        deliveredAtMs: Date.now(),
      };
    }) as typeof liveHost.host.desktopBridges.cron.triggerManualRun;

    const trig1 = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: `/v1/cli/bridges/cron/definitions/${encodeURIComponent(createdCron.cronId)}/run`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ requestId: 'req-fixed-1' }),
    });
    const trig2 = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: `/v1/cli/bridges/cron/definitions/${encodeURIComponent(createdCron.cronId)}/run`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ requestId: 'req-fixed-1' }),
    });
    assert.equal(trig1.status, 200, trig1.body);
    assert.equal(trig2.status, 200, trig2.body);
    const run1 = trig1.json<CliCronRun>();
    const run2 = trig2.json<CliCronRun>();
    assert.equal(
      run1.runId,
      run2.runId,
      'Reusing requestId must converge to the same manual run',
    );
    assert.equal(
      triggerCallCount,
      1,
      'Duplicate requestId must be deduplicated',
    );
    assert.equal(
      run1.status,
      'delivered',
      'Delivered status must stay delivered (never completed)',
    );
    assert.equal(
      run1.sessionId,
      'bunny',
      'Cron run sessionId must be mapped to opaque public handle',
    );
    liveHost.host.desktopBridges.cron.triggerManualRun = origTrigger;

    const runsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: `/v1/cli/bridges/cron/definitions/${encodeURIComponent(createdCron.cronId)}/runs?limit=5`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(runsRes.status, 200);
    assert.ok(Array.isArray(runsRes.json<CliCronPage<CliCronRun>>().items));

    // Create a second disposable cron and delete it
    const tempCron = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/bridges/cron/definitions',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          name: 'Disposable Once',
          prompt: 'One shot',
          schedule: { kind: 'once', runAtMs: Date.now() + 7_200_000 },
          sessionTarget: { mode: 'new' },
          enabled: false,
        }),
      })
    ).json<CliCronDefinition>();
    const delCronRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'DELETE',
      path: `/v1/cli/bridges/cron/definitions/${encodeURIComponent(tempCron.cronId)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(delCronRes.status, 204);
    pass(
      'Cron V2 CRUD, hidden-session 403 guard, idempotent manual trigger & runs pagination verified',
    );

    // -------------------------------------------------------------------------
    // 2. Hooks Management: user/project authorization, revision 409, zero command/path leak
    // -------------------------------------------------------------------------
    const badUserHookRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/hooks?scope=user&folderId=f-any',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(
      badUserHookRes.status,
      400,
      'User scope hooks must reject folderId',
    );

    const unauthProjHookRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/hooks?scope=project&folderId=not-granted',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.ok(
      unauthProjHookRes.status === 403 || unauthProjHookRes.status === 404,
      'Project scope hooks must reject unauthorized folderId',
    );

    // Regression (#3): Read-only project folder allows listHooks (200) but MUST reject writes with 403 FOLDER_READ_ONLY
    const grantReadOnlyRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/folders/grants',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        folder: {
          id: 'proj-hooks',
          name: 'authorized-project',
          kind: 'folder',
        },
        path: projectDir,
        access: 'read',
      }),
    });
    assert.equal(grantReadOnlyRes.status, 200, grantReadOnlyRes.body);

    const readOnlyListHooksRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/hooks?scope=project&folderId=proj-hooks',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(
      readOnlyListHooksRes.status,
      200,
      'Read-only project folder may still list hooks',
    );
    const readOnlyList = readOnlyListHooksRes.json<CliHookList>();

    const readOnlyCreateRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/hooks',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: readOnlyList.revision,
        definition: {
          name: 'Blocked On ReadOnly',
          event: 'PostToolUse',
          command: 'echo blocked',
          timeoutSeconds: 5,
        },
      }),
    });
    assert.equal(
      readOnlyCreateRes.status,
      403,
      'Creating hook in read-only folder must fail with 403',
    );
    assert.ok(readOnlyCreateRes.body.includes('FOLDER_READ_ONLY'));

    const readOnlyScopeToggleRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/bridges/hooks/scope/enabled',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: readOnlyList.revision,
        enabled: false,
      }),
    });
    assert.equal(
      readOnlyScopeToggleRes.status,
      403,
      'Toggling hook scope in read-only folder must fail with 403',
    );
    assert.ok(readOnlyScopeToggleRes.body.includes('FOLDER_READ_ONLY'));

    // Upgrade project folder to read-write
    const grantRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/folders/grants',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        folder: {
          id: 'proj-hooks',
          name: 'authorized-project',
          kind: 'folder',
        },
        path: projectDir,
        access: 'read-write',
      }),
    });
    assert.equal(grantRes.status, 200, grantRes.body);

    const editMetaCreateRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/hooks/edit-meta?scope=project&folderId=proj-hooks',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(editMetaCreateRes.status, 200, editMetaCreateRes.body);
    assert.ok(
      !editMetaCreateRes.body.includes(projectDir),
      'edit-meta must never leak configPath/projectDir',
    );
    const createMeta = editMetaCreateRes.json<CoreHookEditMeta>();
    assert.ok(
      typeof createMeta.grantGeneration === 'number' &&
        Number.isInteger(createMeta.grantGeneration) &&
        createMeta.grantGeneration >= 1,
      'Project hook edit-meta must expose Core-persisted positive integer grantGeneration',
    );
    const initialGrantGen = createMeta.grantGeneration;

    // Validation: invalid expectedGrantGeneration & user-scope expectedGrantGeneration rejected with 400
    const badGenZeroRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/hooks',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: createMeta.revision,
        expectedGrantGeneration: 0,
        definition: { event: 'PostToolUse', command: 'echo invalid-gen' },
      }),
    });
    assert.equal(
      badGenZeroRes.status,
      400,
      'Non-positive expectedGrantGeneration must return 400',
    );

    const badUserGenRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/hooks',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'user',
        expectedRevision: 'any',
        expectedGrantGeneration: 1,
        definition: { event: 'PostToolUse', command: 'echo user-gen-invalid' },
      }),
    });
    assert.equal(
      badUserGenRes.status,
      400,
      'User-scope hook mutation must reject expectedGrantGeneration',
    );

    const createHookRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/hooks',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: createMeta.revision,
        expectedGrantGeneration: initialGrantGen,
        definition: {
          name: 'Lint Check',
          event: 'PostToolUse',
          matcher: 'Edit',
          command: 'echo secret-cmd-never-in-public-list',
          timeoutSeconds: 5,
        },
      }),
    });
    assert.equal(createHookRes.status, 200, createHookRes.body);
    assert.ok(
      !createHookRes.body.includes('secret-cmd-never-in-public-list') &&
        !createHookRes.body.includes(projectDir) &&
        !createHookRes.body.includes('configPath'),
      'Public CliHookList must NEVER leak command, commandWindows, or configPath',
    );
    const createdHookList = createHookRes.json<
      CliHookList & { hookId: string }
    >();
    assert.equal(createdHookList.hooks.length, 1);
    assert.equal(createdHookList.hooks[0]?.name, 'Lint Check');

    // Cross-instance grant-generation enforcement: another Electron instance revokes & re-grants the same folderId
    await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ kind: 'revoke-folder', folderId: 'proj-hooks' }),
    });
    const regrantRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/folders/grants',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        folder: {
          id: 'proj-hooks',
          name: 'authorized-project',
          kind: 'folder',
        },
        path: projectDir,
        access: 'read-write',
      }),
    });
    assert.equal(regrantRes.status, 200, regrantRes.body);

    const afterRegrantMeta = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/bridges/hooks/edit-meta?scope=project&folderId=proj-hooks',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CoreHookEditMeta>();
    assert.ok(
      typeof afterRegrantMeta.grantGeneration === 'number' &&
        afterRegrantMeta.grantGeneration > initialGrantGen,
      'Revoke + re-grant must strictly advance Core-persisted grantGeneration',
    );

    // Every hook write endpoint MUST reject the stale grantGeneration with 409 FOLDER_GRANT_STALE
    const staleCreateGenRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/hooks',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: afterRegrantMeta.revision,
        expectedGrantGeneration: initialGrantGen,
        definition: { event: 'PostToolUse', command: 'echo stale-create' },
      }),
    });
    assert.equal(staleCreateGenRes.status, 409, staleCreateGenRes.body);
    assert.ok(staleCreateGenRes.body.includes('FOLDER_GRANT_STALE'));

    const staleUpdateGenRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/bridges/hooks/${encodeURIComponent(createdHookList.hookId)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: afterRegrantMeta.revision,
        expectedGrantGeneration: initialGrantGen,
        definition: { event: 'PostToolUse', command: 'echo stale-update' },
      }),
    });
    assert.equal(staleUpdateGenRes.status, 409, staleUpdateGenRes.body);
    assert.ok(staleUpdateGenRes.body.includes('FOLDER_GRANT_STALE'));

    const staleToggleGenRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/bridges/hooks/${encodeURIComponent(createdHookList.hookId)}/enabled`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: afterRegrantMeta.revision,
        expectedGrantGeneration: initialGrantGen,
        enabled: false,
      }),
    });
    assert.equal(staleToggleGenRes.status, 409, staleToggleGenRes.body);
    assert.ok(staleToggleGenRes.body.includes('FOLDER_GRANT_STALE'));

    const staleScopeGenRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/bridges/hooks/scope/enabled',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: afterRegrantMeta.revision,
        expectedGrantGeneration: initialGrantGen,
        enabled: false,
      }),
    });
    assert.equal(staleScopeGenRes.status, 409, staleScopeGenRes.body);
    assert.ok(staleScopeGenRes.body.includes('FOLDER_GRANT_STALE'));

    const staleDeleteGenRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'DELETE',
      path: `/v1/cli/bridges/hooks/${encodeURIComponent(createdHookList.hookId)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: afterRegrantMeta.revision,
        expectedGrantGeneration: initialGrantGen,
      }),
    });
    assert.equal(staleDeleteGenRes.status, 409, staleDeleteGenRes.body);
    assert.ok(staleDeleteGenRes.body.includes('FOLDER_GRANT_STALE'));

    // Main-only edit-meta for existing hook carries command for Main window (still no configPath)
    const editMetaUpdateRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: `/v1/cli/bridges/hooks/edit-meta?scope=project&folderId=proj-hooks&hookId=${encodeURIComponent(createdHookList.hookId)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(editMetaUpdateRes.status, 200);
    const editMetaUpdate = editMetaUpdateRes.json<CoreHookEditMeta>();
    assert.equal(
      editMetaUpdate.definition?.command,
      'echo secret-cmd-never-in-public-list',
    );
    assert.ok(!editMetaUpdateRes.body.includes(projectDir));

    // Stale expectedRevision MUST return 409 CONFLICT
    const staleHookRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/bridges/hooks/${encodeURIComponent(createdHookList.hookId)}/enabled`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: 'stale-rev-000',
        enabled: false,
      }),
    });
    assert.equal(
      staleHookRes.status,
      409,
      'Stale hook expectedRevision must fail with 409',
    );

    // Toggle hook & scope with current revision
    const toggleHookRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/bridges/hooks/${encodeURIComponent(createdHookList.hookId)}/enabled`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: createdHookList.revision,
        enabled: false,
      }),
    });
    assert.equal(toggleHookRes.status, 200, toggleHookRes.body);
    const afterToggle = toggleHookRes.json<CliHookList>();
    assert.equal(afterToggle.hooks[0]?.enabled, false);

    const toggleScopeRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/bridges/hooks/scope/enabled',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: afterToggle.revision,
        enabled: false,
      }),
    });
    assert.equal(toggleScopeRes.status, 200, toggleScopeRes.body);
    const afterScopeToggle = toggleScopeRes.json<CliHookList>();
    assert.equal(afterScopeToggle.enabled, false);

    const delHookRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'DELETE',
      path: `/v1/cli/bridges/hooks/${encodeURIComponent(createdHookList.hookId)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: afterScopeToggle.revision,
      }),
    });
    assert.equal(delHookRes.status, 200, delHookRes.body);
    assert.equal(delHookRes.json<CliHookList>().hooks.length, 0);

    // Revoke folder grant -> project hooks must immediately be rejected
    await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ kind: 'revoke-folder', folderId: 'proj-hooks' }),
    });
    const afterRevokeHookRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/hooks?scope=project&folderId=proj-hooks',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.ok(
      afterRevokeHookRes.status === 403 || afterRevokeHookRes.status === 404,
      'Revoked project folder must block Hooks access',
    );
    pass(
      'Hooks Management (user/project grants, 409 revision conflict, revoke block & zero secret/path leak) verified',
    );

    // -------------------------------------------------------------------------
    // 3. Real Live MCP Probe (testConfiguredServer gate; NEVER fake connected from listToolsLive fallback)
    // -------------------------------------------------------------------------
    const createMcpRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        name: 'probe-live-demo',
        transport: 'stdio',
        command: 'node',
        args: ['-e', 'process.exit(0)'],
      }),
    });
    assert.equal(createMcpRes.status, 200, createMcpRes.body);

    // Non-stub real-runtime MCP live probe (zero overrides on mcpLive)
    const realMcpProbeRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers/probe-live-demo/probe',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(realMcpProbeRes.status, 200, realMcpProbeRes.body);
    assert.equal(
      realMcpProbeRes.json<CliMcpProbeResult>().state,
      'unavailable',
      'Real un-mocked mcpLive probe with live pool disabled must honestly report unavailable',
    );

    const mcpLive = liveHost.host.desktopBridges.mcpLive;
    const origTestConfigured = mcpLive.testConfiguredServer;
    const origListToolsLive = mcpLive.listToolsLive;

    // 3a. Pool disabled (default enableLiveMcp: false) -> even if listToolsLive returns static tools, MUST report unavailable!
    let listToolsLiveCalledOnUnavailable = false;
    (mcpLive as { listToolsLive: typeof mcpLive.listToolsLive }).listToolsLive =
      async () => {
        listToolsLiveCalledOnUnavailable = true;
        return [
          {
            name: 'stale_cached_tool',
            description: 'Should never be trusted when test fails',
          },
        ] as never;
      };
    const probePoolOff = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/probe-live-demo/probe',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliMcpProbeResult>();
    assert.equal(
      probePoolOff.state,
      'unavailable',
      'Disabled live pool must never report connected',
    );
    assert.equal(
      listToolsLiveCalledOnUnavailable,
      false,
      'listToolsLive must NOT be called when testConfiguredServer fails',
    );

    // 3b. Real connection test failure -> must return failed, never connected
    (
      mcpLive as { testConfiguredServer: typeof mcpLive.testConfiguredServer }
    ).testConfiguredServer = async () => ({
      success: false,
      errorCode: 'MCP_CONNECTION_FAILED',
      errorMessage: 'Connection refused',
    });
    const probeFailed = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/probe-live-demo/probe',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliMcpProbeResult>();
    assert.equal(probeFailed.state, 'failed');

    // 3c. Regression (#18): connection test succeeds but listToolsLive throws -> MUST return failed, NOT connected+[]
    (
      mcpLive as { testConfiguredServer: typeof mcpLive.testConfiguredServer }
    ).testConfiguredServer = async () => ({ success: true, toolCount: 2 });
    (mcpLive as { listToolsLive: typeof mcpLive.listToolsLive }).listToolsLive =
      async () => {
        throw new Error('tool enumeration timeout');
      };
    const probeListFailed = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/probe-live-demo/probe',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliMcpProbeResult>();
    assert.equal(
      probeListFailed.state,
      'failed',
      'listToolsLive exception must fail probe instead of returning connected with empty toolNames',
    );

    // 3d. Real connection test succeeds -> enumerates live tools and returns connected
    (mcpLive as { listToolsLive: typeof mcpLive.listToolsLive }).listToolsLive =
      async () =>
        [
          { name: 'search_docs', description: 'Search' },
          { name: 'fetch_item', description: 'Fetch' },
        ] as never;
    const probeConnected = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/probe-live-demo/probe',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliMcpProbeResult>();
    assert.deepEqual(probeConnected, {
      state: 'connected',
      toolNames: ['search_docs', 'fetch_item'],
    });

    (
      mcpLive as { testConfiguredServer: typeof mcpLive.testConfiguredServer }
    ).testConfiguredServer = origTestConfigured;
    (mcpLive as { listToolsLive: typeof mcpLive.listToolsLive }).listToolsLive =
      origListToolsLive;
    pass(
      'Real live MCP probe via desktopBridges.mcpLive (no static fallback spoofing) verified',
    );

    // -------------------------------------------------------------------------
    // 4. Session & Turn Diff: ownership guard, path confinement, redaction, truncation, revert/reapply
    // -------------------------------------------------------------------------
    const hiddenDiffRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/diff/conversations/miniapp:private-app',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(
      hiddenDiffRes.status,
      403,
      'Hidden MiniApp diff access must be rejected with 403',
    );

    const diffBridge = liveHost.host.desktopBridges.diff;
    const origGetSessionDiff = diffBridge.getSessionDiff;
    const origGetTurnDiff = diffBridge.getTurnDiff;
    const origRevertTurnDiff = diffBridge.revertTurnDiff;
    const origReapplyTurnDiff = diffBridge.reapplyTurnDiff;

    const bunnySessionInfo = await liveHost.cliService.getSession({
      id: bunnyRoot.mainSessionId,
    });
    const bunnyWorkspaceDir =
      bunnySessionInfo.session?.workspaceDir || workspaceDir;
    const jsonEscapedWorkspaceDir = bunnyWorkspaceDir.replaceAll('\\', '\\\\');
    const hugeDiffChunk = `+${'x'.repeat(40_000)}\n`;
    const over128KeyName = `${'LONG_NS_'.repeat(20)}API_KEY`;
    const crossWindowQuotedSecret = `+const apiKey = "cross-window-secret-prefix-${'Z'.repeat(80_000)}";`;
    const doubleStringifiedSecret = `+const nestedEscaped = ${JSON.stringify(JSON.stringify({ apiKey: 'left"right-private' }))};`;
    const doubleStringifiedTrailingBs = `+const trailingBsCfg = ${JSON.stringify(JSON.stringify({ apiKey: `fixture-bs-tail${String.fromCharCode(92)}`, enabled: true }))};`;
    (
      diffBridge as { getSessionDiff: typeof diffBridge.getSessionDiff }
    ).getSessionDiff = async () => ({
      diffs: [
        {
          file: path.join(bunnyWorkspaceDir, 'src', 'app.ts'),
          additions: 5,
          deletions: 1,
          status: 'modified',
          diff: [
            '+const token = "Bearer super-secret-token-123456";',
            `+  "accessToken": "example-token-value",`,
            `+  "API_TOKEN": "example-config-value",`,
            `+const config = '{"apiKey":"nested-json-secret-value"}';`,
            `+const endpoint = "https://api.example.com/v1?access_token=nested-url-secret&ok=1";`,
            // R5 CRITICAL #1: quoted URL containing `>` must redact past `>` up to `&`, while unquoted `<...>` preserves `>`
            `+const quotedGtUrl = "https://example.test/?access_token=fixture>private-tail&ok=2";`,
            `+const angleUrl = <https://example.test/?access_token=angle-secret-val>;`,
            `+const ${over128KeyName} = "over-128-key-secret-value";`,
            // R4 CRITICAL regressions: unquoted punctuation, double-serialized escaped quotes,
            // unclosed escaped quote before newline, and trailing backslash before next line secret
            `+apiKey=alpha&bravo-unquoted`,
            `+apiKey=)leading-paren-secret`,
            doubleStringifiedSecret,
            // R5 WARNING #5: serialized credential ending with literal `\` must NOT swallow sibling `enabled` field
            doubleStringifiedTrailingBs,
            // R5 WARNING #6: compact parenthesized call must preserve `,timeout=30)`
            `+configure(apiKey=compact-arg-secret,timeout=30)`,
            `+apiKey=\\"unclosed-escaped-secret`,
            `+enabled=true`,
            // R5 CRITICAL #2: explicit backslash line continuation must redact continued secret lines
            `+const continuedApiKey = "fixture-cont-left\\`,
            `+fixture-cont-right";`,
            `+// token = "example\\`,
            `+const apiKey = "next-line-private-value";`,
            `+  "root": "${jsonEscapedWorkspaceDir}",`,
            `+const rawRoot = "${bunnyWorkspaceDir}";`,
            hugeDiffChunk,
          ].join('\n'),
        },
        {
          // Regression (R3 f6d8f1ad79b7): quoted secret crossing pre-scan truncation window must NOT leak prefix
          file: path.join(bunnyWorkspaceDir, 'src', 'truncated-secret.ts'),
          additions: 1,
          deletions: 0,
          status: 'added',
          diff: crossWindowQuotedSecret,
        },
        {
          // Regression (#9): legitimate file starting with `..` inside workspace MUST be preserved!
          file: path.join(bunnyWorkspaceDir, '..notes.txt'),
          additions: 1,
          deletions: 0,
          status: 'added',
          patch: {
            oldFileName: '..notes.txt',
            newFileName: '..notes.txt',
            hunks: [
              {
                oldStart: 0,
                oldLines: 0,
                newStart: 1,
                newLines: 1,
                lines: ['+  "refreshToken": "structured-secret-val"'],
              },
            ],
          },
        },
        {
          file: '../../outside-escape.txt',
          additions: 1,
          deletions: 0,
          status: 'modified',
          diff: '+should-be-dropped',
        },
        {
          file: '/etc/passwd',
          additions: 1,
          deletions: 0,
          status: 'modified',
          diff: '+should-be-dropped',
        },
      ],
    });

    const sessionDiffRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/diff/conversations/bunny',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(sessionDiffRes.status, 200, sessionDiffRes.body);
    const sessionDiff = sessionDiffRes.json<CliSessionDiff>();
    assert.equal(
      sessionDiff.truncated,
      true,
      'Filtered unsafe paths + oversized patch must set truncated=true',
    );
    assert.equal(
      sessionDiff.files.length,
      3,
      'Traversal & out-of-workspace files must be dropped while preserving ..notes.txt',
    );
    assert.equal(sessionDiff.files[0]?.relativePath, 'src/app.ts');
    assert.equal(sessionDiff.files[0]?.truncated, true);
    assert.equal(sessionDiff.files[1]?.relativePath, 'src/truncated-secret.ts');
    assert.equal(sessionDiff.files[2]?.relativePath, '..notes.txt');
    assert.ok(
      !sessionDiffRes.body.includes('super-secret-token-123456') &&
        !sessionDiffRes.body.includes('example-token-value') &&
        !sessionDiffRes.body.includes('example-config-value') &&
        !sessionDiffRes.body.includes('nested-json-secret-value') &&
        !sessionDiffRes.body.includes('nested-url-secret') &&
        !sessionDiffRes.body.includes('private-tail') &&
        !sessionDiffRes.body.includes('angle-secret-val') &&
        !sessionDiffRes.body.includes('fixture-bs-tail') &&
        !sessionDiffRes.body.includes('compact-arg-secret') &&
        !sessionDiffRes.body.includes('fixture-cont-left') &&
        !sessionDiffRes.body.includes('fixture-cont-right') &&
        !sessionDiffRes.body.includes('over-128-key-secret-value') &&
        !sessionDiffRes.body.includes('cross-window-secret-prefix') &&
        !sessionDiffRes.body.includes('bravo-unquoted') &&
        !sessionDiffRes.body.includes('leading-paren-secret') &&
        !sessionDiffRes.body.includes('right-private') &&
        !sessionDiffRes.body.includes('unclosed-escaped-secret') &&
        !sessionDiffRes.body.includes('next-line-private-value') &&
        !sessionDiffRes.body.includes('structured-secret-val') &&
        !sessionDiffRes.body.includes(bunnyWorkspaceDir) &&
        !sessionDiffRes.body.includes(jsonEscapedWorkspaceDir) &&
        !sessionDiffRes.body.includes('outside-escape.txt'),
      'Diff response must redact nested/long-key/cross-window/escaped/multiline/quoted-gt-url/unquoted-punct secrets, JSON-escaped host paths, and drop external files',
    );
    assert.ok(
      sessionDiff.files[0]?.patch?.includes('&ok=1') &&
        sessionDiff.files[0]?.patch?.includes('&ok=2') &&
        sessionDiff.files[0]?.patch?.includes('access_token=[REDACTED]>') &&
        sessionDiff.files[0]?.patch?.includes('\\"enabled\\":true') &&
        sessionDiff.files[0]?.patch?.includes(
          'configure(apiKey=[REDACTED],timeout=30)',
        ) &&
        sessionDiff.files[0]?.patch?.includes('+enabled=true'),
      'URL sibling query params, trailing-backslash serialized sibling fields, compact call args & subsequent lines must remain intact',
    );

    // Regression (R4 900f0a65bf5e + R5 #3/#4/#7/#8):
    // - Windows UNC repeated-separator file & patch body redaction (#7)
    // - POSIX repeated-slash file `//srv//team/src/app.ts` preserved in `/srv/team` workspace (#3)
    // - 5,000 query params linear scan (#4) & 3KiB workspace x 8 large pre-truncated files (#8)
    const origGetSession = liveHost.cliService.getSession.bind(
      liveHost.cliService,
    );
    const origSessionDiffMock = diffBridge.getSessionDiff;
    let mockWsDir = '\\\\nas\\share\\project';
    try {
      (
        liveHost.cliService as {
          getSession: typeof liveHost.cliService.getSession;
        }
      ).getSession = async (params) => {
        const res = await origGetSession(params);
        if (params.id === bunnyRoot.mainSessionId && res.session) {
          return {
            ...res,
            session: {
              ...res.session,
              workspaceDir: mockWsDir,
            },
          };
        }
        return res;
      };
      (
        diffBridge as { getSessionDiff: typeof diffBridge.getSessionDiff }
      ).getSessionDiff = async () => ({
        diffs: [
          {
            file: '//nas//share/project/src/app.ts',
            additions: 1,
            deletions: 0,
            status: 'modified',
            diff: '+// Workspace: //nas//share/project\n+export const uncOk = true;',
          },
        ],
      });
      const uncDiffRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/bridges/diff/conversations/bunny',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      });
      assert.equal(uncDiffRes.status, 200, uncDiffRes.body);
      const uncDiff = uncDiffRes.json<CliSessionDiff>();
      assert.equal(
        uncDiff.files.length,
        1,
        'UNC file with repeated separator must be preserved (900f0a65bf5e)',
      );
      assert.equal(uncDiff.files[0]?.relativePath, 'src/app.ts');
      assert.ok(
        !uncDiffRes.body.includes('//nas//share/project') &&
          uncDiff.files[0]?.patch?.includes('<workspace>'),
        'Repeated-separator UNC root inside patch body must be redacted to <workspace> (R5 #7)',
      );

      // R5 #3: POSIX workspace `/srv/team` must preserve `//srv//team/src/app.ts` and drop `//etc//passwd`
      mockWsDir = '/srv/team';
      (
        diffBridge as { getSessionDiff: typeof diffBridge.getSessionDiff }
      ).getSessionDiff = async () => ({
        diffs: [
          {
            file: '//srv//team/src/app.ts',
            additions: 1,
            deletions: 0,
            status: 'modified',
            diff: '+// posix root: //srv//team\n+export const posixOk = true;',
          },
          {
            file: '//etc//passwd',
            additions: 1,
            deletions: 0,
            status: 'modified',
            diff: '+should-be-dropped',
          },
          {
            file: 'D:\\external\\file.ts',
            additions: 1,
            deletions: 0,
            status: 'modified',
            diff: '+should-be-dropped',
          },
        ],
      });
      const posixRepeatedRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/bridges/diff/conversations/bunny',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      });
      assert.equal(posixRepeatedRes.status, 200, posixRepeatedRes.body);
      const posixRepeated = posixRepeatedRes.json<CliSessionDiff>();
      assert.equal(
        posixRepeated.files.length,
        1,
        'POSIX workspace must accept //srv//team/src/app.ts while rejecting //etc//passwd and D:\\external (R5 #3)',
      );
      assert.equal(posixRepeated.files[0]?.relativePath, 'src/app.ts');
      assert.ok(!posixRepeatedRes.body.includes('//srv//team'));

      // R5 #4 + #8: performance bounds for 5,000 query params + 3 KiB deep workspace x 8 large files
      mockWsDir = `/${Array.from({ length: 300 }, (_, idx) => `dir${String(idx).padStart(4, '0')}`).join('/')}`;
      const manyQueryParamsLine = `+const bigUrl = "https://example.test/?a=1${'&token=true'.repeat(5000)}";`;
      const bigPlainPatch = `+${'a'.repeat(110_000)}\n`;
      (
        diffBridge as { getSessionDiff: typeof diffBridge.getSessionDiff }
      ).getSessionDiff = async () => ({
        diffs: [
          {
            file: `${mockWsDir}/query-params.ts`,
            additions: 1,
            deletions: 0,
            status: 'modified',
            diff: manyQueryParamsLine,
          },
          ...Array.from({ length: 8 }, (_, idx) => ({
            file: `${mockWsDir}/large-${idx}.ts`,
            additions: 1,
            deletions: 0,
            status: 'modified',
            diff: bigPlainPatch,
          })),
        ],
      });
      const perfStart = Date.now();
      const perfDiffRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/bridges/diff/conversations/bunny',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      });
      const perfElapsedMs = Date.now() - perfStart;
      assert.equal(perfDiffRes.status, 200, perfDiffRes.body);
      assert.ok(
        perfElapsedMs < 2_000,
        `5,000 query params + 8x110KB files in 3KiB deep workspace must stay linear (took ${perfElapsedMs}ms)`,
      );
    } finally {
      (
        liveHost.cliService as {
          getSession: typeof liveHost.cliService.getSession;
        }
      ).getSession = origGetSession;
      (
        diffBridge as { getSessionDiff: typeof diffBridge.getSessionDiff }
      ).getSessionDiff = origSessionDiffMock;
    }
    assert.ok(
      Buffer.byteLength(sessionDiff.files[0]?.patch ?? '', 'utf8') <= 32 * 1024,
      'Per-file patch must respect 32KB cap',
    );

    (diffBridge as { getTurnDiff: typeof diffBridge.getTurnDiff }).getTurnDiff =
      async (_ctx, req) => ({
        changeSetId:
          (req as { changeSetId?: string }).changeSetId ?? 'cs-turn-1',
        canUndo: true,
        canReapply: false,
        fileChanges: [
          {
            file: 'src/index.ts',
            additions: 2,
            deletions: 0,
            status: 'added',
            diff: '+export const ok = 1;',
          },
        ],
      });
    let revertCalledForUninspected = false;
    (
      diffBridge as { revertTurnDiff: typeof diffBridge.revertTurnDiff }
    ).revertTurnDiff = async (_ctx, req) => {
      if (req.changeSetId === 'cs-never-inspected') {
        revertCalledForUninspected = true;
      }
      if (req.changeSetId === 'cs-conflict') {
        const err = new Error('Modified on disk') as Error & {
          status: number;
          code: string;
        };
        err.status = 409;
        err.code = 'TURN_DIFF_CONFLICT';
        throw err;
      }
      return {
        success: true,
        turnDiff: {
          changeSetId: 'cs-turn-1',
          canUndo: false,
          canReapply: true,
          fileChanges: [],
        },
      };
    };
    (
      diffBridge as { reapplyTurnDiff: typeof diffBridge.reapplyTurnDiff }
    ).reapplyTurnDiff = async () => ({
      success: true,
      changeSetId: 'cs-turn-1',
      canUndo: true,
      canReapply: false,
      fileChanges: [
        {
          file: 'src/index.ts',
          additions: 2,
          deletions: 0,
          status: 'added',
          diff: '+export const ok = 1;',
        },
      ],
    });

    // Regression (#15): uninspected changeSetId MUST be rejected before touching runtime!
    const uninspectedRevertRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/diff/conversations/bunny/revert',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ changeSetId: 'cs-never-inspected' }),
    });
    assert.equal(uninspectedRevertRes.status, 200);
    assert.deepEqual(uninspectedRevertRes.json<CliTurnDiffMutationResult>(), {
      success: false,
      code: 'not-found',
    });
    assert.equal(
      revertCalledForUninspected,
      false,
      'Runtime revertTurnDiff must NOT be called for an uninspected changeSetId',
    );

    const turnDiffRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/diff/conversations/bunny/turn',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ changeSetId: 'cs-turn-1' }),
    });
    assert.equal(turnDiffRes.status, 200);
    assert.equal(turnDiffRes.json<CliTurnDiff>().canUndo, true);

    // Inspect cs-conflict first so conflict test exercises runtime 409 mapping
    await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/diff/conversations/bunny/turn',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ changeSetId: 'cs-conflict' }),
    });
    const conflictRevertRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/diff/conversations/bunny/revert',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ changeSetId: 'cs-conflict' }),
    });
    assert.equal(conflictRevertRes.status, 200);
    assert.deepEqual(conflictRevertRes.json<CliTurnDiffMutationResult>(), {
      success: false,
      code: 'conflict',
    });

    const okRevertRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/diff/conversations/bunny/revert',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ changeSetId: 'cs-turn-1' }),
    });
    assert.equal(okRevertRes.status, 200);
    const reverted = okRevertRes.json<CliTurnDiffMutationResult>();
    assert.equal(reverted.success, true);
    if (reverted.success) assert.equal(reverted.turnDiff?.canReapply, true);

    const okReapplyRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/diff/conversations/bunny/reapply',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ changeSetId: 'cs-turn-1' }),
    });
    assert.equal(okReapplyRes.status, 200);
    const reapplied = okReapplyRes.json<CliTurnDiffMutationResult>();
    assert.equal(reapplied.success, true);
    if (reapplied.success) assert.equal(reapplied.turnDiff?.canUndo, true);

    // Regression (R5 #9): concurrent getTurnDiff + revertTurnDiff on the same changeSetId
    // must NEVER return stale `canUndo: true` after revert transitions eligibility to reapply-only.
    let releaseRaceRead!: () => void;
    let enteredRaceRead!: () => void;
    const enteredRaceReadPromise = new Promise<void>((resolve) => {
      enteredRaceRead = resolve;
    });
    let raceReadCount = 0;
    let raceReverted = false;
    (diffBridge as { getTurnDiff: typeof diffBridge.getTurnDiff }).getTurnDiff =
      async () => {
        raceReadCount += 1;
        if (raceReadCount === 1) {
          await new Promise<void>((resolve) => {
            releaseRaceRead = resolve;
            enteredRaceRead();
          });
          return {
            changeSetId: 'cs-turn-1',
            canUndo: true,
            canReapply: false,
            fileChanges: [
              {
                file: 'src/index.ts',
                additions: 2,
                deletions: 0,
                status: 'added',
                diff: '+export const ok = 1;',
              },
            ],
          };
        }
        return {
          changeSetId: 'cs-turn-1',
          canUndo: !raceReverted,
          canReapply: raceReverted,
          fileChanges: raceReverted
            ? []
            : [
                {
                  file: 'src/index.ts',
                  additions: 2,
                  deletions: 0,
                  status: 'added',
                  diff: '+export const ok = 1;',
                },
              ],
        };
      };
    (
      diffBridge as { revertTurnDiff: typeof diffBridge.revertTurnDiff }
    ).revertTurnDiff = async () => {
      raceReverted = true;
      return {
        success: true,
        turnDiff: {
          changeSetId: 'cs-turn-1',
          canUndo: false,
          canReapply: true,
          fileChanges: [],
        },
      };
    };
    const raceReadPromise = rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/diff/conversations/bunny/turn',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ changeSetId: 'cs-turn-1' }),
    });
    let raceWaitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        enteredRaceReadPromise,
        raceReadPromise.then((res) => {
          throw new Error(
            `raceRead settled before entering getTurnDiff: ${res.status} ${res.body}`,
          );
        }),
        new Promise<never>((_, reject) => {
          raceWaitTimer = setTimeout(
            () =>
              reject(
                new Error(
                  'Timed out waiting for raceRead to enter getTurnDiff',
                ),
              ),
            5_000,
          );
        }),
      ]);
    } finally {
      if (raceWaitTimer) clearTimeout(raceWaitTimer);
    }
    const raceRevertRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/bridges/diff/conversations/bunny/revert',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ changeSetId: 'cs-turn-1' }),
    });
    assert.equal(raceRevertRes.status, 200);
    assert.equal(raceRevertRes.json<CliTurnDiffMutationResult>().success, true);
    releaseRaceRead();
    const raceReadRes = await raceReadPromise;
    assert.equal(raceReadRes.status, 200);
    const raceTurnDiff = raceReadRes.json<CliTurnDiff>();
    assert.equal(
      raceTurnDiff.canUndo,
      false,
      'Concurrent getTurnDiff resolving after revert must never return stale canUndo: true (R5 #9)',
    );
    assert.equal(raceTurnDiff.canReapply, true);

    (
      diffBridge as { getSessionDiff: typeof diffBridge.getSessionDiff }
    ).getSessionDiff = origGetSessionDiff;
    (diffBridge as { getTurnDiff: typeof diffBridge.getTurnDiff }).getTurnDiff =
      origGetTurnDiff;
    (
      diffBridge as { revertTurnDiff: typeof diffBridge.revertTurnDiff }
    ).revertTurnDiff = origRevertTurnDiff;
    (
      diffBridge as { reapplyTurnDiff: typeof diffBridge.reapplyTurnDiff }
    ).reapplyTurnDiff = origReapplyTurnDiff;
    pass(
      'Session/Turn Diff (path confinement, redaction, truncation, revert conflict & reapply) verified',
    );

    // -------------------------------------------------------------------------
    // 5. Sandbox Bridge Persistence, Config Whitelist Boundaries & Sanitized Violations
    // -------------------------------------------------------------------------
    // Confirm U6 config whitelist still strictly blocks BYOK trees & raw `bunny` root!
    await assert.rejects(
      () =>
        liveHost.host.apiHost.updateConfig({
          field: 'minimax_api',
          set: { apiKey: 'x' },
        }),
      'U6 must keep minimax_api strictly sealed',
    );
    await assert.rejects(
      () =>
        liveHost.host.apiHost.updateConfig({
          field: 'custom_provider',
          set: {},
        }),
      'U6 must keep custom_provider strictly sealed',
    );
    await assert.rejects(
      () =>
        liveHost.host.apiHost.updateConfig({
          field: 'bunny.enabled',
          set: false,
        }),
      'U6 must NOT open arbitrary bunny.* fields',
    );
    // Regression (#37): U6 must strictly reject unvalidated `sandbox.*` sub-paths
    await assert.rejects(
      () =>
        liveHost.host.apiHost.updateConfig({
          field: 'sandbox.enabled',
          set: true,
        }),
      'U6 must reject sandbox.enabled sub-path',
    );
    await assert.rejects(
      () =>
        liveHost.host.apiHost.updateConfig({
          field: 'sandbox.extra',
          set: 123,
        }),
      'U6 must reject unknown sandbox.extra sub-path',
    );

    const putSandboxRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/security/sandbox',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        enabled: true,
        filesystem: {
          mode: 'delete_guard',
          denyReadFolderIds: [],
          denyWriteFolderIds: [],
        },
        network: { mode: 'allow_all', deniedDomains: [] },
        localAccess: 'restricted',
      }),
    });
    assert.equal(putSandboxRes.status, 200, putSandboxRes.body);
    const sandboxStatus = putSandboxRes.json<CliSandboxStatus>();
    if (process.platform === 'win32') {
      assert.equal(
        sandboxStatus.state,
        'unsupported',
        'Windows sandbox MUST honestly report unsupported, never enforced',
      );
    }
    assert.equal(sandboxStatus.configured.localAccess, 'restricted');

    // Sanitized violations check: verify private fields (sessionId/turnId/invocationId) are stripped
    const sandboxBridge = liveHost.host.desktopBridges.sandbox;
    const origViolations = sandboxBridge.violations;
    (
      sandboxBridge as { violations: typeof sandboxBridge.violations }
    ).violations = () => [
      {
        sequence: 7,
        timestampMs: 1_760_000_000_000,
        invocationId: 'inv-secret-must-not-leak',
        sessionId: 'sess-secret-must-not-leak',
        turnId: 'turn-secret-must-not-leak',
        operation: 'delete_denied',
        source: 'profile',
        target: 'workspace',
        withinInvocationRoots: true,
      },
    ];
    const violationsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/sandbox/violations',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(violationsRes.status, 200, violationsRes.body);
    assert.ok(
      !violationsRes.body.includes('inv-secret-must-not-leak') &&
        !violationsRes.body.includes('sess-secret-must-not-leak') &&
        !violationsRes.body.includes('turn-secret-must-not-leak'),
      'Sandbox violations must strip all internal IDs and host data',
    );
    const violations = violationsRes.json<CliSandboxViolation[]>();
    assert.deepEqual(violations, [
      {
        sequence: 7,
        timestampMs: 1_760_000_000_000,
        operation: 'delete_denied',
        source: 'profile',
        target: 'workspace',
        withinInvocationRoots: true,
      },
    ]);
    (
      sandboxBridge as { violations: typeof sandboxBridge.violations }
    ).violations = origViolations;
    pass(
      'Sandbox bridge config persistence, U6 whitelist guards (#37), honest platform state & sanitized violations verified',
    );

    // -------------------------------------------------------------------------
    // 6. Layered Memory Default-Off (#40), Atomic Multi-Field Commit (#16), Honest v2.runtimeStatus, Profiles, Role-Bound Topics & Restart Readback
    // -------------------------------------------------------------------------
    // #40: Fresh install must start with ALL memory layers strictly OFF and zero implicit bunny/memory dir creation.
    const defaultMemRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/memory/config',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(defaultMemRes.status, 200, defaultMemRes.body);
    const defaultMemState = defaultMemRes.json<CliMemoryState>();
    assert.deepEqual(
      defaultMemState.legacy,
      { enabled: false, proactive: false },
      'Fresh install legacy memory switches must default strictly OFF (#40)',
    );
    assert.deepEqual(
      defaultMemState.v2,
      {
        enabled: false,
        writeEnabled: false,
        recallEnabled: false,
        runtimeStatus: 'configurable-only',
      },
      'Fresh install memory V2 switches must default strictly OFF (#40)',
    );
    assert.deepEqual(
      defaultMemState.bunny,
      { enabled: false },
      'Fresh install bunny.memory.enabled must default strictly OFF (#40)',
    );
    const bunnyMemoryDir = path.join(dataDir, 'bunny', 'memory');
    assert.deepEqual(
      existsSync(bunnyMemoryDir) ? readdirSync(bunnyMemoryDir) : [],
      [],
      'Fresh install with memory default-OFF must not initialize Bunny memory files (#40)',
    );
    assert.equal(
      existsSync(path.join(dataDir, 'memories')),
      false,
      'Fresh install with memory default-OFF must not implicitly create <dataDir>/memories (#40)',
    );

    // Regression (#16): Updating multiple memory fields in one PUT must execute a SINGLE atomic updateConfig call
    const origMemUpdateCfg = liveHost.host.apiHost.updateConfig.bind(
      liveHost.host.apiHost,
    );
    let atomicCallCount = 0;
    liveHost.host.apiHost.updateConfig = (async (
      body: Record<string, unknown>,
    ) => {
      atomicCallCount += 1;
      return origMemUpdateCfg(body);
    }) as typeof liveHost.host.apiHost.updateConfig;

    const memAtomicRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/bridges/memory/config',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        legacy: { enabled: true, proactive: true },
        v2: { enabled: true, writeEnabled: true, recallEnabled: false },
        bunny: { enabled: true },
      }),
    });
    assert.equal(memAtomicRes.status, 200, memAtomicRes.body);
    assert.equal(
      atomicCallCount,
      1,
      'Multi-field memory update MUST commit via a single atomic updateConfig call (#16)',
    );
    liveHost.host.apiHost.updateConfig = origMemUpdateCfg;
    const memState = memAtomicRes.json<CliMemoryState>();
    assert.deepEqual(memState.legacy, { enabled: true, proactive: true });
    assert.deepEqual(memState.v2, {
      enabled: true,
      writeEnabled: true,
      recallEnabled: false,
      runtimeStatus: 'configurable-only',
    });
    assert.deepEqual(memState.bunny, { enabled: true });

    // User profile & role profiles
    const writeUserRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/bridges/memory/user',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        content: '# User Profile\nPrefer concise replies.',
      }),
    });
    assert.equal(writeUserRes.status, 200);
    assert.equal(
      writeUserRes.json<CliMemoryProfile>().content,
      '# User Profile\nPrefer concise replies.',
    );

    const badRoleRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/memory/agents/app-secret-miniapp',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(
      badRoleRes.status,
      400,
      'Non-public role / MiniApp agent must be rejected with 400',
    );

    const writePlannerRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/bridges/memory/agents/planner',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        content: '# Planner Notes\nBreak tasks into milestones.',
      }),
    });
    assert.equal(writePlannerRes.status, 200);

    // Seed topics via memoryFacade on bunny and planner; verify opaque handle + role isolation + delete
    const bunnyAgentName = liveHost.host.apiHost.configGetter()
      ? 'bunny'
      : 'bunny';
    await liveHost.host.apiHost.memoryFacade.writeTopic(
      bunnyAgentName,
      'release-notes',
      'Release checklist',
      'Always verify patches.',
    );
    const bunnyTopics = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/bridges/memory/agents/bunny/topics',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliMemoryTopic[]>();
    assert.equal(bunnyTopics.length, 1);
    const firstTopic = bunnyTopics[0];
    assert.ok(firstTopic, 'expected first bunny topic');
    const topicHandle = firstTopic.topicId;
    assert.match(
      topicHandle,
      /^topic_[0-9a-f]{16}$/u,
      'topicId must be an opaque role-bound handle',
    );

    // Cross-role access using bunny's topicId against planner MUST return 404
    const crossRoleTopicRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: `/v1/cli/bridges/memory/agents/planner/topics/${encodeURIComponent(topicHandle)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(
      crossRoleTopicRes.status,
      404,
      'Topic handles must be strictly role-bound',
    );

    // Path traversal raw filename attempt MUST return 400
    const traversalTopicRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/bridges/memory/agents/bunny/topics/..%2Fuser.md',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(traversalTopicRes.status, 400);

    const topicDetail = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: `/v1/cli/bridges/memory/agents/bunny/topics/${encodeURIComponent(topicHandle)}`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliMemoryTopicDetail>();
    assert.equal(topicDetail.content, 'Always verify patches.');

    const delTopicRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'DELETE',
      path: `/v1/cli/bridges/memory/agents/bunny/topics/${encodeURIComponent(topicHandle)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(delTopicRes.status, 204);

    // Restart Core and verify Cron, Sandbox config, Layered Memory & Profiles all persist!
    await server1.close();
    server1 = undefined;

    server2 = await startCoreServer({
      dataDir,
      defaultWorkspaceDir: workspaceDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });

    const reloadedCron = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: `/v1/cli/bridges/cron/definitions/${encodeURIComponent(createdCron.cronId)}`,
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliCronDefinition>();
    assert.equal(reloadedCron.name, 'Morning Digest Updated');
    assert.equal(reloadedCron.enabled, false);

    const reloadedSandbox = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/security/sandbox',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliSandboxStatus>();
    assert.equal(reloadedSandbox.configured.enabled, true);
    assert.equal(reloadedSandbox.configured.localAccess, 'restricted');
    const liveHost2 = await (
      server2.engine as unknown as {
        ensureLiveRuntime(): Promise<TinyBunnyRuntimeHost | undefined>;
      }
    ).ensureLiveRuntime();
    assert.equal(
      liveHost2?.host.apiHost.configGetter().sandbox?.localAccess,
      'restricted',
      'Runtime config.yaml must persist sandbox across restarts via U6',
    );

    const reloadedMem = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/bridges/memory/config',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliMemoryState>();
    assert.deepEqual(reloadedMem.legacy, { enabled: true, proactive: true });
    assert.deepEqual(reloadedMem.v2, {
      enabled: true,
      writeEnabled: true,
      recallEnabled: false,
      runtimeStatus: 'configurable-only',
    });
    assert.deepEqual(reloadedMem.bunny, { enabled: true });

    const reloadedUserMem = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/bridges/memory/user',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliMemoryProfile>();
    assert.equal(
      reloadedUserMem.content,
      '# User Profile\nPrefer concise replies.',
    );

    // Verify Core-persisted folderGrantGeneration survives Core restart (re-granting proj-hooks advances strictly above initialGrantGen)
    const restartRegrantRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server2.port,
      method: 'POST',
      path: '/v1/folders/grants',
      headers: authHeaders(
        server2.ownerToken,
        server2.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        folder: {
          id: 'proj-hooks',
          name: 'authorized-project',
          kind: 'folder',
        },
        path: projectDir,
        access: 'read-write',
      }),
    });
    assert.equal(restartRegrantRes.status, 200, restartRegrantRes.body);
    const restartEditMeta = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/bridges/hooks/edit-meta?scope=project&folderId=proj-hooks',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CoreHookEditMeta>();
    assert.ok(
      typeof restartEditMeta.grantGeneration === 'number' &&
        restartEditMeta.grantGeneration >
          (afterRegrantMeta.grantGeneration ?? 0),
      'Persisted folderGrantGeneration must monotonically survive Core restarts',
    );
    const restartStaleGenRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server2.port,
      method: 'POST',
      path: '/v1/cli/bridges/hooks',
      headers: authHeaders(
        server2.ownerToken,
        server2.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        scope: 'project',
        folderId: 'proj-hooks',
        expectedRevision: restartEditMeta.revision,
        expectedGrantGeneration: initialGrantGen,
        definition: {
          event: 'PostToolUse',
          command: 'echo stale-after-restart',
        },
      }),
    });
    assert.equal(restartStaleGenRes.status, 409, restartStaleGenRes.body);
    assert.ok(restartStaleGenRes.body.includes('FOLDER_GRANT_STALE'));

    await server2.close();
    server2 = undefined;

    // Regression (#4 + #5): pre-boot sandbox save auto-syncs on live runtime start, AND concurrent
    // GET /sandbox while updateConfig is in flight returns `pending` (never reports unapplied deny list as effective).
    const preBootDir = path.join(runRoot, 'sandbox-presync-data');
    mkdirSync(preBootDir, { recursive: true });
    const offlineSandboxServer = await startCoreServer({
      dataDir: preBootDir,
      runtimeMode: 'offline',
      platform: 'darwin',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      const preSaveRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: offlineSandboxServer.port,
        method: 'PUT',
        path: '/v1/cli/security/sandbox',
        headers: authHeaders(
          offlineSandboxServer.ownerToken,
          offlineSandboxServer.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          enabled: true,
          filesystem: {
            mode: 'delete_guard',
            denyReadFolderIds: [],
            denyWriteFolderIds: [],
          },
          network: { mode: 'allow_all', deniedDomains: [] },
          localAccess: 'restricted',
        }),
      });
      assert.equal(preSaveRes.status, 200, preSaveRes.body);
      assert.equal(
        preSaveRes.json<CliSandboxStatus>().state,
        'pending',
        'Pre-boot sandbox save on supported platform must report pending until runtime syncs',
      );
    } finally {
      await offlineSandboxServer.close();
    }

    const syncedLiveServer = await startCoreServer({
      dataDir: preBootDir,
      runtimeMode: 'live',
      platform: 'darwin',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      const syncedHost = await (
        syncedLiveServer.engine as unknown as {
          ensureLiveRuntime(): Promise<TinyBunnyRuntimeHost | undefined>;
        }
      ).ensureLiveRuntime();
      assert.equal(
        syncedHost?.host.apiHost.configGetter().sandbox?.localAccess,
        'restricted',
        'Sandbox saved before live runtime boot must automatically sync to config.yaml on startup (#4)',
      );

      // Regression (#5 + R2 sandbox hardening): simulate realistic backend policy tracking
      assert.ok(syncedHost, 'expected live runtime host');
      const mockSb = syncedHost.host.desktopBridges?.sandbox;
      assert.ok(mockSb, 'expected sandbox desktop bridge');
      const origSbStatus = mockSb.status;
      const origSbApply = mockSb.applyConfig;
      const origUpdateCfg = syncedHost.host.apiHost.updateConfig.bind(
        syncedHost.host.apiHost,
      );
      let sbGen = 1;
      let sbState: 'ready' | 'initializing' | 'failed' = 'ready';
      let sbFsMode: 'full_access' | 'delete_guard' | 'workspace_write' =
        'delete_guard';
      let sbNetMode: 'allow_all' | 'deny' = 'allow_all';
      let sbLocalAccess: 'open' | 'restricted' = 'restricted';
      let sbDeniedDomainCount = 0;
      let sbDenyReadCount = 0;
      let applyCalls = 0;
      let mockApplyMode:
        | 'normal'
        | 'throw-plain-error'
        | 'stale-policy'
        | 'same-count-no-gen'
        | 'initializing'
        | 'initializing-no-gen' = 'normal';
      let releaseUpdateCfg: (() => void) | undefined;

      try {
        (mockSb as { status: typeof mockSb.status }).status = () => ({
          surface: 'bash-only',
          state: sbState,
          desiredBackend: 'srt-macos',
          effectiveBackend: sbState === 'ready' ? 'srt-macos' : undefined,
          effectiveGeneration: sbGen,
          activeInvocations: 0,
          retiringInvocations: 0,
          filesystemMode: sbFsMode,
          networkMode: sbNetMode,
          localAccess: sbLocalAccess,
          deniedDomainRuleCount: sbDeniedDomainCount,
          denyReadRuleCount: sbDenyReadCount,
        });
        (mockSb as { applyConfig: typeof mockSb.applyConfig }).applyConfig =
          async (candidate: unknown) => {
            applyCalls += 1;
            if (mockApplyMode === 'throw-plain-error') {
              throw new Error('simulated sandbox apply crash without code');
            }
            if (mockApplyMode === 'same-count-no-gen') {
              // Simulate backend ignoring a same-count deniedDomains replacement without advancing generation.
              return {
                effectiveGeneration: sbGen,
                activation: 'applied-live-global',
                changedFields: [],
              } as never;
            }
            if (mockApplyMode === 'initializing-no-gen') {
              // Simulate backend reporting `initializing` without advancing generation / changedFields.
              sbState = 'initializing';
              return {
                effectiveGeneration: sbGen,
                activation: 'initialized',
                changedFields: [],
              } as never;
            }
            sbGen += 1;
            if (mockApplyMode === 'stale-policy') {
              // Intentionally resolve without updating reported policy fields.
              return {
                effectiveGeneration: sbGen,
                activation: 'applied-live-global',
                changedFields: [],
              } as never;
            }
            const rec = (candidate ?? {}) as {
              filesystem?: {
                policy?: {
                  mode?: 'full_access' | 'delete_guard' | 'workspace_write';
                };
                denyRead?: unknown[];
              };
              network?: {
                policy?: { mode?: 'allow_all' | 'deny' };
                deniedDomains?: unknown[];
              };
              localAccess?: 'open' | 'restricted';
            };
            sbFsMode = rec.filesystem?.policy?.mode ?? sbFsMode;
            sbNetMode = rec.network?.policy?.mode ?? sbNetMode;
            sbLocalAccess = rec.localAccess ?? sbLocalAccess;
            sbDeniedDomainCount = Array.isArray(rec.network?.deniedDomains)
              ? rec.network.deniedDomains.length
              : 0;
            sbDenyReadCount = Array.isArray(rec.filesystem?.denyRead)
              ? rec.filesystem.denyRead.length
              : 0;
            sbState =
              mockApplyMode === 'initializing' ? 'initializing' : 'ready';
            return {
              effectiveGeneration: sbGen,
              activation:
                mockApplyMode === 'initializing'
                  ? 'initialized'
                  : 'applied-live-global',
              changedFields: ['network.deniedDomains'],
            } as never;
          };

        const initialEnforcedRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'PUT',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
          body: JSON.stringify({
            enabled: true,
            filesystem: {
              mode: 'delete_guard',
              denyReadFolderIds: [],
              denyWriteFolderIds: [],
            },
            network: { mode: 'allow_all', deniedDomains: [] },
            localAccess: 'restricted',
          }),
        });
        assert.equal(initialEnforcedRes.status, 200);
        assert.equal(
          initialEnforcedRes.json<CliSandboxStatus>().state,
          'enforced',
        );

        // Paused updateConfig with bounded timeout + race guard (R2 4a0304738667)
        const updatePaused = new Promise<void>((resolve) => {
          releaseUpdateCfg = resolve;
        });
        let enteredUpdateCfg!: () => void;
        const enteredUpdateCfgPromise = new Promise<void>((resolve) => {
          enteredUpdateCfg = resolve;
        });
        syncedHost.host.apiHost.updateConfig = (async (
          body: Record<string, unknown>,
        ) => {
          enteredUpdateCfg();
          await updatePaused;
          return origUpdateCfg(body);
        }) as typeof syncedHost.host.apiHost.updateConfig;

        const inFlightPut = rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'PUT',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
          body: JSON.stringify({
            enabled: true,
            filesystem: {
              mode: 'delete_guard',
              denyReadFolderIds: [],
              denyWriteFolderIds: [],
            },
            network: { mode: 'deny', deniedDomains: ['blocked.example'] },
            localAccess: 'restricted',
          }),
        });
        let raceTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            enteredUpdateCfgPromise,
            inFlightPut.then((res) => {
              throw new Error(
                `PUT /v1/cli/security/sandbox settled before entering updateConfig: ${res.status} ${res.body}`,
              );
            }),
            new Promise<never>((_, reject) => {
              raceTimer = setTimeout(
                () =>
                  reject(
                    new Error(
                      'Timed out waiting for paused sandbox updateConfig',
                    ),
                  ),
                5_000,
              );
            }),
          ]);
        } finally {
          if (raceTimer) clearTimeout(raceTimer);
        }

        const concurrentGetRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'GET',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
        });
        assert.equal(concurrentGetRes.status, 200);
        const concurrentStatus = concurrentGetRes.json<CliSandboxStatus>();
        assert.equal(
          concurrentStatus.state,
          'pending',
          'Concurrent GET /sandbox during in-flight update must return pending, never report unapplied deny list as enforced (#5)',
        );
        assert.equal(
          'effective' in concurrentStatus,
          false,
          'Pending status must not claim unapplied deny list as effective',
        );

        releaseUpdateCfg?.();
        releaseUpdateCfg = undefined;
        syncedHost.host.apiHost.updateConfig = origUpdateCfg;
        const finishedPutRes = await inFlightPut;
        assert.equal(finishedPutRes.status, 200);
        const finishedStatus = finishedPutRes.json<CliSandboxStatus>();
        assert.equal(finishedStatus.state, 'enforced');
        if (finishedStatus.state === 'enforced') {
          assert.deepEqual(finishedStatus.effective.network.deniedDomains, [
            'blocked.example',
          ]);
        }

        // Regression (R2 c71b2611cc32 #a): plain Error without .code must NEVER mark enforced
        mockApplyMode = 'throw-plain-error';
        const plainErrPutRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'PUT',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
          body: JSON.stringify({
            enabled: true,
            filesystem: {
              mode: 'delete_guard',
              denyReadFolderIds: [],
              denyWriteFolderIds: [],
            },
            network: { mode: 'deny', deniedDomains: ['crash.example'] },
            localAccess: 'restricted',
          }),
        });
        assert.equal(plainErrPutRes.status, 200);
        const plainErrStatus = plainErrPutRes.json<CliSandboxStatus>();
        assert.equal(
          plainErrStatus.state,
          'unavailable',
          'Plain Error from applyConfig must report unavailable, never enforced (c71b2611cc32)',
        );
        assert.equal('effective' in plainErrStatus, false);

        // Regression (R2 c71b2611cc32 #b): ready backend with mismatched/stale policy must NOT mark enforced
        mockApplyMode = 'stale-policy';
        const stalePolicyPutRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'PUT',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
          body: JSON.stringify({
            enabled: true,
            filesystem: {
              mode: 'workspace_write',
              denyReadFolderIds: [],
              denyWriteFolderIds: [],
            },
            network: {
              mode: 'deny',
              deniedDomains: ['a.example', 'b.example'],
            },
            localAccess: 'open',
          }),
        });
        assert.equal(stalePolicyPutRes.status, 200);
        const stalePolicyStatus = stalePolicyPutRes.json<CliSandboxStatus>();
        assert.equal(
          stalePolicyStatus.state,
          'unavailable',
          'Backend reporting stale/mismatched policy must not be promoted to enforced (c71b2611cc32)',
        );
        assert.equal('effective' in stalePolicyStatus, false);

        // Regression (R2 91a745534680): initializing -> ready auto-promotes on subsequent GET /sandbox
        mockApplyMode = 'initializing';
        const initPutRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'PUT',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
          body: JSON.stringify({
            enabled: true,
            filesystem: {
              mode: 'delete_guard',
              denyReadFolderIds: [],
              denyWriteFolderIds: [],
            },
            network: { mode: 'deny', deniedDomains: ['init.example'] },
            localAccess: 'restricted',
          }),
        });
        assert.equal(initPutRes.status, 200);
        assert.equal(
          initPutRes.json<CliSandboxStatus>().state,
          'pending',
          'Sandbox initializing after applyConfig must report pending (91a745534680)',
        );
        sbState = 'ready';
        const promotedGetRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'GET',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
        });
        assert.equal(promotedGetRes.status, 200);
        const promotedStatus = promotedGetRes.json<CliSandboxStatus>();
        assert.equal(
          promotedStatus.state,
          'enforced',
          'GET /sandbox must promote pending initializing activation to enforced once backend is ready (91a745534680)',
        );
        if (promotedStatus.state === 'enforced') {
          assert.deepEqual(promotedStatus.effective.network.deniedDomains, [
            'init.example',
          ]);
        }

        // Regression (R2 be20aea00714): restart/new host with sandboxPendingSync === false must still re-apply & recover enforced
        mockApplyMode = 'normal';
        const securityFileOnDisk = JSON.parse(
          readFileSync(path.join(preBootDir, 'private-security.json'), 'utf8'),
        ) as { sandbox?: { enabled?: boolean }; sandboxPendingSync?: boolean };
        assert.equal(securityFileOnDisk.sandbox?.enabled, true);
        assert.equal(
          securityFileOnDisk.sandboxPendingSync,
          false,
          'Confirmed enforced sandbox should persist sandboxPendingSync: false before restart simulation',
        );

        const cliSecurityInternal = (
          syncedLiveServer.engine as unknown as {
            cliSecurity: {
              clearConfirmedSandboxSnapshot(): void;
              syncPersistedSandboxToLiveHost(
                host: TinyBunnyRuntimeHost,
              ): Promise<void>;
            };
          }
        ).cliSecurity;
        cliSecurityInternal.clearConfirmedSandboxSnapshot();
        const beforeResyncGet = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'GET',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
        });
        assert.equal(beforeResyncGet.status, 200);
        assert.notEqual(
          beforeResyncGet.json<CliSandboxStatus>().state,
          'enforced',
          'Unconfirmed host must not claim enforced before syncPersistedSandboxToLiveHost completes',
        );

        const applyCallsBeforeResync = applyCalls;
        await cliSecurityInternal.syncPersistedSandboxToLiveHost(syncedHost);
        assert.ok(
          applyCalls > applyCallsBeforeResync,
          'syncPersistedSandboxToLiveHost must re-apply enabled sandbox on fresh host even when sandboxPendingSync === false (be20aea00714)',
        );
        const afterResyncGet = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'GET',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
        });
        assert.equal(afterResyncGet.status, 200);
        const afterResyncStatus = afterResyncGet.json<CliSandboxStatus>();
        assert.equal(
          afterResyncStatus.state,
          'enforced',
          'GET /sandbox must recover enforced state after restart/new-host sync (be20aea00714)',
        );
        if (afterResyncStatus.state === 'enforced') {
          assert.deepEqual(afterResyncStatus.effective.network.deniedDomains, [
            'init.example',
          ]);
        }

        // Regression (R3 OPEN-RECHECK #6 c71b2611cc32): same-count domain swap where backend fails
        // to advance generation / report changedFields must NOT be marked enforced!
        mockApplyMode = 'same-count-no-gen';
        const sameCountSwapRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'PUT',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
          body: JSON.stringify({
            enabled: true,
            filesystem: {
              mode: 'delete_guard',
              denyReadFolderIds: [],
              denyWriteFolderIds: [],
            },
            network: {
              mode: 'deny',
              deniedDomains: ['other-same-count.example'],
            },
            localAccess: 'restricted',
          }),
        });
        assert.equal(sameCountSwapRes.status, 200);
        const sameCountSwapStatus = sameCountSwapRes.json<CliSandboxStatus>();
        assert.equal(
          sameCountSwapStatus.state,
          'unavailable',
          'Same-count deniedDomains swap without backend generation advance must report unavailable, never enforced (c71b2611cc32)',
        );
        assert.equal('effective' in sameCountSwapStatus, false);

        // Regression (R5 P1 c71b2611cc32): initializing backend without generation advance /
        // changedFields must NOT register pendingActivationSandbox or promote to enforced on ready!
        mockApplyMode = 'initializing-no-gen';
        const initNoGenPutRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'PUT',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
          body: JSON.stringify({
            enabled: true,
            filesystem: {
              mode: 'delete_guard',
              denyReadFolderIds: [],
              denyWriteFolderIds: [],
            },
            network: {
              mode: 'deny',
              deniedDomains: ['same-count-init-stale.example'],
            },
            localAccess: 'restricted',
          }),
        });
        assert.equal(initNoGenPutRes.status, 200);
        sbState = 'ready';
        const initNoGenGetRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'GET',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
        });
        assert.equal(initNoGenGetRes.status, 200);
        const initNoGenStatus = initNoGenGetRes.json<CliSandboxStatus>();
        assert.notEqual(
          initNoGenStatus.state,
          'enforced',
          'Initializing backend without generation advance/changedFields must NEVER promote stale policy to enforced (c71b2611cc32)',
        );
        assert.equal('effective' in initNoGenStatus, false);

        // Regression (R3 #3 93215174407c): older initializing config A finishing after newer config B
        // failed updateConfig must NOT promote A or clear config B's sandboxPendingSync!
        mockApplyMode = 'initializing';
        const configARes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'PUT',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
          body: JSON.stringify({
            enabled: true,
            filesystem: {
              mode: 'delete_guard',
              denyReadFolderIds: [],
              denyWriteFolderIds: [],
            },
            network: { mode: 'deny', deniedDomains: ['config-a.example'] },
            localAccess: 'restricted',
          }),
        });
        assert.equal(configARes.status, 200);
        assert.equal(configARes.json<CliSandboxStatus>().state, 'pending');

        syncedHost.host.apiHost.updateConfig = (async () => {
          throw new Error('simulated config.yaml write error for config B');
        }) as typeof syncedHost.host.apiHost.updateConfig;
        const configBRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'PUT',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
          body: JSON.stringify({
            enabled: true,
            filesystem: {
              mode: 'delete_guard',
              denyReadFolderIds: [],
              denyWriteFolderIds: [],
            },
            network: { mode: 'deny', deniedDomains: ['config-b.example'] },
            localAccess: 'restricted',
          }),
        });
        syncedHost.host.apiHost.updateConfig = origUpdateCfg;
        assert.equal(
          configBRes.status,
          502,
          'Config B updateConfig failure should return 502',
        );

        // Now config A finishes initializing on the backend -> GET must NOT clear config B pendingSync
        sbState = 'ready';
        const afterStaleInitGet = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: syncedLiveServer.port,
          method: 'GET',
          path: '/v1/cli/security/sandbox',
          headers: authHeaders(
            syncedLiveServer.ownerToken,
            syncedLiveServer.port,
            VERIFY_AUTH_OPTIONS,
          ),
        });
        assert.equal(afterStaleInitGet.status, 200);
        const afterStaleInitStatus = afterStaleInitGet.json<CliSandboxStatus>();
        assert.equal(
          afterStaleInitStatus.state,
          'pending',
          'Older initializing config A finishing must NOT promote or mark newer unsynced config B as enforced (93215174407c)',
        );
        assert.equal('effective' in afterStaleInitStatus, false);
        const securityAfterConfigB = JSON.parse(
          readFileSync(path.join(preBootDir, 'private-security.json'), 'utf8'),
        ) as {
          sandbox?: { network?: { deniedDomains?: string[] } };
          sandboxPendingSync?: boolean;
        };
        assert.equal(
          securityAfterConfigB.sandboxPendingSync,
          true,
          'Config B sandboxPendingSync must remain true after config A finishes initializing (93215174407c)',
        );
        assert.deepEqual(securityAfterConfigB.sandbox?.network?.deniedDomains, [
          'config-b.example',
        ]);
      } finally {
        releaseUpdateCfg?.();
        syncedHost.host.apiHost.updateConfig = origUpdateCfg;
        (mockSb as { status: typeof mockSb.status }).status = origSbStatus;
        (mockSb as { applyConfig: typeof mockSb.applyConfig }).applyConfig =
          origSbApply;
      }
    } finally {
      await syncedLiveServer.close();
    }

    // Regression (R5 P1 670a7678b980): corrupt/unreadable settings.json on startup must NEVER
    // permanently prune sandbox folder restrictions from private-security.json or submit a stripped policy.
    const corruptSettingsDir = path.join(
      runRoot,
      'sandbox-corrupt-settings-data',
    );
    mkdirSync(corruptSettingsDir, { recursive: true });
    const seedCorruptServer = await startCoreServer({
      dataDir: corruptSettingsDir,
      runtimeMode: 'offline',
      platform: 'darwin',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      const seedGrantRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: seedCorruptServer.port,
        method: 'POST',
        path: '/v1/folders/grants',
        headers: authHeaders(
          seedCorruptServer.ownerToken,
          seedCorruptServer.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          folder: {
            id: 'secret-deny-folder',
            name: 'authorized-project',
            kind: 'folder',
          },
          path: projectDir,
          access: 'read-write',
        }),
      });
      assert.equal(seedGrantRes.status, 200, seedGrantRes.body);
      const seedSandboxRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: seedCorruptServer.port,
        method: 'PUT',
        path: '/v1/cli/security/sandbox',
        headers: authHeaders(
          seedCorruptServer.ownerToken,
          seedCorruptServer.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          enabled: true,
          filesystem: {
            mode: 'delete_guard',
            denyReadFolderIds: ['secret-deny-folder'],
            denyWriteFolderIds: ['secret-deny-folder'],
          },
          network: { mode: 'allow_all', deniedDomains: [] },
          localAccess: 'restricted',
        }),
      });
      assert.equal(seedSandboxRes.status, 200, seedSandboxRes.body);
    } finally {
      await seedCorruptServer.close();
    }

    // Corrupt settings.json temporarily and boot live runtime -> restrictions MUST survive!
    const settingsJsonPath = path.join(corruptSettingsDir, 'settings.json');
    const savedValidSettingsJson = readFileSync(settingsJsonPath, 'utf8');
    writeFileSync(settingsJsonPath, '{corrupted-json-not-readable', 'utf8');
    const corruptBootServer = await startCoreServer({
      dataDir: corruptSettingsDir,
      runtimeMode: 'live',
      platform: 'darwin',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      await (
        corruptBootServer.engine as unknown as {
          ensureLiveRuntime(): Promise<TinyBunnyRuntimeHost | undefined>;
        }
      ).ensureLiveRuntime();
      const persistedAfterCorruptBoot = JSON.parse(
        readFileSync(
          path.join(corruptSettingsDir, 'private-security.json'),
          'utf8',
        ),
      ) as {
        sandbox?: {
          filesystem?: {
            denyReadFolderIds?: string[];
            denyWriteFolderIds?: string[];
          };
        };
        sandboxPendingSync?: boolean;
      };
      assert.deepEqual(
        persistedAfterCorruptBoot.sandbox?.filesystem?.denyReadFolderIds,
        ['secret-deny-folder'],
        'Unreadable settings.json at startup must NOT wipe sandbox denyReadFolderIds (670a7678b980)',
      );
      assert.deepEqual(
        persistedAfterCorruptBoot.sandbox?.filesystem?.denyWriteFolderIds,
        ['secret-deny-folder'],
        'Unreadable settings.json at startup must NOT wipe sandbox denyWriteFolderIds (670a7678b980)',
      );
      assert.equal(persistedAfterCorruptBoot.sandboxPendingSync, true);
    } finally {
      await corruptBootServer.close();
      writeFileSync(settingsJsonPath, savedValidSettingsJson, 'utf8');
    }

    const homeMinimaxAfter = existsSync(homeMinimaxDir)
      ? statSync(homeMinimaxDir).mtimeMs
      : null;
    assert.equal(
      homeMinimaxAfter,
      homeMinimaxBefore,
      '~/.minimax must remain completely untouched by P2-E verification',
    );
    pass(
      'Layered Memory (atomic commit #16, honest v2 status, profiles, opaque role-bound topics), restart readback, sandbox pre-boot sync (#4) & in-flight guard (#5) verified',
    );

    console.log(
      `\n[tiny-bunny] P2-E bridges verification PASSED (${checks.length} check groups).`,
    );
  } finally {
    await server1?.close().catch(() => undefined);
    await server2?.close().catch(() => undefined);
    if (!cliOptions.keepDataDir) {
      try {
        rmSync(runRoot, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // best-effort cleanup
      }
    }
  }
}

const parsedArgs = parseVerifyArgs(process.argv.slice(2), {
  dataDirValidation: 'require-non-flag',
});
const strippedArgv: string[] = process.argv.slice(0, 2);
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === undefined) continue;
  if (arg === '--data-dir') {
    i += 1;
    continue;
  }
  if (arg.startsWith('--data-dir=')) {
    continue;
  }
  strippedArgv.push(arg);
}
process.argv.splice(0, process.argv.length, ...strippedArgv);
runP2BridgesVerify(parsedArgs)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n[tiny-bunny] P2-E bridges verification FAILED:', error);
    process.exit(1);
  });
