import type { Board as BoardData, MiniApp } from '@tiny-bunny/shared-contract';
import { ChevronRight, FileText, History, Sheet } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { FilterChipGroup, type FilterChipItem } from '@/AccessiblePrimitives';
import { SidePanelHeader } from '@/components/blocks';
import { escapeCssAttrValue, resolveArtifactOpenAction } from './history-types';

export interface DeliverablesViewProps {
  readonly board: BoardData;
  readonly highlightedLibraryId?: string | null;
  readonly onClearHighlightedLibraryId?: () => void;
  readonly enter: (app?: MiniApp) => void;
  readonly onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  readonly onTellBunny?: (text: string) => void;
  readonly onOpenHistory: () => void;
  readonly onClose: () => void;
}

export const DeliverablesView = memo(function DeliverablesView({
  board,
  highlightedLibraryId = null,
  onClearHighlightedLibraryId,
  enter,
  onOpenArtifact,
  onTellBunny,
  onOpenHistory,
  onClose,
}: DeliverablesViewProps) {
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const focusedLibraryIdRef = useRef<string | null>(null);

  const miniappsById = useMemo(() => {
    const map = new Map<string, MiniApp>();
    for (const app of board.miniapps) {
      if (!map.has(app.id)) map.set(app.id, app);
    }
    return map;
  }, [board.miniapps]);

  const spaceFilters = useMemo(() => {
    const nameById = new Map<string, string>();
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
      label:
        (nameCounts.get(name) ?? 0) > 1 ? `${name} (${id.slice(-6)})` : name,
    }));
  }, [board.library]);

  useEffect(() => {
    if (
      selectedSpaceId &&
      !spaceFilters.some((s) => s.id === selectedSpaceId)
    ) {
      setSelectedSpaceId(null);
    }
  }, [selectedSpaceId, spaceFilters]);

  const hasHighlightedArtifact = Boolean(
    highlightedLibraryId &&
      board.library.some((item) => item.id === highlightedLibraryId),
  );

  useEffect(() => {
    if (!highlightedLibraryId || !hasHighlightedArtifact) {
      focusedLibraryIdRef.current = null;
      return;
    }
    if (focusedLibraryIdRef.current === highlightedLibraryId) return;
    const focusHighlightedArtifact = () => {
      const container = asideRef.current;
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
  }, [highlightedLibraryId, hasHighlightedArtifact]);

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

  const visibleLibrary = selectedSpaceId
    ? board.library.filter((item) => item.spaceId === selectedSpaceId)
    : board.library;
  const deliverables = visibleLibrary.filter(
    (item) => item.role !== 'evidence',
  );
  const evidences = visibleLibrary.filter((item) => item.role === 'evidence');

  const renderItem = (item: BoardData['library'][number]) => {
    const openAction = resolveArtifactOpenAction(item, miniappsById);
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
          onClearHighlightedLibraryId?.();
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
            onClearHighlightedLibraryId?.();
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
              ? item.unavailableReason || '文件已移动、删除或超出已授权目录。'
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
                  onTellBunny(`请帮我处理抽屉里的成果「${item.title}」：`)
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

  return (
    <aside
      ref={asideRef}
      tabIndex={-1}
      aria-label="抽屉"
      data-testid="drawer-library-view"
    >
      <SidePanelHeader title="抽屉" onClose={onClose} closeLabel="关闭抽屉" />
      <div className="pages">
        {spaceFilters.length > 0 && (
          <FilterChipGroup label="按空间筛选" items={spaceFilterItems} />
        )}

        {visibleLibrary.length === 0 ? (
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
        )}

        <div className="board-cli-shortcuts">
          <button
            type="button"
            className="row w-full"
            data-testid="drawer-open-history-btn"
            onClick={onOpenHistory}
          >
            <History size={16} aria-hidden="true" />
            <div className="min-w-0 flex-1 text-left">
              <strong>找以前的对话</strong>
              <p>在纯净历史里搜原话和最终答复</p>
            </div>
            <ChevronRight className="ml-auto" />
          </button>
        </div>
      </div>
    </aside>
  );
});
