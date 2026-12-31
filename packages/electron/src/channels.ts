import type { FolderRef } from '@tiny-bunny/shared-contract';

export type ShellLayoutMode = 'narrow' | 'expanded' | 'desk';

export interface BunnyShellBridge {
  setLayoutMode(mode: ShellLayoutMode): void;
  resolveDroppedFiles(files: readonly File[]): Promise<readonly FolderRef[]>;
}

export const IPC_CHANNELS = {
  getSnapshot: 'tiny-bunny:get-snapshot',
  turnOver: 'tiny-bunny:turn-over',
  stopAll: 'tiny-bunny:stop-all',
  replyPermission: 'tiny-bunny:reply-permission',
  answerQuestions: 'tiny-bunny:answer-questions',
  listTasks: 'tiny-bunny:list-tasks',
  listLibrary: 'tiny-bunny:list-library',
  openArtifact: 'tiny-bunny:open-artifact',
  searchHistory: 'tiny-bunny:search-history',
  queryHistory: 'tiny-bunny:query-history',
  locateHistoryEntry: 'tiny-bunny:locate-history-entry',
  historyDeleteEntry: 'tiny-bunny:history:delete-entry',
  markNoticeRead: 'tiny-bunny:mark-notice-read',
  readMessages: 'tiny-bunny:read-messages',
  listMiniApps: 'tiny-bunny:list-miniapps',
  getMiniAppDetail: 'tiny-bunny:get-miniapp-detail',
  updateMiniAppPlugins: 'tiny-bunny:update-miniapp-plugins',
  openMiniApp: 'tiny-bunny:open-miniapp',
  stopMiniApp: 'tiny-bunny:stop-miniapp',
  turnOverMiniApp: 'tiny-bunny:turn-over-miniapp',
  chooseFolder: 'tiny-bunny:choose-folder',
  resolveDroppedFiles: 'tiny-bunny:resolve-dropped-files',
  getSettings: 'tiny-bunny:get-settings',
  updateSettings: 'tiny-bunny:update-settings',
  eventsSubscribe: 'tiny-bunny:events:subscribe',
  eventsUnsubscribe: 'tiny-bunny:events:unsubscribe',
  eventsData: 'tiny-bunny:events:data',
  eventsResyncRequired: 'tiny-bunny:events:resync-required',
  shellLayoutMode: 'tiny-bunny:shell:layout-mode',
  realtimePickAttachments: 'tiny-bunny:realtime:pick-attachments',
  realtimeRegisterDroppedAttachments:
    'tiny-bunny:realtime:register-dropped-attachments',
  realtimeSend: 'tiny-bunny:realtime:send',
  realtimeListQueue: 'tiny-bunny:realtime:list-queue',
  realtimeQueueSubscribe: 'tiny-bunny:realtime:queue:subscribe',
  realtimeQueueUnsubscribe: 'tiny-bunny:realtime:queue:unsubscribe',
  realtimeQueueData: 'tiny-bunny:realtime:queue:data',
  realtimeUpdateQueuedMessage: 'tiny-bunny:realtime:update-queued-message',
  realtimeReorderQueuedMessages: 'tiny-bunny:realtime:reorder-queued-messages',
  realtimeDeleteQueuedMessage: 'tiny-bunny:realtime:delete-queued-message',
  realtimeStopCurrent: 'tiny-bunny:realtime:stop-current',
  realtimeStopTask: 'tiny-bunny:realtime:stop-task',
  realtimeCompactConversation: 'tiny-bunny:realtime:compact-conversation',
  realtimePrepareTurnOver: 'tiny-bunny:realtime:prepare-turn-over',
  realtimeTurnOver: 'tiny-bunny:realtime:turn-over',
  cliAccountGetStatus: 'tiny-bunny:cli-account:get-status',
  cliAccountSetMiniMaxSource: 'tiny-bunny:cli-account:set-minimax-source',
  cliAccountBeginCredentialEdit: 'tiny-bunny:cli-account:begin-credential-edit',
  cliAccountSetMiniMaxApiKey: 'tiny-bunny:cli-account:set-minimax-api-key',
  cliAccountRemoveMiniMaxApiKey:
    'tiny-bunny:cli-account:remove-minimax-api-key',
  cliAccountStartOAuth: 'tiny-bunny:cli-account:oauth-start',
  cliAccountCancelOAuth: 'tiny-bunny:cli-account:oauth-cancel',
  cliAccountLogout: 'tiny-bunny:cli-account:oauth-logout',
  cliAccountListProviderPresets: 'tiny-bunny:cli-account:list-provider-presets',
  cliAccountListProviders: 'tiny-bunny:cli-account:list-providers',
  cliAccountCreateProvider: 'tiny-bunny:cli-account:create-provider',
  cliAccountUpdateProvider: 'tiny-bunny:cli-account:update-provider',
  cliAccountDeleteProvider: 'tiny-bunny:cli-account:delete-provider',
  cliAccountDiscoverProviderModels:
    'tiny-bunny:cli-account:discover-provider-models',
  cliAccountSaveProviderCandidate:
    'tiny-bunny:cli-account:save-provider-candidate',
  cliAccountTestProvider: 'tiny-bunny:cli-account:test-provider',
  cliAccountListModels: 'tiny-bunny:cli-account:list-models',
  cliAccountSelectModel: 'tiny-bunny:cli-account:select-model',
  cliAccountGetAdvisor: 'tiny-bunny:cli-account:get-advisor',
  cliAccountSetAdvisorEnabled: 'tiny-bunny:cli-account:set-advisor-enabled',
  cliAccountSelectAdvisor: 'tiny-bunny:cli-account:select-advisor',
  cliSecurityGetPermissionMode: 'tiny-bunny:cli-security:get-permission-mode',
  cliSecuritySetPermissionMode: 'tiny-bunny:cli-security:set-permission-mode',
  cliSecurityGetPermissionOptions:
    'tiny-bunny:cli-security:get-permission-options',
  cliSecurityReplyPermission: 'tiny-bunny:cli-security:reply-permission',
  cliSecurityListRules: 'tiny-bunny:cli-security:list-rules',
  cliSecurityChangeRule: 'tiny-bunny:cli-security:change-rule',
  cliSecurityGrantFolder: 'tiny-bunny:cli-security:grant-folder',
  cliSecurityRevokeFolder: 'tiny-bunny:cli-security:revoke-folder',
  cliSecurityGetSandbox: 'tiny-bunny:cli-security:get-sandbox',
  cliSecurityConfigureSandbox: 'tiny-bunny:cli-security:configure-sandbox',
  cliChatSend: 'tiny-bunny:cli-chat:send',
  cliChatGetPlan: 'tiny-bunny:cli-chat:get-plan',
  cliChatGetGoal: 'tiny-bunny:cli-chat:get-goal',
  cliChatCreateGoal: 'tiny-bunny:cli-chat:create-goal',
  cliChatUpdateGoal: 'tiny-bunny:cli-chat:update-goal',
  cliChatDeleteGoal: 'tiny-bunny:cli-chat:delete-goal',
  cliChatGetUsage: 'tiny-bunny:cli-chat:get-usage',
  cliChatListSessions: 'tiny-bunny:cli-chat:list-sessions',
  cliChatGetSessionTree: 'tiny-bunny:cli-chat:get-session-tree',
  cliChatReadSession: 'tiny-bunny:cli-chat:read-session',
  cliChatUpdateSession: 'tiny-bunny:cli-chat:update-session',
  cliChatForkSession: 'tiny-bunny:cli-chat:fork-session',
  cliChatPreviewRewind: 'tiny-bunny:cli-chat:preview-rewind',
  cliChatRewindSession: 'tiny-bunny:cli-chat:rewind-session',
  cliChatEditMessage: 'tiny-bunny:cli-chat:edit-message',
  cliChatAskBtw: 'tiny-bunny:cli-chat:ask-btw',
  cliChatGetBtw: 'tiny-bunny:cli-chat:get-btw',
  cliChatGetFlag: 'tiny-bunny:cli-chat:get-flag',
  cliChatSetFlag: 'tiny-bunny:cli-chat:set-flag',
  cliChatListCommands: 'tiny-bunny:cli-chat:list-commands',
  cliChatExecuteCommand: 'tiny-bunny:cli-chat:execute-command',
  cliExtensionsListMcpServers: 'tiny-bunny:cli-extensions:mcp:list-servers',
  cliExtensionsGetMcpServer: 'tiny-bunny:cli-extensions:mcp:get-server',
  cliExtensionsBeginMcpServerEdit: 'tiny-bunny:cli-extensions:mcp:begin-edit',
  cliExtensionsCreateMcpServer: 'tiny-bunny:cli-extensions:mcp:create-server',
  cliExtensionsUpdateMcpServer: 'tiny-bunny:cli-extensions:mcp:update-server',
  cliExtensionsSetMcpServerEnabled: 'tiny-bunny:cli-extensions:mcp:set-enabled',
  cliExtensionsDeleteMcpServer: 'tiny-bunny:cli-extensions:mcp:delete-server',
  cliExtensionsProbeMcpServer: 'tiny-bunny:cli-extensions:mcp:probe-server',
  cliExtensionsGetSessionMcp: 'tiny-bunny:cli-extensions:mcp:get-session',
  cliExtensionsSetSessionMcp: 'tiny-bunny:cli-extensions:mcp:set-session',
  cliExtensionsGetMcpAuth: 'tiny-bunny:cli-extensions:mcp:get-auth',
  cliExtensionsStartMcpAuth: 'tiny-bunny:cli-extensions:mcp:start-auth',
  cliExtensionsCancelMcpAuth: 'tiny-bunny:cli-extensions:mcp:cancel-auth',
  cliExtensionsClearMcpAuth: 'tiny-bunny:cli-extensions:mcp:clear-auth',
  cliExtensionsListMarketplacePlugins:
    'tiny-bunny:cli-extensions:plugins:list-marketplace',
  cliExtensionsListLocalPlugins: 'tiny-bunny:cli-extensions:plugins:list-local',
  cliExtensionsListInstalledPlugins:
    'tiny-bunny:cli-extensions:plugins:list-installed',
  cliExtensionsPickLocalPlugin: 'tiny-bunny:cli-extensions:plugins:pick-local',
  cliExtensionsInstallPlugin: 'tiny-bunny:cli-extensions:plugins:install',
  cliExtensionsSetPluginEnabled:
    'tiny-bunny:cli-extensions:plugins:set-enabled',
  cliExtensionsUninstallPlugin: 'tiny-bunny:cli-extensions:plugins:uninstall',
  cliExtensionsRefreshPlugins: 'tiny-bunny:cli-extensions:plugins:refresh',
  cliExtensionsListSkills: 'tiny-bunny:cli-extensions:skills:list',
  cliExtensionsSetSkillEnabled: 'tiny-bunny:cli-extensions:skills:set-enabled',
  cliExtensionsListSkillHub: 'tiny-bunny:cli-extensions:skills:list-hub',
  cliExtensionsPreviewSkill: 'tiny-bunny:cli-extensions:skills:preview',
  cliExtensionsInstallSkill: 'tiny-bunny:cli-extensions:skills:install',
  cliBridgesListCronDefinitions: 'tiny-bunny:cli-bridges:cron:list-definitions',
  cliBridgesGetCronDefinition: 'tiny-bunny:cli-bridges:cron:get-definition',
  cliBridgesCreateCronDefinition:
    'tiny-bunny:cli-bridges:cron:create-definition',
  cliBridgesUpdateCronDefinition:
    'tiny-bunny:cli-bridges:cron:update-definition',
  cliBridgesDeleteCronDefinition:
    'tiny-bunny:cli-bridges:cron:delete-definition',
  cliBridgesSetCronEnabled: 'tiny-bunny:cli-bridges:cron:set-enabled',
  cliBridgesTriggerCronRun: 'tiny-bunny:cli-bridges:cron:trigger-run',
  cliBridgesListCronRuns: 'tiny-bunny:cli-bridges:cron:list-runs',
  cliBridgesListHooks: 'tiny-bunny:cli-bridges:hooks:list',
  cliBridgesBeginHookEdit: 'tiny-bunny:cli-bridges:hooks:begin-edit',
  cliBridgesCreateHook: 'tiny-bunny:cli-bridges:hooks:create',
  cliBridgesUpdateHook: 'tiny-bunny:cli-bridges:hooks:update',
  cliBridgesDeleteHook: 'tiny-bunny:cli-bridges:hooks:delete',
  cliBridgesSetHookEnabled: 'tiny-bunny:cli-bridges:hooks:set-enabled',
  cliBridgesSetHookScopeEnabled:
    'tiny-bunny:cli-bridges:hooks:set-scope-enabled',
  cliBridgesGetSessionDiff: 'tiny-bunny:cli-bridges:diff:get-session',
  cliBridgesGetTurnDiff: 'tiny-bunny:cli-bridges:diff:get-turn',
  cliBridgesRevertTurnDiff: 'tiny-bunny:cli-bridges:diff:revert-turn',
  cliBridgesReapplyTurnDiff: 'tiny-bunny:cli-bridges:diff:reapply-turn',
  cliBridgesGetMemoryConfig: 'tiny-bunny:cli-bridges:memory:get-config',
  cliBridgesUpdateMemoryConfig: 'tiny-bunny:cli-bridges:memory:update-config',
  cliBridgesGetUserMemory: 'tiny-bunny:cli-bridges:memory:get-user',
  cliBridgesWriteUserMemory: 'tiny-bunny:cli-bridges:memory:write-user',
  cliBridgesGetAgentMemory: 'tiny-bunny:cli-bridges:memory:get-agent',
  cliBridgesWriteAgentMemory: 'tiny-bunny:cli-bridges:memory:write-agent',
  cliBridgesListMemoryTopics: 'tiny-bunny:cli-bridges:memory:list-topics',
  cliBridgesGetMemoryTopic: 'tiny-bunny:cli-bridges:memory:get-topic',
  cliBridgesDeleteMemoryTopic: 'tiny-bunny:cli-bridges:memory:delete-topic',
  cliBridgesListSandboxViolations:
    'tiny-bunny:cli-bridges:sandbox:list-violations',
  workersListProfiles: 'tiny-bunny:workers:list-profiles',
  workersUpdateProfiles: 'tiny-bunny:workers:update-profiles',
  workersGetOccupancy: 'tiny-bunny:workers:get-occupancy',
  workersGetConcurrency: 'tiny-bunny:workers:get-concurrency',
  workersUpdateConcurrency: 'tiny-bunny:workers:update-concurrency',
  workersListAdapters: 'tiny-bunny:workers:list-adapters',
  workersListRetainedWorktrees: 'tiny-bunny:workers:list-retained-worktrees',
  workersCleanupRetainedWorktree:
    'tiny-bunny:workers:cleanup-retained-worktree',
  swarmList: 'tiny-bunny:swarm:list',
  swarmStart: 'tiny-bunny:swarm:start',
  swarmGet: 'tiny-bunny:swarm:get',
  swarmListMessages: 'tiny-bunny:swarm:list-messages',
  swarmPostMessage: 'tiny-bunny:swarm:post-message',
  swarmStop: 'tiny-bunny:swarm:stop',
  swarmFinish: 'tiny-bunny:swarm:finish',
  swarmMemberStop: 'tiny-bunny:swarm:member-stop',
  swarmMemberKill: 'tiny-bunny:swarm:member-kill',
  swarmDelete: 'tiny-bunny:swarm:delete',
  swarmListDecisions: 'tiny-bunny:swarm:list-decisions',
  swarmReplyDecision: 'tiny-bunny:swarm:reply-decision',
} as const;

export const ADVANCED_IPC_ENV_VAR = 'TINY_BUNNY_ADVANCED_IPC';

/**
 * Unmounted Renderer IPC channels gated behind `TINY_BUNNY_ADVANCED_IPC=1`.
 * When the flag is off (default), Main does not register `ipcMain.handle` for these channels.
 * Mounted channels (`cliChatGetUsage`, `cliChatAskBtw`, `cliChatGetBtw`, `cliChatListCommands`,
 * `cliChatExecuteCommand`, `cliBridgesGetSessionDiff`, `cliBridgesListSandboxViolations`) stay enabled.
 */
export const ADVANCED_IPC_CHANNELS: ReadonlySet<string> = new Set([
  // Unmounted cli-chat capabilities
  IPC_CHANNELS.cliChatSend,
  IPC_CHANNELS.cliChatGetPlan,
  IPC_CHANNELS.cliChatGetGoal,
  IPC_CHANNELS.cliChatCreateGoal,
  IPC_CHANNELS.cliChatUpdateGoal,
  IPC_CHANNELS.cliChatDeleteGoal,
  IPC_CHANNELS.cliChatListSessions,
  IPC_CHANNELS.cliChatGetSessionTree,
  IPC_CHANNELS.cliChatReadSession,
  IPC_CHANNELS.cliChatUpdateSession,
  IPC_CHANNELS.cliChatForkSession,
  IPC_CHANNELS.cliChatPreviewRewind,
  IPC_CHANNELS.cliChatRewindSession,
  IPC_CHANNELS.cliChatEditMessage,
  IPC_CHANNELS.cliChatGetFlag,
  IPC_CHANNELS.cliChatSetFlag,
  // Unmounted cli-bridges capabilities (CliBridgesPanel.tsx was removed in PR #78)
  IPC_CHANNELS.cliBridgesListCronDefinitions,
  IPC_CHANNELS.cliBridgesGetCronDefinition,
  IPC_CHANNELS.cliBridgesCreateCronDefinition,
  IPC_CHANNELS.cliBridgesUpdateCronDefinition,
  IPC_CHANNELS.cliBridgesDeleteCronDefinition,
  IPC_CHANNELS.cliBridgesSetCronEnabled,
  IPC_CHANNELS.cliBridgesTriggerCronRun,
  IPC_CHANNELS.cliBridgesListCronRuns,
  IPC_CHANNELS.cliBridgesListHooks,
  IPC_CHANNELS.cliBridgesBeginHookEdit,
  IPC_CHANNELS.cliBridgesCreateHook,
  IPC_CHANNELS.cliBridgesUpdateHook,
  IPC_CHANNELS.cliBridgesDeleteHook,
  IPC_CHANNELS.cliBridgesSetHookEnabled,
  IPC_CHANNELS.cliBridgesSetHookScopeEnabled,
  IPC_CHANNELS.cliBridgesGetTurnDiff,
  IPC_CHANNELS.cliBridgesRevertTurnDiff,
  IPC_CHANNELS.cliBridgesReapplyTurnDiff,
  IPC_CHANNELS.cliBridgesGetMemoryConfig,
  IPC_CHANNELS.cliBridgesUpdateMemoryConfig,
  IPC_CHANNELS.cliBridgesGetUserMemory,
  IPC_CHANNELS.cliBridgesWriteUserMemory,
  IPC_CHANNELS.cliBridgesGetAgentMemory,
  IPC_CHANNELS.cliBridgesWriteAgentMemory,
  IPC_CHANNELS.cliBridgesListMemoryTopics,
  IPC_CHANNELS.cliBridgesGetMemoryTopic,
  IPC_CHANNELS.cliBridgesDeleteMemoryTopic,
]);

export function isAdvancedIpcEnabled(
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  const source =
    env ??
    (typeof process !== 'undefined' && process?.env ? process.env : undefined);
  return source?.[ADVANCED_IPC_ENV_VAR] === '1';
}

export function isIpcChannelAllowed(
  channel: string,
  advancedEnabled = isAdvancedIpcEnabled(),
): boolean {
  return advancedEnabled || !ADVANCED_IPC_CHANNELS.has(channel);
}

export function filterIpcInvokeHandlers<
  T extends readonly [string, ...unknown[]],
>(
  handlers: readonly T[],
  advancedEnabled = isAdvancedIpcEnabled(),
): readonly T[] {
  if (advancedEnabled) return handlers;
  return handlers.filter(([channel]) => !ADVANCED_IPC_CHANNELS.has(channel));
}

/**
 * Isolated IPC channels bound strictly to managed MiniApp WebContentsView frames.
 * Main verifies sender webContents identity and exact origin on every call.
 */
export const MINIAPP_IPC_CHANNELS = {
  bootstrap: 'tiny-bunny:miniapp:bootstrap',
  messageAppend: 'tiny-bunny:miniapp:message-append',
  windowGetState: 'tiny-bunny:miniapp:window:get-state',
  windowUpdate: 'tiny-bunny:miniapp:window:update',
  windowFocus: 'tiny-bunny:miniapp:window:focus',
  windowStateChanged: 'tiny-bunny:miniapp:window:state-changed',
  agentCall: 'tiny-bunny:miniapp:agent:call',
  agentStreamStart: 'tiny-bunny:miniapp:agent:stream-start',
  agentStreamEvent: 'tiny-bunny:miniapp:agent:stream-event',
  agentCancel: 'tiny-bunny:miniapp:agent:cancel',
} as const;
