import type { Board as BoardData, MiniApp } from '@tiny-bunny/shared-contract';
import { ChevronRight, History, Search } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { FilterChipGroup, type FilterChipItem } from '@/AccessiblePrimitives';
import { SidePanelHeader } from '@/components/blocks';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { resolveArtifactFileBadge } from '@/features/chat/DispatchNoteCard';
import { cn } from '@/lib/utils';
import { escapeCssAttrValue, resolveArtifactOpenAction } from './history-types';

export type DrawerCategoryFilter = 'all' | 'doc' | 'file' | 'code';

const DRAWER_CATEGORY_OPTIONS: readonly {
  readonly id: DrawerCategoryFilter;
  readonly label: string;
}[] = [
  { id: 'all', label: '全部' },
  { id: 'doc', label: '文档' },
  { id: 'file', label: '文件' },
  { id: 'code', label: '代码改动' },
];

export function matchesDrawerCategory(
  item: BoardData['library'][number],
  category: DrawerCategoryFilter,
): boolean {
  if (category === 'all') return true;
  const title = item.title.trim();
  const normalizedExt = item.extension
    ?.trim()
    .replace(/^\.+/u, '')
    .toLowerCase();
  const codeExtRe =
    /^(diff|patch|ts|tsx|js|jsx|mjs|cjs|py|go|rs|css|scss|html|json|yml|yaml|sh|sql)$/u;
  const isCode =
    Boolean(normalizedExt && codeExtRe.test(normalizedExt)) ||
    /\.(diff|patch|ts|tsx|js|jsx|mjs|cjs|py|go|rs|css|scss|html|json|yml|yaml|sh|sql)$/iu.test(
      title,
    ) ||
    (item.kind !== 'document' && /代码改动|diff|patch/iu.test(title));
  if (category === 'code') return isCode;
  if (category === 'doc') {
    return (
      !isCode &&
      (item.kind === 'document' ||
        item.kind === 'table' ||
        /\.(md|markdown|txt|doc|docx|pdf)$/iu.test(title))
    );
  }
  return (
    item.kind === 'file' ||
    item.kind === 'image' ||
    item.kind === 'link' ||
    item.kind === 'table'
  );
}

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
  const [category, setCategory] = useState<DrawerCategoryFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [evidencesOpen, setEvidencesOpen] = useState(false);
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

  const categoryFilterItems: FilterChipItem[] = DRAWER_CATEGORY_OPTIONS.map(
    (opt) => ({
      id: opt.id,
      label: opt.label,
      pressed: category === opt.id,
      onClick: () => setCategory(opt.id),
    }),
  );

  const spaceFilterItems: FilterChipItem[] = [
    {
      id: '__all__',
      label: '全部空间',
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

  const normalizedTerm = searchQuery.trim().toLowerCase();
  const visibleLibrary = useMemo(() => {
    return board.library.filter((item) => {
      if (selectedSpaceId && item.spaceId !== selectedSpaceId) return false;
      if (!matchesDrawerCategory(item, category)) return false;
      if (!normalizedTerm) return true;
      const haystack =
        `${item.title} ${item.summary} ${item.spaceName ?? ''}`.toLowerCase();
      return haystack.includes(normalizedTerm);
    });
  }, [board.library, selectedSpaceId, category, normalizedTerm]);

  const deliverables = visibleLibrary.filter(
    (item) => item.role !== 'evidence',
  );
  const evidences = visibleLibrary.filter((item) => item.role === 'evidence');

  const renderCard = (item: BoardData['library'][number]) => {
    const openAction = resolveArtifactOpenAction(item, miniappsById);
    const unavailable = openAction.kind === 'unavailable';
    const isHighlighted = highlightedLibraryId === item.id;
    const highlightedAttr = isHighlighted ? 'true' : undefined;
    const fileBadge = resolveArtifactFileBadge(
      item.title,
      item.kind,
      item.extension,
    );
    const timestamp = item.createdAt.slice(0, 16).replace('T', ' ');

    return (
      <article
        key={item.id}
        tabIndex={-1}
        className="tb-drawer-item"
        data-testid="drawer-deliverable-card"
        data-library-id={item.id}
        data-library-highlighted={highlightedAttr}
        onBlur={(event) => {
          if (
            isHighlighted &&
            !event.currentTarget.contains(event.relatedTarget as Node | null)
          ) {
            onClearHighlightedLibraryId?.();
          }
        }}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="tb-file-ico" aria-hidden="true">
            {fileBadge}
          </div>
          <div className="flex flex-wrap justify-end gap-1">
            {item.spaceName && (
              <Badge variant="secondary">{item.spaceName}</Badge>
            )}
            {item.fileStatus === 'missing' && (
              <Badge variant="destructive">文件已失效</Badge>
            )}
            {item.fileStatus === 'unavailable' && (
              <Badge variant="warning">不可访问</Badge>
            )}
          </div>
        </div>

        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-foreground">
            {item.title}
          </div>
          <p className="m-0 mt-1 line-clamp-2 text-xs text-muted-foreground">
            {unavailable
              ? item.unavailableReason || '文件已移动、删除或超出已授权目录。'
              : item.summary || '暂无详细摘要。'}
          </p>
          <div className="mt-1 text-xs text-faint">{timestamp}</div>
        </div>

        <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
          {openAction.kind === 'miniapp' && (
            <Button
              variant="secondary"
              size="sm"
              aria-label={`用 ${openAction.app.name} 打开「${item.title}」`}
              onClick={() => {
                onClearHighlightedLibraryId?.();
                if (onOpenArtifact) {
                  void onOpenArtifact(item.id, 'miniapp');
                } else {
                  enter(openAction.app);
                }
              }}
            >
              打开
            </Button>
          )}
          {openAction.kind === 'link' && onOpenArtifact && (
            <Button
              variant="secondary"
              size="sm"
              aria-label={`打开链接「${item.title}」`}
              onClick={() => {
                onClearHighlightedLibraryId?.();
                void onOpenArtifact(item.id, 'link');
              }}
            >
              打开链接
            </Button>
          )}
          {openAction.kind === 'system' && onOpenArtifact && (
            <Button
              variant="secondary"
              size="sm"
              aria-label={`打开文件「${item.title}」`}
              onClick={() => {
                onClearHighlightedLibraryId?.();
                void onOpenArtifact(item.id, 'system');
              }}
            >
              打开文件
            </Button>
          )}
          {onTellBunny && (
            <Button
              variant="ghost"
              size="sm"
              aria-label={`将「${item.title}」交给 Bunny`}
              onClick={() => {
                if (isHighlighted) onClearHighlightedLibraryId?.();
                onTellBunny(`请帮我处理抽屉里的成果「${item.title}」：`);
              }}
            >
              交给 Bunny
            </Button>
          )}
        </div>
      </article>
    );
  };

  const hasActiveFilter =
    Boolean(selectedSpaceId) || category !== 'all' || normalizedTerm.length > 0;

  return (
    <aside
      ref={asideRef}
      tabIndex={-1}
      className="tb-side"
      aria-label="抽屉"
      data-testid="drawer-library-view"
    >
      <SidePanelHeader title="抽屉" onClose={onClose} closeLabel="关闭抽屉" />
      <div className="pages flex flex-col gap-3">
        <label className="tb-search">
          <Search className="size-4 shrink-0" aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索交付物"
            placeholder="找交付物"
            data-testid="drawer-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </label>

        <div className="flex flex-col gap-2">
          <FilterChipGroup
            label="按类型筛选"
            className="tb-chips"
            items={categoryFilterItems}
          />
          {spaceFilters.length > 0 && (
            <FilterChipGroup
              label="按空间筛选"
              className="tb-chips"
              items={spaceFilterItems}
            />
          )}
        </div>

        {visibleLibrary.length === 0 ? (
          <div className="tb-card">
            <p className="account-hint">
              {hasActiveFilter
                ? '没有匹配的成果，试试切换筛选条件或搜索关键词。'
                : '抽屉里还没有成果。任务产出的文档、表格或可编辑作品会收纳在这里。'}
            </p>
          </div>
        ) : (
          <>
            {deliverables.length > 0 && (
              <div
                className="tb-drawer-grid"
                data-testid="drawer-deliverables-grid"
              >
                {deliverables.map(renderCard)}
              </div>
            )}

            {evidences.length > 0 && (
              <Collapsible open={evidencesOpen} onOpenChange={setEvidencesOpen}>
                <CollapsibleTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="w-full justify-start px-1 text-faint"
                  >
                    <ChevronRight
                      className={cn(
                        'size-3.5 transition-transform',
                        evidencesOpen && 'rotate-90',
                      )}
                      aria-hidden="true"
                    />
                    <span>验证证据（{evidences.length}）</span>
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-2">
                  <div className="tb-drawer-grid">
                    {evidences.map(renderCard)}
                  </div>
                </CollapsibleContent>
              </Collapsible>
            )}
          </>
        )}

        <div className="board-cli-shortcuts">
          <Button
            variant="ghost"
            className="tb-list-row h-auto w-full justify-start"
            data-testid="drawer-open-history-btn"
            onClick={onOpenHistory}
          >
            <History
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1 text-left">
              <div className="text-sm font-medium text-foreground">
                找以前的对话
              </div>
              <div className="text-xs text-muted-foreground">
                在纯净历史里搜原话和最终答复
              </div>
            </div>
            <ChevronRight
              className="ml-auto size-4 shrink-0 text-faint"
              aria-hidden="true"
            />
          </Button>
        </div>
      </div>
    </aside>
  );
});
