import { X } from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import {
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type ComponentRef,
  forwardRef,
} from 'react';
import { cn } from '@/lib/utils';
import {
  usePortalContainer,
  useResolvedPortalContainer,
} from './portal-container';

export function Dialog(props: ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

export const DialogTrigger = forwardRef<
  ComponentRef<typeof DialogPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Trigger>
>(function DialogTrigger(props, ref) {
  return (
    <DialogPrimitive.Trigger ref={ref} data-slot="dialog-trigger" {...props} />
  );
});

export const DialogClose = forwardRef<
  ComponentRef<typeof DialogPrimitive.Close>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Close>
>(function DialogClose(props, ref) {
  return (
    <DialogPrimitive.Close ref={ref} data-slot="dialog-close" {...props} />
  );
});

export function DialogPortal({
  container,
  ...props
}: ComponentProps<typeof DialogPrimitive.Portal>) {
  const resolvedContainer = useResolvedPortalContainer(container);
  return (
    <DialogPrimitive.Portal
      data-slot="dialog-portal"
      container={resolvedContainer}
      {...props}
    />
  );
}

export const DialogOverlay = forwardRef<
  ComponentRef<typeof DialogPrimitive.Overlay>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay> & {
    readonly scoped?: boolean;
  }
>(function DialogOverlay({ className, scoped = false, ...props }, ref) {
  return (
    <DialogPrimitive.Overlay
      ref={ref}
      data-slot="dialog-overlay"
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

export const DialogContent = forwardRef<
  ComponentRef<typeof DialogPrimitive.Content>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    readonly showCloseButton?: boolean;
    readonly container?: HTMLElement | null;
  }
>(function DialogContent(
  { className, children, showCloseButton = true, container, ...props },
  ref,
) {
  const { isDeskMode } = usePortalContainer();
  const resolvedContainer = useResolvedPortalContainer(container);
  const scoped = Boolean(resolvedContainer);
  return (
    <DialogPortal container={resolvedContainer}>
      <DialogOverlay scoped={scoped} />
      <DialogPrimitive.Content
        ref={ref}
        data-slot="dialog-content"
        data-portal-scoped={scoped ? 'true' : 'false'}
        data-desk-rail={isDeskMode ? 'true' : undefined}
        className={cn(
          scoped
            ? 'absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2'
            : 'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2',
          'pointer-events-auto z-50 flex w-[min(420px,calc(100%-24px))] max-h-[calc(100%-24px)] flex-col overflow-hidden rounded-[16px] border border-border bg-card text-card-foreground shadow-[0_16px_46px_#30132226] outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            aria-label="关闭窗口"
            className="absolute top-2.5 right-2.5 inline-flex size-7 min-h-7 items-center justify-center rounded-[8px] p-0 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-1"
          >
            <X className="size-4" />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});

export function DialogHeader({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-header"
      className={cn('flex flex-col gap-1 text-left', className)}
      {...props}
    />
  );
}

export function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn('flex flex-wrap justify-end gap-2', className)}
      {...props}
    />
  );
}

export function DialogTitle({
  className,
  ...props
}: ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('text-[15px] font-semibold text-foreground', className)}
      {...props}
    />
  );
}

export function DialogDescription({
  className,
  ...props
}: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn('text-xs text-muted-foreground', className)}
      {...props}
    />
  );
}
