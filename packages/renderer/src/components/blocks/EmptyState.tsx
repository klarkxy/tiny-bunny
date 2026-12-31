import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface EmptyStateProps {
  readonly icon?: ReactNode;
  readonly title?: string;
  readonly description: string;
  readonly action?: ReactNode;
  readonly className?: string;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        'tb-empty-state flex flex-col gap-1.5 rounded-[11px] border border-border bg-card p-3',
        className,
      )}
    >
      <div className="flex items-center gap-2">
        {icon && <span className="shrink-0 text-muted-foreground">{icon}</span>}
        {title && (
          <strong className="text-[13px] text-foreground">{title}</strong>
        )}
      </div>
      <p className="account-hint m-0">{description}</p>
      {action && <div className="mt-1 flex items-center gap-2">{action}</div>}
    </div>
  );
}
