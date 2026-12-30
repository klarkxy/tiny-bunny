# 统一 Workers、外部代理与轻量 Swarm v2 架构参考

本文档基于 `main` 已落地代码整理，作为 [Tiny Bunny 设计方案（SSOT）](tiny-bunny-design.md) 的专项工程参考，覆盖统一 Worker 引擎、外部代理适配器、8 维原子并发调度、轻量 Swarm v2 引擎以及 Electron IPC 与 M-S3 桌面 UI。

---

## 1. 总体拓扑与代码分布

```mermaid
flowchart TB
  subgraph Renderer["Renderer (M-S3 UI)"]
    STR["SwarmStrip (窄栏概览)"]
    SWP["SwarmPanel (名册 / 留言板 / 审批 / 启动)"]
    WKP["WorkersConfigPanel (Profile / 8维并发 / 适配器)"]
  end

  subgraph Electron["Electron Main Bridge"]
    VAL["swarm-workers-validation.ts (白名单/防穿越/脱敏)"]
    CM["CoreManager (15个 Workers & Swarm HTTP 代理)"]
  end

  subgraph Core["Tiny Core"]
    HTTP["HTTP/SSE (/v1/workers/*, /v1/swarms/*, /v1/events)"]
    subgraph Workers["WorkerService (packages/core/src/workers/)"]
      REG["WorkerProfileRegistry"]
      RTR["WorkerRouter"]
      SCH["WorkerConcurrencyScheduler (8-dim)"]
      WSM["WorkspaceManager (外部 Git Worktree)"]
      PRM["WindowsSafeProcessManager (shell:false)"]
      BDR["BuiltinPiWorkerDriver"]
      EDR["ExternalAgentWorkerDriver"]
      ADP["11 个外部适配器 (ACP / Codex / Claude / NDJSON)"]
    end
    subgraph Swarm["SwarmService (packages/core/src/swarm/)"]
      STS["SwarmStore (WAL SQLite: swarm.sqlite)"]
      BRD["Board & @mention Parser"]
      SSCH["SwarmScheduler"]
      INB["SwarmDecisionInbox (隔离审批)"]
      MON["SwarmMonitor (有向 Ping-Pong / Stall)"]
      U8["U8 hostToolContributor (swarm / swarm_board)"]
    end
  end

  Renderer -- "IPC_CHANNELS (15)" --> VAL --> CM -- "Bearer + Loopback" --> HTTP
  HTTP --> Workers
  HTTP --> Swarm
  Swarm --> Workers
  SSCH --> BDR
  SSCH --> EDR --> ADP --> PRM
  Swarm -. "Completion Reflow" .-> HTTP
```

| 模块 | 关键路径 | 职责 |
| --- | --- | --- |
| 共享契约 | `packages/shared-contract/src/{workers,swarm,workspace,events,bridge,settings}.ts` | `WorkerProfile`、`WorkerConcurrencyConfig`、`ExternalWorkerProbePublic`、`Swarm*`、`TaskState`（含 `'cancelling'`）、`CoreEvent` 与 `BunnyBridge` |
| Core 传输契约 | `packages/core-contract/src/{workers,swarm}.ts` | `CoreWorkersApi`（6 路由）与 `CoreSwarmApi`（13 路由） |
| 统一 Worker 引擎 | `packages/core/src/workers/` | `WorkerService`、`WorkerProfileRegistry`、`WorkerRouter`、`WorkerConcurrencyScheduler`、`WorkspaceManager`、`WindowsSafeProcessManager`、`BuiltinPiWorkerDriver`、`ExternalAgentWorkerDriver` |
| 外部代理适配器 | `packages/core/src/workers/adapters/` | `AcpWorkerAdapter`、`CodexAppServerAdapter`、`ClaudeBareAdapter`、`CliNdjsonAdapter`、`registry.ts`、`common.ts` |
| 轻量 Swarm v2 | `packages/core/src/swarm/` | `SwarmService`、`SwarmStore`、`SwarmScheduler`、`SwarmDecisionInbox`、`SwarmMonitor`、`board.ts`、`tools.ts`、`routes.ts` |
| Electron 窄桥 | `packages/electron/src/{channels,swarm-workers-validation,ipc-bridge,core-manager,preload}.ts` | 15 个专用 IPC 通道、输入边界校验与二次响应脱敏 |
| M-S3 界面 | `packages/renderer/src/components/{SwarmStrip,SwarmPanel,WorkersConfigPanel}.tsx` | 窄栏蜂群状态条、全功能蜂群观测/控制面板与工作器/并发配置面板 |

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
| 2. `backend` | `backend:<kind>` | `builtin: 4`、`external-acp: 2`、`external-native: 2`、`external-cli: 2` |
| 3. `adapter` | `adapter:<backendId>` | 外部适配器专用；`acp:*` 与 `native:*` 默认均为 `2` |
| 4. `provider` | `provider:<providerId>:<authMode>` | 支持精确键与 `*:<authMode>` 通配；默认 `*:local-cli-session: 2`、`*:api-key: 4`、`*:cloud-iam: 4` |
| 5. `model` | `model:<providerId>/<modelId>` | 自动规范化 `minimax_api -> minimax`，支持限定名或短模型名匹配 |
| 6. `profile` | `profile:<profileId>` | 注册表 `maxConcurrencyOverride` 优先于 `profileLimits[id]`（若同时存在请求覆写则取 `min(registeredOverride, requestOverride)`）；无注册表覆写时，若有请求覆写则取 `min(profileLimits[id], requestOverride)`（未配置 `profileLimits[id]` 时取 `requestOverride`），否则回退 `profileLimits[id] ?? globalMaxConcurrent` |
| 7. `external-pool` | `external-pool` | 外部适配器专用；`externalPoolMaxProcesses = 4`（范围 `1..32`），`externalPoolIdleTtlMs = 300_000`（范围 `5_000..3_600_000`） |
| 8. `workspace` | `workspace:<canonicalPath>` | 限额恒为 `1`；**仅对非隔离 Git Worktree 的可写任务生效**（只读任务与隔离 Git Worktree 跳过该写锁） |

关键调度机制：

- **单步原子 All-or-Nothing 预留**：`tryAcquireOrEnqueue()` 先校验全部必需桶的余量与冷却状态；全通则一次性占满并返回 `SlotLease`，任一桶受阻则**零占用入队**并返回 `{ queued: true, queuePosition, blockedBy, wait, cancel }`，从根源避免多桶锁死锁。
- **Work-Conserving 队列扫描 + 60s 老化防饥饿**：跳过被满桶或冷却桶阻塞的队首任务，优先放行其他可用桶中的就绪任务；优先级权重为 `low(0) / normal(1) / high(2) / urgent(3)`，每等待 `DEFAULT_AGING_INTERVAL_MS`（`60_000ms`）提升有效优先级。
- **单桶隔离 429 冷却**：`recordRateLimit(bucketKey, { retryAfterMs })` 对单个限流桶执行指数退避（基数 `1_000ms`、上限 `60_000ms`），其余桶继续正常放行；冷却到期自动触发 `drainQueue()`。
- **动态软排空（Soft-Drain）**：`updateConfig()` / `updateConfigAndProfileOverrides()` 调低上限时不强杀已签发租约，调高上限时立即唤醒队列。
- **三种 `WaitingSlotPolicy`**：
  - `'release-all'`（`BuiltinPiWorkerDriver` 默认）：等待人工审批时释放全部桶，恢复时原子重获；
  - `'release-llm-keep-process'`（所有外部适配器默认）：释放 LLM/配额桶（`global`、`backend`、`provider`、`model`、`profile`），保留进程与工作区桶（`external-pool`、`adapter`、`workspace`）；
  - `'hold-all'`：全程持有所有桶直至运行结束。
- **原生 Bunny 占用率镜像**：`TinyBunnyCoreEngine.syncNativeBunnyOccupancyMirror()` 通过 `setExternalOccupancy('native-bunny', ...)` 将原生运行/等待中的 Bunny 任务实时计入 `global` 桶，统一全局并发天花板。
- **退出后幂等释放**：`SlotLease.release()` 严格在驱动确认退出后调用，保证不泄漏、不提前释放。

### 2.4 `WorkspaceManager`（`workspace-manager.ts`）

- **外部隔离 Git Worktree**：默认根目录为 `<dataDir>/worktrees`（`resolveSafeWorktreeBaseRoot` 校验隔离目录、阻止逃逸到源仓库或 `~/.minimax` 等受保护目录），基础分支名为 `worker/<owner>/<label>`（目录或分支冲突时自动追加 6 位随机十六进制后缀 `worker/<owner>/<label>-<hex6>`，创建与清理统一受 `MANAGED_WORKTREE_BRANCH_PATTERN` 与记录元数据校验），单工作树元数据原子写入 `.worktree-meta/<sha256-24>.json`（防符号链接/NTFS junction 与路径穿越，并兼容读取遗留 `.worktrees-registry.json`）。
- **绝不静默降级**：对非 Git 目录或无提交仓库显式拒绝创建 `'share'` worktree，从不悄悄退回共享写入。
- **终止与清理严格解耦**：成员 `kill` 或蜂群终止时仅将 `workspaceLifecycle` 置为 `'retained'`；目录与分支清理独立由 `inspectSafety()` + `cleanupWorktree()` 执行——只要检测到脏文件、`unmergedCommits > 0`、检查失败或存在活跃/未确认取消的持有者，默认拒绝删除并安全保留，仅在显式 `force: true` 且持有者确认退出后才强制移除。

### 2.5 `WindowsSafeProcessManager`（`process-manager.ts`）

- **Windows 安全垫片解包（防 CVE-2024-27980）**：`resolveWindowsSafeCommand()` 调用 `unpackCmdShim()` / `unpackPs1Shim()` 静态解析 npm/pnpm 生成的 `.cmd`/`.bat`/`.ps1` 垫片，提取直接 `.exe` 或 Node.js 入口（保留 Node 前置参数与带空格引号参数，拒绝 `-e`/`--eval` 及不安全元字符），始终以 `shell: false, windowsHide: true` 启动。
- **无死锁 stderr 排空**：使用 `BoundedByteRingBuffer`（默认 `64 KiB`）持续消费 stderr，杜绝子进程写满 64KB 管道缓冲区卡死。
- **按 `ProcessOwnership` 分级取消**：
  - `'per-run'` / `'per-session'`：先执行协议优雅取消回调（`onGracefulCancel`），等待 `cancelGraceMs`（默认 `3_000ms`）后升级为整树终止（Windows `taskkill /PID <pid> /T /F`，POSIX 负进程组信号）并等待退出确认。
  - `'pooled-daemon'`：单轮 `cancel()` **仅发送协议级中断，严禁终止共享守护进程 PID**；仅在池空闲 TTL 回收或 Core 关闭时调用 `terminateTree()`。
- **PID 复用防护的孤儿恢复**：原子写入 `<dataDir>/workers/active-runs.json`（记录 `runId`、`pid`、`processStartTimeMs`、`processStartTimeSource`、`ownerPid`、`ownerInstanceId`、`ownership`、`startedAt`）。`recoverOrphanedRuns()` 仅在满足 `processStartTimeSource === 'os'`、实测 OS 进程启动时间落在容差内（Windows/Linux `50ms`，macOS `1_000ms`）、所属 Core 不再存活且非 `pooled-daemon` 时才清理，杜绝 OS PID 复用误杀无关进程。

---

## 3. 外部代理 Workers（`packages/core/src/workers/adapters/`）

### 3.1 本地 CLI 自动发现与脱敏边界

- **纯本地探测，无在线注册表依赖**：`probeExternalCommand()` 在本机 `PATH` / `PATHEXT` 上解析外部 CLI 并可选执行 `--version`（默认超时 `2_500ms`，完全离线、非计费），不访问任何在线 Agent Registry。
- **`AGY_BIN` 与 VS Code/IDE 垫片防护**：`acp:agy` 和 `cli-ndjson:agy` 支持通过 `AGY_BIN` 覆盖默认命令；`detectAgyIdeShimCandidate()` / `isAgyIdeShimFile()` 在探测与启动前识别并拦截含 `ELECTRON_RUN_AS_NODE` + `cli.js` 的 IDE 启动垫片，避免误启桌面壳。
- **宿主路径零泄露**：Core 内部 `ExternalWorkerProbe` 包含 `resolvedExecutable`，但对外仅允许暴露 `ExternalWorkerProbePublic`（经 `toPublicExternalWorkerProbe()` 剥离 `resolvedExecutable` 并通过 `sanitizePublicProbeReason()` 清洗含本地路径的错误信息；Electron 主进程再次通过 `sanitizePublicExternalWorkerProbe()` 二次校验）。

### 3.2 默认注册的 11 个外部适配器（`adapters/registry.ts`）

| 分类 | `ExternalBackendId` | 默认命令 / 参数 | 归属模型与等待策略 | 关键说明 |
| --- | --- | --- | --- | --- |
| **Phase 1 统一 ACP**（`AcpWorkerAdapter`，`@agentclientprotocol/sdk`） | `acp:agy` | `agy acp --process-per-session` | `per-session` / `release-llm-keep-process` | 支持 `AGY_BIN`，强制拦截 IDE 启动垫片 |
| | `acp:gemini` | `gemini --acp` | `per-session` / `release-llm-keep-process` | 支持 `-m` 启动模型旗标，抵御 `-32601` 碎片化 |
| | `acp:opencode` | `opencode acp` | `per-session` / `release-llm-keep-process` | 注入 `OPENCODE_CLIENT=acp` 与 `OPENCODE_ENABLE_QUESTION_TOOL=false` 防交互挂起 |
| | `acp:claude` | `claude-agent-acp --bare` | `per-session` / `release-llm-keep-process` | 强制 `--bare` + BYOK/IAM 合规校验；`host-interactive` 下显式切回 `default` 模式 |
| | `acp:codex` | `codex-acp` | `per-session` / `release-llm-keep-process` | 默认附带 `shell_environment_policy.inherit=all` 与显式 `sandbox_mode` |
| **Phase 2 原生高保真** | `native:codex-app-server`（`CodexAppServerAdapter`） | `codex app-server` | `pooled-daemon` / `release-llm-keep-process` | `ExternalProcessPool` 复用常驻守护进程，支持 `thread/start\|resume`、`turn/start\|steer\|interrupt`；单轮取消不杀守护进程 PID；审批严格按 `turnId`/`threadId` 精确路由 |
| | `native:claude-sdk`（`ClaudeBareAdapter`） | `claude -p --bare --input-format stream-json --output-format stream-json --verbose` | `per-run` / `release-llm-keep-process` | **严格合规红线**：硬拒绝 `authMode: 'local-cli-session'`（403），清除所有消费级 OAuth 环境变量，强制 BYOK `ANTHROPIC_API_KEY` 或云 IAM（Bedrock/Vertex/Foundry）；内置 Core 回合熔断器（默认 `25` 回合）与 `--max-budget-usd` |
| **Phase 2/3 无状态降级**（`CliNdjsonAdapter`） | `cli-ndjson:agy` / `codex` / `claude` / `gemini` | 单次 `--output-format stream-json` / `codex exec --json` | `per-run` / `release-llm-keep-process` | 写入 prompt 后立即关闭 stdin 防 Windows EOF 死锁；`cli-ndjson:claude` 同样强制 `--bare` + BYOK/IAM；`cli-ndjson:agy` 拒绝只读模式并提示改用 `acp:agy` |

### 3.3 `AcpWorkerAdapter` 生产加固要点

从成熟 ADE 实践沉淀并落地于 `acp-adapter.ts` / `common.ts`：

1. **stdout 协议净化**：`createJsonRpcStdioBridge()` 在进入 `ndJsonStream` 前过滤非 JSON-RPC 噪音行（单行上限 `16 MiB`），诊断日志写入有界环缓冲。
2. **子进程环境卫生**：剥离宿主继承的 `NODE_OPTIONS`、`npm_lifecycle_event`、`ELECTRON_RUN_AS_NODE` 并设置 `NPM_CONFIG_LOGLEVEL=error`。
3. **握手超时分层与退出竞速**：`initialize` 诚实声明 `clientCapabilities`（`fs: { readTextFile: false, writeTextFile: false }`, `terminal: false`, `plan: {}`），与子进程退出竞速，区分常规热启动（`30s`）与冷 `npx` 启动（`120s`）。
4. **会话加载重放抑制**：`session/load` 期间通过 `isReplayingHistory` 屏蔽历史消息/工具回放事件，避免重复落盘，同时保留配置与用量更新。
5. **配置协商与向下兼容**：优先使用 `session/set_config_option`（配单调 `configWriteRevision` 防乱序覆盖），遇 `-32601`/`-32602` 自动降级到 legacy `session/set_model` / `session/set_mode`（在 SDK Zod 解析前预捕获原始 `models`/`modes` 字段）；透传的 `mcpServers` 按 `agentCapabilities.mcpCapabilities` 过滤。
6. **反向审批 Fail-Closed**：`session/request_permission` 默认 `5 min` 超时自动取消；只读模式下直接拒绝变更类工具；仅匹配 `allow_once`（若代理只提供 `allow_always` 则 fail-closed 拒绝）。

### 3.4 `ExternalAgentWorkerDriver`（`drivers/external-adapter-driver.ts`）

将全部外部适配器统一封装为与 `BuiltinPiWorkerDriver` 同构的 `WorkerDriver`：
- **流式节流与脱敏**：`ToolOutputThrottler` 按 `50ms` 节流（`8 KiB`/事件、`64 KiB`/工具），并在合并缓冲后统一执行 `redactWorkerText()`，捕获跨分片泄露的密钥或宿主路径。
- **隔离工作树回退 Diff 合成**：当外部代理未主动发送 `diff.updated` 时，按需执行 `synthesizeFallbackWorktreeDiff()`（限 `50` 文件、`32 KiB`/文件、`256 KiB` 总量，跳过二进制文件与超限大文件）。
- **并发槽位协同**：在权限审批等待期自动衔接 `SlotLease.suspendForWaiting()` / `resumeFromWaiting()`，并按驱动退出确认后释放租约。

---

## 4. 轻量 Swarm v2 引擎（`packages/core/src/swarm/`）

### 4.1 双模式编排（`SwarmMode`）

- **`direct-worker`（单跳直连模式）**：不创建隐藏 Coordinator，直接派发 1 个异构/外部 Worker 执行目标，零协调往返开销；完成后自动终态收口并触发主对话回流。
- **`team`（独立协同团队模式）**：创建隐藏 `coordinator` 成员与持久化留言板；Coordinator 按需调用 `swarm(action="add")` 派生执行者/校验者/只读成员（支持 `tasks` 分片或 `n` 同构副本生成 `<name>-1..k`），平行写入成员使用 `workspace: "share"` 分配独立外部 Git Worktree。

### 4.2 持久化留言板与 `@mention` 路由（`store.ts` / `board.ts`）

- **WAL SQLite 存储（`<dataDir>/swarm.sqlite`）**：包含 `swarms`、`members`（5 态 `pending | working | waiting | stopped | killed`、`stop_reason`、`generation` 代际号）、`messages`（每蜂群单调 `seq`）、`deliveries`（`pending | dispatched | delivered | canceled`）、`swarm_decisions` 与 `member_session_tombstones` 6 张表。
- **反伪造身份绑定**：所有留言作者由 Core 从已认证会话/用户身份填充，拒绝输入携带 `author`、`authorMemberId`、`authorName`、`fromMemberId`、`asMember`、`spoofMemberId`（`IDENTITY_SPOOF_REJECTED`）。
- **精准 `@mention` 解析**：`stripCodeBlocksAndInlineCode()` 剥离围栏代码块与行内反引号，避免误触发代码中的装饰器、邮箱或 scoped 包名；仅 `coordinator`、用户与系统允许广播 `@all`（叶子成员发 `@all` 返回 `403 BROADCAST_FORBIDDEN`）；`@all` 与分片组广播跳过手动停止的成员，而显式直呼 `@member` 可定向唤醒非 `killed` 成员。

### 4.3 U8 `hostToolContributor` 工具作用域（`tools.ts`）

通过上游补丁 `0008-u8-host-tool-contribution.patch` 按运行时会话身份动态贡献 `ptcDirectOnly: true` 原生工具：

| 调用方会话 | 注入的工具 | 权限与防越权保障 |
| --- | --- | --- |
| Bunny 主线（`bunny` / `mavis` / `main`） | `swarm` | 绑定 `bunny-main` 作用域；支持全部 11 个动作（`profiles`、`start`、`status`、`add`、`post`、`read`、`model`、`stop`、`kill`、`title`、`finish`） |
| 活跃 `team` 的 `coordinator` | `swarm` | 严格绑定 `{ kind: 'member', swarmId, memberId, role: 'coordinator' }`，自动限定于所属蜂群 |
| 活跃 `team` 的叶子成员（`worker` / `verifier` / `readonly`） | 仅 `swarm_board` | 仅限 `read` / `post`，**严禁递归派生子蜂群或操作他人生命周期** |
| `direct-worker` 成员、已 `killed` / 已删除墓碑会话、非 Swarm 子代理 | `[]`（无工具） | `member_session_tombstones` 确保存活的僵尸成员会话绝不回退获得顶层 Bunny 权限 |

### 4.4 独立持久化 `SwarmDecisionInbox`（`decision-inbox.ts`）

- 持久化于 `swarm_decisions`，完全独立于 Bunny 主线单消息队列与主线卡片流，避免阻塞主对话；每条记录携带 `swarmMeta: { swarmId, memberId, memberName }`。
- **严格单次授权**：仅接受 `'allow-once' | 'deny'`（永不静默 `allowAlways`），基于 SQLite `WHERE state = 'pending'` 保证原子单次裁决幂等（重复回复返回 `409 DECISION_ALREADY_RESOLVED`）。
- **Fail-Closed 与槽位协同**：`access: 'read'` 下变更类工具立即拒绝不弹卡；超时（默认 `5 min`）、成员停止/终止、蜂群停止或停机自动转 `deny`；等待审批期间按 `waitingSlotPolicy` 释放并发桶，同租约并发审批经 `resumeLeaseCoalesced()` 合并重获，仅当所有挂起审批清零后恢复槽位。

### 4.5 有向监控器 `SwarmMonitor`（`monitor.ts`）

- **有向 Ping-Pong 检测**：追踪时间窗（默认 `60s`）内无 `[done]` 进展的严格交替有向边（`A -> B, B -> A, ...`，默认阈值 `6` 跳），排除 `@all` 广播与非交替边以杜绝无向误报。命中后对该对成员自动唤醒冷却 `30s`，发出 `swarm.monitor.alert`（`reason: 'ping-pong'`）并通知 Coordinator（若 Coordinator 自身在冷却对内则只留档不反复唤醒）。
- **全员空闲停滞检测**：默认每 `15s` 扫描一次；先唤醒存在未冷却待投递消息的等待/重启暂停成员（跳过手动停止或已杀成员），再对全员空闲、无有效待投递消息（**显式忽略手动停止或已杀成员的陈旧投递**）且无挂起审批超过安静窗（默认 `90s`）的活跃 `team` 蜂群发出 `stall` 告警并唤醒 Coordinator。

### 4.6 `shutdown` 与 `stop` / `kill` 不变式及完成回流

- **优雅停机（`SwarmScheduler.shutdown()`）**：
  - 绝不将活跃或排队任务标为 `canceled`；先 fail-closed 取消挂起决策，再在单一有界超时（默认 `5_000ms`）内中止所有活跃及未确认运行，并在 `SwarmStore.close()` 之前把所有 `dispatched` 投递回退为 `pending`、将运行中成员置为 `stopped(stopReason = 'restart')`，重启后由 `recoverAfterRestart()` 与 `SwarmMonitor` 无损续跑。
- **手动停止 / 永久终止（`stop` / `kill`）与删除（`deleteSwarm`）**：
  - 取消成员或蜂群投递并递增 `generation`；若驱动取消未返回 `{ confirmed: true }`，该运行留在 `unconfirmedRuns` 中**保留 `SlotLease` 且禁止成员复活或清理其 worktree**，直到后续重试确认退出。
  - `killMember()` 永久终止成员并将 `'share'` 工作树标记为 `'retained'`（不直接删目录）；`deleteSwarm()` 仅自动清理干净且无活跃/未确认持有者的工作树，脏/未合并工作树默认保留并返回在 `retainedWorktrees` 中（除非传 `force: true` 且已确认退出）。
- **主对话完成回流（Completion Reflow）**：
  - 蜂群进入 `completed` 或 `failed` 终态后，通过 `SwarmStore.claimCompletionReflow()` 原子置位 `reflowed_at` 保证严格幂等（重启时自动补发未回流的终态蜂群）。
  - `formatSwarmCompletionReflowText()` 生成结构化回流摘要（含最终结论、成员模型/状态及工作树分支、lifecycle、dirty、未合并提交数与 `git diff --stat`），由 `TinyBunnyCoreEngine.handleSwarmCompletionReflow()` 写入 Bunny 主对话（`msg-swarm-<id>`）、以 `report` 类型归档至纯净历史并推送 `message.upsert` SSE。

---

## 5. HTTP API、Electron IPC 与 M-S3 UI 映射

### 5.1 Core HTTP 路由

- **Workers（`packages/core/src/workers/routes.ts`）**：
  - `GET /v1/workers/profiles` / `PUT /v1/workers/profiles`
  - `GET /v1/workers/occupancy`
  - `GET /v1/workers/concurrency` / `PUT /v1/workers/concurrency`
  - `GET /v1/workers/adapters`（返回脱敏 `ExternalWorkerProbePublic[]`）
- **Swarms（`packages/core/src/swarm/routes.ts`）**：
  - `GET /v1/swarms` / `POST /v1/swarms`
  - `GET /v1/swarms/:id` / `DELETE /v1/swarms/:id?force=true|false`
  - `GET /v1/swarms/:id/messages?since=&limit=` / `POST /v1/swarms/:id/messages`
  - `POST /v1/swarms/:id/stop`
  - `GET /v1/swarms/:id/decisions?pendingOnly=true|false` / `POST /v1/swarms/:id/decisions/:decisionId`
  - `POST /v1/swarms/:id/members`
  - `POST /v1/swarms/:id/members/:memberId/stop|kill|model`

### 5.2 Electron IPC 通道与校验（`packages/electron/src/`）

`channels.ts` 为 Renderer 暴露 15 个窄通道，经 `swarm-workers-validation.ts` 全量校验（白名单字段、路径段 `assertSafePathSegment`、防作者伪造、`allow-once | deny` 强制校验、并发 `1..32` 边界与 `resolvedExecutable` 二次清洗）：

- **Workers（6 通道）**：`tiny-bunny:workers:list-profiles`、`update-profiles`、`get-occupancy`、`get-concurrency`、`update-concurrency`、`list-adapters`
- **Swarm（9 通道）**：`tiny-bunny:swarm:list`、`start`、`get`、`list-messages`、`post-message`、`stop`、`delete`、`list-decisions`、`reply-decision`

### 5.3 SSE 事件流与 M-S3 前端组件

- **事件流**：`CoreEvent` 统一承载 `WorkerCoreEvent`（`worker.occupancy.changed`、`worker.task.state`）与 `SwarmCoreEvent`（`swarm.created` / `updated` / `deleted` / `member.updated` / `message.posted` / `decision.created` / `decision.resolved` / `monitor.alert`）。`worker.occupancy.changed` 走 `CoreEventLog.broadcastEphemeral()` 瞬态推送并在 SSE 建连时下发初始快照，不污染 `events.jsonl` 与游标窗口。
- **M-S3 界面组件**：
  - `SwarmStrip`：窄栏顶部紧凑状态条，仅在存在活跃蜂群或待审批决策时显示，展示运行/排队/等待计数与待审批入口。
  - `SwarmPanel`：蜂群选择与基于启用 Profile 的启动表单、4 个标签页（成员名册 / 单调 `#seq` 留言板与人工介入输入 / 独立审批队列复用 `AgentConfirmationCard` / 内嵌工作器配置），所有异步请求均带单调 `requestSeq` 防竞态。
  - `WorkersConfigPanel`：路由策略切换、内置 4 角色与自定义 Profile 管理、8 维并发配额与实时桶占用/429 冷却展示、本机外部 CLI 适配器健康探测。
