import type {
  ActiveMiniAppArtifact,
  ArtifactFileStatus,
  ArtifactKind,
  Board as BoardData,
  BoardTab,
  ChatMessage,
  CliAccountBridge,
  CliBridgesBridge,
  CliDiffFile,
  CliExtensionsBridge,
  CliInstalledPlugin,
  CliSecurityBridge,
  CliSessionDiff,
  FolderGrant,
  FolderRef,
  HistoryEntry,
  HistoryEntryContext,
  HistoryLocationRef,
  HistorySearchOptions,
  HistorySearchPage,
  HistorySearchScope,
  InlineCard,
  LibraryItem,
  MiniApp,
  ModelRef,
  ModelSettings,
  SettingsChange,
  Settings as SettingsData,
  Task,
  WorkerOccupancySnapshot,
} from '@tiny-bunny/shared-contract';
import {
  ArrowLeft,
  BarChart3,
  Calendar,
  ChevronRight,
  FileDiff,
  FileText,
  FolderPlus,
  History,
  Images,
  MessageSquarePlus,
  Paintbrush,
  RefreshCw,
  Sheet,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { AccessibleTabItem, FilterChipItem } from './AccessiblePrimitives';
import {
  AccessibleTabs,
  FilterChipGroup,
  getAccessibleTabId,
  LiveStatusRegion,
  useViewFocusRestore,
} from './AccessiblePrimitives';
import { CliAccountPanel } from './CliAccountPanel';
import type { CliChatDrawerTab } from './CliChatPanels';
import { CliExtensionsPanel } from './CliExtensionsPanel';
import { CliSecurityPanel } from './CliSecurityPanel';
import { AnimatedNumber } from './components/AnimatedNumber';
import { AgentToolCard } from './components/agent/AgentToolCard';
import { ConfirmAlertDialog } from './components/ConfirmAlertDialog';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './components/ui/select';
import { Switch } from './components/ui/switch';
import {
  type WorkersBridgeSlice,
  WorkersConfigPanel,
} from './components/WorkersConfigPanel';
import {
  useCliAccountBridge,
  useCliBridgesBridge,
  useCliExtensionsBridge,
  useCliSecurityBridge,
  useWorkersBridge,
} from './context/BridgeContext';
import { MotionSwitchPill } from './lib/motion';
import { useOptionalAppStores } from './stores';

const HISTORY_SEARCH_DEBOUNCE_MS = 150;
const BOARD_TABS: Record<BoardTab, string> = {
  tasks: '任务',
  library: '抽屉',
  miniapps: '小程序',
};
const BOARD_TAB_ITEMS: readonly AccessibleTabItem<BoardTab>[] = (
  Object.keys(BOARD_TABS) as BoardTab[]
).map((value) => ({
  value,
  label: BOARD_TABS[value],
}));
const BOARD_TABS_ID_PREFIX = 'board-tabs';
const BOARD_TABPANEL_ID = 'board-tabpanel';

function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/gu, '\\$&');
}

function formatHistoryExcerpt(text: string, maxLength = 24): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (!normalized) return '该条记录';
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength)}…`;
}

export const TASK_STATE_LABELS: Record<Task['state'], string> = {
  queued: '排队中',
  running: '进行中',
  waiting: '等你决定',
  cancelling: '正在停止…',
  completed: '已完成',
  failed: '未完成',
  stopped: '已停止',
};

const MINIAPP_STATE_LABELS: Record<MiniApp['state'], string> = {
  stopped: '未运行',
  starting: '启动中…',
  running: '运行中',
  stopping: '正在停止…',
  failed: '启动失败',
};

const DIFF_KIND_LABELS: Record<CliDiffFile['kind'], string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
  unknown: '变更',
};

const MINIAPP_ICONS = [FileText, Sheet, Paintbrush, Calendar, Images];

const MODEL_ROLES = {
  bunny: 'Bunny · 主对话',
  worker: 'Worker · 后台任务',
  detail: 'MiniApp · 专属 Agent',
  planner: 'Planner · 规划',
} as const;

const PRIMARY_MODEL_ROLES: readonly ('bunny' | 'worker' | 'detail')[] = [
  'bunny',
  'worker',
  'detail',
];

function encodeModelRef(ref: ModelRef): string {
  return `${encodeURIComponent(ref.providerId)}:${encodeURIComponent(ref.modelId)}`;
}

function decodeModelRef(raw: string): ModelRef | undefined {
  const sep = raw.indexOf(':');
  if (sep <= 0) return undefined;
  try {
    const providerId = decodeURIComponent(raw.slice(0, sep));
    const modelId = decodeURIComponent(raw.slice(sep + 1));
    if (!providerId || !modelId) return undefined;
    return { providerId, modelId };
  } catch {
    return undefined;
  }
}

function isTaskActive(state: Task['state']): boolean {
  return state === 'queued' || state === 'running' || state === 'waiting';
}

function getTaskStateLabel(task: Task): string {
  return task.stateUnknown ? '状态未知' : TASK_STATE_LABELS[task.state];
}

function canStopTask(task: Task): boolean {
  if (task.stateUnknown || !isTaskActive(task.state)) return false;
  return task.canStop !== false;
}

function resolveBoardArtifactOpenAction(
  item: {
    readonly kind?: ArtifactKind;
    readonly appId?: string;
    readonly fileStatus?: ArtifactFileStatus;
  },
  miniappsById: ReadonlyMap<string, MiniApp>,
):
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'link' }
  | { readonly kind: 'miniapp'; readonly app: MiniApp }
  | { readonly kind: 'system' } {
  if (item.fileStatus === 'missing' || item.fileStatus === 'unavailable') {
    return { kind: 'unavailable' };
  }
  if (item.kind === 'link') {
    return { kind: 'link' };
  }
  const linkedApp = item.appId ? miniappsById.get(item.appId) : undefined;
  if (linkedApp) {
    return { kind: 'miniapp', app: linkedApp };
  }
  return { kind: 'system' };
}

const VISIBLE_SESSION_HANDLE_RE = /^session:[a-f0-9]{16}$/u;

function resolveDiffConversationId(task: Task): {
  readonly conversationId: string;
  readonly taskScoped: boolean;
} {
  const sid = task.sessionId?.trim() ?? '';
  if (sid === 'bunny' || VISIBLE_SESSION_HANDLE_RE.test(sid)) {
    return { conversationId: sid, taskScoped: sid !== 'bunny' };
  }
  return { conversationId: 'bunny', taskScoped: false };
}

export type HistoryLocateResult =
  | { readonly status: 'ok'; readonly context: HistoryEntryContext }
  | { readonly status: 'not-found' }
  | { readonly status: 'error'; readonly message: string };

export type HistoryJumpOutcome =
  | { readonly mode: 'jumped-active' }
  | { readonly mode: 'archived-segment'; readonly appUnavailable?: boolean };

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
  onOpenCliPanel,
  onReadTaskMessages,
  onOpenArtifact,
  cliBridges: cliBridgesProp,
  onStopTask,
  onFocusPendingCard,
  onTellBunny,
  openHistorySeq = 0,
  onConsumeOpenHistory,
}: BoardProps) {
  const cliBridges = useCliBridgesBridge(cliBridgesProp);
  const appStores = useOptionalAppStores();
  const [query, setQuery] = useState('');
  const [historyScope, setHistoryScope] = useState<HistorySearchScope>('all');
  const [historyArtifactsOnly, setHistoryArtifactsOnly] = useState(false);
  const [historyProjectMode, setHistoryProjectMode] = useState<
    'current' | 'all'
  >('current');
  const [locateState, setLocateState] = useState<
    | { readonly status: 'idle' }
    | { readonly status: 'loading'; readonly entryId: string }
    | {
        readonly status: 'ok';
        readonly entryId: string;
        readonly context: HistoryEntryContext;
      }
    | { readonly status: 'not-found'; readonly entryId: string }
    | {
        readonly status: 'error';
        readonly entryId: string;
        readonly message: string;
      }
  >({ status: 'idle' });
  const [archivedSegmentView, setArchivedSegmentView] = useState<{
    readonly context: HistoryEntryContext;
    readonly appUnavailable: boolean;
  } | null>(null);
  const [highlightedLibraryId, setHighlightedLibraryId] = useState<
    string | null
  >(null);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const locateSeqRef = useRef(0);
  const boardAsideRef = useRef<HTMLElement | null>(null);
  const historyDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const historySearchInputRef = useRef<HTMLInputElement | null>(null);
  const lastOpenHistorySeqRef = useRef(0);
  const suppressNextHistoryToggleSearchRef = useRef<HTMLDetailsElement | null>(
    null,
  );
  const onConsumeOpenHistoryRef = useRef(onConsumeOpenHistory);
  onConsumeOpenHistoryRef.current = onConsumeOpenHistory;
  const taskDetailHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const archivedHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const lastSelectedTaskIdRef = useRef<string | null>(null);
  const miniappsById = useMemo(() => {
    const map = new Map<string, MiniApp>();
    for (const app of board.miniapps) {
      if (!map.has(app.id)) map.set(app.id, app);
    }
    return map;
  }, [board.miniapps]);
  const libraryById = useMemo(() => {
    const map = new Map<string, LibraryItem>();
    for (const item of board.library) {
      if (!map.has(item.id)) map.set(item.id, item);
    }
    return map;
  }, [board.library]);

  const spaceFilters = useMemo(() => {
    const nameById = new Map<string, string>();
    for (const task of board.tasks) {
      if (task.spaceId && !nameById.has(task.spaceId)) {
        nameById.set(task.spaceId, task.spaceName?.trim() || task.spaceId);
      }
    }
    for (const item of board.library) {
      if (item.spaceId && !nameById.has(item.spaceId)) {
        nameById.set(item.spaceId, item.spaceName?.trim() || item.spaceId);
      }
    }
    const nameCounts = new Map<string, number>();
    for (const name of nameById.values()) {
      nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }
    return [...nameById.entries()].map(([id, name]) => ({
      id,
      name,
      label:
        (nameCounts.get(name) ?? 0) > 1 ? `${name} (${id.slice(-6)})` : name,
    }));
  }, [board.tasks, board.library]);

  useEffect(() => {
    if (
      selectedSpaceId &&
      !spaceFilters.some((s) => s.id === selectedSpaceId)
    ) {
      setSelectedSpaceId(null);
    }
  }, [selectedSpaceId, spaceFilters]);
  const onSearchRef = useRef(onSearch);
  onSearchRef.current = onSearch;
  const onQueryHistoryRef = useRef(onQueryHistory);
  onQueryHistoryRef.current = onQueryHistory;
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const latestHistoryFiltersRef = useRef({
    query,
    scope: historyScope,
    artifactsOnly: historyArtifactsOnly,
    projectMode: historyProjectMode,
  });
  latestHistoryFiltersRef.current = {
    query,
    scope: historyScope,
    artifactsOnly: historyArtifactsOnly,
    projectMode: historyProjectMode,
  };
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const lastDispatchedQueryRef = useRef('');
  const lastDispatchedFilterDirtyRef = useRef(false);

  const resolveProjectLabel = (
    projectId: string | undefined,
  ): string | undefined => {
    if (!projectId) return undefined;
    return projectLabelsById?.get(projectId) ?? projectId;
  };

  const buildHistoryOptions = useCallback(
    (
      scope: HistorySearchScope,
      artifactsOnly: boolean,
      projectMode: 'current' | 'all',
      projectIdOverride?: string,
    ): HistorySearchOptions | undefined => {
      // Always enforce current-project/workspace scoping by default (`'__default__'` isolates
      // unattached workspace records from granted projects so history never silently mixes projects).
      const effectiveProjectId =
        projectMode === 'current'
          ? (projectIdOverride ?? activeProjectIdRef.current ?? '__default__')
          : undefined;
      if (scope === 'all' && !artifactsOnly && !effectiveProjectId)
        return undefined;
      return {
        ...(scope !== 'all' ? { scope } : {}),
        ...(artifactsOnly ? { hasArtifacts: true } : {}),
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
      };
    },
    [],
  );

  const dispatchHistorySearch = useCallback(
    (
      nextQuery: string,
      scope: HistorySearchScope,
      artifactsOnly: boolean,
      projectMode: 'current' | 'all' = historyProjectMode,
    ) => {
      lastDispatchedQueryRef.current = nextQuery;
      lastDispatchedFilterDirtyRef.current =
        scope !== 'all' || artifactsOnly || projectMode !== 'current';
      const opts = buildHistoryOptions(scope, artifactsOnly, projectMode);
      if (onQueryHistoryRef.current) {
        onQueryHistoryRef.current(nextQuery, opts);
      } else {
        onSearchRef.current?.(nextQuery);
      }
    },
    [buildHistoryOptions, historyProjectMode],
  );

  const prevActiveProjectIdRef = useRef<string | undefined>(activeProjectId);

  useEffect(() => {
    return () => {
      locateSeqRef.current += 1;
      const hadPending = searchTimerRef.current !== undefined;
      if (hadPending) {
        clearTimeout(searchTimerRef.current);
        searchTimerRef.current = undefined;
      }
      if (
        lastDispatchedQueryRef.current !== '' ||
        lastDispatchedFilterDirtyRef.current ||
        hadPending
      ) {
        lastDispatchedQueryRef.current = '';
        lastDispatchedFilterDirtyRef.current = false;
        const defaultOpts = {
          projectId: activeProjectIdRef.current ?? '__default__',
        };
        if (onQueryHistoryRef.current) {
          onQueryHistoryRef.current('', defaultOpts);
        } else {
          onSearchRef.current?.('');
        }
      }
    };
  }, []);

  const handleSearchChange = (value: string) => {
    setQuery(value);
    locateSeqRef.current += 1;
    setLocateState({ status: 'idle' });
    skipArchivedRestore();
    setArchivedSegmentView(null);
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = undefined;
    }
    if (!onQueryHistoryRef.current && !onSearchRef.current) return;
    searchTimerRef.current = setTimeout(() => {
      searchTimerRef.current = undefined;
      dispatchHistorySearch(
        value,
        historyScope,
        historyArtifactsOnly,
        historyProjectMode,
      );
    }, HISTORY_SEARCH_DEBOUNCE_MS);
  };

  const handleScopeFilterChange = (nextScope: HistorySearchScope) => {
    setHistoryScope(nextScope);
    locateSeqRef.current += 1;
    setLocateState({ status: 'idle' });
    skipArchivedRestore();
    setArchivedSegmentView(null);
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = undefined;
    }
    dispatchHistorySearch(
      query,
      nextScope,
      historyArtifactsOnly,
      historyProjectMode,
    );
  };

  const handleProjectModeChange = (nextMode: 'current' | 'all') => {
    setHistoryProjectMode(nextMode);
    locateSeqRef.current += 1;
    setLocateState({ status: 'idle' });
    skipArchivedRestore();
    setArchivedSegmentView(null);
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = undefined;
    }
    dispatchHistorySearch(query, historyScope, historyArtifactsOnly, nextMode);
  };

  const handleArtifactsFilterToggle = () => {
    const next = !historyArtifactsOnly;
    setHistoryArtifactsOnly(next);
    locateSeqRef.current += 1;
    setLocateState({ status: 'idle' });
    skipArchivedRestore();
    setArchivedSegmentView(null);
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = undefined;
    }
    dispatchHistorySearch(query, historyScope, next, historyProjectMode);
  };

  const loadHistoryContext = async (entryId: string) => {
    const seq = ++locateSeqRef.current;
    setLocateState({ status: 'loading', entryId });
    if (!onLocateHistory) {
      setLocateState({
        status: 'error',
        entryId,
        message: '当前核心服务不支持历史前后文定位。',
      });
      return;
    }
    const result = await onLocateHistory(entryId);
    if (seq !== locateSeqRef.current) return;
    if (result.status === 'ok' && result.context.entry.id === entryId) {
      setLocateState({ status: 'ok', entryId, context: result.context });
    } else if (result.status === 'not-found') {
      setLocateState({ status: 'not-found', entryId });
      const latest = latestHistoryFiltersRef.current;
      dispatchHistorySearch(
        latest.query,
        latest.scope,
        latest.artifactsOnly,
        latest.projectMode,
      );
    } else {
      setLocateState({
        status: 'error',
        entryId,
        message:
          result.status === 'error'
            ? result.message
            : '加载历史前后文失败，请重试。',
      });
    }
  };

  const handleToggleHistoryContext = async (entry: HistoryEntry) => {
    if (locateState.status !== 'idle' && locateState.entryId === entry.id) {
      locateSeqRef.current += 1;
      setLocateState({ status: 'idle' });
      return;
    }
    await loadHistoryContext(entry.id);
  };

  const formatHistoryAuthor = (entry: HistoryEntry): string => {
    if (entry.role === 'user') return '我';
    if (entry.entryKind === 'termination') return '终止';
    if (entry.entryKind === 'report') return 'Bunny 汇报';
    if (entry.source.kind === 'bunny') return 'Bunny';
    return miniappsById.get(entry.source.appId)?.name ?? entry.source.appId;
  };

  const formatHistoryQuoteText = (entry: HistoryEntry): string => {
    const projectLabel = resolveProjectLabel(entry.projectId) ?? '默认工作区';
    const meta = `${formatHistoryAuthor(entry)} · 项目：${projectLabel}`;
    return `参考历史记录（${meta}）：${entry.text}`;
  };

  const renderResolvedArtifactActions = (entry: HistoryEntry) => {
    if (entry.artifacts.length === 0) return null;
    return (
      <div
        className="flex items-center gap-2"
        style={{ flexWrap: 'wrap', marginTop: 4 }}
      >
        {entry.artifacts.map((art) => {
          const libItem = libraryById.get(art.id);
          const linkedApp = libItem?.appId
            ? miniappsById.get(libItem.appId)
            : undefined;
          if (linkedApp) {
            return (
              <button
                key={art.id}
                type="button"
                className="mini-btn"
                onClick={() => enter(linkedApp)}
              >
                <FileText size={12} /> 打开「{art.title}」（{linkedApp.name}）
              </button>
            );
          }
          if (libItem) {
            const unavailableAppHint = libItem.appId
              ? `（小程序 ${libItem.appId} 不可用 · 定位抽屉）`
              : '';
            return (
              <button
                key={art.id}
                type="button"
                className="mini-btn"
                title={
                  libItem.appId
                    ? `关联小程序「${libItem.appId}」当前未启用或不可用，点击在成果抽屉中定位`
                    : libItem.summary || art.title
                }
                onClick={() => {
                  setSelectedSpaceId(null);
                  setHighlightedLibraryId(libItem.id);
                  show('library');
                }}
              >
                <FileText size={12} /> 查看成果「{art.title}」
                {unavailableAppHint}
              </button>
            );
          }
          return (
            <span
              key={art.id}
              className="provider-badge"
              title="该成果不在当前成果库或关联小程序不可用"
            >
              {art.title}（暂不可打开）
            </span>
          );
        })}
      </div>
    );
  };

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

  const {
    captureTrigger: captureArchivedTrigger,
    skipNextRestore: skipArchivedRestore,
  } = useViewFocusRestore({
    active: Boolean(archivedSegmentView),
    targetRef: archivedHeadingRef,
    fallbackRef: boardAsideRef,
  });

  // Declared after both `useViewFocusRestore` hooks so programmatically opening
  // Pure History from Task Detail / Archived Segment views wins final focus on
  // the search input instead of having focus restored back to a task row.
  const openPureHistorySection = useCallback((): boolean => {
    if (archivedSegmentView) {
      skipArchivedRestore();
      setArchivedSegmentView(null);
      return false;
    }
    if (selectedTaskId || tab === 'miniapps' || !historyDetailsRef.current) {
      return false;
    }
    const wasOpen = historyDetailsRef.current.open;
    if (!wasOpen) {
      suppressNextHistoryToggleSearchRef.current = historyDetailsRef.current;
      historyDetailsRef.current.open = true;
    }
    const latest = latestHistoryFiltersRef.current;
    if (onQueryHistoryRef.current || onSearchRef.current) {
      dispatchHistorySearch(
        latest.query,
        latest.scope,
        latest.artifactsOnly,
        latest.projectMode,
      );
    }
    historySearchInputRef.current?.focus();
    return true;
  }, [
    archivedSegmentView,
    selectedTaskId,
    tab,
    dispatchHistorySearch,
    skipArchivedRestore,
  ]);

  useEffect(() => {
    if (openHistorySeq > 0 && openHistorySeq > lastOpenHistorySeqRef.current) {
      if (openPureHistorySection()) {
        lastOpenHistorySeqRef.current = openHistorySeq;
        onConsumeOpenHistoryRef.current?.(openHistorySeq);
      }
    }
  }, [openHistorySeq, openPureHistorySection]);

  useEffect(() => {
    const navStore = appStores?.navigation;
    if (!navStore) return;
    const consumeIfPending = () => {
      if (!navStore.getState().pendingOpenHistory) return;
      if (openPureHistorySection()) {
        navStore.consumeOpenHistory();
      }
    };
    consumeIfPending();
    return navStore.subscribe(consumeIfPending);
  }, [appStores, openPureHistorySection]);

  useEffect(() => {
    if (prevActiveProjectIdRef.current === activeProjectId) return;
    prevActiveProjectIdRef.current = activeProjectId;
    locateSeqRef.current += 1;
    setLocateState({ status: 'idle' });
    skipArchivedRestore();
    setArchivedSegmentView(null);
    const latest = latestHistoryFiltersRef.current;
    if (latest.projectMode === 'current' && onQueryHistoryRef.current) {
      dispatchHistorySearch(
        latest.query,
        latest.scope,
        latest.artifactsOnly,
        'current',
      );
    }
  }, [activeProjectId, dispatchHistorySearch, skipArchivedRestore]);

  const focusedLibraryIdRef = useRef<string | null>(null);
  const hasHighlightedArtifact = Boolean(
    highlightedLibraryId &&
      board.library.some((item) => item.id === highlightedLibraryId),
  );

  useEffect(() => {
    if (
      tab !== 'library' ||
      !highlightedLibraryId ||
      selectedTask ||
      !hasHighlightedArtifact
    ) {
      focusedLibraryIdRef.current = null;
      return;
    }
    if (focusedLibraryIdRef.current === highlightedLibraryId) return;
    const focusHighlightedArtifact = () => {
      const container = boardAsideRef.current;
      if (!container) return;
      const targetEl = container.querySelector<HTMLElement>(
        `[data-library-id="${escapeCssAttrValue(highlightedLibraryId)}"]`,
      );
      if (!targetEl) return;
      focusedLibraryIdRef.current = highlightedLibraryId;
      targetEl.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      targetEl.focus({ preventScroll: true });
    };
    if (
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      const raf = window.requestAnimationFrame(focusHighlightedArtifact);
      return () => window.cancelAnimationFrame(raf);
    }
    focusHighlightedArtifact();
    return undefined;
  }, [tab, highlightedLibraryId, selectedTask, hasHighlightedArtifact]);

  // Task detail async state (isolated per selected task + viewed session via sequence counters).
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messagesSessionId, setMessagesSessionId] = useState<string | null>(
    null,
  );
  const [taskMessages, setTaskMessages] = useState<readonly ChatMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const msgSeqRef = useRef(0);

  const [diffLoaded, setDiffLoaded] = useState(false);
  const [sessionDiff, setSessionDiff] = useState<CliSessionDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const diffSeqRef = useRef(0);

  const [followUpNote, setFollowUpNote] = useState('');
  const onReadTaskMessagesRef = useRef(onReadTaskMessages);
  onReadTaskMessagesRef.current = onReadTaskMessages;

  const loadTaskMessages = useCallback(
    async (
      sessionId: string,
      options?: { readonly clearPrevious?: boolean },
    ) => {
      const reader = onReadTaskMessagesRef.current;
      if (!reader) return;
      const seq = ++msgSeqRef.current;
      if (options?.clearPrevious) {
        setMessagesSessionId(sessionId);
        setTaskMessages([]);
      }
      setMessagesLoading(true);
      setMessagesError(null);
      try {
        const list = await reader(sessionId);
        if (seq !== msgSeqRef.current) return;
        setMessagesSessionId(sessionId);
        setTaskMessages(
          list.filter(
            (m) =>
              m.kind === 'user' ||
              m.kind === 'assistant' ||
              m.kind === 'notice',
          ),
        );
      } catch (err) {
        if (seq !== msgSeqRef.current) return;
        setMessagesSessionId(sessionId);
        setMessagesError(
          err instanceof Error ? err.message : '读取任务会话记录失败',
        );
      } finally {
        if (seq === msgSeqRef.current) setMessagesLoading(false);
      }
    },
    [],
  );

  const loadTaskDiff = useCallback(
    async (sessionId: string) => {
      if (!cliBridges) return;
      const seq = ++diffSeqRef.current;
      setDiffLoading(true);
      setDiffError(null);
      try {
        const diff = await cliBridges.getSessionDiff(sessionId);
        if (seq !== diffSeqRef.current) return;
        setSessionDiff(diff);
        setDiffLoaded(true);
      } catch (err) {
        if (seq !== diffSeqRef.current) return;
        setDiffError(err instanceof Error ? err.message : '读取文件变更失败');
      } finally {
        if (seq === diffSeqRef.current) setDiffLoading(false);
      }
    },
    [cliBridges],
  );

  // Validate that activeSessionId still points to the task's main session or an existing child.
  const validViewedSessionId = useMemo(() => {
    if (!selectedTask) return null;
    if (
      activeSessionId &&
      (activeSessionId === selectedTask.sessionId ||
        selectedTask.childSessions?.some(
          (c) => c.sessionId === activeSessionId,
        ))
    ) {
      return activeSessionId;
    }
    return selectedTask.sessionId ?? null;
  }, [selectedTask, activeSessionId]);

  // Reset and lazily load read-only messages only when switching selected task.
  useEffect(() => {
    void selectedTask?.id;
    msgSeqRef.current += 1;
    diffSeqRef.current += 1;
    setActiveSessionId(selectedTask?.sessionId ?? null);
    setMessagesSessionId(selectedTask?.sessionId ?? null);
    setTaskMessages([]);
    setMessagesLoading(false);
    setMessagesError(null);
    setDiffLoaded(false);
    setSessionDiff(null);
    setDiffLoading(false);
    setDiffError(null);
    setFollowUpNote('');

    if (selectedTask?.sessionId && onReadTaskMessagesRef.current) {
      void loadTaskMessages(selectedTask.sessionId, { clearPrevious: true });
    }
  }, [selectedTask?.id, selectedTask?.sessionId, loadTaskMessages]);

  // If the currently viewed child session disappears from `selectedTask.childSessions`,
  // immediately invalidate & clear stale child messages, fall back to the main task session, and reload.
  useEffect(() => {
    if (!selectedTask) return;
    if (activeSessionId && activeSessionId !== validViewedSessionId) {
      msgSeqRef.current += 1;
      setActiveSessionId(validViewedSessionId);
      setMessagesSessionId(validViewedSessionId);
      setTaskMessages([]);
      setMessagesError(null);
      if (validViewedSessionId && onReadTaskMessagesRef.current) {
        void loadTaskMessages(validViewedSessionId, { clearPrevious: true });
      } else {
        setMessagesLoading(false);
      }
    }
  }, [selectedTask, activeSessionId, validViewedSessionId, loadTaskMessages]);

  const term = query.trim().toLowerCase();
  const historyResults = onSearch
    ? history
    : history.filter((item) => item.text.toLowerCase().includes(term));

  function handleSubmitTellBunny(task: Task) {
    if (!onTellBunny) return;
    const trimmed = followUpNote.trim();
    const draft = trimmed
      ? `关于任务「${task.title}」：${trimmed}`
      : `关于任务「${task.title}」，请帮我跟进一下：`;
    setFollowUpNote('');
    onTellBunny(draft);
  }

  // ---------------- LEVEL 2: TASK DETAIL ----------------
  if (selectedTask) {
    const taskPendingCards = pendingCards.filter(
      (c) => c.source.kind === 'worker' && c.source.taskId === selectedTask.id,
    );
    const relevantPendingCards =
      taskPendingCards.length > 0
        ? taskPendingCards
        : selectedTask.state === 'waiting'
          ? pendingCards.filter((c) => c.source.kind === 'bunny')
          : [];
    const artifactEntries = selectedTask.artifacts.map((ref) => {
      const libItem = board.library.find((item) => item.id === ref.id);
      const resolvedKind = libItem?.kind ?? ref.kind;
      const resolvedAppId = libItem?.appId ?? ref.appId;
      const role = libItem?.role ?? ref.role ?? 'deliverable';
      const fileStatus = libItem?.fileStatus ?? ref.fileStatus ?? 'available';
      const openAction = resolveBoardArtifactOpenAction(
        { kind: resolvedKind, appId: resolvedAppId, fileStatus },
        miniappsById,
      );
      return { ref, libItem, role, fileStatus, openAction };
    });
    const deliverableEntries = artifactEntries.filter(
      (entry) => entry.role !== 'evidence',
    );
    const evidenceEntries = artifactEntries.filter(
      (entry) => entry.role === 'evidence',
    );
    const viewedSessionId = validViewedSessionId;
    const viewingChild =
      viewedSessionId && viewedSessionId !== selectedTask.sessionId
        ? (selectedTask.childSessions?.find(
            (c) => c.sessionId === viewedSessionId,
          ) ?? null)
        : null;
    const displayedTaskMessages =
      viewedSessionId && messagesSessionId === viewedSessionId
        ? taskMessages
        : [];
    const displayedMessagesError =
      viewedSessionId && messagesSessionId === viewedSessionId
        ? messagesError
        : null;
    const stoppable = canStopTask(selectedTask);

    const childSessionItems: FilterChipItem[] = [];
    if (selectedTask.sessionId) {
      const mainSessionId = selectedTask.sessionId;
      childSessionItems.push({
        id: mainSessionId,
        label: '主任务记录',
        pressed: !viewingChild,
        onClick: () => {
          setActiveSessionId(mainSessionId);
          void loadTaskMessages(mainSessionId, {
            clearPrevious: mainSessionId !== messagesSessionId,
          });
        },
      });
    }
    for (const child of selectedTask.childSessions ?? []) {
      childSessionItems.push({
        id: child.sessionId,
        label: `${child.title}（只读）`,
        pressed: viewingChild?.sessionId === child.sessionId,
        onClick: () => {
          setActiveSessionId(child.sessionId);
          void loadTaskMessages(child.sessionId, {
            clearPrevious: child.sessionId !== messagesSessionId,
          });
        },
      });
    }

    const sessionStatusMessage = !viewedSessionId
      ? '该任务尚未产生独立执行会话记录。'
      : messagesLoading && displayedTaskMessages.length === 0
        ? `正在读取${viewingChild ? '子会话' : '任务'}记录…`
        : messagesLoading && displayedTaskMessages.length > 0
          ? `正在刷新${viewingChild ? '子会话' : '任务'}记录…`
          : !displayedMessagesError && displayedTaskMessages.length === 0
            ? `该${viewingChild ? '子会话' : '任务'}暂无可回看的对话摘要。`
            : null;

    return (
      <aside aria-label="任务详情">
        <header>
          <button
            type="button"
            className="back"
            onClick={() => onSelectTask(null)}
          >
            <ArrowLeft /> 任务
          </button>
          <h2
            ref={taskDetailHeadingRef}
            tabIndex={-1}
            className="truncate task-detail-title"
          >
            {selectedTask.title}
          </h2>
          <button
            type="button"
            className="ml-auto"
            title="收起"
            aria-label="收起看板"
            onClick={() => show()}
          >
            <X />
          </button>
        </header>

        <div className="pages task-detail">
          {/* Q1: 现在做到哪了？ */}
          <div className="account-card">
            <div className="account-card-head">
              <i
                className="task-dot"
                data-state={selectedTask.state}
                aria-hidden="true"
              />
              <h3>现在做到哪了</h3>
              {selectedTask.spaceName && (
                <span className="provider-badge">{selectedTask.spaceName}</span>
              )}
              <span className="provider-badge ml-auto">
                {getTaskStateLabel(selectedTask)}
              </span>
            </div>
            <p className="account-hint">
              {selectedTask.label || '暂无最新进度说明。'}
            </p>
            {selectedTask.progress && (
              <>
                <small>
                  进度：
                  <AnimatedNumber value={selectedTask.progress.done} /> /{' '}
                  <AnimatedNumber value={selectedTask.progress.total} />{' '}
                  {selectedTask.progress.unit}
                </small>
                <progress
                  aria-label={selectedTask.title}
                  value={selectedTask.progress.done}
                  max={selectedTask.progress.total}
                />
              </>
            )}
            <div className="account-actions">
              <small>
                更新于 {selectedTask.updatedAt.slice(5, 16).replace('T', ' ')}
              </small>
              {stoppable && onStopTask && (
                <button
                  type="button"
                  className="mini-btn ml-auto"
                  onClick={() => onStopTask(selectedTask.id)}
                >
                  <Square size={11} /> 停止任务
                </button>
              )}
              {viewedSessionId && onReadTaskMessages && (
                <button
                  type="button"
                  className={`mini-btn ${stoppable && onStopTask ? '' : 'ml-auto'}`}
                  disabled={messagesLoading}
                  onClick={() => void loadTaskMessages(viewedSessionId)}
                >
                  <RefreshCw size={12} />{' '}
                  {messagesLoading ? '读取中…' : '刷新记录'}
                </button>
              )}
            </div>

            {selectedTask.childSessions &&
              selectedTask.childSessions.length > 0 && (
                <FilterChipGroup
                  label="执行子会话（只读）"
                  items={childSessionItems}
                />
              )}

            <LiveStatusRegion
              politeness="assertive"
              className="account-banner"
              dataTone="error"
              message={viewedSessionId ? displayedMessagesError : null}
              action={
                viewedSessionId ? (
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => void loadTaskMessages(viewedSessionId)}
                  >
                    重试
                  </button>
                ) : undefined
              }
            />
            <LiveStatusRegion
              politeness="polite"
              className="account-hint"
              message={sessionStatusMessage}
              visuallyHidden={Boolean(
                messagesLoading && displayedTaskMessages.length > 0,
              )}
            />
            {viewedSessionId &&
              !displayedMessagesError &&
              displayedTaskMessages.length > 0 && (
                <div className="provider-list">
                  {displayedTaskMessages.map((msg) => (
                    <div key={msg.id} className="provider-item">
                      <div className="provider-item-head">
                        <span className="provider-badge">
                          {msg.kind === 'user'
                            ? '指令'
                            : msg.kind === 'assistant'
                              ? '答复'
                              : '提示'}
                        </span>
                        <small className="ml-auto">
                          {msg.at.slice(11, 16)}
                        </small>
                      </div>
                      <p className="session-msg-body">
                        {msg.kind === 'user' ||
                        msg.kind === 'assistant' ||
                        msg.kind === 'notice'
                          ? msg.text
                          : ''}
                      </p>
                    </div>
                  ))}
                </div>
              )}
          </div>

          {/* Q2: 需要我决定什么？ */}
          <div className="account-card">
            <div className="account-card-head">
              <h3>
                <ShieldAlert size={14} aria-hidden="true" /> 需要我决定什么
              </h3>
              {relevantPendingCards.length > 0 && (
                <span className="provider-badge ml-auto">
                  <AnimatedNumber value={relevantPendingCards.length} />{' '}
                  项待处理
                </span>
              )}
            </div>
            {relevantPendingCards.length === 0 ? (
              <p className="account-hint">当前没有待你确认或回答的事项。</p>
            ) : (
              <div className="provider-list">
                {relevantPendingCards.map((c) => (
                  <div key={c.id} className="provider-item">
                    <div className="provider-item-head">
                      <strong className="truncate">{c.action}</strong>
                      <small className="ml-auto">{c.requester}</small>
                    </div>
                    {c.reason && <small>{c.reason}</small>}
                    {onFocusPendingCard && (
                      <div className="account-actions">
                        <button
                          type="button"
                          className="mini-btn primary-soft"
                          onClick={onFocusPendingCard}
                        >
                          回到主对话处理
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Q3: 改了什么（Diff）？ */}
          {(() => {
            const diffTarget = resolveDiffConversationId(selectedTask);
            const hasDiffFiles = Boolean(
              diffLoaded && sessionDiff && sessionDiff.files.length > 0,
            );
            const diffStatusMessage = !cliBridges
              ? '当前核心服务未启用文件变更查询能力。'
              : diffLoading
                ? '正在读取文件变更…'
                : diffError
                  ? null
                  : !diffLoaded
                    ? diffTarget.taskScoped
                      ? '点击右上角「查看任务变更」按需读取该任务修改的文件差异。'
                      : '后台子任务尚未暴露独立差异句柄；可点击右上角查看当前主对话工作区累计变更。'
                    : !sessionDiff || sessionDiff.files.length === 0
                      ? sessionDiff?.truncated
                        ? '变更位于受保护或工作区外路径，已按安全策略隐藏。'
                        : '暂无可展示的工作区文件改动。'
                      : `${diffTarget.taskScoped ? '任务变更' : '当前主对话工作区累计变更'}：共 ${sessionDiff.files.length} 个文件${sessionDiff.truncated ? '（部分已截断）' : ''}`;
            return (
              <div className="account-card">
                <div className="account-card-head">
                  <h3>
                    <FileDiff size={14} aria-hidden="true" />{' '}
                    改了什么（文件变更）
                  </h3>
                  {cliBridges && (
                    <button
                      type="button"
                      className="mini-btn ml-auto"
                      disabled={diffLoading}
                      onClick={() =>
                        void loadTaskDiff(diffTarget.conversationId)
                      }
                    >
                      <RefreshCw size={12} />{' '}
                      {diffLoading
                        ? '读取中…'
                        : diffLoaded
                          ? '刷新变更'
                          : diffTarget.taskScoped
                            ? '查看任务变更'
                            : '查看工作区变更'}
                    </button>
                  )}
                </div>
                <LiveStatusRegion
                  politeness="assertive"
                  className="account-banner"
                  dataTone="error"
                  message={cliBridges ? diffError : null}
                  action={
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() =>
                        void loadTaskDiff(diffTarget.conversationId)
                      }
                    >
                      重试
                    </button>
                  }
                />
                <LiveStatusRegion
                  politeness="polite"
                  className="account-hint"
                  message={diffStatusMessage}
                  visuallyHidden={Boolean(hasDiffFiles && !diffLoading)}
                />
                {cliBridges && !diffError && hasDiffFiles && sessionDiff && (
                  <div className="provider-list">
                    <small>
                      {diffTarget.taskScoped
                        ? '任务变更'
                        : '当前主对话工作区累计变更'}
                      ：共 <AnimatedNumber value={sessionDiff.files.length} />{' '}
                      个文件
                      {sessionDiff.truncated ? '（部分已截断）' : ''}
                    </small>
                    {sessionDiff.files.map((file) => (
                      <AgentToolCard
                        key={`task-diff-${file.relativePath}`}
                        name={file.relativePath}
                        status="completed"
                        statusLabel={DIFF_KIND_LABELS[file.kind]}
                        icon={
                          <FileDiff
                            className="size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                        }
                        meta={
                          file.additions !== undefined ||
                          file.deletions !== undefined
                            ? `+${file.additions ?? 0} / -${file.deletions ?? 0}`
                            : undefined
                        }
                        output={file.patch}
                        outputAsReadonlyTextarea
                        outputAriaLabel={`${file.relativePath} 文件差异`}
                        wrapName
                        defaultOpen
                      >
                        {file.truncated && (
                          <small>（该文件差异已截断展示）</small>
                        )}
                      </AgentToolCard>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

          {/* Q4: 成果在哪，能否用 MiniApp 打开继续改？ */}
          <div className="account-card">
            <div className="account-card-head">
              <h3>成果与后续施工</h3>
            </div>
            {deliverableEntries.length === 0 && evidenceEntries.length === 0 ? (
              <p className="account-hint">该任务暂未产出归档成果。</p>
            ) : (
              <>
                {deliverableEntries.length === 0 ? (
                  <p className="account-hint">
                    暂无对外交付物，下方可展开查看验证证据。
                  </p>
                ) : (
                  <div className="provider-list">
                    {deliverableEntries.map(
                      ({ ref, libItem, fileStatus, openAction }) => {
                        const title = libItem?.title ?? ref.title;
                        const unavailable = openAction.kind === 'unavailable';
                        return (
                          <div key={ref.id} className="provider-item">
                            <div className="provider-item-head">
                              <FileText size={14} />
                              <strong className="truncate">{title}</strong>
                              {fileStatus === 'missing' && (
                                <span className="provider-badge ml-auto">
                                  文件已失效
                                </span>
                              )}
                              {fileStatus === 'unavailable' && (
                                <span className="provider-badge ml-auto">
                                  不可访问
                                </span>
                              )}
                            </div>
                            {unavailable ? (
                              <small>
                                {libItem?.unavailableReason ||
                                  '文件已移动、删除或超出授权范围。'}
                              </small>
                            ) : (
                              libItem?.summary && (
                                <small>{libItem.summary}</small>
                              )
                            )}
                            <div className="account-actions">
                              {openAction.kind === 'miniapp' && (
                                <button
                                  type="button"
                                  className="mini-btn primary-soft"
                                  aria-label={`用 ${openAction.app.name} 打开「${title}」继续改`}
                                  onClick={() =>
                                    onOpenArtifact
                                      ? void onOpenArtifact(ref.id, 'miniapp')
                                      : enter(openAction.app)
                                  }
                                >
                                  用 {openAction.app.name} 打开继续改{' '}
                                  <ChevronRight size={13} />
                                </button>
                              )}
                              {openAction.kind === 'link' && onOpenArtifact && (
                                <button
                                  type="button"
                                  className="mini-btn primary-soft"
                                  aria-label={`打开链接「${title}」`}
                                  onClick={() =>
                                    void onOpenArtifact(ref.id, 'link')
                                  }
                                >
                                  打开链接 <ChevronRight size={13} />
                                </button>
                              )}
                              {openAction.kind === 'system' &&
                                onOpenArtifact && (
                                  <button
                                    type="button"
                                    className="mini-btn primary-soft"
                                    aria-label={`打开文件「${title}」`}
                                    onClick={() =>
                                      void onOpenArtifact(ref.id, 'system')
                                    }
                                  >
                                    打开文件 <ChevronRight size={13} />
                                  </button>
                                )}
                              {onTellBunny && (
                                <button
                                  type="button"
                                  className="mini-btn"
                                  aria-label={`将「${title}」交给 Bunny`}
                                  onClick={() =>
                                    onTellBunny(
                                      `请帮我基于成果「${title}」（任务：${selectedTask.title}）继续处理：`,
                                    )
                                  }
                                >
                                  交给 Bunny
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      },
                    )}
                  </div>
                )}
                {evidenceEntries.length > 0 && (
                  <details style={{ marginTop: 8 }}>
                    <summary
                      className="account-hint"
                      style={{ cursor: 'pointer' }}
                    >
                      验证证据（{evidenceEntries.length}）
                    </summary>
                    <div className="provider-list" style={{ marginTop: 6 }}>
                      {evidenceEntries.map(({ ref, libItem, fileStatus }) => (
                        <div key={ref.id} className="provider-item">
                          <div className="provider-item-head">
                            <FileText size={14} />
                            <strong className="truncate">
                              {libItem?.title ?? ref.title}
                            </strong>
                            <span className="provider-badge ml-auto">
                              {fileStatus === 'missing'
                                ? '已失效'
                                : fileStatus === 'unavailable'
                                  ? '不可访问'
                                  : '证据'}
                            </span>
                          </div>
                          {libItem?.summary && <small>{libItem.summary}</small>}
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </>
            )}
          </div>

          {/* 告诉 Bunny（只读详情不直接向后台会话发送，生成主对话草稿由用户确认） */}
          {onTellBunny && (
            <div className="account-card tell-bunny-card">
              <div className="account-card-head">
                <h3>
                  <MessageSquarePlus size={14} aria-hidden="true" /> 告诉 Bunny
                </h3>
              </div>
              <p className="account-hint">
                后台任务详情为只读；补充说明将带任务引用填入主对话输入框，由你确认后发送。
              </p>
              <div className="inline-panel-row">
                <input
                  type="text"
                  className="composer-input"
                  aria-label="告诉 Bunny 关于该任务的补充说明"
                  placeholder="补充要求、调整方向或追问进度…"
                  value={followUpNote}
                  onChange={(e) => setFollowUpNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      handleSubmitTellBunny(selectedTask);
                    }
                  }}
                />
                <button
                  type="button"
                  className="mini-btn primary-soft"
                  onClick={() => handleSubmitTellBunny(selectedTask)}
                >
                  填入主对话
                </button>
              </div>
            </div>
          )}
        </div>
      </aside>
    );
  }

  // ---------------- LEVEL 1: BOARD LIST ----------------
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

  const historyScopeItems: FilterChipItem[] = (
    ['all', 'bunny', 'miniapp'] as const
  ).map((scopeOption) => ({
    id: scopeOption,
    label:
      scopeOption === 'all'
        ? '全部'
        : scopeOption === 'bunny'
          ? 'Bunny'
          : '小程序',
    pressed: historyScope === scopeOption,
    onClick: () => handleScopeFilterChange(scopeOption),
  }));

  const historyArtifactFilterItems: FilterChipItem[] = [
    {
      id: 'artifacts-only',
      label: '含产物',
      pressed: historyArtifactsOnly,
      onClick: handleArtifactsFilterToggle,
    },
  ];

  const historyProjectScopeItems: FilterChipItem[] = [
    {
      id: 'current',
      label: activeProjectId ? '当前项目' : '当前工作区',
      pressed: historyProjectMode === 'current',
      onClick: () => handleProjectModeChange('current'),
    },
    {
      id: 'all',
      label: '跨项目',
      pressed: historyProjectMode === 'all',
      onClick: () => handleProjectModeChange('all'),
    },
  ];

  const historySearchStatusMessage =
    onQueryHistory && historyPage
      ? historyQueryPending
        ? '正在搜索历史…'
        : historyPage.items.length > 0
          ? `已找到 ${historyPage.totalMatched} 条历史记录`
          : query.trim() ||
              historyScope !== 'all' ||
              historyArtifactsOnly ||
              historyProjectMode === 'current'
            ? '没找到，换个词或切换筛选条件试试。'
            : '还没有已归档的对话历史。'
      : onQueryHistory && historyQueryPending
        ? '正在搜索历史…'
        : historyResults.length === 0
          ? query.trim()
            ? '没找到，换个词试试。'
            : '还没有已归档的对话历史。'
          : null;

  const historySearchStatusHidden = Boolean(
    onQueryHistory &&
      historyPage &&
      !historyQueryPending &&
      historyPage.items.length > 0,
  );

  const historyLocateStatusMessage =
    locateState.status === 'loading'
      ? '正在加载前后文…'
      : locateState.status === 'not-found'
        ? '该历史记录已被删除或不再存在，已刷新列表。'
        : null;

  const historyLocateErrorMessage =
    locateState.status === 'error' ? locateState.message : null;

  return (
    <aside ref={boardAsideRef} tabIndex={-1} aria-label="看板">
      <header>
        <AccessibleTabs
          items={BOARD_TAB_ITEMS}
          value={tab}
          onChange={(nextTab) => {
            skipTaskRestore();
            onSelectTask(null);
            show(nextTab);
          }}
          label="看板分类"
          idPrefix={BOARD_TABS_ID_PREFIX}
          panelId={BOARD_TABPANEL_ID}
        />
        <button
          type="button"
          className="ml-auto"
          title="收起"
          aria-label="收起看板"
          onClick={() => show()}
        >
          <X />
        </button>
      </header>

      <div
        className="pages"
        role="tabpanel"
        id={BOARD_TABPANEL_ID}
        aria-labelledby={getAccessibleTabId(BOARD_TABS_ID_PREFIX, tab)}
      >
        {(tab === 'tasks' || tab === 'library') && spaceFilters.length > 0 && (
          <FilterChipGroup label="按空间筛选" items={spaceFilterItems} />
        )}

        {tab === 'tasks' &&
          (() => {
            const visibleTasks = selectedSpaceId
              ? board.tasks.filter((t) => t.spaceId === selectedSpaceId)
              : board.tasks;
            return visibleTasks.length === 0 ? (
              <p className="account-hint">
                {selectedSpaceId
                  ? '当前空间下还没有任务。'
                  : '当前还没有任务。直接向 Bunny 说出需求，后台执行中的任务与完成记录会展示在这里。'}
              </p>
            ) : (
              <div className="task-list">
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
                    <button
                      key={task.id}
                      type="button"
                      className="row task-list-row"
                      data-task-id={task.id}
                      onClick={(e) => {
                        captureTaskTrigger(e.currentTarget);
                        onSelectTask(task.id);
                      }}
                    >
                      <i data-state={task.state} aria-hidden="true" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <strong className="truncate">{task.title}</strong>
                          {task.spaceName && (
                            <span className="provider-badge">
                              {task.spaceName}
                            </span>
                          )}
                          {hasTaskPending && (
                            <span className="provider-badge">待决定</span>
                          )}
                        </div>
                        <p className="truncate">{task.label}</p>
                        {p && (
                          <progress
                            aria-label={task.title}
                            value={p.done}
                            max={p.total}
                          />
                        )}
                        {(deliverableCount > 0 ||
                          (task.childSessions?.length ?? 0) > 0) && (
                          <small>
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
                          </small>
                        )}
                      </div>
                      <small className="ml-auto shrink-0">
                        {p ? `${p.done}/${p.total}` : getTaskStateLabel(task)} ·{' '}
                        {task.updatedAt.slice(11, 16)}
                      </small>
                      <ChevronRight />
                    </button>
                  );
                })}
              </div>
            );
          })()}

        {tab === 'library' &&
          (() => {
            const visibleLibrary = selectedSpaceId
              ? board.library.filter((item) => item.spaceId === selectedSpaceId)
              : board.library;
            const deliverables = visibleLibrary.filter(
              (item) => item.role !== 'evidence',
            );
            const evidences = visibleLibrary.filter(
              (item) => item.role === 'evidence',
            );
            const renderItem = (item: BoardData['library'][number]) => {
              const openAction = resolveBoardArtifactOpenAction(
                item,
                miniappsById,
              );
              const unavailable = openAction.kind === 'unavailable';
              const body = (
                <>
                  {item.kind === 'table' ? <Sheet /> : <FileText />}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <strong className="truncate">{item.title}</strong>
                      {item.spaceName && (
                        <span className="provider-badge">{item.spaceName}</span>
                      )}
                      {item.fileStatus === 'missing' && (
                        <span className="provider-badge">文件已失效</span>
                      )}
                      {item.fileStatus === 'unavailable' && (
                        <span className="provider-badge">不可访问</span>
                      )}
                    </div>
                    <p>
                      {unavailable
                        ? item.unavailableReason || item.summary
                        : item.summary}
                    </p>
                  </div>
                </>
              );
              const isHighlighted = highlightedLibraryId === item.id;
              const highlightedAttr = isHighlighted ? 'true' : undefined;
              return openAction.kind === 'miniapp' ? (
                <button
                  type="button"
                  className="row"
                  key={item.id}
                  data-library-id={item.id}
                  data-library-highlighted={highlightedAttr}
                  onClick={() => {
                    setHighlightedLibraryId(null);
                    if (onOpenArtifact) {
                      void onOpenArtifact(item.id, 'miniapp');
                    } else {
                      enter(openAction.app);
                    }
                  }}
                >
                  {body}
                  <ChevronRight className="ml-auto" />
                </button>
              ) : (
                <details
                  key={item.id}
                  open={isHighlighted}
                  onToggle={(e) => {
                    if (isHighlighted && !e.currentTarget.open) {
                      setHighlightedLibraryId(null);
                    }
                  }}
                >
                  <summary
                    className="row"
                    data-library-id={item.id}
                    data-library-highlighted={highlightedAttr}
                  >
                    {body}
                    <ChevronRight className="ml-auto" />
                  </summary>
                  <div style={{ padding: '6px 4px 12px' }}>
                    <p className="account-hint">
                      {unavailable
                        ? item.unavailableReason ||
                          '文件已移动、删除或超出已授权目录。'
                        : item.summary || '暂无详细摘要。'}
                      {' · '}
                      {item.createdAt.slice(0, 16).replace('T', ' ')}
                    </p>
                    <div className="account-actions" style={{ marginTop: 6 }}>
                      {openAction.kind === 'link' && onOpenArtifact && (
                        <button
                          type="button"
                          className="mini-btn primary-soft"
                          aria-label={`打开链接「${item.title}」`}
                          onClick={() => void onOpenArtifact(item.id, 'link')}
                        >
                          打开链接
                        </button>
                      )}
                      {openAction.kind === 'system' && onOpenArtifact && (
                        <button
                          type="button"
                          className="mini-btn primary-soft"
                          aria-label={`打开文件「${item.title}」`}
                          onClick={() => void onOpenArtifact(item.id, 'system')}
                        >
                          打开文件
                        </button>
                      )}
                      {onTellBunny && (
                        <button
                          type="button"
                          className="mini-btn"
                          aria-label={`将「${item.title}」交给 Bunny`}
                          onClick={() =>
                            onTellBunny(
                              `请帮我处理抽屉里的成果「${item.title}」：`,
                            )
                          }
                        >
                          交给 Bunny
                        </button>
                      )}
                    </div>
                  </div>
                </details>
              );
            };

            return visibleLibrary.length === 0 ? (
              <p className="account-hint">
                {selectedSpaceId
                  ? '当前空间下还没有成果。'
                  : '抽屉里还没有成果。任务产出的文档、表格或可编辑作品会收纳在这里。'}
              </p>
            ) : (
              <>
                {deliverables.map(renderItem)}
                {evidences.length > 0 && (
                  <details style={{ marginTop: 8 }}>
                    <summary
                      className="account-hint"
                      style={{ cursor: 'pointer', padding: '4px 0' }}
                    >
                      验证证据（{evidences.length}）
                    </summary>
                    {evidences.map(renderItem)}
                  </details>
                )}
              </>
            );
          })()}

        {tab === 'miniapps' &&
          (board.miniapps.length === 0 ? (
            <p className="account-hint">
              还没有可用的小程序，可在「设置 →
              小程序与插件」中启用或导入本地插件。
            </p>
          ) : (
            board.miniapps.map((app, index) => {
              const Icon =
                MINIAPP_ICONS[index % MINIAPP_ICONS.length] ?? FileText;
              return (
                <button
                  type="button"
                  className="row"
                  key={app.id}
                  onClick={() => enter(app)}
                >
                  <span className="avatar">
                    <Icon />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <strong className="truncate">{app.name}</strong>
                      {app.state !== 'stopped' && (
                        <span className="provider-badge">
                          {MINIAPP_STATE_LABELS[app.state]}
                        </span>
                      )}
                    </div>
                    <p>{app.errorMessage ?? app.purpose}</p>
                  </div>
                  <ChevronRight className="ml-auto" />
                </button>
              );
            })
          ))}

        {tab !== 'miniapps' && (
          <details
            ref={historyDetailsRef}
            className="history"
            onToggle={(e) => {
              if (!e.currentTarget.open) {
                if (
                  suppressNextHistoryToggleSearchRef.current === e.currentTarget
                ) {
                  suppressNextHistoryToggleSearchRef.current = null;
                }
                return;
              }
              if (
                suppressNextHistoryToggleSearchRef.current === e.currentTarget
              ) {
                suppressNextHistoryToggleSearchRef.current = null;
                return;
              }
              if (onQueryHistoryRef.current || onSearchRef.current) {
                dispatchHistorySearch(
                  query,
                  historyScope,
                  historyArtifactsOnly,
                  historyProjectMode,
                );
              }
            }}
          >
            <summary>
              <History /> 历史 <ChevronRight className="ml-auto" />
            </summary>
            <input
              ref={historySearchInputRef}
              type="search"
              aria-label="搜索原话和最终答复"
              placeholder="搜索原话、汇报和最终答复"
              value={query}
              onChange={(e) => handleSearchChange(e.target.value)}
            />
            {onQueryHistory && (
              <div className="history-filter-groups">
                <FilterChipGroup label="按来源筛选" items={historyScopeItems} />
                <FilterChipGroup
                  label="按产物筛选"
                  items={historyArtifactFilterItems}
                />
                <FilterChipGroup
                  label="按项目范围筛选"
                  items={historyProjectScopeItems}
                />
              </div>
            )}
            <LiveStatusRegion
              politeness="assertive"
              className="account-hint"
              style={{ marginTop: 4 }}
              message={historyError}
            />
            <LiveStatusRegion
              politeness="polite"
              className="account-hint"
              message={historySearchStatusMessage}
              visuallyHidden={historySearchStatusHidden}
            />
            <LiveStatusRegion
              politeness="polite"
              message={historyLocateStatusMessage}
              visuallyHidden
            />
            <LiveStatusRegion
              politeness="assertive"
              message={historyLocateErrorMessage}
              visuallyHidden
            />
            {archivedSegmentView &&
              (() => {
                const archivedExcerpt = formatHistoryExcerpt(
                  archivedSegmentView.context.entry.text,
                );
                return (
                  <div
                    className="account-card"
                    style={{ marginTop: 6, marginBottom: 8 }}
                  >
                    <div className="flex items-center gap-2">
                      <h3
                        ref={archivedHeadingRef}
                        tabIndex={-1}
                        style={{ margin: 0, fontSize: 13 }}
                      >
                        只读归档分段
                      </h3>
                      <span className="provider-badge">
                        {archivedSegmentView.context.location.segmentId}
                      </span>
                      {archivedSegmentView.context.location.projectId && (
                        <span className="provider-badge">
                          {resolveProjectLabel(
                            archivedSegmentView.context.location.projectId,
                          )}
                        </span>
                      )}
                      <button
                        type="button"
                        className="mini-btn ml-auto"
                        onClick={() => setArchivedSegmentView(null)}
                      >
                        返回列表
                      </button>
                    </div>
                    <p className="account-hint" style={{ marginTop: 4 }}>
                      {archivedSegmentView.appUnavailable
                        ? '该记录来自历史分段，且对应小程序当前未启用或不可用；以下为只读归档上下文。'
                        : '该记录属于已翻篇的历史分段，当前主会话已进入新分段；以下为原始轮次的只读归档上下文。'}
                    </p>
                    <div style={{ marginTop: 6 }}>
                      {archivedSegmentView.context.before.map((prev) => (
                        <p key={prev.id} className="account-hint">
                          <b>{formatHistoryAuthor(prev)}</b>　{prev.text}
                        </p>
                      ))}
                      <p
                        style={{
                          padding: '4px 6px',
                          borderRadius: 6,
                          background: 'rgba(37, 99, 235, 0.08)',
                        }}
                      >
                        <b>
                          {formatHistoryAuthor(
                            archivedSegmentView.context.entry,
                          )}
                        </b>
                        　{archivedSegmentView.context.entry.text}
                      </p>
                      {archivedSegmentView.context.after.map((next) => (
                        <p key={next.id} className="account-hint">
                          <b>{formatHistoryAuthor(next)}</b>　{next.text}
                        </p>
                      ))}
                      {renderResolvedArtifactActions(
                        archivedSegmentView.context.entry,
                      )}
                    </div>
                    <div className="account-actions" style={{ marginTop: 6 }}>
                      {onTellBunny && (
                        <button
                          type="button"
                          className="mini-btn primary-soft"
                          aria-label={`引用到输入框：${archivedExcerpt}`}
                          onClick={() =>
                            onTellBunny(
                              formatHistoryQuoteText(
                                archivedSegmentView.context.entry,
                              ),
                            )
                          }
                        >
                          引用到输入框
                        </button>
                      )}
                      {!archivedSegmentView.appUnavailable && (
                        <button
                          type="button"
                          className="mini-btn"
                          aria-label={`前往当前新分段：${archivedExcerpt}`}
                          onClick={() => {
                            skipArchivedRestore();
                            const loc = archivedSegmentView.context.location;
                            if (loc.source.kind === 'bunny') {
                              enter(undefined);
                            } else {
                              const targetApp = miniappsById.get(
                                loc.source.appId,
                              );
                              if (targetApp) enter(targetApp);
                            }
                            setArchivedSegmentView(null);
                          }}
                        >
                          前往当前新分段
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}
            {onQueryHistory && historyPage ? (
              !historyQueryPending && historyPage.items.length > 0 ? (
                <div>
                  {historyPage.items.map((entry) => {
                    const isExpanded =
                      locateState.status !== 'idle' &&
                      locateState.entryId === entry.id;
                    const contextPanelId = `history-context-${entry.id}`;
                    const entryExcerpt = formatHistoryExcerpt(entry.text);
                    const entryProjectLabel =
                      resolveProjectLabel(entry.projectId) ??
                      (historyProjectMode === 'all' ? '默认工作区' : undefined);
                    return (
                      <div key={entry.id} style={{ padding: '4px 0' }}>
                        <button
                          type="button"
                          className="row"
                          style={{ width: '100%', textAlign: 'left' }}
                          aria-expanded={isExpanded}
                          aria-controls={
                            isExpanded ? contextPanelId : undefined
                          }
                          onClick={() => void handleToggleHistoryContext(entry)}
                        >
                          <div className="min-w-0 flex-1">
                            <div
                              className="flex items-center gap-2"
                              style={{ flexWrap: 'wrap' }}
                            >
                              <b>{formatHistoryAuthor(entry)}</b>
                              <small>
                                {entry.at.slice(0, 16).replace('T', ' ')}
                              </small>
                              {entryProjectLabel && (
                                <span className="provider-badge">
                                  {entryProjectLabel}
                                </span>
                              )}
                              {entry.artifacts.length > 0 && (
                                <span className="provider-badge">
                                  产物 {entry.artifacts.length}
                                </span>
                              )}
                            </div>
                            <p>{entry.text}</p>
                          </div>
                        </button>
                        {isExpanded && (
                          <div
                            id={contextPanelId}
                            className="account-card"
                            style={{ marginTop: 4, marginBottom: 6 }}
                          >
                            {locateState.status === 'loading' ? (
                              <small>正在加载前后文…</small>
                            ) : locateState.status === 'not-found' ? (
                              <p className="account-hint">
                                该历史记录已被删除或不再存在，已刷新列表。
                              </p>
                            ) : locateState.status === 'error' ? (
                              <div className="account-actions">
                                <span className="account-hint">
                                  {locateState.message}
                                </span>
                                <button
                                  type="button"
                                  className="mini-btn"
                                  onClick={() =>
                                    void loadHistoryContext(entry.id)
                                  }
                                >
                                  重试
                                </button>
                              </div>
                            ) : locateState.status === 'ok' ? (
                              <>
                                {locateState.context.before.map((prev) => (
                                  <p key={prev.id} className="account-hint">
                                    <b>{formatHistoryAuthor(prev)}</b>　
                                    {prev.text}
                                  </p>
                                ))}
                                <p>
                                  <b>
                                    {formatHistoryAuthor(
                                      locateState.context.entry,
                                    )}
                                  </b>
                                  　{locateState.context.entry.text}
                                </p>
                                {locateState.context.after.map((next) => (
                                  <p key={next.id} className="account-hint">
                                    <b>{formatHistoryAuthor(next)}</b>　
                                    {next.text}
                                  </p>
                                ))}
                                {renderResolvedArtifactActions(
                                  locateState.context.entry,
                                )}
                                <div
                                  className="account-actions"
                                  style={{ marginTop: 6 }}
                                >
                                  {onJumpToHistory && (
                                    <button
                                      type="button"
                                      className="mini-btn primary-soft"
                                      aria-label={`定位原轮次：${entryExcerpt}`}
                                      onClick={(e) => {
                                        const triggerBtn = e.currentTarget;
                                        const outcome = onJumpToHistory(
                                          locateState.context.location,
                                          locateState.context,
                                        );
                                        if (
                                          outcome.mode === 'archived-segment'
                                        ) {
                                          captureArchivedTrigger(triggerBtn);
                                          setArchivedSegmentView({
                                            context: locateState.context,
                                            appUnavailable: Boolean(
                                              outcome.appUnavailable,
                                            ),
                                          });
                                        }
                                      }}
                                    >
                                      定位原轮次
                                    </button>
                                  )}
                                  {onTellBunny && (
                                    <button
                                      type="button"
                                      className="mini-btn"
                                      aria-label={`引用到输入框：${entryExcerpt}`}
                                      onClick={() =>
                                        onTellBunny(
                                          formatHistoryQuoteText(
                                            locateState.context.entry,
                                          ),
                                        )
                                      }
                                    >
                                      引用到输入框
                                    </button>
                                  )}
                                </div>
                              </>
                            ) : null}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {historyPage.hasMore && onLoadMoreHistory && (
                    <div className="account-actions" style={{ marginTop: 6 }}>
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={historyLoadingMore || historyQueryPending}
                        onClick={() => onLoadMoreHistory()}
                      >
                        {historyLoadingMore || historyQueryPending
                          ? '正在加载…'
                          : `加载更多（共 ${historyPage.totalMatched} 条）`}
                      </button>
                    </div>
                  )}
                </div>
              ) : null
            ) : historyResults.length ? (
              historyResults.map((item) => (
                <p key={`${item.who}:${item.text}`}>
                  <b>{item.who}</b>　{item.text}
                </p>
              ))
            ) : null}
          </details>
        )}

        {onOpenCliPanel && (
          <div className="board-cli-shortcuts">
            <button
              type="button"
              className="mini-btn"
              onClick={() => onOpenCliPanel('usage')}
            >
              <BarChart3 size={13} /> 用量统计
            </button>
          </div>
        )}
      </div>
    </aside>
  );
});

export interface SettingsProps {
  readonly visible: boolean;
  readonly close: () => void;
  readonly theme: string;
  readonly settings: SettingsData;
  readonly onChange?: (change: SettingsChange) => Promise<boolean> | undefined;
  readonly onUpdatePreferences?: (
    patch: Partial<Pick<SettingsData['preferences'], 'theme' | 'keepInTray'>>,
  ) => Promise<boolean> | undefined;
  readonly cliAccount?: CliAccountBridge;
  readonly cliSecurity?: CliSecurityBridge;
  readonly cliExtensions?: CliExtensionsBridge;
  readonly cliBridges?: CliBridgesBridge;
  readonly workersBridge?: WorkersBridgeSlice;
  readonly liveOccupancy?: WorkerOccupancySnapshot | null;
  readonly activeConversationId?: string;
  readonly onChooseAndGrantFolder?: () => Promise<void> | undefined;
  readonly onUpdateFolderAccess?: (
    folder: FolderRef,
    access: FolderGrant['access'],
  ) => Promise<boolean> | undefined;
  readonly onRevokeFolder?: (folderId: string) => Promise<void> | undefined;
  readonly onNotify?: (message: string) => void;
  readonly onAccountUpdated?: () =>
    | Promise<SettingsData | undefined>
    | undefined;
  readonly onExtensionsUpdated?: () => void;
  readonly onSkillsChanged?: () => void;
  readonly onOpenMiniApp?: (pluginId: string) => void;
}

export function Settings({
  visible,
  close,
  theme,
  settings,
  onChange,
  onUpdatePreferences,
  cliAccount: cliAccountProp,
  cliSecurity: cliSecurityProp,
  cliExtensions: cliExtensionsProp,
  cliBridges: cliBridgesProp,
  workersBridge: workersBridgeProp,
  liveOccupancy,
  activeConversationId,
  onChooseAndGrantFolder,
  onUpdateFolderAccess,
  onRevokeFolder,
  onNotify,
  onAccountUpdated,
  onExtensionsUpdated,
  onSkillsChanged,
  onOpenMiniApp,
}: SettingsProps) {
  const cliAccount = useCliAccountBridge(cliAccountProp);
  const cliSecurity = useCliSecurityBridge(cliSecurityProp);
  const cliExtensions = useCliExtensionsBridge(cliExtensionsProp);
  const cliBridges = useCliBridgesBridge(cliBridgesProp);
  const workersBridge = useWorkersBridge(workersBridgeProp);
  const runnableProviders = useMemo(
    () =>
      settings.models.providers.filter(
        (p) => p.keyConfigured && p.models.length > 0,
      ),
    [settings.models.providers],
  );
  const knownModelKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const p of runnableProviders) {
      for (const modelId of p.models) {
        keys.add(encodeModelRef({ providerId: p.id, modelId }));
      }
    }
    return keys;
  }, [runnableProviders]);

  const [folderBusy, setFolderBusy] = useState(false);
  const advancedTabsPillId = useId();
  const [confirmUpgradeFolderId, setConfirmUpgradeFolderId] = useState<
    string | null
  >(null);
  const [installedPluginIds, setInstalledPluginIds] = useState<
    readonly string[]
  >([]);
  const [installedPlugins, setInstalledPlugins] = useState<
    readonly CliInstalledPlugin[]
  >([]);
  const [installedPluginsLoaded, setInstalledPluginsLoaded] = useState(false);
  const [installedExtensionsSeq, setInstalledExtensionsSeq] = useState(0);
  const [advancedExtensionsSeq, setAdvancedExtensionsSeq] = useState(0);
  const [accountModelsRefreshSeq, setAccountModelsRefreshSeq] = useState(0);
  const [optimisticRoles, setOptimisticRoles] = useState<ModelSettings | null>(
    null,
  );
  const latestRolesRef = useRef<ModelSettings>(settings.models.roles);
  const pendingRoleOpsRef = useRef(0);
  const rolesCommitChainRef = useRef<Promise<void>>(Promise.resolve());
  const accountRefreshFailedRef = useRef(false);
  const mountedEpochRef = useRef(1);

  useEffect(() => {
    const epoch = ++mountedEpochRef.current;
    if (!visible) {
      pendingRoleOpsRef.current = 0;
      setOptimisticRoles(null);
    }
    return () => {
      if (mountedEpochRef.current === epoch) {
        mountedEpochRef.current += 1;
      }
    };
  }, [visible]);

  useEffect(() => {
    if (pendingRoleOpsRef.current === 0) {
      latestRolesRef.current = settings.models.roles;
      setOptimisticRoles(null);
    }
  }, [settings.models.roles]);

  const effectiveRoles = optimisticRoles ?? settings.models.roles;

  // Advanced section is collapsed by default; sub-tabs mount lazily on first view and stay
  // hidden (not unmounted) while Settings & Advanced stay open so unsaved drafts are never lost.
  const hasWorkersBridge = Boolean(
    workersBridge?.listWorkerProfiles ||
      workersBridge?.getWorkerOccupancy ||
      workersBridge?.getWorkerConcurrency ||
      workersBridge?.listWorkerAdapters,
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedTab, setAdvancedTab] = useState<
    'security' | 'extensions' | 'discover' | 'workers'
  >(cliSecurity ? 'security' : cliExtensions ? 'extensions' : 'workers');
  const effectiveAdvancedTab:
    | 'security'
    | 'extensions'
    | 'discover'
    | 'workers' =
    advancedTab === 'security' && !cliSecurity
      ? cliExtensions
        ? 'extensions'
        : 'workers'
      : (advancedTab === 'extensions' || advancedTab === 'discover') &&
          !cliExtensions
        ? cliSecurity
          ? 'security'
          : 'workers'
        : advancedTab === 'workers' && !hasWorkersBridge
          ? cliSecurity
            ? 'security'
            : 'extensions'
          : advancedTab;
  const [mountedAdvancedTabs, setMountedAdvancedTabs] = useState<{
    readonly security: boolean;
    readonly extensions: boolean;
    readonly discover: boolean;
    readonly workers: boolean;
  }>({ security: false, extensions: false, discover: false, workers: false });

  const workerModel = effectiveRoles.worker.modelId;
  const folders = settings.files.folders;

  const standaloneConnections = useMemo(() => {
    const pluginIds = new Set(installedPluginIds);
    return settings.connections.filter(
      (c) =>
        c.managedBy !== 'plugin' && c.kind !== 'plugin' && !pluginIds.has(c.id),
    );
  }, [installedPluginIds, settings.connections]);

  useEffect(() => {
    if (!visible) {
      setMountedAdvancedTabs({
        security: false,
        extensions: false,
        discover: false,
        workers: false,
      });
      return;
    }
    if (advancedOpen) {
      setMountedAdvancedTabs((prev) =>
        prev[effectiveAdvancedTab]
          ? prev
          : { ...prev, [effectiveAdvancedTab]: true },
      );
    }
  }, [visible, advancedOpen, effectiveAdvancedTab]);

  const handleInstalledPluginIdsChange = useCallback(
    (
      ids: readonly string[],
      loaded: boolean,
      plugins?: readonly CliInstalledPlugin[],
    ) => {
      setInstalledPluginIds(ids);
      if (plugins) setInstalledPlugins(plugins);
      setInstalledPluginsLoaded(loaded);
    },
    [],
  );

  const handleAccountUpdated = useCallback(() => {
    if (!onAccountUpdated) return;
    const capturedEpoch = mountedEpochRef.current;
    pendingRoleOpsRef.current += 1;
    rolesCommitChainRef.current = rolesCommitChainRef.current
      .catch(() => undefined)
      .then(async () => {
        if (mountedEpochRef.current !== capturedEpoch) return;
        const refreshed = await onAccountUpdated();
        if (mountedEpochRef.current !== capturedEpoch) return;
        if (
          refreshed &&
          typeof refreshed === 'object' &&
          'models' in refreshed
        ) {
          accountRefreshFailedRef.current = false;
          latestRolesRef.current = refreshed.models.roles;
          setOptimisticRoles(refreshed.models.roles);
        } else {
          accountRefreshFailedRef.current = true;
        }
      })
      .finally(() => {
        if (mountedEpochRef.current !== capturedEpoch) return;
        pendingRoleOpsRef.current = Math.max(0, pendingRoleOpsRef.current - 1);
        if (pendingRoleOpsRef.current === 0) {
          setOptimisticRoles(null);
        }
      });
  }, [onAccountUpdated]);

  const enqueueRoleModelPatch = useCallback(
    (
      roleKey: keyof typeof MODEL_ROLES,
      patch: (prev: ModelSettings) => ModelSettings,
    ) => {
      if (!onChange) return;
      const capturedEpoch = mountedEpochRef.current;
      pendingRoleOpsRef.current += 1;
      rolesCommitChainRef.current = rolesCommitChainRef.current
        .catch(() => undefined)
        .then(async () => {
          if (mountedEpochRef.current !== capturedEpoch) return;
          if (accountRefreshFailedRef.current && onAccountUpdated) {
            const refreshed = await onAccountUpdated();
            if (mountedEpochRef.current !== capturedEpoch) return;
            if (
              refreshed &&
              typeof refreshed === 'object' &&
              'models' in refreshed
            ) {
              accountRefreshFailedRef.current = false;
              latestRolesRef.current = refreshed.models.roles;
            } else {
              onNotify?.('未能确认最新全局模型设置，请稍后重试角色修改');
              return;
            }
          }
          const prevRoles = latestRolesRef.current;
          const nextRoles = patch(prevRoles);
          const bunnyChanged =
            roleKey === 'bunny' &&
            (prevRoles.bunny.providerId !== nextRoles.bunny.providerId ||
              prevRoles.bunny.modelId !== nextRoles.bunny.modelId);
          latestRolesRef.current = nextRoles;
          setOptimisticRoles(nextRoles);
          const ok = await onChange({ kind: 'models', roles: nextRoles });
          if (mountedEpochRef.current !== capturedEpoch) return;
          if (ok === false) {
            latestRolesRef.current = prevRoles;
            setOptimisticRoles(prevRoles);
            return;
          }
          if (bunnyChanged) {
            setAccountModelsRefreshSeq((seq) => seq + 1);
          }
        })
        .finally(() => {
          if (mountedEpochRef.current !== capturedEpoch) return;
          pendingRoleOpsRef.current = Math.max(
            0,
            pendingRoleOpsRef.current - 1,
          );
          if (pendingRoleOpsRef.current === 0) {
            setOptimisticRoles(null);
          }
        });
    },
    [onChange, onAccountUpdated, onNotify],
  );

  const handleInstalledExtensionsMutated = useCallback(() => {
    setAdvancedExtensionsSeq((seq) => seq + 1);
    (onExtensionsUpdated ?? onAccountUpdated)?.();
  }, [onExtensionsUpdated, onAccountUpdated]);

  const handleDiscoverExtensionsMutated = useCallback(() => {
    setInstalledExtensionsSeq((seq) => seq + 1);
    setAdvancedExtensionsSeq((seq) => seq + 1);
    (onExtensionsUpdated ?? onAccountUpdated)?.();
  }, [onExtensionsUpdated, onAccountUpdated]);

  const handleOpenPluginDiscover = useCallback(() => {
    setAdvancedOpen(true);
    setAdvancedTab('discover');
    setMountedAdvancedTabs((prev) =>
      prev.discover ? prev : { ...prev, discover: true },
    );
  }, []);

  async function handleGrantFolder() {
    if (!onChooseAndGrantFolder || folderBusy) return;
    setFolderBusy(true);
    try {
      await onChooseAndGrantFolder();
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleChangeFolderAccess(
    grant: FolderGrant,
    nextAccess: FolderGrant['access'],
  ) {
    if (!onUpdateFolderAccess || folderBusy) return;
    setFolderBusy(true);
    try {
      const ok = await onUpdateFolderAccess(grant.folder, nextAccess);
      if (ok !== false) {
        setConfirmUpgradeFolderId(null);
        onAccountUpdated?.();
      }
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleRevokeFolder(folderId: string) {
    if (folderBusy) return;
    setFolderBusy(true);
    try {
      if (onRevokeFolder) {
        await onRevokeFolder(folderId);
      } else if (onChange) {
        await onChange({ kind: 'revoke-folder', folderId });
      }
      setConfirmUpgradeFolderId((prev) => (prev === folderId ? null : prev));
    } finally {
      setFolderBusy(false);
    }
  }

  function renderRoleModelSelect(k: keyof typeof MODEL_ROLES) {
    const currentRef =
      k === 'detail'
        ? effectiveRoles.detail.inheritWorker
          ? undefined
          : effectiveRoles.detail.model
        : effectiveRoles[k];
    const currentValue = currentRef ? encodeModelRef(currentRef) : 'inherit';
    const isInvalidRef = Boolean(
      currentRef && !knownModelKeys.has(currentValue),
    );
    return (
      <div key={k}>
        <label>
          {MODEL_ROLES[k]}
          <select
            value={currentValue}
            onChange={(e) => {
              const next = e.target.value;
              if (k === 'detail') {
                if (next === 'inherit') {
                  enqueueRoleModelPatch('detail', (prev) => ({
                    ...prev,
                    detail: { inheritWorker: true },
                  }));
                } else {
                  const decoded = decodeModelRef(next);
                  if (decoded) {
                    enqueueRoleModelPatch('detail', (prev) => ({
                      ...prev,
                      detail: { inheritWorker: false, model: decoded },
                    }));
                  }
                }
                return;
              }
              const decoded = decodeModelRef(next);
              if (!decoded) return;
              enqueueRoleModelPatch(k, (prev) => ({ ...prev, [k]: decoded }));
            }}
          >
            {k === 'detail' && (
              <option value="inherit">
                跟随 Worker{workerModel ? `（${workerModel}）` : ''}
              </option>
            )}
            {isInvalidRef && currentRef && (
              <option value={currentValue}>
                已失效：{currentRef.modelId}（{currentRef.providerId}）
              </option>
            )}
            {runnableProviders.length > 1
              ? runnableProviders.map((p) => (
                  <optgroup key={p.id} label={p.name}>
                    {p.models.map((modelId) => (
                      <option
                        key={encodeModelRef({ providerId: p.id, modelId })}
                        value={encodeModelRef({ providerId: p.id, modelId })}
                      >
                        {modelId}
                      </option>
                    ))}
                  </optgroup>
                ))
              : (() => {
                  const onlyProvider = runnableProviders[0];
                  return onlyProvider?.models.map((modelId) => (
                    <option
                      key={encodeModelRef({
                        providerId: onlyProvider.id,
                        modelId,
                      })}
                      value={encodeModelRef({
                        providerId: onlyProvider.id,
                        modelId,
                      })}
                    >
                      {modelId}
                    </option>
                  ));
                })()}
          </select>
        </label>
        {isInvalidRef && (
          <small
            style={{ display: 'block', color: 'var(--rose)', marginTop: 2 }}
          >
            当前模型不可用或来源已移除，请重新选择可用模型。
          </small>
        )}
      </div>
    );
  }

  return (
    <aside hidden={!visible} aria-label="设置">
      <header>
        <strong>设置</strong>
        <small>本地生效 · 无遥测</small>
        <button
          type="button"
          className="ml-auto"
          title="关闭设置"
          aria-label="关闭设置"
          onClick={close}
        >
          <X />
        </button>
      </header>

      <div className="pages settings">
        {/* 1. 登录与模型 */}
        <section>
          <h3>登录与模型</h3>
          {cliAccount ? (
            <div style={{ marginTop: 8 }}>
              <CliAccountPanel
                cliAccount={cliAccount}
                visible={visible}
                activeConversationId={activeConversationId}
                showAdvisor={false}
                modelsRefreshSeq={accountModelsRefreshSeq}
                onNotify={onNotify}
                onAccountUpdated={handleAccountUpdated}
              />
            </div>
          ) : (
            <p className="account-hint" style={{ marginTop: 6 }}>
              账号与模型来源服务暂不可用，请确认 Core 处于在线运行状态。
            </p>
          )}

          <div style={{ marginTop: cliAccount ? 12 : 6 }}>
            <small style={{ display: 'block', marginTop: 6 }}>
              角色分工模型
            </small>
            {runnableProviders.length === 0 && (
              <p className="account-hint" style={{ marginTop: 4 }}>
                当前尚无可用模型来源，请先在上方登录 MiniMax/Codex、填入 API
                密钥或添加自定义端点。
              </p>
            )}
            {PRIMARY_MODEL_ROLES.map((role) => renderRoleModelSelect(role))}
            <p className="account-hint" style={{ marginTop: 6 }}>
              规划模型（Planner）位于下方「高级」；独立顾问在当前版本隐藏。
            </p>
          </div>
        </section>

        {/* 2. 小程序与插件（唯一权威启停入口，不重复写 settings.connections） */}
        <section>
          <h3>小程序与插件</h3>
          {cliExtensions ? (
            <div style={{ marginTop: 8 }}>
              <CliExtensionsPanel
                cliExtensions={cliExtensions}
                visible={visible}
                mode="installed"
                refreshSeq={installedExtensionsSeq}
                activeConversationId={activeConversationId}
                onNotify={onNotify}
                onExtensionsUpdated={handleInstalledExtensionsMutated}
                onSkillsChanged={onSkillsChanged}
                onOpenMiniApp={onOpenMiniApp}
                onOpenPluginDiscover={handleOpenPluginDiscover}
                onInstalledPluginIdsChange={handleInstalledPluginIdsChange}
              />
            </div>
          ) : standaloneConnections.length === 0 ? (
            <p>尚未安装任何插件或小程序。</p>
          ) : null}

          {standaloneConnections.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <small style={{ display: 'block', marginBottom: 4 }}>
                独立连接
              </small>
              {standaloneConnections.map((c) => (
                <div key={c.id} className="setting-action justify-between">
                  <label htmlFor={`standalone-conn-${c.id}`}>{c.name}</label>
                  <Switch
                    id={`standalone-conn-${c.id}`}
                    checked={c.enabled}
                    aria-label={c.name}
                    onCheckedChange={(checked) =>
                      void onChange?.({
                        kind: 'connection',
                        id: c.id,
                        enabled: checked,
                      })
                    }
                  />
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 3. 文件夹访问（唯一权威授权管理入口，打开设置零额外探测请求） */}
        <section>
          <div className="setting-action" style={{ marginTop: 0 }}>
            <h3>文件夹访问</h3>
            {onChooseAndGrantFolder && (
              <button
                type="button"
                className="mini-btn primary-soft ml-auto"
                disabled={folderBusy}
                onClick={() => void handleGrantFolder()}
              >
                <FolderPlus size={13} /> 授权文件夹
              </button>
            )}
          </div>
          {folders.length === 0 ? (
            <p className="account-hint" style={{ marginTop: 6 }}>
              还没有已授权的文件夹，可点击右上角按钮或直接将目录拖入输入框授权。
            </p>
          ) : (
            <div className="provider-list" style={{ marginTop: 8 }}>
              {folders.map((grant) => {
                const shortTag = grant.folder.id
                  .replace(/^folder-/u, '')
                  .slice(0, 6);
                return (
                  <div className="provider-item" key={grant.folder.id}>
                    <div className="provider-item-head">
                      <strong className="truncate">
                        @{grant.folder.name} · {shortTag}
                      </strong>
                      <span className="provider-badge">
                        {grant.access === 'read-write' ? '读写' : '只读'}
                      </span>
                      <small className="ml-auto">
                        {grant.grantedAt.slice(0, 10)}
                      </small>
                    </div>
                    <div className="account-actions">
                      {onUpdateFolderAccess &&
                        (grant.access === 'read' ? (
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={folderBusy}
                            onClick={() =>
                              setConfirmUpgradeFolderId(grant.folder.id)
                            }
                          >
                            升级为读写
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={folderBusy}
                            onClick={() =>
                              void handleChangeFolderAccess(grant, 'read')
                            }
                          >
                            改为只读
                          </button>
                        ))}
                      <button
                        type="button"
                        className="mini-btn ml-auto"
                        disabled={folderBusy}
                        onClick={() => void handleRevokeFolder(grant.folder.id)}
                      >
                        撤销
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <p className="account-hint" style={{ marginTop: 6 }}>
            已生效的权限模式与系统级沙箱保护保持运行，如需微调规则请展开下方「高级」。
          </p>
        </section>

        {/* 4. 外观、托盘与数据 */}
        <section>
          <h3>外观、托盘与数据</h3>
          <div className="setting-action justify-between">
            <span>外观</span>
            <Select
              value={theme}
              onValueChange={(next) => {
                const nextTheme = next as SettingsData['preferences']['theme'];
                if (onUpdatePreferences) {
                  void onUpdatePreferences({ theme: nextTheme });
                } else {
                  void onChange?.({
                    kind: 'preferences',
                    preferences: {
                      theme: nextTheme,
                      keepInTray: settings.preferences.keepInTray,
                    },
                  });
                }
              }}
            >
              <SelectTrigger aria-label="外观" className="min-w-[128px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectGroup>
                  <SelectItem value="system">跟随系统</SelectItem>
                  <SelectItem value="light">暖白</SelectItem>
                  <SelectItem value="dark">夜梅</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          <div className="setting-action justify-between">
            <label htmlFor="settings-keep-in-tray">关窗后常驻托盘</label>
            <Switch
              id="settings-keep-in-tray"
              checked={settings.preferences.keepInTray}
              aria-label="关窗后常驻托盘"
              onCheckedChange={(checked) => {
                if (onUpdatePreferences) {
                  void onUpdatePreferences({ keepInTray: checked });
                } else {
                  void onChange?.({
                    kind: 'preferences',
                    preferences: {
                      theme: settings.preferences.theme,
                      keepInTray: checked,
                    },
                  });
                }
              }}
            />
          </div>
          <p className="account-hint" style={{ marginTop: 6 }}>
            无遥测。纯净历史仅保留你的原话与最终答复；项目约定与纯净历史独立生效，不受记忆开关影响（记忆画像与主题管理在当前版本默认关闭并隐藏）。
          </p>
        </section>

        {/* 默认折叠的高级区：规划模型、权限规则/沙箱、MCP 与技能、插件市场与本地导入 */}
        <section>
          <details
            className="settings-advanced"
            open={advancedOpen}
            onToggle={(e) => {
              const isOpen = e.currentTarget.open;
              setAdvancedOpen(isOpen);
              if (isOpen) {
                setMountedAdvancedTabs((prev) =>
                  prev[effectiveAdvancedTab]
                    ? prev
                    : { ...prev, [effectiveAdvancedTab]: true },
                );
              } else {
                setMountedAdvancedTabs({
                  security: false,
                  extensions: false,
                  discover: false,
                  workers: false,
                });
              }
            }}
          >
            <summary>
              <strong>高级</strong>
              <small className="ml-auto">
                规划模型、工作器并发、权限沙箱、MCP/技能与插件市场
              </small>
              <ChevronRight />
            </summary>

            {advancedOpen && (
              <div className="settings-advanced-body">
                <div className="account-card" style={{ marginBottom: 10 }}>
                  <small style={{ display: 'block', marginBottom: 4 }}>
                    进阶角色模型
                  </small>
                  {renderRoleModelSelect('planner')}
                </div>

                {(cliSecurity || cliExtensions || hasWorkersBridge) && (
                  <div
                    className="delivery-switch"
                    role="tablist"
                    aria-label="高级设置分组"
                  >
                    {cliSecurity && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveAdvancedTab === 'security'}
                        onClick={() => setAdvancedTab('security')}
                      >
                        {effectiveAdvancedTab === 'security' && (
                          <MotionSwitchPill
                            layoutId={`${advancedTabsPillId}-pill`}
                          />
                        )}
                        <span className="motion-switch-label">权限与沙箱</span>
                      </button>
                    )}
                    {hasWorkersBridge && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveAdvancedTab === 'workers'}
                        onClick={() => setAdvancedTab('workers')}
                      >
                        {effectiveAdvancedTab === 'workers' && (
                          <MotionSwitchPill
                            layoutId={`${advancedTabsPillId}-pill`}
                          />
                        )}
                        <span className="motion-switch-label">
                          工作器与并发
                        </span>
                      </button>
                    )}
                    {cliExtensions && (
                      <>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={effectiveAdvancedTab === 'extensions'}
                          onClick={() => setAdvancedTab('extensions')}
                        >
                          {effectiveAdvancedTab === 'extensions' && (
                            <MotionSwitchPill
                              layoutId={`${advancedTabsPillId}-pill`}
                            />
                          )}
                          <span className="motion-switch-label">
                            MCP 与技能
                          </span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={effectiveAdvancedTab === 'discover'}
                          onClick={() => setAdvancedTab('discover')}
                        >
                          {effectiveAdvancedTab === 'discover' && (
                            <MotionSwitchPill
                              layoutId={`${advancedTabsPillId}-pill`}
                            />
                          )}
                          <span className="motion-switch-label">插件市场</span>
                        </button>
                      </>
                    )}
                  </div>
                )}

                {cliSecurity && mountedAdvancedTabs.security && (
                  <div hidden={effectiveAdvancedTab !== 'security'}>
                    <CliSecurityPanel
                      cliSecurity={cliSecurity}
                      cliBridges={cliBridges}
                      visible={
                        visible &&
                        advancedOpen &&
                        effectiveAdvancedTab === 'security'
                      }
                      activeConversationId={activeConversationId}
                      authorizedFolders={folders}
                      showFolders={false}
                      onNotify={onNotify}
                      onSecurityUpdated={onAccountUpdated}
                    />
                  </div>
                )}

                {cliExtensions && mountedAdvancedTabs.extensions && (
                  <div hidden={effectiveAdvancedTab !== 'extensions'}>
                    <CliExtensionsPanel
                      cliExtensions={cliExtensions}
                      visible={
                        visible &&
                        advancedOpen &&
                        effectiveAdvancedTab === 'extensions'
                      }
                      mode="advanced"
                      initialTab="mcp"
                      refreshSeq={advancedExtensionsSeq}
                      activeConversationId={activeConversationId}
                      onNotify={onNotify}
                      onExtensionsUpdated={handleInstalledExtensionsMutated}
                      onSkillsChanged={onSkillsChanged}
                      onOpenMiniApp={onOpenMiniApp}
                    />
                  </div>
                )}

                {hasWorkersBridge &&
                  workersBridge &&
                  mountedAdvancedTabs.workers && (
                    <div hidden={effectiveAdvancedTab !== 'workers'}>
                      <WorkersConfigPanel
                        bridge={workersBridge}
                        providers={settings.models.providers}
                        visible={
                          visible &&
                          advancedOpen &&
                          effectiveAdvancedTab === 'workers'
                        }
                        liveOccupancy={liveOccupancy}
                        onNotify={onNotify}
                      />
                    </div>
                  )}

                {cliExtensions && mountedAdvancedTabs.discover && (
                  <div hidden={effectiveAdvancedTab !== 'discover'}>
                    <CliExtensionsPanel
                      cliExtensions={cliExtensions}
                      visible={
                        visible &&
                        advancedOpen &&
                        effectiveAdvancedTab === 'discover'
                      }
                      mode="discover"
                      refreshSeq={advancedExtensionsSeq}
                      activeConversationId={activeConversationId}
                      sharedInstalledPlugins={installedPlugins}
                      sharedInstalledPluginsReady={installedPluginsLoaded}
                      onNotify={onNotify}
                      onExtensionsUpdated={handleDiscoverExtensionsMutated}
                      onSkillsChanged={onSkillsChanged}
                      onOpenMiniApp={onOpenMiniApp}
                      onInstalledPluginIdsChange={
                        handleInstalledPluginIdsChange
                      }
                    />
                  </div>
                )}
              </div>
            )}
          </details>
        </section>
      </div>

      {(() => {
        const upgradeTarget = confirmUpgradeFolderId
          ? folders.find((f) => f.folder.id === confirmUpgradeFolderId)
          : undefined;
        return (
          <ConfirmAlertDialog
            open={Boolean(upgradeTarget)}
            onOpenChange={(open) => {
              if (!open) setConfirmUpgradeFolderId(null);
            }}
            title="确认升级为读写授权？"
            description={
              upgradeTarget
                ? `升级后，Bunny 与后台任务将可以在「@${upgradeTarget.folder.name} (#${upgradeTarget.folder.id.replace(/^folder-/u, '').slice(0, 6)})」中直接修改文件。`
                : ''
            }
            confirmLabel="确认升级读写"
            destructive={false}
            busy={folderBusy}
            onConfirm={() => {
              if (upgradeTarget) {
                return handleChangeFolderAccess(upgradeTarget, 'read-write');
              }
              return undefined;
            }}
          />
        );
      })()}
    </aside>
  );
}

export interface MiniAppSurfaceProps {
  readonly app: MiniApp;
  readonly back: () => void;
  readonly onRetryOpen?: (appId: string) => void;
  readonly onTellBunny?: (text: string) => void;
  readonly board: BoardData;
  readonly activeArtifact?: ActiveMiniAppArtifact;
}

/**
 * Honest MiniApp surface shell shown behind/alongside the native Electron WebContentsView
 * during starting, failure, stopped, or popped-out states. Never renders hardcoded demos.
 */
export const MiniAppSurface = memo(function MiniAppSurface({
  app,
  back,
  onRetryOpen,
  onTellBunny,
  board,
  activeArtifact,
}: MiniAppSurfaceProps) {
  const item = activeArtifact
    ? board.library.find((i) => i.id === activeArtifact.artifactId)
    : board.library.find((i) => i.appId === app.id && i.kind !== 'link');
  const headerTitle = activeArtifact?.title ?? item?.title ?? app.name;
  return (
    <aside className="paper" aria-label={app.name}>
      <header>
        <button type="button" className="mobile" onClick={back}>
          返回对话
        </button>
        <strong className="truncate">{headerTitle}</strong>
        {activeArtifact?.spaceName && (
          <span className="provider-badge">{activeArtifact.spaceName}</span>
        )}
        <small className="ml-auto">{MINIAPP_STATE_LABELS[app.state]}</small>
      </header>
      <div className="pages">
        <div className="account-card miniapp-surface-card">
          <div className="account-card-head">
            <strong>{app.name}</strong>
            <span className="provider-badge ml-auto">
              {MINIAPP_STATE_LABELS[app.state]}
            </span>
          </div>
          {activeArtifact && (
            <p className="account-hint">
              当前带入成果：{activeArtifact.title}
              {activeArtifact.spaceName
                ? `（${activeArtifact.spaceName}）`
                : ''}
            </p>
          )}
          {app.purpose && <p className="account-hint">{app.purpose}</p>}

          {app.state === 'starting' && (
            <p className="account-hint">正在启动小程序视图，请稍候…</p>
          )}

          {app.state === 'failed' && (
            <>
              <div className="account-banner" role="alert" data-tone="error">
                <span>{app.errorMessage || '小程序启动失败，请重试。'}</span>
              </div>
              {onRetryOpen && (
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    onClick={() => onRetryOpen(app.id)}
                  >
                    <RefreshCw size={12} /> 重试打开
                  </button>
                </div>
              )}
            </>
          )}

          {app.state === 'stopped' && (
            <>
              <p className="account-hint">小程序当前未运行。</p>
              {onRetryOpen && (
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    onClick={() => onRetryOpen(app.id)}
                  >
                    打开小程序
                  </button>
                </div>
              )}
            </>
          )}

          {app.state === 'stopping' && (
            <p className="account-hint">正在关闭小程序视图…</p>
          )}

          {app.state === 'running' && (
            <>
              <p className="account-hint">
                小程序视图已就绪；如已弹出至独立窗口，可随时在左侧与细节助手继续协作。
              </p>
              {onTellBunny && (
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() =>
                      onTellBunny(`关于小程序「${app.name}」的后续事项：`)
                    }
                  >
                    <MessageSquarePlus size={12} /> 交给 Bunny
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  );
});
