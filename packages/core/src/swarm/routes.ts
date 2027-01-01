import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  PermissionReply,
  SwarmAddMemberInput,
  SwarmPostMessageInput,
  SwarmStartInput,
  SwarmSwitchModelInput,
} from '@tiny-bunny/shared-contract';
import { HttpError, readJsonBody } from '../server/validation.js';
import { assertNoIdentitySpoofFields } from './board.js';
import { isPlainRecord, type SwarmService } from './service.js';

export interface SwarmHttpRouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly pathname: string;
  readonly url: URL;
  readonly swarm: SwarmService;
  readonly decodeSegment: (raw: string) => string;
  readonly sendJson: (
    res: ServerResponse,
    status: number,
    body: unknown,
  ) => void;
}

function parseOptionalIntParam(
  raw: string | null,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/u.test(trimmed)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Query parameter "${name}" must be an integer between ${min} and ${max}.`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Query parameter "${name}" must be an integer between ${min} and ${max}.`,
    );
  }
  return parsed;
}

function parseOptionalBooleanParam(raw: string | null): boolean {
  if (!raw) return false;
  const lower = raw.trim().toLowerCase();
  return lower === 'true' || lower === '1';
}

function requirePlainObject(
  raw: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label} request body must be a JSON object.`,
    );
  }
  return raw;
}

/**
 * Handles `/v1/swarms/*` HTTP routes:
 * - `GET    /v1/swarms`
 * - `POST   /v1/swarms`
 * - `GET    /v1/swarms/:id`
 * - `GET    /v1/swarms/:id/messages`
 * - `POST   /v1/swarms/:id/messages`
 * - `POST   /v1/swarms/:id/stop`
 * - `DELETE /v1/swarms/:id`
 * - `GET    /v1/swarms/:id/decisions`
 * - `POST   /v1/swarms/:id/decisions/:decisionId`
 * - `POST   /v1/swarms/:id/members`
 * - `POST   /v1/swarms/:id/members/:memberId/stop`
 * - `POST   /v1/swarms/:id/members/:memberId/kill`
 * - `POST   /v1/swarms/:id/members/:memberId/model`
 */
export async function handleSwarmHttpRoute(
  ctx: SwarmHttpRouteContext,
): Promise<boolean> {
  const { req, res, method, pathname, url, swarm, decodeSegment, sendJson } =
    ctx;

  if (!pathname.startsWith('/v1/swarms')) {
    return false;
  }

  if (pathname === '/v1/swarms') {
    if (method === 'GET') {
      sendJson(res, 200, swarm.listSwarms());
      return true;
    }
    if (method === 'POST') {
      const body = requirePlainObject(
        await readJsonBody(req),
        'POST /v1/swarms',
      );
      const snapshot = await swarm.startSwarm(
        body as unknown as SwarmStartInput,
      );
      sendJson(res, 200, snapshot);
      return true;
    }
  }

  let match = /^\/v1\/swarms\/([^/]+)$/u.exec(pathname);
  if (match?.[1]) {
    const swarmId = decodeSegment(match[1]);
    if (method === 'GET') {
      sendJson(res, 200, swarm.getSwarmSnapshot(swarmId));
      return true;
    }
    if (method === 'DELETE') {
      const force = parseOptionalBooleanParam(url.searchParams.get('force'));
      const result = await swarm.deleteSwarm(swarmId, { force });
      sendJson(res, 200, result);
      return true;
    }
  }

  match = /^\/v1\/swarms\/([^/]+)\/messages$/u.exec(pathname);
  if (match?.[1]) {
    const swarmId = decodeSegment(match[1]);
    if (method === 'GET') {
      const since = parseOptionalIntParam(
        url.searchParams.get('since'),
        'since',
        0,
        Number.MAX_SAFE_INTEGER,
      );
      const limit = parseOptionalIntParam(
        url.searchParams.get('limit'),
        'limit',
        1,
        200,
      );
      sendJson(
        res,
        200,
        swarm.listMessages(swarmId, {
          ...(since !== undefined ? { since } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
      return true;
    }
    if (method === 'POST') {
      const body = requirePlainObject(
        await readJsonBody(req),
        'POST /v1/swarms/:id/messages',
      );
      assertNoIdentitySpoofFields(body);
      const msg = swarm.postUserMessage(
        swarmId,
        body as unknown as SwarmPostMessageInput,
      );
      sendJson(res, 200, msg);
      return true;
    }
  }

  match = /^\/v1\/swarms\/([^/]+)\/stop$/u.exec(pathname);
  if (match?.[1] && method === 'POST') {
    const swarmId = decodeSegment(match[1]);
    const snapshot = await swarm.stopSwarm(swarmId);
    sendJson(res, 200, snapshot);
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/finish$/u.exec(pathname);
  if (match?.[1] && method === 'POST') {
    const swarmId = decodeSegment(match[1]);
    const rawBody = await readJsonBody(req, { optional: true });
    let summary: string | undefined;
    if (rawBody !== undefined && rawBody !== null) {
      const body = requirePlainObject(rawBody, 'POST /v1/swarms/:id/finish');
      if (body.summary !== undefined) {
        if (typeof body.summary !== 'string') {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Field "summary" must be a string.',
          );
        }
        summary = body.summary;
      }
    }
    const snapshot = await swarm.finishSwarm(swarmId, summary);
    sendJson(res, 200, snapshot);
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/decisions$/u.exec(pathname);
  if (match?.[1] && method === 'GET') {
    const swarmId = decodeSegment(match[1]);
    const pendingOnly = parseOptionalBooleanParam(
      url.searchParams.get('pendingOnly'),
    );
    sendJson(res, 200, swarm.listDecisions(swarmId, { pendingOnly }));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/decisions\/([^/]+)$/u.exec(pathname);
  if (match?.[1] && match[2] && method === 'POST') {
    const swarmId = decodeSegment(match[1]);
    const decisionId = decodeSegment(match[2]);
    const body = requirePlainObject(
      await readJsonBody(req),
      'POST /v1/swarms/:id/decisions/:decisionId',
    );
    const reply = body.reply as PermissionReply;
    const resolved = swarm.resolveDecision(swarmId, decisionId, reply);
    sendJson(res, 200, resolved);
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members$/u.exec(pathname);
  if (match?.[1] && method === 'POST') {
    const swarmId = decodeSegment(match[1]);
    const body = requirePlainObject(
      await readJsonBody(req),
      'POST /v1/swarms/:id/members',
    );
    const result = await swarm.addMembers(
      swarmId,
      body as unknown as SwarmAddMemberInput,
    );
    sendJson(res, 200, result);
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members\/([^/]+)\/stop$/u.exec(pathname);
  if (match?.[1] && match[2] && method === 'POST') {
    const swarmId = decodeSegment(match[1]);
    const memberId = decodeSegment(match[2]);
    const member = await swarm.stopMember(swarmId, memberId);
    sendJson(res, 200, member);
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members\/([^/]+)\/kill$/u.exec(pathname);
  if (match?.[1] && match[2] && method === 'POST') {
    const swarmId = decodeSegment(match[1]);
    const memberId = decodeSegment(match[2]);
    const snapshot = await swarm.killMember(swarmId, memberId);
    sendJson(res, 200, snapshot);
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members\/([^/]+)\/model$/u.exec(pathname);
  if (match?.[1] && match[2] && method === 'POST') {
    const swarmId = decodeSegment(match[1]);
    const memberId = decodeSegment(match[2]);
    const body = requirePlainObject(
      await readJsonBody(req),
      'POST /v1/swarms/:id/members/:memberId/model',
    );
    const member = await swarm.switchMemberModel(
      swarmId,
      memberId,
      body as unknown as SwarmSwitchModelInput,
    );
    sendJson(res, 200, member);
    return true;
  }

  return false;
}
