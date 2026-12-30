import type { IncomingMessage, ServerResponse } from 'node:http';

import type {
  CoreEditMessageInput,
  CoreExecuteCommandInput,
  CoreRewindApplyInput,
  CoreSetChatFlagInput,
  CoreUpdateSessionInput,
} from '@tiny-bunny/core-contract';
import type {
  CliBtwInput,
  CliChatFlag,
  CliChatSendInput,
  CliGoalInput,
  CliGoalPatch,
  CliPlanIntent,
  CliReviewRequest,
  CliSessionForkInput,
  CliSessionListQuery,
  CliSessionRewindInput,
} from '@tiny-bunny/shared-contract';

import type { CliChatService } from './cli-chat-service.js';
import {
  HttpError,
  readJsonBody,
  validateSendConversationInput,
} from './validation.js';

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

function validatePlanIntent(raw: unknown): CliPlanIntent {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'clientIntent must be an object.',
    );
  }
  assertOnlyKeys(raw, ['kind'], 'clientIntent');
  if (raw.kind !== 'plan-entry' && raw.kind !== 'plan-exit') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'clientIntent.kind must be "plan-entry" or "plan-exit".',
    );
  }
  return { kind: raw.kind };
}

function validateReviewRequest(raw: unknown): CliReviewRequest {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'reviewRequest must be an object.',
    );
  }
  const kind = raw.kind;
  if (kind === 'uncommitted') {
    assertOnlyKeys(raw, ['kind', 'includeUntracked'], 'reviewRequest');
    return {
      kind: 'uncommitted',
      includeUntracked: requireBoolean(
        raw.includeUntracked,
        'reviewRequest.includeUntracked',
      ),
    };
  }
  if (kind === 'base' || kind === 'commit') {
    assertOnlyKeys(raw, ['kind', 'ref'], 'reviewRequest');
    return {
      kind,
      ref: requireNonEmptyString(raw.ref, 'reviewRequest.ref', 256),
    };
  }
  if (kind === 'custom') {
    assertOnlyKeys(raw, ['kind', 'instructions'], 'reviewRequest');
    return {
      kind: 'custom',
      instructions: requireNonEmptyString(
        raw.instructions,
        'reviewRequest.instructions',
        4096,
      ),
    };
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'reviewRequest.kind must be one of: uncommitted, base, commit, custom.',
  );
}

function validateCliChatSendInput(raw: unknown): CliChatSendInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Chat send body must be an object.',
    );
  }
  const { clientIntent: rawIntent, reviewRequest: rawReview, ...baseRaw } = raw;
  if (rawIntent !== undefined && rawReview !== undefined) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'clientIntent and reviewRequest are mutually exclusive.',
    );
  }
  const base = validateSendConversationInput(baseRaw);
  if (rawIntent !== undefined) {
    return {
      ...base,
      clientIntent: validatePlanIntent(rawIntent),
    };
  }
  if (rawReview !== undefined) {
    return {
      ...base,
      reviewRequest: validateReviewRequest(rawReview),
    };
  }
  return base;
}

function validateGoalInput(raw: unknown): CliGoalInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Goal body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['objective', 'tokenBudget'], 'goal');
  const objective = requireNonEmptyString(raw.objective, 'objective', 4096);
  let tokenBudget: number | undefined;
  if (raw.tokenBudget !== undefined) {
    if (
      typeof raw.tokenBudget !== 'number' ||
      !Number.isSafeInteger(raw.tokenBudget) ||
      raw.tokenBudget <= 0
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'tokenBudget must be a positive integer.',
      );
    }
    tokenBudget = raw.tokenBudget;
  }
  return {
    objective,
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
  };
}

function validateGoalPatch(raw: unknown): CliGoalPatch {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Goal patch body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['objective', 'tokenBudget', 'state'], 'goal patch');
  const objective =
    raw.objective !== undefined
      ? requireNonEmptyString(raw.objective, 'objective', 4096)
      : undefined;
  let tokenBudget: number | null | undefined;
  if (raw.tokenBudget === null) {
    tokenBudget = null;
  } else if (raw.tokenBudget !== undefined) {
    if (
      typeof raw.tokenBudget !== 'number' ||
      !Number.isSafeInteger(raw.tokenBudget) ||
      raw.tokenBudget <= 0
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'tokenBudget must be a positive integer or null.',
      );
    }
    tokenBudget = raw.tokenBudget;
  }
  let state: 'active' | 'paused' | undefined;
  if (raw.state !== undefined) {
    if (raw.state !== 'active' && raw.state !== 'paused') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'state must be "active" or "paused".',
      );
    }
    state = raw.state;
  }
  if (
    objective === undefined &&
    tokenBudget === undefined &&
    state === undefined
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'At least one of objective, tokenBudget, or state must be provided.',
    );
  }
  return {
    ...(objective !== undefined ? { objective } : {}),
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(state !== undefined ? { state } : {}),
  };
}

function validateUpdateSessionInput(raw: unknown): CoreUpdateSessionInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Session patch body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['title', 'archived'], 'session patch');
  const title =
    raw.title !== undefined
      ? requireNonEmptyString(raw.title, 'title', 256)
      : undefined;
  const archived =
    raw.archived !== undefined
      ? requireBoolean(raw.archived, 'archived')
      : undefined;
  if (title === undefined && archived === undefined) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'At least one of title or archived must be provided.',
    );
  }
  return {
    ...(title !== undefined ? { title } : {}),
    ...(archived !== undefined ? { archived } : {}),
  };
}

function validateForkInput(raw: unknown): CliSessionForkInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Fork body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['messageId', 'isolateWorktree'], 'fork');
  const messageId =
    raw.messageId !== undefined
      ? requireNonEmptyString(raw.messageId, 'messageId', 256)
      : undefined;
  const isolateWorktree =
    raw.isolateWorktree !== undefined
      ? requireBoolean(raw.isolateWorktree, 'isolateWorktree')
      : undefined;
  return {
    ...(messageId !== undefined ? { messageId } : {}),
    ...(isolateWorktree !== undefined ? { isolateWorktree } : {}),
  };
}

function validateRewindPreviewInput(raw: unknown): CliSessionRewindInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Rewind preview body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['messageId', 'includeFileChanges'], 'rewind preview');
  return {
    messageId: requireNonEmptyString(raw.messageId, 'messageId', 256),
    includeFileChanges: requireBoolean(
      raw.includeFileChanges,
      'includeFileChanges',
    ),
  };
}

function validateRewindApplyInput(raw: unknown): CoreRewindApplyInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Rewind apply body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['previewId'], 'rewind apply');
  return {
    previewId: requireNonEmptyString(raw.previewId, 'previewId', 128),
  };
}

function validateEditMessageInput(raw: unknown): CoreEditMessageInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Edit message body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['text'], 'edit message');
  return {
    text: requireNonEmptyString(raw.text, 'text', 64_000),
  };
}

function validateBtwInput(raw: unknown): CliBtwInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Side question body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['text', 'requestId'], 'btw');
  return {
    text: requireNonEmptyString(raw.text, 'text', 16_000),
    requestId: requireNonEmptyString(raw.requestId, 'requestId', 128),
  };
}

function validateChatFlag(raw: string): CliChatFlag {
  if (raw !== 'ptc' && raw !== 'promptSuggestion') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'flag must be "ptc" or "promptSuggestion".',
    );
  }
  return raw;
}

function validateSetChatFlagInput(raw: unknown): CoreSetChatFlagInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Flag body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['enabled'], 'flag');
  return {
    enabled: requireBoolean(raw.enabled, 'enabled'),
  };
}

function validateExecuteCommandInput(raw: unknown): CoreExecuteCommandInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Command execution body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['commandId', 'args'], 'command execution');
  const commandId = requireNonEmptyString(raw.commandId, 'commandId', 256);
  if (typeof raw.args !== 'string' || raw.args.length > 16_000) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'args must be a string.');
  }
  return { commandId, args: raw.args };
}

export async function handleCliChatHttpRoute(args: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly pathname: string;
  readonly url: URL;
  readonly cliChat: CliChatService;
  readonly decodeSegment: (raw: string) => string;
  readonly sendJson: (
    res: ServerResponse,
    status: number,
    body: unknown,
  ) => void;
  readonly sendNoContent: (res: ServerResponse) => void;
}): Promise<boolean> {
  const {
    req,
    res,
    method,
    pathname,
    url,
    cliChat,
    decodeSegment,
    sendJson,
    sendNoContent,
  } = args;

  if (!pathname.startsWith('/v1/cli/chat/')) {
    return false;
  }

  // Sessions list
  if (method === 'GET' && pathname === '/v1/cli/chat/sessions') {
    const q = url.searchParams.get('q') ?? undefined;
    const includeArchivedRaw = url.searchParams.get('includeArchived');
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const query: CliSessionListQuery = {
      ...(q !== undefined ? { q } : {}),
      ...(includeArchivedRaw === 'true' || includeArchivedRaw === '1'
        ? { includeArchived: true }
        : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    };
    sendJson(res, 200, await cliChat.listSessions(query));
    return true;
  }

  // Flags
  let match = /^\/v1\/cli\/chat\/flags\/([^/]+)$/u.exec(pathname);
  if (match) {
    const flag = validateChatFlag(decodeSegment(match[1]));
    if (method === 'GET') {
      sendJson(res, 200, await cliChat.getFlag(flag));
      return true;
    }
    if (method === 'PUT') {
      const body = validateSetChatFlagInput(await readJsonBody(req));
      sendJson(res, 200, await cliChat.setFlag(flag, body.enabled));
      return true;
    }
  }

  // Conversation-scoped routes
  match = /^\/v1\/cli\/chat\/conversations\/([^/]+)\/send$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]);
    const body = validateCliChatSendInput(await readJsonBody(req));
    sendJson(res, 200, await cliChat.send(id, body));
    return true;
  }

  match = /^\/v1\/cli\/chat\/conversations\/([^/]+)\/plan$/u.exec(pathname);
  if (match && method === 'GET') {
    const id = decodeSegment(match[1]);
    sendJson(res, 200, await cliChat.getPlan(id));
    return true;
  }

  match = /^\/v1\/cli\/chat\/conversations\/([^/]+)\/goal$/u.exec(pathname);
  if (match) {
    const id = decodeSegment(match[1]);
    if (method === 'GET') {
      sendJson(res, 200, await cliChat.getGoal(id));
      return true;
    }
    if (method === 'POST') {
      const body = validateGoalInput(await readJsonBody(req));
      sendJson(res, 200, await cliChat.createGoal(id, body));
      return true;
    }
  }

  match = /^\/v1\/cli\/chat\/conversations\/([^/]+)\/goal\/([^/]+)$/u.exec(
    pathname,
  );
  if (match) {
    const id = decodeSegment(match[1]);
    const goalId = decodeSegment(match[2]);
    if (method === 'PATCH') {
      const body = validateGoalPatch(await readJsonBody(req));
      sendJson(res, 200, await cliChat.updateGoal(id, goalId, body));
      return true;
    }
    if (method === 'DELETE') {
      await cliChat.deleteGoal(id, goalId);
      sendNoContent(res);
      return true;
    }
  }

  match = /^\/v1\/cli\/chat\/conversations\/([^/]+)\/usage$/u.exec(pathname);
  if (match && method === 'GET') {
    const id = decodeSegment(match[1]);
    sendJson(res, 200, await cliChat.getUsage(id));
    return true;
  }

  match = /^\/v1\/cli\/chat\/conversations\/([^/]+)\/btw$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]);
    const body = validateBtwInput(await readJsonBody(req));
    sendJson(res, 200, await cliChat.askBtw(id, body));
    return true;
  }

  match = /^\/v1\/cli\/chat\/conversations\/([^/]+)\/btw\/([^/]+)$/u.exec(
    pathname,
  );
  if (match && method === 'GET') {
    const id = decodeSegment(match[1]);
    const btwId = decodeSegment(match[2]);
    sendJson(res, 200, await cliChat.getBtw(id, btwId));
    return true;
  }

  match = /^\/v1\/cli\/chat\/conversations\/([^/]+)\/commands$/u.exec(pathname);
  if (match && method === 'GET') {
    const id = decodeSegment(match[1]);
    sendJson(res, 200, await cliChat.listCommands(id));
    return true;
  }

  match = /^\/v1\/cli\/chat\/conversations\/([^/]+)\/commands\/execute$/u.exec(
    pathname,
  );
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]);
    const body = validateExecuteCommandInput(await readJsonBody(req));
    sendJson(res, 200, await cliChat.executeCommand(id, body));
    return true;
  }

  // Visible session-scoped routes
  match = /^\/v1\/cli\/chat\/sessions\/([^/]+)\/tree$/u.exec(pathname);
  if (match && method === 'GET') {
    const id = decodeSegment(match[1]);
    sendJson(res, 200, await cliChat.getSessionTree(id));
    return true;
  }

  match = /^\/v1\/cli\/chat\/sessions\/([^/]+)\/messages$/u.exec(pathname);
  if (match && method === 'GET') {
    const id = decodeSegment(match[1]);
    sendJson(res, 200, await cliChat.readSession(id));
    return true;
  }

  match = /^\/v1\/cli\/chat\/sessions\/([^/]+)\/messages\/([^/]+)$/u.exec(
    pathname,
  );
  if (match && method === 'PATCH') {
    const id = decodeSegment(match[1]);
    const messageId = decodeSegment(match[2]);
    const body = validateEditMessageInput(await readJsonBody(req));
    await cliChat.editMessage(id, messageId, body.text);
    sendNoContent(res);
    return true;
  }

  match = /^\/v1\/cli\/chat\/sessions\/([^/]+)\/fork$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]);
    const body = validateForkInput(await readJsonBody(req));
    sendJson(res, 200, await cliChat.forkSession(id, body));
    return true;
  }

  match = /^\/v1\/cli\/chat\/sessions\/([^/]+)\/rewind\/preview$/u.exec(
    pathname,
  );
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]);
    const body = validateRewindPreviewInput(await readJsonBody(req));
    sendJson(res, 200, await cliChat.previewRewind(id, body));
    return true;
  }

  match = /^\/v1\/cli\/chat\/sessions\/([^/]+)\/rewind$/u.exec(pathname);
  if (match && method === 'POST') {
    const id = decodeSegment(match[1]);
    const body = validateRewindApplyInput(await readJsonBody(req));
    sendJson(res, 200, await cliChat.rewindSession(id, body.previewId));
    return true;
  }

  match = /^\/v1\/cli\/chat\/sessions\/([^/]+)$/u.exec(pathname);
  if (match && method === 'PATCH') {
    const id = decodeSegment(match[1]);
    const body = validateUpdateSessionInput(await readJsonBody(req));
    sendJson(res, 200, await cliChat.updateSession(id, body));
    return true;
  }

  return false;
}
