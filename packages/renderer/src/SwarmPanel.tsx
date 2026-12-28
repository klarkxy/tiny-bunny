import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Cpu,
  Eye,
  FolderGit2,
  Network,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import type {
  CliModelOption,
  InlineCard,
  SwarmAddMemberInput,
  SwarmCoordinatorMode,
  SwarmDetail,
  SwarmFinishInput,
  SwarmMember,
  SwarmMessage,
  SwarmPostMessageInput,
  SwarmStartInput,
  SwarmSummary,
  SwarmWorkspaceKind,
} from '@tiny-bunny/shared-contract'
import type { RequestResolution } from './Chat'
import {
  SWARM_ROLE_LABELS,
  SWARM_STATE_LABELS,
  SWARM_STOP_REASON_LABELS,
  SWARM_WORKSPACE_LABELS,
  SwarmDecisionInbox,
  extractMentionsFromText,
  formatSwarmTime,
  shortModelLabel,
} from './SwarmCard'

export interface SwarmPanelProps {
  readonly swarms: readonly SwarmSummary[]
  readonly activeSwarmId?: string
  readonly activeDetail?: SwarmDetail
  readonly detailLoading: boolean
  readonly pendingCards: readonly InlineCard[]
  readonly allowAlwaysByCardId: Readonly<Record<string, boolean>>
  readonly submittingCardId?: string
  readonly modelOptions: readonly CliModelOption[]
  readonly sourceConversationId: string
  readonly startFormOpen: boolean
  readonly onToggleStartForm: (open: boolean) => void
  readonly onSelectSwarm: (swarmId: string) => void
  readonly onRefreshSwarm: (swarmId: string) => void
  readonly onStartSwarm: (input: SwarmStartInput) => Promise<void>
  readonly onPostMessage: (swarmId: string, input: SwarmPostMessageInput) => Promise<void>
  readonly onAddMembers: (swarmId: string, input: SwarmAddMemberInput) => Promise<void>
  readonly onFinishSwarm: (swarmId: string, input?: SwarmFinishInput) => Promise<void>
  readonly onSelectMember: (swarmId: string, memberId: string) => void
  readonly onResolveCard: (
    card: InlineCard,
    result: string,
    name?: string,
    payload?: RequestResolution,
  ) => void
}

const MESSAGE_KIND_LABELS: Record<SwarmMessage['kind'], string> = {
  brief: '任务简报',
  post: '协作动态',
  system: '系统',
  decision: '决策',
  finish: '协作总结',
}

function groupModelOptions(options: readonly CliModelOption[]) {
  const byProvider = new Map<string, CliModelOption[]>()
  for (const opt of options) {
    const bucket = byProvider.get(opt.providerId) ?? []
    bucket.push(opt)
    byProvider.set(opt.providerId, bucket)
  }
  return [...byProvider.entries()]
}

function renderMessageBodyWithMentions(body: string) {
  const parts = body.split(/(@[a-zA-Z0-9_-]+)/gu)
  return parts.map((part, idx) =>
    part.startsWith('@') && part.length > 1 ? (
      <span key={idx} className="swarm-inline-mention">
        {part}
      </span>
    ) : (
      <span key={idx}>{part}</span>
    ),
  )
}

export function SwarmPanel({
  swarms,
  activeSwarmId,
  activeDetail,
  detailLoading,
  pendingCards,
  allowAlwaysByCardId,
  submittingCardId,
  modelOptions,
  sourceConversationId,
  startFormOpen,
  onToggleStartForm,
  onSelectSwarm,
  onRefreshSwarm,
  onStartSwarm,
  onPostMessage,
  onAddMembers,
  onFinishSwarm,
  onSelectMember,
  onResolveCard,
}: SwarmPanelProps) {
  const activeSummary =
    swarms.find(s => s.id === activeSwarmId) ?? swarms.find(s => s.status === 'active') ?? swarms[0]
  const currentSwarm =
    activeDetail && activeSummary && activeDetail.id === activeSummary.id
      ? activeDetail
      : activeSummary
  const currentDetail =
    activeDetail && activeSummary && activeDetail.id === activeSummary.id
      ? activeDetail
      : undefined

  // Start Swarm form state
  const isBunnySource = sourceConversationId === 'bunny'
  const [startGoal, setStartGoal] = useState('')
  const [startTitle, setStartTitle] = useState('')
  const [startMode, setStartMode] = useState<SwarmCoordinatorMode>('fork')
  const [startModel, setStartModel] = useState('')
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState('')

  // Add Member inline form state
  const [addOpen, setAddOpen] = useState(false)
  const [memberName, setMemberName] = useState('')
  const [memberBrief, setMemberBrief] = useState('')
  const [memberRole, setMemberRole] = useState<'worker' | 'readonly'>('worker')
  const [memberWorkspace, setMemberWorkspace] = useState<SwarmWorkspaceKind>('inherit')
  const [memberFork, setMemberFork] = useState('')
  const [memberModel, setMemberModel] = useState('')
  const [addingMember, setAddingMember] = useState(false)
  const [addError, setAddError] = useState('')

  // Board message composer state
  const [boardDraft, setBoardDraft] = useState('')
  const [selectedMentions, setSelectedMentions] = useState<string[]>([])
  const [urgentSend, setUrgentSend] = useState(false)
  const [posting, setPosting] = useState(false)
  const [postError, setPostError] = useState('')

  // Finish Swarm inline confirm state
  const [finishOpen, setFinishOpen] = useState(false)
  const [finishSummary, setFinishSummary] = useState('')
  const [finishing, setFinishing] = useState(false)
  const [finishError, setFinishError] = useState('')

  // Decision Inbox drawer inside Overview
  const [inboxExpanded, setInboxExpanded] = useState(false)

  const boardFeedRef = useRef<HTMLDivElement>(null)
  const groupedModels = useMemo(() => groupModelOptions(modelOptions), [modelOptions])

  useEffect(() => {
    if (isBunnySource && startMode !== 'fork') {
      setStartMode('fork')
    }
  }, [isBunnySource, startMode])

  useEffect(() => {
    setAddOpen(false)
    setAddError('')
    setFinishOpen(false)
    setFinishError('')
    setPostError('')
    setSelectedMentions([])
  }, [currentSwarm?.id])

  const boardMessages = currentDetail?.messages ?? []
  useEffect(() => {
    const el = boardFeedRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [currentSwarm?.id, boardMessages.length])

  const swarmPendingCards = useMemo(
    () => (currentSwarm ? pendingCards.filter(c => c.swarmId === currentSwarm.id) : []),
    [pendingCards, currentSwarm],
  )

  const pendingByMemberId = useMemo(() => {
    const map = new Map<string, number>()
    for (const card of swarmPendingCards) {
      if (card.memberId) {
        map.set(card.memberId, (map.get(card.memberId) ?? 0) + 1)
      }
    }
    return map
  }, [swarmPendingCards])

  // Group members cleanly: Coordinator / Workers / Helpers
  const { coordinators, workers, helpers, memberNameById } = useMemo(() => {
    const members = currentSwarm?.members ?? []
    const coordId = currentSwarm?.coordinatorMemberId
    const byId = new Map<string, string>()
    for (const m of members) byId.set(m.id, m.name)

    const coordList: SwarmMember[] = []
    const workerList: SwarmMember[] = []
    const helperList: SwarmMember[] = []

    for (const m of members) {
      if (m.role === 'swarm-coordinator' || m.id === coordId) {
        coordList.push(m)
      } else if (m.parentMemberId && m.parentMemberId !== coordId) {
        helperList.push(m)
      } else {
        workerList.push(m)
      }
    }
    return {
      coordinators: coordList,
      workers: workerList,
      helpers: helperList,
      memberNameById: byId,
    }
  }, [currentSwarm])

  async function handleStartSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const goal = startGoal.trim()
    if (!goal || starting) return
    setStarting(true)
    setStartError('')
    try {
      await onStartSwarm({
        goal,
        ...(startTitle.trim() ? { title: startTitle.trim() } : {}),
        sourceConversationId,
        coordinatorMode: isBunnySource ? 'fork' : startMode,
        ...(startModel ? { model: startModel } : {}),
      })
      setStartGoal('')
      setStartTitle('')
      setStartModel('')
      onToggleStartForm(false)
    } catch (err) {
      setStartError(err instanceof Error ? err.message : '发起协作失败，请稍后重试')
    } finally {
      setStarting(false)
    }
  }

  async function handleAddMemberSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!currentSwarm || addingMember) return
    const name = memberName.trim()
    const brief = memberBrief.trim()
    if (!name || !brief) return
    setAddingMember(true)
    setAddError('')
    try {
      await onAddMembers(currentSwarm.id, {
        name,
        brief,
        role: memberRole,
        workspace: memberWorkspace,
        ...(memberFork ? { fork: memberFork } : {}),
        ...(memberModel ? { model: memberModel } : {}),
      })
      setMemberName('')
      setMemberBrief('')
      setMemberRole('worker')
      setMemberWorkspace('inherit')
      setMemberFork('')
      setMemberModel('')
      setAddOpen(false)
    } catch (err) {
      setAddError(err instanceof Error ? err.message : '添加成员失败，请检查参数后重试')
    } finally {
      setAddingMember(false)
    }
  }

  function toggleMentionTarget(target: string) {
    setSelectedMentions(prev =>
      prev.includes(target) ? prev.filter(item => item !== target) : [...prev, target],
    )
  }

  async function handlePostBoardMessage(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    if (!currentSwarm || posting) return
    const text = boardDraft.trim()
    if (!text) return
    setPosting(true)
    setPostError('')
    try {
      const parsedMentions = extractMentionsFromText(
        text,
        currentSwarm.members.map(m => m.name),
      )
      const mentions = Array.from(new Set([...selectedMentions, ...parsedMentions]))
      await onPostMessage(currentSwarm.id, {
        text,
        ...(mentions.length > 0 ? { mentions } : {}),
        urgent: urgentSend,
      })
      setBoardDraft('')
      setSelectedMentions([])
      setUrgentSend(false)
    } catch (err) {
      setPostError(err instanceof Error ? err.message : '发送留言失败，请重试')
    } finally {
      setPosting(false)
    }
  }

  async function handleFinishConfirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!currentSwarm || finishing) return
    setFinishing(true)
    setFinishError('')
    try {
      await onFinishSwarm(
        currentSwarm.id,
        finishSummary.trim() ? { summary: finishSummary.trim() } : {},
      )
      setFinishSummary('')
      setFinishOpen(false)
    } catch (err) {
      setFinishError(err instanceof Error ? err.message : '结束协作失败，请稍后重试')
    } finally {
      setFinishing(false)
    }
  }

  function renderMemberRow(member: SwarmMember) {
    const approvalCount = Math.max(member.pendingApprovals, pendingByMemberId.get(member.id) ?? 0)
    const parentName = member.parentMemberId ? memberNameById.get(member.parentMemberId) : undefined
    return (
      <button
        key={member.id}
        type="button"
        className="swarm-member-row"
        data-state={member.state}
        onClick={() => onSelectMember(member.swarmId, member.id)}
      >
        <div className="swarm-member-row-top">
          <i className="swarm-dot" data-state={member.state} />
          <strong className="truncate">{member.name}</strong>
          {member.role === 'swarm-readonly' && (
            <span className="swarm-tag" title="只读审查成员">
              <Eye size={11} />
              只读
            </span>
          )}
          <span className="swarm-state-label ml-auto" data-state={member.state}>
            {SWARM_STATE_LABELS[member.state]}
            {member.state === 'stopped' && member.stopReason
              ? ` · ${SWARM_STOP_REASON_LABELS[member.stopReason]}`
              : ''}
          </span>
          <ChevronRight size={14} className="swarm-row-arrow" />
        </div>
        <div className="swarm-member-row-meta">
          <span className="swarm-meta-pill" title={member.model ?? '跟随默认模型'}>
            <Cpu size={11} />
            <span className="truncate">{shortModelLabel(member.model)}</span>
          </span>
          <span
            className="swarm-meta-pill"
            data-lifecycle={member.workspaceLifecycle}
            title={member.workspacePath ?? SWARM_WORKSPACE_LABELS[member.workspaceKind]}
          >
            <FolderGit2 size={11} />
            {SWARM_WORKSPACE_LABELS[member.workspaceKind]}
          </span>
          {member.workspaceLifecycle === 'retained' && (
            <span className="swarm-meta-pill swarm-pill-amber">已保留代码</span>
          )}
          {parentName && member.parentMemberId !== currentSwarm?.coordinatorMemberId && (
            <span className="swarm-meta-pill">← @{parentName}</span>
          )}
          {approvalCount > 0 && (
            <span className="swarm-meta-pill swarm-pill-rose">
              <ShieldAlert size={11} />
              {approvalCount} 待决定
            </span>
          )}
          {member.queuedDeliveries > 0 && (
            <span className="swarm-meta-pill">排队 {member.queuedDeliveries}</span>
          )}
        </div>
      </button>
    )
  }

  const showStarter = startFormOpen || swarms.length === 0

  return (
    <div className="swarm-panel">
      {/* Top Swarm selector & actions bar */}
      <div className="swarm-toolbar">
        {swarms.length > 0 ? (
          <div className="swarm-switcher" role="tablist" aria-label="协作列表">
            {swarms.map(s => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={currentSwarm?.id === s.id && !showStarter}
                className="swarm-switch-pill"
                data-status={s.status}
                onClick={() => {
                  onToggleStartForm(false)
                  onSelectSwarm(s.id)
                }}
              >
                <i className="swarm-dot" data-state={s.status === 'active' ? 'working' : 'waiting'} />
                <span className="truncate">{s.title}</span>
              </button>
            ))}
          </div>
        ) : (
          <span className="swarm-toolbar-title">
            <Network size={15} />
            多智能体协作室
          </span>
        )}
        <div className="swarm-toolbar-actions ml-auto">
          {currentSwarm && !showStarter && (
            <button
              type="button"
              className="icon-xs"
              title="刷新协作状态"
              aria-label="刷新协作状态"
              disabled={detailLoading}
              onClick={() => onRefreshSwarm(currentSwarm.id)}
            >
              <RefreshCw size={13} className={detailLoading ? 'animate-spin' : undefined} />
            </button>
          )}
          <button
            type="button"
            className="mini-btn"
            aria-pressed={showStarter}
            onClick={() => {
              onToggleStartForm(!showStarter)
              setStartError('')
            }}
          >
            <Plus size={13} />
            新建协作
          </button>
        </div>
      </div>

      {/* Start Swarm Form */}
      {showStarter ? (
        <div className="swarm-starter-wrap">
          <form className="swarm-starter-card" onSubmit={e => void handleStartSubmit(e)}>
            <div className="swarm-starter-head">
              <span className="swarm-card-icon">
                <Sparkles size={15} />
              </span>
              <div>
                <strong>发起多智能体协作（Swarm）</strong>
                <p>
                  由协调者拆解目标、按需拉起独立成员并在共享留言板同步进展；也可以在聊天框直接输入{' '}
                  <code>/swarm 目标描述</code>。
                </p>
              </div>
              {swarms.length > 0 && (
                <button
                  type="button"
                  className="icon-xs ml-auto"
                  aria-label="取消新建协作"
                  onClick={() => onToggleStartForm(false)}
                >
                  <X size={14} />
                </button>
              )}
            </div>

            <label className="swarm-field">
              <span>协作目标</span>
              <textarea
                rows={3}
                className="swarm-textarea"
                placeholder="例如：梳理当前模块的边界问题，并行完成实现与验证，并汇总改动说明…"
                value={startGoal}
                disabled={starting}
                required
                autoFocus
                onChange={e => setStartGoal(e.target.value)}
              />
            </label>

            <div className="swarm-field-grid">
              <label className="swarm-field">
                <span>标题（选填）</span>
                <input
                  type="text"
                  className="composer-input"
                  placeholder="留空则按目标自动生成"
                  value={startTitle}
                  disabled={starting}
                  onChange={e => setStartTitle(e.target.value)}
                />
              </label>

              <label className="swarm-field">
                <span>启动方式</span>
                <select
                  value={isBunnySource ? 'fork' : startMode}
                  disabled={starting || isBunnySource}
                  onChange={e => setStartMode(e.target.value as SwarmCoordinatorMode)}
                >
                  <option value="fork">从当前对话分叉（推荐，不阻塞 Bunny）</option>
                  {!isBunnySource && <option value="attach">附着当前会话直接协作</option>}
                </select>
              </label>
            </div>

            {modelOptions.length > 0 && (
              <label className="swarm-field">
                <span>协调者模型（选填）</span>
                <select
                  value={startModel}
                  disabled={starting}
                  onChange={e => setStartModel(e.target.value)}
                >
                  <option value="">跟随默认模型</option>
                  {groupedModels.map(([providerId, list]) => (
                    <optgroup key={providerId} label={providerId}>
                      {list.map(opt => {
                        const qualified = `${opt.providerId}/${opt.modelId}`
                        return (
                          <option key={qualified} value={qualified}>
                            {opt.displayName || opt.modelId}
                          </option>
                        )
                      })}
                    </optgroup>
                  ))}
                </select>
              </label>
            )}

            {startError && (
              <div className="account-banner" role="alert" data-tone="error">
                <AlertCircle size={14} />
                <span>{startError}</span>
              </div>
            )}

            <div className="actions">
              {swarms.length > 0 && (
                <button
                  type="button"
                  disabled={starting}
                  onClick={() => onToggleStartForm(false)}
                >
                  取消
                </button>
              )}
              <button
                type="submit"
                className="primary"
                disabled={starting || !startGoal.trim()}
              >
                {starting ? '正在启动协作…' : '开始协作'}
              </button>
            </div>
          </form>
        </div>
      ) : currentSwarm ? (
        <div className="swarm-overview">
          {/* Swarm Summary Header */}
          <div className="swarm-overview-head">
            <div className="swarm-overview-title-block">
              <div className="swarm-overview-title-row">
                <strong className="truncate">{currentSwarm.title}</strong>
                <span className="swarm-status-pill" data-status={currentSwarm.status}>
                  {currentSwarm.status === 'active'
                    ? '协作中'
                    : currentSwarm.status === 'finished'
                      ? '已完成'
                      : '已归档'}
                </span>
                <span className="swarm-tag">
                  {currentSwarm.coordinatorMode === 'fork' ? '分叉协作' : '会话协作'}
                </span>
              </div>
              <p className="swarm-overview-goal">{currentSwarm.goal}</p>
            </div>
            <div className="swarm-overview-controls">
              {swarmPendingCards.length > 0 && (
                <button
                  type="button"
                  className="swarm-inbox-badge"
                  aria-expanded={inboxExpanded}
                  onClick={() => setInboxExpanded(open => !open)}
                >
                  <ShieldAlert size={13} />
                  <span>{swarmPendingCards.length} 项等待决定</span>
                  {inboxExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
              )}
              {currentSwarm.status === 'active' && (
                <button
                  type="button"
                  className="mini-btn"
                  aria-expanded={finishOpen}
                  onClick={() => {
                    setFinishOpen(open => !open)
                    setFinishError('')
                  }}
                >
                  <CheckCircle2 size={13} />
                  结束协作
                </button>
              )}
            </div>
          </div>

          {finishOpen && currentSwarm.status === 'active' && (
            <form className="swarm-finish-bar" onSubmit={e => void handleFinishConfirm(e)}>
              <p>
                结束协作将归档本次协作状态并通知 Bunny，不会自动合并或删除尚未清理的独立工作树。
              </p>
              <div className="inline-panel-row">
                <input
                  type="text"
                  className="composer-input"
                  placeholder="可选：写一句总结备注…"
                  value={finishSummary}
                  disabled={finishing}
                  onChange={e => setFinishSummary(e.target.value)}
                />
                <button
                  type="button"
                  className="mini-btn"
                  disabled={finishing}
                  onClick={() => setFinishOpen(false)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="mini-btn primary-soft"
                  disabled={finishing}
                >
                  {finishing ? '结束中…' : '确认结束'}
                </button>
              </div>
              {finishError && (
                <p className="swarm-error-line" role="alert">
                  <AlertCircle size={13} />
                  {finishError}
                </p>
              )}
            </form>
          )}

          {inboxExpanded && swarmPendingCards.length > 0 && (
            <div className="swarm-overview-inbox">
              <SwarmDecisionInbox
                cards={swarmPendingCards}
                allowAlwaysByCardId={allowAlwaysByCardId}
                submittingCardId={submittingCardId}
                onResolveCard={onResolveCard}
                onInspectMember={onSelectMember}
              />
            </div>
          )}

          {/* Two-column Overview Body: Left = Members, Right = Shared Message Board */}
          <div className="swarm-overview-grid">
            {/* Left Column: Members Roster */}
            <section className="swarm-roster-col" aria-label="协作成员">
              <div className="swarm-col-head">
                <span className="swarm-col-title">
                  <Users size={14} />
                  成员（{currentSwarm.members.length}）
                </span>
                {currentSwarm.status === 'active' && (
                  <button
                    type="button"
                    className="mini-btn ml-auto"
                    aria-expanded={addOpen}
                    onClick={() => {
                      setAddOpen(open => !open)
                      setAddError('')
                    }}
                  >
                    <UserPlus size={12} />
                    添加成员
                  </button>
                )}
              </div>

              {addOpen && currentSwarm.status === 'active' && (
                <form className="swarm-add-form" onSubmit={e => void handleAddMemberSubmit(e)}>
                  <div className="swarm-add-row">
                    <input
                      type="text"
                      className="composer-input"
                      placeholder="成员名称（如 verifier）"
                      aria-label="成员名称"
                      value={memberName}
                      disabled={addingMember}
                      required
                      autoFocus
                      onChange={e => setMemberName(e.target.value)}
                    />
                    <select
                      aria-label="成员角色"
                      value={memberRole}
                      disabled={addingMember}
                      onChange={e => setMemberRole(e.target.value as 'worker' | 'readonly')}
                    >
                      <option value="worker">执行成员</option>
                      <option value="readonly">只读审查</option>
                    </select>
                  </div>

                  <textarea
                    rows={2}
                    className="swarm-textarea"
                    placeholder="负责范围与完成标准（简明自然语言）…"
                    aria-label="成员任务简报"
                    value={memberBrief}
                    disabled={addingMember}
                    required
                    onChange={e => setMemberBrief(e.target.value)}
                  />

                  <div className="swarm-add-row">
                    <select
                      aria-label="工作区隔离方式"
                      value={memberWorkspace}
                      disabled={addingMember}
                      onChange={e => setMemberWorkspace(e.target.value as SwarmWorkspaceKind)}
                    >
                      <option value="inherit">工作区：继承</option>
                      <option value="share">工作区：独立副本 (share)</option>
                    </select>

                    <select
                      aria-label="继承上下文来源"
                      value={memberFork}
                      disabled={addingMember}
                      onChange={e => setMemberFork(e.target.value)}
                    >
                      <option value="">空白上下文</option>
                      <option value="coordinator">分叉协调者对话</option>
                      {currentSwarm.members
                        .filter(m => m.id !== currentSwarm.coordinatorMemberId)
                        .map(m => (
                          <option key={m.id} value={m.name}>
                            分叉 @{m.name}
                          </option>
                        ))}
                    </select>
                  </div>

                  {modelOptions.length > 0 && (
                    <select
                      aria-label="指定成员模型"
                      className="swarm-full-select"
                      value={memberModel}
                      disabled={addingMember}
                      onChange={e => setMemberModel(e.target.value)}
                    >
                      <option value="">模型：跟随默认</option>
                      {groupedModels.map(([providerId, list]) => (
                        <optgroup key={providerId} label={providerId}>
                          {list.map(opt => {
                            const qualified = `${opt.providerId}/${opt.modelId}`
                            return (
                              <option key={qualified} value={qualified}>
                                {opt.displayName || opt.modelId}
                              </option>
                            )
                          })}
                        </optgroup>
                      ))}
                    </select>
                  )}

                  {addError && (
                    <p className="swarm-error-line" role="alert">
                      <AlertCircle size={13} />
                      {addError}
                    </p>
                  )}

                  <div className="swarm-add-actions">
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={addingMember}
                      onClick={() => setAddOpen(false)}
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="mini-btn primary-soft"
                      disabled={addingMember || !memberName.trim() || !memberBrief.trim()}
                    >
                      {addingMember ? '添加中…' : '确认添加'}
                    </button>
                  </div>
                </form>
              )}

              <div className="swarm-roster-scroll">
                {coordinators.length > 0 && (
                  <div className="swarm-group">
                    <small className="swarm-group-heading">协调者</small>
                    {coordinators.map(renderMemberRow)}
                  </div>
                )}

                {workers.length > 0 && (
                  <div className="swarm-group">
                    <small className="swarm-group-heading">执行成员</small>
                    {workers.map(renderMemberRow)}
                  </div>
                )}

                {helpers.length > 0 && (
                  <div className="swarm-group">
                    <small className="swarm-group-heading">子助手</small>
                    {helpers.map(renderMemberRow)}
                  </div>
                )}
              </div>
            </section>

            {/* Right Column: Shared Message Board */}
            <section className="swarm-board-col" aria-label="共享留言板">
              <div className="swarm-col-head">
                <span className="swarm-col-title">共享留言板</span>
                <small className="ml-auto">
                  {boardMessages.length} 条记录
                  {currentDetail && currentDetail.pendingDeliveryCount > 0
                    ? ` · ${currentDetail.pendingDeliveryCount} 待投递`
                    : ''}
                </small>
              </div>

              <div className="swarm-board-feed" ref={boardFeedRef}>
                {detailLoading && boardMessages.length === 0 ? (
                  <p className="swarm-empty-hint">正在读取共享留言板…</p>
                ) : boardMessages.length === 0 ? (
                  <p className="swarm-empty-hint">留言板暂无记录，协作启动后进展会实时汇总在这里。</p>
                ) : (
                  boardMessages.map(msg => (
                    <article
                      key={msg.id}
                      className="swarm-msg"
                      data-kind={msg.kind}
                    >
                      <div className="swarm-msg-head">
                        <span className="swarm-msg-seq">#{msg.seq}</span>
                        <strong className="swarm-msg-author">{msg.authorName}</strong>
                        {msg.kind !== 'post' && (
                          <span className="swarm-tag" data-kind={msg.kind}>
                            {MESSAGE_KIND_LABELS[msg.kind]}
                          </span>
                        )}
                        <small className="ml-auto">{formatSwarmTime(msg.createdAt)}</small>
                      </div>
                      {msg.mentions.length > 0 && (
                        <div className="swarm-msg-mentions">
                          {msg.mentions.map(target => (
                            <span key={target} className="swarm-mention-chip">
                              @{target}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="swarm-msg-body">
                        {renderMessageBodyWithMentions(msg.body)}
                      </div>
                    </article>
                  ))
                )}
              </div>

              {currentSwarm.status === 'active' && (
                <form
                  className="swarm-board-composer"
                  onSubmit={e => void handlePostBoardMessage(e)}
                >
                  <div className="swarm-mention-picker">
                    <button
                      type="button"
                      className="swarm-mention-toggle"
                      aria-pressed={selectedMentions.includes('all')}
                      onClick={() => toggleMentionTarget('all')}
                    >
                      @all
                    </button>
                    {currentSwarm.members
                      .filter(m => m.state !== 'killed')
                      .map(m => (
                        <button
                          key={m.id}
                          type="button"
                          className="swarm-mention-toggle"
                          aria-pressed={selectedMentions.includes(m.name)}
                          onClick={() => toggleMentionTarget(m.name)}
                        >
                          @{m.name}
                        </button>
                      ))}
                  </div>

                  <textarea
                    rows={2}
                    className="swarm-textarea"
                    aria-label="在共享留言板发言"
                    placeholder="在留言板发言，点选上方 @成员 或直接输入 @名称 唤醒对应成员…"
                    value={boardDraft}
                    disabled={posting}
                    onChange={e => setBoardDraft(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        void handlePostBoardMessage()
                      }
                    }}
                  />

                  {postError && (
                    <p className="swarm-error-line" role="alert">
                      <AlertCircle size={13} />
                      {postError}
                    </p>
                  )}

                  <div className="swarm-board-composer-bar">
                    <div className="delivery-switch" role="group" aria-label="留言发送优先级">
                      <button
                        type="button"
                        aria-pressed={!urgentSend}
                        disabled={posting}
                        onClick={() => setUrgentSend(false)}
                      >
                        普通
                      </button>
                      <button
                        type="button"
                        aria-pressed={urgentSend}
                        disabled={posting}
                        onClick={() => setUrgentSend(true)}
                      >
                        紧急插话
                      </button>
                    </div>
                    <button
                      type="submit"
                      className="mini-btn primary-soft ml-auto"
                      disabled={posting || !boardDraft.trim()}
                    >
                      <Send size={12} />
                      {posting ? '发送中…' : '发布留言'}
                    </button>
                  </div>
                </form>
              )}
            </section>
          </div>
        </div>
      ) : null}
    </div>
  )
}
