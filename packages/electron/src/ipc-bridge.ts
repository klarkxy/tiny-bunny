import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

import {
  dialog,
  ipcMain,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron'

import type {
  CoreEvent,
  DetailState,
  DetailTurnOver,
  FolderRef,
  PermissionResponse,
  QuestionResponse,
  Settings,
  SettingsChange,
  Wish,
} from '@tiny-bunny/shared-contract'

import { IPC_CHANNELS, type ShellLayoutMode } from './channels.js'
import { assertSafeElectronDataDir, type CoreManager } from './core-manager.js'
import type { MiniAppViewManager } from './miniapp-view-manager.js'

export interface IpcBridgeOptions {
  readonly coreManager: CoreManager
  readonly miniAppViewManager?: MiniAppViewManager
  readonly getMainWindow: () => BrowserWindow | null
  readonly onLayoutModeChange?: (mode: ShellLayoutMode) => void
  readonly onPreferencesChange?: (
    preferences: Pick<Settings['preferences'], 'theme' | 'keepInTray'>,
  ) => void
}

const VALID_LAYOUT_MODES = new Set<ShellLayoutMode>(['narrow', 'expanded', 'desk'])
const MAX_DROPPED_PATHS = 64

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${field}: expected non-empty string.`)
  }
  return value.trim()
}

function assertStringArray(value: unknown, field: string, maxLength = 256): string[] {
  if (!Array.isArray(value) || value.length > maxLength) {
    throw new Error(`Invalid ${field}: expected array of strings.`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error(`Invalid ${field}: array entries must be strings.`)
    }
    out.push(item)
  }
  return out
}

function assertWish(value: unknown): Wish {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid wish payload.')
  }
  const candidate = value as Partial<Wish>
  if (typeof candidate.text !== 'string') {
    throw new Error('Invalid wish.text.')
  }
  if (!Array.isArray(candidate.attachments) || !Array.isArray(candidate.folders)) {
    throw new Error('Invalid wish attachments or folders.')
  }
  return {
    text: candidate.text,
    attachments: candidate.attachments,
    folders: candidate.folders,
  }
}

function canonicalizeDirectoryPath(rawPath: string): string | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed) return undefined
  const resolved = path.resolve(trimmed)
  try {
    const stat = statSync(resolved)
    if (!stat.isDirectory()) return undefined
    try {
      return realpathSync.native(resolved)
    } catch {
      return realpathSync(resolved)
    }
  } catch {
    return undefined
  }
}

function detectFolderKind(canonicalPath: string): FolderRef['kind'] {
  return existsSync(path.join(canonicalPath, '.git')) ? 'repository' : 'folder'
}

function buildOpaqueFolderId(canonicalPath: string): string {
  const normalized = process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  return `folder-${digest}`
}

export function registerIpcBridge(options: IpcBridgeOptions): () => void {
  const {
    coreManager,
    miniAppViewManager,
    getMainWindow,
    onLayoutModeChange,
    onPreferencesChange,
  } = options

  /** Maps opaque FolderRef.id -> canonical host path (kept strictly in Main process). */
  const resolvedFolders = new Map<string, string>()

  /** Active SSE unsubscribers grouped by webContents.id -> subscriptionId -> close(). */
  const subscriptionsByContents = new Map<number, Map<string, () => void>>()

  const assertTrustedSender = (event: IpcMainInvokeEvent | IpcMainEvent): void => {
    const win = getMainWindow()
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      throw new Error('Rejected IPC call from untrusted frame.')
    }
  }

  const registerResolvedFolder = (rawPath: string): FolderRef | undefined => {
    const canonical = canonicalizeDirectoryPath(rawPath)
    if (!canonical) return undefined
    try {
      assertSafeElectronDataDir(canonical)
    } catch {
      return undefined
    }
    const id = buildOpaqueFolderId(canonical)
    resolvedFolders.set(id, canonical)
    const name = path.basename(canonical) || canonical
    return {
      id,
      name,
      kind: detectFolderKind(canonical),
    }
  }

  const cleanupSubscriptionsForContents = (contentsId: number): void => {
    const map = subscriptionsByContents.get(contentsId)
    if (!map) return
    subscriptionsByContents.delete(contentsId)
    for (const unsubscribe of map.values()) {
      unsubscribe()
    }
  }

  const invokeHandlers: Array<[string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown]> =
    [
      [
        IPC_CHANNELS.getSnapshot,
        (event) => {
          assertTrustedSender(event)
          return coreManager.getSnapshot()
        },
      ],
      [
        IPC_CHANNELS.wish,
        (event, input) => {
          assertTrustedSender(event)
          return coreManager.wish(assertWish(input))
        },
      ],
      [
        IPC_CHANNELS.turnOver,
        (event) => {
          assertTrustedSender(event)
          return coreManager.turnOver()
        },
      ],
      [
        IPC_CHANNELS.stopAll,
        (event) => {
          assertTrustedSender(event)
          return coreManager.stopAll()
        },
      ],
      [
        IPC_CHANNELS.replyPermission,
        (event, id, input) => {
          assertTrustedSender(event)
          const validId = assertNonEmptyString(id, 'permissionId')
          return coreManager.replyPermission(validId, input as PermissionResponse)
        },
      ],
      [
        IPC_CHANNELS.answerQuestions,
        (event, id, input) => {
          assertTrustedSender(event)
          const validId = assertNonEmptyString(id, 'questionId')
          return coreManager.answerQuestions(validId, input as QuestionResponse)
        },
      ],
      [
        IPC_CHANNELS.listTasks,
        (event) => {
          assertTrustedSender(event)
          return coreManager.listTasks()
        },
      ],
      [
        IPC_CHANNELS.listLibrary,
        (event) => {
          assertTrustedSender(event)
          return coreManager.listLibrary()
        },
      ],
      [
        IPC_CHANNELS.searchHistory,
        (event, q) => {
          assertTrustedSender(event)
          const query = typeof q === 'string' ? q : ''
          return coreManager.searchHistory(query)
        },
      ],
      [
        IPC_CHANNELS.markNoticeRead,
        (event, noticeId) => {
          assertTrustedSender(event)
          return coreManager.markNoticeRead(assertNonEmptyString(noticeId, 'noticeId'))
        },
      ],
      [
        IPC_CHANNELS.readMessages,
        (event, sessionId) => {
          assertTrustedSender(event)
          return coreManager.readMessages(assertNonEmptyString(sessionId, 'sessionId'))
        },
      ],
      [
        IPC_CHANNELS.listMiniApps,
        (event) => {
          assertTrustedSender(event)
          return coreManager.listMiniApps()
        },
      ],
      [
        IPC_CHANNELS.getMiniAppDetail,
        (event, appId): Promise<DetailState> => {
          assertTrustedSender(event)
          return coreManager.getMiniAppDetail(assertNonEmptyString(appId, 'appId'))
        },
      ],
      [
        IPC_CHANNELS.updateMiniAppPlugins,
        (event, appId, pluginIds) => {
          assertTrustedSender(event)
          return coreManager.updateMiniAppPlugins(
            assertNonEmptyString(appId, 'appId'),
            assertStringArray(pluginIds, 'pluginIds'),
          )
        },
      ],
      [
        IPC_CHANNELS.openMiniApp,
        async (event, appId): Promise<void> => {
          assertTrustedSender(event)
          const validAppId = assertNonEmptyString(appId, 'appId')
          // Launch coordinates, viewToken, and loopback credentials remain strictly in Main.
          if (miniAppViewManager) {
            await miniAppViewManager.openMiniApp(validAppId)
          } else {
            await coreManager.openMiniApp(validAppId)
          }
        },
      ],
      [
        IPC_CHANNELS.stopMiniApp,
        async (event, appId): Promise<void> => {
          assertTrustedSender(event)
          const validAppId = assertNonEmptyString(appId, 'appId')
          await miniAppViewManager?.closeMiniApp(validAppId)
          await coreManager.stopMiniApp(validAppId)
        },
      ],
      [
        IPC_CHANNELS.chatMiniApp,
        (event, appId, input) => {
          assertTrustedSender(event)
          return coreManager.chatMiniApp(assertNonEmptyString(appId, 'appId'), assertWish(input))
        },
      ],
      [
        IPC_CHANNELS.turnOverMiniApp,
        (event, appId, input) => {
          assertTrustedSender(event)
          return coreManager.turnOverMiniApp(
            assertNonEmptyString(appId, 'appId'),
            input as DetailTurnOver | undefined,
          )
        },
      ],
      [
        IPC_CHANNELS.chooseFolder,
        async (event): Promise<FolderRef | undefined> => {
          assertTrustedSender(event)
          const win = getMainWindow()
          const result = win
            ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
            : await dialog.showOpenDialog({ properties: ['openDirectory'] })
          if (result.canceled || result.filePaths.length === 0) return undefined
          return registerResolvedFolder(result.filePaths[0]!)
        },
      ],
      [
        IPC_CHANNELS.resolveDroppedFiles,
        (event, paths): readonly FolderRef[] => {
          assertTrustedSender(event)
          // Only invoked from sandboxed preload after verifying isTrusted native drop + webUtils.getPathForFile.
          const rawPaths = assertStringArray(paths, 'paths', MAX_DROPPED_PATHS)
          const deduped = new Map<string, FolderRef>()
          for (const rawPath of rawPaths) {
            const ref = registerResolvedFolder(rawPath)
            if (ref && !deduped.has(ref.id)) {
              deduped.set(ref.id, ref)
            }
          }
          return [...deduped.values()]
        },
      ],
      [
        IPC_CHANNELS.getSettings,
        (event) => {
          assertTrustedSender(event)
          return coreManager.getSettings()
        },
      ],
      [
        IPC_CHANNELS.updateSettings,
        async (event, rawChange): Promise<Settings> => {
          assertTrustedSender(event)
          if (!rawChange || typeof rawChange !== 'object') {
            throw new Error('Invalid settings change payload.')
          }
          const change = rawChange as SettingsChange
          if (change.kind === 'grant-folder') {
            const canonicalPath = resolvedFolders.get(change.folder?.id)
            if (!canonicalPath) {
              throw new Error(
                'Folder must be selected via chooseFolder or a native file drop before granting access.',
              )
            }
            return coreManager.grantFolder({
              folder: change.folder,
              path: canonicalPath,
              access: change.access,
            })
          }
          const updated = await coreManager.updateSettings(change)
          if (change.kind === 'revoke-folder') {
            resolvedFolders.delete(change.folderId)
          } else if (change.kind === 'preferences') {
            onPreferencesChange?.(updated.preferences)
          }
          return updated
        },
      ],
    ]

  for (const [channel, handler] of invokeHandlers) {
    ipcMain.handle(channel, handler)
  }

  const onSubscribe = (
    event: IpcMainEvent,
    payload: { subscriptionId?: unknown; afterCursor?: unknown },
  ) => {
    try {
      assertTrustedSender(event)
    } catch {
      return
    }
    const subscriptionId =
      typeof payload?.subscriptionId === 'string' && payload.subscriptionId.trim().length > 0
        ? payload.subscriptionId.trim()
        : undefined
    if (!subscriptionId) return

    const afterCursor =
      typeof payload?.afterCursor === 'string' && payload.afterCursor.trim().length > 0
        ? payload.afterCursor.trim()
        : undefined

    const sender = event.sender
    const contentsId = sender.id
    let contentsMap = subscriptionsByContents.get(contentsId)
    if (!contentsMap) {
      contentsMap = new Map<string, () => void>()
      subscriptionsByContents.set(contentsId, contentsMap)
      sender.once('destroyed', () => {
        cleanupSubscriptionsForContents(contentsId)
      })
    }

    // Replace existing subscription with the same ID if re-registered.
    contentsMap.get(subscriptionId)?.()

    const unsubscribe = coreManager.subscribeEvents(
      afterCursor ? { afterCursor } : {},
      (coreEvent: CoreEvent) => {
        if (sender.isDestroyed()) {
          unsubscribe()
          return
        }
        sender.send(IPC_CHANNELS.eventsData, { subscriptionId, event: coreEvent })
      },
    )
    contentsMap.set(subscriptionId, unsubscribe)
  }

  const onUnsubscribe = (event: IpcMainEvent, subscriptionId: unknown) => {
    try {
      assertTrustedSender(event)
    } catch {
      return
    }
    if (typeof subscriptionId !== 'string') return
    const contentsMap = subscriptionsByContents.get(event.sender.id)
    const unsubscribe = contentsMap?.get(subscriptionId)
    if (unsubscribe) {
      contentsMap?.delete(subscriptionId)
      unsubscribe()
    }
  }

  const onLayoutMode = (event: IpcMainEvent, mode: unknown) => {
    try {
      assertTrustedSender(event)
    } catch {
      return
    }
    if (typeof mode === 'string' && VALID_LAYOUT_MODES.has(mode as ShellLayoutMode)) {
      onLayoutModeChange?.(mode as ShellLayoutMode)
    }
  }

  ipcMain.on(IPC_CHANNELS.eventsSubscribe, onSubscribe)
  ipcMain.on(IPC_CHANNELS.eventsUnsubscribe, onUnsubscribe)
  ipcMain.on(IPC_CHANNELS.shellLayoutMode, onLayoutMode)

  return () => {
    for (const [channel] of invokeHandlers) {
      ipcMain.removeHandler(channel)
    }
    ipcMain.removeListener(IPC_CHANNELS.eventsSubscribe, onSubscribe)
    ipcMain.removeListener(IPC_CHANNELS.eventsUnsubscribe, onUnsubscribe)
    ipcMain.removeListener(IPC_CHANNELS.shellLayoutMode, onLayoutMode)
    for (const contentsId of [...subscriptionsByContents.keys()]) {
      cleanupSubscriptionsForContents(contentsId)
    }
    resolvedFolders.clear()
  }
}
