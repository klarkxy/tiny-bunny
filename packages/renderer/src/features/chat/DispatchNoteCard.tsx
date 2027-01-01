import type { LibraryItem, MiniApp, Task } from '@tiny-bunny/shared-contract';
import { Check } from 'lucide-react';
import { memo, useState } from 'react';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { resolveArtifactOpenAction } from '@/features/drawer/history-types';
import { getTaskStateLabel } from '@/features/tasks/task-helpers';
import { cn } from '@/lib/utils';

export interface DispatchNoteCardProps {
  readonly task: Task;
  readonly libraryById?: ReadonlyMap<string, LibraryItem>;
  readonly miniappsById?: ReadonlyMap<string, MiniApp>;
  readonly onSelectTask?: (task: Task) => void;
  readonly onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  readonly onOpenDrawer?: () => void;
  readonly onEnterMiniApp?: (app: MiniApp) => void;
  readonly onTellBunny?: (text: string) => void;
  readonly className?: string;
}

type StepVisualState = 'done' | 'now' | 'pending' | 'failed';

function mapStepState(state: string): StepVisualState {
  if (state === 'completed') return 'done';
  if (state === 'running' || state === 'cancelling') return 'now';
  if (state === 'failed') return 'failed';
  return 'pending';
}

export function resolveArtifactFileBadge(
  title: string,
  kind?: LibraryItem['kind'] | Task['artifacts'][number]['kind'],
  extension?: string,
): string {
  if (kind === 'link') return 'LINK';
  const normalizedExt = extension?.trim().replace(/^\.+/u, '');
  if (normalizedExt && /^[a-zA-Z][a-zA-Z0-9]{0,4}$/u.test(normalizedExt)) {
    return normalizedExt.toUpperCase().slice(0, 4);
  }
  const trimmedTitle = title.trim();
  if (!/^https?:\/\//iu.test(trimmedTitle)) {
    const extMatch = /\.([a-zA-Z][a-zA-Z0-9]{0,4})$/u.exec(trimmedTitle);
    if (extMatch?.[1]) {
      return extMatch[1].toUpperCase().slice(0, 4);
    }
  }
  switch (kind) {
    case 'document':
      return 'DOC';
    case 'table':
      return 'TBL';
    case 'image':
      return 'IMG';
    case 'file':
      return 'FILE';
    default:
      return 'MD';
  }
}

export const DispatchNoteCard = memo(function DispatchNoteCard({
  task,
  libraryById,
  miniappsById,
  onSelectTask,
  onOpenArtifact,
  onOpenDrawer,
  onEnterMiniApp,
  onTellBunny,
  className,
}: DispatchNoteCardProps) {
  const [flippedToProgress, setFlippedToProgress] = useState(false);

  const deliverableRefs = task.artifacts.filter((a) => {
    const lib = libraryById?.get(a.id);
    const role = lib?.role ?? a.role ?? 'deliverable';
    return role !== 'evidence';
  });
  const primaryRef = deliverableRefs[0];
  const primaryLib = primaryRef ? libraryById?.get(primaryRef.id) : undefined;
  const primaryTitle = primaryLib?.title ?? primaryRef?.title ?? '';
  const primarySummary = primaryLib?.summary ?? '';
  const primaryKind = primaryLib?.kind ?? primaryRef?.kind;
  const primaryAppId = primaryLib?.appId ?? primaryRef?.appId;
  const primaryFileStatus =
    primaryLib?.fileStatus ?? primaryRef?.fileStatus ?? 'available';

  const isCompleted = task.state === 'completed';
  const showDeliveredView = isCompleted && !flippedToProgress;

  const openAction =
    primaryRef && miniappsById
      ? resolveArtifactOpenAction(
          {
            kind: primaryKind,
            appId: primaryAppId,
            fileStatus: primaryFileStatus,
          },
          miniappsById,
        )
      : primaryRef && primaryKind === 'link'
        ? ({ kind: 'link' } as const)
        : primaryRef && primaryFileStatus === 'available'
          ? ({ kind: 'system' } as const)
          : ({ kind: 'unavailable' } as const);

  const canDirectOpen =
    Boolean(primaryRef) &&
    ((openAction.kind === 'miniapp' &&
      Boolean(onOpenArtifact || onEnterMiniApp)) ||
      ((openAction.kind === 'link' || openAction.kind === 'system') &&
        Boolean(onOpenArtifact)));

  const handleOpenPrimary = () => {
    if (!primaryRef) return;
    if (openAction.kind === 'miniapp') {
      if (onOpenArtifact) {
        void onOpenArtifact(primaryRef.id, 'miniapp');
      } else {
        onEnterMiniApp?.(openAction.app);
      }
      return;
    }
    if (openAction.kind === 'link' || openAction.kind === 'system') {
      void onOpenArtifact?.(primaryRef.id, openAction.kind);
    }
  };

  if (showDeliveredView) {
    return (
      <article
        className={cn('tb-note delivered', className)}
        data-slot="dispatch-note-card"
        data-testid="dispatch-note-card"
        data-note-mode="delivered"
        data-state={task.state}
        aria-label={`已交付：${task.title}`}
      >
        <div className="tb-note-head">
          <Badge variant="success">已交付</Badge>
          {task.spaceName && (
            <Badge variant="secondary">{task.spaceName}</Badge>
          )}
          <span className="ml-auto text-faint">
            {task.updatedAt.slice(11, 16)}
          </span>
        </div>

        <h4 className="tb-note-title">{task.title}</h4>

        {primaryRef ? (
          <div
            className="tb-deliverable"
            data-testid="dispatch-note-deliverable"
          >
            <div className="tb-file-ico" aria-hidden="true">
              {resolveArtifactFileBadge(
                primaryTitle,
                primaryKind,
                primaryLib?.extension,
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-foreground">
                {primaryTitle}
              </div>
              <div className="truncate text-xs text-muted-foreground">
                {primarySummary || task.label || '已完成并收纳进抽屉'}
                {deliverableRefs.length > 1
                  ? ` · 另有 ${deliverableRefs.length - 1} 项`
                  : ''}
              </div>
            </div>
          </div>
        ) : (
          <p className="m-0 text-xs text-muted-foreground">
            {task.label || '任务已完成。'}
          </p>
        )}

        <div className="tb-note-foot">
          {canDirectOpen && (
            <Button
              variant="primary"
              size="sm"
              data-testid="dispatch-note-open"
              onClick={handleOpenPrimary}
            >
              打开
            </Button>
          )}
          {onOpenDrawer && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="dispatch-note-drawer"
              onClick={onOpenDrawer}
            >
              在抽屉里看
            </Button>
          )}
          {!onOpenDrawer && onSelectTask && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="dispatch-note-detail"
              onClick={() => onSelectTask(task)}
            >
              看详情
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto"
            data-testid="dispatch-note-flip"
            onClick={() => setFlippedToProgress(true)}
          >
            查看进度
          </Button>
        </div>
      </article>
    );
  }

  const steps =
    task.childSessions && task.childSessions.length > 0
      ? task.childSessions.map((child) => ({
          id: child.sessionId,
          label: child.title,
          state: mapStepState(child.state),
        }))
      : task.label
        ? [
            {
              id: `${task.id}-current`,
              label: task.label,
              state: mapStepState(task.state),
            },
          ]
        : [];

  return (
    <article
      className={cn('tb-note', className)}
      data-slot="dispatch-note-card"
      data-testid="dispatch-note-card"
      data-note-mode="progress"
      data-state={task.state}
      aria-label={`派活便签：${task.title}`}
    >
      <div className="tb-note-head">
        <span>交给 后台助手</span>
        {task.spaceName && <Badge variant="secondary">{task.spaceName}</Badge>}
        <span className="ml-auto text-muted-foreground">
          {task.progress ? (
            <>
              <AnimatedNumber value={task.progress.done} /> /{' '}
              <AnimatedNumber value={task.progress.total} />{' '}
              {task.progress.unit}
            </>
          ) : (
            getTaskStateLabel(task)
          )}
        </span>
      </div>

      <h4 className="tb-note-title">{task.title}</h4>

      {steps.length > 0 && (
        <ol className="tb-steps" data-testid="dispatch-note-steps">
          {steps.map((step) => (
            <li key={step.id} className="tb-step" data-step-state={step.state}>
              <span className="tb-step-tick" aria-hidden="true">
                {step.state === 'done' && <Check className="size-3" />}
              </span>
              <span className="min-w-0 flex-1 truncate">{step.label}</span>
            </li>
          ))}
        </ol>
      )}

      {task.progress && (
        <progress
          className="tb-meter"
          aria-label={task.title}
          value={task.progress.done}
          max={task.progress.total}
        />
      )}

      <div className="tb-note-foot">
        {onSelectTask && (
          <Button
            variant="secondary"
            size="sm"
            data-testid="dispatch-note-detail"
            onClick={() => onSelectTask(task)}
          >
            看详情
          </Button>
        )}
        {onTellBunny && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onTellBunny(`关于任务「${task.title}」，请调整：`)}
          >
            告诉 Bunny 调整
          </Button>
        )}
        {isCompleted && (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto"
            data-testid="dispatch-note-flip"
            onClick={() => setFlippedToProgress(false)}
          >
            查看交付物
          </Button>
        )}
      </div>
    </article>
  );
});
