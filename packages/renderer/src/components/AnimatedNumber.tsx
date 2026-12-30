import NumberFlow, {
  type Format,
  NumberFlowGroup,
  type Value,
} from '@number-flow/react';
import { useMemo } from 'react';
import { cn } from '../lib/utils';

export { NumberFlowGroup };

export interface AnimatedNumberProps {
  readonly value: Value;
  readonly locales?: Intl.LocalesArgument;
  readonly format?: Format;
  readonly prefix?: string;
  readonly suffix?: string;
  readonly className?: string;
  readonly isolate?: boolean;
}

function canMountNumberFlowElement(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof customElements !== 'undefined' &&
    typeof customElements.get === 'function'
  );
}

/**
 * Renders an animated numeric counter backed by `@number-flow/react` in Electron/browser
 * environments (respecting `prefers-reduced-motion`), with a deterministic `Intl.NumberFormat`
 * fallback in minimal headless test DOMs without Custom Elements.
 */
export function AnimatedNumber({
  value,
  locales = 'zh-CN',
  format,
  prefix,
  suffix,
  className,
  isolate,
}: AnimatedNumberProps) {
  const numericValue = Number.isFinite(value) ? value : 0;
  const formattedFallback = useMemo(() => {
    const body = new Intl.NumberFormat(locales, format).format(numericValue);
    return `${prefix ?? ''}${body}${suffix ?? ''}`;
  }, [numericValue, locales, format, prefix, suffix]);

  if (!canMountNumberFlowElement()) {
    return (
      <span
        className={cn('tb-number-flow', className)}
        data-number-flow-fallback="true"
      >
        {formattedFallback}
      </span>
    );
  }

  return (
    <NumberFlow
      value={numericValue}
      locales={locales}
      format={format}
      prefix={prefix}
      suffix={suffix}
      isolate={isolate}
      respectMotionPreference
      className={cn('tb-number-flow', className)}
    />
  );
}
