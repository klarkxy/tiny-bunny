import type {
  ChatMessage,
  CoreEvent,
  DetailState,
  ShellState,
  SwarmCoreEvent,
  WorkerCoreEvent,
} from '@tiny-bunny/shared-contract';

export type MessageDeltaEvent = Extract<CoreEvent, { type: 'message.delta' }>;

export function isWorkerCoreEvent(event: CoreEvent): event is WorkerCoreEvent {
  return (
    event.type === 'worker.occupancy.changed' ||
    event.type === 'worker.task.state'
  );
}

export function isSwarmCoreEvent(event: CoreEvent): event is SwarmCoreEvent {
  return (
    event.type === 'swarm.created' ||
    event.type === 'swarm.updated' ||
    event.type === 'swarm.deleted' ||
    event.type === 'swarm.member.updated' ||
    event.type === 'swarm.message.posted' ||
    event.type === 'swarm.decision.created' ||
    event.type === 'swarm.decision.resolved' ||
    event.type === 'swarm.monitor.alert'
  );
}

export function upsertById<T extends { id: string }>(
  list: readonly T[],
  item: T,
  position: 'start' | 'end' = 'end',
): readonly T[] {
  const index = list.findIndex((entry) => entry.id === item.id);
  if (index >= 0) {
    const copy = [...list];
    copy[index] = item;
    return copy;
  }
  return position === 'start' ? [item, ...list] : [...list, item];
}

export function ensureDetail(state: ShellState, appId: string): DetailState {
  const existing = state.details[appId];
  if (existing) return existing;
  const app = state.board.miniapps.find((item) => item.id === appId);
  return {
    source: { kind: 'miniapp', appId },
    sessionId: `${appId}-chat`,
    segmentId: `${appId}-1`,
    status: { state: 'idle', label: '我在' },
    messages: [],
    plugins: app
      ? [
          {
            id: app.id,
            name: app.name,
            own: true,
            active: true,
            selected: true,
          },
        ]
      : [],
  };
}

export function applyMessageDelta(
  messages: readonly ChatMessage[],
  messageId: string,
  text: string,
  at: string,
): readonly ChatMessage[] {
  const lastIndex = messages.length - 1;
  const index =
    lastIndex >= 0 && messages[lastIndex]?.id === messageId
      ? lastIndex
      : messages.findIndex((m) => m.id === messageId);
  if (index >= 0) {
    const existing = messages[index];
    if (existing?.kind === 'assistant') {
      const copy = [...messages];
      copy[index] = {
        ...existing,
        phase: 'streaming',
        text: existing.text + text,
      };
      return copy;
    }
    return messages;
  }
  return [
    ...messages,
    {
      id: messageId,
      kind: 'assistant',
      phase: 'streaming',
      text,
      artifacts: [],
      at,
    },
  ];
}

export function applyCoreEvent(
  state: ShellState,
  event: CoreEvent,
): ShellState {
  switch (event.type) {
    case 'message.delta': {
      if (event.source.kind === 'bunny') {
        if (event.segmentId !== state.bunny.segmentId) return state;
        return {
          ...state,
          bunny: {
            ...state.bunny,
            messages: applyMessageDelta(
              state.bunny.messages,
              event.messageId,
              event.text,
              event.at,
            ),
          },
        };
      }
      const existing = state.details[event.source.appId];
      if (existing && event.segmentId !== existing.segmentId) return state;
      const detail = existing ?? ensureDetail(state, event.source.appId);
      return {
        ...state,
        details: {
          ...state.details,
          [event.source.appId]: {
            ...detail,
            segmentId: event.segmentId,
            messages: applyMessageDelta(
              detail.messages,
              event.messageId,
              event.text,
              event.at,
            ),
          },
        },
      };
    }
    case 'message.upsert': {
      if (event.source.kind === 'bunny') {
        if (event.segmentId !== state.bunny.segmentId) return state;
        return {
          ...state,
          bunny: {
            ...state.bunny,
            messages: upsertById(state.bunny.messages, event.message),
          },
        };
      }
      if (event.source.kind === 'miniapp') {
        const existing = state.details[event.source.appId];
        if (existing && event.segmentId !== existing.segmentId) return state;
        const detail = existing ?? ensureDetail(state, event.source.appId);
        return {
          ...state,
          details: {
            ...state.details,
            [event.source.appId]: {
              ...detail,
              segmentId: event.segmentId,
              messages: upsertById(detail.messages, event.message),
            },
          },
        };
      }
      return state;
    }
    case 'status.changed': {
      if (event.source.kind === 'bunny') {
        return { ...state, bunny: { ...state.bunny, status: event.status } };
      }
      const detail = ensureDetail(state, event.source.appId);
      return {
        ...state,
        details: {
          ...state.details,
          [event.source.appId]: { ...detail, status: event.status },
        },
      };
    }
    case 'segment.changed': {
      if (event.source.kind === 'bunny') {
        return {
          ...state,
          bunny: { ...state.bunny, segmentId: event.segmentId, messages: [] },
        };
      }
      const detail = ensureDetail(state, event.source.appId);
      return {
        ...state,
        details: {
          ...state.details,
          [event.source.appId]: {
            ...detail,
            segmentId: event.segmentId,
            messages: [],
            plugins: detail.plugins.map((p) => ({ ...p, active: p.selected })),
          },
        },
      };
    }
    case 'task.changed':
      return {
        ...state,
        board: {
          ...state.board,
          tasks: upsertById(state.board.tasks, event.task, 'start'),
        },
      };
    case 'library.added':
      return {
        ...state,
        board: {
          ...state.board,
          library: upsertById(state.board.library, event.item, 'start'),
        },
      };
    case 'card.changed':
      return { ...state, cards: upsertById(state.cards, event.card) };
    case 'miniapp.changed':
      return {
        ...state,
        board: {
          ...state.board,
          miniapps: upsertById(state.board.miniapps, event.app),
        },
      };
    case 'composer.draft.appended':
      return state;
    case 'notice.changed':
      return {
        ...state,
        notices: upsertById(state.notices, event.notice, 'start'),
      };
    case 'notice.read':
      return {
        ...state,
        notices: state.notices.filter((n) => n.id !== event.noticeId),
      };
    case 'worker.occupancy.changed':
    case 'worker.task.state':
    case 'swarm.created':
    case 'swarm.updated':
    case 'swarm.deleted':
    case 'swarm.member.updated':
    case 'swarm.message.posted':
    case 'swarm.decision.created':
    case 'swarm.decision.resolved':
    case 'swarm.monitor.alert':
      return state;
  }
}

export function applyCoreEvents(
  state: ShellState,
  events: readonly CoreEvent[],
): ShellState {
  let next = state;
  for (const event of events) {
    next = applyCoreEvent(next, event);
  }
  return next;
}

interface PendingDelta {
  source: MessageDeltaEvent['source'];
  segmentId: string;
  messageId: string;
  cursor: MessageDeltaEvent['cursor'];
  at: MessageDeltaEvent['at'];
  chunks: string[];
}

function sameDeltaTarget(a: PendingDelta, b: MessageDeltaEvent): boolean {
  if (a.segmentId !== b.segmentId || a.messageId !== b.messageId) return false;
  if (a.source.kind !== b.source.kind) return false;
  if (a.source.kind === 'miniapp' && b.source.kind === 'miniapp') {
    return a.source.appId === b.source.appId;
  }
  return true;
}

export interface CoreEventBatcherOptions {
  readonly onApply: (events: readonly CoreEvent[]) => void;
  readonly scheduleFrame?: (callback: () => void) => number;
  readonly cancelFrame?: (id: number) => void;
}

export interface CoreEventBatcher {
  push(event: CoreEvent): void;
  flush(): void;
  clear(): void;
  dispose(): void;
  readonly pendingCount: number;
}

export function createCoreEventBatcher(
  options: CoreEventBatcherOptions,
): CoreEventBatcher {
  const scheduleFrame =
    options.scheduleFrame ??
    (typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function'
      ? (cb: () => void) => window.requestAnimationFrame(cb)
      : (cb: () => void) => Number(setTimeout(cb, 0)));
  const cancelFrame =
    options.cancelFrame ??
    (typeof window !== 'undefined' &&
    typeof window.cancelAnimationFrame === 'function'
      ? (id: number) => window.cancelAnimationFrame(id)
      : (id: number) => clearTimeout(id));

  const queue: PendingDelta[] = [];
  let rafId: number | null = null;

  const cancelPendingFrame = () => {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
  };

  const drain = (): MessageDeltaEvent[] => {
    if (queue.length === 0) return [];
    const drained = queue.splice(0, queue.length);
    return drained.map((entry) => ({
      type: 'message.delta',
      source: entry.source,
      segmentId: entry.segmentId,
      messageId: entry.messageId,
      cursor: entry.cursor,
      at: entry.at,
      text:
        entry.chunks.length === 1
          ? (entry.chunks[0] ?? '')
          : entry.chunks.join(''),
    }));
  };

  const flush = () => {
    cancelPendingFrame();
    const batch = drain();
    if (batch.length > 0) {
      options.onApply(batch);
    }
  };

  const clear = () => {
    cancelPendingFrame();
    queue.length = 0;
  };

  return {
    push(event: CoreEvent) {
      if (event.type === 'message.delta') {
        const last = queue[queue.length - 1];
        if (last && sameDeltaTarget(last, event)) {
          last.cursor = event.cursor;
          last.at = event.at;
          last.chunks.push(event.text);
        } else {
          queue.push({
            source: event.source,
            segmentId: event.segmentId,
            messageId: event.messageId,
            cursor: event.cursor,
            at: event.at,
            chunks: [event.text],
          });
        }
        if (rafId === null) {
          rafId = scheduleFrame(() => {
            rafId = null;
            const batch = drain();
            if (batch.length > 0) {
              options.onApply(batch);
            }
          });
        }
        return;
      }

      // Non-delta event: flush all buffered deltas synchronously before applying this event.
      cancelPendingFrame();
      const batch = drain();
      if (batch.length > 0) {
        options.onApply([...batch, event]);
      } else {
        options.onApply([event]);
      }
    },
    flush,
    clear,
    dispose: clear,
    get pendingCount() {
      return queue.length;
    },
  };
}
