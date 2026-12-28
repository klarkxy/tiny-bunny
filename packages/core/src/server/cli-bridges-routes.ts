import type { IncomingMessage, ServerResponse } from 'node:http';

import type {
  CoreHookCreateInput,
  CoreHookDefinitionInput,
  CoreHookDeleteInput,
  CoreHookScopeToggleInput,
  CoreHookToggleInput,
  CoreHookUpdateInput,
} from '@tiny-bunny/core-contract';
import type {
  CliCronInput,
  CliCronPageQuery,
  CliCronSchedule,
  CliCronSessionTarget,
  CliHookScope,
  CliMemoryChange,
  CliTurnDiffSelector,
  ModelRef,
} from '@tiny-bunny/shared-contract';
import type { CliBridgesService } from './cli-bridges-service.js';
import { HttpError, readJsonBody } from './validation.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePageQuery(url: URL): CliCronPageQuery {
  const cursor = url.searchParams.get('cursor') ?? undefined;
  const rawLimit = url.searchParams.get('limit');
  let limit: number | undefined;
  if (rawLimit !== null && rawLimit.trim() !== '') {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'limit 必须是 1 到 100 之间的整数。',
      );
    }
    limit = parsed;
  }
  return {
    ...(cursor ? { cursor } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function parseModelRefField(raw: unknown): ModelRef | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'model 必须是 { providerId, modelId } 对象或 null。',
    );
  }
  if (typeof raw.providerId !== 'string' || typeof raw.modelId !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'model.providerId 与 model.modelId 必须是字符串。',
    );
  }
  return { providerId: raw.providerId, modelId: raw.modelId };
}

function parseCronScheduleField(raw: unknown): CliCronSchedule {
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'schedule 必须是对象。');
  }
  if (raw.kind === 'once') {
    if (typeof raw.runAtMs !== 'number' || !Number.isFinite(raw.runAtMs)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'schedule.runAtMs 必须是有效数字。',
      );
    }
    return { kind: 'once', runAtMs: raw.runAtMs };
  }
  if (raw.kind === 'recurring') {
    if (
      typeof raw.expression !== 'string' ||
      typeof raw.timezone !== 'string'
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'schedule.expression 与 schedule.timezone 必须是字符串。',
      );
    }
    if (raw.maxRuns !== undefined && typeof raw.maxRuns !== 'number') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'schedule.maxRuns 必须是数字。',
      );
    }
    return {
      kind: 'recurring',
      expression: raw.expression,
      timezone: raw.timezone,
      ...(raw.maxRuns !== undefined ? { maxRuns: raw.maxRuns } : {}),
    };
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'schedule.kind 必须是 once 或 recurring。',
  );
}

function parseCronSessionTargetField(raw: unknown): CliCronSessionTarget {
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'sessionTarget 必须是对象。');
  }
  if (raw.mode === 'new') {
    return { mode: 'new' };
  }
  if (raw.mode === 'sessionId') {
    if (typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'sessionTarget.sessionId 必须是非空字符串。',
      );
    }
    return { mode: 'sessionId', sessionId: raw.sessionId };
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'sessionTarget.mode 必须是 new 或 sessionId。',
  );
}

function validateCreateCronBody(raw: unknown): CliCronInput {
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '定时任务请求体必须是对象。');
  }
  if (typeof raw.name !== 'string' || typeof raw.prompt !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'name 与 prompt 必须是字符串。',
    );
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'enabled 必须是布尔值。');
  }
  const model = parseModelRefField(raw.model);
  return {
    name: raw.name,
    prompt: raw.prompt,
    schedule: parseCronScheduleField(raw.schedule),
    sessionTarget: parseCronSessionTargetField(raw.sessionTarget),
    ...(Object.hasOwn(raw, 'model') ? { model } : {}),
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
  };
}

function validatePatchCronBody(raw: unknown): Partial<CliCronInput> {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      '定时任务更新请求体必须是对象。',
    );
  }
  if (raw.name !== undefined && typeof raw.name !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'name 必须是字符串。');
  }
  if (raw.prompt !== undefined && typeof raw.prompt !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'prompt 必须是字符串。');
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'enabled 必须是布尔值。');
  }
  const hasModel = Object.hasOwn(raw, 'model');
  const model = hasModel ? parseModelRefField(raw.model) : undefined;
  return {
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    ...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
    ...(raw.schedule !== undefined
      ? { schedule: parseCronScheduleField(raw.schedule) }
      : {}),
    ...(raw.sessionTarget !== undefined
      ? { sessionTarget: parseCronSessionTargetField(raw.sessionTarget) }
      : {}),
    ...(hasModel ? { model } : {}),
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
  };
}

function parseHookScope(raw: unknown): CliHookScope {
  if (raw === 'user' || raw === 'project') return raw;
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'scope 必须是 user 或 project。',
  );
}

function parseHookDefinition(raw: unknown): CoreHookDefinitionInput {
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'definition 必须是对象。');
  }
  if (typeof raw.event !== 'string' || typeof raw.command !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'definition.event 与 definition.command 必须是字符串。',
    );
  }
  if (raw.matcher !== undefined && typeof raw.matcher !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'definition.matcher 必须是字符串。',
    );
  }
  if (
    raw.commandWindows !== undefined &&
    typeof raw.commandWindows !== 'string'
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'definition.commandWindows 必须是字符串。',
    );
  }
  if (raw.name !== undefined && typeof raw.name !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'definition.name 必须是字符串。',
    );
  }
  if (
    raw.timeoutSeconds !== undefined &&
    typeof raw.timeoutSeconds !== 'number'
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'definition.timeoutSeconds 必须是数字。',
    );
  }
  return {
    event: raw.event,
    command: raw.command,
    ...(raw.matcher !== undefined ? { matcher: raw.matcher } : {}),
    ...(raw.commandWindows !== undefined
      ? { commandWindows: raw.commandWindows }
      : {}),
    ...(raw.timeoutSeconds !== undefined
      ? { timeoutSeconds: raw.timeoutSeconds }
      : {}),
    ...(raw.name !== undefined ? { name: raw.name } : {}),
  };
}

function parseHookMutationBase(raw: Record<string, unknown>):
  | { readonly scope: 'user'; readonly expectedRevision: string }
  | {
      readonly scope: 'project';
      readonly folderId: string;
      readonly expectedRevision: string;
      readonly expectedGrantGeneration?: number;
    } {
  const scope = parseHookScope(raw.scope);
  if (typeof raw.expectedRevision !== 'string') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'expectedRevision 必须是字符串。',
    );
  }
  let expectedGrantGeneration: number | undefined;
  if (raw.expectedGrantGeneration !== undefined) {
    if (
      typeof raw.expectedGrantGeneration !== 'number' ||
      !Number.isInteger(raw.expectedGrantGeneration) ||
      raw.expectedGrantGeneration < 1
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'expectedGrantGeneration 必须是正整数。',
      );
    }
    expectedGrantGeneration = raw.expectedGrantGeneration;
  }
  if (scope === 'user') {
    if (raw.folderId !== undefined && raw.folderId !== '') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '用户级钩子不允许指定 folderId。',
      );
    }
    if (expectedGrantGeneration !== undefined) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        '用户级钩子不允许指定 expectedGrantGeneration。',
      );
    }
    return { scope: 'user', expectedRevision: raw.expectedRevision };
  }
  if (typeof raw.folderId !== 'string' || !raw.folderId.trim()) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      '项目级钩子必须提供非空 folderId。',
    );
  }
  return {
    scope: 'project',
    folderId: raw.folderId,
    expectedRevision: raw.expectedRevision,
    ...(expectedGrantGeneration !== undefined
      ? { expectedGrantGeneration }
      : {}),
  };
}

function parseTurnDiffSelector(raw: unknown): CliTurnDiffSelector {
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'selector 必须是对象。');
  }
  const hasTurn =
    typeof raw.turnId === 'string' && raw.turnId.trim().length > 0;
  const hasMsg =
    typeof raw.assistantMessageId === 'string' &&
    raw.assistantMessageId.trim().length > 0;
  const hasChangeSet =
    typeof raw.changeSetId === 'string' && raw.changeSetId.trim().length > 0;
  const count = Number(hasTurn) + Number(hasMsg) + Number(hasChangeSet);
  if (count !== 1) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'selector 必须且只能指定 turnId、assistantMessageId 或 changeSetId 之一。',
    );
  }
  if (hasTurn) return { turnId: raw.turnId as string };
  if (hasMsg) return { assistantMessageId: raw.assistantMessageId as string };
  return { changeSetId: raw.changeSetId as string };
}

export interface HandleCliBridgesHttpRouteParams {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly pathname: string;
  readonly url: URL;
  readonly cliBridges: CliBridgesService;
  readonly decodeSegment: (raw: string) => string;
  readonly sendJson: (
    res: ServerResponse,
    status: number,
    body: unknown,
  ) => void;
  readonly sendNoContent: (res: ServerResponse) => void;
}

export async function handleCliBridgesHttpRoute(
  params: HandleCliBridgesHttpRouteParams,
): Promise<boolean> {
  const {
    req,
    res,
    method,
    pathname,
    url,
    cliBridges,
    decodeSegment,
    sendJson,
    sendNoContent,
  } = params;

  if (!pathname.startsWith('/v1/cli/bridges/')) {
    return false;
  }

  // ── 1. Cron V2 ─────────────────────────────────────────────────────────────
  if (pathname === '/v1/cli/bridges/cron/definitions') {
    if (method === 'GET') {
      const page = await cliBridges.listCronDefinitions(parsePageQuery(url));
      sendJson(res, 200, page);
      return true;
    }
    if (method === 'POST') {
      const body = validateCreateCronBody(await readJsonBody(req));
      const created = await cliBridges.createCronDefinition(body);
      sendJson(res, 200, created);
      return true;
    }
  }

  const cronEnabledMatch =
    /^\/v1\/cli\/bridges\/cron\/definitions\/([^/]+)\/enabled$/u.exec(pathname);
  if (cronEnabledMatch?.[1] && method === 'PUT') {
    const cronId = decodeSegment(cronEnabledMatch[1]);
    const raw = await readJsonBody(req);
    if (!isPlainRecord(raw) || typeof raw.enabled !== 'boolean') {
      throw new HttpError(400, 'VALIDATION_ERROR', 'enabled 必须是布尔值。');
    }
    const updated = await cliBridges.setCronEnabled(cronId, raw.enabled);
    sendJson(res, 200, updated);
    return true;
  }

  const cronRunMatch =
    /^\/v1\/cli\/bridges\/cron\/definitions\/([^/]+)\/run$/u.exec(pathname);
  if (cronRunMatch?.[1] && method === 'POST') {
    const cronId = decodeSegment(cronRunMatch[1]);
    const raw = await readJsonBody(req);
    if (
      !isPlainRecord(raw) ||
      typeof raw.requestId !== 'string' ||
      !raw.requestId.trim()
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'requestId 必须是非空字符串。',
      );
    }
    const run = await cliBridges.triggerCronRun(cronId, raw.requestId);
    sendJson(res, 200, run);
    return true;
  }

  const cronRunsMatch =
    /^\/v1\/cli\/bridges\/cron\/definitions\/([^/]+)\/runs$/u.exec(pathname);
  if (cronRunsMatch?.[1] && method === 'GET') {
    const cronId = decodeSegment(cronRunsMatch[1]);
    const page = await cliBridges.listCronRuns(cronId, parsePageQuery(url));
    sendJson(res, 200, page);
    return true;
  }

  const cronDefMatch = /^\/v1\/cli\/bridges\/cron\/definitions\/([^/]+)$/u.exec(
    pathname,
  );
  if (cronDefMatch?.[1]) {
    const cronId = decodeSegment(cronDefMatch[1]);
    if (method === 'GET') {
      const def = await cliBridges.getCronDefinition(cronId);
      sendJson(res, 200, def);
      return true;
    }
    if (method === 'PATCH') {
      const patch = validatePatchCronBody(await readJsonBody(req));
      const updated = await cliBridges.updateCronDefinition(cronId, patch);
      sendJson(res, 200, updated);
      return true;
    }
    if (method === 'DELETE') {
      await cliBridges.deleteCronDefinition(cronId);
      sendNoContent(res);
      return true;
    }
  }

  // ── 2. Hooks Management ────────────────────────────────────────────────────
  if (pathname === '/v1/cli/bridges/hooks/edit-meta' && method === 'GET') {
    const scope = parseHookScope(url.searchParams.get('scope'));
    const folderId = url.searchParams.get('folderId') ?? undefined;
    const hookId = url.searchParams.get('hookId') ?? undefined;
    const meta = await cliBridges.getHookEditMeta(scope, folderId, hookId);
    sendJson(res, 200, meta);
    return true;
  }

  if (pathname === '/v1/cli/bridges/hooks/scope/enabled' && method === 'PUT') {
    const raw = await readJsonBody(req);
    if (!isPlainRecord(raw) || typeof raw.enabled !== 'boolean') {
      throw new HttpError(400, 'VALIDATION_ERROR', 'enabled 必须是布尔值。');
    }
    const base = parseHookMutationBase(raw);
    const input: CoreHookScopeToggleInput = { ...base, enabled: raw.enabled };
    const updated = await cliBridges.setHookScopeEnabled(input);
    sendJson(res, 200, updated);
    return true;
  }

  if (pathname === '/v1/cli/bridges/hooks') {
    if (method === 'GET') {
      const scope = parseHookScope(url.searchParams.get('scope'));
      const folderId = url.searchParams.get('folderId') ?? undefined;
      const list = await cliBridges.listHooks(scope, folderId);
      sendJson(res, 200, list);
      return true;
    }
    if (method === 'POST') {
      const raw = await readJsonBody(req);
      if (!isPlainRecord(raw)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          '创建钩子请求体必须是对象。',
        );
      }
      const base = parseHookMutationBase(raw);
      const definition = parseHookDefinition(raw.definition);
      const input: CoreHookCreateInput = { ...base, definition };
      const created = await cliBridges.createHook(input);
      sendJson(res, 200, created);
      return true;
    }
  }

  const hookEnabledMatch =
    /^\/v1\/cli\/bridges\/hooks\/([^/]+)\/enabled$/u.exec(pathname);
  if (hookEnabledMatch?.[1] && method === 'PUT') {
    const hookId = decodeSegment(hookEnabledMatch[1]);
    const raw = await readJsonBody(req);
    if (!isPlainRecord(raw) || typeof raw.enabled !== 'boolean') {
      throw new HttpError(400, 'VALIDATION_ERROR', 'enabled 必须是布尔值。');
    }
    const base = parseHookMutationBase(raw);
    const input: CoreHookToggleInput = { ...base, enabled: raw.enabled };
    const updated = await cliBridges.setHookEnabled(hookId, input);
    sendJson(res, 200, updated);
    return true;
  }

  const hookItemMatch = /^\/v1\/cli\/bridges\/hooks\/([^/]+)$/u.exec(pathname);
  if (hookItemMatch?.[1]) {
    const hookId = decodeSegment(hookItemMatch[1]);
    if (method === 'PUT') {
      const raw = await readJsonBody(req);
      if (!isPlainRecord(raw)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          '更新钩子请求体必须是对象。',
        );
      }
      const base = parseHookMutationBase(raw);
      const definition = parseHookDefinition(raw.definition);
      const input: CoreHookUpdateInput = { ...base, definition };
      const updated = await cliBridges.updateHook(hookId, input);
      sendJson(res, 200, updated);
      return true;
    }
    if (method === 'DELETE') {
      const raw = await readJsonBody(req);
      if (!isPlainRecord(raw)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          '删除钩子请求体必须是对象。',
        );
      }
      const input: CoreHookDeleteInput = parseHookMutationBase(raw);
      const updated = await cliBridges.deleteHook(hookId, input);
      sendJson(res, 200, updated);
      return true;
    }
  }

  // ── 3. Session & Turn Diff ─────────────────────────────────────────────────
  const diffTurnMatch =
    /^\/v1\/cli\/bridges\/diff\/conversations\/([^/]+)\/turn$/u.exec(pathname);
  if (diffTurnMatch?.[1] && method === 'POST') {
    const convId = decodeSegment(diffTurnMatch[1]);
    const selector = parseTurnDiffSelector(await readJsonBody(req));
    const result = await cliBridges.getTurnDiff(convId, selector);
    sendJson(res, 200, result);
    return true;
  }

  const diffRevertMatch =
    /^\/v1\/cli\/bridges\/diff\/conversations\/([^/]+)\/revert$/u.exec(
      pathname,
    );
  if (diffRevertMatch?.[1] && method === 'POST') {
    const convId = decodeSegment(diffRevertMatch[1]);
    const raw = await readJsonBody(req);
    if (
      !isPlainRecord(raw) ||
      typeof raw.changeSetId !== 'string' ||
      !raw.changeSetId.trim()
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'changeSetId 必须是非空字符串。',
      );
    }
    const result = await cliBridges.revertTurnDiff(convId, raw.changeSetId);
    sendJson(res, 200, result);
    return true;
  }

  const diffReapplyMatch =
    /^\/v1\/cli\/bridges\/diff\/conversations\/([^/]+)\/reapply$/u.exec(
      pathname,
    );
  if (diffReapplyMatch?.[1] && method === 'POST') {
    const convId = decodeSegment(diffReapplyMatch[1]);
    const raw = await readJsonBody(req);
    if (
      !isPlainRecord(raw) ||
      typeof raw.changeSetId !== 'string' ||
      !raw.changeSetId.trim()
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'changeSetId 必须是非空字符串。',
      );
    }
    const result = await cliBridges.reapplyTurnDiff(convId, raw.changeSetId);
    sendJson(res, 200, result);
    return true;
  }

  const diffSessionMatch =
    /^\/v1\/cli\/bridges\/diff\/conversations\/([^/]+)$/u.exec(pathname);
  if (diffSessionMatch?.[1] && method === 'GET') {
    const convId = decodeSegment(diffSessionMatch[1]);
    const messageId = url.searchParams.get('messageId') ?? undefined;
    const result = await cliBridges.getSessionDiff(convId, messageId);
    sendJson(res, 200, result);
    return true;
  }

  // ── 4. Memory & Profiles ───────────────────────────────────────────────────
  if (pathname === '/v1/cli/bridges/memory/config') {
    if (method === 'GET') {
      const state = await cliBridges.getMemoryConfig();
      sendJson(res, 200, state);
      return true;
    }
    if (method === 'PUT') {
      const raw = await readJsonBody(req);
      if (!isPlainRecord(raw)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          '记忆配置更新请求体必须是对象。',
        );
      }
      const updated = await cliBridges.updateMemoryConfig(
        raw as CliMemoryChange,
      );
      sendJson(res, 200, updated);
      return true;
    }
  }

  if (pathname === '/v1/cli/bridges/memory/user') {
    if (method === 'GET') {
      const profile = await cliBridges.getUserMemory();
      sendJson(res, 200, profile);
      return true;
    }
    if (method === 'PUT') {
      const raw = await readJsonBody(req);
      if (!isPlainRecord(raw) || typeof raw.content !== 'string') {
        throw new HttpError(400, 'VALIDATION_ERROR', 'content 必须是字符串。');
      }
      const profile = await cliBridges.writeUserMemory(raw.content);
      sendJson(res, 200, profile);
      return true;
    }
  }

  const topicItemMatch =
    /^\/v1\/cli\/bridges\/memory\/agents\/([^/]+)\/topics\/([^/]+)$/u.exec(
      pathname,
    );
  if (topicItemMatch?.[1] && topicItemMatch[2]) {
    const role = decodeSegment(topicItemMatch[1]);
    const topicId = decodeSegment(topicItemMatch[2]);
    if (method === 'GET') {
      const detail = await cliBridges.getMemoryTopic(role, topicId);
      sendJson(res, 200, detail);
      return true;
    }
    if (method === 'DELETE') {
      await cliBridges.deleteMemoryTopic(role, topicId);
      sendNoContent(res);
      return true;
    }
  }

  const topicsListMatch =
    /^\/v1\/cli\/bridges\/memory\/agents\/([^/]+)\/topics$/u.exec(pathname);
  if (topicsListMatch?.[1] && method === 'GET') {
    const role = decodeSegment(topicsListMatch[1]);
    const topics = await cliBridges.listMemoryTopics(role);
    sendJson(res, 200, topics);
    return true;
  }

  const agentMemoryMatch =
    /^\/v1\/cli\/bridges\/memory\/agents\/([^/]+)$/u.exec(pathname);
  if (agentMemoryMatch?.[1]) {
    const role = decodeSegment(agentMemoryMatch[1]);
    if (method === 'GET') {
      const profile = await cliBridges.getAgentMemory(role);
      sendJson(res, 200, profile);
      return true;
    }
    if (method === 'PUT') {
      const raw = await readJsonBody(req);
      if (!isPlainRecord(raw) || typeof raw.content !== 'string') {
        throw new HttpError(400, 'VALIDATION_ERROR', 'content 必须是字符串。');
      }
      const profile = await cliBridges.writeAgentMemory(role, raw.content);
      sendJson(res, 200, profile);
      return true;
    }
  }

  // ── 5. Sandbox Violations ──────────────────────────────────────────────────
  if (pathname === '/v1/cli/bridges/sandbox/violations' && method === 'GET') {
    const violations = await cliBridges.listSandboxViolations();
    sendJson(res, 200, violations);
    return true;
  }

  return false;
}
