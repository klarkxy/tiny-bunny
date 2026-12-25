# M3 MiniApp 一期验证与 13 非 Agent 样本兼容矩阵

- **对应里程碑**：M3（MiniApp 一期：U1–U3 + 回环鉴权 + 隔离视图 + 13 非 Agent 官方样本）
- **上游参考基线**：`MiniMax-Code-MiniApps`（官方 21 样本：20 社区插件 + `hello-miniapp`；其中 13 个非 Agent 样本归 M3，8 个声明 `agentAccess` 的样本归 M4）
- **脱敏声明**：本文档严禁写入本机个人绝对路径、用户名、运行时回环凭据、`ownerToken` 或 `viewToken`；实测路径统一以 `<worktree>` / `<dataDir>` / `<samplesDir>` 占位。

---

## 1. 门禁验收总览

| 检查项 | 覆盖范围 | 预期判定 | 实测结果 | 备注 |
| --- | --- | --- | --- | --- |
| 上游补丁重放 | `0001-u1` / `0002-u2` / `0003-u3` / `0005-u5` | `sync-upstream --reset && sync-upstream && sync-upstream --check` 零误差通过 | **PASS** | 4/4 补丁均 LF、与固定 gitlink `83d6ef8` 幂等匹配 |
| 类型检查与全量构建 | `pnpm run typecheck && pnpm run build:all` | 0 错误通过 | **PASS** | root / electron / renderer 均 0 错；Core 8 入口（`host-runner` 等 3 个子进程入口独立自包含打包）+ Renderer + Electron 均通过 |
| **M3-U1** Manifest 3.1.x | 21/21 官方样本解析 + 4 类反例拒收（越界窗口、越界并发、虚构 `permissions`、`/__mavis` 路由） | `21/21` 通过，4 类反例全拒收 | **PASS** | `13` 非 Agent + `8` Agent 划分精确一致；10 组反例（窗口 4、并发 2、虚构 `permissions` 1、`/__mavis` 3）全拒收 |
| **M3-U2** 回环鉴权守卫 | HTTP 401/200 + 凭据剥离 + WS `upgrade` / `connect` 鉴权 + 非法 `Host` 拒收 + 非守卫进程不就绪 + 重启换代旧凭据 401 | 全部断言通过 | **PASS** | HTTP 与 WS `upgrade` 回调前均实测 `headers`/`rawHeaders`/`headersDistinct` 三视图零残留；非守卫 TCP 拒收；换代旧凭据返 401 |
| **M3-U3** 受管 MCP 鉴权 | `self-drive-route-planner` & `chinese-divination` 经 `McpConnectionPool` 初始化、工具枚举 + 只读调用，零明文泄露 | 2/2 通过，零明文泄露 | **PASS** | `self-drive-route-planner`（未鉴权 401，枚举 15 工具，调用 `map_open` 输出 150 字符）与 `chinese-divination`（未鉴权 401，枚举 3 工具，调用 `divination_almanac` 输出 199 字符），`configJson`/日志零明文凭据，且校对 `pluginName === pluginId.name` |
| **M3-Core** Gateway & Presenter | `/__mavis/*` 404、`viewToken` 一次性兑换/旧令牌顶替/重放 410/过期 `410 VIEW_TOKEN_EXPIRED`、Presenter 私有信号流、`agent.*` 返回 `NOT_PERMITTED`、`message.append` 草稿边界与 `composer.draft.appended` 发射、`minWidth > width` 400、`syncAppDetailAgents` 联动 | 全部断言通过 | **PASS** | `ShellState` 零凭据/零坐标泄露，`app-<id>` 经配置指纹去重同步 |
| **M3-13** 非 Agent 冷启矩阵 | 13 个非 Agent 官方样本逐一安装 → 冷启 → 401/200 首屏校验 → 停止 & 凭据吊销 | `13/13` 通过 | **PASS** | `13/13` 全部冷启、无凭据 401、带凭据 200 非空、停机后凭据吊销 |
| **M3-Shell** Electron 真机隔离与弹窗 | `hello-miniapp` 无碰撞隔离 partition 首屏 + `will-frame-navigate`/`will-navigate` 跨源拦截 + `message.append` 逐次确认与 `composer.draft.appended` 事件闭环 + `timezone-guard`/`repo-xray` 弹出精确尺寸与 `observedModes` 回归 + Shell UI 零凭据泄露 | 全部断言通过 | **PASS** | 原生退出码 0，`{ "ok": true }`，自动清理临时目录（`LEFTOVER_M3_SHELL=0`），零未捕获异常、零残留进程 |
| **M1 Core 回归** | `pnpm run verify:m1-core`（独立 `<dataDir>`） | 全部检查组通过 | **PASS** | 13/13 检查组通过，exit 0 |
| **H5 回归** | `pnpm run verify:electron-h5`（独立 `<dataDir>`） | 关窗续跑与无损续流通过 | **PASS** | `coreStayedAliveAfterClose: true`、`ownerTokenIsolated: true`、`replayedCount: 4`、`historyMatches: 1`，exit 0 |
| 隔离红线 | 全程独立 `<dataDir>`，`userMinimaxDirTouched === false` | `~/.minimax` 零触碰 | **PASS** | 核心配置/插件/Agent/v2/sessions 文件快照前后对比 `8000/8000` 文件、58 顶层条目零增删改（`added=0, removed=0, modified=0, topLevelEntriesChanged=0`） |

---

## 2. M3 批次 13 非 Agent 官方样本冷启矩阵

> 执行命令：`node scripts/run-electron-node.mjs dist/core/m3-verify.js --json-out <dataDir>/m3-verify-report.json`

| # | 插件 ID | 名称 | Surface 路由 | `surface.window` | `mcpEndpoints` | 无凭据 HTTP | 带凭据 HTTP | 停止后凭据吊销 | 启动耗时 (ms) | 状态 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `ai-office` | AI 事务所 | `/ai-office` | 否 | 否 | `401` | `200` (`4,906 B`) | 是 | `1601` | **PASS** |
| 2 | `chinese-divination` | 灵签易占 | `/divination` | 否 | 是 (`divination`) | `401` | `200` (`139,774 B`) | 是 | `1683` | **PASS** |
| 3 | `git-tree` | Git 提交树 | `/git-tree` | 否 | 否 | `401` | `200` (`67,661 B`) | 是 | `228` | **PASS** |
| 4 | `hello-miniapp` | Hello Mini App | `/dashboard` | 否 | 否 | `401` | `200` (`402 B`) | 是 | `203` | **PASS** |
| 5 | `mcode-token-usage-board` | Token 用量看板 | `/dashboard` | 否 | 否 | `401` | `200` (`24,773 B`) | 是 | `215` | **PASS** |
| 6 | `mcode-usage-monitor` | Token 用量看板 (Python) | `/dashboard` | 否 | 否 | `401` | `200` (`68,876 B`) | 是 | `290` | **PASS** |
| 7 | `mmc-trajectory` | 会话轨迹 | `/dashboard` | 否 | 否 | `401` | `200` (`467,266 B`) | 是 | `672` | **PASS** |
| 8 | `openrouter-model-manager` | Model Manager | `/dashboard` | 否 | 否 | `401` | `200` (`28,087 B`) | 是 | `213` | **PASS** |
| 9 | `pomodoro-sit-timer` | 番茄钟 · 久坐提醒 | `/dashboard` | 否 | 否 | `401` | `200` (`117,771 B`) | 是 | `236` | **PASS** |
| 10 | `repo-xray` | 仓库透视 | `/dashboard` | 是 (`1360×900`) | 否 | `401` | `200` (`3,833 B`) | 是 | `261` | **PASS** |
| 11 | `self-drive-route-planner` | 自驾规划 | `/` | 否 | 是 (`route-planner`) | `401` | `200` (`13,295 B`) | 是 | `346` | **PASS** |
| 12 | `timezone-guard` | A/时差保安 | `/dashboard` | 是 (`560×860`) | 否 | `401` | `200` (`10,616 B`) | 是 | `231` | **PASS** |
| 13 | `workflow-console` | 动态工作流控制台 | `/dashboard` | 否 | 否 | `401` | `200` (`5,023 B`) | 是 | `328` | **PASS** |

---

## 3. M4 延后样本清单（已通过 M3-U1 Manifest 校验，`agentAccess` 归 M4 启用）

以下 8 个官方样本均在 `miniapp.json` 中声明了 `agentAccess`，M3 阶段已验证 Manifest 3.1.x 解析通过，并在 Core Gateway 与 Preload 桥层显式返回规范 `NOT_PERMITTED`（`not_permitted`），运行态留待 M4 Agent Gateway 阶段整体验收：

| # | 插件 ID | `agentAccess` | `agentConcurrency` | `surface.window` | `mcpEndpoints` |
| --- | --- | --- | --- | --- | --- |
| 1 | `anatomy-gallery` | `["session.run"]` | `4` | 是 (`1240×820`) | 是 (`anatomy-gallery`) |
| 2 | `cq-viewer` | `["session.run", "session.read"]` | `2` | 否 | 是 (`cq-viewer`) |
| 3 | `disk-insight` | `["session.run"]` | `2` | 是 (`1120×780`) | 否 |
| 4 | `minimax-bot` | `["session.run"]` | 默认 (`4`) | 是 (`1180×780`) | 是 (`minimax-bot`) |
| 5 | `minimax-photo` | `["session.run"]` | 默认 (`4`) | 否 | 是 (`retouch-images`) |
| 6 | `minimax-video` | `["session.run"]` | `1` | 是 (`1440×940`) | 是 (`openchatcut`) |
| 7 | `momo-collab` | `["session.run"]` | `8` | 是 (`1080×720`) | 是 (`momo`) |
| 8 | `xinyu-daily` | `["session.run"]` | `1` | 否 | 否 |

---

## 4. Mago 实测输出摘要

- **执行日期**：`2026-12-26`（一轮初验 + PR #5 审查修复后二轮全量复验）
- **Node / Electron ABI**：Electron `42.11.18` / Node `v24.19.0`（`ELECTRON_RUN_AS_NODE=1`），`better-sqlite3` ABI `146`
- **Core M3 套件退出码与统计**：`exit 0`；`passedCount: 6, failedCount: 0, allPassed: true`（U1 `21/21` + 4 类反例全拒收、U2 HTTP/WS 三视图 `headers`/`headersDistinct`/`rawHeaders` 剥离与换代全通过、U3 `2/2` 受管 MCP 真实调用零泄露、Core Gateway/Presenter 含 `composer.draft.appended`/旧令牌顶替/过期 `410 VIEW_TOKEN_EXPIRED`/`minWidth > width` 400 全通过、13/13 非 Agent 样本矩阵全绿；输出 JSON 报告经正则扫描零本机路径/用户名泄露）
- **Electron `--verify-m3-shell` 退出码与摘要**：`exit 0`；`{ "ok": true }`，退出自动清理 `m3-shell-*` 临时目录且零残留进程；Shell UI 零 `ownerToken` / 零 MiniApp origin / 零 `window.mcode`；`hello-miniapp` 无碰撞隔离 partition（`persist:miniapp-hello-miniapp-<hash>`，`bodyLength: 96`，`agent.*` 返 `not_permitted`，`will-frame-navigate`/`will-navigate` 真实观测并拦截跨 origin 导航）；`message.append` 边界（超 100k 返 `text_too_large`、拒绝返 `user_cancelled`、同意成功且产出 `composer.draft.appended` 事件、逐次确认 `2` 次）；`timezone-guard`（实测 `560×860`）与 `repo-xray`（实测 `1360×900`）均通过非手势拒收、同帧合并弹出、越界 `alwaysOnTop` 拒收、运行期改 `frame` 拒收、`observedModes: ["window", "inline"]` 回归内嵌与 `window.id` 稳定
- **M1 Core & Electron `--verify-h5` 回归退出码**：`verify:m1-core` `exit 0`（13/13 检查组通过）；`verify:electron-h5` `exit 0`（`coreStayedAliveAfterClose: true`、`ownerTokenIsolated: true`、`replayedCount: 4`、`historyMatches: 1`）
- **隔离确认（`~/.minimax` 文件快照前后一致）**：`userMinimaxDirTouched: false`（`8000` 个受监控核心文件与 `58` 项顶层条目零新增、零删除、零修改）
