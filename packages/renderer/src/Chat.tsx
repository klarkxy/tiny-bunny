import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileText,
  Film,
  Folder,
  Image,
  ListOrdered,
  Minimize2,
  Paperclip,
  Pencil,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import type {
  Answer,
  AttachmentRef,
  Board,
  ChatMessage,
  CliPermissionDecision,
  CliSlashCommand,
  CompactionResult,
  DeliveryMode,
  FolderRef,
  InlineCard,
  MiniApp,
  PermissionReply,
  QueuedMessage,
  Task,
  TurnOverConfirmation,
  TurnOverResult,
} from '@tiny-bunny/shared-contract'
import { mockBoard, mockCards } from '@tiny-bunny/shared-contract/mock-data'
import {
  ActionMenu,
  ActionMenuGroup,
  FormField,
  IconButton,
  InlineConfirm,
  LiveRegion,
  useComboBox,
} from './a11y'
import {
  SlashMenu,
  filterSlashCommands,
  findSlashCommandByToken,
  normalizeCommandName,
  parseSlashDraft,
} from './SlashMenu'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function attachmentKindLabel(kind: AttachmentRef['kind']): string {
  switch (kind) {
    case 'image':
      return '图片'
    case 'video':
      return '视频'
    case 'file':
      return '文件'
  }
}

function AttachmentIcon({ kind }: { kind: AttachmentRef['kind'] }) {
  if (kind === 'image') return <Image size={14} />
  if (kind === 'video') return <Film size={14} />
  return <FileText size={14} />
}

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
      case 'user': {
        type DisplayAttachment =
          | AttachmentRef
          | { id: string; name: string; kind: 'file' | 'image'; sizeBytes?: number }
        const refById = new Map<string, AttachmentRef>()
        for (const ref of m.attachmentRefs ?? []) {
          refById.set(ref.id, ref)
        }
        const merged: DisplayAttachment[] = []
        const seenIds = new Set<string>()
        for (const legacy of m.attachments) {
          seenIds.add(legacy.id)
          merged.push(refById.get(legacy.id) ?? legacy)
        }
        for (const ref of m.attachmentRefs ?? []) {
          if (!seenIds.has(ref.id)) {
            seenIds.add(ref.id)
            merged.push(ref)
          }
        }
        return <div key={m.id} className="bubble">{m.text}
          {(merged.length + m.folders.length > 0) && <div className="mt-2 flex flex-wrap gap-2">
            {merged.map(f => <small key={f.id} className="bubble-chip">
              <AttachmentIcon kind={f.kind}/>
              <span className="truncate">{f.name}</span>
              {typeof f.sizeBytes === 'number' && <span className="chip-meta">{formatBytes(f.sizeBytes)}</span>}
            </small>)}
            {m.folders.map(f => <small key={f.id} className="bubble-chip bubble-chip-folder">
              <Folder size={14}/>@{f.name}
            </small>)}
          </div>}
        </div>
      }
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
  | { kind: 'permission'; reply: PermissionReply; decision?: CliPermissionDecision }
  | { kind: 'question'; answers: readonly Answer[] }

export function Request({
  card,
  resolve,
  allowAlwaysSupported = false,
  submitting = false,
}: {
  card: InlineCard
  resolve: (value: string, name?: string, payload?: RequestResolution) => void
  allowAlwaysSupported?: boolean
  submitting?: boolean
}) {
  const [error, setError] = useState('')
  const denyLabel = card.id === 'replace' ? '保留原表' : '拒绝'
  const denyResult = card.id === 'replace' ? '已保留原表' : '已拒绝本次请求'
  const allowOnceResult = card.id === 'replace' ? '已同意本次替换' : '已仅允许这次'
  return <article className="request">
    <small><ShieldCheck aria-hidden="true"/>{card.requester} · {card.target}</small><h2>{card.action}</h2>
    {card.reason && <p>{card.reason}</p>}
    {card.kind === 'permission' ? <div className="actions">
      <button
        type="button"
        disabled={submitting}
        onClick={() =>
          resolve(denyResult, undefined, { kind: 'permission', reply: 'deny', decision: 'deny' })
        }
      >{denyLabel}</button>
      {allowAlwaysSupported && (
        <button
          type="button"
          disabled={submitting}
          onClick={() =>
            resolve('已设为始终允许', undefined, {
              kind: 'permission',
              reply: 'allow-once',
              decision: 'allowAlways',
            })
          }
        >始终允许</button>
      )}
      <button
        type="button"
        className="primary"
        disabled={submitting}
        onClick={() =>
          resolve(allowOnceResult, undefined, {
            kind: 'permission',
            reply: 'allow-once',
            decision: 'allowOnce',
          })
        }
      >仅允许这次</button>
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
        {q.kind === 'text' ? (
          <FormField label={q.prompt} hiddenLabel hint={q.placeholder}>
            {fieldProps => (
              <input
                {...fieldProps}
                name={q.id}
                placeholder={q.placeholder}
                required={q.required}
              />
            )}
          </FormField>
        ) : (
          q.options.map(o => <label key={o.id}><input type={q.kind === 'single' ? 'radio' : 'checkbox'} name={q.id} value={o.label}
            required={q.kind === 'single' && q.required}/>{o.label}</label>)
        )}
      </fieldset>)}
      <LiveRegion politeness="assertive" role="alert">
        {error ? <p>{error}</p> : null}
      </LiveRegion>
      <div className="actions"><button className="primary" type="submit">提交</button></div>
    </form>}
  </article>
}

export interface ComposerProps {
  value: string
  change: (value: string) => void
  send: (mode?: DeliveryMode) => void
  flip: () => void
  detail: boolean
  onDropFiles?: (files: readonly File[]) => void
  allowAttachmentOnlySend?: boolean
  busy?: boolean
  deliveryMode?: 'steer' | 'enqueue'
  onDeliveryModeChange?: (mode: 'steer' | 'enqueue') => void
  queue?: readonly QueuedMessage[]
  onEditQueued?: (messageId: string, text: string) => Promise<boolean> | boolean
  onReorderQueued?: (messageIds: readonly string[]) => Promise<void> | void
  onDeleteQueued?: (messageId: string) => Promise<void> | void
  attachments?: readonly AttachmentRef[]
  folders?: readonly FolderRef[]
  onPickAttachments?: () => void
  onRemoveAttachment?: (attachmentId: string) => void
  onRemoveFolder?: (folderId: string) => void
  runningTasks?: readonly Task[]
  onStopCurrent?: () => void
  onStopTask?: (taskId: string) => void
  onStopAll?: () => void
  onCompact?: (customInstructions?: string) => Promise<CompactionResult | void> | void
  activeSegmentId?: string
  turnOverConfirmation?: TurnOverConfirmation
  onPrepareTurnOver?: () => Promise<TurnOverConfirmation | undefined>
  onConfirmTurnOver?: (
    confirmation: TurnOverConfirmation,
  ) => Promise<TurnOverResult | void> | void
  onCancelTurnOver?: () => void
  turnOverError?: string
  onDismissTurnOverError?: () => void
  slashCommands?: readonly CliSlashCommand[]
  slashCommandsLoading?: boolean
  slashCommandsReady?: boolean
  onSlashMenuOpen?: () => void
  onExecuteSlashCommand?: (
    command: CliSlashCommand,
    args: string,
  ) => Promise<void> | void
  onUnmatchedSlashCommand?: (token: string, args: string) => Promise<void> | void
}

export function Composer({
  value,
  change,
  send,
  flip,
  detail,
  onDropFiles,
  allowAttachmentOnlySend = true,
  busy = false,
  deliveryMode = 'enqueue',
  onDeliveryModeChange,
  queue = [],
  onEditQueued,
  onReorderQueued,
  onDeleteQueued,
  attachments = [],
  folders = [],
  onPickAttachments,
  onRemoveAttachment,
  onRemoveFolder,
  runningTasks = [],
  onStopCurrent,
  onStopTask,
  onStopAll,
  onCompact,
  activeSegmentId,
  turnOverConfirmation,
  onPrepareTurnOver,
  onConfirmTurnOver,
  onCancelTurnOver,
  turnOverError,
  onDismissTurnOverError,
  slashCommands = [],
  slashCommandsLoading = false,
  slashCommandsReady = true,
  onSlashMenuOpen,
  onExecuteSlashCommand,
  onUnmatchedSlashCommand,
}: ComposerProps) {
  const [drag, highlight] = useState(false)
  const [queueOpen, setQueueOpen] = useState(false)
  const [editingQueueId, setEditingQueueId] = useState<string>()
  const [editingQueueText, setEditingQueueText] = useState('')
  const [busyQueueId, setBusyQueueId] = useState<string>()
  const [stopMenuOpen, setStopMenuOpen] = useState(false)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashIndex, setSlashIndex] = useState(0)
  const [inlinePanel, setInlinePanel] = useState<'compact' | 'turnover' | null>(null)
  const [compactNote, setCompactNote] = useState('')
  const [compacting, setCompacting] = useState(false)
  const [preparingTurnOver, setPreparingTurnOver] = useState(false)
  const [turningOver, setTurningOver] = useState(false)

  const files = useRef<HTMLInputElement>(null)
  const panelOpSeqRef = useRef(0)
  const editingQueueIdRef = useRef<string | undefined>(editingQueueId)
  editingQueueIdRef.current = editingQueueId
  const onCancelTurnOverRef = useRef(onCancelTurnOver)
  onCancelTurnOverRef.current = onCancelTurnOver

  const parsedSlash = onExecuteSlashCommand ? parseSlashDraft(value) : null
  const slashMenuOpen = Boolean(parsedSlash && parsedSlash.mode === 'menu' && !slashDismissed)
  const filteredSlashCommands = slashMenuOpen
    ? filterSlashCommands(slashCommands, parsedSlash!.commandToken)
    : []
  const activeSlashIndex =
    filteredSlashCommands.length > 0
      ? Math.min(slashIndex, filteredSlashCommands.length - 1)
      : 0
  const comboBox = useComboBox({
    open: slashMenuOpen,
    activeOptionKey: filteredSlashCommands[activeSlashIndex]?.id,
  })
  const slashOpenWasRef = useRef(false)

  useEffect(() => {
    if (!parsedSlash) {
      setSlashDismissed(false)
      setSlashIndex(0)
    } else {
      setSlashIndex(0)
    }
  }, [parsedSlash?.commandToken, parsedSlash?.mode])

  useEffect(() => {
    if (slashMenuOpen && !slashOpenWasRef.current) {
      onSlashMenuOpen?.()
    }
    slashOpenWasRef.current = slashMenuOpen
  }, [slashMenuOpen, onSlashMenuOpen])

  const canSend = value.trim().length > 0 || (allowAttachmentOnlySend && attachments.length > 0)
  const canStop =
    (busy || runningTasks.length > 0) && Boolean(onStopCurrent || onStopTask || onStopAll)
  const lifecycleBusy = compacting || preparingTurnOver || turningOver
  const anyQueueBusy = Boolean(busyQueueId)

  const validTurnOverConfirmation =
    turnOverConfirmation &&
    (!activeSegmentId || turnOverConfirmation.segmentId === activeSegmentId)
      ? turnOverConfirmation
      : undefined

  useEffect(() => {
    if (!canStop && stopMenuOpen) setStopMenuOpen(false)
  }, [canStop, stopMenuOpen])

  useEffect(() => {
    if (inlinePanel !== 'turnover') return
    if (!validTurnOverConfirmation) {
      setInlinePanel(null)
      return
    }
    const expiresMs = Date.parse(validTurnOverConfirmation.expiresAt)
    if (!Number.isFinite(expiresMs)) return
    const remaining = expiresMs - Date.now()
    if (remaining <= 0) {
      setInlinePanel(null)
      onCancelTurnOverRef.current?.()
      return
    }
    const timer = window.setTimeout(() => {
      setInlinePanel(prev => (prev === 'turnover' ? null : prev))
      onCancelTurnOverRef.current?.()
    }, remaining)
    return () => window.clearTimeout(timer)
  }, [inlinePanel, validTurnOverConfirmation])

  useEffect(() => {
    if (queue.length === 0) {
      setQueueOpen(false)
      if (!busyQueueId) {
        setEditingQueueId(undefined)
        setEditingQueueText('')
      }
    }
  }, [queue.length, busyQueueId])

  const add = (list: FileList) =>
    change([value, ...Array.from(list, f => f.webkitRelativePath || f.name)].filter(Boolean).join(' '))

  const triggerSend = () => {
    if (!canSend) return
    if (onExecuteSlashCommand && parsedSlash) {
      const exact = findSlashCommandByToken(slashCommands, parsedSlash.commandToken)
      if (exact) {
        setSlashDismissed(false)
        void onExecuteSlashCommand(exact, parsedSlash.args)
        return
      }
      const normalizedToken = normalizeCommandName(parsedSlash.commandToken)
      const isDirectSideCommand = normalizedToken === 'btw' || normalizedToken === 'side'
      if (isDirectSideCommand || !slashCommandsReady || slashCommandsLoading) {
        setSlashDismissed(false)
        void onUnmatchedSlashCommand?.(parsedSlash.commandToken, parsedSlash.args)
        return
      }
    }
    send(busy ? deliveryMode : 'send')
  }

  const handleSelectSlashCommand = (cmd: CliSlashCommand) => {
    setSlashDismissed(false)
    if (!onExecuteSlashCommand) return
    const normalized = normalizeCommandName(cmd.name)
    if (cmd.availability === 'available' && normalized === 'btw') {
      change(`/${normalized} `)
      return
    }
    void onExecuteSlashCommand(cmd, '')
  }

  function closeInlinePanel() {
    if (lifecycleBusy) return
    panelOpSeqRef.current += 1
    if (inlinePanel === 'turnover') {
      onCancelTurnOver?.()
    }
    setInlinePanel(null)
  }

  function toggleCompactPanel() {
    if (lifecycleBusy) return
    panelOpSeqRef.current += 1
    if (inlinePanel === 'turnover') {
      onCancelTurnOver?.()
    }
    setInlinePanel(prev => (prev === 'compact' ? null : 'compact'))
  }

  async function submitCompact() {
    if (!onCompact || lifecycleBusy) return
    const opSeq = ++panelOpSeqRef.current
    setCompacting(true)
    try {
      await onCompact(compactNote.trim() || undefined)
      if (opSeq === panelOpSeqRef.current) {
        setCompactNote('')
        setInlinePanel(null)
      }
    } finally {
      setCompacting(false)
    }
  }

  async function openTurnOverConfirm() {
    if (!onConfirmTurnOver || !onPrepareTurnOver) {
      flip()
      return
    }
    if (lifecycleBusy) return
    if (inlinePanel === 'turnover') {
      closeInlinePanel()
      return
    }
    const opSeq = ++panelOpSeqRef.current
    setPreparingTurnOver(true)
    try {
      const confirmation = await onPrepareTurnOver()
      if (opSeq === panelOpSeqRef.current && confirmation) {
        setInlinePanel('turnover')
      }
    } finally {
      setPreparingTurnOver(false)
    }
  }

  async function submitTurnOver() {
    if (!onConfirmTurnOver || lifecycleBusy) return
    const bound = validTurnOverConfirmation
    if (!bound) {
      setInlinePanel(null)
      onCancelTurnOver?.()
      return
    }
    const opSeq = ++panelOpSeqRef.current
    setTurningOver(true)
    try {
      await onConfirmTurnOver(bound)
      if (opSeq === panelOpSeqRef.current) {
        setInlinePanel(null)
      }
    } finally {
      setTurningOver(false)
    }
  }

  async function moveQueueItem(index: number, delta: -1 | 1) {
    if (!onReorderQueued || anyQueueBusy) return
    const nextIndex = index + delta
    if (nextIndex < 0 || nextIndex >= queue.length) return
    const item = queue[index]
    if (!item) return
    const ids = queue.map(entry => entry.id)
    const [moved] = ids.splice(index, 1)
    if (!moved) return
    ids.splice(nextIndex, 0, moved)
    setBusyQueueId(item.id)
    try {
      await onReorderQueued(ids)
    } finally {
      setBusyQueueId(undefined)
    }
  }

  async function saveQueueEdit(messageId: string) {
    if (!onEditQueued || anyQueueBusy) return
    const trimmed = editingQueueText.trim()
    if (!trimmed) return
    setBusyQueueId(messageId)
    try {
      const saved = await onEditQueued(messageId, trimmed)
      if (saved && editingQueueIdRef.current === messageId) {
        setEditingQueueId(undefined)
        setEditingQueueText('')
      }
    } finally {
      setBusyQueueId(undefined)
    }
  }

  async function removeQueueItem(messageId: string) {
    if (!onDeleteQueued || anyQueueBusy) return
    setBusyQueueId(messageId)
    try {
      await onDeleteQueued(messageId)
      if (editingQueueIdRef.current === messageId) {
        setEditingQueueId(undefined)
        setEditingQueueText('')
      }
    } finally {
      setBusyQueueId(undefined)
    }
  }

  const headQueued = queue[0]

  return (
    <footer
      onDragOver={e => {
        e.preventDefault()
        highlight(true)
      }}
      onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) highlight(false)
      }}
      onDrop={e => {
        e.preventDefault()
        highlight(false)
        if (onDropFiles) onDropFiles(Array.from(e.dataTransfer.files))
        else add(e.dataTransfer.files)
      }}
    >
      <LiveRegion
        politeness="assertive"
        role="alert"
        className={turnOverError ? 'composer-alert' : undefined}
      >
        {turnOverError ? (
          <>
            <span>{turnOverError}</span>
            {onDismissTurnOverError && (
              <IconButton
                className="icon-xs"
                label="关闭翻篇错误提示"
                icon={<X size={13} />}
                onClick={onDismissTurnOverError}
              />
            )}
          </>
        ) : null}
      </LiveRegion>

      {queue.length > 0 && (
        <div className="queue-strip">
          <button
            type="button"
            className="queue-strip-toggle"
            aria-expanded={queueOpen}
            onClick={() => setQueueOpen(open => !open)}
          >
            <ListOrdered size={14} />
            <strong>排队中（{queue.length}）</strong>
            {!queueOpen && headQueued && (
              <span className="queue-preview truncate">
                {headQueued.text ||
                  (headQueued.attachments.length > 0
                    ? `${headQueued.attachments.length} 个附件`
                    : `${headQueued.folders.length} 个文件夹`)}
              </span>
            )}
            <span className="ml-auto flex items-center">
              {queueOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            </span>
          </button>
          {queueOpen && (
            <ul className="queue-list">
              {queue.map((item, idx) => {
                const isEditing = editingQueueId === item.id
                const metaParts: string[] = []
                if (item.attachments.length > 0) metaParts.push(`${item.attachments.length} 附件`)
                if (item.folders.length > 0) metaParts.push(`${item.folders.length} 文件夹`)
                return (
                  <li key={item.id} className="queue-item">
                    <span className="queue-index">{idx + 1}</span>
                    {isEditing ? (
                      <InlineConfirm
                        label={`编辑第 ${idx + 1} 条排队消息`}
                        className="queue-edit-row"
                        onCancel={() => {
                          if (!anyQueueBusy) {
                            setEditingQueueId(undefined)
                            setEditingQueueText('')
                          }
                        }}
                      >
                        <textarea
                          rows={2}
                          className="composer-input resize-none leading-snug"
                          aria-label={`编辑第 ${idx + 1} 条排队消息`}
                          value={editingQueueText}
                          disabled={anyQueueBusy}
                          onChange={e => setEditingQueueText(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                              e.preventDefault()
                              void saveQueueEdit(item.id)
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="mini-btn primary-soft"
                          disabled={anyQueueBusy || !editingQueueText.trim()}
                          onClick={() => void saveQueueEdit(item.id)}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          disabled={anyQueueBusy}
                          onClick={() => {
                            setEditingQueueId(undefined)
                            setEditingQueueText('')
                          }}
                        >
                          取消
                        </button>
                      </InlineConfirm>
                    ) : (
                      <>
                        <span className="queue-text truncate" title={item.text}>
                          {item.text || '（仅附件或文件夹）'}
                          {metaParts.length > 0 && (
                            <small className="queue-meta"> · {metaParts.join(' / ')}</small>
                          )}
                        </span>
                        <span className="queue-actions">
                          {onReorderQueued && (
                            <>
                              <IconButton
                                className="icon-xs"
                                title="上移"
                                label={`上移第 ${idx + 1} 条排队消息：${(item.text || '仅附件或文件夹').slice(0, 24)}`}
                                icon={<ArrowUp size={13} />}
                                disabled={anyQueueBusy || idx === 0}
                                onClick={() => void moveQueueItem(idx, -1)}
                              />
                              <IconButton
                                className="icon-xs"
                                title="下移"
                                label={`下移第 ${idx + 1} 条排队消息：${(item.text || '仅附件或文件夹').slice(0, 24)}`}
                                icon={<ArrowDown size={13} />}
                                disabled={anyQueueBusy || idx === queue.length - 1}
                                onClick={() => void moveQueueItem(idx, 1)}
                              />
                            </>
                          )}
                          {onEditQueued && (
                            <IconButton
                              className="icon-xs"
                              title="编辑"
                              label={`编辑第 ${idx + 1} 条排队消息：${(item.text || '仅附件或文件夹').slice(0, 24)}`}
                              icon={<Pencil size={13} />}
                              disabled={anyQueueBusy}
                              onClick={() => {
                                setEditingQueueId(item.id)
                                setEditingQueueText(item.text)
                              }}
                            />
                          )}
                          {onDeleteQueued && (
                            <IconButton
                              className="icon-xs"
                              title="删除"
                              label={`删除第 ${idx + 1} 条排队消息：${(item.text || '仅附件或文件夹').slice(0, 24)}`}
                              icon={<Trash2 size={13} />}
                              disabled={anyQueueBusy}
                              onClick={() => void removeQueueItem(item.id)}
                            />
                          )}
                        </span>
                      </>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      <div className={`composer ${drag ? 'drag' : ''}`}>
        {slashMenuOpen && (
          <SlashMenu
            listboxId={comboBox.listboxId}
            commands={filteredSlashCommands}
            activeIndex={activeSlashIndex}
            loading={slashCommandsLoading}
            onActiveIndexChange={setSlashIndex}
            onSelect={handleSelectSlashCommand}
          />
        )}
        {(attachments.length > 0 || folders.length > 0) && (
          <div className="chip-row">
            {attachments.map(att => (
              <span
                key={att.id}
                className="chip chip-attachment"
                title={`${att.name} · ${attachmentKindLabel(att.kind)} ${formatBytes(att.sizeBytes)}`}
              >
                <AttachmentIcon kind={att.kind} />
                <span className="chip-name truncate">{att.name}</span>
                <span className="chip-meta">
                  {attachmentKindLabel(att.kind)} · {formatBytes(att.sizeBytes)}
                </span>
                {onRemoveAttachment && (
                  <button
                    type="button"
                    className="chip-remove"
                    aria-label={`移除附件 ${att.name}`}
                    onClick={() => onRemoveAttachment(att.id)}
                  >
                    <X size={12} />
                  </button>
                )}
              </span>
            ))}
            {folders.map(folder => (
              <span key={folder.id} className="chip chip-folder" title={`授权文件夹：${folder.name}`}>
                <Folder size={13} />
                <span className="chip-name truncate">@{folder.name}</span>
                {onRemoveFolder && (
                  <button
                    type="button"
                    className="chip-remove"
                    aria-label={`移除文件夹 ${folder.name}`}
                    onClick={() => onRemoveFolder(folder.id)}
                  >
                    <X size={12} />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}

        {inlinePanel === 'compact' && (
          <InlineConfirm
            label="压缩上下文"
            className="inline-panel"
            onCancel={closeInlinePanel}
          >
            <p>压缩上下文会整理较早记录，并保留工具执行脉络。</p>
            <div className="inline-panel-row">
              <input
                type="text"
                className="composer-input"
                aria-label="压缩保留说明"
                placeholder="可选：留一句希望保留的重点…"
                value={compactNote}
                disabled={lifecycleBusy}
                onChange={e => setCompactNote(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void submitCompact()
                  }
                }}
              />
              <button
                type="button"
                className="mini-btn"
                disabled={lifecycleBusy}
                onClick={closeInlinePanel}
              >
                取消
              </button>
              <button
                type="button"
                className="mini-btn primary-soft"
                disabled={lifecycleBusy}
                onClick={() => void submitCompact()}
              >
                {compacting ? '压缩中…' : '开始压缩'}
              </button>
            </div>
          </InlineConfirm>
        )}

        {inlinePanel === 'turnover' && validTurnOverConfirmation && (
          <InlineConfirm
            label="确认翻篇归档"
            className="inline-panel"
            onCancel={closeInlinePanel}
          >
            <p>翻篇归档只保留你的原话和最终答复，并开启新的一页。</p>
            <div className="inline-panel-row justify-end">
              <button
                type="button"
                className="mini-btn"
                disabled={lifecycleBusy}
                onClick={closeInlinePanel}
              >
                取消
              </button>
              <button
                type="button"
                className="mini-btn primary-soft"
                disabled={lifecycleBusy}
                onClick={() => void submitTurnOver()}
              >
                {turningOver ? '翻篇中…' : '确认翻篇'}
              </button>
            </div>
          </InlineConfirm>
        )}

        <textarea
          {...comboBox.inputProps}
          rows={2}
          aria-label="输入消息"
          placeholder={
            busy
              ? deliveryMode === 'steer'
                ? '补充一句插话，调整当前回复…'
                : '输入下一条消息，排在当前回复之后…'
              : detail
                ? '想改哪里？'
                : '说说你的愿望，或拖入文件和文件夹…'
          }
          value={value}
          onChange={e => {
            setSlashDismissed(false)
            change(e.target.value)
          }}
          onKeyDown={e => {
            if (slashMenuOpen && !e.nativeEvent.isComposing) {
              if (e.key === 'ArrowDown' && filteredSlashCommands.length > 0) {
                e.preventDefault()
                setSlashIndex(idx => (idx + 1) % filteredSlashCommands.length)
                return
              }
              if (e.key === 'ArrowUp' && filteredSlashCommands.length > 0) {
                e.preventDefault()
                setSlashIndex(
                  idx => (idx - 1 + filteredSlashCommands.length) % filteredSlashCommands.length,
                )
                return
              }
              if (e.key === 'Tab' && filteredSlashCommands.length > 0) {
                const chosen = filteredSlashCommands[activeSlashIndex]
                if (chosen) {
                  e.preventDefault()
                  change(`/${normalizeCommandName(chosen.name)} `)
                }
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setSlashDismissed(true)
                return
              }
              if (e.key === 'Enter' && !e.shiftKey && filteredSlashCommands.length > 0) {
                const chosen = filteredSlashCommands[activeSlashIndex]
                if (chosen) {
                  e.preventDefault()
                  handleSelectSlashCommand(chosen)
                  return
                }
              }
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              triggerSend()
            }
          }}
        />

        <div className="composer-bar">
          {!onPickAttachments && (
            <input
              type="file"
              multiple
              hidden
              ref={files}
              onChange={e => {
                if (e.target.files) add(e.target.files)
                e.target.value = ''
              }}
            />
          )}
          <button
            type="button"
            className="bar-btn"
            title="添加附件"
            aria-label="添加附件"
            onClick={() => (onPickAttachments ? onPickAttachments() : files.current?.click())}
          >
            <Paperclip size={15} aria-hidden="true" />
            <span className="bar-label">附件</span>
          </button>

          {onCompact && (
            <button
              type="button"
              className="bar-btn"
              title="压缩上下文（保留工具脉络）"
              aria-label="压缩上下文"
              aria-expanded={inlinePanel === 'compact'}
              disabled={lifecycleBusy}
              onClick={toggleCompactPanel}
            >
              <Minimize2 size={15} aria-hidden="true" />
              <span className="bar-label">压缩</span>
            </button>
          )}

          <button
            type="button"
            className="bar-btn"
            title="翻篇归档（仅保留原话和最终答复）"
            aria-label="翻篇归档"
            aria-expanded={inlinePanel === 'turnover' && Boolean(validTurnOverConfirmation)}
            disabled={lifecycleBusy}
            onClick={() => void openTurnOverConfirm()}
          >
            <BookOpen size={15} aria-hidden="true" />
            <span className="bar-label">翻篇</span>
          </button>

          <div className="composer-bar-right">
            {canStop && (
              <ActionMenu
                open={stopMenuOpen}
                onOpenChange={setStopMenuOpen}
                wrapperClassName="stop-wrap"
                triggerClassName="stop-trigger"
                triggerTitle="停止运行中的回复或后台任务"
                triggerAriaLabel="停止运行中的回复或后台任务"
                triggerLabel={
                  <>
                    <Square size={12} aria-hidden="true" />
                    <span>停止</span>
                  </>
                }
                menuClassName="stop-menu popover"
                menuAriaLabel="停止选项"
              >
                {busy && onStopCurrent && (
                  <button
                    type="button"
                    role="menuitem"
                    className="stop-menu-item"
                    onClick={() => {
                      setStopMenuOpen(false)
                      onStopCurrent()
                    }}
                  >
                    <strong>停当前</strong>
                    <small>仅停止这一轮，保留排队消息</small>
                  </button>
                )}
                {runningTasks.length > 0 && onStopTask && (
                  <ActionMenuGroup
                    label="停后台任务"
                    className="stop-menu-group"
                    labelClassName="stop-menu-heading"
                  >
                    {runningTasks.map(task => (
                      <button
                        key={task.id}
                        type="button"
                        role="menuitem"
                        className="stop-menu-item"
                        onClick={() => {
                          setStopMenuOpen(false)
                          onStopTask(task.id)
                        }}
                      >
                        <span className="truncate">{task.title}</span>
                        <small className="truncate">{task.label}</small>
                      </button>
                    ))}
                  </ActionMenuGroup>
                )}
                {onStopAll && (
                  <button
                    type="button"
                    role="menuitem"
                    className="stop-menu-item stop-menu-danger"
                    onClick={() => {
                      setStopMenuOpen(false)
                      onStopAll()
                    }}
                  >
                    <strong>全部停</strong>
                    <small>停当前回复和全部后台任务</small>
                  </button>
                )}
              </ActionMenu>
            )}

            {busy && (
              <div className="delivery-switch" role="group" aria-label="运行中发送方式">
                <button
                  type="button"
                  aria-pressed={deliveryMode === 'steer'}
                  onClick={() => onDeliveryModeChange?.('steer')}
                >
                  插话
                </button>
                <button
                  type="button"
                  aria-pressed={deliveryMode === 'enqueue'}
                  onClick={() => onDeliveryModeChange?.('enqueue')}
                >
                  排队
                </button>
              </div>
            )}

            <button
              type="button"
              className="primary"
              title={busy ? (deliveryMode === 'steer' ? '插话发送' : '加入排队') : '发送'}
              aria-label={busy ? (deliveryMode === 'steer' ? '插话发送' : '加入排队') : '发送'}
              disabled={!canSend}
              onClick={triggerSend}
            >
              <ArrowUp size={16} />
            </button>
          </div>
        </div>
      </div>
    </footer>
  )
}
