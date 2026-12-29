import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type {
  AttachmentInput,
  AttachmentView,
  QueuedMessageItemView,
  ReviewRequest,
} from '@mavis/protocol/local';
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
const FORBIDDEN_RECORD_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return !FORBIDDEN_RECORD_KEYS.has(key) && Object.hasOwn(record, key);
}

/**
 * Unambiguously encodes `(conversationId, requestId)` into a collision-free operation ID
 * lossless across all JavaScript strings (including hyphens, colons, and lone UTF-16 surrogates).
 */
export function buildInFlightOpId(
  conversationId: ConversationId,
  requestId: string,
): string {
  return `op-req:${JSON.stringify([conversationId, requestId])}`;
}

function hashAttachmentPath(filePath?: string): string | null {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  return createHash('sha256')
    .update(filePath.trim())
    .digest('hex')
    .slice(0, 16);
}

/**
 * Computes a deterministic structural signature of upstream `AttachmentInput[]` matching
 * `computeAttachmentSignatureFromUpstream(QueuedMessageItemView.attachments)` 1-to-1
 * (aligned with upstream `toAttachmentView`: `fileName`, `mimeType`, and hashed `local.filePath`).
 */
export function computeAttachmentSignatureFromInputs(
  attachments: readonly AttachmentInput[],
): string {
  return JSON.stringify(
    attachments.map((a) => ({
      fileName:
        a.meta?.fileName && a.meta.fileName.length > 0
          ? a.meta.fileName
          : a.local?.filePath
            ? path.basename(a.local.filePath)
            : 'attachment',
      mimeType: a.meta?.mimeType ?? '',
      pathHash: hashAttachmentPath(a.local?.filePath),
    })),
  );
}

/**
 * Computes the matching attachment signature from upstream `AttachmentView[]`.
 */
export function computeAttachmentSignatureFromUpstream(
  attachments?: readonly AttachmentView[],
): string {
  const list = Array.isArray(attachments) ? attachments : [];
  return JSON.stringify(
    list.map((a) => ({
      fileName:
        a?.meta?.fileName && a.meta.fileName.length > 0
          ? a.meta.fileName
          : a?.local?.filePath
            ? path.basename(a.local.filePath)
            : 'attachment',
      mimeType: a?.meta?.mimeType ?? '',
      pathHash: hashAttachmentPath(a?.local?.filePath),
    })),
  );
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
  readonly clientIntent?: string;
  readonly reviewRequest?: ReviewRequest;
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
 * capturing BOTH prompt text AND attachment signatures so crash recovery distinguishes
 * attachment-only edits from text edits cleanly.
 */
export interface PendingNativeQueueEdit {
  readonly itemId: string;
  readonly conversationId: ConversationId;
  readonly sessionId: string;
  readonly previousPromptContent?: string;
  readonly previousAttachmentSignature?: string;
  readonly nextPromptContent: string;
  readonly nextAttachmentSignature?: string;
  readonly nextMeta: NativeQueueItemMeta;
  readonly at: Timestamp;
}

/**
 * Durable record for an invalid-folder queued item whose upstream deletion failed transiently
 * or hit a transient `QUEUE_ITEM_NOT_EDITABLE` claim blink. Retried on subsequent queue updates,
 * turn finishes, refreshes, and startups until confirmed deleted or confirmed actively running.
 */
export interface PendingInvalidFolderCancellation {
  readonly itemId: string;
  readonly conversationId: ConversationId;
  readonly sessionId: string;
  readonly invalidFolderNames: readonly string[];
  readonly metaSeqAtMark?: number;
  readonly at: Timestamp;
}

/**
 * Durable journal entry for an item deleted during turn-over queue cleanup so partial cleanup
 * failures or crashes mid-cleanup can faithfully roll back / restore every deleted user item
 * (in original order, with attachments & folder authorization metadata) when turn-over fails.
 */
export interface JournaledClearedQueueItem {
  readonly originalItemId: string;
  readonly restoredItemId?: string;
  readonly state?: 'deleting' | 'deleted' | 'restored';
  readonly originalIndex: number;
  readonly content: string;
  readonly clientIntent?: string;
  readonly reviewRequest?: ReviewRequest;
  readonly attachments: readonly AttachmentInput[];
  readonly meta?: NativeQueueItemMeta;
}

export interface PendingTurnOverQueueClear {
  readonly id: string;
  readonly conversationId: ConversationId;
  readonly sessionId: string;
  readonly segmentId: string;
  readonly originalOrderIds?: readonly string[];
  readonly deletedItems: readonly JournaledClearedQueueItem[];
  readonly at: Timestamp;
}

interface PrivateQueueMetaFile {
  schemaVersion: 1;
  revisions: Record<string, number>;
  projectedFingerprints?: Record<string, string>;
  items: Record<string, NativeQueueItemMeta>;
  inFlight: Record<string, PersistedInFlightOperation>;
  pendingEdits?: Record<string, PendingNativeQueueEdit>;
  pendingInvalidCancellations?: Record<
    string,
    PendingInvalidFolderCancellation
  >;
  pendingTurnOverClears?: Record<string, PendingTurnOverQueueClear>;
  blockedUnknownRequests?: Record<string, string[]>;
  reconciledUnknownIds: string[];
}

export interface NativeQueueSyncResult {
  readonly queue: ConversationQueue;
  readonly changed: boolean;
  readonly paused: boolean;
  readonly rawItemCount: number;
}

const LEADING_HOST_REVIEW_PREFIX_RE =
  /^\[Code Review Request: [\s\S]*?\](?:\r?\n\r?\n|$)/u;
const HOST_FOLDER_KIND_PATH_RE =
  /\((?:folder|repository|file|workspace):\s*[^\r\n)]+\)/u;
const HOST_FOLDER_KIND_ANY_RE =
  /\((?:folder|repository|file|workspace)(?::\s*[^\r\n)]+)?\)/u;
const HOST_ATTACHMENT_KIND_END_RE = /\((?:image|video|file)\)[ \t]*$/u;
const LINE_START_FOLDERS_RE = /(?:^|\r?\n)[ \t]*\[Folders:[ \t]/gu;
const LINE_START_ATTACHMENTS_RE = /(?:^|\r?\n)[ \t]*\[Attachments:[ \t]/gu;

interface TrailingHostSuffixMatch {
  readonly startIndex: number;
  readonly hasFolderPath: boolean;
}

/**
 * Deterministically locates a trailing host-generated `[Folders: ...]` or `[Attachments: ...]`
 * block produced by `formatWishPrompt`:
 * - Matches ONLY the final line-start `[Folders: ` / `[Attachments: ` block ending at `$` with `]`.
 * - Rejects any block containing `]\r?\n` inside so ordinary user prose mentioning `[Folders: ...]`
 *   or `[Attachments: ...]` followed by another paragraph NEVER falsely matches (`9239db8cf840`,
 *   `1d578db03687`).
 * - Recognizes ALL valid folder kinds (`folder`, `repository`, `file`, `workspace`) AND paths
 *   containing `]` (e.g. `/home/alice/project[2026]/docs`) so raw host paths NEVER leak or bypass
 *   unverified-folder authorization revocation (`240fd8d218a4`).
 */
function findTrailingHostSuffixBlock(
  trimmedEnd: string,
  kind: 'Folders' | 'Attachments',
): TrailingHostSuffixMatch | undefined {
  if (!trimmedEnd?.endsWith(']')) return undefined;
  const lineStartRe =
    kind === 'Folders' ? LINE_START_FOLDERS_RE : LINE_START_ATTACHMENTS_RE;
  lineStartRe.lastIndex = 0;
  let lastMatchIndex = -1;
  let lastInnerStart = -1;
  let match: RegExpExecArray | null = lineStartRe.exec(trimmedEnd);
  while (match !== null) {
    lastMatchIndex = match.index;
    lastInnerStart = match.index + match[0].length;
    match = lineStartRe.exec(trimmedEnd);
  }
  if (lastMatchIndex < 0 || lastInnerStart < 0) return undefined;
  const inner = trimmedEnd.slice(lastInnerStart, trimmedEnd.length - 1);
  // A closed `]` followed by a newline inside `inner` proves the bracketed line ended earlier and
  // subsequent prose follows — never treat that as a trailing host-generated block!
  if (/\]\r?\n/u.test(inner)) return undefined;

  if (kind === 'Folders') {
    // Every host-generated `[Folders: ...]` entry ends with `(kind)` or `(kind: path)` right before `]`.
    if (!/\)[ \t]*$/u.test(inner)) return undefined;
    if (!HOST_FOLDER_KIND_ANY_RE.test(inner)) return undefined;
    const hasFolderPath = HOST_FOLDER_KIND_PATH_RE.test(inner);
    return { startIndex: lastMatchIndex, hasFolderPath };
  }

  if (!HOST_ATTACHMENT_KIND_END_RE.test(inner)) return undefined;
  return { startIndex: lastMatchIndex, hasFolderPath: false };
}

/**
 * Returns true strictly when `raw` ends with a host-generated `[Folders: ... (folder|repository|file|workspace: path)]`
 * suffix block produced by `formatWishPrompt`. Ordinary user prose mentioning `[Folders: ` returns false.
 */
export function hasStructuredHostFolderSuffix(raw: string): boolean {
  if (!raw) return false;
  let tail = raw.trimEnd();
  for (let pass = 0; pass < 4; pass += 1) {
    const foldersMatch = findTrailingHostSuffixBlock(tail, 'Folders');
    if (foldersMatch) {
      if (foldersMatch.hasFolderPath) return true;
      tail = tail.slice(0, foldersMatch.startIndex).trimEnd();
      continue;
    }
    const attachmentsMatch = findTrailingHostSuffixBlock(tail, 'Attachments');
    if (attachmentsMatch) {
      tail = tail.slice(0, attachmentsMatch.startIndex).trimEnd();
      continue;
    }
    break;
  }
  return false;
}

/**
 * Returns true when `raw` carries a host-generated trailing `[Folders: ...]` or `[Attachments: ...]`
 * block produced by `formatWishPrompt`.
 */
export function hasRawHostPromptMarkers(raw: string): boolean {
  if (!raw) return false;
  const tail = raw.trimEnd();
  return Boolean(
    findTrailingHostSuffixBlock(tail, 'Folders') ||
      findTrailingHostSuffixBlock(tail, 'Attachments'),
  );
}

/**
 * Strips ONLY trailing host-generated `[Folders: ...]` / `[Attachments: ...]` suffix blocks
 * (covering `folder`, `repository`, `file`, `workspace`, paths containing `]`, and multi-line labels)
 * and, when `hasReviewRequest` is verified from upstream metadata, the leading host-generated review
 * prefix (including multi-line custom review instructions). Preserves ordinary user prose intact.
 */
export function sanitizeFallbackNativeQueueText(
  raw: string,
  options: { readonly hasReviewRequest?: boolean } = {},
): string {
  if (!raw) return '';
  let sanitized = raw.trimEnd();
  for (let pass = 0; pass < 4; pass += 1) {
    const foldersMatch = findTrailingHostSuffixBlock(sanitized, 'Folders');
    if (foldersMatch) {
      sanitized = sanitized.slice(0, foldersMatch.startIndex).trimEnd();
      continue;
    }
    const attachmentsMatch = findTrailingHostSuffixBlock(
      sanitized,
      'Attachments',
    );
    if (attachmentsMatch) {
      sanitized = sanitized.slice(0, attachmentsMatch.startIndex).trimEnd();
      continue;
    }
    break;
  }
  if (options.hasReviewRequest) {
    sanitized = sanitized.replace(LEADING_HOST_REVIEW_PREFIX_RE, '');
  }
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
          : (previousEnqueuedAtByItemId?.get(item.itemId) ??
            new Date(0).toISOString());
      projected.push({
        id: item.itemId,
        enqueuedAt,
        text: sanitizeFallbackNativeQueueText(item.content ?? '', {
          hasReviewRequest: Boolean(item.reviewRequest),
        }),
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
      const nextUserId = requestedUserIds[userIdx++];
      if (nextUserId === undefined) {
        throw new Error(
          'Requested user IDs exhausted while merging queue order.',
        );
      }
      return nextUserId;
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
  const rec = error as {
    key?: unknown;
    code?: unknown;
    reason?: unknown;
    message?: unknown;
  };
  if (typeof rec.key === 'string' && rec.key.trim()) return rec.key.trim();
  if (typeof rec.code === 'string' && rec.code.trim()) return rec.code.trim();
  if (typeof rec.reason === 'string' && rec.reason.trim())
    return rec.reason.trim();
  if (typeof rec.message === 'string') {
    const match =
      /\b(QUEUE_[A-Z_]+|local_queue_[a-z_]+|SESSION_NOT_FOUND|READ_ONLY_SESSION)\b/u.exec(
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

  if (
    lower === 'queue_item_not_found' ||
    lower === 'not_found' ||
    lower === 'local_queue_item_not_found'
  ) {
    return new HttpError(
      404,
      'NOT_FOUND',
      message || 'Queued message was not found.',
    );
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
      message ||
        `Queued message is already being dispatched and cannot be ${operation}d.`,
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
    return new HttpError(
      404,
      'SESSION_NOT_FOUND',
      message || 'Target runtime session was not found.',
    );
  }
  if (
    lower === 'read_only_session' ||
    lower === 'session_busy' ||
    lower === 'local_session_busy'
  ) {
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
    if (
      typeof rawStatus === 'number' &&
      Number.isInteger(rawStatus) &&
      rawStatus >= 400 &&
      rawStatus < 500
    ) {
      return new HttpError(
        rawStatus,
        rawCode || 'NATIVE_QUEUE_REJECTED',
        message,
      );
    }
  }
  return new HttpError(
    502,
    'NATIVE_QUEUE_ERROR',
    `Upstream queue ${operation} failed: ${message}`,
  );
}

function fingerprintQueueMessages(messages: readonly QueuedMessage[]): string {
  return JSON.stringify(messages);
}

function parseGenerations(raw: unknown): Record<string, number> {
  const gens: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (
        !FORBIDDEN_RECORD_KEYS.has(k) &&
        typeof v === 'number' &&
        Number.isInteger(v) &&
        v >= 1
      ) {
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
    ...(typeof rec.promptContent === 'string'
      ? { promptContent: rec.promptContent }
      : {}),
    ...(typeof rec.clientIntent === 'string' && rec.clientIntent
      ? { clientIntent: rec.clientIntent }
      : {}),
    ...(rec.reviewRequest &&
    typeof rec.reviewRequest === 'object' &&
    !Array.isArray(rec.reviewRequest)
      ? { reviewRequest: { ...(rec.reviewRequest as ReviewRequest) } }
      : {}),
    attachments: (rec.attachments as AttachmentRef[]).map((a) => ({ ...a })),
    folders: (rec.folders as FolderRef[]).map((f) => ({ ...f })),
    folderGrantGenerations: parseGenerations(rec.folderGrantGenerations),
  };
}

function parseInFlightRecord(
  raw: unknown,
): PersistedInFlightOperation | undefined {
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
    ? rec.priorQueueItemIds.filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
    : undefined;
  return {
    id: rec.id.trim(),
    conversationId: rec.conversationId.trim(),
    sessionId: rec.sessionId.trim(),
    segmentId: rec.segmentId.trim(),
    ...(typeof rec.requestId === 'string' && rec.requestId
      ? { requestId: rec.requestId }
      : {}),
    ...(typeof rec.fingerprint === 'string' && rec.fingerprint
      ? { fingerprint: rec.fingerprint }
      : {}),
    ...(typeof rec.turnId === 'string' && rec.turnId
      ? { turnId: rec.turnId }
      : {}),
    ...(typeof rec.queueItemId === 'string' && rec.queueItemId
      ? { queueItemId: rec.queueItemId }
      : {}),
    deliveryMode: rec.deliveryMode,
    text: rec.text,
    ...(typeof rec.promptContent === 'string'
      ? { promptContent: rec.promptContent }
      : {}),
    ...(Array.isArray(rec.attachments)
      ? {
          attachments: (rec.attachments as AttachmentRef[]).map((a) => ({
            ...a,
          })),
        }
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

function parsePendingEditRecord(
  raw: unknown,
): PendingNativeQueueEdit | undefined {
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
  const itemId = rec.itemId.trim();
  const conversationId = rec.conversationId.trim();
  const sessionId = rec.sessionId.trim();
  // Enforce structural integrity between outer record and embedded nextMeta.
  if (
    nextMeta.itemId !== itemId ||
    nextMeta.conversationId !== conversationId ||
    nextMeta.sessionId !== sessionId
  ) {
    return undefined;
  }
  const nextAttachmentSignature =
    typeof rec.nextAttachmentSignature === 'string'
      ? rec.nextAttachmentSignature
      : nextMeta.attachments.length === 0
        ? '[]'
        : undefined;
  return {
    itemId,
    conversationId,
    sessionId,
    ...(typeof rec.previousPromptContent === 'string'
      ? { previousPromptContent: rec.previousPromptContent }
      : {}),
    ...(typeof rec.previousAttachmentSignature === 'string'
      ? { previousAttachmentSignature: rec.previousAttachmentSignature }
      : {}),
    nextPromptContent: rec.nextPromptContent,
    ...(nextAttachmentSignature !== undefined
      ? { nextAttachmentSignature }
      : {}),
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
    ...(typeof rec.metaSeqAtMark === 'number' &&
    Number.isFinite(rec.metaSeqAtMark)
      ? { metaSeqAtMark: rec.metaSeqAtMark }
      : {}),
    at: rec.at,
  };
}

function parsePendingTurnOverClearRecord(
  raw: unknown,
): PendingTurnOverQueueClear {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Corrupted pendingTurnOverClear record');
  }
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
    typeof rec.at !== 'string' ||
    !Array.isArray(rec.deletedItems)
  ) {
    throw new Error('Missing required pendingTurnOverClear fields');
  }
  const originalOrderIds = Array.isArray(rec.originalOrderIds)
    ? rec.originalOrderIds.filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
    : undefined;
  const deletedItems: JournaledClearedQueueItem[] = [];
  for (const rawItem of rec.deletedItems) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new Error('Corrupted pendingTurnOverClear deletedItems entry');
    }
    const itemRec = rawItem as Record<string, unknown>;
    if (
      typeof itemRec.originalItemId !== 'string' ||
      !itemRec.originalItemId.trim() ||
      typeof itemRec.originalIndex !== 'number' ||
      !Number.isInteger(itemRec.originalIndex) ||
      typeof itemRec.content !== 'string' ||
      !Array.isArray(itemRec.attachments)
    ) {
      throw new Error(
        'Missing required deletedItems fields in pendingTurnOverClear',
      );
    }
    const parsedMeta =
      itemRec.meta !== undefined ? parseMetaRecord(itemRec.meta) : undefined;
    if (itemRec.meta !== undefined && !parsedMeta) {
      throw new Error(
        'Corrupted meta inside pendingTurnOverClear deletedItems entry',
      );
    }
    const rawState = itemRec.state;
    const state =
      rawState === 'deleting' ||
      rawState === 'deleted' ||
      rawState === 'restored'
        ? rawState
        : undefined;
    deletedItems.push({
      originalItemId: itemRec.originalItemId.trim(),
      ...(typeof itemRec.restoredItemId === 'string' &&
      itemRec.restoredItemId.trim()
        ? { restoredItemId: itemRec.restoredItemId.trim() }
        : {}),
      ...(state ? { state } : {}),
      originalIndex: itemRec.originalIndex,
      content: itemRec.content,
      ...(typeof itemRec.clientIntent === 'string' && itemRec.clientIntent
        ? { clientIntent: itemRec.clientIntent }
        : {}),
      ...(itemRec.reviewRequest &&
      typeof itemRec.reviewRequest === 'object' &&
      !Array.isArray(itemRec.reviewRequest)
        ? { reviewRequest: { ...(itemRec.reviewRequest as ReviewRequest) } }
        : {}),
      attachments: (itemRec.attachments as AttachmentInput[]).map((a) => ({
        ...a,
      })),
      ...(parsedMeta ? { meta: parsedMeta } : {}),
    });
  }
  return {
    id: rec.id.trim(),
    conversationId: rec.conversationId.trim(),
    sessionId: rec.sessionId.trim(),
    segmentId: rec.segmentId.trim(),
    ...(originalOrderIds ? { originalOrderIds } : {}),
    deletedItems,
    at: rec.at,
  };
}

function cloneMeta(meta: NativeQueueItemMeta): NativeQueueItemMeta {
  return {
    ...meta,
    ...(meta.reviewRequest ? { reviewRequest: { ...meta.reviewRequest } } : {}),
    attachments: meta.attachments.map((a) => ({ ...a })),
    folders: meta.folders.map((f) => ({ ...f })),
    folderGrantGenerations: { ...meta.folderGrantGenerations },
  };
}

function cloneInFlight(
  op: PersistedInFlightOperation,
): PersistedInFlightOperation {
  return {
    ...op,
    ...(op.attachments
      ? { attachments: op.attachments.map((a) => ({ ...a })) }
      : {}),
    ...(op.folders ? { folders: op.folders.map((f) => ({ ...f })) } : {}),
    ...(op.folderGrantGenerations
      ? { folderGrantGenerations: { ...op.folderGrantGenerations } }
      : {}),
    ...(op.priorQueueItemIds
      ? { priorQueueItemIds: [...op.priorQueueItemIds] }
      : {}),
  };
}

function cloneTurnOverClear(
  entry: PendingTurnOverQueueClear,
): PendingTurnOverQueueClear {
  return {
    ...entry,
    ...(entry.originalOrderIds
      ? { originalOrderIds: [...entry.originalOrderIds] }
      : {}),
    deletedItems: entry.deletedItems.map((item) => ({
      ...item,
      ...(item.reviewRequest
        ? { reviewRequest: { ...item.reviewRequest } }
        : {}),
      attachments: item.attachments.map((a) => ({ ...a })),
      ...(item.meta ? { meta: cloneMeta(item.meta) } : {}),
    })),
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
  private readonly pendingTurnOverClears = new Map<
    string,
    PendingTurnOverQueueClear
  >();
  private readonly blockedUnknownRequests = new Map<
    ConversationId,
    Set<string>
  >();
  private readonly reconciledUnknownIds = new Set<string>();
  private readonly projectedMessages = new Map<
    ConversationId,
    QueuedMessage[]
  >();
  private readonly projectedFingerprints = new Map<ConversationId, string>();
  private readonly liveQueuedItemIdsByConversation = new Map<
    ConversationId,
    Set<string>
  >();
  private readonly seenUnattributedUserItemIdsByConversation = new Map<
    ConversationId,
    Set<string>
  >();
  private readonly pausedByConversation = new Map<ConversationId, boolean>();
  private loadDegraded = false;
  private loadDegradedReason?: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'private-queue-meta.json');
    this.loadFromDisk();
  }

  isLoadDegraded(): boolean {
    return this.loadDegraded;
  }

  getLoadDegradedReason(): string | undefined {
    return this.loadDegradedReason;
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) {
      this.loadDegraded = false;
      this.loadDegradedReason = undefined;
      return;
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const text = readFileSync(this.filePath, 'utf8');
        const raw = JSON.parse(text) as Partial<PrivateQueueMetaFile>;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error(
            'Root private-queue-meta.json value must be an object.',
          );
        }
        if (
          raw.revisions &&
          typeof raw.revisions === 'object' &&
          !Array.isArray(raw.revisions)
        ) {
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
          for (const [convId, fp] of Object.entries(
            raw.projectedFingerprints,
          )) {
            if (!FORBIDDEN_RECORD_KEYS.has(convId) && typeof fp === 'string') {
              this.projectedFingerprints.set(convId, fp);
            }
          }
        }
        if (
          raw.items &&
          typeof raw.items === 'object' &&
          !Array.isArray(raw.items)
        ) {
          for (const [key, entry] of Object.entries(raw.items)) {
            if (!hasOwn(raw.items as Record<string, unknown>, key)) continue;
            const parsed = parseMetaRecord(entry);
            if (!parsed || parsed.itemId !== key.trim()) {
              console.warn(
                `[tiny-bunny-core] Ignored corrupted native queue item meta key/id mismatch: "${key}"`,
              );
              continue;
            }
            this.metaSeqCounter += 1;
            this.itemMetaSeq.set(parsed.itemId, this.metaSeqCounter);
            this.items.set(parsed.itemId, parsed);
            // Seed live item protection on startup load so sequential session reconciliation
            // cannot evict another paused session's metadata before it is reconciled (`818f7f46912e`).
            let seeded = this.liveQueuedItemIdsByConversation.get(
              parsed.conversationId,
            );
            if (!seeded) {
              seeded = new Set();
              this.liveQueuedItemIdsByConversation.set(
                parsed.conversationId,
                seeded,
              );
            }
            seeded.add(parsed.itemId);
          }
        }
        if (
          raw.inFlight &&
          typeof raw.inFlight === 'object' &&
          !Array.isArray(raw.inFlight)
        ) {
          for (const [key, entry] of Object.entries(raw.inFlight)) {
            if (!hasOwn(raw.inFlight as Record<string, unknown>, key)) continue;
            const parsed = parseInFlightRecord(entry);
            if (!parsed || parsed.id !== key.trim()) {
              console.warn(
                `[tiny-bunny-core] Ignored corrupted native queue inFlight key/id mismatch: "${key}"`,
              );
              continue;
            }
            this.inFlight.set(parsed.id, parsed);
          }
        }
        if (
          raw.pendingEdits &&
          typeof raw.pendingEdits === 'object' &&
          !Array.isArray(raw.pendingEdits)
        ) {
          for (const [key, entry] of Object.entries(raw.pendingEdits)) {
            if (!hasOwn(raw.pendingEdits as Record<string, unknown>, key))
              continue;
            const parsed = parsePendingEditRecord(entry);
            if (!parsed || parsed.itemId !== key.trim()) {
              console.warn(
                `[tiny-bunny-core] Ignored corrupted native queue pendingEdit key/id mismatch: "${key}"`,
              );
              continue;
            }
            this.pendingEdits.set(parsed.itemId, parsed);
          }
        }
        if (
          raw.pendingInvalidCancellations &&
          typeof raw.pendingInvalidCancellations === 'object' &&
          !Array.isArray(raw.pendingInvalidCancellations)
        ) {
          for (const [key, entry] of Object.entries(
            raw.pendingInvalidCancellations,
          )) {
            if (
              !hasOwn(
                raw.pendingInvalidCancellations as Record<string, unknown>,
                key,
              )
            )
              continue;
            const parsed = parsePendingInvalidCancellationRecord(entry);
            if (!parsed || parsed.itemId !== key.trim()) {
              console.warn(
                `[tiny-bunny-core] Ignored corrupted pendingInvalidCancellation key/id mismatch: "${key}"`,
              );
              continue;
            }
            this.pendingInvalidCancellations.set(parsed.itemId, parsed);
          }
        }
        if (
          raw.pendingTurnOverClears &&
          typeof raw.pendingTurnOverClears === 'object' &&
          !Array.isArray(raw.pendingTurnOverClears)
        ) {
          for (const [key, entry] of Object.entries(
            raw.pendingTurnOverClears,
          )) {
            if (
              !hasOwn(raw.pendingTurnOverClears as Record<string, unknown>, key)
            )
              continue;
            // Validate every pendingTurnOverClear journal as an atomic recovery unit (`799c9731964c`):
            // any corrupted deletedItems entry enters read-only loadDegraded guard rather than
            // silently dropping messages and later clearing the journal!
            const parsed = parsePendingTurnOverClearRecord(entry);
            if (parsed.id !== key.trim()) {
              throw new Error(
                `Corrupted pendingTurnOverClear key/id mismatch: "${key}"`,
              );
            }
            this.pendingTurnOverClears.set(parsed.id, parsed);
          }
        }
        if (
          raw.blockedUnknownRequests &&
          typeof raw.blockedUnknownRequests === 'object' &&
          !Array.isArray(raw.blockedUnknownRequests)
        ) {
          for (const [convId, reqIds] of Object.entries(
            raw.blockedUnknownRequests,
          )) {
            if (FORBIDDEN_RECORD_KEYS.has(convId) || !Array.isArray(reqIds))
              continue;
            const set = new Set<string>();
            for (const reqId of reqIds) {
              if (typeof reqId === 'string' && reqId.trim())
                set.add(reqId.trim());
            }
            if (set.size > 0) this.blockedUnknownRequests.set(convId, set);
          }
        }
        if (Array.isArray(raw.reconciledUnknownIds)) {
          for (const id of raw.reconciledUnknownIds) {
            if (typeof id === 'string' && id.trim()) {
              this.reconciledUnknownIds.add(id.trim());
            }
          }
        }
        this.loadDegraded = false;
        this.loadDegradedReason = undefined;
        return;
      } catch (error) {
        lastError = error;
      }
    }

    // Refuse to silently treat an unreadable existing file as empty, which would overwrite
    // unreconciled inFlight/authorization records on the next write!
    this.loadDegraded = true;
    this.loadDegradedReason =
      lastError instanceof Error ? lastError.message : String(lastError);
    console.warn(
      `[tiny-bunny-core] Failed to load existing private-queue-meta.json; entering read-only recovery guard: ${this.loadDegradedReason}`,
    );
  }

  private collectProtectedItemIds(
    extraProtectedIds?: ReadonlySet<string>,
  ): Set<string> {
    const protectedIds = new Set<string>(extraProtectedIds ?? []);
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
    for (const clear of this.pendingTurnOverClears.values()) {
      for (const item of clear.deletedItems) {
        protectedIds.add(item.originalItemId);
      }
    }
    return protectedIds;
  }

  private buildPersistPayload(extraProtectedIds?: ReadonlySet<string>): {
    readonly payload: PrivateQueueMetaFile;
    readonly evictableIds: string[];
  } {
    const evictableIds: string[] = [];
    if (this.items.size > MAX_QUEUED_ITEM_META) {
      const protectedIds = this.collectProtectedItemIds(extraProtectedIds);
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
    const blockedObj: Record<string, string[]> = {};
    for (const [convId, set] of this.blockedUnknownRequests.entries()) {
      if (set.size > 0) blockedObj[convId] = [...set];
    }
    const reconciledList = [...this.reconciledUnknownIds].slice(
      -MAX_RECONCILED_UNKNOWN_IDS,
    );
    return {
      payload: {
        schemaVersion: 1,
        revisions: Object.fromEntries(this.revisions.entries()),
        projectedFingerprints: Object.fromEntries(
          this.projectedFingerprints.entries(),
        ),
        items: itemsObj,
        inFlight: Object.fromEntries(this.inFlight.entries()),
        pendingEdits: Object.fromEntries(this.pendingEdits.entries()),
        pendingInvalidCancellations: Object.fromEntries(
          this.pendingInvalidCancellations.entries(),
        ),
        pendingTurnOverClears: Object.fromEntries(
          this.pendingTurnOverClears.entries(),
        ),
        blockedUnknownRequests: blockedObj,
        reconciledUnknownIds: reconciledList,
      },
      evictableIds,
    };
  }

  persist(extraProtectedIds?: ReadonlySet<string>): void {
    if (this.loadDegraded) {
      // Never expose raw host filesystem paths or JSON parse snippets from `loadDegradedReason`
      // in public HTTP errors (`01ed45b3d0fb`); raw diagnostics are logged locally on load.
      throw new HttpError(
        503,
        'QUEUE_META_LOAD_DEGRADED',
        'Queue metadata store is in read-only recovery mode; write operations are temporarily rejected.',
      );
    }
    const { payload, evictableIds } =
      this.buildPersistPayload(extraProtectedIds);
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

  getKnownItemIdsForConversation(
    conversationId: ConversationId,
    sessionId?: string,
  ): string[] {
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
      if (
        meta.conversationId === conversationId &&
        (!sessionId || meta.sessionId === sessionId)
      ) {
        ids.add(meta.itemId);
      }
    }
    return [...ids];
  }

  getItemMeta(itemId: string): NativeQueueItemMeta | undefined {
    return this.items.get(itemId);
  }

  getItemMetaSeq(itemId: string): number | undefined {
    return this.itemMetaSeq.get(itemId);
  }

  findItemMetaByRequestId(
    conversationId: ConversationId,
    requestId: string,
  ): NativeQueueItemMeta | undefined {
    for (const meta of this.items.values()) {
      if (
        meta.conversationId === conversationId &&
        meta.requestId === requestId
      ) {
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
    let liveSet = this.liveQueuedItemIdsByConversation.get(meta.conversationId);
    const hadLiveSet = liveSet !== undefined;
    const hadLiveId = liveSet?.has(meta.itemId) === true;
    if (!liveSet) {
      liveSet = new Set();
      this.liveQueuedItemIdsByConversation.set(meta.conversationId, liveSet);
    }
    liveSet.add(meta.itemId);

    this.metaSeqCounter += 1;
    this.itemMetaSeq.set(meta.itemId, this.metaSeqCounter);
    this.items.set(meta.itemId, cloneMeta(meta));
    if (!persistNow) return;
    try {
      this.persist(new Set([meta.itemId]));
    } catch (error) {
      this.metaSeqCounter = prevCounter;
      if (prevMeta) this.items.set(meta.itemId, prevMeta);
      else this.items.delete(meta.itemId);
      if (prevSeq !== undefined) this.itemMetaSeq.set(meta.itemId, prevSeq);
      else this.itemMetaSeq.delete(meta.itemId);
      if (!hadLiveSet)
        this.liveQueuedItemIdsByConversation.delete(meta.conversationId);
      else if (!hadLiveId) liveSet.delete(meta.itemId);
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

  getPendingEdit(itemId: string): PendingNativeQueueEdit | undefined {
    return this.pendingEdits.get(itemId);
  }

  setPendingEdit(edit: PendingNativeQueueEdit): void {
    const prev = this.pendingEdits.get(edit.itemId);
    this.pendingEdits.set(edit.itemId, {
      ...edit,
      nextMeta: cloneMeta(edit.nextMeta),
    });
    try {
      this.persist(new Set([edit.itemId]));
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
      this.persist(new Set([itemId]));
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

  hasPendingInvalidCancellation(itemId: string): boolean {
    return this.pendingInvalidCancellations.has(itemId);
  }

  markPendingInvalidCancellation(
    entry: PendingInvalidFolderCancellation,
  ): void {
    const prev = this.pendingInvalidCancellations.get(entry.itemId);
    const metaSeqAtMark =
      entry.metaSeqAtMark ?? this.itemMetaSeq.get(entry.itemId);
    this.pendingInvalidCancellations.set(entry.itemId, {
      ...entry,
      invalidFolderNames: [...entry.invalidFolderNames],
      ...(metaSeqAtMark !== undefined ? { metaSeqAtMark } : {}),
    });
    try {
      this.persist(new Set([entry.itemId]));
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

  listPendingInvalidCancellations(
    sessionId?: string,
  ): PendingInvalidFolderCancellation[] {
    const matches: PendingInvalidFolderCancellation[] = [];
    for (const entry of this.pendingInvalidCancellations.values()) {
      if (!sessionId || entry.sessionId === sessionId) matches.push(entry);
    }
    return matches;
  }

  hasPendingInvalidCancellationsForConversation(
    conversationId: ConversationId,
  ): boolean {
    for (const entry of this.pendingInvalidCancellations.values()) {
      if (entry.conversationId === conversationId) return true;
    }
    return false;
  }

  setPendingTurnOverClear(entry: PendingTurnOverQueueClear): void {
    const prev = this.pendingTurnOverClears.get(entry.id);
    this.pendingTurnOverClears.set(entry.id, cloneTurnOverClear(entry));
    try {
      this.persist();
    } catch (error) {
      if (prev) this.pendingTurnOverClears.set(entry.id, prev);
      else this.pendingTurnOverClears.delete(entry.id);
      throw error;
    }
  }

  clearPendingTurnOverClear(
    id: string,
    alsoDeleteItemMetaIds: readonly string[] = [],
  ): void {
    const prevClear = this.pendingTurnOverClears.get(id);
    const removedMeta: Array<
      [string, NativeQueueItemMeta, number | undefined]
    > = [];
    const removedCancels: Array<[string, PendingInvalidFolderCancellation]> =
      [];
    const removedEdits: Array<[string, PendingNativeQueueEdit]> = [];
    this.pendingTurnOverClears.delete(id);
    for (const itemId of alsoDeleteItemMetaIds) {
      const m = this.items.get(itemId);
      if (m) {
        removedMeta.push([itemId, m, this.itemMetaSeq.get(itemId)]);
        this.items.delete(itemId);
        this.itemMetaSeq.delete(itemId);
      }
      const c = this.pendingInvalidCancellations.get(itemId);
      if (c) {
        removedCancels.push([itemId, c]);
        this.pendingInvalidCancellations.delete(itemId);
      }
      const e = this.pendingEdits.get(itemId);
      if (e) {
        removedEdits.push([itemId, e]);
        this.pendingEdits.delete(itemId);
      }
    }
    if (
      !prevClear &&
      removedMeta.length === 0 &&
      removedCancels.length === 0 &&
      removedEdits.length === 0
    ) {
      return;
    }
    try {
      this.persist();
    } catch (error) {
      if (prevClear) this.pendingTurnOverClears.set(id, prevClear);
      for (const [itemId, m, seq] of removedMeta) {
        this.items.set(itemId, m);
        if (seq !== undefined) this.itemMetaSeq.set(itemId, seq);
      }
      for (const [itemId, c] of removedCancels) {
        this.pendingInvalidCancellations.set(itemId, c);
      }
      for (const [itemId, e] of removedEdits) {
        this.pendingEdits.set(itemId, e);
      }
      throw error;
    }
  }

  listPendingTurnOverClearsForSession(
    sessionId: string,
  ): PendingTurnOverQueueClear[] {
    const matches: PendingTurnOverQueueClear[] = [];
    for (const entry of this.pendingTurnOverClears.values()) {
      if (entry.sessionId === sessionId)
        matches.push(cloneTurnOverClear(entry));
    }
    return matches;
  }

  listAllPendingTurnOverClears(): PendingTurnOverQueueClear[] {
    return [...this.pendingTurnOverClears.values()].map(cloneTurnOverClear);
  }

  removeItemFromPendingTurnOverClears(itemId: string): boolean {
    let touched = false;
    const prevMap = new Map<string, PendingTurnOverQueueClear>();
    for (const [id, clear] of [...this.pendingTurnOverClears.entries()]) {
      const filtered = clear.deletedItems.filter(
        (d) => d.originalItemId !== itemId && d.restoredItemId !== itemId,
      );
      if (filtered.length === clear.deletedItems.length) continue;
      prevMap.set(id, clear);
      touched = true;
      if (filtered.length === 0) {
        this.pendingTurnOverClears.delete(id);
      } else {
        this.pendingTurnOverClears.set(id, {
          ...clear,
          deletedItems: filtered,
        });
      }
    }
    if (!touched) return false;
    try {
      this.persist();
      return true;
    } catch (error) {
      for (const [id, prev] of prevMap.entries()) {
        this.pendingTurnOverClears.set(id, prev);
      }
      throw error;
    }
  }

  getSeenUnattributedUserItemIds(conversationId: ConversationId): string[] {
    const set =
      this.seenUnattributedUserItemIdsByConversation.get(conversationId);
    return set ? [...set] : [];
  }

  clearSeenUnattributedUserItemId(
    conversationId: ConversationId,
    itemId: string,
  ): void {
    this.seenUnattributedUserItemIdsByConversation
      .get(conversationId)
      ?.delete(itemId);
  }

  clearSeenUnattributedForConversation(conversationId: ConversationId): void {
    this.seenUnattributedUserItemIdsByConversation.delete(conversationId);
  }

  /**
   * Updates the projected queue snapshot for `conversationId` from upstream's authoritative
   * `listQueueMessages` result. Bumps `revisionSeq` strictly when the projected user-visible
   * item list changes, or when `forceBumpOnlyIfRevisionStillSeq` matches the current revision
   * (avoiding double revision bumps when a concurrent event refresh already published the change).
   * In `loadDegraded` read-only recovery mode, updates sanitized in-memory projection cleanly
   * without attempting disk writes so `GET /queue` stays readable (`db0288a76562`).
   */
  applyUpstreamSnapshot(
    conversationId: ConversationId,
    upstreamItems: readonly QueuedMessageItemView[],
    options: {
      readonly paused?: boolean;
      readonly forceBumpRevision?: boolean;
      readonly forceBumpOnlyIfRevisionStillSeq?: number;
    } = {},
  ): NativeQueueSyncResult {
    const prevProjected = this.projectedMessages.get(conversationId);
    const prevLiveIds =
      this.liveQueuedItemIdsByConversation.get(conversationId);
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
    const contentChanged = hadPrevious
      ? prevFingerprint !== nextFingerprint
      : projected.length > 0;
    const paused = options.paused === true;

    // Remember unattributed `source === 'api'` items so a transient `claimed` refresh blink
    // never drops them from turn-over cleanup targets (`2152c0cf4627`).
    let unattrSet =
      this.seenUnattributedUserItemIdsByConversation.get(conversationId);
    for (const item of upstreamItems) {
      if (item.source === 'api' && !this.items.has(item.itemId)) {
        if (!unattrSet) {
          unattrSet = new Set();
          this.seenUnattributedUserItemIdsByConversation.set(
            conversationId,
            unattrSet,
          );
        }
        unattrSet.add(item.itemId);
      }
    }

    this.liveQueuedItemIdsByConversation.set(
      conversationId,
      new Set(upstreamItems.map((item) => item.itemId)),
    );
    this.pausedByConversation.set(conversationId, paused);
    this.projectedMessages.set(conversationId, projected);
    this.projectedFingerprints.set(conversationId, nextFingerprint);

    // Read-only degraded recovery mode: allow sanitized in-memory queue projection to render
    // without failing `GET /queue` on disk persistence; mutations still fail closed in `persist()`.
    if (this.loadDegraded) {
      return {
        queue: this.getProjectedQueue(conversationId),
        changed: false,
        paused,
        rawItemCount: upstreamItems.length,
      };
    }

    const currentRevSeq = this.getRevisionSeq(conversationId);
    const shouldForceBump =
      options.forceBumpRevision === true ||
      (options.forceBumpOnlyIfRevisionStillSeq !== undefined &&
        currentRevSeq === options.forceBumpOnlyIfRevisionStillSeq);

    let changed = false;
    if (contentChanged || shouldForceBump) {
      const nextSeq = currentRevSeq + 1;
      this.revisions.set(conversationId, nextSeq);
      try {
        this.persist();
      } catch (error) {
        if (prevRev !== undefined) this.revisions.set(conversationId, prevRev);
        else this.revisions.delete(conversationId);
        if (prevFingerprint !== undefined)
          this.projectedFingerprints.set(conversationId, prevFingerprint);
        else this.projectedFingerprints.delete(conversationId);
        if (prevProjected !== undefined)
          this.projectedMessages.set(conversationId, prevProjected);
        else this.projectedMessages.delete(conversationId);
        if (prevLiveIds !== undefined)
          this.liveQueuedItemIdsByConversation.set(conversationId, prevLiveIds);
        else this.liveQueuedItemIdsByConversation.delete(conversationId);
        if (prevPaused !== undefined)
          this.pausedByConversation.set(conversationId, prevPaused);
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
    const removed: Array<[string, NativeQueueItemMeta, number | undefined]> =
      [];
    for (const [itemId, meta] of [...this.items.entries()]) {
      if (meta.sessionId !== sessionId) continue;
      if (liveQueuedItemIds.has(itemId) || protectedItemIds.has(itemId))
        continue;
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
    const removed: Array<[string, NativeQueueItemMeta, number | undefined]> =
      [];
    const removedEdits: Array<[string, PendingNativeQueueEdit]> = [];
    const removedCancels: Array<[string, PendingInvalidFolderCancellation]> =
      [];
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
    for (const [itemId, cancel] of [
      ...this.pendingInvalidCancellations.entries(),
    ]) {
      if (cancel.sessionId !== sessionId) continue;
      removedCancels.push([itemId, cancel]);
      this.pendingInvalidCancellations.delete(itemId);
    }
    if (
      removed.length === 0 &&
      removedEdits.length === 0 &&
      removedCancels.length === 0
    ) {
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
      this.persist(op.queueItemId ? new Set([op.queueItemId]) : undefined);
    } catch (error) {
      if (prev) this.inFlight.set(op.id, prev);
      else this.inFlight.delete(op.id);
      throw error;
    }
  }

  updateInFlight(
    id: string,
    patch: Partial<
      Pick<PersistedInFlightOperation, 'turnId' | 'queueItemId' | 'phase'>
    >,
  ): void {
    const existing = this.inFlight.get(id);
    if (!existing) return;
    const next = { ...existing, ...patch };
    this.inFlight.set(id, next);
    try {
      this.persist(next.queueItemId ? new Set([next.queueItemId]) : undefined);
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

  listInFlightForConversation(
    conversationId: ConversationId,
  ): PersistedInFlightOperation[] {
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

  hasBlockedUnknownRequest(
    conversationId: ConversationId,
    requestId: string,
  ): boolean {
    return (
      this.blockedUnknownRequests.get(conversationId)?.has(requestId) === true
    );
  }

  markReconciledUnknown(
    opId: string,
    blockedTarget?: {
      readonly conversationId: ConversationId;
      readonly requestId: string;
    },
  ): void {
    const prevInFlight = this.inFlight.get(opId);
    const prevReconciled = [...this.reconciledUnknownIds];
    const targetConv =
      blockedTarget?.conversationId ?? prevInFlight?.conversationId;
    const targetReq = blockedTarget?.requestId ?? prevInFlight?.requestId;
    const prevBlockedSet = targetConv
      ? this.blockedUnknownRequests.get(targetConv)
      : undefined;
    const hadBlockedReq = targetReq
      ? prevBlockedSet?.has(targetReq) === true
      : false;

    this.reconciledUnknownIds.add(opId);
    while (this.reconciledUnknownIds.size > MAX_RECONCILED_UNKNOWN_IDS) {
      const oldest = this.reconciledUnknownIds.values().next().value;
      if (oldest === undefined) break;
      this.reconciledUnknownIds.delete(oldest);
    }
    if (targetConv && targetReq) {
      let set = this.blockedUnknownRequests.get(targetConv);
      if (!set) {
        set = new Set();
        this.blockedUnknownRequests.set(targetConv, set);
      }
      set.add(targetReq);
    }
    this.inFlight.delete(opId);
    try {
      this.persist();
    } catch (error) {
      this.reconciledUnknownIds.clear();
      for (const id of prevReconciled) this.reconciledUnknownIds.add(id);
      if (targetConv && targetReq && !hadBlockedReq) {
        const set = this.blockedUnknownRequests.get(targetConv);
        set?.delete(targetReq);
        if (set && set.size === 0)
          this.blockedUnknownRequests.delete(targetConv);
      }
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
