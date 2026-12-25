# M4 MiniApp 二期验证与 21/21 全量官方样本兼容矩阵

- **对应里程碑**：M4（MiniApp 二期：U4 `context.agent` + Core Agent Gateway + 3.1.4 `session.read` + 21/21 全量官方插件矩阵验收）
- **上游参考基线**：`MiniMax-Code-MiniApps`（官方 21 样本：13 非 Agent + 8 Agent；含 8 个声明 `mcpEndpoints` 的插件）
- **脱敏声明**：本文档严禁写入本机个人绝对路径、用户名、运行时会话 ID、回环凭据、`ownerToken` 或 `viewToken`；实测路径统一以 `<worktree>` / `<dataDir>` / `<samplesDir>` 占位。

---

## 1. 门禁验收总览

| 检查项 | 覆盖范围 | 预期判定 | 实测结果 | 备注 |
| --- | --- | --- | --- | --- |
| 上游补丁重放 | `0001-u1` / `0002-u2` / `0003-u3` / `0004-u4` / `0005-u5` | `sync-upstream --reset && sync-upstream && sync-upstream --check` 零误差通过 | **PASS**（exit 0） | 5/5 补丁均纯 LF（零 CRLF）、与固定 gitlink `83d6ef8` 幂等匹配 |
| 原生 ABI 与全量构建 | `pnpm run rebuild:native && pnpm run typecheck && pnpm run build:all` | 0 错误通过 | **PASS**（exit 0） | `better-sqlite3` 匹配 Electron `42.11.18`（ABI=146，Node `24.19.0`）；Core 9 entries + Renderer + Electron 0 错构建 |
| **M4-U4-Node** IPC 通道 | 真实 `host-runner` 子进程 `context.agent`（`start()` 拒收、无权限 `undefined`、全事件流、`variant: ''`、审批/子会话审批/无监听器自动拒、问卷与提前 `answer` `BUSY(session_busy)`、`AGENT_OUTCOME_UNKNOWN(retryable:false)`、`agentConcurrency=2` + `run.queued([1..8])` + 4x 满队 `BUSY(queue_full)`、`AbortSignal`、16+16 预算） | 全部断言通过 | **PASS** | 确定性离线执行器实跑；16 普通槽满时第 17 次 `models()` 拒 `AGENT_UNAVAILABLE(retryable:true)`，16 独立 `reply` 全部放行完成 |
| **M4-Page-Gateway & `session.read`** | Core 10/10 组 Agent HTTP/SSE 路由（含 `reply` / `answer` 实测、页面 `cancelAll` 不误杀 Node 运行、生产默认边界无 Key 拒 `AGENT_UNAVAILABLE`）、`cq-viewer` `session.read`、无 `session.read` 拒收、跨插件 `session_not_found`、`agent` 不可变与 `main` 别名拒收、授权持久化 `<dataDir>/miniapp-agent-grants.json`、M3 P2（累计 `message.append` 100k 返回 413 + `DetailState.draft`） | 全部断言通过 | **PASS** | 隐藏会话零进入用户 `sessions()` 与 Bunny 主线；SSE 实测收到完整事件流及 `reply`/`answer` 闭环 |
| **M4-21-Full-Matrix** 全量样本矩阵 | 21/21 官方样本冷启 + 401/200 首屏 + 8 MCP 端点 U3 鉴权零泄露 + 8 Agent 插件校验（4 个额外实测 HTTP `/api/state` / `/api/models` 活体探针 + 4 个通过 manifest `session.run` 与冷启核验）+ 停止吊销 | `21/21` 通过（`8/8` Agent + `8/8` MCP） | **PASS**（`21/21`） | 7 个 MCP 端点实连校验 `tools/list`（其中 6 个实调只读工具）+ `minimax-video` 离线 setup-mode 401/503，均零明文泄露；4 个 Agent 插件额外实测 HTTP 活体探针、4 个核验 manifest `session.run` 与冷启 |
| **M4-Shell** Electron 真机验收 | `--verify-m4-shell`（并发 `openMiniApp` 回归、`cq-viewer` `session.read` 与非对话态拒收、`momo-collab`/`hello-miniapp` 无 `session.read` 拒收、页面 `models/agents/create/run/cancel/open`、刷新自动取消在途请求释放会话槽、H5 关窗重开 `DetailState.draft` 恢复、退出自清理） | 原生退出码 0，`ok: true` | **PASS**（exit 0，`ok: true`） | 退出后自动清理临时目录，零残留 `electron` 进程 |
| **M3 / M1 / H5 回归** | `m3-verify.js` + `--verify-m3-shell` + `verify:m1-core` + `verify:electron-h5` | 全部通过 | **PASS**（全部 exit 0） | `m3-verify` 6/6（13/13 非 Agent 样本，`userMinimaxDirTouched: false`）；`--verify-m3-shell` `ok: true`；`verify:m1-core` 13/13 组通过；`verify:electron-h5` `ok: true` |
| 隔离红线 | `~/.minimax` 分独立子树配额快照（含截断标记）前后对比 + JSON 报告正则扫描 | `userMinimaxDirTouched === false` 且零敏感路径/用户名泄露 | **PASS** | 前后 5754 追踪文件 / 58 顶层条目零增删改；JSON 报告正则扫零盘符路径与用户名泄露 |

---

## 2. 21/21 官方样本全量验收矩阵

> 执行命令：`node scripts/run-electron-node.mjs dist/core/m4-verify.js --json-out <dataDir>/m4-verify-report.json`

| # | 插件 ID | 名称 | `agentAccess` | `agentConcurrency` | `mcpEndpoints` | 无凭据 HTTP | 带凭据 HTTP | MCP U3 校验 | Agent 校验（按套件实际断言） | 停止吊销 | 启动耗时 (ms) | 状态 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `ai-office` | AI 事务所 | 无 | — | 否 | 401 | 200 (4906 B) | — | — | 已吊销 | 4454 | PASS |
| 2 | `anatomy-gallery` | Anatomy 画廊 | `["session.run"]` | `4` | 是 (`anatomy-gallery`) | 401 | 200 (6918 B) | `verified`（2 tools，实调 `list_figures`，零泄露） | `/api/state` (`agentAvailable: true`) + `/api/models`（经 U4 IPC） | 已吊销 | 1060 | PASS |
| 3 | `chinese-divination` | 灵签易占 | 无 | — | 是 (`divination`) | 401 | 200 (139774 B) | `verified`（3 tools，实调 `divination_almanac`，零泄露） | — | 已吊销 | 1827 | PASS |
| 4 | `cq-viewer` | CadQuery Viewer | `["session.run", "session.read"]` | `2` | 是 (`cq-viewer`) | 401 | 200 (20869 B) | `verified`（3 tools，实调 `list_model_folders`，零泄露） | manifest `session.run` 与冷启核验（另于 Page Gateway 与 `--verify-m4-shell` 实测 `session.run` + `session.read` 全链路） | 已吊销 | 457 | PASS |
| 5 | `disk-insight` | 磁盘透视 | `["session.run"]` | `2` | 否 | 401 | 200 (7055 B) | — | manifest `session.run` 与冷启核验 | 已吊销 | 370 | PASS |
| 6 | `git-tree` | Git 提交树 | 无 | — | 否 | 401 | 200 (67661 B) | — | — | 已吊销 | 243 | PASS |
| 7 | `hello-miniapp` | Hello Mini App | 无 | — | 否 | 401 | 200 (402 B) | — | —（页面与 Gateway 均确认无权拒 `not_permitted`） | 已吊销 | 224 | PASS |
| 8 | `mcode-token-usage-board` | Token 用量看板 | 无 | — | 否 | 401 | 200 (24773 B) | — | — | 已吊销 | 235 | PASS |
| 9 | `mcode-usage-monitor` | Token 用量看板 | 无 | — | 否 | 401 | 200 (68876 B) | — | — | 已吊销 | 291 | PASS |
| 10 | `minimax-bot` | MiniMax Bot | `["session.run"]` | 默认 (`4`) | 是 (`minimax-bot`) | 401 | 200 (3376 B) | `verified`（21 tools，实调 `list_team`，零泄露） | `/api/state` (`agentAvailable: true`) + `/api/models`（经 U4 IPC） | 已吊销 | 523 | PASS |
| 11 | `minimax-photo` | MiniMax Photo | `["session.run"]` | 默认 (`4`) | 是 (`retouch-images`) | 401 | 200 (2397 B) | `verified`（14 tools，零泄露） | manifest `session.run` 与冷启核验 | 已吊销 | 1367 | PASS |
| 12 | `minimax-video` | MiniMax Video | `["session.run"]` | `1` | 是 (`openchatcut`) | 401 | 200 (1156 B) | `setup-mode-503`（未鉴权 401 / 离线鉴权 503，零泄露） | manifest `session.run` 与冷启核验 | 已吊销 | 4520 | PASS |
| 13 | `mmc-trajectory` | 会话轨迹 | 无 | — | 否 | 401 | 200 (467266 B) | — | — | 已吊销 | 725 | PASS |
| 14 | `momo-collab` | 协作 · MoMo | `["session.run"]` | `8` | 是 (`momo`) | 401 | 200 (3534 B) | `verified`（18 tools，实调 `get_overview`，零泄露） | `/api/state` (`agentAvailable: true`)；页面与 Gateway 均确认无 `session.read` 拒 `not_permitted` | 已吊销 | 285 | PASS |
| 15 | `openrouter-model-manager` | Model Manager | 无 | — | 否 | 401 | 200 (28087 B) | — | — | 已吊销 | 227 | PASS |
| 16 | `pomodoro-sit-timer` | 番茄钟 · 久坐提醒 | 无 | — | 否 | 401 | 200 (117771 B) | — | — | 已吊销 | 235 | PASS |
| 17 | `repo-xray` | 仓库透视 | 无 | — | 否 | 401 | 200 (3833 B) | — | — | 已吊销 | 257 | PASS |
| 18 | `self-drive-route-planner` | 自驾规划 | 无 | — | 是 (`route-planner`) | 401 | 200 (13295 B) | `verified`（15 tools，实调 `map_open`，零泄露） | — | 已吊销 | 510 | PASS |
| 19 | `timezone-guard` | A/时差保安 | 无 | — | 否 | 401 | 200 (10616 B) | — | — | 已吊销 | 580 | PASS |
| 20 | `workflow-console` | Dynamic Workflow Console / 动态工作流控制台 | 无 | — | 否 | 401 | 200 (5023 B) | — | — | 已吊销 | 956 | PASS |
| 21 | `xinyu-daily` | 心屿 | `["session.run"]` | `1` | 否 | 401 | 200 (15236 B) | — | `/api/state` (`companion.available: true`) | 已吊销 | 236 | PASS |

---

## 3. Mago 实测输出摘要

- **执行日期**：2026-12-26（UTC `2026-12-25T22:23:17Z`）
- **Node / Electron ABI**：Electron `42.11.18`（ABI=146，内置 Node `v24.19.0`，`ELECTRON_RUN_AS_NODE=1`）
- **Core M4 套件退出码与统计**：exit `0`，`allPassed: true`，`passedCount: 4` / `failedCount: 0`（`m4-u4-node-ipc`、`m4-page-gateway-and-session-read`、`m4-21-full-matrix` 21/21 + 8 MCP + 8 Agent、`m4-isolation-minimax-dir` 全部通过）；JSON 报告经正则扫描确认零盘符绝对路径与用户名泄露。
- **Electron `--verify-m4-shell` 退出码与摘要**：exit `0`，`ok: true`；覆盖 `concurrentOpenSafe: true`、`cq-viewer` `session.read`（对话内 `listCount: 2` 且 `byIdMatches: true`，非对话态拒 `not_permitted`）、页面 `models(7)`/`agents(7)`/`create`/`run`（8 帧事件流）/`open`/`cancel`（`resolved:aborted`）、页面 reload 自动取消在途请求（`activeBeforeReload: 1 -> activeAfterReload: 0`，重载后同会话续跑 `finished`）、`momo-collab` 与 `hello-miniapp` 无 `session.read` 拒 `not_permitted`、H5 关窗重开 `DetailState.draft`（27 字符）完整恢复；退出后自动清理临时目录且零残留 `electron` 进程。
- **M3 / M1 / H5 回归退出码**：
  - `m3-verify.js`：exit `0`（`allPassed: true`，`passedCount: 6` / `failedCount: 0`，13/13 非 Agent 样本全过，`userMinimaxDirTouched: false`）
  - `--verify-m3-shell`：exit `0`（`ok: true`，Shell 零凭据隔离、跨域导航拦截、草稿边界、`timezone-guard`/`repo-xray` 弹出与回内联全过）
  - `verify:m1-core`：exit `0`（13/13 检查组全过）
  - `verify:electron-h5`：exit `0`（`ok: true`，Core 跨关窗常驻、`ownerToken` 隔离、`afterCursor` 无损补播与纯历史检索全过）
- **隔离确认（`~/.minimax` 独立子树快照与截断状态）**：`userMinimaxDirTouched: false`（`addedCount: 0`、`removedCount: 0`、`modifiedCount: 0`、`topLevelEntriesChanged: 0`，追踪 5754 个文件与 58 个顶层条目；5 个独立子树配额统计：`plugins` 296 / `truncated: false`、`agents` 423 / `truncated: false`、`v2/plugin-data` 2029 / `truncated: false`、`v2/sqlite` 4 / `truncated: false`、`v2/sessions` 3000 / `truncated: true`；注：实测期间检测到 `topLevelMtimeChanged: true`，但全部追踪文件与顶层条目零增删改）。
