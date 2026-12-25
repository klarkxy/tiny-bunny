# M0 运行时底牌静态核查与实测报告

- **对应 SSOT**：`docs/design/tiny-bunny-design.md` 第 7 节（M0 实测待确认项）
- **上游基线**：`MiniMax-AI/minimax-code@83d6ef829e74471eef2ab0adfac9fad361c71967`
- **核查方式**：源码静态核查（已完成） + 隔离空 `dataDir` 无头 `--probe` 实测（Mago 已于 2026-12-26 完成实跑并回填）

---

## 结论总览

| 编号 | 核查项 | 静态源码结论 | 对后续里程碑的直接影响 | 实跑 `--probe` 状态 |
| --- | --- | --- | --- | --- |
| 1 | coordinator 模式下 Bunny 主会话能否直接调 `miniapp` 工具 | **`runtimeOwnerKind === 'electron'` 下可以直调，但 `action: 'open'` 需注入 `miniAppSurface`；`cli`/`tui` 模式下完全不可用** | Tiny Bunny Core 必须以 `runtimeOwnerKind: 'electron'` 启动（禁 `tui`/`cli`）；M3 注入 `MiniAppPresenter` 后主会话与 Core API 均可直控 MiniApp | **已实证**：`desktopHasMiniAppApplication=true`（`miniApps.list()` 返回 `0`），`cliHasMiniAppApplication=false` |
| 2 | 自定义 `agent.md` 的 `model` 会否被全局 `taskModel` 覆盖 | **会被覆盖（双层机制）**：Bunny 派发任务经 `bunnyTaskModel` 写入 `session.effectiveModel` 后优先级高于 `session-target-agent`（`agent.md`） | U5 必须同时在 `bunnyTaskModel` / `assignment.service.ts` 源头按目标 Agent（Planner / Worker / 细节 Agent）区分模型，不能仅靠 `agent.md` 声明 | **已实证**：`probe-planner`（声明 `MiniMax-M2.5`）未传覆盖时 `effectiveModel=null`，传全局 `taskModel` 后变为 `minimax/MiniMax-M2.7`（`overriddenByTaskModel=true`） |
| 3A | `.agents/skills` 在任务会话中的发现路径 | 默认开启（`walkUp: true`, priority `55`），从 `workspaceDir` 向上至 `.git` 根扫描；无 `.git` 时仅扫当前目录；且会默认扫宿主机 `~/.agents/skills` 等用户外部源 | 任务跑在 Git 仓库/Worktree 内会自动发现根 `.agents/skills`；跑在 Space `artifacts/`（无 `.git`）仅扫该目录；如需完全隔离宿主机技能需关闭 `skills.external.sources.user-*` | **已实证**：嵌套子目录 `nested=true`、无 `.git` 独立目录 `standalone=false`；同时实测确认宿主机 `~/.agents/skills` 确被一并发现 |
| 3B | `capabilityProfile`（`cli` vs `desktop`）工具上限差异 | 类型为 `'cli' \| undefined`（无 `'desktop'` 字面量）；`cli` + `tui/cliEmbedded` 会强制关闭 `mavis`、MiniApp、Memory、Cron、CU，并隐藏 `mavis-doctor`/`plugin-creator` | Tiny Bunny 必须采用 Desktop profile（`runtimeOwnerKind: 'electron'`, `capabilityProfile: undefined`） | **已实证（宿主层）**：宿主层 MiniApp 能力分化已证实（`true` vs `false`）；`buildOwnerTurnToolSources` / `listRuntimeSkills` 属 turn 级权限裁切前的原始源，返回 diff 为空（见下方实测注记） |

---

## 底牌 ①：coordinator 模式下 Bunny 主会话能否直接调用 `miniapp` 工具

### 静态源码证据

1. **宿主门禁（`runtimeOwnerKind` 决定 MiniApp Supervisor 是否启动）**
   - `packages/local-runtime-v2/src/service/miniapp/composition.ts:29-36`（`resolveRuntimeMiniAppOptions`）：
     当 `runtimeOwnerKind !== undefined && runtimeOwnerKind !== 'electron'`（例如 `'tui'` / `'cli'`）时，直接返回 `undefined`；仅 `runtimeOwnerKind === 'electron'` 默认返回 `{}` 启用 `MiniAppSupervisor`。
   - `packages/local-runtime-v2/src/services.ts:566, 885-902`：
     `miniappAvailable` 由 `resolveRuntimeMiniAppOptions(options) !== undefined` 决定；仅当 `miniAppComposition.services.miniApp` 就绪时才构造 `miniAppLifecycle` 并向运行时挂载 `createMiniAppControlExtension(miniAppLifecycle)`。

2. **工具暴露条件（`miniapp` 通过 `AgentExtension` 挂载，不排除 coordinator）**
   - `packages/agent-extension/src/miniapp.ts:253-262, 505-512`（`exposesMiniAppControl`）：
     仅检查两条：
     1. `!context.sessionOrigin?.miniApp`（MiniApp 自己启动的会话禁止套娃控 MiniApp）；
     2. `profile.surface === 'interactive'`。
   - `packages/harness/src/agent-host/preparation/agent-prompt-surface.ts:14-31`（`resolveAgentPromptSurface`）：
     Bunny 主会话为 `sessionType: 'root'`、`sessionKind: 'conversation'`（非 `task-child`），在 `runtimeOwnerKind === 'electron'` 下 `surface` 为 `'interactive'`，在 `'cli'`/`'tui'` 下为 `'cli'`。

3. **Coordinator 过滤表核对（`miniapp` 未被拦截）**
   - `packages/local-runtime-v2/assets/agents/bunny/agent.md:10-21`：
     Bunny 声明 `role: coordinator`、`blockOperatorTools: true`。
   - `packages/harness/src/agent-host/assembly/local-turn-tool-authority.ts:48-68, 121-147, 190-229`：
     - `COORDINATOR_DROPPED_TOOL_NAMES` 仅移除 `website_deploy`、`model_access_extension`、`todowrite`；
     - `COORDINATOR_HIDDEN_TOOL_NAMES` 仅隐藏白名单外的 `mavis` 命名空间工具；
     - `isOperatorTool`（受 `blockOperatorTools: true` 约束）仅屏蔽 `browser`、`mcp_browser`、`phone`、`computer_*`、`mcp__iphone_use__*`、`mcp__android_use__*`；
     - **`miniapp` 不在以上任何屏蔽集合中**。

4. **`action: 'open'` 的硬前提**
   - `packages/local-runtime-v2/src/application/session/miniapp-actions.ts:144-164`：
     调用 `miniapp({ action: 'open', pluginId })` 时，若创建 Host 时未注入 `miniAppSurface`（`MiniAppPresenter`），会直接抛出 `OPEN_UNAVAILABLE`；而 `list` / `inspect` / `stop` / `restart` 不依赖 `surface`。

### 架构决策建议
- **Tiny Bunny Core 固定以 `runtimeOwnerKind: 'electron'` 启动**（已在 `packages/core/src/runtime-host.ts` 默认设为 `profile: 'desktop'`）。
- M3 接入 Electron Shell 后，在 Core 注入 `miniAppSurface` 桥接至 Electron 主进程 `WebContentsView`，即可同时支持 Bunny 主会话直调 `miniapp` 工具与 Core HTTP API（`host.application.miniApps`）打开小程序。

---

## 底牌 ②：自定义 `agent.md` 声明的 `model` 是否会被 Bunny 全局 `taskModel` 覆盖

### 静态源码证据

**答案：会被覆盖（存在双层覆盖路径）。**

1. **第一层：派发阶段 `bunnyTaskModel` 忽略调用方入参，且空配置也会因 default effort 生成具体模型**
   - `packages/local-runtime-v2/src/application/session/bunny-task-model-selection.ts:66-81`（`bunnyTaskModel`）：
     只要 `isBunnyAgentName(agentName)` 为真，直接忽略参数 `named`，只取用户保存的 Bunny 全局 `taskModel`、Apollo `default_task_model` 或经 `withBunnyTaskEffort` 处理后的 Runtime 默认模型。
   - `packages/local-runtime-v2/src/application/session/bunny-model-defaults.ts:316-336`（`withBunnyTaskEffort`）：
     即便用户从未设置过全局 `taskModel`、也没有 Apollo 远程默认，只要 Runtime 默认模型带有 `thinking.effortOptions`，`withDefaultEffort(config, fallback, 'highest')` 就会返回一个非 `undefined` 的具体模型对象（绑定最高思考强度），而不会回退为 `undefined`。

2. **第二层：`assignment.service.ts` 以 `sessionKind: 'conversation'` 建会话并写入 `effectiveModel`，优先级高于 `agent.md`**
   - `packages/local-runtime-v2/src/service/assignment/orchestration/assignment.service.ts:882, 987-1007`：
     通过 `checkedAssignmentModel` 拿到上一步的 `model` 后，调用 `records.createSession({ ..., sessionKind: 'conversation', ...(model ? { model } : {}) })`。
   - `packages/local-runtime-v2/src/service/session-system/sessions/lifecycle/record-service.ts:408-427`：
     同时把 `input.model` 注入 `requestedModel` 与 `session.effectiveModel`。
   - `packages/local-runtime-v2/src/application/session/task-agent-model-sources.ts:44-88`（`modelSources`）：
     - **Managed MiniMax 路径**（`minimaxModelSource !== 'minimax_api_key'` 且 `requestedModel.providerId === 'minimax'`）：第 44-59 行**直接短路返回 `[session-requested-model]`**，`session-target-agent`（`agent.md` 声明的 `model`）完全不参与竞争；
     - **BYOK / 第三方 Provider 路径**（含 `minimaxModelSource === 'minimax_api_key'`）：由于 Bunny 任务会话 `sessionKind === 'conversation'`（非 `'task'`），第 75-87 行构造候选链顺序为：
       1. `session-requested-model`（来自 `session.effectiveModel`，即全局 `taskModel` 写入值）
       2. `session-target-agent`（来自自定义 `agent.md` 的 `model`）
       3. `session-parent-model`
       只要 `session.effectiveModel` 非空，全局 `taskModel` 必然覆盖 `agent.md` 的 `model`。

### 对 U5 补丁范围的定论
- 仅在 `planner/agent.md` 写 `model:` **无法**实现 Planner / Worker 独立模型分流。
- **U5 补丁必须修改以下链路**：
  1. `packages/local-runtime-v2/src/service/assignment/permission/task-preparation.ts` 与 `packages/local-runtime-v2/src/application/session/bunny-task-model-selection.ts`：向 `taskModel` 回调透传解析后的目标 `taskAgentName`；若目标 Agent 自身已声明 `model`（或命中 Tiny Bunny 角色模型表如 `planner` / `worker-lite` / MiniApp 细节 Agent），返回该角色模型或返回 `undefined` 放行 `session-target-agent`；
  2. `packages/local-runtime-v2/src/service/assignment/orchestration/assignment.service.ts` + `task-agent-binding-capture.ts`：同时承接 `assignment_create` 的按次动态点菜 `mcpServers` 白名单，并冻结进会话能力快照。

---

## 底牌 ③：`.agents/skills` 发现路径 & `capabilityProfile`（`cli` vs `desktop`）工具上限差异

### 3A. `.agents/skills` 在任务会话中的发现路径

- **源码位置**：
  - `packages/local-runtime/src/skills/roots.ts:21-156`（`readConfiguredSkillRoots` / `workspaceRootsToScan`）
  - `packages/config/src/skills-config.ts:71-85`（`DEFAULT_SKILLS_CONFIG`）
  - `packages/local-runtime-v2/src/application/session/task-agent-ready-inventory.ts:154-186`
- **发现规则与优先级**：
  1. `DEFAULT_SKILLS_CONFIG.external` 默认 `enabled: true`、`walkUp: true`。
  2. `workspaceRootsToScan(workspaceDir, walkUp=true)` 从 `resolve(workspaceDir)` 向上逐级遍历，直到首个存在 `.git` 的目录为止；若向上直至盘符根目录均无 `.git`，**退回仅扫描 `workspaceDir` 自身**。
  3. 每个扫描目录按优先级加载外部工作区技能（越靠近 `workspaceDir` 额外加 `(rootCount - index) / 1000`）：
     - `<dir>/.minimax/skills`（`workspace-minimax`，priority `65`）
     - `<dir>/.claude/skills`（`workspace-cc`，priority `60`）
     - `<dir>/.agents/skills`（`workspace-agents`，priority `55`）
  4. 用户级外部源默认扫描宿主机 `homedir()`（且支持目录符号链接）：
     - `~/.claude/skills`（`user-cc`，priority `40`）
     - `~/.codex/skills`（`user-codex`，priority `35`）
     - `~/.agents/skills`（`user-agents`，priority `30`）
  5. Kind 级固定优先级（`packages/agent-modules/skills/src/registry.ts:73-86`）：`project > workspace > agent > global (<dataDir>/skills) > user > builtin`。
- **工程注意**：
  - Bunny 派发未绑定 Git 项目的任务时，工作目录落在 Space 的 `artifacts/`（无 `.git`），此时不会向上越界扫描；绑定了 Git 仓库/Worktree 时，即使子目录启动也能通过 `walkUp` 自动发现仓库根 `.agents/skills`。
  - 即使 `MINIMAX_DATA_DIR` 隔离，宿主机 `~/.agents/skills` 等仍会被默认发现；若后续需要“绝对纯净沙箱不混入宿主机技能”，可在配置中关闭 `skills.external.sources['user-agents' | 'user-cc' | 'user-codex']`。

### 3B. `capabilityProfile`（`cli` vs `desktop`）工具上限差异

> 注：上游 `CreateLocalRuntimeHostOptions.capabilityProfile` 类型为 `'cli' | undefined`（无 `'desktop'` 枚举字面量）。Desktop 态由 `runtimeOwnerKind: 'electron'` + `capabilityProfile: undefined` 表达；CLI/TUI 态由 `runtimeOwnerKind: 'tui' | 'cli'` + `capabilityProfile: 'cli'` + `capabilities.cliEmbedded: true` 表达。

| 能力维度 | `cli`（`runtimeOwnerKind: 'tui'` + `capabilityProfile: 'cli'` + `cliEmbedded: true`） | `desktop`（`runtimeOwnerKind: 'electron'` + `capabilityProfile: undefined`） | 源码出处 |
| --- | --- | --- | --- |
| `features.mavis`（桌面编排/管理命令） | 强制 `mavis: false`；仅 `keepsCoordinatorCliTool` 为 coordinator 保留 space/cron/`self_reminder` | 默认允许 | `profile-source.ts:138-145`、`task-agent-binding-capture.ts:592-598`、`hosted-agent-capability-factory.ts:32-38` |
| MiniApp Supervisor & `miniapp` 工具 | 不启动 Supervisor，`miniappAvailable: false`，无 `miniapp` 工具与 `application.miniApps` | 启动 Supervisor，`miniappAvailable: true`，`interactive` 会话挂载 `miniapp` 工具 | `service/miniapp/composition.ts:29-36`、`services.ts:566,885-902` |
| Memory / Cron / Computer Use | `isCliRestrictedRuntime` 强制 `disableMemory`/`disableCron`/`disableComputerUse` 为 `true`；`enableCron: false` | 全部按配置启用 | `hosted-agent-capability-factory.ts:14-31`、`services.ts:615` |
| 内置技能与插件发现 | 禁用 `mavis-doctor`、`plugin-creator`，开启 `resumeCodexAvailable: true`，无插件推荐 | 保留全部内置技能，开启 `pluginRecommendationAvailable: true` | `hosted-agent-capability-factory.ts:34-37`、`runtime-agent-product.ts:88-103` |
| Prompt Surface & Inline Actions | `surface: 'cli'`、`promptProfile: 'tui'`、关闭 `inlineActions` | `surface: 'interactive'`、`promptProfile: 'desktop'`、开启 `inlineActions` | `agent-prompt-surface.ts:30`、`profile-source.ts:71-81,182-194` |

---

## Mago 实跑 `--probe` 实证回填区

> Mago 已在 `H:\Worktrees\tiny-bunny-m0` 完成串行 `pnpm install` → `rebuild:native` → `sync:upstream:check` → `typecheck` → `build:core` → 空目录 `--probe` 实测，以下全部为真实运行输出证据。

### 1. 执行环境与命令
- 执行日期：`2026-12-26`（`generatedAt: 2026-12-25T17:29:26.573Z`）
- 执行命令：`pnpm run smoke:probe -- --data-dir H:\Temp\tiny-bunny-dev\m0-probe-1 --json-out H:\Temp\tiny-bunny-dev\m0-probe-1\probe-report.json`
- Node / Electron ABI（`process.version` / `ELECTRON_RUN_AS_NODE`）：`v24.19.0` / `ELECTRON_RUN_AS_NODE=1`（Electron `42.11.18`，`ABI=146`，`execPath: H:\Worktrees\tiny-bunny-m0\node_modules\electron\dist\electron.exe`；`rebuild:native` 实测 `better-sqlite3` 在该 ABI 下 `:memory:` 建表查询通过）
- 退出码：`0`

### 2. 基础引导与隔离核验
- `dataDir`：`H:\Temp\tiny-bunny-dev\m0-probe-1\desktop`（CLI 对比宿主隔离在 `H:\Temp\tiny-bunny-dev\m0-probe-1\cli`）
- `bunnyAgentName` / `bunnyMainSessionId`：`bunny` / `mvs_e016632a31614a639a46c3f722d7ae6a`（`bunnyMainSessionModel: minimax/MiniMax-M3.1-Flash`，`thinking: {"effort":"low"}`，`bunnySpacesCount: 0`）
- `MCODE_DISABLE_TELEMETRY` / `DO_NOT_TRACK`：`1` / `1`（`desktopDiagnosticsSummary.auth.tokenPresent: false`，`byok.minimaxApiKeyPresent: false`）
- 用户 `~/.minimax` 未被触碰确认：实跑前后独立检查 `~/.minimax` 目录 `LastWriteTimeUtc` 均为 `2026-12-25T17:24:56.6306807Z`（零修改）

### 3. 三项底牌实测输出对照
- **底牌 ①（MiniApp）**：
  - `desktopHasMiniAppApplication`：`true`
  - `cliHasMiniAppApplication`：`false`
  - `desktopMiniAppsListedCount`：`0`（`host.application.miniApps.list()` 正常返回空列表，无报错；`desktopBunnyToolSourcesCount: 50`，`runtimeOwner.kind: "electron"`）
- **底牌 ②（`agent.md` model vs 全局 `taskModel`）**：
  - `customAgentRegistered`：`true`（`probe-planner`，声明 `model: minimax/MiniMax-M2.5`）
  - `sessionWithoutExplicitModel.effectiveModel`：`null`（`sessionId: mvs_80db716690f64e09910bc05fbdc6ba82`）
  - `sessionWithGlobalTaskModelOverride.effectiveModel` / `overriddenByTaskModel`：`minimax/MiniMax-M2.7` / `true`（`sessionId: mvs_c5b0fb8894c5495f8e78e05313727ff9`）
- **底牌 ③（`.agents/skills` & `cli` vs `desktop` diff）**：
  - `nestedWorkspaceDiscoveredProbeSkill`：`true`（`probe-git-repo/packages/subpkg` 向上扫描命中 `probe-git-repo/.agents/skills/probe-workspace-skill`）
  - `standaloneDirDiscoveredProbeSkill`：`false`（无 `.git` 的 `probe-no-git-dir` 未命中）
  - 宿主机用户技能外溢实证：`nestedWorkspaceSkillNames`（共 30 项）中确实包含宿主机 `~/.agents/skills` 的用户技能（如 `doro-code-mode`、`frontend-design`、`playwright-cli`、`repo-chat-history`、`shadcn`、`skill-vetter`、`versioning-policy`、`zhihu-search`），印证上文“仅隔离 `MINIMAX_DATA_DIR` 仍会默认扫宿主机外部技能源”的工程提醒。
  - `desktopOnlyTools` / `cliOnlyTools`：`[]` / `[]`（两边 `buildOwnerTurnToolSources` 均返回相同 50 个原始 native tool）
  - `desktopOnlySkills` / `cliOnlySkills`：`[]` / `[]`（两边 `listRuntimeSkills` 均返回相同 30 个 skill）
  - 实测注记：`buildOwnerTurnToolSources` 与 `listRuntimeSkills` 取的是 turn 级 `local-turn-tool-authority` 与 `AgentExtension` 裁切前的原始集合，因此这两个字段为空 diff 属预期边界；`cli` vs `desktop` 在运行时的实质分化已在宿主层直接证实（`desktopHasMiniAppApplication: true` vs `cliHasMiniAppApplication: false`、`capabilities.electronHost: true / cliEmbedded: false`）。

### 4. 可选 `--wish` BYOK 实跑记录（如提供 `MINIMAX_API_KEY`）
- 执行状态：本轮未提供 `MINIMAX_API_KEY`，未执行在线 `--wish`（离线 M0 探针闭环已全量通过；后续注入 Key 后可直接执行 `pnpm run smoke:wish -- "<wish>"` 补测）。
