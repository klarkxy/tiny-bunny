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
  CoreEvent,
  DeliveryMode,
  DetailState,
  FolderRef,
  HistoryEntry,
  MiniApp,
  PluginSelection,
  QueuedMessage,
  SettingsChange,
  Settings as SettingsData,
  ShellState,
  Task,
  TurnOverConfirmation,
  TurnOverResult,
} from '@tiny-bunny/shared-contract';
import {
  ArrowLeft,
  Blocks,
  LayoutGrid,
  PanelRight,
  Rabbit,
  RefreshCw,
  Settings2,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Composer, Feed, Request, type RequestResolution } from './Chat';
import { CliChatDrawer, type CliChatDrawerTab } from './CliChatPanels';
import { Board, MiniAppSurface, Settings } from './Panels';
import { normalizeCommandName } from './SlashMenu';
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

const bridge: BunnyBridge | undefined =
  typeof window !== 'undefined' ? window.tinyBunny : undefined;
const shellHost: BunnyShellHost | undefined =
  typeof window !== 'undefined' ? window.tinyBunnyShell : undefined;

const IDLE_STATUS: AgentStatus = { state: 'idle', label: '我在' };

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

function upsertById<T extends { id: string }>(
  list: readonly T[],
  item: T,
  position: 'start' | 'end' = 'end',
): readonly T[] {
  const index = list.findIndex((entry) => entry.id === item.id);
  if (index >= 0) {
    const copy = [...list];
    copy[index] = item;
    return copy;
  }
  return position === 'start' ? [item, ...list] : [...list, item];
}

function ensureDetail(state: ShellState, appId: string): DetailState {
  const existing = state.details[appId];
  if (existing) return existing;
  const app = state.board.miniapps.find((item) => item.id === appId);
  return {
    source: { kind: 'miniapp', appId },
    sessionId: `${appId}-chat`,
    segmentId: `${appId}-1`,
    status: IDLE_STATUS,
    messages: [],
    plugins: app
      ? [
          {
            id: app.id,
            name: app.name,
            own: true,
            active: true,
            selected: true,
          },
        ]
      : [],
  };
}

function applyMessageDelta(
  messages: readonly ChatMessage[],
  messageId: string,
  text: string,
  at: string,
): readonly ChatMessage[] {
  const index = messages.findIndex((m) => m.id === messageId);
  if (index >= 0) {
    const existing = messages[index];
    if (existing?.kind === 'assistant') {
      const copy = [...messages];
      copy[index] = {
        ...existing,
        phase: 'streaming',
        text: existing.text + text,
      };
      return copy;
    }
    return messages;
  }
  return [
    ...messages,
    {
      id: messageId,
      kind: 'assistant',
      phase: 'streaming',
      text,
      artifacts: [],
      at,
    },
  ];
}

function applyCoreEvent(state: ShellState, event: CoreEvent): ShellState {
  switch (event.type) {
    case 'message.delta': {
      if (event.source.kind === 'bunny') {
        if (event.segmentId !== state.bunny.segmentId) return state;
        return {
          ...state,
          bunny: {
            ...state.bunny,
            messages: applyMessageDelta(
              state.bunny.messages,
              event.messageId,
              event.text,
              event.at,
            ),
          },
        };
      }
      const existing = state.details[event.source.appId];
      if (existing && event.segmentId !== existing.segmentId) return state;
      const detail = existing ?? ensureDetail(state, event.source.appId);
      return {
        ...state,
        details: {
          ...state.details,
          [event.source.appId]: {
            ...detail,
            segmentId: event.segmentId,
            messages: applyMessageDelta(
              detail.messages,
              event.messageId,
              event.text,
              event.at,
            ),
          },
        },
      };
    }
    case 'message.upsert': {
      if (event.source.kind === 'bunny') {
        if (event.segmentId !== state.bunny.segmentId) return state;
        return {
          ...state,
          bunny: {
            ...state.bunny,
            messages: upsertById(state.bunny.messages, event.message),
          },
        };
      }
      if (event.source.kind === 'miniapp') {
        const existing = state.details[event.source.appId];
        if (existing && event.segmentId !== existing.segmentId) return state;
        const detail = existing ?? ensureDetail(state, event.source.appId);
        return {
          ...state,
          details: {
            ...state.details,
            [event.source.appId]: {
              ...detail,
              segmentId: event.segmentId,
              messages: upsertById(detail.messages, event.message),
            },
          },
        };
      }
      return state;
    }
    case 'status.changed': {
      if (event.source.kind === 'bunny') {
        return { ...state, bunny: { ...state.bunny, status: event.status } };
      }
      const detail = ensureDetail(state, event.source.appId);
      return {
        ...state,
        details: {
          ...state.details,
          [event.source.appId]: { ...detail, status: event.status },
        },
      };
    }
    case 'segment.changed': {
      if (event.source.kind === 'bunny') {
        return {
          ...state,
          bunny: { ...state.bunny, segmentId: event.segmentId, messages: [] },
        };
      }
      const detail = ensureDetail(state, event.source.appId);
      return {
        ...state,
        details: {
          ...state.details,
          [event.source.appId]: {
            ...detail,
            segmentId: event.segmentId,
            messages: [],
            plugins: detail.plugins.map((p) => ({ ...p, active: p.selected })),
          },
        },
      };
    }
    case 'task.changed':
      return {
        ...state,
        board: {
          ...state.board,
          tasks: upsertById(state.board.tasks, event.task, 'start'),
        },
      };
    case 'library.added':
      return {
        ...state,
        board: {
          ...state.board,
          library: upsertById(state.board.library, event.item, 'start'),
        },
      };
    case 'card.changed':
      return { ...state, cards: upsertById(state.cards, event.card) };
    case 'miniapp.changed':
      return {
        ...state,
        board: {
          ...state.board,
          miniapps: upsertById(state.board.miniapps, event.app),
        },
      };
    case 'composer.draft.appended':
      return state;
    case 'notice.changed':
      return {
        ...state,
        notices: upsertById(state.notices, event.notice, 'start'),
      };
    case 'notice.read':
      return {
        ...state,
        notices: state.notices.filter((n) => n.id !== event.noticeId),
      };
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

function LiveApp({ liveBridge }: { readonly liveBridge: BunnyBridge }) {
  const [liveShell, setLiveShell] = useState<ShellState>(emptyLiveShell);
  const [coreDisconnected, setCoreDisconnected] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [appId, setAppId] = useState<string>();
  const [panel, setPanel] = useState<BoardTab | 'settings'>();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [chatDrawer, setChatDrawer] = useState<CliChatDrawerTab | null>(null);
  const [slashCommands, setSlashCommands] = useState<
    readonly CliSlashCommand[]
  >([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [slashCommandsStatus, setSlashCommandsStatus] = useState<
    'loading' | 'ready' | 'error'
  >('loading');
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);
  const slashLoadSeqRef = useRef(0);

  const show = useCallback((next?: BoardTab | 'settings') => {
    setPanel(next);
    if (next) setChatDrawer(null);
    if (next !== 'tasks') setSelectedTaskId(null);
  }, []);

  const openChatDrawer = useCallback((next: CliChatDrawerTab | null) => {
    setChatDrawer(next);
    if (next) setPanel(undefined);
  }, []);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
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
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [toast, notify] = useState('');
  const [preview, toggle] = useState(false);
  const [handled, markHandled] = useState<string[]>([]);
  const [submittingCardId, setSubmittingCardId] = useState<string>();
  const [allowAlwaysByCardId, setAllowAlwaysByCardId] = useState<
    Record<string, boolean>
  >({});
  const feed = useRef<HTMLDivElement>(null);
  const shellRef = useRef<ShellState>(liveShell);
  const queuesRef = useRef<Record<string, ConversationQueue>>(queues);
  const turnOverConfirmationsRef = useRef<Record<string, TurnOverConfirmation>>(
    turnOverConfirmations,
  );
  const historySearchSeq = useRef(0);
  shellRef.current = liveShell;
  queuesRef.current = queues;
  turnOverConfirmationsRef.current = turnOverConfirmations;

  const hasRealtime = Boolean(liveBridge.realtime);
  const activeTheme = liveShell.settings.preferences.theme;
  const app = appId
    ? liveShell.board.miniapps.find((a) => a.id === appId)
    : undefined;
  const conversationKey = toConversationKey(app?.id);
  const conversationId: ConversationId = app
    ? (liveShell.details[app.id]?.conversationId ?? conversationKey)
    : (liveShell.bunny.conversationId ?? 'bunny');
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const activeSegmentId = app
    ? (liveShell.details[app.id]?.segmentId ?? '')
    : liveShell.bunny.segmentId;
  const draft = drafts[conversationKey] ?? '';
  const attachments = pendingAttachments[conversationKey] ?? [];
  const folders = pendingFolders[conversationKey] ?? [];
  const deliveryMode: 'steer' | 'enqueue' =
    deliveryModes[conversationKey] ?? 'enqueue';
  const activeQueue = queues[conversationId];
  const queueMessages: readonly QueuedMessage[] = activeQueue?.messages ?? [];
  const turnOverError = turnOverErrors[conversationKey];
  const pendingTurnOver = turnOverConfirmations[conversationKey];

  const messages: readonly ChatMessage[] = app
    ? (liveShell.details[app.id]?.messages ?? [])
    : liveShell.bunny.messages;

  const activePlugins: readonly PluginSelection[] = app
    ? (liveShell.details[app.id]?.plugins ?? [
        { ...app, own: true, active: true, selected: true },
      ])
    : [];

  const pending = liveShell.cards.filter(
    (c) => c.state === 'pending' && !answers[c.id],
  );
  const card = pending.find((c) =>
    c.source.kind !== 'miniapp' ? !app : !app || c.source.appId === app.id,
  );
  const status = app
    ? (liveShell.details[app.id]?.status ?? IDLE_STATUS)
    : liveShell.bunny.status;
  const busy = status.state === 'working' || status.state === 'waiting';
  const runningTasks = liveShell.board.tasks.filter(
    (t) =>
      t.state === 'running' || t.state === 'queued' || t.state === 'waiting',
  );
  const boardOpen = !!panel && panel !== 'settings';
  const notice = liveShell.notices.find(
    (n) =>
      !handled.includes(n.id) &&
      (n.target.kind !== 'request' || !answers[n.target.requestId]),
  );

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

  const refreshSettingsFromCore = useCallback(() => {
    void liveBridge
      .getSettings()
      .then((updated) => {
        shellRef.current = { ...shellRef.current, settings: updated };
        setLiveShell((prev) => ({ ...prev, settings: updated }));
      })
      .catch(() => undefined);
  }, [liveBridge]);

  const refreshHistory = useCallback(
    async (query = '') => {
      const seq = ++historySearchSeq.current;
      try {
        const items = await liveBridge.searchHistory(query);
        if (seq === historySearchSeq.current) {
          setHistory(projectHistory(items, shellRef.current));
        }
      } catch {
        // Keep previous history list when Core is offline.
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

    const connect = async () => {
      try {
        const snapshot = await liveBridge.getSnapshot();
        if (cancelled) return;
        setCoreDisconnected(false);
        shellRef.current = snapshot.state;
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
        void refreshHistory('');

        unsubscribe = liveBridge.subscribe(
          { afterCursor: snapshot.cursor },
          (event) => {
            if (cancelled) return;
            setLiveShell((prev) => applyCoreEvent(prev, event));
            if (event.type === 'composer.draft.appended') {
              const draftKey = toMiniAppDraftKey(event.conversationId);
              setDrafts((prev) => {
                const current = prev[draftKey] ?? '';
                return { ...prev, [draftKey]: current + event.text };
              });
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
              void refreshHistory('');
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
      unsubscribe?.();
    };
  }, [liveBridge, refreshHistory, reconnectSeq]);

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
  useEffect(() => {
    const mode: LayoutMode = app
      ? 'desk'
      : panel || chatDrawer
        ? 'expanded'
        : 'narrow';
    shellHost?.setLayoutMode(mode);
  }, [app, panel, chatDrawer]);

  const refreshSnapshotFromCore = useCallback(() => {
    void liveBridge
      .getSnapshot()
      .then((snap) => {
        shellRef.current = snap.state;
        setLiveShell(snap.state);
      })
      .catch(() => undefined);
  }, [liveBridge]);

  const loadSlashCommands = useCallback(() => {
    const cliChat = liveBridge.cliChat;
    if (!cliChat) {
      setSlashCommands([]);
      setSlashCommandsStatus('ready');
      return;
    }
    const targetConvId = conversationIdRef.current;
    const seq = ++slashLoadSeqRef.current;
    setSlashCommandsLoading(true);
    setSlashCommandsStatus((prev) => (prev === 'ready' ? 'ready' : 'loading'));
    void cliChat
      .listCommands(targetConvId)
      .then((list) => {
        if (
          seq !== slashLoadSeqRef.current ||
          conversationIdRef.current !== targetConvId
        )
          return;
        setSlashCommands(list);
        setSlashCommandsStatus('ready');
      })
      .catch(() => {
        if (
          seq !== slashLoadSeqRef.current ||
          conversationIdRef.current !== targetConvId
        )
          return;
        setSlashCommandsStatus((prev) =>
          prev === 'ready' ? 'ready' : 'error',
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
    refreshSettingsFromCore();
    refreshSnapshotFromCore();
  }, [refreshSettingsFromCore, refreshSnapshotFromCore]);

  useEffect(() => {
    void conversationId;
    loadSlashCommands();
  }, [conversationId, loadSlashCommands]);

  async function handleUnmatchedSlashCommand(token: string) {
    const name = normalizeCommandName(token);
    if (slashCommandsStatus === 'loading' || slashCommandsLoading) {
      notify('命令目录正在加载，已为你保留输入，请稍候再试');
      return;
    }
    if (slashCommandsStatus === 'error') {
      loadSlashCommands();
      notify('命令目录暂未就绪，正在重试加载，已为你保留输入');
      return;
    }
    notify(
      name
        ? `未找到可用命令 /${name}，输入 / 查看支持的命令`
        : '请输入有效的快捷命令',
    );
  }

  async function handleExecuteSlashCommand(
    command: CliSlashCommand,
    args: string,
  ) {
    const targetKey = conversationKey;
    const targetConvId = conversationId;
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
      setDrafts((prev) =>
        prev[targetKey] ? prev : { ...prev, [targetKey]: value },
      );
    };

    // Clear composer input once accepted; restore if execution fails or command becomes unavailable.
    setDrafts((prev) => ({ ...prev, [targetKey]: '' }));

    if (name === 'compact') {
      const compactResult = await handleCompact(args || undefined);
      if (compactResult?.status === 'failed') {
        restoreDraftIfEmpty();
      }
      return;
    }

    try {
      const result = await cliChat.executeCommand(targetConvId, {
        commandId: command.id,
        args,
      });
      if (result.status === 'open-panel') {
        if (result.panel === 'usage') openChatDrawer('usage');
        else if (result.panel === 'tasks')
          show(name === 'library' ? 'library' : 'tasks');
        else show('settings');
      } else if (result.status === 'handled') {
        refreshSnapshotFromCore();
        notify(`已执行 /${name}`);
      } else if (result.reason === 'invalid-arguments') {
        restoreDraftIfEmpty(`/${name} ${args}`.trimEnd() + ' ');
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
  }

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => notify(''), 2300);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    void conversationKey;
    void messages;
    void card?.id;
    feed.current?.scrollTo(0, feed.current.scrollHeight);
  }, [conversationKey, messages, card?.id]);

  function enter(next?: MiniApp) {
    setAppId(next?.id);
    show(undefined);
    toggle(false);
    if (next) {
      const targetKey = toConversationKey(next.id);
      void liveBridge.openMiniApp(next.id).catch((err) => {
        notify(
          err instanceof Error ? err.message : `打开小程序「${next.name}」失败`,
        );
      });
      void liveBridge
        .getMiniAppDetail(next.id)
        .then((detail) => {
          setLiveShell((prev) => ({
            ...prev,
            details: { ...prev.details, [next.id]: detail },
          }));
          const restoredDraft = detail.draft;
          if (typeof restoredDraft === 'string' && restoredDraft.length > 0) {
            setDrafts((prev) =>
              prev[targetKey] ? prev : { ...prev, [targetKey]: restoredDraft },
            );
          }
        })
        .catch(() => undefined);
    }
  }

  function handleRetryMiniApp(targetAppId: string) {
    void liveBridge
      .openMiniApp(targetAppId)
      .then(() => liveBridge.listMiniApps())
      .then((list) => {
        setLiveShell((prev) => ({
          ...prev,
          board: { ...prev.board, miniapps: list },
        }));
      })
      .catch((err) => {
        notify(
          err instanceof Error ? err.message : '重新打开小程序失败，请稍后重试',
        );
      });
  }

  const handleReadTaskMessages = useCallback(
    (sessionId: string) => liveBridge.readMessages(sessionId),
    [liveBridge],
  );

  const handleSearchHistory = useCallback(
    (q: string) => {
      void refreshHistory(q);
    },
    [refreshHistory],
  );

  const handleOpenTaskFromFeed = useCallback(
    (task: Task) => {
      setSelectedTaskId(task.id);
      show('tasks');
    },
    [show],
  );

  function handleTellBunny(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    setDrafts((prev) => {
      const current = prev.bunny?.trim();
      return { ...prev, bunny: current ? `${current}\n${trimmed}` : trimmed };
    });
    setAppId(undefined);
    toggle(false);
    setComposerFocusSeq((seq) => seq + 1);
    notify('已填入 Bunny 输入框，请确认后发送');
  }

  function handleFocusPendingCard() {
    setAppId(undefined);
    toggle(false);
    show(undefined);
    window.setTimeout(() => {
      feed.current?.scrollTo(0, feed.current.scrollHeight);
    }, 30);
  }

  function flip() {
    const action = app
      ? liveBridge.turnOverMiniApp(app.id, {
          pluginIds: activePlugins.filter((p) => p.selected).map((p) => p.id),
        })
      : liveBridge.turnOver();
    void action
      .then(() => {
        void refreshHistory('');
        notify(
          messages.length
            ? '已归档原话和最终答复，翻到新的一页'
            : '已翻到新的一页',
        );
      })
      .catch((err) =>
        notify(err instanceof Error ? err.message : '翻篇失败，请稍后重试'),
      );
  }

  function clearTurnOverConfirmation(targetKey: string) {
    setTurnOverConfirmations((prev) => {
      if (!prev[targetKey]) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
  }

  async function handlePrepareTurnOver(): Promise<
    TurnOverConfirmation | undefined
  > {
    const targetKey = conversationKey;
    const targetConversationId = conversationId;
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
    }
  }

  async function handleConfirmTurnOver(
    expectedConfirmation: TurnOverConfirmation,
  ): Promise<TurnOverResult | undefined> {
    const targetKey = conversationKey;
    const targetAppId = app?.id;
    const targetConversationId = conversationId;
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

    try {
      const result = await realtime.turnOver(
        expectedConfirmation.conversationId,
        {
          confirmationId: expectedConfirmation.confirmationId,
        },
      );
      if (result.status === 'turned-over') {
        void refreshHistory('');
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
          messages.length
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
          void refreshHistory('');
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
    }
  }

  async function handleCompact(
    customInstructions?: string,
  ): Promise<CompactionResult | undefined> {
    const trimmed = customInstructions?.trim() || undefined;
    const realtime = liveBridge.realtime;
    if (!realtime) {
      notify('当前核心服务暂不支持手动压缩上下文');
      return { status: 'failed', code: 'runtime-unavailable' };
    }
    try {
      const result = await realtime.compactConversation(
        conversationId,
        trimmed,
      );
      notify(formatCompactionResult(result));
      return result;
    } catch (err) {
      notify(
        err instanceof Error ? err.message : '压缩上下文失败，原对话已保留',
      );
      return { status: 'failed', code: 'compaction-failed' };
    }
  }

  function send(requestedMode?: DeliveryMode) {
    const text = draft.trim();
    const sendAttachments = pendingAttachments[conversationKey] ?? [];
    const sendFolders = pendingFolders[conversationKey] ?? [];
    if (!liveBridge.realtime) {
      if (!text) return;
    } else if (!text && sendAttachments.length === 0) {
      return;
    }

    const effectiveMode: DeliveryMode =
      requestedMode ?? (busy ? deliveryMode : 'send');
    const targetKey = conversationKey;
    const targetConversationId = conversationId;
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

    if (liveBridge.realtime) {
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
      return;
    }

    const legacyAttachments = sendAttachments.map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind === 'image' ? ('image' as const) : ('file' as const),
    }));
    const payload = {
      text,
      attachments: legacyAttachments,
      folders: sendFolders,
    };
    const call = app
      ? liveBridge.chatMiniApp(app.id, payload)
      : liveBridge.wish(payload);
    void call.catch(restoreOnFailure);
  }

  async function ensureLatestQueue(
    targetConversationId: ConversationId,
  ): Promise<ConversationQueue | undefined> {
    const existing = queuesRef.current[targetConversationId];
    if (existing) return existing;
    const realtime = liveBridge.realtime;
    if (!realtime) return undefined;
    const fetched = await realtime.listQueue(targetConversationId);
    applyQueueSnapshot(fetched);
    return fetched;
  }

  async function handleEditQueued(
    messageId: string,
    text: string,
  ): Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const targetKey = conversationKey;
    const targetConversationId = conversationId;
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
      notify(err instanceof Error ? err.message : '保存失败，请直接重试或修改');
      return false;
    }
  }

  async function handleReorderQueued(
    messageIds: readonly string[],
  ): Promise<void> {
    const targetConversationId = conversationId;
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
        err instanceof Error ? err.message : '排队顺序刚发生变化，已刷新请重试',
      );
    }
  }

  async function handleDeleteQueued(messageId: string): Promise<void> {
    const targetConversationId = conversationId;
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
        err instanceof Error ? err.message : '排队列表刚发生变化，已刷新请重试',
      );
    }
  }

  function handleStopCurrent() {
    if (!liveBridge.realtime) return;
    void liveBridge.realtime
      .stopCurrent(conversationId)
      .then(() => notify('已停止当前回复'))
      .catch((err) =>
        notify(err instanceof Error ? err.message : '停止当前回复失败'),
      );
  }

  function handleStopTask(taskId: string) {
    if (!liveBridge.realtime) return;
    void liveBridge.realtime
      .stopTask(taskId)
      .then(() => notify('已停止该后台任务'))
      .catch((err) =>
        notify(err instanceof Error ? err.message : '停止后台任务失败'),
      );
  }

  function handleStopAll() {
    const stopAction = liveBridge.realtime?.stopAll ?? liveBridge.stopAll;
    void stopAction()
      .then(() => notify('已停止全部运行中的回复和后台任务'))
      .catch((err) =>
        notify(err instanceof Error ? err.message : '全部停止失败'),
      );
  }

  function handlePickAttachments() {
    const realtime = liveBridge.realtime;
    if (!realtime) return;
    const targetKey = conversationKey;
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
  }

  function handleRemoveAttachment(attachmentId: string) {
    const targetKey = conversationKey;
    setPendingAttachments((prev) => ({
      ...prev,
      [targetKey]: (prev[targetKey] ?? []).filter(
        (item) => item.id !== attachmentId,
      ),
    }));
  }

  function handleRemoveFolder(folderId: string) {
    const targetKey = conversationKey;
    setPendingFolders((prev) => ({
      ...prev,
      [targetKey]: (prev[targetKey] ?? []).filter(
        (item) => item.id !== folderId,
      ),
    }));
  }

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
  const pendingPermissionCardId =
    card?.kind === 'permission' ? card.id : undefined;
  useEffect(() => {
    const cliSecurity = liveBridge.cliSecurity;
    if (!cliSecurity || !pendingPermissionCardId) return;
    const targetCardId = pendingPermissionCardId;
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
  }, [liveBridge, pendingPermissionCardId]);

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
      notify('已撤销文件夹授权');
    } catch (err) {
      notify(err instanceof Error ? err.message : '撤销文件夹授权失败');
    }
  }

  async function handleSettingsChange(
    change: SettingsChange,
  ): Promise<boolean> {
    try {
      const updated = await liveBridge.updateSettings(change);
      setLiveShell((prev) => ({ ...prev, settings: updated }));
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
      if (change.kind === 'set-key') notify('密钥已保存');
      else if (change.kind === 'remove-key') notify('密钥已移除');
      return true;
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存设置失败');
      return false;
    }
  }

  function handleDropFiles(files: readonly File[]) {
    if ((!shellHost && !liveBridge.realtime) || files.length === 0) return;
    const targetKey = conversationKey;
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
            [targetKey]: dedupeById(prev[targetKey] ?? [], droppedAttachments),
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
  }

  return (
    <main
      data-theme={activeTheme}
      className={`${app ? 'desk' : panel || chatDrawer ? 'expanded' : ''} ${preview ? 'peek' : ''}`}
    >
      <section className="chat">
        <header>
          {app ? (
            <>
              <button type="button" className="back" onClick={() => enter()}>
                <ArrowLeft /> Bunny
              </button>
              <strong className="truncate">{app.name}</strong>
              <details key={conversationKey} className="plugins">
                <summary>
                  <Blocks /> 插件
                </summary>
                <div className="popover">
                  <strong>临时插件</strong>
                  <p>换段生效，点击「翻篇」开始新段。</p>
                  {activePlugins.map((p) => (
                    <label key={p.id}>
                      <input
                        type="checkbox"
                        checked={p.selected}
                        disabled={p.own}
                        onChange={() => togglePlugin(p.id)}
                      />
                      {p.name}
                      <small>{p.active ? '使用中' : '未启用'}</small>
                    </label>
                  ))}
                </div>
              </details>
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
                <button
                  type="button"
                  title={boardOpen ? '收起看板' : '展开看板'}
                  aria-label={boardOpen ? '收起看板' : '展开看板'}
                  aria-pressed={boardOpen}
                  onClick={() => show(boardOpen ? undefined : 'tasks')}
                >
                  <PanelRight />
                </button>
                <button
                  type="button"
                  title="小程序"
                  aria-label="小程序"
                  aria-pressed={panel === 'miniapps'}
                  onClick={() => show('miniapps')}
                >
                  <LayoutGrid />
                </button>
                <button
                  type="button"
                  title="设置"
                  aria-label="设置"
                  aria-pressed={panel === 'settings'}
                  onClick={() => show('settings')}
                >
                  <Settings2 />
                </button>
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

        <div className="feed" key={`feed-${conversationKey}`} ref={feed}>
          <Feed
            detail={!!app}
            messages={messages}
            enter={enter}
            answers={answers}
            board={liveShell.board}
            cards={liveShell.cards}
            onSelectTask={!app ? handleOpenTaskFromFeed : undefined}
          />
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
        </div>

        <Composer
          key={`composer-${conversationKey}`}
          value={draft}
          change={(value) =>
            setDrafts((prev) => ({ ...prev, [conversationKey]: value }))
          }
          send={send}
          flip={flip}
          detail={!!app}
          onDropFiles={handleDropFiles}
          allowAttachmentOnlySend={hasRealtime}
          busy={busy}
          deliveryMode={deliveryMode}
          onDeliveryModeChange={(mode: 'steer' | 'enqueue') =>
            setDeliveryModes((prev) => ({ ...prev, [conversationKey]: mode }))
          }
          queue={queueMessages}
          onEditQueued={hasRealtime ? handleEditQueued : undefined}
          onReorderQueued={hasRealtime ? handleReorderQueued : undefined}
          onDeleteQueued={hasRealtime ? handleDeleteQueued : undefined}
          attachments={attachments}
          folders={folders}
          onPickAttachments={hasRealtime ? handlePickAttachments : undefined}
          onRemoveAttachment={handleRemoveAttachment}
          onRemoveFolder={handleRemoveFolder}
          runningTasks={runningTasks}
          onStopCurrent={hasRealtime ? handleStopCurrent : undefined}
          onStopTask={hasRealtime ? handleStopTask : undefined}
          onStopAll={handleStopAll}
          onCompact={hasRealtime ? handleCompact : undefined}
          activeSegmentId={activeSegmentId}
          turnOverConfirmation={pendingTurnOver}
          onPrepareTurnOver={hasRealtime ? handlePrepareTurnOver : undefined}
          onConfirmTurnOver={hasRealtime ? handleConfirmTurnOver : undefined}
          onCancelTurnOver={() => clearTurnOverConfirmation(conversationKey)}
          turnOverError={turnOverError}
          onDismissTurnOverError={() =>
            setTurnOverErrors((prev) => {
              if (!prev[conversationKey]) return prev;
              const next = { ...prev };
              delete next[conversationKey];
              return next;
            })
          }
          slashCommands={slashCommands}
          slashCommandsLoading={slashCommandsLoading}
          slashCommandsReady={slashCommandsStatus === 'ready'}
          onSlashMenuOpen={loadSlashCommands}
          onExecuteSlashCommand={handleExecuteSlashCommand}
          onUnmatchedSlashCommand={(token) =>
            void handleUnmatchedSlashCommand(token)
          }
          inputFocusSeq={composerFocusSeq}
        />
      </section>

      {chatDrawer ? (
        <CliChatDrawer
          tab={chatDrawer}
          onClose={() => openChatDrawer(null)}
          conversationId={conversationId}
          cliChat={liveBridge.cliChat}
          onNotify={notify}
        />
      ) : app ? (
        <MiniAppSurface
          app={app}
          back={() => toggle(false)}
          onRetryOpen={handleRetryMiniApp}
          onTellBunny={handleTellBunny}
          board={liveShell.board}
        />
      ) : (
        panel &&
        panel !== 'settings' && (
          <Board
            tab={panel}
            show={show}
            enter={enter}
            history={history}
            board={liveShell.board}
            pendingCards={pending}
            selectedTaskId={selectedTaskId}
            onSelectTask={setSelectedTaskId}
            onSearch={handleSearchHistory}
            onOpenCliPanel={openChatDrawer}
            onReadTaskMessages={handleReadTaskMessages}
            cliBridges={liveBridge.cliBridges}
            onStopTask={hasRealtime ? handleStopTask : undefined}
            onFocusPendingCard={handleFocusPendingCard}
            onTellBunny={handleTellBunny}
          />
        )
      )}

      <Settings
        visible={panel === 'settings'}
        close={() => show(undefined)}
        theme={activeTheme}
        settings={liveShell.settings}
        onChange={handleSettingsChange}
        cliAccount={liveBridge.cliAccount}
        cliSecurity={liveBridge.cliSecurity}
        cliExtensions={liveBridge.cliExtensions}
        cliBridges={liveBridge.cliBridges}
        activeConversationId={conversationId}
        onChooseAndGrantFolder={handleChooseAndGrantFolder}
        onUpdateFolderAccess={handleUpdateAuthorizedFolderAccess}
        onRevokeFolder={handleRevokeAuthorizedFolder}
        onNotify={notify}
        onAccountUpdated={refreshSettingsFromCore}
        onExtensionsUpdated={handleExtensionsUpdated}
        onSkillsChanged={loadSlashCommands}
        onOpenMiniApp={(pluginId) => {
          const matched = liveShell.board.miniapps.find(
            (a) => a.id === pluginId,
          );
          if (matched) {
            enter(matched);
            return;
          }
          void liveBridge
            .listMiniApps()
            .then((list) => {
              setLiveShell((prev) => ({
                ...prev,
                board: { ...prev.board, miniapps: list },
              }));
              const fresh = list.find((a) => a.id === pluginId);
              if (fresh) enter(fresh);
              else notify('该插件对应的小程序尚未就绪，请稍后刷新重试');
            })
            .catch(() => notify('打开小程序失败，请稍后重试'));
        }}
      />

      {toast && <output aria-live="polite">{toast}</output>}
    </main>
  );
}

function App() {
  if (!bridge) return <BridgeUnavailableView />;
  return <LiveApp liveBridge={bridge} />;
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element #root not found');
}
createRoot(rootElement).render(<App />);
