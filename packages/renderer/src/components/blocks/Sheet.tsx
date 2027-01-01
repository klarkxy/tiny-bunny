import { ArrowLeft, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';

export interface SidePanelHeaderProps {
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onBack?: () => void;
  readonly backLabel?: string;
  readonly onClose: () => void;
  readonly closeLabel?: string;
  readonly closeTestId?: string;
}

export function SidePanelHeader({
  title,
  subtitle,
  leading,
  trailing,
  onBack,
  backLabel = '返回',
  onClose,
  closeLabel = '关闭侧栏',
  closeTestId = 'side-panel-close',
}: SidePanelHeaderProps) {
  return (
    <header className="tb-side-head">
      {onBack && (
        <Button
          variant="ghost"
          size="icon"
          title={backLabel}
          aria-label={backLabel}
          onClick={onBack}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
        </Button>
      )}
      {leading}
      <h3 className="m-0 truncate text-lg font-semibold text-foreground">
        {title}
      </h3>
      {subtitle && (
        <span className="shrink-0 text-xs text-muted-foreground">
          {subtitle}
        </span>
      )}
      <div className="ml-auto flex items-center gap-1">
        {trailing}
        <Button
          variant="ghost"
          size="icon"
          title={closeLabel}
          aria-label={closeLabel}
          data-testid={closeTestId}
          onClick={onClose}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </header>
  );
}
