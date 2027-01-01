import type {
  AttachmentRef,
  Board,
  ChatMessage,
  CliSlashCommand,
  CompactionResult,
  DeliveryMode,
  FolderRef,
  InlineCard,
  LibraryItem,
  MiniApp,
  QueuedMessage,
  Task,
  TurnOverConfirmation,
  TurnOverResult,
} from '@tiny-bunny/shared-contract';
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronRight,
  Ellipsis,
  FileText,
  Film,
  Folder,
  Image,
  Minimize2,
  Paperclip,
  Square,
  X,
} from 'lucide-react';
import { m } from 'motion/react';
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AgentConfirmationCard,
  type AgentConfirmationResolution,
} from './components/agent/AgentConfirmationCard';
import { AgentQueueBar } from './components/agent/AgentQueueBar';
import {
  AgentReasoning,
  parseAssistantReasoning,
} from './components/agent/AgentReasoning';
import { MarkdownReply } from './components/MarkdownReply';
import { Button } from './components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './components/ui/dropdown-menu';
import { DispatchNoteCard } from './features/chat/DispatchNoteCard';
import {
  EmptyChatWelcome,
  type FirstLaunchAccountIntent,
  FirstLaunchCard,
} from './features/chat/FirstLaunchCard';
import { SwarmReportNotice } from './features/chat/SwarmReportNotice';
import { useLatestRequest } from './hooks/useLatestRequest';
import { shouldPrefillSlashCommand } from './lib/btw';
import {
  MOTION_EASE_OUT,
  MOTION_PANEL_ANIMATE,
  MOTION_PANEL_EXIT,
  MOTION_PANEL_INITIAL,
  MotionPresence,
  MotionSwitchPill,
  resolveTransition,
} from './lib/motion';
import {
  filterSlashCommands,
  findSlashCommandByToken,
  normalizeCommandName,
  parseSlashDraft,
  SlashMenu,
} from './SlashMenu';
import { type ConversationKey, useOptionalAppStores } from './stores';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024)
    return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function attachmentKindLabel(kind: AttachmentRef['kind']): string {
  switch (kind) {
    case 'image':
      return '图片';
    case 'video':
      return '视频';
    case 'file':
      return '文件';
  }
}

function AttachmentIcon({ kind }: { kind: AttachmentRef['kind'] }) {
  if (kind === 'image') return <Image size={14} />;
  if (kind === 'video') return <Film size={14} />;
  return <FileText size={14} />;
}

export function Progress({
  task,
  libraryById,
  miniappsById,
  onSelect,
  onOpenArtifact,
  onOpenDrawer,
  onEnterMiniApp,
  onTellBunny,
}: {
  task: Task;
  libraryById?: ReadonlyMap<string, LibraryItem>;
  miniappsById?: ReadonlyMap<string, MiniApp>;
  onSelect?: (task: Task) => void;
  onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  onOpenDrawer?: () => void;
  onEnterMiniApp?: (app: MiniApp) => void;
  onTellBunny?: (text: string) => void;
}) {
  return (
    <DispatchNoteCard
      task={task}
      libraryById={libraryById}
      miniappsById={miniappsById}
      onSelectTask={onSelect}
      onOpenArtifact={onOpenArtifact}
      onOpenDrawer={onOpenDrawer}
      onEnterMiniApp={onEnterMiniApp}
      onTellBunny={onTellBunny}
    />
  );
}

function indexById<T extends { id: string }>(
  items: readonly T[],
): ReadonlyMap<string, T> {
  const map = new Map<string, T>();
  for (const item of items) {
    if (!map.has(item.id)) {
      map.set(item.id, item);
    }
  }
  return map;
}

interface FeedRowProps {
  message: ChatMessage;
  detail: boolean;
  enter: (app: MiniApp) => void;
  answer?: string;
  highlighted?: boolean;
  libraryById: ReadonlyMap<string, LibraryItem>;
  miniappsById: ReadonlyMap<string, MiniApp>;
  tasksById: ReadonlyMap<string, Task>;
  cardsById: ReadonlyMap<string, InlineCard>;
  onSelectTask?: (task: Task) => void;
  onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  onOpenDrawer?: () => void;
  onTellBunny?: (text: string) => void;
}

export const FeedRow = memo(function FeedRow({
  message: m,
  detail,
  enter,
  answer,
  highlighted = false,
  libraryById,
  miniappsById,
  tasksById,
  cardsById,
  onSelectTask,
  onOpenArtifact,
  onOpenDrawer,
  onTellBunny,
}: FeedRowProps) {
  const highlightedAttr = highlighted ? 'true' : undefined;
  switch (m.kind) {
    case 'user': {
      type DisplayAttachment =
        | AttachmentRef
        | {
            id: string;
            name: string;
            kind: 'file' | 'image';
            sizeBytes?: number;
          };
      const refById = new Map<string, AttachmentRef>();
      for (const ref of m.attachmentRefs ?? []) {
        refById.set(ref.id, ref);
      }
      const merged: DisplayAttachment[] = [];
      const seenIds = new Set<string>();
      for (const legacy of m.attachments) {
        seenIds.add(legacy.id);
        merged.push(refById.get(legacy.id) ?? legacy);
      }
      for (const ref of m.attachmentRefs ?? []) {
        if (!seenIds.has(ref.id)) {
          seenIds.add(ref.id);
          merged.push(ref);
        }
      }
      return (
        <div
          className="bubble"
          data-message-id={m.id}
          data-highlighted={highlightedAttr}
          tabIndex={-1}
        >
          {m.text}
          {merged.length + m.folders.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {merged.map((f) => (
                <small key={f.id} className="bubble-chip">
                  <AttachmentIcon kind={f.kind} />
                  <span className="truncate">{f.name}</span>
                  {typeof f.sizeBytes === 'number' && (
                    <span className="chip-meta">
                      {formatBytes(f.sizeBytes)}
                    </span>
                  )}
                </small>
              ))}
              {m.folders.map((f) => (
                <small key={f.id} className="bubble-chip bubble-chip-folder">
                  <Folder size={14} />@{f.name}
                </small>
              ))}
            </div>
          )}
        </div>
      );
    }
    case 'assistant': {
      const streaming = m.phase === 'streaming';
      const parsed = parseAssistantReasoning(m.text, streaming);
      const showInitialThinking =
        streaming && parsed.reasoning === null && parsed.content.length === 0;
      return (
        <div
          className="reply"
          data-message-id={m.id}
          data-highlighted={highlightedAttr}
          tabIndex={-1}
        >
          {parsed.reasoning !== null && (
            <AgentReasoning
              content={parsed.reasoning}
              isStreaming={parsed.reasoningStreaming}
            />
          )}
          {showInitialThinking ? (
            <AgentReasoning content="" isStreaming title="正在思考…" />
          ) : (
            parsed.content.length > 0 && (
              <MarkdownReply
                text={parsed.content}
                streaming={streaming && !parsed.reasoningStreaming}
              />
            )
          )}
          {!detail &&
            m.artifacts.map((a) => {
              const item = libraryById.get(a.id);
              const app = item?.appId
                ? miniappsById.get(item.appId)
                : undefined;
              return (
                app && (
                  <Button
                    variant="link"
                    size="sm"
                    className="mt-2 h-auto min-h-6 gap-1 px-0"
                    key={a.id}
                    onClick={() => enter(app)}
                  >
                    <FileText className="size-3.5" aria-hidden="true" />
                    <span>用{app.name}继续施工</span>
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </Button>
                )
              );
            })}
        </div>
      );
    }
    case 'progress': {
      const task = tasksById.get(m.taskId);
      return task ? (
        <Progress
          task={task}
          libraryById={libraryById}
          miniappsById={miniappsById}
          onSelect={onSelectTask}
          onOpenArtifact={onOpenArtifact}
          onOpenDrawer={onOpenDrawer}
          onEnterMiniApp={enter}
          onTellBunny={onTellBunny}
        />
      ) : null;
    }
    case 'request': {
      const card = cardsById.get(m.requestId);
      const result = answer ?? (card?.state === 'answered' ? '已处理' : '');
      return result ? (
        <small className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <Check className="size-3.5 text-success" aria-hidden="true" />
          <span>{result}</span>
        </small>
      ) : null;
    }
    case 'notice':
      if (m.reportKind === 'swarm') {
        return <SwarmReportNotice message={m} highlighted={highlighted} />;
      }
      return (
        <p data-message-id={m.id} data-highlighted={highlightedAttr}>
          {m.text}
        </p>
      );
    case 'turn-over':
      return null;
  }
});

export const Feed = memo(function Feed({
  messages,
  enter,
  answers,
  detail,
  board,
  cards,
  onSelectTask,
  onOpenArtifact,
  onOpenDrawer,
  onTellBunny,
  highlightedMessageId,
  firstLaunchUnconfigured = false,
  onOpenAccountSettings,
  onSelectSuggestion,
}: {
  detail: boolean;
  messages: readonly ChatMessage[];
  enter: (app: MiniApp) => void;
  answers: Record<string, string>;
  board: Board;
  cards: readonly InlineCard[];
  onSelectTask?: (task: Task) => void;
  onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  onOpenDrawer?: () => void;
  onTellBunny?: (text: string) => void;
  highlightedMessageId?: string | null;
  firstLaunchUnconfigured?: boolean;
  onOpenAccountSettings?: (intent: FirstLaunchAccountIntent) => void;
  onSelectSuggestion?: (prompt: string) => void;
}) {
  const libraryById = useMemo(() => indexById(board.library), [board.library]);
  const miniappsById = useMemo(
    () => indexById(board.miniapps),
    [board.miniapps],
  );
  const tasksById = useMemo(() => indexById(board.tasks), [board.tasks]);
  const cardsById = useMemo(() => indexById(cards), [cards]);

  if (!messages.length) {
    if (!detail && firstLaunchUnconfigured && onOpenAccountSettings) {
      return <FirstLaunchCard onOpenAccountSettings={onOpenAccountSettings} />;
    }
    if (!detail) {
      return <EmptyChatWelcome onSelectSuggestion={onSelectSuggestion} />;
    }
    return <p className="empty">新的一页，想从哪里开始？</p>;
  }
  return messages.map((m) => (
    <FeedRow
      key={m.id}
      message={m}
      detail={detail}
      enter={enter}
      answer={m.kind === 'request' ? answers[m.requestId] : undefined}
      highlighted={Boolean(
        highlightedMessageId && highlightedMessageId === m.id,
      )}
      libraryById={libraryById}
      miniappsById={miniappsById}
      tasksById={tasksById}
      cardsById={cardsById}
      onSelectTask={onSelectTask}
      onOpenArtifact={onOpenArtifact}
      onOpenDrawer={onOpenDrawer}
      onTellBunny={onTellBunny}
    />
  ));
});

export type RequestResolution = AgentConfirmationResolution;

export function Request({
  card,
  resolve,
  allowAlwaysSupported = false,
  submitting = false,
}: {
  card: InlineCard;
  resolve: (value: string, payload?: RequestResolution) => void;
  allowAlwaysSupported?: boolean;
  submitting?: boolean;
}) {
  return (
    <AgentConfirmationCard
      card={card}
      resolve={resolve}
      allowAlwaysSupported={allowAlwaysSupported}
      submitting={submitting}
    />
  );
}

export interface ComposerProps {
  value: string;
  change: (value: string) => void;
  send: (mode?: DeliveryMode) => void;
  flip?: () => void;
  detail: boolean;
  onDropFiles?: (files: readonly File[]) => void;
  allowAttachmentOnlySend?: boolean;
  busy?: boolean;
  deliveryMode?: 'steer' | 'enqueue';
  onDeliveryModeChange?: (mode: 'steer' | 'enqueue') => void;
  queue?: readonly QueuedMessage[];
  onEditQueued?: (
    messageId: string,
    text: string,
  ) => Promise<boolean> | boolean;
  onReorderQueued?: (messageIds: readonly string[]) => Promise<void> | void;
  onDeleteQueued?: (messageId: string) => Promise<void> | void;
  attachments?: readonly AttachmentRef[];
  folders?: readonly FolderRef[];
  onPickAttachments?: () => void;
  onRemoveAttachment?: (attachmentId: string) => void;
  onRemoveFolder?: (folderId: string) => void;
  runningTasks?: readonly Task[];
  onStopCurrent?: () => void;
  onStopTask?: (taskId: string) => void;
  onStopAll?: () => void;
  onCompact?: (
    customInstructions?: string,
  ) => Promise<CompactionResult | undefined> | undefined;
  activeSegmentId?: string;
  turnOverConfirmation?: TurnOverConfirmation;
  onPrepareTurnOver?: () => Promise<TurnOverConfirmation | undefined>;
  onConfirmTurnOver?: (
    confirmation: TurnOverConfirmation,
  ) => Promise<TurnOverResult | undefined> | undefined;
  onCancelTurnOver?: () => void;
  turnOverError?: string;
  onDismissTurnOverError?: () => void;
  slashCommands?: readonly CliSlashCommand[];
  slashCommandsLoading?: boolean;
  slashCommandsReady?: boolean;
  onSlashMenuOpen?: () => void;
  readonly onExecuteSlashCommand?: (
    command: CliSlashCommand,
    args: string,
  ) => Promise<void> | void;
  readonly onUnmatchedSlashCommand?: (
    token: string,
    args: string,
  ) => Promise<void> | void;
  readonly conversationKey?: ConversationKey;
  readonly lifecycleBusyExternal?: boolean;
  readonly firstLaunchUnconfigured?: boolean;
}

export const Composer = memo(function Composer({
  value,
  change,
  send,
  flip,
  detail,
  onDropFiles,
  allowAttachmentOnlySend = true,
  busy = false,
  deliveryMode = 'enqueue',
  onDeliveryModeChange,
  queue = [],
  onEditQueued,
  onReorderQueued,
  onDeleteQueued,
  attachments = [],
  folders = [],
  onPickAttachments,
  onRemoveAttachment,
  onRemoveFolder,
  runningTasks = [],
  onStopCurrent,
  onStopTask,
  onStopAll,
  onCompact,
  activeSegmentId,
  turnOverConfirmation,
  onPrepareTurnOver,
  onConfirmTurnOver,
  onCancelTurnOver,
  turnOverError,
  onDismissTurnOverError,
  slashCommands = [],
  slashCommandsLoading = false,
  onSlashMenuOpen,
  onExecuteSlashCommand,
  onUnmatchedSlashCommand,
  conversationKey,
  lifecycleBusyExternal = false,
  firstLaunchUnconfigured = false,
}: ComposerProps) {
  const appStores = useOptionalAppStores();
  const [drag, highlight] = useState(false);
  const [stopMenuOpen, setStopMenuOpen] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [inlinePanel, setInlinePanel] = useState<'compact' | 'turnover' | null>(
    null,
  );
  const [compactNote, setCompactNote] = useState('');
  const [compacting, setCompacting] = useState(false);
  const [preparingTurnOver, setPreparingTurnOver] = useState(false);
  const [turningOver, setTurningOver] = useState(false);
  const deliverySwitchId = useId();

  const files = useRef<HTMLInputElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const compactInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (inlinePanel === 'compact') {
      compactInputRef.current?.focus();
    }
  }, [inlinePanel]);
  const panelOpGuard = useLatestRequest();
  const onCancelTurnOverRef = useRef(onCancelTurnOver);
  onCancelTurnOverRef.current = onCancelTurnOver;

  const parsedSlash = onExecuteSlashCommand ? parseSlashDraft(value) : null;
  const slashMenuOpen = Boolean(
    parsedSlash && parsedSlash.mode === 'menu' && !slashDismissed,
  );
  const filteredSlashCommands =
    slashMenuOpen && parsedSlash
      ? filterSlashCommands(slashCommands, parsedSlash.commandToken)
      : [];
  const activeSlashIndex =
    filteredSlashCommands.length > 0
      ? Math.min(slashIndex, filteredSlashCommands.length - 1)
      : 0;
  const slashOpenWasRef = useRef(false);
  const slashCommandToken = parsedSlash?.commandToken;
  const slashMode = parsedSlash?.mode;

  useEffect(() => {
    if (slashMode === undefined) {
      setSlashDismissed(false);
      setSlashIndex(0);
    } else {
      void slashCommandToken;
      setSlashIndex(0);
    }
  }, [slashCommandToken, slashMode]);

  useEffect(() => {
    if (slashMenuOpen && !slashOpenWasRef.current) {
      onSlashMenuOpen?.();
    }
    slashOpenWasRef.current = slashMenuOpen;
  }, [slashMenuOpen, onSlashMenuOpen]);

  const canSend =
    value.trim().length > 0 ||
    (allowAttachmentOnlySend && attachments.length > 0);
  const canStop =
    (busy || runningTasks.length > 0) &&
    Boolean(onStopCurrent || onStopTask || onStopAll);
  const lifecycleBusy =
    compacting || preparingTurnOver || turningOver || lifecycleBusyExternal;

  const validTurnOverConfirmation =
    turnOverConfirmation &&
    (!activeSegmentId || turnOverConfirmation.segmentId === activeSegmentId)
      ? turnOverConfirmation
      : undefined;

  useEffect(() => {
    if (!canStop && stopMenuOpen) setStopMenuOpen(false);
  }, [canStop, stopMenuOpen]);

  useEffect(() => {
    if (inlinePanel !== 'turnover') return;
    if (!validTurnOverConfirmation) {
      setInlinePanel(null);
      return;
    }
    const expiresMs = Date.parse(validTurnOverConfirmation.expiresAt);
    if (!Number.isFinite(expiresMs)) return;
    const remaining = expiresMs - Date.now();
    if (remaining <= 0) {
      setInlinePanel(null);
      onCancelTurnOverRef.current?.();
      return;
    }
    const timer = window.setTimeout(() => {
      setInlinePanel((prev) => (prev === 'turnover' ? null : prev));
      onCancelTurnOverRef.current?.();
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [inlinePanel, validTurnOverConfirmation]);

  const add = (list: FileList) =>
    change(
      [value, ...Array.from(list, (f) => f.webkitRelativePath || f.name)]
        .filter(Boolean)
        .join(' '),
    );

  const triggerSend = () => {
    if (!canSend) return;
    if (onExecuteSlashCommand && parsedSlash) {
      const exact = findSlashCommandByToken(
        slashCommands,
        parsedSlash.commandToken,
      );
      if (exact) {
        setSlashDismissed(false);
        void onExecuteSlashCommand(exact, parsedSlash.args);
        return;
      }
      if (onUnmatchedSlashCommand) {
        setSlashDismissed(false);
        void onUnmatchedSlashCommand(
          parsedSlash.commandToken,
          parsedSlash.args,
        );
        return;
      }
    }
    send(busy ? deliveryMode : 'send');
  };

  const handleSelectSlashCommand = (cmd: CliSlashCommand) => {
    setSlashDismissed(false);
    if (!onExecuteSlashCommand) return;
    if (shouldPrefillSlashCommand(cmd)) {
      change(`/${normalizeCommandName(cmd.name)} `);
      return;
    }
    void onExecuteSlashCommand(cmd, '');
  };

  function closeInlinePanel() {
    if (lifecycleBusy) return;
    panelOpGuard.invalidate();
    if (inlinePanel === 'turnover') {
      onCancelTurnOver?.();
    }
    setInlinePanel(null);
  }

  function toggleCompactPanel() {
    if (lifecycleBusy) return;
    panelOpGuard.invalidate();
    if (inlinePanel === 'turnover') {
      onCancelTurnOver?.();
    }
    setInlinePanel((prev) => (prev === 'compact' ? null : 'compact'));
  }

  async function submitCompact() {
    if (!onCompact || lifecycleBusy) return;
    const token = panelOpGuard.next();
    setCompacting(true);
    try {
      await onCompact(compactNote.trim() || undefined);
      if (token.isCurrent()) {
        setCompactNote('');
        setInlinePanel(null);
      }
    } finally {
      setCompacting(false);
    }
  }

  async function openTurnOverConfirm() {
    if (!onConfirmTurnOver || !onPrepareTurnOver) {
      flip?.();
      return;
    }
    if (lifecycleBusy) return;
    if (inlinePanel === 'turnover') {
      closeInlinePanel();
      return;
    }
    const token = panelOpGuard.next();
    setPreparingTurnOver(true);
    try {
      const confirmation = await onPrepareTurnOver();
      if (token.isCurrent() && confirmation) {
        setInlinePanel('turnover');
      }
    } finally {
      setPreparingTurnOver(false);
    }
  }

  async function submitTurnOver() {
    if (!onConfirmTurnOver || lifecycleBusy) return;
    const bound = validTurnOverConfirmation;
    if (!bound) {
      setInlinePanel(null);
      onCancelTurnOver?.();
      return;
    }
    const token = panelOpGuard.next();
    setTurningOver(true);
    try {
      await onConfirmTurnOver(bound);
      if (token.isCurrent()) {
        setInlinePanel(null);
      }
    } finally {
      setTurningOver(false);
    }
  }

  const openTurnOverRef = useRef<() => Promise<void>>(async () => {});
  openTurnOverRef.current = openTurnOverConfirm;

  useEffect(() => {
    const navStore = appStores?.navigation;
    if (!navStore) return;
    const processCommands = () => {
      const navState = navStore.getState();
      const focusReq = navState.pendingComposerFocus;
      if (
        focusReq &&
        (!conversationKey || focusReq.conversationKey === conversationKey)
      ) {
        textareaRef.current?.focus();
        navStore.consumeComposerFocus(focusReq.id);
      }
      const turnOverReq = navState.pendingTurnOver;
      if (
        turnOverReq &&
        (!conversationKey || turnOverReq.conversationKey === conversationKey)
      ) {
        navStore.consumeTurnOver(turnOverReq.id);
        void openTurnOverRef.current();
      }
    };
    processCommands();
    return navStore.subscribe(processCommands);
  }, [appStores, conversationKey]);

  const dropHandlerRef = useRef<(list: FileList | null) => void>(() => {});
  dropHandlerRef.current = (list: FileList | null) => {
    if (!list) return;
    if (onDropFiles) onDropFiles(Array.from(list));
    else add(list);
  };

  useEffect(() => {
    const el = footerRef.current;
    if (!el) return;
    const handleDragOver = (e: DragEvent) => {
      e.preventDefault();
      highlight(true);
    };
    const handleDragLeave = (e: DragEvent) => {
      if (!el.contains(e.relatedTarget as Node | null)) highlight(false);
    };
    const handleDrop = (e: DragEvent) => {
      e.preventDefault();
      highlight(false);
      dropHandlerRef.current(e.dataTransfer?.files ?? null);
    };
    el.addEventListener('dragover', handleDragOver);
    el.addEventListener('dragleave', handleDragLeave);
    el.addEventListener('drop', handleDrop);
    return () => {
      el.removeEventListener('dragover', handleDragOver);
      el.removeEventListener('dragleave', handleDragLeave);
      el.removeEventListener('drop', handleDrop);
    };
  }, []);

  return (
    <footer ref={footerRef} className="tb-footer">
      <MotionPresence initial={false}>
        {turnOverError && (
          <m.div
            key="turnover-error"
            className="composer-alert"
            role="alert"
            initial={MOTION_PANEL_INITIAL}
            animate={MOTION_PANEL_ANIMATE}
            exit={MOTION_PANEL_EXIT}
            transition={resolveTransition(MOTION_EASE_OUT)}
          >
            <span>{turnOverError}</span>
            {onDismissTurnOverError && (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="关闭提示"
                onClick={onDismissTurnOverError}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            )}
          </m.div>
        )}
      </MotionPresence>

      <AgentQueueBar
        queue={queue}
        busy={busy}
        deliveryMode={deliveryMode}
        onEditQueued={onEditQueued}
        onReorderQueued={onReorderQueued}
        onDeleteQueued={onDeleteQueued}
      />

      <div className={`composer ${drag ? 'drag' : ''}`}>
        <MotionPresence initial={false}>
          {slashMenuOpen && (
            <m.div
              key="slash-menu"
              initial={MOTION_PANEL_INITIAL}
              animate={MOTION_PANEL_ANIMATE}
              exit={MOTION_PANEL_EXIT}
              transition={resolveTransition(MOTION_EASE_OUT)}
            >
              <SlashMenu
                commands={filteredSlashCommands}
                activeIndex={activeSlashIndex}
                loading={slashCommandsLoading}
                onActiveIndexChange={setSlashIndex}
                onSelect={handleSelectSlashCommand}
              />
            </m.div>
          )}
        </MotionPresence>
        {(attachments.length > 0 || folders.length > 0) && (
          <div className="chip-row">
            {attachments.map((att) => (
              <span
                key={att.id}
                className="chip chip-attachment"
                title={`${att.name} · ${attachmentKindLabel(att.kind)} ${formatBytes(att.sizeBytes)}`}
              >
                <AttachmentIcon kind={att.kind} />
                <span className="chip-name truncate">{att.name}</span>
                <span className="chip-meta">
                  {attachmentKindLabel(att.kind)} · {formatBytes(att.sizeBytes)}
                </span>
                {onRemoveAttachment && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5 min-h-5 rounded-full"
                    aria-label={`移除附件 ${att.name}`}
                    onClick={() => onRemoveAttachment(att.id)}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </Button>
                )}
              </span>
            ))}
            {folders.map((folder) => (
              <span
                key={folder.id}
                className="chip chip-folder"
                title={`授权文件夹：${folder.name}`}
              >
                <Folder size={13} />
                <span className="chip-name truncate">@{folder.name}</span>
                {onRemoveFolder && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5 min-h-5 rounded-full"
                    aria-label={`移除文件夹 ${folder.name}`}
                    onClick={() => onRemoveFolder(folder.id)}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </Button>
                )}
              </span>
            ))}
          </div>
        )}

        <MotionPresence initial={false}>
          {inlinePanel === 'compact' && (
            <m.div
              key="inline-compact"
              className="inline-panel"
              initial={MOTION_PANEL_INITIAL}
              animate={MOTION_PANEL_ANIMATE}
              exit={MOTION_PANEL_EXIT}
              transition={resolveTransition(MOTION_EASE_OUT)}
            >
              <p>压缩上下文会整理较早记录，并保留工具执行脉络。</p>
              <div className="inline-panel-row">
                <input
                  ref={compactInputRef}
                  type="text"
                  className="tb-input h-7 text-xs"
                  aria-label="压缩保留说明"
                  placeholder="可选：留一句希望保留的重点…"
                  value={compactNote}
                  disabled={lifecycleBusy}
                  onChange={(e) => setCompactNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submitCompact();
                    } else if (e.key === 'Escape' && !lifecycleBusy) {
                      closeInlinePanel();
                    }
                  }}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={lifecycleBusy}
                  onClick={closeInlinePanel}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={lifecycleBusy}
                  onClick={() => void submitCompact()}
                >
                  {compacting ? '压缩中…' : '开始压缩'}
                </Button>
              </div>
            </m.div>
          )}

          {inlinePanel === 'turnover' && validTurnOverConfirmation && (
            <m.div
              key="inline-turnover"
              className="inline-panel"
              initial={MOTION_PANEL_INITIAL}
              animate={MOTION_PANEL_ANIMATE}
              exit={MOTION_PANEL_EXIT}
              transition={resolveTransition(MOTION_EASE_OUT)}
            >
              <p>翻篇归档只保留你的原话和最终答复，并开启新的一页。</p>
              <div className="inline-panel-row justify-end">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={lifecycleBusy}
                  onClick={closeInlinePanel}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={lifecycleBusy}
                  onClick={() => void submitTurnOver()}
                >
                  {turningOver ? '翻篇中…' : '确认翻篇'}
                </Button>
              </div>
            </m.div>
          )}
        </MotionPresence>

        <textarea
          ref={textareaRef}
          rows={2}
          aria-label="输入消息"
          placeholder={
            busy
              ? deliveryMode === 'steer'
                ? '补充一句插话，调整当前回复…'
                : '输入下一条消息，排在当前回复之后…'
              : detail
                ? '想改哪里？'
                : firstLaunchUnconfigured
                  ? '接上模型后就能开始聊'
                  : '说说想做的事，或者把文件拖进来…'
          }
          value={value}
          onChange={(e) => {
            setSlashDismissed(false);
            change(e.target.value);
          }}
          onKeyDown={(e) => {
            if (slashMenuOpen && !e.nativeEvent.isComposing) {
              if (e.key === 'ArrowDown' && filteredSlashCommands.length > 0) {
                e.preventDefault();
                setSlashIndex(
                  (idx) => (idx + 1) % filteredSlashCommands.length,
                );
                return;
              }
              if (e.key === 'ArrowUp' && filteredSlashCommands.length > 0) {
                e.preventDefault();
                setSlashIndex(
                  (idx) =>
                    (idx - 1 + filteredSlashCommands.length) %
                    filteredSlashCommands.length,
                );
                return;
              }
              if (e.key === 'Tab' && filteredSlashCommands.length > 0) {
                const chosen = filteredSlashCommands[activeSlashIndex];
                if (chosen) {
                  e.preventDefault();
                  change(`/${normalizeCommandName(chosen.name)} `);
                }
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setSlashDismissed(true);
                return;
              }
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                filteredSlashCommands.length > 0
              ) {
                const chosen = filteredSlashCommands[activeSlashIndex];
                if (chosen) {
                  e.preventDefault();
                  handleSelectSlashCommand(chosen);
                  return;
                }
              }
            }
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              triggerSend();
            }
          }}
        />

        <div className="composer-bar">
          {!onPickAttachments && (
            <input
              type="file"
              multiple
              hidden
              ref={files}
              onChange={(e) => {
                if (e.target.files) add(e.target.files);
                e.target.value = '';
              }}
            />
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            title="添加附件"
            aria-label="添加附件"
            onClick={() =>
              onPickAttachments ? onPickAttachments() : files.current?.click()
            }
          >
            <Paperclip className="size-4" aria-hidden="true" />
            <span className="bar-label sr-only">附件</span>
          </Button>

          {(onCompact || onPrepareTurnOver || flip) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title="更多对话操作（压缩上下文 / 翻篇）"
                  aria-label="更多对话操作"
                  data-testid="composer-more-btn"
                  disabled={lifecycleBusy}
                >
                  <Ellipsis className="size-4" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" className="w-56">
                <DropdownMenuLabel>对话太长时</DropdownMenuLabel>
                {onCompact && (
                  <DropdownMenuItem
                    data-testid="composer-action-compact"
                    disabled={lifecycleBusy}
                    onSelect={toggleCompactPanel}
                  >
                    <Minimize2 className="size-3.5" aria-hidden="true" />
                    <span>压缩上下文</span>
                  </DropdownMenuItem>
                )}
                {(onPrepareTurnOver || flip) && (
                  <DropdownMenuItem
                    data-testid="composer-action-turnover"
                    disabled={lifecycleBusy}
                    onSelect={() => void openTurnOverConfirm()}
                  >
                    <BookOpen className="size-3.5" aria-hidden="true" />
                    <span>翻篇，开始新一段</span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <div className="composer-bar-right">
            {canStop && (
              <div className="stop-wrap">
                <DropdownMenu
                  open={stopMenuOpen}
                  onOpenChange={setStopMenuOpen}
                >
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="destructive"
                      size="sm"
                      className="stop-trigger rounded-full"
                      title="停止运行中的回复或后台任务"
                    >
                      <Square className="size-3" aria-hidden="true" />
                      <span>停止</span>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="end" className="w-56">
                    {busy && onStopCurrent && (
                      <DropdownMenuGroup>
                        <DropdownMenuItem
                          className="flex-col items-start gap-0.5"
                          onSelect={() => onStopCurrent()}
                        >
                          <strong className="text-xs">停当前</strong>
                          <span className="text-xs text-muted-foreground">
                            仅停止这一轮，保留排队消息
                          </span>
                        </DropdownMenuItem>
                      </DropdownMenuGroup>
                    )}
                    {runningTasks.length > 0 && onStopTask && (
                      <>
                        {busy && onStopCurrent && <DropdownMenuSeparator />}
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>停后台任务</DropdownMenuLabel>
                          {runningTasks.map((task) => (
                            <DropdownMenuItem
                              key={task.id}
                              className="flex-col items-start gap-0.5"
                              onSelect={() => onStopTask(task.id)}
                            >
                              <span className="w-full truncate font-medium">
                                {task.title}
                              </span>
                              <span className="w-full truncate text-xs text-muted-foreground">
                                {task.label}
                              </span>
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuGroup>
                      </>
                    )}
                    {onStopAll && (
                      <>
                        {(busy && onStopCurrent) ||
                        (runningTasks.length > 0 && onStopTask) ? (
                          <DropdownMenuSeparator />
                        ) : null}
                        <DropdownMenuGroup>
                          <DropdownMenuItem
                            variant="destructive"
                            className="flex-col items-start gap-0.5"
                            onSelect={() => onStopAll()}
                          >
                            <strong className="text-xs text-destructive">
                              全部停
                            </strong>
                            <span className="text-xs text-muted-foreground">
                              停当前回复和全部后台任务
                            </span>
                          </DropdownMenuItem>
                        </DropdownMenuGroup>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}

            {busy && (
              <fieldset className="tb-seg" aria-label="运行中发送方式">
                <Button
                  variant="ghost"
                  size="sm"
                  className="tb-seg-btn"
                  aria-pressed={deliveryMode === 'steer'}
                  onClick={() => onDeliveryModeChange?.('steer')}
                >
                  {deliveryMode === 'steer' && (
                    <MotionSwitchPill layoutId={`${deliverySwitchId}-pill`} />
                  )}
                  <span className="motion-switch-label">插话</span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="tb-seg-btn"
                  aria-pressed={deliveryMode === 'enqueue'}
                  onClick={() => onDeliveryModeChange?.('enqueue')}
                >
                  {deliveryMode === 'enqueue' && (
                    <MotionSwitchPill layoutId={`${deliverySwitchId}-pill`} />
                  )}
                  <span className="motion-switch-label">排队</span>
                </Button>
              </fieldset>
            )}

            <Button
              variant="primary"
              size="icon"
              className="tb-send-btn rounded-full border-0 bg-primary text-primary-foreground hover:brightness-105 disabled:bg-secondary disabled:text-faint disabled:opacity-100"
              data-testid="composer-send-btn"
              title={
                busy
                  ? deliveryMode === 'steer'
                    ? '插话发送'
                    : '加入排队'
                  : '发送'
              }
              aria-label={
                busy
                  ? deliveryMode === 'steer'
                    ? '插话发送'
                    : '加入排队'
                  : '发送'
              }
              disabled={!canSend}
              onClick={triggerSend}
            >
              <ArrowUp className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>
    </footer>
  );
});
