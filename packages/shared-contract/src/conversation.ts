export type Timestamp = string; // ISO 8601 with offset
export type Conversation =
  { kind: 'bunny' } | { kind: 'miniapp'; appId: string };
export type Source = Conversation | { kind: 'worker'; taskId: string };
export type TurnOverReason = 'manual' | 'automatic';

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

export interface ArtifactRef {
  id: string;
  title: string;
}
interface TimedItem {
  id: string;
  at: Timestamp;
}

/** History has its own allowlist, not a subset extracted from the live feed at runtime. */
export type HistoryEntry = TimedItem & {
  source: Conversation;
  segmentId: string;
  artifacts: readonly ArtifactRef[];
} & (
    | { role: 'user'; text: string }
    | { role: 'assistant'; phase: 'final'; text: string }
  );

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
    | { kind: 'notice'; text: string; tone: 'info' | 'error' }
  );

export interface ChatState {
  /** Public handle for the current Shell conversation; missing on M1–M4 snapshots. */
  conversationId?: import('./realtime-chat.js').ConversationId;
  segmentId: string;
  status: AgentStatus;
  messages: readonly ChatMessage[];
}
export interface BunnyState extends ChatState {
  source: { kind: 'bunny' };
}
