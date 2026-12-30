import { createContext, type ReactNode, useContext, useMemo } from 'react';

export type PortalTarget = Element | DocumentFragment | null;

export interface PortalContainerContextValue {
  readonly container: HTMLElement | null;
  readonly isDeskMode: boolean;
}

const DEFAULT_PORTAL_CONTEXT: PortalContainerContextValue = {
  container: null,
  isDeskMode: false,
};

const PortalContainerContext = createContext<PortalContainerContextValue>(
  DEFAULT_PORTAL_CONTEXT,
);

export interface PortalContainerProviderProps {
  readonly container: HTMLElement | null;
  readonly isDeskMode?: boolean;
  readonly children: ReactNode;
}

/**
 * Provides a WebContentsView-safe overlay container for all Radix Portals
 * (`AlertDialog`, `Dialog`, `Popover`, `DropdownMenu`, `Select`, `Tooltip`,
 * `CommandDialog`). In Electron `desk` mode, the container is anchored strictly
 * inside the unoccluded left chat rail so overlays are never clipped behind the
 * native right-side `WebContentsView`.
 */
export function PortalContainerProvider({
  container,
  isDeskMode = false,
  children,
}: PortalContainerProviderProps) {
  const value = useMemo<PortalContainerContextValue>(
    () => ({ container, isDeskMode }),
    [container, isDeskMode],
  );
  return (
    <PortalContainerContext.Provider value={value}>
      {children}
    </PortalContainerContext.Provider>
  );
}

export function usePortalContainer(): PortalContainerContextValue {
  return useContext(PortalContainerContext);
}

export function useResolvedPortalContainer(
  override?: PortalTarget,
): Element | DocumentFragment | undefined {
  const { container } = usePortalContainer();
  const resolved = override !== undefined ? override : container;
  return resolved ?? undefined;
}

export function toCollisionBoundary(
  target: Element | DocumentFragment | undefined,
): Element | undefined {
  if (!target) return undefined;
  return 'getBoundingClientRect' in target ? target : undefined;
}
