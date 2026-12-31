import type {
  BunnyBridge,
  PermissionReply,
  SwarmCoreEvent,
  SwarmDecisionRecord,
  SwarmMemberRecord,
  SwarmMessage,
  SwarmMode,
  SwarmPriority,
  SwarmSnapshot,
  SwarmSummary,
  SwarmWorkspaceKind,
  WorkerAccessMode,
  WorkerProfile,
} from '@tiny-bunny/shared-contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentConfirmationResolution } from '@/components/agent/AgentConfirmationCard';
import { useOptionalAppStores } from '@/stores';
import {
  mergeDecisionsById,
  mergeMessagesBySeq,
  type SwarmPanelTab,
  snapshotToSwarmSummary,
} from './swarm-helpers';

export interface UseSwarmControllerArgs {
  readonly bridge: BunnyBridge;
  readonly swarms: readonly SwarmSummary[];
  readonly initialSwarmId?: string | null;
  readonly initialTab?: SwarmPanelTab;
  readonly subscribeSwarmEvents?: (
    listener: (event: SwarmCoreEvent) => void,
  ) => () => void;
  readonly onSwarmsUpdated: (swarms: readonly SwarmSummary[]) => void;
  readonly onRefreshSwarmList?: () => Promise<void> | void;
  readonly onNotify?: (message: string) => void;
}

export function useSwarmController({
  bridge,
  swarms,
  initialSwarmId,
  initialTab,
  subscribeSwarmEvents: subscribeSwarmEventsProp,
  onSwarmsUpdated,
  onRefreshSwarmList,
  onNotify,
}: UseSwarmControllerArgs) {
  const appStores = useOptionalAppStores();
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

  const [boardDraft, setBoardDraft] = useState('');
  const [postingMessage, setPostingMessage] = useState(false);
  const [resolvingDecisionId, setResolvingDecisionId] = useState<string | null>(
    null,
  );
  const [stoppingSwarm, setStoppingSwarm] = useState(false);
  const [finishingSwarm, setFinishingSwarm] = useState(false);
  const [busyMemberId, setBusyMemberId] = useState<string | null>(null);
  const [killMemberTarget, setKillMemberTarget] =
    useState<SwarmMemberRecord | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [forceDeleteWorktrees, setForceDeleteWorktrees] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialSwarmId) setSelectedSwarmId(initialSwarmId);
  }, [initialSwarmId]);

  useEffect(() => {
    if (initialTab) setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const navStore = appStores?.navigation;
    if (!navStore) return;
    let lastSwarmNavVersion = navStore.getState().swarmNavVersion;
    return navStore.subscribe((nextState) => {
      if (nextState.swarmNavVersion === lastSwarmNavVersion) return;
      lastSwarmNavVersion = nextState.swarmNavVersion;
      if (nextState.route.kind === 'tasks' && nextState.route.tab === 'swarm') {
        if (nextState.route.swarmId)
          setSelectedSwarmId(nextState.route.swarmId);
        if (nextState.route.swarmTab) setActiveTab(nextState.route.swarmTab);
      }
    });
  }, [appStores]);

  useEffect(() => {
    if (selectedSwarmId && snapshot?.swarm.id === selectedSwarmId) return;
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
    if (loadedSwarmIdRef.current !== selectedSwarmId) {
      loadedSwarmIdRef.current = null;
      setSnapshot(null);
      setMessages([]);
      setDecisions([]);
    }
    void loadSwarmDetail(selectedSwarmId);
  }, [selectedSwarmId, loadSwarmDetail]);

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

  const applyUpdatedSnapshot = useCallback(
    (targetId: string, updated: SwarmSnapshot) => {
      if (selectedSwarmIdRef.current === targetId) {
        getSwarmSeqRef.current += 1;
        listMessagesSeqRef.current += 1;
        listDecisionsSeqRef.current += 1;
        loadedSwarmIdRef.current = targetId;
        setLoadingDetail(false);
        setSnapshot(updated);
        setMessages((prev) =>
          mergeMessagesBySeq(
            prev.filter((item) => item.swarmId === targetId),
            updated.messages,
          ),
        );
        setDecisions(updated.decisions);
      }
      const nextSummary = snapshotToSwarmSummary(updated);
      onSwarmsUpdatedRef.current(
        swarmsRef.current.map((s) => (s.id === targetId ? nextSummary : s)),
      );
    },
    [],
  );

  const handleStartSwarm = async () => {
    if (!bridge.startSwarm || startingSwarm) return;
    const goal = startGoal.trim();
    if (!goal) {
      setPanelError('请先输入蜂群任务目标。');
      return;
    }
    if (!startProfileId) {
      setPanelError(
        '当前没有可用的已启用工作器配置档，请先在「设置 › 高级」中启用。',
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
      applyUpdatedSnapshot(targetId, updated);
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

  const handleFinishSwarm = async () => {
    if (!bridge.finishSwarm || !selectedSwarmId || finishingSwarm) return;
    const targetId = selectedSwarmId;
    setFinishingSwarm(true);
    setPanelError(null);
    try {
      const updated = await bridge.finishSwarm(targetId);
      if (!mountedRef.current) return;
      applyUpdatedSnapshot(targetId, updated);
      onNotify?.(`已结束蜂群「${updated.swarm.title}」并汇总回流`);
      void refreshSwarmList();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : '结束蜂群失败';
      setPanelError(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setFinishingSwarm(false);
    }
  };

  const handleStopMember = async (member: SwarmMemberRecord) => {
    if (!bridge.stopSwarmMember || !selectedSwarmId || busyMemberId) return;
    const targetSwarmId = selectedSwarmId;
    setBusyMemberId(member.id);
    setPanelError(null);
    try {
      const updatedMember = await bridge.stopSwarmMember(
        targetSwarmId,
        member.id,
      );
      if (!mountedRef.current) return;
      if (selectedSwarmIdRef.current === targetSwarmId) {
        getSwarmSeqRef.current += 1;
        setLoadingDetail(false);
        setSnapshot((prev) => {
          if (!prev || prev.swarm.id !== targetSwarmId) return prev;
          loadedSwarmIdRef.current = targetSwarmId;
          return {
            ...prev,
            members: prev.members.map((m) =>
              m.id === updatedMember.id ? updatedMember : m,
            ),
          };
        });
      }
      onNotify?.(`已停止成员 @${member.name}`);
      void refreshSwarmList();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : '停止成员失败';
      setPanelError(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setBusyMemberId(null);
    }
  };

  const handleConfirmKillMember = async () => {
    if (!bridge.killSwarmMember || !selectedSwarmId || !killMemberTarget) {
      return;
    }
    const targetSwarmId = selectedSwarmId;
    const target = killMemberTarget;
    setBusyMemberId(target.id);
    setPanelError(null);
    try {
      const updated = await bridge.killSwarmMember(targetSwarmId, target.id);
      if (!mountedRef.current) return;
      setKillMemberTarget(null);
      applyUpdatedSnapshot(targetSwarmId, updated);
      onNotify?.(`已终止成员 @${target.name}`);
      void refreshSwarmList();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : '终止成员失败';
      setPanelError(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setBusyMemberId(null);
    }
  };

  const activeSwarmSummary = useMemo(
    () => swarms.find((s) => s.id === selectedSwarmId) ?? null,
    [swarms, selectedSwarmId],
  );
  const activeSwarm = snapshot?.swarm ?? activeSwarmSummary;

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

  return {
    selectedSwarmId,
    setSelectedSwarmId,
    activeTab,
    setActiveTab,
    activeSwarm,
    members,
    messages,
    pendingDecisions,
    resolvedDecisions,
    shareWorktreeMembers,
    lastSeq,
    enabledProfiles,
    loadingList,
    loadingDetail,
    panelError,
    startFormOpen,
    setStartFormOpen,
    startMode,
    setStartMode,
    startTitle,
    setStartTitle,
    startGoal,
    setStartGoal,
    startProfileId,
    setStartProfileId,
    startAccess,
    setStartAccess,
    startWorkspace,
    setStartWorkspace,
    startPriority,
    setStartPriority,
    startWorkerName,
    setStartWorkerName,
    startingSwarm,
    boardDraft,
    setBoardDraft,
    postingMessage,
    resolvingDecisionId,
    stoppingSwarm,
    finishingSwarm,
    busyMemberId,
    killMemberTarget,
    setKillMemberTarget,
    deleteDialogOpen,
    setDeleteDialogOpen,
    forceDeleteWorktrees,
    setForceDeleteWorktrees,
    loadEnabledProfiles,
    refreshSwarmList,
    refreshMessages,
    refreshDecisions,
    loadSwarmDetail,
    handleStartSwarm,
    handlePostMessage,
    handleResolveDecision,
    handleStopSwarm,
    handleFinishSwarm,
    handleStopMember,
    handleConfirmKillMember,
    handleConfirmDeleteSwarm,
    insertMention,
  };
}
