import type {
  Board as BoardData,
  HistoryEntry,
  HistoryEntryContext,
  HistorySearchOptions,
  HistorySearchPage,
  HistorySearchScope,
  LibraryItem,
  MiniApp,
} from '@tiny-bunny/shared-contract';
import { Search } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FilterChipGroup,
  type FilterChipItem,
  LiveStatusRegion,
  useViewFocusRestore,
} from '@/AccessiblePrimitives';
import { SidePanelHeader } from '@/components/blocks';
import { ConfirmAlertDialog } from '@/components/ConfirmAlertDialog';
import { SERVICE_NAME } from '@/lib/copy';
import { useOptionalAppStores } from '@/stores';
import {
  ArchivedSegmentCard,
  HistoryEntryList,
  type HistoryLocateUiState,
} from './HistoryEntryList';
import {
  formatHistoryExcerpt,
  type HistoryJumpHandler,
  type HistoryLocateResult,
} from './history-types';

const HISTORY_SEARCH_DEBOUNCE_MS = 150;

export interface HistorySearchViewProps {
  readonly board: BoardData;
  readonly history: readonly { readonly who: string; readonly text: string }[];
  readonly historyPage?: HistorySearchPage;
  readonly historyLoadingMore?: boolean;
  readonly historyQueryPending?: boolean;
  readonly historyError?: string | null;
  readonly activeProjectId?: string;
  readonly projectLabelsById?: ReadonlyMap<string, string>;
  readonly enter: (app?: MiniApp) => void;
  readonly onSearch?: (query: string) => void;
  readonly onQueryHistory?: (
    query: string,
    options?: HistorySearchOptions,
  ) => void;
  readonly onLoadMoreHistory?: () => void;
  readonly onLocateHistory?: (entryId: string) => Promise<HistoryLocateResult>;
  readonly onJumpToHistory?: HistoryJumpHandler;
  readonly onDeleteHistoryEntry?: (entryId: string) => Promise<boolean>;
  readonly onOpenLibraryArtifact?: (libraryItemId: string) => void;
  readonly onTellBunny?: (text: string) => void;
  readonly onBack: () => void;
  readonly onClose: () => void;
}

export const HistorySearchView = memo(function HistorySearchView({
  board,
  history,
  historyPage,
  historyLoadingMore = false,
  historyQueryPending = false,
  historyError = null,
  activeProjectId,
  projectLabelsById,
  enter,
  onSearch,
  onQueryHistory,
  onLoadMoreHistory,
  onLocateHistory,
  onJumpToHistory,
  onDeleteHistoryEntry,
  onOpenLibraryArtifact,
  onTellBunny,
  onBack,
  onClose,
}: HistorySearchViewProps) {
  const appStores = useOptionalAppStores();
  const [query, setQuery] = useState('');
  const [composition, setComposition] = useState<string | null>(null);
  const [historyRole, setHistoryRole] =
    useState<HistorySearchOptions['role']>();
  const [historyScope, setHistoryScope] = useState<HistorySearchScope>('all');
  const [historyArtifactsOnly, setHistoryArtifactsOnly] = useState(false);
  const [historyProjectMode, setHistoryProjectMode] = useState<
    'current' | 'all'
  >('current');
  const [locateState, setLocateState] = useState<HistoryLocateUiState>({
    status: 'idle',
  });
  const [archivedSegmentView, setArchivedSegmentView] = useState<{
    readonly context: HistoryEntryContext;
    readonly appUnavailable: boolean;
  } | null>(null);
  const [hideTargetEntry, setHideTargetEntry] = useState<HistoryEntry | null>(
    null,
  );
  const [hidingEntry, setHidingEntry] = useState(false);

  const asideRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const archivedHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const locateSeqRef = useRef(0);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const lastDispatchedQueryRef = useRef('');
  const lastDispatchedFilterDirtyRef = useRef(false);

  const onSearchRef = useRef(onSearch);
  onSearchRef.current = onSearch;
  const onQueryHistoryRef = useRef(onQueryHistory);
  onQueryHistoryRef.current = onQueryHistory;
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const latestFiltersRef = useRef({
    query,
    scope: historyScope,
    role: historyRole,
    artifactsOnly: historyArtifactsOnly,
    projectMode: historyProjectMode,
  });
  latestFiltersRef.current = {
    query,
    scope: historyScope,
    role: historyRole,
    artifactsOnly: historyArtifactsOnly,
    projectMode: historyProjectMode,
  };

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

  const {
    captureTrigger: captureArchivedTrigger,
    skipNextRestore: skipArchivedRestore,
  } = useViewFocusRestore({
    active: Boolean(archivedSegmentView),
    targetRef: archivedHeadingRef,
    fallbackRef: asideRef,
  });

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
      role: HistorySearchOptions['role'],
    ): HistorySearchOptions | undefined => {
      const effectiveProjectId =
        projectMode === 'current'
          ? (activeProjectIdRef.current ?? '__default__')
          : undefined;
      if (scope === 'all' && !role && !artifactsOnly && !effectiveProjectId) {
        return undefined;
      }
      return {
        ...(scope !== 'all' ? { scope } : {}),
        ...(role ? { role } : {}),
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
      projectMode: 'current' | 'all',
      role: HistorySearchOptions['role'] | null = latestFiltersRef.current.role,
    ) => {
      lastDispatchedQueryRef.current = nextQuery;
      lastDispatchedFilterDirtyRef.current =
        scope !== 'all' ||
        Boolean(role) ||
        artifactsOnly ||
        projectMode !== 'current';
      const opts = buildHistoryOptions(
        scope,
        artifactsOnly,
        projectMode,
        role ?? undefined,
      );
      if (onQueryHistoryRef.current) {
        onQueryHistoryRef.current(nextQuery, opts);
      } else {
        onSearchRef.current?.(nextQuery);
      }
    },
    [buildHistoryOptions],
  );

  useEffect(() => {
    const latest = latestFiltersRef.current;
    dispatchHistorySearch(
      latest.query,
      latest.scope,
      latest.artifactsOnly,
      latest.projectMode,
    );
    searchInputRef.current?.focus();
    const navStore = appStores?.navigation;
    if (navStore?.getState().pendingOpenHistory) {
      navStore.consumeOpenHistory();
    }
  }, [appStores, dispatchHistorySearch]);

  useEffect(() => {
    const navStore = appStores?.navigation;
    if (!navStore) return;
    return navStore.subscribe((next) => {
      if (!next.pendingOpenHistory) return;
      navStore.consumeOpenHistory();
      skipArchivedRestore();
      setArchivedSegmentView(null);
      searchInputRef.current?.focus();
      const latest = latestFiltersRef.current;
      dispatchHistorySearch(
        latest.query,
        latest.scope,
        latest.artifactsOnly,
        latest.projectMode,
      );
    });
  }, [appStores, dispatchHistorySearch, skipArchivedRestore]);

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

  const prevActiveProjectIdRef = useRef<string | undefined>(activeProjectId);
  useEffect(() => {
    if (prevActiveProjectIdRef.current === activeProjectId) return;
    prevActiveProjectIdRef.current = activeProjectId;
    locateSeqRef.current += 1;
    setLocateState({ status: 'idle' });
    skipArchivedRestore();
    setArchivedSegmentView(null);
    const latest = latestFiltersRef.current;
    if (latest.projectMode === 'current' && onQueryHistoryRef.current) {
      dispatchHistorySearch(
        latest.query,
        latest.scope,
        latest.artifactsOnly,
        'current',
      );
    }
  }, [activeProjectId, dispatchHistorySearch, skipArchivedRestore]);

  const resetActiveSelection = () => {
    locateSeqRef.current += 1;
    setLocateState({ status: 'idle' });
    skipArchivedRestore();
    setArchivedSegmentView(null);
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = undefined;
    }
  };

  const handleSearchChange = (value: string) => {
    setQuery(value);
    resetActiveSelection();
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

  const loadHistoryContext = async (entryId: string) => {
    const seq = ++locateSeqRef.current;
    setLocateState({ status: 'loading', entryId });
    if (!onLocateHistory) {
      setLocateState({
        status: 'error',
        entryId,
        message: `当前${SERVICE_NAME}不支持历史前后文定位。`,
      });
      return;
    }
    const result = await onLocateHistory(entryId);
    if (seq !== locateSeqRef.current) return;
    if (result.status === 'ok' && result.context.entry.id === entryId) {
      setLocateState({ status: 'ok', entryId, context: result.context });
    } else if (result.status === 'not-found') {
      setLocateState({ status: 'not-found', entryId });
      const latest = latestFiltersRef.current;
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

  const handleConfirmHideEntry = async () => {
    if (!onDeleteHistoryEntry || !hideTargetEntry || hidingEntry) return;
    const targetId = hideTargetEntry.id;
    setHidingEntry(true);
    try {
      const ok = await onDeleteHistoryEntry(targetId);
      if (ok) {
        if (locateState.status !== 'idle' && locateState.entryId === targetId) {
          locateSeqRef.current += 1;
          setLocateState({ status: 'idle' });
        } else if (locateState.status === 'ok') {
          setLocateState((prev) =>
            prev.status === 'ok'
              ? {
                  ...prev,
                  context: {
                    ...prev.context,
                    before: prev.context.before.filter(
                      (item) => item.id !== targetId,
                    ),
                    after: prev.context.after.filter(
                      (item) => item.id !== targetId,
                    ),
                  },
                }
              : prev,
          );
        }
        if (archivedSegmentView?.context.entry.id === targetId) {
          setArchivedSegmentView(null);
        } else if (archivedSegmentView) {
          setArchivedSegmentView((prev) =>
            prev
              ? {
                  ...prev,
                  context: {
                    ...prev.context,
                    before: prev.context.before.filter(
                      (item) => item.id !== targetId,
                    ),
                    after: prev.context.after.filter(
                      (item) => item.id !== targetId,
                    ),
                  },
                }
              : null,
          );
        }
        setHideTargetEntry(null);
        const latest = latestFiltersRef.current;
        dispatchHistorySearch(
          latest.query,
          latest.scope,
          latest.artifactsOnly,
          latest.projectMode,
        );
      }
    } finally {
      setHidingEntry(false);
    }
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
    return `参考历史记录（${formatHistoryAuthor(entry)} · 项目：${projectLabel}）：${entry.text}`;
  };

  const term = query.trim().toLowerCase();
  const historyResults = onSearch
    ? history
    : history.filter((item) => item.text.toLowerCase().includes(term));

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
    onClick: () => {
      setHistoryScope(scopeOption);
      resetActiveSelection();
      dispatchHistorySearch(
        query,
        scopeOption,
        historyArtifactsOnly,
        historyProjectMode,
      );
    },
  }));

  const historyRoleItems: FilterChipItem[] = (
    ['user', 'assistant'] as const
  ).map((role) => ({
    id: role,
    label: role === 'user' ? '我的原话' : '答复',
    pressed: historyRole === role,
    onClick: () => {
      const next = historyRole === role ? null : role;
      setHistoryRole(next ?? undefined);
      resetActiveSelection();
      dispatchHistorySearch(
        query,
        historyScope,
        historyArtifactsOnly,
        historyProjectMode,
        next,
      );
    },
  }));

  const historyArtifactFilterItems: FilterChipItem[] = [
    {
      id: 'artifacts-only',
      label: '含产物',
      pressed: historyArtifactsOnly,
      onClick: () => {
        const next = !historyArtifactsOnly;
        setHistoryArtifactsOnly(next);
        resetActiveSelection();
        dispatchHistorySearch(query, historyScope, next, historyProjectMode);
      },
    },
  ];

  const historyProjectScopeItems: FilterChipItem[] = [
    {
      id: 'current',
      label: activeProjectId ? '当前项目' : '当前工作区',
      pressed: historyProjectMode === 'current',
      onClick: () => {
        setHistoryProjectMode('current');
        resetActiveSelection();
        dispatchHistorySearch(
          query,
          historyScope,
          historyArtifactsOnly,
          'current',
        );
      },
    },
    {
      id: 'all',
      label: '跨项目',
      pressed: historyProjectMode === 'all',
      onClick: () => {
        setHistoryProjectMode('all');
        resetActiveSelection();
        dispatchHistorySearch(query, historyScope, historyArtifactsOnly, 'all');
      },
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
              historyRole ||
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

  return (
    <aside
      ref={asideRef}
      tabIndex={-1}
      className="tb-side"
      aria-label="找以前的对话"
      data-testid="drawer-history-view"
    >
      <SidePanelHeader
        title="找以前的对话"
        onBack={onBack}
        backLabel="返回抽屉"
        onClose={onClose}
        closeLabel="关闭抽屉"
      />
      <div className="pages flex flex-col gap-3">
        <label className="tb-search">
          <Search className="size-4 shrink-0" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            aria-label="搜索原话和最终答复"
            placeholder="搜索原话、汇报和最终答复"
            value={composition ?? query}
            onCompositionStart={(e) => setComposition(e.currentTarget.value)}
            onCompositionEnd={(e) => {
              setComposition(null);
              handleSearchChange(e.currentTarget.value);
            }}
            onChange={(e) => {
              if (composition !== null) setComposition(e.target.value);
              else handleSearchChange(e.target.value);
            }}
          />
        </label>

        {onQueryHistory && (
          <div className="history-filter-groups">
            <FilterChipGroup label="按来源筛选" items={historyScopeItems} />
            <FilterChipGroup label="按作者筛选" items={historyRoleItems} />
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
          className="account-hint mt-1"
          message={historyError}
        />
        <LiveStatusRegion
          politeness="polite"
          className="account-hint"
          message={historySearchStatusMessage}
          visuallyHidden={historySearchStatusHidden}
        />

        {archivedSegmentView && (
          <ArchivedSegmentCard
            context={archivedSegmentView.context}
            appUnavailable={archivedSegmentView.appUnavailable}
            headingRef={archivedHeadingRef}
            libraryById={libraryById}
            miniappsById={miniappsById}
            formatAuthor={formatHistoryAuthor}
            formatQuoteText={formatHistoryQuoteText}
            resolveProjectLabel={resolveProjectLabel}
            enter={enter}
            onOpenLibraryArtifact={onOpenLibraryArtifact}
            onTellBunny={onTellBunny}
            onClose={() => setArchivedSegmentView(null)}
            onGoActiveSegment={() => {
              skipArchivedRestore();
              const loc = archivedSegmentView.context.location;
              if (loc.source.kind === 'bunny') {
                enter(undefined);
              } else {
                const targetApp = miniappsById.get(loc.source.appId);
                if (targetApp) enter(targetApp);
              }
              setArchivedSegmentView(null);
            }}
          />
        )}

        {onQueryHistory && historyPage ? (
          !historyQueryPending && historyPage.items.length > 0 ? (
            <HistoryEntryList
              query={query}
              historyPage={historyPage}
              historyProjectMode={historyProjectMode}
              historyLoadingMore={historyLoadingMore}
              historyQueryPending={historyQueryPending}
              locateState={locateState}
              libraryById={libraryById}
              miniappsById={miniappsById}
              formatAuthor={formatHistoryAuthor}
              formatQuoteText={formatHistoryQuoteText}
              resolveProjectLabel={resolveProjectLabel}
              canHideEntry={Boolean(onDeleteHistoryEntry)}
              enter={enter}
              onToggleContext={(entry) =>
                void handleToggleHistoryContext(entry)
              }
              onRetryContext={(entryId) => void loadHistoryContext(entryId)}
              onRequestHide={setHideTargetEntry}
              onOpenLibraryArtifact={onOpenLibraryArtifact}
              onJumpToHistory={onJumpToHistory}
              onArchivedSegmentJump={(triggerBtn, context, appUnavailable) => {
                captureArchivedTrigger(triggerBtn);
                setArchivedSegmentView({ context, appUnavailable });
              }}
              onTellBunny={onTellBunny}
              onLoadMore={onLoadMoreHistory}
            />
          ) : null
        ) : historyResults.length ? (
          historyResults.map((item) => (
            <p key={`${item.who}:${item.text}`}>
              <b>{item.who}</b>　{item.text}
            </p>
          ))
        ) : null}

        <p className="account-hint mt-3 text-faint">
          纯净历史仅保留你的原话与最终答复；从纯净历史中隐藏某条记录不会删除本地运行时数据。
        </p>
      </div>

      <ConfirmAlertDialog
        open={Boolean(hideTargetEntry)}
        onOpenChange={(open) => {
          if (!open) setHideTargetEntry(null);
        }}
        title="从纯净历史中隐藏这条记录？"
        description={
          hideTargetEntry
            ? `隐藏「${formatHistoryExcerpt(hideTargetEntry.text, 36)}」后，它将不再出现在纯净历史搜索结果中。原始运行记录仍保留在本地运行时数据中。`
            : ''
        }
        confirmLabel="确认隐藏"
        destructive
        busy={hidingEntry}
        onConfirm={handleConfirmHideEntry}
      />
    </aside>
  );
});
