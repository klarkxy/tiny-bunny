import type {
  SwarmDecisionRecord,
  SwarmRecord,
} from '@tiny-bunny/shared-contract';
import { RefreshCw } from 'lucide-react';
import {
  AgentConfirmationCard,
  type AgentConfirmationResolution,
} from '@/components/agent/AgentConfirmationCard';
import { TechnicalDetails } from '@/components/blocks';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { MotionPresence } from '@/lib/motion';
import { DECISION_STATE_LABELS, toSwarmPermissionCard } from './swarm-helpers';

export interface SwarmDecisionsTabProps {
  readonly activeSwarm: SwarmRecord | null;
  readonly pendingDecisions: readonly SwarmDecisionRecord[];
  readonly resolvedDecisions: readonly SwarmDecisionRecord[];
  readonly resolvingDecisionId: string | null;
  readonly canRefresh: boolean;
  readonly onRefresh: () => void;
  readonly onResolve: (
    record: SwarmDecisionRecord,
    label: string,
    payload?: AgentConfirmationResolution,
  ) => void;
}

export function SwarmDecisionsTab({
  activeSwarm,
  pendingDecisions,
  resolvedDecisions,
  resolvingDecisionId,
  canRefresh,
  onRefresh,
  onResolve,
}: SwarmDecisionsTabProps) {
  if (!activeSwarm) {
    return (
      <p className="text-xs text-muted-foreground">
        请先选择蜂群以查看成员审批收件箱。
      </p>
    );
  }

  return (
    <div data-slot="swarm-decision-inbox" className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-muted-foreground">
          独立蜂群审批收件箱（仅支持「仅允许这次 / 拒绝」）
        </span>
        {canRefresh && (
          <Button size="xs" variant="ghost" onClick={onRefresh}>
            <RefreshCw className="size-3" aria-hidden="true" />
            <span>刷新审批</span>
          </Button>
        )}
      </div>

      {pendingDecisions.length === 0 ? (
        <div className="account-card">
          <p className="account-hint">当前蜂群暂无待处理审批请求。</p>
        </div>
      ) : (
        <MotionPresence initial={false}>
          <div className="flex flex-col gap-2.5">
            {pendingDecisions.map((decisionRecord) => (
              <div
                key={decisionRecord.id}
                data-swarm-decision-id={decisionRecord.id}
                data-swarm-scope-id={decisionRecord.swarmMeta.swarmId}
                data-member-scope-id={decisionRecord.swarmMeta.memberId}
                className="flex flex-col gap-1.5"
              >
                <div className="flex flex-wrap items-center gap-1 text-xs">
                  <Badge variant="outline">{activeSwarm.title}</Badge>
                  <Badge variant="default">
                    来自 @{decisionRecord.swarmMeta.memberName}
                  </Badge>
                </div>
                <AgentConfirmationCard
                  card={toSwarmPermissionCard(decisionRecord)}
                  riskHint={decisionRecord.toolName}
                  allowAlwaysSupported={false}
                  submitting={resolvingDecisionId === decisionRecord.id}
                  resolve={(label, payload) =>
                    onResolve(decisionRecord, label, payload)
                  }
                />
                <TechnicalDetails
                  testId={`decision-details-${decisionRecord.id}`}
                  items={[
                    {
                      label: '蜂群编号',
                      value: decisionRecord.swarmMeta.swarmId,
                    },
                    {
                      label: '成员编号',
                      value: decisionRecord.swarmMeta.memberId,
                    },
                    { label: '工具', value: decisionRecord.toolName },
                  ]}
                />
              </div>
            ))}
          </div>
        </MotionPresence>
      )}

      {resolvedDecisions.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t border-border pt-2">
          <span className="text-xs font-medium text-faint">
            已处理审批记录（{resolvedDecisions.length}）
          </span>
          {resolvedDecisions.map((item) => (
            <div
              key={item.id}
              className="flex flex-col gap-1 rounded-sm border border-border bg-background px-2.5 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <strong className="text-foreground">@{item.memberName}</strong>
                <span className="text-muted-foreground">{item.action}</span>
                <Badge
                  variant={
                    item.state === 'answered'
                      ? 'success'
                      : item.state === 'denied'
                        ? 'destructive'
                        : 'secondary'
                  }
                  className="ml-auto"
                >
                  {DECISION_STATE_LABELS[item.state]}
                </Badge>
              </div>
              <code className="break-all whitespace-pre-wrap font-mono text-xs text-muted-foreground">
                {item.target}
              </code>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
