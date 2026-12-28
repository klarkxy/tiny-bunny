import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  SwarmAddMemberResult,
  SwarmDetail,
  SwarmMember,
  SwarmMemberModelResult,
  SwarmWorkspaceCleanupResult,
} from '@tiny-bunny/shared-contract';
import { assertSafeIsolatedDataDir, resolveIsolatedDataDir } from './data-dir.js';
import { startCoreServer } from './server/http-server.js';

interface RawHttpResponse {
  readonly status: number;
  readonly body: string;
  json<T>(): T;
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: {
          Host: `127.0.0.1:${options.port}`,
          ...(options.body !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(options.body, 'utf8')),
              }
            : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body,
            json<T>() {
              return JSON.parse(body) as T;
            },
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function authHeaders(token: string, port: number): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Origin: `http://127.0.0.1:${port}`,
  };
}

function initTempGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'swarm-verify@tiny-bunny.local'], {
    cwd: repoDir,
    stdio: 'ignore',
    windowsHide: true,
  });
  execFileSync('git', ['config', 'user.name', 'Swarm Verify'], {
    cwd: repoDir,
    stdio: 'ignore',
    windowsHide: true,
  });
  writeFileSync(path.join(repoDir, 'README.md'), '# Temp Swarm Test Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
}

function resolveVerifyWorkspace(explicitDir?: string): string {
  const externalDir =
    explicitDir?.trim() ||
    process.env.TINY_BUNNY_DATA_DIR?.trim() ||
    process.env.MINIMAX_DATA_DIR?.trim();
  const parentDir = externalDir
    ? assertSafeIsolatedDataDir(externalDir)
    : path.dirname(resolveIsolatedDataDir(undefined, 'swarm-p0-base'));
  mkdirSync(parentDir, { recursive: true });
  return assertSafeIsolatedDataDir(mkdtempSync(path.join(parentDir, 'swarm-p0-run-')));
}

export async function runSwarmP0Verify(
  cliOptions: { readonly dataDir?: string; readonly keepDataDir?: boolean } = {},
): Promise<void> {
  const runRoot = resolveVerifyWorkspace(cliOptions.dataDir);
  const dataDir = path.join(runRoot, 'core-data');
  const tempGitRepo = path.join(runRoot, 'temp-git-repo');
  const tempNonGitDir = path.join(runRoot, 'temp-non-git-dir');
  const worktreeBaseRoot = path.join(runRoot, 'worktrees');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(tempNonGitDir, { recursive: true });
  initTempGitRepo(tempGitRepo);

  const homeMinimaxDir = path.join(homedir(), '.minimax');
  const homeMinimaxBefore = existsSync(homeMinimaxDir) ? statSync(homeMinimaxDir).mtimeMs : null;

  // Seed two dummy local models so live runtime starts deterministically with zero external network.
  writeFileSync(
    path.join(dataDir, 'config.yaml'),
    [
      'defaultModel: custom_provider:local-p0/model-alpha',
      'custom_provider:',
      '  local-p0:',
      '    enabled: true',
      '    name: Local Swarm P0 Stub',
      '    api: openai-completions',
      '    options:',
      '      baseURL: http://127.0.0.1:1/v1',
      '      apiKey: local-p0-key',
      '    models:',
      '      model-alpha:',
      '        name: Alpha Model',
      '      model-beta:',
      '        name: Beta Model',
      '',
    ].join('\n'),
    'utf8',
  );

  let server1: Awaited<ReturnType<typeof startCoreServer>> | undefined;
  let server2: Awaited<ReturnType<typeof startCoreServer>> | undefined;
  const checks: string[] = [];
  const pass = (label: string) => {
    checks.push(label);
    console.log(`[PASS] ${label}`);
  };

  try {
    server1 = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      defaultWorkspaceDir: tempGitRepo,
      swarmWorktreeBaseRoot: worktreeBaseRoot,
      swarmMonitorOptions: { intervalMs: 0 },
      writeIpcFile: false,
    });
    assert.equal(server1.engine.isLiveRuntimeActive, true, 'Live runtime must start for Swarm P0 verify');
    const liveHost = server1.engine.getLiveRuntimeHost();
    assert.ok(liveHost, 'Live runtime host must be present');

    // Stub sendMessage so background coordinator/worker turns settle deterministically offline.
    const capturedTurns: Array<{ readonly sessionId: string; readonly content: string }> = [];
    liveHost.cliService.sendMessage = (async (req: { id: string; content?: string }) => {
      capturedTurns.push({ sessionId: req.id, content: req.content ?? '' });
      return {
        ok: true as const,
        source: (async function* () {
          yield {
            dataJson: JSON.stringify({
              type: 'agent_message',
              agent_message: { role: 'assistant', content: `Stubbed turn OK for ${req.id}` },
            }),
          };
          yield { dataJson: '[DONE]' };
        })(),
      };
    }) as typeof liveHost.cliService.sendMessage;

    // 1. Canonical Swarm role templates registered without altering existing roles
    const tiers = liveHost.capabilityTiers;
    assert.ok(tiers?.roles.planner && tiers?.roles.workerLite && tiers?.roles.workerFull);
    assert.ok(
      tiers?.swarmRoles?.coordinator && tiers?.swarmRoles?.worker && tiers?.swarmRoles?.readonly,
      'Swarm role templates must be registered',
    );
    const readonlyMd = readFileSync(tiers.swarmRoles.readonly.agentFilePath, 'utf8');
    assert.match(readonlyMd, /"swarm"/u);
    assert.match(readonlyMd, /"board"/u);
    assert.match(readonlyMd, /disallowedTools:/u);
    const plannerMd = readFileSync(tiers.roles.planner.agentFilePath, 'utf8');
    assert.doesNotMatch(plannerMd, /"swarm"/u, 'Existing planner role must remain unaltered');
    pass('1. Swarm role templates registered (swarm-coordinator/worker/readonly) with existing roles untouched');

    // 2. U7/U8 Host tool contributor scoping & synthetic capture
    const contributor = server1.engine.swarm.getHostToolContributor();
    const bunnySessionId = server1.engine.getBunnyRuntimeSessionId();
    assert.ok(bunnySessionId, 'Bunny main session ID must exist');
    const bunnyTools = await contributor({
      sessionId: bunnySessionId,
      turnId: 'turn-1',
      agentName: 'bunny',
      workspaceDir: tempGitRepo,
    });
    assert.deepEqual(
      bunnyTools.map((t) => t.def.name),
      ['swarm'],
      'Bunny Turn 1 must receive the host-contributed swarm tool',
    );
    const captureTools = await contributor({
      sessionId: 'session-agent-capture:swarm-worker',
      turnId: 'session-agent-capture:swarm-worker',
      agentName: 'swarm-worker',
      workspaceDir: tempGitRepo,
    });
    assert.deepEqual(
      captureTools.map((t) => t.def.name),
      ['swarm', 'board'],
      'Synthetic capability capture for swarm roles must receive [swarm, board]',
    );
    const workerLiteTools = await contributor({
      sessionId: 'unrelated-worker-lite-session',
      turnId: 'turn-1',
      agentName: 'worker-lite',
      workspaceDir: tempGitRepo,
    });
    assert.deepEqual(workerLiteTools, [], 'Unrelated worker-lite sessions must receive no Swarm tools');
    pass('2. U7/U8 hostToolContributor scoping (Bunny Turn-1 swarm, Swarm roles [swarm, board], synthetic capture)');

    // 3. U6/U7 Bunny -> Coordinator Role-Migration Fork (real upstream forkTrustedAgentConversation)
    const startRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/swarms',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        goal: 'Implement and verify feature X',
        title: 'P0 Swarm Fork Check',
        sourceConversationId: 'bunny',
        workspacePath: tempGitRepo,
      }),
    });
    assert.equal(startRes.status, 200, `Expected 200 on POST /v1/swarms, got ${startRes.status}: ${startRes.body}`);
    const swarm = startRes.json<SwarmDetail>();
    assert.equal(swarm.coordinatorMode, 'fork');
    const coordRow = server1.engine.swarm.store.getMember(swarm.coordinatorMemberId);
    assert.ok(coordRow?.runtimeSessionId, 'Coordinator must have a forked hidden runtimeSessionId');
    assert.notEqual(
      coordRow.runtimeSessionId,
      bunnySessionId,
      'Bunny Swarm coordinator must fork into a separate hidden session, never hijack Bunny main session',
    );
    const coordInfo = await liveHost.cliService.getSession({ id: coordRow.runtimeSessionId });
    assert.equal(coordInfo.session?.agentName, 'swarm-coordinator');
    assert.equal(
      server1.engine.swarm.isSwarmHiddenRuntimeSessionId(coordRow.runtimeSessionId),
      true,
      'Forked Swarm coordinator session must be hidden from visible session lists',
    );
    await server1.engine.swarm.waitForIdle(swarm.id, 10_000);
    pass('3. U6/U7 Bunny -> hidden swarm-coordinator fork verified with role isolation');

    // 4. Identity anti-spoofing, @all guard, and strict worker-helper ownership enforcement
    const addWorkersRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'alpha',
        brief: 'Own file A',
        role: 'worker',
        workspace: 'inherit',
      }),
    });
    assert.equal(addWorkersRes.status, 200, addWorkersRes.body);
    const alpha = addWorkersRes.json<SwarmAddMemberResult>().members[0]!;
    const alphaRow = server1.engine.swarm.store.getMember(alpha.id)!;
    assert.ok(alphaRow.runtimeSessionId);

    const addBetaRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'beta',
        brief: 'Inspect file A read-only',
        role: 'readonly',
        workspace: 'inherit',
      }),
    });
    assert.equal(addBetaRes.status, 200, addBetaRes.body);
    const beta = addBetaRes.json<SwarmAddMemberResult>().members[0]!;
    await server1.engine.swarm.waitForIdle(swarm.id, 10_000);

    const alphaTools = await contributor({
      sessionId: alphaRow.runtimeSessionId,
      turnId: 'turn-alpha',
      agentName: 'swarm-worker',
      workspaceDir: tempGitRepo,
    });
    const swarmTool = alphaTools.find((t) => t.def.name === 'swarm')!;
    const boardTool = alphaTools.find((t) => t.def.name === 'board')!;
    assert.ok(swarmTool && boardTool);

    // 4a. Spoofed sender field MUST be rejected
    const spoofRes = await boardTool.impl.execute(
      { sessionId: alphaRow.runtimeSessionId, turnId: 't-spoof' },
      { action: 'post', fromMemberId: swarm.coordinatorMemberId, text: 'spoofed!' },
    );
    assert.equal(spoofRes.isError, true, 'Spoofed fromMemberId must return tool error');
    assert.match(spoofRes.text, /IDENTITY_SPOOF_REJECTED/u);

    // 4b. Worker @all broadcast MUST be rejected
    const broadcastRes = await boardTool.impl.execute(
      { sessionId: alphaRow.runtimeSessionId, turnId: 't-all' },
      { action: 'post', text: '@all unauthorized broadcast' },
    );
    assert.equal(broadcastRes.isError, true, 'Worker @all broadcast must be rejected');
    assert.match(broadcastRes.text, /BROADCAST_FORBIDDEN/u);

    // 4c. Worker spawns its own helper, can stop/kill own helper, CANNOT stop/kill sibling beta
    const helperRes = await swarmTool.impl.execute(
      { sessionId: alphaRow.runtimeSessionId, turnId: 't-helper' },
      { action: 'add', name: 'alpha-helper', brief: 'Sub-task for alpha', role: 'readonly' },
    );
    assert.equal(Boolean(helperRes.isError), false, `Worker helper spawn failed: ${helperRes.text}`);
    const helperRow = server1.engine.swarm.store.getMemberByName(swarm.id, 'alpha-helper');
    assert.equal(helperRow?.parentMemberId, alpha.id, 'Helper parent_member_id must bind to spawning worker');

    const crossKillRes = await swarmTool.impl.execute(
      { sessionId: alphaRow.runtimeSessionId, turnId: 't-cross' },
      { action: 'kill', member: beta.name },
    );
    assert.equal(crossKillRes.isError, true, 'Worker must NOT be able to kill a sibling worker');
    assert.match(crossKillRes.text, /OWNERSHIP_VIOLATION/u);

    const ownKillRes = await swarmTool.impl.execute(
      { sessionId: alphaRow.runtimeSessionId, turnId: 't-own-kill' },
      { action: 'kill', member: 'alpha-helper' },
    );
    assert.equal(Boolean(ownKillRes.isError), false, `Worker must be able to kill own helper: ${ownKillRes.text}`);
    assert.equal(server1.engine.swarm.store.getMember(helperRow!.id)?.state, 'killed');

    // 4d. Killed/revoked member session must receive [] from hostToolContributor and cannot call swarm(action="start")
    assert.ok(helperRow?.runtimeSessionId);
    const killedTools = await contributor({
      sessionId: helperRow.runtimeSessionId,
      turnId: 't-after-kill',
      agentName: 'swarm-readonly',
      workspaceDir: tempGitRepo,
    });
    assert.deepEqual(killedTools, [], 'Killed/revoked Swarm session must not receive host tools');
    const revokedStartRes = await swarmTool.impl.execute(
      { sessionId: helperRow.runtimeSessionId, turnId: 't-revoked-start' },
      { action: 'start', goal: 'Should fail for killed session' },
    );
    assert.equal(revokedStartRes.isError, true, 'Killed/revoked session must be rejected on swarm(action="start")');
    assert.match(revokedStartRes.text, /SESSION_REVOKED/u);
    pass('4. Identity anti-spoofing, @all guard, worker-helper ownership, and killed-session revocation enforced in Core');

    // 5. Hot model switch with strict read-back verification (and explicit error on invalid model)
    await server1.engine.swarm.waitForIdle(swarm.id, 10_000);
    const modelOkRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members/${alpha.id}/model`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ model: 'custom_provider:local-p0/model-beta' }),
    });
    assert.equal(modelOkRes.status, 200, `Expected 200 on valid hot model switch: ${modelOkRes.body}`);
    const modelOk = modelOkRes.json<SwarmMemberModelResult>();
    assert.equal(modelOk.effectiveModel, 'custom_provider:local-p0/model-beta');
    assert.equal(modelOk.member.model, 'custom_provider:local-p0/model-beta');

    const modelBadRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members/${alpha.id}/model`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ model: 'custom_provider:local-p0/does-not-exist' }),
    });
    assert.notEqual(
      modelBadRes.status,
      200,
      'Invalid model switch MUST fail explicitly and never be swallowed',
    );
    pass('5. Hot model switch verified with real read-back and explicit error on invalid model');

    // 6. Share Git worktree isolation + non-Git refusal + kill retention + safe cleanup
    const nonGitSwarmRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/swarms',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ goal: 'Non-git workspace test', workspacePath: tempNonGitDir }),
    });
    assert.equal(nonGitSwarmRes.status, 200);
    const nonGitSwarm = nonGitSwarmRes.json<SwarmDetail>();
    const refuseShareRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${nonGitSwarm.id}/members`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ name: 'bad-share', brief: 'Should fail on non-git', workspace: 'share' }),
    });
    assert.equal(refuseShareRes.status, 400, 'workspace="share" on non-Git dir must be refused honestly');
    assert.match(refuseShareRes.body, /WORKSPACE_NOT_GIT/u);

    const refuseBranchRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ name: 'bad-branch', brief: 'Should refuse branch', workspace: 'branch' }),
    });
    assert.equal(refuseBranchRes.status, 400, 'workspace="branch" must be refused honestly');
    assert.match(refuseBranchRes.body, /WORKSPACE_BRANCH_UNSUPPORTED/u);

    const addShareRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'isolated-dev',
        brief: 'Edit in isolated worktree',
        role: 'worker',
        workspace: 'share',
      }),
    });
    assert.equal(addShareRes.status, 200, addShareRes.body);
    const isolatedMember = addShareRes.json<SwarmAddMemberResult>().members[0]!;
    assert.equal(isolatedMember.workspaceKind, 'share');
    assert.ok(isolatedMember.workspacePath && existsSync(isolatedMember.workspacePath));
    assert.equal(
      isolatedMember.workspacePath.startsWith(worktreeBaseRoot),
      true,
      `Share worktree must live under configured worktree root (${worktreeBaseRoot}), got ${isolatedMember.workspacePath}`,
    );
    assert.equal(
      existsSync(path.join(isolatedMember.workspacePath, 'node_modules')),
      false,
      'Must never create node_modules junction/symlink inside worktree',
    );
    await server1.engine.swarm.waitForIdle(swarm.id, 10_000);

    // Create an unmerged commit AND an uncommitted file inside the share worktree
    const committedFile = path.join(isolatedMember.workspacePath, 'feature.txt');
    writeFileSync(committedFile, 'valuable worker commit\n', 'utf8');
    execFileSync('git', ['add', 'feature.txt'], {
      cwd: isolatedMember.workspacePath,
      stdio: 'ignore',
      windowsHide: true,
    });
    execFileSync('git', ['commit', '-m', 'worker feature commit'], {
      cwd: isolatedMember.workspacePath,
      stdio: 'ignore',
      windowsHide: true,
    });
    const dirtyFile = path.join(isolatedMember.workspacePath, 'wip.txt');
    writeFileSync(dirtyFile, 'uncommitted work\n', 'utf8');

    // Kill the member: worktree MUST be retained safely, NOT deleted!
    const killShareRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members/${isolatedMember.id}/kill`,
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(killShareRes.status, 200, killShareRes.body);
    const afterKill = killShareRes.json<SwarmDetail>();
    const retainedWs = afterKill.workspaces.find((w) => w.id === isolatedMember.workspaceId)!;
    assert.equal(retainedWs.lifecycle, 'retained');
    assert.equal(retainedWs.dirty, true);
    assert.equal(retainedWs.unmergedCommits, 1);
    assert.equal(existsSync(dirtyFile), true, 'Kill MUST keep dirty/unmerged share worktree code safe on disk');

    // Cleanup without force MUST refuse dirty/unmerged worktree
    const cleanupRefused = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/workspaces/${retainedWs.id}/cleanup`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ force: false }),
    });
    assert.equal(cleanupRefused.status, 409, 'Cleanup without force must refuse dirty/unmerged worktree');
    assert.match(cleanupRefused.body, /WORKSPACE_HAS_UNMERGED_WORK/u);

    // Cleanup with force: true removes worktree cleanly
    const cleanupForced = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/workspaces/${retainedWs.id}/cleanup`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ force: true }),
    });
    assert.equal(cleanupForced.status, 200, cleanupForced.body);
    const cleanupResult = cleanupForced.json<SwarmWorkspaceCleanupResult>();
    assert.equal(cleanupResult.removed, true);
    assert.equal(cleanupResult.workspace.lifecycle, 'cleaned');
    assert.equal(existsSync(isolatedMember.workspacePath), false, 'Forced cleanup must remove worktree');

    // 6b. Failed share spawn (e.g. invalid model) must roll back orphan worktree & workspace row
    const workspacesBeforeFailedShare = server1.engine.swarm.store.listWorkspaces(swarm.id).length;
    const failedShareRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'rollback-dev',
        brief: 'Invalid model with share worktree',
        role: 'worker',
        workspace: 'share',
        model: 'custom_provider:local-p0/does-not-exist',
      }),
    });
    assert.notEqual(failedShareRes.status, 200, 'Share spawn with invalid model must fail');
    assert.equal(
      server1.engine.swarm.store.listWorkspaces(swarm.id).length,
      workspacesBeforeFailedShare,
      'Failed share spawn must roll back workspace row in SQLite',
    );
    const remainingWorktreeDirs = existsSync(worktreeBaseRoot)
      ? execFileSync('git', ['worktree', 'list', '--porcelain'], {
          cwd: tempGitRepo,
          encoding: 'utf8',
          windowsHide: true,
        })
      : '';
    assert.doesNotMatch(
      remainingWorktreeDirs,
      /rollback-dev/u,
      'Failed share spawn must not leak orphan Git worktree on disk',
    );
    pass('6. Share Git worktree isolation, non-Git refusal, kill retention, rollback & safe cleanup verified');

    // 6c. Regression: Phase-1 unbound coordinator (mid-turn two-phase fork) must NOT fail when monitor/scheduler ticks before Phase-2 binds runtimeSessionId
    const phase1Created = server1.engine.swarm.store.createSwarmWithCoordinator({
      swarmId: 'swarm-phase1-race',
      title: 'Phase 1 Race Regression',
      goal: 'Wait safely for Phase 2 bind',
      coordinatorMemberId: 'smem-phase1-coord',
      coordinatorMode: 'fork',
      sourceSessionId: bunnySessionId,
      rootWorkspaceId: 'sws-phase1-root',
      rootWorkspacePath: tempGitRepo,
      coordinatorBrief: 'Initial kickoff brief waiting for Phase 2',
      enqueueInitialDelivery: true,
    });
    assert.equal(phase1Created.coordinator.runtimeSessionId, undefined);
    const raceTick = server1.engine.swarm.tickMonitor();
    assert.equal(raceTick.nudgedPendingMembers, 0, 'Monitor must not nudge unbound Phase-1 coordinator');
    assert.equal(raceTick.stallWakeups, 0, 'Monitor must not mark initializing Phase-1 swarm as stalled');
    await server1.engine.swarm.scheduler.dispatchMember('swarm-phase1-race', 'smem-phase1-coord');
    const phase1CoordAfter = server1.engine.swarm.store.getMember('smem-phase1-coord')!;
    assert.equal(
      phase1CoordAfter.state,
      'waiting',
      'Unbound Phase-1 coordinator must stay waiting (never fail with no bound runtime session)',
    );
    assert.equal(
      server1.engine.swarm.store.listPendingDeliveriesForMember('smem-phase1-coord').length,
      1,
      'Phase-1 kickoff delivery must remain pending until Phase 2 binds runtimeSessionId',
    );
    await server1.engine.swarm.finishSwarm('swarm-phase1-race', { summary: 'Race regression complete' });
    pass('6c. Phase-1->Phase-2 unbound coordinator race protection verified');

    // 7. Restart recovery: working -> stopped(restart) auto-revives; stopped(manual) never auto-revived by model
    await server1.engine.swarm.waitForIdle(swarm.id, 10_000);
    const stopBetaRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members/${beta.id}/stop`,
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(stopBetaRes.status, 200);
    assert.equal(stopBetaRes.json<SwarmMember>().stopReason, 'manual');

    // Simulate an in-flight crash state directly in SQLite before restarting Core:
    // alpha is `working` with an orphaned `dispatched` delivery; beta is `stopped(manual)`.
    const { deliveries: crashDeliveries } = server1.engine.swarm.store.appendMessageWithDeliveries({
      swarmId: swarm.id,
      authorMemberId: swarm.coordinatorMemberId,
      authorName: 'coordinator',
      kind: 'post',
      mentions: ['alpha', 'beta'],
      body: '@alpha @beta resume work after crash',
      recipientMemberIds: [alpha.id, beta.id],
      deliveryMode: 'wake',
    });
    const alphaDel = crashDeliveries.find((d) => d.recipientMemberId === alpha.id)!;
    server1.engine.swarm.store.updateMemberState(alpha.id, {
      state: 'working',
      stopReason: null,
      activeTurnId: 'crashed-turn-1',
    });
    server1.engine.swarm.store.markDeliveriesState([alphaDel.id], 'dispatched');

    await server1.close();
    server1 = undefined;

    const recoveredTurns: string[] = [];
    server2 = await startCoreServer({
      dataDir,
      runtimeMode: 'offline',
      defaultWorkspaceDir: tempGitRepo,
      swarmWorktreeBaseRoot: worktreeBaseRoot,
      swarmMonitorOptions: { intervalMs: 0 },
      swarmOfflineTurnExecutor: async ({ member }) => {
        recoveredTurns.push(member.name);
        return { ok: true, assistantText: `Recovered ${member.name}` };
      },
      writeIpcFile: false,
    });
    await server2.engine.swarm.waitForIdle(swarm.id, 5_000);

    const detailAfterRestart = server2.engine.swarm.getSwarmDetail(swarm.id);
    const alphaAfter = detailAfterRestart.members.find((m) => m.id === alpha.id)!;
    const betaAfter = detailAfterRestart.members.find((m) => m.id === beta.id)!;
    assert.equal(
      recoveredTurns.includes('alpha'),
      true,
      'Interrupted working member (stopped:restart) must auto-revive and drain recovered delivery',
    );
    assert.equal(alphaAfter.state, 'waiting');
    assert.equal(
      recoveredTurns.includes('beta'),
      false,
      'Manually stopped member (stopped:manual) MUST NOT auto-revive on model @mention',
    );
    assert.equal(betaAfter.state, 'stopped');
    assert.equal(betaAfter.stopReason, 'manual');

    // Explicit user direct chat DOES wake manually stopped beta
    const chatBetaRes = await rawHttpRequest({
      port: server2.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members/${beta.id}/chat`,
      headers: authHeaders(server2.ownerToken, server2.port),
      body: JSON.stringify({ text: 'User waking you up explicitly' }),
    });
    assert.equal(chatBetaRes.status, 200, chatBetaRes.body);
    await server2.engine.swarm.waitForIdle(swarm.id, 5_000);
    assert.equal(
      recoveredTurns.includes('beta'),
      true,
      'Explicit user chat must wake a manually stopped member',
    );
    pass('7. Core restart recovery & stop_reason (restart vs manual) semantics verified');

    const homeMinimaxAfter = existsSync(homeMinimaxDir) ? statSync(homeMinimaxDir).mtimeMs : null;
    assert.equal(homeMinimaxAfter, homeMinimaxBefore, 'User ~/.minimax must never be touched');

    console.log(`\nSwarm P0 Verify PASSED (${checks.length} checks).`);
  } finally {
    await server1?.close().catch(() => undefined);
    await server2?.close().catch(() => undefined);
    if (!cliOptions.keepDataDir) {
      try {
        rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Best-effort cleanup on Windows (SQLite WAL handle release) — never mask test assertions.
      }
    }
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const keepDataDir = process.argv.includes('--keep-data-dir');
  runSwarmP0Verify({ keepDataDir }).catch((error) => {
    console.error('[swarm-p0-verify] FAILED:', error);
    process.exitCode = 1;
  });
}
