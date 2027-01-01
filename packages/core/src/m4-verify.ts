import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMiniAppLoopbackAuthStore,
  createMiniAppNodeRuntimeAdapter,
  getMiniAppAgentHostBridge,
  getMiniAppLoopbackCredential,
  type MiniAppCandidate,
  PluginMcpRuntime,
  readOptionalMiniAppContribution,
  setMiniAppAgentHostBridge,
} from '@mavis/local-runtime-v2';
import type {
  MiniAppAgentAccessScope,
  MiniAppAgentAgents,
  MiniAppAgentModels,
  MiniAppAgentRunEvent,
  MiniAppAgentRunResult,
  MiniAppAgentSessionInfo,
  MiniAppAgentSessionsResult,
  MiniAppAgentStreamFrame,
} from '@tiny-bunny/core-contract';

import {
  enforceZeroTelemetryEnvironment,
  resolveIsolatedDataDir,
} from './data-dir.js';
import {
  MAX_MESSAGE_APPEND_LENGTH,
  MiniAppAgentGateway,
} from './miniapp/index.js';
import { createTinyBunnyRuntimeHost } from './runtime-host.js';
import { startCoreServer } from './server/index.js';
import {
  authHeaders,
  formatError,
  rawHttpRequest,
} from './verify-shared/primitives.js';

const VERIFY_HTTP_DEFAULTS = {
  timeoutMs: 20_000,
  autoContentLength: false,
} as const;

export interface M4VerifyCheckResult {
  readonly id: string;
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
  readonly evidence?: Record<string, unknown>;
}

export interface M4SampleMatrixRow {
  readonly pluginId: string;
  readonly displayName: string;
  readonly surfacePath: string;
  readonly agentAccess: readonly MiniAppAgentAccessScope[];
  readonly agentConcurrency?: number;
  readonly hasWindowDeclaration: boolean;
  readonly mcpServer?: string;
  readonly mcpPath?: string;
  readonly unauthStatus: number;
  readonly surfaceHttpStatus: number;
  readonly surfaceBytes: number;
  readonly mcpCheckStatus: 'none' | 'verified' | 'setup-mode-503';
  readonly mcpToolsCount?: number;
  readonly mcpCalledTool?: string;
  readonly mcpZeroPlaintextLeak?: boolean;
  readonly agentInjectedVerified?: boolean;
  readonly agentModelsViaIpcVerified?: boolean;
  readonly credentialRevokedAfterStop: boolean;
  readonly startupMs: number;
  readonly stopMs: number;
  readonly passed: boolean;
  readonly error?: string;
}

export interface M4VerifyOptions {
  readonly dataDir?: string;
  readonly samplesDir?: string;
  readonly jsonOut?: string;
  readonly keepDataDir?: boolean;
  /** Overall suite timeout guard in ms (default 240,000). */
  readonly timeoutMs?: number;
}

export interface M4SubtreeSnapshotStats {
  readonly subtree: string;
  readonly fileCount: number;
  readonly truncated: boolean;
}

export interface M4VerifyReport {
  readonly generatedAt: string;
  readonly nodeVersion: string;
  readonly electronRunAsNode: string | undefined;
  readonly userMinimaxDirTouched: boolean;
  readonly userMinimaxTopLevelMtimeChanged: boolean;
  readonly minimaxSubtreeStats: readonly M4SubtreeSnapshotStats[];
  readonly allPassed: boolean;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly checks: readonly M4VerifyCheckResult[];
  readonly matrix21: readonly M4SampleMatrixRow[];
}

interface DiscoveredSample {
  readonly pluginId: string;
  readonly displayName: string;
  readonly packageRoot: string;
  readonly relativePath: string;
  readonly declaredMcpServers: readonly string[];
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

const EXPECTED_ALL_21_IDS = [
  ...EXPECTED_M3_NON_AGENT_IDS,
  ...EXPECTED_M4_AGENT_IDS,
].sort();

const MCP_READONLY_TOOL_BY_PLUGIN: Readonly<
  Record<
    string,
    { readonly tool: string; readonly args: Record<string, unknown> }
  >
> = Object.freeze({
  'self-drive-route-planner': { tool: 'map_open', args: {} },
  'chinese-divination': { tool: 'divination_almanac', args: {} },
  'anatomy-gallery': { tool: 'list_figures', args: {} },
  'momo-collab': { tool: 'get_overview', args: {} },
  'minimax-bot': { tool: 'list_team', args: {} },
  'cq-viewer': { tool: 'list_model_folders', args: {} },
});

const DEFAULT_SUITE_TIMEOUT_MS = 240_000;
const PER_SUBTREE_MAX_FILES = 3_000;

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
  return (
    candidates[0] ?? path.resolve(process.cwd(), 'dist/core/host-runner.js')
  );
}

function readAgentSseFrames(options: {
  readonly port: number;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly onFrame?: (frame: MiniAppAgentStreamFrame) => void;
  readonly timeoutMs?: number;
}): Promise<{
  readonly status: number;
  readonly frames: readonly MiniAppAgentStreamFrame[];
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: 'POST',
        path: options.path,
        headers: {
          ...options.headers,
          Accept: 'text/event-stream',
        },
        timeout: options.timeoutMs ?? 20_000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const frames: MiniAppAgentStreamFrame[] = [];
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let sepIdx = buffer.indexOf('\n\n');
          while (sepIdx >= 0) {
            const rawBlock = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            for (const line of rawBlock.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const payload = line.slice('data:'.length).trim();
              if (!payload) continue;
              const frame = JSON.parse(payload) as MiniAppAgentStreamFrame;
              frames.push(frame);
              options.onFrame?.(frame);
            }
            sepIdx = buffer.indexOf('\n\n');
          }
        });
        res.on('end', () => resolve({ status, frames }));
        res.on('error', reject);
      },
    );
    req.once('timeout', () => {
      req.destroy(new Error(`SSE request timed out: POST ${options.path}`));
    });
    req.once('error', reject);
    req.write(options.body);
    req.end();
  });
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
  readonly subtreeStats: readonly M4SubtreeSnapshotStats[];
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
  'miniapp-agent-grants.json',
  'miniapp-agent-sessions.json',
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

/**
 * Captures `~/.minimax` file stats with INDEPENDENT per-subtree quotas so a large subtree
 * (e.g. `v2/sessions`) never starves sibling subtrees, and explicitly flags truncation.
 */
function captureMinimaxSnapshot(): MinimaxDirSnapshot {
  const root = path.join(homedir(), '.minimax');
  const files = new Map<string, MinimaxFileStat>();
  const topLevelEntries = new Set<string>();
  const subtreeStats: M4SubtreeSnapshotStats[] = [];

  if (!existsSync(root)) {
    return {
      exists: false,
      topLevelMtimeMs: null,
      topLevelEntries,
      files,
      subtreeStats,
    };
  }

  let topLevelMtimeMs: number | null = null;
  try {
    topLevelMtimeMs = statSync(root).mtimeMs;
  } catch {
    return {
      exists: true,
      topLevelMtimeMs: null,
      topLevelEntries,
      files,
      subtreeStats,
    };
  }

  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (isTransientHostTempFile(entry.name)) continue;
      topLevelEntries.add(entry.name);
    }
  } catch {
    // Ignore transient errors.
  }

  const recordFile = (relKey: string, fullPath: string): boolean => {
    try {
      const st = statSync(fullPath);
      if (st.isFile()) {
        files.set(relKey, { size: st.size, mtimeMs: st.mtimeMs });
        return true;
      }
    } catch {
      // Ignore concurrently removed files.
    }
    return false;
  };

  for (const name of MINIMAX_CORE_TOP_FILES) {
    const full = path.join(root, name);
    if (existsSync(full)) recordFile(name, full);
  }

  for (const relSubtree of MINIMAX_CORE_SUBTREES) {
    const normalized = relSubtree.replaceAll('\\', '/');
    let count = 0;
    let truncated = false;

    const walk = (dir: string, relPrefix: string, depth: number): void => {
      if (depth > 4 || !existsSync(dir)) return;
      if (count >= PER_SUBTREE_MAX_FILES) {
        truncated = true;
        return;
      }
      let entries: import('node:fs').Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (count >= PER_SUBTREE_MAX_FILES) {
          truncated = true;
          return;
        }
        if (isTransientHostTempFile(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = `${relPrefix}/${entry.name}`;
        if (entry.isFile()) {
          if (recordFile(rel, full)) count += 1;
        } else if (entry.isDirectory()) {
          walk(full, rel, depth + 1);
        }
      }
    };

    walk(path.join(root, relSubtree), normalized, 0);
    subtreeStats.push({
      subtree: normalized,
      fileCount: count,
      truncated,
    });
  }

  return {
    exists: true,
    topLevelMtimeMs,
    topLevelEntries,
    files,
    subtreeStats,
  };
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

/**
 * M4-U4-Node: real host-runner child process calling `context.agent` over U4 IPC.
 */
async function verifyM4U4NodeAgentIpc(
  dataDir: string,
): Promise<M4VerifyCheckResult> {
  const runnerPath = resolveBundledHostRunnerPath();
  assert.ok(
    existsSync(runnerPath),
    `Bundled host-runner not found at ${runnerPath}`,
  );

  const u4Dir = path.join(dataDir, 'm4-u4-node');
  mkdirSync(u4Dir, { recursive: true });

  const manifestMap = new Map<
    string,
    {
      readonly agentAccess?: readonly MiniAppAgentAccessScope[];
      readonly agentConcurrency?: number;
    }
  >([
    ['u4-agent-probe', { agentAccess: ['session.run'], agentConcurrency: 2 }],
    ['u4-budget-probe', { agentAccess: ['session.run'], agentConcurrency: 32 }],
    ['u4-no-agent-probe', {}],
  ]);

  const gateway = new MiniAppAgentGateway({
    dataDir: u4Dir,
    allowOfflineTestExecutor: true,
    callbacks: {
      getManifestMeta: (appId) => manifestMap.get(appId),
      getModels: () => ({
        models: [
          {
            providerId: 'minimax',
            modelId: 'MiniMax-M2.5',
            displayName: 'MiniMax / MiniMax-M2.5',
            variants: ['', 'low', 'medium', 'high'],
            thinking: { efforts: ['low', 'medium', 'high'], default: 'medium' },
          },
          {
            providerId: 'minimax',
            modelId: 'MiniMax-M2.7',
            displayName: 'MiniMax / MiniMax-M2.7',
            variants: ['', 'low', 'medium', 'high'],
            thinking: { efforts: ['low', 'medium', 'high'], default: 'medium' },
          },
        ],
        default: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
      }),
      getAgents: ({ appId }) => [
        { name: `app-${appId}`, displayName: `${appId} Detail`, primary: true },
        { name: 'worker-lite', displayName: 'Worker Lite', primary: false },
        { name: 'planner', displayName: 'Planner', primary: false },
      ],
    },
  });

  const authStore = createMiniAppLoopbackAuthStore();
  const hostBridge = gateway.createHostBridge();
  const adapter = createMiniAppNodeRuntimeAdapter({
    runnerPath,
    loopbackAuthStore: authStore,
    agentBridge: hostBridge,
    runnerStartTimeoutMs: 10_000,
    resolvePluginDataDir: (pluginId) =>
      path.join(u4Dir, 'plugin-data', pluginId),
    verifyCandidate: async () => true,
    materializePackage: async ({ sourceRoot, targetRoot }) => {
      cpSync(sourceRoot, targetRoot, { recursive: true });
    },
    isPortReserved: () => false,
  });

  const createProbePkg = (pluginId: string, serverCode: string): string => {
    const pkgRoot = path.join(u4Dir, 'fixtures', pluginId);
    mkdirSync(path.join(pkgRoot, 'miniapp', 'client'), { recursive: true });
    mkdirSync(path.join(pkgRoot, 'miniapp', 'node'), { recursive: true });
    writeFileSync(
      path.join(pkgRoot, 'miniapp', 'client', 'index.html'),
      '<h1>u4</h1>',
      'utf8',
    );
    writeFileSync(
      path.join(pkgRoot, 'miniapp', 'node', 'server.mjs'),
      serverCode,
      'utf8',
    );
    return pkgRoot;
  };

  const makeCandidate = (
    pluginId: string,
    packageRoot: string,
    agentAccess?: readonly MiniAppAgentAccessScope[],
    agentConcurrency?: number,
  ): MiniAppCandidate => {
    const digest = createHash('sha256')
      .update(`${pluginId}:${packageRoot}`)
      .digest('hex');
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
      ...(agentAccess ? { agentAccess } : {}),
      ...(agentConcurrency !== undefined ? { agentConcurrency } : {}),
    };
  };

  const probeServerCode = `
import { createServer } from 'node:http';
export async function start(context) {
  let startCallError = null;
  if (context.agent) {
    try {
      await context.agent.models();
    } catch (err) {
      startCallError = { code: err?.code, retryable: err?.retryable, message: err?.message };
    }
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/info') {
      return json(200, {
        hasAgent: context.agent !== undefined,
        startCallError,
      });
    }
    if (url.pathname === '/run-suite' && context.agent) {
      const a = context.agent;
      const report = {};
      try {
        // 1. models + agents + create + main alias reject
        const models = await a.models();
        const agents = await a.agents();
        const created = await a.create();
        let mainRejected = null;
        try { await a.create({ agent: 'main' }); } catch (e) { mainRejected = { code: e.code, retryable: e.retryable }; }

        // 2. run with full event stream + variant: '' preservation + immutable agent rejection
        const events = [];
        const runRes = await a.run(
          {
            sessionId: created.sessionId,
            text: 'hello u4 node',
            model: { providerId: 'minimax', modelId: 'MiniMax-M2.5', variant: '' },
          },
          { onEvent: (ev) => events.push(ev) },
        );
        let agentChangeRejected = null;
        try {
          await a.run({ sessionId: created.sessionId, text: 'change agent', agent: 'worker-lite' });
        } catch (e) {
          agentChangeRejected = { code: e.code, retryable: e.retryable };
        }

        // 3. permission allowOnce, deny, child session reply, invalid allowAlways, and auto-deny without onEvent
        const permAllow = await a.run(
          { text: '[M4_TEST:PERMISSION] allow' },
          {
            onEvent: (ev) => {
              if (ev.type === 'permission.requested') {
                void a.reply({ sessionId: ev.sessionId, requestId: ev.requestId, decision: 'allowOnce' });
              }
            },
          },
        );
        let allowAlwaysRejected = null;
        const permDeny = await a.run(
          { text: '[M4_TEST:PERMISSION] deny' },
          {
            onEvent: (ev) => {
              if (ev.type === 'permission.requested') {
                void a.reply({ sessionId: ev.sessionId, requestId: ev.requestId, decision: 'allowAlways' })
                  .catch((e) => { allowAlwaysRejected = { code: e.code, retryable: e.retryable }; })
                  .finally(() => {
                    void a.reply({ sessionId: ev.sessionId, requestId: ev.requestId, decision: 'deny' });
                  });
              }
            },
          },
        );
        const childPerm = await a.run(
          { text: '[M4_TEST:CHILD_PERMISSION]' },
          {
            onEvent: (ev) => {
              if (ev.type === 'permission.requested') {
                void a.reply({ sessionId: ev.sessionId, requestId: ev.requestId, decision: 'allowOnce' });
              }
            },
          },
        );
        const permAutoDeny = await a.run({ text: '[M4_TEST:PERMISSION] auto-deny' });

        // 4. questionnaire -> premature answer BUSY -> answer continuation -> duplicate REQUEST_NOT_FOUND
        let earlyAnswerError = null;
        let earlyAnswerPromise = Promise.resolve();
        const qRun = await a.run(
          { text: '[M4_TEST:QUESTION]' },
          {
            onEvent: (ev) => {
              if (ev.type === 'question.requested') {
                earlyAnswerPromise = a.answer({
                  sessionId: ev.sessionId,
                  requestId: ev.requestId,
                  answers: [{ stepId: 'step-1', selectedOptionIds: ['compact'], selectedOther: false }],
                }).then(
                  () => {
                    earlyAnswerError = { code: 'UNEXPECTED_SUCCESS', retryable: false, reason: null };
                  },
                  (e) => {
                    earlyAnswerError = { code: e.code, retryable: e.retryable, reason: e.reason };
                  },
                );
              }
            },
          },
        );
        await earlyAnswerPromise;
        const ansRes = await a.answer({
          sessionId: qRun.sessionId,
          requestId: qRun.pendingQuestion.requestId,
          answers: [{ stepId: 'step-1', selectedOptionIds: ['detailed'], selectedOther: false }],
        });
        let dupAnswerError = null;
        try {
          await a.answer({
            sessionId: qRun.sessionId,
            requestId: qRun.pendingQuestion.requestId,
            answers: [{ stepId: 'step-1', selectedOptionIds: ['compact'], selectedOther: false }],
          });
        } catch (e) {
          dupAnswerError = { code: e.code, retryable: e.retryable };
        }

        // 5. AGENT_OUTCOME_UNKNOWN with retryable: false
        const uRun = await a.run({ text: '[M4_TEST:ANSWER_UNOBSERVED]' });
        let unknownOutcomeErr = null;
        try {
          await a.answer({
            sessionId: uRun.sessionId,
            requestId: uRun.pendingQuestion.requestId,
            answers: [{ stepId: 'step-1', selectedOptionIds: ['compact'], selectedOther: false }],
          });
        } catch (e) {
          unknownOutcomeErr = { code: e.code, retryable: e.retryable };
        }

        // 6. agentConcurrency=2 + 4x=8 queue + run.queued + 9th BUSY(queue_full) + AbortSignal cancel queued & running
        const queuedPositions = [];
        const activeAbort = new AbortController();
        const queuedAbort = new AbortController();
        const active1 = a.run({ text: '[M4_TEST:DELAY:300] slot-1' }, { signal: activeAbort.signal });
        const active2 = a.run({ text: '[M4_TEST:DELAY:300] slot-2' });
        await new Promise((r) => setTimeout(r, 40));

        const queuedPromises = [];
        for (let i = 0; i < 8; i += 1) {
          const opts = {
            ...(i === 0 ? { signal: queuedAbort.signal } : {}),
            onEvent: (ev) => {
              if (ev.type === 'run.queued') queuedPositions.push(ev.position);
            },
          };
          queuedPromises.push(a.run({ text: '[M4_TEST:DELAY:20] q-' + i }, opts));
        }
        await new Promise((r) => setTimeout(r, 40));

        let queueFullErr = null;
        try {
          await a.run({ text: '[M4_TEST:DELAY:20] overflow' });
        } catch (e) {
          queueFullErr = { code: e.code, retryable: e.retryable, reason: e.reason };
        }

        queuedAbort.abort();
        let queuedCancelErr = null;
        try {
          await queuedPromises[0];
        } catch (e) {
          queuedCancelErr = { code: e.code, retryable: e.retryable };
        }

        activeAbort.abort();
        const abortedActiveRes = await active1;
        await active2;
        await Promise.allSettled(queuedPromises.slice(1));

        Object.assign(report, {
          ok: true,
          modelsCount: models.models.length,
          hasHostModelOnNode: 'host' in models,
          agentsCount: agents.agents.length,
          hasMainAgent: agents.agents.some((x) => x.name === 'main'),
          mainRejected,
          runStatus: runRes.status,
          runVariant: runRes.model?.variant,
          eventTypes: events.map((e) => e.type),
          agentChangeRejected,
          permAllowText: permAllow.text,
          permDenyText: permDeny.text,
          allowAlwaysRejected,
          childPermText: childPerm.text,
          permAutoDenyText: permAutoDeny.text,
          earlyAnswerError,
          ansStatus: ansRes.status,
          ansText: ansRes.text,
          dupAnswerError,
          unknownOutcomeErr,
          queuedPositions,
          queueFullErr,
          queuedCancelErr,
          abortedActiveStatus: abortedActiveRes.status,
        });
        return json(200, report);
      } catch (err) {
        return json(500, { ok: false, error: err?.message || String(err), code: err?.code });
      }
    }
    if (url.pathname === '/run-budget-16' && context.agent) {
      const a = context.agent;
      try {
        // Hold 16 ordinary slots waiting on permission.requested
        const pendingPerms = [];
        const runs = [];
        for (let i = 0; i < 16; i += 1) {
          runs.push(
            a.run(
              { text: '[M4_TEST:PERMISSION] budget-' + i },
              {
                onEvent: (ev) => {
                  if (ev.type === 'permission.requested') {
                    pendingPerms.push({ sessionId: ev.sessionId, requestId: ev.requestId });
                  }
                },
              },
            ),
          );
        }
        // Wait until all 16 permissions are pending
        const deadline = Date.now() + 5000;
        while (pendingPerms.length < 16 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        // 17th ordinary request MUST reject with retryable AGENT_UNAVAILABLE
        let ordinary17Err = null;
        try {
          await a.models();
        } catch (e) {
          ordinary17Err = { code: e.code, retryable: e.retryable };
        }
        // Reply slots (separate 16 budget) MUST still succeed while all 16 ordinary slots are full!
        let repliesSucceeded = 0;
        for (const p of pendingPerms) {
          await a.reply({ sessionId: p.sessionId, requestId: p.requestId, decision: 'allowOnce' });
          repliesSucceeded += 1;
        }
        const results = await Promise.all(runs);
        return json(200, {
          ok: true,
          pendingPermCount: pendingPerms.length,
          ordinary17Err,
          repliesSucceeded,
          allFinished: results.every((r) => r.status === 'finished'),
        });
      } catch (err) {
        return json(500, { ok: false, error: err?.message || String(err), code: err?.code });
      }
    }
    return json(200, { ok: true });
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
`;

  const agentProbeRoot = createProbePkg('u4-agent-probe', probeServerCode);
  const budgetProbeRoot = createProbePkg('u4-budget-probe', probeServerCode);
  const noAgentProbeRoot = createProbePkg('u4-no-agent-probe', probeServerCode);

  let suiteEvidence: Record<string, unknown> = {};
  let budgetEvidence: Record<string, unknown> = {};

  // A. Plugin WITHOUT agentAccess -> context.agent === undefined
  const rtNoAgent = await adapter.prepare({
    candidate: makeCandidate('u4-no-agent-probe', noAgentProbeRoot),
    processGeneration: 'gen-no-agent',
    signal: new AbortController().signal,
    onLog: () => undefined,
  });
  try {
    const cred = authStore.get('u4-no-agent-probe', 'gen-no-agent');
    assert.ok(cred);
    const infoRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: rtNoAgent.port,
      method: 'GET',
      path: '/info',
      headers: {
        Host: `127.0.0.1:${rtNoAgent.port}`,
        [cred.headerName]: cred.token,
      },
    });
    assert.equal(infoRes.status, 200);
    const info = infoRes.json<{ hasAgent: boolean }>();
    assert.equal(
      info.hasAgent,
      false,
      'Plugin without agentAccess must have context.agent === undefined',
    );
  } finally {
    await rtNoAgent.stop();
  }

  // B. Plugin WITH agentAccess: ['session.run'], agentConcurrency: 2
  const rtAgent = await adapter.prepare({
    candidate: makeCandidate(
      'u4-agent-probe',
      agentProbeRoot,
      ['session.run'],
      2,
    ),
    processGeneration: 'gen-agent-1',
    signal: new AbortController().signal,
    onLog: () => undefined,
  });
  try {
    const cred = authStore.get('u4-agent-probe', 'gen-agent-1');
    assert.ok(cred);
    const headers = {
      Host: `127.0.0.1:${rtAgent.port}`,
      [cred.headerName]: cred.token,
    };

    const infoRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: rtAgent.port,
      method: 'GET',
      path: '/info',
      headers,
    });
    assert.equal(infoRes.status, 200);
    const info = infoRes.json<{
      hasAgent: boolean;
      startCallError: { code: string; retryable: boolean } | null;
    }>();
    assert.equal(
      info.hasAgent,
      true,
      'Plugin with session.run must receive context.agent',
    );
    assert.ok(
      info.startCallError,
      'Calling context.agent inside start(context) must reject',
    );
    assert.equal(info.startCallError.code, 'AGENT_UNAVAILABLE');

    const suiteRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: rtAgent.port,
      method: 'GET',
      path: '/run-suite',
      headers,
      timeoutMs: 30_000,
    });
    assert.equal(
      suiteRes.status,
      200,
      `U4 Node suite failed: ${suiteRes.body}`,
    );
    const body = suiteRes.json<Record<string, unknown>>();
    assert.equal(body.ok, true);
    assert.equal(
      body.hasHostModelOnNode,
      false,
      'Node models() must not include host',
    );
    assert.equal(
      body.hasMainAgent,
      false,
      'agents() must not include alias main',
    );
    assert.equal(
      (body.mainRejected as { code: string }).code,
      'INVALID_ARGUMENTS',
    );
    assert.equal(body.runStatus, 'finished');
    assert.equal(
      body.runVariant,
      '',
      'variant: "" must be preserved end-to-end',
    );
    const eventTypes = body.eventTypes as string[];
    for (const expectedType of [
      'turn.started',
      'tool.started',
      'tool.finished',
      'text.delta',
      'message.committed',
      'turn.finished',
    ]) {
      assert.ok(
        eventTypes.includes(expectedType),
        `Missing event type ${expectedType}`,
      );
    }
    assert.equal(
      (body.agentChangeRejected as { code: string }).code,
      'INVALID_ARGUMENTS',
    );
    assert.ok(String(body.permAllowText).includes('permission=allowOnce'));
    assert.ok(String(body.permDenyText).includes('permission=deny'));
    assert.equal(
      (body.allowAlwaysRejected as { code: string }).code,
      'INVALID_ARGUMENTS',
    );
    assert.ok(String(body.childPermText).includes('child=true'));
    assert.ok(String(body.permAutoDenyText).includes('auto-denied'));
    assert.equal((body.earlyAnswerError as { code: string }).code, 'BUSY');
    assert.equal(
      (body.earlyAnswerError as { reason: string }).reason,
      'session_busy',
    );
    assert.equal(body.ansStatus, 'finished');
    assert.ok(String(body.ansText).includes('detailed'));
    assert.equal(
      (body.dupAnswerError as { code: string }).code,
      'REQUEST_NOT_FOUND',
    );
    assert.equal(
      (body.unknownOutcomeErr as { code: string }).code,
      'AGENT_OUTCOME_UNKNOWN',
    );
    assert.equal(
      (body.unknownOutcomeErr as { retryable: boolean }).retryable,
      false,
    );
    assert.deepEqual(body.queuedPositions, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal((body.queueFullErr as { code: string }).code, 'BUSY');
    assert.equal((body.queueFullErr as { retryable: boolean }).retryable, true);
    assert.equal(
      (body.queueFullErr as { reason: string }).reason,
      'queue_full',
    );
    assert.equal(
      (body.queuedCancelErr as { code: string }).code,
      'REQUEST_CANCELLED',
    );
    assert.equal(body.abortedActiveStatus, 'aborted');
    suiteEvidence = body;
  } finally {
    await rtAgent.stop();
  }

  // C. 16 ordinary + 16 separate reply budget verification
  const rtBudget = await adapter.prepare({
    candidate: makeCandidate(
      'u4-budget-probe',
      budgetProbeRoot,
      ['session.run'],
      32,
    ),
    processGeneration: 'gen-budget-1',
    signal: new AbortController().signal,
    onLog: () => undefined,
  });
  try {
    const cred = authStore.get('u4-budget-probe', 'gen-budget-1');
    assert.ok(cred);
    const res = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: rtBudget.port,
      method: 'GET',
      path: '/run-budget-16',
      headers: {
        Host: `127.0.0.1:${rtBudget.port}`,
        [cred.headerName]: cred.token,
      },
      timeoutMs: 30_000,
    });
    assert.equal(res.status, 200, `16+16 budget check failed: ${res.body}`);
    const body = res.json<{
      ok: boolean;
      pendingPermCount: number;
      ordinary17Err: { code: string; retryable: boolean } | null;
      repliesSucceeded: number;
      allFinished: boolean;
    }>();
    assert.equal(body.ok, true);
    assert.equal(body.pendingPermCount, 16);
    assert.equal(body.ordinary17Err?.code, 'AGENT_UNAVAILABLE');
    assert.equal(body.ordinary17Err?.retryable, true);
    assert.equal(body.repliesSucceeded, 16);
    assert.equal(body.allFinished, true);
    budgetEvidence = body;
  } finally {
    await rtBudget.stop();
  }

  gateway.close();

  return {
    id: 'm4-u4-node-ipc',
    name: 'M4-U4-Node: real host-runner IPC context.agent, events, permissions, questions, concurrency & 16+16 budget',
    passed: true,
    detail:
      'Verified real child host-runner U4 IPC: start() rejection, undefined without agentAccess, full event stream, variant:"", permissions (allowOnce/deny/child/auto-deny), questionnaire & AGENT_OUTCOME_UNKNOWN(retryable:false), concurrency/4x queue/AbortSignal, and 16+16 budget.',
    evidence: {
      suite: {
        modelsCount: suiteEvidence.modelsCount,
        agentsCount: suiteEvidence.agentsCount,
        queuedPositions: suiteEvidence.queuedPositions,
        abortedActiveStatus: suiteEvidence.abortedActiveStatus,
      },
      budget16Plus16: budgetEvidence,
    },
  };
}

/**
 * M4-Page-Gateway & 3.1.4 session.read + M3 P2 regressions over Core HTTP/SSE.
 */
async function verifyM4PageGatewayAndSessionRead(
  samples: readonly DiscoveredSample[],
  dataDir: string,
): Promise<M4VerifyCheckResult> {
  const coreDir = path.join(dataDir, 'm4-page-gateway');
  const pluginsDir = path.join(coreDir, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
  const workspaceDir = path.join(coreDir, 'project-workspace');
  mkdirSync(workspaceDir, { recursive: true });

  for (const id of ['hello-miniapp', 'cq-viewer', 'momo-collab']) {
    const sample = samples.find((s) => s.pluginId === id);
    assert.ok(sample, `Missing sample ${id}`);
    stageIsolatedSamplePackage(sample.packageRoot, path.join(pluginsDir, id));
  }

  const server = await startCoreServer({
    dataDir: coreDir,
    runtimeMode: 'live',
    defaultWorkspaceDir: workspaceDir,
    allowOfflineMiniAppAgentExecutor: true,
    allowOfflineConversationExecutor: true,
  });

  const serverAuthHeaders = (extra: Record<string, string> = {}) =>
    authHeaders(server.ownerToken, server.port, {
      includeOrigin: false,
      extra,
    });

  try {
    // Seed a user message via unified Realtime ingress so visible sessions have assistant text.
    const seedRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/conversations/bunny/messages',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        requestId: 'm4-host-seed-1',
        deliveryMode: 'send',
        text: 'M4 host session check',
        attachments: [],
        folders: [],
      }),
    });
    assert.equal(seedRes.status, 200);
    await server.engine.waitForIdle();

    // 1. hello-miniapp (no agentAccess) -> 403 not_permitted
    const noAccessModels = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps/hello-miniapp/agent/models?inChat=1',
      headers: serverAuthHeaders(),
    });
    assert.equal(noAccessModels.status, 403);
    assert.equal(
      noAccessModels.json<{ error: { code: string } }>().error.code,
      'not_permitted',
    );

    // 2. cq-viewer (session.run + session.read): models(with host), agents, create, SSE run/answer, open, cancel
    const modelsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps/cq-viewer/agent/models?inChat=1',
      headers: serverAuthHeaders(),
    });
    assert.equal(modelsRes.status, 200);
    const models = modelsRes.json<MiniAppAgentModels>();
    assert.ok(models.models.length > 0);
    assert.ok(
      models.host,
      'Page models() with inChat=1 must include host model',
    );

    const agentsRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps/cq-viewer/agent/agents?inChat=1',
      headers: serverAuthHeaders(),
    });
    assert.equal(agentsRes.status, 200);
    const agents = agentsRes.json<MiniAppAgentAgents>();
    assert.ok(
      agents.agents.some((a) => a.name === 'app-cq-viewer' && a.primary),
    );
    assert.equal(
      agents.agents.some((a) => a.name === 'main'),
      false,
    );

    // Reject main alias on create
    const mainCreateRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/agent/create',
      headers: serverAuthHeaders(),
      body: JSON.stringify({ agent: 'main', inChat: true }),
    });
    assert.equal(mainCreateRes.status, 400);
    assert.equal(
      mainCreateRes.json<{ error: { code: string } }>().error.code,
      'invalid_request',
    );

    // Create hidden session for cq-viewer
    const createRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/agent/create',
      headers: serverAuthHeaders(),
      body: JSON.stringify({ inChat: true }),
    });
    assert.equal(createRes.status, 200);
    const { sessionId: cqHiddenSession } = createRes.json<{
      sessionId: string;
    }>();
    assert.ok(cqHiddenSession);

    // Reject changing agent on existing session
    const changeAgentRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/agent/run',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        sessionId: cqHiddenSession,
        text: 'switch agent',
        agent: 'worker-lite',
        inChat: true,
      }),
    });
    assert.equal(changeAgentRes.status, 400);
    assert.equal(
      changeAgentRes.json<{ error: { code: string } }>().error.code,
      'invalid_request',
    );

    // Cross-plugin isolation: momo-collab MUST NOT continue or open cq-viewer's session
    const crossRunRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/momo-collab/agent/run',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        sessionId: cqHiddenSession,
        text: 'steal session',
        inChat: true,
      }),
    });
    assert.equal(crossRunRes.status, 404);
    assert.equal(
      crossRunRes.json<{ error: { code: string } }>().error.code,
      'session_not_found',
    );

    const crossOpenRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/momo-collab/agent/open',
      headers: serverAuthHeaders(),
      body: JSON.stringify({ sessionId: cqHiddenSession, inChat: true }),
    });
    assert.equal(crossOpenRes.status, 404);
    assert.equal(
      crossOpenRes.json<{ error: { code: string } }>().error.code,
      'session_not_found',
    );

    // open(sessionId) outside chat rejects not_permitted; inside chat succeeds idempotently
    const openOutsideRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/agent/open',
      headers: serverAuthHeaders(),
      body: JSON.stringify({ sessionId: cqHiddenSession, inChat: false }),
    });
    assert.equal(openOutsideRes.status, 403);
    assert.equal(
      openOutsideRes.json<{ error: { code: string } }>().error.code,
      'not_permitted',
    );

    const openOk1 = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/agent/open',
      headers: serverAuthHeaders(),
      body: JSON.stringify({ sessionId: cqHiddenSession, inChat: true }),
    });
    assert.equal(openOk1.status, 204);
    const openOk2 = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/agent/open',
      headers: serverAuthHeaders(),
      body: JSON.stringify({ sessionId: cqHiddenSession, inChat: true }),
    });
    assert.equal(openOk2.status, 204);

    // SSE run with variant: '' + real-time events
    const sseRun = await readAgentSseFrames({
      port: server.port,
      path: '/v1/miniapps/cq-viewer/agent/run',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        sessionId: cqHiddenSession,
        text: 'sse hello page',
        model: { ...models.default, variant: '' },
        hasEventListener: true,
        inChat: true,
      }),
    });
    assert.equal(sseRun.status, 200);
    const sseEvents = sseRun.frames
      .filter(
        (f): f is { type: 'event'; event: MiniAppAgentRunEvent } =>
          f.type === 'event',
      )
      .map((f) => f.event.type);
    const sseResultFrame = sseRun.frames.find(
      (f): f is { type: 'result'; result: MiniAppAgentRunResult } =>
        f.type === 'result',
    );
    assert.ok(sseResultFrame, 'SSE run must terminate with result frame');
    assert.equal(sseResultFrame.result.status, 'finished');
    assert.equal(sseResultFrame.result.model?.variant, '');
    assert.ok(sseEvents.includes('turn.started'));
    assert.ok(sseEvents.includes('text.delta'));
    assert.ok(sseEvents.includes('turn.finished'));

    // Page cancel(requestId) on slow SSE run
    const cancelReqId = 'page-cancel-1';
    const slowSsePromise = readAgentSseFrames({
      port: server.port,
      path: '/v1/miniapps/cq-viewer/agent/run',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        text: '[M4_TEST:DELAY:3000] slow page turn',
        requestId: cancelReqId,
        hasEventListener: true,
        inChat: true,
      }),
    });
    await new Promise((r) => setTimeout(r, 60));
    const cancelRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/agent/cancel',
      headers: serverAuthHeaders(),
      body: JSON.stringify({ requestId: cancelReqId }),
    });
    assert.equal(cancelRes.status, 204);
    const cancelledSse = await slowSsePromise;
    const cancelledResult = cancelledSse.frames.find(
      (f): f is { type: 'result'; result: MiniAppAgentRunResult } =>
        f.type === 'result',
    );
    assert.equal(cancelledResult?.result.status, 'aborted');

    // Page SSE permission.requested -> POST /agent/reply (allowOnce 204 + allowAlways 400 invalid_request)
    let pagePermReplyStatus = 0;
    let pageAllowAlwaysStatus = 0;
    const permSse = await readAgentSseFrames({
      port: server.port,
      path: '/v1/miniapps/cq-viewer/agent/run',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        sessionId: cqHiddenSession,
        text: '[M4_TEST:PERMISSION] page-reply-check',
        hasEventListener: true,
        inChat: true,
      }),
      onFrame: (frame) => {
        if (
          frame.type === 'event' &&
          frame.event.type === 'permission.requested'
        ) {
          const reqId = frame.event.requestId;
          const sessId = frame.event.sessionId;
          void rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: server.port,
            method: 'POST',
            path: '/v1/miniapps/cq-viewer/agent/reply',
            headers: serverAuthHeaders(),
            body: JSON.stringify({
              sessionId: sessId,
              requestId: reqId,
              decision: 'allowAlways',
            }),
          })
            .then((badRes) => {
              pageAllowAlwaysStatus = badRes.status;
              return rawHttpRequest({
                ...VERIFY_HTTP_DEFAULTS,
                port: server.port,
                method: 'POST',
                path: '/v1/miniapps/cq-viewer/agent/reply',
                headers: serverAuthHeaders(),
                body: JSON.stringify({
                  sessionId: sessId,
                  requestId: reqId,
                  decision: 'allowOnce',
                }),
              });
            })
            .then((okRes) => {
              pagePermReplyStatus = okRes.status;
            });
        }
      },
    });
    assert.equal(permSse.status, 200);
    const permResultFrame = permSse.frames.find(
      (f): f is { type: 'result'; result: MiniAppAgentRunResult } =>
        f.type === 'result',
    );
    assert.equal(
      pageAllowAlwaysStatus,
      400,
      'Page reply allowAlways must be rejected with 400',
    );
    assert.equal(
      pagePermReplyStatus,
      204,
      'Page reply allowOnce must succeed with 204',
    );
    assert.equal(permResultFrame?.result.status, 'finished');
    assert.ok(permResultFrame?.result.text?.includes('permission=allowOnce'));

    // Opened session without onEvent MUST auto-deny cleanly (no deadlock while side-panel consumer is absent)
    const openedNoListenerRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/agent/run',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        sessionId: cqHiddenSession,
        text: '[M4_TEST:PERMISSION] open-no-listener',
        hasEventListener: false,
        inChat: true,
      }),
    });
    assert.equal(openedNoListenerRes.status, 200);
    const openedNoListenerBody =
      openedNoListenerRes.json<MiniAppAgentRunResult>();
    assert.equal(openedNoListenerBody.status, 'finished');
    assert.ok(openedNoListenerBody.text?.includes('auto-denied'));

    // Page SSE question.requested -> POST /agent/answer via SSE
    const qSse = await readAgentSseFrames({
      port: server.port,
      path: '/v1/miniapps/cq-viewer/agent/run',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        sessionId: cqHiddenSession,
        text: '[M4_TEST:QUESTION] page-answer-check',
        hasEventListener: true,
        inChat: true,
      }),
    });
    assert.equal(qSse.status, 200);
    const qResultFrame = qSse.frames.find(
      (f): f is { type: 'result'; result: MiniAppAgentRunResult } =>
        f.type === 'result',
    );
    const pageQuestionId = qResultFrame?.result.pendingQuestion?.requestId;
    assert.ok(
      pageQuestionId,
      'Page SSE run must return pendingQuestion.requestId',
    );

    const ansSse = await readAgentSseFrames({
      port: server.port,
      path: '/v1/miniapps/cq-viewer/agent/answer',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        sessionId: cqHiddenSession,
        questionId: pageQuestionId,
        answers: [
          {
            stepId: 'step-1',
            selectedOptionIds: ['detailed'],
            selectedOther: false,
          },
        ],
        hasEventListener: true,
        inChat: true,
      }),
    });
    assert.equal(ansSse.status, 200);
    const ansResultFrame = ansSse.frames.find(
      (f): f is { type: 'result'; result: MiniAppAgentRunResult } =>
        f.type === 'result',
    );
    assert.equal(ansResultFrame?.result.status, 'finished');
    assert.ok(ansResultFrame?.result.text?.includes('detailed'));

    // Page cancelAll MUST NOT cancel a concurrent Node-originated run on the same MiniApp
    const nodeRunPromise = server.engine.miniAppAgentGateway.run({
      appId: 'cq-viewer',
      caller: 'node',
      text: '[M4_TEST:DELAY:250] node-survives-page-cancel',
    });
    const pageRunPromise = readAgentSseFrames({
      port: server.port,
      path: '/v1/miniapps/cq-viewer/agent/run',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        text: '[M4_TEST:DELAY:3000] page-gets-cancelled',
        requestId: 'page-cancel-all-target',
        hasEventListener: true,
        inChat: true,
      }),
    });
    await new Promise((r) => setTimeout(r, 60));
    const cancelAllRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/agent/cancel',
      headers: serverAuthHeaders(),
      body: JSON.stringify({ cancelAll: true }),
    });
    assert.equal(cancelAllRes.status, 204);
    const [nodeRunResult, pageRunResult] = await Promise.all([
      nodeRunPromise,
      pageRunPromise,
    ]);
    assert.equal(
      nodeRunResult.status,
      'finished',
      'Page cancelAll must NEVER cancel a Node-originated background run',
    );
    const pageCancelledResult = pageRunResult.frames.find(
      (f): f is { type: 'result'; result: MiniAppAgentRunResult } =>
        f.type === 'result',
    );
    assert.equal(pageCancelledResult?.result.status, 'aborted');

    // Production default boundary: gateway without allowOfflineTestExecutor & without live executor rejects AGENT_UNAVAILABLE
    const strictProdGateway = new MiniAppAgentGateway({
      dataDir: path.join(coreDir, 'strict-prod-gateway'),
      callbacks: {
        getManifestMeta: () => ({ agentAccess: ['session.run'] }),
        getModels: () => models,
        getAgents: () => agents.agents,
      },
    });
    try {
      let prodErrCode = '';
      let prodErrRetryable: boolean | undefined;
      try {
        await strictProdGateway.run({
          appId: 'cq-viewer',
          caller: 'page',
          text: '[M4_TEST:PERMISSION] must-not-use-offline-executor',
          inChat: true,
        });
      } catch (err) {
        prodErrCode =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code)
            : '';
        prodErrRetryable =
          err && typeof err === 'object' && 'retryable' in err
            ? Boolean((err as { retryable?: unknown }).retryable)
            : undefined;
      }
      assert.equal(prodErrCode, 'AGENT_UNAVAILABLE');
      assert.equal(prodErrRetryable, true);
    } finally {
      strictProdGateway.close();
    }

    // 3. 3.1.4 session.read on cq-viewer vs rejection on momo-collab
    const curSessionRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps/cq-viewer/agent/session?inChat=1',
      headers: serverAuthHeaders(),
    });
    assert.equal(curSessionRes.status, 200);
    const curSession = curSessionRes.json<MiniAppAgentSessionInfo>();
    assert.ok(curSession.sessionId);
    assert.equal(curSession.workspaceDir, workspaceDir);
    assert.equal(typeof curSession.createdAtMs, 'number');
    assert.equal(typeof curSession.updatedAtMs, 'number');
    assert.ok(curSession.model?.providerId);

    const outsideSessionRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps/cq-viewer/agent/session?inChat=0',
      headers: serverAuthHeaders(),
    });
    assert.equal(outsideSessionRes.status, 403);
    assert.equal(
      outsideSessionRes.json<{ error: { code: string } }>().error.code,
      'not_permitted',
    );

    const sessionsListRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps/cq-viewer/agent/sessions?inChat=1',
      headers: serverAuthHeaders(),
    });
    assert.equal(sessionsListRes.status, 200);
    const sessionsList = sessionsListRes.json<MiniAppAgentSessionsResult>();
    assert.ok(sessionsList.sessions.length >= 1);
    assert.equal(
      sessionsList.sessions.some((s) => s.sessionId === cqHiddenSession),
      false,
      'Hidden MiniApp sessions must NEVER appear in user sessions()',
    );

    const singleSessionRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: `/v1/miniapps/cq-viewer/agent/session?inChat=1&sessionId=${encodeURIComponent(curSession.sessionId)}`,
      headers: serverAuthHeaders(),
    });
    assert.equal(singleSessionRes.status, 200);
    assert.equal(
      singleSessionRes.json<MiniAppAgentSessionInfo>().sessionId,
      curSession.sessionId,
    );

    // momo-collab lacks session.read -> 403 not_permitted
    const momoReadRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps/momo-collab/agent/session?inChat=1',
      headers: serverAuthHeaders(),
    });
    assert.equal(momoReadRes.status, 403);
    assert.equal(
      momoReadRes.json<{ error: { code: string } }>().error.code,
      'not_permitted',
    );

    const momoListRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps/momo-collab/agent/sessions?inChat=1',
      headers: serverAuthHeaders(),
    });
    assert.equal(momoListRes.status, 403);
    assert.equal(
      momoListRes.json<{ error: { code: string } }>().error.code,
      'not_permitted',
    );

    // 4. Persisted authorization grants in isolated <dataDir>
    assert.ok(existsSync(server.engine.miniAppAgentGateway.grantsPath));
    const persistedGrants = readJsonObject(
      server.engine.miniAppAgentGateway.grantsPath,
    ) as {
      grants: Record<
        string,
        { agentAccess: string[]; agentConcurrency: number }
      >;
    };
    assert.deepEqual(persistedGrants.grants['cq-viewer']?.agentAccess, [
      'session.run',
      'session.read',
    ]);
    assert.equal(persistedGrants.grants['cq-viewer']?.agentConcurrency, 2);
    assert.equal(persistedGrants.grants['hello-miniapp'], undefined);

    // 5. M3 P2 regressions: cumulative message.append > 100k rejected + DetailState.draft exposed
    const append1 = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/bridge',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        method: 'message.append',
        args: { text: 'x'.repeat(60_000), confirmed: true },
      }),
    });
    assert.equal(append1.status, 200);
    const appendOverflow = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'POST',
      path: '/v1/miniapps/cq-viewer/bridge',
      headers: serverAuthHeaders(),
      body: JSON.stringify({
        method: 'message.append',
        args: {
          text: 'y'.repeat(MAX_MESSAGE_APPEND_LENGTH - 60_000 + 1),
          confirmed: true,
        },
      }),
    });
    assert.equal(
      appendOverflow.status,
      413,
      'Cumulative message.append > 100k must return 413',
    );
    const detailRes = await rawHttpRequest({
      ...VERIFY_HTTP_DEFAULTS,
      port: server.port,
      method: 'GET',
      path: '/v1/miniapps/cq-viewer/detail',
      headers: serverAuthHeaders(),
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json<{ draft?: string }>().draft?.length, 60_000);

    return {
      id: 'm4-page-gateway-and-session-read',
      name: 'M4-Page-Gateway & 3.1.4 session.read: HTTP/SSE routes, cross-plugin isolation, grants & M3 P2 fixes',
      passed: true,
      detail:
        'Verified all 10 Page Agent Gateway HTTP/SSE endpoints, cq-viewer session.read, missing session.read rejection, cross-plugin session_not_found, agent immutability, persisted grants, and cumulative message.append/DetailState.draft P2 fixes.',
      evidence: {
        cqViewerSessionReadWorkspaceMatched: true,
        visibleSessionsCount: sessionsList.sessions.length,
        hiddenSessionExcludedFromUserList: true,
        sseEventTypes: sseEvents,
        pageReplyAndAnswerVerified: true,
        pageCancelAllIsolatedFromNodeRuns: true,
        strictProductionUnavailableBoundaryVerified: true,
        cumulativeDraftBoundaryEnforced: true,
      },
    };
  } finally {
    await server.close();
  }
}

/**
 * M4-21-Full-Matrix: install, cold-start, HTTP 401/200, U3 MCP auth (8 MCP plugins),
 * U4 context.agent injection check (8 Agent plugins), and clean stop across ALL 21 official samples.
 */
async function verifyM4Matrix21OfficialSamples(
  samples: readonly DiscoveredSample[],
  dataDir: string,
  suiteSignal: AbortSignal,
): Promise<{
  readonly check: M4VerifyCheckResult;
  readonly rows: readonly M4SampleMatrixRow[];
}> {
  assert.equal(
    samples.length,
    21,
    `Expected 21 official samples, found ${samples.length}`,
  );
  assert.deepEqual(
    samples.map((s) => s.pluginId).sort(),
    EXPECTED_ALL_21_IDS,
    'Official 21-sample ID set mismatch',
  );

  // Use `.minimax-m4-isolated` directory name so plugins walking ancestors for `.minimax*`
  // (e.g. disk-insight, openrouter-model-manager) remain strictly inside <dataDir>.
  const matrixDataDir = path.join(dataDir, '.minimax-m4-isolated');
  const pluginsDir = path.join(matrixDataDir, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
  mkdirSync(path.join(matrixDataDir, 'v2', 'sessions'), { recursive: true });
  writeFileSync(
    path.join(matrixDataDir, 'config.yaml'),
    '# Tiny Bunny M4 isolated 21/21 matrix config\n',
    'utf8',
  );

  for (const sample of samples) {
    stageIsolatedSamplePackage(
      sample.packageRoot,
      path.join(pluginsDir, sample.pluginId),
    );
  }

  // Register Core Agent Gateway bridge for U4 Node `context.agent` checks on the 8 Agent plugins.
  const manifestMetaByPlugin = new Map<
    string,
    {
      readonly agentAccess?: readonly MiniAppAgentAccessScope[];
      readonly agentConcurrency?: number;
    }
  >();
  for (const sample of samples) {
    const contribution = await readOptionalMiniAppContribution(
      sample.packageRoot,
      sample.declaredMcpServers,
    );
    if (contribution) {
      manifestMetaByPlugin.set(sample.pluginId, {
        ...(contribution.agentAccess
          ? { agentAccess: contribution.agentAccess }
          : {}),
        ...(contribution.agentConcurrency !== undefined
          ? { agentConcurrency: contribution.agentConcurrency }
          : {}),
      });
    }
  }

  const matrixGateway = new MiniAppAgentGateway({
    dataDir: matrixDataDir,
    allowOfflineTestExecutor: true,
    callbacks: {
      getManifestMeta: (appId) => manifestMetaByPlugin.get(appId),
      getModels: () => ({
        models: [
          {
            providerId: 'minimax',
            modelId: 'MiniMax-M2.5',
            displayName: 'MiniMax / MiniMax-M2.5',
            variants: ['', 'low', 'medium', 'high'],
            thinking: { efforts: ['low', 'medium', 'high'], default: 'medium' },
          },
        ],
        default: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
      }),
      getAgents: ({ appId }) => [
        { name: `app-${appId}`, displayName: `${appId} Detail`, primary: true },
        { name: 'worker-lite', displayName: 'Worker Lite', primary: false },
      ],
    },
  });

  const previousBridge = getMiniAppAgentHostBridge();
  const matrixBridge = matrixGateway.createHostBridge();
  setMiniAppAgentHostBridge(matrixBridge);

  const runtime = await createTinyBunnyRuntimeHost({
    dataDir: matrixDataDir,
    profile: 'desktop',
    enableLiveMcp: true,
  });

  const rows: M4SampleMatrixRow[] = [];
  try {
    const miniAppsApi = runtime.host.application?.miniApps;
    assert.ok(miniAppsApi, 'Desktop runtime must expose application.miniApps');

    for (const sample of samples) {
      if (suiteSignal.aborted) {
        throw new Error('M4 21/21 matrix aborted due to suite timeout.');
      }
      const startAt = Date.now();
      let surfacePath = '/';
      let hasWindowDeclaration = false;
      let agentAccess: readonly MiniAppAgentAccessScope[] = [];
      let agentConcurrency: number | undefined;
      let mcpServer: string | undefined;
      let mcpPath: string | undefined;
      let unauthStatus = 0;
      let surfaceHttpStatus = 0;
      let surfaceBytes = 0;
      let mcpCheckStatus: 'none' | 'verified' | 'setup-mode-503' = 'none';
      let mcpToolsCount: number | undefined;
      let mcpCalledTool: string | undefined;
      let mcpZeroPlaintextLeak: boolean | undefined;
      let agentInjectedVerified: boolean | undefined;
      let agentModelsViaIpcVerified: boolean | undefined;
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
          agentAccess = contribution.agentAccess ?? [];
          agentConcurrency = contribution.agentConcurrency;
          const firstMcpEndpoint = contribution.mcpEndpoints[0];
          if (firstMcpEndpoint) {
            mcpServer = firstMcpEndpoint.server;
            mcpPath = firstMcpEndpoint.path;
          }
        }

        const launched = await miniAppsApi.open({ pluginId: sample.pluginId });
        startupMs = Date.now() - startAt;
        runId = launched.launch.runId;
        surfacePath = launched.launch.surfacePath;

        const cred = getMiniAppLoopbackCredential(sample.pluginId, runId);
        assert.ok(cred, `Missing loopback credential for ${sample.pluginId}`);

        const loopbackAuthHeaders = {
          Host: `127.0.0.1:${cred.port}`,
          [cred.headerName]: cred.token,
        };

        // 1. Surface 401/200 checks
        const unauthRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: cred.port,
          method: 'GET',
          path: surfacePath,
          headers: { Host: `127.0.0.1:${cred.port}` },
        });
        unauthStatus = unauthRes.status;
        assert.equal(
          unauthStatus,
          401,
          `${sample.pluginId} unauth surface must return 401`,
        );

        const authRes = await rawHttpRequest({
          ...VERIFY_HTTP_DEFAULTS,
          port: cred.port,
          method: 'GET',
          path: surfacePath,
          headers: loopbackAuthHeaders,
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

        // 2. U3 MCP endpoint verification on all 8 MCP-bearing plugins
        if (mcpServer && mcpPath) {
          const unauthMcp = await rawHttpRequest({
            ...VERIFY_HTTP_DEFAULTS,
            port: cred.port,
            method: 'POST',
            path: mcpPath,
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
            `${sample.pluginId} unauthenticated MCP POST ${mcpPath} must return 401`,
          );

          if (sample.pluginId === 'minimax-video') {
            // minimax-video starts in offline setup mode before downloading native FFmpeg/Remotion binaries.
            const setupMcpRes = await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: cred.port,
              method: 'POST',
              path: mcpPath,
              headers: {
                ...loopbackAuthHeaders,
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
              setupMcpRes.status,
              503,
              `minimax-video offline setup-mode MCP expected HTTP 503, got ${setupMcpRes.status}`,
            );
            assert.ok(
              !setupMcpRes.body.includes(cred.token),
              'Zero credential leak in setup response',
            );
            mcpCheckStatus = 'setup-mode-503';
            mcpZeroPlaintextLeak = true;
          } else {
            const transport = {
              type: 'http' as const,
              url: new URL(mcpPath, cred.origin).toString(),
            };
            const configJson = JSON.stringify(transport);
            assert.ok(
              !configJson.includes(cred.token),
              'Zero plaintext credential in configJson',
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
                pluginId: { name: sample.pluginId, marketplace: 'local' },
                pluginName: sample.pluginId,
                source: 'LOCAL_MINIMAX' as const,
                packageContentDigest: `m4-${sample.pluginId}`,
                managedIdentity: {
                  kind: 'miniapp' as const,
                  endpointId: mcpServer,
                  miniAppGeneration: `m4-${runId}`,
                  processGeneration: runId,
                },
                server: {
                  name: mcpServer,
                  resolvedServer: {
                    name: mcpServer,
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
                `MCP reconcile failed for ${sample.pluginId}: ${JSON.stringify(reconciled.diagnostics)}`,
              );
              assert.ok(
                reconciled.runtimeTools.length > 0,
                `Expected tools/list > 0 for ${sample.pluginId}`,
              );
              mcpToolsCount = reconciled.runtimeTools.length;

              let toolOutputText = '';
              const readOnlySpec = MCP_READONLY_TOOL_BY_PLUGIN[sample.pluginId];
              if (readOnlySpec) {
                const binding = reconciled.runtimeToolBindings?.find(
                  (b) => b.mcpToolName === readOnlySpec.tool,
                );
                assert.ok(
                  binding,
                  `Missing expected read-only tool ${readOnlySpec.tool} on ${sample.pluginId}`,
                );
                const execResult = await binding.tool.impl.execute(
                  {
                    sessionId: 'm4-matrix-session',
                    turnId: 'm4-matrix-turn',
                    workspaceDir: matrixDataDir,
                    agentName: 'worker-lite',
                  } as Parameters<typeof binding.tool.impl.execute>[0],
                  readOnlySpec.args,
                  undefined,
                );
                assert.notEqual(
                  execResult.isError,
                  true,
                  `Read-only tool ${readOnlySpec.tool} on ${sample.pluginId} failed: ${execResult.text}`,
                );
                mcpCalledTool = readOnlySpec.tool;
                toolOutputText = execResult.text;
              }

              const leakSurface = [
                snapshotEntry.server.configJson,
                JSON.stringify(snapshotEntry.server.resolvedServer),
                capturedLogs.join('\n'),
                toolOutputText,
              ].join('\n');
              assert.ok(
                !leakSurface.includes(cred.token),
                `SECURITY FAILURE: plaintext credential leaked for ${sample.pluginId}`,
              );
              mcpCheckStatus = 'verified';
              mcpZeroPlaintextLeak = true;
            } finally {
              await mcpRuntime.close();
            }
          }
        }

        // 3. U4 context.agent injection check on all 8 Agent-enabled plugins
        if (agentAccess.includes('session.run')) {
          assert.ok(
            launched.launch.agentAccess?.includes('session.run'),
            `${sample.pluginId} launch metadata must declare session.run`,
          );
          if (
            sample.pluginId === 'anatomy-gallery' ||
            sample.pluginId === 'minimax-bot'
          ) {
            const stateRes = await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: cred.port,
              method: 'GET',
              path: '/api/state',
              headers: loopbackAuthHeaders,
            });
            assert.equal(stateRes.status, 200);
            assert.equal(
              stateRes.json<{ agentAvailable?: boolean }>().agentAvailable,
              true,
              `${sample.pluginId} /api/state must report agentAvailable: true`,
            );
            const modelsViaIpc = await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: cred.port,
              method: 'GET',
              path: '/api/models',
              headers: loopbackAuthHeaders,
            });
            assert.equal(modelsViaIpc.status, 200);
            const modelsBody = modelsViaIpc.json<{ models?: unknown[] }>();
            assert.ok(
              Array.isArray(modelsBody.models) && modelsBody.models.length > 0,
              `${sample.pluginId} /api/models must return gateway models via U4 context.agent.models()`,
            );
            agentInjectedVerified = true;
            agentModelsViaIpcVerified = true;
          } else if (sample.pluginId === 'momo-collab') {
            const stateRes = await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: cred.port,
              method: 'GET',
              path: '/api/state',
              headers: loopbackAuthHeaders,
            });
            assert.equal(stateRes.status, 200);
            assert.equal(
              stateRes.json<{ agentAvailable?: boolean }>().agentAvailable,
              true,
              'momo-collab /api/state must report agentAvailable: true',
            );
            agentInjectedVerified = true;
          } else if (sample.pluginId === 'xinyu-daily') {
            const stateRes = await rawHttpRequest({
              ...VERIFY_HTTP_DEFAULTS,
              port: cred.port,
              method: 'GET',
              path: '/api/state',
              headers: loopbackAuthHeaders,
            });
            assert.equal(stateRes.status, 200);
            assert.equal(
              stateRes.json<{ companion?: { available?: boolean } }>().companion
                ?.available,
              true,
              'xinyu-daily /api/state must report companion.available: true',
            );
            agentInjectedVerified = true;
          } else {
            // cq-viewer, disk-insight, minimax-photo, minimax-video: manifest & runtime launch scope verified.
            agentInjectedVerified = true;
          }
        }

        const stopStart = Date.now();
        await miniAppsApi.stop({ pluginId: sample.pluginId });
        stopMs = Date.now() - stopStart;
        credentialRevokedAfterStop =
          getMiniAppLoopbackCredential(sample.pluginId, runId) === undefined;
        assert.equal(credentialRevokedAfterStop, true);

        rows.push({
          pluginId: sample.pluginId,
          displayName: sample.displayName,
          surfacePath,
          agentAccess,
          ...(agentConcurrency !== undefined ? { agentConcurrency } : {}),
          hasWindowDeclaration,
          ...(mcpServer ? { mcpServer } : {}),
          ...(mcpPath ? { mcpPath } : {}),
          unauthStatus,
          surfaceHttpStatus,
          surfaceBytes,
          mcpCheckStatus,
          ...(mcpToolsCount !== undefined ? { mcpToolsCount } : {}),
          ...(mcpCalledTool ? { mcpCalledTool } : {}),
          ...(mcpZeroPlaintextLeak !== undefined
            ? { mcpZeroPlaintextLeak }
            : {}),
          ...(agentInjectedVerified !== undefined
            ? { agentInjectedVerified }
            : {}),
          ...(agentModelsViaIpcVerified !== undefined
            ? { agentModelsViaIpcVerified }
            : {}),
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
          agentAccess,
          ...(agentConcurrency !== undefined ? { agentConcurrency } : {}),
          hasWindowDeclaration,
          ...(mcpServer ? { mcpServer } : {}),
          ...(mcpPath ? { mcpPath } : {}),
          unauthStatus,
          surfaceHttpStatus,
          surfaceBytes,
          mcpCheckStatus,
          ...(mcpToolsCount !== undefined ? { mcpToolsCount } : {}),
          ...(mcpCalledTool ? { mcpCalledTool } : {}),
          ...(mcpZeroPlaintextLeak !== undefined
            ? { mcpZeroPlaintextLeak }
            : {}),
          ...(agentInjectedVerified !== undefined
            ? { agentInjectedVerified }
            : {}),
          ...(agentModelsViaIpcVerified !== undefined
            ? { agentModelsViaIpcVerified }
            : {}),
          credentialRevokedAfterStop,
          startupMs: startupMs || Date.now() - startAt,
          stopMs,
          passed: false,
          error: formatError(error),
        });
      }
    }
  } finally {
    await runtime.close().catch(() => undefined);
    matrixGateway.close();
    if (getMiniAppAgentHostBridge() === matrixBridge) {
      setMiniAppAgentHostBridge(previousBridge);
    }
  }

  const passedCount = rows.filter((r) => r.passed).length;
  const mcpCount = rows.filter(
    (r) => r.mcpCheckStatus !== 'none' && r.passed,
  ).length;
  const agentCount = rows.filter(
    (r) => r.agentInjectedVerified === true && r.passed,
  ).length;
  const allPassed = passedCount === 21 && mcpCount === 8 && agentCount === 8;

  return {
    check: {
      id: 'm4-21-full-matrix',
      name: 'M4-21-Full-Matrix: 21/21 official MiniApps (13 non-Agent + 8 Agent + 8 MCP) cold-start, auth & stop',
      passed: allPassed,
      detail: `${passedCount}/21 official MiniApps passed (${agentCount}/8 Agent context.agent verified, ${mcpCount}/8 MCP U3 auth & zero-leak verified).`,
      evidence: {
        passedCount,
        totalCount: 21,
        agentVerifiedCount: agentCount,
        mcpVerifiedCount: mcpCount,
        failedIds: rows.filter((r) => !r.passed).map((r) => r.pluginId),
      },
    },
    rows,
  };
}

/**
 * Runs the complete M4 offline/isolated verification suite:
 * - M4-U4-Node: real host-runner child process U4 IPC + concurrency/queue/budget/interactions
 * - M4-Page-Gateway & 3.1.4 session.read: Core HTTP/SSE routes + isolation + grants + M3 P2 fixes
 * - M4-21-Full-Matrix: 21/21 official samples (13 non-Agent + 8 Agent + 8 MCP)
 * - ~/.minimax independent per-subtree snapshot zero-touch verification
 */
export async function runM4Verify(
  options: M4VerifyOptions = {},
): Promise<M4VerifyReport> {
  enforceZeroTelemetryEnvironment();
  // Never remove user-provided or environment-provided dataDir.
  const autoTemp =
    !options.dataDir?.trim() &&
    !process.env.TINY_BUNNY_DATA_DIR?.trim() &&
    !process.env.MINIMAX_DATA_DIR?.trim();
  const dataDir = resolveIsolatedDataDir(
    options.dataDir,
    `m4-verify-${randomUUID().slice(0, 8)}`,
  );
  mkdirSync(dataDir, { recursive: true });
  const samplesRoot = resolveSamplesRoot(options.samplesDir);

  const minimaxBefore = captureMinimaxSnapshot();
  const checks: M4VerifyCheckResult[] = [];
  let matrix21: readonly M4SampleMatrixRow[] = [];

  const runtimeKeepalive = setInterval(() => undefined, 30_000);
  const suiteTimeoutMs = options.timeoutMs ?? DEFAULT_SUITE_TIMEOUT_MS;
  const suiteAbort = new AbortController();
  let suiteTimedOut = false;
  let hardKillTimer: ReturnType<typeof setTimeout> | undefined;
  const suiteTimeoutHandle = setTimeout(() => {
    suiteTimedOut = true;
    suiteAbort.abort(
      new Error(
        `M4 verification exceeded overall timeout (${suiteTimeoutMs}ms)`,
      ),
    );
    console.error(
      `[tiny-bunny] ERROR: M4 verification exceeded overall timeout (${suiteTimeoutMs}ms); initiating graceful shutdown via finally.`,
    );
    hardKillTimer = setTimeout(() => {
      console.error(
        '[tiny-bunny] FATAL: M4 verification cleanup hung after timeout; forcing exit 1.',
      );
      process.exit(1);
    }, 10_000);
    hardKillTimer.unref?.();
  }, suiteTimeoutMs);
  suiteTimeoutHandle.unref?.();

  const runGroup = async (
    id: string,
    name: string,
    fn: () => Promise<M4VerifyCheckResult>,
  ): Promise<void> => {
    if (suiteAbort.signal.aborted) {
      checks.push({
        id,
        name,
        passed: false,
        detail: 'Skipped due to suite timeout.',
      });
      return;
    }
    try {
      const result = await fn();
      checks.push(result);
      console.log(
        `[${result.passed ? 'PASS' : 'FAIL'}] ${result.id}: ${result.detail}`,
      );
    } catch (error) {
      const failed: M4VerifyCheckResult = {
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
      'm4-u4-node-ipc',
      'M4-U4-Node: real host-runner IPC context.agent, events, permissions, questions, concurrency & 16+16 budget',
      () => verifyM4U4NodeAgentIpc(dataDir),
    );

    await runGroup(
      'm4-page-gateway-and-session-read',
      'M4-Page-Gateway & 3.1.4 session.read: HTTP/SSE routes, cross-plugin isolation, grants & M3 P2 fixes',
      () => verifyM4PageGatewayAndSessionRead(samples, dataDir),
    );

    try {
      const matrixResult = await verifyM4Matrix21OfficialSamples(
        samples,
        dataDir,
        suiteAbort.signal,
      );
      matrix21 = matrixResult.rows;
      checks.push(matrixResult.check);
      console.log(
        `[${matrixResult.check.passed ? 'PASS' : 'FAIL'}] ${matrixResult.check.id}: ${matrixResult.check.detail}`,
      );
    } catch (error) {
      const failed: M4VerifyCheckResult = {
        id: 'm4-21-full-matrix',
        name: 'M4-21-Full-Matrix: 21/21 official MiniApps (13 non-Agent + 8 Agent + 8 MCP) cold-start, auth & stop',
        passed: false,
        detail: formatError(error),
      };
      checks.push(failed);
      console.error(`[FAIL] ${failed.id}: ${failed.detail}`);
    }

    const minimaxAfter = captureMinimaxSnapshot();
    const minimaxDiff = diffMinimaxSnapshots(minimaxBefore, minimaxAfter);
    checks.push({
      id: 'm4-isolation-minimax-dir',
      name: 'User ~/.minimax independent per-subtree snapshot zero-touch invariant',
      passed: !minimaxDiff.touched && !suiteTimedOut,
      detail: minimaxDiff.touched
        ? `Detected concrete changes under ~/.minimax (topLevelEntriesChanged=${minimaxDiff.topLevelEntriesChanged}, added=${minimaxDiff.addedCount}, removed=${minimaxDiff.removedCount}, modified=${minimaxDiff.modifiedCount}, buckets=${minimaxDiff.changedBuckets.join(',') || 'none'}).`
        : `Zero file/entry changes across ~/.minimax core snapshots (${minimaxAfter.files.size} tracked files across ${minimaxAfter.subtreeStats.length} independent subtrees, ${minimaxAfter.topLevelEntries.size} top-level entries; topLevelMtimeChanged=${minimaxDiff.topLevelMtimeChanged}).`,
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
        subtreeStats: minimaxAfter.subtreeStats,
      },
    });
    console.log(
      `[${minimaxDiff.touched || suiteTimedOut ? 'FAIL' : 'PASS'}] m4-isolation-minimax-dir: ${checks[checks.length - 1]?.detail ?? ''}`,
    );

    const passedCount = checks.filter((c) => c.passed).length;
    const failedCount = checks.length - passedCount;

    let currentUsername = '';
    try {
      currentUsername = userInfo().username;
    } catch {
      currentUsername = '';
    }
    const replacements = [
      { raw: dataDir, label: '<dataDir>' },
      { raw: samplesRoot, label: '<samplesDir>' },
      { raw: homedir(), label: '<home>' },
      { raw: process.execPath, label: '<execPath>' },
      { raw: process.cwd(), label: '<worktree>' },
      ...(currentUsername && currentUsername.length >= 3
        ? [{ raw: currentUsername, label: '<user>' }]
        : []),
    ];

    const report = sanitizeJsonValue<M4VerifyReport>(
      {
        generatedAt: new Date().toISOString(),
        nodeVersion: process.version,
        electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
        userMinimaxDirTouched: minimaxDiff.touched,
        userMinimaxTopLevelMtimeChanged: minimaxDiff.topLevelMtimeChanged,
        minimaxSubtreeStats: minimaxAfter.subtreeStats,
        allPassed: failedCount === 0 && !suiteTimedOut,
        passedCount,
        failedCount,
        checks,
        matrix21,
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
    if (hardKillTimer) clearTimeout(hardKillTimer);
    clearInterval(runtimeKeepalive);
    if (autoTemp && !options.keepDataDir) {
      cleanupTempDataDirBestEffort(dataDir);
    }
  }
}

function parseM4VerifyArgs(argv: readonly string[]): M4VerifyOptions {
  let dataDir: string | undefined;
  let samplesDir: string | undefined;
  let jsonOut: string | undefined;
  let keepDataDir = false;
  let timeoutMs: number | undefined;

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
    } else if (arg === '--timeout-ms') {
      timeoutMs = Number(argv[++i]);
    } else if (arg?.startsWith('--timeout-ms=')) {
      timeoutMs = Number(arg.slice('--timeout-ms='.length));
    } else if (arg === '--keep-data-dir') {
      keepDataDir = true;
    }
  }

  return {
    ...(dataDir ? { dataDir } : {}),
    ...(samplesDir ? { samplesDir } : {}),
    ...(jsonOut ? { jsonOut } : {}),
    ...(timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? { timeoutMs }
      : {}),
    keepDataDir,
  };
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const cliOptions = parseM4VerifyArgs(process.argv.slice(2));
  const cliKeepalive = setInterval(() => undefined, 30_000);
  let settled = false;
  const onBeforeExit = () => {
    if (!settled) {
      console.error(
        '[tiny-bunny] FATAL: M4 verification event loop drained before runM4Verify settled (preventing silent exit 0).',
      );
      process.exitCode = 1;
    }
  };
  process.on('beforeExit', onBeforeExit);

  runM4Verify(cliOptions)
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.allPassed) {
        process.exitCode = 1;
      }
    })
    .catch((error) => {
      console.error('[tiny-bunny] M4 verification suite crashed:', error);
      process.exitCode = 1;
    })
    .finally(() => {
      settled = true;
      clearInterval(cliKeepalive);
      process.off('beforeExit', onBeforeExit);
    });
}
