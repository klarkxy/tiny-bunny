import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { InstalledPluginSource } from '@mavis/protocol/local';
import type {
  CoreMcpAuthStartResponse,
  CoreMcpServerEditMeta,
} from '@tiny-bunny/core-contract';
import type {
  CliInstalledPlugin,
  CliMcpAuthAttempt,
  CliMcpProbeResult,
  CliMcpServer,
  CliMcpSessionOverride,
  CliPluginListing,
  CliSkill,
  CliSkillHubCatalog,
  CliSkillPreview,
  CliSlashCommand,
  Settings,
} from '@tiny-bunny/shared-contract';
import { assertSafeIsolatedDataDir } from './data-dir.js';
import {
  createPinnedSkillLookup,
  createSafeRemoteSkillFetch,
  defaultRemoteSkillDnsLookup,
  isPrivateOrDisallowedHost,
  mapWrappedRemoteSkillUrlError,
  REMOTE_SKILL_URL_MESSAGES,
  type ResolvedSkillHostAddress,
  validateRemoteSkillUrl,
} from './server/cli-extensions-service.js';
import { type RunningCoreServer, startCoreServer } from './server/index.js';
import { createDefaultRemoteSkillDnsLookup } from './server/remote-skill-url.js';
import { HttpError } from './server/validation.js';

interface VerifyCliOptions {
  readonly dataDir?: string;
  readonly keepDataDir: boolean;
}

function parseVerifyArgs(argv: readonly string[]): VerifyCliOptions {
  let dataDir: string | undefined;
  let keepDataDir = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      const next = argv[i + 1];
      if (!next) throw new Error('--data-dir requires a path value.');
      dataDir = next;
      i += 1;
    } else if (arg?.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--keep-data-dir') {
      keepDataDir = true;
    }
  }
  return { dataDir, keepDataDir };
}

function resolveVerifyWorkspace(explicitDataDir?: string): {
  readonly runRoot: string;
  readonly dataDir: string;
  readonly scratchDir: string;
} {
  const baseRoot =
    explicitDataDir?.trim() ||
    process.env.TINY_BUNNY_DATA_DIR?.trim() ||
    process.env.MINIMAX_DATA_DIR?.trim() ||
    (process.platform === 'win32' && existsSync('H:\\')
      ? 'H:\\Temp\\tiny-bunny-dev\\p1-extensions-verify'
      : path.join(os.tmpdir(), 'tiny-bunny-dev', 'p1-extensions-verify'));
  // Validate isolation BEFORE any filesystem creation or writes so `~/.minimax` is never touched.
  assertSafeIsolatedDataDir(baseRoot);
  mkdirSync(baseRoot, { recursive: true });
  const runRoot = mkdtempSync(path.join(baseRoot, 'p1-extensions-run-'));
  const dataDir = path.join(runRoot, 'data');
  const scratchDir = path.join(runRoot, 'scratch');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  return { runRoot, dataDir, scratchDir };
}

interface HttpResult {
  readonly status: number;
  readonly body: string;
  json<T>(): T;
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: {
          Host: `127.0.0.1:${options.port}`,
          ...(options.body !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(
                  Buffer.byteLength(options.body, 'utf8'),
                ),
              }
            : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body: text,
            json<T>() {
              return JSON.parse(text) as T;
            },
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function authHeaders(ownerToken: string, port: number): Record<string, string> {
  return {
    Authorization: `Bearer ${ownerToken}`,
    Origin: `http://127.0.0.1:${port}`,
  };
}

async function runP1ExtensionsVerify(
  cliOptions: VerifyCliOptions,
): Promise<void> {
  const checks: string[] = [];
  const pass = (label: string): void => {
    checks.push(label);
    console.log(`[PASS] ${label}`);
  };

  const homeMinimaxDir = path.join(os.homedir(), '.minimax');
  const homeMinimaxBefore = existsSync(homeMinimaxDir)
    ? statSync(homeMinimaxDir).mtimeMs
    : null;

  const { runRoot, dataDir, scratchDir } = resolveVerifyWorkspace(
    cliOptions.dataDir,
  );
  let server1: RunningCoreServer | undefined;
  let server2: RunningCoreServer | undefined;

  try {
    // Seed a real user skill before boot so Skills classification & builtin protection run live.
    const userSkillDir = path.join(dataDir, 'skills', 'p1d-user-skill');
    mkdirSync(userSkillDir, { recursive: true });
    writeFileSync(
      path.join(userSkillDir, 'SKILL.md'),
      [
        '---',
        'name: p1d-user-skill',
        'description: Custom user verification skill for P1-D',
        '---',
        '# P1-D User Skill',
        'Use this skill for verification.',
        '',
      ].join('\n'),
      'utf8',
    );

    server1 = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });

    const liveHost = server1.engine.getLiveRuntimeHost();
    assert.ok(liveHost, 'Live runtime host must start for P1-D verification');

    // 1. MCP CRUD, strict validation, non-user 403, secret non-echo & partial secret preservation
    const badTransportRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'bad-srv',
        transport: 'ftp',
        url: 'https://example.com',
      }),
    });
    assert.equal(badTransportRes.status, 400);

    const badUrlRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'bad-url',
        transport: 'http',
        url: 'file:///etc/passwd',
      }),
    });
    assert.equal(badUrlRes.status, 400);

    const crossFieldRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'bad-cross',
        transport: 'stdio',
        command: 'node',
        url: 'https://example.com',
      }),
    });
    assert.equal(crossFieldRes.status, 400);

    const createStdioRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'local-tool',
        transport: 'stdio',
        command: 'node',
        args: ['-v'],
        env: { API_TOKEN: 'super-secret-1', KEEP_ME: 'keep-val-2' },
        timeoutMs: 15_000,
        enabled: true,
      }),
    });
    assert.equal(createStdioRes.status, 200, createStdioRes.body);
    assert.ok(
      !createStdioRes.body.includes('super-secret-1') &&
        !createStdioRes.body.includes('keep-val-2'),
      'Create MCP response must NEVER echo env secrets',
    );
    const createdStdio = createStdioRes.json<CliMcpServer>();
    assert.equal(createdStdio.id, 'local-tool');
    assert.equal(createdStdio.origin, 'user');
    assert.equal(createdStdio.editable, true);
    assert.equal(createdStdio.transport, 'stdio');
    assert.equal(createdStdio.timeoutMs, 15_000);

    const createRemoteRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'remote-api',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/rpc',
        headers: {
          Authorization: 'Bearer tok-secret-1',
          'X-Org': 'acme-secret',
        },
        timeoutMs: 20_000,
        enabled: true,
      }),
    });
    assert.equal(createRemoteRes.status, 200, createRemoteRes.body);
    assert.ok(
      !createRemoteRes.body.includes('tok-secret-1') &&
        !createRemoteRes.body.includes('acme-secret'),
      'Create remote MCP response must NEVER echo header secrets',
    );

    // Check list & Main-only edit-meta never echo secret values
    const listMcpRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(listMcpRes.status, 200);
    assert.ok(
      !listMcpRes.body.includes('super-secret-1') &&
        !listMcpRes.body.includes('keep-val-2') &&
        !listMcpRes.body.includes('tok-secret-1'),
      'List MCP response must NEVER leak env/header secrets',
    );
    const mcpServers = listMcpRes.json<CliMcpServer[]>();
    assert.ok(
      mcpServers.some((s) => s.id === 'local-tool' && s.origin === 'user'),
    );
    assert.ok(
      mcpServers.some((s) => s.id === 'remote-api' && s.origin === 'user'),
    );

    const editMetaRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/extensions/mcp/servers/local-tool/edit-meta',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(editMetaRes.status, 200);
    assert.ok(
      !editMetaRes.body.includes('super-secret-1') &&
        !editMetaRes.body.includes('keep-val-2'),
    );
    const editMeta = editMetaRes.json<CoreMcpServerEditMeta>();
    assert.deepEqual(editMeta.envKeys, ['API_TOKEN', 'KEEP_ME']);

    // Partial env update preserves untouched `KEEP_ME` while rotating `API_TOKEN`
    const updateStdioRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/servers/local-tool',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        timeoutMs: 25_000,
        env: { API_TOKEN: 'rotated-secret-2' },
      }),
    });
    assert.equal(updateStdioRes.status, 200, updateStdioRes.body);
    assert.equal(updateStdioRes.json<CliMcpServer>().timeoutMs, 25_000);

    // Partial header removal preserves untouched `Authorization`
    const updateRemoteRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/servers/remote-api',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        removeHeaderKeys: ['X-Org'],
      }),
    });
    assert.equal(updateRemoteRes.status, 200, updateRemoteRes.body);

    // Regression (#1 CRITICAL): switching remote transport (streamable-http -> sse) MUST preserve existing headers & timeoutMs
    const switchRemoteTransportRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/servers/remote-api',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        transport: 'sse',
      }),
    });
    assert.equal(
      switchRemoteTransportRes.status,
      200,
      switchRemoteTransportRes.body,
    );
    assert.equal(
      switchRemoteTransportRes.json<CliMcpServer>().transport,
      'sse',
    );
    assert.equal(
      switchRemoteTransportRes.json<CliMcpServer>().timeoutMs,
      20_000,
    );

    const rawMcpJson = JSON.parse(
      readFileSync(path.join(dataDir, 'mcp.json'), 'utf8'),
    ) as {
      mcpServers?: Record<
        string,
        {
          env?: Record<string, string>;
          headers?: Record<string, string>;
          url?: string;
        }
      >;
    };
    const storedLocal = rawMcpJson.mcpServers?.['local-tool'];
    assert.equal(storedLocal?.env?.API_TOKEN, 'rotated-secret-2');
    assert.equal(
      storedLocal?.env?.KEEP_ME,
      'keep-val-2',
      'Unmodified env keys MUST be preserved across partial update',
    );
    const storedRemote = rawMcpJson.mcpServers?.['remote-api'];
    assert.equal(
      storedRemote?.headers?.Authorization,
      'Bearer tok-secret-1',
      'Unmodified header keys MUST be preserved across partial removal AND remote transport switch',
    );
    assert.equal(storedRemote?.headers?.['X-Org'], undefined);
    assert.equal(storedRemote?.url, 'https://mcp.example.com/rpc');

    // Regression (#9): reserved origin prefix in user server name MUST be rejected
    const reservedPrefixRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'project:proj-srv',
        transport: 'http',
        url: 'https://shadow.example.com',
      }),
    });
    assert.equal(
      reservedPrefixRes.status,
      400,
      'Reserved origin prefix must be rejected for user MCP server',
    );

    // Toggle enabled & delete a temporary server
    const createTempRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'temp-srv',
        transport: 'sse',
        url: 'https://sse.example.com/events',
      }),
    });
    assert.equal(createTempRes.status, 200);
    const disableTempRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/servers/temp-srv/enabled',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableTempRes.status, 200);
    assert.equal(disableTempRes.json<CliMcpServer>().enabled, false);

    const deleteTempRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: '/v1/cli/extensions/mcp/servers/temp-srv',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(deleteTempRes.status, 204);

    // Non-user server (builtin) MUST reject update/toggle/delete/edit-meta with 403
    const origListMcpCaps = liveHost.cliService.listMcpServers.bind(
      liveHost.cliService,
    );
    liveHost.cliService.listMcpServers = (async () => ({
      servers: [
        {
          name: 'builtin-matrix',
          sourceKind: 'builtin',
          managed: true,
          transport: 'stdio',
          enabled: true,
          status: 'available',
          available: true,
          tools: [{ name: 'web_search', description: 'Search the web' }],
        },
        {
          name: 'proj-srv',
          sourceKind: 'configured',
          sourceScope: 'project',
          managed: false,
          transport: 'http',
          enabled: true,
          status: 'configured',
          available: false,
          tools: [],
        },
      ],
    })) as unknown as typeof liveHost.cliService.listMcpServers;

    const builtinEditRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/servers/builtin:builtin-matrix/enabled',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(
      builtinEditRes.status,
      403,
      'Builtin MCP server must reject modification with 403',
    );

    const projDeleteRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: '/v1/cli/extensions/mcp/servers/project:proj-srv',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(
      projDeleteRes.status,
      403,
      'Project MCP server must reject deletion with 403',
    );

    // Regression (#11): bare name must NEVER cross-match builtin/project server by name fallback
    const bareCrossOriginProbe = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers/builtin-matrix/probe',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(
      bareCrossOriginProbe.status,
      404,
      'Bare server name must return 404 and never cross-match builtin:builtin-matrix',
    );
    pass(
      'MCP CRUD, strict validation, non-user 403 guard & secret preservation verified',
    );

    // 2. MCP session override & honest probe
    const hiddenSessionReject = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/miniapp:secret-app',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'replace', serverIds: ['local-tool'] }),
    });
    assert.equal(
      hiddenSessionReject.status,
      403,
      'MiniApp hidden session must be rejected on MCP session override',
    );

    const unknownServerReject = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/bunny',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'replace', serverIds: ['does-not-exist'] }),
    });
    assert.equal(unknownServerReject.status, 400);

    const setSessMcpRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/bunny',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        kind: 'replace',
        serverIds: ['local-tool', 'local-tool', 'remote-api'],
      }),
    });
    assert.equal(setSessMcpRes.status, 200, setSessMcpRes.body);
    assert.deepEqual(setSessMcpRes.json<CliMcpSessionOverride>(), {
      kind: 'replace',
      serverIds: ['local-tool', 'remote-api'],
    });

    const getSessMcpRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/extensions/mcp/sessions/bunny',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(getSessMcpRes.status, 200);
    assert.deepEqual(getSessMcpRes.json<CliMcpSessionOverride>(), {
      kind: 'replace',
      serverIds: ['local-tool', 'remote-api'],
    });

    // Regression (#13): deleting a server referenced in a session's `replace` override prunes stale ID
    const createPruneSrv = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'prune-me',
        transport: 'http',
        url: 'https://prune.example.com/mcp',
      }),
    });
    assert.equal(createPruneSrv.status, 200);
    const setWithPrune = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/bunny',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        kind: 'replace',
        serverIds: ['prune-me', 'local-tool'],
      }),
    });
    assert.equal(setWithPrune.status, 200);
    const delPruneSrv = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: '/v1/cli/extensions/mcp/servers/prune-me',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(delPruneSrv.status, 204);
    const afterPruneOverride = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/extensions/mcp/sessions/bunny',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliMcpSessionOverride>();
    assert.deepEqual(
      afterPruneOverride,
      { kind: 'replace', serverIds: ['local-tool'] },
      'Deleting a user MCP server must prune its ID from persisted session overrides',
    );

    // Regression (#10): globally disabled user server must stay `enabled: false` in session override
    await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/servers/local-tool/enabled',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: false }),
    });
    const origCfgSessionMcp =
      liveHost.cliService.configureSessionMcpServers.bind(liveHost.cliService);
    let observedSessionEnabled: boolean | undefined;
    liveHost.cliService.configureSessionMcpServers = (async (req) => {
      const target = req.servers.find((s) => s.name === 'local-tool');
      observedSessionEnabled = target?.config.enabled;
      return origCfgSessionMcp(req);
    }) as typeof liveHost.cliService.configureSessionMcpServers;
    await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/bunny',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'replace', serverIds: ['local-tool'] }),
    });
    assert.equal(
      observedSessionEnabled,
      false,
      'Session MCP override must respect global disabled state instead of hardcoding enabled: true',
    );
    liveHost.cliService.configureSessionMcpServers = origCfgSessionMcp;
    await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/servers/local-tool/enabled',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: true }),
    });

    const clearSessMcpRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/bunny',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'inherit' }),
    });
    assert.equal(clearSessMcpRes.status, 200);
    assert.deepEqual(clearSessMcpRes.json<CliMcpSessionOverride>(), {
      kind: 'inherit',
    });

    // Honest probe checks
    const probeStdio = (
      await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/local-tool/probe',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliMcpProbeResult>();
    assert.equal(
      probeStdio.state,
      'unavailable',
      'stdio server without live bridge must NOT fake connected',
    );

    const probeBuiltinWithTools = (
      await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/builtin:builtin-matrix/probe',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliMcpProbeResult>();
    assert.deepEqual(probeBuiltinWithTools, {
      state: 'connected',
      toolNames: ['web_search'],
    });

    const origTestAuth = liveHost.cliService.testMcpAuthTarget.bind(
      liveHost.cliService,
    );
    liveHost.cliService.testMcpAuthTarget = (async () => ({
      state: {
        target: { kind: 'user', serverName: 'remote-api' },
        authState: 'needs_auth' as const,
      },
      errorCode: 'MCP_AUTH_REQUIRED',
    })) as typeof liveHost.cliService.testMcpAuthTarget;
    const probeRemoteAuthReq = (
      await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/remote-api/probe',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliMcpProbeResult>();
    assert.equal(probeRemoteAuthReq.state, 'failed');

    liveHost.cliService.testMcpAuthTarget = (async () => ({
      state: {
        target: { kind: 'user', serverName: 'remote-api' },
        authState: 'authorized' as const,
      },
    })) as typeof liveHost.cliService.testMcpAuthTarget;
    const probeRemoteOkNoTools = (
      await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/remote-api/probe',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliMcpProbeResult>();
    assert.equal(
      probeRemoteOkNoTools.state,
      'unavailable',
      'Remote server with auth OK but no live tool list must honestly return unavailable, never fake tools:[] connected',
    );
    liveHost.cliService.testMcpAuthTarget = origTestAuth;
    pass(
      'MCP session override (dedupe, hidden rejection) & honest probe verified',
    );

    // 3. MCP OAuth lifecycle & official plugin rejection
    const origStartAuth = liveHost.cliService.startMcpAuth.bind(
      liveHost.cliService,
    );
    const origCompleteAuth = liveHost.cliService.completeMcpAuth.bind(
      liveHost.cliService,
    );
    const origCancelAuth = liveHost.cliService.cancelMcpAuth.bind(
      liveHost.cliService,
    );
    const origClearAuth = liveHost.cliService.clearMcpAuth.bind(
      liveHost.cliService,
    );
    const origSetSecret = liveHost.cliService.setMcpUserClientSecret.bind(
      liveHost.cliService,
    );
    const origListAuthStates = liveHost.cliService.listMcpAuthStates.bind(
      liveHost.cliService,
    );
    const origListInstalledForOAuth =
      liveHost.cliService.listInstalledPlugins.bind(liveHost.cliService);

    let mockRemoteAuthState: 'needs_auth' | 'authorizing' | 'authorized' =
      'needs_auth';
    liveHost.cliService.listMcpAuthStates = (async () => ({
      states: [
        {
          target: { kind: 'user', serverName: 'remote-api' },
          authState: mockRemoteAuthState,
        },
        {
          target: {
            kind: 'plugin',
            serverName: 'official-srv',
            pluginName: 'official-suite',
            pluginMarketplace: 'official',
            pluginSource: 'official',
          },
          authState: 'not_required',
        },
      ],
    })) as unknown as typeof liveHost.cliService.listMcpAuthStates;
    liveHost.cliService.startMcpAuth = (async () => {
      mockRemoteAuthState = 'authorizing';
      return {
        status: 'pending' as const,
        attemptId: 'mcp-att-1',
        authUrl: 'https://auth.example.com/authorize?client_id=test',
        requiresConfirmation: true,
        confirmation: {
          sourceLabel: 'mcp.json',
          serverOrigin: 'https://mcp.example.com',
          issuer: 'https://auth.example.com',
          clientId: 'test',
        },
      };
    }) as typeof liveHost.cliService.startMcpAuth;
    liveHost.cliService.cancelMcpAuth = (async () => {
      mockRemoteAuthState = 'needs_auth';
      return true;
    }) as typeof liveHost.cliService.cancelMcpAuth;
    liveHost.cliService.completeMcpAuth = (async () => {
      mockRemoteAuthState = 'authorized';
      return {
        state: {
          target: { kind: 'user', serverName: 'remote-api' },
          authState: 'authorized' as const,
        },
      };
    }) as typeof liveHost.cliService.completeMcpAuth;
    liveHost.cliService.clearMcpAuth = (async () => {
      mockRemoteAuthState = 'needs_auth';
      return {
        state: {
          target: { kind: 'user', serverName: 'remote-api' },
          authState: 'needs_auth' as const,
        },
        revoked: true,
      };
    }) as typeof liveHost.cliService.clearMcpAuth;
    liveHost.cliService.setMcpUserClientSecret = (async (
      _s: string,
      secret: string | undefined,
    ) => Boolean(secret)) as typeof liveHost.cliService.setMcpUserClientSecret;

    const authStartRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers/remote-api/auth/start',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({}),
    });
    assert.equal(authStartRes.status, 200);
    const authStarted = authStartRes.json<CoreMcpAuthStartResponse>();
    assert.equal(authStarted.attempt.state, 'authorizing');
    assert.equal(authStarted.attempt.attemptId, 'mcp-att-1');
    assert.equal(
      authStarted.launch?.authUrl,
      'https://auth.example.com/authorize?client_id=test',
    );

    // Regression (3f861ae959fe): transient listMcpAuthStates failure in GET /auth must preserve active attempt for cancel
    const curListAuthStates = liveHost.cliService.listMcpAuthStates;
    liveHost.cliService.listMcpAuthStates = (async () => {
      throw new Error('transient auth state lookup timeout');
    }) as typeof liveHost.cliService.listMcpAuthStates;
    const transientAuthGetRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/extensions/mcp/servers/remote-api/auth',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.ok(
      transientAuthGetRes.status >= 500,
      'Transient auth state query error must propagate instead of silently wiping attempt',
    );
    liveHost.cliService.listMcpAuthStates = curListAuthStates;

    const authCancelRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers/remote-api/auth/cancel',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ attemptId: 'mcp-att-1' }),
    });
    assert.equal(authCancelRes.status, 200);
    assert.equal(
      authCancelRes.json<CliMcpAuthAttempt>().state,
      'not-connected',
    );

    await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers/remote-api/auth/start',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({}),
    });
    const authCompleteRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers/remote-api/auth/complete',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        attemptId: 'mcp-att-1',
        callbackUrl: 'http://127.0.0.1:43210/callback?code=ok&state=xyz',
      }),
    });
    assert.equal(authCompleteRes.status, 200);
    assert.equal(authCompleteRes.json<CliMcpAuthAttempt>().state, 'connected');

    const authClearRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: '/v1/cli/extensions/mcp/servers/remote-api/auth',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(authClearRes.status, 200);
    assert.equal(authClearRes.json<CliMcpAuthAttempt>().state, 'not-connected');

    const secretSetRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/servers/remote-api/auth/client-secret',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ secret: 'oauth-client-secret-xyz' }),
    });
    assert.equal(secretSetRes.status, 200);
    assert.deepEqual(secretSetRes.json<{ configured: boolean }>(), {
      configured: true,
    });

    // Official plugin MUST be `not-required` and reject user OAuth start with 403
    const officialAuthGet = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/extensions/mcp/servers/plugin:official-suite:official-srv/auth',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliMcpAuthAttempt>();
    assert.equal(officialAuthGet.state, 'not-required');

    const officialAuthStart = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers/plugin:official-suite:official-srv/auth/start',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({}),
    });
    assert.equal(
      officialAuthStart.status,
      403,
      'Official plugin must NOT use user OAuth',
    );

    liveHost.cliService.startMcpAuth = origStartAuth;
    liveHost.cliService.completeMcpAuth = origCompleteAuth;
    liveHost.cliService.cancelMcpAuth = origCancelAuth;
    liveHost.cliService.clearMcpAuth = origClearAuth;
    liveHost.cliService.setMcpUserClientSecret = origSetSecret;
    liveHost.cliService.listMcpAuthStates = origListAuthStates;
    liveHost.cliService.listMcpServers = origListMcpCaps;
    liveHost.cliService.listInstalledPlugins = origListInstalledForOAuth;
    pass(
      'MCP OAuth lifecycle (start/cancel/complete/clear/client-secret) & official plugin rejection verified',
    );

    // 4. Plugins & MiniApp: local directory security, install, real enable/disable, Settings connections sync, uninstall & refresh
    const validLocalPluginSrc = path.join(scratchDir, 'demo-miniapp-pkg');
    mkdirSync(path.join(validLocalPluginSrc, '.minimax-plugin'), {
      recursive: true,
    });
    mkdirSync(path.join(validLocalPluginSrc, 'miniapp'), { recursive: true });
    mkdirSync(path.join(validLocalPluginSrc, 'skills', 'demo-helper'), {
      recursive: true,
    });
    writeFileSync(
      path.join(validLocalPluginSrc, '.minimax-plugin', 'plugin.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          name: 'p1d-demo-plugin',
          displayName: 'P1D Demo MiniApp',
          version: '1.0.0',
          description: 'Local test plugin with MiniApp manifest',
          author: 'TinyBunnyVerify',
          icon: 'icon.png',
          category: 'Productivity',
          exampleQueries: ['run demo plugin'],
          apps: [],
          mcpServers: [],
          skills: ['skills/demo-helper/SKILL.md'],
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      path.join(validLocalPluginSrc, 'icon.png'),
      Buffer.from('89504e470d0a1a0a', 'hex'),
    );
    writeFileSync(
      path.join(validLocalPluginSrc, 'skills', 'demo-helper', 'SKILL.md'),
      '---\nname: demo-helper\ndescription: Plugin bundled helper skill\n---\n# Demo Helper\n',
      'utf8',
    );
    writeFileSync(
      path.join(validLocalPluginSrc, 'miniapp', 'miniapp.json'),
      JSON.stringify({ name: 'p1d-demo-plugin', entry: 'index.html' }, null, 2),
      'utf8',
    );
    writeFileSync(
      path.join(validLocalPluginSrc, 'miniapp', 'index.html'),
      '<h1>Demo</h1>',
      'utf8',
    );

    // Reject importing inside dataDir (403)
    const insideDataDirPlugin = path.join(dataDir, 'sneaky-plugin');
    mkdirSync(path.join(insideDataDirPlugin, '.minimax-plugin'), {
      recursive: true,
    });
    writeFileSync(
      path.join(insideDataDirPlugin, '.minimax-plugin', 'plugin.json'),
      JSON.stringify({ name: 'sneaky-plugin' }),
      'utf8',
    );
    const insideReject = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/plugins/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        source: 'local',
        localDirectoryPath: insideDataDirPlugin,
      }),
    });
    assert.equal(
      insideReject.status,
      403,
      'Importing plugin from inside dataDir must be rejected',
    );

    // Reject importing directory without manifest (400)
    const emptyDir = path.join(scratchDir, 'no-manifest-dir');
    mkdirSync(emptyDir, { recursive: true });
    const noManifestReject = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/plugins/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ source: 'local', localDirectoryPath: emptyDir }),
    });
    assert.equal(noManifestReject.status, 400);

    // Reject directory containing symlink (best-effort create file symlink; skip only if OS denies symlink privilege)
    const symlinkDir = path.join(scratchDir, 'symlink-plugin');
    mkdirSync(path.join(symlinkDir, '.minimax-plugin'), { recursive: true });
    writeFileSync(
      path.join(symlinkDir, '.minimax-plugin', 'plugin.json'),
      JSON.stringify({ name: 'symlink-plugin' }),
      'utf8',
    );
    let createdSymlink = false;
    try {
      const targetSecret = path.join(scratchDir, 'outside-secret.txt');
      writeFileSync(targetSecret, 'secret', 'utf8');
      symlinkSync(targetSecret, path.join(symlinkDir, 'leak.txt'), 'file');
      createdSymlink = true;
    } catch {
      try {
        symlinkSync(emptyDir, path.join(symlinkDir, 'leak-dir'), 'junction');
        createdSymlink = true;
      } catch {
        createdSymlink = false;
      }
    }
    if (createdSymlink) {
      const symlinkReject = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/plugins/install',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({
          source: 'local',
          localDirectoryPath: symlinkDir,
        }),
      });
      assert.equal(
        symlinkReject.status,
        400,
        'Plugin package containing symlink/junction must be rejected',
      );
    }

    // Install valid local plugin directory
    const installLocalRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/plugins/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        source: 'local',
        localDirectoryPath: validLocalPluginSrc,
      }),
    });
    assert.equal(installLocalRes.status, 200, installLocalRes.body);
    const installedDemo = installLocalRes.json<CliInstalledPlugin>();
    assert.equal(installedDemo.id, 'p1d-demo-plugin');
    assert.equal(installedDemo.source, 'local');
    assert.equal(installedDemo.hasMiniApp, true);
    assert.ok(
      existsSync(
        path.join(
          dataDir,
          'plugins',
          'p1d-demo-plugin',
          '.minimax-plugin',
          'plugin.json',
        ),
      ),
    );

    // Verify local discovery & installed list
    const localListRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/extensions/plugins/local',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(localListRes.status, 200);
    assert.ok(
      localListRes
        .json<CliPluginListing[]>()
        .some((p) => p.id === 'p1d-demo-plugin'),
    );

    // #49 Single authoritative switch: PUT /v1/settings { kind: 'connection' } MUST reject plugin IDs with 409
    // instead of duplicating toggles or double-writing settings.json.
    const rejectedConnToggleRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        kind: 'connection',
        id: 'p1d-demo-plugin',
        enabled: false,
      }),
    });
    assert.equal(
      rejectedConnToggleRes.status,
      409,
      `Settings connection toggle for runtime plugin must be rejected with 409, got ${rejectedConnToggleRes.status}: ${rejectedConnToggleRes.body}`,
    );

    // Disable via the SINGLE authoritative Extensions API -> verify runtime plugin disabled,
    // read-only Settings projection updated, and settings.json on disk NOT written with plugin state!
    const disableRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/plugins/p1d-demo-plugin/enabled',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200, disableRes.body);
    assert.equal(disableRes.json<CliInstalledPlugin>().state, 'disabled');

    const settingsAfterDisable = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/settings',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<Settings>();
    const connDisabled = settingsAfterDisable.connections.find(
      (c) => c.id === 'p1d-demo-plugin',
    );
    assert.ok(
      connDisabled,
      'Installed plugin must appear in read-only Settings connections projection',
    );
    assert.equal(connDisabled.enabled, false);
    assert.equal(connDisabled.state, 'disconnected');
    assert.equal(
      connDisabled.managedBy,
      'plugin',
      'Projected plugin connection must carry managedBy=plugin ownership hint',
    );

    if (existsSync(server1.engine.settings.settingsPath)) {
      const persistedSettingsJson = JSON.parse(
        readFileSync(server1.engine.settings.settingsPath, 'utf8'),
      ) as { connections?: Array<{ id?: string }> };
      assert.equal(
        (persistedSettingsJson.connections ?? []).some(
          (c) => c.id === 'p1d-demo-plugin',
        ),
        false,
        'Plugin toggle must never double-write plugin entries into settings.json',
      );
    }

    const installedAfterDisable = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/extensions/plugins/installed',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliInstalledPlugin[]>();
    assert.equal(
      installedAfterDisable.find((p) => p.id === 'p1d-demo-plugin')?.state,
      'disabled',
      'Extensions API toggle must genuinely disable the runtime plugin',
    );

    // Re-enable via Extensions API & confirm read-only projection updates cleanly
    const enableRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/plugins/p1d-demo-plugin/enabled',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableRes.status, 200, enableRes.body);
    assert.equal(enableRes.json<CliInstalledPlugin>().state, 'enabled');

    const refreshRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/plugins/refresh',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(refreshRes.status, 200);

    // Marketplace listing stub check
    const origListMarket = liveHost.cliService.listMarketplacePlugins.bind(
      liveHost.cliService,
    );
    liveHost.cliService.listMarketplacePlugins = (async (req: {
      source?: number;
    }) => {
      if (req.source === InstalledPluginSource.OFFICIAL) {
        return {
          plugins: [
            {
              name: 'official-calendar',
              displayName: 'Official Calendar',
              description: 'Manage schedule',
              version: '2.1.0',
              source: InstalledPluginSource.OFFICIAL,
            },
          ],
          hasMore: false,
        };
      }
      return origListMarket(req as never);
    }) as unknown as typeof liveHost.cliService.listMarketplacePlugins;
    const marketRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/extensions/plugins/marketplace',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(marketRes.status, 200);
    assert.equal(
      marketRes.json<CliPluginListing[]>()[0]?.id,
      'official-calendar',
    );
    liveHost.cliService.listMarketplacePlugins = origListMarket;

    // Uninstall local plugin -> removed from installed, Settings connections AND launchable board (#3)
    const uninstallRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: '/v1/cli/extensions/plugins/p1d-demo-plugin',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(uninstallRes.status, 204);
    const settingsAfterUninstall = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/settings',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<Settings>();
    assert.ok(
      !settingsAfterUninstall.connections.some(
        (c) => c.id === 'p1d-demo-plugin',
      ),
      'Uninstalled plugin must be removed from Settings connections',
    );
    const miniappsAfterUninstall = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/miniapps',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<Array<{ id: string }>>();
    assert.ok(
      !miniappsAfterUninstall.some((a) => a.id === 'p1d-demo-plugin'),
      'Uninstalled MiniApp must be removed from launchable board list',
    );

    // Regression (#19 + 06fbb0550158): failed local import refresh AFTER copy must roll back created plugin dir
    const origRefreshPlugins = liveHost.cliService.refreshPlugins.bind(
      liveHost.cliService,
    );
    const copiedPluginPath = path.join(dataDir, 'plugins', 'p1d-demo-plugin');
    let failRefreshOnce = true;
    let sawCopiedDirBeforeFailure = false;
    liveHost.cliService.refreshPlugins = (async () => {
      if (failRefreshOnce) {
        failRefreshOnce = false;
        sawCopiedDirBeforeFailure = existsSync(copiedPluginPath);
        throw new Error('simulated refresh failure after copy');
      }
      return origRefreshPlugins();
    }) as typeof liveHost.cliService.refreshPlugins;
    const failedImportRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/plugins/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        source: 'local',
        localDirectoryPath: validLocalPluginSrc,
      }),
    });
    assert.ok(failedImportRes.status >= 400);
    assert.equal(
      failRefreshOnce,
      false,
      'Mocked refreshPlugins failure must actually execute',
    );
    assert.equal(
      sawCopiedDirBeforeFailure,
      true,
      'Local plugin directory must have been copied into place before refreshPlugins threw',
    );
    assert.equal(
      existsSync(copiedPluginPath),
      false,
      'Failed local import must roll back copied plugin directory',
    );
    liveHost.cliService.refreshPlugins = origRefreshPlugins;

    // Regression (91239a75da37): resetting session MCP override to `inherit` must NOT depend on personal MCP list
    const setBeforeInherit = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/bunny',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'replace', serverIds: ['local-tool'] }),
    });
    assert.equal(setBeforeInherit.status, 200);
    const mcpSvc = liveHost.host.apiHost.mcpService;
    const origCreateMavisAdapter = mcpSvc.createMavisAdapter.bind(mcpSvc);
    mcpSvc.createMavisAdapter = ((
      ...args: Parameters<typeof mcpSvc.createMavisAdapter>
    ) => {
      const adapter = origCreateMavisAdapter(...args);
      return {
        ...adapter,
        listServers: async () => {
          throw new Error('simulated personal MCP list error');
        },
      };
    }) as typeof mcpSvc.createMavisAdapter;
    const inheritRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/bunny',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'inherit' }),
    });
    assert.equal(
      inheritRes.status,
      200,
      'Resetting session MCP to inherit must succeed even when personal MCP list fails',
    );
    assert.deepEqual(inheritRes.json<CliMcpSessionOverride>(), {
      kind: 'inherit',
    });
    mcpSvc.createMavisAdapter = origCreateMavisAdapter;
    pass(
      'Plugins & MiniApp (local install guards, rollback, real enable/disable, Settings connections sync, board cleanup, marketplace, refresh & uninstall) verified',
    );

    // 5. Skills classification, builtin protection, SkillHub honest states, previewId single-use & dynamic `/` refresh
    const skillsRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/extensions/skills',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(skillsRes.status, 200);
    assert.ok(
      !skillsRes.body.includes(dataDir) && !skillsRes.body.includes('file://'),
      'Skills list must NEVER leak host filesystem paths or file:// locationUri',
    );
    const skills = skillsRes.json<CliSkill[]>();
    const userSkill = skills.find((s) => s.name === 'p1d-user-skill');
    const builtinSkill = skills.find((s) => s.origin === 'builtin');
    assert.ok(
      userSkill && userSkill.origin === 'user' && userSkill.editable === true,
    );
    assert.ok(
      builtinSkill && builtinSkill.editable === false,
      'Builtin skills must be present and read-only',
    );

    // Builtin skill protection -> 403
    const builtinToggleRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/extensions/skills/${encodeURIComponent(builtinSkill.id)}/enabled`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(
      builtinToggleRes.status,
      403,
      'Builtin skill must reject modification with 403',
    );

    // User skill toggle off & back on
    const disableSkillRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/extensions/skills/${encodeURIComponent(userSkill.id)}/enabled`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableSkillRes.status, 200, disableSkillRes.body);
    assert.equal(disableSkillRes.json<CliSkill>().enabled, false);

    const cmdsWhileDisabled = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/chat/conversations/bunny/commands',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliSlashCommand[]>();
    assert.ok(
      !cmdsWhileDisabled.some((c) => c.name === 'p1d-user-skill'),
      'Disabled user skill should not appear as enabled dynamic slash command',
    );

    const enableSkillRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/extensions/skills/${encodeURIComponent(userSkill.id)}/enabled`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableSkillRes.status, 200);
    assert.equal(enableSkillRes.json<CliSkill>().enabled, true);

    const cmdsAfterEnable = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/chat/conversations/bunny/commands',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliSlashCommand[]>();
    assert.ok(
      cmdsAfterEnable.some(
        (c) => c.name === 'p1d-user-skill' && c.source === 'skill',
      ),
      'Re-enabled user skill must refresh dynamic slash command catalog',
    );

    // SkillHub honest states + preview URL guard + single-use previewId
    const skillSvc = liveHost.host.apiHost.skillService;
    const origListHub = skillSvc.listSkillHub.bind(skillSvc);
    const origPreviewSkill = skillSvc.previewSkill.bind(skillSvc);
    const origInstallSkill = skillSvc.installSkill.bind(skillSvc);

    skillSvc.listSkillHub = (async () => {
      throw new Error('SkillHub service is unreachable');
    }) as typeof skillSvc.listSkillHub;
    const hubUnavail = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/extensions/skills/hub',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliSkillHubCatalog>();
    assert.equal(hubUnavail.state, 'unavailable');

    // Seed a real local skill-hub.json entry so real `skillService.installSkill` writes SKILL.md
    // and refreshes the upstream registry end-to-end without network calls.
    writeFileSync(
      path.join(dataDir, 'skill-hub.json'),
      JSON.stringify(
        {
          skills: [
            {
              id: 901,
              name: 'hub-summarizer',
              display_name: 'Hub Summarizer',
              description: 'Summarize notes cleanly',
              content:
                '---\nname: hub-summarizer\ndescription: Summarize notes cleanly\n---\n# Hub Summarizer\n',
              source_url: 'local-skill-hub://hub-summarizer',
              source_type: 2,
              added: false,
              created_at: Date.now(),
              updated_at: Date.now(),
            },
          ],
          installed: {},
        },
        null,
        2,
      ),
      'utf8',
    );
    skillSvc.listSkillHub = (async () => ({
      skills: [
        {
          id: 901,
          name: 'hub-summarizer',
          display_name: 'Hub Summarizer',
          description: 'Summarize notes cleanly',
          source_url: 'local-skill-hub://hub-summarizer',
          source_type: 2,
          added: false,
        },
      ],
      hasMore: false,
      nextCursor: '',
    })) as unknown as typeof skillSvc.listSkillHub;

    const hubAvail = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/extensions/skills/hub?q=sum',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliSkillHubCatalog>();
    assert.equal(hubAvail.state, 'available');
    if (hubAvail.state === 'available') {
      assert.equal(hubAvail.items[0]?.id, '901');
    }

    // Illegal URLs MUST be rejected with 400
    for (const badUrl of [
      'file:///etc/passwd',
      'C:\\Users\\demo\\skill',
      'http://example.com/skill',
    ]) {
      const badPreviewRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/skills/preview',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({ url: badUrl }),
      });
      assert.equal(
        badPreviewRes.status,
        400,
        `Preview URL "${badUrl}" must be rejected`,
      );
    }

    // Preview from catalogId + real upstream single-use install & exact readback (#23, #24)
    const catPreviewRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/skills/preview',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ catalogId: '901' }),
    });
    assert.equal(catPreviewRes.status, 200);
    const catPreview = catPreviewRes.json<CliSkillPreview>();
    assert.ok(catPreview.previewId.startsWith('skprv-'));

    const installSkillRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/skills/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ previewId: catPreview.previewId }),
    });
    assert.equal(installSkillRes.status, 200, installSkillRes.body);
    const installedHubSkill = installSkillRes.json<CliSkill>();
    assert.ok(
      installedHubSkill.name === 'Hub Summarizer' ||
        installedHubSkill.name === 'hub-summarizer',
    );
    assert.equal(installedHubSkill.origin, 'user');
    assert.equal(installedHubSkill.editable, true);

    // Prove the returned ID is genuinely registered in Core (disable + re-enable succeeds with 200)
    const toggleInstalledHubOff = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/extensions/skills/${encodeURIComponent(installedHubSkill.id)}/enabled`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggleInstalledHubOff.status, 200, toggleInstalledHubOff.body);
    const toggleInstalledHubOn = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/extensions/skills/${encodeURIComponent(installedHubSkill.id)}/enabled`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(toggleInstalledHubOn.status, 200, toggleInstalledHubOn.body);

    // Regression (#24): if installSkill returns an unregistered skill name, MUST fail with 502 instead of fabricating a fake CliSkill
    const catPreviewUnverified = (
      await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/skills/preview',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({ catalogId: '901' }),
      })
    ).json<CliSkillPreview>();
    skillSvc.installSkill = (async () => ({
      ok: true,
      skill: { name: 'ghost-unregistered-skill' },
    })) as typeof skillSvc.installSkill;
    const unverifiedInstallRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/skills/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ previewId: catPreviewUnverified.previewId }),
    });
    assert.equal(
      unverifiedInstallRes.status,
      502,
      'Install must fail with 502 SKILL_INSTALL_UNVERIFIED instead of fabricating an unregistered CliSkill',
    );
    skillSvc.installSkill = origInstallSkill;

    // Reusing the same previewId MUST be rejected with 409
    const replaySkillRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/skills/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ previewId: catPreview.previewId }),
    });
    assert.equal(
      replaySkillRes.status,
      409,
      'Reusing a consumed skill previewId must fail with 409',
    );

    // Remote HTTPS URL preview stub (including #8 public domain starting with `fc`, SSRF hardening & #22 multi-candidate rejection)
    const dnsRecords = new Map<string, readonly ResolvedSkillHostAddress[]>([
      ['fcode.example.org', [{ address: '93.184.216.34', family: 4 }]],
      ['github.com', [{ address: '140.82.113.4', family: 4 }]],
      ['private-v4.example.test', [{ address: '127.0.0.1', family: 4 }]],
      ['metadata-v4.example.test', [{ address: '169.254.169.254', family: 4 }]],
      ['private-v6.example.test', [{ address: '::1', family: 6 }]],
      ['mapped-v6.example.test', [{ address: '::ffff:7f00:1', family: 6 }]],
      [
        'dualstack-private-v6.example.test',
        [
          { address: '93.184.216.34', family: 4 },
          { address: 'fc00::1', family: 6 },
        ],
      ],
      [
        'dualstack-private-v4.example.test',
        [
          { address: '10.0.0.5', family: 4 },
          { address: '2606:4700:10::ac42:9ded', family: 6 },
        ],
      ],
      ['empty.example.test', []],
      ['rebind.example.test', [{ address: '93.184.216.34', family: 4 }]],
      ['cdn.example.org', [{ address: '93.184.216.34', family: 4 }]],
    ]);
    const testDnsLookup = async (
      hostname: string,
    ): Promise<readonly ResolvedSkillHostAddress[]> => {
      const lower = hostname.toLowerCase();
      if (lower === 'timeout.example.test') {
        const err = new Error('DNS lookup timed out') as NodeJS.ErrnoException;
        err.code = 'ETIMEOUT';
        throw err;
      }
      const found = dnsRecords.get(lower);
      if (found !== undefined) return found;
      const err = new Error(
        `getaddrinfo ENOTFOUND ${hostname}`,
      ) as NodeJS.ErrnoException;
      err.code = 'ENOTFOUND';
      throw err;
    };

    server1.engine.cliExtensions.setRemoteSkillDnsLookup(testDnsLookup);
    try {
      // Unit checks on host/IPv6 parser (including zone identifiers, hex/dotted IPv4-mapped, NAT64, ULA, link-local, multicast)
      for (const disallowedHost of [
        '127.0.0.1',
        '10.0.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '192.168.1.1',
        '100.64.0.1',
        '0.0.0.0',
        '::1',
        '::',
        '0:0:0:0:0:0:0:1',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:169.254.169.254',
        '::ffff:a9fe:a9fe',
        '0:0:0:0:0:ffff:7f00:1',
        '::ffff:0:127.0.0.1',
        '::ffff:0:7f00:1',
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        'fe80::1%eth0',
        'ff02::1',
        '64:ff9b::127.0.0.1',
        '64:ff9b::808:808',
        '127.0.0.1::',
        '1.2.3.4::',
        'localhost.',
        'svc.internal.',
      ]) {
        assert.equal(
          isPrivateOrDisallowedHost(disallowedHost),
          true,
          `Host "${disallowedHost}" must be classified as private/disallowed`,
        );
      }
      for (const allowedHost of [
        'fcode.example.org',
        'github.com',
        '93.184.216.34',
        '2606:4700:10::ac42:9ded',
        '::ffff:93.184.216.34',
        '::ffff:5db8:d822',
      ]) {
        assert.equal(
          isPrivateOrDisallowedHost(allowedHost),
          false,
          `Public host "${allowedHost}" must NOT be classified as private/disallowed`,
        );
      }

      // Unit checks on validateRemoteSkillUrl (DNS timeout -> 502, NXDOMAIN/empty -> 400, local test env toggle)
      await assert.rejects(
        () =>
          validateRemoteSkillUrl('https://timeout.example.test/skill.zip', {
            dnsLookup: testDnsLookup,
          }),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 502 &&
          !err.message.includes('timeout.example.test'),
      );
      await assert.rejects(
        () =>
          validateRemoteSkillUrl('https://nxdomain.example.test/skill.zip', {
            dnsLookup: testDnsLookup,
          }),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.code === 'INVALID_SKILL_URL',
      );
      await assert.rejects(
        () =>
          validateRemoteSkillUrl('https://empty.example.test/skill.zip', {
            dnsLookup: testDnsLookup,
          }),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.code === 'INVALID_SKILL_URL',
      );
      const validatedPublic = await validateRemoteSkillUrl(
        'https://fcode.example.org/skills/remote-one',
        {
          dnsLookup: testDnsLookup,
        },
      );
      assert.equal(
        validatedPublic.resolvedAddresses[0]?.address,
        '93.184.216.34',
      );

      // Offline test mode (`TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL=1`) must still allow loopback HTTP
      const prevAllowLocal = process.env.TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL;
      try {
        process.env.TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL = '1';
        const allowedLocal = await validateRemoteSkillUrl(
          'http://127.0.0.1:43210/skill.zip',
          {
            dnsLookup: testDnsLookup,
          },
        );
        assert.equal(allowedLocal.url, 'http://127.0.0.1:43210/skill.zip');
      } finally {
        if (prevAllowLocal === undefined) {
          delete process.env.TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL;
        } else {
          process.env.TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL = prevAllowLocal;
        }
      }

      // Unit checks on createSafeRemoteSkillFetch: manual redirect re-validation & pinned IP delivery
      const hopTargets: Array<{ host: string; pinnedIp: string | undefined }> =
        [];
      const safeFetch = createSafeRemoteSkillFetch({
        getDnsLookup: () => testDnsLookup,
        transport: async (req) => {
          hopTargets.push({
            host: req.url.hostname,
            pinnedIp: req.resolvedAddresses[0]?.address,
          });
          if (req.url.pathname === '/redirect-private-ip') {
            return {
              status: 302,
              statusText: 'Found',
              headers: new Headers({
                location: 'https://[::ffff:a9fe:a9fe]/latest/meta-data/',
              }),
              body: null,
              cancelBody: () => undefined,
            };
          }
          if (req.url.pathname === '/redirect-private-dns') {
            return {
              status: 302,
              statusText: 'Found',
              headers: new Headers({
                location: 'https://private-v4.example.test/secret.zip',
              }),
              body: null,
              cancelBody: () => undefined,
            };
          }
          if (req.url.pathname === '/redirect-public') {
            return {
              status: 302,
              statusText: 'Found',
              headers: new Headers({
                location: 'https://cdn.example.org/skill.zip',
              }),
              body: null,
              cancelBody: () => undefined,
            };
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/plain' }),
            body: null,
            cancelBody: () => undefined,
          };
        },
      });
      await assert.rejects(
        () => safeFetch('https://fcode.example.org/redirect-private-ip'),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.code === 'INVALID_SKILL_URL',
      );
      await assert.rejects(
        () => safeFetch('https://fcode.example.org/redirect-private-dns'),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.code === 'INVALID_SKILL_URL',
      );
      assert.equal(
        hopTargets.length,
        2,
        'Blocked redirect targets must NEVER be contacted by the outbound transport',
      );
      const redirectedPublicRes = await safeFetch(
        'https://fcode.example.org/redirect-public',
      );
      assert.equal(redirectedPublicRes.status, 200);
      assert.deepEqual(hopTargets.slice(-2), [
        { host: 'fcode.example.org', pinnedIp: '93.184.216.34' },
        { host: 'cdn.example.org', pinnedIp: '93.184.216.34' },
      ]);

      // Unit checks on AbortSignal propagation through createSafeRemoteSkillFetch,
      // validateRemoteSkillUrl, and defaultRemoteSkillDnsLookup
      {
        const preAbortedController = new AbortController();
        const preAbortReason = new Error('pre-aborted fetch');
        preAbortedController.abort(preAbortReason);

        let dnsCalls = 0;
        let transportCalls = 0;
        const abortAwareFetch = createSafeRemoteSkillFetch({
          getDnsLookup: () => async () => {
            dnsCalls += 1;
            return [{ address: '93.184.216.34', family: 4 }];
          },
          transport: async () => {
            transportCalls += 1;
            return {
              status: 200,
              statusText: 'OK',
              headers: new Headers(),
              body: null,
              cancelBody: () => undefined,
            };
          },
        });

        await assert.rejects(
          () =>
            abortAwareFetch('https://fcode.example.org/pre-aborted', {
              signal: preAbortedController.signal,
            }),
          (err: unknown) => err === preAbortReason,
        );
        await assert.rejects(
          () =>
            abortAwareFetch(
              new Request('https://fcode.example.org/pre-aborted-req', {
                signal: preAbortedController.signal,
              }),
            ),
          (err: unknown) => err === preAbortReason,
        );
        assert.equal(
          dnsCalls,
          0,
          'Pre-aborted fetch must not invoke DNS lookup',
        );
        assert.equal(
          transportCalls,
          0,
          'Pre-aborted fetch must not invoke outbound transport',
        );

        // Pre-aborted defaultRemoteSkillDnsLookup must reject immediately without querying DNS
        await assert.rejects(
          () =>
            defaultRemoteSkillDnsLookup(
              'fcode.example.org',
              5_000,
              preAbortedController.signal,
            ),
          (err: unknown) => err === preAbortReason,
        );
        await assert.rejects(
          () =>
            defaultRemoteSkillDnsLookup(
              'fcode.example.org',
              undefined,
              preAbortedController.signal,
            ),
          (err: unknown) => err === preAbortReason,
        );
        // Runtime defensive fallback for untyped callers passing (host, null, signal)
        await assert.rejects(
          () =>
            (
              defaultRemoteSkillDnsLookup as unknown as (
                hostname: string,
                timeoutMsOrSignal: unknown,
                signal?: AbortSignal | null,
              ) => Promise<readonly ResolvedSkillHostAddress[]>
            )('fcode.example.org', null, preAbortedController.signal),
          (err: unknown) => err === preAbortReason,
        );

        // In-flight abort on defaultRemoteSkillDnsLookup must reject immediately
        // and clean up both the timeout timer and the abort event listener.
        {
          const inFlightDnsController = new AbortController();
          const inFlightDnsReason = new Error('in-flight default DNS abort');
          const signal = inFlightDnsController.signal;
          const addedAbortListeners: unknown[] = [];
          const removedAbortListeners: unknown[] = [];
          const origAddEventListener = signal.addEventListener.bind(signal);
          const origRemoveEventListener =
            signal.removeEventListener.bind(signal);
          signal.addEventListener = ((
            ...args: Parameters<AbortSignal['addEventListener']>
          ) => {
            const [type, listener] = args;
            if (type === 'abort' && listener) {
              addedAbortListeners.push(listener);
            }
            return origAddEventListener(...args);
          }) as typeof signal.addEventListener;
          signal.removeEventListener = ((
            ...args: Parameters<AbortSignal['removeEventListener']>
          ) => {
            const [type, listener] = args;
            if (type === 'abort' && listener) {
              removedAbortListeners.push(listener);
            }
            return origRemoveEventListener(...args);
          }) as typeof signal.removeEventListener;

          const createdTimers: ReturnType<typeof setTimeout>[] = [];
          const clearedTimers: ReturnType<typeof setTimeout>[] = [];
          let pendingLookupCallback:
            | ((
                err: NodeJS.ErrnoException | null,
                addresses: readonly { address: string; family: number }[],
              ) => void)
            | undefined;
          let lookupCalls = 0;

          const deterministicDnsLookup = createDefaultRemoteSkillDnsLookup({
            lookup: (_hostname, _options, callback) => {
              lookupCalls += 1;
              pendingLookupCallback = callback;
            },
            setTimeout: ((...args: Parameters<typeof setTimeout>) => {
              const handle = globalThis.setTimeout(...args);
              createdTimers.push(handle);
              return handle;
            }) as typeof setTimeout,
            clearTimeout: ((handle?: ReturnType<typeof setTimeout>) => {
              if (handle !== undefined) {
                clearedTimers.push(handle);
              }
              return globalThis.clearTimeout(handle);
            }) as typeof clearTimeout,
          });

          try {
            const inFlightStartMs = Date.now();
            const inFlightLookupPromise = deterministicDnsLookup(
              'in-flight-abort.invalid',
              signal,
            );

            assert.equal(
              lookupCalls,
              1,
              'defaultRemoteSkillDnsLookup must invoke underlying lookup once',
            );
            assert.equal(
              createdTimers.length,
              1,
              'defaultRemoteSkillDnsLookup must register a timeout timer',
            );
            assert.equal(
              addedAbortListeners.length,
              1,
              'defaultRemoteSkillDnsLookup must register an abort listener',
            );

            inFlightDnsController.abort(inFlightDnsReason);
            await assert.rejects(
              () => inFlightLookupPromise,
              (err: unknown) => err === inFlightDnsReason,
            );
            // Late DNS settlement after abort must be safely ignored
            pendingLookupCallback?.(null, [
              { address: '93.184.216.34', family: 4 },
            ]);
            assert.ok(
              Date.now() - inFlightStartMs < 1_000,
              'In-flight defaultRemoteSkillDnsLookup abort must reject immediately',
            );
            const registeredTimer = createdTimers[0];
            assert.ok(
              registeredTimer !== undefined &&
                clearedTimers.includes(registeredTimer),
              'defaultRemoteSkillDnsLookup must clear its timeout timer on in-flight abort',
            );
            assert.deepEqual(
              removedAbortListeners,
              addedAbortListeners,
              'defaultRemoteSkillDnsLookup must remove its abort listener on in-flight abort',
            );
          } finally {
            signal.addEventListener = origAddEventListener;
            signal.removeEventListener = origRemoveEventListener;
          }
        }

        // Pre-aborted validateRemoteSkillUrl must reject with abort reason, not HttpError
        await assert.rejects(
          () =>
            validateRemoteSkillUrl('https://fcode.example.org/skill.zip', {
              dnsLookup: async () => {
                dnsCalls += 1;
                return [{ address: '93.184.216.34', family: 4 }];
              },
              signal: preAbortedController.signal,
            }),
          (err: unknown) => err === preAbortReason,
        );
        assert.equal(dnsCalls, 0);

        // Aborting signal while initial DNS lookup is pending must reject immediately
        const initialAbortController = new AbortController();
        const initialAbortReason = new Error('aborted during initial DNS');
        let initialLookupReceivedSignal: AbortSignal | null | undefined;
        let initialTransportCalls = 0;
        const initialPendingFetch = createSafeRemoteSkillFetch({
          getDnsLookup: () => async (_hostname, sig) => {
            initialLookupReceivedSignal = sig;
            // Intentionally hang longer than 5s and ignore sig to verify immediate abort racing
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 10_000);
              t.unref?.();
            });
            return [{ address: '93.184.216.34', family: 4 }];
          },
          transport: async () => {
            initialTransportCalls += 1;
            return {
              status: 200,
              statusText: 'OK',
              headers: new Headers(),
              body: null,
              cancelBody: () => undefined,
            };
          },
        });
        const initialStartMs = Date.now();
        const initialPromise = initialPendingFetch(
          'https://fcode.example.org/pending-initial-dns',
          { signal: initialAbortController.signal },
        );
        setTimeout(() => initialAbortController.abort(initialAbortReason), 20);
        await assert.rejects(
          () => initialPromise,
          (err: unknown) => err === initialAbortReason,
        );
        assert.ok(
          Date.now() - initialStartMs < 1_000,
          'Aborting during initial DNS lookup must reject immediately without waiting for 5s timeout',
        );
        assert.equal(
          initialLookupReceivedSignal,
          initialAbortController.signal,
          'DNS lookup callback must receive the caller AbortSignal',
        );
        assert.equal(initialTransportCalls, 0);

        // Aborting signal while redirect hop DNS lookup is pending must reject immediately
        const redirectAbortController = new AbortController();
        const redirectAbortReason = new Error('aborted during redirect DNS');
        const redirectTransportHosts: string[] = [];
        const redirectPendingFetch = createSafeRemoteSkillFetch({
          getDnsLookup: () => async (hostname) => {
            if (hostname === 'cdn.example.org') {
              setTimeout(
                () => redirectAbortController.abort(redirectAbortReason),
                20,
              );
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 10_000);
                t.unref?.();
              });
            }
            return [{ address: '93.184.216.34', family: 4 }];
          },
          transport: async (req) => {
            redirectTransportHosts.push(req.url.hostname);
            return {
              status: 302,
              statusText: 'Found',
              headers: new Headers({
                location: 'https://cdn.example.org/skill.zip',
              }),
              body: null,
              cancelBody: () => undefined,
            };
          },
        });
        const redirectStartMs = Date.now();
        await assert.rejects(
          () =>
            redirectPendingFetch(
              'https://fcode.example.org/redirect-pending-dns',
              { signal: redirectAbortController.signal },
            ),
          (err: unknown) => err === redirectAbortReason,
        );
        assert.ok(
          Date.now() - redirectStartMs < 1_000,
          'Aborting during redirect DNS lookup must reject immediately without waiting for 5s timeout',
        );
        assert.deepEqual(redirectTransportHosts, ['fcode.example.org']);

        // Aborting signal after receiving a 302 response must prevent the redirect hop DNS lookup
        const betweenHopsController = new AbortController();
        const betweenHopsReason = new Error('aborted between hops');
        const betweenHopsLookups: string[] = [];
        const betweenHopsFetch = createSafeRemoteSkillFetch({
          getDnsLookup: () => async (hostname) => {
            betweenHopsLookups.push(hostname);
            return [{ address: '93.184.216.34', family: 4 }];
          },
          transport: async () => {
            betweenHopsController.abort(betweenHopsReason);
            return {
              status: 302,
              statusText: 'Found',
              headers: new Headers({
                location: 'https://cdn.example.org/skill.zip',
              }),
              body: null,
              cancelBody: () => undefined,
            };
          },
        });
        await assert.rejects(
          () =>
            betweenHopsFetch('https://fcode.example.org/redirect-abort-hop', {
              signal: betweenHopsController.signal,
            }),
          (err: unknown) => err === betweenHopsReason,
        );
        assert.deepEqual(
          betweenHopsLookups,
          ['fcode.example.org'],
          'Redirect target DNS lookup must not run if signal aborted before the next hop',
        );
      }

      // Unit checks on createPinnedSkillLookup: explicit family mismatch must return ENOTFOUND
      await new Promise<void>((resolve, reject) => {
        const v4OnlyLookup = createPinnedSkillLookup('v4-only.example.org', [
          { address: '93.184.216.34', family: 4 },
        ]);
        v4OnlyLookup('v4-only.example.org', { family: 6 }, (err) => {
          try {
            assert.ok(
              err && (err as NodeJS.ErrnoException).code === 'ENOTFOUND',
              'Expected ENOTFOUND for family:6 on IPv4-only host',
            );
            resolve();
          } catch (e) {
            reject(e);
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        const v6OnlyLookup = createPinnedSkillLookup('v6-only.example.org', [
          { address: '2606:4700:10::ac42:9ded', family: 6 },
        ]);
        v6OnlyLookup('v6-only.example.org', { family: 4 }, (err) => {
          try {
            assert.ok(
              err && (err as NodeJS.ErrnoException).code === 'ENOTFOUND',
              'Expected ENOTFOUND for family:4 on IPv6-only host',
            );
            resolve();
          } catch (e) {
            reject(e);
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        const dualLookup = createPinnedSkillLookup('dual.example.org', [
          { address: '93.184.216.34', family: 4 },
          { address: '2606:4700:10::ac42:9ded', family: 6 },
        ]);
        dualLookup(
          'dual.example.org',
          { family: 0, all: true },
          (err, list) => {
            try {
              assert.equal(err, null);
              assert.ok(Array.isArray(list) && list.length === 2);
              resolve();
            } catch (e) {
              reject(e);
            }
          },
        );
      });

      // Unit checks on mapWrappedRemoteSkillUrlError (error.cause & LOCAL_SKILL_HUB_REMOTE_DOWNLOAD_FAILED)
      const wrappedTimeout = Object.assign(
        new Error(
          `Failed to download remote skill archive: ${REMOTE_SKILL_URL_MESSAGES.dnsTimeout}`,
        ),
        { code: 'LOCAL_SKILL_HUB_REMOTE_DOWNLOAD_FAILED' },
      );
      const mappedTimeout = mapWrappedRemoteSkillUrlError(wrappedTimeout);
      assert.ok(
        mappedTimeout instanceof HttpError &&
          mappedTimeout.status === 502 &&
          mappedTimeout.code === 'SKILL_URL_DNS_FAILED',
      );

      const causeErr = new Error('wrapper', {
        cause: new HttpError(
          502,
          'SKILL_URL_DNS_FAILED',
          REMOTE_SKILL_URL_MESSAGES.dnsTimeout,
        ),
      });
      const mappedCause = mapWrappedRemoteSkillUrlError(causeErr);
      assert.ok(
        mappedCause instanceof HttpError &&
          mappedCause.status === 502 &&
          mappedCause.code === 'SKILL_URL_DNS_FAILED',
      );

      const wrappedPrivate = Object.assign(
        new Error(
          `Failed to download remote skill archive: ${REMOTE_SKILL_URL_MESSAGES.privateOrDisallowedHost}`,
        ),
        { code: 'LOCAL_SKILL_HUB_REMOTE_DOWNLOAD_FAILED' },
      );
      const mappedPrivate = mapWrappedRemoteSkillUrlError(wrappedPrivate);
      assert.ok(
        mappedPrivate instanceof HttpError &&
          mappedPrivate.status === 400 &&
          mappedPrivate.code === 'INVALID_SKILL_URL',
      );

      const unrelatedDownloadErr = Object.assign(
        new Error('Failed to download remote skill archive: 500'),
        { code: 'LOCAL_SKILL_HUB_REMOTE_DOWNLOAD_FAILED' },
      );
      assert.equal(mapWrappedRemoteSkillUrlError(unrelatedDownloadErr), null);

      // HTTP integration checks: POST /v1/cli/extensions/skills/preview MUST return 400 INVALID_SKILL_URL
      // for hex-canonicalized & dotted-quad IPv4-mapped IPv6, reserved IPv6 ranges, and private DNS targets.
      let previewCallsDuringSsrfChecks = 0;
      skillSvc.previewSkill = (async () => {
        previewCallsDuringSsrfChecks += 1;
        return {
          candidates: [
            {
              sub_path: 'skills/remote-one',
              name: 'remote-one',
              description: 'Remote skill',
            },
          ],
          repo_info: {
            source_url: 'https://fcode.example.org/skills/remote-one',
          },
        };
      }) as typeof skillSvc.previewSkill;

      for (const ssrfUrl of [
        'https://[::ffff:7f00:1]/skill.zip',
        'https://[::ffff:127.0.0.1]/skill.zip',
        'https://[::ffff:a9fe:a9fe]/latest/meta-data/',
        'https://[::ffff:169.254.169.254]/latest/meta-data/',
        'https://[0:0:0:0:0:ffff:7f00:1]/skill.zip',
        'https://[::ffff:0:7f00:1]/skill.zip',
        'https://[::ffff:0:127.0.0.1]/skill.zip',
        'https://[::1]/skill.zip',
        'https://[::]/skill.zip',
        'https://[fc00::1]/skill.zip',
        'https://[fe80::1]/skill.zip',
        'https://[fe80::1%25eth0]/skill.zip',
        'https://[ff02::1]/skill.zip',
        'https://[64:ff9b::127.0.0.1]/skill.zip',
        'https://private-v4.example.test/skill.zip',
        'https://metadata-v4.example.test/skill.zip',
        'https://private-v6.example.test/skill.zip',
        'https://mapped-v6.example.test/skill.zip',
        'https://dualstack-private-v6.example.test/skill.zip',
        'https://dualstack-private-v4.example.test/skill.zip',
        'https://nxdomain.example.test/skill.zip',
      ]) {
        const ssrfRes = await rawHttpRequest({
          port: server1.port,
          method: 'POST',
          path: '/v1/cli/extensions/skills/preview',
          headers: authHeaders(server1.ownerToken, server1.port),
          body: JSON.stringify({ url: ssrfUrl }),
        });
        assert.equal(
          ssrfRes.status,
          400,
          `SSRF preview URL "${ssrfUrl}" must be rejected with 400 (got ${ssrfRes.status}: ${ssrfRes.body})`,
        );
        const errBody = ssrfRes.json<{
          error?: { code?: string };
          code?: string;
        }>();
        const errCode = errBody.error?.code ?? errBody.code;
        assert.equal(
          errCode,
          'INVALID_SKILL_URL',
          `SSRF preview URL "${ssrfUrl}" must return INVALID_SKILL_URL (got ${ssrfRes.body})`,
        );
      }
      assert.equal(
        previewCallsDuringSsrfChecks,
        0,
        'Rejected SSRF URLs must never reach skillService.previewSkill',
      );

      const urlPreviewRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/skills/preview',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({
          url: 'https://fcode.example.org/skills/remote-one',
        }),
      });
      assert.equal(
        urlPreviewRes.status,
        200,
        'Public domain starting with fc/fd must NOT be falsely rejected as IPv6 ULA',
      );
      assert.equal(urlPreviewRes.json<CliSkillPreview>().name, 'remote-one');

      // Re-validation on installSkill: preview succeeds while DNS is public, then DNS rebinds to 127.0.0.1 before install.
      const rebindPreviewRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/skills/preview',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({
          url: 'https://rebind.example.test/skills/remote-one',
        }),
      });
      assert.equal(rebindPreviewRes.status, 200, rebindPreviewRes.body);
      const rebindPreview = rebindPreviewRes.json<CliSkillPreview>();

      dnsRecords.set('rebind.example.test', [
        { address: '127.0.0.1', family: 4 },
      ]);
      let installCallsOnRebind = 0;
      skillSvc.installSkill = (async () => {
        installCallsOnRebind += 1;
        return { ok: true, skill: { name: 'should-not-install' } };
      }) as typeof skillSvc.installSkill;
      const rebindInstallRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/skills/install',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({ previewId: rebindPreview.previewId }),
      });
      assert.equal(
        rebindInstallRes.status,
        400,
        `Rebound URL install must fail with 400 INVALID_SKILL_URL (got ${rebindInstallRes.status}: ${rebindInstallRes.body})`,
      );
      const rebindErr = rebindInstallRes.json<{
        error?: { code?: string };
        code?: string;
      }>();
      assert.equal(
        rebindErr.error?.code ?? rebindErr.code,
        'INVALID_SKILL_URL',
      );
      assert.equal(
        installCallsOnRebind,
        0,
        'installSkill must NOT invoke skillService.installSkill when stored URL fails re-validation',
      );
      skillSvc.installSkill = origInstallSkill;

      skillSvc.previewSkill = (async () => ({
        candidates: [
          { sub_path: 'skills/a', name: 'skill-a', description: 'A' },
          { sub_path: 'skills/b', name: 'skill-b', description: 'B' },
        ],
        repo_info: { source_url: 'https://github.com/example/multi-skills' },
      })) as typeof skillSvc.previewSkill;
      const ambiguousPreviewRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/skills/preview',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({
          url: 'https://github.com/example/multi-skills',
        }),
      });
      assert.equal(
        ambiguousPreviewRes.status,
        400,
        'Multi-candidate skill repository URL must be rejected as ambiguous',
      );

      // End-to-end integration test through real skillSvc.previewSkill + real skillHubStore:
      // verify ensureSafeSkillHubFetch intercepts outbound fetches inside skillHubStore and maps
      // both private-IP rebinding (400 INVALID_SKILL_URL) and DNS timeout (502 SKILL_URL_DNS_FAILED).
      skillSvc.previewSkill = origPreviewSkill;
      const hubLookupCounts = new Map<string, number>();
      server1.engine.cliExtensions.setRemoteSkillDnsLookup(
        async (hostname: string) => {
          const lower = hostname.toLowerCase();
          const count = (hubLookupCounts.get(lower) ?? 0) + 1;
          hubLookupCounts.set(lower, count);
          if (lower === 'hub-rebind.example.test') {
            // 1st call (pre-flight in previewSkill) returns public IP; 2nd call (inside skillHubStore.options.fetch) rebinds to loopback.
            return count === 1
              ? [{ address: '93.184.216.34', family: 4 }]
              : [{ address: '127.0.0.1', family: 4 }];
          }
          if (lower === 'hub-timeout.example.test') {
            // 1st call (pre-flight in previewSkill) returns public IP; 2nd call (inside skillHubStore.options.fetch) times out.
            if (count === 1) return [{ address: '93.184.216.34', family: 4 }];
            const err = new Error(
              'DNS lookup timed out',
            ) as NodeJS.ErrnoException;
            err.code = 'ETIMEOUT';
            throw err;
          }
          return testDnsLookup(hostname);
        },
      );

      const hubRebindRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/skills/preview',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({
          url: 'https://hub-rebind.example.test/skill.zip',
        }),
      });
      assert.equal(
        hubRebindRes.status,
        400,
        `skillHubStore fetch rebinding to private IP must return 400 INVALID_SKILL_URL (got ${hubRebindRes.status}: ${hubRebindRes.body})`,
      );
      assert.equal(
        hubRebindRes.json<{ error?: { code?: string }; code?: string }>().error
          ?.code ?? hubRebindRes.json<{ code?: string }>().code,
        'INVALID_SKILL_URL',
      );
      assert.ok(
        (hubLookupCounts.get('hub-rebind.example.test') ?? 0) >= 2,
        'skillHubStore wrapped fetch must have performed the second DNS lookup',
      );

      const hubTimeoutRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/skills/preview',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({
          url: 'https://hub-timeout.example.test/skill.zip',
        }),
      });
      assert.equal(
        hubTimeoutRes.status,
        502,
        `skillHubStore fetch DNS timeout must return 502 SKILL_URL_DNS_FAILED (got ${hubTimeoutRes.status}: ${hubTimeoutRes.body})`,
      );
      assert.equal(
        hubTimeoutRes.json<{ error?: { code?: string }; code?: string }>().error
          ?.code ?? hubTimeoutRes.json<{ code?: string }>().code,
        'SKILL_URL_DNS_FAILED',
      );
      assert.ok(
        (hubLookupCounts.get('hub-timeout.example.test') ?? 0) >= 2,
        'skillHubStore wrapped fetch must have performed the second DNS lookup before timing out',
      );

      // Fail-closed check: if upstream skillHubStore loses `options`, ensureSafeSkillHubFetch must abort with 500 SKILL_FETCH_GUARD_UNAVAILABLE
      const apiHostRecord = liveHost.host.apiHost as unknown as {
        skillHubStore: unknown;
      };
      const origSkillHubStore = apiHostRecord.skillHubStore;
      try {
        apiHostRecord.skillHubStore = {};
        const guardMissingRes = await rawHttpRequest({
          port: server1.port,
          method: 'POST',
          path: '/v1/cli/extensions/skills/preview',
          headers: authHeaders(server1.ownerToken, server1.port),
          body: JSON.stringify({
            url: 'https://fcode.example.org/skills/remote-one',
          }),
        });
        assert.equal(
          guardMissingRes.status,
          500,
          `Missing skillHubStore.options must fail closed with 500 (got ${guardMissingRes.status}: ${guardMissingRes.body})`,
        );
        assert.equal(
          guardMissingRes.json<{ error?: { code?: string }; code?: string }>()
            .error?.code ?? guardMissingRes.json<{ code?: string }>().code,
          'SKILL_FETCH_GUARD_UNAVAILABLE',
        );
      } finally {
        apiHostRecord.skillHubStore = origSkillHubStore;
      }
    } finally {
      server1.engine.cliExtensions.setRemoteSkillDnsLookup(undefined);
    }

    skillSvc.listSkillHub = origListHub;
    skillSvc.previewSkill = origPreviewSkill;
    skillSvc.installSkill = origInstallSkill;
    pass(
      'Skills classification, builtin 403 protection, SkillHub honest states, URL guard, single-use previewId & `/` refresh verified',
    );

    // 6. Restart readback & ~/.minimax zero-touch isolation
    await server1.close();
    server1 = undefined;

    server2 = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
    });

    const restartedMcpRes = await rawHttpRequest({
      port: server2.port,
      method: 'GET',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server2.ownerToken, server2.port),
    });
    assert.equal(restartedMcpRes.status, 200);
    assert.ok(
      !restartedMcpRes.body.includes('rotated-secret-2') &&
        !restartedMcpRes.body.includes('keep-val-2') &&
        !restartedMcpRes.body.includes('tok-secret-1'),
      'Restarted MCP list must NEVER leak secrets',
    );
    const restartedMcp = restartedMcpRes.json<CliMcpServer[]>();
    const reloadedStdio = restartedMcp.find((s) => s.id === 'local-tool');
    assert.ok(reloadedStdio && reloadedStdio.timeoutMs === 25_000);
    const reloadedRemote = restartedMcp.find((s) => s.id === 'remote-api');
    assert.ok(reloadedRemote && reloadedRemote.transport === 'sse');

    // Regression (#45): actually read back skills after restart and assert expected persisted states
    const restartedSkillsRes = await rawHttpRequest({
      port: server2.port,
      method: 'GET',
      path: '/v1/cli/extensions/skills',
      headers: authHeaders(server2.ownerToken, server2.port),
    });
    assert.equal(restartedSkillsRes.status, 200);
    const restartedSkills = restartedSkillsRes.json<CliSkill[]>();
    assert.ok(
      restartedSkills.some(
        (s) =>
          s.name === 'p1d-user-skill' &&
          s.origin === 'user' &&
          s.enabled === true,
      ),
      'Restarted skills list must include persisted user skill',
    );
    assert.ok(
      restartedSkills.some(
        (s) =>
          (s.name === 'Hub Summarizer' || s.name === 'hub-summarizer') &&
          s.origin === 'user' &&
          s.enabled === true,
      ),
      'Restarted skills list must include installed hub skill',
    );

    // #49: Standalone non-plugin connections stay toggleable via PUT /v1/settings { kind: 'connection' },
    // while plugin-kind or plugin-directory connections are rejected with 409 in both offline and online modes,
    // and private-extensions-state.json never duplicates plugin connection IDs.
    const connSplitDataDir = path.join(runRoot, 'conn-split-data');
    mkdirSync(path.join(connSplitDataDir, 'plugins', 'disk-plugin-conn'), {
      recursive: true,
    });
    writeFileSync(
      path.join(connSplitDataDir, 'settings.json'),
      JSON.stringify(
        {
          connections: [
            {
              id: 'plugin-kind-entry',
              kind: 'plugin',
              name: 'Plugin Kind Entry',
              enabled: true,
              state: 'connected',
            },
            {
              id: 'disk-plugin-conn',
              kind: 'miniapp',
              name: 'Disk Plugin MiniApp',
              enabled: true,
              state: 'connected',
            },
            {
              id: 'standalone-non-plugin-conn',
              kind: 'miniapp',
              name: 'Standalone Non-Plugin Connection',
              enabled: true,
              state: 'connected',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const connOfflineServer = await startCoreServer({
      dataDir: connSplitDataDir,
      runtimeMode: 'offline',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      const pluginKindToggle = await rawHttpRequest({
        port: connOfflineServer.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(
          connOfflineServer.ownerToken,
          connOfflineServer.port,
        ),
        body: JSON.stringify({
          kind: 'connection',
          id: 'plugin-kind-entry',
          enabled: false,
        }),
      });
      assert.equal(
        pluginKindToggle.status,
        409,
        'PUT /v1/settings connection toggle for plugin-kind entry must return 409',
      );
      const diskPluginToggle = await rawHttpRequest({
        port: connOfflineServer.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(
          connOfflineServer.ownerToken,
          connOfflineServer.port,
        ),
        body: JSON.stringify({
          kind: 'connection',
          id: 'disk-plugin-conn',
          enabled: false,
        }),
      });
      assert.equal(
        diskPluginToggle.status,
        409,
        'PUT /v1/settings connection toggle for on-disk plugin directory must return 409',
      );
      const standaloneToggle = await rawHttpRequest({
        port: connOfflineServer.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(
          connOfflineServer.ownerToken,
          connOfflineServer.port,
        ),
        body: JSON.stringify({
          kind: 'connection',
          id: 'standalone-non-plugin-conn',
          enabled: false,
        }),
      });
      assert.equal(
        standaloneToggle.status,
        200,
        `Standalone non-plugin connection must remain toggleable via PUT /v1/settings, got ${standaloneToggle.status}: ${standaloneToggle.body}`,
      );
      const standaloneConnAfter = standaloneToggle
        .json<Settings>()
        .connections.find((c) => c.id === 'standalone-non-plugin-conn');
      assert.equal(standaloneConnAfter?.enabled, false);
      assert.notEqual(
        standaloneConnAfter?.managedBy,
        'plugin',
        'Standalone connection must not be tagged as plugin-managed',
      );
    } finally {
      await connOfflineServer.close();
    }

    const installedOnLive =
      await server2.engine.cliExtensions.listInstalledPlugins();
    const liveSettingsConnections = server2.engine.getSettings().connections;
    const projectedOnLive = liveSettingsConnections.filter(
      (c) => c.managedBy === 'plugin',
    );
    assert.equal(
      projectedOnLive.length,
      installedOnLive.length,
      `Projected plugin count must match installed plugins after restart (installed=${installedOnLive.length}, projected=${projectedOnLive.length})`,
    );

    const extStatePath = path.join(dataDir, 'private-extensions-state.json');
    if (existsSync(extStatePath)) {
      const rawExtState = readFileSync(extStatePath, 'utf8');
      assert.ok(
        !rawExtState.includes('managedPluginConnectionIds'),
        'private-extensions-state.json must not duplicate plugin connection tracking lists',
      );
    }

    const homeMinimaxAfter = existsSync(homeMinimaxDir)
      ? statSync(homeMinimaxDir).mtimeMs
      : null;
    assert.equal(
      homeMinimaxAfter,
      homeMinimaxBefore,
      '~/.minimax must remain completely untouched by P1-D verification',
    );
    pass(
      'MCP/Skills restart readback, single-authority plugin switch & standalone non-plugin connection guard verified',
    );

    console.log(
      `\n[tiny-bunny] P1-D extensions verification PASSED (${checks.length} check groups).`,
    );
  } finally {
    await server1?.close().catch(() => undefined);
    await server2?.close().catch(() => undefined);
    if (!cliOptions.keepDataDir) {
      try {
        rmSync(runRoot, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // best-effort cleanup
      }
    }
  }
}

const parsedArgs = parseVerifyArgs(process.argv.slice(2));
const strippedArgv: string[] = process.argv.slice(0, 2);
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === undefined) continue;
  if (arg === '--data-dir') {
    i += 1;
    continue;
  }
  if (arg.startsWith('--data-dir=')) {
    continue;
  }
  strippedArgv.push(arg);
}
process.argv.splice(0, process.argv.length, ...strippedArgv);
runP1ExtensionsVerify(parsedArgs)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n[tiny-bunny] P1-D extensions verification FAILED:', error);
    process.exit(1);
  });
