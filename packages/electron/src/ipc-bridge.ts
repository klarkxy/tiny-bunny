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
  AttachmentRef,
  ComposerInput,
  ConfirmTurnOverInput,
  ConversationQueueEvent,
  CoreEvent,
  DeleteQueuedMessageInput,
  DeliveryMode,
  DetailState,
  DetailTurnOver,
  FolderRef,
  PermissionResponse,
  QuestionResponse,
  ReorderQueuedMessagesInput,
  SendConversationInput,
  Settings,
  SettingsChange,
  UpdateQueuedMessageInput,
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
const VALID_DELIVERY_MODES = new Set<DeliveryMode>(['send', 'steer', 'enqueue'])
const VALID_ATTACHMENT_KINDS = new Set<AttachmentRef['kind']>(['image', 'video', 'file'])
const VALID_FOLDER_KINDS = new Set<FolderRef['kind']>(['folder', 'repository'])
const MAX_DROPPED_PATHS = 64
const CORE_ATTACHMENT_REGISTER_BATCH_SIZE = 20
const MAX_ATTACHMENTS_PER_MESSAGE = 64
const MAX_FOLDERS_PER_MESSAGE = 64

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

function assertAttachmentRefs(value: unknown, field: string): AttachmentRef[] {
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`Invalid ${field}: expected array of attachments.`)
  }
  const out: AttachmentRef[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid ${field} entry.`)
    }
    const candidate = item as Partial<AttachmentRef>
    const id = assertNonEmptyString(candidate.id, `${field}.id`)
    const name = assertNonEmptyString(candidate.name, `${field}.name`)
    const mimeType = typeof candidate.mimeType === 'string' ? candidate.mimeType : ''
    const sizeBytes =
      typeof candidate.sizeBytes === 'number' && Number.isFinite(candidate.sizeBytes) && candidate.sizeBytes >= 0
        ? candidate.sizeBytes
        : -1
    if (sizeBytes < 0) {
      throw new Error(`Invalid ${field}.sizeBytes.`)
    }
    if (typeof candidate.kind !== 'string' || !VALID_ATTACHMENT_KINDS.has(candidate.kind)) {
      throw new Error(`Invalid ${field}.kind.`)
    }
    out.push({ id, name, mimeType, sizeBytes, kind: candidate.kind })
  }
  return out
}

function assertFolderRefs(value: unknown, field: string): FolderRef[] {
  if (!Array.isArray(value) || value.length > MAX_FOLDERS_PER_MESSAGE) {
    throw new Error(`Invalid ${field}: expected array of folders.`)
  }
  const out: FolderRef[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid ${field} entry.`)
    }
    const candidate = item as Partial<FolderRef>
    const id = assertNonEmptyString(candidate.id, `${field}.id`)
    const name = assertNonEmptyString(candidate.name, `${field}.name`)
    if (typeof candidate.kind !== 'string' || !VALID_FOLDER_KINDS.has(candidate.kind)) {
      throw new Error(`Invalid ${field}.kind.`)
    }
    out.push({ id, name, kind: candidate.kind })
  }
  return out
}

function assertComposerInput(value: unknown, field = 'input'): ComposerInput {
  if (!value || typeof value !== 'object') {
    throw new Error(`Invalid ${field}.`)
  }
  const candidate = value as Partial<ComposerInput>
  if (typeof candidate.text !== 'string') {
    throw new Error(`Invalid ${field}.text.`)
  }
  return {
    text: candidate.text,
    attachments: assertAttachmentRefs(candidate.attachments, `${field}.attachments`),
    folders: assertFolderRefs(candidate.folders, `${field}.folders`),
  }
}

function assertSendConversationInput(value: unknown): SendConversationInput {
  const base = assertComposerInput(value, 'sendInput')
  const candidate = value as Partial<SendConversationInput>
  const requestId = assertNonEmptyString(candidate.requestId, 'sendInput.requestId')
  let deliveryMode: DeliveryMode | undefined
  if (candidate.deliveryMode !== undefined) {
    if (typeof candidate.deliveryMode !== 'string' || !VALID_DELIVERY_MODES.has(candidate.deliveryMode)) {
      throw new Error('Invalid sendInput.deliveryMode.')
    }
    deliveryMode = candidate.deliveryMode
  }
  return {
    ...base,
    requestId,
    ...(deliveryMode ? { deliveryMode } : {}),
  }
}

function assertUpdateQueuedMessageInput(value: unknown): UpdateQueuedMessageInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid updateQueuedMessage input.')
  }
  const candidate = value as Partial<UpdateQueuedMessageInput>
  return {
    expectedRevision: assertNonEmptyString(candidate.expectedRevision, 'expectedRevision'),
    content: assertComposerInput(candidate.content, 'content'),
  }
}

function assertReorderQueuedMessagesInput(value: unknown): ReorderQueuedMessagesInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid reorderQueuedMessages input.')
  }
  const candidate = value as Partial<ReorderQueuedMessagesInput>
  const messageIds = assertStringArray(candidate.messageIds, 'messageIds').map((entry) =>
    assertNonEmptyString(entry, 'messageIds[]'),
  )
  return {
    expectedRevision: assertNonEmptyString(candidate.expectedRevision, 'expectedRevision'),
    messageIds,
  }
}

function assertDeleteQueuedMessageInput(value: unknown): DeleteQueuedMessageInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid deleteQueuedMessage input.')
  }
  const candidate = value as Partial<DeleteQueuedMessageInput>
  return {
    expectedRevision: assertNonEmptyString(candidate.expectedRevision, 'expectedRevision'),
  }
}

function assertConfirmTurnOverInput(value: unknown): ConfirmTurnOverInput {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid confirmTurnOver input.')
  }
  const candidate = value as Partial<ConfirmTurnOverInput>
  return {
    confirmationId: assertNonEmptyString(candidate.confirmationId, 'confirmationId'),
  }
}

function canonicalizeFilePath(rawPath: string): string | undefined {
  // Preserve exact native characters (including trailing spaces on POSIX filesystems).
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    return undefined
  }
  const resolved = path.resolve(rawPath)
  try {
    const stat = statSync(resolved)
    if (!stat.isFile()) return undefined
    try {
      return realpathSync.native(resolved)
    } catch {
      return realpathSync(resolved)
    }
  } catch {
    return undefined
  }
}

function isSameOrSubpath(candidatePath: string, rootPath: string): boolean {
  const normalize = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const candidate = normalize(candidatePath)
  const root = normalize(rootPath)
  if (candidate === root) return true
  const rel = path.relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function canonicalizeDirectoryPath(rawPath: string): string | undefined {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    return undefined
  }
  const resolved = path.resolve(rawPath)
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
  /** Per-webContents lifecycle cleanup disposers (navigation / crash / destroy). */
  const lifecycleCleanupsByContents = new Map<number, () => void>()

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

  const collectRegisterableFilePaths = (rawPaths: readonly string[]): string[] => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const rawPath of rawPaths) {
      const canonical = canonicalizeFilePath(rawPath)
      if (!canonical) continue
      // Never register internal Core dataDir files (such as ipc.json containing ownerToken).
      if (isSameOrSubpath(canonical, coreManager.dataDir)) continue
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
      if (seen.has(key)) continue
      seen.add(key)
      out.push(canonical)
      if (out.length >= MAX_DROPPED_PATHS) break
    }
    return out
  }

  const registerAttachmentsInBatches = async (
    source: 'picker' | 'drop',
    validPaths: readonly string[],
  ): Promise<readonly AttachmentRef[]> => {
    const deduped = new Map<string, AttachmentRef>()
    for (let i = 0; i < validPaths.length; i += CORE_ATTACHMENT_REGISTER_BATCH_SIZE) {
      const batch = validPaths.slice(i, i + CORE_ATTACHMENT_REGISTER_BATCH_SIZE)
      const registered = await coreManager.registerAttachments({ source, paths: batch })
      for (const ref of registered) {
        deduped.set(ref.id, ref)
      }
    }
    return [...deduped.values()]
  }

  const cleanupSubscriptionsForContents = (contentsId: number): void => {
    const map = subscriptionsByContents.get(contentsId)
    if (!map) return
    subscriptionsByContents.delete(contentsId)
    for (const unsubscribe of map.values()) {
      unsubscribe()
    }
  }

  const ensureSubscriptionMapForContents = (
    sender: Electron.WebContents,
  ): Map<string, () => void> => {
    const contentsId = sender.id
    let contentsMap = subscriptionsByContents.get(contentsId)
    if (!contentsMap) {
      contentsMap = new Map<string, () => void>()
      subscriptionsByContents.set(contentsId, contentsMap)
    }
    if (!lifecycleCleanupsByContents.has(contentsId)) {
      const onDidStartNavigation = (
        navEvent: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      ) => {
        if (navEvent.isMainFrame && !navEvent.isSameDocument) {
          cleanupSubscriptionsForContents(contentsId)
        }
      }
      const onRenderProcessGone = () => {
        cleanupSubscriptionsForContents(contentsId)
      }
      const onDestroyed = () => {
        cleanupSubscriptionsForContents(contentsId)
        lifecycleCleanupsByContents.delete(contentsId)
      }
      sender.on('did-start-navigation', onDidStartNavigation)
      sender.on('render-process-gone', onRenderProcessGone)
      sender.once('destroyed', onDestroyed)
      lifecycleCleanupsByContents.set(contentsId, () => {
        if (!sender.isDestroyed()) {
          sender.removeListener('did-start-navigation', onDidStartNavigation)
          sender.removeListener('render-process-gone', onRenderProcessGone)
          sender.removeListener('destroyed', onDestroyed)
        }
      })
    }
    return contentsMap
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
      [
        IPC_CHANNELS.realtimePickAttachments,
        async (event): Promise<readonly AttachmentRef[]> => {
          assertTrustedSender(event)
          const win = getMainWindow()
          const result = win
            ? await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] })
            : await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] })
          if (result.canceled || result.filePaths.length === 0) return []
          const validPaths = collectRegisterableFilePaths(result.filePaths)
          if (validPaths.length === 0) return []
          return registerAttachmentsInBatches('picker', validPaths)
        },
      ],
      [
        IPC_CHANNELS.realtimeRegisterDroppedAttachments,
        async (event, paths): Promise<readonly AttachmentRef[]> => {
          assertTrustedSender(event)
          // Only invoked from sandboxed preload after consuming Chromium-trusted OS drop paths.
          const rawPaths = assertStringArray(paths, 'paths', MAX_DROPPED_PATHS)
          const validPaths = collectRegisterableFilePaths(rawPaths)
          if (validPaths.length === 0) return []
          return registerAttachmentsInBatches('drop', validPaths)
        },
      ],
      [
        IPC_CHANNELS.realtimeSend,
        (event, conversationId, input) => {
          assertTrustedSender(event)
          return coreManager.sendConversationMessage(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertSendConversationInput(input),
          )
        },
      ],
      [
        IPC_CHANNELS.realtimeListQueue,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.listQueue(assertNonEmptyString(conversationId, 'conversationId'))
        },
      ],
      [
        IPC_CHANNELS.realtimeUpdateQueuedMessage,
        (event, conversationId, messageId, input) => {
          assertTrustedSender(event)
          return coreManager.updateQueuedMessage(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertNonEmptyString(messageId, 'messageId'),
            assertUpdateQueuedMessageInput(input),
          )
        },
      ],
      [
        IPC_CHANNELS.realtimeReorderQueuedMessages,
        (event, conversationId, input) => {
          assertTrustedSender(event)
          return coreManager.reorderQueuedMessages(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertReorderQueuedMessagesInput(input),
          )
        },
      ],
      [
        IPC_CHANNELS.realtimeDeleteQueuedMessage,
        (event, conversationId, messageId, input) => {
          assertTrustedSender(event)
          return coreManager.deleteQueuedMessage(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertNonEmptyString(messageId, 'messageId'),
            assertDeleteQueuedMessageInput(input),
          )
        },
      ],
      [
        IPC_CHANNELS.realtimeStopCurrent,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.stopCurrent(assertNonEmptyString(conversationId, 'conversationId'))
        },
      ],
      [
        IPC_CHANNELS.realtimeStopTask,
        (event, taskId) => {
          assertTrustedSender(event)
          return coreManager.stopTask(assertNonEmptyString(taskId, 'taskId'))
        },
      ],
      [
        IPC_CHANNELS.realtimeCompactConversation,
        (event, conversationId, customInstructions) => {
          assertTrustedSender(event)
          if (customInstructions !== undefined && typeof customInstructions !== 'string') {
            throw new Error('Invalid customInstructions: expected string or undefined.')
          }
          return coreManager.compactConversation(
            assertNonEmptyString(conversationId, 'conversationId'),
            customInstructions,
          )
        },
      ],
      [
        IPC_CHANNELS.realtimePrepareTurnOver,
        (event, conversationId) => {
          assertTrustedSender(event)
          return coreManager.prepareTurnOver(assertNonEmptyString(conversationId, 'conversationId'))
        },
      ],
      [
        IPC_CHANNELS.realtimeTurnOver,
        (event, conversationId, input) => {
          assertTrustedSender(event)
          return coreManager.confirmTurnOver(
            assertNonEmptyString(conversationId, 'conversationId'),
            assertConfirmTurnOverInput(input),
          )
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
    const contentsMap = ensureSubscriptionMapForContents(sender)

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

  const onQueueSubscribe = (
    event: IpcMainEvent,
    payload: { subscriptionId?: unknown; conversationId?: unknown; afterCursor?: unknown },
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
    const conversationId =
      typeof payload?.conversationId === 'string' && payload.conversationId.trim().length > 0
        ? payload.conversationId.trim()
        : undefined
    if (!subscriptionId || !conversationId) return

    const afterCursor =
      typeof payload?.afterCursor === 'string' && payload.afterCursor.trim().length > 0
        ? payload.afterCursor.trim()
        : undefined

    const sender = event.sender
    const contentsMap = ensureSubscriptionMapForContents(sender)

    const key = `queue:${subscriptionId}`
    contentsMap.get(key)?.()

    const unsubscribe = coreManager.subscribeQueue(
      conversationId,
      afterCursor ? { afterCursor } : {},
      (queueEvent: ConversationQueueEvent) => {
        if (sender.isDestroyed()) {
          unsubscribe()
          return
        }
        sender.send(IPC_CHANNELS.realtimeQueueData, { subscriptionId, event: queueEvent })
      },
    )
    contentsMap.set(key, unsubscribe)
  }

  const onQueueUnsubscribe = (event: IpcMainEvent, subscriptionId: unknown) => {
    try {
      assertTrustedSender(event)
    } catch {
      return
    }
    if (typeof subscriptionId !== 'string') return
    const contentsMap = subscriptionsByContents.get(event.sender.id)
    const key = `queue:${subscriptionId}`
    const unsubscribe = contentsMap?.get(key)
    if (unsubscribe) {
      contentsMap?.delete(key)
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
  ipcMain.on(IPC_CHANNELS.realtimeQueueSubscribe, onQueueSubscribe)
  ipcMain.on(IPC_CHANNELS.realtimeQueueUnsubscribe, onQueueUnsubscribe)
  ipcMain.on(IPC_CHANNELS.shellLayoutMode, onLayoutMode)

  return () => {
    for (const [channel] of invokeHandlers) {
      ipcMain.removeHandler(channel)
    }
    ipcMain.removeListener(IPC_CHANNELS.eventsSubscribe, onSubscribe)
    ipcMain.removeListener(IPC_CHANNELS.eventsUnsubscribe, onUnsubscribe)
    ipcMain.removeListener(IPC_CHANNELS.realtimeQueueSubscribe, onQueueSubscribe)
    ipcMain.removeListener(IPC_CHANNELS.realtimeQueueUnsubscribe, onQueueUnsubscribe)
    ipcMain.removeListener(IPC_CHANNELS.shellLayoutMode, onLayoutMode)
    for (const contentsId of [...subscriptionsByContents.keys()]) {
      cleanupSubscriptionsForContents(contentsId)
    }
    for (const disposeLifecycle of lifecycleCleanupsByContents.values()) {
      disposeLifecycle()
    }
    lifecycleCleanupsByContents.clear()
    resolvedFolders.clear()
  }
}
