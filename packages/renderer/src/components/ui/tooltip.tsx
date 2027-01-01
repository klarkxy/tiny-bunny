import { Tooltip as TooltipPrimitive } from 'radix-ui';
import {
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type ComponentRef,
  forwardRef,
} from 'react';
import { cn } from '@/lib/utils';
import {
  type PortalTarget,
  toCollisionBoundary,
  useResolvedPortalContainer,
} from './portal-container';

function canMountRadixTooltip(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof Node !== 'undefined' &&
    typeof window.getComputedStyle === 'function'
  );
}

export function TooltipProvider({
  delayDuration = 300,
  children,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Provider>) {
  if (!canMountRadixTooltip()) {
    return <>{children}</>;
  }
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    >
      {children}
    </TooltipPrimitive.Provider>
  );
}

export function Tooltip({
  children,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Root>) {
  if (!canMountRadixTooltip()) {
    return <>{children}</>;
  }
  return (
    <TooltipPrimitive.Root data-slot="tooltip" {...props}>
      {children}
    </TooltipPrimitive.Root>
  );
}

export const TooltipTrigger = forwardRef<
  ComponentRef<typeof TooltipPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>(function TooltipTrigger({ children, asChild, ...props }, ref) {
  if (!canMountRadixTooltip()) {
    if (asChild) {
      return <>{children}</>;
    }
    return (
      <button type="button" ref={ref} {...props}>
        {children}
      </button>
    );
  }
  return (
    <TooltipPrimitive.Trigger
      ref={ref}
      data-slot="tooltip-trigger"
      asChild={asChild}
      {...props}
    >
      {children}
    </TooltipPrimitive.Trigger>
  );
});

export const TooltipContent = forwardRef<
  ComponentRef<typeof TooltipPrimitive.Content>,
  ComponentPropsWithoutRef<typeof TooltipPrimitive.Content> & {
    readonly container?: PortalTarget;
  }
>(function TooltipContent(
  {
    className,
    sideOffset = 6,
    collisionPadding = 8,
    container,
    children,
    ...props
  },
  ref,
) {
  const resolvedContainer = useResolvedPortalContainer(container);
  if (!canMountRadixTooltip()) {
    return null;
  }
  return (
    <TooltipPrimitive.Portal container={resolvedContainer}>
      <TooltipPrimitive.Content
        ref={ref}
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        collisionBoundary={toCollisionBoundary(resolvedContainer)}
        className={cn(
          'pointer-events-auto z-50 w-fit max-w-[240px] rounded-[8px] border border-border bg-popover px-2.5 py-1 text-xs text-popover-foreground shadow-md animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
          className,
        )}
        {...props}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
});
