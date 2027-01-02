import { AlertDialog as AlertDialogPrimitive } from 'radix-ui';
import {
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type ComponentRef,
  forwardRef,
} from 'react';
import { cn } from '@/lib/utils';
import { buttonVariants } from './button';
import {
  usePortalContainer,
  useResolvedPortalContainer,
} from './portal-container';

export function AlertDialog(
  props: ComponentProps<typeof AlertDialogPrimitive.Root>,
) {
  return <AlertDialogPrimitive.Root data-slot="alert-dialog" {...props} />;
}

export const AlertDialogTrigger = forwardRef<
  ComponentRef<typeof AlertDialogPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Trigger>
>(function AlertDialogTrigger(props, ref) {
  return (
    <AlertDialogPrimitive.Trigger
      ref={ref}
      data-slot="alert-dialog-trigger"
      {...props}
    />
  );
});

export function AlertDialogPortal({
  container,
  ...props
}: ComponentProps<typeof AlertDialogPrimitive.Portal>) {
  const resolvedContainer = useResolvedPortalContainer(container);
  return (
    <AlertDialogPrimitive.Portal
      data-slot="alert-dialog-portal"
      container={resolvedContainer}
      {...props}
    />
  );
}

export const AlertDialogOverlay = forwardRef<
  ComponentRef<typeof AlertDialogPrimitive.Overlay>,
  ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Overlay> & {
    readonly scoped?: boolean;
  }
>(function AlertDialogOverlay({ className, scoped = false, ...props }, ref) {
  return (
    <AlertDialogPrimitive.Overlay
      ref={ref}
      data-slot="alert-dialog-overlay"
      data-portal-scoped={scoped ? 'true' : 'false'}
      className={cn(
        scoped ? 'absolute inset-0' : 'fixed inset-0',
        'pointer-events-auto z-50 bg-foreground/25 backdrop-blur-[1px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
        className,
      )}
      {...props}
    />
  );
});

export const AlertDialogContent = forwardRef<
  ComponentRef<typeof AlertDialogPrimitive.Content>,
  ComponentPropsWithoutRef<typeof AlertDialogPrimitive.Content> & {
    readonly container?: HTMLElement | null;
  }
>(function AlertDialogContent({ className, container, ...props }, ref) {
  const { isDeskMode } = usePortalContainer();
  const resolvedContainer = useResolvedPortalContainer(container);
  const scoped = Boolean(resolvedContainer);
  return (
    <AlertDialogPortal container={resolvedContainer}>
      <AlertDialogOverlay scoped={scoped} />
      <AlertDialogPrimitive.Content
        ref={ref}
        data-slot="alert-dialog-content"
        data-portal-scoped={scoped ? 'true' : 'false'}
        data-desk-rail={isDeskMode ? 'true' : undefined}
        className={cn(
          scoped
            ? 'absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2'
            : 'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2',
          'pointer-events-auto z-50 flex w-[min(380px,calc(100%-24px))] max-h-[calc(100%-24px)] flex-col gap-3 overflow-y-auto rounded-lg border border-border bg-card p-5 text-card-foreground shadow-lg outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
          className,
        )}
        {...props}
      />
    </AlertDialogPortal>
  );
});

export function AlertDialogHeader({
  className,
  ...props
}: ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn('flex flex-col gap-1.5 text-left', className)}
      {...props}
    />
  );
}

export function AlertDialogFooter({
  className,
  ...props
}: ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn('mt-1 flex flex-wrap justify-end gap-2', className)}
      {...props}
    />
  );
}

export function AlertDialogTitle({
  className,
  ...props
}: ComponentProps<typeof AlertDialogPrimitive.Title>) {
  return (
    <AlertDialogPrimitive.Title
      data-slot="alert-dialog-title"
      className={cn('text-lg font-semibold text-foreground', className)}
      {...props}
    />
  );
}

export function AlertDialogDescription({
  className,
  ...props
}: ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="alert-dialog-description"
      className={cn('text-sm leading-relaxed text-muted-foreground', className)}
      {...props}
    />
  );
}

export function AlertDialogAction({
  className,
  variant = 'primary',
  size = 'sm',
  ...props
}: ComponentProps<typeof AlertDialogPrimitive.Action> & {
  readonly variant?:
    | 'primary'
    | 'default'
    | 'destructive'
    | 'destructive-solid'
    | 'soft';
  readonly size?: 'default' | 'sm';
}) {
  return (
    <AlertDialogPrimitive.Action
      data-slot="alert-dialog-action"
      className={cn(
        buttonVariants({
          variant: variant === 'destructive' ? 'destructive-solid' : variant,
          size,
        }),
        className,
      )}
      {...props}
    />
  );
}

export function AlertDialogCancel({
  className,
  size = 'sm',
  ...props
}: ComponentProps<typeof AlertDialogPrimitive.Cancel> & {
  readonly size?: 'default' | 'sm';
}) {
  return (
    <AlertDialogPrimitive.Cancel
      data-slot="alert-dialog-cancel"
      className={cn(buttonVariants({ variant: 'outline', size }), className)}
      {...props}
    />
  );
}
