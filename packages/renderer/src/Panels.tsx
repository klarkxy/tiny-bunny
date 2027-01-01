import type {
  Board as BoardData,
  BoardTab,
  ChatMessage,
  CliBridgesBridge,
  HistoryEntryContext,
  HistoryLocationRef,
  HistorySearchOptions,
  HistorySearchPage,
  InlineCard,
  MiniApp,
} from '@tiny-bunny/shared-contract';
import { BarChart3, ChevronRight, History, X } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  type AccessibleTabItem,
  AccessibleTabs,
  getAccessibleTabId,
  useViewFocusRestore,
} from './AccessiblePrimitives';
import type { CliChatDrawerTab } from './CliChatPanels';
import { Button } from './components/ui/button';
import { DeliverablesView } from './features/drawer/DeliverablesView';
import { HistorySearchView } from './features/drawer/HistorySearchView';
import {
  escapeCssAttrValue,
  type HistoryJumpOutcome,
  type HistoryLocateResult,
} from './features/drawer/history-types';
import { MiniAppListView } from './features/miniapp/MiniAppListView';
import {
  MiniAppSurface,
  type MiniAppSurfaceProps,
} from './features/miniapp/MiniAppSurfaceView';
import { TaskDetailView } from './features/tasks/TaskDetailView';
import { TaskListView } from './features/tasks/TaskListView';
import { TASK_STATE_LABELS } from './features/tasks/task-helpers';
import {
  SettingsScreen as Settings,
  type SettingsScreenProps as SettingsProps,
} from './screens/SettingsScreen';
import { useOptionalAppStores } from './stores';

export {
  type HistoryJumpOutcome,
  type HistoryLocateResult,
  MiniAppSurface,
  type MiniAppSurfaceProps,
  Settings,
  type SettingsProps,
  TASK_STATE_LABELS,
};

const BOARD_TABS: Record<BoardTab, string> = {
  tasks: '任务',
  library: '抽屉',
  miniapps: '小程序',
};
const BOARD_TAB_ITEMS: readonly AccessibleTabItem<BoardTab>[] = (
  Object.keys(BOARD_TABS) as BoardTab[]
).map((value) => ({ value, label: BOARD_TABS[value] }));
const BOARD_TABS_ID_PREFIX = 'board-tabs';
const BOARD_TABPANEL_ID = 'board-tabpanel';

export interface BoardProps {
  readonly tab: BoardTab;
  readonly show: (tab?: BoardTab) => void;
  readonly enter: (app?: MiniApp) => void;
  readonly history: readonly { readonly who: string; readonly text: string }[];
  readonly historyPage?: HistorySearchPage;
  readonly historyLoadingMore?: boolean;
  readonly historyQueryPending?: boolean;
  readonly historyError?: string | null;
  readonly activeProjectId?: string;
  readonly projectLabelsById?: ReadonlyMap<string, string>;
  readonly board: BoardData;
  readonly pendingCards: readonly InlineCard[];
  readonly selectedTaskId: string | null;
  readonly onSelectTask: (taskId: string | null) => void;
  readonly onSearch?: (query: string) => void;
  readonly onQueryHistory?: (
    query: string,
    options?: HistorySearchOptions,
  ) => void;
  readonly onLoadMoreHistory?: () => void;
  readonly onLocateHistory?: (entryId: string) => Promise<HistoryLocateResult>;
  readonly onJumpToHistory?: (
    location: HistoryLocationRef,
    context: HistoryEntryContext,
  ) => HistoryJumpOutcome;
  readonly onDeleteHistoryEntry?: (entryId: string) => Promise<boolean>;
  readonly onOpenCliPanel?: (drawer: CliChatDrawerTab) => void;
  readonly onReadTaskMessages?: (
    sessionId: string,
  ) => Promise<readonly ChatMessage[]>;
  readonly onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  readonly cliBridges?: CliBridgesBridge;
  readonly onStopTask?: (taskId: string) => void;
  readonly onFocusPendingCard?: () => void;
  readonly onTellBunny?: (text: string) => void;
  readonly openHistorySeq?: number;
  readonly onConsumeOpenHistory?: (seq: number) => void;
}

/**
 * Compatibility facade preserving direct `<Board>` test imports while delegating
 * rendering to the modular WP-UI-2 feature views (`TaskDetailView`, `TaskListView`,
 * `DeliverablesView`, `HistorySearchView`, `MiniAppListView`).
 */
export const Board = memo(function Board({
  tab,
  show,
  enter,
  history,
  historyPage,
  historyLoadingMore = false,
  historyQueryPending = false,
  historyError = null,
  activeProjectId,
  projectLabelsById,
  board,
  pendingCards,
  selectedTaskId,
  onSelectTask,
  onSearch,
  onQueryHistory,
  onLoadMoreHistory,
  onLocateHistory,
  onJumpToHistory,
  onDeleteHistoryEntry,
  onOpenCliPanel,
  onReadTaskMessages,
  onOpenArtifact,
  cliBridges,
  onStopTask,
  onFocusPendingCard,
  onTellBunny,
  openHistorySeq = 0,
  onConsumeOpenHistory,
}: BoardProps) {
  const appStores = useOptionalAppStores();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [highlightedLibraryId, setHighlightedLibraryId] = useState<
    string | null
  >(null);
  const boardAsideRef = useRef<HTMLElement | null>(null);
  const taskDetailHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const lastSelectedTaskIdRef = useRef<string | null>(null);
  const lastOpenHistorySeqRef = useRef(0);

  const selectedTask =
    tab === 'tasks' && selectedTaskId
      ? (board.tasks.find((t) => t.id === selectedTaskId) ?? null)
      : null;

  if (selectedTask) {
    lastSelectedTaskIdRef.current = selectedTask.id;
  }

  const {
    captureTrigger: captureTaskTrigger,
    skipNextRestore: skipTaskRestore,
  } = useViewFocusRestore({
    active: Boolean(selectedTask),
    targetRef: taskDetailHeadingRef,
    fallbackRef: boardAsideRef,
    resolveTrigger: () => {
      const taskId = lastSelectedTaskIdRef.current;
      if (!taskId || !boardAsideRef.current) return null;
      return boardAsideRef.current.querySelector<HTMLElement>(
        `[data-task-id="${escapeCssAttrValue(taskId)}"]`,
      );
    },
  });

  const openHistory = useCallback(() => {
    setHistoryOpen(true);
  }, []);

  useEffect(() => {
    if (openHistorySeq > 0 && openHistorySeq > lastOpenHistorySeqRef.current) {
      lastOpenHistorySeqRef.current = openHistorySeq;
      openHistory();
      onConsumeOpenHistory?.(openHistorySeq);
    }
  }, [openHistorySeq, onConsumeOpenHistory, openHistory]);

  useEffect(() => {
    const navStore = appStores?.navigation;
    if (!navStore) return;
    const consumeIfPending = () => {
      if (!navStore.getState().pendingOpenHistory) return;
      openHistory();
      navStore.consumeOpenHistory();
    };
    consumeIfPending();
    return navStore.subscribe(consumeIfPending);
  }, [appStores, openHistory]);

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
        onClose={() => show()}
        headingRef={taskDetailHeadingRef}
      />
    );
  }

  if (historyOpen && tab !== 'miniapps') {
    return (
      <HistorySearchView
        board={board}
        history={history}
        historyPage={historyPage}
        historyLoadingMore={historyLoadingMore}
        historyQueryPending={historyQueryPending}
        historyError={historyError}
        activeProjectId={activeProjectId}
        projectLabelsById={projectLabelsById}
        enter={enter}
        onSearch={onSearch}
        onQueryHistory={onQueryHistory}
        onLoadMoreHistory={onLoadMoreHistory}
        onLocateHistory={onLocateHistory}
        onJumpToHistory={onJumpToHistory}
        onDeleteHistoryEntry={onDeleteHistoryEntry}
        onOpenLibraryArtifact={(libraryItemId) => {
          setHighlightedLibraryId(libraryItemId);
          setHistoryOpen(false);
          show('library');
        }}
        onTellBunny={onTellBunny}
        onBack={() => setHistoryOpen(false)}
        onClose={() => show()}
      />
    );
  }

  return (
    <aside
      ref={boardAsideRef}
      tabIndex={-1}
      className="tb-side"
      aria-label="看板"
    >
      <header className="tb-side-head">
        <AccessibleTabs
          items={BOARD_TAB_ITEMS}
          value={tab}
          onChange={(nextTab) => {
            skipTaskRestore();
            onSelectTask(null);
            setHistoryOpen(false);
            show(nextTab);
          }}
          label="看板分类"
          idPrefix={BOARD_TABS_ID_PREFIX}
          panelId={BOARD_TABPANEL_ID}
        />
        <Button
          variant="ghost"
          size="icon"
          className="ml-auto"
          title="收起"
          aria-label="收起看板"
          onClick={() => show()}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </header>

      <div
        className="pages"
        role="tabpanel"
        id={BOARD_TABPANEL_ID}
        aria-labelledby={getAccessibleTabId(BOARD_TABS_ID_PREFIX, tab)}
      >
        {tab === 'tasks' && (
          <TaskListView
            board={board}
            pendingCards={pendingCards}
            swarms={[]}
            onSelectTask={(taskId, trigger) => {
              if (trigger) captureTaskTrigger(trigger);
              onSelectTask(taskId);
            }}
            onOpenSwarm={() => {}}
            onClose={() => show()}
          />
        )}

        {tab === 'library' && (
          <DeliverablesView
            board={board}
            highlightedLibraryId={highlightedLibraryId}
            onClearHighlightedLibraryId={() => setHighlightedLibraryId(null)}
            enter={enter}
            onOpenArtifact={onOpenArtifact}
            onTellBunny={onTellBunny}
            onOpenHistory={() => setHistoryOpen(true)}
            onClose={() => show()}
          />
        )}

        {tab === 'miniapps' && (
          <MiniAppListView
            miniapps={board.miniapps}
            onEnterMiniApp={enter}
            onClose={() => show()}
          />
        )}

        {tab !== 'miniapps' && (
          <div className="board-cli-shortcuts">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setHistoryOpen(true)}
            >
              <History className="size-3.5" aria-hidden="true" />
              <span>历史</span>
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </Button>
            {onOpenCliPanel && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onOpenCliPanel('usage')}
              >
                <BarChart3 className="size-3.5" aria-hidden="true" />
                <span>用量统计</span>
              </Button>
            )}
          </div>
        )}
      </div>
    </aside>
  );
});
