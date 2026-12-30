# Build verification

[Documentation](README.md) · [CI workflow](../.github/workflows/ci.yml) · [Local setup and command order](../AGENTS.md)

Use the table to choose checks for a change. For a full run, follow AGENTS.md in order, including the native rebuild and the separate Electron verification build. Renderer tests and `verify:p2-bridges` are optional local suites. The [W6 report](reports/w6-release-verification.md) records results for an earlier commit.

## Offline checks

Run after `build:all`. Use a clean test environment without provider keys for offline checks. Fully quit the normal desktop app first. Unset inherited `MINIMAX_DATA_DIR` and `TINY_BUNNY_DATA_DIR` so test runs do not reuse real profiles. **For H5 explicitly set `TINY_BUNNY_DATA_DIR` to a fresh disposable directory** because its default can be the desktop profile. Unset it again before the matrix checks. Run suites serially. Electron shell checks require a graphical session, including on CI.

| Stage | Command | What it checks |
| --- | --- | --- |
| Isolation | `pnpm run verify:electron-isolation -- --require-runtime` | Static & live production bundle isolation, forbidden CLI flags (`--verify*`/`--offline*`) and poisoned env refusal |
| Electron | `pnpm --filter @tiny-bunny/electron test` | `CoreManager` health/retry/reconnect/history/artifact proxying, production isolation guards, and all 15 Worker & Swarm IPC channels + boundary validation |
| Renderer | `pnpm --filter @tiny-bunny/renderer test` | Vitest unit tests for a11y primitives, streaming batching/feed, UI Phase 1–2 (`Streamdown`, `Motion`, `shadcn/ui`, Agent blocks, `CommandPalette`), and M-S3 Swarm/Workers UI (local suite) |
| M0 | `pnpm run smoke:probe` | Isolated startup, desktop vs CLI host, model precedence and skill discovery |
| M1 | `pnpm run verify:m1-core` | Core HTTP/SSE, state, cards, rollover, automatic Pure History archiving and `/v1/history/query` + `/context` |
| P1-A | `pnpm run verify:p1-account` | Dual MiniMax model sources (`token_plan` / `minimax_api_key` pay-as-you-go), 4-protocol BYOK and OAuth lifecycle |
| P1-B | `pnpm run verify:p1-security` | Permission modes, allow/deny rules, sandbox policy and zero-touch `~/.minimax` isolation |
| P1-C | `pnpm run verify:p1-chat` | Conversation send paths, supported slash commands, busy-state guards and compaction request forwarding |
| P1-D | `pnpm run verify:p1-extensions` | MCP/Skill/Plugin management and single-authority plugin switches |
| P2-E | `pnpm run verify:p2-bridges` | Narrow desktop bridges (Cron V2, Hooks, Diff, Layered Memory, Sandbox violations; optional local suite) |
| M2 | `pnpm run verify:m2` | Eleven offline checks including SQLite capability snapshots, model routing, dynamic MCP selection, Space `context.md` isolation and default-OFF memory guards |
| W0 | `pnpm run verify:w0-reliability` | Assignment dispatch reliability, recovery and upstream U7 hotfix behavior |
| W2 | `pnpm run verify:w2-roles-collab` | Role boundaries, planning handoff and multi-session collaboration |
| W2 | `pnpm run verify:w2-board-artifacts` | `>50` task pagination, Space isolation, unified Deliverable Drawer and read-only Board session guards |
| W2 | `pnpm run verify:w2-queue` | Native single message queue, wake-turn busy-status sync and restart recovery |
| Workers | `pnpm run verify:workers` | `WorkerProfileRegistry`, `WorkerRouter`, 8-dim atomic concurrency scheduler, `WorkspaceManager`, `WindowsSafeProcessManager`, `BuiltinPiWorkerDriver`, U8 `hostToolContributor`, and `/v1/workers/*` routes |
| External Workers | `pnpm run verify:external-workers` | Local CLI probing & `resolvedExecutable` stripping, `AcpWorkerAdapter`, `CodexAppServerAdapter` (`pooled-daemon`), `ClaudeBareAdapter` (`--bare` BYOK/IAM compliance), `CliNdjsonAdapter`, and `ExternalAgentWorkerDriver` |
| Swarm v2 | `pnpm run verify:swarm-v2` | `direct-worker` & `team` orchestration, SQLite WAL board/deliveries, U8 `swarm`/`swarm_board` scoping & tombstones, `SwarmDecisionInbox`, directed `SwarmMonitor`, graceful `shutdown` vs `stop`/`kill`, completion reflow, and `/v1/swarms/*` routes |
| H5 | `pnpm run verify:electron-h5` | Real window close/reopen, Core continuity, event replay and owner credential isolation |
| M3 | `pnpm run verify:m3-core` | Manifest validation, loopback guard, managed MCP, Gateway and 13 non-Agent cold starts |
| M3 | `pnpm run verify:m3-shell` | Isolated views, draft confirmation and pop-out/return behavior |
| M4 | `pnpm run verify:m4-core` | Node Agent IPC, page HTTP/SSE, session permissions and all 21 samples |
| M4 | `pnpm run verify:m4-shell` | Page Agent calls, 3.1.4 session reads, cancellation, reload and restored drafts |

## MiniApp samples for M3/M4

Clone the [official sample repository](https://github.com/MiniMax-AI/MiniMax-Code-MiniApps) separately. On developer machines and CI, set `TINY_BUNNY_MINIAPP_SAMPLES_DIR` to its **repository root**, containing both `plugins/` and `examples/`, not to `plugins/` itself. The reference snapshot `62773d1` contains 20 plugins plus the `hello-miniapp` example. Check out `62773d1de828d892733fb599a5e81a35f0ed2e4a` in the sample repository. For a sibling checkout, use one of the following before running the four matrix commands:

```powershell
$env:TINY_BUNNY_MINIAPP_SAMPLES_DIR = (Resolve-Path ../MiniMax-Code-MiniApps).Path
```

```sh
export TINY_BUNNY_MINIAPP_SAMPLES_DIR="$(cd ../MiniMax-Code-MiniApps && pwd)"
```

The variable supplies test fixtures, not a desktop plugin installation path. The [M4 report](reports/m4-miniapp-matrix.md) result covers cold starts, unauthenticated/authenticated page responses (401/200) and credential revocation. Seven of eight MCP endpoints listed tools; `minimax-video` returned the expected 401/503 on its **MCP endpoint** in offline setup mode, not on its page. Agent protocol checks use a deterministic test executor. See the reports for individual coverage and limitations.

## Optional online checks (billable)

These commands use the launching process’s environment. Signing in through the desktop UI alone does not supply a key. With `MINIMAX_API_KEY` supplied securely in the environment and test-only offline executor flags unset, run in a fresh, private test environment:

```sh
pnpm run smoke:wish "Create a short checklist and report the result."
node scripts/run-electron-node.mjs dist/core/headless-smoke.js --m2-bench
```

The wish requires a key; the benchmark reports `skipped: true` without one. Check each case, dispatched roles, token totals, cache reads, duration and actual outputs, not just the process exit code. The benchmark compares two simple cases and observes a separate planning task. It may create files in its test workspace. Redact local paths, session identifiers and personal data before sharing diagnostics.
