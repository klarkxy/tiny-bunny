import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type {
  SwarmCoordinatorMode,
  SwarmDeliveryMode,
  SwarmDeliveryState,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMessage,
  SwarmMessageKind,
  SwarmStatus,
  SwarmStopReason,
  SwarmWorkspaceAccess,
  SwarmWorkspaceKind,
  SwarmWorkspaceLifecycle,
} from '@tiny-bunny/shared-contract';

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

function openBetterSqlite3(dbPath: string): BetterSqlite3Database {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const BetterSqlite3 = requireFromHere('better-sqlite3') as BetterSqlite3Constructor;
  const db = new BetterSqlite3(dbPath, { timeout: 5_000 });
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

export interface SwarmRow {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly coordinatorMemberId: string;
  readonly coordinatorMode: SwarmCoordinatorMode;
  readonly sourceSessionId?: string;
  readonly sourceConversationId?: string;
  readonly rootWorkspacePath: string;
  readonly status: SwarmStatus;
  readonly summary?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SwarmWorkspaceRow {
  readonly id: string;
  readonly swarmId: string;
  readonly kind: SwarmWorkspaceKind;
  readonly path: string;
  readonly sourceWorkspaceId?: string;
  readonly baseRevision?: string;
  readonly branch?: string;
  readonly lifecycle: SwarmWorkspaceLifecycle;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SwarmMemberRow {
  readonly id: string;
  readonly swarmId: string;
  readonly name: string;
  readonly role: SwarmMemberRole;
  readonly brief: string;
  readonly parentMemberId?: string;
  readonly groupId?: string;
  readonly runtimeSessionId?: string;
  readonly generation: number;
  readonly model?: string;
  readonly workspaceId: string;
  readonly access: SwarmWorkspaceAccess;
  readonly state: SwarmMemberState;
  readonly stopReason: SwarmStopReason;
  readonly activeTurnId?: string;
  readonly lastError?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SwarmDeliveryRow {
  readonly id: string;
  readonly swarmId: string;
  readonly messageId: string;
  readonly messageSeq: number;
  readonly recipientMemberId: string;
  readonly mode: SwarmDeliveryMode;
  readonly state: SwarmDeliveryState;
  readonly turnId?: string;
  readonly upstreamQueueItemId?: string;
  readonly attempt: number;
  readonly leaseUntil?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RestartRecoveryReport {
  readonly activeSwarms: number;
  readonly restartedMembers: readonly { readonly swarmId: string; readonly memberId: string }[];
  readonly recoveredDeliveries: number;
  readonly manuallyStoppedPreserved: number;
}

const SWARM_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS swarms (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  coordinator_member_id TEXT NOT NULL,
  coordinator_mode TEXT NOT NULL CHECK (coordinator_mode IN ('fork', 'attach')),
  source_session_id TEXT,
  source_conversation_id TEXT,
  root_workspace_path TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'finished', 'archived')),
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('inherit', 'share', 'branch')),
  path TEXT NOT NULL,
  source_workspace_id TEXT,
  base_revision TEXT,
  branch TEXT,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'retained', 'cleaned')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('swarm-coordinator', 'swarm-worker', 'swarm-readonly')),
  brief TEXT NOT NULL,
  parent_member_id TEXT,
  group_id TEXT,
  runtime_session_id TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  model TEXT,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  access TEXT NOT NULL CHECK (access IN ('read', 'write')),
  state TEXT NOT NULL CHECK (state IN ('waiting', 'working', 'stopped', 'killed')),
  stop_reason TEXT CHECK (stop_reason IN ('restart', 'manual', 'failure') OR stop_reason IS NULL),
  active_turn_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(swarm_id, name)
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  author_member_id TEXT,
  author_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('brief', 'post', 'system', 'decision', 'finish')),
  mentions_json TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(swarm_id, seq)
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  message_seq INTEGER NOT NULL,
  recipient_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('wake', 'steer')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'completed', 'failed', 'canceled')),
  turn_id TEXT,
  upstream_queue_item_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_members_swarm ON members(swarm_id);
CREATE INDEX IF NOT EXISTS idx_members_runtime_session ON members(runtime_session_id);
CREATE INDEX IF NOT EXISTS idx_workspaces_swarm ON workspaces(swarm_id);
CREATE INDEX IF NOT EXISTS idx_messages_swarm_seq ON messages(swarm_id, seq);
CREATE INDEX IF NOT EXISTS idx_deliveries_recipient_state ON deliveries(recipient_member_id, state, message_seq);
CREATE INDEX IF NOT EXISTS idx_deliveries_swarm_state ON deliveries(swarm_id, state);
`;

function mapSwarmRow(raw: Record<string, unknown>): SwarmRow {
  return {
    id: String(raw.id),
    title: String(raw.title),
    goal: String(raw.goal),
    coordinatorMemberId: String(raw.coordinator_member_id),
    coordinatorMode: raw.coordinator_mode as SwarmCoordinatorMode,
    ...(typeof raw.source_session_id === 'string' && raw.source_session_id
      ? { sourceSessionId: raw.source_session_id }
      : {}),
    ...(typeof raw.source_conversation_id === 'string' && raw.source_conversation_id
      ? { sourceConversationId: raw.source_conversation_id }
      : {}),
    rootWorkspacePath: String(raw.root_workspace_path),
    status: raw.status as SwarmStatus,
    ...(typeof raw.summary === 'string' ? { summary: raw.summary } : {}),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
  };
}

function mapWorkspaceRow(raw: Record<string, unknown>): SwarmWorkspaceRow {
  return {
    id: String(raw.id),
    swarmId: String(raw.swarm_id),
    kind: raw.kind as SwarmWorkspaceKind,
    path: String(raw.path),
    ...(typeof raw.source_workspace_id === 'string' && raw.source_workspace_id
      ? { sourceWorkspaceId: raw.source_workspace_id }
      : {}),
    ...(typeof raw.base_revision === 'string' && raw.base_revision
      ? { baseRevision: raw.base_revision }
      : {}),
    ...(typeof raw.branch === 'string' && raw.branch ? { branch: raw.branch } : {}),
    lifecycle: raw.lifecycle as SwarmWorkspaceLifecycle,
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
  };
}

function mapMemberRow(raw: Record<string, unknown>): SwarmMemberRow {
  return {
    id: String(raw.id),
    swarmId: String(raw.swarm_id),
    name: String(raw.name),
    role: raw.role as SwarmMemberRole,
    brief: String(raw.brief),
    ...(typeof raw.parent_member_id === 'string' && raw.parent_member_id
      ? { parentMemberId: raw.parent_member_id }
      : {}),
    ...(typeof raw.group_id === 'string' && raw.group_id ? { groupId: raw.group_id } : {}),
    ...(typeof raw.runtime_session_id === 'string' && raw.runtime_session_id
      ? { runtimeSessionId: raw.runtime_session_id }
      : {}),
    generation: Number(raw.generation ?? 1),
    ...(typeof raw.model === 'string' && raw.model ? { model: raw.model } : {}),
    workspaceId: String(raw.workspace_id),
    access: raw.access as SwarmWorkspaceAccess,
    state: raw.state as SwarmMemberState,
    stopReason: (raw.stop_reason ?? null) as SwarmStopReason,
    ...(typeof raw.active_turn_id === 'string' && raw.active_turn_id
      ? { activeTurnId: raw.active_turn_id }
      : {}),
    ...(typeof raw.last_error === 'string' && raw.last_error
      ? { lastError: raw.last_error }
      : {}),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
  };
}

function mapMessageRow(raw: Record<string, unknown>): SwarmMessage {
  let mentions: string[] = [];
  try {
    const parsed = JSON.parse(String(raw.mentions_json ?? '[]'));
    if (Array.isArray(parsed)) mentions = parsed.map((x) => String(x));
  } catch {
    mentions = [];
  }
  let metadata: Record<string, unknown> | undefined;
  if (typeof raw.metadata_json === 'string' && raw.metadata_json.trim()) {
    try {
      const parsed = JSON.parse(raw.metadata_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>;
      }
    } catch {
      metadata = undefined;
    }
  }
  return {
    id: String(raw.id),
    swarmId: String(raw.swarm_id),
    seq: Number(raw.seq),
    ...(typeof raw.author_member_id === 'string' && raw.author_member_id
      ? { authorMemberId: raw.author_member_id }
      : {}),
    authorName: String(raw.author_name),
    kind: raw.kind as SwarmMessageKind,
    mentions,
    body: String(raw.body),
    ...(metadata ? { metadata } : {}),
    createdAt: String(raw.created_at),
  };
}

function mapDeliveryRow(raw: Record<string, unknown>): SwarmDeliveryRow {
  return {
    id: String(raw.id),
    swarmId: String(raw.swarm_id),
    messageId: String(raw.message_id),
    messageSeq: Number(raw.message_seq),
    recipientMemberId: String(raw.recipient_member_id),
    mode: raw.mode as SwarmDeliveryMode,
    state: raw.state as SwarmDeliveryState,
    ...(typeof raw.turn_id === 'string' && raw.turn_id ? { turnId: raw.turn_id } : {}),
    ...(typeof raw.upstream_queue_item_id === 'string' && raw.upstream_queue_item_id
      ? { upstreamQueueItemId: raw.upstream_queue_item_id }
      : {}),
    attempt: Number(raw.attempt ?? 0),
    ...(typeof raw.lease_until === 'number' ? { leaseUntil: raw.lease_until } : {}),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
  };
}

/**
 * Dedicated SQLite control-plane store (`<dataDir>/tiny-bunny-swarm.sqlite`) holding the 5
 * authoritative Swarm execution tables: `swarms`, `members`, `messages`, `deliveries`, `workspaces`.
 */
export class SwarmStore {
  readonly dbPath: string;
  private readonly db: BetterSqlite3Database;
  private closed = false;

  constructor(dataDir: string) {
    this.dbPath = path.join(dataDir, 'tiny-bunny-swarm.sqlite');
    this.db = openBetterSqlite3(this.dbPath);
    this.db.exec(SWARM_SCHEMA_SQL);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Creates a new Swarm with its root workspace, coordinator member, and initial board message atomically. */
  createSwarmWithCoordinator(input: {
    readonly swarmId: string;
    readonly title: string;
    readonly goal: string;
    readonly coordinatorMemberId: string;
    readonly coordinatorMode: SwarmCoordinatorMode;
    readonly sourceSessionId?: string;
    readonly sourceConversationId?: string;
    readonly rootWorkspaceId: string;
    readonly rootWorkspacePath: string;
    readonly rootBaseRevision?: string;
    readonly rootBranch?: string;
    readonly coordinatorRuntimeSessionId?: string;
    readonly coordinatorModel?: string;
    readonly coordinatorBrief: string;
    readonly enqueueInitialDelivery?: boolean;
  }): {
    readonly swarm: SwarmRow;
    readonly workspace: SwarmWorkspaceRow;
    readonly coordinator: SwarmMemberRow;
    readonly message: SwarmMessage;
    readonly delivery?: SwarmDeliveryRow;
  } {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO swarms (
            id, title, goal, coordinator_member_id, coordinator_mode,
            source_session_id, source_conversation_id, root_workspace_path,
            status, summary, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
        )
        .run(
          input.swarmId,
          input.title,
          input.goal,
          input.coordinatorMemberId,
          input.coordinatorMode,
          input.sourceSessionId ?? null,
          input.sourceConversationId ?? null,
          input.rootWorkspacePath,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO workspaces (
            id, swarm_id, kind, path, source_workspace_id, base_revision, branch,
            lifecycle, created_at, updated_at
          ) VALUES (?, ?, 'inherit', ?, NULL, ?, ?, 'active', ?, ?)`,
        )
        .run(
          input.rootWorkspaceId,
          input.swarmId,
          input.rootWorkspacePath,
          input.rootBaseRevision ?? null,
          input.rootBranch ?? null,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO members (
            id, swarm_id, name, role, brief, parent_member_id, group_id,
            runtime_session_id, generation, model, workspace_id, access,
            state, stop_reason, active_turn_id, last_error, created_at, updated_at
          ) VALUES (?, ?, 'coordinator', 'swarm-coordinator', ?, NULL, NULL, ?, 1, ?, ?, 'write', 'waiting', NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          input.coordinatorMemberId,
          input.swarmId,
          input.coordinatorBrief,
          input.coordinatorRuntimeSessionId ?? null,
          input.coordinatorModel ?? null,
          input.rootWorkspaceId,
          now,
          now,
        );

      const messageId = `smsg-${randomUUID().slice(0, 12)}`;
      this.db
        .prepare(
          `INSERT INTO messages (
            id, swarm_id, seq, author_member_id, author_name, kind,
            mentions_json, body, metadata_json, created_at
          ) VALUES (?, ?, 1, NULL, 'user', 'brief', ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          input.swarmId,
          JSON.stringify(['coordinator']),
          input.coordinatorBrief,
          JSON.stringify({ kickoff: true }),
          now,
        );

      let delivery: SwarmDeliveryRow | undefined;
      if (input.enqueueInitialDelivery !== false) {
        const deliveryId = `sdel-${randomUUID().slice(0, 12)}`;
        this.db
          .prepare(
            `INSERT INTO deliveries (
              id, swarm_id, message_id, message_seq, recipient_member_id,
              mode, state, turn_id, upstream_queue_item_id, attempt, lease_until,
              created_at, updated_at
            ) VALUES (?, ?, ?, 1, ?, 'wake', 'pending', NULL, NULL, 0, NULL, ?, ?)`,
          )
          .run(deliveryId, input.swarmId, messageId, input.coordinatorMemberId, now, now);
        delivery = this.getDelivery(deliveryId)!;
      }

      return {
        swarm: this.getSwarm(input.swarmId)!,
        workspace: this.getWorkspace(input.rootWorkspaceId)!,
        coordinator: this.getMember(input.coordinatorMemberId)!,
        message: this.getMessageBySeq(input.swarmId, 1)!,
        ...(delivery ? { delivery } : {}),
      };
    });
    return tx();
  }

  listSwarms(): readonly SwarmRow[] {
    const rows = this.db
      .prepare('SELECT * FROM swarms ORDER BY updated_at DESC, created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map(mapSwarmRow);
  }

  getSwarm(swarmId: string): SwarmRow | undefined {
    const row = this.db.prepare('SELECT * FROM swarms WHERE id = ?').get(swarmId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapSwarmRow(row) : undefined;
  }

  updateSwarmTitle(swarmId: string, title: string): SwarmRow | undefined {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE swarms SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, now, swarmId);
    return this.getSwarm(swarmId);
  }

  finishSwarm(swarmId: string, summary: string): SwarmRow | undefined {
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE swarms SET status = 'finished', summary = ?, updated_at = ? WHERE id = ?`)
      .run(summary, now, swarmId);
    return this.getSwarm(swarmId);
  }

  touchSwarm(swarmId: string): void {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE swarms SET updated_at = ? WHERE id = ?').run(now, swarmId);
  }

  createWorkspace(input: {
    readonly id: string;
    readonly swarmId: string;
    readonly kind: SwarmWorkspaceKind;
    readonly path: string;
    readonly sourceWorkspaceId?: string;
    readonly baseRevision?: string;
    readonly branch?: string;
    readonly lifecycle?: SwarmWorkspaceLifecycle;
  }): SwarmWorkspaceRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workspaces (
          id, swarm_id, kind, path, source_workspace_id, base_revision, branch,
          lifecycle, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.swarmId,
        input.kind,
        input.path,
        input.sourceWorkspaceId ?? null,
        input.baseRevision ?? null,
        input.branch ?? null,
        input.lifecycle ?? 'active',
        now,
        now,
      );
    return this.getWorkspace(input.id)!;
  }

  getWorkspace(workspaceId: string): SwarmWorkspaceRow | undefined {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapWorkspaceRow(row) : undefined;
  }

  listWorkspaces(swarmId: string): readonly SwarmWorkspaceRow[] {
    const rows = this.db
      .prepare('SELECT * FROM workspaces WHERE swarm_id = ? ORDER BY created_at ASC')
      .all(swarmId) as Record<string, unknown>[];
    return rows.map(mapWorkspaceRow);
  }

  updateWorkspaceLifecycle(
    workspaceId: string,
    lifecycle: SwarmWorkspaceLifecycle,
  ): SwarmWorkspaceRow | undefined {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE workspaces SET lifecycle = ?, updated_at = ? WHERE id = ?')
      .run(lifecycle, now, workspaceId);
    return this.getWorkspace(workspaceId);
  }

  deleteWorkspace(workspaceId: string): void {
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId);
  }

  createMember(input: {
    readonly id: string;
    readonly swarmId: string;
    readonly name: string;
    readonly role: SwarmMemberRole;
    readonly brief: string;
    readonly parentMemberId?: string;
    readonly groupId?: string;
    readonly runtimeSessionId?: string;
    readonly model?: string;
    readonly workspaceId: string;
    readonly access: SwarmWorkspaceAccess;
  }): SwarmMemberRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO members (
          id, swarm_id, name, role, brief, parent_member_id, group_id,
          runtime_session_id, generation, model, workspace_id, access,
          state, stop_reason, active_turn_id, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'waiting', NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        input.id,
        input.swarmId,
        input.name,
        input.role,
        input.brief,
        input.parentMemberId ?? null,
        input.groupId ?? null,
        input.runtimeSessionId ?? null,
        input.model ?? null,
        input.workspaceId,
        input.access,
        now,
        now,
      );
    this.touchSwarm(input.swarmId);
    return this.getMember(input.id)!;
  }

  getMember(memberId: string): SwarmMemberRow | undefined {
    const row = this.db.prepare('SELECT * FROM members WHERE id = ?').get(memberId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapMemberRow(row) : undefined;
  }

  getMemberByName(swarmId: string, name: string): SwarmMemberRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM members WHERE swarm_id = ? AND lower(name) = lower(?)')
      .get(swarmId, name) as Record<string, unknown> | undefined;
    return row ? mapMemberRow(row) : undefined;
  }

  /**
   * Authoritative reverse lookup for U7 trusted tool identity and permission-card tagging.
   * Returns only non-killed members unless `includeKilled: true` is passed.
   */
  findMemberByRuntimeSessionId(
    runtimeSessionId: string,
    options: { readonly includeKilled?: boolean } = {},
  ): SwarmMemberRow | undefined {
    if (!runtimeSessionId.trim()) return undefined;
    const sql = options.includeKilled
      ? 'SELECT * FROM members WHERE runtime_session_id = ? ORDER BY updated_at DESC LIMIT 1'
      : `SELECT * FROM members WHERE runtime_session_id = ? AND state != 'killed' ORDER BY updated_at DESC LIMIT 1`;
    const row = this.db.prepare(sql).get(runtimeSessionId.trim()) as
      | Record<string, unknown>
      | undefined;
    return row ? mapMemberRow(row) : undefined;
  }

  listMembers(swarmId: string): readonly SwarmMemberRow[] {
    const rows = this.db
      .prepare('SELECT * FROM members WHERE swarm_id = ? ORDER BY created_at ASC')
      .all(swarmId) as Record<string, unknown>[];
    return rows.map(mapMemberRow);
  }

  listAllActiveRuntimeSessionIds(): ReadonlySet<string> {
    const rows = this.db
      .prepare(
        `SELECT runtime_session_id FROM members WHERE runtime_session_id IS NOT NULL AND runtime_session_id != ''`,
      )
      .all() as Array<{ runtime_session_id: string }>;
    return new Set(rows.map((r) => r.runtime_session_id));
  }

  bindMemberRuntimeSession(
    memberId: string,
    runtimeSessionId: string,
    model?: string,
  ): SwarmMemberRow | undefined {
    const now = new Date().toISOString();
    if (model !== undefined) {
      this.db
        .prepare(
          'UPDATE members SET runtime_session_id = ?, model = ?, updated_at = ? WHERE id = ?',
        )
        .run(runtimeSessionId, model, now, memberId);
    } else {
      this.db
        .prepare('UPDATE members SET runtime_session_id = ?, updated_at = ? WHERE id = ?')
        .run(runtimeSessionId, now, memberId);
    }
    return this.getMember(memberId);
  }

  updateMemberModel(memberId: string, model: string): SwarmMemberRow | undefined {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE members SET model = ?, updated_at = ? WHERE id = ?')
      .run(model, now, memberId);
    return this.getMember(memberId);
  }

  updateMemberState(
    memberId: string,
    patch: {
      readonly state: SwarmMemberState;
      readonly stopReason?: SwarmStopReason;
      readonly activeTurnId?: string | null;
      readonly lastError?: string | null;
      readonly incrementGeneration?: boolean;
      readonly revokeRuntimeSession?: boolean;
    },
  ): SwarmMemberRow | undefined {
    const existing = this.getMember(memberId);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    const nextStopReason = patch.stopReason !== undefined ? patch.stopReason : null;
    const nextTurnId =
      patch.activeTurnId === undefined
        ? existing.activeTurnId ?? null
        : patch.activeTurnId;
    const nextError =
      patch.lastError === undefined ? existing.lastError ?? null : patch.lastError;
    const nextGen = patch.incrementGeneration ? existing.generation + 1 : existing.generation;
    const nextRuntimeSessionId = patch.revokeRuntimeSession
      ? null
      : existing.runtimeSessionId ?? null;

    this.db
      .prepare(
        `UPDATE members
         SET state = ?, stop_reason = ?, active_turn_id = ?, last_error = ?,
             generation = ?, runtime_session_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.state,
        nextStopReason,
        nextTurnId,
        nextError,
        nextGen,
        nextRuntimeSessionId,
        now,
        memberId,
      );
    this.touchSwarm(existing.swarmId);
    return this.getMember(memberId);
  }

  countActiveOwnersForWorkspace(workspaceId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM members WHERE workspace_id = ? AND state != 'killed'`,
      )
      .get(workspaceId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Atomically appends a message with strictly monotonic per-swarm `seq` and inserts
   * reliable Inbox rows in `deliveries` for every resolved recipient.
   */
  appendMessageWithDeliveries(input: {
    readonly swarmId: string;
    readonly authorMemberId?: string;
    readonly authorName: string;
    readonly kind: SwarmMessageKind;
    readonly mentions: readonly string[];
    readonly body: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly recipientMemberIds: readonly string[];
    readonly deliveryMode: SwarmDeliveryMode;
  }): { readonly message: SwarmMessage; readonly deliveries: readonly SwarmDeliveryRow[] } {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE swarm_id = ?')
        .get(input.swarmId) as { max_seq: number } | undefined;
      const nextSeq = Number(seqRow?.max_seq ?? 0) + 1;
      const messageId = `smsg-${randomUUID().slice(0, 12)}`;

      this.db
        .prepare(
          `INSERT INTO messages (
            id, swarm_id, seq, author_member_id, author_name, kind,
            mentions_json, body, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          input.swarmId,
          nextSeq,
          input.authorMemberId ?? null,
          input.authorName,
          input.kind,
          JSON.stringify(input.mentions),
          input.body,
          input.metadata ? JSON.stringify(input.metadata) : null,
          now,
        );

      const deliveries: SwarmDeliveryRow[] = [];
      const insertDel = this.db.prepare(
        `INSERT INTO deliveries (
          id, swarm_id, message_id, message_seq, recipient_member_id,
          mode, state, turn_id, upstream_queue_item_id, attempt, lease_until,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, 0, NULL, ?, ?)`,
      );
      for (const recipientMemberId of input.recipientMemberIds) {
        const deliveryId = `sdel-${randomUUID().slice(0, 12)}`;
        insertDel.run(
          deliveryId,
          input.swarmId,
          messageId,
          nextSeq,
          recipientMemberId,
          input.deliveryMode,
          now,
          now,
        );
        deliveries.push(this.getDelivery(deliveryId)!);
      }

      this.db
        .prepare('UPDATE swarms SET updated_at = ? WHERE id = ?')
        .run(now, input.swarmId);

      return {
        message: this.getMessageBySeq(input.swarmId, nextSeq)!,
        deliveries,
      };
    });
    return tx();
  }

  getMessageBySeq(swarmId: string, seq: number): SwarmMessage | undefined {
    const row = this.db
      .prepare('SELECT * FROM messages WHERE swarm_id = ? AND seq = ?')
      .get(swarmId, seq) as Record<string, unknown> | undefined;
    return row ? mapMessageRow(row) : undefined;
  }

  getMessageById(messageId: string): SwarmMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapMessageRow(row) : undefined;
  }

  getLastMessageSeq(swarmId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE swarm_id = ?')
      .get(swarmId) as { max_seq: number } | undefined;
    return Number(row?.max_seq ?? 0);
  }

  listMessages(
    swarmId: string,
    options: { readonly afterSeq?: number; readonly limit?: number } = {},
  ): readonly SwarmMessage[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    if (options.afterSeq !== undefined) {
      const rows = this.db
        .prepare(
          'SELECT * FROM messages WHERE swarm_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
        )
        .all(swarmId, options.afterSeq, limit) as Record<string, unknown>[];
      return rows.map(mapMessageRow);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM (
          SELECT * FROM messages WHERE swarm_id = ? ORDER BY seq DESC LIMIT ?
        ) ORDER BY seq ASC`,
      )
      .all(swarmId, limit) as Record<string, unknown>[];
    return rows.map(mapMessageRow);
  }

  getDelivery(deliveryId: string): SwarmDeliveryRow | undefined {
    const row = this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapDeliveryRow(row) : undefined;
  }

  listPendingDeliveriesForMember(memberId: string): readonly SwarmDeliveryRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM deliveries
         WHERE recipient_member_id = ? AND state = 'pending'
         ORDER BY message_seq ASC, created_at ASC`,
      )
      .all(memberId) as Record<string, unknown>[];
    return rows.map(mapDeliveryRow);
  }

  listDeliveriesForSwarm(
    swarmId: string,
    state?: SwarmDeliveryState,
  ): readonly SwarmDeliveryRow[] {
    const rows = (
      state
        ? this.db
            .prepare(
              'SELECT * FROM deliveries WHERE swarm_id = ? AND state = ? ORDER BY message_seq ASC',
            )
            .all(swarmId, state)
        : this.db
            .prepare('SELECT * FROM deliveries WHERE swarm_id = ? ORDER BY message_seq ASC')
            .all(swarmId)
    ) as Record<string, unknown>[];
    return rows.map(mapDeliveryRow);
  }

  countPendingDeliveriesByMember(swarmId: string): ReadonlyMap<string, number> {
    const rows = this.db
      .prepare(
        `SELECT recipient_member_id, COUNT(*) AS cnt
         FROM deliveries
         WHERE swarm_id = ? AND state = 'pending'
         GROUP BY recipient_member_id`,
      )
      .all(swarmId) as Array<{ recipient_member_id: string; cnt: number }>;
    return new Map(rows.map((r) => [r.recipient_member_id, Number(r.cnt)]));
  }

  countActiveDeliveriesForSwarm(swarmId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM deliveries WHERE swarm_id = ? AND state IN ('pending', 'dispatched')`,
      )
      .get(swarmId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Atomically claims all currently pending deliveries for `memberId` into a single coalesced turn
   * and transitions the member to `working`. Returns empty array if nothing to claim.
   */
  claimPendingDeliveriesForTurn(input: {
    readonly memberId: string;
    readonly turnId: string;
    readonly leaseUntilMs: number;
    readonly allowManuallyStopped?: boolean;
  }): {
    readonly member?: SwarmMemberRow;
    readonly deliveries: readonly SwarmDeliveryRow[];
    readonly messages: readonly SwarmMessage[];
  } {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const member = this.getMember(input.memberId);
      if (!member) return { deliveries: [], messages: [] };
      if (!member.runtimeSessionId) {
        // Phase-1 member (e.g. mid-turn two-phase coordinator fork) is not bound yet; keep deliveries pending.
        return { member, deliveries: [], messages: [] };
      }
      if (member.state === 'killed' || member.state === 'working') {
        return { member, deliveries: [], messages: [] };
      }
      if (
        member.state === 'stopped' &&
        member.stopReason === 'manual' &&
        !input.allowManuallyStopped
      ) {
        return { member, deliveries: [], messages: [] };
      }

      const pending = this.listPendingDeliveriesForMember(input.memberId);
      if (pending.length === 0) {
        return { member, deliveries: [], messages: [] };
      }

      const updateDel = this.db.prepare(
        `UPDATE deliveries
         SET state = 'dispatched', turn_id = ?, attempt = attempt + 1, lease_until = ?, updated_at = ?
         WHERE id = ? AND state = 'pending'`,
      );
      const claimedIds: string[] = [];
      for (const del of pending) {
        const res = updateDel.run(input.turnId, input.leaseUntilMs, now, del.id);
        if (res.changes > 0) claimedIds.push(del.id);
      }
      if (claimedIds.length === 0) {
        return { member, deliveries: [], messages: [] };
      }

      this.db
        .prepare(
          `UPDATE members
           SET state = 'working', stop_reason = NULL, active_turn_id = ?, last_error = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(input.turnId, now, input.memberId);
      this.db
        .prepare('UPDATE swarms SET updated_at = ? WHERE id = ?')
        .run(now, member.swarmId);

      const claimedDeliveries = claimedIds
        .map((id) => this.getDelivery(id))
        .filter((d): d is SwarmDeliveryRow => Boolean(d));
      const seenMsgIds = new Set<string>();
      const messages: SwarmMessage[] = [];
      for (const del of claimedDeliveries) {
        if (seenMsgIds.has(del.messageId)) continue;
        seenMsgIds.add(del.messageId);
        const msg = this.getMessageById(del.messageId);
        if (msg) messages.push(msg);
      }
      return {
        member: this.getMember(input.memberId),
        deliveries: claimedDeliveries,
        messages,
      };
    });
    return tx();
  }

  markDeliveriesState(
    deliveryIds: readonly string[],
    state: SwarmDeliveryState,
    options: { readonly upstreamQueueItemId?: string | null } = {},
  ): void {
    if (deliveryIds.length === 0) return;
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const stmt =
        options.upstreamQueueItemId !== undefined
          ? this.db.prepare(
              `UPDATE deliveries
               SET state = ?, upstream_queue_item_id = ?, lease_until = NULL, updated_at = ?
               WHERE id = ?`,
            )
          : this.db.prepare(
              `UPDATE deliveries
               SET state = ?, lease_until = NULL, updated_at = ?
               WHERE id = ?`,
            );
      for (const id of deliveryIds) {
        if (options.upstreamQueueItemId !== undefined) {
          stmt.run(state, options.upstreamQueueItemId, now, id);
        } else {
          stmt.run(state, now, id);
        }
      }
    });
    tx();
  }

  cancelDeliveriesForMember(memberId: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE deliveries
         SET state = 'canceled', lease_until = NULL, updated_at = ?
         WHERE recipient_member_id = ? AND state IN ('pending', 'dispatched')`,
      )
      .run(now, memberId);
    return res.changes;
  }

  /**
   * Deterministic crash/restart recovery executed on Core startup:
   * - Active swarms' interrupted `working` members -> `stopped` (`stop_reason = 'restart'`).
   * - Orphaned `dispatched` deliveries -> reset to `pending` so Inbox drains cleanly.
   * - Preserves `stopped` (`stop_reason = 'manual'`) untouched so models cannot auto-revive them.
   */
  recoverAfterRestart(): RestartRecoveryReport {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const activeSwarmRows = this.db
        .prepare(`SELECT id FROM swarms WHERE status = 'active'`)
        .all() as Array<{ id: string }>;
      const activeSwarmIds = new Set(activeSwarmRows.map((r) => r.id));

      const workingRows = this.db
        .prepare(
          `SELECT m.id, m.swarm_id FROM members m
           INNER JOIN swarms s ON s.id = m.swarm_id
           WHERE s.status = 'active' AND m.state = 'working'`,
        )
        .all() as Array<{ id: string; swarm_id: string }>;

      const updateMember = this.db.prepare(
        `UPDATE members
         SET state = 'stopped', stop_reason = 'restart', active_turn_id = NULL, updated_at = ?
         WHERE id = ?`,
      );
      for (const row of workingRows) {
        updateMember.run(now, row.id);
      }

      const dispatchedRes = this.db
        .prepare(
          `UPDATE deliveries
           SET state = 'pending', turn_id = NULL, lease_until = NULL, updated_at = ?
           WHERE state = 'dispatched'
             AND swarm_id IN (SELECT id FROM swarms WHERE status = 'active')`,
        )
        .run(now);

      const manualRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM members m
           INNER JOIN swarms s ON s.id = m.swarm_id
           WHERE s.status = 'active' AND m.state = 'stopped' AND m.stop_reason = 'manual'`,
        )
        .get() as { cnt: number } | undefined;

      return {
        activeSwarms: activeSwarmIds.size,
        restartedMembers: workingRows.map((r) => ({ swarmId: r.swarm_id, memberId: r.id })),
        recoveredDeliveries: dispatchedRes.changes,
        manuallyStoppedPreserved: Number(manualRow?.cnt ?? 0),
      };
    });
    return tx();
  }
}
