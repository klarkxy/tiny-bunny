import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type {
  MiniAppAgentPageErrorPayload,
  MiniAppAgentRunEvent,
  MiniAppAgentRunResult,
  MiniAppAgentStreamFrame,
} from '@tiny-bunny/core-contract';
import type {
  Conversation,
  HistoryEntryKind,
  HistorySearchOptions,
  HistorySearchScope,
  HistoryTerminationReason,
} from '@tiny-bunny/shared-contract';
import {
  InvalidHistoryCursorError,
  isValidStrictHistoryTimestamp,
} from '../history/pure-history-store.js';
import {
  isHostReservedMavisPath,
  MiniAppAgentGatewayError,
} from '../miniapp/index.js';
import { handleSwarmHttpRoute } from '../swarm/routes.js';
import { handleWorkersHttpRoute } from '../workers/routes.js';
import { handleCliAccountHttpRoute } from './cli-account-routes.js';
import { handleCliBridgesHttpRoute } from './cli-bridges-routes.js';
import { handleCliChatHttpRoute } from './cli-chat-routes.js';
import { handleCliExtensionsHttpRoute } from './cli-extensions-routes.js';
import { handleCliSecurityHttpRoute } from './cli-security-routes.js';
import {
  TinyBunnyCoreEngine,
  type TinyBunnyCoreEngineOptions,
} from './core-state.js';
import {
  type CoreIpcFile,
  generateOwnerToken,
  getIpcDescriptorPath,
  removeIpcDescriptorIfOwned,
  writeIpcDescriptorAtomic,
} from './ipc-descriptor.js';
import {
  HttpError,
  parseMiniAppAgentContextQuery,
  parseMiniAppAgentSessionQuery,
  readJsonBody,
  validateCompactionInput,
  validateConfirmTurnOverInput,
  validateDeleteQueuedMessageInput,
  validateDetailTurnOver,
  validateFolderGrantInput,
  validateHostHeader,
  validateMiniAppAgentAnswerRequest,
  validateMiniAppAgentCancelRequest,
  validateMiniAppAgentCreateRequest,
  validateMiniAppAgentOpenRequest,
  validateMiniAppAgentReplyRequest,
  validateMiniAppAgentRunRequest,
  validateMiniAppBridgeCall,
  validateMiniAppLaunchRedeemInput,
  validateMiniAppPluginsInput,
  validateOriginHeader,
  validatePermissionResponse,
  validateQuestionResponse,
  validateRegisterAttachmentsInput,
  validateReorderQueuedMessagesInput,
  validateSendConversationInput,
  validateSettingsChange,
  validateUpdateQueuedMessageInput,
  verifyBearerToken,
} from './validation.js';

const VALID_HISTORY_SCOPES = new Set<HistorySearchScope>([
  'all',
  'bunny',
  'miniapp',
]);
const VALID_HISTORY_ROLES = new Set<'user' | 'assistant'>([
  'user',
  'assistant',
]);
const VALID_HISTORY_ENTRY_KINDS = new Set<HistoryEntryKind>([
  'user',
  'reply',
  'report',
  'termination',
]);
const VALID_HISTORY_TERMINATION_REASONS = new Set<HistoryTerminationReason>([
  'failed',
  'aborted',
  'interrupted',
  'no-reply',
]);

function parseHistorySearchQueryParams(searchParams: URLSearchParams): {
  readonly q: string;
  readonly options: HistorySearchOptions;
} {
  const q = searchParams.get('q') ?? '';
  const options: {
    scope?: HistorySearchScope;
    source?: Conversation;
    appId?: string;
    sessionId?: string;
    segmentId?: string;
    projectId?: string;
    taskId?: string;
    role?: 'user' | 'assistant';
    entryKind?: HistoryEntryKind;
    terminationReason?: HistoryTerminationReason;
    since?: string;
    until?: string;
    hasArtifacts?: boolean;
    cursor?: string;
    limit?: number;
  } = {};

  const scope = searchParams.get('scope')?.trim();
  if (scope) {
    if (!VALID_HISTORY_SCOPES.has(scope as HistorySearchScope)) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `Invalid history scope: ${scope}`,
      );
    }
    options.scope = scope as HistorySearchScope;
  }

  const rawSource = searchParams.get('source')?.trim();
  if (rawSource) {
    if (rawSource === 'bunny') {
      options.source = { kind: 'bunny' };
    } else if (rawSource.startsWith('miniapp:')) {
      const sourceAppId = rawSource.slice('miniapp:'.length).trim();
      if (!sourceAppId) {
        throw new HttpError(
          400,
          'INVALID_REQUEST',
          `Invalid history source: ${rawSource}`,
        );
      }
      options.source = { kind: 'miniapp', appId: sourceAppId };
    } else {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `Invalid history source: ${rawSource}`,
      );
    }
  }

  const readOptStr = (key: string): string | undefined => {
    const raw = searchParams.get(key)?.trim();
    return raw && raw.length > 0 ? raw : undefined;
  };
  const appId = readOptStr('appId');
  if (appId) options.appId = appId;
  const sessionId = readOptStr('sessionId');
  if (sessionId) options.sessionId = sessionId;
  const segmentId = readOptStr('segmentId');
  if (segmentId) options.segmentId = segmentId;
  const projectId = readOptStr('projectId');
  if (projectId) options.projectId = projectId;
  const taskId = readOptStr('taskId');
  if (taskId) options.taskId = taskId;
  const cursor = readOptStr('cursor');
  if (cursor) options.cursor = cursor;

  const role = readOptStr('role');
  if (role) {
    if (!VALID_HISTORY_ROLES.has(role as 'user' | 'assistant')) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `Invalid history role: ${role}`,
      );
    }
    options.role = role as 'user' | 'assistant';
  }

  const entryKind = readOptStr('entryKind');
  if (entryKind) {
    if (!VALID_HISTORY_ENTRY_KINDS.has(entryKind as HistoryEntryKind)) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `Invalid history entryKind: ${entryKind}`,
      );
    }
    options.entryKind = entryKind as HistoryEntryKind;
  }

  const terminationReason = readOptStr('terminationReason');
  if (terminationReason) {
    if (
      !VALID_HISTORY_TERMINATION_REASONS.has(
        terminationReason as HistoryTerminationReason,
      )
    ) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `Invalid history terminationReason: ${terminationReason}`,
      );
    }
    options.terminationReason = terminationReason as HistoryTerminationReason;
  }

  const since = readOptStr('since');
  if (since) {
    if (!isValidStrictHistoryTimestamp(since)) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `Invalid history since timestamp: ${since}`,
      );
    }
    options.since = since;
  }

  const until = readOptStr('until');
  if (until) {
    if (!isValidStrictHistoryTimestamp(until)) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `Invalid history until timestamp: ${until}`,
      );
    }
    options.until = until;
  }

  const hasArtifactsRaw = searchParams
    .get('hasArtifacts')
    ?.trim()
    .toLowerCase();
  if (hasArtifactsRaw) {
    if (hasArtifactsRaw === 'true' || hasArtifactsRaw === '1') {
      options.hasArtifacts = true;
    } else if (hasArtifactsRaw === 'false' || hasArtifactsRaw === '0') {
      options.hasArtifacts = false;
    } else {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `Invalid hasArtifacts value: ${hasArtifactsRaw}`,
      );
    }
  }

  const limitRaw = searchParams.get('limit')?.trim();
  if (limitRaw) {
    if (!/^\d+$/u.test(limitRaw)) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `Invalid history limit: ${limitRaw}`,
      );
    }
    const parsedLimit = Number(limitRaw);
    if (
      !Number.isSafeInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > 500
    ) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `History limit must be between 1 and 500.`,
      );
    }
    options.limit = parsedLimit;
  }

  return { q, options };
}

export interface StartCoreServerOptions extends TinyBunnyCoreEngineOptions {
  readonly host?: string;
  readonly port?: number;
  readonly ownerToken?: string;
  readonly writeIpcFile?: boolean;
  readonly onShutdownRequested?: () => void;
  readonly onClosed?: () => void;
}

export interface RunningCoreServer {
  readonly server: Server;
  readonly engine: TinyBunnyCoreEngine;
  readonly descriptor: CoreIpcFile;
  readonly ipcFilePath: string | undefined;
  readonly origin: string;
  readonly port: number;
  readonly ownerToken: string;
  close(): Promise<void>;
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

function toAgentPageErrorPayload(error: unknown): MiniAppAgentPageErrorPayload {
  if (error instanceof MiniAppAgentGatewayError) {
    return error.toPagePayload();
  }
  if (error instanceof HttpError) {
    if (error.status === 400 || error.status === 413) {
      return {
        code: 'invalid_request',
        nodeCode: 'INVALID_ARGUMENTS',
        message: 'invalid_request',
        retryable: false,
      };
    }
    if (error.status === 403) {
      return {
        code: 'not_permitted',
        nodeCode: 'NOT_PERMITTED',
        message: 'not_permitted',
        retryable: false,
      };
    }
  }
  return {
    code: 'runtime_unavailable',
    nodeCode: 'AGENT_UNAVAILABLE',
    message: 'runtime_unavailable',
    retryable: true,
  };
}

function writeAgentSseFrame(
  res: ServerResponse,
  frame: MiniAppAgentStreamFrame,
): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  } catch {
    // Ignore client socket write errors during disconnect.
  }
}

function wantsEventStream(req: IncomingMessage): boolean {
  const accept = req.headers.accept;
  if (typeof accept !== 'string') return false;
  return accept.toLowerCase().includes('text/event-stream');
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      // ignore
    }
    return;
  }
  if (error instanceof MiniAppAgentGatewayError) {
    sendJson(res, error.httpStatus, {
      error: error.toPagePayload(),
    });
    return;
  }
  if (error instanceof HttpError) {
    sendJson(res, error.status, {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    });
    return;
  }
  const message =
    error instanceof Error ? error.message : 'Internal server error';
  sendJson(res, 500, {
    error: {
      code: 'INTERNAL_ERROR',
      message,
    },
  });
}

function decodeSegment(raw: string): string {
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

export interface CreateCoreHttpServerOptions {
  readonly engine: TinyBunnyCoreEngine;
  readonly ownerToken: string;
  readonly getListeningPort: () => number;
  readonly startedAt: string;
  readonly verifyBuild?: boolean;
  readonly offlineTestExecutorEnabled?: boolean;
  readonly requestShutdown?: () => void;
}

export function createCoreHttpServer(
  options: CreateCoreHttpServerOptions,
): Server {
  const defaultVerifyBuild =
    typeof __TINY_BUNNY_CORE_VERIFY_BUILD__ === 'undefined' ||
    __TINY_BUNNY_CORE_VERIFY_BUILD__;
  const {
    engine,
    ownerToken,
    getListeningPort,
    startedAt,
    verifyBuild = defaultVerifyBuild,
    offlineTestExecutorEnabled = false,
    requestShutdown,
  } = options;
  engine.setActiveOwnerToken(ownerToken);

  return http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req, res).catch((error) => {
      sendError(res, error);
    });
  });

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const listeningPort = getListeningPort();
    validateHostHeader(req.headers.host, listeningPort);
    validateOriginHeader(req.headers.origin, listeningPort);

    const rawUrl = req.url ?? '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, `http://127.0.0.1:${listeningPort}`);
    } catch {
      throw new HttpError(400, 'INVALID_URL', 'Malformed request URL.');
    }

    if (
      parsedUrl.searchParams.has('token') ||
      parsedUrl.searchParams.has('ownerToken') ||
      parsedUrl.searchParams.has('access_token')
    ) {
      throw new HttpError(
        401,
        'UNAUTHORIZED',
        'Credentials must be sent via Authorization: Bearer header, not URL query parameters.',
      );
    }

    // All /v1/* (and all server routes) require valid Bearer ownerToken.
    verifyBearerToken(req.headers.authorization, ownerToken);

    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = parsedUrl.pathname;

    // Host-reserved /__mavis prefix always returns 404 on Core HTTP API.
    if (isHostReservedMavisPath(pathname)) {
      throw new HttpError(
        404,
        'NOT_FOUND',
        `Host-reserved route not found: ${method} ${pathname}`,
      );
    }

    // P1-A CLI Account, OAuth, 4-protocol Providers, Models & Advisor routes
    if (
      await handleCliAccountHttpRoute(
        req,
        res,
        method,
        pathname,
        parsedUrl,
        engine.cliAccount,
      )
    ) {
      return;
    }

    // P1-B CLI Security: permission mode, allowAlways options/reply, persistent rules & honest sandbox
    if (
      await handleCliSecurityHttpRoute({
        req,
        res,
        method,
        pathname,
        url: parsedUrl,
        cliSecurity: engine.cliSecurity,
        decodeSegment,
        sendJson,
        sendNoContent,
      })
    ) {
      return;
    }

    // P1-C CLI Chat: Plan/Goal/Review, /usage, visible sessions/fork/rewind/edit, /btw, flags & slash commands
    if (
      await handleCliChatHttpRoute({
        req,
        res,
        method,
        pathname,
        url: parsedUrl,
        cliChat: engine.cliChat,
        decodeSegment,
        sendJson,
        sendNoContent,
      })
    ) {
      return;
    }

    // P1-D CLI Extensions: MCP CRUD/session/OAuth/probe, Plugins & MiniApp lifecycle, Skills & SkillHub
    if (
      await handleCliExtensionsHttpRoute(
        req,
        res,
        method,
        pathname,
        parsedUrl,
        engine.cliExtensions,
        sendJson,
        sendNoContent,
      )
    ) {
      return;
    }

    // P2-E Desktop runtime narrow bridges: Cron V2, Hooks, Session/Turn Diff, Memory & Sandbox Violations
    if (
      await handleCliBridgesHttpRoute({
        req,
        res,
        method,
        pathname,
        url: parsedUrl,
        cliBridges: engine.cliBridges,
        decodeSegment,
        sendJson,
        sendNoContent,
      })
    ) {
      return;
    }

    // M-S1a Unified Worker profiles, 8-dim occupancy/concurrency, public adapter probes & retained worktrees
    if (
      await handleWorkersHttpRoute({
        req,
        res,
        method,
        pathname,
        workers: engine.workers,
        swarm: engine.swarm,
        decodeSegment,
        sendJson,
      })
    ) {
      return;
    }

    // M-S1b Lightweight Swarm v2 Engine routes (/v1/swarms/*)
    if (
      await handleSwarmHttpRoute({
        req,
        res,
        method,
        pathname,
        url: parsedUrl,
        swarm: engine.swarm,
        decodeSegment,
        sendJson,
      })
    ) {
      return;
    }

    // Static /v1/* routes
    if (method === 'GET' && pathname === '/v1/health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        mode: engine.isLiveRuntimeActive ? 'live' : 'offline',
        verifyBuild,
        offlineTestExecutorEnabled,
        cursor: engine.events.currentCursor(),
        startedAt,
      });
      return;
    }

    if (method === 'POST' && pathname === '/v1/shutdown') {
      sendJson(res, 202, { ok: true });
      if (requestShutdown) {
        setImmediate(requestShutdown);
      }
      return;
    }

    if (method === 'GET' && pathname === '/v1/events') {
      const lastEventIdHeader =
        typeof req.headers['last-event-id'] === 'string'
          ? req.headers['last-event-id'].trim() || undefined
          : undefined;
      const afterCursor =
        parsedUrl.searchParams.get('afterCursor')?.trim() ||
        parsedUrl.searchParams.get('after')?.trim() ||
        lastEventIdHeader;
      engine.events.attachSseClient(res, afterCursor, [
        {
          type: 'worker.occupancy.changed',
          occupancy: engine.workers.getOccupancySnapshot(),
        },
      ]);
      return;
    }

    if (method === 'GET' && pathname === '/v1/snapshot') {
      sendJson(res, 200, engine.getSnapshot());
      return;
    }

    if (method === 'POST' && pathname === '/v1/turn-over') {
      await engine.turnOverBunny('manual');
      sendNoContent(res);
      return;
    }

    if (method === 'POST' && pathname === '/v1/stop') {
      await engine.stopAll();
      sendNoContent(res);
      return;
    }

    if (method === 'POST' && pathname === '/v1/attachments/register') {
      const body = validateRegisterAttachmentsInput(await readJsonBody(req));
      const refs = engine.registerAttachments(body);
      sendJson(res, 200, refs);
      return;
    }

    if (method === 'GET' && pathname === '/v1/tasks') {
      if (engine.isBoardProjectionIncomplete()) {
        res.setHeader('X-Tiny-Bunny-Tasks-Incomplete', 'true');
      }
      sendJson(res, 200, engine.listTasks());
      return;
    }

    if (method === 'GET' && pathname === '/v1/library') {
      sendJson(res, 200, engine.listLibrary());
      return;
    }

    if (method === 'GET' && pathname === '/v1/artifacts') {
      const spaceId =
        parsedUrl.searchParams.get('spaceId')?.trim() || undefined;
      const sessionId =
        parsedUrl.searchParams.get('sessionId')?.trim() || undefined;
      const rawRole = parsedUrl.searchParams.get('role')?.trim();
      const role =
        rawRole === 'deliverable' || rawRole === 'evidence'
          ? rawRole
          : rawRole
            ? (() => {
                throw new HttpError(
                  400,
                  'VALIDATION_ERROR',
                  'role must be "deliverable" or "evidence".',
                );
              })()
            : undefined;
      sendJson(
        res,
        200,
        engine.listArtifacts({
          ...(spaceId ? { spaceId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(role ? { role } : {}),
        }),
      );
      return;
    }

    if (method === 'GET' && pathname === '/v1/history/search') {
      const { q, options } = parseHistorySearchQueryParams(
        parsedUrl.searchParams,
      );
      try {
        sendJson(res, 200, engine.searchHistory(q, options));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err instanceof InvalidHistoryCursorError) {
          throw new HttpError(400, 'INVALID_REQUEST', err.message);
        }
        throw err;
      }
      return;
    }

    if (method === 'GET' && pathname === '/v1/history/query') {
      const { q, options } = parseHistorySearchQueryParams(
        parsedUrl.searchParams,
      );
      try {
        sendJson(res, 200, engine.queryHistory(q, options));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err instanceof InvalidHistoryCursorError) {
          throw new HttpError(400, 'INVALID_REQUEST', err.message);
        }
        throw err;
      }
      return;
    }

    const histCtxMatch = /^\/v1\/history\/entries\/([^/]+)\/context$/u.exec(
      pathname,
    );
    if (histCtxMatch && method === 'GET') {
      const entryId = decodeSegment(histCtxMatch[1]);
      const radiusRaw = parsedUrl.searchParams.get('radius')?.trim();
      let radius: number | undefined;
      if (radiusRaw) {
        if (!/^\d+$/u.test(radiusRaw)) {
          throw new HttpError(
            400,
            'INVALID_REQUEST',
            `Invalid history context radius: ${radiusRaw}`,
          );
        }
        const parsedRadius = Number(radiusRaw);
        if (
          !Number.isSafeInteger(parsedRadius) ||
          parsedRadius < 0 ||
          parsedRadius > 20
        ) {
          throw new HttpError(
            400,
            'INVALID_REQUEST',
            'History context radius must be between 0 and 20.',
          );
        }
        radius = parsedRadius;
      }
      const located = engine.locateHistoryEntry(entryId, radius);
      if (!located) {
        throw new HttpError(
          404,
          'NOT_FOUND',
          `History entry not found: ${entryId}`,
        );
      }
      sendJson(res, 200, located);
      return;
    }

    const histDeleteMatch = /^\/v1\/history\/entries\/([^/]+)$/u.exec(pathname);
    if (histDeleteMatch && method === 'DELETE') {
      const entryId = decodeSegment(histDeleteMatch[1]);
      const deleted = await engine.deleteHistoryEntry(entryId);
      sendJson(res, 200, { deleted });
      return;
    }

    if (method === 'GET' && pathname === '/v1/miniapps') {
      sendJson(res, 200, await engine.listMiniApps());
      return;
    }

    if (method === 'GET' && pathname === '/v1/miniapps/signals') {
      engine.miniAppPresenter.attachSignalClient(res);
      return;
    }

    if (method === 'GET' && pathname === '/v1/settings') {
      sendJson(res, 200, engine.getSettings());
      return;
    }

    if (method === 'PUT' && pathname === '/v1/settings') {
      const body = validateSettingsChange(await readJsonBody(req));
      const updated = await engine.updateSettings(body);
      sendJson(res, 200, updated);
      return;
    }

    if (method === 'POST' && pathname === '/v1/folders/grants') {
      const body = validateFolderGrantInput(await readJsonBody(req));
      const updated = await engine.grantFolderAsync(body);
      sendJson(res, 200, updated);
      return;
    }

    // Parameterized /v1/* routes
    let match: RegExpExecArray | null;

    match = /^\/v1\/conversations\/([^/]+)\/messages$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const body = validateSendConversationInput(await readJsonBody(req));
      const result = await engine.sendConversationMessage(id, body);
      sendJson(res, 200, result);
      return;
    }

    match = /^\/v1\/conversations\/([^/]+)\/queue$/u.exec(pathname);
    if (match && method === 'GET') {
      const id = decodeSegment(match[1]);
      sendJson(res, 200, await engine.listConversationQueue(id));
      return;
    }

    match = /^\/v1\/conversations\/([^/]+)\/queue\/events$/u.exec(pathname);
    if (match && method === 'GET') {
      const id = decodeSegment(match[1]);
      const lastEventIdHeader =
        typeof req.headers['last-event-id'] === 'string'
          ? req.headers['last-event-id'].trim() || undefined
          : undefined;
      const afterCursor =
        parsedUrl.searchParams.get('afterCursor')?.trim() ||
        parsedUrl.searchParams.get('after')?.trim() ||
        lastEventIdHeader;
      engine.attachQueueSseClient(id, res, afterCursor);
      return;
    }

    match = /^\/v1\/conversations\/([^/]+)\/queue\/order$/u.exec(pathname);
    if (match && method === 'PUT') {
      const id = decodeSegment(match[1]);
      const body = validateReorderQueuedMessagesInput(await readJsonBody(req));
      sendJson(res, 200, await engine.reorderQueuedMessages(id, body));
      return;
    }

    match = /^\/v1\/conversations\/([^/]+)\/queue\/([^/]+)$/u.exec(pathname);
    if (match && method === 'PATCH') {
      const id = decodeSegment(match[1]);
      const messageId = decodeSegment(match[2]);
      const body = validateUpdateQueuedMessageInput(await readJsonBody(req));
      sendJson(res, 200, await engine.updateQueuedMessage(id, messageId, body));
      return;
    }

    match = /^\/v1\/conversations\/([^/]+)\/queue\/([^/]+)$/u.exec(pathname);
    if (match && method === 'DELETE') {
      const id = decodeSegment(match[1]);
      const messageId = decodeSegment(match[2]);
      const rawBody = await readJsonBody(req, { optional: true });
      const fallbackExpectedRevision = parsedUrl.searchParams
        .get('expectedRevision')
        ?.trim();
      const body = validateDeleteQueuedMessageInput(
        rawBody !== undefined
          ? rawBody
          : fallbackExpectedRevision
            ? { expectedRevision: fallbackExpectedRevision }
            : undefined,
      );
      sendJson(res, 200, await engine.deleteQueuedMessage(id, messageId, body));
      return;
    }

    match = /^\/v1\/conversations\/([^/]+)\/stop$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      await engine.stopCurrent(id);
      sendNoContent(res);
      return;
    }

    match = /^\/v1\/conversations\/([^/]+)\/compact$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const body = validateCompactionInput(
        await readJsonBody(req, { optional: true }),
      );
      sendJson(res, 200, await engine.compactConversation(id, body));
      return;
    }

    match = /^\/v1\/conversations\/([^/]+)\/turn-over\/prepare$/u.exec(
      pathname,
    );
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      sendJson(res, 200, engine.prepareTurnOver(id));
      return;
    }

    match = /^\/v1\/conversations\/([^/]+)\/turn-over$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const body = validateConfirmTurnOverInput(await readJsonBody(req));
      sendJson(res, 200, await engine.confirmTurnOver(id, body));
      return;
    }

    match = /^\/v1\/tasks\/([^/]+)\/stop$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      await engine.stopTask(id);
      sendNoContent(res);
      return;
    }

    match = /^\/v1\/permissions\/([^/]+)$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const body = validatePermissionResponse(await readJsonBody(req));
      await engine.replyPermission(id, body);
      sendNoContent(res);
      return;
    }

    match = /^\/v1\/questions\/([^/]+)$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const body = validateQuestionResponse(await readJsonBody(req));
      await engine.answerQuestions(id, body);
      sendNoContent(res);
      return;
    }

    match = /^\/v1\/notices\/([^/]+)\/read$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      engine.markNoticeRead(id);
      sendNoContent(res);
      return;
    }

    match = /^\/v1\/artifacts\/([^/]+)\/open$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const rawBody = await readJsonBody(req, { optional: true });
      let mode: 'miniapp' | 'system' | 'link' | undefined;
      let resolveSystemPath = false;
      if (rawBody !== undefined) {
        if (
          typeof rawBody !== 'object' ||
          rawBody === null ||
          Array.isArray(rawBody)
        ) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Artifact open body must be an object.',
          );
        }
        const rec = rawBody as Record<string, unknown>;
        if (rec.mode !== undefined) {
          if (
            rec.mode !== 'miniapp' &&
            rec.mode !== 'system' &&
            rec.mode !== 'link'
          ) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'mode must be "miniapp", "system", or "link".',
            );
          }
          mode = rec.mode;
        }
        if (rec.resolveSystemPath !== undefined) {
          if (typeof rec.resolveSystemPath !== 'boolean') {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'resolveSystemPath must be a boolean.',
            );
          }
          resolveSystemPath = rec.resolveSystemPath;
        }
      }
      sendJson(res, 200, engine.openArtifact(id, mode, { resolveSystemPath }));
      return;
    }

    match = /^\/v1\/sessions\/([^/]+)\/messages$/u.exec(pathname);
    if (match && method === 'GET') {
      const id = decodeSegment(match[1]);
      const rawLimit = parsedUrl.searchParams.get('limit');
      let limit: number | undefined;
      if (rawLimit !== null) {
        const trimmedLimit = rawLimit.trim();
        if (!/^\d+$/u.test(trimmedLimit)) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'limit query parameter must be an integer between 1 and 200.',
          );
        }
        const parsedLimit = Number.parseInt(trimmedLimit, 10);
        if (
          !Number.isSafeInteger(parsedLimit) ||
          parsedLimit < 1 ||
          parsedLimit > 200
        ) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'limit query parameter must be an integer between 1 and 200.',
          );
        }
        limit = parsedLimit;
      }
      const messages = await engine.readSessionMessages(
        id,
        limit !== undefined ? { limit } : undefined,
      );
      sendJson(res, 200, messages);
      return;
    }

    match = /^\/v1\/miniapps\/([^/]+)\/detail$/u.exec(pathname);
    if (match && method === 'GET') {
      const id = decodeSegment(match[1]);
      sendJson(res, 200, engine.getMiniAppDetail(id));
      return;
    }

    match = /^\/v1\/miniapps\/([^/]+)\/turn-over$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const body = validateDetailTurnOver(
        await readJsonBody(req, { optional: true }),
      );
      await engine.turnOverMiniApp(id, body, 'manual');
      sendNoContent(res);
      return;
    }

    match = /^\/v1\/miniapps\/([^/]+)\/open$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const rawBody = await readJsonBody(req, { optional: true });
      let artifactId: string | undefined;
      if (rawBody !== undefined) {
        if (
          typeof rawBody !== 'object' ||
          rawBody === null ||
          Array.isArray(rawBody)
        ) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'MiniApp open body must be an object.',
          );
        }
        const rec = rawBody as Record<string, unknown>;
        if (rec.artifactId !== undefined) {
          if (typeof rec.artifactId !== 'string' || !rec.artifactId.trim()) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'artifactId must be a non-empty string.',
            );
          }
          artifactId = rec.artifactId.trim();
        }
      }
      sendJson(
        res,
        200,
        await engine.openMiniApp(id, artifactId ? { artifactId } : {}),
      );
      return;
    }

    match = /^\/v1\/miniapps\/([^/]+)\/launch$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const body = validateMiniAppLaunchRedeemInput(await readJsonBody(req));
      sendJson(res, 200, engine.redeemMiniAppLaunch(id, body.viewToken));
      return;
    }

    match = /^\/v1\/miniapps\/([^/]+)\/stop$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      await engine.stopMiniApp(id);
      sendNoContent(res);
      return;
    }

    match = /^\/v1\/miniapps\/([^/]+)\/plugins$/u.exec(pathname);
    if (match && method === 'PUT') {
      const id = decodeSegment(match[1]);
      const body = validateMiniAppPluginsInput(await readJsonBody(req));
      await engine.updateMiniAppPlugins(id, body.pluginIds);
      sendNoContent(res);
      return;
    }

    match = /^\/v1\/miniapps\/([^/]+)\/bridge$/u.exec(pathname);
    if (match && method === 'POST') {
      const id = decodeSegment(match[1]);
      const body = validateMiniAppBridgeCall(await readJsonBody(req));
      const result = engine.handleMiniAppBridgeCall(id, body);
      sendJson(res, 200, result);
      return;
    }

    // M4 Core Agent Gateway routes: `/v1/miniapps/:id/agent/*`
    match =
      /^\/v1\/miniapps\/([^/]+)\/agent\/(run|answer|reply|cancel|open|create|models|agents|session|sessions)$/u.exec(
        pathname,
      );
    if (match) {
      const id = decodeSegment(match[1]);
      const action = match[2];

      if (method === 'GET' && action === 'models') {
        const query = parseMiniAppAgentContextQuery(parsedUrl.searchParams);
        sendJson(res, 200, engine.handleMiniAppAgentModels(id, query));
        return;
      }

      if (method === 'GET' && action === 'agents') {
        const query = parseMiniAppAgentContextQuery(parsedUrl.searchParams);
        sendJson(res, 200, engine.handleMiniAppAgentAgents(id, query));
        return;
      }

      if (method === 'GET' && action === 'session') {
        const query = parseMiniAppAgentSessionQuery(parsedUrl.searchParams);
        sendJson(res, 200, engine.handleMiniAppAgentSession(id, query));
        return;
      }

      if (method === 'GET' && action === 'sessions') {
        const query = parseMiniAppAgentContextQuery(parsedUrl.searchParams);
        sendJson(res, 200, engine.handleMiniAppAgentSessions(id, query));
        return;
      }

      if (method === 'POST' && action === 'create') {
        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(req, { optional: true });
        } catch (err) {
          throw new MiniAppAgentGatewayError(
            'INVALID_ARGUMENTS',
            err instanceof Error ? err.message : 'Invalid JSON body',
          );
        }
        const body = validateMiniAppAgentCreateRequest(rawBody);
        sendJson(res, 200, engine.handleMiniAppAgentCreate(id, body));
        return;
      }

      if (method === 'POST' && action === 'open') {
        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(req);
        } catch (err) {
          throw new MiniAppAgentGatewayError(
            'INVALID_ARGUMENTS',
            err instanceof Error ? err.message : 'Invalid JSON body',
          );
        }
        const body = validateMiniAppAgentOpenRequest(rawBody);
        engine.handleMiniAppAgentOpen(id, body);
        sendNoContent(res);
        return;
      }

      if (method === 'POST' && action === 'reply') {
        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(req);
        } catch (err) {
          throw new MiniAppAgentGatewayError(
            'INVALID_ARGUMENTS',
            err instanceof Error ? err.message : 'Invalid JSON body',
          );
        }
        const body = validateMiniAppAgentReplyRequest(rawBody);
        engine.handleMiniAppAgentReply(id, body);
        sendNoContent(res);
        return;
      }

      if (method === 'POST' && action === 'cancel') {
        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(req, { optional: true });
        } catch (err) {
          throw new MiniAppAgentGatewayError(
            'INVALID_ARGUMENTS',
            err instanceof Error ? err.message : 'Invalid JSON body',
          );
        }
        const body = validateMiniAppAgentCancelRequest(rawBody);
        engine.handleMiniAppAgentCancel(id, body);
        sendNoContent(res);
        return;
      }

      if (method === 'POST' && (action === 'run' || action === 'answer')) {
        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(req);
        } catch (err) {
          throw new MiniAppAgentGatewayError(
            'INVALID_ARGUMENTS',
            err instanceof Error ? err.message : 'Invalid JSON body',
          );
        }

        const isSse = wantsEventStream(req);
        const abortController = new AbortController();
        const onResponseClose = () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        };
        res.once('close', onResponseClose);

        const execute = async (
          onEvent?: (event: MiniAppAgentRunEvent) => void,
        ): Promise<MiniAppAgentRunResult> => {
          if (action === 'run') {
            const body = validateMiniAppAgentRunRequest(rawBody);
            return engine.handleMiniAppAgentRun(id, body, {
              signal: abortController.signal,
              ...(onEvent ? { onEvent } : {}),
            });
          }
          const body = validateMiniAppAgentAnswerRequest(rawBody);
          return engine.handleMiniAppAgentAnswer(id, body, {
            signal: abortController.signal,
            ...(onEvent ? { onEvent } : {}),
          });
        };

        if (isSse) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Content-Type-Options': 'nosniff',
          });
          res.flushHeaders?.();
          try {
            const result = await execute((event) => {
              writeAgentSseFrame(res, { type: 'event', event });
            });
            writeAgentSseFrame(res, { type: 'result', result });
          } catch (error) {
            writeAgentSseFrame(res, {
              type: 'error',
              error: toAgentPageErrorPayload(error),
            });
          } finally {
            res.off('close', onResponseClose);
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
          }
          return;
        }

        try {
          const result = await execute();
          sendJson(res, 200, result);
        } finally {
          res.off('close', onResponseClose);
        }
        return;
      }
    }

    throw new HttpError(
      404,
      'NOT_FOUND',
      `Route not found: ${method} ${pathname}`,
    );
  }
}

export async function startCoreServer(
  options: StartCoreServerOptions,
): Promise<RunningCoreServer> {
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(
      `Tiny Bunny Core refuses to bind to non-loopback host: ${host}`,
    );
  }
  const requestedPort = options.port ?? 0;
  const ownerToken = options.ownerToken ?? generateOwnerToken();
  const startedAt = new Date().toISOString();

  const engine = new TinyBunnyCoreEngine({
    dataDir: options.dataDir,
    runtimeMode: options.runtimeMode,
    enableLiveMcp: options.enableLiveMcp,
    defaultWorkspaceDir: options.defaultWorkspaceDir,
    maxRetainedEvents: options.maxRetainedEvents,
    runtimeReplyBridge: options.runtimeReplyBridge,
    runtimeLifecycleBridge: options.runtimeLifecycleBridge,
    offlineTurnDelayMs: options.offlineTurnDelayMs,
    turnOverConfirmationTtlMs: options.turnOverConfirmationTtlMs,
    allowOfflineMiniAppAgentExecutor: options.allowOfflineMiniAppAgentExecutor,
    allowOfflineConversationExecutor: options.allowOfflineConversationExecutor,
    ...(options.miniMaxOAuthClientFactory
      ? { miniMaxOAuthClientFactory: options.miniMaxOAuthClientFactory }
      : {}),
    ...(options.miniMaxOAuthEndpointEnvironment
      ? {
          miniMaxOAuthEndpointEnvironment:
            options.miniMaxOAuthEndpointEnvironment,
        }
      : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.sandboxAdapter
      ? { sandboxAdapter: options.sandboxAdapter }
      : {}),
    ...(options.hostToolContributor
      ? { hostToolContributor: options.hostToolContributor }
      : {}),
  });
  await engine.init();

  let listeningPort = requestedPort;
  let closed = false;
  let closingPromise: Promise<void> | undefined;
  const sockets = new Set<Socket>();

  let closeFn: () => Promise<void> = async () => undefined;

  const verifyBuild =
    typeof __TINY_BUNNY_CORE_VERIFY_BUILD__ === 'undefined' ||
    __TINY_BUNNY_CORE_VERIFY_BUILD__;
  const offlineTestExecutorEnabled =
    (typeof __TINY_BUNNY_CORE_VERIFY_BUILD__ === 'undefined' ||
      __TINY_BUNNY_CORE_VERIFY_BUILD__) &&
    (options.runtimeMode === 'offline' ||
      options.allowOfflineMiniAppAgentExecutor === true ||
      options.allowOfflineConversationExecutor === true ||
      process.env.TINY_BUNNY_OFFLINE_TEST_EXECUTOR === '1' ||
      process.env.TINY_BUNNY_FORCE_OFFLINE_AGENT_EXECUTOR === '1');

  const server = createCoreHttpServer({
    engine,
    ownerToken,
    getListeningPort: () => listeningPort,
    startedAt,
    verifyBuild,
    offlineTestExecutorEnabled,
    requestShutdown: () => {
      options.onShutdownRequested?.();
      void closeFn();
    },
  });

  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address.port !== 'number') {
      throw new Error('Core HTTP server failed to obtain a listening port.');
    }
    listeningPort = address.port;
    const origin = `http://127.0.0.1:${listeningPort}`;
    const descriptor: CoreIpcFile = {
      schemaVersion: 1,
      pid: process.pid,
      origin,
      port: listeningPort,
      ownerToken,
      startedAt,
    };

    const writeIpcFile = options.writeIpcFile !== false;
    const ipcFilePath = writeIpcFile
      ? writeIpcDescriptorAtomic(engine.dataDir, descriptor)
      : undefined;

    closeFn = async () => {
      if (closed) return;
      if (!closingPromise) {
        closingPromise = (async () => {
          closed = true;
          try {
            engine.events.closeAll();
            for (const socket of sockets) {
              socket.destroy();
            }
            sockets.clear();
            await new Promise<void>((resolve) => {
              server.close(() => resolve());
            });
            await engine.close();
            if (writeIpcFile) {
              removeIpcDescriptorIfOwned(
                engine.dataDir,
                process.pid,
                ownerToken,
              );
            }
          } finally {
            options.onClosed?.();
          }
        })();
      }
      await closingPromise;
    };

    return {
      server,
      engine,
      descriptor,
      ipcFilePath: ipcFilePath ?? getIpcDescriptorPath(engine.dataDir),
      origin,
      port: listeningPort,
      ownerToken,
      close: closeFn,
    };
  } catch (error) {
    await engine.close().catch(() => undefined);
    throw error;
  }
}
