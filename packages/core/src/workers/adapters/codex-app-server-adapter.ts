import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { canonicalizePathWithExistingAncestor } from '../../data-dir.js';
import { HttpError } from '../../server/validation.js';
import type {
  AdapterStreamEvent,
  ExternalAgentAdapter,
  ExternalTurnRequest,
  ExternalWorkerProbe,
  ProcessOwnership,
  WaitingSlotPolicy,
  WorkerDriverHooks,
  WorkerEffectiveModel,
  WorkerRunHandle,
  WorkerRunResult,
} from '../contracts.js';
import {
  DEFAULT_EXTERNAL_POOL_IDLE_TTL_MS,
  DEFAULT_EXTERNAL_POOL_MAX_PROCESSES,
} from '../defaults.js';
import {
  BoundedByteRingBuffer,
  buildWhitelistedChildEnv,
  type ManagedProcessExit,
  type ManagedProcessHandle,
  type WindowsSafeProcessManager,
} from '../process-manager.js';
import {
  assertSafeExtraArgsForBackend,
  assertValidModelSpecForBackend,
  BoundedLineSplitter,
  buildChildEnvHygienePatch,
  buildTimeoutAbortSignal,
  DEFAULT_ACP_INIT_TIMEOUT_MS,
  DEFAULT_DIAGNOSTIC_RING_BYTES,
  DEFAULT_PERMISSION_TIMEOUT_MS,
  detectRateLimitInfo,
  type ExternalCommandOverride,
  getDefaultPassthroughEnvKeysForBackend,
  isMutatingToolRequest,
  mergeAdapterEnv,
  normalizeSafeRelativePath,
  probeExternalCommand,
  redactWorkerText,
  resolveEffectiveAccess,
  sanitizeRedactedStderrTail,
} from './common.js';

/**
 * Explicit set of Codex app-server v2/v1 server->client JSON-RPC request methods that
 * expect `{ decision: 'accept' | 'decline' }` approval responses.
 * All other server->client requests (e.g. `item/tool/call`, `item/tool/requestUserInput`,
 * `mcpServer/elicitation/request`, `account/chatgptAuthTokens/refresh`, unknown methods)
 * MUST receive JSON-RPC error `-32601` (Method not found) instead of routing to `onApprovalRequest`.
 */
const CODEX_APPROVAL_REQUEST_METHODS: ReadonlySet<string> = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'applyPatchApproval',
  'execCommandApproval',
]);

const MAX_TRACKED_THREAD_WORKSPACE_BINDINGS = 2_000;

function sha256Short(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16);
}

function normalizeWorkspaceForCompare(dir: string): string {
  const canonical = canonicalizePathWithExistingAncestor(dir);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function hashEffectiveChildEnv(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const entries = Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .sort(([a], [b]) => a.localeCompare(b, 'en'));
  const serialized = entries.map(([k, v]) => `${k}=${v}`).join('\u0000');
  return sha256Short(serialized);
}

function hashMcpMetadata(
  metadata: Readonly<Record<string, string>> | undefined,
): string {
  if (!metadata) return 'none';
  const mcpEntries = Object.entries(metadata)
    .filter(([k]) => k.toLowerCase().includes('mcp'))
    .sort(([a], [b]) => a.localeCompare(b, 'en'));
  if (mcpEntries.length === 0) return 'none';
  const canonical = mcpEntries
    .map(([k, v]) => {
      const trimmed = v.trim();
      try {
        return `${k}=${JSON.stringify(JSON.parse(trimmed))}`;
      } catch {
        return `${k}=${trimmed}`;
      }
    })
    .join('\u0000');
  return sha256Short(canonical);
}

function isCodexThreadNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof HttpError) return false;
  const err = error as { code?: unknown; message?: unknown };
  const msg = typeof err.message === 'string' ? err.message.toLowerCase() : '';
  if (
    !msg ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('abort') ||
    msg.includes('closed') ||
    msg.includes('disconnect') ||
    msg.includes('workspace')
  ) {
    return false;
  }
  return (
    /\bthread\b.*\bnot[\s_-]?found\b/u.test(msg) ||
    /\bunknown[\s_-]+thread\b/u.test(msg) ||
    /\bno[\s_-]+such[\s_-]+thread\b/u.test(msg) ||
    /\bthread[\s_-]+does[\s_-]+not[\s_-]+exist\b/u.test(msg) ||
    /\bthread_not_found\b/u.test(msg)
  );
}

type CodexTurnSandboxPolicy =
  | { readonly type: 'readOnly'; readonly networkAccess: false }
  | {
      readonly type: 'workspaceWrite';
      readonly writableRoots: readonly string[];
      readonly networkAccess: false;
      readonly excludeTmpdirEnvVar: false;
      readonly excludeSlashTmp: false;
    };

function buildCodexTurnSandboxPolicy(
  sandbox: 'read-only' | 'workspace-write',
  workspaceAbs: string,
): CodexTurnSandboxPolicy {
  if (sandbox === 'read-only') {
    return {
      type: 'readOnly',
      networkAccess: false,
    };
  }
  return {
    type: 'workspaceWrite',
    writableRoots: [workspaceAbs],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

export interface PooledDaemonEntry<TClient> {
  readonly poolId: string;
  readonly key: string;
  readonly handle: ManagedProcessHandle;
  readonly client: TClient;
  readonly activeTurns: Set<string>;
  alive: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export interface ExternalProcessPoolStats {
  readonly daemonCount: number;
  readonly activeTurns: number;
  readonly daemonPids: readonly number[];
}

export interface ExternalProcessPoolOptions {
  readonly maxProcesses?: number;
  readonly idleTtlMs?: number;
  readonly getMaxProcesses?: () => number;
  readonly getIdleTtlMs?: () => number;
}

/**
 * Reusable process pool for long-lived `pooled-daemon` external agent servers
 * (such as `codex app-server`):
 * - Shares a single daemon PID across concurrent & sequential turns on the same key.
 * - Never kills the shared daemon on single-turn cancellation.
 * - Rebuilds automatically after unexpected daemon crashes.
 * - Evicts idle daemons after `idleTtlMs` via `terminateTree()`.
 */
export class ExternalProcessPool<TClient> {
  private readonly defaultMaxProcesses: number;
  private readonly defaultIdleTtlMs: number;
  private readonly getMaxProcessesFn?: () => number;
  private readonly getIdleTtlMsFn?: () => number;

  private readonly entries = new Map<string, PooledDaemonEntry<TClient>>();
  private readonly inFlightStarts = new Map<
    string,
    Promise<PooledDaemonEntry<TClient>>
  >();
  private disposed = false;

  constructor(options: ExternalProcessPoolOptions = {}) {
    this.defaultMaxProcesses = Math.max(
      1,
      Math.trunc(options.maxProcesses ?? DEFAULT_EXTERNAL_POOL_MAX_PROCESSES),
    );
    this.defaultIdleTtlMs = Math.max(
      10,
      Math.trunc(options.idleTtlMs ?? DEFAULT_EXTERNAL_POOL_IDLE_TTL_MS),
    );
    this.getMaxProcessesFn = options.getMaxProcesses;
    this.getIdleTtlMsFn = options.getIdleTtlMs;
  }

  private getMaxProcesses(): number {
    const val = this.getMaxProcessesFn?.() ?? this.defaultMaxProcesses;
    return Math.max(1, Math.trunc(val));
  }

  private getIdleTtlMs(): number {
    const val = this.getIdleTtlMsFn?.() ?? this.defaultIdleTtlMs;
    return Math.max(10, Math.trunc(val));
  }

  getStats(): ExternalProcessPoolStats {
    let activeTurns = 0;
    const daemonPids: number[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.alive) continue;
      activeTurns += entry.activeTurns.size;
      daemonPids.push(entry.handle.pid);
    }
    return {
      daemonCount: daemonPids.length,
      activeTurns,
      daemonPids,
    };
  }

  async acquire(
    key: string,
    turnId: string,
    factory: () => Promise<{
      readonly handle: ManagedProcessHandle;
      readonly client: TClient;
      readonly onUnexpectedExit?: (exit: ManagedProcessExit) => void;
    }>,
  ): Promise<PooledDaemonEntry<TClient>> {
    if (this.disposed) {
      throw new HttpError(
        503,
        'EXTERNAL_POOL_DISPOSED',
        'ExternalProcessPool has been disposed.',
      );
    }

    const existing = this.entries.get(key);
    if (existing?.alive) {
      if (existing.idleTimer !== undefined) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
      }
      existing.activeTurns.add(turnId);
      return existing;
    }

    const pending = this.inFlightStarts.get(key);
    if (pending) {
      const started = await pending;
      if (this.disposed || !started.alive) {
        throw new HttpError(
          503,
          'EXTERNAL_POOL_UNAVAILABLE',
          'Pooled external daemon exited before turn acquisition completed.',
        );
      }
      if (started.idleTimer !== undefined) {
        clearTimeout(started.idleTimer);
        started.idleTimer = undefined;
      }
      started.activeTurns.add(turnId);
      return started;
    }

    // Reserve pool capacity SYNCHRONOUSLY before any `await` so concurrent `acquire(keyA)`
    // and `acquire(keyB)` calls can never race past `maxProcesses` (#347 #6).
    const idleToEvict = this.reserveCapacityOrFindIdleEvictionSync();

    const startPromise = (async (): Promise<PooledDaemonEntry<TClient>> => {
      if (idleToEvict) {
        await idleToEvict.handle
          .terminateTree('pool_capacity_eviction')
          .catch(() => undefined);
      }

      const created = await factory();
      const entry: PooledDaemonEntry<TClient> = {
        poolId: `pool-${randomUUID().slice(0, 10)}`,
        key,
        handle: created.handle,
        client: created.client,
        activeTurns: new Set<string>(),
        alive: true,
      };

      if (this.disposed) {
        entry.alive = false;
        await entry.handle
          .terminateTree('pool_disposed_during_start')
          .catch(() => undefined);
        throw new HttpError(
          503,
          'EXTERNAL_POOL_DISPOSED',
          'ExternalProcessPool was disposed during daemon startup.',
        );
      }

      this.entries.set(key, entry);
      void created.handle.exit.then((exit) => {
        entry.alive = false;
        if (entry.idleTimer !== undefined) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        if (this.entries.get(key) === entry) {
          this.entries.delete(key);
        }
        created.onUnexpectedExit?.(exit);
      });

      return entry;
    })();

    this.inFlightStarts.set(key, startPromise);
    try {
      const entry = await startPromise;
      if (entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      entry.activeTurns.add(turnId);
      return entry;
    } finally {
      if (this.inFlightStarts.get(key) === startPromise) {
        this.inFlightStarts.delete(key);
      }
    }
  }

  releaseTurn(entry: PooledDaemonEntry<TClient>, turnId: string): void {
    entry.activeTurns.delete(turnId);
    if (!entry.alive || this.disposed) return;
    if (entry.activeTurns.size > 0) return;

    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
    }
    const ttlMs = this.getIdleTtlMs();
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (!entry.alive || entry.activeTurns.size > 0) return;
      entry.alive = false;
      if (this.entries.get(entry.key) === entry) {
        this.entries.delete(entry.key);
      }
      void entry.handle
        .terminateTree('idle_ttl_eviction')
        .catch(() => undefined);
    }, ttlMs);
    entry.idleTimer.unref?.();
  }

  private reserveCapacityOrFindIdleEvictionSync():
    | PooledDaemonEntry<TClient>
    | undefined {
    const limit = this.getMaxProcesses();
    const liveEntries = [...this.entries.values()].filter((e) => e.alive);
    if (liveEntries.length + this.inFlightStarts.size < limit) {
      return undefined;
    }
    // Synchronously detach an idle daemon so no concurrent acquire() can reuse or double-evict it.
    const idleEntry = liveEntries.find((e) => e.activeTurns.size === 0);
    if (idleEntry) {
      idleEntry.alive = false;
      if (idleEntry.idleTimer !== undefined) {
        clearTimeout(idleEntry.idleTimer);
        idleEntry.idleTimer = undefined;
      }
      if (this.entries.get(idleEntry.key) === idleEntry) {
        this.entries.delete(idleEntry.key);
      }
      return idleEntry;
    }
    throw new HttpError(
      503,
      'EXTERNAL_POOL_CAPACITY_EXHAUSTED',
      `External process pool reached maximum capacity (${limit} busy daemons).`,
    );
  }

  async dispose(reason = 'pool_disposed'): Promise<void> {
    this.disposed = true;
    const all = [...this.entries.values()];
    this.entries.clear();
    for (const entry of all) {
      entry.alive = false;
      if (entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
    }
    await Promise.allSettled(
      all.map((entry) => entry.handle.terminateTree(reason)),
    );
  }
}

interface JsonRpcPendingCall {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface CodexTurnObserver {
  readonly runId: string;
  readonly threadId: string;
  turnId?: string;
  readonly onNotification: (
    method: string,
    params: Record<string, unknown>,
  ) => void;
  readonly onApprovalRequest: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  readonly onDaemonCrash: (reason: string) => void;
}

/**
 * Multiplexed JSON-RPC 2.0 stdio transport for a single pooled `codex app-server` daemon.
 */
class CodexJsonRpcDaemonClient {
  private nextId = 1;
  private readonly pending = new Map<number, JsonRpcPendingCall>();
  private readonly turnsByRunId = new Map<string, CodexTurnObserver>();
  private readonly diagnosticRing = new BoundedByteRingBuffer(
    DEFAULT_DIAGNOSTIC_RING_BYTES,
  );
  private readonly splitter: BoundedLineSplitter;
  private stdin: NodeJS.WritableStream | null = null;
  private stdinClosed = false;
  private daemonExited = false;

  constructor(private readonly onFilteredStdoutLine?: (line: string) => void) {
    this.splitter = new BoundedLineSplitter((line) => this.handleLine(line), {
      onOversizedLine: () => {
        this.diagnosticRing.append(
          Buffer.from('[dropped oversized codex stdout line]\n', 'utf8'),
        );
      },
    });
  }

  readonly onStdout = (chunk: Buffer): void => {
    if (this.daemonExited) return;
    this.splitter.push(chunk);
  };

  bindStdin(stdin: NodeJS.WritableStream | null): void {
    this.stdin = stdin;
    if (!stdin) {
      this.stdinClosed = true;
      return;
    }
    // Split `stdinClosed` from `daemonExited` so an early stdin close/EPIPE during daemon crash
    // NEVER blocks `onStdout` draining or `handleDaemonExit()` recovery (#347 #2).
    stdin.on('error', () => {
      this.stdinClosed = true;
    });
    stdin.on('close', () => {
      this.stdinClosed = true;
    });
  }

  registerTurn(observer: CodexTurnObserver): void {
    this.turnsByRunId.set(observer.runId, observer);
  }

  unregisterTurn(runId: string): void {
    this.turnsByRunId.delete(runId);
  }

  getFilteredStdoutTail(): string {
    return this.diagnosticRing.toString();
  }

  handleDaemonExit(exit: ManagedProcessExit): void {
    if (this.daemonExited) return;
    this.daemonExited = true;
    this.stdinClosed = true;
    this.splitter.flush();
    const err = new Error(
      `codex app-server daemon exited unexpectedly (code=${String(exit.code)}, signal=${String(exit.signal)}).`,
    );
    for (const call of this.pending.values()) {
      call.reject(err);
    }
    this.pending.clear();
    const activeObservers = [...this.turnsByRunId.values()];
    this.turnsByRunId.clear();
    for (const turn of activeObservers) {
      turn.onDaemonCrash(err.message);
    }
  }

  private writeJson(payload: unknown): Promise<void> {
    if (this.daemonExited || this.stdinClosed || !this.stdin) {
      return Promise.reject(new Error('codex app-server stdin is closed.'));
    }
    const line = `${JSON.stringify(payload)}\n`;
    const target = this.stdin;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      try {
        const ok = target.write(line, 'utf8', (err) => done(err));
        if (!ok) {
          target.once('drain', () => done());
        }
      } catch (err) {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async request<TResult = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TResult> {
    if (this.daemonExited || this.stdinClosed) {
      throw new Error(`codex app-server transport is closed (${method}).`);
    }
    if (signal?.aborted) {
      throw new Error(`codex app-server request "${method}" aborted.`);
    }
    const id = this.nextId;
    this.nextId += 1;

    return new Promise<TResult>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        reject(new Error(`codex app-server request "${method}" aborted.`));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val as TResult);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });

      void this.writeJson({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }).catch((err) => {
        signal?.removeEventListener('abort', onAbort);
        if (this.pending.delete(id)) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  async notify(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    await this.writeJson({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  private findObserverForParams(
    params: Record<string, unknown>,
    options: { readonly allowUnidentifiedSingleTurnFallback: boolean },
  ): CodexTurnObserver | undefined {
    const turnId =
      typeof params.turnId === 'string' && params.turnId.trim()
        ? params.turnId
        : params.turn &&
            typeof params.turn === 'object' &&
            typeof (params.turn as { id?: unknown }).id === 'string' &&
            (params.turn as { id: string }).id.trim()
          ? (params.turn as { id: string }).id
          : undefined;
    const threadId =
      typeof params.threadId === 'string' && params.threadId.trim()
        ? params.threadId
        : params.thread &&
            typeof params.thread === 'object' &&
            typeof (params.thread as { id?: unknown }).id === 'string' &&
            (params.thread as { id: string }).id.trim()
          ? (params.thread as { id: string }).id
          : undefined;

    if (turnId) {
      for (const obs of this.turnsByRunId.values()) {
        if (obs.turnId === turnId) return obs;
      }
      if (threadId) {
        const unassignedMatches: CodexTurnObserver[] = [];
        for (const obs of this.turnsByRunId.values()) {
          if (obs.threadId === threadId && !obs.turnId) {
            unassignedMatches.push(obs);
          }
        }
        if (unassignedMatches.length === 1) {
          return unassignedMatches[0];
        }
      }
      // NEVER route a mismatched `turnId` to an unrelated turn!
      return undefined;
    }

    if (threadId) {
      // Only route by `threadId` alone when unambiguously matched by exactly ONE observer;
      // if >1 observer shares `threadId`, fail closed / drop ambiguous frames (#355 #7).
      const threadMatches: CodexTurnObserver[] = [];
      for (const obs of this.turnsByRunId.values()) {
        if (obs.threadId === threadId) {
          threadMatches.push(obs);
        }
      }
      if (threadMatches.length === 1) {
        return threadMatches[0];
      }
      return undefined;
    }

    if (
      options.allowUnidentifiedSingleTurnFallback &&
      this.turnsByRunId.size === 1
    ) {
      return [...this.turnsByRunId.values()][0];
    }
    return undefined;
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.diagnosticRing.append(Buffer.from(`${trimmed}\n`, 'utf8'));
      this.onFilteredStdoutLine?.(trimmed);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.diagnosticRing.append(Buffer.from(`${trimmed}\n`, 'utf8'));
      this.onFilteredStdoutLine?.(trimmed);
      return;
    }
    const msg = parsed as Record<string, unknown>;
    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string';
    const hasMethod = typeof msg.method === 'string';

    // 1. Response to an outgoing client request.
    if (hasId && !hasMethod) {
      const numericId =
        typeof msg.id === 'number'
          ? msg.id
          : Number.parseInt(String(msg.id), 10);
      const pendingCall = this.pending.get(numericId);
      if (!pendingCall) return;
      this.pending.delete(numericId);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: unknown; message?: unknown };
        const err = new Error(
          typeof errObj.message === 'string'
            ? errObj.message
            : 'codex app-server JSON-RPC error',
        ) as Error & { code?: number };
        if (typeof errObj.code === 'number') {
          err.code = errObj.code;
        }
        pendingCall.reject(err);
      } else {
        pendingCall.resolve(msg.result);
      }
      return;
    }

    // 2. Server-to-client request: dispatch strictly by `method`.
    //    ONLY known approval methods route to `onApprovalRequest`; all unknown/unsupported
    //    server->client requests MUST receive JSON-RPC error `-32601` (Method not found).
    if (hasId && hasMethod) {
      const method = String(msg.method);
      if (!CODEX_APPROVAL_REQUEST_METHODS.has(method)) {
        void this.writeJson({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`,
          },
        }).catch(() => undefined);
        return;
      }
      const params =
        msg.params &&
        typeof msg.params === 'object' &&
        !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      // Reverse approval requests MUST strictly match `turnId`/`threadId` — NEVER fall back to an unrelated turn!
      const observer = this.findObserverForParams(params, {
        allowUnidentifiedSingleTurnFallback: false,
      });
      void (async () => {
        try {
          const result = observer
            ? await observer.onApprovalRequest(method, params)
            : { decision: 'decline' };
          await this.writeJson({
            jsonrpc: '2.0',
            id: msg.id,
            result,
          });
        } catch (err) {
          await this.writeJson({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          }).catch(() => undefined);
        }
      })();
      return;
    }

    // 3. Server notification.
    if (hasMethod) {
      const method = String(msg.method);
      const params =
        msg.params &&
        typeof msg.params === 'object' &&
        !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      const observer = this.findObserverForParams(params, {
        allowUnidentifiedSingleTurnFallback: true,
      });
      observer?.onNotification(method, params);
    }
  }
}

export interface CodexWorkerRunHandle extends WorkerRunHandle {
  /** Sends a live `turn/steer` instruction to the running Codex turn without interrupting it. */
  steer(text: string): Promise<void>;
  /** OS PID of the pooled `codex app-server` daemon hosting this turn. */
  readonly daemonPid: number;
}

export interface CodexAppServerAdapterOptions {
  readonly processManager: WindowsSafeProcessManager;
  readonly commandOverride?: ExternalCommandOverride;
  readonly poolMaxProcesses?: number;
  readonly poolIdleTtlMs?: number;
  readonly getPoolMaxProcesses?: () => number;
  readonly getPoolIdleTtlMs?: () => number;
  readonly cancelGraceMs?: number;
  readonly permissionTimeoutMs?: number;
  readonly dataDir?: string;
  readonly extraSecrets?: () => readonly string[];
  readonly onFilteredStdoutLine?: (line: string) => void;
}

function safeEmitStream(
  hooks: WorkerDriverHooks,
  event: AdapterStreamEvent,
): void {
  try {
    hooks.onStreamEvent?.(event);
  } catch {
    // Isolate observer failures.
  }
}

function mapCodexSandbox(
  effectiveAccess: 'read' | 'read-write',
  sandboxMode: ExternalTurnRequest['target']['sandboxMode'],
): 'read-only' | 'workspace-write' {
  if (effectiveAccess === 'read' || sandboxMode === 'read-only') {
    return 'read-only';
  }
  return 'workspace-write';
}

function mapCodexApprovalPolicy(
  effectiveAccess: 'read' | 'read-write',
  approvalPolicy: ExternalTurnRequest['target']['approvalPolicy'],
): 'never' | 'on-request' | 'on-failure' {
  if (effectiveAccess === 'read' || approvalPolicy === 'read-only') {
    return 'never';
  }
  if (approvalPolicy === 'auto-edit') {
    return 'on-failure';
  }
  return 'on-request';
}

/**
 * Phase 2 Native `codex app-server` adapter (`native:codex-app-server`):
 * - Uses `processOwnership: 'pooled-daemon'` via `ExternalProcessPool`.
 * - Supports `thread/start`, `thread/resume`, `turn/start`, `turn/steer`, and `turn/interrupt`.
 * - NEVER kills the shared `codex app-server` PID on single-turn cancel!
 * - Strictly enforces `sandboxMode` (`read-only` | `workspace-write`) and `approvalPolicy`.
 */
export class CodexAppServerAdapter implements ExternalAgentAdapter {
  readonly backendId = 'native:codex-app-server' as const;
  readonly waitingSlotPolicy: WaitingSlotPolicy = 'release-llm-keep-process';
  readonly processOwnership: ProcessOwnership = 'pooled-daemon';
  readonly passthroughEnvKeys: readonly string[];

  readonly pool: ExternalProcessPool<CodexJsonRpcDaemonClient>;
  private readonly processManager: WindowsSafeProcessManager;
  private readonly commandOverride?: ExternalCommandOverride;
  private readonly cancelGraceMs: number;
  private readonly permissionTimeoutMs: number;
  private readonly dataDir?: string;
  private readonly extraSecrets?: () => readonly string[];
  private readonly onFilteredStdoutLine?: (line: string) => void;
  private readonly activeTurns = new Map<string, CodexWorkerRunHandle>();
  private readonly threadWorkspaceBindings = new Map<string, string>();
  private disposed = false;

  constructor(options: CodexAppServerAdapterOptions) {
    this.processManager = options.processManager;
    this.commandOverride = options.commandOverride;
    this.passthroughEnvKeys = getDefaultPassthroughEnvKeysForBackend(
      this.backendId,
    );
    this.cancelGraceMs = options.cancelGraceMs ?? 3_000;
    this.permissionTimeoutMs =
      options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    this.dataDir = options.dataDir;
    this.extraSecrets = options.extraSecrets;
    this.onFilteredStdoutLine = options.onFilteredStdoutLine;
    this.pool = new ExternalProcessPool<CodexJsonRpcDaemonClient>({
      maxProcesses: options.poolMaxProcesses,
      idleTtlMs: options.poolIdleTtlMs,
      getMaxProcesses: options.getPoolMaxProcesses,
      getIdleTtlMs: options.getPoolIdleTtlMs,
    });
  }

  private rememberThreadWorkspaceBinding(
    tid: string,
    normalizedWorkspace: string,
  ): void {
    if (!tid) return;
    if (this.threadWorkspaceBindings.has(tid)) {
      // Refresh LRU insertion order so active threads are not evicted ahead of idle ones.
      this.threadWorkspaceBindings.delete(tid);
    } else if (
      this.threadWorkspaceBindings.size >= MAX_TRACKED_THREAD_WORKSPACE_BINDINGS
    ) {
      const oldestKey = this.threadWorkspaceBindings.keys().next().value;
      if (oldestKey !== undefined) {
        this.threadWorkspaceBindings.delete(oldestKey);
      }
    }
    this.threadWorkspaceBindings.set(tid, normalizedWorkspace);
  }

  async probe(signal?: AbortSignal): Promise<ExternalWorkerProbe> {
    const command = this.commandOverride?.command ?? 'codex';
    return probeExternalCommand({
      backendId: this.backendId,
      command,
      processManager: this.processManager,
      supportsDynamicModel: true,
      supportsEffort: true,
      env: this.commandOverride?.env,
      nodeExecutable: this.commandOverride?.nodeExecutable,
      dataDir: this.dataDir,
      extraSecrets: this.extraSecrets?.(),
      signal,
    });
  }

  async startTurn(
    request: ExternalTurnRequest,
    hooks: WorkerDriverHooks,
  ): Promise<CodexWorkerRunHandle> {
    if (this.disposed) {
      throw new HttpError(
        503,
        'ADAPTER_DISPOSED',
        'CodexAppServerAdapter has been disposed.',
      );
    }
    if (request.target.backendId !== this.backendId) {
      throw new HttpError(
        400,
        'ADAPTER_BACKEND_MISMATCH',
        `CodexAppServerAdapter cannot execute backend "${request.target.backendId}".`,
      );
    }
    if (request.signal?.aborted) {
      throw new HttpError(
        499,
        'TURN_ABORTED',
        `Codex turn "${request.runId}" was aborted before launch.`,
      );
    }

    const effectiveAccess = resolveEffectiveAccess(
      request.access,
      request.target.access,
    );
    const sandbox = mapCodexSandbox(
      effectiveAccess,
      request.target.sandboxMode,
    );
    const approvalPolicy = mapCodexApprovalPolicy(
      effectiveAccess,
      request.target.approvalPolicy,
    );
    const validatedExtraArgs = assertSafeExtraArgsForBackend(
      this.backendId,
      request.target.extraArgs,
    );
    const validatedModel = assertValidModelSpecForBackend(
      this.backendId,
      request.target.model,
    );
    const workspaceAbs = path.resolve(request.workspaceDir);
    // Spawn the long-lived shared pooled daemon with a neutral non-worktree `cwd` so Windows
    // never holds a directory handle lock on Turn 1's transient worktree (#347 #6).
    const daemonNeutralCwd = os.tmpdir();

    const command = this.commandOverride?.command ?? 'codex';
    const baseArgs = this.commandOverride?.baseArgs ?? ['app-server'];
    const childEnvOverlay = mergeAdapterEnv(
      buildChildEnvHygienePatch(),
      this.commandOverride?.env,
    );
    const effectiveWhitelistedEnv = buildWhitelistedChildEnv({
      hostEnv: process.env,
      overrides: childEnvOverlay,
      passthroughEnvKeys: this.passthroughEnvKeys,
    });
    const envHash = hashEffectiveChildEnv(effectiveWhitelistedEnv);
    const mcpHash = hashMcpMetadata(request.metadata);
    const argsHash = sha256Short(
      [command, ...baseArgs, ...validatedExtraArgs].join('\u0000'),
    );
    const poolKey = `codex:${request.target.authMode}:${effectiveAccess}:${sandbox}:env=${envHash}:mcp=${mcpHash}:args=${argsHash}`;

    const daemonEntry = await this.pool.acquire(
      poolKey,
      request.runId,
      async () => {
        const client = new CodexJsonRpcDaemonClient(this.onFilteredStdoutLine);
        const daemonRunId = `codex-daemon-${randomUUID().slice(0, 10)}`;
        const handle = await this.processManager.spawnManaged({
          runId: daemonRunId,
          command,
          args: [...baseArgs, ...validatedExtraArgs],
          cwd: daemonNeutralCwd,
          env: childEnvOverlay,
          passthroughEnvKeys: this.passthroughEnvKeys,
          ownership: 'pooled-daemon',
          cancelGraceMs: this.cancelGraceMs,
          nodeExecutable: this.commandOverride?.nodeExecutable,
          onStdout: client.onStdout,
        });
        client.bindStdin(handle.child.stdin);

        const initGuard = buildTimeoutAbortSignal(
          undefined,
          DEFAULT_ACP_INIT_TIMEOUT_MS,
        );
        try {
          await Promise.race([
            client.request(
              'initialize',
              {
                clientInfo: {
                  name: 'tiny-bunny',
                  title: 'Tiny Bunny',
                  version: '0.1.0',
                },
              },
              initGuard.signal,
            ),
            handle.exit.then((exit) => {
              const tail = sanitizeRedactedStderrTail(exit.stderrTail, {
                workspaceDir: workspaceAbs,
                dataDir: this.dataDir,
                extraSecrets: this.extraSecrets?.(),
              });
              throw new Error(
                `codex app-server exited during initialize (code=${String(exit.code)})${tail ? `: ${tail}` : ''}.`,
              );
            }),
          ]);
          await client.notify('initialized', {});
        } catch (err) {
          await handle
            .terminateTree('codex_initialize_failed')
            .catch(() => undefined);
          throw err;
        } finally {
          initGuard.cleanup();
        }

        return {
          handle,
          client,
          onUnexpectedExit: (exit) => client.handleDaemonExit(exit),
        };
      },
    );

    const client = daemonEntry.client;
    const turnAbort = new AbortController();
    let cancelRequested = false;
    let threadId = request.sessionId?.trim() || '';
    let turnId: string | undefined;
    let accumulatedText = '';
    let latestUsage: WorkerRunResult['usage'];

    let resolveTurnSettled: (outcome: {
      readonly status: 'completed' | 'failed' | 'aborted';
      readonly error?: string;
    }) => void = () => undefined;
    let turnSettled = false;
    const turnSettledPromise = new Promise<{
      readonly status: 'completed' | 'failed' | 'aborted';
      readonly error?: string;
    }>((resolve) => {
      resolveTurnSettled = (outcome) => {
        if (turnSettled) return;
        turnSettled = true;
        resolve(outcome);
      };
    });

    const effectiveModel: WorkerEffectiveModel | undefined =
      validatedModel?.modelId
        ? {
            providerId: validatedModel.providerId ?? 'openai',
            modelId: validatedModel.modelId,
            ...(validatedModel.effort ? { effort: validatedModel.effort } : {}),
          }
        : undefined;

    const observer: CodexTurnObserver = {
      runId: request.runId,
      get threadId() {
        return threadId;
      },
      get turnId() {
        return turnId;
      },
      set turnId(val: string | undefined) {
        turnId = val;
      },
      onNotification: (method, params) => {
        if (method === 'turn/started') {
          const tObj = params.turn as { id?: unknown } | undefined;
          if (!turnId && typeof tObj?.id === 'string') {
            turnId = tObj.id;
          }
          return;
        }

        if (
          method === 'item/agentMessage/delta' ||
          method === 'codex/event/agent_message_delta'
        ) {
          const delta =
            typeof params.delta === 'string'
              ? params.delta
              : typeof params.text === 'string'
                ? params.text
                : '';
          if (delta) {
            accumulatedText += delta;
            safeEmitStream(hooks, { type: 'text.delta', text: delta });
          }
          return;
        }

        if (
          method === 'item/reasoning/summaryTextDelta' ||
          method === 'item/reasoning/textDelta' ||
          method === 'codex/event/reasoning_delta'
        ) {
          const delta =
            typeof params.delta === 'string'
              ? params.delta
              : typeof params.text === 'string'
                ? params.text
                : '';
          if (delta) {
            safeEmitStream(hooks, { type: 'thinking.delta', text: delta });
          }
          return;
        }

        if (method === 'turn/plan/updated') {
          const rawPlan = Array.isArray(params.plan)
            ? params.plan
            : Array.isArray(params.steps)
              ? params.steps
              : [];
          const steps = rawPlan
            .filter(
              (s): s is Record<string, unknown> =>
                Boolean(s) && typeof s === 'object',
            )
            .map((s) => {
              const rawStatus = String(s.status ?? 'pending').toLowerCase();
              const status: 'pending' | 'in_progress' | 'completed' | 'failed' =
                rawStatus === 'completed'
                  ? 'completed'
                  : rawStatus === 'in_progress' || rawStatus === 'inprogress'
                    ? 'in_progress'
                    : rawStatus === 'failed'
                      ? 'failed'
                      : 'pending';
              return {
                title: String(s.step ?? s.title ?? s.content ?? 'Step'),
                status,
              };
            });
          if (steps.length > 0) {
            safeEmitStream(hooks, { type: 'plan.updated', steps });
          }
          return;
        }

        if (method === 'item/started') {
          const item =
            params.item && typeof params.item === 'object'
              ? (params.item as Record<string, unknown>)
              : params;
          const itemType = String(item.type ?? 'tool');
          if (
            itemType === 'commandExecution' ||
            itemType === 'fileChange' ||
            itemType === 'mcpToolCall' ||
            itemType === 'toolCall'
          ) {
            const toolCallId = String(
              item.id ?? params.itemId ?? randomUUID().slice(0, 8),
            );
            const toolName = String(item.tool ?? item.name ?? itemType);
            const inputSummary =
              typeof item.command === 'string'
                ? item.command.slice(0, 240)
                : typeof item.path === 'string'
                  ? item.path.slice(0, 240)
                  : undefined;
            safeEmitStream(hooks, {
              type: 'tool.started',
              toolCallId,
              toolName,
              ...(inputSummary ? { inputSummary } : {}),
            });
          }
          return;
        }

        if (
          method === 'item/commandExecution/outputDelta' ||
          method === 'item/fileChange/outputDelta'
        ) {
          const toolCallId = String(params.itemId ?? params.id ?? 'codex-tool');
          const chunk =
            typeof params.delta === 'string'
              ? params.delta
              : typeof params.output === 'string'
                ? params.output
                : '';
          if (chunk) {
            safeEmitStream(hooks, { type: 'tool.output', toolCallId, chunk });
          }
          return;
        }

        if (method === 'item/completed') {
          const item =
            params.item && typeof params.item === 'object'
              ? (params.item as Record<string, unknown>)
              : params;
          const itemType = String(item.type ?? '');
          if (itemType === 'agentMessage' && typeof item.text === 'string') {
            if (!accumulatedText && item.text) {
              accumulatedText = item.text;
              safeEmitStream(hooks, { type: 'text.delta', text: item.text });
            }
            return;
          }
          if (
            itemType === 'commandExecution' ||
            itemType === 'fileChange' ||
            itemType === 'mcpToolCall' ||
            itemType === 'toolCall'
          ) {
            const toolCallId = String(item.id ?? params.itemId ?? 'codex-tool');
            const toolName = String(item.tool ?? item.name ?? itemType);
            const statusStr = String(item.status ?? 'completed').toLowerCase();
            safeEmitStream(hooks, {
              type: 'tool.finished',
              toolCallId,
              toolName,
              ok: statusStr !== 'failed' && statusStr !== 'declined',
              ...(typeof item.aggregatedOutput === 'string'
                ? { outputSummary: item.aggregatedOutput.slice(0, 240) }
                : {}),
            });
          }
          return;
        }

        if (method === 'turn/diff/updated') {
          const rawFiles = Array.isArray(params.files) ? params.files : [];
          const files: {
            readonly relativePath: string;
            readonly kind: 'added' | 'modified' | 'deleted' | 'renamed';
            readonly diff?: string;
          }[] = [];
          for (const rawFile of rawFiles) {
            if (!rawFile || typeof rawFile !== 'object') continue;
            const rec = rawFile as Record<string, unknown>;
            const rel = normalizeSafeRelativePath(
              String(rec.path ?? rec.relativePath ?? ''),
              workspaceAbs,
            );
            if (!rel) continue;
            const rawKind = String(rec.kind ?? 'modified');
            const kind: 'added' | 'modified' | 'deleted' | 'renamed' =
              rawKind === 'added' ||
              rawKind === 'deleted' ||
              rawKind === 'renamed'
                ? rawKind
                : 'modified';
            const diffStr =
              typeof rec.diff === 'string'
                ? redactWorkerText(rec.diff, {
                    workspaceDir: workspaceAbs,
                    dataDir: this.dataDir,
                    extraSecrets: this.extraSecrets?.(),
                  })
                : undefined;
            files.push({
              relativePath: rel,
              kind,
              ...(diffStr !== undefined ? { diff: diffStr } : {}),
            });
          }
          if (files.length > 0) {
            safeEmitStream(hooks, { type: 'diff.updated', files });
          }
          return;
        }

        if (method === 'thread/tokenUsage/updated') {
          const info =
            params.tokenUsage && typeof params.tokenUsage === 'object'
              ? (params.tokenUsage as Record<string, unknown>)
              : params;
          const total =
            info.total && typeof info.total === 'object'
              ? (info.total as Record<string, unknown>)
              : info;
          const inputTokens =
            typeof total.inputTokens === 'number'
              ? total.inputTokens
              : typeof total.input_tokens === 'number'
                ? total.input_tokens
                : undefined;
          const outputTokens =
            typeof total.outputTokens === 'number'
              ? total.outputTokens
              : typeof total.output_tokens === 'number'
                ? total.output_tokens
                : undefined;
          const cacheReadTokens =
            typeof total.cachedInputTokens === 'number'
              ? total.cachedInputTokens
              : undefined;
          const usage = {
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          };
          latestUsage = usage;
          safeEmitStream(hooks, { type: 'usage.reported', usage });
          return;
        }

        if (method === 'error') {
          const errObj =
            params.error && typeof params.error === 'object'
              ? (params.error as Record<string, unknown>)
              : params;
          const msgText = String(errObj.message ?? 'Codex error');
          const rl = detectRateLimitInfo(msgText, {
            workspaceDir: workspaceAbs,
            dataDir: this.dataDir,
            extraSecrets: this.extraSecrets?.(),
          });
          if (rl.rateLimited) {
            safeEmitStream(hooks, {
              type: 'rate_limited',
              ...(rl.retryAfterMs !== undefined
                ? { retryAfterMs: rl.retryAfterMs }
                : {}),
              bucketHint: `provider:${request.target.model?.providerId ?? 'openai'}:${request.target.authMode}`,
              ...(rl.message ? { message: rl.message } : {}),
            });
          }
          return;
        }

        if (method === 'turn/completed') {
          const tObj =
            params.turn && typeof params.turn === 'object'
              ? (params.turn as Record<string, unknown>)
              : params;
          const rawStatus = String(tObj.status ?? 'completed').toLowerCase();
          if (cancelRequested || rawStatus === 'interrupted') {
            resolveTurnSettled({ status: 'aborted' });
          } else if (rawStatus === 'failed') {
            const errObj =
              tObj.error && typeof tObj.error === 'object'
                ? (tObj.error as Record<string, unknown>)
                : undefined;
            const rawErr =
              typeof errObj?.message === 'string'
                ? errObj.message
                : typeof tObj.error === 'string'
                  ? tObj.error
                  : 'Codex turn failed';
            const redactOpts = {
              workspaceDir: workspaceAbs,
              dataDir: this.dataDir,
              extraSecrets: this.extraSecrets?.(),
            };
            const rl = detectRateLimitInfo(rawErr, redactOpts);
            if (rl.rateLimited) {
              safeEmitStream(hooks, {
                type: 'rate_limited',
                ...(rl.retryAfterMs !== undefined
                  ? { retryAfterMs: rl.retryAfterMs }
                  : {}),
                bucketHint: `provider:${request.target.model?.providerId ?? 'openai'}:${request.target.authMode}`,
                ...(rl.message ? { message: rl.message } : {}),
              });
            }
            resolveTurnSettled({
              status: 'failed',
              error:
                sanitizeRedactedStderrTail(rawErr, redactOpts) ??
                redactWorkerText(rawErr, redactOpts),
            });
          } else {
            resolveTurnSettled({ status: 'completed' });
          }
        }
      },
      onApprovalRequest: async (method, params) => {
        if (
          cancelRequested ||
          turnAbort.signal.aborted ||
          request.signal?.aborted
        ) {
          return { decision: 'decline' };
        }
        const toolName =
          method.includes('fileChange') || method.includes('Patch')
            ? 'edit'
            : method.includes('command') || method.includes('Command')
              ? 'exec'
              : String(params.toolName ?? method);
        const action = String(params.action ?? toolName);
        const target =
          typeof params.command === 'string'
            ? params.command
            : typeof params.path === 'string'
              ? params.path
              : typeof params.target === 'string'
                ? params.target
                : toolName;

        if (
          (effectiveAccess === 'read' ||
            request.target.approvalPolicy === 'read-only') &&
          isMutatingToolRequest(toolName, undefined, action)
        ) {
          return { decision: 'decline' };
        }

        const timeoutGuard = buildTimeoutAbortSignal(
          turnAbort.signal,
          this.permissionTimeoutMs,
        );
        try {
          const decision = await Promise.race([
            hooks.requestPermission(
              {
                requestId: `codex-perm-${String(params.itemId ?? randomUUID().slice(0, 8))}`,
                toolName,
                target,
                action,
                ...(typeof params.reason === 'string' && params.reason.trim()
                  ? { reason: params.reason.trim() }
                  : {}),
              },
              timeoutGuard.signal,
            ),
            new Promise<'deny'>((resolve) => {
              if (timeoutGuard.signal.aborted) {
                resolve('deny');
                return;
              }
              timeoutGuard.signal.addEventListener(
                'abort',
                () => resolve('deny'),
                { once: true },
              );
            }),
          ]);
          if (
            cancelRequested ||
            turnAbort.signal.aborted ||
            timeoutGuard.signal.aborted ||
            timeoutGuard.didTimeout()
          ) {
            return { decision: 'decline' };
          }
          // Strictly map allow-once -> accept (NEVER acceptForSession!).
          return { decision: decision === 'allow-once' ? 'accept' : 'decline' };
        } catch {
          return { decision: 'decline' };
        } finally {
          timeoutGuard.cleanup();
        }
      },
      onDaemonCrash: (reason) => {
        resolveTurnSettled({
          status: cancelRequested ? 'aborted' : 'failed',
          error: reason,
        });
      },
    };

    let unconfirmedInterrupt = false;
    let turnStartSent = false;
    let poolTurnReleased = false;
    let inFlightInterruptPromise:
      | Promise<{ readonly confirmed: boolean }>
      | undefined;
    const releasePoolTurnOnce = () => {
      if (poolTurnReleased) return;
      poolTurnReleased = true;
      this.pool.releaseTurn(daemonEntry, request.runId);
    };

    const installDenyOnlyTombstoneObserver = () => {
      const tombstoneThreadId = threadId;
      const tombstoneTurnId = turnId;
      if (!tombstoneThreadId && !tombstoneTurnId) {
        releasePoolTurnOnce();
        return;
      }
      client.registerTurn({
        runId: request.runId,
        threadId: tombstoneThreadId,
        turnId: tombstoneTurnId,
        onNotification: (method) => {
          if (method === 'turn/completed') {
            client.unregisterTurn(request.runId);
            releasePoolTurnOnce();
            this.activeTurns.delete(request.runId);
          }
        },
        onApprovalRequest: async () => ({ decision: 'decline' }),
        onDaemonCrash: () => {
          client.unregisterTurn(request.runId);
          releasePoolTurnOnce();
          this.activeTurns.delete(request.runId);
        },
      });
    };

    const interruptTurnWithoutKillingDaemon = (
      reason?: string,
    ): Promise<{ readonly confirmed: boolean }> => {
      if (inFlightInterruptPromise) {
        return inFlightInterruptPromise;
      }
      const attempt = (async (): Promise<{ readonly confirmed: boolean }> => {
        cancelRequested = true;
        if (!turnAbort.signal.aborted) {
          turnAbort.abort(new Error(reason ?? 'cancelled'));
        }
        if (turnSettled && !unconfirmedInterrupt) {
          return { confirmed: true };
        }
        if (!daemonEntry.alive) {
          unconfirmedInterrupt = false;
          resolveTurnSettled({ status: 'aborted' });
          releasePoolTurnOnce();
          return { confirmed: true };
        }
        if (threadId && turnId) {
          // Bound `turn/interrupt` RPC with `cancelGraceMs` timeout so an unresponsive daemon
          // can never hang `cancel()` or `dispose()` (#355 #7).
          const interruptTimeout = buildTimeoutAbortSignal(
            undefined,
            this.cancelGraceMs,
          );
          try {
            await client.request(
              'turn/interrupt',
              {
                threadId,
                turnId,
              },
              interruptTimeout.signal,
            );
          } catch {
            // Proceed to wait for turn settlement.
          } finally {
            interruptTimeout.cleanup();
          }
        }
        const settledWithinGrace = await Promise.race([
          turnSettledPromise.then(() => !unconfirmedInterrupt),
          new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), this.cancelGraceMs);
            timer.unref?.();
          }),
        ]);
        if (settledWithinGrace) {
          return { confirmed: true };
        }
        // NOTE: NEVER kill the shared `codex app-server` PID on single-turn cancel!
        // Fail closed: resolve `done` as `'failed'`, keep a fail-closed deny-only tombstone
        // observer for `(threadId, turnId)`, and hold the pool turn reservation until `turn/completed` or daemon exit (#347 #2).
        unconfirmedInterrupt = true;
        resolveTurnSettled({
          status: 'failed',
          error:
            'UNCONFIRMED_PROCESS_EXIT: Codex turn/interrupt timed out without confirmed completion; turn remains fail-closed until exit.',
        });
        return { confirmed: false };
      })().finally(() => {
        if (inFlightInterruptPromise === attempt) {
          inFlightInterruptPromise = undefined;
        }
      });
      inFlightInterruptPromise = attempt;
      return attempt;
    };

    const onExternalAbort = () => {
      void interruptTurnWithoutKillingDaemon('signal_aborted');
    };
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });
    if (request.signal?.aborted) {
      void interruptTurnWithoutKillingDaemon('signal_aborted');
    }

    const normalizedWorkspace = normalizeWorkspaceForCompare(workspaceAbs);

    const done = (async (): Promise<WorkerRunResult> => {
      client.registerTurn(observer);
      try {
        const startNewThread = async (): Promise<string> => {
          const started = await client.request<Record<string, unknown>>(
            'thread/start',
            {
              cwd: workspaceAbs,
              sandbox,
              approvalPolicy,
              ...(validatedModel?.modelId
                ? { model: validatedModel.modelId }
                : {}),
            },
            turnAbort.signal,
          );
          const tObj = started.thread as { id?: unknown } | undefined;
          const nextId =
            (typeof tObj?.id === 'string' ? tObj.id : undefined) ??
            (typeof started.threadId === 'string'
              ? started.threadId
              : undefined) ??
            `thr-${randomUUID().slice(0, 8)}`;
          this.rememberThreadWorkspaceBinding(nextId, normalizedWorkspace);
          return nextId;
        };

        // 1. Start or resume thread respecting sandbox, approvalPolicy & thread<->workspace binding.
        if (threadId) {
          const boundWorkspace = this.threadWorkspaceBindings.get(threadId);
          if (boundWorkspace && boundWorkspace !== normalizedWorkspace) {
            throw new HttpError(
              409,
              'THREAD_WORKSPACE_MISMATCH',
              `Refusing to resume Codex thread "${threadId}" across a different worktree/workspace.`,
            );
          }
          try {
            const resumed = await client.request<Record<string, unknown>>(
              'thread/resume',
              {
                threadId,
                cwd: workspaceAbs,
                sandbox,
                approvalPolicy,
                ...(validatedModel?.modelId
                  ? { model: validatedModel.modelId }
                  : {}),
              },
              turnAbort.signal,
            );
            const resumedThread =
              resumed &&
              typeof resumed === 'object' &&
              resumed.thread &&
              typeof resumed.thread === 'object'
                ? (resumed.thread as { cwd?: unknown })
                : undefined;
            const reportedCwd =
              typeof resumedThread?.cwd === 'string' &&
              resumedThread.cwd.trim().length > 0
                ? resumedThread.cwd.trim()
                : typeof resumed?.cwd === 'string' &&
                    resumed.cwd.trim().length > 0
                  ? resumed.cwd.trim()
                  : undefined;
            if (
              (!reportedCwd && !boundWorkspace) ||
              (reportedCwd &&
                normalizeWorkspaceForCompare(reportedCwd) !==
                  normalizedWorkspace)
            ) {
              throw new HttpError(
                409,
                'THREAD_WORKSPACE_MISMATCH',
                `Refusing to resume Codex thread "${threadId}": thread workspace could not be verified against requested workspace.`,
              );
            }
            this.rememberThreadWorkspaceBinding(threadId, normalizedWorkspace);
          } catch (resumeError) {
            // Only fall back to creating a new thread when the server explicitly confirms
            // "thread not found"; timeouts, transport errors, workspace mismatches, and other
            // failures MUST fail directly without silent fallback (WP-A2).
            if (!isCodexThreadNotFoundError(resumeError)) {
              throw resumeError;
            }
            threadId = await startNewThread();
          }
        } else {
          threadId = await startNewThread();
        }

        safeEmitStream(hooks, {
          type: 'session.ready',
          sessionId: threadId,
          ...(validatedModel?.modelId ? { model: validatedModel.modelId } : {}),
        });

        // 2. Start turn with Codex app-server v2 `TurnStartParams` (`sandboxPolicy` object).
        turnStartSent = true;
        const sandboxPolicy = buildCodexTurnSandboxPolicy(
          sandbox,
          workspaceAbs,
        );
        const turnStartRes = await client.request<Record<string, unknown>>(
          'turn/start',
          {
            threadId,
            cwd: workspaceAbs,
            input: [{ type: 'text', text: request.prompt }],
            sandboxPolicy,
            approvalPolicy,
            ...(validatedModel?.modelId
              ? { model: validatedModel.modelId }
              : {}),
            ...(validatedModel?.effort
              ? { effort: validatedModel.effort }
              : {}),
          },
          turnAbort.signal,
        );
        const turnObj = turnStartRes.turn as { id?: unknown } | undefined;
        if (!turnId) {
          turnId =
            (typeof turnObj?.id === 'string' ? turnObj.id : undefined) ??
            (typeof turnStartRes.turnId === 'string'
              ? turnStartRes.turnId
              : undefined) ??
            `turn-${randomUUID().slice(0, 8)}`;
        }

        // 3. Await `turn/completed` notification (or interrupt/daemon crash).
        const outcome = await turnSettledPromise;
        const text = accumulatedText.trim();
        safeEmitStream(hooks, {
          type: 'turn.finished',
          status: outcome.status,
          ...(text ? { text } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
        });
        return {
          runId: request.runId,
          status: outcome.status,
          ...(text ? { text } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          sessionId: threadId,
          ...(effectiveModel ? { effectiveModel } : {}),
          ...(latestUsage ? { usage: latestUsage } : {}),
        };
      } catch (error) {
        if (cancelRequested || turnAbort.signal.aborted) {
          if (!turnStartSent) {
            // Cancelled before `turn/start` was ever dispatched: no turn is running on the daemon.
            resolveTurnSettled({ status: 'aborted' });
          } else {
            // `turn/start` was already dispatched; wait for the interrupt outcome before settling
            // so `done` and `finally` agree on confirmed abort vs unconfirmed tombstone (#355 #7).
            const pendingInterrupt =
              inFlightInterruptPromise ??
              interruptTurnWithoutKillingDaemon('signal_aborted');
            await pendingInterrupt.catch(() => undefined);
          }
          if (unconfirmedInterrupt && daemonEntry.alive) {
            const unconfirmedErr =
              'UNCONFIRMED_PROCESS_EXIT: Codex turn/interrupt timed out without confirmed completion; turn remains fail-closed until exit.';
            safeEmitStream(hooks, {
              type: 'turn.finished',
              status: 'failed',
              ...(accumulatedText.trim()
                ? { text: accumulatedText.trim() }
                : {}),
              error: unconfirmedErr,
            });
            return {
              runId: request.runId,
              status: 'failed',
              error: unconfirmedErr,
              ...(accumulatedText.trim()
                ? { text: accumulatedText.trim() }
                : {}),
              ...(threadId ? { sessionId: threadId } : {}),
              ...(effectiveModel ? { effectiveModel } : {}),
              ...(latestUsage ? { usage: latestUsage } : {}),
            };
          }
          safeEmitStream(hooks, { type: 'turn.finished', status: 'aborted' });
          return {
            runId: request.runId,
            status: 'aborted',
            ...(accumulatedText.trim() ? { text: accumulatedText.trim() } : {}),
            ...(threadId ? { sessionId: threadId } : {}),
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(latestUsage ? { usage: latestUsage } : {}),
          };
        }
        const rawMsg = error instanceof Error ? error.message : String(error);
        const errorCode = error instanceof HttpError ? error.code : undefined;
        const redactOpts = {
          workspaceDir: workspaceAbs,
          dataDir: this.dataDir,
          extraSecrets: this.extraSecrets?.(),
        };
        const rl = detectRateLimitInfo(rawMsg, redactOpts);
        if (rl.rateLimited) {
          safeEmitStream(hooks, {
            type: 'rate_limited',
            ...(rl.retryAfterMs !== undefined
              ? { retryAfterMs: rl.retryAfterMs }
              : {}),
            bucketHint: `provider:${request.target.model?.providerId ?? 'openai'}:${request.target.authMode}`,
            ...(rl.message ? { message: rl.message } : {}),
          });
        }
        const safeDetail =
          sanitizeRedactedStderrTail(rawMsg, redactOpts) ??
          redactWorkerText(rawMsg, redactOpts);
        const safeErr =
          errorCode && !safeDetail.includes(errorCode)
            ? `${errorCode}: ${safeDetail}`
            : safeDetail;
        safeEmitStream(hooks, {
          type: 'turn.finished',
          status: 'failed',
          error: safeErr,
        });
        return {
          runId: request.runId,
          status: 'failed',
          error: safeErr,
          ...(errorCode ? { errorCode } : {}),
          ...(accumulatedText.trim() ? { text: accumulatedText.trim() } : {}),
          ...(threadId ? { sessionId: threadId } : {}),
          ...(effectiveModel ? { effectiveModel } : {}),
          ...(latestUsage ? { usage: latestUsage } : {}),
        };
      } finally {
        request.signal?.removeEventListener('abort', onExternalAbort);
        // Wait for any in-flight interrupt outcome before releasing pool reservation so cancels
        // during `turn/start` keep the deny-only tombstone + reservation if unconfirmed (#355 #7).
        if (inFlightInterruptPromise) {
          await inFlightInterruptPromise.catch(() => undefined);
        }
        if (unconfirmedInterrupt && daemonEntry.alive) {
          installDenyOnlyTombstoneObserver();
        } else {
          client.unregisterTurn(request.runId);
          releasePoolTurnOnce();
          this.activeTurns.delete(request.runId);
        }
      }
    })();

    const runHandle: CodexWorkerRunHandle = {
      runId: request.runId,
      get sessionId() {
        return threadId || undefined;
      },
      daemonPid: daemonEntry.handle.pid,
      done,
      steer: async (text: string): Promise<void> => {
        if (turnSettled || cancelRequested) {
          throw new HttpError(
            409,
            'TURN_NOT_ACTIVE',
            `Cannot steer Codex turn "${request.runId}": turn is no longer active.`,
          );
        }
        if (!threadId || !turnId) {
          throw new HttpError(
            409,
            'TURN_NOT_READY',
            `Cannot steer Codex turn "${request.runId}": turn has not started yet.`,
          );
        }
        const steerTimeout = buildTimeoutAbortSignal(
          turnAbort.signal,
          this.cancelGraceMs,
        );
        try {
          await client.request(
            'turn/steer',
            {
              threadId,
              turnId,
              input: [{ type: 'text', text }],
            },
            steerTimeout.signal,
          );
        } finally {
          steerTimeout.cleanup();
        }
      },
      cancel: async (reason?: string) => {
        const res = await interruptTurnWithoutKillingDaemon(reason);
        if (res.confirmed) {
          await done.catch(() => undefined);
        }
        return res;
      },
    };
    this.activeTurns.set(request.runId, runHandle);
    return runHandle;
  }

  async dispose(reason = 'codex_adapter_disposed'): Promise<void> {
    this.disposed = true;
    const entries = [...this.activeTurns.entries()];
    await Promise.allSettled(
      entries.map(async ([runId, handle]) => {
        const res = await handle.cancel(reason);
        if (res.confirmed) {
          this.activeTurns.delete(runId);
        }
      }),
    );
    await this.pool.dispose(reason);
    this.activeTurns.clear();
  }
}
