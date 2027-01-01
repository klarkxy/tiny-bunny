import type {
  Board as BoardData,
  InlineCard,
  SwarmSummary,
} from '@tiny-bunny/shared-contract';
import { ChevronRight, Plus, Users } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { FilterChipGroup, type FilterChipItem } from '@/AccessiblePrimitives';
import { SidePanelHeader } from '@/components/blocks';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  formatShortTime,
  SWARM_MODE_LABELS,
  SWARM_STATUS_META,
} from '@/features/swarm/swarm-helpers';
import { getTaskStateLabel } from './task-helpers';

export interface TaskListViewProps {
  readonly board: BoardData;
  readonly pendingCards: readonly InlineCard[];
  readonly swarms: readonly SwarmSummary[];
  readonly asideRef?: React.RefObject<HTMLElement | null>;
  readonly onSelectTask: (taskId: string, trigger?: HTMLElement) => void;
  readonly onOpenSwarm: (swarmId?: string, trigger?: HTMLElement) => void;
  readonly onOpenDrawer?: () => void;
  readonly onClose: () => void;
}

export const TaskListView = memo(function TaskListView({
  board,
  pendingCards,
  swarms,
  asideRef: externalAsideRef,
  onSelectTask,
  onOpenSwarm,
  onOpenDrawer,
  onClose,
}: TaskListViewProps) {
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const localAsideRef = useRef<HTMLElement | null>(null);
  const asideRef = externalAsideRef ?? localAsideRef;

  const spaceFilters = useMemo(() => {
    const nameById = new Map<string, string>();
    for (const task of board.tasks) {
      if (task.spaceId && !nameById.has(task.spaceId)) {
        nameById.set(task.spaceId, task.spaceName?.trim() || task.spaceId);
      }
    }
    const nameCounts = new Map<string, number>();
    for (const name of nameById.values()) {
      nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }
    return [...nameById.entries()].map(([id, name]) => ({
      id,
      label:
        (nameCounts.get(name) ?? 0) > 1 ? `${name} (${id.slice(-6)})` : name,
    }));
  }, [board.tasks]);

  useEffect(() => {
    if (
      selectedSpaceId &&
      !spaceFilters.some((s) => s.id === selectedSpaceId)
    ) {
      setSelectedSpaceId(null);
    }
  }, [selectedSpaceId, spaceFilters]);

  const spaceFilterItems: FilterChipItem[] = [
    {
      id: '__all__',
      label: '全部',
      pressed: selectedSpaceId === null,
      onClick: () => setSelectedSpaceId(null),
    },
    ...spaceFilters.map((space) => ({
      id: space.id,
      label: space.label,
      pressed: selectedSpaceId === space.id,
      onClick: () => setSelectedSpaceId(space.id),
    })),
  ];

  const visibleTasks = selectedSpaceId
    ? board.tasks.filter((t) => t.spaceId === selectedSpaceId)
    : board.tasks;

  return (
    <aside
      ref={asideRef}
      tabIndex={-1}
      className="tb-side"
      aria-label="任务"
      data-testid="tasks-list-view"
    >
      <SidePanelHeader
        title="任务"
        trailing={
          <Button
            variant="secondary"
            size="sm"
            data-testid="tasks-open-swarm-btn"
            onClick={(e) => onOpenSwarm(undefined, e.currentTarget)}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>蜂群</span>
          </Button>
        }
        onClose={onClose}
        closeLabel="关闭任务列表"
      />

      <div className="pages flex flex-col gap-3">
        {spaceFilters.length > 0 && (
          <FilterChipGroup
            label="按空间筛选"
            className="tb-chips"
            items={spaceFilterItems}
          />
        )}

        {swarms.length > 0 && (
          <section className="flex flex-col gap-1" aria-label="蜂群任务">
            <div className="tb-section-label">蜂群协同任务</div>
            {swarms.map((swarm) => {
              const statusMeta = SWARM_STATUS_META[swarm.status];
              return (
                <Button
                  key={swarm.id}
                  variant="ghost"
                  className="tb-list-row h-auto w-full justify-start font-normal whitespace-normal"
                  data-swarm-row-id={swarm.id}
                  onClick={(e) => onOpenSwarm(swarm.id, e.currentTarget)}
                >
                  <Users
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1 text-left">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="truncate text-sm text-foreground">
                        {swarm.title}
                      </strong>
                      <Badge variant={statusMeta.variant}>
                        {statusMeta.label}
                      </Badge>
                      <Badge variant="outline">
                        {SWARM_MODE_LABELS[swarm.mode]}
                      </Badge>
                      {swarm.pendingDecisions > 0 && (
                        <Badge variant="default">
                          待审批 {swarm.pendingDecisions}
                        </Badge>
                      )}
                    </div>
                    <p className="m-0 mt-0.5 truncate text-xs text-muted-foreground">
                      {swarm.memberCounts.working} 运行 ·{' '}
                      {swarm.memberCounts.pending} 排队 · 更新于{' '}
                      {formatShortTime(swarm.updatedAt)}
                    </p>
                  </div>
                  <ChevronRight
                    className="ml-auto size-4 shrink-0 text-faint"
                    aria-hidden="true"
                  />
                </Button>
              );
            })}
          </section>
        )}

        {visibleTasks.length === 0 && swarms.length === 0 ? (
          <div className="tb-card">
            <p className="account-hint">
              {selectedSpaceId
                ? '当前空间下还没有任务。'
                : '当前还没有任务。直接向 Bunny 说出需求，后台执行中的任务与蜂群协作会展示在这里。'}
            </p>
          </div>
        ) : visibleTasks.length === 0 ? null : (
          <div className="task-list">
            {swarms.length > 0 && (
              <div className="tb-section-label">后台任务</div>
            )}
            {visibleTasks.map((task) => {
              const p = task.progress;
              const hasTaskPending = pendingCards.some(
                (c) =>
                  c.source.kind === 'worker' && c.source.taskId === task.id,
              );
              const deliverableCount = task.artifacts.filter(
                (a) => a.role !== 'evidence',
              ).length;
              return (
                <Button
                  key={task.id}
                  variant="ghost"
                  className="tb-list-row task-list-row h-auto w-full justify-start font-normal whitespace-normal"
                  data-task-id={task.id}
                  onClick={(e) => onSelectTask(task.id, e.currentTarget)}
                >
                  <i
                    className="task-dot"
                    data-state={task.state}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1 text-left">
                    <div className="flex items-center gap-2">
                      <strong className="truncate text-sm text-foreground">
                        {task.title}
                      </strong>
                      {task.spaceName && (
                        <Badge variant="secondary">{task.spaceName}</Badge>
                      )}
                      {hasTaskPending && (
                        <Badge variant="default">待决定</Badge>
                      )}
                    </div>
                    <p className="m-0 mt-0.5 truncate text-xs text-muted-foreground">
                      {task.label}
                    </p>
                    {p && (
                      <progress
                        className="tb-meter mt-1.5"
                        aria-label={task.title}
                        value={p.done}
                        max={p.total}
                      />
                    )}
                    {(deliverableCount > 0 ||
                      (task.childSessions?.length ?? 0) > 0) && (
                      <div className="mt-1 text-xs text-faint">
                        {deliverableCount > 0
                          ? `已产出 ${deliverableCount} 项成果`
                          : ''}
                        {deliverableCount > 0 &&
                        (task.childSessions?.length ?? 0) > 0
                          ? ' · '
                          : ''}
                        {(task.childSessions?.length ?? 0) > 0
                          ? `${task.childSessions?.length} 个子会话`
                          : ''}
                      </div>
                    )}
                  </div>
                  <span className="ml-auto shrink-0 text-xs text-faint">
                    {p ? `${p.done}/${p.total}` : getTaskStateLabel(task)} ·{' '}
                    {task.updatedAt.slice(11, 16)}
                  </span>
                  <ChevronRight
                    className="size-4 shrink-0 text-faint"
                    aria-hidden="true"
                  />
                </Button>
              );
            })}
          </div>
        )}

        {onOpenDrawer && (
          <div className="board-cli-shortcuts">
            <Button variant="secondary" size="sm" onClick={onOpenDrawer}>
              去抽屉查看成果
            </Button>
          </div>
        )}
      </div>
    </aside>
  );
});
