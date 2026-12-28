import { useState, type FormEvent } from 'react'
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  MessageSquarePlus,
  Network,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react'
import type {
  InlineCard,
  SwarmMember,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmPostMessageInput,
  SwarmStopReason,
  SwarmSummary,
  SwarmWorkspaceKind,
} from '@tiny-bunny/shared-contract'
import { Request, type RequestResolution } from './Chat'

export const SWARM_STATE_LABELS: Record<SwarmMemberState, string> = {
  working: '运行中',
  waiting: '待命中',
  stopped: '已停止',
  killed: '已终止',
}

export const SWARM_STOP_REASON_LABELS: Record<Exclude<SwarmStopReason, null>, string> = {
  restart: '重启恢复',
  manual: '手动停止',
  failure: '异常中断',
}

export const SWARM_ROLE_LABELS: Record<SwarmMemberRole, string> = {
  'swarm-coordinator': '协调者',
  'swarm-worker': '执行成员',
  'swarm-readonly': '只读审查',
}

export const SWARM_WORKSPACE_LABELS: Record<SwarmWorkspaceKind, string> = {
  inherit: '继承工作区',
  share: '独立副本',
  branch: '隔离分支',
}

export function shortModelLabel(model?: string): string {
  if (!model) return '默认模型'
  const parts = model.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? model
}

export function formatSwarmTime(iso?: string): string {
  if (!iso) return ''
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso.slice(11, 16)
  return parsed.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

export function extractMentionsFromText(
  text: string,
  validNames: readonly string[],
): readonly string[] {
  const validSet = new Set(validNames.map(n => n.toLowerCase()))
  const found = new Set<string>()
  const regex = /@([a-zA-Z0-9_-]+)/gu
  let match = regex.exec(text)
  while (match) {
    const token = match[1]?.toLowerCase()
    if (token === 'all') {
      found.add('all')
    } else if (token && validSet.has(token)) {
      const exact = validNames.find(n => n.toLowerCase() === token)
      if (exact) found.add(exact)
    }
    match = regex.exec(text)
  }
  return [...found]
}

export interface SwarmDecisionInboxProps {
  readonly cards: readonly InlineCard[]
  readonly allowAlwaysByCardId: Readonly<Record<string, boolean>>
  readonly submittingCardId?: string
  readonly onResolveCard: (
    card: InlineCard,
    result: string,
    name?: string,
    payload?: RequestResolution,
  ) => void
  readonly onInspectMember?: (swarmId: string, memberId: string) => void
}

export function SwarmDecisionInbox({
  cards,
  allowAlwaysByCardId,
  submittingCardId,
  onResolveCard,
  onInspectMember,
}: SwarmDecisionInboxProps) {
  if (cards.length === 0) return null
  return (
    <div className="swarm-inbox-list" role="region" aria-label="等待决定的协作请求">
      {cards.map(card => (
        <div key={card.id} className="swarm-inbox-item">
          <div className="swarm-inbox-source">
            <span className="swarm-mention-chip">
              @{card.memberName ?? card.requester}
            </span>
            <small className="truncate">{card.target}</small>
            {card.swarmId && card.memberId && onInspectMember && (
              <button
                type="button"
                className="link ml-auto"
                onClick={() => onInspectMember(card.swarmId!, card.memberId!)}
              >
                查看成员
                <ChevronRight size={13} />
              </button>
            )}
          </div>
          <Request
            card={card}
            resolve={(result, name, payload) => onResolveCard(card, result, name, payload)}
            allowAlwaysSupported={
              card.kind === 'permission' ? Boolean(allowAlwaysByCardId[card.id]) : false
            }
            submitting={submittingCardId === card.id}
          />
        </div>
      ))}
    </div>
  )
}

export interface SwarmCardProps {
  readonly swarm: SwarmSummary
  readonly pendingCards: readonly InlineCard[]
  readonly allowAlwaysByCardId: Readonly<Record<string, boolean>>
  readonly submittingCardId?: string
  readonly latestSnippet?: string
  readonly onOpenOverview: (swarmId: string) => void
  readonly onInspectMember: (swarmId: string, memberId: string) => void
  readonly onInterject: (swarmId: string, input: SwarmPostMessageInput) => Promise<void>
  readonly onResolveCard: (
    card: InlineCard,
    result: string,
    name?: string,
    payload?: RequestResolution,
  ) => void
  readonly onDismissFinished?: (swarmId: string) => void
}

export function SwarmCard({
  swarm,
  pendingCards,
  allowAlwaysByCardId,
  submittingCardId,
  latestSnippet,
  onOpenOverview,
  onInspectMember,
  onInterject,
  onResolveCard,
  onDismissFinished,
}: SwarmCardProps) {
  const [inboxOpen, setInboxOpen] = useState(false)
  const [interjectOpen, setInterjectOpen] = useState(false)
  const [interjectTarget, setInterjectTarget] = useState('coordinator')
  const [interjectText, setInterjectText] = useState('')
  const [interjectUrgent, setInterjectUrgent] = useState(true)
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')

  const liveMembers = swarm.members.filter(m => m.state !== 'killed')
  const coordinator = swarm.members.find(m => m.id === swarm.coordinatorMemberId)
  const pendingCount = Math.max(pendingCards.length, swarm.pendingApprovals)
  const statusSummary =
    swarm.status === 'finished'
      ? swarm.summary || '协作已完成，可进入协作室查看总结与产出'
      : latestSnippet || swarm.goal

  const countParts: string[] = []
  if (swarm.memberCounts.working > 0) countParts.push(`${swarm.memberCounts.working} 运行中`)
  if (swarm.memberCounts.waiting > 0) countParts.push(`${swarm.memberCounts.waiting} 待命`)
  if (swarm.memberCounts.stopped > 0) countParts.push(`${swarm.memberCounts.stopped} 已停`)
  if (countParts.length === 0) countParts.push(`${swarm.memberCounts.total} 成员`)

  async function submitInterject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = interjectText.trim()
    if (!text || sending) return
    setSending(true)
    setSendError('')
    try {
      const targetName =
        interjectTarget === 'coordinator'
          ? (coordinator?.name ?? 'coordinator')
          : interjectTarget
      const inlineMentions = extractMentionsFromText(
        text,
        swarm.members.map(m => m.name),
      )
      const mentions = Array.from(
        new Set([targetName, ...inlineMentions].filter(Boolean)),
      )
      await onInterject(swarm.id, {
        text,
        mentions,
        urgent: interjectUrgent,
      })
      setInterjectText('')
      setInterjectOpen(false)
    } catch (err) {
      setSendError(err instanceof Error ? err.message : '插话发送失败，请重试')
    } finally {
      setSending(false)
    }
  }

  return (
    <article className="swarm-card" data-status={swarm.status}>
      <div className="swarm-card-head">
        <span className="swarm-card-icon" aria-hidden="true">
          <Network size={14} />
        </span>
        <strong className="truncate" title={swarm.title}>
          {swarm.title}
        </strong>
        <span className="swarm-status-pill" data-status={swarm.status}>
          {swarm.status === 'active'
            ? countParts.join(' · ')
            : swarm.status === 'finished'
              ? '已完成'
              : '已归档'}
        </span>
        {swarm.status !== 'active' && onDismissFinished && (
          <button
            type="button"
            className="icon-xs ml-auto"
            title="从当前条收起（仍可在协作室查看）"
            aria-label="收起已完成协作卡片"
            onClick={() => onDismissFinished(swarm.id)}
          >
            <X size={13} />
          </button>
        )}
      </div>

      <p className="swarm-card-line" title={statusSummary}>
        {statusSummary}
      </p>

      {swarm.members.length > 0 && (
        <div className="swarm-dots-row" aria-label="成员状态">
          {swarm.members.slice(0, 6).map((member: SwarmMember) => (
            <button
              key={member.id}
              type="button"
              className="swarm-dot-chip"
              title={`${member.name} · ${SWARM_ROLE_LABELS[member.role]} · ${SWARM_STATE_LABELS[member.state]}`}
              onClick={() => onInspectMember(swarm.id, member.id)}
            >
              <i className="swarm-dot" data-state={member.state} />
              <span className="truncate">{member.name}</span>
            </button>
          ))}
          {swarm.members.length > 6 && (
            <small className="swarm-dot-more">+{swarm.members.length - 6}</small>
          )}
        </div>
      )}

      <div className="swarm-card-actions">
        {pendingCount > 0 && (
          <button
            type="button"
            className="swarm-inbox-badge"
            aria-expanded={inboxOpen}
            onClick={() => setInboxOpen(open => !open)}
          >
            <ShieldAlert size={13} />
            <span>{pendingCount} 项等待决定</span>
            {inboxOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
        )}
        <div className="swarm-card-quick ml-auto">
          {swarm.status === 'active' && (
            <button
              type="button"
              className="mini-btn"
              aria-expanded={interjectOpen}
              onClick={() => {
                setInterjectOpen(open => !open)
                setSendError('')
              }}
            >
              <MessageSquarePlus size={13} />
              插话
            </button>
          )}
          <button
            type="button"
            className="mini-btn primary-soft"
            onClick={() => onOpenOverview(swarm.id)}
          >
            查看进展
            <ChevronRight size={13} />
          </button>
        </div>
      </div>

      {inboxOpen && (
        <div className="swarm-inbox-drawer">
          {pendingCards.length > 0 ? (
            <SwarmDecisionInbox
              cards={pendingCards}
              allowAlwaysByCardId={allowAlwaysByCardId}
              submittingCardId={submittingCardId}
              onResolveCard={onResolveCard}
              onInspectMember={onInspectMember}
            />
          ) : (
            <p className="swarm-empty-hint">等待同步审批详情，可点击「查看进展」查看成员状态。</p>
          )}
        </div>
      )}

      {interjectOpen && swarm.status === 'active' && (
        <form className="swarm-interject-form" onSubmit={e => void submitInterject(e)}>
          <div className="swarm-interject-meta">
            <label className="swarm-inline-select">
              <span>发给</span>
              <select
                aria-label="插话对象"
                value={interjectTarget}
                disabled={sending}
                onChange={e => setInterjectTarget(e.target.value)}
              >
                <option value="coordinator">
                  @{coordinator?.name ?? 'coordinator'}（协调者）
                </option>
                <option value="all">@all（全员）</option>
                {liveMembers
                  .filter(m => m.id !== swarm.coordinatorMemberId)
                  .map(m => (
                    <option key={m.id} value={m.name}>
                      @{m.name}
                    </option>
                  ))}
              </select>
            </label>
            <label className="swarm-urgent-check ml-auto">
              <input
                type="checkbox"
                checked={interjectUrgent}
                disabled={sending}
                onChange={e => setInterjectUrgent(e.target.checked)}
              />
              <span>紧急插话</span>
            </label>
          </div>
          <div className="inline-panel-row">
            <input
              type="text"
              className="composer-input"
              aria-label="向协作室插话"
              placeholder="补充约束、纠偏方向或给成员留一句提示…"
              value={interjectText}
              disabled={sending}
              autoFocus
              onChange={e => setInterjectText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape' && !sending) {
                  setInterjectOpen(false)
                }
              }}
            />
            <button
              type="submit"
              className="mini-btn primary-soft"
              disabled={sending || !interjectText.trim()}
            >
              <Send size={12} />
              {sending ? '发送中' : '发送'}
            </button>
          </div>
          {sendError && (
            <p className="swarm-error-line" role="alert">
              <AlertCircle size={13} />
              {sendError}
            </p>
          )}
        </form>
      )}
    </article>
  )
}

export interface SwarmStripProps {
  readonly swarms: readonly SwarmSummary[]
  readonly pendingCards: readonly InlineCard[]
  readonly allowAlwaysByCardId: Readonly<Record<string, boolean>>
  readonly submittingCardId?: string
  readonly latestSnippetBySwarmId: Readonly<Record<string, string>>
  readonly dismissedFinishedIds: readonly string[]
  readonly onOpenOverview: (swarmId: string) => void
  readonly onInspectMember: (swarmId: string, memberId: string) => void
  readonly onInterject: (swarmId: string, input: SwarmPostMessageInput) => Promise<void>
  readonly onResolveCard: (
    card: InlineCard,
    result: string,
    name?: string,
    payload?: RequestResolution,
  ) => void
  readonly onDismissFinished: (swarmId: string) => void
}

export function SwarmStrip({
  swarms,
  pendingCards,
  allowAlwaysByCardId,
  submittingCardId,
  latestSnippetBySwarmId,
  dismissedFinishedIds,
  onOpenOverview,
  onInspectMember,
  onInterject,
  onResolveCard,
  onDismissFinished,
}: SwarmStripProps) {
  const visible = swarms.filter(
    s => s.status === 'active' || !dismissedFinishedIds.includes(s.id),
  )
  if (visible.length === 0) return null

  return (
    <section className="swarm-strip" aria-label="多智能体协作进展">
      {visible.slice(0, 3).map(swarm => (
        <SwarmCard
          key={swarm.id}
          swarm={swarm}
          pendingCards={pendingCards.filter(c => c.swarmId === swarm.id)}
          allowAlwaysByCardId={allowAlwaysByCardId}
          submittingCardId={submittingCardId}
          latestSnippet={latestSnippetBySwarmId[swarm.id]}
          onOpenOverview={onOpenOverview}
          onInspectMember={onInspectMember}
          onInterject={onInterject}
          onResolveCard={onResolveCard}
          onDismissFinished={onDismissFinished}
        />
      ))}
    </section>
  )
}
