import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type {
  PermissionReply,
  SwarmBackendKind,
  SwarmDecisionRecord,
  SwarmDecisionState,
  SwarmDeliveryState,
  SwarmLimits,
  SwarmMemberCounts,
  SwarmMemberRecord,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMessage,
  SwarmMessageKind,
  SwarmMode,
  SwarmPriority,
  SwarmRecord,
  SwarmStatus,
  SwarmStopReason,
  SwarmWorkspaceKind,
  SwarmWorkspaceLifecycle,
  WorkerAccessMode,
  WorkerTargetSpec,
} from '@tiny-bunny/shared-contract';
import {
  DEFAULT_SWARM_LIMITS,
  resolveSwarmLimits,
  sanitizeSwarmLimits,
} from '../workers/defaults.js';

interface BetterSqlite3Statement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { readonly changes: number };
}

interface BetterSqlite3Transaction<TArgs extends unknown[], TResult> {
  (...args: TArgs): TResult;
  immediate(...args: TArgs): TResult;
}

interface BetterSqlite3Database {
  pragma(source: string): unknown;
  exec(sql: string): void;
  prepare(sql: string): BetterSqlite3Statement;
  transaction<TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult,
  ): BetterSqlite3Transaction<TArgs, TResult>;
  close(): void;
}

type BetterSqlite3Constructor = new (
  filename: string,
  options?: { readonly timeout?: number },
) => BetterSqlite3Database;

const requireFromHere = createRequire(import.meta.url);

export class SwarmStoreClosedError extends Error {
  readonly code = 'SWARM_STORE_CLOSED';
  constructor(message = 'SwarmStore database connection is closed.') {
    super(message);
    this.name = 'SwarmStoreClosedError';
  }
}

export interface SwarmMemberInternalRecord extends SwarmMemberRecord {
  readonly target: WorkerTargetSpec;
  readonly priority: SwarmPriority;
}

export interface SwarmDeliveryRecord {
  readonly id: string;
  readonly swarmId: string;
  readonly messageId: string;
  readonly messageSeq: number;
  readonly recipientMemberId: string;
  readonly state: SwarmDeliveryState;
  readonly runId?: string;
  readonly attempt: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ClaimedDeliveryBatchItem {
  readonly delivery: SwarmDeliveryRecord;
  readonly message: SwarmMessage;
}

export interface SwarmRestartRecoveryReport {
  readonly revertedDeliveries: number;
  readonly pausedMembers: number;
  readonly canceledDecisions: number;
}

export interface StoredRetainedWorktree {
  readonly id: string;
  readonly swarmId: string;
  readonly swarmTitle: string;
  readonly memberId: string;
  readonly memberName: string;
  readonly sourceWorkspacePath: string;
  readonly worktreePath: string;
  readonly branch?: string;
  readonly baseRevision?: string;
  readonly reason: string;
  readonly retainedAt: string;
}

const SWARM_V2_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS swarms (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('direct-worker', 'team')),
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'stopped', 'failed')),
  stop_reason TEXT CHECK (stop_reason IN ('restart', 'manual', 'failure', 'completed', 'limit') OR stop_reason IS NULL),
  limits_json TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  stall_nudge_count INTEGER NOT NULL DEFAULT 0,
  coordinator_member_id TEXT,
  source_conversation_id TEXT NOT NULL,
  root_workspace_path TEXT NOT NULL,
  summary TEXT,
  reflowed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('coordinator', 'worker', 'verifier', 'readonly')),
  brief TEXT NOT NULL,
  parent_member_id TEXT,
  group_id TEXT,
  profile_id TEXT NOT NULL,
  fallback_from_profile_id TEXT,
  resolved_model TEXT,
  backend_kind TEXT NOT NULL CHECK (backend_kind IN ('builtin', 'external-acp', 'external-native', 'external-cli')),
  target_json TEXT NOT NULL,
  access TEXT NOT NULL CHECK (access IN ('read', 'read-write')),
  workspace_kind TEXT NOT NULL CHECK (workspace_kind IN ('inherit', 'share')),
  worktree_path TEXT,
  branch TEXT,
  base_revision TEXT,
  workspace_lifecycle TEXT NOT NULL CHECK (workspace_lifecycle IN ('active', 'retained', 'cleaned')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'working', 'waiting', 'stopped', 'killed')),
  stop_reason TEXT CHECK (stop_reason IN ('restart', 'manual', 'failure', 'completed', 'limit') OR stop_reason IS NULL),
  generation INTEGER NOT NULL DEFAULT 1,
  runtime_session_id TEXT,
  active_run_id TEXT,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  queue_position INTEGER,
  blocked_by_json TEXT,
  last_output TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(swarm_id, name)
);

CREATE INDEX IF NOT EXISTS idx_members_swarm ON members(swarm_id);
CREATE INDEX IF NOT EXISTS idx_members_runtime_session ON members(runtime_session_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  author TEXT NOT NULL,
  author_member_id TEXT,
  author_type TEXT NOT NULL CHECK (author_type IN ('user', 'system', 'member')),
  kind TEXT NOT NULL CHECK (kind IN ('brief', 'post', 'system', 'decision', 'finish')),
  mentions_json TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(swarm_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_messages_swarm_seq ON messages(swarm_id, seq);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  message_seq INTEGER NOT NULL,
  recipient_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'delivered', 'canceled')),
  run_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deliveries_member_state ON deliveries(recipient_member_id, state, message_seq);
CREATE INDEX IF NOT EXISTS idx_deliveries_swarm_state ON deliveries(swarm_id, state);

CREATE TABLE IF NOT EXISTS swarm_decisions (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  member_name TEXT NOT NULL,
  request_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  target TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT,
  items_json TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'answered', 'denied', 'canceled', 'expired')),
  reply TEXT CHECK (reply IN ('allow-once', 'deny') OR reply IS NULL),
  resolution_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_decisions_swarm_state ON swarm_decisions(swarm_id, state);
CREATE INDEX IF NOT EXISTS idx_decisions_member_state ON swarm_decisions(member_id, state);

CREATE TABLE IF NOT EXISTS member_session_tombstones (
  runtime_session_id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS retained_worktrees (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL,
  swarm_title TEXT NOT NULL,
  member_id TEXT NOT NULL,
  member_name TEXT NOT NULL,
  source_workspace_path TEXT NOT NULL,
  worktree_path TEXT NOT NULL UNIQUE,
  branch TEXT,
  base_revision TEXT,
  reason TEXT NOT NULL,
  retained_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_retained_worktrees_swarm ON retained_worktrees(swarm_id);
`;

function openSwarmSqlite(dbPath: string): BetterSqlite3Database {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const BetterSqlite3 = requireFromHere(
    'better-sqlite3',
  ) as BetterSqlite3Constructor;
  const db = new BetterSqlite3(dbPath, { timeout: 5_000 });
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SWARM_V2_SCHEMA_SQL);

  // Idempotent column migrations for existing pre-WP-C swarm.sqlite files.
  const swarmColumns = new Set(
    (
      db.prepare('PRAGMA table_info(swarms)').all() as Array<{
        readonly name?: string;
      }>
    )
      .map((c) => c.name)
      .filter((n): n is string => typeof n === 'string'),
  );
  const migratedFromPreWpC = !swarmColumns.has('stop_reason');
  if (migratedFromPreWpC) {
    db.exec('ALTER TABLE swarms ADD COLUMN stop_reason TEXT');
    // Pre-WP-C versions never reflowed `stopped` swarms so historical rows have `reflowed_at IS NULL`.
    // Backfill them once on upgrade so first startup never replays stale pre-WP-C stopped swarms.
    db.exec(
      `UPDATE swarms
       SET reflowed_at = updated_at
       WHERE status = 'stopped' AND reflowed_at IS NULL`,
    );
  }
  if (!swarmColumns.has('limits_json')) {
    db.exec('ALTER TABLE swarms ADD COLUMN limits_json TEXT');
  }
  if (!swarmColumns.has('turn_count')) {
    db.exec(
      'ALTER TABLE swarms ADD COLUMN turn_count INTEGER NOT NULL DEFAULT 0',
    );
  }
  if (!swarmColumns.has('stall_nudge_count')) {
    db.exec(
      'ALTER TABLE swarms ADD COLUMN stall_nudge_count INTEGER NOT NULL DEFAULT 0',
    );
  }

  return db;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapSwarmRow(row: Record<string, unknown>): SwarmRecord {
  const parsedLimits =
    sanitizeSwarmLimits(parseJsonSafe<unknown>(row.limits_json, undefined)) ??
    DEFAULT_SWARM_LIMITS;
  const stopReason =
    typeof row.stop_reason === 'string' && row.stop_reason
      ? (row.stop_reason as SwarmStopReason)
      : null;
  return {
    id: String(row.id),
    mode: row.mode as SwarmMode,
    title: String(row.title),
    goal: String(row.goal),
    status: row.status as SwarmStatus,
    stopReason,
    limits: parsedLimits,
    turnCount: Number(row.turn_count ?? 0),
    stallNudgeCount: Number(row.stall_nudge_count ?? 0),
    ...(typeof row.coordinator_member_id === 'string' &&
    row.coordinator_member_id
      ? { coordinatorMemberId: row.coordinator_member_id }
      : {}),
    sourceConversationId: String(row.source_conversation_id),
    rootWorkspacePath: String(row.root_workspace_path),
    ...(typeof row.summary === 'string' ? { summary: row.summary } : {}),
    ...(typeof row.reflowed_at === 'string'
      ? { reflowedAt: row.reflowed_at }
      : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRetainedWorktreeRow(
  row: Record<string, unknown>,
): StoredRetainedWorktree {
  return {
    id: String(row.id),
    swarmId: String(row.swarm_id),
    swarmTitle: String(row.swarm_title),
    memberId: String(row.member_id),
    memberName: String(row.member_name),
    sourceWorkspacePath: String(row.source_workspace_path),
    worktreePath: String(row.worktree_path),
    ...(typeof row.branch === 'string' && row.branch
      ? { branch: row.branch }
      : {}),
    ...(typeof row.base_revision === 'string' && row.base_revision
      ? { baseRevision: row.base_revision }
      : {}),
    reason: String(row.reason),
    retainedAt: String(row.retained_at),
  };
}

function mapMemberInternalRow(
  row: Record<string, unknown>,
): SwarmMemberInternalRecord {
  const blockedBy = parseJsonSafe<string[] | undefined>(
    row.blocked_by_json,
    undefined,
  );
  const target = parseJsonSafe<WorkerTargetSpec>(row.target_json, {
    kind: 'builtin',
    providerId: 'minimax',
    modelId: 'MiniMax-M2.5',
    access: 'read-write',
  });
  return {
    id: String(row.id),
    swarmId: String(row.swarm_id),
    name: String(row.name),
    role: row.role as SwarmMemberRole,
    brief: String(row.brief),
    ...(typeof row.parent_member_id === 'string' && row.parent_member_id
      ? { parentMemberId: row.parent_member_id }
      : {}),
    ...(typeof row.group_id === 'string' && row.group_id
      ? { groupId: row.group_id }
      : {}),
    profileId: String(row.profile_id),
    ...(typeof row.fallback_from_profile_id === 'string' &&
    row.fallback_from_profile_id
      ? { fallbackFromProfileId: row.fallback_from_profile_id }
      : {}),
    ...(typeof row.resolved_model === 'string' && row.resolved_model
      ? { resolvedModel: row.resolved_model }
      : {}),
    backendKind: row.backend_kind as SwarmBackendKind,
    target,
    priority: (row.priority as SwarmPriority) || 'normal',
    access: row.access as WorkerAccessMode,
    workspaceKind: row.workspace_kind as SwarmWorkspaceKind,
    ...(typeof row.worktree_path === 'string' && row.worktree_path
      ? { worktreePath: row.worktree_path }
      : {}),
    ...(typeof row.branch === 'string' && row.branch
      ? { branch: row.branch }
      : {}),
    ...(typeof row.base_revision === 'string' && row.base_revision
      ? { baseRevision: row.base_revision }
      : {}),
    workspaceLifecycle: row.workspace_lifecycle as SwarmWorkspaceLifecycle,
    state: row.state as SwarmMemberState,
    stopReason: (row.stop_reason as SwarmStopReason) ?? null,
    generation: Number(row.generation ?? 1),
    ...(typeof row.runtime_session_id === 'string' && row.runtime_session_id
      ? { runtimeSessionId: row.runtime_session_id }
      : {}),
    ...(typeof row.active_run_id === 'string' && row.active_run_id
      ? { activeRunId: row.active_run_id }
      : {}),
    ...(typeof row.queue_position === 'number'
      ? { queuePosition: row.queue_position }
      : {}),
    ...(Array.isArray(blockedBy) && blockedBy.length > 0 ? { blockedBy } : {}),
    ...(typeof row.last_output === 'string'
      ? { lastOutput: row.last_output }
      : {}),
    ...(typeof row.last_error === 'string'
      ? { lastError: row.last_error }
      : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function toPublicSwarmMember(
  internal: SwarmMemberInternalRecord,
): SwarmMemberRecord {
  const { target: _target, priority: _priority, ...pub } = internal;
  void _target;
  void _priority;
  return pub;
}

function mapMessageRow(row: Record<string, unknown>): SwarmMessage {
  const metadata = parseJsonSafe<Record<string, unknown> | undefined>(
    row.metadata_json,
    undefined,
  );
  return {
    id: String(row.id),
    swarmId: String(row.swarm_id),
    seq: Number(row.seq),
    author: String(row.author),
    ...(typeof row.author_member_id === 'string' && row.author_member_id
      ? { authorMemberId: row.author_member_id }
      : {}),
    authorType: row.author_type as SwarmMessage['authorType'],
    kind: row.kind as SwarmMessageKind,
    mentions: parseJsonSafe<string[]>(row.mentions_json, []),
    body: String(row.body),
    ...(metadata ? { metadata } : {}),
    createdAt: String(row.created_at),
  };
}

function mapDeliveryRow(row: Record<string, unknown>): SwarmDeliveryRecord {
  return {
    id: String(row.id),
    swarmId: String(row.swarm_id),
    messageId: String(row.message_id),
    messageSeq: Number(row.message_seq),
    recipientMemberId: String(row.recipient_member_id),
    state: row.state as SwarmDeliveryState,
    ...(typeof row.run_id === 'string' && row.run_id
      ? { runId: row.run_id }
      : {}),
    attempt: Number(row.attempt ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapDecisionRow(row: Record<string, unknown>): SwarmDecisionRecord {
  const swarmId = String(row.swarm_id);
  const memberId = String(row.member_id);
  const memberName = String(row.member_name);
  const items = parseJsonSafe<string[] | undefined>(row.items_json, undefined);
  return {
    id: String(row.id),
    swarmId,
    memberId,
    memberName,
    swarmMeta: { swarmId, memberId, memberName },
    requestId: String(row.request_id),
    toolName: String(row.tool_name),
    target: String(row.target),
    action: String(row.action),
    ...(typeof row.reason === 'string' && row.reason
      ? { reason: row.reason }
      : {}),
    ...(Array.isArray(items) && items.length > 0 ? { items } : {}),
    state: row.state as SwarmDecisionState,
    ...(row.reply === 'allow-once' || row.reply === 'deny'
      ? { reply: row.reply as PermissionReply }
      : {}),
    ...(typeof row.resolution_reason === 'string' && row.resolution_reason
      ? { resolutionReason: row.resolution_reason }
      : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(typeof row.resolved_at === 'string' && row.resolved_at
      ? { resolvedAt: row.resolved_at }
      : {}),
  };
}

export function computeSwarmMemberCounts(
  members: readonly SwarmMemberRecord[],
): SwarmMemberCounts {
  let pending = 0;
  let working = 0;
  let waiting = 0;
  let stopped = 0;
  let killed = 0;
  for (const m of members) {
    switch (m.state) {
      case 'pending':
        pending += 1;
        break;
      case 'working':
        working += 1;
        break;
      case 'waiting':
        waiting += 1;
        break;
      case 'stopped':
        stopped += 1;
        break;
      case 'killed':
        killed += 1;
        break;
    }
  }
  return {
    total: members.length,
    pending,
    working,
    waiting,
    stopped,
    killed,
  };
}

/**
 * WAL-backed SQLite persistence for Swarm v2:
 * - Swarms (`direct-worker` and `team`), Members (`generation` + 5-state + worktree metadata)
 * - Monotonic `seq` Board Messages + Delivery Queue (`pending` / `dispatched` / `delivered` / `canceled`)
 * - Persistent `SwarmDecisionInbox` (`swarm_decisions` table, isolated from Bunny main queue)
 * - Safe closed-DB guards preventing post-shutdown SQLite crashes.
 */
export class SwarmStore {
  readonly dbPath: string;
  private db: BetterSqlite3Database;
  private readonly memberAllowsLimitStopReason: boolean;
  private closed = false;

  constructor(dataDir: string, dbFilename = 'swarm.sqlite') {
    this.dbPath = path.join(dataDir, dbFilename);
    this.db = openSwarmSqlite(this.dbPath);
    const membersDdl = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'members'",
      )
      .get() as { readonly sql?: string } | undefined;
    this.memberAllowsLimitStopReason =
      typeof membersDdl?.sql === 'string' && membersDdl.sql.includes("'limit'");
  }

  supportsMemberLimitStopReason(): boolean {
    return this.memberAllowsLimitStopReason;
  }

  isClosed(): boolean {
    return this.closed;
  }

  private requireDb(): BetterSqlite3Database {
    if (this.closed) {
      throw new SwarmStoreClosedError();
    }
    return this.db;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore already-closed errors cleanly.
    }
  }

  // --- Swarms ---

  createSwarm(input: {
    readonly id?: string;
    readonly mode: SwarmMode;
    readonly title: string;
    readonly goal: string;
    readonly coordinatorMemberId?: string;
    readonly sourceConversationId: string;
    readonly rootWorkspacePath: string;
    readonly limits?: SwarmLimits;
  }): SwarmRecord {
    const db = this.requireDb();
    const id = input.id ?? `sw-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const limits = resolveSwarmLimits(input.limits);
    db.prepare(
      `INSERT INTO swarms (
        id, mode, title, goal, status, stop_reason, limits_json, turn_count, stall_nudge_count,
        coordinator_member_id, source_conversation_id, root_workspace_path, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'active', NULL, ?, 0, 0, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.mode,
      input.title,
      input.goal,
      JSON.stringify(limits),
      input.coordinatorMemberId ?? null,
      input.sourceConversationId,
      input.rootWorkspacePath,
      now,
      now,
    );
    const created = this.getSwarm(id);
    if (!created) {
      throw new Error(`Failed to read back created swarm "${id}".`);
    }
    return created;
  }

  getSwarm(swarmId: string): SwarmRecord | undefined {
    const db = this.requireDb();
    const row = db.prepare('SELECT * FROM swarms WHERE id = ?').get(swarmId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapSwarmRow(row) : undefined;
  }

  listSwarms(): readonly SwarmRecord[] {
    const db = this.requireDb();
    const rows = db
      .prepare('SELECT * FROM swarms ORDER BY created_at DESC, id DESC')
      .all() as Record<string, unknown>[];
    return rows.map(mapSwarmRow);
  }

  updateSwarm(
    swarmId: string,
    patch: {
      readonly title?: string;
      readonly status?: SwarmStatus;
      readonly coordinatorMemberId?: string;
      readonly summary?: string;
      readonly reflowedAt?: string;
    },
  ): SwarmRecord | undefined {
    const db = this.requireDb();
    const current = this.getSwarm(swarmId);
    if (!current) return undefined;
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE swarms
       SET title = ?, status = ?, coordinator_member_id = ?, summary = ?, reflowed_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.title ?? current.title,
      patch.status ?? current.status,
      patch.coordinatorMemberId ?? current.coordinatorMemberId ?? null,
      patch.summary !== undefined ? patch.summary : (current.summary ?? null),
      patch.reflowedAt !== undefined
        ? patch.reflowedAt
        : (current.reflowedAt ?? null),
      now,
      swarmId,
    );
    return this.getSwarm(swarmId);
  }

  /**
   * Atomically transitions a swarm from `'active'` to a terminal status (`completed` | `failed` | `stopped`).
   * Returns `undefined` when the swarm does not exist or is already non-active, preventing concurrent
   * finalizations from clobbering each other's terminal status or summary.
   */
  transitionSwarmFromActive(
    swarmId: string,
    nextStatus: Exclude<SwarmStatus, 'active'>,
    summary?: string,
    stopReason?: SwarmStopReason,
  ): SwarmRecord | undefined {
    if (this.closed) return undefined;
    const db = this.requireDb();
    const now = new Date().toISOString();
    const effectiveStopReason: SwarmStopReason =
      stopReason !== undefined
        ? stopReason
        : nextStatus === 'completed'
          ? 'completed'
          : nextStatus === 'failed'
            ? 'failure'
            : 'manual';
    const res = db
      .prepare(
        `UPDATE swarms
         SET status = ?, stop_reason = ?, summary = COALESCE(?, summary), updated_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(nextStatus, effectiveStopReason, summary ?? null, now, swarmId);
    if (res.changes === 0) return undefined;
    return this.getSwarm(swarmId);
  }

  /**
   * Atomically increments `turn_count` for an active swarm ONLY when `turn_count < limits.maxTurns`.
   * Returns `{ allowed: false, turnCount, maxTurns }` when the limit has already been reached.
   */
  incrementSwarmTurnCountIfUnderLimit(swarmId: string): {
    readonly allowed: boolean;
    readonly turnCount: number;
    readonly maxTurns: number;
  } {
    const db = this.requireDb();
    const tx = db.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      if (!swarm) {
        return {
          allowed: false,
          turnCount: 0,
          maxTurns: DEFAULT_SWARM_LIMITS.maxTurns,
        };
      }
      const maxTurns = swarm.limits?.maxTurns ?? DEFAULT_SWARM_LIMITS.maxTurns;
      const current = swarm.turnCount ?? 0;
      if (current >= maxTurns) {
        return { allowed: false, turnCount: current, maxTurns };
      }
      const nextCount = current + 1;
      const now = new Date().toISOString();
      db.prepare(
        'UPDATE swarms SET turn_count = ?, updated_at = ? WHERE id = ?',
      ).run(nextCount, now, swarmId);
      return { allowed: true, turnCount: nextCount, maxTurns };
    });
    return tx.immediate();
  }

  /**
   * Rolls back one turn budget slot if a turn failed during setup or was aborted before starting.
   */
  decrementSwarmTurnCount(swarmId: string): void {
    if (this.closed) return;
    const db = this.requireDb();
    db.prepare(
      'UPDATE swarms SET turn_count = CASE WHEN turn_count > 0 THEN turn_count - 1 ELSE 0 END WHERE id = ?',
    ).run(swarmId);
  }

  incrementSwarmStallNudgeCount(swarmId: string): number {
    const db = this.requireDb();
    const tx = db.transaction(() => {
      const now = new Date().toISOString();
      db.prepare(
        'UPDATE swarms SET stall_nudge_count = stall_nudge_count + 1, updated_at = ? WHERE id = ?',
      ).run(now, swarmId);
      const row = db
        .prepare('SELECT stall_nudge_count FROM swarms WHERE id = ?')
        .get(swarmId) as { readonly stall_nudge_count?: number } | undefined;
      return Number(row?.stall_nudge_count ?? 0);
    });
    return tx.immediate();
  }

  /**
   * Lists terminal (`completed` | `failed` | `stopped`) swarms whose completion reflow was never
   * confirmed (`reflowed_at IS NULL`, e.g. process crashed or reflow failed prior to completion).
   */
  listTerminalSwarmsPendingReflow(): readonly SwarmRecord[] {
    const db = this.requireDb();
    const rows = db
      .prepare(
        `SELECT * FROM swarms
         WHERE status IN ('completed', 'failed', 'stopped') AND reflowed_at IS NULL
         ORDER BY updated_at ASC, id ASC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map(mapSwarmRow);
  }

  /**
   * Atomically stamps `reflowed_at` AFTER a completion reflow write has succeeded (at-least-once).
   */
  markCompletionReflowed(swarmId: string): boolean {
    if (this.closed) return false;
    const db = this.requireDb();
    const now = new Date().toISOString();
    const res = db
      .prepare(
        'UPDATE swarms SET reflowed_at = ?, updated_at = ? WHERE id = ? AND reflowed_at IS NULL',
      )
      .run(now, now, swarmId);
    return res.changes > 0;
  }

  /**
   * Backwards-compatible alias for `markCompletionReflowed`.
   */
  claimCompletionReflow(swarmId: string): boolean {
    return this.markCompletionReflowed(swarmId);
  }

  deleteSwarm(swarmId: string): boolean {
    const db = this.requireDb();
    const res = db.prepare('DELETE FROM swarms WHERE id = ?').run(swarmId);
    return res.changes > 0;
  }

  recordMemberSessionTombstone(
    runtimeSessionId: string,
    swarmId: string,
    memberId: string,
  ): void {
    if (this.closed) return;
    const clean = runtimeSessionId.trim();
    if (!clean) return;
    const db = this.requireDb();
    db.prepare(
      `INSERT OR REPLACE INTO member_session_tombstones (
        runtime_session_id, swarm_id, member_id, recorded_at
      ) VALUES (?, ?, ?, ?)`,
    ).run(clean, swarmId, memberId, new Date().toISOString());
  }

  isMemberSessionTombstoned(runtimeSessionId: string): boolean {
    if (this.closed) return false;
    const clean = runtimeSessionId.trim();
    if (!clean) return false;
    const db = this.requireDb();
    const row = db
      .prepare(
        'SELECT 1 AS found FROM member_session_tombstones WHERE runtime_session_id = ? LIMIT 1',
      )
      .get(clean) as { readonly found?: number } | undefined;
    return Boolean(row?.found);
  }

  /**
   * Atomically creates a Swarm row, its initial member (direct worker or team coordinator),
   * and its initial brief message + pending delivery inside ONE IMMEDIATE SQLite transaction.
   * Any mid-transaction failure rolls back completely so zero orphan swarm/member rows remain.
   */
  createSwarmWithInitialMemberAndBriefAtomic(input: {
    readonly swarm: {
      readonly id?: string;
      readonly mode: SwarmMode;
      readonly title: string;
      readonly goal: string;
      readonly coordinatorMemberId?: string;
      readonly sourceConversationId: string;
      readonly rootWorkspacePath: string;
      readonly limits?: SwarmLimits;
    };
    readonly member: {
      readonly id?: string;
      readonly name: string;
      readonly role: SwarmMemberRole;
      readonly brief: string;
      readonly parentMemberId?: string;
      readonly groupId?: string;
      readonly profileId: string;
      readonly fallbackFromProfileId?: string;
      readonly resolvedModel?: string;
      readonly backendKind: SwarmBackendKind;
      readonly target: WorkerTargetSpec;
      readonly access: WorkerAccessMode;
      readonly workspaceKind: SwarmWorkspaceKind;
      readonly worktreePath?: string;
      readonly branch?: string;
      readonly baseRevision?: string;
      readonly workspaceLifecycle?: SwarmWorkspaceLifecycle;
      readonly state?: SwarmMemberState;
      readonly priority?: SwarmPriority;
    };
    readonly brief: {
      readonly author: string;
      readonly authorType: 'user' | 'system';
      readonly mentions: readonly string[];
      readonly body: string;
    };
  }): {
    readonly swarm: SwarmRecord;
    readonly member: SwarmMemberInternalRecord;
    readonly briefMessage: SwarmMessage;
  } {
    const db = this.requireDb();
    const tx = db.transaction(() => {
      const swarm = this.createSwarm(input.swarm);
      const member = this.createMember({
        swarmId: swarm.id,
        ...input.member,
      });
      const { message: briefMessage } = this.appendMessageWithDeliveries({
        swarmId: swarm.id,
        author: input.brief.author,
        authorType: input.brief.authorType,
        kind: 'brief',
        mentions: input.brief.mentions,
        body: input.brief.body,
        recipientMemberIds: [member.id],
      });
      return { swarm, member, briefMessage };
    });
    return tx.immediate();
  }

  /**
   * Atomically creates a batch of members along with their initial brief messages and pending
   * deliveries inside a single IMMEDIATE SQLite transaction. Any constraint/DB error rolls back
   * the entire batch so no partial members are left behind.
   */
  createMembersWithBriefsAtomic(input: {
    readonly swarmId: string;
    readonly author: string;
    readonly authorMemberId?: string;
    readonly authorType: 'member' | 'user';
    readonly entries: readonly {
      readonly name: string;
      readonly role: SwarmMemberRole;
      readonly brief: string;
      readonly parentMemberId?: string;
      readonly groupId?: string;
      readonly profileId: string;
      readonly fallbackFromProfileId?: string;
      readonly resolvedModel?: string;
      readonly backendKind: SwarmBackendKind;
      readonly target: WorkerTargetSpec;
      readonly access: WorkerAccessMode;
      readonly workspaceKind: SwarmWorkspaceKind;
      readonly worktreePath?: string;
      readonly branch?: string;
      readonly baseRevision?: string;
      readonly workspaceLifecycle?: SwarmWorkspaceLifecycle;
      readonly state?: SwarmMemberState;
      readonly priority?: SwarmPriority;
    }[];
  }): readonly {
    readonly member: SwarmMemberInternalRecord;
    readonly briefMessage: SwarmMessage;
  }[] {
    const db = this.requireDb();
    const tx = db.transaction(() => {
      const results: Array<{
        readonly member: SwarmMemberInternalRecord;
        readonly briefMessage: SwarmMessage;
      }> = [];
      for (const entry of input.entries) {
        const member = this.createMember({
          swarmId: input.swarmId,
          ...entry,
        });
        const { message: briefMessage } = this.appendMessageWithDeliveries({
          swarmId: input.swarmId,
          author: input.author,
          ...(input.authorMemberId
            ? { authorMemberId: input.authorMemberId }
            : {}),
          authorType: input.authorType,
          kind: 'brief',
          mentions: [member.name],
          body: `@${member.name} ${entry.brief}`,
          recipientMemberIds: [member.id],
        });
        results.push({ member, briefMessage });
      }
      return results;
    });
    return tx.immediate();
  }

  // --- Members ---

  createMember(input: {
    readonly id?: string;
    readonly swarmId: string;
    readonly name: string;
    readonly role: SwarmMemberRole;
    readonly brief: string;
    readonly parentMemberId?: string;
    readonly groupId?: string;
    readonly profileId: string;
    readonly fallbackFromProfileId?: string;
    readonly resolvedModel?: string;
    readonly backendKind: SwarmBackendKind;
    readonly target: WorkerTargetSpec;
    readonly access: WorkerAccessMode;
    readonly workspaceKind: SwarmWorkspaceKind;
    readonly worktreePath?: string;
    readonly branch?: string;
    readonly baseRevision?: string;
    readonly workspaceLifecycle?: SwarmWorkspaceLifecycle;
    readonly state?: SwarmMemberState;
    readonly priority?: SwarmPriority;
  }): SwarmMemberInternalRecord {
    const db = this.requireDb();
    const id = input.id ?? `mem-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO members (
        id, swarm_id, name, role, brief, parent_member_id, group_id,
        profile_id, fallback_from_profile_id, resolved_model, backend_kind, target_json,
        access, workspace_kind, worktree_path, branch, base_revision, workspace_lifecycle,
        state, stop_reason, generation, priority, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)`,
    ).run(
      id,
      input.swarmId,
      input.name,
      input.role,
      input.brief,
      input.parentMemberId ?? null,
      input.groupId ?? null,
      input.profileId,
      input.fallbackFromProfileId ?? null,
      input.resolvedModel ?? null,
      input.backendKind,
      JSON.stringify(input.target),
      input.access,
      input.workspaceKind,
      input.worktreePath ?? null,
      input.branch ?? null,
      input.baseRevision ?? null,
      input.workspaceLifecycle ?? 'active',
      input.state ?? 'pending',
      input.priority ?? 'normal',
      now,
      now,
    );
    const created = this.getMemberInternal(id);
    if (!created) {
      throw new Error(`Failed to read back created member "${id}".`);
    }
    return created;
  }

  getMemberInternal(memberId: string): SwarmMemberInternalRecord | undefined {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT * FROM members WHERE id = ?')
      .get(memberId) as Record<string, unknown> | undefined;
    return row ? mapMemberInternalRow(row) : undefined;
  }

  getMemberByNameInternal(
    swarmId: string,
    name: string,
  ): SwarmMemberInternalRecord | undefined {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT * FROM members WHERE swarm_id = ? AND lower(name) = ?')
      .get(swarmId, name.trim().toLowerCase()) as
      | Record<string, unknown>
      | undefined;
    return row ? mapMemberInternalRow(row) : undefined;
  }

  findMemberByRuntimeSessionId(
    runtimeSessionId: string,
  ): SwarmMemberInternalRecord | undefined {
    const db = this.requireDb();
    const clean = runtimeSessionId.trim();
    if (!clean) return undefined;
    const row = db
      .prepare(
        `SELECT m.* FROM members m
         JOIN swarms s ON s.id = m.swarm_id
         WHERE m.runtime_session_id = ?
         ORDER BY CASE WHEN s.status = 'active' THEN 0 ELSE 1 END, m.updated_at DESC
         LIMIT 1`,
      )
      .get(clean) as Record<string, unknown> | undefined;
    return row ? mapMemberInternalRow(row) : undefined;
  }

  listMembersInternal(swarmId: string): readonly SwarmMemberInternalRecord[] {
    const db = this.requireDb();
    const rows = db
      .prepare(
        'SELECT * FROM members WHERE swarm_id = ? ORDER BY created_at ASC, id ASC',
      )
      .all(swarmId) as Record<string, unknown>[];
    return rows.map(mapMemberInternalRow);
  }

  updateMember(
    memberId: string,
    patch: {
      readonly profileId?: string;
      readonly fallbackFromProfileId?: string | null;
      readonly resolvedModel?: string | null;
      readonly backendKind?: SwarmBackendKind;
      readonly target?: WorkerTargetSpec;
      readonly access?: WorkerAccessMode;
      readonly workspaceLifecycle?: SwarmWorkspaceLifecycle;
      readonly state?: SwarmMemberState;
      readonly stopReason?: SwarmStopReason;
      readonly bumpGeneration?: boolean;
      readonly runtimeSessionId?: string | null;
      readonly activeRunId?: string | null;
      readonly queuePosition?: number | null;
      readonly blockedBy?: readonly string[] | null;
      readonly lastOutput?: string | null;
      readonly lastError?: string | null;
    },
  ): SwarmMemberInternalRecord | undefined {
    const db = this.requireDb();
    const current = this.getMemberInternal(memberId);
    if (!current) return undefined;
    const now = new Date().toISOString();
    const nextGen = patch.bumpGeneration
      ? current.generation + 1
      : current.generation;
    const nextBlockedBy =
      patch.blockedBy === undefined
        ? current.blockedBy
          ? JSON.stringify(current.blockedBy)
          : null
        : patch.blockedBy && patch.blockedBy.length > 0
          ? JSON.stringify(patch.blockedBy)
          : null;

    db.prepare(
      `UPDATE members
       SET profile_id = ?, fallback_from_profile_id = ?, resolved_model = ?,
           backend_kind = ?, target_json = ?, access = ?, workspace_lifecycle = ?,
           state = ?, stop_reason = ?, generation = ?, runtime_session_id = ?,
           active_run_id = ?, queue_position = ?, blocked_by_json = ?,
           last_output = ?, last_error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.profileId ?? current.profileId,
      patch.fallbackFromProfileId === undefined
        ? (current.fallbackFromProfileId ?? null)
        : patch.fallbackFromProfileId,
      patch.resolvedModel === undefined
        ? (current.resolvedModel ?? null)
        : patch.resolvedModel,
      patch.backendKind ?? current.backendKind,
      JSON.stringify(patch.target ?? current.target),
      patch.access ?? current.access,
      patch.workspaceLifecycle ?? current.workspaceLifecycle,
      patch.state ?? current.state,
      patch.stopReason === undefined ? current.stopReason : patch.stopReason,
      nextGen,
      patch.runtimeSessionId === undefined
        ? (current.runtimeSessionId ?? null)
        : patch.runtimeSessionId,
      patch.activeRunId === undefined
        ? (current.activeRunId ?? null)
        : patch.activeRunId,
      patch.queuePosition === undefined
        ? (current.queuePosition ?? null)
        : patch.queuePosition,
      nextBlockedBy,
      patch.lastOutput === undefined
        ? (current.lastOutput ?? null)
        : patch.lastOutput,
      patch.lastError === undefined
        ? (current.lastError ?? null)
        : patch.lastError,
      now,
      memberId,
    );
    if (
      typeof patch.runtimeSessionId === 'string' &&
      patch.runtimeSessionId.trim().length > 0
    ) {
      this.recordMemberSessionTombstone(
        patch.runtimeSessionId,
        current.swarmId,
        current.id,
      );
    }
    return this.getMemberInternal(memberId);
  }

  // --- Board Messages & Deliveries ---

  appendMessageWithDeliveries(input: {
    readonly swarmId: string;
    readonly author: string;
    readonly authorMemberId?: string;
    readonly authorType: 'user' | 'system' | 'member';
    readonly kind: SwarmMessageKind;
    readonly mentions: readonly string[];
    readonly body: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly recipientMemberIds: readonly string[];
  }): {
    readonly message: SwarmMessage;
    readonly deliveries: readonly SwarmDeliveryRecord[];
  } {
    const db = this.requireDb();
    const tx = db.transaction(() => {
      const now = new Date().toISOString();
      const seqRow = db
        .prepare(
          'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE swarm_id = ?',
        )
        .get(input.swarmId) as { readonly max_seq?: number } | undefined;
      const nextSeq = Number(seqRow?.max_seq ?? 0) + 1;
      const msgId = `smsg-${randomUUID().slice(0, 12)}`;

      db.prepare(
        `INSERT INTO messages (
          id, swarm_id, seq, author, author_member_id, author_type,
          kind, mentions_json, body, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        msgId,
        input.swarmId,
        nextSeq,
        input.author,
        input.authorMemberId ?? null,
        input.authorType,
        input.kind,
        JSON.stringify([...input.mentions]),
        input.body,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now,
      );

      const deliveries: SwarmDeliveryRecord[] = [];
      const insertDelivery = db.prepare(
        `INSERT INTO deliveries (
          id, swarm_id, message_id, message_seq, recipient_member_id,
          state, run_id, attempt, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, 0, ?, ?)`,
      );

      const uniqueRecipients = [...new Set(input.recipientMemberIds)];
      for (const recipientId of uniqueRecipients) {
        const delId = `del-${randomUUID().slice(0, 12)}`;
        insertDelivery.run(
          delId,
          input.swarmId,
          msgId,
          nextSeq,
          recipientId,
          now,
          now,
        );
        deliveries.push({
          id: delId,
          swarmId: input.swarmId,
          messageId: msgId,
          messageSeq: nextSeq,
          recipientMemberId: recipientId,
          state: 'pending',
          attempt: 0,
          createdAt: now,
          updatedAt: now,
        });
      }

      db.prepare('UPDATE swarms SET updated_at = ? WHERE id = ?').run(
        now,
        input.swarmId,
      );

      const msgRow = db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(msgId) as Record<string, unknown>;
      return {
        message: mapMessageRow(msgRow),
        deliveries,
      };
    });
    return tx.immediate();
  }

  listMessages(
    swarmId: string,
    options?: {
      readonly since?: number;
      readonly limit?: number;
      readonly seqs?: readonly number[];
    },
  ): readonly SwarmMessage[] {
    const db = this.requireDb();
    if (options?.seqs && options.seqs.length > 0) {
      const cleanSeqs = options.seqs.filter(
        (n) => Number.isInteger(n) && n > 0,
      );
      if (cleanSeqs.length === 0) return [];
      const placeholders = cleanSeqs.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT * FROM messages WHERE swarm_id = ? AND seq IN (${placeholders}) ORDER BY seq ASC`,
        )
        .all(swarmId, ...cleanSeqs) as Record<string, unknown>[];
      return rows.map(mapMessageRow);
    }

    const limit =
      options?.limit && Number.isInteger(options.limit) && options.limit > 0
        ? Math.min(options.limit, 200)
        : 100;

    if (options?.since !== undefined && Number.isInteger(options.since)) {
      const rows = db
        .prepare(
          'SELECT * FROM messages WHERE swarm_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
        )
        .all(swarmId, options.since, limit) as Record<string, unknown>[];
      return rows.map(mapMessageRow);
    }

    const rows = db
      .prepare(
        `SELECT * FROM (
          SELECT * FROM messages WHERE swarm_id = ? ORDER BY seq DESC LIMIT ?
        ) ORDER BY seq ASC`,
      )
      .all(swarmId, limit) as Record<string, unknown>[];
    return rows.map(mapMessageRow);
  }

  getLastMessageSeq(swarmId: string): number {
    const db = this.requireDb();
    const row = db
      .prepare(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE swarm_id = ?',
      )
      .get(swarmId) as { readonly max_seq?: number } | undefined;
    return Number(row?.max_seq ?? 0);
  }

  getMessageBySeq(swarmId: string, seq: number): SwarmMessage | undefined {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT * FROM messages WHERE swarm_id = ? AND seq = ?')
      .get(swarmId, seq) as Record<string, unknown> | undefined;
    return row ? mapMessageRow(row) : undefined;
  }

  claimPendingDeliveries(
    memberId: string,
    runId: string,
  ): readonly ClaimedDeliveryBatchItem[] {
    const db = this.requireDb();
    const tx = db.transaction(() => {
      const now = new Date().toISOString();
      const pendingRows = db
        .prepare(
          `SELECT * FROM deliveries
           WHERE recipient_member_id = ? AND state = 'pending'
           ORDER BY message_seq ASC`,
        )
        .all(memberId) as Record<string, unknown>[];
      if (pendingRows.length === 0) return [];

      const updateStmt = db.prepare(
        `UPDATE deliveries
         SET state = 'dispatched', run_id = ?, attempt = attempt + 1, updated_at = ?
         WHERE id = ? AND state = 'pending'`,
      );
      const getMsgStmt = db.prepare('SELECT * FROM messages WHERE id = ?');

      const claimed: ClaimedDeliveryBatchItem[] = [];
      for (const rawDel of pendingRows) {
        const del = mapDeliveryRow(rawDel);
        const res = updateStmt.run(runId, now, del.id);
        if (res.changes === 0) continue;
        const msgRow = getMsgStmt.get(del.messageId) as
          | Record<string, unknown>
          | undefined;
        if (!msgRow) continue;
        claimed.push({
          delivery: {
            ...del,
            state: 'dispatched',
            runId,
            attempt: del.attempt + 1,
            updatedAt: now,
          },
          message: mapMessageRow(msgRow),
        });
      }
      return claimed;
    });
    return tx.immediate();
  }

  completeDeliveries(deliveryIds: readonly string[]): void {
    if (deliveryIds.length === 0 || this.closed) return;
    const db = this.requireDb();
    const now = new Date().toISOString();
    const stmt = db.prepare(
      `UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE id = ? AND state = 'dispatched'`,
    );
    const tx = db.transaction(() => {
      for (const id of deliveryIds) {
        stmt.run(now, id);
      }
    });
    tx.immediate();
  }

  revertDeliveriesToPending(deliveryIds: readonly string[]): void {
    if (deliveryIds.length === 0 || this.closed) return;
    const db = this.requireDb();
    const now = new Date().toISOString();
    const stmt = db.prepare(
      `UPDATE deliveries SET state = 'pending', run_id = NULL, updated_at = ? WHERE id = ? AND state = 'dispatched'`,
    );
    const tx = db.transaction(() => {
      for (const id of deliveryIds) {
        stmt.run(now, id);
      }
    });
    tx.immediate();
  }

  cancelDeliveriesForMember(memberId: string): number {
    if (this.closed) return 0;
    const db = this.requireDb();
    const now = new Date().toISOString();
    const res = db
      .prepare(
        `UPDATE deliveries
         SET state = 'canceled', updated_at = ?
         WHERE recipient_member_id = ? AND state IN ('pending', 'dispatched')`,
      )
      .run(now, memberId);
    return res.changes;
  }

  cancelDeliveriesForSwarm(swarmId: string): number {
    if (this.closed) return 0;
    const db = this.requireDb();
    const now = new Date().toISOString();
    const res = db
      .prepare(
        `UPDATE deliveries
         SET state = 'canceled', updated_at = ?
         WHERE swarm_id = ? AND state IN ('pending', 'dispatched')`,
      )
      .run(now, swarmId);
    return res.changes;
  }

  listDeliveriesForSwarm(swarmId: string): readonly SwarmDeliveryRecord[] {
    const db = this.requireDb();
    const rows = db
      .prepare(
        'SELECT * FROM deliveries WHERE swarm_id = ? ORDER BY message_seq ASC, created_at ASC',
      )
      .all(swarmId) as Record<string, unknown>[];
    return rows.map(mapDeliveryRow);
  }

  hasDeliveredDeliveryForMember(memberId: string): boolean {
    if (this.closed) return false;
    const db = this.requireDb();
    const row = db
      .prepare(
        `SELECT 1 AS found FROM deliveries WHERE recipient_member_id = ? AND state = 'delivered' LIMIT 1`,
      )
      .get(memberId) as { readonly found?: number } | undefined;
    return Boolean(row?.found);
  }

  listPendingDeliveryAuthorIdsByMember(
    swarmId: string,
  ): Map<string, Set<string | null>> {
    const db = this.requireDb();
    const rows = db
      .prepare(
        `SELECT d.recipient_member_id, m.author_member_id
         FROM deliveries d
         JOIN messages m ON m.id = d.message_id
         WHERE d.swarm_id = ? AND d.state = 'pending'`,
      )
      .all(swarmId) as Array<{
      readonly recipient_member_id: string;
      readonly author_member_id: string | null;
    }>;
    const map = new Map<string, Set<string | null>>();
    for (const row of rows) {
      let authors = map.get(row.recipient_member_id);
      if (!authors) {
        authors = new Set<string | null>();
        map.set(row.recipient_member_id, authors);
      }
      authors.add(
        typeof row.author_member_id === 'string' && row.author_member_id
          ? row.author_member_id
          : null,
      );
    }
    return map;
  }

  countPendingDeliveriesByMember(swarmId: string): Map<string, number> {
    const db = this.requireDb();
    const rows = db
      .prepare(
        `SELECT recipient_member_id, COUNT(*) AS cnt
         FROM deliveries
         WHERE swarm_id = ? AND state = 'pending'
         GROUP BY recipient_member_id`,
      )
      .all(swarmId) as Array<{
      readonly recipient_member_id: string;
      readonly cnt: number;
    }>;
    const map = new Map<string, number>();
    for (const row of rows) {
      map.set(row.recipient_member_id, Number(row.cnt));
    }
    return map;
  }

  /**
   * Counts active (`pending` or `dispatched`) deliveries for eligible members ONLY,
   * explicitly filtering out `killed` and manually stopped (`state='stopped' AND stop_reason='manual'`)
   * members so their stale deliveries never block stall detection.
   */
  countActiveDeliveriesForSwarm(swarmId: string): number {
    const db = this.requireDb();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM deliveries d
         JOIN members m ON m.id = d.recipient_member_id
         WHERE d.swarm_id = ?
           AND d.state IN ('pending', 'dispatched')
           AND m.state != 'killed'
           AND NOT (m.state = 'stopped' AND m.stop_reason = 'manual')`,
      )
      .get(swarmId) as { readonly cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Graceful shutdown persistence invariant (PR #55 E3 + WP-C12):
   * - Reverts confirmed-cancel `dispatched` deliveries back to `pending` so work resumes cleanly on restart.
   * - Does NOT revert unconfirmed-cancel runs (`excludeRunIds` / `excludeMemberIds`) back to `pending`;
   *   instead marks those deliveries `canceled` and pauses those members as `stopped(stopReason = 'failure')`
   *   so a potentially still-running process is never blindly re-dispatched on restart.
   * - Transitions remaining `working` members in `active` swarms to `stopped` with `stop_reason = 'restart'`.
   */
  revertDispatchedToPendingForShutdown(options?: {
    readonly excludeRunIds?: readonly string[];
    readonly excludeMemberIds?: readonly string[];
  }): {
    readonly revertedDeliveries: number;
    readonly pausedMembers: number;
  } {
    if (this.closed) {
      return { revertedDeliveries: 0, pausedMembers: 0 };
    }
    const db = this.requireDb();
    const excludeRunIds = [...new Set(options?.excludeRunIds ?? [])].filter(
      Boolean,
    );
    const excludeMemberIds = [
      ...new Set(options?.excludeMemberIds ?? []),
    ].filter(Boolean);

    const tx = db.transaction(() => {
      const now = new Date().toISOString();

      // 1. Unconfirmed-cancel runs MUST NOT revert to `pending`: cancel their dispatched deliveries
      //    and mark their member rows stopped(failure) so restart never double-dispatches them.
      if (excludeRunIds.length > 0) {
        const runPh = excludeRunIds.map(() => '?').join(', ');
        db.prepare(
          `UPDATE deliveries
           SET state = 'canceled', updated_at = ?
           WHERE state = 'dispatched' AND run_id IN (${runPh})`,
        ).run(now, ...excludeRunIds);
      }
      if (excludeMemberIds.length > 0) {
        const memPh = excludeMemberIds.map(() => '?').join(', ');
        db.prepare(
          `UPDATE deliveries
           SET state = 'canceled', updated_at = ?
           WHERE state = 'dispatched' AND recipient_member_id IN (${memPh})`,
        ).run(now, ...excludeMemberIds);
        db.prepare(
          `UPDATE members
           SET state = 'stopped', stop_reason = 'failure', active_run_id = NULL,
               queue_position = NULL, blocked_by_json = NULL,
               last_error = 'Shutdown timed out with unconfirmed cancellation; delivery was not auto-requeued.',
               updated_at = ?
           WHERE state = 'working' AND id IN (${memPh})`,
        ).run(now, ...excludeMemberIds);
      }

      const delRes = db
        .prepare(
          `UPDATE deliveries
           SET state = 'pending', run_id = NULL, updated_at = ?
           WHERE state = 'dispatched'`,
        )
        .run(now);
      const memRes = db
        .prepare(
          `UPDATE members
           SET state = 'stopped', stop_reason = 'restart', active_run_id = NULL,
               queue_position = NULL, blocked_by_json = NULL, updated_at = ?
           WHERE state = 'working'
             AND swarm_id IN (SELECT id FROM swarms WHERE status = 'active')`,
        )
        .run(now);
      // Also clear any stray `working` rows on terminal swarms so they never remain stuck `working`.
      db.prepare(
        `UPDATE members
         SET state = 'stopped',
             stop_reason = COALESCE(stop_reason, 'completed'),
             active_run_id = NULL, queue_position = NULL, blocked_by_json = NULL, updated_at = ?
         WHERE state = 'working'
           AND swarm_id IN (SELECT id FROM swarms WHERE status != 'active')`,
      ).run(now);
      // Clear transient in-memory unconfirmed-cancel markers regardless of member state on shutdown.
      db.prepare(
        `UPDATE members
         SET blocked_by_json = NULL, updated_at = ?
         WHERE blocked_by_json = '["unconfirmed-cancel"]'`,
      ).run(now);
      return {
        revertedDeliveries: delRes.changes,
        pausedMembers: memRes.changes,
      };
    });
    return tx.immediate();
  }

  listRestartStoppedMemberIds(): readonly string[] {
    if (this.closed) return [];
    const db = this.requireDb();
    const rows = db
      .prepare(
        `SELECT m.id FROM members m
         JOIN swarms s ON s.id = m.swarm_id
         WHERE s.status = 'active'
           AND m.state = 'stopped'
           AND m.stop_reason = 'restart'`,
      )
      .all() as Array<{ readonly id: string }>;
    return rows.map((r) => String(r.id));
  }

  // --- Retained Worktrees Registry (WP-C11) ---

  recordRetainedWorktree(input: {
    readonly swarmId: string;
    readonly swarmTitle: string;
    readonly memberId: string;
    readonly memberName: string;
    readonly sourceWorkspacePath: string;
    readonly worktreePath: string;
    readonly branch?: string;
    readonly baseRevision?: string;
    readonly reason: string;
  }): StoredRetainedWorktree {
    const db = this.requireDb();
    const existing = db
      .prepare('SELECT * FROM retained_worktrees WHERE worktree_path = ?')
      .get(input.worktreePath) as Record<string, unknown> | undefined;
    const now = new Date().toISOString();
    if (existing) {
      const id = String(existing.id);
      db.prepare(
        `UPDATE retained_worktrees
         SET swarm_id = ?, swarm_title = ?, member_id = ?, member_name = ?,
             source_workspace_path = ?, branch = ?, base_revision = ?,
             reason = ?, retained_at = ?
         WHERE id = ?`,
      ).run(
        input.swarmId,
        input.swarmTitle,
        input.memberId,
        input.memberName,
        input.sourceWorkspacePath,
        input.branch ?? null,
        input.baseRevision ?? null,
        input.reason,
        now,
        id,
      );
      const updated = this.getRetainedWorktree(id);
      if (updated) return updated;
    }
    const id = `rwt-${randomUUID().slice(0, 12)}`;
    db.prepare(
      `INSERT INTO retained_worktrees (
        id, swarm_id, swarm_title, member_id, member_name,
        source_workspace_path, worktree_path, branch, base_revision,
        reason, retained_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.swarmId,
      input.swarmTitle,
      input.memberId,
      input.memberName,
      input.sourceWorkspacePath,
      input.worktreePath,
      input.branch ?? null,
      input.baseRevision ?? null,
      input.reason,
      now,
    );
    const created = this.getRetainedWorktree(id);
    if (!created) {
      throw new Error(`Failed to read back retained worktree "${id}".`);
    }
    return created;
  }

  getRetainedWorktree(id: string): StoredRetainedWorktree | undefined {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT * FROM retained_worktrees WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapRetainedWorktreeRow(row) : undefined;
  }

  listRetainedWorktrees(): readonly StoredRetainedWorktree[] {
    const db = this.requireDb();
    const rows = db
      .prepare(
        'SELECT * FROM retained_worktrees ORDER BY retained_at DESC, id DESC',
      )
      .all() as Record<string, unknown>[];
    return rows.map(mapRetainedWorktreeRow);
  }

  deleteRetainedWorktree(id: string): boolean {
    if (this.closed) return false;
    const db = this.requireDb();
    const res = db
      .prepare('DELETE FROM retained_worktrees WHERE id = ?')
      .run(id);
    return res.changes > 0;
  }

  deleteRetainedWorktreeByPath(worktreePath: string): boolean {
    if (this.closed) return false;
    const db = this.requireDb();
    const res = db
      .prepare('DELETE FROM retained_worktrees WHERE worktree_path = ?')
      .run(worktreePath);
    return res.changes > 0;
  }

  /**
   * Startup crash-recovery invariant:
   * - Reverts any stale `dispatched` deliveries to `pending`.
   * - Transitions stale `working` members in active swarms to `stopped` (`stop_reason = 'restart'`).
   * - Fail-closes any orphaned `pending` decisions left over from a previous process (`reply = 'deny'`).
   */
  recoverAfterRestart(): SwarmRestartRecoveryReport {
    const db = this.requireDb();
    const tx = db.transaction(() => {
      const now = new Date().toISOString();
      const delRes = db
        .prepare(
          `UPDATE deliveries
           SET state = 'pending', run_id = NULL, updated_at = ?
           WHERE state = 'dispatched'`,
        )
        .run(now);
      const memRes = db
        .prepare(
          `UPDATE members
           SET state = 'stopped', stop_reason = 'restart', active_run_id = NULL,
               queue_position = NULL, blocked_by_json = NULL, updated_at = ?
           WHERE state = 'working'
             AND swarm_id IN (SELECT id FROM swarms WHERE status = 'active')`,
        )
        .run(now);
      db.prepare(
        `UPDATE members
         SET state = 'stopped',
             stop_reason = COALESCE(stop_reason, 'completed'),
             active_run_id = NULL, queue_position = NULL, blocked_by_json = NULL, updated_at = ?
         WHERE state = 'working'
           AND swarm_id IN (SELECT id FROM swarms WHERE status != 'active')`,
      ).run(now);
      // Clear stale in-memory unconfirmed-cancel markers from a previous Core process.
      db.prepare(
        `UPDATE members
         SET blocked_by_json = NULL, updated_at = ?
         WHERE blocked_by_json = '["unconfirmed-cancel"]'`,
      ).run(now);
      const decRes = db
        .prepare(
          `UPDATE swarm_decisions
           SET state = 'canceled', reply = 'deny', resolution_reason = 'process_restarted',
               updated_at = ?, resolved_at = ?
           WHERE state = 'pending'`,
        )
        .run(now, now);
      return {
        revertedDeliveries: delRes.changes,
        pausedMembers: memRes.changes,
        canceledDecisions: decRes.changes,
      };
    });
    return tx.immediate();
  }

  // --- Persistent SwarmDecisionInbox (`swarm_decisions`) ---

  createDecision(input: {
    readonly id?: string;
    readonly swarmId: string;
    readonly memberId: string;
    readonly memberName: string;
    readonly requestId: string;
    readonly toolName: string;
    readonly target: string;
    readonly action: string;
    readonly reason?: string;
    readonly items?: readonly string[];
    readonly state?: SwarmDecisionState;
    readonly reply?: PermissionReply;
    readonly resolutionReason?: string;
  }): SwarmDecisionRecord {
    const db = this.requireDb();
    const id = input.id ?? `sdec-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const state = input.state ?? 'pending';
    const resolvedAt = state === 'pending' ? null : now;
    db.prepare(
      `INSERT INTO swarm_decisions (
        id, swarm_id, member_id, member_name, request_id, tool_name, target,
        action, reason, items_json, state, reply, resolution_reason,
        created_at, updated_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.swarmId,
      input.memberId,
      input.memberName,
      input.requestId,
      input.toolName,
      input.target,
      input.action,
      input.reason ?? null,
      input.items && input.items.length > 0
        ? JSON.stringify([...input.items])
        : null,
      state,
      input.reply ?? null,
      input.resolutionReason ?? null,
      now,
      now,
      resolvedAt,
    );
    const created = this.getDecision(id);
    if (!created) {
      throw new Error(`Failed to read back created swarm decision "${id}".`);
    }
    return created;
  }

  getDecision(decisionId: string): SwarmDecisionRecord | undefined {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT * FROM swarm_decisions WHERE id = ?')
      .get(decisionId) as Record<string, unknown> | undefined;
    return row ? mapDecisionRow(row) : undefined;
  }

  listDecisions(
    swarmId: string,
    options?: { readonly pendingOnly?: boolean },
  ): readonly SwarmDecisionRecord[] {
    const db = this.requireDb();
    const sql = options?.pendingOnly
      ? `SELECT * FROM swarm_decisions WHERE swarm_id = ? AND state = 'pending' ORDER BY created_at ASC`
      : 'SELECT * FROM swarm_decisions WHERE swarm_id = ? ORDER BY created_at ASC';
    const rows = db.prepare(sql).all(swarmId) as Record<string, unknown>[];
    return rows.map(mapDecisionRow);
  }

  countPendingDecisions(swarmId: string): number {
    const db = this.requireDb();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM swarm_decisions WHERE swarm_id = ? AND state = 'pending'`,
      )
      .get(swarmId) as { readonly cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Atomically resolves a decision ONLY if it is still `'pending'` (single-resolution idempotency).
   */
  resolveDecisionIfPending(input: {
    readonly decisionId: string;
    readonly state: Exclude<SwarmDecisionState, 'pending'>;
    readonly reply: PermissionReply;
    readonly resolutionReason?: string;
  }): SwarmDecisionRecord | undefined {
    if (this.closed) return undefined;
    const db = this.requireDb();
    const now = new Date().toISOString();
    const res = db
      .prepare(
        `UPDATE swarm_decisions
         SET state = ?, reply = ?, resolution_reason = ?, updated_at = ?, resolved_at = ?
         WHERE id = ? AND state = 'pending'`,
      )
      .run(
        input.state,
        input.reply,
        input.resolutionReason ?? null,
        now,
        now,
        input.decisionId,
      );
    if (res.changes === 0) return undefined;
    return this.getDecision(input.decisionId);
  }

  cancelPendingDecisionsWhere(
    scope:
      | { readonly kind: 'member'; readonly memberId: string }
      | { readonly kind: 'swarm'; readonly swarmId: string }
      | { readonly kind: 'all' },
    resolutionReason: string,
    state: 'canceled' | 'expired' = 'canceled',
  ): readonly SwarmDecisionRecord[] {
    if (this.closed) return [];
    const db = this.requireDb();
    const tx = db.transaction(() => {
      let pendingRows: Record<string, unknown>[];
      if (scope.kind === 'member') {
        pendingRows = db
          .prepare(
            `SELECT id FROM swarm_decisions WHERE member_id = ? AND state = 'pending'`,
          )
          .all(scope.memberId) as Record<string, unknown>[];
      } else if (scope.kind === 'swarm') {
        pendingRows = db
          .prepare(
            `SELECT id FROM swarm_decisions WHERE swarm_id = ? AND state = 'pending'`,
          )
          .all(scope.swarmId) as Record<string, unknown>[];
      } else {
        pendingRows = db
          .prepare(`SELECT id FROM swarm_decisions WHERE state = 'pending'`)
          .all() as Record<string, unknown>[];
      }

      if (pendingRows.length === 0) return [];
      const now = new Date().toISOString();
      const updateStmt = db.prepare(
        `UPDATE swarm_decisions
         SET state = ?, reply = 'deny', resolution_reason = ?, updated_at = ?, resolved_at = ?
         WHERE id = ? AND state = 'pending'`,
      );
      const getStmt = db.prepare('SELECT * FROM swarm_decisions WHERE id = ?');
      const updated: SwarmDecisionRecord[] = [];
      for (const row of pendingRows) {
        const id = String(row.id);
        const res = updateStmt.run(state, resolutionReason, now, now, id);
        if (res.changes > 0) {
          const rec = getStmt.get(id) as Record<string, unknown> | undefined;
          if (rec) updated.push(mapDecisionRow(rec));
        }
      }
      return updated;
    });
    return tx.immediate();
  }
}
