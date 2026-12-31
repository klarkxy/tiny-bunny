import type { PermissionReply, SwarmCardMeta } from './cards.js';
import type { Timestamp } from './conversation.js';
import type { Cursor } from './events.js';
import type { WorkerAccessMode } from './workers.js';

export type SwarmMode = 'direct-worker' | 'team';

export type SwarmStatus = 'active' | 'completed' | 'stopped' | 'failed';

export type SwarmMemberRole =
  'coordinator' | 'worker' | 'verifier' | 'readonly';

export type SwarmMemberState =
  'pending' | 'working' | 'waiting' | 'stopped' | 'killed';

export type SwarmStopReason =
  'restart' | 'manual' | 'failure' | 'completed' | 'limit' | null;

export interface SwarmLimits {
  readonly maxTurns: number;
  readonly maxMembers: number;
  readonly maxStallNudges: number;
  readonly maxBodyChars: number;
}

export type SwarmLimitsOverride = Partial<SwarmLimits>;

export type SwarmWorkspaceKind = 'inherit' | 'share';

export type SwarmWorkspaceLifecycle = 'active' | 'retained' | 'cleaned';

export type SwarmMessageKind =
  'brief' | 'post' | 'system' | 'decision' | 'finish';

export type SwarmDeliveryState =
  'pending' | 'dispatched' | 'delivered' | 'canceled';

export type SwarmDecisionState =
  'pending' | 'answered' | 'denied' | 'canceled' | 'expired';

export type SwarmBackendKind =
  'builtin' | 'external-acp' | 'external-native' | 'external-cli';

export type SwarmPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface SwarmRecord {
  readonly id: string;
  readonly mode: SwarmMode;
  readonly title: string;
  readonly goal: string;
  readonly status: SwarmStatus;
  readonly stopReason?: SwarmStopReason;
  readonly limits?: SwarmLimits;
  readonly turnCount?: number;
  readonly stallNudgeCount?: number;
  readonly coordinatorMemberId?: string;
  readonly sourceConversationId: string;
  readonly rootWorkspacePath: string;
  readonly summary?: string;
  readonly reflowedAt?: Timestamp;
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
}

export interface SwarmMemberRecord {
  readonly id: string;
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
  readonly access: WorkerAccessMode;
  readonly workspaceKind: SwarmWorkspaceKind;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly baseRevision?: string;
  readonly workspaceLifecycle: SwarmWorkspaceLifecycle;
  readonly state: SwarmMemberState;
  readonly stopReason: SwarmStopReason;
  readonly generation: number;
  readonly runtimeSessionId?: string;
  readonly activeRunId?: string;
  readonly queuePosition?: number;
  readonly blockedBy?: readonly string[];
  readonly lastOutput?: string;
  readonly lastError?: string;
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
}

export interface SwarmMessage {
  readonly id: string;
  readonly swarmId: string;
  readonly seq: number;
  /** Strictly populated by Core from authenticated member/user/system identity (anti-spoofing). */
  readonly author: string;
  readonly authorMemberId?: string;
  readonly authorType: 'user' | 'system' | 'member';
  readonly kind: SwarmMessageKind;
  readonly mentions: readonly string[];
  readonly body: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: Timestamp;
}

export interface SwarmDecisionRecord {
  readonly id: string;
  readonly swarmId: string;
  readonly memberId: string;
  readonly memberName: string;
  readonly swarmMeta: SwarmCardMeta;
  readonly requestId: string;
  readonly toolName: string;
  readonly target: string;
  readonly action: string;
  readonly reason?: string;
  readonly items?: readonly string[];
  readonly state: SwarmDecisionState;
  /** Strictly `'allow-once' | 'deny'` (never silent `allowAlways`). */
  readonly reply?: PermissionReply;
  readonly resolutionReason?: string;
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
  readonly resolvedAt?: Timestamp;
}

export interface SwarmMemberCounts {
  readonly total: number;
  readonly pending: number;
  readonly working: number;
  readonly waiting: number;
  readonly stopped: number;
  readonly killed: number;
}

export interface SwarmSummary extends SwarmRecord {
  readonly memberCounts: SwarmMemberCounts;
  readonly pendingDecisions: number;
  readonly lastSeq: number;
  readonly members: readonly SwarmMemberRecord[];
}

export interface SwarmSnapshot {
  readonly swarm: SwarmRecord;
  readonly members: readonly SwarmMemberRecord[];
  readonly messages: readonly SwarmMessage[];
  readonly decisions: readonly SwarmDecisionRecord[];
  readonly memberCounts: SwarmMemberCounts;
  readonly pendingDecisions: number;
  readonly lastSeq: number;
}

export interface SwarmStartInput {
  readonly mode?: SwarmMode;
  readonly goal: string;
  readonly title?: string;
  readonly sourceConversationId?: string;
  readonly workspacePath?: string;
  readonly profileId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly variant?: string;
  readonly access?: WorkerAccessMode;
  readonly workspace?: SwarmWorkspaceKind;
  readonly priority?: SwarmPriority;
  readonly workerName?: string;
  readonly limits?: SwarmLimitsOverride;
}

export interface SwarmFinishInput {
  readonly summary?: string;
}

export interface SwarmAddMemberInput {
  readonly name: string;
  readonly brief: string;
  readonly role?: SwarmMemberRole;
  readonly profileId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly variant?: string;
  readonly access?: WorkerAccessMode;
  readonly workspace?: SwarmWorkspaceKind;
  readonly priority?: SwarmPriority;
  readonly parentMemberId?: string;
  readonly tasks?: readonly string[];
  readonly n?: number;
}

export interface SwarmAddMemberResult {
  readonly swarm: SwarmSnapshot;
  readonly members: readonly SwarmMemberRecord[];
}

export interface SwarmPostMessageInput {
  readonly text: string;
  readonly mentions?: readonly string[];
  readonly kind?: Extract<SwarmMessageKind, 'post' | 'decision' | 'system'>;
}

export interface SwarmSwitchModelInput {
  readonly profileId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly variant?: string;
}

export interface SwarmDecisionResolveInput {
  readonly reply: PermissionReply;
}

export interface SwarmMessagesQuery {
  readonly since?: number;
  readonly limit?: number;
}

export interface SwarmDeleteResult {
  readonly deleted: true;
  readonly swarmId: string;
  readonly retainedWorktrees: readonly string[];
}

/**
 * Swarm-scoped SSE event union. Exported separately from `CoreEvent` to preserve
 * Renderer's exhaustive `applyCoreEvent` switch until Wave 3 UI wiring.
 */
export type SwarmCoreEvent = {
  readonly cursor: Cursor;
  readonly at: Timestamp;
} & (
  | { readonly type: 'swarm.created'; readonly swarm: SwarmRecord }
  | { readonly type: 'swarm.updated'; readonly swarm: SwarmRecord }
  | { readonly type: 'swarm.deleted'; readonly swarmId: string }
  | {
      readonly type: 'swarm.member.updated';
      readonly member: SwarmMemberRecord;
    }
  | { readonly type: 'swarm.message.posted'; readonly message: SwarmMessage }
  | {
      readonly type: 'swarm.decision.created';
      readonly decision: SwarmDecisionRecord;
    }
  | {
      readonly type: 'swarm.decision.resolved';
      readonly decision: SwarmDecisionRecord;
    }
  | {
      readonly type: 'swarm.monitor.alert';
      readonly swarmId: string;
      readonly reason: 'ping-pong' | 'stall' | 'scheduler-error';
      readonly detail: string;
    }
);
