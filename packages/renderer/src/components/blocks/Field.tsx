import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface FieldProps {
  readonly label: ReactNode;
  readonly htmlFor?: string;
  readonly hint?: ReactNode;
  readonly error?: ReactNode;
  readonly className?: string;
  readonly children: ReactNode;
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  className,
  children,
}: FieldProps) {
  return (
    <div className={cn('tb-field flex flex-col gap-1', className)}>
      {htmlFor ? (
        <label
          htmlFor={htmlFor}
          className="text-xs font-medium text-foreground"
        >
          {label}
        </label>
      ) : (
        <span className="text-xs font-medium text-foreground">{label}</span>
      )}
      {children}
      {hint && !error && (
        <small className="block text-[11px] text-muted-foreground">
          {hint}
        </small>
      )}
      {error && (
        <small role="alert" className="block text-[11px] text-destructive">
          {error}
        </small>
      )}
    </div>
  );
}
