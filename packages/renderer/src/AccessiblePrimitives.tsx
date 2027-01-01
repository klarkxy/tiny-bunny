import { Check } from 'lucide-react';
import type { CSSProperties, KeyboardEvent, ReactNode, RefObject } from 'react';
import { useCallback, useEffect, useId, useRef } from 'react';
import { MotionTabPill } from './lib/motion';

export function getAccessibleTabId(idPrefix: string, value: string): string {
  return `${idPrefix}-tab-${value}`;
}

export interface AccessibleTabItem<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
}

export interface AccessibleTabsProps<T extends string> {
  readonly items: readonly AccessibleTabItem<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly label: string;
  readonly idPrefix?: string;
  readonly panelId?: string;
  readonly className?: string;
  readonly tabClassName?: string;
}

export function AccessibleTabs<T extends string>({
  items,
  value,
  onChange,
  label,
  idPrefix,
  panelId,
  className = 'flex items-center gap-1',
  tabClassName,
}: AccessibleTabsProps<T>) {
  const generatedId = useId();
  const prefix = idPrefix ?? generatedId;
  const resolvedPanelId = panelId ?? `${prefix}-panel`;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.altKey || event.ctrlKey || event.metaKey || items.length === 0)
      return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % items.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + items.length) % items.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = items.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextItem = items[nextIndex];
    if (!nextItem) return;
    if (nextItem.value !== value) {
      onChange(nextItem.value);
    }
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div className={className} role="tablist" aria-label={label}>
      {items.map((item, index) => {
        const isSelected = item.value === value;
        return (
          <button
            key={item.value}
            ref={(el) => {
              tabRefs.current[index] = el;
            }}
            id={getAccessibleTabId(prefix, item.value)}
            type="button"
            role="tab"
            aria-selected={isSelected}
            aria-controls={resolvedPanelId}
            tabIndex={isSelected ? 0 : -1}
            className={
              tabClassName ? `tb-tab-btn ${tabClassName}` : 'tb-tab-btn'
            }
            onClick={() => onChange(item.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {isSelected && <MotionTabPill layoutId={`${prefix}-tab-pill`} />}
            <span className="motion-tab-label">{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface FilterChipItem {
  readonly id: string;
  readonly label: ReactNode;
  readonly pressed: boolean;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly ariaLabel?: string;
}

export interface FilterChipGroupProps {
  readonly label: string;
  readonly items: readonly FilterChipItem[];
  readonly className?: string;
  readonly style?: CSSProperties;
}

export function FilterChipGroup({
  label,
  items,
  className = 'account-actions',
  style,
}: FilterChipGroupProps) {
  return (
    <fieldset
      className={
        className ? `filter-chip-group ${className}` : 'filter-chip-group'
      }
      aria-label={label}
      style={style}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className="tb-chip"
          aria-pressed={item.pressed}
          aria-label={item.ariaLabel}
          disabled={item.disabled}
          title={item.title}
          onClick={item.onClick}
        >
          {item.pressed && (
            <Check size={12} aria-hidden="true" className="shrink-0" />
          )}
          {item.label}
        </button>
      ))}
    </fieldset>
  );
}

export interface LiveStatusRegionProps {
  readonly message: string | null | undefined;
  readonly politeness?: 'polite' | 'assertive';
  readonly className?: string;
  readonly dataTone?: string;
  readonly style?: CSSProperties;
  readonly action?: ReactNode;
  readonly visuallyHidden?: boolean;
}

export function LiveStatusRegion({
  message,
  politeness = 'polite',
  className = 'account-hint',
  dataTone,
  style,
  action,
  visuallyHidden = false,
}: LiveStatusRegionProps) {
  const text = message?.trim() ?? '';
  const isHidden = !text || visuallyHidden;
  const role = politeness === 'assertive' ? 'alert' : 'status';

  if (visuallyHidden && text && action) {
    return (
      <div className={className} data-tone={dataTone} style={style}>
        <span
          role={role}
          aria-live={politeness}
          aria-atomic="true"
          className="sr-only"
        >
          {text}
        </span>
        {action}
      </div>
    );
  }

  return (
    <div
      role={role}
      aria-live={politeness}
      aria-atomic="true"
      className={isHidden ? 'sr-only' : className}
      data-tone={isHidden ? undefined : dataTone}
      style={isHidden ? undefined : style}
    >
      {text ? <span>{text}</span> : null}
      {!isHidden && action ? action : null}
    </div>
  );
}

export interface UseViewFocusRestoreOptions {
  readonly active: boolean;
  readonly targetRef: RefObject<HTMLElement | null>;
  readonly fallbackRef?: RefObject<HTMLElement | null>;
  readonly resolveTrigger?: () => HTMLElement | null;
}

function focusElementSafely(element: HTMLElement | null | undefined): boolean {
  if (!element) return false;
  if (typeof element.isConnected === 'boolean' && !element.isConnected)
    return false;
  if (typeof element.focus !== 'function') return false;
  if ('disabled' in element && (element as HTMLButtonElement).disabled)
    return false;
  element.focus({ preventScroll: true });
  const doc =
    element.ownerDocument ??
    (typeof document !== 'undefined' ? document : null);
  if (doc && 'activeElement' in doc) {
    return doc.activeElement === element;
  }
  return true;
}

export function useViewFocusRestore({
  active,
  targetRef,
  fallbackRef,
  resolveTrigger,
}: UseViewFocusRestoreOptions): {
  readonly captureTrigger: (element?: HTMLElement | null) => void;
  readonly skipNextRestore: () => void;
} {
  const capturedTriggerRef = useRef<HTMLElement | null>(null);
  const skipRestoreRef = useRef(false);
  const wasActiveRef = useRef(false);
  const resolveTriggerRef = useRef(resolveTrigger);
  resolveTriggerRef.current = resolveTrigger;

  const captureTrigger = useCallback((element?: HTMLElement | null) => {
    skipRestoreRef.current = false;
    if (element) {
      capturedTriggerRef.current = element;
      return;
    }
    if (
      typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
    ) {
      capturedTriggerRef.current = document.activeElement;
    }
  }, []);

  const skipNextRestore = useCallback(() => {
    skipRestoreRef.current = true;
    capturedTriggerRef.current = null;
  }, []);

  useEffect(() => {
    if (active && !wasActiveRef.current) {
      skipRestoreRef.current = false;
      if (
        !capturedTriggerRef.current &&
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body &&
        document.activeElement !== targetRef.current
      ) {
        capturedTriggerRef.current = document.activeElement;
      }
      wasActiveRef.current = true;
      focusElementSafely(targetRef.current);
      return;
    }

    if (!active && wasActiveRef.current) {
      wasActiveRef.current = false;
      const shouldSkip = skipRestoreRef.current;
      skipRestoreRef.current = false;
      const captured = capturedTriggerRef.current;
      capturedTriggerRef.current = null;
      if (shouldSkip) return;
      if (focusElementSafely(captured)) return;
      if (focusElementSafely(resolveTriggerRef.current?.())) return;
      focusElementSafely(fallbackRef?.current);
    }
  }, [active, targetRef, fallbackRef]);

  return { captureTrigger, skipNextRestore };
}

export interface OccupancyProgressBarProps {
  readonly value: number;
  readonly max: number;
  readonly label: string;
  readonly tone?: 'default' | 'warning';
  readonly size?: 'sm' | 'md';
  readonly className?: string;
}

export function OccupancyProgressBar({
  value,
  max,
  label,
  tone = 'default',
  size = 'md',
  className,
}: OccupancyProgressBarProps) {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 0;
  const safeValue = Number.isFinite(value) && value > 0 ? value : 0;
  const percent =
    safeMax > 0 ? Math.min(100, Math.round((safeValue / safeMax) * 100)) : 0;
  const heightClass = size === 'sm' ? 'h-1.5' : 'h-2';
  const fillClass =
    tone === 'warning'
      ? 'bg-warning'
      : size === 'sm'
        ? 'bg-primary/80'
        : 'bg-primary';

  return (
    <div
      data-slot="occupancy-progress-bar"
      className={[
        heightClass,
        'w-full overflow-hidden rounded-full border border-progress-track bg-secondary',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      role="progressbar"
      aria-label={label}
      aria-valuenow={safeValue}
      aria-valuemin={0}
      aria-valuemax={safeMax}
    >
      <div
        className={`h-full rounded-full transition-[width] duration-200 ${fillClass}`}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}
