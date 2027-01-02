import type {
  BunnyBridge,
  HistoryEntry,
  HistorySearchOptions,
  HistorySearchPage,
  ShellState,
} from '@tiny-bunny/shared-contract';
import type { HistoryLocateResult } from '../features/drawer/history-types';
import { createLatestRequestGuard } from '../hooks/useLatestRequest';
import { formatUserFacingError, SERVICE_NAME } from '../lib/copy';
import { createExternalStore, type ExternalStore } from './create-store';
import type { ShellStore } from './shell-store';

export interface ProjectedHistoryItem {
  readonly who: string;
  readonly text: string;
}

export interface HistoryStoreState {
  readonly history: ProjectedHistoryItem[];
  readonly historyPage: HistorySearchPage;
  readonly loadingMore: boolean;
  readonly queryPending: boolean;
  readonly error: string | null;
}

interface CommittedHistoryQuery {
  readonly page: HistorySearchPage;
  readonly query: string;
  readonly options?: HistorySearchOptions;
}

function appNameFromState(state: ShellState, id: string): string {
  return state.board.miniapps.find((a) => a.id === id)?.name ?? 'Bunny';
}

export function projectHistory(
  entries: readonly HistoryEntry[],
  state: ShellState,
): ProjectedHistoryItem[] {
  return entries.map((item) => ({
    text: item.text,
    who:
      item.role === 'user'
        ? '你'
        : item.source.kind === 'bunny'
          ? 'Bunny'
          : appNameFromState(state, item.source.appId),
  }));
}

function createInitialHistoryState(): HistoryStoreState {
  return {
    history: [],
    historyPage: { items: [], hasMore: false, totalMatched: 0 },
    loadingMore: false,
    queryPending: false,
    error: null,
  };
}

export interface HistoryStore extends ExternalStore<HistoryStoreState> {
  refresh(
    bridge: BunnyBridge,
    shellStore: ShellStore,
    query?: string,
    options?: HistorySearchOptions,
  ): Promise<void>;
  refreshLatest(bridge: BunnyBridge, shellStore: ShellStore): Promise<void>;
  refreshWithCurrentOptions(
    bridge: BunnyBridge,
    shellStore: ShellStore,
    query: string,
  ): Promise<void>;
  bootstrapFromSnapshot(
    bridge: BunnyBridge,
    shellStore: ShellStore,
    snapshotState: ShellState,
  ): Promise<void>;
  loadMore(bridge: BunnyBridge, shellStore: ShellStore): Promise<void>;
  locate(bridge: BunnyBridge, entryId: string): Promise<HistoryLocateResult>;
  hideEntry(
    bridge: BunnyBridge,
    shellStore: ShellStore,
    entryId: string,
  ): Promise<{ readonly deleted: number }>;
  dispose(): void;
}

export function createHistoryStore(): HistoryStore {
  const store = createExternalStore<HistoryStoreState>(
    createInitialHistoryState,
  );
  const requestGuard = createLatestRequestGuard();
  let bootstrapped = false;
  let committed: CommittedHistoryQuery | null = null;
  let latestRequest: {
    query: string;
    options?: HistorySearchOptions;
  } = { query: '' };

  const refresh = async (
    bridge: BunnyBridge,
    shellStore: ShellStore,
    query = '',
    options?: HistorySearchOptions,
  ): Promise<void> => {
    const token = requestGuard.next();
    latestRequest = {
      query,
      ...(options ? { options } : {}),
    };
    store.setState((prev) => ({
      ...prev,
      loadingMore: false,
      queryPending: true,
      error: null,
    }));
    try {
      if (bridge.queryHistory) {
        const page = await bridge.queryHistory(query, {
          limit: 30,
          ...options,
        });
        if (!token.isCurrent()) return;
        committed = {
          page,
          query,
          ...(options ? { options } : {}),
        };
        store.setState({
          historyPage: page,
          history: projectHistory(page.items, shellStore.getState().shell),
          loadingMore: false,
          queryPending: false,
          error: null,
        });
      } else {
        const items = await bridge.searchHistory(query);
        if (!token.isCurrent()) return;
        const page: HistorySearchPage = {
          items,
          hasMore: false,
          totalMatched: items.length,
        };
        committed = { page, query };
        store.setState({
          historyPage: page,
          history: projectHistory(items, shellStore.getState().shell),
          loadingMore: false,
          queryPending: false,
          error: null,
        });
      }
    } catch (err) {
      if (!token.isCurrent()) return;
      committed = null;
      store.setState({
        historyPage: { items: [], hasMore: false, totalMatched: 0 },
        history: [],
        loadingMore: false,
        queryPending: false,
        error: err instanceof Error ? err.message : '加载历史失败，请稍后重试',
      });
    }
  };

  return {
    ...store,
    refresh,

    refreshLatest(bridge, shellStore) {
      return refresh(
        bridge,
        shellStore,
        latestRequest.query,
        latestRequest.options,
      );
    },

    refreshWithCurrentOptions(bridge, shellStore, query) {
      return refresh(bridge, shellStore, query, latestRequest.options);
    },

    bootstrapFromSnapshot(bridge, shellStore, snapshotState) {
      if (!bootstrapped) {
        bootstrapped = true;
        const initialProjectId =
          snapshotState.bunny.projectId?.trim() ?? '__default__';
        return refresh(bridge, shellStore, '', { projectId: initialProjectId });
      }
      return refresh(
        bridge,
        shellStore,
        latestRequest.query,
        latestRequest.options,
      );
    },

    async loadMore(bridge, shellStore) {
      if (!bridge.queryHistory) return;
      const currentState = store.getState();
      if (currentState.queryPending || currentState.loadingMore) return;
      const snap = committed;
      const cursor = snap?.page.nextCursor;
      if (!snap || !cursor) return;
      const token = requestGuard.next();
      store.setState((prev) => ({
        ...prev,
        loadingMore: true,
        error: null,
      }));
      try {
        const nextPage = await bridge.queryHistory(snap.query, {
          limit: 30,
          ...snap.options,
          cursor,
        });
        if (!token.isCurrent()) return;
        const prevItems = snap.page.items;
        const seen = new Set(prevItems.map((item) => item.id));
        const merged = [...prevItems];
        for (const item of nextPage.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        const combinedPage: HistorySearchPage = {
          items: merged,
          ...(nextPage.nextCursor ? { nextCursor: nextPage.nextCursor } : {}),
          hasMore: nextPage.hasMore,
          totalMatched: nextPage.totalMatched,
        };
        committed = {
          page: combinedPage,
          query: snap.query,
          ...(snap.options ? { options: snap.options } : {}),
        };
        store.setState((prev) => ({
          ...prev,
          historyPage: combinedPage,
          history: projectHistory(merged, shellStore.getState().shell),
          loadingMore: false,
          error: null,
        }));
      } catch (err) {
        if (!token.isCurrent()) return;
        store.setState((prev) => ({
          ...prev,
          loadingMore: false,
          error: formatUserFacingError(err, '加载更多历史失败，请稍后重试'),
        }));
      }
    },

    async locate(bridge, entryId) {
      if (!bridge.locateHistoryEntry) {
        return {
          status: 'error',
          message: `当前${SERVICE_NAME}不支持历史前后文定位`,
        };
      }
      try {
        const ctx = await bridge.locateHistoryEntry(entryId, 2);
        if (!ctx || ctx.entry.id !== entryId) {
          return { status: 'not-found' };
        }
        return { status: 'ok', context: ctx };
      } catch (err) {
        return {
          status: 'error',
          message: formatUserFacingError(err, '加载历史前后文失败，请重试'),
        };
      }
    },

    async hideEntry(bridge, shellStore, entryId) {
      if (!bridge.deleteHistoryEntry) {
        throw new Error(`当前${SERVICE_NAME}不支持从纯净历史中隐藏条目`);
      }
      const res = await bridge.deleteHistoryEntry(entryId);
      await refresh(
        bridge,
        shellStore,
        latestRequest.query,
        latestRequest.options,
      );
      return res;
    },

    dispose() {
      requestGuard.invalidate();
    },
  };
}
