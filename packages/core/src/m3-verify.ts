import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalizePluginRoot,
  createMiniAppLoopbackAuthStore,
  createMiniAppNodeRuntimeAdapter,
  getMiniAppLoopbackCredential,
  MINIAPP_GUARD_HEALTH_PATH,
  MINIAPP_LOOPBACK_AUTH_HEADER,
  type MiniAppCandidate,
  type MiniAppContribution,
  PluginMcpRuntime,
  publishedView,
  readMiniAppManifest,
  readOptionalMiniAppContribution,
  sameMiniAppCandidate,
} from '@mavis/local-runtime-v2';
import type {
  MiniAppLaunchCoordinates,
  MiniAppPresenterSignal,
} from '@tiny-bunny/core-contract';

import { normalizeAppDetailAgentName } from './agents/index.js';
import {
  enforceZeroTelemetryEnvironment,
  resolveIsolatedDataDir,
} from './data-dir.js';
import { MiniAppGateway } from './miniapp/index.js';
import { createTinyBunnyRuntimeHost } from './runtime-host.js';
import { startCoreServer } from './server/index.js';

export interface M3VerifyCheckResult {
  readonly id: string;
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
  readonly evidence?: Record<string, unknown>;
}

export interface M3SampleMatrixRow {
  readonly pluginId: string;
  readonly displayName: string;
  readonly surfacePath: string;
  readonly hasWindowDeclaration: boolean;
  readonly hasMcpEndpoints: boolean;
  readonly unauthStatus: number;
  readonly surfaceHttpStatus: number;
  readonly surfaceBytes: number;
  readonly credentialRevokedAfterStop: boolean;
  readonly startupMs: number;
  readonly stopMs: number;
  readonly passed: boolean;
  readonly error?: string;
}

export interface M3VerifyOptions {
  readonly dataDir?: string;
  readonly samplesDir?: string;
  readonly jsonOut?: string;
  readonly keepDataDir?: boolean;
  /** Overall suite timeout guard in ms (default 180,000). */
  readonly timeoutMs?: number;
}

export interface M3VerifyReport {
  readonly generatedAt: string;
  readonly nodeVersion: string;
  readonly electronRunAsNode: string | undefined;
  readonly userMinimaxDirTouched: boolean;
  readonly userMinimaxTopLevelMtimeChanged: boolean;
  readonly allPassed: boolean;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly checks: readonly M3VerifyCheckResult[];
  readonly matrix13: readonly M3SampleMatrixRow[];
}

interface DiscoveredSample {
  readonly pluginId: string;
  readonly displayName: string;
  readonly packageRoot: string;
  readonly relativePath: string;
  readonly declaredMcpServers: readonly string[];
}

interface RawHttpResult {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
  json<T = unknown>(): T;
}

const EXPECTED_M3_NON_AGENT_IDS = [
  'ai-office',
  'chinese-divination',
  'git-tree',
  'hello-miniapp',
  'mcode-token-usage-board',
  'mcode-usage-monitor',
  'mmc-trajectory',
  'openrouter-model-manager',
  'pomodoro-sit-timer',
  'repo-xray',
  'self-drive-route-planner',
  'timezone-guard',
  'workflow-console',
] as const;

const EXPECTED_M4_AGENT_IDS = [
  'anatomy-gallery',
  'cq-viewer',
  'disk-insight',
  'minimax-bot',
  'minimax-photo',
  'minimax-video',
  'momo-collab',
  'xinyu-daily',
] as const;

const DEFAULT_SUITE_TIMEOUT_MS = 180_000;

function sanitizeTextForReport(
  value: string,
  replacements: readonly { readonly raw: string; readonly label: string }[],
): string {
  let out = value;
  for (const { raw, label } of replacements) {
    if (!raw) continue;
    const forward = raw.replaceAll('\\', '/');
    const backward = raw.replaceAll('/', '\\');
    const jsonEscaped = backward.replaceAll('\\', '\\\\');
    for (const variant of new Set([jsonEscaped, raw, backward, forward])) {
      if (variant) out = out.split(variant).join(label);
    }
  }
  return out;
}

function sanitizeValueRecursive(
  value: unknown,
  replacements: readonly { readonly raw: string; readonly label: string }[],
): unknown {
  if (typeof value === 'string') {
    return sanitizeTextForReport(value, replacements);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValueRecursive(item, replacements));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const cleanKey = sanitizeTextForReport(key, replacements);
      out[cleanKey] = sanitizeValueRecursive(entry, replacements);
    }
    return out;
  }
  return value;
}

function sanitizeJsonValue<T>(
  input: T,
  replacements: readonly { readonly raw: string; readonly label: string }[],
): T {
  const recursivelyCleaned = sanitizeValueRecursive(input, replacements);
  const serialized = JSON.stringify(recursivelyCleaned);
  const cleaned = sanitizeTextForReport(serialized, replacements);
  return JSON.parse(cleaned) as T;
}

function resolveSamplesRoot(explicit?: string): string {
  const candidate =
    explicit?.trim() ||
    process.env.TINY_BUNNY_MINIAPP_SAMPLES_DIR?.trim() ||
    'H:\\Reference\\MiniMax-Code-MiniApps';
  const resolved = path.resolve(candidate);
  if (!existsSync(resolved)) {
    throw new Error(
      `Unable to locate official MiniApp reference repository at "${resolved}". Pass --samples-dir or set TINY_BUNNY_MINIAPP_SAMPLES_DIR.`,
    );
  }
  return resolved;
}

function readJsonObject(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

function collectDeclaredMcpServers(
  packageRoot: string,
  pluginJson: Record<string, unknown>,
): string[] {
  const names: string[] = [];
  const rawFiles = Array.isArray(pluginJson.mcpServers)
    ? pluginJson.mcpServers
    : [];
  for (const rel of rawFiles) {
    if (typeof rel !== 'string' || !rel.trim()) continue;
    const full = path.join(packageRoot, rel);
    if (!existsSync(full)) continue;
    const doc = readJsonObject(full);
    const servers = doc.mcpServers;
    if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
      for (const name of Object.keys(servers as Record<string, unknown>)) {
        if (!names.includes(name)) names.push(name);
      }
    }
  }
  return names;
}

function discoverOfficialSamples(
  samplesRoot: string,
): readonly DiscoveredSample[] {
  const found: DiscoveredSample[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 4) return;
    const manifestPath = path.join(dir, 'miniapp', 'miniapp.json');
    const pluginJsonPath = path.join(dir, '.minimax-plugin', 'plugin.json');
    if (existsSync(manifestPath) && existsSync(pluginJsonPath)) {
      const pluginJson = readJsonObject(pluginJsonPath);
      const pluginId =
        typeof pluginJson.name === 'string' && pluginJson.name.trim()
          ? pluginJson.name.trim()
          : path.basename(dir);
      const displayName =
        typeof pluginJson.displayName === 'string' &&
        pluginJson.displayName.trim()
          ? pluginJson.displayName.trim()
          : pluginId;
      found.push({
        pluginId,
        displayName,
        packageRoot: dir,
        relativePath: path.relative(samplesRoot, dir).replaceAll('\\', '/'),
        declaredMcpServers: collectDeclaredMcpServers(dir, pluginJson),
      });
      return;
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (
        entry.name === '.git' ||
        entry.name === 'node_modules' ||
        entry.name === 'docs'
      )
        continue;
      visit(path.join(dir, entry.name), depth + 1);
    }
  };
  visit(samplesRoot, 0);
  return found.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs?: number;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
        timeout: options.timeoutMs ?? 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json<T = unknown>(): T {
              return JSON.parse(body) as T;
            },
          });
        });
      },
    );
    req.once('timeout', () => {
      req.destroy(
        new Error(`HTTP request timed out: ${options.method} ${options.path}`),
      );
    });
    req.once('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function rawTcpHttpRequest(
  port: number,
  rawRequest: string,
  timeoutMs = 5_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(
      () => finish(new Error('Raw TCP HTTP request timed out')),
      timeoutMs,
    );
    socket.once('error', (err) => finish(err));
    socket.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.includes('\r\n\r\n')) {
        // Enough to capture status line + headers (+ any immediate body on short responses).
        setTimeout(() => finish(), 30);
      }
    });
    socket.once('end', () => finish());
    socket.once('close', () => finish());
    socket.once('connect', () => {
      socket.write(rawRequest);
    });
  });
}

function parseHttpStatusLine(rawResponse: string): number {
  const match = /^HTTP\/\d+\.\d+\s+(\d{3})/u.exec(rawResponse.trim());
  return match ? Number(match[1]) : 0;
}

interface MinimaxFileStat {
  readonly size: number;
  readonly mtimeMs: number;
}

interface MinimaxDirSnapshot {
  readonly exists: boolean;
  readonly topLevelMtimeMs: number | null;
  readonly topLevelEntries: ReadonlySet<string>;
  readonly files: ReadonlyMap<string, MinimaxFileStat>;
}

interface MinimaxSnapshotDiff {
  readonly touched: boolean;
  readonly topLevelMtimeChanged: boolean;
  readonly topLevelEntriesChanged: number;
  readonly addedCount: number;
  readonly removedCount: number;
  readonly modifiedCount: number;
  readonly changedBuckets: readonly string[];
}

const MINIMAX_CORE_TOP_FILES = [
  'config.yaml',
  'mcp.json',
  'ipc.json',
  'state.json',
  'events.jsonl',
  'pure-history.jsonl',
  'settings.json',
  'AGENTS.md',
] as const;

const MINIMAX_CORE_SUBTREES = [
  'plugins',
  'agents',
  path.join('v2', 'plugin-data'),
  path.join('v2', 'sqlite'),
  path.join('v2', 'sessions'),
] as const;

function isTransientHostTempFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.tmp') ||
    lower.endsWith('.lock') ||
    lower.endsWith('-wal') ||
    lower.endsWith('-shm') ||
    lower.startsWith('.tmp')
  );
}

function captureMinimaxSnapshot(): MinimaxDirSnapshot {
  const root = path.join(homedir(), '.minimax');
  const files = new Map<string, MinimaxFileStat>();
  const topLevelEntries = new Set<string>();
  if (!existsSync(root)) {
    return { exists: false, topLevelMtimeMs: null, topLevelEntries, files };
  }

  let topLevelMtimeMs: number | null = null;
  try {
    topLevelMtimeMs = statSync(root).mtimeMs;
  } catch {
    return { exists: true, topLevelMtimeMs: null, topLevelEntries, files };
  }

  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (isTransientHostTempFile(entry.name)) continue;
      topLevelEntries.add(entry.name);
    }
  } catch {
    // Ignore transient read errors on top-level directory.
  }

  const recordFile = (relKey: string, fullPath: string): void => {
    try {
      const st = statSync(fullPath);
      if (st.isFile()) {
        files.set(relKey, { size: st.size, mtimeMs: st.mtimeMs });
      }
    } catch {
      // Ignore files that disappeared concurrently due to external host processes.
    }
  };

  for (const name of MINIMAX_CORE_TOP_FILES) {
    const full = path.join(root, name);
    if (existsSync(full)) recordFile(name, full);
  }

  const maxFiles = 8_000;
  const walkSubtree = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > 4 || files.size >= maxFiles || !existsSync(dir)) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.size >= maxFiles) break;
      if (isTransientHostTempFile(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = `${relPrefix}/${entry.name}`;
      if (entry.isFile()) {
        recordFile(rel, full);
      } else if (entry.isDirectory()) {
        walkSubtree(full, rel, depth + 1);
      }
    }
  };

  for (const relSubtree of MINIMAX_CORE_SUBTREES) {
    const normalized = relSubtree.replaceAll('\\', '/');
    walkSubtree(path.join(root, relSubtree), normalized, 0);
  }

  return { exists: true, topLevelMtimeMs, topLevelEntries, files };
}

function diffMinimaxSnapshots(
  before: MinimaxDirSnapshot,
  after: MinimaxDirSnapshot,
): MinimaxSnapshotDiff {
  const topLevelMtimeChanged = before.topLevelMtimeMs !== after.topLevelMtimeMs;
  const buckets = new Set<string>();
  const bucketOf = (relKey: string): string => {
    const slash = relKey.indexOf('/');
    return slash >= 0 ? relKey.slice(0, slash) : relKey;
  };

  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  let topLevelEntriesChanged = 0;

  for (const name of after.topLevelEntries) {
    if (!before.topLevelEntries.has(name)) {
      topLevelEntriesChanged += 1;
      buckets.add('top-level');
    }
  }
  for (const name of before.topLevelEntries) {
    if (!after.topLevelEntries.has(name)) {
      topLevelEntriesChanged += 1;
      buckets.add('top-level');
    }
  }

  for (const [key, afterStat] of after.files) {
    const beforeStat = before.files.get(key);
    if (!beforeStat) {
      addedCount += 1;
      buckets.add(bucketOf(key));
    } else if (
      beforeStat.size !== afterStat.size ||
      beforeStat.mtimeMs !== afterStat.mtimeMs
    ) {
      modifiedCount += 1;
      buckets.add(bucketOf(key));
    }
  }
  for (const key of before.files.keys()) {
    if (!after.files.has(key)) {
      removedCount += 1;
      buckets.add(bucketOf(key));
    }
  }

  const newlyCreatedDir = !before.exists && after.exists;
  const touched =
    newlyCreatedDir ||
    topLevelEntriesChanged > 0 ||
    addedCount > 0 ||
    removedCount > 0 ||
    modifiedCount > 0;
  return {
    touched,
    topLevelMtimeChanged,
    topLevelEntriesChanged,
    addedCount,
    removedCount,
    modifiedCount,
    changedBuckets: [...buckets].sort(),
  };
}

function cleanupTempDataDirBestEffort(dataDir: string): void {
  try {
    rmSync(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 150,
    });
  } catch (error) {
    const code =
      (error as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
    console.warn(
      `[tiny-bunny] Warning: temp verification dataDir cleanup deferred after retries (code=${code}); report output was preserved.`,
    );
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTextAssetMime(mime: unknown): boolean {
  if (typeof mime !== 'string') return false;
  const lower = mime.toLowerCase();
  return (
    lower.startsWith('text/') ||
    lower === 'application/javascript' ||
    lower === 'application/json' ||
    lower === 'image/svg+xml'
  );
}

/**
 * Normalizes CRLF -> LF strictly inside the isolated staged plugin copy (NEVER touches the
 * read-only reference repository) when a plugin declares exact static byte lengths in
 * `miniapp/node/assets.json` (e.g. `ai-office` under Windows `core.autocrlf=true`).
 * Rewrites a text file ONLY when converting `\r\n` to `\n` yields the exact declared `bytes`.
 */
function normalizeStagedAssetsLineEndings(stagedPluginDir: string): void {
  const assetsJsonPath = path.join(
    stagedPluginDir,
    'miniapp',
    'node',
    'assets.json',
  );
  if (!existsSync(assetsJsonPath)) return;

  let rawAssets: unknown;
  try {
    rawAssets = JSON.parse(readFileSync(assetsJsonPath, 'utf8'));
  } catch {
    return;
  }
  if (!rawAssets || typeof rawAssets !== 'object' || Array.isArray(rawAssets))
    return;

  const clientRoot = path.resolve(stagedPluginDir, 'miniapp', 'client');
  for (const rawEntry of Object.values(rawAssets as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry))
      continue;
    const entry = rawEntry as {
      readonly type?: unknown;
      readonly bytes?: unknown;
      readonly file?: unknown;
      readonly gzip?: unknown;
    };
    if (entry.gzip === true) continue;
    if (typeof entry.file !== 'string' || !entry.file.trim()) continue;
    if (
      typeof entry.bytes !== 'number' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0
    ) {
      continue;
    }
    if (!isTextAssetMime(entry.type)) continue;

    const assetPath = path.resolve(clientRoot, entry.file);
    const rel = path.relative(clientRoot, assetPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (!existsSync(assetPath)) continue;

    const currentBuf = readFileSync(assetPath);
    if (currentBuf.length === entry.bytes) continue;
    const lfBuf = Buffer.from(
      currentBuf.toString('utf8').replace(/\r\n/gu, '\n'),
      'utf8',
    );
    if (lfBuf.length === entry.bytes) {
      writeFileSync(assetPath, lfBuf);
    }
  }
}

function stageIsolatedSamplePackage(
  sourceRoot: string,
  destRoot: string,
): void {
  cpSync(sourceRoot, destRoot, { recursive: true });
  normalizeStagedAssetsLineEndings(destRoot);
}

function resolveBundledHostRunnerPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'host-runner.js'),
    path.resolve(here, '../../../dist/core/host-runner.js'),
    path.resolve(process.cwd(), 'dist/core/host-runner.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

async function expectRejects(
  fn: () => Promise<unknown>,
  label: string,
  expectedPattern?: RegExp | string,
): Promise<string> {
  try {
    await fn();
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : '';
    const message = formatError(error);
    const combined = code ? `[${code}] ${message}` : message;
    if (expectedPattern !== undefined) {
      const matched =
        typeof expectedPattern === 'string'
          ? combined.includes(expectedPattern)
          : expectedPattern.test(combined);
      if (!matched) {
        throw new Error(
          `Rejection for ${label} did not match expected ${String(expectedPattern)}: got ${combined}`,
        );
      }
    }
    return combined;
  }
  throw new Error(`Expected rejection for ${label}, but it succeeded.`);
}

async function verifyU1ManifestsAndNegatives(
  samples: readonly DiscoveredSample[],
  dataDir: string,
): Promise<M3VerifyCheckResult> {
  assert.equal(
    samples.length,
    21,
    `Expected 21 official MiniApp samples, found ${samples.length}`,
  );

  const parsedByPlugin = new Map<string, MiniAppContribution>();
  const nonAgentIds: string[] = [];
  const agentIds: string[] = [];

  for (const sample of samples) {
    const contribution = await readOptionalMiniAppContribution(
      sample.packageRoot,
      sample.declaredMcpServers,
    );
    assert.ok(
      contribution,
      `Sample ${sample.pluginId} must yield a MiniAppContribution`,
    );
    parsedByPlugin.set(sample.pluginId, contribution);
    if (contribution.agentAccess && contribution.agentAccess.length > 0) {
      agentIds.push(sample.pluginId);
    } else {
      nonAgentIds.push(sample.pluginId);
    }
  }

  assert.deepEqual(
    nonAgentIds.sort(),
    [...EXPECTED_M3_NON_AGENT_IDS].sort(),
    'M3 13 non-Agent sample partition mismatch',
  );
  assert.deepEqual(
    agentIds.sort(),
    [...EXPECTED_M4_AGENT_IDS].sort(),
    'M4 8 Agent sample partition mismatch',
  );

  // Verify U1 projection & sameProcessContract semantics on window vs agentAccess.
  const baseCandidate: MiniAppCandidate = {
    pluginId: 'u1-contract-probe',
    packageRoot: dataDir,
    packageDigest: 'pkg-1',
    clientDigest: 'cli-1',
    surfacePath: '/dashboard',
    surfaceWindow: {
      width: 800,
      height: 600,
      minWidth: 400,
      minHeight: 300,
      resizable: true,
    },
    lifecycle: 'on-demand',
    nodeDigest: 'node-1',
    nodeEntry: 'miniapp/node/server.mjs',
    mcpEndpoints: [],
    hostConnectorPolicy: { kind: 'deny-all' },
    agentAccess: ['session.run'],
    agentConcurrency: 4,
  };
  const view = publishedView(baseCandidate, 'gen-1');
  assert.equal(view.surfaceWindow?.width, 800);
  assert.deepEqual(view.agentAccess, ['session.run']);
  assert.equal(view.agentConcurrency, 4);
  assert.equal(
    sameMiniAppCandidate(baseCandidate, {
      ...baseCandidate,
      surfaceWindow: { width: 960, height: 700 },
    }),
    false,
    'Candidate comparison must still detect window metadata updates',
  );

  // 4 negative rejection classes against an isolated fixture root (never touches reference repo).
  const fixtureRoot = path.join(dataDir, 'u1-negative-fixture');
  mkdirSync(path.join(fixtureRoot, 'miniapp', 'client'), { recursive: true });
  mkdirSync(path.join(fixtureRoot, 'miniapp', 'node'), { recursive: true });
  writeFileSync(
    path.join(fixtureRoot, 'miniapp', 'client', 'index.html'),
    '<h1>ok</h1>',
    'utf8',
  );
  writeFileSync(
    path.join(fixtureRoot, 'miniapp', 'node', 'server.mjs'),
    'export async function start() {}\n',
    'utf8',
  );
  const canonicalRoot = await canonicalizePluginRoot(fixtureRoot, {
    rejectSymlink: true,
  });

  const baseManifest = {
    schemaVersion: 1,
    artifacts: {
      client: ['./miniapp/client'],
      node: ['./miniapp/node'],
    },
    runtime: {
      kind: 'process',
      entry: './miniapp/node/server.mjs',
      lifecycle: 'on-demand',
    },
    surface: { path: '/dashboard' },
    mcpEndpoints: [],
  };

  // Negative 1: Out-of-bounds window / invalid min>size / transparent without frameless
  const negWindowTooSmall = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        {
          ...baseManifest,
          surface: { path: '/dashboard', window: { width: 100, height: 600 } },
        },
        [],
        'miniapp',
      ),
    'window width < 200',
    'MINIAPP_SURFACE_INVALID',
  );
  const negWindowTooLarge = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        {
          ...baseManifest,
          surface: {
            path: '/dashboard',
            window: { width: 12000, height: 600 },
          },
        },
        [],
        'miniapp',
      ),
    'window width > 10000',
    'MINIAPP_SURFACE_INVALID',
  );
  const negWindowMinExceeds = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        {
          ...baseManifest,
          surface: {
            path: '/dashboard',
            window: { width: 500, minWidth: 600 },
          },
        },
        [],
        'miniapp',
      ),
    'window minWidth > width',
    'MINIAPP_SURFACE_INVALID',
  );
  const negWindowTransparentWithFrame = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        {
          ...baseManifest,
          surface: {
            path: '/dashboard',
            window: { transparent: true, frame: true },
          },
        },
        [],
        'miniapp',
      ),
    'transparent window with frame: true',
    'MINIAPP_SURFACE_INVALID',
  );

  // Negative 2: Out-of-bounds agentConcurrency
  const negConcurrencyZero = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        { ...baseManifest, agentAccess: ['session.run'], agentConcurrency: 0 },
        [],
        'miniapp',
      ),
    'agentConcurrency 0',
    'MINIAPP_AGENT_CONCURRENCY_INVALID',
  );
  const negConcurrencyTooHigh = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        { ...baseManifest, agentAccess: ['session.run'], agentConcurrency: 33 },
        [],
        'miniapp',
      ),
    'agentConcurrency 33',
    'MINIAPP_AGENT_CONCURRENCY_INVALID',
  );

  // Negative 3: Fabricated generic `permissions` top-level field
  const negPermissions = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        { ...baseManifest, permissions: ['network'] },
        [],
        'miniapp',
      ),
    'fabricated top-level permissions field',
    'MINIAPP_MANIFEST_SCHEMA_INVALID',
  );

  // Negative 4: Reserved `/__mavis` and `/__mavis/...` routes
  const negMavisExact = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        { ...baseManifest, surface: { path: '/__mavis' } },
        [],
        'miniapp',
      ),
    'surface.path /__mavis',
    'MINIAPP_ROUTE_PATH_INVALID',
  );
  const negMavisSub = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        { ...baseManifest, surface: { path: '/__mavis/guard-ready' } },
        [],
        'miniapp',
      ),
    'surface.path /__mavis/guard-ready',
    'MINIAPP_ROUTE_PATH_INVALID',
  );
  const negMavisMcp = await expectRejects(
    () =>
      readMiniAppManifest(
        canonicalRoot,
        {
          ...baseManifest,
          mcpEndpoints: [{ server: 'demo', path: '/__mavis/mcp' }],
        },
        ['demo'],
        'miniapp',
      ),
    'mcpEndpoints path /__mavis/mcp',
    'MINIAPP_ROUTE_PATH_INVALID',
  );

  return {
    id: 'm3-u1-manifests-and-negatives',
    name: 'M3-U1: 21/21 official manifests parsed + 4 negative classes rejected',
    passed: true,
    detail:
      'All 21 official MiniApps parsed cleanly (13 M3 non-Agent + 8 M4 Agent), and all 4 negative manifest classes were strictly rejected.',
    evidence: {
      totalSamples: samples.length,
      m3NonAgentCount: nonAgentIds.length,
      m4AgentCount: agentIds.length,
      negativesRejected: {
        window: [
          negWindowTooSmall,
          negWindowTooLarge,
          negWindowMinExceeds,
          negWindowTransparentWithFrame,
        ].length,
        agentConcurrency: [negConcurrencyZero, negConcurrencyTooHigh].length,
        fabricatedPermissions: Boolean(negPermissions),
        reservedMavisRoutes: [negMavisExact, negMavisSub, negMavisMcp].length,
      },
    },
  };
}

async function verifyU2LoopbackGuard(
  dataDir: string,
): Promise<M3VerifyCheckResult> {
  const authStore = createMiniAppLoopbackAuthStore();
  const runnerPath = resolveBundledHostRunnerPath();
  assert.ok(
    existsSync(runnerPath),
    `Bundled host-runner not found at ${runnerPath}`,
  );

  const createFixturePackage = (name: string, serverCode: string): string => {
    const pkgRoot = path.join(dataDir, 'u2-fixtures', name);
    mkdirSync(path.join(pkgRoot, 'miniapp', 'client'), { recursive: true });
    mkdirSync(path.join(pkgRoot, 'miniapp', 'node'), { recursive: true });
    writeFileSync(
      path.join(pkgRoot, 'miniapp', 'client', 'index.html'),
      '<h1>u2</h1>',
      'utf8',
    );
    writeFileSync(
      path.join(pkgRoot, 'miniapp', 'node', 'server.mjs'),
      serverCode,
      'utf8',
    );
    return pkgRoot;
  };

  const guardedRoot = createFixturePackage(
    'u2-guarded-probe',
    `
import { createServer } from 'node:http';
export async function start(context) {
  let businessHits = 0;
  let wsUpgradeHits = 0;
  let lastWsHadAuth = false;
  const server = createServer((req, res) => {
    businessHits += 1;
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/echo-headers') {
      const hasAuthHeader = Object.keys(req.headers).some((k) => k.toLowerCase() === '${MINIAPP_LOOPBACK_AUTH_HEADER}');
      const distinctHasAuth = Object.keys(req.headersDistinct || {}).some((k) => k.toLowerCase() === '${MINIAPP_LOOPBACK_AUTH_HEADER}');
      const rawHasAuth = (req.rawHeaders || []).some((v, idx) => idx % 2 === 0 && String(v).toLowerCase() === '${MINIAPP_LOOPBACK_AUTH_HEADER}');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        businessHits,
        wsUpgradeHits,
        lastWsHadAuth,
        hasAuthHeader,
        distinctHasAuth,
        rawHasAuth,
        host: req.headers.host || '',
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<h1>guarded-ok</h1>');
  });
  server.on('upgrade', (req, socket) => {
    wsUpgradeHits += 1;
    lastWsHadAuth =
      Object.keys(req.headers).some((k) => k.toLowerCase() === '${MINIAPP_LOOPBACK_AUTH_HEADER}') ||
      Object.keys(req.headersDistinct || {}).some((k) => k.toLowerCase() === '${MINIAPP_LOOPBACK_AUTH_HEADER}') ||
      (req.rawHeaders || []).some((v, idx) => idx % 2 === 0 && String(v).toLowerCase() === '${MINIAPP_LOOPBACK_AUTH_HEADER}');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\\r\\n' +
      'Upgrade: websocket\\r\\n' +
      'Connection: Upgrade\\r\\n' +
      'X-Upgrade-Auth-Present: ' + String(lastWsHadAuth) + '\\r\\n\\r\\n',
    );
    socket.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(context.listen.port, context.listen.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    dispose: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
`,
  );

  // Raw node:net TCP server (NOT using node:http) — MUST fail guard-ready verification!
  const unguardedNetRoot = createFixturePackage(
    'u2-unguarded-net',
    `
import net from 'node:net';
export async function start(context) {
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(context.listen.port, context.listen.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    dispose: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
`,
  );

  const adapter = createMiniAppNodeRuntimeAdapter({
    runnerPath,
    loopbackAuthStore: authStore,
    runnerStartTimeoutMs: 8_000,
    resolvePluginDataDir: (pluginId) =>
      path.join(dataDir, 'u2-plugin-data', pluginId),
    verifyCandidate: async () => true,
    materializePackage: async ({ sourceRoot, targetRoot }) => {
      cpSync(sourceRoot, targetRoot, { recursive: true });
    },
    isPortReserved: () => false,
  });

  const makeCandidate = (
    pluginId: string,
    packageRoot: string,
  ): MiniAppCandidate => {
    const digest = createHash('sha256').update(pluginId).digest('hex');
    return {
      pluginId,
      packageRoot,
      packageDigest: digest,
      clientDigest: digest,
      nodeDigest: digest,
      surfacePath: '/dashboard',
      lifecycle: 'on-demand',
      nodeEntry: 'miniapp/node/server.mjs',
      mcpEndpoints: [],
      hostConnectorPolicy: { kind: 'deny-all' },
    };
  };

  const guardedCandidate = makeCandidate('u2-guarded-probe', guardedRoot);

  // 1. Generation 1: HTTP 401/200, header stripping, invalid Host, WS upgrade auth
  const rt1 = await adapter.prepare({
    candidate: guardedCandidate,
    processGeneration: 'gen-1',
    signal: new AbortController().signal,
    onLog: () => undefined,
  });

  let token1 = '';
  try {
    const cred1 = authStore.get('u2-guarded-probe', 'gen-1');
    assert.ok(cred1, 'U2 authStore must hold generation 1 credential');
    assert.equal(cred1.headerName, MINIAPP_LOOPBACK_AUTH_HEADER);
    assert.equal(cred1.port, rt1.port);
    token1 = cred1.token;

    // Reserved guard-ready route checks
    const guardUnauth = await rawHttpRequest({
      port: rt1.port,
      method: 'GET',
      path: MINIAPP_GUARD_HEALTH_PATH,
      headers: { Host: `127.0.0.1:${rt1.port}` },
    });
    assert.equal(
      guardUnauth.status,
      401,
      'Guard-ready route without auth must return 401',
    );

    const guardAuth = await rawHttpRequest({
      port: rt1.port,
      method: 'GET',
      path: MINIAPP_GUARD_HEALTH_PATH,
      headers: {
        Host: `127.0.0.1:${rt1.port}`,
        [MINIAPP_LOOPBACK_AUTH_HEADER]: token1,
      },
    });
    assert.equal(
      guardAuth.status,
      200,
      'Guard-ready route with valid auth must return 200',
    );
    const guardBody = guardAuth.json<{
      ok: boolean;
      guarded: boolean;
      processGeneration: string;
    }>();
    assert.equal(guardBody.ok, true);
    assert.equal(guardBody.guarded, true);
    assert.equal(guardBody.processGeneration, 'gen-1');

    const mavisOther = await rawHttpRequest({
      port: rt1.port,
      method: 'GET',
      path: '/__mavis/other',
      headers: {
        Host: `127.0.0.1:${rt1.port}`,
        [MINIAPP_LOOPBACK_AUTH_HEADER]: token1,
      },
    });
    assert.equal(
      mavisOther.status,
      404,
      'Other /__mavis/* routes must return 404',
    );

    // Unauthenticated + wrong token requests MUST get 401 and MUST NOT invoke business handler
    const httpUnauth = await rawHttpRequest({
      port: rt1.port,
      method: 'GET',
      path: '/echo-headers',
      headers: { Host: `127.0.0.1:${rt1.port}` },
    });
    assert.equal(httpUnauth.status, 401);

    const httpWrong = await rawHttpRequest({
      port: rt1.port,
      method: 'GET',
      path: '/echo-headers',
      headers: {
        Host: `127.0.0.1:${rt1.port}`,
        [MINIAPP_LOOPBACK_AUTH_HEADER]: '0'.repeat(64),
      },
    });
    assert.equal(httpWrong.status, 401);

    // Invalid Host header even WITH valid token MUST be rejected and NOT reach business handler
    const badHost = await rawHttpRequest({
      port: rt1.port,
      method: 'GET',
      path: '/echo-headers',
      headers: {
        Host: 'evil.example.com',
        [MINIAPP_LOOPBACK_AUTH_HEADER]: token1,
      },
    });
    assert.ok(
      badHost.status === 403 || badHost.status === 401,
      `Expected 403/401 for forged Host, got ${badHost.status}`,
    );

    // WS upgrade WITHOUT auth -> rejected (401/closed), NOT reaching upgrade handler
    const wsUnauthRaw = await rawTcpHttpRequest(
      rt1.port,
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${rt1.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    assert.equal(
      parseHttpStatusLine(wsUnauthRaw),
      401,
      `Unauthenticated WS upgrade must return 401, got: ${wsUnauthRaw.slice(0, 80)}`,
    );

    // WS upgrade WITH forged Host + valid auth -> rejected (403/401)
    const wsBadHostRaw = await rawTcpHttpRequest(
      rt1.port,
      `GET /ws HTTP/1.1\r\nHost: evil.example.com\r\n${MINIAPP_LOOPBACK_AUTH_HEADER}: ${token1}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    const wsBadHostStatus = parseHttpStatusLine(wsBadHostRaw);
    assert.ok(
      wsBadHostStatus === 403 || wsBadHostStatus === 401,
      `WS upgrade with forged Host must fail 403/401, got ${wsBadHostStatus}`,
    );

    // WS upgrade WITH valid auth + valid Host -> 101 Switching Protocols + auth stripped!
    const wsAuthRaw = await rawTcpHttpRequest(
      rt1.port,
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${rt1.port}\r\n${MINIAPP_LOOPBACK_AUTH_HEADER}: ${token1}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    assert.equal(
      parseHttpStatusLine(wsAuthRaw),
      101,
      'Authorized WS upgrade must return 101',
    );
    assert.ok(
      wsAuthRaw.includes('X-Upgrade-Auth-Present: false'),
      'Loopback auth header must be stripped before WS upgrade callback',
    );

    // Authorized HTTP request: proves previous rejected requests NEVER reached business callback
    // AND verifies auth header was stripped from both `headers` and `rawHeaders`.
    const httpAuth = await rawHttpRequest({
      port: rt1.port,
      method: 'GET',
      path: '/echo-headers',
      headers: {
        Host: `127.0.0.1:${rt1.port}`,
        [MINIAPP_LOOPBACK_AUTH_HEADER]: token1,
      },
    });
    assert.equal(httpAuth.status, 200);
    const echo = httpAuth.json<{
      businessHits: number;
      wsUpgradeHits: number;
      lastWsHadAuth: boolean;
      hasAuthHeader: boolean;
      distinctHasAuth: boolean;
      rawHasAuth: boolean;
    }>();
    assert.equal(
      echo.businessHits,
      1,
      `Rejected HTTP requests must never execute business handler (observed ${echo.businessHits})`,
    );
    assert.equal(
      echo.wsUpgradeHits,
      1,
      `Rejected WS upgrades must never execute upgrade handler (observed ${echo.wsUpgradeHits})`,
    );
    assert.equal(
      echo.hasAuthHeader,
      false,
      'Credential header must be stripped from req.headers',
    );
    assert.equal(
      echo.distinctHasAuth,
      false,
      'Credential header must be stripped from req.headersDistinct',
    );
    assert.equal(
      echo.rawHasAuth,
      false,
      'Credential header must be stripped from req.rawHeaders',
    );
    assert.equal(
      echo.lastWsHadAuth,
      false,
      'Credential header must be stripped from WS upgrade req',
    );
  } finally {
    await rt1.stop();
  }

  assert.equal(
    authStore.get('u2-guarded-probe', 'gen-1'),
    undefined,
    'Generation 1 credential must be revoked on stop',
  );

  // 2. Restart generation 2: old token -> 401, new token -> 200
  const rt2 = await adapter.prepare({
    candidate: guardedCandidate,
    processGeneration: 'gen-2',
    signal: new AbortController().signal,
    onLog: () => undefined,
  });
  try {
    const cred2 = authStore.get('u2-guarded-probe', 'gen-2');
    assert.ok(cred2, 'Generation 2 credential must be registered');
    assert.notEqual(
      cred2.token,
      token1,
      'Restart must rotate loopback credential token',
    );

    const staleTokenRes = await rawHttpRequest({
      port: rt2.port,
      method: 'GET',
      path: '/dashboard',
      headers: {
        Host: `127.0.0.1:${rt2.port}`,
        [MINIAPP_LOOPBACK_AUTH_HEADER]: token1,
      },
    });
    assert.equal(
      staleTokenRes.status,
      401,
      'Old generation token must receive 401 after restart',
    );

    const freshTokenRes = await rawHttpRequest({
      port: rt2.port,
      method: 'GET',
      path: '/dashboard',
      headers: {
        Host: `127.0.0.1:${rt2.port}`,
        [MINIAPP_LOOPBACK_AUTH_HEADER]: cred2.token,
      },
    });
    assert.equal(
      freshTokenRes.status,
      200,
      'New generation token must receive 200',
    );
  } finally {
    await rt2.stop();
  }
  assert.equal(
    authStore.get('u2-guarded-probe', 'gen-2'),
    undefined,
    'Generation 2 credential must be revoked on stop',
  );

  // 3. Non-guarded raw node:net server MUST fail guard readiness check
  const shortAdapter = createMiniAppNodeRuntimeAdapter({
    runnerPath,
    loopbackAuthStore: authStore,
    runnerStartTimeoutMs: 2_500,
    maxPortAttempts: 1,
    resolvePluginDataDir: (pluginId) =>
      path.join(dataDir, 'u2-plugin-data', pluginId),
    verifyCandidate: async () => true,
    materializePackage: async ({ sourceRoot, targetRoot }) => {
      cpSync(sourceRoot, targetRoot, { recursive: true });
    },
    isPortReserved: () => false,
  });

  const unguardedFailure = await expectRejects(
    () =>
      shortAdapter.prepare({
        candidate: makeCandidate('u2-unguarded-net', unguardedNetRoot),
        processGeneration: 'gen-unguarded',
        signal: new AbortController().signal,
        onLog: () => undefined,
      }),
    'non-guarded raw net TCP server',
    /READINESS_TIMEOUT|GUARD|RUNNER_START_FAILED|timed out/iu,
  );

  return {
    id: 'm3-u2-loopback-guard',
    name: 'M3-U2: HTTP 401/200 + header strip + WS upgrade + Host + non-guarded reject + rotation',
    passed: true,
    detail:
      'Verified process-level node:http guard (HTTP + WS + Host allowlist + 3-view header stripping), rejected non-guarded TCP server, and confirmed old-generation token gets 401 after restart.',
    evidence: {
      httpUnauthBlockedBeforeBusiness: true,
      headerStrippedFromHeadersDistinctAndRawHeaders: true,
      wsUpgradeAuthAndStrippingVerified: true,
      forgedHostRejected: true,
      nonGuardedServerRejected: Boolean(unguardedFailure),
      generationRotationVerified: true,
    },
  };
}

async function verifyU3ManagedMcpAuth(
  samples: readonly DiscoveredSample[],
  dataDir: string,
): Promise<M3VerifyCheckResult> {
  const u3DataDir = path.join(dataDir, 'u3-mcp-runtime');
  const pluginsDir = path.join(u3DataDir, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });

  const targets: readonly {
    readonly pluginId: string;
    readonly serverName: string;
    readonly mcpPath: string;
    readonly readOnlyTool: string;
    readonly toolArgs: Record<string, unknown>;
  }[] = [
    {
      pluginId: 'self-drive-route-planner',
      serverName: 'route-planner',
      mcpPath: '/mcp/route-planner',
      readOnlyTool: 'map_open',
      toolArgs: {},
    },
    {
      pluginId: 'chinese-divination',
      serverName: 'divination',
      mcpPath: '/mcp/divination',
      readOnlyTool: 'divination_almanac',
      toolArgs: {},
    },
  ];

  for (const target of targets) {
    const sample = samples.find((s) => s.pluginId === target.pluginId);
    assert.ok(sample, `Missing required U3 sample ${target.pluginId}`);
    stageIsolatedSamplePackage(
      sample.packageRoot,
      path.join(pluginsDir, target.pluginId),
    );
  }

  const runtime = await createTinyBunnyRuntimeHost({
    dataDir: u3DataDir,
    profile: 'desktop',
    enableLiveMcp: true,
  });

  const evidencePerPlugin: Record<string, unknown> = {};
  try {
    const miniAppsApi = runtime.host.application?.miniApps;
    assert.ok(miniAppsApi, 'Desktop runtime must expose application.miniApps');

    for (const target of targets) {
      const launched = await miniAppsApi.open({ pluginId: target.pluginId });
      const cred = getMiniAppLoopbackCredential(
        target.pluginId,
        launched.launch.runId,
      );
      assert.ok(cred, `Missing U2 loopback credential for ${target.pluginId}`);

      try {
        // Direct unauthenticated POST to MCP endpoint MUST get 401.
        const unauthMcp = await rawHttpRequest({
          port: cred.port,
          method: 'POST',
          path: target.mcpPath,
          headers: {
            Host: `127.0.0.1:${cred.port}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'ping',
            params: {},
          }),
        });
        assert.equal(
          unauthMcp.status,
          401,
          `Unauthenticated MCP POST to ${target.pluginId} must return 401`,
        );

        // Build clean PluginSnapshotMcpServer with ZERO plaintext credentials in transport/configJson.
        const transport = {
          type: 'http' as const,
          url: new URL(target.mcpPath, cred.origin).toString(),
        };
        const configJson = JSON.stringify(transport);
        assert.ok(
          !configJson.includes(cred.token),
          'Plaintext loopback credential must never appear in configJson',
        );

        const capturedLogs: string[] = [];
        const logger = {
          debug: (msg: string, meta?: Record<string, unknown>) =>
            capturedLogs.push(`${msg} ${JSON.stringify(meta ?? {})}`),
          info: (msg: string, meta?: Record<string, unknown>) =>
            capturedLogs.push(`${msg} ${JSON.stringify(meta ?? {})}`),
          warn: (msg: string, meta?: Record<string, unknown>) =>
            capturedLogs.push(`${msg} ${JSON.stringify(meta ?? {})}`),
          error: (msg: string, meta?: Record<string, unknown>) =>
            capturedLogs.push(`${msg} ${JSON.stringify(meta ?? {})}`),
        };

        const mcpRuntime = new PluginMcpRuntime({
          logger,
          listToolsTimeoutMs: 15_000,
        });

        try {
          const snapshotEntry = {
            pluginId: { name: target.pluginId, marketplace: 'local' },
            pluginName: target.pluginId,
            source: 'LOCAL_MINIMAX' as const,
            packageContentDigest: `u3-${target.pluginId}`,
            managedIdentity: {
              kind: 'miniapp' as const,
              endpointId: target.serverName,
              miniAppGeneration: `m3-${launched.launch.runId}`,
              processGeneration: launched.launch.runId,
            },
            server: {
              name: target.serverName,
              resolvedServer: {
                name: target.serverName,
                enabled: true,
                transport,
              },
              declaredTools: [],
              configJson,
            },
          };

          const reconciled = await mcpRuntime.reconcile([snapshotEntry], {
            inventoryMode: 'discover-managed',
          });
          assert.equal(
            reconciled.failedServerCount,
            0,
            `McpConnectionPool reconcile failed for ${target.pluginId}: ${JSON.stringify(reconciled.diagnostics)}`,
          );
          assert.ok(
            reconciled.runtimeTools.length > 0,
            `Expected tools/list > 0 for ${target.pluginId}`,
          );

          const binding = reconciled.runtimeToolBindings?.find(
            (b) => b.mcpToolName === target.readOnlyTool,
          );
          assert.ok(
            binding,
            `Expected read-only tool "${target.readOnlyTool}" on ${target.pluginId}`,
          );

          const execResult = await binding.tool.impl.execute(
            {
              sessionId: 'm3-verify-u3-session',
              turnId: 'm3-verify-u3-turn',
              workspaceDir: u3DataDir,
              agentName: 'worker-lite',
            } as Parameters<typeof binding.tool.impl.execute>[0],
            target.toolArgs,
            undefined,
          );
          assert.notEqual(
            execResult.isError,
            true,
            `Read-only MCP tool "${target.readOnlyTool}" returned error: ${execResult.text}`,
          );
          assert.ok(
            execResult.text.trim().length > 0,
            `Read-only MCP tool "${target.readOnlyTool}" returned empty text`,
          );

          // Assert zero plaintext credential leakage across configJson, resolvedServer, logs, and tool output.
          const leakSurface = [
            snapshotEntry.server.configJson,
            JSON.stringify(snapshotEntry.server.resolvedServer),
            capturedLogs.join('\n'),
            execResult.text,
          ].join('\n');
          assert.ok(
            !leakSurface.includes(cred.token),
            `SECURITY FAILURE: plaintext loopback credential leaked in ${target.pluginId} MCP surface`,
          );

          evidencePerPlugin[target.pluginId] = {
            serverName: target.serverName,
            unauthStatus: unauthMcp.status,
            enumeratedToolsCount: reconciled.runtimeTools.length,
            calledTool: target.readOnlyTool,
            toolOutputLength: execResult.text.length,
            zeroPlaintextLeak: true,
          };
        } finally {
          await mcpRuntime.close();
        }
      } finally {
        await miniAppsApi.stop({ pluginId: target.pluginId });
      }
    }
  } finally {
    await runtime.close();
  }

  return {
    id: 'm3-u3-managed-mcp-auth',
    name: 'M3-U3: Managed MCP pool auth (self-drive-route-planner + chinese-divination) & zero leak',
    passed: true,
    detail:
      'Both MCP MiniApps completed initialize, tools/list, and 1 read-only callTool via McpConnectionPool on-demand header injection with zero plaintext credential in configJson or logs.',
    evidence: evidencePerPlugin,
  };
}

async function verifyCoreGatewayAndPresenter(
  samples: readonly DiscoveredSample[],
  dataDir: string,
): Promise<M3VerifyCheckResult> {
  const coreDir = path.join(dataDir, 'core-gateway-e2e');
  const pluginsDir = path.join(coreDir, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });

  for (const id of ['hello-miniapp', 'timezone-guard']) {
    const sample = samples.find((s) => s.pluginId === id);
    assert.ok(sample, `Missing sample ${id}`);
    stageIsolatedSamplePackage(sample.packageRoot, path.join(pluginsDir, id));
  }

  const server = await startCoreServer({
    dataDir: coreDir,
    runtimeMode: 'live',
  });

  const authHeaders = (extra: Record<string, string> = {}) => ({
    Host: `127.0.0.1:${server.port}`,
    Authorization: `Bearer ${server.ownerToken}`,
    'Content-Type': 'application/json',
    ...extra,
  });

  try {
    // 1. Reserved /__mavis routes return 404 on Core HTTP API
    const mavisRoot = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/__mavis',
      headers: authHeaders(),
    });
    assert.equal(mavisRoot.status, 404);
    const mavisSub = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/__mavis/guard-ready',
      headers: authHeaders(),
    });
    assert.equal(mavisSub.status, 404);

    // 2. Installed MiniApps discovered + M2 syncAppDetailAgents created app-<id>
    const listedRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps',
      headers: authHeaders(),
    });
    assert.equal(listedRes.status, 200);
    const listed = listedRes.json<Array<{ id: string }>>();
    assert.ok(listed.some((a) => a.id === 'hello-miniapp'));
    assert.ok(listed.some((a) => a.id === 'timezone-guard'));

    const helloAgentMd = path.join(
      coreDir,
      'agents',
      normalizeAppDetailAgentName('hello-miniapp'),
      'agent.md',
    );
    assert.ok(
      existsSync(helloAgentMd),
      'syncAppDetailAgents must materialize app-hello-miniapp',
    );

    // 3. One-time viewToken redemption + zero leakage in /v1/snapshot
    const openRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/timezone-guard/open',
      headers: authHeaders(),
      body: '{}',
    });
    assert.equal(openRes.status, 200);
    const { viewToken } = openRes.json<{ viewToken: string }>();
    assert.ok(viewToken.length >= 32);

    const launchRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/timezone-guard/launch',
      headers: authHeaders(),
      body: JSON.stringify({ viewToken }),
    });
    assert.equal(launchRes.status, 200);
    const coords = launchRes.json<MiniAppLaunchCoordinates>();
    assert.equal(coords.appId, 'timezone-guard');
    assert.equal(coords.loopbackHeader.name, MINIAPP_LOOPBACK_AUTH_HEADER);
    assert.equal(coords.surfaceWindow?.width, 560);
    assert.equal(coords.surfaceWindow?.height, 860);

    // Replay of consumed viewToken MUST fail with 410
    const replayRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/timezone-guard/launch',
      headers: authHeaders(),
      body: JSON.stringify({ viewToken }),
    });
    assert.equal(
      replayRes.status,
      410,
      'Consumed viewToken must be rejected on replay',
    );

    const snapshotRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/v1/snapshot',
      headers: authHeaders(),
    });
    assert.equal(snapshotRes.status, 200);
    assert.ok(
      !snapshotRes.body.includes(viewToken),
      'viewToken must never enter ShellState',
    );
    assert.ok(
      !snapshotRes.body.includes(coords.origin),
      'Launch origin must never enter ShellState',
    );
    assert.ok(
      !snapshotRes.body.includes(coords.loopbackHeader.value),
      'Loopback credential must never enter ShellState',
    );

    // 4. Bridge contracts: agent.* -> 403 NOT_PERMITTED, message.append draft-only, window.* ceiling
    const agentRes = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/timezone-guard/bridge',
      headers: authHeaders(),
      body: JSON.stringify({ method: 'agent.run', args: { text: 'hi' } }),
    });
    assert.equal(agentRes.status, 403);
    assert.equal(
      agentRes.json<{ error: { code: string } }>().error.code,
      'NOT_PERMITTED',
    );

    const unconfirmedAppend = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/timezone-guard/bridge',
      headers: authHeaders(),
      body: JSON.stringify({
        method: 'message.append',
        args: { text: 'hello', confirmed: false },
      }),
    });
    assert.equal(unconfirmedAppend.status, 403);
    assert.equal(
      unconfirmedAppend.json<{ error: { code: string } }>().error.code,
      'NOT_ALLOWED',
    );

    const tooLargeAppend = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/timezone-guard/bridge',
      headers: authHeaders(),
      body: JSON.stringify({
        method: 'message.append',
        args: { text: 'a'.repeat(100_001), confirmed: true },
      }),
    });
    assert.equal(tooLargeAppend.status, 413);
    assert.equal(
      tooLargeAppend.json<{ error: { code: string } }>().error.code,
      'TEXT_TOO_LARGE',
    );

    const cursorBeforeAppend = server.engine.events.currentCursor();
    const okAppend = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/timezone-guard/bridge',
      headers: authHeaders(),
      body: JSON.stringify({
        method: 'message.append',
        args: { text: 'unsent draft line', confirmed: true },
      }),
    });
    assert.equal(okAppend.status, 200);
    assert.deepEqual(okAppend.json(), {
      appended: true,
      draftLength: 'unsent draft line'.length,
    });
    assert.equal(
      server.engine.miniAppGateway.getDraft('timezone-guard'),
      'unsent draft line',
    );
    assert.equal(
      server.engine.getMiniAppDetail('timezone-guard').messages.length,
      0,
      'message.append must only append unsent draft and never mutate sent chat history',
    );
    const appendedEvents = server.engine.events.listAfter(cursorBeforeAppend);
    assert.ok(
      appendedEvents.some(
        (ev) =>
          ev.type === 'composer.draft.appended' &&
          ev.conversationId === 'timezone-guard' &&
          ev.text === 'unsent draft line',
      ),
      'Confirmed message.append must emit composer.draft.appended ShellEvent',
    );

    const badWindowCeiling = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/timezone-guard/bridge',
      headers: authHeaders(),
      body: JSON.stringify({
        method: 'window.update',
        args: { mode: 'window', alwaysOnTop: true },
      }),
    });
    assert.equal(badWindowCeiling.status, 403);
    assert.equal(
      badWindowCeiling.json<{ error: { code: string } }>().error.code,
      'NOT_PERMITTED',
    );

    const badWindowMinDim = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/timezone-guard/bridge',
      headers: authHeaders(),
      body: JSON.stringify({
        method: 'window.update',
        args: { mode: 'window', width: 300, height: 600 },
      }),
    });
    assert.equal(
      badWindowMinDim.status,
      400,
      'window.update width < manifest minWidth (400) must return 400 INVALID_REQUEST',
    );

    // 4b. Deterministic Gateway token supersede & TTL expiration (410 VIEW_TOKEN_EXPIRED)
    let fakeNow = 1_000_000;
    const ttlGateway = new MiniAppGateway({
      viewTokenTtlMs: 1_000,
      nowMs: () => fakeNow,
    });
    const tFirst = ttlGateway.issueViewToken(coords);
    const tSecond = ttlGateway.issueViewToken(coords);
    await expectRejects(
      async () => ttlGateway.redeemViewToken(coords.appId, tFirst),
      'superseded viewToken',
      'INVALID_VIEW_TOKEN',
    );
    fakeNow += 2_000;
    await expectRejects(
      async () => ttlGateway.redeemViewToken(coords.appId, tSecond),
      'expired viewToken',
      'VIEW_TOKEN_EXPIRED',
    );

    // 5. Presenter open/close emits Main-only signal
    const observedSignals: MiniAppPresenterSignal[] = [];
    const unsubscribe = server.engine.miniAppPresenter.subscribe((sig) =>
      observedSignals.push(sig),
    );
    try {
      await server.engine.miniAppPresenter.open({
        sessionId: 'test-session',
        pluginId: 'hello-miniapp',
      });
      await server.engine.stopMiniApp('hello-miniapp');
      await server.engine.stopMiniApp('timezone-guard');
    } finally {
      unsubscribe();
    }
    assert.ok(
      observedSignals.some(
        (s) => s.kind === 'open' && s.appId === 'hello-miniapp' && s.viewToken,
      ),
      'Presenter.open must emit Main-only open signal with viewToken',
    );
    assert.ok(
      observedSignals.some(
        (s) => s.kind === 'close' && s.appId === 'hello-miniapp',
      ),
      'Stopping MiniApp must emit close signal',
    );
  } finally {
    await server.close();
  }

  return {
    id: 'm3-core-gateway-presenter',
    name: 'M3-Core: Gateway one-time launch redeem, Presenter signals, /__mavis 404, bridge & app-<id>',
    passed: true,
    detail:
      'Verified Core HTTP /__mavis 404, one-time viewToken redemption + replay 410, ShellState zero-leak, Presenter signals, M3 bridge boundaries, and syncAppDetailAgents linkage.',
  };
}

async function verifyMatrix13NonAgentSamples(
  samples: readonly DiscoveredSample[],
  dataDir: string,
): Promise<{
  readonly check: M3VerifyCheckResult;
  readonly rows: readonly M3SampleMatrixRow[];
}> {
  const matrixDataDir = path.join(dataDir, 'matrix-13-runtime');
  const pluginsDir = path.join(matrixDataDir, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
  // Seed isolated config.yaml & v2/sessions so plugins walking ancestors of context.dataDir
  // (e.g. openrouter-model-manager, mcode-token-usage-board) stay strictly inside matrixDataDir
  // and never fall back to ~/.minimax.
  mkdirSync(path.join(matrixDataDir, 'v2', 'sessions'), { recursive: true });
  writeFileSync(
    path.join(matrixDataDir, 'config.yaml'),
    '# Tiny Bunny M3 isolated matrix config\n',
    'utf8',
  );

  const nonAgentSamples = EXPECTED_M3_NON_AGENT_IDS.map((id) => {
    const sample = samples.find((s) => s.pluginId === id);
    assert.ok(sample, `Missing M3 non-Agent sample "${id}" in reference repo`);
    stageIsolatedSamplePackage(sample.packageRoot, path.join(pluginsDir, id));
    return sample;
  });

  const runtime = await createTinyBunnyRuntimeHost({
    dataDir: matrixDataDir,
    profile: 'desktop',
    enableLiveMcp: true,
  });

  const rows: M3SampleMatrixRow[] = [];
  try {
    const miniAppsApi = runtime.host.application?.miniApps;
    assert.ok(miniAppsApi, 'Desktop runtime must expose application.miniApps');

    for (const sample of nonAgentSamples) {
      const startAt = Date.now();
      let surfacePath = '/';
      let hasWindowDeclaration = false;
      let hasMcpEndpoints = sample.declaredMcpServers.length > 0;
      let unauthStatus = 0;
      let surfaceHttpStatus = 0;
      let surfaceBytes = 0;
      let credentialRevokedAfterStop = false;
      let startupMs = 0;
      let stopMs = 0;
      let runId = '';

      try {
        const contribution = await readOptionalMiniAppContribution(
          sample.packageRoot,
          sample.declaredMcpServers,
        );
        if (contribution) {
          surfacePath = contribution.surface.path;
          hasWindowDeclaration = Boolean(contribution.surface.window);
          hasMcpEndpoints = contribution.mcpEndpoints.length > 0;
        }

        const launched = await miniAppsApi.open({ pluginId: sample.pluginId });
        startupMs = Date.now() - startAt;
        runId = launched.launch.runId;
        surfacePath = launched.launch.surfacePath;

        const cred = getMiniAppLoopbackCredential(sample.pluginId, runId);
        assert.ok(cred, `Missing loopback credential for ${sample.pluginId}`);

        const unauthRes = await rawHttpRequest({
          port: cred.port,
          method: 'GET',
          path: surfacePath,
          headers: { Host: `127.0.0.1:${cred.port}` },
        });
        unauthStatus = unauthRes.status;
        assert.equal(
          unauthStatus,
          401,
          `${sample.pluginId} unauthenticated surface must return 401`,
        );

        const authRes = await rawHttpRequest({
          port: cred.port,
          method: 'GET',
          path: surfacePath,
          headers: {
            Host: `127.0.0.1:${cred.port}`,
            [cred.headerName]: cred.token,
          },
        });
        surfaceHttpStatus = authRes.status;
        surfaceBytes = Buffer.byteLength(authRes.body, 'utf8');
        assert.equal(
          surfaceHttpStatus,
          200,
          `${sample.pluginId} authenticated surface ${surfacePath} returned HTTP ${surfaceHttpStatus}`,
        );
        assert.ok(
          surfaceBytes > 0,
          `${sample.pluginId} surface body must not be empty`,
        );

        const stopStart = Date.now();
        await miniAppsApi.stop({ pluginId: sample.pluginId });
        stopMs = Date.now() - stopStart;

        credentialRevokedAfterStop =
          getMiniAppLoopbackCredential(sample.pluginId, runId) === undefined;
        assert.equal(
          credentialRevokedAfterStop,
          true,
          `${sample.pluginId} credential must be revoked after stop`,
        );

        rows.push({
          pluginId: sample.pluginId,
          displayName: sample.displayName,
          surfacePath,
          hasWindowDeclaration,
          hasMcpEndpoints,
          unauthStatus,
          surfaceHttpStatus,
          surfaceBytes,
          credentialRevokedAfterStop,
          startupMs,
          stopMs,
          passed: true,
        });
      } catch (error) {
        if (runId) {
          await miniAppsApi
            .stop({ pluginId: sample.pluginId })
            .catch(() => undefined);
          credentialRevokedAfterStop =
            getMiniAppLoopbackCredential(sample.pluginId, runId) === undefined;
        }
        rows.push({
          pluginId: sample.pluginId,
          displayName: sample.displayName,
          surfacePath,
          hasWindowDeclaration,
          hasMcpEndpoints,
          unauthStatus,
          surfaceHttpStatus,
          surfaceBytes,
          credentialRevokedAfterStop,
          startupMs: startupMs || Date.now() - startAt,
          stopMs,
          passed: false,
          error: formatError(error),
        });
      }
    }
  } finally {
    await runtime.close();
  }

  const passedCount = rows.filter((r) => r.passed).length;
  const allPassed = passedCount === EXPECTED_M3_NON_AGENT_IDS.length;
  return {
    check: {
      id: 'm3-13-samples-matrix',
      name: 'M3-13: 13 non-Agent official MiniApps cold-start, HTTP 401/200 surface & stop matrix',
      passed: allPassed,
      detail: `${passedCount}/${EXPECTED_M3_NON_AGENT_IDS.length} official non-Agent MiniApps passed cold-start, HTTP 401/200 surface check, and clean stop.`,
      evidence: {
        passedCount,
        totalCount: EXPECTED_M3_NON_AGENT_IDS.length,
        failedIds: rows.filter((r) => !r.passed).map((r) => r.pluginId),
      },
    },
    rows,
  };
}

/**
 * Runs the complete offline/isolated M3 verification suite (zero ~/.minimax access, zero API key):
 * - M3-U1: 21/21 official MiniApp manifests + 4 negative rejection classes
 * - M3-U2: real process-level loopback guard (HTTP 401/200, header stripping, WS upgrade, Host,
 *   non-guarded process rejection, restart rotation)
 * - M3-U3: managed MCP pool auth on `self-drive-route-planner` & `chinese-divination` + zero leak
 * - M3-Core: Gateway one-time launch redeem, Presenter signals, /__mavis 404, bridge, app-<id>
 * - M3-13: all 13 non-Agent official MiniApps install -> cold-start -> HTTP 401/200 -> stop matrix
 */
export async function runM3Verify(
  options: M3VerifyOptions = {},
): Promise<M3VerifyReport> {
  enforceZeroTelemetryEnvironment();
  // Only auto-remove when the directory was freshly auto-generated for this run (neither explicit nor env-provided).
  const autoTemp =
    !options.dataDir?.trim() &&
    !process.env.TINY_BUNNY_DATA_DIR?.trim() &&
    !process.env.MINIMAX_DATA_DIR?.trim();
  const dataDir = resolveIsolatedDataDir(
    options.dataDir,
    `m3-verify-${randomUUID().slice(0, 8)}`,
  );
  mkdirSync(dataDir, { recursive: true });
  const samplesRoot = resolveSamplesRoot(options.samplesDir);

  const minimaxBefore = captureMinimaxSnapshot();
  const checks: M3VerifyCheckResult[] = [];
  let matrix13: readonly M3SampleMatrixRow[] = [];
  // Keep the event loop referenced while upstream node-runtime uses unref'd retry timers.
  const runtimeKeepalive = setInterval(() => undefined, 30_000);
  const suiteTimeoutMs = options.timeoutMs ?? DEFAULT_SUITE_TIMEOUT_MS;
  let suiteTimedOut = false;
  const suiteTimeoutHandle = setTimeout(() => {
    suiteTimedOut = true;
    console.error(
      `[tiny-bunny] FATAL: M3 verification exceeded overall timeout (${suiteTimeoutMs}ms); forcing non-zero exit.`,
    );
    process.exit(1);
  }, suiteTimeoutMs);
  suiteTimeoutHandle.unref?.();

  const runGroup = async (
    id: string,
    name: string,
    fn: () => Promise<M3VerifyCheckResult>,
  ): Promise<void> => {
    try {
      const result = await fn();
      checks.push(result);
      console.log(
        `[${result.passed ? 'PASS' : 'FAIL'}] ${result.id}: ${result.detail}`,
      );
    } catch (error) {
      const failed: M3VerifyCheckResult = {
        id,
        name,
        passed: false,
        detail: formatError(error),
      };
      checks.push(failed);
      console.error(`[FAIL] ${id}: ${failed.detail}`);
    }
  };

  try {
    const samples = discoverOfficialSamples(samplesRoot);

    await runGroup(
      'm3-u1-manifests-and-negatives',
      'M3-U1: 21/21 official manifests parsed + 4 negative classes rejected',
      () => verifyU1ManifestsAndNegatives(samples, dataDir),
    );

    await runGroup(
      'm3-u2-loopback-guard',
      'M3-U2: HTTP 401/200 + header strip + WS upgrade + Host + non-guarded reject + rotation',
      () => verifyU2LoopbackGuard(dataDir),
    );

    await runGroup(
      'm3-u3-managed-mcp-auth',
      'M3-U3: Managed MCP pool auth (self-drive-route-planner + chinese-divination) & zero leak',
      () => verifyU3ManagedMcpAuth(samples, dataDir),
    );

    await runGroup(
      'm3-core-gateway-presenter',
      'M3-Core: Gateway one-time launch redeem, Presenter signals, /__mavis 404, bridge & app-<id>',
      () => verifyCoreGatewayAndPresenter(samples, dataDir),
    );

    try {
      const matrixResult = await verifyMatrix13NonAgentSamples(
        samples,
        dataDir,
      );
      matrix13 = matrixResult.rows;
      checks.push(matrixResult.check);
      console.log(
        `[${matrixResult.check.passed ? 'PASS' : 'FAIL'}] ${matrixResult.check.id}: ${matrixResult.check.detail}`,
      );
    } catch (error) {
      const failed: M3VerifyCheckResult = {
        id: 'm3-13-samples-matrix',
        name: 'M3-13: 13 non-Agent official MiniApps cold-start, HTTP 401/200 surface & stop matrix',
        passed: false,
        detail: formatError(error),
      };
      checks.push(failed);
      console.error(`[FAIL] ${failed.id}: ${failed.detail}`);
    }

    const minimaxAfter = captureMinimaxSnapshot();
    const minimaxDiff = diffMinimaxSnapshots(minimaxBefore, minimaxAfter);
    checks.push({
      id: 'm3-isolation-minimax-dir',
      name: 'User ~/.minimax file-snapshot zero-touch invariant',
      passed: !minimaxDiff.touched && !suiteTimedOut,
      detail: minimaxDiff.touched
        ? `Detected concrete changes under ~/.minimax (topLevelEntriesChanged=${minimaxDiff.topLevelEntriesChanged}, added=${minimaxDiff.addedCount}, removed=${minimaxDiff.removedCount}, modified=${minimaxDiff.modifiedCount}, buckets=${minimaxDiff.changedBuckets.join(',') || 'none'}).`
        : `Zero file/entry changes across ~/.minimax core config/plugins/agents/v2/sessions snapshots (${minimaxAfter.files.size} tracked files, ${minimaxAfter.topLevelEntries.size} top-level entries; topLevelMtimeChanged=${minimaxDiff.topLevelMtimeChanged}).`,
      evidence: {
        trackedFilesBefore: minimaxBefore.files.size,
        trackedFilesAfter: minimaxAfter.files.size,
        topLevelEntriesBefore: minimaxBefore.topLevelEntries.size,
        topLevelEntriesAfter: minimaxAfter.topLevelEntries.size,
        topLevelEntriesChanged: minimaxDiff.topLevelEntriesChanged,
        addedCount: minimaxDiff.addedCount,
        removedCount: minimaxDiff.removedCount,
        modifiedCount: minimaxDiff.modifiedCount,
        changedBuckets: minimaxDiff.changedBuckets,
        topLevelMtimeChanged: minimaxDiff.topLevelMtimeChanged,
      },
    });
    console.log(
      `[${minimaxDiff.touched ? 'FAIL' : 'PASS'}] m3-isolation-minimax-dir: ${checks[checks.length - 1].detail}`,
    );

    const passedCount = checks.filter((c) => c.passed).length;
    const failedCount = checks.length - passedCount;

    const replacements = [
      { raw: dataDir, label: '<dataDir>' },
      { raw: samplesRoot, label: '<samplesDir>' },
      { raw: homedir(), label: '<home>' },
      { raw: process.execPath, label: '<execPath>' },
      { raw: process.cwd(), label: '<worktree>' },
    ];

    const report = sanitizeJsonValue<M3VerifyReport>(
      {
        generatedAt: new Date().toISOString(),
        nodeVersion: process.version,
        electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
        userMinimaxDirTouched: minimaxDiff.touched,
        userMinimaxTopLevelMtimeChanged: minimaxDiff.topLevelMtimeChanged,
        allPassed: failedCount === 0,
        passedCount,
        failedCount,
        checks,
        matrix13,
      },
      replacements,
    );

    if (options.jsonOut) {
      const outPath = path.resolve(options.jsonOut);
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    return report;
  } finally {
    clearTimeout(suiteTimeoutHandle);
    clearInterval(runtimeKeepalive);
    // Cleanup runs strictly AFTER writing --json-out and degrades to warning on Windows transient locks.
    if (autoTemp && !options.keepDataDir) {
      cleanupTempDataDirBestEffort(dataDir);
    }
  }
}

function parseM3VerifyArgs(argv: readonly string[]): M3VerifyOptions {
  let dataDir: string | undefined;
  let samplesDir: string | undefined;
  let jsonOut: string | undefined;
  let keepDataDir = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      dataDir = argv[++i];
    } else if (arg?.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--samples-dir') {
      samplesDir = argv[++i];
    } else if (arg?.startsWith('--samples-dir=')) {
      samplesDir = arg.slice('--samples-dir='.length);
    } else if (arg === '--json-out') {
      jsonOut = argv[++i];
    } else if (arg?.startsWith('--json-out=')) {
      jsonOut = arg.slice('--json-out='.length);
    } else if (arg === '--keep-data-dir') {
      keepDataDir = true;
    }
  }

  return {
    ...(dataDir ? { dataDir } : {}),
    ...(samplesDir ? { samplesDir } : {}),
    ...(jsonOut ? { jsonOut } : {}),
    keepDataDir,
  };
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const cliOptions = parseM3VerifyArgs(process.argv.slice(2));
  const cliKeepalive = setInterval(() => undefined, 30_000);
  let settled = false;
  const onBeforeExit = () => {
    if (!settled) {
      console.error(
        '[tiny-bunny] FATAL: M3 verification event loop drained before runM3Verify settled (preventing silent exit 0).',
      );
      process.exitCode = 1;
    }
  };
  process.on('beforeExit', onBeforeExit);

  runM3Verify(cliOptions)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.allPassed) {
        process.exitCode = 1;
      }
    })
    .catch((error) => {
      console.error('[tiny-bunny] M3 verification suite crashed:', error);
      process.exitCode = 1;
    })
    .finally(() => {
      settled = true;
      clearInterval(cliKeepalive);
      process.off('beforeExit', onBeforeExit);
    });
}
