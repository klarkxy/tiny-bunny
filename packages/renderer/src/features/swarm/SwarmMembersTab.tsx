import type {
  SwarmMemberRecord,
  SwarmRecord,
} from '@tiny-bunny/shared-contract';
import {
  AlertTriangle,
  Clock,
  Copy,
  GitBranch,
  OctagonX,
  Square,
} from 'lucide-react';
import { m } from 'motion/react';
import {
  type TechnicalDetailItem,
  TechnicalDetails,
} from '@/components/blocks';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  COPY_GLOSSARY,
  copyTextToClipboard,
  formatBuiltinProfileLabel,
  formatRelativeWorktreeDisplay,
  formatRuntimeErrorDetail,
} from '@/lib/copy';
import {
  MOTION_CARD_ANIMATE,
  MOTION_CARD_EXIT,
  MOTION_CARD_INITIAL,
  MOTION_CARD_TRANSITION,
  resolveTransition,
} from '@/lib/motion';
import {
  BACKEND_KIND_LABELS,
  MEMBER_ROLE_LABELS,
  MEMBER_STATE_META,
} from './swarm-helpers';

export interface SwarmMembersTabProps {
  readonly activeSwarm: SwarmRecord | null;
  readonly members: readonly SwarmMemberRecord[];
  readonly loadingDetail: boolean;
  readonly busyMemberId: string | null;
  readonly canStopMember: boolean;
  readonly canKillMember: boolean;
  readonly onStopMember: (member: SwarmMemberRecord) => void;
  readonly onRequestKillMember: (member: SwarmMemberRecord) => void;
  readonly onNotify?: (message: string) => void;
}

export function SwarmMembersTab({
  activeSwarm,
  members,
  loadingDetail,
  busyMemberId,
  canStopMember,
  canKillMember,
  onStopMember,
  onRequestKillMember,
  onNotify,
}: SwarmMembersTabProps) {
  if (!activeSwarm) {
    return (
      <div className="account-card">
        <p className="account-hint">
          当前还没有蜂群任务。点击右上角「发起蜂群」让多位助手一起协作。
        </p>
      </div>
    );
  }
  if (loadingDetail && members.length === 0) {
    return <p className="text-xs text-muted-foreground">正在加载成员名册…</p>;
  }
  if (members.length === 0) {
    return <p className="text-xs text-muted-foreground">该蜂群暂无成员。</p>;
  }

  const swarmActive = activeSwarm.status === 'active';

  const handleCopyWorktreePath = async (worktreePath: string) => {
    const ok = await copyTextToClipboard(worktreePath);
    onNotify?.(
      ok
        ? COPY_GLOSSARY.copyFullPathSuccess
        : COPY_GLOSSARY.copyFullPathFailure,
    );
  };

  return (
    <div data-slot="swarm-member-roster" className="flex flex-col gap-2">
      {members.map((member) => {
        const stateMeta = MEMBER_STATE_META[member.state];
        const isQueued =
          member.queuePosition !== undefined ||
          (member.blockedBy && member.blockedBy.length > 0);
        const memberBusy = busyMemberId === member.id;
        const showStop =
          swarmActive &&
          canStopMember &&
          member.state !== 'stopped' &&
          member.state !== 'killed';
        const showKill =
          swarmActive &&
          canKillMember &&
          member.role !== 'coordinator' &&
          member.state !== 'killed';
        const profileLabel = formatBuiltinProfileLabel(member.profileId);
        const relativeWorktree = member.worktreePath
          ? formatRelativeWorktreeDisplay(member.worktreePath)
          : '';
        const detailItems: TechnicalDetailItem[] = [
          { label: '成员编号', value: member.id },
          { label: '配置档', value: member.profileId },
          { label: '执行方式', value: member.backendKind },
        ];
        if (member.resolvedModel) {
          detailItems.push({ label: '模型', value: member.resolvedModel });
        }
        if (member.fallbackFromProfileId) {
          detailItems.push({
            label: '回退来源',
            value: member.fallbackFromProfileId,
          });
        }
        if (member.blockedBy && member.blockedBy.length > 0) {
          detailItems.push({
            label: '等待限制',
            value: member.blockedBy.join('、'),
          });
        }

        return (
          <m.article
            key={member.id}
            data-member-id={member.id}
            data-member-name={member.name}
            data-member-state={member.state}
            initial={MOTION_CARD_INITIAL}
            animate={MOTION_CARD_ANIMATE}
            exit={MOTION_CARD_EXIT}
            transition={resolveTransition(MOTION_CARD_TRANSITION)}
            className="flex flex-col gap-1.5 rounded-md border border-border bg-background p-3 text-xs"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <strong className="text-sm text-foreground">
                @{member.name}
              </strong>
              <Badge variant="outline">{MEMBER_ROLE_LABELS[member.role]}</Badge>
              <Badge variant={stateMeta.variant}>{stateMeta.label}</Badge>
              <Badge variant="secondary">
                {BACKEND_KIND_LABELS[member.backendKind]}
              </Badge>
              <Badge
                variant={
                  member.access === 'read-write' ? 'warning' : 'secondary'
                }
              >
                {member.access === 'read-write' ? '读写' : '只读'}
              </Badge>

              {(showStop || showKill) && (
                <div className="ml-auto flex items-center gap-1">
                  {showStop && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={memberBusy}
                      aria-label={`停止成员 @${member.name}`}
                      data-testid={`swarm-member-stop-${member.id}`}
                      onClick={() => onStopMember(member)}
                    >
                      <Square className="size-3" aria-hidden="true" />
                      <span>{memberBusy ? '处理中…' : '停止'}</span>
                    </Button>
                  )}
                  {showKill && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={memberBusy}
                      aria-label={`终止成员 @${member.name}`}
                      data-testid={`swarm-member-kill-${member.id}`}
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => onRequestKillMember(member)}
                    >
                      <OctagonX className="size-3.5" aria-hidden="true" />
                      <span>终止</span>
                    </Button>
                  )}
                </div>
              )}
            </div>

            {profileLabel !== member.profileId && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span>助手：{profileLabel}</span>
                {member.fallbackFromProfileId && (
                  <Badge variant="warning">已自动切换备用助手</Badge>
                )}
              </div>
            )}

            {(member.branch || relativeWorktree) && (
              <div
                data-slot="member-worktree-badge"
                className="flex items-center gap-1.5 rounded-sm border border-border bg-card px-2 py-1.5 text-xs leading-relaxed text-foreground"
              >
                <GitBranch
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1 break-all font-mono">
                  {member.branch && <div>分支：{member.branch}</div>}
                  {relativeWorktree && (
                    <div className="text-muted-foreground">
                      目录：{relativeWorktree}
                    </div>
                  )}
                </div>
                {member.worktreePath && (
                  <Button
                    variant="ghost"
                    size="xs"
                    className="shrink-0"
                    data-testid={`copy-member-worktree-${member.id}`}
                    onClick={() =>
                      void handleCopyWorktreePath(member.worktreePath ?? '')
                    }
                  >
                    <Copy className="size-3" aria-hidden="true" />
                    <span>{COPY_GLOSSARY.copyFullPathLabel}</span>
                  </Button>
                )}
              </div>
            )}

            {isQueued && (
              <div
                data-slot="member-queue-badge"
                className="flex flex-wrap items-center gap-1.5 rounded-sm border border-warning/40 bg-warning-soft px-2 py-1.5 text-xs"
              >
                <Clock
                  className="size-3.5 shrink-0 text-warning"
                  aria-hidden="true"
                />
                {member.queuePosition !== undefined && (
                  <Badge variant="warning">
                    排队中 · 第 {member.queuePosition} 位
                  </Badge>
                )}
                {member.blockedBy && member.blockedBy.length > 0 && (
                  <span className="text-muted-foreground">
                    正在等待同时运行名额
                  </span>
                )}
              </div>
            )}

            {member.lastError && (
              <div
                role="alert"
                className="flex items-start gap-1.5 rounded-sm border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
              >
                <AlertTriangle
                  className="mt-0.5 size-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span className="break-words">
                  {formatRuntimeErrorDetail(member.lastError, member.lastError)}
                </span>
              </div>
            )}

            <TechnicalDetails
              items={detailItems}
              testId={`member-details-${member.id}`}
            />
          </m.article>
        );
      })}
    </div>
  );
}
