import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  CliArtifactPage,
  CliArtifactQuery,
} from '@mavis/local-runtime-v2/cli-service';
import type {
  ArtifactFileStatus,
  ArtifactKind,
  ArtifactOpenMode,
  ArtifactRef,
  ArtifactRole,
  AttachmentRef,
  LibraryItem,
  MiniApp,
  Source,
} from '@tiny-bunny/shared-contract';

import {
  canonicalizeExistingRealPath,
  canonicalizeExistingRealPathAsync,
  stripWindowsExtendedPrefix,
} from '../data-dir.js';
import { HttpError } from './validation.js';

const ARTIFACT_PAGE_LIMIT = 200;
const MAX_ARTIFACT_PAGES = 50;
export const ARTIFACT_BOUNDARY_BATCH_CONCURRENCY = 24;

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

export interface ArtifactCatalogCliService {
  listArtifacts?(query?: CliArtifactQuery): Promise<CliArtifactPage>;
}

/**
 * Extended view of an upstream `CliArtifact` row returned by `SessionArtifactsService.list()`.
 * Upstream `artifactView` returns `fileStatus`, `artifactRole`, `artifactRoleSource`, `sessionArchived`,
 * and `origin` alongside the narrowed `CliArtifact` interface.
 */
interface RuntimeArtifactRow {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly extension: string;
  readonly category: string;
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly workspaceDir: string;
  readonly deliveredAtMs: number;
  readonly spaceId?: string;
  readonly fileStatus?: string;
  readonly artifactRole?: string;
  readonly sessionArchived?: boolean;
  readonly origin?: string;
}

export interface CoreArtifactRecord {
  readonly item: LibraryItem;
  /** Core-private host path (NEVER sent to Renderer). Undefined for links. */
  readonly resolvedHostPath?: string;
  /** Originating workspace root for re-validating boundary on open. */
  readonly workspaceDir?: string;
  /** Originating MiniApp ID if produced by a MiniApp session (retained across unavailable -> available transitions). */
  readonly originAppId?: string;
  /** Originating session title for cleanly rebuilding summary on status recovery. */
  readonly sessionTitle?: string;
  /** Preserves upstream `unavailable` flag so local revalidation does not bypass upstream denial. */
  readonly upstreamUnavailable?: boolean;
}

export interface SyncArtifactCatalogInput {
  readonly cliService: ArtifactCatalogCliService;
  readonly spaceNamesById: ReadonlyMap<string, string>;
  readonly childToTaskId: ReadonlyMap<string, string>;
  readonly knownTaskSessionIds: ReadonlySet<string>;
  readonly miniAppSessionToAppId: ReadonlyMap<string, string>;
  readonly miniapps: readonly MiniApp[];
  readonly authorizedFolderPaths: readonly string[];
  /** Verified symlink alias -> canonical pinned target root (e.g. symlinked defaultWorkspaceDir). */
  readonly workspaceAliases?: ReadonlyMap<string, string>;
  readonly existingLibraryById?: ReadonlyMap<string, LibraryItem>;
  /** Optional continuation cursor from a previous capped sync so >50-page catalogs can finish across syncs. */
  readonly startCursor?: string;
  readonly maxPages?: number;
}

export interface SyncArtifactCatalogResult {
  readonly supported: boolean;
  readonly incomplete: boolean;
  readonly resumedFromCursor: boolean;
  readonly nextCursor?: string;
  readonly indexing: boolean;
  readonly indexErrorCount: number;
  readonly records: readonly CoreArtifactRecord[];
  readonly items: readonly LibraryItem[];
  readonly artifactsByTaskId: ReadonlyMap<string, readonly ArtifactRef[]>;
  readonly recordsById: ReadonlyMap<string, CoreArtifactRecord>;
  readonly unsupportedReason?: string;
}

export type AuthorizedArtifactOpenResult =
  | {
      readonly mode: 'miniapp';
      readonly artifactId: string;
      readonly appId: string;
      readonly title: string;
      readonly kind?: ArtifactKind;
      readonly spaceId?: string;
      readonly spaceName?: string;
      /** Opaque Core-registered attachment reference bound to the exact verified file (never a raw host path). */
      readonly attachment?: AttachmentRef;
    }
  | {
      readonly mode: 'link';
      readonly artifactId: string;
      readonly url: string;
      readonly title: string;
    }
  | {
      readonly mode: 'system';
      readonly artifactId: string;
      readonly title: string;
      readonly authorized: true;
      /** Populated ONLY for trusted Electron Main system-open execution; NEVER sent to Renderer. */
      readonly hostPath?: string;
    };

function isHttpLink(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isDangerousUriScheme(raw: string): boolean {
  return /^(javascript|data|vbscript|file|blob):/iu.test(raw.trim());
}

function normalizeCanonicalPath(inputPath: string): string {
  const resolved = path.resolve(stripWindowsExtendedPrefix(inputPath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  if (
    !rootDir ||
    !path.isAbsolute(rootDir) ||
    !candidatePath ||
    !path.isAbsolute(candidatePath)
  ) {
    return false;
  }
  const normalizedRoot = normalizeCanonicalPath(rootDir);
  const normalizedCandidate = normalizeCanonicalPath(candidatePath);
  const rel = path.relative(normalizedRoot, normalizedCandidate);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function rewriteAliasedCandidatePath(
  candidatePath: string,
  aliasRoot: string,
  resolvedAliasRoot: string,
  pinnedTarget: string,
): string | undefined {
  if (!isPathInsideRoot(candidatePath, aliasRoot)) return undefined;
  const rel = path.relative(resolvedAliasRoot, path.resolve(candidatePath));
  if (
    rel &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  ) {
    return path.resolve(pinnedTarget, rel);
  }
  return undefined;
}

function resolveBoundaryCandidatePath(
  rawFilePath: string,
  workspaceDir: string | undefined,
):
  | { readonly ok: true; readonly rawCandidate: string }
  | { readonly ok: false; readonly result: LocalFileBoundaryResult } {
  const trimmed = rawFilePath.trim();
  if (!trimmed || isDangerousUriScheme(trimmed)) {
    return {
      ok: false,
      result: {
        fileStatus: 'unavailable',
        unavailableReason: '交付物路径无效或协议不受支持。',
      },
    };
  }

  if (path.isAbsolute(rawFilePath)) {
    return { ok: true, rawCandidate: path.resolve(rawFilePath) };
  }
  if (path.isAbsolute(trimmed)) {
    return { ok: true, rawCandidate: path.resolve(trimmed) };
  }
  if (workspaceDir && path.isAbsolute(workspaceDir)) {
    return { ok: true, rawCandidate: path.resolve(workspaceDir, rawFilePath) };
  }
  return {
    ok: false,
    result: {
      fileStatus: 'unavailable',
      unavailableReason: '缺少有效工作区上下文，无法校验文件路径。',
    },
  };
}

function classifyBoundaryFsError(
  error: unknown,
  candidate: string,
): LocalFileBoundaryResult {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return {
      fileStatus: 'missing',
      resolvedPath: candidate,
      candidatePath: candidate,
      unavailableReason: '文件已移动、重命名或删除。',
    };
  }
  return {
    fileStatus: 'unavailable',
    candidatePath: candidate,
    unavailableReason: '文件当前无法读取或缺少访问权限。',
  };
}

function resolveAliasedCandidate(
  candidatePath: string,
  workspaceAliases?: ReadonlyMap<string, string>,
): string {
  if (!workspaceAliases || workspaceAliases.size === 0) return candidatePath;
  for (const [aliasRoot, pinnedTarget] of workspaceAliases.entries()) {
    if (!isPathInsideRoot(candidatePath, aliasRoot)) continue;
    try {
      // Only rewrite when the alias root STILL resolves to the exact startup-pinned canonical target.
      if (
        normalizeCanonicalPath(canonicalizeExistingRealPath(aliasRoot)) !==
        normalizeCanonicalPath(pinnedTarget)
      ) {
        continue;
      }
      const rewritten = rewriteAliasedCandidatePath(
        candidatePath,
        aliasRoot,
        path.resolve(aliasRoot),
        pinnedTarget,
      );
      if (rewritten) {
        return rewritten;
      }
    } catch {}
  }
  return candidatePath;
}

export interface LocalFileBoundaryResult {
  readonly fileStatus: ArtifactFileStatus;
  readonly resolvedPath?: string;
  /** Core-private lexical candidate path retained even when unavailable so later folder re-grants can restore it. */
  readonly candidatePath?: string;
  readonly unavailableReason?: string;
}

interface PreparedWorkspaceAlias {
  readonly aliasRoot: string;
  readonly resolvedAliasRoot: string;
  readonly pinnedTarget: string;
}

export interface PreparedArtifactBoundaryRoots {
  readonly lexicalRoots: readonly string[];
  readonly pinnedRealRoots: readonly string[];
  readonly verifiedAliases: readonly PreparedWorkspaceAlias[];
}

export async function prepareArtifactBoundaryRoots(
  authorizedFolderPaths: readonly string[],
  workspaceAliases?: ReadonlyMap<string, string>,
): Promise<PreparedArtifactBoundaryRoots> {
  const lexicalRoots: string[] = [];
  const uniqueNormalizedRoots = new Map<string, string>();
  for (const folder of authorizedFolderPaths) {
    if (folder && path.isAbsolute(folder)) {
      lexicalRoots.push(folder);
      const pinnedRoot = normalizeCanonicalPath(folder);
      if (!uniqueNormalizedRoots.has(pinnedRoot)) {
        uniqueNormalizedRoots.set(pinnedRoot, folder);
      }
    }
  }

  const pinnedEntries = await Promise.all(
    Array.from(uniqueNormalizedRoots.entries()).map(
      async ([pinnedRoot, rawFolder]): Promise<string | undefined> => {
        try {
          const currentRealRoot = normalizeCanonicalPath(
            await canonicalizeExistingRealPathAsync(rawFolder),
          );
          return currentRealRoot === pinnedRoot ? pinnedRoot : undefined;
        } catch {
          return undefined;
        }
      },
    ),
  );
  const pinnedRealRoots: string[] = [];
  for (const pinned of pinnedEntries) {
    if (pinned) {
      pinnedRealRoots.push(pinned);
    }
  }

  const verifiedAliases: PreparedWorkspaceAlias[] = [];
  if (workspaceAliases && workspaceAliases.size > 0) {
    const aliasResults = await Promise.all(
      Array.from(workspaceAliases.entries()).map(
        async ([aliasRoot, pinnedTarget]): Promise<
          PreparedWorkspaceAlias | undefined
        > => {
          try {
            // Only rewrite when the alias root STILL resolves to the exact startup-pinned canonical target.
            if (
              normalizeCanonicalPath(
                await canonicalizeExistingRealPathAsync(aliasRoot),
              ) !== normalizeCanonicalPath(pinnedTarget)
            ) {
              return undefined;
            }
            return {
              aliasRoot,
              resolvedAliasRoot: path.resolve(aliasRoot),
              pinnedTarget,
            };
          } catch {
            return undefined;
          }
        },
      ),
    );
    for (const entry of aliasResults) {
      if (entry) {
        verifiedAliases.push(entry);
      }
    }
  }

  return {
    lexicalRoots,
    pinnedRealRoots,
    verifiedAliases,
  };
}

function resolveAliasedCandidatePrepared(
  candidatePath: string,
  verifiedAliases: readonly PreparedWorkspaceAlias[],
): string {
  if (verifiedAliases.length === 0) return candidatePath;
  for (const entry of verifiedAliases) {
    const rewritten = rewriteAliasedCandidatePath(
      candidatePath,
      entry.aliasRoot,
      entry.resolvedAliasRoot,
      entry.pinnedTarget,
    );
    if (rewritten) {
      return rewritten;
    }
  }
  return candidatePath;
}

export async function verifyLocalFileBoundaryAsync(
  rawFilePath: string,
  workspaceDir: string | undefined,
  authorizedFolderPaths: readonly string[],
  workspaceAliases?: ReadonlyMap<string, string>,
  preparedRoots?: PreparedArtifactBoundaryRoots,
): Promise<LocalFileBoundaryResult> {
  const resolvedCandidate = resolveBoundaryCandidatePath(
    rawFilePath,
    workspaceDir,
  );
  if (!resolvedCandidate.ok) {
    return resolvedCandidate.result;
  }

  const roots =
    preparedRoots ??
    (await prepareArtifactBoundaryRoots(
      authorizedFolderPaths,
      workspaceAliases,
    ));

  const candidate = resolveAliasedCandidatePrepared(
    resolvedCandidate.rawCandidate,
    roots.verifiedAliases,
  );

  // `workspaceDir` is only used above to resolve relative paths; authorization roots MUST come
  // strictly from Core's active authorized folder set so revoked/untrusted directories cannot bypass.
  const withinLexicalBoundary = roots.lexicalRoots.some((root) =>
    isPathInsideRoot(candidate, root),
  );
  if (!withinLexicalBoundary) {
    return {
      fileStatus: 'unavailable',
      candidatePath: candidate,
      unavailableReason: '文件位于未授权目录之外，已拒绝访问。',
    };
  }

  try {
    const realFile = await canonicalizeExistingRealPathAsync(candidate);
    // Pin each authorized root to its fixed canonical path; reject roots that were swapped to
    // symlinks pointing elsewhere so redirecting an authorized directory cannot bypass boundary.
    const realAllowed = roots.pinnedRealRoots.some((pinnedRoot) =>
      isPathInsideRoot(realFile, pinnedRoot),
    );
    if (!realAllowed) {
      return {
        fileStatus: 'unavailable',
        candidatePath: candidate,
        unavailableReason: '文件符号链接指向未授权目录之外，已拒绝访问。',
      };
    }
    const st = await stat(realFile);
    if (!st.isFile()) {
      return {
        fileStatus: 'unavailable',
        candidatePath: candidate,
        unavailableReason: '目标路径不是常规文件。',
      };
    }
    try {
      await access(realFile, fsConstants.R_OK);
    } catch {
      return {
        fileStatus: 'unavailable',
        candidatePath: candidate,
        unavailableReason: '当前进程缺少读取该文件的权限，已拒绝访问。',
      };
    }
    return {
      fileStatus: 'available',
      resolvedPath: realFile,
      candidatePath: candidate,
    };
  } catch (error) {
    return classifyBoundaryFsError(error, candidate);
  }
}

export function verifyLocalFileBoundary(
  rawFilePath: string,
  workspaceDir: string | undefined,
  authorizedFolderPaths: readonly string[],
  workspaceAliases?: ReadonlyMap<string, string>,
): LocalFileBoundaryResult {
  const resolvedCandidate = resolveBoundaryCandidatePath(
    rawFilePath,
    workspaceDir,
  );
  if (!resolvedCandidate.ok) {
    return resolvedCandidate.result;
  }

  const candidate = resolveAliasedCandidate(
    resolvedCandidate.rawCandidate,
    workspaceAliases,
  );

  // `workspaceDir` is only used above to resolve relative paths; authorization roots MUST come
  // strictly from Core's active authorized folder set so revoked/untrusted directories cannot bypass.
  const allowedRoots: string[] = [];
  for (const folder of authorizedFolderPaths) {
    if (folder && path.isAbsolute(folder)) {
      allowedRoots.push(folder);
    }
  }

  const withinLexicalBoundary = allowedRoots.some((root) =>
    isPathInsideRoot(candidate, root),
  );
  if (!withinLexicalBoundary) {
    return {
      fileStatus: 'unavailable',
      candidatePath: candidate,
      unavailableReason: '文件位于未授权目录之外，已拒绝访问。',
    };
  }

  try {
    const realFile = canonicalizeExistingRealPath(candidate);
    // Pin each authorized root to its fixed canonical path; reject roots that were swapped to
    // symlinks pointing elsewhere so redirecting an authorized directory cannot bypass boundary.
    const realAllowed = allowedRoots.some((root) => {
      try {
        const pinnedRoot = normalizeCanonicalPath(root);
        const currentRealRoot = normalizeCanonicalPath(
          canonicalizeExistingRealPath(root),
        );
        if (currentRealRoot !== pinnedRoot) {
          return false;
        }
        return isPathInsideRoot(realFile, pinnedRoot);
      } catch {
        return false;
      }
    });
    if (!realAllowed) {
      return {
        fileStatus: 'unavailable',
        candidatePath: candidate,
        unavailableReason: '文件符号链接指向未授权目录之外，已拒绝访问。',
      };
    }
    const st = statSync(realFile);
    if (!st.isFile()) {
      return {
        fileStatus: 'unavailable',
        candidatePath: candidate,
        unavailableReason: '目标路径不是常规文件。',
      };
    }
    try {
      accessSync(realFile, fsConstants.R_OK);
    } catch {
      return {
        fileStatus: 'unavailable',
        candidatePath: candidate,
        unavailableReason: '当前进程缺少读取该文件的权限，已拒绝访问。',
      };
    }
    return {
      fileStatus: 'available',
      resolvedPath: realFile,
      candidatePath: candidate,
    };
  } catch (error) {
    return classifyBoundaryFsError(error, candidate);
  }
}

function classifyArtifactKind(
  category: string,
  extension: string,
  rawPath: string,
): ArtifactKind {
  if (category === 'link' || isHttpLink(rawPath)) return 'link';
  const ext = extension.trim().toLowerCase().replace(/^\./u, '');
  const cat = category.trim().toLowerCase();
  if (
    cat === 'image' ||
    ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(ext)
  ) {
    return 'image';
  }
  if (
    cat === 'table' ||
    cat === 'spreadsheet' ||
    ['csv', 'tsv', 'xlsx', 'xls', 'ods'].includes(ext)
  ) {
    return 'table';
  }
  if (
    cat === 'document' ||
    cat === 'doc' ||
    cat === 'markdown' ||
    [
      'md',
      'markdown',
      'txt',
      'pdf',
      'docx',
      'doc',
      'rtf',
      'html',
      'htm',
    ].includes(ext)
  ) {
    return 'document';
  }
  return 'file';
}

export function matchMiniAppForArtifact(
  kind: ArtifactKind,
  extension: string,
  originAppId: string | undefined,
  miniapps: readonly MiniApp[],
): string | undefined {
  if (originAppId && miniapps.some((app) => app.id === originAppId)) {
    return originAppId;
  }
  if (kind === 'link') return undefined;
  const ext = extension.trim().toLowerCase().replace(/^\./u, '');

  for (const app of miniapps) {
    const hay = `${app.id} ${app.category} ${app.purpose}`.toLowerCase();
    if (
      kind === 'table' &&
      /(table|sheet|csv|excel|budget|spreadsheet|data)/u.test(hay)
    ) {
      return app.id;
    }
    if (
      kind === 'image' &&
      /(image|poster|design|canvas|draw|photo|media)/u.test(hay)
    ) {
      return app.id;
    }
    if (
      (kind === 'document' || ext === 'md' || ext === 'html') &&
      /(doc|document|note|markdown|editor|writer|slide|report)/u.test(hay)
    ) {
      return app.id;
    }
  }
  return undefined;
}

export function buildArtifactSummary(input: {
  readonly kind: ArtifactKind;
  readonly role: ArtifactRole;
  readonly fileStatus: ArtifactFileStatus;
  readonly sessionTitle?: string;
  readonly spaceName?: string;
}): string {
  const summaryParts: string[] = [];
  if (input.role === 'evidence') summaryParts.push('验证证据');
  if (input.sessionTitle?.trim())
    summaryParts.push(`来自 ${input.sessionTitle.trim()}`);
  if (input.spaceName?.trim()) summaryParts.push(input.spaceName.trim());
  if (input.fileStatus === 'missing') summaryParts.push('文件已失效');
  else if (input.fileStatus === 'unavailable') summaryParts.push('不可访问');
  return (
    summaryParts.join(' · ') ||
    (input.kind === 'link' ? '在线链接' : '已核验交付物')
  );
}

export function stripArtifactStatusSuffix(summary: string): string {
  return summary
    .split(' · ')
    .map((part) => part.trim())
    .filter(
      (part) => part.length > 0 && part !== '文件已失效' && part !== '不可访问',
    )
    .join(' · ');
}

export function isLibraryItemEqual(a: LibraryItem, b: LibraryItem): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.kind === b.kind &&
    a.summary === b.summary &&
    a.createdAt === b.createdAt &&
    a.appId === b.appId &&
    a.role === b.role &&
    a.fileStatus === b.fileStatus &&
    a.spaceId === b.spaceId &&
    a.spaceName === b.spaceName &&
    a.sessionId === b.sessionId &&
    a.taskId === b.taskId &&
    a.url === b.url &&
    a.extension === b.extension &&
    a.openable === b.openable &&
    a.unavailableReason === b.unavailableReason &&
    JSON.stringify(a.source) === JSON.stringify(b.source)
  );
}

export function toArtifactRef(item: LibraryItem): ArtifactRef {
  return {
    id: item.id,
    title: item.title,
    kind: item.kind,
    ...(item.role ? { role: item.role } : {}),
    ...(item.fileStatus ? { fileStatus: item.fileStatus } : {}),
    ...(item.spaceId ? { spaceId: item.spaceId } : {}),
    ...(item.sessionId ? { sessionId: item.sessionId } : {}),
    ...(item.appId ? { appId: item.appId } : {}),
  };
}

/**
 * Syncs native delivered files and links from upstream `cliService.listArtifacts` (paginated)
 * into unified `LibraryItem` entries and per-task `ArtifactRef[]` lists with strict file/boundary
 * verification, Space scoping, and deduplication.
 */
export async function syncArtifactCatalogFromRuntime(
  input: SyncArtifactCatalogInput,
): Promise<SyncArtifactCatalogResult> {
  const { cliService } = input;
  if (typeof cliService.listArtifacts !== 'function') {
    return {
      supported: false,
      incomplete: false,
      resumedFromCursor: false,
      indexing: false,
      indexErrorCount: 0,
      records: [],
      items: [],
      artifactsByTaskId: new Map(),
      recordsById: new Map(),
      unsupportedReason: 'Runtime does not expose native artifact catalog.',
    };
  }

  const maxPages =
    typeof input.maxPages === 'number' &&
    Number.isFinite(input.maxPages) &&
    input.maxPages >= 1
      ? Math.floor(input.maxPages)
      : MAX_ARTIFACT_PAGES;
  const startCursor = input.startCursor?.trim() || undefined;
  const resumedFromCursor = Boolean(startCursor);
  const rawRows: RuntimeArtifactRow[] = [];
  const spaceNames = new Map<string, string>(input.spaceNamesById);
  const seenCursors = new Set<string>(startCursor ? [startCursor] : []);
  let cursor: string | undefined = startCursor;
  let nextResumeCursor: string | undefined;
  let indexing = false;
  let indexErrorCount = 0;
  let incomplete = false;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    let page: CliArtifactPage;
    try {
      page = await cliService.listArtifacts({
        limit: ARTIFACT_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
    } catch {
      if (pageIndex === 0 && !resumedFromCursor) {
        return {
          supported: false,
          incomplete: true,
          resumedFromCursor: false,
          indexing: false,
          indexErrorCount: 1,
          records: [],
          items: [],
          artifactsByTaskId: new Map(),
          recordsById: new Map(),
          unsupportedReason: 'Native artifact catalog query failed.',
        };
      }
      incomplete = true;
      indexErrorCount += 1;
      nextResumeCursor = undefined;
      break;
    }

    if (page.indexing) indexing = true;
    indexErrorCount = Math.max(indexErrorCount, page.indexErrorCount ?? 0);
    for (const space of page.spaces ?? []) {
      if (
        space.id?.trim() &&
        space.name?.trim() &&
        !spaceNames.has(space.id.trim())
      ) {
        spaceNames.set(space.id.trim(), space.name.trim());
      }
    }
    for (const row of page.artifacts ?? []) {
      rawRows.push(row as unknown as RuntimeArtifactRow);
    }

    const nextCursor =
      typeof page.nextCursor === 'string' ? page.nextCursor.trim() : '';
    if (!page.hasMore) {
      nextResumeCursor = undefined;
      break;
    }
    if (!nextCursor || seenCursors.has(nextCursor)) {
      incomplete = true;
      nextResumeCursor = undefined;
      break;
    }
    if (pageIndex === maxPages - 1) {
      incomplete = true;
      nextResumeCursor = nextCursor;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  const dedupeKeys = new Set<string>();
  const records: CoreArtifactRecord[] = [];
  const recordsById = new Map<string, CoreArtifactRecord>();
  const artifactsByTaskId = new Map<string, ArtifactRef[]>();

  const preparedRoots = await prepareArtifactBoundaryRoots(
    input.authorizedFolderPaths,
    input.workspaceAliases,
  );

  for (
    let chunkStart = 0;
    chunkStart < rawRows.length;
    chunkStart += ARTIFACT_BOUNDARY_BATCH_CONCURRENCY
  ) {
    const chunk = rawRows.slice(
      chunkStart,
      chunkStart + ARTIFACT_BOUNDARY_BATCH_CONCURRENCY,
    );
    const chunkVerified = await Promise.all(
      chunk.map(async (row): Promise<LocalFileBoundaryResult | undefined> => {
        const id = row.id?.trim();
        const rawPath = row.path?.trim() ?? '';
        if (!id || !rawPath) return undefined;
        const kind = classifyArtifactKind(
          row.category ?? '',
          row.extension ?? '',
          rawPath,
        );
        if (kind === 'link') return undefined;
        return verifyLocalFileBoundaryAsync(
          row.path,
          row.workspaceDir?.trim() || undefined,
          input.authorizedFolderPaths,
          input.workspaceAliases,
          preparedRoots,
        );
      }),
    );

    for (let i = 0; i < chunk.length; i += 1) {
      const row = chunk[i];
      if (!row) continue;
      const id = row.id?.trim();
      const rawPath = row.path?.trim() ?? '';
      const sessionId = row.sessionId?.trim() ?? '';
      if (!id || !rawPath) continue;

      // Resolve originating Space & Task / MiniApp attribution strictly via native IDs.
      const spaceId = row.spaceId?.trim() || undefined;
      const spaceName = spaceId ? spaceNames.get(spaceId) : undefined;
      const originAppId = sessionId
        ? input.miniAppSessionToAppId.get(sessionId)
        : undefined;
      const mappedTaskId = sessionId
        ? (input.childToTaskId.get(sessionId) ??
          (input.knownTaskSessionIds.has(sessionId) ? sessionId : undefined))
        : undefined;

      const kind = classifyArtifactKind(
        row.category ?? '',
        row.extension ?? '',
        rawPath,
      );
      const role: ArtifactRole =
        row.artifactRole === 'evidence' ? 'evidence' : 'deliverable';
      const extension = (row.extension ?? '')
        .trim()
        .toLowerCase()
        .replace(/^\./u, '');

      let fileStatus: ArtifactFileStatus;
      let openable: ArtifactOpenMode;
      let unavailableReason: string | undefined;
      let resolvedHostPath: string | undefined;
      let upstreamUnavailable = false;
      let url: string | undefined;
      let dedupeTarget: string;
      let matchedAppId: string | undefined;

      if (kind === 'link') {
        if (isHttpLink(rawPath)) {
          url = rawPath;
          fileStatus = 'available';
          openable = 'link';
          dedupeTarget = rawPath;
        } else {
          fileStatus = 'unavailable';
          openable = 'unavailable';
          unavailableReason = '链接协议不受支持。';
          dedupeTarget = rawPath;
        }
      } else {
        // Respect upstream missing/unavailable status AND verify realpath + boundary locally.
        const upstreamStatus = row.fileStatus;
        const verified =
          chunkVerified[i] ??
          (await verifyLocalFileBoundaryAsync(
            row.path,
            row.workspaceDir?.trim() || undefined,
            input.authorizedFolderPaths,
            input.workspaceAliases,
            preparedRoots,
          ));
        if (upstreamStatus === 'missing') {
          fileStatus = 'missing';
          resolvedHostPath = verified.resolvedPath ?? verified.candidatePath;
          unavailableReason = '文件已移动、重命名或删除。';
        } else if (
          upstreamStatus === 'unavailable' &&
          verified.fileStatus === 'available'
        ) {
          fileStatus = 'unavailable';
          upstreamUnavailable = true;
          resolvedHostPath = verified.resolvedPath ?? verified.candidatePath;
          unavailableReason = '文件位于工作区权限边界之外，无法访问。';
        } else {
          fileStatus = verified.fileStatus;
          // Retain Core-private candidate path even when unavailable (e.g. after folder revoke)
          // so subsequent folder re-grant can revalidate and restore availability immediately.
          resolvedHostPath = verified.resolvedPath ?? verified.candidatePath;
          unavailableReason = verified.unavailableReason;
        }

        matchedAppId =
          fileStatus === 'available'
            ? matchMiniAppForArtifact(
                kind,
                extension,
                originAppId,
                input.miniapps,
              )
            : originAppId;
        openable =
          fileStatus !== 'available'
            ? 'unavailable'
            : matchedAppId
              ? 'miniapp'
              : 'system';
        dedupeTarget = resolvedHostPath
          ? normalizeCanonicalPath(resolvedHostPath)
          : normalizeCanonicalPath(rawPath);
      }

      // Deduplicate within the same Space + Task/Session so repeated declarations never duplicate,
      // while keeping distinct Spaces isolated even for identical filenames.
      const dedupeKey = `${spaceId ?? ''}|${mappedTaskId ?? sessionId}|${role}|${dedupeTarget}`;
      if (dedupeKeys.has(dedupeKey) || recordsById.has(id)) {
        continue;
      }
      dedupeKeys.add(dedupeKey);

      const source: Source = originAppId
        ? { kind: 'miniapp', appId: originAppId }
        : mappedTaskId
          ? { kind: 'worker', taskId: mappedTaskId }
          : { kind: 'bunny' };

      const title =
        row.name?.trim() ||
        (kind === 'link' ? rawPath : path.basename(rawPath)) ||
        id;
      const sessionTitle = row.sessionTitle?.trim() || undefined;
      const summary = buildArtifactSummary({
        kind,
        role,
        fileStatus,
        ...(sessionTitle ? { sessionTitle } : {}),
        ...(spaceName ? { spaceName } : {}),
      });

      const existingItem = input.existingLibraryById?.get(id);
      const createdAt =
        typeof row.deliveredAtMs === 'number' &&
        Number.isFinite(row.deliveredAtMs) &&
        row.deliveredAtMs > 0
          ? new Date(row.deliveredAtMs).toISOString()
          : (existingItem?.createdAt ?? '1970-01-01T00:00:00.000Z');

      const item: LibraryItem = {
        id,
        title,
        kind,
        source,
        summary,
        createdAt,
        ...(matchedAppId ? { appId: matchedAppId } : {}),
        role,
        fileStatus,
        ...(spaceId ? { spaceId } : {}),
        ...(spaceName ? { spaceName } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(mappedTaskId ? { taskId: mappedTaskId } : {}),
        ...(url ? { url } : {}),
        ...(extension ? { extension } : {}),
        openable,
        ...(unavailableReason ? { unavailableReason } : {}),
      };

      const record: CoreArtifactRecord = {
        item,
        ...(resolvedHostPath ? { resolvedHostPath } : {}),
        ...(row.workspaceDir?.trim()
          ? { workspaceDir: row.workspaceDir.trim() }
          : {}),
        ...(originAppId ? { originAppId } : {}),
        ...(sessionTitle ? { sessionTitle } : {}),
        ...(upstreamUnavailable ? { upstreamUnavailable: true } : {}),
      };
      records.push(record);
      recordsById.set(id, record);

      if (mappedTaskId) {
        const taskList = artifactsByTaskId.get(mappedTaskId) ?? [];
        taskList.push(toArtifactRef(item));
        artifactsByTaskId.set(mappedTaskId, taskList);
      }
    }

    if (chunkStart + ARTIFACT_BOUNDARY_BATCH_CONCURRENCY < rawRows.length) {
      await yieldToEventLoop();
    }
  }

  return {
    supported: true,
    incomplete,
    resumedFromCursor,
    ...(nextResumeCursor ? { nextCursor: nextResumeCursor } : {}),
    indexing,
    indexErrorCount,
    records,
    items: records.map((r) => r.item),
    artifactsByTaskId,
    recordsById,
  };
}

/**
 * Validates and builds a real MiniApp deliverable for insertion into the shared Library drawer.
 * Rejects invalid/missing/unauthorized local paths or dangerous URL schemes instead of fabricating items.
 */
export function buildVerifiedMiniAppArtifact(input: {
  readonly id: string;
  readonly appId: string;
  readonly title: string;
  readonly summary?: string;
  readonly pathOrUrl: string;
  readonly workspaceDir?: string;
  readonly sessionId?: string;
  readonly spaceId?: string;
  readonly spaceName?: string;
  readonly role?: ArtifactRole;
  readonly authorizedFolderPaths: readonly string[];
  readonly workspaceAliases?: ReadonlyMap<string, string>;
}): CoreArtifactRecord {
  const id = input.id.trim();
  const title = input.title.trim();
  const raw = input.pathOrUrl.trim();
  if (!id || !title || !raw) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      'Artifact id, title, and pathOrUrl are required.',
    );
  }

  const role: ArtifactRole =
    input.role === 'evidence' ? 'evidence' : 'deliverable';
  if (isHttpLink(raw)) {
    const item: LibraryItem = {
      id,
      title,
      kind: 'link',
      source: { kind: 'miniapp', appId: input.appId },
      summary: input.summary?.trim() || '来自小程序的在线链接',
      createdAt: new Date().toISOString(),
      appId: input.appId,
      role,
      fileStatus: 'available',
      ...(input.spaceId ? { spaceId: input.spaceId } : {}),
      ...(input.spaceName ? { spaceName: input.spaceName } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      url: raw,
      openable: 'link',
    };
    return { item, originAppId: input.appId };
  }

  const verified = verifyLocalFileBoundary(
    input.pathOrUrl,
    input.workspaceDir,
    input.authorizedFolderPaths,
    input.workspaceAliases,
  );
  if (verified.fileStatus === 'missing') {
    throw new HttpError(
      410,
      'ARTIFACT_MISSING',
      verified.unavailableReason ?? '交付文件不存在或已删除。',
    );
  }
  if (verified.fileStatus !== 'available' || !verified.resolvedPath) {
    throw new HttpError(
      403,
      'ARTIFACT_UNAUTHORIZED',
      verified.unavailableReason ?? '交付文件超出已授权目录边界。',
    );
  }

  const extension = path.extname(verified.resolvedPath).slice(1).toLowerCase();
  const kind = classifyArtifactKind('', extension, verified.resolvedPath);
  const item: LibraryItem = {
    id,
    title,
    kind,
    source: { kind: 'miniapp', appId: input.appId },
    summary: input.summary?.trim() || '来自小程序的交付物',
    createdAt: new Date().toISOString(),
    appId: input.appId,
    role,
    fileStatus: 'available',
    ...(input.spaceId ? { spaceId: input.spaceId } : {}),
    ...(input.spaceName ? { spaceName: input.spaceName } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(extension ? { extension } : {}),
    openable: 'miniapp',
  };
  return {
    item,
    resolvedHostPath: verified.resolvedPath,
    ...(input.workspaceDir ? { workspaceDir: input.workspaceDir } : {}),
    originAppId: input.appId,
  };
}

/**
 * Re-validates authorization & existence when opening an artifact by ID (Renderer never passes raw paths).
 */
export function resolveAuthorizedArtifactOpen(input: {
  readonly artifactId: string;
  readonly record?: CoreArtifactRecord;
  readonly fallbackLibraryItem?: LibraryItem;
  readonly preferredMode?: 'miniapp' | 'system' | 'link';
  readonly resolveSystemPath?: boolean;
  readonly miniapps: readonly MiniApp[];
  readonly authorizedFolderPaths: readonly string[];
  readonly workspaceAliases?: ReadonlyMap<string, string>;
  readonly registerArtifactAttachment?: (
    verifiedRealPath: string,
    title: string,
  ) => AttachmentRef | undefined;
}): AuthorizedArtifactOpenResult {
  const item = input.record?.item ?? input.fallbackLibraryItem;
  if (!item) {
    throw new HttpError(
      404,
      'ARTIFACT_NOT_FOUND',
      `Artifact "${input.artifactId}" was not found.`,
    );
  }

  if (item.kind === 'link') {
    if (input.preferredMode && input.preferredMode !== 'link') {
      throw new HttpError(
        422,
        'ARTIFACT_MODE_UNSUPPORTED',
        `在线链接成果仅支持以 link 模式打开，不支持 "${input.preferredMode}" 模式。`,
      );
    }
    if (!item.url || !isHttpLink(item.url)) {
      throw new HttpError(
        403,
        'ARTIFACT_UNAUTHORIZED',
        '该链接协议不受支持，无法打开。',
      );
    }
    return {
      mode: 'link',
      artifactId: item.id,
      url: item.url,
      title: item.title,
    };
  }

  if (input.preferredMode === 'link') {
    throw new HttpError(
      422,
      'ARTIFACT_MODE_UNSUPPORTED',
      '本地文件成果不支持以网页链接模式打开。',
    );
  }

  if (input.record?.upstreamUnavailable) {
    throw new HttpError(
      403,
      'ARTIFACT_UNAUTHORIZED',
      item.unavailableReason ?? '文件位于工作区权限边界之外，无法访问。',
    );
  }

  // Re-verify file existence & folder/workspace boundary at open time (prevents stale TOCTOU).
  // Never bypass local file verification for non-link items when private host path is missing.
  const hostPath = input.record?.resolvedHostPath;
  if (!hostPath) {
    if (item.fileStatus === 'missing') {
      throw new HttpError(
        410,
        'ARTIFACT_MISSING',
        item.unavailableReason ?? '文件已失效或被删除。',
      );
    }
    throw new HttpError(
      403,
      'ARTIFACT_UNAUTHORIZED',
      item.unavailableReason ?? '该成果缺少已授权的本地文件来源，无法打开。',
    );
  }

  const recheck = verifyLocalFileBoundary(
    hostPath,
    input.record?.workspaceDir,
    input.authorizedFolderPaths,
    input.workspaceAliases,
  );
  if (recheck.fileStatus === 'missing') {
    throw new HttpError(
      410,
      'ARTIFACT_MISSING',
      recheck.unavailableReason ?? '文件已失效或被删除。',
    );
  }
  if (recheck.fileStatus !== 'available' || !recheck.resolvedPath) {
    throw new HttpError(
      403,
      'ARTIFACT_UNAUTHORIZED',
      recheck.unavailableReason ?? '该文件位于未授权目录之外，无法打开。',
    );
  }

  const matchedApp =
    (item.appId && input.miniapps.some((app) => app.id === item.appId)
      ? item.appId
      : undefined) ??
    matchMiniAppForArtifact(
      item.kind,
      item.extension ?? path.extname(recheck.resolvedPath).slice(1),
      input.record?.originAppId,
      input.miniapps,
    );

  const resolvedPath = recheck.resolvedPath;
  const buildMiniAppResult = (appId: string): AuthorizedArtifactOpenResult => {
    const attachment = input.registerArtifactAttachment?.(
      resolvedPath,
      item.title,
    );
    return {
      mode: 'miniapp',
      artifactId: item.id,
      appId,
      title: item.title,
      kind: item.kind,
      ...(item.spaceId ? { spaceId: item.spaceId } : {}),
      ...(item.spaceName ? { spaceName: item.spaceName } : {}),
      ...(attachment ? { attachment } : {}),
    };
  };

  if (input.preferredMode === 'miniapp') {
    if (!matchedApp) {
      throw new HttpError(
        422,
        'ARTIFACT_NO_APP',
        '暂无可用的小程序支持继续编辑该成果。',
      );
    }
    return buildMiniAppResult(matchedApp);
  }

  if (input.preferredMode === 'system') {
    return {
      mode: 'system',
      artifactId: item.id,
      title: item.title,
      authorized: true,
      ...(input.resolveSystemPath ? { hostPath: recheck.resolvedPath } : {}),
    };
  }

  if (matchedApp) {
    return buildMiniAppResult(matchedApp);
  }

  return {
    mode: 'system',
    artifactId: item.id,
    title: item.title,
    authorized: true,
    ...(input.resolveSystemPath ? { hostPath: recheck.resolvedPath } : {}),
  };
}
