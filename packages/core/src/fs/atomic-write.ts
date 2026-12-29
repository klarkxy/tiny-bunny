import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

const MAX_RENAME_ATTEMPTS = 5;
const RETRYABLE_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export interface AtomicWriteFsOps {
  readonly mkdirSync?: typeof mkdirSync;
  readonly writeFileSync?: typeof writeFileSync;
  readonly chmodSync?: typeof chmodSync;
  readonly renameSync?: typeof renameSync;
  readonly existsSync?: typeof existsSync;
  readonly unlinkSync?: typeof unlinkSync;
  readonly sleepSync?: (ms: number) => void;
}

export interface AtomicWriteOptions {
  /** Optional POSIX file mode applied on write and enforced via best-effort `chmodSync`. */
  readonly mode?: number;
  /** Optional sibling temp-file filename prefix (always ends with `.tmp`). */
  readonly tempPrefix?: string;
  /** Optional filesystem/backoff overrides for deterministic verification tests. */
  readonly fsOps?: AtomicWriteFsOps;
}

function busyWaitMs(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Brief synchronous backoff for transient Windows rename locks.
  }
}

/**
 * Atomically writes UTF-8 text to `filePath` via a sibling `.tmp` file + rename.
 *
 * Ensures the parent directory exists, applies optional `mode` with best-effort `chmodSync`,
 * retries transient Windows rename locks (`EPERM`/`EBUSY`/`EACCES`, up to 5 attempts with
 * `20 * attempt` ms backoff), and removes the temp file on any write or rename failure.
 */
export function writeTextAtomic(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): void {
  const fsOps = options?.fsOps;
  const mkdir = fsOps?.mkdirSync ?? mkdirSync;
  const writeFile = fsOps?.writeFileSync ?? writeFileSync;
  const chmod = fsOps?.chmodSync ?? chmodSync;
  const rename = fsOps?.renameSync ?? renameSync;
  const exists = fsOps?.existsSync ?? existsSync;
  const unlink = fsOps?.unlinkSync ?? unlinkSync;
  const sleep = fsOps?.sleepSync ?? busyWaitMs;

  const dir = path.dirname(filePath);
  mkdir(dir, { recursive: true });

  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tempPath = options?.tempPrefix
    ? path.join(dir, `${options.tempPrefix}${suffix}`)
    : `${filePath}.${suffix}`;

  const mode = options?.mode;

  try {
    writeFile(tempPath, content, {
      encoding: 'utf8',
      ...(mode !== undefined ? { mode } : {}),
    });
    if (mode !== undefined) {
      try {
        chmod(tempPath, mode);
      } catch {
        // Best-effort on Windows / filesystems without POSIX chmod.
      }
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_RENAME_ATTEMPTS; attempt += 1) {
      try {
        rename(tempPath, filePath);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (
          attempt < MAX_RENAME_ATTEMPTS &&
          code !== undefined &&
          RETRYABLE_RENAME_ERROR_CODES.has(code)
        ) {
          sleep(20 * attempt);
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  } catch (error) {
    try {
      if (exists(tempPath)) unlink(tempPath);
    } catch {
      // Ignore cleanup errors after write/rename failure.
    }
    throw error;
  }
}

/**
 * Atomically writes pretty-printed JSON (`JSON.stringify(data, null, 2) + '\n'`) to `filePath`.
 */
export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  options?: AtomicWriteOptions,
): void {
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  writeTextAtomic(filePath, payload, options);
}
