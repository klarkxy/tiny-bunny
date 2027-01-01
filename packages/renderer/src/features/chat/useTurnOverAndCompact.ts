import type {
  BunnyBridge,
  ChatMessage,
  CompactionResult,
  ConversationId,
  MiniApp,
  PluginSelection,
  TurnOverConfirmation,
  TurnOverResult,
} from '@tiny-bunny/shared-contract';
import { type MutableRefObject, useCallback } from 'react';
import { formatUserFacingError, SERVICE_NAME } from '@/lib/copy';
import type {
  AppStores,
  ConversationKey,
  ShellLifecycleController,
} from '@/stores';
import {
  formatCompactionResult,
  formatTurnOverFailure,
} from './chat-formatters';

export interface CurrentConversationMeta {
  readonly app?: MiniApp;
  readonly key: ConversationKey;
  readonly conversationId: ConversationId;
  readonly segmentId: string;
  readonly busy: boolean;
  readonly messages: readonly ChatMessage[];
  readonly plugins: readonly PluginSelection[];
}

export interface UseTurnOverAndCompactArgs {
  readonly liveBridge: BunnyBridge;
  readonly stores: AppStores;
  readonly lifecycleRef: MutableRefObject<ShellLifecycleController | null>;
  readonly getCurrentConversationMeta: () => CurrentConversationMeta;
  readonly notify: (message: string) => void;
}

/**
 * Strictly two-step prepare+confirm turn-over (WP-E2) and manual context compaction.
 */
export function useTurnOverAndCompact({
  liveBridge,
  stores,
  lifecycleRef,
  getCurrentConversationMeta,
  notify,
}: UseTurnOverAndCompactArgs) {
  const handleCompact = useCallback(
    async (
      customInstructions?: string,
    ): Promise<CompactionResult | undefined> => {
      const { key: targetKey, conversationId: targetConvId } =
        getCurrentConversationMeta();
      const trimmed = customInstructions?.trim() || undefined;
      const realtime = liveBridge.realtime;
      if (!realtime) {
        notify(`当前${SERVICE_NAME}暂不支持手动压缩上下文`);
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
        notify(formatUserFacingError(err, '压缩上下文失败，原对话已保留'));
        return { status: 'failed', code: 'compaction-failed' };
      } finally {
        stores.conversation.setLifecycleBusy(targetKey, false);
      }
    },
    [liveBridge, stores, getCurrentConversationMeta, notify],
  );

  const handlePrepareTurnOver = useCallback(async (): Promise<
    TurnOverConfirmation | undefined
  > => {
    const { key: targetKey, conversationId: targetConversationId } =
      getCurrentConversationMeta();
    stores.conversation.setTurnOverError(targetKey, undefined);
    const realtime = liveBridge.realtime;
    if (!realtime) {
      const message = `当前${SERVICE_NAME}暂不支持开始新对话。`;
      stores.conversation.setTurnOverError(targetKey, message);
      notify(message);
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
    } catch {
      stores.conversation.setTurnOverConfirmation(targetKey, undefined);
      const message = '暂时无法开始新对话，当前内容已保留，请稍后重试。';
      stores.conversation.setTurnOverError(targetKey, message);
      notify(message);
      return undefined;
    } finally {
      stores.conversation.setLifecycleBusy(targetKey, false);
    }
  }, [liveBridge, stores, getCurrentConversationMeta, notify]);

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
        const message = '确认已失效，请重新确认。';
        stores.conversation.setTurnOverError(targetKey, message);
        notify(message);
        return undefined;
      }
      if (expectedConfirmation.segmentId !== currentSegmentId) {
        const message = formatTurnOverFailure('stale-segment');
        stores.conversation.setTurnOverError(targetKey, message);
        notify(message);
        return undefined;
      }
      if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
        const message = formatTurnOverFailure('confirmation-expired');
        stores.conversation.setTurnOverError(targetKey, message);
        notify(message);
        return undefined;
      }

      const realtime = liveBridge.realtime;
      if (!realtime) {
        const message = `当前${SERVICE_NAME}暂不支持开始新对话。`;
        stores.conversation.setTurnOverError(targetKey, message);
        notify(message);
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
            targetAppId
              ? '已应用插件更改并开始新对话'
              : hadMessages
                ? '已归档原话和最终答复，翻到新的一页'
                : '已翻到新的一页',
          );
        } else {
          const message = formatTurnOverFailure(result.code);
          stores.conversation.setTurnOverError(targetKey, message);
          notify(message);
        }
        return result;
      } catch {
        notify('响应超时或连接中断，正在核实是否已开始新对话…');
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
            notify('已开始新对话');
          } else {
            const message = '未能开始新对话，原对话已保留，可稍后重试。';
            stores.conversation.setTurnOverError(targetKey, message);
            notify(message);
          }
        } catch {
          const message = `与${SERVICE_NAME}连接中断，请恢复连接后核对是否已开始新对话。`;
          stores.conversation.setTurnOverError(targetKey, message);
          notify(message);
        }
        return undefined;
      } finally {
        stores.conversation.setLifecycleBusy(targetKey, false);
      }
    },
    [liveBridge, stores, lifecycleRef, getCurrentConversationMeta, notify],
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

  return {
    handleCompact,
    handlePrepareTurnOver,
    handleConfirmTurnOver,
    handleCancelTurnOver,
    handleDismissTurnOverError,
  };
}
