import type { ChatMessage, Timestamp } from './conversation.js';
import type {
  ConversationId,
  SendConversationInput,
  SendConversationResult,
} from './realtime-chat.js';

export type CliPlanIntent =
  { readonly kind: 'plan-entry' } | { readonly kind: 'plan-exit' };
export type CliReviewRequest =
  | { readonly kind: 'uncommitted'; readonly includeUntracked: boolean }
  | { readonly kind: 'base'; readonly ref: string }
  | { readonly kind: 'commit'; readonly ref: string }
  | { readonly kind: 'custom'; readonly instructions: string };
/** Commands that initiate a turn go through the typed send path, not a shell command. */
export type CliChatSendInput = SendConversationInput &
  (
    | { readonly clientIntent: CliPlanIntent; readonly reviewRequest?: never }
    | {
        readonly reviewRequest: CliReviewRequest;
        readonly clientIntent?: never;
      }
    | { readonly clientIntent?: never; readonly reviewRequest?: never }
  );
export interface CliPlanState {
  readonly available: boolean;
  readonly active: boolean;
  readonly latestReview?: {
    readonly requestId: string;
    readonly status: 'pending' | 'answered' | 'dismissed';
  };
}
export interface CliGoalInput {
  readonly objective: string;
  readonly tokenBudget?: number;
}
export interface CliGoal extends CliGoalInput {
  readonly id: string;
  readonly state: 'active' | 'paused' | 'completed' | 'budget-exhausted';
  readonly tokensUsed?: number;
}
export interface CliGoalPatch {
  readonly objective?: string;
  readonly tokenBudget?: number | null;
  readonly state?: 'active' | 'paused';
}
export interface CliUsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  /** Omit if not priced; unknown is not zero. */
  readonly costUsd?: number;
}
export interface CliUsageSummary {
  readonly totals: CliUsageTotals;
  readonly byModel: readonly (CliUsageTotals & {
    readonly providerId: string;
    readonly modelId: string;
  })[];
  readonly outputTokensPerSecond?: number;
  readonly quota?: {
    readonly remaining: number;
    readonly unit: string;
    readonly resetsAt?: Timestamp;
  };
}

/** Shell-issued IDs for user-visible sessions only. Private service sessions are filtered server-side. */
export interface CliSession {
  readonly id: ConversationId;
  readonly title: string;
  readonly updatedAt: Timestamp;
  readonly archived: boolean;
}
export interface CliSessionTree {
  readonly session: CliSession;
  readonly children: readonly CliSessionTree[];
}
export interface CliSessionListQuery {
  readonly q?: string;
  readonly includeArchived?: boolean;
  readonly cursor?: string;
}
export interface CliSessionList {
  readonly sessions: readonly CliSession[];
  readonly nextCursor?: string;
}
export interface CliSessionForkInput {
  readonly messageId?: string;
  readonly isolateWorktree?: boolean;
}
export interface CliSessionRewindInput {
  readonly messageId: string;
  readonly includeFileChanges: boolean;
}
export interface CliRewindPreview {
  readonly previewId: string;
  readonly expiresAt: Timestamp;
  readonly messagesAffected: number;
  readonly files: readonly {
    readonly id: string;
    readonly label: string;
    readonly state: 'ready' | 'conflict' | 'unavailable';
  }[];
}
export type CliRewindResult =
  | { readonly status: 'applied' }
  | {
      readonly status: 'rejected';
      readonly reason: 'stale' | 'conflict' | 'unsupported';
    };
export interface CliBtwInput {
  readonly text: string;
  readonly requestId: string;
}
export interface CliBtwResult {
  readonly id: string;
  readonly state: 'accepted' | 'running' | 'finished' | 'cancelled' | 'failed';
  readonly text?: string;
}
export interface CliChatFlagState {
  readonly configured: boolean;
  readonly effective: boolean;
  readonly applies: 'now' | 'next-context';
}
export type CliChatFlag = 'ptc' | 'promptSuggestion';
export interface CliSlashCommand {
  readonly id: string;
  readonly name: string;
  /** For example /cost aliases /usage, not a separate usage source. */
  readonly aliases: readonly string[];
  readonly source: 'builtin' | 'skill' | 'bunny';
  readonly description: string;
  readonly availability: 'available' | 'unavailable';
  readonly unavailableReason?: string;
}
export type CliCommandResult =
  | { readonly status: 'handled' }
  | {
      readonly status: 'rejected';
      readonly reason:
        | 'not-available'
        | 'invalid-arguments'
        | 'confirmation-required';
    }
  | {
      readonly status: 'open-panel';
      readonly panel:
        | 'account'
        | 'security'
        | 'extensions'
        | 'sessions'
        | 'tasks'
        | 'usage';
    };

export interface CliChatBridge {
  send(
    conversationId: ConversationId,
    input: CliChatSendInput,
  ): Promise<SendConversationResult>;
  getPlan(conversationId: ConversationId): Promise<CliPlanState>;
  getGoal(
    conversationId: ConversationId,
  ): Promise<{ readonly enabled: boolean; readonly goal?: CliGoal }>;
  createGoal(
    conversationId: ConversationId,
    input: CliGoalInput,
  ): Promise<CliGoal>;
  updateGoal(
    conversationId: ConversationId,
    goalId: string,
    input: CliGoalPatch,
  ): Promise<CliGoal>;
  deleteGoal(conversationId: ConversationId, goalId: string): Promise<void>;
  getUsage(conversationId: ConversationId): Promise<CliUsageSummary>;
  listSessions(query?: CliSessionListQuery): Promise<CliSessionList>;
  getSessionTree(id: ConversationId): Promise<CliSessionTree>;
  readSession(id: ConversationId): Promise<readonly ChatMessage[]>;
  updateSession(
    id: ConversationId,
    patch: { readonly title?: string; readonly archived?: boolean },
  ): Promise<CliSession>;
  forkSession(
    id: ConversationId,
    input: CliSessionForkInput,
  ): Promise<CliSession>;
  previewRewind(
    id: ConversationId,
    input: CliSessionRewindInput,
  ): Promise<CliRewindPreview>;
  /** Preview handle binds session, revision, rewind point and file scope; revalidate before applying. */
  rewindSession(
    id: ConversationId,
    previewId: string,
  ): Promise<CliRewindResult>;
  editMessage(
    id: ConversationId,
    messageId: string,
    text: string,
  ): Promise<void>;
  askBtw(id: ConversationId, input: CliBtwInput): Promise<CliBtwResult>;
  getBtw(id: ConversationId, btwId: string): Promise<CliBtwResult>;
  getFlag(flag: CliChatFlag): Promise<CliChatFlagState>;
  setFlag(flag: CliChatFlag, enabled: boolean): Promise<CliChatFlagState>;
  listCommands(
    conversationId: ConversationId,
  ): Promise<readonly CliSlashCommand[]>;
  executeCommand(
    conversationId: ConversationId,
    input: { readonly commandId: string; readonly args: string },
  ): Promise<CliCommandResult>;
}
