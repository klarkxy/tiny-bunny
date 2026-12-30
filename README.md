# Tiny Bunny

A lightweight Agent Desktop Environment (ADE) built on the open-source [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) Bunny coordinator. Start with one conversation. Open a MiniApp alongside its own assistant when you need hands-on control.

> **Status:** W0–W6 pre-release verification is complete on `main` for the narrowed dual-mode acceptance scope (see [W6 · Pre-release verification report](docs/reports/w6-release-verification.md)). All **12 headless Core suites**, **5 MiniApp/Electron shell suites** (`21/21` official samples at `62773d1`), **14 Electron unit tests**, static/runtime **production isolation gates**, and a **single-endpoint real-model dual-mode E2E run** (OpenAI-compatible BYOK) passed on a single `main` commit. Explicit untested items and scope boundaries (live Drawer-to-MiniApp artifact handoff, comparative multi-role token benchmarks, live cloud OAuth flows, cross-platform OS sandbox backends, and multi-week H1 daily usage observation) are documented in the W6 report.
>
> **Disclaimer:** Independent community experiment, not affiliated with or endorsed by MiniMax.

## Run the desktop app

Use a Git checkout, Git with submodule support, Node.js `>=22.19 <23 || >=24.2 <27` (Node 24 LTS recommended), and pnpm `11.7.0`. Run these commands from the repository root. The initial setup needs network access for the upstream checkout, dependencies and Electron binaries.

```sh
pnpm run sync:upstream
pnpm run sync:upstream:check
pnpm install --frozen-lockfile
pnpm run rebuild:native
pnpm run typecheck
pnpm run build:all
pnpm run start:app
```

- Sync initializes `vendor/minimax-code` at the pinned commit `83d6ef8` and applies the seven [upstream patches](patches/upstream/) in filename order. Do this **before installing**: the workspace and a dependency patch refer to the submodule. The check alone does not apply patches. On a fresh checkout, `sync:upstream` prints seven `[apply]` entries, and `sync:upstream:check` then confirms seven `[ok]` entries. Do not use `--reset` on a checkout with work to keep: it discards local submodule changes and cleans untracked files.
- `rebuild:native` checks `better-sqlite3` against Electron's Node ABI. If no prebuilt binary is available, install Python and a native C++ build toolchain for your platform. Repeat after changing Electron or reinstalling dependencies. Core scripts launch through Electron in Node mode; do not set `ELECTRON_RUN_AS_NODE` globally for the desktop shell.
- `build` builds only Core. `build:all` also builds the renderer and Electron shell. Closing the window normally keeps Core alive in the tray. Use **退出 Tiny Bunny** to stop it. To choose a persistent application directory, set `TINY_BUNNY_DATA_DIR` before launch to a dedicated private folder outside the checkout, never the MiniMax CLI profile.

## Model accounts and bring your own key (BYOK)

You can open the shell without a key. For live requests, open **设置 → 登录与模型** (`CliAccountService` + native runtime `config.yaml`) to sign in with MiniMax or Codex OAuth, save a MiniMax API key, or add any custom 4-protocol endpoint (`openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`), then choose the default and role models. Alternatively, supply `MINIMAX_API_KEY` (or `MINIMAX_CODING_API_KEY`) through the launching process's environment using a secret manager (or reference `${ENV_VAR}` inside `<dataDir>/config.yaml`). Fully quit and relaunch after changing the environment; reopening the window reuses the running Core. Credentials stay in native runtime stores and are never echoed to Renderer or logs.

By default (when `TINY_BUNNY_DATA_DIR` is unset), the desktop app and headless runs use separate local directories; if you set `TINY_BUNNY_DATA_DIR` in your shell, unset it or pass `--data-dir` before running headless or verification commands so they do not touch your desktop profile. The online CLI commands below read `MINIMAX_API_KEY` from their **own environment**, not the desktop form. Treat runtime data directories as sensitive: the runtime can save provider credentials locally. Do not commit them, print keys or publish raw logs and reports.

## What to expect

- **Bunny:** a narrow chat without a session list. Expand it to see the 2-level Board (`Task → Detail`, read-only background inspection), the unified Deliverable Drawer, and MiniApps. Turns archive automatically into Pure History (user words, final replies, reports, and short termination conclusions without tool traffic or thinking blocks).
- **Roles:** Bunny coordinates, Planner investigates (read-only), and Worker executes with a per-dispatch `mcpServers` selection. The MiniApp detail assistant inherits the Worker model by default and can override it.
- **MiniApps:** each app keeps its own conversation and draft, isolated from Bunny's main thread. Hand results back to Bunny only on explicit confirmation. The host mediates page and Node requests. Use trusted plugins only: an isolated view and loopback authentication do not sandbox arbitrary Node code.

## Verify a build

Run after `build:all`. Use a clean test environment without provider keys for offline checks. Fully quit the normal desktop app first. Unset inherited `MINIMAX_DATA_DIR` and `TINY_BUNNY_DATA_DIR` so test runs do not reuse real profiles. **For H5 explicitly set `TINY_BUNNY_DATA_DIR` to a fresh disposable directory** because its default can be the desktop profile. Unset it again before the matrix checks. Run suites serially. Electron shell checks require a graphical session, including on CI.

| Stage | Command | What it checks |
| --- | --- | --- |
| Isolation | `pnpm run verify:electron-isolation -- --require-runtime` | Static & live production bundle isolation, forbidden CLI flags (`--verify*`/`--offline*`) and poisoned env refusal |
| Electron | `pnpm --filter @tiny-bunny/electron test` | `CoreManager` health/retry/reconnect, `CoreManager` history/artifact HTTP requests, and production isolation guards (14 tests) |
| M0 | `pnpm run smoke:probe` | Isolated startup, desktop vs CLI host, model precedence and skill discovery |
| M1 | `pnpm run verify:m1-core` | Core HTTP/SSE, state, cards, rollover, automatic Pure History archiving and `/v1/history/query` + `/context` |
| P1-A | `pnpm run verify:p1-account` | Dual MiniMax model sources (`token_plan` / `minimax_api_key` pay-as-you-go), 4-protocol BYOK and OAuth lifecycle |
| P1-B | `pnpm run verify:p1-security` | Permission modes, allow/deny rules, sandbox policy and zero-touch `~/.minimax` isolation |
| P1-C | `pnpm run verify:p1-chat` | Conversation send paths, supported slash commands, busy-state guards and compaction request forwarding |
| P1-D | `pnpm run verify:p1-extensions` | MCP/Skill/Plugin management and single-authority plugin switches |
| P2-E | `pnpm run verify:p2-bridges` | Narrow desktop bridges (Cron V2, Hooks, Diff, Layered Memory, Sandbox violations) |
| M2 | `pnpm run verify:m2` | Eleven offline checks including SQLite capability snapshots, model routing, dynamic MCP selection, Space `context.md` isolation and default-OFF memory guards |
| W0 | `pnpm run verify:w0-reliability` | Assignment dispatch reliability, recovery and upstream U7 hotfix behavior |
| W2 | `pnpm run verify:w2-roles-collab` | Role boundaries, planning handoff and multi-session collaboration |
| W2 | `pnpm run verify:w2-board-artifacts` | `>50` task pagination, Space isolation, unified Deliverable Drawer and read-only Board session guards |
| W2 | `pnpm run verify:w2-queue` | Native single message queue, wake-turn busy-status sync and restart recovery |
| H5 | `pnpm run verify:electron-h5` | Real window close/reopen, Core continuity, event replay and owner credential isolation |
| M3 | `pnpm run verify:m3-core` | Manifest validation, loopback guard, managed MCP, Gateway and 13 non-Agent cold starts |
| M3 | `pnpm run verify:m3-shell` | Isolated views, draft confirmation and pop-out/return behavior |
| M4 | `pnpm run verify:m4-core` | Node Agent IPC, page HTTP/SSE, session permissions and all 21 samples |
| M4 | `pnpm run verify:m4-shell` | Page Agent calls, 3.1.4 session reads, cancellation, reload and restored drafts |

### MiniApp samples for M3/M4

Clone the [official sample repository](https://github.com/MiniMax-AI/MiniMax-Code-MiniApps) separately. On developer machines and CI, set `TINY_BUNNY_MINIAPP_SAMPLES_DIR` to its **repository root**, containing both `plugins/` and `examples/`, not to `plugins/` itself. The reference snapshot `62773d1` contains 20 plugins plus the `hello-miniapp` example. For a sibling checkout, use one of the following before running the four matrix commands:

```powershell
$env:TINY_BUNNY_MINIAPP_SAMPLES_DIR = (Resolve-Path ../MiniMax-Code-MiniApps).Path
```

```sh
export TINY_BUNNY_MINIAPP_SAMPLES_DIR="$(cd ../MiniMax-Code-MiniApps && pwd)"
```

The variable supplies test fixtures, not a desktop plugin installation path. The 21/21 result covers cold starts, unauthenticated/authenticated page responses (401/200) and credential revocation. Seven of eight MCP endpoints listed tools; `minimax-video` returned the expected 401/503 on its **MCP endpoint** in offline setup mode, not on its page. Agent protocol checks use a deterministic test executor. See the reports for individual coverage and limitations.

### Optional online checks (billable)

With `MINIMAX_API_KEY` supplied securely in the environment and test-only offline executor flags unset, run in a fresh, private test environment:

```sh
pnpm run smoke:wish "Create a short checklist and report the result."
node scripts/run-electron-node.mjs dist/core/headless-smoke.js --m2-bench
```

The wish requires a key; the benchmark reports `skipped: true` without one. Check each case, dispatched roles, token totals, cache reads, duration and actual outputs, not just the process exit code. The benchmark compares two simple cases and observes a separate planning task. It may create files in its test workspace. Redact local paths, session identifiers and personal data before sharing diagnostics.

## Design and reports

- [Product design and original hypotheses](docs/design/tiny-bunny-design.md)
- [M0 · Runtime findings](docs/reports/m0-runtime-findings.md)
- [M3 · Non-Agent MiniApp matrix](docs/reports/m3-miniapp-matrix.md)
- [M4 · Full MiniApp matrix](docs/reports/m4-miniapp-matrix.md)
- [M5 · Experiment summary, remaining online checks and Dorothy comparison](docs/reports/m5-experiment-summary.md)
- [W6 · Pre-release full-chain verification report](docs/reports/w6-release-verification.md)

## License & Attribution

- First-party code in this repository is licensed under the [MIT License](LICENSE).
- Built on open-source components from [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) (MIT License, Copyright (c) 2026 MiniMax Code) and its retained third-party components (including Apache-2.0 for `sandbox-runtime`). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full licensing details.
