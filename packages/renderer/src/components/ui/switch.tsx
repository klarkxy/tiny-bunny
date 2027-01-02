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
          'peer inline-flex h-[24px] min-h-[24px] w-[42px] min-w-[42px] shrink-0 items-center justify-start rounded-full border border-control-border p-[2px] data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=unchecked]:bg-control-track',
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
        'peer inline-flex h-[24px] min-h-[24px] w-[42px] min-w-[42px] shrink-0 items-center justify-start rounded-full border border-control-border p-[2px] transition-colors outline-none data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:hover:bg-primary/90 data-[state=unchecked]:bg-control-track data-[state=unchecked]:hover:bg-control-track/90 disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block size-[18px] rounded-full bg-card shadow-xs ring-0 transition-transform data-[state=checked]:translate-x-[18px] data-[state=unchecked]:translate-x-0"
      />
    </SwitchPrimitive.Root>
  );
}
