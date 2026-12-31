import type { InlineCard } from './cards.js';
import type {
  AgentStatus,
  ChatMessage,
  Conversation,
  Source,
  Timestamp,
  TurnOverReason,
} from './conversation.js';
import type { SwarmCoreEvent } from './swarm.js';
import type { WorkerCoreEvent } from './workers.js';
import type { LibraryItem, MiniApp, Task } from './workspace.js';

/** Opaque resume position, not a numeric sequence. Replay starts after the last applied cursor. */
export type Cursor = string;
export interface EventSubscription {
  afterCursor?: Cursor;
}

export type CoreResyncReason =
  'cursor-expired' | 'cursor-resync-required' | 'core-instance-changed';

export interface CoreResyncRequiredEvent {
  readonly type: 'resync-required';
  readonly reason: CoreResyncReason;
  readonly at: Timestamp;
  readonly statusCode?: number;
  readonly lastCursor?: Cursor;
}

/** Only displayable deltas and fully projected records cross the IPC boundary. */
export type CoreEvent =
  | {
      cursor?: Cursor;
      at: Timestamp;
      type: 'message.delta';
      source: Conversation;
      segmentId: string;
      messageId: string;
      text: string;
    }
  | ({ cursor: Cursor; at: Timestamp } & (
      | {
          type: 'message.upsert';
          source: Source;
          segmentId: string;
          message: ChatMessage;
        }
      | { type: 'status.changed'; source: Conversation; status: AgentStatus }
      | {
          type: 'segment.changed';
          source: Conversation;
          previousSegmentId: string;
          segmentId: string;
          reason: TurnOverReason;
        }
      | { type: 'task.changed'; task: Task }
      | { type: 'library.added'; item: LibraryItem }
      | { type: 'card.changed'; card: InlineCard }
      | { type: 'miniapp.changed'; app: MiniApp }
      | {
          type: 'composer.draft.appended';
          conversationId: string;
          text: string;
        }
      | {
          type: 'notice.changed';
          notice: import('./workspace.js').BackgroundNotice;
        }
      | { type: 'notice.read'; noticeId: string }
    ))
  | WorkerCoreEvent
  | SwarmCoreEvent;

export type { SwarmCoreEvent } from './swarm.js';
export type { WorkerCoreEvent } from './workers.js';
