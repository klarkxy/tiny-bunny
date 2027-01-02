import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type Dirent, existsSync } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ExternalBackendId,
  ExternalWorkerTargetSpec,
  PermissionReply,
  WorkerAccessMode,
  WorkerProfile,
} from '@tiny-bunny/shared-contract';
import { HttpError } from '../../server/validation.js';
import {
  assertClaudeCompliance,
  formatSimpleUnifiedDiff,
  isClaudeBackendId,
  isMutatingToolRequest,
  normalizeSafeRelativePath,
  redactWorkerText,
  resolveEffectiveAccess,
  resolveEffectiveProcessEnv,
  truncateUtf8Bytes,
} from '../adapters/common.js';
import {
  computeRequiredConcurrencyBuckets,
  normalizeWorkspaceLockKey,
  parseBucketDimension,
  type WorkerConcurrencyScheduler,
} from '../concurrency-scheduler.js';
import type {
  AdapterStreamEvent,
  CoreScheduleEvent,
  ExternalAgentAdapter,
  ExternalTurnRequest,
  ProcessOwnership,
  SlotLease,
  WaitingSlotPolicy,
  WorkerDriver,
  WorkerDriverHooks,
  WorkerPermissionRequest,
  WorkerPriority,
  WorkerRunHandle,
  WorkerRunResult,
  WorkerTurnRequest,
} from '../contracts.js';
import {
  inferExternalProviderKey,
  normalizeModelLimitKey,
  normalizeProviderAuthLimitKey,
  normalizeWorkerProviderId,
} from '../defaults.js';
import { inspectGitWorkspace } from '../workspace-manager.js';

export const DEFAULT_TOOL_OUTPUT_THROTTLE_MS = 50;
export const DEFAULT_MAX_TOOL_OUTPUT_BYTES_PER_EVENT = 8 * 1024;
export const DEFAULT_MAX_TOOL_OUTPUT_BYTES_PER_TOOL = 64 * 1024;
export const DEFAULT_MAX_DIFF_FILES = 50;
export const DEFAULT_MAX_DIFF_BYTES_PER_FILE = 32 * 1024;
export const DEFAULT_MAX_TOTAL_DIFF_BYTES = 256 * 1024;
export const DEFAULT_MAX_SOURCE_FILE_BYTES_FOR_DIFF = 256 * 1024;

const GIT_ENV_STRIP_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
] as const;

export interface ExternalDriverTurnRequest extends WorkerTurnRequest {
  /**
   * Optional caller-owned `SlotLease`. When provided, `ExternalAgentWorkerDriver` coordinates
   * `waitingSlotPolicy` suspend/resume around permission prompts without double-acquiring slots.
   */
  readonly lease?: SlotLease;
  /**
   * When true (or when `deps.manageConcurrency` is true) and no `lease` is passed, the driver
   * acquires a `SlotLease` from `deps.scheduler` and releases it ONLY after confirmed exit.
   */
  readonly acquireLease?: boolean;
  readonly priority?: WorkerPriority;
  readonly isIsolatedGitWorktree?: boolean;
}

export interface ExternalAgentWorkerDriverDeps {
  readonly getAdapter: (
    backendId: ExternalBackendId,
  ) => ExternalAgentAdapter | undefined;
  readonly scheduler?: WorkerConcurrencyScheduler;
  readonly resolveProfile?: (profileId: string) => WorkerProfile | undefined;
  /**
   * Checks whether `dirPath` is a system-managed isolated worktree (e.g. `WorkspaceManager.isManagedWorktree`).
   * Plain Git repositories are NOT treated as isolated worktrees so concurrent writers share the workspace lock.
   */
  readonly isManagedWorktree?: (dirPath: string) => boolean;
  /**
   * When true, `startTurn()` automatically acquires/manages a `SlotLease` on `scheduler` unless
   * `request.lease` is supplied. Defaults to `false` when wired inside `WorkerService` so
   * higher-level orchestrators (`SwarmScheduler`) that already hold a `SlotLease` never double-count.
   */
  readonly manageConcurrency?: boolean;
  readonly toolOutputThrottleMs?: number;
  readonly maxToolOutputBytesPerEvent?: number;
  readonly maxToolOutputBytesPerTool?: number;
  readonly maxDiffFiles?: number;
  readonly maxDiffBytesPerFile?: number;
  readonly maxTotalDiffBytes?: number;
  readonly maxSourceFileBytesForDiff?: number;
  readonly dataDir?: string;
  readonly extraSecrets?: () => readonly string[];
}

export interface SynthesizedDiffFile {
  readonly relativePath: string;
  readonly kind: 'added' | 'modified' | 'deleted' | 'renamed';
  readonly diff?: string;
}

export interface FallbackGitDiffOptions {
  readonly workspaceDir: string;
  readonly dataDir?: string;
  readonly maxFiles?: number;
  readonly maxBytesPerFile?: number;
  readonly maxTotalBytes?: number;
  readonly maxSourceFileBytes?: number;
  readonly extraSecrets?: readonly string[];
}

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_STRIP_KEYS) {
    delete env[key];
    if (process.platform === 'win32') {
      const lower = key.toLowerCase();
      for (const existing of Object.keys(env)) {
        if (existing.toLowerCase() === lower) {
          delete env[existing];
        }
      }
    }
  }
  return env;
}

const execFileAsync = promisify(execFile);
const FALLBACK_FS_CONCURRENCY = 8;
const MAX_BATCH_DIFF_PATH_ARGS_BYTES = 8 * 1024;

async function runGitSafe(
  cwd: string,
  args: readonly string[],
  maxBuffer = 2 * 1024 * 1024,
): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  try {
    // WP-A3: Disable untrusted repo fsmonitor hooks on every git invocation.
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.fsmonitor=false', ...args],
      {
        cwd,
        env: buildSanitizedGitEnv(),
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer,
      },
    );
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

async function isBinaryFileHead(absPath: string): Promise<boolean> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(absPath, 'r');
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fh !== undefined) {
      await fh.close().catch(() => undefined);
    }
  }
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith('"') ||
    !trimmed.endsWith('"') ||
    trimmed.length < 2
  ) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next && next >= '0' && next <= '7') {
        const oct = inner.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/u.test(oct)) {
          bytes.push(Number.parseInt(oct, 8));
          i += 3;
          continue;
        }
      }
      i += 1;
      switch (next) {
        case 'a':
          bytes.push(0x07);
          break;
        case 'b':
          bytes.push(0x08);
          break;
        case 'f':
          bytes.push(0x0c);
          break;
        case 'n':
          bytes.push(0x0a);
          break;
        case 'r':
          bytes.push(0x0d);
          break;
        case 't':
          bytes.push(0x09);
          break;
        case 'v':
          bytes.push(0x0b);
          break;
        case '\\':
          bytes.push(0x5c);
          break;
        case '"':
          bytes.push(0x22);
          break;
        default:
          if (next) bytes.push(...Buffer.from(next, 'utf8'));
          break;
      }
      continue;
    }
    if (ch) {
      bytes.push(...Buffer.from(ch, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(rawPath: string, prefix: 'a/' | 'b/'): string {
  const withoutTrailingTab = rawPath.endsWith('\t')
    ? rawPath.slice(0, -1)
    : rawPath;
  const unquoted = unquoteGitPath(withoutTrailingTab);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function extractDiffChunkRelativePath(
  chunk: string,
  workspaceDir: string,
): string | undefined {
  const lines = chunk.split(/\r?\n/u);
  let renameToPath: string | undefined;
  let plusPath: string | undefined;
  let minusPath: string | undefined;
  let headerLine: string | undefined;

  for (const line of lines) {
    if (line.startsWith('@@ ')) break;
    if (!headerLine && line.startsWith('diff --git ')) {
      headerLine = line;
      continue;
    }
    if (line.startsWith('rename to ')) {
      renameToPath = unquoteGitPath(line.slice('rename to '.length));
    } else if (line.startsWith('+++ ')) {
      const candidate = line.slice('+++ '.length);
      if (candidate !== '/dev/null') {
        plusPath = stripDiffPrefix(candidate, 'b/');
      }
    } else if (line.startsWith('--- ')) {
      const candidate = line.slice('--- '.length);
      if (candidate !== '/dev/null') {
        minusPath = stripDiffPrefix(candidate, 'a/');
      }
    }
  }

  const chosen = renameToPath ?? plusPath ?? minusPath;
  if (chosen) {
    return normalizeSafeRelativePath(chosen, workspaceDir) ?? undefined;
  }

  if (headerLine) {
    const rest = headerLine.slice('diff --git '.length);
    const quotedMatch = /^"(?:\\.|[^"\\])*"\s+("(?:\\.|[^"\\])*")$/u.exec(rest);
    if (quotedMatch?.[1]) {
      return (
        normalizeSafeRelativePath(
          stripDiffPrefix(quotedMatch[1], 'b/'),
          workspaceDir,
        ) ?? undefined
      );
    }
    const splitIdx = rest.lastIndexOf(' b/');
    if (splitIdx > 0) {
      const bPath = rest.slice(splitIdx + ' b/'.length);
      return normalizeSafeRelativePath(bPath, workspaceDir) ?? undefined;
    }
  }

  return undefined;
}

function splitBatchedGitDiff(
  rawOutput: string,
  workspaceDir: string,
): Map<string, string> {
  const byPath = new Map<string, string>();
  if (!rawOutput.trim()) return byPath;

  const chunks = rawOutput.split(/(?=^diff --git )/mu);
  for (const chunk of chunks) {
    if (!chunk.startsWith('diff --git ')) continue;
    const relPath = extractDiffChunkRelativePath(chunk, workspaceDir);
    if (!relPath) continue;
    const existing = byPath.get(relPath);
    byPath.set(relPath, existing ? `${existing}${chunk}` : chunk);
  }
  return byPath;
}

function chunkPathsByArgBytes(paths: readonly string[]): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const p of paths) {
    const pBytes = Buffer.byteLength(p, 'utf8') + 1;
    if (
      current.length > 0 &&
      currentBytes + pBytes > MAX_BATCH_DIFF_PATH_ARGS_BYTES
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(p);
    currentBytes += pBytes;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx] as T);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

async function collectBatchedTrackedDiffs(
  workspaceAbs: string,
  paths: readonly string[],
  diffArgsPrefix: readonly string[],
  maxBuffer: number,
): Promise<Map<string, string>> {
  const merged = new Map<string, string>();
  if (paths.length === 0) return merged;

  const batches = chunkPathsByArgBytes(paths);
  for (const batch of batches) {
    const batchRes = await runGitSafe(
      workspaceAbs,
      ['-c', 'core.quotepath=false', ...diffArgsPrefix, '--', ...batch],
      maxBuffer,
    );
    if (batchRes.ok) {
      const split = splitBatchedGitDiff(batchRes.stdout, workspaceAbs);
      for (const [k, v] of split.entries()) {
        merged.set(k, v);
      }
    } else {
      // Fallback to bounded async per-file git diff if a batch exceeds maxBuffer.
      await mapBounded(batch, FALLBACK_FS_CONCURRENCY, async (relPath) => {
        const single = await runGitSafe(
          workspaceAbs,
          ['-c', 'core.quotepath=false', ...diffArgsPrefix, '--', relPath],
          2 * 1024 * 1024,
        );
        if (single.ok && single.stdout.trim()) {
          merged.set(relPath, single.stdout);
        }
      });
    }
  }
  return merged;
}

interface PorcelainEntry {
  readonly rawPath: string;
  readonly kind: 'added' | 'modified' | 'deleted' | 'renamed';
  readonly untracked: boolean;
  readonly ignored?: boolean;
}

function parsePorcelainZ(output: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = [];
  const tokens = output.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0] ?? ' ';
    const y = token[1] ?? ' ';
    const filePath = token.slice(3);
    if (!filePath) continue;

    if (x === '!' && y === '!') {
      entries.push({
        rawPath: filePath,
        kind: 'added',
        untracked: true,
        ignored: true,
      });
      continue;
    }
    if (x === '?' && y === '?') {
      entries.push({ rawPath: filePath, kind: 'added', untracked: true });
      continue;
    }
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      // In `git status --porcelain=v1 -z`, renames/copies emit `XY new\0old\0`.
      i += 1;
      entries.push({
        rawPath: filePath,
        kind: x === 'C' || y === 'C' ? 'added' : 'renamed',
        untracked: false,
      });
      continue;
    }
    if (x === 'D' || y === 'D') {
      entries.push({ rawPath: filePath, kind: 'deleted', untracked: false });
      continue;
    }
    if (x === 'A' || y === 'A') {
      entries.push({ rawPath: filePath, kind: 'added', untracked: false });
      continue;
    }
    entries.push({ rawPath: filePath, kind: 'modified', untracked: false });
  }
  return entries;
}

async function collectGitBinaryPaths(
  workspaceDir: string,
  hasHead: boolean,
): Promise<Set<string>> {
  const binaryPaths = new Set<string>();
  const primary = hasHead
    ? await runGitSafe(workspaceDir, [
        'diff',
        'HEAD',
        '--numstat',
        '-z',
        '--no-textconv',
        '--no-ext-diff',
      ])
    : await runGitSafe(workspaceDir, [
        'diff',
        '--numstat',
        '-z',
        '--no-textconv',
        '--no-ext-diff',
      ]);
  const raw = primary.ok
    ? primary.stdout
    : hasHead
      ? (
          await runGitSafe(workspaceDir, [
            'diff',
            '--numstat',
            '-z',
            '--no-textconv',
            '--no-ext-diff',
          ])
        ).stdout
      : '';
  if (!raw) return binaryPaths;

  for (const part of raw.split('\0')) {
    if (!part) continue;
    if (part.startsWith('-\t-\t')) {
      const p = part.slice(4);
      const norm = normalizeSafeRelativePath(p, workspaceDir);
      if (norm) binaryPaths.add(norm);
    }
  }
  return binaryPaths;
}

/**
 * Synthesizes a sanitized fallback worktree `git diff` when a writable external adapter completes
 * without emitting explicit `diff.updated` events:
 * - Confines every file path through `normalizeSafeRelativePath`.
 * - Skips binary files (NUL bytes / Git numstat `-`) and oversized files (`> maxSourceFileBytes`).
 * - Redacts secrets and host workspace paths across every unified diff payload.
 */
export async function synthesizeFallbackWorktreeDiff(
  options: FallbackGitDiffOptions,
): Promise<readonly SynthesizedDiffFile[]> {
  const wsInfo = await inspectGitWorkspace(options.workspaceDir);
  if (!wsInfo.isGit) return [];

  const workspaceAbs = path.resolve(options.workspaceDir);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_DIFF_FILES;
  const maxBytesPerFile =
    options.maxBytesPerFile ?? DEFAULT_MAX_DIFF_BYTES_PER_FILE;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_DIFF_BYTES;
  const maxSourceBytes =
    options.maxSourceFileBytes ?? DEFAULT_MAX_SOURCE_FILE_BYTES_FOR_DIFF;
  const extraSecrets = options.extraSecrets ?? [];
  const hasHead = Boolean(wsInfo.headRevision);

  const [statusRes, gitBinaryPaths, canonicalWorkspaceRoot] = await Promise.all(
    [
      runGitSafe(workspaceAbs, ['status', '--porcelain=v1', '-z', '-uall']),
      collectGitBinaryPaths(workspaceAbs, hasHead),
      realpath(workspaceAbs).catch(() => null),
    ],
  );
  if (!statusRes.ok || !statusRes.stdout || !canonicalWorkspaceRoot) return [];

  const entries = parsePorcelainZ(statusRes.stdout);
  if (entries.length === 0) return [];

  const canonicalRootForCompare =
    process.platform === 'win32'
      ? canonicalWorkspaceRoot.toLowerCase()
      : canonicalWorkspaceRoot;

  const isStrictlyContainedInWorkspace = async (
    absTarget: string,
  ): Promise<boolean> => {
    try {
      const realTarget = await realpath(absTarget);
      const targetForCompare =
        process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
      const rel = path.relative(canonicalRootForCompare, targetForCompare);
      return (
        rel !== '' &&
        rel !== '..' &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel)
      );
    } catch {
      return false;
    }
  };

  interface EligibleEntry {
    readonly safeRel: string;
    readonly absFile: string;
    readonly kind: PorcelainEntry['kind'];
    readonly untracked: boolean;
  }

  const eligible: EligibleEntry[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    if (eligible.length >= maxFiles) break;
    const safeRel = normalizeSafeRelativePath(entry.rawPath, workspaceAbs);
    if (!safeRel || seen.has(safeRel)) continue;
    seen.add(safeRel);

    if (gitBinaryPaths.has(safeRel)) continue;

    const absFile = path.resolve(workspaceAbs, safeRel);
    if (entry.kind !== 'deleted') {
      let stat: Awaited<ReturnType<typeof lstat>>;
      try {
        // Use lstat + realpath containment to refuse untracked symlinks / escapes (#347 #4).
        stat = await lstat(absFile);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (!(await isStrictlyContainedInWorkspace(absFile))) continue;
      if (stat.size > maxSourceBytes) continue;
      if (await isBinaryFileHead(absFile)) continue;
    }

    eligible.push({
      safeRel,
      absFile,
      kind: entry.kind,
      untracked: entry.untracked,
    });
  }

  if (eligible.length === 0) return [];

  const trackedPaths = eligible
    .filter((e) => !e.untracked)
    .map((e) => e.safeRel);
  const untrackedEntries = eligible.filter((e) => e.untracked);

  const batchMaxBuffer = Math.max(16 * 1024 * 1024, maxTotalBytes * 8);
  const primaryDiffPrefix = hasHead
    ? [
        'diff',
        'HEAD',
        '--no-renames',
        '--no-textconv',
        '--no-ext-diff',
        '--no-color',
      ]
    : ['diff', '--no-renames', '--no-textconv', '--no-ext-diff', '--no-color'];

  const [trackedDiffMap, untrackedDiffPairs] = await Promise.all([
    collectBatchedTrackedDiffs(
      workspaceAbs,
      trackedPaths,
      primaryDiffPrefix,
      batchMaxBuffer,
    ),
    mapBounded(untrackedEntries, FALLBACK_FS_CONCURRENCY, async (entry) => {
      try {
        const content = await readFile(entry.absFile, 'utf8');
        return {
          safeRel: entry.safeRel,
          ok: true as const,
          rawDiff: formatSimpleUnifiedDiff(entry.safeRel, null, content),
        };
      } catch {
        return { safeRel: entry.safeRel, ok: false as const, rawDiff: '' };
      }
    }),
  ]);

  // For staged-only additions (e.g. unborn HEAD or index-only `A`), batch one `--cached` diff call.
  const missingAddedPaths = eligible
    .filter(
      (e) =>
        !e.untracked &&
        e.kind === 'added' &&
        !(trackedDiffMap.get(e.safeRel) ?? '').trim(),
    )
    .map((e) => e.safeRel);
  if (missingAddedPaths.length > 0) {
    const cachedDiffMap = await collectBatchedTrackedDiffs(
      workspaceAbs,
      missingAddedPaths,
      [
        'diff',
        '--cached',
        '--no-renames',
        '--no-textconv',
        '--no-ext-diff',
        '--no-color',
      ],
      batchMaxBuffer,
    );
    for (const [k, v] of cachedDiffMap.entries()) {
      if (v.trim()) {
        trackedDiffMap.set(k, v);
      }
    }
  }

  const untrackedDiffMap = new Map<
    string,
    { readonly ok: boolean; readonly rawDiff: string }
  >();
  for (const item of untrackedDiffPairs) {
    untrackedDiffMap.set(item.safeRel, item);
  }

  const files: SynthesizedDiffFile[] = [];
  let totalDiffBytes = 0;

  for (const entry of eligible) {
    if (files.length >= maxFiles) break;

    let rawDiff = '';
    if (entry.untracked) {
      const untrackedResult = untrackedDiffMap.get(entry.safeRel);
      if (!untrackedResult?.ok) continue;
      rawDiff = untrackedResult.rawDiff;
    } else {
      rawDiff = trackedDiffMap.get(entry.safeRel) ?? '';
    }

    if (/^Binary files .* differ$/mu.test(rawDiff)) {
      continue;
    }

    const remainingTotal = Math.max(0, maxTotalBytes - totalDiffBytes);
    const budget = Math.min(maxBytesPerFile, remainingTotal);
    let finalDiff: string | undefined;
    if (rawDiff.length > 0 && budget > 0) {
      // Bound raw diff before redaction to prevent giant strings stalling CPU, then redact & cap.
      const preBounded = truncateUtf8Bytes(rawDiff, budget * 2).text;
      const redacted = redactWorkerText(preBounded, {
        workspaceDir: workspaceAbs,
        dataDir: options.dataDir,
        extraSecrets,
      });
      const capped = truncateUtf8Bytes(redacted, budget);
      finalDiff = capped.truncated
        ? `${capped.text}\n... [diff truncated]`
        : capped.text;
      totalDiffBytes += Buffer.byteLength(finalDiff, 'utf8');
    }

    files.push({
      relativePath: entry.safeRel,
      kind: entry.kind,
      ...(finalDiff !== undefined ? { diff: finalDiff } : {}),
    });
  }

  return files;
}

const MAX_READONLY_SNAPSHOT_HASH_BYTES = 512 * 1024;
const MAX_READONLY_HASH_ENTRIES = 500;
const MAX_READONLY_NONGIT_WALK_ENTRIES = 5_000;
const MAX_READONLY_IGNORED_WALK_ENTRIES = 1_000;

interface ReadOnlyWorkspaceSnapshot {
  readonly isGit: boolean;
  /** Always-complete map of Git `HEAD` + tracked/untracked/deleted/staged status fingerprints. */
  readonly gitStatusFingerprints: ReadonlyMap<string, string>;
  /** Bounded directory walk fingerprints (git-ignored entries or non-Git directory trees). */
  readonly walkFingerprints: ReadonlyMap<string, string>;
  readonly walkComplete: boolean;
}

async function fingerprintFileForReadOnlyCheck(
  absPath: string,
  allowContentHash = true,
): Promise<string> {
  try {
    const st = await lstat(absPath);
    if (st.isSymbolicLink()) {
      let target = '';
      try {
        target = await readlink(absPath);
      } catch {
        // ignore
      }
      return `symlink:${target}`;
    }
    if (st.isDirectory()) {
      return `dir:${Math.trunc(st.mtimeMs)}`;
    }
    if (st.isFile()) {
      if (allowContentHash && st.size <= MAX_READONLY_SNAPSHOT_HASH_BYTES) {
        const hash = createHash('sha256')
          .update(await readFile(absPath))
          .digest('hex')
          .slice(0, 24);
        return `file:${st.size}:${hash}`;
      }
      return `file:${st.size}:${Math.trunc(st.mtimeMs)}`;
    }
    return `other:${st.size}`;
  } catch {
    return 'missing';
  }
}

async function walkDirectoryFingerprints(
  rootAbs: string,
  relPrefix: string,
  fingerprints: Map<string, string>,
  maxEntries: number,
  counter: { count: number; exceeded: boolean },
): Promise<void> {
  if (counter.exceeded) return;
  let items: Dirent[];
  try {
    items = await readdir(rootAbs, { withFileTypes: true });
  } catch {
    return;
  }
  items.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  for (const dirent of items) {
    if (dirent.name === '.git' || dirent.name === 'node_modules') continue;
    counter.count += 1;
    if (counter.count > maxEntries) {
      counter.exceeded = true;
      return;
    }
    const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
    const abs = path.join(rootAbs, dirent.name);
    if (dirent.isDirectory()) {
      fingerprints.set(rel, await fingerprintFileForReadOnlyCheck(abs, false));
      await walkDirectoryFingerprints(
        abs,
        rel,
        fingerprints,
        maxEntries,
        counter,
      );
    } else {
      fingerprints.set(
        rel,
        await fingerprintFileForReadOnlyCheck(
          abs,
          counter.count <= MAX_READONLY_HASH_ENTRIES,
        ),
      );
    }
  }
}

async function captureReadOnlyWorkspaceSnapshot(
  workspaceAbs: string,
): Promise<ReadOnlyWorkspaceSnapshot> {
  const wsInfo = await inspectGitWorkspace(workspaceAbs);
  const gitStatusFingerprints = new Map<string, string>();
  const walkFingerprints = new Map<string, string>();

  if (wsInfo.isGit) {
    gitStatusFingerprints.set('\0HEAD', wsInfo.headRevision ?? 'no-head');

    // Include `--ignored=traditional` so writes to `.gitignore`d files/dirs (e.g. `.env`, `dist/`)
    // are caught while collapsing huge ignored directories like `node_modules/` into a single entry.
    const statusRes = await runGitSafe(workspaceAbs, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
      '--ignored=traditional',
    ]);
    const ignoredWalkCounter = { count: 0, exceeded: false };
    if (statusRes.ok && statusRes.stdout) {
      const entries = parsePorcelainZ(statusRes.stdout);
      for (const entry of entries) {
        const cleanedRaw = entry.rawPath.replace(/\/+$/u, '');
        const rel =
          normalizeSafeRelativePath(cleanedRaw, workspaceAbs) ?? cleanedRaw;
        const absFile = path.resolve(workspaceAbs, rel);
        if (entry.ignored) {
          const baseName = path.posix.basename(rel);
          if (baseName === '.git') {
            continue;
          }
          const fp = await fingerprintFileForReadOnlyCheck(absFile, true);
          walkFingerprints.set(rel, `ignored:${fp}`);
          // Collapse `node_modules/` to its top-level directory fingerprint instead of recursing.
          if (baseName !== 'node_modules' && fp.startsWith('dir:')) {
            await walkDirectoryFingerprints(
              absFile,
              rel,
              walkFingerprints,
              MAX_READONLY_IGNORED_WALK_ENTRIES,
              ignoredWalkCounter,
            );
          }
          continue;
        }
        const contentFp =
          entry.kind === 'deleted'
            ? 'deleted'
            : await fingerprintFileForReadOnlyCheck(absFile, true);
        gitStatusFingerprints.set(
          rel,
          `${entry.kind}:${entry.untracked ? 'u' : 't'}:${contentFp}`,
        );
      }
    }
    return {
      isGit: true,
      gitStatusFingerprints,
      walkFingerprints,
      walkComplete: !ignoredWalkCounter.exceeded,
    };
  }

  // Bounded deterministic snapshot for non-Git directories; retain partial fingerprints on overflow
  // instead of discarding them so mutations in walked files are still caught.
  const counter = { count: 0, exceeded: false };
  await walkDirectoryFingerprints(
    workspaceAbs,
    '',
    walkFingerprints,
    MAX_READONLY_NONGIT_WALK_ENTRIES,
    counter,
  );
  return {
    isGit: false,
    gitStatusFingerprints,
    walkFingerprints,
    walkComplete: !counter.exceeded,
  };
}

function diffReadOnlyWorkspaceSnapshots(
  workspaceAbs: string,
  before: ReadOnlyWorkspaceSnapshot,
  after: ReadOnlyWorkspaceSnapshot,
  fallbackDiffFiles: readonly SynthesizedDiffFile[],
): readonly string[] {
  const changed = new Set<string>();

  // 1. Always perform FULL bidirectional comparison on Git HEAD + tracked/untracked/deleted entries,
  //    completely independent of any ignored-directory walk overflow.
  if (before.isGit && after.isGit) {
    for (const [key, val] of after.gitStatusFingerprints.entries()) {
      if (before.gitStatusFingerprints.get(key) !== val) {
        changed.add(key === '\0HEAD' ? 'HEAD' : key);
      }
    }
    for (const key of before.gitStatusFingerprints.keys()) {
      if (!after.gitStatusFingerprints.has(key)) {
        changed.add(key === '\0HEAD' ? 'HEAD' : key);
      }
    }
  }

  // 2. Compare walked entries (git-ignored files/dirs or non-Git directory trees).
  if (before.walkComplete && after.walkComplete) {
    for (const [key, val] of after.walkFingerprints.entries()) {
      if (before.walkFingerprints.get(key) !== val) {
        changed.add(key);
      }
    }
    for (const key of before.walkFingerprints.keys()) {
      if (!after.walkFingerprints.has(key)) {
        changed.add(key);
      }
    }
  } else {
    // Partial walk fallback (oversized ignored/non-Git tree): detect any modification of
    // common entries AND any deletion of previously fingerprinted entries from disk.
    for (const [key, beforeVal] of before.walkFingerprints.entries()) {
      const afterVal = after.walkFingerprints.get(key);
      if (afterVal !== undefined) {
        if (afterVal !== beforeVal) {
          changed.add(key);
        }
      } else if (!existsSync(path.resolve(workspaceAbs, key))) {
        changed.add(key);
      }
    }
  }

  if (before.isGit && before.gitStatusFingerprints.size <= 1) {
    for (const file of fallbackDiffFiles) {
      changed.add(file.relativePath);
    }
  }
  return [...changed].sort((a, b) => a.localeCompare(b, 'en'));
}

function workspacesOverlap(aNorm: string, bNorm: string): boolean {
  if (aNorm === bNorm) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const aPrefix = aNorm.endsWith(sep) ? aNorm : `${aNorm}${sep}`;
  const bPrefix = bNorm.endsWith(sep) ? bNorm : `${bNorm}${sep}`;
  return bNorm.startsWith(aPrefix) || aNorm.startsWith(bPrefix);
}

interface ToolOutputBufferState {
  pendingText: string;
  emittedBytes: number;
  exhausted: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Throttles and truncates noisy `tool.output` event streams per `toolCallId` while
 * redacting secrets and ensuring tail chunks are always flushed on tool/turn completion.
 */
class ToolOutputThrottler {
  private readonly states = new Map<string, ToolOutputBufferState>();

  constructor(
    private readonly emit: (event: AdapterStreamEvent) => void,
    private readonly options: {
      readonly throttleMs: number;
      readonly maxBytesPerEvent: number;
      readonly maxBytesPerTool: number;
      readonly workspaceDir: string;
      readonly dataDir?: string;
      readonly extraSecrets: readonly string[];
    },
  ) {}

  push(toolCallId: string, chunk: string, alreadyTruncated?: boolean): void {
    let state = this.states.get(toolCallId);
    if (!state) {
      state = { pendingText: '', emittedBytes: 0, exhausted: false };
      this.states.set(toolCallId, state);
    }
    if (state.exhausted) return;

    // Accumulate raw chunks and redact the concatenated buffer in `flushTool()` so secrets or
    // host paths split across adjacent chunks are always caught (#355 #3).
    state.pendingText += chunk;

    if (
      this.options.throttleMs <= 0 ||
      Buffer.byteLength(state.pendingText, 'utf8') >=
        this.options.maxBytesPerEvent ||
      alreadyTruncated
    ) {
      this.flushTool(toolCallId, alreadyTruncated);
      return;
    }

    if (state.timer === undefined) {
      state.timer = setTimeout(() => {
        this.flushTool(toolCallId, false);
      }, this.options.throttleMs);
      state.timer.unref?.();
    }
  }

  flushTool(toolCallId: string, markTruncated = false): void {
    const state = this.states.get(toolCallId);
    if (!state) return;
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (!state.pendingText || state.exhausted) {
      state.pendingText = '';
      return;
    }

    const remainingToolBudget = Math.max(
      0,
      this.options.maxBytesPerTool - state.emittedBytes,
    );
    const eventCap = Math.min(
      this.options.maxBytesPerEvent,
      remainingToolBudget,
    );
    const raw = state.pendingText;
    state.pendingText = '';

    if (eventCap <= 0) {
      state.exhausted = true;
      return;
    }

    const preBounded = truncateUtf8Bytes(raw, eventCap * 2);
    const redacted = redactWorkerText(preBounded.text, {
      workspaceDir: this.options.workspaceDir,
      dataDir: this.options.dataDir,
      extraSecrets: this.options.extraSecrets,
    });
    const capped = truncateUtf8Bytes(redacted, eventCap);
    state.emittedBytes += Buffer.byteLength(capped.text, 'utf8');
    const hitToolCap = state.emittedBytes >= this.options.maxBytesPerTool;
    if (hitToolCap) {
      state.exhausted = true;
    }
    const truncated = Boolean(
      markTruncated || preBounded.truncated || capped.truncated || hitToolCap,
    );

    this.emit({
      type: 'tool.output',
      toolCallId,
      chunk: truncated
        ? `${capped.text}${capped.text.endsWith('\n') ? '' : '\n'}[output truncated]`
        : capped.text,
      ...(truncated ? { truncated: true } : {}),
    });
  }

  flushAll(): void {
    for (const toolCallId of [...this.states.keys()]) {
      this.flushTool(toolCallId, false);
    }
  }

  dispose(): void {
    for (const state of this.states.values()) {
      if (state.timer !== undefined) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
    }
    this.states.clear();
  }
}

function safeEmitStream(
  hooks: WorkerDriverHooks,
  event: AdapterStreamEvent,
): void {
  try {
    hooks.onStreamEvent?.(event);
  } catch {
    // Isolate observer exceptions.
  }
}

function safeEmitSchedule(
  hooks: WorkerDriverHooks,
  event: CoreScheduleEvent,
): void {
  try {
    hooks.onScheduleEvent?.(event);
  } catch {
    // Isolate observer exceptions.
  }
}

interface ActiveExternalTurn {
  readonly cancel: (
    reason?: string,
  ) => Promise<{ readonly confirmed: boolean }>;
}

/**
 * Unified `ExternalAgentWorkerDriver` (`kind: 'external'`):
 * - Dispatches external worker targets cleanly to registered `ExternalAgentAdapter` instances
 *   (`acp:agy`, `acp:gemini`, `acp:opencode`, `native:codex-app-server`, `native:claude-sdk`).
 * - Enforces `wrapPermissionGate(effectiveAccess, hooks)` (read-only hard deny + single-source approval).
 * - Coordinates `waitingSlotPolicy` (`suspendForWaiting` / `resumeFromWaiting`) around human approval pauses.
 * - Throttles & truncates noisy `tool.output` payloads and sanitizes all `diff.updated` paths/secrets.
 * - Synthesizes sanitized fallback worktree `git diff` when a writable turn completes without emitting diffs.
 * - Propagates adapter `rate_limited` events to `WorkerConcurrencyScheduler.recordRateLimit(...)`.
 * - Releases driver-owned `SlotLease` ONLY after confirmed turn/process exit!
 */
export class ExternalAgentWorkerDriver implements WorkerDriver {
  readonly kind = 'external' as const;
  readonly waitingSlotPolicy: WaitingSlotPolicy = 'release-llm-keep-process';
  readonly processOwnership: ProcessOwnership = 'per-session';

  private readonly deps: ExternalAgentWorkerDriverDeps;
  private readonly activeTurns = new Map<string, ActiveExternalTurn>();
  private readonly activeWritableWorkspaces = new Map<string, number>();
  private readonly workspaceWriteSeq = new Map<string, number>();
  private disposed = false;

  constructor(deps: ExternalAgentWorkerDriverDeps) {
    this.deps = deps;
  }

  private getOverlappingWriteSeqSum(workspaceNorm: string): number {
    let total = 0;
    for (const [ws, seq] of this.workspaceWriteSeq.entries()) {
      if (workspacesOverlap(ws, workspaceNorm)) {
        total += seq;
      }
    }
    return total;
  }

  private hasConcurrentAuthorizedWriter(workspaceNorm: string): boolean {
    for (const [ws, count] of this.activeWritableWorkspaces.entries()) {
      if (count > 0 && workspacesOverlap(ws, workspaceNorm)) {
        return true;
      }
    }
    const snap = this.deps.scheduler?.getOccupancySnapshot();
    if (snap) {
      for (const bucket of snap.buckets) {
        if (bucket.active <= 0 || !bucket.bucketKey.startsWith('workspace:')) {
          continue;
        }
        const bucketWs = bucket.bucketKey.slice('workspace:'.length);
        if (workspacesOverlap(bucketWs, workspaceNorm)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Defense-in-depth permission gate wrapper:
   * - Hard-denies mutating tools under `access === 'read'`.
   * - Tracks concurrent approvals (`pendingPermissionsCount`) so `waitingSlotPolicy` suspends
   *   on `0 -> 1`, resumes atomically before returning `'allow-once'` OR on `1 -> 0`, and
   *   resumes reliably after per-request timeouts (gated strictly on `!turnSignal?.aborted`) (#347 #3).
   * - Enforces fail-closed `'deny'` on cancel, abort, or hook exceptions, and NEVER escalates beyond `'allow-once'`.
   */
  wrapPermissionGate(
    effectiveAccess: WorkerAccessMode,
    hooks: WorkerDriverHooks,
    options?: {
      readonly lease?: SlotLease;
      readonly turnSignal?: AbortSignal;
      readonly workspaceDir?: string;
      readonly dataDir?: string;
      readonly extraSecrets?: readonly string[];
    },
  ): WorkerDriverHooks['requestPermission'] {
    const lease = options?.lease;
    const turnSignal = options?.turnSignal;
    let pendingCount = 0;
    let suspendedByGate = false;
    let resumeInFlight: Promise<void> | undefined;

    const redactPermissionField = (value: string): string =>
      redactWorkerText(value, {
        workspaceDir: options?.workspaceDir,
        dataDir: options?.dataDir ?? this.deps.dataDir,
        extraSecrets: options?.extraSecrets ?? this.deps.extraSecrets?.() ?? [],
      });

    const ensureLeaseResumed = async (): Promise<boolean> => {
      if (!lease || lease.released || !lease.suspended) {
        suspendedByGate = false;
        return true;
      }
      if (!suspendedByGate) {
        return true;
      }
      if (turnSignal?.aborted) {
        return false;
      }
      if (!resumeInFlight) {
        const current = lease
          .resumeFromWaiting(turnSignal)
          .then(() => {
            suspendedByGate = false;
          })
          .finally(() => {
            if (resumeInFlight === current) {
              resumeInFlight = undefined;
            }
          });
        resumeInFlight = current;
      }
      try {
        await resumeInFlight;
        return !turnSignal?.aborted && !lease.suspended;
      } catch {
        return false;
      }
    };

    return async (
      request: WorkerPermissionRequest,
      signal?: AbortSignal,
    ): Promise<PermissionReply> => {
      if (turnSignal?.aborted || signal?.aborted) {
        return 'deny';
      }

      const normalizedAction =
        request.action.trim() || request.toolName.trim() || 'tool';
      if (
        effectiveAccess === 'read' &&
        isMutatingToolRequest(request.toolName, undefined, normalizedAction)
      ) {
        return 'deny';
      }

      pendingCount += 1;
      if (
        pendingCount === 1 &&
        lease &&
        !lease.released &&
        !lease.suspended &&
        !turnSignal?.aborted
      ) {
        lease.suspendForWaiting();
        suspendedByGate = true;
      }

      let decision: PermissionReply = 'deny';
      try {
        const sanitizedRequest: WorkerPermissionRequest = {
          ...request,
          toolName: redactPermissionField(request.toolName),
          action: redactPermissionField(normalizedAction),
          target: redactPermissionField(request.target),
          ...(request.reason !== undefined
            ? { reason: redactPermissionField(request.reason) }
            : {}),
          ...(request.items !== undefined
            ? {
                items: request.items.map((item) => redactPermissionField(item)),
              }
            : {}),
        };
        const rawDecision = await hooks.requestPermission(
          sanitizedRequest,
          signal ?? turnSignal,
        );
        if (!turnSignal?.aborted && !signal?.aborted) {
          decision = rawDecision === 'allow-once' ? 'allow-once' : 'deny';
        }
      } catch {
        decision = 'deny';
      } finally {
        pendingCount = Math.max(0, pendingCount - 1);
      }

      // Resume before returning `'allow-once'` (even if another approval is still pending)
      // OR once all pending approvals finish (`pendingCount === 0`), gated strictly on `!turnSignal?.aborted`
      // so per-request timeouts never strand the lease suspended (#347 #3).
      if (
        suspendedByGate &&
        lease &&
        !lease.released &&
        !turnSignal?.aborted &&
        (decision === 'allow-once' || pendingCount === 0)
      ) {
        const resumed = await ensureLeaseResumed();
        if (!resumed) {
          return 'deny';
        }
      }

      if (turnSignal?.aborted || signal?.aborted) {
        return 'deny';
      }

      return decision;
    };
  }

  private resolveRateLimitBucketKey(
    target: ExternalWorkerTargetSpec,
    allowedBuckets: readonly string[],
    bucketHint?: string,
  ): string {
    const trimmedHint = bucketHint?.trim();
    if (trimmedHint) {
      const normalizedHint = trimmedHint.startsWith('provider:')
        ? `provider:${normalizeProviderAuthLimitKey(trimmedHint.slice('provider:'.length))}`
        : trimmedHint.startsWith('model:')
          ? `model:${normalizeModelLimitKey(trimmedHint.slice('model:'.length))}`
          : trimmedHint;
      const dim = parseBucketDimension(normalizedHint);
      if (
        dim !== 'global' &&
        dim !== 'workspace' &&
        dim !== 'external-pool' &&
        allowedBuckets.includes(normalizedHint)
      ) {
        return normalizedHint;
      }
    }
    const providerId = target.model?.providerId
      ? normalizeWorkerProviderId(target.model.providerId)
      : inferExternalProviderKey(target.backendId);
    return `provider:${providerId}:${target.authMode}`;
  }

  async startTurn(
    rawRequest: WorkerTurnRequest | ExternalDriverTurnRequest,
    hooks: WorkerDriverHooks,
  ): Promise<WorkerRunHandle> {
    const request = rawRequest as ExternalDriverTurnRequest;
    if (this.disposed) {
      throw new HttpError(
        503,
        'DRIVER_DISPOSED',
        'ExternalAgentWorkerDriver has been disposed and cannot accept new turns.',
      );
    }
    if (request.target.kind !== 'external') {
      throw new HttpError(
        400,
        'INVALID_DRIVER_TARGET',
        `ExternalAgentWorkerDriver cannot execute target kind "${request.target.kind}".`,
      );
    }
    if (request.signal?.aborted) {
      throw new HttpError(
        499,
        'TURN_ABORTED',
        `External worker turn "${request.runId}" was aborted before start.`,
      );
    }
    if (this.activeTurns.has(request.runId)) {
      throw new HttpError(
        409,
        'DUPLICATE_RUN_ID',
        `External worker runId "${request.runId}" is already active.`,
      );
    }

    const adapter = this.deps.getAdapter(request.target.backendId);
    if (!adapter) {
      throw new HttpError(
        503,
        'EXTERNAL_ADAPTER_UNAVAILABLE',
        `External worker adapter "${request.target.backendId}" is not registered (fail-closed).`,
      );
    }

    const effectiveAccess = resolveEffectiveAccess(
      request.access,
      request.target.access,
    );
    const effectiveTarget: ExternalWorkerTargetSpec =
      effectiveAccess === 'read'
        ? {
            ...request.target,
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          }
        : request.target;

    // Fast-fail Claude consumer OAuth compliance BEFORE acquiring any concurrency slot.
    if (
      isClaudeBackendId(effectiveTarget.backendId) &&
      effectiveTarget.authMode === 'local-cli-session'
    ) {
      assertClaudeCompliance(
        effectiveTarget.backendId,
        effectiveTarget.authMode,
        resolveEffectiveProcessEnv(),
      );
    }

    const shouldAcquireLease =
      !request.lease &&
      Boolean(this.deps.scheduler) &&
      (request.acquireLease === true || this.deps.manageConcurrency === true);

    const isIsolatedWorktree =
      request.isIsolatedGitWorktree ??
      this.deps.isManagedWorktree?.(request.workspaceDir) ??
      false;

    let ownedLease: SlotLease | undefined;
    if (shouldAcquireLease && this.deps.scheduler) {
      const acq = this.deps.scheduler.tryAcquireOrEnqueue({
        runId: request.runId,
        profileId: request.profileId,
        target: effectiveTarget,
        access: effectiveAccess,
        workspaceDir: request.workspaceDir,
        isIsolatedGitWorktree: isIsolatedWorktree,
        priority: request.priority,
        waitingSlotPolicy: adapter.waitingSlotPolicy,
        signal: request.signal,
        onScheduleEvent: hooks.onScheduleEvent,
      });
      ownedLease = acq.acquired ? acq.lease : await acq.wait;
    }

    const activeLease = ownedLease ?? request.lease;
    const allowedRateLimitBuckets =
      activeLease?.buckets ??
      computeRequiredConcurrencyBuckets({
        profileId: request.profileId,
        target: effectiveTarget,
        access: effectiveAccess,
        workspaceDir: request.workspaceDir,
        isIsolatedGitWorktree: isIsolatedWorktree,
      });
    const turnAbort = new AbortController();
    const workspaceAbs = path.resolve(request.workspaceDir);
    const workspaceNorm = normalizeWorkspaceLockKey(workspaceAbs);
    const dataDir = this.deps.dataDir;
    const extraSecrets = this.deps.extraSecrets?.() ?? [];
    const redactText = (raw: string): string =>
      redactWorkerText(raw, {
        workspaceDir: workspaceAbs,
        dataDir,
        extraSecrets,
      });

    // Track active writable turns on this workspace so concurrent authorized writers on a
    // shared non-isolated workspace do not cause false-positive `READ_ONLY_VIOLATION` on a
    // concurrent read-only turn.
    let releaseWritableWorkspaceTracking: (() => void) | undefined;
    if (effectiveAccess === 'read-write') {
      this.activeWritableWorkspaces.set(
        workspaceNorm,
        (this.activeWritableWorkspaces.get(workspaceNorm) ?? 0) + 1,
      );
      this.workspaceWriteSeq.set(
        workspaceNorm,
        (this.workspaceWriteSeq.get(workspaceNorm) ?? 0) + 1,
      );
      let releasedTracking = false;
      releaseWritableWorkspaceTracking = () => {
        if (releasedTracking) return;
        releasedTracking = true;
        const nextCount = Math.max(
          0,
          (this.activeWritableWorkspaces.get(workspaceNorm) ?? 1) - 1,
        );
        if (nextCount === 0) {
          this.activeWritableWorkspaces.delete(workspaceNorm);
        } else {
          this.activeWritableWorkspaces.set(workspaceNorm, nextCount);
        }
        this.workspaceWriteSeq.set(
          workspaceNorm,
          (this.workspaceWriteSeq.get(workspaceNorm) ?? 0) + 1,
        );
      };
    }

    const preWriteSeqSum =
      effectiveAccess === 'read'
        ? this.getOverlappingWriteSeqSum(workspaceNorm)
        : 0;
    const hadConcurrentWriterAtStart =
      effectiveAccess === 'read'
        ? this.hasConcurrentAuthorizedWriter(workspaceNorm)
        : false;

    // Capture pre-run workspace state for read-only turns so any file mutation produced
    // during the turn is caught and failed with `READ_ONLY_VIOLATION` (WP-A2).
    const preReadOnlySnapshot =
      effectiveAccess === 'read'
        ? await captureReadOnlyWorkspaceSnapshot(workspaceAbs)
        : undefined;

    let emittedExplicitDiff = false;
    let adapterDeferredTurnFinished: Extract<
      AdapterStreamEvent,
      { readonly type: 'turn.finished' }
    > | null = null;
    let exitConfirmed = false;
    let leaseReleased = false;

    const releaseOwnedLeaseIfConfirmed = () => {
      if (!ownedLease || leaseReleased || !exitConfirmed) return;
      leaseReleased = true;
      ownedLease.release();
    };

    const throttler = new ToolOutputThrottler(
      (ev) => safeEmitStream(hooks, ev),
      {
        throttleMs:
          this.deps.toolOutputThrottleMs ?? DEFAULT_TOOL_OUTPUT_THROTTLE_MS,
        maxBytesPerEvent:
          this.deps.maxToolOutputBytesPerEvent ??
          DEFAULT_MAX_TOOL_OUTPUT_BYTES_PER_EVENT,
        maxBytesPerTool:
          this.deps.maxToolOutputBytesPerTool ??
          DEFAULT_MAX_TOOL_OUTPUT_BYTES_PER_TOOL,
        workspaceDir: workspaceAbs,
        dataDir,
        extraSecrets,
      },
    );

    const wrappedPermission = this.wrapPermissionGate(effectiveAccess, hooks, {
      lease: activeLease,
      turnSignal: turnAbort.signal,
      workspaceDir: workspaceAbs,
      dataDir,
      extraSecrets,
    });

    const adapterHooks: WorkerDriverHooks = {
      requestPermission: wrappedPermission,
      onScheduleEvent: hooks.onScheduleEvent,
      onStreamEvent: (event: AdapterStreamEvent) => {
        if (event.type === 'text.delta' || event.type === 'thinking.delta') {
          safeEmitStream(hooks, {
            ...event,
            text: redactText(event.text),
          });
          return;
        }
        if (event.type === 'tool.started') {
          safeEmitStream(hooks, {
            ...event,
            ...(event.inputSummary !== undefined
              ? { inputSummary: redactText(event.inputSummary) }
              : {}),
          });
          return;
        }
        if (event.type === 'tool.output') {
          throttler.push(event.toolCallId, event.chunk, event.truncated);
          return;
        }
        if (event.type === 'tool.finished') {
          throttler.flushTool(event.toolCallId, false);
          safeEmitStream(hooks, {
            ...event,
            ...(event.outputSummary !== undefined
              ? { outputSummary: redactText(event.outputSummary) }
              : {}),
          });
          return;
        }
        if (event.type === 'diff.updated') {
          const sanitizedFiles: SynthesizedDiffFile[] = [];
          for (const file of event.files) {
            const safeRel = normalizeSafeRelativePath(
              file.relativePath,
              workspaceAbs,
            );
            if (!safeRel) continue;
            const redactedDiff =
              file.diff !== undefined
                ? truncateUtf8Bytes(
                    redactText(file.diff),
                    this.deps.maxDiffBytesPerFile ??
                      DEFAULT_MAX_DIFF_BYTES_PER_FILE,
                  ).text
                : undefined;
            sanitizedFiles.push({
              relativePath: safeRel,
              kind: file.kind,
              ...(redactedDiff !== undefined ? { diff: redactedDiff } : {}),
            });
          }
          if (sanitizedFiles.length > 0) {
            emittedExplicitDiff = true;
            safeEmitStream(hooks, {
              type: 'diff.updated',
              files: sanitizedFiles,
            });
          }
          return;
        }
        if (event.type === 'rate_limited') {
          const bucketKey = this.resolveRateLimitBucketKey(
            effectiveTarget,
            allowedRateLimitBuckets,
            event.bucketHint,
          );
          if (shouldAcquireLease || !hooks.onStreamEvent) {
            this.deps.scheduler?.recordRateLimit(
              bucketKey,
              event.retryAfterMs !== undefined
                ? { retryAfterMs: event.retryAfterMs }
                : undefined,
            );
          }
          safeEmitStream(hooks, {
            ...event,
            bucketHint: bucketKey,
            ...(event.message ? { message: redactText(event.message) } : {}),
          });
          return;
        }
        if (event.type === 'turn.finished') {
          // Hold `turn.finished` until fallback git diff / read-only check has completed first.
          throttler.flushAll();
          adapterDeferredTurnFinished = {
            ...event,
            ...(event.text !== undefined
              ? { text: redactText(event.text) }
              : {}),
            ...(event.error !== undefined
              ? { error: redactText(event.error) }
              : {}),
          };
          return;
        }
        safeEmitStream(hooks, event);
      },
    };

    const profile = this.deps.resolveProfile?.(request.profileId);
    const mergedMetadata: Record<string, string> = {
      ...(request.metadata ?? {}),
    };
    if (
      profile?.budgetCapUsdPerTask !== undefined &&
      !mergedMetadata.budgetCapUsd
    ) {
      mergedMetadata.budgetCapUsd = String(profile.budgetCapUsdPerTask);
    }

    const adapterRequest: ExternalTurnRequest = {
      runId: request.runId,
      profileId: request.profileId,
      prompt: request.prompt,
      workspaceDir: workspaceAbs,
      access: effectiveAccess,
      target: effectiveTarget,
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.title ? { title: request.title } : {}),
      signal: request.signal,
      ...(Object.keys(mergedMetadata).length > 0
        ? { metadata: mergedMetadata }
        : {}),
    };

    let adapterHandle: WorkerRunHandle;
    try {
      adapterHandle = await adapter.startTurn(adapterRequest, adapterHooks);
    } catch (error) {
      releaseWritableWorkspaceTracking?.();
      throttler.dispose();
      // Start failed before a live process could continue; release owned lease immediately.
      if (ownedLease && !leaseReleased) {
        leaseReleased = true;
        ownedLease.release();
      }
      throw error;
    }

    let cancelRequested = false;

    const done = (async (): Promise<WorkerRunResult> => {
      try {
        const rawResult = await adapterHandle.done;
        throttler.flushAll();

        let finalResult: WorkerRunResult = {
          ...rawResult,
          ...(rawResult.text !== undefined
            ? { text: redactText(rawResult.text) }
            : {}),
          ...(rawResult.error !== undefined
            ? { error: redactText(rawResult.error) }
            : {}),
        };

        // Post-run read-only integrity check (WP-A2): verify via `synthesizeFallbackWorktreeDiff()`
        // and pre/post workspace snapshot that a read-only turn produced ZERO file mutations.
        // If an authorized concurrent writer overlapped on the same shared workspace, only attribute
        // explicit `diff.updated` events emitted by THIS turn to avoid false positives.
        if (effectiveAccess === 'read' && preReadOnlySnapshot) {
          const concurrentWriterObserved =
            hadConcurrentWriterAtStart ||
            this.hasConcurrentAuthorizedWriter(workspaceNorm) ||
            this.getOverlappingWriteSeqSum(workspaceNorm) !== preWriteSeqSum;
          let changedPaths: readonly string[] = [];
          if (!concurrentWriterObserved) {
            const [fallbackDiffFiles, postSnapshot] = await Promise.all([
              synthesizeFallbackWorktreeDiff({
                workspaceDir: workspaceAbs,
                dataDir,
                maxFiles: this.deps.maxDiffFiles,
                maxBytesPerFile: this.deps.maxDiffBytesPerFile,
                maxTotalBytes: this.deps.maxTotalDiffBytes,
                maxSourceFileBytes: this.deps.maxSourceFileBytesForDiff,
                extraSecrets,
              }),
              captureReadOnlyWorkspaceSnapshot(workspaceAbs),
            ]);
            changedPaths = diffReadOnlyWorkspaceSnapshots(
              workspaceAbs,
              preReadOnlySnapshot,
              postSnapshot,
              fallbackDiffFiles,
            );
          }
          if (changedPaths.length > 0 || emittedExplicitDiff) {
            const summaryPaths =
              changedPaths.length > 0
                ? changedPaths.slice(0, 8).join(', ')
                : 'workspace diff emitted';
            const baseViolation = redactText(
              `READ_ONLY_VIOLATION: Read-only external worker modified workspace files (${summaryPaths}).`,
            );
            const violationError = finalResult.error?.includes(
              'UNCONFIRMED_PROCESS_EXIT',
            )
              ? `UNCONFIRMED_PROCESS_EXIT: ${baseViolation}`
              : baseViolation;
            finalResult = {
              ...finalResult,
              status: 'failed',
              errorCode: 'READ_ONLY_VIOLATION',
              error: violationError,
            };
            adapterDeferredTurnFinished = {
              type: 'turn.finished',
              status: 'failed',
              ...(finalResult.text ? { text: finalResult.text } : {}),
              error: violationError,
            };
          }
        }

        // Synthesize fallback worktree `git diff` on completed writable turns when the adapter
        // produced filesystem writes without emitting explicit `diff.updated` events.
        if (
          finalResult.status === 'completed' &&
          effectiveAccess === 'read-write' &&
          !emittedExplicitDiff
        ) {
          const fallbackFiles = await synthesizeFallbackWorktreeDiff({
            workspaceDir: workspaceAbs,
            dataDir,
            maxFiles: this.deps.maxDiffFiles,
            maxBytesPerFile: this.deps.maxDiffBytesPerFile,
            maxTotalBytes: this.deps.maxTotalDiffBytes,
            maxSourceFileBytes: this.deps.maxSourceFileBytesForDiff,
            extraSecrets,
          });
          if (fallbackFiles.length > 0) {
            safeEmitStream(hooks, {
              type: 'diff.updated',
              files: fallbackFiles,
            });
          }
        }

        if (adapterDeferredTurnFinished) {
          safeEmitStream(hooks, adapterDeferredTurnFinished);
        } else {
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: finalResult.status,
            ...(finalResult.text ? { text: finalResult.text } : {}),
            ...(finalResult.error ? { error: finalResult.error } : {}),
          });
        }

        // Strict invariant (#347 #1 & #355 #5): NEVER mark `exitConfirmed = true` inside `done`
        // when `cancelRequested` is true OR when the adapter explicitly signaled unconfirmed exit —
        // retain `ownedLease` & `activeTurns` until `cancel()`/`dispose()` confirms exit!
        const hasUnconfirmedExit =
          finalResult.status === 'failed' &&
          Boolean(finalResult.error?.includes('UNCONFIRMED_PROCESS_EXIT'));
        if (!cancelRequested && !hasUnconfirmedExit) {
          exitConfirmed = true;
        }
        return finalResult;
      } finally {
        releaseWritableWorkspaceTracking?.();
        throttler.dispose();
        releaseOwnedLeaseIfConfirmed();
        if (exitConfirmed) {
          this.activeTurns.delete(request.runId);
        }
      }
    })();

    const cancel = async (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      cancelRequested = true;
      if (!turnAbort.signal.aborted) {
        turnAbort.abort(new Error(reason ?? 'cancelled'));
      }
      safeEmitSchedule(hooks, {
        type: 'run.cancelling',
        runId: request.runId,
        ...(reason ? { reason } : {}),
      });

      const res = await adapterHandle.cancel(reason);
      if (res.confirmed) {
        exitConfirmed = true;
        await done.catch(() => undefined);
        releaseOwnedLeaseIfConfirmed();
        this.activeTurns.delete(request.runId);
      }
      // When `res.confirmed === false`: keep `exitConfirmed = false`, keep `ownedLease` HELD,
      // and retain `request.runId` in `this.activeTurns` so retry `cancel()` / `dispose()` can confirm!

      safeEmitSchedule(hooks, {
        type: 'run.aborted',
        runId: request.runId,
        confirmed: res.confirmed,
        ...(reason ? { reason } : {}),
      });
      return res;
    };

    const onRequestSignalAbort = () => {
      void cancel('signal_aborted');
    };
    request.signal?.addEventListener('abort', onRequestSignalAbort, {
      once: true,
    });
    // Re-check abort immediately after `adapter.startTurn()` + listener registration (#355 #4).
    if (request.signal?.aborted) {
      void cancel('signal_aborted');
    }
    void done.finally(() => {
      request.signal?.removeEventListener('abort', onRequestSignalAbort);
    });

    this.activeTurns.set(request.runId, { cancel });

    const adapterTerminateTree =
      adapterHandle.terminateTree?.bind(adapterHandle);
    return {
      runId: request.runId,
      get sessionId() {
        return adapterHandle.sessionId;
      },
      ...(adapterHandle.pid !== undefined ? { pid: adapterHandle.pid } : {}),
      done,
      cancel,
      ...(adapterTerminateTree
        ? {
            terminateTree: (reason?: string) => adapterTerminateTree(reason),
          }
        : {}),
    };
  }

  async dispose(reason = 'external_driver_disposed'): Promise<void> {
    this.disposed = true;
    const entries = [...this.activeTurns.entries()];
    await Promise.allSettled(
      entries.map(async ([runId, entry]) => {
        const res = await entry.cancel(reason);
        if (res.confirmed) {
          this.activeTurns.delete(runId);
        }
      }),
    );
  }
}
