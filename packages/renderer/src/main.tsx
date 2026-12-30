import type {
  AgentStatus,
  AttachmentRef,
  BoardTab,
  BunnyBridge,
  ChatMessage,
  CliSlashCommand,
  CompactionResult,
  ConversationId,
  ConversationQueue,
  DeliveryMode,
  FolderRef,
  HistoryEntry,
  HistoryEntryContext,
  HistoryLocationRef,
  HistorySearchOptions,
  HistorySearchPage,
  MiniApp,
  PluginSelection,
  QueuedMessage,
  SettingsChange,
  Settings as SettingsData,
  ShellState,
  SwarmCoreEvent,
  SwarmSummary,
  Task,
  TurnOverConfirmation,
  TurnOverResult,
  WorkerOccupancySnapshot,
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
import { BtwCard, type BtwCardState } from './components/BtwCard';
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
  applyCoreEvents,
  type CoreEventBatcher,
  createCoreEventBatcher,
  ensureDetail,
  isSwarmCoreEvent,
  isWorkerCoreEvent,
} from './streaming-events';
import './style.css';

type LayoutMode = 'narrow' | 'expanded' | 'desk';

interface BunnyShellHost {
  setLayoutMode(mode: LayoutMode): void;
  resolveDroppedFiles(files: readonly File[]): Promise<readonly FolderRef[]>;
}

declare global {
  interface Window {
    tinyBunny?: BunnyBridge;
    tinyBunnyShell?: BunnyShellHost;
  }
}

const IDLE_STATUS: AgentStatus = { state: 'idle', label: '我在' };
const EMPTY_MESSAGES: readonly ChatMessage[] = [];
const EMPTY_ATTACHMENTS: readonly AttachmentRef[] = [];
const EMPTY_FOLDERS: readonly FolderRef[] = [];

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
const EMPTY_QUEUE: readonly QueuedMessage[] = [];
const EMPTY_PLUGINS: readonly PluginSelection[] = [];

let requestNumber = 0;
const nextRequestId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${Date.now()}-${++requestNumber}`;

function toConversationKey(targetAppId?: string): string {
  return targetAppId ? `miniapp:${targetAppId}` : 'bunny';
}

function toMiniAppDraftKey(rawAppOrConversationId: string): string {
  return rawAppOrConversationId.startsWith('miniapp:')
    ? rawAppOrConversationId
    : toConversationKey(rawAppOrConversationId);
}

function parseQueueRevision(revision: string): number | undefined {
  const match = /(\d+)$/.exec(revision.trim());
  if (!match) return undefined;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) ? num : undefined;
}

function dedupeById<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): readonly T[] {
  if (incoming.length === 0) return existing;
  const map = new Map<string, T>();
  for (const item of existing) map.set(item.id, item);
  for (const item of incoming) map.set(item.id, item);
  return [...map.values()];
}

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

const emptyLiveSettings: SettingsData = {
  models: {
    roles: {
      bunny: { providerId: '', modelId: '' },
      planner: { providerId: '', modelId: '' },
      worker: { providerId: '', modelId: '' },
      detail: { inheritWorker: true },
    },
    providers: [],
  },
  connections: [],
  files: {
    folders: [],
    confirmOriginalChanges: true,
    isolateRepositories: true,
  },
  preferences: {
    theme: 'system',
    keepInTray: true,
    history: { searchable: true, content: 'user-and-final' },
    telemetry: false,
  },
};

const emptyLiveShell: ShellState = {
  mode: { kind: 'bunny' },
  bunny: {
    source: { kind: 'bunny' },
    segmentId: 'bunny-1',
    status: { state: 'idle', label: '连接中…' },
    messages: [],
  },
  board: { tasks: [], library: [], miniapps: [] },
  details: {},
  cards: [],
  notices: [],
  settings: emptyLiveSettings,
};

function appNameFromState(state: ShellState, id: string): string {
  return state.board.miniapps.find((a) => a.id === id)?.name ?? 'Bunny';
}

function projectHistory(entries: readonly HistoryEntry[], state: ShellState) {
  return entries.map((item) => ({
    text: item.text,
    who:
      item.role === 'user'
        ? '你'
        : item.source.kind === 'bunny'
          ? 'Bunny'
          : appNameFromState(state, item.source.appId),
  }));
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

function LiveApp({ liveBridge }: { readonly liveBridge: BunnyBridge }) {
  const shellHost = useMemo<BunnyShellHost | undefined>(
    () => (typeof window !== 'undefined' ? window.tinyBunnyShell : undefined),
    [],
  );
  const [liveShell, setLiveShell] = useState<ShellState>(emptyLiveShell);
  const [coreDisconnected, setCoreDisconnected] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [appId, setAppId] = useState<string>();
  const [panel, setPanel] = useState<BoardTab | 'settings' | 'swarm'>();
  const [swarmSummaries, setSwarmSummaries] = useState<readonly SwarmSummary[]>(
    [],
  );
  const [swarmViewTarget, setSwarmViewTarget] = useState<{
    readonly seq: number;
    readonly swarmId?: string | null;
    readonly tab?: SwarmPanelTab;
  }>({ seq: 0 });
  const [liveWorkerOccupancy, setLiveWorkerOccupancy] =
    useState<WorkerOccupancySnapshot | null>(null);
  const swarmSummariesSeqRef = useRef(0);
  const swarmNavSeqRef = useRef(0);
  const swarmRefreshTimerRef = useRef<number | undefined>(undefined);
  const swarmEventListenersRef = useRef(
    new Set<(event: SwarmCoreEvent) => void>(),
  );
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [chatDrawer, setChatDrawer] = useState<CliChatDrawerTab | null>(null);
  const [slashCommands, setSlashCommands] = useState<
    readonly CliSlashCommand[]
  >([]);
  const [slashCommandsConversationId, setSlashCommandsConversationId] =
    useState<ConversationId | null>(null);
  const slashCommandsConversationIdRef = useRef<ConversationId | null>(null);
  slashCommandsConversationIdRef.current = slashCommandsConversationId;
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [slashCommandsStatus, setSlashCommandsStatus] = useState<
    'loading' | 'ready' | 'error'
  >('loading');
  const nextComposerFocusSeqRef = useRef(0);
  const [composerFocusReq, setComposerFocusReq] = useState<{
    readonly seq: number;
    readonly conversationKey: string;
  } | null>(null);
  const [pendingDraftReplace, setPendingDraftReplace] = useState<{
    readonly conversationKey: string;
    readonly existingDraft: string;
    readonly nextDraft: string;
  } | null>(null);
  const [turnOverTriggerSeq, setTurnOverTriggerSeq] = useState(0);
  const nextOpenHistorySeqRef = useRef(0);
  const [openHistorySeq, setOpenHistorySeq] = useState(0);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [portalLayerEl, setPortalLayerEl] = useState<HTMLDivElement | null>(
    null,
  );
  const slashLoadSeqRef = useRef(0);
  const panelNavSeqRef = useRef(0);
  const miniAppOpenChainRef = useRef<Promise<void>>(Promise.resolve());
  const preferencesWriteChainRef = useRef<Promise<boolean>>(
    Promise.resolve(true),
  );
  const lifecycleBusyByConvRef = useRef<Record<string, boolean>>({});
  const [lifecycleBusyByConv, setLifecycleBusyByConv] = useState<
    Record<string, boolean>
  >({});

  const setConversationLifecycleBusy = useCallback(
    (targetKey: string, nextBusy: boolean) => {
      if (nextBusy) {
        lifecycleBusyByConvRef.current[targetKey] = true;
      } else {
        delete lifecycleBusyByConvRef.current[targetKey];
      }
      setLifecycleBusyByConv((prev) => {
        if (Boolean(prev[targetKey]) === nextBusy) return prev;
        const next = { ...prev };
        if (nextBusy) next[targetKey] = true;
        else delete next[targetKey];
        return next;
      });
    },
    [],
  );

  const requestComposerFocus = useCallback((targetKey: string) => {
    setComposerFocusReq({
      seq: ++nextComposerFocusSeqRef.current,
      conversationKey: targetKey,
    });
  }, []);

  const handleConsumeComposerFocus = useCallback((seq: number) => {
    setComposerFocusReq((prev) => (prev?.seq === seq ? null : prev));
  }, []);

  const show = useCallback((next?: BoardTab | 'settings' | 'swarm') => {
    panelNavSeqRef.current += 1;
    setPanel(next);
    if (next) setChatDrawer(null);
    if (next !== 'tasks') setSelectedTaskId(null);
  }, []);

  const refreshSwarmSummaries = useCallback(
    async (options?: { readonly propagateError?: boolean }) => {
      if (!liveBridge.listSwarms) return;
      if (swarmRefreshTimerRef.current !== undefined) {
        window.clearTimeout(swarmRefreshTimerRef.current);
        swarmRefreshTimerRef.current = undefined;
      }
      const seq = ++swarmSummariesSeqRef.current;
      try {
        const list = await liveBridge.listSwarms();
        if (seq === swarmSummariesSeqRef.current) {
          setSwarmSummaries(list);
        }
      } catch (err) {
        if (options?.propagateError) {
          throw err;
        }
        // Keep last known summaries on transient background error.
      }
    },
    [liveBridge],
  );

  const handlePanelRefreshSwarmList = useCallback(
    () => refreshSwarmSummaries({ propagateError: true }),
    [refreshSwarmSummaries],
  );

  const handleSwarmSummariesMutation = useCallback(
    (next: readonly SwarmSummary[]) => {
      // Bump the shared sequence guard so any in-flight listSwarms() started before
      // this optimistic mutation cannot overwrite fresher state out of order.
      swarmSummariesSeqRef.current += 1;
      setSwarmSummaries(next);
    },
    [],
  );

  const scheduleRefreshSwarmSummaries = useCallback(() => {
    if (!liveBridge.listSwarms) return;
    if (swarmRefreshTimerRef.current !== undefined) {
      window.clearTimeout(swarmRefreshTimerRef.current);
    }
    swarmRefreshTimerRef.current = window.setTimeout(() => {
      swarmRefreshTimerRef.current = undefined;
      void refreshSwarmSummaries();
    }, 200);
  }, [liveBridge, refreshSwarmSummaries]);

  const subscribeSwarmEvents = useCallback(
    (listener: (event: SwarmCoreEvent) => void) => {
      swarmEventListenersRef.current.add(listener);
      return () => {
        swarmEventListenersRef.current.delete(listener);
      };
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (swarmRefreshTimerRef.current !== undefined) {
        window.clearTimeout(swarmRefreshTimerRef.current);
        swarmRefreshTimerRef.current = undefined;
      }
    };
  }, []);

  const handleOpenSwarmPanel = useCallback(
    (options?: { readonly swarmId?: string; readonly tab?: SwarmPanelTab }) => {
      panelNavSeqRef.current += 1;
      const nextSeq = ++swarmNavSeqRef.current;
      setSwarmViewTarget({
        seq: nextSeq,
        ...(options?.swarmId ? { swarmId: options.swarmId } : {}),
        ...(options?.tab ? { tab: options.tab } : {}),
      });
      setChatDrawer(null);
      setSelectedTaskId(null);
      setPanel('swarm');
      refreshSwarmSummaries();
    },
    [refreshSwarmSummaries],
  );

  const handleOpenSwarmFromPalette = useCallback(() => {
    handleOpenSwarmPanel();
  }, [handleOpenSwarmPanel]);

  const handleOpenWorkersFromPalette = useCallback(() => {
    handleOpenSwarmPanel({ tab: 'workers' });
  }, [handleOpenSwarmPanel]);

  const handleCloseSwarmPanel = useCallback(() => {
    show(undefined);
  }, [show]);

  const openChatDrawer = useCallback((next: CliChatDrawerTab | null) => {
    panelNavSeqRef.current += 1;
    setChatDrawer(next);
    if (next) setPanel(undefined);
  }, []);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [pendingAttachments, setPendingAttachments] = useState<
    Record<string, readonly AttachmentRef[]>
  >({});
  const [pendingFolders, setPendingFolders] = useState<
    Record<string, readonly FolderRef[]>
  >({});
  const [deliveryModes, setDeliveryModes] = useState<
    Record<string, 'steer' | 'enqueue'>
  >({});
  const [queues, setQueues] = useState<Record<string, ConversationQueue>>({});
  const [turnOverErrors, setTurnOverErrors] = useState<Record<string, string>>(
    {},
  );
  const [turnOverConfirmations, setTurnOverConfirmations] = useState<
    Record<string, TurnOverConfirmation>
  >({});
  const [history, setHistory] = useState<{ who: string; text: string }[]>([]);
  const [historyPage, setHistoryPage] = useState<HistorySearchPage>({
    items: [],
    hasMore: false,
    totalMatched: 0,
  });
  const committedHistoryRef = useRef<{
    readonly page: HistorySearchPage;
    readonly query: string;
    readonly options?: HistorySearchOptions;
  } | null>(null);
  const latestHistoryRequestRef = useRef<{
    query: string;
    options?: HistorySearchOptions;
  }>({
    query: '',
  });
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyQueryPending, setHistoryQueryPending] = useState(false);
  const historyQueryPendingRef = useRef(false);
  historyQueryPendingRef.current = historyQueryPending;
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(null);
  const focusedMessageIdRef = useRef<string | null>(null);
  focusedMessageIdRef.current = focusedMessageId;
  const scrolledFocusedIdRef = useRef<string | null>(null);
  const historyBootstrappedRef = useRef(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [toastAnnouncement, setToastAnnouncement] = useState('');
  const [btwCard, setBtwCard] = useState<BtwCardState | null>(null);
  const btwSeqRef = useRef(0);
  const btwRetryRequestRef = useRef<{
    readonly conversationKey: string;
    segmentId: string;
    readonly question: string;
    readonly requestId: string;
  } | null>(null);
  const btwActiveBindingRef = useRef<{
    readonly conversationKey: string;
    segmentId: string;
  } | null>(null);
  const prevBtwScopeRef = useRef<{
    readonly conversationKey: string;
    readonly segmentId: string;
  } | null>(null);
  const toastTimerRef = useRef<number | undefined>(undefined);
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
  const [preview, toggle] = useState(false);
  const [handled, markHandled] = useState<string[]>([]);
  const [submittingCardId, setSubmittingCardId] = useState<string>();
  const [allowAlwaysByCardId, setAllowAlwaysByCardId] = useState<
    Record<string, boolean>
  >({});
  const chatScroll = useChatStickToBottom();
  const eventBatcherRef = useRef<CoreEventBatcher | null>(null);
  const shellRef = useRef<ShellState>(liveShell);
  const queuesRef = useRef<Record<string, ConversationQueue>>(queues);
  const turnOverConfirmationsRef = useRef<Record<string, TurnOverConfirmation>>(
    turnOverConfirmations,
  );
  const historySearchSeq = useRef(0);
  const navigationSeqRef = useRef(0);
  const tasksVersionRef = useRef(0);
  const libraryVersionRef = useRef(0);
  const autoArtifactDraftsRef = useRef<
    Record<string, { readonly artifactId: string; readonly text: string }>
  >({});
  const autoArtifactAttachmentIdsRef = useRef<Record<string, string>>({});
  shellRef.current = liveShell;
  queuesRef.current = queues;
  turnOverConfirmationsRef.current = turnOverConfirmations;

  const hasRealtime = Boolean(liveBridge.realtime);
  const hasQueryHistory = Boolean(liveBridge.queryHistory);
  const hasLocateHistory = Boolean(liveBridge.locateHistoryEntry);
  const activeTheme = liveShell.settings.preferences.theme;
  const app = appId
    ? liveShell.board.miniapps.find((a) => a.id === appId)
    : undefined;
  const appDetail = app ? liveShell.details[app.id] : undefined;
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
  const conversationKey = toConversationKey(app?.id);
  const conversationId: ConversationId = app
    ? (liveShell.details[app.id]?.conversationId ?? conversationKey)
    : (liveShell.bunny.conversationId ?? 'bunny');
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const activeSegmentId = app
    ? (liveShell.details[app.id]?.segmentId ?? '')
    : liveShell.bunny.segmentId;
  const activeSegmentIdRef = useRef(activeSegmentId);
  activeSegmentIdRef.current = activeSegmentId;
  const draft = drafts[conversationKey] ?? '';
  const attachments = pendingAttachments[conversationKey] ?? EMPTY_ATTACHMENTS;
  const folders = pendingFolders[conversationKey] ?? EMPTY_FOLDERS;
  const deliveryMode: 'steer' | 'enqueue' =
    deliveryModes[conversationKey] ?? 'enqueue';
  const activeQueue = queues[conversationId];
  const queueMessages: readonly QueuedMessage[] =
    activeQueue?.messages ?? EMPTY_QUEUE;
  const turnOverError = turnOverErrors[conversationKey];
  const pendingTurnOver = turnOverConfirmations[conversationKey];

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
  const boardOpen = !!panel && panel !== 'settings' && panel !== 'swarm';
  const notice = liveShell.notices.find(
    (n) =>
      !handled.includes(n.id) &&
      (n.target.kind !== 'request' || !answers[n.target.requestId]),
  );

  const messagesRef = useRef<readonly ChatMessage[]>(messages);
  messagesRef.current = messages;
  const activePluginsRef = useRef<readonly PluginSelection[]>(activePlugins);
  activePluginsRef.current = activePlugins;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const pendingAttachmentsRef = useRef(pendingAttachments);
  pendingAttachmentsRef.current = pendingAttachments;
  const pendingFoldersRef = useRef(pendingFolders);
  pendingFoldersRef.current = pendingFolders;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const deliveryModeRef = useRef(deliveryMode);
  deliveryModeRef.current = deliveryMode;
  const slashCommandsStatusRef = useRef(slashCommandsStatus);
  slashCommandsStatusRef.current = slashCommandsStatus;
  const slashCommandsLoadingRef = useRef(slashCommandsLoading);
  slashCommandsLoadingRef.current = slashCommandsLoading;
  const appRef = useRef(app);
  appRef.current = app;
  const conversationKeyRef = useRef(conversationKey);
  conversationKeyRef.current = conversationKey;

  const applyQueueSnapshot = useCallback(
    (incoming: ConversationQueue, options?: { force?: boolean }) => {
      setQueues((prev) => {
        const current = prev[incoming.conversationId];
        if (!options?.force && current) {
          const currentSeq = parseQueueRevision(current.revision);
          const incomingSeq = parseQueueRevision(incoming.revision);
          if (
            currentSeq !== undefined &&
            incomingSeq !== undefined &&
            incomingSeq < currentSeq
          ) {
            return prev;
          }
          if (current.revision === incoming.revision) {
            return prev;
          }
        }
        const next = { ...prev, [incoming.conversationId]: incoming };
        queuesRef.current = next;
        return next;
      });
    },
    [],
  );

  const settingsReadSeqRef = useRef(0);
  const settingsWriteSeqRef = useRef(0);
  const inFlightSettingsWritesRef = useRef(0);
  const settingsNeedsReconcileRef = useRef(false);
  const segmentProjectSyncSeqRef = useRef(0);

  const refreshSegmentProjectIdsFromCore = useCallback(() => {
    const syncSeq = ++segmentProjectSyncSeqRef.current;
    void liveBridge
      .getSnapshot()
      .then((snap) => {
        if (syncSeq !== segmentProjectSyncSeqRef.current) return;
        const applyProjectIds = (prev: ShellState): ShellState => {
          const nextDetails: Record<string, (typeof prev.details)[string]> = {
            ...prev.details,
          };
          for (const [appKey, snapDetail] of Object.entries(
            snap.state.details,
          )) {
            if (!snapDetail) continue;
            const existing = nextDetails[appKey];
            if (existing) {
              nextDetails[appKey] = {
                ...existing,
                ...(snapDetail.projectId
                  ? { projectId: snapDetail.projectId }
                  : { projectId: undefined }),
              };
            }
          }
          return {
            ...prev,
            bunny: {
              ...prev.bunny,
              ...(snap.state.bunny.projectId
                ? { projectId: snap.state.bunny.projectId }
                : { projectId: undefined }),
            },
            details: nextDetails,
          };
        };
        shellRef.current = applyProjectIds(shellRef.current);
        setLiveShell(applyProjectIds);
      })
      .catch(() => undefined);
  }, [liveBridge]);

  const refreshSettingsFromCore = useCallback(async (): Promise<
    SettingsData | undefined
  > => {
    const readSeq = ++settingsReadSeqRef.current;
    const startWriteSeq = settingsWriteSeqRef.current;
    try {
      const updated = await liveBridge.getSettings();
      if (
        readSeq === settingsReadSeqRef.current &&
        settingsWriteSeqRef.current === startWriteSeq &&
        inFlightSettingsWritesRef.current === 0
      ) {
        shellRef.current = { ...shellRef.current, settings: updated };
        setLiveShell((prev) => ({ ...prev, settings: updated }));
      }
      refreshSegmentProjectIdsFromCore();
      return updated;
    } catch {
      return undefined;
    }
  }, [liveBridge, refreshSegmentProjectIdsFromCore]);

  const refreshHistory = useCallback(
    async (query = '', options?: HistorySearchOptions) => {
      const seq = ++historySearchSeq.current;
      latestHistoryRequestRef.current = {
        query,
        ...(options ? { options } : {}),
      };
      setHistoryLoadingMore(false);
      setHistoryQueryPending(true);
      setHistoryError(null);
      try {
        if (liveBridge.queryHistory) {
          const page = await liveBridge.queryHistory(query, {
            limit: 30,
            ...options,
          });
          if (seq === historySearchSeq.current) {
            committedHistoryRef.current = {
              page,
              query,
              ...(options ? { options } : {}),
            };
            setHistoryPage(page);
            setHistory(projectHistory(page.items, shellRef.current));
            setHistoryQueryPending(false);
            setHistoryError(null);
          }
        } else {
          const items = await liveBridge.searchHistory(query);
          if (seq === historySearchSeq.current) {
            const page: HistorySearchPage = {
              items,
              hasMore: false,
              totalMatched: items.length,
            };
            committedHistoryRef.current = { page, query };
            setHistoryPage(page);
            setHistory(projectHistory(items, shellRef.current));
            setHistoryQueryPending(false);
            setHistoryError(null);
          }
        }
      } catch (err) {
        if (seq === historySearchSeq.current) {
          committedHistoryRef.current = null;
          setHistoryPage({ items: [], hasMore: false, totalMatched: 0 });
          setHistory([]);
          setHistoryQueryPending(false);
          setHistoryError(
            err instanceof Error ? err.message : '加载历史失败，请稍后重试',
          );
        }
      }
    },
    [liveBridge],
  );

  const handleLoadMoreHistory = useCallback(async () => {
    if (!liveBridge.queryHistory) return;
    if (historyQueryPendingRef.current || historyLoadingMore) return;
    const committed = committedHistoryRef.current;
    const cursor = committed?.page.nextCursor;
    if (!committed || !cursor) return;
    const seq = ++historySearchSeq.current;
    setHistoryLoadingMore(true);
    setHistoryError(null);
    try {
      const nextPage = await liveBridge.queryHistory(committed.query, {
        limit: 30,
        ...committed.options,
        cursor,
      });
      if (seq !== historySearchSeq.current) return;
      const prevItems = committed.page.items;
      const seen = new Set(prevItems.map((item) => item.id));
      const merged = [...prevItems];
      for (const item of nextPage.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
      const combinedPage: HistorySearchPage = {
        items: merged,
        ...(nextPage.nextCursor ? { nextCursor: nextPage.nextCursor } : {}),
        hasMore: nextPage.hasMore,
        totalMatched: nextPage.totalMatched,
      };
      committedHistoryRef.current = {
        page: combinedPage,
        query: committed.query,
        ...(committed.options ? { options: committed.options } : {}),
      };
      setHistoryPage(combinedPage);
      setHistory(projectHistory(merged, shellRef.current));
    } catch (err) {
      if (seq === historySearchSeq.current) {
        setHistoryError(
          err instanceof Error ? err.message : '加载更多历史失败，请稍后重试',
        );
      }
    } finally {
      if (seq === historySearchSeq.current) {
        setHistoryLoadingMore(false);
      }
    }
  }, [liveBridge, historyLoadingMore]);

  const handleLocateHistory = useCallback(
    async (entryId: string): Promise<HistoryLocateResult> => {
      if (!liveBridge.locateHistoryEntry) {
        return { status: 'error', message: '当前核心服务不支持历史前后文定位' };
      }
      try {
        const ctx = await liveBridge.locateHistoryEntry(entryId, 2);
        if (!ctx || ctx.entry.id !== entryId) {
          return { status: 'not-found' };
        }
        return { status: 'ok', context: ctx };
      } catch (err) {
        return {
          status: 'error',
          message:
            err instanceof Error ? err.message : '加载历史前后文失败，请重试',
        };
      }
    },
    [liveBridge],
  );

  // Electron live bridge bootstrap: fetch initial snapshot + subscribe SSE from snapshot cursor.
  useEffect(() => {
    void reconnectSeq;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    let retryTimer: number | undefined;
    let batcher: CoreEventBatcher | undefined;

    const connect = async () => {
      try {
        const snapshot = await liveBridge.getSnapshot();
        if (cancelled) return;
        setCoreDisconnected(false);
        eventBatcherRef.current?.clear();
        shellRef.current = snapshot.state;
        tasksVersionRef.current += 1;
        libraryVersionRef.current += 1;
        setLiveShell(snapshot.state);
        const restoredDrafts: Record<string, string> = {};
        for (const [detailAppId, detail] of Object.entries(
          snapshot.state.details,
        )) {
          if (
            detail &&
            typeof detail.draft === 'string' &&
            detail.draft.length > 0
          ) {
            restoredDrafts[toConversationKey(detailAppId)] = detail.draft;
          }
        }
        if (Object.keys(restoredDrafts).length > 0) {
          setDrafts((prev) => {
            const next = { ...prev };
            for (const [key, draftText] of Object.entries(restoredDrafts)) {
              if (!next[key]) next[key] = draftText;
            }
            return next;
          });
        }
        if (!historyBootstrappedRef.current) {
          historyBootstrappedRef.current = true;
          const initialProjectId =
            snapshot.state.bunny.projectId?.trim() ?? '__default__';
          void refreshHistory('', { projectId: initialProjectId });
        } else {
          const activeReq = latestHistoryRequestRef.current;
          void refreshHistory(activeReq.query, activeReq.options);
        }
        refreshSwarmSummaries();

        batcher?.dispose();
        batcher = createCoreEventBatcher({
          onApply: (batch) => {
            if (cancelled) return;
            for (const ev of batch) {
              if (ev.type === 'task.changed') tasksVersionRef.current += 1;
              else if (ev.type === 'library.added')
                libraryVersionRef.current += 1;
            }
            setLiveShell((prev) => applyCoreEvents(prev, batch));
          },
        });
        eventBatcherRef.current = batcher;

        unsubscribe = liveBridge.subscribe(
          { afterCursor: snapshot.cursor },
          (event) => {
            if (cancelled) return;
            batcher?.push(event);
            if (event.type === 'composer.draft.appended') {
              const draftKey = toMiniAppDraftKey(event.conversationId);
              setDrafts((prev) => {
                const current = prev[draftKey] ?? '';
                return { ...prev, [draftKey]: current + event.text };
              });
            }
            if (isWorkerCoreEvent(event)) {
              if (event.type === 'worker.occupancy.changed') {
                setLiveWorkerOccupancy(event.occupancy);
              }
            }
            if (isSwarmCoreEvent(event)) {
              for (const listener of [...swarmEventListenersRef.current]) {
                try {
                  listener(event);
                } catch {
                  // Ignore subscriber errors so other listeners keep receiving events.
                }
              }
              scheduleRefreshSwarmSummaries();
            }
            if (event.type === 'segment.changed') {
              const changedKey =
                event.source.kind === 'bunny'
                  ? 'bunny'
                  : toConversationKey(event.source.appId);
              setTurnOverConfirmations((prev) => {
                if (!prev[changedKey]) return prev;
                const next = { ...prev };
                delete next[changedKey];
                return next;
              });
              setTurnOverErrors((prev) => {
                if (!prev[changedKey]) return prev;
                const next = { ...prev };
                delete next[changedKey];
                return next;
              });
              const activeReq = latestHistoryRequestRef.current;
              void refreshHistory(activeReq.query, activeReq.options);
              refreshSegmentProjectIdsFromCore();
            }
          },
        );
      } catch {
        if (cancelled) return;
        setCoreDisconnected(true);
        setLiveShell((prev) => ({
          ...prev,
          bunny: {
            ...prev.bunny,
            status: { state: 'failed', label: '等待 Core 连接…' },
          },
        }));
        retryTimer = window.setTimeout(() => {
          void connect();
        }, 2000);
      }
    };

    void connect();
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      batcher?.dispose();
      if (eventBatcherRef.current === batcher) {
        eventBatcherRef.current = null;
      }
      unsubscribe?.();
    };
  }, [
    liveBridge,
    refreshHistory,
    reconnectSeq,
    refreshSegmentProjectIdsFromCore,
    refreshSwarmSummaries,
    scheduleRefreshSwarmSummaries,
  ]);

  // Subscribe to realtime message queue updates before fetching initial snapshot so no event is missed.
  useEffect(() => {
    const realtime = liveBridge.realtime;
    if (!realtime || !conversationId) return;
    let cancelled = false;

    const unsubscribe = realtime.subscribeQueue(conversationId, {}, (event) => {
      if (cancelled) return;
      if (event.type === 'queue.changed' && event.queue) {
        applyQueueSnapshot(event.queue, { force: event.cursor === '' });
      }
    });

    void realtime
      .listQueue(conversationId)
      .then((queue) => {
        if (cancelled) return;
        applyQueueSnapshot(queue);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [liveBridge, conversationId, applyQueueSnapshot]);

  // Inform Electron Main when switching narrow rail / expanded board / MiniApp desk layout.
  // `chatDrawer` (e.g. Usage drawer) and `panel === 'swarm'` (Swarm / Workers view) take priority
  // over `desk` so Electron detaches the native `WebContentsView` (zero occlusion) while keeping
  // `appId` intact for clean restoration when returning to the MiniApp.
  const isDeskLayout = Boolean(app && !chatDrawer && panel !== 'swarm');
  useEffect(() => {
    const mode: LayoutMode =
      chatDrawer || panel === 'swarm'
        ? 'expanded'
        : app
          ? 'desk'
          : panel
            ? 'expanded'
            : 'narrow';
    shellHost?.setLayoutMode(mode);
  }, [app, panel, chatDrawer, shellHost]);

  const refreshSnapshotFromCore = useCallback(() => {
    void liveBridge
      .getSnapshot()
      .then((snap) => {
        eventBatcherRef.current?.clear();
        shellRef.current = snap.state;
        setLiveShell(snap.state);
      })
      .catch(() => undefined);
  }, [liveBridge]);

  const loadSlashCommands = useCallback(() => {
    const cliChat = liveBridge.cliChat;
    const targetConvId = conversationIdRef.current;
    if (!cliChat) {
      setSlashCommands([]);
      setSlashCommandsConversationId(targetConvId);
      setSlashCommandsStatus('ready');
      return;
    }
    const seq = ++slashLoadSeqRef.current;
    const switchingConversation =
      slashCommandsConversationIdRef.current !== targetConvId;
    if (switchingConversation) {
      setSlashCommands([]);
      setSlashCommandsConversationId(null);
      setSlashCommandsStatus('loading');
    } else {
      setSlashCommandsStatus((prev) =>
        prev === 'ready' ? 'ready' : 'loading',
      );
    }
    setSlashCommandsLoading(true);
    void cliChat
      .listCommands(targetConvId)
      .then((list) => {
        if (
          seq !== slashLoadSeqRef.current ||
          conversationIdRef.current !== targetConvId
        )
          return;
        setSlashCommands(list);
        setSlashCommandsConversationId(targetConvId);
        setSlashCommandsStatus('ready');
      })
      .catch(() => {
        if (
          seq !== slashLoadSeqRef.current ||
          conversationIdRef.current !== targetConvId
        )
          return;
        setSlashCommandsStatus((prev) =>
          prev === 'ready' &&
          slashCommandsConversationIdRef.current === targetConvId
            ? 'ready'
            : 'error',
        );
      })
      .finally(() => {
        if (
          seq === slashLoadSeqRef.current &&
          conversationIdRef.current === targetConvId
        ) {
          setSlashCommandsLoading(false);
        }
      });
  }, [liveBridge]);

  const handleExtensionsUpdated = useCallback(() => {
    void refreshSettingsFromCore();
    refreshSnapshotFromCore();
  }, [refreshSettingsFromCore, refreshSnapshotFromCore]);

  useEffect(() => {
    void conversationId;
    loadSlashCommands();
  }, [conversationId, loadSlashCommands]);

  const handleCompact = useCallback(
    async (
      customInstructions?: string,
    ): Promise<CompactionResult | undefined> => {
      const targetKey = conversationKeyRef.current;
      const targetConvId = conversationIdRef.current;
      const trimmed = customInstructions?.trim() || undefined;
      const realtime = liveBridge.realtime;
      if (!realtime) {
        notify('当前核心服务暂不支持手动压缩上下文');
        return { status: 'failed', code: 'runtime-unavailable' };
      }
      if (lifecycleBusyByConvRef.current[targetKey]) {
        notify('当前会话已有压缩或翻篇操作在进行，请稍候');
        return { status: 'failed', code: 'busy' };
      }
      setConversationLifecycleBusy(targetKey, true);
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
        setConversationLifecycleBusy(targetKey, false);
      }
    },
    [liveBridge, notify, setConversationLifecycleBusy],
  );

  const handleUnmatchedSlashCommand = useCallback(
    async (token: string) => {
      const name = normalizeCommandName(token);
      if (
        slashCommandsStatusRef.current === 'loading' ||
        slashCommandsLoadingRef.current ||
        (slashCommandsStatusRef.current !== 'error' &&
          slashCommandsConversationIdRef.current !== conversationIdRef.current)
      ) {
        notify('命令目录正在加载，已为你保留输入，请稍候再试');
        return;
      }
      if (slashCommandsStatusRef.current === 'error') {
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
    [loadSlashCommands, notify],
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
    btwSeqRef.current += 1;
    btwRetryRequestRef.current = null;
    btwActiveBindingRef.current = null;
    setBtwCard(null);
  }, []);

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
    btwSeqRef.current += 1;
    btwRetryRequestRef.current = null;
    btwActiveBindingRef.current = null;
    setBtwCard(null);
  }, [conversationKey, activeSegmentId]);

  const handlePrefillSlashFromPalette = useCallback(
    (nextDraft: string) => {
      const targetKey = conversationKeyRef.current;
      show(undefined);
      openChatDrawer(null);
      const existingDraft = draftsRef.current[targetKey] ?? '';
      if (existingDraft.trim().length > 0 && existingDraft !== nextDraft) {
        setPendingDraftReplace({
          conversationKey: targetKey,
          existingDraft,
          nextDraft,
        });
        return;
      }
      setDrafts((prev) => ({ ...prev, [targetKey]: nextDraft }));
      requestComposerFocus(targetKey);
    },
    [show, openChatDrawer, requestComposerFocus],
  );

  const handleOpenBoardFromPalette = useCallback(
    (nextTab: BoardTab) => {
      navigationSeqRef.current += 1;
      setAppId(undefined);
      toggle(false);
      show(nextTab);
    },
    [show],
  );

  const handleOpenHistoryFromPalette = useCallback(() => {
    navigationSeqRef.current += 1;
    setAppId(undefined);
    toggle(false);
    setSelectedTaskId(null);
    show('tasks');
    setOpenHistorySeq(++nextOpenHistorySeqRef.current);
  }, [show]);

  const handleConsumeOpenHistory = useCallback((seq: number) => {
    setOpenHistorySeq((prev) => (prev === seq ? 0 : prev));
  }, []);

  const handleOpenSettingsFromPalette = useCallback(() => {
    navigationSeqRef.current += 1;
    setAppId(undefined);
    toggle(false);
    show('settings');
  }, [show]);

  const handleOpenUsageFromPalette = useCallback(() => {
    show(undefined);
    openChatDrawer('usage');
  }, [show, openChatDrawer]);

  const handleExecuteSlashCommand = useCallback(
    async (
      command: CliSlashCommand,
      args: string,
      options?: { readonly source?: 'composer' | 'palette' },
    ) => {
      const fromPalette = options?.source === 'palette';
      const targetKey = conversationKeyRef.current;
      const targetConvId = conversationIdRef.current;
      const targetSegmentId = activeSegmentIdRef.current;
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
        setDrafts((prev) =>
          prev[targetKey] ? prev : { ...prev, [targetKey]: value },
        );
      };

      // Only clear the composer input when the command came from the composer itself;
      // global CommandPalette executions must never wipe an unsent draft.
      if (!fromPalette) {
        setDrafts((prev) => ({ ...prev, [targetKey]: '' }));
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
        const seq = ++btwSeqRef.current;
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
          if (seq !== btwSeqRef.current) return false;
          if (conversationKeyRef.current !== targetKey) return false;
          const currentSeg = activeSegmentIdRef.current;
          if (binding.segmentId === '' && currentSeg !== '') {
            binding.segmentId = currentSeg;
          }
          return currentSeg === binding.segmentId;
        };
        await executeBtwFlow({
          cliChat,
          conversationId: targetConvId,
          question,
          requestId,
          isCurrent: isCurrentBtw,
          onUpdate: (nextCard) => {
            if (!isCurrentBtw()) return;
            setBtwCard(nextCard);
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
        const navSeqBefore = navigationSeqRef.current;
        const panelNavSeqBefore = panelNavSeqRef.current;
        const result = await cliChat.executeCommand(targetConvId, {
          commandId: command.id,
          args,
        });
        if (result.status === 'open-panel') {
          if (
            navSeqBefore !== navigationSeqRef.current ||
            panelNavSeqBefore !== panelNavSeqRef.current ||
            conversationKeyRef.current !== targetKey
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
      handleCompact,
      handlePrefillSlashFromPalette,
      handleOpenUsageFromPalette,
      handleOpenBoardFromPalette,
      handleOpenSettingsFromPalette,
      refreshSnapshotFromCore,
      loadSlashCommands,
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
      setFocusedMessageId((prev) => (prev === focusedMessageId ? null : prev));
    }, 2600);
    return () => {
      window.clearTimeout(timer);
    };
  }, [focusedMessageId, conversationKey]);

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
    if (!focusedMessageIdRef.current) {
      scrollFeedToBottom('instant');
    }
  }, [conversationKey, scrollFeedToBottom]);

  useEffect(() => {
    if (!card?.id || focusedMessageIdRef.current) return;
    scrollFeedToBottom({
      animation: 'smooth',
      preserveScrollPosition: true,
    });
  }, [card?.id, scrollFeedToBottom]);

  const enter = useCallback(
    (
      next?: MiniApp,
      options?: { readonly artifactId?: string; readonly navSeq?: number },
    ) => {
      const navSeq = options?.navSeq ?? ++navigationSeqRef.current;
      setFocusedMessageId(null);
      setAppId(next?.id);
      openChatDrawer(null);
      show(undefined);
      toggle(false);
      if (next) {
        const targetKey = toConversationKey(next.id);
        miniAppOpenChainRef.current = miniAppOpenChainRef.current
          .catch(() => undefined)
          .then(async () => {
            if (navSeq !== navigationSeqRef.current) return;
            try {
              await liveBridge.openMiniApp(
                next.id,
                options?.artifactId
                  ? { artifactId: options.artifactId }
                  : undefined,
              );
            } catch (err) {
              if (navSeq !== navigationSeqRef.current) return;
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
            setLiveShell((prev) => ({
              ...prev,
              details: { ...prev.details, [next.id]: detail },
            }));
            const detailDraft = detail.draft;
            if (
              navSeq === navigationSeqRef.current &&
              typeof detailDraft === 'string' &&
              detailDraft.length > 0
            ) {
              setDrafts((prev) =>
                prev[targetKey] ? prev : { ...prev, [targetKey]: detailDraft },
              );
            }
          })
          .catch(() => undefined);
      }
    },
    [liveBridge, openChatDrawer, show, notify],
  );

  const handleRetryMiniApp = useCallback(
    (targetAppId: string) => {
      const navSeq = ++navigationSeqRef.current;
      const activeArtifactId =
        shellRef.current.details[targetAppId]?.activeArtifact?.artifactId;
      miniAppOpenChainRef.current = miniAppOpenChainRef.current
        .catch(() => undefined)
        .then(async () => {
          if (navSeq !== navigationSeqRef.current) return;
          try {
            await liveBridge.openMiniApp(
              targetAppId,
              activeArtifactId ? { artifactId: activeArtifactId } : undefined,
            );
            if (navSeq !== navigationSeqRef.current) return;
            const list = await liveBridge.listMiniApps();
            if (navSeq !== navigationSeqRef.current) return;
            setLiveShell((prev) => ({
              ...prev,
              board: { ...prev.board, miniapps: list },
            }));
          } catch (err) {
            if (navSeq !== navigationSeqRef.current) return;
            notify(
              err instanceof Error
                ? err.message
                : '重新打开小程序失败，请稍后重试',
            );
          }
        });
    },
    [liveBridge, notify],
  );

  const handleReadTaskMessages = useCallback(
    (sessionId: string) => liveBridge.readMessages(sessionId),
    [liveBridge],
  );

  const boardMiniAppsRef = useRef(liveShell.board.miniapps);
  boardMiniAppsRef.current = liveShell.board.miniapps;

  const handleOpenArtifact = useCallback(
    async (artifactId: string, mode?: 'miniapp' | 'system' | 'link') => {
      if (!liveBridge.openArtifact) {
        notify('当前运行环境暂不支持打开成果。');
        return;
      }
      const navSeq = ++navigationSeqRef.current;
      try {
        const opened = await liveBridge.openArtifact(artifactId, mode);
        if (navSeq !== navigationSeqRef.current) return;
        if (opened.mode === 'miniapp') {
          const targetApp = boardMiniAppsRef.current.find(
            (a) => a.id === opened.appId,
          );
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
            setLiveShell((prev) => {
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
              const nextAttachment = opened.attachment;
              const prevAutoAttachmentId =
                autoArtifactAttachmentIdsRef.current[targetKey];
              autoArtifactAttachmentIdsRef.current[targetKey] =
                nextAttachment.id;
              setPendingAttachments((prev) => {
                const kept = (prev[targetKey] ?? []).filter(
                  (item) =>
                    item.id !== prevAutoAttachmentId &&
                    item.id !== nextAttachment.id,
                );
                return { ...prev, [targetKey]: [...kept, nextAttachment] };
              });
            }
            const autoDraft = opened.spaceName
              ? `请帮我基于成果「${opened.title}」（${opened.spaceName}）继续修改：`
              : `请帮我基于成果「${opened.title}」继续修改：`;
            const currentDraftSnapshot = draftsRef.current[targetKey] ?? '';
            const prevAuto = autoArtifactDraftsRef.current[targetKey];
            const shouldReplaceDraft =
              !currentDraftSnapshot ||
              (prevAuto !== undefined &&
                currentDraftSnapshot === prevAuto.text);
            if (shouldReplaceDraft) {
              autoArtifactDraftsRef.current[targetKey] = {
                artifactId: opened.artifactId,
                text: autoDraft,
              };
              setDrafts((prev) => ({ ...prev, [targetKey]: autoDraft }));
            }
            enter(targetApp, { artifactId: opened.artifactId, navSeq });
            if (!shouldReplaceDraft) {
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
        const libVerBeforeRefresh = libraryVersionRef.current;
        const tasksVerBeforeRefresh = tasksVersionRef.current;
        void liveBridge
          .listLibrary()
          .then((library) => {
            if (libraryVersionRef.current !== libVerBeforeRefresh) return;
            setLiveShell((prev) => ({
              ...prev,
              board: { ...prev.board, library },
            }));
          })
          .catch(() => undefined);
        void liveBridge
          .listTasks()
          .then((tasks) => {
            if (tasksVersionRef.current !== tasksVerBeforeRefresh) return;
            setLiveShell((prev) => ({
              ...prev,
              board: { ...prev.board, tasks },
            }));
          })
          .catch(() => undefined);
      }
    },
    [liveBridge, enter, notify],
  );

  const handleSearchHistory = useCallback(
    (q: string) => {
      void refreshHistory(q, latestHistoryRequestRef.current.options);
    },
    [refreshHistory],
  );

  const handleQueryHistory = useCallback(
    (q: string, options?: HistorySearchOptions) => {
      void refreshHistory(q, options);
    },
    [refreshHistory],
  );

  const handleJumpToHistory = useCallback(
    (
      location: HistoryLocationRef,
      _context: HistoryEntryContext,
    ): HistoryJumpOutcome => {
      const targetMsgId = extractMessageIdFromHistoryEntryId(
        location.entryId,
        location.segmentId,
      );
      if (location.source.kind === 'bunny') {
        const isActiveSegment =
          shellRef.current.bunny.segmentId === location.segmentId;
        const messagePresent = Boolean(
          targetMsgId &&
            shellRef.current.bunny.messages.some((m) => m.id === targetMsgId),
        );
        if (isActiveSegment && messagePresent && targetMsgId) {
          enter(undefined);
          setFocusedMessageId(targetMsgId);
          notify('已定位到 Bunny 当前分段中的该轮次');
          return { mode: 'jumped-active' };
        }
        return { mode: 'archived-segment' };
      }
      const targetAppId = location.source.appId;
      const targetApp = shellRef.current.board.miniapps.find(
        (a) => a.id === targetAppId,
      );
      const currentDetail = shellRef.current.details[targetAppId];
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
        setFocusedMessageId(targetMsgId);
        notify(`已定位到小程序「${targetApp.name}」当前分段中的该轮次`);
        return { mode: 'jumped-active' };
      }
      return { mode: 'archived-segment', appUnavailable: !targetApp };
    },
    [enter, notify],
  );

  const handleOpenTaskFromFeed = useCallback(
    (task: Task) => {
      setSelectedTaskId(task.id);
      show('tasks');
    },
    [show],
  );

  const handleTellBunny = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      navigationSeqRef.current += 1;
      setDrafts((prev) => {
        const current = prev.bunny?.trim();
        return { ...prev, bunny: current ? `${current}\n${trimmed}` : trimmed };
      });
      setAppId(undefined);
      show(undefined);
      toggle(false);
      requestComposerFocus('bunny');
      notify('已填入 Bunny 输入框，请确认后发送');
    },
    [show, requestComposerFocus, notify],
  );

  const handleFocusPendingCard = useCallback(() => {
    navigationSeqRef.current += 1;
    setAppId(undefined);
    toggle(false);
    show(undefined);
    window.setTimeout(() => {
      scrollFeedToBottom('smooth');
    }, 30);
  }, [show, scrollFeedToBottom]);

  const handleBackFromMiniApp = useCallback(() => {
    toggle(false);
  }, []);

  const flip = useCallback(() => {
    const currentApp = appRef.current;
    const hadMessages = messagesRef.current.length > 0;
    const action = currentApp
      ? liveBridge.turnOverMiniApp(currentApp.id, {
          pluginIds: activePluginsRef.current
            .filter((p) => p.selected)
            .map((p) => p.id),
        })
      : liveBridge.turnOver();
    void action
      .then(() => {
        const activeReq = latestHistoryRequestRef.current;
        void refreshHistory(activeReq.query, activeReq.options);
        notify(
          hadMessages ? '已归档原话和最终答复，翻到新的一页' : '已翻到新的一页',
        );
      })
      .catch((err) =>
        notify(err instanceof Error ? err.message : '翻篇失败，请稍后重试'),
      );
  }, [liveBridge, refreshHistory, notify]);

  const clearTurnOverConfirmation = useCallback((targetKey: string) => {
    setTurnOverConfirmations((prev) => {
      if (!prev[targetKey]) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
  }, []);

  const handlePrepareTurnOver = useCallback(async (): Promise<
    TurnOverConfirmation | undefined
  > => {
    const targetKey = conversationKeyRef.current;
    const targetConversationId = conversationIdRef.current;
    setTurnOverErrors((prev) => {
      if (!prev[targetKey]) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
    const realtime = liveBridge.realtime;
    if (!realtime) {
      flip();
      return undefined;
    }
    if (lifecycleBusyByConvRef.current[targetKey]) {
      return undefined;
    }
    setConversationLifecycleBusy(targetKey, true);
    try {
      const confirmation = await realtime.prepareTurnOver(targetConversationId);
      setTurnOverConfirmations((prev) => ({
        ...prev,
        [targetKey]: confirmation,
      }));
      return confirmation;
    } catch (err) {
      clearTurnOverConfirmation(targetKey);
      const message =
        err instanceof Error ? err.message : '准备翻篇失败，原有对话已保留。';
      setTurnOverErrors((prev) => ({ ...prev, [targetKey]: message }));
      notify('准备翻篇失败，已保留当前内容');
      return undefined;
    } finally {
      setConversationLifecycleBusy(targetKey, false);
    }
  }, [
    liveBridge,
    flip,
    clearTurnOverConfirmation,
    notify,
    setConversationLifecycleBusy,
  ]);

  const handleConfirmTurnOver = useCallback(
    async (
      expectedConfirmation: TurnOverConfirmation,
    ): Promise<TurnOverResult | undefined> => {
      const targetKey = conversationKeyRef.current;
      const targetAppId = appRef.current?.id;
      const targetConversationId = conversationIdRef.current;
      const hadMessages = messagesRef.current.length > 0;
      setTurnOverErrors((prev) => {
        if (!prev[targetKey]) return prev;
        const next = { ...prev };
        delete next[targetKey];
        return next;
      });

      const stored = turnOverConfirmationsRef.current[targetKey];
      const currentSegmentId = targetAppId
        ? (shellRef.current.details[targetAppId]?.segmentId ?? '')
        : shellRef.current.bunny.segmentId;
      const expiresMs = Date.parse(expectedConfirmation.expiresAt);

      clearTurnOverConfirmation(targetKey);

      if (
        !stored ||
        stored.confirmationId !== expectedConfirmation.confirmationId
      ) {
        const message = '翻篇确认已失效，请重新点击「翻篇」确认。';
        setTurnOverErrors((prev) => ({ ...prev, [targetKey]: message }));
        notify('翻篇确认已失效，请重新确认');
        return undefined;
      }
      if (expectedConfirmation.segmentId !== currentSegmentId) {
        const message = '当前页面已切换到新段，请重新点击「翻篇」确认。';
        setTurnOverErrors((prev) => ({ ...prev, [targetKey]: message }));
        notify('页面已换段，请重新确认翻篇');
        return undefined;
      }
      if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
        const message =
          '翻篇确认已过期，已为你保留当前内容，请重新点击「翻篇」确认。';
        setTurnOverErrors((prev) => ({ ...prev, [targetKey]: message }));
        notify('翻篇确认已过期，请重新确认');
        return undefined;
      }

      const realtime = liveBridge.realtime;
      if (!realtime) {
        flip();
        return undefined;
      }
      if (lifecycleBusyByConvRef.current[targetKey]) {
        return undefined;
      }
      setConversationLifecycleBusy(targetKey, true);

      try {
        const result = await realtime.turnOver(
          expectedConfirmation.conversationId,
          {
            confirmationId: expectedConfirmation.confirmationId,
          },
        );
        if (result.status === 'turned-over') {
          const activeReq = latestHistoryRequestRef.current;
          void refreshHistory(activeReq.query, activeReq.options);
          if (targetAppId) {
            void liveBridge
              .getMiniAppDetail(targetAppId)
              .then((detail) => {
                setLiveShell((prev) => ({
                  ...prev,
                  details: { ...prev.details, [targetAppId]: detail },
                }));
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
          setTurnOverErrors((prev) => ({ ...prev, [targetKey]: message }));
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
          eventBatcherRef.current?.clear();
          shellRef.current = freshSnapshot.state;
          setLiveShell(freshSnapshot.state);
          if (freshQueue) {
            applyQueueSnapshot(freshQueue, { force: true });
          }
          let verifiedSegmentId = freshSnapshot.state.bunny.segmentId;
          if (targetAppId) {
            const freshDetail = await liveBridge
              .getMiniAppDetail(targetAppId)
              .catch(() => freshSnapshot.state.details[targetAppId]);
            if (freshDetail) {
              setLiveShell((prev) => ({
                ...prev,
                details: { ...prev.details, [targetAppId]: freshDetail },
              }));
              verifiedSegmentId = freshDetail.segmentId;
            } else {
              verifiedSegmentId = '';
            }
          }

          if (
            verifiedSegmentId &&
            verifiedSegmentId !== expectedConfirmation.segmentId
          ) {
            const activeReq = latestHistoryRequestRef.current;
            void refreshHistory(activeReq.query, activeReq.options);
            notify('已核实：翻篇已完成并开启新的一页');
          } else {
            const message = '翻篇未完成，已核实原对话仍在当前页，可稍后重试。';
            setTurnOverErrors((prev) => ({ ...prev, [targetKey]: message }));
            notify('已核实：翻篇未完成，当前内容仍在');
          }
        } catch {
          const message =
            '与核心服务连接中断，暂无法确认翻篇结果，请恢复连接后核对当前页面。';
          setTurnOverErrors((prev) => ({ ...prev, [targetKey]: message }));
          notify('连接中断，暂无法确认翻篇结果');
        }
        return undefined;
      } finally {
        setConversationLifecycleBusy(targetKey, false);
      }
    },
    [
      liveBridge,
      flip,
      clearTurnOverConfirmation,
      refreshHistory,
      applyQueueSnapshot,
      notify,
      setConversationLifecycleBusy,
    ],
  );

  const send = useCallback(
    (requestedMode?: DeliveryMode) => {
      const targetKey = conversationKeyRef.current;
      const targetConversationId = conversationIdRef.current;
      const text = draftRef.current.trim();
      const sendAttachments =
        pendingAttachmentsRef.current[targetKey] ?? EMPTY_ATTACHMENTS;
      const sendFolders = pendingFoldersRef.current[targetKey] ?? EMPTY_FOLDERS;
      if (!text && sendAttachments.length === 0) {
        return;
      }

      const effectiveMode: DeliveryMode =
        requestedMode ?? (busyRef.current ? deliveryModeRef.current : 'send');
      setDrafts((prev) => ({ ...prev, [targetKey]: '' }));
      setPendingAttachments((prev) => ({ ...prev, [targetKey]: [] }));
      setPendingFolders((prev) => ({ ...prev, [targetKey]: [] }));

      const restoreOnFailure = (err: unknown) => {
        if (text) {
          setDrafts((prev) => ({
            ...prev,
            [targetKey]: prev[targetKey] ? `${text}\n${prev[targetKey]}` : text,
          }));
        }
        if (sendAttachments.length > 0) {
          setPendingAttachments((prev) => ({
            ...prev,
            [targetKey]: dedupeById(sendAttachments, prev[targetKey] ?? []),
          }));
        }
        if (sendFolders.length > 0) {
          setPendingFolders((prev) => ({
            ...prev,
            [targetKey]: dedupeById(sendFolders, prev[targetKey] ?? []),
          }));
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
              .then((queue) => applyQueueSnapshot(queue))
              .catch(() => undefined);
          } else if (result.deliveryMode === 'steer') {
            notify('已插话到当前回复');
          }
        })
        .catch(restoreOnFailure);
    },
    [liveBridge, applyQueueSnapshot, notify],
  );

  const ensureLatestQueue = useCallback(
    async (
      targetConversationId: ConversationId,
    ): Promise<ConversationQueue | undefined> => {
      const existing = queuesRef.current[targetConversationId];
      if (existing) return existing;
      const realtime = liveBridge.realtime;
      if (!realtime) return undefined;
      const fetched = await realtime.listQueue(targetConversationId);
      applyQueueSnapshot(fetched);
      return fetched;
    },
    [liveBridge, applyQueueSnapshot],
  );

  const handleEditQueued = useCallback(
    async (messageId: string, text: string): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      const targetKey = conversationKeyRef.current;
      const targetConversationId = conversationIdRef.current;
      const realtime = liveBridge.realtime;
      if (!realtime) return false;
      try {
        const current = await ensureLatestQueue(targetConversationId);
        if (!current) return false;
        const existing = current.messages.find((m) => m.id === messageId);
        if (!existing) {
          setDrafts((prev) => ({
            ...prev,
            [targetKey]: prev[targetKey]
              ? `${prev[targetKey]}\n${trimmed}`
              : trimmed,
          }));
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
        applyQueueSnapshot(updated);
        return true;
      } catch (err) {
        const fresh = await realtime
          .listQueue(targetConversationId)
          .catch(() => undefined);
        if (fresh) {
          applyQueueSnapshot(fresh);
          const latest = queuesRef.current[targetConversationId] ?? fresh;
          if (!latest.messages.some((m) => m.id === messageId)) {
            setDrafts((prev) => ({
              ...prev,
              [targetKey]: prev[targetKey]
                ? `${prev[targetKey]}\n${trimmed}`
                : trimmed,
            }));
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
    [liveBridge, ensureLatestQueue, applyQueueSnapshot, notify],
  );

  const handleReorderQueued = useCallback(
    async (messageIds: readonly string[]): Promise<void> => {
      const targetConversationId = conversationIdRef.current;
      const realtime = liveBridge.realtime;
      if (!realtime) return;
      try {
        const current = await ensureLatestQueue(targetConversationId);
        if (!current) return;
        const updated = await realtime.reorderQueuedMessages(
          targetConversationId,
          {
            expectedRevision: current.revision,
            messageIds,
          },
        );
        applyQueueSnapshot(updated);
      } catch (err) {
        void realtime
          .listQueue(targetConversationId)
          .then((fresh) => applyQueueSnapshot(fresh))
          .catch(() => undefined);
        notify(
          err instanceof Error
            ? err.message
            : '排队顺序刚发生变化，已刷新请重试',
        );
      }
    },
    [liveBridge, ensureLatestQueue, applyQueueSnapshot, notify],
  );

  const handleDeleteQueued = useCallback(
    async (messageId: string): Promise<void> => {
      const targetConversationId = conversationIdRef.current;
      const realtime = liveBridge.realtime;
      if (!realtime) return;
      try {
        const current = await ensureLatestQueue(targetConversationId);
        if (!current) return;
        const updated = await realtime.deleteQueuedMessage(
          targetConversationId,
          messageId,
          {
            expectedRevision: current.revision,
          },
        );
        applyQueueSnapshot(updated);
      } catch (err) {
        void realtime
          .listQueue(targetConversationId)
          .then((fresh) => applyQueueSnapshot(fresh))
          .catch(() => undefined);
        notify(
          err instanceof Error
            ? err.message
            : '排队列表刚发生变化，已刷新请重试',
        );
      }
    },
    [liveBridge, ensureLatestQueue, applyQueueSnapshot, notify],
  );

  const handleStopCurrent = useCallback(() => {
    if (!liveBridge.realtime) return;
    void liveBridge.realtime
      .stopCurrent(conversationIdRef.current)
      .then(() => notify('已停止当前回复'))
      .catch((err) =>
        notify(err instanceof Error ? err.message : '停止当前回复失败'),
      );
  }, [liveBridge, notify]);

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
    const targetKey = conversationKeyRef.current;
    void realtime
      .pickAttachments()
      .then((picked) => {
        if (picked.length === 0) return;
        setPendingAttachments((prev) => ({
          ...prev,
          [targetKey]: dedupeById(prev[targetKey] ?? [], picked),
        }));
        notify(`已添加附件：${picked.map((item) => item.name).join('、')}`);
      })
      .catch((err) =>
        notify(err instanceof Error ? err.message : '选择附件失败'),
      );
  }, [liveBridge, notify]);

  const handleRemoveAttachment = useCallback((attachmentId: string) => {
    const targetKey = conversationKeyRef.current;
    setPendingAttachments((prev) => ({
      ...prev,
      [targetKey]: (prev[targetKey] ?? []).filter(
        (item) => item.id !== attachmentId,
      ),
    }));
  }, []);

  const handleRemoveFolder = useCallback((folderId: string) => {
    const targetKey = conversationKeyRef.current;
    setPendingFolders((prev) => ({
      ...prev,
      [targetKey]: (prev[targetKey] ?? []).filter(
        (item) => item.id !== folderId,
      ),
    }));
  }, []);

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
        setLiveShell((prev) => {
          const detail = ensureDetail(prev, targetAppId);
          return {
            ...prev,
            details: {
              ...prev.details,
              [targetAppId]: { ...detail, plugins: nextList },
            },
          };
        });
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
        setAllowAlwaysByCardId((prev) =>
          prev[targetCardId] === opts.allowAlwaysSupported
            ? prev
            : { ...prev, [targetCardId]: opts.allowAlwaysSupported },
        );
      })
      .catch(() => {
        if (cancelled) return;
        setAllowAlwaysByCardId((prev) =>
          prev[targetCardId] === false
            ? prev
            : { ...prev, [targetCardId]: false },
        );
      });
    return () => {
      cancelled = true;
    };
  }, [liveBridge, cardId, cardKind]);

  function handleResolveCard(result: string, payload?: RequestResolution) {
    if (!card || !payload || submittingCardId === card.id) return;
    const targetCardId = card.id;
    setSubmittingCardId(targetCardId);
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
        setAnswers((prev) => ({ ...prev, [targetCardId]: result }));
        notify(result);
      })
      .catch((err) => {
        if (
          payload.kind === 'permission' &&
          payload.decision === 'allowAlways'
        ) {
          setAllowAlwaysByCardId((prev) => ({
            ...prev,
            [targetCardId]: false,
          }));
        }
        notify(err instanceof Error ? err.message : '提交回复失败');
      })
      .finally(() => {
        setSubmittingCardId((prev) =>
          prev === targetCardId ? undefined : prev,
        );
      });
  }

  async function handleChooseAndGrantFolder(): Promise<void> {
    try {
      const folder = await liveBridge.chooseFolder();
      if (!folder) return;
      if (liveBridge.cliSecurity) {
        const grants = await liveBridge.cliSecurity.grantFolder(folder, 'read');
        setLiveShell((prev) => {
          const updatedSettings = {
            ...prev.settings,
            files: { ...prev.settings.files, folders: grants },
          };
          shellRef.current = { ...prev, settings: updatedSettings };
          return { ...prev, settings: updatedSettings };
        });
      } else {
        const updated = await liveBridge.updateSettings({
          kind: 'grant-folder',
          folder,
          access: 'read',
        });
        shellRef.current = { ...shellRef.current, settings: updated };
        setLiveShell((prev) => ({ ...prev, settings: updated }));
      }
      refreshSegmentProjectIdsFromCore();
      notify(`已授权文件夹：@${folder.name}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '授权文件夹失败');
    }
  }

  async function handleUpdateAuthorizedFolderAccess(
    folder: FolderRef,
    access: 'read' | 'read-write',
  ): Promise<boolean> {
    try {
      if (liveBridge.cliSecurity) {
        const grants = await liveBridge.cliSecurity.grantFolder(folder, access);
        setLiveShell((prev) => {
          const updatedSettings = {
            ...prev.settings,
            files: { ...prev.settings.files, folders: grants },
          };
          shellRef.current = { ...prev, settings: updatedSettings };
          return { ...prev, settings: updatedSettings };
        });
      } else {
        const updated = await liveBridge.updateSettings({
          kind: 'grant-folder',
          folder,
          access,
        });
        shellRef.current = { ...shellRef.current, settings: updated };
        setLiveShell((prev) => ({ ...prev, settings: updated }));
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
  }

  async function handleRevokeAuthorizedFolder(folderId: string): Promise<void> {
    try {
      if (liveBridge.cliSecurity) {
        const grants = await liveBridge.cliSecurity.revokeFolder(folderId);
        setLiveShell((prev) => {
          const updatedSettings = {
            ...prev.settings,
            files: { ...prev.settings.files, folders: grants },
          };
          shellRef.current = { ...prev, settings: updatedSettings };
          return { ...prev, settings: updatedSettings };
        });
      } else {
        const updated = await liveBridge.updateSettings({
          kind: 'revoke-folder',
          folderId,
        });
        shellRef.current = { ...shellRef.current, settings: updated };
        setLiveShell((prev) => ({ ...prev, settings: updated }));
      }
      setPendingFolders((prev) => {
        let changed = false;
        const next: Record<string, readonly FolderRef[]> = {};
        for (const [key, list] of Object.entries(prev)) {
          const filtered = list.filter((f) => f.id !== folderId);
          if (filtered.length !== list.length) changed = true;
          next[key] = filtered;
        }
        return changed ? next : prev;
      });
      refreshSegmentProjectIdsFromCore();
      notify('已撤销文件夹授权');
    } catch (err) {
      notify(err instanceof Error ? err.message : '撤销文件夹授权失败');
    }
  }

  async function handleSettingsChange(
    change: SettingsChange,
  ): Promise<boolean> {
    const writeSeq = ++settingsWriteSeqRef.current;
    settingsReadSeqRef.current += 1;
    inFlightSettingsWritesRef.current += 1;
    try {
      const updated = await liveBridge.updateSettings(change);
      if (writeSeq === settingsWriteSeqRef.current) {
        settingsReadSeqRef.current += 1;
        shellRef.current = { ...shellRef.current, settings: updated };
        setLiveShell((prev) => ({ ...prev, settings: updated }));
      } else {
        settingsNeedsReconcileRef.current = true;
      }
      if (change.kind === 'revoke-folder') {
        setPendingFolders((prev) => {
          let changed = false;
          const next: Record<string, readonly FolderRef[]> = {};
          for (const [key, list] of Object.entries(prev)) {
            const filtered = list.filter((f) => f.id !== change.folderId);
            if (filtered.length !== list.length) changed = true;
            next[key] = filtered;
          }
          return changed ? next : prev;
        });
      }
      return true;
    } catch (err) {
      settingsNeedsReconcileRef.current = true;
      notify(err instanceof Error ? err.message : '保存设置失败');
      return false;
    } finally {
      inFlightSettingsWritesRef.current = Math.max(
        0,
        inFlightSettingsWritesRef.current - 1,
      );
      if (
        settingsNeedsReconcileRef.current &&
        inFlightSettingsWritesRef.current === 0
      ) {
        settingsNeedsReconcileRef.current = false;
        // Reconcile authoritative state once overlapping or failed writes settle.
        void refreshSettingsFromCore();
      }
    }
  }

  const handleDropFiles = useCallback(
    (files: readonly File[]) => {
      if ((!shellHost && !liveBridge.realtime) || files.length === 0) return;
      const targetKey = conversationKeyRef.current;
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
              shellRef.current.settings.files.folders.map(
                (entry) => entry.folder.id,
              ),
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
                shellRef.current = { ...shellRef.current, settings: updated };
                setLiveShell((prev) => ({ ...prev, settings: updated }));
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
            setPendingFolders((prev) => ({
              ...prev,
              [targetKey]: dedupeById(prev[targetKey] ?? [], authorizedFolders),
            }));
          }
          const droppedAttachments = attachmentOutcome.items;
          if (droppedAttachments.length > 0) {
            setPendingAttachments((prev) => ({
              ...prev,
              [targetKey]: dedupeById(
                prev[targetKey] ?? [],
                droppedAttachments,
              ),
            }));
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
    [liveBridge, shellHost, notify],
  );

  const handleDraftChange = useCallback((value: string) => {
    const targetKey = conversationKeyRef.current;
    setDrafts((prev) => ({ ...prev, [targetKey]: value }));
  }, []);

  const handleDeliveryModeChange = useCallback((mode: 'steer' | 'enqueue') => {
    const targetKey = conversationKeyRef.current;
    setDeliveryModes((prev) => ({ ...prev, [targetKey]: mode }));
  }, []);

  const handleCancelTurnOver = useCallback(() => {
    clearTurnOverConfirmation(conversationKeyRef.current);
  }, [clearTurnOverConfirmation]);

  const handleDismissTurnOverError = useCallback(() => {
    const targetKey = conversationKeyRef.current;
    setTurnOverErrors((prev) => {
      if (!prev[targetKey]) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
  }, []);

  const handleUnmatchedSlashCommandProp = useCallback(
    (token: string) => {
      void handleUnmatchedSlashCommand(token);
    },
    [handleUnmatchedSlashCommand],
  );

  const handleCloseSettings = useCallback(() => {
    show(undefined);
  }, [show]);

  const handleCloseChatDrawer = useCallback(() => {
    openChatDrawer(null);
  }, [openChatDrawer]);

  const handleNavigateChatFromPalette = useCallback(() => {
    enter(undefined);
    openChatDrawer(null);
    requestComposerFocus('bunny');
  }, [enter, openChatDrawer, requestComposerFocus]);

  const handleSettingsChangeRef = useRef(handleSettingsChange);
  handleSettingsChangeRef.current = handleSettingsChange;

  const handleUpdatePreferences = useCallback(
    (
      patch: Partial<Pick<SettingsData['preferences'], 'theme' | 'keepInTray'>>,
    ): Promise<boolean> => {
      const next = preferencesWriteChainRef.current
        .catch(() => false)
        .then(async () => {
          const latestPrefs = shellRef.current.settings.preferences;
          // Explicitly send ONLY the writable `theme` and `keepInTray` fields
          // so Core never receives read-only `telemetry` or `history` keys.
          return handleSettingsChangeRef.current({
            kind: 'preferences',
            preferences: {
              theme: patch.theme ?? latestPrefs.theme,
              keepInTray: patch.keepInTray ?? latestPrefs.keepInTray,
            },
          });
        });
      preferencesWriteChainRef.current = next;
      return next;
    },
    [],
  );

  useEffect(() => {
    setPendingDraftReplace((prev) =>
      prev && prev.conversationKey !== conversationKey ? null : prev,
    );
  }, [conversationKey]);

  const handleChangeThemeFromPalette = useCallback(
    (nextTheme: SettingsData['preferences']['theme']) => {
      void handleUpdatePreferences({ theme: nextTheme });
    },
    [handleUpdatePreferences],
  );

  const handleTriggerTurnOverFromPalette = useCallback(() => {
    show(undefined);
    openChatDrawer(null);
    setTurnOverTriggerSeq((seq) => seq + 1);
  }, [show, openChatDrawer]);

  const handleOpenMiniAppFromSettings = useCallback(
    (pluginId: string) => {
      const navSeq = ++navigationSeqRef.current;
      const matched = shellRef.current.board.miniapps.find(
        (a) => a.id === pluginId,
      );
      if (matched) {
        enter(matched, { navSeq });
        return;
      }
      void liveBridge
        .listMiniApps()
        .then((list) => {
          setLiveShell((prev) => ({
            ...prev,
            board: { ...prev.board, miniapps: list },
          }));
          if (navSeq !== navigationSeqRef.current) return;
          const fresh = list.find((a) => a.id === pluginId);
          if (fresh) enter(fresh, { navSeq });
          else notify('该插件对应的小程序尚未就绪，请稍后刷新重试');
        })
        .catch(() => notify('打开小程序失败，请稍后重试'));
    },
    [liveBridge, enter, notify],
  );

  return (
    <PortalContainerProvider
      container={portalLayerEl}
      isDeskMode={isDeskLayout}
    >
      <TooltipProvider delayDuration={300}>
        <main
          data-theme={activeTheme}
          className={`${isDeskLayout ? 'desk' : panel || chatDrawer ? 'expanded' : ''} ${preview ? 'peek' : ''}`}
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
                          aria-pressed={panel === 'swarm'}
                          onClick={() =>
                            panel === 'swarm'
                              ? show(undefined)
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
                            setCommandPaletteOpen(true);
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
                    onClick={() => toggle(true)}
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
                            setCommandPaletteOpen(true);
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
                          aria-pressed={panel === 'swarm'}
                          onClick={() =>
                            panel === 'swarm'
                              ? show(undefined)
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
                          aria-pressed={panel === 'miniapps'}
                          onClick={() => show('miniapps')}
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
                          aria-pressed={panel === 'settings'}
                          onClick={() => show('settings')}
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
                  onClick={() => setReconnectSeq((seq) => seq + 1)}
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
                      markHandled((previous) => [...previous, targetNoticeId]);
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
              inputFocusSeq={
                composerFocusReq?.conversationKey === conversationKey
                  ? composerFocusReq.seq
                  : 0
              }
              onConsumeInputFocus={handleConsumeComposerFocus}
              turnOverTriggerSeq={turnOverTriggerSeq}
              lifecycleBusyExternal={Boolean(
                lifecycleBusyByConv[conversationKey],
              )}
            />
          </section>

          {panel === 'swarm' ? (
            <SwarmPanel
              bridge={liveBridge}
              swarms={swarmSummaries}
              initialSwarmId={swarmViewTarget.swarmId}
              initialTab={swarmViewTarget.tab}
              navSeq={swarmViewTarget.seq}
              subscribeSwarmEvents={subscribeSwarmEvents}
              liveOccupancy={liveWorkerOccupancy}
              providers={liveShell.settings.models.providers}
              onSwarmsUpdated={handleSwarmSummariesMutation}
              onRefreshSwarmList={handlePanelRefreshSwarmList}
              onClose={handleCloseSwarmPanel}
              onNotify={notify}
            />
          ) : chatDrawer ? (
            <CliChatDrawer
              tab={chatDrawer}
              onClose={handleCloseChatDrawer}
              conversationId={conversationId}
              cliChat={liveBridge.cliChat}
              onNotify={notify}
            />
          ) : app ? (
            <MiniAppSurface
              app={app}
              back={handleBackFromMiniApp}
              onRetryOpen={handleRetryMiniApp}
              onTellBunny={handleTellBunny}
              board={liveShell.board}
              activeArtifact={appDetail?.activeArtifact}
            />
          ) : (
            panel &&
            panel !== 'settings' && (
              <Board
                tab={panel}
                show={show}
                enter={enter}
                history={history}
                historyPage={hasQueryHistory ? historyPage : undefined}
                historyLoadingMore={historyLoadingMore}
                historyQueryPending={historyQueryPending}
                historyError={historyError}
                activeProjectId={activeProjectId}
                projectLabelsById={projectLabelsById}
                board={liveShell.board}
                pendingCards={pending}
                selectedTaskId={selectedTaskId}
                onSelectTask={setSelectedTaskId}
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
                cliBridges={liveBridge.cliBridges}
                onStopTask={hasRealtime ? handleStopTask : undefined}
                onFocusPendingCard={handleFocusPendingCard}
                onTellBunny={handleTellBunny}
                openHistorySeq={openHistorySeq}
                onConsumeOpenHistory={handleConsumeOpenHistory}
              />
            )
          )}

          {panel === 'settings' && (
            <Settings
              visible
              close={handleCloseSettings}
              theme={activeTheme}
              settings={liveShell.settings}
              onChange={handleSettingsChange}
              onUpdatePreferences={handleUpdatePreferences}
              cliAccount={liveBridge.cliAccount}
              cliSecurity={liveBridge.cliSecurity}
              cliExtensions={liveBridge.cliExtensions}
              cliBridges={liveBridge.cliBridges}
              workersBridge={liveBridge}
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
            open={commandPaletteOpen}
            onOpenChange={setCommandPaletteOpen}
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
            lifecycleBusy={Boolean(lifecycleBusyByConv[conversationKey])}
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
            onCompact={hasRealtime ? () => void handleCompact() : undefined}
            onTurnOver={handleTriggerTurnOverFromPalette}
            onChooseAndGrantFolder={() => void handleChooseAndGrantFolder()}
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
                setPendingDraftReplace(null);
                if (targetKey && targetKey === conversationKeyRef.current) {
                  requestComposerFocus(targetKey);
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
              if (targetKey !== conversationKeyRef.current) {
                setPendingDraftReplace(null);
                return;
              }
              const currentDraft = draftsRef.current[targetKey] ?? '';
              if (
                currentDraft !== existingDraft &&
                currentDraft.trim().length > 0 &&
                currentDraft !== nextDraft
              ) {
                setPendingDraftReplace({
                  conversationKey: targetKey,
                  existingDraft: currentDraft,
                  nextDraft,
                });
                notify('草稿内容已变化，请再次核对后再决定是否替换');
                return false;
              }
              setDrafts((prev) => ({ ...prev, [targetKey]: nextDraft }));
              setPendingDraftReplace(null);
              requestComposerFocus(targetKey);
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
  if (!liveBridge) return <BridgeUnavailableView />;
  return (
    <MotionRoot>
      <LiveApp liveBridge={liveBridge} />
    </MotionRoot>
  );
}

const rootEl =
  typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
