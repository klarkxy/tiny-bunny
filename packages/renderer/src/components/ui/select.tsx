import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { Select as SelectPrimitive } from 'radix-ui';
import { type ComponentProps, createContext, useContext } from 'react';
import { cn } from '@/lib/utils';
import {
  type PortalTarget,
  toCollisionBoundary,
  useResolvedPortalContainer,
} from './portal-container';

function canMountRadixSelect(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.HTMLSelectElement === 'function'
  );
}

const FallbackSelectContext = createContext<{
  readonly value?: string;
} | null>(null);

export function Select({
  value,
  defaultValue,
  children,
  ...props
}: ComponentProps<typeof SelectPrimitive.Root>) {
  if (!canMountRadixSelect()) {
    return (
      <FallbackSelectContext.Provider value={{ value: value ?? defaultValue }}>
        {children}
      </FallbackSelectContext.Provider>
    );
  }
  return (
    <SelectPrimitive.Root
      data-slot="select"
      value={value}
      defaultValue={defaultValue}
      {...props}
    >
      {children}
    </SelectPrimitive.Root>
  );
}

export function SelectGroup(
  props: ComponentProps<typeof SelectPrimitive.Group>,
) {
  const fallback = useContext(FallbackSelectContext);
  if (fallback) return <>{props.children}</>;
  return <SelectPrimitive.Group data-slot="select-group" {...props} />;
}

export function SelectValue({
  placeholder,
  ...props
}: ComponentProps<typeof SelectPrimitive.Value>) {
  const fallback = useContext(FallbackSelectContext);
  if (fallback) {
    return <span>{fallback.value ?? placeholder ?? ''}</span>;
  }
  return (
    <SelectPrimitive.Value
      data-slot="select-value"
      placeholder={placeholder}
      {...props}
    />
  );
}

export function SelectTrigger({
  className,
  size = 'default',
  children,
  ...props
}: ComponentProps<typeof SelectPrimitive.Trigger> & {
  readonly size?: 'sm' | 'default';
}) {
  const fallback = useContext(FallbackSelectContext);
  if (fallback) {
    return (
      <button
        type="button"
        role="combobox"
        aria-expanded={false}
        data-slot="select-trigger"
        data-size={size}
        className={className}
        {...props}
      >
        {children}
        <ChevronDown className="size-3.5 text-muted-foreground" />
      </button>
    );
  }
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        "flex w-fit items-center justify-between gap-2 whitespace-nowrap rounded-[8px] border border-input bg-background px-2.5 text-[13px] text-foreground transition-colors outline-none hover:bg-secondary/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 data-[placeholder]:text-muted-foreground data-[size=default]:h-8 data-[size=default]:min-h-8 data-[size=sm]:h-7 data-[size=sm]:min-h-7 data-[size=sm]:text-xs [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2",
        className,
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <ChevronDown className="size-3.5 text-muted-foreground" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectScrollUpButton({
  className,
  ...props
}: ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      data-slot="select-scroll-up-button"
      className={cn(
        'flex cursor-default items-center justify-center py-1 text-muted-foreground',
        className,
      )}
      {...props}
    >
      <ChevronUp className="size-3.5" />
    </SelectPrimitive.ScrollUpButton>
  );
}

export function SelectScrollDownButton({
  className,
  ...props
}: ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      data-slot="select-scroll-down-button"
      className={cn(
        'flex cursor-default items-center justify-center py-1 text-muted-foreground',
        className,
      )}
      {...props}
    >
      <ChevronDown className="size-3.5" />
    </SelectPrimitive.ScrollDownButton>
  );
}

export function SelectContent({
  className,
  children,
  position = 'popper',
  sideOffset = 4,
  collisionPadding = 8,
  container,
  ...props
}: ComponentProps<typeof SelectPrimitive.Content> & {
  readonly container?: PortalTarget;
}) {
  const fallback = useContext(FallbackSelectContext);
  const resolvedContainer = useResolvedPortalContainer(container);
  if (fallback) return null;
  return (
    <SelectPrimitive.Portal container={resolvedContainer}>
      <SelectPrimitive.Content
        data-slot="select-content"
        position={position}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        collisionBoundary={toCollisionBoundary(resolvedContainer)}
        className={cn(
          'pointer-events-auto relative z-50 max-h-64 min-w-[8rem] overflow-x-hidden overflow-y-auto rounded-[11px] border border-border bg-popover text-popover-foreground shadow-lg data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-1 data-[side=top]:slide-in-from-bottom-1',
          position === 'popper' &&
            'data-[side=bottom]:translate-y-1 data-[side=top]:-translate-y-1',
          className,
        )}
        {...props}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          className={cn(
            'p-1',
            position === 'popper' &&
              'h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)] scroll-my-1',
          )}
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectLabel({
  className,
  ...props
}: ComponentProps<typeof SelectPrimitive.Label>) {
  return (
    <SelectPrimitive.Label
      data-slot="select-label"
      className={cn(
        'px-2 py-1 text-[11px] font-medium text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        'relative flex w-full cursor-pointer select-none items-center gap-2 rounded-[7px] py-1.5 pr-7 pl-2 text-[13px] text-foreground outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-45 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground',
        className,
      )}
      {...props}
    >
      <span className="pointer-events-none absolute right-2 flex size-3.5 items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <Check className="size-3.5 text-primary" />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  );
}

export function SelectSeparator({
  className,
  ...props
}: ComponentProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn('pointer-events-none -mx-1 my-1 h-px bg-border', className)}
      {...props}
    />
  );
}
