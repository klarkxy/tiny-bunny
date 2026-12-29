const BLOCKED_TINY_BUNNY_ENV_FRAGMENTS = [
  'OFFLINE',
  'TEST',
  'MOCK',
  'SIMULAT',
  'VERIFY',
  'SAMPLES',
  'MULTI_INSTANCE',
  'CORE_ENTRY',
] as const;

const MANAGED_CORE_ENV_KEYS = new Set([
  'ELECTRON_RUN_AS_NODE',
  'MCODE_DISABLE_TELEMETRY',
  'DO_NOT_TRACK',
  'TINY_BUNNY_DATA_DIR',
  'MINIMAX_DATA_DIR',
  'MAVIS_DATA_DIR',
  'MINIMAX_PROFILE',
]);

/**
 * Returns the first disallowed verification/offline CLI switch passed to the
 * production Electron entrypoint, if any.
 */
export function findForbiddenProductionFlag(
  argv: readonly string[],
): string | undefined {
  for (const rawArg of argv) {
    const arg = rawArg.trim();
    const lower = arg.toLowerCase();
    if (lower.startsWith('--verify') || lower.startsWith('--offline')) {
      return arg;
    }
  }
  return undefined;
}

/**
 * Case-insensitive check (safe on Windows) for environment variables that must
 * never propagate into production Electron or its Core sidecar process.
 */
export function isBlockedProductionEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (upper === 'MINIMAX_PROFILE') return true;
  if (!upper.startsWith('TINY_BUNNY_')) return false;
  return BLOCKED_TINY_BUNNY_ENV_FRAGMENTS.some((fragment) =>
    upper.includes(fragment),
  );
}

/**
 * Scrubs blocked test/offline/verify environment variables from `process.env`
 * during production Electron startup as defense-in-depth.
 */
export function scrubBlockedProductionProcessEnv(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const removed: string[] = [];
  for (const key of Object.keys(env)) {
    if (isBlockedProductionEnvKey(key)) {
      delete env[key];
      removed.push(key);
    }
  }
  return removed;
}

/**
 * Builds the sanitized environment passed to the spawned Core sidecar.
 *
 * Security invariant:
 * - Always strips inherited test/offline/mock/verify env vars case-insensitively.
 * - `verifyOverrides` is compile-time gated to verify builds only and dead-code
 *   eliminated from production `dist/electron/main.js`.
 */
export function buildCoreChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  dataDir: string,
  verifyOverrides?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const overrideUpperKeys =
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__
      ? new Set<string>()
      : undefined;
  if (
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    verifyOverrides &&
    overrideUpperKeys
  ) {
    for (const key of Object.keys(verifyOverrides)) {
      overrideUpperKeys.add(key.toUpperCase());
    }
  }

  const childEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (MANAGED_CORE_ENV_KEYS.has(upper)) continue;
    if (isBlockedProductionEnvKey(key)) continue;
    if (
      typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
      __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
      overrideUpperKeys?.has(upper)
    ) {
      continue;
    }
    childEnv[key] = value;
  }

  childEnv.ELECTRON_RUN_AS_NODE = '1';
  childEnv.MCODE_DISABLE_TELEMETRY = '1';
  childEnv.DO_NOT_TRACK = '1';
  childEnv.TINY_BUNNY_DATA_DIR = dataDir;
  childEnv.MINIMAX_DATA_DIR = dataDir;
  childEnv.MAVIS_DATA_DIR = dataDir;

  if (
    typeof __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ !== 'undefined' &&
    __TINY_BUNNY_ELECTRON_VERIFY_BUILD__ &&
    verifyOverrides
  ) {
    for (const [key, value] of Object.entries(verifyOverrides)) {
      childEnv[key] = value;
    }
  }

  return childEnv;
}
