import type {
  CliBridgesBridge,
  CliCronDefinition,
  CliCronInput,
  CliCronRun,
  CliHookEntry,
  CliHookList,
  CliHookScope,
  CliHookScopeRef,
  CliMemoryChange,
  CliMemoryRole,
  CliMemoryState,
  CliMemoryTopic,
  CliMemoryTopicDetail,
  ConversationId,
  FolderGrant,
  ModelRef,
  ProviderStatus,
} from '@tiny-bunny/shared-contract';
import {
  BookMarked,
  Clock,
  History,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { MotionSwitchPill } from './lib/motion';

export type BridgesTab = 'cron' | 'hooks' | 'memory';

const MEMORY_ROLE_LABELS: Record<CliMemoryRole, string> = {
  bunny: 'Bunny（主对话）',
  planner: '规划角色',
  worker: '执行角色',
};

const V2_STATUS_LABELS: Record<CliMemoryState['v2']['runtimeStatus'], string> =
  {
    active: '已激活',
    'configurable-only': '仅已配置（待全链路启用）',
    unavailable: '暂不可用',
  };

const HOOK_EVENT_LABELS: Record<string, string> = {
  SessionStart: '会话开始时',
  SessionEnd: '会话结束时',
  UserPromptSubmit: '提交消息前',
  PreToolUse: '工具执行前',
  PermissionRequest: '请求权限时',
  PostToolUse: '工具执行后',
  SubagentStart: '子任务启动',
  SubagentStop: '子任务结束',
  Stop: '回复结束时',
  PreCompact: '压缩上下文前',
  PostCompact: '压缩上下文后',
};

const CRON_RUN_STATUS_LABELS: Record<CliCronRun['status'], string> = {
  pending: '等待投递',
  delivered: '已投递',
  failed: '投递失败',
};

interface RoleProfileState {
  readonly content: string;
  readonly ready: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

interface RoleTopicsState {
  readonly items: readonly CliMemoryTopic[];
  readonly ready: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

function createInitialRoleProfiles(): Record<CliMemoryRole, RoleProfileState> {
  return {
    bunny: { content: '', ready: false, loading: false, error: null },
    planner: { content: '', ready: false, loading: false, error: null },
    worker: { content: '', ready: false, loading: false, error: null },
  };
}

function createInitialRoleTopics(): Record<CliMemoryRole, RoleTopicsState> {
  return {
    bunny: { items: [], ready: false, loading: false, error: null },
    planner: { items: [], ready: false, loading: false, error: null },
    worker: { items: [], ready: false, loading: false, error: null },
  };
}

function formatDateTime(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toDateTimeLocalValue(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

function isRevisionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /409|REVISION_CONFLICT|expectedRevision|\brevision\b|版本冲突|版本已变化|版本已过期/iu.test(
    msg,
  );
}

function nextClientRequestId(prefix: string): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function encodeModelRef(ref: ModelRef): string {
  return `${encodeURIComponent(ref.providerId)}:${encodeURIComponent(ref.modelId)}`;
}

function decodeModelRef(raw: string): ModelRef | undefined {
  const sep = raw.indexOf(':');
  if (sep <= 0) return undefined;
  try {
    const providerId = decodeURIComponent(raw.slice(0, sep));
    const modelId = decodeURIComponent(raw.slice(sep + 1));
    if (!providerId || !modelId) return undefined;
    return { providerId, modelId };
  } catch {
    return undefined;
  }
}

function formatFolderOptionLabel(grant: FolderGrant): string {
  const tag = grant.folder.id.replace(/^folder-/u, '').slice(0, 6);
  const accessLabel = grant.access === 'read-write' ? '读写' : '只读';
  return `@${grant.folder.name} · ${tag}（${accessLabel}）`;
}

function formatShortConversationLabel(id: ConversationId): string {
  if (id === 'bunny') return '主对话';
  const stripped = id.replace(/^session:/u, '');
  return stripped.length > 8
    ? `会话 ${stripped.slice(0, 8)}`
    : `会话 ${stripped}`;
}

function isHookListMatchingScope(
  list: CliHookList | null,
  ref: CliHookScopeRef | null,
): list is CliHookList {
  if (!list || !ref || list.scope !== ref.scope) return false;
  if (list.scope === 'project' && ref.scope === 'project') {
    return list.folderId === ref.folderId;
  }
  return true;
}

function hookScopeKey(ref: CliHookScopeRef): string {
  return ref.scope === 'project' ? `project:${ref.folderId}` : 'user';
}

type CronSessionChoice = 'new' | 'current' | 'existing';

interface CronEditorState {
  readonly mode: 'create' | 'edit';
  readonly cronId?: string;
  readonly name: string;
  readonly prompt: string;
  readonly scheduleKind: 'once' | 'recurring';
  readonly runAtLocal: string;
  readonly expression: string;
  readonly timezone: string;
  readonly maxRunsText: string;
  readonly sessionChoice: CronSessionChoice;
  readonly existingSessionId?: ConversationId;
  readonly modelValue: string;
  readonly enabled: boolean;
  readonly nameTouched: boolean;
  readonly promptTouched: boolean;
  readonly scheduleTouched: boolean;
  readonly sessionTargetTouched: boolean;
  readonly modelTouched: boolean;
  readonly enabledTouched: boolean;
}

export interface CliBridgesPanelProps {
  readonly cliBridges: CliBridgesBridge;
  readonly visible: boolean;
  readonly activeConversationId?: ConversationId;
  readonly authorizedFolders: readonly FolderGrant[];
  readonly providers?: readonly ProviderStatus[];
  readonly onUpdateFolderAccess?: (
    folder: FolderGrant['folder'],
    access: FolderGrant['access'],
  ) => Promise<boolean> | undefined;
  readonly onNotify?: (message: string) => void;
}

export function CliBridgesPanel({
  cliBridges,
  visible,
  activeConversationId,
  authorizedFolders,
  providers = [],
  onUpdateFolderAccess,
  onNotify,
}: CliBridgesPanelProps) {
  const bridgesTabsPillId = useId();
  const hookScopePillId = useId();
  const [tab, setTab] = useState<BridgesTab>('cron');
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  // --- Cron V2 state ---
  const [crons, setCrons] = useState<readonly CliCronDefinition[]>([]);
  const [cronNextCursor, setCronNextCursor] = useState<string | undefined>(
    undefined,
  );
  const [cronHasMore, setCronHasMore] = useState(false);
  const [cronLoading, setCronLoading] = useState(false);
  const [cronBusy, setCronBusy] = useState(false);
  const [cronEditor, setCronEditor] = useState<CronEditorState | null>(null);
  const [confirmDeleteCronId, setConfirmDeleteCronId] = useState<string | null>(
    null,
  );
  const [runsCronId, setRunsCronId] = useState<string | null>(null);
  const [cronRuns, setCronRuns] = useState<readonly CliCronRun[]>([]);
  const [cronRunsCursor, setCronRunsCursor] = useState<string | undefined>(
    undefined,
  );
  const [cronRunsHasMore, setCronRunsHasMore] = useState(false);
  const [cronRunsLoading, setCronRunsLoading] = useState(false);
  const cronSeqRef = useRef(0);
  const cronMutationSeqRef = useRef(0);
  const cronRunsSeqRef = useRef(0);
  const cronRunsUserPageGenRef = useRef(0);
  const cronRunsLoadingRef = useRef(false);
  cronRunsLoadingRef.current = cronRunsLoading;
  const runsCronIdRef = useRef<string | null>(null);
  runsCronIdRef.current = runsCronId;
  // Reuse the same requestId only when retrying the same unmodified cron definition.
  const pendingTriggerReqIdRef = useRef<
    Record<string, { readonly requestId: string; readonly updatedAtMs: number }>
  >({});

  // --- Hooks state ---
  const [hookScope, setHookScope] = useState<CliHookScope>('user');
  const [hookFolderId, setHookFolderId] = useState<string>(
    authorizedFolders[0]?.folder.id ?? '',
  );
  const [hookList, setHookList] = useState<CliHookList | null>(null);
  const [hooksLoading, setHooksLoading] = useState(false);
  const [hooksError, setHooksError] = useState<string | null>(null);
  const [hooksBusy, setHooksBusy] = useState(false);
  const [confirmUpgradeHookFolder, setConfirmUpgradeHookFolder] =
    useState(false);
  const [upgradingHookFolder, setUpgradingHookFolder] = useState(false);
  const [confirmDeleteHookId, setConfirmDeleteHookId] = useState<string | null>(
    null,
  );
  const hooksSeqByKeyRef = useRef<Record<string, number>>({});
  const hooksMutationSeqByKeyRef = useRef<Record<string, number>>({});
  const hookScopeRef = useRef(hookScope);
  hookScopeRef.current = hookScope;
  const hookFolderIdRef = useRef(hookFolderId);
  hookFolderIdRef.current = hookFolderId;

  // --- Memory & Profiles state ---
  const [memoryState, setMemoryState] = useState<CliMemoryState | null>(null);
  const [userProfileText, setUserProfileText] = useState('');
  const [userProfileReady, setUserProfileReady] = useState(false);
  const [userProfileError, setUserProfileError] = useState<string | null>(null);
  const [memoryRole, setMemoryRole] = useState<CliMemoryRole>('bunny');
  const [agentProfilesByRole, setAgentProfilesByRole] = useState<
    Record<CliMemoryRole, RoleProfileState>
  >(createInitialRoleProfiles);
  const [topicsByRole, setTopicsByRole] = useState<
    Record<CliMemoryRole, RoleTopicsState>
  >(createInitialRoleTopics);
  const [selectedTopic, setSelectedTopic] = useState<{
    readonly role: CliMemoryRole;
    readonly detail: CliMemoryTopicDetail;
  } | null>(null);
  const [confirmDeleteTopicId, setConfirmDeleteTopicId] = useState<
    string | null
  >(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const memorySeqRef = useRef(0);
  const memoryConfigMutationSeqRef = useRef(0);
  const roleSwitchGenRef = useRef(0);
  const roleLoadSeqRef = useRef<Record<CliMemoryRole, number>>({
    bunny: 0,
    planner: 0,
    worker: 0,
  });
  const topicInspectSeqRef = useRef(0);
  const userProfileDirtyRef = useRef(false);
  const userProfileEditVerRef = useRef(0);
  const userProfileSaveVerRef = useRef(0);
  const agentDirtyRef = useRef<Record<CliMemoryRole, boolean>>({
    bunny: false,
    planner: false,
    worker: false,
  });
  const agentEditVerRef = useRef<Record<CliMemoryRole, number>>({
    bunny: 0,
    planner: 0,
    worker: 0,
  });
  const agentSaveVerRef = useRef<Record<CliMemoryRole, number>>({
    bunny: 0,
    planner: 0,
    worker: 0,
  });
  const memoryRoleRef = useRef(memoryRole);
  memoryRoleRef.current = memoryRole;
  const agentProfilesByRoleRef = useRef(agentProfilesByRole);
  agentProfilesByRoleRef.current = agentProfilesByRole;

  const report = useCallback(
    (ok: boolean, text: string) => {
      setBanner({ ok, text });
      onNotify?.(text);
    },
    [onNotify],
  );

  const currentHookScopeRef = useCallback((): CliHookScopeRef | null => {
    if (hookScopeRef.current === 'user') return { scope: 'user' };
    const fid = hookFolderIdRef.current;
    return fid ? { scope: 'project', folderId: fid } : null;
  }, []);

  const isSameHookScope = useCallback(
    (a: CliHookScopeRef | null, b: CliHookScopeRef): boolean => {
      if (!a || a.scope !== b.scope) return false;
      if (a.scope === 'project' && b.scope === 'project') {
        return a.folderId === b.folderId;
      }
      return true;
    },
    [],
  );

  // Keep selected project folder aligned with currently authorized folders;
  // immediately clear stale hook list & delete confirmation if grant disappears.
  useEffect(() => {
    if (hookScope === 'project') {
      const stillValid = authorizedFolders.some(
        (g) => g.folder.id === hookFolderId,
      );
      if (!stillValid) {
        const nextId = authorizedFolders[0]?.folder.id ?? '';
        hookFolderIdRef.current = nextId;
        setHookFolderId(nextId);
        setHookList(null);
        setHooksError(null);
        setConfirmDeleteHookId(null);
      }
    } else if (!hookFolderId && authorizedFolders[0]) {
      setHookFolderId(authorizedFolders[0].folder.id);
    }
  }, [authorizedFolders, hookScope, hookFolderId]);

  const loadCrons = useCallback(
    async (appendCursor?: string) => {
      const seq = ++cronSeqRef.current;
      const startMutation = cronMutationSeqRef.current;
      setCronLoading(true);
      try {
        const page = await cliBridges.listCronDefinitions({
          limit: 20,
          ...(appendCursor ? { cursor: appendCursor } : {}),
        });
        if (
          seq !== cronSeqRef.current ||
          cronMutationSeqRef.current !== startMutation
        )
          return;
        setCrons((prev) =>
          appendCursor ? [...prev, ...page.items] : page.items,
        );
        setCronHasMore(page.hasMore);
        setCronNextCursor(page.nextCursor);
      } catch (err) {
        if (seq !== cronSeqRef.current) return;
        setBanner({
          ok: false,
          text: err instanceof Error ? err.message : '读取定时任务失败',
        });
      } finally {
        if (seq === cronSeqRef.current) setCronLoading(false);
      }
    },
    [cliBridges],
  );

  const loadCronRuns = useCallback(
    async (
      cronId: string,
      options?: {
        readonly appendCursor?: string;
        readonly backgroundRefresh?: boolean;
      },
    ) => {
      const appendCursor = options?.appendCursor;
      const backgroundRefresh = options?.backgroundRefresh === true;
      if (backgroundRefresh) {
        if (runsCronIdRef.current !== cronId || cronRunsLoadingRef.current)
          return;
        const startUserGen = cronRunsUserPageGenRef.current;
        try {
          const page = await cliBridges.listCronRuns(cronId, { limit: 15 });
          if (
            runsCronIdRef.current !== cronId ||
            cronRunsUserPageGenRef.current !== startUserGen
          ) {
            return;
          }
          setCronRuns((prev) => {
            if (prev.length === 0) return page.items;
            const seen = new Set(page.items.map((r) => r.runId));
            return [...page.items, ...prev.filter((r) => !seen.has(r.runId))];
          });
          setCronRunsHasMore((prev) => prev || page.hasMore);
          setCronRunsCursor((prev) => prev ?? page.nextCursor);
        } catch {
          // Background refresh failure is non-fatal; keep currently loaded history.
        }
        return;
      }

      const seq = ++cronRunsSeqRef.current;
      cronRunsUserPageGenRef.current += 1;
      runsCronIdRef.current = cronId;
      setRunsCronId(cronId);
      setCronRunsLoading(true);
      if (!appendCursor) {
        setCronRuns([]);
        setCronRunsCursor(undefined);
        setCronRunsHasMore(false);
      }
      try {
        const page = await cliBridges.listCronRuns(cronId, {
          limit: 15,
          ...(appendCursor ? { cursor: appendCursor } : {}),
        });
        if (seq !== cronRunsSeqRef.current || runsCronIdRef.current !== cronId)
          return;
        setCronRuns((prev) =>
          appendCursor ? [...prev, ...page.items] : page.items,
        );
        setCronRunsHasMore(page.hasMore);
        setCronRunsCursor(page.nextCursor);
      } catch (err) {
        if (seq !== cronRunsSeqRef.current || runsCronIdRef.current !== cronId)
          return;
        setBanner({
          ok: false,
          text: err instanceof Error ? err.message : '读取运行记录失败',
        });
      } finally {
        if (seq === cronRunsSeqRef.current) setCronRunsLoading(false);
      }
    },
    [cliBridges],
  );

  const loadHooks = useCallback(
    async (overrideRef?: CliHookScopeRef): Promise<boolean> => {
      const target = overrideRef ?? currentHookScopeRef();
      if (!target) {
        setHookList(null);
        setHooksError(null);
        setHooksLoading(false);
        return false;
      }
      const key = hookScopeKey(target);
      const seq = (hooksSeqByKeyRef.current[key] ?? 0) + 1;
      hooksSeqByKeyRef.current[key] = seq;
      const startMutation = hooksMutationSeqByKeyRef.current[key] ?? 0;
      setHooksLoading(true);
      setHooksError(null);
      try {
        const list = await cliBridges.listHooks(target);
        if (
          seq !== hooksSeqByKeyRef.current[key] ||
          (hooksMutationSeqByKeyRef.current[key] ?? 0) !== startMutation ||
          !isSameHookScope(currentHookScopeRef(), target)
        ) {
          return false;
        }
        setHookList(list);
        setHooksError(null);
        return true;
      } catch (err) {
        if (
          seq !== hooksSeqByKeyRef.current[key] ||
          (hooksMutationSeqByKeyRef.current[key] ?? 0) !== startMutation ||
          !isSameHookScope(currentHookScopeRef(), target)
        ) {
          return false;
        }
        const msg = err instanceof Error ? err.message : '读取自动化钩子失败';
        setHookList(null);
        setHooksError(msg);
        setBanner({ ok: false, text: msg });
        return false;
      } finally {
        if (
          seq === hooksSeqByKeyRef.current[key] &&
          isSameHookScope(currentHookScopeRef(), target)
        ) {
          setHooksLoading(false);
        }
      }
    },
    [cliBridges, currentHookScopeRef, isSameHookScope],
  );

  const loadRoleMemory = useCallback(
    async (
      role: CliMemoryRole,
      preserveDraft = true,
    ): Promise<{ readonly profileOk: boolean; readonly topicsOk: boolean }> => {
      const seq = ++roleLoadSeqRef.current[role];
      const startEditVer = agentEditVerRef.current[role];
      const startSaveVer = agentSaveVerRef.current[role];

      // Invalidate any in-flight topic inspect and clear stale detail for this role.
      topicInspectSeqRef.current += 1;
      setConfirmDeleteTopicId(null);
      setSelectedTopic((prev) => (prev && prev.role === role ? null : prev));
      setAgentProfilesByRole((prev) => ({
        ...prev,
        [role]: { ...prev[role], loading: true, error: null },
      }));
      setTopicsByRole((prev) => ({
        ...prev,
        [role]: { ...prev[role], loading: true, error: null },
      }));

      const [profileOutcome, topicsOutcome] = await Promise.allSettled([
        cliBridges.getAgentMemory(role),
        cliBridges.listMemoryTopics(role),
      ]);

      if (seq !== roleLoadSeqRef.current[role]) {
        return { profileOk: false, topicsOk: false };
      }

      let profileOk = false;
      let topicsOk = false;

      if (profileOutcome.status === 'fulfilled') {
        profileOk = true;
        const serverContent = profileOutcome.value.content;
        const canApplyContent =
          agentEditVerRef.current[role] === startEditVer &&
          agentSaveVerRef.current[role] === startSaveVer &&
          (!preserveDraft || !agentDirtyRef.current[role]);

        setAgentProfilesByRole((prev) => ({
          ...prev,
          [role]: {
            content: canApplyContent ? serverContent : prev[role].content,
            ready: true,
            loading: false,
            error: null,
          },
        }));
        if (canApplyContent) {
          agentDirtyRef.current[role] = false;
        }
      } else {
        const msg =
          profileOutcome.reason instanceof Error
            ? profileOutcome.reason.message
            : '读取角色资料失败';
        setAgentProfilesByRole((prev) => ({
          ...prev,
          [role]: {
            ...prev[role],
            loading: false,
            error: msg,
          },
        }));
        if (memoryRoleRef.current === role) {
          setBanner({ ok: false, text: msg });
        }
      }

      if (topicsOutcome.status === 'fulfilled') {
        topicsOk = true;
        setTopicsByRole((prev) => ({
          ...prev,
          [role]: {
            items: topicsOutcome.value,
            ready: true,
            loading: false,
            error: null,
          },
        }));
      } else {
        const msg =
          topicsOutcome.reason instanceof Error
            ? topicsOutcome.reason.message
            : '读取记忆话题失败';
        setTopicsByRole((prev) => ({
          ...prev,
          [role]: {
            ...prev[role],
            loading: false,
            error: msg,
          },
        }));
        if (
          memoryRoleRef.current === role &&
          profileOutcome.status === 'fulfilled'
        ) {
          setBanner({ ok: false, text: msg });
        }
      }

      return { profileOk, topicsOk };
    },
    [cliBridges],
  );

  const loadMemoryAll = useCallback(
    async (preserveDrafts = true) => {
      const seq = ++memorySeqRef.current;
      const startConfigMutation = memoryConfigMutationSeqRef.current;
      const startUserEditVer = userProfileEditVerRef.current;
      const startUserSaveVer = userProfileSaveVerRef.current;
      const activeRole = memoryRoleRef.current;
      const startRoleSwitchGen = roleSwitchGenRef.current;
      const startRoleLoadSeq = roleLoadSeqRef.current[activeRole];

      setMemoryLoading(true);
      setUserProfileError(null);
      try {
        const [cfgOutcome, userOutcome] = await Promise.allSettled([
          cliBridges.getMemoryConfig(),
          cliBridges.getUserMemory(),
        ]);
        if (seq !== memorySeqRef.current) return;

        if (cfgOutcome.status === 'fulfilled') {
          if (memoryConfigMutationSeqRef.current === startConfigMutation) {
            setMemoryState(cfgOutcome.value);
          }
        } else {
          setBanner({
            ok: false,
            text:
              cfgOutcome.reason instanceof Error
                ? cfgOutcome.reason.message
                : '读取记忆配置失败',
          });
        }

        if (userOutcome.status === 'fulfilled') {
          const canApplyUser =
            userProfileEditVerRef.current === startUserEditVer &&
            userProfileSaveVerRef.current === startUserSaveVer &&
            (!preserveDrafts || !userProfileDirtyRef.current);
          if (canApplyUser) {
            setUserProfileText(userOutcome.value.content);
            userProfileDirtyRef.current = false;
          }
          setUserProfileReady(true);
          setUserProfileError(null);
        } else {
          const msg =
            userOutcome.reason instanceof Error
              ? userOutcome.reason.message
              : '读取个人资料失败';
          setUserProfileError(msg);
          setBanner({ ok: false, text: msg });
        }

        // Only continue to role stage if the user has not switched roles or started a newer role load.
        if (
          seq === memorySeqRef.current &&
          memoryRoleRef.current === activeRole &&
          roleSwitchGenRef.current === startRoleSwitchGen &&
          roleLoadSeqRef.current[activeRole] === startRoleLoadSeq
        ) {
          await loadRoleMemory(activeRole, preserveDrafts);
        }
      } finally {
        if (seq === memorySeqRef.current) setMemoryLoading(false);
      }
    },
    [cliBridges, loadRoleMemory],
  );

  useEffect(() => {
    if (!visible) return;
    if (tab === 'cron') void loadCrons();
    else if (tab === 'memory') void loadMemoryAll(true);
  }, [visible, tab, loadCrons, loadMemoryAll]);

  useEffect(() => {
    if (!visible || tab !== 'hooks') return;
    const target: CliHookScopeRef | undefined =
      hookScope === 'user'
        ? { scope: 'user' }
        : hookFolderId
          ? { scope: 'project', folderId: hookFolderId }
          : undefined;
    void loadHooks(target);
  }, [visible, tab, hookScope, hookFolderId, loadHooks]);

  // --- Cron handlers ---
  function openCreateCronEditor() {
    setCronEditor({
      mode: 'create',
      name: '',
      prompt: '',
      scheduleKind: 'recurring',
      runAtLocal: toDateTimeLocalValue(Date.now() + 30 * 60_000),
      expression: '0 9 * * *',
      timezone: defaultTimezone(),
      maxRunsText: '',
      sessionChoice: 'new',
      modelValue: '',
      enabled: true,
      nameTouched: false,
      promptTouched: false,
      scheduleTouched: false,
      sessionTargetTouched: false,
      modelTouched: false,
      enabledTouched: false,
    });
  }

  function openEditCronEditor(item: CliCronDefinition) {
    const currentConv = activeConversationId ?? 'bunny';
    const existingSessionId =
      item.sessionTarget.mode === 'sessionId'
        ? item.sessionTarget.sessionId
        : undefined;
    const sessionChoice: CronSessionChoice =
      item.sessionTarget.mode === 'new'
        ? 'new'
        : existingSessionId === currentConv
          ? 'current'
          : 'existing';
    setCronEditor({
      mode: 'edit',
      cronId: item.cronId,
      name: item.name,
      prompt: item.prompt,
      scheduleKind: item.schedule.kind,
      runAtLocal:
        item.schedule.kind === 'once'
          ? toDateTimeLocalValue(item.schedule.runAtMs)
          : toDateTimeLocalValue(Date.now() + 30 * 60_000),
      expression:
        item.schedule.kind === 'recurring'
          ? item.schedule.expression
          : '0 9 * * *',
      timezone:
        item.schedule.kind === 'recurring'
          ? item.schedule.timezone
          : defaultTimezone(),
      maxRunsText:
        item.schedule.kind === 'recurring' &&
        item.schedule.maxRuns !== undefined
          ? String(item.schedule.maxRuns)
          : '',
      sessionChoice,
      ...(existingSessionId ? { existingSessionId } : {}),
      modelValue: item.model ? encodeModelRef(item.model) : '',
      enabled: item.enabled,
      nameTouched: false,
      promptTouched: false,
      scheduleTouched: false,
      sessionTargetTouched: false,
      modelTouched: false,
      enabledTouched: false,
    });
  }

  function buildValidatedSchedule(
    editor: CronEditorState,
  ): CliCronInput['schedule'] | null {
    if (editor.scheduleKind === 'once') {
      const runAtMs = Date.parse(editor.runAtLocal);
      if (!Number.isFinite(runAtMs)) {
        report(false, '请选择有效的执行时间');
        return null;
      }
      return { kind: 'once', runAtMs };
    }
    const expression = editor.expression.trim();
    const timezone = editor.timezone.trim() || defaultTimezone();
    if (!expression) {
      report(false, '请填写周期计划表达式（如 0 9 * * *）');
      return null;
    }
    let maxRuns: number | undefined;
    if (editor.maxRunsText.trim() !== '') {
      const parsed = Number(editor.maxRunsText.trim());
      if (!Number.isInteger(parsed) || parsed <= 0) {
        report(false, '最大执行次数请填写正整数，或留空表示不限');
        return null;
      }
      maxRuns = parsed;
    }
    return {
      kind: 'recurring',
      expression,
      timezone,
      ...(maxRuns !== undefined ? { maxRuns } : {}),
    };
  }

  function resolveSessionTarget(
    editor: CronEditorState,
  ): CliCronInput['sessionTarget'] {
    if (editor.sessionChoice === 'new') return { mode: 'new' };
    if (editor.sessionChoice === 'existing' && editor.existingSessionId) {
      return { mode: 'sessionId', sessionId: editor.existingSessionId };
    }
    return { mode: 'sessionId', sessionId: activeConversationId ?? 'bunny' };
  }

  async function handleSaveCron() {
    if (!cronEditor || cronBusy) return;
    const name = cronEditor.name.trim();
    const prompt = cronEditor.prompt.trim();
    if (!name || !prompt) {
      report(false, '请填写任务名称与执行指令');
      return;
    }

    if (cronEditor.mode === 'edit' && cronEditor.cronId) {
      const patch: {
        name?: string;
        prompt?: string;
        schedule?: CliCronInput['schedule'];
        sessionTarget?: CliCronInput['sessionTarget'];
        model?: ModelRef | null;
        enabled?: boolean;
      } = {};
      let hasChange = false;

      if (cronEditor.nameTouched) {
        patch.name = name;
        hasChange = true;
      }
      if (cronEditor.promptTouched) {
        patch.prompt = prompt;
        hasChange = true;
      }
      if (cronEditor.scheduleTouched) {
        const schedule = buildValidatedSchedule(cronEditor);
        if (!schedule) return;
        patch.schedule = schedule;
        hasChange = true;
      }
      if (cronEditor.sessionTargetTouched) {
        patch.sessionTarget = resolveSessionTarget(cronEditor);
        hasChange = true;
      }
      if (cronEditor.sessionChoice === 'new' && cronEditor.modelTouched) {
        patch.model = cronEditor.modelValue
          ? (decodeModelRef(cronEditor.modelValue) ?? null)
          : null;
        hasChange = true;
      }
      if (cronEditor.enabledTouched) {
        patch.enabled = cronEditor.enabled;
        hasChange = true;
      }

      if (!hasChange) {
        setCronEditor(null);
        report(true, '未检测到修改');
        return;
      }

      setCronBusy(true);
      cronMutationSeqRef.current += 1;
      try {
        await cliBridges.updateCronDefinition(cronEditor.cronId, patch);
        cronMutationSeqRef.current += 1;
        delete pendingTriggerReqIdRef.current[cronEditor.cronId];
        report(true, `已更新定时任务「${name}」`);
        setCronEditor(null);
        await loadCrons();
      } catch (err) {
        report(false, err instanceof Error ? err.message : '保存定时任务失败');
      } finally {
        setCronBusy(false);
      }
      return;
    }

    const schedule = buildValidatedSchedule(cronEditor);
    if (!schedule) return;
    const sessionTarget = resolveSessionTarget(cronEditor);
    const model =
      cronEditor.sessionChoice === 'new' && cronEditor.modelValue
        ? decodeModelRef(cronEditor.modelValue)
        : undefined;

    const payload: CliCronInput = {
      name,
      prompt,
      schedule,
      sessionTarget,
      ...(model !== undefined ? { model } : {}),
      enabled: cronEditor.enabled,
    };

    setCronBusy(true);
    cronMutationSeqRef.current += 1;
    try {
      await cliBridges.createCronDefinition(payload);
      cronMutationSeqRef.current += 1;
      report(true, `已创建定时任务「${name}」`);
      setCronEditor(null);
      await loadCrons();
    } catch (err) {
      report(false, err instanceof Error ? err.message : '创建定时任务失败');
    } finally {
      setCronBusy(false);
    }
  }

  async function handleToggleCron(item: CliCronDefinition, enabled: boolean) {
    if (cronBusy) return;
    setCronBusy(true);
    cronMutationSeqRef.current += 1;
    try {
      const updated = await cliBridges.setCronEnabled(item.cronId, enabled);
      cronMutationSeqRef.current += 1;
      setCrons((prev) =>
        prev.map((entry) =>
          entry.cronId === updated.cronId ? updated : entry,
        ),
      );
      setCronEditor((prev) =>
        prev &&
        prev.mode === 'edit' &&
        prev.cronId === updated.cronId &&
        !prev.enabledTouched
          ? { ...prev, enabled: updated.enabled }
          : prev,
      );
      report(
        true,
        enabled
          ? `已启用定时任务「${updated.name}」`
          : `已暂停定时任务「${updated.name}」`,
      );
    } catch (err) {
      report(
        false,
        err instanceof Error ? err.message : '切换定时任务状态失败',
      );
    } finally {
      setCronBusy(false);
    }
  }

  async function handleTriggerCron(item: CliCronDefinition) {
    if (cronBusy) return;
    const existing = pendingTriggerReqIdRef.current[item.cronId];
    const requestId =
      existing && existing.updatedAtMs === item.updatedAtMs
        ? existing.requestId
        : nextClientRequestId('cron-run');
    pendingTriggerReqIdRef.current[item.cronId] = {
      requestId,
      updatedAtMs: item.updatedAtMs,
    };
    setCronBusy(true);
    try {
      const run = await cliBridges.triggerCronRun(item.cronId, requestId);
      delete pendingTriggerReqIdRef.current[item.cronId];
      if (runsCronIdRef.current === item.cronId) {
        await loadCronRuns(item.cronId, { backgroundRefresh: true });
      }
      report(
        run.status !== 'failed',
        run.status === 'delivered'
          ? `已投递「${item.name}」到后台执行（仅表示已投递，不代表已完成）`
          : run.status === 'pending'
            ? `已提交「${item.name}」，等待后台投递`
            : `手动触发「${item.name}」投递失败${run.errorCode ? `（${run.errorCode}）` : ''}`,
      );
    } catch (err) {
      // Keep requestId tied to this updatedAtMs so retrying the unchanged task reuses idempotency key.
      report(
        false,
        err instanceof Error
          ? err.message
          : '触发定时任务失败，重试将沿用原请求防重',
      );
    } finally {
      setCronBusy(false);
    }
  }

  async function handleDeleteCron(item: CliCronDefinition) {
    if (cronBusy) return;
    setCronBusy(true);
    cronMutationSeqRef.current += 1;
    try {
      await cliBridges.deleteCronDefinition(item.cronId);
      cronMutationSeqRef.current += 1;
      delete pendingTriggerReqIdRef.current[item.cronId];
      setConfirmDeleteCronId(null);
      if (runsCronIdRef.current === item.cronId) {
        runsCronIdRef.current = null;
        cronRunsSeqRef.current += 1;
        setRunsCronId(null);
      }
      setCronEditor((prev) =>
        prev && prev.mode === 'edit' && prev.cronId === item.cronId
          ? null
          : prev,
      );
      await loadCrons();
      report(true, `已删除定时任务「${item.name}」`);
    } catch (err) {
      report(false, err instanceof Error ? err.message : '删除定时任务失败');
    } finally {
      setCronBusy(false);
    }
  }

  // --- Hooks handlers ---
  const activeHookScopeRef: CliHookScopeRef | null =
    hookScope === 'user'
      ? { scope: 'user' }
      : hookFolderId
        ? { scope: 'project', folderId: hookFolderId }
        : null;
  const matchedHookList = isHookListMatchingScope(hookList, activeHookScopeRef)
    ? hookList
    : null;
  const selectedProjectGrant =
    hookScope === 'project'
      ? authorizedFolders.find((g) => g.folder.id === hookFolderId)
      : undefined;
  const projectReadOnly =
    hookScope === 'project' &&
    selectedProjectGrant !== undefined &&
    selectedProjectGrant.access !== 'read-write';

  function bumpHookMutationSeq(ref: CliHookScopeRef): void {
    const key = hookScopeKey(ref);
    hooksMutationSeqByKeyRef.current[key] =
      (hooksMutationSeqByKeyRef.current[key] ?? 0) + 1;
  }

  function handleSelectHookScope(nextScope: CliHookScope) {
    if (nextScope === hookScope) return;
    hookScopeRef.current = nextScope;
    setHookScope(nextScope);
    setHookList(null);
    setHooksError(null);
    setConfirmDeleteHookId(null);
    setConfirmUpgradeHookFolder(false);
  }

  function handleSelectHookFolder(nextFolderId: string) {
    if (nextFolderId === hookFolderId) return;
    hookFolderIdRef.current = nextFolderId;
    setHookFolderId(nextFolderId);
    setHookList(null);
    setHooksError(null);
    setConfirmDeleteHookId(null);
    setConfirmUpgradeHookFolder(false);
  }

  async function handleUpgradeSelectedHookFolder() {
    if (!onUpdateFolderAccess || !selectedProjectGrant || upgradingHookFolder)
      return;
    setUpgradingHookFolder(true);
    try {
      const ok = await onUpdateFolderAccess(
        selectedProjectGrant.folder,
        'read-write',
      );
      if (ok !== false) {
        setConfirmUpgradeHookFolder(false);
        report(
          true,
          `已将 @${selectedProjectGrant.folder.name} 升级为读写授权，现在可以管理该项目钩子`,
        );
      }
    } finally {
      setUpgradingHookFolder(false);
    }
  }

  async function handleHookRevisionConflict(
    scopeRef: CliHookScopeRef,
    message: string,
  ) {
    if (!isSameHookScope(currentHookScopeRef(), scopeRef)) {
      report(false, '钩子配置版本已变化，原修改未提交。');
      return;
    }
    const refreshed = await loadHooks(scopeRef);
    if (refreshed) {
      report(false, message);
    } else if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
      report(false, '钩子配置版本已变化，原修改未提交，请刷新列表后重试。');
    }
  }

  async function handleToggleHookScope(enabled: boolean) {
    const currentRef = currentHookScopeRef();
    if (
      !isHookListMatchingScope(hookList, currentRef) ||
      hooksBusy ||
      projectReadOnly
    )
      return;
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' };
    setHooksBusy(true);
    bumpHookMutationSeq(scopeRef);
    try {
      const updated = await cliBridges.setHookScopeEnabled({
        ...scopeRef,
        expectedRevision: hookList.revision,
        enabled,
      });
      bumpHookMutationSeq(scopeRef);
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated);
        setHooksError(null);
      }
      report(
        true,
        enabled ? '已开启当前范围的自动化钩子' : '已关闭当前范围的自动化钩子',
      );
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await handleHookRevisionConflict(
          scopeRef,
          '钩子配置已在别处变更，已为你刷新最新列表，请重新确认',
        );
      } else {
        report(
          false,
          err instanceof Error ? err.message : '切换钩子总开关失败',
        );
      }
    } finally {
      setHooksBusy(false);
    }
  }

  async function handleCreateHook() {
    const currentRef = currentHookScopeRef();
    if (
      !isHookListMatchingScope(hookList, currentRef) ||
      hooksBusy ||
      hooksLoading ||
      projectReadOnly
    ) {
      return;
    }
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' };
    const expectedRevision = hookList.revision;
    setHooksBusy(true);
    try {
      const edit = await cliBridges.beginHookEdit(
        scopeRef.scope,
        undefined,
        scopeRef.scope === 'project' ? scopeRef.folderId : undefined,
      );
      if (!edit) return;
      if (!isSameHookScope(currentHookScopeRef(), scopeRef)) return;
      bumpHookMutationSeq(scopeRef);
      const updated = await cliBridges.createHook({
        ...scopeRef,
        expectedRevision,
        edit,
      });
      bumpHookMutationSeq(scopeRef);
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated);
        setHooksError(null);
      }
      report(true, '已添加自动化钩子');
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await handleHookRevisionConflict(
          scopeRef,
          '钩子配置版本已变化，已为你刷新最新列表，请重新编辑保存',
        );
      } else {
        report(
          false,
          err instanceof Error ? err.message : '创建自动化钩子失败',
        );
      }
    } finally {
      setHooksBusy(false);
    }
  }

  async function handleEditHook(entry: CliHookEntry) {
    const currentRef = currentHookScopeRef();
    if (
      !isHookListMatchingScope(hookList, currentRef) ||
      hooksBusy ||
      hooksLoading ||
      projectReadOnly
    ) {
      return;
    }
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' };
    const expectedRevision = hookList.revision;
    setHooksBusy(true);
    try {
      const edit = await cliBridges.beginHookEdit(
        scopeRef.scope,
        entry.hookId,
        scopeRef.scope === 'project' ? scopeRef.folderId : undefined,
      );
      if (!edit) return;
      if (!isSameHookScope(currentHookScopeRef(), scopeRef)) return;
      bumpHookMutationSeq(scopeRef);
      const updated = await cliBridges.updateHook({
        ...scopeRef,
        expectedRevision,
        hookId: entry.hookId,
        edit,
      });
      bumpHookMutationSeq(scopeRef);
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated);
        setHooksError(null);
      }
      report(true, '自动化钩子已更新');
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await handleHookRevisionConflict(
          scopeRef,
          '钩子配置版本已变化，已为你刷新最新列表，请重新编辑保存',
        );
      } else {
        report(
          false,
          err instanceof Error ? err.message : '更新自动化钩子失败',
        );
      }
    } finally {
      setHooksBusy(false);
    }
  }

  async function handleToggleHook(entry: CliHookEntry, enabled: boolean) {
    const currentRef = currentHookScopeRef();
    if (
      !isHookListMatchingScope(hookList, currentRef) ||
      hooksBusy ||
      projectReadOnly
    )
      return;
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' };
    setHooksBusy(true);
    bumpHookMutationSeq(scopeRef);
    try {
      const updated = await cliBridges.setHookEnabled({
        ...scopeRef,
        expectedRevision: hookList.revision,
        hookId: entry.hookId,
        enabled,
      });
      bumpHookMutationSeq(scopeRef);
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated);
        setHooksError(null);
      }
      report(true, enabled ? '已启用该钩子' : '已停用该钩子');
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await handleHookRevisionConflict(
          scopeRef,
          '钩子配置版本已变化，已为你刷新最新列表，请重试',
        );
      } else {
        report(false, err instanceof Error ? err.message : '切换钩子状态失败');
      }
    } finally {
      setHooksBusy(false);
    }
  }

  async function handleDeleteHook(entry: CliHookEntry) {
    const currentRef = currentHookScopeRef();
    if (
      !isHookListMatchingScope(hookList, currentRef) ||
      hooksBusy ||
      projectReadOnly
    )
      return;
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' };
    setHooksBusy(true);
    bumpHookMutationSeq(scopeRef);
    try {
      const updated = await cliBridges.deleteHook({
        ...scopeRef,
        expectedRevision: hookList.revision,
        hookId: entry.hookId,
      });
      bumpHookMutationSeq(scopeRef);
      setConfirmDeleteHookId(null);
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated);
        setHooksError(null);
      }
      report(true, '已删除该自动化钩子');
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await handleHookRevisionConflict(
          scopeRef,
          '钩子配置版本已变化，已为你刷新最新列表，请再次确认删除',
        );
      } else {
        report(false, err instanceof Error ? err.message : '删除钩子失败');
      }
    } finally {
      setHooksBusy(false);
    }
  }

  // --- Memory handlers ---
  const currentRoleProfile = agentProfilesByRole[memoryRole];
  const currentRoleTopics = topicsByRole[memoryRole];

  async function handlePatchMemoryConfig(change: CliMemoryChange) {
    if (memoryBusy) return;
    const mutationSeq = ++memoryConfigMutationSeqRef.current;
    setMemoryBusy(true);
    try {
      const updated = await cliBridges.updateMemoryConfig(change);
      if (memoryConfigMutationSeqRef.current === mutationSeq) {
        setMemoryState(updated);
      }
      report(true, '记忆开关配置已保存');
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存记忆开关失败');
    } finally {
      setMemoryBusy(false);
    }
  }

  async function handleSaveUserProfile() {
    if (memoryBusy || !userProfileReady || userProfileError) return;
    const saveEditVer = userProfileEditVerRef.current;
    const contentToSave = userProfileText;
    userProfileSaveVerRef.current += 1;
    setMemoryBusy(true);
    try {
      const saved = await cliBridges.writeUserMemory(contentToSave);
      userProfileSaveVerRef.current += 1;
      if (userProfileEditVerRef.current === saveEditVer) {
        setUserProfileText(saved.content);
        userProfileDirtyRef.current = false;
      }
      report(true, '个人资料已保存');
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存个人资料失败');
    } finally {
      setMemoryBusy(false);
    }
  }

  async function handleSaveAgentProfile() {
    if (memoryBusy) return;
    const targetRole = memoryRoleRef.current;
    const roleState = agentProfilesByRoleRef.current[targetRole];
    if (!roleState.ready || roleState.loading || roleState.error) return;

    const saveEditVer = agentEditVerRef.current[targetRole];
    const contentToSave = roleState.content;
    agentSaveVerRef.current[targetRole] += 1;
    setMemoryBusy(true);
    try {
      const saved = await cliBridges.writeAgentMemory(
        targetRole,
        contentToSave,
      );
      agentSaveVerRef.current[targetRole] += 1;
      if (agentEditVerRef.current[targetRole] === saveEditVer) {
        setAgentProfilesByRole((prev) => ({
          ...prev,
          [targetRole]: {
            ...prev[targetRole],
            content: saved.content,
            ready: true,
            error: null,
          },
        }));
        agentDirtyRef.current[targetRole] = false;
      }
      report(true, `已保存「${MEMORY_ROLE_LABELS[targetRole]}」资料`);
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存角色资料失败');
    } finally {
      setMemoryBusy(false);
    }
  }

  async function handleSwitchMemoryRole(nextRole: CliMemoryRole) {
    if (nextRole === memoryRole) return;
    roleSwitchGenRef.current += 1;
    memoryRoleRef.current = nextRole;
    setMemoryRole(nextRole);
    setConfirmDeleteTopicId(null);
    setSelectedTopic((prev) => (prev && prev.role === nextRole ? prev : null));
    await loadRoleMemory(nextRole, true);
  }

  async function handleInspectTopic(topic: CliMemoryTopic) {
    if (memoryBusy || currentRoleTopics.error) return;
    const targetRole = memoryRoleRef.current;
    const switchGen = roleSwitchGenRef.current;
    const inspectSeq = ++topicInspectSeqRef.current;
    setMemoryBusy(true);
    try {
      const detail = await cliBridges.getMemoryTopic(targetRole, topic.topicId);
      if (
        inspectSeq === topicInspectSeqRef.current &&
        memoryRoleRef.current === targetRole &&
        roleSwitchGenRef.current === switchGen
      ) {
        setSelectedTopic({ role: targetRole, detail });
      }
    } catch (err) {
      if (
        inspectSeq === topicInspectSeqRef.current &&
        memoryRoleRef.current === targetRole
      ) {
        report(false, err instanceof Error ? err.message : '读取记忆话题失败');
      }
    } finally {
      setMemoryBusy(false);
    }
  }

  async function handleDeleteTopic(topic: CliMemoryTopic) {
    if (memoryBusy || currentRoleTopics.error) return;
    const targetRole = memoryRoleRef.current;
    setMemoryBusy(true);
    try {
      await cliBridges.deleteMemoryTopic(targetRole, topic.topicId);
      setConfirmDeleteTopicId(null);
      setSelectedTopic((prev) =>
        prev &&
        prev.role === targetRole &&
        prev.detail.topicId === topic.topicId
          ? null
          : prev,
      );
      // Immediately remove the deleted topic from cached items so a failed refresh cannot resurrect it.
      setTopicsByRole((prev) => ({
        ...prev,
        [targetRole]: {
          ...prev[targetRole],
          items: prev[targetRole].items.filter(
            (item) => item.topicId !== topic.topicId,
          ),
        },
      }));
      const { topicsOk } = await loadRoleMemory(targetRole, true);
      if (topicsOk) {
        report(true, `已删除话题「${topic.name}」`);
      } else {
        report(
          false,
          `已删除话题「${topic.name}」，但话题列表刷新失败，请点击重新加载`,
        );
      }
    } catch (err) {
      report(false, err instanceof Error ? err.message : '删除记忆话题失败');
    } finally {
      setMemoryBusy(false);
    }
  }

  return (
    <div className="account-center">
      <div className="setting-action" style={{ marginTop: 0 }}>
        <h3>定时、钩子与记忆</h3>
      </div>
      <div className="account-actions">
        <div
          className="delivery-switch"
          role="tablist"
          aria-label="高级能力分类"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'cron'}
            onClick={() => setTab('cron')}
          >
            {tab === 'cron' && (
              <MotionSwitchPill layoutId={`${bridgesTabsPillId}-pill`} />
            )}
            <span className="motion-switch-label">定时任务</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'hooks'}
            onClick={() => setTab('hooks')}
          >
            {tab === 'hooks' && (
              <MotionSwitchPill layoutId={`${bridgesTabsPillId}-pill`} />
            )}
            <span className="motion-switch-label">自动化钩子</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'memory'}
            onClick={() => setTab('memory')}
          >
            {tab === 'memory' && (
              <MotionSwitchPill layoutId={`${bridgesTabsPillId}-pill`} />
            )}
            <span className="motion-switch-label">资料与记忆</span>
          </button>
        </div>
      </div>

      {banner && (
        <div
          className="account-banner"
          role="status"
          data-tone={banner.ok ? 'ok' : 'error'}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            className="icon-xs"
            aria-label="关闭提示"
            onClick={() => setBanner(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* ---------------- TAB 1: CRON V2 ---------------- */}
      {tab === 'cron' && (
        <div className="account-card">
          <div className="account-card-head">
            <strong>
              <Clock size={14} /> 定时任务
            </strong>
            <button
              type="button"
              className="mini-btn ml-auto"
              disabled={cronLoading}
              onClick={() => void loadCrons()}
            >
              <RefreshCw size={12} /> {cronLoading ? '刷新中…' : '刷新'}
            </button>
            <button
              type="button"
              className="mini-btn primary-soft"
              disabled={cronBusy}
              onClick={openCreateCronEditor}
            >
              <Plus size={12} /> 新建任务
            </button>
          </div>
          <p className="account-hint">
            按设定时间自动向指定对话或新会话发起任务；状态「已投递」仅表示已交后台调度，不代表任务已完成。
          </p>

          {crons.length === 0 ? (
            <p className="account-hint">尚未创建定时任务。</p>
          ) : (
            <div className="provider-list">
              {crons.map((item) => {
                const confirming = confirmDeleteCronId === item.cronId;
                const scheduleText =
                  item.schedule.kind === 'once'
                    ? `一次性 · ${formatDateTime(item.schedule.runAtMs)}`
                    : `周期 · ${item.schedule.expression}（${item.schedule.timezone}${item.schedule.maxRuns ? `，最多 ${item.schedule.maxRuns} 次` : ''}）`;
                const targetText =
                  item.sessionTarget.mode === 'new'
                    ? '每次新开会话'
                    : `指定会话（${formatShortConversationLabel(item.sessionTarget.sessionId)}）`;
                return (
                  <div key={item.cronId} className="provider-item">
                    <div className="provider-item-head">
                      <strong className="truncate">{item.name}</strong>
                      <label className="account-check ml-auto">
                        <input
                          type="checkbox"
                          checked={item.enabled}
                          disabled={cronBusy}
                          onChange={(e) =>
                            void handleToggleCron(item, e.target.checked)
                          }
                        />
                        <span>{item.enabled ? '已启用' : '已暂停'}</span>
                      </label>
                    </div>
                    <small>{scheduleText}</small>
                    <small>
                      目标：{targetText}
                      {item.sessionTarget.mode === 'new' && item.model
                        ? ` · 新会话模型：${item.model.modelId}`
                        : ''}
                      {item.nextRunAtMs
                        ? ` · 下次：${formatDateTime(item.nextRunAtMs)}`
                        : ''}
                    </small>
                    <div className="account-actions">
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={cronBusy}
                        onClick={() => void handleTriggerCron(item)}
                      >
                        <Play size={12} /> 立即运行
                      </button>
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={cronRunsLoading && runsCronId === item.cronId}
                        onClick={() => {
                          if (runsCronId === item.cronId) {
                            runsCronIdRef.current = null;
                            cronRunsSeqRef.current += 1;
                            setRunsCronId(null);
                            setCronRunsLoading(false);
                          } else {
                            void loadCronRuns(item.cronId);
                          }
                        }}
                      >
                        <History size={12} /> 运行记录
                      </button>
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={cronBusy}
                        onClick={() => openEditCronEditor(item)}
                      >
                        <Pencil size={12} /> 编辑
                      </button>
                      {confirming ? (
                        <>
                          <button
                            type="button"
                            className="mini-btn primary-soft"
                            disabled={cronBusy}
                            onClick={() => void handleDeleteCron(item)}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={cronBusy}
                            onClick={() => setConfirmDeleteCronId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="mini-btn"
                          disabled={cronBusy}
                          onClick={() => setConfirmDeleteCronId(item.cronId)}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                      )}
                    </div>

                    {runsCronId === item.cronId && (
                      <div className="candidate-box">
                        <small>最近投递记录（已投递不等于业务已完成）</small>
                        {cronRunsLoading && cronRuns.length === 0 ? (
                          <small>正在读取记录…</small>
                        ) : cronRuns.length === 0 ? (
                          <small>暂无运行记录。</small>
                        ) : (
                          <div className="provider-list">
                            {cronRuns.map((run) => (
                              <div key={run.runId} className="account-row">
                                <span className="provider-badge">
                                  {CRON_RUN_STATUS_LABELS[run.status]}
                                </span>
                                <small>
                                  {run.triggerSource === 'manual'
                                    ? '手动'
                                    : '定时'}{' '}
                                  · {formatDateTime(run.createdAtMs)}
                                  {run.status === 'failed' && run.errorCode
                                    ? ` · ${run.errorCode}`
                                    : ''}
                                </small>
                              </div>
                            ))}
                          </div>
                        )}
                        {cronRunsHasMore && cronRunsCursor && (
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={cronRunsLoading}
                            onClick={() =>
                              void loadCronRuns(item.cronId, {
                                appendCursor: cronRunsCursor,
                              })
                            }
                          >
                            加载更多记录
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {cronHasMore && cronNextCursor && (
            <button
              type="button"
              className="mini-btn"
              disabled={cronLoading}
              onClick={() => void loadCrons(cronNextCursor)}
            >
              加载更多任务
            </button>
          )}

          {cronEditor && (
            <div className="provider-editor">
              <div className="account-card-head">
                <strong>
                  {cronEditor.mode === 'edit' ? '编辑定时任务' : '新建定时任务'}
                </strong>
                <button
                  type="button"
                  className="icon-xs ml-auto"
                  aria-label="关闭定时任务表单"
                  onClick={() => setCronEditor(null)}
                >
                  <X size={13} />
                </button>
              </div>
              <label>
                任务名称
                <input
                  type="text"
                  className="composer-input"
                  placeholder="例如 每日早报整理"
                  value={cronEditor.name}
                  disabled={cronBusy}
                  onChange={(e) =>
                    setCronEditor((prev) =>
                      prev
                        ? { ...prev, name: e.target.value, nameTouched: true }
                        : prev,
                    )
                  }
                />
              </label>
              <label>
                执行指令
                <textarea
                  rows={2}
                  className="composer-input"
                  placeholder="写下到点时让 Bunny 执行的内容…"
                  value={cronEditor.prompt}
                  disabled={cronBusy}
                  onChange={(e) =>
                    setCronEditor((prev) =>
                      prev
                        ? {
                            ...prev,
                            prompt: e.target.value,
                            promptTouched: true,
                          }
                        : prev,
                    )
                  }
                />
              </label>
              <label>
                计划方式
                <select
                  value={cronEditor.scheduleKind}
                  disabled={cronBusy}
                  onChange={(e) =>
                    setCronEditor((prev) =>
                      prev
                        ? {
                            ...prev,
                            scheduleKind: e.target.value as
                              | 'once'
                              | 'recurring',
                            scheduleTouched: true,
                          }
                        : prev,
                    )
                  }
                >
                  <option value="recurring">周期重复</option>
                  <option value="once">一次性</option>
                </select>
              </label>
              {cronEditor.scheduleKind === 'once' ? (
                <label>
                  执行时间
                  <input
                    type="datetime-local"
                    className="composer-input"
                    value={cronEditor.runAtLocal}
                    disabled={cronBusy}
                    onChange={(e) =>
                      setCronEditor((prev) =>
                        prev
                          ? {
                              ...prev,
                              runAtLocal: e.target.value,
                              scheduleTouched: true,
                            }
                          : prev,
                      )
                    }
                  />
                </label>
              ) : (
                <>
                  <label>
                    周期表达式
                    <input
                      type="text"
                      className="composer-input"
                      placeholder="例如 0 9 * * *"
                      value={cronEditor.expression}
                      disabled={cronBusy}
                      onChange={(e) =>
                        setCronEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                expression: e.target.value,
                                scheduleTouched: true,
                              }
                            : prev,
                        )
                      }
                    />
                  </label>
                  <label>
                    时区
                    <input
                      type="text"
                      className="composer-input"
                      placeholder="例如 Asia/Shanghai"
                      value={cronEditor.timezone}
                      disabled={cronBusy}
                      onChange={(e) =>
                        setCronEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                timezone: e.target.value,
                                scheduleTouched: true,
                              }
                            : prev,
                        )
                      }
                    />
                  </label>
                  <label>
                    次数上限（可选）
                    <input
                      type="text"
                      className="composer-input"
                      placeholder="留空表示不限次数"
                      value={cronEditor.maxRunsText}
                      disabled={cronBusy}
                      onChange={(e) =>
                        setCronEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                maxRunsText: e.target.value,
                                scheduleTouched: true,
                              }
                            : prev,
                        )
                      }
                    />
                  </label>
                </>
              )}
              <label>
                执行会话
                <select
                  value={cronEditor.sessionChoice}
                  disabled={cronBusy}
                  onChange={(e) =>
                    setCronEditor((prev) =>
                      prev
                        ? {
                            ...prev,
                            sessionChoice: e.target.value as CronSessionChoice,
                            sessionTargetTouched: true,
                          }
                        : prev,
                    )
                  }
                >
                  <option value="new">每次新开会话</option>
                  <option value="current">
                    复用当前对话（
                    {formatShortConversationLabel(
                      activeConversationId ?? 'bunny',
                    )}
                    ）
                  </option>
                  {cronEditor.existingSessionId &&
                    cronEditor.existingSessionId !==
                      (activeConversationId ?? 'bunny') && (
                      <option value="existing">
                        保留原绑定会话（
                        {formatShortConversationLabel(
                          cronEditor.existingSessionId,
                        )}
                        ）
                      </option>
                    )}
                </select>
              </label>
              {cronEditor.sessionChoice === 'new' ? (
                (providers.length > 0 || cronEditor.modelValue !== '') && (
                  <label>
                    新会话指定模型（可选，仅新开会话生效）
                    <select
                      value={cronEditor.modelValue}
                      disabled={cronBusy}
                      onChange={(e) =>
                        setCronEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                modelValue: e.target.value,
                                modelTouched: true,
                              }
                            : prev,
                        )
                      }
                    >
                      <option value="">跟随默认模型</option>
                      {cronEditor.modelValue !== '' &&
                        !providers.some((p) =>
                          p.models.some(
                            (m) =>
                              encodeModelRef({
                                providerId: p.id,
                                modelId: m,
                              }) === cronEditor.modelValue,
                          ),
                        ) && (
                          <option value={cronEditor.modelValue}>
                            {decodeModelRef(cronEditor.modelValue)?.modelId ??
                              '已选模型'}
                            （当前配置）
                          </option>
                        )}
                      {providers
                        .filter((p) => p.models.length > 0)
                        .map((p) => (
                          <optgroup key={p.id} label={p.name}>
                            {p.models.map((modelId) => (
                              <option
                                key={encodeModelRef({
                                  providerId: p.id,
                                  modelId,
                                })}
                                value={encodeModelRef({
                                  providerId: p.id,
                                  modelId,
                                })}
                              >
                                {modelId}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                    </select>
                  </label>
                )
              ) : (
                <p className="account-hint">
                  复用已有会话时将沿用该会话当前模型；仅「每次新开会话」支持单独指定模型。
                </p>
              )}
              <label className="account-check">
                <input
                  type="checkbox"
                  checked={cronEditor.enabled}
                  disabled={cronBusy}
                  onChange={(e) =>
                    setCronEditor((prev) =>
                      prev
                        ? {
                            ...prev,
                            enabled: e.target.checked,
                            enabledTouched: true,
                          }
                        : prev,
                    )
                  }
                />
                <span>保存后立即启用</span>
              </label>
              <div className="account-actions justify-end">
                <button
                  type="button"
                  className="mini-btn"
                  disabled={cronBusy}
                  onClick={() => setCronEditor(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="mini-btn primary-soft"
                  disabled={
                    cronBusy ||
                    !cronEditor.name.trim() ||
                    !cronEditor.prompt.trim()
                  }
                  onClick={() => void handleSaveCron()}
                >
                  {cronBusy ? '保存中…' : '保存任务'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ---------------- TAB 2: HOOKS ---------------- */}
      {tab === 'hooks' && (
        <div className="account-card">
          <div className="account-card-head">
            <strong>
              <Webhook size={14} /> 自动化钩子
            </strong>
            <button
              type="button"
              className="mini-btn ml-auto"
              disabled={hooksLoading}
              onClick={() => void loadHooks()}
            >
              <RefreshCw size={12} /> {hooksLoading ? '刷新中…' : '刷新'}
            </button>
            <button
              type="button"
              className="mini-btn primary-soft"
              disabled={
                hooksBusy || hooksLoading || !matchedHookList || projectReadOnly
              }
              onClick={() => void handleCreateHook()}
            >
              <Plus size={12} /> 新建钩子
            </button>
          </div>
          <p className="account-hint">
            在对话或操作节点自动执行本机脚本；命令内容仅在独立安全窗口编辑，不会暴露给主界面。
          </p>

          <div className="account-actions">
            <fieldset className="delivery-switch" aria-label="钩子作用域">
              <button
                type="button"
                aria-pressed={hookScope === 'user'}
                disabled={hooksBusy}
                onClick={() => handleSelectHookScope('user')}
              >
                {hookScope === 'user' && (
                  <MotionSwitchPill layoutId={`${hookScopePillId}-pill`} />
                )}
                <span className="motion-switch-label">个人配置</span>
              </button>
              <button
                type="button"
                aria-pressed={hookScope === 'project'}
                disabled={hooksBusy}
                onClick={() => handleSelectHookScope('project')}
              >
                {hookScope === 'project' && (
                  <MotionSwitchPill layoutId={`${hookScopePillId}-pill`} />
                )}
                <span className="motion-switch-label">已授权项目</span>
              </button>
            </fieldset>
            {hookScope === 'project' && authorizedFolders.length > 0 && (
              <select
                aria-label="选择已授权项目文件夹"
                value={hookFolderId}
                disabled={hooksBusy}
                onChange={(e) => handleSelectHookFolder(e.target.value)}
              >
                {authorizedFolders.map((grant) => (
                  <option key={grant.folder.id} value={grant.folder.id}>
                    {formatFolderOptionLabel(grant)}
                  </option>
                ))}
              </select>
            )}
          </div>

          {projectReadOnly && selectedProjectGrant && (
            <div className="candidate-box">
              <small>
                当前项目文件夹仅授只读权限，可查看钩子列表；如需新建、修改或启停钩子，需升级为读写授权。
              </small>
              {onUpdateFolderAccess && (
                <div className="account-actions">
                  {confirmUpgradeHookFolder ? (
                    <>
                      <button
                        type="button"
                        className="mini-btn primary-soft"
                        disabled={upgradingHookFolder}
                        onClick={() => void handleUpgradeSelectedHookFolder()}
                      >
                        {upgradingHookFolder ? '升级中…' : '确认升级为读写'}
                      </button>
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={upgradingHookFolder}
                        onClick={() => setConfirmUpgradeHookFolder(false)}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="mini-btn primary-soft"
                      disabled={upgradingHookFolder}
                      onClick={() => setConfirmUpgradeHookFolder(true)}
                    >
                      升级为读写授权
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {hookScope === 'project' && authorizedFolders.length === 0 ? (
            <p className="account-hint">
              尚未授权项目文件夹，请先在「权限、规则与沙箱」中授权文件夹后再管理项目钩子。
            </p>
          ) : hooksError && !matchedHookList ? (
            <div className="candidate-box">
              <small>{hooksError}</small>
              <div className="account-actions">
                <button
                  type="button"
                  className="mini-btn"
                  disabled={hooksLoading}
                  onClick={() => void loadHooks()}
                >
                  <RefreshCw size={12} /> 重新加载
                </button>
              </div>
            </div>
          ) : matchedHookList ? (
            <>
              {matchedHookList.errorCode === 'LOCAL_HOOK_CONFIG_INVALID' && (
                <div className="account-banner" role="alert" data-tone="error">
                  <span>
                    当前范围的本地钩子配置文件格式无效，请检查修复后刷新。
                  </span>
                </div>
              )}

              <label className="setting-action" style={{ marginTop: 0 }}>
                <span>启用当前范围自动化钩子</span>
                <input
                  type="checkbox"
                  className="ml-auto"
                  checked={matchedHookList.enabled}
                  disabled={hooksBusy || projectReadOnly}
                  onChange={(e) => void handleToggleHookScope(e.target.checked)}
                />
              </label>

              {matchedHookList.hooks.length === 0 ? (
                <p className="account-hint">当前范围还没有配置自动化钩子。</p>
              ) : (
                <div className="provider-list">
                  {matchedHookList.hooks.map((entry) => {
                    const confirming = confirmDeleteHookId === entry.hookId;
                    return (
                      <div key={entry.hookId} className="provider-item">
                        <div className="provider-item-head">
                          <strong className="truncate">
                            {entry.name || '未命名钩子'}
                          </strong>
                          <span className="provider-badge">
                            {HOOK_EVENT_LABELS[entry.event] ?? entry.event}
                          </span>
                          <label className="account-check ml-auto">
                            <input
                              type="checkbox"
                              checked={entry.enabled}
                              disabled={hooksBusy || projectReadOnly}
                              onChange={(e) =>
                                void handleToggleHook(entry, e.target.checked)
                              }
                            />
                            <span>{entry.enabled ? '已启用' : '已停用'}</span>
                          </label>
                        </div>
                        {(entry.timeoutSeconds || entry.errorCode) && (
                          <small>
                            {entry.timeoutSeconds
                              ? `超时 ${entry.timeoutSeconds} 秒`
                              : ''}
                            {entry.timeoutSeconds && entry.errorCode
                              ? ' · '
                              : ''}
                            {entry.errorCode ? `异常：${entry.errorCode}` : ''}
                          </small>
                        )}
                        <div className="account-actions">
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={
                              hooksBusy || hooksLoading || projectReadOnly
                            }
                            onClick={() => void handleEditHook(entry)}
                          >
                            <Pencil size={12} /> 编辑
                          </button>
                          {confirming ? (
                            <>
                              <button
                                type="button"
                                className="mini-btn primary-soft"
                                disabled={hooksBusy || projectReadOnly}
                                onClick={() => void handleDeleteHook(entry)}
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={hooksBusy}
                                onClick={() => setConfirmDeleteHookId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={hooksBusy || projectReadOnly}
                              onClick={() =>
                                setConfirmDeleteHookId(entry.hookId)
                              }
                            >
                              <Trash2 size={12} /> 删除
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            <p className="account-hint">正在读取自动化钩子…</p>
          )}
        </div>
      )}

      {/* ---------------- TAB 3: MEMORY & PROFILES ---------------- */}
      {tab === 'memory' && (
        <>
          <div className="account-card">
            <div className="account-card-head">
              <strong>
                <BookMarked size={14} /> 分层记忆开关
              </strong>
              <button
                type="button"
                className="mini-btn ml-auto"
                disabled={memoryLoading}
                onClick={() => void loadMemoryAll(true)}
              >
                <RefreshCw size={12} /> {memoryLoading ? '刷新中…' : '刷新'}
              </button>
            </div>

            {memoryState ? (
              <>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>基础记忆</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.legacy.enabled}
                    disabled={memoryBusy}
                    onChange={(e) =>
                      void handlePatchMemoryConfig({
                        legacy: { enabled: e.target.checked },
                      })
                    }
                  />
                </label>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>主动提炼记忆</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.legacy.proactive}
                    disabled={memoryBusy}
                    onChange={(e) =>
                      void handlePatchMemoryConfig({
                        legacy: { proactive: e.target.checked },
                      })
                    }
                  />
                </label>

                <div className="account-divider" />

                <div className="account-card-head">
                  <strong>分层记忆（V2）</strong>
                  <small
                    className="sandbox-pill ml-auto"
                    data-state={
                      memoryState.v2.runtimeStatus === 'active'
                        ? 'enforced'
                        : memoryState.v2.runtimeStatus === 'configurable-only'
                          ? 'unsupported'
                          : 'disabled'
                    }
                  >
                    {V2_STATUS_LABELS[memoryState.v2.runtimeStatus]}
                  </small>
                </div>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>启用分层记忆（V2）</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.v2.enabled}
                    disabled={memoryBusy}
                    onChange={(e) =>
                      void handlePatchMemoryConfig({
                        v2: { enabled: e.target.checked },
                      })
                    }
                  />
                </label>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>允许自动写入</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.v2.writeEnabled}
                    disabled={memoryBusy}
                    onChange={(e) =>
                      void handlePatchMemoryConfig({
                        v2: { writeEnabled: e.target.checked },
                      })
                    }
                  />
                </label>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>允许自动召回</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.v2.recallEnabled}
                    disabled={memoryBusy}
                    onChange={(e) =>
                      void handlePatchMemoryConfig({
                        v2: { recallEnabled: e.target.checked },
                      })
                    }
                  />
                </label>

                <div className="account-divider" />

                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>Bunny 专属记忆</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.bunny.enabled}
                    disabled={memoryBusy}
                    onChange={(e) =>
                      void handlePatchMemoryConfig({
                        bunny: { enabled: e.target.checked },
                      })
                    }
                  />
                </label>
              </>
            ) : (
              <p className="account-hint">正在读取记忆配置…</p>
            )}
          </div>

          <div className="account-card">
            <div className="account-card-head">
              <strong>个人资料</strong>
            </div>
            {userProfileError && (
              <div className="candidate-box">
                <small>
                  {userProfileReady
                    ? `刷新失败，已保留当前草稿：${userProfileError}`
                    : userProfileError}
                </small>
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={memoryLoading}
                    onClick={() => void loadMemoryAll(true)}
                  >
                    <RefreshCw size={12} /> 重新加载
                  </button>
                </div>
              </div>
            )}
            {(userProfileReady || !userProfileError) && (
              <>
                <textarea
                  rows={3}
                  className="composer-input"
                  aria-label="个人资料内容"
                  placeholder={
                    userProfileReady
                      ? '记录你的常用偏好、习惯或工作背景…'
                      : '正在读取个人资料…'
                  }
                  value={userProfileText}
                  disabled={memoryBusy || !userProfileReady}
                  onChange={(e) => {
                    userProfileDirtyRef.current = true;
                    userProfileEditVerRef.current += 1;
                    setUserProfileText(e.target.value);
                  }}
                />
                <div className="account-actions justify-end">
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    disabled={
                      memoryBusy ||
                      !userProfileReady ||
                      Boolean(userProfileError)
                    }
                    onClick={() => void handleSaveUserProfile()}
                  >
                    保存个人资料
                  </button>
                </div>
              </>
            )}
          </div>

          <div className="account-card">
            <div className="account-card-head">
              <strong>角色资料与记忆话题</strong>
              <select
                aria-label="选择角色"
                value={memoryRole}
                disabled={memoryBusy}
                onChange={(e) =>
                  void handleSwitchMemoryRole(e.target.value as CliMemoryRole)
                }
              >
                <option value="bunny">Bunny（主对话）</option>
                <option value="planner">规划角色</option>
                <option value="worker">执行角色</option>
              </select>
            </div>
            {currentRoleProfile.error && (
              <div className="candidate-box">
                <small>
                  {currentRoleProfile.ready
                    ? `刷新失败，已保留本地内容（请刷新后再保存）：${currentRoleProfile.error}`
                    : currentRoleProfile.error}
                </small>
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={currentRoleProfile.loading}
                    onClick={() => void loadRoleMemory(memoryRole, true)}
                  >
                    <RefreshCw size={12} /> 重新加载角色资料
                  </button>
                </div>
              </div>
            )}
            {(currentRoleProfile.ready || !currentRoleProfile.error) && (
              <>
                <textarea
                  rows={3}
                  className="composer-input"
                  aria-label="角色资料内容"
                  placeholder={
                    currentRoleProfile.ready
                      ? '为当前角色记录长期协作约定…'
                      : `正在读取「${MEMORY_ROLE_LABELS[memoryRole]}」资料…`
                  }
                  value={currentRoleProfile.content}
                  disabled={
                    memoryBusy ||
                    !currentRoleProfile.ready ||
                    currentRoleProfile.loading
                  }
                  onChange={(e) => {
                    const role = memoryRole;
                    const nextText = e.target.value;
                    agentDirtyRef.current[role] = true;
                    agentEditVerRef.current[role] += 1;
                    setAgentProfilesByRole((prev) => ({
                      ...prev,
                      [role]: { ...prev[role], content: nextText },
                    }));
                  }}
                />
                <div className="account-actions justify-end">
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    disabled={
                      memoryBusy ||
                      !currentRoleProfile.ready ||
                      currentRoleProfile.loading ||
                      Boolean(currentRoleProfile.error)
                    }
                    onClick={() => void handleSaveAgentProfile()}
                  >
                    保存角色资料
                  </button>
                </div>
              </>
            )}

            <div className="account-divider" />

            <small>已沉淀话题（{currentRoleTopics.items.length}）</small>
            {currentRoleTopics.error && (
              <div className="candidate-box">
                <small>{currentRoleTopics.error}</small>
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={currentRoleTopics.loading}
                    onClick={() => void loadRoleMemory(memoryRole, true)}
                  >
                    <RefreshCw size={12} /> 重新加载话题
                  </button>
                </div>
              </div>
            )}
            {currentRoleTopics.loading && !currentRoleTopics.ready ? (
              <p className="account-hint">正在读取记忆话题…</p>
            ) : currentRoleTopics.items.length === 0 &&
              !currentRoleTopics.error ? (
              <p className="account-hint">该角色暂无独立记忆话题。</p>
            ) : currentRoleTopics.items.length > 0 ? (
              <div className="provider-list">
                {currentRoleTopics.items.map((topic) => {
                  const confirming = confirmDeleteTopicId === topic.topicId;
                  const topicDisabled =
                    memoryBusy || Boolean(currentRoleTopics.error);
                  return (
                    <div key={topic.topicId} className="provider-item">
                      <div className="provider-item-head">
                        <strong className="truncate">{topic.name}</strong>
                        <div className="account-actions ml-auto">
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={topicDisabled}
                            onClick={() => void handleInspectTopic(topic)}
                          >
                            查看
                          </button>
                          {confirming ? (
                            <>
                              <button
                                type="button"
                                className="mini-btn primary-soft"
                                disabled={topicDisabled}
                                onClick={() => void handleDeleteTopic(topic)}
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={memoryBusy}
                                onClick={() => setConfirmDeleteTopicId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={topicDisabled}
                              onClick={() =>
                                setConfirmDeleteTopicId(topic.topicId)
                              }
                            >
                              <Trash2 size={12} /> 删除
                            </button>
                          )}
                        </div>
                      </div>
                      {topic.description && <small>{topic.description}</small>}
                    </div>
                  );
                })}
              </div>
            ) : null}

            {selectedTopic && selectedTopic.role === memoryRole && (
              <div className="candidate-box">
                <div className="account-card-head">
                  <strong className="truncate">
                    {selectedTopic.detail.name}
                  </strong>
                  <button
                    type="button"
                    className="icon-xs ml-auto"
                    aria-label="关闭话题详情"
                    onClick={() => setSelectedTopic(null)}
                  >
                    <X size={12} />
                  </button>
                </div>
                <p className="session-msg-body">
                  {selectedTopic.detail.content || '（暂无内容）'}
                </p>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
