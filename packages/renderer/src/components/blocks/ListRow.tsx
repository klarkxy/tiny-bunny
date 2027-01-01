import type { MouseEvent, ReactNode } from 'react';
import { Button } from '@/components/ui/button';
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
    <Button
      variant="ghost"
      className={cn(
        'tb-list-row h-auto min-h-11 w-full justify-start rounded-md px-3 py-2.5 font-normal',
        className,
      )}
      data-testid={testId}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {leading}
      <div className="min-w-0 flex-1 text-left">
        <div className="flex items-center gap-2">
          <strong className="truncate text-sm font-medium text-foreground">
            {title}
          </strong>
          {badges}
        </div>
        {subtitle && (
          <p className="m-0 truncate text-xs text-muted-foreground">
            {subtitle}
          </p>
        )}
      </div>
      {trailing}
    </Button>
  );
}
