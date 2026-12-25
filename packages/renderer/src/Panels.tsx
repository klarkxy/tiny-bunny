import { useState } from 'react'
import { Calendar, ChevronRight, FileText, Flower2, History, Images, Paintbrush, Sheet, X } from 'lucide-react'
import type { Board as BoardData, BoardTab, MiniApp, Settings as SettingsData, SettingsChange } from '@tiny-bunny/shared-contract'
import { mockBoard, mockSettings } from '@tiny-bunny/shared-contract/mock-data'
import { Progress } from './Chat'

const tabs = { tasks: '正在做', library: '抽屉', miniapps: '小程序' }
const icons = [FileText, Sheet, Paintbrush, Calendar, Images]
export function Board({ tab, show, enter, history, decision, board = mockBoard, onSearch }: {
  tab: BoardTab; show: (tab?: BoardTab) => void; enter: (app: MiniApp) => void
  history: { who: string; text: string }[]; decision?: string
  board?: BoardData; onSearch?: (query: string) => void
}) {
  const [query, search] = useState('')
  const term = query.trim().toLowerCase()
  const results = onSearch ? history : history.filter(item => item.text.toLowerCase().includes(term))
  return <aside>
    <header>{(Object.keys(tabs) as BoardTab[]).map(t => <button key={t} aria-pressed={tab === t} onClick={() => show(t)}>{tabs[t]}</button>)}
      <button className="ml-auto" title="收起" onClick={() => show()}><X/></button></header>
    <div className="pages">
      {tab === 'tasks' && board.tasks.map(task => task.progress ? <Progress key={task.id} task={task}/> :
        <div className="row" key={task.id}><i data-state={task.id === 'costs' && decision ? 'completed' : task.state}/>
          <div><strong>{task.title}</strong><p>{task.id === 'costs' && decision ? decision : task.label}</p></div>
          <small className="ml-auto">{task.updatedAt.slice(11,16)}</small></div>)}
      {tab === 'library' && board.library.map(item => {
        const app = board.miniapps.find(a => a.id === item.appId)
        const body = <>{item.kind === 'table' ? <Sheet/> : <FileText/>}<div><strong>{item.title}</strong><p>{item.summary}</p></div></>
        return app ? <button className="row" key={item.id} onClick={() => enter(app)}>{body}<ChevronRight className="ml-auto"/></button>
          : <details key={item.id}><summary className="row">{body}<ChevronRight className="ml-auto"/></summary><p>确认摊位、联系摊主、定物料、核报价、排班、分工、布场、检查入口。</p></details>
      })}
      {tab === 'miniapps' && board.miniapps.map((app, index) => {
        const Icon = icons[index] ?? FileText
        return <button className="row" key={app.id} onClick={() => enter(app)}><span className="avatar"><Icon/></span>
          <div><strong>{app.name}</strong><p>{app.errorMessage ?? app.purpose}</p></div><ChevronRight className="ml-auto"/></button>
      })}
      <details className="history"><summary><History/>历史<ChevronRight className="ml-auto"/></summary>
        <input type="search" placeholder="搜索原话和最终答复" value={query} onChange={e => { search(e.target.value); onSearch?.(e.target.value) }}/>
        {results.length ? results.map((item, i) => <p key={i}><b>{item.who}</b>　{item.text}</p>) : <p>没找到，换个词试试。</p>}
      </details>
    </div>
  </aside>
}

const roles = { bunny: 'Bunny · 对话', planner: 'Planner · 规划', worker: 'Worker · 执行', detail: '小程序 · 细节' }
export function Settings({ visible, close, theme, setTheme, settings = mockSettings, onChange, live = false }: {
  visible: boolean; close: () => void; theme: string; setTheme: (theme: string) => void
  settings?: SettingsData; onChange?: (change: SettingsChange) => void; live?: boolean
}) {
  const [access, grant] = useState(true)
  const provider = settings.models.providers[0]
  const [configured, configure] = useState(provider?.keyConfigured ?? false)
  const [worker, select] = useState(settings.models.roles.worker.modelId)
  const keyConfigured = live ? (provider?.keyConfigured ?? false) : configured
  const workerModel = live ? settings.models.roles.worker.modelId : worker
  const folders = live ? settings.files.folders : (access ? settings.files.folders : [])
  return <aside hidden={!visible}>
    <header><strong>设置</strong><small>{live ? '本地生效 · 无遥测' : '仅本次预览有效'}</small><button className="ml-auto" title="关闭设置" onClick={close}><X/></button></header>
    <div className="pages settings">
      <section><h3>模型与密钥</h3>
        {provider ? <><div className="setting-action">{provider.name} · 自备密钥<button className="link ml-auto" onClick={() => {
          if (live && onChange) {
            if (keyConfigured) onChange({ kind: 'remove-key', providerId: provider.id })
          } else {
            configure(!configured)
          }
        }}>{keyConfigured ? (live ? '移除密钥' : '移除示例密钥') : (live ? '未配置' : '使用示例密钥')}</button></div>
        {(Object.keys(roles) as (keyof typeof roles)[]).map(k => <label key={k}>{roles[k]}
          <select value={k === 'detail' ? (settings.models.roles.detail.inheritWorker ? 'inherit' : settings.models.roles.detail.model.modelId) : settings.models.roles[k].modelId}
            onChange={e => {
              const next = e.target.value
              if (k === 'worker') select(next)
              if (onChange) {
                const nextRoles = { ...settings.models.roles }
                if (k === 'detail') {
                  nextRoles.detail = next === 'inherit' ? { inheritWorker: true } : { inheritWorker: false, model: { providerId: provider.id, modelId: next } }
                } else {
                  nextRoles[k] = { providerId: provider.id, modelId: next }
                }
                onChange({ kind: 'models', roles: nextRoles })
              }
            }}>
            {k === 'detail' && <option value="inherit">跟随 Worker（{workerModel}）</option>}
            {provider.models.map(name => <option key={name}>{name}</option>)}
          </select></label>)}</> : <p>尚未配置服务</p>}
      </section>
      <section><h3>小程序与插件连接</h3>{settings.connections.map(c => <label key={c.id}>{c.name}<input className="ml-auto" type="checkbox"
        checked={live ? c.enabled : undefined} defaultChecked={live ? undefined : c.enabled}
        onChange={e => onChange?.({ kind: 'connection', id: c.id, enabled: e.target.checked })}/></label>)}</section>
      <section><h3>访问中的文件夹</h3>{folders.length ? folders.map(f => <div className="setting-action" key={f.folder.id}>{f.folder.name}<small>{f.grantedAt.slice(0,10)} 授权</small>
        <button className="link ml-auto" onClick={() => { if (live && onChange) onChange({ kind: 'revoke-folder', folderId: f.folder.id }); else grant(false) }}>撤销</button></div>) : <p>没有已授权的文件夹。</p>}</section>
      <section><h3>外观、运行与数据</h3><label>外观<select value={theme} onChange={e => {
        const nextTheme = e.target.value as SettingsData['preferences']['theme']
        setTheme(nextTheme)
        onChange?.({ kind: 'preferences', preferences: { theme: nextTheme, keepInTray: settings.preferences.keepInTray } })
      }}><option value="system">跟随系统</option><option value="light">暖白</option><option value="dark">夜梅</option></select></label>
        <label>关窗后常驻托盘<input className="ml-auto" type="checkbox"
          checked={live ? settings.preferences.keepInTray : undefined} defaultChecked={live ? undefined : settings.preferences.keepInTray}
          onChange={e => onChange?.({ kind: 'preferences', preferences: { theme: settings.preferences.theme, keepInTray: e.target.checked } })}/></label>
        <p>无遥测。历史只保留你的原话和最终答复。</p></section>
    </div>
  </aside>
}

export function Paper({ app, edits, signature, back, board = mockBoard }: { app: MiniApp; edits: string[]; signature?: string; back: () => void; board?: BoardData }) {
  const item = board.library.find(i => i.appId === app.id)
  return <aside className="paper">
    <header><button className="mobile" onClick={back}>返回对话</button><strong>{item?.title ?? app.name}</strong><small className="ml-auto">预览</small></header>
    <div className="pages"><article>
      {app.id === 'notes' ? <><Flower2 size={40}/><h1>春日市集</h1><h2>给摊主的一封邀请函</h2>
        <p>春天来了，要不要一起摆个摊？</p><p>我们在河边的草坪上留了一排小摊位。带上你的手作、花束，或者刚出炉的面包，和老朋友一起过个慢悠悠的周末吧。</p>
        <p>请在 3 月 20 日前告诉我们你的摊位名和想带来的东西。</p><p className="text-right">{signature || '春日市集筹备组'}</p></>
        : app.id === 'sheets' ? <><h2>场地与物料预算表</h2><table><tbody>{[['场地','1,200'],['物料','360'],['实际支出','1,560'],['可退押金','500']].map(([name, cost]) => <tr key={name}><th>{name}</th><td>¥ {cost}</td></tr>)}</tbody></table></>
        : <><h2>{app.name}</h2><p>{app.purpose}。在对话里写下第一条想法。</p></>}
      {edits.map((text, index) => <blockquote key={index}>{text}</blockquote>)}
    </article></div>
  </aside>
}
