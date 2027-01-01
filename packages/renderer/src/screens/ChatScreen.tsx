import type {
  AgentStatus,
  AttachmentRef,
  BackgroundNotice,
  Board as BoardData,
  ChatMessage,
  CliSlashCommand,
  DeliveryMode,
  FolderRef,
  InlineCard,
  MiniApp,
  PluginSelection,
  QueuedMessage,
  SwarmSummary,
  Task,
  TurnOverConfirmation,
  TurnOverResult,
} from '@tiny-bunny/shared-contract';
import { ArrowDown, Rabbit, RefreshCw } from 'lucide-react';
import { m } from 'motion/react';
import { Composer, Feed, Request, type RequestResolution } from '@/Chat';
import { BtwCard, type BtwCardState } from '@/components/BtwCard';
import { SwarmStrip } from '@/components/SwarmStrip';
import { Button } from '@/components/ui/button';
import { ChatHeader } from '@/features/chat/ChatHeader';
import type { FirstLaunchAccountIntent } from '@/features/chat/FirstLaunchCard';
import type { SwarmPanelTab } from '@/features/swarm/swarm-helpers';
import { COPY_GLOSSARY, SERVICE_NAME } from '@/lib/copy';
import {
  MOTION_EASE_OUT,
  MOTION_FLOAT_ANIMATE,
  MOTION_FLOAT_EXIT,
  MOTION_FLOAT_INITIAL,
  MotionPresence,
  resolveTransition,
} from '@/lib/motion';
import type { ChatStickToBottomHandle } from '@/lib/use-chat-scroll';
import {
  type ConversationKey,
  type Route,
  useOptionalAppStores,
} from '@/stores';

export interface ChatScreenProps {
  readonly app?: MiniApp;
  readonly status: AgentStatus;
  readonly route: Route;
  readonly activeTaskCount: number;
  readonly activePlugins: readonly PluginSelection[];
  readonly coreDisconnected: boolean;
  readonly swarms: readonly SwarmSummary[];
  readonly notice?: BackgroundNotice;
  readonly conversationKey: ConversationKey;
  readonly messages: readonly ChatMessage[];
  readonly answers: Record<string, string>;
  readonly board: BoardData;
  readonly cards: readonly InlineCard[];
  readonly focusedMessageId: string | null;
  readonly pendingCard?: InlineCard;
  readonly allowAlwaysByCardId: Record<string, boolean>;
  readonly submittingCardId?: string;
  readonly btwCard: BtwCardState | null;
  readonly chatScroll: ChatStickToBottomHandle;
  readonly draft: string;
  readonly draftSaveWarning?: string;
  readonly hasRealtime: boolean;
  readonly busy: boolean;
  readonly deliveryMode: 'steer' | 'enqueue';
  readonly queueMessages: readonly QueuedMessage[];
  readonly attachments: readonly AttachmentRef[];
  readonly folders: readonly FolderRef[];
  readonly runningTasks: readonly Task[];
  readonly activeSegmentId: string;
  readonly pendingTurnOver?: TurnOverConfirmation;
  readonly turnOverError?: string;
  readonly effectiveSlashCommands: readonly CliSlashCommand[];
  readonly slashCommandsLoading: boolean;
  readonly slashCommandsReady: boolean;
  readonly lifecycleBusy: boolean;
  readonly firstLaunchUnconfigured?: boolean;
  readonly onOpenAccountSettings?: (intent?: FirstLaunchAccountIntent) => void;
  readonly onSelectSuggestion?: (prompt: string) => void;
  readonly onExitMiniApp: () => void;
  readonly onTogglePlugin: (pluginId: string) => void;
  readonly onOpenMiniAppPreview: () => void;
  readonly onToggleTasks: () => void;
  readonly onToggleMiniAppList: () => void;
  readonly onOpenDrawer: () => void;
  readonly onOpenHistory: () => void;
  readonly onOpenPalette: () => void;
  readonly onOpenSettings: () => void;
  readonly onManualResync: () => void;
  readonly onOpenSwarm: (options?: {
    readonly swarmId?: string;
    readonly tab?: SwarmPanelTab;
  }) => void;
  readonly onDismissNoticeAndReturn: (noticeId: string) => void;
  readonly onEnterMiniApp: (app?: MiniApp) => void;
  readonly onOpenTaskFromFeed: (task: Task) => void;
  readonly onOpenArtifact?: (
    artifactId: string,
    mode?: 'miniapp' | 'system' | 'link',
  ) => Promise<void> | void;
  readonly onTellBunny?: (text: string) => void;
  readonly onResolveCard: (value: string, payload?: RequestResolution) => void;
  readonly onDismissBtw: () => void;
  readonly onDraftChange: (next: string) => void;
  readonly onSend: (mode?: DeliveryMode) => void;
  readonly onDropFiles: (files: readonly File[]) => void;
  readonly onDeliveryModeChange: (mode: 'steer' | 'enqueue') => void;
  readonly onEditQueued?: (messageId: string, text: string) => Promise<boolean>;
  readonly onReorderQueued?: (messageIds: readonly string[]) => Promise<void>;
  readonly onDeleteQueued?: (messageId: string) => Promise<void>;
  readonly onPickAttachments?: () => void;
  readonly onRemoveAttachment: (attachmentId: string) => void;
  readonly onRemoveFolder: (folderId: string) => void;
  readonly onStopCurrent?: () => void;
  readonly onStopTask?: (taskId: string) => void;
  readonly onStopAll: () => void;
  readonly onPrepareTurnOver?: () => Promise<TurnOverConfirmation | undefined>;
  readonly onConfirmTurnOver?: (
    confirmation: TurnOverConfirmation,
  ) => Promise<TurnOverResult | undefined>;
  readonly onCancelTurnOver: () => void;
  readonly onDismissTurnOverError: () => void;
  readonly onSlashMenuOpen: () => void;
  readonly onExecuteSlashCommand: (
    command: CliSlashCommand,
    args: string,
  ) => Promise<void>;
  readonly onUnmatchedSlashCommand: (
    token: string,
    args: string,
  ) => Promise<void>;
}

export function ChatScreen({
  app,
  status,
  route,
  activeTaskCount,
  activePlugins,
  coreDisconnected,
  swarms,
  notice,
  conversationKey,
  messages,
  answers,
  board,
  cards,
  focusedMessageId,
  pendingCard,
  allowAlwaysByCardId,
  submittingCardId,
  btwCard,
  chatScroll,
  draft,
  draftSaveWarning,
  hasRealtime,
  busy,
  deliveryMode,
  queueMessages,
  attachments,
  folders,
  runningTasks,
  activeSegmentId,
  pendingTurnOver,
  turnOverError,
  effectiveSlashCommands,
  slashCommandsLoading,
  slashCommandsReady,
  lifecycleBusy,
  firstLaunchUnconfigured = false,
  onOpenAccountSettings,
  onSelectSuggestion,
  onExitMiniApp,
  onTogglePlugin,
  onOpenMiniAppPreview,
  onToggleTasks,
  onToggleMiniAppList,
  onOpenDrawer,
  onOpenHistory,
  onOpenPalette,
  onOpenSettings,
  onManualResync,
  onOpenSwarm,
  onDismissNoticeAndReturn,
  onEnterMiniApp,
  onOpenTaskFromFeed,
  onOpenArtifact,
  onTellBunny,
  onResolveCard,
  onDismissBtw,
  onDraftChange,
  onSend,
  onDropFiles,
  onDeliveryModeChange,
  onEditQueued,
  onReorderQueued,
  onDeleteQueued,
  onPickAttachments,
  onRemoveAttachment,
  onRemoveFolder,
  onStopCurrent,
  onStopTask,
  onStopAll,
  onPrepareTurnOver,
  onConfirmTurnOver,
  onCancelTurnOver,
  onDismissTurnOverError,
  onSlashMenuOpen,
  onExecuteSlashCommand,
  onUnmatchedSlashCommand,
}: ChatScreenProps) {
  const stores = useOptionalAppStores();
  const hasPluginChanges =
    app &&
    activePlugins.some(
      (plugin) => !plugin.own && plugin.active !== plugin.selected,
    );
  const hasPendingDecision =
    Boolean(pendingCard) || swarms.some((s) => s.pendingDecisions > 0);
  const headerStatus: AgentStatus =
    firstLaunchUnconfigured && !app && status.state === 'idle'
      ? { state: 'idle', label: COPY_GLOSSARY.firstLaunchStatusLabel }
      : status;

  return (
    <section className="chat">
      <ChatHeader
        app={app}
        status={headerStatus}
        hasPendingDecision={hasPendingDecision}
        route={route}
        activeTaskCount={activeTaskCount}
        activePlugins={activePlugins}
        onExitMiniApp={onExitMiniApp}
        onTogglePlugin={(id) => {
          if (pendingTurnOver) onCancelTurnOver();
          onTogglePlugin(id);
        }}
        pluginChangesBusy={lifecycleBusy}
        onApplyPlugins={
          hasPluginChanges &&
          stores &&
          hasRealtime &&
          onPrepareTurnOver &&
          onConfirmTurnOver
            ? () => stores.navigation.requestTurnOver(conversationKey)
            : undefined
        }
        onOpenMiniAppPreview={onOpenMiniAppPreview}
        onToggleTasks={onToggleTasks}
        onToggleMiniAppList={onToggleMiniAppList}
        onOpenDrawer={onOpenDrawer}
        onOpenHistory={onOpenHistory}
        onOpenPalette={onOpenPalette}
        onOpenSettings={onOpenSettings}
      />

      {coreDisconnected && (
        <div className="notice" role="alert">
          <span>{SERVICE_NAME}暂未连接，正在自动重连…</span>
          <Button
            variant="secondary"
            size="sm"
            className="ml-auto"
            onClick={onManualResync}
          >
            <RefreshCw className="size-3" aria-hidden="true" />
            <span>立即重连</span>
          </Button>
        </div>
      )}

      <SwarmStrip swarms={swarms} onOpenSwarm={onOpenSwarm} />

      {app && notice && (
        <Button
          variant="ghost"
          className="notice h-auto w-full justify-start rounded-none border-0"
          onClick={() => onDismissNoticeAndReturn(notice.id)}
        >
          <Rabbit className="size-4" aria-hidden="true" />
          <span>{notice.text}</span>
          <span className="ml-auto">返回 Bunny</span>
        </Button>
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
              enter={onEnterMiniApp}
              answers={answers}
              board={board}
              cards={cards}
              highlightedMessageId={focusedMessageId}
              firstLaunchUnconfigured={firstLaunchUnconfigured}
              onOpenAccountSettings={onOpenAccountSettings}
              onSelectSuggestion={onSelectSuggestion}
              onSelectTask={!app ? onOpenTaskFromFeed : undefined}
              onOpenArtifact={onOpenArtifact}
              onOpenDrawer={!app ? onOpenDrawer : undefined}
              onTellBunny={onTellBunny}
            />
            <MotionPresence initial={false}>
              {pendingCard && (
                <Request
                  key={pendingCard.id}
                  card={pendingCard}
                  resolve={onResolveCard}
                  allowAlwaysSupported={
                    pendingCard.kind === 'permission'
                      ? Boolean(allowAlwaysByCardId[pendingCard.id])
                      : false
                  }
                  submitting={submittingCardId === pendingCard.id}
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
                title="回到底部"
                aria-label="回到底部"
                initial={MOTION_FLOAT_INITIAL}
                animate={MOTION_FLOAT_ANIMATE}
                exit={MOTION_FLOAT_EXIT}
                transition={resolveTransition(MOTION_EASE_OUT)}
                onClick={() => chatScroll.scrollToBottom('smooth')}
              >
                <ArrowDown size={14} aria-hidden="true" />
                <span className="sr-only">回到底部</span>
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
            onDismiss={onDismissBtw}
          />
        )}
      </MotionPresence>

      {draftSaveWarning && (
        <p
          role="status"
          className="mx-auto w-full max-w-3xl px-4 text-xs text-warning"
        >
          {draftSaveWarning}
        </p>
      )}
      <Composer
        key={`composer-${conversationKey}`}
        conversationKey={conversationKey}
        value={draft}
        change={onDraftChange}
        send={onSend}
        detail={!!app}
        onDropFiles={onDropFiles}
        allowAttachmentOnlySend={hasRealtime}
        busy={busy}
        deliveryMode={deliveryMode}
        onDeliveryModeChange={onDeliveryModeChange}
        queue={queueMessages}
        onEditQueued={hasRealtime ? onEditQueued : undefined}
        onReorderQueued={hasRealtime ? onReorderQueued : undefined}
        onDeleteQueued={hasRealtime ? onDeleteQueued : undefined}
        attachments={attachments}
        folders={folders}
        onPickAttachments={hasRealtime ? onPickAttachments : undefined}
        onRemoveAttachment={onRemoveAttachment}
        onRemoveFolder={onRemoveFolder}
        runningTasks={runningTasks}
        onStopCurrent={hasRealtime ? onStopCurrent : undefined}
        onStopTask={hasRealtime ? onStopTask : undefined}
        onStopAll={onStopAll}
        onOpenHistory={onOpenHistory}
        onOpenModelSettings={onOpenAccountSettings}
        activeSegmentId={activeSegmentId}
        turnOverConfirmation={
          !app || hasPluginChanges ? pendingTurnOver : undefined
        }
        onPrepareTurnOver={hasRealtime ? onPrepareTurnOver : undefined}
        onConfirmTurnOver={hasRealtime ? onConfirmTurnOver : undefined}
        onCancelTurnOver={onCancelTurnOver}
        turnOverError={turnOverError}
        onDismissTurnOverError={onDismissTurnOverError}
        slashCommands={effectiveSlashCommands}
        slashCommandsLoading={slashCommandsLoading}
        slashCommandsReady={slashCommandsReady}
        onSlashMenuOpen={onSlashMenuOpen}
        onExecuteSlashCommand={onExecuteSlashCommand}
        onUnmatchedSlashCommand={onUnmatchedSlashCommand}
        lifecycleBusyExternal={lifecycleBusy}
        firstLaunchUnconfigured={firstLaunchUnconfigured}
      />
    </section>
  );
}
