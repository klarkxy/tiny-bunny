import type { ReactNode } from 'react';
import { Badge, type BadgeProps } from '@/components/ui/badge';

export type StatusTone = 'neutral' | 'rose' | 'green' | 'amber' | 'danger';

const TONE_TO_VARIANT: Record<StatusTone, BadgeProps['variant']> = {
  neutral: 'secondary',
  rose: 'default',
  green: 'success',
  amber: 'warning',
  danger: 'destructive',
};

export interface StatusBadgeProps {
  readonly tone?: StatusTone;
  readonly className?: string;
  readonly children: ReactNode;
}

export function StatusBadge({
  tone = 'neutral',
  className,
  children,
}: StatusBadgeProps) {
  return (
    <Badge variant={TONE_TO_VARIANT[tone]} className={className}>
      {children}
    </Badge>
  );
}
