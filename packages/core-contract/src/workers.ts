/** Private Electron Main ↔ Core contract for Unified Worker profiles, concurrency, and adapter probes. */

import type {
  RetainedWorktreeCleanupInput,
  RetainedWorktreeCleanupResult,
  RetainedWorktreesResponse,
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
export type CoreRetainedWorktreesResponse = RetainedWorktreesResponse;
export type CoreRetainedWorktreeCleanupInput = RetainedWorktreeCleanupInput;
export type CoreRetainedWorktreeCleanupResult = RetainedWorktreeCleanupResult;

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
  'GET /v1/workers/retained-worktrees': {
    response: CoreRetainedWorktreesResponse;
  };
  'POST /v1/workers/retained-worktrees/:id/cleanup': {
    params: { id: string };
    body?: CoreRetainedWorktreeCleanupInput;
    response: CoreRetainedWorktreeCleanupResult;
  };
}
