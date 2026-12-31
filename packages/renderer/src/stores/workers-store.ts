import type {
  ExternalWorkerProbePublic,
  WorkerConcurrencyConfig,
  WorkerOccupancySnapshot,
  WorkerProfilesResponse,
} from '@tiny-bunny/shared-contract';
import { createExternalStore, type ExternalStore } from './create-store';

export interface WorkersStoreState {
  readonly liveOccupancy: WorkerOccupancySnapshot | null;
  readonly profiles: WorkerProfilesResponse | null;
  readonly concurrency: WorkerConcurrencyConfig | null;
  readonly adapters: readonly ExternalWorkerProbePublic[];
}

export interface WorkersStore extends ExternalStore<WorkersStoreState> {
  setLiveOccupancy(occupancy: WorkerOccupancySnapshot | null): void;
  setProfiles(profiles: WorkerProfilesResponse | null): void;
  setConcurrency(concurrency: WorkerConcurrencyConfig | null): void;
  setAdapters(adapters: readonly ExternalWorkerProbePublic[]): void;
}

export function createWorkersStore(): WorkersStore {
  const store = createExternalStore<WorkersStoreState>(() => ({
    liveOccupancy: null,
    profiles: null,
    concurrency: null,
    adapters: [],
  }));

  return {
    ...store,
    setLiveOccupancy(liveOccupancy) {
      store.setState((prev) =>
        prev.liveOccupancy === liveOccupancy
          ? prev
          : { ...prev, liveOccupancy },
      );
    },
    setProfiles(profiles) {
      store.setState((prev) =>
        prev.profiles === profiles ? prev : { ...prev, profiles },
      );
    },
    setConcurrency(concurrency) {
      store.setState((prev) =>
        prev.concurrency === concurrency ? prev : { ...prev, concurrency },
      );
    },
    setAdapters(adapters) {
      store.setState((prev) =>
        prev.adapters === adapters ? prev : { ...prev, adapters },
      );
    },
  };
}
