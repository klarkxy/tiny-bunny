import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  configIssuesLostFile,
  getConfig,
  minimaxApiModels,
  probeProviderCredential,
  resetConfig,
  updateLocalByokConfig,
} from '@mavis/config';
import type {
  LocalRuntimeAuthContext,
  LocalRuntimeConfig,
} from '@mavis/local-runtime-v2/process-local';
import {
  type AccessTokenLease,
  AuthLoginCancelledError,
  AuthRequiredError,
  AuthSessionChangedError,
  createAuthNamespace,
  createCredentialStore,
  type DeviceAuthorizationPrompt,
  HttpOAuthClient,
  MCODE_OAUTH_SCOPES,
  MCodeOAuthCore,
  type MCodeOAuthEndpointEnvironment,
  migrateLegacyAuthNamespace,
  type OAuthClient,
  resolveMCodeOAuthEndpointConfig,
} from '@mavis/oauth-core';
import type {
  CoreOAuthCancelInput,
  CoreOAuthCompleteInput,
  CoreOAuthLogoutInput,
  CoreOAuthLogoutResponse,
  CoreOAuthStartResponse,
  CoreProviderDeleteInput,
  CoreProviderDiscoverInput,
  CoreProviderSaveCandidateInput,
  CoreProviderSecretDraft,
  CoreProviderTestInput,
  CoreProviderUpdateInput,
  CoreSelectAdvisorInput,
  CoreSelectModelInput,
  CoreSetMiniMaxApiKeyInput,
  CoreSetMiniMaxBaseUrlInput,
  CoreSetModelFavoriteInput,
} from '@tiny-bunny/core-contract';
import type {
  CliAccountStatus,
  CliAdvisorState,
  CliModelOption,
  CliModelSelection,
  CliOAuthStartInput,
  CliOAuthState,
  CliProviderCandidate,
  CliProviderCandidateTarget,
  CliProviderPreset,
  CliProviderProtocol,
  CliProviderTestResult,
  CliProviderView,
  MiniMaxModelSource,
  ModelRef,
  ProviderStatus,
} from '@tiny-bunny/shared-contract';

import { markSelfAppliedDataDir } from '../data-dir.js';
import type { TinyBunnyRuntimeHost } from '../runtime-host.js';
import { HttpError } from './validation.js';

export const SUPPORTED_CLI_PROVIDER_PROTOCOLS: ReadonlySet<CliProviderProtocol> =
  new Set([
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
    'google-generative-ai',
  ]);

const MINIMAX_API_PROVIDER_ID = 'minimax_api';
const OPENAI_CODEX_PROVIDER_ID = 'custom_provider:openai-codex';
const CANDIDATE_TTL_MS = 10 * 60_000;
const SAVED_CANDIDATE_IDEMPOTENCY_TTL_MS = 2 * 60_000;
const MAX_STORED_CANDIDATES = 50;
const OAUTH_START_PROMPT_TIMEOUT_MS = 15_000;
const CUSTOM_PROVIDER_PREFIX = 'custom_provider:';
const FORBIDDEN_HEADER_NAMES = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const MINIMAX_LOGOUT_URLS: Readonly<Record<'cn' | 'en', string>> = {
  cn: 'https://account.minimax.cn/logout',
  en: 'https://account.minimax.io/logout',
};

export interface RunnableCliModelCatalog {
  readonly minimaxSource: MiniMaxModelSource;
  readonly minimaxReady: boolean;
  readonly minimaxModels: readonly string[];
  readonly defaultModel?: ModelRef;
  readonly providers: readonly {
    readonly id: string;
    readonly name: string;
    readonly baseUrl: string;
    readonly keyConfigured: boolean;
    readonly models: readonly string[];
  }[];
}

export type ModelsOrProvidersChangeEvent =
  | {
      readonly reason: 'global-model-selected';
      readonly globalDefaultModel: ModelRef;
    }
  | {
      readonly reason: 'session-model-selected';
      readonly conversationId: string;
      readonly model: ModelRef;
    }
  | {
      readonly reason: 'providers-changed';
    };

const DEFAULT_MINIMAX_MODELS: readonly string[] = [
  'MiniMax-M2.7',
  'MiniMax-M2.5',
  'MiniMax-M2.1',
];
const IPV4_LOOPBACK_HOST_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u;

function detectEnvMiniMaxApiKeyName():
  | 'MINIMAX_API_KEY'
  | 'MINIMAX_CODING_API_KEY'
  | undefined {
  if (process.env.MINIMAX_API_KEY?.trim()) return 'MINIMAX_API_KEY';
  if (process.env.MINIMAX_CODING_API_KEY?.trim())
    return 'MINIMAX_CODING_API_KEY';
  return undefined;
}

function normalizeMiniMaxProviderAlias(providerId: string): string {
  const trimmed = providerId.trim();
  return trimmed === MINIMAX_API_PROVIDER_ID ? 'minimax' : trimmed;
}

interface ResolvedMiniMaxCredentialPolicy {
  readonly configUnreadable: boolean;
  readonly explicitSource?: MiniMaxModelSource;
  readonly minimaxSource: MiniMaxModelSource;
  readonly minimaxReady: boolean;
  readonly apiKeySource: 'none' | 'saved' | 'environment';
  readonly shouldInjectEnvKey: boolean;
  readonly envFallbackVarName?: 'MINIMAX_API_KEY' | 'MINIMAX_CODING_API_KEY';
}

function isRuntimeConfigUnreadable(cfg?: LocalRuntimeConfig): boolean {
  if (!cfg) return true;
  const issues = (
    cfg as {
      readonly configIssues?: Parameters<typeof configIssuesLostFile>[0];
    }
  ).configIssues;
  return Array.isArray(issues) && configIssuesLostFile(issues);
}

function isLoopbackEndpointUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
    return (
      host === 'localhost' ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1' ||
      IPV4_LOOPBACK_HOST_RE.test(host)
    );
  } catch {
    return false;
  }
}

interface SavedCandidateResultEntry {
  readonly targetKey: string;
  readonly modelIdsKey: string;
  readonly skipConnectionTest: boolean;
  readonly view: CliProviderView;
  readonly expiresAtMs: number;
}

interface ActiveAuthLeaseRecord {
  readonly region: 'cn' | 'en';
  readonly lease: AccessTokenLease;
}

type LeaseRefreshResult =
  | { readonly ok: true; readonly lease: AccessTokenLease }
  | { readonly ok: false; readonly expired: boolean; readonly reason: string };

export interface CliAccountServiceDeps {
  readonly dataDir: string;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly resolveConversationRuntimeSessionId: (
    conversationId: string,
  ) => Promise<string | undefined>;
  readonly onModelsOrProvidersChanged?: (
    change?: ModelsOrProvidersChangeEvent,
  ) => Promise<void>;
  /** Optional test hook for deterministic offline MiniMax OAuth verification. */
  readonly miniMaxOAuthClientFactory?: (region: 'cn' | 'en') => OAuthClient;
  readonly miniMaxOAuthEndpointEnvironment?: MCodeOAuthEndpointEnvironment;
}

interface StoredProviderCandidate {
  readonly candidateId: string;
  readonly target: CliProviderCandidateTarget;
  readonly provider: CoreProviderSecretDraft;
  readonly resolvedApiKey?: string;
  readonly discoveredModels: ReadonlyMap<
    string,
    {
      readonly modelId: string;
      readonly displayName?: string;
      readonly raw: Record<string, unknown>;
    }
  >;
  readonly expiresAtMs: number;
}

interface ActiveMiniMaxOAuthAttempt {
  readonly attemptId: string;
  readonly region: 'cn' | 'en';
  readonly interaction: 'browser' | 'manual';
  readonly core: MCodeOAuthCore;
  readonly promise: Promise<void>;
  state: CliOAuthState;
  launch?: CoreOAuthStartResponse['launch'];
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === '127.0.0.1' ||
    lower === 'localhost' ||
    lower === '[::1]' ||
    lower === '::1'
  );
}

function validateSafeEndpointUrl(rawUrl: string, label: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must not be empty.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} must be a valid URL.`,
    );
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} must not include embedded credentials or fragments.`,
    );
  }
  if (parsed.protocol === 'https:') {
    return trimmed;
  }
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return trimmed;
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    `${label} must use https:// (or http:// on loopback 127.0.0.1/localhost).`,
  );
}

function sanitizeCustomHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim();
    if (
      !name ||
      FORBIDDEN_HEADER_NAMES.has(name.toLowerCase()) ||
      !HEADER_NAME_PATTERN.test(name)
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid custom header name "${rawName}".`,
      );
    }
    if (typeof rawValue !== 'string' || /[\r\n]/u.test(rawValue)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Header "${name}" value must be a single-line string.`,
      );
    }
    out[name] = rawValue;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function toProtocol(raw: unknown): CliProviderProtocol | undefined {
  if (typeof raw !== 'string') return undefined;
  return SUPPORTED_CLI_PROVIDER_PROTOCOLS.has(raw as CliProviderProtocol)
    ? (raw as CliProviderProtocol)
    : undefined;
}

function mapRuntimeError(error: unknown, fallbackMessage: string): HttpError {
  if (error instanceof HttpError) return error;
  if (error && typeof error === 'object') {
    const rec = error as {
      status?: unknown;
      code?: unknown;
      key?: unknown;
      message?: unknown;
    };
    const status =
      typeof rec.status === 'number' && rec.status >= 400 && rec.status <= 599
        ? rec.status
        : 500;
    const code =
      typeof rec.code === 'string' && rec.code.trim()
        ? rec.code.trim()
        : typeof rec.key === 'string' && rec.key.trim()
          ? rec.key.trim()
          : status === 409
            ? 'CONFLICT'
            : status === 404
              ? 'NOT_FOUND'
              : status === 400
                ? 'VALIDATION_ERROR'
                : 'INTERNAL_ERROR';
    const message =
      typeof rec.message === 'string' && rec.message.trim()
        ? rec.message.trim()
        : fallbackMessage;
    return new HttpError(status, code, message);
  }
  return new HttpError(
    500,
    'INTERNAL_ERROR',
    error instanceof Error ? error.message : fallbackMessage,
  );
}

function mapProviderView(
  raw: Record<string, unknown>,
): CliProviderView | undefined {
  const id = typeof raw.providerId === 'string' ? raw.providerId.trim() : '';
  if (!id) return undefined;
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  if (kind === 'oauth') return undefined;
  const name =
    typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
  const protocol = toProtocol(raw.apiFormat) ?? 'openai-completions';
  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl : '';
  const enabled = raw.enabled !== false;
  const revision =
    typeof raw.configRevision === 'string' ? raw.configRevision : '';
  const keyConfigured = raw.hasApiKey === true;
  const rawModels = Array.isArray(raw.models) ? raw.models : [];
  const models: Array<{ readonly id: string; readonly displayName?: string }> =
    [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : '';
    if (!modelId) continue;
    const displayName =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : undefined;
    models.push({
      id: modelId,
      ...(displayName ? { displayName } : {}),
    });
  }
  return {
    id,
    name,
    protocol,
    baseUrl,
    enabled,
    models,
    revision,
    keyConfigured,
  };
}

function mapModelOption(raw: unknown): CliModelOption | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const providerId =
    typeof rec.providerId === 'string' ? rec.providerId.trim() : '';
  const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : '';
  if (!providerId || !modelId) return undefined;
  const displayName =
    typeof rec.displayName === 'string' && rec.displayName.trim()
      ? rec.displayName.trim()
      : modelId;

  let variants: readonly string[] | undefined;
  if (Array.isArray(rec.variants)) {
    const filtered = rec.variants.filter(
      (v): v is string => typeof v === 'string',
    );
    if (filtered.length > 0) variants = filtered;
  }
  if (
    !variants &&
    rec.thinkingConfig &&
    typeof rec.thinkingConfig === 'object'
  ) {
    const tc = rec.thinkingConfig as Record<string, unknown>;
    if (tc.mode === 'switchable') variants = ['', 'thinking'];
    else if (tc.mode === 'forced_on') variants = ['thinking'];
    else if (tc.mode === 'forced_off') variants = [''];
  }

  let thinking: CliModelOption['thinking'];
  if (Array.isArray(rec.effortOptions)) {
    const efforts = rec.effortOptions
      .filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
      .map((e) => e.trim());
    if (efforts.length > 0) {
      const defaultEffort =
        typeof rec.defaultEffort === 'string' && rec.defaultEffort.trim()
          ? rec.defaultEffort.trim()
          : typeof rec.selectedEffort === 'string' && rec.selectedEffort.trim()
            ? rec.selectedEffort.trim()
            : undefined;
      thinking = {
        efforts,
        ...(defaultEffort ? { default: defaultEffort } : {}),
      };
    }
  }

  let contextLimit: number | undefined;
  if (
    typeof rec.contextWindow === 'number' &&
    Number.isSafeInteger(rec.contextWindow) &&
    rec.contextWindow > 0
  ) {
    contextLimit = rec.contextWindow;
  } else if (
    rec.limit &&
    typeof rec.limit === 'object' &&
    typeof (rec.limit as Record<string, unknown>).context === 'number'
  ) {
    const ctx = (rec.limit as Record<string, unknown>).context as number;
    if (Number.isSafeInteger(ctx) && ctx > 0) contextLimit = ctx;
  }

  const inputKindSet = new Set<'text' | 'image' | 'video'>();
  const modalities =
    rec.modalities && typeof rec.modalities === 'object'
      ? (rec.modalities as Record<string, unknown>).input
      : undefined;
  if (Array.isArray(modalities)) {
    for (const item of modalities) {
      if (item === 'text' || item === 'image' || item === 'video') {
        inputKindSet.add(item);
      }
    }
  }
  const caps =
    rec.capabilities && typeof rec.capabilities === 'object'
      ? (rec.capabilities as Record<string, unknown>)
      : undefined;
  if (caps) {
    inputKindSet.add('text');
    if (caps.support_image === true || caps.image === true)
      inputKindSet.add('image');
    if (caps.support_video === true || caps.video === true)
      inputKindSet.add('video');
  }
  const inputKinds = inputKindSet.size > 0 ? [...inputKindSet] : undefined;

  const isSelected = rec.selected === true;
  let selectedDetails: CliModelOption['selectedDetails'];
  if (isSelected) {
    const selectedVariant =
      typeof rec.selectedVariant === 'string' ? rec.selectedVariant : undefined;
    const selectedEffort =
      typeof rec.selectedEffort === 'string' && rec.selectedEffort.trim()
        ? rec.selectedEffort.trim()
        : undefined;
    const selectedContext =
      typeof rec.contextWindow === 'number' &&
      Number.isSafeInteger(rec.contextWindow) &&
      rec.contextWindow > 0
        ? rec.contextWindow
        : undefined;
    if (
      selectedVariant !== undefined ||
      selectedEffort !== undefined ||
      selectedContext !== undefined
    ) {
      selectedDetails = {
        ...(selectedVariant !== undefined ? { variant: selectedVariant } : {}),
        ...(selectedEffort ? { thinking: { effort: selectedEffort } } : {}),
        ...(selectedContext !== undefined
          ? { contextLimit: selectedContext }
          : {}),
      };
    }
  }

  return {
    providerId,
    modelId,
    displayName,
    ...(variants ? { variants } : {}),
    ...(thinking ? { thinking } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
    ...(inputKinds ? { inputKinds } : {}),
    ...(rec.favorite === true ? { favorite: true } : {}),
    ...(isSelected ? { selected: true } : {}),
    ...(selectedDetails ? { selectedDetails } : {}),
  };
}

function mapTestOutcome(raw: unknown): CliProviderTestResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'unreachable' };
  }
  const rec = raw as Record<string, unknown>;
  if (rec.ok === true || rec.success === true) return { ok: true };
  const status =
    rec.status && typeof rec.status === 'object'
      ? (rec.status as Record<string, unknown>)
      : undefined;
  const errorCode =
    typeof status?.lastErrorCode === 'string'
      ? status.lastErrorCode.toLowerCase()
      : typeof rec.errorCode === 'string'
        ? rec.errorCode.toLowerCase()
        : '';
  if (
    errorCode === 'unauthorized' ||
    errorCode === 'http_401' ||
    errorCode === 'http_403'
  ) {
    return { ok: false, code: 'unauthorized' };
  }
  if (
    errorCode === 'model_not_found' ||
    errorCode === 'http_404' ||
    errorCode === 'provider_error' ||
    errorCode === 'http_400'
  ) {
    return { ok: false, code: 'model-unavailable' };
  }
  if (
    errorCode === 'invalid_response' ||
    errorCode === 'unsupported' ||
    errorCode === 'http_405'
  ) {
    return { ok: false, code: 'unsupported' };
  }
  return { ok: false, code: 'unreachable' };
}

function mapCodexStatus(raw: {
  readonly state: string;
  readonly error?: string;
  readonly loginId?: string;
  readonly method?: string;
  readonly authUrl?: string;
  readonly deviceCode?: {
    readonly userCode: string;
    readonly verificationUri: string;
    readonly expiresAt: number;
  };
}): CoreOAuthStartResponse {
  switch (raw.state) {
    case 'hidden':
      return {
        state: {
          state: 'unavailable',
          reason: 'Codex OAuth is unavailable in this environment.',
        },
      };
    case 'connected':
      return {
        state: {
          state: 'signed-in',
          displayName: 'Codex',
        },
      };
    case 'pending': {
      const expiresAt = raw.deviceCode?.expiresAt
        ? new Date(raw.deviceCode.expiresAt).toISOString()
        : undefined;
      const interaction: 'browser' | 'manual' =
        raw.method === 'device_code' ? 'manual' : 'browser';
      return {
        state: {
          state: 'authorizing',
          attemptId: raw.loginId || 'codex-pending',
          interaction,
          ...(expiresAt ? { expiresAt } : {}),
        },
        ...(raw.authUrl || raw.deviceCode
          ? {
              launch: {
                ...(raw.authUrl
                  ? { verificationUrl: raw.authUrl }
                  : raw.deviceCode?.verificationUri
                    ? { verificationUrl: raw.deviceCode.verificationUri }
                    : {}),
                ...(raw.deviceCode?.userCode
                  ? { userCode: raw.deviceCode.userCode }
                  : {}),
                ...(expiresAt ? { expiresAt } : {}),
              },
            }
          : {}),
      };
    }
    case 'failed':
      return {
        state: {
          state: 'failed',
          ...(raw.error ? { reason: raw.error } : {}),
        },
      };
    case 'disconnected':
    default:
      return { state: { state: 'signed-out' } };
  }
}

export class CliAccountService {
  private readonly deps: CliAccountServiceDeps;
  private readonly candidates = new Map<string, StoredProviderCandidate>();
  private readonly savedCandidateResults = new Map<
    string,
    SavedCandidateResultEntry
  >();
  private providerMutationChain: Promise<void> = Promise.resolve();

  /** Currently committed/authenticated MiniMax region (never mutated by an in-flight/failed attempt). */
  private activeMiniMaxRegion: 'cn' | 'en' = 'cn';
  private hasPersistedRegionPreference = false;
  private readonly miniMaxAuthCores = new Map<'cn' | 'en', MCodeOAuthCore>();
  private activeMiniMaxAttempt?: ActiveMiniMaxOAuthAttempt;
  private lastMiniMaxOAuthFailure?: CliOAuthState;
  private sharedAuthLease?: ActiveAuthLeaseRecord;
  private sharedAuthRecovery?: Promise<void>;
  private codexOAuthConnected?: boolean;
  private authRestorePromise?: Promise<void>;
  private authRestored = false;

  constructor(deps: CliAccountServiceDeps) {
    this.deps = deps;
    const loaded = this.loadPersistedRegion();
    this.activeMiniMaxRegion = loaded.region;
    this.hasPersistedRegionPreference = loaded.persisted;
  }

  private loadPersistedRegion(): {
    readonly region: 'cn' | 'en';
    readonly persisted: boolean;
  } {
    const regionFile = path.join(
      this.deps.dataDir,
      'auth',
      'region-preference.json',
    );
    if (existsSync(regionFile)) {
      try {
        const parsed = JSON.parse(readFileSync(regionFile, 'utf8')) as {
          region?: unknown;
        };
        if (parsed.region === 'en' || parsed.region === 'cn') {
          return { region: parsed.region, persisted: true };
        }
      } catch {
        // ignore corrupt preference
      }
    }
    return {
      region: process.env.MAVIS_REGION === 'en' ? 'en' : 'cn',
      persisted: false,
    };
  }

  private persistRegionPreference(region: 'cn' | 'en'): void {
    try {
      const authDir = path.join(this.deps.dataDir, 'auth');
      mkdirSync(authDir, { recursive: true });
      writeFileSync(
        path.join(authDir, 'region-preference.json'),
        `${JSON.stringify({ region, buildEnv: 'prod' }, null, 2)}\n`,
        'utf8',
      );
      this.hasPersistedRegionPreference = true;
    } catch {
      // Region preference persistence is best-effort and must not fail login.
    }
  }

  /**
   * Checks whether Codex OAuth credentials are persisted in `<dataDir>/codex-auth.json`
   * (matching upstream `CodexOAuthManager`'s `AuthStorage` layout) for cold-start readiness.
   */
  private hasPersistedCodexOAuthCredentials(): boolean {
    const authPath = path.join(this.deps.dataDir, 'codex-auth.json');
    if (!existsSync(authPath)) return false;
    try {
      const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as Record<
        string,
        unknown
      >;
      const entry = parsed['openai-codex'];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        return false;
      const rec = entry as Record<string, unknown>;
      if (rec.type !== 'oauth') return false;
      const hasToken =
        (typeof rec.access === 'string' && rec.access.trim().length > 0) ||
        (typeof rec.refresh === 'string' && rec.refresh.trim().length > 0);
      return hasToken;
    } catch {
      return false;
    }
  }

  private isCodexOAuthConnected(): boolean {
    if (this.codexOAuthConnected !== undefined) {
      return this.codexOAuthConnected;
    }
    return this.hasPersistedCodexOAuthCredentials();
  }

  /**
   * Reads the raw persisted runtime config (`<dataDir>/config.yaml`) bound to `this.deps.dataDir`,
   * without invoking `apiHost.configGetter()` (preventing re-entrant `configTransform` recursion
   * and ensuring cold-start processes like `core-daemon --data-dir` always bind the right profile).
   */
  readIsolatedRuntimeConfig(): LocalRuntimeConfig | undefined {
    try {
      const currentEnvDir = process.env.MINIMAX_DATA_DIR?.trim();
      const targetDir = this.deps.dataDir;
      if (
        currentEnvDir !== targetDir ||
        process.env.MAVIS_DATA_DIR?.trim() !== targetDir
      ) {
        markSelfAppliedDataDir(targetDir);
        process.env.MINIMAX_DATA_DIR = targetDir;
        process.env.MAVIS_DATA_DIR = targetDir;
        resetConfig();
      }
      return getConfig() as LocalRuntimeConfig;
    } catch {
      return undefined;
    }
  }

  /**
   * Restores any persisted MiniMax OAuth session & lease on cold start / restart so
   * OAuth-only users can chat online immediately without opening Settings first.
   * Singleflight-guarded and fail-open (never blocks offline fallback when signed out).
   */
  async ensureRestoredAuthState(): Promise<void> {
    if (this.authRestored) return;
    if (this.authRestorePromise) {
      await this.authRestorePromise;
      return;
    }
    const run = (async () => {
      // Only probe the active persisted region when a preference file exists, so logging out
      // of one region never auto-logs into an older session left in the other region.
      const regionOrder: ReadonlyArray<'cn' | 'en'> = this
        .hasPersistedRegionPreference
        ? [this.activeMiniMaxRegion]
        : this.activeMiniMaxRegion === 'en'
          ? ['en', 'cn']
          : ['cn', 'en'];
      for (const region of regionOrder) {
        const core = this.getOrCreateMiniMaxOAuthCore(region);
        try {
          const snap = await core.getStatus();
          if (snap.status === 'authenticated') {
            const refreshed = await this.refreshSharedAuthLease(core, region);
            if (refreshed.ok) {
              this.activeMiniMaxRegion = region;
              break;
            }
          }
        } catch {
          // Try next region or remain signed-out cleanly.
        }
      }
      // Restore Codex OAuth connectedness from the active host (if running) or codex-auth.json.
      const liveHost = this.deps.getLiveRuntimeHost();
      if (liveHost) {
        try {
          const codexStatus = await liveHost.cliService.getCodexOAuthStatus();
          this.codexOAuthConnected =
            mapCodexStatus(codexStatus).state.state === 'signed-in';
        } catch {
          this.codexOAuthConnected = this.hasPersistedCodexOAuthCredentials();
        }
      } else {
        this.codexOAuthConnected = this.hasPersistedCodexOAuthCredentials();
      }
      this.authRestored = true;
    })().finally(() => {
      if (this.authRestorePromise === run) {
        this.authRestorePromise = undefined;
      }
    });
    this.authRestorePromise = run;
    await run;
  }

  private getOrCreateMiniMaxOAuthCore(region: 'cn' | 'en'): MCodeOAuthCore {
    const existing = this.miniMaxAuthCores.get(region);
    if (existing) return existing;

    const namespace = createAuthNamespace({
      dataDir: this.deps.dataDir,
      buildEnv: 'prod',
      region,
    });
    const oauthClient: OAuthClient = this.deps.miniMaxOAuthClientFactory
      ? this.deps.miniMaxOAuthClientFactory(region)
      : new HttpOAuthClient(
          resolveMCodeOAuthEndpointConfig(
            this.deps.miniMaxOAuthEndpointEnvironment ?? process.env,
            { buildEnv: 'prod', region },
          ),
        );
    const credentialStore = createCredentialStore({
      authHome: namespace.namespaceHome,
      root: namespace.authHome,
    });
    const core = new MCodeOAuthCore({
      namespace,
      oauthClient,
      credentialStore,
      initialize: () => migrateLegacyAuthNamespace(namespace),
    });
    this.miniMaxAuthCores.set(region, core);
    return core;
  }

  /** Projected auth context passed into `createTinyBunnyRuntimeHost({ authContextGetter })`. */
  getRuntimeAuthContext(): LocalRuntimeAuthContext | undefined {
    const record = this.sharedAuthLease;
    if (!record || record.region !== this.activeMiniMaxRegion) return undefined;
    if (!record.lease.accessToken?.trim()) return undefined;
    return {
      accessToken: record.lease.accessToken,
      ...(record.lease.loginEpoch
        ? { loginEpoch: record.lease.loginEpoch }
        : {}),
    };
  }

  /** Runtime 401 recovery hook wired into `createTinyBunnyRuntimeHost({ authContextInvalidator })`. */
  async invalidateRuntimeAuthContext(
    rejectedAccessToken?: string,
    loginEpoch?: string,
  ): Promise<void> {
    const rejected = rejectedAccessToken?.trim();
    const current = this.sharedAuthLease?.lease.accessToken?.trim();
    if (rejected && current && current !== rejected) return;
    if (this.sharedAuthRecovery) {
      await this.sharedAuthRecovery;
      return;
    }
    const record = this.sharedAuthLease;
    if (!record) return;
    if (
      loginEpoch &&
      record.lease.loginEpoch &&
      loginEpoch !== record.lease.loginEpoch
    )
      return;

    const core = this.getOrCreateMiniMaxOAuthCore(record.region);
    const run = (async () => {
      try {
        const action = await core.handleUnauthorized({
          generation: record.lease.generation,
          ...(record.lease.loginEpoch
            ? { loginEpoch: record.lease.loginEpoch }
            : {}),
        });
        if (action === 'retry') {
          await this.refreshSharedAuthLease(core, record.region);
        } else if (this.sharedAuthLease === record) {
          this.sharedAuthLease = undefined;
        }
      } catch (error) {
        if (error instanceof AuthSessionChangedError) {
          await this.refreshSharedAuthLease(core, record.region).catch(
            () => undefined,
          );
        } else if (this.sharedAuthLease === record) {
          this.sharedAuthLease = undefined;
        }
      }
    })().finally(() => {
      if (this.sharedAuthRecovery === run) {
        this.sharedAuthRecovery = undefined;
      }
    });
    this.sharedAuthRecovery = run;
    await run;
  }

  private async refreshSharedAuthLease(
    core: MCodeOAuthCore,
    region: 'cn' | 'en',
  ): Promise<LeaseRefreshResult> {
    try {
      const lease = await core.getAccessToken({
        requiredScopes: [...MCODE_OAUTH_SCOPES],
        minValidityMs: 60_000,
      });
      this.sharedAuthLease = { region, lease };
      return { ok: true, lease };
    } catch (error) {
      const isAuthExpired = error instanceof AuthRequiredError;
      const isSessionChanged = error instanceof AuthSessionChangedError;
      const existing = this.sharedAuthLease;
      // Preserve an existing still-valid lease for the same region on transient refresh failures.
      if (
        !isAuthExpired &&
        !isSessionChanged &&
        existing &&
        existing.region === region &&
        existing.lease.accessToken.trim() &&
        existing.lease.expiresAtMs > Date.now() + 5_000
      ) {
        return { ok: true, lease: existing.lease };
      }
      if (existing && existing.region === region) {
        this.sharedAuthLease = undefined;
      }
      return {
        ok: false,
        expired: isAuthExpired,
        reason:
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : 'Failed to refresh MiniMax OAuth access token.',
      };
    }
  }

  private async notifyRuntimeAuthChanged(): Promise<void> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return;
    try {
      const maybeNotify = (
        host.host as unknown as { notifyAuthContextChanged?: () => void }
      ).notifyAuthContextChanged;
      maybeNotify?.();
    } catch {
      // ignore
    }
    try {
      const maybeRefresh = (
        host.host.apiHost as unknown as {
          refreshOfficialModels?: () => Promise<void>;
        }
      ).refreshOfficialModels;
      await maybeRefresh?.();
    } catch {
      // Official refresh is fail-open in offline environments.
    }
  }

  /**
   * Single unified source-of-truth resolver for MiniMax credential availability, source priority,
   * and in-memory BYOK env projection. Consumed uniformly by `applyRuntimeEnvCredentials()`,
   * `getRunnableCliModelCatalog()`, and `getStatus()` so all three agree identically across
   * block/inline YAML, explicit `token_plan`, OAuth+env coexistence, and unresolved `${ENV_VAR}` refs.
   */
  private resolveMiniMaxCredentialPolicy(
    cfg: LocalRuntimeConfig | undefined,
    options?: { readonly oauthReadyOverride?: boolean },
  ): ResolvedMiniMaxCredentialPolicy {
    const configUnreadable = isRuntimeConfigUnreadable(cfg);
    const rawSource = cfg?.minimaxModelSource;
    const explicitSource: MiniMaxModelSource | undefined =
      !configUnreadable &&
      (rawSource === 'token_plan' || rawSource === 'minimax_api_key')
        ? rawSource
        : undefined;
    const oauthReady =
      options?.oauthReadyOverride !== undefined
        ? options.oauthReadyOverride
        : Boolean(this.sharedAuthLease?.lease.accessToken?.trim());

    const rawConfigApiKey =
      typeof cfg?.minimax_api?.apiKey === 'string'
        ? cfg.minimax_api.apiKey.trim()
        : '';
    const hasExplicitApiKeyField = rawConfigApiKey.length > 0;

    let apiKeyReady = false;
    let apiKeySource: 'none' | 'saved' | 'environment' = 'none';
    let envFallbackVarName:
      | 'MINIMAX_API_KEY'
      | 'MINIMAX_CODING_API_KEY'
      | undefined;

    if (hasExplicitApiKeyField) {
      const probe = probeProviderCredential({
        field: 'minimax_api.apiKey',
        provider: MINIMAX_API_PROVIDER_ID,
        value: rawConfigApiKey,
      });
      if (probe.source === 'env') {
        apiKeyReady = Boolean(probe.secret);
        apiKeySource = probe.secret ? 'environment' : 'none';
      } else if (probe.configured && probe.secret) {
        apiKeyReady = true;
        apiKeySource = 'saved';
      }
      // When `minimax_api.apiKey` is explicitly configured (e.g. an unset `${CUSTOM_KEY}`),
      // never silently fall back to ambient default `MINIMAX_API_KEY`.
    } else if (!configUnreadable) {
      const envName = detectEnvMiniMaxApiKeyName();
      if (envName) {
        envFallbackVarName = envName;
        apiKeyReady = true;
        apiKeySource = 'environment';
      }
    }

    if (configUnreadable) {
      return {
        configUnreadable: true,
        minimaxSource: 'token_plan',
        minimaxReady: oauthReady,
        apiKeySource,
        shouldInjectEnvKey: false,
      };
    }

    if (explicitSource === 'token_plan') {
      return {
        configUnreadable: false,
        explicitSource,
        minimaxSource: 'token_plan',
        minimaxReady: oauthReady,
        apiKeySource,
        shouldInjectEnvKey: false,
      };
    }

    if (explicitSource === 'minimax_api_key') {
      return {
        configUnreadable: false,
        explicitSource,
        minimaxSource: 'minimax_api_key',
        minimaxReady: apiKeyReady,
        apiKeySource,
        shouldInjectEnvKey:
          !hasExplicitApiKeyField && Boolean(envFallbackVarName),
        ...(envFallbackVarName ? { envFallbackVarName } : {}),
      };
    }

    if (oauthReady) {
      return {
        configUnreadable: false,
        minimaxSource: 'token_plan',
        minimaxReady: true,
        apiKeySource,
        shouldInjectEnvKey: false,
      };
    }

    if (apiKeyReady) {
      return {
        configUnreadable: false,
        minimaxSource: 'minimax_api_key',
        minimaxReady: true,
        apiKeySource,
        shouldInjectEnvKey:
          !hasExplicitApiKeyField && Boolean(envFallbackVarName),
        ...(envFallbackVarName ? { envFallbackVarName } : {}),
      };
    }

    return {
      configUnreadable: false,
      minimaxSource: 'token_plan',
      minimaxReady: false,
      apiKeySource,
      shouldInjectEnvKey: false,
    };
  }

  /**
   * Projects environment BYOK MiniMax credentials (`${MINIMAX_API_KEY}` / `${MINIMAX_CODING_API_KEY}`)
   * into the in-memory runtime config when allowed by the unified MiniMax credential policy.
   * Never writes secrets to disk, and never overrides OAuth, explicit `token_plan`, explicit
   * `minimax_api.apiKey` references, or unreadable `config.yaml`.
   */
  applyRuntimeEnvCredentials<T extends LocalRuntimeConfig>(config: T): T {
    const policy = this.resolveMiniMaxCredentialPolicy(config);
    if (!policy.shouldInjectEnvKey || !policy.envFallbackVarName) {
      return config;
    }
    return {
      ...config,
      minimaxModelSource: 'minimax_api_key',
      minimax_api: {
        ...(config.minimax_api ?? {}),
        apiKey: `\${${policy.envFallbackVarName}}`,
      },
    };
  }

  private resolveMinimaxCatalogModels(
    cfg?: LocalRuntimeConfig,
  ): readonly string[] {
    const names = new Set<string>();
    try {
      const apiModels = minimaxApiModels(cfg ?? {});
      for (const id of Object.keys(apiModels ?? {})) {
        const trimmed = id.trim();
        if (trimmed) names.add(trimmed);
      }
    } catch {
      // Fall back to provider catalog below.
    }
    const providerModels = cfg?.provider?.minimax?.models;
    if (providerModels && typeof providerModels === 'object') {
      for (const id of Object.keys(providerModels)) {
        const trimmed = id.trim();
        if (trimmed) names.add(trimmed);
      }
    }
    return names.size > 0 ? [...names] : DEFAULT_MINIMAX_MODELS;
  }

  /**
   * Projects the single authoritative runnable model catalog from native runtime config,
   * OAuth leases, 4-protocol custom providers, and BYOK environment variables.
   * Used uniformly by role resolution, MiniApp Agent Gateway readiness, and Settings UI.
   */
  getRunnableCliModelCatalog(): RunnableCliModelCatalog {
    const cfg = this.readIsolatedRuntimeConfig();
    const policy = this.resolveMiniMaxCredentialPolicy(cfg);
    const minimaxSource = policy.minimaxSource;
    const minimaxReady = policy.minimaxReady;
    const minimaxModels = this.resolveMinimaxCatalogModels(cfg);

    const providers: Array<{
      readonly id: string;
      readonly name: string;
      readonly baseUrl: string;
      readonly keyConfigured: boolean;
      readonly models: readonly string[];
    }> = [];
    const enabledProviderModels = new Map<string, ReadonlySet<string>>();
    const codexConnected = this.isCodexOAuthConnected();

    for (const [providerKey, provider] of Object.entries(
      cfg?.custom_provider ?? {},
    )) {
      if (!provider || provider.enabled === false) continue;
      const isOAuthProvider =
        provider.kind === 'oauth' || provider.options?.authMode === 'oauth';
      const modelIds = Object.keys(provider.models ?? {}).filter(
        (m) => m.trim().length > 0,
      );
      if (modelIds.length === 0) continue;
      const fullId = `${CUSTOM_PROVIDER_PREFIX}${providerKey}`;
      if (isOAuthProvider) {
        if (fullId !== OPENAI_CODEX_PROVIDER_ID || !codexConnected) continue;
        providers.push({
          id: fullId,
          name: provider.name?.trim() || 'Codex',
          baseUrl: provider.options?.baseURL?.trim() ?? '',
          keyConfigured: true,
          models: modelIds,
        });
        enabledProviderModels.set(fullId, new Set(modelIds));
        continue;
      }
      const baseUrl = provider.options?.baseURL?.trim() ?? '';
      const keyProbe = probeProviderCredential({
        field: 'options.apiKey',
        provider: fullId,
        value: provider.options?.apiKey,
      });
      const hasUsableCredential =
        Boolean(keyProbe.secret) ||
        (!keyProbe.configured &&
          Boolean(baseUrl) &&
          isLoopbackEndpointUrl(baseUrl));
      if (!hasUsableCredential) continue;
      providers.push({
        id: fullId,
        name: provider.name?.trim() || providerKey,
        baseUrl,
        keyConfigured: true,
        models: modelIds,
      });
      enabledProviderModels.set(fullId, new Set(modelIds));
    }

    let defaultModel: ModelRef | undefined;
    const rawDefault = cfg?.defaultModel?.trim();
    if (rawDefault) {
      const slash = rawDefault.indexOf('/');
      if (slash > 0 && slash < rawDefault.length - 1) {
        const rawProviderId = rawDefault.slice(0, slash).trim();
        const modelId = rawDefault.slice(slash + 1).trim();
        if (enabledProviderModels.get(rawProviderId)?.has(modelId)) {
          defaultModel = { providerId: rawProviderId, modelId };
        } else if (
          (rawProviderId === 'minimax' ||
            rawProviderId === MINIMAX_API_PROVIDER_ID) &&
          minimaxReady &&
          minimaxModels.includes(modelId)
        ) {
          defaultModel = { providerId: 'minimax', modelId };
        }
      }
    }
    const firstProvider = providers[0];
    const firstProviderModel = firstProvider?.models[0];
    if (!defaultModel && firstProvider && firstProviderModel) {
      defaultModel = {
        providerId: firstProvider.id,
        modelId: firstProviderModel,
      };
    }
    const firstMinimaxModel = minimaxModels[0];
    if (!defaultModel && minimaxReady && firstMinimaxModel) {
      defaultModel = { providerId: 'minimax', modelId: firstMinimaxModel };
    }

    return {
      minimaxSource,
      minimaxReady,
      minimaxModels,
      ...(defaultModel ? { defaultModel } : {}),
      providers,
    };
  }

  /**
   * Collects configured provider API keys, active OAuth tokens, and known provider key env vars
   * for in-process redaction (`redactWorkerText`) without ever logging or persisting secrets.
   */
  collectConfiguredSecrets(): readonly string[] {
    const secrets = new Set<string>();
    const addSecret = (raw: string | undefined): void => {
      const trimmed = raw?.trim();
      if (trimmed && trimmed.length >= 6) {
        secrets.add(trimmed);
      }
    };

    try {
      const cfg = this.readIsolatedRuntimeConfig();
      if (typeof cfg?.minimax_api?.apiKey === 'string') {
        const probe = probeProviderCredential({
          field: 'minimax_api.apiKey',
          provider: MINIMAX_API_PROVIDER_ID,
          value: cfg.minimax_api.apiKey,
        });
        addSecret(probe.secret);
      }
      for (const [providerKey, provider] of Object.entries(
        cfg?.custom_provider ?? {},
      )) {
        if (!provider || typeof provider.options?.apiKey !== 'string') continue;
        const probe = probeProviderCredential({
          field: 'options.apiKey',
          provider: `${CUSTOM_PROVIDER_PREFIX}${providerKey}`,
          value: provider.options.apiKey,
        });
        addSecret(probe.secret);
      }
    } catch {
      // Best-effort secret collection; never break worker execution on malformed config.
    }

    try {
      const auth = this.getRuntimeAuthContext();
      addSecret(auth?.accessToken);
    } catch {
      // ignore
    }

    for (const envKey of [
      'MINIMAX_API_KEY',
      'MINIMAX_CODING_API_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'OPENROUTER_API_KEY',
      'DEEPSEEK_API_KEY',
      'XAI_API_KEY',
      'MISTRAL_API_KEY',
    ]) {
      addSecret(process.env[envKey]);
    }

    return [...secrets];
  }

  /**
   * Builds the single authoritative, Renderer-safe `ProviderStatus[]` catalog for `Settings.models.providers`.
   * Contains canonical MiniMax status (honestly showing `keyConfigured: false` & empty models when
   * unconfigured) plus all enabled runnable 4-protocol custom providers and connected Codex OAuth.
   */
  getUnifiedProviderStatuses(): readonly ProviderStatus[] {
    const catalog = this.getRunnableCliModelCatalog();
    const out: ProviderStatus[] = [
      {
        id: 'minimax',
        name: 'MiniMax',
        keyConfigured: catalog.minimaxReady,
        models: catalog.minimaxReady ? [...catalog.minimaxModels] : [],
      },
    ];
    for (const provider of catalog.providers) {
      out.push({
        id: provider.id,
        name: provider.name,
        keyConfigured: provider.keyConfigured,
        models: [...provider.models],
        supportsCustomEndpoint: true,
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      });
    }
    return out;
  }

  /**
   * Returns true if the isolated `config.yaml`, BYOK env, or active OAuth lease provides any
   * runnable live model source.
   */
  hasRunnableRuntimeSource(): boolean {
    const catalog = this.getRunnableCliModelCatalog();
    return catalog.minimaxReady || catalog.providers.length > 0;
  }

  private async withProviderMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.providerMutationChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.providerMutationChain = previous.then(
      () => gate,
      () => gate,
    );
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async requireLiveHost(): Promise<TinyBunnyRuntimeHost> {
    const host = await this.deps.ensureLiveRuntime();
    if (!host) {
      throw new HttpError(
        503,
        'RUNTIME_UNAVAILABLE',
        'Live runtime is unavailable; switch out of offline mode to manage CLI account and model providers.',
      );
    }
    return host;
  }

  private async readMiniMaxOAuthState(): Promise<CliOAuthState> {
    if (
      this.activeMiniMaxAttempt &&
      this.activeMiniMaxAttempt.state.state === 'authorizing'
    ) {
      return this.activeMiniMaxAttempt.state;
    }
    const queriedRegion = this.activeMiniMaxRegion;
    const core = this.getOrCreateMiniMaxOAuthCore(queriedRegion);
    try {
      const snap = await core.getStatus();
      // Guard against stale read completing after another login switched `activeMiniMaxRegion`.
      if (this.activeMiniMaxRegion !== queriedRegion) {
        return this.readMiniMaxOAuthState();
      }
      if (snap.status === 'authenticated') {
        const refreshed = await this.refreshSharedAuthLease(
          core,
          queriedRegion,
        );
        if (this.activeMiniMaxRegion !== queriedRegion) {
          return this.readMiniMaxOAuthState();
        }
        if (!refreshed.ok) {
          return {
            state: refreshed.expired ? 'expired' : 'failed',
            reason: refreshed.reason,
          };
        }
        const regionLabel =
          (snap.region ?? queriedRegion) === 'en'
            ? 'MiniMax Global'
            : 'MiniMax China';
        return {
          state: 'signed-in',
          displayName: regionLabel,
          ...(snap.expiresAtMs
            ? { expiresAt: new Date(snap.expiresAtMs).toISOString() }
            : {}),
        };
      }
      if (snap.status === 'expired') {
        if (this.sharedAuthLease?.region === queriedRegion) {
          this.sharedAuthLease = undefined;
        }
        return {
          state: 'expired',
          reason: 'MiniMax OAuth session expired; sign in again.',
        };
      }
      if (snap.status === 'authorizing' && this.activeMiniMaxAttempt) {
        return this.activeMiniMaxAttempt.state;
      }
    } catch (error) {
      return {
        state: 'failed',
        reason:
          error instanceof Error
            ? error.message
            : 'Unable to read MiniMax OAuth status.',
      };
    }
    if (this.lastMiniMaxOAuthFailure) {
      return this.lastMiniMaxOAuthFailure;
    }
    return { state: 'signed-out' };
  }

  private async readCodexOAuthState(
    host?: TinyBunnyRuntimeHost,
  ): Promise<CliOAuthState> {
    if (!host) return { state: 'unavailable', reason: 'Runtime unavailable.' };
    try {
      const status = await host.cliService.getCodexOAuthStatus();
      const mapped = mapCodexStatus(status).state;
      const nextConnected = mapped.state === 'signed-in';
      const prevConnected = this.codexOAuthConnected;
      this.codexOAuthConnected = nextConnected;
      if (prevConnected !== undefined && prevConnected !== nextConnected) {
        await this.deps.onModelsOrProvidersChanged?.().catch(() => undefined);
      }
      return mapped;
    } catch {
      return { state: 'unavailable', reason: 'Codex OAuth is unavailable.' };
    }
  }

  async getStatus(): Promise<CliAccountStatus> {
    const host = await this.deps.ensureLiveRuntime();
    const [miniMaxOAuth, codex] = await Promise.all([
      this.readMiniMaxOAuthState(),
      this.readCodexOAuthState(host),
    ]);
    const cfg = this.readIsolatedRuntimeConfig();
    const policy = this.resolveMiniMaxCredentialPolicy(cfg, {
      oauthReadyOverride: miniMaxOAuth.state === 'signed-in',
    });
    const apiKeySource = policy.apiKeySource;
    let source: MiniMaxModelSource;
    if (policy.explicitSource) {
      source = policy.explicitSource;
    } else if (miniMaxOAuth.state === 'signed-in') {
      source = 'token_plan';
    } else if (host) {
      try {
        source = await host.cliService.getMiniMaxModelSource();
      } catch {
        source = policy.minimaxSource;
      }
    } else {
      source = policy.minimaxSource;
    }
    return {
      minimax: {
        source,
        oauth: miniMaxOAuth,
        apiKeySource,
      },
      codex,
    };
  }

  async setMiniMaxModelSource(
    source: MiniMaxModelSource,
  ): Promise<CliAccountStatus> {
    const host = await this.requireLiveHost();
    return this.withProviderMutationLock(async () => {
      try {
        await host.cliService.setMiniMaxModelSource({ source });
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to switch MiniMax model source.');
      }
      await this.deps.onModelsOrProvidersChanged?.();
      return this.getStatus();
    });
  }

  async setMiniMaxApiKey(
    input: CoreSetMiniMaxApiKeyInput,
  ): Promise<CliAccountStatus> {
    const host = await this.requireLiveHost();
    const apiKey = input.apiKey.trim();
    if (!apiKey) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'MiniMax API key must not be empty.',
      );
    }
    let normalizedBaseUrl: string | undefined;
    if (input.baseUrl !== undefined && input.baseUrl.trim() !== '') {
      normalizedBaseUrl = validateSafeEndpointUrl(
        input.baseUrl,
        'minimax_api.baseURL',
      );
    }

    return this.withProviderMutationLock(async () => {
      try {
        if (normalizedBaseUrl !== undefined) {
          // Commit key, baseURL, and optional source switch in a single atomic config transaction.
          await updateLocalByokConfig((draft) => {
            draft.minimax_api = {
              ...(draft.minimax_api ?? {}),
              apiKey,
              baseURL: normalizedBaseUrl,
            };
            if (input.saveAndUse) {
              draft.minimaxModelSource = 'minimax_api_key';
            }
          });
        } else {
          // Strictly forward `saveAndUse` without forcibly overwriting Token Plan.
          await host.cliService.upsertMiniMaxApiKey({
            apiKey,
            saveAndUse: input.saveAndUse,
          });
        }
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to save MiniMax API key.');
      }
      await this.deps.onModelsOrProvidersChanged?.();
      return this.getStatus();
    });
  }

  async setMiniMaxBaseUrl(
    input: CoreSetMiniMaxBaseUrlInput,
  ): Promise<CliAccountStatus> {
    await this.requireLiveHost();
    const normalized =
      input.baseUrl === null || input.baseUrl.trim() === ''
        ? undefined
        : validateSafeEndpointUrl(input.baseUrl, 'minimax_api.baseURL');

    return this.withProviderMutationLock(async () => {
      try {
        await updateLocalByokConfig((draft) => {
          if (normalized) {
            draft.minimax_api = {
              ...(draft.minimax_api ?? {}),
              baseURL: normalized,
            };
          } else if (draft.minimax_api) {
            delete draft.minimax_api.baseURL;
          }
        });
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to update MiniMax API baseURL.');
      }
      await this.deps.onModelsOrProvidersChanged?.();
      return this.getStatus();
    });
  }

  async removeMiniMaxApiKey(): Promise<CliAccountStatus> {
    const host = await this.requireLiveHost();
    return this.withProviderMutationLock(async () => {
      try {
        await host.cliService.deleteUserModelProvider({
          providerId: MINIMAX_API_PROVIDER_ID,
        });
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to remove MiniMax API key.');
      }
      await this.deps.onModelsOrProvidersChanged?.();
      return this.getStatus();
    });
  }

  async startOAuth(input: CliOAuthStartInput): Promise<CoreOAuthStartResponse> {
    if (input.provider === 'codex') {
      const host = await this.requireLiveHost();
      try {
        const started = await host.cliService.startCodexOAuthLogin({
          method: 'browser',
        });
        const mapped = mapCodexStatus(started);
        const nextConnected = mapped.state.state === 'signed-in';
        if (nextConnected && this.codexOAuthConnected !== true) {
          this.codexOAuthConnected = true;
          await this.deps.onModelsOrProvidersChanged?.();
        }
        return mapped;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to start Codex OAuth login.');
      }
    }

    // MiniMax OAuth uses the shared MCodeOAuthCore (NEVER Codex OAuth).
    // Keep `activeMiniMaxRegion` and any existing active lease intact until the new login succeeds.
    const pendingRegion: 'cn' | 'en' = input.region === 'global' ? 'en' : 'cn';
    const core = this.getOrCreateMiniMaxOAuthCore(pendingRegion);
    this.lastMiniMaxOAuthFailure = undefined;

    if (this.activeMiniMaxAttempt) {
      if (
        this.activeMiniMaxAttempt.state.state === 'authorizing' &&
        this.activeMiniMaxAttempt.region === pendingRegion
      ) {
        return {
          state: this.activeMiniMaxAttempt.state,
          ...(this.activeMiniMaxAttempt.launch
            ? { launch: this.activeMiniMaxAttempt.launch }
            : {}),
        };
      }
      await this.activeMiniMaxAttempt.core.cancelLogin().catch(() => undefined);
      this.activeMiniMaxAttempt = undefined;
    }

    const attemptId = `oauth-mm-${randomUUID().slice(0, 12)}`;

    let resolvePrompt!: (result: CoreOAuthStartResponse) => void;
    let promptSettled = false;
    const promptReady = new Promise<CoreOAuthStartResponse>((resolve) => {
      resolvePrompt = (res) => {
        if (promptSettled) return;
        promptSettled = true;
        resolve(res);
      };
    });

    const attempt: ActiveMiniMaxOAuthAttempt = {
      attemptId,
      region: pendingRegion,
      interaction: input.interaction,
      core,
      promise: Promise.resolve(),
      state: {
        state: 'authorizing',
        attemptId,
        interaction: input.interaction,
      },
    };
    this.activeMiniMaxAttempt = attempt;

    const loginPromise = core
      .login({
        onDeviceAuthorization: (prompt: DeviceAuthorizationPrompt) => {
          const expiresAt = new Date(
            Date.now() + prompt.expiresInSec * 1_000,
          ).toISOString();
          const authorizingState: CliOAuthState = {
            state: 'authorizing',
            attemptId,
            interaction: input.interaction,
            expiresAt,
          };
          const launch: CoreOAuthStartResponse['launch'] = {
            verificationUrl: prompt.verificationUri,
            ...(prompt.verificationUriComplete
              ? { verificationUrlComplete: prompt.verificationUriComplete }
              : {}),
            userCode: prompt.userCode,
            expiresAt,
          };
          attempt.state = authorizingState;
          attempt.launch = launch;
          resolvePrompt({ state: authorizingState, launch });
        },
      })
      .then(async () => {
        const refreshed = await this.refreshSharedAuthLease(
          core,
          pendingRegion,
        );
        if (!refreshed.ok) {
          const failedState: CliOAuthState = {
            state: refreshed.expired ? 'expired' : 'failed',
            reason: refreshed.reason,
          };
          attempt.state = failedState;
          attempt.launch = undefined;
          this.lastMiniMaxOAuthFailure = failedState;
          resolvePrompt({ state: failedState });
          return;
        }
        // Atomically commit region switch & lease only after token lease succeeds.
        this.activeMiniMaxRegion = pendingRegion;
        this.persistRegionPreference(pendingRegion);
        this.authRestored = true;
        await this.notifyRuntimeAuthChanged();
        await this.deps.onModelsOrProvidersChanged?.().catch(() => undefined);
        const snap = await core.getStatus().catch(() => undefined);
        const signedIn: CliOAuthState = {
          state: 'signed-in',
          displayName:
            pendingRegion === 'en' ? 'MiniMax Global' : 'MiniMax China',
          ...(snap?.expiresAtMs
            ? { expiresAt: new Date(snap.expiresAtMs).toISOString() }
            : {}),
        };
        attempt.state = signedIn;
        attempt.launch = undefined;
        resolvePrompt({ state: signedIn });
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        const terminal: CliOAuthState =
          error instanceof AuthLoginCancelledError
            ? { state: 'cancelled', reason: 'Authorization was cancelled.' }
            : /expired/iu.test(message)
              ? { state: 'expired', reason: message }
              : { state: 'failed', reason: message };
        attempt.state = terminal;
        attempt.launch = undefined;
        this.lastMiniMaxOAuthFailure = terminal;
        resolvePrompt({ state: terminal });
      });

    // Replace placeholder promise reference on attempt.
    (attempt as { promise: Promise<void> }).promise = loginPromise;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const outcome = await Promise.race([
        promptReady,
        new Promise<CoreOAuthStartResponse>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve({
              state: {
                state: 'failed',
                reason:
                  'Timed out waiting for authorization link; please retry.',
              },
            });
          }, OAUTH_START_PROMPT_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (timedOut) {
        await core.cancelLogin().catch(() => undefined);
        if (this.activeMiniMaxAttempt === attempt) {
          this.activeMiniMaxAttempt = undefined;
        }
        this.lastMiniMaxOAuthFailure = outcome.state;
      }
      return outcome;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async cancelOAuth(input: CoreOAuthCancelInput): Promise<CliOAuthState> {
    if (input.provider === 'codex') {
      const host = await this.requireLiveHost();
      try {
        const status = await host.cliService.cancelCodexOAuthLogin(
          input.attemptId,
        );
        const mapped = mapCodexStatus(status).state;
        const nextConnected = mapped.state === 'signed-in';
        if (this.codexOAuthConnected !== nextConnected) {
          this.codexOAuthConnected = nextConnected;
          await this.deps.onModelsOrProvidersChanged?.().catch(() => undefined);
        }
        return mapped;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to cancel Codex OAuth login.');
      }
    }

    const active = this.activeMiniMaxAttempt;
    if (!active || active.attemptId !== input.attemptId) {
      return this.readMiniMaxOAuthState();
    }
    if (active.state.state !== 'authorizing') {
      const terminal = active.state;
      if (this.activeMiniMaxAttempt === active) {
        this.activeMiniMaxAttempt = undefined;
      }
      return terminal;
    }
    await active.core.cancelLogin().catch(() => undefined);
    await active.promise.catch(() => undefined);
    if (this.activeMiniMaxAttempt === active) {
      this.activeMiniMaxAttempt = undefined;
    }
    // Report the real terminal state: if login completed before cancellation landed, return `signed-in`.
    const finalState = active.state as CliOAuthState;
    if (finalState.state === 'signed-in') {
      return finalState;
    }
    const cancelledState: CliOAuthState = {
      state: 'cancelled',
      reason: 'Authorization was cancelled.',
    };
    this.lastMiniMaxOAuthFailure = cancelledState;
    return cancelledState;
  }

  async completeOAuth(input: CoreOAuthCompleteInput): Promise<CliOAuthState> {
    if (input.provider === 'codex') {
      const host = await this.requireLiveHost();
      return this.readCodexOAuthState(host);
    }

    const active = this.activeMiniMaxAttempt;
    if (active && active.attemptId === input.attemptId) {
      // Wait briefly for in-flight device-code polling to settle if already authorized by user.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          active.promise.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_500);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (active.state.state !== 'authorizing') {
        if (this.activeMiniMaxAttempt === active) {
          this.activeMiniMaxAttempt = undefined;
        }
        return active.state;
      }
      return active.state;
    }
    return this.readMiniMaxOAuthState();
  }

  async logoutOAuth(
    input: CoreOAuthLogoutInput,
  ): Promise<CoreOAuthLogoutResponse> {
    if (input.provider === 'codex') {
      const host = await this.requireLiveHost();
      try {
        const status = await host.cliService.getCodexOAuthStatus();
        if (status.state === 'pending' && status.loginId) {
          await host.cliService.cancelCodexOAuthLogin(status.loginId);
        }
        try {
          await host.cliService.deleteUserModelProvider({
            providerId: OPENAI_CODEX_PROVIDER_ID,
          });
        } catch (deleteError) {
          const mapped = mapRuntimeError(
            deleteError,
            'Failed to remove Codex OAuth provider.',
          );
          if (mapped.status !== 404) {
            throw mapped;
          }
        }
        const after = await host.cliService.getCodexOAuthStatus();
        const mappedAfter = mapCodexStatus(after).state;
        if (
          mappedAfter.state === 'signed-in' ||
          mappedAfter.state === 'authorizing'
        ) {
          throw new HttpError(
            502,
            'LOGOUT_FAILED',
            'Codex OAuth remained connected after logout.',
          );
        }
        this.codexOAuthConnected = false;
        await this.deps.onModelsOrProvidersChanged?.();
        return { state: mappedAfter };
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to sign out of Codex OAuth.');
      }
    }

    if (this.activeMiniMaxAttempt) {
      await this.activeMiniMaxAttempt.core.cancelLogin().catch(() => undefined);
      await this.activeMiniMaxAttempt.promise.catch(() => undefined);
      this.activeMiniMaxAttempt = undefined;
    }
    const logoutRegion =
      this.sharedAuthLease?.region ?? this.activeMiniMaxRegion;
    const core = this.getOrCreateMiniMaxOAuthCore(logoutRegion);
    await core.logout({ revoke: true });
    this.sharedAuthLease = undefined;
    this.lastMiniMaxOAuthFailure = undefined;
    this.activeMiniMaxRegion = logoutRegion;
    this.persistRegionPreference(logoutRegion);
    await this.notifyRuntimeAuthChanged();
    await this.deps.onModelsOrProvidersChanged?.();
    return {
      state: { state: 'signed-out' },
      logoutUrl: MINIMAX_LOGOUT_URLS[logoutRegion],
    };
  }

  async listProviderPresets(): Promise<readonly CliProviderPreset[]> {
    const host = await this.requireLiveHost();
    try {
      const presets = await host.cliService.listProviderPresets();
      const out: CliProviderPreset[] = [];
      for (const preset of presets) {
        const protocol = toProtocol(preset.apiFormat);
        if (!protocol) continue;
        out.push({
          id: preset.providerId,
          name: preset.name,
          protocol,
          ...(preset.baseUrl ? { baseUrl: preset.baseUrl } : {}),
        });
      }
      return out;
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to list provider presets.');
    }
  }

  async listProviders(): Promise<readonly CliProviderView[]> {
    const host = await this.requireLiveHost();
    try {
      const rawList = await host.cliService.listUserModelProviders();
      const views: CliProviderView[] = [];
      for (const raw of rawList) {
        const view = mapProviderView(raw);
        if (view) views.push(view);
      }
      return views;
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to list user model providers.');
    }
  }

  private async findRawProviderOrThrow(
    host: TinyBunnyRuntimeHost,
    providerId: string,
  ): Promise<Record<string, unknown>> {
    const rawList = await host.cliService.listUserModelProviders();
    const found = rawList.find((item) => item.providerId === providerId);
    if (!found) {
      throw new HttpError(
        404,
        'PROVIDER_NOT_FOUND',
        `Provider "${providerId}" was not found.`,
      );
    }
    return found;
  }

  private assertRevisionMatches(
    rawProvider: Record<string, unknown>,
    expectedRevision: string,
  ): void {
    const currentRevision =
      typeof rawProvider.configRevision === 'string'
        ? rawProvider.configRevision
        : '';
    if (
      !expectedRevision.trim() ||
      currentRevision !== expectedRevision.trim()
    ) {
      throw new HttpError(
        409,
        'PROVIDER_REVISION_CONFLICT',
        `Provider configuration changed (expected revision "${expectedRevision}", current is "${currentRevision}").`,
      );
    }
  }

  private resolveCreateApiKey(
    baseUrl: string,
    apiKey: string | undefined,
  ): string {
    const trimmed = apiKey?.trim();
    if (trimmed) return trimmed;
    const parsed = new URL(baseUrl);
    if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
      return 'local-byok';
    }
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'API key is required for non-loopback model providers.',
    );
  }

  async createProvider(
    draft: CoreProviderSecretDraft,
  ): Promise<CliProviderView> {
    const host = await this.requireLiveHost();
    const baseUrl = validateSafeEndpointUrl(draft.baseUrl, 'provider.baseUrl');
    const apiKey = this.resolveCreateApiKey(baseUrl, draft.apiKey);
    const headers = sanitizeCustomHeaders(draft.headers);
    const models = draft.models.map((m) => ({
      modelId: m.id.trim(),
      ...(m.displayName?.trim() ? { displayName: m.displayName.trim() } : {}),
    }));

    return this.withProviderMutationLock(async () => {
      try {
        const created = (await host.cliService.createUserModelProvider({
          name: draft.name.trim(),
          baseUrl,
          apiKey,
          apiFormat: draft.protocol,
          ...(headers ? { headers } : {}),
          models,
          saveAndUse: false,
        } as Parameters<
          typeof host.cliService.createUserModelProvider
        >[0])) as Record<string, unknown>;
        let finalRaw = created;
        if (draft.enabled === false && typeof created.providerId === 'string') {
          finalRaw = (await host.cliService.updateUserModelProvider({
            providerId: created.providerId,
            enabled: false,
          })) as Record<string, unknown>;
        }
        const view = mapProviderView(finalRaw);
        if (!view) {
          throw new HttpError(
            500,
            'INTERNAL_ERROR',
            'Runtime returned an invalid provider view.',
          );
        }
        await this.deps.onModelsOrProvidersChanged?.();
        return view;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to create model provider.');
      }
    });
  }

  async updateProvider(
    id: string,
    input: CoreProviderUpdateInput,
  ): Promise<CliProviderView> {
    const host = await this.requireLiveHost();
    const baseUrl = validateSafeEndpointUrl(
      input.provider.baseUrl,
      'provider.baseUrl',
    );
    const headers = sanitizeCustomHeaders(input.provider.headers);
    const models = input.provider.models.map((m) => ({
      modelId: m.id.trim(),
      ...(m.displayName?.trim() ? { displayName: m.displayName.trim() } : {}),
    }));

    return this.withProviderMutationLock(async () => {
      const existing = await this.findRawProviderOrThrow(host, id);
      this.assertRevisionMatches(existing, input.expectedRevision);

      try {
        const updated = (await host.cliService.updateUserModelProvider({
          providerId: id,
          name: input.provider.name.trim(),
          baseUrl,
          apiFormat: input.provider.protocol,
          enabled: input.provider.enabled,
          models,
          ...(input.provider.apiKey !== undefined
            ? { apiKey: input.provider.apiKey }
            : {}),
          ...(headers ? { headers } : {}),
          ...(input.provider.removeHeaders?.length
            ? { removeHeaders: [...input.provider.removeHeaders] }
            : {}),
        } as Parameters<
          typeof host.cliService.updateUserModelProvider
        >[0])) as Record<string, unknown>;
        const view = mapProviderView(updated);
        if (!view) {
          throw new HttpError(
            500,
            'INTERNAL_ERROR',
            'Runtime returned an invalid provider view.',
          );
        }
        await this.deps.onModelsOrProvidersChanged?.();
        return view;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to update model provider.');
      }
    });
  }

  async deleteProvider(
    id: string,
    input: CoreProviderDeleteInput,
  ): Promise<void> {
    const host = await this.requireLiveHost();
    return this.withProviderMutationLock(async () => {
      const existing = await this.findRawProviderOrThrow(host, id);
      this.assertRevisionMatches(existing, input.expectedRevision);
      try {
        await host.cliService.deleteUserModelProvider({ providerId: id });
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to delete model provider.');
      }
      await this.deps.onModelsOrProvidersChanged?.();
    });
  }

  private pruneExpiredCandidates(): void {
    const now = Date.now();
    for (const [id, entry] of this.candidates.entries()) {
      if (entry.expiresAtMs <= now) {
        this.candidates.delete(id);
      }
    }
    while (this.candidates.size > MAX_STORED_CANDIDATES) {
      const oldest = this.candidates.keys().next().value;
      if (oldest === undefined) break;
      this.candidates.delete(oldest);
    }
    for (const [id, entry] of this.savedCandidateResults.entries()) {
      if (entry.expiresAtMs <= now) {
        this.savedCandidateResults.delete(id);
      }
    }
    while (this.savedCandidateResults.size > MAX_STORED_CANDIDATES) {
      const oldest = this.savedCandidateResults.keys().next().value;
      if (oldest === undefined) break;
      this.savedCandidateResults.delete(oldest);
    }
  }

  private toCandidateTargetKey(target: CliProviderCandidateTarget): string {
    return target.kind === 'existing'
      ? `existing:${target.providerId}@${target.expectedRevision}`
      : 'new';
  }

  async discoverProviderModels(
    input: CoreProviderDiscoverInput,
  ): Promise<CliProviderCandidate> {
    const host = await this.requireLiveHost();
    const baseUrl = validateSafeEndpointUrl(
      input.provider.baseUrl,
      'provider.baseUrl',
    );
    const headers = sanitizeCustomHeaders(input.provider.headers);
    const removeHeaders = input.provider.removeHeaders
      ?.map((h) => h.trim())
      .filter((h) => h.length > 0);

    let resolvedApiKey: string | undefined;
    let discoverPayload: Record<string, unknown>;
    if (input.target.kind === 'existing') {
      const existing = await this.findRawProviderOrThrow(
        host,
        input.target.providerId,
      );
      this.assertRevisionMatches(existing, input.target.expectedRevision);
      resolvedApiKey = input.provider.apiKey?.trim() || undefined;
      discoverPayload = {
        providerId: input.target.providerId,
        expectedRevision: input.target.expectedRevision,
        baseUrl,
        apiFormat: input.provider.protocol,
        ...(resolvedApiKey ? { apiKey: resolvedApiKey } : {}),
        ...(headers ? { headers } : {}),
        ...(removeHeaders?.length ? { removeHeaders } : {}),
      };
    } else {
      resolvedApiKey = this.resolveCreateApiKey(baseUrl, input.provider.apiKey);
      discoverPayload = {
        name: input.provider.name.trim(),
        baseUrl,
        apiKey: resolvedApiKey,
        apiFormat: input.provider.protocol,
        ...(headers ? { headers } : {}),
      };
    }

    try {
      const discovered = await host.cliService.discoverUserModelsCandidate(
        discoverPayload as Parameters<
          typeof host.cliService.discoverUserModelsCandidate
        >[0],
      );
      const discoveredMap = new Map<
        string,
        {
          readonly modelId: string;
          readonly displayName?: string;
          readonly raw: Record<string, unknown>;
        }
      >();
      const models: Array<{
        readonly id: string;
        readonly displayName?: string;
      }> = [];
      for (const item of discovered) {
        const modelId = item.modelId?.trim();
        if (!modelId || discoveredMap.has(modelId)) continue;
        const displayName = item.displayName?.trim() || undefined;
        discoveredMap.set(modelId, {
          modelId,
          ...(displayName ? { displayName } : {}),
          raw: item as unknown as Record<string, unknown>,
        });
        models.push({
          id: modelId,
          ...(displayName ? { displayName } : {}),
        });
      }

      this.pruneExpiredCandidates();
      const candidateId = `cand-${randomUUID().slice(0, 12)}`;
      this.candidates.set(candidateId, {
        candidateId,
        target: input.target,
        provider: {
          ...input.provider,
          baseUrl,
          ...(headers ? { headers } : {}),
          ...(removeHeaders?.length ? { removeHeaders } : {}),
        },
        ...(resolvedApiKey ? { resolvedApiKey } : {}),
        discoveredModels: discoveredMap,
        expiresAtMs: Date.now() + CANDIDATE_TTL_MS,
      });

      return {
        candidateId,
        models,
      };
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to discover models from provider.');
    }
  }

  async saveProviderCandidate(
    candidateId: string,
    input: CoreProviderSaveCandidateInput,
  ): Promise<CliProviderView> {
    const host = await this.requireLiveHost();
    return this.withProviderMutationLock(async () => {
      this.pruneExpiredCandidates();

      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const rawId of input.modelIds) {
        const trimmed = rawId.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        uniqueIds.push(trimmed);
      }
      if (uniqueIds.length === 0) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'At least one modelId must be selected.',
        );
      }

      const targetKey = this.toCandidateTargetKey(input.target);
      const modelIdsKey = JSON.stringify(uniqueIds);
      const skipConnectionTest = Boolean(input.skipConnectionTest);
      const idempotentHit = this.savedCandidateResults.get(candidateId);
      if (
        idempotentHit &&
        idempotentHit.targetKey === targetKey &&
        idempotentHit.modelIdsKey === modelIdsKey &&
        idempotentHit.skipConnectionTest === skipConnectionTest
      ) {
        return idempotentHit.view;
      }

      const stored = this.candidates.get(candidateId);
      if (!stored) {
        throw new HttpError(
          404,
          'CANDIDATE_EXPIRED',
          'Model discovery candidate expired or was already saved; please discover again.',
        );
      }
      if (this.toCandidateTargetKey(stored.target) !== targetKey) {
        throw new HttpError(
          409,
          'CANDIDATE_TARGET_MISMATCH',
          'Candidate target does not match the discovered provider target.',
        );
      }

      if (input.target.kind === 'existing') {
        const existing = await this.findRawProviderOrThrow(
          host,
          input.target.providerId,
        );
        this.assertRevisionMatches(existing, input.target.expectedRevision);
      }

      const models = uniqueIds.map((modelId) => {
        const discovered = stored.discoveredModels.get(modelId);
        if (!discovered) {
          return { modelId };
        }
        const raw = discovered.raw;
        return {
          modelId,
          ...(discovered.displayName
            ? { displayName: discovered.displayName }
            : {}),
          ...(typeof raw.reasoning === 'boolean'
            ? { reasoning: raw.reasoning }
            : {}),
          ...(Array.isArray(raw.effortOptions)
            ? { effortOptions: raw.effortOptions as string[] }
            : {}),
          ...(raw.limit && typeof raw.limit === 'object'
            ? { limit: raw.limit }
            : {}),
          ...(raw.modalities && typeof raw.modalities === 'object'
            ? { modalities: raw.modalities }
            : {}),
        };
      });

      const candidatePayload: Record<string, unknown> = {
        ...(input.target.kind === 'existing'
          ? {
              providerId: input.target.providerId,
              expectedRevision: input.target.expectedRevision,
            }
          : {}),
        name: stored.provider.name.trim(),
        baseUrl: stored.provider.baseUrl,
        apiFormat: stored.provider.protocol,
        ...(stored.resolvedApiKey ? { apiKey: stored.resolvedApiKey } : {}),
        ...(stored.provider.headers
          ? { headers: stored.provider.headers }
          : {}),
        ...(stored.provider.removeHeaders?.length
          ? { removeHeaders: [...stored.provider.removeHeaders] }
          : {}),
        models,
      };

      try {
        const saved = await host.cliService.saveUserModelProviderCandidate({
          candidate: candidatePayload as Parameters<
            typeof host.cliService.saveUserModelProviderCandidate
          >[0]['candidate'],
          modelId: uniqueIds[0],
          saveAndUse: false,
          skipConnectionTest: input.skipConnectionTest === true,
        });
        if (!saved.success || !saved.provider) {
          const status = saved.status as Record<string, unknown> | undefined;
          const errCode =
            typeof status?.lastErrorCode === 'string'
              ? status.lastErrorCode
              : 'PROVIDER_TEST_FAILED';
          const errMsg =
            typeof status?.lastErrorMessage === 'string'
              ? status.lastErrorMessage
              : 'Provider connection test failed while saving candidate.';
          throw new HttpError(502, errCode, errMsg);
        }

        this.candidates.delete(candidateId);
        let finalRaw = saved.provider;
        if (
          stored.provider.enabled === false &&
          typeof finalRaw.providerId === 'string'
        ) {
          finalRaw = (await host.cliService.updateUserModelProvider({
            providerId: finalRaw.providerId,
            enabled: false,
          })) as Record<string, unknown>;
        }
        const view = mapProviderView(finalRaw);
        if (!view) {
          throw new HttpError(
            500,
            'INTERNAL_ERROR',
            'Runtime returned an invalid provider view.',
          );
        }
        this.savedCandidateResults.set(candidateId, {
          targetKey,
          modelIdsKey,
          skipConnectionTest,
          view,
          expiresAtMs: Date.now() + SAVED_CANDIDATE_IDEMPOTENCY_TTL_MS,
        });
        await this.deps.onModelsOrProvidersChanged?.();
        return view;
      } catch (error) {
        throw mapRuntimeError(
          error,
          'Failed to save discovered model provider candidate.',
        );
      }
    });
  }

  async testProvider(
    id: string,
    input: CoreProviderTestInput = {},
  ): Promise<CliProviderTestResult> {
    const host = await this.requireLiveHost();
    await this.findRawProviderOrThrow(host, id);
    try {
      const rawOutcome = input.modelId?.trim()
        ? await host.cliService.testUserModel({
            providerId: id,
            modelId: input.modelId.trim(),
          })
        : await host.cliService.testUserModelProvider({ providerId: id });
      return mapTestOutcome(rawOutcome);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const mapped = mapRuntimeError(
        error,
        'Provider connectivity test failed.',
      );
      if (mapped.status === 404) {
        return { ok: false, code: 'model-unavailable' };
      }
      if (mapped.status === 401 || mapped.status === 403) {
        return { ok: false, code: 'unauthorized' };
      }
      return { ok: false, code: 'unreachable' };
    }
  }

  async listModels(
    conversationId?: string,
  ): Promise<readonly CliModelOption[]> {
    const host = await this.requireLiveHost();
    const sessionId = conversationId
      ? await this.deps.resolveConversationRuntimeSessionId(conversationId)
      : undefined;
    try {
      const rawModels = await host.cliService.listModels(
        sessionId ? { sessionId } : undefined,
      );
      const out: CliModelOption[] = [];
      for (const item of rawModels) {
        const mapped = mapModelOption(item);
        if (mapped) out.push(mapped);
      }
      return out;
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to list available models.');
    }
  }

  async selectModel(input: CoreSelectModelInput): Promise<CliModelSelection> {
    const host = await this.requireLiveHost();
    const sessionId = input.conversationId
      ? await this.deps.resolveConversationRuntimeSessionId(
          input.conversationId,
        )
      : undefined;
    if (input.conversationId && !sessionId) {
      throw new HttpError(
        404,
        'CONVERSATION_NOT_FOUND',
        `Unable to resolve runtime session for conversation "${input.conversationId}".`,
      );
    }

    const { providerId, modelId, variant, thinking, contextLimit } =
      input.selection;
    const effort = thinking?.effort?.trim();
    const requestPayload = {
      providerId: providerId.trim(),
      modelId: modelId.trim(),
      // Preserve explicit empty string `''` (thinking off) distinct from `undefined` (omitted).
      ...(variant !== undefined ? { variant } : {}),
      ...(effort ? { thinking: { effort } } : {}),
      ...(contextLimit !== undefined ? { contextLimit } : {}),
      ...(sessionId ? { sessionId } : {}),
    };

    try {
      const ok = await host.cliService.selectModel(
        requestPayload as Parameters<typeof host.cliService.selectModel>[0],
      );
      if (!ok) {
        throw new HttpError(
          400,
          'MODEL_SELECT_FAILED',
          'Runtime rejected the requested model selection.',
        );
      }
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to select model.');
    }

    // Read back effective model selection from runtime catalog (never swallow readback errors).
    let catalog: readonly unknown[];
    try {
      catalog = await host.cliService.listModels(
        sessionId ? { sessionId } : undefined,
      );
    } catch (error) {
      throw mapRuntimeError(
        error,
        'Model selection was written, but confirming the effective selection failed.',
      );
    }
    const selectedRaw = catalog.find((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const rec = entry as Record<string, unknown>;
      return rec.selected === true;
    }) as Record<string, unknown> | undefined;
    if (!selectedRaw) {
      throw new HttpError(
        502,
        'MODEL_SELECT_UNCONFIRMED',
        'Runtime did not report an active selected model after selection.',
      );
    }

    const effectiveProviderId =
      typeof selectedRaw.providerId === 'string'
        ? selectedRaw.providerId
        : requestPayload.providerId;
    const effectiveModelId =
      typeof selectedRaw.modelId === 'string'
        ? selectedRaw.modelId
        : requestPayload.modelId;
    // Prefer authoritative readback variant (preserving explicit empty string `''` when reported).
    const readbackVariant =
      typeof selectedRaw.selectedVariant === 'string'
        ? selectedRaw.selectedVariant
        : undefined;
    const effectiveVariant =
      readbackVariant !== undefined ? readbackVariant : variant;
    const effectiveEffort =
      typeof selectedRaw.selectedEffort === 'string' &&
      selectedRaw.selectedEffort.trim()
        ? selectedRaw.selectedEffort.trim()
        : effort;
    const effectiveContext =
      typeof selectedRaw.contextWindow === 'number' &&
      Number.isSafeInteger(selectedRaw.contextWindow) &&
      selectedRaw.contextWindow > 0
        ? selectedRaw.contextWindow
        : contextLimit;

    const canonicalProviderId =
      normalizeMiniMaxProviderAlias(effectiveProviderId);
    await this.deps.onModelsOrProvidersChanged?.(
      !input.conversationId
        ? {
            reason: 'global-model-selected',
            globalDefaultModel: {
              providerId: canonicalProviderId,
              modelId: effectiveModelId,
            },
          }
        : {
            reason: 'session-model-selected',
            conversationId: input.conversationId,
            model: {
              providerId: canonicalProviderId,
              modelId: effectiveModelId,
            },
          },
    );

    return {
      providerId: effectiveProviderId,
      modelId: effectiveModelId,
      ...(effectiveVariant !== undefined ? { variant: effectiveVariant } : {}),
      ...(effectiveEffort ? { thinking: { effort: effectiveEffort } } : {}),
      ...(effectiveContext !== undefined
        ? { contextLimit: effectiveContext }
        : {}),
    };
  }

  async setModelFavorite(
    input: CoreSetModelFavoriteInput,
  ): Promise<{ readonly favorite: boolean }> {
    const host = await this.requireLiveHost();
    try {
      const ok = await host.cliService.setModelFavorite({
        providerId: input.providerId.trim(),
        modelId: input.modelId.trim(),
        favorite: input.favorite,
      });
      if (!ok) {
        throw new HttpError(
          503,
          'FAVORITES_UNAVAILABLE',
          'Model favorite store is unavailable.',
        );
      }
      return { favorite: input.favorite };
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to update model favorite.');
    }
  }

  private mapAdvisorView(raw: {
    readonly enabled: boolean;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly thinking?: { readonly effort: string };
    readonly contextLimit?: number;
  }): CliAdvisorState {
    if (!raw.providerId || !raw.modelId) {
      return { enabled: raw.enabled };
    }
    return {
      enabled: raw.enabled,
      model: {
        providerId: raw.providerId,
        modelId: raw.modelId,
        ...(raw.thinking?.effort
          ? { thinking: { effort: raw.thinking.effort } }
          : {}),
        ...(raw.contextLimit !== undefined
          ? { contextLimit: raw.contextLimit }
          : {}),
      },
    };
  }

  async getAdvisor(conversationId?: string): Promise<CliAdvisorState> {
    const host = await this.requireLiveHost();
    const sessionId = conversationId
      ? await this.deps.resolveConversationRuntimeSessionId(conversationId)
      : undefined;
    try {
      const view = await host.cliService.getAdvisor(
        sessionId ? { sessionId } : undefined,
      );
      return this.mapAdvisorView(view);
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to read advisor state.');
    }
  }

  async setAdvisorEnabled(enabled: boolean): Promise<CliAdvisorState> {
    const host = await this.requireLiveHost();
    try {
      const updated = await host.cliService.selectAdvisor({ enabled });
      return this.mapAdvisorView(updated);
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to update advisor enabled state.');
    }
  }

  async selectAdvisor(input: CoreSelectAdvisorInput): Promise<CliAdvisorState> {
    if (input.model.variant !== undefined) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Advisor selection does not support variant; configure thinking.effort instead.',
      );
    }
    const host = await this.requireLiveHost();
    const sessionId = input.conversationId
      ? await this.deps.resolveConversationRuntimeSessionId(
          input.conversationId,
        )
      : undefined;
    if (input.conversationId && !sessionId) {
      throw new HttpError(
        404,
        'CONVERSATION_NOT_FOUND',
        `Unable to resolve runtime session for conversation "${input.conversationId}".`,
      );
    }

    const effort = input.model.thinking?.effort?.trim();
    try {
      const updated = await host.cliService.selectAdvisor({
        enabled: true,
        providerId: input.model.providerId.trim(),
        modelId: input.model.modelId.trim(),
        ...(effort ? { thinking: { effort } } : {}),
        ...(input.model.contextLimit !== undefined
          ? { contextLimit: input.model.contextLimit }
          : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      return this.mapAdvisorView(updated);
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to select advisor model.');
    }
  }

  async close(): Promise<void> {
    this.candidates.clear();
    this.savedCandidateResults.clear();
    if (this.activeMiniMaxAttempt) {
      await this.activeMiniMaxAttempt.core.cancelLogin().catch(() => undefined);
      await this.activeMiniMaxAttempt.promise.catch(() => undefined);
      this.activeMiniMaxAttempt = undefined;
    }
    this.sharedAuthLease = undefined;
    this.authRestored = false;
    this.authRestorePromise = undefined;
    this.miniMaxAuthCores.clear();
  }
}
