import type {
  BunnyBridge,
  CliAccountBridge,
  CliBridgesBridge,
  CliChatBridge,
  CliExtensionsBridge,
  CliSecurityBridge,
  FolderRef,
} from '@tiny-bunny/shared-contract';
import { createContext, type ReactNode, useContext, useMemo } from 'react';
import type { WorkersBridgeSlice } from '../components/WorkersConfigPanel';
import type { LayoutMode } from '../stores/navigation-store';

export interface BunnyShellHost {
  setLayoutMode(mode: LayoutMode): void;
  resolveDroppedFiles(files: readonly File[]): Promise<readonly FolderRef[]>;
}

interface BridgeContextValue {
  readonly bridge: BunnyBridge;
  readonly shellHost?: BunnyShellHost;
}

const BridgeContext = createContext<BridgeContextValue | null>(null);

export interface BridgeProviderProps {
  readonly bridge: BunnyBridge;
  readonly shellHost?: BunnyShellHost;
  readonly children: ReactNode;
}

export function BridgeProvider({
  bridge,
  shellHost,
  children,
}: BridgeProviderProps) {
  const value = useMemo<BridgeContextValue>(
    () => ({ bridge, ...(shellHost ? { shellHost } : {}) }),
    [bridge, shellHost],
  );
  return (
    <BridgeContext.Provider value={value}>{children}</BridgeContext.Provider>
  );
}

export function useOptionalBridge(): BunnyBridge | undefined {
  return useContext(BridgeContext)?.bridge;
}

export function useBridge(): BunnyBridge {
  const ctx = useContext(BridgeContext);
  if (!ctx) {
    throw new Error('useBridge() must be called inside <BridgeProvider>.');
  }
  return ctx.bridge;
}

export function useShellHost(): BunnyShellHost | undefined {
  return useContext(BridgeContext)?.shellHost;
}

export function useCliChatBridge(
  override?: CliChatBridge,
): CliChatBridge | undefined {
  const bridge = useOptionalBridge();
  return override ?? bridge?.cliChat;
}

export function useCliAccountBridge(
  override?: CliAccountBridge,
): CliAccountBridge | undefined {
  const bridge = useOptionalBridge();
  return override ?? bridge?.cliAccount;
}

export function useCliSecurityBridge(
  override?: CliSecurityBridge,
): CliSecurityBridge | undefined {
  const bridge = useOptionalBridge();
  return override ?? bridge?.cliSecurity;
}

export function useCliExtensionsBridge(
  override?: CliExtensionsBridge,
): CliExtensionsBridge | undefined {
  const bridge = useOptionalBridge();
  return override ?? bridge?.cliExtensions;
}

export function useCliBridgesBridge(
  override?: CliBridgesBridge,
): CliBridgesBridge | undefined {
  const bridge = useOptionalBridge();
  return override ?? bridge?.cliBridges;
}

export function useWorkersBridge(
  override?: WorkersBridgeSlice,
): WorkersBridgeSlice | undefined {
  const bridge = useOptionalBridge();
  return override ?? bridge;
}
