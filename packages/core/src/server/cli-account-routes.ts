import type { IncomingMessage, ServerResponse } from 'node:http';

import type {
  CoreOAuthCancelInput,
  CoreOAuthCompleteInput,
  CoreOAuthLogoutInput,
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
  CliModelSelection,
  CliOAuthProvider,
  CliOAuthStartInput,
  CliProviderCandidateTarget,
  CliProviderProtocol,
  MiniMaxModelSource,
} from '@tiny-bunny/shared-contract';

import {
  type CliAccountService,
  SUPPORTED_CLI_PROVIDER_PROTOCOLS,
} from './cli-account-service.js';
import { HttpError, readJsonBody } from './validation.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertOnlyKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Unexpected field "${key}" in ${label}.`,
      );
    }
  }
}

function requireNonEmptyString(
  value: unknown,
  field: string,
  maxLength = 4096,
): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must not be empty.`);
  }
  if (trimmed.length > maxLength) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} exceeds maximum length (${maxLength}).`,
    );
  }
  return trimmed;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be a boolean.`);
  }
  return value;
}

function requireOAuthProvider(
  value: unknown,
  field = 'provider',
): CliOAuthProvider {
  if (value !== 'minimax' && value !== 'codex') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must be "minimax" or "codex".`,
    );
  }
  return value;
}

function requireMiniMaxModelSource(value: unknown): MiniMaxModelSource {
  if (value !== 'token_plan' && value !== 'minimax_api_key') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'source must be "token_plan" or "minimax_api_key".',
    );
  }
  return value;
}

function requireProtocol(
  value: unknown,
  field = 'protocol',
): CliProviderProtocol {
  if (
    typeof value !== 'string' ||
    !SUPPORTED_CLI_PROVIDER_PROTOCOLS.has(value as CliProviderProtocol)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must be one of: openai-completions, openai-responses, anthropic-messages, google-generative-ai.`,
    );
  }
  return value as CliProviderProtocol;
}

function validateModelSelection(
  raw: unknown,
  label = 'selection',
): CliModelSelection {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  assertOnlyKeys(
    raw,
    ['providerId', 'modelId', 'variant', 'thinking', 'contextLimit'],
    label,
  );
  const providerId = requireNonEmptyString(
    raw.providerId,
    `${label}.providerId`,
    256,
  );
  const modelId = requireNonEmptyString(raw.modelId, `${label}.modelId`, 256);

  let variant: string | undefined;
  if (raw.variant !== undefined) {
    if (typeof raw.variant !== 'string' || raw.variant.length > 128) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.variant must be a string.`,
      );
    }
    // Preserve empty string `''` (explicit off) distinct from `undefined` (omitted).
    variant = raw.variant;
  }

  let thinking: { readonly effort: string } | undefined;
  if (raw.thinking !== undefined) {
    if (!isPlainObject(raw.thinking)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.thinking must be an object.`,
      );
    }
    assertOnlyKeys(raw.thinking, ['effort'], `${label}.thinking`);
    const effort = requireNonEmptyString(
      raw.thinking.effort,
      `${label}.thinking.effort`,
      64,
    );
    thinking = { effort };
  }

  let contextLimit: number | undefined;
  if (raw.contextLimit !== undefined) {
    if (
      typeof raw.contextLimit !== 'number' ||
      !Number.isSafeInteger(raw.contextLimit) ||
      raw.contextLimit <= 0
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.contextLimit must be a positive integer.`,
      );
    }
    contextLimit = raw.contextLimit;
  }

  return {
    providerId,
    modelId,
    ...(variant !== undefined ? { variant } : {}),
    ...(thinking ? { thinking } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
  };
}

function validateProviderSecretDraft(
  raw: unknown,
  label = 'provider',
): CoreProviderSecretDraft {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  assertOnlyKeys(
    raw,
    [
      'name',
      'protocol',
      'baseUrl',
      'enabled',
      'models',
      'apiKey',
      'headers',
      'removeHeaders',
    ],
    label,
  );
  const name = requireNonEmptyString(raw.name, `${label}.name`, 128);
  const protocol = requireProtocol(raw.protocol, `${label}.protocol`);
  const baseUrl = requireNonEmptyString(raw.baseUrl, `${label}.baseUrl`, 2048);
  const enabled = requireBoolean(raw.enabled, `${label}.enabled`);

  if (!Array.isArray(raw.models) || raw.models.length > 256) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.models must be an array (max 256).`,
    );
  }
  const models: Array<{ readonly id: string; readonly displayName?: string }> =
    [];
  for (let i = 0; i < raw.models.length; i += 1) {
    const item = raw.models[i];
    if (!isPlainObject(item)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.models[${i}] must be an object.`,
      );
    }
    assertOnlyKeys(item, ['id', 'displayName'], `${label}.models[${i}]`);
    const id = requireNonEmptyString(item.id, `${label}.models[${i}].id`, 256);
    const displayName =
      item.displayName === undefined
        ? undefined
        : requireNonEmptyString(
            item.displayName,
            `${label}.models[${i}].displayName`,
            256,
          );
    models.push({ id, ...(displayName ? { displayName } : {}) });
  }

  let apiKey: string | undefined;
  if (raw.apiKey !== undefined) {
    if (typeof raw.apiKey !== 'string' || raw.apiKey.length > 4096) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.apiKey must be a string.`,
      );
    }
    apiKey = raw.apiKey;
  }

  let headers: Record<string, string> | undefined;
  if (raw.headers !== undefined) {
    if (!isPlainObject(raw.headers)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.headers must be a plain object.`,
      );
    }
    const entries = Object.entries(raw.headers);
    if (entries.length > 32) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.headers supports at most 32 headers.`,
      );
    }
    headers = {};
    for (const [k, v] of entries) {
      if (typeof v !== 'string' || v.length > 4096) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `${label}.headers["${k}"] must be a string.`,
        );
      }
      headers[k] = v;
    }
  }

  let removeHeaders: string[] | undefined;
  if (raw.removeHeaders !== undefined) {
    if (!Array.isArray(raw.removeHeaders) || raw.removeHeaders.length > 32) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${label}.removeHeaders must be an array.`,
      );
    }
    removeHeaders = raw.removeHeaders.map((item, i) =>
      requireNonEmptyString(item, `${label}.removeHeaders[${i}]`, 128),
    );
  }

  return {
    name,
    protocol,
    baseUrl,
    enabled,
    models,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(headers ? { headers } : {}),
    ...(removeHeaders ? { removeHeaders } : {}),
  };
}

function validateCandidateTarget(
  raw: unknown,
  label = 'target',
): CliProviderCandidateTarget {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  if (raw.kind === 'new') {
    assertOnlyKeys(raw, ['kind'], label);
    return { kind: 'new' };
  }
  if (raw.kind === 'existing') {
    assertOnlyKeys(raw, ['kind', 'providerId', 'expectedRevision'], label);
    return {
      kind: 'existing',
      providerId: requireNonEmptyString(
        raw.providerId,
        `${label}.providerId`,
        256,
      ),
      expectedRevision: requireNonEmptyString(
        raw.expectedRevision,
        `${label}.expectedRevision`,
        256,
      ),
    };
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    `${label}.kind must be "new" or "existing".`,
  );
}

function decodeParam(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded.trim()) {
      throw new HttpError(
        400,
        'INVALID_URL',
        'Path parameter must not be empty.',
      );
    }
    return decoded;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'INVALID_URL', 'Malformed URL path parameter.');
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
  });
  res.end(payload);
}

function sendNoContent(res: ServerResponse): void {
  res.writeHead(204, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end();
}

/**
 * Handles all `/v1/cli/account/*` HTTP routes. Returns `true` if the route matched.
 */
export async function handleCliAccountHttpRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  parsedUrl: URL,
  service: CliAccountService,
): Promise<boolean> {
  if (!pathname.startsWith('/v1/cli/account')) return false;

  if (method === 'GET' && pathname === '/v1/cli/account/status') {
    sendJson(res, 200, await service.getStatus());
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/cli/account/minimax/source') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(raw, ['source'], 'setMiniMaxModelSource');
    const source = requireMiniMaxModelSource(raw.source);
    sendJson(res, 200, await service.setMiniMaxModelSource(source));
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/cli/account/minimax/api-key') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(
      raw,
      ['apiKey', 'saveAndUse', 'baseUrl'],
      'setMiniMaxApiKey',
    );
    const input: CoreSetMiniMaxApiKeyInput = {
      apiKey: requireNonEmptyString(raw.apiKey, 'apiKey', 4096),
      saveAndUse: requireBoolean(raw.saveAndUse, 'saveAndUse'),
      ...(raw.baseUrl !== undefined
        ? { baseUrl: requireNonEmptyString(raw.baseUrl, 'baseUrl', 2048) }
        : {}),
    };
    sendJson(res, 200, await service.setMiniMaxApiKey(input));
    return true;
  }

  if (method === 'DELETE' && pathname === '/v1/cli/account/minimax/api-key') {
    sendJson(res, 200, await service.removeMiniMaxApiKey());
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/cli/account/minimax/base-url') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(raw, ['baseUrl'], 'setMiniMaxBaseUrl');
    if (raw.baseUrl !== null && typeof raw.baseUrl !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'baseUrl must be a string or null.',
      );
    }
    const input: CoreSetMiniMaxBaseUrlInput = { baseUrl: raw.baseUrl };
    sendJson(res, 200, await service.setMiniMaxBaseUrl(input));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/account/oauth/start') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    const provider = requireOAuthProvider(raw.provider);
    let input: CliOAuthStartInput;
    if (provider === 'codex') {
      assertOnlyKeys(raw, ['provider'], 'startOAuth');
      input = { provider: 'codex' };
    } else {
      assertOnlyKeys(raw, ['provider', 'region', 'interaction'], 'startOAuth');
      if (raw.region !== 'cn' && raw.region !== 'global') {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'region must be "cn" or "global".',
        );
      }
      if (raw.interaction !== 'browser' && raw.interaction !== 'manual') {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'interaction must be "browser" or "manual".',
        );
      }
      input = {
        provider: 'minimax',
        region: raw.region,
        interaction: raw.interaction,
      };
    }
    sendJson(res, 200, await service.startOAuth(input));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/account/oauth/cancel') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(raw, ['provider', 'attemptId'], 'cancelOAuth');
    const input: CoreOAuthCancelInput = {
      provider: requireOAuthProvider(raw.provider),
      attemptId: requireNonEmptyString(raw.attemptId, 'attemptId', 256),
    };
    sendJson(res, 200, await service.cancelOAuth(input));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/account/oauth/complete') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(
      raw,
      ['provider', 'attemptId', 'authorizationCode', 'callbackUrl'],
      'completeOAuth',
    );
    const input: CoreOAuthCompleteInput = {
      provider: requireOAuthProvider(raw.provider),
      attemptId: requireNonEmptyString(raw.attemptId, 'attemptId', 256),
      ...(raw.authorizationCode !== undefined
        ? {
            authorizationCode: requireNonEmptyString(
              raw.authorizationCode,
              'authorizationCode',
              2048,
            ),
          }
        : {}),
      ...(raw.callbackUrl !== undefined
        ? {
            callbackUrl: requireNonEmptyString(
              raw.callbackUrl,
              'callbackUrl',
              4096,
            ),
          }
        : {}),
    };
    sendJson(res, 200, await service.completeOAuth(input));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/account/oauth/logout') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(raw, ['provider'], 'logoutOAuth');
    const input: CoreOAuthLogoutInput = {
      provider: requireOAuthProvider(raw.provider),
    };
    sendJson(res, 200, await service.logoutOAuth(input));
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cli/account/provider-presets') {
    sendJson(res, 200, await service.listProviderPresets());
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cli/account/providers') {
    sendJson(res, 200, await service.listProviders());
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/account/providers') {
    const raw = await readJsonBody(req);
    const draft = validateProviderSecretDraft(raw, 'createProvider');
    sendJson(res, 200, await service.createProvider(draft));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/account/providers/discover') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(raw, ['target', 'provider'], 'discoverProviderModels');
    const input: CoreProviderDiscoverInput = {
      target: validateCandidateTarget(raw.target, 'target'),
      provider: validateProviderSecretDraft(raw.provider, 'provider'),
    };
    sendJson(res, 200, await service.discoverProviderModels(input));
    return true;
  }

  const saveCandidateMatch =
    /^\/v1\/cli\/account\/providers\/candidates\/([^/]+)\/save$/u.exec(
      pathname,
    );
  if (saveCandidateMatch && method === 'POST') {
    const candidateId = decodeParam(saveCandidateMatch[1]);
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(
      raw,
      ['target', 'modelIds', 'skipConnectionTest'],
      'saveProviderCandidate',
    );
    if (
      !Array.isArray(raw.modelIds) ||
      raw.modelIds.length === 0 ||
      raw.modelIds.length > 256
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'modelIds must be a non-empty array of model IDs.',
      );
    }
    const modelIds = raw.modelIds.map((m, i) =>
      requireNonEmptyString(m, `modelIds[${i}]`, 256),
    );
    const input: CoreProviderSaveCandidateInput = {
      target: validateCandidateTarget(raw.target, 'target'),
      modelIds,
      ...(raw.skipConnectionTest !== undefined
        ? {
            skipConnectionTest: requireBoolean(
              raw.skipConnectionTest,
              'skipConnectionTest',
            ),
          }
        : {}),
    };
    sendJson(res, 200, await service.saveProviderCandidate(candidateId, input));
    return true;
  }

  const testProviderMatch =
    /^\/v1\/cli\/account\/providers\/([^/]+)\/test$/u.exec(pathname);
  if (testProviderMatch && method === 'POST') {
    const id = decodeParam(testProviderMatch[1]);
    const raw = await readJsonBody(req, { optional: true });
    let input: CoreProviderTestInput = {};
    if (raw !== undefined) {
      if (!isPlainObject(raw)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Request body must be an object.',
        );
      }
      assertOnlyKeys(raw, ['modelId'], 'testProvider');
      if (raw.modelId !== undefined) {
        input = { modelId: requireNonEmptyString(raw.modelId, 'modelId', 256) };
      }
    }
    sendJson(res, 200, await service.testProvider(id, input));
    return true;
  }

  const providerByIdMatch = /^\/v1\/cli\/account\/providers\/([^/]+)$/u.exec(
    pathname,
  );
  if (providerByIdMatch) {
    const id = decodeParam(providerByIdMatch[1]);
    if (method === 'PUT') {
      const raw = await readJsonBody(req);
      if (!isPlainObject(raw)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Request body must be an object.',
        );
      }
      assertOnlyKeys(raw, ['expectedRevision', 'provider'], 'updateProvider');
      const input: CoreProviderUpdateInput = {
        expectedRevision: requireNonEmptyString(
          raw.expectedRevision,
          'expectedRevision',
          256,
        ),
        provider: validateProviderSecretDraft(raw.provider, 'provider'),
      };
      sendJson(res, 200, await service.updateProvider(id, input));
      return true;
    }
    if (method === 'DELETE') {
      const raw = await readJsonBody(req);
      if (!isPlainObject(raw)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Request body must be an object.',
        );
      }
      assertOnlyKeys(raw, ['expectedRevision'], 'deleteProvider');
      const input: CoreProviderDeleteInput = {
        expectedRevision: requireNonEmptyString(
          raw.expectedRevision,
          'expectedRevision',
          256,
        ),
      };
      await service.deleteProvider(id, input);
      sendNoContent(res);
      return true;
    }
  }

  if (method === 'GET' && pathname === '/v1/cli/account/models') {
    const conversationId =
      parsedUrl.searchParams.get('conversationId')?.trim() || undefined;
    sendJson(res, 200, await service.listModels(conversationId));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/account/models/select') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(raw, ['selection', 'conversationId'], 'selectModel');
    const input: CoreSelectModelInput = {
      selection: validateModelSelection(raw.selection, 'selection'),
      ...(raw.conversationId !== undefined
        ? {
            conversationId: requireNonEmptyString(
              raw.conversationId,
              'conversationId',
              256,
            ),
          }
        : {}),
    };
    sendJson(res, 200, await service.selectModel(input));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/account/models/favorite') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(
      raw,
      ['providerId', 'modelId', 'favorite'],
      'setModelFavorite',
    );
    const input: CoreSetModelFavoriteInput = {
      providerId: requireNonEmptyString(raw.providerId, 'providerId', 256),
      modelId: requireNonEmptyString(raw.modelId, 'modelId', 256),
      favorite: requireBoolean(raw.favorite, 'favorite'),
    };
    sendJson(res, 200, await service.setModelFavorite(input));
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cli/account/advisor') {
    const conversationId =
      parsedUrl.searchParams.get('conversationId')?.trim() || undefined;
    sendJson(res, 200, await service.getAdvisor(conversationId));
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/cli/account/advisor/enabled') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(raw, ['enabled'], 'setAdvisorEnabled');
    sendJson(
      res,
      200,
      await service.setAdvisorEnabled(requireBoolean(raw.enabled, 'enabled')),
    );
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/cli/account/advisor/model') {
    const raw = await readJsonBody(req);
    if (!isPlainObject(raw)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Request body must be an object.',
      );
    }
    assertOnlyKeys(raw, ['model', 'conversationId'], 'selectAdvisor');
    const input: CoreSelectAdvisorInput = {
      model: validateModelSelection(raw.model, 'model'),
      ...(raw.conversationId !== undefined
        ? {
            conversationId: requireNonEmptyString(
              raw.conversationId,
              'conversationId',
              256,
            ),
          }
        : {}),
    };
    sendJson(res, 200, await service.selectAdvisor(input));
    return true;
  }

  return false;
}
