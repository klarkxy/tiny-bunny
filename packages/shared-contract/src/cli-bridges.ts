import type { ConversationId } from './realtime-chat.js';
import type { ModelRef } from './settings.js';

/** Only opaque, visible Shell conversation handles cross IPC; Core rechecks ownership on every call. */
export type CliCronSessionTarget =
  | { readonly mode: 'new' }
  | { readonly mode: 'sessionId'; readonly sessionId: ConversationId };
export type CliCronSchedule =
  | { readonly kind: 'once'; readonly runAtMs: number }
  | {
      readonly kind: 'recurring';
      readonly expression: string;
      readonly timezone: string;
      readonly maxRuns?: number;
    };
export interface CliCronInput {
  readonly name: string;
  readonly prompt: string;
  readonly schedule: CliCronSchedule;
  readonly sessionTarget: CliCronSessionTarget;
  /** A fresh-session override; on update, omission preserves it and null clears it. */
  readonly model?: ModelRef | null;
  readonly enabled?: boolean;
}
export interface CliCronDefinition extends CliCronInput {
  readonly cronId: string;
  readonly enabled: boolean;
  readonly nextRunAtMs?: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly consumedAtMs?: number;
}
export type CliCronRunStatus = 'pending' | 'delivered' | 'failed';
/** Delivery to the runtime is not evidence that the requested work finished. */
export type CliCronRun = {
  readonly runId: string;
  readonly cronId: string;
  readonly triggerSource: 'manual' | 'scheduled';
  readonly sessionId?: ConversationId;
  readonly createdAtMs: number;
} & (
  | { readonly status: 'pending' }
  | { readonly status: 'delivered'; readonly deliveredAtMs?: number }
  | {
      readonly status: 'failed';
      readonly failedAtMs?: number;
      readonly errorCode?: string;
    }
);
export interface CliCronPageQuery {
  readonly cursor?: string;
  readonly limit?: number;
}
export interface CliCronPage<T> {
  readonly items: readonly T[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export type CliHookScope = 'user' | 'project';
export type CliHookScopeRef =
  | { readonly scope: 'user'; readonly folderId?: never }
  | { readonly scope: 'project'; readonly folderId: string };
export interface CliHookEntry {
  readonly hookId: string;
  readonly name?: string;
  readonly event: string;
  readonly enabled: boolean;
  readonly timeoutSeconds?: number;
  readonly errorCode?: string;
}
export type CliHookList = CliHookScopeRef & {
  readonly revision: string;
  readonly enabled: boolean;
  readonly hooks: readonly CliHookEntry[];
  readonly errorCode?: 'LOCAL_HOOK_CONFIG_INVALID';
};
/** Main issues a single-use TTL handle bound to sender, scope, grant, operation, hook and revision. */
export interface CliHookEdit {
  readonly editId: string;
  readonly expiresAtMs: number;
}
export type CliHookMutation = CliHookScopeRef & {
  readonly expectedRevision: string;
};
export type CliHookCreate = CliHookMutation & { readonly edit: CliHookEdit };
export type CliHookUpdate = CliHookCreate & { readonly hookId: string };
export type CliHookDelete = CliHookMutation & { readonly hookId: string };
export type CliHookScopeToggle = CliHookMutation & {
  readonly enabled: boolean;
};
export type CliHookToggle = CliHookScopeToggle & { readonly hookId: string };

/** Core must normalize and confine relative paths, redact patch content, and cap both bytes and files. */
export interface CliDiffFile {
  readonly relativePath: string;
  readonly kind: 'added' | 'modified' | 'deleted' | 'renamed' | 'unknown';
  readonly additions?: number;
  readonly deletions?: number;
  readonly patch?: string;
  readonly truncated: boolean;
}
export interface CliSessionDiff {
  readonly files: readonly CliDiffFile[];
  readonly truncated: boolean;
}
export type CliTurnDiffSelector =
  | {
      readonly turnId: string;
      readonly assistantMessageId?: never;
      readonly changeSetId?: never;
    }
  | {
      readonly assistantMessageId: string;
      readonly turnId?: never;
      readonly changeSetId?: never;
    }
  | {
      readonly changeSetId: string;
      readonly turnId?: never;
      readonly assistantMessageId?: never;
    };
export interface CliTurnDiff extends CliSessionDiff {
  readonly changeSetId?: string;
  readonly canUndo: boolean;
  readonly canReapply: boolean;
}
/** Mutations target an inspected change set, never a caller-supplied path or patch. */
export type CliTurnDiffMutationResult =
  | { readonly success: true; readonly turnDiff?: CliTurnDiff }
  | {
      readonly success: false;
      readonly code: 'conflict' | 'not-found' | 'unavailable' | 'failed';
    };

export type CliMemoryRole = 'bunny' | 'planner' | 'worker';
export interface CliMemoryConfig {
  readonly legacy: { readonly enabled: boolean; readonly proactive: boolean };
  readonly v2: {
    readonly enabled: boolean;
    readonly writeEnabled: boolean;
    readonly recallEnabled: boolean;
  };
  readonly bunny: { readonly enabled: boolean };
}
/** Only verified capture → merge → recall warrants active. Status is read-only. */
export interface CliMemoryState extends CliMemoryConfig {
  readonly v2: CliMemoryConfig['v2'] & {
    readonly runtimeStatus: 'configurable-only' | 'active' | 'unavailable';
  };
}
export type CliMemoryChange = {
  readonly [K in keyof CliMemoryConfig]?: Partial<CliMemoryConfig[K]>;
};
export interface CliMemoryProfile {
  readonly content: string;
}
/** Role-bound topic handle, never a filename; MiniApp/private agents have no public role. */
export interface CliMemoryTopic {
  readonly topicId: string;
  readonly name: string;
  readonly description?: string;
}
export interface CliMemoryTopicDetail extends CliMemoryTopic {
  readonly content: string;
}

/** No host paths, free-form logs, commands, underlying session IDs or network targets. */
export interface CliSandboxViolation {
  readonly sequence: number;
  readonly timestampMs: number;
  readonly operation:
    | 'delete_denied'
    | 'write_denied'
    | 'read_denied'
    | 'network_denied'
    | 'local_access_denied'
    | 'unknown';
  readonly source: 'profile' | 'proxy' | 'backend' | 'runtime';
  readonly target:
    | 'workspace'
    | 'git'
    | 'runtime-data'
    | 'session-temp'
    | 'filesystem-other'
    | 'network'
    | 'local-service'
    | 'unknown';
  readonly withinInvocationRoots?: boolean;
}

/** P1 cliExtensions.probeMcpServer and cliSecurity.getSandbox/configureSandbox remain the only entry points. */
export interface CliBridgesBridge {
  listCronDefinitions(
    query?: CliCronPageQuery,
  ): Promise<CliCronPage<CliCronDefinition>>;
  getCronDefinition(cronId: string): Promise<CliCronDefinition>;
  createCronDefinition(input: CliCronInput): Promise<CliCronDefinition>;
  updateCronDefinition(
    cronId: string,
    input: Partial<CliCronInput>,
  ): Promise<CliCronDefinition>;
  deleteCronDefinition(cronId: string): Promise<void>;
  setCronEnabled(cronId: string, enabled: boolean): Promise<CliCronDefinition>;
  /** Reuse the same request ID when retrying the same manual run. */
  triggerCronRun(cronId: string, requestId: string): Promise<CliCronRun>;
  listCronRuns(
    cronId: string,
    query?: CliCronPageQuery,
  ): Promise<CliCronPage<CliCronRun>>;

  listHooks(ref: CliHookScopeRef): Promise<CliHookList>;
  /** Reject missing/revoked project grants and user-scope folder IDs; cancel returns undefined. */
  beginHookEdit(
    scope: CliHookScope,
    hookId?: string,
    folderId?: string,
  ): Promise<CliHookEdit | undefined>;
  createHook(
    input: CliHookCreate,
  ): Promise<CliHookList & { readonly hookId: string }>;
  updateHook(
    input: CliHookUpdate,
  ): Promise<CliHookList & { readonly hookId: string }>;
  deleteHook(input: CliHookDelete): Promise<CliHookList>;
  setHookEnabled(input: CliHookToggle): Promise<CliHookList>;
  setHookScopeEnabled(input: CliHookScopeToggle): Promise<CliHookList>;

  getSessionDiff(
    id: ConversationId,
    messageId?: string,
  ): Promise<CliSessionDiff>;
  getTurnDiff(
    id: ConversationId,
    selector: CliTurnDiffSelector,
  ): Promise<CliTurnDiff>;
  revertTurnDiff(
    id: ConversationId,
    changeSetId: string,
  ): Promise<CliTurnDiffMutationResult>;
  reapplyTurnDiff(
    id: ConversationId,
    changeSetId: string,
  ): Promise<CliTurnDiffMutationResult>;

  getMemoryConfig(): Promise<CliMemoryState>;
  updateMemoryConfig(change: CliMemoryChange): Promise<CliMemoryState>;
  getUserMemory(): Promise<CliMemoryProfile>;
  writeUserMemory(content: string): Promise<CliMemoryProfile>;
  getAgentMemory(role: CliMemoryRole): Promise<CliMemoryProfile>;
  writeAgentMemory(
    role: CliMemoryRole,
    content: string,
  ): Promise<CliMemoryProfile>;
  listMemoryTopics(role: CliMemoryRole): Promise<readonly CliMemoryTopic[]>;
  getMemoryTopic(
    role: CliMemoryRole,
    topicId: string,
  ): Promise<CliMemoryTopicDetail>;
  deleteMemoryTopic(role: CliMemoryRole, topicId: string): Promise<void>;

  listSandboxViolations(): Promise<readonly CliSandboxViolation[]>;
}
