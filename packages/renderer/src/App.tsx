import type {
  AgentStatus,
  BunnyBridge,
  ChatMessage,
  ConversationId,
  PluginSelection,
  QueuedMessage,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { Rabbit } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useViewFocusRestore } from '@/AccessiblePrimitives';
import { CommandPalette } from '@/components/CommandPalette';
import { emitToastNotification, ToasterHost } from '@/components/ToasterHost';
import { PortalContainerProvider } from '@/components/ui/portal-container';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  BridgeProvider,
  type BunnyShellHost,
  useBridge,
  useShellHost,
} from '@/context/BridgeContext';
import { DraftReplaceDialog } from '@/features/chat/DraftReplaceDialog';
import { useComposerAndCards } from '@/features/chat/useComposerAndCards';
import { useShellActions } from '@/features/chat/useShellActions';
import { useShellLifecycle } from '@/features/chat/useShellLifecycle';
import { useSlashAndBtw } from '@/features/chat/useSlashAndBtw';
import {
  type CurrentConversationMeta,
  useTurnOverAndCompact,
} from '@/features/chat/useTurnOverAndCompact';
import { escapeCssAttrValue } from '@/features/drawer/history-types';
import { useLatestRequest } from '@/hooks/useLatestRequest';
import { MotionRoot } from '@/lib/motion';
import { useChatStickToBottom } from '@/lib/use-chat-scroll';
import { ChatScreen } from '@/screens/ChatScreen';
import { DrawerScreen } from '@/screens/DrawerScreen';
import { MiniAppScreen } from '@/screens/MiniAppScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { TasksScreen } from '@/screens/TasksScreen';
import {
  type AppStores,
  type ConversationKey,
  createAppStores,
  DEFAULT_CONV_LOCAL,
  deriveLayoutMode,
  getActiveAppId,
  isSwarmRoute,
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
} from '@/stores';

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

function BridgeUnavailableView() {
  return (
    <main data-theme="system">
      <section className="bridge-error-shell" role="alert">
        <span className="tb-app-avatar">
          <Rabbit className="size-5" aria-hidden="true" />
        </span>
        <strong className="text-xl font-semibold text-foreground">
          Tiny Bunny
        </strong>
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

  const [toastAnnouncement, setToastAnnouncement] = useState('');
  const [portalLayerEl, setPortalLayerEl] = useState<HTMLDivElement | null>(
    null,
  );
  const toastTimerRef = useRef<number | undefined>(undefined);
  const lifecycleRef = useRef<ShellLifecycleController | null>(null);
  const swarmHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const lastOpenedSwarmIdRef = useRef<string | null>(null);
  const navigationGuard = useLatestRequest();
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
  const swarmOpen = isSwarmRoute(route);
  const { captureTrigger: captureSwarmTrigger } = useViewFocusRestore({
    active: swarmOpen,
    targetRef: swarmHeadingRef,
    resolveTrigger: () => {
      if (typeof document === 'undefined') return null;
      const lastId = lastOpenedSwarmIdRef.current;
      if (lastId) {
        const row = document.querySelector<HTMLElement>(
          `[data-swarm-row-id="${escapeCssAttrValue(lastId)}"]`,
        );
        if (row) return row;
      }
      return (
        document.querySelector<HTMLElement>(
          '[data-testid="tasks-open-swarm-btn"]',
        ) ??
        document.querySelector<HTMLElement>(
          '[data-swarm-action="open-panel"]',
        ) ??
        document.querySelector<HTMLElement>('[data-testid="tasks-list-view"]')
      );
    },
  });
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
  const queueMessages: readonly QueuedMessage[] =
    convLocal.queue?.messages ?? EMPTY_QUEUE;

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
      if (id && name && !map.has(id)) map.set(id, name);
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
  const activeSwarmCount = useMemo(
    () => swarmSummaries.filter((s) => s.status === 'active').length,
    [swarmSummaries],
  );
  const activeTaskCount = runningTasks.length + activeSwarmCount;
  const notice = liveShell.notices.find(
    (n) =>
      !handled.includes(n.id) &&
      (n.target.kind !== 'request' || !answers[n.target.requestId]),
  );

  const getCurrentConversationMeta =
    useCallback((): CurrentConversationMeta => {
      const shell = stores.shell.getState().shell;
      const currentRoute = stores.navigation.getState().route;
      const currentAppId = getActiveAppId(currentRoute);
      const currentApp = currentAppId
        ? shell.board.miniapps.find((a) => a.id === currentAppId)
        : undefined;
      const currentDetail = currentApp
        ? shell.details[currentApp.id]
        : undefined;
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

  const {
    getScrollElement: getFeedScrollElement,
    scrollToBottom: scrollFeedToBottom,
    stopScroll: stopFeedScroll,
  } = chatScroll;

  useShellLifecycle({
    liveBridge,
    shellHost,
    stores,
    lifecycleRef,
    layoutMode,
    conversationKey,
    conversationId,
    focusedMessageId,
    pendingCardId: card?.id,
    messages,
    getFeedScrollElement,
    scrollFeedToBottom,
    stopFeedScroll,
  });

  const shellActions = useShellActions({
    liveBridge,
    stores,
    lifecycleRef,
    navigationGuard,
    scrollFeedToBottom,
    notify,
  });

  const turnOverAndCompact = useTurnOverAndCompact({
    liveBridge,
    stores,
    lifecycleRef,
    getCurrentConversationMeta,
    notify,
  });

  const slashAndBtw = useSlashAndBtw({
    liveBridge,
    stores,
    conversationKey,
    conversationId,
    activeSegmentId,
    navigationGuard,
    getCurrentConversationMeta,
    handleCompact: turnOverAndCompact.handleCompact,
    refreshSnapshotFromCore: shellActions.refreshSnapshotFromCore,
    handleOpenUsage: shellActions.handleOpenUsage,
    handleOpenBoard: shellActions.handleOpenBoard,
    handleOpenSettings: shellActions.handleOpenSettings,
    notify,
  });

  const composerAndCards = useComposerAndCards({
    liveBridge,
    shellHost,
    stores,
    app,
    activePlugins,
    pendingCard: card,
    submittingCardId,
    navigationGuard,
    getCurrentConversationMeta,
    notify,
  });

  const handleToggleTasks = useCallback(() => {
    if (stores.navigation.getState().route.kind === 'tasks') {
      stores.navigation.closePanel();
    } else {
      stores.navigation.openTasks();
    }
  }, [stores]);

  const handleToggleMiniAppList = useCallback(() => {
    const cur = stores.navigation.getState().route;
    if (cur.kind === 'miniapp' && !cur.appId) {
      stores.navigation.closePanel();
    } else {
      stores.navigation.openMiniAppList();
    }
  }, [stores]);

  const handleDismissNoticeAndReturn = useCallback(
    (noticeId: string) => {
      void liveBridge
        .markNoticeRead(noticeId)
        .then(() => stores.conversation.markNoticeHandled(noticeId))
        .catch(() => undefined);
      shellActions.enter();
    },
    [liveBridge, stores, shellActions],
  );

  const handleTriggerTurnOverFromPalette = useCallback(() => {
    const { key: targetKey } = getCurrentConversationMeta();
    stores.navigation.closePanel();
    stores.navigation.requestTurnOver(targetKey);
  }, [stores, getCurrentConversationMeta]);

  const handleChangeThemeFromPalette = useCallback(
    (nextTheme: SettingsData['preferences']['theme']) => {
      void shellActions.handleUpdatePreferences({ theme: nextTheme });
    },
    [shellActions],
  );

  const handleNavigateChatFromPalette = useCallback(() => {
    shellActions.enter(undefined);
    stores.navigation.requestComposerFocus('bunny');
  }, [shellActions, stores]);

  const handleSelectTask = useCallback(
    (taskId: string | null) => {
      stores.navigation.selectTask(taskId);
    },
    [stores],
  );

  const handleOpenSwarmById = useCallback(
    (swarmId?: string, trigger?: HTMLElement) => {
      lastOpenedSwarmIdRef.current = swarmId ?? null;
      captureSwarmTrigger(trigger);
      shellActions.handleOpenSwarmPanel(swarmId ? { swarmId } : undefined);
    },
    [captureSwarmTrigger, shellActions.handleOpenSwarmPanel],
  );

  const handleOpenSwarmFromShell = useCallback(
    (options?: {
      readonly swarmId?: string;
      readonly tab?: 'members' | 'board' | 'decisions';
    }) => {
      lastOpenedSwarmIdRef.current = options?.swarmId ?? null;
      captureSwarmTrigger();
      shellActions.handleOpenSwarmPanel(options);
    },
    [captureSwarmTrigger, shellActions.handleOpenSwarmPanel],
  );

  const handleBackToTasksList = useCallback(() => {
    stores.navigation.openTasks();
  }, [stores]);

  const handleOpenDrawerLibrary = useCallback(() => {
    stores.navigation.openDrawer('library');
  }, [stores]);

  const handleChangeDrawerView = useCallback(
    (nextView: 'library' | 'history') => {
      stores.navigation.openDrawer(nextView);
    },
    [stores],
  );

  const handleClosePanel = useCallback(() => {
    stores.navigation.closePanel();
  }, [stores]);

  const handleBackFromMiniApp = useCallback(() => {
    stores.navigation.setMiniAppPreview(false);
  }, [stores]);

  const handleOpenMiniAppPreview = useCallback(() => {
    stores.navigation.setMiniAppPreview(true);
  }, [stores]);

  const handleOpenInstallApps = useCallback(() => {
    stores.navigation.openSettings('apps');
  }, [stores]);

  const handleSelectSettingsSection = useCallback(
    (nextSection: 'account' | 'apps' | 'folders' | 'look' | 'advanced') => {
      stores.navigation.openSettings(nextSection);
    },
    [stores],
  );

  const handleExitMiniApp = useCallback(() => {
    shellActions.enter();
  }, [shellActions.enter]);

  const handleOpenPalette = useCallback(() => {
    stores.navigation.setOverlay('palette');
    slashAndBtw.loadSlashCommands();
  }, [stores, slashAndBtw.loadSlashCommands]);

  const handleOpenSettingsDefault = useCallback(() => {
    stores.navigation.openSettings();
  }, [stores]);

  const handleManualResync = useCallback(() => {
    lifecycleRef.current?.resync('manual');
  }, []);

  const renderRightScreen = () => {
    switch (route.kind) {
      case 'chat':
        return null;
      case 'tasks':
        return (
          <TasksScreen
            board={liveShell.board}
            pendingCards={pending}
            swarms={swarmSummaries}
            selectedTaskId={selectedTaskId}
            isSwarmView={swarmOpen}
            swarmId={route.swarmId}
            swarmTab={route.swarmTab}
            swarmHeadingRef={swarmHeadingRef}
            liveOccupancy={liveWorkerOccupancy}
            providers={liveShell.settings.models.providers}
            enter={shellActions.enter}
            onSelectTask={handleSelectTask}
            onOpenSwarm={handleOpenSwarmById}
            onBackToTasksList={handleBackToTasksList}
            onOpenDrawer={handleOpenDrawerLibrary}
            onOpenWorkersSettings={shellActions.handleOpenWorkersSettings}
            onSwarmsUpdated={shellActions.handleSwarmSummariesMutation}
            onRefreshSwarmList={shellActions.handlePanelRefreshSwarmList}
            onReadTaskMessages={shellActions.handleReadTaskMessages}
            onOpenArtifact={
              liveBridge.openArtifact
                ? shellActions.handleOpenArtifact
                : undefined
            }
            onStopTask={
              hasRealtime ? composerAndCards.handleStopTask : undefined
            }
            onFocusPendingCard={shellActions.handleFocusPendingCard}
            onTellBunny={composerAndCards.handleTellBunny}
            onClose={handleClosePanel}
            onNotify={notify}
          />
        );
      case 'drawer':
        return (
          <DrawerScreen
            view={route.view ?? 'library'}
            board={liveShell.board}
            history={historyState.history}
            historyPage={hasQueryHistory ? historyState.historyPage : undefined}
            historyLoadingMore={historyState.loadingMore}
            historyQueryPending={historyState.queryPending}
            historyError={historyState.error}
            activeProjectId={activeProjectId}
            projectLabelsById={projectLabelsById}
            enter={shellActions.enter}
            onSearch={shellActions.handleSearchHistory}
            onQueryHistory={
              hasQueryHistory ? shellActions.handleQueryHistory : undefined
            }
            onLoadMoreHistory={
              hasQueryHistory ? shellActions.handleLoadMoreHistory : undefined
            }
            onLocateHistory={
              hasLocateHistory ? shellActions.handleLocateHistory : undefined
            }
            onJumpToHistory={
              hasLocateHistory ? shellActions.handleJumpToHistory : undefined
            }
            onDeleteHistoryEntry={
              liveBridge.deleteHistoryEntry
                ? shellActions.handleDeleteHistoryEntry
                : undefined
            }
            onOpenArtifact={
              liveBridge.openArtifact
                ? shellActions.handleOpenArtifact
                : undefined
            }
            onTellBunny={composerAndCards.handleTellBunny}
            onChangeView={handleChangeDrawerView}
            onClose={handleClosePanel}
          />
        );
      case 'miniapp':
        return (
          <MiniAppScreen
            app={app}
            board={liveShell.board}
            activeArtifact={appDetail?.activeArtifact}
            onEnterMiniApp={shellActions.enter}
            onBackFromMiniApp={handleBackFromMiniApp}
            onRetryOpen={shellActions.handleRetryMiniApp}
            onTellBunny={composerAndCards.handleTellBunny}
            onOpenInstallApps={handleOpenInstallApps}
            onClose={handleClosePanel}
          />
        );
      case 'settings':
        return (
          <SettingsScreen
            visible
            section={route.section ?? 'account'}
            advancedTab={route.advancedTab}
            onSelectSection={handleSelectSettingsSection}
            close={handleClosePanel}
            theme={activeTheme}
            settings={liveShell.settings}
            onChange={shellActions.handleSettingsChange}
            onUpdatePreferences={shellActions.handleUpdatePreferences}
            liveOccupancy={liveWorkerOccupancy}
            activeConversationId={conversationId}
            onChooseAndGrantFolder={shellActions.handleChooseAndGrantFolder}
            onUpdateFolderAccess={
              shellActions.handleUpdateAuthorizedFolderAccess
            }
            onRevokeFolder={shellActions.handleRevokeAuthorizedFolder}
            onNotify={notify}
            onAccountUpdated={shellActions.refreshSettingsFromCore}
            onExtensionsUpdated={shellActions.handleExtensionsUpdated}
            onSkillsChanged={slashAndBtw.loadSlashCommands}
            onOpenMiniApp={shellActions.handleOpenMiniAppFromSettings}
          />
        );
    }
  };

  return (
    <PortalContainerProvider
      container={portalLayerEl}
      isDeskMode={isDeskLayout}
    >
      <TooltipProvider delayDuration={300}>
        <main
          data-theme={activeTheme}
          className={[
            layoutMode === 'desk'
              ? 'desk'
              : layoutMode === 'expanded'
                ? 'expanded'
                : '',
            route.kind === 'settings' ? 'with-settings' : '',
            preview ? 'peek' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          <ChatScreen
            app={app}
            status={status}
            route={route}
            activeTaskCount={activeTaskCount}
            activePlugins={activePlugins}
            coreDisconnected={coreDisconnected}
            swarms={swarmSummaries}
            notice={notice}
            conversationKey={conversationKey}
            messages={messages}
            answers={answers}
            board={liveShell.board}
            cards={liveShell.cards}
            focusedMessageId={focusedMessageId}
            pendingCard={card}
            allowAlwaysByCardId={allowAlwaysByCardId}
            submittingCardId={submittingCardId}
            btwCard={btwCard}
            chatScroll={chatScroll}
            draft={convLocal.draft}
            hasRealtime={hasRealtime}
            busy={busy}
            deliveryMode={convLocal.deliveryMode}
            queueMessages={queueMessages}
            attachments={convLocal.attachments}
            folders={convLocal.folders}
            runningTasks={runningTasks}
            activeSegmentId={activeSegmentId}
            pendingTurnOver={convLocal.turnOverConfirmation}
            turnOverError={convLocal.turnOverError}
            effectiveSlashCommands={slashAndBtw.effectiveSlashCommands}
            slashCommandsLoading={slashAndBtw.slashCommandsLoading}
            slashCommandsReady={slashAndBtw.slashCommandsReady}
            lifecycleBusy={convLocal.lifecycleBusy}
            onExitMiniApp={handleExitMiniApp}
            onTogglePlugin={composerAndCards.togglePlugin}
            onOpenMiniAppPreview={handleOpenMiniAppPreview}
            onToggleTasks={handleToggleTasks}
            onToggleMiniAppList={handleToggleMiniAppList}
            onOpenDrawer={handleOpenDrawerLibrary}
            onOpenHistory={shellActions.handleOpenHistory}
            onOpenPalette={handleOpenPalette}
            onOpenSettings={handleOpenSettingsDefault}
            onManualResync={handleManualResync}
            onOpenSwarm={handleOpenSwarmFromShell}
            onDismissNoticeAndReturn={handleDismissNoticeAndReturn}
            onEnterMiniApp={shellActions.enter}
            onOpenTaskFromFeed={shellActions.handleOpenTaskFromFeed}
            onOpenArtifact={
              liveBridge.openArtifact
                ? shellActions.handleOpenArtifact
                : undefined
            }
            onTellBunny={composerAndCards.handleTellBunny}
            onResolveCard={composerAndCards.handleResolveCard}
            onDismissBtw={slashAndBtw.handleDismissBtw}
            onDraftChange={composerAndCards.handleDraftChange}
            onSend={composerAndCards.send}
            onDropFiles={composerAndCards.handleDropFiles}
            onDeliveryModeChange={composerAndCards.handleDeliveryModeChange}
            onEditQueued={composerAndCards.handleEditQueued}
            onReorderQueued={composerAndCards.handleReorderQueued}
            onDeleteQueued={composerAndCards.handleDeleteQueued}
            onPickAttachments={composerAndCards.handlePickAttachments}
            onRemoveAttachment={composerAndCards.handleRemoveAttachment}
            onRemoveFolder={composerAndCards.handleRemoveFolder}
            onStopCurrent={composerAndCards.handleStopCurrent}
            onStopTask={composerAndCards.handleStopTask}
            onStopAll={composerAndCards.handleStopAll}
            onCompact={turnOverAndCompact.handleCompact}
            onPrepareTurnOver={turnOverAndCompact.handlePrepareTurnOver}
            onConfirmTurnOver={turnOverAndCompact.handleConfirmTurnOver}
            onCancelTurnOver={turnOverAndCompact.handleCancelTurnOver}
            onDismissTurnOverError={
              turnOverAndCompact.handleDismissTurnOverError
            }
            onSlashMenuOpen={slashAndBtw.loadSlashCommands}
            onExecuteSlashCommand={slashAndBtw.handleExecuteSlashCommand}
            onUnmatchedSlashCommand={slashAndBtw.handleUnmatchedSlashCommand}
          />

          {renderRightScreen()}

          <CommandPalette
            open={overlay === 'palette'}
            onOpenChange={(open) =>
              stores.navigation.setOverlay(open ? 'palette' : null)
            }
            slashCommands={slashAndBtw.effectiveSlashCommands}
            slashCommandsLoading={slashAndBtw.slashCommandsLoading}
            miniapps={liveShell.board.miniapps}
            activeApp={app}
            activeTheme={activeTheme}
            busy={busy}
            lifecycleBusy={convLocal.lifecycleBusy}
            hasRunningTasks={runningTasks.length > 0}
            onExecuteSlashCommand={
              slashAndBtw.handleExecuteSlashCommandFromPalette
            }
            onPrefillSlashCommand={slashAndBtw.handlePrefillSlashFromPalette}
            onNavigateChat={handleNavigateChatFromPalette}
            onOpenBoard={shellActions.handleOpenBoard}
            onOpenSwarm={() => handleOpenSwarmFromShell()}
            onOpenWorkers={shellActions.handleOpenWorkersSettings}
            onOpenHistory={shellActions.handleOpenHistory}
            onOpenUsage={shellActions.handleOpenUsage}
            onOpenSettings={() => shellActions.handleOpenSettings()}
            onEnterMiniApp={shellActions.enter}
            onChangeTheme={handleChangeThemeFromPalette}
            onCompact={
              hasRealtime
                ? () => void turnOverAndCompact.handleCompact()
                : undefined
            }
            onTurnOver={
              hasRealtime ? handleTriggerTurnOverFromPalette : undefined
            }
            onChooseAndGrantFolder={() =>
              void shellActions.handleChooseAndGrantFolder()
            }
            onPickAttachments={
              hasRealtime ? composerAndCards.handlePickAttachments : undefined
            }
            onStopCurrent={
              hasRealtime ? composerAndCards.handleStopCurrent : undefined
            }
            onStopAll={composerAndCards.handleStopAll}
            onOpenRefresh={slashAndBtw.loadSlashCommands}
          />

          <DraftReplaceDialog
            pendingDraftReplace={pendingDraftReplace}
            conversationKey={conversationKey}
            stores={stores}
            getCurrentConversationMeta={getCurrentConversationMeta}
            notify={notify}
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
