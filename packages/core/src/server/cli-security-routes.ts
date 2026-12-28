import type { IncomingMessage, ServerResponse } from 'node:http';

import type {
  CoreReplyCliPermissionInput,
  CoreSetPermissionModeInput,
} from '@tiny-bunny/core-contract';
import type {
  CliPermissionDecision,
  CliPermissionMode,
  CliPermissionRuleChange,
  CliPermissionRuleEffect,
  CliPermissionRuleInput,
  CliPermissionRuleTarget,
  CliSandboxConfig,
  CliSandboxFilesystemMode,
  CliSandboxNetworkMode,
} from '@tiny-bunny/shared-contract';

import {
  CLI_PERMISSION_DECISIONS,
  CLI_PERMISSION_MODES,
  CLI_PERMISSION_RULE_EFFECTS,
  CLI_SANDBOX_FILESYSTEM_MODES,
  CLI_SANDBOX_NETWORK_MODES,
  type CliSecurityService,
} from './cli-security-service.js';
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
  maxLength = 512,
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

function requireStringArray(
  value: unknown,
  field: string,
  maxItems: number,
  maxItemLength = 256,
): readonly string[] {
  if (!Array.isArray(value)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must be an array of strings.`,
    );
  }
  if (value.length > maxItems) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} exceeds maximum length (${maxItems}).`,
    );
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    out.push(requireNonEmptyString(value[i], `${field}[${i}]`, maxItemLength));
  }
  return out;
}

function validatePermissionModeInput(raw: unknown): CoreSetPermissionModeInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Permission mode body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['mode', 'conversationId'], 'permission mode');
  if (
    typeof raw.mode !== 'string' ||
    !CLI_PERMISSION_MODES.has(raw.mode as CliPermissionMode)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'mode must be one of: default, auto, bypassPermissions, acceptEdits, off.',
    );
  }
  const conversationId =
    raw.conversationId !== undefined
      ? requireNonEmptyString(raw.conversationId, 'conversationId', 256)
      : undefined;
  return {
    mode: raw.mode as CliPermissionMode,
    ...(conversationId ? { conversationId } : {}),
  };
}

function validateReplyCliPermissionInput(
  raw: unknown,
): CoreReplyCliPermissionInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Permission reply body must be an object.',
    );
  }
  assertOnlyKeys(raw, ['decision'], 'permission reply');
  if (
    typeof raw.decision !== 'string' ||
    !CLI_PERMISSION_DECISIONS.has(raw.decision as CliPermissionDecision)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'decision must be one of: allowOnce, allowAlways, deny.',
    );
  }
  return { decision: raw.decision as CliPermissionDecision };
}

function validateRuleInput(
  raw: unknown,
  label = 'rule',
): CliPermissionRuleInput {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label} must be an object.`);
  }
  assertOnlyKeys(raw, ['effect', 'target'], label);
  if (
    typeof raw.effect !== 'string' ||
    !CLI_PERMISSION_RULE_EFFECTS.has(raw.effect as CliPermissionRuleEffect)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.effect must be one of: allow, ask, deny.`,
    );
  }
  if (!isPlainObject(raw.target)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.target must be an object.`,
    );
  }
  const kind = raw.target.kind;
  let target: CliPermissionRuleTarget;
  if (kind === 'tool') {
    assertOnlyKeys(raw.target, ['kind', 'toolName'], `${label}.target`);
    target = {
      kind: 'tool',
      toolName: requireNonEmptyString(
        raw.target.toolName,
        `${label}.target.toolName`,
        128,
      ),
    };
  } else if (kind === 'folder') {
    assertOnlyKeys(
      raw.target,
      ['kind', 'toolName', 'folderId'],
      `${label}.target`,
    );
    target = {
      kind: 'folder',
      toolName: requireNonEmptyString(
        raw.target.toolName,
        `${label}.target.toolName`,
        128,
      ),
      folderId: requireNonEmptyString(
        raw.target.folderId,
        `${label}.target.folderId`,
        128,
      ),
    };
  } else {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${label}.target.kind must be "tool" or "folder".`,
    );
  }
  return {
    effect: raw.effect as CliPermissionRuleEffect,
    target,
  };
}

function validateRuleChangeInput(raw: unknown): CliPermissionRuleChange {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Rule change body must be an object.',
    );
  }
  const kind = raw.kind;
  const expectedRevision = requireNonEmptyString(
    raw.expectedRevision,
    'expectedRevision',
    128,
  );
  if (kind === 'create') {
    assertOnlyKeys(raw, ['kind', 'expectedRevision', 'rule'], 'rule change');
    return {
      kind: 'create',
      expectedRevision,
      rule: validateRuleInput(raw.rule),
    };
  }
  if (kind === 'update') {
    assertOnlyKeys(
      raw,
      ['kind', 'expectedRevision', 'id', 'rule'],
      'rule change',
    );
    return {
      kind: 'update',
      expectedRevision,
      id: requireNonEmptyString(raw.id, 'id', 128),
      rule: validateRuleInput(raw.rule),
    };
  }
  if (kind === 'delete') {
    assertOnlyKeys(raw, ['kind', 'expectedRevision', 'id'], 'rule change');
    return {
      kind: 'delete',
      expectedRevision,
      id: requireNonEmptyString(raw.id, 'id', 128),
    };
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'kind must be one of: create, update, delete.',
  );
}

function validateSandboxConfigInput(raw: unknown): CliSandboxConfig {
  if (!isPlainObject(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Sandbox config body must be an object.',
    );
  }
  assertOnlyKeys(
    raw,
    ['enabled', 'filesystem', 'network', 'localAccess'],
    'sandbox config',
  );
  const enabled = requireBoolean(raw.enabled, 'enabled');

  if (!isPlainObject(raw.filesystem)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'filesystem must be an object.',
    );
  }
  assertOnlyKeys(
    raw.filesystem,
    ['mode', 'denyReadFolderIds', 'denyWriteFolderIds'],
    'sandbox.filesystem',
  );
  if (
    typeof raw.filesystem.mode !== 'string' ||
    !CLI_SANDBOX_FILESYSTEM_MODES.has(
      raw.filesystem.mode as CliSandboxFilesystemMode,
    )
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'filesystem.mode must be one of: read_only, workspace_write, delete_guard, full_access.',
    );
  }
  const denyReadFolderIds = requireStringArray(
    raw.filesystem.denyReadFolderIds,
    'filesystem.denyReadFolderIds',
    100,
    128,
  );
  const denyWriteFolderIds = requireStringArray(
    raw.filesystem.denyWriteFolderIds,
    'filesystem.denyWriteFolderIds',
    100,
    128,
  );

  if (!isPlainObject(raw.network)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'network must be an object.');
  }
  assertOnlyKeys(raw.network, ['mode', 'deniedDomains'], 'sandbox.network');
  if (
    typeof raw.network.mode !== 'string' ||
    !CLI_SANDBOX_NETWORK_MODES.has(raw.network.mode as CliSandboxNetworkMode)
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'network.mode must be "deny" or "allow_all".',
    );
  }
  const deniedDomains = requireStringArray(
    raw.network.deniedDomains,
    'network.deniedDomains',
    200,
    255,
  );

  if (raw.localAccess !== 'open' && raw.localAccess !== 'restricted') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'localAccess must be "open" or "restricted".',
    );
  }

  return {
    enabled,
    filesystem: {
      mode: raw.filesystem.mode as CliSandboxFilesystemMode,
      denyReadFolderIds,
      denyWriteFolderIds,
    },
    network: {
      mode: raw.network.mode as CliSandboxNetworkMode,
      deniedDomains,
    },
    localAccess: raw.localAccess,
  };
}

export async function handleCliSecurityHttpRoute(args: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly pathname: string;
  readonly url: URL;
  readonly cliSecurity: CliSecurityService;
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
    cliSecurity,
    decodeSegment,
    sendJson,
    sendNoContent,
  } = args;

  if (!pathname.startsWith('/v1/cli/security/')) {
    return false;
  }

  if (method === 'GET' && pathname === '/v1/cli/security/permission-mode') {
    const conversationId = url.searchParams.get('conversationId') ?? undefined;
    sendJson(res, 200, await cliSecurity.getPermissionMode(conversationId));
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/cli/security/permission-mode') {
    const body = validatePermissionModeInput(await readJsonBody(req));
    sendJson(res, 200, await cliSecurity.setPermissionMode(body));
    return true;
  }

  const optionsMatch =
    /^\/v1\/cli\/security\/permissions\/([^/]+)\/options$/u.exec(pathname);
  if (method === 'GET' && optionsMatch) {
    const requestId = decodeSegment(optionsMatch[1]);
    sendJson(res, 200, await cliSecurity.getPermissionOptions(requestId));
    return true;
  }

  const replyMatch = /^\/v1\/cli\/security\/permissions\/([^/]+)\/reply$/u.exec(
    pathname,
  );
  if (method === 'POST' && replyMatch) {
    const requestId = decodeSegment(replyMatch[1]);
    const body = validateReplyCliPermissionInput(await readJsonBody(req));
    await cliSecurity.replyPermission(requestId, body);
    sendNoContent(res);
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cli/security/rules') {
    sendJson(res, 200, await cliSecurity.listRules());
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/security/rules/change') {
    const body = validateRuleChangeInput(await readJsonBody(req));
    sendJson(res, 200, await cliSecurity.changeRule(body));
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cli/security/sandbox') {
    sendJson(res, 200, await cliSecurity.getSandbox());
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/cli/security/sandbox') {
    const body = validateSandboxConfigInput(await readJsonBody(req));
    sendJson(res, 200, await cliSecurity.configureSandbox(body));
    return true;
  }

  return false;
}
