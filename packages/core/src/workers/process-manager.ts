import {
  type ChildProcess,
  execFile,
  type SpawnOptions,
  spawn,
} from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeJsonAtomic } from '../fs/atomic-write.js';
import type { ProcessOwnership } from './contracts.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_STDERR_RING_BYTES = 64 * 1024;
export const DEFAULT_CANCEL_GRACE_MS = 3_000;
export const DEFAULT_PID_START_TIME_TOLERANCE_MS = 2_000;

export interface ActiveRunRecord {
  readonly runId: string;
  readonly pid: number;
  readonly processStartTimeMs: number;
  readonly ownership: ProcessOwnership;
  readonly startedAt: string;
}

interface ActiveRunsFile {
  readonly schemaVersion: 1;
  readonly runs: readonly ActiveRunRecord[];
}

export interface ResolvedSafeCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly envPatch: Readonly<Record<string, string>>;
  readonly unpackedFromShim: boolean;
  /** Core-private canonical executable path; NEVER expose to Renderer. */
  readonly resolvedExecutable: string;
}

export interface SpawnManagedProcessOptions {
  readonly runId: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly ownership: ProcessOwnership;
  /** If true, immediately closes `child.stdin` after writing optional `stdinText`. */
  readonly closeStdinImmediately?: boolean;
  /** Optional text written to `child.stdin` before closing (when `closeStdinImmediately` is true). */
  readonly stdinText?: string;
  /** Max bytes retained in the rolling stderr ring buffer (default 64KB). */
  readonly maxStderrBytes?: number;
  readonly cancelGraceMs?: number;
  readonly onStdout?: (chunk: Buffer) => void;
  readonly onStderr?: (chunk: Buffer) => void;
  /** Optional protocol-level graceful cancel hook (e.g. ACP `session/cancel` or `turn/interrupt`). */
  readonly onGracefulCancel?: (reason?: string) => Promise<void> | void;
  /** Optional override for Node executable when unpacking `.cmd`/`.ps1` shims. */
  readonly nodeExecutable?: string;
}

export interface ManagedProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrTail: string;
  readonly stderrTruncated: boolean;
  readonly killedByCancel: boolean;
}

export interface ManagedProcessHandle {
  readonly runId: string;
  readonly pid: number;
  readonly ownership: ProcessOwnership;
  readonly resolvedCommand: ResolvedSafeCommand;
  readonly child: ChildProcess;
  readonly exit: Promise<ManagedProcessExit>;
  getStderrTail(): {
    readonly text: string;
    readonly bytes: number;
    readonly totalBytes: number;
    readonly truncated: boolean;
  };
  /**
   * Cancels the active turn/run respecting `processOwnership`:
   * - `per-run` / `per-session`: graceful hook -> grace window -> tree kill (`taskkill /T /F` / PGID) -> await exit.
   * - `pooled-daemon`: graceful hook ONLY; NEVER kills the shared daemon PID!
   */
  cancel(reason?: string): Promise<{ readonly confirmed: boolean }>;
  /** Force-terminates the OS process tree (used for pool teardown/idle TTL, never single-turn cancel). */
  terminateTree(reason?: string): Promise<{ readonly confirmed: boolean }>;
}

export interface OrphanRecoveryAction {
  readonly runId: string;
  readonly pid: number;
  readonly ownership: ProcessOwnership;
  readonly outcome:
    | 'killed'
    | 'already-exited'
    | 'skipped-pid-reused'
    | 'skipped-start-time-unverifiable'
    | 'skipped-pooled-daemon';
}

export interface WindowsSafeProcessManagerOptions {
  readonly dataDir: string;
  readonly pidStartTimeToleranceMs?: number;
  /** Optional override for deterministic PID start-time tests. */
  readonly queryProcessStartTimeMs?: (
    pid: number,
  ) => Promise<number | undefined>;
  /** Optional override for checking whether a PID currently exists. */
  readonly isPidAlive?: (pid: number) => boolean;
  /** Optional override for killing a process tree (defaults to real OS tree kill). */
  readonly killProcessTree?: (pid: number) => Promise<void>;
}

/**
 * Bounded byte ring buffer that continuously drains child stderr so noisy processes
 * can NEVER deadlock on a full 64KB OS pipe buffer.
 */
export class BoundedByteRingBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private currentBytes = 0;
  private totalReceived = 0;

  constructor(maxBytes = DEFAULT_STDERR_RING_BYTES) {
    this.maxBytes = Math.max(256, Math.trunc(maxBytes));
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalReceived += chunk.length;
    if (chunk.length >= this.maxBytes) {
      this.chunks = [Buffer.from(chunk.subarray(chunk.length - this.maxBytes))];
      this.currentBytes = this.maxBytes;
      return;
    }
    this.chunks.push(Buffer.from(chunk));
    this.currentBytes += chunk.length;
    while (this.currentBytes > this.maxBytes && this.chunks.length > 0) {
      const head = this.chunks[0];
      if (!head) break;
      const overflow = this.currentBytes - this.maxBytes;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.currentBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.currentBytes -= overflow;
      }
    }
  }

  get truncated(): boolean {
    return this.totalReceived > this.maxBytes;
  }

  get byteLength(): number {
    return this.currentBytes;
  }

  get totalBytes(): number {
    return this.totalReceived;
  }

  toString(): string {
    if (this.chunks.length === 0) return '';
    return Buffer.concat(this.chunks, this.currentBytes).toString('utf8');
  }
}

function isFileSafe(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveExecutableOnPath(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;

  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  const pathextRaw =
    platform === 'win32'
      ? env.PATHEXT || env.PathExt || '.EXE;.COM;.CMD;.BAT;.PS1'
      : '';
  const extensions =
    platform === 'win32'
      ? pathextRaw
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];

  const hasKnownExt =
    platform === 'win32' && /\.[a-z0-9]{1,8}$/iu.test(path.basename(trimmed));

  const tryBase = (base: string): string | undefined => {
    // On Windows, probe PATHEXT (.EXE/.COM/.CMD/.BAT/.PS1) BEFORE bare extensionless files so
    // global npm/pnpm shims resolve `<bin>.cmd` rather than the sibling POSIX `#!/bin/sh` file.
    if (platform === 'win32' && !hasKnownExt) {
      for (const ext of extensions) {
        const candidate = `${base}${ext.toLowerCase()}`;
        if (isFileSafe(candidate)) return path.resolve(candidate);
        const upperCandidate = `${base}${ext.toUpperCase()}`;
        if (isFileSafe(upperCandidate)) return path.resolve(upperCandidate);
      }
    }
    if (isFileSafe(base)) return path.resolve(base);
    return undefined;
  };

  if (hasSeparator || path.isAbsolute(trimmed)) {
    return tryBase(trimmed);
  }

  const pathVar = env.PATH ?? env.Path ?? process.env.PATH ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  for (const dir of pathVar.split(delimiter)) {
    const cleanDir = dir.trim().replace(/^"|"$/gu, '');
    if (!cleanDir) continue;
    const found = tryBase(path.join(cleanDir, trimmed));
    if (found) return found;
  }
  return undefined;
}

function resolveNodeForShim(
  shimDir: string,
  env: Readonly<Record<string, string | undefined>>,
  overrideNodeExecutable?: string,
): { readonly executable: string; readonly envPatch: Record<string, string> } {
  if (overrideNodeExecutable?.trim()) {
    return { executable: overrideNodeExecutable.trim(), envPatch: {} };
  }
  const siblingName = process.platform === 'win32' ? 'node.exe' : 'node';
  const siblingNode = path.join(shimDir, siblingName);
  if (isFileSafe(siblingNode)) {
    return { executable: siblingNode, envPatch: {} };
  }
  const envNode = env.TINY_BUNNY_NODE_BIN?.trim();
  if (envNode && isFileSafe(envNode)) {
    return { executable: envNode, envPatch: {} };
  }
  const pathNode = resolveExecutableOnPath(siblingName, env, process.platform);
  if (pathNode) {
    return { executable: pathNode, envPatch: {} };
  }
  // Fallback to current runtime binary; if Electron, scope ELECTRON_RUN_AS_NODE strictly to this child.
  const envPatch: Record<string, string> = {};
  if (typeof process.versions.electron === 'string') {
    envPatch.ELECTRON_RUN_AS_NODE = '1';
  }
  return { executable: process.execPath, envPatch };
}

function normalizeShimRelativePath(shimDir: string, rawToken: string): string {
  const unquoted = rawToken.trim().replace(/^["']|["']$/gu, '');
  const replaced = unquoted
    .replace(/%~dp0[\\/]?/giu, '')
    .replace(/%dp0%[\\/]?/giu, '')
    .replace(/\$basedir[\\/]?/giu, '');
  const segments = replaced.split(/[\\/]+/u).filter(Boolean);
  if (
    path.isAbsolute(unquoted) &&
    !unquoted.startsWith('%') &&
    !unquoted.startsWith('$')
  ) {
    return path.resolve(unquoted);
  }
  return path.resolve(shimDir, ...segments);
}

function findLastRegexMatch(
  content: string,
  pattern: RegExp,
): RegExpExecArray | null {
  let lastMatch: RegExpExecArray | null = null;
  for (
    let match = pattern.exec(content);
    match !== null;
    match = pattern.exec(content)
  ) {
    lastMatch = match;
  }
  return lastMatch;
}

const FORBIDDEN_UNPACKED_SHIM_EXTS = new Set(['.cmd', '.bat', '.ps1']);

/**
 * Unpacks a Windows `.cmd` / `.bat` npm/pnpm shim into its direct `.exe` target or Node.js
 * entry script (`.js`/`.mjs`/`.cjs` or extensionless node-invoked CLI script) + static args
 * so `spawn` ALWAYS executes with `shell: false, windowsHide: true` (CVE-2024-27980 safe).
 */
export function unpackCmdShim(
  shimPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrideNodeExecutable?: string,
): ResolvedSafeCommand {
  const absShim = path.resolve(shimPath);
  const shimDir = path.dirname(absShim);
  const content = readFileSync(absShim, 'utf8');

  // 1. Direct `.exe` binary target wrapped by a pnpm/npm `.cmd` shim (e.g. `"%~dp0\..\biome.exe" %*`).
  const directExeMatch = findLastRegexMatch(
    content,
    /(?:^|[\r\n&|]\s*)"([^"]*(?:%~?dp0%?|[\\/])[^"]+\.exe)"\s*([^%\r\n]*?)%\*/giu,
  );
  if (directExeMatch?.[1]) {
    const exePath = normalizeShimRelativePath(shimDir, directExeMatch[1]);
    if (
      isFileSafe(exePath) &&
      path.basename(exePath).toLowerCase() !== 'node.exe'
    ) {
      const rawExtra = (directExeMatch[2] ?? '').trim();
      const extraShimArgs = rawExtra
        ? rawExtra
            .split(/\s+/u)
            .map((tok) => tok.replace(/^"|"$/gu, ''))
            .filter((tok) => tok.length > 0 && !tok.includes('%'))
        : [];
      return {
        executable: exePath,
        args: extraShimArgs,
        envPatch: {},
        unpackedFromShim: true,
        resolvedExecutable: exePath,
      };
    }
  }

  // 2. Match npm/pnpm cmd-shim invocations referencing a JS entry (.js/.mjs/.cjs) before `%*`.
  let lastMatch = findLastRegexMatch(
    content,
    /"([^"]*(?:%~?dp0%?|[\\/])[^"]+\.(?:m?js|cjs))"\s*([^%\r\n]*?)%\*/giu,
  );

  // 3. Fallback for unquoted JS entry path in simple custom `.cmd` shims.
  if (!lastMatch) {
    lastMatch = findLastRegexMatch(
      content,
      /(?:^|\s)([^\s"&|]+\.(?:m?js|cjs))\s*([^%\r\n]*?)%\*/giu,
    );
  }

  // 4. Real pnpm/npm `.cmd` shims referencing an extensionless Node entry script
  //    (e.g. `"%_prog%" "%dp0%\..\pkg\bin\cli" %*` or `node "%~dp0\..\pkg\bin\acorn" %*`).
  if (!lastMatch) {
    lastMatch = findLastRegexMatch(
      content,
      /(?:node(?:\.exe)?|"%_prog%"|"%~?dp0%?\\node\.exe")\s+"([^"]*(?:%~?dp0%?|[\\/])[^"]+)"\s*([^%\r\n]*?)%\*/giu,
    );
  }

  if (!lastMatch?.[1]) {
    throw new Error(
      `UNSAFE_SHIM_UNPACK_FAILED: Unable to extract executable or Node.js entry script from "${absShim}" (refusing shell: true).`,
    );
  }

  const entryPath = normalizeShimRelativePath(shimDir, lastMatch[1]);
  const entryExt = path.extname(entryPath).toLowerCase();
  if (FORBIDDEN_UNPACKED_SHIM_EXTS.has(entryExt) || !isFileSafe(entryPath)) {
    throw new Error(
      `UNSAFE_SHIM_UNPACK_FAILED: Unpacked entry "${entryPath}" from "${absShim}" does not exist or is an unsafe script type.`,
    );
  }

  const rawExtra = (lastMatch[2] ?? '').trim();
  const extraShimArgs = rawExtra
    ? rawExtra
        .split(/\s+/u)
        .map((tok) => tok.replace(/^"|"$/gu, ''))
        .filter((tok) => tok.length > 0 && !tok.includes('%'))
    : [];

  if (entryExt === '.exe') {
    return {
      executable: entryPath,
      args: extraShimArgs,
      envPatch: {},
      unpackedFromShim: true,
      resolvedExecutable: entryPath,
    };
  }

  const nodeInfo = resolveNodeForShim(shimDir, env, overrideNodeExecutable);
  return {
    executable: nodeInfo.executable,
    args: [entryPath, ...extraShimArgs],
    envPatch: nodeInfo.envPatch,
    unpackedFromShim: true,
    resolvedExecutable: entryPath,
  };
}

/**
 * Unpacks a PowerShell `.ps1` npm/pnpm shim into its direct `.exe` target or Node.js entry script
 * (`.js`/`.mjs`/`.cjs` or extensionless node-invoked CLI script) so `spawn` never invokes
 * `powershell.exe` or `shell: true`.
 */
export function unpackPs1Shim(
  shimPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrideNodeExecutable?: string,
): ResolvedSafeCommand {
  const absShim = path.resolve(shimPath);
  const shimDir = path.dirname(absShim);
  const content = readFileSync(absShim, 'utf8');

  const directExeMatch = findLastRegexMatch(
    content,
    /&\s*"([^"]*(?:\$basedir|[\\/])[^"]+\.exe)"\s*([^$\r\n]*?)\$args/giu,
  );
  if (directExeMatch?.[1]) {
    const exePath = normalizeShimRelativePath(shimDir, directExeMatch[1]);
    if (
      isFileSafe(exePath) &&
      path.basename(exePath).toLowerCase() !== 'node.exe'
    ) {
      const rawExtra = (directExeMatch[2] ?? '').trim();
      const extraShimArgs = rawExtra
        ? rawExtra
            .split(/\s+/u)
            .map((tok) => tok.replace(/^["']|["']$/gu, ''))
            .filter((tok) => tok.length > 0 && !tok.includes('$'))
        : [];
      return {
        executable: exePath,
        args: extraShimArgs,
        envPatch: {},
        unpackedFromShim: true,
        resolvedExecutable: exePath,
      };
    }
  }

  let lastMatch = findLastRegexMatch(
    content,
    /"([^"]*(?:\$basedir|[\\/])[^"]+\.(?:m?js|cjs))"\s*([^$\r\n]*?)\$args/giu,
  );

  if (!lastMatch) {
    lastMatch = findLastRegexMatch(
      content,
      /&\s*"[^"]*node[^"]*"\s+"([^"]*(?:\$basedir|[\\/])[^"]+)"\s*([^$\r\n]*?)\$args/giu,
    );
  }

  if (!lastMatch?.[1]) {
    throw new Error(
      `UNSAFE_SHIM_UNPACK_FAILED: Unable to extract executable or Node.js entry script from "${absShim}" (refusing shell: true).`,
    );
  }

  const entryPath = normalizeShimRelativePath(shimDir, lastMatch[1]);
  const entryExt = path.extname(entryPath).toLowerCase();
  if (FORBIDDEN_UNPACKED_SHIM_EXTS.has(entryExt) || !isFileSafe(entryPath)) {
    throw new Error(
      `UNSAFE_SHIM_UNPACK_FAILED: Unpacked entry "${entryPath}" from "${absShim}" does not exist or is an unsafe script type.`,
    );
  }

  const rawExtra = (lastMatch[2] ?? '').trim();
  const extraShimArgs = rawExtra
    ? rawExtra
        .split(/\s+/u)
        .map((tok) => tok.replace(/^["']|["']$/gu, ''))
        .filter((tok) => tok.length > 0 && !tok.includes('$'))
    : [];

  const nodeInfo = resolveNodeForShim(shimDir, env, overrideNodeExecutable);
  return {
    executable: nodeInfo.executable,
    args: [entryPath, ...extraShimArgs],
    envPatch: nodeInfo.envPatch,
    unpackedFromShim: true,
    resolvedExecutable: entryPath,
  };
}

/**
 * Resolves any executable or npm `.cmd`/`.bat`/`.ps1` shim into a direct `shell: false`
 * command invocation safe against Windows CVE-2024-27980 (`EINVAL` / `cmd.exe` injection).
 */
export function resolveWindowsSafeCommand(
  command: string,
  args: readonly string[] = [],
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrideNodeExecutable?: string,
  platform: NodeJS.Platform = process.platform,
): ResolvedSafeCommand {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('Command must be a non-empty string without null bytes.');
  }

  const resolved = resolveExecutableOnPath(trimmed, env, platform) ?? trimmed;
  const ext = path.extname(resolved).toLowerCase();

  if (ext === '.cmd' || ext === '.bat') {
    const unpacked = unpackCmdShim(resolved, env, overrideNodeExecutable);
    return {
      ...unpacked,
      args: [...unpacked.args, ...args],
    };
  }
  if (ext === '.ps1') {
    const unpacked = unpackPs1Shim(resolved, env, overrideNodeExecutable);
    return {
      ...unpacked,
      args: [...unpacked.args, ...args],
    };
  }

  return {
    executable: resolved,
    args: [...args],
    envPatch: {},
    unpackedFromShim: false,
    resolvedExecutable: resolved,
  };
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists even though we lack signal permissions.
    return code === 'EPERM';
  }
}

let cachedLinuxBootTimeSec: number | undefined;

function readLinuxBootTimeSec(): number | undefined {
  if (cachedLinuxBootTimeSec !== undefined) return cachedLinuxBootTimeSec;
  try {
    const stat = readFileSync('/proc/stat', 'utf8');
    const match = /^btime\s+(\d+)/mu.exec(stat);
    if (match?.[1]) {
      cachedLinuxBootTimeSec = Number.parseInt(match[1], 10);
      return cachedLinuxBootTimeSec;
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Queries the OS-level process creation timestamp in epoch milliseconds for PID-reuse validation.
 * Returns `undefined` if the process does not exist or its creation time cannot be confirmed.
 */
export async function defaultQueryProcessStartTimeMs(
  pid: number,
): Promise<number | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;

  if (process.platform === 'linux') {
    try {
      const statLine = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = statLine.lastIndexOf(')');
      if (closeParen < 0) return undefined;
      const fields = statLine
        .slice(closeParen + 1)
        .trim()
        .split(/\s+/u);
      // Field 22 in `/proc/<pid>/stat` is index 19 after the comm `)` delimiter.
      const startTicksRaw = fields[19];
      if (!startTicksRaw) return undefined;
      const startTicks = Number.parseInt(startTicksRaw, 10);
      const bootSec = readLinuxBootTimeSec();
      if (!Number.isFinite(startTicks) || bootSec === undefined) {
        return undefined;
      }
      // Linux USER_HZ is 100 ticks/sec across x86_64/arm64.
      return Math.trunc((bootSec + startTicks / 100) * 1_000);
    } catch {
      return undefined;
    }
  }

  if (process.platform === 'win32') {
    try {
      const psScript = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`;
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          windowsHide: true,
          timeout: 5_000,
          maxBuffer: 64 * 1024,
        },
      );
      const trimmed = stdout.trim();
      if (!trimmed) return undefined;
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  // macOS / BSD fallback via `ps -o lstart= -p <pid>`
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      {
        timeout: 3_000,
        maxBuffer: 64 * 1024,
      },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return undefined;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function defaultKillProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000,
      });
    } catch {
      // Process may have exited between check and taskkill.
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
    return;
  }

  // On POSIX, spawned per-run/per-session children use `detached: true` so `-pid` targets the process group.
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Windows-safe external agent process manager:
 * - Unpacks `.cmd`/`.bat`/`.ps1` shims into Node + JS entry so `spawn` ALWAYS uses `shell: false, windowsHide: true`.
 * - Enforces `NO_COLOR=1`, `FORCE_COLOR=0`, `PYTHONUTF8=1`, zero ConPTY, optional immediate `stdin.end()`,
 *   and bounded stderr ring buffers (preventing 64KB pipe deadlocks).
 * - Respects `processOwnership`: `per-run`/`per-session` escalates cancel to tree kill (`taskkill /T /F` / PGID);
 *   `pooled-daemon` NEVER kills shared daemon PID on single-turn cancel.
 * - Persists `active-runs.json` atomically with `{ runId, pid, processStartTimeMs, ownership, startedAt }`
 *   and verifies `processStartTimeMs` on crash recovery to prevent PID-reuse kills.
 */
export class WindowsSafeProcessManager {
  readonly activeRunsPath: string;
  private readonly pidStartTimeToleranceMs: number;
  private readonly queryStartTime: (pid: number) => Promise<number | undefined>;
  private readonly checkPidAlive: (pid: number) => boolean;
  private readonly killTree: (pid: number) => Promise<void>;
  private readonly tracked = new Map<string, ActiveRunRecord>();
  private readonly activeHandles = new Map<string, ManagedProcessHandle>();

  constructor(options: WindowsSafeProcessManagerOptions) {
    this.activeRunsPath = path.join(
      options.dataDir,
      'workers',
      'active-runs.json',
    );
    this.pidStartTimeToleranceMs =
      options.pidStartTimeToleranceMs ?? DEFAULT_PID_START_TIME_TOLERANCE_MS;
    this.queryStartTime =
      options.queryProcessStartTimeMs ?? defaultQueryProcessStartTimeMs;
    this.checkPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.killTree = options.killProcessTree ?? defaultKillProcessTree;
  }

  readPersistedActiveRuns(): readonly ActiveRunRecord[] {
    if (!existsSync(this.activeRunsPath)) return [];
    try {
      const parsed = JSON.parse(
        readFileSync(this.activeRunsPath, 'utf8'),
      ) as Partial<ActiveRunsFile>;
      if (!Array.isArray(parsed.runs)) return [];
      return parsed.runs.filter(
        (entry): entry is ActiveRunRecord =>
          Boolean(entry) &&
          typeof entry.runId === 'string' &&
          typeof entry.pid === 'number' &&
          Number.isInteger(entry.pid) &&
          entry.pid > 0 &&
          typeof entry.processStartTimeMs === 'number' &&
          Number.isFinite(entry.processStartTimeMs) &&
          (entry.ownership === 'per-run' ||
            entry.ownership === 'per-session' ||
            entry.ownership === 'pooled-daemon') &&
          typeof entry.startedAt === 'string',
      );
    } catch {
      return [];
    }
  }

  private persistTrackedRuns(): void {
    const payload: ActiveRunsFile = {
      schemaVersion: 1,
      runs: [...this.tracked.values()],
    };
    writeJsonAtomic(this.activeRunsPath, payload);
  }

  /**
   * Crash-recovery cleanup for persisted `active-runs.json`:
   * Verifies `processStartTimeMs` before terminating any surviving PID so OS PID reuse
   * can NEVER cause killing an unrelated process.
   */
  async recoverOrphanedRuns(options?: {
    readonly killPooledDaemons?: boolean;
  }): Promise<readonly OrphanRecoveryAction[]> {
    const persisted = this.readPersistedActiveRuns();
    if (persisted.length === 0) return [];

    const actions: OrphanRecoveryAction[] = [];
    const remaining: ActiveRunRecord[] = [];

    for (const entry of persisted) {
      if (this.tracked.has(entry.runId)) {
        remaining.push(entry);
        continue;
      }

      if (!this.checkPidAlive(entry.pid)) {
        actions.push({
          runId: entry.runId,
          pid: entry.pid,
          ownership: entry.ownership,
          outcome: 'already-exited',
        });
        continue;
      }

      const liveStartTimeMs = await this.queryStartTime(entry.pid);
      if (liveStartTimeMs === undefined) {
        actions.push({
          runId: entry.runId,
          pid: entry.pid,
          ownership: entry.ownership,
          outcome: 'skipped-start-time-unverifiable',
        });
        continue;
      }

      const driftMs = Math.abs(liveStartTimeMs - entry.processStartTimeMs);
      if (driftMs > this.pidStartTimeToleranceMs) {
        // PID has been reused by a newer unrelated OS process — strictly refuse to kill.
        actions.push({
          runId: entry.runId,
          pid: entry.pid,
          ownership: entry.ownership,
          outcome: 'skipped-pid-reused',
        });
        continue;
      }

      if (
        entry.ownership === 'pooled-daemon' &&
        options?.killPooledDaemons !== true
      ) {
        actions.push({
          runId: entry.runId,
          pid: entry.pid,
          ownership: entry.ownership,
          outcome: 'skipped-pooled-daemon',
        });
        remaining.push(entry);
        continue;
      }

      await this.killTree(entry.pid);
      actions.push({
        runId: entry.runId,
        pid: entry.pid,
        ownership: entry.ownership,
        outcome: 'killed',
      });
    }

    const nextPayload: ActiveRunsFile = {
      schemaVersion: 1,
      runs: [...remaining, ...this.tracked.values()].filter(
        (item, idx, arr) =>
          arr.findIndex((other) => other.runId === item.runId) === idx,
      ),
    };
    writeJsonAtomic(this.activeRunsPath, nextPayload);
    return actions;
  }

  async spawnManaged(
    options: SpawnManagedProcessOptions,
  ): Promise<ManagedProcessHandle> {
    const mergedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) mergedEnv[k] = v;
    }
    for (const [k, v] of Object.entries(options.env ?? {})) {
      if (v === undefined) {
        delete mergedEnv[k];
      } else {
        mergedEnv[k] = v;
      }
    }

    const resolvedCommand = resolveWindowsSafeCommand(
      options.command,
      options.args ?? [],
      mergedEnv,
      options.nodeExecutable,
    );

    const finalEnv: Record<string, string> = {
      ...mergedEnv,
      ...resolvedCommand.envPatch,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      PYTHONUTF8: '1',
    };

    const spawnOpts: SpawnOptions = {
      cwd: options.cwd,
      env: finalEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      // On POSIX, place all managed children (including pooled daemons, without `unref()`) in
      // their own process group so `terminateTree()`/`disposeAll()` kills grandchildren via `-pid`.
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    };

    const child = spawn(
      resolvedCommand.executable,
      [...resolvedCommand.args],
      spawnOpts,
    );

    const stderrRing = new BoundedByteRingBuffer(
      options.maxStderrBytes ?? DEFAULT_STDERR_RING_BYTES,
    );

    // Attach `'error'` and `stdin` error guards IMMEDIATELY after `spawn()` so ENOENT/EACCES
    // or fast-exit EPIPE can NEVER raise an uncaught exception crashing Core.
    let spawnError: Error | undefined;
    let exited = false;
    let killedByCancel = false;
    let settleExit:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | undefined;

    child.stdin?.on('error', () => undefined);
    child.on('error', (err) => {
      spawnError = err;
      stderrRing.append(
        Buffer.from(`\n[spawn error] ${err.message}\n`, 'utf8'),
      );
      settleExit?.(null, null);
    });

    const pid = child.pid;
    if (typeof pid !== 'number' || pid <= 0) {
      // Wait one event-loop turn for Node to deliver the async `'error'` event cleanly.
      const capturedErr =
        spawnError ??
        (await new Promise<Error | undefined>((resolve) => {
          const onErr = (err: Error) => resolve(err);
          child.once('error', onErr);
          setImmediate(() => {
            child.off('error', onErr);
            resolve(spawnError);
          });
        }));
      const detail = capturedErr ? `: ${capturedErr.message}` : '';
      throw new Error(
        `Failed to spawn process "${resolvedCommand.executable}" for run "${options.runId}"${detail}.`,
      );
    }

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      stderrRing.append(buf);
      options.onStderr?.(buf);
    });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      options.onStdout?.(buf);
    });

    if (
      options.stdinText !== undefined &&
      child.stdin &&
      !child.stdin.destroyed
    ) {
      child.stdin.write(options.stdinText, 'utf8');
    }
    if (
      options.closeStdinImmediately &&
      child.stdin &&
      !child.stdin.destroyed
    ) {
      child.stdin.end();
    }

    const exitPromise = new Promise<ManagedProcessExit>((resolve) => {
      const settle = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (exited) return;
        exited = true;
        this.tracked.delete(options.runId);
        this.activeHandles.delete(options.runId);
        try {
          this.persistTrackedRuns();
        } catch {
          // Best-effort cleanup on shutdown.
        }
        resolve({
          code,
          signal,
          stderrTail: stderrRing.toString(),
          stderrTruncated: stderrRing.truncated,
          killedByCancel,
        });
      };
      settleExit = settle;

      if (spawnError) {
        settle(null, null);
        return;
      }
      child.once('close', (code, signal) => settle(code, signal));
    });

    const fallbackStartMs = Date.now();
    const detectedStartMs = await this.queryStartTime(pid).catch(
      () => undefined,
    );
    const processStartTimeMs = detectedStartMs ?? fallbackStartMs;

    if (!exited) {
      this.tracked.set(options.runId, {
        runId: options.runId,
        pid,
        processStartTimeMs,
        ownership: options.ownership,
        startedAt: new Date(processStartTimeMs).toISOString(),
      });
      this.persistTrackedRuns();
    }

    const graceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;

    const terminateTree = async (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      if (exited) return { confirmed: true };
      killedByCancel = true;
      void reason;
      await this.killTree(pid);
      const settled = await Promise.race([
        exitPromise.then(() => true),
        waitMs(5_000).then(() => exited || !this.checkPidAlive(pid)),
      ]);
      return { confirmed: settled };
    };

    const cancel = async (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      if (exited) return { confirmed: true };

      // Pooled daemons NEVER kill the shared daemon PID on single-turn cancellation!
      if (options.ownership === 'pooled-daemon') {
        await Promise.resolve(options.onGracefulCancel?.(reason)).catch(
          () => undefined,
        );
        return { confirmed: true };
      }

      killedByCancel = true;
      try {
        await Promise.resolve(options.onGracefulCancel?.(reason));
      } catch {
        // Proceed to grace + tree kill if graceful hook fails.
      }

      if (exited) return { confirmed: true };

      if (graceMs > 0) {
        const exitedInGrace = await Promise.race([
          exitPromise.then(() => true),
          waitMs(graceMs).then(() => exited),
        ]);
        if (exitedInGrace || exited) {
          return { confirmed: true };
        }
      }

      return terminateTree(reason);
    };

    const handle: ManagedProcessHandle = {
      runId: options.runId,
      pid,
      ownership: options.ownership,
      resolvedCommand,
      child,
      exit: exitPromise,
      getStderrTail: () => ({
        text: stderrRing.toString(),
        bytes: stderrRing.byteLength,
        totalBytes: stderrRing.totalBytes,
        truncated: stderrRing.truncated,
      }),
      cancel,
      terminateTree,
    };

    if (!exited) {
      this.activeHandles.set(options.runId, handle);
    }
    return handle;
  }

  async disposeAll(reason = 'ProcessManager disposed'): Promise<void> {
    const handles = [...this.activeHandles.values()];
    await Promise.allSettled(
      handles.map((handle) => handle.terminateTree(reason)),
    );
    this.tracked.clear();
    this.activeHandles.clear();
    try {
      this.persistTrackedRuns();
    } catch {
      // ignore on teardown
    }
  }
}
