import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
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
const MAX_ENTRIES = 64;
const MAX_BYTES = 1024 * 1024;
const MAX_TEXT = 128 * 1024;

function validKey(key: unknown): key is ConversationDraft['key'] {
  return (
    typeof key === 'string' &&
    (key === 'bunny' || /^miniapp:[^\s/\\]{1,256}$/u.test(key))
  );
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT;
}

// Rebuild from allowed fields at both trust boundaries (disk and IPC).
function parseEntry(value: unknown): ConversationDraft | undefined {
  if (!value || typeof value !== 'object') return;
  const { key, draft, detailDraft, previousDetailDraft, sends } =
    value as ConversationDraft;
  if (
    !validKey(key) ||
    typeof draft !== 'string' ||
    (detailDraft !== undefined && !text(detailDraft)) ||
    (previousDetailDraft !== undefined && !text(previousDetailDraft)) ||
    !Array.isArray(sends) ||
    sends.length > 32
  )
    return;
  const pending = [];
  for (const send of sends) {
    if (
      !send ||
      typeof send.requestId !== 'string' ||
      !send.requestId ||
      send.requestId.length > 256 ||
      typeof send.draft !== 'string'
    )
      return;
    if (send.draft && text(send.draft))
      pending.push({ requestId: send.requestId, draft: send.draft });
  }
  return {
    key,
    draft: text(draft) ? draft : '',
    detailDraft,
    previousDetailDraft,
    sends: pending,
  };
}

export function createDraftStore(directory: string, encryption: Encryption) {
  const file = path.join(directory, 'composer-drafts-v1.enc');
  const entries = new Map<string, ConversationDraft>();
  const acknowledged = new Map<string, Set<string>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let enabled = false;
  try {
    enabled =
      encryption.isEncryptionAvailable() &&
      (process.platform !== 'linux' ||
        encryption.getSelectedStorageBackend() !== 'basic_text');
    if (enabled) {
      const stat = lstatSync(file);
      if (stat.isFile() && stat.size <= MAX_BYTES * 2) {
        const raw = encryption.decryptString(readFileSync(file));
        const rows: unknown =
          Buffer.byteLength(raw) <= MAX_BYTES && JSON.parse(raw);
        if (Array.isArray(rows) && rows.length <= MAX_ENTRIES) {
          for (const row of rows) {
            const entry = parseEntry(row);
            if (entry) entries.set(entry.key, entry);
          }
        }
      }
    }
  } catch {
    /* Missing or unreadable snapshots must not block startup. */
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    try {
      const rows: string[] = [];
      let bytes = 2;
      for (const entry of [...entries.values()].reverse()) {
        const row = JSON.stringify(entry);
        const size = Buffer.byteLength(row) + (rows.length ? 1 : 0);
        if (rows.length >= MAX_ENTRIES || bytes + size > MAX_BYTES) {
          entries.delete(entry.key);
          continue;
        }
        rows.push(row);
        bytes += size;
      }
      if (!enabled) return;
      const encrypted = encryption.encryptString(
        `[${rows.reverse().join(',')}]`,
      );
      mkdirSync(directory, { recursive: true });
      const temp = `${file}.${randomUUID()}.tmp`;
      writeFileSync(temp, encrypted, { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
    } catch {
      /* Keep the in-memory copy. Never fall back to plaintext. */
    }
  }

  return {
    load: () => [...entries.values()],
    save(value: unknown) {
      const entry = parseEntry(value);
      if (!entry) return;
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
      const prev = entries.get(entry.key);
      entries.delete(entry.key);
      if (
        entry.draft ||
        entry.sends.length ||
        entry.detailDraft ||
        entry.previousDetailDraft
      ) {
        entries.set(entry.key, entry);
      } else if (!prev) return;
      if (!prev || !entry.draft || prev.sends.length !== entry.sends.length)
        flush();
      else timer ??= setTimeout(flush, 150);
    },
    admit(key: string, requestId: string) {
      const entry = entries.get(key);
      if (!entry?.sends.some((send) => send.requestId === requestId)) return;
      const admitted = acknowledged.get(key) ?? new Set<string>();
      acknowledged.set(key, admitted.add(requestId));
      entry.sends = entry.sends.filter((send) => send.requestId !== requestId);
      if (
        !entry.draft &&
        !entry.sends.length &&
        !entry.detailDraft &&
        !entry.previousDetailDraft
      )
        entries.delete(key);
      flush();
    },
    dispose() {
      if (timer) flush();
    },
  };
}
