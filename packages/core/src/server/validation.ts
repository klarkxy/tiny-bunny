import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';

import type {
  FolderGrantInput,
  MiniAppCall,
  MiniAppLaunchRedeemInput,
} from '@tiny-bunny/core-contract';
import type {
  Answer,
  Attachment,
  DetailTurnOver,
  FolderGrant,
  FolderRef,
  ModelRef,
  ModelSettings,
  PermissionResponse,
  QuestionResponse,
  SettingsChange,
  Wish,
} from '@tiny-bunny/shared-contract';

import {
  canonicalizePathWithExistingAncestor,
  isSameOrSubpath,
} from '../data-dir.js';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(400, 'VALIDATION_ERROR', `Unexpected field "${key}" in ${label}.`);
    }
  }
}

function requireNonEmptyString(value: unknown, field: string, maxLength = 4096): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must not be empty.`);
  }
  if (trimmed.length > maxLength) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} exceeds maximum length (${maxLength}).`);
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
    throw new HttpError(403, 'INVALID_HOST', 'Host header is not an allowed loopback host.');
  }
  const portPart = match[2];
  if (portPart !== undefined && Number(portPart) !== listeningPort) {
    throw new HttpError(403, 'INVALID_HOST', 'Host header port does not match server port.');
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
    throw new HttpError(403, 'INVALID_ORIGIN', 'Cross-origin requests are forbidden.');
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
    throw new HttpError(401, 'UNAUTHORIZED', 'Authorization header must use Bearer scheme.');
  }
  const providedBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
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
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`);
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
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
}

function validateAttachment(raw: unknown, index: number): Attachment {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `attachments[${index}] must be an object.`);
  }
  assertOnlyKeys(raw, ['id', 'name', 'kind'], `attachments[${index}]`);
  const id = requireNonEmptyString(raw.id, `attachments[${index}].id`, 256);
  const name = requireNonEmptyString(raw.name, `attachments[${index}].name`, 512);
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
    throw new HttpError(400, 'VALIDATION_ERROR', 'Wish body must be an object.');
  }
  assertOnlyKeys(raw, ['text', 'attachments', 'folders'], 'wish');
  const text = requireNonEmptyString(raw.text, 'wish.text', 100_000);
  if (!Array.isArray(raw.attachments)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'wish.attachments must be an array.');
  }
  if (!Array.isArray(raw.folders)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'wish.folders must be an array.');
  }
  const attachments = raw.attachments.map((item, idx) => validateAttachment(item, idx));
  const folders = raw.folders.map((item, idx) => validateFolderRef(item, `folders[${idx}]`));
  return { text, attachments, folders };
}

export function validatePermissionResponse(raw: unknown): PermissionResponse {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Permission response must be an object.');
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
    throw new HttpError(400, 'VALIDATION_ERROR', 'Question response must be an object.');
  }
  assertOnlyKeys(raw, ['answers'], 'question response');
  if (!Array.isArray(raw.answers)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'answers must be an array.');
  }
  const answers: Answer[] = raw.answers.map((entry, idx) => {
    if (!isPlainObject(entry)) {
      throw new HttpError(400, 'VALIDATION_ERROR', `answers[${idx}] must be an object.`);
    }
    const questionId = requireNonEmptyString(entry.questionId, `answers[${idx}].questionId`, 256);
    if (entry.kind === 'single') {
      assertOnlyKeys(entry, ['questionId', 'kind', 'optionId'], `answers[${idx}]`);
      const optionId = requireNonEmptyString(entry.optionId, `answers[${idx}].optionId`, 256);
      return { questionId, kind: 'single', optionId };
    }
    if (entry.kind === 'multiple') {
      assertOnlyKeys(entry, ['questionId', 'kind', 'optionIds'], `answers[${idx}]`);
      if (!Array.isArray(entry.optionIds)) {
        throw new HttpError(400, 'VALIDATION_ERROR', `answers[${idx}].optionIds must be an array.`);
      }
      const optionIds = entry.optionIds.map((opt, optIdx) =>
        requireNonEmptyString(opt, `answers[${idx}].optionIds[${optIdx}]`, 256),
      );
      return { questionId, kind: 'multiple', optionIds };
    }
    if (entry.kind === 'text') {
      assertOnlyKeys(entry, ['questionId', 'kind', 'text'], `answers[${idx}]`);
      if (typeof entry.text !== 'string') {
        throw new HttpError(400, 'VALIDATION_ERROR', `answers[${idx}].text must be a string.`);
      }
      if (entry.text.length > 20_000) {
        throw new HttpError(400, 'VALIDATION_ERROR', `answers[${idx}].text is too long.`);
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
    throw new HttpError(400, 'VALIDATION_ERROR', 'DetailTurnOver body must be an object.');
  }
  assertOnlyKeys(raw, ['pluginIds'], 'detail turn-over');
  if (raw.pluginIds === undefined) return {};
  if (!Array.isArray(raw.pluginIds)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'pluginIds must be an array of strings.');
  }
  const pluginIds = raw.pluginIds.map((item, idx) =>
    requireNonEmptyString(item, `pluginIds[${idx}]`, 256),
  );
  return { pluginIds };
}

export function validateMiniAppPluginsInput(raw: unknown): { readonly pluginIds: readonly string[] } {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'MiniApp plugins body must be an object.');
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
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be "read" or "read-write".`);
  }
  return raw;
}

export function validateFolderGrantInput(raw: unknown): FolderGrantInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Folder grant body must be an object.');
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
    throw new HttpError(400, 'VALIDATION_ERROR', 'path must not contain NUL bytes.');
  }
  const strippedPath =
    process.platform === 'win32' && rawPath.startsWith('\\\\?\\')
      ? rawPath.startsWith('\\\\?\\UNC\\')
        ? `\\\\${rawPath.slice('\\\\?\\UNC\\'.length)}`
        : rawPath.slice('\\\\?\\'.length)
      : rawPath;
  if (!path.isAbsolute(strippedPath)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'path must be an absolute host-resolved path.');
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
    providerId: requireNonEmptyString(raw.providerId, `${label}.providerId`, 128),
    modelId: requireNonEmptyString(raw.modelId, `${label}.modelId`, 256),
  };
}

function validateModelSettings(raw: unknown): ModelSettings {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'models.roles must be an object.');
  }
  assertOnlyKeys(raw, ['bunny', 'planner', 'worker', 'detail'], 'models.roles');
  const bunny = validateModelRef(raw.bunny, 'roles.bunny');
  const planner = validateModelRef(raw.planner, 'roles.planner');
  const worker = validateModelRef(raw.worker, 'roles.worker');

  if (!isPlainObject(raw.detail)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'roles.detail must be an object.');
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
  throw new HttpError(400, 'VALIDATION_ERROR', 'roles.detail.inheritWorker must be a boolean.');
}

/**
 * Runtime schema validation for `PUT /v1/settings`.
 * Enforces zero-telemetry invariant (`telemetry: false` cannot be overridden) and rejects unknown/sensitive overrides.
 */
export function validateSettingsChange(raw: unknown): SettingsChange {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'SettingsChange body must be an object.');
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
      const providerId = requireNonEmptyString(raw.providerId, 'providerId', 128);
      const value = requireNonEmptyString(raw.value, 'value', 4096);
      return { kind: 'set-key', providerId, value };
    }
    case 'remove-key': {
      assertOnlyKeys(raw, ['kind', 'providerId'], 'settings(remove-key)');
      const providerId = requireNonEmptyString(raw.providerId, 'providerId', 128);
      return { kind: 'remove-key', providerId };
    }
    case 'connection': {
      assertOnlyKeys(raw, ['kind', 'id', 'enabled'], 'settings(connection)');
      const id = requireNonEmptyString(raw.id, 'id', 256);
      if (typeof raw.enabled !== 'boolean') {
        throw new HttpError(400, 'VALIDATION_ERROR', 'connection.enabled must be a boolean.');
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
      assertOnlyKeys(raw, ['kind', 'folder', 'access'], 'settings(grant-folder)');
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
        throw new HttpError(400, 'VALIDATION_ERROR', 'preferences must be an object.');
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
    throw new HttpError(400, 'VALIDATION_ERROR', 'MiniApp bridge call must be an object.');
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

export function validateMiniAppLaunchRedeemInput(raw: unknown): MiniAppLaunchRedeemInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'MiniApp launch redeem body must be an object.');
  }
  assertOnlyKeys(raw, ['viewToken'], 'miniapp launch redeem');
  const viewToken = requireNonEmptyString(raw.viewToken, 'viewToken', 512);
  return { viewToken };
}
