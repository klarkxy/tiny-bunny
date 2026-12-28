import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import type { FolderGrantInput } from '@tiny-bunny/core-contract';
import type {
  Connection,
  FolderGrant,
  ModelRef,
  ModelSettings,
  ProviderStatus,
  Settings,
  SettingsChange,
} from '@tiny-bunny/shared-contract';
import type { TinyBunnyRuntimeConfig } from '../runtime-host.js';

export type RuntimeCustomProvidersMap = NonNullable<
  TinyBunnyRuntimeConfig['custom_provider']
>;

import {
  HttpError,
  validateProviderBaseUrl,
  validateProviderModels,
} from './validation.js';

const CUSTOM_PROVIDER_PREFIX = 'custom_provider:';
const CUSTOM_OPENAI_PROVIDER_ID = 'custom-openai';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const FORBIDDEN_RECORD_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);
const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u;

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

function sanitizeStoredModels(rawModels: unknown): string[] {
  if (!Array.isArray(rawModels)) return [];
  try {
    return [...validateProviderModels(rawModels, 'models')];
  } catch {
    const validStrings: string[] = [];
    for (const item of rawModels) {
      if (typeof item !== 'string') continue;
      try {
        validStrings.push(...validateProviderModels([item], 'models'));
      } catch {
        // Skip corrupt persisted entry without discarding the entire settings file.
      }
    }
    return [...new Set(validStrings)].slice(0, 200);
  }
}

/**
 * Returns true if `rawUrl` is a valid `http://` or `https://` URL pointing to a loopback host
 * (`localhost`, `127.0.0.0/8`, or `::1`).
 */
export function isLoopbackUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  return (
    host === 'localhost' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    IPV4_LOOPBACK_RE.test(host)
  );
}

function readEnvOpenAiBaseUrl(): string {
  const candidate =
    process.env.TINY_BUNNY_OPENAI_BASE_URL?.trim() ||
    process.env.OPENAI_BASE_URL?.trim() ||
    '';
  if (!candidate) return '';
  try {
    return validateProviderBaseUrl(candidate, 'baseUrl');
  } catch {
    return '';
  }
}

function readEnvOpenAiModels(): string[] {
  const raw = process.env.TINY_BUNNY_OPENAI_MODEL?.trim() || '';
  if (!raw) return [];
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    models.push(trimmed);
  }
  return models;
}

interface PrivateSecretsFile {
  apiKeys: Record<string, string>;
  removedEnvProviders: string[];
  folderPaths: Record<string, string>;
  folderGrantGenerations: Record<string, number>;
}

interface StoredProviderEntry {
  id: string;
  name: string;
  models: string[];
  baseUrl?: string;
  supportsCustomEndpoint?: boolean;
  /** True when the user explicitly cleared baseUrl, suppressing env fallback. */
  baseUrlCleared?: boolean;
  /** True when the user explicitly updated models, suppressing env model fallback. */
  modelsConfigured?: boolean;
}

interface StoredSettingsFile {
  models: {
    roles: ModelSettings;
    providers: StoredProviderEntry[];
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

const DEFAULT_PROVIDERS: ReadonlyArray<{
  readonly id: string;
  readonly name: string;
  readonly models: readonly string[];
  readonly baseUrl?: string;
  readonly supportsCustomEndpoint?: boolean;
}> = [
  {
    id: 'minimax',
    name: 'MiniMax',
    models: ['MiniMax-M2.7', 'MiniMax-M2.5', 'MiniMax-M2.1'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    supportsCustomEndpoint: true,
    baseUrl: '',
    models: ['gpt-5', 'gpt-5-mini'],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    models: ['claude-sonnet-4-6', 'claude-opus-4-6'],
  },
  {
    id: CUSTOM_OPENAI_PROVIDER_ID,
    name: '自定义接口（OpenAI 兼容）',
    supportsCustomEndpoint: true,
    baseUrl: '',
    models: [],
  },
];

const DEFAULT_PROVIDERS_BY_ID = new Map(
  DEFAULT_PROVIDERS.map((p) => [p.id, p]),
);

function createDefaultStoredSettings(): StoredSettingsFile {
  const hasMiniMaxEnv = Boolean(process.env.MINIMAX_API_KEY?.trim());
  const envBaseUrl = readEnvOpenAiBaseUrl();
  const envModels = readEnvOpenAiModels();
  const hasEnvCustomOpenAiKey = Boolean(
    process.env.TINY_BUNNY_OPENAI_API_KEY?.trim(),
  );
  const useEnvCustomDefault =
    !hasMiniMaxEnv &&
    envBaseUrl.length > 0 &&
    envModels.length > 0 &&
    (isLoopbackUrl(envBaseUrl) || hasEnvCustomOpenAiKey);

  const defaultRoles: ModelSettings = useEnvCustomDefault
    ? {
        bunny: {
          providerId: CUSTOM_OPENAI_PROVIDER_ID,
          modelId: envModels[0],
        },
        planner: {
          providerId: CUSTOM_OPENAI_PROVIDER_ID,
          modelId: envModels[0],
        },
        worker: {
          providerId: CUSTOM_OPENAI_PROVIDER_ID,
          modelId: envModels[0],
        },
        detail: { inheritWorker: true },
      }
    : {
        bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
        worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
        detail: { inheritWorker: true },
      };

  return {
    models: {
      roles: defaultRoles,
      providers: DEFAULT_PROVIDERS.map((p) => ({
        id: p.id,
        name: p.name,
        models: [...p.models],
        ...(p.supportsCustomEndpoint
          ? { supportsCustomEndpoint: true, baseUrl: p.baseUrl ?? '' }
          : {}),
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
    writeFileSync(tempPath, payload, {
      encoding: 'utf8',
      ...(mode ? { mode } : {}),
    });
    let lastError: unknown;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        renameSync(tempPath, filePath);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (
          attempt < 5 &&
          (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        ) {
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
  private settingsLoadFailed = false;

  constructor(dataDir: string) {
    this.settingsPath = path.join(dataDir, 'settings.json');
    this.secretsPath = path.join(dataDir, 'private-secrets.json');
    this.stored = this.loadSettings();
    this.secrets = this.loadSecrets();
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
      const roles = parsed.models?.roles ?? fallback.models.roles;
      const providers: StoredProviderEntry[] =
        Array.isArray(parsed.models?.providers) &&
        parsed.models.providers.length > 0
          ? parsed.models.providers
              .filter(
                (p) =>
                  p &&
                  typeof p === 'object' &&
                  typeof p.id === 'string' &&
                  p.id.trim().length > 0 &&
                  !FORBIDDEN_RECORD_KEYS.has(p.id.trim()),
              )
              .map((p) => {
                const id = String(p.id).trim();
                const defaultDef = DEFAULT_PROVIDERS_BY_ID.get(id);
                const supportsCustomEndpoint =
                  typeof p.supportsCustomEndpoint === 'boolean'
                    ? p.supportsCustomEndpoint ||
                      Boolean(defaultDef?.supportsCustomEndpoint)
                    : Boolean(defaultDef?.supportsCustomEndpoint);
                let sanitizedBaseUrl = '';
                if (typeof p.baseUrl === 'string' && p.baseUrl.trim()) {
                  try {
                    sanitizedBaseUrl = validateProviderBaseUrl(
                      p.baseUrl,
                      'baseUrl',
                    );
                  } catch {
                    sanitizedBaseUrl = '';
                  }
                }
                const models = sanitizeStoredModels(p.models);
                return {
                  id,
                  name:
                    typeof p.name === 'string' && p.name.trim()
                      ? p.name.trim()
                      : (defaultDef?.name ?? id),
                  models,
                  ...(supportsCustomEndpoint
                    ? {
                        supportsCustomEndpoint: true,
                        baseUrl: sanitizedBaseUrl,
                      }
                    : {}),
                  ...(p.baseUrlCleared === true
                    ? { baseUrlCleared: true }
                    : {}),
                  ...(p.modelsConfigured === true
                    ? { modelsConfigured: true }
                    : {}),
                };
              })
          : fallback.models.providers;

      // Ensure newly introduced default providers (e.g. custom-openai) appear when upgrading old settings.json.
      for (const defaultProvider of DEFAULT_PROVIDERS) {
        if (!providers.some((p) => p.id === defaultProvider.id)) {
          providers.push({
            id: defaultProvider.id,
            name: defaultProvider.name,
            models: [...defaultProvider.models],
            ...(defaultProvider.supportsCustomEndpoint
              ? {
                  supportsCustomEndpoint: true,
                  baseUrl: defaultProvider.baseUrl ?? '',
                }
              : {}),
          });
        }
      }
      const connections: Connection[] = Array.isArray(parsed.connections)
        ? parsed.connections.map((c) => ({
            id: String(c.id),
            kind: c.kind === 'plugin' ? 'plugin' : 'miniapp',
            name: String(c.name),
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

      this.settingsLoadFailed = false;
      return {
        models: { roles, providers },
        connections,
        files: { folders },
        preferences: { theme, keepInTray },
      };
    } catch {
      this.settingsLoadFailed = true;
      return fallback;
    }
  }

  private loadSecrets(): PrivateSecretsFile {
    const empty: PrivateSecretsFile = {
      apiKeys: {},
      removedEnvProviders: [],
      folderPaths: {},
      folderGrantGenerations: {},
    };
    if (!existsSync(this.secretsPath)) return empty;
    try {
      const parsed = JSON.parse(
        readFileSync(this.secretsPath, 'utf8'),
      ) as Partial<PrivateSecretsFile>;
      return {
        apiKeys:
          parsed.apiKeys &&
          typeof parsed.apiKeys === 'object' &&
          !Array.isArray(parsed.apiKeys)
            ? Object.fromEntries(
                Object.entries(parsed.apiKeys).filter(
                  ([k, v]) =>
                    !FORBIDDEN_RECORD_KEYS.has(k) &&
                    typeof v === 'string' &&
                    v.trim().length > 0,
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
    // Strip any accidental secret fields defensively; API keys stay exclusively in private-secrets.json.
    const sanitized: StoredSettingsFile = {
      models: {
        roles: this.stored.models.roles,
        providers: this.stored.models.providers.map((p) => ({
          id: p.id,
          name: p.name,
          models: [...p.models],
          ...(p.supportsCustomEndpoint
            ? { supportsCustomEndpoint: true, baseUrl: p.baseUrl ?? '' }
            : {}),
          ...(p.baseUrlCleared ? { baseUrlCleared: true } : {}),
          ...(p.modelsConfigured ? { modelsConfigured: true } : {}),
        })),
      },
      connections: this.stored.connections,
      files: this.stored.files,
      preferences: this.stored.preferences,
    };
    writeJsonAtomic(this.settingsPath, sanitized);
  }

  private persistSecrets(): void {
    writeJsonAtomic(this.secretsPath, this.secrets, 0o600);
  }

  private resolveProviderBaseUrl(provider: StoredProviderEntry): string {
    const stored = provider.baseUrl?.trim() ?? '';
    if (stored) return stored;
    if (provider.id === CUSTOM_OPENAI_PROVIDER_ID && !provider.baseUrlCleared) {
      return readEnvOpenAiBaseUrl();
    }
    return '';
  }

  private resolveProviderModels(provider: StoredProviderEntry): string[] {
    if (provider.models.length > 0 || provider.modelsConfigured) {
      return [...provider.models];
    }
    if (provider.id === CUSTOM_OPENAI_PROVIDER_ID) {
      return readEnvOpenAiModels();
    }
    return [];
  }

  private hasEnvApiKey(providerId: string): boolean {
    if (this.secrets.removedEnvProviders.includes(providerId)) return false;
    if (providerId === 'minimax')
      return Boolean(process.env.MINIMAX_API_KEY?.trim());
    if (providerId === 'openai')
      return Boolean(process.env.OPENAI_API_KEY?.trim());
    if (providerId === 'anthropic')
      return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
    if (providerId === CUSTOM_OPENAI_PROVIDER_ID) {
      return Boolean(process.env.TINY_BUNNY_OPENAI_API_KEY?.trim());
    }
    return false;
  }

  /** Returns true when environment-variable fallback was explicitly suppressed via legacy `remove-key`. */
  isEnvApiKeySuppressed(providerId: string): boolean {
    return this.secrets.removedEnvProviders.includes(providerId);
  }

  /** Returns only an explicitly saved local key (never environment variables). */
  getSavedApiKey(providerId: string): string | undefined {
    return getOwnNonEmptyString(this.secrets.apiKeys, providerId);
  }

  /** Clears a saved local key atomically (persist-before-commit) without suppressing environment detection. */
  clearSavedApiKey(providerId: string): void {
    if (getOwnNonEmptyString(this.secrets.apiKeys, providerId) === undefined)
      return;
    const nextApiKeys = { ...this.secrets.apiKeys };
    delete nextApiKeys[providerId];
    const nextSecrets: PrivateSecretsFile = {
      ...this.secrets,
      apiKeys: nextApiKeys,
    };
    writeJsonAtomic(this.secretsPath, nextSecrets, 0o600);
    this.secrets = nextSecrets;
  }

  /**
   * Core-internal lookup for BYOK / environment API keys. Never expose to Renderer or events.
   */
  getApiKey(providerId: string): string | undefined {
    const storedKey = getOwnNonEmptyString(this.secrets.apiKeys, providerId);
    if (storedKey) return storedKey;
    if (this.secrets.removedEnvProviders.includes(providerId)) return undefined;
    if (providerId === 'minimax')
      return process.env.MINIMAX_API_KEY?.trim() || undefined;
    if (providerId === 'openai')
      return process.env.OPENAI_API_KEY?.trim() || undefined;
    if (providerId === 'anthropic')
      return process.env.ANTHROPIC_API_KEY?.trim() || undefined;
    if (providerId === CUSTOM_OPENAI_PROVIDER_ID) {
      return process.env.TINY_BUNNY_OPENAI_API_KEY?.trim() || undefined;
    }
    return undefined;
  }

  private resolveRuntimeEndpointBaseUrl(provider: StoredProviderEntry): string {
    const explicitBaseUrl = this.resolveProviderBaseUrl(provider);
    if (explicitBaseUrl) return explicitBaseUrl;
    if (provider.id === 'openai') return DEFAULT_OPENAI_BASE_URL;
    return '';
  }

  /**
   * Builds the upstream `local-runtime-v2` `custom_provider` map for all `supportsCustomEndpoint`
   * providers that have a runnable endpoint (`baseUrl`, or `https://api.openai.com/v1` for built-in
   * `openai`), at least one configured model, and credentials (stored/env API key or loopback default).
   *
   * Note: In `local-runtime-v2`, these providers are addressed with the `custom_provider:<id>` prefix.
   */
  getCustomProvidersForRuntime(): RuntimeCustomProvidersMap {
    const customProviders: RuntimeCustomProvidersMap = {};
    for (const provider of this.stored.models.providers) {
      if (!provider.supportsCustomEndpoint) continue;
      const models = this.resolveProviderModels(provider);
      if (models.length === 0) continue;

      const baseUrl = this.resolveRuntimeEndpointBaseUrl(provider);
      if (!baseUrl) continue;

      const storedKey = this.getApiKey(provider.id);
      const apiKey = storedKey || (isLoopbackUrl(baseUrl) ? 'local-byok' : '');
      if (!apiKey) continue;
      customProviders[provider.id] = {
        enabled: true,
        name: provider.name,
        api: 'openai-completions',
        options: {
          baseURL: baseUrl,
          apiKey,
          authMode: 'api-key',
        },
        models: Object.fromEntries(
          models.map((m) => [m, { name: m, reasoning: true }]),
        ),
      };
    }
    return customProviders;
  }

  /**
   * Maps a public settings `providerId` into the provider identifier expected by `local-runtime-v2`.
   * Providers exported via `getCustomProvidersForRuntime()` use `custom_provider:<providerId>`.
   */
  toRuntimeProviderId(providerId: string): string {
    const trimmed = providerId.trim();
    if (!trimmed) return trimmed;
    if (trimmed.startsWith(CUSTOM_PROVIDER_PREFIX)) return trimmed;
    const customProviders = this.getCustomProvidersForRuntime();
    if (Object.hasOwn(customProviders, trimmed)) {
      return `${CUSTOM_PROVIDER_PREFIX}${trimmed}`;
    }
    return trimmed;
  }

  /**
   * Returns true if at least one live provider is ready:
   * - MiniMax has an API key configured, OR
   * - `getCustomProvidersForRuntime()` has at least one ready OpenAI-compatible provider
   *   (including built-in official `openai` with a key, or any custom endpoint with models + key/loopback).
   */
  hasConfiguredLiveProvider(): boolean {
    if (this.getApiKey('minimax')) return true;
    return Object.keys(this.getCustomProvidersForRuntime()).length > 0;
  }

  /**
   * Returns true if `providerId` represents a custom-endpoint-capable provider.
   */
  isCustomEndpointProvider(providerId: string): boolean {
    return Boolean(
      this.stored.models.providers.find((p) => p.id === providerId)
        ?.supportsCustomEndpoint,
    );
  }

  /**
   * Resolves a runnable model reference for the live runtime.
   * Keeps `preferred` when its provider is configured; otherwise falls back to the first
   * ready live provider (preferring `custom-openai`, then other ready custom_provider entries
   * such as official `openai`, then `minimax`).
   */
  resolveRunnableModelRef(preferred: ModelRef): ModelRef {
    const customProviders = this.getCustomProvidersForRuntime();
    const providerId = preferred.providerId.trim();
    const modelId = preferred.modelId.trim();
    if (providerId && modelId) {
      if (providerId === 'minimax' && this.getApiKey('minimax')) {
        return preferred;
      }
      if (Object.hasOwn(customProviders, providerId)) {
        const runtimeModels = customProviders[providerId]?.models;
        if (runtimeModels && Object.hasOwn(runtimeModels, modelId)) {
          return preferred;
        }
      } else if (
        providerId !== 'minimax' &&
        !this.isCustomEndpointProvider(providerId) &&
        this.getApiKey(providerId)
      ) {
        return preferred;
      }
    }

    // Fall back to the first truly ready live provider (custom-openai -> other custom_provider -> minimax).
    const ordered = [
      ...this.stored.models.providers.filter(
        (p) => p.id === CUSTOM_OPENAI_PROVIDER_ID,
      ),
      ...this.stored.models.providers.filter(
        (p) => p.id !== CUSTOM_OPENAI_PROVIDER_ID && p.id !== 'minimax',
      ),
      ...this.stored.models.providers.filter((p) => p.id === 'minimax'),
    ];
    for (const provider of ordered) {
      if (Object.hasOwn(customProviders, provider.id)) {
        const models = this.resolveProviderModels(provider);
        if (models.length > 0) {
          return { providerId: provider.id, modelId: models[0] };
        }
      }
      if (provider.id === 'minimax' && this.getApiKey('minimax')) {
        const models = this.resolveProviderModels(provider);
        if (models.length > 0) {
          return { providerId: provider.id, modelId: models[0] };
        }
      }
    }
    return preferred;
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
    // Legacy grants without an explicit persisted counter default to generation 1 in
    // `getFolderGrantGeneration()`, so their first re-grant/revocation must advance to 2.
    const current =
      typeof stored === 'number' && Number.isInteger(stored) && stored >= 1
        ? stored
        : hadExistingGrant
          ? 1
          : 0;
    return current + 1;
  }

  /**
   * Returns Renderer-safe Settings snapshot with all hard invariants enforced.
   */
  getSettings(): Settings {
    const providers: ProviderStatus[] = this.stored.models.providers.map(
      (provider) => {
        const effectiveBaseUrl = this.resolveProviderBaseUrl(provider);
        const effectiveModels = this.resolveProviderModels(provider);
        return {
          id: provider.id,
          name: provider.name,
          keyConfigured:
            Boolean(getOwnNonEmptyString(this.secrets.apiKeys, provider.id)) ||
            this.hasEnvApiKey(provider.id),
          models: [...effectiveModels],
          ...(provider.supportsCustomEndpoint
            ? { supportsCustomEndpoint: true }
            : {}),
          ...(provider.supportsCustomEndpoint || effectiveBaseUrl
            ? { baseUrl: effectiveBaseUrl }
            : {}),
        };
      },
    );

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
    const index = this.stored.connections.findIndex(
      (item) => item.id === connection.id,
    );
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

  upsertAuthoritativeConnection(connection: Connection): void {
    const index = this.stored.connections.findIndex(
      (item) => item.id === connection.id,
    );
    if (index >= 0) {
      this.stored.connections[index] = { ...connection };
    } else {
      this.stored.connections.push({ ...connection });
    }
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
        if (
          FORBIDDEN_RECORD_KEYS.has(change.providerId) ||
          !DEFAULT_PROVIDERS_BY_ID.has(change.providerId)
        ) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            `Unknown providerId "${change.providerId}".`,
          );
        }
        this.secrets.apiKeys[change.providerId] = change.value;
        this.secrets.removedEnvProviders =
          this.secrets.removedEnvProviders.filter(
            (id) => id !== change.providerId,
          );
        this.persistSecrets();
        return this.getSettings();
      }
      case 'remove-key': {
        if (
          FORBIDDEN_RECORD_KEYS.has(change.providerId) ||
          !DEFAULT_PROVIDERS_BY_ID.has(change.providerId)
        ) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            `Unknown providerId "${change.providerId}".`,
          );
        }
        if (Object.hasOwn(this.secrets.apiKeys, change.providerId)) {
          delete this.secrets.apiKeys[change.providerId];
        }
        if (!this.secrets.removedEnvProviders.includes(change.providerId)) {
          this.secrets.removedEnvProviders.push(change.providerId);
        }
        this.persistSecrets();
        return this.getSettings();
      }
      case 'configure-provider': {
        const providerId = change.providerId.trim();
        const defaultDef = DEFAULT_PROVIDERS_BY_ID.get(providerId);
        const provider = this.stored.models.providers.find(
          (p) => p.id === providerId,
        );
        if (
          FORBIDDEN_RECORD_KEYS.has(providerId) ||
          !defaultDef?.supportsCustomEndpoint ||
          !provider?.supportsCustomEndpoint
        ) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            `Provider "${providerId}" is not a supported custom-endpoint provider.`,
          );
        }

        const validatedBaseUrl =
          change.baseUrl !== undefined
            ? validateProviderBaseUrl(change.baseUrl, 'baseUrl')
            : undefined;
        const cleanedModels =
          change.models !== undefined
            ? [...validateProviderModels(change.models, 'models')]
            : undefined;

        if (validatedBaseUrl !== undefined) {
          provider.baseUrl = validatedBaseUrl;
          provider.baseUrlCleared = validatedBaseUrl.length === 0;
        }
        if (cleanedModels !== undefined) {
          provider.models = cleanedModels;
          provider.modelsConfigured = true;
        }

        this.persistSettings();
        return this.getSettings();
      }
      case 'connection': {
        const idx = this.stored.connections.findIndex(
          (c) => c.id === change.id,
        );
        if (idx < 0) {
          throw new HttpError(
            404,
            'NOT_FOUND',
            `Connection "${change.id}" was not found.`,
          );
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
        const nextGen = this.computeNextFolderGrantGeneration(
          change.folder.id,
          existingIdx >= 0,
        );
        const nextSecrets: PrivateSecretsFile = {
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
        writeJsonAtomic(this.secretsPath, nextSecrets, 0o600);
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
        const nextSecrets: PrivateSecretsFile = {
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
        writeJsonAtomic(this.secretsPath, nextSecrets, 0o600);
        this.secrets = nextSecrets;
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
    const existingIdx = this.stored.files.folders.findIndex(
      (item) => item.folder.id === input.folder.id,
    );
    const nextGen = this.computeNextFolderGrantGeneration(
      input.folder.id,
      existingIdx >= 0,
    );
    const nextSecrets: PrivateSecretsFile = {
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
    writeJsonAtomic(this.secretsPath, nextSecrets, 0o600);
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
