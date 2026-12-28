# Tiny Bunny Swarm Engine — Converged Design (P0 + P1)

> **Principle:** **Core owns deterministic execution facts; LLM owns collaboration semantics.**
> Stay lean — no heavy ticket/DAG/workflow state machine. Collaboration happens on a shared message board via natural-language briefs and `@mentions`, backed by a reliable SQLite control plane and native host-contributed tools.

---

## 1. Architecture Overview

```mermaid
flowchart LR
  User["User / Renderer UI"] -->|"IPC (no ownerToken)"| Electron["Electron Main Proxy"]
  Electron -->|"/v1/swarms* + /v1/events SSE"| CoreHttp["Core HTTP Server"]
  CoreHttp --> SwarmSvc["SwarmService (packages/core/src/swarm)"]
  SwarmSvc --> Store["SQLite: tiny-bunny-swarm.sqlite (5 tables)"]
  SwarmSvc --> Workspace["SwarmWorkspaceManager (inherit / share Git worktrees)"]
  SwarmSvc --> Scheduler["SwarmScheduler (Reliable Inbox + Steer)"]
  SwarmSvc --> Monitor["SwarmMonitor (Idle Stall + Ping-Pong Guard)"]
  SwarmSvc -->|"U7 hostToolContributor: swarm, board"| Runtime["local-runtime-v2"]
  SwarmSvc -->|"U6 forkTrustedAgentConversation"| Runtime
  Runtime -->|"permission.ask / questionnaire.ask"| DecisionInbox["Tagged InlineCards (Decision Inbox)"]
```

### Upstream Runtime Boundary (Strict Zero-Swarm-Logic in Vendor)
Only two minimal, Swarm-agnostic upstream hooks exist in `vendor/minimax-code`:
- **U8 (`0008-u8-host-tool-contribution.patch`)**: Process-local `hostToolContributor` hook injecting native tools (`swarm`, `board`) into `runtime-agent-product.ts` `toolSources.resolve()` with full schema, authority, PTC, and permission-gate participation.
- **U7 (`0007-u7-trusted-agent-conversation-fork.patch`)**: Trusted host method `cliService.forkTrustedAgentConversation(input)` supporting settled-boundary forks from `bunny`, custom agents, and `main`/`mavis`, plus deterministic `coordinator-handoff` role-migration projection (stripping `bunny_state_delta` / `bunny_recall_pointers`, rewriting `send_to_user` and Bunny-only tool pairs cleanly into assistant text with zero orphaned tool calls).

---

## 2. Authoritative Persistence (`<dataDir>/tiny-bunny-swarm.sqlite`)

Dedicated `better-sqlite3` database (WAL mode, `foreign_keys = ON`), completely separate from upstream `runtime-state.sqlite`.

| Table | Purpose | Key Columns |
| --- | --- | --- |
| `swarms` | Swarm lifecycle & goal | `id, title, goal, coordinator_member_id, coordinator_mode ('fork'\|'attach'), source_session_id, source_conversation_id, root_workspace_path, status ('active'\|'finished'\|'archived'), summary, created_at, updated_at` |
| `members` | Roster & runtime session binding | `id, swarm_id, name, role ('swarm-coordinator'\|'swarm-worker'\|'swarm-readonly'), brief, parent_member_id, group_id, runtime_session_id, generation, model, workspace_id, access ('read'\|'write'), state ('waiting'\|'working'\|'stopped'\|'killed'), stop_reason ('restart'\|'manual'\|'failure'\|null), active_turn_id, last_error, created_at, updated_at` |
| `messages` | Monotonic shared message board | `id, swarm_id, seq, author_member_id, author_name, kind ('brief'\|'post'\|'system'\|'decision'\|'finish'), mentions_json, body, metadata_json, created_at` |
| `deliveries` | Reliable Inbox queue (sole queue truth) | `id, swarm_id, message_id, message_seq, recipient_member_id, mode ('wake'\|'steer'), state ('pending'\|'dispatched'\|'completed'\|'failed'\|'canceled'), turn_id, upstream_queue_item_id, attempt, lease_until, created_at, updated_at` |
| `workspaces` | Inherited & isolated Git worktrees | `id, swarm_id, kind ('inherit'\|'share'\|'branch'), path, source_workspace_id, base_revision, branch, lifecycle ('active'\|'retained'\|'cleaned'), created_at, updated_at` |

### Four Member States
- `waiting`: Idle and ready to drain Inbox deliveries.
- `working`: Actively executing a runtime turn (`active_turn_id` set).
- `stopped`: Not running, with explicit `stop_reason`:
  - `'restart'`: Interrupted by Core restart; **auto-revives** when `@mentioned`.
  - `'manual'`: Stopped by user/owner; **never auto-revived** by another model's `@mention`.
  - `'failure'`: Turn errored; preserves `last_error` and does not spin in retry loops.
- `killed`: Permanently terminated; active turn aborted, pending deliveries canceled, `runtime_session_id` binding revoked.

`pendingApprovals` and `queuedDeliveries` are **projected runtime facts** on `SwarmMember`, never extra states.

---

## 3. Roles & Host Tools (U7)

### Canonical Role Templates (`packages/core/src/agents/roles.ts`)
Existing `planner`, `worker-lite`, and `worker-full` definitions remain untouched. Three Swarm templates are registered under `<dataDir>/agents/`:
- `swarm-coordinator`: `WORKER_LITE_TOOLS` + `['swarm', 'board']`, `mcpServers: []`.
- `swarm-worker`: `WORKER_LITE_TOOLS` + `['swarm', 'board']`, `mcpServers: []`.
- `swarm-readonly`: `PLANNER_READONLY_TOOLS` + `['swarm', 'board']` + `PLANNER_DISALLOWED_TOOLS`, `mcpServers: []`.

### Host-Contributed Tools
1. **`swarm`** (`action: 'start' | 'add' | 'status' | 'model' | 'stop' | 'kill' | 'title' | 'finish'`)
   - **Turn-1 Bunny Start (Two-Phase Settled-Boundary Fork):** Available on Bunny's main session from Turn 1. When Bunny calls `swarm(action="start", ...)` mid-turn, Core immediately records the Swarm and returns control to Bunny so it finishes its turn cleanly without deadlocking, then executes U6 `forkTrustedAgentConversation` at the settled boundary with `roleMigration: 'coordinator-handoff'` and kicks off the hidden `swarm-coordinator`.
   - **Visible Ordinary Sessions:** Supports `coordinatorMode: 'fork'` (default) or `'attach'`.
   - **Recursive Helpers & Strict Ownership:** Workers may spawn helpers (`parent_member_id = caller`), and may only `stop` / `kill` / `model` their own helpers (enforced strictly in Core via U7 trusted `sessionId`).
   - **Verified Hot Model Switch:** `action: 'model'` calls `cliService.selectModel` on `waiting` / `stopped` members (or self) and **always reads back and verifies the effective model**, surfacing real errors instead of swallowing failures.
2. **`board`** (`action: 'post' | 'read'`)
   - **Anti-Spoofing Identity:** Sender identity ALWAYS comes from `ctx.sessionId` -> `members.runtime_session_id`. Any spoofed author fields in arguments are ignored/rejected.
   - **Broadcast Guard:** Only `swarm-coordinator` or User may post `@all`.
   - **Delivery Semantics:** Normal `@mention` while target is `working` queues durably in `deliveries` and coalesces into a single structured prompt when the target returns to `waiting`. `urgent: true` tries runtime `steer()` first and falls back cleanly to Inbox.

---

## 4. Workspace Isolation & Safety (`workspace.ts`)

- `inherit`: Reuses parent workspace directory; never deleted by cleanup.
- `share`: Creates an isolated Git worktree strictly outside the repo at `H:\Worktrees\swarm-<shortId>-<name>` on Windows (when `H:\` exists) or `<os.tmpdir()>/tiny-bunny-worktrees/...` elsewhere — NEVER `<repo>/.worktrees` and NEVER inside `H:\Code\tiny-bunny`.
  - Honestly refuses non-Git directories (never silently downgrades to shared write).
  - Never creates `node_modules` junctions/symlinks.
  - **Kill Decoupled from Deletion:** Killing a member never destroys its `share` worktree; workspaces with uncommitted changes or unmerged commits vs `base_revision` are marked `lifecycle = 'retained'` with `retainReason`. Explicit cleanup via `POST /v1/swarms/:id/workspaces/:workspaceId/cleanup` refuses dirty/unmerged worktrees unless `force: true`.
- `branch`: Explicitly rejected until isolated clone support is enabled (no silent downgrade).

---

## 5. Recovery, Monitor & Decision Inbox

- **Core Restart Recovery:** On startup, `SwarmStore.recoverAfterRestart()` marks interrupted `working` members in active swarms as `stopped (restart)`, resets orphaned `dispatched` deliveries to `pending`, preserves `stopped (manual)`, and `SwarmService` re-hydrates active runtime session bindings and drains revivable pending deliveries.
- **Deterministic Monitor (`monitor.ts`):**
  1. Nudges idle revivable targets with pending Inbox deliveries.
  2. Wakes Coordinator **once** when an active swarm is completely idle past the quiet window (with no pending approvals).
  3. Detects rapid zero-progress alternating ping-pong between two members, throttles auto-wake for that pair, and alerts Coordinator once.
- **Decision Inbox & SSE:** `permission.ask` / `questionnaire.ask` events from Swarm member sessions are tagged with `{ swarmId, memberId, memberName }` on `InlineCard`, emitted via `/v1/events` alongside `swarm.updated` and `swarm.message`, keeping Bunny's main chat free of worker tool spam.
