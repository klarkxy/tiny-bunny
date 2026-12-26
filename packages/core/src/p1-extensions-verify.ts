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
import { startCoreServer, type RunningCoreServer } from './server/index.js';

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
                'Content-Length': String(Buffer.byteLength(options.body, 'utf8')),
              }
            : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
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

async function runP1ExtensionsVerify(cliOptions: VerifyCliOptions): Promise<void> {
  const checks: string[] = [];
  const pass = (label: string): void => {
    checks.push(label);
    console.log(`[PASS] ${label}`);
  };

  const homeMinimaxDir = path.join(os.homedir(), '.minimax');
  const homeMinimaxBefore = existsSync(homeMinimaxDir) ? statSync(homeMinimaxDir).mtimeMs : null;

  const { runRoot, dataDir, scratchDir } = resolveVerifyWorkspace(cliOptions.dataDir);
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
      body: JSON.stringify({ name: 'bad-srv', transport: 'ftp', url: 'https://example.com' }),
    });
    assert.equal(badTransportRes.status, 400);

    const badUrlRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ name: 'bad-url', transport: 'http', url: 'file:///etc/passwd' }),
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
      !createStdioRes.body.includes('super-secret-1') && !createStdioRes.body.includes('keep-val-2'),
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
        headers: { Authorization: 'Bearer tok-secret-1', 'X-Org': 'acme-secret' },
        timeoutMs: 20_000,
        enabled: true,
      }),
    });
    assert.equal(createRemoteRes.status, 200, createRemoteRes.body);
    assert.ok(
      !createRemoteRes.body.includes('tok-secret-1') && !createRemoteRes.body.includes('acme-secret'),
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
    assert.ok(mcpServers.some((s) => s.id === 'local-tool' && s.origin === 'user'));
    assert.ok(mcpServers.some((s) => s.id === 'remote-api' && s.origin === 'user'));

    const editMetaRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/extensions/mcp/servers/local-tool/edit-meta',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(editMetaRes.status, 200);
    assert.ok(!editMetaRes.body.includes('super-secret-1') && !editMetaRes.body.includes('keep-val-2'));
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

    const rawMcpJson = JSON.parse(readFileSync(path.join(dataDir, 'mcp.json'), 'utf8')) as {
      mcpServers?: Record<string, { env?: Record<string, string>; headers?: Record<string, string> }>;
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
      'Unmodified header keys MUST be preserved when removing another header',
    );
    assert.equal(storedRemote?.headers?.['X-Org'], undefined);

    // Toggle enabled & delete a temporary server
    const createTempRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ name: 'temp-srv', transport: 'sse', url: 'https://sse.example.com/events' }),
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
    const origListMcpCaps = liveHost.cliService.listMcpServers.bind(liveHost.cliService);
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
    assert.equal(builtinEditRes.status, 403, 'Builtin MCP server must reject modification with 403');

    const projDeleteRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: '/v1/cli/extensions/mcp/servers/project:proj-srv',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(projDeleteRes.status, 403, 'Project MCP server must reject deletion with 403');
    pass('MCP CRUD, strict validation, non-user 403 guard & secret preservation verified');

    // 2. MCP session override & honest probe
    const hiddenSessionReject = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/miniapp:secret-app',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'replace', serverIds: ['local-tool'] }),
    });
    assert.equal(hiddenSessionReject.status, 403, 'MiniApp hidden session must be rejected on MCP session override');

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
      body: JSON.stringify({ kind: 'replace', serverIds: ['local-tool', 'local-tool', 'remote-api'] }),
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

    const clearSessMcpRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/extensions/mcp/sessions/bunny',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'inherit' }),
    });
    assert.equal(clearSessMcpRes.status, 200);
    assert.deepEqual(clearSessMcpRes.json<CliMcpSessionOverride>(), { kind: 'inherit' });

    // Honest probe checks
    const probeStdio = (
      await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/local-tool/probe',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliMcpProbeResult>();
    assert.equal(probeStdio.state, 'unavailable', 'stdio server without live bridge must NOT fake connected');

    const probeBuiltinWithTools = (
      await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/mcp/servers/builtin:builtin-matrix/probe',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliMcpProbeResult>();
    assert.deepEqual(probeBuiltinWithTools, { state: 'connected', toolNames: ['web_search'] });

    const origTestAuth = liveHost.cliService.testMcpAuthTarget.bind(liveHost.cliService);
    liveHost.cliService.testMcpAuthTarget = (async () => ({
      state: { target: { kind: 'user', serverName: 'remote-api' }, authState: 'needs_auth' as const },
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
      state: { target: { kind: 'user', serverName: 'remote-api' }, authState: 'authorized' as const },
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
    pass('MCP session override (dedupe, hidden rejection) & honest probe verified');

    // 3. MCP OAuth lifecycle & official plugin rejection
    const origStartAuth = liveHost.cliService.startMcpAuth.bind(liveHost.cliService);
    const origCompleteAuth = liveHost.cliService.completeMcpAuth.bind(liveHost.cliService);
    const origCancelAuth = liveHost.cliService.cancelMcpAuth.bind(liveHost.cliService);
    const origClearAuth = liveHost.cliService.clearMcpAuth.bind(liveHost.cliService);
    const origSetSecret = liveHost.cliService.setMcpUserClientSecret.bind(liveHost.cliService);
    const origListAuthStates = liveHost.cliService.listMcpAuthStates.bind(liveHost.cliService);
    const origListInstalledForOAuth = liveHost.cliService.listInstalledPlugins.bind(liveHost.cliService);

    let mockRemoteAuthState: 'needs_auth' | 'authorizing' | 'authorized' = 'needs_auth';
    liveHost.cliService.listMcpAuthStates = (async () => ({
      states: [
        { target: { kind: 'user', serverName: 'remote-api' }, authState: mockRemoteAuthState },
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
        state: { target: { kind: 'user', serverName: 'remote-api' }, authState: 'authorized' as const },
      };
    }) as typeof liveHost.cliService.completeMcpAuth;
    liveHost.cliService.clearMcpAuth = (async () => {
      mockRemoteAuthState = 'needs_auth';
      return {
        state: { target: { kind: 'user', serverName: 'remote-api' }, authState: 'needs_auth' as const },
        revoked: true,
      };
    }) as typeof liveHost.cliService.clearMcpAuth;
    liveHost.cliService.setMcpUserClientSecret = (async (_s: string, secret: string | undefined) =>
      Boolean(secret)) as typeof liveHost.cliService.setMcpUserClientSecret;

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
    assert.equal(authStarted.launch?.authUrl, 'https://auth.example.com/authorize?client_id=test');

    const authCancelRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/mcp/servers/remote-api/auth/cancel',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ attemptId: 'mcp-att-1' }),
    });
    assert.equal(authCancelRes.status, 200);
    assert.equal(authCancelRes.json<CliMcpAuthAttempt>().state, 'not-connected');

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
    assert.deepEqual(secretSetRes.json<{ configured: boolean }>(), { configured: true });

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
    assert.equal(officialAuthStart.status, 403, 'Official plugin must NOT use user OAuth');

    liveHost.cliService.startMcpAuth = origStartAuth;
    liveHost.cliService.completeMcpAuth = origCompleteAuth;
    liveHost.cliService.cancelMcpAuth = origCancelAuth;
    liveHost.cliService.clearMcpAuth = origClearAuth;
    liveHost.cliService.setMcpUserClientSecret = origSetSecret;
    liveHost.cliService.listMcpAuthStates = origListAuthStates;
    liveHost.cliService.listMcpServers = origListMcpCaps;
    liveHost.cliService.listInstalledPlugins = origListInstalledForOAuth;
    pass('MCP OAuth lifecycle (start/cancel/complete/clear/client-secret) & official plugin rejection verified');

    // 4. Plugins & MiniApp: local directory security, install, real enable/disable, Settings connections sync, uninstall & refresh
    const validLocalPluginSrc = path.join(scratchDir, 'demo-miniapp-pkg');
    mkdirSync(path.join(validLocalPluginSrc, '.minimax-plugin'), { recursive: true });
    mkdirSync(path.join(validLocalPluginSrc, 'miniapp'), { recursive: true });
    mkdirSync(path.join(validLocalPluginSrc, 'skills', 'demo-helper'), { recursive: true });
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
    writeFileSync(path.join(validLocalPluginSrc, 'icon.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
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
    writeFileSync(path.join(validLocalPluginSrc, 'miniapp', 'index.html'), '<h1>Demo</h1>', 'utf8');

    // Reject importing inside dataDir (403)
    const insideDataDirPlugin = path.join(dataDir, 'sneaky-plugin');
    mkdirSync(path.join(insideDataDirPlugin, '.minimax-plugin'), { recursive: true });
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
      body: JSON.stringify({ source: 'local', localDirectoryPath: insideDataDirPlugin }),
    });
    assert.equal(insideReject.status, 403, 'Importing plugin from inside dataDir must be rejected');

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
        body: JSON.stringify({ source: 'local', localDirectoryPath: symlinkDir }),
      });
      assert.equal(symlinkReject.status, 400, 'Plugin package containing symlink/junction must be rejected');
    }

    // Install valid local plugin directory
    const installLocalRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/plugins/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ source: 'local', localDirectoryPath: validLocalPluginSrc }),
    });
    assert.equal(installLocalRes.status, 200, installLocalRes.body);
    const installedDemo = installLocalRes.json<CliInstalledPlugin>();
    assert.equal(installedDemo.id, 'p1d-demo-plugin');
    assert.equal(installedDemo.source, 'local');
    assert.equal(installedDemo.hasMiniApp, true);
    assert.ok(existsSync(path.join(dataDir, 'plugins', 'p1d-demo-plugin', '.minimax-plugin', 'plugin.json')));

    // Verify local discovery & installed list
    const localListRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/extensions/plugins/local',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(localListRes.status, 200);
    assert.ok(localListRes.json<CliPluginListing[]>().some((p) => p.id === 'p1d-demo-plugin'));

    // Toggle plugin via Settings `connection` change -> must genuinely disable runtime plugin!
    const settingsDisableRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ kind: 'connection', id: 'p1d-demo-plugin', enabled: false }),
    });
    assert.equal(settingsDisableRes.status, 200, settingsDisableRes.body);
    const settingsAfterDisable = settingsDisableRes.json<Settings>();
    const connDisabled = settingsAfterDisable.connections.find((c) => c.id === 'p1d-demo-plugin');
    assert.equal(connDisabled?.enabled, false);
    assert.equal(connDisabled?.state, 'disconnected');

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
      'Settings connection toggle must genuinely disable the runtime plugin',
    );

    // Re-enable via Extensions API & sync back to Settings connections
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
    const origListMarket = liveHost.cliService.listMarketplacePlugins.bind(liveHost.cliService);
    liveHost.cliService.listMarketplacePlugins = (async (req: { source?: number }) => {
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
    assert.equal(marketRes.json<CliPluginListing[]>()[0]?.id, 'official-calendar');
    liveHost.cliService.listMarketplacePlugins = origListMarket;

    // Uninstall local plugin -> removed from installed & Settings connections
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
      !settingsAfterUninstall.connections.some((c) => c.id === 'p1d-demo-plugin'),
      'Uninstalled plugin must be removed from Settings connections',
    );
    pass('Plugins & MiniApp (local install guards, real enable/disable, Settings connections sync, marketplace, refresh & uninstall) verified');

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
    assert.ok(userSkill && userSkill.origin === 'user' && userSkill.editable === true);
    assert.ok(builtinSkill && builtinSkill.editable === false, 'Builtin skills must be present and read-only');

    // Builtin skill protection -> 403
    const builtinToggleRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/extensions/skills/${encodeURIComponent(builtinSkill.id)}/enabled`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(builtinToggleRes.status, 403, 'Builtin skill must reject modification with 403');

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
      cmdsAfterEnable.some((c) => c.name === 'p1d-user-skill' && c.source === 'skill'),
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

    skillSvc.listSkillHub = (async () => ({
      skills: [
        {
          id: 901,
          name: 'hub-summarizer',
          display_name: 'Hub Summarizer',
          description: 'Summarize notes cleanly',
          source_url: 'https://skills.example.com/hub-summarizer',
          source_type: 1,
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
    for (const badUrl of ['file:///etc/passwd', 'C:\\Users\\demo\\skill', 'http://example.com/skill']) {
      const badPreviewRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/extensions/skills/preview',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({ url: badUrl }),
      });
      assert.equal(badPreviewRes.status, 400, `Preview URL "${badUrl}" must be rejected`);
    }

    // Preview from catalogId + single-use install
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

    skillSvc.installSkill = (async () => {
      const installedDir = path.join(dataDir, 'skills', 'hub-summarizer');
      mkdirSync(installedDir, { recursive: true });
      writeFileSync(
        path.join(installedDir, 'SKILL.md'),
        '---\nname: hub-summarizer\ndescription: Summarize notes cleanly\n---\n# Hub Summarizer\n',
        'utf8',
      );
      return { ok: true, skill: { name: 'hub-summarizer' } };
    }) as typeof skillSvc.installSkill;

    const installSkillRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/skills/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ previewId: catPreview.previewId }),
    });
    assert.equal(installSkillRes.status, 200, installSkillRes.body);
    assert.equal(installSkillRes.json<CliSkill>().name, 'Hub Summarizer');

    // Reusing the same previewId MUST be rejected with 409
    const replaySkillRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/skills/install',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ previewId: catPreview.previewId }),
    });
    assert.equal(replaySkillRes.status, 409, 'Reusing a consumed skill previewId must fail with 409');

    // Remote HTTPS URL preview stub
    skillSvc.previewSkill = (async () => ({
      candidates: [{ sub_path: 'skills/remote-one', name: 'remote-one', description: 'Remote skill' }],
      repo_info: { source_url: 'https://github.com/example/skills' },
    })) as typeof skillSvc.previewSkill;
    const urlPreviewRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/extensions/skills/preview',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ url: 'https://github.com/example/skills' }),
    });
    assert.equal(urlPreviewRes.status, 200);
    assert.equal(urlPreviewRes.json<CliSkillPreview>().name, 'remote-one');

    skillSvc.listSkillHub = origListHub;
    skillSvc.previewSkill = origPreviewSkill;
    skillSvc.installSkill = origInstallSkill;
    pass('Skills classification, builtin 403 protection, SkillHub honest states, URL guard, single-use previewId & `/` refresh verified');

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
    assert.ok(restartedMcp.some((s) => s.id === 'remote-api'));

    const homeMinimaxAfter = existsSync(homeMinimaxDir) ? statSync(homeMinimaxDir).mtimeMs : null;
    assert.equal(
      homeMinimaxAfter,
      homeMinimaxBefore,
      '~/.minimax must remain completely untouched by P1-D verification',
    );
    pass('MCP/Skills restart readback & ~/.minimax zero-touch isolation verified');

    console.log(`\n[tiny-bunny] P1-D extensions verification PASSED (${checks.length} check groups).`);
  } finally {
    await server1?.close().catch(() => undefined);
    await server2?.close().catch(() => undefined);
    if (!cliOptions.keepDataDir) {
      try {
        rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // best-effort cleanup
      }
    }
  }
}

const parsedArgs = parseVerifyArgs(process.argv.slice(2));
const strippedArgv: string[] = process.argv.slice(0, 2);
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i]!;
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
