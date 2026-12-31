import type {
  AttachmentRef,
  BunnyBridge,
  ConversationId,
  DeliveryMode,
  FolderRef,
  InlineCard,
  MiniApp,
  PluginSelection,
} from '@tiny-bunny/shared-contract';
import { useCallback, useEffect } from 'react';
import type { RequestResolution } from '@/Chat';
import type { BunnyShellHost } from '@/context/BridgeContext';
import type { LatestRequestGuard } from '@/hooks/useLatestRequest';
import type { AppStores, ConversationKey } from '@/stores';
import { nextRequestId } from './chat-formatters';
import type { CurrentConversationMeta } from './useTurnOverAndCompact';

export interface UseComposerAndCardsArgs {
  readonly liveBridge: BunnyBridge;
  readonly shellHost?: BunnyShellHost;
  readonly stores: AppStores;
  readonly app?: MiniApp;
  readonly activePlugins: readonly PluginSelection[];
  readonly pendingCard?: InlineCard;
  readonly submittingCardId?: string;
  readonly navigationGuard: LatestRequestGuard;
  readonly getCurrentConversationMeta: () => CurrentConversationMeta;
  readonly notify: (message: string) => void;
}

export function useComposerAndCards({
  liveBridge,
  shellHost,
  stores,
  app,
  activePlugins,
  pendingCard,
  submittingCardId,
  navigationGuard,
  getCurrentConversationMeta,
  notify,
}: UseComposerAndCardsArgs) {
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
      if (!text && sendAttachments.length === 0) return;

      const effectiveMode: DeliveryMode =
        requestedMode ?? (currentBusy ? conv.deliveryMode : 'send');
      stores.conversation.clearComposerInputs(targetKey);

      const restoreOnFailure = (err: unknown) => {
        if (text) stores.conversation.prependDraftOnFailure(targetKey, text);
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
          { expectedRevision: current.revision },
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

  const togglePlugin = useCallback(
    (pluginId: string) => {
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
    },
    [app, activePlugins, liveBridge, stores, notify],
  );

  const cardId = pendingCard?.id;
  const cardKind = pendingCard?.kind;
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

  const handleResolveCard = useCallback(
    (result: string, payload?: RequestResolution) => {
      if (!pendingCard || !payload || submittingCardId === pendingCard.id) {
        return;
      }
      const targetCardId = pendingCard.id;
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
    },
    [pendingCard, submittingCardId, liveBridge, stores, notify],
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

  return {
    send,
    handleEditQueued,
    handleReorderQueued,
    handleDeleteQueued,
    handleStopCurrent,
    handleStopTask,
    handleStopAll,
    handlePickAttachments,
    handleRemoveAttachment,
    handleRemoveFolder,
    handleDraftChange,
    handleDeliveryModeChange,
    handleDropFiles,
    togglePlugin,
    handleResolveCard,
    handleTellBunny,
  };
}
