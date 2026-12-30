import { runM2OnlineBenchmark, runM2Verify } from './m2-verify.js';
import { runProbe, runWish } from './smoke-runner.js';

function requireOptionValue(flag: string, value: string | undefined): string {
  if (value === undefined || value.trim() === '' || value.startsWith('--')) {
    throw new Error(
      `Option ${flag} requires a non-empty value (got: ${value ?? '<missing>'}).`,
    );
  }
  return value;
}

function parsePositiveTimeoutMs(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Option --timeout-ms requires a positive number of milliseconds (got: ${raw}).`,
    );
  }
  return parsed;
}

function parseCliArgs(argv: readonly string[]): {
  mode: 'probe' | 'wish' | 'm2-verify' | 'm2-bench' | 'help';
  wish?: string;
  dataDir?: string;
  jsonOut?: string;
  model?: string;
  plannerModel?: string;
  workerModel?: string;
  timeoutMs: number;
} {
  let mode: 'probe' | 'wish' | 'm2-verify' | 'm2-bench' | 'help' = 'help';
  let wish: string | undefined;
  let dataDir: string | undefined;
  let jsonOut: string | undefined;
  let model: string | undefined;
  let plannerModel: string | undefined;
  let workerModel: string | undefined;
  let timeoutMs = 180_000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--probe') {
      mode = 'probe';
    } else if (arg === '--m2-verify') {
      mode = 'm2-verify';
    } else if (arg === '--m2-bench') {
      mode = 'm2-bench';
    } else if (arg === '--wish') {
      mode = 'wish';
      wish = requireOptionValue('--wish', argv[++i]);
    } else if (arg.startsWith('--wish=')) {
      mode = 'wish';
      wish = requireOptionValue('--wish', arg.slice('--wish='.length));
    } else if (arg === '--data-dir') {
      dataDir = requireOptionValue('--data-dir', argv[++i]);
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = requireOptionValue(
        '--data-dir',
        arg.slice('--data-dir='.length),
      );
    } else if (arg === '--json-out') {
      jsonOut = requireOptionValue('--json-out', argv[++i]);
    } else if (arg.startsWith('--json-out=')) {
      jsonOut = requireOptionValue(
        '--json-out',
        arg.slice('--json-out='.length),
      );
    } else if (arg === '--model') {
      model = requireOptionValue('--model', argv[++i]);
    } else if (arg.startsWith('--model=')) {
      model = requireOptionValue('--model', arg.slice('--model='.length));
    } else if (arg === '--planner-model') {
      plannerModel = requireOptionValue('--planner-model', argv[++i]);
    } else if (arg.startsWith('--planner-model=')) {
      plannerModel = requireOptionValue(
        '--planner-model',
        arg.slice('--planner-model='.length),
      );
    } else if (arg === '--worker-model') {
      workerModel = requireOptionValue('--worker-model', argv[++i]);
    } else if (arg.startsWith('--worker-model=')) {
      workerModel = requireOptionValue(
        '--worker-model',
        arg.slice('--worker-model='.length),
      );
    } else if (arg === '--timeout-ms') {
      timeoutMs = parsePositiveTimeoutMs(
        requireOptionValue('--timeout-ms', argv[++i]),
      );
    } else if (arg.startsWith('--timeout-ms=')) {
      timeoutMs = parsePositiveTimeoutMs(
        requireOptionValue('--timeout-ms', arg.slice('--timeout-ms='.length)),
      );
    } else if (arg === '--help' || arg === '-h') {
      mode = 'help';
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return {
    mode,
    wish,
    dataDir,
    jsonOut,
    model,
    plannerModel,
    workerModel,
    timeoutMs,
  };
}

function printUsage(): void {
  console.log(
    [
      'Tiny Bunny Headless Smoke & M2 Verification Runner',
      '',
      'Usage:',
      '  pnpm run smoke:probe [-- --data-dir <dir> --json-out <file>]',
      '  MINIMAX_API_KEY=<key> pnpm run smoke:wish -- "<text>" [--data-dir <dir> --model <provider/model> --timeout-ms <ms>]',
      '  node scripts/run-electron-node.mjs dist/core/headless-smoke.js --m2-verify [--data-dir <dir>] [--json-out <file>]',
      '  MINIMAX_API_KEY=<key> node scripts/run-electron-node.mjs dist/core/headless-smoke.js --m2-bench [--data-dir <dir>] [--json-out <file>] [--model <p/m>] [--planner-model <p/m>] [--worker-model <p/m>]',
      '',
      'Direct invocation (under ELECTRON_RUN_AS_NODE=1):',
      '  node scripts/run-electron-node.mjs dist/core/headless-smoke.js --probe [--data-dir <dir>] [--json-out <file>]',
      '  node scripts/run-electron-node.mjs dist/core/headless-smoke.js --wish "<text>" [--data-dir <dir>] [--model <provider/model>] [--timeout-ms <ms>]',
      '',
      'Notes:',
      '  - Data directory defaults to H:\\Temp\\tiny-bunny-dev\\<runId> and refuses ~/.minimax.',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.mode === 'help') {
    printUsage();
    return;
  }
  if (parsed.mode === 'probe') {
    const report = await runProbe({
      ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}),
      ...(parsed.jsonOut ? { jsonOut: parsed.jsonOut } : {}),
    });
    console.log('=== Tiny Bunny M0 Probe Summary ===');
    console.log(`DataDir (desktop): ${report.bootstrap.dataDir}`);
    console.log(
      `Bunny Root: agent=${report.bootstrap.bunnyAgentName}, mainSessionId=${report.bootstrap.bunnyMainSessionId}`,
    );
    console.log(
      `Telemetry: MCODE_DISABLE_TELEMETRY=${report.env.MCODE_DISABLE_TELEMETRY}, DO_NOT_TRACK=${report.env.DO_NOT_TRACK}`,
    );
    console.log(
      `Finding 1 (MiniApp): desktopApp=${report.finding1MiniApp.desktopHasMiniAppApplication}, cliApp=${report.finding1MiniApp.cliHasMiniAppApplication}, desktopListed=${report.finding1MiniApp.desktopMiniAppsListedCount}`,
    );
    console.log(
      `Finding 2 (Model Override): declared=${report.finding2AgentModelVsTaskModel.customAgentDeclaredModel}, noOverride=${report.finding2AgentModelVsTaskModel.sessionWithoutExplicitModel.effectiveModel ?? report.finding2AgentModelVsTaskModel.sessionWithoutExplicitModel.error}, withOverride=${report.finding2AgentModelVsTaskModel.sessionWithGlobalTaskModelOverride.effectiveModel ?? report.finding2AgentModelVsTaskModel.sessionWithGlobalTaskModelOverride.error}, overridden=${report.finding2AgentModelVsTaskModel.sessionWithGlobalTaskModelOverride.overriddenByTaskModel}`,
    );
    console.log(
      `Finding 3 (.agents/skills): nestedGitWalkUp=${report.finding3SkillsAndCapabilityProfile.nestedWorkspaceDiscoveredProbeSkill}, standaloneNoGit=${report.finding3SkillsAndCapabilityProfile.standaloneDirDiscoveredProbeSkill}`,
    );
    console.log(
      `Finding 3 (desktop vs cli tools): desktopOnly=${JSON.stringify(report.finding3SkillsAndCapabilityProfile.desktopOnlyTools)}, cliOnly=${JSON.stringify(report.finding3SkillsAndCapabilityProfile.cliOnlyTools)}`,
    );
    console.log(
      `Finding 3 (desktop vs cli skills): desktopOnly=${JSON.stringify(report.finding3SkillsAndCapabilityProfile.desktopOnlySkills)}, cliOnly=${JSON.stringify(report.finding3SkillsAndCapabilityProfile.cliOnlySkills)}`,
    );
    console.log('\n--- JSON PROBE REPORT ---');
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (parsed.mode === 'm2-verify') {
    const report = await runM2Verify({
      ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}),
      ...(parsed.jsonOut ? { jsonOut: parsed.jsonOut } : {}),
    });
    console.log('=== Tiny Bunny M2 Offline Verification ===');
    console.log(`DataDir: ${report.dataDir}`);
    console.log(
      `Result: ${report.allPassed ? 'PASS' : 'FAIL'} (${report.passedCount}/${report.checks.length})`,
    );
    for (const check of report.checks) {
      console.log(
        `  [${check.passed ? 'PASS' : 'FAIL'}] ${check.id}: ${check.detail}`,
      );
    }
    console.log('\n--- JSON M2 VERIFY REPORT ---');
    console.log(JSON.stringify(report, null, 2));
    if (!report.allPassed) {
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.mode === 'm2-bench') {
    const report = await runM2OnlineBenchmark({
      ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}),
      ...(parsed.jsonOut ? { jsonOut: parsed.jsonOut } : {}),
      ...(parsed.model ? { bunnyModel: parsed.model } : {}),
      ...(parsed.plannerModel ? { plannerModel: parsed.plannerModel } : {}),
      ...(parsed.workerModel ? { workerModel: parsed.workerModel } : {}),
      timeoutMs: parsed.timeoutMs,
    });
    console.log('=== Tiny Bunny M2 Online Benchmark (H2/H3) ===');
    if (report.skipped) {
      console.log(`Skipped: ${report.reason}`);
    } else {
      for (const item of report.cases) {
        console.log(
          `  [${item.succeeded ? 'OK' : 'ERR'}] ${item.id} (${item.mode}): totalTokens=${item.totalTokens} (in=${item.totalInputTokens}, out=${item.totalOutputTokens}, cacheRead=${item.totalCacheReadTokens}), agents=${JSON.stringify(item.dispatchedAgents)}, durationMs=${item.durationMs}`,
        );
      }
    }
    console.log('\n--- JSON M2 BENCH REPORT ---');
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (!parsed.wish) {
    throw new Error(
      '--wish requires a prompt string, e.g. --wish "帮我写一首关于小兔子的短诗"',
    );
  }
  await runWish({
    wish: parsed.wish,
    ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    timeoutMs: parsed.timeoutMs,
  });
}

main().catch((error) => {
  console.error('[tiny-bunny] headless-smoke failed:', error);
  process.exitCode = 1;
});
