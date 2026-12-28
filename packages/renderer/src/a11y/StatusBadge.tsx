import { AlertTriangle, CheckCircle2, Clock, Loader2, Square, XCircle } from 'lucide-react'

export type TaskStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | string

const STATUS_META: Record<string, { label: string; tone: 'muted' | 'amber' | 'green' | 'rose' }> = {
  queued: { label: '排队中', tone: 'muted' },
  running: { label: '进行中', tone: 'amber' },
  waiting: { label: '待确认', tone: 'amber' },
  completed: { label: '已完成', tone: 'green' },
  failed: { label: '失败', tone: 'rose' },
  stopped: { label: '已停下', tone: 'muted' },
}

export interface StatusBadgeProps {
  readonly state: TaskStatus
  readonly label?: string
}

/**
 * Pairs a distinct icon and text label so task status is never conveyed by
 * color alone (WCAG 2.2 SC 1.4.1 & SC 1.1.1).
 */
export function StatusBadge({ state, label }: StatusBadgeProps) {
  const meta = STATUS_META[state] ?? { label: state, tone: 'muted' as const }
  const text = label ?? meta.label
  return (
    <span className="status-badge" data-state={state} data-tone={meta.tone}>
      <span aria-hidden="true" className="inline-flex items-center">
        {state === 'completed' ? (
          <CheckCircle2 size={13} />
        ) : state === 'waiting' ? (
          <AlertTriangle size={13} />
        ) : state === 'failed' ? (
          <XCircle size={13} />
        ) : state === 'running' ? (
          <Loader2 size={13} />
        ) : state === 'stopped' ? (
          <Square size={11} />
        ) : (
          <Clock size={13} />
        )}
      </span>
      <span>{text}</span>
    </span>
  )
}
