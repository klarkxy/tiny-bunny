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
  readonly body?: ReactNode;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly destructive?: boolean;
  readonly busy?: boolean;
  readonly onConfirm: () => boolean | Promise<void> | void;
  readonly onError?: (error: unknown) => void;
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
  body,
  confirmLabel = '确认',
  cancelLabel = '取消',
  destructive = true,
  busy = false,
  onConfirm,
  onError,
  container,
}: ConfirmAlertDialogProps) {
  const [internalBusy, setInternalBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setConfirmError(null);
    }
  }, [open]);

  const effectiveBusy = busy || internalBusy;

  const surfaceConfirmError = (err: unknown) => {
    console.error('[ConfirmAlertDialog] onConfirm failed:', err);
    onError?.(err);
    if (mountedRef.current) {
      setConfirmError(
        err instanceof Error && err.message ? err.message : '操作失败，请重试',
      );
    }
  };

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
        {body ? (
          <div
            data-slot="confirm-alert-dialog-body"
            className="flex flex-col gap-2 text-xs text-foreground"
          >
            {body}
          </div>
        ) : null}
        {confirmError && (
          <p role="alert" className="text-xs text-destructive">
            {confirmError}
          </p>
        )}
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
              setConfirmError(null);
              let outcome: boolean | Promise<void> | void;
              try {
                outcome = onConfirm();
              } catch (err) {
                surfaceConfirmError(err);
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
                  .catch((err) => {
                    surfaceConfirmError(err);
                  })
                  .finally(() => {
                    inFlightRef.current = false;
                    if (mountedRef.current) {
                      setInternalBusy(false);
                    }
                  });
              } else if (outcome !== false) {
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
