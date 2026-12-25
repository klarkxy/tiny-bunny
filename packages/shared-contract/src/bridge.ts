import type { ChatMessage, HistoryEntry, Wish } from './conversation.js'
import type { PermissionResponse, QuestionResponse } from './cards.js'
import type { CoreEvent, EventSubscription } from './events.js'
import type { Settings, SettingsChange } from './settings.js'
import type { DetailState, LibraryItem, MiniApp, Task } from './workspace.js'
import type { ShellState } from './workspace.js'

/** Omission keeps the app's default selection; an empty list explicitly selects none. */
export interface DetailTurnOver { pluginIds?: readonly string[] }

/** Narrow preload API for the shell. No generic invoke/fetch, arbitrary channels or view handles. */
export interface BunnyBridge {
  /** Subscribe from the last applied SSE cursor; omitted cursor starts at the live edge. */
  subscribe(options: EventSubscription, onEvent: (event: CoreEvent) => void): () => void
  getSnapshot(): Promise<{ state: ShellState; cursor: string }>
  wish(input: Wish): Promise<void>
  turnOver(): Promise<void>
  stopAll(): Promise<void>
  replyPermission(id: string, input: PermissionResponse): Promise<void>
  answerQuestions(id: string, input: QuestionResponse): Promise<void>
  listTasks(): Promise<readonly Task[]>
  listLibrary(): Promise<readonly LibraryItem[]>
  searchHistory(q: string): Promise<readonly HistoryEntry[]>
  markNoticeRead(noticeId: string): Promise<void>
  readMessages(sessionId: string): Promise<readonly ChatMessage[]>
  listMiniApps(): Promise<readonly MiniApp[]>
  getMiniAppDetail(appId: string): Promise<DetailState>
  /** Plugin selection is staged and takes effect on that app's next segment. */
  updateMiniAppPlugins(appId: string, pluginIds: readonly string[]): Promise<void>
  openMiniApp(appId: string): Promise<void>
  /** Native dialog and OS drag/drop path resolution stay in Electron Main. */
  chooseFolder(): Promise<import('./conversation.js').FolderRef | undefined>
  resolveDroppedPaths(paths: readonly string[]): Promise<readonly import('./conversation.js').FolderRef[]>
  stopMiniApp(appId: string): Promise<void>
  chatMiniApp(appId: string, input: Wish): Promise<void>
  turnOverMiniApp(appId: string, input?: DetailTurnOver): Promise<void>
  getSettings(): Promise<Settings>
  updateSettings(change: SettingsChange): Promise<Settings>
}
