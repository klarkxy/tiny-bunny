# W6 · 发布前全链路终验报告

> **历史快照注记**：本报告记录的是 `main @ 7265140`（2026-12-29）时期的 W6 终验快照，当时上游补丁集为 `7/7`（`0001-u1` ～ `0007-u7`，尚未合入 `0008-u8-host-tool-contribution.patch`）。此后仓库已陆续合入 UI Phase 0–2、M-S1a–M-S3（统一 Workers 与轻量 Swarm v2）以及设计评审修复波（WP-Z / WP-D / WP-A1–A3 / WP-B / WP-E / WP-G / WP-C / WP-UI-1–4）；例如下文第 5、6 节列出的「SSE 过期游标（`410`）桌面主事件流自动快照重同步」限制已在 WP-D 与 WP-UI-1 中完成实装。当前最新架构、API 与约束请以 [tiny-bunny-design.md](../design/tiny-bunny-design.md) 与 [swarm-v2-and-workers.md](../design/swarm-v2-and-workers.md) 为准。

**结论：针对 2026-12-29 收敛后的双形态主链路验收范围，离线全量验证矩阵（12 个 Core 套件 + 5 个 MiniApp/Shell 套件 + 14 个 Electron 单测 + 静态与活体生产隔离门禁）与单端点真实模型 6 步验证已在统一基线 `main @ 7265140` 全部通过。** 真实模型验收期间暴露并即时修复了 1 项外部 wake-turn 忙碌状态同步缺陷（PR `#67`）；原 `#38` 清单中的协作对比基准测量、同一交付物经抽屉带入 MiniApp 的桌面一体化路径、桌面 SSE 过期游标自动快照重同步、云端 OAuth、跨平台 OS 沙箱后端及两周日常使用观察，均在第 6 节逐项明确标注为未测项或范围收敛项，不外推结论。

---

## 1. 验收基线与环境

| 项目 | 实测基线 |
| --- | --- |
| 验证提交 | `7265140a4cd50c9bb82467c72f18ce5e0e1076bd`（`main @ 7265140`，含 W0–W5 全部重构与 `#67` 热修） |
| 上游 Submodule | `vendor/minimax-code @ 83d6ef829e74471eef2ab0adfac9fad361c71967` |
| 上游补丁 | `7/7`（`0001-u1` ～ `0007-u7`，`pnpm run sync:upstream:check` 全 `[ok]`） |
| MiniApp 样本基线 | `MiniMax-AI/MiniMax-Code-MiniApps @ 62773d1`（20 个官方插件 + `hello-miniapp` 示例） |
| 构建与运行环境 | Windows desktop、Node `v26.10.0`、pnpm `11.7.0`、Electron `42.11.18`（Core 统一以 `ELECTRON_RUN_AS_NODE=1` 运行） |
| 数据隔离纪律 | 所有离线与真模型运行均使用独立一次性临时目录，未写入系统 `~/.minimax` 或用户正式桌面数据目录 |

---

## 2. 构建、单测与生产隔离门禁

| 检查项 | 命令 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| 上游补丁校验 | `pnpm run sync:upstream:check` | PASS | `7/7` 补丁已应用，无越界脏文件 |
| TypeScript 类型检查 | `NODE_OPTIONS=--max-old-space-size=4096 pnpm run typecheck` | PASS | 3 个 TS 工程（root / electron / renderer）零错误 |
| 全量生产构建 | `pnpm run build:all` + `pnpm run build:electron:verify` | PASS | Core 19 入口、Renderer Vite 产物、Electron 生产包与独立 verify 入口分离输出 |
| Electron 单元测试 | `pnpm --filter @tiny-bunny/electron test` | PASS | `14/14` 通过（含 `CoreManager` 探活/重试、生产 CLI/环境变量拦截、拒连 verify Core） |
| 生产隔离静动态门禁 | `pnpm run verify:electron-isolation -- --require-runtime` | PASS | `ok: true`，`untestedChecks: []`；静态扫描 Electron 33 项 + Core 6 项禁用符号全清零；动态拒收 `--verify*`/`--offline*` 等 8 种参数与 `--offline` Core 启动；投毒环境变量下 `coreEntryHijackBlocked: true`、离线执行器返回 `503 runtime_unavailable` |
| Renderer 生产包扫描 | 扫描 `dist/renderer/assets/index-*.js` | PASS | 零命中历史 mock / 废弃接口 / 验证测试标记（`mockShell`、`mockThreads`、`configure-provider`、`custom-openai`、`/v1/wish`、`verify-h5`、`set-key`、`remove-key`） |

---

## 3. 离线全量验证矩阵（单 SHA `7265140` 串行全过）

### 3.1 Stage 1 · Headless Core 套件（12/12 PASS）

| 套件 | 命令 | 结果 | 覆盖重点 |
| --- | --- | --- | --- |
| M0 | `pnpm run smoke:probe` | PASS | 独立数据目录启动、Electron vs CLI 宿主差异、模型优先级与技能发现 |
| M1 Core | `pnpm run verify:m1-core` | PASS（26 组） | HTTP/SSE、状态投影、审批/问卷卡、换段归档、自动 Pure History 归档与 `/v1/history/query` / `/context` / `DELETE`（`#39`/`#42`）、事件日志压缩与尾行修复 |
| P1-A 账号与协议 | `pnpm run verify:p1-account` | PASS（7 组） | `token_plan` / `minimax_api_key`（按量付费）双模型源、4 协议 BYOK 端点、OAuth 生命周期与凭据零泄露 |
| P1-B 安全与沙箱 | `pnpm run verify:p1-security` | PASS（6 组） | 权限模式切换、允许/拒绝规则、沙箱配置与 `~/.minimax` 零触碰隔离 |
| P1-C 聊天与命令 | `pnpm run verify:p1-chat` | PASS（7 组） | 对话发送路径、有效斜杠指令、忙碌状态守卫与压缩请求转发（流式排队与消费见 `verify:w2-queue`） |
| P1-D 扩展治理 | `pnpm run verify:p1-extensions` | PASS（6 组） | MCP/Skill/Plugin 生命周期、单开关权威源（`#49`）与非插件独立连接隔离 |
| P2-E 窄桥能力 | `pnpm run verify:p2-bridges` | PASS（7 组） | Cron V2、Hooks、Session/Turn Diff、分层 Memory 与沙箱违规窄桥（`U6`） |
| M2 角色与动态点菜 | `pnpm run verify:m2` | PASS（11 项） | 四级角色与 MiniApp 细节 Agent 隔离、SQLite 冻结定义回读、独立模型、按次 `mcpServers` 动态点菜（`U5`）、Space `context.md` 隔离（`#41`）与默认关闭 Memory 守卫（`#40`） |
| W0 派发可靠性 | `pnpm run verify:w0-reliability` | PASS（5 组） | 后台派发状态同步、返工与重启后可查询性、异常恢复与 `U7` 可靠性热修 |
| W2 角色与协作 | `pnpm run verify:w2-roles-collab` | PASS（4 组） | Bunny / Planner / Supervisor / Worker / Verifier 协作边界、并行 Worker、Verifier 返工与更换 `task_id`（MiniApp 细节 Agent 隔离见 `verify:m2`） |
| W2 看板、产物与只读 | `pnpm run verify:w2-board-artifacts` | PASS（4 组） | `>50` 任务与同名 Space 隔离（`#29`）、统一产物抽屉（`#50`）、看板子会话只读守卫（`#33`）与重启持久化 |
| W2 原生单队列 | `pnpm run verify:w2-queue` | PASS（8 组） | 忙碌排队、编辑/重排/删除、唤醒回报与 Group 6C 外部 wake-turn 忙碌状态边界（`#67`） |

### 3.2 Stage 2 · MiniApp 样本（`62773d1`）与 Electron Shell 套件（5/5 PASS）

| 套件 | 命令 | 耗时 | 结果 | 关键证据 |
| --- | --- | --- | --- | --- |
| M3 Core | `pnpm run verify:m3-core` | 21.3s | PASS | 21 份 manifest 校验 + 4 类负例拒收、U2 HTTP/WS/Host 回环鉴权、U3 受管 MCP 鉴权、13 个非 Agent 样本冷启 |
| M4 Core | `pnpm run verify:m4-core` | 27.0s | PASS | U4 Node `context.agent` IPC、页面 HTTP/SSE 网关、3.1.4 会话读取授权、21/21 官方样本冷启矩阵全过（`minimax-video` 离线无密钥按预期呈现 `setup-mode-503`，页面 `200`） |
| H5 Shell | `pnpm run verify:electron-h5` | 3.9s | PASS | 真实关窗后 Core PID 与托盘存活、重开按 `afterCursor` 无损补播 19 条事件、`ownerTokenIsolated: true`、历史检索与定位匹配 |
| M3 Shell | `pnpm run verify:m3-shell` | 13.4s | PASS | 独立 `WebContentsView` 分区、跨源导航拦截、逐次确认写草稿、`timezone-guard` 与 `repo-xray` 弹出/回嵌 |
| M4 Shell | `pnpm run verify:m4-shell` | 7.7s | PASS | `cq-viewer` 3.1.4 会话只读、页面 `agent.run` / 取消 / 刷新自动中止、跨插件拒收；Core 保持运行时，关窗重开后恢复 27 字符草稿并回填输入框 |

---

## 4. 真实模型端到端验收（2026-12-29 双形态主链路）

在完全隔离的一次性数据目录中启动生产构建 `dist/core/core-daemon.js`（健康检查确认 `verifyBuild: false`），通过环境变量向 OpenAI 兼容 BYOK 端点配置 `deepseek-v4.1-flash`（配置文件仅存 `${ENV_VAR}` 占位符，零明文密钥落盘），以 `default` 权限模式完整跑通 6 步真实模型闭环（总耗时 `3m14s`，全部断言通过）：

| 步骤 | 验收项（对齐 2026-12-29 定位） | 实测结果 | 可复核观察 |
| --- | --- | --- | --- |
| 0 | 生产 Core 启动 + 连通性测试 + 四级模型绑定 + 目录授权 | PASS | `verifyBuild: false`，连通性探测 `200 ok: true`，授权工作目录 `read-write`，权限模式 `default` |
| 1 | 许愿 → 后台任务派发 → 真实权限审批卡 → 模拟关窗续跑与 SSE 无损补播 | PASS（108.2s） | Bunny 派发 `worker-lite` 创建发布清单并执行命令校验；期间真实触发 2 张 `permission` 审批卡（`worker-lite` bash 与 `Bunny` bash），审批均返回 `204`；主动断开 SSE 模拟关窗，后台任务完成后触发回报 wake turn（`#56` + `#67` 实测捕获 `bunny.status` 准确进入忙碌态并自动收口）；重连 SSE 从 `afterCursor` 无损补播 29 条事件（含 `message.delta` / `task.changed` / `card.changed` / `status.changed` / `notice.changed` / `library.added` / `message.upsert`） |
| 2 | 看板任务详情 + 交付物抽屉系统打开（`#50`）+ 子会话只读守卫（`#33`） | PASS | 磁盘实落 `w6-release-plan.md`（含 3 条核心要点）；`GET /v1/artifacts` 检出交付物且 `POST /v1/artifacts/:id/open` 返回 `200`（`mode: "system"`, `authorized: true`，校验边界并返回打开参数）；`GET /v1/sessions/:id/messages` 返回 `200`（3 条消息），伪造直写 `POST /v1/conversations/:id/messages` 被严格拦截返回 `403 SESSION_READ_ONLY` |
| 3 | MiniApp 打开 + 独立细节 Agent 多轮修改 → **零污染 Bunny 主线** | PASS（8.4s） | 独立打开官方 `hello-miniapp`，与专属细节 Agent 完成 2 轮连续打磨并产出精简 Markdown 检查项；前后核对 Bunny 主线消息数严格保持 `3 → 3`（零串线、零污染）。注：本步骤与步骤 2 分别验证了抽屉系统打开与独立 MiniApp 细节对话，未将步骤 2 的交付物通过抽屉 `mode: "miniapp"` 携带 `artifactId`/附件自动传入 MiniApp（详见第 6 节） |
| 4 | 人工携带结论交回 Bunny + 返工一轮落地磁盘 | PASS（44.1s） | 将步骤 3 定稿结论随请求交回 Bunny（`200`，零误报 `409 CONVERSATION_BUSY`）；Bunny 调度原任务完成返工，磁盘 `w6-release-plan.md` 实测新增第 4 节「安全与回滚预案」及 MiniApp 产出的勾选条目，原三条内容保持完整 |
| 5 | `#39`/`#42` 自动 Pure History 归档 + 中文检索/定位 + `#43` 三层存储边界 | PASS | 无需手动翻篇，以中文关键词「发布」执行 `GET /v1/history/query` 命中 8 条（Bunny 5 条 + `hello-miniapp` 3 条）；`GET /v1/history/entries/:id/context` 上下文定位返回 `200`；全量条目零 `<think>` / `<tool_call>` / `<tool_result>` / `<task-report>` / `<system-reminder>` / 令牌 / 密钥泄露；`config.yaml` 零明文密钥 |
| 6 | Core 重启持久化 | PASS | `POST /v1/shutdown` 优雅停机后重新拉起生产 Core，历史检索仍完整保留 8 条记录，角色模型配置读回一致 |

### 4.1 终验期间捕获并收口的真实缺陷

- **外部 wake-turn 忙碌状态不同步（已在 PR `#67` 修复并复验）**：首次真实模型验收在步骤 4 命中 `409 CONVERSATION_BUSY`，而快照中 `bunny.status.state` 仍显示 `idle`。根因是上游后台任务完成后注入的汇报 wake turn 仅登记了内部活跃轮次锁，未同步更新 `bunny.status` 与 `status.changed` 事件。PR `#67` 修复了状态同步与异常退出恢复，并补充了 `verify:w2-queue` Group 6C 回归用例；合并 `7265140` 后复验，步骤 1 准确观测到 wake-turn 忙碌态，步骤 4 一次通过。

---

## 5. `#43` 三层存储留存边界核对

与代码实装（[`pure-history-store.ts`](../../packages/core/src/history/pure-history-store.ts)）一致，Tiny Bunny Core 明确区分三层本地存储职责，**不对上游执行记录做破坏性物理裁剪**：

1. **上游原生运行时层（`<dataDir>/v2/`）**：完整保留上游 SQLite / 会话消息、工具调用配对与检查点，确保会话恢复与底层引擎一致性不受破坏。
2. **SSE 传输重播缓存层（`<dataDir>/events.jsonl`）**：有界滑动窗口（超过 2 倍水位线自动压缩），仅服务断线重连补播；过期游标明确返回 `410`，客户端需主动重新拉取 `/v1/snapshot`（当前桌面主事件流尚未实现收到 `410` 后的自动快照重同步，列为第 6 节已知限制）。
3. **用户纯净历史归档层（`<dataDir>/history/pure-history.jsonl`）**：白名单持久化用户原话、最终答复、后台汇报、简短终态结论、交付物引用与定位坐标；对助手输出严禁写入思考链、原始工具入参/出参、MCP 往返、流式分片、心跳或未发送草稿，用户原话按字面保留。

---

## 6. 明确未测项、已知限制与 `#38` 范围对照

为保持验证结论诚实可复核，以下项**未**在本次 W6 终验中以真实外部环境或端到端桌面交互实测，或属于按 2026-12-29 定位从原 `#38` 清单中收敛/移出的项目，均不作为已通过结论声明：

1. **原 `#38` 清单与 2026-12-29 双形态收敛对照**：
   - **已离线覆盖、未做在线实测对照**：并行 Worker、Verifier 返工与更换 `task_id` 已在离线 `verify:w2-roles-collab` 覆盖；任务状态、返工与重启后可查询性已在离线 `verify:w0-reliability` 覆盖。
   - **本次未实测 / 已移出单次终验范围**：原 `#38` 要求记录的普通 vs 协作 `Assignment` 各角色真实模型实际 Token / 输入规模 / 唤醒次数对比表，以及「父轮中止后仍有活跃子任务时重启后原生 `owner` 限制与无法续跑时的用户处置演练」，本次按 2026-12-29 收敛定位未在真实模型中开展专项基准与中断接手实测。
2. **同一交付物经抽屉直通 MiniApp 的桌面一体化路径**：本次真模型脚本分别验证了抽屉 `mode: "system"` 打开交付物（步骤 2）与 `hello-miniapp` 独立多轮细节对话（步骤 3），并通过人工携带结论文本验证返工（步骤 4）；「在真实桌面 UI 中通过抽屉以 `mode: "miniapp"` 打开同一交付物、向目标 MiniApp 透传 `artifactId`/附件并经 UI 点击『交给 Bunny』发送」尚未在真实模型下串联实测（抽屉路由与参数转发由 `verify:w2-board-artifacts` 与 `core-manager.test.ts` 离线覆盖；当前桌面 UI 点击「交给 Bunny」仅预填来源提示语，不自动带回细节助手答复或草稿）。
3. **SSE 过期游标（`410`）桌面主事件流自动重同步**：`CoreEventLog` 已在游标过期时返回 `410`，但当前桌面主事件流客户端收到 `410` 后尚未自动触发 `/v1/snapshot` 重同步，需用户刷新或重开窗口补齐状态。
4. **云端托管 OAuth 登录流**：MiniMax OAuth 与 Codex OAuth 的真实公网浏览器授权回调未执行（离线逻辑已在 `verify:p1-account` 覆盖）。
5. **跨平台 OS 沙箱执行后端**：当前终验在 Windows 桌面完成，macOS (`sandbox-exec`) / Linux (`bubblewrap`) 的真实内核级沙箱拦截未在本机实测（Core 配置契约与拒绝逻辑已在 `verify:p1-security` / `verify:p2-bridges` 覆盖）。
6. **非无头人工点击弹窗**：`verify:m3-shell` / `verify:m4-shell` 对 `message.append` 逐次确认边界使用 verify-only 编程钩子以保证无头确定性，未覆盖操作系统原生模态弹窗交互。
7. **单端点真实模型样本局限**：本次真模型验证使用单一 OpenAI 兼容 BYOK 端点与 `deepseek-v4.1-flash` 核验主链路通畅与隔离性；不构成多模型横向对比、长期降本比例定论或云端媒体生成插件（如 `minimax-video`）的端到端验收。
8. **H1 长期使用假设**：隐藏会话列表 + 抽屉/Pure History 检索在连续两周真实日常工作流中的认知负担与找回率，仍需在发布后的持续日常使用中观察统计。
