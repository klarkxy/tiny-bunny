import { ConfirmAlertDialog } from '@/components/ConfirmAlertDialog';
import type { AppStores, ConversationKey } from '@/stores';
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
