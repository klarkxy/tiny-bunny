import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Clock,
  Loader2,
  ShieldX,
  Wrench,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { ScrollableRegion } from '@/AccessiblePrimitives';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';
import { TextShimmer } from './TextShimmer';

export type AgentToolStatus =
  'pending' | 'running' | 'completed' | 'error' | 'denied';

const TOOL_STATUS_META: Record<
  AgentToolStatus,
  { readonly label: string; readonly variant: BadgeProps['variant'] }
> = {
  pending: { label: '等待中', variant: 'secondary' },
  running: { label: '运行中', variant: 'default' },
  completed: { label: '已完成', variant: 'success' },
  error: { label: '出错', variant: 'destructive' },
  denied: { label: '已拒绝', variant: 'warning' },
};

function ToolStatusIcon({ status }: { readonly status: AgentToolStatus }) {
  switch (status) {
    case 'running':
      return (
        <Loader2
          className="size-3.5 shrink-0 motion-safe:animate-spin text-primary"
          aria-hidden="true"
        />
      );
    case 'completed':
      return (
        <CheckCircle2
          className="size-3.5 shrink-0 text-success"
          aria-hidden="true"
        />
      );
    case 'error':
      return (
        <AlertTriangle
          className="size-3.5 shrink-0 text-destructive"
          aria-hidden="true"
        />
      );
    case 'denied':
      return (
        <ShieldX
          className="size-3.5 shrink-0 text-warning"
          aria-hidden="true"
        />
      );
    case 'pending':
      return (
        <Clock
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      );
  }
}

export interface AgentToolCardProps {
  readonly name: string;
  readonly status: AgentToolStatus;
  readonly statusLabel?: string;
  readonly summary?: string;
  readonly input?: string;
  readonly output?: string;
  readonly outputAriaLabel?: string;
  readonly outputAsReadonlyTextarea?: boolean;
  readonly meta?: ReactNode;
  readonly icon?: ReactNode;
  readonly actions?: ReactNode;
  readonly defaultOpen?: boolean;
  readonly wrapName?: boolean;
  readonly className?: string;
  readonly children?: ReactNode;
}

/**
 * Structured collapsible tool invocation / diff output card inspired by
 * `prompt-kit/tool` and `ai-elements/tool`.
 */
export function AgentToolCard({
  name,
  status,
  statusLabel,
  summary,
  input,
  output,
  outputAriaLabel,
  outputAsReadonlyTextarea = false,
  meta,
  icon,
  actions,
  defaultOpen = false,
  wrapName = false,
  className,
  children,
}: AgentToolCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const statusInfo = TOOL_STATUS_META[status];
  const hasDetails = Boolean(input || output || children || actions);
  const resolvedStatusText = statusLabel ?? statusInfo.label;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-slot="agent-tool-card"
      data-status={status}
      className={cn(
        'overflow-hidden rounded-[11px] border border-border bg-card text-card-foreground',
        className,
      )}
    >
      <CollapsibleTrigger
        type="button"
        disabled={!hasDetails}
        className="flex min-h-8 w-full items-center justify-start gap-2 rounded-none bg-transparent px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-secondary/70 hover:text-foreground disabled:cursor-default disabled:opacity-100"
      >
        {icon ?? (
          <Wrench
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        )}
        <span
          className={cn(
            'min-w-0 flex-1 font-medium',
            wrapName
              ? 'break-all whitespace-break-spaces leading-snug'
              : 'truncate',
          )}
          title={name}
        >
          {status === 'running' ? <TextShimmer>{name}</TextShimmer> : name}
        </span>
        {meta && (
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {meta}
          </span>
        )}
        <Badge variant={statusInfo.variant} className="shrink-0">
          <ToolStatusIcon status={status} />
          <span>{resolvedStatusText}</span>
        </Badge>
        {hasDetails && (
          <ChevronRight
            className={cn(
              'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
              open && 'rotate-90',
            )}
            aria-hidden="true"
          />
        )}
      </CollapsibleTrigger>

      {summary && !open && (
        <div className="truncate border-t border-border/60 bg-background/50 px-2.5 py-1 text-[11px] text-muted-foreground">
          {summary}
        </div>
      )}

      {hasDetails && (
        <CollapsibleContent className="flex flex-col gap-2 border-t border-border bg-background/60 p-2.5 text-xs">
          {summary && <p className="text-muted-foreground">{summary}</p>}
          {input && (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                输入参数
              </span>
              <ScrollableRegion
                as="pre"
                label={`${name} 输入参数`}
                className="max-h-36 overflow-auto rounded-[8px] border border-border bg-card px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-foreground"
              >
                {input}
              </ScrollableRegion>
            </div>
          )}
          {output && (
            <div className="flex flex-col gap-1">
              {!outputAsReadonlyTextarea && (
                <span className="text-[11px] font-medium text-muted-foreground">
                  执行输出
                </span>
              )}
              {outputAsReadonlyTextarea ? (
                <textarea
                  readOnly
                  className="diff-patch"
                  rows={Math.min(10, Math.max(2, output.split('\n').length))}
                  aria-label={outputAriaLabel ?? `${name} 输出`}
                  value={output}
                />
              ) : (
                <ScrollableRegion
                  as="pre"
                  label={outputAriaLabel ?? `${name} 执行输出`}
                  className="max-h-48 overflow-auto rounded-[8px] border border-border bg-card px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-foreground"
                >
                  {output}
                </ScrollableRegion>
              )}
            </div>
          )}
          {children}
          {actions && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {actions}
            </div>
          )}
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}
