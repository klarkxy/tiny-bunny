import { createExternalStore, type ExternalStore } from './create-store';

export interface ExtensionsStoreState {
  readonly revision: number;
  readonly lastUpdatedAt: number | null;
}

export interface ExtensionsStore extends ExternalStore<ExtensionsStoreState> {
  markUpdated(): void;
}

export function createExtensionsStore(): ExtensionsStore {
  const store = createExternalStore<ExtensionsStoreState>(() => ({
    revision: 0,
    lastUpdatedAt: null,
  }));

  return {
    ...store,
    markUpdated() {
      store.setState((prev) => ({
        revision: prev.revision + 1,
        lastUpdatedAt: Date.now(),
      }));
    },
  };
}
