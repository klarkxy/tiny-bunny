import type {
  BunnyBridge,
  SwarmCoreEvent,
  SwarmSummary,
} from '@tiny-bunny/shared-contract';
import { createLatestRequestGuard } from '../hooks/useLatestRequest';
import { createExternalStore, type ExternalStore } from './create-store';

export interface SwarmStoreState {
  readonly summaries: readonly SwarmSummary[];
}

export interface SwarmStore extends ExternalStore<SwarmStoreState> {
  refreshSummaries(
    bridge: BunnyBridge,
    options?: { readonly propagateError?: boolean },
  ): Promise<void>;
  scheduleRefresh(bridge: BunnyBridge, delayMs?: number): void;
  setSummariesOptimistic(next: readonly SwarmSummary[]): void;
  subscribeEvents(listener: (event: SwarmCoreEvent) => void): () => void;
  dispatchEvents(events: readonly SwarmCoreEvent[]): void;
  dispose(): void;
}

export function createSwarmStore(): SwarmStore {
  const store = createExternalStore<SwarmStoreState>(() => ({
    summaries: [],
  }));
  const requestGuard = createLatestRequestGuard();
  const eventListeners = new Set<(event: SwarmCoreEvent) => void>();
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
  };

  const refreshSummaries = async (
    bridge: BunnyBridge,
    options?: { readonly propagateError?: boolean },
  ): Promise<void> => {
    if (!bridge.listSwarms) return;
    clearTimer();
    const token = requestGuard.next();
    try {
      const list = await bridge.listSwarms();
      if (token.isCurrent()) {
        store.setState((prev) =>
          prev.summaries === list ? prev : { ...prev, summaries: list },
        );
      }
    } catch (err) {
      if (options?.propagateError) {
        throw err;
      }
    }
  };

  return {
    ...store,
    refreshSummaries,

    scheduleRefresh(bridge, delayMs = 200) {
      if (!bridge.listSwarms) return;
      clearTimer();
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void refreshSummaries(bridge);
      }, delayMs);
    },

    setSummariesOptimistic(next) {
      requestGuard.invalidate();
      store.setState((prev) =>
        prev.summaries === next ? prev : { ...prev, summaries: next },
      );
    },

    subscribeEvents(listener) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },

    dispatchEvents(events) {
      if (events.length === 0) return;
      const snapshot = [...eventListeners];
      for (const event of events) {
        for (const listener of snapshot) {
          try {
            listener(event);
          } catch {
            // Isolate subscriber errors.
          }
        }
      }
    },

    dispose() {
      clearTimer();
      requestGuard.invalidate();
      eventListeners.clear();
    },
  };
}
