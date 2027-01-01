import type {
  BoardTab,
  BunnyBridge,
  CliSlashCommand,
  CompactionResult,
  ConversationId,
} from '@tiny-bunny/shared-contract';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  type LatestRequestGuard,
  useLatestRequest,
} from '@/hooks/useLatestRequest';
import {
  classifyBtwScopeTransition,
  executeBtwFlow,
  isLocalBtwCommand,
  mergeLocalSlashCommands,
} from '@/lib/btw';
import { formatUserFacingError, SERVICE_NAME } from '@/lib/copy';
import { normalizeCommandName } from '@/SlashMenu';
import {
  type AppStores,
  type ConversationKey,
  useConversationStore,
} from '@/stores';
import { nextRequestId } from './chat-formatters';
import type { CurrentConversationMeta } from './useTurnOverAndCompact';

export interface UseSlashAndBtwArgs {
  readonly liveBridge: BunnyBridge;
  readonly stores: AppStores;
  readonly conversationKey: ConversationKey;
  readonly conversationId: ConversationId;
  readonly activeSegmentId: string;
  readonly navigationGuard: LatestRequestGuard;
  readonly getCurrentConversationMeta: () => CurrentConversationMeta;
  readonly handleCompact: (
    customInstructions?: string,
  ) => Promise<CompactionResult | undefined>;
  readonly refreshSnapshotFromCore: () => void;
  readonly handleOpenUsage: () => void;
  readonly handleOpenBoard: (tab: BoardTab) => void;
  readonly handleOpenSettings: () => void;
  readonly notify: (message: string) => void;
}

export function useSlashAndBtw({
  liveBridge,
  stores,
  conversationKey,
  conversationId,
  activeSegmentId,
  navigationGuard,
  getCurrentConversationMeta,
  handleCompact,
  refreshSnapshotFromCore,
  handleOpenUsage,
  handleOpenBoard,
  handleOpenSettings,
  notify,
}: UseSlashAndBtwArgs) {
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

  const slashLoadGuard = useLatestRequest();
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

  useEffect(() => {
    void conversationId;
    loadSlashCommands();
  }, [conversationId, loadSlashCommands]);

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
        notify(`当前${SERVICE_NAME}未提供快捷命令通道`);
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
          if (result.panel === 'usage') handleOpenUsage();
          else if (result.panel === 'tasks')
            handleOpenBoard(name === 'library' ? 'library' : 'tasks');
          else handleOpenSettings();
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
            '该操作需要二次确认，请使用输入栏更多操作中的「翻篇」或对应确认按钮操作',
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
        notify(formatUserFacingError(err, `执行 /${name} 失败`));
      }
    },
    [
      liveBridge,
      stores,
      getCurrentConversationMeta,
      handleCompact,
      handlePrefillSlashFromPalette,
      handleOpenUsage,
      handleOpenBoard,
      handleOpenSettings,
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

  return {
    loadSlashCommands,
    effectiveSlashCommands,
    slashCommandsLoading:
      slashCommandsLoading ||
      (slashCommandsStatus !== 'error' && !slashCommandsReadyForConversation),
    slashCommandsReady: slashCommandsReadyForConversation,
    handleDismissBtw,
    handlePrefillSlashFromPalette,
    handleExecuteSlashCommand,
    handleExecuteSlashCommandFromPalette,
    handleUnmatchedSlashCommand,
  };
}
