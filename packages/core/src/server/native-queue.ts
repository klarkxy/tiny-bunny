import { existsSync, readFileSync } from 'node:fs';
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
  readonly promptContent?: string;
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
  readonly fingerprint?: string;
  readonly turnId?: string;
  readonly queueItemId?: string;
  readonly deliveryMode: 'send' | 'steer' | 'enqueue' | 'queued-drain';
  readonly text: string;
  readonly promptContent?: string;
  readonly attachments?: readonly AttachmentRef[];
  readonly folders?: readonly FolderRef[];
  readonly folderGrantGenerations?: Readonly<Record<string, number>>;
  readonly priorQueueItemIds?: readonly string[];
  readonly at: Timestamp;
  readonly phase: 'submitting' | 'running';
}

/**
 * Durable record for a queued-item edit persisted BEFORE calling upstream `updateQueueItem`,
 * so crash recovery reconciles whether upstream committed the new content or kept the old content.
 */
export interface PendingNativeQueueEdit {
  readonly itemId: string;
  readonly conversationId: ConversationId;
  readonly sessionId: string;
  readonly nextPromptContent: string;
  readonly nextMeta: NativeQueueItemMeta;
  readonly at: Timestamp;
}

/**
 * Durable record for an invalid-folder queued item whose upstream deletion failed transiently.
 * Retried on subsequent queue updates, turn finishes, refreshes, and startups until confirmed
 * deleted or confirmed claimed/running.
 */
export interface PendingInvalidFolderCancellation {
  readonly itemId: string;
  readonly conversationId: ConversationId;
  readonly sessionId: string;
  readonly invalidFolderNames: readonly string[];
  readonly at: Timestamp;
}

interface PrivateQueueMetaFile {
  schemaVersion: 1;
  revisions: Record<string, number>;
  projectedFingerprints?: Record<string, string>;
  items: Record<string, NativeQueueItemMeta>;
  inFlight: Record<string, PersistedInFlightOperation>;
  pendingEdits?: Record<string, PendingNativeQueueEdit>;
  pendingInvalidCancellations?: Record<string, PendingInvalidFolderCancellation>;
  reconciledUnknownIds: string[];
}

export interface NativeQueueSyncResult {
  readonly queue: ConversationQueue;
  readonly changed: boolean;
  readonly paused: boolean;
  readonly rawItemCount: number;
}

/**
 * Returns true if raw upstream queue content contains host-injected `[Folders: ...]` or
 * `[Attachments: ...]` metadata blocks produced by `formatWishPrompt`.
 */
export function hasRawHostPromptMarkers(raw: string): boolean {
  if (!raw) return false;
  return /\[Folders:\s/u.test(raw) || /\[Attachments:\s/u.test(raw);
}

/**
 * Strips any host-path-bearing `[Folders: ...]` / `[Attachments: ...]` suffix blocks
 * (including multi-line blocks when a folder or attachment name contains newlines)
 * produced by `formatWishPrompt` when falling back to raw upstream queue content.
 */
export function sanitizeFallbackNativeQueueText(raw: string): string {
  if (!raw) return '';
  let sanitized = raw;
  // Remove complete (possibly multi-line) `[Folders: ...]` and `[Attachments: ...]` blocks.
  sanitized = sanitized.replace(/(?:^|\r?\n)[ \t]*\[Folders:\s[\s\S]*?\][ \t]*(?=\r?\n|$)/gu, '');
  sanitized = sanitized.replace(/(?:^|\r?\n)[ \t]*\[Attachments:\s[\s\S]*?\][ \t]*(?=\r?\n|$)/gu, '');
  // Also strip any unclosed trailing `[Folders:` / `[Attachments:` block to prevent partial path leaks.
  sanitized = sanitized.replace(/(?:^|\r?\n)[ \t]*\[(?:Folders|Attachments):\s[\s\S]*$/u, '');
  return sanitized.trim();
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
    const rawStatus =
      (error as { status?: unknown; statusCode?: unknown }).status ??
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

function parseGenerations(raw: unknown): Record<string, number> {
  const gens: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!FORBIDDEN_RECORD_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v)) {
        gens[k] = v;
      }
    }
  }
  return gens;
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
  return {
    itemId: rec.itemId.trim(),
    conversationId: rec.conversationId.trim(),
    sessionId: rec.sessionId.trim(),
    segmentId: rec.segmentId.trim(),
    requestId: rec.requestId,
    enqueuedAt: rec.enqueuedAt,
    text: rec.text,
    ...(typeof rec.promptContent === 'string' ? { promptContent: rec.promptContent } : {}),
    attachments: (rec.attachments as AttachmentRef[]).map((a) => ({ ...a })),
    folders: (rec.folders as FolderRef[]).map((f) => ({ ...f })),
    folderGrantGenerations: parseGenerations(rec.folderGrantGenerations),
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
  const priorQueueItemIds = Array.isArray(rec.priorQueueItemIds)
    ? rec.priorQueueItemIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined;
  return {
    id: rec.id.trim(),
    conversationId: rec.conversationId.trim(),
    sessionId: rec.sessionId.trim(),
    segmentId: rec.segmentId.trim(),
    ...(typeof rec.requestId === 'string' && rec.requestId ? { requestId: rec.requestId } : {}),
    ...(typeof rec.fingerprint === 'string' && rec.fingerprint
      ? { fingerprint: rec.fingerprint }
      : {}),
    ...(typeof rec.turnId === 'string' && rec.turnId ? { turnId: rec.turnId } : {}),
    ...(typeof rec.queueItemId === 'string' && rec.queueItemId
      ? { queueItemId: rec.queueItemId }
      : {}),
    deliveryMode: rec.deliveryMode,
    text: rec.text,
    ...(typeof rec.promptContent === 'string' ? { promptContent: rec.promptContent } : {}),
    ...(Array.isArray(rec.attachments)
      ? { attachments: (rec.attachments as AttachmentRef[]).map((a) => ({ ...a })) }
      : {}),
    ...(Array.isArray(rec.folders)
      ? { folders: (rec.folders as FolderRef[]).map((f) => ({ ...f })) }
      : {}),
    ...(rec.folderGrantGenerations &&
    typeof rec.folderGrantGenerations === 'object' &&
    !Array.isArray(rec.folderGrantGenerations)
      ? { folderGrantGenerations: parseGenerations(rec.folderGrantGenerations) }
      : {}),
    ...(priorQueueItemIds ? { priorQueueItemIds } : {}),
    at: rec.at,
    phase: rec.phase,
  };
}

function parsePendingEditRecord(raw: unknown): PendingNativeQueueEdit | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const nextMeta = parseMetaRecord(rec.nextMeta);
  if (
    !nextMeta ||
    typeof rec.itemId !== 'string' ||
    !rec.itemId.trim() ||
    typeof rec.conversationId !== 'string' ||
    !rec.conversationId.trim() ||
    typeof rec.sessionId !== 'string' ||
    !rec.sessionId.trim() ||
    typeof rec.nextPromptContent !== 'string' ||
    typeof rec.at !== 'string'
  ) {
    return undefined;
  }
  return {
    itemId: rec.itemId.trim(),
    conversationId: rec.conversationId.trim(),
    sessionId: rec.sessionId.trim(),
    nextPromptContent: rec.nextPromptContent,
    nextMeta,
    at: rec.at,
  };
}

function parsePendingInvalidCancellationRecord(
  raw: unknown,
): PendingInvalidFolderCancellation | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.itemId !== 'string' ||
    !rec.itemId.trim() ||
    typeof rec.conversationId !== 'string' ||
    !rec.conversationId.trim() ||
    typeof rec.sessionId !== 'string' ||
    !rec.sessionId.trim() ||
    typeof rec.at !== 'string' ||
    !Array.isArray(rec.invalidFolderNames)
  ) {
    return undefined;
  }
  return {
    itemId: rec.itemId.trim(),
    conversationId: rec.conversationId.trim(),
    sessionId: rec.sessionId.trim(),
    invalidFolderNames: rec.invalidFolderNames.filter(
      (n): n is string => typeof n === 'string' && n.trim().length > 0,
    ),
    at: rec.at,
  };
}

function cloneMeta(meta: NativeQueueItemMeta): NativeQueueItemMeta {
  return {
    ...meta,
    attachments: meta.attachments.map((a) => ({ ...a })),
    folders: meta.folders.map((f) => ({ ...f })),
    folderGrantGenerations: { ...meta.folderGrantGenerations },
  };
}

function cloneInFlight(op: PersistedInFlightOperation): PersistedInFlightOperation {
  return {
    ...op,
    ...(op.attachments ? { attachments: op.attachments.map((a) => ({ ...a })) } : {}),
    ...(op.folders ? { folders: op.folders.map((f) => ({ ...f })) } : {}),
    ...(op.folderGrantGenerations
      ? { folderGrantGenerations: { ...op.folderGrantGenerations } }
      : {}),
    ...(op.priorQueueItemIds ? { priorQueueItemIds: [...op.priorQueueItemIds] } : {}),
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
  private readonly pendingEdits = new Map<string, PendingNativeQueueEdit>();
  private readonly pendingInvalidCancellations = new Map<
    string,
    PendingInvalidFolderCancellation
  >();
  private readonly reconciledUnknownIds = new Set<string>();
  private readonly projectedMessages = new Map<ConversationId, QueuedMessage[]>();
  private readonly projectedFingerprints = new Map<ConversationId, string>();
  private readonly liveQueuedItemIdsByConversation = new Map<ConversationId, Set<string>>();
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
      if (
        raw.projectedFingerprints &&
        typeof raw.projectedFingerprints === 'object' &&
        !Array.isArray(raw.projectedFingerprints)
      ) {
        for (const [convId, fp] of Object.entries(raw.projectedFingerprints)) {
          if (!FORBIDDEN_RECORD_KEYS.has(convId) && typeof fp === 'string') {
            this.projectedFingerprints.set(convId, fp);
          }
        }
      }
      if (raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
        for (const [key, entry] of Object.entries(raw.items)) {
          if (!hasOwn(raw.items as Record<string, unknown>, key)) continue;
          const parsed = parseMetaRecord(entry);
          if (parsed) {
            this.metaSeqCounter += 1;
            this.itemMetaSeq.set(parsed.itemId, this.metaSeqCounter);
            this.items.set(parsed.itemId, parsed);
          }
        }
      }
      if (raw.inFlight && typeof raw.inFlight === 'object' && !Array.isArray(raw.inFlight)) {
        for (const [key, entry] of Object.entries(raw.inFlight)) {
          if (!hasOwn(raw.inFlight as Record<string, unknown>, key)) continue;
          const parsed = parseInFlightRecord(entry);
          if (parsed) this.inFlight.set(parsed.id, parsed);
        }
      }
      if (
        raw.pendingEdits &&
        typeof raw.pendingEdits === 'object' &&
        !Array.isArray(raw.pendingEdits)
      ) {
        for (const [key, entry] of Object.entries(raw.pendingEdits)) {
          if (!hasOwn(raw.pendingEdits as Record<string, unknown>, key)) continue;
          const parsed = parsePendingEditRecord(entry);
          if (parsed) this.pendingEdits.set(parsed.itemId, parsed);
        }
      }
      if (
        raw.pendingInvalidCancellations &&
        typeof raw.pendingInvalidCancellations === 'object' &&
        !Array.isArray(raw.pendingInvalidCancellations)
      ) {
        for (const [key, entry] of Object.entries(raw.pendingInvalidCancellations)) {
          if (!hasOwn(raw.pendingInvalidCancellations as Record<string, unknown>, key)) continue;
          const parsed = parsePendingInvalidCancellationRecord(entry);
          if (parsed) this.pendingInvalidCancellations.set(parsed.itemId, parsed);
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

  private collectProtectedItemIds(): Set<string> {
    const protectedIds = new Set<string>();
    for (const liveSet of this.liveQueuedItemIdsByConversation.values()) {
      for (const id of liveSet) protectedIds.add(id);
    }
    for (const op of this.inFlight.values()) {
      if (op.queueItemId) protectedIds.add(op.queueItemId);
    }
    for (const itemId of this.pendingEdits.keys()) {
      protectedIds.add(itemId);
    }
    for (const itemId of this.pendingInvalidCancellations.keys()) {
      protectedIds.add(itemId);
    }
    return protectedIds;
  }

  private buildPersistPayload(): {
    readonly payload: PrivateQueueMetaFile;
    readonly evictableIds: string[];
  } {
    const evictableIds: string[] = [];
    if (this.items.size > MAX_QUEUED_ITEM_META) {
      const protectedIds = this.collectProtectedItemIds();
      let remaining = this.items.size;
      for (const key of this.items.keys()) {
        if (remaining <= MAX_QUEUED_ITEM_META) break;
        if (protectedIds.has(key)) continue;
        evictableIds.push(key);
        remaining -= 1;
      }
    }
    const evictSet = new Set(evictableIds);
    const itemsObj: Record<string, NativeQueueItemMeta> = {};
    for (const [k, v] of this.items.entries()) {
      if (!evictSet.has(k)) itemsObj[k] = v;
    }
    const reconciledList = [...this.reconciledUnknownIds].slice(-MAX_RECONCILED_UNKNOWN_IDS);
    return {
      payload: {
        schemaVersion: 1,
        revisions: Object.fromEntries(this.revisions.entries()),
        projectedFingerprints: Object.fromEntries(this.projectedFingerprints.entries()),
        items: itemsObj,
        inFlight: Object.fromEntries(this.inFlight.entries()),
        pendingEdits: Object.fromEntries(this.pendingEdits.entries()),
        pendingInvalidCancellations: Object.fromEntries(
          this.pendingInvalidCancellations.entries(),
        ),
        reconciledUnknownIds: reconciledList,
      },
      evictableIds,
    };
  }

  persist(): void {
    const { payload, evictableIds } = this.buildPersistPayload();
    // Enforce private 0o600 permissions directly on temp file creation before atomic rename.
    writeJsonAtomic(this.filePath, payload, { mode: 0o600 });
    for (const evicted of evictableIds) {
      this.items.delete(evicted);
      this.itemMetaSeq.delete(evicted);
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

  getKnownItemIdsForConversation(conversationId: ConversationId, sessionId?: string): string[] {
    const ids = new Set<string>();
    const live = this.liveQueuedItemIdsByConversation.get(conversationId);
    if (live) {
      for (const id of live) ids.add(id);
    }
    const projected = this.projectedMessages.get(conversationId);
    if (projected) {
      for (const msg of projected) ids.add(msg.id);
    }
    for (const meta of this.items.values()) {
      if (meta.conversationId === conversationId && (!sessionId || meta.sessionId === sessionId)) {
        ids.add(meta.itemId);
      }
    }
    return [...ids];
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
    const prevMeta = this.items.get(meta.itemId);
    const prevSeq = this.itemMetaSeq.get(meta.itemId);
    const prevCounter = this.metaSeqCounter;
    this.metaSeqCounter += 1;
    this.itemMetaSeq.set(meta.itemId, this.metaSeqCounter);
    this.items.set(meta.itemId, cloneMeta(meta));
    if (!persistNow) return;
    try {
      this.persist();
    } catch (error) {
      this.metaSeqCounter = prevCounter;
      if (prevMeta) this.items.set(meta.itemId, prevMeta);
      else this.items.delete(meta.itemId);
      if (prevSeq !== undefined) this.itemMetaSeq.set(meta.itemId, prevSeq);
      else this.itemMetaSeq.delete(meta.itemId);
      throw error;
    }
  }

  deleteItemMeta(itemId: string, persistNow = true): boolean {
    const prevMeta = this.items.get(itemId);
    if (!prevMeta) return false;
    const prevSeq = this.itemMetaSeq.get(itemId);
    this.items.delete(itemId);
    this.itemMetaSeq.delete(itemId);
    if (!persistNow) return true;
    try {
      this.persist();
      return true;
    } catch (error) {
      this.items.set(itemId, prevMeta);
      if (prevSeq !== undefined) this.itemMetaSeq.set(itemId, prevSeq);
      throw error;
    }
  }

  getAllItemMetaMap(): ReadonlyMap<string, NativeQueueItemMeta> {
    return this.items;
  }

  setPendingEdit(edit: PendingNativeQueueEdit): void {
    const prev = this.pendingEdits.get(edit.itemId);
    this.pendingEdits.set(edit.itemId, {
      ...edit,
      nextMeta: cloneMeta(edit.nextMeta),
    });
    try {
      this.persist();
    } catch (error) {
      if (prev) this.pendingEdits.set(edit.itemId, prev);
      else this.pendingEdits.delete(edit.itemId);
      throw error;
    }
  }

  commitPendingEdit(itemId: string, nextMeta: NativeQueueItemMeta): void {
    const prevEdit = this.pendingEdits.get(itemId);
    const prevMeta = this.items.get(itemId);
    const prevSeq = this.itemMetaSeq.get(itemId);
    const prevCounter = this.metaSeqCounter;
    this.pendingEdits.delete(itemId);
    this.metaSeqCounter += 1;
    this.itemMetaSeq.set(itemId, this.metaSeqCounter);
    this.items.set(itemId, cloneMeta(nextMeta));
    try {
      this.persist();
    } catch (error) {
      this.metaSeqCounter = prevCounter;
      if (prevEdit) this.pendingEdits.set(itemId, prevEdit);
      if (prevMeta) this.items.set(itemId, prevMeta);
      else this.items.delete(itemId);
      if (prevSeq !== undefined) this.itemMetaSeq.set(itemId, prevSeq);
      else this.itemMetaSeq.delete(itemId);
      throw error;
    }
  }

  clearPendingEdit(itemId: string): boolean {
    const prev = this.pendingEdits.get(itemId);
    if (!prev) return false;
    this.pendingEdits.delete(itemId);
    try {
      this.persist();
      return true;
    } catch (error) {
      this.pendingEdits.set(itemId, prev);
      throw error;
    }
  }

  listPendingEditsForSession(sessionId: string): PendingNativeQueueEdit[] {
    const matches: PendingNativeQueueEdit[] = [];
    for (const edit of this.pendingEdits.values()) {
      if (edit.sessionId === sessionId) matches.push(edit);
    }
    return matches;
  }

  markPendingInvalidCancellation(entry: PendingInvalidFolderCancellation): void {
    const prev = this.pendingInvalidCancellations.get(entry.itemId);
    this.pendingInvalidCancellations.set(entry.itemId, {
      ...entry,
      invalidFolderNames: [...entry.invalidFolderNames],
    });
    try {
      this.persist();
    } catch (error) {
      if (prev) this.pendingInvalidCancellations.set(entry.itemId, prev);
      else this.pendingInvalidCancellations.delete(entry.itemId);
      throw error;
    }
  }

  clearPendingInvalidCancellation(itemId: string): boolean {
    const prev = this.pendingInvalidCancellations.get(itemId);
    if (!prev) return false;
    this.pendingInvalidCancellations.delete(itemId);
    try {
      this.persist();
      return true;
    } catch (error) {
      this.pendingInvalidCancellations.set(itemId, prev);
      throw error;
    }
  }

  listPendingInvalidCancellations(sessionId?: string): PendingInvalidFolderCancellation[] {
    const matches: PendingInvalidFolderCancellation[] = [];
    for (const entry of this.pendingInvalidCancellations.values()) {
      if (!sessionId || entry.sessionId === sessionId) matches.push(entry);
    }
    return matches;
  }

  hasPendingInvalidCancellationsForConversation(conversationId: ConversationId): boolean {
    for (const entry of this.pendingInvalidCancellations.values()) {
      if (entry.conversationId === conversationId) return true;
    }
    return false;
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
    const prevLiveIds = this.liveQueuedItemIdsByConversation.get(conversationId);
    const prevPaused = this.pausedByConversation.get(conversationId);
    const prevRev = this.revisions.get(conversationId);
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
    const contentChanged = hadPrevious ? prevFingerprint !== nextFingerprint : projected.length > 0;
    const paused = options.paused === true;

    this.liveQueuedItemIdsByConversation.set(
      conversationId,
      new Set(upstreamItems.map((item) => item.itemId)),
    );
    this.pausedByConversation.set(conversationId, paused);
    this.projectedMessages.set(conversationId, projected);
    this.projectedFingerprints.set(conversationId, nextFingerprint);

    let changed = false;
    if (contentChanged || options.forceBumpRevision) {
      const nextSeq = this.getRevisionSeq(conversationId) + 1;
      this.revisions.set(conversationId, nextSeq);
      try {
        this.persist();
      } catch (error) {
        if (prevRev !== undefined) this.revisions.set(conversationId, prevRev);
        else this.revisions.delete(conversationId);
        if (prevFingerprint !== undefined) this.projectedFingerprints.set(conversationId, prevFingerprint);
        else this.projectedFingerprints.delete(conversationId);
        if (prevProjected !== undefined) this.projectedMessages.set(conversationId, prevProjected);
        else this.projectedMessages.delete(conversationId);
        if (prevLiveIds !== undefined) this.liveQueuedItemIdsByConversation.set(conversationId, prevLiveIds);
        else this.liveQueuedItemIdsByConversation.delete(conversationId);
        if (prevPaused !== undefined) this.pausedByConversation.set(conversationId, prevPaused);
        else this.pausedByConversation.delete(conversationId);
        throw error;
      }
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
    const removed: Array<[string, NativeQueueItemMeta, number | undefined]> = [];
    for (const [itemId, meta] of [...this.items.entries()]) {
      if (meta.sessionId !== sessionId) continue;
      if (liveQueuedItemIds.has(itemId) || protectedItemIds.has(itemId)) continue;
      if (
        maxPrunableMetaSeq !== undefined &&
        (this.itemMetaSeq.get(itemId) ?? 0) > maxPrunableMetaSeq
      ) {
        continue;
      }
      removed.push([itemId, meta, this.itemMetaSeq.get(itemId)]);
      this.items.delete(itemId);
      this.itemMetaSeq.delete(itemId);
    }
    if (removed.length === 0) return false;
    try {
      this.persist();
      return true;
    } catch (error) {
      for (const [itemId, meta, seq] of removed) {
        this.items.set(itemId, meta);
        if (seq !== undefined) this.itemMetaSeq.set(itemId, seq);
      }
      throw error;
    }
  }

  /**
   * Deletes all stored `NativeQueueItemMeta` for a retired runtime session (e.g. after MiniApp turn-over).
   */
  pruneAllItemMetaForSession(sessionId: string): boolean {
    const removed: Array<[string, NativeQueueItemMeta, number | undefined]> = [];
    const removedEdits: Array<[string, PendingNativeQueueEdit]> = [];
    const removedCancels: Array<[string, PendingInvalidFolderCancellation]> = [];
    for (const [itemId, meta] of [...this.items.entries()]) {
      if (meta.sessionId !== sessionId) continue;
      removed.push([itemId, meta, this.itemMetaSeq.get(itemId)]);
      this.items.delete(itemId);
      this.itemMetaSeq.delete(itemId);
    }
    for (const [itemId, edit] of [...this.pendingEdits.entries()]) {
      if (edit.sessionId !== sessionId) continue;
      removedEdits.push([itemId, edit]);
      this.pendingEdits.delete(itemId);
    }
    for (const [itemId, cancel] of [...this.pendingInvalidCancellations.entries()]) {
      if (cancel.sessionId !== sessionId) continue;
      removedCancels.push([itemId, cancel]);
      this.pendingInvalidCancellations.delete(itemId);
    }
    if (removed.length === 0 && removedEdits.length === 0 && removedCancels.length === 0) {
      return false;
    }
    try {
      this.persist();
      return true;
    } catch (error) {
      for (const [itemId, meta, seq] of removed) {
        this.items.set(itemId, meta);
        if (seq !== undefined) this.itemMetaSeq.set(itemId, seq);
      }
      for (const [itemId, edit] of removedEdits) {
        this.pendingEdits.set(itemId, edit);
      }
      for (const [itemId, cancel] of removedCancels) {
        this.pendingInvalidCancellations.set(itemId, cancel);
      }
      throw error;
    }
  }

  recordInFlight(op: PersistedInFlightOperation): void {
    const prev = this.inFlight.get(op.id);
    this.inFlight.set(op.id, cloneInFlight(op));
    try {
      this.persist();
    } catch (error) {
      if (prev) this.inFlight.set(op.id, prev);
      else this.inFlight.delete(op.id);
      throw error;
    }
  }

  updateInFlight(
    id: string,
    patch: Partial<Pick<PersistedInFlightOperation, 'turnId' | 'queueItemId' | 'phase'>>,
  ): void {
    const existing = this.inFlight.get(id);
    if (!existing) return;
    this.inFlight.set(id, { ...existing, ...patch });
    try {
      this.persist();
    } catch (error) {
      this.inFlight.set(id, existing);
      throw error;
    }
  }

  clearInFlight(id: string): boolean {
    const prev = this.inFlight.get(id);
    if (!prev) return false;
    this.inFlight.delete(id);
    try {
      this.persist();
      return true;
    } catch (error) {
      this.inFlight.set(id, prev);
      throw error;
    }
  }

  clearInFlightByTurnId(turnId: string): boolean {
    const removed: Array<[string, PersistedInFlightOperation]> = [];
    for (const [id, op] of [...this.inFlight.entries()]) {
      if (op.turnId === turnId) {
        removed.push([id, op]);
        this.inFlight.delete(id);
      }
    }
    if (removed.length === 0) return false;
    try {
      this.persist();
      return true;
    } catch (error) {
      for (const [id, op] of removed) {
        this.inFlight.set(id, op);
      }
      throw error;
    }
  }

  clearInFlightForSession(sessionId: string): boolean {
    const removed: Array<[string, PersistedInFlightOperation]> = [];
    for (const [id, op] of [...this.inFlight.entries()]) {
      if (op.sessionId === sessionId) {
        removed.push([id, op]);
        this.inFlight.delete(id);
      }
    }
    if (removed.length === 0) return false;
    try {
      this.persist();
      return true;
    } catch (error) {
      for (const [id, op] of removed) {
        this.inFlight.set(id, op);
      }
      throw error;
    }
  }

  getInFlight(id: string): PersistedInFlightOperation | undefined {
    return this.inFlight.get(id);
  }

  findInFlightByRequestId(
    conversationId: ConversationId,
    requestId: string,
  ): PersistedInFlightOperation | undefined {
    for (const op of this.inFlight.values()) {
      if (op.conversationId === conversationId && op.requestId === requestId) {
        return op;
      }
    }
    return undefined;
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
    const prevInFlight = this.inFlight.get(opId);
    const prevReconciled = [...this.reconciledUnknownIds];
    this.reconciledUnknownIds.add(opId);
    while (this.reconciledUnknownIds.size > MAX_RECONCILED_UNKNOWN_IDS) {
      const oldest = this.reconciledUnknownIds.values().next().value;
      if (oldest === undefined) break;
      this.reconciledUnknownIds.delete(oldest);
    }
    this.inFlight.delete(opId);
    try {
      this.persist();
    } catch (error) {
      this.reconciledUnknownIds.clear();
      for (const id of prevReconciled) this.reconciledUnknownIds.add(id);
      if (prevInFlight) this.inFlight.set(opId, prevInFlight);
      throw error;
    }
  }

  clearMemoryCaches(): void {
    this.projectedMessages.clear();
    this.liveQueuedItemIdsByConversation.clear();
    this.pausedByConversation.clear();
  }
}
