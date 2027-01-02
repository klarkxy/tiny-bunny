import { type ChildProcess, execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileDefaultAsync = promisify(execFile);

const WIN32_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]/u;
const DEFAULT_TASKKILL_TIMEOUT_MS = 10_000;
const MAX_TASKKILL_FALLBACK_BUFFER_MS = 300;

export type ProcessTreeChild = Pick<
  ChildProcess,
  'pid' | 'kill' | 'exitCode' | 'signalCode'
>;

export interface ProcessTreeExecOptions {
  readonly windowsHide: boolean;
  readonly timeout: number;
}

export interface ProcessTreeSignalDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly taskkillTimeoutMs?: number;
  readonly execFileAsync?: (
    file: string,
    args: readonly string[],
    options: ProcessTreeExecOptions,
  ) => Promise<unknown>;
  readonly killProcess?: (
    pid: number,
    signal?: NodeJS.Signals | number,
  ) => boolean;
}

/**
 * Computes a `taskkill.exe` timeout strictly shorter than the caller's exit-wait window,
 * reserving a small buffer for `child.kill('SIGKILL')` fallback and `'exit'` event delivery.
 */
export function computeTaskkillTimeoutMs(
  killWaitMs: number,
  overrideTimeoutMs?: number,
): number {
  const safeWaitMs = Math.max(1, Math.floor(killWaitMs));
  const fallbackBufferMs = Math.min(
    MAX_TASKKILL_FALLBACK_BUFFER_MS,
    Math.floor(safeWaitMs / 3),
  );
  const maxTaskkillMs = Math.max(1, safeWaitMs - fallbackBufferMs);
  if (
    overrideTimeoutMs !== undefined &&
    Number.isFinite(overrideTimeoutMs) &&
    overrideTimeoutMs > 0
  ) {
    return Math.max(1, Math.min(Math.floor(overrideTimeoutMs), maxTaskkillMs));
  }
  return maxTaskkillMs;
}

async function execFileWithTimeout(
  execFileImpl: NonNullable<ProcessTreeSignalDeps['execFileAsync']>,
  file: string,
  args: readonly string[],
  options: ProcessTreeExecOptions,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const execPromise = Promise.resolve().then(() =>
    execFileImpl(file, args, options),
  );
  // Prevent unhandled rejection if the timeout wins the race and execPromise rejects later.
  execPromise.catch(() => {});
  try {
    return await Promise.race([
      execPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(`taskkill.exe timed out after ${options.timeout}ms`),
          );
        }, options.timeout);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * Resolves Windows `%SystemRoot%` anchored to a real drive-rooted path, falling back to `C:\\Windows`.
 */
export function resolveWindowsSystemRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw = getEnvCaseInsensitive(env, 'SystemRoot')?.trim() || 'C:\\Windows';
  return WIN32_DRIVE_ROOT_RE.test(raw) && !/[\0\r\n]/u.test(raw)
    ? path.win32.normalize(raw)
    : 'C:\\Windows';
}

/**
 * Resolves `taskkill.exe` via absolute `%SystemRoot%\\System32\\taskkill.exe` (never via PATH/cwd).
 */
export function resolveWindowsTaskkillPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return path.win32.join(
    resolveWindowsSystemRoot(env),
    'System32',
    'taskkill.exe',
  );
}

function isChildStillRunning(child: ProcessTreeChild): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * Sends a signal to a POSIX process group (`-pid`) when available, falling back to `child.kill(signal)`.
 * Should only be called on POSIX platforms where the child was spawned with `detached: true`.
 */
export function signalPosixProcessTree(
  child: ProcessTreeChild,
  signal: NodeJS.Signals,
  deps?: Pick<ProcessTreeSignalDeps, 'platform' | 'killProcess'>,
): void {
  if (!isChildStillRunning(child)) return;

  const platform = deps?.platform ?? process.platform;
  const killProcess = deps?.killProcess ?? process.kill;
  const pid = child.pid;

  if (
    platform !== 'win32' &&
    typeof pid === 'number' &&
    Number.isInteger(pid) &&
    pid > 0
  ) {
    try {
      killProcess(-pid, signal);
      return;
    } catch {
      // Fall back to signalling the direct child PID if process-group signalling fails.
    }
  }

  try {
    child.kill(signal);
  } catch {
    // Ignore signal errors if the child is already exiting.
  }
}

/**
 * Forcefully terminates a Core child and all of its descendants.
 *
 * - On Windows (`win32`), invokes `%SystemRoot%\\System32\\taskkill.exe /PID <pid> /T /F`
 *   with `windowsHide: true`, falling back to `child.kill('SIGKILL')` if `taskkill.exe` fails.
 * - On POSIX, signals the process group (`-pid`) with `SIGKILL`, falling back to `child.kill('SIGKILL')`.
 */
export async function terminateProcessTree(
  child: ProcessTreeChild,
  deps?: ProcessTreeSignalDeps,
): Promise<void> {
  if (!isChildStillRunning(child)) return;

  const platform = deps?.platform ?? process.platform;
  const pid = child.pid;

  if (platform === 'win32') {
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      const execFileImpl = deps?.execFileAsync ?? execFileDefaultAsync;
      const taskkillTimeoutMs =
        deps?.taskkillTimeoutMs !== undefined &&
        Number.isFinite(deps.taskkillTimeoutMs) &&
        deps.taskkillTimeoutMs > 0
          ? Math.max(1, Math.floor(deps.taskkillTimeoutMs))
          : DEFAULT_TASKKILL_TIMEOUT_MS;
      try {
        await execFileWithTimeout(
          execFileImpl,
          resolveWindowsTaskkillPath(deps?.env),
          ['/PID', String(pid), '/T', '/F'],
          {
            windowsHide: true,
            timeout: taskkillTimeoutMs,
          },
        );
        return;
      } catch {
        // Fall back to direct child kill below if taskkill.exe fails or times out.
      }
    }
    if (isChildStillRunning(child)) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore final kill errors.
      }
    }
    return;
  }

  const killProcess = deps?.killProcess ?? process.kill;
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
    try {
      killProcess(-pid, 'SIGKILL');
      return;
    } catch {
      // Fall back to signalling the direct child PID below.
    }
  }

  if (isChildStillRunning(child)) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore final kill errors.
    }
  }
}
