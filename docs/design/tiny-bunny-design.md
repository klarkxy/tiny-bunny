# Tiny Bunny 产品与架构

[文档目录](../README.md) · [桌面操作](../guide.md) · [Workers 与 Swarm v2 实现](swarm-v2-and-workers.md)

## 1. 设计目标

Tiny Bunny 在 MiniMax Code 的 Bunny 协调器上提供桌面界面。用户可以一直在同一条主对话里交代任务，后台仍可以有多条执行会话。小程序有自己的对话，方便用户反复调整细节，最后决定把哪些内容带回主线。

这个选择也给 Dorothy 留下了几个可以实测的问题。以下是最初的实验判据，已有结果和未测项分别见 [M5 总结](../reports/m5-experiment-summary.md)与 [W6 验收](../reports/w6-release-verification.md)。

| 编号 | 要验证的假设 | 判据 |
| --- | --- | --- |
| H1 | “隐藏会话列表 + 窄竖条单主线 + 换段纯净归档”在真实日常中成立 | 连续使用 2 周，是否仍需人工管理会话列表；交付物能否靠“抽屉”和检索找回 |
| H2 | 把多代理编排交给底座（Bunny Coordinator）是否可控、不膨胀 | 任务派发成功率、回报质量、主线上下文稳定性 |
| H3 | 角色分级（Bunny / Planner / Worker / 细节 Agent）+ 按次按次选择 MCP挂插件，能显著省 token 且不降成功率 | 基准任务集的 token、缓存命中与成功率对比 |
| H4 | “MiniApp（网页 + MCP）”作为统一扩展面可行，且能完整兼容官方 21 个 MiniApp | 官方 21 个插件兼容矩阵通过率 |
| H5 | Core 常驻 + Shell 可关闭、本地 HTTP/SSE 通信的进程模型 | 关窗后任务继续、重开后无损续流 |

---

## 2. 对话和任务

### 2.1 主对话与小程序

默认窄窗展示 Bunny 主对话。用户不需要管理后台会话列表。看板按任务组织进度，详情页只读展示执行记录。「告诉 Bunny」把补充要求写进主输入框，用户确认后由 Bunny 跟进。成果抽屉按交付物提供另一条查找路径。

打开小程序后，左栏切换到该应用的助手，右栏由 Electron 承载应用页面。对话与草稿按应用区分，切换文件不会自动换段。小程序的「交给 Bunny」只预填来源，用户补充内容并确认发送。

### 2.2 角色与模型

| 角色 | 职责 | 插件/MCP 策略 | 模型设置 |
| --- | --- | --- | --- |
| **Bunny** | 理解请求、分派任务、汇总结果 | 上游 Coordinator 工具集（不含业务插件） | 独立配置（主模型） |
| **Planner** | 按需进行只读调研和规划 | 只读工具，0 插件 MCP | 独立配置（可配强推理模型） |
| **Worker** | 执行任务，默认使用 `worker-lite` | 派发时通过 `mcpServers` 指定可用服务 | 独立配置（执行模型） |
| **MiniApp 细节 Agent** | 协助用户操作当前应用 | `worker-lite` + 仅该 App 自己的 MCP（UI 可调，换段生效） | **默认继承 Worker 模型**，支持单独覆写 |

> **统一 Worker 演进**：上述四级静态角色模型现由 `WorkerProfileRegistry` 自动投影为 4 个内置默认 Profile（`builtin:bunny`、`builtin:planner`、`builtin:worker`、`builtin:detail`），与用户自定义的内置/外部代理 Profile 共存并受 `WorkerRouter`（默认 `profiles-only`）与 8 维并发调度器统一约束；详见 [swarm-v2-and-workers.md](swarm-v2-and-workers.md)。

### 2.3 自动纯净 History 归档与 `#43` 三层存储边界

- **触发时机**：支持**逐轮自动归档**（正常结束、后台回报、异常/中止简短终态、崩溃补写，不再强依赖手动「翻篇」）；换段当前仅支持用户手动点击「翻篇」触发（上下文满窗自动换段为后续目标，尚未实现）。
- **归档内容**：仅白名单保留用户原话、Bunny/细节 Agent 最终答复、后台汇报、简短终态结论、交付物引用与来源/轮次/项目坐标。对**助手输出**严格剔除 `<think>` / `<tool_call>` / `<tool_result>` / `<task-report>` / `<system-reminder>`、原始工具入参出参、MCP 往返、流式分片与未发送草稿；**用户原话**按字面完整保留（用户在提问中直接讨论上述标签或贴入代码示例时照常归档）。
- **三层存储留存边界（`#43`）与 Swarm 独立库**：
  1. 上游原生运行时层（`<dataDir>/v2/`）：权威执行记录，保留完整工具配对与检查点，Tiny Bunny 永不物理删除或改写上游表。
  2. SSE 重播缓存层（`<dataDir>/events.jsonl`）：有界滑动窗口（默认 2000 条、2 倍水位压缩），过期游标返回 `410`，超前游标返回 `409`，客户端需主动拉取 `/v1/snapshot` 重同步（当前桌面主事件流尚未自动触发快照重同步，列为已知限制）。高频瞬态事件（如 `worker.occupancy.changed`）经 `CoreEventLog.broadcastEphemeral()` 实时广播，**不推进单调游标、不写入 `events.jsonl`、不挤占持久事件重放窗口**。
  3. 用户纯净历史层（`<dataDir>/history/pure-history.jsonl`）：持久化纯净归档，支持中文分词、多维过滤查询（`/v1/history/query`）、上下文定位（`/v1/history/entries/:id/context`）与单条删除；Swarm v2 完成回流摘要同样按 `report` 类型归档入库。
  4. Swarm v2 状态库（`<dataDir>/swarm.sqlite`，WAL 模式）：独立持久化蜂群记录、成员状态机、单调 `#seq` 留言板、投递队列、隔离的 `swarm_decisions` 审批收件箱以及 `member_session_tombstones` 会话墓碑。
- **使用方式**：前台无常驻会话列表，用户按需在历史检索视图中搜索并定位上下文。

### 2.4 目录和工作区

应用数据目录、用户授权访问的文件夹和工作器实际写入的路径各有用途。数据目录保存配置和运行记录，文件夹授权允许访问选定目录。工作器可以继承当前工作区，也可以创建独立 Git 工作树。隔离方式取决于成员配置，详见[工作区选择](../swarm.md#修改文件前先确认工作区)。

### 2.5 审批与设置

主对话显示权限请求和问卷，后台任务详情提供返回主对话处理的入口。蜂群审批由独立的 `SwarmDecisionInbox` 管理，只接受单次允许或拒绝。

登录、默认模型和角色模型由设置页管理。高级区提供 Planner 模型、工作器与并发、权限规则、沙箱和扩展配置。

### 2.6 桌面 UI 技术栈（UI Phase 0–2）与 M-S3 蜂群入口

- **样式与语义主题**：采用 Tailwind CSS v4（`@import "tailwindcss"`、`@theme inline`、`@layer base`）与暖白（`#faf7f4`）/ 夜梅（`#161317`）`light-dark()` 语义 Token，支持 `light` / `dark` / `system` 三态切换。
- **纯 JS 离线流式渲染与动效**：
  - `MarkdownReply` 基于 `Streamdown` + `@streamdown/cjk` + 离线 `shiki/core`（`createJavaScriptRegexEngine`，内置 43 种语言语法与 `github-light`/`github-dark` 主题，零 WASM、零 CDN、零 `unsafe-eval`）。
  - `useChatStickToBottom` 封装 `use-stick-to-bottom`，在流式输出时平滑贴底且允许用户自由上滚浏览。
  - `ToasterHost` 将 `Sonner` 通知锚定在 `<main>` 的左侧聊天窄栏（`bottom-left`），避免在双栏施工态被右侧原生 `WebContentsView` 裁切，并附带 `aria-live="polite"` 无障碍播报。
  - `MotionRoot` 采用 `Motion` `<LazyMotion strict>`（Electron/Chromium DOM 使用 `domLayout`，无头测试 DOM 自动降级为 `domAnimation`，全局启用 `reducedMotion="user"`）；`AnimatedNumber` 基于 `@number-flow/react` 呈现平滑数字变化。
- **无障碍组件、Agent 块与全局命令面板**：
  - 基于统一 `radix-ui` 封装 `shadcn/ui` 组件集（`AlertDialog`、`Dialog`、`Popover`、`DropdownMenu`、`Select`、`Tabs`、`Tooltip`、`Collapsible`、`ScrollArea`、`Switch`、`Command` 等），全部经 `PortalContainerProvider` 挂载到左侧聊天栏容器，确保弹窗与下拉菜单位于 `WebContentsView` 未遮挡区域内。
  - 落地 6 个 Agent 业务块（`AgentReasoning`、`AgentToolCard`、`AgentPlanCard`、`AgentConfirmationCard`、`AgentQueueBar`、`TextShimmer`）、共享无障碍二次确认对话框 `ConfirmAlertDialog`，以及基于 `cmdk` 的全局命令面板 `CommandPalette`（`Ctrl+K` / `Cmd+K`，聚合斜杠命令、视图切换、主题切换、会话/工作区操作与小程序快速打开）。
- **M-S3 蜂群与工作器观测面**：
  - `SwarmStrip`：仅在存在活跃蜂群或待审批成员决策时出现在聊天顶栏下方，零噪音展示运行/排队/等待计数与待审批直达入口。
  - `SwarmPanel` 与 `WorkersConfigPanel`：提供基于真实启用 Profile 的蜂群启动表单、成员名册（含解析模型、后端类型、工作树分支与路径、排队位置及 `blockedBy` 维度徽章）、单调 `#seq` 留言板、独立 `SwarmDecisionInbox` 审批视图（复用 `AgentConfirmationCard`，仅限 `allow-once` / `deny`）以及 8 维并发配额与本地外部 CLI 适配器健康观测。

---

## 3. 总体架构与硬工程约束

```mermaid
flowchart LR
  subgraph Shell["Electron Shell（可关闭，持有 owner token）"]
    UI["Renderer: 窄竖条 Bunny / 看板 / 两栏施工态 / SwarmPanel"]
    IPC["Electron Main Process IPC Proxy (+ swarm-workers-validation)"]
    MV["MiniApp WebContentsView（每插件独立 partition）"]
    PL["miniapp preload: window.mcode.miniapp"]
    UI <-- IPC --> IPC
    MV --- PL
    PL <-- IPC --> IPC
  end
  subgraph Core["Tiny Core（Node sidecar，常驻，ELECTRON_RUN_AS_NODE=1）"]
    API["HTTP + SSE API（ipc.json + owner token，含 ephemeral 占用率流）"]
    GW["MiniApp Gateway: agent 网关 / 授权 / 回环凭据"]
    HOST["Runtime Host: createLocalRuntimeHostV2 → CliService (+ U8 hostToolContributor)"]
    BUN["Bunny 主线 + Spaces + Planner/Worker + 纯净归档"]
    WK["WorkerService: ProfileRegistry / Router / 8-Dim Scheduler / WorkspaceManager / ProcessManager"]
    SW["SwarmService: Direct-Worker & Team / WAL SQLite Board / DecisionInbox / Monitor"]
    SUP["MiniApp Supervisor（上游）"]
    HOST --> BUN
    HOST --> SUP
    API --> HOST
    API --> GW
    API --> WK
    API --> SW
    GW --> HOST
    SW --> WK
    HOST -. "U8 swarm / swarm_board" .-> SW
  end
  APP["MiniApp Node 进程 127.0.0.1:port"]
  EXT["本地外部 CLI 代理（ACP / Codex App Server / Claude --bare / NDJSON）"]
  IPC -- HTTP/SSE --> API
  IPC -- HTTP --> GW
  SUP -- spawn + IPC --> APP
  WK -- "shell:false 进程树管理" --> EXT
  MV -- "HTTP/WS + 每次运行凭据" --> APP
  BUN -- "MCP over HTTP (via Worker/Detail Agent)" --> APP
```

### 运行时约束

1. **统一 Electron Node ABI**：无论开发期还是发布期，Core 统一通过 `ELECTRON_RUN_AS_NODE=1` 由 Electron 可执行文件启动，保证上游 MiniApp runner 的 `process.execPath` 假设成立，且彻底避免 Windows 下 `better-sqlite3` 的系统 Node / Electron ABI 冲突。
2. **桌面端凭据边界**：Core 的 `ipc.json + owner token` 仅由 Electron 主进程持有；UI Renderer 与 MiniApp preload 一律经主进程 IPC 代理转发 Core API/SSE，owner token 与 MiniApp launch 坐标（origin/port）绝不进入任何 Renderer。
3. **回环请求鉴权（U2 / U3）**：
   - U2 在 `host-runner.ts` 中对 `node:http` 的 **`request` 与 WebSocket `upgrade` 事件**同时校验并剥离每次运行凭据，并强制 `Host` 头白名单（仅 `127.0.0.1` / `localhost`）；
   - Shell 侧 `session.webRequest.onBeforeSendHeaders` 注入凭据时严格锁死精确 `http://127.0.0.1:<port>/*`，禁止子请求跨域泄露凭据；
   - U3 为 MCP endpoint 附带鉴权头；进程重启即轮换凭据，旧页 401 自动重载。
4. **独立数据目录与零遥测**：使用独立 `TINY_BUNNY_DATA_DIR` / `MINIMAX_DATA_DIR`，绝不与 `mcode` CLI 共用（防 owner lease 冲突）；开发与离线验证使用独立临时空目录复现；注入 noop telemetry 并设 `MCODE_DISABLE_TELEMETRY=1`。
5. **干净的上游追踪策略**：`vendor/minimax-code` 作为锁定 commit 的 git submodule，`patches/upstream/*.patch` 用 `git format-patch` 维护，配合 `scripts/sync-upstream.mjs` 自动应用与回归。
6. **外部代理与 Swarm 跨边界最小暴露**：外部 CLI 仅做本机 `PATH`/`PATHEXT` 自动发现（无在线注册表依赖）；Core 与 Electron 主进程双向剥离 `resolvedExecutable` 与宿主路径错误（`ExternalWorkerProbePublic`），并对所有 15 个 Workers/Swarm IPC 通道做严格白名单键校验、路径段防穿越与 `allow-once | deny` 强制约束。

---

## 4. 上游补丁

`vendor/minimax-code` 的版本由 Git 子模块锁定。U1–U4 负责小程序，U5–U7 负责模型选择、桌面接口和派发可靠性，U8 允许宿主提供会话工具。文件清单、更新方法与 U5 保留范围见[上游补丁说明](../../patches/upstream/README.md)。

早期 PR #55 的会话分叉补丁没有合入。当前 U7 用于任务派发可靠性。

## 5. Core API、IPC 契约与事件模型（当前实装）

```text
GET  /v1/health | /v1/snapshot             健康状态（含 verifyBuild 标记）与完整 Shell 快照
POST /v1/shutdown | /v1/stop               优雅停机 / 停止全部运行中会话与任务
GET  /v1/events?afterCursor=<cursor>       SSE：持久核心事件（含 Worker/Swarm 事件）与瞬态占用率流（连接时附带初始 occupancy 快照）
POST /v1/conversations/:id/messages        发送消息至 Bunny（bunny）或 MiniApp 细节会话（miniapp:<id>）；只读子会话返回 403
GET|PUT|PATCH|DELETE /v1/conversations/:id/queue*  原生单消息队列查询、重排、编辑、删除与队列 SSE
POST /v1/conversations/:id/stop|compact    中止当前轮次 / 上下文压缩
POST /v1/conversations/:id/turn-over[/prepare]     两步确认换段与纯净归档
POST /v1/permissions/:id | /v1/questions/:id       权限与问卷回复
GET  /v1/tasks | /v1/library | /v1/artifacts       看板任务、产物目录与交付物抽屉
POST /v1/artifacts/:id/open                校验访问边界并返回打开参数（实际打开由 Electron 宿主或 MiniApp 导航流程完成）
GET  /v1/sessions/:id/messages             只读查看后台任务或 MiniApp 施工会话
GET  /v1/history/query | /v1/history/search        纯净 History 多维检索（中英文分词、来源/角色/时间过滤）
GET  /v1/history/entries/:id/context       历史条目上下文定位
DELETE /v1/history/entries/:id             删除单条纯净历史记录
GET  /v1/miniapps | /v1/miniapps/signals           MiniApp 列表状态与信号流
POST /v1/miniapps/:id/open|launch|stop|turn-over|bridge  隔离视图启动凭据签发/兑换、停机、换段与桥接（仅主进程可调）
PUT  /v1/miniapps/:id/plugins              调整 MiniApp 细节 Agent 挂载插件（换段生效）
GET|POST /v1/miniapps/:id/agent/*          M4 Agent Gateway（run/answer/reply/cancel/open/create/models/agents/session/sessions）
GET|PUT /v1/settings | POST /v1/folders/grants     四级模型、工作器设置、外观与目录授权
/v1/cli/account/* | /v1/cli/security/* | /v1/cli/extensions/* | /v1/cli/bridges/*  原生运行时账号/安全/扩展/窄桥管理接口
GET|PUT /v1/workers/profiles | /v1/workers/concurrency   工作器 Profile 目录、路由策略与 8 维并发配额
GET  /v1/workers/occupancy | /v1/workers/adapters        8 维实时桶占用快照与脱敏外部 CLI 适配器健康探测
GET|POST /v1/swarms | GET|DELETE /v1/swarms/:id          Swarm v2 列表、启动（direct-worker / team）、快照与安全删除
GET|POST /v1/swarms/:id/messages | POST /v1/swarms/:id/stop    单调 #seq 留言板读写与蜂群停止
GET  /v1/swarms/:id/decisions | POST /v1/swarms/:id/decisions/:decisionId  独立 SwarmDecisionInbox 审批查询与单次裁决
POST /v1/swarms/:id/members | /v1/swarms/:id/members/:memberId/stop|kill|model  成员增员、停止、永久终止与热切模型
```

### 5.1 契约演进：`Task['state']`、`CoreEvent` 瞬态流与 Electron IPC 桥

- **`Task['state']` 提升 `'cancelling'`**：`packages/shared-contract/src/workspace.ts` 中的 `TaskState` 现包含 `'queued' | 'running' | 'waiting' | 'cancelling' | 'completed' | 'failed' | 'stopped'`（`Task` 同时支持可选的 `resolvedProfileId` 与 `fallbackFrom`）。Core 在 `TinyBunnyCoreEngine` 内通过独立的 `cancellingTaskOverlays` 映射叠加瞬态停止状态，既向看板与 `stopAll` 准确呈现「正在停止…」，又不污染持久化任务记录。
- **`CoreEvent` 统一联合与 Ephemeral 占用率流**：`packages/shared-contract/src/events.ts` 将 `WorkerCoreEvent`（`worker.occupancy.changed`、`worker.task.state`）与 `SwarmCoreEvent`（`swarm.created` / `updated` / `deleted` / `member.updated` / `message.posted` / `decision.created` / `decision.resolved` / `monitor.alert`）正式并入 `CoreEvent`。其中 `worker.occupancy.changed` 经 `CoreEventLog.broadcastEphemeral()` 实时扇出，并在 `GET /v1/events` 建连时以 `initialEphemeralPayloads` 立即下发当前快照，**不消耗单调事件游标、不落盘 `events.jsonl`、不挤占持久事件重放窗口**。
- **Electron IPC 桥接（15 个 Workers/Swarm 通道）**：`packages/electron/src/channels.ts` 暴露 6 个 `tiny-bunny:workers:*` 与 9 个 `tiny-bunny:swarm:*` 专用通道（通过 `BunnyBridge` 暴露至 Renderer），全部经 `packages/electron/src/swarm-workers-validation.ts` 做白名单字段校验、路径段防穿越、`allow-once | deny` 强制约束与 `resolvedExecutable` 二次剥离。详细通道映射与调度语义见 [swarm-v2-and-workers.md](swarm-v2-and-workers.md)。

---

## 6. 开发历程

1. **M0 无头跑通与底牌实测**
   - 接入 `vendor/minimax-code` submodule + pnpm workspace + esbuild 构建 + `ELECTRON_RUN_AS_NODE=1` 统一启动；
   - 无头脚本跑通 `createLocalRuntimeHostV2` → `getBunnyRoot` → 许愿 → 派发任务并回报（空 dataDir 一条命令复现）；
   - 实测第 7 节待确认项（主会话直调 `miniapp` 能力、agent 独立模型是否被全局 `taskModel` 覆写、`.agents/skills` 发现路径、`cli` vs `desktop` capabilityProfile 差异）。
2. **M1 Core + 窄竖条 Electron 壳 + 纯净归档**
   - Core HTTP/SSE（主进程代理）、托盘常驻关窗续跑（H5）、窄竖条对话、看板（正在做/抽屉/小程序）、权限/问卷内嵌卡、换段自动纯净归档与检索（H1）。
3. **M2 能力分级 + Planner + 按次选择 MCP**
   - 落地 `Planner`、`worker-lite`、U5（按次按次选择 MCP `mcpServers` + 独立模型）、能力目录注入，跑基准任务集输出 token 与成功率报告（H2、H3）。
4. **M3 MiniApp 一期（施工态 + 隔离与安全）**
   - 落地 U1–U3、`MiniAppPresenter`、两栏施工态（每 App 独立干净上下文 + 细节 Agent 默认继承 Worker 模型）、WebContentsView 隔离、preload 桥（`message`/`window`）、回环鉴权（HTTP+WS+Host）与授权卡；非 agent 类官方插件全部通过。
5. **M4 MiniApp 二期（Agent Gateway + 全矩阵）**
   - 落地 U4、Agent Gateway（页面 `agent.*` 与 Node `context.agent`，挂载 `worker-lite + 仅该 App 自己的 MCP`）、Host Connector；21 个官方插件全矩阵验收（H4）。
6. **M5 实验结论回流 Dorothy**
   - 按 H1–H5 输出真机实证报告与 Bridge 对比结论，指导 Dorothy 下一阶段决策。
7. **后续演进（已完成合入 `main`）**
   - **UI Phase 0–2（PR `#70` / `#72`）**：Tailwind v4 语义 Token、纯 JS 离线 `Streamdown` + Shiki/CJK、`use-stick-to-bottom`、`Sonner`、`Motion`、`NumberFlow`、`shadcn/ui`（`WebContentsView` 安全 Portal）、Agent 业务块与 `cmdk` 命令面板。
   - **M-S1a / M-S1b / M-S2 / M-S3（PR `#71` / `#73` / `#74` / `#75`）**：统一 Worker 引擎 + 8 维原子并发调度 + U8 原生工具贡献、本地 CLI 自动发现的 11 个外部代理适配器、轻量 Swarm v2 引擎与桌面端蜂群/工作器 UI 及 Electron IPC 桥；详见 [swarm-v2-and-workers.md](swarm-v2-and-workers.md)。

---

## 7. M0 原始问题

以下问题的实测过程和结论见 [M0 运行时探针](../reports/m0-runtime-findings.md)。

1. coordinator 模式下 Bunny 主会话能否直接调用 `miniapp` 工具打开小程序，还是必须通过 Core/worker。
2. 自定义 `agent.md` 中声明的 `model` 是否会被 Bunny 全局 `taskModel` 覆盖（决定 U5 对 Planner 独立模型的补丁范围）。
3. 工作区技能（`.agents/skills`）在任务会话中的发现路径与 `capabilityProfile`（`cli` vs `desktop`）工具上限差异。
