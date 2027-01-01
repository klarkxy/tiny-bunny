import type { ExternalBackendId } from '@tiny-bunny/shared-contract';
import type { ExternalAgentAdapter } from '../contracts.js';
import type { WindowsSafeProcessManager } from '../process-manager.js';
import { type AcpBackendId, AcpWorkerAdapter } from './acp-adapter.js';
import { ClaudeBareAdapter } from './claude-bare-adapter.js';
import { CodexAppServerAdapter } from './codex-app-server-adapter.js';
import {
  type ExternalCommandOverride,
  validateOptionalMaxBudgetUsd,
} from './common.js';

export const DEFAULT_ACP_BACKEND_IDS: readonly AcpBackendId[] = [
  'acp:agy',
  'acp:gemini',
  'acp:opencode',
];

export interface DefaultExternalAdaptersOptions {
  readonly processManager: WindowsSafeProcessManager;
  readonly commandOverrides?: Readonly<
    Partial<Record<ExternalBackendId, ExternalCommandOverride>>
  >;
  readonly getPoolMaxProcesses?: () => number;
  readonly getPoolIdleTtlMs?: () => number;
  /**
   * Optional default per-turn USD budget cap forwarded to `ClaudeBareAdapter` (`--max-budget-usd`).
   * Defaults to `undefined` (unlimited unless configured here or via profile `budgetCapUsdPerTask`).
   */
  readonly claudeDefaultMaxBudgetUsd?: number;
  readonly dataDir?: string;
  readonly extraSecrets?: () => readonly string[];
}

export interface ExternalAdapterRegistrar {
  registerExternalAdapter(adapter: ExternalAgentAdapter): void;
}

/**
 * Creates all 5 built-in external agent worker adapters:
 * - Unified ACP (`acp:agy`, `acp:gemini`, `acp:opencode`)
 * - Native High-Fidelity (`native:codex-app-server`, `native:claude-sdk`)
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
        dataDir: options.dataDir,
        extraSecrets: options.extraSecrets,
      }),
    );
  }

  adapters.push(
    new CodexAppServerAdapter({
      processManager: options.processManager,
      commandOverride: overrides['native:codex-app-server'],
      getPoolMaxProcesses: options.getPoolMaxProcesses,
      getPoolIdleTtlMs: options.getPoolIdleTtlMs,
      dataDir: options.dataDir,
      extraSecrets: options.extraSecrets,
    }),
  );

  const claudeDefaultMaxBudgetUsd = validateOptionalMaxBudgetUsd(
    options.claudeDefaultMaxBudgetUsd,
    'claudeDefaultMaxBudgetUsd',
  );

  adapters.push(
    new ClaudeBareAdapter({
      processManager: options.processManager,
      commandOverride: overrides['native:claude-sdk'],
      ...(claudeDefaultMaxBudgetUsd !== undefined
        ? { defaultMaxBudgetUsd: claudeDefaultMaxBudgetUsd }
        : {}),
      dataDir: options.dataDir,
      extraSecrets: options.extraSecrets,
    }),
  );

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
