import { ArrowLeft, X } from 'lucide-react';
import type { ReactNode } from 'react';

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
    <header>
      {onBack && (
        <button
          type="button"
          title={backLabel}
          aria-label={backLabel}
          onClick={onBack}
        >
          <ArrowLeft />
        </button>
      )}
      {leading}
      <strong className="truncate">{title}</strong>
      {subtitle && <small className="shrink-0">{subtitle}</small>}
      <div className="ml-auto flex items-center gap-1">
        {trailing}
        <button
          type="button"
          title={closeLabel}
          aria-label={closeLabel}
          data-testid={closeTestId}
          onClick={onClose}
        >
          <X />
        </button>
      </div>
    </header>
  );
}
