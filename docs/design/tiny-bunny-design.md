# Tiny Bunny 产品与架构

[文档目录](../README.md) · [桌面操作](../guide.md) · [Workers 与 Swarm v2 实现](swarm-v2-and-workers.md)

## 1. 设计目标

Tiny Bunny 在 MiniMax Code 的 Bunny 协调器上提供桌面界面。用户可以一直在同一条主对话里交代任务，后台仍可以有多条执行会话或受控蜂群。小程序有自己的对话，方便用户反复调整细节，最后决定把哪些内容带回主线。

本文档为 Tiny Bunny 产品目标、架构边界与实验假设的单一权威来源（SSOT）。阶段实测结果与未测项分别见 [M5 总结](../reports/m5-experiment-summary.md) 与 [W6 验收快照](../reports/w6-release-verification.md)（历史报告中的假设分组若与本文存在差异，一律以本文为准）。

| 编号 | 要验证的假设 | 判据 |
| --- | --- | --- |
| H1 | “隐藏会话列表 + 窄竖条单主线 + 逐轮自动纯净归档（支持手动两步确认翻篇；上下文满窗自动换段为后续目标）”在真实日常中成立 | 连续使用 2 周，是否仍需人工管理会话列表；交付物能否靠“抽屉”和纯净历史检索找回 |
| H2 | 把多代理编排交给底座（Bunny Coordinator）是否可控、不膨胀 | 任务派发成功率、回报质量、主线上下文稳定性 |
| H3 | 按角色配置模型、按任务选择 MCP 服务，能否在保持成功率的同时减少 token 消耗 | 基准任务集的 token、缓存命中与成功率对比 |
| H4 | “MiniApp（网页 + MCP）”作为统一扩展面可行，且协议闭环 21/21（业务功能以兼容矩阵为准） | 官方 21 个插件兼容矩阵通过率与离线/在线功能边界核对 |
| H5 | Core 常驻 + Shell 可关闭、本地 HTTP/SSE 通信的进程模型 | 关窗后任务继续、重开后无损续流，游标过期或 Core 重启后自动快照重同步 |
| H6 | 异构外部代理与轻量蜂群（Swarm v2）编排在单主线桌面工作流下的可控性与实用价值 | 受控路由、8 维并发与隔离工作树下的任务完成率；只读 fail-closed、上限护栏与完成回流在真实多步任务中零污染主线、无失控循环或失控计费 |

### 非目标（不做清单）

- **不在主视图暴露常驻会话列表或运维控制台**：主对话保持窄竖条单主线；蜂群详情归属「任务」视图（作为蜂群任务详情，不设重复工作器 Tab）；工作器、并发配额、外部 CLI 适配器与保留工作树管理仅位于「设置 › 高级 › 同时运行与助手」，不进入主视图。
- **不做递归子蜂群与无上限蜂群**：`team` 模式下叶子成员绝不获得 `swarm` 工具（仅内置叶子成员拥有受限 `swarm_board`，外部成员无板级工具）；每个蜂群强制受 `maxTurns` / `maxMembers` / `maxStallNudges` / `maxBodyChars` 上限约束；`team` 协调者（Coordinator）必须为内置 `builtin` 角色，不允许由外部代理担任。
- **不向桌面 ADE 反向引入个人智能体长期认知层**：不构建复杂 Reflex 引擎、主动超时牵挂、深度做梦/印象系统或完整分支治理。

---

## 2. 对话和任务

### 2.1 主对话与小程序

默认窄窗展示 Bunny 主对话，用户不需要管理后台会话列表。首次启动且尚无可用模型来源时，主对话流内展示首次启动引导卡（`FirstLaunchCard`），引导登录 MiniMax 或接入 API 密钥/自定义来源。Bunny 派发后台任务后，对话流内呈现派活便签卡（`DispatchNoteCard`），直观显示任务状态与交付物入口。

右侧展开视图由单一路由状态驱动，同一时间仅呈现一个区域：
- **任务**：聚合普通后台任务与蜂群任务列表，点击进入只读任务详情或蜂群详情（成员 / 留言板 / 待审批，无工作器配置 Tab）；「告诉 Bunny」将补充要求预填进主输入框，由用户确认后跟进。
- **抽屉**：以 2 列交付物网格（`DeliverablesView`）收纳产物，并内置纯净历史检索视图（`HistorySearchView`）。
- **小程序**：左侧为该应用的专属细节助手，右侧由独立 Electron `WebContentsView` 承载应用页面。对话与草稿按应用隔离，切换文件不会自动换段；「交给 Bunny」仅预填来源提示，需用户补充并确认发送。
- **设置**：采用 5 节左侧分节导航，底层工作器与并发配置收口在「设置 › 高级 › 同时运行与助手」。

对话记录默认**逐轮自动归档**至纯净历史；「翻篇」换段仅由用户手动触发并经两步确认（prepare / confirm）执行，上下文满窗自动换段属于后续目标。

### 2.2 角色与模型

| 角色 | 职责 | 插件/MCP 策略 | 模型设置 |
| --- | --- | --- | --- |
| **Bunny** | 理解请求、分派任务、汇总结果 | 上游 Coordinator 工具集（不含业务插件） | 独立配置（主模型） |
| **Planner** | 按需进行只读调研和规划 | 只读工具，0 插件 MCP | 独立配置（可配强推理模型） |
| **Worker** | 执行任务，默认使用 `worker-lite` | 派发时通过 `mcpServers` 指定可用服务 | 独立配置（执行模型） |
| **MiniApp 细节 Agent** | 协助用户操作当前应用 | `worker-lite` + 仅该 App 自己的 MCP（UI 可调，换段生效） | **默认继承 Worker 模型**，支持单独覆写 |

> **统一 Worker 演进**：上述四级静态角色模型现由 `WorkerProfileRegistry` 自动投影为 4 个内置默认 Profile（`builtin:bunny`、`builtin:planner`、`builtin:worker`、`builtin:detail`），与用户自定义的内置/外部代理 Profile 共存并受 `WorkerRouter`（默认 `profiles-only`）与 8 维并发调度器统一约束；详见 [swarm-v2-and-workers.md](swarm-v2-and-workers.md)。

### 2.3 自动纯净 History 归档与 `#43` 三层存储边界

- **触发时机**：支持**逐轮自动归档**（正常结束、后台回报、异常/中止简短终态、崩溃补写，不依赖手动「翻篇」）；换段当前仅支持用户手动触发两步确认（`prepare` → `confirm`）的「翻篇」流程，上下文满窗自动换段属于后续目标（尚未实现）。
- **归档内容**：仅白名单保留用户原话、Bunny/细节 Agent 最终答复、后台汇报、简短终态结论、交付物引用与来源/轮次/项目坐标。对**助手输出**严格剔除 `<think>` / `<tool_call>` / `<tool_result>` / `<task-report>` / `<system-reminder>`、原始工具入参出参、MCP 往返、流式分片与未发送草稿；**用户原话**按字面完整保留（用户在提问中直接讨论上述标签或贴入代码示例时照常归档）。
- **删除语义（从纯净历史中隐藏）**：纯净历史支持按条隐藏（HTTP `DELETE /v1/history/entries/:id`、IPC `tiny-bunny:history:delete-entry`）。UI 按钮与确认对话框统一称为**「从纯净历史中隐藏」**，并明确告知用户：该操作仅从纯净历史索引中移除该条目，**原始运行记录仍完整保留在本地运行时数据（`<dataDir>/v2/`）中**。
- **三层存储留存边界（`#43`）与 Swarm 独立库**：
  1. **上游原生运行时层（`<dataDir>/v2/`）**：权威执行记录，保留完整工具配对与检查点，Tiny Bunny 永不物理删除或改写上游表。
  2. **SSE 重播缓存层（`<dataDir>/events.jsonl`）**：有界滑动窗口（默认 2,000 条、2 倍水位压缩）。游标采用带实例纪元的格式 `ev-<epoch>-<seq>`，每次 Core 启动生成新纪元并在磁盘最大 seq 之上叠加 `STARTUP_SEQ_MARGIN = 1_000`；异步批量落盘延迟约 `10ms`（崩溃时最多丢失约 `10ms` 在途事件，由启动纪元轮换触发客户端重同步兜底）；内存待写队列 `pendingLines` 设上限 `10_000` 行，超限时丢弃缓冲、调度压缩并轮换纪元以返回 `409`。旧格式游标/纪元不匹配/超前游标返回 `409`，滑出保留窗口返回 `410`；Electron 主进程检测到 `409`/`410` 或 Core 实例变化（`pid:port:ownerToken`）时经 `tiny-bunny:events:resync-required` 通知 Renderer，由 `shellStore` 自动重新拉取 `/v1/snapshot` 并按新游标重连。高频瞬态事件（`message.delta` 与 `worker.occupancy.changed`）经 `CoreEventLog.broadcastEphemeral()` 无游标实时推送，**不推进单调游标、不写入 `events.jsonl`、不挤占持久事件重放窗口**。
  3. **用户纯净历史层（`<dataDir>/history/pure-history.jsonl`）**：持久化纯净归档，支持中英文分词、多维过滤查询（`/v1/history/query`）、上下文定位（`/v1/history/entries/:id/context`）与单条隐藏（`DELETE /v1/history/entries/:id`）；Swarm v2 完成/失败/停止回流摘要同样按 `report` 类型归档入库。
  4. **Swarm v2 状态库（`<dataDir>/swarm.sqlite`，WAL 模式）**：独立持久化 `swarms`、`members`、`messages`、`deliveries`、`swarm_decisions`、`member_session_tombstones` 与 `retained_worktrees` 7 张表。
- **使用方式**：前台无常驻会话列表，用户按需在「抽屉」内的历史检索视图中搜索并定位上下文。

### 2.4 目录和工作区

应用数据目录、用户授权访问的文件夹和工作器实际写入的路径各有用途。数据目录保存配置、发现文件（`ipc.json`）和运行记录；文件夹授权允许访问选定目录；托管 Git 工作树默认创建在数据目录之外的同级目录 `<parent>/<basename>-worktrees`（或通过 `workers.worktreeRoot` 在启动期显式指定），与 `ipc.json` 隔离。隔离方式取决于成员配置，详见[工作区选择](../swarm.md#修改文件前先确认工作区)。

### 2.5 审批与设置

主对话显示权限请求和问卷，后台任务详情提供返回主对话处理的入口。蜂群审批由独立的 `SwarmDecisionInbox` 管理，只接受单次允许（`allow-once`）或拒绝（`deny`）。

设置页采用 5 节左侧分节导航：
- **账号与模型**：集中管理 MiniMax 登录/密钥、自定义 Provider、默认模型与四级角色模型（含 Planner）。
- **小程序与插件**：统一承载已安装小程序/插件、发现与 MCP 子标签页，共享同一份扩展状态。
- **文件夹**：管理本地文件夹授权与读写边界。
- **外观与数据**：管理暖白/夜梅/跟随系统主题、托盘常驻与用量统计。
- **高级**：含「权限与沙箱」、「同时运行与助手」（唯一挂载 `WorkersConfigPanel` 与 `RetainedWorktreesSection`）、「技能」三个子标签页。

### 2.6 桌面 UI 技术栈与架构（UI Phase 0–2 & WP-UI-1..4）

- **状态层、路由与重同步（WP-UI-1）**：
  - 基于 `useSyncExternalStore` 的轻量化分领域外部 Store（`packages/renderer/src/stores/`：`shellStore`、`conversationStore`、`navigationStore`、`historyStore`、`swarmStore`、`extensionsStore`、`workersStore`、`accountStore`），配合 `BridgeContext` 与 `useLatestRequest` 消除深层 props 透传与手写 `*Seq` 竞态计数器。
  - `shellStore` 统一维护单一事件 reducer，并监听 Electron 推送的 `tiny-bunny:events:resync-required` 信号，自动拉取权威 `/v1/snapshot` 并按最新游标重连 SSE。
  - 导航收敛为可辨识联合类型 `Route`（`chat | tasks | drawer | miniapp | settings`，另配 `overlay: 'palette' | null`），由单一 `deriveLayoutMode()` 推导窄栏 / 展开 / 施工双栏窗口布局。
- **信息架构、视觉系统与文案（WP-UI-2 / WP-UI-3 / WP-UI-4）**：
  - 采用 Tailwind CSS v4（`@import "tailwindcss"`、`@theme inline`、`@layer base`）与暖白（`#faf7f4`）/ 夜梅（`#161317`）`light-dark()` 语义 Token，统一 4px 间距网格、圆角与字号档位，rose 强调色仅用于主操作与待决策状态。
  - 统一基于 `radix-ui` 的 `shadcn/ui` 组件集（`Button`、`Select`、`Collapsible`、`AlertDialog`、`Dialog`、`Popover`、`DropdownMenu`、`Tabs`、`Tooltip`、`ScrollArea`、`Switch`、`Command` 等），经 `PortalContainerProvider` 挂载至左侧聊天栏容器以防被右侧原生 `WebContentsView` 遮挡；代码卫生由 Biome 与 `scripts/check-renderer-ui-hygiene.mjs` 双重门禁保障（在 `packages/renderer/src/features/` 下禁止裸 `<button>` / `<select>` / `<details>`、内联 `style={{}}` 与硬编码像素 `rounded-[Npx]` / `text-[Npx]`）。
  - 核心业务视图与交互：首次启动引导卡 `FirstLaunchCard`、对话流派活便签卡 `DispatchNoteCard`、2 列交付物网格 + 纯净历史隐藏视图 `DrawerScreen`、5 分节 `SettingsScreen`、人话文案词表（`packages/renderer/src/lib/copy.ts`）与 `TechnicalDetails` 折叠披露（默认收起 `swarmId` / `memberId` / `profileId` / `blockedBy` / `backendKind` 与完整 worktree 路径，路径仅展示相对路径或分支名并提供复制按钮）、以及 OS 感知快捷键提示（Windows/Linux 显示 `Ctrl+K`，macOS 显示 `⌘K`）。
- **纯 JS 离线流式渲染、Agent 块与命令面板**：
  - `MarkdownReply` 基于 `Streamdown` + `@streamdown/cjk` + 离线 `shiki/core`（`createJavaScriptRegexEngine`，零 WASM、零 CDN、零 `unsafe-eval`）；`useChatStickToBottom`、`ToasterHost`（`Sonner` 锚定聊天栏 `bottom-left`）、`MotionRoot`（`<LazyMotion strict>` + `reducedMotion="user"`）、`AnimatedNumber`（`@number-flow/react`）。
  - 6 个 Agent 业务块（`AgentReasoning`、`AgentToolCard`、`AgentPlanCard`、`AgentConfirmationCard`、`AgentQueueBar`、`TextShimmer`）、无障碍二次确认对话框 `ConfirmAlertDialog`，以及基于 `cmdk` 的全局命令面板 `CommandPalette`（`Ctrl+K` / `⌘K`，聚合斜杠命令、视图导航、主题切换、上下文压缩、翻篇、目录授权、附件与停止操作及小程序快速打开）。
- **蜂群与工作器观测面（入口边界）**：
  - `SwarmStrip`：仅在存在活跃蜂群或待审批成员决策时显示在聊天顶栏下方。
  - `SwarmDetailView`：位于「任务」视图下的蜂群详情页（含启动表单、成员名册及停止/终止操作、完成蜂群操作、单调 `#seq` 留言板与独立 `SwarmDecisionInbox` 审批队列，**不再包含工作器配置 Tab**）。
  - `WorkersConfigPanel`（含 `RetainedWorktreesSection`）：**仅挂载在「设置 › 高级 › 同时运行与助手」**，提供 Profile、路由策略、8 维并发配额、本地外部 CLI 适配器健康观测与保留工作树清理。
- **高级 IPC 暴露面收窄（WP-E3）**：Renderer 未挂载的 **43 个**高级通道（`ADVANCED_IPC_CHANNELS`：未挂载的 `cli-chat` 会话分叉/回滚/目标管理等 16 通道，以及已移除 `CliBridgesPanel.tsx` 背后的 cron/hooks/turn-diff/memory 27 通道）默认不注册 `ipcMain.handle`，仅在显式设置 `TINY_BUNNY_ADVANCED_IPC=1` 时启用。

---

## 3. 总体架构与硬工程约束

```mermaid
flowchart LR
  subgraph Shell["Electron Shell（可关闭，持有 owner token）"]
    UI["Renderer: 窄竖条 Bunny / 任务(含蜂群详情) / 抽屉 / 小程序施工态 / 5 节设置"]
    IPC["Electron Main Process IPC Proxy (+ swarm-workers-validation & ADVANCED_IPC 门控)"]
    MV["MiniApp WebContentsView（每插件独立 persist:miniapp-<id> 分区）"]
    PL["miniapp preload: window.mcode.miniapp"]
    UI <-- IPC --> IPC
    MV --- PL
    PL <-- IPC --> IPC
  end
  subgraph Core["Tiny Core（Node sidecar，常驻，ELECTRON_RUN_AS_NODE=1）"]
    API["HTTP + SSE API（含 MiniApp Agent Gateway 与 ephemeral 流）"]
    HOST["Runtime Host: createLocalRuntimeHostV2 → CliService (+ U8 hostToolContributor)"]
    BUN["Bunny 主线 + Spaces + Planner/Worker + 纯净归档"]
    WK["WorkerService: ProfileRegistry / Router / 8-Dim Scheduler / WorkspaceManager / ProcessManager"]
    SW["SwarmService: Direct-Worker & Team / Board / DecisionInbox / Monitor"]
    SUP["MiniApp Supervisor（上游）"]
    API --> HOST
    API --> WK
    API --> SW
    HOST --> BUN
    HOST --> SUP
    SW --> WK
    SW -. "U8 hostToolContributor (swarm / swarm_board)" .-> HOST
  end
  subgraph Storage["本地持久化（dataDir 与隔离 worktrees）"]
    IPCJSON["<dataDir>/ipc.json（port + ownerToken）"]
    EVLOG["<dataDir>/events.jsonl（ev-<epoch>-<seq>）"]
    HIST["<dataDir>/history/pure-history.jsonl"]
    SWDB["<dataDir>/swarm.sqlite（WAL, 7 表）"]
    WKTREE["<parent>/<dataDirName>-worktrees（独立于 dataDir）"]
  end
  APP["MiniApp Node 进程 127.0.0.1:port"]
  EXT["本地外部 CLI 代理（5 个适配器：ACP / Codex App Server / Claude --bare）"]
  IPC -- "HTTP/SSE (Bearer ownerToken)" --> API
  API --- IPCJSON
  API --- EVLOG
  BUN --- HIST
  SW --- SWDB
  WK --- WKTREE
  SUP -- spawn + IPC --> APP
  WK -- "shell:false + 环境白名单" --> EXT
  MV -- "HTTP/WS + 每次运行凭据" --> APP
  BUN -- "MCP over HTTP (via Worker/Detail Agent)" --> APP
```

### 运行时约束

1. **统一 Electron Node ABI**：无论开发期还是发布期，Core 统一通过 `ELECTRON_RUN_AS_NODE=1` 由 Electron 可执行文件启动，保证上游 MiniApp runner 的 `process.execPath` 假设成立，且彻底避免 Windows 下 `better-sqlite3` 的系统 Node / Electron ABI 冲突。
2. **桌面端凭据边界与威胁模型（WP-A1 / WP-A2 / WP-A3）**：
   - **跨进程凭据隔离**：Core 的 `ipc.json + ownerToken` 仅由 Electron 主进程持有；UI Renderer 与 MiniApp preload 一律经主进程 IPC 代理转发 Core API/SSE，`ownerToken` 与 MiniApp launch 坐标（origin/port）绝不进入任何 Renderer。
   - **威胁模型边界（显式声明）**：**同一 OS 用户下的其他本机进程不在硬隔离边界之内**——任何以同一操作系统用户运行且具备任意文件系统读权限的进程，理论上仍可读取 `<dataDir>/ipc.json` 并获取 `ownerToken`。
   - **已落地的纵深缓解措施**：
     - **子进程环境白名单 + 硬拒绝列表（WP-A1）**：`WindowsSafeProcessManager` 仅透传基础 OS/代理白名单键及适配器显式声明的 `passthroughEnvKeys`，并无条件剥离 `MINIMAX_*`、`TINY_BUNNY_*`、`MAVIS_*`、`MCODE_*`、`ELECTRON_*`、`npm_*` 与 `NODE_OPTIONS`；
     - **工作树移出 `dataDir`（WP-A1 / WP-E1）**：托管 Git worktree 默认根目录移至 `<parent>/<basename>-worktrees`（支持启动期 `workers.worktreeRoot` 配置，禁止位于任何 Git 仓库工作树内，并兼容读取/清理旧 `<dataDir>/worktrees/.worktree-meta`），切断外部代理 cwd 与 `ipc.json` 的同树路径关系；
     - **参数允许列表与可执行文件解析加固（WP-A3）**：外部代理 `extraArgs` 采用按后端严格允许列表，`model`/`effort` 禁 `-` 前缀并按后端枚举校验；Windows `taskkill.exe`/`powershell.exe` 强制经 `%SystemRoot%\System32\...` 绝对路径解析，且忽略 `PATH` 中的相对路径条目；所有 `git` 调用附加 `-c core.fsmonitor=false`，diff 合成附加 `--no-textconv --no-ext-diff`；
     - **只读 Fail-Closed 与后置工作区复核（WP-A2）**：只读模式下若适配器无法声明或切换只读/plan 模式直接拒跑（`READ_ONLY_UNENFORCEABLE`）；运行前后做工作区指纹快照与 `synthesizeFallbackWorktreeDiff()` 复核，检测到变更即判失败（`READ_ONLY_VIOLATION`）。**已知边界**：在共享非隔离目录上无法防止外部并发写入者造成的竞态窗口，且快照遍历跳过 `.git`/`node_modules` 递归并对忽略/非 Git 目录遍历设条目上限。
3. **回环请求鉴权（U2 / U3）**：
   - U2 在 `host-runner.ts` 中对 `node:http` 的 **`request` 与 WebSocket `upgrade` 事件**同时校验并剥离每次运行凭据，并强制 `Host` 头白名单（仅 `127.0.0.1` / `localhost`）；
   - Shell 侧 `session.webRequest.onBeforeSendHeaders` 注入凭据时严格锁死精确 `http://127.0.0.1:<port>/*`，禁止子请求跨域泄露凭据；
   - U3 为 MCP endpoint 附带鉴权头；进程重启即轮换凭据，旧页 401 自动重载。
4. **独立数据目录、分区清理与零遥测**：
   - 使用独立 `TINY_BUNNY_DATA_DIR` / `MINIMAX_DATA_DIR`，绝不与 `mcode` CLI 共用（防 owner lease 冲突）；未打包开发模式优先读取 `TINY_BUNNY_DEV_DATA_DIR`，未设置时回退到 `<userData>/core-data-dev`（WP-E1）；
   - 卸载或删除 MiniApp 时，Electron 主进程清理对应隔离分区 `session.fromPartition('persist:miniapp-<id>').clearStorageData()`（WP-E5）；
   - 注入 noop telemetry 并设 `MCODE_DISABLE_TELEMETRY=1`。
5. **干净的上游追踪策略**：`vendor/minimax-code` 作为锁定 commit 的 git submodule，`patches/upstream/*.patch`（当前 `8/8`，`0001-u1` ～ `0008-u8`）用 `git format-patch` 维护，配合 `scripts/sync-upstream.mjs` 自动应用与回归。
6. **外部代理与 Swarm 跨边界最小暴露**：外部 CLI 仅做本机 `PATH`/`PATHEXT` 自动发现（无在线注册表依赖）；Core 与 Electron 主进程双向剥离 `resolvedExecutable` 与宿主路径错误（`ExternalWorkerProbePublic`）；所有 **20 个** Workers/Swarm IPC 通道（8 Workers + 12 Swarm）均经 `swarm-workers-validation.ts` 做白名单键校验、路径段防穿越与 `allow-once | deny` 强制约束；未挂载的 **43 个**高级 IPC 通道默认由 `TINY_BUNNY_ADVANCED_IPC=1` 门控关闭。

---

## 4. 上游补丁

`vendor/minimax-code` 的版本由 Git 子模块锁定（当前 `83d6ef8`，共 `8/8` 补丁）。U1–U4 负责小程序，U5–U7 负责模型选择、桌面接口和派发可靠性，U8 允许宿主提供会话工具。文件清单、更新方法与 U5 保留范围见[上游补丁说明](../../patches/upstream/README.md)。

早期 PR #55 的会话分叉补丁没有合入。当前 U7 用于任务派发可靠性，U8 用于向 Bunny 主线与 Swarm 成员动态贡献 `swarm` / `swarm_board` 原生工具。

---

## 5. Core API、IPC 契约与事件模型（当前实装）

所有 `/v1/*` 路由均要求 `Authorization: Bearer <ownerToken>`（回环绑定 `127.0.0.1` / `localhost`），并拒收宿主保留前缀 `/__mavis`。

```text
# 生命周期、健康与事件流
GET    /v1/health | /v1/snapshot                      健康状态（含 verifyBuild 与当前游标）与完整 Shell 快照
POST   /v1/shutdown | /v1/stop                        优雅停机 / 停止全部运行中会话与任务
GET    /v1/events?afterCursor=<cursor>                SSE：持久事件（ev-<epoch>-<seq>）与无游标瞬态流（message.delta / worker.occupancy.changed）

# 对话、单消息队列与两步换段
POST   /v1/attachments/register                       校验并登记本地附件引用
POST   /v1/conversations/:id/messages                 发送消息至 Bunny（bunny）或 MiniApp 细节会话（miniapp:<id>）；只读子会话返回 403
GET    /v1/conversations/:id/queue                    查询单消息队列
GET    /v1/conversations/:id/queue/events             单消息队列 SSE（qev-<seq> 游标）
PUT    /v1/conversations/:id/queue/order              重排队列中的待发消息
PATCH  /v1/conversations/:id/queue/:messageId         编辑排队消息内容
DELETE /v1/conversations/:id/queue/:messageId         删除排队消息
POST   /v1/conversations/:id/stop                     中止当前轮次
POST   /v1/conversations/:id/compact                  上下文压缩
POST   /v1/conversations/:id/turn-over/prepare        换段第一步：生成确认令牌与待归档预览
POST   /v1/conversations/:id/turn-over                换段第二步：凭确认令牌执行翻篇与纯净归档（旧单步 /v1/turn-over 与 /v1/miniapps/:id/turn-over 已于 WP-E2 移除）

# 审批、任务、产物与纯净历史
POST   /v1/tasks/:id/stop                             停止指定后台任务
POST   /v1/permissions/:id | /v1/questions/:id        主线权限与问卷回复
POST   /v1/notices/:id/read                           标记系统通知已读
GET    /v1/tasks | /v1/library | /v1/artifacts        看板任务、产物目录与交付物抽屉
POST   /v1/artifacts/:id/open                         校验访问边界并返回打开参数（实际打开由 Electron 宿主或 MiniApp 导航完成）
GET    /v1/sessions/:id/messages                      只读查看后台任务或 MiniApp 施工会话
GET    /v1/history/query | /v1/history/search         纯净 History 多维检索（中英文分词、来源/角色/时间过滤）
GET    /v1/history/entries/:id/context                历史条目上下文定位
DELETE /v1/history/entries/:id                        从纯净历史中隐藏单条记录（不删除上游运行时数据）

# MiniApp 生命周期与 Agent Gateway（托管在 Core HTTP 服务内）
GET    /v1/miniapps | /v1/miniapps/signals            MiniApp 列表状态与信号流
GET    /v1/miniapps/:id/detail                        读取 MiniApp 细节会话状态与草稿
POST   /v1/miniapps/:id/open|launch|stop|bridge       隔离视图启动凭据签发/兑换、停机与页面桥接（仅主进程可调）
PUT    /v1/miniapps/:id/plugins                       调整 MiniApp 细节 Agent 挂载插件（换段生效）
GET    /v1/miniapps/:id/agent/{models,agents,session,sessions}              M4 Agent Gateway 查询接口
POST   /v1/miniapps/:id/agent/{create,open,reply,cancel,run,answer}         M4 Agent Gateway 执行/流式接口

# 设置与原生 CLI 桥接
GET|PUT /v1/settings | POST /v1/folders/grants        四级模型、工作器设置、外观与目录授权
/v1/cli/account/* | /v1/cli/security/* | /v1/cli/chat/* | /v1/cli/extensions/* | /v1/cli/bridges/*  原生运行时账号/安全/会话命令/扩展/窄桥接口

# Workers（8 路由，packages/core/src/workers/routes.ts）
GET|PUT /v1/workers/profiles | /v1/workers/concurrency                      工作器 Profile 目录、路由策略与 8 维并发配额
GET     /v1/workers/occupancy | /v1/workers/adapters                        8 维实时桶占用快照与脱敏外部 CLI 适配器健康探测
GET     /v1/workers/retained-worktrees                                      列出保留的隔离工作树记录
POST    /v1/workers/retained-worktrees/:id/cleanup                          安全检查并清理指定保留工作树（支持 force）

# Swarms（14 路由，packages/core/src/swarm/routes.ts）
GET|POST /v1/swarms | GET|DELETE /v1/swarms/:id                             Swarm v2 列表、启动（direct-worker / team）、快照与安全删除
GET|POST /v1/swarms/:id/messages                                            单调 #seq 留言板读写
POST     /v1/swarms/:id/stop | POST /v1/swarms/:id/finish                   手动停止蜂群 / 显式完成蜂群并触发回流
GET      /v1/swarms/:id/decisions | POST /v1/swarms/:id/decisions/:decisionId  独立 SwarmDecisionInbox 审批查询与单次裁决
POST     /v1/swarms/:id/members                                             向活跃 team 蜂群增员
POST     /v1/swarms/:id/members/:memberId/stop|kill|model                   成员停止、永久终止与热切模型（stop/kill/finish 已接入 Electron IPC 与 UI）
```

### 5.1 契约演进：`Task['state']`、`CoreEvent` 瞬态流与 Electron IPC 通道统计

- **`Task['state']` 提升 `'cancelling'`**：`packages/shared-contract/src/workspace.ts` 中的 `TaskState` 包含 `'queued' | 'running' | 'waiting' | 'cancelling' | 'completed' | 'failed' | 'stopped'`（`Task` 同时支持可选的 `resolvedProfileId` 与 `fallbackFrom`）。Core 在 `TinyBunnyCoreEngine` 内通过 `cancellingTaskOverlays` 映射叠加瞬态停止状态，既向任务列表准确呈现「正在停止…」，又不污染持久化任务记录。
- **`CoreEvent` 统一联合与 Ephemeral 无游标流（WP-D）**：
  - `packages/shared-contract/src/events.ts` 将 `WorkerCoreEvent`（`worker.occupancy.changed`、`worker.task.state`）与 `SwarmCoreEvent`（`swarm.created` / `updated` / `deleted` / `member.updated` / `message.posted` / `decision.created` / `decision.resolved` / `monitor.alert`）并入 `CoreEvent`。
  - `CoreEventLog` 使用带实例纪元的单调游标 `ev-<epoch>-<seq>`（启动 seq 叠加 `STARTUP_SEQ_MARGIN = 1_000`，异步批量落盘约 `10ms`，`pendingLines` 上限 `10_000` 行超限即轮换纪元并返回 `409`）。
  - `message.delta` 与 `worker.occupancy.changed` 均经 `CoreEventLog.broadcastEphemeral()` 实时扇出（SSE 建连时以 `initialEphemeralPayloads` 下发当前占用快照），**不携带游标、不更新客户端 `lastCursor`、不落盘 `events.jsonl`、不挤占持久重放窗口**。
  - 当 Electron 主进程检测到 SSE `409`/`410` 或 Core 实例变更时，通过 `tiny-bunny:events:resync-required` 通知 Renderer，`shellStore` 自动重新拉取 `/v1/snapshot` 并按最新游标重连订阅。
- **Electron IPC 通道盘点（`packages/electron/src/channels.ts`）**：
  - 主窗口 `IPC_CHANNELS` 共 **170 个**通道（另有 **10 个** `MINIAPP_IPC_CHANNELS` 专用于隔离 MiniApp `WebContentsView`）；
  - 其中 **43 个**未在 Renderer 挂载的高级通道归入 `ADVANCED_IPC_CHANNELS`，默认不注册 `ipcMain.handle`（默认启用 **127 个**），仅在 `TINY_BUNNY_ADVANCED_IPC=1` 时开启；
  - Workers/Swarm 专用通道共 **20 个**（**8 个** `tiny-bunny:workers:*` + **12 个** `tiny-bunny:swarm:*`，含 `swarm:finish`、`swarm:member-stop`、`swarm:member-kill` 与 `workers:list-retained-worktrees` / `cleanup-retained-worktree`），全部经 `packages/electron/src/swarm-workers-validation.ts` 做白名单校验、路径段防穿越、`allow-once | deny` 强制约束与 `resolvedExecutable` 二次剥离，并已全部接入桌面 UI（`SwarmDetailView` 与 `WorkersConfigPanel`）。详细映射见 [swarm-v2-and-workers.md](swarm-v2-and-workers.md)。

---

## 6. 开发历程与里程碑状态

| 阶段 | 状态 | 交付摘要 |
| --- | --- | --- |
| **M0 无头跑通与底牌实测** | 已完成 | 接入 `vendor/minimax-code` submodule + pnpm workspace + esbuild + `ELECTRON_RUN_AS_NODE=1`；无头探针跑通 `createLocalRuntimeHostV2` → `getBunnyRoot` 并实测第 7 节三组底牌结论（见 [m0-runtime-findings.md](../reports/m0-runtime-findings.md)）。 |
| **M1 Core + 窄竖条 Electron 壳 + 纯净归档** | 已完成 | Core HTTP/SSE（主进程代理）、托盘常驻关窗续跑（H5）、窄竖条对话、看板/抽屉/小程序入口、权限与问卷内嵌卡、逐轮自动纯净归档 + 手动两步确认翻篇与检索（H1）。 |
| **M2 能力分级 + Planner + 按次选择 MCP** | 已完成（离线）；在线对照待扩展 | 引入 `Planner`、`worker-lite` 和能力目录；U5 支持按角色配置模型与按次冻结 `mcpServers`（H2、H3 离线验证与首批 BYOK 实测已完成，多模型成本基准待持续补测）。 |
| **M3 MiniApp 一期（施工态 + 隔离与安全）** | 已完成 | 落地 U1–U3、`MiniAppPresenter`、两栏施工态、`WebContentsView` 分区隔离、preload 桥（`message`/`window`）、回环鉴权（HTTP+WS+Host）与逐次确认写草稿；13 个非 Agent 样本全过。 |
| **M4 MiniApp 二期（Agent Gateway + 全矩阵）** | 已完成（协议闭环） | 落地 U4、Agent Gateway 与 Host Connector；官方 21 个 MiniApp 样本完成 **21/21 协议闭环**（业务功能以兼容矩阵为准，H4）。 |
| **M5 实验结论回流 Dorothy** | 已完成（阶段报告） | 按实验维度输出真机实证与架构取舍报告（见 [m5-experiment-summary.md](../reports/m5-experiment-summary.md)；报告中 H3 分组与本文 SSOT 冲突处以本文为准）。 |
| **UI Phase 0–2（PR `#70` / `#72`）** | 已完成 | Tailwind v4 语义 Token、纯 JS 离线 `Streamdown` + Shiki/CJK、`use-stick-to-bottom`、`Sonner`、`Motion`、`NumberFlow`、`shadcn/ui`（`WebContentsView` 安全 Portal）、Agent 业务块与 `cmdk` 命令面板。 |
| **M-S1a / M-S1b / M-S2 / M-S3（PR `#71` / `#73` / `#74` / `#75`）** | 已完成 | 统一 Worker 引擎 + 8 维原子并发调度 + U8 原生工具贡献、本地 CLI 外部代理适配器（初版 11 个，经 WP-G 精简为 5 个保留适配器）、轻量 Swarm v2 引擎与桌面端蜂群/工作器 UI 及 Electron IPC 桥。 |
| **设计评审修复波（WP-Z / D / A1–A3 / B / E / G / C / UI-1–4 / H）** | 已完成 | `pnpm run dev` 启动器加固（WP-Z）；SSE 实例纪元与自动快照重同步（WP-D）；子进程环境白名单、工作树外移、只读 fail-closed、参数允许列表与 5 适配器收敛（WP-A1..A3 / WP-G）；调度器写锁/429 冷却/未确认取消回收（WP-B）；Swarm 上限护栏、单 finish 路径、at-least-once 回流与保留工作树治理（WP-C）；硬编码路径清除、旧单步换段移除、43 高级 IPC 门控与分区清理（WP-E）；桌面端分领域 Store、Route、5 节设置、便签/抽屉视觉重构、人话文案与首次启动引导（WP-UI-1..4）；设计文档收口与全量回归（WP-H）。 |

---

<a id="7-m0-原始问题"></a>
## 7. M0 结论摘要

M0 阶段提出的三组底层运行问题已完成源码静态核查与隔离空 `dataDir` 无头 `--probe` 实测，完整证据与原始数据见 [M0 运行时底牌静态核查与实测报告](../reports/m0-runtime-findings.md)。核心定论如下：

1. **Coordinator 主会话调用 `miniapp` 工具**：仅在 `runtimeOwnerKind === 'electron'` 下启动 `MiniAppSupervisor` 并向交互式主会话暴露 `miniapp` 工具（`cli`/`tui` 模式下完全不可用）；其中 `action: 'open'` 必须注入 `miniAppSurface`（`MiniAppPresenter`），因此 Tiny Bunny Core 固定以 Desktop 宿主模式启动并在 M3 注入 surface 桥接。
2. **自定义 `agent.md` 的 `model` 与全局 `taskModel` 的优先级**：存在双层覆盖路径——`bunnyTaskModel` 会忽略调用方命名参数，且 `assignment.service.ts` 将结果写入 `session.effectiveModel`，优先级高于 `agent.md` 声明的 `session-target-agent`。因此不能仅靠 `agent.md` 实现角色分流，必须通过 U5 补丁在派发源头按目标 Agent 解析角色模型并透传动态 `mcpServers`。
3. **`.agents/skills` 发现路径与 `capabilityProfile` 工具差异**：
   - `.agents/skills` 默认开启 `walkUp: true`，从 `workspaceDir` 向上扫描至首个 `.git` 目录（无 `.git` 时仅扫当前目录），且默认一并扫描宿主机 `~/.agents/skills` / `~/.claude/skills` / `~/.codex/skills`（仅隔离 `MINIMAX_DATA_DIR` 不会自动屏蔽宿主机用户级外部技能源）；
   - 上游 `capabilityProfile` 类型为 `'cli' | undefined`（无 `'desktop'` 字面量）：`cli` 态强制关闭 `mavis`、MiniApp、Memory、Cron 与 Computer Use，Tiny Bunny 统一使用 `runtimeOwnerKind: 'electron'` + `capabilityProfile: undefined` 的完整桌面宿主能力。
