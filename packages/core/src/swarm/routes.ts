import type { IncomingMessage, ServerResponse } from 'node:http';

import type {
  SwarmAddMemberInput,
  SwarmFinishInput,
  SwarmMemberChatInput,
  SwarmMemberModelInput,
  SwarmPostMessageInput,
  SwarmStartInput,
  SwarmWorkspaceCleanupInput,
} from '@tiny-bunny/shared-contract';

import { HttpError, readJsonBody } from '../server/validation.js';
import type { SwarmService } from './service.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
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
      throw new HttpError(400, 'VALIDATION_ERROR', `Unexpected field "${key}" in ${label}.`);
    }
  }
}

function requireNonEmptyString(value: unknown, field: string, maxLength = 16_000): string {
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

function optionalString(value: unknown, field: string, maxLength = 4096): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be a string.`);
  }
  if (value.length > maxLength) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} exceeds maximum length (${maxLength}).`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be a boolean.`);
  }
  return value;
}

function optionalStringArray(
  value: unknown,
  field: string,
  maxItems = 64,
  maxItemLen = 2048,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} must be an array of strings.`);
  }
  if (value.length > maxItems) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${field} exceeds maximum items (${maxItems}).`);
  }
  return value.map((item, idx) => requireNonEmptyString(item, `${field}[${idx}]`, maxItemLen));
}

export function validateSwarmStartInput(raw: unknown): SwarmStartInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Swarm start body must be an object.');
  }
  assertOnlyKeys(
    raw,
    [
      'goal',
      'title',
      'sourceConversationId',
      'sourceSessionId',
      'coordinatorMode',
      'workspacePath',
      'model',
    ],
    'swarm start',
  );
  const goal = requireNonEmptyString(raw.goal, 'goal', 32_000);
  const title = optionalString(raw.title, 'title', 256);
  const sourceConversationId = optionalString(raw.sourceConversationId, 'sourceConversationId', 256);
  const sourceSessionId = optionalString(raw.sourceSessionId, 'sourceSessionId', 256);
  const workspacePath = optionalString(raw.workspacePath, 'workspacePath', 4096);
  const model = optionalString(raw.model, 'model', 256);
  let coordinatorMode: SwarmStartInput['coordinatorMode'];
  if (raw.coordinatorMode !== undefined) {
    if (raw.coordinatorMode !== 'fork' && raw.coordinatorMode !== 'attach') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'coordinatorMode must be "fork" or "attach".',
      );
    }
    coordinatorMode = raw.coordinatorMode;
  }
  return {
    goal,
    ...(title !== undefined ? { title } : {}),
    ...(sourceConversationId !== undefined ? { sourceConversationId } : {}),
    ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
    ...(coordinatorMode !== undefined ? { coordinatorMode } : {}),
    ...(workspacePath !== undefined ? { workspacePath } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

export function validateSwarmPostMessageInput(raw: unknown): SwarmPostMessageInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Swarm message body must be an object.');
  }
  assertOnlyKeys(raw, ['text', 'mentions', 'kind', 'urgent'], 'swarm message');
  const text = requireNonEmptyString(raw.text, 'text', 64_000);
  const mentions = optionalStringArray(raw.mentions, 'mentions', 64, 64);
  const urgent = optionalBoolean(raw.urgent, 'urgent');
  let kind: SwarmPostMessageInput['kind'];
  if (raw.kind !== undefined) {
    if (raw.kind !== 'post' && raw.kind !== 'decision' && raw.kind !== 'system') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'kind must be "post", "decision", or "system".',
      );
    }
    kind = raw.kind;
  }
  return {
    text,
    ...(mentions !== undefined ? { mentions } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(urgent !== undefined ? { urgent } : {}),
  };
}

export function validateSwarmAddMemberInput(raw: unknown): SwarmAddMemberInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Swarm add member body must be an object.');
  }
  assertOnlyKeys(
    raw,
    ['name', 'brief', 'role', 'fork', 'workspace', 'access', 'model', 'tasks', 'n'],
    'swarm add member',
  );
  const name = requireNonEmptyString(raw.name, 'name', 64);
  const brief = requireNonEmptyString(raw.brief, 'brief', 32_000);
  const fork = optionalString(raw.fork, 'fork', 64);
  const model = optionalString(raw.model, 'model', 256);
  const tasks = optionalStringArray(raw.tasks, 'tasks', 32, 4096);

  let role: SwarmAddMemberInput['role'];
  if (raw.role !== undefined) {
    if (
      raw.role !== 'worker' &&
      raw.role !== 'readonly' &&
      raw.role !== 'swarm-worker' &&
      raw.role !== 'swarm-readonly'
    ) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'role must be "worker" or "readonly".');
    }
    role = raw.role;
  }
  let workspace: SwarmAddMemberInput['workspace'];
  if (raw.workspace !== undefined) {
    if (raw.workspace !== 'inherit' && raw.workspace !== 'share' && raw.workspace !== 'branch') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'workspace must be "inherit", "share", or "branch".',
      );
    }
    workspace = raw.workspace;
  }
  let access: SwarmAddMemberInput['access'];
  if (raw.access !== undefined) {
    if (raw.access !== 'read' && raw.access !== 'write') {
      throw new HttpError(400, 'VALIDATION_ERROR', 'access must be "read" or "write".');
    }
    access = raw.access;
  }
  let n: number | undefined;
  if (raw.n !== undefined) {
    if (typeof raw.n !== 'number' || !Number.isInteger(raw.n) || raw.n < 1 || raw.n > 32) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'n must be an integer between 1 and 32.');
    }
    n = raw.n;
  }
  return {
    name,
    brief,
    ...(role !== undefined ? { role } : {}),
    ...(fork !== undefined ? { fork } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(access !== undefined ? { access } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(tasks !== undefined ? { tasks } : {}),
    ...(n !== undefined ? { n } : {}),
  };
}

export function validateSwarmMemberChatInput(raw: unknown): SwarmMemberChatInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Swarm member chat body must be an object.');
  }
  assertOnlyKeys(raw, ['text', 'urgent'], 'swarm member chat');
  const text = requireNonEmptyString(raw.text, 'text', 64_000);
  const urgent = optionalBoolean(raw.urgent, 'urgent');
  return {
    text,
    ...(urgent !== undefined ? { urgent } : {}),
  };
}

export function validateSwarmMemberModelInput(raw: unknown): SwarmMemberModelInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Swarm member model body must be an object.');
  }
  assertOnlyKeys(raw, ['model', 'providerId', 'modelId', 'variant', 'effort'], 'swarm member model');
  const model = optionalString(raw.model, 'model', 256);
  const providerId = optionalString(raw.providerId, 'providerId', 128);
  const modelId = optionalString(raw.modelId, 'modelId', 256);
  const variant = optionalString(raw.variant, 'variant', 64);
  const effort = optionalString(raw.effort, 'effort', 64);
  return {
    ...(model !== undefined ? { model } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(variant !== undefined ? { variant } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

export function validateSwarmFinishInput(raw: unknown): SwarmFinishInput {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Swarm finish body must be an object.');
  }
  assertOnlyKeys(raw, ['summary', 'deliverables'], 'swarm finish');
  const summary = optionalString(raw.summary, 'summary', 32_000);
  const deliverables = optionalStringArray(raw.deliverables, 'deliverables', 100, 1024);
  return {
    ...(summary !== undefined ? { summary } : {}),
    ...(deliverables !== undefined ? { deliverables } : {}),
  };
}

export function validateSwarmWorkspaceCleanupInput(raw: unknown): SwarmWorkspaceCleanupInput {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Swarm workspace cleanup body must be an object.');
  }
  assertOnlyKeys(raw, ['force'], 'swarm workspace cleanup');
  const force = optionalBoolean(raw.force, 'force');
  return {
    ...(force !== undefined ? { force } : {}),
  };
}

export async function handleSwarmHttpRoute(options: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly pathname: string;
  readonly swarm: SwarmService;
  readonly decodeSegment: (raw: string) => string;
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}): Promise<boolean> {
  const { req, res, method, pathname, swarm, decodeSegment, sendJson } = options;

  if (pathname === '/v1/swarms') {
    if (method === 'GET') {
      sendJson(res, 200, swarm.listSwarms());
      return true;
    }
    if (method === 'POST') {
      const body = validateSwarmStartInput(await readJsonBody(req));
      const detail = await swarm.startSwarm(body);
      sendJson(res, 200, detail);
      return true;
    }
    return false;
  }

  let match = /^\/v1\/swarms\/([^/]+)$/u.exec(pathname);
  if (match && method === 'GET') {
    const id = decodeSegment(match[1]!);
    sendJson(res, 200, swarm.getSwarmDetail(id));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/messages$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]!);
    const body = validateSwarmPostMessageInput(await readJsonBody(req));
    sendJson(res, 200, swarm.postBoardMessage(id, body, { kind: 'user' }));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]!);
    const body = validateSwarmAddMemberInput(await readJsonBody(req));
    sendJson(res, 200, await swarm.addMembers(id, body));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members\/([^/]+)\/messages$/u.exec(pathname);
  if (match && method === 'GET') {
    const id = decodeSegment(match[1]!);
    const memberId = decodeSegment(match[2]!);
    sendJson(res, 200, await swarm.getMemberMessages(id, memberId));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members\/([^/]+)\/chat$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]!);
    const memberId = decodeSegment(match[2]!);
    const body = validateSwarmMemberChatInput(await readJsonBody(req));
    sendJson(res, 200, await swarm.chatMember(id, memberId, body));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members\/([^/]+)\/model$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]!);
    const memberId = decodeSegment(match[2]!);
    const body = validateSwarmMemberModelInput(await readJsonBody(req));
    sendJson(res, 200, await swarm.switchMemberModel(id, memberId, body));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members\/([^/]+)\/stop$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]!);
    const memberId = decodeSegment(match[2]!);
    sendJson(res, 200, await swarm.stopMember(id, memberId));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/members\/([^/]+)\/kill$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]!);
    const memberId = decodeSegment(match[2]!);
    sendJson(res, 200, await swarm.killMember(id, memberId));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/finish$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]!);
    const body = validateSwarmFinishInput(await readJsonBody(req, { optional: true }));
    sendJson(res, 200, await swarm.finishSwarm(id, body));
    return true;
  }

  match = /^\/v1\/swarms\/([^/]+)\/workspaces\/([^/]+)\/cleanup$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]!);
    const workspaceId = decodeSegment(match[2]!);
    const body = validateSwarmWorkspaceCleanupInput(await readJsonBody(req, { optional: true }));
    sendJson(res, 200, swarm.cleanupWorkspace(id, workspaceId, body));
    return true;
  }

  return false;
}
