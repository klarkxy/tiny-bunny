/** Private Electron Main ↔ Core contract for Unified Worker profiles, concurrency, and adapter probes. */

import type {
  WorkerAdaptersResponse,
  WorkerConcurrencyConfig,
  WorkerConcurrencyUpdateInput,
  WorkerOccupancySnapshot,
  WorkerProfilesResponse,
  WorkerProfilesUpdateInput,
} from '../../shared-contract/src/workers.js';

export type CoreWorkerProfilesResponse = WorkerProfilesResponse;
export type CoreWorkerProfilesUpdateInput = WorkerProfilesUpdateInput;
export type CoreWorkerOccupancyResponse = WorkerOccupancySnapshot;
export type CoreWorkerConcurrencyResponse = WorkerConcurrencyConfig;
export type CoreWorkerConcurrencyUpdateInput = WorkerConcurrencyUpdateInput;
export type CoreWorkerAdaptersResponse = WorkerAdaptersResponse;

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
