import { ScrollArea as ScrollAreaPrimitive } from 'radix-ui';
import type { AriaRole, ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export interface ScrollAreaProps
  extends ComponentProps<typeof ScrollAreaPrimitive.Root> {
  readonly viewportTabIndex?: number;
  readonly viewportAriaLabel?: string;
  readonly viewportRole?: AriaRole;
}

export function ScrollArea({
  className,
  children,
  viewportTabIndex = 0,
  viewportAriaLabel,
  viewportRole,
  ...props
}: ScrollAreaProps) {
  return (
    <ScrollAreaPrimitive.Root
      data-slot="scroll-area"
      className={cn('relative flex flex-col overflow-hidden', className)}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        data-slot="scroll-area-viewport"
        tabIndex={viewportTabIndex}
        role={viewportRole}
        aria-label={viewportAriaLabel}
        className="size-full min-h-0 flex-1 rounded-[inherit] outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-1"
      >
        {children}
      </ScrollAreaPrimitive.Viewport>
      <ScrollBar />
      <ScrollAreaPrimitive.Corner />
    </ScrollAreaPrimitive.Root>
  );
}

export function ScrollBar({
  className,
  orientation = 'vertical',
  ...props
}: ComponentProps<typeof ScrollAreaPrimitive.ScrollAreaScrollbar>) {
  return (
    <ScrollAreaPrimitive.ScrollAreaScrollbar
      data-slot="scroll-area-scrollbar"
      orientation={orientation}
      className={cn(
        'flex touch-none select-none p-0.5 transition-colors',
        orientation === 'vertical' &&
          'h-full w-2 border-l border-l-transparent',
        orientation === 'horizontal' &&
          'h-2 flex-col border-t border-t-transparent',
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.ScrollAreaThumb
        data-slot="scroll-area-thumb"
        className="relative flex-1 rounded-full bg-control-border"
      />
    </ScrollAreaPrimitive.ScrollAreaScrollbar>
  );
}
