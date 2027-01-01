import type {
  Board as BoardData,
  ChatMessage,
  CliBridgesBridge,
  InlineCard,
  MiniApp,
  Settings as SettingsData,
  SwarmSummary,
  WorkerOccupancySnapshot,
} from '@tiny-bunny/shared-contract';
import { memo, useRef } from 'react';
import { useViewFocusRestore } from '@/AccessiblePrimitives';
import { escapeCssAttrValue } from '@/features/drawer/history-types';
import { SwarmDetailView } from '@/features/swarm/SwarmDetailView';
import type { SwarmPanelTab } from '@/features/swarm/swarm-helpers';
import { TaskDetailView } from '@/features/tasks/TaskDetailView';
import { TaskListView } from '@/features/tasks/TaskListView';

export interface TasksScreenProps {
  readonly board: BoardData;
  readonly pendingCards: readonly InlineCard[];
  readonly swarms: readonly SwarmSummary[];
  readonly selectedTaskId: string | null;
  readonly isSwarmView: boolean;
  readonly swarmId?: string;
  readonly swarmTab?: SwarmPanelTab;
  readonly swarmHeadingRef?: React.RefObject<HTMLHeadingElement | null>;
  readonly liveOccupancy?: WorkerOccupancySnapshot | null;
  readonly providers?: SettingsData['models']['providers'];
  readonly cliBridges?: CliBridgesBridge;
  readonly enter: (app?: MiniApp) => void;
  readonly onSelectTask: (taskId: string | null) => void;
  readonly onOpenSwarm: (swarmId?: string, trigger?: HTMLElement) => void;
  readonly onBackToTasksList: () => void;
  readonly onOpenDrawer: () => void;
  readonly onOpenWorkersSettings: () => void;
  readonly onSwarmsUpdated: (swarms: readonly SwarmSummary[]) => void;
  readonly onRefreshSwarmList?: () => Promise<void> | void;
  readonly onReadTaskMessages?: (
    sessionId: string,
  ) => Promise<readonly ChatMessage[]>;
  readonly onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  readonly onStopTask?: (taskId: string) => void;
  readonly onFocusPendingCard?: () => void;
  readonly onTellBunny?: (text: string) => void;
  readonly onClose: () => void;
  readonly onNotify?: (message: string) => void;
}

export const TasksScreen = memo(function TasksScreen({
  board,
  pendingCards,
  swarms,
  selectedTaskId,
  isSwarmView,
  swarmId,
  swarmTab,
  swarmHeadingRef: externalSwarmHeadingRef,
  liveOccupancy,
  providers,
  cliBridges,
  enter,
  onSelectTask,
  onOpenSwarm,
  onBackToTasksList,
  onOpenDrawer,
  onOpenWorkersSettings,
  onSwarmsUpdated,
  onRefreshSwarmList,
  onReadTaskMessages,
  onOpenArtifact,
  onStopTask,
  onFocusPendingCard,
  onTellBunny,
  onClose,
  onNotify,
}: TasksScreenProps) {
  const containerRef = useRef<HTMLElement | null>(null);
  const taskDetailHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const localSwarmHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const resolvedSwarmHeadingRef =
    externalSwarmHeadingRef ?? localSwarmHeadingRef;
  const lastSelectedTaskIdRef = useRef<string | null>(null);
  const lastOpenedSwarmIdRef = useRef<string | null>(null);

  const selectedTask =
    !isSwarmView && selectedTaskId
      ? (board.tasks.find((t) => t.id === selectedTaskId) ?? null)
      : null;

  if (selectedTask) {
    lastSelectedTaskIdRef.current = selectedTask.id;
  }

  const { captureTrigger: captureTaskTrigger } = useViewFocusRestore({
    active: Boolean(selectedTask),
    targetRef: taskDetailHeadingRef,
    fallbackRef: containerRef,
    resolveTrigger: () => {
      const taskId = lastSelectedTaskIdRef.current;
      if (!taskId || !containerRef.current) return null;
      return containerRef.current.querySelector<HTMLElement>(
        `[data-task-id="${escapeCssAttrValue(taskId)}"]`,
      );
    },
  });

  const { captureTrigger: captureLocalSwarmTrigger } = useViewFocusRestore({
    active: !externalSwarmHeadingRef && isSwarmView,
    targetRef: localSwarmHeadingRef,
    fallbackRef: containerRef,
    resolveTrigger: () => {
      if (!containerRef.current) return null;
      const lastId = lastOpenedSwarmIdRef.current;
      if (lastId) {
        const row = containerRef.current.querySelector<HTMLElement>(
          `[data-swarm-row-id="${escapeCssAttrValue(lastId)}"]`,
        );
        if (row) return row;
      }
      return containerRef.current.querySelector<HTMLElement>(
        '[data-testid="tasks-open-swarm-btn"]',
      );
    },
  });

  if (isSwarmView) {
    return (
      <SwarmDetailView
        swarms={swarms}
        initialSwarmId={swarmId}
        initialTab={swarmTab}
        liveOccupancy={liveOccupancy}
        providers={providers}
        onSwarmsUpdated={onSwarmsUpdated}
        onRefreshSwarmList={onRefreshSwarmList}
        onBack={onBackToTasksList}
        onOpenWorkersSettings={onOpenWorkersSettings}
        onClose={onClose}
        onNotify={onNotify}
        headingRef={resolvedSwarmHeadingRef}
      />
    );
  }

  if (selectedTask) {
    return (
      <TaskDetailView
        task={selectedTask}
        board={board}
        pendingCards={pendingCards}
        cliBridges={cliBridges}
        enter={enter}
        onReadTaskMessages={onReadTaskMessages}
        onOpenArtifact={onOpenArtifact}
        onStopTask={onStopTask}
        onFocusPendingCard={onFocusPendingCard}
        onTellBunny={onTellBunny}
        onBack={() => onSelectTask(null)}
        onClose={onClose}
        headingRef={taskDetailHeadingRef}
      />
    );
  }

  return (
    <TaskListView
      board={board}
      pendingCards={pendingCards}
      swarms={swarms}
      asideRef={containerRef}
      onSelectTask={(taskId, trigger) => {
        if (trigger) captureTaskTrigger(trigger);
        onSelectTask(taskId);
      }}
      onOpenSwarm={(nextSwarmId, trigger) => {
        lastOpenedSwarmIdRef.current = nextSwarmId ?? null;
        if (!externalSwarmHeadingRef && trigger) {
          captureLocalSwarmTrigger(trigger);
        }
        onOpenSwarm(nextSwarmId, trigger);
      }}
      onOpenDrawer={onOpenDrawer}
      onClose={onClose}
    />
  );
});
