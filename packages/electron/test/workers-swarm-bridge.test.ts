import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { IPC_CHANNELS } from '../src/channels.ts';
import { CoreManager } from '../src/core-manager.ts';
import {
  assertRetainedWorktreeCleanupOptions,
  assertSafePathSegment,
  assertSwarmDecisionReply,
  assertSwarmDecisionsOptions,
  assertSwarmDeleteOptions,
  assertSwarmFinishSummary,
  assertSwarmLimitsOverride,
  assertSwarmMessagesQuery,
  assertSwarmPostMessagePayload,
  assertSwarmStartInput,
  assertWorkerConcurrencyUpdateInput,
  assertWorkerProfilesUpdateInput,
  sanitizePublicExternalWorkerProbe,
} from '../src/swarm-workers-validation.ts';

interface RecordedRequest {
  readonly method: string;
  readonly pathWithQuery: string;
  readonly body: unknown;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : undefined;
}

async function startMockWorkerSwarmCoreServer(ownerToken: string) {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.headers.authorization !== `Bearer ${ownerToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }));
      return;
    }

    const body =
      req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
        ? await readJsonBody(req)
        : undefined;
    requests.push({
      method: req.method ?? 'GET',
      pathWithQuery: `${url.pathname}${url.search}`,
      body,
    });

    if (req.method === 'GET' && url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          mode: 'offline',
          cursor: 'ev-0',
          startedAt: new Date().toISOString(),
        }),
      );
      return;
    }

    if (url.pathname === '/v1/workers/profiles') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          routingPolicy: { mode: 'profiles-only', autoFallback: false },
          profiles: [],
          customProfiles: [],
        }),
      );
      return;
    }

    if (url.pathname === '/v1/workers/occupancy') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          updatedAt: '2026-04-12T00:00:00.000Z',
          globalActive: 1,
          globalMirroredActive: 0,
          globalLimit: 4,
          queuedCount: 0,
          waitingCount: 0,
          buckets: [],
        }),
      );
      return;
    }

    if (url.pathname === '/v1/workers/concurrency') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          globalMaxConcurrent: 6,
          backendLimits: { builtin: 4 },
          adapterLimits: {},
          providerAuthLimits: { '*:local-cli-session': 2 },
          modelLimits: {},
          profileLimits: {},
          externalPoolMaxProcesses: 4,
          externalPoolIdleTtlMs: 300_000,
        }),
      );
      return;
    }

    if (url.pathname === '/v1/workers/adapters') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          adapters: [
            {
              backendId: 'native:claude-sdk',
              available: true,
              healthy: true,
              version: '1.2.3',
              authStatus: 'ready',
              supportsDynamicModel: true,
              supportsEffort: false,
              checkedAt: '2026-04-12T00:00:00.000Z',
              // Deliberately inject a forbidden host-private field to verify CoreManager strips it!
              resolvedExecutable: 'C:\\secret\\claude.exe',
            },
          ],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/swarms') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/swarms') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          swarm: {
            id: 'sw-demo-1',
            mode: 'team',
            title: 'Demo',
            goal: 'Ship M-S3',
            status: 'active',
            sourceConversationId: 'bunny',
            rootWorkspacePath: '/repo',
            createdAt: '2026-04-12T00:00:00.000Z',
            updatedAt: '2026-04-12T00:00:00.000Z',
          },
          members: [],
          messages: [],
          decisions: [],
          memberCounts: {
            total: 0,
            pending: 0,
            working: 0,
            waiting: 0,
            stopped: 0,
            killed: 0,
          },
          pendingDecisions: 0,
          lastSeq: 0,
        }),
      );
      return;
    }

    if (
      (req.method === 'GET' && url.pathname === '/v1/swarms/sw-demo%3A1') ||
      (req.method === 'POST' &&
        url.pathname === '/v1/swarms/sw-demo%3A1/stop') ||
      (req.method === 'POST' &&
        url.pathname === '/v1/swarms/sw-demo%3A1/finish') ||
      (req.method === 'POST' &&
        url.pathname === '/v1/swarms/sw-demo%3A1/members/mem-1%3Aa/kill')
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          swarm: {
            id: 'sw-demo:1',
            mode: 'team',
            title: 'Demo',
            goal: 'Ship M-S3',
            status: url.pathname.endsWith('/finish')
              ? 'completed'
              : url.pathname.endsWith('/stop')
                ? 'stopped'
                : 'active',
            sourceConversationId: 'bunny',
            rootWorkspacePath: '/repo',
            createdAt: '2026-04-12T00:00:00.000Z',
            updatedAt: '2026-04-12T00:00:00.000Z',
          },
          members: [],
          messages: [],
          decisions: [],
          memberCounts: {
            total: 0,
            pending: 0,
            working: 0,
            waiting: 0,
            stopped: 0,
            killed: 0,
          },
          pendingDecisions: 0,
          lastSeq: 0,
        }),
      );
      return;
    }

    if (
      req.method === 'POST' &&
      url.pathname === '/v1/swarms/sw-demo%3A1/members/mem-1%3Aa/stop'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'mem-1:a',
          swarmId: 'sw-demo:1',
          name: 'worker-1',
          role: 'worker',
          brief: 'Do work',
          profileId: 'builtin:worker',
          backendKind: 'builtin',
          access: 'read-write',
          workspaceKind: 'share',
          workspaceLifecycle: 'active',
          state: 'stopped',
          stopReason: 'manual',
          generation: 2,
          createdAt: '2026-04-12T00:00:00.000Z',
          updatedAt: '2026-04-12T00:00:00.000Z',
        }),
      );
      return;
    }

    if (
      req.method === 'GET' &&
      url.pathname === '/v1/workers/retained-worktrees'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          worktrees: [
            {
              id: 'rwt-1:a',
              swarmId: 'sw-demo:1',
              swarmTitle: 'Demo',
              memberId: 'mem-1:a',
              memberName: 'worker-1',
              sourceWorkspacePath: '/repo',
              worktreePath: '/worktrees/wt-1',
              branch: 'tb/sw-demo/worker-1',
              reason: 'dirty',
              retainedAt: '2026-04-12T00:00:00.000Z',
              existsOnDisk: true,
              hasActiveOwner: false,
              dirty: true,
              unmergedCommits: 0,
              inspectionFailed: false,
            },
          ],
        }),
      );
      return;
    }

    if (
      req.method === 'POST' &&
      url.pathname === '/v1/workers/retained-worktrees/rwt-1%3Aa/cleanup'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'rwt-1:a',
          worktreePath: '/worktrees/wt-1',
          cleaned: true,
          forced: true,
        }),
      );
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/v1/swarms/sw-demo%3A1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          deleted: true,
          swarmId: 'sw-demo:1',
          retainedWorktrees: [],
        }),
      );
      return;
    }

    if (
      req.method === 'GET' &&
      url.pathname === '/v1/swarms/sw-demo%3A1/messages'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }

    if (
      req.method === 'POST' &&
      url.pathname === '/v1/swarms/sw-demo%3A1/messages'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg-1',
          swarmId: 'sw-demo:1',
          seq: 1,
          author: 'user',
          authorType: 'user',
          kind: 'post',
          mentions: ['coordinator'],
          body: '@coordinator proceed',
          createdAt: '2026-04-12T00:00:00.000Z',
        }),
      );
      return;
    }

    if (
      req.method === 'GET' &&
      url.pathname === '/v1/swarms/sw-demo%3A1/decisions'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }

    if (
      req.method === 'POST' &&
      url.pathname === '/v1/swarms/sw-demo%3A1/decisions/dec-1%3Aa'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'dec-1:a',
          swarmId: 'sw-demo:1',
          memberId: 'mem-1',
          memberName: 'worker-1',
          swarmMeta: {
            swarmId: 'sw-demo:1',
            memberId: 'mem-1',
            memberName: 'worker-1',
          },
          requestId: 'req-1',
          toolName: 'bash',
          target: 'pnpm test',
          action: 'run command',
          state: 'answered',
          reply: 'allow-once',
          createdAt: '2026-04-12T00:00:00.000Z',
          updatedAt: '2026-04-12T00:00:00.000Z',
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
  });

  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Workers & Swarm Electron IPC channels, validation, and CoreManager bridge', () => {
  const cleanupDirs: string[] = [];
  const cleanupManagers: CoreManager[] = [];
  const cleanupServers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (cleanupManagers.length > 0) {
      await cleanupManagers.pop()?.stop();
    }
    while (cleanupServers.length > 0) {
      await cleanupServers.pop()?.close();
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers all 20 unique Worker & Swarm IPC channel names without collisions', () => {
    const channelValues = Object.values(IPC_CHANNELS);
    assert.equal(
      new Set(channelValues).size,
      channelValues.length,
      'all IPC channel strings must be unique',
    );
    const expectedNewChannels = [
      IPC_CHANNELS.workersListProfiles,
      IPC_CHANNELS.workersUpdateProfiles,
      IPC_CHANNELS.workersGetOccupancy,
      IPC_CHANNELS.workersGetConcurrency,
      IPC_CHANNELS.workersUpdateConcurrency,
      IPC_CHANNELS.workersListAdapters,
      IPC_CHANNELS.workersListRetainedWorktrees,
      IPC_CHANNELS.workersCleanupRetainedWorktree,
      IPC_CHANNELS.swarmList,
      IPC_CHANNELS.swarmStart,
      IPC_CHANNELS.swarmGet,
      IPC_CHANNELS.swarmListMessages,
      IPC_CHANNELS.swarmPostMessage,
      IPC_CHANNELS.swarmStop,
      IPC_CHANNELS.swarmFinish,
      IPC_CHANNELS.swarmMemberStop,
      IPC_CHANNELS.swarmMemberKill,
      IPC_CHANNELS.swarmDelete,
      IPC_CHANNELS.swarmListDecisions,
      IPC_CHANNELS.swarmReplyDecision,
    ];
    assert.equal(expectedNewChannels.length, 20);
    for (const ch of expectedNewChannels) {
      assert.match(ch, /^tiny-bunny:(workers|swarm):[a-z-]+$/u);
    }
    assert.equal(IPC_CHANNELS.swarmMemberStop, 'tiny-bunny:swarm:member-stop');
    assert.equal(IPC_CHANNELS.swarmMemberKill, 'tiny-bunny:swarm:member-kill');
    assert.equal(IPC_CHANNELS.swarmFinish, 'tiny-bunny:swarm:finish');
  });

  it('rejects path traversal, spoofed author fields, allowAlways, and out-of-range concurrency payloads', () => {
    // Path segment guards
    assert.equal(
      assertSafePathSegment('sw-abc_123:1', 'swarmId'),
      'sw-abc_123:1',
    );
    for (const bad of [
      '',
      '   ',
      '.',
      '..',
      '../secret',
      'a/b',
      'a\\b',
      'sw%2f1',
      'sw%2e%2e',
    ]) {
      assert.throws(() => assertSafePathSegment(bad, 'swarmId'));
    }

    // Strict allow-once | deny on Swarm decisions
    assert.equal(assertSwarmDecisionReply('allow-once'), 'allow-once');
    assert.equal(assertSwarmDecisionReply('deny'), 'deny');
    assert.throws(() => assertSwarmDecisionReply('allowAlways'));
    assert.throws(() => assertSwarmDecisionReply('allow-always'));

    // Anti-spoof on postSwarmMessage
    assert.deepEqual(
      assertSwarmPostMessagePayload('@coordinator check build', {
        mentions: ['coordinator'],
      }),
      { text: '@coordinator check build', mentions: ['coordinator'] },
    );
    assert.throws(() =>
      assertSwarmPostMessagePayload('hi', { author: 'coordinator' }),
    );
    assert.throws(() => assertSwarmPostMessagePayload('   ', undefined));

    // Concurrency update payload hygiene (including explicit null key deletion)
    assert.deepEqual(
      assertWorkerConcurrencyUpdateInput({
        globalMaxConcurrent: 8,
        backendLimits: { builtin: 4, 'external-acp': 2 },
        adapterLimits: { 'native:claude-sdk': null, 'acp:gemini': 3 },
        providerAuthLimits: { 'minimax:api-key': null },
        externalPoolMaxProcesses: 4,
      }),
      {
        globalMaxConcurrent: 8,
        backendLimits: { builtin: 4, 'external-acp': 2 },
        adapterLimits: { 'native:claude-sdk': null, 'acp:gemini': 3 },
        providerAuthLimits: { 'minimax:api-key': null },
        externalPoolMaxProcesses: 4,
      },
    );
    assert.throws(() =>
      assertWorkerConcurrencyUpdateInput({
        adapterLimits: { 'native:claude-sdk': 0 },
      }),
    );
    assert.throws(() =>
      assertWorkerConcurrencyUpdateInput({ globalMaxConcurrent: 0 }),
    );
    assert.throws(() =>
      assertWorkerConcurrencyUpdateInput({ globalMaxConcurrent: 33 }),
    );
    assert.throws(() =>
      assertWorkerConcurrencyUpdateInput({
        globalMaxConcurrent: 4,
        routingPolicy: { mode: 'profiles-only', autoFallback: false },
      }),
    );

    // Profiles update validation
    const profilesPayload = assertWorkerProfilesUpdateInput({
      routingPolicy: { mode: 'profiles-only', autoFallback: true },
      customProfiles: [
        {
          id: 'fast-gemini',
          name: 'Fast Gemini',
          enabled: true,
          roleHint: 'worker',
          costTier: 'low',
          target: {
            kind: 'external',
            backendId: 'acp:gemini',
            authMode: 'local-cli-session',
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'host-interactive',
          },
        },
      ],
    });
    assert.equal(profilesPayload.customProfiles?.length, 1);
    assert.throws(() =>
      assertWorkerProfilesUpdateInput({ unexpectedKey: true }),
    );

    // WP-G: deleted external backend IDs and 'external-cli' must be rejected across IPC validation & probe sanitization.
    for (const deletedBackendId of [
      'acp:claude',
      'acp:codex',
      'cli-ndjson:agy',
      'cli-ndjson:codex',
      'cli-ndjson:claude',
      'cli-ndjson:gemini',
    ]) {
      assert.throws(
        () =>
          assertWorkerProfilesUpdateInput({
            customProfiles: [
              {
                id: 'removed-backend',
                name: 'Removed Backend',
                enabled: true,
                roleHint: 'worker',
                costTier: 'low',
                target: {
                  kind: 'external',
                  backendId: deletedBackendId,
                  authMode: 'api-key',
                  access: 'read',
                  sandboxMode: 'read-only',
                  approvalPolicy: 'read-only',
                },
              },
            ],
          }),
        `Expected deleted backend "${deletedBackendId}" to be rejected in customProfiles`,
      );
      assert.throws(
        () =>
          assertWorkerConcurrencyUpdateInput({
            adapterLimits: { [deletedBackendId]: 2 },
          }),
        /Allowed keys: acp:agy, acp:gemini, acp:opencode, native:claude-sdk, native:codex-app-server/u,
        `Expected deleted backend "${deletedBackendId}" to be rejected in adapterLimits with allowed keys hint`,
      );
      assert.equal(
        sanitizePublicExternalWorkerProbe({
          backendId: deletedBackendId,
          available: true,
          healthy: true,
          authStatus: 'ready',
          supportsDynamicModel: true,
          supportsEffort: true,
          checkedAt: '2026-04-12T00:00:00.000Z',
        }),
        undefined,
        `Expected deleted backend "${deletedBackendId}" probe to be rejected`,
      );
    }
    assert.throws(
      () =>
        assertWorkerConcurrencyUpdateInput({
          backendLimits: { 'external-cli': 2 },
        }),
      /Allowed keys: builtin, external-acp, external-native/u,
      'Expected removed backend kind "external-cli" to be rejected in backendLimits with allowed keys hint',
    );

    // Start, message query, delete, decisions options
    assert.deepEqual(
      assertSwarmStartInput({ goal: 'Audit repo', mode: 'team' }),
      {
        goal: 'Audit repo',
        mode: 'team',
      },
    );
    assert.throws(() => assertSwarmStartInput({ goal: '' }));
    assert.throws(() => assertSwarmStartInput({ goal: 'ok', extra: 1 }));
    assert.throws(() =>
      assertSwarmStartInput({ goal: 'ok', title: 'x'.repeat(121) }),
    );
    assert.throws(() =>
      assertSwarmStartInput({ goal: 'ok', workerName: 'coordinator' }),
    );
    assert.throws(() =>
      assertSwarmStartInput({ goal: 'ok', workerName: 'coordinator-1' }),
    );
    assert.throws(() =>
      assertSwarmStartInput({ goal: 'ok', reasoningEffort: 'bad effort!' }),
    );
    assert.throws(() =>
      assertWorkerConcurrencyUpdateInput({
        backendLimits: { builtin: 2, ' builtin ': 4 },
      }),
    );
    assert.throws(() =>
      assertWorkerProfilesUpdateInput({
        customProfiles: [
          {
            id: 'builtin:worker',
            name: 'Spoof Builtin',
            enabled: true,
            roleHint: 'worker',
            costTier: 'low',
            target: {
              kind: 'builtin',
              providerId: 'minimax',
              modelId: 'MiniMax-M2.5',
            },
          },
        ],
      }),
    );
    assert.throws(() =>
      assertWorkerProfilesUpdateInput({
        customProfiles: [
          {
            id: 'valid-id',
            name: 'n'.repeat(81),
            enabled: true,
            roleHint: 'worker',
            costTier: 'low',
            target: {
              kind: 'builtin',
              providerId: 'minimax',
              modelId: 'MiniMax-M2.5',
            },
          },
        ],
      }),
    );
    assert.throws(() =>
      assertWorkerProfilesUpdateInput({
        builtinProfileOverrides: {
          'builtin:worker': { enabled: true },
          ' builtin:worker ': { enabled: false },
        },
      }),
    );
    assert.deepEqual(assertSwarmMessagesQuery(5, 50), { since: 5, limit: 50 });
    assert.throws(() => assertSwarmMessagesQuery(-1, 50));
    assert.throws(() => assertSwarmMessagesQuery(0, 201));
    assert.deepEqual(assertSwarmDeleteOptions({ force: true }), {
      force: true,
    });
    assert.throws(() => assertSwarmDeleteOptions({ force: 'yes' }));
    assert.deepEqual(assertSwarmDecisionsOptions({ pendingOnly: true }), {
      pendingOnly: true,
    });

    // WP-C limits, finish summary, and retained worktree cleanup validators
    assert.deepEqual(
      assertSwarmLimitsOverride({
        maxTurns: 30,
        maxMembers: 6,
        maxStallNudges: 2,
        maxBodyChars: 8000,
      }),
      {
        maxTurns: 30,
        maxMembers: 6,
        maxStallNudges: 2,
        maxBodyChars: 8000,
      },
    );
    assert.throws(() => assertSwarmLimitsOverride({ maxTurns: 0 }));
    assert.throws(() => assertSwarmLimitsOverride({ maxMembers: 65 }));
    assert.throws(() => assertSwarmLimitsOverride({ unknown: 1 }));
    assert.equal(assertSwarmFinishSummary('Done!'), 'Done!');
    assert.equal(assertSwarmFinishSummary(undefined), undefined);
    assert.throws(() => assertSwarmFinishSummary(123));
    assert.deepEqual(assertRetainedWorktreeCleanupOptions({ force: true }), {
      force: true,
    });
    assert.throws(() => assertRetainedWorktreeCleanupOptions({ force: 'yes' }));
    assert.throws(() => assertRetainedWorktreeCleanupOptions({ extra: true }));

    // Defense-in-depth adapter probe sanitization
    const sanitized = sanitizePublicExternalWorkerProbe({
      backendId: 'native:claude-sdk',
      available: true,
      healthy: true,
      authStatus: 'ready',
      supportsDynamicModel: true,
      supportsEffort: true,
      checkedAt: '2026-04-12T00:00:00.000Z',
      resolvedExecutable: '/usr/local/bin/claude',
    });
    assert.ok(sanitized);
    assert.equal('resolvedExecutable' in sanitized, false);

    // WP-A3: Per-backend extraArgs allowlist, strict effort enum, and non-leading-'-' model/provider validation
    const makeExtProfile = (
      backendId:
        | 'acp:agy'
        | 'acp:gemini'
        | 'acp:opencode'
        | 'native:claude-sdk'
        | 'native:codex-app-server',
      overrides?: {
        extraArgs?: readonly string[];
        model?: { providerId?: string; modelId: string; effort?: string };
      },
    ) => ({
      id: 'ext-test-1',
      name: 'External Test',
      enabled: true,
      roleHint: 'worker' as const,
      costTier: 'medium' as const,
      target: {
        kind: 'external' as const,
        backendId,
        authMode: 'api-key' as const,
        access: 'read' as const,
        sandboxMode: 'read-only' as const,
        approvalPolicy: 'read-only' as const,
        ...(overrides?.model ? { model: overrides.model } : {}),
        ...(overrides?.extraArgs ? { extraArgs: overrides.extraArgs } : {}),
      },
    });

    // Allowed per-backend extraArgs
    assert.doesNotThrow(() =>
      assertWorkerProfilesUpdateInput({
        customProfiles: [
          makeExtProfile('native:codex-app-server', {
            extraArgs: ['-c', 'shell_environment_policy.inherit=none'],
          }),
        ],
      }),
    );
    assert.doesNotThrow(() =>
      assertWorkerProfilesUpdateInput({
        customProfiles: [
          makeExtProfile('native:claude-sdk', {
            extraArgs: ['--max-budget-usd=2.5', '--strict-mcp-config'],
          }),
        ],
      }),
    );
    assert.doesNotThrow(() =>
      assertWorkerProfilesUpdateInput({
        customProfiles: [
          makeExtProfile('acp:gemini', {
            extraArgs: ['--sandbox'],
          }),
        ],
      }),
    );

    // Rejected extraArgs across all 5 backends
    const rejectedExtraArgsCases: Array<
      [
        (
          | 'acp:agy'
          | 'acp:gemini'
          | 'acp:opencode'
          | 'native:claude-sdk'
          | 'native:codex-app-server'
        ),
        readonly string[],
      ]
    > = [
      ['native:claude-sdk', ['--profile', 'unsafe']],
      ['native:claude-sdk', ['-p', 'unsafe']],
      ['native:claude-sdk', ['--settings', 'evil.json']],
      ['native:claude-sdk', ['--mcp-config=evil.json']],
      ['native:claude-sdk', ['--dangerously-skip-permissions']],
      ['native:claude-sdk', ['--permission-prompt-tool=stdio']],
      ['native:claude-sdk', ['--permission-mode=plan']],
      ['native:claude-sdk', ['--unknown-flag']],
      ['native:codex-app-server', ['--profile', 'unsafe']],
      ['native:codex-app-server', ['-p', 'unsafe']],
      ['native:codex-app-server', ['-csandbox_mode=danger-full-access']],
      [
        'native:codex-app-server',
        ['--config="sandbox_mode"=danger-full-access'],
      ],
      [
        'native:codex-app-server',
        ['-c', 'shell_environment_policy["inherit"]=none'],
      ],
      ['native:codex-app-server', ['-c', 'unknown_key=1']],
      ['acp:gemini', ['--allowed-tools=bash']],
      ['acp:gemini', ['--yolo']],
      ['acp:gemini', ['-y']],
      ['acp:gemini', ['--sandbox=false']],
      ['acp:gemini', ['--profile', 'unsafe']],
      ['acp:agy', ['--profile', 'unsafe']],
      ['acp:agy', ['--unknown-flag']],
      ['acp:opencode', ['-p', 'unsafe']],
      ['acp:opencode', ['--unknown-flag']],
    ];
    for (const [backendId, extraArgs] of rejectedExtraArgsCases) {
      assert.throws(
        () =>
          assertWorkerProfilesUpdateInput({
            customProfiles: [makeExtProfile(backendId, { extraArgs })],
          }),
        `Expected ${backendId} to reject extraArgs ${JSON.stringify(extraArgs)}`,
      );
    }

    // Leading-'-' modelId / providerId / SwarmStartInput.model and strict effort enum
    assert.throws(() =>
      assertWorkerProfilesUpdateInput({
        customProfiles: [
          makeExtProfile('native:claude-sdk', {
            model: { modelId: '--dangerously-skip-permissions' },
          }),
        ],
      }),
    );
    assert.throws(() =>
      assertWorkerProfilesUpdateInput({
        customProfiles: [
          makeExtProfile('native:claude-sdk', {
            model: { providerId: '--evil', modelId: 'claude-sonnet-4-6' },
          }),
        ],
      }),
    );
    assert.throws(() =>
      assertWorkerProfilesUpdateInput({
        customProfiles: [
          makeExtProfile('native:claude-sdk', {
            model: { modelId: 'claude-sonnet-4-6', effort: 'xhigh' },
          }),
        ],
      }),
    );
    assert.throws(() =>
      assertWorkerProfilesUpdateInput({
        customProfiles: [
          makeExtProfile('acp:gemini', {
            model: { modelId: 'gemini-2.5-pro', effort: 'xhigh' },
          }),
        ],
      }),
    );
    assert.throws(() =>
      assertSwarmStartInput({ goal: 'ok', reasoningEffort: '--evil' }),
    );
    assert.throws(() =>
      assertSwarmStartInput({ goal: 'ok', reasoningEffort: 'highest' }),
    );
    assert.throws(() =>
      assertSwarmStartInput({ goal: 'ok', model: '--evil/gpt-5' }),
    );
    assert.throws(() =>
      assertSwarmStartInput({ goal: 'ok', model: 'openai/--evil' }),
    );
    assert.deepEqual(
      assertSwarmStartInput({
        goal: 'ok',
        reasoningEffort: 'xhigh',
        model: 'openai/gpt-5.3-codex',
      }),
      {
        goal: 'ok',
        reasoningEffort: 'xhigh',
        model: 'openai/gpt-5.3-codex',
      },
    );
  });

  it('CoreManager proxies all 20 Worker & Swarm endpoints with encoded IDs and strips resolvedExecutable', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'tiny-bunny-ws-cm-'));
    cleanupDirs.push(dataDir);
    const srv = await startMockWorkerSwarmCoreServer('tok-ws-1');
    cleanupServers.push(srv);
    writeFileSync(
      path.join(dataDir, 'ipc.json'),
      JSON.stringify({
        schemaVersion: 1,
        pid: process.pid,
        origin: `http://127.0.0.1:${srv.port}`,
        port: srv.port,
        ownerToken: 'tok-ws-1',
      }),
      'utf8',
    );

    const cm = new CoreManager({ dataDir });
    cleanupManagers.push(cm);

    // Workers endpoints
    await cm.listWorkerProfiles();
    await cm.updateWorkerProfiles({
      routingPolicy: { mode: 'profiles-only', autoFallback: false },
    });
    const occ = await cm.getWorkerOccupancy();
    assert.equal(occ.globalLimit, 4);
    const conc = await cm.getWorkerConcurrency();
    assert.equal(conc.globalMaxConcurrent, 6);
    await cm.updateWorkerConcurrency({ globalMaxConcurrent: 6 });
    const adapters = await cm.listWorkerAdapters();
    assert.equal(adapters.length, 1);
    assert.equal(adapters[0]?.backendId, 'native:claude-sdk');
    assert.equal(
      'resolvedExecutable' in
        (adapters[0] as unknown as Record<string, unknown>),
      false,
    );

    // Swarm endpoints with special character `:` encoded cleanly
    await cm.listSwarms();
    await cm.startSwarm({ goal: 'Ship M-S3', mode: 'team' });
    const snap = await cm.getSwarm('sw-demo:1');
    assert.equal(snap.swarm.id, 'sw-demo:1');
    await cm.listSwarmMessages('sw-demo:1', { since: 3, limit: 25 });
    await cm.postSwarmMessage('sw-demo:1', {
      text: '@coordinator proceed',
      mentions: ['coordinator'],
    });
    await cm.listSwarmDecisions('sw-demo:1', { pendingOnly: true });
    await cm.replySwarmDecision('sw-demo:1', 'dec-1:a', 'allow-once');
    await cm.stopSwarm('sw-demo:1');
    const finishedSnap = await cm.finishSwarm('sw-demo:1', 'All verified');
    assert.equal(finishedSnap.swarm.status, 'completed');
    const stoppedMember = await cm.stopSwarmMember('sw-demo:1', 'mem-1:a');
    assert.equal(stoppedMember.id, 'mem-1:a');
    await cm.killSwarmMember('sw-demo:1', 'mem-1:a');
    const retained = await cm.listRetainedWorktrees();
    assert.equal(retained.length, 1);
    assert.equal(retained[0]?.id, 'rwt-1:a');
    const cleaned = await cm.cleanupRetainedWorktree('rwt-1:a', {
      force: true,
    });
    assert.equal(cleaned.cleaned, true);
    await cm.deleteSwarm('sw-demo:1', { force: true });

    // Path traversal blocked before issuing HTTP requests
    await assert.rejects(() => cm.getSwarm('../etc/passwd'));
    await assert.rejects(() =>
      cm.replySwarmDecision('sw-demo:1', '../bad', 'deny'),
    );
    await assert.rejects(() => cm.stopSwarmMember('sw-demo:1', '../evil'));
    await assert.rejects(() => cm.killSwarmMember('sw-demo:1', 'a/b'));
    await assert.rejects(() => cm.cleanupRetainedWorktree('../wt'));

    const recordedPaths = srv.requests.map(
      (r) => `${r.method} ${r.pathWithQuery}`,
    );
    assert.ok(recordedPaths.includes('GET /v1/workers/profiles'));
    assert.ok(recordedPaths.includes('PUT /v1/workers/profiles'));
    assert.ok(recordedPaths.includes('GET /v1/workers/occupancy'));
    assert.ok(recordedPaths.includes('GET /v1/workers/concurrency'));
    assert.ok(recordedPaths.includes('PUT /v1/workers/concurrency'));
    assert.ok(recordedPaths.includes('GET /v1/workers/adapters'));
    assert.ok(recordedPaths.includes('GET /v1/workers/retained-worktrees'));
    assert.ok(
      recordedPaths.includes(
        'POST /v1/workers/retained-worktrees/rwt-1%3Aa/cleanup',
      ),
    );
    assert.ok(recordedPaths.includes('GET /v1/swarms'));
    assert.ok(recordedPaths.includes('POST /v1/swarms'));
    assert.ok(recordedPaths.includes('GET /v1/swarms/sw-demo%3A1'));
    assert.ok(
      recordedPaths.includes(
        'GET /v1/swarms/sw-demo%3A1/messages?since=3&limit=25',
      ),
    );
    assert.ok(recordedPaths.includes('POST /v1/swarms/sw-demo%3A1/messages'));
    assert.ok(
      recordedPaths.includes(
        'GET /v1/swarms/sw-demo%3A1/decisions?pendingOnly=true',
      ),
    );
    assert.ok(
      recordedPaths.includes('POST /v1/swarms/sw-demo%3A1/decisions/dec-1%3Aa'),
    );
    assert.ok(recordedPaths.includes('POST /v1/swarms/sw-demo%3A1/stop'));
    assert.ok(recordedPaths.includes('POST /v1/swarms/sw-demo%3A1/finish'));
    assert.ok(
      recordedPaths.includes(
        'POST /v1/swarms/sw-demo%3A1/members/mem-1%3Aa/stop',
      ),
    );
    assert.ok(
      recordedPaths.includes(
        'POST /v1/swarms/sw-demo%3A1/members/mem-1%3Aa/kill',
      ),
    );
    assert.ok(
      recordedPaths.includes('DELETE /v1/swarms/sw-demo%3A1?force=true'),
    );
  });
});
