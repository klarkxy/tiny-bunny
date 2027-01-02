import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  AuthLoginCancelledError,
  MCODE_OAUTH_AUDIENCE,
  MCODE_OAUTH_SCOPES,
  type OAuthClient,
} from '@mavis/oauth-core';
import type {
  CoreOAuthLogoutResponse,
  CoreOAuthStartResponse,
} from '@tiny-bunny/core-contract';
import type {
  CliAccountStatus,
  CliAdvisorState,
  CliModelOption,
  CliModelSelection,
  CliOAuthState,
  CliProviderCandidate,
  CliProviderPreset,
  CliProviderProtocol,
  CliProviderTestResult,
  CliProviderView,
  Settings,
} from '@tiny-bunny/shared-contract';

import {
  assertSafeIsolatedDataDir,
  resolveIsolatedDataDir,
} from './data-dir.js';
import { startCoreServer } from './server/index.js';

interface RawHttpResult {
  readonly status: number;
  readonly body: string;
  json<T = unknown>(): T;
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (
      options.body !== undefined &&
      !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')
    ) {
      headers['Content-Length'] = String(
        Buffer.byteLength(options.body, 'utf8'),
      );
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body,
            json<T = unknown>(): T {
              return JSON.parse(body) as T;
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

function authHeaders(token: string, port: number): Record<string, string> {
  return {
    Host: `127.0.0.1:${port}`,
    Origin: `http://127.0.0.1:${port}`,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

interface FourProtocolStubServer {
  readonly baseUrl: string;
  readonly requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly headers: http.IncomingHttpHeaders;
  }>;
  close(): Promise<void>;
}

const PROTOCOL_SECRETS: Readonly<Record<CliProviderProtocol, string>> = {
  'openai-completions': 'sk-stub-openai-comp-secret-901',
  'openai-responses': 'sk-stub-openai-resp-secret-902',
  'anthropic-messages': 'sk-stub-anthropic-secret-903',
  'google-generative-ai': 'sk-stub-google-secret-904',
};

async function startFourProtocolStubServer(): Promise<FourProtocolStubServer> {
  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly headers: http.IncomingHttpHeaders;
  }> = [];
  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    requests.push({ method, url: rawUrl, headers: { ...req.headers } });

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(
        typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : (chunk as Buffer),
      );
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsedBody: Record<string, unknown> = {};
    if (rawBody.trim()) {
      try {
        parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        // ignore
      }
    }

    const sendJson = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload, 'utf8'),
      });
      res.end(payload);
    };

    // 1. OpenAI Completions (/openai-comp/v1)
    if (pathname.startsWith('/openai-comp/v1')) {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${PROTOCOL_SECRETS['openai-completions']}`) {
        sendJson(401, { error: { message: 'Invalid OpenAI completions key' } });
        return;
      }
      if (method === 'GET' && pathname === '/openai-comp/v1/models') {
        sendJson(200, {
          object: 'list',
          data: [
            { id: 'comp-fast', display_name: 'Comp Fast' },
            { id: 'comp-reason', display_name: 'Comp Reason' },
          ],
        });
        return;
      }
      if (
        method === 'POST' &&
        pathname === '/openai-comp/v1/chat/completions'
      ) {
        if (parsedBody.model === 'missing-model') {
          sendJson(404, { error: { message: 'Model not found' } });
          return;
        }
        sendJson(200, {
          id: 'chatcmpl-stub-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'pong' },
              finish_reason: 'stop',
            },
          ],
        });
        return;
      }
    }

    // 2. OpenAI Responses (/openai-resp/v1)
    if (pathname.startsWith('/openai-resp/v1')) {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${PROTOCOL_SECRETS['openai-responses']}`) {
        sendJson(401, { error: { message: 'Invalid OpenAI responses key' } });
        return;
      }
      if (method === 'GET' && pathname === '/openai-resp/v1/models') {
        sendJson(200, {
          object: 'list',
          data: [{ id: 'resp-pro', display_name: 'Resp Pro' }],
        });
        return;
      }
      if (method === 'POST' && pathname === '/openai-resp/v1/responses') {
        if (parsedBody.model === 'missing-model') {
          sendJson(404, { error: { message: 'Model not found' } });
          return;
        }
        sendJson(200, {
          id: 'resp-stub-1',
          object: 'response',
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'pong' }],
            },
          ],
        });
        return;
      }
    }

    // 3. Anthropic Messages (/anthropic)
    if (pathname.startsWith('/anthropic')) {
      const apiKey = req.headers['x-api-key'];
      if (apiKey !== PROTOCOL_SECRETS['anthropic-messages']) {
        sendJson(401, {
          error: {
            type: 'authentication_error',
            message: 'Invalid Anthropic key',
          },
        });
        return;
      }
      if (method === 'GET' && pathname === '/anthropic/v1/models') {
        sendJson(200, {
          data: [
            { id: 'claude-stub-sonnet', display_name: 'Claude Stub Sonnet' },
          ],
          has_more: false,
        });
        return;
      }
      if (method === 'POST' && pathname === '/anthropic/v1/messages') {
        if (parsedBody.model === 'missing-model') {
          sendJson(404, {
            error: { type: 'not_found_error', message: 'Model not found' },
          });
          return;
        }
        sendJson(200, {
          id: 'msg-stub-1',
          type: 'message',
          role: 'assistant',
          model: String(parsedBody.model ?? 'claude-stub-sonnet'),
          content: [{ type: 'text', text: 'pong' }],
          stop_reason: 'end_turn',
        });
        return;
      }
    }

    // 4. Google Generative AI (/google/v1beta)
    if (pathname.startsWith('/google/v1beta')) {
      const apiKey = req.headers['x-goog-api-key'];
      if (apiKey !== PROTOCOL_SECRETS['google-generative-ai']) {
        sendJson(401, { error: { message: 'Invalid Google key' } });
        return;
      }
      if (method === 'GET' && pathname === '/google/v1beta/models') {
        sendJson(200, {
          models: [
            {
              name: 'models/gemini-stub-pro',
              displayName: 'Gemini Stub Pro',
              supportedGenerationMethods: ['generateContent'],
              inputTokenLimit: 1_048_576,
              outputTokenLimit: 8_192,
            },
          ],
        });
        return;
      }
      if (method === 'POST' && pathname.includes(':streamGenerateContent')) {
        if (pathname.includes('missing-model')) {
          sendJson(404, { error: { message: 'Model not found' } });
          return;
        }
        const ssePayload = `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'pong' }] },
              finishReason: 'STOP',
            },
          ],
        })}\n\n`;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Content-Length': Buffer.byteLength(ssePayload, 'utf8'),
        });
        res.end(ssePayload);
        return;
      }
    }

    sendJson(404, {
      error: { message: `Unknown stub route ${method} ${pathname}` },
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function createMockMiniMaxOAuthHarness(): {
  readonly accessTokenSecret: string;
  readonly refreshTokenSecret: string;
  allowGrant: boolean;
  revokedTokens: string[];
  readonly factory: (region: 'cn' | 'en') => OAuthClient;
} {
  const accessTokenSecret = 'mm-oauth-secret-access-token-do-not-leak-7788';
  const refreshTokenSecret = 'mm-oauth-secret-refresh-token-do-not-leak-9900';
  const harness = {
    accessTokenSecret,
    refreshTokenSecret,
    allowGrant: false,
    revokedTokens: [] as string[],
    factory: (region: 'cn' | 'en'): OAuthClient => ({
      async startDeviceAuthorization() {
        const origin =
          region === 'en'
            ? 'https://account.minimax.io'
            : 'https://account.minimax.cn';
        const code = region === 'en' ? 'GLBL-4242' : 'CN01-8888';
        return {
          deviceCode: `dev-code-${region}`,
          codeVerifier: `verifier-${region}-stub`,
          userCode: code,
          verificationUri: `${origin}/device`,
          verificationUriComplete: `${origin}/device?user_code=${code}`,
          expiresInSec: 300,
          intervalSec: 1,
        };
      },
      async pollDeviceToken(_authorization, options) {
        while (!harness.allowGrant) {
          if (options?.signal?.aborted) {
            throw new AuthLoginCancelledError();
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 25);
            options?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
        }
        if (options?.signal?.aborted) {
          throw new AuthLoginCancelledError();
        }
        return {
          accessToken: accessTokenSecret,
          refreshToken: refreshTokenSecret,
          tokenType: 'Bearer',
          scopes: [...MCODE_OAUTH_SCOPES],
          audience: MCODE_OAUTH_AUDIENCE,
          expiresInSec: 3600,
        };
      },
      async refreshToken() {
        return {
          accessToken: `${accessTokenSecret}-refreshed`,
          refreshToken: refreshTokenSecret,
          tokenType: 'Bearer',
          scopes: [...MCODE_OAUTH_SCOPES],
          audience: MCODE_OAUTH_AUDIENCE,
          expiresInSec: 3600,
        };
      },
      async revokeToken(refreshToken: string) {
        harness.revokedTokens.push(refreshToken);
      },
    }),
  };
  return harness;
}

function parseVerifyArgs(argv: readonly string[]): {
  readonly dataDir?: string;
  readonly keepDataDir: boolean;
} {
  let dataDir: string | undefined;
  let keepDataDir = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      dataDir = argv[++i];
    } else if (arg?.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--keep-data-dir') {
      keepDataDir = true;
    }
  }
  return { dataDir, keepDataDir };
}

/**
 * Resolves a 100% exclusive per-run workspace under a safe parent directory:
 * - Treats externally supplied `--data-dir`, `TINY_BUNNY_DATA_DIR`, or `MINIMAX_DATA_DIR` strictly
 *   as a parent container and creates a brand-new unique `p1-account-run-*` child via `mkdtempSync`.
 * - Never writes into, overwrites, or deletes pre-existing files in the caller's external directory.
 */
function resolveVerifyWorkspace(options: {
  readonly explicitDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): { readonly parentDir: string; readonly runRoot: string } {
  const env = options.env ?? process.env;
  const externalDir =
    options.explicitDir?.trim() ||
    env.TINY_BUNNY_DATA_DIR?.trim() ||
    env.MINIMAX_DATA_DIR?.trim();
  const parentDir = externalDir
    ? assertSafeIsolatedDataDir(externalDir)
    : path.dirname(resolveIsolatedDataDir(undefined, 'p1-account-base'));
  mkdirSync(parentDir, { recursive: true });
  const runRoot = assertSafeIsolatedDataDir(
    mkdtempSync(path.join(parentDir, 'p1-account-run-')),
  );
  return { parentDir, runRoot };
}

export async function runP1AccountVerify(
  cliOptions: {
    readonly dataDir?: string;
    readonly keepDataDir?: boolean;
  } = {},
): Promise<void> {
  const { runRoot } = resolveVerifyWorkspace({
    explicitDir: cliOptions.dataDir,
  });

  // Enter try/finally immediately after creating `runRoot` so even early initialization
  // failures never leave an orphaned temporary workspace behind.
  const savedEnv: Record<string, string | undefined> = {
    MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
    MINIMAX_CODING_API_KEY: process.env.MINIMAX_CODING_API_KEY,
  };
  let stub: Awaited<ReturnType<typeof startFourProtocolStubServer>> | undefined;
  let server1: Awaited<ReturnType<typeof startCoreServer>> | undefined;
  let server2: Awaited<ReturnType<typeof startCoreServer>> | undefined;

  try {
    const dataDir = path.join(runRoot, 'main-run');
    mkdirSync(dataDir, { recursive: true });

    const checks: string[] = [];
    const pass = (label: string) => {
      checks.push(label);
      console.log(`[PASS] ${label}`);
    };

    // #1 CRITICAL self-check: external directory containing pre-existing user files is NEVER modified or deleted.
    const simExternalParent = mkdtempSync(
      path.join(runRoot, 'external-parent-guard-'),
    );
    const sentinelFile = path.join(simExternalParent, 'notes.txt');
    writeFileSync(
      sentinelFile,
      'pre-existing-user-notes-must-stay-intact\n',
      'utf8',
    );
    const probeWorkspace = resolveVerifyWorkspace({
      env: { MINIMAX_DATA_DIR: simExternalParent },
    });
    assert.notEqual(
      path.resolve(probeWorkspace.runRoot),
      path.resolve(simExternalParent),
      'Verification workspace must be an exclusive child inside external MINIMAX_DATA_DIR, never the directory itself',
    );
    assert.equal(
      path.resolve(path.dirname(probeWorkspace.runRoot)),
      path.resolve(simExternalParent),
      'Exclusive verification workspace must be nested inside the supplied external parent',
    );
    rmSync(probeWorkspace.runRoot, { recursive: true, force: true });
    assert.equal(
      readFileSync(sentinelFile, 'utf8'),
      'pre-existing-user-notes-must-stay-intact\n',
      'Pre-existing notes.txt in external directory must remain 100% untouched after workspace cleanup',
    );

    // Snapshot ~/.minimax state before test to prove zero-touch isolation.
    const homeMinimaxDir = path.join(homedir(), '.minimax');
    const homeMinimaxBefore = existsSync(homeMinimaxDir)
      ? statSync(homeMinimaxDir).mtimeMs
      : null;

    // Clear MiniMax env vars so tests control env detection deterministically.
    delete process.env.MINIMAX_API_KEY;
    delete process.env.MINIMAX_CODING_API_KEY;

    stub = await startFourProtocolStubServer();
    const oauthHarness = createMockMiniMaxOAuthHarness();

    const assertZeroSecretsInBody = (body: string, context: string) => {
      for (const secret of [
        ...Object.values(PROTOCOL_SECRETS),
        oauthHarness.accessTokenSecret,
        oauthHarness.refreshTokenSecret,
        'sk-minimax-saved-secret-555',
        'sk-env-probe-secret-666',
        'x-custom-secret-header-val-777',
      ]) {
        assert.ok(
          !body.includes(secret),
          `Secret leaked in HTTP response (${context})`,
        );
      }
    };

    // 1. Zero MiniMax Key startup + status & presets read
    server1 = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
      miniMaxOAuthClientFactory: oauthHarness.factory,
    });
    assert.equal(
      server1.engine.isLiveRuntimeActive,
      true,
      'Live runtime must start with zero MiniMax key',
    );

    const initialStatusRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/account/status',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(initialStatusRes.status, 200);
    assertZeroSecretsInBody(initialStatusRes.body, 'initial status');
    const initialStatus = initialStatusRes.json<CliAccountStatus>();
    assert.equal(initialStatus.minimax.source, 'token_plan');
    assert.equal(initialStatus.minimax.apiKeySource, 'none');
    assert.equal(initialStatus.minimax.oauth.state, 'signed-out');
    assert.ok(
      ['signed-out', 'unavailable', 'signed-in'].includes(
        initialStatus.codex.state,
      ),
      `Unexpected Codex status: ${initialStatus.codex.state}`,
    );

    const presetsRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/account/provider-presets',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(presetsRes.status, 200);
    const presets = presetsRes.json<CliProviderPreset[]>();
    assert.ok(Array.isArray(presets), 'Provider presets must be an array');
    pass('Zero MiniMax Key startup, initial status & presets verified');

    // 2. All 4 Protocols: discover, candidate save (with live connectivity test), test, update, expectedRevision 409, delete
    const protocolFixtures: ReadonlyArray<{
      readonly protocol: CliProviderProtocol;
      readonly name: string;
      readonly baseUrl: string;
      readonly expectedModelId: string;
    }> = [
      {
        protocol: 'openai-completions',
        name: 'Stub OpenAI Comp',
        baseUrl: `${stub.baseUrl}/openai-comp/v1`,
        expectedModelId: 'comp-fast',
      },
      {
        protocol: 'openai-responses',
        name: 'Stub OpenAI Resp',
        baseUrl: `${stub.baseUrl}/openai-resp/v1`,
        expectedModelId: 'resp-pro',
      },
      {
        protocol: 'anthropic-messages',
        name: 'Stub Anthropic',
        baseUrl: `${stub.baseUrl}/anthropic`,
        expectedModelId: 'claude-stub-sonnet',
      },
      {
        protocol: 'google-generative-ai',
        name: 'Stub Google Gemini',
        baseUrl: `${stub.baseUrl}/google/v1beta`,
        expectedModelId: 'gemini-stub-pro',
      },
    ];

    const createdProviders = new Map<CliProviderProtocol, CliProviderView>();
    for (const fixture of protocolFixtures) {
      const discoverRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/account/providers/discover',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({
          target: { kind: 'new' },
          provider: {
            name: fixture.name,
            protocol: fixture.protocol,
            baseUrl: fixture.baseUrl,
            enabled: true,
            models: [],
            apiKey: PROTOCOL_SECRETS[fixture.protocol],
            headers: { 'X-Stub-Secret': 'x-custom-secret-header-val-777' },
          },
        }),
      });
      assert.equal(
        discoverRes.status,
        200,
        `Discover failed for ${fixture.protocol}: ${discoverRes.status} ${discoverRes.body}`,
      );
      assertZeroSecretsInBody(discoverRes.body, `discover ${fixture.protocol}`);
      const candidate = discoverRes.json<CliProviderCandidate>();
      assert.ok(candidate.candidateId.startsWith('cand-'));
      assert.ok(
        candidate.models.some((m) => m.id === fixture.expectedModelId),
        `Expected model ${fixture.expectedModelId} in discovered models for ${fixture.protocol}: ${JSON.stringify(candidate.models)}`,
      );

      const saveRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/account/providers/candidates/${encodeURIComponent(candidate.candidateId)}/save`,
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({
          target: { kind: 'new' },
          modelIds: candidate.models.map((m) => m.id),
        }),
      });
      assert.equal(
        saveRes.status,
        200,
        `Save candidate failed for ${fixture.protocol}: ${saveRes.status} ${saveRes.body}`,
      );
      assertZeroSecretsInBody(saveRes.body, `save ${fixture.protocol}`);
      const savedView = saveRes.json<CliProviderView>();
      assert.equal(savedView.protocol, fixture.protocol);
      assert.equal(savedView.keyConfigured, true);
      assert.ok(
        savedView.revision.length > 0,
        `Provider revision must be non-empty for ${fixture.protocol}`,
      );
      createdProviders.set(fixture.protocol, savedView);

      // #23: Idempotent retry on identical candidateId + target + modelIds returns cached view instead of 404.
      if (fixture.protocol === 'openai-completions') {
        const retrySaveRes = await rawHttpRequest({
          port: server1.port,
          method: 'POST',
          path: `/v1/cli/account/providers/candidates/${encodeURIComponent(candidate.candidateId)}/save`,
          headers: authHeaders(server1.ownerToken, server1.port),
          body: JSON.stringify({
            target: { kind: 'new' },
            modelIds: candidate.models.map((m) => m.id),
          }),
        });
        assert.equal(
          retrySaveRes.status,
          200,
          'Retrying identical candidate save must succeed idempotently',
        );
        assert.equal(retrySaveRes.json<CliProviderView>().id, savedView.id);
      }

      // Connectivity test: valid model -> ok: true
      const testOkRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/account/providers/${encodeURIComponent(savedView.id)}/test`,
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({ modelId: fixture.expectedModelId }),
      });
      assert.equal(testOkRes.status, 200);
      assert.deepEqual(
        testOkRes.json<CliProviderTestResult>(),
        { ok: true },
        `Connectivity test must succeed for ${fixture.protocol}`,
      );

      // Negative connectivity test: unknown model -> model-unavailable
      const testMissingRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: `/v1/cli/account/providers/${encodeURIComponent(savedView.id)}/test`,
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({ modelId: 'missing-model' }),
      });
      assert.equal(testMissingRes.status, 200);
      const missingOutcome = testMissingRes.json<CliProviderTestResult>();
      assert.equal(missingOutcome.ok, false);
    }

    // Verify expectedRevision 409 conflict & valid update + delete on openai-responses
    const respProvider = createdProviders.get('openai-responses');
    assert.ok(respProvider, 'Expected openai-responses provider');
    const staleUpdateRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/account/providers/${encodeURIComponent(respProvider.id)}`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        expectedRevision: 'stale-revision-999',
        provider: {
          name: 'Stale Rename',
          protocol: 'openai-responses',
          baseUrl: respProvider.baseUrl,
          enabled: true,
          models: respProvider.models,
        },
      }),
    });
    assert.equal(
      staleUpdateRes.status,
      409,
      'Update with stale expectedRevision must return 409',
    );

    const okUpdateRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: `/v1/cli/account/providers/${encodeURIComponent(respProvider.id)}`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        expectedRevision: respProvider.revision,
        provider: {
          name: 'Stub OpenAI Resp Renamed',
          protocol: 'openai-responses',
          baseUrl: respProvider.baseUrl,
          enabled: true,
          models: respProvider.models,
        },
      }),
    });
    assert.equal(
      okUpdateRes.status,
      200,
      `Expected 200 updating provider, got ${okUpdateRes.body}`,
    );
    assertZeroSecretsInBody(okUpdateRes.body, 'update provider');
    const updatedRespProvider = okUpdateRes.json<CliProviderView>();
    assert.equal(updatedRespProvider.name, 'Stub OpenAI Resp Renamed');
    assert.notEqual(
      updatedRespProvider.revision,
      respProvider.revision,
      'Revision must rotate on update',
    );

    // Negative connectivity test: bad key -> unauthorized
    const badKeyCreateRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/providers',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        name: 'Bad Key Comp',
        protocol: 'openai-completions',
        baseUrl: `${stub.baseUrl}/openai-comp/v1`,
        enabled: true,
        models: [{ id: 'comp-fast' }],
        apiKey: 'sk-wrong-key',
      }),
    });
    assert.equal(badKeyCreateRes.status, 200);
    const badKeyProvider = badKeyCreateRes.json<CliProviderView>();
    const badKeyTestRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: `/v1/cli/account/providers/${encodeURIComponent(badKeyProvider.id)}/test`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ modelId: 'comp-fast' }),
    });
    assert.deepEqual(badKeyTestRes.json<CliProviderTestResult>(), {
      ok: false,
      code: 'unauthorized',
    });

    // Stale delete -> 409; valid delete -> 204
    const staleDeleteRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: `/v1/cli/account/providers/${encodeURIComponent(badKeyProvider.id)}`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ expectedRevision: 'stale-rev' }),
    });
    assert.equal(
      staleDeleteRes.status,
      409,
      'Delete with stale expectedRevision must return 409',
    );

    const okDeleteRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: `/v1/cli/account/providers/${encodeURIComponent(badKeyProvider.id)}`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ expectedRevision: badKeyProvider.revision }),
    });
    assert.equal(okDeleteRes.status, 204);
    pass(
      'All 4 protocols (completions/responses/anthropic/google) discover, save, test, revision-409 & delete verified',
    );

    // 3. Model catalog, selection (variant:'' preserved vs failure not swallowed), favorite & Advisor
    const modelsRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/account/models',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(modelsRes.status, 200);
    assertZeroSecretsInBody(modelsRes.body, 'list models');
    const modelOptions = modelsRes.json<CliModelOption[]>();
    const compProvider = createdProviders.get('openai-completions');
    const anthProvider = createdProviders.get('anthropic-messages');
    assert.ok(compProvider, 'Expected openai-completions provider');
    assert.ok(anthProvider, 'Expected anthropic-messages provider');
    assert.ok(
      modelOptions.some(
        (m) => m.providerId === compProvider.id && m.modelId === 'comp-fast',
      ),
      'Custom openai-completions model must appear in runtime model catalog',
    );
    assert.ok(
      modelOptions.some(
        (m) =>
          m.providerId === anthProvider.id &&
          m.modelId === 'claude-stub-sonnet',
      ),
      'Custom anthropic-messages model must appear in runtime model catalog',
    );

    // Invalid model selection must fail cleanly (never swallowed)
    const badSelectRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/models/select',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        selection: {
          providerId: compProvider.id,
          modelId: 'nonexistent-model',
        },
      }),
    });
    assert.ok(
      badSelectRes.status >= 400 && badSelectRes.status < 500,
      `Selecting invalid model must reject with 4xx, got ${badSelectRes.status}`,
    );

    // Select valid model with explicit variant: '' (thinking explicitly off)
    const selectOffRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/models/select',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        selection: {
          providerId: compProvider.id,
          modelId: 'comp-fast',
          variant: '',
        },
      }),
    });
    assert.equal(
      selectOffRes.status,
      200,
      `Expected 200 selecting model, got ${selectOffRes.body}`,
    );
    const selectedOff = selectOffRes.json<CliModelSelection>();
    assert.equal(selectedOff.providerId, compProvider.id);
    assert.equal(selectedOff.modelId, 'comp-fast');
    assert.strictEqual(
      selectedOff.variant,
      '',
      'Explicit empty-string variant must be preserved',
    );

    // Session-scoped selection on bunny conversation (#8: distinct from global default)
    const selectBunnyRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/models/select',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        conversationId: 'bunny',
        selection: {
          providerId: anthProvider.id,
          modelId: 'claude-stub-sonnet',
        },
      }),
    });
    assert.equal(selectBunnyRes.status, 200);

    // #8: listModels(global) vs listModels(conversationId=bunny) must report distinct selected models
    const globalModelsAfter = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/account/models',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliModelOption[]>();
    const bunnyModelsAfter = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/account/models?conversationId=bunny',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliModelOption[]>();
    const selectedGlobal = globalModelsAfter.find((m) => m.selected);
    const selectedBunny = bunnyModelsAfter.find((m) => m.selected);
    assert.equal(selectedGlobal?.providerId, compProvider.id);
    assert.equal(selectedGlobal?.modelId, 'comp-fast');
    assert.equal(selectedBunny?.providerId, anthProvider.id);
    assert.equal(selectedBunny?.modelId, 'claude-stub-sonnet');

    // #19: Editing Planner/Worker roles via legacy PUT /v1/settings must NOT clobber Bunny's per-session model
    const currentSettings = server1.engine.getSettings();
    const updatePlannerOnlyRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/settings',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        kind: 'models',
        roles: {
          ...currentSettings.models.roles,
          planner: { providerId: compProvider.id, modelId: 'comp-reason' },
        },
      }),
    });
    assert.equal(updatePlannerOnlyRes.status, 200);
    const bunnyModelsAfterPlannerEdit = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/account/models?conversationId=bunny',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliModelOption[]>();
    const bunnyStillAnth = bunnyModelsAfterPlannerEdit.find((m) => m.selected);
    assert.equal(
      bunnyStillAnth?.modelId,
      'claude-stub-sonnet',
      'Updating Planner role must not overwrite Bunny session-scoped CLI model selection',
    );

    // #20: Advisor selection must explicitly reject unsupported `variant` rather than silently dropping it
    const badAdvisorVariantRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/account/advisor/model',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        model: {
          providerId: anthProvider.id,
          modelId: 'claude-stub-sonnet',
          variant: '',
        },
      }),
    });
    assert.equal(badAdvisorVariantRes.status, 400);

    // Model favorite toggle
    const favRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/models/favorite',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        providerId: compProvider.id,
        modelId: 'comp-fast',
        favorite: true,
      }),
    });
    assert.equal(favRes.status, 200);
    assert.deepEqual(favRes.json(), { favorite: true });

    // Independent Advisor: read -> select -> disable (keeps model) -> re-enable
    const advisorInit = (
      await rawHttpRequest({
        port: server1.port,
        method: 'GET',
        path: '/v1/cli/account/advisor',
        headers: authHeaders(server1.ownerToken, server1.port),
      })
    ).json<CliAdvisorState>();
    assert.equal(advisorInit.enabled, false);

    const advisorSelectRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/account/advisor/model',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        model: {
          providerId: anthProvider.id,
          modelId: 'claude-stub-sonnet',
        },
      }),
    });
    assert.equal(
      advisorSelectRes.status,
      200,
      `Advisor select failed: ${advisorSelectRes.body}`,
    );
    const advisorSelected = advisorSelectRes.json<CliAdvisorState>();
    assert.equal(advisorSelected.enabled, true);
    assert.equal(advisorSelected.model?.providerId, anthProvider.id);
    assert.equal(advisorSelected.model?.modelId, 'claude-stub-sonnet');

    const advisorDisabled = (
      await rawHttpRequest({
        port: server1.port,
        method: 'PUT',
        path: '/v1/cli/account/advisor/enabled',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({ enabled: false }),
      })
    ).json<CliAdvisorState>();
    assert.equal(advisorDisabled.enabled, false);
    assert.equal(
      advisorDisabled.model?.modelId,
      'claude-stub-sonnet',
      'Disabling advisor must retain its configured model for re-enabling',
    );

    const advisorReEnabled = (
      await rawHttpRequest({
        port: server1.port,
        method: 'PUT',
        path: '/v1/cli/account/advisor/enabled',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({ enabled: true }),
      })
    ).json<CliAdvisorState>();
    assert.equal(advisorReEnabled.enabled, true);
    assert.equal(advisorReEnabled.model?.modelId, 'claude-stub-sonnet');
    pass(
      'Model catalog, variant:"" selection, error propagation, favorites & independent Advisor verified',
    );

    // 4. MiniMax source switching (saveAndUse:false preserves Token Plan!), restricted baseURL, key deletion & env detection
    const saveMmKeyRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/account/minimax/api-key',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        apiKey: 'sk-minimax-saved-secret-555',
        saveAndUse: false,
      }),
    });
    assert.equal(saveMmKeyRes.status, 200);
    assertZeroSecretsInBody(saveMmKeyRes.body, 'set minimax api key');
    const afterMmSave = saveMmKeyRes.json<CliAccountStatus>();
    assert.equal(
      afterMmSave.minimax.source,
      'token_plan',
      'Saving MiniMax API key with saveAndUse:false must NOT overwrite token_plan',
    );
    assert.equal(afterMmSave.minimax.apiKeySource, 'saved');

    const switchToApiRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/account/minimax/source',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ source: 'minimax_api_key' }),
    });
    assert.equal(switchToApiRes.status, 200);
    assert.equal(
      switchToApiRes.json<CliAccountStatus>().minimax.source,
      'minimax_api_key',
    );

    // Restricted minimax_api.baseURL rejects non-loopback http:// and persists valid https:// / loopback URL
    const badBaseUrlRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/account/minimax/base-url',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ baseUrl: 'http://evil.example.com/v1' }),
    });
    assert.equal(badBaseUrlRes.status, 400);

    const okBaseUrlRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/account/minimax/base-url',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ baseUrl: `${stub.baseUrl}/anthropic` }),
    });
    assert.equal(okBaseUrlRes.status, 200);
    const configYamlText = readFileSync(
      path.join(dataDir, 'config.yaml'),
      'utf8',
    );
    assert.ok(
      configYamlText.includes(`${stub.baseUrl}/anthropic`),
      'minimax_api.baseURL must persist in config.yaml',
    );

    const clearBaseUrlRes = await rawHttpRequest({
      port: server1.port,
      method: 'PUT',
      path: '/v1/cli/account/minimax/base-url',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ baseUrl: null }),
    });
    assert.equal(clearBaseUrlRes.status, 200);

    // Delete MiniMax API key -> switches back to token_plan and clears saved key
    const delMmKeyRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: '/v1/cli/account/minimax/api-key',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(delMmKeyRes.status, 200);
    const afterMmDel = delMmKeyRes.json<CliAccountStatus>();
    assert.equal(afterMmDel.minimax.source, 'token_plan');
    assert.equal(afterMmDel.minimax.apiKeySource, 'none');

    // Honest environment variable detection after local key deletion
    process.env.MINIMAX_API_KEY = 'sk-env-probe-secret-666';
    const envStatusRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/account/status',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assert.equal(envStatusRes.status, 200);
    assertZeroSecretsInBody(envStatusRes.body, 'env minimax status');
    assert.equal(
      envStatusRes.json<CliAccountStatus>().minimax.apiKeySource,
      'environment',
    );
    delete process.env.MINIMAX_API_KEY;
    pass(
      'MiniMax token_plan vs api_key switching, restricted baseURL, key deletion & env detection verified',
    );

    // 5. MiniMax OAuth state machine (cn manual -> cancel -> global browser -> signed-in -> logout, zero token leak, Codex isolated)
    oauthHarness.allowGrant = false;
    const startManualRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/oauth/start',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        provider: 'minimax',
        region: 'cn',
        interaction: 'manual',
      }),
    });
    assert.equal(startManualRes.status, 200);
    assertZeroSecretsInBody(startManualRes.body, 'oauth start manual');
    const manualStarted = startManualRes.json<CoreOAuthStartResponse>();
    assert.equal(manualStarted.state.state, 'authorizing');
    assert.equal(manualStarted.state.interaction, 'manual');
    assert.equal(manualStarted.launch?.userCode, 'CN01-8888');
    assert.ok(
      manualStarted.launch?.verificationUrl?.includes('account.minimax.cn'),
    );

    const cancelManualRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/oauth/cancel',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        provider: 'minimax',
        attemptId: manualStarted.state.attemptId,
      }),
    });
    assert.equal(cancelManualRes.status, 200);
    assert.equal(cancelManualRes.json<CliOAuthState>().state, 'cancelled');

    oauthHarness.allowGrant = true;
    const startBrowserRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/oauth/start',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        provider: 'minimax',
        region: 'global',
        interaction: 'browser',
      }),
    });
    assert.equal(startBrowserRes.status, 200);
    assertZeroSecretsInBody(startBrowserRes.body, 'oauth start global');
    const browserStarted = startBrowserRes.json<CoreOAuthStartResponse>();
    let finalOAuthState = browserStarted.state;
    if (finalOAuthState.state === 'authorizing') {
      const completeRes = await rawHttpRequest({
        port: server1.port,
        method: 'POST',
        path: '/v1/cli/account/oauth/complete',
        headers: authHeaders(server1.ownerToken, server1.port),
        body: JSON.stringify({
          provider: 'minimax',
          attemptId: finalOAuthState.attemptId,
        }),
      });
      assert.equal(completeRes.status, 200);
      assertZeroSecretsInBody(completeRes.body, 'oauth complete');
      finalOAuthState = completeRes.json<CliOAuthState>();
    }
    assert.equal(finalOAuthState.state, 'signed-in');
    assert.equal(
      server1.engine.cliAccount.getRuntimeAuthContext()?.accessToken,
      oauthHarness.accessTokenSecret,
      'Runtime authContextGetter must project active MiniMax OAuth access token internally',
    );

    const statusSignedInRes = await rawHttpRequest({
      port: server1.port,
      method: 'GET',
      path: '/v1/cli/account/status',
      headers: authHeaders(server1.ownerToken, server1.port),
    });
    assertZeroSecretsInBody(statusSignedInRes.body, 'status signed-in');
    const signedInStatus = statusSignedInRes.json<CliAccountStatus>();
    assert.equal(signedInStatus.minimax.oauth.state, 'signed-in');
    assert.notEqual(
      signedInStatus.codex.state,
      'signed-in',
      'MiniMax OAuth must stay strictly isolated from Codex OAuth',
    );

    const logoutRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/oauth/logout',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ provider: 'minimax' }),
    });
    assert.equal(logoutRes.status, 200);
    assertZeroSecretsInBody(logoutRes.body, 'oauth logout');
    const loggedOut = logoutRes.json<CoreOAuthLogoutResponse>();
    assert.equal(loggedOut.state.state, 'signed-out');
    assert.ok(loggedOut.logoutUrl?.includes('account.minimax.io'));
    assert.equal(server1.engine.cliAccount.getRuntimeAuthContext(), undefined);
    assert.ok(
      oauthHarness.revokedTokens.includes(oauthHarness.refreshTokenSecret),
      'MiniMax logout must revoke the stored refresh token',
    );
    pass(
      'MiniMax OAuth state machine (cn/global, manual/browser, cancel, login, logout), zero token leak & Codex isolation verified',
    );

    // 6. Restart read-back with runtimeMode:'auto' + ZERO MiniMax Key live execution for Bunny & MiniApp
    await server1.close();
    server1 = undefined;

    server2 = await startCoreServer({
      dataDir,
      runtimeMode: 'auto',
      enableLiveMcp: false,
      writeIpcFile: false,
      miniMaxOAuthClientFactory: oauthHarness.factory,
    });
    assert.equal(
      server2.engine.isLiveRuntimeActive,
      true,
      'Restarted Core in auto mode must activate live runtime from persisted 4-protocol custom providers with zero MiniMax key',
    );

    const persistedProvidersRes = await rawHttpRequest({
      port: server2.port,
      method: 'GET',
      path: '/v1/cli/account/providers',
      headers: authHeaders(server2.ownerToken, server2.port),
    });
    assert.equal(persistedProvidersRes.status, 200);
    assertZeroSecretsInBody(
      persistedProvidersRes.body,
      'persisted providers after restart',
    );
    const persistedProviders = persistedProvidersRes.json<CliProviderView[]>();
    assert.equal(
      persistedProviders.length,
      4,
      'All 4 protocol providers must survive Core restart',
    );
    for (const proto of [
      'openai-completions',
      'openai-responses',
      'anthropic-messages',
      'google-generative-ai',
    ] as const) {
      assert.ok(
        persistedProviders.some((p) => p.protocol === proto && p.keyConfigured),
        `Protocol ${proto} must persist with keyConfigured:true across restart`,
      );
    }

    const persistedAdvisor = (
      await rawHttpRequest({
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/account/advisor',
        headers: authHeaders(server2.ownerToken, server2.port),
      })
    ).json<CliAdvisorState>();
    assert.equal(persistedAdvisor.enabled, true);
    assert.equal(persistedAdvisor.model?.modelId, 'claude-stub-sonnet');

    const persistedStatus = (
      await rawHttpRequest({
        port: server2.port,
        method: 'GET',
        path: '/v1/cli/account/status',
        headers: authHeaders(server2.ownerToken, server2.port),
      })
    ).json<CliAccountStatus>();
    assert.equal(
      persistedStatus.minimax.apiKeySource,
      'none',
      'Deleted MiniMax key must not resurrect after restart',
    );
    assert.equal(persistedStatus.minimax.oauth.state, 'signed-out');

    // Verify zero-MiniMax-Key live execution path for BOTH Bunny main chat AND MiniApp detail chat
    const liveHost2 = server2.engine.getLiveRuntimeHost();
    assert.ok(liveHost2, 'Live host must be active on restarted server');
    const liveSentSessionIds: string[] = [];
    liveHost2.cliService.sendMessage = (async (req: { id: string }) => {
      liveSentSessionIds.push(req.id);
      return {
        ok: true as const,
        source: (async function* () {
          yield {
            dataJson: JSON.stringify({
              type: 'agent_message',
              agent_message: {
                role: 'assistant',
                content: 'Custom provider live reply.',
              },
            }),
          };
          yield { dataJson: '[DONE]' };
        })(),
      };
    }) as typeof liveHost2.cliService.sendMessage;

    await rawHttpRequest({
      port: server2.port,
      method: 'POST',
      path: '/v1/conversations/bunny/messages',
      headers: authHeaders(server2.ownerToken, server2.port),
      body: JSON.stringify({
        requestId: 'req-p1a-bunny-live',
        deliveryMode: 'send',
        text: 'Hello Bunny on custom provider',
        attachments: [],
        folders: [],
      }),
    });
    await rawHttpRequest({
      port: server2.port,
      method: 'POST',
      path: '/v1/conversations/miniapp%3Acustomapp/messages',
      headers: authHeaders(server2.ownerToken, server2.port),
      body: JSON.stringify({
        requestId: 'req-p1a-app-live',
        deliveryMode: 'send',
        text: 'Hello MiniApp on custom provider',
        attachments: [],
        folders: [],
      }),
    });
    await server2.engine.waitForIdle();
    assert.equal(
      liveSentSessionIds.length,
      2,
      'Both Bunny and MiniApp turns must execute via live runtime with zero MiniMax key',
    );
    assert.notEqual(
      liveSentSessionIds[0],
      liveSentSessionIds[1],
      'Bunny and MiniApp must run on isolated live sessions',
    );

    // #3 & #35: Settings providers merge CLI custom providers & capabilityTiers worker falls back to runnable CLI model
    const mergedSettings = server2.engine.getSettings();
    assert.ok(
      mergedSettings.models.providers.some(
        (p) => p.id === compProvider.id && p.models.includes('comp-fast'),
      ),
      'getSettings().models.providers must include enabled CLI custom providers for role selectors',
    );
    assert.ok(
      server2.engine.capabilityTiers?.roles.workerLite.model?.includes(
        compProvider.id,
      ),
      `Worker role must fall back to runnable CLI custom provider when MiniMax has no credentials; got ${server2.engine.capabilityTiers?.roles.workerLite.model}`,
    );

    // #2 & #4: MiniApp Agent Gateway models & live execution must work with CLI-only custom provider (zero legacy keys)
    const customAppPluginDir = path.join(dataDir, 'plugins', 'customapp');
    mkdirSync(path.join(customAppPluginDir, '.minimax-plugin'), {
      recursive: true,
    });
    mkdirSync(path.join(customAppPluginDir, 'miniapp'), { recursive: true });
    writeFileSync(
      path.join(customAppPluginDir, '.minimax-plugin', 'plugin.json'),
      JSON.stringify({ name: 'customapp', displayName: 'Custom App' }),
      'utf8',
    );
    writeFileSync(
      path.join(customAppPluginDir, 'miniapp', 'miniapp.json'),
      JSON.stringify({ agentAccess: ['session.run', 'session.read'] }),
      'utf8',
    );
    const miniAppAgentModels = server2.engine.handleMiniAppAgentModels(
      'customapp',
      {
        inChat: true,
      },
    );
    assert.ok(
      miniAppAgentModels.models.some(
        (m) => m.providerId === compProvider.id && m.modelId === 'comp-fast',
      ),
      'MiniApp Agent models catalog must include CLI custom provider models',
    );
    assert.equal(
      miniAppAgentModels.default.providerId,
      compProvider.id,
      'MiniApp Agent default model must fall back to runnable CLI custom provider',
    );
    const liveMiniAppAgentRun = await server2.engine.handleMiniAppAgentRun(
      'customapp',
      {
        text: 'Run via MiniApp agent gateway on CLI custom provider',
        inChat: true,
      },
    );
    assert.equal(
      liveMiniAppAgentRun.status,
      'finished',
      'MiniApp Agent Gateway must execute live with CLI-only custom provider (never AGENT_UNAVAILABLE)',
    );

    // Verify ~/.minimax was completely untouched
    const homeMinimaxAfter = existsSync(homeMinimaxDir)
      ? statSync(homeMinimaxDir).mtimeMs
      : null;
    assert.equal(
      homeMinimaxAfter,
      homeMinimaxBefore,
      '~/.minimax must remain completely untouched by isolated P1-A verification',
    );
    pass(
      'Restart persistence, zero-MiniMax-Key Bunny/MiniApp/AgentGateway live execution, role fallback & ~/.minimax isolation verified',
    );

    // 7. Margo R1/R2 dedicated lifecycle regressions:
    // (#5) OAuth-only user cold restart auto-recovers online without opening Settings
    // (#6) Legacy saved MiniMax key first-time migration preserves BYOK source vs explicit token_plan
    // (R2 dfe2a41d42cc) token_plan + saveAndUse:false must NOT steal fallback away from custom provider
    // (R2 7384d1455752) Codex OAuth-only user activates live runtime and appears in runnable catalog
    // (R2 424abf869603 / ec7c8cd39420) Built-in-named CLI provider stays visible in getSettings() & grantFolder()
    const oauthOnlyDir = path.join(runRoot, 'r1-oauth-only-restart');
    const oauthOnlyHarness = createMockMiniMaxOAuthHarness();
    oauthOnlyHarness.allowGrant = true;
    const oauthOnlyServer1 = await startCoreServer({
      dataDir: oauthOnlyDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
      miniMaxOAuthClientFactory: oauthOnlyHarness.factory,
    });
    let oauthOnlyServer2:
      | Awaited<ReturnType<typeof startCoreServer>>
      | undefined;
    try {
      const startRes = (
        await rawHttpRequest({
          port: oauthOnlyServer1.port,
          method: 'POST',
          path: '/v1/cli/account/oauth/start',
          headers: authHeaders(
            oauthOnlyServer1.ownerToken,
            oauthOnlyServer1.port,
          ),
          body: JSON.stringify({
            provider: 'minimax',
            region: 'global',
            interaction: 'browser',
          }),
        })
      ).json<CoreOAuthStartResponse>();
      if (startRes.state.state === 'authorizing') {
        await rawHttpRequest({
          port: oauthOnlyServer1.port,
          method: 'POST',
          path: '/v1/cli/account/oauth/complete',
          headers: authHeaders(
            oauthOnlyServer1.ownerToken,
            oauthOnlyServer1.port,
          ),
          body: JSON.stringify({
            provider: 'minimax',
            attemptId: startRes.state.attemptId,
          }),
        });
      }
      await oauthOnlyServer1.close();

      // Cold restart in `auto` mode WITHOUT calling GET /v1/cli/account/status first!
      oauthOnlyServer2 = await startCoreServer({
        dataDir: oauthOnlyDir,
        runtimeMode: 'auto',
        enableLiveMcp: false,
        writeIpcFile: false,
        miniMaxOAuthClientFactory: oauthOnlyHarness.factory,
      });
      assert.equal(
        oauthOnlyServer2.engine.isLiveRuntimeActive,
        true,
        'OAuth-only user must auto-recover live runtime on cold restart without opening Settings',
      );
      assert.equal(
        oauthOnlyServer2.engine.cliAccount.getRuntimeAuthContext()?.accessToken,
        oauthOnlyHarness.accessTokenSecret,
        'Restored MiniMax Global OAuth lease must be active immediately after restart',
      );
    } finally {
      await oauthOnlyServer1.close().catch(() => undefined);
      await oauthOnlyServer2?.close().catch(() => undefined);
    }

    // #46: Stale legacy private-secrets.json apiKeys must NEVER be migrated or resurrected on fresh install.
    const noLegacyResurrectDir = path.join(
      runRoot,
      'w1-no-legacy-key-resurrection',
    );
    mkdirSync(noLegacyResurrectDir, { recursive: true });
    writeFileSync(
      path.join(noLegacyResurrectDir, 'private-secrets.json'),
      `${JSON.stringify({ apiKeys: { minimax: 'sk-legacy-minimax-must-not-resurrect-111' }, removedEnvProviders: [], folderPaths: {}, folderGrantGenerations: {} }, null, 2)}\n`,
      'utf8',
    );
    const noLegacyServer = await startCoreServer({
      dataDir: noLegacyResurrectDir,
      runtimeMode: 'auto',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      assert.equal(
        noLegacyServer.engine.isLiveRuntimeActive,
        false,
        'Stale legacy private-secrets.json apiKeys must not activate live runtime',
      );
      assert.equal(
        noLegacyServer.engine.cliAccount.hasRunnableRuntimeSource(),
        false,
        'Stale legacy private-secrets.json apiKeys must not count as a runnable model source',
      );
      const statusRes = await rawHttpRequest({
        port: noLegacyServer.port,
        method: 'GET',
        path: '/v1/cli/account/status',
        headers: authHeaders(noLegacyServer.ownerToken, noLegacyServer.port),
      });
      assert.equal(statusRes.status, 200);
      assert.ok(
        !statusRes.body.includes('sk-legacy-minimax-must-not-resurrect-111'),
        'Stale legacy secret must never leak into account status response',
      );
      const status = statusRes.json<CliAccountStatus>();
      assert.equal(status.minimax.apiKeySource, 'none');
      assert.equal(status.minimax.source, 'token_plan');
    } finally {
      await noLegacyServer.close().catch(() => undefined);
    }

    // #46: Fresh install with MINIMAX_API_KEY env var works in-memory (via ${MINIMAX_API_KEY}),
    // never writes the secret to disk, and explicitly switching to token_plan disables env fallback.
    const envByokDir = path.join(runRoot, 'w1-env-minimax-byok');
    mkdirSync(envByokDir, { recursive: true });
    const envSecret = 'sk-env-byok-verify-secret-46';
    process.env.MINIMAX_API_KEY = envSecret;
    let envServer1: Awaited<ReturnType<typeof startCoreServer>> | undefined;
    let envServer2: Awaited<ReturnType<typeof startCoreServer>> | undefined;
    try {
      envServer1 = await startCoreServer({
        dataDir: envByokDir,
        runtimeMode: 'auto',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      assert.equal(
        envServer1.engine.isLiveRuntimeActive,
        true,
        'Fresh dir with MINIMAX_API_KEY env var must activate live runtime in auto mode',
      );
      const envStatusRes = await rawHttpRequest({
        port: envServer1.port,
        method: 'GET',
        path: '/v1/cli/account/status',
        headers: authHeaders(envServer1.ownerToken, envServer1.port),
      });
      assert.equal(envStatusRes.status, 200);
      assert.ok(
        !envStatusRes.body.includes(envSecret),
        'MINIMAX_API_KEY must never echo to Renderer',
      );
      const envStatus = envStatusRes.json<CliAccountStatus>();
      assert.equal(envStatus.minimax.source, 'minimax_api_key');
      assert.equal(envStatus.minimax.apiKeySource, 'environment');
      assert.equal(
        envServer1.engine.cliAccount.getRunnableCliModelCatalog().minimaxReady,
        true,
      );

      // Explicitly pin minimaxModelSource=token_plan -> env key must no longer make MiniMax ready without OAuth.
      const pinTpRes = await rawHttpRequest({
        port: envServer1.port,
        method: 'PUT',
        path: '/v1/cli/account/minimax/source',
        headers: authHeaders(envServer1.ownerToken, envServer1.port),
        body: JSON.stringify({ source: 'token_plan' }),
      });
      assert.equal(pinTpRes.status, 200);
      assert.equal(
        pinTpRes.json<CliAccountStatus>().minimax.source,
        'token_plan',
      );
      assert.equal(
        envServer1.engine.cliAccount.getRunnableCliModelCatalog().minimaxReady,
        false,
        'Explicit token_plan must disable MINIMAX_API_KEY env fallback until OAuth signs in',
      );
      const cfgPath = path.join(envByokDir, 'config.yaml');
      if (existsSync(cfgPath)) {
        assert.ok(
          !readFileSync(cfgPath, 'utf8').includes(envSecret),
          'MINIMAX_API_KEY env secret must never be written into config.yaml',
        );
      }
      await envServer1.close();
      envServer1 = undefined;

      // Restart with token_plan still pinned -> stays token_plan & unconfigured even with env set.
      envServer2 = await startCoreServer({
        dataDir: envByokDir,
        runtimeMode: 'auto',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      assert.equal(
        envServer2.engine.cliAccount.getRunnableCliModelCatalog().minimaxReady,
        false,
      );
    } finally {
      delete process.env.MINIMAX_API_KEY;
      await envServer1?.close().catch(() => undefined);
      await envServer2?.close().catch(() => undefined);
    }

    // #46: Global default model selection syncs roles.bunny & survives restart; deleting provider or
    // unsetting ${ENV_VAR} immediately marks provider unavailable with zero secret leakage.
    const roleSyncDir = path.join(runRoot, 'w1-role-model-restart-sync');
    mkdirSync(roleSyncDir, { recursive: true });
    process.env.TINY_BUNNY_TEST_CUSTOM_KEY =
      PROTOCOL_SECRETS['openai-completions'];
    writeFileSync(
      path.join(roleSyncDir, 'config.yaml'),
      [
        'minimaxModelSource: token_plan',
        'custom_provider:',
        '  env-ref-gw:',
        '    enabled: true',
        '    name: Env Ref Gateway',
        '    api: openai-completions',
        '    options:',
        `      baseURL: ${stub.baseUrl}/openai-comp`,
        `      apiKey: "\${TINY_BUNNY_TEST_CUSTOM_KEY}"`,
        '    models:',
        '      env-gw-primary:',
        '        name: Env GW Primary',
        '      env-gw-worker:',
        '        name: Env GW Worker',
        '',
      ].join('\n'),
      'utf8',
    );
    let roleSyncServer1:
      | Awaited<ReturnType<typeof startCoreServer>>
      | undefined;
    let roleSyncServer2:
      | Awaited<ReturnType<typeof startCoreServer>>
      | undefined;
    let roleSyncServer3:
      | Awaited<ReturnType<typeof startCoreServer>>
      | undefined;
    try {
      roleSyncServer1 = await startCoreServer({
        dataDir: roleSyncDir,
        runtimeMode: 'auto',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      assert.equal(roleSyncServer1.engine.isLiveRuntimeActive, true);
      // Select global default model -> must sync settings.models.roles.bunny!
      const selectGlobalRes = await rawHttpRequest({
        port: roleSyncServer1.port,
        method: 'POST',
        path: '/v1/cli/account/models/select',
        headers: authHeaders(roleSyncServer1.ownerToken, roleSyncServer1.port),
        body: JSON.stringify({
          selection: {
            providerId: 'custom_provider:env-ref-gw',
            modelId: 'env-gw-primary',
          },
        }),
      });
      assert.equal(selectGlobalRes.status, 200, selectGlobalRes.body);
      assert.deepEqual(
        roleSyncServer1.engine.getSettings().models.roles.bunny,
        { providerId: 'custom_provider:env-ref-gw', modelId: 'env-gw-primary' },
        'Global default model selection must keep settings.models.roles.bunny in sync',
      );
      // Bind worker role explicitly -> restart -> verify both defaultModel & worker role survive!
      const setWorkerRes = await rawHttpRequest({
        port: roleSyncServer1.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(roleSyncServer1.ownerToken, roleSyncServer1.port),
        body: JSON.stringify({
          kind: 'models',
          roles: {
            bunny: {
              providerId: 'custom_provider:env-ref-gw',
              modelId: 'env-gw-primary',
            },
            planner: {
              providerId: 'custom_provider:env-ref-gw',
              modelId: 'env-gw-primary',
            },
            worker: {
              providerId: 'custom_provider:env-ref-gw',
              modelId: 'env-gw-worker',
            },
            detail: { inheritWorker: true },
          },
        }),
      });
      assert.equal(setWorkerRes.status, 200);
      await roleSyncServer1.close();
      roleSyncServer1 = undefined;

      roleSyncServer2 = await startCoreServer({
        dataDir: roleSyncDir,
        runtimeMode: 'auto',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      assert.equal(
        roleSyncServer2.engine.capabilityTiers?.roles.workerLite.model,
        'custom_provider:env-ref-gw/env-gw-worker',
        'Worker role binding must match unified catalog after restart',
      );
      const restartedModels = (
        await rawHttpRequest({
          port: roleSyncServer2.port,
          method: 'GET',
          path: '/v1/cli/account/models',
          headers: authHeaders(
            roleSyncServer2.ownerToken,
            roleSyncServer2.port,
          ),
        })
      ).json<CliModelOption[]>();
      const selectedAfterRestart = restartedModels.find((m) => m.selected);
      assert.equal(
        selectedAfterRestart?.providerId,
        'custom_provider:env-ref-gw',
      );
      assert.equal(selectedAfterRestart?.modelId, 'env-gw-primary');
      await roleSyncServer2.close();
      roleSyncServer2 = undefined;

      // Unset referenced ${TINY_BUNNY_TEST_CUSTOM_KEY} env var -> provider must honestly report unavailable!
      delete process.env.TINY_BUNNY_TEST_CUSTOM_KEY;
      roleSyncServer3 = await startCoreServer({
        dataDir: roleSyncDir,
        runtimeMode: 'auto',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      assert.equal(
        roleSyncServer3.engine.cliAccount.hasRunnableRuntimeSource(),
        false,
        `Unsetting env var referenced by \${ENV_VAR} must immediately mark provider unrunnable`,
      );
      assert.equal(
        roleSyncServer3.engine
          .getSettings()
          .models.providers.some((p) => p.id === 'custom_provider:env-ref-gw'),
        false,
        `Provider with unresolved \${ENV_VAR} must not appear as runnable in Settings.models.providers`,
      );
    } finally {
      delete process.env.TINY_BUNNY_TEST_CUSTOM_KEY;
      await roleSyncServer1?.close().catch(() => undefined);
      await roleSyncServer2?.close().catch(() => undefined);
      await roleSyncServer3?.close().catch(() => undefined);
    }

    // Round-1 regressions:
    // 1. Margo P1 ac177c2cd6cc: On custom-provider-only profile (default roles.bunny still unconfigured MiniMax),
    //    selecting a per-session model for `conversationId: 'bunny'` and adding another provider with saveAndUse:false
    //    must NEVER revert Bunny's active session model back to catalog default.
    const customSessionDir = path.join(runRoot, 'r1-custom-session-stick');
    mkdirSync(customSessionDir, { recursive: true });
    writeFileSync(
      path.join(customSessionDir, 'config.yaml'),
      [
        'custom_provider:',
        '  session-only-gw:',
        '    enabled: true',
        '    name: Session Only GW',
        '    api: openai-completions',
        '    options:',
        `      baseURL: ${stub.baseUrl}/openai-comp`,
        `      apiKey: ${PROTOCOL_SECRETS['openai-completions']}`,
        '    models:',
        '      model-a:',
        '        name: Model A',
        '      model-b:',
        '        name: Model B',
        '',
      ].join('\n'),
      'utf8',
    );
    const customSessionServer = await startCoreServer({
      dataDir: customSessionDir,
      runtimeMode: 'auto',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      assert.equal(customSessionServer.engine.isLiveRuntimeActive, true);
      // Confirm roles.bunny is still default unconfigured MiniMax
      assert.equal(
        customSessionServer.engine.getSettings().models.roles.bunny.providerId,
        'minimax',
      );
      const selectSessionB = await rawHttpRequest({
        port: customSessionServer.port,
        method: 'POST',
        path: '/v1/cli/account/models/select',
        headers: authHeaders(
          customSessionServer.ownerToken,
          customSessionServer.port,
        ),
        body: JSON.stringify({
          conversationId: 'bunny',
          selection: {
            providerId: 'custom_provider:session-only-gw',
            modelId: 'model-b',
          },
        }),
      });
      assert.equal(selectSessionB.status, 200, selectSessionB.body);
      const bunnyModelsAfterSelect = (
        await rawHttpRequest({
          port: customSessionServer.port,
          method: 'GET',
          path: '/v1/cli/account/models?conversationId=bunny',
          headers: authHeaders(
            customSessionServer.ownerToken,
            customSessionServer.port,
          ),
        })
      ).json<CliModelOption[]>();
      assert.equal(
        bunnyModelsAfterSelect.find((m) => m.selected)?.modelId,
        'model-b',
        'Per-session Bunny model selection must not be reverted to catalog default when roles.bunny points to unconfigured MiniMax',
      );

      // Adding a second provider (without switching active model) must also preserve Bunny's active runnable session model.
      const secondProvRes = await rawHttpRequest({
        port: customSessionServer.port,
        method: 'POST',
        path: '/v1/cli/account/providers',
        headers: authHeaders(
          customSessionServer.ownerToken,
          customSessionServer.port,
        ),
        body: JSON.stringify({
          name: 'Second Non-Clobber GW',
          protocol: 'openai-completions',
          baseUrl: `${stub.baseUrl}/openai-comp`,
          models: [{ id: 'model-c', displayName: 'Model C' }],
          enabled: true,
        }),
      });
      assert.equal(secondProvRes.status, 200, secondProvRes.body);
      const bunnyModelsAfterSecondProv = (
        await rawHttpRequest({
          port: customSessionServer.port,
          method: 'GET',
          path: '/v1/cli/account/models?conversationId=bunny',
          headers: authHeaders(
            customSessionServer.ownerToken,
            customSessionServer.port,
          ),
        })
      ).json<CliModelOption[]>();
      assert.equal(
        bunnyModelsAfterSecondProv.find((m) => m.selected)?.modelId,
        'model-b',
        'Creating another provider with saveAndUse:false must preserve Bunny active runnable session model',
      );
    } finally {
      await customSessionServer.close().catch(() => undefined);
    }

    // 2. @verifier #108 P1 #1 + P2 #4 + Margo P2 f0e96915c58c / 0f83bf70d80b / 0862e753f12a / 9b9f3ab558b8:
    //    - minimax_api global select normalizes roles.bunny.providerId to canonical 'minimax'
    //    - PUT /v1/settings minimax_api role alias normalizes to 'minimax'
    //    - retired/non-existent MiniMax model in roles.worker falls back to valid catalog model
    //    - inline flow YAML `{minimaxModelSource: token_plan}` blocks env projection
    //    - explicit unresolved `${UNSET_TEAM_MM_KEY}` blocks fallback to ambient MINIMAX_API_KEY
    const mmPolicyDir = path.join(runRoot, 'r1-minimax-alias-and-policy');
    mkdirSync(mmPolicyDir, { recursive: true });
    process.env.MINIMAX_API_KEY = 'sk-r1-minimax-env-alias-check-999';
    let mmPolicyServer: Awaited<ReturnType<typeof startCoreServer>> | undefined;
    let inlineYamlServer:
      | Awaited<ReturnType<typeof startCoreServer>>
      | undefined;
    let unresolvedRefServer:
      | Awaited<ReturnType<typeof startCoreServer>>
      | undefined;
    try {
      mmPolicyServer = await startCoreServer({
        dataDir: mmPolicyDir,
        runtimeMode: 'auto',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      assert.equal(mmPolicyServer.engine.isLiveRuntimeActive, true);
      const mmModels = (
        await rawHttpRequest({
          port: mmPolicyServer.port,
          method: 'GET',
          path: '/v1/cli/account/models',
          headers: authHeaders(mmPolicyServer.ownerToken, mmPolicyServer.port),
        })
      ).json<CliModelOption[]>();
      const mmCandidate = mmModels.find(
        (m) => m.providerId === 'minimax_api' || m.providerId === 'minimax',
      );
      assert.ok(
        mmCandidate,
        'Expected at least one MiniMax model option under MINIMAX_API_KEY mode',
      );
      const selectMmRes = await rawHttpRequest({
        port: mmPolicyServer.port,
        method: 'POST',
        path: '/v1/cli/account/models/select',
        headers: authHeaders(mmPolicyServer.ownerToken, mmPolicyServer.port),
        body: JSON.stringify({
          selection: {
            providerId: mmCandidate.providerId,
            modelId: mmCandidate.modelId,
          },
        }),
      });
      assert.equal(selectMmRes.status, 200, selectMmRes.body);
      const settingsAfterMmSelect = mmPolicyServer.engine.getSettings();
      assert.equal(
        settingsAfterMmSelect.models.roles.bunny.providerId,
        'minimax',
        'Selecting a MiniMax model under minimax_api_key must normalize roles.bunny.providerId to canonical minimax',
      );
      assert.ok(
        settingsAfterMmSelect.models.providers.some(
          (p) =>
            p.id === settingsAfterMmSelect.models.roles.bunny.providerId &&
            p.models.includes(settingsAfterMmSelect.models.roles.bunny.modelId),
        ),
        'roles.bunny must match Settings.models.providers without false invalid-ref warning',
      );

      // PUT /v1/settings with `minimax_api` alias normalizes to `minimax`
      const aliasPutRes = await rawHttpRequest({
        port: mmPolicyServer.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(mmPolicyServer.ownerToken, mmPolicyServer.port),
        body: JSON.stringify({
          kind: 'models',
          roles: {
            ...settingsAfterMmSelect.models.roles,
            worker: { providerId: 'minimax_api', modelId: mmCandidate.modelId },
          },
        }),
      });
      assert.equal(aliasPutRes.status, 200, aliasPutRes.body);
      assert.equal(
        aliasPutRes.json<Settings>().models.roles.worker.providerId,
        'minimax',
        'PUT /v1/settings must normalize minimax_api role alias to canonical minimax',
      );

      // Retired/unknown MiniMax model ID in worker role must fall back to a valid catalog model
      const retiredPutRes = await rawHttpRequest({
        port: mmPolicyServer.port,
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders(mmPolicyServer.ownerToken, mmPolicyServer.port),
        body: JSON.stringify({
          kind: 'models',
          roles: {
            ...mmPolicyServer.engine.getSettings().models.roles,
            worker: {
              providerId: 'minimax',
              modelId: 'retired-nonexistent-minimax-model',
            },
          },
        }),
      });
      assert.equal(retiredPutRes.status, 200, retiredPutRes.body);
      const workerSpecAfterRetired =
        mmPolicyServer.engine.capabilityTiers?.roles.workerLite.model ?? '';
      const runnableMmModels =
        mmPolicyServer.engine.cliAccount.getRunnableCliModelCatalog()
          .minimaxModels;
      assert.notEqual(
        workerSpecAfterRetired,
        'minimax/retired-nonexistent-minimax-model',
        'Non-existent MiniMax model ID must not be dispatched as a runnable worker model',
      );
      assert.ok(
        workerSpecAfterRetired.startsWith('minimax/') &&
          runnableMmModels.includes(
            workerSpecAfterRetired.slice('minimax/'.length),
          ),
        `Worker role must fall back to a valid runnable MiniMax catalog model, got ${workerSpecAfterRetired}`,
      );
      await mmPolicyServer.close();
      mmPolicyServer = undefined;

      // Inline flow YAML `{minimaxModelSource: token_plan}` must block MINIMAX_API_KEY env fallback
      const inlineYamlDir = path.join(runRoot, 'r1-inline-yaml-token-plan');
      mkdirSync(inlineYamlDir, { recursive: true });
      writeFileSync(
        path.join(inlineYamlDir, 'config.yaml'),
        '{minimaxModelSource: token_plan}\n',
        'utf8',
      );
      inlineYamlServer = await startCoreServer({
        dataDir: inlineYamlDir,
        runtimeMode: 'auto',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      assert.equal(
        inlineYamlServer.engine.cliAccount.getRunnableCliModelCatalog()
          .minimaxReady,
        false,
        'Inline flow YAML {minimaxModelSource: token_plan} must block MINIMAX_API_KEY fallback',
      );
      await inlineYamlServer.close();
      inlineYamlServer = undefined;

      // Explicit unresolved `${UNSET_TEAM_MM_KEY}` must NOT silently fall back to ambient MINIMAX_API_KEY
      const unresolvedRefDir = path.join(
        runRoot,
        'r1-unresolved-minimax-env-ref',
      );
      mkdirSync(unresolvedRefDir, { recursive: true });
      delete process.env.UNSET_TEAM_MM_KEY;
      writeFileSync(
        path.join(unresolvedRefDir, 'config.yaml'),
        [
          'minimaxModelSource: minimax_api_key',
          'minimax_api:',
          `  apiKey: "\${UNSET_TEAM_MM_KEY}"`,
          '',
        ].join('\n'),
        'utf8',
      );
      unresolvedRefServer = await startCoreServer({
        dataDir: unresolvedRefDir,
        runtimeMode: 'auto',
        enableLiveMcp: false,
        writeIpcFile: false,
      });
      assert.equal(
        unresolvedRefServer.engine.cliAccount.getRunnableCliModelCatalog()
          .minimaxReady,
        false,
        `Explicit unresolved \${UNSET_TEAM_MM_KEY} must keep minimaxReady=false even when ambient MINIMAX_API_KEY is set`,
      );
      const unresolvedStatus =
        await unresolvedRefServer.engine.cliAccount.getStatus();
      assert.equal(
        unresolvedStatus.minimax.apiKeySource,
        'none',
        `Explicit unresolved \${UNSET_TEAM_MM_KEY} must report apiKeySource=none`,
      );
    } finally {
      delete process.env.MINIMAX_API_KEY;
      await mmPolicyServer?.close().catch(() => undefined);
      await inlineYamlServer?.close().catch(() => undefined);
      await unresolvedRefServer?.close().catch(() => undefined);
    }

    // R2 dfe2a41d42cc: Under token_plan without OAuth, saveAndUse:false MiniMax key MUST NOT
    // mark MiniMax runnable or steal Worker fallback away from an enabled custom provider.
    const saveOnlyDir = path.join(runRoot, 'r2-token-plan-save-only');
    mkdirSync(saveOnlyDir, { recursive: true });
    writeFileSync(
      path.join(saveOnlyDir, 'config.yaml'),
      [
        'minimaxModelSource: token_plan',
        'minimax_api:',
        '  apiKey: sk-minimax-unenabled-save-only-888',
        'custom_provider:',
        '  openai:',
        '    enabled: true',
        '    name: Custom OpenAI CLI',
        '    api: openai-completions',
        '    options:',
        `      baseURL: ${stub.baseUrl}/openai-comp`,
        `      apiKey: ${PROTOCOL_SECRETS['openai-completions']}`,
        '    models:',
        '      cli-only-model-x:',
        '        name: CLI Only Model X',
        '',
      ].join('\n'),
      'utf8',
    );
    const saveOnlyServer = await startCoreServer({
      dataDir: saveOnlyDir,
      runtimeMode: 'auto',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      assert.equal(saveOnlyServer.engine.isLiveRuntimeActive, true);
      const saveOnlyCatalog =
        saveOnlyServer.engine.cliAccount.getRunnableCliModelCatalog();
      assert.equal(
        saveOnlyCatalog.minimaxReady,
        false,
        'token_plan without OAuth must keep minimaxReady=false even when an unenabled minimax_api key is saved',
      );
      assert.equal(
        saveOnlyCatalog.defaultModel?.providerId,
        'custom_provider:openai',
        'Fallback defaultModel must stay on the enabled custom provider rather than unlogged-in MiniMax',
      );
      assert.ok(
        saveOnlyServer.engine.capabilityTiers?.roles.workerLite.model?.includes(
          'custom_provider:openai',
        ),
        `Worker role must stay on custom_provider:openai under token_plan saveAndUse:false; got ${saveOnlyServer.engine.capabilityTiers?.roles.workerLite.model}`,
      );
      // 424abf869603 + ec7c8cd39420: CLI provider sharing bare name `openai` stays visible in getSettings() & grantFolder()
      const settingsWithBuiltinCollision = saveOnlyServer.engine.getSettings();
      assert.deepEqual(settingsWithBuiltinCollision.models.fallbackModel, {
        providerId: 'custom_provider:openai',
        modelId: 'cli-only-model-x',
      });
      assert.ok(
        settingsWithBuiltinCollision.models.providers.some(
          (p) =>
            p.id === 'custom_provider:openai' &&
            p.models.includes('cli-only-model-x'),
        ),
        'CLI provider whose bare key matches built-in `openai` must still appear in getSettings().models.providers',
      );
      const grantedFolderPath = path.join(runRoot, 'r2-grant-folder-target');
      mkdirSync(grantedFolderPath, { recursive: true });
      const settingsAfterGrant = saveOnlyServer.engine.grantFolder({
        folder: {
          id: 'r2-grant-folder',
          kind: 'folder',
          name: 'R2 Grant Check',
        },
        path: grantedFolderPath,
        access: 'read',
      });
      assert.ok(
        settingsAfterGrant.models.providers.some(
          (p) =>
            p.id === 'custom_provider:openai' &&
            p.models.includes('cli-only-model-x'),
        ),
        'grantFolder() must return merged settings retaining CLI providers',
      );
    } finally {
      await saveOnlyServer.close().catch(() => undefined);
    }

    // R2 7384d1455752: Codex OAuth-only user (zero MiniMax key, zero non-OAuth custom providers)
    // must be recognized as a runnable live source and activate live runtime in `auto` mode.
    const codexOnlyDir = path.join(runRoot, 'r2-codex-only-live');
    mkdirSync(codexOnlyDir, { recursive: true });
    writeFileSync(
      path.join(codexOnlyDir, 'codex-auth.json'),
      `${JSON.stringify(
        {
          'openai-codex': {
            type: 'oauth',
            access: 'codex-oauth-access-token-r2-test',
            refresh: 'codex-oauth-refresh-token-r2-test',
            expires: Date.now() + 3_600_000,
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    writeFileSync(
      path.join(codexOnlyDir, 'config.yaml'),
      [
        'minimaxModelSource: token_plan',
        'custom_provider:',
        '  openai-codex:',
        '    enabled: true',
        '    kind: oauth',
        '    name: OpenAI Codex',
        '    api: openai-codex-responses',
        '    options:',
        '      authMode: oauth',
        '    models:',
        '      gpt-5.3-codex:',
        '        name: GPT-5.3 Codex',
        '',
      ].join('\n'),
      'utf8',
    );
    const codexOnlyServer = await startCoreServer({
      dataDir: codexOnlyDir,
      runtimeMode: 'auto',
      enableLiveMcp: false,
      writeIpcFile: false,
    });
    try {
      const codexCatalog =
        codexOnlyServer.engine.cliAccount.getRunnableCliModelCatalog();
      assert.equal(codexCatalog.minimaxReady, false);
      assert.ok(
        codexCatalog.providers.some(
          (p) =>
            p.id === 'custom_provider:openai-codex' &&
            p.models.includes('gpt-5.3-codex'),
        ),
        'Connected Codex OAuth provider must appear in runnable CLI model catalog',
      );
      assert.equal(
        codexOnlyServer.engine.cliAccount.hasRunnableRuntimeSource(),
        true,
        'Codex OAuth-only profile must report hasRunnableRuntimeSource() === true',
      );
      assert.equal(
        codexOnlyServer.engine.isLiveRuntimeActive,
        true,
        'Codex OAuth-only user must activate live runtime on auto startup rather than falling back to offline mode',
      );
    } finally {
      await codexOnlyServer.close().catch(() => undefined);
    }

    pass(
      'Margo R1/R2 lifecycle regressions (exclusive workspace, OAuth-only recovery, token_plan source gating, Codex OAuth live readiness & built-in name merge) verified',
    );

    console.log(
      `\n[tiny-bunny] P1-A account & 4-protocol verification PASSED (${checks.length} check groups).`,
    );
  } finally {
    await server1?.close().catch(() => undefined);
    await server2?.close().catch(() => undefined);
    await stub?.close().catch(() => undefined);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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
// Strip `--data-dir` from `process.argv` after parsing so `@mavis/config`'s `cliArgValue('data-dir')`
// does not override per-server isolated `MINIMAX_DATA_DIR` values in multi-server lifecycle checks.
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
runP1AccountVerify(parsedArgs)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n[tiny-bunny] P1-A account verification FAILED:', error);
    process.exit(1);
  });
