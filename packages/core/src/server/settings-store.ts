import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { FolderGrantInput } from '@tiny-bunny/core-contract';
import type {
  Connection,
  FolderGrant,
  ModelSettings,
  ProviderStatus,
  Settings,
  SettingsChange,
} from '@tiny-bunny/shared-contract';

import { HttpError } from './validation.js';

interface PrivateSecretsFile {
  apiKeys: Record<string, string>;
  removedEnvProviders: string[];
  folderPaths: Record<string, string>;
}

interface StoredSettingsFile {
  models: {
    roles: ModelSettings;
    providers: Array<{ id: string; name: string; models: string[] }>;
  };
  connections: Connection[];
  files: {
    folders: FolderGrant[];
  };
  preferences: {
    theme: Settings['preferences']['theme'];
    keepInTray: boolean;
  };
}

const DEFAULT_PROVIDERS: ReadonlyArray<{ id: string; name: string; models: readonly string[] }> = [
  {
    id: 'minimax',
    name: 'MiniMax',
    models: ['MiniMax-M2.7', 'MiniMax-M2.5', 'MiniMax-M2.1'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    models: ['gpt-5', 'gpt-5-mini'],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    models: ['claude-sonnet-4-6', 'claude-opus-4-6'],
  },
];

function createDefaultStoredSettings(): StoredSettingsFile {
  return {
    models: {
      roles: {
        bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
        detail: { inheritWorker: true },
      },
      providers: DEFAULT_PROVIDERS.map((p) => ({
        id: p.id,
        name: p.name,
        models: [...p.models],
      })),
    },
    connections: [],
    files: {
      folders: [],
    },
    preferences: {
      theme: 'system',
      keepInTray: true,
    },
  };
}

function writeJsonAtomic(filePath: string, data: unknown, mode?: number): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, payload, { encoding: 'utf8', ...(mode ? { mode } : {}) });
    let lastError: unknown;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        renameSync(tempPath, filePath);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (attempt < 5 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          const until = Date.now() + 20 * attempt;
          while (Date.now() < until) {
            // brief backoff for Windows file lock
          }
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

export class SettingsStore {
  readonly settingsPath: string;
  readonly secretsPath: string;
  private stored: StoredSettingsFile;
  private secrets: PrivateSecretsFile;

  constructor(dataDir: string) {
    this.settingsPath = path.join(dataDir, 'settings.json');
    this.secretsPath = path.join(dataDir, 'private-secrets.json');
    this.stored = this.loadSettings();
    this.secrets = this.loadSecrets();
  }

  private loadSettings(): StoredSettingsFile {
    const fallback = createDefaultStoredSettings();
    if (!existsSync(this.settingsPath)) {
      return fallback;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Partial<StoredSettingsFile>;
      const roles = parsed.models?.roles ?? fallback.models.roles;
      const providers = Array.isArray(parsed.models?.providers) && parsed.models.providers.length > 0
        ? parsed.models.providers.map((p) => ({
            id: String(p.id),
            name: String(p.name),
            models: Array.isArray(p.models) ? p.models.map(String) : [],
          }))
        : fallback.models.providers;
      const connections: Connection[] = Array.isArray(parsed.connections)
        ? parsed.connections.map((c) => ({
            id: String(c.id),
            kind: c.kind === 'plugin' ? 'plugin' : 'miniapp',
            name: String(c.name),
            enabled: Boolean(c.enabled),
            state:
              c.state === 'connected' || c.state === 'disconnected' || c.state === 'needs-attention'
                ? c.state
                : c.enabled
                  ? 'connected'
                  : 'disconnected',
          }))
        : [];
      const folders: FolderGrant[] = Array.isArray(parsed.files?.folders)
        ? parsed.files.folders
            .filter((f) => f && typeof f === 'object' && f.folder && typeof f.folder.id === 'string')
            .map((f) => ({
              folder: {
                id: String(f.folder.id),
                name: String(f.folder.name),
                kind: f.folder.kind === 'repository' ? 'repository' : 'folder',
              },
              access: f.access === 'read-write' ? 'read-write' : 'read',
              grantedAt: typeof f.grantedAt === 'string' ? f.grantedAt : new Date().toISOString(),
            }))
        : [];
      const rawTheme = parsed.preferences?.theme;
      const theme: Settings['preferences']['theme'] =
        rawTheme === 'light' || rawTheme === 'dark' || rawTheme === 'system' ? rawTheme : 'system';
      const keepInTray =
        typeof parsed.preferences?.keepInTray === 'boolean' ? parsed.preferences.keepInTray : true;

      return {
        models: { roles, providers },
        connections,
        files: { folders },
        preferences: { theme, keepInTray },
      };
    } catch {
      return fallback;
    }
  }

  private loadSecrets(): PrivateSecretsFile {
    const empty: PrivateSecretsFile = {
      apiKeys: {},
      removedEnvProviders: [],
      folderPaths: {},
    };
    if (!existsSync(this.secretsPath)) return empty;
    try {
      const parsed = JSON.parse(readFileSync(this.secretsPath, 'utf8')) as Partial<PrivateSecretsFile>;
      return {
        apiKeys:
          parsed.apiKeys && typeof parsed.apiKeys === 'object' && !Array.isArray(parsed.apiKeys)
            ? Object.fromEntries(
                Object.entries(parsed.apiKeys).filter(
                  ([, v]) => typeof v === 'string' && v.trim().length > 0,
                ),
              )
            : {},
        removedEnvProviders: Array.isArray(parsed.removedEnvProviders)
          ? parsed.removedEnvProviders.map(String)
          : [],
        folderPaths:
          parsed.folderPaths &&
          typeof parsed.folderPaths === 'object' &&
          !Array.isArray(parsed.folderPaths)
            ? Object.fromEntries(
                Object.entries(parsed.folderPaths).filter(
                  ([, v]) => typeof v === 'string' && v.trim().length > 0,
                ),
              )
            : {},
      };
    } catch {
      return empty;
    }
  }

  private persistSettings(): void {
    writeJsonAtomic(this.settingsPath, this.stored);
  }

  private persistSecrets(): void {
    writeJsonAtomic(this.secretsPath, this.secrets, 0o600);
  }

  private hasEnvApiKey(providerId: string): boolean {
    if (this.secrets.removedEnvProviders.includes(providerId)) return false;
    if (providerId === 'minimax') return Boolean(process.env.MINIMAX_API_KEY?.trim());
    if (providerId === 'openai') return Boolean(process.env.OPENAI_API_KEY?.trim());
    if (providerId === 'anthropic') return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
    return false;
  }

  /**
   * Core-internal lookup for BYOK / environment API keys. Never expose to Renderer or events.
   */
  getApiKey(providerId: string): string | undefined {
    const storedKey = this.secrets.apiKeys[providerId]?.trim();
    if (storedKey) return storedKey;
    if (this.secrets.removedEnvProviders.includes(providerId)) return undefined;
    if (providerId === 'minimax') return process.env.MINIMAX_API_KEY?.trim() || undefined;
    if (providerId === 'openai') return process.env.OPENAI_API_KEY?.trim() || undefined;
    if (providerId === 'anthropic') return process.env.ANTHROPIC_API_KEY?.trim() || undefined;
    return undefined;
  }

  /**
   * Core-internal lookup for canonical host-resolved folder paths. Never expose to Renderer.
   */
  getFolderPath(folderId: string): string | undefined {
    return this.secrets.folderPaths[folderId];
  }

  /**
   * Returns Renderer-safe Settings snapshot with all hard invariants enforced.
   */
  getSettings(): Settings {
    const providers: ProviderStatus[] = this.stored.models.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      keyConfigured: Boolean(this.secrets.apiKeys[provider.id]) || this.hasEnvApiKey(provider.id),
      models: [...provider.models],
    }));

    return {
      models: {
        roles: {
          bunny: { ...this.stored.models.roles.bunny },
          planner: { ...this.stored.models.roles.planner },
          worker: { ...this.stored.models.roles.worker },
          detail: this.stored.models.roles.detail.inheritWorker
            ? { inheritWorker: true }
            : {
                inheritWorker: false,
                model: { ...this.stored.models.roles.detail.model },
              },
        },
        providers,
      },
      connections: this.stored.connections.map((c) => ({ ...c })),
      files: {
        folders: this.stored.files.folders.map((grant) => ({
          folder: { ...grant.folder },
          access: grant.access,
          grantedAt: grant.grantedAt,
        })),
        confirmOriginalChanges: true,
        isolateRepositories: true,
      },
      preferences: {
        theme: this.stored.preferences.theme,
        keepInTray: this.stored.preferences.keepInTray,
        history: { searchable: true, content: 'user-and-final' },
        telemetry: false,
      },
    };
  }

  syncConnection(connection: Connection): void {
    const index = this.stored.connections.findIndex((item) => item.id === connection.id);
    if (index >= 0) {
      const existing = this.stored.connections[index];
      this.stored.connections[index] = {
        ...connection,
        enabled: existing.enabled,
        state: existing.enabled ? connection.state : 'disconnected',
      };
    } else {
      this.stored.connections.push({ ...connection });
    }
    this.persistSettings();
  }

  applyChange(change: SettingsChange): Settings {
    switch (change.kind) {
      case 'models': {
        this.stored.models.roles = {
          bunny: { ...change.roles.bunny },
          planner: { ...change.roles.planner },
          worker: { ...change.roles.worker },
          detail: change.roles.detail.inheritWorker
            ? { inheritWorker: true }
            : { inheritWorker: false, model: { ...change.roles.detail.model } },
        };
        this.persistSettings();
        return this.getSettings();
      }
      case 'set-key': {
        this.secrets.apiKeys[change.providerId] = change.value;
        this.secrets.removedEnvProviders = this.secrets.removedEnvProviders.filter(
          (id) => id !== change.providerId,
        );
        if (!this.stored.models.providers.some((p) => p.id === change.providerId)) {
          this.stored.models.providers.push({
            id: change.providerId,
            name: change.providerId,
            models: [],
          });
          this.persistSettings();
        }
        this.persistSecrets();
        return this.getSettings();
      }
      case 'remove-key': {
        delete this.secrets.apiKeys[change.providerId];
        if (!this.secrets.removedEnvProviders.includes(change.providerId)) {
          this.secrets.removedEnvProviders.push(change.providerId);
        }
        this.persistSecrets();
        return this.getSettings();
      }
      case 'connection': {
        const idx = this.stored.connections.findIndex((c) => c.id === change.id);
        if (idx < 0) {
          throw new HttpError(404, 'NOT_FOUND', `Connection "${change.id}" was not found.`);
        }
        this.stored.connections[idx] = {
          ...this.stored.connections[idx],
          enabled: change.enabled,
          state: change.enabled ? 'connected' : 'disconnected',
        };
        this.persistSettings();
        return this.getSettings();
      }
      case 'grant-folder': {
        const now = new Date().toISOString();
        const existingIdx = this.stored.files.folders.findIndex(
          (item) => item.folder.id === change.folder.id,
        );
        const nextGrant: FolderGrant = {
          folder: { ...change.folder },
          access: change.access,
          grantedAt: now,
        };
        if (existingIdx >= 0) {
          this.stored.files.folders[existingIdx] = nextGrant;
        } else {
          this.stored.files.folders.push(nextGrant);
        }
        this.persistSettings();
        return this.getSettings();
      }
      case 'revoke-folder': {
        this.stored.files.folders = this.stored.files.folders.filter(
          (item) => item.folder.id !== change.folderId,
        );
        delete this.secrets.folderPaths[change.folderId];
        this.persistSettings();
        this.persistSecrets();
        return this.getSettings();
      }
      case 'preferences': {
        this.stored.preferences = {
          theme: change.preferences.theme,
          keepInTray: change.preferences.keepInTray,
        };
        this.persistSettings();
        return this.getSettings();
      }
    }
  }

  /**
   * Handles `POST /v1/folders/grants` from Electron Main with canonical host-resolved path.
   * `grantedAt` is always generated by Core; canonical path stays in private storage only.
   */
  grantHostFolder(input: FolderGrantInput): Settings {
    this.secrets.folderPaths[input.folder.id] = input.path;
    this.persistSecrets();

    const now = new Date().toISOString();
    const nextGrant: FolderGrant = {
      folder: { ...input.folder },
      access: input.access,
      grantedAt: now,
    };
    const existingIdx = this.stored.files.folders.findIndex(
      (item) => item.folder.id === input.folder.id,
    );
    if (existingIdx >= 0) {
      this.stored.files.folders[existingIdx] = nextGrant;
    } else {
      this.stored.files.folders.push(nextGrant);
    }
    this.persistSettings();
    return this.getSettings();
  }
}
