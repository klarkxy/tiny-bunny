import type { FolderRef } from '@tiny-bunny/shared-contract'

export type ShellLayoutMode = 'narrow' | 'expanded' | 'desk'

export interface BunnyShellBridge {
  setLayoutMode(mode: ShellLayoutMode): void
  resolveDroppedFiles(files: readonly File[]): Promise<readonly FolderRef[]>
}

export const IPC_CHANNELS = {
  getSnapshot: 'tiny-bunny:get-snapshot',
  wish: 'tiny-bunny:wish',
  turnOver: 'tiny-bunny:turn-over',
  stopAll: 'tiny-bunny:stop-all',
  replyPermission: 'tiny-bunny:reply-permission',
  answerQuestions: 'tiny-bunny:answer-questions',
  listTasks: 'tiny-bunny:list-tasks',
  listLibrary: 'tiny-bunny:list-library',
  searchHistory: 'tiny-bunny:search-history',
  markNoticeRead: 'tiny-bunny:mark-notice-read',
  readMessages: 'tiny-bunny:read-messages',
  listMiniApps: 'tiny-bunny:list-miniapps',
  getMiniAppDetail: 'tiny-bunny:get-miniapp-detail',
  updateMiniAppPlugins: 'tiny-bunny:update-miniapp-plugins',
  openMiniApp: 'tiny-bunny:open-miniapp',
  stopMiniApp: 'tiny-bunny:stop-miniapp',
  chatMiniApp: 'tiny-bunny:chat-miniapp',
  turnOverMiniApp: 'tiny-bunny:turn-over-miniapp',
  chooseFolder: 'tiny-bunny:choose-folder',
  resolveDroppedFiles: 'tiny-bunny:resolve-dropped-files',
  getSettings: 'tiny-bunny:get-settings',
  updateSettings: 'tiny-bunny:update-settings',
  eventsSubscribe: 'tiny-bunny:events:subscribe',
  eventsUnsubscribe: 'tiny-bunny:events:unsubscribe',
  eventsData: 'tiny-bunny:events:data',
  shellLayoutMode: 'tiny-bunny:shell:layout-mode',
  realtimePickAttachments: 'tiny-bunny:realtime:pick-attachments',
  realtimeRegisterDroppedAttachments: 'tiny-bunny:realtime:register-dropped-attachments',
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
} as const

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
} as const
