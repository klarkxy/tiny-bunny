import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeIsolatedDataDir,
  resolveIsolatedDataDir,
} from '../data-dir.js';

export interface RawHttpResult {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
  json<T = unknown>(): T;
}

export interface RawHttpRequestOptions {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  /** When true, sets `Host: 127.0.0.1:${port}` before applying `headers`. Defaults to `false`. */
  readonly defaultHostHeader?: boolean;
  /** When set and `body !== undefined`, sets `Content-Type` before applying `headers`. */
  readonly defaultBodyContentType?: string;
  /** When true (default), sets `Content-Length` for `body !== undefined` if not already present. */
  readonly autoContentLength?: boolean;
}

export function rawHttpRequest(
  options: RawHttpRequestOptions,
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    let headers: Record<string, string> | undefined;
    if (
      options.defaultHostHeader ||
      options.defaultBodyContentType !== undefined
    ) {
      headers = {
        ...(options.defaultHostHeader
          ? { Host: `127.0.0.1:${options.port}` }
          : {}),
        ...(options.body !== undefined
          ? {
              ...(options.defaultBodyContentType !== undefined
                ? { 'Content-Type': options.defaultBodyContentType }
                : {}),
              ...(options.autoContentLength !== false
                ? {
                    'Content-Length': String(
                      Buffer.byteLength(options.body, 'utf8'),
                    ),
                  }
                : {}),
            }
          : {}),
        ...(options.headers ?? {}),
      };
    } else if (options.autoContentLength === false) {
      headers = options.headers ? { ...options.headers } : undefined;
    } else {
      headers = { ...(options.headers ?? {}) };
      if (
        options.body !== undefined &&
        !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')
      ) {
        headers['Content-Length'] = String(
          Buffer.byteLength(options.body, 'utf8'),
        );
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearRequestTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        res.on('end', () => {
          clearRequestTimer();
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json<T = unknown>(): T {
              return JSON.parse(body) as T;
            },
          });
        });
        res.once('error', (err) => {
          clearRequestTimer();
          reject(err);
        });
      },
    );

    if (options.timeoutMs !== undefined) {
      const timeoutMs = options.timeoutMs;
      timer = setTimeout(() => {
        req.destroy(
          new Error(
            `HTTP request ${options.method} ${options.path} timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
    }

    req.once('error', (err) => {
      clearRequestTimer();
      reject(err);
    });
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

export interface AuthHeadersOptions {
  readonly includeHost?: boolean;
  readonly includeOrigin?: boolean;
  readonly includeContentType?: boolean;
  readonly contentType?: string;
  readonly extra?: Readonly<Record<string, string>>;
}

export function authHeaders(
  token: string,
  port: number,
  options: AuthHeadersOptions = {},
): Record<string, string> {
  const includeHost = options.includeHost ?? true;
  const includeOrigin = options.includeOrigin ?? true;
  const includeContentType = options.includeContentType ?? true;
  const headers: Record<string, string> = {};
  if (includeHost) {
    headers.Host = `127.0.0.1:${port}`;
  }
  if (includeOrigin) {
    headers.Origin = `http://127.0.0.1:${port}`;
  }
  headers.Authorization = `Bearer ${token}`;
  if (includeContentType) {
    headers['Content-Type'] = options.contentType ?? 'application/json';
  }
  if (options.extra) {
    Object.assign(headers, options.extra);
  }
  return headers;
}

export interface VerifyCliOptions {
  readonly dataDir?: string;
  readonly keepDataDir: boolean;
}

export interface ParseVerifyArgsOptions {
  /**
   * Validation mode when `--data-dir` is passed as a separate CLI token:
   * - `'permissive'` (default): consumes `argv[++i]` without throwing if missing.
   * - `'require-value'`: throws if the next token is missing.
   * - `'require-non-flag'`: throws if the next token is missing or starts with `'-'`.
   */
  readonly dataDirValidation?:
    | 'permissive'
    | 'require-value'
    | 'require-non-flag';
}

export function parseVerifyArgs(
  argv: readonly string[],
  options: ParseVerifyArgsOptions = {},
): VerifyCliOptions {
  const validation = options.dataDirValidation ?? 'permissive';
  let dataDir: string | undefined;
  let keepDataDir = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--data-dir') {
      if (validation === 'permissive') {
        dataDir = argv[++i];
      } else {
        const next = argv[i + 1];
        if (validation === 'require-value') {
          if (!next) throw new Error('--data-dir requires a path value.');
        } else if (!next || next.startsWith('-')) {
          throw new Error('--data-dir requires a path');
        }
        dataDir = next;
        i += 1;
      }
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--keep-data-dir') {
      keepDataDir = true;
    }
  }
  return { dataDir, keepDataDir };
}

export interface ResolveVerifyWorkspaceOptions<
  TSubdirs extends Readonly<Record<string, string>> = Record<string, never>,
> {
  readonly prefix: string;
  readonly explicitDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Controls how the parent directory is resolved when no explicit directory is supplied:
   * - `'isolated-parent'` (default): `path.dirname(resolveIsolatedDataDir(undefined, `${prefix}-base`))`
   * - `'dev-subdir'`: `<devRoot>/${defaultBaseSubdir ?? `${prefix}-verify`}`
   * - `'isolated-timestamp'`: `resolveIsolatedDataDir(undefined, `${prefix}-${Date.now()}`)`
   */
  readonly baseMode?: 'isolated-parent' | 'dev-subdir' | 'isolated-timestamp';
  readonly defaultBaseSubdir?: string;
  readonly subdirs?: TSubdirs;
}

export interface VerifyWorkspaceResult<
  TSubdirs extends Readonly<Record<string, string>> = Record<string, never>,
> {
  readonly parentDir: string;
  readonly runRoot: string;
  readonly subdirs: { readonly [K in keyof TSubdirs]: string };
}

export function resolveVerifyWorkspace<
  TSubdirs extends Readonly<Record<string, string>> = Record<string, never>,
>(
  options: ResolveVerifyWorkspaceOptions<TSubdirs>,
): VerifyWorkspaceResult<TSubdirs> {
  const env = options.env ?? process.env;
  const baseMode = options.baseMode ?? 'isolated-parent';
  let parentDir: string;

  if (baseMode === 'isolated-timestamp') {
    const baseRoot = options.explicitDir
      ? path.resolve(options.explicitDir)
      : resolveIsolatedDataDir(undefined, `${options.prefix}-${Date.now()}`);
    parentDir = assertSafeIsolatedDataDir(baseRoot);
  } else if (baseMode === 'dev-subdir') {
    const defaultSubdir =
      options.defaultBaseSubdir ?? `${options.prefix}-verify`;
    const baseRoot =
      options.explicitDir?.trim() ||
      env.TINY_BUNNY_DATA_DIR?.trim() ||
      env.MINIMAX_DATA_DIR?.trim() ||
      (process.platform === 'win32' && existsSync('H:\\')
        ? `H:\\Temp\\tiny-bunny-dev\\${defaultSubdir}`
        : path.join(os.tmpdir(), 'tiny-bunny-dev', defaultSubdir));
    parentDir = assertSafeIsolatedDataDir(baseRoot);
  } else {
    const externalDir =
      options.explicitDir?.trim() ||
      env.TINY_BUNNY_DATA_DIR?.trim() ||
      env.MINIMAX_DATA_DIR?.trim();
    parentDir = externalDir
      ? assertSafeIsolatedDataDir(externalDir)
      : path.dirname(
          resolveIsolatedDataDir(undefined, `${options.prefix}-base`),
        );
  }

  mkdirSync(parentDir, { recursive: true });
  const runRoot = assertSafeIsolatedDataDir(
    mkdtempSync(path.join(parentDir, `${options.prefix}-run-`)),
  );

  const subdirs: Record<string, string> = {};
  if (options.subdirs) {
    for (const [key, relPath] of Object.entries(options.subdirs)) {
      const fullPath = path.join(runRoot, relPath);
      mkdirSync(fullPath, { recursive: true });
      subdirs[key] = fullPath;
    }
  }

  return {
    parentDir,
    runRoot,
    subdirs: subdirs as { readonly [K in keyof TSubdirs]: string },
  };
}

export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  readonly settled: () => boolean;
}

export function createDeferred<T = void>(): Deferred<T> {
  let done = false;
  let resolveFn!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolve) => {
    resolveFn = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
  });
  return { promise, resolve: resolveFn, settled: () => done };
}

export interface WithTimeoutOptions {
  readonly timeoutMs?: number;
  readonly checkFatalError?: () => void;
  readonly fatalCheckIntervalMs?: number;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  description: string,
  timeoutMsOrOptions: number | WithTimeoutOptions = 20_000,
): Promise<T> {
  const timeoutMs =
    typeof timeoutMsOrOptions === 'number'
      ? timeoutMsOrOptions
      : (timeoutMsOrOptions.timeoutMs ?? 20_000);
  const checkFatalError =
    typeof timeoutMsOrOptions === 'number'
      ? undefined
      : timeoutMsOrOptions.checkFatalError;
  const fatalCheckIntervalMs =
    typeof timeoutMsOrOptions === 'number'
      ? 50
      : (timeoutMsOrOptions.fatalCheckIntervalMs ?? 50);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        if (checkFatalError) {
          poll = setInterval(() => {
            try {
              checkFatalError();
            } catch (err) {
              reject(err);
            }
          }, fatalCheckIntervalMs);
        }
        timer = setTimeout(() => {
          if (checkFatalError) {
            try {
              checkFatalError();
            } catch (err) {
              reject(err);
              return;
            }
          }
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for: ${description}`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (poll !== undefined) clearInterval(poll);
  }
}

export interface WaitUntilOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly checkFatalError?: () => void;
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutOrOptions: number | WaitUntilOptions = 20_000,
  intervalMs = 50,
  checkFatalError?: () => void,
): Promise<void> {
  const timeoutMs =
    typeof timeoutOrOptions === 'number'
      ? timeoutOrOptions
      : (timeoutOrOptions.timeoutMs ?? 20_000);
  const resolvedIntervalMs =
    typeof timeoutOrOptions === 'number'
      ? intervalMs
      : (timeoutOrOptions.intervalMs ?? intervalMs);
  const resolvedCheckFatalError =
    typeof timeoutOrOptions === 'number'
      ? checkFatalError
      : (timeoutOrOptions.checkFatalError ?? checkFatalError);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    resolvedCheckFatalError?.();
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, resolvedIntervalMs));
  }
  resolvedCheckFatalError?.();
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 30,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

export function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
