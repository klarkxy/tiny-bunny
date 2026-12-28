import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';

import type {
  FolderGrantInput,
  MiniAppAgentAnswerGatewayRequest,
  MiniAppAgentCancelGatewayRequest,
  MiniAppAgentCreateGatewayRequest,
  MiniAppAgentOpenGatewayRequest,
  MiniAppAgentReplyGatewayRequest,
  MiniAppAgentRunGatewayRequest,
  MiniAppCall,
  MiniAppLaunchRedeemInput,
  RegisterAttachmentsInput,
} from '@tiny-bunny/core-contract';
import type {
  Answer,
  Attachment,
  AttachmentRef,
  CompactionInput,
  ComposerInput,
  ConfirmTurnOverInput,
  DeleteQueuedMessageInput,
  DeliveryMode,
  DetailTurnOver,
  FolderGrant,
  FolderRef,
  ModelRef,
  ModelSettings,
  PermissionResponse,
  QuestionResponse,
  ReorderQueuedMessagesInput,
  SendConversationInput,
  SettingsChange,
  UpdateQueuedMessageInput,
  Wish,
} from '@tiny-bunny/shared-contract';
import {
  canonicalizePathWithExistingAncestor,
  isSameOrSubpath,
} from '../data-dir.js';
import { MiniAppAgentGatewayError } from '../miniapp/agent-gateway.js';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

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

/**
 * Enforces strict loopback Host header allowlist (`127.0.0.1` or `localhost`, optional matching port).
 */
export function validateHostHeader(
  hostHeader: string | string[] | undefined,
  listeningPort: number,
): void {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) {
    throw new HttpError(403, 'INVALID_HOST', 'Missing or invalid Host header.');
  }
  const trimmed = hostHeader.trim();
  const match = /^(127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/iu.exec(trimmed);
  if (!match) {
    throw new HttpError(
      403,
      'INVALID_HOST',
      'Host header is not an allowed loopback host.',
    );
  }
  const portPart = match[2];
  if (portPart !== undefined && Number(portPart) !== listeningPort) {
    throw new HttpError(
      403,
      'INVALID_HOST',
      'Host header port does not match server port.',
    );
  }
}

/**
 * Rejects non-loopback cross-origin requests.
 */
export function validateOriginHeader(
  originHeader: string | string[] | undefined,
  listeningPort: number,
): void {
  if (originHeader === undefined) return;
  if (typeof originHeader !== 'string') {
    throw new HttpError(403, 'INVALID_ORIGIN', 'Invalid Origin header.');
  }
  const normalized = originHeader.trim().toLowerCase();
  const allowed = new Set([
    `http://127.0.0.1:${listeningPort}`,
    `http://localhost:${listeningPort}`,
  ]);
  if (!allowed.has(normalized)) {
    throw new HttpError(
      403,
      'INVALID_ORIGIN',
      'Cross-origin requests are forbidden.',
    );
  }
}

/**
 * Verifies `Authorization: Bearer <ownerToken>` using constant-time comparison.
 */
export function verifyBearerToken(
  authHeader: string | string[] | undefined,
  expectedToken: string,
): void {
  if (typeof authHeader !== 'string') {
    throw new HttpError(401, 'UNAUTHORIZED', 'Missing Authorization header.');
  }
  const match = /^Bearer\s+(\S+)$/u.exec(authHeader.trim());
  if (!match) {
    throw new HttpError(
      401,
      'UNAUTHORIZED',
      'Authorization header must use Bearer scheme.',
    );
  }
  const providedBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Invalid owner token.');
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  options: { readonly optional?: boolean; readonly maxBytes?: number } = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf =
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds ${maxBytes} bytes.`,
      );
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (options.optional) return undefined;
    throw new HttpError(400, 'INVALID_JSON', 'Request body is required.');
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(
      400,
      'INVALID_JSON',
      'Request body must be valid JSON.',
    );
  }
}

function validateAttachment(raw: unknown, index: number): Attachment {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `attachments[${index}] must be an object.`,
    );
  }
  assertOnlyKeys(raw, ['id', 'name', 'kind'], `attachments[${index}]`);
  const id = requireNonEmptyString(raw.id, `attachments[${index}].id`, 256);
  const name = requireNonEmptyString(
    raw.name,
    `attachments[${index}].name`,
    512,
  );
  if (raw.kind !== 'file' && raw.kind !== 'image') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `attachments[${index}].kind must be "file" or "image".`,
    );
  }
  return { id, name, kind: raw.kind };
}

export function validateFolderRef(raw: unknown, label = 'folder'): FolderRef {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  assertOnlyKeys(raw, ['id', 'name', 'kind'], label);
  const id = requireNonEmptyString(raw.id, `${label}.id`, 256);
  const name = requireNonEmptyString(raw.name, `${label}.name`, 512);
  if (raw.kind !== 'folder' && raw.kind !== 'repository') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.kind must be "folder" or "repository".`,
    );
  }
  return { id, name, kind: raw.kind };
}

export function validateWish(raw: unknown): Wish {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Wish body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['text', 'attachments', 'folders'], 'wish');
  const text = requireNonEmptyString(raw.text, 'wish.text', 100_000);
  if (!Array.isArray(raw.attachments)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'wish.attachments must be an array.',
    );
  }
  if (!Array.isArray(raw.folders)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'wish.folders must be an array.',
    );
  }
  const attachments = raw.attachments.map((item, idx) =>
    validateAttachment(item, idx),
  );
  const folders = raw.folders.map((item, idx) =>
    validateFolderRef(item, `folders[${idx}]`),
  );
  return { text, attachments, folders };
}

export function validatePermissionResponse(raw: unknown): PermissionResponse {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Permission response must be an object.',
    );
  }
  assertOnlyKeys(raw, ['reply'], 'permission response');
  if (raw.reply !== 'allow-once' && raw.reply !== 'deny') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'permission.reply must be "allow-once" or "deny".',
    );
  }
  return { reply: raw.reply };
}

export function validateQuestionResponse(raw: unknown): QuestionResponse {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Question response must be an object.',
    );
  }
  assertOnlyKeys(raw, ['answers'], 'question response');
  if (!Array.isArray(raw.answers)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'answers must be an array.');
  }
  const answers: Answer[] = raw.answers.map((entry, idx) => {
    if (!isPlainObject(entry)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `answers[${idx}] must be an object.`,
      );
    }
    const questionId = requireNonEmptyString(
      entry.questionId,
      `answers[${idx}].questionId`,
      256,
    );
    if (entry.kind === 'single') {
      assertOnlyKeys(
        entry,
        ['questionId', 'kind', 'optionId'],
        `answers[${idx}]`,
      );
      const optionId = requireNonEmptyString(
        entry.optionId,
        `answers[${idx}].optionId`,
        256,
      );
      return { questionId, kind: 'single', optionId };
    }
    if (entry.kind === 'multiple') {
      assertOnlyKeys(
        entry,
        ['questionId', 'kind', 'optionIds'],
        `answers[${idx}]`,
      );
      if (!Array.isArray(entry.optionIds)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `answers[${idx}].optionIds must be an array.`,
        );
      }
      const optionIds = entry.optionIds.map((opt, optIdx) =>
        requireNonEmptyString(opt, `answers[${idx}].optionIds[${optIdx}]`, 256),
      );
      return { questionId, kind: 'multiple', optionIds };
    }
    if (entry.kind === 'text') {
      assertOnlyKeys(entry, ['questionId', 'kind', 'text'], `answers[${idx}]`);
      if (typeof entry.text !== 'string') {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `answers[${idx}].text must be a string.`,
        );
      }
      if (entry.text.length > 20_000) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `answers[${idx}].text is too long.`,
        );
      }
      return { questionId, kind: 'text', text: entry.text };
    }
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `answers[${idx}].kind must be "single", "multiple", or "text".`,
    );
  });
  return { answers };
}

export function validateDetailTurnOver(raw: unknown): DetailTurnOver {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'DetailTurnOver body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['pluginIds'], 'detail turn-over');
  if (raw.pluginIds === undefined) return {};
  if (!Array.isArray(raw.pluginIds)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'pluginIds must be an array of strings.',
    );
  }
  const pluginIds = raw.pluginIds.map((item, idx) =>
    requireNonEmptyString(item, `pluginIds[${idx}]`, 256),
  );
  return { pluginIds };
}

export function validateMiniAppPluginsInput(raw: unknown): {
  readonly pluginIds: readonly string[];
} {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MiniApp plugins body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['pluginIds'], 'miniapp plugins');
  if (!Array.isArray(raw.pluginIds)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'pluginIds must be an array.');
  }
  const pluginIds = raw.pluginIds.map((item, idx) =>
    requireNonEmptyString(item, `pluginIds[${idx}]`, 256),
  );
  return { pluginIds };
}

function validateAccess(raw: unknown, field: string): FolderGrant['access'] {
  if (raw !== 'read' && raw !== 'read-write') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must be "read" or "read-write".`,
    );
  }
  return raw;
}

export function validateFolderGrantInput(raw: unknown): FolderGrantInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Folder grant body must be an object.',
    );
  }
  if ('grantedAt' in raw) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'grantedAt is generated by Core and must not be supplied by callers.',
    );
  }
  assertOnlyKeys(raw, ['folder', 'path', 'access'], 'folder grant');
  const folder = validateFolderRef(raw.folder, 'folder');
  const rawPath = requireNonEmptyString(raw.path, 'path', 4096);
  if (rawPath.includes('\0')) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'path must not contain NUL bytes.',
    );
  }
  const strippedPath =
    process.platform === 'win32' && rawPath.startsWith('\\\\?\\')
      ? rawPath.startsWith('\\\\?\\UNC\\')
        ? `\\\\${rawPath.slice('\\\\?\\UNC\\'.length)}`
        : rawPath.slice('\\\\?\\'.length)
      : rawPath;
  if (!path.isAbsolute(strippedPath)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'path must be an absolute host-resolved path.',
    );
  }
  const normalizedPath = canonicalizePathWithExistingAncestor(rawPath);
  if (isSameOrSubpath(normalizedPath, path.join(homedir(), '.minimax'))) {
    throw new HttpError(
      400,
      'FORBIDDEN_PATH',
      'Granting access to ~/.minimax is not permitted.',
    );
  }
  const access = validateAccess(raw.access, 'access');
  return { folder, path: normalizedPath, access };
}

function validateModelRef(raw: unknown, label: string): ModelRef {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  assertOnlyKeys(raw, ['providerId', 'modelId'], label);
  return {
    providerId: requireNonEmptyString(
      raw.providerId,
      `${label}.providerId`,
      128,
    ),
    modelId: requireNonEmptyString(raw.modelId, `${label}.modelId`, 256),
  };
}

function validateModelSettings(raw: unknown): ModelSettings {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'models.roles must be an object.',
    );
  }
  assertOnlyKeys(raw, ['bunny', 'planner', 'worker', 'detail'], 'models.roles');
  const bunny = validateModelRef(raw.bunny, 'roles.bunny');
  const planner = validateModelRef(raw.planner, 'roles.planner');
  const worker = validateModelRef(raw.worker, 'roles.worker');

  if (!isPlainObject(raw.detail)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'roles.detail must be an object.',
    );
  }
  if (raw.detail.inheritWorker === true) {
    assertOnlyKeys(raw.detail, ['inheritWorker'], 'roles.detail');
    return { bunny, planner, worker, detail: { inheritWorker: true } };
  }
  if (raw.detail.inheritWorker === false) {
    assertOnlyKeys(raw.detail, ['inheritWorker', 'model'], 'roles.detail');
    return {
      bunny,
      planner,
      worker,
      detail: {
        inheritWorker: false,
        model: validateModelRef(raw.detail.model, 'roles.detail.model'),
      },
    };
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'roles.detail.inheritWorker must be a boolean.',
  );
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const FORBIDDEN_OBJECT_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);
const KNOWN_PROVIDER_IDS = new Set([
  'minimax',
  'openai',
  'anthropic',
  'custom-openai',
]);
const CONFIGURABLE_ENDPOINT_PROVIDER_IDS = new Set(['openai', 'custom-openai']);

/**
 * Validates an optional custom provider endpoint base URL.
 * Empty string is allowed (explicitly clears the endpoint); non-empty values must be valid
 * `http://` or `https://` URLs without embedded credentials.
 */
export function validateProviderBaseUrl(
  raw: unknown,
  field = 'baseUrl',
): string {
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be a string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > 2048) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} exceeds maximum length (2048).`,
    );
  }
  if (hasControlChars(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must not contain control characters.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must be a valid http:// or https:// URL.`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must use http:// or https:// protocol.`,
    );
  }
  if (!parsed.hostname) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must include a valid host.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must not embed credentials; configure the API key separately.`,
    );
  }
  return trimmed;
}

/**
 * Validates, trims, and deduplicates a provider model ID list.
 */
export function validateProviderModels(
  raw: unknown,
  field = 'models',
): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must be an array of strings.`,
    );
  }
  if (raw.length > 200) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} exceeds maximum count (200).`,
    );
  }
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx];
    if (typeof item !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${field}[${idx}] must be a string.`,
      );
    }
    if (hasControlChars(item)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${field}[${idx}] must not contain control characters.`,
      );
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > 256) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${field}[${idx}] exceeds maximum length (256).`,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
  }
  return cleaned;
}

/**
 * Runtime schema validation for `PUT /v1/settings`.
 * Enforces zero-telemetry invariant (`telemetry: false` cannot be overridden) and rejects unknown/sensitive overrides.
 */
export function validateSettingsChange(raw: unknown): SettingsChange {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'SettingsChange body must be an object.',
    );
  }
  if ('telemetry' in raw || 'ownerToken' in raw || 'dataDir' in raw) {
    throw new HttpError(
      400,
      'FORBIDDEN_SETTING_OVERRIDE',
      'Telemetry and core host security settings cannot be overridden.',
    );
  }
  const kind = raw.kind;
  switch (kind) {
    case 'models': {
      assertOnlyKeys(raw, ['kind', 'roles'], 'settings(models)');
      return { kind: 'models', roles: validateModelSettings(raw.roles) };
    }
    case 'set-key': {
      assertOnlyKeys(raw, ['kind', 'providerId', 'value'], 'settings(set-key)');
      const providerId = requireNonEmptyString(
        raw.providerId,
        'providerId',
        128,
      );
      if (
        FORBIDDEN_OBJECT_KEYS.has(providerId) ||
        !KNOWN_PROVIDER_IDS.has(providerId)
      ) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `Unknown providerId "${providerId}".`,
        );
      }
      const value = requireNonEmptyString(raw.value, 'value', 4096);
      return { kind: 'set-key', providerId, value };
    }
    case 'remove-key': {
      assertOnlyKeys(raw, ['kind', 'providerId'], 'settings(remove-key)');
      const providerId = requireNonEmptyString(
        raw.providerId,
        'providerId',
        128,
      );
      if (
        FORBIDDEN_OBJECT_KEYS.has(providerId) ||
        !KNOWN_PROVIDER_IDS.has(providerId)
      ) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `Unknown providerId "${providerId}".`,
        );
      }
      return { kind: 'remove-key', providerId };
    }
    case 'configure-provider': {
      assertOnlyKeys(
        raw,
        ['kind', 'providerId', 'baseUrl', 'models'],
        'settings(configure-provider)',
      );
      const providerId = requireNonEmptyString(
        raw.providerId,
        'providerId',
        128,
      );
      if (
        FORBIDDEN_OBJECT_KEYS.has(providerId) ||
        !CONFIGURABLE_ENDPOINT_PROVIDER_IDS.has(providerId)
      ) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          `Provider "${providerId}" is not a supported custom-endpoint provider.`,
        );
      }
      const baseUrl =
        raw.baseUrl !== undefined
          ? validateProviderBaseUrl(raw.baseUrl, 'baseUrl')
          : undefined;
      const models =
        raw.models !== undefined
          ? validateProviderModels(raw.models, 'models')
          : undefined;
      return {
        kind: 'configure-provider',
        providerId,
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(models !== undefined ? { models } : {}),
      };
    }
    case 'connection': {
      assertOnlyKeys(raw, ['kind', 'id', 'enabled'], 'settings(connection)');
      const id = requireNonEmptyString(raw.id, 'id', 256);
      if (typeof raw.enabled !== 'boolean') {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'connection.enabled must be a boolean.',
        );
      }
      return { kind: 'connection', id, enabled: raw.enabled };
    }
    case 'grant-folder': {
      if ('grantedAt' in raw) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'grantedAt is assigned by Core and must not be supplied.',
        );
      }
      assertOnlyKeys(
        raw,
        ['kind', 'folder', 'access'],
        'settings(grant-folder)',
      );
      const folder = validateFolderRef(raw.folder, 'folder');
      const access = validateAccess(raw.access, 'access');
      return { kind: 'grant-folder', folder, access };
    }
    case 'revoke-folder': {
      assertOnlyKeys(raw, ['kind', 'folderId'], 'settings(revoke-folder)');
      const folderId = requireNonEmptyString(raw.folderId, 'folderId', 256);
      return { kind: 'revoke-folder', folderId };
    }
    case 'preferences': {
      assertOnlyKeys(raw, ['kind', 'preferences'], 'settings(preferences)');
      if (!isPlainObject(raw.preferences)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'preferences must be an object.',
        );
      }
      if ('telemetry' in raw.preferences) {
        throw new HttpError(
          400,
          'FORBIDDEN_SETTING_OVERRIDE',
          'Telemetry is permanently disabled (telemetry: false) and cannot be modified.',
        );
      }
      if ('history' in raw.preferences) {
        throw new HttpError(
          400,
          'FORBIDDEN_SETTING_OVERRIDE',
          'Pure History policy is immutable and cannot be modified.',
        );
      }
      assertOnlyKeys(raw.preferences, ['theme', 'keepInTray'], 'preferences');
      const theme = raw.preferences.theme;
      if (theme !== 'system' && theme !== 'light' && theme !== 'dark') {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'preferences.theme must be "system", "light", or "dark".',
        );
      }
      if (typeof raw.preferences.keepInTray !== 'boolean') {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'preferences.keepInTray must be a boolean.',
        );
      }
      return {
        kind: 'preferences',
        preferences: { theme, keepInTray: raw.preferences.keepInTray },
      };
    }
    default:
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Unsupported settings change kind: ${String(kind)}.`,
      );
  }
}

export function validateMiniAppBridgeCall(raw: unknown): MiniAppCall {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MiniApp bridge call must be an object.',
    );
  }
  assertOnlyKeys(raw, ['method', 'args'], 'miniapp bridge call');
  const method = requireNonEmptyString(raw.method, 'method', 128);
  if (
    method !== 'message.append' &&
    !/^(agent|window)\.[a-zA-Z0-9_.-]+$/u.test(method)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MiniApp bridge method must be "message.append", "agent.*", or "window.*".',
    );
  }
  return {
    method: method as MiniAppCall['method'],
    args: raw.args,
  };
}

export function validateMiniAppLaunchRedeemInput(
  raw: unknown,
): MiniAppLaunchRedeemInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MiniApp launch redeem body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['viewToken'], 'miniapp launch redeem');
  const viewToken = requireNonEmptyString(raw.viewToken, 'viewToken', 512);
  return { viewToken };
}

function assertAgentOnlyKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new MiniAppAgentGatewayError(
        'INVALID_ARGUMENTS',
        `Unexpected field "${key}" in ${label}.`,
      );
    }
  }
}

function optionalAgentString(
  raw: unknown,
  field: string,
  maxLength = 4096,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      `${field} must be a string.`,
    );
  }
  if (raw.length > maxLength) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      `${field} exceeds maximum length (${maxLength}).`,
    );
  }
  return raw;
}

function optionalAgentBoolean(
  raw: unknown,
  field: string,
): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      `${field} must be a boolean.`,
    );
  }
  return raw;
}

export function validateMiniAppAgentRunRequest(
  raw: unknown,
): MiniAppAgentRunGatewayRequest {
  if (!isPlainObject(raw)) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'Agent run body must be an object.',
    );
  }
  assertAgentOnlyKeys(
    raw,
    [
      'text',
      'sessionId',
      'model',
      'agent',
      'requestId',
      'hasEventListener',
      'generation',
      'hostSessionId',
      'inChat',
    ],
    'agent.run',
  );
  if (typeof raw.text !== 'string') {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'run.text must be a string.',
    );
  }
  const sessionId = optionalAgentString(raw.sessionId, 'run.sessionId', 512);
  const agent = optionalAgentString(raw.agent, 'run.agent', 256);
  const requestId = optionalAgentString(raw.requestId, 'run.requestId', 256);
  const hasEventListener = optionalAgentBoolean(
    raw.hasEventListener,
    'run.hasEventListener',
  );
  const generation = optionalAgentString(raw.generation, 'run.generation', 256);
  const hostSessionId = optionalAgentString(
    raw.hostSessionId,
    'run.hostSessionId',
    512,
  );
  const inChat = optionalAgentBoolean(raw.inChat, 'run.inChat');

  return {
    text: raw.text,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(raw.model !== undefined
      ? { model: raw.model as MiniAppAgentRunGatewayRequest['model'] }
      : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(hasEventListener !== undefined ? { hasEventListener } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(hostSessionId !== undefined ? { hostSessionId } : {}),
    ...(inChat !== undefined ? { inChat } : {}),
  };
}

export function validateMiniAppAgentAnswerRequest(
  raw: unknown,
): MiniAppAgentAnswerGatewayRequest {
  if (!isPlainObject(raw)) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'Agent answer body must be an object.',
    );
  }
  assertAgentOnlyKeys(
    raw,
    [
      'sessionId',
      'questionId',
      'answers',
      'model',
      'requestId',
      'hasEventListener',
      'generation',
      'hostSessionId',
      'inChat',
    ],
    'agent.answer',
  );
  if (typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'answer.sessionId must be a non-empty string.',
    );
  }
  if (typeof raw.questionId !== 'string' || !raw.questionId.trim()) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'answer.questionId must be a non-empty string.',
    );
  }
  if (!Array.isArray(raw.answers)) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'answer.answers must be an array.',
    );
  }
  const requestId = optionalAgentString(raw.requestId, 'answer.requestId', 256);
  const hasEventListener = optionalAgentBoolean(
    raw.hasEventListener,
    'answer.hasEventListener',
  );
  const generation = optionalAgentString(
    raw.generation,
    'answer.generation',
    256,
  );
  const hostSessionId = optionalAgentString(
    raw.hostSessionId,
    'answer.hostSessionId',
    512,
  );
  const inChat = optionalAgentBoolean(raw.inChat, 'answer.inChat');

  return {
    sessionId: raw.sessionId,
    questionId: raw.questionId,
    answers: raw.answers as MiniAppAgentAnswerGatewayRequest['answers'],
    ...(raw.model !== undefined
      ? { model: raw.model as MiniAppAgentAnswerGatewayRequest['model'] }
      : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(hasEventListener !== undefined ? { hasEventListener } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(hostSessionId !== undefined ? { hostSessionId } : {}),
    ...(inChat !== undefined ? { inChat } : {}),
  };
}

export function validateMiniAppAgentReplyRequest(
  raw: unknown,
): MiniAppAgentReplyGatewayRequest {
  if (!isPlainObject(raw)) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'Agent reply body must be an object.',
    );
  }
  assertAgentOnlyKeys(
    raw,
    ['sessionId', 'requestId', 'decision', 'generation'],
    'agent.reply',
  );
  if (typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'reply.sessionId must be a non-empty string.',
    );
  }
  if (typeof raw.requestId !== 'string' || !raw.requestId.trim()) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'reply.requestId must be a non-empty string.',
    );
  }
  if (raw.decision !== 'allowOnce' && raw.decision !== 'deny') {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'reply.decision must be "allowOnce" or "deny".',
    );
  }
  const generation = optionalAgentString(
    raw.generation,
    'reply.generation',
    256,
  );
  return {
    sessionId: raw.sessionId,
    requestId: raw.requestId,
    decision: raw.decision,
    ...(generation !== undefined ? { generation } : {}),
  };
}

export function validateMiniAppAgentCancelRequest(
  raw: unknown,
): MiniAppAgentCancelGatewayRequest {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'Agent cancel body must be an object.',
    );
  }
  assertAgentOnlyKeys(
    raw,
    ['requestId', 'cancelAll', 'generation'],
    'agent.cancel',
  );
  const requestId = optionalAgentString(raw.requestId, 'cancel.requestId', 256);
  const cancelAll = optionalAgentBoolean(raw.cancelAll, 'cancel.cancelAll');
  const generation = optionalAgentString(
    raw.generation,
    'cancel.generation',
    256,
  );
  return {
    ...(requestId !== undefined ? { requestId } : {}),
    ...(cancelAll !== undefined ? { cancelAll } : {}),
    ...(generation !== undefined ? { generation } : {}),
  };
}

export function validateMiniAppAgentOpenRequest(
  raw: unknown,
): MiniAppAgentOpenGatewayRequest {
  if (!isPlainObject(raw)) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'Agent open body must be an object.',
    );
  }
  assertAgentOnlyKeys(
    raw,
    ['sessionId', 'generation', 'hostSessionId', 'inChat'],
    'agent.open',
  );
  if (typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'open.sessionId must be a non-empty string.',
    );
  }
  const generation = optionalAgentString(
    raw.generation,
    'open.generation',
    256,
  );
  const hostSessionId = optionalAgentString(
    raw.hostSessionId,
    'open.hostSessionId',
    512,
  );
  const inChat = optionalAgentBoolean(raw.inChat, 'open.inChat');
  return {
    sessionId: raw.sessionId,
    ...(generation !== undefined ? { generation } : {}),
    ...(hostSessionId !== undefined ? { hostSessionId } : {}),
    ...(inChat !== undefined ? { inChat } : {}),
  };
}

export function validateMiniAppAgentCreateRequest(
  raw: unknown,
): MiniAppAgentCreateGatewayRequest {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new MiniAppAgentGatewayError(
      'INVALID_ARGUMENTS',
      'Agent create body must be an object.',
    );
  }
  assertAgentOnlyKeys(
    raw,
    ['agent', 'generation', 'hostSessionId', 'inChat'],
    'agent.create',
  );
  const agent = optionalAgentString(raw.agent, 'create.agent', 256);
  const generation = optionalAgentString(
    raw.generation,
    'create.generation',
    256,
  );
  const hostSessionId = optionalAgentString(
    raw.hostSessionId,
    'create.hostSessionId',
    512,
  );
  const inChat = optionalAgentBoolean(raw.inChat, 'create.inChat');
  return {
    ...(agent !== undefined ? { agent } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(hostSessionId !== undefined ? { hostSessionId } : {}),
    ...(inChat !== undefined ? { inChat } : {}),
  };
}

export function parseMiniAppAgentContextQuery(searchParams: URLSearchParams): {
  readonly generation?: string;
  readonly hostSessionId?: string;
  readonly inChat?: boolean;
} {
  const generation = searchParams.get('generation')?.trim() || undefined;
  const hostSessionId = searchParams.get('hostSessionId')?.trim() || undefined;
  const rawInChat = searchParams.get('inChat')?.trim();
  const inChat =
    rawInChat === '1' || rawInChat === 'true'
      ? true
      : rawInChat === '0' || rawInChat === 'false'
        ? false
        : hostSessionId !== undefined
          ? true
          : undefined;
  return {
    ...(generation !== undefined ? { generation } : {}),
    ...(hostSessionId !== undefined ? { hostSessionId } : {}),
    ...(inChat !== undefined ? { inChat } : {}),
  };
}

export function parseMiniAppAgentSessionQuery(searchParams: URLSearchParams): {
  readonly sessionId?: string;
  readonly generation?: string;
  readonly hostSessionId?: string;
  readonly inChat?: boolean;
} {
  const ctx = parseMiniAppAgentContextQuery(searchParams);
  const sessionId = searchParams.get('sessionId')?.trim() || undefined;
  return {
    ...ctx,
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

export function validateRegisterAttachmentsInput(
  raw: unknown,
): RegisterAttachmentsInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'RegisterAttachmentsInput body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['source', 'paths'], 'attachments.register');
  if (raw.source !== 'picker' && raw.source !== 'drop') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'attachments.register.source must be "picker" or "drop".',
    );
  }
  if (!Array.isArray(raw.paths)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'attachments.register.paths must be an array.',
    );
  }
  if (raw.paths.length > 20) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'attachments.register.paths exceeds maximum count (20).',
    );
  }
  const paths: string[] = [];
  for (let idx = 0; idx < raw.paths.length; idx += 1) {
    const entry = raw.paths[idx];
    if (typeof entry !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `paths[${idx}] must be a string.`,
      );
    }
    if (!entry.trim()) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `paths[${idx}] must not be empty.`,
      );
    }
    if (entry.length > 4096) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `paths[${idx}] exceeds maximum length (4096).`,
      );
    }
    // Preserve exact native filename whitespace (do not .trim() file paths).
    const rawPath = entry;
    if (rawPath.includes('\0')) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `paths[${idx}] must not contain NUL bytes.`,
      );
    }
    const strippedPath =
      process.platform === 'win32' && rawPath.startsWith('\\\\?\\')
        ? rawPath.startsWith('\\\\?\\UNC\\')
          ? `\\\\${rawPath.slice('\\\\?\\UNC\\'.length)}`
          : rawPath.slice('\\\\?\\'.length)
        : rawPath;
    if (!path.isAbsolute(strippedPath)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `paths[${idx}] must be an absolute host-resolved path.`,
      );
    }
    paths.push(rawPath);
  }
  return { source: raw.source, paths };
}

export function validateAttachmentRef(
  raw: unknown,
  label = 'attachment',
): AttachmentRef {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  assertOnlyKeys(raw, ['id', 'name', 'mimeType', 'sizeBytes', 'kind'], label);
  const id = requireNonEmptyString(raw.id, `${label}.id`, 256);
  const name = requireNonEmptyString(raw.name, `${label}.name`, 512);
  const mimeType = requireNonEmptyString(
    raw.mimeType,
    `${label}.mimeType`,
    256,
  );
  if (
    typeof raw.sizeBytes !== 'number' ||
    !Number.isSafeInteger(raw.sizeBytes) ||
    raw.sizeBytes < 0
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.sizeBytes must be a non-negative safe integer.`,
    );
  }
  if (raw.kind !== 'image' && raw.kind !== 'video' && raw.kind !== 'file') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.kind must be "image", "video", or "file".`,
    );
  }
  return { id, name, mimeType, sizeBytes: raw.sizeBytes, kind: raw.kind };
}

export function validateComposerInput(
  raw: unknown,
  label = 'composer',
): ComposerInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  assertOnlyKeys(raw, ['text', 'attachments', 'folders'], label);
  if (typeof raw.text !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.text must be a string.`,
    );
  }
  if (raw.text.length > 100_000) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.text exceeds maximum length (100000).`,
    );
  }
  if (!Array.isArray(raw.attachments)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.attachments must be an array.`,
    );
  }
  if (!Array.isArray(raw.folders)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.folders must be an array.`,
    );
  }
  const attachments = raw.attachments.map((item, idx) =>
    validateAttachmentRef(item, `${label}.attachments[${idx}]`),
  );
  const folders = raw.folders.map((item, idx) =>
    validateFolderRef(item, `${label}.folders[${idx}]`),
  );
  if (!raw.text.trim() && attachments.length === 0) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} must provide non-empty text or at least one attachment.`,
    );
  }
  return { text: raw.text, attachments, folders };
}

export function validateSendConversationInput(
  raw: unknown,
): SendConversationInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'SendConversationInput body must be an object.',
    );
  }
  assertOnlyKeys(
    raw,
    ['text', 'attachments', 'folders', 'requestId', 'deliveryMode'],
    'send',
  );
  const requestId = requireNonEmptyString(raw.requestId, 'send.requestId', 256);
  let deliveryMode: DeliveryMode | undefined;
  if (raw.deliveryMode !== undefined) {
    if (
      raw.deliveryMode !== 'send' &&
      raw.deliveryMode !== 'steer' &&
      raw.deliveryMode !== 'enqueue'
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'send.deliveryMode must be "send", "steer", or "enqueue".',
      );
    }
    deliveryMode = raw.deliveryMode;
  }
  const content = validateComposerInput(
    { text: raw.text, attachments: raw.attachments, folders: raw.folders },
    'send',
  );
  return {
    ...content,
    requestId,
    ...(deliveryMode !== undefined ? { deliveryMode } : {}),
  };
}

export function validateUpdateQueuedMessageInput(
  raw: unknown,
): UpdateQueuedMessageInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'UpdateQueuedMessageInput body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['expectedRevision', 'content'], 'queue.update');
  const expectedRevision = requireNonEmptyString(
    raw.expectedRevision,
    'queue.update.expectedRevision',
    128,
  );
  const content = validateComposerInput(raw.content, 'queue.update.content');
  return { expectedRevision, content };
}

export function validateReorderQueuedMessagesInput(
  raw: unknown,
): ReorderQueuedMessagesInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'ReorderQueuedMessagesInput body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['expectedRevision', 'messageIds'], 'queue.reorder');
  const expectedRevision = requireNonEmptyString(
    raw.expectedRevision,
    'queue.reorder.expectedRevision',
    128,
  );
  if (!Array.isArray(raw.messageIds)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'queue.reorder.messageIds must be an array.',
    );
  }
  const seen = new Set<string>();
  const messageIds: string[] = [];
  for (let idx = 0; idx < raw.messageIds.length; idx += 1) {
    const id = requireNonEmptyString(
      raw.messageIds[idx],
      `queue.reorder.messageIds[${idx}]`,
      256,
    );
    if (seen.has(id)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Duplicate messageId "${id}" in queue.reorder.messageIds.`,
      );
    }
    seen.add(id);
    messageIds.push(id);
  }
  return { expectedRevision, messageIds };
}

export function validateDeleteQueuedMessageInput(
  raw: unknown,
): DeleteQueuedMessageInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'DeleteQueuedMessageInput body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['expectedRevision'], 'queue.delete');
  const expectedRevision = requireNonEmptyString(
    raw.expectedRevision,
    'queue.delete.expectedRevision',
    128,
  );
  return { expectedRevision };
}

export function validateCompactionInput(raw: unknown): CompactionInput {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'CompactionInput body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['customInstructions'], 'compact');
  if (raw.customInstructions === undefined) return {};
  if (typeof raw.customInstructions !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'compact.customInstructions must be a string.',
    );
  }
  const trimmed = raw.customInstructions.trim();
  if (trimmed.length > 8192) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'compact.customInstructions exceeds maximum length (8192).',
    );
  }
  return trimmed ? { customInstructions: trimmed } : {};
}

export function validateConfirmTurnOverInput(
  raw: unknown,
): ConfirmTurnOverInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'ConfirmTurnOverInput body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['confirmationId'], 'turnOver');
  const confirmationId = requireNonEmptyString(
    raw.confirmationId,
    'turnOver.confirmationId',
    256,
  );
  return { confirmationId };
}
