# Repository Agent & Contributor Guide

This guide documents the local code quality, formatting, typechecking, and Git hook guardrails for `tiny-bunny`.

## Scope & Exclusions

First-party code lives under `packages/` and `scripts/`.

The following paths are excluded from linting and formatting and must not be modified by automated lint/format passes:

- `vendor/minimax-code/` (upstream git submodule)
- `patches/` (upstream patch files)
- `dist/`, `out/`, `release/` (build outputs)
- `node_modules/`, `pnpm-lock.yaml`

## Setup

After cloning and syncing upstream (`node scripts/sync-upstream.mjs` and `pnpm install --frozen-lockfile`), install the Git hooks with Lefthook:

```sh
pnpm run prepare
```

This runs `lefthook install` and activates the `pre-commit` hook defined in `lefthook.yml`. On every `git commit`, Lefthook runs Biome on staged first-party files and blocks the commit on any lint or formatting error.

## Local Quality Commands

Run all commands from the repository root:

| Command                 | Purpose                                                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm run lint`         | Run Biome linter across first-party files (`biome lint --error-on-warnings .`)                                                                |
| `pnpm run format:check` | Verify formatting without modifying files (`biome format .`)                                                                                  |
| `pnpm run format`       | Format all first-party files in place (`biome format --write .`)                                                                              |
| `pnpm run check`        | Run Biome lint, format, and assist checks in strict mode (`biome check --error-on-warnings .`)                                                |
| `pnpm run typecheck`    | Typecheck `tsconfig.json`, `packages/electron/tsconfig.json`, `packages/renderer/tsconfig.json`, and `packages/shared-contract/tsconfig.json` |
| `pnpm run build:all`    | Build Core, Renderer, and Electron bundles                                                                                                    |

## Guardrails

- Run `pnpm run check` and `pnpm run typecheck` before committing or opening a pull request.
- Do not bypass pre-commit hooks with `--no-verify`.
- Do not silence lint diagnostics with broad ignore comments or weakened global rules; fix the underlying code issue instead.
- If a commit is blocked by formatting drift, run `pnpm run format` (or `pnpm exec biome check --write .`), review the diff, re-stage your files, and commit again.
