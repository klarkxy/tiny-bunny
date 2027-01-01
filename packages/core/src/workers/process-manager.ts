import {
  type ChildProcess,
  execFile,
  type SpawnOptions,
  spawn,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  existsSync,
  constants as fsConstants,
  readFileSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeJsonAtomic } from '../fs/atomic-write.js';
import type { ProcessOwnership } from './contracts.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_STDERR_RING_BYTES = 64 * 1024;
export const DEFAULT_CANCEL_GRACE_MS = 3_000;
export const DEFAULT_PID_START_TIME_TOLERANCE_MS =
  process.platform === 'darwin' ? 1_000 : 50;

const liveProcessManagerInstanceIds = new Set<string>();

export interface ActiveRunRecord {
  readonly runId: string;
  readonly pid: number;
  readonly processStartTimeMs: number;
  /** Origin of `processStartTimeMs`: only `'os'`-verified timestamps authorize automatic orphan kills. */
  readonly processStartTimeSource?: 'os' | 'fallback';
  /** Raw Linux `/proc/<pid>/stat` field-22 start ticks (jiffies since boot) for exact drift-free matching. */
  readonly processStartTicks?: number;
  /** Linux kernel boot UUID (`/proc/sys/kernel/random/boot_id`) scoping `processStartTicks`/`ownerStartTicks` to one boot. */
  readonly linuxBootId?: string;
  /** PID of the Core instance that spawned this process (prevents concurrent Core instances killing live siblings). */
  readonly ownerPid?: number;
  readonly ownerStartTimeMs?: number;
  /** Raw Linux `/proc/<pid>/stat` field-22 start ticks for `ownerPid`. */
  readonly ownerStartTicks?: number;
  /** Unique in-process instance ID so two managers inside the same Node process never kill each other's live runs. */
  readonly ownerInstanceId?: string;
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
  /**
   * Additional host `process.env` keys or trailing-wildcard prefixes (e.g. `'ANTHROPIC_API_KEY'`,
   * `'GOOGLE_*'`) allowed to pass through on top of the base OS whitelist.
   * Hard-denied prefixes/keys (`MINIMAX_*`, `TINY_BUNNY_*`, `MAVIS_*`, `MCODE_*`, `ELECTRON_*`,
   * `npm_*`, `NODE_OPTIONS`) are ALWAYS stripped even if listed here.
   */
  readonly passthroughEnvKeys?: readonly string[];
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
    | 'kill-failed'
    | 'already-exited'
    | 'skipped-pid-reused'
    | 'skipped-start-time-unverifiable'
    | 'skipped-pooled-daemon'
    | 'skipped-owner-alive';
}

export interface WindowsSafeProcessManagerOptions {
  readonly dataDir: string;
  readonly pidStartTimeToleranceMs?: number;
  /** Optional override for deterministic PID start-time tests. */
  readonly queryProcessStartTimeMs?: (
    pid: number,
  ) => Promise<number | undefined>;
  /** Optional override for deterministic Linux raw start-ticks (`/proc/<pid>/stat` field 22) tests. */
  readonly queryLinuxProcessStartTicks?: (
    pid: number,
  ) => Promise<number | undefined> | number | undefined;
  /** Optional override for deterministic Linux boot ID (`/proc/sys/kernel/random/boot_id`) tests. */
  readonly queryLinuxBootId?: () => string | undefined;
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

function isExecutableFileSafe(
  filePath: string,
  platform: NodeJS.Platform,
): boolean {
  if (!isFileSafe(filePath)) return false;
  if (platform === 'win32') return true;
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32') {
    return Object.hasOwn(env, key) ? env[key] : undefined;
  }
  // Last-write-wins matching setEnvKeyNormalized so `{ ...process.env, PATH: override }` works even when `Path` came first.
  const lower = key.toLowerCase();
  let matched: string | undefined;
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) {
      matched = v;
    }
  }
  return matched;
}

function setEnvKeyNormalized(
  target: Record<string, string>,
  key: string,
  value: string | undefined,
  platform: NodeJS.Platform,
): void {
  if (platform === 'win32') {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(target)) {
      if (existing.toLowerCase() === lower) {
        delete target[existing];
      }
    }
  } else {
    delete target[key];
  }
  if (value !== undefined) {
    target[key] = value;
  }
}

/**
 * Base OS and proxy environment variables permitted from Core's `process.env` into managed child
 * processes. Matched case-insensitively on Windows; proxy vars are listed in both cases for POSIX.
 */
export const BASE_CHILD_ENV_WHITELIST_KEYS = [
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'TZ',
  'TERM',
  'SHELL',
  'DO_NOT_TRACK',
  'USER',
  'USERNAME',
  'LOGNAME',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'ProgramData',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
] as const;

export const BASE_CHILD_ENV_WHITELIST_PREFIXES = [
  'LC_',
  'XDG_',
  'ProgramFiles',
  'CommonProgramFiles',
] as const;

/**
 * Prefixes ALWAYS stripped from managed child processes (case-insensitive on all platforms),
 * regardless of whitelist or per-adapter `passthroughEnvKeys`.
 */
export const DENIED_CHILD_ENV_PREFIXES = [
  'MINIMAX_',
  'TINY_BUNNY_',
  'MAVIS_',
  'MCODE_',
  'ELECTRON_',
  'npm_',
] as const;

/**
 * Exact keys ALWAYS stripped from managed child processes (case-insensitive on all platforms),
 * regardless of whitelist or per-adapter `passthroughEnvKeys`.
 */
export const DENIED_CHILD_ENV_EXACT_KEYS = ['NODE_OPTIONS'] as const;

const BASE_WHITELIST_KEY_SET_EXACT = new Set<string>(
  BASE_CHILD_ENV_WHITELIST_KEYS,
);
const BASE_WHITELIST_KEY_SET_LOWER = new Set<string>(
  BASE_CHILD_ENV_WHITELIST_KEYS.map((k) => k.toLowerCase()),
);
const BASE_WHITELIST_PREFIXES_LOWER = BASE_CHILD_ENV_WHITELIST_PREFIXES.map(
  (p) => p.toLowerCase(),
);
const DENIED_PREFIXES_LOWER = DENIED_CHILD_ENV_PREFIXES.map((p) =>
  p.toLowerCase(),
);
const DENIED_EXACT_LOWER = new Set<string>(
  DENIED_CHILD_ENV_EXACT_KEYS.map((k) => k.toLowerCase()),
);

/**
 * Returns `true` if `key` matches the hard security denylist and MUST NEVER be passed to a child
 * process from host `process.env` or caller `env` overrides.
 */
export function isDeniedChildEnvKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (DENIED_EXACT_LOWER.has(lower)) {
    return true;
  }
  for (const prefix of DENIED_PREFIXES_LOWER) {
    if (lower.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function matchesEnvPattern(
  key: string,
  pattern: string,
  platform: NodeJS.Platform,
): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith('*')) {
    const prefix = trimmed.slice(0, -1);
    // Refuse bare `*` or single-character wildcards that would defeat the whitelist.
    if (prefix.length < 2 || prefix.includes('*')) return false;
    return platform === 'win32'
      ? key.toLowerCase().startsWith(prefix.toLowerCase())
      : key.startsWith(prefix);
  }
  if (trimmed.includes('*')) return false;
  return platform === 'win32'
    ? key.toLowerCase() === trimmed.toLowerCase()
    : key === trimmed;
}

/**
 * Returns `true` if `key` is permitted to pass from host `process.env` into a managed child
 * process given the base OS whitelist and optional adapter `passthroughEnvKeys`.
 * Always returns `false` for hard-denied keys/prefixes.
 */
export function isWhitelistedChildEnvKey(
  key: string,
  passthroughEnvKeys?: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!key || isDeniedChildEnvKey(key)) {
    return false;
  }
  if (platform === 'win32') {
    const lower = key.toLowerCase();
    if (BASE_WHITELIST_KEY_SET_LOWER.has(lower)) {
      return true;
    }
    for (const prefix of BASE_WHITELIST_PREFIXES_LOWER) {
      if (lower.startsWith(prefix)) {
        return true;
      }
    }
  } else {
    if (BASE_WHITELIST_KEY_SET_EXACT.has(key)) {
      return true;
    }
    for (const prefix of BASE_CHILD_ENV_WHITELIST_PREFIXES) {
      if (key.startsWith(prefix)) {
        return true;
      }
    }
  }
  if (passthroughEnvKeys) {
    for (const pattern of passthroughEnvKeys) {
      if (matchesEnvPattern(key, pattern, platform)) {
        return true;
      }
    }
  }
  return false;
}

export interface BuildWhitelistedChildEnvOptions {
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly passthroughEnvKeys?: readonly string[];
  readonly overrides?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

/**
 * Builds a least-privilege child process environment from `hostEnv` using the base OS whitelist +
 * adapter-declared `passthroughEnvKeys`, then merges explicit `overrides` while strictly enforcing
 * the hard denylist (`MINIMAX_*`, `TINY_BUNNY_*`, `MAVIS_*`, `MCODE_*`, `ELECTRON_*`, `npm_*`,
 * `NODE_OPTIONS`).
 */
export function buildWhitelistedChildEnv(
  options?: BuildWhitelistedChildEnvOptions,
): Record<string, string> {
  const hostEnv = options?.hostEnv ?? process.env;
  const platform = options?.platform ?? process.platform;
  const mergedEnv: Record<string, string> = {};

  for (const [k, v] of Object.entries(hostEnv)) {
    if (v === undefined) continue;
    if (!isWhitelistedChildEnvKey(k, options?.passthroughEnvKeys, platform)) {
      continue;
    }
    setEnvKeyNormalized(mergedEnv, k, v, platform);
  }

  for (const [k, v] of Object.entries(options?.overrides ?? {})) {
    if (isDeniedChildEnvKey(k)) {
      setEnvKeyNormalized(mergedEnv, k, undefined, platform);
      continue;
    }
    setEnvKeyNormalized(mergedEnv, k, v, platform);
  }

  return mergedEnv;
}

const DEFAULT_WIN32_EXEC_EXTS = ['.exe', '.com', '.cmd', '.bat', '.ps1'];
const WIN32_ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/u;
const WIN32_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]/u;

/**
 * Returns `true` strictly when `entry` is an absolute directory/file path for `platform`.
 * Rejects relative entries (`.`, `""`, `./bin`, `relative\\dir`), Windows drive-relative paths
 * (`\\foo`, `C:foo`), and control characters so PATH resolution NEVER searches worker `cwd`.
 *
 * When simulating `platform === 'win32'` on a POSIX host (`hostPlatform !== 'win32'`),
 * POSIX-rooted absolute paths (`/tmp/...`) are permitted so cross-platform test fixtures work
 * on Linux/macOS CI, while actual Windows hosts (`hostPlatform === 'win32'`) strictly require
 * drive-rooted (`X:\\...`) or UNC (`\\\\server\\share`) paths and reject leading `/` or `\\`.
 */
export function isAbsolutePathEntryForPlatform(
  entry: string,
  platform: NodeJS.Platform = process.platform,
  hostPlatform: NodeJS.Platform = process.platform,
): boolean {
  if (!entry || /[\0\r\n]/u.test(entry)) return false;
  if (platform === 'win32') {
    if (WIN32_ABSOLUTE_PATH_RE.test(entry)) {
      return true;
    }
    return hostPlatform !== 'win32' && path.posix.isAbsolute(entry);
  }
  return path.posix.isAbsolute(entry);
}

/**
 * Resolves Windows `%SystemRoot%` anchored to a real drive-rooted path, falling back to `C:\\Windows`.
 */
export function resolveWindowsSystemRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw =
    getEnvCaseInsensitive(env, 'SystemRoot', 'win32')?.trim() || 'C:\\Windows';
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

/**
 * Resolves `powershell.exe` via absolute `%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
 * (never via PATH/cwd).
 */
export function resolveWindowsPowerShellPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return path.win32.join(
    resolveWindowsSystemRoot(env),
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

function resolveExecutableOnPath(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  cwd?: string,
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;

  const baseCwd = cwd?.trim() ? path.resolve(cwd) : process.cwd();
  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  const pathextRaw =
    platform === 'win32'
      ? getEnvCaseInsensitive(env, 'PATHEXT', platform) ||
        '.EXE;.COM;.CMD;.BAT;.PS1'
      : '';
  const extensions =
    platform === 'win32'
      ? pathextRaw
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];
  const knownWinExts = new Set<string>([
    ...DEFAULT_WIN32_EXEC_EXTS,
    ...extensions.map((e) => e.toLowerCase()),
  ]);

  const cmdExt = path.extname(trimmed).toLowerCase();
  const hasKnownExecExt =
    platform === 'win32' && cmdExt.length > 0 && knownWinExts.has(cmdExt);

  const tryBase = (base: string): string | undefined => {
    const resolvedBase = path.isAbsolute(base)
      ? path.resolve(base)
      : path.resolve(baseCwd, base);
    // On Windows, probe PATHEXT (.EXE/.COM/.CMD/.BAT/.PS1) BEFORE bare/dotted files without a
    // Windows executable extension so npm/pnpm shims like `worker.cli` resolve `worker.cli.cmd`
    // rather than the sibling POSIX `#!/bin/sh` file.
    if (platform === 'win32' && !hasKnownExecExt) {
      for (const ext of extensions) {
        const candidate = `${resolvedBase}${ext.toLowerCase()}`;
        if (isExecutableFileSafe(candidate, platform)) {
          return path.resolve(candidate);
        }
        const upperCandidate = `${resolvedBase}${ext.toUpperCase()}`;
        if (isExecutableFileSafe(upperCandidate, platform)) {
          return path.resolve(upperCandidate);
        }
      }
    }
    if (isExecutableFileSafe(resolvedBase, platform)) {
      return path.resolve(resolvedBase);
    }
    return undefined;
  };

  if (hasSeparator || path.isAbsolute(trimmed)) {
    return tryBase(trimmed);
  }

  const pathVar = getEnvCaseInsensitive(env, 'PATH', platform) ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  for (const dir of pathVar.split(delimiter)) {
    const cleanDir = dir.trim().replace(/^"|"$/gu, '');
    // WP-A3: Strictly ignore empty/relative PATH entries (including `.`, `./foo`, `relative\\dir`)
    // so bare commands are NEVER resolved relative to an untrusted worker workspace/cwd!
    if (!cleanDir || !isAbsolutePathEntryForPlatform(cleanDir, platform)) {
      continue;
    }
    const found = tryBase(path.join(cleanDir, trimmed));
    if (found) return found;
  }
  return undefined;
}

function resolveNodeForShim(
  shimDir: string,
  env: Readonly<Record<string, string | undefined>>,
  overrideNodeExecutable?: string,
  cwd?: string,
): { readonly executable: string; readonly envPatch: Record<string, string> } {
  if (overrideNodeExecutable?.trim()) {
    return { executable: overrideNodeExecutable.trim(), envPatch: {} };
  }
  const siblingName = process.platform === 'win32' ? 'node.exe' : 'node';
  const siblingNode = path.join(shimDir, siblingName);
  if (isFileSafe(siblingNode)) {
    return { executable: siblingNode, envPatch: {} };
  }
  const envNode =
    getEnvCaseInsensitive(
      env,
      'TINY_BUNNY_NODE_BIN',
      process.platform,
    )?.trim() ||
    getEnvCaseInsensitive(
      process.env,
      'TINY_BUNNY_NODE_BIN',
      process.platform,
    )?.trim();
  if (envNode && isFileSafe(envNode)) {
    return { executable: envNode, envPatch: {} };
  }
  const pathNode = resolveExecutableOnPath(
    siblingName,
    env,
    process.platform,
    cwd,
  );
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

const FORBIDDEN_UNPACKED_SHIM_EXTS = new Set(['.cmd', '.bat', '.ps1']);

const NODE_FLAGS_WITH_SEPARATE_VALUE = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--env-file',
  '--env-file-if-exists',
  '--inspect-port',
  '--redirect-warnings',
  '--diagnostic-dir',
  '--cpu-prof-dir',
  '--heap-prof-dir',
  '--input-type',
  '--title',
  '--icu-data-dir',
  '--openssl-config',
  '--max-http-header-size',
]);

const FORBIDDEN_NODE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

function isForbiddenNodeEvalFlag(tok: string): boolean {
  if (FORBIDDEN_NODE_EVAL_FLAGS.has(tok)) return true;
  if (tok.startsWith('--eval=') || tok.startsWith('--print=')) return true;
  if (tok.startsWith('-e') && tok.length > 2) return true;
  if (tok.startsWith('-p') && tok.length > 2) return true;
  return false;
}

/**
 * Static quote-aware argument tokenizer for Windows `.cmd` and `.ps1` shims.
 * Preserves quoted spaces, PowerShell doubled `''` escapes, and explicit empty string arguments
 * (`""` / `''`), and fails closed (`undefined`) on unclosed quotes or unsafe metacharacters.
 */
function tokenizeStaticShimCommand(
  rawSegment: string,
  style: 'cmd' | 'ps1',
): string[] | undefined {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < rawSegment.length; i += 1) {
    const ch = rawSegment[i];
    if (!ch) continue;

    if (quote !== null) {
      if (style === 'ps1' && quote === "'" && ch === "'") {
        // PowerShell represents a literal single quote inside `'...'` as `''`.
        if (rawSegment[i + 1] === "'") {
          current += "'";
          i += 1;
          continue;
        }
        quote = null;
        continue;
      }
      if (style === 'ps1' && quote === '"' && ch === '`') {
        const next = rawSegment[i + 1];
        if (next === undefined) return undefined;
        current += next;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    if (ch === '"' || (style === 'ps1' && ch === "'")) {
      quote = ch;
      inToken = true;
      continue;
    }

    if (
      ch === '\r' ||
      ch === '\n' ||
      ch === '|' ||
      ch === '<' ||
      ch === '>' ||
      ch === ';' ||
      ch === '`' ||
      (style === 'cmd' && ch === '&')
    ) {
      return undefined;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) return undefined;
  if (inToken) tokens.push(current);
  return tokens;
}

function expandStaticShimToken(
  shimDir: string,
  token: string,
  style: 'cmd' | 'ps1',
): string | undefined {
  // Handle inline `--option=value` tokens containing `%~dp0`/`%dp0%`/`$basedir` by expanding
  // ONLY the value portion after `=`, preserving the option prefix intact.
  const eqIdx = token.startsWith('-') ? token.indexOf('=') : -1;
  if (eqIdx > 0) {
    const prefix = token.slice(0, eqIdx + 1);
    const val = token.slice(eqIdx + 1);
    if (
      (style === 'cmd' && prefix.includes('%')) ||
      (style === 'ps1' && prefix.includes('$'))
    ) {
      return undefined;
    }
    const expandedVal = expandStaticShimToken(shimDir, val, style);
    if (expandedVal === undefined) return undefined;
    return `${prefix}${expandedVal}`;
  }
  if (style === 'cmd') {
    if (/(?:%~dp0|%dp0%)/iu.test(token)) {
      const expanded = normalizeShimRelativePath(shimDir, token);
      if (expanded.includes('%')) return undefined;
      return expanded;
    }
    if (token.includes('%')) return undefined;
    return token;
  }
  if (/\$basedir/iu.test(token)) {
    const expanded = normalizeShimRelativePath(shimDir, token);
    if (expanded.includes('$')) return undefined;
    return expanded;
  }
  if (token.includes('$')) return undefined;
  return token;
}

function isNodeShimInvoker(token: string, style: 'cmd' | 'ps1'): boolean {
  const lower = token.trim().toLowerCase();
  if (lower === 'node' || lower === 'node.exe') return true;
  if (style === 'cmd') {
    if (
      lower === '%_prog%' ||
      lower === '%~dp0\\node.exe' ||
      lower === '%dp0%\\node.exe' ||
      lower === '%~dp0/node.exe' ||
      lower === '%dp0%/node.exe'
    ) {
      return true;
    }
  } else if (
    lower === 'node$exe' ||
    lower === '$basedir/node$exe' ||
    lower === '$basedir\\node$exe' ||
    lower === '$basedir/node.exe' ||
    lower === '$basedir\\node.exe' ||
    lower === '$basedir/node' ||
    lower === '$basedir\\node'
  ) {
    return true;
  }
  const base = path.basename(lower.replace(/\\/gu, '/'));
  return base === 'node' || base === 'node.exe' || base === 'node$exe';
}

function resolveUnpackedTokens(
  shimDir: string,
  rawTokens: readonly string[],
  style: 'cmd' | 'ps1',
  env: Readonly<Record<string, string | undefined>>,
  overrideNodeExecutable?: string,
  cwd?: string,
): ResolvedSafeCommand | undefined {
  if (rawTokens.length === 0) return undefined;
  const tokens =
    style === 'ps1' && rawTokens[0] === '&' ? rawTokens.slice(1) : rawTokens;
  const head = tokens[0];
  if (!head) return undefined;

  // 1. Node invocation: preserve all pre-entry Node runtime flags + entry script + post-entry args.
  if (isNodeShimInvoker(head, style)) {
    const preEntryArgs: string[] = [];
    let entryToken: string | undefined;
    let entryIdx = -1;

    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === undefined) break;
      if (tok === '--') {
        entryToken = tokens[i + 1];
        entryIdx = i + 1;
        break;
      }
      if (tok.startsWith('-')) {
        if (isForbiddenNodeEvalFlag(tok)) return undefined;
        const expandedFlag = expandStaticShimToken(shimDir, tok, style);
        if (expandedFlag === undefined) return undefined;
        preEntryArgs.push(expandedFlag);
        if (NODE_FLAGS_WITH_SEPARATE_VALUE.has(tok)) {
          const valTok = tokens[i + 1];
          if (valTok === undefined) return undefined;
          const expandedVal = expandStaticShimToken(shimDir, valTok, style);
          if (expandedVal === undefined) return undefined;
          preEntryArgs.push(expandedVal);
          i += 1;
        }
        continue;
      }
      entryToken = tok;
      entryIdx = i;
      break;
    }

    if (!entryToken || entryIdx < 0) return undefined;
    const entryPath = normalizeShimRelativePath(shimDir, entryToken);
    if (
      (style === 'cmd' && entryPath.includes('%')) ||
      (style === 'ps1' && entryPath.includes('$'))
    ) {
      return undefined;
    }
    const entryExt = path.extname(entryPath).toLowerCase();
    if (FORBIDDEN_UNPACKED_SHIM_EXTS.has(entryExt) || !isFileSafe(entryPath)) {
      return undefined;
    }

    const postEntryArgs: string[] = [];
    for (let i = entryIdx + 1; i < tokens.length; i += 1) {
      const rawArg = tokens[i];
      if (rawArg === undefined) continue;
      const expandedArg = expandStaticShimToken(shimDir, rawArg, style);
      if (expandedArg === undefined) return undefined;
      postEntryArgs.push(expandedArg);
    }

    const nodeInfo = resolveNodeForShim(
      shimDir,
      env,
      overrideNodeExecutable,
      cwd,
    );
    return {
      executable: nodeInfo.executable,
      args: [...preEntryArgs, entryPath, ...postEntryArgs],
      envPatch: nodeInfo.envPatch,
      unpackedFromShim: true,
      resolvedExecutable: entryPath,
    };
  }

  // 2. Direct `.exe` binary wrapped by a shim (e.g. `"%~dp0\..\biome.exe" --flag "a b" %*`).
  const exePath = normalizeShimRelativePath(shimDir, head);
  if (
    (style === 'cmd' && exePath.includes('%')) ||
    (style === 'ps1' && exePath.includes('$'))
  ) {
    return undefined;
  }
  if (
    path.extname(exePath).toLowerCase() === '.exe' &&
    path.basename(exePath).toLowerCase() !== 'node.exe' &&
    isFileSafe(exePath)
  ) {
    const extraArgs: string[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const rawArg = tokens[i];
      if (rawArg === undefined) continue;
      const expandedArg = expandStaticShimToken(shimDir, rawArg, style);
      if (expandedArg === undefined) return undefined;
      extraArgs.push(expandedArg);
    }
    return {
      executable: exePath,
      args: extraArgs,
      envPatch: {},
      unpackedFromShim: true,
      resolvedExecutable: exePath,
    };
  }

  return undefined;
}

function extractLastUnquotedSegment(line: string, delimiter: string): string {
  let quote: '"' | null = null;
  let lastIdx = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
    } else if (quote === null && ch === delimiter) {
      lastIdx = i;
    }
  }
  return lastIdx >= 0 ? line.slice(lastIdx + 1).trim() : line.trim();
}

/**
 * Unpacks a Windows `.cmd` / `.bat` npm/pnpm shim into its direct `.exe` target or Node.js
 * invocation (preserving pre-entry Node runtime flags, quoted args with spaces, and empty args)
 * so `spawn` ALWAYS executes with `shell: false, windowsHide: true` (CVE-2024-27980 safe).
 */
export function unpackCmdShim(
  shimPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrideNodeExecutable?: string,
  cwd?: string,
): ResolvedSafeCommand {
  const absShim = path.resolve(shimPath);
  const shimDir = path.dirname(absShim);
  const content = readFileSync(absShim, 'utf8');

  const lines = content.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const rawLine = lines[i]?.trim();
    if (!rawLine) continue;
    const stripped = rawLine.replace(/^@/u, '').trim();
    if (
      /^rem\b/iu.test(stripped) ||
      stripped.startsWith('::') ||
      !/%\*\s*$/u.test(stripped)
    ) {
      continue;
    }
    const beforeWildcard = stripped.replace(/\s*%\*\s*$/u, '').trim();
    const candidateSegment = extractLastUnquotedSegment(beforeWildcard, '&');
    const tokens = tokenizeStaticShimCommand(candidateSegment, 'cmd');
    if (!tokens) continue;
    const resolved = resolveUnpackedTokens(
      shimDir,
      tokens,
      'cmd',
      env,
      overrideNodeExecutable,
      cwd,
    );
    if (resolved) return resolved;
  }

  throw new Error(
    `UNSAFE_SHIM_UNPACK_FAILED: Unable to extract executable or Node.js entry script from "${absShim}" (refusing shell: true).`,
  );
}

/**
 * Unpacks a PowerShell `.ps1` npm/pnpm shim into its direct `.exe` target or Node.js invocation
 * (preserving pre-entry Node runtime flags, quoted args with spaces, and empty args) so `spawn`
 * never invokes `powershell.exe` or `shell: true`.
 */
export function unpackPs1Shim(
  shimPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrideNodeExecutable?: string,
  cwd?: string,
): ResolvedSafeCommand {
  const absShim = path.resolve(shimPath);
  const shimDir = path.dirname(absShim);
  const content = readFileSync(absShim, 'utf8');

  const lines = content.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const rawLine = lines[i]?.trim();
    if (!rawLine || rawLine.startsWith('#')) continue;
    if (!/\$args\s*$/iu.test(rawLine)) continue;
    const beforeArgs = rawLine.replace(/\s*\$args\s*$/iu, '').trim();
    const tokens = tokenizeStaticShimCommand(beforeArgs, 'ps1');
    if (!tokens) continue;
    const resolved = resolveUnpackedTokens(
      shimDir,
      tokens,
      'ps1',
      env,
      overrideNodeExecutable,
      cwd,
    );
    if (resolved) return resolved;
  }

  throw new Error(
    `UNSAFE_SHIM_UNPACK_FAILED: Unable to extract executable or Node.js entry script from "${absShim}" (refusing shell: true).`,
  );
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
  cwd?: string,
): ResolvedSafeCommand {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('Command must be a non-empty string without null bytes.');
  }

  const baseCwd = cwd?.trim() ? path.resolve(cwd) : process.cwd();
  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  const resolved =
    resolveExecutableOnPath(trimmed, env, platform, baseCwd) ??
    (hasSeparator && !path.isAbsolute(trimmed)
      ? path.resolve(baseCwd, trimmed)
      : trimmed);
  const ext = path.extname(resolved).toLowerCase();

  if (ext === '.cmd' || ext === '.bat') {
    const unpacked = unpackCmdShim(
      resolved,
      env,
      overrideNodeExecutable,
      baseCwd,
    );
    return {
      ...unpacked,
      args: [...unpacked.args, ...args],
    };
  }
  if (ext === '.ps1') {
    const unpacked = unpackPs1Shim(
      resolved,
      env,
      overrideNodeExecutable,
      baseCwd,
    );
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
let cachedLinuxBootId: string | null | undefined;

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
 * Reads the Linux kernel boot UUID (`/proc/sys/kernel/random/boot_id`) so raw
 * `/proc/<pid>/stat` start ticks are strictly scoped to a single boot epoch and
 * can never match an unrelated process after a host reboot.
 */
export function defaultQueryLinuxBootId(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  if (cachedLinuxBootId !== undefined) {
    return cachedLinuxBootId ?? undefined;
  }
  try {
    const raw = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (raw) {
      cachedLinuxBootId = raw;
      return raw;
    }
  } catch {
    // ignore
  }
  cachedLinuxBootId = null;
  return undefined;
}

/**
 * Parses field 22 (process start time in clock ticks since system boot) from a
 * Linux `/proc/<pid>/stat` line. Anchors on the last `)` delimiter so arbitrary
 * `comm` names containing spaces or parentheses are parsed safely.
 */
export function parseLinuxProcStatStartTicks(
  statLine: string,
): number | undefined {
  const closeParen = statLine.lastIndexOf(')');
  if (closeParen < 0) return undefined;
  const fields = statLine
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/u);
  // Field 22 in `/proc/<pid>/stat` is index 19 after the comm `)` delimiter.
  const startTicksRaw = fields[19];
  if (!startTicksRaw || !/^\d+$/u.test(startTicksRaw)) return undefined;
  const startTicks = Number.parseInt(startTicksRaw, 10);
  return Number.isSafeInteger(startTicks) && startTicks >= 0
    ? startTicks
    : undefined;
}

/**
 * Reads raw Linux `/proc/<pid>/stat` start ticks for exact drift-free PID-reuse detection.
 * Returns `undefined` on non-Linux platforms or when the PID cannot be inspected.
 */
export function defaultQueryLinuxProcessStartTicks(
  pid: number,
): number | undefined {
  if (process.platform !== 'linux') return undefined;
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const statLine = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return parseLinuxProcStatStartTicks(statLine);
  } catch {
    return undefined;
  }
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
    const startTicks = defaultQueryLinuxProcessStartTicks(pid);
    const bootSec = readLinuxBootTimeSec();
    if (startTicks === undefined || bootSec === undefined) {
      return undefined;
    }
    // Linux USER_HZ is 100 ticks/sec across x86_64/arm64.
    return Math.trunc((bootSec + startTicks / 100) * 1_000);
  }

  if (process.platform === 'win32') {
    try {
      const psScript = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`;
      const { stdout } = await execFileAsync(
        resolveWindowsPowerShellPath(),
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
    let lastError: unknown;
    try {
      await execFileAsync(
        resolveWindowsTaskkillPath(),
        ['/PID', String(pid), '/T', '/F'],
        {
          windowsHide: true,
          timeout: 10_000,
        },
      );
      return;
    } catch (error) {
      lastError = error;
      try {
        process.kill(pid, 'SIGKILL');
        return;
      } catch (fallbackErr) {
        lastError = fallbackErr;
      }
    }
    if (defaultIsPidAlive(pid)) {
      const msg =
        lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(
        `Failed to terminate Windows process tree ${pid}: ${msg}`,
      );
    }
    return;
  }

  // On POSIX, spawned children use `detached: true` so `-pid` targets the entire process group.
  let lastError: unknown;
  try {
    process.kill(-pid, 'SIGKILL');
    return;
  } catch (error) {
    lastError = error;
    try {
      process.kill(pid, 'SIGKILL');
      return;
    } catch (fallbackErr) {
      lastError = fallbackErr;
    }
  }
  if (defaultIsPidAlive(pid)) {
    const msg =
      lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Failed to terminate POSIX process tree ${pid}: ${msg}`);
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
  private readonly queryStartTicks: (
    pid: number,
  ) => Promise<number | undefined>;
  private readonly queryBootId: () => string | undefined;
  private readonly checkPidAlive: (pid: number) => boolean;
  private readonly killTree: (pid: number) => Promise<void>;
  private readonly instanceId = randomUUID();
  private readonly tracked = new Map<string, ActiveRunRecord>();
  private readonly retainedExternalRuns = new Map<string, ActiveRunRecord>();
  private readonly activeHandles = new Map<string, ManagedProcessHandle>();
  private readonly startingTerminators = new Map<
    string,
    (reason?: string) => Promise<{ readonly confirmed: boolean }>
  >();
  private cachedOwnerStartTimeMs: number | undefined;
  private ownerStartTimeInFlight: Promise<number | undefined> | undefined;
  private cachedOwnerStartTicks: number | undefined;
  private ownerStartTicksInFlight: Promise<number | undefined> | undefined;
  private disposed = false;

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
    const rawTickQuery =
      options.queryLinuxProcessStartTicks ?? defaultQueryLinuxProcessStartTicks;
    this.queryStartTicks = (pid) => Promise.resolve(rawTickQuery(pid));
    this.queryBootId = options.queryLinuxBootId ?? defaultQueryLinuxBootId;
    this.checkPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.killTree = options.killProcessTree ?? defaultKillProcessTree;
    liveProcessManagerInstanceIds.add(this.instanceId);
  }

  /** Checks whether an OS PID is currently alive using this manager's liveness checker. */
  isPidAlive(pid: number): boolean {
    return this.checkPidAlive(pid);
  }

  /** Returns live PID & liveness info for an active/tracked runId, or undefined if not tracked. */
  getRunProcessInfo(
    runId: string,
  ): { readonly pid: number; readonly alive: boolean } | undefined {
    const handle = this.activeHandles.get(runId);
    if (handle) {
      return { pid: handle.pid, alive: this.checkPidAlive(handle.pid) };
    }
    const rec = this.tracked.get(runId);
    if (rec) {
      return { pid: rec.pid, alive: this.checkPidAlive(rec.pid) };
    }
    return undefined;
  }

  /** Returns true when this process manager still holds an active or starting handle for `runId`. */
  hasActiveRun(runId: string): boolean {
    return (
      this.activeHandles.has(runId) ||
      this.startingTerminators.has(runId) ||
      this.tracked.has(runId)
    );
  }

  /**
   * Escalates directly to process-tree termination for an unconfirmed/hung runId.
   * Pooled daemons are never tree-killed here; non-tracked runs return `{ confirmed: true }`.
   */
  async forceTerminateRun(
    runId: string,
    reason = 'force_terminate_unconfirmed',
  ): Promise<{ readonly confirmed: boolean }> {
    const handle = this.activeHandles.get(runId);
    if (handle) {
      if (handle.ownership === 'pooled-daemon') {
        return { confirmed: !this.checkPidAlive(handle.pid) };
      }
      const res = await handle.terminateTree(reason);
      if (res.confirmed) {
        this.activeHandles.delete(runId);
        this.tracked.delete(runId);
        try {
          this.persistTrackedRuns();
        } catch {
          // best-effort
        }
      }
      return res;
    }
    const starting = this.startingTerminators.get(runId);
    if (starting) {
      return starting(reason);
    }
    const rec = this.tracked.get(runId);
    if (!rec) {
      return { confirmed: true };
    }
    if (rec.ownership === 'pooled-daemon') {
      return { confirmed: !this.checkPidAlive(rec.pid) };
    }
    if (!this.checkPidAlive(rec.pid)) {
      this.tracked.delete(runId);
      try {
        this.persistTrackedRuns();
      } catch {
        // best-effort
      }
      return { confirmed: true };
    }
    try {
      await this.killTree(rec.pid);
    } catch {
      // verify death below
    }
    const confirmed = await this.waitForPidDeath(rec.pid, 2_000);
    if (confirmed) {
      this.tracked.delete(runId);
      try {
        this.persistTrackedRuns();
      } catch {
        // best-effort
      }
    }
    return { confirmed };
  }

  private async getOwnerStartTimeMs(): Promise<number | undefined> {
    if (this.cachedOwnerStartTimeMs !== undefined) {
      return this.cachedOwnerStartTimeMs;
    }
    if (!this.ownerStartTimeInFlight) {
      const pending = this.queryStartTime(process.pid)
        .then((ts) => {
          if (ts !== undefined) {
            this.cachedOwnerStartTimeMs = ts;
          }
          return ts;
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.ownerStartTimeInFlight === pending) {
            this.ownerStartTimeInFlight = undefined;
          }
        });
      this.ownerStartTimeInFlight = pending;
    }
    return this.ownerStartTimeInFlight;
  }

  private async getOwnerStartTicks(): Promise<number | undefined> {
    if (this.cachedOwnerStartTicks !== undefined) {
      return this.cachedOwnerStartTicks;
    }
    if (!this.ownerStartTicksInFlight) {
      const pending = this.queryStartTicks(process.pid)
        .then((ticks) => {
          if (
            typeof ticks === 'number' &&
            Number.isSafeInteger(ticks) &&
            ticks >= 0
          ) {
            this.cachedOwnerStartTicks = ticks;
            return ticks;
          }
          return undefined;
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.ownerStartTicksInFlight === pending) {
            this.ownerStartTicksInFlight = undefined;
          }
        });
      this.ownerStartTicksInFlight = pending;
    }
    return this.ownerStartTicksInFlight;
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
    const merged = new Map<string, ActiveRunRecord>();
    for (const [id, rec] of this.retainedExternalRuns.entries()) {
      merged.set(id, rec);
    }
    for (const [id, rec] of this.tracked.entries()) {
      merged.set(id, rec);
    }
    const payload: ActiveRunsFile = {
      schemaVersion: 1,
      runs: [...merged.values()],
    };
    writeJsonAtomic(this.activeRunsPath, payload);
  }

  private async waitForPidDeath(
    pid: number,
    timeoutMs = 2_000,
  ): Promise<boolean> {
    if (!this.checkPidAlive(pid)) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await waitMs(40);
      if (!this.checkPidAlive(pid)) return true;
    }
    return !this.checkPidAlive(pid);
  }

  /**
   * Crash-recovery cleanup for persisted `active-runs.json`:
   * - Skips runs owned by another still-live Core process (`ownerPid`).
   * - Requires OS-verified `processStartTimeMs` (`processStartTimeSource === 'os'`) and tight
   *   timestamp verification before terminating any surviving PID so OS PID reuse can NEVER kill
   *   an unrelated process.
   * - Retains skipped/pooled/unverifiable/kill-failed entries across subsequent writes so they
   *   are never silently dropped while still alive.
   */
  async recoverOrphanedRuns(options?: {
    readonly killPooledDaemons?: boolean;
  }): Promise<readonly OrphanRecoveryAction[]> {
    const persisted = this.readPersistedActiveRuns();
    if (persisted.length === 0) return [];

    const actions: OrphanRecoveryAction[] = [];
    this.retainedExternalRuns.clear();

    for (const entry of persisted) {
      if (this.tracked.has(entry.runId)) {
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

      // If another live ProcessManager instance in this same Node process owns this run,
      // skip killing it!
      if (
        typeof entry.ownerInstanceId === 'string' &&
        entry.ownerInstanceId !== this.instanceId &&
        liveProcessManagerInstanceIds.has(entry.ownerInstanceId)
      ) {
        actions.push({
          runId: entry.runId,
          pid: entry.pid,
          ownership: entry.ownership,
          outcome: 'skipped-owner-alive',
        });
        this.retainedExternalRuns.set(entry.runId, entry);
        continue;
      }

      // If another Core process owns this run and is still alive, do not kill its live child!
      if (
        typeof entry.ownerPid === 'number' &&
        Number.isInteger(entry.ownerPid) &&
        entry.ownerPid > 0 &&
        entry.ownerPid !== process.pid &&
        this.checkPidAlive(entry.ownerPid)
      ) {
        let ownerMatches = true;
        const recordedBootId =
          typeof entry.linuxBootId === 'string' && entry.linuxBootId.trim()
            ? entry.linuxBootId.trim()
            : undefined;
        if (
          typeof entry.ownerStartTicks === 'number' &&
          Number.isSafeInteger(entry.ownerStartTicks) &&
          entry.ownerStartTicks >= 0
        ) {
          const liveBootId = this.queryBootId()?.trim() || undefined;
          if (recordedBootId && liveBootId && liveBootId !== recordedBootId) {
            ownerMatches = false;
          } else {
            const liveOwnerTicks = await this.queryStartTicks(
              entry.ownerPid,
            ).catch(() => undefined);
            if (
              liveOwnerTicks !== undefined &&
              liveOwnerTicks !== entry.ownerStartTicks
            ) {
              ownerMatches = false;
            }
          }
        } else if (
          typeof entry.ownerStartTimeMs === 'number' &&
          Number.isFinite(entry.ownerStartTimeMs)
        ) {
          const liveOwnerStart = await this.queryStartTime(
            entry.ownerPid,
          ).catch(() => undefined);
          if (
            liveOwnerStart !== undefined &&
            Math.abs(liveOwnerStart - entry.ownerStartTimeMs) >
              this.pidStartTimeToleranceMs
          ) {
            ownerMatches = false;
          }
        }
        if (ownerMatches) {
          actions.push({
            runId: entry.runId,
            pid: entry.pid,
            ownership: entry.ownership,
            outcome: 'skipped-owner-alive',
          });
          this.retainedExternalRuns.set(entry.runId, entry);
          continue;
        }
      }

      // Strictly require OS-verified creation identity (`processStartTimeSource === 'os'`)
      // before authorizing automatic orphan termination.
      if (entry.processStartTimeSource !== 'os') {
        actions.push({
          runId: entry.runId,
          pid: entry.pid,
          ownership: entry.ownership,
          outcome: 'skipped-start-time-unverifiable',
        });
        this.retainedExternalRuns.set(entry.runId, entry);
        continue;
      }

      const hasRecordedTicks =
        typeof entry.processStartTicks === 'number' &&
        Number.isSafeInteger(entry.processStartTicks) &&
        entry.processStartTicks >= 0;

      if (hasRecordedTicks) {
        // Scope raw `/proc/<pid>/stat` start ticks to a single Linux boot epoch so a
        // host reboot with a reused PID + coincident tick count can NEVER kill an unrelated process.
        const recordedBootId =
          typeof entry.linuxBootId === 'string' && entry.linuxBootId.trim()
            ? entry.linuxBootId.trim()
            : undefined;
        if (recordedBootId) {
          const liveBootId = this.queryBootId()?.trim() || undefined;
          if (!liveBootId) {
            actions.push({
              runId: entry.runId,
              pid: entry.pid,
              ownership: entry.ownership,
              outcome: 'skipped-start-time-unverifiable',
            });
            this.retainedExternalRuns.set(entry.runId, entry);
            continue;
          }
          if (liveBootId !== recordedBootId) {
            actions.push({
              runId: entry.runId,
              pid: entry.pid,
              ownership: entry.ownership,
              outcome: 'skipped-pid-reused',
            });
            continue;
          }
        } else {
          // Record has ticks without a boot ID (e.g. restricted container): require coarse
          // epoch sanity via ms timestamps as a cross-reboot safeguard alongside exact ticks.
          const liveStartTimeMs = await this.queryStartTime(entry.pid).catch(
            () => undefined,
          );
          if (liveStartTimeMs === undefined) {
            actions.push({
              runId: entry.runId,
              pid: entry.pid,
              ownership: entry.ownership,
              outcome: 'skipped-start-time-unverifiable',
            });
            this.retainedExternalRuns.set(entry.runId, entry);
            continue;
          }
          if (Math.abs(liveStartTimeMs - entry.processStartTimeMs) > 60_000) {
            actions.push({
              runId: entry.runId,
              pid: entry.pid,
              ownership: entry.ownership,
              outcome: 'skipped-pid-reused',
            });
            continue;
          }
        }

        // On Linux within the same boot epoch, compare raw `/proc/<pid>/stat` start ticks directly.
        const liveStartTicks = await this.queryStartTicks(entry.pid).catch(
          () => undefined,
        );
        if (liveStartTicks === undefined) {
          actions.push({
            runId: entry.runId,
            pid: entry.pid,
            ownership: entry.ownership,
            outcome: 'skipped-start-time-unverifiable',
          });
          this.retainedExternalRuns.set(entry.runId, entry);
          continue;
        }
        if (liveStartTicks !== entry.processStartTicks) {
          // PID has been reused by a newer unrelated OS process — strictly refuse to kill.
          actions.push({
            runId: entry.runId,
            pid: entry.pid,
            ownership: entry.ownership,
            outcome: 'skipped-pid-reused',
          });
          continue;
        }
      } else {
        const liveStartTimeMs = await this.queryStartTime(entry.pid).catch(
          () => undefined,
        );
        if (liveStartTimeMs === undefined) {
          actions.push({
            runId: entry.runId,
            pid: entry.pid,
            ownership: entry.ownership,
            outcome: 'skipped-start-time-unverifiable',
          });
          this.retainedExternalRuns.set(entry.runId, entry);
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
        this.retainedExternalRuns.set(entry.runId, entry);
        continue;
      }

      let killedConfirmed = false;
      try {
        await this.killTree(entry.pid);
        killedConfirmed = await this.waitForPidDeath(entry.pid);
      } catch {
        killedConfirmed = !this.checkPidAlive(entry.pid);
      }

      if (killedConfirmed) {
        actions.push({
          runId: entry.runId,
          pid: entry.pid,
          ownership: entry.ownership,
          outcome: 'killed',
        });
      } else {
        actions.push({
          runId: entry.runId,
          pid: entry.pid,
          ownership: entry.ownership,
          outcome: 'kill-failed',
        });
        this.retainedExternalRuns.set(entry.runId, entry);
      }
    }

    this.persistTrackedRuns();
    return actions;
  }

  async spawnManaged(
    options: SpawnManagedProcessOptions,
  ): Promise<ManagedProcessHandle> {
    if (this.disposed) {
      throw new Error(
        `WindowsSafeProcessManager has been disposed and cannot spawn run "${options.runId}".`,
      );
    }
    if (
      this.activeHandles.has(options.runId) ||
      this.startingTerminators.has(options.runId)
    ) {
      throw new Error(
        `Duplicate active runId "${options.runId}" in WindowsSafeProcessManager.`,
      );
    }

    const mergedEnv = buildWhitelistedChildEnv({
      hostEnv: process.env,
      passthroughEnvKeys: options.passthroughEnvKeys,
      overrides: options.env,
      platform: process.platform,
    });

    const resolvedCommand = resolveWindowsSafeCommand(
      options.command,
      options.args ?? [],
      mergedEnv,
      options.nodeExecutable,
      process.platform,
      options.cwd,
    );

    // WP-A3: Fail closed when a bare command name was NOT resolved via any absolute PATH entry,
    // preventing Windows CreateProcessW from falling back to searching the worker's cwd.
    const trimmedCmd = options.command.trim();
    const cmdHasSeparator =
      trimmedCmd.includes('/') || trimmedCmd.includes('\\');
    if (
      !cmdHasSeparator &&
      !isAbsolutePathEntryForPlatform(
        resolvedCommand.executable,
        process.platform,
      )
    ) {
      throw new Error(
        `Failed to spawn process "${options.command}" for run "${options.runId}": executable was not found in absolute PATH directories.`,
      );
    }

    const finalEnv: Record<string, string> = { ...mergedEnv };
    for (const [k, v] of Object.entries(resolvedCommand.envPatch)) {
      setEnvKeyNormalized(finalEnv, k, v, process.platform);
    }
    setEnvKeyNormalized(finalEnv, 'NO_COLOR', '1', process.platform);
    setEnvKeyNormalized(finalEnv, 'FORCE_COLOR', '0', process.platform);
    setEnvKeyNormalized(finalEnv, 'PYTHONUTF8', '1', process.platform);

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

    let cancelInFlight = false;
    let inFlightCancelPromise:
      | Promise<{ readonly confirmed: boolean }>
      | undefined;
    let handle!: ManagedProcessHandle;
    let unregistered = false;
    const unregisterOnExit = () => {
      if (unregistered) return;
      unregistered = true;
      if (this.activeHandles.get(options.runId) === handle) {
        this.activeHandles.delete(options.runId);
        this.tracked.delete(options.runId);
        this.startingTerminators.delete(options.runId);
        try {
          this.persistTrackedRuns();
        } catch {
          // Best-effort cleanup on shutdown.
        }
      }
    };

    const exitPromise = new Promise<ManagedProcessExit>((resolve) => {
      const settle = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (exited) return;
        exited = true;
        // During active cancel(), defer unregistering until cancel() sweeps any remaining
        // detached grandchildren in the same process group/tree.
        if (!cancelInFlight) {
          unregisterOnExit();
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

    const graceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    let posixGroupSwept = false;

    const terminateTree = async (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      // Never kill a PID after Node has already reaped the child; OS may have reused the PID.
      if (exited) {
        return { confirmed: true };
      }
      killedByCancel = true;
      void reason;
      try {
        await this.killTree(pid);
      } catch {
        if (!exited && this.checkPidAlive(pid)) {
          return { confirmed: false };
        }
      }
      if (exited) {
        return { confirmed: true };
      }
      await Promise.race([
        exitPromise.then(() => true),
        waitMs(5_000).then(() => exited || !this.checkPidAlive(pid)),
      ]);
      return { confirmed: exited || !this.checkPidAlive(pid) };
    };

    const cancel = (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      if (inFlightCancelPromise) {
        return inFlightCancelPromise;
      }
      // Already exited & reaped: return confirmed immediately without risking a PID-reuse kill.
      if (exited) {
        return Promise.resolve({ confirmed: true });
      }

      // Pooled daemons NEVER kill the shared daemon PID on single-turn cancellation!
      if (options.ownership === 'pooled-daemon') {
        if (!options.onGracefulCancel) {
          return Promise.resolve({ confirmed: false });
        }
        const pooledPromise = (async () => {
          try {
            if (graceMs > 0) {
              let timedOut = false;
              await Promise.race([
                Promise.resolve(options.onGracefulCancel?.(reason)),
                waitMs(graceMs).then(() => {
                  timedOut = true;
                }),
              ]);
              return { confirmed: !timedOut };
            }
            await Promise.resolve(options.onGracefulCancel?.(reason));
            return { confirmed: true };
          } catch {
            return { confirmed: false };
          }
        })().finally(() => {
          if (inFlightCancelPromise === pooledPromise) {
            inFlightCancelPromise = undefined;
          }
        });
        inFlightCancelPromise = pooledPromise;
        return pooledPromise;
      }

      killedByCancel = true;
      cancelInFlight = true;
      let trackedExclusivePromise:
        | Promise<{ readonly confirmed: boolean }>
        | undefined;
      const exclusivePromise = (async () => {
        try {
          // Bound graceful hook + exit wait together by `graceMs` so a hanging hook cannot stall cancel().
          const deadlineMs = Date.now() + Math.max(0, graceMs);
          if (options.onGracefulCancel) {
            const hookRemaining = Math.max(1, deadlineMs - Date.now());
            try {
              await Promise.race([
                Promise.resolve(options.onGracefulCancel(reason)),
                waitMs(hookRemaining),
              ]);
            } catch {
              // Proceed to grace / tree kill if graceful hook fails.
            }
          }

          const remainingGrace = deadlineMs - Date.now();
          if (!exited && remainingGrace > 0) {
            await Promise.race([
              exitPromise.then(() => true),
              waitMs(remainingGrace).then(() => exited),
            ]);
          }

          if (!exited) {
            return await terminateTree(reason);
          }

          // Parent exited during the grace window: on POSIX ONLY, perform a one-shot process-group
          // sweep (`-pid`, never single-PID fallback) to clean up any detached stdio-ignored
          // grandchildren without risking killing an unrelated process that reused `pid`.
          if (process.platform !== 'win32' && !posixGroupSwept) {
            posixGroupSwept = true;
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              // ESRCH when no surviving members remain in process group `-pid`.
            }
          }
          return { confirmed: true };
        } finally {
          cancelInFlight = false;
          if (exited) {
            unregisterOnExit();
          }
        }
      })().finally(() => {
        if (inFlightCancelPromise === trackedExclusivePromise) {
          inFlightCancelPromise = undefined;
        }
      });
      trackedExclusivePromise = exclusivePromise;
      inFlightCancelPromise = exclusivePromise;
      return exclusivePromise;
    };

    handle = {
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

    // Register BEFORE any async await (start-time query / persistence) so concurrent `disposeAll()`
    // always sees and terminates in-flight spawns!
    if (!exited) {
      this.startingTerminators.set(options.runId, terminateTree);
      this.activeHandles.set(options.runId, handle);
    }

    const fallbackStartMs = Date.now();
    const [
      detectedStartMs,
      detectedStartTicks,
      ownerStartTimeMs,
      ownerStartTicks,
    ] = await Promise.all([
      this.queryStartTime(pid).catch(() => undefined),
      this.queryStartTicks(pid).catch(() => undefined),
      this.getOwnerStartTimeMs(),
      this.getOwnerStartTicks(),
    ]);
    this.startingTerminators.delete(options.runId);

    const validStartTicks =
      typeof detectedStartTicks === 'number' &&
      Number.isSafeInteger(detectedStartTicks) &&
      detectedStartTicks >= 0
        ? detectedStartTicks
        : undefined;
    const validOwnerStartTicks =
      typeof ownerStartTicks === 'number' &&
      Number.isSafeInteger(ownerStartTicks) &&
      ownerStartTicks >= 0
        ? ownerStartTicks
        : undefined;
    const linuxBootId = this.queryBootId()?.trim() || undefined;
    const hasOsIdentity =
      detectedStartMs !== undefined ||
      (validStartTicks !== undefined && linuxBootId !== undefined);

    if (this.disposed) {
      const term = await terminateTree('manager-disposed-during-spawn').catch(
        () => ({ confirmed: false }),
      );
      if (term.confirmed) {
        this.tracked.delete(options.runId);
        this.activeHandles.delete(options.runId);
      } else if (!exited) {
        const procStartMs = detectedStartMs ?? fallbackStartMs;
        this.tracked.set(options.runId, {
          runId: options.runId,
          pid,
          processStartTimeMs: procStartMs,
          processStartTimeSource: hasOsIdentity ? 'os' : 'fallback',
          ...(validStartTicks !== undefined
            ? { processStartTicks: validStartTicks }
            : {}),
          ...(linuxBootId !== undefined ? { linuxBootId } : {}),
          ownerPid: process.pid,
          ownerInstanceId: this.instanceId,
          ...(ownerStartTimeMs !== undefined ? { ownerStartTimeMs } : {}),
          ...(validOwnerStartTicks !== undefined
            ? { ownerStartTicks: validOwnerStartTicks }
            : {}),
          ownership: options.ownership,
          startedAt: new Date(procStartMs).toISOString(),
        });
        try {
          this.persistTrackedRuns();
        } catch {
          // Best-effort persistence for unconfirmed termination during dispose.
        }
      }
      throw new Error(
        `WindowsSafeProcessManager was disposed while spawning run "${options.runId}".`,
      );
    }

    const processStartTimeMs = detectedStartMs ?? fallbackStartMs;
    const processStartTimeSource: 'os' | 'fallback' = hasOsIdentity
      ? 'os'
      : 'fallback';

    if (!exited) {
      this.tracked.set(options.runId, {
        runId: options.runId,
        pid,
        processStartTimeMs,
        processStartTimeSource,
        ...(validStartTicks !== undefined
          ? { processStartTicks: validStartTicks }
          : {}),
        ...(linuxBootId !== undefined ? { linuxBootId } : {}),
        ownerPid: process.pid,
        ownerInstanceId: this.instanceId,
        ...(ownerStartTimeMs !== undefined ? { ownerStartTimeMs } : {}),
        ...(validOwnerStartTicks !== undefined
          ? { ownerStartTicks: validOwnerStartTicks }
          : {}),
        ownership: options.ownership,
        startedAt: new Date(processStartTimeMs).toISOString(),
      });
      try {
        this.persistTrackedRuns();
      } catch (persistError) {
        // Persist failed after spawn: terminate the child tree immediately so no unmanaged orphan leaks.
        const term = await terminateTree('persist-failed').catch(() => ({
          confirmed: false,
        }));
        if (term.confirmed) {
          this.tracked.delete(options.runId);
          this.activeHandles.delete(options.runId);
        }
        throw persistError;
      }
    }

    return handle;
  }

  async disposeAll(reason = 'ProcessManager disposed'): Promise<void> {
    this.disposed = true;
    const entries = [...this.activeHandles.entries()];
    const results = await Promise.allSettled(
      entries.map(async ([runId, handle]) => {
        const res = await handle.terminateTree(reason);
        return { runId, confirmed: res.confirmed };
      }),
    );

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const settled = results[i];
      if (!entry || !settled) continue;
      const [runId] = entry;
      if (settled.status === 'fulfilled' && settled.value.confirmed) {
        this.tracked.delete(runId);
        this.activeHandles.delete(runId);
        this.startingTerminators.delete(runId);
      }
    }

    if (this.activeHandles.size === 0) {
      liveProcessManagerInstanceIds.delete(this.instanceId);
    }

    try {
      this.persistTrackedRuns();
    } catch {
      // ignore on teardown
    }
  }
}
