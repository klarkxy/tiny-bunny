import { Switch as SwitchPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

function canMountRadixSwitch(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof document.body?.closest === 'function'
  );
}

export function Switch({
  className,
  checked,
  defaultChecked,
  disabled,
  onCheckedChange,
  ...props
}: ComponentProps<typeof SwitchPrimitive.Root>) {
  if (!canMountRadixSwitch()) {
    const isChecked = Boolean(checked ?? defaultChecked);
    return (
      <button
        type="button"
        role="switch"
        aria-checked={isChecked}
        data-slot="switch"
        data-state={isChecked ? 'checked' : 'unchecked'}
        disabled={disabled}
        className={cn(
          'peer inline-flex h-5 min-h-0 w-9 shrink-0 items-center justify-start rounded-full border border-border p-0.5',
          className,
        )}
        onClick={() => {
          if (!disabled) onCheckedChange?.(!isChecked);
        }}
        {...props}
      />
    );
  }

  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      checked={checked}
      defaultChecked={defaultChecked}
      disabled={disabled}
      onCheckedChange={onCheckedChange}
      className={cn(
        'peer inline-flex h-5 min-h-0 w-9 shrink-0 items-center justify-start rounded-full border border-border p-0.5 transition-colors outline-none hover:bg-secondary data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:hover:bg-primary/90 data-[state=unchecked]:bg-secondary disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block size-3.5 rounded-full bg-card shadow-xs ring-0 transition-transform data-[state=checked]:translate-x-4 data-[state=unchecked]:translate-x-0"
      />
    </SwitchPrimitive.Root>
  );
}
