import type {
  BunnyBridge,
  ChatMessage,
  ConversationId,
} from '@tiny-bunny/shared-contract';
import { type MutableRefObject, useEffect, useRef } from 'react';
import type { BunnyShellHost } from '@/context/BridgeContext';
import {
  type AppStores,
  type ConversationKey,
  connectShellLifecycle,
  type LayoutMode,
  type ShellLifecycleController,
} from '@/stores';

export interface UseShellLifecycleArgs {
  readonly liveBridge: BunnyBridge;
  readonly shellHost?: BunnyShellHost;
  readonly stores: AppStores;
  readonly lifecycleRef: MutableRefObject<ShellLifecycleController | null>;
  readonly layoutMode: LayoutMode;
  readonly conversationKey: ConversationKey;
  readonly conversationId: ConversationId;
  readonly focusedMessageId: string | null;
  readonly pendingCardId?: string;
  readonly messages: readonly ChatMessage[];
  readonly getFeedScrollElement: () => HTMLElement | null;
  readonly scrollFeedToBottom: (
    options?:
      | ScrollBehavior
      | {
          readonly animation?: ScrollBehavior;
          readonly preserveScrollPosition?: boolean;
        },
  ) => void;
  readonly stopFeedScroll: () => void;
}

export function useShellLifecycle({
  liveBridge,
  shellHost,
  stores,
  lifecycleRef,
  layoutMode,
  conversationKey,
  conversationId,
  focusedMessageId,
  pendingCardId,
  messages,
  getFeedScrollElement,
  scrollFeedToBottom,
  stopFeedScroll,
}: UseShellLifecycleArgs) {
  const scrolledFocusedIdRef = useRef<string | null>(null);

  useEffect(() => {
    const unsubSnapshots = stores.shell.subscribeSnapshots(
      ({ snapshot, restoredDrafts }) => {
        stores.conversation.restoreDetailDrafts(restoredDrafts);
        void stores.history.bootstrapFromSnapshot(
          liveBridge,
          stores.shell,
          snapshot.state,
        );
        void stores.swarm.refreshSummaries(liveBridge);
      },
    );

    const unsubTransitions = stores.shell.subscribeTransitions((transition) => {
      for (const appended of transition.appendedDrafts) {
        stores.conversation.appendDraft(
          appended.conversationKey,
          appended.text,
        );
      }
      if (transition.workerOccupancy) {
        stores.workers.setLiveOccupancy(transition.workerOccupancy);
      }
      if (transition.swarmEvents.length > 0) {
        stores.swarm.dispatchEvents(transition.swarmEvents);
        stores.swarm.scheduleRefresh(liveBridge);
      }
      if (transition.changedSegments.length > 0) {
        for (const seg of transition.changedSegments) {
          stores.conversation.clearTurnOverState(seg.conversationKey);
        }
        void stores.history.refreshLatest(liveBridge, stores.shell);
        stores.account.refreshSegmentProjectIds(liveBridge, stores.shell);
      }
    });

    const controller = connectShellLifecycle({
      bridge: liveBridge,
      shellStore: stores.shell,
    });
    lifecycleRef.current = controller;

    return () => {
      controller.dispose();
      if (lifecycleRef.current === controller) lifecycleRef.current = null;
      unsubTransitions();
      unsubSnapshots();
    };
  }, [liveBridge, stores, lifecycleRef]);

  useEffect(() => {
    const realtime = liveBridge.realtime;
    if (!realtime || !conversationId) return;
    let cancelled = false;
    const targetKey = conversationKey;

    const unsubscribe = realtime.subscribeQueue(conversationId, {}, (event) => {
      if (cancelled) return;
      if (event.type === 'queue.changed' && event.queue) {
        stores.conversation.applyQueueSnapshot(targetKey, event.queue, {
          force: event.cursor === '',
        });
      }
    });

    void realtime
      .listQueue(conversationId)
      .then((queue) => {
        if (cancelled) return;
        stores.conversation.applyQueueSnapshot(targetKey, queue);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [liveBridge, stores, conversationId, conversationKey]);

  useEffect(() => {
    shellHost?.setLayoutMode(layoutMode);
  }, [layoutMode, shellHost]);

  useEffect(() => {
    void conversationKey;
    scrolledFocusedIdRef.current = null;
    if (!focusedMessageId) return;
    const timer = window.setTimeout(() => {
      stores.conversation.setFocusedMessageId((prev) =>
        prev === focusedMessageId ? null : prev,
      );
    }, 2600);
    return () => {
      window.clearTimeout(timer);
    };
  }, [focusedMessageId, conversationKey, stores]);

  useEffect(() => {
    void conversationKey;
    void messages;
    if (
      !focusedMessageId ||
      scrolledFocusedIdRef.current === focusedMessageId
    ) {
      return;
    }
    stopFeedScroll();
    const raf = window.requestAnimationFrame(() => {
      const container = getFeedScrollElement();
      if (!container) return;
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(focusedMessageId)
          : focusedMessageId.replace(/["\\]/gu, '\\$&');
      const targetEl = container.querySelector<HTMLElement>(
        `[data-message-id="${escaped}"]`,
      );
      if (targetEl) {
        scrolledFocusedIdRef.current = focusedMessageId;
        targetEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
        targetEl.focus({ preventScroll: true });
      }
    });
    return () => {
      window.cancelAnimationFrame(raf);
    };
  }, [
    focusedMessageId,
    conversationKey,
    messages,
    getFeedScrollElement,
    stopFeedScroll,
  ]);

  useEffect(() => {
    void conversationKey;
    if (!stores.conversation.getState().focusedMessageId) {
      scrollFeedToBottom('instant');
    }
  }, [conversationKey, scrollFeedToBottom, stores]);

  useEffect(() => {
    if (!pendingCardId || stores.conversation.getState().focusedMessageId) {
      return;
    }
    scrollFeedToBottom({ animation: 'smooth', preserveScrollPosition: true });
  }, [pendingCardId, scrollFeedToBottom, stores]);

  useEffect(() => {
    stores.conversation.setPendingDraftReplace((prev) =>
      prev && prev.conversationKey !== conversationKey ? null : prev,
    );
  }, [conversationKey, stores]);
}
