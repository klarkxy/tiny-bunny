import type {
  HistoryEntry,
  HistoryEntryContext,
  HistorySearchPage,
  LibraryItem,
  MiniApp,
} from '@tiny-bunny/shared-contract';
import { EyeOff, FileText } from 'lucide-react';
import { formatHistoryExcerpt, type HistoryJumpHandler } from './history-types';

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
              onClick={() => onOpenLibraryArtifact?.(libItem.id)}
            >
              <FileText size={12} /> 查看成果「{art.title}」{unavailableAppHint}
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
    <div className="account-card" style={{ marginTop: 6, marginBottom: 8 }}>
      <div className="flex items-center gap-2">
        <h3 ref={headingRef} tabIndex={-1} style={{ margin: 0, fontSize: 13 }}>
          只读归档分段
        </h3>
        <span className="provider-badge">{context.location.segmentId}</span>
        {context.location.projectId && (
          <span className="provider-badge">
            {resolveProjectLabel(context.location.projectId)}
          </span>
        )}
        <button type="button" className="mini-btn ml-auto" onClick={onClose}>
          返回列表
        </button>
      </div>
      <p className="account-hint" style={{ marginTop: 4 }}>
        {appUnavailable
          ? '该记录来自历史分段，且对应小程序当前未启用或不可用；以下为只读归档上下文。'
          : '该记录属于已翻篇的历史分段，当前主会话已进入新分段；以下为原始轮次的只读归档上下文。'}
      </p>
      <div style={{ marginTop: 6 }}>
        {context.before.map((prev) => (
          <p key={prev.id} className="account-hint">
            <b>{formatAuthor(prev)}</b>　{prev.text}
          </p>
        ))}
        <p
          style={{
            padding: '4px 6px',
            borderRadius: 6,
            background: 'rgba(37, 99, 235, 0.08)',
          }}
        >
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
      <div className="account-actions" style={{ marginTop: 6 }}>
        {onTellBunny && (
          <button
            type="button"
            className="mini-btn primary-soft"
            aria-label={`引用到输入框：${archivedExcerpt}`}
            onClick={() => onTellBunny(formatQuoteText(context.entry))}
          >
            引用到输入框
          </button>
        )}
        {!appUnavailable && (
          <button
            type="button"
            className="mini-btn"
            aria-label={`前往当前新分段：${archivedExcerpt}`}
            onClick={onGoActiveSegment}
          >
            前往当前新分段
          </button>
        )}
      </div>
    </div>
  );
}

export interface HistoryEntryListProps {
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
  return (
    <div>
      {historyPage.items.map((entry) => {
        const isExpanded =
          locateState.status !== 'idle' && locateState.entryId === entry.id;
        const contextPanelId = `history-context-${entry.id}`;
        const entryExcerpt = formatHistoryExcerpt(entry.text);
        const entryProjectLabel =
          resolveProjectLabel(entry.projectId) ??
          (historyProjectMode === 'all' ? '默认工作区' : undefined);
        return (
          <div
            key={entry.id}
            data-history-entry-id={entry.id}
            style={{ padding: '4px 0' }}
          >
            <div className="flex items-start gap-1">
              <button
                type="button"
                className="row flex-1"
                style={{ textAlign: 'left' }}
                aria-expanded={isExpanded}
                aria-controls={isExpanded ? contextPanelId : undefined}
                onClick={() => onToggleContext(entry)}
              >
                <div className="min-w-0 flex-1">
                  <div
                    className="flex items-center gap-2"
                    style={{ flexWrap: 'wrap' }}
                  >
                    <b>{formatAuthor(entry)}</b>
                    <small>{entry.at.slice(0, 16).replace('T', ' ')}</small>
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
              {canHideEntry && (
                <button
                  type="button"
                  className="mini-btn shrink-0"
                  title="从纯净历史中隐藏"
                  aria-label={`从纯净历史中隐藏：${entryExcerpt}`}
                  data-testid={`history-hide-${entry.id}`}
                  onClick={() => onRequestHide(entry)}
                >
                  <EyeOff size={12} aria-hidden="true" />
                  <span>从纯净历史中隐藏</span>
                </button>
              )}
            </div>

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
                    该历史记录已被隐藏或不再存在，已刷新列表。
                  </p>
                ) : locateState.status === 'error' ? (
                  <div className="account-actions">
                    <span className="account-hint">{locateState.message}</span>
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => onRetryContext(entry.id)}
                    >
                      重试
                    </button>
                  </div>
                ) : locateState.status === 'ok' ? (
                  <>
                    {locateState.context.before.map((prev) => (
                      <p key={prev.id} className="account-hint">
                        <b>{formatAuthor(prev)}</b>　{prev.text}
                      </p>
                    ))}
                    <p>
                      <b>{formatAuthor(locateState.context.entry)}</b>　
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
                    <div className="account-actions" style={{ marginTop: 6 }}>
                      {onJumpToHistory && (
                        <button
                          type="button"
                          className="mini-btn primary-soft"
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
                        </button>
                      )}
                      {onTellBunny && (
                        <button
                          type="button"
                          className="mini-btn"
                          aria-label={`引用到输入框：${entryExcerpt}`}
                          onClick={() =>
                            onTellBunny(
                              formatQuoteText(locateState.context.entry),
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
      {historyPage.hasMore && onLoadMore && (
        <div className="account-actions" style={{ marginTop: 6 }}>
          <button
            type="button"
            className="mini-btn"
            disabled={historyLoadingMore || historyQueryPending}
            onClick={onLoadMore}
          >
            {historyLoadingMore || historyQueryPending
              ? '正在加载…'
              : `加载更多（共 ${historyPage.totalMatched} 条）`}
          </button>
        </div>
      )}
    </div>
  );
}
