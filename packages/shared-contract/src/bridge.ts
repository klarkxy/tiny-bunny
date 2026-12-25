import type { ChatMessage, HistoryEntry, Wish } from './conversation.js'
import type { PermissionResponse, QuestionResponse } from './cards.js'
import type { CoreEvent, EventSubscription } from './events.js'
import type { Settings, SettingsChange } from './settings.js'
import type { LibraryItem, MiniApp, Task } from './workspace.js'

/** Omission keeps the app's default selection; an empty list explicitly selects none. */
export interface DetailTurnOver { pluginIds?: readonly string[] }

/** Narrow preload API for the shell. No generic invoke/fetch, arbitrary channels or view handles. */
export interface BunnyBridge {
  subscribe(options: EventSubscription, onEvent: (event: CoreEvent) => void): () => void
  wish(input: Wish): Promise<void>
  turnOver(): Promise<void>
  stopAll(): Promise<void>
  replyPermission(id: string, input: PermissionResponse): Promise<void>
  answerQuestions(id: string, input: QuestionResponse): Promise<void>
  listTasks(): Promise<readonly Task[]>
  listLibrary(): Promise<readonly LibraryItem[]>
  searchHistory(q: string): Promise<readonly HistoryEntry[]>
  readMessages(sessionId: string): Promise<readonly ChatMessage[]>
  listMiniApps(): Promise<readonly MiniApp[]>
  openMiniApp(appId: string): Promise<void>
  stopMiniApp(appId: string): Promise<void>
  chatMiniApp(appId: string, input: Wish): Promise<void>
  turnOverMiniApp(appId: string, input?: DetailTurnOver): Promise<void>
  getSettings(): Promise<Settings>
  updateSettings(change: SettingsChange): Promise<Settings>
}
