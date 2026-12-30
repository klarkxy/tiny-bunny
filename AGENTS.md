# AGENTS.md

This file documents the exact local setup, build, and offline verification commands for `tiny-bunny`. Every command below mirrors `.github/workflows/ci.yml` so contributors and coding agents can reproduce CI locally.

## Prerequisites

- **Node.js**: `>=22.19 <23 || >=24.2 <27` (CI runs Node 24 LTS).
- **pnpm**: `11.7.0` (pinned via `packageManager` in `package.json`).
- **Git**: with submodule support for `vendor/minimax-code`.
- **Linux GUI tests**: `xvfb-run` is required for headless Electron shell suites (`verify:electron-h5`, `verify:m3-shell`, `verify:m4-shell`).

## Environment Hygiene

- **Never set `ELECTRON_RUN_AS_NODE` globally** in your shell. Core scripts set `ELECTRON_RUN_AS_NODE=1` per process via `scripts/run-electron-node.mjs`, while desktop shell checks require GUI Electron mode.
- **Unset `MINIMAX_DATA_DIR`, `TINY_BUNNY_DATA_DIR`, and `MINIMAX_API_KEY`** before running offline verification suites so tests do not touch your local profile or trigger live API calls.
- **Do not run billable online checks** (`pnpm run smoke:wish` or `node scripts/run-electron-node.mjs dist/core/headless-smoke.js --m2-bench`) in CI or without an explicit request.

## Stage 1: Setup, Build, and Headless Core Checks

Run from the repository root in this exact order:

```sh
# 1. Initialize vendor/minimax-code (@ 83d6ef8) and apply/verify all patches under patches/upstream/
#    Must run BEFORE `pnpm install` because workspace packages and patchedDependencies reference the submodule.
#    Disabling verify-deps-before-run prevents pnpm 11 from auto-running `pnpm install` beforehand.
pnpm_config_verify_deps_before_run=false pnpm run sync:upstream
pnpm_config_verify_deps_before_run=false pnpm run sync:upstream:check

# 2. Install workspace dependencies strictly from the lockfile
pnpm install --frozen-lockfile

# 3. Align better-sqlite3 native addon to the Electron ABI
pnpm run rebuild:native

# 4. Typecheck all three TypeScript projects (4 GB heap prevents V8 OOM on Linux)
NODE_OPTIONS=--max-old-space-size=4096 pnpm run typecheck

# 5. Build Core, Renderer, and Electron shell
pnpm run build:all

# 6. Verify production bundle isolation (static) and run Electron unit tests
pnpm run verify:electron-isolation -- --static-only
pnpm --filter @tiny-bunny/electron test
```

Run the self-contained headless core suites serially with isolated data directories:

```sh
unset MINIMAX_DATA_DIR TINY_BUNNY_DATA_DIR MINIMAX_API_KEY
pnpm run smoke:probe
pnpm run verify:m1-core
pnpm run verify:p1-account
pnpm run verify:p1-security
pnpm run verify:p1-chat
pnpm run verify:p1-extensions
pnpm run verify:m2
pnpm run verify:w0-reliability
pnpm run verify:w2-roles-collab
pnpm run verify:w2-board-artifacts
pnpm run verify:w2-queue
# Optional local coverage for P2-E desktop narrow bridges (not currently in CI):
pnpm run verify:p2-bridges
```

## Stage 2: MiniApp Fixtures and Electron Shell Checks

1. Clone the official MiniApp sample repository at the pinned reference snapshot `62773d1` (`62773d1de828d892733fb599a5e81a35f0ed2e4a`) outside your working tree (or in `.tiny-bunny/MiniMax-Code-MiniApps`, which is gitignored):

```sh
git clone https://github.com/MiniMax-AI/MiniMax-Code-MiniApps.git ../MiniMax-Code-MiniApps
git -C ../MiniMax-Code-MiniApps checkout 62773d1de828d892733fb599a5e81a35f0ed2e4a
export TINY_BUNNY_MINIAPP_SAMPLES_DIR="$(cd ../MiniMax-Code-MiniApps && pwd)"
```

2. Run the M3 and M4 MiniApp core suites serially:

```sh
unset MINIMAX_DATA_DIR TINY_BUNNY_DATA_DIR MINIMAX_API_KEY
pnpm run verify:m3-core
pnpm run verify:m4-core
```

3. Run full static + runtime Electron production isolation checks, build Electron verify entrypoints, and run `verify:electron-h5` with `TINY_BUNNY_DATA_DIR` set to a **fresh disposable directory** (on Linux headless environments, wrap Electron commands with `xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24"`).

   > **Linux / Ubuntu 24.04 sandbox prerequisite:** Electron's Chromium sandbox requires unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=0`). In ephemeral CI runners (`.github/workflows/ci.yml`), CI relaxes this sysctl for the job before launching runtime Electron checks. On restricted local Ubuntu 24.04 hosts, do **not** permanently weaken host security policies; if Electron exits during sandbox initialization before reaching argument validation, run the checks in a dedicated container/VM or grant an AppArmor profile scoped to the Electron binary.

```sh
unset MINIMAX_DATA_DIR TINY_BUNNY_DATA_DIR MINIMAX_API_KEY
xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" pnpm run verify:electron-isolation -- --require-runtime
pnpm run build:electron:verify

H5_DATA_DIR="$(mktemp -d /tmp/tiny-bunny-h5-XXXXXX)"
TINY_BUNNY_DATA_DIR="$H5_DATA_DIR" xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" pnpm run verify:electron-h5
rm -rf "$H5_DATA_DIR"
```

4. Unset `TINY_BUNNY_DATA_DIR` and run the M3 and M4 Electron shell suites serially (use a `1920x1080x24` virtual screen on Linux so `repo-xray`'s `1360x900` pop-out window is not clamped):

```sh
unset MINIMAX_DATA_DIR TINY_BUNNY_DATA_DIR MINIMAX_API_KEY
xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" pnpm run verify:m3-shell
xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" pnpm run verify:m4-shell
```
