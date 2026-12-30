import type {
  CoreWorkerConcurrencyUpdateInput,
  CoreWorkerProfilesResponse,
  CoreWorkerProfilesUpdateInput,
} from '@tiny-bunny/core-contract';
import type {
  ExternalBackendId,
  ExternalWorkerProbePublic,
  ModelSettings,
  WorkerConcurrencyConfig,
  WorkerOccupancySnapshot,
  WorkerSettings,
} from '@tiny-bunny/shared-contract';
import type { TinyBunnyRuntimeHost } from '../runtime-host.js';
import type { RunnableCliModelCatalog } from '../server/cli-account-service.js';
import {
  WorkerConcurrencyScheduler,
  type WorkerConcurrencySchedulerOptions,
} from './concurrency-scheduler.js';
import {
  type ExternalAgentAdapter,
  toPublicExternalWorkerProbe,
} from './contracts.js';
import {
  validateBuiltinProfileOverrides,
  validateCustomWorkerProfiles,
  validateWorkerConcurrencyConfig,
  validateWorkerRoutingPolicy,
} from './defaults.js';
import { BuiltinPiWorkerDriver } from './drivers/builtin-pi-driver.js';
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
  readonly getRunnableCliModelCatalog: () => RunnableCliModelCatalog;
  readonly getLiveRuntimeHost: () => TinyBunnyRuntimeHost | undefined;
  readonly ensureLiveRuntime: () => Promise<TinyBunnyRuntimeHost | undefined>;
  readonly resolveRuntimeProviderId: (providerId: string) => string;
  readonly onProfilesUpdated?: () => Promise<void> | void;
  readonly schedulerOptions?: Omit<WorkerConcurrencySchedulerOptions, 'config'>;
  readonly processManagerOptions?: Omit<
    WindowsSafeProcessManagerOptions,
    'dataDir'
  >;
  readonly worktreeBaseRoot?: string;
}

/**
 * First-party Core service unifying Worker Profile Registry, Worker Router,
 * 8-dim Atomic Concurrency Scheduler, WorkspaceManager, WindowsSafeProcessManager,
 * BuiltinPiWorkerDriver, and ExternalAgentAdapter probes.
 */
export class WorkerService {
  readonly registry: WorkerProfileRegistry;
  readonly router: WorkerRouter;
  readonly scheduler: WorkerConcurrencyScheduler;
  readonly workspaceManager: WorkspaceManager;
  readonly processManager: WindowsSafeProcessManager;
  readonly builtinDriver: BuiltinPiWorkerDriver;

  private readonly deps: WorkerServiceDeps;
  private readonly externalAdapters = new Map<
    ExternalBackendId,
    ExternalAgentAdapter
  >();
  private readonly lastAdapterProbes = new Map<
    ExternalBackendId,
    ExternalWorkerProbePublic
  >();

  constructor(deps: WorkerServiceDeps) {
    this.deps = deps;
    this.scheduler = new WorkerConcurrencyScheduler({
      ...deps.schedulerOptions,
      config: deps.getWorkerSettings().concurrency,
    });
    this.workspaceManager = new WorkspaceManager({
      dataDir: deps.dataDir,
      ...(deps.worktreeBaseRoot
        ? { worktreeBaseRoot: deps.worktreeBaseRoot }
        : {}),
    });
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
    });
  }

  registerExternalAdapter(adapter: ExternalAgentAdapter): void {
    this.externalAdapters.set(adapter.backendId, adapter);
  }

  unregisterExternalAdapter(backendId: ExternalBackendId): void {
    this.externalAdapters.delete(backendId);
    this.lastAdapterProbes.delete(backendId);
  }

  getExternalAdapter(
    backendId: ExternalBackendId,
  ): ExternalAgentAdapter | undefined {
    return this.externalAdapters.get(backendId);
  }

  /**
   * Probes all registered external adapters and returns strictly Renderer-safe public DTOs
   * (`resolvedExecutable` is stripped unconditionally via `toPublicExternalWorkerProbe`).
   */
  async probeAdaptersPublic(
    signal?: AbortSignal,
  ): Promise<readonly ExternalWorkerProbePublic[]> {
    const adapters = [...this.externalAdapters.values()].sort((a, b) =>
      a.backendId.localeCompare(b.backendId, 'en'),
    );
    const results: ExternalWorkerProbePublic[] = [];
    for (const adapter of adapters) {
      try {
        const rawProbe = await adapter.probe(signal);
        const safePublic = toPublicExternalWorkerProbe(rawProbe);
        this.lastAdapterProbes.set(adapter.backendId, safePublic);
        results.push(safePublic);
      } catch (error) {
        const fallback: ExternalWorkerProbePublic = {
          backendId: adapter.backendId,
          available: false,
          healthy: false,
          authStatus: 'unknown',
          supportsDynamicModel: false,
          supportsEffort: false,
          reason:
            error instanceof Error ? error.message : 'Adapter probe failed.',
          checkedAt: new Date().toISOString(),
        };
        this.lastAdapterProbes.set(adapter.backendId, fallback);
        results.push(fallback);
      }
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

  async updateProfiles(
    input: CoreWorkerProfilesUpdateInput,
  ): Promise<CoreWorkerProfilesResponse> {
    const current = this.deps.getWorkerSettings();
    const nextRoutingPolicy =
      input.routingPolicy !== undefined
        ? validateWorkerRoutingPolicy(input.routingPolicy)
        : current.routingPolicy;
    const nextCustomProfiles =
      input.customProfiles !== undefined
        ? validateCustomWorkerProfiles(input.customProfiles)
        : current.customProfiles;
    const nextBuiltinOverrides =
      input.builtinProfileOverrides !== undefined
        ? validateBuiltinProfileOverrides(input.builtinProfileOverrides)
        : current.builtinProfileOverrides;

    const nextSettings: WorkerSettings = {
      routingPolicy: nextRoutingPolicy,
      concurrency: current.concurrency,
      customProfiles: nextCustomProfiles,
      ...(nextBuiltinOverrides !== undefined
        ? { builtinProfileOverrides: nextBuiltinOverrides }
        : {}),
    };
    this.deps.persistWorkerSettings(nextSettings);
    await this.deps.onProfilesUpdated?.();
    return this.getProfilesResponse();
  }

  getConcurrencyConfig(): WorkerConcurrencyConfig {
    return this.scheduler.getConfig();
  }

  updateConcurrency(
    input: CoreWorkerConcurrencyUpdateInput,
  ): WorkerConcurrencyConfig {
    const current = this.deps.getWorkerSettings();
    const validated = validateWorkerConcurrencyConfig(
      input,
      current.concurrency,
    );
    this.deps.persistWorkerSettings({
      ...current,
      concurrency: validated,
    });
    return this.scheduler.updateConfig(validated);
  }

  syncConcurrencyFromSettings(config: WorkerConcurrencyConfig): void {
    this.scheduler.updateConfig(config);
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
    await this.builtinDriver.dispose().catch(() => undefined);
    await Promise.allSettled(
      [...this.externalAdapters.values()].map((adapter) =>
        adapter.dispose('Core engine shutting down'),
      ),
    );
    await this.processManager.disposeAll('Core engine shutting down');
  }
}
