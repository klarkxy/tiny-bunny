export type Timestamp = string; // ISO 8601 with offset
export type Conversation =
  { kind: 'bunny' } | { kind: 'miniapp'; appId: string };
export type Source = Conversation | { kind: 'worker'; taskId: string };
/** First-version turn-over is strictly explicit and user-confirmed; automatic context-full rollover is intentionally omitted. */
export type TurnOverReason = 'manual';

/** Labels are short user-facing descriptions, never tool or model output. */
export interface AgentStatus {
  state: 'idle' | 'working' | 'background' | 'waiting' | 'failed' | 'stopped';
  label: string;
}

/** References issued by the host; dropping a file is not permission to overwrite it. */
export interface Attachment {
  id: string;
  name: string;
  kind: 'file' | 'image';
}
export interface FolderRef {
  id: string;
  name: string;
  kind: 'folder' | 'repository';
}
export interface Wish {
  text: string;
  attachments: readonly Attachment[];
  folders: readonly FolderRef[];
}

export type ArtifactKind = 'document' | 'table' | 'image' | 'file' | 'link';
export type ArtifactRole = 'deliverable' | 'evidence';
export type ArtifactFileStatus = 'available' | 'missing' | 'unavailable';

export interface ArtifactRef {
  id: string;
  title: string;
  kind?: ArtifactKind;
  role?: ArtifactRole;
  fileStatus?: ArtifactFileStatus;
  spaceId?: string;
  sessionId?: string;
  appId?: string;
}
interface TimedItem {
  id: string;
  at: Timestamp;
}

export type HistoryEntryKind = 'user' | 'reply' | 'report' | 'termination';
export type HistoryTerminationReason =
  'failed' | 'aborted' | 'interrupted' | 'no-reply';

/** History has its own allowlist, not a subset extracted from the live feed at runtime. */
export type HistoryEntry = TimedItem & {
  source: Conversation;
  segmentId: string;
  artifacts: readonly ArtifactRef[];
  /** Optional runtime/detail session locator for jumping back to the original session. */
  sessionId?: string;
  /** Optional project or Space identifier preventing cross-project mixing for same-name repos. */
  projectId?: string;
  /** Optional turn identifier within the originating session. */
  turnId?: string;
  /** Optional background task identifier associated with a report or terminated turn. */
  taskId?: string;
  /** Optional allowlist origin kind distinguishing user turns, replies, follow-up reports, and termination summaries. */
  entryKind?: HistoryEntryKind;
  /** Optional termination reason recorded when a turn ends without a final assistant reply. */
  terminationReason?: HistoryTerminationReason;
} & (
    | { role: 'user'; text: string }
    | { role: 'assistant'; phase: 'final'; text: string }
  );

export type HistorySearchScope = 'all' | 'bunny' | 'miniapp';

export interface HistorySearchOptions {
  readonly scope?: HistorySearchScope;
  readonly source?: Conversation;
  readonly appId?: string;
  readonly sessionId?: string;
  readonly segmentId?: string;
  readonly projectId?: string;
  readonly taskId?: string;
  readonly role?: 'user' | 'assistant';
  readonly entryKind?: HistoryEntryKind;
  readonly terminationReason?: HistoryTerminationReason;
  readonly since?: Timestamp;
  readonly until?: Timestamp;
  readonly hasArtifacts?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface HistoryLocationRef {
  readonly entryId: string;
  readonly source: Conversation;
  readonly segmentId: string;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly turnId?: string;
  readonly taskId?: string;
  readonly at: Timestamp;
}

export interface HistorySearchPage {
  readonly items: readonly HistoryEntry[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
  readonly totalMatched: number;
}

export interface HistoryEntryContext {
  readonly entry: HistoryEntry;
  readonly location: HistoryLocationRef;
  readonly before: readonly HistoryEntry[];
  readonly after: readonly HistoryEntry[];
}

export type ChatMessage = TimedItem &
  (
    | ({
        kind: 'user';
        attachmentRefs?: readonly import('./realtime-chat.js').AttachmentRef[];
      } & Wish)
    | {
        kind: 'assistant';
        phase: 'streaming' | 'final';
        text: string;
        artifacts: readonly ArtifactRef[];
      }
    | { kind: 'turn-over'; reason: TurnOverReason; previousSegmentId: string }
    | { kind: 'progress'; taskId: string }
    | { kind: 'request'; requestId: string }
    | {
        kind: 'notice';
        text: string;
        tone: 'info' | 'error';
        reportKind?: 'swarm';
      }
  );

export interface ChatState {
  /** Public handle for the current Shell conversation; missing on M1–M4 snapshots. */
  conversationId?: import('./realtime-chat.js').ConversationId;
  segmentId: string;
  /** Optional stable projectId pinned to this segment (aligned with Pure History projectId). */
  projectId?: string;
  status: AgentStatus;
  messages: readonly ChatMessage[];
}
export interface BunnyState extends ChatState {
  source: { kind: 'bunny' };
}
