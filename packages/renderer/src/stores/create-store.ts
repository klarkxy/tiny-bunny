import { useCallback, useSyncExternalStore } from 'react';

export type StoreListener<S> = (state: S, prevState: S) => void;

export interface ExternalStore<S> {
  getState(): S;
  setState(updater: S | ((prev: S) => S)): void;
  subscribe(listener: StoreListener<S>): () => void;
  reset(): void;
}

export function createExternalStore<S>(
  initialState: S | (() => S),
): ExternalStore<S> {
  const resolveInitial = (): S =>
    typeof initialState === 'function'
      ? (initialState as () => S)()
      : initialState;

  let state: S = resolveInitial();
  const listeners = new Set<StoreListener<S>>();

  const notify = (next: S, prev: S) => {
    for (const listener of [...listeners]) {
      listener(next, prev);
    }
  };

  return {
    getState: () => state,
    setState(updater) {
      const prev = state;
      const next =
        typeof updater === 'function'
          ? (updater as (prevState: S) => S)(prev)
          : updater;
      if (Object.is(next, prev)) return;
      state = next;
      notify(next, prev);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset() {
      const prev = state;
      const next = resolveInitial();
      if (Object.is(next, prev)) return;
      state = next;
      notify(next, prev);
    },
  };
}

export function useExternalStore<S, T>(
  store: ExternalStore<S>,
  selector: (state: S) => T,
): T {
  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribe(() => onStoreChange()),
    [store],
  );
  const getSnapshot = useCallback(
    () => selector(store.getState()),
    [store, selector],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
