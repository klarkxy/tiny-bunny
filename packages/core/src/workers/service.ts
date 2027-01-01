import type {
  CoreWorkerConcurrencyUpdateInput,
  CoreWorkerProfilesResponse,
  CoreWorkerProfilesUpdateInput,
} from '@tiny-bunny/core-contract';
import type {
  ExternalBackendId,
  ExternalWorkerProbePublic,
  ModelSettings,
  PermissionReply,
  SwarmLimits,
  WorkerConcurrencyConfig,
  WorkerOccupancySnapshot,
  WorkerSettings,
} from '@tiny-bunny/shared-contract';
import type { TinyBunnyRuntimeHost } from '../runtime-host.js';
import type { RunnableCliModelCatalog } from '../server/cli-account-service.js';
import {
  type DefaultExternalAdaptersOptions,
  registerDefaultExternalAdapters,
} from './adapters/registry.js';
import {
  WorkerConcurrencyScheduler,
  type WorkerConcurrencySchedulerOptions,
} from './concurrency-scheduler.js';
import {
  classifyPublicProbeErrorReason,
  type ExternalAgentAdapter,
  toPublicExternalWorkerProbe,
  type WorkerDriver,
  type WorkerPermissionRequest,
} from './contracts.js';
import {
  resolveSwarmLimits,
  validateBuiltinProfileOverrides,
  validateCustomWorkerProfiles,
  validateWorkerConcurrencyConfig,
  validateWorkerRoutingPolicy,
} from './defaults.js';
import { BuiltinPiWorkerDriver } from './drivers/builtin-pi-driver.js';
import {
  ExternalAgentWorkerDriver,
  type ExternalAgentWorkerDriverDeps,
} from './drivers/external-adapter-driver.js';
import {
  WindowsSafeProcessManager,
  type WindowsSafeProcessManagerOptions,
} from './process-manager.js';
import { WorkerProfileRegistry } from './profile-registry.js';
import {
  type WorkerRouteRequest,
  type WorkerRouteResult,
  WorkerRouter,
} from './router.js';
import { WorkspaceManager } from './workspace-manager.js';

export interface WorkerServiceDeps {
  readonly dataDir: string;
  readonly getModelRoles: () => ModelSettings;
  readonly getWorkerSettings: () => WorkerSettings;
  readonly persistWorkerSettings: (next: WorkerSettings) => void;
  /**
   * Optional atomic read-modify-write updater that confirms `settings.json` snapshot
   * BEFORE computing partial profile/concurrency merges.
   */
  readonly updateWorkerSettings?: (
    updater: (current: WorkerSettings) => WorkerSettings,
  ) => WorkerSettings;
  readonly getRunnableCliModelCatalog: () => RunnableCliModelCatalog;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly resolveRuntimeProviderId: (providerId: string) => string;
  readonly bindSessionPermissionHandler?: (
    sessionId: string,
    handler: (
      request: WorkerPermissionRequest,
      signal?: AbortSignal,
    ) => Promise<PermissionReply>,
  ) => () => void;
  readonly onProfilesUpdated?: () => Promise<void> | void;
  readonly schedulerOptions?: Omit<WorkerConcurrencySchedulerOptions, 'config'>;
  readonly processManagerOptions?: Omit<
    WindowsSafeProcessManagerOptions,
    'dataDir'
  >;
  readonly worktreeBaseRoot?: string;
  /**
   * Registers all 5 default external agent adapters (`acp:agy`, `acp:gemini`,
   * `acp:opencode`, `native:codex-app-server`, `native:claude-sdk`) on construction. Defaults to `true`.
   */
  readonly registerDefaultExternalAdapters?: boolean;
  readonly externalAdapterOptions?: Omit<
    DefaultExternalAdaptersOptions,
    'processManager'
  >;
  /**
   * Optional default per-turn USD budget cap forwarded to `ClaudeBareAdapter` (`--max-budget-usd`).
   * Defaults to `undefined` (unlimited unless configured here or via `externalAdapterOptions.claudeDefaultMaxBudgetUsd`).
   */
  readonly claudeDefaultMaxBudgetUsd?: number;
  readonly externalDriverOptions?: Omit<
    ExternalAgentWorkerDriverDeps,
    'getAdapter' | 'scheduler' | 'resolveProfile'
  >;
  /**
   * Optional provider/auth secret supplier wired by CoreState so `ExternalAgentWorkerDriver`
   * and external adapters redact configured API keys and tokens across streams, approvals, and errors.
   */
  readonly getExtraSecrets?: () => readonly string[];
}

/**
 * First-party Core service unifying Worker Profile Registry, Worker Router,
 * 8-dim Atomic Concurrency Scheduler, WorkspaceManager, WindowsSafeProcessManager,
 * BuiltinPiWorkerDriver, ExternalAgentWorkerDriver, and ExternalAgentAdapter probes.
 */
export class WorkerService {
  readonly registry: WorkerProfileRegistry;
  readonly router: WorkerRouter;
  readonly scheduler: WorkerConcurrencyScheduler;
  readonly workspaceManager: WorkspaceManager;
  readonly processManager: WindowsSafeProcessManager;
  readonly builtinDriver: BuiltinPiWorkerDriver;
  readonly externalDriver: ExternalAgentWorkerDriver;

  private readonly deps: WorkerServiceDeps;
  private readonly externalAdapters = new Map<
    ExternalBackendId,
    ExternalAgentAdapter
  >();
  private readonly lastAdapterProbes = new Map<
    ExternalBackendId,
    ExternalWorkerProbePublic
  >();
  private readonly adapterGenerations = new Map<ExternalBackendId, number>();
  private readonly lastAppliedProbeSeq = new Map<ExternalBackendId, number>();
  private probeSeq = 0;

  constructor(deps: WorkerServiceDeps) {
    this.deps = deps;
    this.scheduler = new WorkerConcurrencyScheduler({
      ...deps.schedulerOptions,
      config: deps.getWorkerSettings().concurrency,
    });
    const configuredWorktreeRoot = deps
      .getWorkerSettings()
      .worktreeRoot?.trim();
    if (deps.worktreeBaseRoot) {
      this.workspaceManager = new WorkspaceManager({
        dataDir: deps.dataDir,
        worktreeBaseRoot: deps.worktreeBaseRoot,
      });
    } else if (configuredWorktreeRoot) {
      try {
        this.workspaceManager = new WorkspaceManager({
          dataDir: deps.dataDir,
          worktreeBaseRoot: configuredWorktreeRoot,
        });
      } catch {
        // Fall back to safe sibling default if persisted settings.json contains an unsafe worktreeRoot.
        this.workspaceManager = new WorkspaceManager({
          dataDir: deps.dataDir,
        });
      }
    } else {
      this.workspaceManager = new WorkspaceManager({
        dataDir: deps.dataDir,
      });
    }
    this.processManager = new WindowsSafeProcessManager({
      dataDir: deps.dataDir,
      ...deps.processManagerOptions,
    });
    this.registry = new WorkerProfileRegistry({
      getModelRoles: deps.getModelRoles,
      getWorkerSettings: deps.getWorkerSettings,
      getRunnableCliModelCatalog: deps.getRunnableCliModelCatalog,
      getExternalAdapterProbe: (backendId) =>
        this.lastAdapterProbes.get(backendId),
    });
    this.router = new WorkerRouter({
      registry: this.registry,
      getRoutingPolicy: () => deps.getWorkerSettings().routingPolicy,
      getRunnableCliModelCatalog: deps.getRunnableCliModelCatalog,
    });
    this.builtinDriver = new BuiltinPiWorkerDriver({
      getLiveRuntimeHost: deps.getLiveRuntimeHost,
      ensureLiveRuntime: deps.ensureLiveRuntime,
      resolveRuntimeProviderId: deps.resolveRuntimeProviderId,
      ...(deps.bindSessionPermissionHandler
        ? { bindSessionPermissionHandler: deps.bindSessionPermissionHandler }
        : {}),
    });
    const resolvedExtraSecrets =
      deps.externalDriverOptions?.extraSecrets ?? deps.getExtraSecrets;
    this.externalDriver = new ExternalAgentWorkerDriver({
      getAdapter: (backendId) => this.externalAdapters.get(backendId),
      scheduler: this.scheduler,
      resolveProfile: (profileId) => this.registry.getProfile(profileId),
      isManagedWorktree: (dirPath) =>
        this.workspaceManager.isManagedWorktree(dirPath),
      manageConcurrency: false,
      dataDir: deps.dataDir,
      ...deps.externalDriverOptions,
      ...(resolvedExtraSecrets ? { extraSecrets: resolvedExtraSecrets } : {}),
    });
    if (deps.registerDefaultExternalAdapters !== false) {
      const adapterExtraSecrets =
        deps.externalAdapterOptions?.extraSecrets ?? deps.getExtraSecrets;
      const claudeDefaultMaxBudgetUsd =
        deps.claudeDefaultMaxBudgetUsd ??
        deps.externalAdapterOptions?.claudeDefaultMaxBudgetUsd;
      registerDefaultExternalAdapters(this, {
        processManager: this.processManager,
        getPoolMaxProcesses: () =>
          this.scheduler.getConfig().externalPoolMaxProcesses,
        getPoolIdleTtlMs: () =>
          this.scheduler.getConfig().externalPoolIdleTtlMs,
        dataDir: deps.dataDir,
        ...deps.externalAdapterOptions,
        ...(claudeDefaultMaxBudgetUsd !== undefined
          ? { claudeDefaultMaxBudgetUsd }
          : {}),
        ...(adapterExtraSecrets ? { extraSecrets: adapterExtraSecrets } : {}),
      });
    }
    this.syncProfileOverridesToScheduler();
  }

  /**
   * Unified `WorkerDriver` lookup for Core and Swarm v2 orchestration.
   */
  getDriver(kind: 'builtin' | 'external'): WorkerDriver {
    return kind === 'external' ? this.externalDriver : this.builtinDriver;
  }

  /**
   * Returns effective global default Swarm limits from persisted worker settings.
   */
  getDefaultSwarmLimits(): SwarmLimits {
    return resolveSwarmLimits(this.deps.getWorkerSettings().swarmLimits);
  }

  listExternalAdapters(): readonly ExternalAgentAdapter[] {
    return [...this.externalAdapters.values()].sort((a, b) =>
      a.backendId.localeCompare(b.backendId, 'en'),
    );
  }

  private collectProfileOverrides(): Record<string, number> {
    const overrides: Record<string, number> = {};
    for (const profile of this.registry.listProfiles()) {
      if (profile.maxConcurrencyOverride !== undefined) {
        overrides[profile.id] = profile.maxConcurrencyOverride;
      }
    }
    return overrides;
  }

  private syncProfileOverridesToScheduler(): void {
    this.scheduler.setProfileConcurrencyOverrides(
      this.collectProfileOverrides(),
    );
  }

  registerExternalAdapter(adapter: ExternalAgentAdapter): void {
    const hadPrevious = this.externalAdapters.has(adapter.backendId);
    const hadProbe = this.lastAdapterProbes.has(adapter.backendId);
    const nextGen = (this.adapterGenerations.get(adapter.backendId) ?? 0) + 1;
    this.adapterGenerations.set(adapter.backendId, nextGen);
    this.externalAdapters.set(adapter.backendId, adapter);
    if (hadPrevious || hadProbe) {
      this.lastAdapterProbes.delete(adapter.backendId);
      void Promise.resolve(this.deps.onProfilesUpdated?.()).catch(
        () => undefined,
      );
    }
  }

  unregisterExternalAdapter(backendId: ExternalBackendId): void {
    const hadAdapter = this.externalAdapters.delete(backendId);
    const hadProbe = this.lastAdapterProbes.delete(backendId);
    const nextGen = (this.adapterGenerations.get(backendId) ?? 0) + 1;
    this.adapterGenerations.set(backendId, nextGen);
    if (hadAdapter || hadProbe) {
      void Promise.resolve(this.deps.onProfilesUpdated?.()).catch(
        () => undefined,
      );
    }
  }

  getExternalAdapter(
    backendId: ExternalBackendId,
  ): ExternalAgentAdapter | undefined {
    return this.externalAdapters.get(backendId);
  }

  /**
   * Probes all registered external adapters concurrently (preserving deterministic order &
   * per-adapter staleness checks) and returns strictly Renderer-safe public DTOs
   * (`resolvedExecutable` and host paths are stripped unconditionally).
   */
  async probeAdaptersPublic(
    signal?: AbortSignal,
  ): Promise<readonly ExternalWorkerProbePublic[]> {
    if (signal?.aborted) return [];
    const entries = [...this.externalAdapters.values()]
      .sort((a, b) => a.backendId.localeCompare(b.backendId, 'en'))
      .map((adapter) => ({
        adapter,
        generation: this.adapterGenerations.get(adapter.backendId) ?? 0,
        seq: ++this.probeSeq,
      }));

    let appliedAnyProbeUpdate = false;
    const settled = await Promise.all(
      entries.map(async ({ adapter, generation, seq }) => {
        if (signal?.aborted) return undefined;
        let publicResult: ExternalWorkerProbePublic;
        try {
          const rawProbe = await adapter.probe(signal);
          publicResult = toPublicExternalWorkerProbe(rawProbe);
        } catch (error) {
          publicResult = {
            backendId: adapter.backendId,
            available: false,
            healthy: false,
            authStatus: 'unknown',
            supportsDynamicModel: false,
            supportsEffort: false,
            reason: classifyPublicProbeErrorReason(error),
            checkedAt: new Date().toISOString(),
          };
        }

        if (signal?.aborted) return undefined;
        const currentGen = this.adapterGenerations.get(adapter.backendId);
        const currentAdapter = this.externalAdapters.get(adapter.backendId);
        const lastSeq = this.lastAppliedProbeSeq.get(adapter.backendId) ?? 0;

        // Drop stale result if the adapter was unregistered or replaced while probing.
        if (currentAdapter !== adapter || currentGen !== generation) {
          return undefined;
        }
        if (seq > lastSeq) {
          this.lastAppliedProbeSeq.set(adapter.backendId, seq);
          this.lastAdapterProbes.set(adapter.backendId, publicResult);
          appliedAnyProbeUpdate = true;
          return publicResult;
        }
        return this.lastAdapterProbes.get(adapter.backendId);
      }),
    );

    const results = settled.filter(
      (item): item is ExternalWorkerProbePublic => item !== undefined,
    );

    if (appliedAnyProbeUpdate) {
      await Promise.resolve(this.deps.onProfilesUpdated?.()).catch(
        () => undefined,
      );
    }
    return results;
  }

  getProfilesResponse(): CoreWorkerProfilesResponse {
    const settings = this.deps.getWorkerSettings();
    return {
      routingPolicy: settings.routingPolicy,
      profiles: this.registry.listProfiles(),
      customProfiles: settings.customProfiles,
      ...(settings.builtinProfileOverrides
        ? { builtinProfileOverrides: settings.builtinProfileOverrides }
        : {}),
    };
  }

  private commitWorkerSettingsUpdate(
    updater: (current: WorkerSettings) => WorkerSettings,
  ): WorkerSettings {
    if (this.deps.updateWorkerSettings) {
      return this.deps.updateWorkerSettings(updater);
    }
    const current = this.deps.getWorkerSettings();
    const next = updater(current);
    this.deps.persistWorkerSettings(next);
    return next;
  }

  async updateProfiles(
    input: CoreWorkerProfilesUpdateInput,
  ): Promise<CoreWorkerProfilesResponse> {
    const validatedRoutingPolicy =
      input.routingPolicy !== undefined
        ? validateWorkerRoutingPolicy(input.routingPolicy)
        : undefined;
    const validatedCustomProfiles =
      input.customProfiles !== undefined
        ? validateCustomWorkerProfiles(input.customProfiles)
        : undefined;
    const validatedBuiltinOverrides =
      input.builtinProfileOverrides !== undefined
        ? validateBuiltinProfileOverrides(input.builtinProfileOverrides)
        : undefined;

    const committed = this.commitWorkerSettingsUpdate((current) => {
      const nextBuiltinOverrides =
        validatedBuiltinOverrides !== undefined
          ? validatedBuiltinOverrides
          : current.builtinProfileOverrides;
      return {
        routingPolicy: validatedRoutingPolicy ?? current.routingPolicy,
        concurrency: current.concurrency,
        customProfiles: validatedCustomProfiles ?? current.customProfiles,
        ...(nextBuiltinOverrides !== undefined
          ? { builtinProfileOverrides: nextBuiltinOverrides }
          : {}),
      };
    });
    this.scheduler.replaceConfigAndProfileOverrides(
      committed.concurrency,
      this.collectProfileOverrides(),
    );
    await this.deps.onProfilesUpdated?.();
    return this.getProfilesResponse();
  }

  getConcurrencyConfig(): WorkerConcurrencyConfig {
    return this.scheduler.getConfig();
  }

  updateConcurrency(
    input: CoreWorkerConcurrencyUpdateInput,
  ): WorkerConcurrencyConfig {
    const committed = this.commitWorkerSettingsUpdate((current) => {
      const validated = validateWorkerConcurrencyConfig(
        input,
        current.concurrency,
      );
      return {
        ...current,
        concurrency: validated,
      };
    });
    return this.scheduler.replaceConfigAndProfileOverrides(
      committed.concurrency,
      this.collectProfileOverrides(),
    );
  }

  syncConcurrencyFromSettings(config: WorkerConcurrencyConfig): void {
    this.scheduler.replaceConfigAndProfileOverrides(
      config,
      this.collectProfileOverrides(),
    );
  }

  getOccupancySnapshot(): WorkerOccupancySnapshot {
    return this.scheduler.getOccupancySnapshot();
  }

  resolveRoute(request: WorkerRouteRequest): WorkerRouteResult {
    return this.router.resolve(request);
  }

  renderAgentsMdSummary(): string {
    return this.registry.renderAgentsMdSummary();
  }

  async close(): Promise<void> {
    this.scheduler.dispose('Core engine shutting down');
    await Promise.allSettled([
      this.builtinDriver.dispose('Core engine shutting down'),
      this.externalDriver.dispose('Core engine shutting down'),
    ]);
    await Promise.allSettled(
      [...this.externalAdapters.values()].map((adapter) =>
        adapter.dispose('Core engine shutting down'),
      ),
    );
    await this.processManager.disposeAll('Core engine shutting down');
  }
}
