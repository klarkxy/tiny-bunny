import { useEffect, useRef } from 'react';

export interface RequestToken {
  readonly id: number;
  readonly isCurrent: () => boolean;
}

export interface LatestRequestRunContext {
  readonly id: number;
  readonly isCurrent: () => boolean;
  readonly signal: AbortSignal;
}

export type LatestRequestResult<T> =
  { readonly stale: false; readonly value: T } | { readonly stale: true };

export interface LatestRequestGuard {
  /** Advance to a new request generation, aborting any previous run's signal. */
  next(): RequestToken;
  /** Invalidate all previously issued tokens and abort any active run. */
  invalidate(): void;
  /** Current monotonic generation id. */
  currentId(): number;
  /** Check whether a previously captured generation id is still current. */
  isCurrent(id: number): boolean;
  /** Run an async task under latest-wins semantics; superseded calls settle as `{ stale: true }`. */
  run<T>(
    task: (ctx: LatestRequestRunContext) => Promise<T>,
  ): Promise<LatestRequestResult<T>>;
}

export function createLatestRequestGuard(): LatestRequestGuard {
  let generation = 0;
  let activeController: AbortController | null = null;

  const abortActive = () => {
    if (activeController && !activeController.signal.aborted) {
      activeController.abort();
    }
    activeController = null;
  };

  const next = (): RequestToken => {
    abortActive();
    const id = ++generation;
    return {
      id,
      isCurrent: () => id === generation,
    };
  };

  const invalidate = () => {
    abortActive();
    generation += 1;
  };

  const isCurrent = (id: number): boolean => id === generation;

  const run = async <T>(
    task: (ctx: LatestRequestRunContext) => Promise<T>,
  ): Promise<LatestRequestResult<T>> => {
    abortActive();
    const id = ++generation;
    const controller = new AbortController();
    activeController = controller;
    const checkCurrent = () => id === generation && !controller.signal.aborted;
    try {
      const value = await task({
        id,
        isCurrent: checkCurrent,
        signal: controller.signal,
      });
      if (!checkCurrent()) {
        return { stale: true };
      }
      return { stale: false, value };
    } catch (error) {
      if (!checkCurrent()) {
        return { stale: true };
      }
      throw error;
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  };

  return {
    next,
    invalidate,
    currentId: () => generation,
    isCurrent,
    run,
  };
}

/**
 * React hook returning a stable latest-wins async race guard that automatically
 * invalidates and aborts any in-flight request when the component unmounts.
 */
export function useLatestRequest(): LatestRequestGuard {
  const guardRef = useRef<LatestRequestGuard | null>(null);
  if (!guardRef.current) {
    guardRef.current = createLatestRequestGuard();
  }
  const guard = guardRef.current;

  useEffect(() => {
    return () => {
      guard.invalidate();
    };
  }, [guard]);

  return guard;
}
