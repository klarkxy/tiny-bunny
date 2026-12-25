import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft, Blocks, LayoutGrid, PanelRight, Rabbit, Settings2 } from 'lucide-react'
import type {
  BoardTab,
  BunnyBridge,
  ChatMessage,
  CoreEvent,
  DetailState,
  FolderRef,
  HistoryEntry,
  MiniApp,
  PluginSelection,
  Settings as SettingsData,
  SettingsChange,
  ShellState,
} from '@tiny-bunny/shared-contract'
import { mockShell, mockHistory, mockStatuses } from '@tiny-bunny/shared-contract/mock-data'
import { Composer, Feed, Request, type RequestResolution } from './Chat'
import { Board, Paper, Settings } from './Panels'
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
  }
}

const initialMockThreads: Record<string, readonly ChatMessage[]> = { bunny: mockShell.bunny.messages }
const initialMockPlugins: Record<string, readonly PluginSelection[]> = {}
for (const app of mockShell.board.miniapps) {
  const detail = mockShell.details[app.id]
  initialMockThreads[app.id] = detail?.messages ?? []
  initialMockPlugins[app.id] = detail?.plugins ?? [{ ...app, own: true, active: true, selected: true }]
}
const mockHistorySeed = projectHistory(mockHistory, mockShell)

function App() {
  const isElectron = Boolean(bridge)
  const [liveShell, setLiveShell] = useState<ShellState>(emptyLiveShell)
  const [appId, setAppId] = useState<string>()
  const [panel, show] = useState<BoardTab | 'settings'>()
  const [theme, setTheme] = useState<string>(
    isElectron ? emptyLiveShell.settings.preferences.theme : mockShell.settings.preferences.theme,
  )
  const [mockThreads, setMockThreads] = useState(initialMockThreads)
  const [mockPlugins, setMockPlugins] = useState(initialMockPlugins)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [pendingFolders, setPendingFolders] = useState<Record<string, readonly FolderRef[]>>({})
  const [edits, setEdits] = useState<Record<string, string[]>>({})
  const [history, setHistory] = useState(isElectron ? [] : mockHistorySeed)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [signature, setSignature] = useState<string>()
  const [toast, notify] = useState('')
  const [preview, toggle] = useState(false)
  const [handled, markHandled] = useState<string[]>([])
  const [submittingCardId, setSubmittingCardId] = useState<string>()
  const feed = useRef<HTMLDivElement>(null)
  const shellRef = useRef<ShellState>(liveShell)
  const historySearchSeq = useRef(0)
  shellRef.current = liveShell

  const activeShell = isElectron ? liveShell : mockShell
  const activeTheme = isElectron ? liveShell.settings.preferences.theme : theme
  const app = appId ? activeShell.board.miniapps.find(a => a.id === appId) : undefined
  const id = app?.id ?? 'bunny'
  const draft = drafts[id] ?? ''

  const messages: readonly ChatMessage[] = isElectron
    ? app
      ? (liveShell.details[app.id]?.messages ?? [])
      : liveShell.bunny.messages
    : (mockThreads[id] ?? [])

  const activePlugins: readonly PluginSelection[] = isElectron
    ? app
      ? (liveShell.details[app.id]?.plugins ?? [{ ...app, own: true, active: true, selected: true }])
      : []
    : (mockPlugins[id] ?? [])

  const pending = activeShell.cards.filter(c => c.state === 'pending' && !answers[c.id])
  const card = pending.find(c => (c.source.kind !== 'miniapp' ? !app : !app || c.source.appId === id))
  const status = isElectron
    ? app
      ? (liveShell.details[app.id]?.status ?? mockStatuses.idle)
      : liveShell.bunny.status
    : card
      ? mockStatuses.waiting
      : app
        ? mockStatuses.idle
        : mockStatuses.background
  const boardOpen = !!panel && panel !== 'settings'
  const notice = activeShell.notices.find(
    n =>
      !handled.includes(n.id) &&
      (n.target.kind !== 'request' || !answers[n.target.requestId]),
  )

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
            restoredDrafts[detailAppId] = detail.draft
          }
        }
        if (Object.keys(restoredDrafts).length > 0) {
          setDrafts(prev => {
            const next = { ...prev }
            for (const [detailAppId, draftText] of Object.entries(restoredDrafts)) {
              if (!next[detailAppId]) {
                next[detailAppId] = draftText
              }
            }
            return next
          })
        }
        void refreshHistory('')

        unsubscribe = bridge.subscribe({ afterCursor: snapshot.cursor }, event => {
          if (cancelled) return
          setLiveShell(prev => applyCoreEvent(prev, event))
          if (event.type === 'composer.draft.appended') {
            setDrafts(prev => {
              const current = prev[event.conversationId] ?? ''
              return { ...prev, [event.conversationId]: current + event.text }
            })
          }
          if (event.type === 'segment.changed') {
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
  }, [refreshHistory])

  // Inform Electron Main when switching narrow rail / expanded board / MiniApp desk layout.
  useEffect(() => {
    const mode: LayoutMode = app ? 'desk' : panel ? 'expanded' : 'narrow'
    shellHost?.setLayoutMode(mode)
  }, [app, panel])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => notify(''), 2300)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    feed.current?.scrollTo(0, feed.current.scrollHeight)
  }, [id, messages, card?.id])

  function enter(next?: MiniApp) {
    setAppId(next?.id)
    show(undefined)
    toggle(false)
    if (bridge && next) {
      void bridge.openMiniApp(next.id).catch(() => undefined)
      void bridge
        .getMiniAppDetail(next.id)
        .then(detail => {
          setLiveShell(prev => ({
            ...prev,
            details: { ...prev.details, [next.id]: detail },
          }))
          if (typeof detail.draft === 'string' && detail.draft.length > 0) {
            setDrafts(prev => (prev[next.id] ? prev : { ...prev, [next.id]: detail.draft! }))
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
        ? [{ who: m.kind === 'user' ? '你' : appNameFromState(mockShell, id), text: m.text }]
        : [],
    )
    setHistory([...clean, ...history])
    setMockThreads({ ...mockThreads, [id]: [] })
    if (app) {
      setMockPlugins({
        ...mockPlugins,
        [id]: activePlugins.map(p => ({ ...p, active: p.selected })),
      })
    }
    notify(clean.length ? '已归档原话和最终答复，翻到新的一页' : '已翻到新的一页')
  }

  function send() {
    const text = draft.trim()
    if (!text) return
    const folders = pendingFolders[id] ?? []

    if (bridge) {
      setDrafts(prev => ({ ...prev, [id]: '' }))
      setPendingFolders(prev => ({ ...prev, [id]: [] }))
      if (app) setEdits(prev => ({ ...prev, [id]: [...(prev[id] ?? []), text] }))
      const payload = { text, attachments: [], folders }
      const call = app ? bridge.chatMiniApp(app.id, payload) : bridge.wish(payload)
      void call.catch(err => {
        setDrafts(prev => ({ ...prev, [id]: text }))
        notify(err instanceof Error ? err.message : '发送失败，Core 暂不可用')
      })
      return
    }

    const at = new Date().toISOString()
    if (app) setEdits({ ...edits, [id]: [...(edits[id] ?? []), text] })
    setMockThreads({
      ...mockThreads,
      [id]: [
        ...messages,
        { kind: 'user', text, at, id: nextId(), attachments: [], folders: [] },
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
    setDrafts({ ...drafts, [id]: '' })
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
      setMockPlugins({ ...mockPlugins, [id]: nextList })
    }
  }

  function handleResolveCard(result: string, name?: string, payload?: RequestResolution) {
    if (!card) return
    if (bridge) {
      if (!payload || submittingCardId === card.id) return
      const targetCardId = card.id
      setSubmittingCardId(targetCardId)
      const action =
        payload.kind === 'permission'
          ? bridge.replyPermission(targetCardId, { reply: payload.reply })
          : bridge.answerQuestions(targetCardId, { answers: payload.answers })
      void action
        .then(() => {
          if (targetCardId === 'signature' && name) setSignature(name)
          setAnswers(prev => ({ ...prev, [targetCardId]: result }))
          notify(result)
        })
        .catch(err => notify(err instanceof Error ? err.message : '提交回复失败'))
        .finally(() => {
          setSubmittingCardId(prev => (prev === targetCardId ? undefined : prev))
        })
      return
    }

    if (card.id === 'signature' && name) setSignature(name)
    setAnswers(prev => ({ ...prev, [card.id]: result }))
    notify(result)
  }

  async function handleSettingsChange(change: SettingsChange): Promise<boolean> {
    if (!bridge) return false
    try {
      const updated = await bridge.updateSettings(change)
      setLiveShell(prev => ({ ...prev, settings: updated }))
      if (change.kind === 'set-key') notify('密钥已保存')
      else if (change.kind === 'remove-key') notify('密钥已移除')
      return true
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存设置失败')
      return false
    }
  }

  function handleDropFiles(files: readonly File[]) {
    if (shellHost && files.length > 0) {
      void shellHost
        .resolveDroppedFiles(files)
        .then(refs => {
          if (refs.length > 0) {
            setPendingFolders(prev => ({ ...prev, [id]: [...(prev[id] ?? []), ...refs] }))
            notify(`已附加 ${refs.map(r => r.name).join('、')}`)
          } else {
            const names = files.map(f => f.webkitRelativePath || f.name).filter(Boolean)
            if (names.length) {
              setDrafts(prev => ({
                ...prev,
                [id]: [prev[id] ?? '', ...names].filter(Boolean).join(' '),
              }))
            }
          }
        })
        .catch(() => undefined)
      return
    }
    const names = files.map(f => f.webkitRelativePath || f.name).filter(Boolean)
    if (names.length) {
      setDrafts(prev => ({
        ...prev,
        [id]: [prev[id] ?? '', ...names].filter(Boolean).join(' '),
      }))
    }
  }

  return (
    <main
      data-theme={activeTheme}
      className={`${app ? 'desk' : panel ? 'expanded' : ''} ${preview ? 'peek' : ''}`}
    >
      <section className="chat">
        <header>
          {app ? (
            <>
              <button className="back" onClick={() => enter()}>
                <ArrowLeft /> Bunny
              </button>
              <strong className="truncate">{app.name}</strong>
              <details key={id} className="plugins">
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
                  title={boardOpen ? '收起看板' : '展开看板'}
                  aria-pressed={boardOpen}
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
        <div className="feed" key={`feed-${id}`} ref={feed}>
          <Feed
            detail={!!app}
            messages={messages}
            enter={enter}
            answers={answers}
            board={activeShell.board}
            cards={activeShell.cards}
          />
          {card && <Request key={card.id} card={card} resolve={handleResolveCard} />}
        </div>
        <Composer
          key={`composer-${id}`}
          value={draft}
          change={value => setDrafts({ ...drafts, [id]: value })}
          send={send}
          flip={flip}
          detail={!!app}
          onDropFiles={isElectron ? handleDropFiles : undefined}
        />
      </section>
      {app ? (
        <Paper
          app={app}
          edits={edits[id] ?? []}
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
            />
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
      />
      {toast && <output role="status">{toast}</output>}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
