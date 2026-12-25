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
} as const
