import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronRight,
  Cpu,
  FolderGit2,
  GitBranch,
  Loader2,
  RefreshCw,
  Send,
  Skull,
  Square,
  Trash2,
  Wrench,
} from 'lucide-react'
import type {
  CliModelOption,
  InlineCard,
  SwarmDetail,
  SwarmMember,
  SwarmMemberChatInput,
  SwarmMemberMessage,
  SwarmMemberModelInput,
  SwarmMemberModelResult,
  SwarmWorkspace,
  SwarmWorkspaceCleanupInput,
  SwarmWorkspaceCleanupResult,
} from '@tiny-bunny/shared-contract'
import { Request, type RequestResolution } from './Chat'
import {
  SWARM_ROLE_LABELS,
  SWARM_STATE_LABELS,
  SWARM_STOP_REASON_LABELS,
  SWARM_WORKSPACE_LABELS,
  formatSwarmTime,
  shortModelLabel,
} from './SwarmCard'

export interface SwarmMemberViewProps {
  readonly swarm: SwarmDetail
  readonly member: SwarmMember
  readonly workspace?: SwarmWorkspace
  readonly memberPendingCards: readonly InlineCard[]
  readonly allowAlwaysByCardId: Readonly<Record<string, boolean>>
  readonly submittingCardId?: string
  readonly modelOptions: readonly CliModelOption[]
  readonly refreshToken: number
  readonly peekInspector: boolean
  readonly onTogglePeek: (peek: boolean) => void
  readonly loadMessages: (
    swarmId: string,
    memberId: string,
  ) => Promise<readonly SwarmMemberMessage[]>
  readonly onBack: () => void
  readonly onChatMember: (
    swarmId: string,
    memberId: string,
    input: SwarmMemberChatInput,
  ) => Promise<void>
  readonly onSwitchModel: (
    swarmId: string,
    memberId: string,
    input: SwarmMemberModelInput,
  ) => Promise<SwarmMemberModelResult>
  readonly onStopMember: (swarmId: string, memberId: string) => Promise<void>
  readonly onKillMember: (swarmId: string, memberId: string) => Promise<void>
  readonly onCleanupWorkspace: (
    swarmId: string,
    workspaceId: string,
    input?: SwarmWorkspaceCleanupInput,
  ) => Promise<SwarmWorkspaceCleanupResult>
  readonly onResolveCard: (
    card: InlineCard,
    result: string,
    name?: string,
    payload?: RequestResolution,
  ) => void
}

const WORKSPACE_LIFECYCLE_LABELS: Record<SwarmWorkspace['lifecycle'], string> = {
  active: '使用中',
  retained: '已保留代码',
  cleaned: '已清理',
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

export function SwarmMemberView({
  swarm,
  member,
  workspace,
  memberPendingCards,
  allowAlwaysByCardId,
  submittingCardId,
  modelOptions,
  refreshToken,
  onTogglePeek,
  loadMessages,
  onBack,
  onChatMember,
  onSwitchModel,
  onStopMember,
  onKillMember,
  onCleanupWorkspace,
  onResolveCard,
}: SwarmMemberViewProps) {
  const [messages, setMessages] = useState<readonly SwarmMemberMessage[]>([])
  const [loadingMsgs, setLoadingMsgs] = useState(true)
  const [msgsError, setMsgsError] = useState('')

  // Direct chat / steer composer state
  const [draft, setDraft] = useState('')
  const [urgent, setUrgent] = useState(member.state === 'working')
  const [sending, setSending] = useState(false)
  const [chatError, setChatError] = useState('')

  // Hot model switch state
  const [selectedModel, setSelectedModel] = useState(member.model ?? '')
  const [customModel, setCustomModel] = useState('')
  const [switchingModel, setSwitchingModel] = useState(false)
  const [modelError, setModelError] = useState('')
  const [modelSuccess, setModelSuccess] = useState('')

  // Lifecycle controls state
  const [stopping, setStopping] = useState(false)
  const [confirmKill, setConfirmKill] = useState(false)
  const [killing, setKilling] = useState(false)
  const [controlError, setControlError] = useState('')

  // Workspace cleanup state
  const [confirmForceCleanup, setConfirmForceCleanup] = useState(false)
  const [cleaningWorkspace, setCleaningWorkspace] = useState(false)
  const [cleanupError, setCleanupError] = useState('')
  const [cleanupSuccess, setCleanupSuccess] = useState('')

  const feedRef = useRef<HTMLDivElement>(null)
  const loadSeqRef = useRef(0)
  const groupedModels = useMemo(() => groupModelOptions(modelOptions), [modelOptions])
  const knownQualifiedModels = useMemo(
    () => new Set(modelOptions.map(m => `${m.providerId}/${m.modelId}`)),
    [modelOptions],
  )

  const parentMember = member.parentMemberId
    ? swarm.members.find(m => m.id === member.parentMemberId)
    : undefined

  const fetchMessages = useCallback(
    async (silent = false) => {
      const seq = ++loadSeqRef.current
      if (!silent) setLoadingMsgs(true)
      try {
        const list = await loadMessages(swarm.id, member.id)
        if (seq !== loadSeqRef.current) return
        setMessages(list)
        setMsgsError('')
      } catch (err) {
        if (seq !== loadSeqRef.current) return
        setMsgsError(err instanceof Error ? err.message : '读取成员消息流失败')
      } finally {
        if (seq === loadSeqRef.current) setLoadingMsgs(false)
      }
    },
    [loadMessages, swarm.id, member.id],
  )

  useEffect(() => {
    void fetchMessages(false)
  }, [fetchMessages])

  useEffect(() => {
    if (refreshToken > 0) {
      void fetchMessages(true)
    }
  }, [refreshToken, fetchMessages])

  // Gentle live refresh while the member is actively working.
  useEffect(() => {
    if (member.state !== 'working') return
    const timer = window.setInterval(() => {
      void fetchMessages(true)
    }, 2500)
    return () => window.clearInterval(timer)
  }, [member.state, fetchMessages])

  useEffect(() => {
    setSelectedModel(member.model ?? '')
    setModelError('')
    setModelSuccess('')
    setControlError('')
    setConfirmKill(false)
    setConfirmForceCleanup(false)
    setCleanupError('')
    setCleanupSuccess('')
    setChatError('')
    setUrgent(member.state === 'working')
  }, [member.id, member.model])

  useEffect(() => {
    if (member.state === 'working') setUrgent(true)
  }, [member.state])

  useEffect(() => {
    const el = feedRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [messages.length, memberPendingCards.length])

  const canDirectChat = swarm.status === 'active' && member.state !== 'killed'
  const canSwitchModel =
    swarm.status === 'active' && (member.state === 'waiting' || member.state === 'stopped')
  const isCoordinator =
    member.id === swarm.coordinatorMemberId || member.role === 'swarm-coordinator'

  async function handleChatSubmit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    const text = draft.trim()
    if (!text || !canDirectChat || sending) return
    setSending(true)
    setChatError('')
    try {
      await onChatMember(swarm.id, member.id, { text, urgent })
      setDraft('')
      void fetchMessages(true)
    } catch (err) {
      setChatError(err instanceof Error ? err.message : '发送直连消息失败，请重试')
    } finally {
      setSending(false)
    }
  }

  async function handleSwitchModelSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSwitchModel || switchingModel) return
    const targetModel = (modelOptions.length > 0 ? selectedModel : customModel).trim()
    if (!targetModel) return
    setSwitchingModel(true)
    setModelError('')
    setModelSuccess('')
    try {
      const result = await onSwitchModel(swarm.id, member.id, { model: targetModel })
      setSelectedModel(result.effectiveModel)
      setModelSuccess(`已生效：${result.effectiveModel}`)
    } catch (err) {
      setModelError(err instanceof Error ? err.message : '模型热切换失败，原模型未变更')
    } finally {
      setSwitchingModel(false)
    }
  }

  async function handleStop() {
    if (stopping || member.state !== 'working') return
    setStopping(true)
    setControlError('')
    try {
      await onStopMember(swarm.id, member.id)
    } catch (err) {
      setControlError(err instanceof Error ? err.message : '停止当前轮次失败')
    } finally {
      setStopping(false)
    }
  }

  async function handleKill() {
    if (killing || member.state === 'killed') return
    setKilling(true)
    setControlError('')
    try {
      await onKillMember(swarm.id, member.id)
      setConfirmKill(false)
    } catch (err) {
      setControlError(err instanceof Error ? err.message : '终止成员失败')
    } finally {
      setKilling(false)
    }
  }

  const workspaceHasUnsavedWork = Boolean(
    workspace &&
      (workspace.dirty ||
        (typeof workspace.unmergedCommits === 'number' && workspace.unmergedCommits > 0) ||
        workspace.lifecycle === 'retained'),
  )

  async function executeWorkspaceCleanup(force: boolean) {
    if (!workspace || !workspace.canCleanup || cleaningWorkspace) return
    setCleaningWorkspace(true)
    setCleanupError('')
    setCleanupSuccess('')
    try {
      const result = await onCleanupWorkspace(swarm.id, workspace.id, { force })
      setConfirmForceCleanup(false)
      setCleanupSuccess(result.removed ? '工作区已清理完成' : '工作区状态已更新')
    } catch (err) {
      setCleanupError(err instanceof Error ? err.message : '清理工作区失败')
    } finally {
      setCleaningWorkspace(false)
    }
  }

  const effectiveWorkspacePath = workspace?.path ?? member.workspacePath
  const effectiveWorkspaceBranch = workspace?.branch ?? member.workspaceBranch
  const effectiveWorkspaceLifecycle = workspace?.lifecycle ?? member.workspaceLifecycle ?? 'active'

  return (
    <>
      {/* Left Column: Member Private Conversation & Tool Stream */}
      <section className="chat swarm-member-stream">
        <header>
          <button type="button" className="back" onClick={onBack}>
            <ArrowLeft size={16} />
            返回协作室
          </button>
          <strong className="truncate">@{member.name}</strong>
          <span className="swarm-tag">{SWARM_ROLE_LABELS[member.role]}</span>
          <span className="swarm-state-pill" data-state={member.state}>
            <i className="swarm-dot" data-state={member.state} />
            {SWARM_STATE_LABELS[member.state]}
            {member.state === 'stopped' && member.stopReason
              ? ` · ${SWARM_STOP_REASON_LABELS[member.stopReason]}`
              : ''}
          </span>
          <button
            type="button"
            className="icon-xs ml-auto"
            title="刷新成员消息流"
            aria-label="刷新成员消息流"
            disabled={loadingMsgs}
            onClick={() => void fetchMessages(false)}
          >
            <RefreshCw size={14} className={loadingMsgs ? 'animate-spin' : undefined} />
          </button>
          <button type="button" className="mobile" onClick={() => onTogglePeek(true)}>
            详情
          </button>
        </header>

        <div className="feed" ref={feedRef}>
          {msgsError && (
            <div className="account-banner" role="alert" data-tone="error">
              <AlertCircle size={14} />
              <span>{msgsError}</span>
            </div>
          )}

          {loadingMsgs && messages.length === 0 ? (
            <p className="empty">正在读取 @{member.name} 的工作对话流…</p>
          ) : messages.length === 0 ? (
            <p className="empty">
              @{member.name} 暂无私聊或工具执行记录。可在下方直接发送指令或插话。
            </p>
          ) : (
            messages.map(msg => {
              if (msg.role === 'user') {
                return (
                  <div key={msg.id} className="bubble">
                    {msg.text}
                  </div>
                )
              }
              if (msg.role === 'system') {
                return (
                  <div key={msg.id} className="swarm-stream-system">
                    <span>{msg.text}</span>
                    <small>{formatSwarmTime(msg.at)}</small>
                  </div>
                )
              }
              if (msg.role === 'tool') {
                return (
                  <details key={msg.id} className="swarm-tool-call">
                    <summary>
                      <Wrench size={13} />
                      <strong className="truncate">工具输出</strong>
                      <small className="ml-auto">{formatSwarmTime(msg.at)}</small>
                      <ChevronRight size={13} />
                    </summary>
                    <pre className="swarm-tool-pre">{msg.text}</pre>
                  </details>
                )
              }
              return (
                <div key={msg.id} className="swarm-assistant-block">
                  {msg.text.trim().length > 0 && <div className="reply">{msg.text}</div>}
                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="swarm-tool-list">
                      {msg.toolCalls.map(tc => (
                        <details key={tc.id} className="swarm-tool-call" data-status={tc.status}>
                          <summary>
                            {tc.status === 'running' ? (
                              <Loader2 size={13} className="animate-spin" />
                            ) : tc.status === 'error' ? (
                              <AlertCircle size={13} />
                            ) : (
                              <Check size={13} />
                            )}
                            <strong className="truncate">{tc.name}</strong>
                            <small className="ml-auto">
                              {tc.status === 'running'
                                ? '执行中'
                                : tc.status === 'error'
                                  ? '失败'
                                  : '完成'}
                            </small>
                            <ChevronRight size={13} />
                          </summary>
                          <div className="swarm-tool-detail">
                            {tc.inputSummary && (
                              <div>
                                <small>输入</small>
                                <pre className="swarm-tool-pre">{tc.inputSummary}</pre>
                              </div>
                            )}
                            {tc.outputSummary && (
                              <div>
                                <small>输出</small>
                                <pre className="swarm-tool-pre">{tc.outputSummary}</pre>
                              </div>
                            )}
                          </div>
                        </details>
                      ))}
                    </div>
                  )}
                </div>
              )
            })
          )}

          {memberPendingCards.map(card => (
            <Request
              key={card.id}
              card={card}
              resolve={(result, name, payload) => onResolveCard(card, result, name, payload)}
              allowAlwaysSupported={
                card.kind === 'permission' ? Boolean(allowAlwaysByCardId[card.id]) : false
              }
              submitting={submittingCardId === card.id}
            />
          ))}
        </div>

        <footer>
          {chatError && (
            <div className="composer-alert" role="alert">
              <span>{chatError}</span>
            </div>
          )}
          <form className="composer" onSubmit={e => void handleChatSubmit(e)}>
            <textarea
              rows={2}
              aria-label={`向 @${member.name} 直接发送消息`}
              placeholder={
                !canDirectChat
                  ? member.state === 'killed'
                    ? '该成员已终止，无法继续发送消息'
                    : '本次协作已结束，无法继续发送消息'
                  : member.state === 'working'
                    ? urgent
                      ? `向 @${member.name} 紧急插话（steer）…`
                      : `向 @${member.name} 留言，本轮结束后投递…`
                    : `直接向 @${member.name} 下达指令或追问…`
              }
              value={draft}
              disabled={!canDirectChat || sending}
              onChange={e => setDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void handleChatSubmit()
                }
              }}
            />
            <div className="composer-bar">
              <div className="delivery-switch" role="group" aria-label="直连发送模式">
                <button
                  type="button"
                  aria-pressed={!urgent}
                  disabled={!canDirectChat || sending}
                  onClick={() => setUrgent(false)}
                >
                  普通
                </button>
                <button
                  type="button"
                  aria-pressed={urgent}
                  disabled={!canDirectChat || sending}
                  onClick={() => setUrgent(true)}
                >
                  插话
                </button>
              </div>
              <div className="composer-bar-right">
                <button
                  type="submit"
                  className="primary"
                  aria-label="发送直连消息"
                  title={urgent ? '紧急插话发送' : '发送'}
                  disabled={!canDirectChat || sending || !draft.trim()}
                >
                  <Send size={14} />
                </button>
              </div>
            </div>
          </form>
        </footer>
      </section>

      {/* Right Column: Member Brief, Workspace & Retention, Live Hot Model Switch, Stop/Kill Controls */}
      <aside className="paper swarm-member-inspector">
        <header>
          <button type="button" className="mobile" onClick={() => onTogglePeek(false)}>
            返回对话
          </button>
          <strong>成员工作台</strong>
          <small className="ml-auto">
            第 {member.generation} 代
            {member.queuedDeliveries > 0 ? ` · ${member.queuedDeliveries} 待投递` : ''}
          </small>
        </header>

        <div className="pages swarm-inspector-pages">
          {member.lastError && (
            <div className="account-banner" role="alert" data-tone="error">
              <AlertCircle size={14} />
              <span>最近错误：{member.lastError}</span>
            </div>
          )}

          {/* 1. Member Brief */}
          <section className="account-card">
            <div className="account-card-head">
              <strong>任务简报</strong>
              <small className="ml-auto">
                {SWARM_ROLE_LABELS[member.role]}
                {parentMember ? ` · 由 @${parentMember.name} 拉起` : ''}
              </small>
            </div>
            <p className="swarm-brief-text">{member.brief}</p>
          </section>

          {/* 2. Workspace & Code Retention */}
          <section className="account-card">
            <div className="account-card-head">
              <strong>
                <FolderGit2 size={14} />
                工作区
              </strong>
              <span className="swarm-tag ml-auto">
                {SWARM_WORKSPACE_LABELS[workspace?.kind ?? member.workspaceKind]}
              </span>
              <span
                className="swarm-lifecycle-pill"
                data-lifecycle={effectiveWorkspaceLifecycle}
              >
                {WORKSPACE_LIFECYCLE_LABELS[effectiveWorkspaceLifecycle]}
              </span>
            </div>

            {effectiveWorkspacePath && (
              <div className="swarm-kv-row">
                <small>路径</small>
                <code className="swarm-code-path" title={effectiveWorkspacePath}>
                  {effectiveWorkspacePath}
                </code>
              </div>
            )}

            {effectiveWorkspaceBranch && (
              <div className="swarm-kv-row">
                <small>分支</small>
                <span className="swarm-branch-chip">
                  <GitBranch size={12} />
                  {effectiveWorkspaceBranch}
                  {workspace?.baseRevision ? ` @ ${workspace.baseRevision.slice(0, 8)}` : ''}
                </span>
              </div>
            )}

            <div className="swarm-kv-row">
              <small>访问权限</small>
              <span>{member.access === 'read' ? '只读 (read)' : '可写 (write)'}</span>
            </div>

            {(workspace?.dirty || (workspace?.unmergedCommits ?? 0) > 0) && (
              <div className="swarm-dirty-pills">
                {workspace?.dirty && (
                  <span className="swarm-meta-pill swarm-pill-amber">存在未提交改动</span>
                )}
                {(workspace?.unmergedCommits ?? 0) > 0 && (
                  <span className="swarm-meta-pill swarm-pill-amber">
                    领先基线 {workspace?.unmergedCommits} 个未合并提交
                  </span>
                )}
              </div>
            )}

            {effectiveWorkspaceLifecycle === 'retained' && (
              <div className="swarm-retained-notice" role="status">
                <AlertTriangle size={15} />
                <div>
                  <strong>已为你安全保留代码工作区</strong>
                  <p>
                    {workspace?.retainReason ??
                      '该成员已终止，但其独立工作树中存在未提交改动或未合并提交，系统已保留该目录防止代码丢失。'}
                  </p>
                </div>
              </div>
            )}

            {cleanupSuccess && (
              <div className="account-banner" role="status" data-tone="ok">
                <CheckCircle2 size={14} />
                <span>{cleanupSuccess}</span>
              </div>
            )}

            {cleanupError && (
              <div className="account-banner" role="alert" data-tone="error">
                <AlertCircle size={14} />
                <span>{cleanupError}</span>
              </div>
            )}

            {workspace && workspace.kind === 'share' && workspace.lifecycle !== 'cleaned' && (
              <div className="swarm-cleanup-box">
                {!workspace.canCleanup ? (
                  <p className="account-hint">
                    成员仍在使用该独立工作树，终止成员后才会解锁清理操作。
                  </p>
                ) : confirmForceCleanup ? (
                  <div className="inline-panel">
                    <p>
                      该工作区包含未提交改动或未合并提交，强制清理将永久删除目录且无法恢复。确认已备份或合并后再清理？
                    </p>
                    <div className="inline-panel-row justify-end">
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={cleaningWorkspace}
                        onClick={() => setConfirmForceCleanup(false)}
                      >
                        保留代码
                      </button>
                      <button
                        type="button"
                        className="mini-btn swarm-btn-danger"
                        disabled={cleaningWorkspace}
                        onClick={() => void executeWorkspaceCleanup(true)}
                      >
                        {cleaningWorkspace ? '清理中…' : '确认强制清理'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={cleaningWorkspace}
                    onClick={() => {
                      if (workspaceHasUnsavedWork) {
                        setConfirmForceCleanup(true)
                      } else {
                        void executeWorkspaceCleanup(false)
                      }
                    }}
                  >
                    <Trash2 size={13} />
                    {cleaningWorkspace ? '清理中…' : '清理独立工作区'}
                  </button>
                )}
              </div>
            )}
          </section>

          {/* 3. Live Hot Model Switch */}
          <section className="account-card">
            <div className="account-card-head">
              <strong>
                <Cpu size={14} />
                模型热切换
              </strong>
              <small className="ml-auto" title={member.model ?? '跟随默认模型'}>
                当前：{shortModelLabel(member.model)}
              </small>
            </div>

            <form className="swarm-model-form" onSubmit={e => void handleSwitchModelSubmit(e)}>
              {modelOptions.length > 0 ? (
                <select
                  aria-label="选择成员模型"
                  className="swarm-full-select"
                  value={selectedModel}
                  disabled={!canSwitchModel || switchingModel}
                  onChange={e => {
                    setSelectedModel(e.target.value)
                    setModelError('')
                    setModelSuccess('')
                  }}
                >
                  {!selectedModel && <option value="">选择目标模型…</option>}
                  {selectedModel && !knownQualifiedModels.has(selectedModel) && (
                    <option value={selectedModel}>{selectedModel}</option>
                  )}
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
              ) : (
                <input
                  type="text"
                  className="composer-input"
                  aria-label="目标模型标识"
                  placeholder="例如 providerId/modelId"
                  value={customModel}
                  disabled={!canSwitchModel || switchingModel}
                  onChange={e => {
                    setCustomModel(e.target.value)
                    setModelError('')
                    setModelSuccess('')
                  }}
                />
              )}

              <button
                type="submit"
                className="mini-btn primary-soft"
                disabled={
                  !canSwitchModel ||
                  switchingModel ||
                  !(modelOptions.length > 0 ? selectedModel : customModel).trim() ||
                  (modelOptions.length > 0 && selectedModel === (member.model ?? ''))
                }
              >
                {switchingModel ? '切换中…' : '热切换模型'}
              </button>
            </form>

            {!canSwitchModel && (
              <p className="account-hint">
                {member.state === 'working'
                  ? '成员正在执行当前轮次，请先点击下方「停止」再热切换模型。'
                  : member.state === 'killed'
                    ? '成员已终止，无法切换模型。'
                    : '协作已结束，无法切换模型。'}
              </p>
            )}

            {modelSuccess && (
              <div className="account-banner" role="status" data-tone="ok">
                <CheckCircle2 size={14} />
                <span>{modelSuccess}</span>
              </div>
            )}

            {modelError && (
              <div className="account-banner" role="alert" data-tone="error">
                <AlertCircle size={14} />
                <span>{modelError}</span>
              </div>
            )}
          </section>

          {/* 4. Stop / Kill Lifecycle Controls */}
          <section className="account-card">
            <div className="account-card-head">
              <strong>运行控制</strong>
              <span className="swarm-state-label ml-auto" data-state={member.state}>
                {SWARM_STATE_LABELS[member.state]}
              </span>
            </div>

            {controlError && (
              <div className="account-banner" role="alert" data-tone="error">
                <AlertCircle size={14} />
                <span>{controlError}</span>
              </div>
            )}

            <div className="account-actions">
              <button
                type="button"
                className="mini-btn"
                disabled={member.state !== 'working' || stopping || killing}
                onClick={() => void handleStop()}
              >
                <Square size={12} />
                {stopping ? '停止中…' : '停止'}
              </button>

              {!isCoordinator && member.state !== 'killed' && (
                <button
                  type="button"
                  className="mini-btn swarm-btn-danger"
                  disabled={stopping || killing}
                  onClick={() => setConfirmKill(open => !open)}
                >
                  <Skull size={13} />
                  终止
                </button>
              )}
            </div>

            {isCoordinator && (
              <p className="account-hint">
                协调者不支持单独终止；如需结束本次协作，请返回协作室点击「结束协作」。
              </p>
            )}

            {!isCoordinator && confirmKill && member.state !== 'killed' && (
              <div className="inline-panel">
                <p>
                  终止后该成员将永久下线且不可复活。若其使用独立副本且有未合并改动，代码目录会被自动保留。
                </p>
                <div className="inline-panel-row justify-end">
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={killing}
                    onClick={() => setConfirmKill(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="mini-btn swarm-btn-danger"
                    disabled={killing}
                    onClick={() => void handleKill()}
                  >
                    {killing ? '终止中…' : '确认终止'}
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </aside>
    </>
  )
}
