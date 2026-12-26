import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'

import type {
  AttachmentRef,
  BunnyBridge,
  ChatMessage,
  CompactionResult,
  ConfirmTurnOverInput,
  ConversationId,
  ConversationQueue,
  ConversationQueueEvent,
  CoreEvent,
  DeleteQueuedMessageInput,
  DetailState,
  DetailTurnOver,
  EventSubscription,
  FolderRef,
  HistoryEntry,
  LibraryItem,
  MiniApp,
  PermissionResponse,
  QuestionResponse,
  RealtimeChatBridge,
  ReorderQueuedMessagesInput,
  SendConversationInput,
  SendConversationResult,
  Settings,
  SettingsChange,
  ShellState,
  Task,
  TurnOverConfirmation,
  TurnOverResult,
  UpdateQueuedMessageInput,
  Wish,
} from '@tiny-bunny/shared-contract'

import { IPC_CHANNELS, type BunnyShellBridge, type ShellLayoutMode } from './channels.js'

const docSubscriptionPrefix =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
let nextSubscriptionSeq = 0

/**
 * Tracks native host paths observed directly on Chromium-trusted (`event.isTrusted`) OS drop events.
 * Prevents a compromised Renderer from passing arbitrary path strings or synthetic File objects.
 */
const TRUSTED_DROP_TTL_MS = 5_000
const trustedFolderDropPaths = new Map<string, number>()
const trustedAttachmentDropPaths = new Map<string, number>()

function pruneExpiredTrustedDrops(map: Map<string, number>, now: number): void {
  for (const [droppedPath, expiresAt] of map) {
    if (expiresAt <= now) {
      map.delete(droppedPath)
    }
  }
}

window.addEventListener(
  'drop',
  (event: DragEvent) => {
    if (!event.isTrusted) return
    const files = event.dataTransfer?.files
    if (!files || files.length === 0) return
    const now = Date.now()
    pruneExpiredTrustedDrops(trustedFolderDropPaths, now)
    // Keep only the latest trusted OS drop batch for attachment consumption.
    trustedAttachmentDropPaths.clear()
    for (let i = 0; i < files.length; i += 1) {
      const file = files.item(i)
      if (!file) continue
      try {
        const resolved = webUtils.getPathForFile(file)
        if (resolved) {
          const expiresAt = now + TRUSTED_DROP_TTL_MS
          trustedFolderDropPaths.set(resolved, expiresAt)
          trustedAttachmentDropPaths.set(resolved, expiresAt)
        }
      } catch {
        // Ignore files without a native OS path.
      }
    }
  },
  true,
)

const realtime: RealtimeChatBridge = Object.freeze({
  pickAttachments(): Promise<readonly AttachmentRef[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimePickAttachments)
  },

  takeDroppedAttachments(): Promise<readonly AttachmentRef[]> {
    const now = Date.now()
    pruneExpiredTrustedDrops(trustedAttachmentDropPaths, now)
    const paths = [...trustedAttachmentDropPaths.keys()]
    trustedAttachmentDropPaths.clear()
    if (paths.length === 0) return Promise.resolve([])
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeRegisterDroppedAttachments, paths)
  },

  send(conversationId: ConversationId, input: SendConversationInput): Promise<SendConversationResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeSend, conversationId, input)
  },

  listQueue(conversationId: ConversationId): Promise<ConversationQueue> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeListQueue, conversationId)
  },

  subscribeQueue(
    conversationId: ConversationId,
    options: EventSubscription,
    onEvent: (event: ConversationQueueEvent) => void,
  ): () => void {
    const subscriptionId = `${docSubscriptionPrefix}-qsub-${++nextSubscriptionSeq}`
    let active = true

    const listener = (
      _event: IpcRendererEvent,
      message: { subscriptionId?: string; event?: ConversationQueueEvent },
    ) => {
      if (!active) return
      if (
        message?.subscriptionId === subscriptionId &&
        message.event &&
        message.event.queue?.conversationId === conversationId
      ) {
        onEvent(message.event)
      }
    }

    ipcRenderer.on(IPC_CHANNELS.realtimeQueueData, listener)
    ipcRenderer.send(IPC_CHANNELS.realtimeQueueSubscribe, {
      subscriptionId,
      conversationId,
      afterCursor: options?.afterCursor,
    })

    return () => {
      if (!active) return
      active = false
      ipcRenderer.removeListener(IPC_CHANNELS.realtimeQueueData, listener)
      ipcRenderer.send(IPC_CHANNELS.realtimeQueueUnsubscribe, subscriptionId)
    }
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
    )
  },

  reorderQueuedMessages(
    conversationId: ConversationId,
    input: ReorderQueuedMessagesInput,
  ): Promise<ConversationQueue> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeReorderQueuedMessages, conversationId, input)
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
    )
  },

  stopCurrent(conversationId: ConversationId): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeStopCurrent, conversationId)
  },

  stopTask(taskId: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeStopTask, taskId)
  },

  stopAll(): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.stopAll)
  },

  compactConversation(
    conversationId: ConversationId,
    customInstructions?: string,
  ): Promise<CompactionResult> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.realtimeCompactConversation,
      conversationId,
      customInstructions,
    )
  },

  prepareTurnOver(conversationId: ConversationId): Promise<TurnOverConfirmation> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimePrepareTurnOver, conversationId)
  },

  turnOver(conversationId: ConversationId, input: ConfirmTurnOverInput): Promise<TurnOverResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.realtimeTurnOver, conversationId, input)
  },
})

const bridge: BunnyBridge = {
  realtime,
  subscribe(options: EventSubscription, onEvent: (event: CoreEvent) => void): () => void {
    const subscriptionId = `${docSubscriptionPrefix}-sub-${++nextSubscriptionSeq}`
    let active = true

    const listener = (
      _event: IpcRendererEvent,
      message: { subscriptionId?: string; event?: CoreEvent },
    ) => {
      if (!active) return
      if (message?.subscriptionId === subscriptionId && message.event) {
        onEvent(message.event)
      }
    }

    ipcRenderer.on(IPC_CHANNELS.eventsData, listener)
    ipcRenderer.send(IPC_CHANNELS.eventsSubscribe, {
      subscriptionId,
      afterCursor: options?.afterCursor,
    })

    return () => {
      if (!active) return
      active = false
      ipcRenderer.removeListener(IPC_CHANNELS.eventsData, listener)
      ipcRenderer.send(IPC_CHANNELS.eventsUnsubscribe, subscriptionId)
    }
  },

  getSnapshot(): Promise<{ state: ShellState; cursor: string }> {
    return ipcRenderer.invoke(IPC_CHANNELS.getSnapshot)
  },

  wish(input: Wish): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.wish, input)
  },

  turnOver(): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.turnOver)
  },

  stopAll(): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.stopAll)
  },

  replyPermission(id: string, input: PermissionResponse): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.replyPermission, id, input)
  },

  answerQuestions(id: string, input: QuestionResponse): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.answerQuestions, id, input)
  },

  listTasks(): Promise<readonly Task[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.listTasks)
  },

  listLibrary(): Promise<readonly LibraryItem[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.listLibrary)
  },

  searchHistory(q: string): Promise<readonly HistoryEntry[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.searchHistory, q)
  },

  markNoticeRead(noticeId: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.markNoticeRead, noticeId)
  },

  readMessages(sessionId: string): Promise<readonly ChatMessage[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.readMessages, sessionId)
  },

  listMiniApps(): Promise<readonly MiniApp[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.listMiniApps)
  },

  getMiniAppDetail(appId: string): Promise<DetailState> {
    return ipcRenderer.invoke(IPC_CHANNELS.getMiniAppDetail, appId)
  },

  updateMiniAppPlugins(appId: string, pluginIds: readonly string[]): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.updateMiniAppPlugins, appId, pluginIds)
  },

  openMiniApp(appId: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.openMiniApp, appId)
  },

  chooseFolder(): Promise<FolderRef | undefined> {
    return ipcRenderer.invoke(IPC_CHANNELS.chooseFolder)
  },

  stopMiniApp(appId: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.stopMiniApp, appId)
  },

  chatMiniApp(appId: string, input: Wish): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.chatMiniApp, appId, input)
  },

  turnOverMiniApp(appId: string, input?: DetailTurnOver): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.turnOverMiniApp, appId, input)
  },

  getSettings(): Promise<Settings> {
    return ipcRenderer.invoke(IPC_CHANNELS.getSettings)
  },

  updateSettings(change: SettingsChange): Promise<Settings> {
    return ipcRenderer.invoke(IPC_CHANNELS.updateSettings, change)
  },
}

const shellBridge: BunnyShellBridge = {
  setLayoutMode(mode: ShellLayoutMode): void {
    ipcRenderer.send(IPC_CHANNELS.shellLayoutMode, mode)
  },

  resolveDroppedFiles(files: readonly File[]): Promise<readonly FolderRef[]> {
    const now = Date.now()
    pruneExpiredTrustedDrops(trustedFolderDropPaths, now)
    const paths: string[] = []
    for (const file of files) {
      if (!(file instanceof File)) continue
      try {
        const resolved = webUtils.getPathForFile(file)
        if (resolved && trustedFolderDropPaths.has(resolved)) {
          trustedFolderDropPaths.delete(resolved)
          paths.push(resolved)
        }
      } catch {
        // Ignore files without a host filesystem path.
      }
    }
    if (paths.length === 0) return Promise.resolve([])
    return ipcRenderer.invoke(IPC_CHANNELS.resolveDroppedFiles, paths)
  },
}

contextBridge.exposeInMainWorld('tinyBunny', Object.freeze(bridge))
contextBridge.exposeInMainWorld('tinyBunnyShell', Object.freeze(shellBridge))
