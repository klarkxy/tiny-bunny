import { chmodSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { QueuedMessageItemView } from '@mavis/protocol/local';
import type {
  AttachmentRef,
  ConversationId,
  ConversationQueue,
  FolderRef,
  QueuedMessage,
  Timestamp,
} from '@tiny-bunny/shared-contract';

import { writeJsonAtomic } from '../fs/atomic-write.js';
import { HttpError } from './validation.js';

const MAX_RECONCILED_UNKNOWN_IDS = 200;
const MAX_QUEUED_ITEM_META = 500;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return !FORBIDDEN_RECORD_KEYS.has(key) && Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * Host-owned projection metadata for a native upstream queue item.
 *
 * Upstream SQLite (`queue_items`) is the SOLE owner of queue ordering, persistence,
 * claiming, and execution in live mode. Core persists ONLY public handle projection,
 * folder grant generations, and request correlation here (`private-queue-meta.json`, 0o600)
 * so raw host file/folder paths never leak to the Renderer and revoked folder grants
 * deterministically cancel pending native queue items before execution.
 */
export interface NativeQueueItemMeta {
  readonly itemId: string;
  readonly conversationId: ConversationId;
  readonly sessionId: string;
  readonly segmentId: string;
  readonly requestId: string;
  readonly enqueuedAt: Timestamp;
  readonly text: string;
  readonly attachments: readonly AttachmentRef[];
  readonly folders: readonly FolderRef[];
  readonly folderGrantGenerations: Readonly<Record<string, number>>;
}

/**
 * Durable crash/reconnect reconciliation record for an in-flight live request or turn.
 * Written atomically BEFORE calling upstream turn/steer/enqueue admission and cleared
 * only once a terminal or confirmed-queued outcome is durably settled.
 */
export interface PersistedInFlightOperation {
  readonly id: string;
  readonly conversationId: ConversationId;
  readonly sessionId: string;
  readonly segmentId: string;
  readonly requestId?: string;
  readonly turnId?: string;
  readonly queueItemId?: string;
  readonly deliveryMode: 'send' | 'steer' | 'enqueue' | 'queued-drain';
  readonly text: string;
  readonly at: Timestamp;
  readonly phase: 'submitting' | 'running';
}

interface PrivateQueueMetaFile {
  schemaVersion: 1;
  revisions: Record<string, number>;
  items: Record<string, NativeQueueItemMeta>;
  inFlight: Record<string, PersistedInFlightOperation>;
  reconciledUnknownIds: string[];
}

export interface NativeQueueSyncResult {
  readonly queue: ConversationQueue;
  readonly changed: boolean;
  readonly paused: boolean;
  readonly rawItemCount: number;
}

/**
 * Strips any host-path-bearing `[Folders: ...]` / `[Attachments: ...]` suffix lines
 * produced by `formatWishPrompt` when falling back to raw upstream queue content.
 */
export function sanitizeFallbackNativeQueueText(raw: string): string {
  if (!raw) return '';
  const lines = raw.split(/\r?\n/u);
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\[Folders:\s.*\]$/u.test(line.trim())) continue;
    if (/^\[Attachments:\s.*\]$/u.test(line.trim())) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/**
 * Returns true strictly for interactive user-manageable (`source === 'api'`) queue items.
 * Never treats `background-task`, `task`, `communication`, `cron`, `thread-goal`, `miniapp`,
 * `questionnaire`, `team`, `greeting`, or channel-originated items as user queue items.
 */
export function isUserManageableNativeQueueItem(
  item: Pick<QueuedMessageItemView, 'itemId' | 'source' | 'status'>,
  knownMeta?: NativeQueueItemMeta,
): boolean {
  if (!item.itemId || typeof item.itemId !== 'string') return false;
  if (item.source === 'api') return true;
  if (item.source === undefined && knownMeta !== undefined) return true;
  return false;
}

/**
 * Projects upstream `listQueueMessages` items into the public `ConversationQueue` view,
 * including ONLY user-manageable `source === 'api'` items in exact upstream FIFO order.
 */
export function projectNativeQueueMessages(
  upstreamItems: readonly QueuedMessageItemView[],
  metaByItemId: ReadonlyMap<string, NativeQueueItemMeta>,
  previousEnqueuedAtByItemId?: ReadonlyMap<string, Timestamp>,
): QueuedMessage[] {
  const projected: QueuedMessage[] = [];
  for (const item of upstreamItems) {
    const meta = metaByItemId.get(item.itemId);
    if (!isUserManageableNativeQueueItem(item, meta)) continue;
    if (meta) {
      projected.push({
        id: item.itemId,
        enqueuedAt: meta.enqueuedAt,
        text: meta.text,
        attachments: meta.attachments.map((att) => ({ ...att })),
        folders: meta.folders.map((folder) => ({ ...folder })),
      });
    } else {
      const enqueuedAt =
        typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
          ? new Date(item.createdAt).toISOString()
          : (previousEnqueuedAtByItemId?.get(item.itemId) ?? new Date(0).toISOString());
      projected.push({
        id: item.itemId,
        enqueuedAt,
        text: sanitizeFallbackNativeQueueText(item.content ?? ''),
        attachments: [],
        folders: [],
      });
    }
  }
  return projected;
}

/**
 * Validates that `requestedUserIds` is an exact duplicate-free permutation of currently
 * visible user-manageable (`source === 'api'`) items and builds the complete upstream
 * `reorderQueue` order preserving any coexisting non-`api` items in their original slots.
 */
export function buildCompleteUpstreamReorderIds(
  allUpstreamItems: readonly QueuedMessageItemView[],
  requestedUserIds: readonly string[],
  metaByItemId: ReadonlyMap<string, NativeQueueItemMeta>,
): string[] {
  const visibleUserIds: string[] = [];
  for (const item of allUpstreamItems) {
    if (isUserManageableNativeQueueItem(item, metaByItemId.get(item.itemId))) {
      visibleUserIds.push(item.itemId);
    }
  }

  const visibleSet = new Set(visibleUserIds);
  const requestedSet = new Set(requestedUserIds);
  if (
    requestedUserIds.length !== visibleUserIds.length ||
    requestedSet.size !== requestedUserIds.length ||
    requestedUserIds.some((id) => !visibleSet.has(id))
  ) {
    throw new HttpError(
      409,
      'QUEUE_STALE_MEMBERSHIP',
      'messageIds must be a complete permutation of currently pending queued message IDs.',
    );
  }

  let userIdx = 0;
  return allUpstreamItems.map((item) => {
    if (isUserManageableNativeQueueItem(item, metaByItemId.get(item.itemId))) {
      return requestedUserIds[userIdx++]!;
    }
    return item.itemId;
  });
}

/**
 * Collects ONLY user-manageable (`source === 'api'`) queue item IDs for safe turn-over
 * cleanup so non-user / background-task / communication / miniapp queue items are NEVER
 * deleted when flipping a conversation segment.
 */
export function collectUserApiQueueItemIdsForTurnOver(
  allUpstreamItems: readonly QueuedMessageItemView[],
  metaByItemId: ReadonlyMap<string, NativeQueueItemMeta>,
): string[] {
  const ids: string[] = [];
  for (const item of allUpstreamItems) {
    if (isUserManageableNativeQueueItem(item, metaByItemId.get(item.itemId))) {
      ids.push(item.itemId);
    }
  }
  return ids;
}

/**
 * Extracts normalized error code/key from upstream AppError / QueueServiceError / Error objects.
 */
export function extractUpstreamQueueErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const rec = error as { key?: unknown; code?: unknown; reason?: unknown; message?: unknown };
  if (typeof rec.key === 'string' && rec.key.trim()) return rec.key.trim();
  if (typeof rec.code === 'string' && rec.code.trim()) return rec.code.trim();
  if (typeof rec.reason === 'string' && rec.reason.trim()) return rec.reason.trim();
  if (typeof rec.message === 'string') {
    const match = /\b(QUEUE_[A-Z_]+|local_queue_[a-z_]+|SESSION_NOT_FOUND|READ_ONLY_SESSION)\b/u.exec(
      rec.message,
    );
    if (match?.[1]) return match[1];
  }
  return '';
}

/**
 * Maps upstream native queue/steer errors onto Tiny Bunny's public HTTP status & error code contract.
 */
export function mapUpstreamQueueError(
  error: unknown,
  operation: 'enqueue' | 'steer' | 'update' | 'reorder' | 'delete',
): HttpError {
  if (error instanceof HttpError) return error;
  const rawCode = extractUpstreamQueueErrorCode(error);
  const lower = rawCode.toLowerCase();
  const message = error instanceof Error ? error.message : String(error);

  if (lower === 'queue_item_not_found' || lower === 'not_found' || lower === 'local_queue_item_not_found') {
    return new HttpError(404, 'NOT_FOUND', message || 'Queued message was not found.');
  }
  if (
    lower === 'queue_item_not_editable' ||
    lower === 'not_editable' ||
    lower === 'local_queue_item_claimed' ||
    lower === 'queue_item_system_managed'
  ) {
    return new HttpError(
      409,
      'QUEUE_ITEM_NOT_EDITABLE',
      message || `Queued message is already being dispatched and cannot be ${operation}d.`,
    );
  }
  if (lower === 'queue_reorder_invalid') {
    return new HttpError(
      409,
      'QUEUE_STALE_MEMBERSHIP',
      'Queued items changed concurrently; refresh the queue and retry reorder.',
    );
  }
  if (lower === 'session_not_found' || lower === 'local_session_not_found') {
    return new HttpError(404, 'SESSION_NOT_FOUND', message || 'Target runtime session was not found.');
  }
  if (lower === 'read_only_session' || lower === 'session_busy' || lower === 'local_session_busy') {
    return new HttpError(409, rawCode || 'CONVERSATION_BUSY', message);
  }
  if (
    lower === 'queue_message_required' ||
    lower === 'local_queue_invalid' ||
    lower === 'validation_error' ||
    lower === 'invalid_input'
  ) {
    return new HttpError(400, 'VALIDATION_ERROR', message);
  }
  // Preserve any deterministic 4xx HTTP status emitted by upstream AppError/ApplicationError.
  if (error && typeof error === 'object') {
    const rawStatus = (error as { status?: unknown; statusCode?: unknown }).status ??
      (error as { statusCode?: unknown }).statusCode;
    if (typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 500) {
      return new HttpError(rawStatus, rawCode || 'NATIVE_QUEUE_REJECTED', message);
    }
  }
  return new HttpError(502, 'NATIVE_QUEUE_ERROR', `Upstream queue ${operation} failed: ${message}`);
}

function fingerprintQueueMessages(messages: readonly QueuedMessage[]): string {
  return JSON.stringify(messages);
}

function parseMetaRecord(raw: unknown): NativeQueueItemMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.itemId !== 'string' ||
    !rec.itemId.trim() ||
    typeof rec.conversationId !== 'string' ||
    !rec.conversationId.trim() ||
    typeof rec.sessionId !== 'string' ||
    !rec.sessionId.trim() ||
    typeof rec.segmentId !== 'string' ||
    !rec.segmentId.trim() ||
    typeof rec.requestId !== 'string' ||
    typeof rec.enqueuedAt !== 'string' ||
    typeof rec.text !== 'string' ||
    !Array.isArray(rec.attachments) ||
    !Array.isArray(rec.folders)
  ) {
    return undefined;
  }
  const gens: Record<string, number> = {};
  if (
    rec.folderGrantGenerations &&
    typeof rec.folderGrantGenerations === 'object' &&
    !Array.isArray(rec.folderGrantGenerations)
  ) {
    for (const [k, v] of Object.entries(rec.folderGrantGenerations as Record<string, unknown>)) {
      if (!FORBIDDEN_RECORD_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v)) {
        gens[k] = v;
      }
    }
  }
  return {
    itemId: rec.itemId.trim(),
    conversationId: rec.conversationId.trim(),
    sessionId: rec.sessionId.trim(),
    segmentId: rec.segmentId.trim(),
    requestId: rec.requestId,
    enqueuedAt: rec.enqueuedAt,
    text: rec.text,
    attachments: (rec.attachments as AttachmentRef[]).map((a) => ({ ...a })),
    folders: (rec.folders as FolderRef[]).map((f) => ({ ...f })),
    folderGrantGenerations: gens,
  };
}

function parseInFlightRecord(raw: unknown): PersistedInFlightOperation | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.id !== 'string' ||
    !rec.id.trim() ||
    typeof rec.conversationId !== 'string' ||
    !rec.conversationId.trim() ||
    typeof rec.sessionId !== 'string' ||
    !rec.sessionId.trim() ||
    typeof rec.segmentId !== 'string' ||
    !rec.segmentId.trim() ||
    typeof rec.text !== 'string' ||
    typeof rec.at !== 'string' ||
    (rec.phase !== 'submitting' && rec.phase !== 'running') ||
    (rec.deliveryMode !== 'send' &&
      rec.deliveryMode !== 'steer' &&
      rec.deliveryMode !== 'enqueue' &&
      rec.deliveryMode !== 'queued-drain')
  ) {
    return undefined;
  }
  return {
    id: rec.id.trim(),
    conversationId: rec.conversationId.trim(),
    sessionId: rec.sessionId.trim(),
    segmentId: rec.segmentId.trim(),
    ...(typeof rec.requestId === 'string' && rec.requestId ? { requestId: rec.requestId } : {}),
    ...(typeof rec.turnId === 'string' && rec.turnId ? { turnId: rec.turnId } : {}),
    ...(typeof rec.queueItemId === 'string' && rec.queueItemId
      ? { queueItemId: rec.queueItemId }
      : {}),
    deliveryMode: rec.deliveryMode,
    text: rec.text,
    at: rec.at,
    phase: rec.phase,
  };
}

/**
 * Manages host-side projection metadata, monotonic optimistic revisions, and durable
 * in-flight operation reconciliation for the native upstream message queue.
 */
export class NativeQueueProjectionStore {
  readonly filePath: string;
  private readonly revisions = new Map<ConversationId, number>();
  private readonly items = new Map<string, NativeQueueItemMeta>();
  private readonly itemMetaSeq = new Map<string, number>();
  private metaSeqCounter = 0;
  private readonly inFlight = new Map<string, PersistedInFlightOperation>();
  private readonly reconciledUnknownIds = new Set<string>();
  private readonly projectedMessages = new Map<ConversationId, QueuedMessage[]>();
  private readonly projectedFingerprints = new Map<ConversationId, string>();
  private readonly pausedByConversation = new Map<ConversationId, boolean>();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'private-queue-meta.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PrivateQueueMetaFile>;
      if (raw.revisions && typeof raw.revisions === 'object' && !Array.isArray(raw.revisions)) {
        for (const [convId, rev] of Object.entries(raw.revisions)) {
          if (
            !FORBIDDEN_RECORD_KEYS.has(convId) &&
            typeof rev === 'number' &&
            Number.isFinite(rev) &&
            rev >= 0
          ) {
            this.revisions.set(convId, Math.floor(rev));
          }
        }
      }
      if (raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
        for (const [key, entry] of Object.entries(raw.items)) {
          if (!hasOwn(raw.items as Record<string, unknown>, key)) continue;
          const parsed = parseMetaRecord(entry);
          if (parsed) this.items.set(parsed.itemId, parsed);
        }
      }
      if (raw.inFlight && typeof raw.inFlight === 'object' && !Array.isArray(raw.inFlight)) {
        for (const [key, entry] of Object.entries(raw.inFlight)) {
          if (!hasOwn(raw.inFlight as Record<string, unknown>, key)) continue;
          const parsed = parseInFlightRecord(entry);
          if (parsed) this.inFlight.set(parsed.id, parsed);
        }
      }
      if (Array.isArray(raw.reconciledUnknownIds)) {
        for (const id of raw.reconciledUnknownIds) {
          if (typeof id === 'string' && id.trim()) {
            this.reconciledUnknownIds.add(id.trim());
          }
        }
      }
    } catch {
      // Ignore corrupt private queue metadata cache; upstream SQLite remains authoritative.
    }
  }

  persist(): void {
    while (this.items.size > MAX_QUEUED_ITEM_META) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.items.delete(oldest);
    }
    const reconciledList = [...this.reconciledUnknownIds].slice(-MAX_RECONCILED_UNKNOWN_IDS);
    const payload: PrivateQueueMetaFile = {
      schemaVersion: 1,
      revisions: Object.fromEntries(this.revisions.entries()),
      items: Object.fromEntries(this.items.entries()),
      inFlight: Object.fromEntries(this.inFlight.entries()),
      reconciledUnknownIds: reconciledList,
    };
    writeJsonAtomic(this.filePath, payload);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Best-effort on Windows.
    }
  }

  getRevisionSeq(conversationId: ConversationId): number {
    return this.revisions.get(conversationId) ?? 0;
  }

  getRevision(conversationId: ConversationId): string {
    return `qrev-${this.getRevisionSeq(conversationId)}`;
  }

  isConversationQueuePaused(conversationId: ConversationId): boolean {
    return this.pausedByConversation.get(conversationId) === true;
  }

  getProjectedQueue(conversationId: ConversationId): ConversationQueue {
    const messages = this.projectedMessages.get(conversationId) ?? [];
    return {
      conversationId,
      revision: this.getRevision(conversationId),
      messages: messages.map((m) => ({
        ...m,
        attachments: m.attachments.map((a) => ({ ...a })),
        folders: m.folders.map((f) => ({ ...f })),
      })),
    };
  }

  getItemMeta(itemId: string): NativeQueueItemMeta | undefined {
    return this.items.get(itemId);
  }

  findItemMetaByRequestId(
    conversationId: ConversationId,
    requestId: string,
  ): NativeQueueItemMeta | undefined {
    for (const meta of this.items.values()) {
      if (meta.conversationId === conversationId && meta.requestId === requestId) {
        return meta;
      }
    }
    return undefined;
  }

  listItemMetaForSession(sessionId: string): NativeQueueItemMeta[] {
    const matches: NativeQueueItemMeta[] = [];
    for (const meta of this.items.values()) {
      if (meta.sessionId === sessionId) matches.push(meta);
    }
    return matches;
  }

  listAllItemMeta(): NativeQueueItemMeta[] {
    return [...this.items.values()];
  }

  getCurrentMetaSeq(): number {
    return this.metaSeqCounter;
  }

  setItemMeta(meta: NativeQueueItemMeta, persistNow = true): void {
    this.metaSeqCounter += 1;
    this.itemMetaSeq.set(meta.itemId, this.metaSeqCounter);
    this.items.set(meta.itemId, {
      ...meta,
      attachments: meta.attachments.map((a) => ({ ...a })),
      folders: meta.folders.map((f) => ({ ...f })),
      folderGrantGenerations: { ...meta.folderGrantGenerations },
    });
    if (persistNow) this.persist();
  }

  deleteItemMeta(itemId: string, persistNow = true): boolean {
    this.itemMetaSeq.delete(itemId);
    const deleted = this.items.delete(itemId);
    if (deleted && persistNow) this.persist();
    return deleted;
  }

  getAllItemMetaMap(): ReadonlyMap<string, NativeQueueItemMeta> {
    return this.items;
  }

  /**
   * Updates the projected queue snapshot for `conversationId` from upstream's authoritative
   * `listQueueMessages` result. Bumps `revisionSeq` strictly when the projected user-visible
   * item list changes (or `forceBumpRevision` is set after an explicit user mutation).
   */
  applyUpstreamSnapshot(
    conversationId: ConversationId,
    upstreamItems: readonly QueuedMessageItemView[],
    options: { readonly paused?: boolean; readonly forceBumpRevision?: boolean } = {},
  ): NativeQueueSyncResult {
    const prevProjected = this.projectedMessages.get(conversationId);
    const previousEnqueuedAtByItemId =
      prevProjected && prevProjected.length > 0
        ? new Map(prevProjected.map((m) => [m.id, m.enqueuedAt] as const))
        : undefined;
    const projected = projectNativeQueueMessages(
      upstreamItems,
      this.items,
      previousEnqueuedAtByItemId,
    );
    const nextFingerprint = fingerprintQueueMessages(projected);
    const prevFingerprint = this.projectedFingerprints.get(conversationId);
    const hadPrevious = prevFingerprint !== undefined;
    const contentChanged = hadPrevious
      ? prevFingerprint !== nextFingerprint
      : projected.length > 0;
    const paused = options.paused === true;
    this.pausedByConversation.set(conversationId, paused);
    this.projectedMessages.set(conversationId, projected);
    this.projectedFingerprints.set(conversationId, nextFingerprint);

    let changed = false;
    if (contentChanged || options.forceBumpRevision) {
      const nextSeq = this.getRevisionSeq(conversationId) + 1;
      this.revisions.set(conversationId, nextSeq);
      this.persist();
      changed = true;
    }

    return {
      queue: this.getProjectedQueue(conversationId),
      changed,
      paused,
      rawItemCount: upstreamItems.length,
    };
  }

  /**
   * Prunes stale `NativeQueueItemMeta` for a specific session whose items are no longer
   * queued in upstream and not referenced by an active/in-flight turn.
   * Items written after `maxPrunableMetaSeq` are never pruned by an older snapshot.
   */
  pruneSessionItemMeta(
    sessionId: string,
    liveQueuedItemIds: ReadonlySet<string>,
    protectedItemIds: ReadonlySet<string> = new Set(),
    maxPrunableMetaSeq?: number,
  ): boolean {
    let changed = false;
    for (const [itemId, meta] of [...this.items.entries()]) {
      if (meta.sessionId !== sessionId) continue;
      if (liveQueuedItemIds.has(itemId) || protectedItemIds.has(itemId)) continue;
      if (
        maxPrunableMetaSeq !== undefined &&
        (this.itemMetaSeq.get(itemId) ?? 0) > maxPrunableMetaSeq
      ) {
        continue;
      }
      this.items.delete(itemId);
      this.itemMetaSeq.delete(itemId);
      changed = true;
    }
    if (changed) this.persist();
    return changed;
  }

  /**
   * Deletes all stored `NativeQueueItemMeta` for a retired runtime session (e.g. after MiniApp turn-over).
   */
  pruneAllItemMetaForSession(sessionId: string): boolean {
    let changed = false;
    for (const [itemId, meta] of [...this.items.entries()]) {
      if (meta.sessionId !== sessionId) continue;
      this.items.delete(itemId);
      this.itemMetaSeq.delete(itemId);
      changed = true;
    }
    if (changed) this.persist();
    return changed;
  }

  recordInFlight(op: PersistedInFlightOperation): void {
    this.inFlight.set(op.id, { ...op });
    this.persist();
  }

  updateInFlight(
    id: string,
    patch: Partial<Pick<PersistedInFlightOperation, 'turnId' | 'queueItemId' | 'phase'>>,
  ): void {
    const existing = this.inFlight.get(id);
    if (!existing) return;
    this.inFlight.set(id, { ...existing, ...patch });
    this.persist();
  }

  clearInFlight(id: string): boolean {
    const deleted = this.inFlight.delete(id);
    if (deleted) this.persist();
    return deleted;
  }

  clearInFlightByTurnId(turnId: string): boolean {
    let changed = false;
    for (const [id, op] of [...this.inFlight.entries()]) {
      if (op.turnId === turnId) {
        this.inFlight.delete(id);
        changed = true;
      }
    }
    if (changed) this.persist();
    return changed;
  }

  listInFlightForConversation(conversationId: ConversationId): PersistedInFlightOperation[] {
    const matches: PersistedInFlightOperation[] = [];
    for (const op of this.inFlight.values()) {
      if (op.conversationId === conversationId) matches.push(op);
    }
    return matches;
  }

  listAllInFlight(): PersistedInFlightOperation[] {
    return [...this.inFlight.values()];
  }

  hasReconciledUnknown(opId: string): boolean {
    return this.reconciledUnknownIds.has(opId);
  }

  markReconciledUnknown(opId: string): void {
    this.reconciledUnknownIds.add(opId);
    while (this.reconciledUnknownIds.size > MAX_RECONCILED_UNKNOWN_IDS) {
      const oldest = this.reconciledUnknownIds.values().next().value;
      if (oldest === undefined) break;
      this.reconciledUnknownIds.delete(oldest);
    }
    this.inFlight.delete(opId);
    this.persist();
  }

  clearMemoryCaches(): void {
    this.projectedMessages.clear();
    this.projectedFingerprints.clear();
    this.pausedByConversation.clear();
  }
}
