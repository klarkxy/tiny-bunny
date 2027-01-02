import type {
  HistoryEntry,
  HistoryEntryContext,
  HistorySearchPage,
  LibraryItem,
  MiniApp,
} from '@tiny-bunny/shared-contract';
import { EyeOff, FileText } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  formatHistoryExcerpt,
  type HistoryJumpHandler,
  historyMatchSnippet,
  historySearchTerms,
} from './history-types';

export type HistoryLocateUiState =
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
    };

export interface HistoryArtifactActionsProps {
  readonly entry: HistoryEntry;
  readonly libraryById: ReadonlyMap<string, LibraryItem>;
  readonly miniappsById: ReadonlyMap<string, MiniApp>;
  readonly enter: (app?: MiniApp) => void;
  readonly onOpenLibraryArtifact?: (libraryItemId: string) => void;
}

export function HistoryArtifactActions({
  entry,
  libraryById,
  miniappsById,
  enter,
  onOpenLibraryArtifact,
}: HistoryArtifactActionsProps) {
  if (entry.artifacts.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2">
      {entry.artifacts.map((art) => {
        const libItem = libraryById.get(art.id);
        const linkedApp = libItem?.appId
          ? miniappsById.get(libItem.appId)
          : undefined;
        if (linkedApp) {
          return (
            <Button
              key={art.id}
              variant="secondary"
              size="sm"
              onClick={() => enter(linkedApp)}
            >
              <FileText className="size-3.5" aria-hidden="true" />
              <span>
                打开「{art.title}」（{linkedApp.name}）
              </span>
            </Button>
          );
        }
        if (libItem) {
          const unavailableAppHint = libItem.appId
            ? `（小程序 ${libItem.appId} 不可用 · 定位抽屉）`
            : '';
          return (
            <Button
              key={art.id}
              variant="secondary"
              size="sm"
              title={
                libItem.appId
                  ? `关联小程序「${libItem.appId}」当前未启用或不可用，点击在成果抽屉中定位`
                  : libItem.summary || art.title
              }
              onClick={() => onOpenLibraryArtifact?.(libItem.id)}
            >
              <FileText className="size-3.5" aria-hidden="true" />
              <span>
                查看成果「{art.title}」{unavailableAppHint}
              </span>
            </Button>
          );
        }
        return (
          <Badge
            key={art.id}
            variant="secondary"
            title="该成果不在当前成果库或关联小程序不可用"
          >
            {art.title}（暂不可打开）
          </Badge>
        );
      })}
    </div>
  );
}

export interface ArchivedSegmentCardProps {
  readonly context: HistoryEntryContext;
  readonly appUnavailable: boolean;
  readonly headingRef: React.RefObject<HTMLHeadingElement | null>;
  readonly libraryById: ReadonlyMap<string, LibraryItem>;
  readonly miniappsById: ReadonlyMap<string, MiniApp>;
  readonly formatAuthor: (entry: HistoryEntry) => string;
  readonly formatQuoteText: (entry: HistoryEntry) => string;
  readonly resolveProjectLabel: (
    projectId: string | undefined,
  ) => string | undefined;
  readonly enter: (app?: MiniApp) => void;
  readonly onOpenLibraryArtifact?: (libraryItemId: string) => void;
  readonly onTellBunny?: (text: string) => void;
  readonly onClose: () => void;
  readonly onGoActiveSegment: () => void;
}

export function ArchivedSegmentCard({
  context,
  appUnavailable,
  headingRef,
  libraryById,
  miniappsById,
  formatAuthor,
  formatQuoteText,
  resolveProjectLabel,
  enter,
  onOpenLibraryArtifact,
  onTellBunny,
  onClose,
  onGoActiveSegment,
}: ArchivedSegmentCardProps) {
  const archivedExcerpt = formatHistoryExcerpt(context.entry.text);
  return (
    <div className="account-card my-2">
      <div className="flex items-center gap-2">
        <h3
          ref={headingRef}
          tabIndex={-1}
          className="m-0 text-sm font-semibold text-foreground"
        >
          只读归档分段
        </h3>
        <Badge variant="secondary">{context.location.segmentId}</Badge>
        {context.location.projectId && (
          <Badge variant="secondary">
            {resolveProjectLabel(context.location.projectId)}
          </Badge>
        )}
        <Button variant="ghost" size="sm" className="ml-auto" onClick={onClose}>
          返回列表
        </Button>
      </div>
      <p className="account-hint mt-1">
        {appUnavailable
          ? '该记录来自历史分段，且对应小程序当前未启用或不可用；以下为只读归档上下文。'
          : '这是当时的对话。你可以引用原文，继续讨论。'}
      </p>
      <div className="mt-1.5 flex flex-col gap-1.5">
        {context.before.map((prev) => (
          <p key={prev.id} className="account-hint">
            <b>{formatAuthor(prev)}</b>　{prev.text}
          </p>
        ))}
        <p className="history-archived-highlight m-0 text-sm">
          <b>{formatAuthor(context.entry)}</b>　{context.entry.text}
        </p>
        {context.after.map((next) => (
          <p key={next.id} className="account-hint">
            <b>{formatAuthor(next)}</b>　{next.text}
          </p>
        ))}
        <HistoryArtifactActions
          entry={context.entry}
          libraryById={libraryById}
          miniappsById={miniappsById}
          enter={enter}
          onOpenLibraryArtifact={onOpenLibraryArtifact}
        />
      </div>
      <div className="account-actions mt-1.5">
        {onTellBunny && (
          <Button
            variant="secondary"
            size="sm"
            aria-label={`引用到输入框：${archivedExcerpt}`}
            onClick={() => onTellBunny(formatQuoteText(context.entry))}
          >
            引用到输入框
          </Button>
        )}
        {!appUnavailable && (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`前往当前新分段：${archivedExcerpt}`}
            onClick={onGoActiveSegment}
          >
            前往当前新分段
          </Button>
        )}
      </div>
    </div>
  );
}

export interface HistoryEntryListProps {
  readonly query: string;
  readonly historyPage: HistorySearchPage;
  readonly historyProjectMode: 'current' | 'all';
  readonly historyLoadingMore: boolean;
  readonly historyQueryPending: boolean;
  readonly locateState: HistoryLocateUiState;
  readonly libraryById: ReadonlyMap<string, LibraryItem>;
  readonly miniappsById: ReadonlyMap<string, MiniApp>;
  readonly formatAuthor: (entry: HistoryEntry) => string;
  readonly formatQuoteText: (entry: HistoryEntry) => string;
  readonly resolveProjectLabel: (
    projectId: string | undefined,
  ) => string | undefined;
  readonly canHideEntry: boolean;
  readonly enter: (app?: MiniApp) => void;
  readonly onToggleContext: (entry: HistoryEntry) => void;
  readonly onRetryContext: (entryId: string) => void;
  readonly onRequestHide: (entry: HistoryEntry) => void;
  readonly onOpenLibraryArtifact?: (libraryItemId: string) => void;
  readonly onJumpToHistory?: HistoryJumpHandler;
  readonly onArchivedSegmentJump: (
    trigger: HTMLElement,
    context: HistoryEntryContext,
    appUnavailable: boolean,
  ) => void;
  readonly onTellBunny?: (text: string) => void;
  readonly onLoadMore?: () => void;
}

export function HistoryEntryList({
  query,
  historyPage,
  historyProjectMode,
  historyLoadingMore,
  historyQueryPending,
  locateState,
  libraryById,
  miniappsById,
  formatAuthor,
  formatQuoteText,
  resolveProjectLabel,
  canHideEntry,
  enter,
  onToggleContext,
  onRetryContext,
  onRequestHide,
  onOpenLibraryArtifact,
  onJumpToHistory,
  onArchivedSegmentJump,
  onTellBunny,
  onLoadMore,
}: HistoryEntryListProps) {
  const terms = historySearchTerms(query);
  return (
    <div className="flex flex-col gap-1">
      {historyPage.items.map((entry) => {
        const isExpanded =
          locateState.status !== 'idle' && locateState.entryId === entry.id;
        const contextPanelId = `history-context-${entry.id}`;
        const entryExcerpt = formatHistoryExcerpt(entry.text);
        const snippet = historyMatchSnippet(entry.text, terms);
        const entryProjectLabel =
          resolveProjectLabel(entry.projectId) ??
          (historyProjectMode === 'all' ? '默认工作区' : undefined);
        return (
          <div
            key={entry.id}
            data-history-entry-id={entry.id}
            className="border-b border-border py-1 last:border-b-0"
          >
            <div className="flex items-start gap-1">
              <Button
                variant="ghost"
                className="tb-list-row h-auto flex-1 justify-start text-left font-normal whitespace-normal"
                aria-expanded={isExpanded}
                aria-controls={isExpanded ? contextPanelId : undefined}
                onClick={() => onToggleContext(entry)}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <b className="text-sm text-foreground">
                      {formatAuthor(entry)}
                    </b>
                    <span className="text-xs text-faint">
                      {entry.at.slice(0, 16).replace('T', ' ')}
                    </span>
                    {entryProjectLabel && (
                      <Badge variant="secondary">{entryProjectLabel}</Badge>
                    )}
                    {entry.artifacts.length > 0 && (
                      <Badge variant="secondary">
                        产物 {entry.artifacts.length}
                      </Badge>
                    )}
                  </div>
                  <p className="m-0 mt-1 text-sm text-foreground wrap-anywhere">
                    {snippet ? (
                      <>
                        {snippet.before}
                        <mark className="bg-accent font-semibold text-foreground">
                          {snippet.hit}
                        </mark>
                        {snippet.after}
                      </>
                    ) : terms.length ? (
                      formatHistoryExcerpt(entry.text, 120)
                    ) : (
                      entry.text
                    )}
                  </p>
                </div>
              </Button>
              {canHideEntry && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-2 shrink-0 px-2 text-muted-foreground hover:bg-muted hover:text-foreground"
                  title="从纯净历史中隐藏"
                  aria-label={`从纯净历史中隐藏：${entryExcerpt}`}
                  data-testid={`history-hide-${entry.id}`}
                  onClick={() => onRequestHide(entry)}
                >
                  <EyeOff className="size-3.5" aria-hidden="true" />
                  <span className="sr-only">从纯净历史中隐藏</span>
                </Button>
              )}
            </div>

            {isExpanded && (
              <div id={contextPanelId} className="account-card my-1.5">
                {locateState.status === 'loading' ? (
                  <span className="text-xs text-muted-foreground">
                    正在加载前后文…
                  </span>
                ) : locateState.status === 'not-found' ? (
                  <p className="account-hint">
                    该历史记录已被隐藏或不再存在，已刷新列表。
                  </p>
                ) : locateState.status === 'error' ? (
                  <div className="account-actions">
                    <span className="account-hint">{locateState.message}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onRetryContext(entry.id)}
                    >
                      重试
                    </Button>
                  </div>
                ) : locateState.status === 'ok' ? (
                  <>
                    {locateState.context.before.map((prev) => (
                      <p key={prev.id} className="account-hint">
                        <b>{formatAuthor(prev)}</b>　{prev.text}
                      </p>
                    ))}
                    <p className="m-0 text-sm text-foreground">
                      <b className="mr-3">
                        {formatAuthor(locateState.context.entry)}
                      </b>
                      {locateState.context.entry.text}
                    </p>
                    {locateState.context.after.map((next) => (
                      <p key={next.id} className="account-hint">
                        <b>{formatAuthor(next)}</b>　{next.text}
                      </p>
                    ))}
                    <HistoryArtifactActions
                      entry={locateState.context.entry}
                      libraryById={libraryById}
                      miniappsById={miniappsById}
                      enter={enter}
                      onOpenLibraryArtifact={onOpenLibraryArtifact}
                    />
                    <div className="account-actions mt-1.5">
                      {onJumpToHistory && (
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-label={`定位原轮次：${entryExcerpt}`}
                          onClick={(e) => {
                            const outcome = onJumpToHistory(
                              locateState.context.location,
                              locateState.context,
                            );
                            if (outcome.mode === 'archived-segment') {
                              onArchivedSegmentJump(
                                e.currentTarget,
                                locateState.context,
                                Boolean(outcome.appUnavailable),
                              );
                            }
                          }}
                        >
                          定位原轮次
                        </Button>
                      )}
                      {onTellBunny && (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`引用到输入框：${entryExcerpt}`}
                          onClick={() =>
                            onTellBunny(
                              formatQuoteText(locateState.context.entry),
                            )
                          }
                        >
                          引用到输入框
                        </Button>
                      )}
                    </div>
                  </>
                ) : null}
              </div>
            )}
          </div>
        );
      })}
      {historyPage.hasMore && onLoadMore && (
        <div className="account-actions mt-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={historyLoadingMore || historyQueryPending}
            onClick={onLoadMore}
          >
            {historyLoadingMore || historyQueryPending
              ? '正在加载…'
              : `加载更多（共 ${historyPage.totalMatched} 条）`}
          </Button>
        </div>
      )}
    </div>
  );
}
