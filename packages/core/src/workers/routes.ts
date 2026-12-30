import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  CoreWorkerConcurrencyUpdateInput,
  CoreWorkerProfilesUpdateInput,
} from '@tiny-bunny/core-contract';
import { HttpError, readJsonBody } from '../server/validation.js';
import type { WorkerService } from './service.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export interface WorkersHttpRouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly pathname: string;
  readonly workers: WorkerService;
  readonly sendJson: (
    res: ServerResponse,
    status: number,
    body: unknown,
  ) => void;
}

/**
 * Handles `/v1/workers/*` HTTP routes:
 * - `GET  /v1/workers/profiles`
 * - `PUT  /v1/workers/profiles`
 * - `GET  /v1/workers/occupancy`
 * - `GET  /v1/workers/concurrency`
 * - `PUT  /v1/workers/concurrency`
 * - `GET  /v1/workers/adapters`
 */
export async function handleWorkersHttpRoute(
  ctx: WorkersHttpRouteContext,
): Promise<boolean> {
  const { req, res, method, pathname, workers, sendJson } = ctx;

  if (pathname === '/v1/workers/profiles') {
    if (method === 'GET') {
      sendJson(res, 200, workers.getProfilesResponse());
      return true;
    }
    if (method === 'PUT') {
      const raw = await readJsonBody(req);
      if (!isPlainRecord(raw)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Worker profiles update body must be an object.',
        );
      }
      const allowedKeys = new Set([
        'routingPolicy',
        'customProfiles',
        'builtinProfileOverrides',
      ]);
      for (const key of Object.keys(raw)) {
        if (!allowedKeys.has(key)) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            `Unexpected field "${key}" in /v1/workers/profiles update.`,
          );
        }
      }
      const updated = await workers.updateProfiles(
        raw as CoreWorkerProfilesUpdateInput,
      );
      sendJson(res, 200, updated);
      return true;
    }
  }

  if (pathname === '/v1/workers/occupancy' && method === 'GET') {
    sendJson(res, 200, workers.getOccupancySnapshot());
    return true;
  }

  if (pathname === '/v1/workers/concurrency') {
    if (method === 'GET') {
      sendJson(res, 200, workers.getConcurrencyConfig());
      return true;
    }
    if (method === 'PUT') {
      const raw = await readJsonBody(req);
      if (!isPlainRecord(raw)) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'Worker concurrency update body must be an object.',
        );
      }
      const allowedKeys = new Set([
        'globalMaxConcurrent',
        'backendLimits',
        'adapterLimits',
        'providerAuthLimits',
        'modelLimits',
        'profileLimits',
        'externalPoolMaxProcesses',
        'externalPoolIdleTtlMs',
      ]);
      for (const key of Object.keys(raw)) {
        if (!allowedKeys.has(key)) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            `Unexpected field "${key}" in /v1/workers/concurrency update.`,
          );
        }
      }
      const updated = workers.updateConcurrency(
        raw as CoreWorkerConcurrencyUpdateInput,
      );
      sendJson(res, 200, updated);
      return true;
    }
  }

  if (pathname === '/v1/workers/adapters' && method === 'GET') {
    const adapters = await workers.probeAdaptersPublic();
    sendJson(res, 200, { adapters });
    return true;
  }

  return false;
}
