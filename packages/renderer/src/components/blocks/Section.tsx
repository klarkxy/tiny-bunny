import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface SectionProps {
  readonly title: string;
  readonly lead?: string;
  readonly action?: ReactNode;
  readonly className?: string;
  readonly 'data-section'?: string;
  readonly children: ReactNode;
}

export function Section({
  title,
  lead,
  action,
  className,
  'data-section': dataSection,
  children,
}: SectionProps) {
  return (
    <section
      data-section={dataSection}
      className={cn('tb-block-section flex flex-col gap-2', className)}
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <h4 className="m-0 text-[13px] font-semibold text-foreground">
            {title}
          </h4>
          {lead && (
            <p className="m-0 mt-0.5 text-xs text-muted-foreground">{lead}</p>
          )}
        </div>
        {action && <div className="ml-auto shrink-0">{action}</div>}
      </div>
      {children}
    </section>
  );
}

export interface SettingRowProps {
  readonly label: ReactNode;
  readonly htmlFor?: string;
  readonly description?: ReactNode;
  readonly leading?: ReactNode;
  readonly control: ReactNode;
  readonly className?: string;
}

export function SettingRow({
  label,
  htmlFor,
  description,
  leading,
  control,
  className,
}: SettingRowProps) {
  return (
    <div
      className={cn(
        'tb-setting-row flex items-center justify-between gap-3 py-2',
        className,
      )}
    >
      {leading && <div className="shrink-0">{leading}</div>}
      <div className="min-w-0 flex-1">
        {htmlFor ? (
          <label
            htmlFor={htmlFor}
            className="block font-medium text-foreground"
          >
            {label}
          </label>
        ) : (
          <div className="font-medium text-foreground">{label}</div>
        )}
        {description && (
          <div className="mt-0.5 text-xs text-muted-foreground">
            {description}
          </div>
        )}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}
