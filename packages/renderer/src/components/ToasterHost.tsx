import type { CSSProperties } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Toaster, toast } from 'sonner';

export type ThemePreference = 'light' | 'dark' | 'system';

export const TOASTER_OFFSET = { bottom: 88, left: 12 } as const;

const TOASTER_RAIL_STYLE = {
  position: 'absolute',
  maxWidth: 'calc(100% - 24px)',
  width: 'min(356px, calc(100% - 24px))',
  '--width': 'min(356px, calc(100% - 24px))',
  '--normal-bg': 'var(--surface)',
  '--normal-text': 'var(--ink)',
  '--normal-border': 'var(--line)',
  '--border-radius': '12px',
} as CSSProperties;

const TOAST_ITEM_STYLE: CSSProperties = {
  background: 'var(--surface)',
  color: 'var(--ink)',
  border: '1px solid var(--line)',
  borderRadius: '12px',
  padding: '10px 14px',
  fontSize: '13px',
  lineHeight: '1.45',
  boxShadow: '0 8px 26px #33162318',
  maxWidth: '100%',
  width: '100%',
};

function canMountSonnerToaster(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof document.body?.getBoundingClientRect === 'function'
  );
}

function resolveSonnerTheme(theme: ThemePreference): 'light' | 'dark' {
  if (theme === 'dark') return 'dark';
  if (theme === 'light') return 'light';
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  }
  return 'light';
}

export function emitToastNotification(message: string): void {
  const trimmed = message.trim();
  if (!trimmed) return;
  if (canMountSonnerToaster()) {
    toast(trimmed, {
      duration: 2600,
    });
  }
}

export interface ToasterHostProps {
  readonly theme: ThemePreference;
  readonly announcement: string;
}

/**
 * Anchors Sonner toasts at `<main>` level inside `.tb-toaster-layer`
 * (`position="bottom-left"`, `offset={{ bottom: 88, left: 12 }}`).
 * In 2-column / `desk` modes (>756px), `.tb-toaster-layer` constrains width to
 * the left chat rail (`min(460px, 48%)`) so right-side Electron `WebContentsView`
 * surfaces never clip toasts; at narrow viewports (`<=756px`) when `.chat` is
 * hidden (`display: none`), `.tb-toaster-layer` spans the visible panel width so
 * both visual toasts and `<output aria-live="polite">` remain accessible.
 */
export function ToasterHost({ theme, announcement }: ToasterHostProps) {
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function'
    ) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    return false;
  });

  useEffect(() => {
    if (
      theme !== 'system' ||
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemDark(query.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setSystemDark(event.matches);
    };
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    }
    return undefined;
  }, [theme]);

  const resolvedTheme = useMemo<'light' | 'dark'>(() => {
    if (theme === 'system') return systemDark ? 'dark' : 'light';
    return resolveSonnerTheme(theme);
  }, [theme, systemDark]);

  const mountVisualToaster = canMountSonnerToaster();

  return (
    <div className="tb-toaster-layer">
      {mountVisualToaster && (
        <Toaster
          position="bottom-left"
          offset={TOASTER_OFFSET}
          mobileOffset={TOASTER_OFFSET}
          dir="ltr"
          theme={resolvedTheme}
          visibleToasts={3}
          gap={8}
          duration={2600}
          className="tb-sonner-toaster"
          style={TOASTER_RAIL_STYLE}
          toastOptions={{
            className: 'tb-sonner-toast',
            style: TOAST_ITEM_STYLE,
          }}
        />
      )}
      <output className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </output>
    </div>
  );
}
