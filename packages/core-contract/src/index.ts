/** Private Electron Main ↔ Core transport contract. Never import from Renderer. */

import type {
  PermissionResponse,
  QuestionResponse,
} from '../../shared-contract/src/cards.js';
import type {
  CliAccountStatus,
  CliAdvisorState,
  CliModelOption,
  CliModelSelection,
  CliOAuthProvider,
  CliOAuthStartInput,
  CliOAuthState,
  CliProviderCandidate,
  CliProviderCandidateTarget,
  CliProviderPreset,
  CliProviderSpec,
  CliProviderTestResult,
  CliProviderView,
  MiniMaxModelSource,
} from '../../shared-contract/src/cli-account.js';
import type {
  CliCronDefinition,
  CliCronInput,
  CliCronPage,
  CliCronPageQuery,
  CliCronRun,
  CliHookList,
  CliHookMutation,
  CliHookScope,
  CliMemoryChange,
  CliMemoryProfile,
  CliMemoryRole,
  CliMemoryState,
  CliMemoryTopic,
  CliMemoryTopicDetail,
  CliSandboxViolation,
  CliSessionDiff,
  CliTurnDiff,
  CliTurnDiffMutationResult,
  CliTurnDiffSelector,
} from '../../shared-contract/src/cli-bridges.js';
import type {
  CliBtwInput,
  CliBtwResult,
  CliChatFlag,
  CliChatFlagState,
  CliChatSendInput,
  CliCommandResult,
  CliGoal,
  CliGoalInput,
  CliGoalPatch,
  CliPlanState,
  CliRewindPreview,
  CliRewindResult,
  CliSession,
  CliSessionForkInput,
  CliSessionList,
  CliSessionListQuery,
  CliSessionRewindInput,
  CliSessionTree,
  CliSlashCommand,
  CliUsageSummary,
} from '../../shared-contract/src/cli-chat.js';
import type {
  CliInstalledPlugin,
  CliMcpAuthAttempt,
  CliMcpProbeResult,
  CliMcpServer,
  CliMcpSessionOverride,
  CliMcpTransport,
  CliPluginListing,
  CliSkill,
  CliSkillHubCatalog,
  CliSkillPreview,
} from '../../shared-contract/src/cli-extensions.js';
import type {
  CliPermissionDecision,
  CliPermissionMode,
  CliPermissionModeState,
  CliPermissionOptions,
  CliPermissionRuleChange,
  CliPermissionRules,
  CliSandboxConfig,
  CliSandboxStatus,
} from '../../shared-contract/src/cli-security.js';
import type {
  ChatMessage,
  FolderRef,
  HistoryEntry,
  HistoryEntryContext,
  HistorySearchOptions,
  HistorySearchPage,
  Timestamp,
} from '../../shared-contract/src/conversation.js';
import type {
  CoreEvent,
  EventSubscription,
} from '../../shared-contract/src/events.js';
import type {
  AttachmentRef,
  CompactionInput,
  CompactionResult,
  ConfirmTurnOverInput,
  ConversationQueue,
  ConversationQueueEvent,
  DeleteQueuedMessageInput,
  ReorderQueuedMessagesInput,
  SendConversationInput,
  SendConversationResult,
  TurnOverConfirmation,
  TurnOverResult,
  UpdateQueuedMessageInput,
} from '../../shared-contract/src/realtime-chat.js';
import type {
  ColorPalette,
  Settings,
  SettingsChange,
} from '../../shared-contract/src/settings.js';
import type {
  DetailState,
  LibraryItem,
  MiniApp,
  Task,
} from '../../shared-contract/src/workspace.js';
import type { CoreSwarmApi } from './swarm.js';
import type { CoreWorkersApi } from './workers.js';

export type * from './swarm.js';
export type * from './workers.js';

const palettePresets: readonly ColorPalette['preset'][] = [
  'slate',
  'ocean',
  'forest',
  'plum',
  'sand',
  'custom',
];
const hexColor = /^#[0-9a-f]{6}$/i;

export function isColorPalette(value: unknown): value is ColorPalette {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { preset, accent, background } = value as Partial<ColorPalette>;
  return (
    Object.keys(value).length === 3 &&
    preset !== undefined &&
    palettePresets.includes(preset) &&
    typeof accent === 'string' &&
    hexColor.test(accent) &&
    typeof background === 'string' &&
    hexColor.test(background)
  );
}

/** Only Electron Main may supply paths verified from a native picker or a trusted OS drop. */
export interface RegisterAttachmentsInput {
  readonly source: 'picker' | 'drop';
  readonly paths: readonly string[];
}

type ByQueueMessage<T> = T & { params: { id: string; messageId: string } };

type Get<T, Q = never> = { response: T } & ([Q] extends [never]
  ? Record<never, never>
  : { query: Q });
type Command<B = never, R = void> = { response: R } & ([B] extends [never]
  ? Record<never, never>
  : { body: B });
type ById<T> = T & { params: { id: string } };

export interface CoreLaunchCoordinates {
  origin: string;
  port: number;
}
export interface CoreIpcDescriptor {
  schemaVersion: 1;
  pid: number;
  origin: string;
  port: number;
  ownerToken: string;
}

/** Protocol-specific arguments/results are supplied by the trusted MiniApp adapter. */
export interface MiniAppCall<Args = unknown> {
  method: 'message.append' | `agent.${string}` | `window.${string}`;
  args: Args;
}

/** Manifest `surface.window` declaration aligned with MiniMax Code 3.1.2+. */
export interface MiniAppSurfaceWindowSpec {
  readonly width?: number;
  readonly height?: number;
  readonly minWidth?: number;
  readonly minHeight?: number;
  readonly resizable?: boolean;
  readonly frame?: boolean;
  readonly transparent?: boolean;
  readonly alwaysOnTop?: boolean;
  readonly skipTaskbar?: boolean;
  readonly clickThrough?: boolean;
}

export type MiniAppAgentAccessScope = 'session.run' | 'session.read';

export interface MiniAppLoopbackHeader {
  readonly name: string;
  readonly value: string;
}

/**
 * Main-process-only launch coordinates redeemed once from a `viewToken`.
 * NEVER forward this object or any of its credentials to the Shell UI Renderer.
 */
export interface MiniAppLaunchCoordinates {
  readonly appId: string;
  readonly displayName: string;
  readonly origin: string;
  readonly port: number;
  readonly surfacePath: string;
  readonly generation: string;
  readonly loopbackHeader: MiniAppLoopbackHeader;
  readonly surfaceWindow?: MiniAppSurfaceWindowSpec;
  readonly agentAccess?: readonly MiniAppAgentAccessScope[];
  readonly agentConcurrency?: number;
}

export interface MiniAppOpenResponse {
  readonly viewToken: string;
}

export interface MiniAppLaunchRedeemInput {
  readonly viewToken: string;
}

export type MiniAppAgentPageErrorCode =
  | 'invalid_request'
  | 'not_permitted'
  | 'busy'
  | 'session_not_found'
  | 'runtime_unavailable'
  | 'cancelled'
  | 'result_unknown'
  | 'request_not_found';

export type MiniAppAgentErrorCode =
  | 'NOT_PERMITTED'
  | 'BUSY'
  | 'SESSION_NOT_FOUND'
  | 'INVALID_ARGUMENTS'
  | 'AGENT_UNAVAILABLE'
  | 'REQUEST_CANCELLED'
  | 'AGENT_OUTCOME_UNKNOWN'
  | 'REQUEST_NOT_FOUND';

export type MiniAppBridgeErrorCode =
  | 'user_cancelled'
  | 'invalid_request'
  | 'text_too_large'
  | 'not_allowed'
  | 'target_unavailable'
  | 'not_permitted'
  | 'inline_mode'
  | 'busy'
  | 'session_not_found'
  | 'runtime_unavailable'
  | 'cancelled'
  | 'result_unknown'
  | 'request_not_found';

export type MiniAppAgentRunStatus = 'finished' | 'error' | 'aborted';

export type MiniAppAgentQuestionMode =
  'questionnaire' | 'feature-enable' | 'plan';

export interface MiniAppAgentQuestionOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface MiniAppAgentQuestionStep {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly description?: string;
  readonly selectionMode: 'single' | 'multiple';
  readonly options: readonly MiniAppAgentQuestionOption[];
  readonly allowOther: true;
}

export interface MiniAppAgentQuestionnaire {
  readonly schemaVersion: 2;
  readonly id: string;
  readonly title?: string;
  readonly steps: readonly MiniAppAgentQuestionStep[];
  readonly mode?: MiniAppAgentQuestionMode;
  readonly modePayload?: { readonly [key: string]: unknown };
  readonly expiresAt?: number;
}

export interface MiniAppAgentQuestionAnswer {
  readonly stepId: string;
  readonly selectedOptionIds: readonly string[];
  readonly selectedOther: boolean;
  readonly otherText?: string;
  readonly skipped?: boolean;
}

export interface MiniAppAgentModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  /** `''` means thinking is off; preserved distinct from absent `variant`. */
  readonly variant?: string;
  readonly thinking?: { readonly effort: string };
}

export interface MiniAppAgentModelOption {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName: string;
  readonly variants?: readonly string[];
  readonly thinking?: {
    readonly efforts: readonly string[];
    readonly default?: string;
  };
}

export interface MiniAppAgentModels {
  readonly models: readonly MiniAppAgentModelOption[];
  readonly default: MiniAppAgentModelSelection;
  readonly host?: MiniAppAgentModelSelection;
}

export interface MiniAppAgentAgentOption {
  readonly name: string;
  readonly displayName: string;
  readonly primary: boolean;
}

export interface MiniAppAgentAgents {
  readonly agents: readonly MiniAppAgentAgentOption[];
}

export interface MiniAppAgentRunResult {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly model?: MiniAppAgentModelSelection;
  readonly status: MiniAppAgentRunStatus;
  readonly text?: string;
  readonly error?: { readonly code: string; readonly message: string };
  readonly pendingQuestion?: {
    readonly requestId: string;
    readonly mode: MiniAppAgentQuestionMode;
    readonly request: MiniAppAgentQuestionnaire;
  };
}

export type MiniAppAgentRunEvent =
  | {
      readonly type: 'run.queued';
      readonly sessionId?: string;
      readonly position: number;
    }
  | {
      readonly type: 'turn.started';
      readonly sessionId: string;
      readonly turnId: string;
      readonly model: MiniAppAgentModelSelection;
    }
  | {
      readonly type: 'text.delta';
      readonly sessionId: string;
      readonly turnId: string;
      readonly text: string;
    }
  | {
      readonly type: 'message.committed';
      readonly sessionId: string;
      readonly turnId: string;
      readonly text: string;
    }
  | {
      readonly type: 'tool.started';
      readonly sessionId: string;
      readonly turnId: string;
      readonly name: string;
    }
  | {
      readonly type: 'tool.finished';
      readonly sessionId: string;
      readonly turnId: string;
      readonly name: string;
      readonly ok: boolean;
    }
  | {
      readonly type: 'permission.requested';
      readonly sessionId: string;
      readonly turnId?: string;
      readonly requestId: string;
      readonly toolName: string;
      readonly toolInput?: string;
      readonly reason: string;
    }
  | {
      readonly type: 'question.requested';
      readonly sessionId: string;
      readonly turnId?: string;
      readonly requestId: string;
      readonly mode: MiniAppAgentQuestionMode;
      readonly request: MiniAppAgentQuestionnaire;
    }
  | {
      readonly type: 'turn.finished';
      readonly sessionId: string;
      readonly turnId: string;
      readonly status: MiniAppAgentRunStatus;
      readonly text?: string;
      readonly error?: { readonly code: string; readonly message: string };
    };

export interface MiniAppAgentRunGatewayRequest {
  readonly text: string;
  readonly sessionId?: string;
  readonly model?: MiniAppAgentModelSelection;
  readonly agent?: string;
  readonly requestId?: string;
  readonly hasEventListener?: boolean;
  readonly generation?: string;
  readonly hostSessionId?: string;
  readonly inChat?: boolean;
}

export interface MiniAppAgentAnswerGatewayRequest {
  readonly sessionId: string;
  readonly questionId: string;
  readonly answers: readonly MiniAppAgentQuestionAnswer[];
  readonly model?: MiniAppAgentModelSelection;
  readonly requestId?: string;
  readonly hasEventListener?: boolean;
  readonly generation?: string;
  readonly hostSessionId?: string;
  readonly inChat?: boolean;
}

export interface MiniAppAgentReplyGatewayRequest {
  readonly sessionId: string;
  readonly requestId: string;
  readonly decision: 'allowOnce' | 'deny';
  readonly generation?: string;
}

export interface MiniAppAgentCancelGatewayRequest {
  readonly requestId?: string;
  readonly cancelAll?: boolean;
  readonly generation?: string;
}

export interface MiniAppAgentOpenGatewayRequest {
  readonly sessionId: string;
  readonly generation?: string;
  readonly hostSessionId?: string;
  readonly inChat?: boolean;
}

export interface MiniAppAgentCreateGatewayRequest {
  readonly agent?: string;
  readonly generation?: string;
  readonly hostSessionId?: string;
  readonly inChat?: boolean;
}

export interface MiniAppAgentCreateResult {
  readonly sessionId: string;
}

export interface MiniAppAgentContextQuery {
  readonly generation?: string;
  readonly hostSessionId?: string;
  readonly inChat?: '0' | '1';
}

export interface MiniAppAgentSessionQuery extends MiniAppAgentContextQuery {
  readonly sessionId?: string;
}

export interface MiniAppAgentSessionInfo {
  readonly sessionId: string;
  readonly title: string;
  readonly agent: string;
  readonly status: string;
  readonly workspaceDir?: string;
  readonly isDefaultWorkspace?: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly model?: MiniAppAgentModelSelection;
  readonly lastAssistantText?: string;
}

export interface MiniAppAgentSessionsResult {
  readonly sessions: readonly MiniAppAgentSessionInfo[];
}

export interface MiniAppAgentPageErrorPayload {
  readonly code: MiniAppAgentPageErrorCode;
  readonly nodeCode?: MiniAppAgentErrorCode;
  readonly message?: string;
  readonly retryable: boolean;
  readonly reason?: 'session_busy' | 'queue_full';
}

/**
 * SSE stream frames emitted by `POST /v1/miniapps/:id/agent/run` and
 * `POST /v1/miniapps/:id/agent/answer` when `Accept: text/event-stream` is requested.
 */
export type MiniAppAgentStreamFrame =
  | { readonly type: 'event'; readonly event: MiniAppAgentRunEvent }
  | { readonly type: 'result'; readonly result: MiniAppAgentRunResult }
  | { readonly type: 'error'; readonly error: MiniAppAgentPageErrorPayload };

export interface MiniAppMessageAppendArgs {
  readonly text: string;
  /** Set true ONLY after Electron Main obtains explicit per-call user confirmation. */
  readonly confirmed: boolean;
}

export interface MiniAppMessageAppendResult {
  readonly appended: true;
  readonly draftLength: number;
}

export interface MiniAppWindowOptions {
  readonly width: number;
  readonly height: number;
  readonly minWidth: number;
  readonly minHeight: number;
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
  readonly resizable: boolean;
  readonly frame: boolean;
  readonly transparent: boolean;
  readonly alwaysOnTop: boolean;
  readonly clickThrough: boolean;
  readonly skipTaskbar: boolean;
}

export type MiniAppWindowState =
  | { readonly mode: 'inline' }
  | { readonly mode: 'window'; readonly window: MiniAppWindowOptions };

export type MiniAppWindowPatch = Partial<{
  mode: 'inline' | 'window';
  width: number;
  height: number;
  x: number;
  y: number;
  visible: boolean;
  resizable: boolean;
  alwaysOnTop: boolean;
  clickThrough: boolean;
  skipTaskbar: boolean;
}>;

/** Main-process-only presenter & runtime lifecycle signal (never forwarded to Shell UI Renderer). */
export interface MiniAppPresenterSignal {
  readonly kind: 'open' | 'close' | 'generation.changed';
  readonly appId: string;
  readonly sessionId?: string;
  readonly viewToken?: string;
  readonly generation?: string;
  /** When true on a `close` signal (e.g. plugin uninstall), Electron clears the app's isolated partition storage. */
  readonly clearStorage?: boolean;
  readonly at: string;
}

/** Private Main ↔ Core input for writing MiniMax API key (Main redeems `credentialEditId`). */
export interface CoreSetMiniMaxApiKeyInput {
  readonly apiKey: string;
  readonly saveAndUse: boolean;
  /** Optional restricted endpoint override written to `minimax_api.baseURL`. */
  readonly baseUrl?: string;
}

/** Private Main ↔ Core input for setting or clearing restricted `minimax_api.baseURL`. */
export interface CoreSetMiniMaxBaseUrlInput {
  /** Pass null or empty string to clear the override and restore official default URL. */
  readonly baseUrl: string | null;
}

/** Private Main ↔ Core OAuth start response; `launch` stays in Electron Main, only `state` goes to Renderer. */
export interface CoreOAuthStartResponse {
  readonly state: CliOAuthState;
  readonly launch?: {
    readonly verificationUrl?: string;
    readonly verificationUrlComplete?: string;
    readonly userCode?: string;
    readonly expiresAt?: Timestamp;
  };
}

export interface CoreOAuthCancelInput {
  readonly provider: CliOAuthProvider;
  readonly attemptId: string;
}

export interface CoreOAuthCompleteInput {
  readonly provider: CliOAuthProvider;
  readonly attemptId: string;
  /** Optional manual authorization code or callback URL entered in Main's trusted prompt. */
  readonly authorizationCode?: string;
  readonly callbackUrl?: string;
}

export interface CoreOAuthLogoutInput {
  readonly provider: CliOAuthProvider;
}

export interface CoreOAuthLogoutResponse {
  readonly state: CliOAuthState;
  /** Main-process-only optional web logout URL; never forwarded to Renderer. */
  readonly logoutUrl?: string;
}

/** Private Main ↔ Core provider draft carrying redeemed credentials (never echoed back in responses). */
export interface CoreProviderSecretDraft extends CliProviderSpec {
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly removeHeaders?: readonly string[];
}

export interface CoreProviderUpdateInput {
  readonly expectedRevision: string;
  readonly provider: CoreProviderSecretDraft;
}

export interface CoreProviderDeleteInput {
  readonly expectedRevision: string;
}

export interface CoreProviderDiscoverInput {
  readonly target: CliProviderCandidateTarget;
  readonly provider: CoreProviderSecretDraft;
}

export interface CoreProviderSaveCandidateInput {
  readonly target: CliProviderCandidateTarget;
  readonly modelIds: readonly string[];
  readonly skipConnectionTest?: boolean;
}

export interface CoreProviderTestInput {
  readonly modelId?: string;
}

export interface CoreSelectModelInput {
  readonly selection: CliModelSelection;
  readonly conversationId?: string;
}

export interface CoreSetModelFavoriteInput {
  readonly providerId: string;
  readonly modelId: string;
  readonly favorite: boolean;
}

export interface CoreSelectAdvisorInput {
  readonly model: CliModelSelection;
  readonly conversationId?: string;
}

/** Private Main ↔ Core input for switching global or per-conversation permission mode. */
export interface CoreSetPermissionModeInput {
  readonly mode: CliPermissionMode;
  readonly conversationId?: string;
}

/** Private Main ↔ Core input for replying to a pending permission request (including allowAlways). */
export interface CoreReplyCliPermissionInput {
  readonly decision: CliPermissionDecision;
}

export interface CoreCliGoalState {
  readonly enabled: boolean;
  readonly goal?: CliGoal;
}

export interface CoreUpdateSessionInput {
  readonly title?: string;
  readonly archived?: boolean;
}

export interface CoreRewindApplyInput {
  readonly previewId: string;
}

export interface CoreEditMessageInput {
  readonly text: string;
}

export interface CoreSetChatFlagInput {
  readonly enabled: boolean;
}

export interface CoreExecuteCommandInput {
  readonly commandId: string;
  readonly args: string;
}

/** Main-only safe metadata for pre-filling the trusted MCP editor window (never exposes secret env/header values). */
export interface CoreMcpServerEditMeta {
  readonly id: string;
  readonly name: string;
  readonly transport: CliMcpTransport;
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly timeoutMs?: number;
  readonly command?: string;
  readonly args?: readonly string[];
  /** Configured remote URL (Main-only; never forwarded to Renderer). */
  readonly url?: string;
  /** Existing env variable names only — values are never echoed. */
  readonly envKeys?: readonly string[];
  /** Existing header names only — values are never echoed. */
  readonly headerKeys?: readonly string[];
}

/** Private Main ↔ Core input for creating a user MCP server (Main redeems `configEditId`). */
export interface CoreMcpServerCreateInput {
  readonly name: string;
  readonly transport: CliMcpTransport;
  readonly enabled?: boolean;
  readonly timeoutMs?: number;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Private Main ↔ Core input for updating a user MCP server.
 * Unmodified existing `env` / `headers` keys are preserved unless explicitly replaced in `env`/`headers`,
 * removed via `removeEnvKeys`/`removeHeaderKeys`, or cleared via `clearEnv`/`clearHeaders`.
 */
export interface CoreMcpServerUpdateInput {
  readonly name?: string;
  readonly transport?: CliMcpTransport;
  readonly enabled?: boolean;
  readonly timeoutMs?: number | null;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly removeEnvKeys?: readonly string[];
  readonly clearEnv?: boolean;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly removeHeaderKeys?: readonly string[];
  readonly clearHeaders?: boolean;
}

export interface CoreSetEnabledInput {
  readonly enabled: boolean;
}

export interface CoreMcpAuthStartInput {
  readonly force?: boolean;
}

/** Private Main ↔ Core MCP OAuth start response; `launch` stays in Main, only `attempt` goes to Renderer. */
export interface CoreMcpAuthStartResponse {
  readonly attempt: CliMcpAuthAttempt;
  readonly launch?: {
    readonly authUrl: string;
    readonly requiresConfirmation: boolean;
    readonly sourceLabel?: string;
    readonly serverOrigin?: string;
    readonly issuer?: string;
    readonly authorizationHost?: string;
  };
}

export interface CoreMcpAuthCompleteInput {
  readonly attemptId: string;
  readonly callbackUrl: string;
}

export interface CoreMcpAuthCancelInput {
  readonly attemptId: string;
}

export interface CoreMcpClientSecretInput {
  readonly secret: string | null;
}

/** Private Main ↔ Core plugin install input; Main redeems `packageSelectionId` into a verified `localDirectoryPath`. */
export type CorePluginInstallInput =
  | { readonly source: 'marketplace'; readonly listingId: string }
  | { readonly source: 'local'; readonly listingId: string }
  | { readonly source: 'local'; readonly localDirectoryPath: string };

export type CoreSkillPreviewInput =
  { readonly catalogId: string } | { readonly url: string };

export interface CoreSkillInstallInput {
  readonly previewId: string;
}

export interface CoreTriggerCronRunInput {
  readonly requestId: string;
}

/** Main-only hook definition payload; NEVER forward `command`/`commandWindows`/`configPath` to Renderer. */
export interface CoreHookDefinitionInput {
  readonly event: string;
  readonly matcher?: string;
  readonly command: string;
  readonly commandWindows?: string;
  readonly timeoutSeconds?: number;
  readonly name?: string;
}

/** Main-only metadata for pre-filling the trusted Hook editor window and binding `expectedRevision`. */
export interface CoreHookEditMeta {
  readonly scope: CliHookScope;
  readonly folderId?: string;
  /** Core-persisted monotonic grant generation for project scope (cross-instance safe). */
  readonly grantGeneration?: number;
  readonly revision: string;
  readonly hookId?: string;
  readonly definition?: CoreHookDefinitionInput;
  readonly enabled?: boolean;
}

export interface CoreHookGrantGuard {
  /** Core-persisted project folder grant generation captured prior to mutation; Core rejects mismatches with 409. */
  readonly expectedGrantGeneration?: number;
}

export type CoreHookCreateInput = CliHookMutation &
  CoreHookGrantGuard & {
    readonly definition: CoreHookDefinitionInput;
  };

export type CoreHookUpdateInput = CliHookMutation &
  CoreHookGrantGuard & {
    readonly definition: CoreHookDefinitionInput;
  };

export type CoreHookDeleteInput = CliHookMutation & CoreHookGrantGuard;

export type CoreHookToggleInput = CliHookMutation &
  CoreHookGrantGuard & {
    readonly enabled: boolean;
  };

export type CoreHookScopeToggleInput = CliHookMutation &
  CoreHookGrantGuard & {
    readonly enabled: boolean;
  };

export interface CoreTurnDiffMutationInput {
  readonly changeSetId: string;
}

export interface CoreWriteMemoryProfileInput {
  readonly content: string;
}

export interface CoreArtifactListQuery {
  readonly spaceId?: string;
  readonly sessionId?: string;
  readonly role?: import('@tiny-bunny/shared-contract').ArtifactRole;
}

export interface CoreArtifactListResult {
  readonly items: readonly LibraryItem[];
  readonly supported: boolean;
  readonly incomplete: boolean;
  readonly indexing: boolean;
  readonly indexErrorCount: number;
  readonly unsupportedReason?: string;
}

export interface CoreArtifactOpenInput {
  readonly mode?: 'miniapp' | 'system' | 'link';
}

export interface CoreApi<
  Call extends MiniAppCall = MiniAppCall,
  Result = unknown,
> extends CoreWorkersApi,
    CoreSwarmApi {
  'GET /v1/events': { query: EventSubscription; event: CoreEvent };
  'GET /v1/snapshot': Get<CoreSnapshot>;
  'POST /v1/stop': Command;
  'POST /v1/attachments/register': Command<
    RegisterAttachmentsInput,
    readonly AttachmentRef[]
  >;
  'POST /v1/conversations/:id/messages': ById<
    Command<SendConversationInput, SendConversationResult>
  >;
  'GET /v1/conversations/:id/queue': ById<Get<ConversationQueue>>;
  'GET /v1/conversations/:id/queue/events': ById<{
    query: EventSubscription;
    event: ConversationQueueEvent;
  }>;
  'PATCH /v1/conversations/:id/queue/:messageId': ByQueueMessage<
    Command<UpdateQueuedMessageInput, ConversationQueue>
  >;
  'PUT /v1/conversations/:id/queue/order': ById<
    Command<ReorderQueuedMessagesInput, ConversationQueue>
  >;
  'DELETE /v1/conversations/:id/queue/:messageId': ByQueueMessage<
    Command<DeleteQueuedMessageInput, ConversationQueue>
  >;
  'POST /v1/conversations/:id/stop': ById<Command>;
  'POST /v1/tasks/:id/stop': ById<Command>;
  'POST /v1/conversations/:id/compact': ById<
    Command<CompactionInput, CompactionResult>
  >;
  'POST /v1/conversations/:id/turn-over/prepare': ById<
    Command<never, TurnOverConfirmation>
  >;
  'POST /v1/conversations/:id/turn-over': ById<
    Command<ConfirmTurnOverInput, TurnOverResult>
  >;
  'POST /v1/permissions/:id': ById<Command<PermissionResponse>>;
  'POST /v1/questions/:id': ById<Command<QuestionResponse>>;
  'GET /v1/tasks': Get<readonly Task[]>;
  'GET /v1/library': Get<readonly LibraryItem[]>;
  'GET /v1/artifacts': Get<CoreArtifactListResult, CoreArtifactListQuery>;
  'POST /v1/artifacts/:id/open': ById<
    Command<
      CoreArtifactOpenInput,
      import('@tiny-bunny/shared-contract').ArtifactOpenResult
    >
  >;
  'GET /v1/history/search': Get<
    readonly HistoryEntry[],
    { q: string } & HistorySearchOptions
  >;
  'GET /v1/history/query': Get<
    HistorySearchPage,
    { q?: string } & HistorySearchOptions
  >;
  'GET /v1/history/entries/:id/context': ById<
    Get<HistoryEntryContext, { radius?: number }>
  >;
  'DELETE /v1/history/entries/:id': ById<
    Command<undefined, { readonly deleted: number }>
  >;
  'GET /v1/sessions/:id/messages': ById<Get<readonly ChatMessage[]>>;
  'GET /v1/miniapps': Get<readonly MiniApp[]>;
  'GET /v1/miniapps/:id/detail': ById<Get<DetailState>>;
  'POST /v1/miniapps/:id/open': ById<Command<never, MiniAppOpenResponse>>;
  'POST /v1/miniapps/:id/launch': ById<
    Command<MiniAppLaunchRedeemInput, MiniAppLaunchCoordinates>
  >;
  'POST /v1/miniapps/:id/stop': ById<Command>;
  'PUT /v1/miniapps/:id/plugins': ById<
    Command<{ pluginIds: readonly string[] }>
  >;
  'POST /v1/miniapps/:id/bridge': ById<Command<Call, Result>>;
  'POST /v1/miniapps/:id/agent/run': ById<
    Command<MiniAppAgentRunGatewayRequest, MiniAppAgentRunResult>
  >;
  'POST /v1/miniapps/:id/agent/answer': ById<
    Command<MiniAppAgentAnswerGatewayRequest, MiniAppAgentRunResult>
  >;
  'POST /v1/miniapps/:id/agent/reply': ById<
    Command<MiniAppAgentReplyGatewayRequest>
  >;
  'POST /v1/miniapps/:id/agent/cancel': ById<
    Command<MiniAppAgentCancelGatewayRequest>
  >;
  'POST /v1/miniapps/:id/agent/open': ById<
    Command<MiniAppAgentOpenGatewayRequest>
  >;
  'POST /v1/miniapps/:id/agent/create': ById<
    Command<MiniAppAgentCreateGatewayRequest, MiniAppAgentCreateResult>
  >;
  'GET /v1/miniapps/:id/agent/models': ById<
    Get<MiniAppAgentModels, MiniAppAgentContextQuery>
  >;
  'GET /v1/miniapps/:id/agent/agents': ById<
    Get<MiniAppAgentAgents, MiniAppAgentContextQuery>
  >;
  'GET /v1/miniapps/:id/agent/session': ById<
    Get<MiniAppAgentSessionInfo, MiniAppAgentSessionQuery>
  >;
  'GET /v1/miniapps/:id/agent/sessions': ById<
    Get<MiniAppAgentSessionsResult, MiniAppAgentContextQuery>
  >;
  'GET /v1/miniapps/signals': {
    query: EventSubscription;
    event: MiniAppPresenterSignal;
  };
  'GET /v1/settings': Get<Settings>;
  'PUT /v1/settings': Command<SettingsChange, Settings>;
  'POST /v1/folders/grants': Command<FolderGrantInput, Settings>;
  'POST /v1/notices/:id/read': ById<Command>;
  // P1-A: Account, OAuth, 4-protocol providers, model capabilities & advisor (zero secrets in responses)
  'GET /v1/cli/account/status': Get<CliAccountStatus>;
  'PUT /v1/cli/account/minimax/source': Command<
    { readonly source: MiniMaxModelSource },
    CliAccountStatus
  >;
  'PUT /v1/cli/account/minimax/api-key': Command<
    CoreSetMiniMaxApiKeyInput,
    CliAccountStatus
  >;
  'DELETE /v1/cli/account/minimax/api-key': Command<never, CliAccountStatus>;
  'PUT /v1/cli/account/minimax/base-url': Command<
    CoreSetMiniMaxBaseUrlInput,
    CliAccountStatus
  >;
  'POST /v1/cli/account/oauth/start': Command<
    CliOAuthStartInput,
    CoreOAuthStartResponse
  >;
  'POST /v1/cli/account/oauth/cancel': Command<
    CoreOAuthCancelInput,
    CliOAuthState
  >;
  'POST /v1/cli/account/oauth/complete': Command<
    CoreOAuthCompleteInput,
    CliOAuthState
  >;
  'POST /v1/cli/account/oauth/logout': Command<
    CoreOAuthLogoutInput,
    CoreOAuthLogoutResponse
  >;
  'GET /v1/cli/account/provider-presets': Get<readonly CliProviderPreset[]>;
  'GET /v1/cli/account/providers': Get<readonly CliProviderView[]>;
  'POST /v1/cli/account/providers': Command<
    CoreProviderSecretDraft,
    CliProviderView
  >;
  'PUT /v1/cli/account/providers/:id': ById<
    Command<CoreProviderUpdateInput, CliProviderView>
  >;
  'DELETE /v1/cli/account/providers/:id': ById<
    Command<CoreProviderDeleteInput>
  >;
  'POST /v1/cli/account/providers/discover': Command<
    CoreProviderDiscoverInput,
    CliProviderCandidate
  >;
  'POST /v1/cli/account/providers/candidates/:id/save': ById<
    Command<CoreProviderSaveCandidateInput, CliProviderView>
  >;
  'POST /v1/cli/account/providers/:id/test': ById<
    Command<CoreProviderTestInput, CliProviderTestResult>
  >;
  'GET /v1/cli/account/models': Get<
    readonly CliModelOption[],
    { readonly conversationId?: string }
  >;
  'POST /v1/cli/account/models/select': Command<
    CoreSelectModelInput,
    CliModelSelection
  >;
  'POST /v1/cli/account/models/favorite': Command<
    CoreSetModelFavoriteInput,
    { readonly favorite: boolean }
  >;
  'GET /v1/cli/account/advisor': Get<
    CliAdvisorState,
    { readonly conversationId?: string }
  >;
  'PUT /v1/cli/account/advisor/enabled': Command<
    { readonly enabled: boolean },
    CliAdvisorState
  >;
  'PUT /v1/cli/account/advisor/model': Command<
    CoreSelectAdvisorInput,
    CliAdvisorState
  >;
  // P1-B: Permission mode, allowAlways options/reply, persistent permission rules & honest sandbox
  'GET /v1/cli/security/permission-mode': Get<
    CliPermissionModeState,
    { readonly conversationId?: string }
  >;
  'PUT /v1/cli/security/permission-mode': Command<
    CoreSetPermissionModeInput,
    CliPermissionModeState
  >;
  'GET /v1/cli/security/permissions/:id/options': ById<
    Get<CliPermissionOptions>
  >;
  'POST /v1/cli/security/permissions/:id/reply': ById<
    Command<CoreReplyCliPermissionInput>
  >;
  'GET /v1/cli/security/rules': Get<CliPermissionRules>;
  'POST /v1/cli/security/rules/change': Command<
    CliPermissionRuleChange,
    CliPermissionRules
  >;
  'GET /v1/cli/security/sandbox': Get<CliSandboxStatus>;
  'PUT /v1/cli/security/sandbox': Command<CliSandboxConfig, CliSandboxStatus>;
  // P1-C: Plan/Goal/Review, /usage, visible sessions/fork/rewind/edit, /btw, flags & slash commands
  'POST /v1/cli/chat/conversations/:id/send': ById<
    Command<CliChatSendInput, SendConversationResult>
  >;
  'GET /v1/cli/chat/conversations/:id/plan': ById<Get<CliPlanState>>;
  'GET /v1/cli/chat/conversations/:id/goal': ById<Get<CoreCliGoalState>>;
  'POST /v1/cli/chat/conversations/:id/goal': ById<
    Command<CliGoalInput, CliGoal>
  >;
  'PATCH /v1/cli/chat/conversations/:id/goal/:goalId': Command<
    CliGoalPatch,
    CliGoal
  > & { params: { id: string; goalId: string } };
  'DELETE /v1/cli/chat/conversations/:id/goal/:goalId': Command & {
    params: { id: string; goalId: string };
  };
  'GET /v1/cli/chat/conversations/:id/usage': ById<Get<CliUsageSummary>>;
  'GET /v1/cli/chat/sessions': Get<CliSessionList, CliSessionListQuery>;
  'GET /v1/cli/chat/sessions/:id/tree': ById<Get<CliSessionTree>>;
  'GET /v1/cli/chat/sessions/:id/messages': ById<Get<readonly ChatMessage[]>>;
  'PATCH /v1/cli/chat/sessions/:id': ById<
    Command<CoreUpdateSessionInput, CliSession>
  >;
  'POST /v1/cli/chat/sessions/:id/fork': ById<
    Command<CliSessionForkInput, CliSession>
  >;
  'POST /v1/cli/chat/sessions/:id/rewind/preview': ById<
    Command<CliSessionRewindInput, CliRewindPreview>
  >;
  'POST /v1/cli/chat/sessions/:id/rewind': ById<
    Command<CoreRewindApplyInput, CliRewindResult>
  >;
  'PATCH /v1/cli/chat/sessions/:id/messages/:messageId': Command<CoreEditMessageInput> & {
    params: { id: string; messageId: string };
  };
  'POST /v1/cli/chat/conversations/:id/btw': ById<
    Command<CliBtwInput, CliBtwResult>
  >;
  'GET /v1/cli/chat/conversations/:id/btw/:btwId': Get<CliBtwResult> & {
    params: { id: string; btwId: string };
  };
  'GET /v1/cli/chat/flags/:flag': Get<CliChatFlagState> & {
    params: { flag: CliChatFlag };
  };
  'PUT /v1/cli/chat/flags/:flag': Command<
    CoreSetChatFlagInput,
    CliChatFlagState
  > & { params: { flag: CliChatFlag } };
  'GET /v1/cli/chat/conversations/:id/commands': ById<
    Get<readonly CliSlashCommand[]>
  >;
  'POST /v1/cli/chat/conversations/:id/commands/execute': ById<
    Command<CoreExecuteCommandInput, CliCommandResult>
  >;
  // P1-D: Extensions Center — MCP CRUD/session/OAuth/probe, Plugins & MiniApp lifecycle, Skills & SkillHub
  'GET /v1/cli/extensions/mcp/servers': Get<readonly CliMcpServer[]>;
  'GET /v1/cli/extensions/mcp/servers/:id': ById<Get<CliMcpServer>>;
  'GET /v1/cli/extensions/mcp/servers/:id/edit-meta': ById<
    Get<CoreMcpServerEditMeta>
  >;
  'POST /v1/cli/extensions/mcp/servers': Command<
    CoreMcpServerCreateInput,
    CliMcpServer
  >;
  'PUT /v1/cli/extensions/mcp/servers/:id': ById<
    Command<CoreMcpServerUpdateInput, CliMcpServer>
  >;
  'PUT /v1/cli/extensions/mcp/servers/:id/enabled': ById<
    Command<CoreSetEnabledInput, CliMcpServer>
  >;
  'DELETE /v1/cli/extensions/mcp/servers/:id': ById<Command>;
  'POST /v1/cli/extensions/mcp/servers/:id/probe': ById<
    Command<never, CliMcpProbeResult>
  >;
  'GET /v1/cli/extensions/mcp/sessions/:id': ById<Get<CliMcpSessionOverride>>;
  'PUT /v1/cli/extensions/mcp/sessions/:id': ById<
    Command<CliMcpSessionOverride, CliMcpSessionOverride>
  >;
  'GET /v1/cli/extensions/mcp/servers/:id/auth': ById<Get<CliMcpAuthAttempt>>;
  'POST /v1/cli/extensions/mcp/servers/:id/auth/start': ById<
    Command<CoreMcpAuthStartInput, CoreMcpAuthStartResponse>
  >;
  'POST /v1/cli/extensions/mcp/servers/:id/auth/complete': ById<
    Command<CoreMcpAuthCompleteInput, CliMcpAuthAttempt>
  >;
  'POST /v1/cli/extensions/mcp/servers/:id/auth/cancel': ById<
    Command<CoreMcpAuthCancelInput, CliMcpAuthAttempt>
  >;
  'DELETE /v1/cli/extensions/mcp/servers/:id/auth': ById<
    Command<never, CliMcpAuthAttempt>
  >;
  'PUT /v1/cli/extensions/mcp/servers/:id/auth/client-secret': ById<
    Command<CoreMcpClientSecretInput, { readonly configured: boolean }>
  >;
  'GET /v1/cli/extensions/plugins/marketplace': Get<
    readonly CliPluginListing[],
    { readonly q?: string }
  >;
  'GET /v1/cli/extensions/plugins/local': Get<
    readonly CliPluginListing[],
    { readonly q?: string }
  >;
  'GET /v1/cli/extensions/plugins/installed': Get<
    readonly CliInstalledPlugin[]
  >;
  'POST /v1/cli/extensions/plugins/install': Command<
    CorePluginInstallInput,
    CliInstalledPlugin
  >;
  'PUT /v1/cli/extensions/plugins/:id/enabled': ById<
    Command<CoreSetEnabledInput, CliInstalledPlugin>
  >;
  'DELETE /v1/cli/extensions/plugins/:id': ById<Command>;
  'POST /v1/cli/extensions/plugins/refresh': Command<
    never,
    readonly CliInstalledPlugin[]
  >;
  'GET /v1/cli/extensions/skills': Get<
    readonly CliSkill[],
    { readonly conversationId?: string }
  >;
  'PUT /v1/cli/extensions/skills/:id/enabled': ById<
    Command<CoreSetEnabledInput, CliSkill>
  >;
  'GET /v1/cli/extensions/skills/hub': Get<
    CliSkillHubCatalog,
    { readonly q?: string }
  >;
  'POST /v1/cli/extensions/skills/preview': Command<
    CoreSkillPreviewInput,
    CliSkillPreview
  >;
  'POST /v1/cli/extensions/skills/install': Command<
    CoreSkillInstallInput,
    CliSkill
  >;
  // P2-E: Desktop runtime narrow bridges — Cron V2, Hooks, Session/Turn Diff, Memory & Sandbox Violations
  'GET /v1/cli/bridges/cron/definitions': Get<
    CliCronPage<CliCronDefinition>,
    CliCronPageQuery
  >;
  'GET /v1/cli/bridges/cron/definitions/:id': ById<Get<CliCronDefinition>>;
  'POST /v1/cli/bridges/cron/definitions': Command<
    CliCronInput,
    CliCronDefinition
  >;
  'PATCH /v1/cli/bridges/cron/definitions/:id': ById<
    Command<Partial<CliCronInput>, CliCronDefinition>
  >;
  'DELETE /v1/cli/bridges/cron/definitions/:id': ById<Command>;
  'PUT /v1/cli/bridges/cron/definitions/:id/enabled': ById<
    Command<CoreSetEnabledInput, CliCronDefinition>
  >;
  'POST /v1/cli/bridges/cron/definitions/:id/run': ById<
    Command<CoreTriggerCronRunInput, CliCronRun>
  >;
  'GET /v1/cli/bridges/cron/definitions/:id/runs': ById<
    Get<CliCronPage<CliCronRun>, CliCronPageQuery>
  >;
  'GET /v1/cli/bridges/hooks': Get<
    CliHookList,
    { readonly scope: CliHookScope; readonly folderId?: string }
  >;
  'GET /v1/cli/bridges/hooks/edit-meta': Get<
    CoreHookEditMeta,
    {
      readonly scope: CliHookScope;
      readonly folderId?: string;
      readonly hookId?: string;
    }
  >;
  'POST /v1/cli/bridges/hooks': Command<
    CoreHookCreateInput,
    CliHookList & { readonly hookId: string }
  >;
  'PUT /v1/cli/bridges/hooks/:id': ById<
    Command<CoreHookUpdateInput, CliHookList & { readonly hookId: string }>
  >;
  'DELETE /v1/cli/bridges/hooks/:id': ById<
    Command<CoreHookDeleteInput, CliHookList>
  >;
  'PUT /v1/cli/bridges/hooks/:id/enabled': ById<
    Command<CoreHookToggleInput, CliHookList>
  >;
  'PUT /v1/cli/bridges/hooks/scope/enabled': Command<
    CoreHookScopeToggleInput,
    CliHookList
  >;
  'GET /v1/cli/bridges/diff/conversations/:id': ById<
    Get<CliSessionDiff, { readonly messageId?: string }>
  >;
  'POST /v1/cli/bridges/diff/conversations/:id/turn': ById<
    Command<CliTurnDiffSelector, CliTurnDiff>
  >;
  'POST /v1/cli/bridges/diff/conversations/:id/revert': ById<
    Command<CoreTurnDiffMutationInput, CliTurnDiffMutationResult>
  >;
  'POST /v1/cli/bridges/diff/conversations/:id/reapply': ById<
    Command<CoreTurnDiffMutationInput, CliTurnDiffMutationResult>
  >;
  'GET /v1/cli/bridges/memory/config': Get<CliMemoryState>;
  'PUT /v1/cli/bridges/memory/config': Command<CliMemoryChange, CliMemoryState>;
  'GET /v1/cli/bridges/memory/user': Get<CliMemoryProfile>;
  'PUT /v1/cli/bridges/memory/user': Command<
    CoreWriteMemoryProfileInput,
    CliMemoryProfile
  >;
  'GET /v1/cli/bridges/memory/agents/:role': Get<CliMemoryProfile> & {
    params: { role: CliMemoryRole };
  };
  'PUT /v1/cli/bridges/memory/agents/:role': Command<
    CoreWriteMemoryProfileInput,
    CliMemoryProfile
  > & { params: { role: CliMemoryRole } };
  'GET /v1/cli/bridges/memory/agents/:role/topics': Get<
    readonly CliMemoryTopic[]
  > & { params: { role: CliMemoryRole } };
  'GET /v1/cli/bridges/memory/agents/:role/topics/:topicId': Get<CliMemoryTopicDetail> & {
    params: { role: CliMemoryRole; topicId: string };
  };
  'DELETE /v1/cli/bridges/memory/agents/:role/topics/:topicId': Command & {
    params: { role: CliMemoryRole; topicId: string };
  };
  'GET /v1/cli/bridges/sandbox/violations': Get<readonly CliSandboxViolation[]>;
}

export interface CoreSnapshot {
  state: import('../../shared-contract/src/workspace.js').ShellState;
  cursor: import('../../shared-contract/src/events.js').Cursor;
}
export interface FolderGrantInput {
  folder: FolderRef;
  /** Canonical host-resolved path; Core persists it only in private settings storage. */
  path: string;
  access: import('../../shared-contract/src/settings.js').FolderGrant['access'];
}
