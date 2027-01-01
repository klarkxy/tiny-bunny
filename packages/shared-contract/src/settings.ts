import type { FolderRef, Timestamp } from './conversation.js';
import type { WorkerSettings } from './workers.js';

export interface ModelRef {
  providerId: string;
  modelId: string;
}
export interface ModelSettings {
  bunny: ModelRef;
  planner: ModelRef;
  worker: ModelRef;
  detail: { inheritWorker: true } | { inheritWorker: false; model: ModelRef };
}
export interface ProviderStatus {
  id: string;
  name: string;
  keyConfigured: boolean;
  models: readonly string[];
  baseUrl?: string;
  supportsCustomEndpoint?: boolean;
}
export interface Connection {
  id: string;
  kind: 'miniapp' | 'plugin';
  name: string;
  enabled: boolean;
  state: 'connected' | 'disconnected' | 'needs-attention';
  /** Optional ownership hint: `'plugin'` entries are read-only projections managed by CliExtensionsService. */
  managedBy?: 'plugin' | 'standalone';
}
export interface FolderGrant {
  folder: FolderRef;
  access: 'read' | 'read-write';
  /** Assigned by Core when a grant is accepted; callers must not supply it. */
  grantedAt: Timestamp;
}
/** Accent and background retain the custom colors while a preset is active. */
export interface ColorPalette {
  preset: 'slate' | 'ocean' | 'forest' | 'plum' | 'sand' | 'custom';
  accent: string;
  background: string;
}

export interface Settings {
  models: {
    roles: ModelSettings;
    providers: readonly ProviderStatus[];
    /** Runnable catalog default used when a saved role is unavailable. */
    readonly fallbackModel?: ModelRef;
  };
  connections: readonly Connection[];
  files: {
    folders: readonly FolderGrant[];
    confirmOriginalChanges: true;
    isolateRepositories: true;
  };
  preferences: {
    theme: 'system' | 'light' | 'dark';
    keepInTray: boolean;
    palette?: ColorPalette;
    history: { searchable: true; content: 'user-and-final' };
    telemetry: false;
  };
  /** Optional Unified Worker routing, profiles, and 8-dim concurrency configuration. */
  workers?: WorkerSettings;
}

export type WritablePreferences = Pick<
  Settings['preferences'],
  'theme' | 'keepInTray' | 'palette'
>;
export type PreferencesPatch = Partial<WritablePreferences>;

/**
 * Host-owned settings updates. Model credentials and 4-protocol custom endpoints are managed
 * exclusively by `CliAccountBridge`; plugin enable/disable is managed exclusively by
 * `CliExtensionsBridge`.
 */
export type SettingsChange =
  | { kind: 'models'; roles: ModelSettings }
  | { kind: 'connection'; id: string; enabled: boolean }
  | { kind: 'grant-folder'; folder: FolderRef; access: FolderGrant['access'] }
  | { kind: 'revoke-folder'; folderId: string }
  | {
      kind: 'preferences';
      preferences:
        | WritablePreferences
        | { palette: ColorPalette; theme?: never; keepInTray?: never };
    }
  | { kind: 'workers'; workers: WorkerSettings };
