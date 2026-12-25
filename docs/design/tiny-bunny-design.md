# Tiny Bunny 设计方案（SSOT）

基于 `MiniMax-AI/minimax-code@83d6ef8` 源码、官方 `MiniMax-Code-MiniApps` 3.1.x 规范与 Dorothy 前置实验需求整理定稿。

---

## 1. 定位与实验目标

Tiny Bunny 是一个轻量桌面 **ADE（Agent Desktop Environment）**，同时作为 Dorothy 的前置实证实验台：
- **本质克制**：Dorothy 按赛博生命 / Personal Agent 方向演进，而 Tiny Bunny 本质是轻量 ADE，不硬套复杂赛博生命机制（如复杂 Reflex 引擎、主动超时牵挂、深度做梦印象系统）。
- **核心目标**：以最小工程成本拿到 5 条关键假设的真机实证，并实现**官方 21 个 MiniApp 完美兼容**。

| 编号 | 要验证的假设 | 判据 |
| --- | --- | --- |
| H1 | “隐藏会话列表 + 窄竖条单主线 + 换段纯净归档”在真实日常中成立 | 连续使用 2 周，是否仍需人工管理会话列表；交付物能否靠“抽屉”和检索找回 |
| H2 | 把多代理编排交给底座（Bunny Coordinator）是否可控、不膨胀 | 任务派发成功率、回报质量、主线上下文稳定性 |
| H3 | 角色分级（Bunny / Planner / Worker / 细节 Agent）+ 按次动态点菜挂插件，能显著省 token 且不降成功率 | 基准任务集的 token、缓存命中与成功率对比 |
| H4 | “MiniApp（网页 + MCP）”作为统一扩展面可行，且能完整兼容官方 21 个 MiniApp | 官方 21 个插件兼容矩阵通过率 |
| H5 | Core 常驻 + Shell 可关闭、本地 HTTP/SSE 通信的进程模型 | 关窗后任务继续、重开后无损续流 |

---

## 2. 产品形态与极简交互模型

### 2.1 两种主形态（拒绝 IDE 味与多余隔离层）

1. **Bunny 模式（默认态：窄竖条 ~460×780）**
   - 用户打开只看到一条干净的连续主对话，直接“许愿”聊天，不面对会话列表、项目管理器、工作区下拉或工具面板。
   - **顶栏**：Bunny 头像 + 人话状态（如“正在起草初稿 / 后台处理中 / 等你决定”，禁工具黑话）、展开看板按钮、切换/打开 MiniApp 入口、设置；关闭窗口仅退出 Shell，Core 托盘常驻。
   - **展开看板**：只包含三个区域——**正在做**（后台任务与进度）、**抽屉**（产物与交付收纳处）、**小程序**（按用途/最近使用的 MiniApp 入口），以及极简设置。

2. **MiniApp 细节施工态（精简两栏）**
   - 只有需要细节施工（磨文档、理看板、看数据、调页面等）时，点顶栏切换入口或直接点开 MiniApp 进入施工态：**右侧展开 MiniApp 正经侧边栏，左侧聊天前台切换为绑定该 MiniApp 的细节 Agent**。
   - **每个 MiniApp 对应 1 条干净的连续上下文**——不强拆“对象层”、不切文件就强制翻篇、不搞反人类的跨对象禁令；聊长了自然走自动换段 + 纯净归档，想主动清空随时点「翻篇」。
   - **零中转直连、不污染 Bunny 主线**：细节 Agent 配置为 `worker-lite + 仅挂载该 MiniApp 自己的 MCP`（用户可在 UI 临时增减插件，换段生效），一跳直连右侧页面；几十轮施工细碎过程不灌入 Bunny 主上下文。
   - **切回 Bunny**：不做繁琐弹窗或复杂结算机；MiniApp 产物归入抽屉，Bunny 仅保留轻感知或按需检索纯净归档。
   - **后台通知不打断**：在施工态时，Bunny 后台完成/失败/审批请求以顶栏轻角标或非阻塞横幅提示，切回 Bunny 集中处理。

### 2.2 角色与四级模型配置

| 角色 | 职责 | 插件/MCP 策略 | 模型设置 |
| --- | --- | --- | --- |
| **Bunny** | 主线理解、拆解、派活、汇报、收口 | 上游 Coordinator 工具集（不含业务插件） | 独立配置（主模型） |
| **Planner** | 复杂/模糊/大范围任务的只读调研与方案拆解；简单明确小事不绕 Planner | 只读工具，0 插件 MCP | 独立配置（可配强推理模型） |
| **Worker** | 真正落地执行（`worker-lite` 默认；按需点菜挂插件，极少需 `worker-full`） | 默认 0 插件；**支持 Bunny 派活时按次动态点菜 `mcpServers`** | 独立配置（施工主力模型） |
| **MiniApp 细节 Agent** | 绑在具体 MiniApp 上与人并排施工 | `worker-lite` + 仅该 App 自己的 MCP（UI 可调，换段生效） | **默认继承 Worker 模型**，支持单独覆写 |

### 2.3 换段与纯净 History 归档

- **触发时机**：手动点「翻篇」或上下文满窗自动换段（带轻量提示）。
- **归档内容**：自动生成纯净可检索 History，**仅保留用户原话 + Bunny/Agent 最终答复**（附时间戳、来源主线/App、产物指针），彻底剔除工具调用 JSON、MCP 往返、重试日志与中间推理。
- **使用方式**：Bunny 与细节 Agent 在用户提起旧事时自动检索；前台无常驻会话列表，仅在展开态/搜索中提供极轻的按需历史查看入口。

### 2.4 零负担本地文件与目录处理

- 默认运行在独立沙箱（`<dataDir>`），无项目管理器。
- 需要碰本机文件或目录时直接拖入对话框即可使用：
  - **Git 代码仓库**：后台修改默认走独立 **Git Worktree** 隔离，不冲脏用户当前分支；
  - **普通文件/非仓库目录**：不静默覆盖或删除原文件（修改走副本/diff，落盘原路径前明确确认）；
  - 常用目录可在设置页「访问中的文件夹」中管理或一键撤销。

### 2.5 权限、问卷与设置页

- 主线、后台 Worker、MiniApp 三方权限/问卷统一进入内嵌卡片队列（说明“谁、对什么、做什么”），同类短时间合并防刷屏；可重试错误先自动重试再请求人工介入。
- 设置页极简 4 组：① 模型与密钥（BYOK）② 小程序与插件连接 ③ 文件访问授权 ④ 外观、运行方式（托盘常驻）与数据/历史（明确无遥测）。

---

## 3. 总体架构与硬工程约束

```mermaid
flowchart LR
  subgraph Shell["Electron Shell（可关闭，持有 owner token）"]
    UI["Renderer: 窄竖条 Bunny / 看板 / 两栏施工态"]
    IPC["Electron Main Process IPC Proxy"]
    MV["MiniApp WebContentsView（每插件独立 partition）"]
    PL["miniapp preload: window.mcode.miniapp"]
    UI <-- IPC --> IPC
    MV --- PL
    PL <-- IPC --> IPC
  end
  subgraph Core["Tiny Core（Node sidecar，常驻，ELECTRON_RUN_AS_NODE=1）"]
    API["HTTP + SSE API（ipc.json + owner token）"]
    GW["MiniApp Gateway: agent 网关 / 授权 / 回环凭据"]
    HOST["Runtime Host: createLocalRuntimeHostV2 → CliService"]
    BUN["Bunny 主线 + Spaces + Planner/Worker + 纯净归档"]
    SUP["MiniApp Supervisor（上游）"]
    HOST --> BUN
    HOST --> SUP
    GW --> HOST
    API --> HOST
    API --> GW
  end
  APP["MiniApp Node 进程 127.0.0.1:port"]
  IPC -- HTTP/SSE --> API
  IPC -- HTTP --> GW
  SUP -- spawn + IPC --> APP
  MV -- "HTTP/WS + 每次运行凭据" --> APP
  BUN -- "MCP over HTTP (via Worker/Detail Agent)" --> APP
```

### 强制工程约束（开工前钉死）

1. **统一 Electron Node ABI**：无论开发期还是发布期，Core 统一通过 `ELECTRON_RUN_AS_NODE=1` 由 Electron 可执行文件启动，保证上游 MiniApp runner 的 `process.execPath` 假设成立，且彻底避免 Windows 下 `better-sqlite3` 的系统 Node / Electron ABI 冲突。
2. **owner token 锁死在 Electron 主进程**：Core 的 `ipc.json + owner token` 仅由 Electron 主进程持有；UI Renderer 与 MiniApp preload 一律经主进程 IPC 代理转发 Core API/SSE，owner token 与 MiniApp launch 坐标（origin/port）绝不进入任何 Renderer。
3. **回环鉴权零漏网（U2 / U3）**：
   - U2 在 `host-runner.ts` 中对 `node:http` 的 **`request` 与 WebSocket `upgrade` 事件**同时校验并剥离每次运行凭据，并强制 `Host` 头白名单（仅 `127.0.0.1` / `localhost`）；
   - Shell 侧 `session.webRequest.onBeforeSendHeaders` 注入凭据时严格锁死精确 `http://127.0.0.1:<port>/*`，禁止子请求跨域泄露凭据；
   - U3 为 MCP endpoint 附带鉴权头；进程重启即轮换凭据，旧页 401 自动重载。
4. **独立数据目录与零遥测**：使用独立 `MINIMAX_DATA_DIR`，绝不与 `mcode` CLI 共用（防 owner lease 冲突）；开发期使用 `H:\Temp\tiny-bunny-dev\<run>` 空目录复现；注入 noop telemetry 并设 `MCODE_DISABLE_TELEMETRY=1`。
5. **干净的上游追踪策略**：`vendor/minimax-code` 作为锁定 commit 的 git submodule，`patches/upstream/*.patch` 用 `git format-patch` 维护，配合 `scripts/sync-upstream` 自动应用与回归。

---

## 4. 上游补丁清单（目标 ≤ 8 个）

| 编号 | 位置 | 内容 |
| --- | --- | --- |
| U1 | `plugin-system/plugin/package/miniapp/validation.ts` | 对齐 3.1.x manifest 字段（`surface.window`、`agentAccess`、`agentConcurrency`、`lifecycle: background`、新 `permissions`、`/__mavis` 保留校验） |
| U2 | `service/miniapp/host-runner.ts` | 回环凭据校验与剥离（覆盖 HTTP `request` + WS `upgrade` + `Host` 校验） |
| U3 | `plugin-system/plugin/runtime/miniapp/publication.ts` | MCP endpoint 附带鉴权头 |
| U4 | `host-runner.ts` + IPC 协议 | Node 侧 `context.agent` 代理通道 |
| U5 | `bunny-composition.ts` / `assignment.service.ts` / `task-agent-binding-capture.ts` | 支持按 agent 独立模型（Planner/Worker 分离）、默认任务 agent 配置、以及 `assignment_create` 按次动态点菜 `mcpServers` 白名单 |
| U6 | `local/cli-service.ts` | 暴露 BunnyService 的 reset / setModelPreset / setPermissionMode（按需） |

---

## 5. Core API 草案

```text
GET  /v1/events?after=<cursor>        SSE：主对话流帧 + 任务状态 + 权限/问卷 + MiniApp 生命周期
POST /v1/wish                         {text, attachments[], folders[]} → 追加到 Bunny 主会话
POST /v1/turn-over                    换段并触发纯净 History 归档
POST /v1/stop                         停止主会话及全部运行中任务
POST /v1/permissions/:id              {reply}
POST /v1/questions/:id                {answers}
GET  /v1/tasks | /v1/library          正在做 / 抽屉
GET  /v1/history/search?q=...         纯净 History 检索
GET  /v1/sessions/:id/messages        只读查看任务或 MiniApp 施工会话
POST /v1/miniapps/:id/chat            发送消息到该 MiniApp 专属细节 Agent（一跳直连）
POST /v1/miniapps/:id/turn-over       该 MiniApp 细节 Agent 换段并纯净归档
GET  /v1/miniapps                     列表 + 状态
POST /v1/miniapps/:id/open|stop       返回 viewToken（仅主进程凭此换 launch 坐标）
POST /v1/miniapps/:id/bridge          message.append / agent.* / window.* 统一入口（仅主进程可调）
GET|PUT /v1/settings                  四级模型、BYOK Key、权限策略、文件夹授权、遥测开关
```

---

## 6. 里程碑规划（按期建短期作战群）

1. **M0 无头跑通与底牌实测**
   - 接入 `vendor/minimax-code` submodule + pnpm workspace + esbuild 构建 + `ELECTRON_RUN_AS_NODE=1` 统一启动；
   - 无头脚本跑通 `createLocalRuntimeHostV2` → `getBunnyRoot` → 许愿 → 派发任务并回报（空 dataDir 一条命令复现）；
   - 实测第 7 节待确认项（主会话直调 `miniapp` 能力、agent 独立模型是否被全局 `taskModel` 覆写、`.agents/skills` 发现路径、`cli` vs `desktop` capabilityProfile 差异）。
2. **M1 Core + 窄竖条 Electron 壳 + 纯净归档**
   - Core HTTP/SSE（主进程代理）、托盘常驻关窗续跑（H5）、窄竖条对话、看板（正在做/抽屉/小程序）、权限/问卷内嵌卡、换段自动纯净归档与检索（H1）。
3. **M2 能力分级 + Planner + 动态点菜**
   - 落地 `Planner`、`worker-lite`、U5（按次动态点菜 `mcpServers` + 独立模型）、能力目录注入，跑基准任务集输出 token 与成功率报告（H2、H3）。
4. **M3 MiniApp 一期（施工态 + 隔离与安全）**
   - 落地 U1–U3、`MiniAppPresenter`、两栏施工态（每 App 独立干净上下文 + 细节 Agent 默认继承 Worker 模型）、WebContentsView 隔离、preload 桥（`message`/`window`）、回环鉴权（HTTP+WS+Host）与授权卡；非 agent 类官方插件全部通过。
5. **M4 MiniApp 二期（Agent Gateway + 全矩阵）**
   - 落地 U4、Agent Gateway（页面 `agent.*` 与 Node `context.agent`，挂载 `worker-lite + 仅该 App 自己的 MCP`）、Host Connector；21 个官方插件全矩阵验收（H4）。
6. **M5 实验结论回流 Dorothy**
   - 按 H1–H5 输出真机实证报告与 Bridge 对比结论，指导 Dorothy 下一阶段决策。

---

## 7. M0 实测待确认项

1. coordinator 模式下 Bunny 主会话能否直接调用 `miniapp` 工具打开小程序，还是必须通过 Core/worker。
2. 自定义 `agent.md` 中声明的 `model` 是否会被 Bunny 全局 `taskModel` 覆盖（决定 U5 对 Planner 独立模型的补丁范围）。
3. 工作区技能（`.agents/skills`）在任务会话中的发现路径与 `capabilityProfile`（`cli` vs `desktop`）工具上限差异。
