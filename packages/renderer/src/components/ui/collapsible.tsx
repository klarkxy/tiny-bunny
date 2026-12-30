import { Collapsible as CollapsiblePrimitive, Slot } from 'radix-ui';
import {
  type ComponentProps,
  createContext,
  type MouseEvent,
  useCallback,
  useContext,
  useState,
} from 'react';

interface FallbackCollapsibleContextValue {
  readonly open: boolean;
  readonly toggle: () => void;
}

const FallbackCollapsibleContext =
  createContext<FallbackCollapsibleContextValue | null>(null);

function canMountRadixCollapsible(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof Node !== 'undefined' &&
    typeof window.getComputedStyle === 'function' &&
    typeof document.body?.style?.setProperty === 'function' &&
    typeof document.body?.style?.getPropertyValue === 'function'
  );
}

export function Collapsible({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  disabled,
  children,
  className,
  ...props
}: ComponentProps<typeof CollapsiblePrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen ?? uncontrolledOpen;

  const toggle = useCallback(() => {
    if (disabled) return;
    const next = !isOpen;
    if (controlledOpen === undefined) {
      setUncontrolledOpen(next);
    }
    onOpenChange?.(next);
  }, [disabled, isOpen, controlledOpen, onOpenChange]);

  if (!canMountRadixCollapsible()) {
    return (
      <FallbackCollapsibleContext.Provider value={{ open: isOpen, toggle }}>
        <div
          data-slot="collapsible"
          data-state={isOpen ? 'open' : 'closed'}
          className={className}
          {...props}
        >
          {children}
        </div>
      </FallbackCollapsibleContext.Provider>
    );
  }

  return (
    <CollapsiblePrimitive.Root
      data-slot="collapsible"
      open={controlledOpen}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      disabled={disabled}
      className={className}
      {...props}
    >
      {children}
    </CollapsiblePrimitive.Root>
  );
}

export function CollapsibleTrigger({
  asChild,
  children,
  onClick,
  ...props
}: ComponentProps<typeof CollapsiblePrimitive.Trigger>) {
  const fallback = useContext(FallbackCollapsibleContext);
  if (fallback) {
    if (asChild) {
      return (
        <Slot.Root
          data-slot="collapsible-trigger"
          data-state={fallback.open ? 'open' : 'closed'}
          onClick={(event: MouseEvent<HTMLElement>) => {
            fallback.toggle();
            onClick?.(
              event as unknown as Parameters<NonNullable<typeof onClick>>[0],
            );
          }}
        >
          {children}
        </Slot.Root>
      );
    }
    return (
      <button
        type="button"
        data-slot="collapsible-trigger"
        data-state={fallback.open ? 'open' : 'closed'}
        aria-expanded={fallback.open}
        onClick={(event) => {
          fallback.toggle();
          onClick?.(event);
        }}
        {...props}
      >
        {children}
      </button>
    );
  }

  return (
    <CollapsiblePrimitive.Trigger
      data-slot="collapsible-trigger"
      asChild={asChild}
      onClick={onClick}
      {...props}
    >
      {children}
    </CollapsiblePrimitive.Trigger>
  );
}

export function CollapsibleContent({
  forceMount,
  children,
  className,
  ...props
}: ComponentProps<typeof CollapsiblePrimitive.Content>) {
  const fallback = useContext(FallbackCollapsibleContext);
  if (fallback) {
    if (!forceMount && !fallback.open) return null;
    return (
      <div
        data-slot="collapsible-content"
        data-state={fallback.open ? 'open' : 'closed'}
        hidden={!fallback.open && !forceMount}
        className={className}
        {...props}
      >
        {children}
      </div>
    );
  }

  return (
    <CollapsiblePrimitive.Content
      data-slot="collapsible-content"
      forceMount={forceMount}
      className={className}
      {...props}
    >
      {children}
    </CollapsiblePrimitive.Content>
  );
}
