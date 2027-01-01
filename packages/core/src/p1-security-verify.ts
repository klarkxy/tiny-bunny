import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import type {
  CliPermissionMode,
  CliPermissionModeState,
  CliPermissionOptions,
  CliPermissionRules,
  CliSandboxConfig,
  CliSandboxStatus,
} from '@tiny-bunny/shared-contract';
import type { CliSandboxEnforcementAdapter } from './server/cli-security-service.js';
import { startCoreServer } from './server/http-server.js';
import {
  authHeaders,
  parseVerifyArgs,
  rawHttpRequest,
  resolveVerifyWorkspace,
} from './verify-shared/primitives.js';

const VERIFY_HTTP_DEFAULTS = {
  defaultHostHeader: true,
  defaultBodyContentType: 'application/json',
} as const;

const VERIFY_AUTH_OPTIONS = {
  includeHost: false,
  includeContentType: false,
} as const;

export async function runP1SecurityVerify(
  cliOptions: {
    readonly dataDir?: string;
    readonly keepDataDir?: boolean;
  } = {},
): Promise<void> {
  const { runRoot } = resolveVerifyWorkspace({
    prefix: 'p1-security',
    explicitDir: cliOptions.dataDir,
  });

  // Immediately enter try/finally after creating `runRoot` so initialization failures never leak it.
  let server1: Awaited<ReturnType<typeof startCoreServer>> | undefined;
  let server2: Awaited<ReturnType<typeof startCoreServer>> | undefined;
  let enforcedServer: Awaited<ReturnType<typeof startCoreServer>> | undefined;

  try {
    const checks: string[] = [];
    const pass = (label: string) => {
      checks.push(label);
      console.log(`[PASS] ${label}`);
    };

    // 0. Exclusive workspace & external directory zero-touch guard
    const simExternalParent = mkdtempSync(
      path.join(runRoot, 'external-parent-guard-'),
    );
    const sentinelFile = path.join(simExternalParent, 'notes.txt');
    writeFileSync(sentinelFile, 'pre-existing-security-notes-intact\n', 'utf8');
    const probeWorkspace = resolveVerifyWorkspace({
      prefix: 'p1-security',
      env: { MINIMAX_DATA_DIR: simExternalParent },
    });
    assert.notEqual(
      path.resolve(probeWorkspace.runRoot),
      path.resolve(simExternalParent),
      'Exclusive verification workspace must be nested inside MINIMAX_DATA_DIR, never the parent itself',
    );
    assert.equal(
      path.resolve(path.dirname(probeWorkspace.runRoot)),
      path.resolve(simExternalParent),
      'Exclusive workspace must be a direct child of the supplied parent directory',
    );
    rmSync(probeWorkspace.runRoot, { recursive: true, force: true });
    assert.equal(
      readFileSync(sentinelFile, 'utf8'),
      'pre-existing-security-notes-intact\n',
      'Pre-existing notes.txt in external directory must remain untouched after cleanup',
    );

    const homeMinimaxDir = path.join(homedir(), '.minimax');
    const homeMinimaxBefore = existsSync(homeMinimaxDir)
      ? statSync(homeMinimaxDir).mtimeMs
      : null;

    const dataDir = path.join(runRoot, 'main-run');
    mkdirSync(dataDir, { recursive: true });

    // Seed a read-only managed rule before startup to verify `source: 'managed', editable: false` protection.
    writeFileSync(
      path.join(dataDir, 'managed-permission-rules.json'),
      `${JSON.stringify(
        {
          rules: [
            {
              effect: 'deny',
              target: { kind: 'tool', toolName: 'managed_dangerous_tool' },
            },
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    const grantedFolderPath = path.join(runRoot, 'authorized-workspace-folder');
    mkdirSync(grantedFolderPath, { recursive: true });
    const outsideFolderPath = path.join(runRoot, 'outside-ungranted-folder');
    mkdirSync(outsideFolderPath, { recursive: true });

    // 1. Permission modes: all 5 modes, global vs conversation scope & restart readback
    server1 = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
      platform: 'win32',
    });
    assert.equal(
      server1.engine.isLiveRuntimeActive,
      true,
      'Live runtime must start for P1-B verify',
    );

    const initialModeRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/security/permission-mode',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(initialModeRes.status, 200);
    const initialMode = initialModeRes.json<CliPermissionModeState>();
    assert.ok(
      ['default', 'auto', 'bypassPermissions', 'acceptEdits', 'off'].includes(
        initialMode.configured,
      ),
      `Initial permission mode must be valid; got ${initialMode.configured}`,
    );
    assert.equal(initialMode.effective, initialMode.configured);

    const allModes: readonly CliPermissionMode[] = [
      'default',
      'auto',
      'bypassPermissions',
      'acceptEdits',
      'off',
      'auto',
    ];
    for (const mode of allModes) {
      const setRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'PUT',
        path: '/v1/cli/security/permission-mode',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ mode }),
      });
      assert.equal(
        setRes.status,
        200,
        `Setting global permission mode "${mode}" must succeed`,
      );
      const state = setRes.json<CliPermissionModeState>();
      assert.equal(state.configured, mode);
      assert.equal(state.effective, mode);

      const getRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/security/permission-mode',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      });
      assert.equal(getRes.status, 200);
      assert.deepEqual(getRes.json<CliPermissionModeState>(), {
        configured: mode,
        effective: mode,
      });
    }

    // Invalid mode & invalid conversationId must return 400
    const badModeRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/security/permission-mode',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ mode: 'super-admin' }),
    });
    assert.equal(badModeRes.status, 400);

    const badConvRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/security/permission-mode?conversationId=miniapp%3A__proto__',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(badConvRes.status, 400);

    // R1 [ERROR 0a6acaeece34]: Per-conversation setPermissionMode must be rejected (400), never silently stored as a fake override
    const convSetRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/security/permission-mode',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        mode: 'bypassPermissions',
        conversationId: 'bunny',
      }),
    });
    assert.equal(
      convSetRes.status,
      400,
      'Per-conversation setPermissionMode must return 400 CONVERSATION_PERMISSION_MODE_UNSUPPORTED',
    );
    assert.ok(
      convSetRes.body.includes('CONVERSATION_PERMISSION_MODE_UNSUPPORTED'),
      'Rejection must report CONVERSATION_PERMISSION_MODE_UNSUPPORTED',
    );

    // Querying with conversationId honestly returns the active global mode
    const convGetRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/security/permission-mode?conversationId=bunny',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(convGetRes.status, 200);
    assert.deepEqual(convGetRes.json<CliPermissionModeState>(), {
      configured: 'auto',
      effective: 'auto',
    });

    // Global mode remains 'auto'
    const globalCheckRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/security/permission-mode',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.deepEqual(globalCheckRes.json<CliPermissionModeState>(), {
      configured: 'auto',
      effective: 'auto',
    });
    pass(
      'All 5 permission modes (global enforcement, conversation override rejection & validation) verified',
    );

    // 2. Pending permissions & strict allowAlways enforcement + cross-session rule persistence
    const liveHost = server1.engine.getLiveRuntimeHost();
    assert.ok(liveHost, 'Live runtime host must exist');
    const permCtx = liveHost.host.apiHost.permissionRouteContext();

    // 2a. Negative case: allowAlwaysSupported === false MUST reject allowAlways (never downgrade to allowOnce)
    const nonPersistAsk = permCtx.approvalService.begin({
      sessionId: 'sess-p1b-non-persist',
      turnId: 'turn-p1b-1',
      agentName: 'bunny',
      toolName: 'bash',
      ruleContents: [],
      reason: 'Sensitive shell command cannot be permanently allowlisted',
    });
    const nonPersistOptsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: `/v1/cli/security/permissions/${encodeURIComponent(nonPersistAsk.requestId)}/options`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(nonPersistOptsRes.status, 200);
    assert.deepEqual(nonPersistOptsRes.json<CliPermissionOptions>(), {
      requestId: nonPersistAsk.requestId,
      allowAlwaysSupported: false,
    });

    const rejectAllowAlwaysRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: `/v1/cli/security/permissions/${encodeURIComponent(nonPersistAsk.requestId)}/reply`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ decision: 'allowAlways' }),
    });
    assert.equal(
      rejectAllowAlwaysRes.status,
      400,
      'allowAlways must be rejected with 400 when allowAlwaysSupported is false (never downgraded to allowOnce)',
    );
    assert.ok(
      rejectAllowAlwaysRes.body.includes('ALLOW_ALWAYS_NOT_SUPPORTED'),
      'Rejection error code must clearly report ALLOW_ALWAYS_NOT_SUPPORTED',
    );
    // Request must STILL be pending in upstream ApprovalService
    assert.ok(
      permCtx.approvalService
        .listPending()
        .some((p) => p.requestId === nonPersistAsk.requestId),
      'Rejected allowAlways must leave the request pending',
    );

    const allowOnceRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: `/v1/cli/security/permissions/${encodeURIComponent(nonPersistAsk.requestId)}/reply`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ decision: 'allowOnce' }),
    });
    assert.equal(allowOnceRes.status, 204);
    assert.equal(await nonPersistAsk.promise, 'allowOnce');

    // Replying again to the resolved request must fail (404/409, never 204)
    const doubleReplyRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: `/v1/cli/security/permissions/${encodeURIComponent(nonPersistAsk.requestId)}/reply`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ decision: 'deny' }),
    });
    assert.ok(
      doubleReplyRes.status === 404 || doubleReplyRes.status === 409,
      `Re-replying resolved permission must return 404 or 409; got ${doubleReplyRes.status}`,
    );

    // 2b. Positive case: allowAlwaysSupported === true persists global rule usable by brand-new session
    const persistAsk = permCtx.approvalService.begin({
      sessionId: 'sess-p1b-persist-origin',
      turnId: 'turn-p1b-2',
      agentName: 'bunny',
      toolName: 'read',
      ruleContents: ['*'],
      ruleMatchers: [{ kind: 'tool' }],
      reason: 'Read files in workspace',
    });
    const persistOptsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: `/v1/cli/security/permissions/${encodeURIComponent(persistAsk.requestId)}/options`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(persistOptsRes.status, 200);
    assert.deepEqual(persistOptsRes.json<CliPermissionOptions>(), {
      requestId: persistAsk.requestId,
      allowAlwaysSupported: true,
    });

    const allowAlwaysRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: `/v1/cli/security/permissions/${encodeURIComponent(persistAsk.requestId)}/reply`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ decision: 'allowAlways' }),
    });
    assert.equal(allowAlwaysRes.status, 204);
    assert.equal(await persistAsk.promise, 'allowAlways');

    // Verify persisted allowAlways rule is visible via listRules() and enforced for a brand-new session
    const rulesAfterAllowAlways = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/security/rules',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliPermissionRules>();
    assert.ok(
      rulesAfterAllowAlways.rules.some(
        (r) =>
          r.effect === 'allow' &&
          r.target.kind === 'tool' &&
          r.target.toolName === 'read' &&
          r.editable,
      ),
      'allowAlways must persist a global editable rule visible via GET /v1/cli/security/rules',
    );
    const newSessionDecision = await permCtx.permissionRules.check({
      toolName: 'read',
      input: { path: path.join(grantedFolderPath, 'hello.txt') },
      mode: 'default',
      sessionId: 'sess-p1b-brand-new-session',
    });
    assert.equal(
      newSessionDecision.behavior,
      'allow',
      'Persisted allowAlways rule must take effect in a subsequent brand-new session',
    );
    pass(
      'Pending permission allowAlways gating (reject unsupported, persist supported, enforce on new session) verified',
    );

    // 3. Persistent permission rules CRUD, expectedRevision 409, managed read-only, folder grant/revoke linkage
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
        folder: { id: 'folder-p1b-1', kind: 'folder', name: 'Workspace Docs' },
        path: grantedFolderPath,
        access: 'read-write',
      }),
    });
    assert.equal(grantRes.status, 200);

    const rulesRes0 = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/security/rules',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(rulesRes0.status, 200);
    const rules0 = rulesRes0.json<CliPermissionRules>();
    const managedRule = rules0.rules.find(
      (r) =>
        r.source === 'managed' &&
        r.target.toolName === 'managed_dangerous_tool',
    );
    assert.ok(
      managedRule,
      'Seeded managed rule must appear in GET /v1/cli/security/rules',
    );
    assert.equal(
      managedRule.editable,
      false,
      'Managed rule must be read-only (editable: false)',
    );

    // Create a user tool rule (ask on web_fetch)
    const createToolRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'create',
        expectedRevision: rules0.revision,
        rule: {
          effect: 'ask',
          target: { kind: 'tool', toolName: 'web_fetch' },
        },
      }),
    });
    assert.equal(createToolRes.status, 200);
    const rules1 = createToolRes.json<CliPermissionRules>();
    assert.notEqual(
      rules1.revision,
      rules0.revision,
      'Creating a rule must advance revision',
    );
    const createdToolRule = rules1.rules.find(
      (r) =>
        r.target.kind === 'tool' &&
        r.target.toolName === 'web_fetch' &&
        r.effect === 'ask',
    );
    assert.ok(createdToolRule, 'Created tool rule must be present');
    assert.equal(createdToolRule.source, 'user');
    assert.equal(createdToolRule.editable, true);

    // Stale expectedRevision must return 409 CONFLICT
    const staleRevRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'create',
        expectedRevision: rules0.revision,
        rule: {
          effect: 'deny',
          target: { kind: 'tool', toolName: 'web_search' },
        },
      }),
    });
    assert.equal(
      staleRevRes.status,
      409,
      'Stale expectedRevision must return 409 REVISION_CONFLICT',
    );

    // Managed rule update & delete must be rejected with 403 RULE_NOT_EDITABLE
    const editManagedRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'update',
        expectedRevision: rules1.revision,
        id: managedRule.id,
        rule: {
          effect: 'allow',
          target: { kind: 'tool', toolName: 'managed_dangerous_tool' },
        },
      }),
    });
    assert.equal(
      editManagedRes.status,
      403,
      'Updating managed rule must return 403',
    );

    const deleteManagedRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'delete',
        expectedRevision: rules1.revision,
        id: managedRule.id,
      }),
    });
    assert.equal(
      deleteManagedRes.status,
      403,
      'Deleting managed rule must return 403',
    );

    // Unauthorized folderId in folder rule must return 403 FOLDER_NOT_AUTHORIZED
    const unauthFolderRuleRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'create',
        expectedRevision: rules1.revision,
        rule: {
          effect: 'allow',
          target: {
            kind: 'folder',
            toolName: 'write',
            folderId: 'folder-not-granted',
          },
        },
      }),
    });
    assert.equal(
      unauthFolderRuleRes.status,
      403,
      'Unauthorized folderId must return 403',
    );

    // Create valid workspace folder rule pointing to authorized folderId (zero raw path in response).
    // Use `glob` (not seeded by acceptEdits) to prove strict inside-folder vs outside-folder matching.
    const createFolderRuleRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'create',
        expectedRevision: rules1.revision,
        rule: {
          effect: 'allow',
          target: {
            kind: 'folder',
            toolName: 'glob',
            folderId: 'folder-p1b-1',
          },
        },
      }),
    });
    assert.equal(createFolderRuleRes.status, 200);
    assert.ok(
      !createFolderRuleRes.body.includes(grantedFolderPath) &&
        !createFolderRuleRes.body.includes(
          grantedFolderPath.replaceAll('\\', '/'),
        ),
      'Permission rules response must NEVER leak raw host filesystem paths',
    );
    const rules2 = createFolderRuleRes.json<CliPermissionRules>();
    const createdFolderRule = rules2.rules.find(
      (r) =>
        r.target.kind === 'folder' &&
        r.target.folderId === 'folder-p1b-1' &&
        r.target.toolName === 'glob',
    );
    assert.ok(
      createdFolderRule,
      'Created folder rule must project with folderId',
    );
    assert.equal(createdFolderRule.source, 'workspace');
    assert.equal(createdFolderRule.editable, true);

    // Update user tool rule (ask -> deny)
    const updateToolRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'update',
        expectedRevision: rules2.revision,
        id: createdToolRule.id,
        rule: {
          effect: 'deny',
          target: { kind: 'tool', toolName: 'web_fetch' },
        },
      }),
    });
    assert.equal(updateToolRes.status, 200);
    const rules3 = updateToolRes.json<CliPermissionRules>();
    assert.ok(
      rules3.rules.some(
        (r) =>
          r.target.kind === 'tool' &&
          r.target.toolName === 'web_fetch' &&
          r.effect === 'deny',
      ),
      'Updated tool rule must reflect new effect "deny"',
    );
    assert.ok(
      !rules3.rules.some(
        (r) =>
          r.target.kind === 'tool' &&
          r.target.toolName === 'web_fetch' &&
          r.effect === 'ask',
      ),
      'Superseded "ask" tool rule must be removed on update',
    );

    // R1 [WARNING d3d7c8dbe996]: Read-only folder grant must reject write/execute allow rules (403)
    // and restrict read-compatible allow rules to `actions: ['read']` only.
    const readOnlyFolderPath = path.join(runRoot, 'authorized-readonly-folder');
    mkdirSync(readOnlyFolderPath, { recursive: true });
    const grantRoRes = await rawHttpRequest({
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
        folder: { id: 'folder-p1b-ro', kind: 'folder', name: 'ReadOnly Docs' },
        path: readOnlyFolderPath,
        access: 'read',
      }),
    });
    assert.equal(grantRoRes.status, 200);

    const roWriteRuleRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'create',
        expectedRevision: rules3.revision,
        rule: {
          effect: 'allow',
          target: {
            kind: 'folder',
            toolName: 'write',
            folderId: 'folder-p1b-ro',
          },
        },
      }),
    });
    assert.equal(
      roWriteRuleRes.status,
      403,
      'Read-only folder grant must reject allow rule for write tool with 403 FOLDER_READ_ONLY',
    );
    assert.ok(roWriteRuleRes.body.includes('FOLDER_READ_ONLY'));

    const roReadRuleRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'create',
        expectedRevision: rules3.revision,
        rule: {
          effect: 'allow',
          target: {
            kind: 'folder',
            toolName: 'grep',
            folderId: 'folder-p1b-ro',
          },
        },
      }),
    });
    assert.equal(roReadRuleRes.status, 200);
    const rawGlobalRulesAfterRo = await permCtx.permissionRules.listRules({
      source: 'global',
    });
    const storedRoRule = rawGlobalRulesAfterRo.find(
      (r) =>
        r.ruleValue.toolName === 'grep' &&
        r.ruleValue.matcher?.kind === 'path' &&
        r.ruleValue.matcher.pattern
          .toLowerCase()
          .includes('authorized-readonly-folder'),
    );
    assert.ok(storedRoRule && storedRoRule.ruleValue.matcher?.kind === 'path');
    assert.deepEqual(
      storedRoRule.ruleValue.matcher.actions,
      ['read'],
      'Read-only folder allow rule must be restricted strictly to actions: ["read"]',
    );

    // Verify folder rule is genuinely enforced by upstream LocalPermissionRuleStore
    const insideFolderCheck = await permCtx.permissionRules.check({
      toolName: 'glob',
      input: { path: path.join(grantedFolderPath, 'sub', 'doc.md') },
      mode: 'default',
      sessionId: 'sess-p1b-folder-check',
    });
    assert.equal(
      insideFolderCheck.behavior,
      'allow',
      'Folder rule must allow glob inside granted folder',
    );
    const outsideFolderCheck = await permCtx.permissionRules.check({
      toolName: 'glob',
      input: { path: path.join(outsideFolderPath, 'doc.md') },
      mode: 'default',
      sessionId: 'sess-p1b-folder-check',
    });
    assert.equal(
      outsideFolderCheck.behavior,
      'ask',
      'Folder rule must NOT allow glob outside granted folder',
    );
    pass(
      'Permission rules CRUD, expectedRevision 409, managed read-only, read-only folder restriction & zero raw path leak verified',
    );

    // 4. Cross-platform honest sandbox (Windows disabled/unsupported, invalid domain/folder rejection)
    const initialSandboxRes = await rawHttpRequest({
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
    assert.equal(initialSandboxRes.status, 200);
    const initialSandbox = initialSandboxRes.json<CliSandboxStatus>();
    assert.equal(initialSandbox.platform, 'win32');
    assert.equal(initialSandbox.state, 'disabled');
    assert.equal(initialSandbox.configured.enabled, false);

    // Invalid deniedDomain must return 400
    for (const badDomain of [
      'https://evil.com/path',
      'foo*bar.com',
      'example.com:99999',
      'not a domain',
    ]) {
      const badDomainRes = await rawHttpRequest({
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
          network: {
            mode: 'deny',
            deniedDomains: [badDomain],
          },
          localAccess: 'restricted',
        } satisfies CliSandboxConfig),
      });
      assert.equal(
        badDomainRes.status,
        400,
        `Invalid sandbox deniedDomain "${badDomain}" must be rejected with 400`,
      );
    }

    // Unauthorized folderId in sandbox denyRead/denyWrite must return 403
    const badSandboxFolderRes = await rawHttpRequest({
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
          mode: 'workspace_write',
          denyReadFolderIds: ['folder-never-granted'],
          denyWriteFolderIds: [],
        },
        network: { mode: 'allow_all', deniedDomains: [] },
        localAccess: 'open',
      } satisfies CliSandboxConfig),
    });
    assert.equal(
      badSandboxFolderRes.status,
      403,
      'Unauthorized folderId in sandbox denyReadFolderIds must return 403',
    );

    // Valid sandbox enable on Windows MUST honestly return `unsupported` (NEVER `enforced`!)
    const enabledSandboxConfig: CliSandboxConfig = {
      enabled: true,
      filesystem: {
        mode: 'delete_guard',
        denyReadFolderIds: [],
        denyWriteFolderIds: ['folder-p1b-1'],
      },
      network: {
        mode: 'deny',
        deniedDomains: ['example.com', '*.internal.local:8443'],
      },
      localAccess: 'restricted',
    };
    const enableSandboxRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/security/sandbox',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify(enabledSandboxConfig),
    });
    assert.equal(enableSandboxRes.status, 200);
    assert.ok(
      !enableSandboxRes.body.includes(grantedFolderPath) &&
        !enableSandboxRes.body.includes(
          grantedFolderPath.replaceAll('\\', '/'),
        ),
      'Sandbox response must NEVER leak raw host paths',
    );
    const enabledSandbox = enableSandboxRes.json<CliSandboxStatus>();
    assert.equal(enabledSandbox.platform, 'win32');
    assert.equal(
      enabledSandbox.state,
      'unsupported',
      'Windows host MUST honestly report state: "unsupported" when sandbox is enabled (never "enforced")',
    );
    assert.ok(
      enabledSandbox.state === 'unsupported' &&
        enabledSandbox.reason.length > 10,
      'Unsupported sandbox status must include a clear human-readable reason',
    );
    assert.deepEqual(enabledSandbox.configured, enabledSandboxConfig);
    pass(
      'Windows honest sandbox (disabled / unsupported, domain & folderId validation, zero fake enforcement) verified',
    );

    // 5. Restart persistence + folder revocation cleanup + delete rule + ~/.minimax zero-touch
    await server1.close();
    server1 = undefined;

    server2 = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
      platform: 'win32',
    });

    // Mode survives restart
    const restartedGlobalMode = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/security/permission-mode',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliPermissionModeState>();
    assert.deepEqual(restartedGlobalMode, {
      configured: 'auto',
      effective: 'auto',
    });

    const restartedConvMode = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/security/permission-mode?conversationId=bunny',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliPermissionModeState>();
    assert.deepEqual(restartedConvMode, {
      configured: 'auto',
      effective: 'auto',
    });

    // Rules survive restart
    const restartedRules = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/security/rules',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliPermissionRules>();
    assert.ok(
      restartedRules.rules.some(
        (r) =>
          r.target.kind === 'tool' &&
          r.target.toolName === 'web_fetch' &&
          r.effect === 'deny',
      ),
      'Updated user tool rule must survive Core restart',
    );
    assert.ok(
      restartedRules.rules.some(
        (r) =>
          r.target.kind === 'folder' &&
          r.target.folderId === 'folder-p1b-1' &&
          r.target.toolName === 'glob',
      ),
      'Workspace folder rule must survive Core restart',
    );

    // Sandbox config survives restart and stays honestly `unsupported`
    const restartedSandbox = (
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
    assert.equal(restartedSandbox.state, 'unsupported');
    assert.deepEqual(restartedSandbox.configured, enabledSandboxConfig);

    // R1 [WARNING 8a51ecb6e60b] + Gemini: seed a nested subpath glob rule `<grantedFolderPath>/**/sub/*.txt`
    // and an external path rule `<outsideFolderPath>/**` before revoking `folder-p1b-1`.
    const liveHost2 = server2.engine.getLiveRuntimeHost();
    assert.ok(liveHost2);
    const permCtx2 = liveHost2.host.apiHost.permissionRouteContext();
    const grantedPosix = grantedFolderPath.split(path.sep).join('/');
    const outsidePosix = outsideFolderPath.split(path.sep).join('/');
    const nestedGlobPattern = `${grantedPosix}/**/sub/*.txt`;
    const externalPathPattern = `${outsidePosix}/**`;
    await permCtx2.permissionRules.applyUpdate({
      type: 'addRules',
      source: 'global',
      destination: 'global',
      behavior: 'allow',
      rules: [
        {
          tool_name: 'read',
          matcher: {
            kind: 'path',
            pattern: nestedGlobPattern,
            actions: ['read'],
          },
        },
        {
          tool_name: 'list',
          matcher: {
            kind: 'path',
            pattern: externalPathPattern,
            actions: ['read'],
          },
        },
      ],
    });
    // External unmatched path rule must be projected as read-only (`editable: false`)
    const rulesWithExternal = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/security/rules',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliPermissionRules>();
    const externalListRule = rulesWithExternal.rules.find(
      (r) =>
        r.target.kind === 'tool' &&
        r.target.toolName === 'list' &&
        r.editable === false,
    );
    assert.ok(
      externalListRule,
      'External unmatched path rule must be projected as editable: false so users cannot blindly mutate hidden paths',
    );
    const deleteExternalRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server2.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server2.ownerToken,
        server2.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'delete',
        expectedRevision: rulesWithExternal.revision,
        id: externalListRule.id,
      }),
    });
    assert.equal(
      deleteExternalRes.status,
      403,
      'Deleting read-only external path rule must return 403',
    );

    // Downgrading `folder-p1b-1` from read-write -> read must tighten its `glob` rule to actions: ['read']
    const downgradeRes = await rawHttpRequest({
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
        folder: { id: 'folder-p1b-1', kind: 'folder', name: 'Workspace Docs' },
        path: grantedFolderPath,
        access: 'read',
      }),
    });
    assert.equal(downgradeRes.status, 200);
    const rawAfterDowngrade = await permCtx2.permissionRules.listRules({
      source: 'global',
    });
    const downgradedGlobRule = rawAfterDowngrade.find(
      (r) =>
        r.ruleValue.toolName === 'glob' &&
        r.ruleValue.matcher?.kind === 'path' &&
        r.ruleValue.matcher.pattern
          .toLowerCase()
          .includes('authorized-workspace-folder'),
    );
    assert.ok(
      downgradedGlobRule &&
        downgradedGlobRule.ruleValue.matcher?.kind === 'path',
    );
    assert.deepEqual(
      downgradedGlobRule.ruleValue.matcher.actions,
      ['read'],
      'Downgrading folder grant to read must tighten existing allow rule actions to ["read"]',
    );

    // Revoking folder cleans up root workspace rule, nested `/**/sub/*.txt` rule AND sandbox denyWriteFolderIds
    const revokeRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server2.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(
        server2.ownerToken,
        server2.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ kind: 'revoke-folder', folderId: 'folder-p1b-1' }),
    });
    assert.equal(revokeRes.status, 200);

    const rawAfterRevoke = await permCtx2.permissionRules.listRules({
      source: 'global',
    });
    assert.ok(
      !rawAfterRevoke.some(
        (r) =>
          r.ruleValue.matcher?.kind === 'path' &&
          r.ruleValue.matcher.pattern === nestedGlobPattern,
      ),
      'Revoking a folder must also remove nested subpath glob rules like /folder/**/sub/*.txt',
    );
    assert.ok(
      rawAfterRevoke.some(
        (r) =>
          r.ruleValue.matcher?.kind === 'path' &&
          r.ruleValue.matcher.pattern === externalPathPattern,
      ),
      'Revoking a folder must NOT remove unrelated external path rules',
    );

    const rulesAfterRevoke = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/security/rules',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliPermissionRules>();
    assert.ok(
      !rulesAfterRevoke.rules.some(
        (r) =>
          r.target.kind === 'folder' && r.target.folderId === 'folder-p1b-1',
      ),
      'Revoking a folder must remove its associated workspace permission rule',
    );

    const sandboxAfterRevoke = (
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
    assert.deepEqual(
      sandboxAfterRevoke.configured.filesystem.denyWriteFolderIds,
      [],
      'Revoking a folder must strip its folderId from sandbox denyWriteFolderIds',
    );

    // Delete the editable user tool rule cleanly
    const webFetchRule = rulesAfterRevoke.rules.find(
      (r) => r.target.kind === 'tool' && r.target.toolName === 'web_fetch',
    );
    assert.ok(webFetchRule);
    const deleteToolRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server2.port,
      method: 'POST',
      path: '/v1/cli/security/rules/change',
      headers: authHeaders(
        server2.ownerToken,
        server2.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        kind: 'delete',
        expectedRevision: rulesAfterRevoke.revision,
        id: webFetchRule.id,
      }),
    });
    assert.equal(deleteToolRes.status, 200);
    assert.ok(
      !deleteToolRes
        .json<CliPermissionRules>()
        .rules.some((r) => r.id === webFetchRule.id),
      'Deleted rule must no longer appear in rule list',
    );

    // Disabling sandbox returns state: 'disabled'
    const disableSandboxRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server2.port,
      method: 'PUT',
      path: '/v1/cli/security/sandbox',
      headers: authHeaders(
        server2.ownerToken,
        server2.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        ...sandboxAfterRevoke.configured,
        enabled: false,
      } satisfies CliSandboxConfig),
    });
    assert.equal(disableSandboxRes.status, 200);
    assert.equal(disableSandboxRes.json<CliSandboxStatus>().state, 'disabled');
    pass(
      'Restart persistence, folder revocation cleanup (rules + sandbox) & rule deletion verified',
    );

    // 6. Verified adapter enforcement branch (macOS srt-macos adapter explicitly confirms enforced)
    const enforcedDir = path.join(runRoot, 'enforced-adapter-run');
    mkdirSync(enforcedDir, { recursive: true });
    const mockMacAdapter: CliSandboxEnforcementAdapter = {
      async applyConfig(config) {
        if (!config.enabled)
          return { platform: 'darwin', configured: config, state: 'disabled' };
        return {
          platform: 'darwin',
          configured: config,
          state: 'enforced',
          backend: 'srt-macos',
          effective: {
            ...config,
            network: { mode: 'allow_all', deniedDomains: [] },
          },
        };
      },
      async getStatus(config) {
        return this.applyConfig(config);
      },
    };
    enforcedServer = await startCoreServer({
      dataDir: enforcedDir,
      runtimeMode: 'offline',
      enableLiveMcp: false,
      writeIpcFile: false,
      platform: 'darwin',
      sandboxAdapter: mockMacAdapter,
    });
    const enforcedRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: enforcedServer.port,
      method: 'PUT',
      path: '/v1/cli/security/sandbox',
      headers: authHeaders(
        enforcedServer.ownerToken,
        enforcedServer.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        enabled: true,
        filesystem: {
          mode: 'read_only',
          denyReadFolderIds: [],
          denyWriteFolderIds: [],
        },
        network: { mode: 'deny', deniedDomains: ['blocked.example'] },
        localAccess: 'restricted',
      } satisfies CliSandboxConfig),
    });
    assert.equal(enforcedRes.status, 200);
    const enforcedStatus = enforcedRes.json<CliSandboxStatus>();
    assert.equal(enforcedStatus.state, 'enforced');
    assert.equal(enforcedStatus.backend, 'srt-macos');
    assert.equal(enforcedStatus.effective.filesystem.mode, 'read_only');

    // Verify ~/.minimax was completely untouched
    const homeMinimaxAfter = existsSync(homeMinimaxDir)
      ? statSync(homeMinimaxDir).mtimeMs
      : null;
    assert.equal(
      homeMinimaxAfter,
      homeMinimaxBefore,
      '~/.minimax must remain completely untouched by P1-B security verification',
    );
    pass(
      'Adapter-confirmed enforced sandbox branch & ~/.minimax zero-touch isolation verified',
    );

    console.log(
      `\n[tiny-bunny] P1-B security & sandbox verification PASSED (${checks.length} check groups).`,
    );
  } finally {
    await server1?.close().catch(() => undefined);
    await server2?.close().catch(() => undefined);
    await enforcedServer?.close().catch(() => undefined);
    if (!cliOptions.keepDataDir) {
      try {
        rmSync(runRoot, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // best-effort cleanup (Windows may retain transient SQLite handle until exit)
      }
    }
  }
}

const parsedArgs = parseVerifyArgs(process.argv.slice(2));
// Strip `--data-dir` from `process.argv` after parsing so `@mavis/config`'s `cliArgValue('data-dir')`
// never overrides per-server isolated `MINIMAX_DATA_DIR` values across multi-server checks.
const strippedArgv: string[] = process.argv.slice(0, 2);
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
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
runP1SecurityVerify(parsedArgs)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n[tiny-bunny] P1-B security verification FAILED:', error);
    process.exit(1);
  });
