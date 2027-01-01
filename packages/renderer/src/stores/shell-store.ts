import type {
  BunnyBridge,
  CoreEvent,
  CoreResyncRequiredEvent,
  DetailState,
  MiniApp,
  Settings as SettingsData,
  ShellState,
  SwarmCoreEvent,
  WorkerOccupancySnapshot,
} from '@tiny-bunny/shared-contract';
import { SERVICE_NAME } from '../lib/copy';
import {
  applyCoreEvents,
  type CoreEventBatcher,
  createCoreEventBatcher,
  ensureDetail,
  isSwarmCoreEvent,
} from '../streaming-events';
import {
  type ConversationKey,
  toConversationKey,
  toMiniAppDraftKey,
} from './conversation-store';
import { createExternalStore, type ExternalStore } from './create-store';

export const emptyLiveSettings: SettingsData = {
  models: {
    roles: {
      bunny: { providerId: '', modelId: '' },
      planner: { providerId: '', modelId: '' },
      worker: { providerId: '', modelId: '' },
      detail: { inheritWorker: true },
    },
    providers: [],
  },
  connections: [],
  files: {
    folders: [],
    confirmOriginalChanges: true,
    isolateRepositories: true,
  },
  preferences: {
    theme: 'system',
    keepInTray: true,
    history: { searchable: true, content: 'user-and-final' },
    telemetry: false,
  },
};

export const emptyLiveShell: ShellState = {
  mode: { kind: 'bunny' },
  bunny: {
    source: { kind: 'bunny' },
    segmentId: 'bunny-1',
    status: { state: 'idle', label: '连接中…' },
    messages: [],
  },
  board: { tasks: [], library: [], miniapps: [] },
  details: {},
  cards: [],
  notices: [],
  settings: emptyLiveSettings,
};

export interface ShellSnapshotPayload {
  readonly state: ShellState;
  readonly cursor: string;
}

export interface ShellEventTransition {
  readonly appendedDrafts: readonly {
    readonly conversationKey: ConversationKey;
    readonly text: string;
  }[];
  readonly changedSegments: readonly {
    readonly conversationKey: ConversationKey;
    readonly segmentId: string;
  }[];
  readonly swarmEvents: readonly SwarmCoreEvent[];
  readonly workerOccupancy: WorkerOccupancySnapshot | null;
  readonly tasksChanged: boolean;
  readonly libraryChanged: boolean;
}

export interface ShellSnapshotTransition {
  readonly snapshot: ShellSnapshotPayload;
  readonly reason: 'initial' | 'resync' | 'manual';
  readonly restoredDrafts: Readonly<Record<string, string>>;
}

export interface ShellStoreState {
  readonly shell: ShellState;
  readonly cursor: string;
  readonly snapshotLoaded: boolean;
  readonly coreDisconnected: boolean;
  readonly resyncing: boolean;
  readonly lastResyncEvent: CoreResyncRequiredEvent | null;
  readonly tasksVersion: number;
  readonly libraryVersion: number;
  readonly liveWorkerOccupancy: WorkerOccupancySnapshot | null;
}

function createInitialShellStoreState(): ShellStoreState {
  return {
    shell: emptyLiveShell,
    cursor: '',
    snapshotLoaded: false,
    coreDisconnected: false,
    resyncing: false,
    lastResyncEvent: null,
    tasksVersion: 0,
    libraryVersion: 0,
    liveWorkerOccupancy: null,
  };
}

function extractRestoredDrafts(
  state: ShellState,
): Readonly<Record<string, string>> {
  const restored: Record<string, string> = {};
  for (const [detailAppId, detail] of Object.entries(state.details)) {
    if (detail && typeof detail.draft === 'string' && detail.draft.length > 0) {
      restored[toConversationKey(detailAppId)] = detail.draft;
    }
  }
  return restored;
}

export interface ShellStore extends ExternalStore<ShellStoreState> {
  /** Unified single reducer entry for all CoreEvents (deltas, upserts, draft append, occupancy, swarm, segment). */
  applyEvents(events: readonly CoreEvent[]): ShellEventTransition;
  replaceSnapshot(
    snapshot: ShellSnapshotPayload,
    reason?: 'initial' | 'resync' | 'manual',
  ): void;
  updateShell(updater: (prev: ShellState) => ShellState): void;
  updateSettings(settings: SettingsData): void;
  updateDetail(appId: string, detail: DetailState): void;
  updateMiniApps(miniapps: readonly MiniApp[]): void;
  updateMiniAppPlugins(appId: string, plugins: DetailState['plugins']): void;
  mergeProjectIdsFromSnapshot(snapshotState: ShellState): void;
  setDisconnected(disconnected: boolean): void;
  setResyncing(resyncing: boolean, signal?: CoreResyncRequiredEvent): void;
  subscribeTransitions(
    listener: (transition: ShellEventTransition) => void,
  ): () => void;
  subscribeSnapshots(
    listener: (transition: ShellSnapshotTransition) => void,
  ): () => void;
}

export function createShellStore(): ShellStore {
  const store = createExternalStore<ShellStoreState>(
    createInitialShellStoreState,
  );
  const transitionListeners = new Set<
    (transition: ShellEventTransition) => void
  >();
  const snapshotListeners = new Set<
    (transition: ShellSnapshotTransition) => void
  >();

  return {
    ...store,

    applyEvents(events) {
      const appendedDrafts: {
        conversationKey: ConversationKey;
        text: string;
      }[] = [];
      const changedSegments: {
        conversationKey: ConversationKey;
        segmentId: string;
      }[] = [];
      const swarmEvents: SwarmCoreEvent[] = [];
      let workerOccupancy: WorkerOccupancySnapshot | null = null;
      let tasksDelta = 0;
      let libraryDelta = 0;
      let latestDurableCursor: string | undefined;

      for (const event of events) {
        if (
          event.type !== 'message.delta' &&
          'cursor' in event &&
          typeof event.cursor === 'string' &&
          event.cursor.length > 0
        ) {
          latestDurableCursor = event.cursor;
        }
        if (event.type === 'task.changed') {
          tasksDelta += 1;
        } else if (event.type === 'library.added') {
          libraryDelta += 1;
        } else if (event.type === 'composer.draft.appended') {
          appendedDrafts.push({
            conversationKey: toMiniAppDraftKey(event.conversationId),
            text: event.text,
          });
        } else if (event.type === 'worker.occupancy.changed') {
          workerOccupancy = event.occupancy;
        } else if (isSwarmCoreEvent(event)) {
          swarmEvents.push(event);
        } else if (event.type === 'segment.changed') {
          changedSegments.push({
            conversationKey:
              event.source.kind === 'bunny'
                ? 'bunny'
                : toConversationKey(event.source.appId),
            segmentId: event.segmentId,
          });
        }
      }

      store.setState((prev) => {
        const nextShell = applyCoreEvents(prev.shell, events);
        const nextCursor = latestDurableCursor ?? prev.cursor;
        const nextTasksVersion = prev.tasksVersion + tasksDelta;
        const nextLibraryVersion = prev.libraryVersion + libraryDelta;
        const nextOccupancy = workerOccupancy ?? prev.liveWorkerOccupancy;
        if (
          nextShell === prev.shell &&
          nextCursor === prev.cursor &&
          nextTasksVersion === prev.tasksVersion &&
          nextLibraryVersion === prev.libraryVersion &&
          nextOccupancy === prev.liveWorkerOccupancy
        ) {
          return prev;
        }
        return {
          ...prev,
          shell: nextShell,
          cursor: nextCursor,
          tasksVersion: nextTasksVersion,
          libraryVersion: nextLibraryVersion,
          liveWorkerOccupancy: nextOccupancy,
        };
      });

      const transition: ShellEventTransition = {
        appendedDrafts,
        changedSegments,
        swarmEvents,
        workerOccupancy,
        tasksChanged: tasksDelta > 0,
        libraryChanged: libraryDelta > 0,
      };

      if (
        appendedDrafts.length > 0 ||
        changedSegments.length > 0 ||
        swarmEvents.length > 0 ||
        workerOccupancy !== null ||
        tasksDelta > 0 ||
        libraryDelta > 0
      ) {
        for (const listener of [...transitionListeners]) {
          try {
            listener(transition);
          } catch {
            // Isolate side-effect subscriber failures from core state transitions.
          }
        }
      }

      return transition;
    },

    replaceSnapshot(snapshot, reason = 'initial') {
      store.setState((prev) => ({
        ...prev,
        shell: snapshot.state,
        cursor: snapshot.cursor,
        snapshotLoaded: true,
        coreDisconnected: false,
        resyncing: false,
        tasksVersion: prev.tasksVersion + 1,
        libraryVersion: prev.libraryVersion + 1,
      }));
      const restoredDrafts = extractRestoredDrafts(snapshot.state);
      const payload: ShellSnapshotTransition = {
        snapshot,
        reason,
        restoredDrafts,
      };
      for (const listener of [...snapshotListeners]) {
        try {
          listener(payload);
        } catch {
          // Isolate subscriber errors.
        }
      }
    },

    updateShell(updater) {
      store.setState((prev) => {
        const nextShell = updater(prev.shell);
        return nextShell === prev.shell ? prev : { ...prev, shell: nextShell };
      });
    },

    updateSettings(settings) {
      store.setState((prev) =>
        prev.shell.settings === settings
          ? prev
          : { ...prev, shell: { ...prev.shell, settings } },
      );
    },

    updateDetail(appId, detail) {
      store.setState((prev) => ({
        ...prev,
        shell: {
          ...prev.shell,
          details: { ...prev.shell.details, [appId]: detail },
        },
      }));
    },

    updateMiniApps(miniapps) {
      store.setState((prev) => ({
        ...prev,
        shell: {
          ...prev.shell,
          board: { ...prev.shell.board, miniapps },
        },
      }));
    },

    updateMiniAppPlugins(appId, plugins) {
      store.setState((prev) => {
        const detail = ensureDetail(prev.shell, appId);
        return {
          ...prev,
          shell: {
            ...prev.shell,
            details: {
              ...prev.shell.details,
              [appId]: { ...detail, plugins },
            },
          },
        };
      });
    },

    mergeProjectIdsFromSnapshot(snapshotState) {
      store.setState((prev) => {
        const nextDetails: Record<string, DetailState | undefined> = {
          ...prev.shell.details,
        };
        for (const [appKey, snapDetail] of Object.entries(
          snapshotState.details,
        )) {
          if (!snapDetail) continue;
          const existing = nextDetails[appKey];
          if (existing) {
            nextDetails[appKey] = {
              ...existing,
              ...(snapDetail.projectId
                ? { projectId: snapDetail.projectId }
                : { projectId: undefined }),
            };
          }
        }
        return {
          ...prev,
          shell: {
            ...prev.shell,
            bunny: {
              ...prev.shell.bunny,
              ...(snapshotState.bunny.projectId
                ? { projectId: snapshotState.bunny.projectId }
                : { projectId: undefined }),
            },
            details: nextDetails,
          },
        };
      });
    },

    setDisconnected(disconnected) {
      store.setState((prev) => {
        if (!disconnected) {
          return prev.coreDisconnected
            ? { ...prev, coreDisconnected: false }
            : prev;
        }
        return {
          ...prev,
          coreDisconnected: true,
          resyncing: false,
          shell: {
            ...prev.shell,
            bunny: {
              ...prev.shell.bunny,
              status: { state: 'failed', label: `等待${SERVICE_NAME}连接…` },
            },
          },
        };
      });
    },

    setResyncing(resyncing, signal) {
      store.setState((prev) => ({
        ...prev,
        resyncing,
        ...(signal ? { lastResyncEvent: signal } : {}),
      }));
    },

    subscribeTransitions(listener) {
      transitionListeners.add(listener);
      return () => {
        transitionListeners.delete(listener);
      };
    },

    subscribeSnapshots(listener) {
      snapshotListeners.add(listener);
      return () => {
        snapshotListeners.delete(listener);
      };
    },
  };
}

export interface ShellLifecycleController {
  /** Force an authoritative snapshot refetch + re-subscribe from the new cursor. */
  resync(reason?: 'resync' | 'manual', signal?: CoreResyncRequiredEvent): void;
  /** Clear any buffered streaming deltas before an external snapshot overwrite. */
  clearPendingDeltas(): void;
  /** Stop subscriptions, timers, and batcher. */
  dispose(): void;
}

export interface ConnectShellLifecycleOptions {
  readonly bridge: BunnyBridge;
  readonly shellStore: ShellStore;
  readonly retryDelayMs?: number;
}

/**
 * Manages the Electron live bridge lifecycle:
 * - Initial `getSnapshot()` + SSE `subscribe({ afterCursor })`
 * - WP-D3 `onResyncRequired` listener that refetches authoritative `getSnapshot()`,
 *   replaces `shellStore` state, and re-subscribes from the new cursor while
 *   coalescing rapid concurrent resync signals without double-subscribing.
 */
export function connectShellLifecycle({
  bridge,
  shellStore,
  retryDelayMs = 2000,
}: ConnectShellLifecycleOptions): ShellLifecycleController {
  let disposed = false;
  let unsubscribeEvents: (() => void) | undefined;
  let unsubscribeResync: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let batcher: CoreEventBatcher | undefined;
  let inFlightSync = false;
  let queuedSyncReason: 'resync' | 'manual' | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const teardownStream = () => {
    batcher?.dispose();
    batcher = undefined;
    const prevUnsub = unsubscribeEvents;
    unsubscribeEvents = undefined;
    prevUnsub?.();
  };

  const runSync = async (
    initialReason: 'initial' | 'resync' | 'manual',
  ): Promise<void> => {
    if (disposed || inFlightSync) return;
    inFlightSync = true;
    clearRetryTimer();
    teardownStream();

    let reason: 'initial' | 'resync' | 'manual' = initialReason;
    try {
      while (!disposed) {
        const snapshot = await bridge.getSnapshot();
        if (disposed) return;

        // If another resync signal arrived while getSnapshot() was in flight,
        // coalesce and fetch one fresh authoritative snapshot before subscribing.
        if (queuedSyncReason !== null) {
          reason = queuedSyncReason;
          queuedSyncReason = null;
          continue;
        }

        batcher?.clear();
        shellStore.replaceSnapshot(snapshot, reason);

        const nextBatcher = createCoreEventBatcher({
          onApply: (batch) => {
            if (disposed) return;
            shellStore.applyEvents(batch);
          },
        });
        batcher = nextBatcher;

        unsubscribeEvents = bridge.subscribe(
          { afterCursor: snapshot.cursor },
          (event) => {
            if (disposed) return;
            nextBatcher.push(event);
          },
        );
        return;
      }
    } catch {
      if (disposed) return;
      queuedSyncReason = null;
      shellStore.setDisconnected(true);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void runSync('resync');
      }, retryDelayMs);
    } finally {
      inFlightSync = false;
      if (!disposed && queuedSyncReason !== null) {
        const trailingReason = queuedSyncReason;
        queuedSyncReason = null;
        void runSync(trailingReason);
      }
    }
  };

  const triggerResync = (
    reason: 'resync' | 'manual' = 'resync',
    signal?: CoreResyncRequiredEvent,
  ) => {
    if (disposed) return;
    clearRetryTimer();
    teardownStream();
    shellStore.setResyncing(true, signal);
    if (inFlightSync) {
      queuedSyncReason = reason;
      return;
    }
    void runSync(reason);
  };

  if (typeof bridge.onResyncRequired === 'function') {
    unsubscribeResync = bridge.onResyncRequired((signal) => {
      if (disposed) return;
      triggerResync('resync', signal);
    });
  }

  void runSync('initial');

  return {
    resync: triggerResync,
    clearPendingDeltas() {
      batcher?.clear();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      queuedSyncReason = null;
      clearRetryTimer();
      teardownStream();
      const prevResync = unsubscribeResync;
      unsubscribeResync = undefined;
      prevResync?.();
    },
  };
}
