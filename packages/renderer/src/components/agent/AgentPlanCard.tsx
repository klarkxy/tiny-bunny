import type { Task } from '@tiny-bunny/shared-contract';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock,
  Loader2,
  OctagonX,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';
import { TextShimmer } from './TextShimmer';

export type AgentPlanStepStatus =
  | 'queued'
  | 'pending'
  | 'running'
  | 'waiting'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'unknown';

export interface AgentPlanStep {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly status: AgentPlanStepStatus;
}

const PLAN_STATE_META: Record<
  AgentPlanStepStatus,
  { readonly label: string; readonly variant: BadgeProps['variant'] }
> = {
  queued: { label: '排队中', variant: 'secondary' },
  pending: { label: '待执行', variant: 'secondary' },
  running: { label: '进行中', variant: 'default' },
  waiting: { label: '等你决定', variant: 'warning' },
  cancelling: { label: '正在停止…', variant: 'warning' },
  completed: { label: '已完成', variant: 'success' },
  failed: { label: '未完成', variant: 'destructive' },
  stopped: { label: '已停止', variant: 'secondary' },
  unknown: { label: '状态未知', variant: 'secondary' },
};

function PlanStepIcon({ status }: { readonly status: AgentPlanStepStatus }) {
  switch (status) {
    case 'completed':
      return (
        <CheckCircle2
          className="size-3.5 shrink-0 text-success"
          aria-hidden="true"
        />
      );
    case 'running':
      return (
        <Loader2
          className="size-3.5 shrink-0 motion-safe:animate-spin text-primary"
          aria-hidden="true"
        />
      );
    case 'waiting':
      return (
        <AlertCircle
          className="size-3.5 shrink-0 text-warning"
          aria-hidden="true"
        />
      );
    case 'cancelling':
      return (
        <Loader2
          className="size-3.5 shrink-0 motion-safe:animate-spin text-warning"
          aria-hidden="true"
        />
      );
    case 'failed':
      return (
        <AlertCircle
          className="size-3.5 shrink-0 text-destructive"
          aria-hidden="true"
        />
      );
    case 'stopped':
      return (
        <OctagonX
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      );
    case 'queued':
      return (
        <Clock
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      );
    default:
      return (
        <Circle
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      );
  }
}

export interface AgentPlanCardProps {
  readonly task?: Task;
  readonly title?: string;
  readonly label?: string;
  readonly state?: AgentPlanStepStatus;
  readonly progress?: {
    readonly done: number;
    readonly total: number;
    readonly unit: string;
  };
  readonly steps?: readonly AgentPlanStep[];
  readonly spaceName?: string;
  readonly artifactsCount?: number;
  readonly onSelect?: () => void;
  readonly defaultStepsOpen?: boolean;
  readonly className?: string;
}

/**
 * Structured task / plan progress display inspired by `ai-elements/plan`.
 * Supports both live `Task` snapshots from `ShellState` and explicit step
 * arrays with step status indicators and animated progress counters.
 */
export function AgentPlanCard({
  task,
  title,
  label,
  state,
  progress,
  steps,
  spaceName,
  artifactsCount,
  onSelect,
  defaultStepsOpen = false,
  className,
}: AgentPlanCardProps) {
  const [stepsOpen, setStepsOpen] = useState(defaultStepsOpen);
  const selectButtonRef = useRef<HTMLButtonElement | null>(null);
  const stepsContainerRef = useRef<HTMLDivElement | null>(null);
  const hadStepsFocusedRef = useRef(false);

  const resolvedTitle = title ?? task?.title ?? '执行计划';
  const resolvedLabel = label ?? task?.label ?? '';
  const resolvedState: AgentPlanStepStatus =
    state ?? (task?.stateUnknown ? 'unknown' : (task?.state ?? 'running'));
  const resolvedSpaceName = spaceName ?? task?.spaceName;
  const resolvedArtifactsCount = artifactsCount ?? task?.artifacts.length ?? 0;

  const derivedSteps: readonly AgentPlanStep[] =
    steps ??
    task?.childSessions?.map((child) => ({
      id: child.sessionId,
      title: child.title,
      detail: child.agentName,
      status: child.state,
    })) ??
    [];

  const completedStepCount = derivedSteps.filter(
    (s) => s.status === 'completed',
  ).length;

  // For live `Task` snapshots, only display a determinate progress bar when
  // explicit `progress` is reported — never synthesize parent task completion
  // from child session counts (which can be nested or still spawning).
  const resolvedProgress = progress ?? task?.progress;

  useEffect(() => {
    const el = stepsContainerRef.current;
    if (!el || derivedSteps.length === 0) return;
    const handleFocusIn = () => {
      hadStepsFocusedRef.current = true;
    };
    const handleFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget as Node | null;
      if (!next || !el.contains(next)) {
        hadStepsFocusedRef.current = false;
      }
    };
    el.addEventListener('focusin', handleFocusIn);
    el.addEventListener('focusout', handleFocusOut);
    return () => {
      el.removeEventListener('focusin', handleFocusIn);
      el.removeEventListener('focusout', handleFocusOut);
    };
  }, [derivedSteps.length]);

  useEffect(() => {
    if (derivedSteps.length === 0 && hadStepsFocusedRef.current) {
      hadStepsFocusedRef.current = false;
      selectButtonRef.current?.focus();
    }
  }, [derivedSteps.length]);

  const stateMeta = PLAN_STATE_META[resolvedState];
  const isRunning = resolvedState === 'running';

  const headerContent = (
    <>
      <div className="flex w-full items-center gap-2">
        <i className="task-dot" data-state={resolvedState} aria-hidden="true" />
        <strong className="min-w-0 flex-1 truncate text-sm text-foreground">
          {resolvedTitle}
        </strong>
        {resolvedSpaceName && (
          <Badge variant="secondary" className="shrink-0">
            {resolvedSpaceName}
          </Badge>
        )}
        <Badge variant={stateMeta.variant} className="shrink-0">
          {resolvedProgress ? (
            <>
              <AnimatedNumber value={resolvedProgress.done} /> /{' '}
              <AnimatedNumber value={resolvedProgress.total} />{' '}
              {resolvedProgress.unit}
            </>
          ) : (
            stateMeta.label
          )}
        </Badge>
        {onSelect && (
          <ChevronRight
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        )}
      </div>

      {resolvedLabel && (
        <p className="mt-1 text-xs text-muted-foreground">
          {isRunning ? (
            <TextShimmer>{resolvedLabel}</TextShimmer>
          ) : (
            resolvedLabel
          )}
        </p>
      )}

      {resolvedProgress && (
        <progress
          aria-label={resolvedTitle}
          value={resolvedProgress.done}
          max={resolvedProgress.total}
        />
      )}

      {resolvedArtifactsCount > 0 && (
        <small className="mt-1.5">
          已产出 <AnimatedNumber value={resolvedArtifactsCount} /> 项成果
        </small>
      )}
    </>
  );

  // Always keep a stable outer container + inner detail button so keyboard
  // focus is never dropped when child sessions appear or disappear dynamically.
  // When selectable, move the card padding and hover highlight onto the inner
  // button so the full card edge remains clickable with hover feedback.
  return (
    <div
      data-slot="agent-plan-card"
      data-state={resolvedState}
      className={cn(
        'progress-card flex flex-col',
        onSelect ? 'overflow-hidden p-0' : 'gap-1.5',
        className,
      )}
    >
      {onSelect ? (
        <Button
          ref={selectButtonRef}
          variant="ghost"
          className="h-auto w-full flex-col items-stretch rounded-none border-0 bg-transparent px-4 py-3 text-left font-normal whitespace-normal text-foreground"
          onClick={onSelect}
        >
          {headerContent}
        </Button>
      ) : (
        <div>{headerContent}</div>
      )}

      {derivedSteps.length > 0 && (
        <div
          ref={stepsContainerRef}
          className={cn(onSelect && 'border-t border-border/60 px-4 pt-2 pb-3')}
        >
          <Collapsible open={stepsOpen} onOpenChange={setStepsOpen}>
            <CollapsibleTrigger
              type="button"
              className="mt-1 flex h-7 min-h-7 w-full cursor-pointer items-center justify-start gap-1.5 rounded-sm bg-secondary/60 px-2 py-1 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <ChevronRight
                className={cn(
                  'size-3.5 shrink-0 transition-transform duration-150',
                  stepsOpen && 'rotate-90',
                )}
                aria-hidden="true"
              />
              <span>
                执行步骤（
                <AnimatedNumber value={completedStepCount} /> /{' '}
                <AnimatedNumber value={derivedSteps.length} />）
              </span>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <ol className="mt-1.5 flex flex-col gap-1 border-t border-border/70 pt-2">
                {derivedSteps.map((step) => {
                  const stepMeta = PLAN_STATE_META[step.status];
                  return (
                    <li
                      key={step.id}
                      data-slot="agent-plan-step"
                      data-step-status={step.status}
                      className="flex items-center gap-2 rounded-sm px-1.5 py-1 text-xs text-foreground"
                    >
                      <PlanStepIcon status={step.status} />
                      <span className="min-w-0 flex-1 truncate">
                        {step.status === 'running' ? (
                          <TextShimmer>{step.title}</TextShimmer>
                        ) : (
                          step.title
                        )}
                        {step.detail && (
                          <span className="ml-1.5 text-xs text-faint">
                            {step.detail}
                          </span>
                        )}
                      </span>
                      <Badge variant={stepMeta.variant} className="shrink-0">
                        {stepMeta.label}
                      </Badge>
                    </li>
                  );
                })}
              </ol>
            </CollapsibleContent>
          </Collapsible>
        </div>
      )}
    </div>
  );
}
