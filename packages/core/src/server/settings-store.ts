import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  type FolderGrantInput,
  isColorPalette,
} from '@tiny-bunny/core-contract';
import type {
  Connection,
  FolderGrant,
  ModelRef,
  ModelSettings,
  Settings,
  SettingsChange,
  WorkerSettings,
  WritablePreferences,
} from '@tiny-bunny/shared-contract';
import { writeJsonAtomic } from '../fs/atomic-write.js';
import {
  createDefaultWorkerSettings,
  sanitizeStoredWorkerSettings,
  validateWorkerSettings,
} from '../workers/defaults.js';
import { HttpError } from './validation.js';

const FORBIDDEN_RECORD_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

function getOwnNonEmptyString(
  record: Readonly<Record<string, string>>,
  key: string,
): string | undefined {
  if (FORBIDDEN_RECORD_KEYS.has(key) || !Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeModelProviderId(providerId: string): string {
  const trimmed = providerId.trim();
  return trimmed === 'minimax_api' ? 'minimax' : trimmed;
}

function normalizeModelRef(ref: ModelRef): ModelRef {
  return {
    providerId: normalizeModelProviderId(ref.providerId),
    modelId: ref.modelId.trim(),
  };
}

function normalizeModelRoles(roles: ModelSettings): ModelSettings {
  return {
    bunny: normalizeModelRef(roles.bunny),
    planner: normalizeModelRef(roles.planner),
    worker: normalizeModelRef(roles.worker),
    detail: roles.detail.inheritWorker
      ? { inheritWorker: true }
      : { inheritWorker: false, model: normalizeModelRef(roles.detail.model) },
  };
}

function sanitizeStoredModelRef(raw: unknown, fallback: ModelRef): ModelRef {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return normalizeModelRef(fallback);
  const rec = raw as { providerId?: unknown; modelId?: unknown };
  const providerId =
    typeof rec.providerId === 'string'
      ? normalizeModelProviderId(rec.providerId)
      : '';
  const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : '';
  if (!providerId || !modelId) return normalizeModelRef(fallback);
  return { providerId, modelId };
}

function sanitizeStoredModelRoles(
  raw: unknown,
  fallback: ModelSettings,
): ModelSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      bunny: { ...fallback.bunny },
      planner: { ...fallback.planner },
      worker: { ...fallback.worker },
      detail: fallback.detail.inheritWorker
        ? { inheritWorker: true }
        : { inheritWorker: false, model: { ...fallback.detail.model } },
    };
  }
  const rec = raw as {
    bunny?: unknown;
    planner?: unknown;
    worker?: unknown;
    detail?: unknown;
  };
  const detailRaw = rec.detail;
  let detail: ModelSettings['detail'] = { inheritWorker: true };
  if (detailRaw && typeof detailRaw === 'object' && !Array.isArray(detailRaw)) {
    const detailRec = detailRaw as { inheritWorker?: unknown; model?: unknown };
    if (detailRec.inheritWorker === false) {
      const model = sanitizeStoredModelRef(detailRec.model, fallback.worker);
      detail = { inheritWorker: false, model };
    }
  }
  return {
    bunny: sanitizeStoredModelRef(rec.bunny, fallback.bunny),
    planner: sanitizeStoredModelRef(rec.planner, fallback.planner),
    worker: sanitizeStoredModelRef(rec.worker, fallback.worker),
    detail,
  };
}

/**
 * Private host metadata stored alongside `settings.json`.
 * Never stores model API keys or legacy provider secrets — model credentials live exclusively
 * in native runtime configuration (`config.yaml` / OAuth credential stores / env references).
 */
interface PrivateHostMetadataFile {
  folderPaths: Record<string, string>;
  folderGrantGenerations: Record<string, number>;
}

interface StoredSettingsFile {
  models: {
    roles: ModelSettings;
  };
  /** Standalone non-plugin connections only; installed plugins live in `CliExtensionsService`. */
  connections: Connection[];
  files: {
    folders: FolderGrant[];
  };
  preferences: WritablePreferences;
  workers: WorkerSettings;
}

function createDefaultStoredSettings(): StoredSettingsFile {
  return {
    models: {
      roles: {
        bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
        detail: { inheritWorker: true },
      },
    },
    connections: [],
    files: {
      folders: [],
    },
    preferences: {
      theme: 'system',
      keepInTray: true,
    },
    workers: createDefaultWorkerSettings(),
  };
}

export class SettingsStore {
  readonly settingsPath: string;
  readonly secretsPath: string;
  private stored: StoredSettingsFile;
  private secrets: PrivateHostMetadataFile;
  private settingsLoadFailed = false;
  private pendingPersist = false;
  private onSettingsReloaded?: (settings: Settings) => void;

  constructor(dataDir: string) {
    this.settingsPath = path.join(dataDir, 'settings.json');
    this.secretsPath = path.join(dataDir, 'private-secrets.json');
    this.stored = this.loadSettings();
    this.secrets = this.loadSecrets();
  }

  setOnSettingsReloaded(listener: (settings: Settings) => void): void {
    this.onSettingsReloaded = listener;
  }

  /**
   * Returns true when the folder grant snapshot reflects a confirmed load of `settings.json`
   * (either read cleanly or absent on first boot). Returns false if `settings.json` existed
   * but failed to read/parse so callers never mistake load failure for revoked folder grants.
   */
  isFolderGrantsSnapshotConfirmed(): boolean {
    return !this.settingsLoadFailed;
  }

  private loadSettings(): StoredSettingsFile {
    const fallback = createDefaultStoredSettings();
    if (!existsSync(this.settingsPath)) {
      this.settingsLoadFailed = false;
      return fallback;
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.settingsPath, 'utf8'),
      ) as Partial<StoredSettingsFile>;
      const roles = sanitizeStoredModelRoles(
        parsed.models?.roles,
        fallback.models.roles,
      );
      const connections: Connection[] = Array.isArray(parsed.connections)
        ? parsed.connections
            .filter(
              (c) =>
                c &&
                typeof c === 'object' &&
                typeof c.id === 'string' &&
                c.id.trim().length > 0,
            )
            .map((c) => ({
              id: String(c.id).trim(),
              kind: c.kind === 'plugin' ? 'plugin' : 'miniapp',
              name:
                typeof c.name === 'string' && c.name.trim()
                  ? c.name.trim()
                  : String(c.id).trim(),
              enabled: Boolean(c.enabled),
              state:
                c.state === 'connected' ||
                c.state === 'disconnected' ||
                c.state === 'needs-attention'
                  ? c.state
                  : c.enabled
                    ? 'connected'
                    : 'disconnected',
            }))
        : [];
      const folders: FolderGrant[] = Array.isArray(parsed.files?.folders)
        ? parsed.files.folders
            .filter(
              (f) =>
                f &&
                typeof f === 'object' &&
                f.folder &&
                typeof f.folder.id === 'string',
            )
            .map((f) => ({
              folder: {
                id: String(f.folder.id),
                name: String(f.folder.name),
                kind: f.folder.kind === 'repository' ? 'repository' : 'folder',
              },
              access: f.access === 'read-write' ? 'read-write' : 'read',
              grantedAt:
                typeof f.grantedAt === 'string'
                  ? f.grantedAt
                  : new Date().toISOString(),
            }))
        : [];
      const rawTheme = parsed.preferences?.theme;
      const theme: Settings['preferences']['theme'] =
        rawTheme === 'light' || rawTheme === 'dark' || rawTheme === 'system'
          ? rawTheme
          : 'system';
      const keepInTray =
        typeof parsed.preferences?.keepInTray === 'boolean'
          ? parsed.preferences.keepInTray
          : true;
      const workers = sanitizeStoredWorkerSettings(parsed.workers);

      this.settingsLoadFailed = false;
      return {
        models: { roles },
        connections,
        files: { folders },
        preferences: {
          theme,
          keepInTray,
          ...(isColorPalette(parsed.preferences?.palette) && {
            palette: parsed.preferences.palette,
          }),
        },
        workers,
      };
    } catch {
      this.settingsLoadFailed = true;
      return fallback;
    }
  }

  private loadSecrets(): PrivateHostMetadataFile {
    const empty: PrivateHostMetadataFile = {
      folderPaths: {},
      folderGrantGenerations: {},
    };
    if (!existsSync(this.secretsPath)) return empty;
    try {
      const parsed = JSON.parse(
        readFileSync(this.secretsPath, 'utf8'),
      ) as Partial<PrivateHostMetadataFile>;
      return {
        folderPaths:
          parsed.folderPaths &&
          typeof parsed.folderPaths === 'object' &&
          !Array.isArray(parsed.folderPaths)
            ? Object.fromEntries(
                Object.entries(parsed.folderPaths).filter(
                  ([k, v]) =>
                    !FORBIDDEN_RECORD_KEYS.has(k) &&
                    typeof v === 'string' &&
                    v.trim().length > 0,
                ),
              )
            : {},
        folderGrantGenerations:
          parsed.folderGrantGenerations &&
          typeof parsed.folderGrantGenerations === 'object' &&
          !Array.isArray(parsed.folderGrantGenerations)
            ? Object.fromEntries(
                Object.entries(parsed.folderGrantGenerations).filter(
                  ([k, v]) =>
                    !FORBIDDEN_RECORD_KEYS.has(k) &&
                    typeof v === 'number' &&
                    Number.isInteger(v) &&
                    v >= 1,
                ),
              )
            : {},
      };
    } catch {
      return empty;
    }
  }

  private persistSettings(): void {
    const sanitized: StoredSettingsFile = {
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
      },
      connections: this.stored.connections.map((c) => ({ ...c })),
      files: {
        folders: this.stored.files.folders.map((grant) => ({
          folder: { ...grant.folder },
          access: grant.access,
          grantedAt: grant.grantedAt,
        })),
      },
      preferences: {
        theme: this.stored.preferences.theme,
        keepInTray: this.stored.preferences.keepInTray,
        ...(this.stored.preferences.palette && {
          palette: { ...this.stored.preferences.palette },
        }),
      },
      workers: this.cloneWorkerSettings(this.stored.workers),
    };
    writeJsonAtomic(this.settingsPath, sanitized);
    this.pendingPersist = false;
  }

  private cloneWorkerSettings(workers: WorkerSettings): WorkerSettings {
    return {
      routingPolicy: {
        ...workers.routingPolicy,
        ...(workers.routingPolicy.modelAllowlist
          ? { modelAllowlist: [...workers.routingPolicy.modelAllowlist] }
          : {}),
        ...(workers.routingPolicy.modelDenylist
          ? { modelDenylist: [...workers.routingPolicy.modelDenylist] }
          : {}),
      },
      concurrency: {
        ...workers.concurrency,
        backendLimits: { ...workers.concurrency.backendLimits },
        adapterLimits: { ...workers.concurrency.adapterLimits },
        providerAuthLimits: { ...workers.concurrency.providerAuthLimits },
        modelLimits: { ...workers.concurrency.modelLimits },
        profileLimits: { ...workers.concurrency.profileLimits },
      },
      customProfiles: workers.customProfiles.map((p) => ({
        ...p,
        target:
          p.target.kind === 'external'
            ? {
                ...p.target,
                ...(p.target.model ? { model: { ...p.target.model } } : {}),
                ...(p.target.extraArgs
                  ? { extraArgs: [...p.target.extraArgs] }
                  : {}),
              }
            : { ...p.target },
        ...(p.strengths ? { strengths: [...p.strengths] } : {}),
        ...(p.fallbackProfileIds
          ? { fallbackProfileIds: [...p.fallbackProfileIds] }
          : {}),
      })),
      ...(workers.builtinProfileOverrides
        ? {
            builtinProfileOverrides: Object.fromEntries(
              Object.entries(workers.builtinProfileOverrides).map(([k, v]) => [
                k,
                {
                  ...v,
                  ...(v.fallbackProfileIds
                    ? { fallbackProfileIds: [...v.fallbackProfileIds] }
                    : {}),
                },
              ]),
            ),
          }
        : {}),
      ...(workers.worktreeRoot ? { worktreeRoot: workers.worktreeRoot } : {}),
      ...(workers.swarmLimits
        ? { swarmLimits: { ...workers.swarmLimits } }
        : {}),
    };
  }

  getWorkerSettings(): WorkerSettings {
    return this.cloneWorkerSettings(this.stored.workers);
  }

  setWorkerSettings(next: WorkerSettings): WorkerSettings {
    this.ensureConfirmedSnapshotBeforeWrite();
    const validated = validateWorkerSettings(next);
    const prev = this.stored.workers;
    this.stored.workers = this.cloneWorkerSettings(validated);
    try {
      this.persistSettings();
    } catch (error) {
      this.stored.workers = prev;
      throw error;
    }
    return this.getWorkerSettings();
  }

  /**
   * Atomically confirms any transiently-failed `settings.json` snapshot BEFORE computing
   * a partial worker settings update so recovered custom profiles, routing policies, and
   * concurrency limits are never clobbered by startup defaults.
   */
  updateWorkerSettings(
    updater: (current: WorkerSettings) => WorkerSettings,
  ): WorkerSettings {
    this.ensureConfirmedSnapshotBeforeWrite();
    const current = this.cloneWorkerSettings(this.stored.workers);
    const next = updater(current);
    const validated = validateWorkerSettings(next);
    const prev = this.stored.workers;
    this.stored.workers = this.cloneWorkerSettings(validated);
    try {
      this.persistSettings();
    } catch (error) {
      this.stored.workers = prev;
      throw error;
    }
    return this.getWorkerSettings();
  }

  /**
   * Returns true only when the folder is currently granted in persisted settings.
   */
  isFolderGranted(folderId: string): boolean {
    return this.stored.files.folders.some(
      (item) => item.folder.id === folderId,
    );
  }

  /**
   * Core-internal lookup for canonical host-resolved folder paths. Never expose to Renderer.
   * Returns undefined if the folder grant was revoked or never granted.
   */
  getFolderPath(folderId: string): string | undefined {
    if (!this.isFolderGranted(folderId)) return undefined;
    return getOwnNonEmptyString(this.secrets.folderPaths, folderId);
  }

  /**
   * Core-persisted monotonic folder grant generation for cross-instance authorization checks.
   * Returns undefined when the folder is not currently granted.
   */
  getFolderGrantGeneration(folderId: string): number | undefined {
    if (
      FORBIDDEN_RECORD_KEYS.has(folderId) ||
      !this.isFolderGranted(folderId)
    ) {
      return undefined;
    }
    const stored = Object.hasOwn(this.secrets.folderGrantGenerations, folderId)
      ? this.secrets.folderGrantGenerations[folderId]
      : undefined;
    return typeof stored === 'number' && Number.isInteger(stored) && stored >= 1
      ? stored
      : 1;
  }

  private computeNextFolderGrantGeneration(
    folderId: string,
    hadExistingGrant: boolean,
  ): number {
    if (FORBIDDEN_RECORD_KEYS.has(folderId)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid folderId "${folderId}".`,
      );
    }
    const stored = Object.hasOwn(this.secrets.folderGrantGenerations, folderId)
      ? this.secrets.folderGrantGenerations[folderId]
      : undefined;
    const current =
      typeof stored === 'number' && Number.isInteger(stored) && stored >= 1
        ? stored
        : hadExistingGrant
          ? 1
          : 0;
    return current + 1;
  }

  /**
   * Returns Renderer-safe host Settings snapshot.
   * `models.providers` is populated exclusively by `CoreState.getSettings()` from `CliAccountService`.
   */
  getSettings(): Settings {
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
        providers: [],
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
        ...(this.stored.preferences.palette && {
          palette: { ...this.stored.preferences.palette },
        }),
        history: { searchable: true, content: 'user-and-final' },
        telemetry: false,
      },
      workers: this.cloneWorkerSettings(this.stored.workers),
    };
  }

  /**
   * Ensures `settings.json` was loaded cleanly before overwriting persisted folder grants,
   * standalone connections, and preferences. If initial load failed transiently, safely retries
   * loading from disk first; if still unreadable, fails closed without overwriting disk.
   */
  private ensureConfirmedSnapshotBeforeWrite(): void {
    if (!this.settingsLoadFailed) return;
    const pendingInMemoryConnections = this.pendingPersist
      ? this.stored.connections.map((c) => ({ ...c }))
      : [];
    const reloaded = this.loadSettings();
    if (this.settingsLoadFailed) {
      throw new HttpError(
        503,
        'SETTINGS_UNAVAILABLE',
        'Settings file could not be loaded safely; refusing to overwrite persisted folder grants and preferences.',
      );
    }
    if (pendingInMemoryConnections.length > 0) {
      const merged = reloaded.connections.map((c) => ({ ...c }));
      for (const pending of pendingInMemoryConnections) {
        const idx = merged.findIndex((c) => c.id === pending.id);
        const existing = merged[idx];
        if (idx >= 0 && existing) {
          merged[idx] = {
            ...pending,
            enabled: existing.enabled,
            state: existing.enabled ? pending.state : 'disconnected',
          };
        } else {
          merged.push({ ...pending });
        }
      }
      reloaded.connections = merged;
    }
    this.stored = reloaded;
    try {
      this.onSettingsReloaded?.(this.getSettings());
    } catch {
      // Never block snapshot recovery on observer errors.
    }
  }

  /** Updates the persisted Bunny role model when the user selects a new global default model. */
  setBunnyRoleModel(model: ModelRef): boolean {
    const normalized = normalizeModelRef(model);
    if (!normalized.providerId || !normalized.modelId) return false;
    this.ensureConfirmedSnapshotBeforeWrite();
    const current = this.stored.models.roles.bunny;
    if (
      current.providerId === normalized.providerId &&
      current.modelId === normalized.modelId
    ) {
      return false;
    }
    const prevRoles = this.stored.models.roles;
    this.stored.models.roles = {
      ...prevRoles,
      bunny: normalized,
    };
    try {
      this.persistSettings();
    } catch (error) {
      this.stored.models.roles = prevRoles;
      throw error;
    }
    return true;
  }

  /**
   * Synchronizes a standalone non-plugin connection entry in `settings.json`.
   * Installed runtime plugins are never written here; their authority lives in `CliExtensionsService`.
   */
  syncConnection(
    connection: Connection,
    options?: { readonly persist?: boolean },
  ): boolean {
    const index = this.stored.connections.findIndex(
      (item) => item.id === connection.id,
    );
    let changed = false;
    const existing = index >= 0 ? this.stored.connections[index] : undefined;
    if (existing) {
      const next: Connection = {
        ...connection,
        enabled: existing.enabled,
        state: existing.enabled ? connection.state : 'disconnected',
      };
      if (
        existing.id !== next.id ||
        existing.kind !== next.kind ||
        existing.name !== next.name ||
        existing.enabled !== next.enabled ||
        existing.state !== next.state
      ) {
        this.stored.connections[index] = next;
        changed = true;
      }
    } else {
      this.stored.connections.push({ ...connection });
      changed = true;
    }
    if (changed) {
      this.pendingPersist = true;
    }
    if (options?.persist !== false && (changed || this.pendingPersist)) {
      this.persistSettings();
    }
    return changed || this.pendingPersist;
  }

  hasPendingPersist(): boolean {
    return this.pendingPersist;
  }

  flushSettings(): void {
    this.persistSettings();
  }

  removeConnection(id: string): void {
    const before = this.stored.connections.length;
    this.stored.connections = this.stored.connections.filter(
      (item) => item.id !== id,
    );
    if (this.stored.connections.length !== before) {
      this.persistSettings();
    }
  }

  applyChange(change: SettingsChange): Settings {
    switch (change.kind) {
      case 'models': {
        this.ensureConfirmedSnapshotBeforeWrite();
        const prevRoles = this.stored.models.roles;
        this.stored.models.roles = normalizeModelRoles(change.roles);
        try {
          this.persistSettings();
        } catch (error) {
          this.stored.models.roles = prevRoles;
          throw error;
        }
        return this.getSettings();
      }
      case 'connection': {
        const idx = this.stored.connections.findIndex(
          (c) => c.id === change.id,
        );
        const target = this.stored.connections[idx];
        if (idx < 0 || !target) {
          throw new HttpError(
            404,
            'NOT_FOUND',
            `Connection "${change.id}" was not found.`,
          );
        }
        this.stored.connections[idx] = {
          ...target,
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
        const nextGen = this.computeNextFolderGrantGeneration(
          change.folder.id,
          existingIdx >= 0,
        );
        const nextSecrets: PrivateHostMetadataFile = {
          ...this.secrets,
          folderGrantGenerations: {
            ...this.secrets.folderGrantGenerations,
            [change.folder.id]: nextGen,
          },
        };
        const nextFolders = [...this.stored.files.folders];
        if (existingIdx >= 0) {
          nextFolders[existingIdx] = nextGrant;
        } else {
          nextFolders.push(nextGrant);
        }
        // Persist private generation counter before committing in-memory folder grant state.
        writeJsonAtomic(this.secretsPath, nextSecrets, { mode: 0o600 });
        this.secrets = nextSecrets;
        const prevFolders = this.stored.files.folders;
        this.stored.files.folders = nextFolders;
        try {
          this.persistSettings();
        } catch (error) {
          this.stored.files.folders = prevFolders;
          throw error;
        }
        return this.getSettings();
      }
      case 'revoke-folder': {
        const hadExistingGrant = this.stored.files.folders.some(
          (item) => item.folder.id === change.folderId,
        );
        const nextFolderPaths = { ...this.secrets.folderPaths };
        delete nextFolderPaths[change.folderId];
        const nextGenerations = { ...this.secrets.folderGrantGenerations };
        if (!FORBIDDEN_RECORD_KEYS.has(change.folderId)) {
          nextGenerations[change.folderId] =
            this.computeNextFolderGrantGeneration(
              change.folderId,
              hadExistingGrant,
            );
        }
        const nextSecrets: PrivateHostMetadataFile = {
          ...this.secrets,
          folderPaths: nextFolderPaths,
          folderGrantGenerations: nextGenerations,
        };
        const prevFolders = this.stored.files.folders;
        this.stored.files.folders = prevFolders.filter(
          (item) => item.folder.id !== change.folderId,
        );
        try {
          this.persistSettings();
        } catch (error) {
          this.stored.files.folders = prevFolders;
          throw error;
        }
        writeJsonAtomic(this.secretsPath, nextSecrets, { mode: 0o600 });
        this.secrets = nextSecrets;
        return this.getSettings();
      }
      case 'preferences': {
        const current = this.stored.preferences;
        const { theme, keepInTray, palette } = change.preferences;
        const seeds =
          palette?.preset === 'custom' ? palette : (current.palette ?? palette);
        this.stored.preferences = {
          theme: theme ?? current.theme,
          keepInTray: keepInTray ?? current.keepInTray,
          ...(seeds && {
            palette: { ...seeds, preset: palette?.preset ?? seeds.preset },
          }),
        };
        this.persistSettings();
        return this.getSettings();
      }
      case 'workers': {
        this.setWorkerSettings(change.workers);
        return this.getSettings();
      }
    }
  }

  /**
   * Handles `POST /v1/folders/grants` from Electron Main with canonical host-resolved path.
   * `grantedAt` is always generated by Core; canonical path stays in private storage only.
   */
  grantHostFolder(input: FolderGrantInput): Settings {
    const existingIdx = this.stored.files.folders.findIndex(
      (item) => item.folder.id === input.folder.id,
    );
    const nextGen = this.computeNextFolderGrantGeneration(
      input.folder.id,
      existingIdx >= 0,
    );
    const nextSecrets: PrivateHostMetadataFile = {
      ...this.secrets,
      folderPaths: {
        ...this.secrets.folderPaths,
        [input.folder.id]: input.path,
      },
      folderGrantGenerations: {
        ...this.secrets.folderGrantGenerations,
        [input.folder.id]: nextGen,
      },
    };
    writeJsonAtomic(this.secretsPath, nextSecrets, { mode: 0o600 });
    this.secrets = nextSecrets;

    const now = new Date().toISOString();
    const nextGrant: FolderGrant = {
      folder: { ...input.folder },
      access: input.access,
      grantedAt: now,
    };
    const prevFolders = this.stored.files.folders;
    const nextFolders = [...prevFolders];
    if (existingIdx >= 0) {
      nextFolders[existingIdx] = nextGrant;
    } else {
      nextFolders.push(nextGrant);
    }
    this.stored.files.folders = nextFolders;
    try {
      this.persistSettings();
    } catch (error) {
      this.stored.files.folders = prevFolders;
      throw error;
    }
    return this.getSettings();
  }
}
