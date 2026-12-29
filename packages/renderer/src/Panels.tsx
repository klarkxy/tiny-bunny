import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  ArrowLeft,
  BarChart3,
  Calendar,
  ChevronRight,
  FileDiff,
  FileText,
  FolderPlus,
  History,
  Images,
  MessageSquarePlus,
  Paintbrush,
  RefreshCw,
  Sheet,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react'
import type {
  Board as BoardData,
  BoardTab,
  ChatMessage,
  CliAccountBridge,
  CliBridgesBridge,
  CliDiffFile,
  CliExtensionsBridge,
  CliSecurityBridge,
  CliSessionDiff,
  FolderGrant,
  FolderRef,
  HistoryEntry,
  HistoryEntryContext,
  HistoryLocationRef,
  HistorySearchOptions,
  HistorySearchPage,
  HistorySearchScope,
  InlineCard,
  LibraryItem,
  MiniApp,
  ModelRef,
  Settings as SettingsData,
  SettingsChange,
  Task,
} from '@tiny-bunny/shared-contract'
import { CliAccountPanel } from './CliAccountPanel'
import type { CliChatDrawerTab } from './CliChatPanels'
import { CliExtensionsPanel } from './CliExtensionsPanel'
import { CliSecurityPanel } from './CliSecurityPanel'

const HISTORY_SEARCH_DEBOUNCE_MS = 150
const BOARD_TABS: Record<BoardTab, string> = {
  tasks: '任务',
  library: '抽屉',
  miniapps: '小程序',
}

const TASK_STATE_LABELS: Record<Task['state'], string> = {
  queued: '排队中',
  running: '进行中',
  waiting: '等你决定',
  completed: '已完成',
  failed: '未完成',
  stopped: '已停止',
}

const MINIAPP_STATE_LABELS: Record<MiniApp['state'], string> = {
  stopped: '未运行',
  starting: '启动中…',
  running: '运行中',
  stopping: '正在停止…',
  failed: '启动失败',
}

const DIFF_KIND_LABELS: Record<CliDiffFile['kind'], string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
  unknown: '变更',
}

const MINIAPP_ICONS = [FileText, Sheet, Paintbrush, Calendar, Images]

const MODEL_ROLES = {
  bunny: 'Bunny · 对话',
  planner: 'Planner · 规划',
  worker: 'Worker · 执行',
  detail: '小程序 · 细节',
} as const

function encodeModelRef(ref: ModelRef): string {
  return `${encodeURIComponent(ref.providerId)}:${encodeURIComponent(ref.modelId)}`
}

function decodeModelRef(raw: string): ModelRef | undefined {
  const sep = raw.indexOf(':')
  if (sep <= 0) return undefined
  try {
    const providerId = decodeURIComponent(raw.slice(0, sep))
    const modelId = decodeURIComponent(raw.slice(sep + 1))
    if (!providerId || !modelId) return undefined
    return { providerId, modelId }
  } catch {
    return undefined
  }
}

function isTaskActive(state: Task['state']): boolean {
  return state === 'queued' || state === 'running' || state === 'waiting'
}

const VISIBLE_SESSION_HANDLE_RE = /^session:[a-f0-9]{16}$/u

function resolveDiffConversationId(task: Task): {
  readonly conversationId: string
  readonly taskScoped: boolean
} {
  const sid = task.sessionId?.trim() ?? ''
  if (sid === 'bunny' || VISIBLE_SESSION_HANDLE_RE.test(sid)) {
    return { conversationId: sid, taskScoped: sid !== 'bunny' }
  }
  return { conversationId: 'bunny', taskScoped: false }
}

export type HistoryLocateResult =
  | { readonly status: 'ok'; readonly context: HistoryEntryContext }
  | { readonly status: 'not-found' }
  | { readonly status: 'error'; readonly message: string }

export type HistoryJumpOutcome =
  | { readonly mode: 'jumped-active' }
  | { readonly mode: 'archived-segment'; readonly appUnavailable?: boolean }

export interface BoardProps {
  readonly tab: BoardTab
  readonly show: (tab?: BoardTab) => void
  readonly enter: (app?: MiniApp) => void
  readonly history: readonly { readonly who: string; readonly text: string }[]
  readonly historyPage?: HistorySearchPage
  readonly historyLoadingMore?: boolean
  readonly historyQueryPending?: boolean
  readonly historyError?: string | null
  readonly activeProjectId?: string
  readonly projectLabelsById?: ReadonlyMap<string, string>
  readonly board: BoardData
  readonly pendingCards: readonly InlineCard[]
  readonly selectedTaskId: string | null
  readonly onSelectTask: (taskId: string | null) => void
  readonly onSearch?: (query: string) => void
  readonly onQueryHistory?: (query: string, options?: HistorySearchOptions) => void
  readonly onLoadMoreHistory?: () => void
  readonly onLocateHistory?: (entryId: string) => Promise<HistoryLocateResult>
  readonly onJumpToHistory?: (
    location: HistoryLocationRef,
    context: HistoryEntryContext,
  ) => HistoryJumpOutcome
  readonly onOpenCliPanel?: (drawer: CliChatDrawerTab) => void
  readonly onReadTaskMessages?: (sessionId: string) => Promise<readonly ChatMessage[]>
  readonly cliBridges?: CliBridgesBridge
  readonly onStopTask?: (taskId: string) => void
  readonly onFocusPendingCard?: () => void
  readonly onTellBunny?: (text: string) => void
}

export const Board = memo(function Board({
  tab,
  show,
  enter,
  history,
  historyPage,
  historyLoadingMore = false,
  historyQueryPending = false,
  historyError = null,
  activeProjectId,
  projectLabelsById,
  board,
  pendingCards,
  selectedTaskId,
  onSelectTask,
  onSearch,
  onQueryHistory,
  onLoadMoreHistory,
  onLocateHistory,
  onJumpToHistory,
  onOpenCliPanel,
  onReadTaskMessages,
  cliBridges,
  onStopTask,
  onFocusPendingCard,
  onTellBunny,
}: BoardProps) {
  const [query, setQuery] = useState('')
  const [historyScope, setHistoryScope] = useState<HistorySearchScope>('all')
  const [historyArtifactsOnly, setHistoryArtifactsOnly] = useState(false)
  const [historyProjectMode, setHistoryProjectMode] = useState<'current' | 'all'>('current')
  const [locateState, setLocateState] = useState<
    | { readonly status: 'idle' }
    | { readonly status: 'loading'; readonly entryId: string }
    | { readonly status: 'ok'; readonly entryId: string; readonly context: HistoryEntryContext }
    | { readonly status: 'not-found'; readonly entryId: string }
    | { readonly status: 'error'; readonly entryId: string; readonly message: string }
  >({ status: 'idle' })
  const [archivedSegmentView, setArchivedSegmentView] = useState<{
    readonly context: HistoryEntryContext
    readonly appUnavailable: boolean
  } | null>(null)
  const [highlightedLibraryId, setHighlightedLibraryId] = useState<string | null>(null)
  const locateSeqRef = useRef(0)
  const miniappsById = useMemo(() => {
    const map = new Map<string, MiniApp>()
    for (const app of board.miniapps) {
      if (!map.has(app.id)) map.set(app.id, app)
    }
    return map
  }, [board.miniapps])
  const libraryById = useMemo(() => {
    const map = new Map<string, LibraryItem>()
    for (const item of board.library) {
      if (!map.has(item.id)) map.set(item.id, item)
    }
    return map
  }, [board.library])
  const onSearchRef = useRef(onSearch)
  onSearchRef.current = onSearch
  const onQueryHistoryRef = useRef(onQueryHistory)
  onQueryHistoryRef.current = onQueryHistory
  const activeProjectIdRef = useRef(activeProjectId)
  activeProjectIdRef.current = activeProjectId
  const latestHistoryFiltersRef = useRef({
    query,
    scope: historyScope,
    artifactsOnly: historyArtifactsOnly,
    projectMode: historyProjectMode,
  })
  latestHistoryFiltersRef.current = {
    query,
    scope: historyScope,
    artifactsOnly: historyArtifactsOnly,
    projectMode: historyProjectMode,
  }
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastDispatchedQueryRef = useRef('')
  const lastDispatchedFilterDirtyRef = useRef(false)

  const resolveProjectLabel = (projectId: string | undefined): string | undefined => {
    if (!projectId) return undefined
    return projectLabelsById?.get(projectId) ?? projectId
  }

  const buildHistoryOptions = (
    scope: HistorySearchScope,
    artifactsOnly: boolean,
    projectMode: 'current' | 'all',
    projectIdOverride?: string,
  ): HistorySearchOptions | undefined => {
    const effectiveProjectId =
      projectMode === 'current' ? (projectIdOverride ?? activeProjectIdRef.current) : undefined
    if (scope === 'all' && !artifactsOnly && !effectiveProjectId) return undefined
    return {
      ...(scope !== 'all' ? { scope } : {}),
      ...(artifactsOnly ? { hasArtifacts: true } : {}),
      ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
    }
  }

  const dispatchHistorySearch = (
    nextQuery: string,
    scope: HistorySearchScope,
    artifactsOnly: boolean,
    projectMode: 'current' | 'all' = historyProjectMode,
  ) => {
    lastDispatchedQueryRef.current = nextQuery
    lastDispatchedFilterDirtyRef.current =
      scope !== 'all' || artifactsOnly || projectMode !== 'current'
    const opts = buildHistoryOptions(scope, artifactsOnly, projectMode)
    if (onQueryHistoryRef.current) {
      onQueryHistoryRef.current(nextQuery, opts)
    } else {
      onSearchRef.current?.(nextQuery)
    }
  }

  const prevActiveProjectIdRef = useRef<string | undefined>(activeProjectId)
  useEffect(() => {
    if (prevActiveProjectIdRef.current === activeProjectId) return
    prevActiveProjectIdRef.current = activeProjectId
    const latest = latestHistoryFiltersRef.current
    if (latest.projectMode === 'current' && onQueryHistoryRef.current) {
      dispatchHistorySearch(
        latest.query,
        latest.scope,
        latest.artifactsOnly,
        'current',
      )
    }
  }, [activeProjectId])

  useEffect(() => {
    return () => {
      const hadPending = searchTimerRef.current !== undefined
      if (hadPending) {
        clearTimeout(searchTimerRef.current)
        searchTimerRef.current = undefined
      }
      if (
        lastDispatchedQueryRef.current !== '' ||
        lastDispatchedFilterDirtyRef.current ||
        hadPending
      ) {
        lastDispatchedQueryRef.current = ''
        lastDispatchedFilterDirtyRef.current = false
        const defaultOpts = activeProjectIdRef.current
          ? { projectId: activeProjectIdRef.current }
          : undefined
        if (onQueryHistoryRef.current) {
          onQueryHistoryRef.current('', defaultOpts)
        } else {
          onSearchRef.current?.('')
        }
      }
    }
  }, [])

  const handleSearchChange = (value: string) => {
    setQuery(value)
    locateSeqRef.current += 1
    setLocateState({ status: 'idle' })
    setArchivedSegmentView(null)
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current)
      searchTimerRef.current = undefined
    }
    if (!onQueryHistoryRef.current && !onSearchRef.current) return
    searchTimerRef.current = setTimeout(() => {
      searchTimerRef.current = undefined
      dispatchHistorySearch(value, historyScope, historyArtifactsOnly, historyProjectMode)
    }, HISTORY_SEARCH_DEBOUNCE_MS)
  }

  const handleScopeFilterChange = (nextScope: HistorySearchScope) => {
    setHistoryScope(nextScope)
    locateSeqRef.current += 1
    setLocateState({ status: 'idle' })
    setArchivedSegmentView(null)
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current)
      searchTimerRef.current = undefined
    }
    dispatchHistorySearch(query, nextScope, historyArtifactsOnly, historyProjectMode)
  }

  const handleProjectModeChange = (nextMode: 'current' | 'all') => {
    setHistoryProjectMode(nextMode)
    locateSeqRef.current += 1
    setLocateState({ status: 'idle' })
    setArchivedSegmentView(null)
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current)
      searchTimerRef.current = undefined
    }
    dispatchHistorySearch(query, historyScope, historyArtifactsOnly, nextMode)
  }

  const handleArtifactsFilterToggle = () => {
    const next = !historyArtifactsOnly
    setHistoryArtifactsOnly(next)
    locateSeqRef.current += 1
    setLocateState({ status: 'idle' })
    setArchivedSegmentView(null)
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current)
      searchTimerRef.current = undefined
    }
    dispatchHistorySearch(query, historyScope, next, historyProjectMode)
  }

  const loadHistoryContext = async (entryId: string) => {
    const seq = ++locateSeqRef.current
    setLocateState({ status: 'loading', entryId })
    if (!onLocateHistory) {
      setLocateState({
        status: 'error',
        entryId,
        message: '当前核心服务不支持历史前后文定位。',
      })
      return
    }
    const result = await onLocateHistory(entryId)
    if (seq !== locateSeqRef.current) return
    if (result.status === 'ok' && result.context.entry.id === entryId) {
      setLocateState({ status: 'ok', entryId, context: result.context })
    } else if (result.status === 'not-found') {
      setLocateState({ status: 'not-found', entryId })
      const latest = latestHistoryFiltersRef.current
      dispatchHistorySearch(
        latest.query,
        latest.scope,
        latest.artifactsOnly,
        latest.projectMode,
      )
    } else {
      setLocateState({
        status: 'error',
        entryId,
        message:
          result.status === 'error' ? result.message : '加载历史前后文失败，请重试。',
      })
    }
  }

  const handleToggleHistoryContext = async (entry: HistoryEntry) => {
    if (locateState.status !== 'idle' && locateState.entryId === entry.id) {
      locateSeqRef.current += 1
      setLocateState({ status: 'idle' })
      return
    }
    await loadHistoryContext(entry.id)
  }

  const formatHistoryAuthor = (entry: HistoryEntry): string => {
    if (entry.role === 'user') return '我'
    if (entry.entryKind === 'termination') return '终止'
    if (entry.entryKind === 'report') return 'Bunny 汇报'
    if (entry.source.kind === 'bunny') return 'Bunny'
    return miniappsById.get(entry.source.appId)?.name ?? entry.source.appId
  }

  const formatHistoryQuoteText = (entry: HistoryEntry): string => {
    const projectLabel = resolveProjectLabel(entry.projectId)
    const meta = projectLabel
      ? `${formatHistoryAuthor(entry)} · 项目：${projectLabel}`
      : formatHistoryAuthor(entry)
    return `参考历史记录（${meta}）：${entry.text}`
  }

  const renderResolvedArtifactActions = (entry: HistoryEntry) => {
    if (entry.artifacts.length === 0) return null
    return (
      <div className="flex items-center gap-2" style={{ flexWrap: 'wrap', marginTop: 4 }}>
        {entry.artifacts.map(art => {
          const libItem = libraryById.get(art.id)
          const linkedApp = libItem?.appId ? miniappsById.get(libItem.appId) : undefined
          if (linkedApp) {
            return (
              <button
                key={art.id}
                type="button"
                className="mini-btn"
                onClick={() => enter(linkedApp)}
              >
                <FileText size={12} /> 打开「{art.title}」（{linkedApp.name}）
              </button>
            )
          }
          if (libItem) {
            const unavailableAppHint = libItem.appId
              ? `（小程序 ${libItem.appId} 不可用 · 定位抽屉）`
              : ''
            return (
              <button
                key={art.id}
                type="button"
                className="mini-btn"
                title={
                  libItem.appId
                    ? `关联小程序「${libItem.appId}」当前未启用或不可用，点击在成果抽屉中定位`
                    : libItem.summary || art.title
                }
                onClick={() => {
                  setHighlightedLibraryId(libItem.id)
                  show('library')
                }}
              >
                <FileText size={12} /> 查看成果「{art.title}」{unavailableAppHint}
              </button>
            )
          }
          return (
            <span key={art.id} className="provider-badge" title="该成果不在当前成果库或关联小程序不可用">
              {art.title}（暂不可打开）
            </span>
          )
        })}
      </div>
    )
  }

  const selectedTask =
    tab === 'tasks' && selectedTaskId
      ? board.tasks.find(t => t.id === selectedTaskId) ?? null
      : null

  // Task detail async state (isolated per selected task via sequence counters).
  const [taskMessages, setTaskMessages] = useState<readonly ChatMessage[]>([])
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messagesError, setMessagesError] = useState<string | null>(null)
  const msgSeqRef = useRef(0)

  const [diffLoaded, setDiffLoaded] = useState(false)
  const [sessionDiff, setSessionDiff] = useState<CliSessionDiff | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)
  const diffSeqRef = useRef(0)

  const [followUpNote, setFollowUpNote] = useState('')
  const onReadTaskMessagesRef = useRef(onReadTaskMessages)
  onReadTaskMessagesRef.current = onReadTaskMessages

  const loadTaskMessages = useCallback(async (sessionId: string) => {
    const reader = onReadTaskMessagesRef.current
    if (!reader) return
    const seq = ++msgSeqRef.current
    setMessagesLoading(true)
    setMessagesError(null)
    try {
      const list = await reader(sessionId)
      if (seq !== msgSeqRef.current) return
      setTaskMessages(
        list.filter(
          m => m.kind === 'user' || m.kind === 'assistant' || m.kind === 'notice',
        ),
      )
    } catch (err) {
      if (seq !== msgSeqRef.current) return
      setMessagesError(err instanceof Error ? err.message : '读取任务会话记录失败')
    } finally {
      if (seq === msgSeqRef.current) setMessagesLoading(false)
    }
  }, [])

  const loadTaskDiff = useCallback(
    async (sessionId: string) => {
      if (!cliBridges) return
      const seq = ++diffSeqRef.current
      setDiffLoading(true)
      setDiffError(null)
      try {
        const diff = await cliBridges.getSessionDiff(sessionId)
        if (seq !== diffSeqRef.current) return
        setSessionDiff(diff)
        setDiffLoaded(true)
      } catch (err) {
        if (seq !== diffSeqRef.current) return
        setDiffError(err instanceof Error ? err.message : '读取文件变更失败')
      } finally {
        if (seq === diffSeqRef.current) setDiffLoading(false)
      }
    },
    [cliBridges],
  )

  // Reset and lazily load read-only messages only when switching selected task.
  useEffect(() => {
    msgSeqRef.current += 1
    diffSeqRef.current += 1
    setTaskMessages([])
    setMessagesLoading(false)
    setMessagesError(null)
    setDiffLoaded(false)
    setSessionDiff(null)
    setDiffLoading(false)
    setDiffError(null)
    setFollowUpNote('')

    if (selectedTask?.sessionId && onReadTaskMessagesRef.current) {
      void loadTaskMessages(selectedTask.sessionId)
    }
  }, [selectedTask?.id, selectedTask?.sessionId, loadTaskMessages])

  const term = query.trim().toLowerCase()
  const historyResults = onSearch
    ? history
    : history.filter(item => item.text.toLowerCase().includes(term))

  function handleSubmitTellBunny(task: Task) {
    if (!onTellBunny) return
    const trimmed = followUpNote.trim()
    const draft = trimmed
      ? `关于任务「${task.title}」：${trimmed}`
      : `关于任务「${task.title}」，请帮我跟进一下：`
    setFollowUpNote('')
    onTellBunny(draft)
  }

  // ---------------- LEVEL 2: TASK DETAIL ----------------
  if (selectedTask) {
    const taskPendingCards = pendingCards.filter(
      c => c.source.kind === 'worker' && c.source.taskId === selectedTask.id,
    )
    const relevantPendingCards =
      taskPendingCards.length > 0
        ? taskPendingCards
        : selectedTask.state === 'waiting'
          ? pendingCards.filter(c => c.source.kind === 'bunny')
          : []
    const artifactEntries = selectedTask.artifacts.map(ref => {
      const libItem = board.library.find(item => item.id === ref.id)
      const linkedApp = libItem?.appId
        ? miniappsById.get(libItem.appId)
        : undefined
      return { ref, libItem, linkedApp }
    })

    return (
      <aside aria-label="任务详情">
        <header>
          <button
            type="button"
            className="back"
            onClick={() => onSelectTask(null)}
          >
            <ArrowLeft /> 任务
          </button>
          <strong className="truncate">{selectedTask.title}</strong>
          <button
            type="button"
            className="ml-auto"
            title="收起"
            aria-label="收起看板"
            onClick={() => show()}
          >
            <X />
          </button>
        </header>

        <div className="pages task-detail">
          {/* Q1: 现在做到哪了？ */}
          <div className="account-card">
            <div className="account-card-head">
              <i className="task-dot" data-state={selectedTask.state} aria-hidden="true" />
              <strong>现在做到哪了</strong>
              <span className="provider-badge ml-auto">
                {TASK_STATE_LABELS[selectedTask.state]}
              </span>
            </div>
            <p className="account-hint">{selectedTask.label || '暂无最新进度说明。'}</p>
            {selectedTask.progress && (
              <>
                <small>
                  进度：{selectedTask.progress.done} / {selectedTask.progress.total}{' '}
                  {selectedTask.progress.unit}
                </small>
                <progress
                  aria-label={selectedTask.title}
                  value={selectedTask.progress.done}
                  max={selectedTask.progress.total}
                />
              </>
            )}
            <div className="account-actions">
              <small>更新于 {selectedTask.updatedAt.slice(5, 16).replace('T', ' ')}</small>
              {isTaskActive(selectedTask.state) && onStopTask && (
                <button
                  type="button"
                  className="mini-btn ml-auto"
                  onClick={() => onStopTask(selectedTask.id)}
                >
                  <Square size={11} /> 停止任务
                </button>
              )}
              {selectedTask.sessionId && onReadTaskMessages && (
                <button
                  type="button"
                  className={`mini-btn ${isTaskActive(selectedTask.state) && onStopTask ? '' : 'ml-auto'}`}
                  disabled={messagesLoading}
                  onClick={() => void loadTaskMessages(selectedTask.sessionId!)}
                >
                  <RefreshCw size={12} /> {messagesLoading ? '读取中…' : '刷新记录'}
                </button>
              )}
            </div>

            {selectedTask.sessionId ? (
              messagesLoading && taskMessages.length === 0 ? (
                <p className="account-hint">正在读取任务记录…</p>
              ) : messagesError ? (
                <div className="account-banner" role="alert" data-tone="error">
                  <span>{messagesError}</span>
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => void loadTaskMessages(selectedTask.sessionId!)}
                  >
                    重试
                  </button>
                </div>
              ) : taskMessages.length > 0 ? (
                <div className="provider-list">
                  {taskMessages.map(msg => (
                    <div key={msg.id} className="provider-item">
                      <div className="provider-item-head">
                        <span className="provider-badge">
                          {msg.kind === 'user' ? '指令' : msg.kind === 'assistant' ? '答复' : '提示'}
                        </span>
                        <small className="ml-auto">{msg.at.slice(11, 16)}</small>
                      </div>
                      <p className="session-msg-body">
                        {msg.kind === 'user' || msg.kind === 'assistant' || msg.kind === 'notice'
                          ? msg.text
                          : ''}
                      </p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="account-hint">该任务暂无可回看的对话摘要。</p>
              )
            ) : (
              <p className="account-hint">该任务尚未产生独立执行会话记录。</p>
            )}
          </div>

          {/* Q2: 需要我决定什么？ */}
          <div className="account-card">
            <div className="account-card-head">
              <strong>
                <ShieldAlert size={14} /> 需要我决定什么
              </strong>
              {relevantPendingCards.length > 0 && (
                <span className="provider-badge ml-auto">
                  {relevantPendingCards.length} 项待处理
                </span>
              )}
            </div>
            {relevantPendingCards.length === 0 ? (
              <p className="account-hint">当前没有待你确认或回答的事项。</p>
            ) : (
              <div className="provider-list">
                {relevantPendingCards.map(c => (
                  <div key={c.id} className="provider-item">
                    <div className="provider-item-head">
                      <strong className="truncate">{c.action}</strong>
                      <small className="ml-auto">{c.requester}</small>
                    </div>
                    {c.reason && <small>{c.reason}</small>}
                    {onFocusPendingCard && (
                      <div className="account-actions">
                        <button
                          type="button"
                          className="mini-btn primary-soft"
                          onClick={onFocusPendingCard}
                        >
                          回到主对话处理
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Q3: 改了什么（Diff）？ */}
          {(() => {
            const diffTarget = resolveDiffConversationId(selectedTask)
            return (
              <div className="account-card">
                <div className="account-card-head">
                  <strong>
                    <FileDiff size={14} /> 改了什么（文件变更）
                  </strong>
                  {cliBridges && (
                    <button
                      type="button"
                      className="mini-btn ml-auto"
                      disabled={diffLoading}
                      onClick={() => void loadTaskDiff(diffTarget.conversationId)}
                    >
                      <RefreshCw size={12} />{' '}
                      {diffLoading
                        ? '读取中…'
                        : diffLoaded
                          ? '刷新变更'
                          : diffTarget.taskScoped
                            ? '查看任务变更'
                            : '查看工作区变更'}
                    </button>
                  )}
                </div>
                {!cliBridges ? (
                  <p className="account-hint">当前核心服务未启用文件变更查询能力。</p>
                ) : diffError ? (
                  <div className="account-banner" role="alert" data-tone="error">
                    <span>{diffError}</span>
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => void loadTaskDiff(diffTarget.conversationId)}
                    >
                      重试
                    </button>
                  </div>
                ) : !diffLoaded ? (
                  <p className="account-hint">
                    {diffTarget.taskScoped
                      ? '点击右上角「查看任务变更」按需读取该任务修改的文件差异。'
                      : '后台子任务尚未暴露独立差异句柄；可点击右上角查看当前主对话工作区累计变更。'}
                  </p>
                ) : !sessionDiff || sessionDiff.files.length === 0 ? (
                  <p className="account-hint">
                    {sessionDiff?.truncated
                      ? '变更位于受保护或工作区外路径，已按安全策略隐藏。'
                      : '暂无可展示的工作区文件改动。'}
                  </p>
                ) : (
                  <div className="provider-list">
                    <small>
                      {diffTarget.taskScoped ? '任务变更' : '当前主对话工作区累计变更'}：共{' '}
                      {sessionDiff.files.length} 个文件
                      {sessionDiff.truncated ? '（部分已截断）' : ''}
                    </small>
                    {sessionDiff.files.map(file => (
                      <div key={`task-diff-${file.relativePath}`} className="diff-file-card">
                        <div className="account-row">
                          <span className="provider-badge">{DIFF_KIND_LABELS[file.kind]}</span>
                          <small style={{ wordBreak: 'break-all' }}>{file.relativePath}</small>
                          {(file.additions !== undefined || file.deletions !== undefined) && (
                            <small className="ml-auto">
                              +{file.additions ?? 0} / -{file.deletions ?? 0}
                            </small>
                          )}
                        </div>
                        {file.patch && <pre className="diff-patch">{file.patch}</pre>}
                        {file.truncated && <small>（该文件差异已截断展示）</small>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })()}

          {/* Q4: 成果在哪，能否用 MiniApp 打开继续改？ */}
          <div className="account-card">
            <div className="account-card-head">
              <strong>成果与后续施工</strong>
            </div>
            {artifactEntries.length === 0 ? (
              <p className="account-hint">该任务暂未产出归档成果。</p>
            ) : (
              <div className="provider-list">
                {artifactEntries.map(({ ref, libItem, linkedApp }) => (
                  <div key={ref.id} className="provider-item">
                    <div className="provider-item-head">
                      <FileText size={14} />
                      <strong className="truncate">{libItem?.title ?? ref.title}</strong>
                    </div>
                    {libItem?.summary && <small>{libItem.summary}</small>}
                    {linkedApp && (
                      <div className="account-actions">
                        <button
                          type="button"
                          className="mini-btn primary-soft"
                          onClick={() => enter(linkedApp)}
                        >
                          用 {linkedApp.name} 打开继续改 <ChevronRight size={13} />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 告诉 Bunny（只读详情不直接向后台会话发送，生成主对话草稿由用户确认） */}
          {onTellBunny && (
            <div className="account-card tell-bunny-card">
              <div className="account-card-head">
                <strong>
                  <MessageSquarePlus size={14} /> 告诉 Bunny
                </strong>
              </div>
              <p className="account-hint">
                后台任务详情为只读；补充说明将带任务引用填入主对话输入框，由你确认后发送。
              </p>
              <div className="inline-panel-row">
                <input
                  type="text"
                  className="composer-input"
                  aria-label="告诉 Bunny 关于该任务的补充说明"
                  placeholder="补充要求、调整方向或追问进度…"
                  value={followUpNote}
                  onChange={e => setFollowUpNote(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      handleSubmitTellBunny(selectedTask)
                    }
                  }}
                />
                <button
                  type="button"
                  className="mini-btn primary-soft"
                  onClick={() => handleSubmitTellBunny(selectedTask)}
                >
                  填入主对话
                </button>
              </div>
            </div>
          )}
        </div>
      </aside>
    )
  }

  // ---------------- LEVEL 1: BOARD LIST ----------------
  return (
    <aside aria-label="看板">
      <header>
        <div className="flex items-center gap-1" role="tablist" aria-label="看板分类">
          {(Object.keys(BOARD_TABS) as BoardTab[]).map(t => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              aria-pressed={tab === t}
              onClick={() => {
                onSelectTask(null)
                show(t)
              }}
            >
              {BOARD_TABS[t]}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="ml-auto"
          title="收起"
          aria-label="收起看板"
          onClick={() => show()}
        >
          <X />
        </button>
      </header>

      <div className="pages">
        {tab === 'tasks' && (
          board.tasks.length === 0 ? (
            <p className="account-hint">
              当前还没有任务。直接向 Bunny 说出需求，后台执行中的任务与完成记录会展示在这里。
            </p>
          ) : (
            <div className="task-list">
              {board.tasks.map(task => {
                const p = task.progress
                const hasTaskPending = pendingCards.some(
                  c => c.source.kind === 'worker' && c.source.taskId === task.id,
                )
                return (
                  <button
                    key={task.id}
                    type="button"
                    className="row task-list-row"
                    onClick={() => onSelectTask(task.id)}
                  >
                    <i data-state={task.state} aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <strong className="truncate">{task.title}</strong>
                        {hasTaskPending && <span className="provider-badge">待决定</span>}
                      </div>
                      <p className="truncate">{task.label}</p>
                      {p && <progress aria-label={task.title} value={p.done} max={p.total} />}
                      {task.artifacts.length > 0 && (
                        <small>已产出 {task.artifacts.length} 项成果</small>
                      )}
                    </div>
                    <small className="ml-auto shrink-0">
                      {p ? `${p.done}/${p.total}` : TASK_STATE_LABELS[task.state]} ·{' '}
                      {task.updatedAt.slice(11, 16)}
                    </small>
                    <ChevronRight />
                  </button>
                )
              })}
            </div>
          )
        )}

        {tab === 'library' && (
          board.library.length === 0 ? (
            <p className="account-hint">
              抽屉里还没有成果。任务产出的文档、表格或可编辑作品会收纳在这里。
            </p>
          ) : (
            board.library.map(item => {
              const app = item.appId
                ? miniappsById.get(item.appId)
                : undefined
              const body = (
                <>
                  {item.kind === 'table' ? <Sheet /> : <FileText />}
                  <div className="min-w-0 flex-1">
                    <strong className="truncate">{item.title}</strong>
                    <p>{item.summary}</p>
                  </div>
                </>
              )
              const isHighlighted = highlightedLibraryId === item.id
              const highlightStyle = isHighlighted
                ? { outline: '2px solid var(--accent, #2563eb)', outlineOffset: 2, borderRadius: 8 }
                : undefined
              return app ? (
                <button
                  type="button"
                  className="row"
                  key={item.id}
                  style={highlightStyle}
                  onClick={() => {
                    setHighlightedLibraryId(null)
                    enter(app)
                  }}
                >
                  {body}
                  <ChevronRight className="ml-auto" />
                </button>
              ) : (
                <details key={item.id} open={isHighlighted} style={highlightStyle}>
                  <summary className="row" onClick={() => isHighlighted && setHighlightedLibraryId(null)}>
                    {body}
                    <ChevronRight className="ml-auto" />
                  </summary>
                  <p className="account-hint" style={{ padding: '6px 4px 12px' }}>
                    {item.appId ? `关联小程序「${item.appId}」当前不可用 · ` : ''}
                    {item.summary || '暂无详细摘要。'}
                    {' · '}
                    {item.createdAt.slice(0, 16).replace('T', ' ')}
                  </p>
                </details>
              )
            })
          )
        )}

        {tab === 'miniapps' && (
          board.miniapps.length === 0 ? (
            <p className="account-hint">
              还没有可用的小程序，可在「设置 → 小程序与插件」中启用或导入本地插件。
            </p>
          ) : (
            board.miniapps.map((app, index) => {
              const Icon = MINIAPP_ICONS[index % MINIAPP_ICONS.length] ?? FileText
              return (
                <button
                  type="button"
                  className="row"
                  key={app.id}
                  onClick={() => enter(app)}
                >
                  <span className="avatar">
                    <Icon />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <strong className="truncate">{app.name}</strong>
                      {app.state !== 'stopped' && (
                        <span className="provider-badge">{MINIAPP_STATE_LABELS[app.state]}</span>
                      )}
                    </div>
                    <p>{app.errorMessage ?? app.purpose}</p>
                  </div>
                  <ChevronRight className="ml-auto" />
                </button>
              )
            })
          )
        )}

        {tab !== 'miniapps' && (
          <details
            className="history"
            onToggle={e => {
              if (e.currentTarget.open && (onQueryHistoryRef.current || onSearchRef.current)) {
                dispatchHistorySearch(query, historyScope, historyArtifactsOnly, historyProjectMode)
              }
            }}
          >
            <summary>
              <History /> 历史 <ChevronRight className="ml-auto" />
            </summary>
            <input
              type="search"
              aria-label="搜索原话和最终答复"
              placeholder="搜索原话、汇报和最终答复"
              value={query}
              onChange={e => handleSearchChange(e.target.value)}
            />
            {onQueryHistory && (
              <div className="account-actions" style={{ marginTop: 6, marginBottom: 6, flexWrap: 'wrap' }}>
                {(['all', 'bunny', 'miniapp'] as const).map(scopeOption => (
                  <button
                    key={scopeOption}
                    type="button"
                    className={`mini-btn${historyScope === scopeOption ? ' primary-soft' : ''}`}
                    onClick={() => handleScopeFilterChange(scopeOption)}
                  >
                    {scopeOption === 'all' ? '全部' : scopeOption === 'bunny' ? 'Bunny' : '小程序'}
                  </button>
                ))}
                <button
                  type="button"
                  className={`mini-btn${historyArtifactsOnly ? ' primary-soft' : ''}`}
                  onClick={handleArtifactsFilterToggle}
                >
                  含产物
                </button>
                {activeProjectId && (
                  <>
                    <button
                      type="button"
                      className={`mini-btn${historyProjectMode === 'current' ? ' primary-soft' : ''}`}
                      onClick={() => handleProjectModeChange('current')}
                    >
                      当前项目
                    </button>
                    <button
                      type="button"
                      className={`mini-btn${historyProjectMode === 'all' ? ' primary-soft' : ''}`}
                      onClick={() => handleProjectModeChange('all')}
                    >
                      跨项目
                    </button>
                  </>
                )}
              </div>
            )}
            {historyError && (
              <p className="account-hint" role="alert" style={{ marginTop: 4 }}>
                {historyError}
              </p>
            )}
            {archivedSegmentView && (
              <div className="account-card" style={{ marginTop: 6, marginBottom: 8 }}>
                <div className="flex items-center gap-2">
                  <strong>只读归档分段</strong>
                  <span className="provider-badge">{archivedSegmentView.context.location.segmentId}</span>
                  {archivedSegmentView.context.location.projectId && (
                    <span className="provider-badge">
                      {resolveProjectLabel(archivedSegmentView.context.location.projectId)}
                    </span>
                  )}
                  <button
                    type="button"
                    className="mini-btn ml-auto"
                    onClick={() => setArchivedSegmentView(null)}
                  >
                    返回列表
                  </button>
                </div>
                <p className="account-hint" style={{ marginTop: 4 }}>
                  {archivedSegmentView.appUnavailable
                    ? '该记录来自历史分段，且对应小程序当前未启用或不可用；以下为只读归档上下文。'
                    : '该记录属于已翻篇的历史分段，当前主会话已进入新分段；以下为原始轮次的只读归档上下文。'}
                </p>
                <div style={{ marginTop: 6 }}>
                  {archivedSegmentView.context.before.map(prev => (
                    <p key={prev.id} className="account-hint">
                      <b>{formatHistoryAuthor(prev)}</b>　{prev.text}
                    </p>
                  ))}
                  <p style={{ padding: '4px 6px', borderRadius: 6, background: 'rgba(37, 99, 235, 0.08)' }}>
                    <b>{formatHistoryAuthor(archivedSegmentView.context.entry)}</b>　
                    {archivedSegmentView.context.entry.text}
                  </p>
                  {archivedSegmentView.context.after.map(next => (
                    <p key={next.id} className="account-hint">
                      <b>{formatHistoryAuthor(next)}</b>　{next.text}
                    </p>
                  ))}
                  {renderResolvedArtifactActions(archivedSegmentView.context.entry)}
                </div>
                <div className="account-actions" style={{ marginTop: 6 }}>
                  {onTellBunny && (
                    <button
                      type="button"
                      className="mini-btn primary-soft"
                      onClick={() =>
                        onTellBunny(formatHistoryQuoteText(archivedSegmentView.context.entry))
                      }
                    >
                      引用到输入框
                    </button>
                  )}
                  {!archivedSegmentView.appUnavailable && (
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => {
                        const loc = archivedSegmentView.context.location
                        if (loc.source.kind === 'bunny') {
                          enter(undefined)
                        } else {
                          const targetApp = miniappsById.get(loc.source.appId)
                          if (targetApp) enter(targetApp)
                        }
                        setArchivedSegmentView(null)
                      }}
                    >
                      前往当前新分段
                    </button>
                  )}
                </div>
              </div>
            )}
            {onQueryHistory && historyPage ? (
              historyPage.items.length > 0 ? (
                <div>
                  {historyPage.items.map(entry => {
                    const isExpanded =
                      locateState.status !== 'idle' && locateState.entryId === entry.id
                    const entryProjectLabel = resolveProjectLabel(entry.projectId)
                    return (
                      <div key={entry.id} style={{ padding: '4px 0' }}>
                        <button
                          type="button"
                          className="row"
                          style={{ width: '100%', textAlign: 'left' }}
                          onClick={() => void handleToggleHistoryContext(entry)}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                              <b>{formatHistoryAuthor(entry)}</b>
                              <small>{entry.at.slice(0, 16).replace('T', ' ')}</small>
                              {entryProjectLabel && (
                                <span className="provider-badge">{entryProjectLabel}</span>
                              )}
                              {entry.artifacts.length > 0 && (
                                <span className="provider-badge">
                                  产物 {entry.artifacts.length}
                                </span>
                              )}
                            </div>
                            <p>{entry.text}</p>
                          </div>
                        </button>
                        {isExpanded && (
                          <div className="account-card" style={{ marginTop: 4, marginBottom: 6 }}>
                            {locateState.status === 'loading' ? (
                              <small>正在加载前后文…</small>
                            ) : locateState.status === 'not-found' ? (
                              <p className="account-hint">
                                该历史记录已被删除或不再存在，已刷新列表。
                              </p>
                            ) : locateState.status === 'error' ? (
                              <div className="account-actions">
                                <span className="account-hint">{locateState.message}</span>
                                <button
                                  type="button"
                                  className="mini-btn"
                                  onClick={() => void loadHistoryContext(entry.id)}
                                >
                                  重试
                                </button>
                              </div>
                            ) : locateState.status === 'ok' ? (
                              <>
                                {locateState.context.before.map(prev => (
                                  <p key={prev.id} className="account-hint">
                                    <b>{formatHistoryAuthor(prev)}</b>　{prev.text}
                                  </p>
                                ))}
                                <p>
                                  <b>{formatHistoryAuthor(locateState.context.entry)}</b>　
                                  {locateState.context.entry.text}
                                </p>
                                {locateState.context.after.map(next => (
                                  <p key={next.id} className="account-hint">
                                    <b>{formatHistoryAuthor(next)}</b>　{next.text}
                                  </p>
                                ))}
                                {renderResolvedArtifactActions(locateState.context.entry)}
                                <div className="account-actions" style={{ marginTop: 6 }}>
                                  {onJumpToHistory && (
                                    <button
                                      type="button"
                                      className="mini-btn primary-soft"
                                      onClick={() => {
                                        const outcome = onJumpToHistory(
                                          locateState.context.location,
                                          locateState.context,
                                        )
                                        if (outcome.mode === 'archived-segment') {
                                          setArchivedSegmentView({
                                            context: locateState.context,
                                            appUnavailable: Boolean(outcome.appUnavailable),
                                          })
                                        }
                                      }}
                                    >
                                      定位原轮次
                                    </button>
                                  )}
                                  {onTellBunny && (
                                    <button
                                      type="button"
                                      className="mini-btn"
                                      onClick={() =>
                                        onTellBunny(
                                          formatHistoryQuoteText(locateState.context.entry),
                                        )
                                      }
                                    >
                                      引用到输入框
                                    </button>
                                  )}
                                </div>
                              </>
                            ) : null}
                          </div>
                        )}
                      </div>
                    )
                  })}
                  {historyPage.hasMore && onLoadMoreHistory && (
                    <div className="account-actions" style={{ marginTop: 6 }}>
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={historyLoadingMore || historyQueryPending}
                        onClick={() => onLoadMoreHistory()}
                      >
                        {historyLoadingMore || historyQueryPending
                          ? '正在加载…'
                          : `加载更多（共 ${historyPage.totalMatched} 条）`}
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <p>
                  {historyQueryPending
                    ? '正在搜索历史…'
                    : query.trim() ||
                        historyScope !== 'all' ||
                        historyArtifactsOnly ||
                        (activeProjectId && historyProjectMode === 'current')
                      ? '没找到，换个词或切换筛选条件试试。'
                      : '还没有已归档的对话历史。'}
                </p>
              )
            ) : historyResults.length ? (
              historyResults.map((item, i) => (
                <p key={i}>
                  <b>{item.who}</b>　{item.text}
                </p>
              ))
            ) : (
              <p>{query.trim() ? '没找到，换个词试试。' : '还没有已归档的对话历史。'}</p>
            )}
          </details>
        )}

        {onOpenCliPanel && (
          <div className="board-cli-shortcuts">
            <button
              type="button"
              className="mini-btn"
              onClick={() => onOpenCliPanel('usage')}
            >
              <BarChart3 size={13} /> 用量统计
            </button>
          </div>
        )}
      </div>
    </aside>
  )
})

export interface SettingsProps {
  readonly visible: boolean
  readonly close: () => void
  readonly theme: string
  readonly settings: SettingsData
  readonly onChange?: (change: SettingsChange) => Promise<boolean> | void
  readonly cliAccount?: CliAccountBridge
  readonly cliSecurity?: CliSecurityBridge
  readonly cliExtensions?: CliExtensionsBridge
  readonly cliBridges?: CliBridgesBridge
  readonly activeConversationId?: string
  readonly onChooseAndGrantFolder?: () => Promise<void> | void
  readonly onUpdateFolderAccess?: (
    folder: FolderRef,
    access: FolderGrant['access'],
  ) => Promise<boolean> | void
  readonly onRevokeFolder?: (folderId: string) => Promise<void> | void
  readonly onNotify?: (message: string) => void
  readonly onAccountUpdated?: () => void
  readonly onExtensionsUpdated?: () => void
  readonly onSkillsChanged?: () => void
  readonly onOpenMiniApp?: (pluginId: string) => void
}

export function Settings({
  visible,
  close,
  theme,
  settings,
  onChange,
  cliAccount,
  cliSecurity,
  cliExtensions,
  cliBridges,
  activeConversationId,
  onChooseAndGrantFolder,
  onUpdateFolderAccess,
  onRevokeFolder,
  onNotify,
  onAccountUpdated,
  onExtensionsUpdated,
  onSkillsChanged,
  onOpenMiniApp,
}: SettingsProps) {
  const providers = settings.models.providers
  const [selectedProviderId, setSelectedProviderId] = useState(providers[0]?.id ?? '')
  const activeProvider = providers.find(p => p.id === selectedProviderId) ?? providers[0]
  const activeProviderId = activeProvider?.id ?? ''
  const activeProviderBaseUrl = activeProvider?.baseUrl ?? ''
  const activeProviderModelsText = activeProvider ? activeProvider.models.join(', ') : ''
  const [keyDraft, setKeyDraft] = useState('')
  const [savingKey, setSavingKey] = useState(false)
  const [baseUrlDraft, setBaseUrlDraft] = useState(activeProviderBaseUrl)
  const [modelsDraft, setModelsDraft] = useState(activeProviderModelsText)
  const [savingProviderCounts, setSavingProviderCounts] = useState<Record<string, number>>({})
  const [endpointFeedback, setEndpointFeedback] = useState<{ ok: boolean; text: string } | null>(
    null,
  )
  const [folderBusy, setFolderBusy] = useState(false)
  const [confirmUpgradeFolderId, setConfirmUpgradeFolderId] = useState<string | null>(null)

  // Advanced section is collapsed by default; sub-tabs mount lazily on first view and stay
  // hidden (not unmounted) while Advanced stays open so unsaved drafts are never lost.
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [advancedTab, setAdvancedTab] = useState<'security' | 'extensions'>('security')
  const [mountedAdvancedTabs, setMountedAdvancedTabs] = useState<{
    readonly security: boolean
    readonly extensions: boolean
  }>({ security: false, extensions: false })

  const activeProviderIdRef = useRef(activeProviderId)
  activeProviderIdRef.current = activeProviderId
  const latestSaveSeqByProviderRef = useRef<Record<string, number>>({})
  const savingEndpoint = (savingProviderCounts[activeProviderId] ?? 0) > 0
  const baseUrlInputId = useId()
  const modelsInputId = useId()
  const keyConfigured = activeProvider?.keyConfigured ?? false
  const workerModel = settings.models.roles.worker.modelId
  const folders = settings.files.folders

  useEffect(() => {
    setBaseUrlDraft(activeProviderBaseUrl)
    setModelsDraft(activeProviderModelsText)
  }, [activeProviderId, activeProviderBaseUrl, activeProviderModelsText])

  useEffect(() => {
    setEndpointFeedback(null)
  }, [activeProviderId])

  useEffect(() => {
    if (!visible) return
    if (advancedOpen) {
      setMountedAdvancedTabs(prev =>
        prev[advancedTab] ? prev : { ...prev, [advancedTab]: true },
      )
    }
  }, [visible, advancedOpen, advancedTab])

  const knownModelKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const p of providers) {
      for (const modelId of p.models) {
        keys.add(encodeModelRef({ providerId: p.id, modelId }))
      }
    }
    return keys
  }, [providers])

  async function submitKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!onChange || !activeProvider) return
    const trimmed = keyDraft.trim()
    if (!trimmed) return
    setSavingKey(true)
    try {
      const ok = await onChange({ kind: 'set-key', providerId: activeProvider.id, value: trimmed })
      if (ok !== false) setKeyDraft('')
    } finally {
      setSavingKey(false)
    }
  }

  async function removeKey() {
    if (!onChange || !activeProvider) return
    setSavingKey(true)
    try {
      await onChange({ kind: 'remove-key', providerId: activeProvider.id })
    } finally {
      setSavingKey(false)
    }
  }

  async function saveProviderConfig() {
    if (!onChange || !activeProvider) return
    const targetProviderId = activeProvider.id
    const initialBaseUrl = activeProviderBaseUrl
    const initialModels = activeProvider.models
    const trimmedUrl = baseUrlDraft.trim()
    const parsedModels = Array.from(
      new Set(
        modelsDraft
          .split(/[,，\n]/u)
          .map(item => item.trim())
          .filter(Boolean),
      ),
    )
    const baseUrlChanged = trimmedUrl !== initialBaseUrl
    const modelsChanged =
      parsedModels.length !== initialModels.length ||
      parsedModels.some((item, idx) => item !== initialModels[idx])
    if (!baseUrlChanged && !modelsChanged) {
      setEndpointFeedback({ ok: true, text: '接口配置未变更' })
      return
    }
    const saveSeq = (latestSaveSeqByProviderRef.current[targetProviderId] ?? 0) + 1
    latestSaveSeqByProviderRef.current[targetProviderId] = saveSeq
    setSavingProviderCounts(prev => ({
      ...prev,
      [targetProviderId]: (prev[targetProviderId] ?? 0) + 1,
    }))
    setEndpointFeedback(null)
    try {
      const ok = await onChange({
        kind: 'configure-provider',
        providerId: targetProviderId,
        ...(baseUrlChanged ? { baseUrl: trimmedUrl } : {}),
        ...(modelsChanged ? { models: parsedModels } : {}),
      })
      if (
        activeProviderIdRef.current !== targetProviderId ||
        latestSaveSeqByProviderRef.current[targetProviderId] !== saveSeq
      ) {
        return
      }
      if (ok !== false) {
        if (baseUrlChanged) setBaseUrlDraft(trimmedUrl)
        if (modelsChanged) setModelsDraft(parsedModels.join(', '))
        setEndpointFeedback({ ok: true, text: '接口配置已保存' })
      } else {
        setEndpointFeedback({ ok: false, text: '保存失败，请检查地址和模型名称' })
      }
    } catch {
      if (
        activeProviderIdRef.current !== targetProviderId ||
        latestSaveSeqByProviderRef.current[targetProviderId] !== saveSeq
      ) {
        return
      }
      setEndpointFeedback({ ok: false, text: '保存失败，请检查地址和模型名称' })
    } finally {
      setSavingProviderCounts(prev => {
        const nextCount = (prev[targetProviderId] ?? 1) - 1
        if (nextCount <= 0) {
          const { [targetProviderId]: _, ...rest } = prev
          return rest
        }
        return { ...prev, [targetProviderId]: nextCount }
      })
    }
  }

  async function handleGrantFolder() {
    if (!onChooseAndGrantFolder || folderBusy) return
    setFolderBusy(true)
    try {
      await onChooseAndGrantFolder()
    } finally {
      setFolderBusy(false)
    }
  }

  async function handleChangeFolderAccess(
    grant: FolderGrant,
    nextAccess: FolderGrant['access'],
  ) {
    if (!onUpdateFolderAccess || folderBusy) return
    setFolderBusy(true)
    try {
      const ok = await onUpdateFolderAccess(grant.folder, nextAccess)
      if (ok !== false) {
        setConfirmUpgradeFolderId(null)
        onAccountUpdated?.()
      }
    } finally {
      setFolderBusy(false)
    }
  }

  async function handleRevokeFolder(folderId: string) {
    if (folderBusy) return
    setFolderBusy(true)
    try {
      if (onRevokeFolder) {
        await onRevokeFolder(folderId)
      } else if (onChange) {
        await onChange({ kind: 'revoke-folder', folderId })
      }
      setConfirmUpgradeFolderId(prev => (prev === folderId ? null : prev))
    } finally {
      setFolderBusy(false)
    }
  }

  const hasAdvancedCapabilities = Boolean(cliSecurity || cliExtensions)

  return (
    <aside hidden={!visible} aria-label="设置">
      <header>
        <strong>设置</strong>
        <small>本地生效 · 无遥测</small>
        <button
          type="button"
          className="ml-auto"
          title="关闭设置"
          aria-label="关闭设置"
          onClick={close}
        >
          <X />
        </button>
      </header>

      <div className="pages settings">
        {/* 1. 登录与模型 */}
        <section>
          <h3>登录与模型</h3>
          {cliAccount && (
            <div style={{ marginTop: 8 }}>
              <CliAccountPanel
                cliAccount={cliAccount}
                visible={visible}
                activeConversationId={activeConversationId}
                showAdvisor={false}
                onNotify={onNotify}
                onAccountUpdated={onAccountUpdated}
              />
            </div>
          )}

          {activeProvider ? (
            <div style={{ marginTop: cliAccount ? 12 : 6 }}>
              {!cliAccount && (
                <>
                  {providers.length > 1 && (
                    <label>
                      密钥服务商
                      <select
                        value={activeProvider.id}
                        onChange={e => {
                          const nextId = e.target.value
                          const nextProvider = providers.find(p => p.id === nextId)
                          setSelectedProviderId(nextId)
                          setKeyDraft('')
                          setBaseUrlDraft(nextProvider?.baseUrl ?? '')
                          setModelsDraft(nextProvider ? nextProvider.models.join(', ') : '')
                          setEndpointFeedback(null)
                        }}
                      >
                        {providers.map(p => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <div className="setting-action">
                    {activeProvider.name} · 自备密钥
                    <small>{keyConfigured ? '已配置' : '未配置'}</small>
                    {keyConfigured && (
                      <button
                        type="button"
                        className="link ml-auto"
                        disabled={savingKey}
                        onClick={() => void removeKey()}
                      >
                        移除密钥
                      </button>
                    )}
                  </div>
                  <form className="mt-1 flex items-center gap-2" onSubmit={e => void submitKey(e)}>
                    <input
                      type="password"
                      aria-label={`${activeProvider.name} API 密钥`}
                      autoComplete="off"
                      spellCheck={false}
                      className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-[13px] text-[var(--ink)]"
                      placeholder={
                        keyConfigured ? '输入新密钥以更新（不回显）' : '输入自备 API 密钥（不回显）'
                      }
                      value={keyDraft}
                      disabled={savingKey}
                      onChange={e => setKeyDraft(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="primary shrink-0"
                      disabled={savingKey || !keyDraft.trim()}
                    >
                      保存密钥
                    </button>
                  </form>
                  {activeProvider.supportsCustomEndpoint === true && (
                    <div className="mt-2 space-y-2 rounded-lg border border-[var(--line)] bg-[var(--alt)]/40 p-2.5">
                      <div>
                        <label htmlFor={baseUrlInputId} style={{ minHeight: 'auto', marginTop: 0 }}>
                          接口地址
                        </label>
                        <input
                          id={baseUrlInputId}
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          className="mt-1 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-[13px] text-[var(--ink)]"
                          placeholder="例如 https://api.example.com/v1"
                          value={baseUrlDraft}
                          disabled={savingEndpoint}
                          onChange={e => {
                            setBaseUrlDraft(e.target.value)
                            if (endpointFeedback) setEndpointFeedback(null)
                          }}
                        />
                      </div>
                      <div>
                        <label htmlFor={modelsInputId} style={{ minHeight: 'auto', marginTop: 0 }}>
                          可用模型
                        </label>
                        <input
                          id={modelsInputId}
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          className="mt-1 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-[13px] text-[var(--ink)]"
                          placeholder="逗号分隔，例如 model-a, model-b"
                          value={modelsDraft}
                          disabled={savingEndpoint}
                          onChange={e => {
                            setModelsDraft(e.target.value)
                            if (endpointFeedback) setEndpointFeedback(null)
                          }}
                        />
                      </div>
                      <div className="setting-action" style={{ marginTop: 0 }}>
                        {endpointFeedback && (
                          <small
                            role="status"
                            style={{ color: endpointFeedback.ok ? 'var(--green)' : 'var(--rose)' }}
                          >
                            {endpointFeedback.text}
                          </small>
                        )}
                        <button
                          type="button"
                          className="primary ml-auto shrink-0"
                          disabled={savingEndpoint}
                          onClick={() => void saveProviderConfig()}
                        >
                          {savingEndpoint ? '保存中…' : '保存接口配置'}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}

              <small style={{ display: 'block', marginTop: 6 }}>角色分工模型</small>
              {(Object.keys(MODEL_ROLES) as (keyof typeof MODEL_ROLES)[]).map(k => {
                const currentRef =
                  k === 'detail'
                    ? settings.models.roles.detail.inheritWorker
                      ? undefined
                      : settings.models.roles.detail.model
                    : settings.models.roles[k]
                const currentValue =
                  k === 'detail' && !currentRef ? 'inherit' : encodeModelRef(currentRef!)
                const hasUnknownCurrent = currentRef && !knownModelKeys.has(currentValue)
                return (
                  <label key={k}>
                    {MODEL_ROLES[k]}
                    <select
                      value={currentValue}
                      onChange={e => {
                        const next = e.target.value
                        if (k === 'detail') {
                          if (next === 'inherit') {
                            void onChange?.({
                              kind: 'models',
                              roles: { ...settings.models.roles, detail: { inheritWorker: true } },
                            })
                          } else {
                            const decoded = decodeModelRef(next)
                            if (decoded) {
                              void onChange?.({
                                kind: 'models',
                                roles: {
                                  ...settings.models.roles,
                                  detail: { inheritWorker: false, model: decoded },
                                },
                              })
                            }
                          }
                          return
                        }
                        const decoded = decodeModelRef(next)
                        if (!decoded) return
                        void onChange?.({
                          kind: 'models',
                          roles: { ...settings.models.roles, [k]: decoded },
                        })
                      }}
                    >
                      {k === 'detail' && (
                        <option value="inherit">
                          跟随 Worker{workerModel ? `（${workerModel}）` : ''}
                        </option>
                      )}
                      {hasUnknownCurrent && currentRef && (
                        <option value={currentValue}>
                          {currentRef.modelId}（{currentRef.providerId}）
                        </option>
                      )}
                      {(() => {
                        const nonEmptyProviders = providers.filter(p => p.models.length > 0)
                        if (nonEmptyProviders.length > 1) {
                          return nonEmptyProviders.map(p => (
                            <optgroup key={p.id} label={p.name}>
                              {p.models.map(modelId => (
                                <option
                                  key={encodeModelRef({ providerId: p.id, modelId })}
                                  value={encodeModelRef({ providerId: p.id, modelId })}
                                >
                                  {modelId}
                                </option>
                              ))}
                            </optgroup>
                          ))
                        }
                        const singleProvider = nonEmptyProviders[0] ?? activeProvider
                        return singleProvider.models.map(modelId => (
                          <option
                            key={encodeModelRef({ providerId: singleProvider.id, modelId })}
                            value={encodeModelRef({ providerId: singleProvider.id, modelId })}
                          >
                            {modelId}
                          </option>
                        ))
                      })()}
                    </select>
                  </label>
                )
              })}
            </div>
          ) : !cliAccount ? (
            <p>尚未配置模型服务</p>
          ) : null}
        </section>

        {/* 2. 小程序与插件（唯一权威启停入口） */}
        <section>
          <h3>小程序与插件</h3>
          {cliExtensions ? (
            <div style={{ marginTop: 8 }}>
              <CliExtensionsPanel
                cliExtensions={cliExtensions}
                visible={visible}
                mode="plugins"
                activeConversationId={activeConversationId}
                connectionsFingerprint={settings.connections
                  .map(c => `${c.id}:${c.enabled}`)
                  .join(',')}
                onNotify={onNotify}
                onExtensionsUpdated={onExtensionsUpdated ?? onAccountUpdated}
                onSkillsChanged={onSkillsChanged}
                onOpenMiniApp={onOpenMiniApp}
              />
            </div>
          ) : settings.connections.length > 0 ? (
            settings.connections.map(c => (
              <label key={c.id}>
                {c.name}
                <input
                  className="ml-auto"
                  type="checkbox"
                  checked={c.enabled}
                  onChange={e =>
                    void onChange?.({ kind: 'connection', id: c.id, enabled: e.target.checked })
                  }
                />
              </label>
            ))
          ) : (
            <p>尚未安装任何插件或小程序。</p>
          )}
        </section>

        {/* 3. 文件夹访问（唯一权威授权管理入口，打开设置零额外探测请求） */}
        <section>
          <div className="setting-action" style={{ marginTop: 0 }}>
            <h3>文件夹访问</h3>
            {onChooseAndGrantFolder && (
              <button
                type="button"
                className="mini-btn primary-soft ml-auto"
                disabled={folderBusy}
                onClick={() => void handleGrantFolder()}
              >
                <FolderPlus size={13} /> 授权文件夹
              </button>
            )}
          </div>
          {folders.length === 0 ? (
            <p className="account-hint" style={{ marginTop: 6 }}>
              还没有已授权的文件夹，可点击右上角按钮或直接将目录拖入输入框授权。
            </p>
          ) : (
            <div className="provider-list" style={{ marginTop: 8 }}>
              {folders.map(grant => {
                const shortTag = grant.folder.id.replace(/^folder-/u, '').slice(0, 6)
                const confirmingUpgrade = confirmUpgradeFolderId === grant.folder.id
                return (
                  <div className="provider-item" key={grant.folder.id}>
                    <div className="provider-item-head">
                      <strong className="truncate">
                        @{grant.folder.name} · {shortTag}
                      </strong>
                      <span className="provider-badge">
                        {grant.access === 'read-write' ? '读写' : '只读'}
                      </span>
                      <small className="ml-auto">{grant.grantedAt.slice(0, 10)}</small>
                    </div>
                    <div className="account-actions">
                      {onUpdateFolderAccess &&
                        (grant.access === 'read' ? (
                          confirmingUpgrade ? (
                            <>
                              <button
                                type="button"
                                className="mini-btn primary-soft"
                                disabled={folderBusy}
                                onClick={() => void handleChangeFolderAccess(grant, 'read-write')}
                              >
                                确认升级读写
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={folderBusy}
                                onClick={() => setConfirmUpgradeFolderId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={folderBusy}
                              onClick={() => setConfirmUpgradeFolderId(grant.folder.id)}
                            >
                              升级为读写
                            </button>
                          )
                        ) : (
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={folderBusy}
                            onClick={() => void handleChangeFolderAccess(grant, 'read')}
                          >
                            改为只读
                          </button>
                        ))}
                      <button
                        type="button"
                        className="mini-btn ml-auto"
                        disabled={folderBusy}
                        onClick={() => void handleRevokeFolder(grant.folder.id)}
                      >
                        撤销
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          <p className="account-hint" style={{ marginTop: 6 }}>
            已生效的权限模式与系统级沙箱保护保持运行，如需微调规则请展开下方「高级」。
          </p>
        </section>

        {/* 4. 外观、托盘与数据 */}
        <section>
          <h3>外观、托盘与数据</h3>
          <label>
            外观
            <select
              value={theme}
              onChange={e => {
                const nextTheme = e.target.value as SettingsData['preferences']['theme']
                void onChange?.({
                  kind: 'preferences',
                  preferences: {
                    theme: nextTheme,
                    keepInTray: settings.preferences.keepInTray,
                  },
                })
              }}
            >
              <option value="system">跟随系统</option>
              <option value="light">暖白</option>
              <option value="dark">夜梅</option>
            </select>
          </label>
          <label>
            关窗后常驻托盘
            <input
              className="ml-auto"
              type="checkbox"
              checked={settings.preferences.keepInTray}
              onChange={e =>
                void onChange?.({
                  kind: 'preferences',
                  preferences: {
                    theme: settings.preferences.theme,
                    keepInTray: e.target.checked,
                  },
                })
              }
            />
          </label>
          <p className="account-hint" style={{ marginTop: 6 }}>
            无遥测。纯净历史仅保留你的原话与最终答复；项目约定与纯净历史独立生效，不受记忆开关影响（记忆画像与主题管理在当前版本默认关闭并隐藏）。
          </p>
        </section>

        {/* 默认折叠的高级区：仅展开后按需加载权限规则、沙箱、MCP 与技能 */}
        {hasAdvancedCapabilities && (
          <section>
            <details
              className="settings-advanced"
              open={advancedOpen}
              onToggle={e => {
                const isOpen = e.currentTarget.open
                setAdvancedOpen(isOpen)
                if (isOpen) {
                  setMountedAdvancedTabs(prev =>
                    prev[advancedTab] ? prev : { ...prev, [advancedTab]: true },
                  )
                } else {
                  setMountedAdvancedTabs({ security: false, extensions: false })
                }
              }}
            >
              <summary>
                <strong>高级</strong>
                <small className="ml-auto">权限规则、沙箱、MCP 与技能</small>
                <ChevronRight />
              </summary>

              {advancedOpen && (
                <div className="settings-advanced-body">
                  {cliSecurity && cliExtensions && (
                    <div className="delivery-switch" role="tablist" aria-label="高级设置分组">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={advancedTab === 'security'}
                        aria-pressed={advancedTab === 'security'}
                        onClick={() => setAdvancedTab('security')}
                      >
                        权限与沙箱
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={advancedTab === 'extensions'}
                        aria-pressed={advancedTab === 'extensions'}
                        onClick={() => setAdvancedTab('extensions')}
                      >
                        MCP 与技能
                      </button>
                    </div>
                  )}

                  {cliSecurity && (mountedAdvancedTabs.security || !cliExtensions) && (
                    <div hidden={Boolean(cliExtensions && advancedTab !== 'security')}>
                      <CliSecurityPanel
                        cliSecurity={cliSecurity}
                        cliBridges={cliBridges}
                        visible={visible && advancedOpen}
                        activeConversationId={activeConversationId}
                        authorizedFolders={folders}
                        showFolders={false}
                        onNotify={onNotify}
                        onSecurityUpdated={onAccountUpdated}
                      />
                    </div>
                  )}

                  {cliExtensions && (mountedAdvancedTabs.extensions || !cliSecurity) && (
                    <div hidden={Boolean(cliSecurity && advancedTab !== 'extensions')}>
                      <CliExtensionsPanel
                        cliExtensions={cliExtensions}
                        visible={visible && advancedOpen}
                        mode="advanced"
                        initialTab="mcp"
                        activeConversationId={activeConversationId}
                        connectionsFingerprint={settings.connections
                          .map(c => `${c.id}:${c.enabled}`)
                          .join(',')}
                        onNotify={onNotify}
                        onExtensionsUpdated={onExtensionsUpdated ?? onAccountUpdated}
                        onSkillsChanged={onSkillsChanged}
                        onOpenMiniApp={onOpenMiniApp}
                      />
                    </div>
                  )}
                </div>
              )}
            </details>
          </section>
        )}
      </div>
    </aside>
  )
}

export interface MiniAppSurfaceProps {
  readonly app: MiniApp
  readonly back: () => void
  readonly onRetryOpen?: (appId: string) => void
  readonly onTellBunny?: (text: string) => void
  readonly board: BoardData
}

/**
 * Honest MiniApp surface shell shown behind/alongside the native Electron WebContentsView
 * during starting, failure, stopped, or popped-out states. Never renders hardcoded demos.
 */
export const MiniAppSurface = memo(function MiniAppSurface({
  app,
  back,
  onRetryOpen,
  onTellBunny,
  board,
}: MiniAppSurfaceProps) {
  const item = board.library.find(i => i.appId === app.id)
  return (
    <aside className="paper" aria-label={app.name}>
      <header>
        <button type="button" className="mobile" onClick={back}>
          返回对话
        </button>
        <strong className="truncate">{item?.title ?? app.name}</strong>
        <small className="ml-auto">{MINIAPP_STATE_LABELS[app.state]}</small>
      </header>
      <div className="pages">
        <div className="account-card miniapp-surface-card">
          <div className="account-card-head">
            <strong>{app.name}</strong>
            <span className="provider-badge ml-auto">{MINIAPP_STATE_LABELS[app.state]}</span>
          </div>
          {app.purpose && <p className="account-hint">{app.purpose}</p>}

          {app.state === 'starting' && (
            <p className="account-hint">正在启动小程序视图，请稍候…</p>
          )}

          {app.state === 'failed' && (
            <>
              <div className="account-banner" role="alert" data-tone="error">
                <span>{app.errorMessage || '小程序启动失败，请重试。'}</span>
              </div>
              {onRetryOpen && (
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    onClick={() => onRetryOpen(app.id)}
                  >
                    <RefreshCw size={12} /> 重试打开
                  </button>
                </div>
              )}
            </>
          )}

          {app.state === 'stopped' && (
            <>
              <p className="account-hint">小程序当前未运行。</p>
              {onRetryOpen && (
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    onClick={() => onRetryOpen(app.id)}
                  >
                    打开小程序
                  </button>
                </div>
              )}
            </>
          )}

          {app.state === 'stopping' && (
            <p className="account-hint">正在关闭小程序视图…</p>
          )}

          {app.state === 'running' && (
            <>
              <p className="account-hint">
                小程序视图已就绪；如已弹出至独立窗口，可随时在左侧与细节助手继续协作。
              </p>
              {onTellBunny && (
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => onTellBunny(`关于小程序「${app.name}」的后续事项：`)}
                  >
                    <MessageSquarePlus size={12} /> 交给 Bunny
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  )
})
