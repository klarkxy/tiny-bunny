import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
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
} from '@tiny-bunny/shared-contract';

import { resolveIsolatedDataDir } from './data-dir.js';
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
      headers['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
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
  readonly requests: Array<{ readonly method: string; readonly url: string; readonly headers: http.IncomingHttpHeaders }>;
  close(): Promise<void>;
}

const PROTOCOL_SECRETS: Readonly<Record<CliProviderProtocol, string>> = {
  'openai-completions': 'sk-stub-openai-comp-secret-901',
  'openai-responses': 'sk-stub-openai-resp-secret-902',
  'anthropic-messages': 'sk-stub-anthropic-secret-903',
  'google-generative-ai': 'sk-stub-google-secret-904',
};

async function startFourProtocolStubServer(): Promise<FourProtocolStubServer> {
  const requests: Array<{ readonly method: string; readonly url: string; readonly headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    requests.push({ method, url: rawUrl, headers: { ...req.headers } });

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer));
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
      if (method === 'POST' && pathname === '/openai-comp/v1/chat/completions') {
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
        sendJson(401, { error: { type: 'authentication_error', message: 'Invalid Anthropic key' } });
        return;
      }
      if (method === 'GET' && pathname === '/anthropic/v1/models') {
        sendJson(200, {
          data: [{ id: 'claude-stub-sonnet', display_name: 'Claude Stub Sonnet' }],
          has_more: false,
        });
        return;
      }
      if (method === 'POST' && pathname === '/anthropic/v1/messages') {
        if (parsedBody.model === 'missing-model') {
          sendJson(404, { error: { type: 'not_found_error', message: 'Model not found' } });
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

    sendJson(404, { error: { message: `Unknown stub route ${method} ${pathname}` } });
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
        const origin = region === 'en' ? 'https://account.minimax.io' : 'https://account.minimax.cn';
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

export async function runP1AccountVerify(): Promise<void> {
  const dataDir = resolveIsolatedDataDir(process.env.TINY_BUNNY_DATA_DIR, 'p1-account-verify');
  const autoTemp = !process.env.TINY_BUNNY_DATA_DIR;
  mkdirSync(dataDir, { recursive: true });

  const checks: string[] = [];
  const pass = (label: string) => {
    checks.push(label);
    console.log(`[PASS] ${label}`);
  };

  // Snapshot ~/.minimax state before test to prove zero-touch isolation.
  const homeMinimaxDir = path.join(homedir(), '.minimax');
  const homeMinimaxBefore = existsSync(homeMinimaxDir) ? statSync(homeMinimaxDir).mtimeMs : null;

  // Save & clear MiniMax env vars so tests control env detection deterministically.
  const savedEnv: Record<string, string | undefined> = {
    MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
    MINIMAX_CODING_API_KEY: process.env.MINIMAX_CODING_API_KEY,
  };
  delete process.env.MINIMAX_API_KEY;
  delete process.env.MINIMAX_CODING_API_KEY;

  const stub = await startFourProtocolStubServer();
  const oauthHarness = createMockMiniMaxOAuthHarness();
  let server1: Awaited<ReturnType<typeof startCoreServer>> | undefined;
  let server2: Awaited<ReturnType<typeof startCoreServer>> | undefined;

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

  try {
    // 1. Zero MiniMax Key startup + status & presets read
    server1 = await startCoreServer({
      dataDir,
      runtimeMode: 'live',
      enableLiveMcp: false,
      writeIpcFile: false,
      miniMaxOAuthClientFactory: oauthHarness.factory,
    });
    assert.equal(server1.engine.isLiveRuntimeActive, true, 'Live runtime must start with zero MiniMax key');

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
      ['signed-out', 'unavailable', 'signed-in'].includes(initialStatus.codex.state),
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
      assert.ok(savedView.revision.length > 0, `Provider revision must be non-empty for ${fixture.protocol}`);
      createdProviders.set(fixture.protocol, savedView);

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
    const respProvider = createdProviders.get('openai-responses')!;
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
    assert.equal(staleUpdateRes.status, 409, 'Update with stale expectedRevision must return 409');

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
    assert.equal(okUpdateRes.status, 200, `Expected 200 updating provider, got ${okUpdateRes.body}`);
    assertZeroSecretsInBody(okUpdateRes.body, 'update provider');
    const updatedRespProvider = okUpdateRes.json<CliProviderView>();
    assert.equal(updatedRespProvider.name, 'Stub OpenAI Resp Renamed');
    assert.notEqual(updatedRespProvider.revision, respProvider.revision, 'Revision must rotate on update');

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
    assert.deepEqual(badKeyTestRes.json<CliProviderTestResult>(), { ok: false, code: 'unauthorized' });

    // Stale delete -> 409; valid delete -> 204
    const staleDeleteRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: `/v1/cli/account/providers/${encodeURIComponent(badKeyProvider.id)}`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ expectedRevision: 'stale-rev' }),
    });
    assert.equal(staleDeleteRes.status, 409, 'Delete with stale expectedRevision must return 409');

    const okDeleteRes = await rawHttpRequest({
      port: server1.port,
      method: 'DELETE',
      path: `/v1/cli/account/providers/${encodeURIComponent(badKeyProvider.id)}`,
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ expectedRevision: badKeyProvider.revision }),
    });
    assert.equal(okDeleteRes.status, 204);
    pass('All 4 protocols (completions/responses/anthropic/google) discover, save, test, revision-409 & delete verified');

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
    const compProvider = createdProviders.get('openai-completions')!;
    const anthProvider = createdProviders.get('anthropic-messages')!;
    assert.ok(
      modelOptions.some((m) => m.providerId === compProvider.id && m.modelId === 'comp-fast'),
      'Custom openai-completions model must appear in runtime model catalog',
    );
    assert.ok(
      modelOptions.some((m) => m.providerId === anthProvider.id && m.modelId === 'claude-stub-sonnet'),
      'Custom anthropic-messages model must appear in runtime model catalog',
    );

    // Invalid model selection must fail cleanly (never swallowed)
    const badSelectRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/models/select',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({
        selection: { providerId: compProvider.id, modelId: 'nonexistent-model' },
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
    assert.equal(selectOffRes.status, 200, `Expected 200 selecting model, got ${selectOffRes.body}`);
    const selectedOff = selectOffRes.json<CliModelSelection>();
    assert.equal(selectedOff.providerId, compProvider.id);
    assert.equal(selectedOff.modelId, 'comp-fast');
    assert.strictEqual(selectedOff.variant, '', 'Explicit empty-string variant must be preserved');

    // Session-scoped selection on bunny conversation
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
    assert.equal(advisorSelectRes.status, 200, `Advisor select failed: ${advisorSelectRes.body}`);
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
    pass('Model catalog, variant:"" selection, error propagation, favorites & independent Advisor verified');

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
    assert.equal(switchToApiRes.json<CliAccountStatus>().minimax.source, 'minimax_api_key');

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
    const configYamlText = readFileSync(path.join(dataDir, 'config.yaml'), 'utf8');
    assert.ok(configYamlText.includes(`${stub.baseUrl}/anthropic`), 'minimax_api.baseURL must persist in config.yaml');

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
    assert.equal(envStatusRes.json<CliAccountStatus>().minimax.apiKeySource, 'environment');
    delete process.env.MINIMAX_API_KEY;
    pass('MiniMax token_plan vs api_key switching, restricted baseURL, key deletion & env detection verified');

    // 5. MiniMax OAuth state machine (cn manual -> cancel -> global browser -> signed-in -> logout, zero token leak, Codex isolated)
    oauthHarness.allowGrant = false;
    const startManualRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/oauth/start',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ provider: 'minimax', region: 'cn', interaction: 'manual' }),
    });
    assert.equal(startManualRes.status, 200);
    assertZeroSecretsInBody(startManualRes.body, 'oauth start manual');
    const manualStarted = startManualRes.json<CoreOAuthStartResponse>();
    assert.equal(manualStarted.state.state, 'authorizing');
    assert.equal(manualStarted.state.interaction, 'manual');
    assert.equal(manualStarted.launch?.userCode, 'CN01-8888');
    assert.ok(manualStarted.launch?.verificationUrl?.includes('account.minimax.cn'));

    const cancelManualRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/oauth/cancel',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ provider: 'minimax', attemptId: manualStarted.state.attemptId }),
    });
    assert.equal(cancelManualRes.status, 200);
    assert.equal(cancelManualRes.json<CliOAuthState>().state, 'cancelled');

    oauthHarness.allowGrant = true;
    const startBrowserRes = await rawHttpRequest({
      port: server1.port,
      method: 'POST',
      path: '/v1/cli/account/oauth/start',
      headers: authHeaders(server1.ownerToken, server1.port),
      body: JSON.stringify({ provider: 'minimax', region: 'global', interaction: 'browser' }),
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
        body: JSON.stringify({ provider: 'minimax', attemptId: finalOAuthState.attemptId }),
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
    pass('MiniMax OAuth state machine (cn/global, manual/browser, cancel, login, logout), zero token leak & Codex isolation verified');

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
    assertZeroSecretsInBody(persistedProvidersRes.body, 'persisted providers after restart');
    const persistedProviders = persistedProvidersRes.json<CliProviderView[]>();
    assert.equal(persistedProviders.length, 4, 'All 4 protocol providers must survive Core restart');
    for (const proto of ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const) {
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
    assert.equal(persistedStatus.minimax.apiKeySource, 'none', 'Deleted MiniMax key must not resurrect after restart');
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
              agent_message: { role: 'assistant', content: 'Custom provider live reply.' },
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

    // Verify ~/.minimax was completely untouched
    const homeMinimaxAfter = existsSync(homeMinimaxDir) ? statSync(homeMinimaxDir).mtimeMs : null;
    assert.equal(
      homeMinimaxAfter,
      homeMinimaxBefore,
      '~/.minimax must remain completely untouched by isolated P1-A verification',
    );
    pass('Restart persistence, zero-MiniMax-Key Bunny/MiniApp live execution & ~/.minimax isolation verified');

    console.log(`\n[tiny-bunny] P1-A account & 4-protocol verification PASSED (${checks.length} check groups).`);
  } finally {
    await server1?.close().catch(() => undefined);
    await server2?.close().catch(() => undefined);
    await stub.close().catch(() => undefined);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (autoTemp) {
      try {
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // best-effort cleanup
      }
    }
  }
}

runP1AccountVerify()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n[tiny-bunny] P1-A account verification FAILED:', error);
    process.exit(1);
  });
