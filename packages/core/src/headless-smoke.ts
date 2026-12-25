import { runProbe, runWish } from './smoke-runner.js';

function parseCliArgs(argv: readonly string[]): {
  mode: 'probe' | 'wish' | 'help';
  wish?: string;
  dataDir?: string;
  jsonOut?: string;
  model?: string;
  timeoutMs: number;
} {
  let mode: 'probe' | 'wish' | 'help' = 'help';
  let wish: string | undefined;
  let dataDir: string | undefined;
  let jsonOut: string | undefined;
  let model: string | undefined;
  let timeoutMs = 180_000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--probe') {
      mode = 'probe';
    } else if (arg === '--wish') {
      mode = 'wish';
      wish = argv[++i];
    } else if (arg?.startsWith('--wish=')) {
      mode = 'wish';
      wish = arg.slice('--wish='.length);
    } else if (arg === '--data-dir') {
      dataDir = argv[++i];
    } else if (arg?.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--json-out') {
      jsonOut = argv[++i];
    } else if (arg?.startsWith('--json-out=')) {
      jsonOut = arg.slice('--json-out='.length);
    } else if (arg === '--model') {
      model = argv[++i];
    } else if (arg?.startsWith('--model=')) {
      model = arg.slice('--model='.length);
    } else if (arg === '--timeout-ms') {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) timeoutMs = parsed;
    } else if (arg === '--help' || arg === '-h') {
      mode = 'help';
    }
  }

  return { mode, wish, dataDir, jsonOut, model, timeoutMs };
}

function printUsage(): void {
  console.log(
    [
      'Tiny Bunny M0 Headless Smoke Runner',
      '',
      'Usage:',
      '  pnpm run smoke:probe [-- --data-dir <dir> --json-out <file>]',
      '  MINIMAX_API_KEY=<key> pnpm run smoke:wish -- "<text>" [--data-dir <dir> --model <provider/model> --timeout-ms <ms>]',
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

  if (!parsed.wish) {
    throw new Error('--wish requires a prompt string, e.g. --wish "帮我写一首关于小兔子的短诗"');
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
