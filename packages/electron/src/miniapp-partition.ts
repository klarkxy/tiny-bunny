import { createHash } from 'node:crypto';

export interface PartitionStorageSessionLike {
  clearStorageData(): Promise<void>;
}

function sanitizePartitionId(appId: string): string {
  const trimmed = appId.trim();
  const prefix = (trimmed.replace(/[^a-zA-Z0-9._-]/gu, '_') || 'unknown').slice(
    0,
    48,
  );
  const digest = createHash('sha256')
    .update(trimmed)
    .digest('hex')
    .slice(0, 12);
  return `${prefix}-${digest}`;
}

/**
 * Computes the deterministic isolated Electron session partition name for a MiniApp.
 */
export function buildMiniAppPartition(appId: string): string {
  return `persist:miniapp-${sanitizePartitionId(appId)}`;
}

/**
 * Clears all persisted browser storage data (cookies, localStorage, IndexedDB, cache, etc.)
 * belonging to an uninstalled/deleted MiniApp's isolated `persist:miniapp-<id>` session partition.
 */
export async function clearMiniAppPartitionStorage(
  appId: string,
  fromPartition: (partition: string) => PartitionStorageSessionLike,
): Promise<void> {
  const trimmed = appId.trim();
  if (!trimmed) return;
  const partition = buildMiniAppPartition(trimmed);
  const viewSession = fromPartition(partition);
  await viewSession.clearStorageData();
}
