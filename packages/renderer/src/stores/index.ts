import type {
  BunnyBridge,
  ConversationDraft,
} from '@tiny-bunny/shared-contract';
import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
} from 'react';
import {
  type AccountStore,
  type AccountStoreState,
  createAccountStore,
} from './account-store';
import {
  type ConversationStore,
  type ConversationStoreState,
  createConversationStore,
} from './conversation-store';
import { useExternalStore } from './create-store';
import { connectDrafts } from './draft-persistence';
import {
  createExtensionsStore,
  type ExtensionsStore,
  type ExtensionsStoreState,
} from './extensions-store';
import {
  createHistoryStore,
  type HistoryStore,
  type HistoryStoreState,
} from './history-store';
import {
  createNavigationStore,
  type NavigationStore,
  type NavigationStoreState,
} from './navigation-store';
import {
  createShellStore,
  type ShellStore,
  type ShellStoreState,
} from './shell-store';
import {
  createSwarmStore,
  type SwarmStore,
  type SwarmStoreState,
} from './swarm-store';
import {
  createWorkersStore,
  type WorkersStore,
  type WorkersStoreState,
} from './workers-store';

export interface AppStores {
  readonly shell: ShellStore;
  readonly conversation: ConversationStore;
  readonly navigation: NavigationStore;
  readonly history: HistoryStore;
  readonly swarm: SwarmStore;
  readonly workers: WorkersStore;
  readonly extensions: ExtensionsStore;
  readonly account: AccountStore;
  dispose(): void;
}

export function createAppStores(
  drafts?: BunnyBridge['drafts'],
  initialDrafts: readonly ConversationDraft[] = [],
): AppStores {
  const shell = createShellStore();
  const conversation = createConversationStore();
  const stopDrafts =
    drafts && connectDrafts(conversation, drafts, initialDrafts);
  const navigation = createNavigationStore();
  const history = createHistoryStore();
  const swarm = createSwarmStore();
  const workers = createWorkersStore();
  const extensions = createExtensionsStore();
  const account = createAccountStore();

  return {
    shell,
    conversation,
    navigation,
    history,
    swarm,
    workers,
    extensions,
    account,
    dispose() {
      stopDrafts?.();
      history.dispose();
      swarm.dispose();
      account.dispose();
    },
  };
}

const StoresContext = createContext<AppStores | null>(null);

export interface StoresProviderProps {
  readonly stores: AppStores;
  readonly children: ReactNode;
}

export function StoresProvider({ stores, children }: StoresProviderProps) {
  return createElement(StoresContext.Provider, { value: stores }, children);
}

export function useOptionalAppStores(): AppStores | null {
  return useContext(StoresContext);
}

export function useAppStores(): AppStores {
  const ctx = useContext(StoresContext);
  if (!ctx) {
    throw new Error('useAppStores() must be called inside <StoresProvider>.');
  }
  return ctx;
}

export function useShellStore<T>(selector: (state: ShellStoreState) => T): T {
  const { shell } = useAppStores();
  return useExternalStore(shell, selector);
}

export function useConversationStore<T>(
  selector: (state: ConversationStoreState) => T,
): T {
  const { conversation } = useAppStores();
  return useExternalStore(conversation, selector);
}

export function useNavigationStore<T>(
  selector: (state: NavigationStoreState) => T,
): T {
  const { navigation } = useAppStores();
  return useExternalStore(navigation, selector);
}

export function useHistoryStore<T>(
  selector: (state: HistoryStoreState) => T,
): T {
  const { history } = useAppStores();
  return useExternalStore(history, selector);
}

export function useSwarmStore<T>(selector: (state: SwarmStoreState) => T): T {
  const { swarm } = useAppStores();
  return useExternalStore(swarm, selector);
}

export function useWorkersStore<T>(
  selector: (state: WorkersStoreState) => T,
): T {
  const { workers } = useAppStores();
  return useExternalStore(workers, selector);
}

export function useExtensionsStore<T>(
  selector: (state: ExtensionsStoreState) => T,
): T {
  const { extensions } = useAppStores();
  return useExternalStore(extensions, selector);
}

export function useAccountStore<T>(
  selector: (state: AccountStoreState) => T,
): T {
  const { account } = useAppStores();
  return useExternalStore(account, selector);
}

export * from './account-store';
export * from './conversation-store';
export * from './create-store';
export * from './extensions-store';
export * from './history-store';
export * from './navigation-store';
export * from './shell-store';
export * from './swarm-store';
export * from './workers-store';
