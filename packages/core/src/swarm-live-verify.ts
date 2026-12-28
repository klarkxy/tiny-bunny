import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SwarmDetail } from '@tiny-bunny/shared-contract';
import { assertSafeIsolatedDataDir, resolveIsolatedDataDir } from './data-dir.js';
import { startCoreServer } from './server/http-server.js';

const DEFAULT_MAGPIE_BASE_URL = 'http://127.0.0.1:3425/v1';
const DEFAULT_MAGPIE_MODEL = 'opencode-go/deepseek-v4.1-flash';

function probeMagpieEndpoint(baseUrl: string): Promise<boolean> {
  return new Promise((resolve) => {
    const url = new URL(`${baseUrl.replace(/\/+$/u, '')}/models`);
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port) || 80,
        path: url.pathname,
        method: 'GET',
        timeout: 3_000,
      },
      (res) => {
        res.resume();
        resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

function initTempGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'swarm-live@tiny-bunny.local'], {
    cwd: repoDir,
    stdio: 'ignore',
    windowsHide: true,
  });
  execFileSync('git', ['config', 'user.name', 'Swarm Live Verify'], {
    cwd: repoDir,
    stdio: 'ignore',
    windowsHide: true,
  });
  writeFileSync(
    path.join(repoDir, 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'seed math.ts'], {
    cwd: repoDir,
    stdio: 'ignore',
    windowsHide: true,
  });
}

export async function runSwarmLiveVerify(
  options: {
    readonly baseUrl?: string;
    readonly modelId?: string;
    readonly keepDataDir?: boolean;
    readonly timeoutMs?: number;
  } = {},
): Promise<void> {
  const baseUrl = options.baseUrl?.trim() || process.env.TINY_BUNNY_MAGPIE_URL?.trim() || DEFAULT_MAGPIE_BASE_URL;
  const modelId = options.modelId?.trim() || process.env.TINY_BUNNY_MAGPIE_MODEL?.trim() || DEFAULT_MAGPIE_MODEL;
  const timeoutMs = options.timeoutMs ?? 120_000;

  const reachable = await probeMagpieEndpoint(baseUrl);
  if (!reachable) {
    throw new Error(
      `Local Magpie endpoint "${baseUrl}" is not reachable. Start Magpie on 127.0.0.1:3425 before running swarm-live-verify.`,
    );
  }
  console.log(`[live] Magpie endpoint reachable at ${baseUrl} (model: ${modelId})`);

  const parentDir = path.dirname(resolveIsolatedDataDir(undefined, 'swarm-live-base'));
  mkdirSync(parentDir, { recursive: true });
  const runRoot = assertSafeIsolatedDataDir(mkdtempSync(path.join(parentDir, 'swarm-live-run-')));
  const dataDir = path.join(runRoot, 'core-data');
  const tempRepo = path.join(runRoot, 'repo');
  const worktreeBaseRoot = path.join(runRoot, 'worktrees');
  mkdirSync(dataDir, { recursive: true });
  initTempGitRepo(tempRepo);

  // Configure BYOK Magpie DS Flash with loopback dummy key (strictly zero real secrets).
  writeFileSync(
    path.join(dataDir, 'config.yaml'),
    [
      'permissionMode: acceptEdits',
      `defaultModel: custom_provider:magpie/${modelId}`,
      'custom_provider:',
      '  magpie:',
      '    enabled: true',
      '    name: Magpie Local DS Flash',
      '    api: openai-completions',
      '    options:',
      `      baseURL: ${baseUrl}`,
      '      apiKey: magpie-local',
      '    models:',
      `      "${modelId}":`,
      '        name: DeepSeek Flash (Magpie)',
      '',
    ].join('\n'),
    'utf8',
  );

  let server: Awaited<ReturnType<typeof startCoreServer>> | undefined;
  try {
    server = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      defaultWorkspaceDir: tempRepo,
      swarmWorktreeBaseRoot: worktreeBaseRoot,
      swarmMonitorOptions: { intervalMs: 5_000, stallQuietWindowMs: 25_000 },
      writeIpcFile: false,
    });
    assert.equal(server.engine.isLiveRuntimeActive, true, 'Live runtime must boot against Magpie');

    // Start a real Swarm via SwarmService with a concrete, concise collaborative task
    const started: SwarmDetail = await server.engine.swarm.startSwarm({
      title: 'Live Magpie Swarm E2E',
      goal: [
        'Complete this quick 2-step team test strictly using the `swarm` and `board` tools:',
        '1. Spawn a single readonly specialist named `inspector` (role="readonly", workspace="inherit") with a brief asking them to read `math.ts` and report what function it exports back to `@coordinator` with `[done]`.',
        '2. Once `inspector` posts their finding on the board, call `swarm(action="finish", summary="...", deliverables=["math.ts"])` immediately.',
      ].join('\n'),
      sourceConversationId: 'bunny',
      workspacePath: tempRepo,
      model: `custom_provider:magpie/${modelId}`,
    });
    console.log(`[live] Started Swarm ${started.id} (coordinatorMode=${started.coordinatorMode})`);

    // Poll until Swarm finishes or timeout expires
    const deadline = Date.now() + timeoutMs;
    let latest = server.engine.swarm.getSwarmDetail(started.id);
    while (Date.now() < deadline && latest.status === 'active') {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      latest = server.engine.swarm.getSwarmDetail(started.id);
    }

    console.log(`[live] Swarm final status=${latest.status}, members=${latest.members.map((m) => `${m.name}:${m.state}`).join(', ')}, messages=${latest.messages.length}`);
    for (const msg of latest.messages) {
      console.log(`  [#${msg.seq}] ${msg.authorName} (${msg.kind}): ${msg.body.slice(0, 160)}`);
    }

    assert.equal(
      latest.members.length >= 2,
      true,
      'Coordinator must spawn at least 1 worker/readonly specialist via U7/U8 `swarm` tool',
    );
    assert.equal(
      latest.messages.length >= 3,
      true,
      'Members must exchange messages over the shared board via U7/U8 `board` tool',
    );
    assert.equal(
      latest.status,
      'finished',
      `Swarm should finish cleanly within ${timeoutMs}ms (got status=${latest.status})`,
    );
    assert.equal(existsSync(path.join(tempRepo, 'math.ts')), true);

    console.log('\nSwarm Live Verify (Magpie DS Flash) PASSED!');
  } finally {
    await server?.close().catch(() => undefined);
    if (!options.keepDataDir) {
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
  runSwarmLiveVerify({ keepDataDir }).catch((error) => {
    console.error('[swarm-live-verify] FAILED:', error);
    process.exitCode = 1;
  });
}
