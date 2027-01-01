import type { SwarmSummary } from '@tiny-bunny/shared-contract';
import { ChevronRight, ShieldAlert, Users } from 'lucide-react';
import { m } from 'motion/react';
import { memo, useEffect, useState } from 'react';
import { LiveStatusRegion } from '@/AccessiblePrimitives';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  MOTION_EASE_OUT,
  MOTION_PANEL_ANIMATE,
  MOTION_PANEL_EXIT,
  MOTION_PANEL_INITIAL,
  MotionPresence,
  resolveTransition,
} from '@/lib/motion';

export type SwarmStripTargetTab = 'members' | 'board' | 'decisions';

export interface SwarmStripProps {
  readonly swarms: readonly SwarmSummary[];
  readonly onOpenSwarm: (options?: {
    readonly swarmId?: string;
    readonly tab?: SwarmStripTargetTab;
  }) => void;
}

/**
 * Compact narrow-rail strip shown beneath the chat header whenever at least one
 * Swarm is active or has pending member decisions. Renders nothing when idle so
 * the calm chat rail stays clutter-free.
 */
export const SwarmStrip = memo(function SwarmStrip({
  swarms,
  onOpenSwarm,
}: SwarmStripProps) {
  const activeSwarms = swarms.filter((s) => s.status === 'active');
  const totalPendingDecisions = swarms.reduce(
    (sum, s) => sum + s.pendingDecisions,
    0,
  );
  const visible = activeSwarms.length > 0 || totalPendingDecisions > 0;

  let workingCount = 0;
  let queuedCount = 0;
  let waitingCount = 0;
  for (const swarm of activeSwarms) {
    workingCount += swarm.memberCounts.working;
    queuedCount += swarm.memberCounts.pending;
    waitingCount += swarm.memberCounts.waiting;
  }

  const firstDecisionSwarm = swarms.find((s) => s.pendingDecisions > 0);
  const primarySwarm = activeSwarms[0] ?? firstDecisionSwarm;

  const liveSummary = visible
    ? `活跃蜂群 ${activeSwarms.length} 个，${workingCount} 运行，${queuedCount} 排队，${waitingCount} 等待${
        totalPendingDecisions > 0 ? `，${totalPendingDecisions} 项待审批` : ''
      }`
    : '';
  const [announcedSummary, setAnnouncedSummary] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAnnouncedSummary(liveSummary);
    }, 1000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [liveSummary]);

  return (
    <>
      <LiveStatusRegion
        message={announcedSummary}
        politeness="polite"
        visuallyHidden
      />
      <MotionPresence initial={false}>
        {visible && (
          <m.section
            key="swarm-strip"
            data-slot="swarm-strip"
            aria-label="活跃蜂群概览"
            initial={MOTION_PANEL_INITIAL}
            animate={MOTION_PANEL_ANIMATE}
            exit={MOTION_PANEL_EXIT}
            transition={resolveTransition(MOTION_EASE_OUT)}
            className="flex flex-wrap items-center gap-2 border-b border-border bg-secondary/75 px-3.5 py-2 text-xs text-foreground"
          >
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
              <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                <Users
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span>
                  蜂群 <AnimatedNumber value={activeSwarms.length} />
                </span>
              </span>
              <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                <span data-swarm-metric="working">
                  <AnimatedNumber value={workingCount} /> 运行
                </span>
                <span data-swarm-metric="queued">
                  <AnimatedNumber value={queuedCount} /> 排队
                </span>
                <span data-swarm-metric="waiting">
                  <AnimatedNumber value={waitingCount} /> 等待
                </span>
              </span>
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              {totalPendingDecisions > 0 && (
                <Button
                  variant="soft"
                  size="sm"
                  data-swarm-action="open-decisions"
                  className="h-6 min-h-6 rounded-full px-2 text-xs font-semibold"
                  onClick={() =>
                    onOpenSwarm({
                      swarmId: firstDecisionSwarm?.id,
                      tab: 'decisions',
                    })
                  }
                >
                  <ShieldAlert className="size-3 shrink-0" aria-hidden="true" />
                  <span>
                    待审批 <AnimatedNumber value={totalPendingDecisions} />
                  </span>
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                data-swarm-action="open-panel"
                onClick={() =>
                  onOpenSwarm({
                    swarmId: primarySwarm?.id,
                    tab: totalPendingDecisions > 0 ? 'decisions' : 'members',
                  })
                }
              >
                <span>查看</span>
                <ChevronRight className="size-3.5" aria-hidden="true" />
              </Button>
            </div>

            {primarySwarm && (
              <div className="sr-only">
                <Badge variant="secondary">{primarySwarm.title}</Badge>
              </div>
            )}
          </m.section>
        )}
      </MotionPresence>
    </>
  );
});
