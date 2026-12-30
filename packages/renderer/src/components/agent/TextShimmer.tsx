import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface TextShimmerProps {
  readonly children: ReactNode;
  readonly as?: 'span' | 'p' | 'div';
  readonly duration?: number;
  readonly className?: string;
}

/**
 * Lightweight CSS shimmer text inspired by `ai-elements/shimmer` &
 * `motion-primitives/text-shimmer`. Automatically degrades to crisp static text
 * when `prefers-reduced-motion: reduce` is active.
 */
export function TextShimmer({
  children,
  as = 'span',
  duration = 2.1,
  className,
}: TextShimmerProps) {
  const Comp = as;
  const style =
    duration !== 2.1 ? { animationDuration: `${duration}s` } : undefined;

  return (
    <Comp
      data-slot="text-shimmer"
      style={style}
      className={cn('tb-text-shimmer', className)}
    >
      {children}
    </Comp>
  );
}
