import type { BoardTab } from '@tiny-bunny/shared-contract';
import type { AdvancedSubTab } from '../features/settings/SettingsAdvancedSection';
import type { SwarmPanelTab } from '../features/swarm/swarm-helpers';
import type { ConversationKey } from './conversation-store';
import { createExternalStore, type ExternalStore } from './create-store';

export type LayoutMode = 'narrow' | 'expanded' | 'desk';

export type TasksRouteTab = 'tasks' | 'swarm';
export type DrawerView = 'library' | 'history';
export type SettingsSection =
  'account' | 'apps' | 'folders' | 'look' | 'advanced';

export type Route =
  | { readonly kind: 'chat' }
  | {
      readonly kind: 'tasks';
      readonly taskId?: string;
      readonly swarmId?: string;
      readonly tab?: TasksRouteTab;
      readonly swarmTab?: SwarmPanelTab;
      readonly returnAppId?: string;
    }
  | {
      readonly kind: 'drawer';
      readonly view?: DrawerView;
      readonly returnAppId?: string;
    }
  | {
      readonly kind: 'miniapp';
      readonly appId?: string;
      readonly preview?: boolean;
    }
  | {
      readonly kind: 'settings';
      readonly section?: SettingsSection;
      readonly advancedTab?: AdvancedSubTab;
      readonly returnAppId?: string;
    };

export type NavigationOverlay = 'palette' | null;

export interface PendingComposerFocus {
  readonly id: number;
  readonly conversationKey: ConversationKey;
}

export interface PendingTurnOverRequest {
  readonly id: number;
  readonly conversationKey: ConversationKey;
}

export interface NavigationStoreState {
  readonly route: Route;
  readonly overlay: NavigationOverlay;
  readonly routeVersion: number;
  readonly panelVersion: number;
  readonly swarmNavVersion: number;
  readonly pendingComposerFocus: PendingComposerFocus | null;
  readonly pendingOpenHistory: boolean;
  readonly pendingTurnOver: PendingTurnOverRequest | null;
}

/**
 * Single source of truth for deriving shell window layout mode from `Route`.
 * Never duplicate layout-mode checks in components.
 */
export function deriveLayoutMode(
  route: Route,
  options?: { readonly hasResolvedMiniApp?: boolean },
): LayoutMode {
  switch (route.kind) {
    case 'chat':
      return 'narrow';
    case 'miniapp':
      if (!route.appId) return 'expanded';
      if (options?.hasResolvedMiniApp === false) return 'narrow';
      return 'desk';
    case 'tasks':
    case 'drawer':
    case 'settings':
      return 'expanded';
  }
}

export function getActiveAppId(route: Route): string | undefined {
  if (route.kind === 'miniapp') return route.appId;
  if (
    route.kind === 'tasks' ||
    route.kind === 'drawer' ||
    route.kind === 'settings'
  ) {
    return route.returnAppId;
  }
  return undefined;
}

export function isSwarmRoute(route: Route): boolean {
  return route.kind === 'tasks' && route.tab === 'swarm';
}

export function isBoardRoute(route: Route): boolean {
  if (route.kind === 'tasks' && route.tab !== 'swarm') return true;
  if (route.kind === 'drawer') return true;
  if (route.kind === 'miniapp' && !route.appId) return true;
  return false;
}

export function getBoardTabFromRoute(route: Route): BoardTab | undefined {
  if (route.kind === 'tasks' && route.tab !== 'swarm') return 'tasks';
  if (route.kind === 'drawer') {
    if (route.view === 'history') return 'tasks';
    return 'library';
  }
  if (route.kind === 'miniapp' && !route.appId) return 'miniapps';
  return undefined;
}

function createInitialNavigationState(): NavigationStoreState {
  return {
    route: { kind: 'chat' },
    overlay: null,
    routeVersion: 0,
    panelVersion: 0,
    swarmNavVersion: 0,
    pendingComposerFocus: null,
    pendingOpenHistory: false,
    pendingTurnOver: null,
  };
}

export interface NavigationStore extends ExternalStore<NavigationStoreState> {
  navigate(
    route: Route,
    options?: { readonly bumpPanelVersion?: boolean },
  ): void;
  navigateChat(): void;
  openTasks(): void;
  openDrawer(view?: DrawerView): void;
  openBoardTab(tab: BoardTab): void;
  selectTask(taskId: string | null): void;
  openSwarm(options?: {
    readonly swarmId?: string;
    readonly tab?: SwarmPanelTab;
  }): void;
  openUsageDrawer(): void;
  openMiniAppList(): void;
  openMiniApp(appId: string): void;
  setMiniAppPreview(preview: boolean): void;
  openSettings(
    section?: SettingsSection,
    options?: { readonly advancedTab?: AdvancedSubTab },
  ): void;
  openHistory(): void;
  closePanel(): void;
  setOverlay(overlay: NavigationOverlay): void;
  requestComposerFocus(conversationKey: ConversationKey): PendingComposerFocus;
  consumeComposerFocus(id: number): void;
  consumeOpenHistory(): void;
  requestTurnOver(conversationKey: ConversationKey): PendingTurnOverRequest;
  consumeTurnOver(id: number): void;
}

export function createNavigationStore(): NavigationStore {
  const store = createExternalStore<NavigationStoreState>(
    createInitialNavigationState,
  );
  let nextFocusId = 0;
  let nextTurnOverId = 0;

  const setRoute = (
    route: Route,
    options?: {
      readonly bumpPanelVersion?: boolean;
      readonly bumpSwarmVersion?: boolean;
      readonly pendingOpenHistory?: boolean;
    },
  ) => {
    store.setState((prev) => ({
      ...prev,
      route,
      routeVersion: prev.routeVersion + 1,
      panelVersion:
        options?.bumpPanelVersion === false
          ? prev.panelVersion
          : prev.panelVersion + 1,
      swarmNavVersion: options?.bumpSwarmVersion
        ? prev.swarmNavVersion + 1
        : prev.swarmNavVersion,
      pendingOpenHistory:
        options?.pendingOpenHistory !== undefined
          ? options.pendingOpenHistory
          : prev.pendingOpenHistory,
    }));
  };

  return {
    ...store,

    navigate(route, options) {
      setRoute(route, options);
    },

    navigateChat() {
      setRoute({ kind: 'chat' });
    },

    openTasks() {
      setRoute({ kind: 'tasks', tab: 'tasks' });
    },

    openDrawer(view) {
      setRoute({ kind: 'drawer', view: view ?? 'library' });
    },

    openBoardTab(tab) {
      if (tab === 'tasks') {
        setRoute({ kind: 'tasks', tab: 'tasks' });
      } else if (tab === 'library') {
        setRoute({ kind: 'drawer', view: 'library' });
      } else {
        setRoute({ kind: 'miniapp' });
      }
    },

    selectTask(taskId) {
      store.setState((prev) => {
        if (prev.route.kind === 'tasks' && prev.route.tab !== 'swarm') {
          const nextRoute: Route = taskId
            ? { kind: 'tasks', tab: 'tasks', taskId }
            : { kind: 'tasks', tab: 'tasks' };
          return {
            ...prev,
            route: nextRoute,
            routeVersion: prev.routeVersion + 1,
            panelVersion: prev.panelVersion + 1,
          };
        }
        if (taskId) {
          return {
            ...prev,
            route: { kind: 'tasks', tab: 'tasks', taskId },
            routeVersion: prev.routeVersion + 1,
            panelVersion: prev.panelVersion + 1,
          };
        }
        return prev;
      });
    },

    openSwarm(options) {
      const currentAppId = getActiveAppId(store.getState().route);
      const nextRoute: Route = {
        kind: 'tasks',
        tab: 'swarm',
        ...(options?.swarmId ? { swarmId: options.swarmId } : {}),
        ...(options?.tab ? { swarmTab: options.tab } : {}),
        ...(currentAppId ? { returnAppId: currentAppId } : {}),
      };
      setRoute(nextRoute, { bumpPanelVersion: true, bumpSwarmVersion: true });
    },

    openUsageDrawer() {
      const currentAppId = getActiveAppId(store.getState().route);
      setRoute({
        kind: 'settings',
        section: 'look',
        ...(currentAppId ? { returnAppId: currentAppId } : {}),
      });
    },

    openMiniAppList() {
      setRoute({ kind: 'miniapp' });
    },

    openMiniApp(appId) {
      setRoute({ kind: 'miniapp', appId, preview: false });
    },

    setMiniAppPreview(preview) {
      store.setState((prev) => {
        if (prev.route.kind !== 'miniapp' || !prev.route.appId) return prev;
        if (Boolean(prev.route.preview) === preview) return prev;
        return {
          ...prev,
          route: { ...prev.route, preview },
        };
      });
    },

    openSettings(section, options) {
      const currentAppId = getActiveAppId(store.getState().route);
      setRoute({
        kind: 'settings',
        section: section ?? 'account',
        ...(options?.advancedTab ? { advancedTab: options.advancedTab } : {}),
        ...(currentAppId ? { returnAppId: currentAppId } : {}),
      });
    },

    openHistory() {
      const currentAppId = getActiveAppId(store.getState().route);
      setRoute(
        {
          kind: 'drawer',
          view: 'history',
          ...(currentAppId ? { returnAppId: currentAppId } : {}),
        },
        { bumpPanelVersion: true, pendingOpenHistory: true },
      );
    },

    closePanel() {
      const current = store.getState().route;
      if (current.kind === 'miniapp' && current.appId) {
        if (current.preview) {
          setRoute({ kind: 'miniapp', appId: current.appId, preview: false });
        } else {
          store.setState((prev) => ({
            ...prev,
            panelVersion: prev.panelVersion + 1,
          }));
        }
        return;
      }
      if (current.kind === 'chat') {
        store.setState((prev) => ({
          ...prev,
          panelVersion: prev.panelVersion + 1,
        }));
        return;
      }
      if (
        (current.kind === 'tasks' ||
          current.kind === 'drawer' ||
          current.kind === 'settings') &&
        current.returnAppId
      ) {
        setRoute({
          kind: 'miniapp',
          appId: current.returnAppId,
          preview: false,
        });
        return;
      }
      setRoute({ kind: 'chat' });
    },

    setOverlay(overlay) {
      store.setState((prev) =>
        prev.overlay === overlay ? prev : { ...prev, overlay },
      );
    },

    requestComposerFocus(conversationKey) {
      const req: PendingComposerFocus = {
        id: ++nextFocusId,
        conversationKey,
      };
      store.setState((prev) => ({
        ...prev,
        pendingComposerFocus: req,
      }));
      return req;
    },

    consumeComposerFocus(id) {
      store.setState((prev) =>
        prev.pendingComposerFocus?.id === id
          ? { ...prev, pendingComposerFocus: null }
          : prev,
      );
    },

    consumeOpenHistory() {
      store.setState((prev) =>
        prev.pendingOpenHistory ? { ...prev, pendingOpenHistory: false } : prev,
      );
    },

    requestTurnOver(conversationKey) {
      const req: PendingTurnOverRequest = {
        id: ++nextTurnOverId,
        conversationKey,
      };
      store.setState((prev) => ({
        ...prev,
        pendingTurnOver: req,
      }));
      return req;
    },

    consumeTurnOver(id) {
      store.setState((prev) =>
        prev.pendingTurnOver?.id === id
          ? { ...prev, pendingTurnOver: null }
          : prev,
      );
    },
  };
}
