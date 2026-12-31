import type {
  AttachmentRef,
  BunnyBridge,
  ChatMessage,
  CliAccountBridge,
  CliAccountStatus,
  CliAdvisorState,
  CliBridgesBridge,
  CliBtwInput,
  CliBtwResult,
  CliChatBridge,
  CliChatFlag,
  CliChatFlagState,
  CliChatSendInput,
  CliCommandResult,
  CliCronDefinition,
  CliCronInput,
  CliCronPage,
  CliCronPageQuery,
  CliCronRun,
  CliExtensionsBridge,
  CliGoal,
  CliGoalInput,
  CliGoalPatch,
  CliHookCreate,
  CliHookDelete,
  CliHookEdit,
  CliHookList,
  CliHookScope,
  CliHookScopeRef,
  CliHookScopeToggle,
  CliHookToggle,
  CliHookUpdate,
  CliInstalledPlugin,
  CliMcpAuthAttempt,
  CliMcpProbeResult,
  CliMcpServer,
  CliMcpServerEdit,
  CliMcpSessionOverride,
  CliMemoryChange,
  CliMemoryProfile,
  CliMemoryRole,
  CliMemoryState,
  CliMemoryTopic,
  CliMemoryTopicDetail,
  CliModelOption,
  CliModelSelection,
  CliOAuthProvider,
  CliOAuthStartInput,
  CliOAuthState,
  CliPermissionDecision,
  CliPermissionMode,
  CliPermissionModeState,
  CliPermissionOptions,
  CliPermissionRuleChange,
  CliPermissionRules,
  CliPlanState,
  CliPluginInstallInput,
  CliPluginListing,
  CliProviderCandidate,
  CliProviderCandidateTarget,
  CliProviderDraft,
  CliProviderPreset,
  CliProviderProtocol,
  CliProviderTestResult,
  CliProviderUpdate,
  CliProviderView,
  CliRewindPreview,
  CliRewindResult,
  CliSandboxConfig,
  CliSandboxStatus,
  CliSandboxViolation,
  CliSecurityBridge,
  CliSession,
  CliSessionDiff,
  CliSessionForkInput,
  CliSessionList,
  CliSessionListQuery,
  CliSessionRewindInput,
  CliSessionTree,
  CliSkill,
  CliSkillHubCatalog,
  CliSkillPreview,
  CliSlashCommand,
  CliTurnDiff,
  CliTurnDiffMutationResult,
  CliTurnDiffSelector,
  CliUsageSummary,
  CompactionResult,
  ConfirmTurnOverInput,
  ConversationId,
  ConversationQueue,
  ConversationQueueEvent,
  CoreEvent,
  CoreResyncRequiredEvent,
  DeleteQueuedMessageInput,
  DetailState,
  DetailTurnOver,
  EventSubscription,
  ExternalWorkerProbePublic,
  FolderGrant,
  FolderRef,
  HistoryEntry,
  HistoryEntryContext,
  HistorySearchOptions,
  HistorySearchPage,
  LibraryItem,
  MiniApp,
  MiniMaxModelSource,
  PermissionReply,
  PermissionResponse,
  QuestionResponse,
  RealtimeChatBridge,
  ReorderQueuedMessagesInput,
  RetainedWorktreeCleanupInput,
  RetainedWorktreeCleanupResult,
  RetainedWorktreeRecord,
  SendConversationInput,
  SendConversationResult,
  Settings,
  SettingsChange,
  ShellState,
  SwarmDecisionRecord,
  SwarmDeleteResult,
  SwarmMemberRecord,
  SwarmMessage,
  SwarmPostMessageInput,
  SwarmSnapshot,
  SwarmStartInput,
  SwarmSummary,
  Task,
  TurnOverConfirmation,
  TurnOverResult,
  UpdateQueuedMessageInput,
  WorkerConcurrencyConfig,
  WorkerConcurrencyUpdateInput,
  WorkerOccupancySnapshot,
  WorkerProfilesResponse,
  WorkerProfilesUpdateInput,
} from '@tiny-bunny/shared-contract';
import {
  contextBridge,
  type IpcRendererEvent,
  ipcRenderer,
  webUtils,
} from 'electron';

import {
  type BunnyShellBridge,
  IPC_CHANNELS,
  type ShellLayoutMode,
} from './channels.js';

const docSubscriptionPrefix =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
let nextSubscriptionSeq = 0;
const activeEventSubscriptionIds = new Set<string>();

/**
 * Tracks native host paths observed directly on Chromium-trusted (`event.isTrusted`) OS drop events.
 * Prevents a compromised Renderer from passing arbitrary path strings or synthetic File objects.
 */
const TRUSTED_DROP_TTL_MS = 5_000;
const trustedFolderDropPaths = new Map<string, number>();
const trustedAttachmentDropPaths = new Map<string, number>();

function pruneExpiredTrustedDrops(map: Map<string, number>, now: number): void {
  for (const [droppedPath, expiresAt] of map) {
    if (expiresAt <= now) {
      map.delete(droppedPath);
    }
  }
}

window.addEventListener(
  'drop',
  (event: DragEvent) => {
    if (!event.isTrusted) return;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const now = Date.now();
    pruneExpiredTrustedDrops(trustedFolderDropPaths, now);
    // Keep only the latest trusted OS drop batch for attachment consumption.
    trustedAttachmentDropPaths.clear();
    for (let i = 0; i < files.length; i += 1) {
      const file = files.item(i);
      if (!file) continue;
      try {
        const resolved = webUtils.getPathForFile(file);
        if (resolved) {
          const expiresAt = now + TRUSTED_DROP_TTL_MS;
          trustedFolderDropPaths.set(resolved, expiresAt);
          trustedAttachmentDropPaths.set(resolved, expiresAt);
        }
      } catch {
        // Ignore files without a native OS path.
      }
    }
  },
  true,
);

const realtime: RealtimeChatBridge = Object.freeze({
  pickAttachments(): Promise<readonly AttachmentRef[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimePickAttachments);
  },

  takeDroppedAttachments(): Promise<readonly AttachmentRef[]> {
    const now = Date.now();
    pruneExpiredTrustedDrops(trustedAttachmentDropPaths, now);
    const paths = [...trustedAttachmentDropPaths.keys()];
    trustedAttachmentDropPaths.clear();
    if (paths.length === 0) return Promise.resolve([]);
    return ipcRenderer.invoke(
      IPC_CHANNELS.realtimeRegisterDroppedAttachments,
      paths,
    );
  },

  send(
    conversationId: ConversationId,
    input: SendConversationInput,
  ): Promise<SendConversationResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeSend, conversationId, input);
  },

  listQueue(conversationId: ConversationId): Promise<ConversationQueue> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeListQueue, conversationId);
  },

  subscribeQueue(
    conversationId: ConversationId,
    options: EventSubscription,
    onEvent: (event: ConversationQueueEvent) => void,
  ): () => void {
    const subscriptionId = `${docSubscriptionPrefix}-qsub-${++nextSubscriptionSeq}`;
    let active = true;

    const listener = (
      _event: IpcRendererEvent,
      message: { subscriptionId?: string; event?: ConversationQueueEvent },
    ) => {
      if (!active) return;
      if (
        message?.subscriptionId === subscriptionId &&
        message.event &&
        message.event.queue?.conversationId === conversationId
      ) {
        onEvent(message.event);
      }
    };

    ipcRenderer.on(IPC_CHANNELS.realtimeQueueData, listener);
    ipcRenderer.send(IPC_CHANNELS.realtimeQueueSubscribe, {
      subscriptionId,
      conversationId,
      afterCursor: options?.afterCursor,
    });

    return () => {
      if (!active) return;
      active = false;
      ipcRenderer.removeListener(IPC_CHANNELS.realtimeQueueData, listener);
      ipcRenderer.send(IPC_CHANNELS.realtimeQueueUnsubscribe, subscriptionId);
    };
  },

  updateQueuedMessage(
    conversationId: ConversationId,
    messageId: string,
    input: UpdateQueuedMessageInput,
  ): Promise<ConversationQueue> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.realtimeUpdateQueuedMessage,
      conversationId,
      messageId,
      input,
    );
  },

  reorderQueuedMessages(
    conversationId: ConversationId,
    input: ReorderQueuedMessagesInput,
  ): Promise<ConversationQueue> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.realtimeReorderQueuedMessages,
      conversationId,
      input,
    );
  },

  deleteQueuedMessage(
    conversationId: ConversationId,
    messageId: string,
    input: DeleteQueuedMessageInput,
  ): Promise<ConversationQueue> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.realtimeDeleteQueuedMessage,
      conversationId,
      messageId,
      input,
    );
  },

  stopCurrent(conversationId: ConversationId): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeStopCurrent, conversationId);
  },

  stopTask(taskId: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeStopTask, taskId);
  },

  stopAll(): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.stopAll);
  },

  compactConversation(
    conversationId: ConversationId,
    customInstructions?: string,
  ): Promise<CompactionResult> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.realtimeCompactConversation,
      conversationId,
      customInstructions,
    );
  },

  prepareTurnOver(
    conversationId: ConversationId,
  ): Promise<TurnOverConfirmation> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.realtimePrepareTurnOver,
      conversationId,
    );
  },

  turnOver(
    conversationId: ConversationId,
    input: ConfirmTurnOverInput,
  ): Promise<TurnOverResult> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.realtimeTurnOver,
      conversationId,
      input,
    );
  },
});

const cliAccount: CliAccountBridge = Object.freeze({
  getStatus(): Promise<CliAccountStatus> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountGetStatus);
  },

  setMiniMaxModelSource(source: MiniMaxModelSource): Promise<CliAccountStatus> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountSetMiniMaxSource, source);
  },

  beginCredentialEdit(
    target:
      | { readonly kind: 'minimax' }
      | {
          readonly kind: 'custom';
          readonly providerId?: string;
          readonly protocol: CliProviderProtocol;
          readonly baseUrl: string;
        },
  ): Promise<{ readonly credentialEditId: string } | undefined> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliAccountBeginCredentialEdit,
      target,
    );
  },

  setMiniMaxApiKey(input: {
    readonly credentialEditId: string;
    readonly saveAndUse: boolean;
  }): Promise<CliAccountStatus> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountSetMiniMaxApiKey, input);
  },

  removeMiniMaxApiKey(): Promise<CliAccountStatus> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountRemoveMiniMaxApiKey);
  },

  startOAuth(input: CliOAuthStartInput): Promise<CliOAuthState> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountStartOAuth, input);
  },

  cancelOAuth(
    provider: CliOAuthProvider,
    attemptId: string,
  ): Promise<CliOAuthState> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliAccountCancelOAuth,
      provider,
      attemptId,
    );
  },

  logout(provider: CliOAuthProvider): Promise<CliOAuthState> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountLogout, provider);
  },

  listProviderPresets(): Promise<readonly CliProviderPreset[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountListProviderPresets);
  },

  listProviders(): Promise<readonly CliProviderView[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountListProviders);
  },

  createProvider(input: CliProviderDraft): Promise<CliProviderView> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountCreateProvider, input);
  },

  updateProvider(
    id: string,
    input: CliProviderUpdate,
  ): Promise<CliProviderView> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountUpdateProvider, id, input);
  },

  deleteProvider(id: string, expectedRevision: string): Promise<void> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliAccountDeleteProvider,
      id,
      expectedRevision,
    );
  },

  discoverProviderModels(
    target: CliProviderCandidateTarget,
    input: CliProviderDraft,
  ): Promise<CliProviderCandidate> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliAccountDiscoverProviderModels,
      target,
      input,
    );
  },

  saveProviderCandidate(
    candidateId: string,
    target: CliProviderCandidateTarget,
    modelIds: readonly string[],
  ): Promise<CliProviderView> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliAccountSaveProviderCandidate,
      candidateId,
      target,
      modelIds,
    );
  },

  testProvider(id: string, modelId?: string): Promise<CliProviderTestResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountTestProvider, id, modelId);
  },

  listModels(conversationId?: string): Promise<readonly CliModelOption[]> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliAccountListModels,
      conversationId,
    );
  },

  selectModel(
    selection: CliModelSelection,
    conversationId?: string,
  ): Promise<CliModelSelection> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliAccountSelectModel,
      selection,
      conversationId,
    );
  },

  getAdvisor(): Promise<CliAdvisorState> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountGetAdvisor);
  },

  setAdvisorEnabled(enabled: boolean): Promise<CliAdvisorState> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliAccountSetAdvisorEnabled,
      enabled,
    );
  },

  selectAdvisor(model: CliModelSelection): Promise<CliAdvisorState> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliAccountSelectAdvisor, model);
  },
});

const cliSecurity: CliSecurityBridge = Object.freeze({
  getPermissionMode(
    conversationId?: ConversationId,
  ): Promise<CliPermissionModeState> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliSecurityGetPermissionMode,
      conversationId,
    );
  },

  setPermissionMode(
    mode: CliPermissionMode,
    conversationId?: ConversationId,
  ): Promise<CliPermissionModeState> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliSecuritySetPermissionMode,
      mode,
      conversationId,
    );
  },

  getPermissionOptions(requestId: string): Promise<CliPermissionOptions> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliSecurityGetPermissionOptions,
      requestId,
    );
  },

  replyPermission(
    requestId: string,
    decision: CliPermissionDecision,
  ): Promise<void> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliSecurityReplyPermission,
      requestId,
      decision,
    );
  },

  listRules(): Promise<CliPermissionRules> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliSecurityListRules);
  },

  changeRule(input: CliPermissionRuleChange): Promise<CliPermissionRules> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliSecurityChangeRule, input);
  },

  grantFolder(
    folder: FolderRef,
    access: FolderGrant['access'],
  ): Promise<readonly FolderGrant[]> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliSecurityGrantFolder,
      folder,
      access,
    );
  },

  revokeFolder(folderId: string): Promise<readonly FolderGrant[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliSecurityRevokeFolder, folderId);
  },

  getSandbox(): Promise<CliSandboxStatus> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliSecurityGetSandbox);
  },

  configureSandbox(config: CliSandboxConfig): Promise<CliSandboxStatus> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliSecurityConfigureSandbox, config);
  },
});

const cliChat: CliChatBridge = Object.freeze({
  send(
    conversationId: ConversationId,
    input: CliChatSendInput,
  ): Promise<SendConversationResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatSend, conversationId, input);
  },

  getPlan(conversationId: ConversationId): Promise<CliPlanState> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatGetPlan, conversationId);
  },

  getGoal(
    conversationId: ConversationId,
  ): Promise<{ readonly enabled: boolean; readonly goal?: CliGoal }> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatGetGoal, conversationId);
  },

  createGoal(
    conversationId: ConversationId,
    input: CliGoalInput,
  ): Promise<CliGoal> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliChatCreateGoal,
      conversationId,
      input,
    );
  },

  updateGoal(
    conversationId: ConversationId,
    goalId: string,
    input: CliGoalPatch,
  ): Promise<CliGoal> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliChatUpdateGoal,
      conversationId,
      goalId,
      input,
    );
  },

  deleteGoal(conversationId: ConversationId, goalId: string): Promise<void> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliChatDeleteGoal,
      conversationId,
      goalId,
    );
  },

  getUsage(conversationId: ConversationId): Promise<CliUsageSummary> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatGetUsage, conversationId);
  },

  listSessions(query?: CliSessionListQuery): Promise<CliSessionList> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatListSessions, query);
  },

  getSessionTree(id: ConversationId): Promise<CliSessionTree> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatGetSessionTree, id);
  },

  readSession(id: ConversationId): Promise<readonly ChatMessage[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatReadSession, id);
  },

  updateSession(
    id: ConversationId,
    patch: { readonly title?: string; readonly archived?: boolean },
  ): Promise<CliSession> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatUpdateSession, id, patch);
  },

  forkSession(
    id: ConversationId,
    input: CliSessionForkInput,
  ): Promise<CliSession> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatForkSession, id, input);
  },

  previewRewind(
    id: ConversationId,
    input: CliSessionRewindInput,
  ): Promise<CliRewindPreview> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatPreviewRewind, id, input);
  },

  rewindSession(
    id: ConversationId,
    previewId: string,
  ): Promise<CliRewindResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatRewindSession, id, previewId);
  },

  editMessage(
    id: ConversationId,
    messageId: string,
    text: string,
  ): Promise<void> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliChatEditMessage,
      id,
      messageId,
      text,
    );
  },

  askBtw(id: ConversationId, input: CliBtwInput): Promise<CliBtwResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatAskBtw, id, input);
  },

  getBtw(id: ConversationId, btwId: string): Promise<CliBtwResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatGetBtw, id, btwId);
  },

  getFlag(flag: CliChatFlag): Promise<CliChatFlagState> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatGetFlag, flag);
  },

  setFlag(flag: CliChatFlag, enabled: boolean): Promise<CliChatFlagState> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatSetFlag, flag, enabled);
  },

  listCommands(
    conversationId: ConversationId,
  ): Promise<readonly CliSlashCommand[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliChatListCommands, conversationId);
  },

  executeCommand(
    conversationId: ConversationId,
    input: { readonly commandId: string; readonly args: string },
  ): Promise<CliCommandResult> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliChatExecuteCommand,
      conversationId,
      input,
    );
  },
});

const cliExtensions: CliExtensionsBridge = Object.freeze({
  listMcpServers(): Promise<readonly CliMcpServer[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsListMcpServers);
  },

  getMcpServer(id: string): Promise<CliMcpServer> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsGetMcpServer, id);
  },

  beginMcpServerEdit(id?: string): Promise<CliMcpServerEdit | undefined> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsBeginMcpServerEdit, id);
  },

  createMcpServer(input: CliMcpServerEdit): Promise<CliMcpServer> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsCreateMcpServer, input);
  },

  updateMcpServer(id: string, input: CliMcpServerEdit): Promise<CliMcpServer> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliExtensionsUpdateMcpServer,
      id,
      input,
    );
  },

  setMcpServerEnabled(id: string, enabled: boolean): Promise<CliMcpServer> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliExtensionsSetMcpServerEnabled,
      id,
      enabled,
    );
  },

  deleteMcpServer(id: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsDeleteMcpServer, id);
  },

  probeMcpServer(id: string): Promise<CliMcpProbeResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsProbeMcpServer, id);
  },

  getSessionMcp(
    conversationId: ConversationId,
  ): Promise<CliMcpSessionOverride> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliExtensionsGetSessionMcp,
      conversationId,
    );
  },

  setSessionMcp(
    conversationId: ConversationId,
    input: CliMcpSessionOverride,
  ): Promise<CliMcpSessionOverride> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliExtensionsSetSessionMcp,
      conversationId,
      input,
    );
  },

  getMcpAuth(id: string): Promise<CliMcpAuthAttempt> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsGetMcpAuth, id);
  },

  startMcpAuth(id: string): Promise<CliMcpAuthAttempt> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsStartMcpAuth, id);
  },

  cancelMcpAuth(id: string, attemptId: string): Promise<CliMcpAuthAttempt> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliExtensionsCancelMcpAuth,
      id,
      attemptId,
    );
  },

  clearMcpAuth(id: string): Promise<CliMcpAuthAttempt> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsClearMcpAuth, id);
  },

  listMarketplacePlugins(): Promise<readonly CliPluginListing[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsListMarketplacePlugins);
  },

  listLocalPlugins(): Promise<readonly CliPluginListing[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsListLocalPlugins);
  },

  listInstalledPlugins(): Promise<readonly CliInstalledPlugin[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsListInstalledPlugins);
  },

  pickLocalPlugin(): Promise<
    { readonly packageSelectionId: string; readonly name: string } | undefined
  > {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsPickLocalPlugin);
  },

  installPlugin(input: CliPluginInstallInput): Promise<CliInstalledPlugin> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsInstallPlugin, input);
  },

  setPluginEnabled(id: string, enabled: boolean): Promise<CliInstalledPlugin> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliExtensionsSetPluginEnabled,
      id,
      enabled,
    );
  },

  uninstallPlugin(id: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsUninstallPlugin, id);
  },

  refreshPlugins(): Promise<readonly CliInstalledPlugin[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsRefreshPlugins);
  },

  listSkills(conversationId?: ConversationId): Promise<readonly CliSkill[]> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliExtensionsListSkills,
      conversationId,
    );
  },

  setSkillEnabled(id: string, enabled: boolean): Promise<CliSkill> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliExtensionsSetSkillEnabled,
      id,
      enabled,
    );
  },

  listSkillHub(query?: string): Promise<CliSkillHubCatalog> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsListSkillHub, query);
  },

  previewSkill(
    source: { readonly catalogId: string } | { readonly url: string },
  ): Promise<CliSkillPreview> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliExtensionsPreviewSkill, source);
  },

  installSkill(previewId: string): Promise<CliSkill> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliExtensionsInstallSkill,
      previewId,
    );
  },
});

const cliBridges: CliBridgesBridge = Object.freeze({
  listCronDefinitions(
    query?: CliCronPageQuery,
  ): Promise<CliCronPage<CliCronDefinition>> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesListCronDefinitions,
      query,
    );
  },

  getCronDefinition(cronId: string): Promise<CliCronDefinition> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesGetCronDefinition, cronId);
  },

  createCronDefinition(input: CliCronInput): Promise<CliCronDefinition> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesCreateCronDefinition,
      input,
    );
  },

  updateCronDefinition(
    cronId: string,
    input: Partial<CliCronInput>,
  ): Promise<CliCronDefinition> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesUpdateCronDefinition,
      cronId,
      input,
    );
  },

  deleteCronDefinition(cronId: string): Promise<void> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesDeleteCronDefinition,
      cronId,
    );
  },

  setCronEnabled(cronId: string, enabled: boolean): Promise<CliCronDefinition> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesSetCronEnabled,
      cronId,
      enabled,
    );
  },

  triggerCronRun(cronId: string, requestId: string): Promise<CliCronRun> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesTriggerCronRun,
      cronId,
      requestId,
    );
  },

  listCronRuns(
    cronId: string,
    query?: CliCronPageQuery,
  ): Promise<CliCronPage<CliCronRun>> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesListCronRuns,
      cronId,
      query,
    );
  },

  listHooks(ref: CliHookScopeRef): Promise<CliHookList> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesListHooks, ref);
  },

  beginHookEdit(
    scope: CliHookScope,
    hookId?: string,
    folderId?: string,
  ): Promise<CliHookEdit | undefined> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesBeginHookEdit,
      scope,
      hookId,
      folderId,
    );
  },

  createHook(
    input: CliHookCreate,
  ): Promise<CliHookList & { readonly hookId: string }> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesCreateHook, input);
  },

  updateHook(
    input: CliHookUpdate,
  ): Promise<CliHookList & { readonly hookId: string }> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesUpdateHook, input);
  },

  deleteHook(input: CliHookDelete): Promise<CliHookList> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesDeleteHook, input);
  },

  setHookEnabled(input: CliHookToggle): Promise<CliHookList> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesSetHookEnabled, input);
  },

  setHookScopeEnabled(input: CliHookScopeToggle): Promise<CliHookList> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesSetHookScopeEnabled,
      input,
    );
  },

  getSessionDiff(
    id: ConversationId,
    messageId?: string,
  ): Promise<CliSessionDiff> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesGetSessionDiff,
      id,
      messageId,
    );
  },

  getTurnDiff(
    id: ConversationId,
    selector: CliTurnDiffSelector,
  ): Promise<CliTurnDiff> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesGetTurnDiff, id, selector);
  },

  revertTurnDiff(
    id: ConversationId,
    changeSetId: string,
  ): Promise<CliTurnDiffMutationResult> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesRevertTurnDiff,
      id,
      changeSetId,
    );
  },

  reapplyTurnDiff(
    id: ConversationId,
    changeSetId: string,
  ): Promise<CliTurnDiffMutationResult> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesReapplyTurnDiff,
      id,
      changeSetId,
    );
  },

  getMemoryConfig(): Promise<CliMemoryState> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesGetMemoryConfig);
  },

  updateMemoryConfig(change: CliMemoryChange): Promise<CliMemoryState> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesUpdateMemoryConfig,
      change,
    );
  },

  getUserMemory(): Promise<CliMemoryProfile> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesGetUserMemory);
  },

  writeUserMemory(content: string): Promise<CliMemoryProfile> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesWriteUserMemory, content);
  },

  getAgentMemory(role: CliMemoryRole): Promise<CliMemoryProfile> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesGetAgentMemory, role);
  },

  writeAgentMemory(
    role: CliMemoryRole,
    content: string,
  ): Promise<CliMemoryProfile> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesWriteAgentMemory,
      role,
      content,
    );
  },

  listMemoryTopics(role: CliMemoryRole): Promise<readonly CliMemoryTopic[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesListMemoryTopics, role);
  },

  getMemoryTopic(
    role: CliMemoryRole,
    topicId: string,
  ): Promise<CliMemoryTopicDetail> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesGetMemoryTopic,
      role,
      topicId,
    );
  },

  deleteMemoryTopic(role: CliMemoryRole, topicId: string): Promise<void> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.cliBridgesDeleteMemoryTopic,
      role,
      topicId,
    );
  },

  listSandboxViolations(): Promise<readonly CliSandboxViolation[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.cliBridgesListSandboxViolations);
  },
});

const bridge: BunnyBridge = {
  realtime,
  cliAccount,
  cliSecurity,
  cliChat,
  cliExtensions,
  cliBridges,
  subscribe(
    options: EventSubscription,
    onEvent: (event: CoreEvent) => void,
  ): () => void {
    const subscriptionId = `${docSubscriptionPrefix}-sub-${++nextSubscriptionSeq}`;
    let active = true;
    activeEventSubscriptionIds.add(subscriptionId);

    const listener = (
      _event: IpcRendererEvent,
      message: { subscriptionId?: string; event?: CoreEvent },
    ) => {
      if (!active) return;
      if (message?.subscriptionId === subscriptionId && message.event) {
        onEvent(message.event);
      }
    };

    ipcRenderer.on(IPC_CHANNELS.eventsData, listener);
    ipcRenderer.send(IPC_CHANNELS.eventsSubscribe, {
      subscriptionId,
      afterCursor: options?.afterCursor,
    });

    return () => {
      if (!active) return;
      active = false;
      activeEventSubscriptionIds.delete(subscriptionId);
      ipcRenderer.removeListener(IPC_CHANNELS.eventsData, listener);
      ipcRenderer.send(IPC_CHANNELS.eventsUnsubscribe, subscriptionId);
    };
  },

  onResyncRequired(
    listener: (event: CoreResyncRequiredEvent) => void,
  ): () => void {
    let active = true;
    const ipcListener = (
      _event: IpcRendererEvent,
      message: {
        subscriptionId?: string;
        event?: CoreResyncRequiredEvent;
      },
    ) => {
      if (!active) return;
      if (
        message?.subscriptionId &&
        !activeEventSubscriptionIds.has(message.subscriptionId)
      ) {
        return;
      }
      if (message?.event && message.event.type === 'resync-required') {
        listener(message.event);
      }
    };

    ipcRenderer.on(IPC_CHANNELS.eventsResyncRequired, ipcListener);

    return () => {
      if (!active) return;
      active = false;
      ipcRenderer.removeListener(
        IPC_CHANNELS.eventsResyncRequired,
        ipcListener,
      );
    };
  },

  getSnapshot(): Promise<{ state: ShellState; cursor: string }> {
    return ipcRenderer.invoke(IPC_CHANNELS.getSnapshot);
  },

  turnOver(): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.turnOver);
  },

  stopAll(): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.stopAll);
  },

  replyPermission(id: string, input: PermissionResponse): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.replyPermission, id, input);
  },

  answerQuestions(id: string, input: QuestionResponse): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.answerQuestions, id, input);
  },

  listTasks(): Promise<readonly Task[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.listTasks);
  },

  listLibrary(): Promise<readonly LibraryItem[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.listLibrary);
  },

  openArtifact(artifactId: string, mode?: 'miniapp' | 'system' | 'link') {
    return ipcRenderer.invoke(IPC_CHANNELS.openArtifact, artifactId, mode);
  },

  searchHistory(q: string): Promise<readonly HistoryEntry[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.searchHistory, q);
  },

  queryHistory(
    q: string,
    options?: HistorySearchOptions,
  ): Promise<HistorySearchPage> {
    return ipcRenderer.invoke(IPC_CHANNELS.queryHistory, q, options);
  },

  locateHistoryEntry(
    entryId: string,
    contextRadius?: number,
  ): Promise<HistoryEntryContext | null> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.locateHistoryEntry,
      entryId,
      contextRadius,
    );
  },

  markNoticeRead(noticeId: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.markNoticeRead, noticeId);
  },

  readMessages(sessionId: string): Promise<readonly ChatMessage[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.readMessages, sessionId);
  },

  listMiniApps(): Promise<readonly MiniApp[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.listMiniApps);
  },

  getMiniAppDetail(appId: string): Promise<DetailState> {
    return ipcRenderer.invoke(IPC_CHANNELS.getMiniAppDetail, appId);
  },

  updateMiniAppPlugins(
    appId: string,
    pluginIds: readonly string[],
  ): Promise<void> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.updateMiniAppPlugins,
      appId,
      pluginIds,
    );
  },

  openMiniApp(
    appId: string,
    options?: { readonly artifactId?: string },
  ): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.openMiniApp, appId, options);
  },

  chooseFolder(): Promise<FolderRef | undefined> {
    return ipcRenderer.invoke(IPC_CHANNELS.chooseFolder);
  },

  stopMiniApp(appId: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.stopMiniApp, appId);
  },

  turnOverMiniApp(appId: string, input?: DetailTurnOver): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.turnOverMiniApp, appId, input);
  },

  getSettings(): Promise<Settings> {
    return ipcRenderer.invoke(IPC_CHANNELS.getSettings);
  },

  updateSettings(change: SettingsChange): Promise<Settings> {
    return ipcRenderer.invoke(IPC_CHANNELS.updateSettings, change);
  },

  listWorkerProfiles(): Promise<WorkerProfilesResponse> {
    return ipcRenderer.invoke(IPC_CHANNELS.workersListProfiles);
  },

  updateWorkerProfiles(
    input: WorkerProfilesUpdateInput,
  ): Promise<WorkerProfilesResponse> {
    return ipcRenderer.invoke(IPC_CHANNELS.workersUpdateProfiles, input);
  },

  getWorkerOccupancy(): Promise<WorkerOccupancySnapshot> {
    return ipcRenderer.invoke(IPC_CHANNELS.workersGetOccupancy);
  },

  getWorkerConcurrency(): Promise<WorkerConcurrencyConfig> {
    return ipcRenderer.invoke(IPC_CHANNELS.workersGetConcurrency);
  },

  updateWorkerConcurrency(
    input: WorkerConcurrencyUpdateInput,
  ): Promise<WorkerConcurrencyConfig> {
    return ipcRenderer.invoke(IPC_CHANNELS.workersUpdateConcurrency, input);
  },

  listWorkerAdapters(): Promise<readonly ExternalWorkerProbePublic[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.workersListAdapters);
  },

  listRetainedWorktrees(): Promise<readonly RetainedWorktreeRecord[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.workersListRetainedWorktrees);
  },

  cleanupRetainedWorktree(
    id: string,
    options?: RetainedWorktreeCleanupInput,
  ): Promise<RetainedWorktreeCleanupResult> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.workersCleanupRetainedWorktree,
      id,
      options,
    );
  },

  listSwarms(): Promise<readonly SwarmSummary[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmList);
  },

  startSwarm(input: SwarmStartInput): Promise<SwarmSnapshot> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmStart, input);
  },

  getSwarm(id: string): Promise<SwarmSnapshot> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmGet, id);
  },

  listSwarmMessages(
    id: string,
    sinceSeq?: number,
    limit?: number,
  ): Promise<readonly SwarmMessage[]> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.swarmListMessages,
      id,
      sinceSeq,
      limit,
    );
  },

  postSwarmMessage(
    id: string,
    text: string,
    options?: {
      readonly mentions?: readonly string[];
      readonly kind?: SwarmPostMessageInput['kind'];
    },
  ): Promise<SwarmMessage> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmPostMessage, id, text, options);
  },

  stopSwarm(id: string): Promise<SwarmSnapshot> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmStop, id);
  },

  finishSwarm(id: string, summary?: string): Promise<SwarmSnapshot> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmFinish, id, summary);
  },

  stopSwarmMember(
    swarmId: string,
    memberId: string,
  ): Promise<SwarmMemberRecord> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmMemberStop, swarmId, memberId);
  },

  killSwarmMember(swarmId: string, memberId: string): Promise<SwarmSnapshot> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmMemberKill, swarmId, memberId);
  },

  deleteSwarm(
    id: string,
    options?: { readonly force?: boolean },
  ): Promise<SwarmDeleteResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmDelete, id, options);
  },

  listSwarmDecisions(
    id: string,
    options?: { readonly pendingOnly?: boolean },
  ): Promise<readonly SwarmDecisionRecord[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.swarmListDecisions, id, options);
  },

  replySwarmDecision(
    swarmId: string,
    decisionId: string,
    decision: PermissionReply,
  ): Promise<SwarmDecisionRecord> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.swarmReplyDecision,
      swarmId,
      decisionId,
      decision,
    );
  },
};

const shellBridge: BunnyShellBridge = {
  setLayoutMode(mode: ShellLayoutMode): void {
    ipcRenderer.send(IPC_CHANNELS.shellLayoutMode, mode);
  },

  resolveDroppedFiles(files: readonly File[]): Promise<readonly FolderRef[]> {
    const now = Date.now();
    pruneExpiredTrustedDrops(trustedFolderDropPaths, now);
    const paths: string[] = [];
    for (const file of files) {
      if (!(file instanceof File)) continue;
      try {
        const resolved = webUtils.getPathForFile(file);
        if (resolved && trustedFolderDropPaths.has(resolved)) {
          trustedFolderDropPaths.delete(resolved);
          paths.push(resolved);
        }
      } catch {
        // Ignore files without a host filesystem path.
      }
    }
    if (paths.length === 0) return Promise.resolve([]);
    return ipcRenderer.invoke(IPC_CHANNELS.resolveDroppedFiles, paths);
  },
};

contextBridge.exposeInMainWorld('tinyBunny', Object.freeze(bridge));
contextBridge.exposeInMainWorld('tinyBunnyShell', Object.freeze(shellBridge));
