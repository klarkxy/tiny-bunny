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
import type { CoreCliGoalState } from '@tiny-bunny/core-contract';
import type {
  ChatMessage,
  CliBtwResult,
  CliChatFlagState,
  CliCommandResult,
  CliGoal,
  CliPlanState,
  CliRewindPreview,
  CliRewindResult,
  CliSession,
  CliSessionList,
  CliSessionTree,
  CliSlashCommand,
  CliUsageSummary,
  SendConversationResult,
} from '@tiny-bunny/shared-contract';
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

export async function runP1ChatVerify(
  cliOptions: {
    readonly dataDir?: string;
    readonly keepDataDir?: boolean;
  } = {},
): Promise<void> {
  const { runRoot } = resolveVerifyWorkspace({
    prefix: 'p1-chat',
    explicitDir: cliOptions.dataDir,
  });

  let server1: Awaited<ReturnType<typeof startCoreServer>> | undefined;
  let server2: Awaited<ReturnType<typeof startCoreServer>> | undefined;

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
    writeFileSync(sentinelFile, 'pre-existing-chat-notes-intact\n', 'utf8');
    const probeWorkspace = resolveVerifyWorkspace({
      prefix: 'p1-chat',
      env: { MINIMAX_DATA_DIR: simExternalParent },
    });
    assert.notEqual(
      path.resolve(probeWorkspace.runRoot),
      path.resolve(simExternalParent),
      'Exclusive verification workspace must be nested inside MINIMAX_DATA_DIR, never the parent itself',
    );
    rmSync(probeWorkspace.runRoot, { recursive: true, force: true });
    assert.equal(
      readFileSync(sentinelFile, 'utf8'),
      'pre-existing-chat-notes-intact\n',
      'Pre-existing notes.txt in external directory must remain untouched after cleanup',
    );

    const homeMinimaxDir = path.join(homedir(), '.minimax');
    const homeMinimaxBefore = existsSync(homeMinimaxDir)
      ? statSync(homeMinimaxDir).mtimeMs
      : null;

    const dataDir = path.join(runRoot, 'main-run');
    mkdirSync(dataDir, { recursive: true });

    // Seed a dummy custom provider in config.yaml so live runtime runs deterministically without external network.
    writeFileSync(
      path.join(dataDir, 'config.yaml'),
      [
        'custom_provider:',
        '  local-p1c:',
        '    enabled: true',
        '    name: Local P1C Stub',
        '    api: openai-completions',
        '    options:',
        '      baseURL: http://127.0.0.1:1/v1',
        '      apiKey: local-p1c-key',
        '    models:',
        '      p1c-model:',
        '        name: P1C Model',
        '',
      ].join('\n'),
      'utf8',
    );

    server1 = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    assert.equal(
      server1.engine.isLiveRuntimeActive,
      true,
      'Live runtime must start for P1-C verify',
    );

    const liveHost = server1.engine.getLiveRuntimeHost();
    assert.ok(liveHost, 'Live host must be active');

    // Capture live sendMessage calls deterministically without external LLM calls
    const sentPayloads: Array<{
      id: string;
      content?: string;
      clientIntent?: string;
      reviewRequest?: { scope: string };
    }> = [];
    liveHost.cliService.sendMessage = (async (req: {
      id: string;
      content?: string;
      clientIntent?: string;
      reviewRequest?: { scope: string };
    }) => {
      sentPayloads.push({
        id: req.id,
        content: req.content,
        clientIntent: req.clientIntent,
        reviewRequest: req.reviewRequest,
      });
      return {
        ok: true as const,
        source: (async function* () {
          yield {
            dataJson: JSON.stringify({
              type: 'agent_message',
              agent_message: {
                role: 'assistant',
                content: req.clientIntent
                  ? `Intent ${req.clientIntent} acknowledged.`
                  : req.reviewRequest
                    ? 'Review completed.'
                    : `Side reply for: ${req.content ?? ''}`,
              },
            }),
          };
          yield { dataJson: '[DONE]' };
        })(),
      };
    }) as typeof liveHost.cliService.sendMessage;

    // 1. Typed Plan & Review send + Plan state
    const badBothRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/chat/conversations/bunny/send',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        requestId: 'req-p1c-bad-both',
        text: 'both',
        attachments: [],
        folders: [],
        clientIntent: { kind: 'plan-entry' },
        reviewRequest: { kind: 'uncommitted', includeUntracked: true },
      }),
    });
    assert.equal(
      badBothRes.status,
      400,
      'clientIntent and reviewRequest must be mutually exclusive',
    );

    const planEntryRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/chat/conversations/bunny/send',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        requestId: 'req-p1c-plan-entry',
        text: 'Plan the migration carefully',
        attachments: [],
        folders: [],
        clientIntent: { kind: 'plan-entry' },
      }),
    });
    assert.equal(planEntryRes.status, 200);
    assert.equal(
      planEntryRes.json<SendConversationResult>().deliveryMode,
      'send',
    );
    await server1.engine.waitForIdle();
    assert.equal(sentPayloads.at(-1)?.clientIntent, 'plan-entry');

    const planStateAfterEntry = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/chat/conversations/bunny/plan',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliPlanState>();
    assert.equal(typeof planStateAfterEntry.available, 'boolean');
    assert.equal(planStateAfterEntry.active, true);

    const planExitRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/chat/conversations/bunny/send',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        requestId: 'req-p1c-plan-exit',
        text: 'Exit plan mode',
        attachments: [],
        folders: [],
        clientIntent: { kind: 'plan-exit' },
      }),
    });
    assert.equal(planExitRes.status, 200);
    await server1.engine.waitForIdle();
    assert.equal(sentPayloads.at(-1)?.clientIntent, 'plan-exit');

    const reviewSendRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/chat/conversations/bunny/send',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        requestId: 'req-p1c-review',
        text: 'Check edge cases',
        attachments: [],
        folders: [],
        reviewRequest: { kind: 'uncommitted', includeUntracked: true },
      }),
    });
    assert.equal(reviewSendRes.status, 200);
    await server1.engine.waitForIdle();
    assert.deepEqual(sentPayloads.at(-1)?.reviewRequest, {
      scope: 'local_changes',
    });
    assert.ok(sentPayloads.at(-1)?.content?.includes('Code Review Request'));
    pass(
      'Typed Plan (plan-entry/plan-exit) & Review send path + plan state verified',
    );

    // 2. Goal lifecycle: create, get, pause, budget clear, resume, wrong goalId 404, delete
    const goalState0 = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/chat/conversations/bunny/goal',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CoreCliGoalState>();
    assert.equal(typeof goalState0.enabled, 'boolean');

    if (goalState0.enabled) {
      const createdGoalRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/goal',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          objective: 'Ship P1-C cleanly',
          tokenBudget: 50_000,
        }),
      });
      assert.equal(createdGoalRes.status, 200);
      const goal = createdGoalRes.json<CliGoal>();
      assert.equal(goal.objective, 'Ship P1-C cleanly');
      assert.equal(goal.tokenBudget, 50_000);
      assert.equal(goal.state, 'active');

      const pausedGoalRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'PATCH',
        path: `/v1/cli/chat/conversations/bunny/goal/${encodeURIComponent(goal.id)}`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ state: 'paused', tokenBudget: null }),
      });
      assert.equal(pausedGoalRes.status, 200);
      const pausedGoal = pausedGoalRes.json<CliGoal>();
      assert.equal(pausedGoal.state, 'paused');
      assert.equal(
        pausedGoal.tokenBudget,
        undefined,
        'Explicit tokenBudget: null must clear budget',
      );

      const resumedGoalRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'PATCH',
        path: `/v1/cli/chat/conversations/bunny/goal/${encodeURIComponent(goal.id)}`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          state: 'active',
          objective: 'Ship P1-C with zero defects',
        }),
      });
      assert.equal(resumedGoalRes.status, 200);
      assert.equal(resumedGoalRes.json<CliGoal>().state, 'active');

      const wrongGoalIdRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'DELETE',
        path: '/v1/cli/chat/conversations/bunny/goal/nonexistent-goal-id',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      });
      assert.equal(wrongGoalIdRes.status, 404);

      const deleteGoalRes = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'DELETE',
        path: `/v1/cli/chat/conversations/bunny/goal/${encodeURIComponent(goal.id)}`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      });
      assert.equal(deleteGoalRes.status, 204);

      const goalAfterDelete = (
        await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: server1.port,
          method: 'GET',
          path: '/v1/cli/chat/conversations/bunny/goal',
          headers: authHeaders(
            server1.ownerToken,
            server1.port,
            VERIFY_AUTH_OPTIONS,
          ),
        })
      ).json<CoreCliGoalState>();
      assert.equal(goalAfterDelete.goal, undefined);
    }
    pass(
      'Goal lifecycle (create, budget set/clear, pause/resume, goalId check & delete) verified',
    );

    // 3. /usage real usage summary — strictly omit unknown costUsd (NEVER fabricate 0!)
    const origGetUsage = liveHost.cliService.getSessionUsage.bind(
      liveHost.cliService,
    );
    const origGetUsageSummary = liveHost.cliService.getSessionUsageSummary.bind(
      liveHost.cliService,
    );

    liveHost.cliService.getSessionUsage = (async () => ({
      summary: {
        inputTokens: 1200,
        outputTokens: 400,
        cacheReadTokens: 300,
        costUsd: 0,
      },
      rows: [
        {
          model: 'custom_provider:local-p1c/p1c-model',
          inputTokens: 1200,
          outputTokens: 400,
          cacheReadTokens: 300,
          rawJson: JSON.stringify({ durationMs: 4000 }),
        },
      ],
    })) as typeof liveHost.cliService.getSessionUsage;
    liveHost.cliService.getSessionUsageSummary = (async () => ({
      inputTokens: 1200,
      outputTokens: 400,
      cacheReadTokens: 300,
    })) as typeof liveHost.cliService.getSessionUsageSummary;

    const unpricedUsageRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/chat/conversations/bunny/usage',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(unpricedUsageRes.status, 200);
    const unpricedUsage = unpricedUsageRes.json<CliUsageSummary>();
    assert.equal(unpricedUsage.totals.inputTokens, 1200);
    assert.equal(unpricedUsage.totals.outputTokens, 400);
    assert.equal(unpricedUsage.totals.cacheReadTokens, 300);
    assert.equal(
      unpricedUsage.totals.costUsd,
      undefined,
      'Unpriced usage MUST omit costUsd instead of fabricating 0',
    );
    assert.equal(unpricedUsage.byModel.length, 1);
    assert.equal(unpricedUsage.byModel[0]?.costUsd, undefined);
    assert.equal(unpricedUsage.outputTokensPerSecond, 100);

    // Priced rows must report exact costUsd
    liveHost.cliService.getSessionUsage = (async () => ({
      summary: { inputTokens: 2000, outputTokens: 500, costUsd: 0.042 },
      rows: [
        {
          model: 'minimax/MiniMax-M2.5',
          inputTokens: 2000,
          outputTokens: 500,
          costUsd: 0.042,
        },
      ],
    })) as typeof liveHost.cliService.getSessionUsage;
    liveHost.cliService.getSessionUsageSummary = (async () => ({
      inputTokens: 2000,
      outputTokens: 500,
      costUsd: 0.042,
    })) as typeof liveHost.cliService.getSessionUsageSummary;

    const pricedUsage = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/chat/conversations/bunny/usage',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliUsageSummary>();
    assert.equal(pricedUsage.totals.costUsd, 0.042);
    assert.equal(pricedUsage.byModel[0]?.costUsd, 0.042);

    liveHost.cliService.getSessionUsage = origGetUsage;
    liveHost.cliService.getSessionUsageSummary = origGetUsageSummary;
    pass(
      '/usage summary (token aggregation, speed, strict omission of unpriced costUsd) verified',
    );

    // 4. Visible sessions, hidden-session filtering, tree, rename/archive, fork, two-step rewind & edit
    const createdVisible = await liveHost.cliService.createSession({
      name: 'bunny',
      title: 'Visible Research Thread',
    });
    const rawVisibleId =
      createdVisible.sessionId ?? createdVisible.session?.sessionId;
    assert.ok(rawVisibleId, 'Upstream createSession must return a sessionId');

    const bunnyRootId = (await liveHost.cliService.getBunnyRoot())
      .mainSessionId;

    const listRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/chat/sessions',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(listRes.status, 200);
    assert.ok(
      !listRes.body.includes(rawVisibleId) &&
        !listRes.body.includes(bunnyRootId),
      'Session list must NEVER leak raw runtime session IDs or hidden Bunny root session ID',
    );
    const listed = listRes.json<CliSessionList>();
    const visibleSession = listed.sessions.find(
      (s) => s.title === 'Visible Research Thread',
    );
    assert.ok(
      visibleSession,
      'User-visible session must appear in GET /v1/cli/chat/sessions',
    );
    assert.ok(
      visibleSession.id.startsWith('session:'),
      'Visible session ID must be an opaque session: handle',
    );

    // Direct raw runtime session ID must be rejected with 404
    const rawIdAttemptRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: `/v1/cli/chat/sessions/${encodeURIComponent(rawVisibleId)}/messages`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(
      rawIdAttemptRes.status,
      404,
      'Raw runtime sessionId must be rejected on public sessions route',
    );

    // Rename & archive/unarchive
    const renameRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PATCH',
      path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ title: 'Renamed P1C Session', archived: true }),
    });
    assert.equal(renameRes.status, 200);
    const renamed = renameRes.json<CliSession>();
    assert.equal(renamed.title, 'Renamed P1C Session');
    assert.equal(renamed.archived, true);

    // Archived session excluded by default, included with includeArchived=true
    const listActiveOnly = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/chat/sessions',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliSessionList>();
    assert.ok(!listActiveOnly.sessions.some((s) => s.id === visibleSession.id));

    const listWithArchived = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/chat/sessions?includeArchived=true&q=Renamed',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliSessionList>();
    assert.ok(
      listWithArchived.sessions.some((s) => s.id === visibleSession.id),
    );

    await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PATCH',
      path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ archived: false }),
    });

    // Deterministic fork, two-step rewind preview/apply (conflict, stale, applied) & editMessage
    const mockMessages: Array<{
      msgId: string;
      role: string;
      msgContent: string;
      editContent?: string;
      timestamp: number;
    }> = [
      {
        msgId: 'u-msg-1',
        role: 'user',
        msgContent: 'First question',
        timestamp: Date.now() - 2000,
      },
      {
        msgId: 'a-msg-1',
        role: 'assistant',
        msgContent: 'First answer',
        timestamp: Date.now() - 1000,
      },
      {
        msgId: 'u-msg-2',
        role: 'user',
        msgContent: 'Second question',
        timestamp: Date.now(),
      },
    ];
    let mockConflict = true;
    let mockMultiTurnLateConflict = false;
    let editedText = '';
    const forkedChildSession = await liveHost.cliService.createSession({
      name: 'bunny',
      parentSessionId: rawVisibleId,
      title: 'Forked Branch',
    });
    const rawForkChildId =
      forkedChildSession.sessionId ?? forkedChildSession.session?.sessionId;
    assert.ok(rawForkChildId, 'Forked child session must have a sessionId');

    liveHost.cliService.getMessages = (async (req: { id: string }) => {
      if (req.id === rawVisibleId) {
        return {
          messages: [...mockMessages],
          lastMsgId: mockMessages.at(-1)?.msgId,
        };
      }
      return { messages: [] };
    }) as typeof liveHost.cliService.getMessages;

    liveHost.cliService.getSessionForkOptions = (async () => ({
      canFork: true,
      suggestedTitle: 'Forked Branch',
      worktreeVisible: false,
      worktreeEligible: false,
    })) as typeof liveHost.cliService.getSessionForkOptions;

    liveHost.cliService.forkSession = (async () => ({
      session: {
        sessionId: rawForkChildId,
        agentName: 'bunny',
        title: 'Forked Branch',
        parentSessionId: rawVisibleId,
        archived: false,
        updatedAt: Date.now(),
      },
    })) as typeof liveHost.cliService.forkSession;

    liveHost.cliService.getSessionRewindPreview = (async () => ({
      turns: mockMultiTurnLateConflict
        ? [
            {
              turnId: 'turn-1',
              files: [
                {
                  filePath: 'C:\\Users\\secret-user\\repo\\src\\app.ts',
                  action: 'modify',
                  skipped: false,
                },
              ],
            },
            {
              turnId: 'turn-2',
              files: [
                {
                  filePath: 'C:\\Users\\secret-user\\repo\\src\\app.ts',
                  action: 'modify',
                  skipped: true,
                },
              ],
            },
          ]
        : [
            {
              turnId: 'turn-1',
              files: [
                {
                  filePath: 'C:\\Users\\secret-user\\repo\\src\\app.ts',
                  action: 'modify',
                  skipped: mockConflict,
                },
              ],
            },
          ],
    })) as typeof liveHost.cliService.getSessionRewindPreview;

    liveHost.cliService.rewindSession = (async () => ({
      rewound: true,
      deletedMessageIds: ['u-msg-2'],
    })) as typeof liveHost.cliService.rewindSession;

    liveHost.cliService.editSessionMessage = (async (req: {
      content: string;
    }) => {
      editedText = req.content;
      return { rewound: true, userMessageId: 'u-msg-1' };
    }) as typeof liveHost.cliService.editSessionMessage;

    // Read messages & tree + fork
    const readMsgs = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/messages`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<ChatMessage[]>();
    assert.equal(readMsgs.length, 3);

    const forkRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/fork`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ messageId: 'a-msg-1', isolateWorktree: false }),
    });
    assert.equal(forkRes.status, 200);
    assert.ok(
      !forkRes.body.includes(rawForkChildId),
      'Fork response must use opaque session handle',
    );
    const forkedView = forkRes.json<CliSession>();
    assert.ok(forkedView.id.startsWith('session:'));

    const treeRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/tree`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(treeRes.status, 200);
    const tree = treeRes.json<CliSessionTree>();
    assert.equal(tree.session.id, visibleSession.id);
    assert.ok(
      tree.children.some((c) => c.session.id === forkedView.id),
      'Session tree must include forked child',
    );

    // Rewind preview with conflict -> sanitize path label & reject apply with `conflict`
    const conflictPreviewRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind/preview`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ messageId: 'u-msg-2', includeFileChanges: true }),
    });
    assert.equal(conflictPreviewRes.status, 200);
    assert.ok(
      !conflictPreviewRes.body.includes('secret-user') &&
        !conflictPreviewRes.body.includes('C:\\'),
      'Rewind preview must NEVER leak raw host paths',
    );
    const conflictPreview = conflictPreviewRes.json<CliRewindPreview>();
    assert.equal(conflictPreview.files[0]?.state, 'conflict');
    assert.equal(conflictPreview.files[0]?.label, 'src/app.ts');

    const applyConflictRes = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ previewId: conflictPreview.previewId }),
      })
    ).json<CliRewindResult>();
    assert.deepEqual(applyConflictRes, {
      status: 'rejected',
      reason: 'conflict',
    });

    // Multi-turn same file: turn 1 ready + turn 2 skipped -> merged as `conflict` (conflict wins)
    mockMultiTurnLateConflict = true;
    const multiTurnConflictPreview = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind/preview`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          messageId: 'u-msg-2',
          includeFileChanges: true,
        }),
      })
    ).json<CliRewindPreview>();
    assert.equal(multiTurnConflictPreview.files.length, 1);
    assert.equal(multiTurnConflictPreview.files[0]?.label, 'src/app.ts');
    assert.equal(
      multiTurnConflictPreview.files[0]?.state,
      'conflict',
      'Later turn skipped=true must override earlier turn ready for the same file path',
    );
    const applyMultiTurnConflict = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ previewId: multiTurnConflictPreview.previewId }),
      })
    ).json<CliRewindResult>();
    assert.deepEqual(applyMultiTurnConflict, {
      status: 'rejected',
      reason: 'conflict',
    });
    mockMultiTurnLateConflict = false;

    // Equal-length content edit & editContent mutation must invalidate rewind preview as `stale`
    mockConflict = false;
    const equalLenPreview = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind/preview`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          messageId: 'u-msg-2',
          includeFileChanges: true,
        }),
      })
    ).json<CliRewindPreview>();
    const secondUserMsg = mockMessages[2];
    assert.ok(secondUserMsg, 'Second mock message must exist');
    assert.equal(secondUserMsg.msgContent.length, 'Second questioX'.length);
    secondUserMsg.msgContent = 'Second questioX';
    const applyEqualLenStale = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ previewId: equalLenPreview.previewId }),
      })
    ).json<CliRewindResult>();
    assert.deepEqual(
      applyEqualLenStale,
      { status: 'rejected', reason: 'stale' },
      'Equal-length message content mutation must invalidate stale rewind preview',
    );

    const editContentPreview = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind/preview`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          messageId: 'u-msg-2',
          includeFileChanges: true,
        }),
      })
    ).json<CliRewindPreview>();
    secondUserMsg.editContent = 'Edited variant';
    const applyEditContentStale = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ previewId: editContentPreview.previewId }),
      })
    ).json<CliRewindResult>();
    assert.deepEqual(
      applyEditContentStale,
      { status: 'rejected', reason: 'stale' },
      'editContent mutation must invalidate stale rewind preview',
    );

    // Stale preview rejection when session messages mutate between preview and apply
    const stalePreview = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind/preview`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          messageId: 'u-msg-2',
          includeFileChanges: true,
        }),
      })
    ).json<CliRewindPreview>();
    mockMessages.push({
      msgId: 'a-msg-2',
      role: 'assistant',
      msgContent: 'New reply invalidating preview',
      timestamp: Date.now() + 500,
    });
    const applyStaleRes = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ previewId: stalePreview.previewId }),
      })
    ).json<CliRewindResult>();
    assert.deepEqual(applyStaleRes, { status: 'rejected', reason: 'stale' });

    // Clean preview & apply -> `applied`
    const freshPreview = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind/preview`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          messageId: 'u-msg-2',
          includeFileChanges: true,
        }),
      })
    ).json<CliRewindPreview>();
    assert.equal(freshPreview.files[0]?.state, 'ready');
    const applyOkRes = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/rewind`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ previewId: freshPreview.previewId }),
      })
    ).json<CliRewindResult>();
    assert.deepEqual(applyOkRes, { status: 'applied' });

    // Edit user message
    const editRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'PATCH',
      path: `/v1/cli/chat/sessions/${encodeURIComponent(visibleSession.id)}/messages/u-msg-1`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ text: 'Edited first question' }),
    });
    assert.equal(editRes.status, 204);
    assert.equal(editedText, 'Edited first question');
    pass(
      'Visible sessions (hidden filtering, opaque handles, rename/archive, tree, fork, two-step rewind & edit) verified',
    );

    // 5. /btw side question idempotency & zero parent pollution
    const parentMsgCountBefore =
      server1.engine.getSnapshot().state.bunny.messages.length;
    const btwRes1 = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/chat/conversations/bunny/btw',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        requestId: 'btw-req-1',
        text: 'Quick clarification on schema?',
      }),
    });
    assert.equal(btwRes1.status, 200);
    const btw1 = btwRes1.json<CliBtwResult>();
    assert.ok(btw1.id.startsWith('btw-'));
    assert.equal(
      server1.engine.getSnapshot().state.bunny.messages.length,
      parentMsgCountBefore,
      '/btw must NEVER pollute parent conversation messages',
    );

    // Same requestId + same text -> idempotent return of same ID
    const btwResDup = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/chat/conversations/bunny/btw',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        requestId: 'btw-req-1',
        text: 'Quick clarification on schema?',
      }),
    });
    assert.equal(btwResDup.status, 200);
    assert.equal(btwResDup.json<CliBtwResult>().id, btw1.id);

    // Same requestId + different text -> 409 conflict
    const btwResConflict = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/chat/conversations/bunny/btw',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ requestId: 'btw-req-1', text: 'Different text' }),
    });
    assert.equal(btwResConflict.status, 409);

    const btwGetRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: `/v1/cli/chat/conversations/bunny/btw/${encodeURIComponent(btw1.id)}`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(btwGetRes.status, 200);
    assert.equal(btwGetRes.json<CliBtwResult>().id, btw1.id);

    // Regression (a35f05f04b09): in-flight /btw record must never be evicted by terminal LRU pruning
    const origCreateSessionBtw = liveHost.cliService.createSession.bind(
      liveHost.cliService,
    );
    const origSendMessageBtw = liveHost.cliService.sendMessage.bind(
      liveHost.cliService,
    );
    let releaseSlowBtw!: () => void;
    const slowBtwGate = new Promise<void>((resolve) => {
      releaseSlowBtw = resolve;
    });
    let slowBtwStarted!: () => void;
    const slowBtwStartedPromise = new Promise<void>((resolve) => {
      slowBtwStarted = resolve;
    });
    liveHost.cliService.createSession = (async (req: { title?: string }) => {
      if (req.title?.includes('inflight-keep-alive')) {
        slowBtwStarted();
        await slowBtwGate;
      }
      return {
        sessionId: `side-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      };
    }) as typeof liveHost.cliService.createSession;
    liveHost.cliService.sendMessage = (async () => ({
      ok: true as const,
      source: (async function* () {
        yield { dataJson: JSON.stringify({ type: 'delta', text: 'side ok' }) };
      })(),
    })) as unknown as typeof liveHost.cliService.sendMessage;

    const activeCliChat1 = server1.engine.cliChat;
    const slowBtwPromise = activeCliChat1.askBtw('bunny', {
      requestId: 'btw-inflight-1',
      text: 'inflight-keep-alive question',
    });
    await slowBtwStartedPromise;
    for (let i = 0; i < 105; i += 1) {
      await activeCliChat1.askBtw('bunny', {
        requestId: `btw-burst-${i}`,
        text: `burst side question ${i}`,
      });
    }
    const inflightRetry = await activeCliChat1.askBtw('bunny', {
      requestId: 'btw-inflight-1',
      text: 'inflight-keep-alive question',
    });
    assert.equal(
      inflightRetry.state,
      'running',
      'In-flight /btw must stay indexed and running despite >100 terminal /btw completions',
    );
    await assert.rejects(
      () =>
        activeCliChat1.askBtw('bunny', {
          requestId: 'btw-inflight-1',
          text: 'different inflight text',
        }),
      (err: unknown) => (err as { status?: number })?.status === 409,
      'In-flight /btw must still enforce 409 conflict for mismatched text',
    );
    releaseSlowBtw();
    const settledSlowBtw = await slowBtwPromise;
    assert.equal(settledSlowBtw.id, inflightRetry.id);
    assert.equal(settledSlowBtw.state, 'finished');
    liveHost.cliService.createSession = origCreateSessionBtw;
    liveHost.cliService.sendMessage = origSendMessageBtw;

    pass(
      '/btw side question (idempotency, conflict guard, in-flight LRU protection, readback & zero parent pollution) verified',
    );

    // 6. Slash command catalog (real-behavior commands only, aliases, busy/restricted guards, dynamic skill & confirmation)
    liveHost.cliService.listRuntimeSkills = (async () => ({
      skills: [
        {
          name: 'deploy-preview',
          description: 'Deploy preview environment',
          enabled: true,
        },
      ],
    })) as unknown as typeof liveHost.cliService.listRuntimeSkills;

    const cmdsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/chat/conversations/bunny/commands',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(cmdsRes.status, 200);
    const commands = cmdsRes.json<CliSlashCommand[]>();
    const usageCmd = commands.find((c) => c.name === 'usage');
    assert.ok(
      usageCmd?.aliases.includes('cost'),
      '/usage must declare /cost as alias',
    );
    assert.ok(
      commands.some(
        (c) => c.name === 'compact' && c.availability === 'available',
      ),
    );
    assert.ok(
      commands.some(
        (c) => c.name === 'steer' && c.availability === 'unavailable',
      ),
    );
    assert.ok(
      commands.some((c) => c.name === 'plan' && c.availability === 'available'),
    );
    assert.ok(
      commands.some(
        (c) => c.name === 'tasks' && c.availability === 'available',
      ),
    );
    assert.ok(
      commands.some((c) => c.name === 'new' && c.aliases.includes('clear')),
    );
    assert.ok(
      commands.some((c) => c.name === 'new-bunny' && c.source === 'bunny'),
    );
    assert.ok(
      commands.some((c) => c.name === 'library' && c.source === 'bunny'),
    );
    assert.ok(
      commands.some((c) => c.name === 'deploy-preview' && c.source === 'skill'),
    );

    // Removed fake jump-only / low-frequency commands must NOT appear in catalog or execute
    const removedCommands = [
      'copy',
      'export',
      'retry',
      'rename',
      'space',
      'queue',
      'btw',
      'side',
      'goal',
      'fork',
      'rewind',
      'sessions',
      'resume',
      'history',
      'review',
      'account',
      'model',
      'advisor',
      'mcp',
      'plugins',
      'skills',
      'settings',
      'suggestions',
      'nonexistent-unknown',
    ];
    for (const removedName of removedCommands) {
      assert.ok(
        !commands.some(
          (c) => c.name === removedName || c.aliases.includes(removedName),
        ),
        `Removed/hidden command /${removedName} must NOT appear in slash catalog`,
      );
      const rejectedResp = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: removedName, args: '' }),
      });
      const rejectedExec = rejectedResp.json<CliCommandResult>();
      assert.deepEqual(
        rejectedExec,
        { status: 'rejected', reason: 'not-available' },
        `Removed/unknown command /${removedName} must reject with not-available`,
      );
    }

    for (const internalName of [
      'archive',
      'config',
      'decision',
      'allow',
      'always',
      'deny',
      'permissions',
      'stop',
    ]) {
      assert.ok(
        !commands.some((c) => c.name === internalName),
        `Internal command /${internalName} must NOT appear in default slash catalog`,
      );
    }

    // Real navigation assertions: /usage (/cost), /tasks, /library
    const costExec = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'cost', args: '' }),
      })
    ).json<CliCommandResult>();
    assert.deepEqual(costExec, { status: 'open-panel', panel: 'usage' });

    const tasksExec = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'tasks', args: '' }),
      })
    ).json<CliCommandResult>();
    assert.deepEqual(tasksExec, { status: 'open-panel', panel: 'tasks' });

    const libraryExec = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'library', args: '' }),
      })
    ).json<CliCommandResult>();
    assert.deepEqual(libraryExec, { status: 'open-panel', panel: 'tasks' });

    // Real action assertions: /plan rejects missing/invalid args, executes on/off via typed clientIntent
    const planEmptyExec = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'plan', args: '' }),
      })
    ).json<CliCommandResult>();
    assert.deepEqual(planEmptyExec, {
      status: 'rejected',
      reason: 'invalid-arguments',
    });

    const sentBeforePlan = sentPayloads.length;
    const planOnExec = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'plan', args: 'on' }),
      })
    ).json<CliCommandResult>();
    assert.deepEqual(planOnExec, { status: 'handled' });
    assert.equal(sentPayloads[sentBeforePlan]?.clientIntent, 'plan-entry');

    // /steer unavailable when idle
    const steerIdleExec = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'steer', args: 'change direction' }),
      })
    ).json<CliCommandResult>();
    assert.deepEqual(steerIdleExec, {
      status: 'rejected',
      reason: 'not-available',
    });

    // /compact executes real compaction when idle (forwards custom instructions)
    const origRequestCompaction = liveHost.cliService.requestCompaction.bind(
      liveHost.cliService,
    );
    const compactionCalls: Array<{ customInstructions?: string }> = [];
    liveHost.cliService.requestCompaction = (async (req: {
      customInstructions?: string;
    }) => {
      compactionCalls.push({ customInstructions: req.customInstructions });
      return { success: true, tokensBefore: 2000, tokensAfter: 800 };
    }) as unknown as typeof liveHost.cliService.requestCompaction;
    try {
      const compactIdleResp = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          commandId: 'compact',
          args: 'keep key decisions',
        }),
      });
      const compactIdleExec = compactIdleResp.json<CliCommandResult>();
      assert.deepEqual(compactIdleExec, { status: 'handled' });
      assert.equal(
        compactionCalls.length,
        1,
        '/compact must invoke requestCompaction once',
      );
      assert.equal(
        compactionCalls[0]?.customInstructions,
        'keep key decisions',
      );
    } finally {
      liveHost.cliService.requestCompaction = origRequestCompaction;
    }

    // Busy-state catalog & execution: /compact & /new become unavailable, /steer becomes available
    const origSendForBusy = liveHost.cliService.sendMessage;
    let releaseBusyTurn!: () => void;
    const busyTurnGate = new Promise<void>((resolve) => {
      releaseBusyTurn = resolve;
    });
    let busyTurnStarted!: () => void;
    const busyTurnStartedPromise = new Promise<void>((resolve) => {
      busyTurnStarted = resolve;
    });
    const steeredTexts: string[] = [];
    const origSteer = liveHost.cliService.steer.bind(liveHost.cliService);
    liveHost.cliService.steer = (async (req: {
      message?: { content?: string };
    }) => {
      steeredTexts.push(req.message?.content ?? '');
      return { ok: true, mode: 'steered', outcome: 'steered' };
    }) as unknown as typeof liveHost.cliService.steer;
    liveHost.cliService.sendMessage = (async () => {
      busyTurnStarted();
      return {
        ok: true as const,
        source: (async function* () {
          await busyTurnGate;
          yield {
            dataJson: JSON.stringify({
              type: 'agent_message',
              agent_message: {
                role: 'assistant',
                content: 'Busy turn complete.',
              },
            }),
          };
          yield { dataJson: '[DONE]' };
        })(),
      };
    }) as unknown as typeof liveHost.cliService.sendMessage;

    const busySendPromise = rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'POST',
      path: '/v1/conversations/bunny/messages',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({
        requestId: 'p1c-busy-turn-1',
        text: 'Hold bunny busy for slash test',
        attachments: [],
        folders: [],
      }),
    });
    try {
      await busyTurnStartedPromise;
      const busyCmdsResp = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/chat/conversations/bunny/commands',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      });
      assert.equal(busyCmdsResp.status, 200);
      const busyCmds = busyCmdsResp.json<CliSlashCommand[]>();
      assert.equal(
        busyCmds.find((c) => c.name === 'compact')?.availability,
        'unavailable',
      );
      assert.equal(
        busyCmds.find((c) => c.name === 'new')?.availability,
        'unavailable',
      );
      assert.equal(
        busyCmds.find((c) => c.name === 'new-bunny')?.availability,
        'unavailable',
      );
      assert.equal(
        busyCmds.find((c) => c.name === 'steer')?.availability,
        'available',
      );

      const compactBusyResp = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'compact', args: '' }),
      });
      assert.deepEqual(compactBusyResp.json<CliCommandResult>(), {
        status: 'rejected',
        reason: 'not-available',
      });

      const steerEmptyResp = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'steer', args: '' }),
      });
      assert.deepEqual(steerEmptyResp.json<CliCommandResult>(), {
        status: 'rejected',
        reason: 'invalid-arguments',
      });

      const steerBusyResp = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'steer', args: 'focus on step 2' }),
      });
      assert.deepEqual(steerBusyResp.json<CliCommandResult>(), {
        status: 'handled',
      });
      assert.ok(
        steeredTexts.some((t) => t.includes('focus on step 2')),
        '/steer during busy turn must dispatch steer content to live runtime',
      );
    } finally {
      releaseBusyTurn();
      await busySendPromise.catch(() => undefined);
      liveHost.cliService.sendMessage = origSendForBusy;
      liveHost.cliService.steer = origSteer;
      // Wait briefly for busy turn teardown before subsequent assertions.
      for (let i = 0; i < 40; i += 1) {
        if (server1.engine.getSnapshot().state.bunny.status.state !== 'working')
          break;
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    // Dynamic skill command executes as a real send
    const sentBeforeSkill = sentPayloads.length;
    const skillExec = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({
          commandId: 'skill:deploy-preview',
          args: 'staging',
        }),
      })
    ).json<CliCommandResult>();
    assert.deepEqual(skillExec, { status: 'handled' });
    assert.equal(
      sentPayloads[sentBeforeSkill]?.content,
      '/deploy-preview staging',
    );

    // Destructive & all 8 internal commands must require confirmation (never silently bypass)
    for (const guarded of [
      'new',
      'clear',
      'new-bunny',
      'archive',
      'config',
      'decision',
      'allow',
      'always',
      'deny',
      'permissions',
      'stop',
    ]) {
      const guardedResp = await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/chat/conversations/bunny/commands/execute',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: guarded, args: '' }),
      });
      const guardedExec = guardedResp.json<CliCommandResult>();
      assert.deepEqual(
        guardedExec,
        { status: 'rejected', reason: 'confirmation-required' },
        `Command /${guarded} must reject with confirmation-required`,
      );
    }

    // Restricted / detached session guard: unknown session handle returns 404, visible session disables live-only commands
    const unknownSessCmdsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/chat/conversations/session%3A0000000000000000/commands',
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(unknownSessCmdsRes.status, 404);

    const detachedCmdsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server1.port,
      method: 'GET',
      path: `/v1/cli/chat/conversations/${encodeURIComponent(visibleSession.id)}/commands`,
      headers: authHeaders(
        server1.ownerToken,
        server1.port,
        VERIFY_AUTH_OPTIONS,
      ),
    });
    assert.equal(detachedCmdsRes.status, 200);
    const detachedCmds = detachedCmdsRes.json<CliSlashCommand[]>();
    assert.equal(
      detachedCmds.find((c) => c.name === 'compact')?.availability,
      'unavailable',
      '/compact must be unavailable on detached visible sessions',
    );
    assert.equal(
      detachedCmds.find((c) => c.name === 'plan')?.availability,
      'unavailable',
      '/plan must be unavailable on detached visible sessions',
    );
    assert.equal(
      detachedCmds.find((c) => c.name === 'deploy-preview')?.availability,
      'unavailable',
      'Dynamic skill commands must be unavailable on detached visible sessions',
    );
    const detachedSkillExec = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/chat/conversations/${encodeURIComponent(visibleSession.id)}/commands/execute`,
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ commandId: 'skill:deploy-preview', args: '' }),
      })
    ).json<CliCommandResult>();
    assert.deepEqual(
      detachedSkillExec,
      { status: 'rejected', reason: 'not-available' },
      'Dynamic skill command must reject on detached visible sessions',
    );
    assert.ok(
      !detachedCmds.some((c) => c.name === 'library' || c.name === 'new-bunny'),
      'Bunny-only commands must not appear on detached visible sessions',
    );

    pass(
      'Slash command catalog (real commands, removed fake jumps, aliases, detached-session & internal confirmation guards) verified',
    );

    // 7. Feature flags (ptc / promptSuggestion) persistence across Core restart & ~/.minimax zero-touch
    const setPtcRes = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'PUT',
        path: '/v1/cli/chat/flags/ptc',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ enabled: false }),
      })
    ).json<CliChatFlagState>();
    assert.equal(setPtcRes.configured, false);
    assert.equal(setPtcRes.applies, 'next-context');

    const setSuggRes = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'PUT',
        path: '/v1/cli/chat/flags/promptSuggestion',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
        body: JSON.stringify({ enabled: true }),
      })
    ).json<CliChatFlagState>();
    assert.equal(setSuggRes.configured, true);
    assert.equal(setSuggRes.applies, 'now');

    const getSuggRes = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/chat/flags/promptSuggestion',
        headers: authHeaders(
          server1.ownerToken,
          server1.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliChatFlagState>();
    assert.equal(getSuggRes.configured, true);
    assert.equal(getSuggRes.effective, true);
    assert.equal(getSuggRes.applies, 'now');

    await server1.close();
    server1 = undefined;

    server2 = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });

    const restartedPtc = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/chat/flags/ptc',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliChatFlagState>();
    assert.equal(
      restartedPtc.configured,
      false,
      'ptc=false must persist across restart',
    );
    assert.equal(
      restartedPtc.effective,
      false,
      'ptc effective must match persisted value after restart',
    );
    assert.equal(restartedPtc.applies, 'next-context');

    const restartedSugg = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/chat/flags/promptSuggestion',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliChatFlagState>();
    assert.equal(
      restartedSugg.configured,
      true,
      'promptSuggestion=true must persist across restart',
    );
    assert.equal(restartedSugg.effective, true);
    assert.equal(restartedSugg.applies, 'now');

    // Regression (7463f0608771): explicit ptc=false must project even when upstream config.beta is absent
    const projectedWithoutBeta = (
      server2.engine as unknown as {
        applyRuntimeProviderConfig: (cfg: Record<string, unknown>) => {
          beta?: { ptc?: boolean };
        };
      }
    ).applyRuntimeProviderConfig({});
    assert.equal(
      projectedWithoutBeta.beta?.ptc,
      false,
      'applyRuntimeProviderConfig must synthesize beta.ptc even when config.beta is missing',
    );

    // Regression (7463f0608771): unconditional boot reconciliation & configured/effective separation
    const liveHost2 = server2.engine.getLiveRuntimeHost();
    assert.ok(liveHost2, 'Restarted live runtime host must exist');
    const origGetPtc2 = liveHost2.cliService.getPtcEnabled.bind(
      liveHost2.cliService,
    );
    const origSetPtc2 = liveHost2.cliService.setPtcEnabled.bind(
      liveHost2.cliService,
    );
    let bootReconcileTarget: boolean | undefined;
    liveHost2.cliService.getPtcEnabled = (async () =>
      true) as typeof liveHost2.cliService.getPtcEnabled;
    liveHost2.cliService.setPtcEnabled = (async (val: boolean) => {
      bootReconcileTarget = val;
      throw new Error('simulated runtime ptc write failure');
    }) as typeof liveHost2.cliService.setPtcEnabled;
    await server2.engine.cliChat.syncPersistedFlagsToLiveHost(liveHost2);
    assert.equal(
      bootReconcileTarget,
      false,
      'syncPersistedFlagsToLiveHost must unconditionally reconcile explicit persisted ptc=false',
    );
    const separatedPtc = await server2.engine.cliChat.getFlag('ptc');
    assert.equal(
      separatedPtc.configured,
      false,
      'getFlag must preserve explicit persisted configured=false even when live runtime reports true',
    );
    assert.equal(
      separatedPtc.effective,
      true,
      'getFlag must honestly report live effective=true when reconciliation could not update live host',
    );
    liveHost2.cliService.getPtcEnabled = origGetPtc2;
    liveHost2.cliService.setPtcEnabled = origSetPtc2;
    await server2.engine.cliChat.syncPersistedFlagsToLiveHost(liveHost2);

    // Regression (08de4db3f562): promptSuggestion runtime failure rolls back persisted state
    const origSetSugg2 = liveHost2.cliService.setPromptSuggestionEnabled.bind(
      liveHost2.cliService,
    );
    liveHost2.cliService.setPromptSuggestionEnabled = (async () => {
      throw new Error('simulated runtime promptSuggestion failure');
    }) as typeof liveHost2.cliService.setPromptSuggestionEnabled;
    const failedSuggRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server2.port,
      method: 'PUT',
      path: '/v1/cli/chat/flags/promptSuggestion',
      headers: authHeaders(
        server2.ownerToken,
        server2.port,
        VERIFY_AUTH_OPTIONS,
      ),
      body: JSON.stringify({ enabled: false }),
    });
    assert.ok(
      failedSuggRes.status >= 400,
      'Non-whitelist promptSuggestion failure must return error',
    );
    liveHost2.cliService.setPromptSuggestionEnabled = origSetSugg2;
    const afterFailedSugg = (
      await rawHttpRequest({
        ...VERIFY_HTTP_DEFAULTS,
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/chat/flags/promptSuggestion',
        headers: authHeaders(
          server2.ownerToken,
          server2.port,
          VERIFY_AUTH_OPTIONS,
        ),
      })
    ).json<CliChatFlagState>();
    assert.equal(
      afterFailedSugg.configured,
      true,
      'Failed promptSuggestion update must roll back persisted configured value to true',
    );

    const homeMinimaxAfter = existsSync(homeMinimaxDir)
      ? statSync(homeMinimaxDir).mtimeMs
      : null;
    assert.equal(
      homeMinimaxAfter,
      homeMinimaxBefore,
      '~/.minimax must remain completely untouched by P1-C verification',
    );
    pass(
      'Feature flags (ptc & promptSuggestion) restart persistence & ~/.minimax zero-touch isolation verified',
    );

    console.log(
      `\n[tiny-bunny] P1-C chat & commands verification PASSED (${checks.length} check groups).`,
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

const parsedArgs = parseVerifyArgs(process.argv.slice(2));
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
runP1ChatVerify(parsedArgs)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n[tiny-bunny] P1-C chat verification FAILED:', error);
    process.exit(1);
  });
