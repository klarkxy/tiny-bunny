import type {
  SwarmMemberRecord,
  SwarmRecord,
} from '@tiny-bunny/shared-contract';
import {
  AlertTriangle,
  Clock,
  GitBranch,
  OctagonX,
  Square,
} from 'lucide-react';
import { m } from 'motion/react';
import { LiveStatusRegion } from '@/AccessiblePrimitives';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
}: SwarmMembersTabProps) {
  const loadingMessage =
    activeSwarm && loadingDetail && members.length === 0
      ? '正在加载成员名册…'
      : null;

  const swarmActive = activeSwarm?.status === 'active';

  return (
    <>
      <LiveStatusRegion
        message={loadingMessage}
        politeness="polite"
        className="text-xs text-muted-foreground"
      />
      {!activeSwarm ? (
        <div className="account-card">
          <p className="account-hint">
            当前还没有蜂群任务。点击右上角「发起蜂群」从已启用的工作器配置档中启动协同任务。
          </p>
        </div>
      ) : loadingDetail && members.length === 0 ? null : members.length ===
        0 ? (
        <p className="text-xs text-muted-foreground">该蜂群暂无成员。</p>
      ) : (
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
                className="flex flex-col gap-1.5 rounded-[11px] border border-border bg-background p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <h4 className="m-0 text-[13px] font-semibold text-foreground">
                    @{member.name}
                  </h4>
                  <Badge variant="outline">
                    {MEMBER_ROLE_LABELS[member.role]}
                  </Badge>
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
                          size="xs"
                          variant="outline"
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
                          size="xs"
                          variant="ghost"
                          disabled={memberBusy}
                          aria-label={`终止成员 @${member.name}`}
                          data-testid={`swarm-member-kill-${member.id}`}
                          className="text-destructive hover:text-destructive"
                          onClick={() => onRequestKillMember(member)}
                        >
                          <OctagonX className="size-3" aria-hidden="true" />
                          <span>终止</span>
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-muted-foreground">
                  <span>
                    配置档：
                    <code className="font-mono text-foreground">
                      {member.profileId}
                    </code>
                  </span>
                  {member.fallbackFromProfileId && (
                    <Badge variant="warning">
                      回退自 {member.fallbackFromProfileId}
                    </Badge>
                  )}
                  {member.resolvedModel && (
                    <span className="break-all font-mono text-foreground">
                      模型：{member.resolvedModel}
                    </span>
                  )}
                </div>

                {(member.branch || member.worktreePath) && (
                  <div
                    data-slot="member-worktree-badge"
                    className="flex items-start gap-1.5 rounded-[8px] border border-border bg-card px-2 py-1.5 font-mono text-[11px] leading-relaxed text-foreground"
                  >
                    <GitBranch
                      className="mt-0.5 size-3.5 shrink-0 text-primary"
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1 break-all whitespace-pre-wrap">
                      {member.branch && <div>分支：{member.branch}</div>}
                      {member.worktreePath && (
                        <div className="text-muted-foreground">
                          Worktree：{member.worktreePath}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {isQueued && (
                  <div
                    data-slot="member-queue-badge"
                    className="flex flex-wrap items-center gap-1.5 rounded-[8px] border border-warning/40 bg-secondary/75 px-2 py-1.5 text-[11.5px]"
                  >
                    <Clock
                      className="size-3.5 shrink-0 text-warning"
                      aria-hidden="true"
                    />
                    {member.queuePosition !== undefined && (
                      <Badge variant="warning">
                        队列位次 #{member.queuePosition}
                      </Badge>
                    )}
                    {member.blockedBy && member.blockedBy.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-muted-foreground">
                          受限于并发桶：
                        </span>
                        {member.blockedBy.map((bucket) => (
                          <Badge
                            key={bucket}
                            variant="outline"
                            className="break-all font-mono text-[10.5px]"
                          >
                            {bucket}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {member.lastError && (
                  <div
                    role="alert"
                    className="flex items-start gap-1.5 rounded-[8px] border border-destructive/40 bg-accent px-2 py-1.5 text-[11.5px] text-destructive"
                  >
                    <AlertTriangle
                      className="mt-0.5 size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="break-words">{member.lastError}</span>
                  </div>
                )}
              </m.article>
            );
          })}
        </div>
      )}
    </>
  );
}
