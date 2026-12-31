import type {
  BunnyBridge,
  CoreEvent,
  CoreResyncRequiredEvent,
  ShellState,
  SwarmCoreEvent,
  WorkerOccupancySnapshot,
} from '@tiny-bunny/shared-contract';
import { mockSettings, mockShell } from '@tiny-bunny/shared-contract/mock-data';
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BridgeProvider,
  useBridge,
  useCliChatBridge,
  useOptionalBridge,
} from '../context/BridgeContext';
import {
  createLatestRequestGuard,
  useLatestRequest,
} from '../hooks/useLatestRequest';
import { App } from '../main';
import {
  createConversationStore,
  normalizeConversationKey,
  toConversationKey,
  toMiniAppDraftKey,
} from '../stores/conversation-store';
import {
  createNavigationStore,
  deriveLayoutMode,
  getActiveAppId,
  type Route,
} from '../stores/navigation-store';
import {
  connectShellLifecycle,
  createShellStore,
  type ShellEventTransition,
} from '../stores/shell-store';

class MiniNode {
  nodeType: number;
  nodeName: string;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;

  constructor(nodeType: number, nodeName: string, doc: MiniDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = doc;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!ref) {
      this.childNodes.push(child);
      return child;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(value: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  }
}

class MiniText extends MiniNode {
  private _data: string;
  constructor(data: string, doc: MiniDocument) {
    super(3, '#text', doc);
    this._data = data;
  }
  get nodeValue(): string {
    return this._data;
  }
  set nodeValue(v: string) {
    this._data = String(v);
  }
  get data(): string {
    return this._data;
  }
  set data(v: string) {
    this._data = String(v);
  }
  override get textContent(): string {
    return this._data;
  }
  override set textContent(v: string) {
    this._data = String(v);
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  scrollHeight = 400;
  scrollTo = vi.fn();
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(
    tagName: string,
    doc: MiniDocument,
    ns = 'http://www.w3.org/1999/xhtml',
  ) {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(v: string) {
    this.attributes.set('class', v);
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  contains(node: MiniNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  focus(): void {}
  blur(): void {}
  scrollIntoView(): void {}
}

class MiniDocument extends MiniNode {
  defaultView: Record<string, unknown>;
  documentElement: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null = null;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(win: Record<string, unknown>) {
    super(9, '#document', null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }
  getElementById(): MiniElement | null {
    return null;
  }
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createElementNS(ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this, ns);
  }
  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }
  createComment(text: string): MiniText {
    const node = new MiniText(text, this);
    node.nodeType = 8;
    node.nodeName = '#comment';
    return node;
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
}

function makeShell(messageText: string, segmentId = 'seg-1'): ShellState {
  return {
    ...mockShell,
    bunny: {
      ...mockShell.bunny,
      segmentId,
      messages: [
        {
          id: `msg-${segmentId}`,
          kind: 'assistant',
          phase: 'final',
          text: messageText,
          artifacts: [],
          at: '2026-01-01T00:00:00Z',
        },
      ],
    },
    board: { tasks: [], library: [], miniapps: [] },
    details: {},
    cards: [],
    notices: [],
    settings: mockSettings,
  };
}

describe('WP-UI-1: useLatestRequest race guard', () => {
  it('enforces latest-wins ordering and aborts superseded requests', async () => {
    const guard = createLatestRequestGuard();
    const signals: AbortSignal[] = [];
    let resolveFirst!: (val: string) => void;
    let resolveSecond!: (val: string) => void;

    const firstPromise = guard.run(({ signal }) => {
      signals.push(signal);
      return new Promise<string>((r) => {
        resolveFirst = r;
      });
    });

    const secondPromise = guard.run(({ signal }) => {
      signals.push(signal);
      return new Promise<string>((r) => {
        resolveSecond = r;
      });
    });

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    resolveSecond('second-result');
    resolveFirst('first-result');

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first).toEqual({ stale: true });
    expect(second).toEqual({ stale: false, value: 'second-result' });

    const token = guard.next();
    expect(token.isCurrent()).toBe(true);
    guard.invalidate();
    expect(token.isCurrent()).toBe(false);
  });
});

describe('WP-UI-1: Route discriminated union & navigationStore', () => {
  it('derives layout mode from a single pure deriveLayoutMode function', () => {
    const cases: Array<[Route, 'narrow' | 'expanded' | 'desk']> = [
      [{ kind: 'chat' }, 'narrow'],
      [{ kind: 'tasks' }, 'expanded'],
      [{ kind: 'tasks', taskId: 't-1', tab: 'tasks' }, 'expanded'],
      [
        {
          kind: 'tasks',
          tab: 'swarm',
          swarmId: 'sw-1',
          swarmTab: 'members',
          returnAppId: 'app-1',
        },
        'expanded',
      ],
      [{ kind: 'drawer', view: 'library' }, 'expanded'],
      [{ kind: 'drawer', view: 'history', returnAppId: 'app-1' }, 'expanded'],
      [{ kind: 'miniapp' }, 'expanded'],
      [{ kind: 'miniapp', appId: 'app-1' }, 'desk'],
      [{ kind: 'settings', section: 'account' }, 'expanded'],
      [{ kind: 'settings', section: 'look' }, 'expanded'],
      [{ kind: 'settings', section: 'advanced' }, 'expanded'],
    ];

    for (const [route, expected] of cases) {
      expect(deriveLayoutMode(route)).toBe(expected);
    }

    expect(
      deriveLayoutMode(
        { kind: 'miniapp', appId: 'missing-app' },
        { hasResolvedMiniApp: false },
      ),
    ).toBe('narrow');
  });

  it('tracks overlay independently, preserves MiniApp returnAppId across swarm/usage overlays, and emits consumable commands', () => {
    const nav = createNavigationStore();
    expect(nav.getState().route).toEqual({ kind: 'chat' });
    expect(nav.getState().overlay).toBeNull();

    nav.openMiniApp('app-alpha');
    expect(nav.getState().route).toEqual({
      kind: 'miniapp',
      appId: 'app-alpha',
      preview: false,
    });
    expect(deriveLayoutMode(nav.getState().route)).toBe('desk');

    // Opening swarm from inside a MiniApp switches layout to expanded while preserving returnAppId.
    nav.openSwarm({ swarmId: 'sw-1', tab: 'board' });
    expect(nav.getState().route).toEqual({
      kind: 'tasks',
      tab: 'swarm',
      swarmId: 'sw-1',
      swarmTab: 'board',
      returnAppId: 'app-alpha',
    });
    expect(deriveLayoutMode(nav.getState().route)).toBe('expanded');
    expect(getActiveAppId(nav.getState().route)).toBe('app-alpha');

    // Closing swarm restores the MiniApp desk route cleanly.
    nav.closePanel();
    expect(nav.getState().route).toEqual({
      kind: 'miniapp',
      appId: 'app-alpha',
      preview: false,
    });

    // Calling closePanel() while already on an active MiniApp desk view MUST NOT kick
    // the user back to Bunny chat (e.g. CommandPalette turn-over / slash prefill),
    // yet MUST still bump panelVersion to invalidate in-flight `open-panel` slash commands.
    const panelVerBeforeMiniAppClose = nav.getState().panelVersion;
    nav.closePanel();
    expect(nav.getState().route).toEqual({
      kind: 'miniapp',
      appId: 'app-alpha',
      preview: false,
    });
    expect(nav.getState().panelVersion).toBeGreaterThan(
      panelVerBeforeMiniAppClose,
    );

    // Same panelVersion invalidation on Bunny `chat` route.
    nav.navigateChat();
    const panelVerOnChat = nav.getState().panelVersion;
    nav.closePanel();
    expect(nav.getState().route).toEqual({ kind: 'chat' });
    expect(nav.getState().panelVersion).toBeGreaterThan(panelVerOnChat);

    // Selecting a task when already on tasks route bumps panelVersion so in-flight
    // slash command open-panel results are invalidated.
    nav.openBoardTab('tasks');
    const panelVersionOnTasks = nav.getState().panelVersion;
    nav.selectTask('task-42');
    expect(nav.getState().route).toEqual({
      kind: 'tasks',
      tab: 'tasks',
      taskId: 'task-42',
    });
    expect(nav.getState().panelVersion).toBeGreaterThan(panelVersionOnTasks);

    nav.openMiniApp('app-alpha');

    // Overlay opens & closes without altering active route.
    nav.setOverlay('palette');
    expect(nav.getState().overlay).toBe('palette');
    expect(nav.getState().route).toEqual({
      kind: 'miniapp',
      appId: 'app-alpha',
      preview: false,
    });
    nav.setOverlay(null);
    expect(nav.getState().overlay).toBeNull();

    // Imperative command actions replace raw seq counter props and scope to conversationKey.
    const focusReq = nav.requestComposerFocus('bunny');
    expect(nav.getState().pendingComposerFocus).toEqual(focusReq);
    nav.consumeComposerFocus(focusReq.id);
    expect(nav.getState().pendingComposerFocus).toBeNull();

    nav.openHistory();
    expect(nav.getState().pendingOpenHistory).toBe(true);
    nav.consumeOpenHistory();
    expect(nav.getState().pendingOpenHistory).toBe(false);

    const turnOverReq = nav.requestTurnOver('miniapp:app-alpha');
    expect(nav.getState().pendingTurnOver).toEqual(turnOverReq);
    nav.consumeTurnOver(turnOverReq.id);
    expect(nav.getState().pendingTurnOver).toBeNull();
  });
});

describe('WP-UI-1: conversationStore unified ConversationKey state', () => {
  it('stores all per-conversation local state under a single ConversationKey record with structural sharing', () => {
    expect(toConversationKey()).toBe('bunny');
    expect(toConversationKey('demo')).toBe('miniapp:demo');
    expect(toMiniAppDraftKey('bunny')).toBe('miniapp:bunny');
    expect(toMiniAppDraftKey('miniapp:demo')).toBe('miniapp:demo');
    expect(normalizeConversationKey('bunny')).toBe('bunny');
    expect(normalizeConversationKey('demo')).toBe('miniapp:demo');
    expect(normalizeConversationKey('miniapp:demo')).toBe('miniapp:demo');

    const store = createConversationStore();
    store.setDraft('bunny', 'hello bunny');
    const bunnyBefore = store.getConversation('bunny');

    store.setDraft('miniapp:demo', 'hello app');
    store.setDeliveryMode('miniapp:demo', 'steer');
    store.setLifecycleBusy('miniapp:demo', true);
    store.applyQueueSnapshot('miniapp:demo', {
      conversationId: 'miniapp:demo',
      revision: 'rev-2',
      messages: [
        {
          id: 'q-1',
          text: 'queued',
          attachments: [],
          folders: [],
          enqueuedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });

    // Updating miniapp:demo must NOT disturb bunny's object identity.
    expect(store.getConversation('bunny')).toBe(bunnyBefore);
    expect(store.getConversation('miniapp:demo').draft).toBe('hello app');
    expect(store.getConversation('miniapp:demo').deliveryMode).toBe('steer');
    expect(store.getConversation('miniapp:demo').lifecycleBusy).toBe(true);
    expect(store.getConversation('miniapp:demo').queue?.messages).toHaveLength(
      1,
    );

    // Stale queue revision is ignored unless force is true.
    store.applyQueueSnapshot('miniapp:demo', {
      conversationId: 'miniapp:demo',
      revision: 'rev-1',
      messages: [],
    });
    expect(store.getConversation('miniapp:demo').queue?.messages).toHaveLength(
      1,
    );

    store.applyQueueSnapshot(
      'miniapp:demo',
      {
        conversationId: 'miniapp:demo',
        revision: 'rev-1',
        messages: [],
      },
      { force: true },
    );
    expect(store.getConversation('miniapp:demo').queue?.messages).toHaveLength(
      0,
    );
  });
});

describe('WP-UI-1: shellStore single reducer + WP-D3 resync-required lifecycle', () => {
  it('consolidates streaming, draft append, occupancy, swarm, and segment events in one reducer pass', () => {
    const shellStore = createShellStore();
    const convStore = createConversationStore();
    const transitions: ShellEventTransition[] = [];

    shellStore.replaceSnapshot({
      cursor: 'ev-e1-10',
      state: makeShell('Initial', 'seg-1'),
    });

    const unsubTransitions = shellStore.subscribeTransitions((transition) => {
      transitions.push(transition);
      for (const appended of transition.appendedDrafts) {
        convStore.appendDraft(appended.conversationKey, appended.text);
      }
      for (const seg of transition.changedSegments) {
        convStore.clearTurnOverState(seg.conversationKey);
      }
    });

    convStore.setTurnOverError('bunny', 'old error');

    const occupancy: WorkerOccupancySnapshot = {
      updatedAt: '2026-01-01T00:00:01Z',
      globalActive: 2,
      globalMirroredActive: 0,
      globalLimit: 6,
      queuedCount: 0,
      waitingCount: 0,
      buckets: [],
    };
    const swarmEv: SwarmCoreEvent = {
      type: 'swarm.monitor.alert',
      cursor: 'ev-e1-13',
      at: '2026-01-01T00:00:01Z',
      swarmId: 'sw-1',
      reason: 'stall',
      detail: 'stalled',
    };

    const events: CoreEvent[] = [
      {
        type: 'composer.draft.appended',
        cursor: 'ev-e1-11',
        at: '2026-01-01T00:00:01Z',
        conversationId: 'demo-app',
        text: ' appended',
      },
      {
        type: 'composer.draft.appended',
        cursor: 'ev-e1-11b',
        at: '2026-01-01T00:00:01Z',
        conversationId: 'bunny',
        text: ' miniapp-named-bunny',
      },
      {
        type: 'worker.occupancy.changed',
        cursor: 'ev-e1-12',
        at: '2026-01-01T00:00:01Z',
        occupancy,
      },
      swarmEv,
      {
        type: 'segment.changed',
        cursor: 'ev-e1-14',
        at: '2026-01-01T00:00:01Z',
        source: { kind: 'bunny' },
        previousSegmentId: 'seg-1',
        segmentId: 'seg-2',
        reason: 'manual',
      },
    ];

    shellStore.applyEvents(events);

    expect(shellStore.getState().cursor).toBe('ev-e1-14');
    expect(shellStore.getState().liveWorkerOccupancy).toEqual(occupancy);
    expect(shellStore.getState().shell.bunny.segmentId).toBe('seg-2');
    expect(convStore.getConversation('miniapp:demo-app').draft).toBe(
      ' appended',
    );
    // A MiniApp whose appId happens to be "bunny" must route its draft to `miniapp:bunny`,
    // never colliding with the main Bunny conversation draft (`bunny`).
    expect(convStore.getConversation('miniapp:bunny').draft).toBe(
      ' miniapp-named-bunny',
    );
    expect(convStore.getConversation('bunny').draft).toBe('');
    expect(convStore.getConversation('bunny').turnOverError).toBeUndefined();
    expect(transitions).toHaveLength(1);
    expect(transitions[0]?.swarmEvents).toEqual([swarmEv]);

    unsubTransitions();
  });

  it('refetches snapshot and re-subscribes from the new cursor on resync-required, coalescing concurrent signals', async () => {
    const shellStore = createShellStore();

    let resyncListener: ((ev: CoreResyncRequiredEvent) => void) | undefined;
    const unsubCalls: number[] = [];
    const subscribeCursors: Array<string | undefined> = [];
    let subSeq = 0;

    let resolveSecondSnap!: (val: {
      state: ShellState;
      cursor: string;
    }) => void;
    let resolveThirdSnap!: (val: { state: ShellState; cursor: string }) => void;

    const getSnapshot = vi
      .fn<() => Promise<{ state: ShellState; cursor: string }>>()
      .mockResolvedValueOnce({
        cursor: 'ev-e1-10',
        state: makeShell('Before resync', 'seg-1'),
      })
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveSecondSnap = r;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveThirdSnap = r;
          }),
      );

    const bridge = {
      getSnapshot,
      subscribe: vi.fn((opts: { afterCursor?: string }) => {
        const id = ++subSeq;
        subscribeCursors.push(opts.afterCursor);
        return () => {
          unsubCalls.push(id);
        };
      }),
      onResyncRequired: vi.fn(
        (listener: (ev: CoreResyncRequiredEvent) => void) => {
          resyncListener = listener;
          return () => {
            resyncListener = undefined;
          };
        },
      ),
    } as unknown as BunnyBridge;

    const controller = connectShellLifecycle({
      bridge,
      shellStore,
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(subscribeCursors).toEqual(['ev-e1-10']);
    expect(shellStore.getState().shell.bunny.messages[0]?.kind).toBe(
      'assistant',
    );
    expect(resyncListener).toBeDefined();

    // Fire two rapid resync-required signals while the first resync snapshot is still in flight.
    resyncListener?.({
      type: 'resync-required',
      reason: 'cursor-expired',
      statusCode: 410,
      lastCursor: 'ev-e1-10',
      at: '2026-01-01T00:00:05Z',
    });
    resyncListener?.({
      type: 'resync-required',
      reason: 'core-instance-changed',
      at: '2026-01-01T00:00:06Z',
    });

    // Previous subscription torn down, only one resync getSnapshot started so far (coalesced).
    expect(unsubCalls).toEqual([1]);
    expect(getSnapshot).toHaveBeenCalledTimes(2);

    resolveSecondSnap({
      cursor: 'ev-e2-50',
      state: makeShell('Resynced once', 'seg-2'),
    });
    await Promise.resolve();
    await Promise.resolve();

    // Because a second resync-required arrived while in-flight, it runs one trailing resync.
    expect(getSnapshot).toHaveBeenCalledTimes(3);

    resolveThirdSnap({
      cursor: 'ev-e3-99',
      state: makeShell('Resynced authoritative', 'seg-3'),
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(subscribeCursors).toEqual(['ev-e1-10', 'ev-e3-99']);
    expect(shellStore.getState().cursor).toBe('ev-e3-99');
    expect(shellStore.getState().shell.bunny.segmentId).toBe('seg-3');

    controller.dispose();
    expect(unsubCalls).toEqual([1, 2]);
  });
});

function BridgeProbe({
  overrideCliChat,
  onObserved,
}: {
  readonly overrideCliChat: NonNullable<BunnyBridge['cliChat']>;
  readonly onObserved: (result: {
    readonly bridge: BunnyBridge;
    readonly fromContext: BunnyBridge['cliChat'];
    readonly withOverride: BunnyBridge['cliChat'];
    readonly token: { readonly isCurrent: () => boolean };
  }) => void;
}) {
  const bridge = useBridge();
  const fromContext = useCliChatBridge();
  const withOverride = useCliChatBridge(overrideCliChat);
  const guard = useLatestRequest();
  useEffect(() => {
    const token = guard.next();
    onObserved({ bridge, fromContext, withOverride, token });
  }, [bridge, fromContext, withOverride, guard, onObserved]);
  return <span>ok</span>;
}

function OutsideBridgeProbe({
  onObserved,
}: {
  readonly onObserved: (bridge: BunnyBridge | undefined) => void;
}) {
  const bridge = useOptionalBridge();
  useEffect(() => {
    onObserved(bridge);
  }, [bridge, onObserved]);
  return null;
}

describe('WP-UI-1: App integration with onResyncRequired & BridgeContext', () => {
  let prevWindow: unknown;
  let prevDocument: unknown;
  let prevNavigator: unknown;
  let prevActEnv: unknown;
  let doc: MiniDocument;
  let container: MiniElement;

  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    prevDocument = (globalThis as Record<string, unknown>).document;
    prevNavigator = (globalThis as Record<string, unknown>).navigator;
    prevActEnv = (globalThis as Record<string, unknown>)
      .IS_REACT_ACT_ENVIRONMENT;

    const win: Record<string, unknown> = {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (cb: () => void) => Number(setTimeout(cb, 0)),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: class HTMLIFrameElement extends MiniElement {},
    };
    doc = new MiniDocument(win);
    win.document = doc;
    win.window = win;
    (globalThis as Record<string, unknown>).window = win;
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'node' },
      configurable: true,
    });
    container = doc.createElement('div');
    doc.body.appendChild(container);
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
      prevActEnv;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNavigator,
        configurable: true,
      });
    }
  });

  it('refetches snapshot, updates rendered UI, and re-subscribes from new cursor when App receives resync-required', async () => {
    let resyncListener: ((ev: CoreResyncRequiredEvent) => void) | undefined;
    const subscribeCursors: Array<string | undefined> = [];

    const getSnapshot = vi
      .fn<() => Promise<{ state: ShellState; cursor: string }>>()
      .mockResolvedValueOnce({
        cursor: 'ev-e1-1',
        state: makeShell('SNAPSHOT_V1_TEXT', 'seg-1'),
      })
      .mockResolvedValueOnce({
        cursor: 'ev-e2-42',
        state: makeShell('SNAPSHOT_V2_RESYNCED', 'seg-2'),
      });

    const mockBridge = {
      getSnapshot,
      subscribe: vi.fn((opts: { afterCursor?: string }) => {
        subscribeCursors.push(opts.afterCursor);
        return () => {};
      }),
      onResyncRequired: vi.fn(
        (listener: (ev: CoreResyncRequiredEvent) => void) => {
          resyncListener = listener;
          return () => {
            resyncListener = undefined;
          };
        },
      ),
      searchHistory: vi.fn().mockResolvedValue([]),
    } as unknown as BunnyBridge;

    (
      (globalThis as Record<string, unknown>).window as Record<string, unknown>
    ).tinyBunny = mockBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('SNAPSHOT_V1_TEXT');
    expect(subscribeCursors).toEqual(['ev-e1-1']);
    expect(resyncListener).toBeDefined();

    await act(async () => {
      resyncListener?.({
        type: 'resync-required',
        reason: 'cursor-expired',
        statusCode: 410,
        lastCursor: 'ev-e1-1',
        at: '2026-01-01T00:00:10Z',
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getSnapshot).toHaveBeenCalledTimes(2);
    expect(subscribeCursors).toEqual(['ev-e1-1', 'ev-e2-42']);
    expect(container.textContent).toContain('SNAPSHOT_V2_RESYNCED');
    expect(container.textContent).not.toContain('SNAPSHOT_V1_TEXT');

    act(() => {
      root.unmount();
    });
  });

  it('provides BunnyBridge through BridgeProvider and invalidates useLatestRequest on unmount', () => {
    const fakeCliChat = { listCommands: vi.fn() } as unknown as NonNullable<
      BunnyBridge['cliChat']
    >;
    const overrideCliChat = { listCommands: vi.fn() } as unknown as NonNullable<
      BunnyBridge['cliChat']
    >;
    const fakeBridge = { cliChat: fakeCliChat } as unknown as BunnyBridge;

    let observedBridge: BunnyBridge | undefined;
    let observedFromContext: BunnyBridge['cliChat'];
    let observedWithOverride: BunnyBridge['cliChat'];
    let capturedToken: { readonly isCurrent: () => boolean } | undefined;
    let outsideBridge: BunnyBridge | undefined = fakeBridge;

    const handleProbeObserved = (res: {
      readonly bridge: BunnyBridge;
      readonly fromContext: BunnyBridge['cliChat'];
      readonly withOverride: BunnyBridge['cliChat'];
      readonly token: { readonly isCurrent: () => boolean };
    }) => {
      observedBridge = res.bridge;
      observedFromContext = res.fromContext;
      observedWithOverride = res.withOverride;
      capturedToken = res.token;
    };

    const handleOutsideObserved = (bridge: BunnyBridge | undefined) => {
      outsideBridge = bridge;
    };

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <>
          <OutsideBridgeProbe onObserved={handleOutsideObserved} />
          <BridgeProvider bridge={fakeBridge}>
            <BridgeProbe
              overrideCliChat={overrideCliChat}
              onObserved={handleProbeObserved}
            />
          </BridgeProvider>
        </>,
      );
    });

    expect(outsideBridge).toBeUndefined();
    expect(observedBridge).toBe(fakeBridge);
    expect(observedFromContext).toBe(fakeCliChat);
    expect(observedWithOverride).toBe(overrideCliChat);
    expect(capturedToken?.isCurrent()).toBe(true);

    act(() => {
      root.unmount();
    });
    expect(capturedToken?.isCurrent()).toBe(false);
  });
});
