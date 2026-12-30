import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import type { SessionStreamFrameView } from '@mavis/local-runtime-v2/cli-service';

import {
  createTinyBunnyRuntimeHost,
  resolveIsolatedDataDir,
  type TinyBunnyRuntimeHost,
} from './runtime-host.js';

export interface ProbeReport {
  readonly generatedAt: string;
  readonly nodeVersion: string;
  readonly execPath: string;
  readonly electronRunAsNode: string | undefined;
  readonly env: {
    readonly MINIMAX_DATA_DIR: string | undefined;
    readonly MCODE_DISABLE_TELEMETRY: string | undefined;
    readonly DO_NOT_TRACK: string | undefined;
    readonly userMinimaxDirTouched: boolean;
  };
  readonly bootstrap: {
    readonly dataDir: string;
    readonly bunnyAgentName: string;
    readonly bunnyMainSessionId: string;
    readonly bunnyMainSessionModel: string | null | undefined;
    readonly bunnyMainSessionThinking: unknown;
    readonly bunnySpacesCount: number;
  };
  readonly finding1MiniApp: {
    readonly desktopHasMiniAppApplication: boolean;
    readonly desktopMiniAppsListedCount: number | null;
    readonly desktopMiniAppListError?: string;
    readonly cliHasMiniAppApplication: boolean;
    readonly desktopBunnyToolSourcesCount: number;
    readonly desktopBunnyNativeTools: readonly string[];
    readonly desktopDiagnosticsSummary: Record<string, unknown>;
    readonly note: string;
  };
  readonly finding2AgentModelVsTaskModel: {
    readonly customAgentName: string;
    readonly customAgentDeclaredModel: string;
    readonly customAgentRegistered: boolean;
    readonly sessionWithoutExplicitModel: {
      readonly sessionId?: string;
      readonly effectiveModel?: string | null;
      readonly error?: string;
    };
    readonly sessionWithGlobalTaskModelOverride: {
      readonly requestedOverrideModel: string;
      readonly sessionId?: string;
      readonly effectiveModel?: string | null;
      readonly overriddenByTaskModel: boolean | null;
      readonly error?: string;
    };
  };
  readonly finding3SkillsAndCapabilityProfile: {
    readonly workspaceGitRoot: string;
    readonly workspaceNestedDir: string;
    readonly standaloneNoGitDir: string;
    readonly nestedWorkspaceDiscoveredProbeSkill: boolean;
    readonly standaloneDirDiscoveredProbeSkill: boolean;
    readonly nestedWorkspaceSkillNames: readonly string[];
    readonly desktopNativeToolNames: readonly string[];
    readonly cliNativeToolNames: readonly string[];
    readonly desktopOnlyTools: readonly string[];
    readonly cliOnlyTools: readonly string[];
    readonly desktopRuntimeSkillNames: readonly string[];
    readonly cliRuntimeSkillNames: readonly string[];
    readonly desktopOnlySkills: readonly string[];
    readonly cliOnlySkills: readonly string[];
  };
}

export interface WishRunOptions {
  readonly wish: string;
  readonly dataDir?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
}

export interface WishRunResult {
  readonly dataDir: string;
  readonly bunnyAgentName: string;
  readonly mainSessionId: string;
  readonly modelSource: string;
  readonly turnId: string;
  readonly assistantText: string;
  readonly dispatchedTasks: readonly {
    readonly sessionId: string;
    readonly title?: string;
    readonly status?: string;
    readonly assignmentCompletionState?: string;
  }[];
  readonly openAssignmentsAfterWait: number;
}

function setDiff(left: readonly string[], right: readonly string[]): string[] {
  const rightSet = new Set(right);
  return [...new Set(left)].filter((item) => !rightSet.has(item)).sort();
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

interface DirMtimeSnapshot {
  readonly exists: boolean;
  readonly mtimeMs: number | null;
}

function snapshotDirMtime(targetPath: string): DirMtimeSnapshot {
  if (!existsSync(targetPath)) {
    return { exists: false, mtimeMs: null };
  }
  try {
    return { exists: true, mtimeMs: statSync(targetPath).mtimeMs };
  } catch {
    return { exists: true, mtimeMs: null };
  }
}

async function awaitWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function prepareProbeWorkspace(baseDir: string): {
  workspaceGitRoot: string;
  workspaceNestedDir: string;
  standaloneNoGitDir: string;
} {
  const workspaceGitRoot = path.join(baseDir, 'probe-git-repo');
  const workspaceNestedDir = path.join(workspaceGitRoot, 'packages', 'subpkg');
  const skillDir = path.join(
    workspaceGitRoot,
    '.agents',
    'skills',
    'probe-workspace-skill',
  );
  const standaloneNoGitDir = path.join(baseDir, 'probe-no-git-dir');

  mkdirSync(path.join(workspaceGitRoot, '.git'), { recursive: true });
  mkdirSync(workspaceNestedDir, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(standaloneNoGitDir, { recursive: true });

  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: probe-workspace-skill',
      'description: Temporary M0 probe skill inside .agents/skills to verify walkUp discovery.',
      '---',
      '',
      '# Probe Workspace Skill',
      '',
      'Used exclusively by Tiny Bunny M0 headless-smoke --probe.',
      '',
    ].join('\n'),
    'utf8',
  );

  return { workspaceGitRoot, workspaceNestedDir, standaloneNoGitDir };
}

async function listNativeToolNamesForSession(
  runtime: TinyBunnyRuntimeHost,
  sessionId: string,
  agentName: string,
  miniappAvailable: boolean,
): Promise<string[]> {
  const session = await runtime.host.apiHost.getSessionById(sessionId);
  if (!session) {
    throw new Error(
      `Session not found when inspecting tool sources: ${sessionId}`,
    );
  }
  const sources = await runtime.host.apiHost.buildOwnerTurnToolSources({
    session,
    resourceAgentName: agentName,
    toolsDisabled: false,
    cuModeActive: false,
    miniappAvailable,
  });
  return [...new Set(sources.nativeTools.map((tool) => tool.def.name))].sort();
}

async function probeCustomAgentModelOverride(
  desktopHost: TinyBunnyRuntimeHost,
  workspaceDir: string,
): Promise<ProbeReport['finding2AgentModelVsTaskModel']> {
  const customAgentName = 'probe-planner';
  const customAgentDeclaredModel = 'minimax/MiniMax-M2.5';
  const requestedOverrideModel = 'minimax/MiniMax-M2.7';

  // Materialize a custom agent directory inside the isolated dataDir.
  const customAgentDir = path.join(
    desktopHost.dataDir,
    'agents',
    customAgentName,
  );
  mkdirSync(customAgentDir, { recursive: true });
  writeFileSync(
    path.join(customAgentDir, 'agent.md'),
    [
      '---',
      `name: ${customAgentName}`,
      `model: ${customAgentDeclaredModel}`,
      'description: Temporary M0 probe custom planner agent.',
      '---',
      '',
      'You are a temporary M0 probe planner agent.',
      '',
    ].join('\n'),
    'utf8',
  );

  let customAgentRegistered = false;
  try {
    const resp = await desktopHost.host.apiHost.agentRoutes.createLocalAgent({
      name: customAgentName,
      displayName: 'Probe Planner',
      description: 'Temporary M0 probe custom planner agent.',
      systemPrompt: 'You are a temporary M0 probe planner agent.',
      model: customAgentDeclaredModel,
    });
    customAgentRegistered = resp.ok || resp.status === 409;
  } catch {
    const existing =
      await desktopHost.host.apiHost.agentRoutes.getLocalAgent(customAgentName);
    customAgentRegistered = Boolean(existing);
  }
  if (!customAgentRegistered) {
    const existing =
      await desktopHost.host.apiHost.agentRoutes.getLocalAgent(customAgentName);
    customAgentRegistered = Boolean(existing);
  }

  let sessionWithoutExplicitModel: ProbeReport['finding2AgentModelVsTaskModel']['sessionWithoutExplicitModel'] =
    {};
  try {
    const s1 = await desktopHost.host.apiHost.agentRoutes.createSession({
      agentName: customAgentName,
      workspaceDir,
      sessionKind: 'conversation',
      title: 'probe-custom-agent-no-override',
    });
    sessionWithoutExplicitModel = {
      sessionId: s1.sessionId,
      effectiveModel: s1.effectiveModel ?? null,
    };
  } catch (error) {
    sessionWithoutExplicitModel = { error: formatError(error) };
  }

  let sessionWithGlobalTaskModelOverride: ProbeReport['finding2AgentModelVsTaskModel']['sessionWithGlobalTaskModelOverride'] =
    {
      requestedOverrideModel,
      overriddenByTaskModel: null,
    };
  try {
    // Mirrors assignment.service.ts passing Bunny's global taskModel into records.createSession({ effectiveModel / model }).
    const s2 = await desktopHost.host.apiHost.agentRoutes.createSession({
      agentName: customAgentName,
      workspaceDir,
      sessionKind: 'conversation',
      title: 'probe-custom-agent-with-task-model-override',
      effectiveModel: requestedOverrideModel,
    });
    sessionWithGlobalTaskModelOverride = {
      requestedOverrideModel,
      sessionId: s2.sessionId,
      effectiveModel: s2.effectiveModel ?? null,
      overriddenByTaskModel: s2.effectiveModel === requestedOverrideModel,
    };
  } catch (error) {
    sessionWithGlobalTaskModelOverride = {
      requestedOverrideModel,
      overriddenByTaskModel: null,
      error: formatError(error),
    };
  }

  return {
    customAgentName,
    customAgentDeclaredModel,
    customAgentRegistered,
    sessionWithoutExplicitModel,
    sessionWithGlobalTaskModelOverride,
  };
}

/**
 * Runs the M0 offline probe (no API key required):
 * 1. Boots isolated desktop host -> getBunnyRoot()
 * 2. Probes Finding 1 (Bunny + miniapp surface availability)
 * 3. Probes Finding 2 (custom agent.md model vs global taskModel override)
 * 4. Probes Finding 3 (.agents/skills walkUp discovery + cli vs desktop capabilityProfile diff)
 */
export async function runProbe(
  options: { readonly dataDir?: string; readonly jsonOut?: string } = {},
): Promise<ProbeReport> {
  const baseDataDir = resolveIsolatedDataDir(options.dataDir);
  const desktopDataDir = path.join(baseDataDir, 'desktop');
  const cliDataDir = path.join(baseDataDir, 'cli');
  const workspace = prepareProbeWorkspace(path.join(baseDataDir, 'workspaces'));

  const userMinimaxPath = path.join(homedir(), '.minimax');
  const userMinimaxBefore = snapshotDirMtime(userMinimaxPath);
  const desktopHost = await createTinyBunnyRuntimeHost({
    dataDir: desktopDataDir,
    profile: 'desktop',
    defaultWorkspaceDir: workspace.workspaceNestedDir,
  });

  let cliHost: TinyBunnyRuntimeHost | undefined;
  try {
    const bunnyRoot = await desktopHost.cliService.getBunnyRoot();
    const bunnySessionRecord = await desktopHost.host.apiHost.getSessionById(
      bunnyRoot.mainSessionId,
    );
    const bunnySpaces = await desktopHost.cliService.listBunnySpaces();

    // Finding 1: MiniApp surface & Bunny native tools under desktop host
    const desktopHasMiniAppApplication = Boolean(
      desktopHost.host.application?.miniApps,
    );
    let desktopMiniAppsListedCount: number | null = null;
    let desktopMiniAppListError: string | undefined;
    if (desktopHost.host.application?.miniApps) {
      try {
        const listed = await desktopHost.host.application.miniApps.list();
        desktopMiniAppsListedCount = listed.miniApps.length;
      } catch (error) {
        desktopMiniAppListError = formatError(error);
      }
    }

    const desktopBunnyNativeTools = await listNativeToolNamesForSession(
      desktopHost,
      bunnyRoot.mainSessionId,
      bunnyRoot.agentName,
      true,
    );
    const desktopDiagnosticsSummary =
      await desktopHost.cliService.getRuntimeDiagnostics();

    // Finding 2: custom agent.md model vs global taskModel override
    const finding2 = await probeCustomAgentModelOverride(
      desktopHost,
      workspace.workspaceNestedDir,
    );

    // Finding 3A: .agents/skills discovery in nested git repo vs standalone dir
    const nestedTaskSession = await desktopHost.cliService.createSession({
      name: 'mavis',
      workspaceDir: workspace.workspaceNestedDir,
      title: 'probe-skills-nested',
    });
    const nestedSessionId =
      nestedTaskSession.sessionId ?? nestedTaskSession.session?.sessionId;
    const nestedSkillsResp = await desktopHost.cliService.listRuntimeSkills({
      agentName: 'mavis',
      ...(nestedSessionId ? { sessionId: nestedSessionId } : {}),
      workspaceDir: workspace.workspaceNestedDir,
      includePluginSkills: true,
    });
    const standaloneSkillsResp = await desktopHost.cliService.listRuntimeSkills(
      {
        agentName: 'mavis',
        workspaceDir: workspace.standaloneNoGitDir,
        includePluginSkills: true,
      },
    );

    const nestedWorkspaceSkillNames = (nestedSkillsResp.skills ?? [])
      .map((s) => s.name)
      .filter((name): name is string => typeof name === 'string')
      .sort();
    const standaloneSkillNames = (standaloneSkillsResp.skills ?? [])
      .map((s) => s.name)
      .filter((name): name is string => typeof name === 'string')
      .sort();

    const desktopMavisTools = nestedSessionId
      ? await listNativeToolNamesForSession(
          desktopHost,
          nestedSessionId,
          'mavis',
          true,
        )
      : [];

    // Close desktop host before opening CLI host in the same process (clean config singleton reset).
    await desktopHost.close();

    // Finding 3B: Boot isolated CLI profile host for direct diff against desktop profile
    cliHost = await createTinyBunnyRuntimeHost({
      dataDir: cliDataDir,
      profile: 'cli',
      defaultWorkspaceDir: workspace.workspaceNestedDir,
    });
    const cliHasMiniAppApplication = Boolean(
      cliHost.host.application?.miniApps,
    );
    const cliTaskSession = await cliHost.cliService.createSession({
      name: 'mavis',
      workspaceDir: workspace.workspaceNestedDir,
      title: 'probe-skills-cli',
    });
    const cliSessionId =
      cliTaskSession.sessionId ?? cliTaskSession.session?.sessionId;
    const cliSkillsResp = await cliHost.cliService.listRuntimeSkills({
      agentName: 'mavis',
      ...(cliSessionId ? { sessionId: cliSessionId } : {}),
      workspaceDir: workspace.workspaceNestedDir,
      includePluginSkills: true,
    });
    const cliRuntimeSkillNames = (cliSkillsResp.skills ?? [])
      .map((s) => s.name)
      .filter((name): name is string => typeof name === 'string')
      .sort();
    const cliMavisTools = cliSessionId
      ? await listNativeToolNamesForSession(
          cliHost,
          cliSessionId,
          'mavis',
          false,
        )
      : [];

    const userMinimaxAfter = snapshotDirMtime(userMinimaxPath);
    const userMinimaxDirTouched =
      userMinimaxBefore.exists !== userMinimaxAfter.exists ||
      userMinimaxBefore.mtimeMs !== userMinimaxAfter.mtimeMs;

    const report: ProbeReport = {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      execPath: process.execPath,
      electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
      env: {
        MINIMAX_DATA_DIR: process.env.MINIMAX_DATA_DIR,
        MCODE_DISABLE_TELEMETRY: process.env.MCODE_DISABLE_TELEMETRY,
        DO_NOT_TRACK: process.env.DO_NOT_TRACK,
        userMinimaxDirTouched,
      },
      bootstrap: {
        dataDir: desktopDataDir,
        bunnyAgentName: bunnyRoot.agentName,
        bunnyMainSessionId: bunnyRoot.mainSessionId,
        bunnyMainSessionModel: bunnySessionRecord?.effectiveModel,
        bunnyMainSessionThinking: bunnySessionRecord?.effectiveModelThinking,
        bunnySpacesCount: bunnySpaces.length,
      },
      finding1MiniApp: {
        desktopHasMiniAppApplication,
        desktopMiniAppsListedCount,
        ...(desktopMiniAppListError ? { desktopMiniAppListError } : {}),
        cliHasMiniAppApplication,
        desktopBunnyToolSourcesCount: desktopBunnyNativeTools.length,
        desktopBunnyNativeTools,
        desktopDiagnosticsSummary,
        note:
          'miniapp tool is registered via createMiniAppControlExtension (AgentExtension) rather than buildOwnerTurnToolSources; ' +
          'desktopHasMiniAppApplication=true confirms MiniApp Supervisor & control extension mounted under runtimeOwnerKind="electron", ' +
          'while cliHasMiniAppApplication=false confirms they are absent under runtimeOwnerKind="tui"/capabilityProfile="cli". ' +
          `user ~/.minimax exists=${userMinimaxAfter.exists}, touched=${userMinimaxDirTouched} (verified via before/after stat mtime).`,
      },
      finding2AgentModelVsTaskModel: finding2,
      finding3SkillsAndCapabilityProfile: {
        workspaceGitRoot: workspace.workspaceGitRoot,
        workspaceNestedDir: workspace.workspaceNestedDir,
        standaloneNoGitDir: workspace.standaloneNoGitDir,
        nestedWorkspaceDiscoveredProbeSkill: nestedWorkspaceSkillNames.includes(
          'probe-workspace-skill',
        ),
        standaloneDirDiscoveredProbeSkill: standaloneSkillNames.includes(
          'probe-workspace-skill',
        ),
        nestedWorkspaceSkillNames,
        desktopNativeToolNames: desktopMavisTools,
        cliNativeToolNames: cliMavisTools,
        desktopOnlyTools: setDiff(desktopMavisTools, cliMavisTools),
        cliOnlyTools: setDiff(cliMavisTools, desktopMavisTools),
        desktopRuntimeSkillNames: nestedWorkspaceSkillNames,
        cliRuntimeSkillNames,
        desktopOnlySkills: setDiff(
          nestedWorkspaceSkillNames,
          cliRuntimeSkillNames,
        ),
        cliOnlySkills: setDiff(cliRuntimeSkillNames, nestedWorkspaceSkillNames),
      },
    };

    if (options.jsonOut) {
      const outPath = path.resolve(options.jsonOut);
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    return report;
  } finally {
    await desktopHost.close().catch(() => undefined);
    if (cliHost) {
      await cliHost.close().catch(() => undefined);
    }
  }
}

function extractFrameUpdate(frame: SessionStreamFrameView): {
  textDelta?: string;
  finalAssistantText?: string;
  toolNames?: string[];
  status?: string;
  error?: string;
  done?: boolean;
} {
  const payload = frame.dataJson?.trim();
  if (!payload) return {};
  if (payload === '[DONE]') return { done: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const event = parsed as Record<string, unknown>;

  if (event.type === 'error') {
    const msg =
      typeof event.error === 'string'
        ? event.error
        : typeof event.message === 'string'
          ? event.message
          : 'Runtime stream error';
    return { error: msg };
  }

  // Wire chunk (type === 6 or 'agent_message_chunk')
  if (event.type === 6 || event.type === 'agent_message_chunk') {
    const chunk = (event.agent_message_chunk ?? event.agentMessageChunk) as
      | Record<string, unknown>
      | undefined;
    if (chunk && typeof chunk === 'object') {
      const content = chunk.msg_content ?? chunk.msgContent ?? chunk.content;
      const toolCalls = (chunk.tool_calls ?? chunk.toolCalls) as
        | unknown[]
        | undefined;
      const toolNames = Array.isArray(toolCalls)
        ? toolCalls
            .map((tc) =>
              tc && typeof tc === 'object'
                ? String(
                    (tc as Record<string, unknown>).tool_name ??
                      (tc as Record<string, unknown>).toolName ??
                      (tc as Record<string, unknown>).name ??
                      '',
                  )
                : '',
            )
            .filter(Boolean)
        : undefined;
      return {
        ...(typeof content === 'string' && content.length > 0
          ? { textDelta: content }
          : {}),
        ...(toolNames && toolNames.length > 0 ? { toolNames } : {}),
      };
    }
  }

  // Full agent message (type === 2 or 'agent_message')
  if (event.type === 2 || event.type === 'agent_message') {
    const msg = (event.agent_message ?? event.agentMessage) as
      | Record<string, unknown>
      | undefined;
    if (msg && typeof msg === 'object' && msg.role === 'assistant') {
      const content = msg.msg_content ?? msg.msgContent ?? msg.content;
      if (msg.finish_reason === 'error' || msg.finishReason === 'error') {
        return {
          error:
            typeof content === 'string' ? content : 'Assistant turn failed',
        };
      }
      if (typeof content === 'string' && content.trim()) {
        return { finalAssistantText: content };
      }
    }
  }

  // Session status / turn terminal
  if (event.type === 3 || event.type === 4 || event.type === 'session_status') {
    const payloadObj = (event.payload ?? event.session_status) as
      | Record<string, unknown>
      | undefined;
    const rawStatus = payloadObj?.status ?? payloadObj?.type;
    if (rawStatus !== undefined) {
      return { status: String(rawStatus) };
    }
  }

  return {};
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs the M0 live BYOK smoke test (`--wish "<text>"`):
 * - Reads `MINIMAX_API_KEY` from env (never printed);
 * - Configures MiniMax API Key BYOK in the isolated dataDir;
 * - Sends the wish to Bunny's main session, streams output, watches assignment events,
 *   and waits for any dispatched tasks to complete or time out.
 */
export async function runWish(options: WishRunOptions): Promise<WishRunResult> {
  const apiKey = process.env.MINIMAX_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'MINIMAX_API_KEY environment variable is required for --wish mode (BYOK). ' +
        'For offline verification without an API key, run with --probe instead.',
    );
  }
  const wishText = options.wish.trim();
  if (!wishText) {
    throw new Error('--wish requires a non-empty prompt text.');
  }

  const timeoutMs = options.timeoutMs ?? 180_000;
  const runtime = await createTinyBunnyRuntimeHost({
    dataDir: options.dataDir,
    profile: 'desktop',
  });

  const eventAbort = new AbortController();
  let eventPump: Promise<void> | undefined;

  try {
    console.log(`[tiny-bunny] isolated dataDir: ${runtime.dataDir}`);
    console.log(
      '[tiny-bunny] configuring MiniMax BYOK key (secret redacted)...',
    );
    await runtime.cliService.upsertMiniMaxApiKey({
      apiKey,
      saveAndUse: true,
    });
    const modelSource = await runtime.cliService.getMiniMaxModelSource();
    console.log(`[tiny-bunny] minimaxModelSource=${modelSource}`);

    const { agentName, mainSessionId } =
      await runtime.cliService.getBunnyRoot();
    console.log(
      `[tiny-bunny] Bunny root ready: agent=${agentName}, mainSessionId=${mainSessionId}`,
    );

    if (options.model) {
      const slash = options.model.indexOf('/');
      if (slash <= 0 || slash === options.model.length - 1) {
        throw new Error(
          `--model must use <providerId>/<modelId> format, got: ${options.model}`,
        );
      }
      const providerId = options.model.slice(0, slash);
      const modelId = options.model.slice(slash + 1);
      await runtime.cliService.selectModel({
        providerId,
        modelId,
        sessionId: mainSessionId,
      });
      console.log(`[tiny-bunny] selected model: ${providerId}/${modelId}`);
    }

    // Stream global events in the background to observe assignment dispatch & completion.
    eventPump = (async () => {
      try {
        for await (const event of runtime.cliService.watchEvents(
          eventAbort.signal,
        )) {
          if (
            event.type === 'assignment.updated' ||
            event.type === 'workline.updated' ||
            event.type.includes('permission') ||
            event.type.includes('questionnaire')
          ) {
            console.log(
              `[event] ${event.type}: ${JSON.stringify(event.payload)}`,
            );
          }
        }
      } catch {
        // Expected on abort during shutdown.
      }
    })();

    const turnId = `wish-${randomUUID().slice(0, 8)}`;
    console.log(`[tiny-bunny] sending wish (turnId=${turnId}): ${wishText}`);

    const opened = await runtime.cliService.sendMessage({
      id: mainSessionId,
      content: wishText,
      turnId,
    });
    if (!opened.ok) {
      throw new Error(
        `sendMessage rejected (${opened.status}): ${opened.body.key} - ${opened.body.message}`,
      );
    }

    let streamedText = '';
    let lastFullAssistantText = '';
    const seenTools = new Set<string>();

    for await (const frame of opened.source) {
      const update = extractFrameUpdate(frame);
      if (update.error) {
        console.error(`\n[stream error] ${update.error}`);
      }
      if (update.textDelta) {
        process.stdout.write(update.textDelta);
        streamedText += update.textDelta;
      }
      if (update.toolNames) {
        for (const name of update.toolNames) {
          if (!seenTools.has(name)) {
            seenTools.add(name);
            console.log(`\n[tool] ${name}`);
          }
        }
      }
      if (update.finalAssistantText) {
        lastFullAssistantText = update.finalAssistantText;
      }
      if (update.done) break;
    }
    if (streamedText.length > 0 && !streamedText.endsWith('\n')) {
      process.stdout.write('\n');
    }

    // Check dispatched tasks and wait until open assignments settle (up to timeoutMs).
    const deadline = Date.now() + timeoutMs;
    let openAssignments = await runtime.cliService.listBunnyOpenAssignments(
      agentName,
      20,
    );
    if (openAssignments.length > 0) {
      console.log(
        `[tiny-bunny] ${openAssignments.length} open assignment(s) dispatched; waiting for completion/report (timeout=${timeoutMs}ms)...`,
      );
      while (openAssignments.length > 0 && Date.now() < deadline) {
        await sleep(2_000);
        openAssignments = await runtime.cliService.listBunnyOpenAssignments(
          agentName,
          20,
        );
      }
      // Allow a brief grace window for Bunny's final report-back turn to flush.
      if (openAssignments.length === 0) {
        await sleep(3_000);
      }
    }

    const dispatched = await runtime.cliService.listDispatchedTaskSessions(
      [mainSessionId],
      20,
    );
    const messagesResp = await runtime.cliService.getMessages({
      id: mainSessionId,
      limit: 20,
    });
    const latestAssistant = [...(messagesResp.messages ?? [])]
      .reverse()
      .find((m) => m.role === 'assistant' && m.msgContent?.trim());

    const assistantText =
      latestAssistant?.msgContent?.trim() ||
      lastFullAssistantText ||
      streamedText;

    console.log('\n[tiny-bunny] === WISH RUN SUMMARY ===');
    console.log(`[tiny-bunny] dispatched tasks: ${dispatched.length}`);
    for (const task of dispatched) {
      console.log(
        `  - ${task.sessionId} | title=${task.title ?? '(untitled)'} | status=${task.status} | completion=${task.assignmentCompletionState ?? 'open'}`,
      );
    }
    console.log(
      `[tiny-bunny] remaining open assignments: ${openAssignments.length}`,
    );
    if (
      latestAssistant?.msgContent &&
      latestAssistant.msgContent !== streamedText
    ) {
      console.log(
        '\n[tiny-bunny] latest Bunny message:\n' + latestAssistant.msgContent,
      );
    }

    return {
      dataDir: runtime.dataDir,
      bunnyAgentName: agentName,
      mainSessionId,
      modelSource,
      turnId,
      assistantText,
      dispatchedTasks: dispatched.map((task) => ({
        sessionId: task.sessionId,
        title: task.title,
        status: String(task.status),
        assignmentCompletionState: task.assignmentCompletionState,
      })),
      openAssignmentsAfterWait: openAssignments.length,
    };
  } finally {
    eventAbort.abort();
    if (eventPump) {
      await awaitWithTimeout(eventPump, 2_000);
    }
    await runtime.close();
  }
}
