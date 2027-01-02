import type {
  PermissionReply,
  PermissionResponse,
  QuestionResponse,
} from './cards.js';
import type {
  ChatMessage,
  HistoryEntry,
  HistoryEntryContext,
  HistorySearchOptions,
  HistorySearchPage,
} from './conversation.js';
import type {
  CoreEvent,
  CoreResyncRequiredEvent,
  EventSubscription,
} from './events.js';
import type { Settings, SettingsChange } from './settings.js';
import type {
  SwarmDecisionRecord,
  SwarmDeleteResult,
  SwarmMemberRecord,
  SwarmMessage,
  SwarmPostMessageInput,
  SwarmSnapshot,
  SwarmStartInput,
  SwarmSummary,
} from './swarm.js';
import type {
  ExternalWorkerProbePublic,
  RetainedWorktreeCleanupInput,
  RetainedWorktreeCleanupResult,
  RetainedWorktreeRecord,
  WorkerConcurrencyConfig,
  WorkerConcurrencyUpdateInput,
  WorkerOccupancySnapshot,
  WorkerProfilesResponse,
  WorkerProfilesUpdateInput,
} from './workers.js';
import type {
  ArtifactOpenResult,
  DetailState,
  LibraryItem,
  MiniApp,
  ShellState,
  Task,
} from './workspace.js';

/** Omission keeps the app's default selection; an empty list explicitly selects none. */
export interface DetailTurnOver {
  pluginIds?: readonly string[];
}

/** Text only. File and folder capabilities never survive a renderer restart. */
export interface ConversationDraft {
  key: 'bunny' | `miniapp:${string}`;
  draft: string;
  detailDraft?: string;
  previousDetailDraft?: string;
  sends: readonly { requestId: string; draft: string }[];
}

/** Narrow preload API for the shell. No generic invoke/fetch, arbitrary channels or view handles. */
export interface BunnyBridge {
  drafts?: {
    load(): Promise<readonly ConversationDraft[]>;
    save(
      entry: ConversationDraft,
    ): Promise<'saved' | 'limit' | 'unavailable' | 'failed'>;
  };
  /** Unified Realtime send/queue/stop/turn-over bridge shared by Bunny and MiniApp conversations. */
  realtime: import('./realtime-chat.js').RealtimeChatBridge;
  cliAccount?: import('./cli-account.js').CliAccountBridge;
  cliSecurity?: import('./cli-security.js').CliSecurityBridge;
  cliChat?: import('./cli-chat.js').CliChatBridge;
  cliExtensions?: import('./cli-extensions.js').CliExtensionsBridge;
  cliBridges?: import('./cli-bridges.js').CliBridgesBridge;
  /** Subscribe from the last applied SSE cursor; omitted cursor starts at the live edge. */
  subscribe(
    options: EventSubscription,
    onEvent: (event: CoreEvent) => void,
  ): () => void;
  /** Subscribe to authoritative resync notifications when SSE hits 409/410 or Core restarts. */
  onResyncRequired?(
    listener: (event: CoreResyncRequiredEvent) => void,
  ): () => void;
  getSnapshot(): Promise<{ state: ShellState; cursor: string }>;
  stopAll(): Promise<void>;
  replyPermission(id: string, input: PermissionResponse): Promise<void>;
  answerQuestions(id: string, input: QuestionResponse): Promise<void>;
  listTasks(): Promise<readonly Task[]>;
  listLibrary(): Promise<readonly LibraryItem[]>;
  openArtifact?(
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ): Promise<ArtifactOpenResult>;
  searchHistory(q: string): Promise<readonly HistoryEntry[]>;
  queryHistory?(
    query: string,
    options?: HistorySearchOptions,
  ): Promise<HistorySearchPage>;
  locateHistoryEntry?(
    entryId: string,
    contextRadius?: number,
  ): Promise<HistoryEntryContext | null>;
  /**
   * Hides an entry from Pure History (raw runtime data remains retained locally).
   */
  deleteHistoryEntry?(entryId: string): Promise<{ readonly deleted: number }>;
  markNoticeRead(noticeId: string): Promise<void>;
  readMessages(sessionId: string): Promise<readonly ChatMessage[]>;
  listMiniApps(): Promise<readonly MiniApp[]>;
  getMiniAppDetail(appId: string): Promise<DetailState>;
  /** Plugin selection is staged and takes effect on that app's next segment. */
  updateMiniAppPlugins(
    appId: string,
    pluginIds: readonly string[],
  ): Promise<void>;
  openMiniApp(
    appId: string,
    options?: { readonly artifactId?: string },
  ): Promise<void>;
  /** Native folder picker stays in Electron Main; OS drag/drop resolution stays in preload. */
  chooseFolder(): Promise<import('./conversation.js').FolderRef | undefined>;
  stopMiniApp(appId: string): Promise<void>;
  getSettings(): Promise<Settings>;
  updateSettings(change: SettingsChange): Promise<Settings>;

  // Unified Workers, External Adapters & 8-Dim Concurrency (M-S3)
  listWorkerProfiles?(): Promise<WorkerProfilesResponse>;
  updateWorkerProfiles?(
    input: WorkerProfilesUpdateInput,
  ): Promise<WorkerProfilesResponse>;
  getWorkerOccupancy?(): Promise<WorkerOccupancySnapshot>;
  getWorkerConcurrency?(): Promise<WorkerConcurrencyConfig>;
  updateWorkerConcurrency?(
    input: WorkerConcurrencyUpdateInput,
  ): Promise<WorkerConcurrencyConfig>;
  listWorkerAdapters?(): Promise<readonly ExternalWorkerProbePublic[]>;
  listRetainedWorktrees?(): Promise<readonly RetainedWorktreeRecord[]>;
  cleanupRetainedWorktree?(
    id: string,
    options?: RetainedWorktreeCleanupInput,
  ): Promise<RetainedWorktreeCleanupResult>;

  // Swarm v2 Orchestration & Decision Inbox (M-S3)
  listSwarms?(): Promise<readonly SwarmSummary[]>;
  startSwarm?(input: SwarmStartInput): Promise<SwarmSnapshot>;
  getSwarm?(id: string): Promise<SwarmSnapshot>;
  listSwarmMessages?(
    id: string,
    sinceSeq?: number,
    limit?: number,
  ): Promise<readonly SwarmMessage[]>;
  postSwarmMessage?(
    id: string,
    text: string,
    options?: {
      readonly mentions?: readonly string[];
      readonly kind?: SwarmPostMessageInput['kind'];
    },
  ): Promise<SwarmMessage>;
  stopSwarm?(id: string): Promise<SwarmSnapshot>;
  finishSwarm?(id: string, summary?: string): Promise<SwarmSnapshot>;
  stopSwarmMember?(
    swarmId: string,
    memberId: string,
  ): Promise<SwarmMemberRecord>;
  killSwarmMember?(swarmId: string, memberId: string): Promise<SwarmSnapshot>;
  deleteSwarm?(
    id: string,
    options?: { readonly force?: boolean },
  ): Promise<SwarmDeleteResult>;
  listSwarmDecisions?(
    id: string,
    options?: { readonly pendingOnly?: boolean },
  ): Promise<readonly SwarmDecisionRecord[]>;
  replySwarmDecision?(
    swarmId: string,
    decisionId: string,
    decision: PermissionReply,
  ): Promise<SwarmDecisionRecord>;
}
