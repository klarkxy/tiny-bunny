import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft, Blocks, LayoutGrid, PanelRight, Rabbit, Settings2, Users } from 'lucide-react'
import type {
  AttachmentRef,
  BoardTab,
  BunnyBridge,
  ChatMessage,
  CliBtwResult,
  CliModelOption,
  CliSlashCommand,
  CompactionResult,
  ConversationId,
  ConversationQueue,
  CoreEvent,
  DeliveryMode,
  DetailState,
  FolderRef,
  HistoryEntry,
  InlineCard,
  MiniApp,
  PluginSelection,
  QueuedMessage,
  Settings as SettingsData,
  SettingsChange,
  ShellState,
  SwarmAddMemberInput,
  SwarmDetail,
  SwarmFinishInput,
  SwarmMember,
  SwarmMemberChatInput,
  SwarmMemberMessage,
  SwarmMemberModelInput,
  SwarmMemberModelResult,
  SwarmMessage,
  SwarmPostMessageInput,
  SwarmStartInput,
  SwarmSummary,
  SwarmWorkspaceCleanupInput,
  SwarmWorkspaceCleanupResult,
  TurnOverConfirmation,
  TurnOverResult,
} from '@tiny-bunny/shared-contract'
import { mockShell, mockHistory, mockStatuses } from '@tiny-bunny/shared-contract/mock-data'
import { Composer, Feed, Request, type RequestResolution } from './Chat'
import { BtwCard, CliChatDrawer, type CliChatDrawerTab } from './CliChatPanels'
import type { ExtensionsTab } from './CliExtensionsPanel'
import { Board, Paper, Settings } from './Panels'
import { PREVIEW_SLASH_COMMANDS, SWARM_SLASH_COMMAND, normalizeCommandName } from './SlashMenu'
import { SwarmStrip } from './SwarmCard'
import { SwarmMemberView } from './SwarmMemberView'
import { SwarmPanel } from './SwarmPanel'
import './style.css'

type LayoutMode = 'narrow' | 'expanded' | 'desk'

interface BunnyShellHost {
  setLayoutMode(mode: LayoutMode): void
  resolveDroppedFiles(files: readonly File[]): Promise<readonly FolderRef[]>
}

declare global {
  interface Window {
    tinyBunny?: BunnyBridge
    tinyBunnyShell?: BunnyShellHost
  }
}

const bridge: BunnyBridge | undefined = typeof window !== 'undefined' ? window.tinyBunny : undefined
const shellHost: BunnyShellHost | undefined =
  typeof window !== 'undefined' ? window.tinyBunnyShell : undefined

let messageNumber = 0
const nextId = () => `local-${++messageNumber}`

let requestNumber = 0
const nextRequestId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${Date.now()}-${++requestNumber}`

function toConversationKey(targetAppId?: string): string {
  return targetAppId ? `miniapp:${targetAppId}` : 'bunny'
}

function toMiniAppDraftKey(rawAppOrConversationId: string): string {
  return rawAppOrConversationId.startsWith('miniapp:')
    ? rawAppOrConversationId
    : toConversationKey(rawAppOrConversationId)
}

function parseQueueRevision(revision: string): number | undefined {
  const match = /(\d+)$/.exec(revision.trim())
  if (!match) return undefined
  const num = Number(match[1])
  return Number.isSafeInteger(num) ? num : undefined
}

function dedupeById<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): readonly T[] {
  if (incoming.length === 0) return existing
  const map = new Map<string, T>()
  for (const item of existing) map.set(item.id, item)
  for (const item of incoming) map.set(item.id, item)
  return [...map.values()]
}

function formatTurnOverFailure(code: Extract<TurnOverResult, { status: 'failed' }>['code']): string {
  switch (code) {
    case 'busy':
      return '当前回复还在进行中，已为你保留全部对话、草稿和排队消息，请等完成或停止后再试。'
    case 'confirmation-expired':
      return '翻篇确认已过期，已为你保留当前内容，请再点一次确认翻篇。'
    case 'stale-segment':
      return '页面状态刚刚更新，已为你保留当前内容，请重新确认翻篇。'
    case 'runtime-unavailable':
      return '核心服务暂不可用，已为你保留全部对话、草稿和排队消息，请稍后再试。'
    case 'reset-failed':
      return '重置上下文未成功，已为你保留全部对话、草稿和排队消息，可稍后重试。'
  }
}

function formatCompactionResult(result: CompactionResult): string {
  if (result.status === 'compacted') {
    if (
      typeof result.beforeTokens === 'number' &&
      typeof result.afterTokens === 'number' &&
      Number.isFinite(result.beforeTokens) &&
      Number.isFinite(result.afterTokens) &&
      result.beforeTokens > 0 &&
      result.afterTokens >= 0 &&
      result.beforeTokens > result.afterTokens
    ) {
      const pct = Math.max(
        1,
        Math.min(
          99,
          Math.round(((result.beforeTokens - result.afterTokens) / result.beforeTokens) * 100),
        ),
      )
      return `上下文压缩完成，节省约 ${pct}% 空间`
    }
    return '上下文压缩完成'
  }
  if (result.status === 'not-needed') {
    return '当前上下文还很精简，暂不需要压缩'
  }
  switch (result.code) {
    case 'busy':
      return '当前正在回复中，请等完成或停止后再压缩上下文'
    case 'runtime-unavailable':
      return '核心服务暂不可用，稍后再试压缩上下文'
    case 'compaction-failed':
      return '压缩上下文未成功，原有对话均已保留'
  }
}

const emptyLiveSettings: SettingsData = {
  models: {
    roles: {
      bunny: { providerId: '', modelId: '' },
      planner: { providerId: '', modelId: '' },
      worker: { providerId: '', modelId: '' },
      detail: { inheritWorker: true },
    },
    providers: [],
  },
  connections: [],
  files: { folders: [], confirmOriginalChanges: true, isolateRepositories: true },
  preferences: {
    theme: 'system',
    keepInTray: true,
    history: { searchable: true, content: 'user-and-final' },
    telemetry: false,
  },
}

const emptyLiveShell: ShellState = {
  mode: { kind: 'bunny' },
  bunny: {
    source: { kind: 'bunny' },
    segmentId: 'bunny-1',
    status: { state: 'idle', label: '连接中…' },
    messages: [],
  },
  board: { tasks: [], library: [], miniapps: [] },
  details: {},
  cards: [],
  notices: [],
  settings: emptyLiveSettings,
}

function appNameFromState(state: ShellState, id: string): string {
  return state.board.miniapps.find(a => a.id === id)?.name ?? 'Bunny'
}

function projectHistory(entries: readonly HistoryEntry[], state: ShellState) {
  return entries.map(item => ({
    text: item.text,
    who:
      item.role === 'user'
        ? '你'
        : item.source.kind === 'bunny'
          ? 'Bunny'
          : appNameFromState(state, item.source.appId),
  }))
}

function upsertById<T extends { id: string }>(
  list: readonly T[],
  item: T,
  position: 'start' | 'end' = 'end',
): readonly T[] {
  const index = list.findIndex(entry => entry.id === item.id)
  if (index >= 0) {
    const copy = [...list]
    copy[index] = item
    return copy
  }
  return position === 'start' ? [item, ...list] : [...list, item]
}

function ensureDetail(state: ShellState, appId: string): DetailState {
  const existing = state.details[appId]
  if (existing) return existing
  const app = state.board.miniapps.find(item => item.id === appId)
  return {
    source: { kind: 'miniapp', appId },
    sessionId: `${appId}-chat`,
    segmentId: `${appId}-1`,
    status: { state: 'idle', label: '我在' },
    messages: [],
    plugins: app ? [{ id: app.id, name: app.name, own: true, active: true, selected: true }] : [],
  }
}

function applyMessageDelta(
  messages: readonly ChatMessage[],
  messageId: string,
  text: string,
  at: string,
): readonly ChatMessage[] {
  const index = messages.findIndex(m => m.id === messageId)
  if (index >= 0) {
    const existing = messages[index]!
    if (existing.kind === 'assistant') {
      const copy = [...messages]
      copy[index] = { ...existing, phase: 'streaming', text: existing.text + text }
      return copy
    }
    return messages
  }
  return [
    ...messages,
    { id: messageId, kind: 'assistant', phase: 'streaming', text, artifacts: [], at },
  ]
}

function applyCoreEvent(state: ShellState, event: CoreEvent): ShellState {
  switch (event.type) {
    case 'message.delta': {
      if (event.source.kind === 'bunny') {
        if (event.segmentId !== state.bunny.segmentId) return state
        return {
          ...state,
          bunny: {
            ...state.bunny,
            messages: applyMessageDelta(state.bunny.messages, event.messageId, event.text, event.at),
          },
        }
      }
      const existing = state.details[event.source.appId]
      if (existing && event.segmentId !== existing.segmentId) return state
      const detail = existing ?? ensureDetail(state, event.source.appId)
      return {
        ...state,
        details: {
          ...state.details,
          [event.source.appId]: {
            ...detail,
            segmentId: event.segmentId,
            messages: applyMessageDelta(detail.messages, event.messageId, event.text, event.at),
          },
        },
      }
    }
    case 'message.upsert': {
      if (event.source.kind === 'bunny') {
        if (event.segmentId !== state.bunny.segmentId) return state
        return {
          ...state,
          bunny: {
            ...state.bunny,
            messages: upsertById(state.bunny.messages, event.message),
          },
        }
      }
      if (event.source.kind === 'miniapp') {
        const existing = state.details[event.source.appId]
        if (existing && event.segmentId !== existing.segmentId) return state
        const detail = existing ?? ensureDetail(state, event.source.appId)
        return {
          ...state,
          details: {
            ...state.details,
            [event.source.appId]: {
              ...detail,
              segmentId: event.segmentId,
              messages: upsertById(detail.messages, event.message),
            },
          },
        }
      }
      return state
    }
    case 'status.changed': {
      if (event.source.kind === 'bunny') {
        return { ...state, bunny: { ...state.bunny, status: event.status } }
      }
      const detail = ensureDetail(state, event.source.appId)
      return {
        ...state,
        details: {
          ...state.details,
          [event.source.appId]: { ...detail, status: event.status },
        },
      }
    }
    case 'segment.changed': {
      if (event.source.kind === 'bunny') {
        return {
          ...state,
          bunny: { ...state.bunny, segmentId: event.segmentId, messages: [] },
        }
      }
      const detail = ensureDetail(state, event.source.appId)
      return {
        ...state,
        details: {
          ...state.details,
          [event.source.appId]: {
            ...detail,
            segmentId: event.segmentId,
            messages: [],
            plugins: detail.plugins.map(p => ({ ...p, active: p.selected })),
          },
        },
      }
    }
    case 'task.changed':
      return {
        ...state,
        board: { ...state.board, tasks: upsertById(state.board.tasks, event.task, 'start') },
      }
    case 'library.added':
      return {
        ...state,
        board: { ...state.board, library: upsertById(state.board.library, event.item, 'start') },
      }
    case 'card.changed':
      return { ...state, cards: upsertById(state.cards, event.card) }
    case 'miniapp.changed':
      return {
        ...state,
        board: { ...state.board, miniapps: upsertById(state.board.miniapps, event.app) },
      }
    case 'composer.draft.appended':
      return state
    case 'notice.changed':
      return { ...state, notices: upsertById(state.notices, event.notice, 'start') }
    case 'notice.read':
      return { ...state, notices: state.notices.filter(n => n.id !== event.noticeId) }
    case 'swarm.updated':
    case 'swarm.message':
      return state
  }
}

function upsertSwarmSummary(
  list: readonly SwarmSummary[],
  incoming: SwarmSummary,
): readonly SwarmSummary[] {
  const next = list.some(item => item.id === incoming.id)
    ? list.map(item => (item.id === incoming.id ? incoming : item))
    : [incoming, ...list]
  return [...next].sort((a, b) => {
    const aActive = a.status === 'active' ? 0 : 1
    const bActive = b.status === 'active' ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    return b.updatedAt.localeCompare(a.updatedAt)
  })
}

function mergeSwarmSlashCommand(commands: readonly CliSlashCommand[]): readonly CliSlashCommand[] {
  if (commands.some(cmd => normalizeCommandName(cmd.name) === 'swarm')) {
    return commands
  }
  return [SWARM_SLASH_COMMAND, ...commands]
}

const initialMockThreads: Record<string, readonly ChatMessage[]> = {
  bunny: mockShell.bunny.messages,
}
const initialMockPlugins: Record<string, readonly PluginSelection[]> = {}
for (const app of mockShell.board.miniapps) {
  const detail = mockShell.details[app.id]
  const key = toConversationKey(app.id)
  initialMockThreads[key] = detail?.messages ?? []
  initialMockPlugins[key] = detail?.plugins ?? [{ ...app, own: true, active: true, selected: true }]
}
const mockHistorySeed = projectHistory(mockHistory, mockShell)

function App() {
  const isElectron = Boolean(bridge)
  const [liveShell, setLiveShell] = useState<ShellState>(emptyLiveShell)
  const [appId, setAppId] = useState<string>()
  const [panel, setPanel] = useState<BoardTab | 'settings'>()
  const [chatDrawer, setChatDrawer] = useState<CliChatDrawerTab | null>(null)
  const [extensionsTab, setExtensionsTab] = useState<ExtensionsTab>('mcp')
  const [extensionsFocusSeq, setExtensionsFocusSeq] = useState(0)
  const [slashCommands, setSlashCommands] = useState<readonly CliSlashCommand[]>(
    isElectron ? [] : PREVIEW_SLASH_COMMANDS,
  )
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false)
  const [slashCommandsStatus, setSlashCommandsStatus] = useState<'loading' | 'ready' | 'error'>(
    isElectron ? 'loading' : 'ready',
  )
  const [activeBtw, setActiveBtw] = useState<{
    readonly seq: number
    readonly conversationId: ConversationId
    readonly question: string
    readonly pending?: boolean
    readonly result: CliBtwResult
  } | null>(null)
  const slashLoadSeqRef = useRef(0)
  const btwSeqRef = useRef(0)

  const show = useCallback((next?: BoardTab | 'settings') => {
    setPanel(next)
    if (next) setChatDrawer(null)
  }, [])

  const openChatDrawer = useCallback((next: CliChatDrawerTab | null) => {
    setChatDrawer(next)
    if (next) setPanel(undefined)
  }, [])

  const openExtensionsTab = useCallback((nextTab: ExtensionsTab) => {
    setExtensionsTab(nextTab)
    setExtensionsFocusSeq(seq => seq + 1)
    setChatDrawer(null)
    setPanel('settings')
  }, [])
  const [theme, setTheme] = useState<string>(
    isElectron ? emptyLiveShell.settings.preferences.theme : mockShell.settings.preferences.theme,
  )
  const [mockThreads, setMockThreads] = useState(initialMockThreads)
  const [mockPlugins, setMockPlugins] = useState(initialMockPlugins)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [pendingAttachments, setPendingAttachments] = useState<
    Record<string, readonly AttachmentRef[]>
  >({})
  const [pendingFolders, setPendingFolders] = useState<Record<string, readonly FolderRef[]>>({})
  const [deliveryModes, setDeliveryModes] = useState<Record<string, 'steer' | 'enqueue'>>({})
  const [queues, setQueues] = useState<Record<string, ConversationQueue>>({})
  const [turnOverErrors, setTurnOverErrors] = useState<Record<string, string>>({})
  const [turnOverConfirmations, setTurnOverConfirmations] = useState<
    Record<string, TurnOverConfirmation>
  >({})
  const [edits, setEdits] = useState<Record<string, string[]>>({})
  const [history, setHistory] = useState(isElectron ? [] : mockHistorySeed)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [signature, setSignature] = useState<string>()
  const [toast, notify] = useState('')
  const [preview, toggle] = useState(false)
  const [handled, markHandled] = useState<string[]>([])
  const [submittingCardId, setSubmittingCardId] = useState<string>()
  const [allowAlwaysByCardId, setAllowAlwaysByCardId] = useState<Record<string, boolean>>({})
  const [swarms, setSwarms] = useState<readonly SwarmSummary[]>([])
  const [swarmDetails, setSwarmDetails] = useState<Readonly<Record<string, SwarmDetail>>>({})
  const [swarmDetailLoading, setSwarmDetailLoading] = useState(false)
  const [activeSwarmId, setActiveSwarmId] = useState<string>()
  const [selectedSwarmMember, setSelectedSwarmMember] = useState<{
    readonly swarmId: string
    readonly memberId: string
  } | null>(null)
  const [swarmStartFormOpen, setSwarmStartFormOpen] = useState(false)
  const [dismissedFinishedSwarmIds, setDismissedFinishedSwarmIds] = useState<readonly string[]>([])
  const [latestSwarmSnippet, setLatestSwarmSnippet] = useState<Readonly<Record<string, string>>>({})
  const [swarmModelOptions, setSwarmModelOptions] = useState<readonly CliModelOption[]>([])
  const [memberStreamRefreshToken, setMemberStreamRefreshToken] = useState(0)
  const [mockSwarmMemberMessages, setMockSwarmMemberMessages] = useState<
    Readonly<Record<string, readonly SwarmMemberMessage[]>>
  >({})
  const feed = useRef<HTMLDivElement>(null)
  const shellRef = useRef<ShellState>(liveShell)
  const queuesRef = useRef<Record<string, ConversationQueue>>(queues)
  const turnOverConfirmationsRef =
    useRef<Record<string, TurnOverConfirmation>>(turnOverConfirmations)
  const selectedSwarmMemberRef = useRef(selectedSwarmMember)
  selectedSwarmMemberRef.current = selectedSwarmMember
  const activeSwarmIdRef = useRef(activeSwarmId)
  activeSwarmIdRef.current = activeSwarmId
  const swarmDetailLoadSeqRef = useRef(0)
  const historySearchSeq = useRef(0)
  shellRef.current = liveShell
  queuesRef.current = queues
  turnOverConfirmationsRef.current = turnOverConfirmations

  const hasRealtime = Boolean(bridge?.realtime)
  const activeShell = isElectron ? liveShell : mockShell
  const activeTheme = isElectron ? liveShell.settings.preferences.theme : theme
  const app = appId ? activeShell.board.miniapps.find(a => a.id === appId) : undefined
  const conversationKey = toConversationKey(app?.id)
  const conversationId: ConversationId = isElectron
    ? app
      ? (liveShell.details[app.id]?.conversationId ?? conversationKey)
      : (liveShell.bunny.conversationId ?? 'bunny')
    : conversationKey
  const conversationIdRef = useRef(conversationId)
  conversationIdRef.current = conversationId
  const activeSegmentId = isElectron
    ? app
      ? (liveShell.details[app.id]?.segmentId ?? '')
      : liveShell.bunny.segmentId
    : 'mock'
  const draft = drafts[conversationKey] ?? ''
  const attachments = pendingAttachments[conversationKey] ?? []
  const folders = pendingFolders[conversationKey] ?? []
  const deliveryMode: 'steer' | 'enqueue' = deliveryModes[conversationKey] ?? 'enqueue'
  const activeQueue = queues[conversationId]
  const queueMessages: readonly QueuedMessage[] = activeQueue?.messages ?? []
  const turnOverError = turnOverErrors[conversationKey]
  const pendingTurnOver = turnOverConfirmations[conversationKey]

  const messages: readonly ChatMessage[] = isElectron
    ? app
      ? (liveShell.details[app.id]?.messages ?? [])
      : liveShell.bunny.messages
    : (mockThreads[conversationKey] ?? [])

  const activePlugins: readonly PluginSelection[] = isElectron
    ? app
      ? (liveShell.details[app.id]?.plugins ?? [{ ...app, own: true, active: true, selected: true }])
      : []
    : (mockPlugins[conversationKey] ?? [])

  const appEdits: string[] = app
    ? isElectron
      ? messages
          .filter(
            (m): m is Extract<ChatMessage, { kind: 'user' }> =>
              m.kind === 'user' && m.text.trim().length > 0,
          )
          .map(m => m.text)
      : (edits[conversationKey] ?? [])
    : []

  const pending = activeShell.cards.filter(c => c.state === 'pending' && !answers[c.id])
  const swarmPendingCards = pending.filter(c => Boolean(c.swarmId))
  const card = pending.find(
    c => !c.swarmId && (c.source.kind !== 'miniapp' ? !app : !app || c.source.appId === app.id),
  )
  const activeSwarmCount = swarms.filter(s => s.status === 'active').length
  const effectiveActiveSwarmId =
    activeSwarmId ?? swarms.find(s => s.status === 'active')?.id ?? swarms[0]?.id
  const swarmHeaderBadge = activeSwarmCount + swarmPendingCards.length
  const isSwarmMemberOpen = Boolean(!app && selectedSwarmMember)
  const inspectedSwarmDetail = selectedSwarmMember
    ? swarmDetails[selectedSwarmMember.swarmId]
    : undefined
  const inspectedSwarmSummary = selectedSwarmMember
    ? swarms.find(s => s.id === selectedSwarmMember.swarmId)
    : undefined
  const inspectedMember = selectedSwarmMember
    ? (inspectedSwarmDetail?.members.find(m => m.id === selectedSwarmMember.memberId) ??
      inspectedSwarmSummary?.members.find(m => m.id === selectedSwarmMember.memberId))
    : undefined
  const inspectedWorkspace =
    inspectedMember && inspectedSwarmDetail
      ? inspectedSwarmDetail.workspaces.find(w => w.id === inspectedMember.workspaceId)
      : undefined
  const status = isElectron
    ? app
      ? (liveShell.details[app.id]?.status ?? mockStatuses.idle)
      : liveShell.bunny.status
    : card
      ? mockStatuses.waiting
      : app
        ? mockStatuses.idle
        : mockStatuses.background
  const busy = status.state === 'working' || status.state === 'waiting'
  const runningTasks = activeShell.board.tasks.filter(
    t => t.state === 'running' || t.state === 'queued' || t.state === 'waiting',
  )
  const boardOpen = !!panel && panel !== 'settings'
  const notice = activeShell.notices.find(
    n =>
      !handled.includes(n.id) &&
      (n.target.kind !== 'request' || !answers[n.target.requestId]),
  )

  const applyQueueSnapshot = useCallback(
    (incoming: ConversationQueue, options?: { force?: boolean }) => {
      setQueues(prev => {
        const current = prev[incoming.conversationId]
        if (!options?.force && current) {
          const currentSeq = parseQueueRevision(current.revision)
          const incomingSeq = parseQueueRevision(incoming.revision)
          if (currentSeq !== undefined && incomingSeq !== undefined && incomingSeq < currentSeq) {
            return prev
          }
          if (current.revision === incoming.revision) {
            return prev
          }
        }
        const next = { ...prev, [incoming.conversationId]: incoming }
        queuesRef.current = next
        return next
      })
    },
    [],
  )

  const refreshSwarmDetail = useCallback(async (swarmId: string) => {
    const swarmBridge = bridge?.swarm
    if (!swarmBridge) return
    const seq = ++swarmDetailLoadSeqRef.current
    setSwarmDetailLoading(true)
    try {
      const detail = await swarmBridge.get(swarmId)
      if (seq !== swarmDetailLoadSeqRef.current) return
      setSwarmDetails(prev => ({ ...prev, [detail.id]: detail }))
      setSwarms(prev => upsertSwarmSummary(prev, detail))
      const lastMsg = detail.messages[detail.messages.length - 1]
      if (lastMsg) {
        setLatestSwarmSnippet(prev => ({
          ...prev,
          [detail.id]: `${lastMsg.authorName}: ${lastMsg.body}`,
        }))
      }
    } catch {
      // Keep cached detail if Core temporarily fails.
    } finally {
      if (seq === swarmDetailLoadSeqRef.current) {
        setSwarmDetailLoading(false)
      }
    }
  }, [])

  const refreshSwarmsList = useCallback(async () => {
    const swarmBridge = bridge?.swarm
    if (!swarmBridge) return
    try {
      const list = await swarmBridge.list()
      setSwarms(list)
      if (list.length > 0 && !activeSwarmIdRef.current) {
        setActiveSwarmId(list[0]!.id)
      }
    } catch {
      // Keep previous list when offline.
    }
  }, [])

  const loadSwarmModels = useCallback(() => {
    const cliAccount = bridge?.cliAccount
    if (!cliAccount) return
    void cliAccount
      .listModels()
      .then(models => setSwarmModelOptions(models))
      .catch(() => undefined)
  }, [])

  const refreshSettingsFromCore = useCallback(() => {
    if (!bridge) return
    void bridge
      .getSettings()
      .then(updated => {
        shellRef.current = { ...shellRef.current, settings: updated }
        setLiveShell(prev => ({ ...prev, settings: updated }))
      })
      .catch(() => undefined)
    loadSwarmModels()
  }, [loadSwarmModels])

  const refreshHistory = useCallback(async (query = '') => {
    if (!bridge) return
    const seq = ++historySearchSeq.current
    try {
      const items = await bridge.searchHistory(query)
      if (seq === historySearchSeq.current) {
        setHistory(projectHistory(items, shellRef.current))
      }
    } catch {
      // Keep previous history list when Core is offline.
    }
  }, [])

  // Electron live bridge bootstrap: fetch initial snapshot + subscribe SSE from snapshot cursor.
  useEffect(() => {
    if (!bridge) return
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    let retryTimer: number | undefined

    const connect = async () => {
      try {
        const snapshot = await bridge.getSnapshot()
        if (cancelled) return
        shellRef.current = snapshot.state
        setLiveShell(snapshot.state)
        const restoredDrafts: Record<string, string> = {}
        for (const [detailAppId, detail] of Object.entries(snapshot.state.details)) {
          if (detail && typeof detail.draft === 'string' && detail.draft.length > 0) {
            restoredDrafts[toConversationKey(detailAppId)] = detail.draft
          }
        }
        if (Object.keys(restoredDrafts).length > 0) {
          setDrafts(prev => {
            const next = { ...prev }
            for (const [key, draftText] of Object.entries(restoredDrafts)) {
              if (!next[key]) {
                next[key] = draftText
              }
            }
            return next
          })
        }
        void refreshHistory('')
        void refreshSwarmsList()
        loadSwarmModels()

        unsubscribe = bridge.subscribe({ afterCursor: snapshot.cursor }, event => {
          if (cancelled) return
          setLiveShell(prev => applyCoreEvent(prev, event))
          if (event.type === 'swarm.updated') {
            setSwarms(prev => upsertSwarmSummary(prev, event.swarm))
            setSwarmDetails(prev => {
              const existing = prev[event.swarm.id]
              if (!existing) return prev
              return {
                ...prev,
                [event.swarm.id]: {
                  ...existing,
                  ...event.swarm,
                },
              }
            })
            if (
              activeSwarmIdRef.current === event.swarm.id ||
              selectedSwarmMemberRef.current?.swarmId === event.swarm.id
            ) {
              void refreshSwarmDetail(event.swarm.id)
              setMemberStreamRefreshToken(t => t + 1)
            }
          }
          if (event.type === 'swarm.message') {
            const msg: SwarmMessage = event.message
            setLatestSwarmSnippet(prev => ({
              ...prev,
              [event.swarmId]: `${msg.authorName}: ${msg.body}`,
            }))
            setSwarmDetails(prev => {
              const existing = prev[event.swarmId]
              if (!existing) return prev
              if (existing.messages.some(m => m.id === msg.id)) return prev
              return {
                ...prev,
                [event.swarmId]: {
                  ...existing,
                  lastSeq: Math.max(existing.lastSeq, msg.seq),
                  messages: [...existing.messages, msg],
                },
              }
            })
            if (selectedSwarmMemberRef.current?.swarmId === event.swarmId) {
              setMemberStreamRefreshToken(t => t + 1)
            }
          }
          if (event.type === 'composer.draft.appended') {
            const draftKey = toMiniAppDraftKey(event.conversationId)
            setDrafts(prev => {
              const current = prev[draftKey] ?? ''
              return { ...prev, [draftKey]: current + event.text }
            })
          }
          if (event.type === 'segment.changed') {
            const changedKey =
              event.source.kind === 'bunny' ? 'bunny' : toConversationKey(event.source.appId)
            setTurnOverConfirmations(prev => {
              if (!prev[changedKey]) return prev
              const next = { ...prev }
              delete next[changedKey]
              return next
            })
            setTurnOverErrors(prev => {
              if (!prev[changedKey]) return prev
              const next = { ...prev }
              delete next[changedKey]
              return next
            })
            void refreshHistory('')
          }
        })
      } catch {
        if (cancelled) return
        setLiveShell(prev => ({
          ...prev,
          bunny: {
            ...prev.bunny,
            status: { state: 'failed', label: '等待 Core 连接…' },
          },
        }))
        retryTimer = window.setTimeout(() => {
          void connect()
        }, 2000)
      }
    }

    void connect()
    return () => {
      cancelled = true
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
      unsubscribe?.()
    }
  }, [refreshHistory, refreshSwarmsList, refreshSwarmDetail, loadSwarmModels])

  // Subscribe to realtime message queue updates before fetching initial snapshot so no event is missed.
  useEffect(() => {
    const realtime = bridge?.realtime
    if (!realtime || !conversationId) return
    let cancelled = false

    const unsubscribe = realtime.subscribeQueue(conversationId, {}, event => {
      if (cancelled) return
      if (event.type === 'queue.changed' && event.queue) {
        // Synthetic authoritative resync frames emitted on connect/reconnect carry an empty cursor.
        applyQueueSnapshot(event.queue, { force: event.cursor === '' })
      }
    })

    void realtime
      .listQueue(conversationId)
      .then(queue => {
        if (cancelled) return
        applyQueueSnapshot(queue)
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [conversationId, applyQueueSnapshot])

  // Inform Electron Main when switching narrow rail / expanded board / MiniApp or Swarm desk layout.
  useEffect(() => {
    const mode: LayoutMode =
      app || isSwarmMemberOpen || panel === 'swarm'
        ? 'desk'
        : panel || chatDrawer
          ? 'expanded'
          : 'narrow'
    shellHost?.setLayoutMode(mode)
  }, [app, isSwarmMemberOpen, panel, chatDrawer])

  // Load full Swarm detail when opening the Swarm Overview or Member Detail workbench.
  useEffect(() => {
    const targetId =
      selectedSwarmMember?.swarmId ?? (panel === 'swarm' ? effectiveActiveSwarmId : undefined)
    if (!targetId) return
    void refreshSwarmDetail(targetId)
    loadSwarmModels()
  }, [
    panel,
    effectiveActiveSwarmId,
    selectedSwarmMember?.swarmId,
    refreshSwarmDetail,
    loadSwarmModels,
  ])

  const refreshSnapshotFromCore = useCallback(() => {
    if (!bridge) return
    void bridge
      .getSnapshot()
      .then(snap => {
        shellRef.current = snap.state
        setLiveShell(snap.state)
      })
      .catch(() => undefined)
  }, [])

  const previewCommands = useCallback((): readonly CliSlashCommand[] => {
    if (!bridge?.cliExtensions) return PREVIEW_SLASH_COMMANDS
    return PREVIEW_SLASH_COMMANDS.map(cmd =>
      cmd.id === 'mcp' || cmd.id === 'plugins' || cmd.id === 'skills'
        ? { ...cmd, availability: 'available', unavailableReason: undefined }
        : cmd,
    )
  }, [])

  const loadSlashCommands = useCallback(() => {
    const cliChat = bridge?.cliChat
    if (!cliChat) {
      setSlashCommands(previewCommands())
      setSlashCommandsStatus('ready')
      return
    }
    const targetConvId = conversationIdRef.current
    const seq = ++slashLoadSeqRef.current
    setSlashCommandsLoading(true)
    setSlashCommandsStatus(prev => (prev === 'ready' ? 'ready' : 'loading'))
    void cliChat
      .listCommands(targetConvId)
      .then(list => {
        if (seq !== slashLoadSeqRef.current || conversationIdRef.current !== targetConvId) return
        setSlashCommands(mergeSwarmSlashCommand(list))
        setSlashCommandsStatus('ready')
      })
      .catch(() => {
        if (seq !== slashLoadSeqRef.current || conversationIdRef.current !== targetConvId) return
        setSlashCommandsStatus(prev => (prev === 'ready' ? 'ready' : 'error'))
      })
      .finally(() => {
        if (seq === slashLoadSeqRef.current && conversationIdRef.current === targetConvId) {
          setSlashCommandsLoading(false)
        }
      })
  }, [previewCommands])

  const handleExtensionsUpdated = useCallback(() => {
    refreshSettingsFromCore()
    refreshSnapshotFromCore()
  }, [refreshSettingsFromCore, refreshSnapshotFromCore])

  useEffect(() => {
    loadSlashCommands()
  }, [conversationId, loadSlashCommands])

  // Poll live /btw side question until terminal state without interrupting main thread.
  useEffect(() => {
    if (!activeBtw || activeBtw.pending) return
    const cliChat = bridge?.cliChat
    if (!cliChat) return
    if (activeBtw.result.state !== 'accepted' && activeBtw.result.state !== 'running') return
    let cancelled = false
    let polls = 0
    const targetSeq = activeBtw.seq
    const targetConvId = activeBtw.conversationId
    const targetBtwId = activeBtw.result.id

    const tick = () => {
      if (cancelled || polls >= 60) return
      polls += 1
      void cliChat
        .getBtw(targetConvId, targetBtwId)
        .then(next => {
          if (
            cancelled ||
            targetSeq !== btwSeqRef.current ||
            conversationIdRef.current !== targetConvId
          ) {
            return
          }
          setActiveBtw(prev =>
            prev && prev.seq === targetSeq && prev.result.id === targetBtwId
              ? { ...prev, result: next }
              : prev,
          )
          if (next.state === 'accepted' || next.state === 'running') {
            timer = window.setTimeout(tick, 900)
          }
        })
        .catch(() => {
          if (
            !cancelled &&
            polls < 60 &&
            targetSeq === btwSeqRef.current &&
            conversationIdRef.current === targetConvId
          ) {
            timer = window.setTimeout(tick, 1500)
          }
        })
    }

    let timer = window.setTimeout(tick, 700)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [
    activeBtw?.seq,
    activeBtw?.pending,
    activeBtw?.conversationId,
    activeBtw?.result.id,
    activeBtw?.result.state,
  ])

  // Invalidate in-flight /btw requests and dismiss stale card when switching conversations.
  useEffect(() => {
    btwSeqRef.current += 1
    setActiveBtw(prev => (prev && prev.conversationId !== conversationId ? null : prev))
  }, [conversationId])

  const handleAskBtw = useCallback(
    async (rawQuestion: string) => {
      const question = rawQuestion.trim()
      if (!question) return
      const targetConvId = conversationIdRef.current
      const seq = ++btwSeqRef.current
      const cliChat = bridge?.cliChat
      if (!cliChat) {
        setActiveBtw({
          seq,
          conversationId: targetConvId,
          question,
          result: {
            id: `preview-btw-${Date.now()}`,
            state: 'finished',
            text: '这是浏览器预览模式的独立旁问结果，不会写入主对话记录，也不会中断当前任务。',
          },
        })
        return
      }
      setActiveBtw({
        seq,
        conversationId: targetConvId,
        question,
        pending: true,
        result: { id: `pending-btw-${seq}`, state: 'accepted' },
      })
      try {
        const res = await cliChat.askBtw(targetConvId, {
          text: question,
          requestId: nextRequestId(),
        })
        if (seq !== btwSeqRef.current || conversationIdRef.current !== targetConvId) {
          return
        }
        setActiveBtw({ seq, conversationId: targetConvId, question, pending: false, result: res })
      } catch (err) {
        if (seq !== btwSeqRef.current || conversationIdRef.current !== targetConvId) {
          return
        }
        setActiveBtw(prev => (prev && prev.seq === seq ? null : prev))
        notify(err instanceof Error ? err.message : '发起旁问失败，主对话未受影响')
      }
    },
    [],
  )

  const handleStartSwarm = useCallback(
    async (input: SwarmStartInput) => {
      const swarmBridge = bridge?.swarm
      if (!swarmBridge) {
        const now = new Date().toISOString()
        const id = `mock-swarm-${Date.now()}`
        const coordId = `${id}-coord`
        const wsId = `${id}-ws-root`
        const coordMember: SwarmMember = {
          id: coordId,
          swarmId: id,
          name: 'coordinator',
          role: 'swarm-coordinator',
          brief: input.goal,
          generation: 1,
          model: input.model || 'preview/gemini-flash',
          workspaceId: wsId,
          workspaceKind: 'inherit',
          workspacePath: '(preview workspace)',
          workspaceLifecycle: 'active',
          access: 'write',
          state: 'waiting',
          stopReason: null,
          pendingApprovals: 0,
          queuedDeliveries: 0,
          createdAt: now,
          updatedAt: now,
        }
        const detail: SwarmDetail = {
          id,
          title: input.title?.trim() || input.goal.slice(0, 28),
          goal: input.goal,
          coordinatorMemberId: coordId,
          coordinatorMode: input.coordinatorMode ?? 'fork',
          sourceConversationId: input.sourceConversationId ?? conversationIdRef.current,
          rootWorkspacePath: '(preview workspace)',
          status: 'active',
          memberCounts: { total: 1, working: 0, waiting: 1, stopped: 0, killed: 0 },
          pendingApprovals: 0,
          lastSeq: 1,
          members: [coordMember],
          workspaces: [
            {
              id: wsId,
              swarmId: id,
              kind: 'inherit',
              path: '(preview workspace)',
              lifecycle: 'active',
              canCleanup: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
          messages: [
            {
              id: `${id}-msg-1`,
              swarmId: id,
              seq: 1,
              authorName: 'system',
              kind: 'brief',
              mentions: ['coordinator'],
              body: `协作目标：${input.goal}`,
              createdAt: now,
            },
          ],
          pendingDeliveryCount: 0,
          createdAt: now,
          updatedAt: now,
        }
        setSwarms(prev => upsertSwarmSummary(prev, detail))
        setSwarmDetails(prev => ({ ...prev, [detail.id]: detail }))
        setActiveSwarmId(detail.id)
        setSwarmStartFormOpen(false)
        setSelectedSwarmMember(null)
        show('swarm')
        notify('已发起多智能体协作（预览模式）')
        return
      }
      const detail = await swarmBridge.start(input)
      setSwarms(prev => upsertSwarmSummary(prev, detail))
      setSwarmDetails(prev => ({ ...prev, [detail.id]: detail }))
      setActiveSwarmId(detail.id)
      setSwarmStartFormOpen(false)
      setSelectedSwarmMember(null)
      show('swarm')
      notify(`已启动协作：${detail.title}`)
    },
    [show],
  )

  const handlePostSwarmMessage = useCallback(
    async (swarmId: string, input: SwarmPostMessageInput) => {
      const swarmBridge = bridge?.swarm
      if (!swarmBridge) {
        const now = new Date().toISOString()
        setSwarmDetails(prev => {
          const existing = prev[swarmId]
          if (!existing) return prev
          const seq = existing.lastSeq + 1
          const msg: SwarmMessage = {
            id: `${swarmId}-msg-${seq}`,
            swarmId,
            seq,
            authorName: '你',
            kind: input.kind ?? 'post',
            mentions: input.mentions ?? [],
            body: input.text,
            createdAt: now,
          }
          return {
            ...prev,
            [swarmId]: {
              ...existing,
              lastSeq: seq,
              messages: [...existing.messages, msg],
            },
          }
        })
        setLatestSwarmSnippet(prev => ({ ...prev, [swarmId]: `你: ${input.text}` }))
        notify(input.urgent ? '已紧急插话到协作室（预览模式）' : '已发送到共享留言板（预览模式）')
        return
      }
      const msg = await swarmBridge.postMessage(swarmId, input)
      setLatestSwarmSnippet(prev => ({
        ...prev,
        [swarmId]: `${msg.authorName}: ${msg.body}`,
      }))
      setSwarmDetails(prev => {
        const existing = prev[swarmId]
        if (!existing) return prev
        if (existing.messages.some(m => m.id === msg.id)) return prev
        return {
          ...prev,
          [swarmId]: {
            ...existing,
            lastSeq: Math.max(existing.lastSeq, msg.seq),
            messages: [...existing.messages, msg],
          },
        }
      })
      notify(input.urgent ? '已发送紧急插话到协作室' : '已发布到共享留言板')
    },
    [],
  )

  const handleAddSwarmMembers = useCallback(
    async (swarmId: string, input: SwarmAddMemberInput) => {
      const swarmBridge = bridge?.swarm
      if (!swarmBridge) {
        const now = new Date().toISOString()
        const memberId = `${swarmId}-member-${Date.now()}`
        const wsId = `${swarmId}-ws-${Date.now()}`
        const role =
          input.role === 'readonly' || input.role === 'swarm-readonly'
            ? 'swarm-readonly'
            : 'swarm-worker'
        setSwarmDetails(prev => {
          const existing = prev[swarmId]
          if (!existing) return prev
          const newMember: SwarmMember = {
            id: memberId,
            swarmId,
            name: input.name,
            role,
            brief: input.brief,
            parentMemberId: existing.coordinatorMemberId,
            generation: 1,
            model: input.model || 'preview/gemini-flash',
            workspaceId: wsId,
            workspaceKind: input.workspace ?? 'inherit',
            workspacePath:
              input.workspace === 'share'
                ? `H:\\Worktrees\\swarm-preview-${input.name}`
                : existing.rootWorkspacePath,
            workspaceBranch: input.workspace === 'share' ? `swarm/preview-${input.name}` : undefined,
            workspaceLifecycle: 'active',
            access: role === 'swarm-readonly' ? 'read' : (input.access ?? 'write'),
            state: 'waiting',
            stopReason: null,
            pendingApprovals: 0,
            queuedDeliveries: 0,
            createdAt: now,
            updatedAt: now,
          }
          const updated: SwarmDetail = {
            ...existing,
            members: [...existing.members, newMember],
            memberCounts: {
              ...existing.memberCounts,
              total: existing.memberCounts.total + 1,
              waiting: existing.memberCounts.waiting + 1,
            },
            workspaces: [
              ...existing.workspaces,
              {
                id: wsId,
                swarmId,
                kind: input.workspace ?? 'inherit',
                path: newMember.workspacePath ?? existing.rootWorkspacePath,
                branch: newMember.workspaceBranch,
                lifecycle: 'active',
                canCleanup: false,
                createdAt: now,
                updatedAt: now,
              },
            ],
            updatedAt: now,
          }
          setSwarms(list => upsertSwarmSummary(list, updated))
          return { ...prev, [swarmId]: updated }
        })
        notify(`已添加成员 @${input.name}（预览模式）`)
        return
      }
      const res = await swarmBridge.addMembers(swarmId, input)
      setSwarmDetails(prev => ({ ...prev, [res.swarm.id]: res.swarm }))
      setSwarms(prev => upsertSwarmSummary(prev, res.swarm))
      notify(`已添加成员：${res.members.map(m => `@${m.name}`).join('、')}`)
    },
    [],
  )

  const handleFinishSwarm = useCallback(async (swarmId: string, input?: SwarmFinishInput) => {
    const swarmBridge = bridge?.swarm
    if (!swarmBridge) {
      const now = new Date().toISOString()
      setSwarmDetails(prev => {
        const existing = prev[swarmId]
        if (!existing) return prev
        const updated: SwarmDetail = {
          ...existing,
          status: 'finished',
          summary: input?.summary || '协作已完成（预览模式）',
          updatedAt: now,
        }
        setSwarms(list => upsertSwarmSummary(list, updated))
        return { ...prev, [swarmId]: updated }
      })
      notify('已结束协作（预览模式）')
      return
    }
    const detail = await swarmBridge.finish(swarmId, input)
    setSwarmDetails(prev => ({ ...prev, [detail.id]: detail }))
    setSwarms(prev => upsertSwarmSummary(prev, detail))
    notify(`已结束协作：${detail.title}`)
  }, [])

  const handleLoadMemberMessages = useCallback(
    async (swarmId: string, memberId: string): Promise<readonly SwarmMemberMessage[]> => {
      const swarmBridge = bridge?.swarm
      if (!swarmBridge) {
        return mockSwarmMemberMessages[`${swarmId}:${memberId}`] ?? []
      }
      return swarmBridge.getMemberMessages(swarmId, memberId)
    },
    [mockSwarmMemberMessages],
  )

  const handleChatSwarmMember = useCallback(
    async (swarmId: string, memberId: string, input: SwarmMemberChatInput) => {
      const swarmBridge = bridge?.swarm
      if (!swarmBridge) {
        const now = new Date().toISOString()
        const key = `${swarmId}:${memberId}`
        setMockSwarmMemberMessages(prev => ({
          ...prev,
          [key]: [
            ...(prev[key] ?? []),
            { id: `u-${Date.now()}`, at: now, role: 'user', text: input.text },
            {
              id: `a-${Date.now() + 1}`,
              at: now,
              role: 'assistant',
              text: '收到指令（预览模式，不会执行本地改动）。',
            },
          ],
        }))
        return
      }
      const updatedMember = await swarmBridge.chatMember(swarmId, memberId, input)
      setSwarmDetails(prev => {
        const existing = prev[swarmId]
        if (!existing) return prev
        return {
          ...prev,
          [swarmId]: {
            ...existing,
            members: existing.members.map(m => (m.id === updatedMember.id ? updatedMember : m)),
          },
        }
      })
      void refreshSwarmDetail(swarmId)
    },
    [refreshSwarmDetail],
  )

  const handleSwitchSwarmMemberModel = useCallback(
    async (
      swarmId: string,
      memberId: string,
      input: SwarmMemberModelInput,
    ): Promise<SwarmMemberModelResult> => {
      const swarmBridge = bridge?.swarm
      if (!swarmBridge) {
        const target = input.model ?? `${input.providerId}/${input.modelId}`
        const detail = swarmDetails[swarmId]
        const existingMember = detail?.members.find(m => m.id === memberId)
        if (!existingMember) throw new Error('成员不存在')
        const nextMember: SwarmMember = { ...existingMember, model: target }
        setSwarmDetails(prev => {
          const cur = prev[swarmId]
          if (!cur) return prev
          const updated: SwarmDetail = {
            ...cur,
            members: cur.members.map(m => (m.id === memberId ? nextMember : m)),
          }
          setSwarms(list => upsertSwarmSummary(list, updated))
          return { ...prev, [swarmId]: updated }
        })
        return { member: nextMember, effectiveModel: target }
      }
      const res = await swarmBridge.switchMemberModel(swarmId, memberId, input)
      setSwarmDetails(prev => {
        const cur = prev[swarmId]
        if (!cur) return prev
        const updated: SwarmDetail = {
          ...cur,
          members: cur.members.map(m => (m.id === res.member.id ? res.member : m)),
        }
        setSwarms(list => upsertSwarmSummary(list, updated))
        return { ...prev, [swarmId]: updated }
      })
      return res
    },
    [swarmDetails],
  )

  const handleStopSwarmMember = useCallback(
    async (swarmId: string, memberId: string) => {
      const swarmBridge = bridge?.swarm
      if (!swarmBridge) return
      const updatedMember = await swarmBridge.stopMember(swarmId, memberId)
      setSwarmDetails(prev => {
        const cur = prev[swarmId]
        if (!cur) return prev
        const updated: SwarmDetail = {
          ...cur,
          members: cur.members.map(m => (m.id === updatedMember.id ? updatedMember : m)),
        }
        setSwarms(list => upsertSwarmSummary(list, updated))
        return { ...prev, [swarmId]: updated }
      })
      void refreshSwarmDetail(swarmId)
      notify(`已停止 @${updatedMember.name}`)
    },
    [refreshSwarmDetail],
  )

  const handleKillSwarmMember = useCallback(async (swarmId: string, memberId: string) => {
    const swarmBridge = bridge?.swarm
    if (!swarmBridge) return
    const detail = await swarmBridge.killMember(swarmId, memberId)
    setSwarmDetails(prev => ({ ...prev, [detail.id]: detail }))
    setSwarms(prev => upsertSwarmSummary(prev, detail))
    notify('已终止该成员')
  }, [])

  const handleCleanupSwarmWorkspace = useCallback(
    async (
      swarmId: string,
      workspaceId: string,
      input?: SwarmWorkspaceCleanupInput,
    ): Promise<SwarmWorkspaceCleanupResult> => {
      const swarmBridge = bridge?.swarm
      if (!swarmBridge) {
        throw new Error('预览模式不支持清理工作区')
      }
      const res = await swarmBridge.cleanupWorkspace(swarmId, workspaceId, input)
      void refreshSwarmDetail(swarmId)
      return res
    },
    [refreshSwarmDetail],
  )

  const openSwarmOverview = useCallback(
    (swarmId?: string) => {
      setAppId(undefined)
      setSelectedSwarmMember(null)
      toggle(false)
      if (swarmId) {
        setActiveSwarmId(swarmId)
        setSwarmStartFormOpen(false)
      }
      show('swarm')
    },
    [show],
  )

  const openSwarmMember = useCallback(
    (swarmId: string, memberId: string) => {
      setAppId(undefined)
      setActiveSwarmId(swarmId)
      setSelectedSwarmMember({ swarmId, memberId })
      toggle(false)
      void refreshSwarmDetail(swarmId)
    },
    [refreshSwarmDetail],
  )

  async function handleUnmatchedSlashCommand(token: string, args: string) {
    const targetKey = conversationKey
    const name = normalizeCommandName(token)
    if (name === 'swarm' || name === 'collab') {
      setDrafts(prev => ({ ...prev, [targetKey]: '' }))
      const trimmedGoal = args.trim()
      if (!trimmedGoal) {
        setSwarmStartFormOpen(true)
        openSwarmOverview()
        return
      }
      try {
        await handleStartSwarm({
          goal: trimmedGoal,
          sourceConversationId: conversationId,
          coordinatorMode: conversationId === 'bunny' ? 'fork' : undefined,
        })
      } catch (err) {
        setDrafts(prev => ({ ...prev, [targetKey]: `/swarm ${trimmedGoal}` }))
        notify(err instanceof Error ? err.message : '启动协作失败，请稍后重试')
      }
      return
    }
    if (name === 'btw' || name === 'side') {
      if (!args.trim()) {
        setDrafts(prev => ({ ...prev, [targetKey]: '/btw ' }))
        notify('请在 /btw 后写下想顺手问的问题')
        return
      }
      setDrafts(prev => ({ ...prev, [targetKey]: '' }))
      await handleAskBtw(args)
      return
    }
    if (slashCommandsStatus === 'loading' || slashCommandsLoading) {
      notify('命令目录正在加载，已为你保留输入，请稍候再试')
      return
    }
    if (slashCommandsStatus === 'error') {
      loadSlashCommands()
      notify('命令目录暂未就绪，正在重试加载，已为你保留输入')
    }
  }

  async function handleExecuteSlashCommand(command: CliSlashCommand, args: string) {
    const targetKey = conversationKey
    const targetConvId = conversationId
    const name = normalizeCommandName(command.name)

    if (command.availability !== 'available') {
      notify(command.unavailableReason ? `暂不可用：${command.unavailableReason}` : '该命令当前暂不可用')
      return
    }

    // Clear composer input once accepted; restore if arguments are rejected.
    setDrafts(prev => ({ ...prev, [targetKey]: '' }))

    if (name === 'swarm' || name === 'collab') {
      const trimmedGoal = args.trim()
      if (!trimmedGoal) {
        setSwarmStartFormOpen(true)
        openSwarmOverview()
        return
      }
      try {
        await handleStartSwarm({
          goal: trimmedGoal,
          sourceConversationId: targetConvId,
          coordinatorMode: targetConvId === 'bunny' ? 'fork' : undefined,
        })
      } catch (err) {
        setDrafts(prev => ({ ...prev, [targetKey]: `/swarm ${trimmedGoal}` }))
        notify(err instanceof Error ? err.message : '启动协作失败，请稍后重试')
      }
      return
    }

    if (name === 'btw') {
      if (!args.trim()) {
        setDrafts(prev => ({ ...prev, [targetKey]: '/btw ' }))
        return
      }
      await handleAskBtw(args)
      return
    }

    if (name === 'compact') {
      await handleCompact(args || undefined)
      return
    }

    if (name === 'plan') {
      const cliChat = bridge?.cliChat
      const trimmedArgs = args.trim()
      const lower = trimmedArgs.toLowerCase()
      if (!cliChat || !trimmedArgs || lower === 'status' || lower === 'view') {
        openChatDrawer('workflow')
        return
      }
      const kind = lower === 'exit' || lower === 'off' ? 'plan-exit' : 'plan-entry'
      const text =
        kind === 'plan-exit'
          ? '请退出计划模式并开始按确认方案执行。'
          : lower === 'enter' || lower === 'on' || lower === 'start'
            ? '请先为当前需求制定一份清晰的实现计划。'
            : trimmedArgs
      try {
        await cliChat.send(targetConvId, {
          text,
          attachments: [],
          folders: [],
          requestId: nextRequestId(),
          clientIntent: { kind },
        })
        notify(kind === 'plan-exit' ? '已请求退出计划模式' : '已发起计划模式')
      } catch (err) {
        notify(err instanceof Error ? err.message : '发起计划模式失败')
      }
      return
    }

    if (name === 'review') {
      const cliChat = bridge?.cliChat
      if (!cliChat || !args.trim()) {
        openChatDrawer('workflow')
        return
      }
      try {
        await cliChat.send(targetConvId, {
          text: args.trim(),
          attachments: [],
          folders: [],
          requestId: nextRequestId(),
          reviewRequest: { kind: 'custom', instructions: args.trim() },
        })
        notify('已发起自定义代码评审')
      } catch (err) {
        notify(err instanceof Error ? err.message : '发起代码评审失败')
      }
      return
    }

    const cliChat = bridge?.cliChat
    if (!cliChat) {
      if (name === 'usage' || name === 'cost') openChatDrawer('usage')
      else if (name === 'sessions' || name === 'resume') openChatDrawer('sessions')
      else if (name === 'goal') openChatDrawer('workflow')
      else if (name === 'tasks' || name === 'space') show('tasks')
      else if (name === 'library') show('library')
      else if (name === 'mcp') openExtensionsTab('mcp')
      else if (name === 'plugins' || name === 'plugin') openExtensionsTab('plugins')
      else if (name === 'skills' || name === 'skill') openExtensionsTab('skills')
      else if (name === 'account' || name === 'security') show('settings')
      else notify(`已触发 /${name}（预览模式）`)
      return
    }

    if (name === 'goal' && !args.trim()) {
      openChatDrawer('workflow')
      return
    }

    try {
      const result = await cliChat.executeCommand(targetConvId, {
        commandId: command.id,
        args,
      })
      if (result.status === 'open-panel') {
        if (result.panel === 'usage') openChatDrawer('usage')
        else if (result.panel === 'sessions') openChatDrawer('sessions')
        else if (result.panel === 'tasks') show(name === 'library' ? 'library' : 'tasks')
        else if (result.panel === 'extensions') {
          if (name === 'plugins' || name === 'plugin') openExtensionsTab('plugins')
          else if (name === 'skills' || name === 'skill') openExtensionsTab('skills')
          else openExtensionsTab('mcp')
        } else show('settings')
      } else if (result.status === 'handled') {
        if (name === 'library') show('library')
        else if (name === 'space') show('tasks')
        refreshSnapshotFromCore()
        notify(`已执行 /${name}`)
      } else if (result.reason === 'invalid-arguments') {
        setDrafts(prev => ({ ...prev, [targetKey]: `/${name} ${args}`.trimEnd() + ' ' }))
        notify('命令参数不完整或格式无效，请补充后重试')
      } else if (result.reason === 'confirmation-required') {
        notify('该操作需要二次确认，请使用对应确认按钮操作')
      } else {
        notify(command.unavailableReason ? `暂不可用：${command.unavailableReason}` : '该命令当前暂不可用')
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : `执行 /${name} 失败`)
    }
  }

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => notify(''), 2300)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    feed.current?.scrollTo(0, feed.current.scrollHeight)
  }, [conversationKey, messages, card?.id])

  function enter(next?: MiniApp) {
    setAppId(next?.id)
    show(undefined)
    toggle(false)
    if (bridge && next) {
      const targetKey = toConversationKey(next.id)
      void bridge.openMiniApp(next.id).catch(() => undefined)
      void bridge
        .getMiniAppDetail(next.id)
        .then(detail => {
          setLiveShell(prev => ({
            ...prev,
            details: { ...prev.details, [next.id]: detail },
          }))
          if (typeof detail.draft === 'string' && detail.draft.length > 0) {
            setDrafts(prev => (prev[targetKey] ? prev : { ...prev, [targetKey]: detail.draft! }))
          }
        })
        .catch(() => undefined)
    }
  }

  function flip() {
    if (bridge) {
      const action = app
        ? bridge.turnOverMiniApp(app.id, {
            pluginIds: activePlugins.filter(p => p.selected).map(p => p.id),
          })
        : bridge.turnOver()
      void action
        .then(() => {
          void refreshHistory('')
          notify(messages.length ? '已归档原话和最终答复，翻到新的一页' : '已翻到新的一页')
        })
        .catch(err => notify(err instanceof Error ? err.message : '翻篇失败，请稍后重试'))
      return
    }

    const clean = messages.flatMap(m =>
      m.kind === 'user' || (m.kind === 'assistant' && m.phase === 'final')
        ? [
            {
              who: m.kind === 'user' ? '你' : appNameFromState(mockShell, app?.id ?? 'bunny'),
              text: m.text,
            },
          ]
        : [],
    )
    setHistory([...clean, ...history])
    setMockThreads({ ...mockThreads, [conversationKey]: [] })
    if (app) {
      setMockPlugins({
        ...mockPlugins,
        [conversationKey]: activePlugins.map(p => ({ ...p, active: p.selected })),
      })
    }
    notify(clean.length ? '已归档原话和最终答复，翻到新的一页' : '已翻到新的一页')
  }

  function clearTurnOverConfirmation(targetKey: string) {
    setTurnOverConfirmations(prev => {
      if (!prev[targetKey]) return prev
      const next = { ...prev }
      delete next[targetKey]
      return next
    })
  }

  async function handlePrepareTurnOver(): Promise<TurnOverConfirmation | undefined> {
    const targetKey = conversationKey
    const targetConversationId = conversationId
    setTurnOverErrors(prev => {
      if (!prev[targetKey]) return prev
      const next = { ...prev }
      delete next[targetKey]
      return next
    })
    const realtime = bridge?.realtime
    if (!realtime) {
      const mockConfirmation: TurnOverConfirmation = {
        conversationId: targetConversationId,
        segmentId: activeSegmentId,
        confirmationId: `mock-${Date.now()}`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }
      setTurnOverConfirmations(prev => ({ ...prev, [targetKey]: mockConfirmation }))
      return mockConfirmation
    }
    try {
      const confirmation = await realtime.prepareTurnOver(targetConversationId)
      setTurnOverConfirmations(prev => ({ ...prev, [targetKey]: confirmation }))
      return confirmation
    } catch (err) {
      clearTurnOverConfirmation(targetKey)
      const message = err instanceof Error ? err.message : '准备翻篇失败，原有对话已保留。'
      setTurnOverErrors(prev => ({ ...prev, [targetKey]: message }))
      notify('准备翻篇失败，已保留当前内容')
      return undefined
    }
  }

  async function handleConfirmTurnOver(
    expectedConfirmation: TurnOverConfirmation,
  ): Promise<TurnOverResult | void> {
    const targetKey = conversationKey
    const targetAppId = app?.id
    const targetConversationId = conversationId
    setTurnOverErrors(prev => {
      if (!prev[targetKey]) return prev
      const next = { ...prev }
      delete next[targetKey]
      return next
    })

    const stored = turnOverConfirmationsRef.current[targetKey]
    const currentSegmentId = isElectron
      ? targetAppId
        ? (shellRef.current.details[targetAppId]?.segmentId ?? '')
        : shellRef.current.bunny.segmentId
      : activeSegmentId
    const expiresMs = Date.parse(expectedConfirmation.expiresAt)

    clearTurnOverConfirmation(targetKey)

    if (!stored || stored.confirmationId !== expectedConfirmation.confirmationId) {
      const message = '翻篇确认已失效，请重新点击「翻篇」确认。'
      setTurnOverErrors(prev => ({ ...prev, [targetKey]: message }))
      notify('翻篇确认已失效，请重新确认')
      return undefined
    }
    if (expectedConfirmation.segmentId !== currentSegmentId) {
      const message = '当前页面已切换到新段，请重新点击「翻篇」确认。'
      setTurnOverErrors(prev => ({ ...prev, [targetKey]: message }))
      notify('页面已换段，请重新确认翻篇')
      return undefined
    }
    if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
      const message = '翻篇确认已过期，已为你保留当前内容，请重新点击「翻篇」确认。'
      setTurnOverErrors(prev => ({ ...prev, [targetKey]: message }))
      notify('翻篇确认已过期，请重新确认')
      return undefined
    }

    const realtime = bridge?.realtime
    if (!realtime) {
      flip()
      return
    }

    try {
      const result = await realtime.turnOver(expectedConfirmation.conversationId, {
        confirmationId: expectedConfirmation.confirmationId,
      })
      if (result.status === 'turned-over') {
        void refreshHistory('')
        if (targetAppId && bridge) {
          void bridge
            .getMiniAppDetail(targetAppId)
            .then(detail => {
              setLiveShell(prev => ({
                ...prev,
                details: { ...prev.details, [targetAppId]: detail },
              }))
            })
            .catch(() => undefined)
        }
        notify(messages.length ? '已归档原话和最终答复，翻到新的一页' : '已翻到新的一页')
      } else {
        const message = formatTurnOverFailure(result.code)
        setTurnOverErrors(prev => ({ ...prev, [targetKey]: message }))
        notify('翻篇未完成，已为你保留当前内容')
      }
      return result
    } catch {
      notify('翻篇响应超时或连接中断，正在核实页面状态…')
      try {
        const [freshSnapshot, freshQueue] = await Promise.all([
          bridge!.getSnapshot(),
          realtime.listQueue(targetConversationId).catch(() => undefined),
        ])
        shellRef.current = freshSnapshot.state
        setLiveShell(freshSnapshot.state)
        if (freshQueue) {
          applyQueueSnapshot(freshQueue, { force: true })
        }
        let verifiedSegmentId = freshSnapshot.state.bunny.segmentId
        if (targetAppId) {
          const freshDetail = await bridge!
            .getMiniAppDetail(targetAppId)
            .catch(() => freshSnapshot.state.details[targetAppId])
          if (freshDetail) {
            setLiveShell(prev => ({
              ...prev,
              details: { ...prev.details, [targetAppId]: freshDetail },
            }))
            verifiedSegmentId = freshDetail.segmentId
          } else {
            verifiedSegmentId = ''
          }
        }

        if (verifiedSegmentId && verifiedSegmentId !== expectedConfirmation.segmentId) {
          void refreshHistory('')
          notify('已核实：翻篇已完成并开启新的一页')
        } else {
          const message = '翻篇未完成，已核实原对话仍在当前页，可稍后重试。'
          setTurnOverErrors(prev => ({ ...prev, [targetKey]: message }))
          notify('已核实：翻篇未完成，当前内容仍在')
        }
      } catch {
        const message = '与核心服务连接中断，暂无法确认翻篇结果，请恢复连接后核对当前页面。'
        setTurnOverErrors(prev => ({ ...prev, [targetKey]: message }))
        notify('连接中断，暂无法确认翻篇结果')
      }
      return undefined
    }
  }

  async function handleCompact(customInstructions?: string): Promise<CompactionResult | void> {
    const trimmed = customInstructions?.trim() || undefined
    const realtime = bridge?.realtime
    if (!realtime) {
      notify(trimmed ? `已按「${trimmed}」压缩上下文（预览模式）` : '已压缩上下文（预览模式）')
      return { status: 'compacted' }
    }
    try {
      const result = await realtime.compactConversation(conversationId, trimmed)
      notify(formatCompactionResult(result))
      return result
    } catch (err) {
      notify(err instanceof Error ? err.message : '压缩上下文失败，原对话已保留')
      return { status: 'failed', code: 'compaction-failed' }
    }
  }

  function send(requestedMode?: DeliveryMode) {
    const text = draft.trim()
    const sendAttachments = pendingAttachments[conversationKey] ?? []
    const sendFolders = pendingFolders[conversationKey] ?? []
    if (bridge && !bridge.realtime) {
      if (!text) return
    } else if (!text && sendAttachments.length === 0) {
      return
    }

    const effectiveMode: DeliveryMode = requestedMode ?? (busy ? deliveryMode : 'send')

    if (bridge) {
      const targetKey = conversationKey
      const targetConversationId = conversationId
      setDrafts(prev => ({ ...prev, [targetKey]: '' }))
      setPendingAttachments(prev => ({ ...prev, [targetKey]: [] }))
      setPendingFolders(prev => ({ ...prev, [targetKey]: [] }))

      const restoreOnFailure = (err: unknown) => {
        if (text) {
          setDrafts(prev => ({
            ...prev,
            [targetKey]: prev[targetKey] ? `${text}\n${prev[targetKey]}` : text,
          }))
        }
        if (sendAttachments.length > 0) {
          setPendingAttachments(prev => ({
            ...prev,
            [targetKey]: dedupeById(sendAttachments, prev[targetKey] ?? []),
          }))
        }
        if (sendFolders.length > 0) {
          setPendingFolders(prev => ({
            ...prev,
            [targetKey]: dedupeById(sendFolders, prev[targetKey] ?? []),
          }))
        }
        notify(err instanceof Error ? err.message : '发送失败，Core 暂不可用')
      }

      if (bridge.realtime) {
        const realtime = bridge.realtime
        void realtime
          .send(targetConversationId, {
            requestId: nextRequestId(),
            text,
            attachments: sendAttachments,
            folders: sendFolders,
            deliveryMode: effectiveMode,
          })
          .then(result => {
            if (result.deliveryMode === 'enqueue') {
              notify('已加入排队，稍后按序发送')
              void realtime
                .listQueue(targetConversationId)
                .then(queue => applyQueueSnapshot(queue))
                .catch(() => undefined)
            } else if (result.deliveryMode === 'steer') {
              notify('已插话到当前回复')
            }
          })
          .catch(restoreOnFailure)
        return
      }

      const legacyAttachments = sendAttachments.map(a => ({
        id: a.id,
        name: a.name,
        kind: a.kind === 'image' ? ('image' as const) : ('file' as const),
      }))
      const payload = { text, attachments: legacyAttachments, folders: sendFolders }
      const call = app ? bridge.chatMiniApp(app.id, payload) : bridge.wish(payload)
      void call.catch(restoreOnFailure)
      return
    }

    const at = new Date().toISOString()
    if (effectiveMode === 'enqueue') {
      const queued: QueuedMessage = {
        id: nextId(),
        text,
        attachments: sendAttachments,
        folders: sendFolders,
        enqueuedAt: at,
      }
      setQueues(prev => {
        const current = prev[conversationId] ?? {
          conversationId,
          revision: '0',
          messages: [],
        }
        return {
          ...prev,
          [conversationId]: {
            conversationId,
            revision: String(Number(current.revision) + 1),
            messages: [...current.messages, queued],
          },
        }
      })
      setDrafts(prev => ({ ...prev, [conversationKey]: '' }))
      setPendingAttachments(prev => ({ ...prev, [conversationKey]: [] }))
      setPendingFolders(prev => ({ ...prev, [conversationKey]: [] }))
      notify('已加入排队（预览模式）')
      return
    }

    if (app && text) {
      setEdits(prev => ({ ...prev, [conversationKey]: [...(prev[conversationKey] ?? []), text] }))
    }
    setMockThreads({
      ...mockThreads,
      [conversationKey]: [
        ...messages,
        {
          kind: 'user',
          text,
          at,
          id: nextId(),
          attachments: sendAttachments.map(a => ({
            id: a.id,
            name: a.name,
            kind: a.kind === 'image' ? 'image' : 'file',
          })),
          attachmentRefs: sendAttachments,
          folders: sendFolders,
        },
        {
          kind: 'assistant',
          phase: 'final',
          at,
          id: nextId(),
          artifacts: [],
          text: app ? '已把这条修改意见记在预览下方。' : '愿望记下了。这是演示版，不会改动你的文件。',
        },
      ],
    })
    setDrafts({ ...drafts, [conversationKey]: '' })
    setPendingAttachments(prev => ({ ...prev, [conversationKey]: [] }))
    setPendingFolders(prev => ({ ...prev, [conversationKey]: [] }))
  }

  async function ensureLatestQueue(
    targetConversationId: ConversationId,
  ): Promise<ConversationQueue | undefined> {
    const existing = queuesRef.current[targetConversationId]
    if (existing) return existing
    const realtime = bridge?.realtime
    if (!realtime) return undefined
    const fetched = await realtime.listQueue(targetConversationId)
    applyQueueSnapshot(fetched)
    return fetched
  }

  async function handleEditQueued(messageId: string, text: string): Promise<boolean> {
    const trimmed = text.trim()
    if (!trimmed) return false
    const targetKey = conversationKey
    const targetConversationId = conversationId
    const realtime = bridge?.realtime
    if (!realtime) {
      let found = false
      setQueues(prev => {
        const current = prev[targetConversationId]
        if (!current) return prev
        if (!current.messages.some(m => m.id === messageId)) return prev
        found = true
        return {
          ...prev,
          [targetConversationId]: {
            ...current,
            revision: String(Number(current.revision) + 1),
            messages: current.messages.map(m => (m.id === messageId ? { ...m, text: trimmed } : m)),
          },
        }
      })
      return found
    }
    try {
      const current = await ensureLatestQueue(targetConversationId)
      if (!current) return false
      const existing = current.messages.find(m => m.id === messageId)
      if (!existing) {
        setDrafts(prev => ({
          ...prev,
          [targetKey]: prev[targetKey] ? `${prev[targetKey]}\n${trimmed}` : trimmed,
        }))
        notify('该排队消息刚已发出，你的修改已放回输入框')
        return true
      }
      const updated = await realtime.updateQueuedMessage(targetConversationId, messageId, {
        expectedRevision: current.revision,
        content: {
          text: trimmed,
          attachments: existing.attachments,
          folders: existing.folders,
        },
      })
      applyQueueSnapshot(updated)
      return true
    } catch (err) {
      const fresh = await realtime.listQueue(targetConversationId).catch(() => undefined)
      if (fresh) {
        applyQueueSnapshot(fresh)
        const latest = queuesRef.current[targetConversationId] ?? fresh
        if (!latest.messages.some(m => m.id === messageId)) {
          setDrafts(prev => ({
            ...prev,
            [targetKey]: prev[targetKey] ? `${prev[targetKey]}\n${trimmed}` : trimmed,
          }))
          notify('该排队消息刚已发出，你的修改已放回输入框')
          return true
        }
      }
      notify(err instanceof Error ? err.message : '保存失败，请直接重试或修改')
      return false
    }
  }

  async function handleReorderQueued(messageIds: readonly string[]): Promise<void> {
    const targetConversationId = conversationId
    const realtime = bridge?.realtime
    if (!realtime) {
      setQueues(prev => {
        const current = prev[targetConversationId]
        if (!current) return prev
        const byId = new Map(current.messages.map(m => [m.id, m]))
        const reordered = messageIds
          .map(msgId => byId.get(msgId))
          .filter((item): item is QueuedMessage => Boolean(item))
        if (reordered.length !== current.messages.length) return prev
        return {
          ...prev,
          [targetConversationId]: {
            ...current,
            revision: String(Number(current.revision) + 1),
            messages: reordered,
          },
        }
      })
      return
    }
    try {
      const current = await ensureLatestQueue(targetConversationId)
      if (!current) return
      const updated = await realtime.reorderQueuedMessages(targetConversationId, {
        expectedRevision: current.revision,
        messageIds,
      })
      applyQueueSnapshot(updated)
    } catch (err) {
      void realtime
        .listQueue(targetConversationId)
        .then(fresh => applyQueueSnapshot(fresh))
        .catch(() => undefined)
      notify(err instanceof Error ? err.message : '排队顺序刚发生变化，已刷新请重试')
    }
  }

  async function handleDeleteQueued(messageId: string): Promise<void> {
    const targetConversationId = conversationId
    const realtime = bridge?.realtime
    if (!realtime) {
      setQueues(prev => {
        const current = prev[targetConversationId]
        if (!current) return prev
        return {
          ...prev,
          [targetConversationId]: {
            ...current,
            revision: String(Number(current.revision) + 1),
            messages: current.messages.filter(m => m.id !== messageId),
          },
        }
      })
      return
    }
    try {
      const current = await ensureLatestQueue(targetConversationId)
      if (!current) return
      const updated = await realtime.deleteQueuedMessage(targetConversationId, messageId, {
        expectedRevision: current.revision,
      })
      applyQueueSnapshot(updated)
    } catch (err) {
      void realtime
        .listQueue(targetConversationId)
        .then(fresh => applyQueueSnapshot(fresh))
        .catch(() => undefined)
      notify(err instanceof Error ? err.message : '排队列表刚发生变化，已刷新请重试')
    }
  }

  function handleStopCurrent() {
    if (bridge?.realtime) {
      void bridge.realtime
        .stopCurrent(conversationId)
        .then(() => notify('已停止当前回复'))
        .catch(err => notify(err instanceof Error ? err.message : '停止当前回复失败'))
      return
    }
    if (!isElectron) {
      notify('已停止当前回复（预览模式）')
    }
  }

  function handleStopTask(taskId: string) {
    if (bridge?.realtime) {
      void bridge.realtime
        .stopTask(taskId)
        .then(() => notify('已停止该后台任务'))
        .catch(err => notify(err instanceof Error ? err.message : '停止后台任务失败'))
      return
    }
    if (!isElectron) {
      notify('已停止该后台任务（预览模式）')
    }
  }

  function handleStopAll() {
    const stopAction = bridge?.realtime?.stopAll ?? bridge?.stopAll
    if (stopAction) {
      void stopAction()
        .then(() => notify('已停止全部运行中的回复和后台任务'))
        .catch(err => notify(err instanceof Error ? err.message : '全部停止失败'))
      return
    }
    notify('已全部停止（预览模式）')
  }

  function handlePickAttachments() {
    const realtime = bridge?.realtime
    if (!realtime) return
    const targetKey = conversationKey
    void realtime
      .pickAttachments()
      .then(picked => {
        if (picked.length === 0) return
        setPendingAttachments(prev => ({
          ...prev,
          [targetKey]: dedupeById(prev[targetKey] ?? [], picked),
        }))
        notify(`已添加附件：${picked.map(item => item.name).join('、')}`)
      })
      .catch(err => notify(err instanceof Error ? err.message : '选择附件失败'))
  }

  function handleRemoveAttachment(attachmentId: string) {
    const targetKey = conversationKey
    setPendingAttachments(prev => ({
      ...prev,
      [targetKey]: (prev[targetKey] ?? []).filter(item => item.id !== attachmentId),
    }))
  }

  function handleRemoveFolder(folderId: string) {
    const targetKey = conversationKey
    setPendingFolders(prev => ({
      ...prev,
      [targetKey]: (prev[targetKey] ?? []).filter(item => item.id !== folderId),
    }))
  }

  function togglePlugin(pluginId: string) {
    if (!app) return
    const nextList = activePlugins.map(x =>
      x.id === pluginId ? { ...x, selected: !x.selected } : x,
    )
    if (bridge) {
      const targetAppId = app.id
      void bridge
        .updateMiniAppPlugins(
          targetAppId,
          nextList.filter(p => p.selected).map(p => p.id),
        )
        .then(() => {
          setLiveShell(prev => {
            const detail = ensureDetail(prev, targetAppId)
            return {
              ...prev,
              details: { ...prev.details, [targetAppId]: { ...detail, plugins: nextList } },
            }
          })
        })
        .catch(err => notify(err instanceof Error ? err.message : '更新插件选择失败'))
    } else {
      setMockPlugins({ ...mockPlugins, [conversationKey]: nextList })
    }
  }

  // Query whether currently pending permission cards (main chat + Swarm Decision Inbox) support "allowAlways".
  const pendingPermissionCardIdsKey = pending
    .filter(c => c.kind === 'permission')
    .map(c => c.id)
    .join(',')
  useEffect(() => {
    const cliSecurity = bridge?.cliSecurity
    if (!cliSecurity || !pendingPermissionCardIdsKey) return
    const ids = pendingPermissionCardIdsKey.split(',').filter(Boolean)
    let cancelled = false
    for (const targetCardId of ids) {
      if (allowAlwaysByCardId[targetCardId] !== undefined) continue
      void cliSecurity
        .getPermissionOptions(targetCardId)
        .then(opts => {
          if (cancelled) return
          setAllowAlwaysByCardId(prev =>
            prev[targetCardId] === opts.allowAlwaysSupported
              ? prev
              : { ...prev, [targetCardId]: opts.allowAlwaysSupported },
          )
        })
        .catch(() => {
          if (cancelled) return
          setAllowAlwaysByCardId(prev =>
            prev[targetCardId] === false ? prev : { ...prev, [targetCardId]: false },
          )
        })
    }
    return () => {
      cancelled = true
    }
  }, [pendingPermissionCardIdsKey])

  function handleResolveSpecificCard(
    targetCard: InlineCard,
    result: string,
    name?: string,
    payload?: RequestResolution,
  ) {
    if (bridge) {
      if (!payload || submittingCardId === targetCard.id) return
      const targetCardId = targetCard.id
      setSubmittingCardId(targetCardId)
      const action =
        payload.kind === 'permission'
          ? bridge.cliSecurity
            ? bridge.cliSecurity.replyPermission(
                targetCardId,
                payload.decision ?? (payload.reply === 'deny' ? 'deny' : 'allowOnce'),
              )
            : bridge.replyPermission(targetCardId, { reply: payload.reply })
          : bridge.answerQuestions(targetCardId, { answers: payload.answers })
      void action
        .then(() => {
          if (targetCardId === 'signature' && name) setSignature(name)
          setAnswers(prev => ({ ...prev, [targetCardId]: result }))
          if (targetCard.swarmId) {
            void refreshSwarmDetail(targetCard.swarmId)
          }
          notify(result)
        })
        .catch(err => {
          if (payload.kind === 'permission' && payload.decision === 'allowAlways') {
            setAllowAlwaysByCardId(prev => ({ ...prev, [targetCardId]: false }))
          }
          notify(err instanceof Error ? err.message : '提交回复失败')
        })
        .finally(() => {
          setSubmittingCardId(prev => (prev === targetCardId ? undefined : prev))
        })
      return
    }

    if (targetCard.id === 'signature' && name) setSignature(name)
    setAnswers(prev => ({ ...prev, [targetCard.id]: result }))
    notify(result)
  }

  function handleResolveCard(result: string, name?: string, payload?: RequestResolution) {
    if (!card) return
    handleResolveSpecificCard(card, result, name, payload)
  }

  async function handleChooseAndGrantFolder(): Promise<void> {
    if (!bridge) return
    try {
      const folder = await bridge.chooseFolder()
      if (!folder) return
      if (bridge.cliSecurity) {
        const grants = await bridge.cliSecurity.grantFolder(folder, 'read')
        setLiveShell(prev => {
          const updatedSettings = {
            ...prev.settings,
            files: { ...prev.settings.files, folders: grants },
          }
          shellRef.current = { ...prev, settings: updatedSettings }
          return { ...prev, settings: updatedSettings }
        })
      } else {
        const updated = await bridge.updateSettings({
          kind: 'grant-folder',
          folder,
          access: 'read',
        })
        shellRef.current = { ...shellRef.current, settings: updated }
        setLiveShell(prev => ({ ...prev, settings: updated }))
      }
      notify(`已授权文件夹：@${folder.name}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : '授权文件夹失败')
    }
  }

  async function handleUpdateAuthorizedFolderAccess(
    folder: FolderRef,
    access: 'read' | 'read-write',
  ): Promise<boolean> {
    if (!bridge) return false
    try {
      if (bridge.cliSecurity) {
        const grants = await bridge.cliSecurity.grantFolder(folder, access)
        setLiveShell(prev => {
          const updatedSettings = {
            ...prev.settings,
            files: { ...prev.settings.files, folders: grants },
          }
          shellRef.current = { ...prev, settings: updatedSettings }
          return { ...prev, settings: updatedSettings }
        })
      } else {
        const updated = await bridge.updateSettings({
          kind: 'grant-folder',
          folder,
          access,
        })
        shellRef.current = { ...shellRef.current, settings: updated }
        setLiveShell(prev => ({ ...prev, settings: updated }))
      }
      notify(
        access === 'read-write'
          ? `已将 @${folder.name} 升级为读写授权`
          : `已将 @${folder.name} 改为只读授权`,
      )
      return true
    } catch (err) {
      notify(err instanceof Error ? err.message : '更新文件夹授权级别失败')
      return false
    }
  }

  async function handleRevokeAuthorizedFolder(folderId: string): Promise<void> {
    if (!bridge) return
    try {
      if (bridge.cliSecurity) {
        const grants = await bridge.cliSecurity.revokeFolder(folderId)
        setLiveShell(prev => {
          const updatedSettings = {
            ...prev.settings,
            files: { ...prev.settings.files, folders: grants },
          }
          shellRef.current = { ...prev, settings: updatedSettings }
          return { ...prev, settings: updatedSettings }
        })
      } else {
        const updated = await bridge.updateSettings({ kind: 'revoke-folder', folderId })
        shellRef.current = { ...shellRef.current, settings: updated }
        setLiveShell(prev => ({ ...prev, settings: updated }))
      }
      setPendingFolders(prev => {
        let changed = false
        const next: Record<string, readonly FolderRef[]> = {}
        for (const [key, list] of Object.entries(prev)) {
          const filtered = list.filter(f => f.id !== folderId)
          if (filtered.length !== list.length) changed = true
          next[key] = filtered
        }
        return changed ? next : prev
      })
      notify('已撤销文件夹授权')
    } catch (err) {
      notify(err instanceof Error ? err.message : '撤销文件夹授权失败')
    }
  }

  async function handleSettingsChange(change: SettingsChange): Promise<boolean> {
    if (!bridge) return false
    try {
      const updated = await bridge.updateSettings(change)
      setLiveShell(prev => ({ ...prev, settings: updated }))
      if (change.kind === 'revoke-folder') {
        setPendingFolders(prev => {
          let changed = false
          const next: Record<string, readonly FolderRef[]> = {}
          for (const [key, list] of Object.entries(prev)) {
            const filtered = list.filter(f => f.id !== change.folderId)
            if (filtered.length !== list.length) changed = true
            next[key] = filtered
          }
          return changed ? next : prev
        })
      }
      if (change.kind === 'set-key') notify('密钥已保存')
      else if (change.kind === 'remove-key') notify('密钥已移除')
      return true
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存设置失败')
      return false
    }
  }

  function handleDropFiles(files: readonly File[]) {
    if ((shellHost || bridge?.realtime) && files.length > 0) {
      const targetKey = conversationKey
      const foldersPromise: Promise<{ items: readonly FolderRef[]; error?: string }> = shellHost
        ? shellHost
            .resolveDroppedFiles(files)
            .then(items => ({ items }))
            .catch(err => ({
              items: [] as readonly FolderRef[],
              error: err instanceof Error ? err.message : '解析文件夹失败',
            }))
        : Promise.resolve({ items: [] as readonly FolderRef[] })

      const attachmentsPromise: Promise<{ items: readonly AttachmentRef[]; error?: string }> =
        bridge?.realtime
          ? bridge.realtime
              .takeDroppedAttachments()
              .then(items => ({ items }))
              .catch(err => ({
                items: [] as readonly AttachmentRef[],
                error: err instanceof Error ? err.message : '添加附件失败',
              }))
          : Promise.resolve({ items: [] as readonly AttachmentRef[] })

      void Promise.all([foldersPromise, attachmentsPromise]).then(
        async ([folderOutcome, attachmentOutcome]) => {
          const authorizedFolders: FolderRef[] = []
          const folderErrors: string[] = []
          if (folderOutcome.error) folderErrors.push(folderOutcome.error)

          if (folderOutcome.items.length > 0) {
            if (bridge) {
              const knownGrantedIds = new Set(
                shellRef.current.settings.files.folders.map(entry => entry.folder.id),
              )
              for (const folder of folderOutcome.items) {
                if (knownGrantedIds.has(folder.id)) {
                  authorizedFolders.push(folder)
                  continue
                }
                try {
                  const updated = await bridge.updateSettings({
                    kind: 'grant-folder',
                    folder,
                    access: 'read',
                  })
                  shellRef.current = { ...shellRef.current, settings: updated }
                  setLiveShell(prev => ({ ...prev, settings: updated }))
                  knownGrantedIds.add(folder.id)
                  authorizedFolders.push(folder)
                } catch (err) {
                  folderErrors.push(
                    `文件夹「${folder.name}」授权失败：${err instanceof Error ? err.message : '请稍后重试'}`,
                  )
                }
              }
            } else {
              authorizedFolders.push(...folderOutcome.items)
            }
          }

          if (authorizedFolders.length > 0) {
            setPendingFolders(prev => ({
              ...prev,
              [targetKey]: dedupeById(prev[targetKey] ?? [], authorizedFolders),
            }))
          }
          const droppedAttachments = attachmentOutcome.items
          if (droppedAttachments.length > 0) {
            setPendingAttachments(prev => ({
              ...prev,
              [targetKey]: dedupeById(prev[targetKey] ?? [], droppedAttachments),
            }))
          }

          const successParts: string[] = []
          if (droppedAttachments.length > 0) {
            successParts.push(`附件 ${droppedAttachments.map(item => item.name).join('、')}`)
          }
          if (authorizedFolders.length > 0) {
            successParts.push(`已授权文件夹 ${authorizedFolders.map(item => item.name).join('、')}`)
          }

          const errorParts: string[] = []
          if (attachmentOutcome.error) errorParts.push(`附件：${attachmentOutcome.error}`)
          if (folderErrors.length > 0) errorParts.push(folderErrors.join('；'))

          if (successParts.length > 0 && errorParts.length > 0) {
            notify(`已添加${successParts.join('，')}；部分失败（${errorParts.join('；')}）`)
          } else if (successParts.length > 0) {
            notify(`已添加${successParts.join('，')}`)
          } else if (errorParts.length > 0) {
            notify(errorParts.join('；'))
          } else {
            notify('未识别到可附加的文件或文件夹')
          }
        },
      )
      return
    }
    const names = files.map(f => f.webkitRelativePath || f.name).filter(Boolean)
    if (names.length) {
      setDrafts(prev => ({
        ...prev,
        [conversationKey]: [prev[conversationKey] ?? '', ...names].filter(Boolean).join(' '),
      }))
    }
  }

  return (
    <main
      data-theme={activeTheme}
      className={`${
        app || isSwarmMemberOpen
          ? 'desk'
          : panel === 'swarm'
            ? 'desk swarm-desk'
            : panel || chatDrawer
              ? 'expanded'
              : ''
      } ${preview ? 'peek' : ''}`}
    >
      {isSwarmMemberOpen && selectedSwarmMember && inspectedMember ? (
        <SwarmMemberView
          swarm={
            inspectedSwarmDetail ?? {
              ...(inspectedSwarmSummary ?? {
                id: selectedSwarmMember.swarmId,
                title: '协作室',
                goal: '',
                coordinatorMemberId: '',
                coordinatorMode: 'fork',
                rootWorkspacePath: '',
                status: 'active',
                memberCounts: { total: 1, working: 0, waiting: 1, stopped: 0, killed: 0 },
                pendingApprovals: 0,
                lastSeq: 0,
                members: [inspectedMember],
                createdAt: inspectedMember.createdAt,
                updatedAt: inspectedMember.updatedAt,
              }),
              workspaces: [],
              messages: [],
              pendingDeliveryCount: 0,
            }
          }
          member={inspectedMember}
          workspace={inspectedWorkspace}
          memberPendingCards={swarmPendingCards.filter(
            c =>
              c.swarmId === selectedSwarmMember.swarmId &&
              c.memberId === selectedSwarmMember.memberId,
          )}
          allowAlwaysByCardId={allowAlwaysByCardId}
          submittingCardId={submittingCardId}
          modelOptions={swarmModelOptions}
          refreshToken={memberStreamRefreshToken}
          peekInspector={preview}
          onTogglePeek={toggle}
          loadMessages={handleLoadMemberMessages}
          onBack={() => openSwarmOverview(selectedSwarmMember.swarmId)}
          onChatMember={handleChatSwarmMember}
          onSwitchModel={handleSwitchSwarmMemberModel}
          onStopMember={handleStopSwarmMember}
          onKillMember={handleKillSwarmMember}
          onCleanupWorkspace={handleCleanupSwarmWorkspace}
          onResolveCard={handleResolveSpecificCard}
        />
      ) : (
        <>
          <section className="chat">
            <header>
              {app ? (
                <>
                  <button className="back" onClick={() => enter()}>
                    <ArrowLeft /> Bunny
                  </button>
                  <strong className="truncate">{app.name}</strong>
                  <details key={conversationKey} className="plugins">
                    <summary>
                      <Blocks /> 插件
                    </summary>
                    <div className="popover">
                      <strong>临时插件</strong>
                      <p>换段生效，点击「翻篇」开始新段。</p>
                      {activePlugins.map(p => (
                        <label key={p.id}>
                          <input
                            type="checkbox"
                            checked={p.selected}
                            disabled={p.own}
                            onChange={() => togglePlugin(p.id)}
                          />
                          {p.name}
                          <small>{p.active ? '使用中' : '未启用'}</small>
                        </label>
                      ))}
                    </div>
                  </details>
                  <button className="mobile" onClick={() => toggle(true)}>
                    预览
                  </button>
                </>
              ) : (
                <>
                  <span className="avatar">
                    <Rabbit size={23} />
                  </span>
                  <strong className="brand">Bunny</strong>
                  <span className="pill">{status.label}</span>
                  <nav className="ml-auto flex">
                    <button
                      title="协作室 (Swarm)"
                      aria-pressed={panel === 'swarm'}
                      className="swarm-nav-btn"
                      onClick={() => {
                        if (panel === 'swarm') {
                          show(undefined)
                        } else {
                          openSwarmOverview(activeSwarmId ?? swarms[0]?.id)
                        }
                      }}
                    >
                      <Users />
                      {swarmHeaderBadge > 0 && (
                        <span className="swarm-nav-dot" aria-label={`${swarmHeaderBadge} 项协作动态`}>
                          {swarmHeaderBadge}
                        </span>
                      )}
                    </button>
                    <button
                      title={boardOpen ? '收起看板' : '展开看板'}
                      aria-pressed={boardOpen && panel !== 'swarm'}
                      onClick={() => show(boardOpen ? undefined : 'tasks')}
                    >
                      <PanelRight />
                    </button>
                    <button
                      title="小程序"
                      aria-pressed={panel === 'miniapps'}
                      onClick={() => show('miniapps')}
                    >
                      <LayoutGrid />
                    </button>
                    <button
                      title="设置"
                      aria-pressed={panel === 'settings'}
                      onClick={() => show('settings')}
                    >
                      <Settings2 />
                    </button>
                  </nav>
                </>
              )}
            </header>
            {app && notice && (
              <button
                className="notice"
                onClick={() => {
                  if (bridge) {
                    const targetNoticeId = notice.id
                    void bridge
                      .markNoticeRead(targetNoticeId)
                      .then(() => {
                        markHandled(previous => [...previous, targetNoticeId])
                      })
                      .catch(() => undefined)
                  } else {
                    markHandled(previous => [...previous, notice.id])
                  }
                  enter()
                }}
              >
                <Rabbit /> {notice.text}
                <span className="ml-auto">返回 Bunny</span>
              </button>
            )}
            {!app && (
              <SwarmStrip
                swarms={swarms}
                pendingCards={swarmPendingCards}
                allowAlwaysByCardId={allowAlwaysByCardId}
                submittingCardId={submittingCardId}
                latestSnippetBySwarmId={latestSwarmSnippet}
                dismissedFinishedIds={dismissedFinishedSwarmIds}
                onOpenOverview={openSwarmOverview}
                onInspectMember={openSwarmMember}
                onInterject={handlePostSwarmMessage}
                onResolveCard={handleResolveSpecificCard}
                onDismissFinished={id =>
                  setDismissedFinishedSwarmIds(prev => (prev.includes(id) ? prev : [...prev, id]))
                }
              />
            )}
            <div className="feed" key={`feed-${conversationKey}`} ref={feed}>
              <Feed
                detail={!!app}
                messages={messages}
                enter={enter}
                answers={answers}
                board={activeShell.board}
                cards={activeShell.cards}
              />
              {card && (
                <Request
                  key={card.id}
                  card={card}
                  resolve={handleResolveCard}
                  allowAlwaysSupported={
                    card.kind === 'permission' ? Boolean(allowAlwaysByCardId[card.id]) : false
                  }
                  submitting={submittingCardId === card.id}
                />
              )}
            </div>
            {activeBtw && activeBtw.conversationId === conversationId && (
              <BtwCard
                question={activeBtw.question}
                result={activeBtw.result}
                onClose={() => {
                  btwSeqRef.current += 1
                  setActiveBtw(null)
                }}
              />
            )}
            <Composer
              key={`composer-${conversationKey}`}
              value={draft}
              change={value => setDrafts(prev => ({ ...prev, [conversationKey]: value }))}
              send={send}
              flip={flip}
              detail={!!app}
              onDropFiles={isElectron ? handleDropFiles : undefined}
              allowAttachmentOnlySend={!isElectron || hasRealtime}
              busy={busy}
              deliveryMode={deliveryMode}
              onDeliveryModeChange={(mode: 'steer' | 'enqueue') =>
                setDeliveryModes(prev => ({ ...prev, [conversationKey]: mode }))
              }
              queue={queueMessages}
              onEditQueued={handleEditQueued}
              onReorderQueued={handleReorderQueued}
              onDeleteQueued={handleDeleteQueued}
              attachments={attachments}
              folders={folders}
              onPickAttachments={isElectron && hasRealtime ? handlePickAttachments : undefined}
              onRemoveAttachment={handleRemoveAttachment}
              onRemoveFolder={handleRemoveFolder}
              runningTasks={runningTasks}
              onStopCurrent={!isElectron || hasRealtime ? handleStopCurrent : undefined}
              onStopTask={!isElectron || hasRealtime ? handleStopTask : undefined}
              onStopAll={handleStopAll}
              onCompact={!isElectron || hasRealtime ? handleCompact : undefined}
              activeSegmentId={activeSegmentId}
              turnOverConfirmation={pendingTurnOver}
              onPrepareTurnOver={!isElectron || hasRealtime ? handlePrepareTurnOver : undefined}
              onConfirmTurnOver={!isElectron || hasRealtime ? handleConfirmTurnOver : undefined}
              onCancelTurnOver={() => clearTurnOverConfirmation(conversationKey)}
              turnOverError={turnOverError}
              onDismissTurnOverError={() =>
                setTurnOverErrors(prev => {
                  if (!prev[conversationKey]) return prev
                  const next = { ...prev }
                  delete next[conversationKey]
                  return next
                })
              }
              slashCommands={slashCommands}
              slashCommandsLoading={slashCommandsLoading}
              slashCommandsReady={slashCommandsStatus === 'ready'}
              onSlashMenuOpen={loadSlashCommands}
              onExecuteSlashCommand={handleExecuteSlashCommand}
              onUnmatchedSlashCommand={handleUnmatchedSlashCommand}
            />
          </section>
          {chatDrawer ? (
            <CliChatDrawer
              tab={chatDrawer}
              onTabChange={setChatDrawer}
              onClose={() => openChatDrawer(null)}
              conversationId={conversationId}
              cliChat={bridge?.cliChat}
              cliBridges={bridge?.cliBridges}
              onNotify={notify}
              onAskBtw={handleAskBtw}
              onConversationMutated={refreshSnapshotFromCore}
            />
          ) : app ? (
            <Paper
              app={app}
              edits={appEdits}
              signature={signature}
              back={() => toggle(false)}
              board={activeShell.board}
            />
          ) : (
            <>
              {panel && panel !== 'settings' && (
                <Board
                  tab={panel}
                  show={show}
                  enter={enter}
                  history={history}
                  decision={answers.replace}
                  board={activeShell.board}
                  onSearch={isElectron ? q => void refreshHistory(q) : undefined}
                  onOpenCliPanel={openChatDrawer}
                  swarmBadgeCount={swarmHeaderBadge}
                  swarmSlot={
                    <SwarmPanel
                      swarms={swarms}
                      activeSwarmId={effectiveActiveSwarmId}
                      activeDetail={
                        effectiveActiveSwarmId ? swarmDetails[effectiveActiveSwarmId] : undefined
                      }
                      detailLoading={swarmDetailLoading}
                      pendingCards={swarmPendingCards}
                      allowAlwaysByCardId={allowAlwaysByCardId}
                      submittingCardId={submittingCardId}
                      modelOptions={swarmModelOptions}
                      sourceConversationId={conversationId}
                      startFormOpen={swarmStartFormOpen}
                      onToggleStartForm={setSwarmStartFormOpen}
                      onSelectSwarm={id => {
                        setActiveSwarmId(id)
                        void refreshSwarmDetail(id)
                      }}
                      onRefreshSwarm={id => void refreshSwarmDetail(id)}
                      onStartSwarm={handleStartSwarm}
                      onPostMessage={handlePostSwarmMessage}
                      onAddMembers={handleAddSwarmMembers}
                      onFinishSwarm={handleFinishSwarm}
                      onSelectMember={openSwarmMember}
                      onResolveCard={handleResolveSpecificCard}
                    />
                  }
                />
              )}
            </>
          )}
        </>
      )}
      <Settings
        visible={panel === 'settings'}
        close={() => show(undefined)}
        theme={activeTheme}
        setTheme={setTheme}
        settings={activeShell.settings}
        onChange={isElectron ? handleSettingsChange : undefined}
        live={isElectron}
        cliAccount={bridge?.cliAccount}
        cliSecurity={bridge?.cliSecurity}
        cliChat={bridge?.cliChat}
        cliExtensions={bridge?.cliExtensions}
        cliBridges={bridge?.cliBridges}
        extensionsTab={extensionsTab}
        extensionsFocusSeq={extensionsFocusSeq}
        activeConversationId={conversationId}
        onChooseAndGrantFolder={isElectron ? handleChooseAndGrantFolder : undefined}
        onUpdateFolderAccess={isElectron ? handleUpdateAuthorizedFolderAccess : undefined}
        onRevokeFolder={isElectron ? handleRevokeAuthorizedFolder : undefined}
        onNotify={notify}
        onAccountUpdated={refreshSettingsFromCore}
        onExtensionsUpdated={handleExtensionsUpdated}
        onSkillsChanged={loadSlashCommands}
        onOpenMiniApp={pluginId => {
          const matched = activeShell.board.miniapps.find(a => a.id === pluginId)
          if (matched) {
            enter(matched)
            return
          }
          if (bridge) {
            void bridge
              .listMiniApps()
              .then(list => {
                setLiveShell(prev => ({ ...prev, board: { ...prev.board, miniapps: list } }))
                const fresh = list.find(a => a.id === pluginId)
                if (fresh) enter(fresh)
                else notify('该插件对应的小程序尚未就绪，请稍后刷新重试')
              })
              .catch(() => notify('打开小程序失败，请稍后重试'))
          }
        }}
      />
      {toast && <output role="status">{toast}</output>}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
