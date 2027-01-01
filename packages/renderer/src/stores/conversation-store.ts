import type {
  AttachmentRef,
  CliSlashCommand,
  ConversationId,
  ConversationQueue,
  FolderRef,
  TurnOverConfirmation,
} from '@tiny-bunny/shared-contract';
import type { BtwCardState } from '../components/BtwCard';
import { createExternalStore, type ExternalStore } from './create-store';

export type ConversationKey = 'bunny' | `miniapp:${string}`;

export function toConversationKey(targetAppId?: string): ConversationKey {
  return targetAppId ? `miniapp:${targetAppId}` : 'bunny';
}

export function toMiniAppDraftKey(
  rawAppOrConversationId: string,
): ConversationKey {
  return rawAppOrConversationId.startsWith('miniapp:')
    ? (rawAppOrConversationId as ConversationKey)
    : toConversationKey(rawAppOrConversationId);
}

export function normalizeConversationKey(rawId?: string): ConversationKey {
  if (!rawId || rawId === 'bunny') return 'bunny';
  if (rawId.startsWith('miniapp:')) return rawId as ConversationKey;
  return `miniapp:${rawId}`;
}

export interface AutoArtifactDraftRecord {
  readonly artifactId: string;
  readonly text: string;
}

interface DraftSend {
  readonly requestId: string;
  readonly draft: string;
  readonly attachments: readonly AttachmentRef[];
  readonly folders: readonly FolderRef[];
  readonly status: 'sending' | 'failed' | 'deferred';
}

export interface ConvLocal {
  readonly draftSaveWarning?: string;
  readonly sends?: readonly DraftSend[];
  readonly detailDraft?: string;
  readonly previousDetailDraft?: string;
  readonly draft: string;
  readonly attachments: readonly AttachmentRef[];
  readonly folders: readonly FolderRef[];
  readonly deliveryMode: 'steer' | 'enqueue';
  readonly queue?: ConversationQueue;
  readonly turnOverError?: string;
  readonly turnOverConfirmation?: TurnOverConfirmation;
  readonly lifecycleBusy: boolean;
  readonly autoArtifactDraft?: AutoArtifactDraftRecord;
  readonly autoArtifactAttachmentId?: string;
}

export const EMPTY_ATTACHMENTS: readonly AttachmentRef[] = Object.freeze([]);
export const EMPTY_FOLDERS: readonly FolderRef[] = Object.freeze([]);

export const DEFAULT_CONV_LOCAL: ConvLocal = Object.freeze({
  draft: '',
  attachments: EMPTY_ATTACHMENTS,
  folders: EMPTY_FOLDERS,
  deliveryMode: 'enqueue',
  lifecycleBusy: false,
});

export interface PendingDraftReplace {
  readonly conversationKey: ConversationKey;
  readonly existingDraft: string;
  readonly nextDraft: string;
}

export interface ConversationStoreState {
  readonly byKey: Readonly<Record<string, ConvLocal>>;
  readonly pendingDraftReplace: PendingDraftReplace | null;
  readonly btwCard: BtwCardState | null;
  readonly focusedMessageId: string | null;
  readonly cardAnswers: Readonly<Record<string, string>>;
  readonly submittingCardId?: string;
  readonly allowAlwaysByCardId: Readonly<Record<string, boolean>>;
  readonly handledNoticeIds: readonly string[];
  readonly slashCommands: readonly CliSlashCommand[];
  readonly slashCommandsConversationId: ConversationId | null;
  readonly slashCommandsLoading: boolean;
  readonly slashCommandsStatus: 'loading' | 'ready' | 'error';
}

function parseQueueRevision(revision: string): number | undefined {
  const match = /(\d+)$/.exec(revision.trim());
  if (!match) return undefined;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) ? num : undefined;
}

export function dedupeById<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): readonly T[] {
  if (incoming.length === 0) return existing;
  const map = new Map<string, T>();
  for (const item of existing) map.set(item.id, item);
  for (const item of incoming) map.set(item.id, item);
  return [...map.values()];
}

function restoreDetail(prev: ConvLocal, value: string): ConvLocal {
  // A reconnect or late detail fetch can replay the draft already edited or sent.
  if (
    !value ||
    value === prev.detailDraft ||
    value === prev.previousDetailDraft
  )
    return prev;
  const replay = prev.sends?.some((send) => send.draft === value);
  return {
    ...prev,
    detailDraft: value,
    draft: prev.draft || (replay ? '' : value),
  };
}

function recoverSend(prev: ConvLocal, send: DraftSend): ConvLocal {
  return {
    ...prev,
    sends: prev.sends?.filter((item) => item !== send),
    draft:
      send.draft === prev.draft
        ? prev.draft
        : [send.draft, prev.draft].filter(Boolean).join('\n'),
    attachments: dedupeById(send.attachments, prev.attachments),
    folders: dedupeById(send.folders, prev.folders),
  };
}

function createInitialConversationState(): ConversationStoreState {
  return {
    byKey: {},
    pendingDraftReplace: null,
    btwCard: null,
    focusedMessageId: null,
    cardAnswers: {},
    submittingCardId: undefined,
    allowAlwaysByCardId: {},
    handledNoticeIds: [],
    slashCommands: [],
    slashCommandsConversationId: null,
    slashCommandsLoading: false,
    slashCommandsStatus: 'loading',
  };
}

export interface ConversationStore
  extends ExternalStore<ConversationStoreState> {
  getConversation(key: ConversationKey): ConvLocal;
  setDraft(key: ConversationKey, value: string): void;
  appendDraft(key: ConversationKey, text: string): void;
  restoreDraftIfEmpty(key: ConversationKey, value: string): void;
  beginSend(key: ConversationKey, requestId: string): void;
  finishSend(key: ConversationKey, requestId: string, admitted: boolean): void;
  resolveFailedDraft(
    key: ConversationKey,
    requestId: string,
    merge: boolean,
  ): void;
  restoreDetailDrafts(entries: Readonly<Record<string, string>>): void;
  setAttachments(
    key: ConversationKey,
    attachments: readonly AttachmentRef[],
  ): void;
  addAttachments(
    key: ConversationKey,
    attachments: readonly AttachmentRef[],
  ): void;
  removeAttachment(key: ConversationKey, attachmentId: string): void;
  setAutoArtifactAttachment(
    key: ConversationKey,
    attachment: AttachmentRef,
  ): void;
  setAutoArtifactDraft(
    key: ConversationKey,
    artifactId: string,
    draftText: string,
  ): boolean;
  setFolders(key: ConversationKey, folders: readonly FolderRef[]): void;
  addFolders(key: ConversationKey, folders: readonly FolderRef[]): void;
  removeFolder(key: ConversationKey, folderId: string): void;
  revokeFolderAcrossAll(folderId: string): void;
  clearComposerInputs(key: ConversationKey): void;
  setDeliveryMode(key: ConversationKey, mode: 'steer' | 'enqueue'): void;
  applyQueueSnapshot(
    key: ConversationKey,
    incoming: ConversationQueue,
    options?: { readonly force?: boolean },
  ): void;
  setTurnOverConfirmation(
    key: ConversationKey,
    confirmation: TurnOverConfirmation | undefined,
  ): void;
  setTurnOverError(key: ConversationKey, error: string | undefined): void;
  clearTurnOverState(key: ConversationKey): void;
  setLifecycleBusy(key: ConversationKey, busy: boolean): void;
  setPendingDraftReplace(
    updater:
      | PendingDraftReplace
      | null
      | ((prev: PendingDraftReplace | null) => PendingDraftReplace | null),
  ): void;
  setBtwCard(card: BtwCardState | null): void;
  setFocusedMessageId(
    updater: string | null | ((prev: string | null) => string | null),
  ): void;
  setCardAnswer(cardId: string, answer: string): void;
  setSubmittingCardId(
    updater:
      | string
      | undefined
      | ((prev: string | undefined) => string | undefined),
  ): void;
  setAllowAlwaysForCard(cardId: string, supported: boolean): void;
  markNoticeHandled(noticeId: string): void;
  setSlashCommandsState(
    patch: Partial<
      Pick<
        ConversationStoreState,
        | 'slashCommands'
        | 'slashCommandsConversationId'
        | 'slashCommandsLoading'
        | 'slashCommandsStatus'
      >
    >,
  ): void;
}

export function createConversationStore(): ConversationStore {
  const store = createExternalStore<ConversationStoreState>(
    createInitialConversationState,
  );

  const updateConv = (
    key: ConversationKey,
    updater: (prev: ConvLocal) => ConvLocal,
  ) => {
    store.setState((state) => {
      const current = state.byKey[key] ?? DEFAULT_CONV_LOCAL;
      const nextConv = updater(current);
      if (Object.is(nextConv, current)) return state;
      return {
        ...state,
        byKey: {
          ...state.byKey,
          [key]: nextConv,
        },
      };
    });
  };

  const getConversation = (key: ConversationKey): ConvLocal =>
    store.getState().byKey[key] ?? DEFAULT_CONV_LOCAL;

  return {
    ...store,
    getConversation,

    setDraft(key, value) {
      updateConv(key, (prev) =>
        prev.draft === value ? prev : { ...prev, draft: value },
      );
    },

    appendDraft(key, text) {
      if (!text) return;
      updateConv(key, (prev) => ({
        ...prev,
        draft: prev.draft + text,
        detailDraft: (prev.detailDraft ?? '') + text,
      }));
    },

    restoreDraftIfEmpty(key, value) {
      updateConv(key, (prev) =>
        value.startsWith('/')
          ? prev.draft
            ? prev
            : { ...prev, draft: value }
          : restoreDetail(prev, value),
      );
    },

    beginSend(key, requestId) {
      updateConv(key, (prev) => ({
        ...prev,
        previousDetailDraft: prev.detailDraft ?? prev.previousDetailDraft,
        detailDraft: undefined,
        sends: [
          ...(prev.sends ?? []),
          {
            requestId,
            draft: prev.draft,
            attachments: prev.attachments,
            folders: prev.folders,
            status: 'sending',
          },
        ],
        draft: '',
        attachments: EMPTY_ATTACHMENTS,
        folders: EMPTY_FOLDERS,
      }));
    },

    finishSend(key, requestId, admitted) {
      updateConv(key, (prev) => {
        const send = prev.sends?.find((item) => item.requestId === requestId);
        if (send?.status !== 'sending') return prev;
        const empty =
          !prev.draft && !prev.attachments.length && !prev.folders.length;
        if (admitted) {
          const next = {
            ...prev,
            sends: prev.sends?.filter((item) => item !== send),
          };
          const deferred = next.sends?.find(
            (item) => item.status === 'deferred',
          );
          return empty && deferred ? recoverSend(next, deferred) : next;
        }
        if (empty) return recoverSend(prev, send);
        return {
          ...prev,
          sends: prev.sends?.map((item) =>
            item === send ? { ...item, status: 'failed' } : item,
          ),
        };
      });
    },

    resolveFailedDraft(key, requestId, merge) {
      updateConv(key, (prev) => {
        const send = prev.sends?.find((item) => item.requestId === requestId);
        if (send?.status !== 'failed') return prev;
        if (merge) return recoverSend(prev, send);
        return {
          ...prev,
          sends: prev.sends?.map((item) =>
            item === send ? { ...item, status: 'deferred' } : item,
          ),
        };
      });
    },

    restoreDetailDrafts(entries) {
      const pairs = Object.entries(entries);
      if (pairs.length === 0) return;
      store.setState((state) => {
        let changed = false;
        const nextByKey: Record<string, ConvLocal> = { ...state.byKey };
        for (const [rawKey, draftText] of pairs) {
          if (!draftText) continue;
          const key = normalizeConversationKey(rawKey);
          const current = nextByKey[key] ?? DEFAULT_CONV_LOCAL;
          const restored = restoreDetail(current, draftText);
          if (restored !== current) {
            nextByKey[key] = restored;
            changed = true;
          }
        }
        return changed ? { ...state, byKey: nextByKey } : state;
      });
    },

    setAttachments(key, attachments) {
      updateConv(key, (prev) =>
        prev.attachments === attachments ? prev : { ...prev, attachments },
      );
    },

    addAttachments(key, attachments) {
      if (attachments.length === 0) return;
      updateConv(key, (prev) => ({
        ...prev,
        attachments: dedupeById(prev.attachments, attachments),
      }));
    },

    removeAttachment(key, attachmentId) {
      updateConv(key, (prev) => {
        const filtered = prev.attachments.filter((a) => a.id !== attachmentId);
        return filtered.length === prev.attachments.length
          ? prev
          : { ...prev, attachments: filtered };
      });
    },

    setAutoArtifactAttachment(key, attachment) {
      updateConv(key, (prev) => {
        const kept = prev.attachments.filter(
          (item) =>
            item.id !== prev.autoArtifactAttachmentId &&
            item.id !== attachment.id,
        );
        return {
          ...prev,
          autoArtifactAttachmentId: attachment.id,
          attachments: [...kept, attachment],
        };
      });
    },

    setAutoArtifactDraft(key, artifactId, draftText) {
      const current = getConversation(key);
      const shouldReplace =
        !current.draft ||
        (current.autoArtifactDraft !== undefined &&
          current.draft === current.autoArtifactDraft.text);
      if (!shouldReplace) return false;
      updateConv(key, (prev) => ({
        ...prev,
        draft: draftText,
        autoArtifactDraft: { artifactId, text: draftText },
      }));
      return true;
    },

    setFolders(key, folders) {
      updateConv(key, (prev) =>
        prev.folders === folders ? prev : { ...prev, folders },
      );
    },

    addFolders(key, folders) {
      if (folders.length === 0) return;
      updateConv(key, (prev) => ({
        ...prev,
        folders: dedupeById(prev.folders, folders),
      }));
    },

    removeFolder(key, folderId) {
      updateConv(key, (prev) => {
        const filtered = prev.folders.filter((f) => f.id !== folderId);
        return filtered.length === prev.folders.length
          ? prev
          : { ...prev, folders: filtered };
      });
    },

    revokeFolderAcrossAll(folderId) {
      store.setState((state) => {
        let changed = false;
        const nextByKey: Record<string, ConvLocal> = {};
        for (const [key, conv] of Object.entries(state.byKey)) {
          const filtered = conv.folders.filter((f) => f.id !== folderId);
          const revoked = conv.sends?.some((send) =>
            send.folders.some((folder) => folder.id === folderId),
          );
          if (filtered.length !== conv.folders.length || revoked) {
            changed = true;
            nextByKey[key] = {
              ...conv,
              folders: filtered,
              sends: conv.sends?.map((send) => ({
                ...send,
                folders: send.folders.filter(
                  (folder) => folder.id !== folderId,
                ),
              })),
            };
          } else {
            nextByKey[key] = conv;
          }
        }
        return changed ? { ...state, byKey: nextByKey } : state;
      });
    },

    clearComposerInputs(key) {
      updateConv(key, (prev) => ({
        ...prev,
        draft: '',
        attachments: EMPTY_ATTACHMENTS,
        folders: EMPTY_FOLDERS,
      }));
    },

    setDeliveryMode(key, mode) {
      updateConv(key, (prev) =>
        prev.deliveryMode === mode ? prev : { ...prev, deliveryMode: mode },
      );
    },

    applyQueueSnapshot(key, incoming, options) {
      updateConv(key, (prev) => {
        const current = prev.queue;
        if (!options?.force && current) {
          const currentSeq = parseQueueRevision(current.revision);
          const incomingSeq = parseQueueRevision(incoming.revision);
          if (
            currentSeq !== undefined &&
            incomingSeq !== undefined &&
            incomingSeq < currentSeq
          ) {
            return prev;
          }
          if (current.revision === incoming.revision) {
            return prev;
          }
        }
        return { ...prev, queue: incoming };
      });
    },

    setTurnOverConfirmation(key, confirmation) {
      updateConv(key, (prev) => {
        if (prev.turnOverConfirmation === confirmation) return prev;
        if (!confirmation) {
          const { turnOverConfirmation: _removed, ...rest } = prev;
          return rest;
        }
        return { ...prev, turnOverConfirmation: confirmation };
      });
    },

    setTurnOverError(key, error) {
      updateConv(key, (prev) => {
        if (prev.turnOverError === error) return prev;
        if (!error) {
          const { turnOverError: _removed, ...rest } = prev;
          return rest;
        }
        return { ...prev, turnOverError: error };
      });
    },

    clearTurnOverState(key) {
      updateConv(key, (prev) => {
        if (!prev.turnOverConfirmation && !prev.turnOverError) return prev;
        const { turnOverConfirmation: _c, turnOverError: _e, ...rest } = prev;
        return rest;
      });
    },

    setLifecycleBusy(key, busy) {
      updateConv(key, (prev) =>
        prev.lifecycleBusy === busy ? prev : { ...prev, lifecycleBusy: busy },
      );
    },

    setPendingDraftReplace(updater) {
      store.setState((state) => {
        const next =
          typeof updater === 'function'
            ? updater(state.pendingDraftReplace)
            : updater;
        return Object.is(next, state.pendingDraftReplace)
          ? state
          : { ...state, pendingDraftReplace: next };
      });
    },

    setBtwCard(card) {
      store.setState((state) =>
        Object.is(card, state.btwCard) ? state : { ...state, btwCard: card },
      );
    },

    setFocusedMessageId(updater) {
      store.setState((state) => {
        const next =
          typeof updater === 'function'
            ? updater(state.focusedMessageId)
            : updater;
        return next === state.focusedMessageId
          ? state
          : { ...state, focusedMessageId: next };
      });
    },

    setCardAnswer(cardId, answer) {
      store.setState((state) =>
        state.cardAnswers[cardId] === answer
          ? state
          : {
              ...state,
              cardAnswers: { ...state.cardAnswers, [cardId]: answer },
            },
      );
    },

    setSubmittingCardId(updater) {
      store.setState((state) => {
        const next =
          typeof updater === 'function'
            ? updater(state.submittingCardId)
            : updater;
        return next === state.submittingCardId
          ? state
          : { ...state, submittingCardId: next };
      });
    },

    setAllowAlwaysForCard(cardId, supported) {
      store.setState((state) =>
        state.allowAlwaysByCardId[cardId] === supported
          ? state
          : {
              ...state,
              allowAlwaysByCardId: {
                ...state.allowAlwaysByCardId,
                [cardId]: supported,
              },
            },
      );
    },

    markNoticeHandled(noticeId) {
      store.setState((state) =>
        state.handledNoticeIds.includes(noticeId)
          ? state
          : {
              ...state,
              handledNoticeIds: [...state.handledNoticeIds, noticeId],
            },
      );
    },

    setSlashCommandsState(patch) {
      store.setState((state) => {
        const next: ConversationStoreState = { ...state, ...patch };
        if (
          next.slashCommands === state.slashCommands &&
          next.slashCommandsConversationId ===
            state.slashCommandsConversationId &&
          next.slashCommandsLoading === state.slashCommandsLoading &&
          next.slashCommandsStatus === state.slashCommandsStatus
        ) {
          return state;
        }
        return next;
      });
    },
  };
}
