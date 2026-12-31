import type {
  AgentStatus,
  AttachmentRef,
  BoardTab,
  BunnyBridge,
  ChatMessage,
  CliSlashCommand,
  CompactionResult,
  ConversationId,
  DeliveryMode,
  FolderRef,
  HistoryEntryContext,
  HistoryLocationRef,
  HistorySearchOptions,
  MiniApp,
  PluginSelection,
  QueuedMessage,
  SettingsChange,
  Settings as SettingsData,
  SwarmSummary,
  Task,
  TurnOverConfirmation,
  TurnOverResult,
} from '@tiny-bunny/shared-contract';
import {
  ArrowDown,
  ArrowLeft,
  Blocks,
  Command as CommandIcon,
  LayoutGrid,
  PanelRight,
  Rabbit,
  RefreshCw,
  Settings2,
  Users,
} from 'lucide-react';
import { m } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Composer, Feed, Request, type RequestResolution } from './Chat';
import { CliChatDrawer, type CliChatDrawerTab } from './CliChatPanels';
import { BtwCard } from './components/BtwCard';
import { CommandPalette } from './components/CommandPalette';
import { ConfirmAlertDialog } from './components/ConfirmAlertDialog';
import { SwarmPanel, type SwarmPanelTab } from './components/SwarmPanel';
import { SwarmStrip } from './components/SwarmStrip';
import { emitToastNotification, ToasterHost } from './components/ToasterHost';
import { Badge } from './components/ui/badge';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from './components/ui/popover';
import { PortalContainerProvider } from './components/ui/portal-container';
import { Switch } from './components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './components/ui/tooltip';
import {
  BridgeProvider,
  type BunnyShellHost,
  useBridge,
  useShellHost,
} from './context/BridgeContext';
import { useLatestRequest } from './hooks/useLatestRequest';
import {
  classifyBtwScopeTransition,
  executeBtwFlow,
  isLocalBtwCommand,
  mergeLocalSlashCommands,
} from './lib/btw';
import {
  MOTION_EASE_OUT,
  MOTION_FLOAT_ANIMATE,
  MOTION_FLOAT_EXIT,
  MOTION_FLOAT_INITIAL,
  MotionPresence,
  MotionRoot,
  resolveTransition,
} from './lib/motion';
import { useChatStickToBottom } from './lib/use-chat-scroll';
import {
  Board,
  type HistoryJumpOutcome,
  type HistoryLocateResult,
  MiniAppSurface,
  Settings,
} from './Panels';
import { normalizeCommandName } from './SlashMenu';
import {
  type AppStores,
  type ConversationKey,
  connectShellLifecycle,
  createAppStores,
  DEFAULT_CONV_LOCAL,
  deriveLayoutMode,
  getActiveAppId,
  getBoardTabFromRoute,
  isBoardRoute,
  isSwarmRoute,
  isUsageDrawerRoute,
  type ShellLifecycleController,
  StoresProvider,
  toConversationKey,
  useAppStores,
  useConversationStore,
  useHistoryStore,
  useNavigationStore,
  useShellStore,
  useSwarmStore,
  useWorkersStore,
} from './stores';
import './style.css';

declare global {
  interface Window {
    tinyBunny?: BunnyBridge;
    tinyBunnyShell?: BunnyShellHost;
  }
}

const IDLE_STATUS: AgentStatus = { state: 'idle', label: '我在' };
const EMPTY_MESSAGES: readonly ChatMessage[] = [];
const EMPTY_QUEUE: readonly QueuedMessage[] = [];
const EMPTY_PLUGINS: readonly PluginSelection[] = [];

function extractMessageIdFromHistoryEntryId(
  entryId: string,
  segmentId: string,
): string | undefined {
  const prefix = `hist-${segmentId}-`;
  if (!entryId.startsWith(prefix)) return undefined;
  let remainder = entryId.slice(prefix.length);
  if (remainder.endsWith('-term')) {
    remainder = remainder.slice(0, -'-term'.length);
  }
  return remainder.length > 0 ? remainder : undefined;
}

let requestNumber = 0;
const nextRequestId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${Date.now()}-${++requestNumber}`;

function formatTurnOverFailure(
  code: Extract<TurnOverResult, { status: 'failed' }>['code'],
): string {
  switch (code) {
    case 'busy':
      return '当前回复还在进行中，已为你保留全部对话、草稿和排队消息，请等完成或停止后再试。';
    case 'confirmation-expired':
      return '翻篇确认已过期，已为你保留当前内容，请再点一次确认翻篇。';
    case 'stale-segment':
      return '页面状态刚刚更新，已为你保留当前内容，请重新确认翻篇。';
    case 'runtime-unavailable':
      return '核心服务暂不可用，已为你保留全部对话、草稿和排队消息，请稍后再试。';
    case 'reset-failed':
      return '重置上下文未成功，已为你保留全部对话、草稿和排队消息，可稍后重试。';
  }
}

function formatCompactionResult(result: CompactionResult): string {
  if (result.status === 'compacted') {
    if (
      typeof result.beforeTokens === 'number' &&
      typeof result.afterTokens === 'number' &&
      Number.isFinite(result.beforeTokens) &&
      Number.isFinite(result.afterTokens) &&
      result.beforeTokens > 0 &&
      result.afterTokens >= 0 &&
      result.beforeTokens > result.afterTokens
    ) {
      const pct = Math.max(
        1,
        Math.min(
          99,
          Math.round(
            ((result.beforeTokens - result.afterTokens) / result.beforeTokens) *
              100,
          ),
        ),
      );
      return `上下文压缩完成，节省约 ${pct}% 空间`;
    }
    return '上下文压缩完成';
  }
  if (result.status === 'not-needed') {
    return '当前上下文还很精简，暂不需要压缩';
  }
  switch (result.code) {
    case 'busy':
      return '当前正在回复中，请等完成或停止后再压缩上下文';
    case 'runtime-unavailable':
      return '核心服务暂不可用，稍后再试压缩上下文';
    case 'compaction-failed':
      return '压缩上下文未成功，原有对话均已保留';
  }
}

function BridgeUnavailableView() {
  return (
    <main data-theme="system">
      <section className="bridge-error-shell" role="alert">
        <span className="avatar">
          <Rabbit size={23} />
        </span>
        <strong className="brand">Tiny Bunny</strong>
        <p>
          未检测到桌面运行桥接（<code>window.tinyBunny</code>）。请通过 Tiny
          Bunny Electron 桌面端启动应用，而非直接在普通浏览器打开静态页面。
        </p>
      </section>
    </main>
  );
}

function LiveApp() {
  const liveBridge = useBridge();
  const shellHost = useShellHost();
  const stores = useAppStores();

  // Domain store slices via React 19 useSyncExternalStore.
  const liveShell = useShellStore((s) => s.shell);
  const coreDisconnected = useShellStore((s) => s.coreDisconnected);
  const route = useNavigationStore((s) => s.route);
  const overlay = useNavigationStore((s) => s.overlay);
  const swarmSummaries = useSwarmStore((s) => s.summaries);
  const liveWorkerOccupancy = useWorkersStore((s) => s.liveOccupancy);
  const historyState = useHistoryStore((s) => s);

  const answers = useConversationStore((s) => s.cardAnswers);
  const submittingCardId = useConversationStore((s) => s.submittingCardId);
  const allowAlwaysByCardId = useConversationStore(
    (s) => s.allowAlwaysByCardId,
  );
  const handled = useConversationStore((s) => s.handledNoticeIds);
  const pendingDraftReplace = useConversationStore(
    (s) => s.pendingDraftReplace,
  );
  const btwCard = useConversationStore((s) => s.btwCard);
  const focusedMessageId = useConversationStore((s) => s.focusedMessageId);
  const slashCommands = useConversationStore((s) => s.slashCommands);
  const slashCommandsConversationId = useConversationStore(
    (s) => s.slashCommandsConversationId,
  );
  const slashCommandsLoading = useConversationStore(
    (s) => s.slashCommandsLoading,
  );
  const slashCommandsStatus = useConversationStore(
    (s) => s.slashCommandsStatus,
  );

  // Ephemeral UI-only state & race guards.
  const [toastAnnouncement, setToastAnnouncement] = useState('');
  const [portalLayerEl, setPortalLayerEl] = useState<HTMLDivElement | null>(
    null,
  );
  const toastTimerRef = useRef<number | undefined>(undefined);
  const lifecycleRef = useRef<ShellLifecycleController | null>(null);
  const miniAppOpenChainRef = useRef<Promise<void>>(Promise.resolve());
  const slashLoadGuard = useLatestRequest();
  const navigationGuard = useLatestRequest();
  const btwGuard = useLatestRequest();
  const btwRetryRequestRef = useRef<{
    readonly conversationKey: ConversationKey;
    segmentId: string;
    readonly question: string;
    readonly requestId: string;
  } | null>(null);
  const btwActiveBindingRef = useRef<{
    readonly conversationKey: ConversationKey;
    segmentId: string;
  } | null>(null);
  const prevBtwScopeRef = useRef<{
    readonly conversationKey: ConversationKey;
    readonly segmentId: string;
  } | null>(null);
  const scrolledFocusedIdRef = useRef<string | null>(null);
  const chatScroll = useChatStickToBottom();

  const notify = useCallback((message: string) => {
    const trimmed = message.trim();
    if (toastTimerRef.current !== undefined) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = undefined;
    }
    if (!trimmed) {
      setToastAnnouncement('');
      return;
    }
    setToastAnnouncement(trimmed);
    emitToastNotification(trimmed);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = undefined;
      setToastAnnouncement('');
    }, 2600);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== undefined) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Derive active conversation & route presentation from stores.
  const hasRealtime = Boolean(liveBridge.realtime);
  const hasQueryHistory = Boolean(liveBridge.queryHistory);
  const hasLocateHistory = Boolean(liveBridge.locateHistoryEntry);
  const activeTheme = liveShell.settings.preferences.theme;

  const activeAppId = getActiveAppId(route);
  const app = activeAppId
    ? liveShell.board.miniapps.find((a) => a.id === activeAppId)
    : undefined;
  const appDetail = app ? liveShell.details[app.id] : undefined;
  const preview = route.kind === 'miniapp' && Boolean(route.preview);

  const layoutMode = deriveLayoutMode(route, {
    hasResolvedMiniApp: Boolean(app),
  });
  const isDeskLayout = layoutMode === 'desk';
  const boardOpen = isBoardRoute(route);
  const boardTab = getBoardTabFromRoute(route);
  const swarmOpen = isSwarmRoute(route);
  const usageOpen = isUsageDrawerRoute(route);
  const settingsOpen = route.kind === 'settings';
  const miniAppsListOpen = route.kind === 'miniapp' && !route.appId;
  const selectedTaskId =
    route.kind === 'tasks' && route.tab !== 'swarm'
      ? (route.taskId ?? null)
      : null;

  const conversationKey: ConversationKey = toConversationKey(app?.id);
  const conversationId: ConversationId = app
    ? (appDetail?.conversationId ?? conversationKey)
    : (liveShell.bunny.conversationId ?? 'bunny');
  const activeSegmentId = app
    ? (appDetail?.segmentId ?? '')
    : liveShell.bunny.segmentId;

  const convLocal = useConversationStore(
    useCallback(
      (s) => s.byKey[conversationKey] ?? DEFAULT_CONV_LOCAL,
      [conversationKey],
    ),
  );
  const draft = convLocal.draft;
  const attachments = convLocal.attachments;
  const folders = convLocal.folders;
  const deliveryMode = convLocal.deliveryMode;
  const queueMessages: readonly QueuedMessage[] =
    convLocal.queue?.messages ?? EMPTY_QUEUE;
  const turnOverError = convLocal.turnOverError;
  const pendingTurnOver = convLocal.turnOverConfirmation;
  const lifecycleBusy = convLocal.lifecycleBusy;

  const activeProjectId = useMemo(() => {
    const segProjectId = (
      app ? appDetail?.projectId : liveShell.bunny.projectId
    )?.trim();
    return segProjectId && segProjectId.length > 0 ? segProjectId : undefined;
  }, [app, appDetail?.projectId, liveShell.bunny.projectId]);

  const projectLabelsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const grant of liveShell.settings.files.folders) {
      const id = grant.folder.id?.trim();
      const name = grant.folder.name?.trim();
      if (id && name && !map.has(id)) {
        map.set(id, name);
      }
    }
    return map;
  }, [liveShell.settings.files.folders]);

  const messages: readonly ChatMessage[] = app
    ? (appDetail?.messages ?? EMPTY_MESSAGES)
    : liveShell.bunny.messages;

  const activePlugins: readonly PluginSelection[] = useMemo(
    () =>
      app
        ? (appDetail?.plugins ?? [
            { ...app, own: true, active: true, selected: true },
          ])
        : EMPTY_PLUGINS,
    [app, appDetail?.plugins],
  );

  const pending = useMemo(
    () =>
      liveShell.cards.filter((c) => c.state === 'pending' && !answers[c.id]),
    [liveShell.cards, answers],
  );
  const card = pending.find((c) =>
    c.source.kind !== 'miniapp' ? !app : !app || c.source.appId === app.id,
  );
  const status = app
    ? (appDetail?.status ?? IDLE_STATUS)
    : liveShell.bunny.status;
  const busy = status.state === 'working' || status.state === 'waiting';
  const runningTasks = useMemo(
    () =>
      liveShell.board.tasks.filter(
        (t) =>
          t.state === 'running' ||
          t.state === 'queued' ||
          t.state === 'waiting',
      ),
    [liveShell.board.tasks],
  );
  const notice = liveShell.notices.find(
    (n) =>
      !handled.includes(n.id) &&
      (n.target.kind !== 'request' || !answers[n.target.requestId]),
  );

  // Helper reading live derived conversation identity from stores (avoids stale closures).
  const getCurrentConversationMeta = useCallback(() => {
    const shell = stores.shell.getState().shell;
    const currentRoute = stores.navigation.getState().route;
    const currentAppId = getActiveAppId(currentRoute);
    const currentApp = currentAppId
      ? shell.board.miniapps.find((a) => a.id === currentAppId)
      : undefined;
    const currentDetail = currentApp ? shell.details[currentApp.id] : undefined;
    const key = toConversationKey(currentApp?.id);
    const convId: ConversationId = currentApp
      ? (currentDetail?.conversationId ?? key)
      : (shell.bunny.conversationId ?? 'bunny');
    const segmentId = currentApp
      ? (currentDetail?.segmentId ?? '')
      : shell.bunny.segmentId;
    const convStatus = currentApp
      ? (currentDetail?.status ?? IDLE_STATUS)
      : shell.bunny.status;
    const convBusy =
      convStatus.state === 'working' || convStatus.state === 'waiting';
    const convMessages = currentApp
      ? (currentDetail?.messages ?? EMPTY_MESSAGES)
      : shell.bunny.messages;
    const convPlugins: readonly PluginSelection[] = currentApp
      ? (currentDetail?.plugins ?? [
          { ...currentApp, own: true, active: true, selected: true },
        ])
      : EMPTY_PLUGINS;
    return {
      app: currentApp,
      key,
      conversationId: convId,
      segmentId,
      busy: convBusy,
      messages: convMessages,
      plugins: convPlugins,
    };
  }, [stores]);

  // Wire shell lifecycle (initial snapshot + SSE + WP-D3 onResyncRequired) and store transition subscribers.
  useEffect(() => {
    const unsubSnapshots = stores.shell.subscribeSnapshots(
      ({ snapshot, restoredDrafts }) => {
        stores.conversation.restoreDetailDrafts(restoredDrafts);
        void stores.history.bootstrapFromSnapshot(
          liveBridge,
          stores.shell,
          snapshot.state,
        );
        void stores.swarm.refreshSummaries(liveBridge);
      },
    );

    const unsubTransitions = stores.shell.subscribeTransitions((transition) => {
      for (const appended of transition.appendedDrafts) {
        stores.conversation.appendDraft(
          appended.conversationKey,
          appended.text,
        );
      }
      if (transition.workerOccupancy) {
        stores.workers.setLiveOccupancy(transition.workerOccupancy);
      }
      if (transition.swarmEvents.length > 0) {
        stores.swarm.dispatchEvents(transition.swarmEvents);
        stores.swarm.scheduleRefresh(liveBridge);
      }
      if (transition.changedSegments.length > 0) {
        for (const seg of transition.changedSegments) {
          stores.conversation.clearTurnOverState(seg.conversationKey);
        }
        void stores.history.refreshLatest(liveBridge, stores.shell);
        stores.account.refreshSegmentProjectIds(liveBridge, stores.shell);
      }
    });

    const controller = connectShellLifecycle({
      bridge: liveBridge,
      shellStore: stores.shell,
    });
    lifecycleRef.current = controller;

    return () => {
      controller.dispose();
      if (lifecycleRef.current === controller) {
        lifecycleRef.current = null;
      }
      unsubTransitions();
      unsubSnapshots();
    };
  }, [liveBridge, stores]);

  // Subscribe to realtime message queue updates keyed uniformly by ConversationKey.
  useEffect(() => {
    const realtime = liveBridge.realtime;
    if (!realtime || !conversationId) return;
    let cancelled = false;
    const targetKey = conversationKey;

    const unsubscribe = realtime.subscribeQueue(conversationId, {}, (event) => {
      if (cancelled) return;
      if (event.type === 'queue.changed' && event.queue) {
        stores.conversation.applyQueueSnapshot(targetKey, event.queue, {
          force: event.cursor === '',
        });
      }
    });

    void realtime
      .listQueue(conversationId)
      .then((queue) => {
        if (cancelled) return;
        stores.conversation.applyQueueSnapshot(targetKey, queue);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [liveBridge, stores, conversationId, conversationKey]);

  // Single layout-mode notification to Electron Main derived exclusively from Route.
  useEffect(() => {
    shellHost?.setLayoutMode(layoutMode);
  }, [layoutMode, shellHost]);

  const refreshSettingsFromCore = useCallback(
    () => stores.account.refreshSettings(liveBridge, stores.shell),
    [liveBridge, stores],
  );

  const refreshSnapshotFromCore = useCallback(() => {
    void liveBridge
      .getSnapshot()
      .then((snap) => {
        lifecycleRef.current?.clearPendingDeltas();
        stores.shell.replaceSnapshot(snap, 'manual');
      })
      .catch(() => undefined);
  }, [liveBridge, stores]);

  const loadSlashCommands = useCallback(() => {
    const cliChat = liveBridge.cliChat;
    const { conversationId: targetConvId } = getCurrentConversationMeta();
    if (!cliChat) {
      stores.conversation.setSlashCommandsState({
        slashCommands: [],
        slashCommandsConversationId: targetConvId,
        slashCommandsStatus: 'ready',
      });
      return;
    }
    const token = slashLoadGuard.next();
    const convState = stores.conversation.getState();
    const switchingConversation =
      convState.slashCommandsConversationId !== targetConvId;
    if (switchingConversation) {
      stores.conversation.setSlashCommandsState({
        slashCommands: [],
        slashCommandsConversationId: null,
        slashCommandsStatus: 'loading',
        slashCommandsLoading: true,
      });
    } else {
      stores.conversation.setSlashCommandsState({
        slashCommandsStatus:
          convState.slashCommandsStatus === 'ready' ? 'ready' : 'loading',
        slashCommandsLoading: true,
      });
    }
    void cliChat
      .listCommands(targetConvId)
      .then((list) => {
        if (
          !token.isCurrent() ||
          getCurrentConversationMeta().conversationId !== targetConvId
        ) {
          return;
        }
        stores.conversation.setSlashCommandsState({
          slashCommands: list,
          slashCommandsConversationId: targetConvId,
          slashCommandsStatus: 'ready',
        });
      })
      .catch(() => {
        if (
          !token.isCurrent() ||
          getCurrentConversationMeta().conversationId !== targetConvId
        ) {
          return;
        }
        const cur = stores.conversation.getState();
        stores.conversation.setSlashCommandsState({
          slashCommandsStatus:
            cur.slashCommandsStatus === 'ready' &&
            cur.slashCommandsConversationId === targetConvId
              ? 'ready'
              : 'error',
        });
      })
      .finally(() => {
        if (
          token.isCurrent() &&
          getCurrentConversationMeta().conversationId === targetConvId
        ) {
          stores.conversation.setSlashCommandsState({
            slashCommandsLoading: false,
          });
        }
      });
  }, [liveBridge, stores, getCurrentConversationMeta, slashLoadGuard]);

  const handleExtensionsUpdated = useCallback(() => {
    stores.extensions.markUpdated();
    void refreshSettingsFromCore();
    refreshSnapshotFromCore();
  }, [stores, refreshSettingsFromCore, refreshSnapshotFromCore]);

  useEffect(() => {
    void conversationId;
    loadSlashCommands();
  }, [conversationId, loadSlashCommands]);

  // Navigation actions.
  const show = useCallback(
    (next?: BoardTab | 'settings' | 'swarm') => {
      if (!next) {
        stores.navigation.closePanel();
        return;
      }
      if (next === 'settings') {
        stores.navigation.openSettings();
        return;
      }
      if (next === 'swarm') {
        stores.navigation.openSwarm();
        return;
      }
      stores.navigation.openBoardTab(next);
    },
    [stores],
  );

  const handlePanelRefreshSwarmList = useCallback(
    () =>
      stores.swarm.refreshSummaries(liveBridge, {
        propagateError: true,
      }),
    [liveBridge, stores],
  );

  const handleSwarmSummariesMutation = useCallback(
    (next: readonly SwarmSummary[]) => {
      stores.swarm.setSummariesOptimistic(next);
    },
    [stores],
  );

  const handleOpenSwarmPanel = useCallback(
    (options?: { readonly swarmId?: string; readonly tab?: SwarmPanelTab }) => {
      stores.navigation.openSwarm(options);
      void stores.swarm.refreshSummaries(liveBridge);
    },
    [liveBridge, stores],
  );

  const handleOpenSwarmFromPalette = useCallback(() => {
    handleOpenSwarmPanel();
  }, [handleOpenSwarmPanel]);

  const handleOpenWorkersFromPalette = useCallback(() => {
    handleOpenSwarmPanel({ tab: 'workers' });
  }, [handleOpenSwarmPanel]);

  const handleCloseSwarmPanel = useCallback(() => {
    stores.navigation.closePanel();
  }, [stores]);

  const openChatDrawer = useCallback(
    (next: CliChatDrawerTab | null) => {
      if (next === 'usage') {
        stores.navigation.openUsageDrawer();
      } else {
        stores.navigation.closePanel();
      }
    },
    [stores],
  );

  const handleSelectTask = useCallback(
    (taskId: string | null) => {
      stores.navigation.selectTask(taskId);
    },
    [stores],
  );

  const handleCompact = useCallback(
    async (
      customInstructions?: string,
    ): Promise<CompactionResult | undefined> => {
      const { key: targetKey, conversationId: targetConvId } =
        getCurrentConversationMeta();
      const trimmed = customInstructions?.trim() || undefined;
      const realtime = liveBridge.realtime;
      if (!realtime) {
        notify('当前核心服务暂不支持手动压缩上下文');
        return { status: 'failed', code: 'runtime-unavailable' };
      }
      if (stores.conversation.getConversation(targetKey).lifecycleBusy) {
        notify('当前会话已有压缩或翻篇操作在进行，请稍候');
        return { status: 'failed', code: 'busy' };
      }
      stores.conversation.setLifecycleBusy(targetKey, true);
      try {
        const result = await realtime.compactConversation(
          targetConvId,
          trimmed,
        );
        notify(formatCompactionResult(result));
        return result;
      } catch (err) {
        notify(
          err instanceof Error ? err.message : '压缩上下文失败，原对话已保留',
        );
        return { status: 'failed', code: 'compaction-failed' };
      } finally {
        stores.conversation.setLifecycleBusy(targetKey, false);
      }
    },
    [liveBridge, stores, getCurrentConversationMeta, notify],
  );

  const handleUnmatchedSlashCommand = useCallback(
    async (token: string) => {
      const name = normalizeCommandName(token);
      const convState = stores.conversation.getState();
      const { conversationId: currentConvId } = getCurrentConversationMeta();
      if (
        convState.slashCommandsStatus === 'loading' ||
        convState.slashCommandsLoading ||
        (convState.slashCommandsStatus !== 'error' &&
          convState.slashCommandsConversationId !== currentConvId)
      ) {
        notify('命令目录正在加载，已为你保留输入，请稍候再试');
        return;
      }
      if (convState.slashCommandsStatus === 'error') {
        loadSlashCommands();
        notify('命令目录暂未就绪，正在重试加载，已为你保留输入');
        return;
      }
      notify(
        name
          ? `未找到可用命令 /${name}，输入 / 查看支持的命令`
          : '请输入有效的快捷命令',
      );
    },
    [stores, getCurrentConversationMeta, loadSlashCommands, notify],
  );

  const slashCommandsReadyForConversation =
    slashCommandsStatus === 'ready' &&
    slashCommandsConversationId === conversationId;

  const effectiveSlashCommands = useMemo(
    () =>
      slashCommandsReadyForConversation
        ? mergeLocalSlashCommands(slashCommands, Boolean(liveBridge.cliChat))
        : [],
    [slashCommands, slashCommandsReadyForConversation, liveBridge.cliChat],
  );

  const handleDismissBtw = useCallback(() => {
    btwGuard.invalidate();
    btwRetryRequestRef.current = null;
    btwActiveBindingRef.current = null;
    stores.conversation.setBtwCard(null);
  }, [btwGuard, stores]);

  useEffect(() => {
    const nextScope = { conversationKey, segmentId: activeSegmentId };
    const prevScope = prevBtwScopeRef.current;
    prevBtwScopeRef.current = nextScope;
    if (!prevScope) return;
    const transition = classifyBtwScopeTransition(prevScope, nextScope);
    if (transition === 'unchanged') return;
    if (transition === 'bind-initial-segment') {
      if (
        btwActiveBindingRef.current &&
        btwActiveBindingRef.current.conversationKey === conversationKey &&
        btwActiveBindingRef.current.segmentId === ''
      ) {
        btwActiveBindingRef.current.segmentId = activeSegmentId;
      }
      if (
        btwRetryRequestRef.current &&
        btwRetryRequestRef.current.conversationKey === conversationKey &&
        btwRetryRequestRef.current.segmentId === ''
      ) {
        btwRetryRequestRef.current.segmentId = activeSegmentId;
      }
      return;
    }
    btwGuard.invalidate();
    btwRetryRequestRef.current = null;
    btwActiveBindingRef.current = null;
    stores.conversation.setBtwCard(null);
  }, [conversationKey, activeSegmentId, btwGuard, stores]);

  const handlePrefillSlashFromPalette = useCallback(
    (nextDraft: string) => {
      const { key: targetKey } = getCurrentConversationMeta();
      stores.navigation.closePanel();
      const existingDraft =
        stores.conversation.getConversation(targetKey).draft;
      if (existingDraft.trim().length > 0 && existingDraft !== nextDraft) {
        stores.conversation.setPendingDraftReplace({
          conversationKey: targetKey,
          existingDraft,
          nextDraft,
        });
        return;
      }
      stores.conversation.setDraft(targetKey, nextDraft);
      stores.navigation.requestComposerFocus(targetKey);
    },
    [stores, getCurrentConversationMeta],
  );

  const handleOpenBoardFromPalette = useCallback(
    (nextTab: BoardTab) => {
      navigationGuard.invalidate();
      stores.navigation.openBoardTab(nextTab);
    },
    [navigationGuard, stores],
  );

  const handleOpenHistoryFromPalette = useCallback(() => {
    navigationGuard.invalidate();
    stores.navigation.openHistory();
  }, [navigationGuard, stores]);

  const handleOpenSettingsFromPalette = useCallback(() => {
    navigationGuard.invalidate();
    stores.navigation.openSettings();
  }, [navigationGuard, stores]);

  const handleOpenUsageFromPalette = useCallback(() => {
    stores.navigation.openUsageDrawer();
  }, [stores]);

  const handleExecuteSlashCommand = useCallback(
    async (
      command: CliSlashCommand,
      args: string,
      options?: { readonly source?: 'composer' | 'palette' },
    ) => {
      const fromPalette = options?.source === 'palette';
      const {
        key: targetKey,
        conversationId: targetConvId,
        segmentId: targetSegmentId,
      } = getCurrentConversationMeta();
      const name = normalizeCommandName(command.name);

      if (command.availability !== 'available') {
        notify(
          command.unavailableReason
            ? `暂不可用：${command.unavailableReason}`
            : '该命令当前暂不可用',
        );
        return;
      }

      const cliChat = liveBridge.cliChat;
      if (!cliChat) {
        notify('当前核心服务未提供快捷命令通道');
        return;
      }

      const restoredDraft = args ? `/${name} ${args}` : `/${name}`;
      const restoreDraftIfEmpty = (value = restoredDraft) => {
        if (fromPalette) return;
        stores.conversation.restoreDraftIfEmpty(targetKey, value);
      };

      if (!fromPalette) {
        stores.conversation.setDraft(targetKey, '');
      }

      if (command.source === 'builtin' && name === 'compact') {
        const compactResult = await handleCompact(args || undefined);
        if (compactResult?.status === 'failed') {
          restoreDraftIfEmpty();
        }
        return;
      }

      if (isLocalBtwCommand(command)) {
        const question = args.trim();
        if (!question) {
          if (fromPalette) {
            handlePrefillSlashFromPalette('/btw ');
          } else {
            restoreDraftIfEmpty('/btw ');
          }
          notify('请在 /btw 后输入想顺手问的问题');
          return;
        }
        const btwToken = btwGuard.next();
        const binding = {
          conversationKey: targetKey,
          segmentId: targetSegmentId,
        };
        btwActiveBindingRef.current = binding;
        const existingRetry = btwRetryRequestRef.current;
        const retryMatches =
          existingRetry !== null &&
          existingRetry.conversationKey === targetKey &&
          existingRetry.question === question &&
          (existingRetry.segmentId === targetSegmentId ||
            existingRetry.segmentId === '' ||
            targetSegmentId === '');
        const requestId = retryMatches
          ? existingRetry.requestId
          : nextRequestId();
        if (existingRetry && !retryMatches) {
          btwRetryRequestRef.current = null;
        }
        const isCurrentBtw = () => {
          if (!btwToken.isCurrent()) return false;
          const current = getCurrentConversationMeta();
          if (current.key !== targetKey) return false;
          if (binding.segmentId === '' && current.segmentId !== '') {
            binding.segmentId = current.segmentId;
          }
          return current.segmentId === binding.segmentId;
        };
        await executeBtwFlow({
          cliChat,
          conversationId: targetConvId,
          question,
          requestId,
          isCurrent: isCurrentBtw,
          onUpdate: (nextCard) => {
            if (!isCurrentBtw()) return;
            stores.conversation.setBtwCard(nextCard);
          },
          onRestoreDraft: () => {
            if (!isCurrentBtw()) return;
            restoreDraftIfEmpty();
          },
          onNotify: (message) => {
            if (!isCurrentBtw()) return;
            notify(message);
          },
          onKeepRetryRequestId: (id) => {
            if (!isCurrentBtw()) return;
            btwRetryRequestRef.current = {
              conversationKey: targetKey,
              segmentId: binding.segmentId,
              question,
              requestId: id,
            };
          },
          onClearRetryRequestId: () => {
            if (btwRetryRequestRef.current?.requestId === requestId) {
              btwRetryRequestRef.current = null;
            }
          },
        });
        return;
      }

      try {
        const navIdBefore = navigationGuard.currentId();
        const panelVersionBefore = stores.navigation.getState().panelVersion;
        const result = await cliChat.executeCommand(targetConvId, {
          commandId: command.id,
          args,
        });
        if (result.status === 'open-panel') {
          if (
            !navigationGuard.isCurrent(navIdBefore) ||
            panelVersionBefore !== stores.navigation.getState().panelVersion ||
            getCurrentConversationMeta().key !== targetKey
          ) {
            return;
          }
          if (result.panel === 'usage') handleOpenUsageFromPalette();
          else if (result.panel === 'tasks')
            handleOpenBoardFromPalette(
              name === 'library' ? 'library' : 'tasks',
            );
          else handleOpenSettingsFromPalette();
        } else if (result.status === 'handled') {
          refreshSnapshotFromCore();
          notify(`已执行 /${name}`);
        } else if (result.reason === 'invalid-arguments') {
          const draftPrefix = `/${name} ${args}`.trimEnd();
          if (fromPalette) {
            handlePrefillSlashFromPalette(`${draftPrefix} `);
          } else {
            restoreDraftIfEmpty(`${draftPrefix} `);
          }
          notify('命令参数不完整或格式无效，请补充后重试');
        } else if (result.reason === 'confirmation-required') {
          notify(
            '该操作需要二次确认，请使用输入栏下方「翻篇」或对应确认按钮操作',
          );
        } else {
          restoreDraftIfEmpty();
          loadSlashCommands();
          notify(
            command.unavailableReason
              ? `暂不可用：${command.unavailableReason}`
              : '该命令当前暂不可用',
          );
        }
      } catch (err) {
        restoreDraftIfEmpty();
        notify(err instanceof Error ? err.message : `执行 /${name} 失败`);
      }
    },
    [
      liveBridge,
      stores,
      getCurrentConversationMeta,
      handleCompact,
      handlePrefillSlashFromPalette,
      handleOpenUsageFromPalette,
      handleOpenBoardFromPalette,
      handleOpenSettingsFromPalette,
      refreshSnapshotFromCore,
      loadSlashCommands,
      btwGuard,
      navigationGuard,
      notify,
    ],
  );

  const handleExecuteSlashCommandFromPalette = useCallback(
    (command: CliSlashCommand, args: string) =>
      handleExecuteSlashCommand(command, args, { source: 'palette' }),
    [handleExecuteSlashCommand],
  );

  useEffect(() => {
    void conversationKey;
    scrolledFocusedIdRef.current = null;
    if (!focusedMessageId) return;
    const timer = window.setTimeout(() => {
      stores.conversation.setFocusedMessageId((prev) =>
        prev === focusedMessageId ? null : prev,
      );
    }, 2600);
    return () => {
      window.clearTimeout(timer);
    };
  }, [focusedMessageId, conversationKey, stores]);

  const {
    getScrollElement: getFeedScrollElement,
    scrollToBottom: scrollFeedToBottom,
    stopScroll: stopFeedScroll,
  } = chatScroll;

  useEffect(() => {
    void conversationKey;
    void messages;
    if (!focusedMessageId || scrolledFocusedIdRef.current === focusedMessageId)
      return;
    stopFeedScroll();
    const raf = window.requestAnimationFrame(() => {
      const container = getFeedScrollElement();
      if (!container) return;
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(focusedMessageId)
          : focusedMessageId.replace(/["\\]/gu, '\\$&');
      const targetEl = container.querySelector<HTMLElement>(
        `[data-message-id="${escaped}"]`,
      );
      if (targetEl) {
        scrolledFocusedIdRef.current = focusedMessageId;
        targetEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
        targetEl.focus({ preventScroll: true });
      }
    });
    return () => {
      window.cancelAnimationFrame(raf);
    };
  }, [
    focusedMessageId,
    conversationKey,
    messages,
    getFeedScrollElement,
    stopFeedScroll,
  ]);

  useEffect(() => {
    void conversationKey;
    if (!stores.conversation.getState().focusedMessageId) {
      scrollFeedToBottom('instant');
    }
  }, [conversationKey, scrollFeedToBottom, stores]);

  useEffect(() => {
    if (!card?.id || stores.conversation.getState().focusedMessageId) return;
    scrollFeedToBottom({
      animation: 'smooth',
      preserveScrollPosition: true,
    });
  }, [card?.id, scrollFeedToBottom, stores]);

  const enter = useCallback(
    (
      next?: MiniApp,
      options?: {
        readonly artifactId?: string;
        readonly navToken?: { readonly isCurrent: () => boolean };
      },
    ) => {
      const navToken = options?.navToken ?? navigationGuard.next();
      stores.conversation.setFocusedMessageId(null);
      if (next) {
        stores.navigation.openMiniApp(next.id);
        const targetKey = toConversationKey(next.id);
        miniAppOpenChainRef.current = miniAppOpenChainRef.current
          .catch(() => undefined)
          .then(async () => {
            if (!navToken.isCurrent()) return;
            try {
              await liveBridge.openMiniApp(
                next.id,
                options?.artifactId
                  ? { artifactId: options.artifactId }
                  : undefined,
              );
            } catch (err) {
              if (!navToken.isCurrent()) return;
              notify(
                err instanceof Error
                  ? err.message
                  : `打开小程序「${next.name}」失败`,
              );
            }
          });
        void liveBridge
          .getMiniAppDetail(next.id)
          .then((detail) => {
            stores.shell.updateDetail(next.id, detail);
            const detailDraft = detail.draft;
            if (
              navToken.isCurrent() &&
              typeof detailDraft === 'string' &&
              detailDraft.length > 0
            ) {
              stores.conversation.restoreDraftIfEmpty(targetKey, detailDraft);
            }
          })
          .catch(() => undefined);
      } else {
        stores.navigation.navigateChat();
      }
    },
    [liveBridge, stores, navigationGuard, notify],
  );

  const handleRetryMiniApp = useCallback(
    (targetAppId: string) => {
      const navToken = navigationGuard.next();
      const activeArtifactId =
        stores.shell.getState().shell.details[targetAppId]?.activeArtifact
          ?.artifactId;
      miniAppOpenChainRef.current = miniAppOpenChainRef.current
        .catch(() => undefined)
        .then(async () => {
          if (!navToken.isCurrent()) return;
          try {
            await liveBridge.openMiniApp(
              targetAppId,
              activeArtifactId ? { artifactId: activeArtifactId } : undefined,
            );
            if (!navToken.isCurrent()) return;
            const list = await liveBridge.listMiniApps();
            if (!navToken.isCurrent()) return;
            stores.shell.updateMiniApps(list);
          } catch (err) {
            if (!navToken.isCurrent()) return;
            notify(
              err instanceof Error
                ? err.message
                : '重新打开小程序失败，请稍后重试',
            );
          }
        });
    },
    [liveBridge, stores, navigationGuard, notify],
  );

  const handleReadTaskMessages = useCallback(
    (sessionId: string) => liveBridge.readMessages(sessionId),
    [liveBridge],
  );

  const handleOpenArtifact = useCallback(
    async (artifactId: string, mode?: 'miniapp' | 'system' | 'link') => {
      if (!liveBridge.openArtifact) {
        notify('当前运行环境暂不支持打开成果。');
        return;
      }
      const navToken = navigationGuard.next();
      try {
        const opened = await liveBridge.openArtifact(artifactId, mode);
        if (!navToken.isCurrent()) return;
        if (opened.mode === 'miniapp') {
          const targetApp = stores.shell
            .getState()
            .shell.board.miniapps.find((a) => a.id === opened.appId);
          if (targetApp) {
            const targetKey = toConversationKey(targetApp.id);
            const activeArtifact = {
              artifactId: opened.artifactId,
              title: opened.title,
              kind: opened.kind ?? ('file' as const),
              ...(opened.spaceId ? { spaceId: opened.spaceId } : {}),
              ...(opened.spaceName ? { spaceName: opened.spaceName } : {}),
              ...(opened.attachment ? { attachment: opened.attachment } : {}),
            };
            stores.shell.updateShell((prev) => {
              const existingDetail = prev.details[targetApp.id];
              if (!existingDetail) return prev;
              return {
                ...prev,
                details: {
                  ...prev.details,
                  [targetApp.id]: {
                    ...existingDetail,
                    activeArtifact,
                  },
                },
              };
            });
            if (opened.attachment) {
              stores.conversation.setAutoArtifactAttachment(
                targetKey,
                opened.attachment,
              );
            }
            const autoDraft = opened.spaceName
              ? `请帮我基于成果「${opened.title}」（${opened.spaceName}）继续修改：`
              : `请帮我基于成果「${opened.title}」继续修改：`;
            const replacedDraft = stores.conversation.setAutoArtifactDraft(
              targetKey,
              opened.artifactId,
              autoDraft,
            );
            enter(targetApp, { artifactId: opened.artifactId, navToken });
            if (!replacedDraft) {
              notify(
                `已将成果「${opened.title}」带入「${targetApp.name}」（保留你已输入的草稿）`,
              );
            }
          } else {
            notify(`未找到可用小程序「${opened.appId}」`);
          }
        } else if (opened.mode === 'link') {
          notify(`已在浏览器打开「${opened.title}」`);
        } else {
          notify(`已打开「${opened.title}」`);
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : '打开成果失败');
        const libVerBeforeRefresh = stores.shell.getState().libraryVersion;
        const tasksVerBeforeRefresh = stores.shell.getState().tasksVersion;
        void liveBridge
          .listLibrary()
          .then((library) => {
            if (stores.shell.getState().libraryVersion !== libVerBeforeRefresh)
              return;
            stores.shell.updateShell((prev) => ({
              ...prev,
              board: { ...prev.board, library },
            }));
          })
          .catch(() => undefined);
        void liveBridge
          .listTasks()
          .then((tasks) => {
            if (stores.shell.getState().tasksVersion !== tasksVerBeforeRefresh)
              return;
            stores.shell.updateShell((prev) => ({
              ...prev,
              board: { ...prev.board, tasks },
            }));
          })
          .catch(() => undefined);
      }
    },
    [liveBridge, stores, navigationGuard, enter, notify],
  );

  const handleSearchHistory = useCallback(
    (q: string) => {
      void stores.history.refreshWithCurrentOptions(
        liveBridge,
        stores.shell,
        q,
      );
    },
    [liveBridge, stores],
  );

  const handleQueryHistory = useCallback(
    (q: string, options?: HistorySearchOptions) => {
      void stores.history.refresh(liveBridge, stores.shell, q, options);
    },
    [liveBridge, stores],
  );

  const handleLoadMoreHistory = useCallback(
    () => stores.history.loadMore(liveBridge, stores.shell),
    [liveBridge, stores],
  );

  const handleLocateHistory = useCallback(
    (entryId: string): Promise<HistoryLocateResult> =>
      stores.history.locate(liveBridge, entryId),
    [liveBridge, stores],
  );

  const handleJumpToHistory = useCallback(
    (
      location: HistoryLocationRef,
      _context: HistoryEntryContext,
    ): HistoryJumpOutcome => {
      const shell = stores.shell.getState().shell;
      const targetMsgId = extractMessageIdFromHistoryEntryId(
        location.entryId,
        location.segmentId,
      );
      if (location.source.kind === 'bunny') {
        const isActiveSegment = shell.bunny.segmentId === location.segmentId;
        const messagePresent = Boolean(
          targetMsgId && shell.bunny.messages.some((m) => m.id === targetMsgId),
        );
        if (isActiveSegment && messagePresent && targetMsgId) {
          enter(undefined);
          stores.conversation.setFocusedMessageId(targetMsgId);
          notify('已定位到 Bunny 当前分段中的该轮次');
          return { mode: 'jumped-active' };
        }
        return { mode: 'archived-segment' };
      }
      const targetAppId = location.source.appId;
      const targetApp = shell.board.miniapps.find((a) => a.id === targetAppId);
      const currentDetail = shell.details[targetAppId];
      const messagePresent = Boolean(
        targetMsgId &&
          currentDetail?.messages.some((m) => m.id === targetMsgId),
      );
      if (
        targetApp &&
        currentDetail &&
        currentDetail.segmentId === location.segmentId &&
        messagePresent &&
        targetMsgId
      ) {
        enter(targetApp);
        stores.conversation.setFocusedMessageId(targetMsgId);
        notify(`已定位到小程序「${targetApp.name}」当前分段中的该轮次`);
        return { mode: 'jumped-active' };
      }
      return { mode: 'archived-segment', appUnavailable: !targetApp };
    },
    [stores, enter, notify],
  );

  const handleOpenTaskFromFeed = useCallback(
    (task: Task) => {
      stores.navigation.selectTask(task.id);
    },
    [stores],
  );

  const handleTellBunny = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      navigationGuard.invalidate();
      const current = stores.conversation.getConversation('bunny').draft.trim();
      stores.conversation.setDraft(
        'bunny',
        current ? `${current}\n${trimmed}` : trimmed,
      );
      stores.navigation.navigateChat();
      stores.navigation.requestComposerFocus('bunny');
      notify('已填入 Bunny 输入框，请确认后发送');
    },
    [stores, navigationGuard, notify],
  );

  const handleFocusPendingCard = useCallback(() => {
    navigationGuard.invalidate();
    stores.navigation.navigateChat();
    window.setTimeout(() => {
      scrollFeedToBottom('smooth');
    }, 30);
  }, [stores, navigationGuard, scrollFeedToBottom]);

  const handleBackFromMiniApp = useCallback(() => {
    stores.navigation.setMiniAppPreview(false);
  }, [stores]);

  const flip = useCallback(() => {
    const {
      app: currentApp,
      messages: currentMessages,
      plugins: currentPlugins,
    } = getCurrentConversationMeta();
    const hadMessages = currentMessages.length > 0;
    const action = currentApp
      ? liveBridge.turnOverMiniApp(currentApp.id, {
          pluginIds: currentPlugins.filter((p) => p.selected).map((p) => p.id),
        })
      : liveBridge.turnOver();
    void action
      .then(() => {
        void stores.history.refreshLatest(liveBridge, stores.shell);
        notify(
          hadMessages ? '已归档原话和最终答复，翻到新的一页' : '已翻到新的一页',
        );
      })
      .catch((err) =>
        notify(err instanceof Error ? err.message : '翻篇失败，请稍后重试'),
      );
  }, [liveBridge, stores, getCurrentConversationMeta, notify]);

  const handlePrepareTurnOver = useCallback(async (): Promise<
    TurnOverConfirmation | undefined
  > => {
    const { key: targetKey, conversationId: targetConversationId } =
      getCurrentConversationMeta();
    stores.conversation.setTurnOverError(targetKey, undefined);
    const realtime = liveBridge.realtime;
    if (!realtime) {
      flip();
      return undefined;
    }
    if (stores.conversation.getConversation(targetKey).lifecycleBusy) {
      return undefined;
    }
    stores.conversation.setLifecycleBusy(targetKey, true);
    try {
      const confirmation = await realtime.prepareTurnOver(targetConversationId);
      stores.conversation.setTurnOverConfirmation(targetKey, confirmation);
      return confirmation;
    } catch (err) {
      stores.conversation.setTurnOverConfirmation(targetKey, undefined);
      const message =
        err instanceof Error ? err.message : '准备翻篇失败，原有对话已保留。';
      stores.conversation.setTurnOverError(targetKey, message);
      notify('准备翻篇失败，已保留当前内容');
      return undefined;
    } finally {
      stores.conversation.setLifecycleBusy(targetKey, false);
    }
  }, [liveBridge, stores, getCurrentConversationMeta, flip, notify]);

  const handleConfirmTurnOver = useCallback(
    async (
      expectedConfirmation: TurnOverConfirmation,
    ): Promise<TurnOverResult | undefined> => {
      const {
        app: currentApp,
        key: targetKey,
        conversationId: targetConversationId,
        segmentId: currentSegmentId,
        messages: currentMessages,
      } = getCurrentConversationMeta();
      const targetAppId = currentApp?.id;
      const hadMessages = currentMessages.length > 0;
      stores.conversation.setTurnOverError(targetKey, undefined);

      const stored =
        stores.conversation.getConversation(targetKey).turnOverConfirmation;
      const expiresMs = Date.parse(expectedConfirmation.expiresAt);

      stores.conversation.setTurnOverConfirmation(targetKey, undefined);

      if (
        !stored ||
        stored.confirmationId !== expectedConfirmation.confirmationId
      ) {
        const message = '翻篇确认已失效，请重新点击「翻篇」确认。';
        stores.conversation.setTurnOverError(targetKey, message);
        notify('翻篇确认已失效，请重新确认');
        return undefined;
      }
      if (expectedConfirmation.segmentId !== currentSegmentId) {
        const message = '当前页面已切换到新段，请重新点击「翻篇」确认。';
        stores.conversation.setTurnOverError(targetKey, message);
        notify('页面已换段，请重新确认翻篇');
        return undefined;
      }
      if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
        const message =
          '翻篇确认已过期，已为你保留当前内容，请重新点击「翻篇」确认。';
        stores.conversation.setTurnOverError(targetKey, message);
        notify('翻篇确认已过期，请重新确认');
        return undefined;
      }

      const realtime = liveBridge.realtime;
      if (!realtime) {
        flip();
        return undefined;
      }
      if (stores.conversation.getConversation(targetKey).lifecycleBusy) {
        return undefined;
      }
      stores.conversation.setLifecycleBusy(targetKey, true);

      try {
        const result = await realtime.turnOver(
          expectedConfirmation.conversationId,
          {
            confirmationId: expectedConfirmation.confirmationId,
          },
        );
        if (result.status === 'turned-over') {
          void stores.history.refreshLatest(liveBridge, stores.shell);
          if (targetAppId) {
            void liveBridge
              .getMiniAppDetail(targetAppId)
              .then((detail) => {
                stores.shell.updateDetail(targetAppId, detail);
              })
              .catch(() => undefined);
          }
          notify(
            hadMessages
              ? '已归档原话和最终答复，翻到新的一页'
              : '已翻到新的一页',
          );
        } else {
          const message = formatTurnOverFailure(result.code);
          stores.conversation.setTurnOverError(targetKey, message);
          notify('翻篇未完成，已为你保留当前内容');
        }
        return result;
      } catch {
        notify('翻篇响应超时或连接中断，正在核实页面状态…');
        try {
          const [freshSnapshot, freshQueue] = await Promise.all([
            liveBridge.getSnapshot(),
            realtime.listQueue(targetConversationId).catch(() => undefined),
          ]);
          lifecycleRef.current?.clearPendingDeltas();
          stores.shell.replaceSnapshot(freshSnapshot, 'manual');
          if (freshQueue) {
            stores.conversation.applyQueueSnapshot(targetKey, freshQueue, {
              force: true,
            });
          }
          let verifiedSegmentId = freshSnapshot.state.bunny.segmentId;
          if (targetAppId) {
            const freshDetail = await liveBridge
              .getMiniAppDetail(targetAppId)
              .catch(() => freshSnapshot.state.details[targetAppId]);
            if (freshDetail) {
              stores.shell.updateDetail(targetAppId, freshDetail);
              verifiedSegmentId = freshDetail.segmentId;
            } else {
              verifiedSegmentId = '';
            }
          }

          if (
            verifiedSegmentId &&
            verifiedSegmentId !== expectedConfirmation.segmentId
          ) {
            void stores.history.refreshLatest(liveBridge, stores.shell);
            notify('已核实：翻篇已完成并开启新的一页');
          } else {
            const message = '翻篇未完成，已核实原对话仍在当前页，可稍后重试。';
            stores.conversation.setTurnOverError(targetKey, message);
            notify('已核实：翻篇未完成，当前内容仍在');
          }
        } catch {
          const message =
            '与核心服务连接中断，暂无法确认翻篇结果，请恢复连接后核对当前页面。';
          stores.conversation.setTurnOverError(targetKey, message);
          notify('连接中断，暂无法确认翻篇结果');
        }
        return undefined;
      } finally {
        stores.conversation.setLifecycleBusy(targetKey, false);
      }
    },
    [liveBridge, stores, getCurrentConversationMeta, flip, notify],
  );

  const send = useCallback(
    (requestedMode?: DeliveryMode) => {
      const {
        key: targetKey,
        conversationId: targetConversationId,
        busy: currentBusy,
      } = getCurrentConversationMeta();
      const conv = stores.conversation.getConversation(targetKey);
      const text = conv.draft.trim();
      const sendAttachments = conv.attachments;
      const sendFolders = conv.folders;
      if (!text && sendAttachments.length === 0) {
        return;
      }

      const effectiveMode: DeliveryMode =
        requestedMode ?? (currentBusy ? conv.deliveryMode : 'send');
      stores.conversation.clearComposerInputs(targetKey);

      const restoreOnFailure = (err: unknown) => {
        if (text) {
          stores.conversation.prependDraftOnFailure(targetKey, text);
        }
        if (sendAttachments.length > 0) {
          stores.conversation.addAttachments(targetKey, sendAttachments);
        }
        if (sendFolders.length > 0) {
          stores.conversation.addFolders(targetKey, sendFolders);
        }
        notify(err instanceof Error ? err.message : '发送失败，Core 暂不可用');
      };

      const realtime = liveBridge.realtime;
      void realtime
        .send(targetConversationId, {
          requestId: nextRequestId(),
          text,
          attachments: sendAttachments,
          folders: sendFolders,
          deliveryMode: effectiveMode,
        })
        .then((result) => {
          if (result.deliveryMode === 'enqueue') {
            notify('已加入排队，稍后按序发送');
            void realtime
              .listQueue(targetConversationId)
              .then((queue) =>
                stores.conversation.applyQueueSnapshot(targetKey, queue),
              )
              .catch(() => undefined);
          } else if (result.deliveryMode === 'steer') {
            notify('已插话到当前回复');
          }
        })
        .catch(restoreOnFailure);
    },
    [liveBridge, stores, getCurrentConversationMeta, notify],
  );

  const ensureLatestQueue = useCallback(
    async (
      targetKey: ConversationKey,
      targetConversationId: ConversationId,
    ) => {
      const existing = stores.conversation.getConversation(targetKey).queue;
      if (existing) return existing;
      const realtime = liveBridge.realtime;
      if (!realtime) return undefined;
      const fetched = await realtime.listQueue(targetConversationId);
      stores.conversation.applyQueueSnapshot(targetKey, fetched);
      return fetched;
    },
    [liveBridge, stores],
  );

  const handleEditQueued = useCallback(
    async (messageId: string, text: string): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      const { key: targetKey, conversationId: targetConversationId } =
        getCurrentConversationMeta();
      const realtime = liveBridge.realtime;
      if (!realtime) return false;
      try {
        const current = await ensureLatestQueue(
          targetKey,
          targetConversationId,
        );
        if (!current) return false;
        const existing = current.messages.find((m) => m.id === messageId);
        if (!existing) {
          const prevDraft =
            stores.conversation.getConversation(targetKey).draft;
          stores.conversation.setDraft(
            targetKey,
            prevDraft ? `${prevDraft}\n${trimmed}` : trimmed,
          );
          notify('该排队消息刚已发出，你的修改已放回输入框');
          return true;
        }
        const updated = await realtime.updateQueuedMessage(
          targetConversationId,
          messageId,
          {
            expectedRevision: current.revision,
            content: {
              text: trimmed,
              attachments: existing.attachments,
              folders: existing.folders,
            },
          },
        );
        stores.conversation.applyQueueSnapshot(targetKey, updated);
        return true;
      } catch (err) {
        const fresh = await realtime
          .listQueue(targetConversationId)
          .catch(() => undefined);
        if (fresh) {
          stores.conversation.applyQueueSnapshot(targetKey, fresh);
          const latest =
            stores.conversation.getConversation(targetKey).queue ?? fresh;
          if (!latest.messages.some((m) => m.id === messageId)) {
            const prevDraft =
              stores.conversation.getConversation(targetKey).draft;
            stores.conversation.setDraft(
              targetKey,
              prevDraft ? `${prevDraft}\n${trimmed}` : trimmed,
            );
            notify('该排队消息刚已发出，你的修改已放回输入框');
            return true;
          }
        }
        notify(
          err instanceof Error ? err.message : '保存失败，请直接重试或修改',
        );
        return false;
      }
    },
    [liveBridge, stores, getCurrentConversationMeta, ensureLatestQueue, notify],
  );

  const handleReorderQueued = useCallback(
    async (messageIds: readonly string[]): Promise<void> => {
      const { key: targetKey, conversationId: targetConversationId } =
        getCurrentConversationMeta();
      const realtime = liveBridge.realtime;
      if (!realtime) return;
      try {
        const current = await ensureLatestQueue(
          targetKey,
          targetConversationId,
        );
        if (!current) return;
        const updated = await realtime.reorderQueuedMessages(
          targetConversationId,
          {
            expectedRevision: current.revision,
            messageIds,
          },
        );
        stores.conversation.applyQueueSnapshot(targetKey, updated);
      } catch (err) {
        void realtime
          .listQueue(targetConversationId)
          .then((fresh) =>
            stores.conversation.applyQueueSnapshot(targetKey, fresh),
          )
          .catch(() => undefined);
        notify(
          err instanceof Error
            ? err.message
            : '排队顺序刚发生变化，已刷新请重试',
        );
      }
    },
    [liveBridge, stores, getCurrentConversationMeta, ensureLatestQueue, notify],
  );

  const handleDeleteQueued = useCallback(
    async (messageId: string): Promise<void> => {
      const { key: targetKey, conversationId: targetConversationId } =
        getCurrentConversationMeta();
      const realtime = liveBridge.realtime;
      if (!realtime) return;
      try {
        const current = await ensureLatestQueue(
          targetKey,
          targetConversationId,
        );
        if (!current) return;
        const updated = await realtime.deleteQueuedMessage(
          targetConversationId,
          messageId,
          {
            expectedRevision: current.revision,
          },
        );
        stores.conversation.applyQueueSnapshot(targetKey, updated);
      } catch (err) {
        void realtime
          .listQueue(targetConversationId)
          .then((fresh) =>
            stores.conversation.applyQueueSnapshot(targetKey, fresh),
          )
          .catch(() => undefined);
        notify(
          err instanceof Error
            ? err.message
            : '排队列表刚发生变化，已刷新请重试',
        );
      }
    },
    [liveBridge, stores, getCurrentConversationMeta, ensureLatestQueue, notify],
  );

  const handleStopCurrent = useCallback(() => {
    if (!liveBridge.realtime) return;
    void liveBridge.realtime
      .stopCurrent(getCurrentConversationMeta().conversationId)
      .then(() => notify('已停止当前回复'))
      .catch((err) =>
        notify(err instanceof Error ? err.message : '停止当前回复失败'),
      );
  }, [liveBridge, getCurrentConversationMeta, notify]);

  const handleStopTask = useCallback(
    (taskId: string) => {
      if (!liveBridge.realtime) return;
      void liveBridge.realtime
        .stopTask(taskId)
        .then(() => notify('已停止该后台任务'))
        .catch((err) =>
          notify(err instanceof Error ? err.message : '停止后台任务失败'),
        );
    },
    [liveBridge, notify],
  );

  const handleStopAll = useCallback(() => {
    const stopAction = liveBridge.realtime?.stopAll ?? liveBridge.stopAll;
    void stopAction()
      .then(() => notify('已停止全部运行中的回复和后台任务'))
      .catch((err) =>
        notify(err instanceof Error ? err.message : '全部停止失败'),
      );
  }, [liveBridge, notify]);

  const handlePickAttachments = useCallback(() => {
    const realtime = liveBridge.realtime;
    if (!realtime) return;
    const { key: targetKey } = getCurrentConversationMeta();
    void realtime
      .pickAttachments()
      .then((picked) => {
        if (picked.length === 0) return;
        stores.conversation.addAttachments(targetKey, picked);
        notify(`已添加附件：${picked.map((item) => item.name).join('、')}`);
      })
      .catch((err) =>
        notify(err instanceof Error ? err.message : '选择附件失败'),
      );
  }, [liveBridge, stores, getCurrentConversationMeta, notify]);

  const handleRemoveAttachment = useCallback(
    (attachmentId: string) => {
      stores.conversation.removeAttachment(
        getCurrentConversationMeta().key,
        attachmentId,
      );
    },
    [stores, getCurrentConversationMeta],
  );

  const handleRemoveFolder = useCallback(
    (folderId: string) => {
      stores.conversation.removeFolder(
        getCurrentConversationMeta().key,
        folderId,
      );
    },
    [stores, getCurrentConversationMeta],
  );

  function togglePlugin(pluginId: string) {
    if (!app) return;
    const nextList = activePlugins.map((x) =>
      x.id === pluginId ? { ...x, selected: !x.selected } : x,
    );
    const targetAppId = app.id;
    void liveBridge
      .updateMiniAppPlugins(
        targetAppId,
        nextList.filter((p) => p.selected).map((p) => p.id),
      )
      .then(() => {
        stores.shell.updateMiniAppPlugins(targetAppId, nextList);
      })
      .catch((err) =>
        notify(err instanceof Error ? err.message : '更新插件选择失败'),
      );
  }

  // Query whether the currently visible pending permission card supports "allowAlways".
  const cardId = card?.id;
  const cardKind = card?.kind;
  useEffect(() => {
    const cliSecurity = liveBridge.cliSecurity;
    if (!cliSecurity || !cardId || cardKind !== 'permission') return;
    const targetCardId = cardId;
    let cancelled = false;
    void cliSecurity
      .getPermissionOptions(targetCardId)
      .then((opts) => {
        if (cancelled) return;
        stores.conversation.setAllowAlwaysForCard(
          targetCardId,
          opts.allowAlwaysSupported,
        );
      })
      .catch(() => {
        if (cancelled) return;
        stores.conversation.setAllowAlwaysForCard(targetCardId, false);
      });
    return () => {
      cancelled = true;
    };
  }, [liveBridge, stores, cardId, cardKind]);

  function handleResolveCard(result: string, payload?: RequestResolution) {
    if (!card || !payload || submittingCardId === card.id) return;
    const targetCardId = card.id;
    stores.conversation.setSubmittingCardId(targetCardId);
    const action =
      payload.kind === 'permission'
        ? liveBridge.cliSecurity
          ? liveBridge.cliSecurity.replyPermission(
              targetCardId,
              payload.decision ??
                (payload.reply === 'deny' ? 'deny' : 'allowOnce'),
            )
          : liveBridge.replyPermission(targetCardId, { reply: payload.reply })
        : liveBridge.answerQuestions(targetCardId, {
            answers: payload.answers,
          });
    void action
      .then(() => {
        stores.conversation.setCardAnswer(targetCardId, result);
        notify(result);
      })
      .catch((err) => {
        if (
          payload.kind === 'permission' &&
          payload.decision === 'allowAlways'
        ) {
          stores.conversation.setAllowAlwaysForCard(targetCardId, false);
        }
        notify(err instanceof Error ? err.message : '提交回复失败');
      })
      .finally(() => {
        stores.conversation.setSubmittingCardId((prev) =>
          prev === targetCardId ? undefined : prev,
        );
      });
  }

  const handleChooseAndGrantFolder = useCallback(async (): Promise<void> => {
    try {
      const folder = await liveBridge.chooseFolder();
      if (!folder) return;
      if (liveBridge.cliSecurity) {
        const grants = await liveBridge.cliSecurity.grantFolder(folder, 'read');
        stores.shell.updateShell((prev) => ({
          ...prev,
          settings: {
            ...prev.settings,
            files: { ...prev.settings.files, folders: grants },
          },
        }));
      } else {
        const updated = await liveBridge.updateSettings({
          kind: 'grant-folder',
          folder,
          access: 'read',
        });
        stores.shell.updateSettings(updated);
      }
      stores.account.refreshSegmentProjectIds(liveBridge, stores.shell);
      notify(`已授权文件夹：@${folder.name}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '授权文件夹失败');
    }
  }, [liveBridge, stores, notify]);

  const handleUpdateAuthorizedFolderAccess = useCallback(
    async (
      folder: FolderRef,
      access: 'read' | 'read-write',
    ): Promise<boolean> => {
      try {
        if (liveBridge.cliSecurity) {
          const grants = await liveBridge.cliSecurity.grantFolder(
            folder,
            access,
          );
          stores.shell.updateShell((prev) => ({
            ...prev,
            settings: {
              ...prev.settings,
              files: { ...prev.settings.files, folders: grants },
            },
          }));
        } else {
          const updated = await liveBridge.updateSettings({
            kind: 'grant-folder',
            folder,
            access,
          });
          stores.shell.updateSettings(updated);
        }
        notify(
          access === 'read-write'
            ? `已将 @${folder.name} 升级为读写授权`
            : `已将 @${folder.name} 改为只读授权`,
        );
        return true;
      } catch (err) {
        notify(err instanceof Error ? err.message : '更新文件夹授权级别失败');
        return false;
      }
    },
    [liveBridge, stores, notify],
  );

  const handleRevokeAuthorizedFolder = useCallback(
    async (folderId: string): Promise<void> => {
      try {
        if (liveBridge.cliSecurity) {
          const grants = await liveBridge.cliSecurity.revokeFolder(folderId);
          stores.shell.updateShell((prev) => ({
            ...prev,
            settings: {
              ...prev.settings,
              files: { ...prev.settings.files, folders: grants },
            },
          }));
        } else {
          const updated = await liveBridge.updateSettings({
            kind: 'revoke-folder',
            folderId,
          });
          stores.shell.updateSettings(updated);
        }
        stores.conversation.revokeFolderAcrossAll(folderId);
        stores.account.refreshSegmentProjectIds(liveBridge, stores.shell);
        notify('已撤销文件夹授权');
      } catch (err) {
        notify(err instanceof Error ? err.message : '撤销文件夹授权失败');
      }
    },
    [liveBridge, stores, notify],
  );

  const handleSettingsChange = useCallback(
    (change: SettingsChange): Promise<boolean> =>
      stores.account.updateSettings(
        liveBridge,
        stores.shell,
        stores.conversation,
        change,
        notify,
      ),
    [liveBridge, stores, notify],
  );

  const handleUpdatePreferences = useCallback(
    (
      patch: Partial<Pick<SettingsData['preferences'], 'theme' | 'keepInTray'>>,
    ): Promise<boolean> =>
      stores.account.updatePreferences(
        liveBridge,
        stores.shell,
        stores.conversation,
        patch,
        notify,
      ),
    [liveBridge, stores, notify],
  );

  const handleDropFiles = useCallback(
    (files: readonly File[]) => {
      if ((!shellHost && !liveBridge.realtime) || files.length === 0) return;
      const { key: targetKey } = getCurrentConversationMeta();
      const foldersPromise: Promise<{
        items: readonly FolderRef[];
        error?: string;
      }> = shellHost
        ? shellHost
            .resolveDroppedFiles(files)
            .then((items) => ({ items }))
            .catch((err) => ({
              items: [] as readonly FolderRef[],
              error: err instanceof Error ? err.message : '解析文件夹失败',
            }))
        : Promise.resolve({ items: [] as readonly FolderRef[] });

      const attachmentsPromise: Promise<{
        items: readonly AttachmentRef[];
        error?: string;
      }> = liveBridge.realtime
        ? liveBridge.realtime
            .takeDroppedAttachments()
            .then((items) => ({ items }))
            .catch((err) => ({
              items: [] as readonly AttachmentRef[],
              error: err instanceof Error ? err.message : '添加附件失败',
            }))
        : Promise.resolve({ items: [] as readonly AttachmentRef[] });

      void Promise.all([foldersPromise, attachmentsPromise]).then(
        async ([folderOutcome, attachmentOutcome]) => {
          const authorizedFolders: FolderRef[] = [];
          const folderErrors: string[] = [];
          if (folderOutcome.error) folderErrors.push(folderOutcome.error);

          if (folderOutcome.items.length > 0) {
            const knownGrantedIds = new Set(
              stores.shell
                .getState()
                .shell.settings.files.folders.map((entry) => entry.folder.id),
            );
            for (const folder of folderOutcome.items) {
              if (knownGrantedIds.has(folder.id)) {
                authorizedFolders.push(folder);
                continue;
              }
              try {
                const updated = await liveBridge.updateSettings({
                  kind: 'grant-folder',
                  folder,
                  access: 'read',
                });
                stores.shell.updateSettings(updated);
                knownGrantedIds.add(folder.id);
                authorizedFolders.push(folder);
              } catch (err) {
                folderErrors.push(
                  `文件夹「${folder.name}」授权失败：${err instanceof Error ? err.message : '请稍后重试'}`,
                );
              }
            }
          }

          if (authorizedFolders.length > 0) {
            stores.conversation.addFolders(targetKey, authorizedFolders);
          }
          const droppedAttachments = attachmentOutcome.items;
          if (droppedAttachments.length > 0) {
            stores.conversation.addAttachments(targetKey, droppedAttachments);
          }

          const successParts: string[] = [];
          if (droppedAttachments.length > 0) {
            successParts.push(
              `附件 ${droppedAttachments.map((item) => item.name).join('、')}`,
            );
          }
          if (authorizedFolders.length > 0) {
            successParts.push(
              `已授权文件夹 ${authorizedFolders.map((item) => item.name).join('、')}`,
            );
          }

          const errorParts: string[] = [];
          if (attachmentOutcome.error)
            errorParts.push(`附件：${attachmentOutcome.error}`);
          if (folderErrors.length > 0) errorParts.push(folderErrors.join('；'));

          if (successParts.length > 0 && errorParts.length > 0) {
            notify(
              `已添加${successParts.join('，')}；部分失败（${errorParts.join('；')}）`,
            );
          } else if (successParts.length > 0) {
            notify(`已添加${successParts.join('，')}`);
          } else if (errorParts.length > 0) {
            notify(errorParts.join('；'));
          } else {
            notify('未识别到可附加的文件或文件夹');
          }
        },
      );
    },
    [liveBridge, shellHost, stores, getCurrentConversationMeta, notify],
  );

  const handleDraftChange = useCallback(
    (value: string) => {
      stores.conversation.setDraft(getCurrentConversationMeta().key, value);
    },
    [stores, getCurrentConversationMeta],
  );

  const handleDeliveryModeChange = useCallback(
    (mode: 'steer' | 'enqueue') => {
      stores.conversation.setDeliveryMode(
        getCurrentConversationMeta().key,
        mode,
      );
    },
    [stores, getCurrentConversationMeta],
  );

  const handleCancelTurnOver = useCallback(() => {
    stores.conversation.setTurnOverConfirmation(
      getCurrentConversationMeta().key,
      undefined,
    );
  }, [stores, getCurrentConversationMeta]);

  const handleDismissTurnOverError = useCallback(() => {
    stores.conversation.setTurnOverError(
      getCurrentConversationMeta().key,
      undefined,
    );
  }, [stores, getCurrentConversationMeta]);

  const handleUnmatchedSlashCommandProp = useCallback(
    (token: string) => {
      void handleUnmatchedSlashCommand(token);
    },
    [handleUnmatchedSlashCommand],
  );

  const handleCloseSettings = useCallback(() => {
    stores.navigation.closePanel();
  }, [stores]);

  const handleCloseChatDrawer = useCallback(() => {
    stores.navigation.closePanel();
  }, [stores]);

  const handleNavigateChatFromPalette = useCallback(() => {
    enter(undefined);
    stores.navigation.requestComposerFocus('bunny');
  }, [enter, stores]);

  useEffect(() => {
    stores.conversation.setPendingDraftReplace((prev) =>
      prev && prev.conversationKey !== conversationKey ? null : prev,
    );
  }, [conversationKey, stores]);

  const handleChangeThemeFromPalette = useCallback(
    (nextTheme: SettingsData['preferences']['theme']) => {
      void handleUpdatePreferences({ theme: nextTheme });
    },
    [handleUpdatePreferences],
  );

  const handleTriggerTurnOverFromPalette = useCallback(() => {
    const { key: targetKey } = getCurrentConversationMeta();
    stores.navigation.closePanel();
    stores.navigation.requestTurnOver(targetKey);
  }, [stores, getCurrentConversationMeta]);

  const handleOpenMiniAppFromSettings = useCallback(
    (pluginId: string) => {
      const navToken = navigationGuard.next();
      const matched = stores.shell
        .getState()
        .shell.board.miniapps.find((a) => a.id === pluginId);
      if (matched) {
        enter(matched, { navToken });
        return;
      }
      void liveBridge
        .listMiniApps()
        .then((list) => {
          stores.shell.updateMiniApps(list);
          if (!navToken.isCurrent()) return;
          const fresh = list.find((a) => a.id === pluginId);
          if (fresh) enter(fresh, { navToken });
          else notify('该插件对应的小程序尚未就绪，请稍后刷新重试');
        })
        .catch(() => notify('打开小程序失败，请稍后重试'));
    },
    [liveBridge, stores, navigationGuard, enter, notify],
  );

  const handleSetPaletteOpen = useCallback(
    (open: boolean) => {
      stores.navigation.setOverlay(open ? 'palette' : null);
    },
    [stores],
  );

  const handleCompactFromPalette = useCallback(() => {
    void handleCompact();
  }, [handleCompact]);

  const handleChooseFolderFromPalette = useCallback(() => {
    void handleChooseAndGrantFolder();
  }, [handleChooseAndGrantFolder]);

  return (
    <PortalContainerProvider
      container={portalLayerEl}
      isDeskMode={isDeskLayout}
    >
      <TooltipProvider delayDuration={300}>
        <main
          data-theme={activeTheme}
          className={`${layoutMode === 'desk' ? 'desk' : layoutMode === 'expanded' ? 'expanded' : ''} ${preview ? 'peek' : ''}`}
        >
          <section className="chat">
            <header>
              {app ? (
                <>
                  <button
                    type="button"
                    className="back"
                    onClick={() => enter()}
                  >
                    <ArrowLeft /> Bunny
                  </button>
                  <strong className="truncate">{app.name}</strong>
                  <div className="ml-auto flex items-center gap-1">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          title="蜂群协同"
                          aria-label="蜂群协同"
                          aria-pressed={swarmOpen}
                          onClick={() =>
                            swarmOpen
                              ? handleCloseSwarmPanel()
                              : handleOpenSwarmPanel()
                          }
                        >
                          <Users size={15} />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">蜂群协同</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          title="命令面板 (Ctrl+K)"
                          aria-label="命令面板"
                          onClick={() => {
                            stores.navigation.setOverlay('palette');
                            loadSlashCommands();
                          }}
                        >
                          <CommandIcon size={15} />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        命令面板 (Ctrl+K)
                      </TooltipContent>
                    </Tooltip>
                    <Popover key={conversationKey}>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          className="plugins"
                          title="临时插件"
                          aria-label="临时插件"
                        >
                          <Blocks /> 插件
                        </button>
                      </PopoverTrigger>
                      <PopoverContent
                        align="end"
                        side="bottom"
                        className="w-60"
                      >
                        <div className="flex flex-col gap-2">
                          <div className="flex flex-col gap-0.5">
                            <strong className="text-[13px]">临时插件</strong>
                            <p className="text-xs text-muted-foreground">
                              换段生效，点击「翻篇」开始新段。
                            </p>
                          </div>
                          <div className="flex flex-col gap-2">
                            {activePlugins.map((p) => (
                              <div
                                key={p.id}
                                className="flex items-center justify-between gap-2 text-[13px]"
                              >
                                <label
                                  htmlFor={`plugin-switch-${p.id}`}
                                  title={p.name}
                                  className="min-w-0 flex-1 break-words leading-snug text-foreground"
                                >
                                  {p.name}
                                </label>
                                <Badge
                                  variant={p.active ? 'default' : 'secondary'}
                                  className="shrink-0"
                                >
                                  {p.active ? '使用中' : '未启用'}
                                </Badge>
                                <Switch
                                  id={`plugin-switch-${p.id}`}
                                  checked={p.selected}
                                  disabled={p.own}
                                  aria-label={`切换插件 ${p.name}`}
                                  onCheckedChange={() => togglePlugin(p.id)}
                                />
                              </div>
                            ))}
                          </div>
                        </div>
                      </PopoverContent>
                    </Popover>
                  </div>
                  <button
                    type="button"
                    className="mobile"
                    onClick={() => stores.navigation.setMiniAppPreview(true)}
                  >
                    预览
                  </button>
                </>
              ) : (
                <>
                  <span className="avatar">
                    <Rabbit size={23} />
                  </span>
                  <strong className="brand">Bunny</strong>
                  <span className="pill">{status.label}</span>
                  <nav className="ml-auto flex" aria-label="主导航">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          title="命令面板 (Ctrl+K)"
                          aria-label="命令面板"
                          onClick={() => {
                            stores.navigation.setOverlay('palette');
                            loadSlashCommands();
                          }}
                        >
                          <CommandIcon size={16} />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        命令面板 (Ctrl+K)
                      </TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          title={boardOpen ? '收起看板' : '展开看板'}
                          aria-label={boardOpen ? '收起看板' : '展开看板'}
                          aria-pressed={boardOpen}
                          onClick={() => show(boardOpen ? undefined : 'tasks')}
                        >
                          <PanelRight />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        {boardOpen ? '收起看板' : '展开看板'}
                      </TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          title="蜂群协同"
                          aria-label="蜂群协同"
                          aria-pressed={swarmOpen}
                          onClick={() =>
                            swarmOpen
                              ? handleCloseSwarmPanel()
                              : handleOpenSwarmPanel()
                          }
                        >
                          <Users />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">蜂群协同</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          title="小程序"
                          aria-label="小程序"
                          aria-pressed={miniAppsListOpen}
                          onClick={() => stores.navigation.openMiniAppList()}
                        >
                          <LayoutGrid />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">小程序</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          title="设置"
                          aria-label="设置"
                          aria-pressed={settingsOpen}
                          onClick={() => stores.navigation.openSettings()}
                        >
                          <Settings2 />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">设置</TooltipContent>
                    </Tooltip>
                  </nav>
                </>
              )}
            </header>

            {coreDisconnected && (
              <div className="notice" role="alert">
                <span>核心服务暂未连接，正在自动重连…</span>
                <button
                  type="button"
                  className="mini-btn ml-auto"
                  onClick={() => lifecycleRef.current?.resync('manual')}
                >
                  <RefreshCw size={12} /> 立即重连
                </button>
              </div>
            )}

            <SwarmStrip
              swarms={swarmSummaries}
              onOpenSwarm={handleOpenSwarmPanel}
            />

            {app && notice && (
              <button
                type="button"
                className="notice"
                onClick={() => {
                  const targetNoticeId = notice.id;
                  void liveBridge
                    .markNoticeRead(targetNoticeId)
                    .then(() => {
                      stores.conversation.markNoticeHandled(targetNoticeId);
                    })
                    .catch(() => undefined);
                  enter();
                }}
              >
                <Rabbit /> {notice.text}
                <span className="ml-auto">返回 Bunny</span>
              </button>
            )}

            <div className="feed-wrap">
              <div
                className="feed"
                key={`feed-${conversationKey}`}
                ref={chatScroll.scrollRef}
              >
                <div className="feed-content" ref={chatScroll.contentRef}>
                  <Feed
                    detail={!!app}
                    messages={messages}
                    enter={enter}
                    answers={answers}
                    board={liveShell.board}
                    cards={liveShell.cards}
                    highlightedMessageId={focusedMessageId}
                    onSelectTask={!app ? handleOpenTaskFromFeed : undefined}
                  />
                  <MotionPresence initial={false}>
                    {card && (
                      <Request
                        key={card.id}
                        card={card}
                        resolve={handleResolveCard}
                        allowAlwaysSupported={
                          card.kind === 'permission'
                            ? Boolean(allowAlwaysByCardId[card.id])
                            : false
                        }
                        submitting={submittingCardId === card.id}
                      />
                    )}
                  </MotionPresence>
                </div>
              </div>

              <MotionPresence>
                {!chatScroll.isAtBottom && (
                  <div className="jump-to-bottom-wrap">
                    <m.button
                      type="button"
                      className="jump-to-bottom"
                      aria-label="回到底部"
                      initial={MOTION_FLOAT_INITIAL}
                      animate={MOTION_FLOAT_ANIMATE}
                      exit={MOTION_FLOAT_EXIT}
                      transition={resolveTransition(MOTION_EASE_OUT)}
                      onClick={() => chatScroll.scrollToBottom('smooth')}
                    >
                      <ArrowDown size={14} aria-hidden="true" />
                      <span>回到底部</span>
                    </m.button>
                  </div>
                )}
              </MotionPresence>
            </div>

            <MotionPresence initial={false}>
              {btwCard && (
                <BtwCard
                  key={btwCard.clientKey ?? btwCard.id}
                  card={btwCard}
                  onDismiss={handleDismissBtw}
                />
              )}
            </MotionPresence>

            <Composer
              key={`composer-${conversationKey}`}
              conversationKey={conversationKey}
              value={draft}
              change={handleDraftChange}
              send={send}
              flip={flip}
              detail={!!app}
              onDropFiles={handleDropFiles}
              allowAttachmentOnlySend={hasRealtime}
              busy={busy}
              deliveryMode={deliveryMode}
              onDeliveryModeChange={handleDeliveryModeChange}
              queue={queueMessages}
              onEditQueued={hasRealtime ? handleEditQueued : undefined}
              onReorderQueued={hasRealtime ? handleReorderQueued : undefined}
              onDeleteQueued={hasRealtime ? handleDeleteQueued : undefined}
              attachments={attachments}
              folders={folders}
              onPickAttachments={
                hasRealtime ? handlePickAttachments : undefined
              }
              onRemoveAttachment={handleRemoveAttachment}
              onRemoveFolder={handleRemoveFolder}
              runningTasks={runningTasks}
              onStopCurrent={hasRealtime ? handleStopCurrent : undefined}
              onStopTask={hasRealtime ? handleStopTask : undefined}
              onStopAll={handleStopAll}
              onCompact={hasRealtime ? handleCompact : undefined}
              activeSegmentId={activeSegmentId}
              turnOverConfirmation={pendingTurnOver}
              onPrepareTurnOver={
                hasRealtime ? handlePrepareTurnOver : undefined
              }
              onConfirmTurnOver={
                hasRealtime ? handleConfirmTurnOver : undefined
              }
              onCancelTurnOver={handleCancelTurnOver}
              turnOverError={turnOverError}
              onDismissTurnOverError={handleDismissTurnOverError}
              slashCommands={effectiveSlashCommands}
              slashCommandsLoading={
                slashCommandsLoading ||
                (slashCommandsStatus !== 'error' &&
                  !slashCommandsReadyForConversation)
              }
              slashCommandsReady={slashCommandsReadyForConversation}
              onSlashMenuOpen={loadSlashCommands}
              onExecuteSlashCommand={handleExecuteSlashCommand}
              onUnmatchedSlashCommand={handleUnmatchedSlashCommandProp}
              lifecycleBusyExternal={lifecycleBusy}
            />
          </section>

          {swarmOpen ? (
            <SwarmPanel
              swarms={swarmSummaries}
              initialSwarmId={
                route.kind === 'tasks' ? route.swarmId : undefined
              }
              initialTab={route.kind === 'tasks' ? route.swarmTab : undefined}
              liveOccupancy={liveWorkerOccupancy}
              providers={liveShell.settings.models.providers}
              onSwarmsUpdated={handleSwarmSummariesMutation}
              onRefreshSwarmList={handlePanelRefreshSwarmList}
              onClose={handleCloseSwarmPanel}
              onNotify={notify}
            />
          ) : usageOpen ? (
            <CliChatDrawer
              tab="usage"
              onClose={handleCloseChatDrawer}
              conversationId={conversationId}
              onNotify={notify}
            />
          ) : route.kind === 'miniapp' && app ? (
            <MiniAppSurface
              app={app}
              back={handleBackFromMiniApp}
              onRetryOpen={handleRetryMiniApp}
              onTellBunny={handleTellBunny}
              board={liveShell.board}
              activeArtifact={appDetail?.activeArtifact}
            />
          ) : (
            boardTab && (
              <Board
                tab={boardTab}
                show={show}
                enter={enter}
                history={historyState.history}
                historyPage={
                  hasQueryHistory ? historyState.historyPage : undefined
                }
                historyLoadingMore={historyState.loadingMore}
                historyQueryPending={historyState.queryPending}
                historyError={historyState.error}
                activeProjectId={activeProjectId}
                projectLabelsById={projectLabelsById}
                board={liveShell.board}
                pendingCards={pending}
                selectedTaskId={selectedTaskId}
                onSelectTask={handleSelectTask}
                onSearch={handleSearchHistory}
                onQueryHistory={
                  hasQueryHistory ? handleQueryHistory : undefined
                }
                onLoadMoreHistory={
                  hasQueryHistory ? handleLoadMoreHistory : undefined
                }
                onLocateHistory={
                  hasLocateHistory ? handleLocateHistory : undefined
                }
                onJumpToHistory={
                  hasLocateHistory ? handleJumpToHistory : undefined
                }
                onOpenCliPanel={openChatDrawer}
                onReadTaskMessages={handleReadTaskMessages}
                onOpenArtifact={
                  liveBridge.openArtifact ? handleOpenArtifact : undefined
                }
                onStopTask={hasRealtime ? handleStopTask : undefined}
                onFocusPendingCard={handleFocusPendingCard}
                onTellBunny={handleTellBunny}
              />
            )
          )}

          {settingsOpen && (
            <Settings
              visible
              close={handleCloseSettings}
              theme={activeTheme}
              settings={liveShell.settings}
              onChange={handleSettingsChange}
              onUpdatePreferences={handleUpdatePreferences}
              liveOccupancy={liveWorkerOccupancy}
              activeConversationId={conversationId}
              onChooseAndGrantFolder={handleChooseAndGrantFolder}
              onUpdateFolderAccess={handleUpdateAuthorizedFolderAccess}
              onRevokeFolder={handleRevokeAuthorizedFolder}
              onNotify={notify}
              onAccountUpdated={refreshSettingsFromCore}
              onExtensionsUpdated={handleExtensionsUpdated}
              onSkillsChanged={loadSlashCommands}
              onOpenMiniApp={handleOpenMiniAppFromSettings}
            />
          )}

          <CommandPalette
            open={overlay === 'palette'}
            onOpenChange={handleSetPaletteOpen}
            slashCommands={effectiveSlashCommands}
            slashCommandsLoading={
              slashCommandsLoading ||
              (slashCommandsStatus !== 'error' &&
                !slashCommandsReadyForConversation)
            }
            miniapps={liveShell.board.miniapps}
            activeApp={app}
            activeTheme={activeTheme}
            busy={busy}
            lifecycleBusy={lifecycleBusy}
            hasRunningTasks={runningTasks.length > 0}
            onExecuteSlashCommand={handleExecuteSlashCommandFromPalette}
            onPrefillSlashCommand={handlePrefillSlashFromPalette}
            onNavigateChat={handleNavigateChatFromPalette}
            onOpenBoard={handleOpenBoardFromPalette}
            onOpenSwarm={handleOpenSwarmFromPalette}
            onOpenWorkers={handleOpenWorkersFromPalette}
            onOpenHistory={handleOpenHistoryFromPalette}
            onOpenUsage={handleOpenUsageFromPalette}
            onOpenSettings={handleOpenSettingsFromPalette}
            onEnterMiniApp={enter}
            onChangeTheme={handleChangeThemeFromPalette}
            onCompact={hasRealtime ? handleCompactFromPalette : undefined}
            onTurnOver={handleTriggerTurnOverFromPalette}
            onChooseAndGrantFolder={handleChooseFolderFromPalette}
            onPickAttachments={hasRealtime ? handlePickAttachments : undefined}
            onStopCurrent={hasRealtime ? handleStopCurrent : undefined}
            onStopAll={handleStopAll}
            onOpenRefresh={loadSlashCommands}
          />

          <ConfirmAlertDialog
            open={Boolean(
              pendingDraftReplace &&
                pendingDraftReplace.conversationKey === conversationKey,
            )}
            onOpenChange={(open) => {
              if (!open) {
                const targetKey = pendingDraftReplace?.conversationKey;
                stores.conversation.setPendingDraftReplace(null);
                if (
                  targetKey &&
                  targetKey === getCurrentConversationMeta().key
                ) {
                  stores.navigation.requestComposerFocus(targetKey);
                }
              }
            }}
            title="替换当前未发送草稿？"
            description={
              pendingDraftReplace ? (
                <span className="flex flex-col gap-1.5">
                  <span>
                    输入框中还有未发送的内容，确认替换为「
                    {pendingDraftReplace.nextDraft.trim()}」吗？
                  </span>
                  <span className="max-h-20 overflow-y-auto rounded-[8px] border border-border bg-secondary/70 px-2 py-1 font-mono text-[11px] break-all whitespace-pre-wrap text-foreground">
                    {pendingDraftReplace.existingDraft}
                  </span>
                </span>
              ) : (
                ''
              )
            }
            confirmLabel="替换并填入"
            cancelLabel="保留原草稿"
            destructive={false}
            onConfirm={() => {
              if (!pendingDraftReplace) return;
              const {
                conversationKey: targetKey,
                existingDraft,
                nextDraft,
              } = pendingDraftReplace;
              if (targetKey !== getCurrentConversationMeta().key) {
                stores.conversation.setPendingDraftReplace(null);
                return;
              }
              const currentDraft =
                stores.conversation.getConversation(targetKey).draft;
              if (
                currentDraft !== existingDraft &&
                currentDraft.trim().length > 0 &&
                currentDraft !== nextDraft
              ) {
                stores.conversation.setPendingDraftReplace({
                  conversationKey: targetKey,
                  existingDraft: currentDraft,
                  nextDraft,
                });
                notify('草稿内容已变化，请再次核对后再决定是否替换');
                return false;
              }
              stores.conversation.setDraft(targetKey, nextDraft);
              stores.conversation.setPendingDraftReplace(null);
              stores.navigation.requestComposerFocus(targetKey);
            }}
          />

          <div
            ref={setPortalLayerEl}
            className="tb-portal-layer"
            data-portal-scope={isDeskLayout ? 'desk-rail' : 'main'}
          />

          <ToasterHost theme={activeTheme} announcement={toastAnnouncement} />
        </main>
      </TooltipProvider>
    </PortalContainerProvider>
  );
}

export function App() {
  const liveBridge = useMemo(
    () => (typeof window !== 'undefined' ? window.tinyBunny : undefined),
    [],
  );
  const shellHost = useMemo<BunnyShellHost | undefined>(
    () => (typeof window !== 'undefined' ? window.tinyBunnyShell : undefined),
    [],
  );
  const storesRef = useRef<AppStores | null>(null);
  if (!storesRef.current) {
    storesRef.current = createAppStores();
  }
  const stores = storesRef.current;

  useEffect(() => {
    return () => {
      stores.dispose();
    };
  }, [stores]);

  if (!liveBridge) return <BridgeUnavailableView />;
  return (
    <MotionRoot>
      <BridgeProvider bridge={liveBridge} shellHost={shellHost}>
        <StoresProvider stores={stores}>
          <LiveApp />
        </StoresProvider>
      </BridgeProvider>
    </MotionRoot>
  );
}

const rootEl =
  typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
