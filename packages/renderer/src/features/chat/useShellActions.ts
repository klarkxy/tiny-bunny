import type {
  BoardTab,
  BunnyBridge,
  FolderRef,
  HistoryEntryContext,
  HistoryLocationRef,
  HistorySearchOptions,
  MiniApp,
  SettingsChange,
  Settings as SettingsData,
  SwarmSummary,
  Task,
} from '@tiny-bunny/shared-contract';
import { type MutableRefObject, useCallback, useRef } from 'react';
import type {
  HistoryJumpOutcome,
  HistoryLocateResult,
} from '@/features/drawer/history-types';
import type { SwarmPanelTab } from '@/features/swarm/swarm-helpers';
import type { LatestRequestGuard } from '@/hooks/useLatestRequest';
import {
  type AppStores,
  type SettingsSection,
  type ShellLifecycleController,
  toConversationKey,
} from '@/stores';
import { extractMessageIdFromHistoryEntryId } from './chat-formatters';

export interface UseShellActionsArgs {
  readonly liveBridge: BunnyBridge;
  readonly stores: AppStores;
  readonly lifecycleRef: MutableRefObject<ShellLifecycleController | null>;
  readonly navigationGuard: LatestRequestGuard;
  readonly scrollFeedToBottom: (behavior?: ScrollBehavior) => void;
  readonly notify: (message: string) => void;
}

export function useShellActions({
  liveBridge,
  stores,
  lifecycleRef,
  navigationGuard,
  scrollFeedToBottom,
  notify,
}: UseShellActionsArgs) {
  const miniAppOpenChainRef = useRef<Promise<void>>(Promise.resolve());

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
  }, [liveBridge, stores, lifecycleRef]);

  const handleExtensionsUpdated = useCallback(() => {
    stores.extensions.markUpdated();
    void refreshSettingsFromCore();
    refreshSnapshotFromCore();
  }, [stores, refreshSettingsFromCore, refreshSnapshotFromCore]);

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
                  [targetApp.id]: { ...existingDetail, activeArtifact },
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

  // History actions (including WP-E4 hide from Pure History)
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

  const handleDeleteHistoryEntry = useCallback(
    async (entryId: string): Promise<boolean> => {
      try {
        await stores.history.hideEntry(liveBridge, stores.shell, entryId);
        notify('已从纯净历史中隐藏（原始运行记录仍保留在本地）');
        return true;
      } catch (err) {
        notify(err instanceof Error ? err.message : '隐藏历史条目失败');
        return false;
      }
    },
    [liveBridge, stores, notify],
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

  // Settings & folder grants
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

  // Navigation helpers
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

  const handleOpenWorkersSettings = useCallback(() => {
    navigationGuard.invalidate();
    stores.navigation.openSettings('advanced', { advancedTab: 'workers' });
  }, [navigationGuard, stores]);

  const handleOpenBoard = useCallback(
    (tab: BoardTab) => {
      navigationGuard.invalidate();
      stores.navigation.openBoardTab(tab);
    },
    [navigationGuard, stores],
  );

  const handleOpenSettings = useCallback(
    (section?: SettingsSection) => {
      navigationGuard.invalidate();
      stores.navigation.openSettings(section);
    },
    [navigationGuard, stores],
  );

  const handleOpenHistory = useCallback(() => {
    navigationGuard.invalidate();
    stores.navigation.openHistory();
  }, [navigationGuard, stores]);

  const handleOpenUsage = useCallback(() => {
    navigationGuard.invalidate();
    stores.navigation.openUsageDrawer();
  }, [navigationGuard, stores]);

  const handleReadTaskMessages = useCallback(
    (sessionId: string) => liveBridge.readMessages(sessionId),
    [liveBridge],
  );

  const handleOpenTaskFromFeed = useCallback(
    (task: Task) => {
      stores.navigation.selectTask(task.id);
    },
    [stores],
  );

  const handleFocusPendingCard = useCallback(() => {
    navigationGuard.invalidate();
    stores.navigation.navigateChat();
    window.setTimeout(() => {
      scrollFeedToBottom('smooth');
    }, 30);
  }, [stores, navigationGuard, scrollFeedToBottom]);

  return {
    refreshSettingsFromCore,
    refreshSnapshotFromCore,
    handleExtensionsUpdated,
    enter,
    handleRetryMiniApp,
    handleOpenMiniAppFromSettings,
    handleOpenArtifact,
    handleSearchHistory,
    handleQueryHistory,
    handleLoadMoreHistory,
    handleLocateHistory,
    handleDeleteHistoryEntry,
    handleJumpToHistory,
    handleChooseAndGrantFolder,
    handleUpdateAuthorizedFolderAccess,
    handleRevokeAuthorizedFolder,
    handleSettingsChange,
    handleUpdatePreferences,
    handlePanelRefreshSwarmList,
    handleSwarmSummariesMutation,
    handleOpenSwarmPanel,
    handleOpenWorkersSettings,
    handleOpenBoard,
    handleOpenSettings,
    handleOpenHistory,
    handleOpenUsage,
    handleReadTaskMessages,
    handleOpenTaskFromFeed,
    handleFocusPendingCard,
  };
}
