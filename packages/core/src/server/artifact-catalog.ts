import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import type {
  ArtifactFileStatus,
  ArtifactKind,
  ArtifactOpenMode,
  ArtifactRef,
  ArtifactRole,
  LibraryItem,
  MiniApp,
  Source,
} from '@tiny-bunny/shared-contract';
import type { CliArtifactPage, CliArtifactQuery } from '@mavis/local-runtime-v2/cli-service';

import { HttpError } from './validation.js';

const ARTIFACT_PAGE_LIMIT = 200;
const MAX_ARTIFACT_PAGES = 50;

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
}

export interface SyncArtifactCatalogInput {
  readonly cliService: ArtifactCatalogCliService;
  readonly spaceNamesById: ReadonlyMap<string, string>;
  readonly childToTaskId: ReadonlyMap<string, string>;
  readonly knownTaskSessionIds: ReadonlySet<string>;
  readonly miniAppSessionToAppId: ReadonlyMap<string, string>;
  readonly miniapps: readonly MiniApp[];
  readonly authorizedFolderPaths: readonly string[];
  readonly existingLibraryById?: ReadonlyMap<string, LibraryItem>;
}

export interface SyncArtifactCatalogResult {
  readonly supported: boolean;
  readonly incomplete: boolean;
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
  const resolved = path.resolve(inputPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  if (!rootDir || !path.isAbsolute(rootDir) || !candidatePath || !path.isAbsolute(candidatePath)) {
    return false;
  }
  const normalizedRoot = normalizeCanonicalPath(rootDir);
  const normalizedCandidate = normalizeCanonicalPath(candidatePath);
  const rel = path.relative(normalizedRoot, normalizedCandidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function verifyLocalFileBoundary(
  rawFilePath: string,
  workspaceDir: string | undefined,
  authorizedFolderPaths: readonly string[],
): {
  readonly fileStatus: ArtifactFileStatus;
  readonly resolvedPath?: string;
  readonly unavailableReason?: string;
} {
  const trimmed = rawFilePath.trim();
  if (!trimmed || isDangerousUriScheme(trimmed)) {
    return {
      fileStatus: 'unavailable',
      unavailableReason: '交付物路径无效或协议不受支持。',
    };
  }

  let candidate: string;
  if (path.isAbsolute(trimmed)) {
    candidate = path.resolve(trimmed);
  } else if (workspaceDir && path.isAbsolute(workspaceDir)) {
    candidate = path.resolve(workspaceDir, trimmed);
  } else {
    return {
      fileStatus: 'unavailable',
      unavailableReason: '缺少有效工作区上下文，无法校验文件路径。',
    };
  }

  // `workspaceDir` is only used above to resolve relative paths; authorization roots MUST come
  // strictly from Core's active authorized folder set so revoked/untrusted directories cannot bypass.
  const allowedRoots: string[] = [];
  for (const folder of authorizedFolderPaths) {
    if (folder && path.isAbsolute(folder)) {
      allowedRoots.push(folder);
    }
  }

  const withinLexicalBoundary = allowedRoots.some((root) => isPathInsideRoot(candidate, root));
  if (!withinLexicalBoundary) {
    return {
      fileStatus: 'unavailable',
      unavailableReason: '文件位于未授权目录之外，已拒绝访问。',
    };
  }

  if (!existsSync(candidate)) {
    return {
      fileStatus: 'missing',
      resolvedPath: candidate,
      unavailableReason: '文件已移动、重命名或删除。',
    };
  }

  try {
    const realFile = realpathSync(candidate);
    // Pin each authorized root to its fixed canonical path; reject roots that were swapped to
    // symlinks pointing elsewhere so redirecting an authorized directory cannot bypass boundary.
    const realAllowed = allowedRoots.some((root) => {
      try {
        const pinnedRoot = normalizeCanonicalPath(root);
        const currentRealRoot = normalizeCanonicalPath(realpathSync(root));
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
        unavailableReason: '文件符号链接指向未授权目录之外，已拒绝访问。',
      };
    }
    const st = statSync(realFile);
    if (!st.isFile()) {
      return {
        fileStatus: 'unavailable',
        unavailableReason: '目标路径不是常规文件。',
      };
    }
    try {
      accessSync(realFile, fsConstants.R_OK);
    } catch {
      return {
        fileStatus: 'unavailable',
        unavailableReason: '当前进程缺少读取该文件的权限，已拒绝访问。',
      };
    }
    return { fileStatus: 'available', resolvedPath: realFile };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        fileStatus: 'missing',
        resolvedPath: candidate,
        unavailableReason: '文件已移动、重命名或删除。',
      };
    }
    return {
      fileStatus: 'unavailable',
      unavailableReason: '文件当前无法读取或缺少访问权限。',
    };
  }
}

function classifyArtifactKind(category: string, extension: string, rawPath: string): ArtifactKind {
  if (category === 'link' || isHttpLink(rawPath)) return 'link';
  const ext = extension.trim().toLowerCase().replace(/^\./u, '');
  const cat = category.trim().toLowerCase();
  if (cat === 'image' || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(ext)) {
    return 'image';
  }
  if (cat === 'table' || cat === 'spreadsheet' || ['csv', 'tsv', 'xlsx', 'xls', 'ods'].includes(ext)) {
    return 'table';
  }
  if (
    cat === 'document' ||
    cat === 'doc' ||
    cat === 'markdown' ||
    ['md', 'markdown', 'txt', 'pdf', 'docx', 'doc', 'rtf', 'html', 'htm'].includes(ext)
  ) {
    return 'document';
  }
  return 'file';
}

function matchMiniAppForArtifact(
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
    if (kind === 'table' && /(table|sheet|csv|excel|budget|spreadsheet|data)/u.test(hay)) {
      return app.id;
    }
    if (kind === 'image' && /(image|poster|design|canvas|draw|photo|media)/u.test(hay)) {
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
      indexing: false,
      indexErrorCount: 0,
      records: [],
      items: [],
      artifactsByTaskId: new Map(),
      recordsById: new Map(),
      unsupportedReason: 'Runtime does not expose native artifact catalog.',
    };
  }

  const rawRows: RuntimeArtifactRow[] = [];
  const spaceNames = new Map<string, string>(input.spaceNamesById);
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let indexing = false;
  let indexErrorCount = 0;
  let incomplete = false;

  for (let pageIndex = 0; pageIndex < MAX_ARTIFACT_PAGES; pageIndex += 1) {
    let page: CliArtifactPage;
    try {
      page = await cliService.listArtifacts({
        limit: ARTIFACT_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
    } catch {
      if (pageIndex === 0) {
        return {
          supported: false,
          incomplete: true,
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
      break;
    }

    if (page.indexing) indexing = true;
    indexErrorCount = Math.max(indexErrorCount, page.indexErrorCount ?? 0);
    for (const space of page.spaces ?? []) {
      if (space.id?.trim() && space.name?.trim() && !spaceNames.has(space.id.trim())) {
        spaceNames.set(space.id.trim(), space.name.trim());
      }
    }
    for (const row of page.artifacts ?? []) {
      rawRows.push(row as unknown as RuntimeArtifactRow);
    }

    const nextCursor = typeof page.nextCursor === 'string' ? page.nextCursor.trim() : '';
    if (!page.hasMore) {
      break;
    }
    if (!nextCursor || seenCursors.has(nextCursor) || pageIndex === MAX_ARTIFACT_PAGES - 1) {
      incomplete = true;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  const dedupeKeys = new Set<string>();
  const records: CoreArtifactRecord[] = [];
  const recordsById = new Map<string, CoreArtifactRecord>();
  const artifactsByTaskId = new Map<string, ArtifactRef[]>();

  for (const row of rawRows) {
    const id = row.id?.trim();
    const rawPath = row.path?.trim() ?? '';
    const sessionId = row.sessionId?.trim() ?? '';
    if (!id || !rawPath) continue;

    // Resolve originating Space & Task / MiniApp attribution strictly via native IDs.
    const spaceId = row.spaceId?.trim() || undefined;
    const spaceName = spaceId ? spaceNames.get(spaceId) : undefined;
    const originAppId = sessionId ? input.miniAppSessionToAppId.get(sessionId) : undefined;
    const mappedTaskId = sessionId
      ? input.childToTaskId.get(sessionId) ??
        (input.knownTaskSessionIds.has(sessionId) ? sessionId : undefined)
      : undefined;

    const kind = classifyArtifactKind(row.category ?? '', row.extension ?? '', rawPath);
    const role: ArtifactRole = row.artifactRole === 'evidence' ? 'evidence' : 'deliverable';
    const extension = (row.extension ?? '').trim().toLowerCase().replace(/^\./u, '');

    let fileStatus: ArtifactFileStatus;
    let openable: ArtifactOpenMode;
    let unavailableReason: string | undefined;
    let resolvedHostPath: string | undefined;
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
      const verified = verifyLocalFileBoundary(
        rawPath,
        row.workspaceDir?.trim() || undefined,
        input.authorizedFolderPaths,
      );
      if (upstreamStatus === 'missing') {
        fileStatus = 'missing';
        resolvedHostPath = verified.resolvedPath;
        unavailableReason = '文件已移动、重命名或删除。';
      } else if (upstreamStatus === 'unavailable' && verified.fileStatus === 'available') {
        fileStatus = 'unavailable';
        unavailableReason = '文件位于工作区权限边界之外，无法访问。';
      } else {
        fileStatus = verified.fileStatus;
        resolvedHostPath = verified.resolvedPath;
        unavailableReason = verified.unavailableReason;
      }

      matchedAppId =
        fileStatus === 'available'
          ? matchMiniAppForArtifact(kind, extension, originAppId, input.miniapps)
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

    const title = row.name?.trim() || (kind === 'link' ? rawPath : path.basename(rawPath)) || id;
    const summaryParts: string[] = [];
    if (role === 'evidence') summaryParts.push('验证证据');
    if (row.sessionTitle?.trim()) summaryParts.push(`来自 ${row.sessionTitle.trim()}`);
    if (spaceName) summaryParts.push(spaceName);
    if (fileStatus === 'missing') summaryParts.push('文件已失效');
    else if (fileStatus === 'unavailable') summaryParts.push('不可访问');

    const existingItem = input.existingLibraryById?.get(id);
    const createdAt =
      typeof row.deliveredAtMs === 'number' && Number.isFinite(row.deliveredAtMs) && row.deliveredAtMs > 0
        ? new Date(row.deliveredAtMs).toISOString()
        : existingItem?.createdAt ?? '1970-01-01T00:00:00.000Z';

    const item: LibraryItem = {
      id,
      title,
      kind,
      source,
      summary: summaryParts.join(' · ') || (kind === 'link' ? '在线链接' : '已核验交付物'),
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
      ...(row.workspaceDir?.trim() ? { workspaceDir: row.workspaceDir.trim() } : {}),
    };
    records.push(record);
    recordsById.set(id, record);

    if (mappedTaskId) {
      const taskList = artifactsByTaskId.get(mappedTaskId) ?? [];
      taskList.push(toArtifactRef(item));
      artifactsByTaskId.set(mappedTaskId, taskList);
    }
  }

  return {
    supported: true,
    incomplete,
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
}): CoreArtifactRecord {
  const id = input.id.trim();
  const title = input.title.trim();
  const raw = input.pathOrUrl.trim();
  if (!id || !title || !raw) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Artifact id, title, and pathOrUrl are required.');
  }

  const role: ArtifactRole = input.role === 'evidence' ? 'evidence' : 'deliverable';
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
    return { item };
  }

  const verified = verifyLocalFileBoundary(raw, input.workspaceDir, input.authorizedFolderPaths);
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
}): AuthorizedArtifactOpenResult {
  const item = input.record?.item ?? input.fallbackLibraryItem;
  if (!item) {
    throw new HttpError(404, 'ARTIFACT_NOT_FOUND', `Artifact "${input.artifactId}" was not found.`);
  }

  if (item.kind === 'link') {
    if (!item.url || !isHttpLink(item.url)) {
      throw new HttpError(403, 'ARTIFACT_UNAUTHORIZED', '该链接协议不受支持，无法打开。');
    }
    return {
      mode: 'link',
      artifactId: item.id,
      url: item.url,
      title: item.title,
    };
  }

  // Re-verify file existence & folder/workspace boundary at open time (prevents stale TOCTOU).
  // Never bypass local file verification for non-link items when private host path is missing.
  const hostPath = input.record?.resolvedHostPath;
  if (!hostPath) {
    if (item.fileStatus === 'missing') {
      throw new HttpError(410, 'ARTIFACT_MISSING', item.unavailableReason ?? '文件已失效或被删除。');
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
  );
  if (recheck.fileStatus === 'missing') {
    throw new HttpError(410, 'ARTIFACT_MISSING', recheck.unavailableReason ?? '文件已失效或被删除。');
  }
  if (recheck.fileStatus !== 'available') {
    throw new HttpError(
      403,
      'ARTIFACT_UNAUTHORIZED',
      recheck.unavailableReason ?? '该文件位于未授权目录之外，无法打开。',
    );
  }

  const availableApp =
    item.appId && input.miniapps.some((app) => app.id === item.appId) ? item.appId : undefined;

  if (input.preferredMode === 'miniapp') {
    if (!availableApp) {
      throw new HttpError(422, 'ARTIFACT_NO_APP', '暂无可用的小程序支持继续编辑该成果。');
    }
    return {
      mode: 'miniapp',
      artifactId: item.id,
      appId: availableApp,
      title: item.title,
    };
  }

  if (input.preferredMode === 'system') {
    return {
      mode: 'system',
      artifactId: item.id,
      title: item.title,
      authorized: true,
      ...(input.resolveSystemPath && recheck.resolvedPath ? { hostPath: recheck.resolvedPath } : {}),
    };
  }

  if (availableApp) {
    return {
      mode: 'miniapp',
      artifactId: item.id,
      appId: availableApp,
      title: item.title,
    };
  }

  return {
    mode: 'system',
    artifactId: item.id,
    title: item.title,
    authorized: true,
    ...(input.resolveSystemPath && recheck.resolvedPath ? { hostPath: recheck.resolvedPath } : {}),
  };
}
