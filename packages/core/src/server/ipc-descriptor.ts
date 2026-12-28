import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import type { CoreIpcDescriptor } from '@tiny-bunny/core-contract';

export interface CoreIpcFile extends CoreIpcDescriptor {
  readonly startedAt: string;
}

export function generateOwnerToken(): string {
  return randomBytes(32).toString('hex');
}

export function getIpcDescriptorPath(dataDir: string): string {
  return path.join(dataDir, 'ipc.json');
}

function tokensMatch(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length !== rightBuf.length) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

/**
 * Atomically writes `<dataDir>/ipc.json` via same-directory temp file + rename.
 */
export function writeIpcDescriptorAtomic(
  dataDir: string,
  descriptor: CoreIpcFile,
): string {
  mkdirSync(dataDir, { recursive: true });
  const targetPath = getIpcDescriptorPath(dataDir);
  const tempPath = path.join(
    dataDir,
    `.ipc.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const payload = `${JSON.stringify(descriptor, null, 2)}\n`;

  try {
    writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tempPath, targetPath);
    return targetPath;
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors after write failure.
    }
    throw error;
  }
}

function renameWithRetry(src: string, dest: string, maxAttempts = 5): void {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (
        attempt < maxAttempts &&
        (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
      ) {
        // Brief synchronous busy-wait for transient Windows rename lock.
        const until = Date.now() + 20 * attempt;
        while (Date.now() < until) {
          // wait
        }
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export function readIpcDescriptor(dataDir: string): CoreIpcFile | undefined {
  const targetPath = getIpcDescriptorPath(dataDir);
  if (!existsSync(targetPath)) return undefined;
  try {
    const raw = readFileSync(targetPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.port !== 'number' ||
      !Number.isInteger(parsed.port) ||
      parsed.port <= 0 ||
      typeof parsed.origin !== 'string' ||
      !parsed.origin.trim() ||
      typeof parsed.ownerToken !== 'string' ||
      !parsed.ownerToken.trim() ||
      typeof parsed.startedAt !== 'string' ||
      !parsed.startedAt.trim()
    ) {
      return undefined;
    }
    return {
      schemaVersion: 1,
      pid: parsed.pid,
      origin: parsed.origin,
      port: parsed.port,
      ownerToken: parsed.ownerToken,
      startedAt: parsed.startedAt,
    };
  } catch {
    return undefined;
  }
}

/**
 * Unlinks `<dataDir>/ipc.json` only if it still belongs to this Core instance (`pid` + `ownerToken`).
 */
export function removeIpcDescriptorIfOwned(
  dataDir: string,
  expectedPid: number,
  expectedOwnerToken: string,
): boolean {
  const current = readIpcDescriptor(dataDir);
  if (!current) return false;
  if (
    current.pid !== expectedPid ||
    !tokensMatch(current.ownerToken, expectedOwnerToken)
  ) {
    return false;
  }
  const targetPath = getIpcDescriptorPath(dataDir);
  try {
    unlinkSync(targetPath);
    return true;
  } catch {
    return false;
  }
}
