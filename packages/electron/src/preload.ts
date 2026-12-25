import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'

import type {
  BunnyBridge,
  ChatMessage,
  CoreEvent,
  DetailState,
  DetailTurnOver,
  EventSubscription,
  FolderRef,
  HistoryEntry,
  LibraryItem,
  MiniApp,
  PermissionResponse,
  QuestionResponse,
  Settings,
  SettingsChange,
  ShellState,
  Task,
  Wish,
} from '@tiny-bunny/shared-contract'

import { IPC_CHANNELS, type BunnyShellBridge, type ShellLayoutMode } from './channels.js'

let nextSubscriptionSeq = 0

/**
 * Tracks native host paths observed directly on Chromium-trusted (`event.isTrusted`) OS drop events.
 * Prevents a compromised Renderer from passing arbitrary path strings or synthetic File objects.
 */
const TRUSTED_DROP_TTL_MS = 5_000
const trustedDropPaths = new Map<string, number>()

function pruneExpiredTrustedDrops(now: number): void {
  for (const [droppedPath, expiresAt] of trustedDropPaths) {
    if (expiresAt <= now) {
      trustedDropPaths.delete(droppedPath)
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
    pruneExpiredTrustedDrops(now)
    for (let i = 0; i < files.length; i += 1) {
      const file = files.item(i)
      if (!file) continue
      try {
        const resolved = webUtils.getPathForFile(file)
        if (resolved) {
          trustedDropPaths.set(resolved, now + TRUSTED_DROP_TTL_MS)
        }
      } catch {
        // Ignore files without a native OS path.
      }
    }
  },
  true,
)

const bridge: BunnyBridge = {
  subscribe(options: EventSubscription, onEvent: (event: CoreEvent) => void): () => void {
    const subscriptionId = `sub-${++nextSubscriptionSeq}`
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
    pruneExpiredTrustedDrops(now)
    const paths: string[] = []
    for (const file of files) {
      if (!(file instanceof File)) continue
      try {
        const resolved = webUtils.getPathForFile(file)
        if (resolved && trustedDropPaths.has(resolved)) {
          trustedDropPaths.delete(resolved)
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
