import type {
  PermissionCard,
  SwarmBackendKind,
  SwarmDecisionRecord,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMessage,
  SwarmMessageKind,
  SwarmMode,
  SwarmSnapshot,
  SwarmStatus,
  SwarmSummary,
  WorkerProfile,
} from '@tiny-bunny/shared-contract';
import type { BadgeProps } from '@/components/ui/badge';

export type SwarmPanelTab = 'members' | 'board' | 'decisions';

export const SWARM_STATUS_META: Record<
  SwarmStatus,
  { readonly label: string; readonly variant: BadgeProps['variant'] }
> = {
  active: { label: '运行中', variant: 'default' },
  completed: { label: '已完成', variant: 'success' },
  stopped: { label: '已停止', variant: 'secondary' },
  failed: { label: '失败', variant: 'destructive' },
};

export const SWARM_MODE_LABELS: Record<SwarmMode, string> = {
  team: '协同团队',
  'direct-worker': '直连工作器',
};

export const MEMBER_ROLE_LABELS: Record<SwarmMemberRole, string> = {
  coordinator: '协调者',
  worker: '执行者',
  verifier: '校验者',
  readonly: '只读',
};

export const MEMBER_STATE_META: Record<
  SwarmMemberState,
  { readonly label: string; readonly variant: BadgeProps['variant'] }
> = {
  pending: { label: '排队中', variant: 'warning' },
  working: { label: '执行中', variant: 'default' },
  waiting: { label: '等待中', variant: 'secondary' },
  stopped: { label: '已停止', variant: 'secondary' },
  killed: { label: '已终止', variant: 'destructive' },
};

export const BACKEND_KIND_LABELS: Record<SwarmBackendKind, string> = {
  builtin: '内置',
  'external-acp': '外部 ACP',
  'external-native': '外部原生',
  'external-cli': '外部 CLI',
};

export const MESSAGE_KIND_LABELS: Record<SwarmMessageKind, string> = {
  brief: '任务简报',
  post: '留言',
  system: '系统',
  decision: '审批',
  finish: '完成',
};

export const DECISION_STATE_LABELS: Record<
  SwarmDecisionRecord['state'],
  string
> = {
  pending: '待审批',
  answered: '已允许',
  denied: '已拒绝',
  canceled: '已取消',
  expired: '已过期',
};

export function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatProfileOptionLabel(profile: WorkerProfile): string {
  if (profile.target.kind === 'builtin') {
    return `${profile.name} (${profile.target.providerId}/${profile.target.modelId})`;
  }
  const modelPart = profile.target.model?.modelId
    ? `:${profile.target.model.modelId}`
    : '';
  return `${profile.name} (${profile.target.backendId}${modelPart})`;
}

export function mergeMessagesBySeq(
  existing: readonly SwarmMessage[],
  incoming: readonly SwarmMessage[],
): readonly SwarmMessage[] {
  const bySeq = new Map<number, SwarmMessage>();
  for (const msg of existing) bySeq.set(msg.seq, msg);
  for (const msg of incoming) bySeq.set(msg.seq, msg);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function mergeDecisionsById(
  existing: readonly SwarmDecisionRecord[],
  incoming: readonly SwarmDecisionRecord[],
): readonly SwarmDecisionRecord[] {
  const byId = new Map<string, SwarmDecisionRecord>();
  for (const item of existing) byId.set(item.id, item);
  for (const item of incoming) {
    const prev = byId.get(item.id);
    if (!prev || item.updatedAt >= prev.updatedAt) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
}

export function toSwarmPermissionCard(
  record: SwarmDecisionRecord,
): PermissionCard {
  const reasonParts: string[] = [];
  if (record.reason) reasonParts.push(record.reason);
  reasonParts.push(
    `来源蜂群：${record.swarmMeta.swarmId} · 成员：@${record.swarmMeta.memberName} (${record.swarmMeta.memberId}) · 工具：${record.toolName}`,
  );
  return {
    id: record.id,
    kind: 'permission',
    at: record.createdAt,
    source: { kind: 'bunny' },
    requester: `@${record.memberName} · ${record.toolName}`,
    target: record.target,
    action: record.action,
    reason: reasonParts.join(' — '),
    ...(record.items && record.items.length > 0 ? { items: record.items } : {}),
    swarmMeta: record.swarmMeta,
    state: 'pending',
  };
}

export function snapshotToSwarmSummary(snap: SwarmSnapshot): SwarmSummary {
  return {
    ...snap.swarm,
    memberCounts: snap.memberCounts,
    pendingDecisions: snap.pendingDecisions,
    lastSeq: snap.lastSeq,
    members: snap.members,
  };
}
