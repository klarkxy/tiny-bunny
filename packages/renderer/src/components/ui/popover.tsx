import { Popover as PopoverPrimitive } from 'radix-ui';
import {
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type ComponentRef,
  forwardRef,
} from 'react';
import { cn } from '@/lib/utils';
import {
  toCollisionBoundary,
  useResolvedPortalContainer,
} from './portal-container';

export function Popover(props: ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

export const PopoverTrigger = forwardRef<
  ComponentRef<typeof PopoverPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Trigger>
>(function PopoverTrigger(props, ref) {
  return (
    <PopoverPrimitive.Trigger
      ref={ref}
      data-slot="popover-trigger"
      {...props}
    />
  );
});

export const PopoverAnchor = forwardRef<
  ComponentRef<typeof PopoverPrimitive.Anchor>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Anchor>
>(function PopoverAnchor(props, ref) {
  return (
    <PopoverPrimitive.Anchor ref={ref} data-slot="popover-anchor" {...props} />
  );
});

export const PopoverClose = forwardRef<
  ComponentRef<typeof PopoverPrimitive.Close>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Close>
>(function PopoverClose(props, ref) {
  return (
    <PopoverPrimitive.Close ref={ref} data-slot="popover-close" {...props} />
  );
});

export const PopoverContent = forwardRef<
  ComponentRef<typeof PopoverPrimitive.Content>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> & {
    readonly container?: HTMLElement | null;
  }
>(function PopoverContent(
  {
    className,
    align = 'center',
    sideOffset = 6,
    collisionPadding = 8,
    container,
    ...props
  },
  ref,
) {
  const resolvedContainer = useResolvedPortalContainer(container);
  return (
    <PopoverPrimitive.Portal container={resolvedContainer}>
      <PopoverPrimitive.Content
        ref={ref}
        data-slot="popover-content"
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        collisionBoundary={toCollisionBoundary(resolvedContainer)}
        className={cn(
          'pointer-events-auto z-50 w-64 max-w-[calc(100vw-24px)] rounded-[14px] border border-border bg-popover p-3.5 text-popover-foreground shadow-[0_10px_34px_#3013221c] outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-1 data-[side=top]:slide-in-from-bottom-1',
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
});
