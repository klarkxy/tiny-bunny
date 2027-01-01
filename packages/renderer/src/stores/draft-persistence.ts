import type {
  BunnyBridge,
  ConversationDraft,
} from '@tiny-bunny/shared-contract';
import {
  type ConversationKey,
  type ConversationStore,
  DEFAULT_CONV_LOCAL,
} from './conversation-store';

export function connectDrafts(
  store: ConversationStore,
  bridge: NonNullable<BunnyBridge['drafts']>,
  entries: readonly ConversationDraft[],
) {
  // Hydrate before mounting any composer or fetching detail drafts. An interrupted
  // request has no live promise, so offer its text for manual recovery only.
  for (const {
    key,
    draft,
    sends,
    detailDraft,
    previousDetailDraft,
  } of entries) {
    const remaining = [...sends];
    const restored = draft || remaining.pop()?.draft || '';
    store.setState((state) => ({
      ...state,
      byKey: {
        ...state.byKey,
        [key]: {
          ...DEFAULT_CONV_LOCAL,
          draft: restored,
          detailDraft,
          previousDetailDraft,
          sends: remaining.map(({ requestId, draft }) => ({
            requestId,
            draft,
            status: 'failed' as const,
            attachments: [],
            folders: [],
          })),
        },
      },
    }));
  }
  return store.subscribe(({ byKey }, previous) => {
    if (byKey === previous.byKey) return;
    for (const key of Object.keys({
      ...previous.byKey,
      ...byKey,
    }) as ConversationKey[]) {
      const prev = previous.byKey[key] ?? DEFAULT_CONV_LOCAL;
      const next = byKey[key] ?? DEFAULT_CONV_LOCAL;
      if (
        prev.draft === next.draft &&
        prev.sends === next.sends &&
        prev.detailDraft === next.detailDraft &&
        prev.previousDetailDraft === next.previousDetailDraft
      )
        continue;
      void bridge
        .save({
          key,
          draft: next.draft,
          detailDraft: next.detailDraft,
          previousDetailDraft: next.previousDetailDraft,
          sends: (next.sends ?? [])
            .filter((send) => send.draft)
            .map(({ requestId, draft }) => ({ requestId, draft })),
        })
        .catch(() => {
          /* Persistence failure must not interrupt editing or send. */
        });
    }
  });
}
