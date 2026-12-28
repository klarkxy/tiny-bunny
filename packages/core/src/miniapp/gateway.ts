import { randomBytes, timingSafeEqual } from 'node:crypto';

import type {
  MiniAppCall,
  MiniAppLaunchCoordinates,
  MiniAppMessageAppendResult,
  MiniAppSurfaceWindowSpec,
  MiniAppWindowOptions,
  MiniAppWindowPatch,
  MiniAppWindowState,
} from '@tiny-bunny/core-contract';

import { HttpError } from '../server/validation.js';

export const MAX_MESSAGE_APPEND_LENGTH = 100_000;
const DEFAULT_VIEW_TOKEN_TTL_MS = 60_000;
const MAX_CONSUMED_TOKEN_HISTORY = 512;
const MIN_WINDOW_DIM = 200;
const MAX_WINDOW_DIM = 10_000;

const ALLOWED_WINDOW_PATCH_KEYS = new Set([
  'mode',
  'width',
  'height',
  'x',
  'y',
  'visible',
  'resizable',
  'alwaysOnTop',
  'clickThrough',
  'skipTaskbar',
]);

export interface MiniAppGatewayOptions {
  /** Lifetime of an unredeemed one-time `viewToken` (default 60,000 ms). */
  readonly viewTokenTtlMs?: number;
  /** Optional clock override for deterministic tests. */
  readonly nowMs?: () => number;
  /**
   * Optional live credential validator invoked during `redeemViewToken`.
   * Return `false` when the generation has already been retired/revoked.
   */
  readonly isGenerationCurrent?: (coords: MiniAppLaunchCoordinates) => boolean;
}

export interface MiniAppBridgeExecutionContext {
  /** Returns true when this MiniApp has an available target conversation draft. */
  readonly hasTargetConversation: (appId: string) => boolean;
  /** Returns declared `surface.window` limits (if any) for policy enforcement. */
  readonly getSurfaceWindowSpec?: (
    appId: string,
  ) => MiniAppSurfaceWindowSpec | undefined;
  /** Invoked immediately after a confirmed `message.append` mutates the unsent draft. */
  readonly onDraftAppended?: (event: {
    readonly appId: string;
    readonly text: string;
    readonly draftLength: number;
  }) => void;
}

interface PendingViewTokenRecord {
  readonly token: string;
  readonly appId: string;
  readonly coords: MiniAppLaunchCoordinates;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function constantTimeEquals(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length !== rightBuf.length) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

/**
 * Checks whether a normalized HTTP pathname falls under the Host-reserved `/__mavis` prefix.
 * Both `/__mavis` and `/__mavis/*` are reserved and must always return 404 on Core HTTP routes.
 */
export function isHostReservedMavisPath(pathname: string): boolean {
  let normalized = pathname;
  try {
    normalized = decodeURIComponent(pathname);
  } catch {
    // Fall back to raw pathname if malformed percent-encoding is present.
  }
  const lower = normalized.toLowerCase();
  return lower === '/__mavis' || lower.startsWith('/__mavis/');
}

function validateLaunchCoordinates(
  coords: MiniAppLaunchCoordinates,
): MiniAppLaunchCoordinates {
  const appId = coords.appId.trim();
  if (!appId) {
    throw new HttpError(
      400,
      'INVALID_LAUNCH_COORDINATES',
      'MiniApp launch appId is required.',
    );
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(coords.origin);
  } catch {
    throw new HttpError(
      400,
      'INVALID_LAUNCH_COORDINATES',
      'MiniApp launch origin is invalid.',
    );
  }
  if (
    parsedOrigin.protocol !== 'http:' ||
    parsedOrigin.hostname !== '127.0.0.1'
  ) {
    throw new HttpError(
      400,
      'INVALID_LAUNCH_COORDINATES',
      'MiniApp launch origin must bind strictly to http://127.0.0.1:<port>.',
    );
  }
  const parsedPort = parsedOrigin.port ? Number(parsedOrigin.port) : 80;
  if (
    !Number.isInteger(coords.port) ||
    coords.port < 1 ||
    coords.port > 65_535 ||
    parsedPort !== coords.port
  ) {
    throw new HttpError(
      400,
      'INVALID_LAUNCH_COORDINATES',
      'MiniApp launch port does not match origin.',
    );
  }
  const surfacePath = coords.surfacePath.startsWith('/')
    ? coords.surfacePath
    : `/${coords.surfacePath}`;
  if (
    surfacePath.includes('\\') ||
    surfacePath.includes('//') ||
    surfacePath.includes('@') ||
    surfacePath.includes('?') ||
    surfacePath.includes('#')
  ) {
    throw new HttpError(
      400,
      'INVALID_LAUNCH_COORDINATES',
      'MiniApp surface path must be a clean host-relative path without query, fragment, or authority characters.',
    );
  }
  const canonicalOrigin = `http://127.0.0.1:${coords.port}`;
  let resolvedSurfaceUrl: URL;
  try {
    resolvedSurfaceUrl = new URL(surfacePath, canonicalOrigin);
  } catch {
    throw new HttpError(
      400,
      'INVALID_LAUNCH_COORDINATES',
      'MiniApp surface path is invalid.',
    );
  }
  if (resolvedSurfaceUrl.origin !== canonicalOrigin) {
    throw new HttpError(
      400,
      'INVALID_LAUNCH_COORDINATES',
      'MiniApp surface path must resolve strictly to the bound loopback origin.',
    );
  }
  if (isHostReservedMavisPath(resolvedSurfaceUrl.pathname)) {
    throw new HttpError(
      400,
      'INVALID_LAUNCH_COORDINATES',
      'MiniApp surface path must not target Host-reserved /__mavis.',
    );
  }
  const headerName = coords.loopbackHeader.name.trim();
  const headerValue = coords.loopbackHeader.value.trim();
  if (!headerName || !headerValue) {
    throw new HttpError(
      503,
      'LOOPBACK_AUTH_UNAVAILABLE',
      'MiniApp loopback credential header is missing.',
    );
  }
  const generation = coords.generation.trim();
  if (!generation) {
    throw new HttpError(
      400,
      'INVALID_LAUNCH_COORDINATES',
      'MiniApp launch generation is required.',
    );
  }
  return Object.freeze({
    appId,
    displayName: coords.displayName.trim() || appId,
    origin: `http://127.0.0.1:${coords.port}`,
    port: coords.port,
    surfacePath,
    generation,
    loopbackHeader: Object.freeze({ name: headerName, value: headerValue }),
    ...(coords.surfaceWindow
      ? { surfaceWindow: Object.freeze({ ...coords.surfaceWindow }) }
      : {}),
    ...(coords.agentAccess
      ? { agentAccess: Object.freeze([...coords.agentAccess]) }
      : {}),
    ...(coords.agentConcurrency !== undefined
      ? { agentConcurrency: coords.agentConcurrency }
      : {}),
  });
}

function validateWindowOptions(raw: unknown): MiniAppWindowOptions {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
  }
  const numericFields = [
    'width',
    'height',
    'minWidth',
    'minHeight',
    'x',
    'y',
  ] as const;
  for (const field of numericFields) {
    if (typeof raw[field] !== 'number' || !Number.isFinite(raw[field])) {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
    }
  }
  const width = raw.width as number;
  const height = raw.height as number;
  const minWidth = raw.minWidth as number;
  const minHeight = raw.minHeight as number;
  if (
    width < MIN_WINDOW_DIM ||
    width > MAX_WINDOW_DIM ||
    height < MIN_WINDOW_DIM ||
    height > MAX_WINDOW_DIM ||
    minWidth < MIN_WINDOW_DIM ||
    minWidth > MAX_WINDOW_DIM ||
    minHeight < MIN_WINDOW_DIM ||
    minHeight > MAX_WINDOW_DIM ||
    minWidth > width ||
    minHeight > height
  ) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
  }
  const boolFields = [
    'visible',
    'resizable',
    'frame',
    'transparent',
    'alwaysOnTop',
    'clickThrough',
    'skipTaskbar',
  ] as const;
  for (const field of boolFields) {
    if (typeof raw[field] !== 'boolean') {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
    }
  }
  if (raw.transparent === true && raw.frame !== false) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
  }
  return {
    width,
    height,
    minWidth,
    minHeight,
    x: raw.x as number,
    y: raw.y as number,
    visible: raw.visible as boolean,
    resizable: raw.resizable as boolean,
    frame: raw.frame as boolean,
    transparent: raw.transparent as boolean,
    alwaysOnTop: raw.alwaysOnTop as boolean,
    clickThrough: raw.clickThrough as boolean,
    skipTaskbar: raw.skipTaskbar as boolean,
  };
}

function validateWindowState(raw: unknown): MiniAppWindowState {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
  }
  if (raw.mode === 'inline') {
    const keys = Object.keys(raw);
    if (keys.length !== 1) {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
    }
    return { mode: 'inline' };
  }
  if (raw.mode === 'window') {
    const keys = Object.keys(raw);
    if (keys.some((key) => key !== 'mode' && key !== 'window')) {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
    }
    return { mode: 'window', window: validateWindowOptions(raw.window) };
  }
  throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
}

function validateWindowPatch(
  raw: unknown,
  spec: MiniAppSurfaceWindowSpec | undefined,
): MiniAppWindowPatch {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_WINDOW_PATCH_KEYS.has(key)) {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
    }
  }
  if (
    raw.mode !== undefined &&
    raw.mode !== 'inline' &&
    raw.mode !== 'window'
  ) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
  }
  for (const dimField of ['width', 'height'] as const) {
    if (raw[dimField] !== undefined) {
      const value = raw[dimField];
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < MIN_WINDOW_DIM ||
        value > MAX_WINDOW_DIM
      ) {
        throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
      }
    }
  }
  for (const posField of ['x', 'y'] as const) {
    if (raw[posField] !== undefined) {
      const value = raw[posField];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
      }
    }
  }
  for (const boolField of [
    'visible',
    'resizable',
    'alwaysOnTop',
    'clickThrough',
    'skipTaskbar',
  ] as const) {
    if (raw[boolField] !== undefined && typeof raw[boolField] !== 'boolean') {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
    }
  }
  if (raw.alwaysOnTop === true && spec?.alwaysOnTop !== true) {
    throw new HttpError(403, 'NOT_PERMITTED', 'not_permitted');
  }
  if (raw.clickThrough === true && spec?.clickThrough !== true) {
    throw new HttpError(403, 'NOT_PERMITTED', 'not_permitted');
  }
  return raw as MiniAppWindowPatch;
}

/**
 * Core-side MiniApp Gateway:
 * - Issues & enforces one-time redemption of `viewToken` → `MiniAppLaunchCoordinates`
 *   (strictly in memory, never serialized into ShellState or CoreEvent).
 * - Handles `/v1/miniapps/:id/bridge` (`message.append` draft-only, `window.*`, and
 *   M3 `agent.*` explicit `NOT_PERMITTED`).
 */
export class MiniAppGateway {
  private readonly viewTokenTtlMs: number;
  private readonly nowMs: () => number;
  private readonly isGenerationCurrent?: (
    coords: MiniAppLaunchCoordinates,
  ) => boolean;

  private readonly pendingTokens = new Map<string, PendingViewTokenRecord>();
  private readonly consumedTokens = new Set<string>();
  private readonly consumedTokenOrder: string[] = [];
  /** Unsent composer drafts per MiniApp detail conversation (never touches sent history). */
  private readonly unsentDrafts = new Map<string, string>();
  /** Mirrored window state per MiniApp synced from Electron Main. */
  private readonly windowStates = new Map<string, MiniAppWindowState>();

  constructor(options: MiniAppGatewayOptions = {}) {
    this.viewTokenTtlMs = options.viewTokenTtlMs ?? DEFAULT_VIEW_TOKEN_TTL_MS;
    this.nowMs = options.nowMs ?? Date.now;
    this.isGenerationCurrent = options.isGenerationCurrent;
  }

  /**
   * Issues a one-time `viewToken` bound to exact loopback launch coordinates and per-generation credentials.
   * Any previously unredeemed token for the same `appId` is revoked to avoid stale launch replay.
   */
  issueViewToken(coords: MiniAppLaunchCoordinates): string {
    this.pruneExpiredTokens();
    const validated = validateLaunchCoordinates(coords);
    for (const [existingToken, record] of this.pendingTokens.entries()) {
      if (record.appId === validated.appId) {
        this.pendingTokens.delete(existingToken);
      }
    }
    const token = randomBytes(32).toString('hex');
    const now = this.nowMs();

    this.pendingTokens.set(token, {
      token,
      appId: validated.appId,
      coords: validated,
      issuedAtMs: now,
      expiresAtMs: now + this.viewTokenTtlMs,
    });
    return token;
  }

  /**
   * Redeems a `viewToken` exactly once into `MiniAppLaunchCoordinates`.
   * Rejects replayed tokens (410), expired/retired tokens (410), and unknown/mismatched tokens (401).
   */
  redeemViewToken(appId: string, viewToken: string): MiniAppLaunchCoordinates {
    const trimmedAppId = appId.trim();
    const trimmedToken = viewToken.trim();
    if (!trimmedAppId || !trimmedToken) {
      this.pruneExpiredTokens();
      throw new HttpError(
        401,
        'INVALID_VIEW_TOKEN',
        'Invalid or missing MiniApp viewToken.',
      );
    }

    if (this.consumedTokens.has(trimmedToken)) {
      this.pruneExpiredTokens();
      throw new HttpError(
        410,
        'VIEW_TOKEN_CONSUMED',
        'MiniApp viewToken has already been redeemed.',
      );
    }

    // Look up BEFORE pruning expired tokens so an expired token reliably returns 410 VIEW_TOKEN_EXPIRED.
    let matchedRecord: PendingViewTokenRecord | undefined;
    for (const record of this.pendingTokens.values()) {
      if (constantTimeEquals(record.token, trimmedToken)) {
        matchedRecord = record;
        break;
      }
    }

    if (!matchedRecord) {
      this.pruneExpiredTokens();
      throw new HttpError(
        401,
        'INVALID_VIEW_TOKEN',
        'MiniApp viewToken is unknown or revoked.',
      );
    }
    if (matchedRecord.appId !== trimmedAppId) {
      this.pruneExpiredTokens();
      throw new HttpError(
        401,
        'INVALID_VIEW_TOKEN',
        'MiniApp viewToken does not match target appId.',
      );
    }

    // One-time consumption: delete before any validation error that retires this token.
    this.pendingTokens.delete(matchedRecord.token);
    this.pruneExpiredTokens();

    if (this.nowMs() > matchedRecord.expiresAtMs) {
      throw new HttpError(
        410,
        'VIEW_TOKEN_EXPIRED',
        'MiniApp viewToken has expired.',
      );
    }

    this.recordConsumedToken(matchedRecord.token);

    if (
      this.isGenerationCurrent &&
      !this.isGenerationCurrent(matchedRecord.coords)
    ) {
      throw new HttpError(
        410,
        'GENERATION_RETIRED',
        'MiniApp runtime generation was retired before viewToken redemption.',
      );
    }

    return matchedRecord.coords;
  }

  revokeApp(appId: string): void {
    const trimmed = appId.trim();
    for (const [token, record] of this.pendingTokens.entries()) {
      if (record.appId === trimmed) {
        this.pendingTokens.delete(token);
      }
    }
    this.windowStates.set(trimmed, { mode: 'inline' });
  }

  getDraft(appId: string): string {
    return this.unsentDrafts.get(appId) ?? '';
  }

  restoreDraft(appId: string, text: string): void {
    if (text) {
      this.unsentDrafts.set(appId, text);
    } else {
      this.unsentDrafts.delete(appId);
    }
  }

  clearDraft(appId: string): void {
    this.unsentDrafts.delete(appId);
  }

  getWindowState(appId: string): MiniAppWindowState {
    return this.windowStates.get(appId) ?? { mode: 'inline' };
  }

  /**
   * Executes a trusted Main-process-forwarded `/v1/miniapps/:id/bridge` call.
   *
   * - `agent.*`: M4 scope, strictly denied in M3 with HTTP 403 `NOT_PERMITTED`.
   * - `message.append`: validates <=100k chars, requires `confirmed: true`, appends strictly
   *   to unsent composer draft (never mutates sent chat history).
   * - `window.*`: validates & syncs window state/patches against manifest `surface.window` limits.
   */
  handleBridgeCall(
    appId: string,
    call: MiniAppCall,
    context: MiniAppBridgeExecutionContext,
  ): unknown {
    if (call.method.startsWith('agent.')) {
      throw new HttpError(403, 'NOT_PERMITTED', 'not_permitted');
    }

    if (call.method === 'message.append') {
      return this.handleMessageAppend(appId, call.args, context);
    }

    if (call.method === 'window.getState') {
      return this.getWindowState(appId);
    }

    if (call.method === 'window.update') {
      return this.handleWindowUpdate(appId, call.args, context);
    }

    if (call.method === 'window.focus') {
      if (call.args !== undefined && !isPlainObject(call.args)) {
        throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
      }
      return { ok: true, state: this.getWindowState(appId) };
    }

    throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
  }

  clear(): void {
    this.pendingTokens.clear();
    this.consumedTokens.clear();
    this.consumedTokenOrder.length = 0;
    this.unsentDrafts.clear();
    this.windowStates.clear();
  }

  private handleMessageAppend(
    appId: string,
    args: unknown,
    context: MiniAppBridgeExecutionContext,
  ): MiniAppMessageAppendResult {
    if (!isPlainObject(args) || typeof args.text !== 'string') {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
    }
    if (args.text.length > MAX_MESSAGE_APPEND_LENGTH) {
      throw new HttpError(413, 'TEXT_TOO_LARGE', 'text_too_large');
    }
    if (args.confirmed !== true) {
      throw new HttpError(403, 'NOT_ALLOWED', 'not_allowed');
    }
    if (!context.hasTargetConversation(appId)) {
      throw new HttpError(404, 'TARGET_UNAVAILABLE', 'target_unavailable');
    }

    const currentDraft = this.unsentDrafts.get(appId) ?? '';
    if (currentDraft.length + args.text.length > MAX_MESSAGE_APPEND_LENGTH) {
      throw new HttpError(413, 'TEXT_TOO_LARGE', 'text_too_large');
    }
    const nextDraft = `${currentDraft}${args.text}`;
    this.unsentDrafts.set(appId, nextDraft);
    context.onDraftAppended?.({
      appId,
      text: args.text,
      draftLength: nextDraft.length,
    });
    return {
      appended: true,
      draftLength: nextDraft.length,
    };
  }

  private handleWindowUpdate(
    appId: string,
    args: unknown,
    context: MiniAppBridgeExecutionContext,
  ): { readonly ok: true; readonly state: MiniAppWindowState } {
    if (!isPlainObject(args)) {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
    }
    const spec = context.getSurfaceWindowSpec?.(appId);

    // Electron Main pushes committed state snapshots as `{ state: MiniAppWindowState }`.
    if ('state' in args && Object.keys(args).every((k) => k === 'state')) {
      const nextState = validateWindowState(args.state);
      if (nextState.mode === 'window') {
        if (nextState.window.alwaysOnTop && spec?.alwaysOnTop !== true) {
          throw new HttpError(403, 'NOT_PERMITTED', 'not_permitted');
        }
        if (nextState.window.clickThrough && spec?.clickThrough !== true) {
          throw new HttpError(403, 'NOT_PERMITTED', 'not_permitted');
        }
      }
      this.windowStates.set(appId, nextState);
      return { ok: true, state: nextState };
    }

    // Direct patch validation (`{ patch }` or flat `MiniAppWindowPatch`).
    const patchCandidate = 'patch' in args ? args.patch : args;
    const patch = validateWindowPatch(patchCandidate, spec);
    const current = this.getWindowState(appId);

    if (current.mode === 'inline' && patch.mode !== 'window') {
      const nonModeKeys = Object.keys(patch).filter((k) => k !== 'mode');
      if (nonModeKeys.length > 0) {
        throw new HttpError(400, 'INLINE_MODE', 'inline_mode');
      }
      return { ok: true, state: current };
    }

    if (patch.mode === 'inline') {
      const nonModeKeys = Object.keys(patch).filter((k) => k !== 'mode');
      if (nonModeKeys.length > 0) {
        throw new HttpError(400, 'INLINE_MODE', 'inline_mode');
      }
      const next: MiniAppWindowState = { mode: 'inline' };
      this.windowStates.set(appId, next);
      return { ok: true, state: next };
    }

    const baseWindow: MiniAppWindowOptions =
      current.mode === 'window'
        ? current.window
        : {
            width: spec?.width ?? 960,
            height: spec?.height ?? 700,
            minWidth: spec?.minWidth ?? 480,
            minHeight: spec?.minHeight ?? 360,
            x: 0,
            y: 0,
            visible: true,
            resizable: spec?.resizable ?? true,
            frame: spec?.frame ?? true,
            transparent: spec?.transparent === true && spec?.frame === false,
            alwaysOnTop: spec?.alwaysOnTop ?? false,
            clickThrough: spec?.clickThrough ?? false,
            skipTaskbar: spec?.skipTaskbar ?? false,
          };

    const nextResizable = patch.resizable ?? baseWindow.resizable;
    if (
      current.mode === 'window' &&
      (patch.width !== undefined || patch.height !== undefined) &&
      !nextResizable
    ) {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid_request');
    }

    const nextWindow: MiniAppWindowOptions = validateWindowOptions({
      ...baseWindow,
      ...(patch.width !== undefined ? { width: Math.round(patch.width) } : {}),
      ...(patch.height !== undefined
        ? { height: Math.round(patch.height) }
        : {}),
      ...(patch.x !== undefined ? { x: Math.round(patch.x) } : {}),
      ...(patch.y !== undefined ? { y: Math.round(patch.y) } : {}),
      ...(patch.visible !== undefined ? { visible: patch.visible } : {}),
      ...(patch.resizable !== undefined ? { resizable: patch.resizable } : {}),
      ...(patch.alwaysOnTop !== undefined
        ? { alwaysOnTop: patch.alwaysOnTop }
        : {}),
      ...(patch.clickThrough !== undefined
        ? { clickThrough: patch.clickThrough }
        : {}),
      ...(patch.skipTaskbar !== undefined
        ? { skipTaskbar: patch.skipTaskbar }
        : {}),
    });
    const nextState: MiniAppWindowState = {
      mode: 'window',
      window: nextWindow,
    };
    this.windowStates.set(appId, nextState);
    return { ok: true, state: nextState };
  }

  private pruneExpiredTokens(): void {
    const now = this.nowMs();
    for (const [token, record] of this.pendingTokens.entries()) {
      if (now > record.expiresAtMs) {
        this.pendingTokens.delete(token);
      }
    }
  }

  private recordConsumedToken(token: string): void {
    if (this.consumedTokens.has(token)) return;
    this.consumedTokens.add(token);
    this.consumedTokenOrder.push(token);
    while (this.consumedTokenOrder.length > MAX_CONSUMED_TOKEN_HISTORY) {
      const oldest = this.consumedTokenOrder.shift();
      if (oldest) this.consumedTokens.delete(oldest);
    }
  }
}
