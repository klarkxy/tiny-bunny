import type {
  BunnyBridge,
  PreferencesPatch,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { createLatestRequestGuard } from '../hooks/useLatestRequest';
import { formatUserFacingError } from '../lib/copy';
import type { ConversationStore } from './conversation-store';
import { createExternalStore, type ExternalStore } from './create-store';
import type { ShellStore } from './shell-store';

export interface AccountStoreState {
  readonly savingSettings: boolean;
  readonly lastSyncedAt: number | null;
}

export interface AccountStore extends ExternalStore<AccountStoreState> {
  refreshSegmentProjectIds(bridge: BunnyBridge, shellStore: ShellStore): void;
  refreshSettings(
    bridge: BunnyBridge,
    shellStore: ShellStore,
  ): Promise<SettingsData | undefined>;
  updateSettings(
    bridge: BunnyBridge,
    shellStore: ShellStore,
    conversationStore: ConversationStore,
    change: SettingsChange,
    onNotify?: (message: string) => void,
  ): Promise<boolean>;
  updatePreferences(
    bridge: BunnyBridge,
    shellStore: ShellStore,
    conversationStore: ConversationStore,
    patch: PreferencesPatch,
    onNotify?: (message: string) => void,
  ): Promise<boolean>;
  dispose(): void;
}

export function createAccountStore(): AccountStore {
  const store = createExternalStore<AccountStoreState>(() => ({
    savingSettings: false,
    lastSyncedAt: null,
  }));

  const settingsReadGuard = createLatestRequestGuard();
  const settingsWriteGuard = createLatestRequestGuard();
  const segmentProjectSyncGuard = createLatestRequestGuard();
  let inFlightWrites = 0;
  let needsReconcile = false;
  let preferencesWriteChain: Promise<boolean> = Promise.resolve(true);

  const refreshSegmentProjectIds = (
    bridge: BunnyBridge,
    shellStore: ShellStore,
  ) => {
    const token = segmentProjectSyncGuard.next();
    void bridge
      .getSnapshot()
      .then((snap) => {
        if (!token.isCurrent()) return;
        shellStore.mergeProjectIdsFromSnapshot(snap.state);
      })
      .catch(() => undefined);
  };

  const refreshSettings = async (
    bridge: BunnyBridge,
    shellStore: ShellStore,
  ): Promise<SettingsData | undefined> => {
    const readToken = settingsReadGuard.next();
    const startWriteId = settingsWriteGuard.currentId();
    try {
      const updated = await bridge.getSettings();
      if (
        readToken.isCurrent() &&
        settingsWriteGuard.isCurrent(startWriteId) &&
        inFlightWrites === 0
      ) {
        shellStore.updateSettings(updated);
        store.setState((prev) => ({ ...prev, lastSyncedAt: Date.now() }));
      } else if (inFlightWrites > 0) {
        needsReconcile = true;
      }
      refreshSegmentProjectIds(bridge, shellStore);
      return updated;
    } catch {
      return undefined;
    }
  };

  const updateSettings = async (
    bridge: BunnyBridge,
    shellStore: ShellStore,
    conversationStore: ConversationStore,
    change: SettingsChange,
    onNotify?: (message: string) => void,
  ): Promise<boolean> => {
    const writeToken = settingsWriteGuard.next();
    settingsReadGuard.invalidate();
    inFlightWrites += 1;
    store.setState((prev) =>
      prev.savingSettings ? prev : { ...prev, savingSettings: true },
    );
    try {
      const updated = await bridge.updateSettings(change);
      if (writeToken.isCurrent()) {
        settingsReadGuard.invalidate();
        shellStore.updateSettings(updated);
        store.setState((prev) => ({ ...prev, lastSyncedAt: Date.now() }));
      } else {
        needsReconcile = true;
      }
      if (change.kind === 'revoke-folder') {
        conversationStore.revokeFolderAcrossAll(change.folderId);
      }
      return true;
    } catch (err) {
      needsReconcile = true;
      onNotify?.(formatUserFacingError(err, '保存设置失败'));
      return false;
    } finally {
      inFlightWrites = Math.max(0, inFlightWrites - 1);
      if (inFlightWrites === 0) {
        store.setState((prev) =>
          prev.savingSettings ? { ...prev, savingSettings: false } : prev,
        );
      }
      if (needsReconcile && inFlightWrites === 0) {
        needsReconcile = false;
        void refreshSettings(bridge, shellStore);
      }
    }
  };

  const updatePreferences = (
    bridge: BunnyBridge,
    shellStore: ShellStore,
    conversationStore: ConversationStore,
    patch: PreferencesPatch,
    onNotify?: (message: string) => void,
  ): Promise<boolean> => {
    const next = preferencesWriteChain
      .catch(() => false)
      .then(async () => {
        const latestPrefs = shellStore.getState().shell.settings.preferences;
        // A concurrent settings write can leave the local palette stale.
        // Only an explicit palette edit should replace the saved colors.
        const { palette, theme, keepInTray } = patch;
        return updateSettings(
          bridge,
          shellStore,
          conversationStore,
          {
            kind: 'preferences',
            preferences:
              palette && theme === undefined && keepInTray === undefined
                ? { palette }
                : {
                    theme: theme ?? latestPrefs.theme,
                    keepInTray: keepInTray ?? latestPrefs.keepInTray,
                    ...(palette && { palette }),
                  },
          },
          onNotify,
        );
      });
    preferencesWriteChain = next;
    return next;
  };

  return {
    ...store,
    refreshSegmentProjectIds,
    refreshSettings,
    updateSettings,
    updatePreferences,
    dispose() {
      settingsReadGuard.invalidate();
      settingsWriteGuard.invalidate();
      segmentProjectSyncGuard.invalidate();
    },
  };
}
