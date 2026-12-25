import { useRef, useState } from 'react'
import { ArrowUp, BookOpen, Check, ChevronRight, FileText, Folder, Paperclip, ShieldCheck } from 'lucide-react'
import type { Answer, Board, ChatMessage, InlineCard, MiniApp, PermissionReply, Task } from '@tiny-bunny/shared-contract'
import { mockBoard, mockCards } from '@tiny-bunny/shared-contract/mock-data'

export function Progress({ task }: { task: Task }) {
  const p = task.progress
  return <details className="progress-card">
    <summary><div className="flex items-center gap-2"><strong>{task.title}</strong>
      {p && <small className="ml-auto">{p.done} / {p.total} {p.unit}</small>}<ChevronRight/></div>
      <p>{task.label}</p>{p && <progress aria-label={task.title} value={p.done} max={p.total}/>}</summary>
    <ol><li><Check/> 已读入印刷报价</li><li><Check/> 已统一印量和计价单位</li><li>{task.label}</li></ol>
  </details>
}

export function Feed({ messages, enter, answers, detail, board = mockBoard, cards = mockCards }: {
  detail: boolean; messages: readonly ChatMessage[]; enter: (app: MiniApp) => void; answers: Record<string, string>
  board?: Board; cards?: readonly InlineCard[]
}) {
  if (!messages.length) return <p className="empty">新的一页，想从哪里开始？</p>
  return messages.map(m => {
    switch (m.kind) {
      case 'user': return <div key={m.id} className="bubble">{m.text}
        {(m.attachments.length + m.folders.length > 0) && <div className="mt-2 flex flex-wrap gap-3">
          {m.attachments.map(f => <small key={f.id}><FileText/>{f.name}</small>)}
          {m.folders.map(f => <small key={f.id}><Folder/>{f.name}</small>)}</div>}</div>
      case 'assistant': return <div key={m.id} className="reply">{m.text}
        {!detail && m.artifacts.map(a => {
          const item = board.library.find(i => i.id === a.id)
          const app = board.miniapps.find(i => i.id === item?.appId)
          return app && <button className="link mt-2" key={a.id} onClick={() => enter(app)}><FileText/>用{app.name}继续施工<ChevronRight/></button>
        })}</div>
      case 'progress': {
        const task = board.tasks.find(t => t.id === m.taskId)
        return task && <Progress key={m.id} task={task}/>
      }
      case 'request': {
        const card = cards.find(c => c.id === m.requestId)
        const result = answers[m.requestId] ?? (card?.state === 'answered' && card.id === 'audience' ? '邀请对象：摊主' : '')
        return result && <small key={m.id}><Check/>{result}</small>
      }
      case 'notice': return <p key={m.id}>{m.text}</p>
      case 'turn-over': return null
    }
  })
}

export type RequestResolution =
  | { kind: 'permission'; reply: PermissionReply }
  | { kind: 'question'; answers: readonly Answer[] }

export function Request({ card, resolve }: {
  card: InlineCard; resolve: (value: string, name?: string, payload?: RequestResolution) => void
}) {
  const [error, setError] = useState('')
  return <article className="request">
    <small><ShieldCheck/>{card.requester} · {card.target}</small><h3>{card.action}</h3>
    {card.reason && <p>{card.reason}</p>}
    {card.kind === 'permission' ? <div className="actions">
      <button onClick={() => resolve('已保留原表', undefined, { kind: 'permission', reply: 'deny' })}>保留原表</button>
      <button className="primary" onClick={() => resolve('已同意本次替换', undefined, { kind: 'permission', reply: 'allow-once' })}>仅允许这次</button>
    </div> : <form onChange={() => setError('')} onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      const missing = card.questions.find(q => q.kind === 'multiple' && q.required && !data.has(q.id))
      if (missing) {
        setError(`「${missing.prompt}」请至少选择一项。`)
        return
      }
      const structured: Answer[] = []
      for (const q of card.questions) {
        if (q.kind === 'text') {
          structured.push({ questionId: q.id, kind: 'text', text: String(data.get(q.id) ?? '').trim() })
        } else if (q.kind === 'single') {
          const pickedLabel = String(data.get(q.id) ?? '').trim()
          const matched = q.options.find(o => o.label === pickedLabel || o.id === pickedLabel)
          if (matched) structured.push({ questionId: q.id, kind: 'single', optionId: matched.id })
        } else {
          const pickedLabels = data.getAll(q.id).map(String).map(s => s.trim()).filter(Boolean)
          const optionIds = pickedLabels
            .map(label => q.options.find(o => o.label === label || o.id === label)?.id)
            .filter((x): x is string => Boolean(x))
          structured.push({ questionId: q.id, kind: 'multiple', optionIds })
        }
      }
      const values = card.questions.flatMap(q => data.getAll(q.id).map(String).map(s => s.trim()).filter(Boolean))
      resolve(values.join('、') || '已提交', String(data.get('name') ?? '').trim(), { kind: 'question', answers: structured })
    }}>
      {card.questions.map(q => <fieldset key={q.id}><legend>{q.prompt}{q.required ? '' : '（选填）'}</legend>
        {q.kind === 'text' ? <input name={q.id} placeholder={q.placeholder} required={q.required}/> :
          q.options.map(o => <label key={o.id}><input type={q.kind === 'single' ? 'radio' : 'checkbox'} name={q.id} value={o.label}
            required={q.kind === 'single' && q.required}/>{o.label}</label>)}
      </fieldset>)}
      {error && <p role="alert">{error}</p>}
      <div className="actions"><button className="primary" type="submit">提交</button></div>
    </form>}
  </article>
}

export function Composer({ value, change, send, flip, detail, onDropFiles }: {
  value: string; change: (value: string) => void; send: () => void; flip: () => void; detail: boolean
  onDropFiles?: (files: readonly File[]) => void
}) {
  const [drag, highlight] = useState(false)
  const files = useRef<HTMLInputElement>(null)
  const add = (list: FileList) => change([value, ...Array.from(list, f => f.webkitRelativePath || f.name)].filter(Boolean).join(' '))
  return <footer onDragOver={e => { e.preventDefault(); highlight(true) }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) highlight(false) }}
    onDrop={e => { e.preventDefault(); highlight(false); if (onDropFiles) onDropFiles(Array.from(e.dataTransfer.files)); else add(e.dataTransfer.files) }}>
    <div className={`composer ${drag ? 'drag' : ''}`}>
      <textarea rows={2} aria-label="输入消息" placeholder={detail ? '想改哪里？' : '说说你的愿望，或拖入文件和文件夹…'} value={value}
        onChange={e => change(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() }
        }}/>
      <div className="flex items-center"><input type="file" multiple hidden ref={files} onChange={e => {
        if (e.target.files) add(e.target.files); e.target.value = ''
      }}/><button title="添加文件" onClick={() => files.current?.click()}><Paperclip/></button>
      <button onClick={flip}><BookOpen/>翻篇</button>
      <button className="primary ml-auto" title="发送" disabled={!value.trim()} onClick={send}><ArrowUp/></button></div>
    </div>
  </footer>
}
