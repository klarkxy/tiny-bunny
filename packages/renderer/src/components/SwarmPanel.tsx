import type {
  BunnyBridge,
  PermissionCard,
  PermissionReply,
  Settings,
  SwarmBackendKind,
  SwarmCoreEvent,
  SwarmDecisionRecord,
  SwarmMemberRecord,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMessage,
  SwarmMessageKind,
  SwarmMode,
  SwarmPriority,
  SwarmSnapshot,
  SwarmStatus,
  SwarmSummary,
  SwarmWorkspaceKind,
  WorkerAccessMode,
  WorkerOccupancySnapshot,
  WorkerProfile,
} from '@tiny-bunny/shared-contract';
import {
  AlertTriangle,
  Clock,
  GitBranch,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Sliders,
  Square,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { m } from 'motion/react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import {
  AgentConfirmationCard,
  type AgentConfirmationResolution,
} from '@/components/agent/AgentConfirmationCard';
import { ConfirmAlertDialog } from '@/components/ConfirmAlertDialog';
import { MarkdownReply } from '@/components/MarkdownReply';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { WorkersConfigPanel } from '@/components/WorkersConfigPanel';
import { useOptionalBridge } from '@/context/BridgeContext';
import {
  MOTION_CARD_ANIMATE,
  MOTION_CARD_EXIT,
  MOTION_CARD_INITIAL,
  MOTION_CARD_TRANSITION,
  MotionPresence,
  resolveTransition,
} from '@/lib/motion';
import { cn } from '@/lib/utils';
import { useOptionalAppStores } from '@/stores';

export type SwarmPanelTab = 'members' | 'board' | 'decisions' | 'workers';

export interface SwarmPanelProps {
  readonly bridge?: BunnyBridge;
  readonly swarms: readonly SwarmSummary[];
  readonly initialSwarmId?: string | null;
  readonly initialTab?: SwarmPanelTab;
  readonly navSeq?: number;
  readonly subscribeSwarmEvents?: (
    listener: (event: SwarmCoreEvent) => void,
  ) => () => void;
  readonly liveOccupancy?: WorkerOccupancySnapshot | null;
  readonly providers?: Settings['models']['providers'];
  readonly onSwarmsUpdated: (swarms: readonly SwarmSummary[]) => void;
  readonly onRefreshSwarmList?: () => Promise<void> | void;
  readonly onClose: () => void;
  readonly onNotify?: (message: string) => void;
}

const SWARM_STATUS_META: Record<
  SwarmStatus,
  { readonly label: string; readonly variant: BadgeProps['variant'] }
> = {
  active: { label: '运行中', variant: 'default' },
  completed: { label: '已完成', variant: 'success' },
  stopped: { label: '已停止', variant: 'secondary' },
  failed: { label: '失败', variant: 'destructive' },
};

const SWARM_MODE_LABELS: Record<SwarmMode, string> = {
  team: '协同团队',
  'direct-worker': '直连工作器',
};

const MEMBER_ROLE_LABELS: Record<SwarmMemberRole, string> = {
  coordinator: '协调者',
  worker: '执行者',
  verifier: '校验者',
  readonly: '只读',
};

const MEMBER_STATE_META: Record<
  SwarmMemberState,
  { readonly label: string; readonly variant: BadgeProps['variant'] }
> = {
  pending: { label: '排队中', variant: 'warning' },
  working: { label: '执行中', variant: 'default' },
  waiting: { label: '等待中', variant: 'secondary' },
  stopped: { label: '已停止', variant: 'secondary' },
  killed: { label: '已终止', variant: 'destructive' },
};

const BACKEND_KIND_LABELS: Record<SwarmBackendKind, string> = {
  builtin: '内置',
  'external-acp': '外部 ACP',
  'external-native': '外部原生',
  'external-cli': '外部 CLI',
};

const MESSAGE_KIND_LABELS: Record<SwarmMessageKind, string> = {
  brief: '任务简报',
  post: '留言',
  system: '系统',
  decision: '审批',
  finish: '完成',
};

const DECISION_STATE_LABELS: Record<SwarmDecisionRecord['state'], string> = {
  pending: '待审批',
  answered: '已允许',
  denied: '已拒绝',
  canceled: '已取消',
  expired: '已过期',
};

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatProfileOptionLabel(profile: WorkerProfile): string {
  if (profile.target.kind === 'builtin') {
    return `${profile.name} (${profile.target.providerId}/${profile.target.modelId})`;
  }
  const modelPart = profile.target.model?.modelId
    ? `:${profile.target.model.modelId}`
    : '';
  return `${profile.name} (${profile.target.backendId}${modelPart})`;
}

function mergeMessagesBySeq(
  existing: readonly SwarmMessage[],
  incoming: readonly SwarmMessage[],
): readonly SwarmMessage[] {
  const bySeq = new Map<number, SwarmMessage>();
  for (const msg of existing) bySeq.set(msg.seq, msg);
  for (const msg of incoming) bySeq.set(msg.seq, msg);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function mergeDecisionsById(
  existing: readonly SwarmDecisionRecord[],
  incoming: readonly SwarmDecisionRecord[],
): readonly SwarmDecisionRecord[] {
  const byId = new Map<string, SwarmDecisionRecord>();
  for (const item of existing) byId.set(item.id, item);
  for (const item of incoming) {
    const prev = byId.get(item.id);
    if (!prev || item.updatedAt >= prev.updatedAt) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
}

function toSwarmPermissionCard(record: SwarmDecisionRecord): PermissionCard {
  const reasonParts: string[] = [];
  if (record.reason) reasonParts.push(record.reason);
  reasonParts.push(
    `来源蜂群：${record.swarmMeta.swarmId} · 成员：@${record.swarmMeta.memberName} (${record.swarmMeta.memberId}) · 工具：${record.toolName}`,
  );
  return {
    id: record.id,
    kind: 'permission',
    at: record.createdAt,
    source: { kind: 'bunny' },
    requester: `@${record.memberName} · ${record.toolName}`,
    target: record.target,
    action: record.action,
    reason: reasonParts.join(' — '),
    ...(record.items && record.items.length > 0 ? { items: record.items } : {}),
    swarmMeta: record.swarmMeta,
    state: 'pending',
  };
}

function snapshotToSwarmSummary(snap: SwarmSnapshot): SwarmSummary {
  return {
    ...snap.swarm,
    memberCounts: snap.memberCounts,
    pendingDecisions: snap.pendingDecisions,
    lastSeq: snap.lastSeq,
    members: snap.members,
  };
}

/**
 * Full Swarm v2 observability & control panel:
 * - Swarm selector + profile-driven Start Form (never hardcoded fake models)
 * - Member Roster with resolved model, backendKind, access, full wrapped worktree branch/path, and concurrency queue/blockedBy badges
 * - Monotonic `#seq` Board Timeline rendered with `MarkdownReply` + human guidance composer
 * - Persistent `SwarmDecisionInbox` reusing `AgentConfirmationCard` (`allow-once` | `deny` strictly)
 * - Embedded `WorkersConfigPanel` for 8-dim concurrency & adapter observability
 * - Strict `requestSeq` anti-race guards on every async fetch
 */
export const SwarmPanel = memo(function SwarmPanel({
  bridge: bridgeProp,
  swarms,
  initialSwarmId,
  initialTab,
  navSeq,
  subscribeSwarmEvents: subscribeSwarmEventsProp,
  liveOccupancy,
  providers,
  onSwarmsUpdated,
  onRefreshSwarmList,
  onClose,
  onNotify,
}: SwarmPanelProps) {
  const contextBridge = useOptionalBridge();
  const appStores = useOptionalAppStores();
  const bridge = bridgeProp ?? contextBridge ?? ({} as BunnyBridge);
  const subscribeSwarmEvents =
    subscribeSwarmEventsProp ?? appStores?.swarm.subscribeEvents;
  const mountedRef = useRef(true);
  const listSwarmsSeqRef = useRef(0);
  const getSwarmSeqRef = useRef(0);
  const activeDetailFetchesRef = useRef(0);
  const listMessagesSeqRef = useRef(0);
  const listDecisionsSeqRef = useRef(0);
  const listProfilesSeqRef = useRef(0);
  const skipNextDetailFetchIdRef = useRef<string | null>(null);
  const loadedSwarmIdRef = useRef<string | null>(null);
  const swarmsRef = useRef(swarms);
  swarmsRef.current = swarms;
  const onSwarmsUpdatedRef = useRef(onSwarmsUpdated);
  onSwarmsUpdatedRef.current = onSwarmsUpdated;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const [selectedSwarmId, setSelectedSwarmId] = useState<string | null>(
    () => initialSwarmId ?? swarms[0]?.id ?? null,
  );
  const selectedSwarmIdRef = useRef<string | null>(selectedSwarmId);
  selectedSwarmIdRef.current = selectedSwarmId;

  const [activeTab, setActiveTab] = useState<SwarmPanelTab>(
    () => initialTab ?? 'members',
  );
  const [snapshot, setSnapshot] = useState<SwarmSnapshot | null>(null);
  const [messages, setMessages] = useState<readonly SwarmMessage[]>([]);
  const [decisions, setDecisions] = useState<readonly SwarmDecisionRecord[]>(
    [],
  );
  const [enabledProfiles, setEnabledProfiles] = useState<
    readonly WorkerProfile[]
  >([]);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);

  // Start Swarm form state
  const [startFormOpen, setStartFormOpen] = useState(false);
  const [startMode, setStartMode] = useState<SwarmMode>('team');
  const [startTitle, setStartTitle] = useState('');
  const [startGoal, setStartGoal] = useState('');
  const [startProfileId, setStartProfileId] = useState('');
  const [startAccess, setStartAccess] =
    useState<WorkerAccessMode>('read-write');
  const [startWorkspace, setStartWorkspace] =
    useState<SwarmWorkspaceKind>('share');
  const [startPriority, setStartPriority] = useState<SwarmPriority>('normal');
  const [startWorkerName, setStartWorkerName] = useState('');
  const [startingSwarm, setStartingSwarm] = useState(false);

  // Board composer state
  const [boardDraft, setBoardDraft] = useState('');
  const [postingMessage, setPostingMessage] = useState(false);

  // Decision resolution & lifecycle state
  const [resolvingDecisionId, setResolvingDecisionId] = useState<string | null>(
    null,
  );
  const [stoppingSwarm, setStoppingSwarm] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [forceDeleteWorktrees, setForceDeleteWorktrees] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    void navSeq;
    if (initialSwarmId) {
      setSelectedSwarmId(initialSwarmId);
    }
  }, [initialSwarmId, navSeq]);

  useEffect(() => {
    void navSeq;
    if (initialTab) {
      setActiveTab(initialTab);
    }
  }, [initialTab, navSeq]);

  // Subscribe directly to navigationStore swarm route updates so main.tsx does
  // not have to drill imperative `navSeq` counter props.
  useEffect(() => {
    const navStore = appStores?.navigation;
    if (!navStore || navSeq !== undefined) return;
    let lastSwarmNavVersion = navStore.getState().swarmNavVersion;
    return navStore.subscribe((nextState) => {
      if (nextState.swarmNavVersion === lastSwarmNavVersion) return;
      lastSwarmNavVersion = nextState.swarmNavVersion;
      if (nextState.route.kind === 'tasks' && nextState.route.tab === 'swarm') {
        if (nextState.route.swarmId) {
          setSelectedSwarmId(nextState.route.swarmId);
        }
        if (nextState.route.swarmTab) {
          setActiveTab(nextState.route.swarmTab);
        }
      }
    });
  }, [appStores, navSeq]);

  // Keep a valid selectedSwarmId when the list updates, without wiping a freshly
  // launched Swarm whose snapshot is already active locally before the parent list catches up.
  useEffect(() => {
    if (selectedSwarmId && snapshot?.swarm.id === selectedSwarmId) {
      return;
    }
    if (swarms.length === 0) {
      if (selectedSwarmId !== null) {
        setSelectedSwarmId(null);
        setSnapshot(null);
        setMessages([]);
        setDecisions([]);
      }
      return;
    }
    if (!selectedSwarmId || !swarms.some((s) => s.id === selectedSwarmId)) {
      setSelectedSwarmId(swarms[0]?.id ?? null);
    }
  }, [swarms, selectedSwarmId, snapshot]);

  const loadEnabledProfiles = useCallback(async () => {
    if (!bridge.listWorkerProfiles) return;
    const seq = ++listProfilesSeqRef.current;
    try {
      const resp = await bridge.listWorkerProfiles();
      if (!mountedRef.current || seq !== listProfilesSeqRef.current) return;
      const active = resp.profiles.filter((p) => p.enabled);
      setEnabledProfiles(active);
      setStartProfileId((prev) =>
        prev && active.some((p) => p.id === prev)
          ? prev
          : (active[0]?.id ?? ''),
      );
    } catch {
      // Keep previous profile options if fetch fails.
    }
  }, [bridge]);

  const refreshSwarmList = useCallback(async () => {
    if (onRefreshSwarmList) {
      const seq = ++listSwarmsSeqRef.current;
      setLoadingList(true);
      try {
        await onRefreshSwarmList();
      } catch (err) {
        if (!mountedRef.current || seq !== listSwarmsSeqRef.current) return;
        setPanelError(err instanceof Error ? err.message : '加载蜂群列表失败');
      } finally {
        if (mountedRef.current && seq === listSwarmsSeqRef.current) {
          setLoadingList(false);
        }
      }
      return;
    }
    if (!bridge.listSwarms) return;
    const seq = ++listSwarmsSeqRef.current;
    setLoadingList(true);
    try {
      const list = await bridge.listSwarms();
      if (!mountedRef.current || seq !== listSwarmsSeqRef.current) return;
      onSwarmsUpdated(list);
      if (!selectedSwarmIdRef.current && list.length > 0 && list[0]?.id) {
        setSelectedSwarmId(list[0].id);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== listSwarmsSeqRef.current) return;
      setPanelError(err instanceof Error ? err.message : '加载蜂群列表失败');
    } finally {
      if (mountedRef.current && seq === listSwarmsSeqRef.current) {
        setLoadingList(false);
      }
    }
  }, [bridge, onSwarmsUpdated, onRefreshSwarmList]);

  const refreshMessages = useCallback(
    async (swarmId: string, sinceSeq?: number) => {
      if (!bridge.listSwarmMessages) return;
      const seq = ++listMessagesSeqRef.current;
      try {
        const list = await bridge.listSwarmMessages(swarmId, sinceSeq);
        if (
          !mountedRef.current ||
          seq !== listMessagesSeqRef.current ||
          selectedSwarmIdRef.current !== swarmId
        ) {
          return;
        }
        setMessages((prev) =>
          mergeMessagesBySeq(
            prev.filter((item) => item.swarmId === swarmId),
            list,
          ),
        );
      } catch (err) {
        if (
          !mountedRef.current ||
          seq !== listMessagesSeqRef.current ||
          selectedSwarmIdRef.current !== swarmId
        ) {
          return;
        }
        setPanelError(
          err instanceof Error ? err.message : '刷新蜂群留言板失败',
        );
      }
    },
    [bridge],
  );

  const refreshDecisions = useCallback(
    async (swarmId: string) => {
      if (!bridge.listSwarmDecisions) return;
      const seq = ++listDecisionsSeqRef.current;
      try {
        const list = await bridge.listSwarmDecisions(swarmId);
        if (
          !mountedRef.current ||
          seq !== listDecisionsSeqRef.current ||
          selectedSwarmIdRef.current !== swarmId
        ) {
          return;
        }
        setDecisions((prev) =>
          mergeDecisionsById(
            prev.filter((item) => item.swarmId === swarmId),
            list,
          ),
        );
      } catch (err) {
        if (
          !mountedRef.current ||
          seq !== listDecisionsSeqRef.current ||
          selectedSwarmIdRef.current !== swarmId
        ) {
          return;
        }
        setPanelError(
          err instanceof Error ? err.message : '刷新蜂群审批列表失败',
        );
      }
    },
    [bridge],
  );

  const loadSwarmDetail = useCallback(
    async (swarmId: string) => {
      if (!bridge.getSwarm) return;
      const seq = ++getSwarmSeqRef.current;
      activeDetailFetchesRef.current += 1;
      // Invalidate any older in-flight message/decision requests from a prior swarm!
      listMessagesSeqRef.current += 1;
      listDecisionsSeqRef.current += 1;
      setLoadingDetail(true);
      setPanelError(null);
      try {
        const snap = await bridge.getSwarm(swarmId);
        if (
          !mountedRef.current ||
          seq !== getSwarmSeqRef.current ||
          selectedSwarmIdRef.current !== swarmId
        ) {
          return;
        }
        loadedSwarmIdRef.current = swarmId;
        setSnapshot(snap);
        setMessages((prev) =>
          mergeMessagesBySeq(
            prev.filter((item) => item.swarmId === swarmId),
            snap.messages,
          ),
        );
        setDecisions((prev) =>
          mergeDecisionsById(
            prev.filter((item) => item.swarmId === swarmId),
            snap.decisions,
          ),
        );
      } catch (err) {
        if (
          !mountedRef.current ||
          seq !== getSwarmSeqRef.current ||
          selectedSwarmIdRef.current !== swarmId
        ) {
          return;
        }
        setPanelError(err instanceof Error ? err.message : '加载蜂群详情失败');
      } finally {
        activeDetailFetchesRef.current = Math.max(
          0,
          activeDetailFetchesRef.current - 1,
        );
        if (
          mountedRef.current &&
          (seq === getSwarmSeqRef.current ||
            activeDetailFetchesRef.current === 0)
        ) {
          setLoadingDetail(false);
        }
      }
    },
    [bridge],
  );

  useEffect(() => {
    void refreshSwarmList();
    void loadEnabledProfiles();
  }, [refreshSwarmList, loadEnabledProfiles]);

  useEffect(() => {
    if (!selectedSwarmId) {
      getSwarmSeqRef.current += 1;
      loadedSwarmIdRef.current = null;
      setLoadingDetail(false);
      setSnapshot(null);
      setMessages([]);
      setDecisions([]);
      return;
    }
    if (skipNextDetailFetchIdRef.current === selectedSwarmId) {
      skipNextDetailFetchIdRef.current = null;
      return;
    }
    // Clear previous swarm's data immediately when switching IDs so Swarm A's
    // snapshot/messages/decisions never mix with Swarm B while B is loading.
    if (loadedSwarmIdRef.current !== selectedSwarmId) {
      loadedSwarmIdRef.current = null;
      setSnapshot(null);
      setMessages([]);
      setDecisions([]);
    }
    void loadSwarmDetail(selectedSwarmId);
  }, [selectedSwarmId, loadSwarmDetail]);

  // Subscribe losslessly to every live SwarmCoreEvent streamed over `/v1/events`
  // so bursts (e.g. message.posted + member.updated + decision.created in one tick)
  // are applied in exact arrival order without dropping intermediate events.
  useEffect(() => {
    if (!subscribeSwarmEvents) return;
    return subscribeSwarmEvents((event) => {
      if (!mountedRef.current) return;
      const currentId = selectedSwarmIdRef.current;
      switch (event.type) {
        case 'swarm.created':
          return;
        case 'swarm.updated':
          if (
            currentId === event.swarm.id &&
            loadedSwarmIdRef.current === currentId
          ) {
            getSwarmSeqRef.current += 1;
            setLoadingDetail(false);
            setSnapshot((prev) =>
              prev && prev.swarm.id === currentId
                ? { ...prev, swarm: event.swarm }
                : prev,
            );
          }
          return;
        case 'swarm.deleted': {
          const remaining = swarmsRef.current.filter(
            (item) => item.id !== event.swarmId,
          );
          onSwarmsUpdatedRef.current(remaining);
          if (currentId === event.swarmId) {
            getSwarmSeqRef.current += 1;
            listMessagesSeqRef.current += 1;
            listDecisionsSeqRef.current += 1;
            loadedSwarmIdRef.current = null;
            setLoadingDetail(false);
            setSelectedSwarmId(remaining[0]?.id ?? null);
            setSnapshot(null);
            setMessages([]);
            setDecisions([]);
          }
          return;
        }
        case 'swarm.member.updated':
          if (
            currentId === event.member.swarmId &&
            loadedSwarmIdRef.current === currentId
          ) {
            getSwarmSeqRef.current += 1;
            setLoadingDetail(false);
            setSnapshot((prev) => {
              if (!prev || prev.swarm.id !== currentId) return prev;
              const exists = prev.members.some(
                (item) => item.id === event.member.id,
              );
              const nextMembers = exists
                ? prev.members.map((item) =>
                    item.id === event.member.id ? event.member : item,
                  )
                : [...prev.members, event.member];
              return { ...prev, members: nextMembers };
            });
          }
          return;
        case 'swarm.message.posted':
          if (currentId === event.message.swarmId) {
            listMessagesSeqRef.current += 1;
            setMessages((prev) =>
              mergeMessagesBySeq(
                prev.filter((item) => item.swarmId === currentId),
                [event.message],
              ),
            );
          }
          return;
        case 'swarm.decision.created':
        case 'swarm.decision.resolved':
          if (currentId === event.decision.swarmId) {
            listDecisionsSeqRef.current += 1;
            setDecisions((prev) =>
              mergeDecisionsById(
                prev.filter((item) => item.swarmId === currentId),
                [event.decision],
              ),
            );
          }
          return;
        case 'swarm.monitor.alert':
          if (currentId === event.swarmId) {
            onNotifyRef.current?.(`蜂群监控提醒：${event.detail}`);
          }
          return;
      }
    });
  }, [subscribeSwarmEvents]);

  const handleStartSwarm = async () => {
    if (!bridge.startSwarm || startingSwarm) return;
    const goal = startGoal.trim();
    if (!goal) {
      setPanelError('请先输入蜂群任务目标。');
      return;
    }
    if (!startProfileId) {
      setPanelError(
        '当前没有可用的已启用工作器配置档，请先在「工作器」中启用。',
      );
      return;
    }
    setStartingSwarm(true);
    setPanelError(null);
    try {
      const created = await bridge.startSwarm({
        mode: startMode,
        goal,
        ...(startTitle.trim() ? { title: startTitle.trim() } : {}),
        profileId: startProfileId,
        access: startAccess,
        workspace: startWorkspace,
        priority: startPriority,
        ...(startMode === 'direct-worker' && startWorkerName.trim()
          ? { workerName: startWorkerName.trim() }
          : {}),
      });
      if (!mountedRef.current) return;
      getSwarmSeqRef.current += 1;
      listMessagesSeqRef.current += 1;
      listDecisionsSeqRef.current += 1;
      listSwarmsSeqRef.current += 1;
      setLoadingDetail(false);
      const optimisticSummary = snapshotToSwarmSummary(created);
      onSwarmsUpdated([
        optimisticSummary,
        ...swarmsRef.current.filter((item) => item.id !== optimisticSummary.id),
      ]);
      skipNextDetailFetchIdRef.current = created.swarm.id;
      loadedSwarmIdRef.current = created.swarm.id;
      setStartFormOpen(false);
      setStartTitle('');
      setStartGoal('');
      setStartWorkerName('');
      setSnapshot(created);
      setSelectedSwarmId(created.swarm.id);
      setMessages([...created.messages].sort((a, b) => a.seq - b.seq));
      setDecisions(created.decisions);
      setActiveTab('members');
      onNotify?.(`已发起蜂群「${created.swarm.title}」`);
      void refreshSwarmList();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : '发起蜂群失败';
      setPanelError(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setStartingSwarm(false);
    }
  };

  const handlePostMessage = async () => {
    if (!bridge.postSwarmMessage || !selectedSwarmId || postingMessage) return;
    const text = boardDraft.trim();
    if (!text) return;
    const targetSwarmId = selectedSwarmId;
    setPostingMessage(true);
    setPanelError(null);
    try {
      // Omit explicit `mentions` so Core's authoritative code-fence-aware parser
      // (`extractMentions`) extracts `@mentions` safely without waking members mentioned in code blocks.
      const posted = await bridge.postSwarmMessage(targetSwarmId, text);
      if (!mountedRef.current || selectedSwarmIdRef.current !== targetSwarmId) {
        return;
      }
      listMessagesSeqRef.current += 1;
      setBoardDraft('');
      setMessages((prev) => mergeMessagesBySeq(prev, [posted]));
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : '发送留言失败';
      setPanelError(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setPostingMessage(false);
    }
  };

  const handleResolveDecision = async (
    decisionRecord: SwarmDecisionRecord,
    _label: string,
    payload?: AgentConfirmationResolution,
  ) => {
    if (
      !bridge.replySwarmDecision ||
      !payload ||
      payload.kind !== 'permission' ||
      resolvingDecisionId === decisionRecord.id
    ) {
      return;
    }
    const reply: PermissionReply =
      payload.reply === 'deny' ? 'deny' : 'allow-once';
    setResolvingDecisionId(decisionRecord.id);
    setPanelError(null);
    try {
      const resolved = await bridge.replySwarmDecision(
        decisionRecord.swarmId,
        decisionRecord.id,
        reply,
      );
      if (!mountedRef.current) return;
      if (selectedSwarmIdRef.current === decisionRecord.swarmId) {
        listDecisionsSeqRef.current += 1;
        setDecisions((prev) => mergeDecisionsById(prev, [resolved]));
      }
      onNotify?.(
        reply === 'allow-once'
          ? `已仅允许本次请求（@${decisionRecord.memberName}）`
          : `已拒绝请求（@${decisionRecord.memberName}）`,
      );
      void refreshSwarmList();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : '提交蜂群审批失败';
      setPanelError(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) {
        setResolvingDecisionId((prev) =>
          prev === decisionRecord.id ? null : prev,
        );
      }
    }
  };

  const handleStopSwarm = async () => {
    if (!bridge.stopSwarm || !selectedSwarmId || stoppingSwarm) return;
    const targetId = selectedSwarmId;
    setStoppingSwarm(true);
    setPanelError(null);
    try {
      const updated = await bridge.stopSwarm(targetId);
      if (!mountedRef.current) return;
      if (selectedSwarmIdRef.current === targetId) {
        getSwarmSeqRef.current += 1;
        listDecisionsSeqRef.current += 1;
        loadedSwarmIdRef.current = targetId;
        setLoadingDetail(false);
        setSnapshot(updated);
        setDecisions(updated.decisions);
      }
      onNotify?.(`已停止蜂群「${updated.swarm.title}」`);
      void refreshSwarmList();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : '停止蜂群失败';
      setPanelError(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setStoppingSwarm(false);
    }
  };

  const handleConfirmDeleteSwarm = async () => {
    if (!bridge.deleteSwarm || !selectedSwarmId) return;
    const targetId = selectedSwarmId;
    const title = activeSwarm?.title ?? targetId;
    const result = await bridge.deleteSwarm(targetId, {
      force: forceDeleteWorktrees,
    });
    if (!mountedRef.current) return;
    getSwarmSeqRef.current += 1;
    listMessagesSeqRef.current += 1;
    listDecisionsSeqRef.current += 1;
    listSwarmsSeqRef.current += 1;
    const remaining = swarmsRef.current.filter((item) => item.id !== targetId);
    onSwarmsUpdated(remaining);
    setDeleteDialogOpen(false);
    setForceDeleteWorktrees(false);
    if (selectedSwarmIdRef.current === targetId) {
      loadedSwarmIdRef.current = null;
      setLoadingDetail(false);
      setSelectedSwarmId(remaining[0]?.id ?? null);
      setSnapshot(null);
      setMessages([]);
      setDecisions([]);
    }
    if (result.retainedWorktrees.length > 0) {
      onNotify?.(
        `已删除蜂群「${title}」，已安全保留 ${result.retainedWorktrees.length} 个未提交/未合并的 Worktree`,
      );
    } else {
      onNotify?.(`已删除蜂群「${title}」`);
    }
    void refreshSwarmList();
  };

  const activeSwarmSummary = useMemo(
    () => swarms.find((s) => s.id === selectedSwarmId) ?? null,
    [swarms, selectedSwarmId],
  );
  const activeSwarm = snapshot?.swarm ?? activeSwarmSummary;
  const members: readonly SwarmMemberRecord[] =
    snapshot?.members ?? activeSwarmSummary?.members ?? [];

  const pendingDecisions = useMemo(
    () => decisions.filter((d) => d.state === 'pending'),
    [decisions],
  );
  const resolvedDecisions = useMemo(
    () => decisions.filter((d) => d.state !== 'pending'),
    [decisions],
  );
  const shareWorktreeMembers = useMemo(
    () => members.filter((mem) => mem.workspaceKind === 'share'),
    [members],
  );
  const lastSeq =
    messages.length > 0 ? (messages[messages.length - 1]?.seq ?? 0) : 0;

  const insertMention = (name: string) => {
    const token = `@${name} `;
    setBoardDraft((prev) => {
      if (!prev.trim()) return token;
      return prev.includes(token.trim()) ? prev : `${prev.trimEnd()} ${token}`;
    });
  };

  const hasSwarmBridge = Boolean(bridge.listSwarms || bridge.startSwarm);

  return (
    <aside
      data-slot="swarm-panel"
      aria-label="蜂群协同"
      className="flex min-h-0 flex-col bg-card text-foreground"
    >
      <header>
        <Users className="size-4 shrink-0 text-primary" aria-hidden="true" />
        <strong className="truncate">蜂群协同</strong>
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            title="刷新蜂群列表"
            aria-label="刷新蜂群列表"
            disabled={loadingList}
            onClick={() => {
              void refreshSwarmList();
              if (selectedSwarmId) void loadSwarmDetail(selectedSwarmId);
            }}
          >
            <RefreshCw
              className={cn('size-3.5', loadingList && 'animate-spin')}
              aria-hidden="true"
            />
          </Button>
          {bridge.startSwarm && (
            <Button
              size="xs"
              variant={startFormOpen ? 'secondary' : 'soft'}
              onClick={() => {
                setStartFormOpen((prev) => !prev);
                void loadEnabledProfiles();
              }}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>发起蜂群</span>
            </Button>
          )}
          <Button
            size="icon-xs"
            variant="ghost"
            title="关闭蜂群面板"
            aria-label="关闭蜂群面板"
            onClick={onClose}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </header>

      <div className="pages flex flex-col gap-3 p-3.5">
        {panelError && (
          <div className="account-banner" role="alert" data-tone="error">
            <span>{panelError}</span>
          </div>
        )}

        {!hasSwarmBridge && (
          <div className="account-card">
            <p className="account-hint">
              当前桌面桥接暂未启用 Swarm v2 接口，请升级 Core 后重试。
            </p>
          </div>
        )}

        {/* Quick Launch Swarm Form (Profile-driven, zero hardcoded fake models) */}
        {startFormOpen && (
          <section
            data-slot="swarm-start-form"
            aria-label="发起新蜂群"
            className="flex flex-col gap-2.5 rounded-[12px] border border-primary/45 bg-background p-3 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <strong className="text-[13px] text-primary">发起新蜂群</strong>
              <div className="flex items-center gap-1">
                <Button
                  size="xs"
                  variant={startMode === 'team' ? 'soft' : 'ghost'}
                  aria-pressed={startMode === 'team'}
                  onClick={() => setStartMode('team')}
                >
                  协同团队 (team)
                </Button>
                <Button
                  size="xs"
                  variant={startMode === 'direct-worker' ? 'soft' : 'ghost'}
                  aria-pressed={startMode === 'direct-worker'}
                  onClick={() => setStartMode('direct-worker')}
                >
                  直连工作器 (direct-worker)
                </Button>
              </div>
            </div>

            <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
              <span>任务目标</span>
              <textarea
                rows={3}
                aria-label="蜂群任务目标"
                placeholder="描述要拆分协作完成的目标与交付标准…"
                className="rounded-[9px] border border-border bg-card p-2 text-xs text-foreground"
                value={startGoal}
                onChange={(e) => setStartGoal(e.target.value)}
              />
            </label>

            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
                <span>标题（可选）</span>
                <input
                  type="text"
                  aria-label="蜂群标题"
                  placeholder="留空自动从目标生成"
                  className="w-full rounded-[8px] border border-border bg-card px-2 py-1 text-xs text-foreground"
                  value={startTitle}
                  onChange={(e) => setStartTitle(e.target.value)}
                />
              </label>

              <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
                <span>工作器配置档</span>
                <select
                  aria-label="选择工作器配置档"
                  className="ml-0 w-full max-w-none text-xs"
                  value={startProfileId}
                  disabled={enabledProfiles.length === 0}
                  onChange={(e) => setStartProfileId(e.target.value)}
                >
                  {enabledProfiles.length === 0 ? (
                    <option value="">暂无已启用配置档</option>
                  ) : (
                    enabledProfiles.map((profile) => (
                      <option key={profile.id} value={profile.id}>
                        {formatProfileOptionLabel(profile)}
                      </option>
                    ))
                  )}
                </select>
              </label>
            </div>

            {enabledProfiles.length === 0 && (
              <div className="flex items-center justify-between gap-2 rounded-[8px] border border-warning/40 bg-secondary/70 px-2.5 py-1.5 text-[11.5px] text-muted-foreground">
                <span>请先启用至少一个工作器配置档。</span>
                <Button
                  size="xs"
                  variant="soft"
                  onClick={() => setActiveTab('workers')}
                >
                  去配置工作器
                </Button>
              </div>
            )}

            <div className="grid grid-cols-3 gap-2">
              <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
                <span>权限</span>
                <select
                  aria-label="蜂群访问权限"
                  className="ml-0 w-full max-w-none text-xs"
                  value={startAccess}
                  onChange={(e) =>
                    setStartAccess(e.target.value as WorkerAccessMode)
                  }
                >
                  <option value="read-write">读写 (read-write)</option>
                  <option value="read">只读 (read)</option>
                </select>
              </label>

              <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
                <span>工作区隔离</span>
                <select
                  aria-label="工作区隔离方式"
                  className="ml-0 w-full max-w-none text-xs"
                  value={startWorkspace}
                  onChange={(e) =>
                    setStartWorkspace(e.target.value as SwarmWorkspaceKind)
                  }
                >
                  <option value="share">独立 Worktree (share)</option>
                  <option value="inherit">共享当前工作区 (inherit)</option>
                </select>
              </label>

              <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
                <span>优先级</span>
                <select
                  aria-label="调度优先级"
                  className="ml-0 w-full max-w-none text-xs"
                  value={startPriority}
                  onChange={(e) =>
                    setStartPriority(e.target.value as SwarmPriority)
                  }
                >
                  <option value="low">低</option>
                  <option value="normal">普通</option>
                  <option value="high">高</option>
                  <option value="urgent">紧急</option>
                </select>
              </label>
            </div>

            {startMode === 'direct-worker' && (
              <label className="flex flex-col items-start gap-1 text-[11.5px] text-muted-foreground">
                <span>工作器成员名（可选，小写字母/数字）</span>
                <input
                  type="text"
                  aria-label="直连工作器名称"
                  placeholder="如 reviewer 或 parser"
                  className="w-full rounded-[8px] border border-border bg-card px-2 py-1 text-xs text-foreground"
                  value={startWorkerName}
                  onChange={(e) => setStartWorkerName(e.target.value)}
                />
              </label>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setStartFormOpen(false)}
              >
                取消
              </Button>
              <Button
                size="xs"
                variant="default"
                disabled={
                  startingSwarm ||
                  !startGoal.trim() ||
                  enabledProfiles.length === 0
                }
                onClick={() => void handleStartSwarm()}
              >
                <Play className="size-3" aria-hidden="true" />
                <span>{startingSwarm ? '启动中…' : '立即启动'}</span>
              </Button>
            </div>
          </section>
        )}

        {/* Swarm Selector List */}
        {swarms.length > 0 && (
          <section
            data-slot="swarm-selector"
            aria-label="蜂群列表"
            className="flex flex-col gap-1.5"
          >
            <div className="flex flex-wrap gap-1.5">
              {swarms.map((item) => {
                const selected = item.id === selectedSwarmId;
                const statusMeta = SWARM_STATUS_META[item.status];
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-swarm-id={item.id}
                    aria-pressed={selected}
                    className={cn(
                      'flex max-w-full flex-col items-start gap-1 rounded-[10px] border px-2.5 py-1.5 text-left text-xs transition-colors',
                      selected
                        ? 'border-primary bg-accent text-foreground'
                        : 'border-border bg-background text-muted-foreground hover:bg-secondary hover:text-foreground',
                    )}
                    onClick={() => setSelectedSwarmId(item.id)}
                  >
                    <div className="flex w-full items-center gap-1.5">
                      <strong className="truncate text-foreground">
                        {item.title}
                      </strong>
                      <Badge variant={statusMeta.variant}>
                        {statusMeta.label}
                      </Badge>
                      <Badge variant="outline">
                        {SWARM_MODE_LABELS[item.mode]}
                      </Badge>
                      {item.pendingDecisions > 0 && (
                        <Badge variant="warning">
                          待审批 {item.pendingDecisions}
                        </Badge>
                      )}
                    </div>
                    <span className="text-[11px] text-muted-foreground">
                      {item.memberCounts.working} 运行 ·{' '}
                      {item.memberCounts.pending} 排队 · 更新于{' '}
                      {formatShortTime(item.updatedAt)}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Main Workspace Tabs */}
        <Tabs
          value={activeTab}
          onValueChange={(next) => {
            const tab = next as SwarmPanelTab;
            setActiveTab(tab);
            if (selectedSwarmId && tab === 'board') {
              void refreshMessages(
                selectedSwarmId,
                lastSeq > 0 ? lastSeq : undefined,
              );
            } else if (selectedSwarmId && tab === 'decisions') {
              void refreshDecisions(selectedSwarmId);
            }
          }}
        >
          <TabsList className="w-full justify-start overflow-x-auto">
            <TabsTrigger value="members">
              <Users className="size-3" aria-hidden="true" />
              <span>成员</span>
              <span className="font-mono text-[11px]">({members.length})</span>
            </TabsTrigger>
            <TabsTrigger value="board">
              <MessageSquare className="size-3" aria-hidden="true" />
              <span>留言板</span>
              <span className="font-mono text-[11px]">({messages.length})</span>
            </TabsTrigger>
            <TabsTrigger value="decisions">
              <ShieldAlert className="size-3" aria-hidden="true" />
              <span>待审批</span>
              {pendingDecisions.length > 0 && (
                <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                  <AnimatedNumber value={pendingDecisions.length} />
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="workers">
              <Sliders className="size-3" aria-hidden="true" />
              <span>工作器与并发</span>
            </TabsTrigger>
          </TabsList>

          {/* Active Swarm Summary Bar (shown for Swarm-scoped tabs) */}
          {activeTab !== 'workers' && activeSwarm && (
            <div
              data-slot="active-swarm-header"
              className="flex flex-col gap-1.5 rounded-[11px] border border-border bg-background px-3 py-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <strong className="text-[13.5px] text-foreground">
                  {activeSwarm.title}
                </strong>
                <Badge variant={SWARM_STATUS_META[activeSwarm.status].variant}>
                  {SWARM_STATUS_META[activeSwarm.status].label}
                </Badge>
                <Badge variant="outline">
                  {SWARM_MODE_LABELS[activeSwarm.mode]}
                </Badge>
                <div className="ml-auto flex items-center gap-1">
                  {activeSwarm.status === 'active' && bridge.stopSwarm && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={stoppingSwarm}
                      onClick={() => void handleStopSwarm()}
                    >
                      <Square className="size-3" aria-hidden="true" />
                      <span>{stoppingSwarm ? '停止中…' : '停止蜂群'}</span>
                    </Button>
                  )}
                  {bridge.deleteSwarm && (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label="删除蜂群"
                      onClick={() => {
                        setForceDeleteWorktrees(false);
                        setDeleteDialogOpen(true);
                      }}
                    >
                      <Trash2
                        className="size-3.5 text-destructive"
                        aria-hidden="true"
                      />
                      <span>删除</span>
                    </Button>
                  )}
                </div>
              </div>
              <p className="m-0 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
                {activeSwarm.goal}
              </p>
              <span className="break-all font-mono text-[11px] text-muted-foreground">
                工作区：{activeSwarm.rootWorkspacePath}
              </span>
            </div>
          )}

          {/* Tab 1: Member Roster */}
          <TabsContent value="members" className="flex flex-col gap-2">
            {!activeSwarm ? (
              <div className="account-card">
                <p className="account-hint">
                  当前还没有蜂群任务。点击右上角「发起蜂群」从已启用的工作器配置档中启动协同任务。
                </p>
              </div>
            ) : loadingDetail && members.length === 0 ? (
              <p className="text-xs text-muted-foreground">正在加载成员名册…</p>
            ) : members.length === 0 ? (
              <p className="text-xs text-muted-foreground">该蜂群暂无成员。</p>
            ) : (
              <div
                data-slot="swarm-member-roster"
                className="flex flex-col gap-2"
              >
                {members.map((member) => {
                  const stateMeta = MEMBER_STATE_META[member.state];
                  const isQueued =
                    member.queuePosition !== undefined ||
                    (member.blockedBy && member.blockedBy.length > 0);
                  return (
                    <m.article
                      key={member.id}
                      data-member-id={member.id}
                      data-member-name={member.name}
                      data-member-state={member.state}
                      initial={MOTION_CARD_INITIAL}
                      animate={MOTION_CARD_ANIMATE}
                      exit={MOTION_CARD_EXIT}
                      transition={resolveTransition(MOTION_CARD_TRANSITION)}
                      className="flex flex-col gap-1.5 rounded-[11px] border border-border bg-background p-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <strong className="text-[13px] text-foreground">
                          @{member.name}
                        </strong>
                        <Badge variant="outline">
                          {MEMBER_ROLE_LABELS[member.role]}
                        </Badge>
                        <Badge variant={stateMeta.variant}>
                          {stateMeta.label}
                        </Badge>
                        <Badge variant="secondary">
                          {BACKEND_KIND_LABELS[member.backendKind]}
                        </Badge>
                        <Badge
                          variant={
                            member.access === 'read-write'
                              ? 'warning'
                              : 'secondary'
                          }
                        >
                          {member.access === 'read-write' ? '读写' : '只读'}
                        </Badge>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-muted-foreground">
                        <span>
                          配置档：
                          <code className="font-mono text-foreground">
                            {member.profileId}
                          </code>
                        </span>
                        {member.fallbackFromProfileId && (
                          <Badge variant="warning">
                            回退自 {member.fallbackFromProfileId}
                          </Badge>
                        )}
                        {member.resolvedModel && (
                          <span className="break-all font-mono text-foreground">
                            模型：{member.resolvedModel}
                          </span>
                        )}
                      </div>

                      {(member.branch || member.worktreePath) && (
                        <div
                          data-slot="member-worktree-badge"
                          className="flex items-start gap-1.5 rounded-[8px] border border-border bg-card px-2 py-1.5 font-mono text-[11px] leading-relaxed text-foreground"
                        >
                          <GitBranch
                            className="mt-0.5 size-3.5 shrink-0 text-primary"
                            aria-hidden="true"
                          />
                          <div className="min-w-0 flex-1 break-all whitespace-pre-wrap">
                            {member.branch && <div>分支：{member.branch}</div>}
                            {member.worktreePath && (
                              <div className="text-muted-foreground">
                                Worktree：{member.worktreePath}
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {isQueued && (
                        <div
                          data-slot="member-queue-badge"
                          className="flex flex-wrap items-center gap-1.5 rounded-[8px] border border-warning/40 bg-secondary/75 px-2 py-1.5 text-[11.5px]"
                        >
                          <Clock
                            className="size-3.5 shrink-0 text-warning"
                            aria-hidden="true"
                          />
                          {member.queuePosition !== undefined && (
                            <Badge variant="warning">
                              队列位次 #{member.queuePosition}
                            </Badge>
                          )}
                          {member.blockedBy && member.blockedBy.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="text-muted-foreground">
                                受限于并发桶：
                              </span>
                              {member.blockedBy.map((bucket) => (
                                <Badge
                                  key={bucket}
                                  variant="outline"
                                  className="break-all font-mono text-[10.5px]"
                                >
                                  {bucket}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {member.lastError && (
                        <div
                          role="alert"
                          className="flex items-start gap-1.5 rounded-[8px] border border-destructive/40 bg-accent px-2 py-1.5 text-[11.5px] text-destructive"
                        >
                          <AlertTriangle
                            className="mt-0.5 size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="break-words">
                            {member.lastError}
                          </span>
                        </div>
                      )}
                    </m.article>
                  );
                })}
              </div>
            )}
          </TabsContent>

          {/* Tab 2: Board Timeline & Human Composer */}
          <TabsContent value="board" className="flex flex-col gap-2.5">
            {!activeSwarm ? (
              <p className="text-xs text-muted-foreground">
                请先选择或发起一个蜂群以查看留言板。
              </p>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-muted-foreground">
                    单调递增消息流（最新 #{lastSeq}）
                  </span>
                  {bridge.listSwarmMessages && (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        void refreshMessages(
                          activeSwarm.id,
                          lastSeq > 0 ? lastSeq : undefined,
                        )
                      }
                    >
                      <RefreshCw className="size-3" aria-hidden="true" />
                      <span>拉取增量</span>
                    </Button>
                  )}
                </div>

                <ScrollArea className="max-h-[340px] rounded-[11px] border border-border bg-background p-2.5">
                  <div
                    data-slot="swarm-board-timeline"
                    className="flex flex-col gap-2.5"
                  >
                    {messages.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        留言板暂无消息。
                      </p>
                    ) : (
                      messages.map((msg) => (
                        <article
                          key={msg.id}
                          data-message-seq={msg.seq}
                          className="flex flex-col gap-1 rounded-[9px] border border-border bg-card p-2.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline" className="font-mono">
                              #{msg.seq}
                            </Badge>
                            <strong className="text-foreground">
                              {msg.authorType === 'user'
                                ? '你 (user)'
                                : msg.authorType === 'system'
                                  ? '系统'
                                  : `@${msg.author}`}
                            </strong>
                            <Badge variant="secondary">
                              {MESSAGE_KIND_LABELS[msg.kind]}
                            </Badge>
                            {msg.mentions.map((target) => (
                              <Badge
                                key={`${msg.id}:${target}`}
                                variant="default"
                              >
                                @{target}
                              </Badge>
                            ))}
                            <span className="ml-auto text-[11px] text-muted-foreground">
                              {formatShortTime(msg.createdAt)}
                            </span>
                          </div>
                          <MarkdownReply
                            text={msg.body}
                            className="text-[13px]"
                          />
                        </article>
                      ))
                    )}
                  </div>
                </ScrollArea>

                {bridge.postSwarmMessage && (
                  <div
                    data-slot="swarm-board-composer"
                    className="flex flex-col gap-1.5 rounded-[11px] border border-border bg-background p-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[11px] text-muted-foreground">
                        快捷提及：
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => insertMention('coordinator')}
                      >
                        @coordinator
                      </Button>
                      {members
                        .filter((mem) => mem.name !== 'coordinator')
                        .map((mem) => (
                          <Button
                            key={mem.id}
                            size="xs"
                            variant="ghost"
                            onClick={() => insertMention(mem.name)}
                          >
                            @{mem.name}
                          </Button>
                        ))}
                    </div>
                    <textarea
                      rows={2}
                      aria-label="发送蜂群指导消息"
                      placeholder="输入给 @coordinator 或指定成员的指导…"
                      className="rounded-[8px] border border-border bg-card p-2 text-xs text-foreground"
                      value={boardDraft}
                      onChange={(e) => setBoardDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (
                          e.key === 'Enter' &&
                          (e.ctrlKey || e.metaKey) &&
                          !e.nativeEvent.isComposing
                        ) {
                          e.preventDefault();
                          void handlePostMessage();
                        }
                      }}
                    />
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-muted-foreground">
                        发言身份由 Core 严格绑定为用户
                      </span>
                      <Button
                        size="xs"
                        variant="default"
                        disabled={postingMessage || !boardDraft.trim()}
                        onClick={() => void handlePostMessage()}
                      >
                        <Send className="size-3" aria-hidden="true" />
                        <span>
                          {postingMessage ? '发送中…' : '发送到留言板'}
                        </span>
                      </Button>
                    </div>
                  </div>
                )}
              </>
            )}
          </TabsContent>

          {/* Tab 3: Persistent SwarmDecisionInbox (independent from Bunny main queue) */}
          <TabsContent value="decisions" className="flex flex-col gap-2.5">
            {!activeSwarm ? (
              <p className="text-xs text-muted-foreground">
                请先选择蜂群以查看成员审批收件箱。
              </p>
            ) : (
              <div
                data-slot="swarm-decision-inbox"
                className="flex flex-col gap-2.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-muted-foreground">
                    独立蜂群审批收件箱（仅支持「仅允许这次 / 拒绝」）
                  </span>
                  {bridge.listSwarmDecisions && (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => void refreshDecisions(activeSwarm.id)}
                    >
                      <RefreshCw className="size-3" aria-hidden="true" />
                      <span>刷新审批</span>
                    </Button>
                  )}
                </div>

                {pendingDecisions.length === 0 ? (
                  <div className="account-card">
                    <p className="account-hint">当前蜂群暂无待处理审批请求。</p>
                  </div>
                ) : (
                  <MotionPresence initial={false}>
                    <div className="flex flex-col gap-2.5">
                      {pendingDecisions.map((decisionRecord) => (
                        <div
                          key={decisionRecord.id}
                          data-swarm-decision-id={decisionRecord.id}
                          data-swarm-scope-id={decisionRecord.swarmMeta.swarmId}
                          data-member-scope-id={
                            decisionRecord.swarmMeta.memberId
                          }
                          className="flex flex-col gap-1.5"
                        >
                          <div className="flex flex-wrap items-center gap-1 text-[11px]">
                            <Badge variant="outline">
                              蜂群 {decisionRecord.swarmMeta.swarmId}
                            </Badge>
                            <Badge variant="default">
                              成员 @{decisionRecord.swarmMeta.memberName}
                            </Badge>
                            <Badge variant="secondary" className="font-mono">
                              {decisionRecord.swarmMeta.memberId}
                            </Badge>
                          </div>
                          <AgentConfirmationCard
                            card={toSwarmPermissionCard(decisionRecord)}
                            allowAlwaysSupported={false}
                            submitting={
                              resolvingDecisionId === decisionRecord.id
                            }
                            resolve={(label, payload) =>
                              void handleResolveDecision(
                                decisionRecord,
                                label,
                                payload,
                              )
                            }
                          />
                        </div>
                      ))}
                    </div>
                  </MotionPresence>
                )}

                {resolvedDecisions.length > 0 && (
                  <div className="flex flex-col gap-1.5 border-t border-border pt-2">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      已处理审批记录（{resolvedDecisions.length}）
                    </span>
                    {resolvedDecisions.map((item) => (
                      <div
                        key={item.id}
                        className="flex flex-col gap-1 rounded-[9px] border border-border bg-background px-2.5 py-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <strong className="text-foreground">
                            @{item.memberName}
                          </strong>
                          <span className="text-muted-foreground">
                            {item.action}
                          </span>
                          <Badge
                            variant={
                              item.state === 'answered'
                                ? 'success'
                                : item.state === 'denied'
                                  ? 'destructive'
                                  : 'secondary'
                            }
                            className="ml-auto"
                          >
                            {DECISION_STATE_LABELS[item.state]}
                          </Badge>
                        </div>
                        <code className="break-all whitespace-pre-wrap font-mono text-[11px] text-muted-foreground">
                          {item.target}
                        </code>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </TabsContent>

          {/* Tab 4: Embedded Workers & 8-Dim Concurrency Config */}
          <TabsContent value="workers">
            <WorkersConfigPanel
              bridge={bridge}
              providers={providers}
              visible={activeTab === 'workers'}
              liveOccupancy={liveOccupancy}
              onNotify={onNotify}
              onProfilesChanged={() => void loadEnabledProfiles()}
            />
          </TabsContent>
        </Tabs>
      </div>

      {/* Delete Swarm Confirmation Dialog with Dirty Worktree Awareness */}
      <ConfirmAlertDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          setDeleteDialogOpen(open);
          if (!open) setForceDeleteWorktrees(false);
        }}
        title="确认删除该蜂群？"
        description={
          <span className="flex flex-col gap-2">
            <span>
              {activeSwarm?.status === 'active'
                ? `删除「${activeSwarm.title}」将先停止所有运行中的成员，并移除蜂群记录与留言板。`
                : `将永久移除蜂群「${activeSwarm?.title ?? ''}」的记录与留言板。`}
            </span>
            {shareWorktreeMembers.length > 0 && (
              <span className="flex flex-col gap-1.5 rounded-[9px] border border-warning/40 bg-secondary/75 p-2 text-xs text-foreground">
                <strong className="text-warning">
                  Worktree 安全保护（共 {shareWorktreeMembers.length}{' '}
                  个独立工作树）
                </strong>
                <span className="text-muted-foreground">
                  默认仅清理干净的 Worktree；存在未提交修改或未合并提交的脏
                  Worktree 将被安全保留在磁盘上。
                </span>
                <span className="flex flex-col gap-1 font-mono text-[11px] break-all whitespace-pre-wrap">
                  {shareWorktreeMembers.map((mem) => (
                    <span key={mem.id}>
                      • @{mem.name}: {mem.branch ?? 'detached'}
                      {mem.worktreePath ? ` (${mem.worktreePath})` : ''}
                    </span>
                  ))}
                </span>
                <label className="mt-1 inline-flex items-center gap-2 text-xs text-destructive">
                  <input
                    type="checkbox"
                    checked={forceDeleteWorktrees}
                    onChange={(e) => setForceDeleteWorktrees(e.target.checked)}
                  />
                  <span>
                    同时强制删除未提交/未合并的脏 Worktree（不可恢复）
                  </span>
                </label>
              </span>
            )}
          </span>
        }
        confirmLabel={
          forceDeleteWorktrees ? '强制删除蜂群与工作树' : '确认删除'
        }
        destructive
        onConfirm={handleConfirmDeleteSwarm}
      />
    </aside>
  );
});
