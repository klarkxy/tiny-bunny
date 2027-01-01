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
  const latest = new Map<ConversationKey, symbol>();
  const unsubscribe = store.subscribe(({ byKey }, previous) => {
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
      const token = Symbol();
      latest.set(key, token);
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
        .catch(() => 'failed' as const)
        .then((status) => {
          if (latest.get(key) !== token) return;
          latest.delete(key);
          const draftSaveWarning =
            status === 'saved'
              ? undefined
              : status === 'limit'
                ? '草稿超过本地保存上限，请缩短内容或另存副本。'
                : status === 'unavailable'
                  ? '本次无法使用本地草稿存储，关闭前请另存副本。'
                  : '草稿未能写入磁盘，重启后可能显示旧版本。关闭前请另存副本。';
          store.setState((state) => {
            const current = state.byKey[key];
            if (!current || current.draftSaveWarning === draftSaveWarning)
              return state;
            return {
              ...state,
              byKey: {
                ...state.byKey,
                [key]: { ...current, draftSaveWarning },
              },
            };
          });
        });
    }
  });
  return () => {
    unsubscribe();
    latest.clear();
  };
}
