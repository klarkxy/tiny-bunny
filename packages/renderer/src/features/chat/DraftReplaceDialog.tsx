import { ConfirmAlertDialog } from '@/components/ConfirmAlertDialog';
import {
  type AppStores,
  type ConversationKey,
  useConversationStore,
} from '@/stores';
import type { CurrentConversationMeta } from './useTurnOverAndCompact';

export interface PendingDraftReplaceState {
  readonly conversationKey: ConversationKey;
  readonly existingDraft: string;
  readonly nextDraft: string;
}

export interface DraftReplaceDialogProps {
  readonly pendingDraftReplace: PendingDraftReplaceState | null;
  readonly conversationKey: ConversationKey;
  readonly stores: AppStores;
  readonly getCurrentConversationMeta: () => CurrentConversationMeta;
  readonly notify: (message: string) => void;
}

export function DraftReplaceDialog({
  pendingDraftReplace,
  conversationKey,
  stores,
  getCurrentConversationMeta,
  notify,
}: DraftReplaceDialogProps) {
  const failed = useConversationStore((state) =>
    state.byKey[conversationKey]?.sends?.find(
      (send) => send.status === 'failed',
    ),
  );
  if (failed && pendingDraftReplace?.conversationKey !== conversationKey) {
    const resolve = (merge: boolean) => {
      if (conversationKey !== getCurrentConversationMeta().key) return;
      stores.conversation.resolveFailedDraft(
        conversationKey,
        failed.requestId,
        merge,
      );
      stores.navigation.requestComposerFocus(conversationKey);
    };
    return (
      <ConfirmAlertDialog
        key={failed.requestId}
        open
        title="上一条消息发送失败"
        description={
          <span className="flex flex-col gap-1.5">
            <span>
              可以把这条消息合并到当前草稿，或等发送成功且输入框为空时再恢复。
            </span>
            <span className="max-h-28 overflow-y-auto rounded-sm border border-border bg-secondary/70 px-2 py-1 text-xs break-all whitespace-pre-wrap text-foreground">
              {[
                failed.draft,
                ...failed.attachments.map((file) => file.name),
                ...failed.folders.map((folder) => folder.name),
              ]
                .filter(Boolean)
                .join('\n')}
            </span>
          </span>
        }
        destructive={false}
        confirmLabel="合并到当前草稿"
        cancelLabel="稍后恢复"
        onOpenChange={(open) => {
          if (!open) resolve(false);
        }}
        onConfirm={() => {
          resolve(true);
          return false;
        }}
      />
    );
  }
  return (
    <ConfirmAlertDialog
      open={Boolean(
        pendingDraftReplace &&
          pendingDraftReplace.conversationKey === conversationKey,
      )}
      onOpenChange={(open) => {
        if (!open) {
          const targetKey = pendingDraftReplace?.conversationKey;
          stores.conversation.setPendingDraftReplace(null);
          if (targetKey && targetKey === getCurrentConversationMeta().key) {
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
            <span className="max-h-20 overflow-y-auto rounded-sm border border-border bg-secondary/70 px-2 py-1 font-mono text-xs break-all whitespace-pre-wrap text-foreground">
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
  );
}
