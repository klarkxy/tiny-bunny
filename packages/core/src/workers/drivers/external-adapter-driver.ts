import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import type {
  ExternalBackendId,
  ExternalWorkerTargetSpec,
  PermissionReply,
  WorkerAccessMode,
  WorkerProfile,
} from '@tiny-bunny/shared-contract';
import { HttpError } from '../../server/validation.js';
import {
  assertClaudeCompliance,
  formatSimpleUnifiedDiff,
  isClaudeBackendId,
  isMutatingToolRequest,
  normalizeSafeRelativePath,
  redactWorkerText,
  resolveEffectiveAccess,
  resolveEffectiveProcessEnv,
  truncateUtf8Bytes,
} from '../adapters/common.js';
import type { WorkerConcurrencyScheduler } from '../concurrency-scheduler.js';
import type {
  AdapterStreamEvent,
  CoreScheduleEvent,
  ExternalAgentAdapter,
  ExternalTurnRequest,
  ProcessOwnership,
  SlotLease,
  WaitingSlotPolicy,
  WorkerDriver,
  WorkerDriverHooks,
  WorkerPermissionRequest,
  WorkerPriority,
  WorkerRunHandle,
  WorkerRunResult,
  WorkerTurnRequest,
} from '../contracts.js';
import {
  inferExternalProviderKey,
  normalizeWorkerProviderId,
} from '../defaults.js';
import { inspectGitWorkspace } from '../workspace-manager.js';

export const DEFAULT_TOOL_OUTPUT_THROTTLE_MS = 50;
export const DEFAULT_MAX_TOOL_OUTPUT_BYTES_PER_EVENT = 8 * 1024;
export const DEFAULT_MAX_TOOL_OUTPUT_BYTES_PER_TOOL = 64 * 1024;
export const DEFAULT_MAX_DIFF_FILES = 50;
export const DEFAULT_MAX_DIFF_BYTES_PER_FILE = 32 * 1024;
export const DEFAULT_MAX_TOTAL_DIFF_BYTES = 256 * 1024;
export const DEFAULT_MAX_SOURCE_FILE_BYTES_FOR_DIFF = 256 * 1024;

const GIT_ENV_STRIP_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
] as const;

export interface ExternalDriverTurnRequest extends WorkerTurnRequest {
  /**
   * Optional caller-owned `SlotLease`. When provided, `ExternalAgentWorkerDriver` coordinates
   * `waitingSlotPolicy` suspend/resume around permission prompts without double-acquiring slots.
   */
  readonly lease?: SlotLease;
  /**
   * When true (or when `deps.manageConcurrency` is true) and no `lease` is passed, the driver
   * acquires a `SlotLease` from `deps.scheduler` and releases it ONLY after confirmed exit.
   */
  readonly acquireLease?: boolean;
  readonly priority?: WorkerPriority;
  readonly isIsolatedGitWorktree?: boolean;
}

export interface ExternalAgentWorkerDriverDeps {
  readonly getAdapter: (
    backendId: ExternalBackendId,
  ) => ExternalAgentAdapter | undefined;
  readonly scheduler?: WorkerConcurrencyScheduler;
  readonly resolveProfile?: (profileId: string) => WorkerProfile | undefined;
  /**
   * When true, `startTurn()` automatically acquires/manages a `SlotLease` on `scheduler` unless
   * `request.lease` is supplied. Defaults to `false` when wired inside `WorkerService` so
   * higher-level orchestrators (`SwarmScheduler`) that already hold a `SlotLease` never double-count.
   */
  readonly manageConcurrency?: boolean;
  readonly toolOutputThrottleMs?: number;
  readonly maxToolOutputBytesPerEvent?: number;
  readonly maxToolOutputBytesPerTool?: number;
  readonly maxDiffFiles?: number;
  readonly maxDiffBytesPerFile?: number;
  readonly maxTotalDiffBytes?: number;
  readonly maxSourceFileBytesForDiff?: number;
  readonly extraSecrets?: () => readonly string[];
}

export interface SynthesizedDiffFile {
  readonly relativePath: string;
  readonly kind: 'added' | 'modified' | 'deleted' | 'renamed';
  readonly diff?: string;
}

export interface FallbackGitDiffOptions {
  readonly workspaceDir: string;
  readonly maxFiles?: number;
  readonly maxBytesPerFile?: number;
  readonly maxTotalBytes?: number;
  readonly maxSourceFileBytes?: number;
  readonly extraSecrets?: readonly string[];
}

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_STRIP_KEYS) {
    delete env[key];
    if (process.platform === 'win32') {
      const lower = key.toLowerCase();
      for (const existing of Object.keys(env)) {
        if (existing.toLowerCase() === lower) {
          delete env[existing];
        }
      }
    }
  }
  return env;
}

function runGitSafe(
  cwd: string,
  args: readonly string[],
  maxBuffer = 2 * 1024 * 1024,
): { readonly ok: boolean; readonly stdout: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      env: buildSanitizedGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer,
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function isBinaryFileHead(absPath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(absPath, 'r');
    const buf = Buffer.alloc(8192);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

interface PorcelainEntry {
  readonly rawPath: string;
  readonly kind: 'added' | 'modified' | 'deleted' | 'renamed';
  readonly untracked: boolean;
}

function parsePorcelainZ(output: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = [];
  const tokens = output.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0] ?? ' ';
    const y = token[1] ?? ' ';
    const filePath = token.slice(3);
    if (!filePath) continue;

    if (x === '?' && y === '?') {
      entries.push({ rawPath: filePath, kind: 'added', untracked: true });
      continue;
    }
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      // In `git status --porcelain=v1 -z`, renames/copies emit `XY new\0old\0`.
      i += 1;
      entries.push({
        rawPath: filePath,
        kind: x === 'C' || y === 'C' ? 'added' : 'renamed',
        untracked: false,
      });
      continue;
    }
    if (x === 'D' || y === 'D') {
      entries.push({ rawPath: filePath, kind: 'deleted', untracked: false });
      continue;
    }
    if (x === 'A' || y === 'A') {
      entries.push({ rawPath: filePath, kind: 'added', untracked: false });
      continue;
    }
    entries.push({ rawPath: filePath, kind: 'modified', untracked: false });
  }
  return entries;
}

function collectGitBinaryPaths(workspaceDir: string): Set<string> {
  const binaryPaths = new Set<string>();
  const numstat = runGitSafe(workspaceDir, [
    'diff',
    'HEAD',
    '--numstat',
    '-z',
    '--no-ext-diff',
  ]);
  const raw = numstat.ok
    ? numstat.stdout
    : runGitSafe(workspaceDir, ['diff', '--numstat', '-z', '--no-ext-diff'])
        .stdout;
  if (!raw) return binaryPaths;

  for (const part of raw.split('\0')) {
    if (!part) continue;
    if (part.startsWith('-\t-\t')) {
      const p = part.slice(4);
      const norm = normalizeSafeRelativePath(p, workspaceDir);
      if (norm) binaryPaths.add(norm);
    }
  }
  return binaryPaths;
}

/**
 * Synthesizes a sanitized fallback worktree `git diff` when a writable external adapter completes
 * without emitting explicit `diff.updated` events:
 * - Confines every file path through `normalizeSafeRelativePath`.
 * - Skips binary files (NUL bytes / Git numstat `-`) and oversized files (`> maxSourceFileBytes`).
 * - Redacts secrets and host workspace paths across every unified diff payload.
 */
export function synthesizeFallbackWorktreeDiff(
  options: FallbackGitDiffOptions,
): readonly SynthesizedDiffFile[] {
  const wsInfo = inspectGitWorkspace(options.workspaceDir);
  if (!wsInfo.isGit) return [];

  const workspaceAbs = path.resolve(options.workspaceDir);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_DIFF_FILES;
  const maxBytesPerFile =
    options.maxBytesPerFile ?? DEFAULT_MAX_DIFF_BYTES_PER_FILE;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_DIFF_BYTES;
  const maxSourceBytes =
    options.maxSourceFileBytes ?? DEFAULT_MAX_SOURCE_FILE_BYTES_FOR_DIFF;
  const extraSecrets = options.extraSecrets ?? [];

  const statusRes = runGitSafe(workspaceAbs, [
    'status',
    '--porcelain=v1',
    '-z',
    '-uall',
  ]);
  if (!statusRes.ok || !statusRes.stdout) return [];

  const entries = parsePorcelainZ(statusRes.stdout);
  if (entries.length === 0) return [];

  const gitBinaryPaths = collectGitBinaryPaths(workspaceAbs);
  const hasHead = runGitSafe(workspaceAbs, [
    'rev-parse',
    '--verify',
    'HEAD',
  ]).ok;

  const files: SynthesizedDiffFile[] = [];
  const seen = new Set<string>();
  let totalDiffBytes = 0;

  for (const entry of entries) {
    if (files.length >= maxFiles) break;
    const safeRel = normalizeSafeRelativePath(entry.rawPath, workspaceAbs);
    if (!safeRel || seen.has(safeRel)) continue;
    seen.add(safeRel);

    if (gitBinaryPaths.has(safeRel)) continue;

    const absFile = path.resolve(workspaceAbs, safeRel);
    if (entry.kind !== 'deleted') {
      if (!existsSync(absFile)) continue;
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(absFile);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size > maxSourceBytes) continue;
      if (isBinaryFileHead(absFile)) continue;
    }

    let rawDiff = '';
    if (entry.untracked) {
      try {
        const content = readFileSync(absFile, 'utf8');
        rawDiff = formatSimpleUnifiedDiff(safeRel, null, content);
      } catch {
        continue;
      }
    } else {
      const diffArgs = hasHead
        ? ['diff', 'HEAD', '--no-ext-diff', '--no-color', '--', safeRel]
        : ['diff', '--no-ext-diff', '--no-color', '--', safeRel];
      const diffRes = runGitSafe(workspaceAbs, diffArgs);
      if (diffRes.ok && diffRes.stdout.trim()) {
        rawDiff = diffRes.stdout;
      } else if (entry.kind === 'added') {
        const cachedRes = runGitSafe(workspaceAbs, [
          'diff',
          '--cached',
          '--no-ext-diff',
          '--no-color',
          '--',
          safeRel,
        ]);
        rawDiff = cachedRes.ok ? cachedRes.stdout : '';
      }
    }

    if (/^Binary files .* differ$/mu.test(rawDiff)) {
      continue;
    }

    const remainingTotal = Math.max(0, maxTotalBytes - totalDiffBytes);
    const budget = Math.min(maxBytesPerFile, remainingTotal);
    let finalDiff: string | undefined;
    if (rawDiff.length > 0 && budget > 0) {
      // Bound raw diff before redaction to prevent giant strings stalling CPU, then redact & cap.
      const preBounded = truncateUtf8Bytes(rawDiff, budget * 2).text;
      const redacted = redactWorkerText(preBounded, {
        workspaceDir: workspaceAbs,
        extraSecrets,
      });
      const capped = truncateUtf8Bytes(redacted, budget);
      finalDiff = capped.truncated
        ? `${capped.text}\n... [diff truncated]`
        : capped.text;
      totalDiffBytes += Buffer.byteLength(finalDiff, 'utf8');
    }

    files.push({
      relativePath: safeRel,
      kind: entry.kind,
      ...(finalDiff !== undefined ? { diff: finalDiff } : {}),
    });
  }

  return files;
}

interface ToolOutputBufferState {
  pendingText: string;
  emittedBytes: number;
  exhausted: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Throttles and truncates noisy `tool.output` event streams per `toolCallId` while
 * redacting secrets and ensuring tail chunks are always flushed on tool/turn completion.
 */
class ToolOutputThrottler {
  private readonly states = new Map<string, ToolOutputBufferState>();

  constructor(
    private readonly emit: (event: AdapterStreamEvent) => void,
    private readonly options: {
      readonly throttleMs: number;
      readonly maxBytesPerEvent: number;
      readonly maxBytesPerTool: number;
      readonly workspaceDir: string;
      readonly extraSecrets: readonly string[];
    },
  ) {}

  push(toolCallId: string, chunk: string, alreadyTruncated?: boolean): void {
    let state = this.states.get(toolCallId);
    if (!state) {
      state = { pendingText: '', emittedBytes: 0, exhausted: false };
      this.states.set(toolCallId, state);
    }
    if (state.exhausted) return;

    const cleanChunk = redactWorkerText(chunk, {
      workspaceDir: this.options.workspaceDir,
      extraSecrets: this.options.extraSecrets,
    });
    state.pendingText += cleanChunk;

    if (
      this.options.throttleMs <= 0 ||
      Buffer.byteLength(state.pendingText, 'utf8') >=
        this.options.maxBytesPerEvent ||
      alreadyTruncated
    ) {
      this.flushTool(toolCallId, alreadyTruncated);
      return;
    }

    if (state.timer === undefined) {
      state.timer = setTimeout(() => {
        this.flushTool(toolCallId, false);
      }, this.options.throttleMs);
      state.timer.unref?.();
    }
  }

  flushTool(toolCallId: string, markTruncated = false): void {
    const state = this.states.get(toolCallId);
    if (!state) return;
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (!state.pendingText || state.exhausted) {
      state.pendingText = '';
      return;
    }

    const remainingToolBudget = Math.max(
      0,
      this.options.maxBytesPerTool - state.emittedBytes,
    );
    const eventCap = Math.min(
      this.options.maxBytesPerEvent,
      remainingToolBudget,
    );
    const raw = state.pendingText;
    state.pendingText = '';

    if (eventCap <= 0) {
      state.exhausted = true;
      return;
    }

    const capped = truncateUtf8Bytes(raw, eventCap);
    state.emittedBytes += Buffer.byteLength(capped.text, 'utf8');
    const hitToolCap = state.emittedBytes >= this.options.maxBytesPerTool;
    if (hitToolCap) {
      state.exhausted = true;
    }
    const truncated = Boolean(markTruncated || capped.truncated || hitToolCap);

    this.emit({
      type: 'tool.output',
      toolCallId,
      chunk: truncated
        ? `${capped.text}${capped.text.endsWith('\n') ? '' : '\n'}[output truncated]`
        : capped.text,
      ...(truncated ? { truncated: true } : {}),
    });
  }

  flushAll(): void {
    for (const toolCallId of [...this.states.keys()]) {
      this.flushTool(toolCallId, false);
    }
  }

  dispose(): void {
    for (const state of this.states.values()) {
      if (state.timer !== undefined) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
    }
    this.states.clear();
  }
}

function safeEmitStream(
  hooks: WorkerDriverHooks,
  event: AdapterStreamEvent,
): void {
  try {
    hooks.onStreamEvent?.(event);
  } catch {
    // Isolate observer exceptions.
  }
}

function safeEmitSchedule(
  hooks: WorkerDriverHooks,
  event: CoreScheduleEvent,
): void {
  try {
    hooks.onScheduleEvent?.(event);
  } catch {
    // Isolate observer exceptions.
  }
}

interface ActiveExternalTurn {
  readonly cancel: (
    reason?: string,
  ) => Promise<{ readonly confirmed: boolean }>;
}

/**
 * Unified `ExternalAgentWorkerDriver` (`kind: 'external'`):
 * - Dispatches external worker targets cleanly to registered `ExternalAgentAdapter` instances
 *   (`acp:*`, `native:codex-app-server`, `native:claude-sdk`, `cli-ndjson:*`).
 * - Enforces `wrapPermissionGate(effectiveAccess, hooks)` (read-only hard deny + single-source approval).
 * - Coordinates `waitingSlotPolicy` (`suspendForWaiting` / `resumeFromWaiting`) around human approval pauses.
 * - Throttles & truncates noisy `tool.output` payloads and sanitizes all `diff.updated` paths/secrets.
 * - Synthesizes sanitized fallback worktree `git diff` when a writable turn completes without emitting diffs.
 * - Propagates adapter `rate_limited` events to `WorkerConcurrencyScheduler.recordRateLimit(...)`.
 * - Releases driver-owned `SlotLease` ONLY after confirmed turn/process exit!
 */
export class ExternalAgentWorkerDriver implements WorkerDriver {
  readonly kind = 'external' as const;
  readonly waitingSlotPolicy: WaitingSlotPolicy = 'release-llm-keep-process';
  readonly processOwnership: ProcessOwnership = 'per-session';

  private readonly deps: ExternalAgentWorkerDriverDeps;
  private readonly activeTurns = new Map<string, ActiveExternalTurn>();
  private disposed = false;

  constructor(deps: ExternalAgentWorkerDriverDeps) {
    this.deps = deps;
  }

  /**
   * Defense-in-depth permission gate wrapper:
   * - Hard-denies mutating tools under `access === 'read'`.
   * - Coordinates `waitingSlotPolicy` suspend/resume when a `SlotLease` is attached.
   * - Enforces fail-closed `'deny'` on cancel, abort, or hook exceptions, and NEVER escalates beyond `'allow-once'`.
   */
  wrapPermissionGate(
    effectiveAccess: WorkerAccessMode,
    hooks: WorkerDriverHooks,
    options?: {
      readonly lease?: SlotLease;
      readonly turnSignal?: AbortSignal;
    },
  ): WorkerDriverHooks['requestPermission'] {
    return async (
      request: WorkerPermissionRequest,
      signal?: AbortSignal,
    ): Promise<PermissionReply> => {
      const turnSignal = options?.turnSignal;
      if (turnSignal?.aborted || signal?.aborted) {
        return 'deny';
      }

      const normalizedAction =
        request.action.trim() || request.toolName.trim() || 'tool';
      if (
        effectiveAccess === 'read' &&
        isMutatingToolRequest(request.toolName, undefined, normalizedAction)
      ) {
        return 'deny';
      }

      const lease = options?.lease;
      let suspendedHere = false;
      if (lease && !lease.released && !lease.suspended) {
        lease.suspendForWaiting();
        suspendedHere = true;
      }

      try {
        const decision = await hooks.requestPermission(
          {
            ...request,
            action: normalizedAction,
          },
          signal ?? turnSignal,
        );

        if (turnSignal?.aborted || signal?.aborted) {
          return 'deny';
        }

        if (suspendedHere && lease && !lease.released && lease.suspended) {
          try {
            await lease.resumeFromWaiting(signal ?? turnSignal);
          } catch {
            return 'deny';
          }
          suspendedHere = false;
        }

        if (turnSignal?.aborted || signal?.aborted) {
          return 'deny';
        }

        return decision === 'allow-once' ? 'allow-once' : 'deny';
      } catch {
        return 'deny';
      } finally {
        if (suspendedHere && lease && !lease.released && lease.suspended) {
          // If turn is not aborted and we failed before resuming, resume cleanly so slots stay consistent.
          if (!turnSignal?.aborted && !signal?.aborted) {
            await lease
              .resumeFromWaiting(signal ?? turnSignal)
              .catch(() => undefined);
          }
        }
      }
    };
  }

  private resolveRateLimitBucketKey(
    target: ExternalWorkerTargetSpec,
    bucketHint?: string,
  ): string {
    const trimmedHint = bucketHint?.trim();
    if (
      trimmedHint &&
      (trimmedHint.startsWith('provider:') ||
        trimmedHint.startsWith('model:') ||
        trimmedHint.startsWith('adapter:') ||
        trimmedHint.startsWith('profile:') ||
        trimmedHint.startsWith('backend:'))
    ) {
      return trimmedHint;
    }
    const providerId = target.model?.providerId
      ? normalizeWorkerProviderId(target.model.providerId)
      : inferExternalProviderKey(target.backendId);
    return `provider:${providerId}:${target.authMode}`;
  }

  async startTurn(
    rawRequest: WorkerTurnRequest | ExternalDriverTurnRequest,
    hooks: WorkerDriverHooks,
  ): Promise<WorkerRunHandle> {
    const request = rawRequest as ExternalDriverTurnRequest;
    if (this.disposed) {
      throw new HttpError(
        503,
        'DRIVER_DISPOSED',
        'ExternalAgentWorkerDriver has been disposed and cannot accept new turns.',
      );
    }
    if (request.target.kind !== 'external') {
      throw new HttpError(
        400,
        'INVALID_DRIVER_TARGET',
        `ExternalAgentWorkerDriver cannot execute target kind "${request.target.kind}".`,
      );
    }
    if (request.signal?.aborted) {
      throw new HttpError(
        499,
        'TURN_ABORTED',
        `External worker turn "${request.runId}" was aborted before start.`,
      );
    }
    if (this.activeTurns.has(request.runId)) {
      throw new HttpError(
        409,
        'DUPLICATE_RUN_ID',
        `External worker runId "${request.runId}" is already active.`,
      );
    }

    const adapter = this.deps.getAdapter(request.target.backendId);
    if (!adapter) {
      throw new HttpError(
        503,
        'EXTERNAL_ADAPTER_UNAVAILABLE',
        `External worker adapter "${request.target.backendId}" is not registered (fail-closed).`,
      );
    }

    const effectiveAccess = resolveEffectiveAccess(
      request.access,
      request.target.access,
    );
    const effectiveTarget: ExternalWorkerTargetSpec =
      effectiveAccess === 'read'
        ? {
            ...request.target,
            access: 'read',
            sandboxMode: 'read-only',
            approvalPolicy: 'read-only',
          }
        : request.target;

    // Fast-fail Claude consumer OAuth compliance BEFORE acquiring any concurrency slot.
    if (
      isClaudeBackendId(effectiveTarget.backendId) &&
      effectiveTarget.authMode === 'local-cli-session'
    ) {
      assertClaudeCompliance(
        effectiveTarget.backendId,
        effectiveTarget.authMode,
        resolveEffectiveProcessEnv(),
      );
    }

    const shouldAcquireLease =
      !request.lease &&
      Boolean(this.deps.scheduler) &&
      (request.acquireLease === true || this.deps.manageConcurrency === true);

    let ownedLease: SlotLease | undefined;
    if (shouldAcquireLease && this.deps.scheduler) {
      const profile = this.deps.resolveProfile?.(request.profileId);
      const isGit =
        request.isIsolatedGitWorktree ??
        inspectGitWorkspace(request.workspaceDir).isGit;
      const acq = this.deps.scheduler.tryAcquireOrEnqueue({
        runId: request.runId,
        profileId: request.profileId,
        target: effectiveTarget,
        access: effectiveAccess,
        workspaceDir: request.workspaceDir,
        isIsolatedGitWorktree: isGit,
        priority: request.priority,
        waitingSlotPolicy: adapter.waitingSlotPolicy,
        ...(profile?.maxConcurrencyOverride !== undefined
          ? { profileMaxConcurrencyOverride: profile.maxConcurrencyOverride }
          : {}),
        signal: request.signal,
        onScheduleEvent: hooks.onScheduleEvent,
      });
      ownedLease = acq.acquired ? acq.lease : await acq.wait;
    }

    const activeLease = ownedLease ?? request.lease;
    const turnAbort = new AbortController();
    const workspaceAbs = path.resolve(request.workspaceDir);
    const extraSecrets = this.deps.extraSecrets?.() ?? [];

    let emittedExplicitDiff = false;
    let adapterDeferredTurnFinished: Extract<
      AdapterStreamEvent,
      { readonly type: 'turn.finished' }
    > | null = null;
    let exitConfirmed = false;
    let leaseReleased = false;

    const releaseOwnedLeaseIfConfirmed = () => {
      if (!ownedLease || leaseReleased || !exitConfirmed) return;
      leaseReleased = true;
      ownedLease.release();
    };

    const throttler = new ToolOutputThrottler(
      (ev) => safeEmitStream(hooks, ev),
      {
        throttleMs:
          this.deps.toolOutputThrottleMs ?? DEFAULT_TOOL_OUTPUT_THROTTLE_MS,
        maxBytesPerEvent:
          this.deps.maxToolOutputBytesPerEvent ??
          DEFAULT_MAX_TOOL_OUTPUT_BYTES_PER_EVENT,
        maxBytesPerTool:
          this.deps.maxToolOutputBytesPerTool ??
          DEFAULT_MAX_TOOL_OUTPUT_BYTES_PER_TOOL,
        workspaceDir: workspaceAbs,
        extraSecrets,
      },
    );

    const wrappedPermission = this.wrapPermissionGate(effectiveAccess, hooks, {
      lease: activeLease,
      turnSignal: turnAbort.signal,
    });

    const adapterHooks: WorkerDriverHooks = {
      requestPermission: wrappedPermission,
      onScheduleEvent: hooks.onScheduleEvent,
      onStreamEvent: (event: AdapterStreamEvent) => {
        if (event.type === 'tool.output') {
          throttler.push(event.toolCallId, event.chunk, event.truncated);
          return;
        }
        if (event.type === 'tool.finished') {
          throttler.flushTool(event.toolCallId, false);
          safeEmitStream(hooks, event);
          return;
        }
        if (event.type === 'diff.updated') {
          const sanitizedFiles: SynthesizedDiffFile[] = [];
          for (const file of event.files) {
            const safeRel = normalizeSafeRelativePath(
              file.relativePath,
              workspaceAbs,
            );
            if (!safeRel) continue;
            const redactedDiff =
              file.diff !== undefined
                ? truncateUtf8Bytes(
                    redactWorkerText(file.diff, {
                      workspaceDir: workspaceAbs,
                      extraSecrets,
                    }),
                    this.deps.maxDiffBytesPerFile ??
                      DEFAULT_MAX_DIFF_BYTES_PER_FILE,
                  ).text
                : undefined;
            sanitizedFiles.push({
              relativePath: safeRel,
              kind: file.kind,
              ...(redactedDiff !== undefined ? { diff: redactedDiff } : {}),
            });
          }
          if (sanitizedFiles.length > 0) {
            emittedExplicitDiff = true;
            safeEmitStream(hooks, {
              type: 'diff.updated',
              files: sanitizedFiles,
            });
          }
          return;
        }
        if (event.type === 'rate_limited') {
          const bucketKey = this.resolveRateLimitBucketKey(
            effectiveTarget,
            event.bucketHint,
          );
          this.deps.scheduler?.recordRateLimit(
            bucketKey,
            event.retryAfterMs !== undefined
              ? { retryAfterMs: event.retryAfterMs }
              : undefined,
          );
          safeEmitStream(hooks, {
            ...event,
            bucketHint: bucketKey,
            ...(event.message
              ? {
                  message: redactWorkerText(event.message, {
                    workspaceDir: workspaceAbs,
                    extraSecrets,
                  }),
                }
              : {}),
          });
          return;
        }
        if (event.type === 'turn.finished') {
          // Hold `turn.finished` until fallback git diff (if needed) has been emitted first.
          throttler.flushAll();
          adapterDeferredTurnFinished = event;
          return;
        }
        safeEmitStream(hooks, event);
      },
    };

    const profile = this.deps.resolveProfile?.(request.profileId);
    const mergedMetadata: Record<string, string> = {
      ...(request.metadata ?? {}),
    };
    if (
      profile?.budgetCapUsdPerTask !== undefined &&
      !mergedMetadata.budgetCapUsd
    ) {
      mergedMetadata.budgetCapUsd = String(profile.budgetCapUsdPerTask);
    }

    const adapterRequest: ExternalTurnRequest = {
      runId: request.runId,
      profileId: request.profileId,
      prompt: request.prompt,
      workspaceDir: workspaceAbs,
      access: effectiveAccess,
      target: effectiveTarget,
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.title ? { title: request.title } : {}),
      signal: request.signal,
      ...(Object.keys(mergedMetadata).length > 0
        ? { metadata: mergedMetadata }
        : {}),
    };

    let adapterHandle: WorkerRunHandle;
    try {
      adapterHandle = await adapter.startTurn(adapterRequest, adapterHooks);
    } catch (error) {
      throttler.dispose();
      // Start failed before a live process could continue; release owned lease immediately.
      if (ownedLease && !leaseReleased) {
        leaseReleased = true;
        ownedLease.release();
      }
      throw error;
    }

    let cancelRequested = false;
    let unconfirmedCancel = false;

    const done = (async (): Promise<WorkerRunResult> => {
      try {
        const result = await adapterHandle.done;
        throttler.flushAll();

        // Synthesize fallback worktree `git diff` on completed writable turns when the adapter
        // produced filesystem writes without emitting explicit `diff.updated` events.
        if (
          result.status === 'completed' &&
          effectiveAccess === 'read-write' &&
          !emittedExplicitDiff
        ) {
          const fallbackFiles = synthesizeFallbackWorktreeDiff({
            workspaceDir: workspaceAbs,
            maxFiles: this.deps.maxDiffFiles,
            maxBytesPerFile: this.deps.maxDiffBytesPerFile,
            maxTotalBytes: this.deps.maxTotalDiffBytes,
            maxSourceFileBytes: this.deps.maxSourceFileBytesForDiff,
            extraSecrets,
          });
          if (fallbackFiles.length > 0) {
            safeEmitStream(hooks, {
              type: 'diff.updated',
              files: fallbackFiles,
            });
          }
        }

        if (adapterDeferredTurnFinished) {
          safeEmitStream(hooks, adapterDeferredTurnFinished);
        } else {
          safeEmitStream(hooks, {
            type: 'turn.finished',
            status: result.status,
            ...(result.text ? { text: result.text } : {}),
            ...(result.error ? { error: result.error } : {}),
          });
        }

        // Only mark exitConfirmed if cancellation was not left unconfirmed.
        if (!unconfirmedCancel) {
          exitConfirmed = true;
        }
        return result;
      } finally {
        throttler.dispose();
        releaseOwnedLeaseIfConfirmed();
        if (exitConfirmed || !cancelRequested) {
          this.activeTurns.delete(request.runId);
        }
      }
    })();

    const cancel = async (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      cancelRequested = true;
      if (!turnAbort.signal.aborted) {
        turnAbort.abort(new Error(reason ?? 'cancelled'));
      }
      safeEmitSchedule(hooks, {
        type: 'run.cancelling',
        runId: request.runId,
        ...(reason ? { reason } : {}),
      });

      const res = await adapterHandle.cancel(reason);
      if (res.confirmed) {
        unconfirmedCancel = false;
        exitConfirmed = true;
        await done.catch(() => undefined);
        releaseOwnedLeaseIfConfirmed();
        this.activeTurns.delete(request.runId);
      } else {
        // Strict invariant: NEVER release owned `SlotLease` when process/turn exit is unconfirmed!
        unconfirmedCancel = true;
      }

      safeEmitSchedule(hooks, {
        type: 'run.aborted',
        runId: request.runId,
        confirmed: res.confirmed,
        ...(reason ? { reason } : {}),
      });
      return res;
    };

    this.activeTurns.set(request.runId, { cancel });

    return {
      runId: request.runId,
      get sessionId() {
        return adapterHandle.sessionId;
      },
      done,
      cancel,
    };
  }

  async dispose(reason = 'external_driver_disposed'): Promise<void> {
    this.disposed = true;
    const active = [...this.activeTurns.values()];
    await Promise.allSettled(active.map((entry) => entry.cancel(reason)));
    this.activeTurns.clear();
  }
}
