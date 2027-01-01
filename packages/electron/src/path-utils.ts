import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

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
  rootPath: string,
): boolean {
  const candidate = normalizePathForComparison(candidatePath);
  const root = normalizePathForComparison(rootPath);
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}
