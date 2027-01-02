# AGENTS.md

This file documents the local setup, code quality and Git hook guardrails, build, and offline verification commands for `tiny-bunny`. Commands mirror `.github/workflows/ci.yml` so contributors and coding agents can reproduce CI locally.

## Prerequisites

- **Node.js**: `>=22.19 <23 || >=24.2 <27` (CI runs Node 24 LTS).
- **pnpm**: `11.7.0` (pinned via `packageManager` in `package.json`).
- **Git**: with submodule support for `vendor/minimax-code`.
- **Linux GUI tests**: `xvfb-run` is required for headless Electron shell suites (`verify:electron-h5`, `verify:m3-shell`, `verify:m4-shell`).

## Scope & Exclusions

First-party code lives under `packages/` and `scripts/`.

The following paths are excluded from linting and formatting (`biome.json` and `lefthook.yml`) and must not be modified by automated lint/format passes:

- `vendor/` (including the `vendor/minimax-code/` upstream git submodule)
- `patches/` (upstream patch files)
- `dist/`, `out/`, `release/` (build outputs)
- `node_modules/`, `pnpm-lock.yaml`
- `**/*.md` (Markdown files; excluded in `biome.json` and outside `lefthook.yml`'s code-file glob)
- Paths matched by `.gitignore` (honored automatically by `biome.json` via `vcs.useIgnoreFile: true`, e.g. `.tiny-bunny/`, `data/`, `logs/`, `*.tsbuildinfo`, `.env*`)

## Environment Hygiene

- **Never set `ELECTRON_RUN_AS_NODE` globally** in your shell. Core scripts set `ELECTRON_RUN_AS_NODE=1` per process via `scripts/run-electron-node.mjs`, while desktop shell checks require GUI Electron mode.
- **Unset `MINIMAX_DATA_DIR`, `TINY_BUNNY_DATA_DIR`, and `MINIMAX_API_KEY`** before running offline verification suites so tests do not touch your local profile or trigger live API calls.
- **Do not run billable online checks** (`pnpm run smoke:wish` or `node scripts/run-electron-node.mjs dist/core/headless-smoke.js --m2-bench`) in CI or without an explicit request.

## Git Hooks & Code Quality

After cloning, syncing upstream, and installing dependencies, install the Git hooks with Lefthook:

```sh
pnpm run prepare
```

This runs `lefthook install` and activates the `pre-commit` hook defined in `lefthook.yml`. On every `git commit`, Lefthook runs Biome on staged first-party files and blocks the commit on any lint or formatting error.

### Local Quality Commands

Run all commands from the repository root:

| Command                 | Purpose                                                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm run lint`         | Run Biome linter across first-party files (`biome lint --error-on-warnings .`)                                                                |
| `pnpm run format:check` | Verify formatting without modifying files (`biome format .`)                                                                                  |
| `pnpm run format`       | Format all first-party files in place (`biome format --write .`)                                                                              |
| `pnpm run check`        | Run Biome lint, format, and assist checks in strict mode (`biome check --error-on-warnings .`)                                                |
| `pnpm run typecheck`    | Typecheck `tsconfig.json`, `packages/electron/tsconfig.json`, `packages/renderer/tsconfig.json`, and `packages/shared-contract/tsconfig.json` |
| `pnpm run build:all`    | Build Core, Renderer, and Electron bundles                                                                                                    |
| `pnpm run dev`          | Launch local desktop dev environment (builds Core + Electron, serves Renderer via loopback Vite HMR, strips `ELECTRON_RUN_AS_NODE`, honours `TINY_BUNNY_DATA_DIR`; supports `--skip-build`, `--port <n>` / `--port=<n>`) |
| `dev.cmd`               | Windows double-click / CLI wrapper for `pnpm run dev` (unsets `ELECTRON_RUN_AS_NODE` and forwards CLI arguments)                              |
| `pnpm run test:dev-launcher` | Run unit & CLI tests for `scripts/dev.mjs` and `scripts/lib/electron-binary.mjs`                                                         |
| `pnpm --filter @tiny-bunny/electron test` | Run Electron unit tests (`core-manager`, `isolation-guard`, `workers-swarm-bridge`)                                         |
| `pnpm --filter @tiny-bunny/renderer test` | Run Renderer Vitest unit tests (a11y, streaming, UI Phase 1–2, M-S3 Swarm/Workers UI)                                       |

### Guardrails

- Run `pnpm run check` and `pnpm run typecheck` before committing or opening a pull request.
- Do not bypass pre-commit hooks with `--no-verify`.
- Do not silence lint diagnostics with broad ignore comments or weakened global rules; fix the underlying code issue instead.
- If a commit is blocked by formatting drift, run `pnpm run format` (formatting only) — or `pnpm exec biome check --write .` if you also want to apply safe lint fixes and import organization — then review the diff, re-stage your files, and commit again.

## Stage 1: Setup, Build, and Headless Core Checks

Run from the repository root in this exact order:

```sh
# 1. Initialize vendor/minimax-code (@ 83d6ef8) and apply/verify all 8/8 patches under patches/upstream/ (0001-u1 through 0008-u8)
#    Must run BEFORE `pnpm install` because workspace packages and patchedDependencies reference the submodule.
#    Disabling verify-deps-before-run prevents pnpm 11 from auto-running `pnpm install` beforehand.
pnpm_config_verify_deps_before_run=false pnpm run sync:upstream
pnpm_config_verify_deps_before_run=false pnpm run sync:upstream:check

# 2. Install workspace dependencies strictly from the lockfile
pnpm install --frozen-lockfile

# 3. Validate Lefthook config and run Biome lint/format checks
pnpm exec lefthook validate
pnpm run check

# 4. Align better-sqlite3 native addon to the Electron ABI
pnpm run rebuild:native

# 5. Typecheck all four TypeScript projects (4 GB heap prevents V8 OOM on Linux)
NODE_OPTIONS=--max-old-space-size=4096 pnpm run typecheck

# 6. Build Core, Renderer, and Electron shell
pnpm run build:all

# 7. Verify production bundle isolation (static) and run Electron, Renderer, and dev launcher unit tests
pnpm run verify:electron-isolation -- --static-only
pnpm --filter @tiny-bunny/electron test
pnpm --filter @tiny-bunny/renderer test
pnpm run test:dev-launcher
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
pnpm run verify:workers
pnpm run verify:external-workers
pnpm run verify:swarm-v2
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

3. Run full static + runtime Electron production isolation checks, build Electron verify entrypoints once, and run `verify:electron-h5:prebuilt` with `TINY_BUNNY_DATA_DIR` set to a **fresh disposable directory** (on Linux headless environments, wrap Electron commands with `xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24"`).

   > **Linux / Ubuntu 24.04 sandbox prerequisite:** Electron's Chromium sandbox requires unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=0`). In ephemeral CI runners (`.github/workflows/ci.yml`), CI relaxes this sysctl for the job before launching runtime Electron checks. On restricted local Ubuntu 24.04 hosts, do **not** permanently weaken host security policies; if Electron exits during sandbox initialization before reaching argument validation, run the checks in a dedicated container/VM or grant an AppArmor profile scoped to the Electron binary.

```sh
unset MINIMAX_DATA_DIR TINY_BUNNY_DATA_DIR MINIMAX_API_KEY
xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" pnpm run verify:electron-isolation -- --require-runtime
pnpm run build:electron:verify

H5_DATA_DIR="$(mktemp -d /tmp/tiny-bunny-h5-XXXXXX)"
TINY_BUNNY_DATA_DIR="$H5_DATA_DIR" xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" pnpm run verify:electron-h5:prebuilt
rm -rf "$H5_DATA_DIR"
```

4. Unset `TINY_BUNNY_DATA_DIR` and run the M3 and M4 Electron shell suites serially using the prebuilt bundles from step 3 (use a `1920x1080x24` virtual screen on Linux so `repo-xray`'s `1360x900` pop-out window is not clamped). The `:prebuilt` scripts require `pnpm run build:electron:verify` to have been run first; for standalone local runs, the base `verify:electron-h5`, `verify:m3-shell`, and `verify:m4-shell` scripts build their target on demand:

```sh
unset MINIMAX_DATA_DIR TINY_BUNNY_DATA_DIR MINIMAX_API_KEY
xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" pnpm run verify:m3-shell:prebuilt
xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" pnpm run verify:m4-shell:prebuilt
```
