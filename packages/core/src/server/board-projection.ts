import type {
  CliBunnyAssignmentStatus,
  CliBunnySpace,
  CliDispatchedTaskSession,
} from '@mavis/local-runtime-v2/cli-service';
import type {
  ArtifactRef,
  Task,
  TaskChildSession,
  Timestamp,
} from '@tiny-bunny/shared-contract';

/**
 * High enough to avoid silently truncating active/recent background tasks at 50 (#29)
 * while still keeping each projection pass bounded and fast.
 */
export const BOARD_TASK_FETCH_LIMIT = 500;
const BOARD_TASK_EXPANDED_FETCH_LIMIT = 2000;
const SESSION_TREE_PAGE_LIMIT = 200;
const MAX_SESSION_TREE_PAGES = 10;
export const BOARD_PROJECTION_MAX_CONCURRENCY = 4;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;

  const worker = async (): Promise<void> => {
    while (!failed && nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      try {
        results[currentIndex] = await mapper(
          items[currentIndex] as T,
          currentIndex,
        );
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

type TreeStatusLike =
  | string
  | {
      readonly statusType?: number;
      readonly message?: string;
    };

interface SessionTreeNodeLike {
  readonly sessionId?: string;
  readonly parentSessionId?: string;
  readonly agentName?: string;
  readonly title?: string;
  readonly status?: TreeStatusLike;
  readonly archived?: boolean;
  readonly createdAtMs?: number;
  readonly updatedAtMs?: number;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

export interface BoardProjectionCliService {
  listBunnySpaces?(): Promise<readonly CliBunnySpace[]>;
  listBunnyAssignmentStatuses?(
    agentName: string,
    limit?: number,
  ): Promise<readonly CliBunnyAssignmentStatus[]>;
  listDispatchedTaskSessions?(
    assignerSessionIds: readonly string[],
    limit?: number,
  ): Promise<readonly CliDispatchedTaskSession[]>;
  getSessionTree?(req: {
    readonly name?: string;
    readonly includeArchived?: boolean;
    readonly includeHidden?: boolean;
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<{
    readonly sessions?: readonly {
      readonly session: SessionTreeNodeLike;
      readonly childSessions?: readonly SessionTreeNodeLike[];
    }[];
    readonly hasMore?: boolean;
    readonly nextCursor?: string;
  }>;
}

export interface BoardProjectionInput {
  readonly cliService: BoardProjectionCliService;
  readonly bunnyAgentName: string;
  readonly bunnyMainSessionId: string;
  /** Persisted & discovered historical Bunny root session IDs (survives turn-over & restarts). */
  readonly knownBunnyRootSessionIds: readonly string[];
  /** Existing tasks on the board (used to preserve existing artifacts when catalog is unavailable). */
  readonly existingTasks: readonly Task[];
  /** Optional freshly projected artifacts grouped by task ID (from Artifact Catalog #50). */
  readonly artifactsByTaskId?: ReadonlyMap<string, readonly ArtifactRef[]>;
  readonly limit?: number;
}

export interface BoardProjectionResult {
  readonly tasks: readonly Task[];
  readonly knownTaskSessionIds: ReadonlySet<string>;
  readonly knownChildSessionIds: ReadonlySet<string>;
  readonly childToTaskId: ReadonlyMap<string, string>;
  readonly spaceNamesById: ReadonlyMap<string, string>;
  readonly discoveredRootSessionIds: readonly string[];
  readonly hasOpenTasks: boolean;
  readonly incomplete: boolean;
}

const KNOWN_ASSIGNMENT_STATES = new Set([
  'queued',
  'pending',
  'running',
  'started',
  'in_progress',
  'waiting',
  'waiting_approval',
  'waiting_answer',
  'cancelling',
  'canceling',
  'completed',
  'done',
  'stopped',
  'cancelled',
  'canceled',
  'aborted',
  'taken_over',
  'failed',
  'error',
  'review_failed',
]);

export function mapNativeStateToTaskState(rawState: string | undefined): {
  readonly state: Task['state'];
  readonly unknown: boolean;
} {
  const normalized = (rawState ?? '').trim().toLowerCase();
  if (!normalized || !KNOWN_ASSIGNMENT_STATES.has(normalized)) {
    return { state: 'stopped', unknown: true };
  }
  switch (normalized) {
    case 'queued':
    case 'pending':
      return { state: 'queued', unknown: false };
    case 'running':
    case 'started':
    case 'in_progress':
      return { state: 'running', unknown: false };
    case 'waiting':
    case 'waiting_approval':
    case 'waiting_answer':
      return { state: 'waiting', unknown: false };
    case 'cancelling':
    case 'canceling':
      return { state: 'cancelling', unknown: false };
    case 'completed':
    case 'done':
      return { state: 'completed', unknown: false };
    case 'failed':
    case 'error':
    case 'review_failed':
      return { state: 'failed', unknown: false };
    case 'stopped':
    case 'cancelled':
    case 'canceled':
    case 'aborted':
    case 'taken_over':
      return { state: 'stopped', unknown: false };
    default:
      return { state: 'stopped', unknown: true };
  }
}

function normalizeTreeStatus(
  status: TreeStatusLike | undefined,
): string | undefined {
  if (typeof status === 'string') {
    const trimmed = status.trim();
    return trimmed || undefined;
  }
  if (status && typeof status === 'object') {
    switch (status.statusType) {
      case 0:
        return 'completed';
      case 1:
        return 'running';
      case 2:
        return 'failed';
      case 3:
        return 'stopped';
      default:
        return undefined;
    }
  }
  return undefined;
}

function mapChildSessionState(
  rawState: string | undefined,
): TaskChildSession['state'] {
  const mapped = mapNativeStateToTaskState(rawState);
  return mapped.unknown ? 'unknown' : mapped.state;
}

export function formatTaskStateLabel(
  state: Task['state'],
  details: {
    readonly errorMessage?: string;
    readonly waitingDetail?: string;
    readonly stateUnknown?: boolean;
  } = {},
): string {
  if (details.stateUnknown) {
    return '状态未知';
  }
  switch (state) {
    case 'completed':
      return '已完成';
    case 'running':
      return '正在处理中';
    case 'waiting':
      return details.waitingDetail || '等你决定';
    case 'cancelling':
      return '正在停止…';
    case 'stopped':
      return '已停下';
    case 'failed':
      return details.errorMessage || '执行失败';
    case 'queued':
    default:
      return '排队中';
  }
}

const STABLE_UNKNOWN_TIMESTAMP: Timestamp = '1970-01-01T00:00:00.000Z';

function toTimestampMs(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function toIsoTimestamp(
  ms: number | undefined,
  fallback?: Timestamp,
): Timestamp {
  const safeMs = toTimestampMs(ms);
  return safeMs > 0
    ? new Date(safeMs).toISOString()
    : (fallback ?? STABLE_UNKNOWN_TIMESTAMP);
}

function isJsonLikeEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!isJsonLikeEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a !== 'object') return false;
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bRec, key)) return false;
    if (!isJsonLikeEqual(aRec[key], bRec[key])) return false;
  }
  return true;
}

/**
 * Full structural equality check for `Task` records, including `#29` Space/child/access metadata
 * and `#50` rich `ArtifactRef` metadata, so dirty-checked batched sync never drops updates.
 */
export function isTaskRecordEqual(a: Task, b: Task): boolean {
  if (
    a.id !== b.id ||
    a.title !== b.title ||
    a.label !== b.label ||
    a.state !== b.state ||
    a.updatedAt !== b.updatedAt ||
    a.sessionId !== b.sessionId ||
    a.spaceId !== b.spaceId ||
    a.spaceName !== b.spaceName ||
    a.assignerSessionId !== b.assignerSessionId ||
    a.canStop !== b.canStop ||
    a.readOnly !== b.readOnly ||
    a.archived !== b.archived ||
    a.stateUnknown !== b.stateUnknown ||
    a.resolvedProfileId !== b.resolvedProfileId ||
    a.fallbackFrom !== b.fallbackFrom
  ) {
    return false;
  }
  if (!isJsonLikeEqual(a.progress, b.progress)) return false;
  if (!isJsonLikeEqual(a.childSessions, b.childSessions)) return false;
  if (a.artifacts.length !== b.artifacts.length) return false;
  for (let i = 0; i < a.artifacts.length; i += 1) {
    if (!isJsonLikeEqual(a.artifacts[i], b.artifacts[i])) return false;
  }
  return true;
}

interface RawTreeNode {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly agentName?: string;
  readonly title?: string;
  readonly status?: string;
  readonly archived?: boolean;
  readonly updatedAtMs: number;
}

async function fetchPaginatedSessionTree(
  cliService: BoardProjectionCliService,
  agentName?: string,
): Promise<{
  readonly nodes: readonly RawTreeNode[];
  readonly complete: boolean;
}> {
  if (typeof cliService.getSessionTree !== 'function') {
    return { nodes: [], complete: false };
  }
  const collected = new Map<string, RawTreeNode>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let complete = true;

  for (let page = 0; page < MAX_SESSION_TREE_PAGES; page += 1) {
    let resp: Awaited<
      ReturnType<NonNullable<typeof cliService.getSessionTree>>
    >;
    try {
      resp = await cliService.getSessionTree({
        ...(agentName ? { name: agentName } : {}),
        includeHidden: true,
        includeArchived: true,
        limit: SESSION_TREE_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
    } catch {
      complete = false;
      break;
    }

    const nodes = Array.isArray(resp?.sessions) ? resp.sessions : [];
    for (const entry of nodes) {
      const s = entry?.session;
      if (s?.sessionId?.trim()) {
        const id = s.sessionId.trim();
        const normalizedStatus = normalizeTreeStatus(s.status);
        collected.set(id, {
          sessionId: id,
          ...(s.parentSessionId?.trim()
            ? { parentSessionId: s.parentSessionId.trim() }
            : {}),
          ...(s.agentName?.trim() ? { agentName: s.agentName.trim() } : {}),
          ...(s.title?.trim() ? { title: s.title.trim() } : {}),
          ...(normalizedStatus ? { status: normalizedStatus } : {}),
          ...(s.archived === true ? { archived: true } : {}),
          updatedAtMs: toTimestampMs(
            s.updatedAtMs ?? s.updatedAt ?? s.createdAtMs ?? s.createdAt,
          ),
        });
      }
      for (const child of entry?.childSessions ?? []) {
        if (!child?.sessionId?.trim()) continue;
        const childId = child.sessionId.trim();
        const explicitParent =
          child.parentSessionId?.trim() || s?.sessionId?.trim();
        const normalizedChildStatus = normalizeTreeStatus(child.status);
        collected.set(childId, {
          sessionId: childId,
          ...(explicitParent ? { parentSessionId: explicitParent } : {}),
          ...(child.agentName?.trim()
            ? { agentName: child.agentName.trim() }
            : {}),
          ...(child.title?.trim() ? { title: child.title.trim() } : {}),
          ...(normalizedChildStatus ? { status: normalizedChildStatus } : {}),
          ...(child.archived === true ? { archived: true } : {}),
          updatedAtMs: toTimestampMs(
            child.updatedAtMs ??
              child.updatedAt ??
              child.createdAtMs ??
              child.createdAt,
          ),
        });
      }
    }

    const nextCursor =
      typeof resp?.nextCursor === 'string' ? resp.nextCursor.trim() : '';
    if (!resp?.hasMore) {
      break;
    }
    if (
      !nextCursor ||
      seenCursors.has(nextCursor) ||
      page === MAX_SESSION_TREE_PAGES - 1
    ) {
      complete = false;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { nodes: [...collected.values()], complete };
}

/**
 * Collects native child sessions under each primary Assignment session by explicit parentSessionId
 * links ONLY (never inferring Assignment ownership from titles or heuristics).
 */
function buildChildSessionsIndex(
  treeNodes: readonly RawTreeNode[],
  primaryTaskIds: ReadonlySet<string>,
  existingById: ReadonlyMap<string, Task>,
  treeComplete: boolean,
): {
  readonly childrenByTaskId: Map<string, TaskChildSession[]>;
  readonly childToTaskId: Map<string, string>;
} {
  const byId = new Map<string, RawTreeNode>();
  const childrenByParent = new Map<string, RawTreeNode[]>();

  for (const node of treeNodes) {
    byId.set(node.sessionId, node);
    if (node.parentSessionId && node.parentSessionId !== node.sessionId) {
      const list = childrenByParent.get(node.parentSessionId) ?? [];
      list.push(node);
      childrenByParent.set(node.parentSessionId, list);
    }
  }

  const childrenByTaskId = new Map<string, TaskChildSession[]>();
  const descendantsByTaskId = new Map<string, Map<string, TaskChildSession>>();
  const nativeChildToTaskId = new Map<string, string>();
  const childToTaskId = new Map<string, string>();

  // Pass 1: Build authoritative native parent-child ownership across ALL primary tasks first,
  // so no later historical fallback can duplicate or overwrite a child claimed natively by another task.
  for (const taskId of primaryTaskIds) {
    const existingParent = existingById.get(taskId);
    const existingChildrenById = new Map<string, TaskChildSession>();
    for (const c of existingParent?.childSessions ?? []) {
      existingChildrenById.set(c.sessionId, c);
    }
    const queue = [...(childrenByParent.get(taskId) ?? [])];
    const visited = new Set<string>([taskId]);
    const descendantsById = new Map<string, TaskChildSession>();

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;
      if (visited.has(current.sessionId)) continue;
      visited.add(current.sessionId);

      // Do not absorb another top-level primary Assignment into a sibling's child list.
      if (primaryTaskIds.has(current.sessionId)) continue;
      // Guarantee single authoritative native parent ownership per child session.
      if (nativeChildToTaskId.has(current.sessionId)) continue;

      nativeChildToTaskId.set(current.sessionId, taskId);
      childToTaskId.set(current.sessionId, taskId);
      const existingChild = existingChildrenById.get(current.sessionId);
      descendantsById.set(current.sessionId, {
        sessionId: current.sessionId,
        title: current.title || current.agentName || current.sessionId,
        ...(current.agentName ? { agentName: current.agentName } : {}),
        state: mapChildSessionState(current.status),
        updatedAt: toIsoTimestamp(
          current.updatedAtMs,
          existingChild?.updatedAt ?? existingParent?.updatedAt,
        ),
        ...(current.archived ? { archived: true } : {}),
        readOnly: true,
      });

      const grandChildren = childrenByParent.get(current.sessionId);
      if (grandChildren && grandChildren.length > 0) {
        queue.push(...grandChildren);
      }
    }

    descendantsByTaskId.set(taskId, descendantsById);
  }

  // Pass 2: If any session-tree query was incomplete/failed, restore historical children ONLY
  // when they were NOT claimed natively by another primary task and not already assigned.
  if (!treeComplete) {
    for (const taskId of primaryTaskIds) {
      const existingParent = existingById.get(taskId);
      const descendantsById = descendantsByTaskId.get(taskId);
      if (!descendantsById) continue;
      for (const prevChild of existingParent?.childSessions ?? []) {
        if (
          !descendantsById.has(prevChild.sessionId) &&
          !primaryTaskIds.has(prevChild.sessionId) &&
          !nativeChildToTaskId.has(prevChild.sessionId) &&
          !childToTaskId.has(prevChild.sessionId)
        ) {
          descendantsById.set(prevChild.sessionId, prevChild);
          childToTaskId.set(prevChild.sessionId, taskId);
        }
      }
    }
  }

  for (const [taskId, descendantsById] of descendantsByTaskId.entries()) {
    if (descendantsById.size > 0) {
      const descendants = [...descendantsById.values()];
      descendants.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      childrenByTaskId.set(taskId, descendants);
    }
  }

  return { childrenByTaskId, childToTaskId };
}

/**
 * Projects Tiny Bunny's two-level Board Task view (`任务 → 详情`) from native Space,
 * Assignment, Dispatched Task, and Session Tree queries without constructing a shadow state machine.
 */
export async function projectBoardTasksFromRuntime(
  input: BoardProjectionInput,
): Promise<BoardProjectionResult> {
  const { cliService, bunnyAgentName, bunnyMainSessionId } = input;
  const fetchLimit = input.limit ?? BOARD_TASK_FETCH_LIMIT;

  // 1-3. Run independent Phase 1 RPCs concurrently:
  //   - Space catalog (keyed by unique spaceId so same-name projects never collide; silent fallback to []).
  //   - Bunny session tree (to discover ALL Bunny root session IDs across segments/turn-overs & restarts).
  //   - Authoritative Assignment statuses (spans all roots & spaces, adaptively expanding 500 -> 2000 -> 10000).
  let projectionIncomplete = false;
  const BOARD_TASK_MAX_FETCH_LIMIT = 10_000;
  const fetchAdaptive = async <T>(
    fetcher: (limit: number) => Promise<readonly T[]>,
    initial: readonly T[],
    initialLimit: number,
  ): Promise<readonly T[]> => {
    let current = initial;
    let currentLimit = initialLimit;
    const steps = [
      BOARD_TASK_EXPANDED_FETCH_LIMIT,
      BOARD_TASK_MAX_FETCH_LIMIT,
    ].filter((step) => step > currentLimit);
    for (const nextLimit of steps) {
      if (current.length < currentLimit) {
        return current;
      }
      try {
        const expanded = await fetcher(nextLimit);
        current = expanded;
        currentLimit = nextLimit;
      } catch {
        projectionIncomplete = true;
        return current;
      }
    }
    if (current.length >= currentLimit) {
      projectionIncomplete = true;
    }
    return current;
  };

  const listBunnyAssignmentStatuses = cliService.listBunnyAssignmentStatuses;
  const hasAssignmentStatusApi =
    typeof listBunnyAssignmentStatuses === 'function';

  const spacesPromise: Promise<readonly CliBunnySpace[]> =
    typeof cliService.listBunnySpaces === 'function'
      ? cliService.listBunnySpaces().catch(() => [])
      : Promise.resolve([]);
  const bunnyTreePromise = fetchPaginatedSessionTree(
    cliService,
    bunnyAgentName,
  );
  const assignmentStatusesPromise: Promise<
    readonly CliBunnyAssignmentStatus[]
  > = hasAssignmentStatusApi
    ? (async () => {
        let statuses = await listBunnyAssignmentStatuses.call(
          cliService,
          bunnyAgentName,
          fetchLimit,
        );
        if (statuses.length >= fetchLimit) {
          statuses = await fetchAdaptive(
            (lim) =>
              listBunnyAssignmentStatuses.call(cliService, bunnyAgentName, lim),
            statuses,
            fetchLimit,
          );
        }
        return statuses;
      })()
    : Promise.resolve([]);

  const [spaces, bunnyTree, assignmentStatuses] = await Promise.all([
    spacesPromise,
    bunnyTreePromise,
    assignmentStatusesPromise,
  ]);

  const spaceNamesById = new Map<string, string>();
  for (const space of spaces) {
    const id = space.id?.trim();
    const name = space.name?.trim();
    if (id && name) {
      spaceNamesById.set(id, name);
    }
  }

  const rootIdSet = new Set<string>();
  if (bunnyMainSessionId.trim()) rootIdSet.add(bunnyMainSessionId.trim());
  for (const id of input.knownBunnyRootSessionIds) {
    const trimmed = id.trim();
    if (trimmed) rootIdSet.add(trimmed);
  }

  const bunnyTreeNodes = bunnyTree.nodes;
  if (!bunnyTree.complete && typeof cliService.getSessionTree === 'function') {
    projectionIncomplete = true;
  }
  for (const node of bunnyTreeNodes) {
    if (!node.parentSessionId && node.agentName === bunnyAgentName) {
      rootIdSet.add(node.sessionId);
    }
  }
  const allRootIds = [...rootIdSet];

  const statusBySessionId = new Map<string, CliBunnyAssignmentStatus>();
  for (const status of assignmentStatuses) {
    const sid = status.sessionId?.trim();
    if (sid) {
      statusBySessionId.set(sid, status);
    }
  }

  const dispatchedBySessionId = new Map<string, CliDispatchedTaskSession>();
  const mergeDispatchedRecord = (item: CliDispatchedTaskSession): void => {
    const sid = item.sessionId?.trim();
    if (!sid) return;
    const prev = dispatchedBySessionId.get(sid);
    if (!prev) {
      dispatchedBySessionId.set(sid, item);
      return;
    }
    const prevTs = toTimestampMs(prev.updatedAtMs) ?? -1;
    const nextTs = toTimestampMs(item.updatedAtMs) ?? -1;
    // Prefer strictly newer `updatedAtMs`; on equal or missing timestamps prefer the newer per-root observation.
    if (nextTs >= prevTs) {
      dispatchedBySessionId.set(sid, item);
    }
  };

  const listDispatchedTaskSessions = cliService.listDispatchedTaskSessions;
  if (
    typeof listDispatchedTaskSessions === 'function' &&
    allRootIds.length > 0
  ) {
    let dispatchedFailed = false;
    let dispatched: readonly CliDispatchedTaskSession[] = hasAssignmentStatusApi
      ? await listDispatchedTaskSessions
          .call(cliService, allRootIds, fetchLimit)
          .catch(() => {
            dispatchedFailed = true;
            return [];
          })
      : await listDispatchedTaskSessions.call(
          cliService,
          allRootIds,
          fetchLimit,
        );
    if (dispatchedFailed) {
      projectionIncomplete = true;
    } else if (dispatched.length >= fetchLimit) {
      if (allRootIds.length > 1) {
        const perRootBatches = await mapWithConcurrency(
          allRootIds,
          BOARD_PROJECTION_MAX_CONCURRENCY,
          async (rootId) => {
            let perRootFailed = false;
            let perRoot: readonly CliDispatchedTaskSession[] =
              await listDispatchedTaskSessions
                .call(cliService, [rootId], fetchLimit)
                .catch(() => {
                  perRootFailed = true;
                  projectionIncomplete = true;
                  return [];
                });
            if (!perRootFailed && perRoot.length >= fetchLimit) {
              perRoot = await fetchAdaptive(
                (lim) =>
                  listDispatchedTaskSessions.call(cliService, [rootId], lim),
                perRoot,
                fetchLimit,
              );
            }
            return perRoot;
          },
        );
        const mergedDispatched: CliDispatchedTaskSession[] = [...dispatched];
        for (const perRoot of perRootBatches) {
          mergedDispatched.push(...perRoot);
        }
        dispatched = mergedDispatched;
      } else {
        dispatched = await fetchAdaptive(
          (lim) => listDispatchedTaskSessions.call(cliService, allRootIds, lim),
          dispatched,
          fetchLimit,
        );
      }
    }
    for (const item of dispatched) {
      mergeDispatchedRecord(item);
    }
  }

  // Collect unique primary Assignment session IDs (deduplicated strictly by sessionId, never by title).
  const orderedPrimaryIds: string[] = [];
  const primaryIdSet = new Set<string>();
  for (const sid of statusBySessionId.keys()) {
    if (!primaryIdSet.has(sid)) {
      primaryIdSet.add(sid);
      orderedPrimaryIds.push(sid);
    }
  }
  for (const sid of dispatchedBySessionId.keys()) {
    if (!primaryIdSet.has(sid)) {
      primaryIdSet.add(sid);
      orderedPrimaryIds.push(sid);
    }
  }

  // 4. Collect native child sessions under primary Assignments (e.g., Supervisor `mavis` children).
  const treeNodesById = new Map<string, RawTreeNode>();
  for (const node of bunnyTreeNodes) {
    treeNodesById.set(node.sessionId, node);
  }
  let childTreeComplete =
    typeof cliService.getSessionTree === 'function'
      ? bunnyTree.complete
      : false;
  if (
    typeof cliService.getSessionTree === 'function' &&
    primaryIdSet.size > 0
  ) {
    const extraAgents = new Set<string>(['mavis']);
    for (const item of dispatchedBySessionId.values()) {
      if (item.agentName?.trim() && item.agentName.trim() !== bunnyAgentName) {
        extraAgents.add(item.agentName.trim());
      }
    }
    const extraAgentList = [...extraAgents];
    const extraTreeResults = await mapWithConcurrency(
      extraAgentList,
      BOARD_PROJECTION_MAX_CONCURRENCY,
      (agent) => fetchPaginatedSessionTree(cliService, agent),
    );
    for (const res of extraTreeResults) {
      if (!res.complete) {
        childTreeComplete = false;
        projectionIncomplete = true;
      }
      for (const node of res.nodes) {
        if (!treeNodesById.has(node.sessionId)) {
          treeNodesById.set(node.sessionId, node);
        }
      }
    }
  }

  // 5. Build two-level `Task` records preserving existing metadata when unaffected.
  const existingById = new Map<string, Task>();
  for (const existing of input.existingTasks) {
    existingById.set(existing.id, existing);
  }

  const { childrenByTaskId, childToTaskId } = buildChildSessionsIndex(
    [...treeNodesById.values()],
    primaryIdSet,
    existingById,
    childTreeComplete,
  );

  let hasOpenTasks = false;
  const tasks: Task[] = [];

  for (const sessionId of orderedPrimaryIds) {
    const liveStatus = statusBySessionId.get(sessionId);
    const dispatched = dispatchedBySessionId.get(sessionId);
    const existing = existingById.get(sessionId);

    const rawState = liveStatus
      ? liveStatus.state
      : (dispatched?.assignmentCompletionState ?? dispatched?.status);
    const mapped = mapNativeStateToTaskState(rawState);
    const state = mapped.state;
    const stateUnknown = mapped.unknown;

    if (
      !stateUnknown &&
      (state === 'running' || state === 'queued' || state === 'waiting')
    ) {
      hasOpenTasks = true;
    }

    const spaceId = liveStatus?.spaceId?.trim() || existing?.spaceId;
    const spaceName = spaceId
      ? (spaceNamesById.get(spaceId) ?? existing?.spaceName)
      : undefined;
    const assignerSessionId =
      liveStatus?.assignerSessionId?.trim() ||
      dispatched?.assignerSessionId?.trim() ||
      existing?.assignerSessionId;
    const title =
      liveStatus?.title?.trim() ||
      dispatched?.title?.trim() ||
      existing?.title ||
      sessionId;
    const errorMessage = liveStatus?.errorMessage || dispatched?.errorMessage;
    const waitingDetail = liveStatus?.waitingDetail;
    const updatedAtMs = toTimestampMs(
      liveStatus?.updatedAtMs ?? dispatched?.updatedAtMs,
    );
    const updatedAt = toIsoTimestamp(updatedAtMs, existing?.updatedAt);
    const archived =
      dispatched?.archived !== undefined
        ? dispatched.archived === true
        : existing?.archived === true;
    const childSessions = childrenByTaskId.get(sessionId);
    const artifacts =
      input.artifactsByTaskId?.get(sessionId) ?? existing?.artifacts ?? [];
    const canStop =
      !stateUnknown &&
      (state === 'queued' || state === 'running' || state === 'waiting');

    const task: Task = {
      id: sessionId,
      title,
      label: formatTaskStateLabel(state, {
        ...(errorMessage ? { errorMessage } : {}),
        ...(waitingDetail ? { waitingDetail } : {}),
        stateUnknown,
      }),
      state,
      ...(existing?.progress ? { progress: existing.progress } : {}),
      updatedAt,
      sessionId,
      artifacts,
      ...(spaceId ? { spaceId } : {}),
      ...(spaceName ? { spaceName } : {}),
      ...(assignerSessionId ? { assignerSessionId } : {}),
      ...(childSessions && childSessions.length > 0 ? { childSessions } : {}),
      ...(canStop ? { canStop: true } : { canStop: false }),
      readOnly: true,
      ...(archived ? { archived: true } : {}),
      ...(stateUnknown ? { stateUnknown: true } : {}),
    };
    tasks.push(task);
  }

  return {
    tasks,
    knownTaskSessionIds: primaryIdSet,
    knownChildSessionIds: new Set(childToTaskId.keys()),
    childToTaskId,
    spaceNamesById,
    discoveredRootSessionIds: allRootIds,
    hasOpenTasks,
    incomplete: projectionIncomplete,
  };
}
