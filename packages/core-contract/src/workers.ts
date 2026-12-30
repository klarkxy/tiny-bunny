/** Private Electron Main ↔ Core contract for Unified Worker profiles, concurrency, and adapter probes. */

import type {
  ExternalWorkerProbePublic,
  WorkerBuiltinProfileOverride,
  WorkerConcurrencyConfig,
  WorkerOccupancySnapshot,
  WorkerProfile,
  WorkerRoutingPolicy,
} from '../../shared-contract/src/workers.js';

export interface CoreWorkerProfilesResponse {
  readonly routingPolicy: WorkerRoutingPolicy;
  /** Full effective catalog: built-in 4-tier role profiles + validated custom profiles. */
  readonly profiles: readonly WorkerProfile[];
  /** Persisted user-defined custom profiles only. */
  readonly customProfiles: readonly WorkerProfile[];
  readonly builtinProfileOverrides?: Readonly<
    Record<string, WorkerBuiltinProfileOverride>
  >;
}

export interface CoreWorkerProfilesUpdateInput {
  readonly routingPolicy?: WorkerRoutingPolicy;
  readonly customProfiles?: readonly WorkerProfile[];
  readonly builtinProfileOverrides?: Readonly<
    Record<string, WorkerBuiltinProfileOverride>
  >;
}

export type CoreWorkerOccupancyResponse = WorkerOccupancySnapshot;

export type CoreWorkerConcurrencyResponse = WorkerConcurrencyConfig;

export type CoreWorkerConcurrencyUpdateInput = Partial<WorkerConcurrencyConfig>;

export interface CoreWorkerAdaptersResponse {
  /** Strictly Renderer-safe public adapter probes (never includes `resolvedExecutable`). */
  readonly adapters: readonly ExternalWorkerProbePublic[];
}

export interface CoreWorkersApi {
  'GET /v1/workers/profiles': { response: CoreWorkerProfilesResponse };
  'PUT /v1/workers/profiles': {
    body: CoreWorkerProfilesUpdateInput;
    response: CoreWorkerProfilesResponse;
  };
  'GET /v1/workers/occupancy': { response: CoreWorkerOccupancyResponse };
  'GET /v1/workers/concurrency': { response: CoreWorkerConcurrencyResponse };
  'PUT /v1/workers/concurrency': {
    body: CoreWorkerConcurrencyUpdateInput;
    response: CoreWorkerConcurrencyResponse;
  };
  'GET /v1/workers/adapters': { response: CoreWorkerAdaptersResponse };
}
