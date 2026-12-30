# Upstream Patch Series (`vendor/minimax-code`)

- **Pinned upstream commit**: `83d6ef829e74471eef2ab0adfac9fad361c71967` (`83d6ef8`)
- **Sync & verification**:
  - `pnpm run sync:upstream` (apply active patches idempotently and verify no stale tracked modifications remain outside `patches/upstream/`)
  - `node scripts/sync-upstream.mjs --reset` (clean reset to pinned commit & re-apply; required when updating an existing workspace that previously applied an older untrimmed patch such as pre-`#48` U5 — **warning**: `--reset` discards uncommitted local changes inside `vendor/minimax-code`)
  - `pnpm run sync:upstream:check` (verify pinned commit, patch status, and zero stale tracked modifications outside active patches)

## Patch Inventory (U1–U8)

| Patch | Purpose |
| --- | --- |
| `0001-u1-miniapp-manifest-3-1.patch` | MiniApp manifest 3.1 validation, `surface.window`, `agentAccess` / `agentConcurrency` metadata |
| `0002-u2-miniapp-loopback-auth.patch` | Per-generation loopback header authentication for MiniApp process hosts |
| `0003-u3-miniapp-managed-mcp-auth.patch` | Managed MiniApp MCP server publication and loopback credential injection |
| `0004-u4-miniapp-context-agent.patch` | Node-side `context.agent` host connector IPC bridge inside MiniApp `host-runner` |
| `0005-u5-agent-model-and-dynamic-mcp.patch` | Per-agent model selection, `bunny.defaultTaskAgent`, and dynamic per-dispatch `mcpServers` allowlist freezing |
| `0006-u6-runtime-v2-desktop-bridges.patch` | `DesktopRuntimeBridges` (`cron`, `hookConfig`, `mcpLive`, `diff`, `sandbox`) on `desktopBridges`, plus `bunny.memory.enabled` config-update whitelist in `config/update.ts` |
| `0007-u7-assignment-reliability-hotfix.patch` | Assignment reliability hotfix (`hasBackgroundWork` compatibility, `interruptTurn` exact abort outcomes, `listBunnyAssignmentStatuses` / `cancelBunnyAssignment` CliService accessors) |
| `0008-u8-host-tool-contribution.patch` | Process-local `hostToolContributor` and opt-in `ptcDirectOnly` for host-owned native tools without bypassing upstream permission gates |

## U5 Retained Scope & Trimmed Exports (`#48`)

`0005-u5-agent-model-and-dynamic-mcp.patch` was audited against all active consumers in `packages/` and trimmed from 21 files down to 19 files:

- **Retained (actively consumed)**:
  - **Dynamic `mcpServers` allowlist on `assignment_create`**: `local-assignment-tools.ts`, `local-mavis-bunny.ts`, `types.ts`, `assignment/contracts.ts`, `assignment.service.ts`, `task-input.ts`, `task-agent-binding-capture.ts`, `record-service-fields.ts`, `record-service.ts`, `drizzle.ts`, `profile-source.ts`, `local-agent-config-builder.ts` (freezes `[]` as `[":none"]`, explicit server names, or inherits target Agent config).
  - **Per-agent independent model selection & future multi-model routing boundary**: `bunny-composition.ts` (`resolveTargetAgentModel`), `bunny-task-model-selection.ts`, `task-preparation.ts` (`taskAgentName` parameter so `planner`, `worker-lite`, and `app-<id>` retain their own declared models rather than being overwritten by Bunny's global `taskModel`).
  - **Default task agent**: `bunny-local-config.ts`, `host-contract.ts`, `runtime.ts`, `services.ts` (`bunnyDefaultTaskAgent` / `bunny.defaultTaskAgent`).
- **Trimmed (zero consumers in repository)**:
  - Removed the 5 unconsumed `CliService` wrapper methods (`createBunnySpace`, `createBunnyAssignment`, `getBunnyTaskModelState`, `setBunnyTaskModel`, `getSessionAgentDefinition`), their 7 unused DTO interfaces (`CliBunnyTaskModel`, `CliBunnyTaskModelState`, `CliBunnySpaceCreateInput`, `CliBunnyAssignmentCreateInput`, `CliBunnyAssignmentAccepted`, `CliFrozenAgentCapabilities`, `CliSessionAgentDefinition`), and unused optional port fields from `cli-contract.ts` and `cli-service.ts`.
  - Verification and runtime code use native coordinator tools (`assignment_create`, `bunny_task_space_*`, `bunny_task_model_*`) and `boundAssignmentTools` directly.

## Note on PR `#55` U6/U7 vs. U7/U8 Numbering

- Experimental Swarm PR `#55` (`db69adb`) `0007-u7-trusted-agent-conversation-fork.patch` is intentionally **not** adopted; only the zero-defect `0008-u8-host-tool-contribution.patch` (`hostToolContributor` + `ptcDirectOnly`) is adopted as patch `8/8`.
- For historical reference: PR `#55`'s design doc referred to those capabilities as "U6/U7" in prose while its branch patch files were named `0007-u7-trusted-agent-conversation-fork.patch` and `0008-u8-host-tool-contribution.patch` (on `main`, `0006` is `0006-u6-runtime-v2-desktop-bridges.patch`, `0007` is `0007-u7-assignment-reliability-hotfix.patch`, and `0008` is `0008-u8-host-tool-contribution.patch`).
