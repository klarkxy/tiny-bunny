import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { writeIpcDescriptorAtomic } from '../server/ipc-descriptor.js';
import { writeJsonAtomic, writeTextAtomic } from './atomic-write.js';

function createErrnoError(
  code: string,
  message: string,
): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function listTmpFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

/**
 * Focused verification suite for the shared `packages/core/src/fs/atomic-write.ts` utility.
 */
export function verifyAtomicWrite(baseDir: string): void {
  const root = path.join(baseDir, 'atomic-write-verify');
  mkdirSync(root, { recursive: true });

  // 1. Atomic text write creates nested parent dirs, overwrites cleanly, leaves no .tmp files.
  const nestedTextPath = path.join(root, 'nested', 'dir', 'agent.md');
  writeTextAtomic(nestedTextPath, '# Agent v1\n', {
    tempPrefix: '.agent-md-tmp-',
  });
  assert.equal(readFileSync(nestedTextPath, 'utf8'), '# Agent v1\n');
  assert.deepEqual(listTmpFiles(path.dirname(nestedTextPath)), []);

  writeTextAtomic(nestedTextPath, '# Agent v2\n', {
    tempPrefix: '.agent-md-tmp-',
  });
  assert.equal(readFileSync(nestedTextPath, 'utf8'), '# Agent v2\n');
  assert.deepEqual(listTmpFiles(path.dirname(nestedTextPath)), []);

  // 2. Atomic JSON write formats with 2-space indent + trailing newline and honors tempPrefix + .tmp suffix.
  const jsonDir = path.join(root, 'json');
  const jsonPath = path.join(jsonDir, 'state.json');
  const seenTempNames: string[] = [];
  writeJsonAtomic(
    jsonPath,
    { ok: true, count: 42 },
    {
      tempPrefix: '.custom-prefix.',
      fsOps: {
        renameSync(src, dest) {
          seenTempNames.push(path.basename(String(src)));
          renameSync(src, dest);
        },
      },
    },
  );
  assert.equal(
    readFileSync(jsonPath, 'utf8'),
    `${JSON.stringify({ ok: true, count: 42 }, null, 2)}\n`,
  );
  assert.equal(seenTempNames.length, 1);
  const firstTempName = seenTempNames[0];
  assert.ok(
    firstTempName?.startsWith('.custom-prefix.'),
    `Expected tempPrefix, got ${firstTempName}`,
  );
  assert.ok(
    firstTempName?.endsWith('.tmp'),
    `Expected .tmp suffix, got ${firstTempName}`,
  );
  assert.deepEqual(listTmpFiles(jsonDir), []);

  // 3. 0o600 permission enforcement (including chmodSync enforcement and best-effort chmodSync tolerance).
  const secretPath = path.join(root, 'secrets.json');
  let chmodCalledMode: number | undefined;
  writeJsonAtomic(
    secretPath,
    { apiKey: 'secret-value' },
    {
      mode: 0o600,
      fsOps: {
        writeFileSync(file, data) {
          // Simulate wider initial mode (0o644) to verify chmodSync enforces 0o600.
          writeFileSync(file, data, { encoding: 'utf8', mode: 0o644 });
        },
        chmodSync(file, mode) {
          chmodCalledMode = Number(mode);
          chmodSync(file, mode);
        },
      },
    },
  );
  assert.equal(chmodCalledMode, 0o600, 'chmodSync must be called with 0o600');
  if (process.platform !== 'win32') {
    assert.equal(
      statSync(secretPath).mode & 0o777,
      0o600,
      'chmodSync must tighten 0o644 file to 0o600 on POSIX',
    );
  }

  const realSecretPath = path.join(root, 'secrets-real.json');
  writeJsonAtomic(realSecretPath, { apiKey: 'real-secret' }, { mode: 0o600 });
  if (process.platform !== 'win32') {
    assert.equal(
      statSync(realSecretPath).mode & 0o777,
      0o600,
      '0o600 permissions must be enforced on POSIX',
    );
  }

  // Best-effort chmodSync: throwing chmodSync must not fail the write.
  const winLikeSecretPath = path.join(root, 'secrets-winlike.json');
  writeJsonAtomic(
    winLikeSecretPath,
    { ok: true },
    {
      mode: 0o600,
      fsOps: {
        chmodSync() {
          throw createErrnoError('ENOTSUP', 'chmod unsupported');
        },
      },
    },
  );
  assert.deepEqual(JSON.parse(readFileSync(winLikeSecretPath, 'utf8')), {
    ok: true,
  });

  // 4. Temp-file cleanup on writeFileSync failure (e.g. partial write before error).
  const writeFailDir = path.join(root, 'write-fail');
  const writeFailPath = path.join(writeFailDir, 'broken.json');
  assert.throws(
    () =>
      writeJsonAtomic(
        writeFailPath,
        { broken: true },
        {
          fsOps: {
            writeFileSync(file) {
              writeFileSync(file, 'partial', 'utf8');
              throw createErrnoError('ENOSPC', 'simulated disk full');
            },
          },
        },
      ),
    (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOSPC',
  );
  assert.deepEqual(
    listTmpFiles(writeFailDir),
    [],
    'Temp file must be cleaned up on writeFileSync failure',
  );

  // 5. Temp-file cleanup on non-retryable renameSync error (no retries, zero sleeps).
  const nonRetryDir = path.join(root, 'non-retry');
  const nonRetryPath = path.join(nonRetryDir, 'file.json');
  let nonRetryAttempts = 0;
  const nonRetrySleeps: number[] = [];
  assert.throws(
    () =>
      writeJsonAtomic(
        nonRetryPath,
        { test: 1 },
        {
          fsOps: {
            renameSync() {
              nonRetryAttempts += 1;
              throw createErrnoError('EXDEV', 'cross-device link');
            },
            sleepSync(ms) {
              nonRetrySleeps.push(ms);
            },
          },
        },
      ),
    (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EXDEV',
  );
  assert.equal(nonRetryAttempts, 1, 'Non-retryable error must not retry');
  assert.deepEqual(nonRetrySleeps, []);
  assert.deepEqual(
    listTmpFiles(nonRetryDir),
    [],
    'Temp file must be cleaned up on rename failure',
  );

  // 6. Retry handling on EPERM, EBUSY, EACCES succeeds on attempt 4 with [20, 40, 60] ms backoff.
  const retryOkDir = path.join(root, 'retry-ok');
  const retryOkPath = path.join(retryOkDir, 'retried.json');
  const transientCodes = ['EPERM', 'EBUSY', 'EACCES'] as const;
  let retryOkAttempt = 0;
  const retryOkSleeps: number[] = [];
  writeJsonAtomic(
    retryOkPath,
    { recovered: true },
    {
      fsOps: {
        renameSync(src, dest) {
          retryOkAttempt += 1;
          const code = transientCodes[retryOkAttempt - 1];
          if (code) {
            throw createErrnoError(code, `simulated ${code}`);
          }
          renameSync(src, dest);
        },
        sleepSync(ms) {
          retryOkSleeps.push(ms);
        },
      },
    },
  );
  assert.equal(retryOkAttempt, 4);
  assert.deepEqual(retryOkSleeps, [20, 40, 60]);
  assert.deepEqual(JSON.parse(readFileSync(retryOkPath, 'utf8')), {
    recovered: true,
  });
  assert.deepEqual(listTmpFiles(retryOkDir), []);

  // 7. Exhausting 5 retryable rename attempts rethrows and cleans up temp file.
  const retryFailDir = path.join(root, 'retry-fail');
  const retryFailPath = path.join(retryFailDir, 'locked.json');
  let retryFailAttempts = 0;
  const retryFailSleeps: number[] = [];
  assert.throws(
    () =>
      writeJsonAtomic(
        retryFailPath,
        { locked: true },
        {
          fsOps: {
            renameSync() {
              retryFailAttempts += 1;
              throw createErrnoError('EBUSY', 'simulated persistent lock');
            },
            sleepSync(ms) {
              retryFailSleeps.push(ms);
            },
          },
        },
      ),
    (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EBUSY',
  );
  assert.equal(retryFailAttempts, 5, 'Must attempt rename exactly 5 times');
  assert.deepEqual(retryFailSleeps, [20, 40, 60, 80]);
  assert.deepEqual(
    listTmpFiles(retryFailDir),
    [],
    'Temp file must be cleaned up after exhausting retries',
  );

  // 8. writeIpcDescriptorAtomic preserves contract, return value, and 0o600 mode.
  const ipcDir = path.join(root, 'ipc-test');
  const ipcTarget = writeIpcDescriptorAtomic(ipcDir, {
    schemaVersion: 1,
    pid: process.pid,
    port: 12345,
    origin: 'http://127.0.0.1:12345',
    ownerToken: 'a'.repeat(64),
    startedAt: new Date().toISOString(),
  });
  assert.equal(ipcTarget, path.join(ipcDir, 'ipc.json'));
  assert.deepEqual(listTmpFiles(ipcDir), []);
  if (process.platform !== 'win32') {
    assert.equal(statSync(ipcTarget).mode & 0o777, 0o600);
  }
}
