import type { MouseEvent, ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface ListRowProps {
  readonly leading?: ReactNode;
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly badges?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly className?: string;
  readonly 'data-testid'?: string;
  readonly 'aria-label'?: string;
}

export function ListRow({
  leading,
  title,
  subtitle,
  badges,
  trailing,
  onClick,
  className,
  'data-testid': testId,
  'aria-label': ariaLabel,
}: ListRowProps) {
  return (
    <button
      type="button"
      className={cn('row', className)}
      data-testid={testId}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {leading}
      <div className="min-w-0 flex-1 text-left">
        <div className="flex items-center gap-2">
          <strong className="truncate">{title}</strong>
          {badges}
        </div>
        {subtitle && <p className="truncate">{subtitle}</p>}
      </div>
      {trailing}
    </button>
  );
}
