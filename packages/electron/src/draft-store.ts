import { randomUUID } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { ConversationDraft } from '@tiny-bunny/shared-contract';
import type { safeStorage } from 'electron';

type Encryption = Pick<
  typeof safeStorage,
  | 'isEncryptionAvailable'
  | 'getSelectedStorageBackend'
  | 'encryptString'
  | 'decryptString'
>;
type SaveResult = 'saved' | 'limit' | 'unavailable' | 'failed';
const MAX_ENTRIES = 64;
const MAX_BYTES = 1024 * 1024;
const MAX_SENDS = 1024;
const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);

// Rebuild from allowed fields at both trust boundaries (disk and IPC).
// A malformed request has no authority to clear an existing draft.
function parseEntry(value: unknown): ConversationDraft | 'limit' | undefined {
  if (!value || typeof value !== 'object') return;
  const { key, draft, detailDraft, previousDetailDraft, sends } =
    value as ConversationDraft;
  if (
    typeof key !== 'string' ||
    (key !== 'bunny' && !/^miniapp:[^\s/\\]{1,256}$/u.test(key)) ||
    typeof draft !== 'string' ||
    (detailDraft !== undefined && typeof detailDraft !== 'string') ||
    (previousDetailDraft !== undefined &&
      typeof previousDetailDraft !== 'string') ||
    !Array.isArray(sends)
  )
    return;
  if (sends.length > MAX_SENDS) return 'limit';
  // Bound serialization work before measuring the exact UTF-8 JSON size.
  let length =
    draft.length +
    (detailDraft?.length ?? 0) +
    (previousDetailDraft?.length ?? 0);
  const pending = [];
  const ids = new Set<string>();
  for (const send of sends) {
    if (
      !send ||
      typeof send.requestId !== 'string' ||
      !send.requestId ||
      send.requestId.length > 256 ||
      ids.has(send.requestId) ||
      typeof send.draft !== 'string' ||
      !send.draft
    )
      return;
    ids.add(send.requestId);
    length += send.draft.length;
    pending.push({ requestId: send.requestId, draft: send.draft });
  }
  if (length > MAX_BYTES) return 'limit';
  return { key, draft, detailDraft, previousDetailDraft, sends: pending };
}

function replaceSnapshot(
  file: string,
  data: Buffer,
  rename: typeof renameSync,
) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    for (let attempt = 1; ; attempt++) {
      try {
        rename(temp, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (!code || !RETRYABLE.has(code) || attempt >= 5) throw error;
        // Keep admission and shutdown synchronous; bound the lock wait to 100 ms.
        Atomics.wait(
          new Int32Array(new SharedArrayBuffer(4)),
          0,
          0,
          10 * attempt,
        );
      }
    }
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* Best effort after a failed write or rename. */
    }
    throw error;
  }
}

export function createDraftStore(
  directory: string,
  encryption: Encryption,
  rename = renameSync,
) {
  const file = path.join(directory, 'composer-drafts-v1.enc');
  const entries = new Map<
    string,
    { entry: ConversationDraft; json: string; bytes: number }
  >();
  const acknowledged = new Map<string, Set<string>>();
  const waiters: { key: string; resolve: (result: SaveResult) => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let enabled = false;

  function put(entry: ConversationDraft) {
    if (
      !entry.draft &&
      !entry.sends.length &&
      !entry.detailDraft &&
      !entry.previousDetailDraft
    ) {
      entries.delete(entry.key);
      return true;
    }
    if (!entries.has(entry.key) && entries.size >= MAX_ENTRIES) return false;
    const json = JSON.stringify(entry);
    const bytes = Buffer.byteLength(json);
    let total = 2 + bytes;
    for (const [key, row] of entries) {
      if (key !== entry.key) total += 1 + row.bytes;
    }
    if (total > MAX_BYTES) return false;
    entries.set(entry.key, { entry, json, bytes });
    return true;
  }

  try {
    enabled =
      encryption.isEncryptionAvailable() &&
      (process.platform !== 'linux' ||
        encryption.getSelectedStorageBackend() !== 'basic_text');
    if (enabled) {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_BYTES * 2) enabled = false;
      else {
        const raw = encryption.decryptString(readFileSync(file));
        const rows: unknown =
          Buffer.byteLength(raw) <= MAX_BYTES && JSON.parse(raw);
        if (!Array.isArray(rows) || rows.length > MAX_ENTRIES) enabled = false;
        else {
          for (const row of rows) {
            const entry = parseEntry(row);
            if (entry && entry !== 'limit') put(entry);
          }
        }
      }
    }
  } catch (error) {
    // A locked file or unavailable decryption key may hide valid drafts.
    // Leave it untouched until restart. Missing files and corrupt JSON can start fresh.
    if (
      (error as NodeJS.ErrnoException)?.code !== 'ENOENT' &&
      !(error instanceof SyntaxError)
    )
      enabled = false;
  }

  function flush(limitedKey?: string): SaveResult {
    clearTimeout(timer);
    timer = undefined;
    let result: SaveResult = 'unavailable';
    if (enabled) {
      try {
        const json = `[${Array.from(entries.values(), (row) => row.json).join(',')}]`;
        const encrypted = encryption.encryptString(json);
        mkdirSync(directory, { recursive: true });
        replaceSnapshot(file, encrypted, rename);
        dirty = false;
        result = 'saved';
      } catch {
        // Keep the latest in-memory snapshot for the next save or shutdown.
        result = 'failed';
      }
    }
    for (const { key, resolve } of waiters.splice(0)) {
      resolve(result === 'saved' && key === limitedKey ? 'limit' : result);
    }
    return result;
  }

  function rejectOverflow(key: string): SaveResult {
    // Never restore an earlier edit after rejecting a replacement. Other keys
    // retain their full snapshots, even when the aggregate limit was reached.
    if (entries.delete(key)) dirty = true;
    if (!dirty) return 'limit';
    const result = flush(key);
    return result === 'saved' ? 'limit' : result;
  }

  return {
    load: () =>
      Array.from(entries.values(), (row) => structuredClone(row.entry)),
    async save(value: unknown): Promise<SaveResult> {
      const entry = parseEntry(value);
      if (!entry) return 'failed';
      if (entry === 'limit')
        return rejectOverflow((value as ConversationDraft).key);
      // Edits already in transit can still carry the just-admitted request.
      const admitted = acknowledged.get(entry.key);
      if (admitted) {
        for (const id of admitted) {
          if (!entry.sends.some((send) => send.requestId === id))
            admitted.delete(id);
        }
        if (!admitted.size) acknowledged.delete(entry.key);
        entry.sends = entry.sends.filter(
          (send) => !admitted.has(send.requestId),
        );
      }
      const prev = entries.get(entry.key)?.entry;
      if (!put(entry)) return rejectOverflow(entry.key);
      dirty = true;
      if (
        !enabled ||
        !prev ||
        !entry.draft ||
        prev.sends.length !== entry.sends.length
      )
        return flush();
      timer ??= setTimeout(() => flush(), 150);
      return new Promise<SaveResult>((resolve) =>
        waiters.push({ key: entry.key, resolve }),
      );
    },
    admit(key: string, requestId: string) {
      const entry = entries.get(key)?.entry;
      if (!entry?.sends.some((send) => send.requestId === requestId)) return;
      const admitted = acknowledged.get(key) ?? new Set<string>();
      acknowledged.set(key, admitted.add(requestId));
      put({
        ...entry,
        sends: entry.sends.filter((send) => send.requestId !== requestId),
      });
      dirty = true;
      flush();
    },
    dispose() {
      if (dirty) flush();
    },
  };
}
