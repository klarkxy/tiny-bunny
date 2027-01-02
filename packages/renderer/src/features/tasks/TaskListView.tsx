import type {
  Board as BoardData,
  InlineCard,
  SwarmSummary,
} from '@tiny-bunny/shared-contract';
import { Plus, Users } from 'lucide-react';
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
  readonly onOpenSwarm: (swarmId?: string) => void;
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
            onClick={() => onOpenSwarm()}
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
          <section className="task-list" aria-label="蜂群任务">
            <h4 className="tb-section-label">蜂群协同任务</h4>
            {swarms.map((swarm) => {
              const statusMeta = SWARM_STATUS_META[swarm.status];
              return (
                <Button
                  key={swarm.id}
                  variant="ghost"
                  className="tb-list-row h-auto w-full justify-start font-normal whitespace-normal"
                  data-swarm-row-id={swarm.id}
                  onClick={() => onOpenSwarm(swarm.id)}
                >
                  <Users
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1 text-left">
                    <div className="flex items-center gap-1.5">
                      <strong
                        className="truncate text-sm font-medium text-foreground"
                        title={swarm.title}
                      >
                        {swarm.title}
                      </strong>
                      {swarm.pendingDecisions > 0 && (
                        <Badge variant="default">
                          待审批 {swarm.pendingDecisions}
                        </Badge>
                      )}
                    </div>
                    <p className="m-0 mt-0.5 truncate text-xs text-muted-foreground">
                      {SWARM_MODE_LABELS[swarm.mode]} ·{' '}
                      {swarm.memberCounts.working} 运行 ·{' '}
                      {swarm.memberCounts.pending} 排队
                    </p>
                  </div>
                  <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs tabular-nums text-muted-foreground">
                    <Badge variant={statusMeta.variant}>
                      {statusMeta.label}
                    </Badge>
                    {formatShortTime(swarm.updatedAt)}
                  </span>
                </Button>
              );
            })}
          </section>
        )}

        {visibleTasks.length === 0 && swarms.length === 0 ? (
          <p className="account-hint">
            {selectedSpaceId
              ? '当前空间下还没有任务。'
              : '当前还没有任务。向 Bunny 提出需求后，可在这里查看后台任务和蜂群进度。'}
          </p>
        ) : visibleTasks.length === 0 ? null : (
          <div className="task-list">
            {swarms.length > 0 && (
              <h4 className="tb-section-label">后台任务</h4>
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
                      <strong
                        className="truncate text-sm font-medium text-foreground"
                        title={task.title}
                      >
                        {task.title}
                      </strong>
                      {hasTaskPending && (
                        <Badge variant="default">待决定</Badge>
                      )}
                    </div>
                    <p className="m-0 mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                      {task.spaceName && (
                        <span
                          className="max-w-[45%] truncate"
                          title={task.spaceName}
                        >
                          {task.spaceName}
                        </span>
                      )}
                      {task.spaceName && task.label && <span>·</span>}
                      <span className="truncate" title={task.label}>
                        {task.label}
                      </span>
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
                  <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs tabular-nums text-muted-foreground">
                    <span>
                      {p ? `${p.done}/${p.total}` : getTaskStateLabel(task)}
                    </span>
                    <span>{task.updatedAt.slice(11, 16)}</span>
                  </span>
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
