import type { FolderRef, Timestamp } from './conversation.js';
import type { Cursor, EventSubscription } from './events.js';

/** Public Shell handle for the Bunny or App-detail conversation, never an upstream session ID. */
export type ConversationId = string;

/** Host-issued metadata, not a local path or a grant to access the source folder. */
export interface AttachmentRef {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly kind: 'image' | 'video' | 'file';
}

export type DeliveryMode = 'send' | 'steer' | 'enqueue';
export interface ComposerInput {
  readonly text: string;
  /** Core resolves owned IDs and revalidates media; client metadata is display-only. */
  readonly attachments: readonly AttachmentRef[];
  readonly folders: readonly FolderRef[];
}
export interface SendConversationInput extends ComposerInput {
  /** Opaque client request ID; Core deduplicates replay in this conversation and rejects conflicting reuse. */
  readonly requestId: string;
  /** Defaults to send (idle only); busy plain sends never abort or get silently converted. */
  readonly deliveryMode?: DeliveryMode;
}
export type SendConversationResult =
  | { readonly deliveryMode: 'send' | 'steer'; readonly requestId: string }
  | {
      readonly deliveryMode: 'enqueue';
      readonly requestId: string;
      readonly message: QueuedMessage;
    };

export interface QueuedMessage extends ComposerInput {
  readonly id: string;
  readonly enqueuedAt: Timestamp;
}
/** Render in array order. Return the latest snapshot on read and after each successful edit. */
export interface ConversationQueue {
  readonly conversationId: ConversationId;
  readonly revision: string;
  readonly messages: readonly QueuedMessage[];
}
export interface UpdateQueuedMessageInput {
  readonly expectedRevision: string;
  readonly content: ComposerInput;
}
export interface ReorderQueuedMessagesInput {
  readonly expectedRevision: string;
  /** A complete permutation of the pending IDs; reject stale membership, including auto-dequeue. */
  readonly messageIds: readonly string[];
}
export interface DeleteQueuedMessageInput {
  readonly expectedRevision: string;
}

export interface ConversationQueueEvent {
  readonly type: 'queue.changed';
  readonly cursor: Cursor;
  readonly at: Timestamp;
  readonly queue: ConversationQueue;
}

export interface CompactionInput {
  readonly customInstructions?: string;
}
export type CompactionResult =
  | {
      readonly status: 'compacted';
      readonly beforeTokens?: number;
      readonly afterTokens?: number;
    }
  | { readonly status: 'not-needed' }
  | {
      readonly status: 'failed';
      readonly code: 'busy' | 'runtime-unavailable' | 'compaction-failed';
    };

export interface TurnOverConfirmation {
  readonly conversationId: ConversationId;
  readonly segmentId: string;
  /** Single-use, expiring Core receipt bound to this conversation and segment. */
  readonly confirmationId: string;
  readonly expiresAt: Timestamp;
}
export interface ConfirmTurnOverInput {
  readonly confirmationId: string;
}
export type TurnOverResult =
  | {
      readonly status: 'turned-over';
      readonly previousSegmentId: string;
      readonly segmentId: string;
    }
  | {
      readonly status: 'failed';
      readonly code:
        | 'confirmation-expired'
        | 'stale-segment'
        | 'busy'
        | 'runtime-unavailable'
        | 'reset-failed';
      /** Existing context and draft/queue remain recoverable. No segment.changed on failure. */
      readonly preservedSegmentId: string;
    };

/** Additive capability; older preload implementations need not provide it. */
export interface RealtimeChatBridge {
  pickAttachments(): Promise<readonly AttachmentRef[]>;
  /** Consumes only a recent trusted OS drop captured in preload, never caller-supplied paths. */
  takeDroppedAttachments(): Promise<readonly AttachmentRef[]>;
  send(
    conversationId: ConversationId,
    input: SendConversationInput,
  ): Promise<SendConversationResult>;
  listQueue(conversationId: ConversationId): Promise<ConversationQueue>;
  subscribeQueue(
    conversationId: ConversationId,
    options: EventSubscription,
    onEvent: (event: ConversationQueueEvent) => void,
  ): () => void;
  updateQueuedMessage(
    conversationId: ConversationId,
    messageId: string,
    input: UpdateQueuedMessageInput,
  ): Promise<ConversationQueue>;
  reorderQueuedMessages(
    conversationId: ConversationId,
    input: ReorderQueuedMessagesInput,
  ): Promise<ConversationQueue>;
  deleteQueuedMessage(
    conversationId: ConversationId,
    messageId: string,
    input: DeleteQueuedMessageInput,
  ): Promise<ConversationQueue>;
  /** Stop only the active turn; leave other conversations and pending queue entries alone. */
  stopCurrent(conversationId: ConversationId): Promise<void>;
  stopTask(taskId: string): Promise<void>;
  /** Stop all running turns/tasks; this is not a queue deletion operation. */
  stopAll(): Promise<void>;
  compactConversation(
    conversationId: ConversationId,
    customInstructions?: string,
  ): Promise<CompactionResult>;
  prepareTurnOver(
    conversationId: ConversationId,
  ): Promise<TurnOverConfirmation>;
  /** Commit only after explicit user confirmation of the prepared segment. */
  turnOver(
    conversationId: ConversationId,
    input: ConfirmTurnOverInput,
  ): Promise<TurnOverResult>;
}
