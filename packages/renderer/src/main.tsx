import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft, Blocks, LayoutGrid, PanelRight, Rabbit, Settings2 } from 'lucide-react'
import type { BoardTab, ChatMessage, MiniApp, PluginSelection } from '../../shared-contract/src/index'
import { mockShell as shell, mockHistory, mockStatuses } from '../../shared-contract/src/mock-data'
import { Composer, Feed, Request } from './Chat'
import { Board, Paper, Settings } from './Panels'
import './style.css'

let messageNumber = 0
const nextId = () => `local-${++messageNumber}`
const initialThreads: Record<string, readonly ChatMessage[]> = { bunny: shell.bunny.messages }
const initialPlugins: Record<string, readonly PluginSelection[]> = {}
for (const app of shell.board.miniapps) {
  const detail = shell.details[app.id]
  initialThreads[app.id] = detail?.messages ?? []
  initialPlugins[app.id] = detail?.plugins ?? [{ ...app, own: true, active: true, selected: true }]
}
const historySeed = mockHistory.map(item => ({ text: item.text, who: item.role === 'user' ? '你' :
  item.source.kind === 'bunny' ? 'Bunny' : appName(item.source.appId) }))
function appName(id: string) { return shell.board.miniapps.find(a => a.id === id)?.name ?? 'Bunny' }

function App() {
  const [app, open] = useState<MiniApp>()
  const [panel, show] = useState<BoardTab | 'settings'>()
  const [theme, setTheme] = useState<string>(shell.settings.preferences.theme)
  const [threads, setThreads] = useState(initialThreads)
  const [plugins, setPlugins] = useState(initialPlugins)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [edits, setEdits] = useState<Record<string, string[]>>({})
  const [history, archive] = useState(historySeed)
  const [answers, answer] = useState<Record<string, string>>({})
  const [signature, setSignature] = useState<string>()
  const [toast, notify] = useState('')
  const [preview, toggle] = useState(false)
  const feed = useRef<HTMLDivElement>(null)
  const id = app?.id ?? 'bunny'
  const messages = threads[id]
  const draft = drafts[id] ?? ''
  const pending = shell.cards.filter(c => c.state === 'pending' && !answers[c.id])
  const card = pending.find(c => c.source.kind !== 'miniapp' ? !app : !app || c.source.appId === id)
  const status = card ? mockStatuses.waiting : app ? mockStatuses.idle : mockStatuses.background
  const boardOpen = !!panel && panel !== 'settings'
  const [handled, markHandled] = useState<string[]>([])
  const notice = shell.notices.find(n => !handled.includes(n.id) &&
    (n.target.kind !== 'request' || !answers[n.target.requestId]))
  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => notify(''), 2300)
    return () => clearTimeout(timer)
  }, [toast])
  useEffect(() => { feed.current?.scrollTo(0, feed.current.scrollHeight) }, [id, messages, card?.id])
  function enter(next?: MiniApp) { open(next); show(undefined); toggle(false) }
  function flip() {
    const clean = messages.flatMap(m => m.kind === 'user' || (m.kind === 'assistant' && m.phase === 'final')
      ? [{ who: m.kind === 'user' ? '你' : appName(id), text: m.text }] : [])
    archive([...clean, ...history])
    setThreads({ ...threads, [id]: [] })
    if (app) setPlugins({ ...plugins, [id]: plugins[id].map(p => ({ ...p, active: p.selected })) })
    notify(clean.length ? '已归档原话和最终答复，翻到新的一页' : '已翻到新的一页')
  }
  function send() {
    const text = draft.trim()
    if (!text) return
    const at = new Date().toISOString()
    if (app) setEdits({ ...edits, [id]: [...(edits[id] ?? []), text] })
    setThreads({ ...threads, [id]: [...messages,
      { kind: 'user', text, at, id: nextId(), attachments: [], folders: [] },
      { kind: 'assistant', phase: 'final', at, id: nextId(), artifacts: [],
        text: app ? '已把这条修改意见记在预览下方。' : '愿望记下了。这是演示版，不会改动你的文件。' }] })
    setDrafts({ ...drafts, [id]: '' })
  }
  return <main data-theme={theme} className={`${app ? 'desk' : panel ? 'expanded' : ''} ${preview ? 'peek' : ''}`}>
    <section className="chat">
      <header>{app ? <>
        <button className="back" onClick={() => enter()}><ArrowLeft/> Bunny</button>
        <strong className="truncate">{app.name}</strong>
        <details key={id} className="plugins"><summary><Blocks/> 插件</summary>
          <div className="popover"><strong>临时插件</strong><p>换段生效，点击「翻篇」开始新段。</p>
            {plugins[id].map(p => <label key={p.id}><input type="checkbox" checked={p.selected} disabled={p.own}
              onChange={() => setPlugins({ ...plugins, [id]: plugins[id].map(x => x.id === p.id ? { ...x, selected: !x.selected } : x) })}/>
              {p.name}<small>{p.active ? '使用中' : '未启用'}</small></label>)}
          </div></details><button className="mobile" onClick={() => toggle(true)}>预览</button>
      </> : <>
        <span className="avatar"><Rabbit size={23}/></span><strong className="brand">Bunny</strong>
        <span className="pill">{status.label}</span>
        <nav className="ml-auto flex">
          <button title={boardOpen ? '收起看板' : '展开看板'} aria-pressed={boardOpen} onClick={() => show(boardOpen ? undefined : 'tasks')}><PanelRight/></button>
          <button title="小程序" aria-pressed={panel === 'miniapps'} onClick={() => show('miniapps')}><LayoutGrid/></button>
          <button title="设置" aria-pressed={panel === 'settings'} onClick={() => show('settings')}><Settings2/></button>
        </nav></>}</header>
      {app && notice && <button className="notice" onClick={() => {
        markHandled(previous => [...previous, notice.id])
        enter()
      }}><Rabbit/> {notice.text}<span className="ml-auto">返回 Bunny</span></button>}
      <div className="feed" key={`feed-${id}`} ref={feed}>
        <Feed detail={!!app} messages={messages} enter={enter} answers={answers} />
        {card && <Request key={card.id} card={card} resolve={(result, name) => {
          if (card.id === 'signature') setSignature(name)
          answer({ ...answers, [card.id]: result }); notify(result)
        }}/>}
      </div>
      <Composer key={`composer-${id}`} value={draft} change={value => setDrafts({ ...drafts, [id]: value })} send={send} flip={flip} detail={!!app}/>
    </section>
    {app ? <Paper app={app} edits={edits[id] ?? []} signature={signature} back={() => toggle(false)}/> : <>
      {panel && panel !== 'settings' && <Board tab={panel} show={show} enter={enter} history={history} decision={answers.replace}/>}
    </>}
    <Settings visible={panel === 'settings'} close={() => show(undefined)} theme={theme} setTheme={setTheme}/>
    {toast && <output role="status">{toast}</output>}
  </main>
}
createRoot(document.getElementById('root')!).render(<App/>)
