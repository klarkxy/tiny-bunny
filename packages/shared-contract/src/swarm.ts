import type { Timestamp } from './conversation.js'

export type SwarmStatus = 'active' | 'finished' | 'archived'
export type SwarmCoordinatorMode = 'fork' | 'attach'
export type SwarmMemberRole = 'swarm-coordinator' | 'swarm-worker' | 'swarm-readonly'
export type SwarmMemberState = 'waiting' | 'working' | 'stopped' | 'killed'
export type SwarmStopReason = 'restart' | 'manual' | 'failure' | null
export type SwarmWorkspaceKind = 'inherit' | 'share' | 'branch'
export type SwarmWorkspaceAccess = 'read' | 'write'
export type SwarmWorkspaceLifecycle = 'active' | 'retained' | 'cleaned'
export type SwarmMessageKind = 'brief' | 'post' | 'system' | 'decision' | 'finish'
export type SwarmDeliveryMode = 'wake' | 'steer'
export type SwarmDeliveryState = 'pending' | 'dispatched' | 'completed' | 'failed' | 'canceled'

export interface SwarmWorkspace {
  readonly id: string
  readonly swarmId: string
  readonly kind: SwarmWorkspaceKind
  readonly path: string
  readonly sourceWorkspaceId?: string
  readonly baseRevision?: string
  readonly branch?: string
  readonly lifecycle: SwarmWorkspaceLifecycle
  /** True when a share worktree has uncommitted working-tree modifications or untracked files. */
  readonly dirty?: boolean
  /** Count of commits ahead of `baseRevision` on a share worktree. */
  readonly unmergedCommits?: number
  /** Human-readable explanation when a workspace is retained after member termination. */
  readonly retainReason?: string
  /** True when Core allows cleanup (for `share` worktrees once no active member owns it). */
  readonly canCleanup: boolean
  readonly createdAt: Timestamp
  readonly updatedAt: Timestamp
}

export interface SwarmMember {
  readonly id: string
  readonly swarmId: string
  readonly name: string
  readonly role: SwarmMemberRole
  readonly brief: string
  readonly parentMemberId?: string
  readonly groupId?: string
  readonly generation: number
  /** Effective source-qualified model (`<providerId>/<modelId>`), when resolved. */
  readonly model?: string
  readonly workspaceId: string
  readonly workspaceKind: SwarmWorkspaceKind
  readonly workspacePath?: string
  readonly workspaceBranch?: string
  readonly workspaceLifecycle?: SwarmWorkspaceLifecycle
  readonly access: SwarmWorkspaceAccess
  readonly state: SwarmMemberState
  readonly stopReason: SwarmStopReason
  readonly activeTurnId?: string
  readonly lastError?: string
  /** Projected count of pending permission/question cards from this member's session. */
  readonly pendingApprovals: number
  /** Projected count of pending deliveries waiting in Core's Inbox for this member. */
  readonly queuedDeliveries: number
  readonly createdAt: Timestamp
  readonly updatedAt: Timestamp
}

export interface SwarmMessage {
  readonly id: string
  readonly swarmId: string
  readonly seq: number
  readonly authorMemberId?: string
  readonly authorName: string
  readonly kind: SwarmMessageKind
  readonly mentions: readonly string[]
  readonly body: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly createdAt: Timestamp
}

export interface SwarmMemberCounts {
  readonly total: number
  readonly working: number
  readonly waiting: number
  readonly stopped: number
  readonly killed: number
}

export interface SwarmSummary {
  readonly id: string
  readonly title: string
  readonly goal: string
  readonly coordinatorMemberId: string
  readonly coordinatorMode: SwarmCoordinatorMode
  readonly sourceConversationId?: string
  readonly rootWorkspacePath: string
  readonly status: SwarmStatus
  readonly summary?: string
  readonly memberCounts: SwarmMemberCounts
  readonly pendingApprovals: number
  readonly lastSeq: number
  readonly members: readonly SwarmMember[]
  readonly createdAt: Timestamp
  readonly updatedAt: Timestamp
}

export interface SwarmDetail extends SwarmSummary {
  readonly workspaces: readonly SwarmWorkspace[]
  readonly messages: readonly SwarmMessage[]
  readonly pendingDeliveryCount: number
}

export interface SwarmMemberToolCall {
  readonly id: string
  readonly name: string
  readonly inputSummary?: string
  readonly outputSummary?: string
  readonly status: 'running' | 'ok' | 'error'
}

export interface SwarmMemberMessage {
  readonly id: string
  readonly at: Timestamp
  readonly role: 'user' | 'assistant' | 'system' | 'tool'
  readonly text: string
  readonly toolCalls?: readonly SwarmMemberToolCall[]
}

export interface SwarmStartInput {
  readonly goal: string
  readonly title?: string
  /** Public conversation handle (`"bunny"` or `"session:<hex>"`); Bunny defaults to two-phase fork. */
  readonly sourceConversationId?: string
  /** Optional explicit runtime session id (trusted Core/verification callers). */
  readonly sourceSessionId?: string
  readonly coordinatorMode?: SwarmCoordinatorMode
  readonly workspacePath?: string
  readonly model?: string
}

export interface SwarmPostMessageInput {
  readonly text: string
  readonly mentions?: readonly string[]
  readonly kind?: Extract<SwarmMessageKind, 'post' | 'decision' | 'system'>
  readonly urgent?: boolean
}

export interface SwarmAddMemberInput {
  readonly name: string
  readonly brief: string
  readonly role?: 'worker' | 'readonly' | SwarmMemberRole
  readonly fork?: string
  readonly workspace?: SwarmWorkspaceKind
  readonly access?: SwarmWorkspaceAccess
  readonly model?: string
  readonly tasks?: readonly string[]
  readonly n?: number
}

export interface SwarmAddMemberResult {
  readonly swarm: SwarmDetail
  readonly members: readonly SwarmMember[]
}

export interface SwarmMemberChatInput {
  readonly text: string
  readonly urgent?: boolean
}

export interface SwarmMemberModelInput {
  /** Qualified `<providerId>/<modelId>` string (or pass `providerId` + `modelId` separately). */
  readonly model?: string
  readonly providerId?: string
  readonly modelId?: string
  readonly variant?: string
  readonly effort?: string
}

export interface SwarmMemberModelResult {
  readonly member: SwarmMember
  readonly effectiveModel: string
}

export interface SwarmFinishInput {
  readonly summary?: string
  readonly deliverables?: readonly string[]
}

export interface SwarmWorkspaceCleanupInput {
  readonly force?: boolean
}

export interface SwarmWorkspaceCleanupResult {
  readonly workspace: SwarmWorkspace
  readonly removed: boolean
}

/** Narrow Swarm preload bridge exposed as `bunny.swarm` on `BunnyBridge`. */
export interface SwarmBridge {
  list(): Promise<readonly SwarmSummary[]>
  start(input: SwarmStartInput): Promise<SwarmDetail>
  get(swarmId: string): Promise<SwarmDetail>
  postMessage(swarmId: string, input: SwarmPostMessageInput): Promise<SwarmMessage>
  addMembers(swarmId: string, input: SwarmAddMemberInput): Promise<SwarmAddMemberResult>
  getMemberMessages(swarmId: string, memberId: string): Promise<readonly SwarmMemberMessage[]>
  chatMember(swarmId: string, memberId: string, input: SwarmMemberChatInput): Promise<SwarmMember>
  switchMemberModel(
    swarmId: string,
    memberId: string,
    input: SwarmMemberModelInput,
  ): Promise<SwarmMemberModelResult>
  stopMember(swarmId: string, memberId: string): Promise<SwarmMember>
  killMember(swarmId: string, memberId: string): Promise<SwarmDetail>
  finish(swarmId: string, input?: SwarmFinishInput): Promise<SwarmDetail>
  cleanupWorkspace(
    swarmId: string,
    workspaceId: string,
    input?: SwarmWorkspaceCleanupInput,
  ): Promise<SwarmWorkspaceCleanupResult>
}
