import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AuthMode,
  ExternalBackendId,
  ExternalWorkerModelSpec,
  ExternalWorkerProbePublic,
  WorkerAccessMode,
} from '@tiny-bunny/shared-contract';
import { redactSensitiveText } from '../../server/session-access.js';
import { HttpError } from '../../server/validation.js';
import {
  classifyPublicProbeErrorReason,
  EXTERNAL_BACKEND_SUPPORTED_EFFORTS,
  type ExternalWorkerProbe,
  isEffortSupportedByExternalBackend,
  isMutatingToolRequest,
  isValidModelId,
  isValidProviderId,
  normalizeReasoningEffort,
  sanitizePublicProbeReason,
  VALID_WORKER_REASONING_EFFORTS,
  type WorkerReasoningEffort,
} from '../contracts.js';

export { isMutatingToolRequest };

import {
  BoundedByteRingBuffer,
  isAbsolutePathEntryForPlatform,
  type ManagedProcessHandle,
  resolveWindowsSafeCommand,
  type WindowsSafeProcessManager,
} from '../process-manager.js';

export const DEFAULT_PERMISSION_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_PROBE_VERSION_TIMEOUT_MS = 2_500;
export const DEFAULT_ACP_INIT_TIMEOUT_MS = 30_000;
export const MAX_JSON_RPC_LINE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_DIAGNOSTIC_RING_BYTES = 64 * 1024;

export const CHILD_ENV_HYGIENE_STRIP_KEYS = [
  'NODE_OPTIONS',
  'npm_lifecycle_event',
  'ELECTRON_RUN_AS_NODE',
] as const;

export const CLAUDE_FORBIDDEN_OAUTH_ENV_KEYS = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_OAUTH_TOKEN',
  'ANTHROPIC_OAUTH_TOKEN',
] as const;

export const CLAUDE_BYOK_PASSTHROUGH_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_*',
  'CLAUDE_CODE_BARE',
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING',
] as const;

export const CLAUDE_CLOUD_IAM_PASSTHROUGH_ENV_KEYS = [
  'CLAUDE_CODE_USE_*',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_*',
  'ANTHROPIC_FOUNDRY_*',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_*',
  'CLOUD_ML_REGION',
  'AWS_*',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_*',
  'GCLOUD_*',
  'VERTEX_*',
  'CLOUDSDK_*',
  'AZURE_*',
  'CLAUDE_CODE_BARE',
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING',
] as const;

export const CLAUDE_PASSTHROUGH_ENV_KEYS: readonly string[] = [
  ...new Set([
    ...CLAUDE_BYOK_PASSTHROUGH_ENV_KEYS,
    ...CLAUDE_CLOUD_IAM_PASSTHROUGH_ENV_KEYS,
  ]),
];

export const CODEX_PASSTHROUGH_ENV_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_ORGANIZATION',
  'OPENAI_PROJECT',
  'OPENAI_PROJECT_ID',
  'CODEX_*',
  'AZURE_OPENAI_*',
] as const;

export const GEMINI_PASSTHROUGH_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GEMINI_*',
  'GOOGLE_*',
  'GCLOUD_*',
  'VERTEX_*',
] as const;

export const AGY_PASSTHROUGH_ENV_KEYS = [
  'AGY_*',
  'GEMINI_API_KEY',
  'GOOGLE_*',
] as const;

export const OPENCODE_PASSTHROUGH_ENV_KEYS = ['OPENCODE_*'] as const;

export function getDefaultPassthroughEnvKeysForBackend(
  backendId: ExternalBackendId,
  authMode?: AuthMode,
): readonly string[] {
  if (isClaudeBackendId(backendId)) {
    if (authMode === 'api-key') {
      return CLAUDE_BYOK_PASSTHROUGH_ENV_KEYS;
    }
    if (authMode === 'cloud-iam') {
      return CLAUDE_CLOUD_IAM_PASSTHROUGH_ENV_KEYS;
    }
    return CLAUDE_PASSTHROUGH_ENV_KEYS;
  }
  if (backendId === 'native:codex-app-server') {
    return CODEX_PASSTHROUGH_ENV_KEYS;
  }
  if (backendId === 'acp:gemini') {
    return GEMINI_PASSTHROUGH_ENV_KEYS;
  }
  if (backendId === 'acp:agy') {
    return AGY_PASSTHROUGH_ENV_KEYS;
  }
  if (backendId === 'acp:opencode') {
    return OPENCODE_PASSTHROUGH_ENV_KEYS;
  }
  return [];
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface ExternalCommandOverride {
  readonly command?: string;
  readonly baseArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly nodeExecutable?: string;
}

export function isClaudeBackendId(backendId: ExternalBackendId): boolean {
  return backendId === 'native:claude-sdk';
}

export function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') {
    return Object.hasOwn(env, key) ? env[key] : undefined;
  }
  const lower = key.toLowerCase();
  let matched: string | undefined;
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) {
      matched = v;
    }
  }
  return matched;
}

export function mergeAdapterEnv(
  ...layers: readonly (
    | Readonly<Record<string, string | undefined>>
    | undefined
  )[]
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};
  const isWin = process.platform === 'win32';
  for (const layer of layers) {
    if (!layer) continue;
    for (const [k, v] of Object.entries(layer)) {
      if (isWin) {
        const lower = k.toLowerCase();
        for (const existing of Object.keys(merged)) {
          if (existing.toLowerCase() === lower) {
            delete merged[existing];
          }
        }
      }
      merged[k] = v;
    }
  }
  return merged;
}

export function resolveEffectiveProcessEnv(
  overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return mergeAdapterEnv(process.env, overrides);
}

export function hasClaudeCloudIamEnv(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const isTruthyFlag = (key: string): boolean => {
    const val = getEnvCaseInsensitive(env, key)?.trim().toLowerCase();
    return val === '1' || val === 'true' || val === 'yes';
  };
  return (
    isTruthyFlag('CLAUDE_CODE_USE_BEDROCK') ||
    isTruthyFlag('CLAUDE_CODE_USE_VERTEX') ||
    isTruthyFlag('CLAUDE_CODE_USE_FOUNDRY')
  );
}

export function hasClaudeByokApiKey(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const key = getEnvCaseInsensitive(env, 'ANTHROPIC_API_KEY')?.trim();
  return Boolean(key && key.length > 0);
}

/**
 * Enforces the Anthropic Feb 2026 ToS compliance red line for Claude Code (`native:claude-sdk`):
 * - Hard-rejects `authMode === 'local-cli-session'` (consumer Pro/Max OAuth).
 * - Requires BYOK `ANTHROPIC_API_KEY` (`authMode === 'api-key'`) or explicit cloud IAM
 *   (`CLAUDE_CODE_USE_BEDROCK=1` | `CLAUDE_CODE_USE_VERTEX=1` | `CLAUDE_CODE_USE_FOUNDRY=1`).
 * - Strips consumer OAuth session env vars and forces bare/isolated env flags.
 */
export function assertClaudeCompliance(
  backendId: ExternalBackendId,
  authMode: AuthMode,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
): { readonly envPatch: Readonly<Record<string, string | undefined>> } {
  if (!isClaudeBackendId(backendId)) {
    return { envPatch: {} };
  }

  if (authMode === 'local-cli-session') {
    throw new HttpError(
      403,
      'CLAUDE_CONSUMER_OAUTH_FORBIDDEN',
      `Backend "${backendId}" forbids authMode="local-cli-session" (consumer Pro/Max OAuth). Use authMode="api-key" with BYOK ANTHROPIC_API_KEY or authMode="cloud-iam" (Bedrock/Vertex/Foundry) with --bare.`,
    );
  }

  const envPatch: Record<string, string | undefined> = {
    CLAUDE_CODE_BARE: '1',
    CLAUDE_CODE_SIMPLE: '1',
  };
  for (const oauthKey of CLAUDE_FORBIDDEN_OAUTH_ENV_KEYS) {
    envPatch[oauthKey] = undefined;
  }

  if (authMode === 'api-key') {
    if (!hasClaudeByokApiKey(effectiveEnv)) {
      throw new HttpError(
        401,
        'CLAUDE_BYOK_KEY_REQUIRED',
        `Backend "${backendId}" with authMode="api-key" requires ANTHROPIC_API_KEY (BYOK) and refuses consumer OAuth fallback.`,
      );
    }
    return { envPatch };
  }

  if (authMode === 'cloud-iam') {
    if (!hasClaudeCloudIamEnv(effectiveEnv)) {
      throw new HttpError(
        401,
        'CLAUDE_CLOUD_IAM_REQUIRED',
        `Backend "${backendId}" with authMode="cloud-iam" requires CLAUDE_CODE_USE_BEDROCK=1, CLAUDE_CODE_USE_VERTEX=1, or CLAUDE_CODE_USE_FOUNDRY=1.`,
      );
    }
    return { envPatch };
  }

  throw new HttpError(
    403,
    'CLAUDE_UNSUPPORTED_AUTH_MODE',
    `Backend "${backendId}" does not support authMode="${String(authMode)}".`,
  );
}

export function inferProbeAuthStatus(
  backendId: ExternalBackendId,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
): {
  readonly authStatus: ExternalWorkerProbePublic['authStatus'];
  readonly reason?: string;
} {
  if (isClaudeBackendId(backendId)) {
    if (
      hasClaudeByokApiKey(effectiveEnv) ||
      hasClaudeCloudIamEnv(effectiveEnv)
    ) {
      return { authStatus: 'ready' };
    }
    return {
      authStatus: 'unauthenticated',
      reason:
        'Claude worker requires BYOK ANTHROPIC_API_KEY or cloud IAM (Bedrock/Vertex/Foundry); consumer OAuth is disallowed.',
    };
  }
  if (backendId === 'native:codex-app-server') {
    return getEnvCaseInsensitive(effectiveEnv, 'OPENAI_API_KEY')?.trim()
      ? { authStatus: 'ready' }
      : { authStatus: 'unknown' };
  }
  if (backendId === 'acp:gemini') {
    const hasKey =
      Boolean(getEnvCaseInsensitive(effectiveEnv, 'GEMINI_API_KEY')?.trim()) ||
      Boolean(getEnvCaseInsensitive(effectiveEnv, 'GOOGLE_API_KEY')?.trim()) ||
      Boolean(
        getEnvCaseInsensitive(
          effectiveEnv,
          'GOOGLE_GENAI_USE_VERTEXAI',
        )?.trim(),
      );
    return hasKey ? { authStatus: 'ready' } : { authStatus: 'unknown' };
  }
  if (backendId === 'acp:agy') {
    return getEnvCaseInsensitive(effectiveEnv, 'GEMINI_API_KEY')?.trim()
      ? { authStatus: 'ready' }
      : { authStatus: 'unknown' };
  }
  return { authStatus: 'unknown' };
}

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

const VERSION_EXTRACT_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)\b/u;

export function extractVersionFromOutput(raw: string): string | undefined {
  const match = VERSION_EXTRACT_RE.exec(raw);
  return match?.[1];
}

export function buildChildEnvHygienePatch(): Record<
  string,
  string | undefined
> {
  const patch: Record<string, string | undefined> = {};
  for (const key of CHILD_ENV_HYGIENE_STRIP_KEYS) {
    patch[key] = undefined;
  }
  return patch;
}

/**
 * Detects whether a resolved `agy` path is actually a VS Code / Antigravity IDE launcher shim
 * (`ELECTRON_RUN_AS_NODE` + `cli.js`) rather than the native CLI binary (Alma pitfall #5).
 */
export function isAgyIdeShimFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > 64 * 1024) return false;
    const head = readFileSync(filePath, 'utf8').slice(0, 8192);
    // Native PE/ELF/Mach-O binaries contain NUL bytes in the header; scripts do not.
    if (head.includes('\0')) return false;
    return (
      head.includes('ELECTRON_RUN_AS_NODE') &&
      /(?:resources[\\/]+app[\\/]+out[\\/]+cli\.js|\bcli\.js\b)/iu.test(head)
    );
  } catch {
    return false;
  }
}

export function resolveAgyCommandCandidate(
  defaultCommand: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const explicit = getEnvCaseInsensitive(env, 'AGY_BIN')?.trim();
  return explicit || defaultCommand;
}

/**
 * Checks whether `command` (direct path or resolved on `PATH`/`PATHEXT`) points to an
 * Antigravity/VS Code IDE launcher shim BEFORE `unpackCmdShim` inspects it.
 */
export function detectAgyIdeShimCandidate(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd?: string,
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  const baseCwd = cwd?.trim() ? path.resolve(cwd) : process.cwd();
  const hasSep = trimmed.includes('/') || trimmed.includes('\\');

  const checkBase = (base: string): string | undefined => {
    const abs = path.isAbsolute(base)
      ? path.resolve(base)
      : path.resolve(baseCwd, base);
    if (isExistingFile(abs) && isAgyIdeShimFile(abs)) return abs;
    if (process.platform === 'win32') {
      for (const ext of ['.cmd', '.bat', '.ps1', '']) {
        const candidate = `${abs}${ext}`;
        if (isExistingFile(candidate) && isAgyIdeShimFile(candidate)) {
          return candidate;
        }
      }
    }
    return undefined;
  };

  if (hasSep || path.isAbsolute(trimmed)) {
    return checkBase(trimmed);
  }
  const pathVar = getEnvCaseInsensitive(env, 'PATH') ?? '';
  const delim = process.platform === 'win32' ? ';' : ':';
  for (const dir of pathVar.split(delim)) {
    const clean = dir.trim().replace(/^"|"$/gu, '');
    if (!clean || !isAbsolutePathEntryForPlatform(clean, process.platform)) {
      continue;
    }
    const hit = checkBase(path.join(clean, trimmed));
    if (hit) return hit;
  }
  return undefined;
}

export interface ProbeExternalCommandOptions {
  readonly backendId: ExternalBackendId;
  readonly command: string;
  readonly processManager: WindowsSafeProcessManager;
  readonly supportsDynamicModel: boolean;
  readonly supportsEffort: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly nodeExecutable?: string;
  readonly cwd?: string;
  readonly dataDir?: string;
  readonly extraSecrets?: readonly string[];
  readonly signal?: AbortSignal;
}

/**
 * Non-billable read-only probe checking executable availability and `--version`
 * via `WindowsSafeProcessManager` without ever invoking paid LLM prompts or leaking host paths.
 */
export async function probeExternalCommand(
  options: ProbeExternalCommandOptions,
): Promise<ExternalWorkerProbe> {
  const checkedAt = new Date().toISOString();
  const effectiveEnv = resolveEffectiveProcessEnv(options.env);
  const authInfo = inferProbeAuthStatus(options.backendId, effectiveEnv);

  const buildAbortedProbe = (executable?: string): ExternalWorkerProbe => ({
    backendId: options.backendId,
    available: false,
    healthy: false,
    authStatus: authInfo.authStatus,
    supportsDynamicModel: options.supportsDynamicModel,
    supportsEffort: options.supportsEffort,
    reason: 'External adapter probe was aborted.',
    checkedAt,
    ...(executable ? { resolvedExecutable: executable } : {}),
  });

  if (options.signal?.aborted) {
    return buildAbortedProbe();
  }

  let resolvedExecutable: string | undefined;
  const effectiveCommand =
    options.backendId === 'acp:agy'
      ? resolveAgyCommandCandidate(options.command, effectiveEnv)
      : options.command;
  if (options.backendId === 'acp:agy') {
    const ideShimHit = detectAgyIdeShimCandidate(
      effectiveCommand,
      effectiveEnv,
      options.cwd,
    );
    if (ideShimHit) {
      return {
        backendId: options.backendId,
        available: false,
        healthy: false,
        authStatus: authInfo.authStatus,
        supportsDynamicModel: options.supportsDynamicModel,
        supportsEffort: options.supportsEffort,
        reason:
          'Resolved agy command is an IDE launcher shim rather than the native CLI; set AGY_BIN to the CLI executable.',
        checkedAt,
        resolvedExecutable: ideShimHit,
      };
    }
  }
  try {
    const resolved = resolveWindowsSafeCommand(
      effectiveCommand,
      [],
      effectiveEnv,
      options.nodeExecutable,
      process.platform,
      options.cwd,
    );
    resolvedExecutable = resolved.resolvedExecutable;
    if (
      !isAbsolutePathEntryForPlatform(
        resolved.resolvedExecutable,
        process.platform,
      ) ||
      !isExistingFile(resolved.resolvedExecutable)
    ) {
      return {
        backendId: options.backendId,
        available: false,
        healthy: false,
        authStatus: authInfo.authStatus,
        supportsDynamicModel: options.supportsDynamicModel,
        supportsEffort: options.supportsEffort,
        reason: 'External adapter executable was not found on this host.',
        checkedAt,
      };
    }
    if (
      options.backendId === 'acp:agy' &&
      isAgyIdeShimFile(resolved.resolvedExecutable)
    ) {
      return {
        backendId: options.backendId,
        available: false,
        healthy: false,
        authStatus: authInfo.authStatus,
        supportsDynamicModel: options.supportsDynamicModel,
        supportsEffort: options.supportsEffort,
        reason:
          'Resolved agy command is an IDE launcher shim rather than the native CLI; set AGY_BIN to the CLI executable.',
        checkedAt,
        resolvedExecutable,
      };
    }
  } catch (error) {
    return {
      backendId: options.backendId,
      available: false,
      healthy: false,
      authStatus: authInfo.authStatus,
      supportsDynamicModel: options.supportsDynamicModel,
      supportsEffort: options.supportsEffort,
      reason: classifyPublicProbeErrorReason(error),
      checkedAt,
      ...(resolvedExecutable ? { resolvedExecutable } : {}),
    };
  }

  if (options.signal?.aborted) {
    return buildAbortedProbe(resolvedExecutable);
  }

  let version: string | undefined;
  const probeRunId = `probe-${options.backendId.replace(/[^a-z0-9_-]/giu, '-')}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const stdoutRing = new BoundedByteRingBuffer(8 * 1024);
  const timeoutMs = DEFAULT_PROBE_VERSION_TIMEOUT_MS;
  let handle: ManagedProcessHandle | undefined;
  let cancelPromise: Promise<unknown> | undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelHandle = (reason: string): Promise<unknown> | undefined => {
    if (!handle) return undefined;
    cancelPromise ??= handle.cancel(reason).catch(() => undefined);
    return cancelPromise;
  };
  const onAbort = () => {
    void cancelHandle('probe_aborted');
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    handle = await options.processManager.spawnManaged({
      runId: probeRunId,
      command: effectiveCommand,
      args: ['--version'],
      cwd: options.cwd ?? process.cwd(),
      env: mergeAdapterEnv(buildChildEnvHygienePatch(), options.env),
      ownership: 'per-run',
      closeStdinImmediately: true,
      cancelGraceMs: 300,
      nodeExecutable: options.nodeExecutable,
      onStdout: (chunk) => stdoutRing.append(chunk),
    });

    if (options.signal?.aborted) {
      await cancelHandle('probe_aborted');
      return buildAbortedProbe(resolvedExecutable);
    }

    const exit = await Promise.race([
      handle.exit,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);

    if (options.signal?.aborted) {
      await cancelHandle('probe_aborted');
      return buildAbortedProbe(resolvedExecutable);
    }

    if (timedOut || exit === null) {
      await cancelHandle('probe_timeout');
      return {
        backendId: options.backendId,
        available: true,
        healthy: false,
        authStatus: authInfo.authStatus,
        supportsDynamicModel: options.supportsDynamicModel,
        supportsEffort: options.supportsEffort,
        reason: 'External adapter probe timed out.',
        checkedAt,
        resolvedExecutable,
      };
    }

    const combined = `${stdoutRing.toString()}\n${exit.stderrTail}`;
    version = extractVersionFromOutput(combined);
    if (exit.code !== 0 && !version) {
      const redactedTail = sanitizeRedactedStderrTail(exit.stderrTail, {
        workspaceDir: options.cwd,
        dataDir: options.dataDir,
        extraSecrets: options.extraSecrets,
        privateExecutable: resolvedExecutable,
      });
      const rawReason = `Version probe exited with status ${String(exit.code ?? 'null')}${redactedTail ? `: ${redactedTail}` : ''}.`;
      return {
        backendId: options.backendId,
        available: true,
        healthy: false,
        authStatus: authInfo.authStatus,
        supportsDynamicModel: options.supportsDynamicModel,
        supportsEffort: options.supportsEffort,
        reason:
          sanitizeRedactedStderrTail(rawReason, {
            workspaceDir: options.cwd,
            dataDir: options.dataDir,
            extraSecrets: options.extraSecrets,
            privateExecutable: resolvedExecutable,
          }) ?? 'External adapter probe failed.',
        checkedAt,
        resolvedExecutable,
      };
    }
  } catch (error) {
    if (options.signal?.aborted) {
      await cancelHandle('probe_aborted');
      return buildAbortedProbe(resolvedExecutable);
    }
    return {
      backendId: options.backendId,
      available: false,
      healthy: false,
      authStatus: authInfo.authStatus,
      supportsDynamicModel: options.supportsDynamicModel,
      supportsEffort: options.supportsEffort,
      reason: classifyPublicProbeErrorReason(error),
      checkedAt,
      resolvedExecutable,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }

  return {
    backendId: options.backendId,
    available: true,
    healthy: true,
    ...(version ? { version } : {}),
    authStatus: authInfo.authStatus,
    supportsDynamicModel: options.supportsDynamicModel,
    supportsEffort: options.supportsEffort,
    ...(authInfo.reason
      ? {
          reason: sanitizePublicProbeReason(
            authInfo.reason,
            resolvedExecutable,
          ),
        }
      : {}),
    checkedAt,
    resolvedExecutable,
  };
}

export function detectRateLimitInfo(
  text: string,
  redactOptions?: RedactWorkerTextOptions,
): {
  readonly rateLimited: boolean;
  readonly retryAfterMs?: number;
  readonly message?: string;
} {
  const trimmed = text.trim();
  if (!trimmed) return { rateLimited: false };
  const lower = trimmed.toLowerCase();
  const isRateLimited =
    /\b429\b/u.test(lower) ||
    lower.includes('rate_limit') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('resource_exhausted') ||
    lower.includes('overloaded_error');
  if (!isRateLimited) {
    return { rateLimited: false };
  }

  let retryAfterMs: number | undefined;
  const msMatch =
    /retry[-_\s]*(?:after|in)[\s:=]*(\d+(?:\.\d+)?)\s*ms\b/iu.exec(trimmed);
  if (msMatch?.[1]) {
    const val = Number.parseFloat(msMatch[1]);
    if (Number.isFinite(val) && val > 0) {
      retryAfterMs = Math.trunc(val);
    }
  } else {
    const secMatch =
      /retry[-_\s]*(?:after|in)[\s:=]*(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)?\b/iu.exec(
        trimmed,
      );
    if (secMatch?.[1]) {
      const val = Number.parseFloat(secMatch[1]);
      if (Number.isFinite(val) && val > 0) {
        retryAfterMs = Math.trunc(val * 1_000);
      }
    }
  }

  // Redact BEFORE truncating so secrets straddling the 240-char boundary never leak partially.
  const redactedMessage = redactWorkerText(trimmed, redactOptions)
    .replace(/[\r\n\0]+/gu, ' ')
    .slice(0, 240);

  return {
    rateLimited: true,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    message: redactedMessage,
  };
}

export interface JsonRpcStdioBridge {
  /** Feed directly into `WindowsSafeProcessManager.spawnManaged({ onStdout })` so byte 0 is never lost. */
  readonly onStdout: (chunk: Buffer) => void;
  /** Bind the spawned child's stdin once `spawnManaged` resolves. */
  readonly bindChildStdin: (stdin: NodeJS.WritableStream | null) => void;
  /** Call when the child process exits or stdout ends so the ReadableStream closes cleanly. */
  readonly finishInput: () => void;
  /** Web `ReadableStream<Uint8Array>` containing ONLY valid JSON-RPC object lines. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Web `WritableStream<Uint8Array>` writing directly to the child's stdin. */
  readonly writable: WritableStream<Uint8Array>;
  /** Bounded diagnostic buffer of non-JSON startup banners/noise filtered out of stdout. */
  readonly getFilteredStdoutTail: () => string;
}

function normalizeMixedSelectConfigOptions(configOptions: unknown): boolean {
  if (!Array.isArray(configOptions)) return false;
  let mutated = false;
  for (const item of configOptions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const opt = item as Record<string, unknown>;
    if (opt.type !== 'select' || !Array.isArray(opt.options)) continue;
    const choices = opt.options;
    let hasGrouped = false;
    let hasUngrouped = false;
    for (const choice of choices) {
      if (!choice || typeof choice !== 'object' || Array.isArray(choice)) {
        continue;
      }
      const c = choice as Record<string, unknown>;
      if (typeof c.group === 'string' && Array.isArray(c.options)) {
        hasGrouped = true;
      } else if (typeof c.value === 'string') {
        hasUngrouped = true;
      }
    }
    // Fix `@agentclientprotocol/sdk` v1 silent drop when a `select` mixes grouped & ungrouped items
    // (Emdash pitfall #4): wrap ungrouped entries into an "Other" group so schema validation preserves all choices.
    if (hasGrouped && hasUngrouped) {
      const grouped: Record<string, unknown>[] = [];
      const ungrouped: Record<string, unknown>[] = [];
      for (const choice of choices) {
        if (!choice || typeof choice !== 'object' || Array.isArray(choice)) {
          continue;
        }
        const c = choice as Record<string, unknown>;
        if (typeof c.group === 'string' && Array.isArray(c.options)) {
          grouped.push(c);
        } else if (typeof c.value === 'string') {
          ungrouped.push(c);
        }
      }
      if (ungrouped.length > 0) {
        grouped.push({
          group: 'other',
          name: 'Other',
          options: ungrouped,
        });
      }
      opt.options = grouped;
      mutated = true;
    }
  }
  return mutated;
}

function parseAndNormalizeJsonRpcObjectLine(trimmedLine: string):
  | {
      readonly ok: true;
      readonly raw: Record<string, unknown>;
      readonly serialized: string;
    }
  | { readonly ok: false } {
  if (!trimmedLine.startsWith('{') || !trimmedLine.endsWith('}')) {
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(trimmedLine);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false };
    }
    const rec = parsed as Record<string, unknown>;
    const looksJsonRpc =
      rec.jsonrpc === '2.0' ||
      typeof rec.method === 'string' ||
      Object.hasOwn(rec, 'id') ||
      Object.hasOwn(rec, 'result') ||
      Object.hasOwn(rec, 'error');
    if (!looksJsonRpc) {
      return { ok: false };
    }

    let mutated = false;
    // Normalize mixed grouped/ungrouped select choices in `session/update` (`config_option_update`)
    // and in `session/new` / `session/load` / `session/set_config_option` responses.
    const params =
      rec.params && typeof rec.params === 'object' && !Array.isArray(rec.params)
        ? (rec.params as Record<string, unknown>)
        : undefined;
    const update =
      params?.update &&
      typeof params.update === 'object' &&
      !Array.isArray(params.update)
        ? (params.update as Record<string, unknown>)
        : undefined;
    if (
      update?.sessionUpdate === 'config_option_update' &&
      normalizeMixedSelectConfigOptions(update.configOptions)
    ) {
      mutated = true;
    }
    const result =
      rec.result && typeof rec.result === 'object' && !Array.isArray(rec.result)
        ? (rec.result as Record<string, unknown>)
        : undefined;
    if (result && normalizeMixedSelectConfigOptions(result.configOptions)) {
      mutated = true;
    }

    return {
      ok: true,
      raw: rec,
      serialized: mutated ? JSON.stringify(rec) : trimmedLine,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Bridges `WindowsSafeProcessManager`'s flowing `onStdout` callback and `child.stdin` into
 * Web Streams for `@agentclientprotocol/sdk`'s `ndJsonStream`, pre-filtering stray non-JSON
 * startup banners/log lines into a bounded diagnostic buffer and normalizing mixed
 * `config_option_update` choices so Windows CLI noise & SDK v1 quirks never break framing.
 */
export function createJsonRpcStdioBridge(options?: {
  readonly maxLineBytes?: number;
  readonly diagnosticBytes?: number;
  readonly onFilteredStdoutLine?: (line: string) => void;
  readonly onRawJsonRpcMessage?: (message: Record<string, unknown>) => void;
}): JsonRpcStdioBridge {
  const maxLineBytes = options?.maxLineBytes ?? MAX_JSON_RPC_LINE_BYTES;
  const diagnosticRing = new BoundedByteRingBuffer(
    options?.diagnosticBytes ?? DEFAULT_DIAGNOSTIC_RING_BYTES,
  );
  const encoder = new TextEncoder();

  let pendingBuffers: Buffer[] = [];
  let pendingBytes = 0;
  let droppingOversizedLine = false;

  const queuedFrames: Uint8Array[] = [];
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let inputFinished = false;

  let boundStdin: NodeJS.WritableStream | null = null;
  let stdinClosed = false;

  const enqueueCleanLine = (lineBuf: Buffer): void => {
    const text = lineBuf.toString('utf8').replace(/\r$/u, '');
    const trimmed = text.trim();
    if (!trimmed) return;
    const normalized = parseAndNormalizeJsonRpcObjectLine(trimmed);
    if (normalized.ok) {
      try {
        options?.onRawJsonRpcMessage?.(normalized.raw);
      } catch {
        // Isolate raw observer failures.
      }
      const encoded = encoder.encode(`${normalized.serialized}\n`);
      if (streamController && !inputFinished) {
        try {
          streamController.enqueue(encoded);
        } catch {
          // Stream may have been cancelled during teardown.
        }
      } else if (!inputFinished) {
        queuedFrames.push(encoded);
      }
      return;
    }
    diagnosticRing.append(Buffer.from(`${trimmed}\n`, 'utf8'));
    options?.onFilteredStdoutLine?.(trimmed);
  };

  const onStdout = (chunk: Buffer): void => {
    if (inputFinished || chunk.length === 0) return;
    let offset = 0;
    while (offset < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, offset);
      if (nlIdx < 0) {
        const tail = chunk.subarray(offset);
        if (!droppingOversizedLine) {
          if (pendingBytes + tail.length > maxLineBytes) {
            droppingOversizedLine = true;
            pendingBuffers = [];
            pendingBytes = 0;
            diagnosticRing.append(
              Buffer.from('[dropped oversized stdout line]\n', 'utf8'),
            );
          } else {
            pendingBuffers.push(Buffer.from(tail));
            pendingBytes += tail.length;
          }
        }
        break;
      }

      const slice = chunk.subarray(offset, nlIdx);
      offset = nlIdx + 1;
      if (droppingOversizedLine) {
        droppingOversizedLine = false;
        continue;
      }
      if (pendingBytes + slice.length > maxLineBytes) {
        pendingBuffers = [];
        pendingBytes = 0;
        diagnosticRing.append(
          Buffer.from('[dropped oversized stdout line]\n', 'utf8'),
        );
        continue;
      }
      const lineBuf =
        pendingBuffers.length === 0
          ? slice
          : Buffer.concat(
              [...pendingBuffers, slice],
              pendingBytes + slice.length,
            );
      pendingBuffers = [];
      pendingBytes = 0;
      enqueueCleanLine(lineBuf);
    }
  };

  const finishInput = (): void => {
    if (inputFinished) return;
    if (!droppingOversizedLine && pendingBytes > 0) {
      const lineBuf = Buffer.concat(pendingBuffers, pendingBytes);
      pendingBuffers = [];
      pendingBytes = 0;
      enqueueCleanLine(lineBuf);
    }
    inputFinished = true;
    if (streamController) {
      try {
        streamController.close();
      } catch {
        // Already closed/cancelled.
      }
    }
  };

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      while (queuedFrames.length > 0) {
        const frame = queuedFrames.shift();
        if (frame) controller.enqueue(frame);
      }
      if (inputFinished) {
        try {
          controller.close();
        } catch {
          // ignore
        }
      }
    },
    cancel() {
      inputFinished = true;
      queuedFrames.length = 0;
    },
  });

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      const stdin = boundStdin;
      if (!stdin || stdinClosed) {
        return Promise.reject(new Error('Child process stdin is closed.'));
      }
      return new Promise<void>((resolve, reject) => {
        const buf = Buffer.from(
          chunk.buffer,
          chunk.byteOffset,
          chunk.byteLength,
        );
        let settled = false;
        const done = (err?: Error | null) => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve();
        };
        try {
          const ok = stdin.write(buf, (err) => done(err));
          if (!ok) {
            stdin.once('drain', () => done());
          }
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    close() {
      stdinClosed = true;
      if (
        boundStdin &&
        'end' in boundStdin &&
        typeof boundStdin.end === 'function'
      ) {
        try {
          boundStdin.end();
        } catch {
          // ignore
        }
      }
    },
    abort() {
      stdinClosed = true;
    },
  });

  const bindChildStdin = (stdin: NodeJS.WritableStream | null): void => {
    boundStdin = stdin;
    if (!stdin) {
      stdinClosed = true;
      return;
    }
    stdin.on('close', () => {
      stdinClosed = true;
    });
    stdin.on('error', () => {
      stdinClosed = true;
    });
  };

  return {
    onStdout,
    bindChildStdin,
    finishInput,
    readable,
    writable,
    getFilteredStdoutTail: () => diagnosticRing.toString(),
  };
}

/**
 * Simple bounded line splitter for NDJSON / JSON-RPC stdout callbacks.
 */
export class BoundedLineSplitter {
  private readonly maxLineBytes: number;
  private readonly onLine: (line: string) => void;
  private readonly onOversizedLine?: () => void;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private dropping = false;

  constructor(
    onLine: (line: string) => void,
    options?: {
      readonly maxLineBytes?: number;
      readonly onOversizedLine?: () => void;
    },
  ) {
    this.onLine = onLine;
    this.maxLineBytes = options?.maxLineBytes ?? MAX_JSON_RPC_LINE_BYTES;
    this.onOversizedLine = options?.onOversizedLine;
  }

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, offset);
      if (nlIdx < 0) {
        const tail = chunk.subarray(offset);
        if (!this.dropping) {
          if (this.pendingBytes + tail.length > this.maxLineBytes) {
            this.dropping = true;
            this.pending = [];
            this.pendingBytes = 0;
            this.onOversizedLine?.();
          } else {
            this.pending.push(Buffer.from(tail));
            this.pendingBytes += tail.length;
          }
        }
        break;
      }

      const slice = chunk.subarray(offset, nlIdx);
      offset = nlIdx + 1;
      if (this.dropping) {
        this.dropping = false;
        continue;
      }
      if (this.pendingBytes + slice.length > this.maxLineBytes) {
        this.pending = [];
        this.pendingBytes = 0;
        this.onOversizedLine?.();
        continue;
      }
      const lineBuf =
        this.pending.length === 0
          ? slice
          : Buffer.concat(
              [...this.pending, slice],
              this.pendingBytes + slice.length,
            );
      this.pending = [];
      this.pendingBytes = 0;
      const text = lineBuf.toString('utf8').replace(/\r$/u, '');
      this.onLine(text);
    }
  }

  flush(): void {
    if (!this.dropping && this.pendingBytes > 0) {
      const lineBuf = Buffer.concat(this.pending, this.pendingBytes);
      this.pending = [];
      this.pendingBytes = 0;
      this.onLine(lineBuf.toString('utf8').replace(/\r$/u, ''));
    }
    this.pending = [];
    this.pendingBytes = 0;
    this.dropping = false;
  }
}

export function truncateUtf8Bytes(
  input: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: input.length > 0 };
  const totalBytes = Buffer.byteLength(input, 'utf8');
  if (totalBytes <= maxBytes) {
    return { text: input, truncated: false };
  }
  const buf = Buffer.from(input, 'utf8');
  let end = maxBytes;
  // Back off any incomplete UTF-8 continuation bytes (`10xxxxxx`).
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function isWindowsDriveAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(p);
}

function isWindowsUncPath(p: string): boolean {
  return /^\\\\[^\\/\s]+[\\/][^\\/\s]+/u.test(p);
}

function isWindowsAbsolutePath(p: string): boolean {
  return isWindowsDriveAbsolutePath(p) || isWindowsUncPath(p);
}

function toWin32Path(p: string): string {
  return p.replaceAll('/', '\\');
}

function isRelativeInsideRoot(rel: string, sep: string): boolean {
  return (
    rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith(`..${sep}`)
  );
}

/**
 * Normalizes and confines a diff/file path strictly to a workspace-relative POSIX path.
 * Rejects path traversal (`..`), foreign-OS absolute paths, control characters, and `.git` metadata.
 */
export function normalizeSafeRelativePath(
  rawFile: string,
  workspaceDir?: string,
): string | undefined {
  const trimmed = rawFile.trim();
  if (!trimmed || hasControlChars(trimmed)) return undefined;

  let relCandidate: string;
  const wsIsWin = Boolean(workspaceDir && isWindowsAbsolutePath(workspaceDir));
  const wsIsPosix = Boolean(workspaceDir?.startsWith('/') && !wsIsWin);

  if (wsIsWin && workspaceDir) {
    if (isWindowsAbsolutePath(trimmed)) {
      const absWorkspace = path.win32.resolve(toWin32Path(workspaceDir));
      const absCandidate = path.win32.resolve(toWin32Path(trimmed));
      const relLower = path.win32.relative(
        absWorkspace.toLowerCase(),
        absCandidate.toLowerCase(),
      );
      if (
        !isRelativeInsideRoot(relLower, path.win32.sep) ||
        path.win32.isAbsolute(relLower)
      ) {
        return undefined;
      }
      relCandidate = path.win32.relative(absWorkspace, absCandidate);
    } else if (trimmed.startsWith('/')) {
      return undefined;
    } else {
      relCandidate = trimmed;
    }
  } else if (wsIsPosix && workspaceDir) {
    if (isWindowsAbsolutePath(trimmed)) {
      return undefined;
    }
    if (trimmed.startsWith('/')) {
      const absWorkspace = path.posix.resolve(workspaceDir);
      const absCandidate = path.posix.resolve(trimmed);
      const rel = path.posix.relative(absWorkspace, absCandidate);
      if (
        !isRelativeInsideRoot(rel, path.posix.sep) ||
        path.posix.isAbsolute(rel)
      ) {
        return undefined;
      }
      relCandidate = rel;
    } else {
      relCandidate = trimmed;
    }
  } else {
    if (isWindowsAbsolutePath(trimmed) || trimmed.startsWith('/')) {
      return undefined;
    }
    relCandidate = trimmed;
  }

  const posixNormalized = path.posix.normalize(
    relCandidate.replaceAll('\\', '/'),
  );
  const cleaned = posixNormalized.replace(/^\.\//u, '');
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned === '..' ||
    cleaned.startsWith('../') ||
    cleaned.startsWith('/') ||
    /^[A-Za-z]:/u.test(cleaned) ||
    cleaned.split('/').some((seg) => seg === '..') ||
    cleaned === '.git' ||
    cleaned.startsWith('.git/')
  ) {
    return undefined;
  }
  return cleaned;
}

const EXTRA_DIFF_SECRET_PATTERNS: readonly [RegExp, string][] = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    '[REDACTED_PRIVATE_KEY]',
  ],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, '[REDACTED_AWS_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED_GH_TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/gu, '[REDACTED_GOOGLE_KEY]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu, '[REDACTED_SLACK_TOKEN]'],
  [/\bsk-ant-[A-Za-z0-9_-]{12,}\b/gu, '[REDACTED_ANTHROPIC_KEY]'],
  [
    /(\b(?:PASSWORD|PASSWD|PRIVATE_KEY|SECRET_KEY|CLIENT_SECRET|DATABASE_URL|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|MINIMAX_API_KEY)\s*[:=]\s*["']?)([^"'\s,;}{]{4,})/giu,
    '$1[REDACTED]',
  ],
  [
    /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}\b/gu,
    '[REDACTED_OPENAI_KEY]',
  ],
];

export interface RedactWorkerTextOptions {
  readonly workspaceDir?: string;
  readonly dataDir?: string;
  readonly homeDir?: string;
  readonly extraSecrets?: readonly string[];
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function collectPathVariants(rawPath: string | undefined): readonly string[] {
  const trimmed = rawPath?.trim();
  if (!trimmed || trimmed.length < 4) return [];
  const resolved = path.resolve(trimmed);
  const candidates = new Set<string>();
  for (const base of [resolved, trimmed]) {
    const noTrailing = base.replace(/[\\/]+$/u, '');
    if (noTrailing.length < 4) continue;
    candidates.add(noTrailing);
    candidates.add(noTrailing.replaceAll('\\', '/'));
    candidates.add(noTrailing.replaceAll('\\', '\\\\'));
  }
  return [...candidates];
}

/**
 * Redacts credentials, tokens, private keys, and host paths (`workspaceDir`, `dataDir`, `os.homedir()`)
 * from worker stream, approval, error, and diff payloads.
 */
export function redactWorkerText(
  text: string,
  options?: RedactWorkerTextOptions,
): string {
  let clean = text;
  const homeDir =
    options?.homeDir !== undefined ? options.homeDir : os.homedir();
  const pathReplacements: Array<{
    readonly variant: string;
    readonly token: string;
  }> = [];
  for (const variant of collectPathVariants(options?.workspaceDir)) {
    pathReplacements.push({ variant, token: '<workspace>' });
  }
  for (const variant of collectPathVariants(options?.dataDir)) {
    pathReplacements.push({ variant, token: '<data-dir>' });
  }
  for (const variant of collectPathVariants(homeDir)) {
    pathReplacements.push({ variant, token: '<home>' });
  }
  // Sort longest-first so `<workspace>` / `<data-dir>` inside `<home>` match before `<home>`.
  pathReplacements.sort((a, b) => b.variant.length - a.variant.length);

  const isWin = process.platform === 'win32';
  for (const { variant, token } of pathReplacements) {
    const escaped = escapeRegExpLiteral(variant);
    // Require path-segment boundaries (disallow trailing Unicode letters/numbers/`_`/`-`)
    // so `/home/dev` does NOT corrupt `/home/development/app.ts`, `/home/dev-2`, or `/home/dev数据/notes.txt`,
    // while still redacting shell operators like `cd /home/dev&& ...`, `ls /home/dev|wc -l`, and `rm -rf /home/dev*`.
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_-])`,
      isWin ? 'giu' : 'gu',
    );
    if (
      isWin
        ? clean.toLowerCase().includes(variant.toLowerCase())
        : clean.includes(variant)
    ) {
      clean = clean.replace(pattern, token);
    }
  }
  for (const [pattern, replacement] of EXTRA_DIFF_SECRET_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  return redactSensitiveText(clean, options?.extraSecrets ?? []);
}

/**
 * Redacts secrets and host paths from probe/init stderr tails BEFORE `sanitizePublicProbeReason`
 * truncates to 240 chars so credentials straddling the truncation boundary never leak partially.
 */
export function sanitizeRedactedStderrTail(
  rawStderr: string | undefined,
  options?: RedactWorkerTextOptions & { readonly privateExecutable?: string },
): string | undefined {
  if (typeof rawStderr !== 'string') return undefined;
  const trimmed = rawStderr.trim();
  if (!trimmed) return undefined;
  const redacted = redactWorkerText(trimmed, options);
  return sanitizePublicProbeReason(redacted, options?.privateExecutable);
}

/**
 * Renders a concise unified diff string from old/new text snapshots (used for ACP `diff` tool call content).
 */
export function formatSimpleUnifiedDiff(
  relativePath: string,
  oldText: string | null | undefined,
  newText: string,
): string {
  const oldLines = oldText ? oldText.split(/\r?\n/u) : [];
  const newLines = newText ? newText.split(/\r?\n/u) : [];
  const headerOld = oldText == null ? '/dev/null' : `a/${relativePath}`;
  const headerNew = `b/${relativePath}`;
  const body: string[] = [
    `--- ${headerOld}`,
    `+++ ${headerNew}`,
    `@@ -${oldLines.length === 0 ? 0 : 1},${oldLines.length} +${newLines.length === 0 ? 0 : 1},${newLines.length} @@`,
  ];
  for (const line of oldLines) {
    body.push(`-${line}`);
  }
  for (const line of newLines) {
    body.push(`+${line}`);
  }
  return body.join('\n');
}

export function resolveEffectiveAccess(
  requestAccess: WorkerAccessMode,
  targetAccess: WorkerAccessMode,
): WorkerAccessMode {
  return requestAccess === 'read' || targetAccess === 'read'
    ? 'read'
    : 'read-write';
}

const CLAUDE_ALLOWED_BOOLEAN_FLAGS = new Set<string>([
  '--strict-mcp-config',
  '--no-session-persistence',
  '--disable-slash-commands',
]);

const GEMINI_ALLOWED_BOOLEAN_FLAGS = new Set<string>(['--sandbox']);

const STRICT_POSITIVE_DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/u;
const CODEX_CANONICAL_CONFIG_KEY_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/u;
const CODEX_ALLOWED_REASONING_SUMMARIES = new Set<string>([
  'auto',
  'concise',
  'detailed',
  'none',
]);
const CODEX_ALLOWED_VERBOSITIES = new Set<string>(['low', 'medium', 'high']);

function parsePositiveBudgetString(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!STRICT_POSITIVE_DECIMAL_RE.test(trimmed)) return undefined;
  const val = Number(trimmed);
  return Number.isFinite(val) && val > 0 && val <= 10_000 ? val : undefined;
}

/**
 * Validates an optional USD max-budget cap (e.g. `claudeDefaultMaxBudgetUsd` / `defaultMaxBudgetUsd`).
 * Rejects non-finite, zero, negative, or oversized (`> 10000`) values while allowing `undefined`.
 */
export function validateOptionalMaxBudgetUsd(
  value: number | undefined,
  field = 'defaultMaxBudgetUsd',
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > 10_000
  ) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `${field} must be a finite positive number <= 10000.`,
    );
  }
  return value;
}

/**
 * Defense-in-depth validator for external adapter `target.model` (`modelId`, `providerId`, `effort`).
 * Ensures neither model nor effort can start with `-` or smuggle whitespace/control chars,
 * and enforces the strict effort enum trimmed to the backend's supported subset.
 */
export function assertValidModelSpecForBackend(
  backendId: ExternalBackendId,
  model: ExternalWorkerModelSpec | undefined,
):
  | {
      readonly providerId?: string;
      readonly modelId: string;
      readonly variant?: string;
      readonly effort?: WorkerReasoningEffort;
    }
  | undefined {
  if (!model) return undefined;
  const modelId = typeof model.modelId === 'string' ? model.modelId.trim() : '';
  if (!modelId || !isValidModelId(modelId)) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      `Invalid target.model.modelId "${String(model.modelId)}": must not start with "-" and must contain only safe identifier characters.`,
    );
  }
  let providerId: string | undefined;
  if (model.providerId !== undefined) {
    const trimmedProvider =
      typeof model.providerId === 'string' ? model.providerId.trim() : '';
    if (!trimmedProvider || !isValidProviderId(trimmedProvider)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid target.model.providerId "${String(model.providerId)}": must not start with "-" and must contain only safe identifier characters.`,
      );
    }
    providerId = trimmedProvider;
  }
  let effort: WorkerReasoningEffort | undefined;
  if (model.effort !== undefined) {
    if (typeof model.effort !== 'string') {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid target.model.effort: expected one of ${VALID_WORKER_REASONING_EFFORTS.join(', ')}.`,
      );
    }
    const normalized = normalizeReasoningEffort(model.effort);
    if (!normalized) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Invalid target.model.effort "${model.effort}": expected one of ${VALID_WORKER_REASONING_EFFORTS.join(', ')}.`,
      );
    }
    if (!isEffortSupportedByExternalBackend(backendId, normalized)) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Unsupported target.model.effort "${normalized}" for backend "${backendId}": supported values are ${EXTERNAL_BACKEND_SUPPORTED_EFFORTS[backendId].join(', ')}.`,
      );
    }
    effort = normalized;
  }
  return {
    ...(providerId ? { providerId } : {}),
    modelId,
    ...(model.variant !== undefined ? { variant: model.variant } : {}),
    ...(effort ? { effort } : {}),
  };
}

function parseTomlStringArrayLiteral(
  rawVal: string,
): readonly string[] | undefined {
  const trimmed = rawVal.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    return undefined;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) {
    return [];
  }
  // Parse comma-separated quoted TOML strings strictly (rejects unquoted/malformed elements).
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/u.test(inner[i] ?? '')) i += 1;
    if (i >= inner.length) break;
    const quote = inner[i];
    if (quote !== '"' && quote !== "'") return undefined;
    i += 1;
    let value = '';
    let closed = false;
    while (i < inner.length) {
      const ch = inner[i];
      if (quote === '"' && ch === '\\') {
        if (i + 1 >= inner.length) return undefined;
        value += inner[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) {
        closed = true;
        i += 1;
        break;
      }
      value += ch;
      i += 1;
    }
    if (!closed) return undefined;
    items.push(value);
    while (i < inner.length && /\s/u.test(inner[i] ?? '')) i += 1;
    if (i < inner.length) {
      if (inner[i] !== ',') return undefined;
      i += 1;
    }
  }
  return items;
}

/**
 * Strictly parses a simple TOML string literal (`"..."` / `'...'`) or bare identifier token.
 * Rejects mismatched quotes, embedded quotes/escapes, inline tables, or extra trailing tokens.
 */
function parseTomlSimpleScalar(rawVal: string): string | undefined {
  const trimmed = rawVal.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    if (trimmed.length < 2 || trimmed[trimmed.length - 1] !== quote) {
      return undefined;
    }
    const inner = trimmed.slice(1, -1);
    if (inner.includes(quote) || (quote === '"' && inner.includes('\\'))) {
      return undefined;
    }
    return inner;
  }
  if (/^[a-z0-9_-]+$/iu.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

const SAFE_EXACT_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * Strict allowlist validator for Codex `-c` / `--config` TOML overrides (WP-A3).
 * Rejects quoted/bracketed/spaced TOML key paths and permits ONLY explicitly allowlisted
 * canonical keys with strictly validated values (including tightening-only `shell_environment_policy.*`).
 */
function isAllowedCodexConfigOverride(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx <= 0) return false;

  const rawKey = trimmed.slice(0, eqIdx).trim();
  const rawVal = trimmed.slice(eqIdx + 1).trim();
  if (!rawKey || !rawVal) return false;

  // Reject any quotes, brackets, braces, backslashes, or internal whitespace in TOML key paths.
  if (
    /["'[\]{}\\\s]/u.test(rawKey) ||
    !CODEX_CANONICAL_CONFIG_KEY_RE.test(rawKey)
  ) {
    return false;
  }

  switch (rawKey) {
    case 'shell_environment_policy.inherit': {
      const scalar = parseTomlSimpleScalar(rawVal)?.toLowerCase();
      return scalar === 'none' || scalar === 'core';
    }
    case 'shell_environment_policy.ignore_default_excludes': {
      return rawVal.toLowerCase() === 'false';
    }
    case 'shell_environment_policy.exclude': {
      const items = parseTomlStringArrayLiteral(rawVal);
      return Boolean(
        items && items.length > 0 && items.every((s) => s.trim().length > 0),
      );
    }
    case 'shell_environment_policy.include_only': {
      const items = parseTomlStringArrayLiteral(rawVal);
      return Boolean(
        items &&
          items.length > 0 &&
          items.every((s) => SAFE_EXACT_ENV_NAME_RE.test(s)),
      );
    }
    case 'model_reasoning_effort': {
      const scalar = parseTomlSimpleScalar(rawVal);
      return (
        scalar !== undefined && normalizeReasoningEffort(scalar) !== undefined
      );
    }
    case 'model_reasoning_summary': {
      const scalar = parseTomlSimpleScalar(rawVal)?.toLowerCase();
      return (
        scalar !== undefined && CODEX_ALLOWED_REASONING_SUMMARIES.has(scalar)
      );
    }
    case 'model_verbosity': {
      const scalar = parseTomlSimpleScalar(rawVal)?.toLowerCase();
      return scalar !== undefined && CODEX_ALLOWED_VERBOSITIES.has(scalar);
    }
    case 'hide_agent_reasoning':
    case 'show_raw_agent_reasoning': {
      const lower = rawVal.toLowerCase();
      return lower === 'true' || lower === 'false';
    }
    default:
      return false;
  }
}

function throwForbiddenExtraArg(
  backendId: ExternalBackendId,
  detail: string,
): never {
  throw new HttpError(
    403,
    'FORBIDDEN_EXTRA_ARG',
    `External worker extraArg ${detail} is not permitted by the "${backendId}" allowlist.`,
  );
}

function assertSafeExtraArgString(arg: unknown): string {
  if (
    typeof arg !== 'string' ||
    arg.length === 0 ||
    arg.includes('\0') ||
    arg.includes('\r') ||
    arg.includes('\n')
  ) {
    throw new HttpError(
      400,
      'INVALID_EXTRA_ARG',
      'External worker extraArgs must contain safe single-line strings.',
    );
  }
  return arg;
}

/**
 * Validates user-configured `extraArgs` against a strict per-backend allowlist for the
 * 5 retained external adapters (`acp:agy`, `acp:gemini`, `acp:opencode`,
 * `native:codex-app-server`, `native:claude-sdk`) so privilege/sandbox/profile/MCP/config
 * bypass flags and unknown options are always rejected fail-closed (WP-A3).
 */
export function assertSafeExtraArgsForBackend(
  backendId: ExternalBackendId,
  extraArgs: readonly string[] | undefined,
): readonly string[] {
  if (!extraArgs || extraArgs.length === 0) {
    return [];
  }
  const out: string[] = [];

  switch (backendId) {
    case 'native:codex-app-server': {
      for (let i = 0; i < extraArgs.length; i += 1) {
        const arg = assertSafeExtraArgString(extraArgs[i]);
        if (arg === '-c' || arg === '--config') {
          if (i + 1 >= extraArgs.length) {
            throwForbiddenExtraArg(backendId, `"${arg}" (missing value)`);
          }
          const nextVal = assertSafeExtraArgString(extraArgs[i + 1]);
          if (!isAllowedCodexConfigOverride(nextVal)) {
            throwForbiddenExtraArg(backendId, `"${arg} ${nextVal}"`);
          }
          out.push(arg, nextVal);
          i += 1;
          continue;
        }
        if (arg.startsWith('-c=') || arg.startsWith('--config=')) {
          const val = arg.slice(arg.indexOf('=') + 1);
          if (!isAllowedCodexConfigOverride(val)) {
            throwForbiddenExtraArg(backendId, `"${arg}"`);
          }
          out.push(arg);
          continue;
        }
        if (arg.startsWith('-c') && arg.length > 2) {
          const val = arg.slice(2);
          if (!isAllowedCodexConfigOverride(val)) {
            throwForbiddenExtraArg(backendId, `"${arg}"`);
          }
          out.push(arg);
          continue;
        }
        throwForbiddenExtraArg(backendId, `"${arg}"`);
      }
      return out;
    }

    case 'native:claude-sdk': {
      for (let i = 0; i < extraArgs.length; i += 1) {
        const arg = assertSafeExtraArgString(extraArgs[i]);
        if (CLAUDE_ALLOWED_BOOLEAN_FLAGS.has(arg)) {
          out.push(arg);
          continue;
        }
        if (arg === '--max-budget-usd') {
          if (i + 1 >= extraArgs.length) {
            throwForbiddenExtraArg(backendId, `"${arg}" (missing value)`);
          }
          const nextVal = assertSafeExtraArgString(extraArgs[i + 1]);
          if (parsePositiveBudgetString(nextVal) === undefined) {
            throwForbiddenExtraArg(backendId, `"${arg} ${nextVal}"`);
          }
          out.push(arg, nextVal);
          i += 1;
          continue;
        }
        if (arg.startsWith('--max-budget-usd=')) {
          const val = arg.slice('--max-budget-usd='.length);
          if (parsePositiveBudgetString(val) === undefined) {
            throwForbiddenExtraArg(backendId, `"${arg}"`);
          }
          out.push(arg);
          continue;
        }
        if (arg === '--fallback-model') {
          if (i + 1 >= extraArgs.length) {
            throwForbiddenExtraArg(backendId, `"${arg}" (missing value)`);
          }
          const nextVal = assertSafeExtraArgString(extraArgs[i + 1]);
          if (!isValidModelId(nextVal)) {
            throwForbiddenExtraArg(backendId, `"${arg} ${nextVal}"`);
          }
          out.push(arg, nextVal);
          i += 1;
          continue;
        }
        if (arg.startsWith('--fallback-model=')) {
          const val = arg.slice('--fallback-model='.length);
          if (!isValidModelId(val)) {
            throwForbiddenExtraArg(backendId, `"${arg}"`);
          }
          out.push(arg);
          continue;
        }
        throwForbiddenExtraArg(backendId, `"${arg}"`);
      }
      return out;
    }

    case 'acp:gemini': {
      for (const rawArg of extraArgs) {
        const arg = assertSafeExtraArgString(rawArg);
        if (!GEMINI_ALLOWED_BOOLEAN_FLAGS.has(arg)) {
          throwForbiddenExtraArg(backendId, `"${arg}"`);
        }
        out.push(arg);
      }
      return out;
    }

    case 'acp:agy':
    case 'acp:opencode': {
      const first = assertSafeExtraArgString(extraArgs[0]);
      return throwForbiddenExtraArg(backendId, `"${first}"`);
    }

    default: {
      const first = assertSafeExtraArgString(extraArgs[0]);
      return throwForbiddenExtraArg(backendId, `"${first}"`);
    }
  }
}

export function assertValidExtraArgs(
  extraArgs: readonly string[] | undefined,
  forbiddenFlags?: ReadonlySet<string>,
): readonly string[] {
  if (!extraArgs || extraArgs.length === 0) return [];
  const out: string[] = [];
  for (const rawArg of extraArgs) {
    const arg = assertSafeExtraArgString(rawArg);
    if (forbiddenFlags) {
      const flagHead = arg.split('=')[0]?.toLowerCase() ?? '';
      if (forbiddenFlags.has(flagHead)) {
        throw new HttpError(
          403,
          'FORBIDDEN_EXTRA_ARG',
          `External worker extraArg "${arg}" is forbidden by compliance/security policy.`,
        );
      }
    }
    out.push(arg);
  }
  return out;
}

export function buildTimeoutAbortSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  readonly signal: AbortSignal;
  readonly didTimeout: () => boolean;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(parentSignal?.reason);
    }
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0 &&
    !controller.signal.aborted
  ) {
    timer = setTimeout(() => {
      timedOut = true;
      if (!controller.signal.aborted) {
        controller.abort(
          new Error(`Permission request timed out after ${timeoutMs}ms`),
        );
      }
    }, Math.trunc(timeoutMs));
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}
