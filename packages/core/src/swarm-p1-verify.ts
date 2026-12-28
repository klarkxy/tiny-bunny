import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  CoreEvent,
  SwarmAddMemberResult,
  SwarmDetail,
  SwarmMessage,
  SwarmSummary,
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

function resolveVerifyWorkspace(explicitDir?: string): string {
  const externalDir =
    explicitDir?.trim() ||
    process.env.TINY_BUNNY_DATA_DIR?.trim() ||
    process.env.MINIMAX_DATA_DIR?.trim();
  const parentDir = externalDir
    ? assertSafeIsolatedDataDir(externalDir)
    : path.dirname(resolveIsolatedDataDir(undefined, 'swarm-p1-base'));
  mkdirSync(parentDir, { recursive: true });
  return assertSafeIsolatedDataDir(mkdtempSync(path.join(parentDir, 'swarm-p1-run-')));
}

export async function runSwarmP1Verify(
  cliOptions: { readonly dataDir?: string; readonly keepDataDir?: boolean } = {},
): Promise<void> {
  const runRoot = resolveVerifyWorkspace(cliOptions.dataDir);
  const dataDir = path.join(runRoot, 'core-data');
  const workspaceDir = path.join(runRoot, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  let fakeNowMs = Date.now();
  let holdWorkerTurn: (() => void) | undefined;
  let workerTurnStarted: (() => void) | undefined;
  let holdFinishWorkerStarted: (() => void) | undefined;
  let holdShutdownWorkerStarted: (() => void) | undefined;
  const workerPromptsByMember = new Map<string, string[]>();

  let server: Awaited<ReturnType<typeof startCoreServer>> | undefined;
  const checks: string[] = [];
  const pass = (label: string) => {
    checks.push(label);
    console.log(`[PASS] ${label}`);
  };

  try {
    server = await startCoreServer({
      dataDir,
      runtimeMode: 'offline',
      defaultWorkspaceDir: workspaceDir,
      swarmMonitorOptions: {
        intervalMs: 0,
        stallQuietWindowMs: 10_000,
        pingPongWindowMs: 60_000,
        pingPongThreshold: 6,
        pingPongCooldownMs: 60_000,
        nowMs: () => fakeNowMs,
      },
      swarmOfflineTurnExecutor: async ({ member, prompt, signal }) => {
        const list = workerPromptsByMember.get(member.name) ?? [];
        list.push(prompt);
        workerPromptsByMember.set(member.name, list);
        if (member.name === 'coalesce-worker' && list.length === 1) {
          workerTurnStarted?.();
          await new Promise<void>((resolve) => {
            holdWorkerTurn = resolve;
          });
        }
        if (member.name === 'busy-at-finish') {
          holdFinishWorkerStarted?.();
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { ok: false, aborted: true };
        }
        if (member.name === 'hanging-at-close') {
          holdShutdownWorkerStarted?.();
          // Intentionally ignore signal to verify SwarmScheduler.close() never deadlocks even on a stuck turn!
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 30_000);
            t.unref?.();
          });
          return { ok: false, aborted: true };
        }
        return { ok: true, assistantText: `Handled by ${member.name}` };
      },
      writeIpcFile: false,
    });

    const headers = authHeaders(server.ownerToken, server.port);
    const startCursor = server.engine.events.currentCursor();

    // 1. Start Swarm + list/get + SSE swarm.updated / swarm.message
    const startRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/swarms',
      headers,
      body: JSON.stringify({
        goal: 'P1 Swarm full control-plane check',
        title: 'P1 Control Plane',
        workspacePath: workspaceDir,
      }),
    });
    assert.equal(startRes.status, 200, startRes.body);
    const swarm = startRes.json<SwarmDetail>();
    await server.engine.swarm.waitForIdle(swarm.id, 5_000);

    const listRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/v1/swarms',
      headers,
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json<SwarmSummary[]>().some((s) => s.id === swarm.id), true);

    const eventsAfterStart: readonly CoreEvent[] = server.engine.events.listAfter(startCursor);
    assert.equal(
      eventsAfterStart.some((e) => e.type === 'swarm.updated' && e.swarm.id === swarm.id),
      true,
      'Must emit swarm.updated SSE event',
    );
    assert.equal(
      eventsAfterStart.some((e) => e.type === 'swarm.message' && e.swarmId === swarm.id),
      true,
      'Must emit swarm.message SSE event',
    );
    pass('1. /v1/swarms start/list/get and SSE swarm.updated + swarm.message verified');

    // 2. Sharded spawning (`tasks` vs `n` mutual exclusion + groupId fan-out)
    const badShardRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members`,
      headers,
      body: JSON.stringify({
        name: 'bad',
        brief: 'Invalid both tasks and n',
        tasks: ['a', 'b'],
        n: 2,
      }),
    });
    assert.equal(badShardRes.status, 400, 'tasks and n must be mutually exclusive');

    const shardRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members`,
      headers,
      body: JSON.stringify({
        name: 'auditor',
        brief: 'Audit assigned module',
        role: 'readonly',
        tasks: ['packages/core/src/swarm/store.ts', 'packages/core/src/swarm/workspace.ts'],
      }),
    });
    assert.equal(shardRes.status, 200, shardRes.body);
    const shardMembers = shardRes.json<SwarmAddMemberResult>().members;
    assert.deepEqual(
      shardMembers.map((m) => m.name),
      ['auditor-1', 'auditor-2'],
    );
    assert.equal(shardMembers[0]?.groupId, 'auditor');
    assert.equal(shardMembers[1]?.groupId, 'auditor');
    await server.engine.swarm.waitForIdle(swarm.id, 5_000);

    // Mentioning `@auditor` group prefix fans out to both shards
    const fanoutRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/messages`,
      headers,
      body: JSON.stringify({ text: '@auditor share your findings' }),
    });
    assert.equal(fanoutRes.status, 200, fanoutRes.body);
    await server.engine.swarm.waitForIdle(swarm.id, 5_000);
    assert.equal((workerPromptsByMember.get('auditor-1')?.length ?? 0) >= 2, true);
    assert.equal((workerPromptsByMember.get('auditor-2')?.length ?? 0) >= 2, true);
    pass('2. Sharded spawning (tasks/n exclusivity + @groupId mention fan-out) verified');

    // 3. Reliable Inbox coalescing while member is `working`
    const startedPromise = new Promise<void>((resolve) => {
      workerTurnStarted = resolve;
    });
    const addCoalesceRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members`,
      headers,
      body: JSON.stringify({ name: 'coalesce-worker', brief: 'Initial long turn' }),
    });
    assert.equal(addCoalesceRes.status, 200, addCoalesceRes.body);
    await startedPromise;

    // Post two @mentions while `coalesce-worker` is mid-turn
    const m1 = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/messages`,
      headers,
      body: JSON.stringify({ text: '@coalesce-worker queued-note-one' }),
    });
    const m2 = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/messages`,
      headers,
      body: JSON.stringify({ text: '@coalesce-worker queued-note-two' }),
    });
    assert.equal(m1.status, 200);
    assert.equal(m2.status, 200);

    const midDetail = server.engine.swarm.getSwarmDetail(swarm.id);
    const busyMember = midDetail.members.find((m) => m.name === 'coalesce-worker')!;
    assert.equal(busyMember.state, 'working');
    assert.equal(busyMember.queuedDeliveries, 2, 'Both mentions must queue durably in Core deliveries Inbox');

    // Release first turn; Inbox must coalesce both pending deliveries into turn #2
    holdWorkerTurn?.();
    await server.engine.swarm.waitForIdle(swarm.id, 5_000);
    const prompts = workerPromptsByMember.get('coalesce-worker') ?? [];
    assert.equal(prompts.length, 2, 'Two pending deliveries while working must coalesce into 1 drain turn');
    assert.match(prompts[1]!, /queued-note-one/u);
    assert.match(prompts[1]!, /queued-note-two/u);
    pass('3. Reliable Inbox queuing & coalescing during working turns verified');

    // 4. Decision Inbox tagging on permission.ask (no Bunny chat bubble pollution)
    const cwRow = server.engine.swarm.store.getMemberByName(swarm.id, 'coalesce-worker')!;
    assert.ok(cwRow.runtimeSessionId);
    const bunnyMsgsBefore = server.engine.getSnapshot().state.bunny.messages.length;
    await server.engine.handleRuntimeGlobalEvent({
      type: 'permission.ask',
      payload: {
        requestId: 'perm-swarm-p1-1',
        sessionId: cwRow.runtimeSessionId,
        agentName: 'swarm-worker',
        toolName: 'bash',
        toolDescription: 'npm test',
        reason: 'Run test suite',
        createdAt: Date.now(),
      },
    });
    const snapWithCard = server.engine.getSnapshot();
    const permCard = snapWithCard.state.cards.find((c) => c.id === 'perm-swarm-p1-1');
    assert.ok(permCard, 'Permission card must exist');
    assert.equal(permCard.swarmId, swarm.id);
    assert.equal(permCard.memberId, cwRow.id);
    assert.equal(permCard.memberName, 'coalesce-worker');
    assert.equal(
      snapWithCard.state.bunny.messages.length,
      bunnyMsgsBefore,
      'Swarm worker permission prompts must NOT flood Bunny main chat bubbles',
    );
    assert.equal(server.engine.swarm.getSwarmDetail(swarm.id).pendingApprovals, 1);

    // Resolve via permission resolved event -> pendingApprovals drops to 0
    await server.engine.handleRuntimeGlobalEvent({
      type: 'permission.resolved',
      payload: { requestId: 'perm-swarm-p1-1', decision: 'allowOnce' },
    });
    assert.equal(server.engine.swarm.getSwarmDetail(swarm.id).pendingApprovals, 0);
    pass('4. Decision Inbox tagging (swarmId/memberId/memberName) & pendingApprovals projection verified');

    // 5. Deterministic Monitor: all-idle stall detection wakes Coordinator ONCE (no spam)
    fakeNowMs += 20_000;
    const tick1 = server.engine.swarm.tickMonitor();
    assert.equal(tick1.stallWakeups, 1, 'Quiet all-idle active swarm must wake Coordinator once');
    await server.engine.swarm.waitForIdle(swarm.id, 5_000);
    fakeNowMs += 20_000;
    const tick2 = server.engine.swarm.tickMonitor();
    assert.equal(tick2.stallWakeups, 0, 'Monitor must NOT spam repeated stall wakeups without new activity');
    pass('5. Deterministic Monitor all-idle stall wakeup (single-shot per seq) verified');

    // 6. Anti-ping-pong throttle between two members
    const a1 = server.engine.swarm.store.getMemberByName(swarm.id, 'auditor-1')!;
    const a2 = server.engine.swarm.store.getMemberByName(swarm.id, 'auditor-2')!;
    for (let i = 0; i < 6; i += 1) {
      const sender = i % 2 === 0 ? a1 : a2;
      const target = i % 2 === 0 ? a2 : a1;
      server.engine.swarm.postBoardMessage(
        swarm.id,
        { text: `@${target.name} ping-pong turn ${i}` },
        { kind: 'member', member: sender },
      );
    }
    assert.equal(
      server.engine.swarm.monitor.isPairThrottled(swarm.id, a1.id, a2.id),
      true,
      '6 alternating zero-progress posts must throttle that pair',
    );
    const msgsAfterPingPong = server.engine.swarm.readBoardMessages(swarm.id, { limit: 100 });
    assert.equal(
      msgsAfterPingPong.some(
        (m: SwarmMessage) => m.kind === 'system' && /ping-pong/iu.test(m.body),
      ),
      true,
      'Monitor must alert Coordinator when ping-pong is throttled',
    );
    await server.engine.swarm.waitForIdle(swarm.id, 5_000);
    pass('6. Anti-ping-pong throttle & Coordinator alert verified');

    // 7. Member private messages endpoint & Finish lifecycle (stops still-working members cleanly)
    const memberMsgsRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: `/v1/swarms/${swarm.id}/members/${cwRow.id}/messages`,
      headers,
    });
    assert.equal(memberMsgsRes.status, 200, memberMsgsRes.body);
    assert.equal(memberMsgsRes.json<unknown[]>().length > 0, true);

    const finishWorkerStartedPromise = new Promise<void>((resolve) => {
      holdFinishWorkerStarted = resolve;
    });
    const addBusyRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/members`,
      headers,
      body: JSON.stringify({ name: 'busy-at-finish', brief: 'Long running turn during finish' }),
    });
    assert.equal(addBusyRes.status, 200, addBusyRes.body);
    await finishWorkerStartedPromise;
    assert.equal(
      server.engine.swarm.store.getMemberByName(swarm.id, 'busy-at-finish')?.state,
      'working',
    );

    const finishRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: `/v1/swarms/${swarm.id}/finish`,
      headers,
      body: JSON.stringify({
        summary: 'All P1 Swarm checks verified.',
        deliverables: ['packages/core/src/swarm/service.ts'],
      }),
    });
    assert.equal(finishRes.status, 200, finishRes.body);
    const finished = finishRes.json<SwarmDetail>();
    assert.equal(finished.status, 'finished');
    assert.equal(finished.summary, 'All P1 Swarm checks verified.');
    assert.equal(finished.messages.some((m) => m.kind === 'finish'), true);
    const busyAfterFinish = finished.members.find((m) => m.name === 'busy-at-finish')!;
    assert.equal(
      busyAfterFinish.state,
      'stopped',
      'finishSwarm() must stop non-caller running members so none stay stuck in working',
    );
    assert.equal(busyAfterFinish.stopReason, 'manual');
    pass('7. Member messages read & finish lifecycle (stops active members cleanly) verified');

    // 8. Regression: SwarmScheduler.close() + server.close() must NEVER deadlock on a hanging active turn
    const closeSwarmRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/swarms',
      headers,
      body: JSON.stringify({ goal: 'Shutdown abort regression', workspacePath: workspaceDir }),
    });
    assert.equal(closeSwarmRes.status, 200);
    const closeSwarm = closeSwarmRes.json<SwarmDetail>();
    const shutdownWorkerStartedPromise = new Promise<void>((resolve) => {
      holdShutdownWorkerStarted = resolve;
    });
    await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: `/v1/swarms/${closeSwarm.id}/members`,
      headers,
      body: JSON.stringify({ name: 'hanging-at-close', brief: 'Simulate blocked stream on shutdown' }),
    });
    await shutdownWorkerStartedPromise;
    const closeStartMs = Date.now();
    await server.close();
    server = undefined;
    const closeElapsedMs = Date.now() - closeStartMs;
    assert.equal(
      closeElapsedMs < 6_000,
      true,
      `server.close() must bound shutdown drain cleanly (took ${closeElapsedMs}ms)`,
    );
    pass(`8. Shutdown drain & abort non-deadlock verified (${closeElapsedMs}ms)`);

    console.log(`\nSwarm P1 Verify PASSED (${checks.length} checks).`);
  } finally {
    await server?.close().catch(() => undefined);
    if (!cliOptions.keepDataDir) {
      try {
        rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Best-effort cleanup on Windows — never mask test assertions.
      }
    }
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const keepDataDir = process.argv.includes('--keep-data-dir');
  runSwarmP1Verify({ keepDataDir }).catch((error) => {
    console.error('[swarm-p1-verify] FAILED:', error);
    process.exitCode = 1;
  });
}
