# M5 · Tiny Bunny 实验总结与 Dorothy 架构回馈

**结论：桌面运行、进程续接和 MiniApp 宿主兼容性已有本地实证；真实编排质量、成本收益和长期使用体验仍未定论。** M0–M4 已合入 `main`。M5 主体汇总截至 PR #6 的阶段记录和源码，不把离线执行器的输出计作模型回答；文末第 6 节增补了接入 OpenAI 兼容自定义 BYOK 后的首批在线实测记录。

## 1. 交付顺序

| 合入 | 交付 | 可复核证据 |
| --- | --- | --- |
| #1 · M0 | 无头启动托管运行时，确认桌面宿主可用 MiniApp、全局任务模型会覆盖角色声明、数据目录隔离不等于外部技能源隔离 | [运行时探针](m0-runtime-findings.md) |
| #2 · M1-UI | 单主线窄窗、展开看板和两栏细节态；面向用户的状态文案与共享界面契约 | [交互设计](../design/tiny-bunny-design.md)、[界面](../../packages/renderer/src/) |
| #3 · M2 | 四类角色、能力目录、独立模型与 U5 派发快照 | [六组离线检查及在线基准](../../packages/core/src/m2-verify.ts) |
| #4 · M1 Core/Shell | 把界面接到独立 Core；HTTP/SSE、托盘、审批、换段归档和检索 | [Core 检查](../../packages/core/src/m1-server-verify.ts)、[H5 回归](m3-miniapp-matrix.md) |
| #5 · M3 | U1–U3、隔离视图、弹窗、确认后追加草稿；13 个非 Agent 样本 | [一期矩阵](m3-miniapp-matrix.md) |
| #6 · M4 | U4、Agent Gateway、3.1.4 读取授权；补齐 8 个 Agent 样本并重跑全量 21 个 | [二期矩阵](m4-miniapp-matrix.md) |

## 2. 五项假设：已经证明什么，还缺什么

> **历史阶段注记与 SSOT 对齐说明**：本报告是截至 M5（PR `#6` 合并后）的阶段实验快照，未涵盖后续合入的 UI Phase 0–2、M-S1a–M-S3 及设计评审修复波（WP-A1–WP-UI-4 / WP-G / WP-Z）。本表按 M5 的验收问题分组，将 [设计文档（SSOT）](../design/tiny-bunny-design.md) 中的 H2（底座编排）与 H3（按角色配置模型与按任务选择 MCP 节省 token）的派发/成本证据合并在下方 H2 讨论，并在下方 H3 单列每个 App 的上下文隔离。**凡本报告与 [tiny-bunny-design.md](../design/tiny-bunny-design.md) 的假设编号或定义存在差异之处，一律以 `docs/design/tiny-bunny-design.md`（SSOT）为准**；SSOT 中 H3 的 token 成本判据并未取消。

| 验收问题 | 离线 / 本地真机证据 | 仍需验证 |
| --- | --- | --- |
| H1 · 用户能否只管一条主线？ | 窄窗与两栏细节态可切换，展开看板不引入常驻会话列表。阶段 UI 文案扫描未发现目标黑话。M1 Core 13/13 组通过；PureHistory 按段提取用户原话与最终答复，排除工具过程，覆盖写入失败和尾行修复；Electron 回归可检索旧段。 | 连续两周真实使用，记录找不到交付物、必须手动管理会话或需要回看原始工具过程的次数。文案扫描不代表认知负担已下降。 |
| H2 · 四级能力与按次派发是否可控、划算？ | M2 离线 6/6 组通过，含 SQLite 冻结定义回读。Bunny 协调、Planner 只读、Worker 默认轻量、App Detail 默认继承 Worker 模型并只挂本 App 的 MCP；覆盖角色边界、App 隔离与换段、目录与路由、独立模型、默认执行者、动态 `mcpServers`。 | 用真实 BYOK 跑 `--m2-bench`，记录实际派发对象、输入/输出 token、缓存读取量、耗时、完成情况与产物质量；测主线回报和多步编排。不能把静态工具减少折算成节省比例。 |
| H3 · 每个 App 能否独立延续？ | `syncAppDetailAgents` 按配置指纹同步 `app-<id>`；Core 分开维护主线及各 App 对话，插件调整换段生效，不按文档强制翻篇。M4 实机重开后 `DetailState.draft` 的 27 字符草稿完整恢复，未自动发送。 | 同时处理多个 App 和后台任务，跨多次换段、重开及长对话核对引用、产物找回与串线情况；草稿恢复不等于模型长期记忆准确。 |
| H4 · 3.1.x 扩展面是否可用？ | 21/21 样本通过宿主冷启矩阵；U2/U3 回环鉴权、U4 Node IPC、Page HTTP/SSE 10/10 组、`cq-viewer` 的 3.1.4 `session.read` 及 Electron 隔离与弹窗均有实测。下节列出例外。 | 配置真实 BYOK，补测多轮、真实工具与云端生成；视频需另备运行依赖。离线协议闭环不是每个插件业务功能全通过。 |
| H5 · 关窗会不会丢工作？ | 托盘常驻开启时，关窗后 Core PID 不变；重开按 `afterCursor` 恢复，实测补播 4 条事件并检索到历史。`ownerToken` 未进入界面，细节草稿仍在；显式退出后实测无残留 Electron 进程。 | 在真实长任务、网络中断和审批等待中重复关窗/重开。已验证的是同一 Core 存活期间的续流，不外推为崩溃后无限重播。 |

### 21/21 的分母与例外

- **页面层**：官方样本仓的 20 个插件加 `hello-miniapp` 示例，按 `agentAccess` 分为 13 + 8。全部逐一冷启，未带凭据的页面请求为 401，带凭据为 200 且首屏非空，停止后吊销。M3 与 M4 有重叠，不累加样本数。
- **工具层**：8 个受管 MCP 端点均核查鉴权和泄露边界，受测配置与日志未见明文回环凭据。7 个完成 `tools/list`，其中 6 个调用只读工具。`minimax-video` 页面照常 200，但离线无密钥、视频依赖尚未就绪时，MCP 处于 setup-mode：未认证 401、认证后 503。不能记作第 8 个成功列举工具的端点。
- **Agent 层**：矩阵内 4 个追加 HTTP 活体探针，另 4 个检验声明和冷启。真实 runner 子进程配确定性执行器验证 `context.agent`、排队、审批、问卷和取消；页面另验授权、跨插件拒收、刷新取消及会话槽回收。生产缺执行器时返回 `AGENT_UNAVAILABLE`。当前[在线执行分支](../../packages/core/src/server/core-state.ts)对外部问卷 `answer` 返回结果未知，不能靠填密钥消除，也不应自动重试。
- **桌面层**：抽样验证独立 `WebContentsView` 分区、跨源导航拦截、逐次确认后只写草稿，以及 `timezone-guard`、`repo-xray` 弹出和回嵌。未声称 21 个页面逐项人工验收。数据目录对照只覆盖被追踪文件；M4 会话子树快照有截断，详见[原始统计](m4-miniapp-matrix.md)。

## 3. 上游补丁维护清单

固定基线：`MiniMax-AI/minimax-code @ 83d6ef8`。按文件名顺序应用；U5 先于 U1–U4 交付不改变重放顺序。

| 补丁 | 触达边界与职责 | 升级时不可丢的行为 |
| --- | --- | --- |
| [0001 · U1](../../patches/upstream/0001-u1-miniapp-manifest-3-1.patch) | manifest 校验、类型、候选、发布及宿主视图透传 `surface.window`、`agentAccess`、`agentConcurrency` | 保留 `on-demand` 运行策略；拒收虚构的 `permissions`、越界值及 `/__mavis` 保留路由；授权变化不得沿用旧进程。 |
| [0002 · U2](../../patches/upstream/0002-u2-miniapp-loopback-auth.patch) | 父进程、runner、Supervisor 与内存凭据表；守卫处理 HTTP、WS upgrade 和 CONNECT | 导入插件前安装；校验 Host、剥离三种请求头视图，探测守卫而非只看 TCP。进程换代旧凭据失效。 |
| [0003 · U3](../../patches/upstream/0003-u3-miniapp-managed-mcp-auth.patch) | publication 绑定受管身份，MCP 连接池解析运行配置时临时加头 | 插件、进程代际、origin 必须一致；跨源重定向保护。不得序列化进 `configJson` 或改动普通 MCP。 |
| [0004 · U4](../../patches/upstream/0004-u4-miniapp-context-agent.patch) | `agent-ipc`、runner、父进程与 Host Connector 共享预算；Node 代理对接 Core Gateway | 仅 `session.run` 暴露客户端，启动期不可调用；16 个普通请求槽与 16 个独立审批回复槽分开，退出收回在途请求。页面桥由本仓维护。 |
| [0005 · U5](../../patches/upstream/0005-u5-agent-model-and-dynamic-mcp.patch) | 任务工具、角色模型选择、派发、会话绑定捕获、SQLite 存取与后续轮次读取 | `mcpServers` 缺省继承、空数组禁用、指定列表按名冻结；复验目标角色模型不被全局任务模型覆盖。 |

Windows 检出遵守 [`.gitattributes`](../../.gitattributes) 的 `*.patch text eol=lf`。升级后在干净副本执行 `pnpm run sync:upstream`、再次同步、`pnpm run sync:upstream:check`，确认五张均为已应用，再重建原生模块、检查类型、全量构建和回归。检查模式也接受尚可应用的补丁，不可替代实际同步。

[Core 构建](../../scripts/build-core.mjs)分为 6 个共享入口和 3 个独立入口：`quickjs-worker`、`browser-program-worker`、`host-runner` 单独打包、关闭拆包并保留真实 `import.meta.url`，避免入口判断失效。统一用 Electron 的 Node 模式启动 Core；Electron 升级后重建 `better-sqlite3`，不能只验证系统 Node 能加载。

## 4. 给 Dorothy 的取舍

对照 Dorothy 自身的产品说明与阶段二外部 App Bridge 设计，以下是架构比较，不是 Dorothy 的实机验收结果。

| 维度 | Tiny Bunny | Dorothy |
| --- | --- | --- |
| 谁负责连续性 | 单入口 ADE；Core 托管 `local-runtime-v2`，Bunny 组织任务，每个 App 有独立细节对话 | Personal Agent；自身 Core / Life Loop 维护长期身份、事件与约定，调用外部 ACP 底座执行推理 |
| 桌面桥 | Electron 主进程代理私有 HTTP/SSE，界面只消费可展示状态；MiniApp 在独立视图运行 | Core 与客户端按实例、快照和游标协调；桌面连接不应成为调度前提 |
| 页面桥 | 为兼容既定规范，页面经 `window.mcode.miniapp`，Node 经 `context.agent`；Gateway 统一管授权与会话 | 标准 MCP Apps 优先，外部 TS Bridge 按来源和视图可选授权；展示不要求接桥，不开放任意 Agent 生命周期或主队列写入 |
| 历史语义 | 用纯净文本索引找回旧段，不默认把施工过程塞回主线 | 保留分支、来源与封存事实；纯净投影可以辅助检索，不能取代约定出处和合入证据 |

**建议回流的是五项可复验的工程约束：**

1. **常驻 Core、可拆 Shell**：关窗和退出分别验收。正常重连按游标补读；换实例或游标缺口先取快照，未发送的草稿不重放为命令。
2. **纯净换段归档**：原话与最终答复单独索引，保留来源；写入成功再推进状态。工具轨迹不做默认召回材料。
3. **U2/U3 回环凭据零落盘**：按进程代际签发、临用注入、停机吊销。此结论仅限 MiniApp 回环凭据，不包含用户保存的 BYOK 或 Core 私有发现文件。
4. **独立 `core-contract`**：把宿主私有契约和渲染层公开数据分开；只给页面获准动作，不交付全局凭据。用实际跨进程返回值和事件验证，不能只靠类型声明。
5. **按次动态点菜**：按任务冻结所需 `mcpServers`，保留无插件基线；可迁移的是选择语义和审计证据，不是强制 Dorothy 改用 Bunny 或给所有页面开放会话读取。

**不反向搬入 ADE**：复杂 Reflex 引擎、主动超时牵挂、深度做梦与印象系统、长期人格认知及完整分支治理。Tiny Bunny 只需让用户知道任务在做什么、何时要决定、成果在哪里。

## 5. 下一轮怎么补证

按 [验证指南](../verification.md#optional-online-checks-billable)的在线步骤先做一次真实许愿，再跑三例 `--m2-bench`。只有两例简单任务构成轻量与全量对照，复杂例用于观察是否先规划再执行。固定模型、插件清单和输入规模，多次独立运行；核对 `skipped`、实际派发角色、产物内容和失败原因。`succeeded` 只表示无未结派发且有助手文本，不是产物质量评分；`durationMs` 为整例耗时，不是首 token 延迟。失败记录里的零 token 不作节省证据。补齐在线问卷、视频依赖与长期使用观察后，再判断是否值得推广。

## 6. 首批在线 BYOK 实测记录（OpenAI 兼容本地网关 `flash` 模型）

接入自定义 OpenAI 兼容端点后，通过本地 OpenAI 兼容网关的 `flash` 模型完成了首批 4 组在线实测（数据均取自隔离数据目录下 `local_runtime_token_usage` 实落账单，已按安全规范脱敏，不含本机路径、主机端口或凭据）：

| 实测场景 | 实际参与角色 | LLM 调用次数 | 耗时 | Input Tokens | Output Tokens | Cache Read Tokens | 实测观察与交付结果 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 极简任务（`worker-lite` 配置） | `bunny` | 3 | 17.6s | 46,816 | 1,107 | 92,574 | 成功生成核对文件并直接交付。 |
| 极简任务（`worker-full` 基线） | `bunny` + `worker-full` | 15（14 + 1） | 125.3s | 40,132 | 11,902 | 718,068 | 文件生成后子任务触发真实读取权限确认卡；无头脚本未批复导致子任务超时，Bunny 仍自主核验完成并交付。 |
| 复合任务（`planner` + `worker-lite`） | `bunny` + `planner` | 13（8 + 5） | 156.1s | 36,435 | 20,952 | 453,488 | 实证 Bunny 读到能力目录并派发 `planner`；`planner` 实测仅开放只读工具（`read`/`grep`/`glob`/`web_fetch`，无 shell/写工具），在 150s 超时前未进入下一步执行阶段。 |
| MiniApp 隐藏会话（`app-momo-collab`） | `app-momo-collab` | 1 | 3.99s | 14,418 | 127 | 0 | 真实返回预期文本；首包输入（14.4k）显著轻于 `worker-full` 基线首包（19.0k）。 |

**边界说明（不夸大结论）**：

- 上述 4 组仅构成单次、单模型（本地网关 `flash`）的首批在线实证，证实了自定义 OpenAI 兼容 BYOK 通路、能力目录驱动的 `planner` 只读派发、权限卡真实触发以及 MiniApp 隐藏会话的轻首包收益；
- 复合任务受限于 150s 超时窗口与单次无头审批缺失，尚未跑完 `planner` → `worker-lite` 的完整接力交付；
- 多轮长任务稳定性、多模型/跨批次成本方差、交互式审批与问卷闭环、以及云端插件/媒体生成能力仍待后续继续补测，当前不据此得出全面降本或可推广定论。
