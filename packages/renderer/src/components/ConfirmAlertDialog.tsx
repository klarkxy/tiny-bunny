import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';

export interface ConfirmAlertDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: ReactNode;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly destructive?: boolean;
  readonly busy?: boolean;
  readonly onConfirm: () => Promise<void> | void;
  readonly container?: HTMLElement | null;
}

/**
 * Shared accessible confirmation dialog replacing hand-rolled inline delete /
 * uninstall / folder-upgrade confirmation swaps across Settings and CLI panels.
 * Uses Radix `AlertDialog` (focus trap, Esc dismiss, ARIA alertdialog) portaled
 * into the WebContentsView-safe `PortalContainerProvider` layer.
 */
export function ConfirmAlertDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  destructive = true,
  busy = false,
  onConfirm,
  container,
}: ConfirmAlertDialogProps) {
  const [internalBusy, setInternalBusy] = useState(false);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectiveBusy = busy || internalBusy;

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && (effectiveBusy || inFlightRef.current)) return;
        onOpenChange(nextOpen);
      }}
    >
      <AlertDialogContent
        container={container}
        onEscapeKeyDown={(event) => {
          if (effectiveBusy || inFlightRef.current) {
            event.preventDefault();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={effectiveBusy}>
            {cancelLabel}
          </AlertDialogCancel>
          <AlertDialogAction
            variant={destructive ? 'destructive' : 'default'}
            disabled={effectiveBusy}
            onClick={(event) => {
              event.preventDefault();
              if (effectiveBusy || inFlightRef.current) return;
              let outcome: Promise<void> | void;
              try {
                outcome = onConfirm();
              } catch {
                return;
              }
              if (
                outcome !== null &&
                typeof outcome === 'object' &&
                'then' in outcome &&
                typeof outcome.then === 'function'
              ) {
                inFlightRef.current = true;
                setInternalBusy(true);
                void Promise.resolve(outcome)
                  .catch(() => {})
                  .finally(() => {
                    inFlightRef.current = false;
                    if (mountedRef.current) {
                      setInternalBusy(false);
                    }
                  });
              } else {
                onOpenChange(false);
              }
            }}
          >
            {effectiveBusy ? '处理中…' : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
