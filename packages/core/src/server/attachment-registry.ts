import { randomBytes, randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import type { AttachmentInput } from '@mavis/protocol/local';
import type { RegisterAttachmentsInput } from '@tiny-bunny/core-contract';
import type { Attachment, AttachmentRef } from '@tiny-bunny/shared-contract';

import {
  canonicalizePathWithExistingAncestor,
  isSameOrSubpath,
} from '../data-dir.js';
import { HttpError } from './validation.js';

export const MAX_ATTACHMENT_COUNT = 20;
export const MAX_STANDARD_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50 MiB for images & files
export const MAX_VIDEO_ATTACHMENT_BYTES = 100 * 1024 * 1024; // 100 MiB for video

export interface StoredAttachmentRecord {
  readonly ref: AttachmentRef;
  readonly filePath: string;
  readonly source: 'picker' | 'drop';
  readonly registeredAt: string;
}

export interface ResolvedAttachment {
  readonly ref: AttachmentRef;
  readonly filePath: string;
  readonly upstream: AttachmentInput;
}

interface PrivateAttachmentsFile {
  schemaVersion: 1;
  records: Record<string, StoredAttachmentRecord>;
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

const VIDEO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
};

const FILE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java-source',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.hpp': 'text/x-c++',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.sh': 'text/x-shellscript',
  '.ps1': 'text/plain',
  '.sql': 'application/sql',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function readHeaderBytes(filePath: string, length = 64): Buffer {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    throw new HttpError(
      400,
      'ATTACHMENT_UNREADABLE',
      'Attachment file cannot be read.',
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

interface SniffedAttachmentType {
  readonly mimeType: string;
  readonly kind: AttachmentRef['kind'];
  readonly ebmlFallback?: boolean;
}

const FTYP_AVIF_BRANDS = new Set(['avif', 'avis']);
const FTYP_HEIC_BRANDS = new Set(['heic', 'heix']);
const FTYP_HEIF_BRANDS = new Set([
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
]);
const FTYP_MP4_VIDEO_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'mp71',
  'avc1',
  'm4v ',
  'm4vh',
  'm4vp',
  'dash',
  '3gp4',
  '3gp5',
  '3gp6',
  '3g2a',
  'f4v ',
  'msnv',
]);

function sniffMimeFromMagic(header: Buffer): SniffedAttachmentType | undefined {
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47
  ) {
    return { mimeType: 'image/png', kind: 'image' };
  }
  if (
    header.length >= 3 &&
    header[0] === 0xff &&
    header[1] === 0xd8 &&
    header[2] === 0xff
  ) {
    return { mimeType: 'image/jpeg', kind: 'image' };
  }
  if (
    (header.length >= 6 &&
      header.subarray(0, 6).toString('ascii') === 'GIF89a') ||
    (header.length >= 6 && header.subarray(0, 6).toString('ascii') === 'GIF87a')
  ) {
    return { mimeType: 'image/gif', kind: 'image' };
  }
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', kind: 'image' };
  }
  if (
    header.length >= 4 &&
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  ) {
    const ascii = header.toString('latin1').toLowerCase();
    if (ascii.includes('matroska')) {
      return { mimeType: 'video/x-matroska', kind: 'video' };
    }
    if (ascii.includes('webm')) {
      return { mimeType: 'video/webm', kind: 'video' };
    }
    return { mimeType: 'video/x-matroska', kind: 'video', ebmlFallback: true };
  }
  if (
    header.length >= 12 &&
    header.subarray(4, 8).toString('ascii') === 'ftyp'
  ) {
    const brand = header.subarray(8, 12).toString('ascii').toLowerCase();
    if (FTYP_AVIF_BRANDS.has(brand)) {
      return { mimeType: 'image/avif', kind: 'image' };
    }
    if (FTYP_HEIC_BRANDS.has(brand)) {
      return { mimeType: 'image/heic', kind: 'image' };
    }
    if (FTYP_HEIF_BRANDS.has(brand)) {
      return { mimeType: 'image/heif', kind: 'image' };
    }
    if (brand === 'qt  ') {
      return { mimeType: 'video/quicktime', kind: 'video' };
    }
    if (FTYP_MP4_VIDEO_BRANDS.has(brand)) {
      return { mimeType: 'video/mp4', kind: 'video' };
    }
    // Unknown ISO BMFF brand (e.g. audio containers like M4A): fall back to extension classification.
    return undefined;
  }
  if (
    header.length >= 5 &&
    header.subarray(0, 5).toString('ascii') === '%PDF-'
  ) {
    return { mimeType: 'application/pdf', kind: 'file' };
  }
  return undefined;
}

function classifyAttachment(filePath: string): {
  mimeType: string;
  kind: AttachmentRef['kind'];
} {
  const ext = path.extname(filePath).toLowerCase();
  const sniffed = sniffMimeFromMagic(readHeaderBytes(filePath, 64));

  // Authoritative magic-byte detection takes priority over misleading file extensions.
  if (sniffed) {
    if (sniffed.ebmlFallback) {
      return {
        mimeType: ext === '.webm' ? 'video/webm' : 'video/x-matroska',
        kind: 'video',
      };
    }
    return { mimeType: sniffed.mimeType, kind: sniffed.kind };
  }

  if (Object.hasOwn(IMAGE_MIME_BY_EXT, ext)) {
    return { mimeType: IMAGE_MIME_BY_EXT[ext], kind: 'image' };
  }
  if (Object.hasOwn(VIDEO_MIME_BY_EXT, ext)) {
    return { mimeType: VIDEO_MIME_BY_EXT[ext], kind: 'video' };
  }
  if (Object.hasOwn(FILE_MIME_BY_EXT, ext)) {
    return { mimeType: FILE_MIME_BY_EXT[ext], kind: 'file' };
  }
  return { mimeType: 'application/octet-stream', kind: 'file' };
}

function normalizeStoredRealPath(filePath: string): string {
  let normalized = path.resolve(filePath);
  if (process.platform === 'win32') {
    if (normalized.startsWith('\\\\?\\UNC\\')) {
      normalized = `\\\\${normalized.slice('\\\\?\\UNC\\'.length)}`;
    } else if (normalized.startsWith('\\\\?\\')) {
      normalized = normalized.slice('\\\\?\\'.length);
    }
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

function sameResolvedPath(
  currentRealPath: string,
  storedRealPath: string,
): boolean {
  // Pure string/case normalization without calling realpathSync on `storedRealPath`,
  // so replacing the registered file with a symlink to another target is always detected.
  return (
    normalizeStoredRealPath(currentRealPath) ===
    normalizeStoredRealPath(storedRealPath)
  );
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      // Best-effort on Windows.
    }
    let lastError: unknown;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        renameSync(tempPath, filePath);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (
          attempt < 5 &&
          (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        ) {
          const until = Date.now() + 20 * attempt;
          while (Date.now() < until) {
            // brief Windows retry
          }
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // ignore
    }
    throw error;
  }
}

function toUpstreamAttachment(
  ref: AttachmentRef,
  filePath: string,
): AttachmentInput {
  return {
    meta: {
      attachmentType: ref.kind,
      fileName: ref.name,
      mimeType: ref.mimeType,
      sizeBytes: ref.sizeBytes,
    },
    local: {
      filePath,
      desktopPath: filePath,
    },
  };
}

/**
 * Core-private registry mapping opaque `AttachmentRef.id` tokens to verified local host paths.
 * Paths stay strictly inside Core private storage (`private-attachments.json`) and never cross
 * back to the Renderer.
 */
export class AttachmentRegistry {
  readonly filePath: string;
  private readonly dataDir: string;
  private readonly records = new Map<string, StoredAttachmentRecord>();

  constructor(dataDir: string) {
    this.dataDir = canonicalizePathWithExistingAncestor(dataDir);
    this.filePath = path.join(this.dataDir, 'private-attachments.json');
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(
        readFileSync(this.filePath, 'utf8'),
      ) as Partial<PrivateAttachmentsFile>;
      if (
        !parsed.records ||
        typeof parsed.records !== 'object' ||
        Array.isArray(parsed.records)
      ) {
        return;
      }
      for (const [id, rec] of Object.entries(parsed.records)) {
        if (
          !rec ||
          typeof rec !== 'object' ||
          typeof rec.filePath !== 'string' ||
          !rec.filePath.trim() ||
          !rec.ref ||
          typeof rec.ref.id !== 'string' ||
          typeof rec.ref.name !== 'string' ||
          typeof rec.ref.mimeType !== 'string' ||
          typeof rec.ref.sizeBytes !== 'number'
        ) {
          continue;
        }
        if (
          rec.ref.kind !== 'image' &&
          rec.ref.kind !== 'video' &&
          rec.ref.kind !== 'file'
        ) {
          continue;
        }
        this.records.set(id, {
          ref: {
            id: rec.ref.id,
            name: rec.ref.name,
            mimeType: rec.ref.mimeType,
            sizeBytes: rec.ref.sizeBytes,
            kind: rec.ref.kind,
          },
          filePath: rec.filePath,
          source: rec.source === 'drop' ? 'drop' : 'picker',
          registeredAt:
            typeof rec.registeredAt === 'string'
              ? rec.registeredAt
              : new Date().toISOString(),
        });
      }
    } catch {
      // Start clean if private-attachments.json is unreadable.
    }
  }

  private persist(): void {
    const file: PrivateAttachmentsFile = {
      schemaVersion: 1,
      records: Object.fromEntries(this.records.entries()),
    };
    writeJsonAtomic(this.filePath, file);
  }

  private validateAndInspectFile(rawPath: string): {
    readonly realPath: string;
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly kind: AttachmentRef['kind'];
  } {
    const canonicalInput = canonicalizePathWithExistingAncestor(rawPath);
    const minimaxHome = canonicalizePathWithExistingAncestor(
      path.join(homedir(), '.minimax'),
    );
    if (isSameOrSubpath(canonicalInput, minimaxHome)) {
      throw new HttpError(
        400,
        'FORBIDDEN_PATH',
        'Registering attachments inside ~/.minimax is not permitted.',
      );
    }
    if (isSameOrSubpath(canonicalInput, this.dataDir)) {
      throw new HttpError(
        400,
        'FORBIDDEN_PATH',
        'Registering attachments inside Core dataDir is not permitted.',
      );
    }

    let realPath: string;
    try {
      realPath = realpathSync(rawPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new HttpError(
          400,
          'ATTACHMENT_NOT_FOUND',
          `Attachment file does not exist.`,
        );
      }
      throw new HttpError(
        400,
        'ATTACHMENT_UNREADABLE',
        `Attachment file cannot be accessed.`,
      );
    }

    if (isSameOrSubpath(realPath, minimaxHome)) {
      throw new HttpError(
        400,
        'FORBIDDEN_PATH',
        'Registering attachments inside ~/.minimax is not permitted.',
      );
    }
    if (isSameOrSubpath(realPath, this.dataDir)) {
      throw new HttpError(
        400,
        'FORBIDDEN_PATH',
        'Registering attachments inside Core dataDir is not permitted.',
      );
    }

    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(realPath);
    } catch {
      throw new HttpError(
        400,
        'ATTACHMENT_UNREADABLE',
        'Attachment file metadata could not be read.',
      );
    }
    if (stat.isDirectory()) {
      throw new HttpError(
        400,
        'ATTACHMENT_IS_DIRECTORY',
        'Directories cannot be registered as attachments; authorize them via folder grants instead.',
      );
    }
    if (!stat.isFile()) {
      throw new HttpError(
        400,
        'ATTACHMENT_NOT_A_FILE',
        'Attachment must be a regular file.',
      );
    }

    try {
      accessSync(realPath, fsConstants.R_OK);
    } catch {
      throw new HttpError(
        400,
        'ATTACHMENT_UNREADABLE',
        'Attachment file is not readable.',
      );
    }

    const { mimeType, kind } = classifyAttachment(realPath);
    const maxBytes =
      kind === 'video'
        ? MAX_VIDEO_ATTACHMENT_BYTES
        : MAX_STANDARD_ATTACHMENT_BYTES;
    if (stat.size > maxBytes) {
      throw new HttpError(
        413,
        'ATTACHMENT_TOO_LARGE',
        `Attachment exceeds maximum allowed size (${maxBytes} bytes).`,
      );
    }

    const name = path.basename(realPath) || 'attachment';
    return {
      realPath,
      name,
      mimeType,
      sizeBytes: stat.size,
      kind,
    };
  }

  register(input: RegisterAttachmentsInput): readonly AttachmentRef[] {
    if (input.paths.length > MAX_ATTACHMENT_COUNT) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        `Cannot register more than ${MAX_ATTACHMENT_COUNT} attachments at once.`,
      );
    }
    const now = new Date().toISOString();
    const refs: AttachmentRef[] = [];
    const staged: StoredAttachmentRecord[] = [];

    for (const rawPath of input.paths) {
      const inspected = this.validateAndInspectFile(rawPath);
      const ref: AttachmentRef = {
        id: `att-${randomUUID().slice(0, 12)}`,
        name: inspected.name,
        mimeType: inspected.mimeType,
        sizeBytes: inspected.sizeBytes,
        kind: inspected.kind,
      };
      staged.push({
        ref,
        filePath: inspected.realPath,
        source: input.source,
        registeredAt: now,
      });
      refs.push(ref);
    }

    for (const rec of staged) {
      this.records.set(rec.ref.id, rec);
    }
    if (staged.length > 0) {
      this.persist();
    }
    return refs;
  }

  private revalidateRegisteredRecord(
    record: StoredAttachmentRecord,
  ): ResolvedAttachment {
    const inspected = this.validateAndInspectFile(record.filePath);
    if (!sameResolvedPath(inspected.realPath, record.filePath)) {
      throw new HttpError(
        400,
        'ATTACHMENT_CHANGED',
        'Attachment target changed on disk since registration; please re-select the file.',
      );
    }
    const authoritativeRef: AttachmentRef = {
      id: record.ref.id,
      name: inspected.name,
      mimeType: inspected.mimeType,
      sizeBytes: inspected.sizeBytes,
      kind: inspected.kind,
    };
    return {
      ref: authoritativeRef,
      filePath: inspected.realPath,
      upstream: toUpstreamAttachment(authoritativeRef, inspected.realPath),
    };
  }

  /**
   * Resolves owned attachment IDs strictly from Core's private registry and revalidates them on disk.
   * Client-supplied metadata (name/mimeType/sizeBytes/kind) is ignored in favor of authoritative Core values.
   */
  resolveOwned(refs: readonly AttachmentRef[]): readonly ResolvedAttachment[] {
    const resolved: ResolvedAttachment[] = [];
    for (const clientRef of refs) {
      const record = this.records.get(clientRef.id);
      if (!record) {
        throw new HttpError(
          400,
          'ATTACHMENT_NOT_REGISTERED',
          `Attachment "${clientRef.id}" is not registered by Core.`,
        );
      }
      resolved.push(this.revalidateRegisteredRecord(record));
    }
    return resolved;
  }

  /**
   * Best-effort resolution for legacy `/v1/wish` & `/v1/miniapps/:id/chat` calls:
   * registered IDs are revalidated and promoted into native upstream `AttachmentInput`s.
   */
  tryResolveLegacy(
    attachments: readonly Attachment[],
  ): readonly ResolvedAttachment[] {
    const resolved: ResolvedAttachment[] = [];
    for (const item of attachments) {
      const record = this.records.get(item.id);
      if (!record) continue;
      resolved.push(this.revalidateRegisteredRecord(record));
    }
    return resolved;
  }

  /** Core-internal lookup for verification tests; never expose to Renderer. */
  getRegisteredFilePath(attachmentId: string): string | undefined {
    return this.records.get(attachmentId)?.filePath;
  }
}
