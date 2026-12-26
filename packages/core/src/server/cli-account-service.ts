import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  getConfig,
  probeProviderCredential,
  updateLocalByokConfig,
} from '@mavis/config';
import {
  AuthLoginCancelledError,
  AuthSessionChangedError,
  MCODE_OAUTH_SCOPES,
  MCodeOAuthCore,
  createAuthNamespace,
  createCredentialStore,
  HttpOAuthClient,
  migrateLegacyAuthNamespace,
  resolveMCodeOAuthEndpointConfig,
  type AccessTokenLease,
  type DeviceAuthorizationPrompt,
  type MCodeOAuthEndpointEnvironment,
  type OAuthClient,
} from '@mavis/oauth-core';
import type { LocalRuntimeAuthContext } from '@mavis/local-runtime-v2/process-local';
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
  CliOAuthProvider,
  CliOAuthStartInput,
  CliOAuthState,
  CliProviderCandidate,
  CliProviderCandidateTarget,
  CliProviderPreset,
  CliProviderProtocol,
  CliProviderTestResult,
  CliProviderView,
  MiniMaxModelSource,
} from '@tiny-bunny/shared-contract';

import type { TinyBunnyRuntimeHost } from '../runtime-host.js';
import type { SettingsStore } from './settings-store.js';
import { HttpError } from './validation.js';

export const SUPPORTED_CLI_PROVIDER_PROTOCOLS: ReadonlySet<CliProviderProtocol> = new Set([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]);

const MINIMAX_API_PROVIDER_ID = 'minimax_api';
const OPENAI_CODEX_PROVIDER_ID = 'custom_provider:openai-codex';
const CANDIDATE_TTL_MS = 10 * 60_000;
const MAX_STORED_CANDIDATES = 50;
const OAUTH_START_PROMPT_TIMEOUT_MS = 15_000;
const FORBIDDEN_HEADER_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const MINIMAX_LOGOUT_URLS: Readonly<Record<'cn' | 'en', string>> = {
  cn: 'https://account.minimax.cn/logout',
  en: 'https://account.minimax.io/logout',
};

export interface CliAccountServiceDeps {
  readonly dataDir: string;
  readonly settings: SettingsStore;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly resolveConversationRuntimeSessionId: (
    conversationId: string,
  ) => Promise<string | undefined>;
  readonly onModelsOrProvidersChanged?: () => Promise<void>;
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
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1';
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
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be a valid URL.`);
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
    if (!name || FORBIDDEN_HEADER_NAMES.has(name.toLowerCase()) || !HEADER_NAME_PATTERN.test(name)) {
      throw new HttpError(400, 'VALIDATION_ERROR', `Invalid custom header name "${rawName}".`);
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
    const rec = error as { status?: unknown; code?: unknown; key?: unknown; message?: unknown };
    const status =
      typeof rec.status === 'number' && rec.status >= 400 && rec.status <= 599 ? rec.status : 500;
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
      typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : fallbackMessage;
    return new HttpError(status, code, message);
  }
  return new HttpError(500, 'INTERNAL_ERROR', error instanceof Error ? error.message : fallbackMessage);
}

function mapProviderView(raw: Record<string, unknown>): CliProviderView | undefined {
  const id = typeof raw.providerId === 'string' ? raw.providerId.trim() : '';
  if (!id) return undefined;
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  if (kind === 'oauth') return undefined;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
  const protocol = toProtocol(raw.apiFormat) ?? 'openai-completions';
  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl : '';
  const enabled = raw.enabled !== false;
  const revision = typeof raw.configRevision === 'string' ? raw.configRevision : '';
  const keyConfigured = raw.hasApiKey === true;
  const rawModels = Array.isArray(raw.models) ? raw.models : [];
  const models: Array<{ readonly id: string; readonly displayName?: string }> = [];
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
  const providerId = typeof rec.providerId === 'string' ? rec.providerId.trim() : '';
  const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : '';
  if (!providerId || !modelId) return undefined;
  const displayName =
    typeof rec.displayName === 'string' && rec.displayName.trim()
      ? rec.displayName.trim()
      : modelId;

  let variants: readonly string[] | undefined;
  if (Array.isArray(rec.variants)) {
    const filtered = rec.variants.filter((v): v is string => typeof v === 'string');
    if (filtered.length > 0) variants = filtered;
  }
  if (!variants && rec.thinkingConfig && typeof rec.thinkingConfig === 'object') {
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
  if (typeof rec.contextWindow === 'number' && Number.isSafeInteger(rec.contextWindow) && rec.contextWindow > 0) {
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
    if (caps.support_image === true || caps.image === true) inputKindSet.add('image');
    if (caps.support_video === true || caps.video === true) inputKindSet.add('video');
  }
  const inputKinds = inputKindSet.size > 0 ? [...inputKindSet] : undefined;

  return {
    providerId,
    modelId,
    displayName,
    ...(variants ? { variants } : {}),
    ...(thinking ? { thinking } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
    ...(inputKinds ? { inputKinds } : {}),
    ...(rec.favorite === true ? { favorite: true } : {}),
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
  if (errorCode === 'unauthorized' || errorCode === 'http_401' || errorCode === 'http_403') {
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
  if (errorCode === 'invalid_response' || errorCode === 'unsupported' || errorCode === 'http_405') {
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
  readonly deviceCode?: { readonly userCode: string; readonly verificationUri: string; readonly expiresAt: number };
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
      const interaction: 'browser' | 'manual' = raw.method === 'device_code' ? 'manual' : 'browser';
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
                ...(raw.deviceCode?.userCode ? { userCode: raw.deviceCode.userCode } : {}),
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
  private providerMutationChain: Promise<void> = Promise.resolve();

  private miniMaxRegion: 'cn' | 'en' = 'cn';
  private readonly miniMaxAuthCores = new Map<'cn' | 'en', MCodeOAuthCore>();
  private activeMiniMaxAttempt?: ActiveMiniMaxOAuthAttempt;
  private lastMiniMaxOAuthFailure?: CliOAuthState;
  private sharedAuthLease?: AccessTokenLease;
  private sharedAuthRecovery?: Promise<void>;

  constructor(deps: CliAccountServiceDeps) {
    this.deps = deps;
    this.miniMaxRegion = this.loadPersistedRegion();
  }

  private loadPersistedRegion(): 'cn' | 'en' {
    const regionFile = path.join(this.deps.dataDir, 'auth', 'region-preference.json');
    if (existsSync(regionFile)) {
      try {
        const parsed = JSON.parse(readFileSync(regionFile, 'utf8')) as { region?: unknown };
        if (parsed.region === 'en' || parsed.region === 'cn') {
          return parsed.region;
        }
      } catch {
        // ignore corrupt preference
      }
    }
    return process.env.MAVIS_REGION === 'en' ? 'en' : 'cn';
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
    const lease = this.sharedAuthLease;
    if (!lease?.accessToken?.trim()) return undefined;
    return {
      accessToken: lease.accessToken,
      ...(lease.loginEpoch ? { loginEpoch: lease.loginEpoch } : {}),
    };
  }

  /** Runtime 401 recovery hook wired into `createTinyBunnyRuntimeHost({ authContextInvalidator })`. */
  async invalidateRuntimeAuthContext(
    rejectedAccessToken?: string,
    loginEpoch?: string,
  ): Promise<void> {
    const rejected = rejectedAccessToken?.trim();
    const current = this.sharedAuthLease?.accessToken?.trim();
    if (rejected && current && current !== rejected) return;
    if (this.sharedAuthRecovery) {
      await this.sharedAuthRecovery;
      return;
    }
    const lease = this.sharedAuthLease;
    if (!lease) return;
    if (loginEpoch && lease.loginEpoch && loginEpoch !== lease.loginEpoch) return;

    const core = this.getOrCreateMiniMaxOAuthCore(this.miniMaxRegion);
    const run = (async () => {
      try {
        const action = await core.handleUnauthorized({
          generation: lease.generation,
          ...(lease.loginEpoch ? { loginEpoch: lease.loginEpoch } : {}),
        });
        if (action === 'retry') {
          await this.refreshSharedAuthLease(core);
        } else {
          this.sharedAuthLease = undefined;
        }
      } catch (error) {
        if (error instanceof AuthSessionChangedError) {
          await this.refreshSharedAuthLease(core).catch(() => undefined);
        } else {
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

  private async refreshSharedAuthLease(core: MCodeOAuthCore): Promise<void> {
    try {
      const lease = await core.getAccessToken({
        requiredScopes: [...MCODE_OAUTH_SCOPES],
        minValidityMs: 60_000,
      });
      this.sharedAuthLease = lease;
    } catch {
      this.sharedAuthLease = undefined;
    }
  }

  private async notifyRuntimeAuthChanged(): Promise<void> {
    const host = this.deps.getLiveRuntimeHost();
    if (!host) return;
    try {
      const maybeNotify = (host.host as unknown as { notifyAuthContextChanged?: () => void })
        .notifyAuthContextChanged;
      maybeNotify?.();
    } catch {
      // ignore
    }
    try {
      const maybeRefresh = (
        host.host.apiHost as unknown as { refreshOfficialModels?: () => Promise<void> }
      ).refreshOfficialModels;
      await maybeRefresh?.();
    } catch {
      // Official refresh is fail-open in offline environments.
    }
  }

  /**
   * Returns true if the isolated `config.yaml` or live runtime already holds any enabled
   * 4-protocol custom provider, MiniMax API key, or active OAuth lease so Core can run live
   * turns even with zero MiniMax API key configured in legacy `settings.json`.
   */
  hasRunnableRuntimeSource(): boolean {
    if (this.sharedAuthLease?.accessToken) return true;
    try {
      const host = this.deps.getLiveRuntimeHost();
      const cfg = host ? host.host.apiHost.configGetter() : getConfig();
      if (cfg.minimax_api?.apiKey?.trim()) return true;
      for (const provider of Object.values(cfg.custom_provider ?? {})) {
        if (provider && provider.enabled !== false) {
          const hasModels = Object.keys(provider.models ?? {}).length > 0;
          if (hasModels) return true;
        }
      }
    } catch {
      // ignore if config hasn't initialized yet
    }
    return false;
  }

  private async withProviderMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.providerMutationChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.providerMutationChain = previous.then(() => gate, () => gate);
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

  private detectMiniMaxApiKeySource(host?: TinyBunnyRuntimeHost): 'none' | 'saved' | 'environment' {
    const cfg = host ? host.host.apiHost.configGetter() : undefined;
    const rawKey = cfg?.minimax_api?.apiKey;
    if (typeof rawKey === 'string' && rawKey.trim().length > 0) {
      const probe = probeProviderCredential({
        field: 'minimax_api.apiKey',
        provider: MINIMAX_API_PROVIDER_ID,
        value: rawKey,
      });
      if (probe.source === 'env') {
        return probe.secret ? 'environment' : 'none';
      }
      if (probe.configured) return 'saved';
    }
    if (this.deps.settings.getSavedApiKey('minimax')) {
      return 'saved';
    }
    const envVal =
      process.env.MINIMAX_API_KEY?.trim() || process.env.MINIMAX_CODING_API_KEY?.trim();
    if (envVal) {
      return 'environment';
    }
    return 'none';
  }

  private async readMiniMaxOAuthState(): Promise<CliOAuthState> {
    if (this.activeMiniMaxAttempt && this.activeMiniMaxAttempt.state.state === 'authorizing') {
      return this.activeMiniMaxAttempt.state;
    }
    const core = this.getOrCreateMiniMaxOAuthCore(this.miniMaxRegion);
    try {
      const snap = await core.getStatus();
      if (snap.status === 'authenticated') {
        await this.refreshSharedAuthLease(core);
        const regionLabel = (snap.region ?? this.miniMaxRegion) === 'en' ? 'MiniMax Global' : 'MiniMax China';
        return {
          state: 'signed-in',
          displayName: regionLabel,
          ...(snap.expiresAtMs ? { expiresAt: new Date(snap.expiresAtMs).toISOString() } : {}),
        };
      }
      if (snap.status === 'expired') {
        this.sharedAuthLease = undefined;
        return { state: 'expired', reason: 'MiniMax OAuth session expired; sign in again.' };
      }
      if (snap.status === 'authorizing' && this.activeMiniMaxAttempt) {
        return this.activeMiniMaxAttempt.state;
      }
    } catch (error) {
      return {
        state: 'failed',
        reason: error instanceof Error ? error.message : 'Unable to read MiniMax OAuth status.',
      };
    }
    if (this.lastMiniMaxOAuthFailure) {
      return this.lastMiniMaxOAuthFailure;
    }
    return { state: 'signed-out' };
  }

  private async readCodexOAuthState(host?: TinyBunnyRuntimeHost): Promise<CliOAuthState> {
    if (!host) return { state: 'unavailable', reason: 'Runtime unavailable.' };
    try {
      const status = await host.cliService.getCodexOAuthStatus();
      return mapCodexStatus(status).state;
    } catch {
      return { state: 'unavailable', reason: 'Codex OAuth is unavailable.' };
    }
  }

  async getStatus(): Promise<CliAccountStatus> {
    const host = await this.deps.ensureLiveRuntime();
    let source: MiniMaxModelSource = 'token_plan';
    if (host) {
      try {
        source = await host.cliService.getMiniMaxModelSource();
      } catch {
        source = 'token_plan';
      }
    }
    const [miniMaxOAuth, codex] = await Promise.all([
      this.readMiniMaxOAuthState(),
      this.readCodexOAuthState(host),
    ]);
    return {
      minimax: {
        source,
        oauth: miniMaxOAuth,
        apiKeySource: this.detectMiniMaxApiKeySource(host),
      },
      codex,
    };
  }

  async setMiniMaxModelSource(source: MiniMaxModelSource): Promise<CliAccountStatus> {
    const host = await this.requireLiveHost();
    try {
      await host.cliService.setMiniMaxModelSource({ source });
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to switch MiniMax model source.');
    }
    await this.deps.onModelsOrProvidersChanged?.();
    return this.getStatus();
  }

  async setMiniMaxApiKey(input: CoreSetMiniMaxApiKeyInput): Promise<CliAccountStatus> {
    const host = await this.requireLiveHost();
    const apiKey = input.apiKey.trim();
    if (!apiKey) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'MiniMax API key must not be empty.');
    }
    let normalizedBaseUrl: string | undefined;
    if (input.baseUrl !== undefined && input.baseUrl.trim() !== '') {
      normalizedBaseUrl = validateSafeEndpointUrl(input.baseUrl, 'minimax_api.baseURL');
    }

    try {
      // Strictly forward `saveAndUse` without forcibly overwriting Token Plan.
      await host.cliService.upsertMiniMaxApiKey({
        apiKey,
        saveAndUse: input.saveAndUse,
      });
      if (normalizedBaseUrl !== undefined) {
        await updateLocalByokConfig((draft) => {
          draft.minimax_api = {
            ...(draft.minimax_api ?? {}),
            baseURL: normalizedBaseUrl,
          };
        });
      }
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to save MiniMax API key.');
    }
    // Keep legacy settings key cleared so runtime `config.yaml` remains the single source of truth
    // and deleting the key later never resurrects a stale copy on restart.
    this.deps.settings.clearSavedApiKey('minimax');
    await this.deps.onModelsOrProvidersChanged?.();
    return this.getStatus();
  }

  async setMiniMaxBaseUrl(input: CoreSetMiniMaxBaseUrlInput): Promise<CliAccountStatus> {
    await this.requireLiveHost();
    const normalized =
      input.baseUrl === null || input.baseUrl.trim() === ''
        ? undefined
        : validateSafeEndpointUrl(input.baseUrl, 'minimax_api.baseURL');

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
  }

  async removeMiniMaxApiKey(): Promise<CliAccountStatus> {
    const host = await this.requireLiveHost();
    try {
      await host.cliService.deleteUserModelProvider({ providerId: MINIMAX_API_PROVIDER_ID });
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to remove MiniMax API key.');
    }
    this.deps.settings.clearSavedApiKey('minimax');
    await this.deps.onModelsOrProvidersChanged?.();
    return this.getStatus();
  }

  async startOAuth(input: CliOAuthStartInput): Promise<CoreOAuthStartResponse> {
    if (input.provider === 'codex') {
      const host = await this.requireLiveHost();
      try {
        const started = await host.cliService.startCodexOAuthLogin({ method: 'browser' });
        return mapCodexStatus(started);
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to start Codex OAuth login.');
      }
    }

    // MiniMax OAuth uses the shared MCodeOAuthCore (NEVER Codex OAuth).
    const region: 'cn' | 'en' = input.region === 'global' ? 'en' : 'cn';
    const core = this.getOrCreateMiniMaxOAuthCore(region);
    this.lastMiniMaxOAuthFailure = undefined;

    if (this.activeMiniMaxAttempt) {
      if (
        this.activeMiniMaxAttempt.state.state === 'authorizing' &&
        this.activeMiniMaxAttempt.region === region
      ) {
        return {
          state: this.activeMiniMaxAttempt.state,
          ...(this.activeMiniMaxAttempt.launch ? { launch: this.activeMiniMaxAttempt.launch } : {}),
        };
      }
      await this.activeMiniMaxAttempt.core.cancelLogin().catch(() => undefined);
      this.activeMiniMaxAttempt = undefined;
    }

    this.miniMaxRegion = region;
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
      region,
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
          const expiresAt = new Date(Date.now() + prompt.expiresInSec * 1_000).toISOString();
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
        await this.refreshSharedAuthLease(core);
        await this.notifyRuntimeAuthChanged();
        const snap = await core.getStatus().catch(() => undefined);
        const signedIn: CliOAuthState = {
          state: 'signed-in',
          displayName: region === 'en' ? 'MiniMax Global' : 'MiniMax China',
          ...(snap?.expiresAtMs ? { expiresAt: new Date(snap.expiresAtMs).toISOString() } : {}),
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
    try {
      return await Promise.race([
        promptReady,
        new Promise<CoreOAuthStartResponse>((resolve) => {
          timer = setTimeout(() => {
            resolve({ state: attempt.state });
          }, OAUTH_START_PROMPT_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async cancelOAuth(input: CoreOAuthCancelInput): Promise<CliOAuthState> {
    if (input.provider === 'codex') {
      const host = await this.requireLiveHost();
      try {
        const status = await host.cliService.cancelCodexOAuthLogin(input.attemptId);
        return mapCodexStatus(status).state;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to cancel Codex OAuth login.');
      }
    }

    const active = this.activeMiniMaxAttempt;
    if (!active || active.attemptId !== input.attemptId) {
      return this.readMiniMaxOAuthState();
    }
    await active.core.cancelLogin().catch(() => undefined);
    await active.promise.catch(() => undefined);
    const cancelledState: CliOAuthState = {
      state: 'cancelled',
      reason: 'Authorization was cancelled.',
    };
    this.lastMiniMaxOAuthFailure = cancelledState;
    if (this.activeMiniMaxAttempt === active) {
      this.activeMiniMaxAttempt = undefined;
    }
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

  async logoutOAuth(input: CoreOAuthLogoutInput): Promise<CoreOAuthLogoutResponse> {
    if (input.provider === 'codex') {
      const host = await this.requireLiveHost();
      try {
        const status = await host.cliService.getCodexOAuthStatus();
        if (status.state === 'pending' && status.loginId) {
          await host.cliService.cancelCodexOAuthLogin(status.loginId).catch(() => undefined);
        }
        await host.cliService
          .deleteUserModelProvider({ providerId: OPENAI_CODEX_PROVIDER_ID })
          .catch(() => undefined);
        const after = await host.cliService.getCodexOAuthStatus();
        return { state: mapCodexStatus(after).state };
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to sign out of Codex OAuth.');
      }
    }

    if (this.activeMiniMaxAttempt) {
      await this.activeMiniMaxAttempt.core.cancelLogin().catch(() => undefined);
      await this.activeMiniMaxAttempt.promise.catch(() => undefined);
      this.activeMiniMaxAttempt = undefined;
    }
    const core = this.getOrCreateMiniMaxOAuthCore(this.miniMaxRegion);
    await core.logout({ revoke: true });
    this.sharedAuthLease = undefined;
    this.lastMiniMaxOAuthFailure = undefined;
    await this.notifyRuntimeAuthChanged();
    return {
      state: { state: 'signed-out' },
      logoutUrl: MINIMAX_LOGOUT_URLS[this.miniMaxRegion],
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
      throw new HttpError(404, 'PROVIDER_NOT_FOUND', `Provider "${providerId}" was not found.`);
    }
    return found;
  }

  private assertRevisionMatches(rawProvider: Record<string, unknown>, expectedRevision: string): void {
    const currentRevision =
      typeof rawProvider.configRevision === 'string' ? rawProvider.configRevision : '';
    if (!expectedRevision.trim() || currentRevision !== expectedRevision.trim()) {
      throw new HttpError(
        409,
        'PROVIDER_REVISION_CONFLICT',
        `Provider configuration changed (expected revision "${expectedRevision}", current is "${currentRevision}").`,
      );
    }
  }

  private resolveCreateApiKey(baseUrl: string, apiKey: string | undefined): string {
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

  async createProvider(draft: CoreProviderSecretDraft): Promise<CliProviderView> {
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
        } as Parameters<typeof host.cliService.createUserModelProvider>[0])) as Record<
          string,
          unknown
        >;
        let finalRaw = created;
        if (draft.enabled === false && typeof created.providerId === 'string') {
          finalRaw = (await host.cliService.updateUserModelProvider({
            providerId: created.providerId,
            enabled: false,
          })) as Record<string, unknown>;
        }
        const view = mapProviderView(finalRaw);
        if (!view) {
          throw new HttpError(500, 'INTERNAL_ERROR', 'Runtime returned an invalid provider view.');
        }
        await this.deps.onModelsOrProvidersChanged?.();
        return view;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to create model provider.');
      }
    });
  }

  async updateProvider(id: string, input: CoreProviderUpdateInput): Promise<CliProviderView> {
    const host = await this.requireLiveHost();
    const baseUrl = validateSafeEndpointUrl(input.provider.baseUrl, 'provider.baseUrl');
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
          ...(input.provider.apiKey !== undefined ? { apiKey: input.provider.apiKey } : {}),
          ...(headers ? { headers } : {}),
          ...(input.provider.removeHeaders?.length
            ? { removeHeaders: [...input.provider.removeHeaders] }
            : {}),
        } as Parameters<typeof host.cliService.updateUserModelProvider>[0])) as Record<
          string,
          unknown
        >;
        const view = mapProviderView(updated);
        if (!view) {
          throw new HttpError(500, 'INTERNAL_ERROR', 'Runtime returned an invalid provider view.');
        }
        await this.deps.onModelsOrProvidersChanged?.();
        return view;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to update model provider.');
      }
    });
  }

  async deleteProvider(id: string, input: CoreProviderDeleteInput): Promise<void> {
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
  }

  async discoverProviderModels(input: CoreProviderDiscoverInput): Promise<CliProviderCandidate> {
    const host = await this.requireLiveHost();
    const baseUrl = validateSafeEndpointUrl(input.provider.baseUrl, 'provider.baseUrl');
    const headers = sanitizeCustomHeaders(input.provider.headers);

    let resolvedApiKey: string | undefined;
    let discoverPayload: Record<string, unknown>;
    if (input.target.kind === 'existing') {
      const existing = await this.findRawProviderOrThrow(host, input.target.providerId);
      this.assertRevisionMatches(existing, input.target.expectedRevision);
      resolvedApiKey = input.provider.apiKey?.trim() || undefined;
      discoverPayload = {
        providerId: input.target.providerId,
        expectedRevision: input.target.expectedRevision,
        baseUrl,
        apiFormat: input.provider.protocol,
        ...(resolvedApiKey ? { apiKey: resolvedApiKey } : {}),
        ...(headers ? { headers } : {}),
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
        discoverPayload as Parameters<typeof host.cliService.discoverUserModelsCandidate>[0],
      );
      const discoveredMap = new Map<
        string,
        {
          readonly modelId: string;
          readonly displayName?: string;
          readonly raw: Record<string, unknown>;
        }
      >();
      const models: Array<{ readonly id: string; readonly displayName?: string }> = [];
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
      const stored = this.candidates.get(candidateId);
      if (!stored) {
        throw new HttpError(
          404,
          'CANDIDATE_EXPIRED',
          'Model discovery candidate expired or was already saved; please discover again.',
        );
      }
      if (
        stored.target.kind !== input.target.kind ||
        (stored.target.kind === 'existing' &&
          input.target.kind === 'existing' &&
          (stored.target.providerId !== input.target.providerId ||
            stored.target.expectedRevision !== input.target.expectedRevision))
      ) {
        throw new HttpError(
          409,
          'CANDIDATE_TARGET_MISMATCH',
          'Candidate target does not match the discovered provider target.',
        );
      }

      if (input.target.kind === 'existing') {
        const existing = await this.findRawProviderOrThrow(host, input.target.providerId);
        this.assertRevisionMatches(existing, input.target.expectedRevision);
      }

      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const rawId of input.modelIds) {
        const trimmed = rawId.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        uniqueIds.push(trimmed);
      }
      if (uniqueIds.length === 0) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'At least one modelId must be selected.');
      }

      const models = uniqueIds.map((modelId) => {
        const discovered = stored.discoveredModels.get(modelId);
        if (!discovered) {
          return { modelId };
        }
        const raw = discovered.raw;
        return {
          modelId,
          ...(discovered.displayName ? { displayName: discovered.displayName } : {}),
          ...(typeof raw.reasoning === 'boolean' ? { reasoning: raw.reasoning } : {}),
          ...(Array.isArray(raw.effortOptions) ? { effortOptions: raw.effortOptions as string[] } : {}),
          ...(raw.limit && typeof raw.limit === 'object' ? { limit: raw.limit } : {}),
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
        ...(stored.provider.headers ? { headers: stored.provider.headers } : {}),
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
        if (stored.provider.enabled === false && typeof finalRaw.providerId === 'string') {
          finalRaw = (await host.cliService.updateUserModelProvider({
            providerId: finalRaw.providerId,
            enabled: false,
          })) as Record<string, unknown>;
        }
        const view = mapProviderView(finalRaw);
        if (!view) {
          throw new HttpError(500, 'INTERNAL_ERROR', 'Runtime returned an invalid provider view.');
        }
        await this.deps.onModelsOrProvidersChanged?.();
        return view;
      } catch (error) {
        throw mapRuntimeError(error, 'Failed to save discovered model provider candidate.');
      }
    });
  }

  async testProvider(id: string, input: CoreProviderTestInput = {}): Promise<CliProviderTestResult> {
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
      const mapped = mapRuntimeError(error, 'Provider connectivity test failed.');
      if (mapped.status === 404) {
        return { ok: false, code: 'model-unavailable' };
      }
      if (mapped.status === 401 || mapped.status === 403) {
        return { ok: false, code: 'unauthorized' };
      }
      return { ok: false, code: 'unreachable' };
    }
  }

  async listModels(conversationId?: string): Promise<readonly CliModelOption[]> {
    const host = await this.requireLiveHost();
    const sessionId = conversationId
      ? await this.deps.resolveConversationRuntimeSessionId(conversationId)
      : undefined;
    try {
      const rawModels = await host.cliService.listModels(sessionId ? { sessionId } : undefined);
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
      ? await this.deps.resolveConversationRuntimeSessionId(input.conversationId)
      : undefined;
    if (input.conversationId && !sessionId) {
      throw new HttpError(
        404,
        'CONVERSATION_NOT_FOUND',
        `Unable to resolve runtime session for conversation "${input.conversationId}".`,
      );
    }

    const { providerId, modelId, variant, thinking, contextLimit } = input.selection;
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
        throw new HttpError(400, 'MODEL_SELECT_FAILED', 'Runtime rejected the requested model selection.');
      }
    } catch (error) {
      throw mapRuntimeError(error, 'Failed to select model.');
    }

    // Read back effective model selection from runtime catalog so callers observe authoritative values.
    const catalog = await host.cliService
      .listModels(sessionId ? { sessionId } : undefined)
      .catch(() => []);
    const selectedRaw = catalog.find((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const rec = entry as Record<string, unknown>;
      return rec.selected === true;
    }) as Record<string, unknown> | undefined;

    const effectiveProviderId =
      typeof selectedRaw?.providerId === 'string' ? selectedRaw.providerId : requestPayload.providerId;
    const effectiveModelId =
      typeof selectedRaw?.modelId === 'string' ? selectedRaw.modelId : requestPayload.modelId;
    const effectiveVariant =
      variant !== undefined
        ? variant
        : typeof selectedRaw?.selectedVariant === 'string'
          ? selectedRaw.selectedVariant
          : undefined;
    const effectiveEffort =
      typeof selectedRaw?.selectedEffort === 'string' && selectedRaw.selectedEffort.trim()
        ? selectedRaw.selectedEffort.trim()
        : effort;
    const effectiveContext =
      typeof selectedRaw?.contextWindow === 'number' &&
      Number.isSafeInteger(selectedRaw.contextWindow) &&
      selectedRaw.contextWindow > 0
        ? selectedRaw.contextWindow
        : contextLimit;

    await this.deps.onModelsOrProvidersChanged?.();

    return {
      providerId: effectiveProviderId,
      modelId: effectiveModelId,
      ...(effectiveVariant !== undefined ? { variant: effectiveVariant } : {}),
      ...(effectiveEffort ? { thinking: { effort: effectiveEffort } } : {}),
      ...(effectiveContext !== undefined ? { contextLimit: effectiveContext } : {}),
    };
  }

  async setModelFavorite(input: CoreSetModelFavoriteInput): Promise<{ readonly favorite: boolean }> {
    const host = await this.requireLiveHost();
    try {
      const ok = await host.cliService.setModelFavorite({
        providerId: input.providerId.trim(),
        modelId: input.modelId.trim(),
        favorite: input.favorite,
      });
      if (!ok) {
        throw new HttpError(503, 'FAVORITES_UNAVAILABLE', 'Model favorite store is unavailable.');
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
        ...(raw.thinking?.effort ? { thinking: { effort: raw.thinking.effort } } : {}),
        ...(raw.contextLimit !== undefined ? { contextLimit: raw.contextLimit } : {}),
      },
    };
  }

  async getAdvisor(conversationId?: string): Promise<CliAdvisorState> {
    const host = await this.requireLiveHost();
    const sessionId = conversationId
      ? await this.deps.resolveConversationRuntimeSessionId(conversationId)
      : undefined;
    try {
      const view = await host.cliService.getAdvisor(sessionId ? { sessionId } : undefined);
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
    const host = await this.requireLiveHost();
    const sessionId = input.conversationId
      ? await this.deps.resolveConversationRuntimeSessionId(input.conversationId)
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
    if (this.activeMiniMaxAttempt) {
      await this.activeMiniMaxAttempt.core.cancelLogin().catch(() => undefined);
      await this.activeMiniMaxAttempt.promise.catch(() => undefined);
      this.activeMiniMaxAttempt = undefined;
    }
    this.sharedAuthLease = undefined;
    this.miniMaxAuthCores.clear();
  }
}
