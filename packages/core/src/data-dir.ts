import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { realpath as realpathAsync } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

/** Tracks the last dataDir written to process.env by this module so subsequent calls don't reuse it implicitly. */
let lastSelfAppliedDataDir: string | undefined;

export function stripWindowsExtendedPrefix(
  inputPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return inputPath;
  if (inputPath.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${inputPath.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (inputPath.startsWith('\\\\?\\')) {
    return inputPath.slice('\\\\?\\'.length);
  }
  return inputPath;
}

export function canonicalizeExistingRealPath(inputPath: string): string {
  const cleaned = stripWindowsExtendedPrefix(inputPath);
  try {
    return stripWindowsExtendedPrefix(realpathSync.native(cleaned));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw error;
    }
    return stripWindowsExtendedPrefix(realpathSync(cleaned));
  }
}

/**
 * Async counterpart to `canonicalizeExistingRealPath`.
 * `fs/promises.realpath` delegates to libuv native realpath (which expands Windows 8.3
 * short paths), so we only need consistent `\\?\` / `\\?\UNC\` prefix stripping on input and output.
 */
export async function canonicalizeExistingRealPathAsync(
  inputPath: string,
): Promise<string> {
  const cleaned = stripWindowsExtendedPrefix(inputPath);
  return stripWindowsExtendedPrefix(await realpathAsync(cleaned));
}

export function canonicalizePathWithExistingAncestor(
  inputPath: string,
): string {
  const cleaned = stripWindowsExtendedPrefix(inputPath);
  const resolved = path.resolve(cleaned);
  const trailingSegments: string[] = [];
  let current = resolved;

  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    trailingSegments.unshift(path.basename(current));
    current = parent;
  }

  let realBase = current;
  if (existsSync(current)) {
    try {
      realBase = canonicalizeExistingRealPath(current);
    } catch {
      realBase = current;
    }
  }

  return trailingSegments.length > 0
    ? path.join(realBase, ...trailingSegments)
    : realBase;
}

function normalizePathForComparison(inputPath: string): string {
  const canonical = canonicalizePathWithExistingAncestor(inputPath);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function isSameOrSubpath(
  candidatePath: string,
  forbiddenRoot: string,
): boolean {
  const candidate = normalizePathForComparison(candidatePath);
  const root = normalizePathForComparison(forbiddenRoot);
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Guards against accidentally sharing or mutating the user's `~/.minimax` profile
 * or the primary `H:\Code\tiny-bunny` repository directory (including via symlinks,
 * junctions, or Windows 8.3 short paths).
 */
export function assertSafeIsolatedDataDir(dataDir: string): string {
  const trimmed = dataDir.trim();
  if (!trimmed) {
    throw new Error(
      'Tiny Bunny requires a non-empty isolated MINIMAX_DATA_DIR.',
    );
  }
  const resolved = canonicalizePathWithExistingAncestor(trimmed);
  const userMinimaxDir = path.join(homedir(), '.minimax');
  if (isSameOrSubpath(resolved, userMinimaxDir)) {
    throw new Error(
      `Refusing to start Tiny Bunny with dataDir inside user ~/.minimax (${resolved}). ` +
        'Use an isolated directory under H:\\Temp\\tiny-bunny-dev\\<runId>.',
    );
  }
  if (
    process.platform === 'win32' &&
    isSameOrSubpath(resolved, 'H:\\Code\\tiny-bunny')
  ) {
    throw new Error(
      `Refusing to start Tiny Bunny with dataDir inside H:\\Code\\tiny-bunny (${resolved}).`,
    );
  }
  return resolved;
}

function readExternalMinimaxDataDirEnv(): string | undefined {
  const envValue = process.env.MINIMAX_DATA_DIR?.trim();
  if (!envValue) return undefined;
  if (
    lastSelfAppliedDataDir !== undefined &&
    normalizePathForComparison(envValue) ===
      normalizePathForComparison(lastSelfAppliedDataDir)
  ) {
    return undefined;
  }
  return envValue;
}

/**
 * Resolves the isolated MINIMAX_DATA_DIR for Tiny Bunny headless or desktop runs.
 * Ignores `MINIMAX_DATA_DIR` values written earlier in this same process by `markSelfAppliedDataDir`
 * so creating a second host without an explicit `dataDir` always gets a fresh directory.
 */
export function resolveIsolatedDataDir(
  explicitDataDir?: string,
  runId?: string,
): string {
  const candidate =
    explicitDataDir?.trim() ||
    process.env.TINY_BUNNY_DATA_DIR?.trim() ||
    readExternalMinimaxDataDirEnv();
  if (candidate) {
    return assertSafeIsolatedDataDir(candidate);
  }
  const suffix =
    runId?.trim() ||
    `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const devRoot =
    process.platform === 'win32' && existsSync('H:\\')
      ? 'H:\\Temp\\tiny-bunny-dev'
      : path.join(tmpdir(), 'tiny-bunny-dev');
  return assertSafeIsolatedDataDir(path.join(devRoot, suffix));
}

export function markSelfAppliedDataDir(dataDir: string): void {
  lastSelfAppliedDataDir = dataDir;
}

/**
 * Forces zero-telemetry environment flags before initializing local-runtime-v2.
 */
export function enforceZeroTelemetryEnvironment(): void {
  process.env.MCODE_DISABLE_TELEMETRY = '1';
  process.env.DO_NOT_TRACK = '1';
}
