import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { CoreSnapshot } from '@tiny-bunny/core-contract';
import type {
  ChatMessage,
  LibraryItem,
  Task,
} from '@tiny-bunny/shared-contract';

import { enforceZeroTelemetryEnvironment } from './data-dir.js';
import {
  syncArtifactCatalogFromRuntime,
  verifyLocalFileBoundary,
  verifyLocalFileBoundaryAsync,
} from './server/artifact-catalog.js';
import {
  BOARD_PROJECTION_MAX_CONCURRENCY,
  type BoardProjectionCliService,
  mapWithConcurrency,
  projectBoardTasksFromRuntime,
} from './server/board-projection.js';
import { type RunningCoreServer, startCoreServer } from './server/index.js';
import { projectReadOnlySessionMessages } from './server/session-access.js';

interface RawHttpResult {
  readonly status: number;
  readonly body: string;
  json<T = unknown>(): T;
}

function httpReq(
  server: RunningCoreServer,
  method: string,
  reqPath: string,
  body?: unknown,
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const serialized = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${server.ownerToken}`,
      Host: `127.0.0.1:${server.port}`,
    };
    if (serialized !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(serialized, 'utf8'));
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: server.port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body: text,
            json<T = unknown>(): T {
              return JSON.parse(text) as T;
            },
          });
        });
      },
    );
    req.on('error', reject);
    if (serialized !== undefined) {
      req.write(serialized);
    }
    req.end();
  });
}

function pass(label: string): void {
  console.log(`PASS: ${label}`);
}

async function run(): Promise<void> {
  enforceZeroTelemetryEnvironment();

  const tempRoot = mkdtempSync(path.join(tmpdir(), 'tiny-bunny-w2-board-'));
  const dataDir = path.join(tempRoot, 'data');
  const workspaceDir = path.join(tempRoot, 'workspace');
  const grantedFolderDir = path.join(tempRoot, 'granted-folder');
  const outsideDir = path.join(tempRoot, 'outside-secret-dir');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(grantedFolderDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  // Create real fixture files inside authorized workspace, a revocable granted folder, + 1 outside-boundary file.
  const reportFile = path.join(workspaceDir, 'final-report.md');
  const tableFile = path.join(workspaceDir, 'metrics.csv');
  const evidenceFile = path.join(workspaceDir, 'verify-trace.log');
  const childDeliverableFile = path.join(workspaceDir, 'child-spec.md');
  const ephemeralFile = path.join(workspaceDir, 'ephemeral-deliverable.md');
  const sameNameAlphaFile = path.join(workspaceDir, 'alpha-summary.md');
  const sameNameBetaFile = path.join(workspaceDir, 'beta-summary.md');
  const miniAppFile = path.join(workspaceDir, 'miniapp-doc.md');
  const grantedDocFile = path.join(grantedFolderDir, 'revocable-brief.md');
  const deletedFile = path.join(workspaceDir, 'already-deleted.md');
  const outsideFile = path.join(outsideDir, 'secret-outside.txt');

  writeFileSync(
    reportFile,
    '# Final Report\n\nVerified deliverable.\n',
    'utf8',
  );
  writeFileSync(tableFile, 'metric,value\nscore,99\n', 'utf8');
  writeFileSync(evidenceFile, 'All checks green.\n', 'utf8');
  writeFileSync(childDeliverableFile, '# Child Subagent Output\n', 'utf8');
  writeFileSync(ephemeralFile, '# Will Be Deleted After Sync\n', 'utf8');
  writeFileSync(sameNameAlphaFile, '# Alpha Summary\n', 'utf8');
  writeFileSync(sameNameBetaFile, '# Beta Summary\n', 'utf8');
  writeFileSync(miniAppFile, '# MiniApp Deliverable\n', 'utf8');
  writeFileSync(grantedDocFile, '# Revocable Folder Deliverable\n', 'utf8');
  writeFileSync(outsideFile, 'TOP SECRET OUTSIDE WORKSPACE\n', 'utf8');

  // Create 55 paginated deliverable files so artifact catalog spans > 50 items across 2 pages.
  const extraArtifactFiles: string[] = [];
  for (let i = 1; i <= 55; i += 1) {
    const f = path.join(
      workspaceDir,
      `batch-doc-${String(i).padStart(2, '0')}.md`,
    );
    writeFileSync(f, `# Batch Document ${i}\n`, 'utf8');
    extraArtifactFiles.push(f);
  }

  let server: RunningCoreServer | undefined;
  let restartedServer: RunningCoreServer | undefined;

  try {
    const permissionReplies: Array<{ requestId: string; reply: unknown }> = [];
    const cancelledAssignments: string[] = [];
    const abortedSessions: string[] = [];

    server = await startCoreServer({
      dataDir,
      runtimeMode: 'offline',
      defaultWorkspaceDir: workspaceDir,
      offlineTurnDelayMs: 5,
      runtimeReplyBridge: {
        replyPermission: async (input) => {
          permissionReplies.push({
            requestId: input.requestId,
            reply: input.reply,
          });
          return { success: true };
        },
        replyQuestionnaire: async (input) => ({
          ok: true,
          requestId: input.requestId,
          sessionId: 'task-001',
          answeredAt: Date.now(),
        }),
      },
    });

    const ownerToken = server.ownerToken;
    const baseTime = 1_770_000_000_000;

    // Seed an installed MiniApp so document matching & writable MiniApp conversation can be verified.
    const internal = server.engine as unknown as {
      runtimeHost?: unknown;
      bunnyMainSessionId?: string;
      bunnyAgentName?: string;
      state: {
        board: {
          miniapps: Array<{
            id: string;
            name: string;
            purpose: string;
            category: string;
            state: string;
          }>;
        };
      };
      syncTasksFromLiveRuntime: (
        host: unknown,
      ) => Promise<{ synced: boolean; hasOpenTasks: boolean }>;
      handleRuntimeGlobalEvent: (event: {
        type: string;
        payload?: unknown;
      }) => Promise<void>;
    };

    internal.state.board.miniapps.push({
      id: 'demo-miniapp',
      name: '文档工坊',
      purpose: '编辑 Markdown 文档',
      category: 'document',
      state: 'running',
    });

    // Build 65 primary tasks (> 50 truncation check):
    // - 55 active/recent via listBunnyAssignmentStatuses (spanning 2 same-name Spaces & 2 Bunny roots)
    // - 10 archived/historical via listDispatchedTaskSessions on old Bunny root `bunny-root-1`
    // - 1 task with missing/unknown native state (`task-unknown`)
    const liveStatuses: Array<{
      sessionId: string;
      title: string;
      state: string;
      spaceId?: string;
      assignerSessionId?: string;
      updatedAtMs: number;
      errorMessage?: string;
      waitingDetail?: string;
      pendingStart?: boolean;
    }> = [
      {
        sessionId: 'task-001',
        title: '重构任务看板',
        state: 'running',
        spaceId: 'space-alpha',
        assignerSessionId: 'bunny-root-2',
        updatedAtMs: baseTime + 100_000,
      },
      {
        sessionId: 'task-002',
        title: '整理季度指标',
        state: 'completed',
        spaceId: 'space-beta',
        assignerSessionId: 'bunny-root-2',
        updatedAtMs: baseTime + 99_000,
      },
      {
        sessionId: 'task-failed-no-reply',
        title: '失败无答复任务',
        state: 'failed',
        spaceId: 'space-alpha',
        assignerSessionId: 'bunny-root-1',
        updatedAtMs: baseTime + 98_000,
        errorMessage: '模型接口超时',
      },
      {
        sessionId: 'task-queued-01',
        title: '排队中的巡检任务',
        state: 'queued',
        spaceId: 'space-beta',
        assignerSessionId: 'bunny-root-2',
        updatedAtMs: baseTime + 97_000,
        pendingStart: true,
      },
      {
        sessionId: 'task-no-artifact',
        title: '无交付物调研任务',
        state: 'completed',
        spaceId: 'space-alpha',
        assignerSessionId: 'bunny-root-2',
        updatedAtMs: baseTime + 96_000,
      },
    ];

    for (let i = 6; i <= 55; i += 1) {
      liveStatuses.push({
        sessionId: `task-${String(i).padStart(3, '0')}`,
        title: `批量任务 #${i}`,
        state: i % 3 === 0 ? 'completed' : 'running',
        spaceId: i % 2 === 0 ? 'space-beta' : 'space-alpha',
        assignerSessionId: i <= 30 ? 'bunny-root-2' : 'bunny-root-1',
        updatedAtMs: baseTime + (100 - i) * 1000,
      });
    }

    const dispatchedOldRoot = [
      ...Array.from({ length: 9 }, (_, idx) => ({
        sessionId: `task-archived-${String(idx + 1).padStart(2, '0')}`,
        assignerSessionId: 'bunny-root-1',
        agentName: 'mavis',
        title: `旧根归档任务 #${idx + 1}`,
        sessionType: 'root' as const,
        archived: true,
        createdAtMs: baseTime - 50_000 + idx * 1000,
        updatedAtMs: baseTime - 10_000 + idx * 1000,
        status: 'completed',
        assignmentCompletionState: 'completed' as const,
      })),
      // Task with missing/unrecognized native state -> must become explicit `stateUnknown: true`.
      {
        sessionId: 'task-unknown',
        assignerSessionId: 'bunny-root-1',
        agentName: 'mavis',
        title: '原生状态缺失任务',
        sessionType: 'root' as const,
        archived: false,
        createdAtMs: baseTime - 60_000,
        updatedAtMs: baseTime - 5_000,
        status: 'idle',
      },
    ];

    // Mock 2-page Artifact Catalog (> 50 artifacts total) with real files, links, evidence, missing, outside-boundary, child-session artifact & duplicates.
    const artifactPage1 = [
      {
        id: 'art-report',
        name: 'final-report.md',
        path: reportFile,
        extension: 'md',
        category: 'document',
        sessionId: 'task-001',
        sessionTitle: '重构任务看板',
        workspaceDir,
        deliveredAtMs: baseTime + 100_000,
        spaceId: 'space-alpha',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      // Duplicate declaration of same file in same space/task/role -> must be deduplicated!
      {
        id: 'art-report-dup',
        name: 'final-report.md',
        path: reportFile,
        extension: 'md',
        category: 'document',
        sessionId: 'task-001',
        sessionTitle: '重构任务看板',
        workspaceDir,
        deliveredAtMs: baseTime + 100_100,
        spaceId: 'space-alpha',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      {
        id: 'art-evidence',
        name: 'verify-trace.log',
        path: evidenceFile,
        extension: 'log',
        category: 'file',
        sessionId: 'task-001',
        sessionTitle: '重构任务看板',
        workspaceDir,
        deliveredAtMs: baseTime + 100_200,
        spaceId: 'space-alpha',
        fileStatus: 'available',
        artifactRole: 'evidence',
      },
      {
        id: 'art-child-spec',
        name: 'child-spec.md',
        path: childDeliverableFile,
        extension: 'md',
        category: 'document',
        sessionId: 'child-a',
        sessionTitle: '子执行：接口设计',
        workspaceDir,
        deliveredAtMs: baseTime + 100_300,
        spaceId: 'space-alpha',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      {
        id: 'art-table',
        name: 'metrics.csv',
        path: tableFile,
        extension: 'csv',
        category: 'spreadsheet',
        sessionId: 'task-002',
        sessionTitle: '整理季度指标',
        workspaceDir,
        deliveredAtMs: baseTime + 99_000,
        spaceId: 'space-beta',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      {
        id: 'art-link-ok',
        name: '在线预览文档',
        path: 'https://example.com/demo-report',
        extension: '',
        category: 'link',
        sessionId: 'task-002',
        sessionTitle: '整理季度指标',
        workspaceDir,
        deliveredAtMs: baseTime + 99_100,
        spaceId: 'space-beta',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      {
        id: 'art-link-xss',
        name: '危险脚本链接',
        path: 'javascript:alert(1)',
        extension: '',
        category: 'link',
        sessionId: 'task-002',
        sessionTitle: '整理季度指标',
        workspaceDir,
        deliveredAtMs: baseTime + 99_200,
        spaceId: 'space-beta',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      {
        id: 'art-missing',
        name: 'already-deleted.md',
        path: deletedFile,
        extension: 'md',
        category: 'document',
        sessionId: 'task-002',
        sessionTitle: '整理季度指标',
        workspaceDir,
        deliveredAtMs: baseTime + 99_300,
        spaceId: 'space-beta',
        fileStatus: 'missing',
        artifactRole: 'deliverable',
      },
      {
        id: 'art-outside',
        name: 'secret-outside.txt',
        path: outsideFile,
        extension: 'txt',
        category: 'file',
        sessionId: 'task-002',
        sessionTitle: '整理季度指标',
        workspaceDir,
        deliveredAtMs: baseTime + 99_400,
        spaceId: 'space-beta',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      {
        id: 'art-ephemeral',
        name: 'ephemeral-deliverable.md',
        path: ephemeralFile,
        extension: 'md',
        category: 'document',
        sessionId: 'task-001',
        sessionTitle: '重构任务看板',
        workspaceDir,
        deliveredAtMs: baseTime + 99_500,
        spaceId: 'space-alpha',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      // Two artifacts with the same display name in two distinct Spaces (both must survive!).
      {
        id: 'art-same-name-alpha',
        name: 'summary.md',
        path: sameNameAlphaFile,
        extension: 'md',
        category: 'document',
        sessionId: 'task-001',
        sessionTitle: '重构任务看板',
        workspaceDir,
        deliveredAtMs: baseTime + 99_600,
        spaceId: 'space-alpha',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      {
        id: 'art-same-name-beta',
        name: 'summary.md',
        path: sameNameBetaFile,
        extension: 'md',
        category: 'document',
        sessionId: 'task-002',
        sessionTitle: '整理季度指标',
        workspaceDir,
        deliveredAtMs: baseTime + 99_700,
        spaceId: 'space-beta',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      },
      ...extraArtifactFiles.slice(0, 30).map((f, idx) => ({
        id: `art-batch-${String(idx + 1).padStart(2, '0')}`,
        name: path.basename(f),
        path: f,
        extension: 'md',
        category: 'document',
        sessionId: 'task-002',
        sessionTitle: '整理季度指标',
        workspaceDir,
        deliveredAtMs: baseTime + 80_000 + idx * 10,
        spaceId: 'space-beta',
        fileStatus: 'available',
        artifactRole: 'deliverable',
      })),
    ];

    const artifactPage2 = extraArtifactFiles.slice(30).map((f, idx) => ({
      id: `art-batch-${String(idx + 31).padStart(2, '0')}`,
      name: path.basename(f),
      path: f,
      extension: 'md',
      category: 'document',
      sessionId: 'task-002',
      sessionTitle: '整理季度指标',
      workspaceDir,
      deliveredAtMs: baseTime + 70_000 + idx * 10,
      spaceId: 'space-beta',
      fileStatus: 'available',
      artifactRole: 'deliverable',
    }));

    let failMessagesReadForSession: string | null = null;
    const rawMessagesBySession: Record<
      string,
      Array<Record<string, unknown>>
    > = {
      'task-001': [
        {
          msgId: 'sys-0',
          role: 'system',
          msgContent: 'INTERNAL SYSTEM PROMPT DO NOT LEAK',
          timestamp: baseTime,
        },
        {
          msgId: 'sys-event',
          role: 'assistant',
          msgType: 3,
          msgContent: 'INTERNAL SYSTEM EVENT',
          timestamp: baseTime + 100,
        },
        {
          msgId: 'tool-0',
          role: 'tool',
          msgContent: 'raw tool stdout',
          timestamp: baseTime + 200,
        },
        {
          msgId: 'u-1',
          role: 'user',
          msgContent:
            '<system-reminder>internal prompt</system-reminder>请帮我重构任务看板（score < 10 <task-report>UNPAIRED_LT_LEAK</task-report>），测试 token Bearer super-secret-token-123456 以及 authorization: bearer lower-secret-token-9999',
          timestamp: baseTime + 500,
        },
        {
          msgId: 'a-kind-internal',
          role: 'assistant',
          kind: 'internal_thought',
          msgContent: 'INTERNAL_KIND_SHOULD_NOT_LEAK',
          timestamp: baseTime + 750,
        },
        {
          msgId: 'a-finish-err',
          role: 'assistant',
          finishReason: 'error',
          msgContent: 'FINISH_ERROR_SHOULD_NOT_LEAK',
          timestamp: baseTime + 800,
        },
        {
          msgId: 'a-sys-err',
          role: 'assistant',
          rawJson: JSON.stringify({ msg_content_source: 'system_error' }),
          msgContent: 'SYSTEM_ERROR_SHOULD_NOT_LEAK',
          timestamp: baseTime + 850,
        },
        {
          msgId: 'a-1',
          role: 'assistant',
          msgContent: `<task-report id="1">hidden xml</task-report>已完成第一阶段拆分，不要泄露 sk-secretkey1234567890abcdef 或 ${ownerToken}。`,
          timestamp: baseTime + 1000,
        },
      ],
      'child-a': [
        {
          msgId: 'cu-1',
          role: 'user',
          msgContent: '子会话：梳理 API 契约',
          timestamp: baseTime + 600,
        },
        {
          msgId: 'ca-1',
          role: 'assistant',
          msgContent: '<wake>ping</wake>子会话已完成契约梳理。',
          timestamp: baseTime + 900,
        },
      ],
      'child-failed': [
        {
          msgId: 'cfu-1',
          role: 'user',
          msgContent: '子会话：执行冒烟检查',
          timestamp: baseTime + 650,
        },
      ],
      'task-failed-no-reply': [
        // Round 1 succeeded, then Round 2 (append) failed with only system_error / internal XML!
        {
          msgId: 'fu-0',
          role: 'user',
          msgContent: '第一轮预检',
          timestamp: baseTime + 500,
        },
        {
          msgId: 'fa-0',
          role: 'assistant',
          msgContent: '第一轮预检已完成。',
          timestamp: baseTime + 600,
        },
        {
          msgId: 'fu-1',
          role: 'user',
          msgContent: '帮我抓取外部站点数据',
          timestamp: baseTime + 700,
        },
        // Only internal XML + system_error assistant rows -> Round 2 has NO visible final reply!
        {
          msgId: 'fa-internal',
          role: 'assistant',
          msgContent: '<task-report>internal failure marker</task-report>',
          timestamp: baseTime + 800,
        },
        {
          msgId: 'fa-sys-err',
          role: 'assistant',
          finishReason: 'error',
          msgContent: 'raw error payload',
          timestamp: baseTime + 850,
        },
      ],
      'task-archived-01': [
        {
          msgId: 'au-1',
          role: 'user',
          msgContent: '旧根归档任务的指令',
          timestamp: baseTime - 20_000,
        },
        {
          msgId: 'aa-1',
          role: 'assistant',
          msgContent: '旧根归档任务已交付完成。',
          timestamp: baseTime - 19_000,
        },
      ],
    };

    const fakeHost = {
      close: async () => undefined,
      cliService: {
        listBunnySpaces: async () => [
          { id: 'space-alpha', name: 'demo-app' },
          { id: 'space-beta', name: 'demo-app' },
        ],
        listBunnyAssignmentStatuses: async (
          _agentName: string,
          limit?: number,
        ) => {
          assert.ok(
            (limit ?? 0) >= 500,
            'Board sync must request >= 500 assignments (no 50 truncation)',
          );
          return liveStatuses.slice(0, limit ?? 500);
        },
        listDispatchedTaskSessions: async (
          rootIds: readonly string[],
          limit?: number,
        ) => {
          assert.ok(
            (limit ?? 0) >= 500,
            'Dispatched query must request >= 500 items',
          );
          return dispatchedOldRoot.filter((item) =>
            rootIds.includes(item.assignerSessionId),
          );
        },
        getSessionTree: async (req: { name?: string }) => {
          if (req.name === 'bunny') {
            return {
              sessions: [
                {
                  session: {
                    sessionId: 'bunny-root-1',
                    agentName: 'bunny',
                    title: 'Bunny Old Segment',
                    status: 'idle',
                    archived: true,
                    updatedAtMs: baseTime - 100_000,
                  },
                },
                {
                  session: {
                    sessionId: 'bunny-root-2',
                    agentName: 'bunny',
                    title: 'Bunny Active Segment',
                    status: 'idle',
                    updatedAtMs: baseTime,
                  },
                },
              ],
              hasMore: false,
            };
          }
          // Supervisor `mavis` tree with 2 child sessions under `task-001` (one completed, one running)
          // plus an unrelated session sharing the same title as `task-001` (must NOT attach!).
          return {
            sessions: [
              {
                session: {
                  sessionId: 'task-001',
                  agentName: 'mavis',
                  title: '重构任务看板',
                  status: 'running',
                  updatedAtMs: baseTime + 100_000,
                },
                childSessions: [
                  {
                    sessionId: 'child-a',
                    parentSessionId: 'task-001',
                    agentName: 'worker-lite',
                    title: '子执行：接口设计',
                    status: { statusType: 0 },
                    updatedAtMs: baseTime + 100_300,
                  },
                  {
                    sessionId: 'child-b',
                    parentSessionId: 'task-001',
                    agentName: 'worker-heavy',
                    title: '子执行：测试验证',
                    status: { statusType: 1 },
                    updatedAtMs: baseTime + 100_400,
                  },
                  {
                    sessionId: 'child-failed',
                    parentSessionId: 'task-001',
                    agentName: 'worker-lite',
                    title: '子执行：失败检查',
                    status: { statusType: 2 },
                    updatedAtMs: baseTime + 100_450,
                  },
                ],
              },
              {
                session: {
                  sessionId: 'unrelated-same-title',
                  agentName: 'mavis',
                  title: '重构任务看板',
                  status: 'completed',
                  updatedAtMs: baseTime + 50_000,
                },
              },
            ],
            hasMore: false,
          };
        },
        listArtifacts: async (query?: { cursor?: string }) => {
          if (!query?.cursor) {
            return {
              artifacts: artifactPage1,
              hasMore: true,
              nextCursor: 'page-2',
              indexing: false,
              indexErrorCount: 0,
              spaces: [
                { id: 'space-alpha', name: 'demo-app', count: 4 },
                { id: 'space-beta', name: 'demo-app', count: 60 },
              ],
            };
          }
          return {
            artifacts: artifactPage2,
            hasMore: false,
            indexing: false,
            indexErrorCount: 0,
            spaces: [
              { id: 'space-alpha', name: 'demo-app', count: 4 },
              { id: 'space-beta', name: 'demo-app', count: 60 },
            ],
          };
        },
        getMessages: async (req: { id: string; limit?: number }) => {
          if (failMessagesReadForSession === req.id) {
            throw new Error('upstream storage timeout');
          }
          return { messages: rawMessagesBySession[req.id] ?? [] };
        },
        listSessions: async () => ({
          sessions: [
            // Normal-looking records (no worker/subagent sessionKind) so this specifically verifies
            // our new `isBackgroundTaskSessionId` filter rather than pre-existing sessionKind filtering!
            {
              sessionId: 'task-001',
              title: '重构任务看板',
              agentName: 'mavis',
              updatedAt: baseTime,
            },
            {
              sessionId: 'child-a',
              title: '子执行：接口设计',
              agentName: 'mavis',
              updatedAt: baseTime,
            },
            {
              sessionId: 'visible-control-sess',
              title: '普通可见会话对照',
              agentName: 'mavis',
              updatedAt: baseTime,
            },
          ],
          hasMore: false,
        }),
        cancelBunnyAssignment: async (input: { sessionId: string }) => {
          cancelledAssignments.push(input.sessionId);
          return { cancelled: true };
        },
        abortSession: async (input: { id: string }) => {
          abortedSessions.push(input.id);
          return { success: true };
        },
      },
    };

    internal.runtimeHost = fakeHost;
    internal.bunnyMainSessionId = 'bunny-root-2';
    internal.bunnyAgentName = 'bunny';

    // =========================================================================
    // GROUP 1: Issue #29 — Board Projection, > 50 Tasks, Same-Name Spaces, Children, stateUnknown
    // =========================================================================
    await internal.syncTasksFromLiveRuntime(fakeHost);

    const tasksRes = await httpReq(server, 'GET', '/v1/tasks');
    assert.equal(tasksRes.status, 200);
    const tasks = tasksRes.json<Task[]>();
    assert.equal(
      tasks.length,
      65,
      'All 65 tasks (55 active/recent + 9 archived + 1 unknown) must be projected without 50 truncation',
    );

    const task001 = tasks.find((t) => t.id === 'task-001');
    const task002 = tasks.find((t) => t.id === 'task-002');
    const taskArchived = tasks.find((t) => t.id === 'task-archived-01');
    const taskUnknown = tasks.find((t) => t.id === 'task-unknown');
    assert.ok(task001 && task002 && taskArchived && taskUnknown);

    // Same-name Spaces isolated strictly by spaceId
    assert.equal(task001.spaceId, 'space-alpha');
    assert.equal(task001.spaceName, 'demo-app');
    assert.equal(task002.spaceId, 'space-beta');
    assert.equal(task002.spaceName, 'demo-app');
    assert.notEqual(task001.spaceId, task002.spaceId);

    // Supervisor children nested under task-001; single completed child NEVER closes parent card; unrelated same-title excluded
    assert.equal(task001.state, 'running');
    assert.equal(task001.childSessions?.length, 3);
    assert.ok(
      task001.childSessions?.some(
        (c) =>
          c.sessionId === 'child-a' &&
          c.state === 'completed' &&
          c.readOnly === true,
      ),
    );
    assert.ok(
      task001.childSessions?.some(
        (c) =>
          c.sessionId === 'child-b' &&
          c.state === 'running' &&
          c.readOnly === true,
      ),
    );
    assert.ok(
      task001.childSessions?.some(
        (c) =>
          c.sessionId === 'child-failed' &&
          c.state === 'failed' &&
          c.readOnly === true,
      ),
    );
    assert.ok(
      !tasks.some((t) => t.id === 'child-a' || t.id === 'child-b'),
      'Child sessions must not appear as top-level task cards',
    );
    assert.ok(
      !task001.childSessions?.some(
        (c) => c.sessionId === 'unrelated-same-title',
      ),
      'Unrelated same-title session must not attach as child',
    );

    // Old-root archived task survives
    assert.equal(taskArchived.archived, true);
    assert.equal(taskArchived.assignerSessionId, 'bunny-root-1');

    // Explicit stateUnknown when native state missing/unrecognized
    assert.equal(taskUnknown.stateUnknown, true);
    assert.equal(taskUnknown.label, '状态未知');
    assert.equal(taskUnknown.canStop, false);
    const stopUnknownRes = await httpReq(
      server,
      'POST',
      '/v1/tasks/task-unknown/stop',
    );
    assert.equal(
      stopUnknownRes.status,
      409,
      'Stopping a stateUnknown task must fail cleanly with 409',
    );

    // task_append updating the same Assignment session never creates duplicate Task cards
    const firstLiveStatus = liveStatuses[0];
    assert.ok(firstLiveStatus, 'Expected initial live status entry');
    liveStatuses[0] = {
      ...firstLiveStatus,
      title: '重构任务看板（追加一轮）',
      updatedAtMs: baseTime + 200_000,
    };
    await internal.syncTasksFromLiveRuntime(fakeHost);
    const tasksAfterAppend = (await httpReq(server, 'GET', '/v1/tasks')).json<
      Task[]
    >();
    assert.equal(
      tasksAfterAppend.length,
      65,
      'task_append must update existing card without creating duplicate',
    );
    assert.equal(
      tasksAfterAppend.find((t) => t.id === 'task-001')?.title,
      '重构任务看板（追加一轮）',
    );

    // Child permission card attaches to parent Assignment task card (`task-001`)
    await internal.handleRuntimeGlobalEvent({
      type: 'permission.ask',
      payload: {
        requestId: 'perm-child-1',
        sessionId: 'child-b',
        agentName: 'worker-heavy',
        toolName: 'run_shell',
        toolDescription: 'pnpm run test',
      },
    });
    const snapAfterPerm = (
      await httpReq(server, 'GET', '/v1/snapshot')
    ).json<CoreSnapshot>();
    const childPermCard = snapAfterPerm.state.cards.find(
      (c) => c.id === 'perm-child-1',
    );
    assert.ok(childPermCard, 'Child session permission card must be published');
    assert.deepEqual(childPermCard.source, {
      kind: 'worker',
      taskId: 'task-001',
    });

    pass(
      'Group 1 (#29): >50 tasks, same-name Space isolation, multi-root/archived, task_append dedupe, child nesting, stateUnknown',
    );

    // =========================================================================
    // GROUP 2: Issue #50 — Native Artifact Catalog, Boundary, Evidence, Missing, Shared Drawer, >50 Pagination
    // =========================================================================
    const artifactsRes = await httpReq(server, 'GET', '/v1/artifacts');
    assert.equal(artifactsRes.status, 200);
    const artifactsPayload = artifactsRes.json<{
      items: LibraryItem[];
      supported: boolean;
      indexing: boolean;
    }>();
    assert.equal(artifactsPayload.supported, true);
    // 11 unique base rows (art-report-dup deduped!) + 55 paginated batch docs = 66 items (> 50!)
    assert.equal(
      artifactsPayload.items.length,
      66,
      'Paginated artifact catalog must return all 66 unique items (>50) and dedupe repeated rows',
    );
    assert.ok(
      !artifactsPayload.items.some((i) => i.id === 'art-report-dup'),
      'Duplicate declaration in same space/task/role must be deduped',
    );

    // Verify NO raw host path leaks to Renderer in /v1/artifacts or /v1/library or /v1/snapshot
    const rawLibraryJson = (await httpReq(server, 'GET', '/v1/library')).body;
    assert.ok(
      !rawLibraryJson.includes(workspaceDir),
      'Library payload must NEVER leak raw workspace host path',
    );
    assert.ok(
      !rawLibraryJson.includes(outsideDir),
      'Library payload must NEVER leak outside host path',
    );

    // Verify same-name deliverables in distinct spaces BOTH exist
    const alphaSummary = artifactsPayload.items.find(
      (i) => i.id === 'art-same-name-alpha',
    );
    const betaSummary = artifactsPayload.items.find(
      (i) => i.id === 'art-same-name-beta',
    );
    assert.equal(alphaSummary?.spaceId, 'space-alpha');
    assert.equal(betaSummary?.spaceId, 'space-beta');

    // Verify role & space filtering
    const evidenceOnly = (
      await httpReq(server, 'GET', '/v1/artifacts?role=evidence')
    ).json<{ items: LibraryItem[] }>().items;
    assert.equal(evidenceOnly.length, 1);
    assert.equal(evidenceOnly[0]?.id, 'art-evidence');
    const alphaDeliverables = (
      await httpReq(
        server,
        'GET',
        '/v1/artifacts?spaceId=space-alpha&role=deliverable',
      )
    ).json<{ items: LibraryItem[] }>().items;
    assert.ok(
      alphaDeliverables.every(
        (i) => i.spaceId === 'space-alpha' && i.role === 'deliverable',
      ),
    );

    // Verify task-001 artifacts include direct deliverable + child-session deliverable + evidence, sharing identical IDs with board.library
    const refreshedTask001 = (await httpReq(server, 'GET', '/v1/tasks'))
      .json<Task[]>()
      .find((t) => t.id === 'task-001');
    assert.ok(refreshedTask001, 'Expected task-001 to exist');
    const task001ArtifactIds = new Set(
      refreshedTask001.artifacts.map((a) => a.id),
    );
    assert.ok(task001ArtifactIds.has('art-report'));
    assert.ok(
      task001ArtifactIds.has('art-child-spec'),
      'Child-session artifact must attach to parent task with identical ID',
    );
    assert.ok(task001ArtifactIds.has('art-evidence'));
    for (const ref of refreshedTask001.artifacts) {
      assert.ok(
        artifactsPayload.items.some((lib) => lib.id === ref.id),
        `Task artifact ref "${ref.id}" must point to identical ID in board.library`,
      );
    }

    // No-deliverable task must NOT have fabricated artifacts
    const taskNoArtifact = (await httpReq(server, 'GET', '/v1/tasks'))
      .json<Task[]>()
      .find((t) => t.id === 'task-no-artifact');
    assert.ok(taskNoArtifact, 'Expected task-no-artifact to exist');
    assert.equal(taskNoArtifact.artifacts.length, 0);

    // Check fileStatus classifications
    const artLinkOk = artifactsPayload.items.find(
      (i) => i.id === 'art-link-ok',
    );
    const artLinkXss = artifactsPayload.items.find(
      (i) => i.id === 'art-link-xss',
    );
    const artMissing = artifactsPayload.items.find(
      (i) => i.id === 'art-missing',
    );
    const artOutside = artifactsPayload.items.find(
      (i) => i.id === 'art-outside',
    );
    const artTable = artifactsPayload.items.find((i) => i.id === 'art-table');
    const artReport = artifactsPayload.items.find((i) => i.id === 'art-report');
    assert.equal(artLinkOk?.openable, 'link');
    assert.equal(artLinkXss?.fileStatus, 'unavailable');
    assert.equal(artMissing?.fileStatus, 'missing');
    assert.equal(artOutside?.fileStatus, 'unavailable');
    assert.equal(
      artReport?.appId,
      'demo-miniapp',
      'Document artifact should match document MiniApp',
    );
    assert.equal(artReport?.openable, 'miniapp');
    assert.equal(
      artTable?.openable,
      'system',
      'Spreadsheet artifact with no spreadsheet MiniApp defaults to system open',
    );

    // Open checks: valid link, MiniApp match, system, no-app (422), missing (410), outside-boundary (403), dangerous link (403), unknown (404)
    const openLinkRes = await httpReq(
      server,
      'POST',
      '/v1/artifacts/art-link-ok/open',
      {},
    );
    assert.equal(openLinkRes.status, 200);
    assert.equal(
      openLinkRes.json<{ mode: string; url: string }>().mode,
      'link',
    );

    const openReportMiniAppRes = await httpReq(
      server,
      'POST',
      '/v1/artifacts/art-report/open',
      { mode: 'miniapp' },
    );
    assert.equal(openReportMiniAppRes.status, 200);
    const openedReport = openReportMiniAppRes.json<{
      mode: string;
      artifactId: string;
      appId: string;
      title: string;
      attachment?: { id: string; name: string };
      hostPath?: string;
    }>();
    assert.equal(openedReport.appId, 'demo-miniapp');
    assert.equal(openedReport.artifactId, 'art-report');
    assert.ok(
      openedReport.attachment?.id,
      'MiniApp open must return an opaque Core-registered AttachmentRef',
    );
    assert.equal(
      openedReport.hostPath,
      undefined,
      'MiniApp open must NEVER expose raw hostPath',
    );

    // Open MiniApp explicitly bound to artifactId (#50) and verify DetailState.activeArtifact carries exact ID & attachment
    const openMiniAppBoundRes = await httpReq(
      server,
      'POST',
      '/v1/miniapps/demo-miniapp/open',
      {
        artifactId: 'art-report',
      },
    );
    assert.equal(openMiniAppBoundRes.status, 200);
    const detailAfterArtifactOpen = (
      await httpReq(server, 'GET', '/v1/miniapps/demo-miniapp/detail')
    ).json<{
      activeArtifact?: {
        artifactId: string;
        title: string;
        attachment?: { id: string };
      };
    }>();
    assert.equal(
      detailAfterArtifactOpen.activeArtifact?.artifactId,
      'art-report',
    );
    assert.equal(
      detailAfterArtifactOpen.activeArtifact?.attachment?.id,
      openedReport.attachment?.id,
    );

    // Explicit incompatible modes must be rejected with 422 ARTIFACT_MODE_UNSUPPORTED (never silently switch modes!)
    const badTableLinkMode = await httpReq(
      server,
      'POST',
      '/v1/artifacts/art-table/open',
      { mode: 'link' },
    );
    assert.equal(badTableLinkMode.status, 422);
    assert.equal(
      badTableLinkMode.json<{ error: { code: string } }>().error.code,
      'ARTIFACT_MODE_UNSUPPORTED',
    );
    const badLinkMiniAppMode = await httpReq(
      server,
      'POST',
      '/v1/artifacts/art-link-ok/open',
      { mode: 'miniapp' },
    );
    assert.equal(badLinkMiniAppMode.status, 422);
    assert.equal(
      badLinkMiniAppMode.json<{ error: { code: string } }>().error.code,
      'ARTIFACT_MODE_UNSUPPORTED',
    );

    const openTableNoAppRes = await httpReq(
      server,
      'POST',
      '/v1/artifacts/art-table/open',
      { mode: 'miniapp' },
    );
    assert.equal(
      openTableNoAppRes.status,
      422,
      'Requesting miniapp mode without matching MiniApp must return 422 ARTIFACT_NO_APP',
    );

    const openTableSystemRes = await httpReq(
      server,
      'POST',
      '/v1/artifacts/art-table/open',
      { mode: 'system' },
    );
    assert.equal(openTableSystemRes.status, 200);
    assert.equal(
      openTableSystemRes.json<{ mode: string; authorized: boolean }>()
        .authorized,
      true,
    );

    assert.equal(
      (await httpReq(server, 'POST', '/v1/artifacts/art-missing/open', {}))
        .status,
      410,
    );
    assert.equal(
      (await httpReq(server, 'POST', '/v1/artifacts/art-outside/open', {}))
        .status,
      403,
    );
    assert.equal(
      (await httpReq(server, 'POST', '/v1/artifacts/art-link-xss/open', {}))
        .status,
      403,
    );
    assert.equal(
      (await httpReq(server, 'POST', '/v1/artifacts/no-such-artifact/open', {}))
        .status,
      404,
    );

    // TOCTOU deletion check: delete file AFTER sync, then open -> 410 AND both library + task.artifacts updated to `missing`!
    unlinkSync(ephemeralFile);
    const openDeletedAfterSyncRes = await httpReq(
      server,
      'POST',
      '/v1/artifacts/art-ephemeral/open',
      {},
    );
    assert.equal(
      openDeletedAfterSyncRes.status,
      410,
      'Deleting a synced file must be caught on open with 410',
    );
    const updatedEphemeral = (await httpReq(server, 'GET', '/v1/library'))
      .json<LibraryItem[]>()
      .find((i) => i.id === 'art-ephemeral');
    assert.equal(updatedEphemeral?.fileStatus, 'missing');
    const task001AfterToctou = (await httpReq(server, 'GET', '/v1/tasks'))
      .json<Task[]>()
      .find((t) => t.id === 'task-001');
    assert.equal(
      task001AfterToctou?.artifacts.find((a) => a.id === 'art-ephemeral')
        ?.fileStatus,
      'missing',
      'TOCTOU deletion must propagate fileStatus=missing to task.artifacts as well',
    );

    // Folder grant -> open succeeds (200) -> revoke-folder -> open immediately blocked (403) & library updated!
    const grantRes = await httpReq(server, 'POST', '/v1/folders/grants', {
      folder: {
        id: 'folder-revocable',
        name: 'granted-folder',
        kind: 'folder',
      },
      path: grantedFolderDir,
      access: 'read',
    });
    assert.equal(grantRes.status, 200);
    server.engine.registerMiniAppArtifact({
      id: 'art-revocable-folder',
      appId: 'demo-miniapp',
      title: 'revocable-brief.md',
      pathOrUrl: grantedDocFile,
      workspaceDir: grantedFolderDir,
    });
    const openRevocableBefore = await httpReq(
      server,
      'POST',
      '/v1/artifacts/art-revocable-folder/open',
      {
        mode: 'miniapp',
      },
    );
    assert.equal(openRevocableBefore.status, 200);
    const revocableAttachment = openRevocableBefore.json<{
      attachment?: {
        id: string;
        name: string;
        mimeType: string;
        sizeBytes: number;
        kind: 'file' | 'image' | 'video';
      };
    }>().attachment;
    assert.ok(
      revocableAttachment?.id,
      'Revocable MiniApp artifact must register opaque attachment',
    );

    const revokeRes = await httpReq(server, 'PUT', '/v1/settings', {
      kind: 'revoke-folder',
      folderId: 'folder-revocable',
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(
      (
        await httpReq(
          server,
          'POST',
          '/v1/artifacts/art-revocable-folder/open',
          {},
        )
      ).status,
      403,
      'Revoking a granted folder must immediately block artifact open even with record.workspaceDir set',
    );
    // Previously registered artifact attachment MUST also be blocked on send after folder revocation!
    const sendRevokedAttRes = await httpReq(
      server,
      'POST',
      '/v1/conversations/miniapp:demo-miniapp/messages',
      {
        requestId: 'req-revoked-artifact-att',
        text: 'try sending revoked artifact attachment',
        attachments: [revocableAttachment],
        folders: [],
      },
    );
    assert.equal(
      sendRevokedAttRes.status,
      403,
      'Sending an artifact attachment after folder revocation must fail with 403 ARTIFACT_UNAUTHORIZED',
    );
    const detailAfterRevoke = (
      await httpReq(server, 'GET', '/v1/miniapps/demo-miniapp/detail')
    ).json<{
      activeArtifact?: { artifactId: string };
    }>();
    assert.equal(
      detailAfterRevoke.activeArtifact,
      undefined,
      'Revoking folder must clear activeArtifact bound to that revoked deliverable',
    );
    const revokedLibItem = (await httpReq(server, 'GET', '/v1/library'))
      .json<LibraryItem[]>()
      .find((i) => i.id === 'art-revocable-folder');
    assert.equal(revokedLibItem?.fileStatus, 'unavailable');

    // Catalog sync running WHILE folder is revoked must still retain candidate path so re-grant recovers immediately!
    const catalogRevokedFile = path.join(
      grantedFolderDir,
      'catalog-revoked.md',
    );
    writeFileSync(catalogRevokedFile, '# Catalog Revoked Recovery\n', 'utf8');
    await internal.syncTasksFromLiveRuntime({
      cliService: {
        listBunnySpaces: async () => [{ id: 'space-alpha', name: 'demo-app' }],
        listBunnyAssignmentStatuses: async () => liveStatuses,
        listArtifacts: async () => ({
          artifacts: [
            ...artifactPage1,
            {
              id: 'art-catalog-revoked',
              name: 'catalog-revoked.md',
              path: catalogRevokedFile,
              extension: 'md',
              category: 'document',
              sessionId: 'task-001',
              sessionTitle: '梳理架构方案',
              workspaceDir: grantedFolderDir,
              deliveredAtMs: Date.now(),
              spaceId: 'space-alpha',
            },
          ],
          hasMore: true,
          nextCursor: 'page-2',
          indexing: false,
          indexErrorCount: 0,
          spaces: [{ id: 'space-alpha', name: 'demo-app', count: 1 }],
        }),
      },
    });
    assert.equal(
      (await httpReq(server, 'GET', '/v1/library'))
        .json<LibraryItem[]>()
        .find((i) => i.id === 'art-catalog-revoked')?.fileStatus,
      'unavailable',
    );

    // Re-granting the same folder must immediately restore BOTH MiniApp and catalog-synced artifacts to available!
    const regrantRes = await httpReq(server, 'POST', '/v1/folders/grants', {
      folder: {
        id: 'folder-revocable',
        name: 'granted-folder',
        kind: 'folder',
      },
      path: grantedFolderDir,
      access: 'read',
    });
    assert.equal(regrantRes.status, 200);
    const restoredLib = (await httpReq(server, 'GET', '/v1/library')).json<
      LibraryItem[]
    >();
    const restoredLibItem = restoredLib.find(
      (i) => i.id === 'art-revocable-folder',
    );
    assert.equal(
      restoredLibItem?.fileStatus,
      'available',
      'Re-granting folder must restore artifact availability',
    );
    assert.equal(
      (
        await httpReq(
          server,
          'POST',
          '/v1/artifacts/art-revocable-folder/open',
          {},
        )
      ).status,
      200,
    );
    const restoredCatalogItem = restoredLib.find(
      (i) => i.id === 'art-catalog-revoked',
    );
    assert.equal(
      restoredCatalogItem?.fileStatus,
      'available',
      'Catalog item synced during revocation must immediately restore on folder re-grant',
    );
    assert.equal(
      restoredCatalogItem?.appId,
      'demo-miniapp',
      'Restored document artifact must re-match MiniApp',
    );
    assert.equal(restoredCatalogItem?.openable, 'miniapp');
    assert.ok(
      !restoredCatalogItem?.summary.includes('不可访问'),
      'Restored artifact summary must clear stale unavailable suffix',
    );
    assert.equal(
      (
        await httpReq(
          server,
          'POST',
          '/v1/artifacts/art-catalog-revoked/open',
          { mode: 'miniapp' },
        )
      ).status,
      200,
    );

    // Recreating a previously missing file (`art-missing`) and revalidating restores MiniApp matching + clean summary
    const recreatedMissingFile = path.join(workspaceDir, 'already-deleted.md');
    writeFileSync(recreatedMissingFile, '# Recreated Report\n', 'utf8');
    await httpReq(server, 'POST', '/v1/folders/grants', {
      folder: {
        id: 'folder-revocable',
        name: 'granted-folder',
        kind: 'folder',
      },
      path: grantedFolderDir,
      access: 'read',
    });
    const recoveredMissing = (await httpReq(server, 'GET', '/v1/library'))
      .json<LibraryItem[]>()
      .find((i) => i.id === 'art-missing');
    assert.equal(recoveredMissing?.fileStatus, 'available');
    assert.equal(
      recoveredMissing?.appId,
      'demo-miniapp',
      'Recovered missing .md must re-match demo-miniapp',
    );
    assert.equal(recoveredMissing?.openable, 'miniapp');
    assert.ok(
      !recoveredMissing?.summary.includes('文件已失效'),
      'Recovered summary must not keep 文件已失效',
    );
    unlinkSync(recreatedMissingFile);
    await httpReq(server, 'POST', '/v1/folders/grants', {
      folder: {
        id: 'folder-revocable',
        name: 'granted-folder',
        kind: 'folder',
      },
      path: grantedFolderDir,
      access: 'read',
    });

    // Fresh Core install with NO `defaultWorkspaceDir` and NO folder grants still allows artifacts
    // inside Core's own managed `dataDir/workspace` (while blocking sibling files in `dataDir`).
    const freshDefaultDataDir = path.join(tempRoot, 'fresh-default-ws-data');
    mkdirSync(freshDefaultDataDir, { recursive: true });
    const freshDefaultServer = await startCoreServer({
      dataDir: freshDefaultDataDir,
      runtimeMode: 'offline',
    });
    try {
      const defaultWsFile = path.join(
        freshDefaultDataDir,
        'workspace',
        'default-ws-report.md',
      );
      writeFileSync(
        defaultWsFile,
        '# Default Managed Workspace Report\n',
        'utf8',
      );
      freshDefaultServer.engine.registerMiniAppArtifact({
        id: 'art-default-ws',
        appId: 'demo-miniapp',
        title: 'default-ws-report.md',
        pathOrUrl: defaultWsFile,
        workspaceDir: path.join(freshDefaultDataDir, 'workspace'),
      });
      assert.equal(
        (
          await httpReq(
            freshDefaultServer,
            'POST',
            '/v1/artifacts/art-default-ws/open',
            {},
          )
        ).status,
        200,
        'Fresh install without external folder grants must allow deliverables in Core-managed dataDir/workspace',
      );
      const privateStateFile = path.join(freshDefaultDataDir, 'state.json');
      assert.throws(
        () =>
          freshDefaultServer.engine.registerMiniAppArtifact({
            id: 'art-private-datadir',
            appId: 'demo-miniapp',
            title: 'state.json',
            pathOrUrl: privateStateFile,
          }),
        /边界|授权|拒绝|ARTIFACT_UNAUTHORIZED/u,
      );
    } finally {
      await freshDefaultServer.close();
    }

    // MiniApp deliverable enters the SAME shared drawer (`board.library`), while missing/outside inputs (even with forged workspaceDir!) are rejected!
    const miniAppLibItem = server.engine.registerMiniAppArtifact({
      id: 'art-from-miniapp',
      appId: 'demo-miniapp',
      title: '小程序产出文档.md',
      pathOrUrl: miniAppFile,
      workspaceDir,
      spaceId: 'space-alpha',
      spaceName: 'demo-app',
    });
    assert.equal(miniAppLibItem.openable, 'miniapp');
    assert.equal(miniAppLibItem.appId, 'demo-miniapp');
    assert.ok(
      (await httpReq(server, 'GET', '/v1/library'))
        .json<LibraryItem[]>()
        .some((i) => i.id === 'art-from-miniapp'),
    );
    assert.equal(
      (await httpReq(server, 'POST', '/v1/artifacts/art-from-miniapp/open', {}))
        .status,
      200,
    );

    const activeServer = server;
    assert.ok(activeServer, 'Expected active core server');
    assert.throws(
      () =>
        activeServer.engine.registerMiniAppArtifact({
          id: 'art-fake-missing',
          appId: 'demo-miniapp',
          title: '不存在的文件.md',
          pathOrUrl: path.join(workspaceDir, 'does-not-exist.md'),
          workspaceDir,
        }),
      /不存在|删除|ARTIFACT_MISSING/u,
    );
    assert.throws(
      () =>
        activeServer.engine.registerMiniAppArtifact({
          id: 'art-fake-outside',
          appId: 'demo-miniapp',
          title: '越界文件.txt',
          pathOrUrl: outsideFile,
          workspaceDir: outsideDir,
        }),
      /边界|授权|拒绝|ARTIFACT_UNAUTHORIZED/u,
    );

    pass(
      'Group 2 (#50): Artifact Catalog (>50 pagination, dedupe, evidence, boundary, missing TOCTOU, MiniApp shared drawer, zero path leak)',
    );

    // =========================================================================
    // GROUP 3: Issue #33 — Read-Only Board Inspection vs Write Authorization Boundary
    // =========================================================================
    // 3a. Primary task, Supervisor child, and archived old-root task are readable with XML stripped & secrets redacted
    const task001MsgsRes = await httpReq(
      server,
      'GET',
      '/v1/sessions/task-001/messages?limit=50',
    );
    assert.equal(task001MsgsRes.status, 200);
    const task001Msgs = task001MsgsRes.json<ChatMessage[]>();
    assert.equal(
      task001Msgs.length,
      2,
      'System/tool/msgType=3 rows must be excluded from read-only projection',
    );
    const combinedTask001Text = task001Msgs
      .map((m) => ('text' in m ? m.text : ''))
      .join('\n');
    assert.ok(!combinedTask001Text.includes('INTERNAL SYSTEM PROMPT'));
    assert.ok(!combinedTask001Text.includes('raw tool stdout'));
    assert.ok(!combinedTask001Text.includes('<system-reminder>'));
    assert.ok(!combinedTask001Text.includes('<task-report'));
    assert.ok(
      !combinedTask001Text.includes('UNPAIRED_LT_LEAK'),
      'Unpaired `<` before `<task-report>` must NOT leak control block',
    );
    assert.ok(
      !combinedTask001Text.includes('INTERNAL_KIND_SHOULD_NOT_LEAK'),
      'Non-empty kind assistant rows must be excluded',
    );
    assert.ok(
      !combinedTask001Text.includes('FINISH_ERROR_SHOULD_NOT_LEAK'),
      'finishReason=error rows must be excluded',
    );
    assert.ok(
      !combinedTask001Text.includes('SYSTEM_ERROR_SHOULD_NOT_LEAK'),
      'system_error rawJson rows must be excluded',
    );
    assert.ok(
      !combinedTask001Text.includes('super-secret-token-123456'),
      'Bearer token must be redacted',
    );
    assert.ok(
      !combinedTask001Text.includes('lower-secret-token-9999'),
      'Lowercase bearer token must be redacted',
    );
    assert.ok(
      !combinedTask001Text.includes('sk-secretkey1234567890abcdef'),
      'API key must be redacted',
    );
    assert.ok(
      !combinedTask001Text.includes(ownerToken),
      'Core ownerToken must be redacted',
    );
    assert.ok(combinedTask001Text.includes('已完成第一阶段拆分'));

    const childMsgsRes = await httpReq(
      server,
      'GET',
      '/v1/sessions/child-a/messages',
    );
    assert.equal(childMsgsRes.status, 200);
    const childMsgs = childMsgsRes.json<ChatMessage[]>();
    assert.equal(childMsgs.length, 2);
    assert.ok(
      !childMsgs
        .map((m) => ('text' in m ? m.text : ''))
        .join('\n')
        .includes('<wake>'),
    );

    // Failed child session with no final reply must surface its OWN independent child terminal notice
    const childFailedMsgsRes = await httpReq(
      server,
      'GET',
      '/v1/sessions/child-failed/messages',
    );
    assert.equal(childFailedMsgsRes.status, 200);
    const childFailedMsgs = childFailedMsgsRes.json<ChatMessage[]>();
    assert.ok(
      childFailedMsgs.some(
        (m) => m.kind === 'notice' && m.text.includes('该子会话未产出最终答复'),
      ),
      'Failed child session with no assistant reply must show independent child terminal notice',
    );
    // Requesting `?limit=1` on failed child session MUST strictly cap returned messages to 1 while keeping terminal notice!
    const childFailedLimit1 = (
      await httpReq(server, 'GET', '/v1/sessions/child-failed/messages?limit=1')
    ).json<ChatMessage[]>();
    assert.equal(
      childFailedLimit1.length,
      1,
      '?limit=1 must never exceed 1 message even when terminal notice is appended',
    );
    assert.equal(childFailedLimit1[0]?.kind, 'notice');

    // Prose containing "basic configuration" must NOT be falsely redacted, while Basic base64 credentials MUST be redacted,
    // and pathological unpaired `<` chains must run in O(n) without blocking!
    const startScanMs = Date.now();
    const proseCheck = projectReadOnlySessionMessages({
      sessionId: 'scan-check',
      rawMessages: [
        {
          msgId: 'm-basic',
          role: 'user',
          msgContent:
            'Please review the basic configuration before deployment. Creds: Basic dXNlcjpwYXNz ' +
            '<'.repeat(50_000) +
            '>',
        },
      ],
    });
    assert.ok(
      Date.now() - startScanMs < 1_000,
      '50k unpaired `<` characters must scan in linear time',
    );
    assert.equal(proseCheck.length, 1);
    const firstProse = proseCheck[0];
    const proseText = firstProse?.kind === 'user' ? firstProse.text : '';
    assert.ok(
      proseText.includes('basic configuration'),
      'Ordinary English "basic configuration" must not be redacted',
    );
    assert.ok(
      !proseText.includes('dXNlcjpwYXNz'),
      'Valid Basic base64 user:pass credential must be redacted',
    );

    const archivedMsgsRes = await httpReq(
      server,
      'GET',
      '/v1/sessions/task-archived-01/messages',
    );
    assert.equal(archivedMsgsRes.status, 200);
    assert.equal(archivedMsgsRes.json<ChatMessage[]>().length, 2);

    // Failed task without final assistant reply must show known user instruction + explicit terminal reason notice
    const failedMsgsRes = await httpReq(
      server,
      'GET',
      '/v1/sessions/task-failed-no-reply/messages',
    );
    assert.equal(failedMsgsRes.status, 200);
    const failedMsgs = failedMsgsRes.json<ChatMessage[]>();
    assert.ok(
      failedMsgs.some(
        (m) => m.kind === 'user' && m.text.includes('抓取外部站点'),
      ),
    );
    assert.ok(
      failedMsgs.some(
        (m) => m.kind === 'notice' && m.text.includes('模型接口超时'),
      ),
      'Failed task with no final reply must surface explicit terminal reason notice',
    );

    // Explicit error on runtime history read failure (503 HISTORY_UNAVAILABLE, never silent empty!)
    failMessagesReadForSession = 'task-001';
    const failedReadRes = await httpReq(
      server,
      'GET',
      '/v1/sessions/task-001/messages',
    );
    failMessagesReadForSession = null;
    assert.equal(failedReadRes.status, 503);
    assert.equal(
      failedReadRes.json<{ error: { code: string } }>().error.code,
      'HISTORY_UNAVAILABLE',
    );

    // 3b. ALL write paths reject background task & child sessions with 403 SESSION_READ_ONLY
    const sendBody = {
      requestId: 'req-ro-1',
      text: '尝试直接写后台任务',
      attachments: [],
      folders: [],
    };
    for (const [label, method, route, body] of [
      [
        'conversations send (task)',
        'POST',
        '/v1/conversations/task-001/messages',
        sendBody,
      ],
      [
        'conversations steer (task)',
        'POST',
        '/v1/conversations/task-001/messages',
        { ...sendBody, requestId: 'req-ro-2', deliveryMode: 'steer' },
      ],
      [
        'conversations enqueue (task)',
        'POST',
        '/v1/conversations/task-001/messages',
        { ...sendBody, requestId: 'req-ro-3', deliveryMode: 'enqueue' },
      ],
      [
        'conversations send (child)',
        'POST',
        '/v1/conversations/child-a/messages',
        { ...sendBody, requestId: 'req-ro-4' },
      ],
      [
        'miniapp spoofed taskId',
        'POST',
        '/v1/conversations/miniapp:task-001/messages',
        { ...sendBody, requestId: 'req-ro-5' },
      ],
      [
        'cli chat send (task)',
        'POST',
        '/v1/cli/chat/conversations/task-001/send',
        { ...sendBody, requestId: 'req-ro-6' },
      ],
      [
        'cli chat btw (task)',
        'POST',
        '/v1/cli/chat/conversations/task-001/btw',
        { requestId: 'req-ro-7', text: '旁问后台' },
      ],
      [
        'cli chat command (task)',
        'POST',
        '/v1/cli/chat/conversations/task-001/commands/execute',
        { commandId: 'compact', args: '' },
      ],
      [
        'cli session patch (task)',
        'PATCH',
        '/v1/cli/chat/sessions/task-001',
        { title: '篡改标题' },
      ],
      [
        'cli session fork (task)',
        'POST',
        '/v1/cli/chat/sessions/task-001/fork',
        {},
      ],
      [
        'cli session rewind preview (task)',
        'POST',
        '/v1/cli/chat/sessions/task-001/rewind/preview',
        { messageId: 'u-1', includeFileChanges: false },
      ],
      [
        'cli session rewind apply (task)',
        'POST',
        '/v1/cli/chat/sessions/task-001/rewind',
        { previewId: 'rwnd-1' },
      ],
      [
        'cli session edit message (task)',
        'PATCH',
        '/v1/cli/chat/sessions/task-001/messages/u-1',
        { text: '篡改消息' },
      ],
      [
        'cli chat create goal (task)',
        'POST',
        '/v1/cli/chat/conversations/task-001/goal',
        { objective: '篡改目标' },
      ],
      [
        'conversations compact (task)',
        'POST',
        '/v1/conversations/task-001/compact',
        {},
      ],
      [
        'conversations turn-over prepare (task)',
        'POST',
        '/v1/conversations/task-001/turn-over/prepare',
        undefined,
      ],
      ['child-only stop', 'POST', '/v1/tasks/child-a/stop', undefined],
    ] as const) {
      const res = await httpReq(server, method, route, body);
      assert.equal(
        res.status,
        403,
        `${label} must return 403 (got ${res.status}: ${res.body})`,
      );
      assert.equal(
        res.json<{ error: { code: string } }>().error.code,
        'SESSION_READ_ONLY',
        `${label} code must be SESSION_READ_ONLY`,
      );
    }

    // Background task & child sessions NEVER leak into visible CLI sessions list (while control visible session DOES appear!)
    const visibleSessionsRes = await httpReq(
      server,
      'GET',
      '/v1/cli/chat/sessions',
    );
    assert.equal(visibleSessionsRes.status, 200);
    const visibleSessions = visibleSessionsRes.json<{
      sessions: Array<{ title: string }>;
    }>().sessions;
    assert.equal(
      visibleSessions.length,
      1,
      'Only the normal visible control session must appear; task-001 and child-a must be filtered by background-task index',
    );
    assert.equal(visibleSessions[0]?.title, '普通可见会话对照');

    // 3c. Fail-closed for unknown / forged / Cron / unregistered miniapp / invalid limit query
    assert.equal(
      (
        await httpReq(
          server,
          'GET',
          '/v1/sessions/unknown-session-xyz/messages',
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await httpReq(
          server,
          'GET',
          '/v1/sessions/session:0123456789abcdef/messages',
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await httpReq(
          server,
          'GET',
          '/v1/sessions/miniapp:unregistered-app/messages',
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await httpReq(
          server,
          'GET',
          '/v1/sessions/task-001/messages?limit=10abc',
        )
      ).status,
      400,
    );
    assert.equal(
      (await httpReq(server, 'GET', '/v1/sessions/task-001/messages?limit=-5'))
        .status,
      400,
    );
    assert.equal(
      (
        await httpReq(
          server,
          'POST',
          '/v1/conversations/unknown-session-xyz/messages',
          sendBody,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await httpReq(
          server,
          'PATCH',
          '/v1/cli/chat/sessions/session:0123456789abcdef',
          { title: 'forged' },
        )
      ).status,
      404,
    );

    // 3d. Independent permission reply works WITHOUT unlocking direct write to task/child
    const permReplyRes = await httpReq(
      server,
      'POST',
      '/v1/permissions/perm-child-1',
      { reply: 'allow-once' },
    );
    assert.equal(permReplyRes.status, 204);
    assert.equal(permissionReplies.length, 1);
    assert.equal(permissionReplies[0]?.requestId, 'perm-child-1');
    const postApprovalWriteRes = await httpReq(
      server,
      'POST',
      '/v1/conversations/task-001/messages',
      {
        ...sendBody,
        requestId: 'req-ro-after-perm',
      },
    );
    assert.equal(
      postApprovalWriteRes.status,
      403,
      'Approving a permission card must NOT unlock direct writes to the background task',
    );

    // 3e. Targeted stopTask stops ONLY the selected task (queued -> cancelBunnyAssignment; running -> abortSession)
    const stopQueuedRes = await httpReq(
      server,
      'POST',
      '/v1/tasks/task-queued-01/stop',
    );
    assert.equal(stopQueuedRes.status, 204);
    assert.deepEqual(cancelledAssignments, ['task-queued-01']);

    const stopRunningRes = await httpReq(
      server,
      'POST',
      '/v1/tasks/task-001/stop',
    );
    assert.equal(stopRunningRes.status, 204);
    assert.deepEqual(abortedSessions, ['task-001']);
    const stoppedTask001 = (await httpReq(server, 'GET', '/v1/tasks'))
      .json<Task[]>()
      .find((t) => t.id === 'task-001');
    assert.equal(stoppedTask001?.state, 'stopped');
    assert.equal(
      stoppedTask001?.canStop,
      false,
      'Stopped task must immediately clear canStop to false',
    );

    // 3f. Bunny main & active MiniApp conversations remain 100% writable and isolated
    const bunnyWriteRes = await httpReq(
      server,
      'POST',
      '/v1/conversations/bunny/messages',
      {
        requestId: 'req-bunny-ok',
        text: '主线对话保持完全可写',
        attachments: [],
        folders: [],
      },
    );
    assert.equal(bunnyWriteRes.status, 200);

    const miniAppWriteRes = await httpReq(
      server,
      'POST',
      '/v1/conversations/miniapp:demo-miniapp/messages',
      {
        requestId: 'req-miniapp-ok',
        text: '小程序对话保持完全可写',
        attachments: [],
        folders: [],
      },
    );
    assert.equal(miniAppWriteRes.status, 200);
    await server.engine.waitForIdle();

    const snapFinal = (
      await httpReq(server, 'GET', '/v1/snapshot')
    ).json<CoreSnapshot>();
    const bunnyAllText = snapFinal.state.bunny.messages
      .map((m) => ('text' in m ? m.text : ''))
      .join('\n');
    assert.ok(
      !bunnyAllText.includes('已完成第一阶段拆分'),
      'Reading background task session must never leak into Bunny main conversation',
    );

    // Verify `?limit=` is respected on Bunny main and MiniApp conversations as well
    const bunnyLimited = (
      await httpReq(server, 'GET', '/v1/sessions/bunny/messages?limit=1')
    ).json<ChatMessage[]>();
    assert.equal(
      bunnyLimited.length,
      1,
      '?limit=1 must bound returned Bunny main messages',
    );
    const miniAppLimited = (
      await httpReq(
        server,
        'GET',
        '/v1/sessions/miniapp:demo-miniapp/messages?limit=1',
      )
    ).json<ChatMessage[]>();
    assert.equal(
      miniAppLimited.length,
      1,
      '?limit=1 must bound returned MiniApp messages',
    );

    pass(
      'Group 3 (#33): Read-only Board inspection (XML/secret redaction, 503 failure), all write paths 403, fail-closed 404, independent approve/stop, writable Bunny & MiniApp',
    );

    // =========================================================================
    // GROUP 4: Persistence Across Core Restart
    // =========================================================================
    await server.close();
    server = undefined;

    restartedServer = await startCoreServer({
      dataDir,
      runtimeMode: 'offline',
      defaultWorkspaceDir: workspaceDir,
    });

    // IMMEDIATELY after restart (BEFORE any live sync!), verify persisted background task & child
    // sessions are already write-protected (403) and offline uncached history returns explicit 503!
    const writeAfterRestartRes = await httpReq(
      restartedServer,
      'POST',
      '/v1/conversations/child-a/messages',
      {
        requestId: 'req-restart-ro',
        text: '重启后首次同步前尝试写入子会话',
        attachments: [],
        folders: [],
      },
    );
    assert.equal(writeAfterRestartRes.status, 403);
    assert.equal(
      writeAfterRestartRes.json<{ error: { code: string } }>().error.code,
      'SESSION_READ_ONLY',
    );
    const offlineUncachedHistoryRes = await httpReq(
      restartedServer,
      'GET',
      '/v1/sessions/task-001/messages',
    );
    assert.equal(
      offlineUncachedHistoryRes.status,
      503,
      'Offline uncached background task history must return explicit 503 HISTORY_UNAVAILABLE instead of 200 []',
    );

    const restartedTasks = (
      await httpReq(restartedServer, 'GET', '/v1/tasks')
    ).json<Task[]>();
    assert.equal(
      restartedTasks.length,
      65,
      'All 65 tasks must survive Core restart',
    );
    const restartedTask001 = restartedTasks.find((t) => t.id === 'task-001');
    assert.equal(restartedTask001?.spaceId, 'space-alpha');
    assert.equal(restartedTask001?.childSessions?.length, 3);

    const restartedLibrary = (
      await httpReq(restartedServer, 'GET', '/v1/library')
    ).json<LibraryItem[]>();
    assert.equal(
      restartedLibrary.length,
      69,
      'All 67 catalog items + 2 MiniApp deliverables must survive Core restart',
    );

    // Persisted private artifact index allows system-open AND TOCTOU re-checks immediately after restart!
    assert.equal(
      (
        await httpReq(restartedServer, 'POST', '/v1/artifacts/art-table/open', {
          mode: 'system',
        })
      ).status,
      200,
      'System-openable artifact must remain openable immediately after Core restart',
    );
    assert.equal(
      (
        await httpReq(
          restartedServer,
          'POST',
          '/v1/artifacts/art-from-miniapp/open',
          {},
        )
      ).status,
      200,
    );
    unlinkSync(miniAppFile);
    assert.equal(
      (
        await httpReq(
          restartedServer,
          'POST',
          '/v1/artifacts/art-from-miniapp/open',
          {},
        )
      ).status,
      410,
      'Deleting a MiniApp deliverable after Core restart must still be caught with 410 (no !hostPath bypass)',
    );

    const restartedInternal = restartedServer.engine as unknown as {
      bunnyMainSessionId?: string;
      bunnyAgentName?: string;
      syncTasksFromLiveRuntime: (
        host: unknown,
      ) => Promise<{ synced: boolean; hasOpenTasks: boolean }>;
    };
    restartedInternal.bunnyMainSessionId = 'bunny-root-2';
    restartedInternal.bunnyAgentName = 'bunny';

    // Partial pagination failure (page 2 throws) + transient getSessionTree throw must NEVER wipe
    // previously synced page-2 items OR previously synced childSessions!
    const status0 = liveStatuses[0];
    const status1 = liveStatuses[1];
    const firstArtifact = artifactPage1[0];
    assert.ok(status0 && status1 && firstArtifact, 'Expected fixture rows');
    await restartedInternal.syncTasksFromLiveRuntime({
      cliService: {
        listBunnySpaces: async () => [
          { id: 'space-alpha', name: 'demo-app' },
          { id: 'space-beta', name: 'demo-app' },
        ],
        listBunnyAssignmentStatuses: async () => [status0, status1],
        getSessionTree: async () => {
          throw new Error('transient session tree error');
        },
        listArtifacts: async (query?: { cursor?: string }) => {
          if (!query?.cursor) {
            return {
              artifacts: [firstArtifact],
              hasMore: true,
              nextCursor: 'page-2-fail',
              indexing: false,
              indexErrorCount: 0,
              spaces: [{ id: 'space-alpha', name: 'demo-app', count: 1 }],
            };
          }
          throw new Error('transient page 2 catalog timeout');
        },
      },
    });
    const task001AfterTreeErr = (
      await httpReq(restartedServer, 'GET', '/v1/tasks')
    )
      .json<Task[]>()
      .find((t) => t.id === 'task-001');
    assert.equal(
      task001AfterTreeErr?.childSessions?.length,
      3,
      'Transient getSessionTree error must preserve existing childSessions',
    );
    const libraryAfterPartialFail = (
      await httpReq(restartedServer, 'GET', '/v1/library')
    ).json<LibraryItem[]>();
    assert.ok(
      libraryAfterPartialFail.some((i) => i.id === 'art-batch-55'),
      'Page-2 failure must preserve previously synced page-2 deliverables in board.library',
    );
    const task002AfterPartialFail = (
      await httpReq(restartedServer, 'GET', '/v1/tasks')
    )
      .json<Task[]>()
      .find((t) => t.id === 'task-002');
    assert.ok(
      task002AfterPartialFail,
      'Historical task-002 must exist after partial sync',
    );
    assert.ok(
      task002AfterPartialFail.artifacts.some((a) => a.id === 'art-batch-55'),
      'Page-2 failure must preserve previously synced page-2 deliverables in task.artifacts',
    );
    assert.ok(
      task002AfterPartialFail.artifacts.some((a) => a.id === 'art-table'),
      'Partial sync must preserve existing art-table ref on task-002 before full prune',
    );
    assert.equal(
      (
        await httpReq(
          restartedServer,
          'POST',
          '/v1/artifacts/art-batch-55/open',
          {},
        )
      ).status,
      200,
      'Page-2 failure must keep private host path intact so preserved page-2 item stays openable',
    );

    // After a COMPLETE live catalog sync (hasMore: false) that drops previously catalog-managed items,
    // prune them from BOTH board.library AND unprojected historical tasks (e.g. task-002)!
    await restartedInternal.syncTasksFromLiveRuntime({
      cliService: {
        listBunnySpaces: async () => [{ id: 'space-alpha', name: 'demo-app' }],
        listBunnyAssignmentStatuses: async () => [status0],
        listArtifacts: async () => ({
          artifacts: [firstArtifact],
          hasMore: false,
          indexing: false,
          indexErrorCount: 0,
          spaces: [{ id: 'space-alpha', name: 'demo-app', count: 1 }],
        }),
      },
    });
    const prunedLibrary = (
      await httpReq(restartedServer, 'GET', '/v1/library')
    ).json<LibraryItem[]>();
    assert.ok(
      prunedLibrary.some((i) => i.id === 'art-report'),
      'Active catalog item must stay',
    );
    assert.ok(
      !prunedLibrary.some((i) => i.id === 'art-table'),
      'Removed catalog item must be pruned after restart',
    );
    assert.ok(
      prunedLibrary.some((i) => i.id === 'art-from-miniapp'),
      'Non-catalog MiniApp deliverable must survive catalog prune',
    );
    const unprojectedTask002 = (
      await httpReq(restartedServer, 'GET', '/v1/tasks')
    )
      .json<Task[]>()
      .find((t) => t.id === 'task-002');
    assert.ok(
      unprojectedTask002,
      'Historical unprojected task-002 must remain preserved after complete catalog sync',
    );
    assert.ok(
      !unprojectedTask002.artifacts.some((a) => a.id === 'art-table'),
      'Complete catalog sync must also prune removed refs from unprojected historical tasks',
    );

    // When a pruned artifact REAPPEARS for an unprojected historical task (currently having 0 artifacts),
    // task-002 must regain the artifact ref cleanly!
    const artTableRow = artifactPage1.find((a) => a.id === 'art-table');
    assert.ok(artTableRow, 'Expected art-table row');
    await restartedInternal.syncTasksFromLiveRuntime({
      cliService: {
        listBunnySpaces: async () => [{ id: 'space-alpha', name: 'demo-app' }],
        listBunnyAssignmentStatuses: async () => [status0],
        listArtifacts: async () => ({
          artifacts: [firstArtifact, artTableRow],
          hasMore: false,
          indexing: false,
          indexErrorCount: 0,
          spaces: [{ id: 'space-alpha', name: 'demo-app', count: 1 }],
        }),
      },
    });
    const reappearedTask002 = (
      await httpReq(restartedServer, 'GET', '/v1/tasks')
    )
      .json<Task[]>()
      .find((t) => t.id === 'task-002');
    assert.ok(
      reappearedTask002?.artifacts.some((a) => a.id === 'art-table'),
      'Unprojected historical task with 0 prior refs must regain reappearing catalog artifacts',
    );

    // Direct regression checks: cursor continuation beyond maxPages (#50), two-pass child dedupe + newer-timestamp merge + expansion-failure incomplete flag (#29)
    const resumedPage1 = await syncArtifactCatalogFromRuntime({
      cliService: {
        listArtifacts: async (q) =>
          !q?.cursor
            ? {
                artifacts: [firstArtifact],
                hasMore: true,
                nextCursor: 'resume-p2',
                indexing: false,
                indexErrorCount: 0,
                spaces: [{ id: 'space-alpha', name: 'demo-app', count: 2 }],
              }
            : {
                artifacts: [artTableRow],
                hasMore: false,
                indexing: false,
                indexErrorCount: 0,
                spaces: [{ id: 'space-alpha', name: 'demo-app', count: 2 }],
              },
      },
      spaceNamesById: new Map([['space-alpha', 'demo-app']]),
      childToTaskId: new Map(),
      knownTaskSessionIds: new Set(['task-001', 'task-002']),
      miniAppSessionToAppId: new Map(),
      miniapps: [],
      authorizedFolderPaths: [workspaceDir],
      maxPages: 1,
    });
    assert.equal(resumedPage1.incomplete, true);
    assert.equal(resumedPage1.nextCursor, 'resume-p2');
    const resumedPage2 = await syncArtifactCatalogFromRuntime({
      cliService: {
        listArtifacts: async (q) => {
          assert.equal(q?.cursor, 'resume-p2');
          return {
            artifacts: [artTableRow],
            hasMore: false,
            indexing: false,
            indexErrorCount: 0,
            spaces: [{ id: 'space-alpha', name: 'demo-app', count: 2 }],
          };
        },
      },
      spaceNamesById: new Map([['space-alpha', 'demo-app']]),
      childToTaskId: new Map(),
      knownTaskSessionIds: new Set(['task-001', 'task-002']),
      miniAppSessionToAppId: new Map(),
      miniapps: [],
      authorizedFolderPaths: [workspaceDir],
      startCursor: resumedPage1.nextCursor,
      maxPages: 1,
    });
    assert.equal(resumedPage2.incomplete, false);
    assert.equal(resumedPage2.resumedFromCursor, true);
    assert.ok(resumedPage2.items.some((i) => i.id === 'art-table'));

    const twoPassProjection = await projectBoardTasksFromRuntime({
      cliService: {
        listBunnySpaces: async () => [],
        listBunnyAssignmentStatuses: async (_agent, lim) => {
          if ((lim ?? 0) > 2) throw new Error('expansion failed');
          return [
            {
              sessionId: 'task-B',
              title: 'Task B',
              state: 'running',
              createdAtMs: 1000,
              updatedAtMs: 2000,
              pendingStart: false,
            },
            {
              sessionId: 'task-A',
              title: 'Task A',
              state: 'running',
              createdAtMs: 1000,
              updatedAtMs: 1000,
              pendingStart: false,
            },
          ];
        },
        listDispatchedTaskSessions: async (rootIds) => {
          if (rootIds.length > 1) {
            return [
              {
                sessionId: 'task-A',
                assignerSessionId: 'root-1',
                agentName: 'mavis',
                sessionType: 'root' as const,
                title: 'Task A',
                status: 'running',
                createdAtMs: 1000,
                updatedAtMs: 1000,
                archived: false,
              },
              {
                sessionId: 'task-B',
                assignerSessionId: 'root-2',
                agentName: 'mavis',
                sessionType: 'root' as const,
                title: 'Task B',
                status: 'running',
                createdAtMs: 1000,
                updatedAtMs: 1000,
                archived: false,
              },
            ];
          }
          return [
            {
              sessionId: 'task-A',
              assignerSessionId: 'root-1',
              agentName: 'mavis',
              sessionType: 'root' as const,
              title: 'Task A',
              status: 'completed',
              createdAtMs: 1000,
              updatedAtMs: 5000,
              archived: true,
            },
          ];
        },
        getSessionTree: async (opts) => {
          if (opts.name === 'mavis') throw new Error('partial tree failure');
          return {
            sessions: [
              {
                session: {
                  sessionId: 'child-moved',
                  parentSessionId: 'task-B',
                  title: 'Child Moved',
                  updatedAt: 3000,
                },
              },
            ],
            hasMore: false,
          };
        },
      },
      bunnyAgentName: 'bunny',
      bunnyMainSessionId: 'root-2',
      knownBunnyRootSessionIds: ['root-1', 'root-2'],
      existingTasks: [
        {
          id: 'task-A',
          title: 'Task A',
          label: '进行中',
          state: 'running',
          updatedAt: '2026-01-01T00:00:00.000Z',
          sessionId: 'task-A',
          artifacts: [],
          childSessions: [
            {
              sessionId: 'child-moved',
              title: 'Child Moved',
              state: 'running',
              updatedAt: '2026-01-01T00:00:00.000Z',
              readOnly: true,
            },
          ],
        },
      ],
      limit: 2,
    });
    assert.equal(
      twoPassProjection.incomplete,
      true,
      'Expansion failure must mark projection.incomplete = true',
    );
    const projA = twoPassProjection.tasks.find((t) => t.id === 'task-A');
    const projB = twoPassProjection.tasks.find((t) => t.id === 'task-B');
    assert.ok(projA && projB, 'Expected projected task-A and task-B');
    assert.equal(
      projA.archived,
      true,
      'Multi-root merge must prefer newer updatedAtMs record',
    );
    assert.ok(
      projB.childSessions?.some((c) => c.sessionId === 'child-moved'),
      'Native owner task-B must hold child-moved',
    );
    assert.ok(
      !projA.childSessions?.some((c) => c.sessionId === 'child-moved'),
      'Old parent task-A must NOT duplicate child-moved when task-B owns it natively',
    );
    assert.equal(twoPassProjection.childToTaskId.get('child-moved'), 'task-B');

    // Disabling/removing a matched MiniApp immediately recalculates available local deliverables to `system` openable!
    const restartedRemoveFn = restartedServer.engine as unknown as {
      removeMiniAppFromBoard: (appId: string) => boolean;
    };
    restartedRemoveFn.removeMiniAppFromBoard('demo-miniapp');
    const reportAfterMiniAppRemoved = (
      await httpReq(restartedServer, 'GET', '/v1/library')
    )
      .json<LibraryItem[]>()
      .find((i) => i.id === 'art-report');
    assert.equal(
      reportAfterMiniAppRemoved?.appId,
      undefined,
      'Removing MiniApp must clear appId on available artifacts',
    );
    assert.equal(
      reportAfterMiniAppRemoved?.openable,
      'system',
      'Removing MiniApp must switch available artifact to system openable',
    );
    assert.equal(
      (
        await httpReq(
          restartedServer,
          'POST',
          '/v1/artifacts/art-report/open',
          { mode: 'system' },
        )
      ).status,
      200,
    );

    pass(
      'Group 4: Tasks, Spaces, child sessions, Artifact Library, and read-only session guards persist across Core restart',
    );

    // Group 5: Event-loop responsiveness regression test for multi-thousand-artifact catalog sync.
    // Verifies that a 5 ms timer fires during syncArtifactCatalogFromRuntime (would be 0 if synchronous
    // verification were restored), while preserving deterministic ordering, deduplication, and symlink rejection.
    const asyncBenchRoot = path.join(tempRoot, 'async-responsiveness');
    const asyncRoots: string[] = [];
    for (let r = 0; r < 5; r += 1) {
      const rootDir = path.join(asyncBenchRoot, `root-${r}`);
      mkdirSync(rootDir, { recursive: true });
      asyncRoots.push(rootDir);
    }
    const asyncTargetRoot = asyncRoots[asyncRoots.length - 1] ?? asyncBenchRoot;
    const asyncRows: Array<{
      id: string;
      name: string;
      path: string;
      extension: string;
      category: string;
      sessionId: string;
      sessionTitle: string;
      workspaceDir: string;
      deliveredAtMs: number;
    }> = [];
    const asyncFileCount = 2000;
    for (let i = 0; i < asyncFileCount; i += 1) {
      const filePath = path.join(
        asyncTargetRoot,
        `async-doc-${String(i).padStart(4, '0')}.md`,
      );
      writeFileSync(filePath, `# Async Doc ${i}\n`, 'utf8');
      asyncRows.push({
        id: `async-art-${String(i).padStart(4, '0')}`,
        name: `async-doc-${String(i).padStart(4, '0')}.md`,
        path: filePath,
        extension: 'md',
        category: 'document',
        sessionId: 'task-async-bench',
        sessionTitle: 'Async Bench Task',
        workspaceDir: asyncTargetRoot,
        deliveredAtMs: baseTime + i,
      });
    }
    // Add a duplicate path row (must be deduplicated in favor of async-art-0000) and a symlink escape row.
    const firstAsyncFile = asyncRows[0]?.path;
    assert.ok(firstAsyncFile, 'Expected first async fixture file');
    asyncRows.push({
      id: 'async-art-dup',
      name: 'async-doc-dup.md',
      path: firstAsyncFile,
      extension: 'md',
      category: 'document',
      sessionId: 'task-async-bench',
      sessionTitle: 'Async Bench Task',
      workspaceDir: asyncTargetRoot,
      deliveredAtMs: baseTime + asyncFileCount + 1,
    });
    const escapeSymlinkPath = path.join(asyncTargetRoot, 'escape-link.txt');
    symlinkSync(outsideFile, escapeSymlinkPath);
    asyncRows.push({
      id: 'async-art-escape',
      name: 'escape-link.txt',
      path: escapeSymlinkPath,
      extension: 'txt',
      category: 'document',
      sessionId: 'task-async-bench',
      sessionTitle: 'Async Bench Task',
      workspaceDir: asyncTargetRoot,
      deliveredAtMs: baseTime + asyncFileCount + 2,
    });

    let timerTicksDuringSync = 0;
    const responsivenessTimer = setInterval(() => {
      timerTicksDuringSync += 1;
    }, 5);
    let asyncSyncResult: Awaited<
      ReturnType<typeof syncArtifactCatalogFromRuntime>
    >;
    try {
      const pageSize = 200;
      asyncSyncResult = await syncArtifactCatalogFromRuntime({
        cliService: {
          listArtifacts: async (query) => {
            const offset = query?.cursor ? Number(query.cursor) : 0;
            const slice = asyncRows.slice(offset, offset + pageSize);
            const nextOffset = offset + slice.length;
            return {
              artifacts: slice,
              hasMore: nextOffset < asyncRows.length,
              ...(nextOffset < asyncRows.length
                ? { nextCursor: String(nextOffset) }
                : {}),
              indexing: false,
              indexErrorCount: 0,
              spaces: [],
            };
          },
        },
        spaceNamesById: new Map(),
        childToTaskId: new Map(),
        knownTaskSessionIds: new Set(['task-async-bench']),
        miniAppSessionToAppId: new Map(),
        miniapps: [],
        authorizedFolderPaths: asyncRoots,
      });
    } finally {
      clearInterval(responsivenessTimer);
    }

    assert.equal(asyncSyncResult.supported, true);
    assert.equal(
      asyncSyncResult.items.length,
      asyncFileCount + 1,
      'Duplicate row must be deduplicated while retaining all unique valid files and the unavailable escape row',
    );
    assert.equal(
      asyncSyncResult.items[0]?.id,
      'async-art-0000',
      'First row must preserve deterministic order and win deduplication',
    );
    assert.equal(
      asyncSyncResult.items[asyncFileCount - 1]?.id,
      `async-art-${String(asyncFileCount - 1).padStart(4, '0')}`,
      'Last valid row must preserve deterministic order',
    );
    assert.equal(
      asyncSyncResult.recordsById.has('async-art-dup'),
      false,
      'Duplicate artifact row must be deduplicated',
    );
    const escapeItem =
      asyncSyncResult.recordsById.get('async-art-escape')?.item;
    assert.equal(
      escapeItem?.fileStatus,
      'unavailable',
      'Symlink pointing outside authorized roots must remain unavailable under async verification',
    );
    assert.equal(escapeItem?.openable, 'unavailable');
    assert.ok(
      timerTicksDuringSync >= 2,
      `Expected 5 ms timer to fire during ${asyncFileCount}-artifact sync (got ${timerTicksDuringSync} ticks); synchronous verification may have been restored`,
    );

    pass(
      `Group 5: Async bounded artifact sync yielded to event loop (${timerTicksDuringSync} x 5 ms timer ticks across ${asyncFileCount} artifacts / ${asyncRoots.length} roots) with deterministic order, deduplication, and symlink rejection`,
    );

    // Group 6: Sync/async boundary error-code parity & concurrent mutation guards during async catalog sync.
    const parityRoot = path.join(tempRoot, 'boundary-parity');
    mkdirSync(parityRoot, { recursive: true });
    const parityRegFile = path.join(parityRoot, 'regular.txt');
    writeFileSync(parityRegFile, 'regular file', 'utf8');
    const parityMissingPath = path.join(parityRoot, 'does-not-exist.md');
    const parityNotDirPath = path.join(parityRegFile, 'nested.md');
    const parityLoopA = path.join(parityRoot, 'loop-a.md');
    const parityLoopB = path.join(parityRoot, 'loop-b.md');
    symlinkSync(parityLoopB, parityLoopA);
    symlinkSync(parityLoopA, parityLoopB);

    const parityCases: Array<{
      readonly label: string;
      readonly targetPath: string;
      readonly expectedStatus: 'missing' | 'unavailable';
    }> = [
      {
        label: 'ENOENT',
        targetPath: parityMissingPath,
        expectedStatus: 'missing',
      },
      {
        label: 'ENOTDIR',
        targetPath: parityNotDirPath,
        expectedStatus: 'missing',
      },
      {
        label: 'ELOOP',
        targetPath: parityLoopA,
        expectedStatus: 'unavailable',
      },
    ];

    const lockedDir = path.join(parityRoot, 'locked-dir');
    const lockedChild = path.join(lockedDir, 'secret.md');
    let lockedDirChmodApplied = false;
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      mkdirSync(lockedDir, { recursive: true });
      writeFileSync(lockedChild, 'locked', 'utf8');
      chmodSync(lockedDir, 0o000);
      lockedDirChmodApplied = true;
      parityCases.push({
        label: 'EACCES',
        targetPath: lockedChild,
        expectedStatus: 'unavailable',
      });
    }

    try {
      for (const tc of parityCases) {
        const syncRes = verifyLocalFileBoundary(tc.targetPath, parityRoot, [
          parityRoot,
        ]);
        const asyncRes = await verifyLocalFileBoundaryAsync(
          tc.targetPath,
          parityRoot,
          [parityRoot],
        );
        assert.equal(
          syncRes.fileStatus,
          tc.expectedStatus,
          `Sync boundary check for ${tc.label} must return ${tc.expectedStatus}`,
        );
        assert.deepEqual(
          asyncRes,
          syncRes,
          `Async and sync boundary checks must match identically for ${tc.label}`,
        );
      }
    } finally {
      if (lockedDirChmodApplied) {
        chmodSync(lockedDir, 0o755);
      }
    }

    // Concurrent mutation guard: openArtifact (missing) + removeMiniAppFromBoard during an in-flight
    // async syncTasksFromLiveRuntime (after chunk 0 has verified the file as available) must NOT be
    // overwritten by stale batch snapshots at commit time.
    const restartedStateEngine = restartedServer.engine as unknown as {
      state: {
        board: {
          miniapps: Array<{
            id: string;
            name: string;
            purpose: string;
            category: string;
            state: string;
          }>;
        };
      };
    };
    restartedStateEngine.state.board.miniapps.push({
      id: 'race-miniapp',
      name: '并发测试工坊',
      purpose: '编辑 Markdown 文档',
      category: 'document',
      state: 'running',
    });

    const concurrentRaceDir = path.join(workspaceDir, 'concurrent-race-batch');
    mkdirSync(concurrentRaceDir, { recursive: true });
    const concurrentRaceFile = path.join(
      concurrentRaceDir,
      'concurrent-race.md',
    );
    writeFileSync(concurrentRaceFile, '# Concurrent Race\n', 'utf8');
    const deletedBeforeSyncFile = path.join(
      concurrentRaceDir,
      'deleted-before-sync.md',
    );
    writeFileSync(deletedBeforeSyncFile, '# Deleted Before Sync\n', 'utf8');
    const seedRaceRow = {
      id: 'art-concurrent-race',
      name: 'concurrent-race.md',
      path: concurrentRaceFile,
      extension: 'md',
      category: 'document',
      sessionId: 'task-001',
      sessionTitle: 'Q2 Market Research',
      workspaceDir,
      spaceId: 'space-alpha',
      deliveredAtMs: baseTime + 9000,
    };
    const deletedBeforeSyncRow = {
      id: 'art-deleted-before-sync',
      name: 'deleted-before-sync.md',
      path: deletedBeforeSyncFile,
      extension: 'md',
      category: 'document',
      sessionId: 'task-001',
      sessionTitle: 'Q2 Market Research',
      workspaceDir,
      spaceId: 'space-alpha',
      deliveredAtMs: baseTime + 9000.5,
    };
    const reportRaceRow = {
      id: 'art-report',
      name: 'q2-report.md',
      path: reportFile,
      extension: 'md',
      category: 'document',
      sessionId: 'task-001',
      sessionTitle: 'Q2 Market Research',
      workspaceDir,
      spaceId: 'space-alpha',
      deliveredAtMs: baseTime + 9001,
    };
    const raceFillerRows: Array<typeof seedRaceRow> = [];
    for (let i = 0; i < 600; i += 1) {
      const fillerPath = path.join(
        concurrentRaceDir,
        `filler-${String(i).padStart(3, '0')}.md`,
      );
      writeFileSync(fillerPath, `# Filler ${i}\n`, 'utf8');
      raceFillerRows.push({
        id: `art-race-filler-${String(i).padStart(3, '0')}`,
        name: `filler-${String(i).padStart(3, '0')}.md`,
        path: fillerPath,
        extension: 'md',
        category: 'document',
        sessionId: 'task-001',
        sessionTitle: 'Q2 Market Research',
        workspaceDir,
        spaceId: 'space-alpha',
        deliveredAtMs: baseTime + 9010 + i,
      });
    }

    await restartedInternal.syncTasksFromLiveRuntime({
      cliService: {
        listSessions: async () => [],
        listArtifacts: async () => ({
          artifacts: [seedRaceRow, deletedBeforeSyncRow, reportRaceRow],
          hasMore: false,
          indexing: false,
          indexErrorCount: 0,
          spaces: [{ id: 'space-alpha', name: 'Alpha Space' }],
        }),
      },
      bunnyAgentName: 'bunny',
      bunnyMainSessionId: 'bunny-root-2',
    });

    const beforeRaceLibrary = (
      await httpReq(restartedServer, 'GET', '/v1/library')
    ).json<LibraryItem[]>();
    assert.equal(
      beforeRaceLibrary.find((i) => i.id === 'art-concurrent-race')?.fileStatus,
      'available',
    );
    assert.equal(
      beforeRaceLibrary.find((i) => i.id === 'art-deleted-before-sync')
        ?.fileStatus,
      'available',
    );
    assert.equal(
      beforeRaceLibrary.find((i) => i.id === 'art-deleted-before-sync')?.appId,
      'race-miniapp',
    );
    assert.equal(
      beforeRaceLibrary.find((i) => i.id === 'art-report')?.appId,
      'race-miniapp',
    );

    // Delete deletedBeforeSyncFile before starting the sync so the catalog sync itself marks it
    // missing; concurrent MiniApp removal must NOT bump artifactStatusRevisionById and falsely
    // preserve the stale `available` status at pre-commit reconciliation.
    unlinkSync(deletedBeforeSyncFile);

    // Trigger an async sync with 603 rows so chunk 0 verifies seedRaceRow & reportRaceRow as available
    // (with race-miniapp matched) and deletedBeforeSyncRow as missing, then during a mid-batch
    // event-loop yield delete concurrentRaceFile, open it via HTTP (410 -> missing), and remove
    // race-miniapp before the sync commits.
    const activeRestartedServer = restartedServer;
    let raceSyncDone = false;
    let concurrentMutationRanInFlight = false;
    let concurrentMutationPromise: Promise<void> | undefined;
    const raceSyncPromise = restartedInternal
      .syncTasksFromLiveRuntime({
        cliService: {
          listSessions: async () => [],
          listArtifacts: async () => {
            concurrentMutationPromise = new Promise<void>((resolve, reject) => {
              setTimeout(() => {
                void (async () => {
                  try {
                    concurrentMutationRanInFlight = !raceSyncDone;
                    unlinkSync(concurrentRaceFile);
                    const openMissingDuringSync = await httpReq(
                      activeRestartedServer,
                      'POST',
                      '/v1/artifacts/art-concurrent-race/open',
                      {},
                    );
                    assert.equal(
                      openMissingDuringSync.status,
                      410,
                      'Concurrent openArtifact on deleted file during sync must return 410',
                    );
                    assert.equal(
                      restartedRemoveFn.removeMiniAppFromBoard('race-miniapp'),
                      true,
                      'Concurrent MiniApp removal during sync must succeed',
                    );
                    activeRestartedServer.engine.registerMiniAppArtifact({
                      id: 'art-race-filler-000',
                      appId: 'direct-miniapp',
                      title: 'Direct MiniApp Deliverable',
                      pathOrUrl: reportFile,
                      workspaceDir,
                    });
                    activeRestartedServer.engine.addLibraryItem({
                      id: 'art-race-filler-001',
                      title: 'Direct Library Item Update',
                      kind: 'document',
                      source: { kind: 'bunny' },
                      createdAt: new Date(baseTime + 9999).toISOString(),
                      summary: '直接写入的交付物',
                      fileStatus: 'available',
                      openable: 'system',
                    });
                    resolve();
                  } catch (err) {
                    reject(err);
                  }
                })();
              }, 5);
            });
            return {
              artifacts: [
                seedRaceRow,
                deletedBeforeSyncRow,
                reportRaceRow,
                ...raceFillerRows,
              ],
              hasMore: false,
              indexing: false,
              indexErrorCount: 0,
              spaces: [{ id: 'space-alpha', name: 'Alpha Space' }],
            };
          },
        },
        bunnyAgentName: 'bunny',
        bunnyMainSessionId: 'bunny-root-2',
      })
      .finally(() => {
        raceSyncDone = true;
      });

    await raceSyncPromise;
    assert.ok(
      concurrentMutationPromise,
      'Expected concurrent mutation to start',
    );
    await concurrentMutationPromise;
    assert.equal(
      concurrentMutationRanInFlight,
      true,
      'Concurrent openArtifact and MiniApp removal must execute while async catalog sync is still in flight',
    );

    const afterRaceLibrary = (
      await httpReq(restartedServer, 'GET', '/v1/library')
    ).json<LibraryItem[]>();
    const raceItemAfter = afterRaceLibrary.find(
      (i) => i.id === 'art-concurrent-race',
    );
    assert.equal(
      raceItemAfter?.fileStatus,
      'missing',
      'Concurrent openArtifact -> missing update during async sync must NOT be overwritten by stale chunk snapshot',
    );
    assert.equal(raceItemAfter?.openable, 'unavailable');
    const deletedBeforeSyncAfter = afterRaceLibrary.find(
      (i) => i.id === 'art-deleted-before-sync',
    );
    assert.equal(
      deletedBeforeSyncAfter?.fileStatus,
      'missing',
      'Concurrent MiniApp removal during async sync must NOT falsely preserve stale available status for newly missing artifacts',
    );
    assert.equal(deletedBeforeSyncAfter?.openable, 'unavailable');
    const reportItemAfter = afterRaceLibrary.find((i) => i.id === 'art-report');
    assert.equal(
      reportItemAfter?.appId,
      undefined,
      'Concurrent MiniApp removal during async sync must NOT be overwritten by stale miniapps snapshot',
    );
    assert.equal(reportItemAfter?.openable, 'system');
    const directMiniAppAfter = afterRaceLibrary.find(
      (i) => i.id === 'art-race-filler-000',
    );
    assert.equal(
      directMiniAppAfter?.title,
      'Direct MiniApp Deliverable',
      'Concurrent registerMiniAppArtifact write during async sync must NOT be overwritten by stale catalog snapshot',
    );
    assert.equal(directMiniAppAfter?.source.kind, 'miniapp');
    const directLibraryAfter = afterRaceLibrary.find(
      (i) => i.id === 'art-race-filler-001',
    );
    assert.equal(
      directLibraryAfter?.title,
      'Direct Library Item Update',
      'Concurrent addLibraryItem write during async sync must NOT be overwritten by stale catalog snapshot',
    );

    // Double-concurrency guard: a direct registerMiniAppArtifact write (catalogManaged = false)
    // followed by a folderAuthVersion change during the same async catalog sync window must NOT
    // reset the write-version baseline in the folderAuthVersion recheck loop or re-add the item
    // to catalogManagedArtifactIds at commit time.
    const doubleRaceFolder = path.join(tempRoot, 'double-race-folder');
    mkdirSync(doubleRaceFolder, { recursive: true });
    await restartedInternal.syncTasksFromLiveRuntime({
      cliService: {
        listSessions: async () => [],
        listArtifacts: async () => {
          activeRestartedServer.engine.registerMiniAppArtifact({
            id: 'art-race-filler-002',
            appId: 'direct-miniapp',
            title: 'Direct MiniApp Across Auth Recheck',
            pathOrUrl: reportFile,
            workspaceDir,
          });
          activeRestartedServer.engine.grantFolder({
            folder: {
              id: 'folder-double-race',
              name: 'double-race-folder',
              kind: 'folder',
            },
            path: doubleRaceFolder,
            access: 'read',
          });
          return {
            artifacts: [reportRaceRow, ...raceFillerRows.slice(0, 5)],
            hasMore: false,
            indexing: false,
            indexErrorCount: 0,
            spaces: [{ id: 'space-alpha', name: 'Alpha Space' }],
          };
        },
      },
      bunnyAgentName: 'bunny',
      bunnyMainSessionId: 'bunny-root-2',
    });
    const afterDoubleRaceLibrary = (
      await httpReq(restartedServer, 'GET', '/v1/library')
    ).json<LibraryItem[]>();
    const doubleRaceItem = afterDoubleRaceLibrary.find(
      (i) => i.id === 'art-race-filler-002',
    );
    assert.equal(
      doubleRaceItem?.title,
      'Direct MiniApp Across Auth Recheck',
      'Direct registerMiniAppArtifact write followed by folderAuthVersion change during sync must NOT be overwritten by rechecked catalog snapshot',
    );
    assert.equal(doubleRaceItem?.source.kind, 'miniapp');
    const managedIdsAfterDoubleRace = (
      restartedServer.engine as unknown as {
        catalogManagedArtifactIds: Set<string>;
      }
    ).catalogManagedArtifactIds;
    assert.equal(
      managedIdsAfterDoubleRace.has('art-race-filler-002'),
      false,
      'Direct registerMiniAppArtifact write followed by folderAuthVersion change must NOT be re-added to catalogManagedArtifactIds',
    );

    // Concurrent MiniApp mutation during async revoke-folder revalidation:
    // revoking a folder must still transition all revoked artifacts to `unavailable` even when
    // recomputeArtifactsMiniAppOpenability runs mid-revalidation.
    const revokeRaceDir = path.join(tempRoot, 'revoke-race-folder');
    mkdirSync(revokeRaceDir, { recursive: true });
    const grantRevokeRaceRes = await httpReq(
      restartedServer,
      'POST',
      '/v1/folders/grants',
      {
        folder: {
          id: 'folder-revoke-race',
          name: 'revoke-race-folder',
          kind: 'folder',
        },
        path: revokeRaceDir,
        access: 'read',
      },
    );
    assert.equal(grantRevokeRaceRes.status, 200);

    restartedStateEngine.state.board.miniapps.push({
      id: 'revoke-race-miniapp',
      name: '撤销并发测试工坊',
      purpose: '编辑 Markdown 文档',
      category: 'document',
      state: 'running',
    });

    const revokeRaceRows: Array<typeof seedRaceRow> = [];
    for (let i = 0; i < 300; i += 1) {
      const revokeFile = path.join(
        revokeRaceDir,
        `revoked-${String(i).padStart(3, '0')}.md`,
      );
      writeFileSync(revokeFile, `# Revoke Race ${i}\n`, 'utf8');
      revokeRaceRows.push({
        id: `art-revoke-race-${String(i).padStart(3, '0')}`,
        name: `revoked-${String(i).padStart(3, '0')}.md`,
        path: revokeFile,
        extension: 'md',
        category: 'document',
        sessionId: 'task-001',
        sessionTitle: 'Q2 Market Research',
        workspaceDir: revokeRaceDir,
        spaceId: 'space-alpha',
        deliveredAtMs: baseTime + 11000 + i,
      });
    }

    await restartedInternal.syncTasksFromLiveRuntime({
      cliService: {
        listSessions: async () => [],
        listArtifacts: async () => ({
          artifacts: [reportRaceRow, ...revokeRaceRows],
          hasMore: false,
          indexing: false,
          indexErrorCount: 0,
          spaces: [{ id: 'space-alpha', name: 'Alpha Space' }],
        }),
      },
      bunnyAgentName: 'bunny',
      bunnyMainSessionId: 'bunny-root-2',
    });

    const beforeRevokeLibrary = (
      await httpReq(restartedServer, 'GET', '/v1/library')
    ).json<LibraryItem[]>();
    assert.equal(
      beforeRevokeLibrary.find((i) => i.id === 'art-revoke-race-000')
        ?.fileStatus,
      'available',
    );
    assert.equal(
      beforeRevokeLibrary.find((i) => i.id === 'art-revoke-race-000')?.appId,
      'revoke-race-miniapp',
    );

    const restartedEventsEngine = restartedServer.engine as unknown as {
      events: {
        emit: (
          payload: {
            readonly type: string;
            readonly item?: LibraryItem;
          },
          at?: string,
        ) => unknown;
      };
      state: {
        board: {
          library: LibraryItem[];
        };
      };
    };
    const originalEventsEmit = restartedEventsEngine.events.emit.bind(
      restartedEventsEngine.events,
    );
    let revokeDone = false;
    let miniAppRemovedDuringRevoke = false;
    let unavailableCountAtMutation = 0;
    let stillAvailableCountAtMutation = 0;
    let revalidationSignalSeen = false;
    let resolveMidRevalidationRemoval!: () => void;
    let rejectMidRevalidationRemoval!: (err: unknown) => void;
    const midRevalidationRemovalPromise = new Promise<void>(
      (resolve, reject) => {
        resolveMidRevalidationRemoval = resolve;
        rejectMidRevalidationRemoval = reject;
      },
    );

    // Anchor removeMiniAppFromBoard deterministically to the first `library.added` event
    // transitioning an `art-revoke-race-*` item to `unavailable` (which only fires after
    // `onFolderRevoked` completes and chunk 0 of `revalidateAllArtifactsBoundaryAsync` runs),
    // then execute on `setImmediate` at the chunk-0/chunk-1 yield boundary while chunks 1..N
    // are still pending.
    restartedEventsEngine.events.emit = (payload, at) => {
      const emitted = originalEventsEmit(payload, at);
      if (
        !revalidationSignalSeen &&
        payload.type === 'library.added' &&
        payload.item?.id.startsWith('art-revoke-race-') &&
        payload.item.fileStatus === 'unavailable'
      ) {
        revalidationSignalSeen = true;
        setImmediate(() => {
          try {
            const liveRevokeItems =
              restartedEventsEngine.state.board.library.filter((item) =>
                item.id.startsWith('art-revoke-race-'),
              );
            unavailableCountAtMutation = liveRevokeItems.filter(
              (item) => item.fileStatus === 'unavailable',
            ).length;
            stillAvailableCountAtMutation = liveRevokeItems.filter(
              (item) => item.fileStatus === 'available',
            ).length;
            miniAppRemovedDuringRevoke = !revokeDone;
            assert.equal(
              restartedRemoveFn.removeMiniAppFromBoard('revoke-race-miniapp'),
              true,
              'Concurrent MiniApp removal during revoke-folder revalidation must succeed',
            );
            resolveMidRevalidationRemoval();
          } catch (err) {
            rejectMidRevalidationRemoval(err);
          }
        });
      }
      return emitted;
    };

    let revokeRaceRes: Awaited<ReturnType<typeof httpReq>>;
    try {
      const revokeRacePromise = httpReq(
        restartedServer,
        'PUT',
        '/v1/settings',
        {
          kind: 'revoke-folder',
          folderId: 'folder-revoke-race',
        },
      ).finally(() => {
        revokeDone = true;
      });
      revokeRaceRes = await revokeRacePromise;
      assert.equal(
        revalidationSignalSeen,
        true,
        'Expected in-flight revalidation library.added signal to fire during revoke-folder',
      );
      await midRevalidationRemovalPromise;
    } finally {
      restartedEventsEngine.events.emit = originalEventsEmit;
    }
    assert.equal(revokeRaceRes.status, 200);
    assert.equal(
      miniAppRemovedDuringRevoke,
      true,
      'MiniApp removal must execute while async revoke-folder revalidation is still in flight',
    );
    assert.ok(
      unavailableCountAtMutation > 0,
      `Expected chunk 0 of revalidateAllArtifactsBoundaryAsync to have already marked items unavailable (got ${unavailableCountAtMutation})`,
    );
    assert.ok(
      stillAvailableCountAtMutation > 0,
      `Expected remaining chunks of revalidateAllArtifactsBoundaryAsync to still be pending/available at mutation time (got ${stillAvailableCountAtMutation})`,
    );

    const afterRevokeLibrary = (
      await httpReq(restartedServer, 'GET', '/v1/library')
    ).json<LibraryItem[]>();
    const revokedItemsAfter = afterRevokeLibrary.filter((i) =>
      i.id.startsWith('art-revoke-race-'),
    );
    assert.equal(revokedItemsAfter.length, revokeRaceRows.length);
    for (const item of revokedItemsAfter) {
      assert.equal(
        item.fileStatus,
        'unavailable',
        `Revoked artifact ${item.id} must become unavailable even when MiniApp openability recomputes mid-revalidation`,
      );
      assert.equal(item.openable, 'unavailable');
    }

    const verifiedParityLabels = parityCases.map((tc) => tc.label).join('/');
    const eaccesSkipNote = lockedDirChmodApplied
      ? ''
      : ' (EACCES skipped on win32/root)';
    pass(
      `Group 6: Sync/async boundary error-code parity (${verifiedParityLabels})${eaccesSkipNote} and concurrent openArtifact / MiniApp mutation guards during async catalog sync & folder revocation verified`,
    );

    // Group 7: Parallel board projection equivalence, concurrency cap reversion guard,
    // error parity, and single-flight + trailing task sync coalescing.
    {
      const delay = (ms: number): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, ms));

      const buildParallelFixture = (skewed: boolean) => {
        let inFlight = 0;
        let maxInFlight = 0;
        const track = async <T>(ms: number, fn: () => T): Promise<T> => {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          try {
            if (ms > 0) await delay(ms);
            return fn();
          } finally {
            inFlight -= 1;
          }
        };

        const rootIds = [
          'root-1',
          'root-2',
          'root-3',
          'root-4',
          'root-5',
          'root-6',
        ];
        const extraAgentNames = [
          'mavis',
          'coder-a',
          'coder-b',
          'reviewer-c',
          'planner-d',
        ];

        const cliService: BoardProjectionCliService = {
          listBunnySpaces: () =>
            track(skewed ? 35 : 0, () => [
              { id: 'sp-1', name: 'Space One' },
              { id: 'sp-2', name: 'Space Two' },
            ]),
          listBunnyAssignmentStatuses: async (_agent, _lim) =>
            track(skewed ? 5 : 0, () => [
              {
                sessionId: 't-shared',
                assignerSessionId: 'root-1',
                title: 'Shared Task',
                state: 'running',
                spaceId: 'sp-1',
                createdAtMs: 1000,
                updatedAtMs: 3000,
                pendingStart: false,
              },
              {
                sessionId: 't-2',
                assignerSessionId: 'root-2',
                title: 'Task Two',
                state: 'completed',
                spaceId: 'sp-2',
                createdAtMs: 1000,
                updatedAtMs: 2000,
                pendingStart: false,
              },
            ]),
          listDispatchedTaskSessions: async (assignerIds, _lim) => {
            if (assignerIds.length > 1) {
              return track(skewed ? 10 : 0, () => [
                {
                  sessionId: 't-shared',
                  assignerSessionId: 'root-1',
                  agentName: 'coder-a',
                  sessionType: 'root' as const,
                  title: 'Shared Initial',
                  status: 'running',
                  createdAtMs: 1000,
                  updatedAtMs: 4000,
                  archived: false,
                },
                {
                  sessionId: 't-2',
                  assignerSessionId: 'root-2',
                  agentName: 'coder-b',
                  sessionType: 'root' as const,
                  title: 'Task Two',
                  status: 'completed',
                  createdAtMs: 1000,
                  updatedAtMs: 2000,
                  archived: false,
                },
                {
                  sessionId: 't-3',
                  assignerSessionId: 'root-3',
                  agentName: 'reviewer-c',
                  sessionType: 'root' as const,
                  title: 'Task Three',
                  status: 'running',
                  createdAtMs: 1000,
                  updatedAtMs: 2500,
                  archived: false,
                },
                {
                  sessionId: 't-4',
                  assignerSessionId: 'root-4',
                  agentName: 'planner-d',
                  sessionType: 'root' as const,
                  title: 'Task Four',
                  status: 'completed',
                  createdAtMs: 1000,
                  updatedAtMs: 2600,
                  archived: false,
                },
              ]);
            }
            const rootId = assignerIds[0] ?? '';
            const rootIdx = rootIds.indexOf(rootId);
            // Reverse delay so later roots resolve BEFORE earlier roots
            const rootDelay = skewed ? (rootIds.length - rootIdx) * 8 : 0;
            return track(rootDelay, () => {
              // Deliberately emit equal-timestamp records for `t-shared` across multiple roots
              // so tie-breaking order MUST follow `allRootIds` order, not completion order.
              if (rootId === 'root-1') {
                return [
                  {
                    sessionId: 't-shared',
                    assignerSessionId: 'root-1',
                    agentName: 'coder-a',
                    sessionType: 'root' as const,
                    title: 'From Root 1',
                    status: 'running',
                    createdAtMs: 1000,
                    updatedAtMs: 5000,
                    archived: false,
                  },
                ];
              }
              if (rootId === 'root-6') {
                return [
                  {
                    sessionId: 't-shared',
                    assignerSessionId: 'root-6',
                    agentName: 'coder-a',
                    sessionType: 'root' as const,
                    title: 'From Root 6 (Tie Winner)',
                    status: 'running',
                    createdAtMs: 1000,
                    updatedAtMs: 5000,
                    archived: true,
                  },
                ];
              }
              return [
                {
                  sessionId: `t-extra-${rootId}`,
                  assignerSessionId: rootId,
                  agentName:
                    extraAgentNames[rootIdx % extraAgentNames.length] ??
                    'mavis',
                  sessionType: 'root' as const,
                  title: `Extra ${rootId}`,
                  status: 'completed',
                  createdAtMs: 1000,
                  updatedAtMs: 3000 + rootIdx,
                  archived: false,
                },
              ];
            });
          },
          getSessionTree: async (req) => {
            if (req.name === 'bunny') {
              return track(skewed ? 20 : 0, () => ({
                sessions: rootIds.map((id) => ({
                  session: {
                    sessionId: id,
                    agentName: 'bunny',
                    title: `Root ${id}`,
                    updatedAtMs: 1000,
                  },
                })),
                hasMore: false,
              }));
            }
            const agentIdx = extraAgentNames.indexOf(req.name ?? '');
            // Reverse delay so later extra agents resolve BEFORE earlier ones
            const agentDelay = skewed
              ? (extraAgentNames.length - Math.max(0, agentIdx)) * 8
              : 0;
            return track(agentDelay, () => ({
              sessions: [
                {
                  // Duplicate node ID `child-contested` across agents to verify first-writer semantics
                  session: {
                    sessionId: 'child-contested',
                    parentSessionId: 't-shared',
                    agentName: req.name,
                    title: `Contested by ${req.name}`,
                    status: 'running',
                    updatedAtMs: 6000 + agentIdx,
                  },
                },
                {
                  session: {
                    sessionId: `child-${req.name}`,
                    parentSessionId: 't-shared',
                    agentName: req.name,
                    title: `Child of ${req.name}`,
                    status: 'completed',
                    updatedAtMs: 7000 + agentIdx,
                  },
                },
              ],
              hasMore: false,
            }));
          },
        };

        return {
          cliService,
          rootIds,
          getMaxInFlight: () => maxInFlight,
        };
      };

      const serializeResult = (
        res: Awaited<ReturnType<typeof projectBoardTasksFromRuntime>>,
      ) => ({
        tasks: res.tasks,
        knownTaskSessionIds: [...res.knownTaskSessionIds],
        knownChildSessionIds: [...res.knownChildSessionIds],
        childToTaskId: [...res.childToTaskId.entries()],
        spaceNamesById: [...res.spaceNamesById.entries()],
        discoveredRootSessionIds: res.discoveredRootSessionIds,
        hasOpenTasks: res.hasOpenTasks,
        incomplete: res.incomplete,
      });

      const baselineFixture = buildParallelFixture(false);
      const baselineResult = await projectBoardTasksFromRuntime({
        cliService: baselineFixture.cliService,
        bunnyAgentName: 'bunny',
        bunnyMainSessionId: 'root-1',
        knownBunnyRootSessionIds: baselineFixture.rootIds,
        existingTasks: [],
        limit: 4,
      });

      const skewedFixture = buildParallelFixture(true);
      const skewedResult = await projectBoardTasksFromRuntime({
        cliService: skewedFixture.cliService,
        bunnyAgentName: 'bunny',
        bunnyMainSessionId: 'root-1',
        knownBunnyRootSessionIds: skewedFixture.rootIds,
        existingTasks: [],
        limit: 4,
      });

      assert.deepEqual(
        serializeResult(skewedResult),
        serializeResult(baselineResult),
        'Out-of-order parallel RPC resolution must produce byte-for-byte identical BoardProjectionResult',
      );
      assert.equal(
        skewedResult.tasks.find((t) => t.id === 't-shared')?.archived,
        true,
        'Equal-timestamp tie-breaking must preserve allRootIds order (root-6 wins over root-1)',
      );
      assert.equal(
        skewedResult.tasks
          .find((t) => t.id === 't-shared')
          ?.childSessions?.find((c) => c.sessionId === 'child-contested')
          ?.title,
        'Contested by mavis',
        'First-writer treeNodesById semantics must preserve extraAgents order',
      );
      assert.ok(
        skewedFixture.getMaxInFlight() > 1,
        `Reversion guard: expected max_in_flight > 1 on multi-root/multi-agent projection, got ${skewedFixture.getMaxInFlight()}`,
      );
      assert.ok(
        skewedFixture.getMaxInFlight() <= BOARD_PROJECTION_MAX_CONCURRENCY,
        `Concurrency cap guard: expected max_in_flight <= ${BOARD_PROJECTION_MAX_CONCURRENCY}, got ${skewedFixture.getMaxInFlight()}`,
      );

      // Error parity: initial listBunnyAssignmentStatuses rejection still rejects;
      // listBunnySpaces rejection still falls back silently without marking incomplete.
      await assert.rejects(
        () =>
          projectBoardTasksFromRuntime({
            cliService: {
              listBunnySpaces: async () => [],
              getSessionTree: async () => ({ sessions: [], hasMore: false }),
              listBunnyAssignmentStatuses: async () => {
                throw new Error('assignment-status-boom');
              },
            },
            bunnyAgentName: 'bunny',
            bunnyMainSessionId: 'root-1',
            knownBunnyRootSessionIds: ['root-1'],
            existingTasks: [],
          }),
        /assignment-status-boom/,
      );

      const spacesFallbackRes = await projectBoardTasksFromRuntime({
        cliService: {
          listBunnySpaces: async () => {
            throw new Error('spaces-boom');
          },
          getSessionTree: async () => ({ sessions: [], hasMore: false }),
          listBunnyAssignmentStatuses: async () => [],
          listDispatchedTaskSessions: async () => [],
        },
        bunnyAgentName: 'bunny',
        bunnyMainSessionId: 'root-1',
        knownBunnyRootSessionIds: ['root-1'],
        existingTasks: [],
      });
      assert.equal(spacesFallbackRes.spaceNamesById.size, 0);
      assert.equal(spacesFallbackRes.incomplete, false);

      // mapWithConcurrency fail-fast guard: once one worker rejects, remaining
      // workers stop pulling subsequent items instead of exhausting the queue.
      {
        const started: number[] = [];
        let releaseWorker1!: () => void;
        const worker1Gate = new Promise<void>((resolve) => {
          releaseWorker1 = resolve;
        });
        await assert.rejects(
          () =>
            mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
              started.push(item);
              if (item === 0) {
                throw new Error('worker-0-boom');
              }
              if (item === 1) {
                await worker1Gate;
              }
              return item;
            }),
          /worker-0-boom/,
        );
        releaseWorker1();
        await Promise.resolve();
        await Promise.resolve();
        assert.deepEqual(
          started,
          [0, 1],
          'mapWithConcurrency must stop pulling remaining items after a worker rejects',
        );
      }

      // Coalescing regression tests & reversion guard on TinyBunnyCoreEngine.syncTasksFromLiveRuntime
      const coalesceDataDir = path.join(tempRoot, 'coalesce-data');
      mkdirSync(coalesceDataDir, { recursive: true });
      const coalesceServer = await startCoreServer({
        dataDir: coalesceDataDir,
        runtimeMode: 'offline',
        defaultWorkspaceDir: workspaceDir,
        offlineTurnDelayMs: 5,
      });
      try {
        const coalesceEngine = coalesceServer.engine as unknown as {
          syncTasksFromLiveRuntime: (host: unknown) => Promise<{
            readonly synced: boolean;
            readonly hasOpenTasks: boolean;
          }>;
          syncTasksFromLiveRuntimeSerialized: (host: unknown) => Promise<{
            readonly synced: boolean;
            readonly hasOpenTasks: boolean;
          }>;
        };

        const runBurstTest = async (burstSize: number): Promise<void> => {
          const deferreds: Array<{
            resolve: (val: { synced: boolean; hasOpenTasks: boolean }) => void;
            reject: (err: unknown) => void;
          }> = [];
          let serializedCalls = 0;

          coalesceEngine.syncTasksFromLiveRuntimeSerialized = () => {
            serializedCalls += 1;
            return new Promise<{ synced: boolean; hasOpenTasks: boolean }>(
              (resolve, reject) => {
                deferreds.push({ resolve, reject });
              },
            );
          };

          const fakeHost = { burstSize };
          const promises = Array.from({ length: burstSize }, () =>
            coalesceEngine.syncTasksFromLiveRuntime(fakeHost),
          );

          assert.equal(
            serializedCalls,
            1,
            `Only 1 sync pass should be in flight during ${burstSize}-call burst`,
          );

          const firstResult = { synced: true, hasOpenTasks: false };
          const trailingResult = { synced: true, hasOpenTasks: true };
          deferreds[0]?.resolve(firstResult);

          // Wait a microtask tick for trailing pass to launch
          await Promise.resolve();
          await Promise.resolve();
          assert.equal(
            serializedCalls,
            2,
            `Reversion guard: expected exactly 2 passes (in-flight + 1 trailing) for ${burstSize}-call burst, got ${serializedCalls}`,
          );
          deferreds[1]?.resolve(trailingResult);

          const results = await Promise.all(promises);
          assert.equal(
            serializedCalls,
            2,
            `Reversion guard: serialized sync must execute at most twice for ${burstSize}-call burst`,
          );
          assert.deepEqual(results[0], firstResult);
          for (let i = 1; i < results.length; i += 1) {
            assert.deepEqual(
              results[i],
              trailingResult,
              `Caller ${i} in ${burstSize}-call burst must resolve with the trailing pass result`,
            );
          }
        };

        await runBurstTest(5);
        await runBurstTest(10);

        // Pass-1 rejection must not poison the trailing pass
        {
          const deferreds: Array<{
            resolve: (val: { synced: boolean; hasOpenTasks: boolean }) => void;
            reject: (err: unknown) => void;
          }> = [];
          let calls = 0;
          coalesceEngine.syncTasksFromLiveRuntimeSerialized = () => {
            calls += 1;
            return new Promise((resolve, reject) => {
              deferreds.push({ resolve, reject });
            });
          };
          const p1 = coalesceEngine.syncTasksFromLiveRuntime({ id: 1 });
          const p2 = coalesceEngine.syncTasksFromLiveRuntime({ id: 2 });
          const p3 = coalesceEngine.syncTasksFromLiveRuntime({ id: 3 });
          deferreds[0]?.reject(new Error('pass-1-failed'));
          await assert.rejects(() => p1, /pass-1-failed/);
          await Promise.resolve();
          await Promise.resolve();
          assert.equal(calls, 2);
          deferreds[1]?.resolve({ synced: true, hasOpenTasks: true });
          assert.deepEqual(await p2, { synced: true, hasOpenTasks: true });
          assert.deepEqual(await p3, { synced: true, hasOpenTasks: true });
        }

        // Clean shutdown while a pass is in flight and trailing pass is queued
        {
          let releaseActive!: (val: {
            synced: boolean;
            hasOpenTasks: boolean;
          }) => void;
          let shutdownCalls = 0;
          coalesceEngine.syncTasksFromLiveRuntimeSerialized = () => {
            shutdownCalls += 1;
            return new Promise((resolve) => {
              releaseActive = resolve;
            });
          };
          const activeP = coalesceEngine.syncTasksFromLiveRuntime({ id: 'a' });
          const trailingP = coalesceEngine.syncTasksFromLiveRuntime({
            id: 'b',
          });
          const closeP = coalesceServer.engine.close();
          releaseActive({ synced: true, hasOpenTasks: false });
          await closeP;
          assert.deepEqual(await activeP, {
            synced: true,
            hasOpenTasks: false,
          });
          assert.deepEqual(await trailingP, {
            synced: false,
            hasOpenTasks: false,
          });
          assert.equal(
            shutdownCalls,
            1,
            'Shutdown must not start a new trailing pass after close() begins',
          );
        }
      } finally {
        await coalesceServer.close().catch(() => undefined);
      }

      pass(
        'Group 7: Parallel projection equivalence, bounded concurrency, error parity, and live task sync coalescing',
      );
    }
    console.log('ALL W2 BOARD / ARTIFACTS / SESSION-ACCESS CHECKS PASSED');
  } finally {
    if (server) await server.close().catch(() => undefined);
    if (restartedServer) await restartedServer.close().catch(() => undefined);
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('W2 BOARD / ARTIFACTS / SESSION-ACCESS VERIFY FAILED:', err);
  process.exitCode = 1;
});
