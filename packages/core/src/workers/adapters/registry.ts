import type { ExternalBackendId } from '@tiny-bunny/shared-contract';
import type { ExternalAgentAdapter } from '../contracts.js';
import type { WindowsSafeProcessManager } from '../process-manager.js';
import { type AcpBackendId, AcpWorkerAdapter } from './acp-adapter.js';
import { ClaudeBareAdapter } from './claude-bare-adapter.js';
import {
  CliNdjsonAdapter,
  type CliNdjsonBackendId,
} from './cli-ndjson-adapter.js';
import { CodexAppServerAdapter } from './codex-app-server-adapter.js';
import type { ExternalCommandOverride } from './common.js';

export const DEFAULT_ACP_BACKEND_IDS: readonly AcpBackendId[] = [
  'acp:agy',
  'acp:gemini',
  'acp:opencode',
  'acp:claude',
  'acp:codex',
];

export const DEFAULT_CLI_NDJSON_BACKEND_IDS: readonly CliNdjsonBackendId[] = [
  'cli-ndjson:agy',
  'cli-ndjson:codex',
  'cli-ndjson:claude',
  'cli-ndjson:gemini',
];

export interface DefaultExternalAdaptersOptions {
  readonly processManager: WindowsSafeProcessManager;
  readonly commandOverrides?: Readonly<
    Partial<Record<ExternalBackendId, ExternalCommandOverride>>
  >;
  readonly getPoolMaxProcesses?: () => number;
  readonly getPoolIdleTtlMs?: () => number;
  readonly cancelGraceMs?: number;
  readonly permissionTimeoutMs?: number;
  readonly claudeDefaultMaxTurns?: number;
}

export interface ExternalAdapterRegistrar {
  registerExternalAdapter(adapter: ExternalAgentAdapter): void;
}

/**
 * Creates all 11 built-in external agent worker adapters:
 * - Phase 1 Unified ACP (`acp:agy`, `acp:gemini`, `acp:opencode`, `acp:claude`, `acp:codex`)
 * - Phase 2 Native High-Fidelity (`native:codex-app-server`, `native:claude-sdk`)
 * - Phase 2/3 Stateless One-Shot Fallback (`cli-ndjson:agy`, `cli-ndjson:codex`, `cli-ndjson:claude`, `cli-ndjson:gemini`)
 */
export function createDefaultExternalAdapters(
  options: DefaultExternalAdaptersOptions,
): readonly ExternalAgentAdapter[] {
  const overrides = options.commandOverrides ?? {};
  const adapters: ExternalAgentAdapter[] = [];

  for (const backendId of DEFAULT_ACP_BACKEND_IDS) {
    adapters.push(
      new AcpWorkerAdapter({
        backendId,
        processManager: options.processManager,
        commandOverride: overrides[backendId],
        cancelGraceMs: options.cancelGraceMs,
        permissionTimeoutMs: options.permissionTimeoutMs,
      }),
    );
  }

  adapters.push(
    new CodexAppServerAdapter({
      processManager: options.processManager,
      commandOverride: overrides['native:codex-app-server'],
      getPoolMaxProcesses: options.getPoolMaxProcesses,
      getPoolIdleTtlMs: options.getPoolIdleTtlMs,
      cancelGraceMs: options.cancelGraceMs,
      permissionTimeoutMs: options.permissionTimeoutMs,
    }),
  );

  adapters.push(
    new ClaudeBareAdapter({
      processManager: options.processManager,
      commandOverride: overrides['native:claude-sdk'],
      defaultMaxTurns: options.claudeDefaultMaxTurns,
      cancelGraceMs: options.cancelGraceMs,
      permissionTimeoutMs: options.permissionTimeoutMs,
    }),
  );

  for (const backendId of DEFAULT_CLI_NDJSON_BACKEND_IDS) {
    adapters.push(
      new CliNdjsonAdapter({
        backendId,
        processManager: options.processManager,
        commandOverride: overrides[backendId],
        cancelGraceMs: options.cancelGraceMs,
      }),
    );
  }

  return adapters;
}

/**
 * Registers all default external agent adapters cleanly into a `WorkerService` (or compatible registrar).
 */
export function registerDefaultExternalAdapters(
  registrar: ExternalAdapterRegistrar,
  options: DefaultExternalAdaptersOptions,
): readonly ExternalAgentAdapter[] {
  const adapters = createDefaultExternalAdapters(options);
  for (const adapter of adapters) {
    registrar.registerExternalAdapter(adapter);
  }
  return adapters;
}
