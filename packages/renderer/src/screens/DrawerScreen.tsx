import type {
  Board as BoardData,
  HistorySearchOptions,
  HistorySearchPage,
  MiniApp,
} from '@tiny-bunny/shared-contract';
import { useState } from 'react';
import { DeliverablesView } from '@/features/drawer/DeliverablesView';
import { HistorySearchView } from '@/features/drawer/HistorySearchView';
import type {
  HistoryJumpHandler,
  HistoryLocateResult,
} from '@/features/drawer/history-types';
import type { DrawerView } from '@/stores';

export interface DrawerScreenProps {
  readonly view: DrawerView;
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
  readonly onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  readonly onTellBunny?: (text: string) => void;
  readonly onChangeView: (view: DrawerView) => void;
  readonly onClose: () => void;
}

export function DrawerScreen({
  view,
  board,
  history,
  historyPage,
  historyLoadingMore,
  historyQueryPending,
  historyError,
  activeProjectId,
  projectLabelsById,
  enter,
  onSearch,
  onQueryHistory,
  onLoadMoreHistory,
  onLocateHistory,
  onJumpToHistory,
  onDeleteHistoryEntry,
  onOpenArtifact,
  onTellBunny,
  onChangeView,
  onClose,
}: DrawerScreenProps) {
  const [highlightedLibraryId, setHighlightedLibraryId] = useState<
    string | null
  >(null);

  if (view === 'history') {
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
          onChangeView('library');
        }}
        onTellBunny={onTellBunny}
        onBack={() => onChangeView('library')}
        onClose={onClose}
      />
    );
  }

  return (
    <DeliverablesView
      board={board}
      highlightedLibraryId={highlightedLibraryId}
      onClearHighlightedLibraryId={() => setHighlightedLibraryId(null)}
      enter={enter}
      onOpenArtifact={onOpenArtifact}
      onTellBunny={onTellBunny}
      onOpenHistory={() => onChangeView('history')}
      onClose={onClose}
    />
  );
}
