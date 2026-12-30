import type { IncomingMessage, ServerResponse } from 'node:http';

import type {
  CoreMcpAuthCancelInput,
  CoreMcpAuthCompleteInput,
  CoreMcpAuthStartInput,
  CoreMcpClientSecretInput,
  CoreMcpServerCreateInput,
  CoreMcpServerUpdateInput,
  CorePluginInstallInput,
  CoreSetEnabledInput,
  CoreSkillInstallInput,
  CoreSkillPreviewInput,
} from '@tiny-bunny/core-contract';
import type {
  CliMcpSessionOverride,
  CliMcpTransport,
} from '@tiny-bunny/shared-contract';
import type { CliExtensionsService } from './cli-extensions-service.js';
import { HttpError, readJsonBody } from './validation.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(
      400,
      'INVALID_PATH_PARAM',
      'Malformed URL path parameter.',
    );
  }
}

function parseOptionalStringRecord(
  raw: unknown,
  fieldName: string,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${fieldName} must be an object.`,
    );
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `${fieldName}.${k} must be a string.`,
      );
    }
    out[k] = v;
  }
  return out;
}

function parseOptionalStringArray(
  raw: unknown,
  fieldName: string,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${fieldName} must be an array of strings.`,
    );
  }
  return [...raw];
}

function validateCreateMcpInput(raw: unknown): CoreMcpServerCreateInput {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MCP server create body must be an object.',
    );
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'name must be a non-empty string.',
    );
  }
  if (
    raw.transport !== 'stdio' &&
    raw.transport !== 'http' &&
    raw.transport !== 'streamable-http' &&
    raw.transport !== 'sse'
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'transport must be stdio, http, streamable-http, or sse.',
    );
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'enabled must be a boolean.');
  }
  if (raw.timeoutMs !== undefined && typeof raw.timeoutMs !== 'number') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'timeoutMs must be a number.');
  }
  if (raw.command !== undefined && typeof raw.command !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'command must be a string.');
  }
  if (raw.url !== undefined && typeof raw.url !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'url must be a string.');
  }
  const args = parseOptionalStringArray(raw.args, 'args');
  const env = parseOptionalStringRecord(raw.env, 'env');
  const headers = parseOptionalStringRecord(raw.headers, 'headers');
  return {
    name: raw.name,
    transport: raw.transport as CliMcpTransport,
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
    ...(raw.command !== undefined ? { command: raw.command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(raw.url !== undefined ? { url: raw.url } : {}),
    ...(headers !== undefined ? { headers } : {}),
  };
}

function validateUpdateMcpInput(raw: unknown): CoreMcpServerUpdateInput {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'MCP server update body must be an object.',
    );
  }
  if (raw.name !== undefined && typeof raw.name !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'name must be a string.');
  }
  if (
    raw.transport !== undefined &&
    raw.transport !== 'stdio' &&
    raw.transport !== 'http' &&
    raw.transport !== 'streamable-http' &&
    raw.transport !== 'sse'
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'transport must be stdio, http, streamable-http, or sse.',
    );
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'enabled must be a boolean.');
  }
  if (
    raw.timeoutMs !== undefined &&
    raw.timeoutMs !== null &&
    typeof raw.timeoutMs !== 'number'
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'timeoutMs must be a number or null.',
    );
  }
  if (raw.command !== undefined && typeof raw.command !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'command must be a string.');
  }
  if (raw.url !== undefined && typeof raw.url !== 'string') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'url must be a string.');
  }
  if (raw.clearEnv !== undefined && typeof raw.clearEnv !== 'boolean') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'clearEnv must be a boolean.');
  }
  if (raw.clearHeaders !== undefined && typeof raw.clearHeaders !== 'boolean') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'clearHeaders must be a boolean.',
    );
  }

  const args = parseOptionalStringArray(raw.args, 'args');
  const env = parseOptionalStringRecord(raw.env, 'env');
  const removeEnvKeys = parseOptionalStringArray(
    raw.removeEnvKeys,
    'removeEnvKeys',
  );
  const headers = parseOptionalStringRecord(raw.headers, 'headers');
  const removeHeaderKeys = parseOptionalStringArray(
    raw.removeHeaderKeys,
    'removeHeaderKeys',
  );

  return {
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    ...(raw.transport !== undefined
      ? { transport: raw.transport as CliMcpTransport }
      : {}),
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    ...(Object.hasOwn(raw, 'timeoutMs')
      ? { timeoutMs: raw.timeoutMs as number | null }
      : {}),
    ...(raw.command !== undefined ? { command: raw.command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(removeEnvKeys !== undefined ? { removeEnvKeys } : {}),
    ...(raw.clearEnv !== undefined ? { clearEnv: raw.clearEnv } : {}),
    ...(raw.url !== undefined ? { url: raw.url } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(removeHeaderKeys !== undefined ? { removeHeaderKeys } : {}),
    ...(raw.clearHeaders !== undefined
      ? { clearHeaders: raw.clearHeaders }
      : {}),
  };
}

function validateSetEnabledInput(raw: unknown): CoreSetEnabledInput {
  if (!isPlainRecord(raw) || typeof raw.enabled !== 'boolean') {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Body must contain boolean "enabled".',
    );
  }
  return { enabled: raw.enabled };
}

function validateSessionMcpOverride(raw: unknown): CliMcpSessionOverride {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Session MCP override body must be an object.',
    );
  }
  if (raw.kind === 'inherit') {
    return { kind: 'inherit' };
  }
  if (raw.kind === 'replace') {
    if (
      !Array.isArray(raw.serverIds) ||
      !raw.serverIds.every((id) => typeof id === 'string')
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'serverIds must be an array of strings.',
      );
    }
    return { kind: 'replace', serverIds: [...raw.serverIds] };
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'kind must be "inherit" or "replace".',
  );
}

function validatePluginInstallInput(raw: unknown): CorePluginInstallInput {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Plugin install body must be an object.',
    );
  }
  if (raw.source === 'marketplace') {
    if (typeof raw.listingId !== 'string' || !raw.listingId.trim()) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'listingId must be a non-empty string.',
      );
    }
    return { source: 'marketplace', listingId: raw.listingId.trim() };
  }
  if (raw.source === 'local') {
    if (typeof raw.listingId === 'string' && raw.listingId.trim()) {
      return { source: 'local', listingId: raw.listingId.trim() };
    }
    if (
      typeof raw.localDirectoryPath === 'string' &&
      raw.localDirectoryPath.trim()
    ) {
      return { source: 'local', localDirectoryPath: raw.localDirectoryPath };
    }
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Local plugin install requires either listingId or localDirectoryPath.',
    );
  }
  throw new HttpError(
    400,
    'VALIDATION_ERROR',
    'source must be "marketplace" or "local".',
  );
}

function validateSkillPreviewInput(raw: unknown): CoreSkillPreviewInput {
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Skill preview body must be an object.',
    );
  }
  const hasCatalog =
    typeof raw.catalogId === 'string' && raw.catalogId.trim().length > 0;
  const hasUrl = typeof raw.url === 'string' && raw.url.trim().length > 0;
  if (hasCatalog === hasUrl) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Provide exactly one of catalogId or url.',
    );
  }
  if (hasCatalog) return { catalogId: (raw.catalogId as string).trim() };
  return { url: (raw.url as string).trim() };
}

export async function handleCliExtensionsHttpRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  url: URL,
  service: CliExtensionsService,
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
  sendNoContent: (res: ServerResponse) => void,
): Promise<boolean> {
  if (!pathname.startsWith('/v1/cli/extensions/')) {
    return false;
  }

  // --- MCP Servers ---
  if (method === 'GET' && pathname === '/v1/cli/extensions/mcp/servers') {
    sendJson(res, 200, await service.listMcpServers());
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/extensions/mcp/servers') {
    const body = validateCreateMcpInput(await readJsonBody(req));
    sendJson(res, 200, await service.createMcpServer(body));
    return true;
  }

  const mcpEditMetaMatch =
    /^\/v1\/cli\/extensions\/mcp\/servers\/([^/]+)\/edit-meta$/u.exec(pathname);
  if (method === 'GET' && mcpEditMetaMatch) {
    sendJson(
      res,
      200,
      await service.getMcpServerEditMeta(decodeSegment(mcpEditMetaMatch[1])),
    );
    return true;
  }

  const mcpEnabledMatch =
    /^\/v1\/cli\/extensions\/mcp\/servers\/([^/]+)\/enabled$/u.exec(pathname);
  if (method === 'PUT' && mcpEnabledMatch) {
    const body = validateSetEnabledInput(await readJsonBody(req));
    sendJson(
      res,
      200,
      await service.setMcpServerEnabled(
        decodeSegment(mcpEnabledMatch[1]),
        body.enabled,
      ),
    );
    return true;
  }

  const mcpProbeMatch =
    /^\/v1\/cli\/extensions\/mcp\/servers\/([^/]+)\/probe$/u.exec(pathname);
  if (method === 'POST' && mcpProbeMatch) {
    sendJson(
      res,
      200,
      await service.probeMcpServer(decodeSegment(mcpProbeMatch[1])),
    );
    return true;
  }

  const mcpAuthStartMatch =
    /^\/v1\/cli\/extensions\/mcp\/servers\/([^/]+)\/auth\/start$/u.exec(
      pathname,
    );
  if (method === 'POST' && mcpAuthStartMatch) {
    const raw = await readJsonBody(req);
    const body = isPlainRecord(raw) ? (raw as CoreMcpAuthStartInput) : {};
    sendJson(
      res,
      200,
      await service.startMcpAuth(
        decodeSegment(mcpAuthStartMatch[1]),
        body.force === true,
      ),
    );
    return true;
  }

  const mcpAuthCompleteMatch =
    /^\/v1\/cli\/extensions\/mcp\/servers\/([^/]+)\/auth\/complete$/u.exec(
      pathname,
    );
  if (method === 'POST' && mcpAuthCompleteMatch) {
    const raw = await readJsonBody(req);
    if (
      !isPlainRecord(raw) ||
      typeof raw.attemptId !== 'string' ||
      typeof raw.callbackUrl !== 'string'
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'attemptId and callbackUrl must be strings.',
      );
    }
    const body = raw as unknown as CoreMcpAuthCompleteInput;
    sendJson(
      res,
      200,
      await service.completeMcpAuth(
        decodeSegment(mcpAuthCompleteMatch[1]),
        body.attemptId,
        body.callbackUrl,
      ),
    );
    return true;
  }

  const mcpAuthCancelMatch =
    /^\/v1\/cli\/extensions\/mcp\/servers\/([^/]+)\/auth\/cancel$/u.exec(
      pathname,
    );
  if (method === 'POST' && mcpAuthCancelMatch) {
    const raw = await readJsonBody(req);
    if (!isPlainRecord(raw) || typeof raw.attemptId !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'attemptId must be a string.',
      );
    }
    const body = raw as unknown as CoreMcpAuthCancelInput;
    sendJson(
      res,
      200,
      await service.cancelMcpAuth(
        decodeSegment(mcpAuthCancelMatch[1]),
        body.attemptId,
      ),
    );
    return true;
  }

  const mcpClientSecretMatch =
    /^\/v1\/cli\/extensions\/mcp\/servers\/([^/]+)\/auth\/client-secret$/u.exec(
      pathname,
    );
  if (method === 'PUT' && mcpClientSecretMatch) {
    const raw = await readJsonBody(req);
    if (
      !isPlainRecord(raw) ||
      (raw.secret !== null && typeof raw.secret !== 'string')
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'secret must be a string or null.',
      );
    }
    const body = raw as unknown as CoreMcpClientSecretInput;
    sendJson(
      res,
      200,
      await service.setMcpClientSecret(
        decodeSegment(mcpClientSecretMatch[1]),
        body.secret,
      ),
    );
    return true;
  }

  const mcpAuthMatch =
    /^\/v1\/cli\/extensions\/mcp\/servers\/([^/]+)\/auth$/u.exec(pathname);
  if (mcpAuthMatch) {
    const serverId = decodeSegment(mcpAuthMatch[1]);
    if (method === 'GET') {
      sendJson(res, 200, await service.getMcpAuth(serverId));
      return true;
    }
    if (method === 'DELETE') {
      sendJson(res, 200, await service.clearMcpAuth(serverId));
      return true;
    }
  }

  const mcpServerMatch = /^\/v1\/cli\/extensions\/mcp\/servers\/([^/]+)$/u.exec(
    pathname,
  );
  if (mcpServerMatch) {
    const serverId = decodeSegment(mcpServerMatch[1]);
    if (method === 'GET') {
      sendJson(res, 200, await service.getMcpServer(serverId));
      return true;
    }
    if (method === 'PUT') {
      const body = validateUpdateMcpInput(await readJsonBody(req));
      sendJson(res, 200, await service.updateMcpServer(serverId, body));
      return true;
    }
    if (method === 'DELETE') {
      await service.deleteMcpServer(serverId);
      sendNoContent(res);
      return true;
    }
  }

  // --- MCP Session Override ---
  const mcpSessionMatch =
    /^\/v1\/cli\/extensions\/mcp\/sessions\/([^/]+)$/u.exec(pathname);
  if (mcpSessionMatch) {
    const convId = decodeSegment(mcpSessionMatch[1]);
    if (method === 'GET') {
      sendJson(res, 200, await service.getSessionMcp(convId));
      return true;
    }
    if (method === 'PUT') {
      const body = validateSessionMcpOverride(await readJsonBody(req));
      sendJson(res, 200, await service.setSessionMcp(convId, body));
      return true;
    }
  }

  // --- Plugins & MiniApps ---
  if (
    method === 'GET' &&
    pathname === '/v1/cli/extensions/plugins/marketplace'
  ) {
    const q = url.searchParams.get('q') ?? undefined;
    sendJson(res, 200, await service.listMarketplacePlugins(q));
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cli/extensions/plugins/local') {
    const q = url.searchParams.get('q') ?? undefined;
    sendJson(res, 200, await service.listLocalPlugins(q));
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cli/extensions/plugins/installed') {
    sendJson(res, 200, await service.listInstalledPlugins());
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/extensions/plugins/install') {
    const body = validatePluginInstallInput(await readJsonBody(req));
    sendJson(res, 200, await service.installPlugin(body));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/extensions/plugins/refresh') {
    sendJson(res, 200, await service.refreshPlugins());
    return true;
  }

  const pluginEnabledMatch =
    /^\/v1\/cli\/extensions\/plugins\/([^/]+)\/enabled$/u.exec(pathname);
  if (method === 'PUT' && pluginEnabledMatch) {
    const body = validateSetEnabledInput(await readJsonBody(req));
    sendJson(
      res,
      200,
      await service.setPluginEnabled(
        decodeSegment(pluginEnabledMatch[1]),
        body.enabled,
      ),
    );
    return true;
  }

  const pluginItemMatch = /^\/v1\/cli\/extensions\/plugins\/([^/]+)$/u.exec(
    pathname,
  );
  if (method === 'DELETE' && pluginItemMatch) {
    await service.uninstallPlugin(decodeSegment(pluginItemMatch[1]));
    sendNoContent(res);
    return true;
  }

  // --- Skills & SkillHub ---
  if (method === 'GET' && pathname === '/v1/cli/extensions/skills') {
    const conversationId = url.searchParams.get('conversationId') ?? undefined;
    sendJson(res, 200, await service.listSkills(conversationId));
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cli/extensions/skills/hub') {
    const q = url.searchParams.get('q') ?? undefined;
    sendJson(res, 200, await service.listSkillHub(q));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/extensions/skills/preview') {
    const body = validateSkillPreviewInput(await readJsonBody(req));
    sendJson(res, 200, await service.previewSkill(body));
    return true;
  }

  if (method === 'POST' && pathname === '/v1/cli/extensions/skills/install') {
    const raw = await readJsonBody(req);
    if (
      !isPlainRecord(raw) ||
      typeof raw.previewId !== 'string' ||
      !raw.previewId.trim()
    ) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'previewId must be a non-empty string.',
      );
    }
    const body = raw as unknown as CoreSkillInstallInput;
    sendJson(res, 200, await service.installSkill(body.previewId));
    return true;
  }

  const skillEnabledMatch =
    /^\/v1\/cli\/extensions\/skills\/([^/]+)\/enabled$/u.exec(pathname);
  if (method === 'PUT' && skillEnabledMatch) {
    const body = validateSetEnabledInput(await readJsonBody(req));
    sendJson(
      res,
      200,
      await service.setSkillEnabled(
        decodeSegment(skillEnabledMatch[1]),
        body.enabled,
      ),
    );
    return true;
  }

  return false;
}
