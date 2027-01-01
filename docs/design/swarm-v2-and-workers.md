# 统一 Workers、外部代理与轻量 Swarm v2 架构参考

[文档目录](../README.md) · [配置工作器与发起蜂群](../swarm.md) · [产品与架构](tiny-bunny-design.md)

---

## 1. 总体拓扑与代码分布

```mermaid
flowchart TB
  subgraph Renderer["Renderer (桌面界面)"]
    STR["SwarmStrip (窄栏概览)"]
    SWD["SwarmDetailView (任务视图: 名册 / 留言板 / 审批 / 启动)"]
    WKP["WorkersConfigPanel + RetainedWorktreesSection (设置 › 高级 › 同时运行与助手)"]
  end

  subgraph Electron["Electron Main Bridge"]
    VAL["swarm-workers-validation.ts (白名单/防穿越/脱敏)"]
    CM["CoreManager (20 个 Workers & Swarm HTTP 代理)"]
  end

  subgraph Core["Tiny Core"]
    HTTP["HTTP/SSE (/v1/workers/*, /v1/swarms/*, /v1/events)"]
    subgraph Workers["WorkerService (packages/core/src/workers/)"]
      REG["WorkerProfileRegistry"]
      RTR["WorkerRouter"]
      SCH["WorkerConcurrencyScheduler (8-dim)"]
      WSM["WorkspaceManager (外部 Git Worktree: <dataDir>-worktrees)"]
      PRM["WindowsSafeProcessManager (shell:false + 环境白名单)"]
      BDR["BuiltinPiWorkerDriver"]
      EDR["ExternalAgentWorkerDriver"]
      ADP["5 个外部适配器 (ACP x3 / Codex App Server / Claude --bare)"]
    end
    subgraph Swarm["SwarmService (packages/core/src/swarm/)"]
      STS["SwarmStore (WAL SQLite: swarm.sqlite, 7 表)"]
      BRD["Board & @mention Parser (不可信引用框架 + 上限截断)"]
      SSCH["SwarmScheduler (含 unconfirmed-cancel 回收器)"]
      INB["SwarmDecisionInbox (隔离审批)"]
      MON["SwarmMonitor (回合 Ping-Pong / k>=3 环 / Stall 上限)"]
      U8["U8 hostToolContributor (swarm / swarm_board)"]
    end
  end

  Renderer -- "IPC_CHANNELS (20/170)" --> VAL --> CM -- "Bearer + Loopback" --> HTTP
  HTTP --> Workers
  HTTP --> Swarm
  Swarm --> Workers
  SSCH --> BDR
  SSCH --> EDR --> ADP --> PRM
  Swarm -. "At-Least-Once Completion Reflow" .-> HTTP
```

| 模块 | 关键路径 | 职责 |
| --- | --- | --- |
| 共享契约 | `packages/shared-contract/src/{workers,swarm,workspace,events,bridge,settings}.ts` | `WorkerProfile`、`WorkerConcurrencyConfig`、`ExternalWorkerProbePublic`、`Swarm*`（含 `SwarmLimits`）、`TaskState`（含 `'cancelling'`）、`CoreEvent` 与 `BunnyBridge` |
| Core 传输契约 | `packages/core-contract/src/{workers,swarm}.ts` | `CoreWorkersApi`（8 路由）与 `CoreSwarmApi`（14 路由） |
| 统一 Worker 引擎 | `packages/core/src/workers/` | `WorkerService`、`WorkerProfileRegistry`、`WorkerRouter`、`WorkerConcurrencyScheduler`、`WorkspaceManager`、`WindowsSafeProcessManager`、`BuiltinPiWorkerDriver`、`ExternalAgentWorkerDriver`、`contracts.ts` |
| 外部代理适配器 | `packages/core/src/workers/adapters/` | `AcpWorkerAdapter`、`CodexAppServerAdapter`、`ClaudeBareAdapter`、`registry.ts`（5 个保留适配器）、`common.ts` |
| 轻量 Swarm v2 | `packages/core/src/swarm/` | `SwarmService`、`SwarmStore`、`SwarmScheduler`、`SwarmDecisionInbox`、`SwarmMonitor`、`board.ts`、`tools.ts`、`routes.ts` |
| Electron 窄桥 | `packages/electron/src/{channels,swarm-workers-validation,ipc-bridge,core-manager,preload}.ts` | 20 个 Workers/Swarm 专用 IPC 通道（8 Workers + 12 Swarm）、输入边界校验与二次响应脱敏 |
| 桌面界面 | `packages/renderer/src/components/{SwarmStrip,WorkersConfigPanel}.tsx`、`packages/renderer/src/features/swarm/*`、`packages/renderer/src/features/settings/RetainedWorktreesSection.tsx` | 窄栏状态条、任务视图下的蜂群详情与「设置 › 高级 › 同时运行与助手」下的工作器/并发/保留工作树管理 |

---

## 2. 统一 Worker 引擎（`packages/core/src/workers/`）

### 2.1 `WorkerProfileRegistry`（`profile-registry.ts`）

- **四级静态角色自动投影**：`projectBuiltinRoleProfiles()` 将现有 4 角色模型配置投影为 4 个内置保留 Profile（`BUILTIN_DEFAULT_PROFILE_IDS`），实现零迁移成本兼容动态路由：
  - `builtin:bunny`（`roleHint: 'bunny'`, `costTier: 'medium'`, `agentName: 'bunny'`, `access: 'read-write'`）
  - `builtin:planner`（`roleHint: 'planner'`, `costTier: 'high'`, `agentName: 'planner'`, `access: 'read'`）
  - `builtin:worker`（`roleHint: 'worker'`, `costTier: 'low'`, `agentName: 'worker-lite'`, `access: 'read-write'`）
  - `builtin:detail`（`roleHint: 'detail'`, `costTier: 'low'`, `access: 'read-write'`，默认继承 `worker` 模型）
- **内置覆写与自定义 Profile**：内置 Profile 可通过 `builtinProfileOverrides` 调整 `enabled`、`maxConcurrencyOverride` 和 `fallbackProfileIds`；用户最多可定义 `64` 个自定义 Profile（`MAX_CUSTOM_WORKER_PROFILES`），ID 须匹配 `/^[a-z0-9][a-z0-9:._-]{0,63}$/` 且禁止使用保留内置 ID 或原型污染键。
- **健康评估与能力目录注入**：
  - `evaluateProfileHealth()` 对内置目标校验 `RunnableCliModelCatalog`（凭证与模型是否在可运行目录中），对外部目标校验最近一次适配器探测结果（`available && healthy && authStatus !== 'unauthenticated'`）。
  - `renderAgentsMdSummary()` 仅将当前路由模式下已启用、健康、访问权限兼容且未被 `modelDenylist` 拒绝的 Profile 渲染为紧凑摘要，经 `TinyBunnyCoreEngine.syncWorkerCapabilityCatalog()` 同步写入 `<dataDir>/AGENTS.md`。

### 2.2 `WorkerRouter`（`router.ts`）

`WorkerRouter.resolve()` 在创建任何工作树或启动子进程之前完成策略校验，核心保障如下：

| `routingPolicy.mode` | 行为与约束 |
| --- | --- |
| `'static-roles'` | 禁用动态 Profile 与模型覆写（传入即报 `DYNAMIC_ROUTING_DISABLED`），严格按 `roleHint` 路由至 4 个内置默认角色。 |
| `'profiles-only'`（**默认**） | 拒绝裸模型字符串（`RAW_MODEL_OVERRIDE_FORBIDDEN`），仅允许已注册的 `workerProfileId`，从源头阻断模型名幻觉与失控计费。 |
| `'profiles-and-allowlist'` | 允许 Profile ID，也允许显式匹配 `modelAllowlist`（fail-closed：空白名单一律返回 `MODEL_NOT_ALLOWLISTED`）且在运行时目录内可执行的 `<providerId>/<modelId>`。 |

- **防幻觉快速纠错**：未知或拼错的 `workerProfileId` 直接失败返回 `UNKNOWN_PROFILE` 与结构化 `availableProfiles` 列表，**绝不静默回退**。
- **`modelDenylist` 全局生效**：在所有动态路由和回退候选中生效；限定形式 `<provider>/<model>` 仅精确匹配对应 provider，避免误伤第三方聚合网关下的同名模型。
- **受控回退链（`autoFallback` + `fallbackProfileIds`）**：
  - 使用带 `visited` 环检测的确定性 BFS 遍历 `fallbackProfileIds`。
  - **成本等级护栏**：`allowCostTierUpgradeOnFallback` 默认为 `false`，严格禁止静默升档（`low -> medium/high`、`medium -> high`）。
  - **权限与参数护栏**：严格禁止将 `access: 'read'` 的任务回退至可写 Profile（`ACCESS_CONSTRAINT_UNSATISFIED`），禁止在 `static-roles` 模式下回退至自定义 Profile，且禁止静默丢弃请求方显式指定的 `reasoningEffort`/`variant`（`UNSUPPORTED_OVERRIDE`）。

### 2.3 8 维原子并发调度器（`concurrency-scheduler.ts`）

`computeRequiredConcurrencyBuckets()` 为每次执行计算最多 8 个去重桶键：

| 维度 | 桶键格式 | 默认值 / 规则 |
| --- | --- | --- |
| 1. `global` | `global` | `globalMaxConcurrent = 4`（范围 `1..32`） |
| 2. `backend` | `backend:<kind>` | `builtin: 4`、`external-acp: 2`、`external-native: 2`（WP-G 已移除 `backendLimits['external-cli']`；`SwarmBackendKind` 仅因历史 SQLite 行兼容保留 `'external-cli'` 字面量） |
| 3. `adapter` | `adapter:<backendId>` | 外部适配器专用；5 个保留适配器（`acp:agy`、`acp:gemini`、`acp:opencode`、`native:claude-sdk`、`native:codex-app-server`）默认均为 `2` |
| 4. `provider` | `provider:<providerId>:<authMode>` | 经 `normalizeWorkerProviderId()` 规范化后匹配精确键或 `*:<authMode>` 通配；默认 `*:local-cli-session: 2`、`*:api-key: 4`、`*:cloud-iam: 4` |
| 5. `model` | `model:<providerId>/<modelId>` | 自动规范化 `minimax_api -> minimax`，支持限定名或短模型名匹配 |
| 6. `profile` | `profile:<profileId>` | **单一权威来源（WP-B）**：`limit = registryOverride ?? profileLimits[id] ?? globalMaxConcurrent`（不再支持 per-request override；等待者与租约实时读取当前配置，不缓存上限） |
| 7. `external-pool` | `external-pool` | 外部适配器专用；`externalPoolMaxProcesses = 4`（范围 `1..32`），`externalPoolIdleTtlMs = 300_000`（范围 `5_000..3_600_000`） |
| 8. `workspace` | `workspace:<canonicalPath>` | 限额恒为 `1`；**仅对非隔离 Git Worktree 的可写任务生效**（外部驱动以 `WorkspaceManager.isManagedWorktree()` 判定是否隔离），获取写锁时校验与已持有 `workspace:*` 桶的**路径前缀重叠冲突**，并在 `win32`/`darwin` 上执行大小写折叠 |

关键调度机制（含 WP-B 加固）：

- **单步原子 All-or-Nothing 预留**：`tryAcquireOrEnqueue()` 先校验全部必需桶的余量、工作区前缀冲突与冷却状态；全通则一次性占满并返回 `SlotLease`，任一桶受阻则**零占用入队**并返回 `{ queued: true, queuePosition, blockedBy, wait, cancel }`，从根源避免多桶锁死锁。
- **Work-Conserving 队列扫描 + 60s 老化防饥饿**：跳过被满桶或冷却桶阻塞的队首任务，优先放行其他可用桶中的就绪任务；优先级权重为 `low(0) / normal(1) / high(2) / urgent(3)`，每等待 `DEFAULT_AGING_INTERVAL_MS`（`60_000ms`）提升有效优先级。
- **单桶隔离 429 冷却**：`recordRateLimit(bucketKey, { retryAfterMs })` 对限流桶实施冷却，其余桶继续正常放行；`inferRateLimitBucketKey` 先执行 `normalizeWorkerProviderId()`；驱动仅采信当前 `SlotLease` 实际持有的 `bucketHint`；显式 `retryAfterMs` 上限为 **10 分钟（`DEFAULT_RATE_LIMIT_MAX_RETRY_AFTER_MS = 600_000ms`）**（无显式值时按指数退避：基数 `1_000ms`、上限 `60_000ms`）；冷却计时器早触发时按剩余时间自动 re-arm；`BuiltinPiWorkerDriver` 识别到 429 同样上报 `rate_limited`。
- **动态软排空与按 Key 合并部分更新**：`updateConfig()` / `updateConfigAndProfileOverrides()` 调低上限时不强杀已签发租约，调高上限时立即唤醒队列；`backendLimits` / `adapterLimits` / `providerAuthLimits` / `modelLimits` / `profileLimits` 支持按 key 合并的部分更新，**显式传 `null` 才删除对应键**。
- **收敛后的 `WaitingSlotPolicy`（审批挂起槽位策略）**：
  - **`keepOnWait` 集合**：`{ workspace, external-pool, adapter }` 在挂起期间**始终保持占用**，即使策略为 `'release-all'` 也绝不释放 `workspace:*` 写锁或外部进程/适配器槽位；
  - **`releaseOnWait` 集合**：`{ global, backend, provider, model, profile }` 在 `'release-all'`（`BuiltinPiWorkerDriver` 默认）与 `'release-llm-keep-process'`（所有外部适配器默认）下挂起释放、恢复时原子重获；
  - **`'hold-all'`**：挂起期间继续保留全部 8 维桶。
- **原生 Bunny 占用率镜像（Advisory Only）**：`TinyBunnyCoreEngine.syncNativeBunnyOccupancyMirror()` 仅统计 `'running'` 状态的原生 Bunny 任务（**不再计入 `'waiting'`**），经 `setExternalOccupancy('native-bunny', ...)` 同步至 `global` 桶。该镜像**仅为 advisory**：不参与原生 Bunny 任务自身的准入控制，只扣减其他 Worker 共享的 `global` 余量。
- **防泄漏释放与未确认取消回收**：`SwarmScheduler` 将获取租约至 `startTurn` 之间的准备逻辑整体纳入异常处理（失败即 `lease.release()`、回退投递并保留可重试状态）；未确认退出的取消运行标记 `blockedBy: ['unconfirmed-cancel']`，除在 `handle.done` settle 时立即释放外，另由定期回收器（默认 `DEFAULT_UNCONFIRMED_REAP_INTERVAL_MS = 10_000ms` 巡检、超龄 `DEFAULT_UNCONFIRMED_MAX_AGE_MS = 60_000ms` 强制 `terminateTree` 回收）兜底，并在 `deleteSwarm` 时清理（仍存活的顽固进程转入 `orphanedRuns` 继续由回收器/停机接管）。

### 2.4 `WorkspaceManager`（`workspace-manager.ts`）

- **外部隔离 Git Worktree（移出 `dataDir`）**：默认根目录为 `<parent of dataDir>/<basename(dataDir)>-worktrees`（WP-A1，使外部代理 cwd 不再与 `<dataDir>/ipc.json` 处于同一目录树），支持在启动期通过 `workers.worktreeRoot` 覆盖。`resolveSafeWorktreeBaseRoot()` 通过 `findEnclosingGitRepoRoot()` 拒绝将工作树根目录置于**任何** Git 仓库工作树、排除仓库列表或 `~/.minimax` 等受保护目录内；单工作树元数据原子写入 `.worktree-meta/<sha256-24>.json`（防符号链接/NTFS junction 与路径穿越），并向后兼容读/清理旧 `<dataDir>/worktrees` 下的 `.worktree-meta` 与 `.worktrees-registry.json`。
- **分支与目录命名（WP-E7）**：`sanitizeSlug()` 将 owner 与 label 分别截断至 12 / 20 字符；对非 ASCII 标签生成确定性短哈希 `w-<sha256-8>`（不再一律退化为 `worker`）；基础目录 `wt-<shortOwner>-<shortLabel>` 与分支 `worker/<shortOwner>/<shortLabel>` 冲突时追加随机后缀并最多重试 `16` 次（`MAX_WORKTREE_COLLISION_ATTEMPTS = 16`），均冲突则返回 `409 WORKTREE_NAME_COLLISION`。创建与清理统一受 `MANAGED_WORKTREE_BRANCH_PATTERN` 与记录元数据校验。
- **Git 调用加固与绝不静默降级**：所有 `git` 子进程调用附加 `-c core.fsmonitor=false`（禁用不可信仓库 fsmonitor 钩子）；对非 Git 目录或无提交仓库显式拒绝创建 `'share'` worktree，绝不悄悄退回共享写入。
- **终止与清理严格解耦**：成员 `kill` 或蜂群终止时仅将 `workspaceLifecycle` 置为 `'retained'` 并记入 `retained_worktrees` 表；清理独立由 `inspectSafety()` + `cleanupWorktree()` 执行——只要检测到脏文件、`unmergedCommits > 0`、检查失败或存在活跃/未确认取消的持有者，默认拒绝删除并安全保留，仅在显式 `force: true` 且持有者确认退出后才强制移除。

### 2.5 `WindowsSafeProcessManager`（`process-manager.ts`）

- **子进程环境变量白名单 + 硬拒绝列表（WP-A1）**：
  - 基础白名单（`BASE_CHILD_ENV_WHITELIST_KEYS` / `BASE_CHILD_ENV_WHITELIST_PREFIXES`）：仅透传必要 OS/终端/代理变量（`PATH`、`PATHEXT`、`HOME`、`USERPROFILE`、`HOMEDRIVE`、`HOMEPATH`、`APPDATA`、`LOCALAPPDATA`、`SystemRoot`、`SYSTEMROOT`、`windir`、`ComSpec`、`TEMP`、`TMP`、`TMPDIR`、`LANG`、`LC_*`、`TZ`、`TERM`、`SHELL`、`DO_NOT_TRACK`、`USER`、`USERNAME`、`LOGNAME`、`XDG_*`、`NUMBER_OF_PROCESSORS`、`PROCESSOR_ARCHITECTURE`、`ProgramData`、`ProgramFiles*`、`CommonProgramFiles*` 与大小写 `HTTP(S)_PROXY` / `NO_PROXY` / `ALL_PROXY`）；
  - 各适配器仅额外声明自身所需的 `passthroughEnvKeys`（如 Claude BYOK/IAM 键、Gemini/Google 键、Codex/OpenAI 键、Agy/OpenCode 键）；
  - **无条件硬拒绝列表**：无论白名单或调用方传入如何配置，`DENIED_CHILD_ENV_PREFIXES`（`MINIMAX_`、`TINY_BUNNY_`、`MAVIS_`、`MCODE_`、`ELECTRON_`、`npm_`）与 `DENIED_CHILD_ENV_EXACT_KEYS`（`NODE_OPTIONS`）在所有平台一律大小写无关剔除。
- **Windows 安全垫片解包与路径解析（WP-A3）**：
  - `resolveWindowsSafeCommand()` 调用 `unpackCmdShim()` / `unpackPs1Shim()` 静态解析 `.cmd`/`.bat`/`.ps1` 垫片，拒绝 `-e`/`--eval` 及不安全元字符，始终以 `shell: false, windowsHide: true` 启动；
  - `taskkill.exe` 与 `powershell.exe` 强制经 `%SystemRoot%\System32\...` 绝对路径解析，且解析外部命令时忽略 `PATH` 中的相对路径条目，不再相对 worker 工作区解析可执行文件。
- **无死锁 stderr 排空**：使用 `BoundedByteRingBuffer`（默认 `64 KiB`）持续消费 stderr，杜绝子进程写满管道缓冲区卡死。
- **按 `ProcessOwnership` 分级取消**：
  - `'per-run'` / `'per-session'`：先执行协议优雅取消回调（`onGracefulCancel`），等待 `cancelGraceMs`（默认 `3_000ms`）后升级为整树终止（Windows `taskkill.exe /PID <pid> /T /F`，POSIX 负进程组信号）并等待退出确认；
  - `'pooled-daemon'`：单轮 `cancel()` **仅发送协议级中断，严禁终止共享守护进程 PID**；仅在池空闲 TTL 回收或 Core 关闭时调用 `terminateTree()`。
- **PID 复用防护的孤儿恢复（`active-runs.json`，WP-E8）**：
  - 原子写入 `<dataDir>/workers/active-runs.json`，每条 `ActiveRunRecord` 包含：`runId`、`pid`、`processStartTimeMs`、`processStartTimeSource`、`processStartTicks`、`linuxBootId`、`ownerPid`、`ownerStartTimeMs`、`ownerStartTicks`、`ownerInstanceId`、`ownership`、`startedAt`。
  - `recoverOrphanedRuns()` 在 Linux 上优先基于 `/proc/sys/kernel/random/boot_id`（`linuxBootId`）精确比对原始 `/proc/<pid>/stat` 启动 jiffies（`processStartTicks` / `ownerStartTicks`），无漂移误差；其他平台要求 `processStartTimeSource === 'os'` 且实测启动时间落在容差内（Windows/Linux `50ms`，macOS `1_000ms`）、所属 Core 不再存活且非 `pooled-daemon` 才清理，杜绝 OS PID 复用误杀无关进程。

---

## 3. 外部代理 Workers（`packages/core/src/workers/adapters/`）

### 3.1 本地 CLI 自动发现与脱敏边界

- **纯本地探测，无在线注册表依赖**：`probeExternalCommand()` 在本机 `PATH` / `PATHEXT`（忽略相对 `PATH` 项）上解析外部 CLI 并可选执行 `--version`（默认超时 `2_500ms`，完全离线、非计费），不访问任何在线 Agent Registry。
- **`AGY_BIN` 与 VS Code/IDE 垫片防护**：`acp:agy` 支持通过 `AGY_BIN` 覆盖默认命令；`detectAgyIdeShimCandidate()` / `isAgyIdeShimFile()` 在探测与启动前识别并拦截含 `ELECTRON_RUN_AS_NODE` + `cli.js` 的 IDE 启动垫片，避免误启桌面壳。
- **宿主路径零泄露与脱敏实际覆盖面（WP-A2）**：
  - Core 内部 `ExternalWorkerProbe` 包含 `resolvedExecutable`，对外仅暴露 `ExternalWorkerProbePublic`（经 `toPublicExternalWorkerProbe()` 剥离 `resolvedExecutable`，Electron 主进程经 `sanitizePublicExternalWorkerProbe()` 二次校验）；
  - `redactWorkerText()` 统一覆盖 `text.delta`、`thinking.delta`、工具输出节流缓冲、最终结果/错误、审批请求字段（`target`/`reason` 等）与 diff 输出，将宿主路径替换为 `<workspace>`、`<data-dir>`、`<home>`（按路径长度倒序并守路径段边界）并脱敏凭据模式与生产路径接入的 `extraSecrets`；
  - 探测与初始化阶段的 stderr 尾部经 `sanitizeRedactedStderrTail()` **先完成脱敏，再截断至 240 字符**，避免跨截断边界泄露密钥片段。

### 3.2 默认注册的 5 个保留外部适配器（`adapters/registry.ts`，WP-G）

经 WP-G 裁减后，系统保留 **5 个高保真外部适配器**（已移除全部 4 个 `cli-ndjson:*` 以及与原生通道重复的 `acp:claude`、`acp:codex`）：

| 分类 | `ExternalBackendId` | 默认命令 / 参数 | 归属模型与等待策略 | 关键说明 |
| --- | --- | --- | --- | --- |
| **统一 ACP**（`AcpWorkerAdapter`，`@agentclientprotocol/sdk`） | `acp:agy` | `agy acp --process-per-session` | `per-session` / `release-llm-keep-process` | 支持 `AGY_BIN`，强制拦截 IDE 启动垫片；仅允许只读/plan 声明生效时以只读模式运行 |
| | `acp:gemini` | `gemini --acp` | `per-session` / `release-llm-keep-process` | 支持 `--model=<id>` 启动模型旗标，抵御 `-32601` 碎片化；`extraArgs` 允许列表仅限 `--sandbox` |
| | `acp:opencode` | `opencode acp` | `per-session` / `release-llm-keep-process` | 注入 `OPENCODE_CLIENT=acp` 与 `OPENCODE_ENABLE_QUESTION_TOOL=false` 防交互挂起 |
| **原生高保真** | `native:codex-app-server`（`CodexAppServerAdapter`） | `codex app-server` | `pooled-daemon` / `release-llm-keep-process` | `ExternalProcessPool` 复用常驻守护进程，池 key 按 `authMode`、`access`/`sandbox`、有效环境哈希、MCP 哈希与参数哈希隔离；`thread/resume` 校验 workspace 绑定（跨工作区报 `THREAD_WORKSPACE_MISMATCH`），仅确认线程不存在时回退新建线程；未知非审批 server→client RPC 一律返回 `-32601`；`turn/start` 传 Codex v2 `sandboxPolicy` 对象；单轮取消不杀守护进程 PID |
| | `native:claude-sdk`（`ClaudeBareAdapter`） | `claude -p --bare --input-format=stream-json --output-format=stream-json --permission-prompt-tool=stdio --verbose` | `per-run` / `release-llm-keep-process` | **严格合规红线**：硬拒绝 `authMode: 'local-cli-session'`（403），清除消费级 OAuth 环境变量，强制 BYOK `ANTHROPIC_API_KEY` 或云 IAM（Bedrock/Vertex/Foundry）；启动先完成 `initialize` 控制握手以启用 `stdio` 反向权限审批；内置 Core 回合熔断器（默认 `25` 回合）；**`--max-budget-usd` 默认不限预算**（`DefaultExternalAdaptersOptions.claudeDefaultMaxBudgetUsd` 默认 `undefined`，可通过该选项或 Profile 的 `budgetCapUsdPerTask` 启用） |

### 3.3 适配器与参数注入加固要点（WP-A2 / WP-A3）

1. **stdout 协议净化**：`createJsonRpcStdioBridge()` 在进入 `ndJsonStream` 前过滤非 JSON-RPC 噪音行（单行上限 `16 MiB`），诊断日志写入有界环缓冲（`64 KiB`）。
2. **统一握手超时与退出竞速**：`AcpWorkerAdapter` 与 `ClaudeBareAdapter` 的 `initialize` 握手均采用统一 **`30s`** 超时（`DEFAULT_ACP_INIT_TIMEOUT_MS = 30_000`，不再保留冷 `npx` 特殊超时分支），与子进程退出竞速；ACP `initialize` 诚实声明 `clientCapabilities`（`fs: { readTextFile: false, writeTextFile: false }`, `terminal: false`, `plan: {}`）。
3. **会话加载重放抑制与配置协商**：`session/load` 期间通过 `isReplayingHistory` 屏蔽历史回放事件；优先使用 `session/set_config_option`（配单调 `configWriteRevision`），遇 `-32601`/`-32602` 自动降级到 legacy `session/set_model` / `session/set_mode`；透传的 `mcpServers` 按 `agentCapabilities.mcpCapabilities` 过滤。
4. **参数注入加固（WP-A3）**：
   - **`extraArgs` 改为按后端严格允许列表（`assertSafeExtraArgsForBackend`）**：`native:codex-app-server` 仅接受规范化后的白名单 `-c`/`--config` 键（含收紧型 `shell_environment_policy.inherit=none|core`、`ignore_default_excludes=false`、`exclude` 等），`native:claude-sdk` 仅允许 `--strict-mcp-config` / `--no-session-persistence` / `--disable-slash-commands` / `--max-budget-usd` / `--fallback-model`，`acp:gemini` 仅允许 `--sandbox`，`acp:agy` 与 `acp:opencode` 拒绝一切 `extraArgs`；
   - **`model` 与 `effort` 强校验**：均严禁以 `-` 开头或含空白/控制字符；`effort` 校验枚举 `minimal | low | medium | high | xhigh` 并按后端支持子集（`EXTERNAL_BACKEND_SUPPORTED_EFFORTS`）裁剪，CLI 传参统一使用 `--flag=value`（必要时配 `--`）。
5. **只读 Fail-Closed 与单一可变工具判定（WP-A2）**：
   - 全仓统一收敛到 `packages/core/src/workers/contracts.ts` 的 `isMutatingToolRequest(toolName, toolKind, action)`（`adapters/common.ts` re-export），优先判断 `toolKind`，未知工具在只读模式下默认按可变处理（fail-closed）；
   - `AcpWorkerAdapter` 在 `access: 'read'` 下若代理未声明只读/plan 模式或切换失败，**立即拒跑并返回 `READ_ONLY_UNENFORCEABLE`**（已移除将 `'ask'` 视作只读的宽松逻辑）；
   - `session/request_permission` 默认 `5 min` 超时自动取消，且仅匹配 `allow_once`（若代理仅提供 `allow_always` 则 fail-closed 拒绝）。

### 3.4 `ExternalAgentWorkerDriver`（`drivers/external-adapter-driver.ts`）

将全部外部适配器统一封装为与 `BuiltinPiWorkerDriver` 同构的 `WorkerDriver`：
- **流式节流与全链路脱敏**：`ToolOutputThrottler` 按 `50ms` 节流（`8 KiB`/事件、`64 KiB`/工具），在合并缓冲后与 `text.delta`、`thinking.delta`、审批字段、结果/错误统一执行 `redactWorkerText()`。
- **只读后置工作区复核与回退 Diff 合成**：
  - 所有 `git` diff 调用附带 `-c core.fsmonitor=false --no-textconv --no-ext-diff`；回退 diff 上限 `50` 文件、`32 KiB`/文件、`256 KiB` 总量；
  - `access: 'read'` 轮次在运行前后抓取工作区指纹快照并在结束后核验 `synthesizeFallbackWorktreeDiff()`，若发现任意文件被改写立即判本轮失败并上报 `READ_ONLY_VIOLATION`（**已知边界**：共享非隔离目录上存在其他并发写入者的竞态窗口；目录遍历跳过 `.git`/`node_modules` 递归并对忽略目录/非 Git 树遍历设 `1_000` / `5_000` 条目上限）。
- **并发槽位协同**：通过 `WorkspaceManager.isManagedWorktree()` 判断隔离工作树；在权限审批等待期自动衔接 `SlotLease.suspendForWaiting()` / `resumeFromWaiting()`，并严格在驱动确认退出后释放租约。

---

## 4. 轻量 Swarm v2 引擎（`packages/core/src/swarm/`）

### 4.1 双模式编排（`SwarmMode`）

- **`direct-worker`（单跳直连模式）**：不创建隐藏 Coordinator，直接派发 1 个异构/外部 Worker 执行目标，零协调往返开销；完成后自动终态收口并触发主对话回流。
- **`team`（独立协同团队模式）**：
  - 创建隐藏 `coordinator` 成员与持久化留言板；**Coordinator 必须是内置 `builtin` 角色**（`startSwarm` 或 `switchMemberModel` 指向外部后端时返回 `400 COORDINATOR_REQUIRES_BUILTIN`）；
  - `startSwarm` 通过 `SwarmStore.createSwarmWithInitialMemberAndBriefAtomic()` 将建群、建初始成员、写 brief 与建投递放入单个 `IMMEDIATE` SQLite 事务，杜绝中途失败残留孤儿行；
  - Coordinator 按需调用 `swarm(action="add")` 派生执行者/校验者/只读成员（支持 `tasks` 分片或 `n` 同构副本生成 `<name>-1..k`）；**`team` 写成员未显式指定 `workspace` 时，在有提交的 Git 仓库中默认使用 `'share'`（独立外部 Git Worktree）**，在非 Git 目录、0 提交仓库或只读任务中安全回退 `'inherit'`。

### 4.2 持久化留言板、`@mention` 路由与唯一 Finish 路径（`store.ts` / `board.ts` / `service.ts`）

- **WAL SQLite 存储（`<dataDir>/swarm.sqlite`）**：包含 **7 张表**：`swarms`、`members`（5 态 `pending | working | waiting | stopped | killed`、`stop_reason`、`generation` 代际号）、`messages`（每蜂群单调 `seq`）、`deliveries`（`pending | dispatched | delivered | canceled`）、`swarm_decisions`、`member_session_tombstones` 与 `retained_worktrees`。
- **反伪造身份绑定与体积上限**：所有留言作者由 Core 从已认证会话/用户身份填充，拒绝输入携带 `author`、`authorMemberId`、`authorName`、`fromMemberId`、`asMember`、`spoofMemberId`（`IDENTITY_SPOOF_REJECTED`）；单条成员发言超过 `maxBodyChars`（默认 `16_000`）自动截断并附带截断标记。
- **防 Prompt 注入隔离**：`buildTurnPrompt()` 将转交 Coordinator 的成员留言统一包裹在 `<member-message from="..." untrusted>...</member-message>` 框架内，并在系统段明确声明成员消息不具备授权或策略覆写权限。
- **唯一 Finish 路径（WP-C1）**：仅显式调用 `swarm(action="finish")` 或 `POST /v1/swarms/:id/finish`（及桌面 UI 的完成操作）可将 `team` 蜂群标记为 `completed`；留言文本中的 `[done]` **不再**终结蜂群，仅表示该成员本轮汇报完成。
- **精准 `@mention` 路由与叶子回报兜底（WP-C7）**：`stripCodeBlocksAndInlineCode()` 剥离代码块与行内反引号；仅 `coordinator`、用户与系统允许广播 `@all`（叶子发 `@all` 返回 `403 BROADCAST_FORBIDDEN`）；叶子成员最终输出若未显式 `@coordinator`，Core 自动补上 `@coordinator`；叶子成员运行失败时自动在留言板发布 `system` 通知并 `@coordinator`。

### 4.3 U8 `hostToolContributor` 工具作用域（`tools.ts`，WP-C8）

通过上游补丁 `0008-u8-host-tool-contribution.patch` 按运行时会话身份动态贡献 `ptcDirectOnly: true` 原生工具；**当 `SwarmStore` 已关闭或查询抛异常时 fail-closed 返回 `[]`**：

| 调用方会话 | 注入的工具 | 权限与防越权保障 |
| --- | --- | --- |
| Bunny 主线根会话（严格要求 `context.sessionId === bunnyRootSessionId`） | `swarm` | 绑定 `bunny-main` 作用域；支持全部 11 个动作（`profiles`、`start`、`status`、`add`、`post`、`read`、`model`、`stop`、`kill`、`title`、`finish`）；仅凭 `agentName` 不再授予主线权限 |
| 活跃 `team` 的 `coordinator`（`builtin`） | `swarm` | 严格绑定 `{ kind: 'member', swarmId, memberId, role: 'coordinator' }`，自动限定于所属蜂群 |
| 活跃 `team` 的**内置**叶子成员（`worker` / `verifier` / `readonly`） | 仅 `swarm_board` | 仅限 `read` / `post`，**严禁递归派生子蜂群或操作他人生命周期** |
| `direct-worker` 成员、已 `killed` / 墓碑会话、非根 `bunny` 会话与非 Swarm 子代理 | `[]`（无工具） | `member_session_tombstones` 确保僵尸会话绝不回退获得顶层权限 |

> **外部代理成员无 `swarm_board` 工具**：U8 `hostToolContributor` 仅运行在本地 `local-runtime-v2` 宿主进程内（仅服务 `builtin` 会话）；外部代理成员（`external-acp` / `external-native`）作为独立外部 CLI 子进程运行在宿主之外，不经过 `hostToolContributor`，因此**不持有 `swarm_board` 或 `swarm` 工具**，其留言板上下文注入与最终汇报均由 Core 的 `SwarmScheduler` 代为投递和发帖。

### 4.4 蜂群上限与安全护栏（Limits，WP-C2）

每个蜂群均持有不可绕过的运行上限（支持启动时覆写，也支持通过全局配置 `workers.swarmLimits` 调整）：

| 上限字段 | 默认值 | 允许范围 | 超限行为 |
| --- | --- | --- | --- |
| `maxTurns` | `60` | `1 .. 1_000` | 每次开跑前原子校验；达上限后蜂群转为 `stopped`（`stopReason: 'limit'`），留言板留档并照常回流主对话 |
| `maxMembers` | `8` | `1 .. 64` | 建群或 `add` 增员超出时直接返回 `400`，不创建任何工作树或成员行 |
| `maxStallNudges` | `3` | `1 .. 100` | 停滞告警累计达上限后蜂群转为 `stopped`（`stopReason: 'limit'`），留言板留档并照常回流 |
| `maxBodyChars` | `16_000` | `128 .. 200_000` | 成员发言超长时自动截断并在 metadata 记录 `truncated: true` 与 `originalLength` |

### 4.5 独立持久化 `SwarmDecisionInbox`（`decision-inbox.ts`）

- 持久化于 `swarm_decisions`，完全独立于 Bunny 主线单消息队列与主线卡片流，避免阻塞主对话；每条记录携带 `swarmMeta: { swarmId, memberId, memberName }`。
- **严格单次授权**：仅接受 `'allow-once' | 'deny'`（永不静默 `allowAlways`），基于 SQLite `WHERE state = 'pending'` 保证原子单次裁决幂等（重复回复返回 `409 DECISION_ALREADY_RESOLVED`）。
- **Fail-Closed 与槽位协同**：`access: 'read'` 下经统一 `isMutatingToolRequest()` 拦截可变工具并立即拒绝不弹卡；超时（默认 `5 min`）、成员停止/终止、蜂群停止或停机自动转 `deny`；等待审批期间按收敛后的 `waitingSlotPolicy` 仅释放 LLM/配额桶、保留 `workspace`/`external-pool`/`adapter` 桶，同租约并发审批经 `resumeLeaseCoalesced()` 合并重获。

### 4.6 有向监控器 `SwarmMonitor`（`monitor.ts`，WP-C9）

- **回合计数 Ping-Pong 与 `k >= 3` 有向环检测**：
  - 2 节点 Ping-Pong 改为**严格按回合计数**（默认 `DEFAULT_PING_PONG_THRESHOLD = 6` 跳，无 `[done]` 进展的交替有向边 `A -> B, B -> A, ...`，不再受 60s 时间窗限制）；
  - 新增 **`k >= 3` 多节点有向环检测**（如 `A -> B -> C -> A -> B -> C`）；
  - 排除 `@all` 广播，命中后对相关边冷却 `30s`（`DEFAULT_PING_PONG_COOLDOWN_MS`），发出 `swarm.monitor.alert`（`reason: 'ping-pong'`）并通知 Coordinator。
- **全员空闲停滞检测与清理**：默认每 `15s` 扫描一次；先唤醒存在未冷却待投递消息的等待/重启暂停成员（跳过手动停止或已杀成员），再对全员空闲、无有效待投递消息且无挂起审批超过安静窗（默认 `90s`）的活跃 `team` 蜂群发出 `stall` 告警并唤醒 Coordinator；连续停滞达 `maxStallNudges` 时触发 `stopped(limit)`。删除蜂群（`deleteSwarm`）时同步清理 monitor 内部状态 Map。

### 4.7 `shutdown`、`stop`/`kill`、保留工作树与完成回流（WP-C4 / C11 / C12）

- **优雅停机与重启安全恢复（`SwarmScheduler.shutdown()`）**：
  - 绝不将活跃或排队任务标为 `canceled`；先 fail-closed 取消挂起决策，再在单一有界超时（默认 `5_000ms`）内中止活跃运行；
  - 对**已确认退出**的运行，在 `SwarmStore.close()` 前将 `dispatched` 投递回退为 `pending`、将运行中成员置为 `stopped(stopReason = 'restart')`；**未确认退出的取消运行绝不回退为 `pending`**，防止重启后重复执行副作用；
  - Core 重启恢复后的首轮成员 prompt 自动前置核验提示：`Resumed after Core restart; previous turn may have partially executed — verify workspace state before repeating side effects.`。
- **手动停止 / 永久终止、删除与保留工作树治理**：
  - 取消成员或蜂群投递并递增 `generation`；若驱动取消未返回 `{ confirmed: true }`，成员标为 `blockedBy: ['unconfirmed-cancel']`，保留 `SlotLease` 且禁止成员复活或清理其 worktree，直至 `handle.done` settle、PID 退出或回收器（10s 巡检 / 60s 超时）强杀回收；
  - `killMember()` 永久终止成员并将 `'share'` 工作树标记为 `'retained'` 记入 `retained_worktrees` 表；`deleteSwarm()` 仅自动清理干净且无活跃/未确认持有者的工作树，脏/未合并工作树默认保留并返回在 `retainedWorktrees` 中；
  - 用户可通过 `GET /v1/workers/retained-worktrees` 查看并经 `POST /v1/workers/retained-worktrees/:id/cleanup`（复用 `inspectSafety()`，支持 `force`）按需清理。
- **主对话完成回流（At-Least-Once Completion Reflow）**：
  - 覆盖 **`completed`、`failed` 与 `stopped`（含 `stopReason: 'limit'`）** 全部终态；
  - 采用 **at-least-once** 语义：先执行幂等写入（以 `msg-swarm-<id>` 为天然幂等键），成功后再调用 `SwarmStore.markCompletionReflowed()`（重启时自动对未标记的终态蜂群补偿重发）；
  - `formatSwarmCompletionReflowText()` 生成结构化回流摘要（上限 `DEFAULT_REFLOW_MAX_BYTES = 8 KiB`，带不可信输出声明框架），由 `TinyBunnyCoreEngine.handleSwarmCompletionReflow()` 以 `kind: 'notice'` + `reportKind: 'swarm'`（**不以 `assistant/final` 冒充 Bunny**）路由写回发起蜂群的 `sourceConversationId`，按 `report` 类型归档至纯净历史并推送 `message.upsert` SSE。

---

## 5. HTTP API、Electron IPC 与桌面 UI 映射

### 5.1 Core HTTP 路由

- **Workers（8 路由，`packages/core/src/workers/routes.ts`）**：
  - `GET /v1/workers/profiles` / `PUT /v1/workers/profiles`
  - `GET /v1/workers/occupancy`
  - `GET /v1/workers/concurrency` / `PUT /v1/workers/concurrency`
  - `GET /v1/workers/adapters`（返回脱敏 `ExternalWorkerProbePublic[]`）
  - `GET /v1/workers/retained-worktrees`
  - `POST /v1/workers/retained-worktrees/:id/cleanup`
- **Swarms（14 路由，`packages/core/src/swarm/routes.ts`）**：
  - `GET /v1/swarms` / `POST /v1/swarms`
  - `GET /v1/swarms/:id` / `DELETE /v1/swarms/:id?force=true|false`
  - `GET /v1/swarms/:id/messages?since=&limit=` / `POST /v1/swarms/:id/messages`
  - `POST /v1/swarms/:id/stop` / `POST /v1/swarms/:id/finish`
  - `GET /v1/swarms/:id/decisions?pendingOnly=true|false` / `POST /v1/swarms/:id/decisions/:decisionId`
  - `POST /v1/swarms/:id/members`
  - `POST /v1/swarms/:id/members/:memberId/stop|kill|model`

### 5.2 Electron IPC 通道与校验（`packages/electron/src/`）

主窗口 `IPC_CHANNELS` 共 **170 个**通道（其中 43 个未挂载高级通道受 `TINY_BUNNY_ADVANCED_IPC=1` 门控）。Workers 与 Swarm 共暴露 **20 个**专用窄通道，全部经 `swarm-workers-validation.ts` 全量校验（白名单字段、路径段 `assertSafePathSegment`（含 `memberId`）、防作者伪造、`allow-once | deny` 强制校验、并发 `1..32` 边界与 `resolvedExecutable` 二次清洗）：

- **Workers（8 通道）**：`tiny-bunny:workers:list-profiles`、`update-profiles`、`get-occupancy`、`get-concurrency`、`update-concurrency`、`list-adapters`、`list-retained-worktrees`、`cleanup-retained-worktree`
- **Swarm（12 通道）**：`tiny-bunny:swarm:list`、`start`、`get`、`list-messages`、`post-message`、`stop`、`finish`、`member-stop`、`member-kill`、`delete`、`list-decisions`、`reply-decision`

### 5.3 SSE 事件流与前端组件映射

- **事件流**：`CoreEvent` 统一承载 `WorkerCoreEvent`（`worker.occupancy.changed`、`worker.task.state`）与 `SwarmCoreEvent`（`swarm.created` / `updated` / `deleted` / `member.updated` / `message.posted` / `decision.created` / `decision.resolved` / `monitor.alert`）。`worker.occupancy.changed` 与 `message.delta` 均走 `CoreEventLog.broadcastEphemeral()` 无游标实时推送；当发生 `409`/`410` 或 Core 重启时，Electron 通过 `tiny-bunny:events:resync-required` 通知 `shellStore` 自动重新拉取快照并续流。
- **前端组件与入口位置**：
  - `SwarmStrip`（`packages/renderer/src/components/SwarmStrip.tsx`）：窄栏顶部紧凑状态条，仅在存在活跃蜂群或待审批决策时显示，展示运行/排队/等待计数与待审批直达入口。
  - `SwarmDetailView`（`packages/renderer/src/features/swarm/SwarmDetailView.tsx`，挂在「任务」视图）：包含蜂群启动表单、成员名册（含停止、需二次确认的终止与技术细节折叠披露）、完成蜂群操作、单调 `#seq` 留言板与人工介入输入、以及独立审批队列（复用 `AgentConfirmationCard`）；**不再包含工作器配置 Tab**。
  - `WorkersConfigPanel` + `RetainedWorktreesSection`（`packages/renderer/src/components/WorkersConfigPanel.tsx`、`packages/renderer/src/features/settings/RetainedWorktreesSection.tsx`，**唯一挂在「设置 › 高级 › 同时运行与助手」**）：提供路由策略、内置 4 角色与自定义 Profile 管理、人话化的 8 维并发配额与实时桶占用/429 冷却展示、本机 5 个外部 CLI 适配器健康探测与保留工作树清理。
