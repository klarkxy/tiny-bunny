import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeIsolatedDataDir,
  canonicalizePathWithExistingAncestor,
  isSameOrSubpath,
} from '../data-dir.js';
import { writeJsonAtomic } from '../fs/atomic-write.js';
import { HttpError } from '../server/validation.js';

export type ManagedWorkspaceKind = 'inherit' | 'share';
export type ManagedWorkspaceLifecycle = 'active' | 'retained' | 'cleaned';

export interface GitWorkspaceInfo {
  readonly isGit: boolean;
  readonly repoRoot?: string;
  readonly headRevision?: string;
  readonly branch?: string;
}

export interface CreatedWorktreeWorkspace {
  readonly kind: 'share';
  readonly lifecycle: 'active';
  readonly path: string;
  readonly repoRoot: string;
  readonly baseRevision: string;
  readonly branch: string;
}

export interface WorkspaceSafetyStatus {
  readonly exists: boolean;
  readonly dirty: boolean;
  readonly unmergedCommits: number;
  readonly inspectionFailed?: boolean;
  readonly retainReason?: string;
  readonly canCleanup: boolean;
}

export interface CleanupWorktreeResult {
  readonly removed: boolean;
  readonly lifecycle: ManagedWorkspaceLifecycle;
}

export interface PruneWorktreesResult {
  readonly pruned: boolean;
  readonly managedDirs: readonly string[];
}

export interface WorkspaceManagerOptions {
  /**
   * Isolated Core dataDir; worktrees default to a sibling outside dataDir
   * (`<parent of dataDir>/<basename(dataDir)>-worktrees`) so worker cwds never share a tree with `ipc.json`.
   */
  readonly dataDir: string;
  /** Optional explicit override for worktree base directory (still checked against forbidden paths and dataDir). */
  readonly worktreeBaseRoot?: string;
  /** Optional source repository roots that managed worktrees must never be placed inside. */
  readonly excludedRepoRoots?: readonly string[];
  /** Optional suffix generator used on name/branch collisions (defaults to 6 random hex chars). */
  readonly generateSuffix?: () => string;
}

const VALID_GIT_HEX_REV_PATTERN = /^[0-9a-f]{7,64}$/iu;
const MAX_WORKTREE_COLLISION_ATTEMPTS = 16;
const MANAGED_WORKTREE_BRANCH_PATTERN =
  /^worker\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/u;
const WORKTREE_META_DIRNAME = '.worktree-meta';
const LEGACY_WORKTREE_REGISTRY_FILENAME = '.worktrees-registry.json';

const GIT_REPO_SELECTION_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
] as const;

interface TrackedWorktreeRecord {
  readonly path: string;
  readonly repoRoot: string;
  readonly branch: string;
  readonly baseRevision: string;
  readonly createdAt: string;
}

interface LegacyWorktreeRegistryFile {
  readonly schemaVersion?: number;
  readonly worktrees?: readonly unknown[];
}

interface TrackedRecordLookup {
  readonly record?: TrackedWorktreeRecord;
  readonly metadataError?: string;
}

interface PorcelainWorktreeEntry {
  readonly worktreePath: string;
  readonly head?: string;
  readonly branch?: string;
  readonly detached: boolean;
  readonly prunable: boolean;
}

function normalizeAlreadyResolved(resolvedPath: string): string {
  const normalized = path.normalize(resolvedPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function normalizePathForCompare(rawPath: string): string {
  const canonical = canonicalizePathWithExistingAncestor(rawPath);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function pathsEqual(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

function isResolvedPathStrictlyInside(
  resolvedChild: string,
  resolvedParent: string,
): boolean {
  const child = normalizeAlreadyResolved(resolvedChild);
  const parent = normalizeAlreadyResolved(resolvedParent);
  if (child === parent) return false;
  const rel = path.relative(parent, child);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function pathExistsNoFollow(candidatePath: string): boolean {
  try {
    lstatSync(candidatePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return false;
    return true;
  }
}

function parseValidatedTrackedRecord(
  raw: unknown,
  expectedWorktreePath: string,
  options?: { readonly allowLegacyPathMatch?: boolean },
): TrackedWorktreeRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const parsed = raw as Partial<TrackedWorktreeRecord>;
  if (
    typeof parsed.path !== 'string' ||
    parsed.path.trim().length === 0 ||
    typeof parsed.repoRoot !== 'string' ||
    parsed.repoRoot.trim().length === 0 ||
    typeof parsed.branch !== 'string' ||
    !MANAGED_WORKTREE_BRANCH_PATTERN.test(parsed.branch.trim()) ||
    typeof parsed.baseRevision !== 'string' ||
    !VALID_GIT_HEX_REV_PATTERN.test(parsed.baseRevision.trim()) ||
    typeof parsed.createdAt !== 'string'
  ) {
    return undefined;
  }
  const pathMatches = options?.allowLegacyPathMatch
    ? pathsEqual(parsed.path, expectedWorktreePath)
    : normalizeAlreadyResolved(parsed.path) ===
      normalizeAlreadyResolved(expectedWorktreePath);
  if (!pathMatches) {
    return undefined;
  }
  return {
    path: expectedWorktreePath,
    repoRoot: canonicalizePathWithExistingAncestor(parsed.repoRoot),
    branch: parsed.branch.trim(),
    baseRevision: parsed.baseRevision.trim(),
    createdAt: parsed.createdAt,
  };
}

function worktreeMetaFilenameForPath(resolvedWorktreePath: string): string {
  const digest = createHash('sha256')
    .update(normalizeAlreadyResolved(resolvedWorktreePath))
    .digest('hex')
    .slice(0, 24);
  return `${digest}.json`;
}

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_REPO_SELECTION_ENV_KEYS) {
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

function assertValidGitBaseRevision(raw: string): string {
  const trimmed = raw.trim();
  if (!VALID_GIT_HEX_REV_PATTERN.test(trimmed)) {
    throw new HttpError(
      400,
      'INVALID_BASE_REVISION',
      `Invalid baseRevision "${raw}": expected a 7-64 character hexadecimal Git revision.`,
    );
  }
  return trimmed;
}

function assertManagedWorktreeBranch(raw: string): string {
  const trimmed = raw.trim();
  if (!MANAGED_WORKTREE_BRANCH_PATTERN.test(trimmed)) {
    throw new HttpError(
      400,
      'INVALID_WORKTREE_BRANCH',
      `Refusing to delete non-managed branch "${raw}": only managed "worker/<owner>/<label>" branches may be removed.`,
    );
  }
  return trimmed;
}

function runGit(
  cwd: string,
  args: readonly string[],
): {
  readonly ok: boolean;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
} {
  try {
    // WP-A3: Disable untrusted repo fsmonitor hooks on every git invocation.
    const stdout = execFileSync(
      'git',
      ['-c', 'core.fsmonitor=false', ...args],
      {
        cwd,
        env: buildSanitizedGitEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    return { ok: true, status: 0, stdout: stdout.trim(), stderr: '' };
  } catch (error) {
    const err = error as {
      status?: number | null;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      message?: string;
    };
    const stdout =
      typeof err.stdout === 'string'
        ? err.stdout.trim()
        : Buffer.isBuffer(err.stdout)
          ? err.stdout.toString('utf8').trim()
          : '';
    const stderr =
      typeof err.stderr === 'string'
        ? err.stderr.trim()
        : Buffer.isBuffer(err.stderr)
          ? err.stderr.toString('utf8').trim()
          : (err.message ?? 'git failed');
    return {
      ok: false,
      status: typeof err.status === 'number' ? err.status : null,
      stdout,
      stderr,
    };
  }
}

/**
 * Checks whether `refs/heads/<branch>` exists, strictly distinguishing confirmed absence
 * (`git show-ref --verify --quiet` exit code 1 with empty stderr) from Git execution/read errors.
 */
function checkGitBranchExists(
  repoRoot: string,
  branch: string,
): 'exists' | 'missing' {
  const res = runGit(repoRoot, [
    'show-ref',
    '--verify',
    '--quiet',
    `refs/heads/${branch}`,
  ]);
  if (res.ok) return 'exists';
  if (res.status === 1 && res.stderr.length === 0) return 'missing';
  throw new HttpError(
    500,
    'WORKTREE_INSPECT_FAILED',
    `Failed to verify Git branch "${branch}" in "${repoRoot}": ${res.stderr || `exit status ${String(res.status)}`}`,
  );
}

function listGitWorktreesPorcelain(repoRoot: string): {
  readonly ok: boolean;
  readonly entries: readonly PorcelainWorktreeEntry[];
  readonly stderr: string;
} {
  const res = runGit(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!res.ok) {
    return { ok: false, entries: [], stderr: res.stderr };
  }
  const entries: PorcelainWorktreeEntry[] = [];
  const blocks = res.stdout
    .split(/\r?\n\r?\n/u)
    .map((b) => b.trim())
    .filter(Boolean);
  for (const block of blocks) {
    let worktreePath: string | undefined;
    let head: string | undefined;
    let branch: string | undefined;
    let detached = false;
    let prunable = false;
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith('worktree ')) {
        worktreePath = canonicalizePathWithExistingAncestor(
          line.slice('worktree '.length).trim(),
        );
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.startsWith('refs/heads/')
          ? ref.slice('refs/heads/'.length)
          : ref;
      } else if (line === 'detached') {
        detached = true;
      } else if (line.startsWith('prunable')) {
        prunable = true;
      }
    }
    if (worktreePath) {
      entries.push({
        worktreePath,
        ...(head ? { head } : {}),
        ...(branch ? { branch } : {}),
        detached,
        prunable,
      });
    }
  }
  return { ok: true, entries, stderr: '' };
}

function assertNoPathTraversalToken(raw: string, field: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new HttpError(
      400,
      'INVALID_WORKSPACE_IDENTIFIER',
      `${field} must be a non-empty string without null bytes.`,
    );
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':')
  ) {
    throw new HttpError(
      400,
      'PATH_TRAVERSAL_REJECTED',
      `${field} "${raw}" contains forbidden path traversal or separator characters.`,
    );
  }
  return trimmed;
}

export function sanitizeSlug(raw: string, maxLen: number): string {
  const effectiveMax = Math.max(1, Math.floor(maxLen));
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^[-_]+|[-_]+$/gu, '')
    .slice(0, effectiveMax)
    .replace(/^[-_]+|[-_]+$/gu, '');
  if (!slug || !/^[a-z0-9]/u.test(slug)) {
    const trimmed = raw.trim();
    if (!trimmed) {
      return 'worker'.slice(0, effectiveMax);
    }
    const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 8);
    if (effectiveMax <= 2) {
      return hash.slice(0, effectiveMax);
    }
    return `w-${hash.slice(0, Math.min(8, effectiveMax - 2))}`;
  }
  return slug;
}

/**
 * Walks upward from `dirPath` to detect whether it resides inside any Git repository
 * working tree (directory or file `.git` marker). Returns the enclosing repository root
 * if found, or `undefined` otherwise.
 */
export function findEnclosingGitRepoRoot(dirPath: string): string | undefined {
  let current = canonicalizePathWithExistingAncestor(dirPath);
  for (;;) {
    if (existsSync(path.join(current, '.git'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/**
 * Computes the default managed worktree base root strictly OUTSIDE `safeDataDir`
 * (`<parent of dataDir>/<basename(dataDir)>-worktrees`) so external agent cwds do not
 * share a directory tree with `<dataDir>/ipc.json`.
 */
export function resolveDefaultWorktreeBaseRoot(safeDataDir: string): string {
  const parent = path.dirname(safeDataDir);
  const base = path.basename(safeDataDir);
  if (!base || parent === safeDataDir) {
    const digest = createHash('sha256')
      .update(normalizeAlreadyResolved(safeDataDir))
      .digest('hex')
      .slice(0, 12);
    return path.join(os.tmpdir(), `tiny-bunny-worktrees-${digest}`);
  }
  return path.join(parent, `${base}-worktrees`);
}

function hasPathTraversalSegments(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/u).some((segment) => segment === '..');
}

export function resolveSafeWorktreeBaseRoot(
  options: WorkspaceManagerOptions,
): string {
  const safeDataDir = assertSafeIsolatedDataDir(options.dataDir);
  const explicitOverride = options.worktreeBaseRoot?.trim();
  const defaultCandidate = resolveDefaultWorktreeBaseRoot(safeDataDir);
  const candidate = explicitOverride ? explicitOverride : defaultCandidate;
  if (candidate.includes('\0')) {
    throw new HttpError(
      400,
      'FORBIDDEN_WORKTREE_ROOT',
      'Worktree root path must not contain null bytes.',
    );
  }
  if (
    explicitOverride &&
    (!path.isAbsolute(explicitOverride) ||
      hasPathTraversalSegments(explicitOverride))
  ) {
    throw new HttpError(
      400,
      'FORBIDDEN_WORKTREE_ROOT',
      `Explicit worktree root "${explicitOverride}" must be an absolute path without ".." segments.`,
    );
  }
  const resolved = canonicalizePathWithExistingAncestor(candidate);
  // Enforce full protected-directory isolation on the resolved worktree root itself
  // (protects `~/.minimax` and protected repo roots even through symlinks or explicit overrides).
  assertSafeIsolatedDataDir(resolved);
  // Keep worker worktree roots strictly outside `dataDir` so agent cwds never share a directory tree with `ipc.json`.
  if (isSameOrSubpath(resolved, safeDataDir)) {
    throw new HttpError(
      400,
      'FORBIDDEN_WORKTREE_ROOT',
      `Worktree root "${candidate}" must not reside inside isolated dataDir "${safeDataDir}" (${resolved}).`,
    );
  }
  if (!explicitOverride) {
    const expectedParent = canonicalizePathWithExistingAncestor(
      path.dirname(defaultCandidate),
    );
    if (!isResolvedPathStrictlyInside(resolved, expectedParent)) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_ROOT',
        `Default worktree root "${candidate}" resolved outside expected parent "${expectedParent}" (${resolved}).`,
      );
    }
  }
  const enclosingGitRepo = findEnclosingGitRepoRoot(resolved);
  if (enclosingGitRepo) {
    throw new HttpError(
      400,
      'FORBIDDEN_WORKTREE_ROOT',
      `Refusing to place managed worktrees inside Git repository "${enclosingGitRepo}" (${resolved}).`,
    );
  }
  for (const rawExcluded of options.excludedRepoRoots ?? []) {
    const excluded = rawExcluded.trim();
    if (!excluded) continue;
    const resolvedExcluded = canonicalizePathWithExistingAncestor(excluded);
    if (isSameOrSubpath(resolved, resolvedExcluded)) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_ROOT',
        `Refusing to place managed worktrees inside excluded repository root "${resolvedExcluded}" (${resolved}).`,
      );
    }
  }
  return resolved;
}

export function inspectGitWorkspace(dirPath: string): GitWorkspaceInfo {
  if (!dirPath.trim() || dirPath.includes('\0')) {
    return { isGit: false };
  }
  const resolved = canonicalizePathWithExistingAncestor(dirPath);
  if (!existsSync(resolved)) {
    return { isGit: false };
  }
  try {
    if (!statSync(resolved).isDirectory()) {
      return { isGit: false };
    }
  } catch {
    return { isGit: false };
  }
  const top = runGit(resolved, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout) {
    return { isGit: false };
  }
  const head = runGit(resolved, ['rev-parse', 'HEAD']);
  const branch = runGit(resolved, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return {
    isGit: true,
    repoRoot: canonicalizePathWithExistingAncestor(top.stdout),
    ...(head.ok && head.stdout ? { headRevision: head.stdout } : {}),
    ...(branch.ok && branch.stdout ? { branch: branch.stdout } : {}),
  };
}

/**
 * Unified WorkspaceManager for isolated worker & swarm Git worktrees:
 * - Creates external Git worktrees strictly under `<parent>/<dataDirName>-worktrees` (outside both the source repo and `dataDir`).
 * - Preserves backward-compatible read/inspect/cleanup of legacy worktrees & `.worktree-meta` from `<dataDir>/worktrees`.
 * - Decouples member/worker termination (`kill` -> `'retained'`) from directory deletion.
 * - Retains dirty/unmerged worktrees safely unless explicit `force: true` is passed.
 * - Enforces path-traversal and containment guards on every create/inspect/cleanup call.
 */
export class WorkspaceManager {
  private readonly options: WorkspaceManagerOptions;
  private readonly safeDataDir: string;
  private readonly baseRoot: string;
  private readonly metaDir: string;
  private readonly legacyDataDirWorktreeRoot: string;

  constructor(options: WorkspaceManagerOptions) {
    this.options = options;
    this.safeDataDir = assertSafeIsolatedDataDir(options.dataDir);
    this.baseRoot = resolveSafeWorktreeBaseRoot(options);
    this.metaDir = path.join(this.baseRoot, WORKTREE_META_DIRNAME);
    this.legacyDataDirWorktreeRoot = path.join(this.safeDataDir, 'worktrees');
  }

  /**
   * Re-resolves the configured worktree root against the live filesystem and compares it
   * directly against the immutable canonical `this.baseRoot` captured at construction time
   * (never re-canonicalizing `this.baseRoot` itself so post-construction symlink swaps are caught).
   */
  private assertBaseRootUnchanged(): void {
    const current = resolveSafeWorktreeBaseRoot(this.options);
    if (
      normalizeAlreadyResolved(current) !==
      normalizeAlreadyResolved(this.baseRoot)
    ) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_ROOT',
        `Managed worktree root changed unexpectedly from "${this.baseRoot}" to "${current}".`,
      );
    }
  }

  /**
   * Verifies the legacy `<dataDir>/worktrees` directory (if present on disk) is a real,
   * non-symlink directory strictly inside `this.safeDataDir`. Returns `undefined` when absent.
   */
  private resolveSafeLegacyWorktreeRootIfPresent(): string | undefined {
    const candidate = this.legacyDataDirWorktreeRoot;
    if (
      normalizeAlreadyResolved(candidate) ===
      normalizeAlreadyResolved(this.baseRoot)
    ) {
      return undefined;
    }
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return undefined;
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_METADATA',
        `Unable to verify legacy worktree root "${candidate}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_METADATA',
        `Refusing legacy worktree access: "${candidate}" must be a real directory, not a symlink or junction.`,
      );
    }
    const canonical = canonicalizePathWithExistingAncestor(candidate);
    if (
      normalizeAlreadyResolved(canonical) !==
        normalizeAlreadyResolved(candidate) ||
      !isResolvedPathStrictlyInside(canonical, this.safeDataDir)
    ) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_METADATA',
        `Refusing legacy worktree access: "${candidate}" resolved outside dataDir "${this.safeDataDir}" (${canonical}).`,
      );
    }
    return canonical;
  }

  /**
   * Rejects any symlink, NTFS junction, non-directory replacement, or escape on `.worktree-meta`
   * beneath `rootDir` before reading, writing, or removing worktree metadata.
   */
  private assertSafeMetaDirAt(metaDir: string, rootDir: string): void {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(metaDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return;
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_METADATA',
        `Unable to verify worktree metadata directory "${metaDir}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_METADATA',
        `Refusing metadata access: "${metaDir}" must be a real directory, not a symlink or junction.`,
      );
    }
    const canonicalMetaDir = canonicalizePathWithExistingAncestor(metaDir);
    if (
      normalizeAlreadyResolved(canonicalMetaDir) !==
        normalizeAlreadyResolved(metaDir) ||
      !isResolvedPathStrictlyInside(canonicalMetaDir, rootDir)
    ) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_METADATA',
        `Refusing metadata access: "${metaDir}" resolved outside managed root "${rootDir}" (${canonicalMetaDir}).`,
      );
    }
  }

  private assertSafeMetaDir(): void {
    this.assertBaseRootUnchanged();
    this.assertSafeMetaDirAt(this.metaDir, this.baseRoot);
  }

  /**
   * Verifies that a metadata/registry file (when present) is a regular non-symlink file
   * strictly contained inside `expectedParentDir` and `rootDir`.
   */
  private assertSafeContainedFileAt(
    filePath: string,
    expectedParentDir: string,
    rootDir: string,
  ): 'exists' | 'missing' {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return 'missing';
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_METADATA',
        `Unable to verify metadata file "${filePath}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_METADATA',
        `Refusing metadata access: "${filePath}" must be a regular file, not a symlink or directory.`,
      );
    }
    const canonicalFile = canonicalizePathWithExistingAncestor(filePath);
    if (
      normalizeAlreadyResolved(canonicalFile) !==
        normalizeAlreadyResolved(filePath) ||
      !isResolvedPathStrictlyInside(canonicalFile, expectedParentDir) ||
      !isResolvedPathStrictlyInside(canonicalFile, rootDir)
    ) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_METADATA',
        `Refusing metadata access: "${filePath}" resolved outside "${expectedParentDir}" (${canonicalFile}).`,
      );
    }
    return 'exists';
  }

  private assertSafeContainedFile(
    filePath: string,
    expectedParentDir: string,
  ): 'exists' | 'missing' {
    return this.assertSafeContainedFileAt(
      filePath,
      expectedParentDir,
      this.baseRoot,
    );
  }

  private getMetaPath(resolvedWorktreePath: string): string {
    return path.join(
      this.metaDir,
      worktreeMetaFilenameForPath(resolvedWorktreePath),
    );
  }

  private lookupTrackedRecordInRoot(
    rootDir: string,
    worktreePath: string,
    options?: {
      readonly migrateLegacyRegistry?: boolean;
    },
  ): TrackedRecordLookup {
    const metaDir = path.join(rootDir, WORKTREE_META_DIRNAME);
    const legacyRegistryPath = path.join(
      rootDir,
      LEGACY_WORKTREE_REGISTRY_FILENAME,
    );
    this.assertSafeMetaDirAt(metaDir, rootDir);
    const metaPath = path.join(
      metaDir,
      worktreeMetaFilenameForPath(worktreePath),
    );
    if (
      this.assertSafeContainedFileAt(metaPath, metaDir, rootDir) === 'exists'
    ) {
      try {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown;
        const record = parseValidatedTrackedRecord(parsed, worktreePath);
        if (record) {
          return { record };
        }
        return {
          metadataError: `worktree metadata "${metaPath}" failed schema validation`,
        };
      } catch (error) {
        return {
          metadataError: `worktree metadata "${metaPath}" could not be read (${
            error instanceof Error ? error.message : String(error)
          })`,
        };
      }
    }

    // Backwards-compatibility fallback for worktrees registered in legacy `.worktrees-registry.json`.
    if (
      this.assertSafeContainedFileAt(legacyRegistryPath, rootDir, rootDir) ===
      'missing'
    ) {
      return {};
    }

    try {
      const parsed = JSON.parse(
        readFileSync(legacyRegistryPath, 'utf8'),
      ) as LegacyWorktreeRegistryFile;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !Array.isArray(parsed.worktrees)
      ) {
        return {
          metadataError:
            'legacy .worktrees-registry.json exists but has an invalid structure',
        };
      }

      let hasUninspectableEntry = false;
      for (const entry of parsed.worktrees) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          typeof (entry as { path?: unknown }).path !== 'string' ||
          (entry as { path: string }).path.trim().length === 0
        ) {
          hasUninspectableEntry = true;
          continue;
        }
        const entryPath = (entry as { path: string }).path;
        if (!pathsEqual(entryPath, worktreePath)) {
          continue;
        }
        const record = parseValidatedTrackedRecord(entry, worktreePath, {
          allowLegacyPathMatch: true,
        });
        if (!record) {
          return {
            metadataError: `legacy .worktrees-registry.json entry for "${worktreePath}" is malformed`,
          };
        }
        if (options?.migrateLegacyRegistry) {
          try {
            this.writeTrackedRecord(record);
          } catch (migrationError) {
            if (
              migrationError instanceof HttpError &&
              migrationError.code === 'FORBIDDEN_WORKTREE_METADATA'
            ) {
              throw migrationError;
            }
            // Best-effort migration; still return the validated legacy record.
          }
        }
        return { record };
      }

      if (hasUninspectableEntry) {
        return {
          metadataError:
            'legacy .worktrees-registry.json contains malformed entries that cannot be matched reliably',
        };
      }
      return {};
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.code === 'FORBIDDEN_WORKTREE_METADATA'
      ) {
        throw error;
      }
      return {
        metadataError: `legacy .worktrees-registry.json could not be reliably read (${
          error instanceof Error ? error.message : String(error)
        })`,
      };
    }
  }

  private lookupTrackedRecord(
    worktreePath: string,
    options?: { readonly migrateLegacy?: boolean },
  ): TrackedRecordLookup {
    this.assertBaseRootUnchanged();
    if (isResolvedPathStrictlyInside(worktreePath, this.baseRoot)) {
      return this.lookupTrackedRecordInRoot(this.baseRoot, worktreePath, {
        migrateLegacyRegistry: options?.migrateLegacy,
      });
    }

    // Backwards-compatibility fallback for pre-WP-A1 worktrees & `.worktree-meta` /
    // `.worktrees-registry.json` stored under legacy `<dataDir>/worktrees`.
    const legacyRoot = this.resolveSafeLegacyWorktreeRootIfPresent();
    if (
      !legacyRoot ||
      !isResolvedPathStrictlyInside(worktreePath, legacyRoot)
    ) {
      return {};
    }
    return this.lookupTrackedRecordInRoot(legacyRoot, worktreePath);
  }

  private writeTrackedRecord(record: TrackedWorktreeRecord): void {
    this.assertSafeMetaDir();
    mkdirSync(this.metaDir, { recursive: true });
    this.assertSafeMetaDir();
    const metaPath = this.getMetaPath(record.path);
    this.assertSafeContainedFile(metaPath, this.metaDir);
    writeJsonAtomic(metaPath, record);
  }

  private removeTrackedRecordInRoot(
    rootDir: string,
    worktreePath: string,
  ): void {
    const metaDir = path.join(rootDir, WORKTREE_META_DIRNAME);
    const legacyRegistryPath = path.join(
      rootDir,
      LEGACY_WORKTREE_REGISTRY_FILENAME,
    );
    this.assertSafeMetaDirAt(metaDir, rootDir);
    const metaPath = path.join(
      metaDir,
      worktreeMetaFilenameForPath(worktreePath),
    );
    if (
      this.assertSafeContainedFileAt(metaPath, metaDir, rootDir) === 'exists'
    ) {
      try {
        rmSync(metaPath, { force: true });
      } catch {
        // Best-effort metadata cleanup after verified Git removal.
      }
    }

    try {
      if (
        this.assertSafeContainedFileAt(legacyRegistryPath, rootDir, rootDir) ===
        'exists'
      ) {
        const parsed = JSON.parse(
          readFileSync(legacyRegistryPath, 'utf8'),
        ) as LegacyWorktreeRegistryFile;
        if (
          parsed &&
          typeof parsed === 'object' &&
          Array.isArray(parsed.worktrees)
        ) {
          const remaining = parsed.worktrees.filter(
            (entry) =>
              !(
                entry &&
                typeof entry === 'object' &&
                typeof (entry as { path?: unknown }).path === 'string' &&
                pathsEqual((entry as { path: string }).path, worktreePath)
              ),
          );
          if (remaining.length !== parsed.worktrees.length) {
            if (remaining.length === 0) {
              rmSync(legacyRegistryPath, { force: true });
            } else {
              writeJsonAtomic(legacyRegistryPath, {
                schemaVersion: 1,
                worktrees: remaining,
              });
            }
          }
        }
      }
    } catch {
      // Best-effort legacy registry cleanup after verified Git removal.
    }
  }

  private removeTrackedRecord(worktreePath: string): void {
    this.assertBaseRootUnchanged();
    if (isResolvedPathStrictlyInside(worktreePath, this.baseRoot)) {
      this.removeTrackedRecordInRoot(this.baseRoot, worktreePath);
      return;
    }
    const legacyRoot = this.resolveSafeLegacyWorktreeRootIfPresent();
    if (legacyRoot && isResolvedPathStrictlyInside(worktreePath, legacyRoot)) {
      this.removeTrackedRecordInRoot(legacyRoot, worktreePath);
    }
  }

  /**
   * Unregisters a single missing worktree in non-force mode by removing ONLY its verified
   * Git admin entry under `<git-common-dir>/worktrees/<entry>`, never invoking
   * `git worktree remove --force` and never deleting any files if the working directory reappears.
   */
  private removeMissingWorktreeAdminEntry(
    repoRoot: string,
    resolvedTarget: string,
  ): void {
    if (pathExistsNoFollow(resolvedTarget)) {
      throw new HttpError(
        409,
        'WORKSPACE_HAS_UNMERGED_WORK',
        `Worktree directory "${resolvedTarget}" reappeared before non-force cleanup; aborting to preserve potential uncommitted files.`,
      );
    }

    const commonDirRes = runGit(repoRoot, ['rev-parse', '--git-common-dir']);
    if (!commonDirRes.ok || !commonDirRes.stdout) {
      throw new HttpError(
        500,
        'WORKTREE_CLEANUP_FAILED',
        `Failed to resolve Git common directory for "${repoRoot}": ${commonDirRes.stderr || 'unknown error'}`,
      );
    }
    const rawCommonDir = path.isAbsolute(commonDirRes.stdout)
      ? commonDirRes.stdout
      : path.resolve(repoRoot, commonDirRes.stdout);
    const gitCommonDir = canonicalizePathWithExistingAncestor(rawCommonDir);
    const worktreesAdminRoot = path.join(gitCommonDir, 'worktrees');

    let adminRootStat: ReturnType<typeof lstatSync>;
    try {
      adminRootStat = lstatSync(worktreesAdminRoot);
    } catch (error) {
      throw new HttpError(
        500,
        'WORKTREE_CLEANUP_FAILED',
        `Failed to inspect Git worktree admin root "${worktreesAdminRoot}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (
      adminRootStat.isSymbolicLink() ||
      !adminRootStat.isDirectory() ||
      !isResolvedPathStrictlyInside(
        canonicalizePathWithExistingAncestor(worktreesAdminRoot),
        gitCommonDir,
      )
    ) {
      throw new HttpError(
        500,
        'WORKTREE_CLEANUP_FAILED',
        `Refusing non-force missing-worktree cleanup: unsafe Git admin root "${worktreesAdminRoot}".`,
      );
    }

    const matchedAdminDirs: string[] = [];
    for (const entry of readdirSync(worktreesAdminRoot, {
      withFileTypes: true,
    })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const candidateAdminDir = path.join(worktreesAdminRoot, entry.name);
      let candidateStat: ReturnType<typeof lstatSync>;
      try {
        candidateStat = lstatSync(candidateAdminDir);
      } catch {
        continue;
      }
      if (
        candidateStat.isSymbolicLink() ||
        !candidateStat.isDirectory() ||
        !isResolvedPathStrictlyInside(
          canonicalizePathWithExistingAncestor(candidateAdminDir),
          worktreesAdminRoot,
        )
      ) {
        continue;
      }
      const gitdirFile = path.join(candidateAdminDir, 'gitdir');
      let gitdirStat: ReturnType<typeof lstatSync>;
      try {
        gitdirStat = lstatSync(gitdirFile);
      } catch {
        continue;
      }
      if (gitdirStat.isSymbolicLink() || !gitdirStat.isFile()) {
        continue;
      }
      const rawGitdir = readFileSync(gitdirFile, 'utf8').trim();
      if (!rawGitdir) continue;
      const resolvedGitdir = path.isAbsolute(rawGitdir)
        ? rawGitdir
        : path.resolve(candidateAdminDir, rawGitdir);
      const gitdirBase = path.basename(resolvedGitdir);
      const isDotGit =
        process.platform === 'win32'
          ? gitdirBase.toLowerCase() === '.git'
          : gitdirBase === '.git';
      if (
        isDotGit &&
        pathsEqual(path.dirname(resolvedGitdir), resolvedTarget)
      ) {
        matchedAdminDirs.push(candidateAdminDir);
      }
    }

    if (matchedAdminDirs.length !== 1) {
      throw new HttpError(
        500,
        'WORKTREE_CLEANUP_FAILED',
        `Could not uniquely resolve Git worktree admin entry for missing path "${resolvedTarget}" (matched ${matchedAdminDirs.length}).`,
      );
    }

    const adminDir = matchedAdminDirs[0];
    if (pathExistsNoFollow(path.join(adminDir, 'locked'))) {
      throw new HttpError(
        409,
        'WORKSPACE_LOCKED',
        `Refusing non-force cleanup of locked missing worktree "${resolvedTarget}".`,
      );
    }
    if (pathExistsNoFollow(resolvedTarget)) {
      throw new HttpError(
        409,
        'WORKSPACE_HAS_UNMERGED_WORK',
        `Worktree directory "${resolvedTarget}" reappeared before non-force cleanup; aborting to preserve potential uncommitted files.`,
      );
    }

    try {
      rmSync(adminDir, { recursive: true, force: true });
    } catch (error) {
      throw new HttpError(
        500,
        'WORKTREE_CLEANUP_FAILED',
        `Failed to remove missing worktree admin entry "${adminDir}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  getWorktreeBaseRoot(): string {
    return this.baseRoot;
  }

  /**
   * Returns true ONLY when `dirPath` resolves to an isolated Git worktree created and tracked
   * by this WorkspaceManager under its managed worktree base root. Plain user Git repositories
   * return `false` so concurrent writers on the same shared repo still acquire the workspace lock.
   */
  isManagedWorktree(dirPath: string): boolean {
    if (!dirPath?.trim()) return false;
    try {
      this.assertBaseRootUnchanged();
      const canonical = canonicalizePathWithExistingAncestor(dirPath);
      if (!isResolvedPathStrictlyInside(canonical, this.baseRoot)) {
        return false;
      }
      const lookup = this.lookupTrackedRecord(canonical);
      return lookup.record !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * Verifies `candidatePath` is strictly contained beneath `this.baseRoot` (not equal to `baseRoot`
   * and not escaping via `..` or symlinks).
   */
  assertPathInsideWorktreeRoot(candidatePath: string): string {
    return this.assertPathInsideManagedRoot(candidatePath, false);
  }

  private assertPathInsideManagedRoot(
    candidatePath: string,
    allowLegacyRoot: boolean,
  ): string {
    if (!candidatePath.trim() || candidatePath.includes('\0')) {
      throw new HttpError(
        400,
        'PATH_TRAVERSAL_REJECTED',
        'Workspace path must be non-empty and free of null bytes.',
      );
    }
    const resolved = canonicalizePathWithExistingAncestor(candidatePath);
    if (isResolvedPathStrictlyInside(resolved, this.baseRoot)) {
      return resolved;
    }
    if (allowLegacyRoot) {
      const legacyRoot = this.resolveSafeLegacyWorktreeRootIfPresent();
      if (legacyRoot && isResolvedPathStrictlyInside(resolved, legacyRoot)) {
        return resolved;
      }
    }
    throw new HttpError(
      400,
      'PATH_TRAVERSAL_REJECTED',
      `Refusing operation outside managed worktree root "${this.baseRoot}": "${candidatePath}".`,
    );
  }

  /**
   * Provisions an isolated Git worktree (`kind: 'share'`) outside the source repository.
   * Refuses non-Git directories and repos without commits (never silently downgrades to shared write).
   */
  createWorktree(input: {
    readonly ownerId: string;
    readonly label: string;
    readonly sourcePath: string;
  }): CreatedWorktreeWorkspace {
    const ownerToken = assertNoPathTraversalToken(input.ownerId, 'ownerId');
    const labelToken = assertNoPathTraversalToken(input.label, 'label');

    const git = inspectGitWorkspace(input.sourcePath);
    if (!git.isGit || !git.repoRoot) {
      throw new HttpError(
        400,
        'WORKSPACE_NOT_GIT',
        `Cannot create isolated worktree for "${labelToken}": "${input.sourcePath}" is not a Git repository.`,
      );
    }
    if (!git.headRevision) {
      throw new HttpError(
        400,
        'WORKSPACE_NO_COMMITS',
        `Cannot create isolated worktree for "${labelToken}": Git repository at "${git.repoRoot}" has no committed HEAD revision.`,
      );
    }

    this.assertBaseRootUnchanged();
    this.assertSafeMetaDir();
    mkdirSync(this.baseRoot, { recursive: true });

    const repoRoot = git.repoRoot;
    const shortOwner = sanitizeSlug(ownerToken, 12);
    const shortLabel = sanitizeSlug(labelToken, 20);
    const isCandidateOccupied = (dir: string, branch: string): boolean => {
      if (existsSync(dir)) return true;
      const branchCheck = runGit(repoRoot, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${branch}`,
      ]);
      return branchCheck.ok;
    };

    let candidateDir = path.join(
      this.baseRoot,
      `wt-${shortOwner}-${shortLabel}`,
    );
    let branchName = `worker/${shortOwner}/${shortLabel}`;

    if (isCandidateOccupied(candidateDir, branchName)) {
      const nextSuffix =
        this.options.generateSuffix ?? (() => randomBytes(3).toString('hex'));
      let resolvedUnique = false;
      for (
        let attempt = 0;
        attempt < MAX_WORKTREE_COLLISION_ATTEMPTS;
        attempt += 1
      ) {
        const suffix = sanitizeSlug(nextSuffix(), 12);
        const nextDir = path.join(
          this.baseRoot,
          `wt-${shortOwner}-${shortLabel}-${suffix}`,
        );
        const nextBranch = `worker/${shortOwner}/${shortLabel}-${suffix}`;
        if (!isCandidateOccupied(nextDir, nextBranch)) {
          candidateDir = nextDir;
          branchName = nextBranch;
          resolvedUnique = true;
          break;
        }
      }
      if (!resolvedUnique) {
        throw new HttpError(
          409,
          'WORKTREE_NAME_COLLISION',
          `Failed to allocate a unique worktree directory/branch after ${MAX_WORKTREE_COLLISION_ATTEMPTS} attempts for "${labelToken}".`,
        );
      }
    }

    // Enforce identical managed-branch naming invariant across create and cleanup.
    branchName = assertManagedWorktreeBranch(branchName);

    const resolvedTarget = this.assertPathInsideWorktreeRoot(candidateDir);
    if (isSameOrSubpath(resolvedTarget, git.repoRoot)) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_LOCATION',
        `Refusing to create worktree "${resolvedTarget}" inside source repository "${git.repoRoot}".`,
      );
    }

    const added = runGit(git.repoRoot, [
      'worktree',
      'add',
      '-b',
      branchName,
      resolvedTarget,
      git.headRevision,
    ]);
    if (!added.ok) {
      throw new HttpError(
        500,
        'WORKTREE_CREATE_FAILED',
        `Failed to create Git worktree at "${resolvedTarget}": ${added.stderr}`,
      );
    }

    try {
      this.writeTrackedRecord({
        path: resolvedTarget,
        repoRoot: git.repoRoot,
        branch: branchName,
        baseRevision: git.headRevision,
        createdAt: new Date().toISOString(),
      });
    } catch (metaError) {
      // Roll back the freshly created worktree & branch so metadata write failures do not leave orphans.
      runGit(git.repoRoot, [
        'worktree',
        'remove',
        '--force',
        '--',
        resolvedTarget,
      ]);
      runGit(git.repoRoot, ['branch', '-D', '--', branchName]);
      throw metaError;
    }

    return {
      kind: 'share',
      lifecycle: 'active',
      path: resolvedTarget,
      repoRoot: git.repoRoot,
      baseRevision: git.headRevision,
      branch: branchName,
    };
  }

  /**
   * Decouples worker/member `kill` from directory deletion: transitions an active worktree
   * to `'retained'` while preserving all uncommitted or unmerged changes on disk.
   */
  markOwnerTerminated<
    T extends { readonly lifecycle: ManagedWorkspaceLifecycle },
  >(workspace: T): T {
    if (workspace.lifecycle === 'cleaned') {
      return workspace;
    }
    return {
      ...workspace,
      lifecycle: 'retained',
    };
  }

  inspectSafety(input: {
    readonly kind: ManagedWorkspaceKind;
    readonly path: string;
    readonly baseRevision?: string;
    readonly lifecycle: ManagedWorkspaceLifecycle;
    readonly hasActiveOwner: boolean;
  }): WorkspaceSafetyStatus {
    if (input.kind !== 'share' || input.lifecycle === 'cleaned') {
      return {
        exists: existsSync(input.path),
        dirty: false,
        unmergedCommits: 0,
        canCleanup: false,
      };
    }

    this.assertBaseRootUnchanged();
    const resolved = this.assertPathInsideManagedRoot(input.path, true);
    const exists = pathExistsNoFollow(resolved);
    if (!exists) {
      return {
        exists: false,
        dirty: false,
        unmergedCommits: 0,
        canCleanup: !input.hasActiveOwner,
      };
    }

    const status = runGit(resolved, ['status', '--porcelain']);
    let inspectionFailed = false;
    const inspectionErrors: string[] = [];
    if (!status.ok) {
      inspectionFailed = true;
      inspectionErrors.push(
        `git status failed (${status.stderr || 'unknown error'})`,
      );
    }
    const dirty = !status.ok || status.stdout.length > 0;

    const trackedLookup = this.lookupTrackedRecord(resolved, {
      migrateLegacy: true,
    });
    if (trackedLookup.metadataError) {
      inspectionFailed = true;
      inspectionErrors.push(trackedLookup.metadataError);
    }
    const tracked = trackedLookup.record;
    const candidateBaseRevs = new Set<string>();
    if (input.baseRevision) {
      candidateBaseRevs.add(assertValidGitBaseRevision(input.baseRevision));
    }
    if (tracked?.baseRevision) {
      candidateBaseRevs.add(tracked.baseRevision);
    }

    let unmergedCommits = 0;
    if (candidateBaseRevs.size === 0) {
      // Fail closed: without a trusted baseRevision, commit reachability (especially detached HEAD)
      // cannot be proven safe for non-force cleanup.
      inspectionFailed = true;
      inspectionErrors.push(
        'missing trusted baseRevision to verify commit reachability',
      );
    } else {
      for (const validBase of candidateBaseRevs) {
        const ahead = runGit(resolved, [
          'rev-list',
          '--count',
          `${validBase}..HEAD`,
        ]);
        if (!ahead.ok) {
          inspectionFailed = true;
          inspectionErrors.push(
            `git rev-list failed (${ahead.stderr || 'unknown error'})`,
          );
        } else {
          const parsed = Number.parseInt(ahead.stdout, 10);
          if (!Number.isFinite(parsed) || parsed < 0) {
            inspectionFailed = true;
            inspectionErrors.push('git rev-list returned non-numeric count');
          } else if (parsed > unmergedCommits) {
            unmergedCommits = parsed;
          }
        }
      }
    }

    const reasons: string[] = [];
    if (inspectionFailed) {
      reasons.push(
        `Git safety inspection failed (${inspectionErrors.join('; ')})`,
      );
    } else if (dirty) {
      reasons.push('uncommitted changes');
    }
    if (unmergedCommits > 0) {
      reasons.push(`${unmergedCommits} unmerged commit(s)`);
    }

    let retainReason: string | undefined;
    if (input.lifecycle === 'retained') {
      retainReason =
        reasons.length > 0
          ? `Retained for safety: ${reasons.join(' and ')} present.`
          : 'Owner terminated; worktree is clean and ready for cleanup.';
    } else if (reasons.length > 0) {
      retainReason = `Contains ${reasons.join(' and ')}.`;
    }

    return {
      exists,
      dirty: dirty || inspectionFailed,
      unmergedCommits,
      ...(inspectionFailed ? { inspectionFailed: true } : {}),
      ...(retainReason ? { retainReason } : {}),
      canCleanup: !input.hasActiveOwner,
    };
  }

  /**
   * Explicitly removes an isolated worktree once no active owner holds it.
   * Verifies worktree & branch ownership against tracked creation metadata and
   * `git worktree list --porcelain` before removing any worktree or deleting any branch.
   * Refuses deletion when dirty, unmerged commits, or failed Git inspection exist unless `force: true` is explicitly passed.
   */
  cleanupWorktree(input: {
    readonly kind: ManagedWorkspaceKind;
    readonly path: string;
    readonly sourcePath: string;
    readonly baseRevision?: string;
    readonly branch?: string;
    readonly lifecycle: ManagedWorkspaceLifecycle;
    readonly hasActiveOwner: boolean;
    readonly force?: boolean;
  }): CleanupWorktreeResult {
    if (input.kind !== 'share') {
      throw new HttpError(
        400,
        'WORKSPACE_CLEANUP_FORBIDDEN',
        'Only isolated "share" Git worktrees can be cleaned up; inherited workspaces are never deleted.',
      );
    }
    if (input.hasActiveOwner) {
      throw new HttpError(
        409,
        'WORKSPACE_IN_USE',
        'Cannot clean up a workspace while an active owner still holds it.',
      );
    }
    if (input.lifecycle === 'cleaned') {
      return { removed: false, lifecycle: 'cleaned' };
    }

    const validatedBranch = input.branch
      ? assertManagedWorktreeBranch(input.branch)
      : undefined;
    const validatedBaseRevision = input.baseRevision
      ? assertValidGitBaseRevision(input.baseRevision)
      : undefined;

    this.assertBaseRootUnchanged();
    const resolvedTarget = this.assertPathInsideManagedRoot(input.path, true);
    const sourceGit = inspectGitWorkspace(input.sourcePath);
    if (!sourceGit.isGit || !sourceGit.repoRoot) {
      throw new HttpError(
        400,
        'WORKSPACE_NOT_GIT',
        `Cannot clean up worktree "${resolvedTarget}": "${input.sourcePath}" is not a valid Git repository.`,
      );
    }
    const repoRoot = sourceGit.repoRoot;
    const trackedLookup = this.lookupTrackedRecord(resolvedTarget);
    if (trackedLookup.metadataError && !input.force) {
      throw new HttpError(
        409,
        'WORKSPACE_HAS_UNMERGED_WORK',
        `Refusing non-force cleanup of "${resolvedTarget}": ${trackedLookup.metadataError}. Pass force=true after manual verification.`,
      );
    }
    const trackedRecord = trackedLookup.record;

    if (trackedRecord && !pathsEqual(trackedRecord.repoRoot, repoRoot)) {
      throw new HttpError(
        409,
        'WORKSPACE_OWNERSHIP_MISMATCH',
        `Refusing cleanup of "${resolvedTarget}": tracked source repo "${trackedRecord.repoRoot}" does not match "${repoRoot}".`,
      );
    }
    if (
      validatedBranch &&
      trackedRecord &&
      trackedRecord.branch !== validatedBranch
    ) {
      throw new HttpError(
        409,
        'WORKSPACE_OWNERSHIP_MISMATCH',
        `Refusing to delete branch "${validatedBranch}": worktree "${resolvedTarget}" owns branch "${trackedRecord.branch}".`,
      );
    }

    const porcelain = listGitWorktreesPorcelain(repoRoot);
    if (!porcelain.ok) {
      throw new HttpError(
        500,
        'WORKTREE_INSPECT_FAILED',
        `Failed to inspect Git worktrees for "${repoRoot}": ${porcelain.stderr}`,
      );
    }
    const porcelainEntry = porcelain.entries.find((entry) =>
      pathsEqual(entry.worktreePath, resolvedTarget),
    );
    const branchCheckedOutElsewhere =
      validatedBranch !== undefined &&
      porcelain.entries.some(
        (entry) =>
          !pathsEqual(entry.worktreePath, resolvedTarget) &&
          entry.branch === validatedBranch,
      );
    const targetExists = pathExistsNoFollow(resolvedTarget);

    if (branchCheckedOutElsewhere) {
      throw new HttpError(
        409,
        'WORKSPACE_OWNERSHIP_MISMATCH',
        `Refusing to delete branch "${validatedBranch}": branch is currently checked out in another live worktree of "${repoRoot}".`,
      );
    }

    if (targetExists) {
      if (!porcelainEntry) {
        throw new HttpError(
          409,
          'WORKSPACE_OWNERSHIP_MISMATCH',
          `Refusing cleanup of "${resolvedTarget}": path is not a registered Git worktree of "${repoRoot}".`,
        );
      }
      if (validatedBranch && porcelainEntry.branch !== validatedBranch) {
        // NEVER delete a branch from a detached-HEAD worktree based solely on historical
        // local metadata: the original branch may have been deleted and reused by another task.
        throw new HttpError(
          409,
          'WORKSPACE_OWNERSHIP_MISMATCH',
          `Refusing to delete branch "${validatedBranch}": worktree "${resolvedTarget}" is currently bound to ${
            porcelainEntry.branch
              ? `branch "${porcelainEntry.branch}"`
              : 'detached HEAD (live Git metadata does not prove branch ownership)'
          }.`,
        );
      }
    } else if (validatedBranch) {
      // When the worktree directory is missing on disk, require LIVE `git worktree list --porcelain`
      // to STILL bind this exact path directly to `validatedBranch` (never detached HEAD or
      // historical local metadata alone).
      if (porcelainEntry?.branch !== validatedBranch) {
        throw new HttpError(
          409,
          'WORKSPACE_OWNERSHIP_MISMATCH',
          `Refusing to delete branch "${validatedBranch}": live Git worktree metadata for missing path "${resolvedTarget}" in "${repoRoot}" does not bind that branch.`,
        );
      }
    }

    const safety = this.inspectSafety({
      kind: input.kind,
      path: resolvedTarget,
      ...(validatedBaseRevision ? { baseRevision: validatedBaseRevision } : {}),
      lifecycle: input.lifecycle,
      hasActiveOwner: false,
    });

    if (
      (safety.inspectionFailed || safety.dirty || safety.unmergedCommits > 0) &&
      !input.force
    ) {
      throw new HttpError(
        409,
        'WORKSPACE_HAS_UNMERGED_WORK',
        `Refusing to remove worktree "${resolvedTarget}": ${safety.retainReason ?? 'uncommitted, unmerged, or unverified work detected'}. Pass force=true after reviewing or landing your changes.`,
      );
    }

    // If directory already vanished on disk, check reachability of BOTH `porcelainEntry.head`
    // (which may be the sole ref keeping detached-HEAD commits alive!) and any owned branch
    // against ALL trusted candidate base revisions (tracked + caller-supplied) so a caller
    // cannot bypass `trackedRecord.baseRevision` by passing a newer revision.
    if (!targetExists && !input.force) {
      const candidateBaseRevs = new Set<string>();
      if (trackedRecord?.baseRevision) {
        candidateBaseRevs.add(trackedRecord.baseRevision);
      }
      if (validatedBaseRevision) {
        candidateBaseRevs.add(validatedBaseRevision);
      }

      if (porcelainEntry?.head) {
        if (candidateBaseRevs.size === 0) {
          throw new HttpError(
            409,
            'WORKSPACE_HAS_UNMERGED_WORK',
            `Refusing to remove missing worktree "${resolvedTarget}" (HEAD ${porcelainEntry.head}) without a trusted baseRevision to verify commit reachability.`,
          );
        }
        for (const baseRev of candidateBaseRevs) {
          const aheadHead = runGit(repoRoot, [
            'rev-list',
            '--count',
            `${baseRev}..${porcelainEntry.head}`,
          ]);
          const headCount = aheadHead.ok
            ? Number.parseInt(aheadHead.stdout, 10)
            : Number.NaN;
          if (!aheadHead.ok || !Number.isFinite(headCount) || headCount > 0) {
            throw new HttpError(
              409,
              'WORKSPACE_HAS_UNMERGED_WORK',
              `Refusing to remove missing worktree "${resolvedTarget}": its recorded HEAD (${porcelainEntry.head}) still has unmerged or unverified commits relative to ${baseRev}.`,
            );
          }
        }
      }
      if (validatedBranch) {
        const branchState = checkGitBranchExists(repoRoot, validatedBranch);
        if (branchState === 'exists') {
          if (candidateBaseRevs.size === 0) {
            throw new HttpError(
              409,
              'WORKSPACE_HAS_UNMERGED_WORK',
              `Refusing to delete branch "${validatedBranch}" without a trusted baseRevision to verify commit reachability.`,
            );
          }
          for (const baseRev of candidateBaseRevs) {
            const ahead = runGit(repoRoot, [
              'rev-list',
              '--count',
              `${baseRev}..refs/heads/${validatedBranch}`,
            ]);
            const count = ahead.ok
              ? Number.parseInt(ahead.stdout, 10)
              : Number.NaN;
            if (!ahead.ok || !Number.isFinite(count) || count > 0) {
              throw new HttpError(
                409,
                'WORKSPACE_HAS_UNMERGED_WORK',
                `Refusing to delete branch "${validatedBranch}": branch still contains unmerged or unverified commits relative to ${baseRev}.`,
              );
            }
          }
        }
      }
    }

    if (targetExists) {
      const removeArgs = input.force
        ? ['worktree', 'remove', '--force', '--', resolvedTarget]
        : ['worktree', 'remove', '--', resolvedTarget];
      const removed = runGit(repoRoot, removeArgs);
      if (!removed.ok) {
        throw new HttpError(
          500,
          'WORKTREE_CLEANUP_FAILED',
          `Failed to remove Git worktree "${resolvedTarget}": ${removed.stderr}`,
        );
      }
    } else if (porcelainEntry) {
      if (input.force) {
        // Explicit force cleanup removes ONLY this targeted missing worktree entry
        // rather than repo-wide `git worktree prune`.
        const removed = runGit(repoRoot, [
          'worktree',
          'remove',
          '--force',
          '--',
          porcelainEntry.worktreePath,
        ]);
        if (!removed.ok) {
          throw new HttpError(
            500,
            'WORKTREE_CLEANUP_FAILED',
            `Failed to remove missing Git worktree entry "${resolvedTarget}": ${removed.stderr}`,
          );
        }
      } else {
        // Non-force cleanup NEVER passes `--force` to `git worktree remove` so a directory
        // recreated concurrently with uncommitted files can never be deleted.
        this.removeMissingWorktreeAdminEntry(repoRoot, resolvedTarget);
      }
    }

    if (validatedBranch) {
      if (!targetExists && !input.force && pathExistsNoFollow(resolvedTarget)) {
        throw new HttpError(
          409,
          'WORKSPACE_HAS_UNMERGED_WORK',
          `Worktree directory "${resolvedTarget}" reappeared before branch deletion; retaining branch "${validatedBranch}".`,
        );
      }
      const branchState = checkGitBranchExists(repoRoot, validatedBranch);
      if (branchState === 'exists') {
        const branchDel = runGit(repoRoot, [
          'branch',
          input.force ? '-D' : '-d',
          '--',
          validatedBranch,
        ]);
        if (!branchDel.ok) {
          throw new HttpError(
            500,
            'WORKTREE_BRANCH_CLEANUP_FAILED',
            `Removed worktree "${resolvedTarget}", but failed to delete branch "${validatedBranch}": ${branchDel.stderr}`,
          );
        }
      }
    }

    this.removeTrackedRecord(resolvedTarget);
    return { removed: true, lifecycle: 'cleaned' };
  }

  pruneWorktrees(sourcePath: string): PruneWorktreesResult {
    const git = inspectGitWorkspace(sourcePath);
    let pruned = false;
    if (git.isGit && git.repoRoot) {
      pruned = runGit(git.repoRoot, ['worktree', 'prune']).ok;
    }
    const managedDirs: string[] = [];
    if (existsSync(this.baseRoot)) {
      for (const entry of readdirSync(this.baseRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== WORKTREE_META_DIRNAME) {
          managedDirs.push(path.join(this.baseRoot, entry.name));
        }
      }
    }
    let legacyRoot: string | undefined;
    try {
      legacyRoot = this.resolveSafeLegacyWorktreeRootIfPresent();
    } catch {
      legacyRoot = undefined;
    }
    if (legacyRoot) {
      for (const entry of readdirSync(legacyRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== WORKTREE_META_DIRNAME) {
          managedDirs.push(path.join(legacyRoot, entry.name));
        }
      }
    }
    return { pruned, managedDirs };
  }
}
