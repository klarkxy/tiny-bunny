import type { FolderRef, Timestamp } from './conversation.js';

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
}
export interface FolderGrant {
  folder: FolderRef;
  access: 'read' | 'read-write';
  /** Assigned by Core when a grant is accepted; callers must not supply it. */
  grantedAt: Timestamp;
}
export interface Settings {
  models: { roles: ModelSettings; providers: readonly ProviderStatus[] };
  connections: readonly Connection[];
  files: {
    folders: readonly FolderGrant[];
    confirmOriginalChanges: true;
    isolateRepositories: true;
  };
  preferences: {
    theme: 'system' | 'light' | 'dark';
    keepInTray: boolean;
    history: { searchable: true; content: 'user-and-final' };
    telemetry: false;
  };
}

/** A new BYOK value is write-only. Do not echo it into settings, events or history. */
export type SettingsChange =
  | { kind: 'models'; roles: ModelSettings }
  | { kind: 'set-key'; providerId: string; value: string }
  | { kind: 'remove-key'; providerId: string }
  | {
      kind: 'configure-provider';
      providerId: string;
      baseUrl?: string;
      models?: readonly string[];
    }
  | { kind: 'connection'; id: string; enabled: boolean }
  | { kind: 'grant-folder'; folder: FolderRef; access: FolderGrant['access'] }
  | { kind: 'revoke-folder'; folderId: string }
  | {
      kind: 'preferences';
      preferences: Pick<Settings['preferences'], 'theme' | 'keepInTray'>;
    };
