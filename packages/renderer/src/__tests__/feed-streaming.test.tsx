import type {
  Board as BoardData,
  BoardTab,
  BunnyBridge,
  ChatMessage,
  CoreEvent,
  InlineCard,
  LibraryItem,
  MiniApp,
  ShellState,
  Task,
} from '@tiny-bunny/shared-contract';
import { mockSettings, mockShell } from '@tiny-bunny/shared-contract/mock-data';
import { act, Profiler, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer, Feed, FeedRow } from '../Chat';
import { App } from '../main';
import { Board, MiniAppSurface, Settings } from '../Panels';
import { TasksScreen } from '../screens/TasksScreen';
import { applyCoreEvents, createCoreEventBatcher } from '../streaming-events';

// Minimal DOM shim sufficient for React 18 createRoot() + reconciliation tests without external DOM packages.
class FakeNode {
  private _nodeType: number;
  nodeName: string;
  private _parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this._nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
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

  get nodeType(): number {
    return this._nodeType;
  }

  set nodeType(v: number) {
    this._nodeType = v;
  }

  get parentNode(): FakeNode | null {
    return this._parentNode;
  }

  set parentNode(v: FakeNode | null) {
    this._parentNode = v;
  }

  get parentElement(): FakeElement | null {
    return this._parentNode instanceof FakeElement ? this._parentNode : null;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter(
      (child): child is FakeElement => child instanceof FakeElement,
    );
  }

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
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

  removeChild<T extends FakeNode>(child: T): T {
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
  getRootNode(): FakeDocument {
    return this.ownerDocument;
  }

  set textContent(value: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (value) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }
}

class FakeText extends FakeNode {
  private _data: string;
  constructor(data: string, doc: FakeDocument) {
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

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, unknown> = {
    setProperty(name: string, value: string) {
      this[name] = value;
    },
    removeProperty(name: string) {
      delete this[name];
    },
  };
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  scrollHeight = 1200;
  scrollTo = vi.fn();
  selected = false;
  selectedIndex = 0;

  get options(): FakeElement[] {
    const result: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (child.tagName === 'OPTION') result.push(child);
          else walk(child);
        }
      }
    };
    walk(this);
    return result;
  }

  constructor(
    tagName: string,
    doc: FakeDocument,
    ns = 'http://www.w3.org/1999/xhtml',
  ) {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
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
  listeners = new Map<string, Set<(event: unknown) => void>>();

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
  dispatchEvent(event: {
    type: string;
    bubbles?: boolean;
    button?: number;
    ctrlKey?: boolean;
    target?: unknown;
    currentTarget?: unknown;
    defaultPrevented?: boolean;
    preventDefault?: () => void;
    stopPropagation?: () => void;
  }): boolean {
    const evt = {
      ...event,
      type: event.type,
      bubbles: Boolean(event.bubbles),
      target: event.target ?? this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    let stopped = false;
    let node: FakeNode | null = this;
    while (node && !stopped) {
      if (node instanceof FakeElement || node instanceof FakeDocument) {
        const set = node.listeners.get(evt.type);
        if (set) {
          evt.currentTarget = node;
          for (const listener of [...set]) {
            listener(evt);
          }
        }
      }
      if (!evt.bubbles) break;
      node = node.parentNode;
    }
    return !evt.defaultPrevented;
  }
  click(): void {
    this.dispatchEvent({ type: 'click', bubbles: true });
  }
  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get nextElementSibling(): FakeElement | null {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    const idx = siblings.indexOf(this);
    return idx >= 0 ? (siblings[idx + 1] ?? null) : null;
  }

  get localName(): string {
    return this.tagName.toLowerCase();
  }

  insertAdjacentElement(
    position: 'beforebegin' | 'afterbegin' | 'beforeend' | 'afterend',
    el: FakeElement,
  ): FakeElement {
    if (position === 'afterbegin') {
      this.insertBefore(el, this.firstChild);
    } else if (position === 'beforeend') {
      this.appendChild(el);
    } else if (position === 'beforebegin' && this.parentNode) {
      this.parentNode.insertBefore(el, this);
    } else if (position === 'afterend' && this.parentNode) {
      this.parentNode.insertBefore(el, this.nextSibling);
    }
    return el;
  }

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  blur(): void {}
  scrollIntoView(): void {}
  getBoundingClientRect() {
    return {
      top: 0,
      left: 0,
      right: 100,
      bottom: 30,
      width: 100,
      height: 30,
      x: 0,
      y: 0,
      toJSON() {
        return this;
      },
    };
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.attributes) {
      if (k.startsWith('data-')) {
        const camel = k
          .slice(5)
          .replace(/-([a-z])/gu, (_, ch: string) => ch.toUpperCase());
        out[camel] = v;
      }
    }
    return out;
  }
}

class FakeDocument extends FakeNode {
  defaultView: Record<string, unknown>;
  documentElement: FakeElement;
  head: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(win: Record<string, unknown>) {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new FakeElement('html', this);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  getElementById(_id: string): FakeElement | null {
    return null;
  }
  getElementsByTagName(tag: string): FakeElement[] {
    const target = tag.toUpperCase();
    return findElements(this.documentElement, (el) => el.tagName === target);
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
  createTreeWalker(root: FakeNode) {
    const elements = findElements(root, () => true);
    let idx = -1;
    let current: FakeElement | null = null;
    return {
      get currentNode() {
        return current;
      },
      nextNode() {
        idx += 1;
        current = elements[idx] ?? null;
        return current;
      },
    };
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
  createComment(text: string): FakeText {
    const node = new FakeText(text, this);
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
  dispatchEvent(event: {
    type: string;
    bubbles?: boolean;
    button?: number;
    ctrlKey?: boolean;
    target?: unknown;
    currentTarget?: unknown;
    defaultPrevented?: boolean;
    preventDefault?: () => void;
    stopPropagation?: () => void;
  }): boolean {
    const evt = {
      ...event,
      target: event.target ?? this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    const set = this.listeners.get(evt.type);
    if (set) {
      evt.currentTarget = this;
      for (const listener of [...set]) {
        listener(evt);
      }
    }
    return !evt.defaultPrevented;
  }
}

function findElements(
  root: FakeNode,
  predicate: (el: FakeElement) => boolean,
): FakeElement[] {
  const results: FakeElement[] = [];
  const walk = (node: FakeNode) => {
    for (const child of node.childNodes) {
      if (child instanceof FakeElement) {
        if (predicate(child)) results.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return results;
}

function build200MessageFixture() {
  const miniapps: MiniApp[] = Array.from({ length: 12 }, (_, i) => ({
    id: `app-${i}`,
    name: `小程序 ${i}`,
    purpose: `用途 ${i}`,
    category: 'tool',
    state: 'running',
  }));
  const library: LibraryItem[] = Array.from({ length: 40 }, (_, i) => ({
    id: `lib-${i}`,
    kind: i % 2 === 0 ? 'document' : 'table',
    title: `文档 ${i}`,
    summary: `摘要 ${i}`,
    source: { kind: 'bunny' },
    createdAt: '2026-01-01T00:00:00Z',
    appId: miniapps[i % miniapps.length]?.id ?? 'app-0',
  }));
  const tasks: Task[] = Array.from({ length: 30 }, (_, i) => ({
    id: `task-${i}`,
    title: `任务 ${i}`,
    label: `步骤 ${i}`,
    state: 'running',
    updatedAt: '2026-01-01T00:00:00Z',
    artifacts: [],
    progress: { done: i % 5, total: 5, unit: '项' },
  }));
  const cards: InlineCard[] = Array.from({ length: 20 }, (_, i) => ({
    id: `card-${i}`,
    kind: 'permission',
    state: 'answered',
    reply: 'allow-once',
    source: { kind: 'bunny' },
    requester: 'Bunny',
    target: `target-${i}`,
    action: `action-${i}`,
    at: '2026-01-01T00:00:00Z',
  }));
  const board: BoardData = { tasks, library, miniapps };

  const messages: ChatMessage[] = [];
  for (let i = 0; i < 199; i++) {
    const mod = i % 5;
    if (mod === 0) {
      messages.push({
        id: `msg-${i}`,
        kind: 'user',
        text: `用户消息 ${i}`,
        attachments: [],
        folders: [],
        at: '2026-01-01T00:00:00Z',
      });
    } else if (mod === 1) {
      messages.push({
        id: `msg-${i}`,
        kind: 'assistant',
        phase: 'final',
        text: `助手历史答复 ${i}`,
        artifacts: [
          {
            id: library[i % library.length]?.id ?? 'art-0',
            title: `文档 ${i}`,
          },
        ],
        at: '2026-01-01T00:00:00Z',
      });
    } else if (mod === 2) {
      messages.push({
        id: `msg-${i}`,
        kind: 'progress',
        taskId: tasks[i % tasks.length]?.id ?? 'task-0',
        at: '2026-01-01T00:00:00Z',
      });
    } else if (mod === 3) {
      messages.push({
        id: `msg-${i}`,
        kind: 'request',
        requestId: cards[i % cards.length]?.id ?? 'card-0',
        at: '2026-01-01T00:00:00Z',
      });
    } else {
      messages.push({
        id: `msg-${i}`,
        kind: 'notice',
        text: `提示 ${i}`,
        tone: 'info',
        at: '2026-01-01T00:00:00Z',
      });
    }
  }
  // 200th message: active streaming assistant message
  messages.push({
    id: 'msg-active',
    kind: 'assistant',
    phase: 'streaming',
    text: '',
    artifacts: [],
    at: '2026-01-01T00:00:00Z',
  });

  const shell: ShellState = {
    ...mockShell,
    bunny: {
      ...mockShell.bunny,
      segmentId: 'seg-1',
      messages,
    },
    board,
    cards,
    settings: mockSettings,
  };

  return { shell, board, cards, messages };
}

const harnessEnterFn = () => {};
const harnessNoop = () => {};
const harnessStableAnswers: Record<string, string> = {};
const harnessStableHistory: { who: string; text: string }[] = [];
const harnessStablePendingCards: readonly InlineCard[] = [];
const harnessStableEmptyTasks: readonly Task[] = [];

function StreamingHarness({
  shell,
  scheduleFrame,
  cancelFrame,
  onFeedRender,
  onSettingsRender,
  controlsRef,
}: {
  readonly shell: ShellState;
  readonly scheduleFrame: (cb: () => void) => number;
  readonly cancelFrame: (id: number) => void;
  readonly onFeedRender: () => void;
  readonly onSettingsRender: () => void;
  readonly controlsRef: {
    pushEvent: (token: string) => void;
    setPanelExternal: (next?: BoardTab | 'settings') => void;
  };
}) {
  const [liveShell, setLiveShell] = useState<ShellState>(shell);
  const [panel, setPanel] = useState<BoardTab | 'settings' | undefined>(
    'tasks',
  );
  controlsRef.setPanelExternal = setPanel;

  const batcherRef = useRef<ReturnType<typeof createCoreEventBatcher> | null>(
    null,
  );
  if (!batcherRef.current) {
    batcherRef.current = createCoreEventBatcher({
      scheduleFrame,
      cancelFrame,
      onApply(events) {
        setLiveShell((prev) => applyCoreEvents(prev, events));
      },
    });
  }

  useEffect(() => () => batcherRef.current?.dispose(), []);

  controlsRef.pushEvent = (token: string) => {
    batcherRef.current?.push({
      type: 'message.delta',
      cursor: token,
      at: '2026-01-01T00:00:01Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'msg-active',
      text: token,
    });
  };

  const stableEnter = useCallback(harnessEnterFn, []);
  const stableShow = useCallback(
    (next?: BoardTab | 'settings') => setPanel(next),
    [],
  );
  const stableCloseSettings = useCallback(() => setPanel(undefined), []);
  const stableNoop = useCallback(harnessNoop, []);
  const firstMiniApp = liveShell.board.miniapps[0];

  return (
    <div>
      <Profiler
        id="feed"
        onRender={(_id, phase) => {
          // Streamdown 2.8.x calls a no-op setState(false) in a layout effect when
          // streaming children change, which emits React 18 alternating-fiber bailout
          // `nested-update` commits without re-rendering Feed or any FeedRow.
          if (phase !== 'nested-update') {
            onFeedRender();
          }
        }}
      >
        <Feed
          detail={false}
          messages={liveShell.bunny.messages}
          enter={stableEnter}
          answers={harnessStableAnswers}
          board={liveShell.board}
          cards={liveShell.cards}
        />
      </Profiler>
      <Composer
        value=""
        change={stableNoop}
        send={stableNoop}
        flip={stableNoop}
        detail={false}
        runningTasks={harnessStableEmptyTasks}
      />
      <Board
        tab="tasks"
        show={stableShow}
        enter={stableEnter}
        history={harnessStableHistory}
        board={liveShell.board}
        pendingCards={harnessStablePendingCards}
        selectedTaskId={null}
        onSelectTask={stableNoop}
      />
      {firstMiniApp && (
        <MiniAppSurface
          app={firstMiniApp}
          back={stableNoop}
          board={liveShell.board}
        />
      )}
      {panel === 'settings' && (
        <Profiler id="settings" onRender={onSettingsRender}>
          <Settings
            visible
            close={stableCloseSettings}
            theme="light"
            settings={liveShell.settings}
          />
        </Profiler>
      )}
    </div>
  );
}

describe('200-message feed streaming regression', () => {
  let prevWindow: unknown;
  let prevDocument: unknown;
  let prevNavigator: unknown;
  let prevNode: unknown;
  let prevEventTarget: unknown;
  let prevElement: unknown;
  let prevHTMLElement: unknown;
  let prevGetComputedStyle: unknown;
  let prevNodeFilter: unknown;
  let prevActEnv: unknown;
  let doc: FakeDocument;
  let container: FakeElement;

  beforeEach(() => {
    const g = globalThis as Record<string, unknown>;
    prevWindow = g.window;
    prevDocument = g.document;
    prevNavigator = g.navigator;
    prevNode = g.Node;
    prevEventTarget = g.EventTarget;
    prevElement = g.Element;
    prevHTMLElement = g.HTMLElement;
    prevGetComputedStyle = g.getComputedStyle;
    prevNodeFilter = g.NodeFilter;
    prevActEnv = g.IS_REACT_ACT_ENVIRONMENT;

    const win: Record<string, unknown> = {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        position: 'static',
        overflow: 'visible',
        overflowX: 'visible',
        overflowY: 'visible',
        paddingRight: '0px',
        marginRight: '0px',
        getPropertyValue: () => '',
      }),
      requestAnimationFrame: (cb: () => void) => Number(setTimeout(cb, 0)),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
      Node: FakeNode,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLIFrameElement: class HTMLIFrameElement extends FakeElement {},
    };
    doc = new FakeDocument(win);
    win.document = doc;
    win.window = win;
    g.window = win;
    g.document = doc;
    g.Node = FakeNode;
    g.EventTarget = FakeNode;
    g.Element = FakeElement;
    g.HTMLElement = FakeElement;
    g.getComputedStyle = win.getComputedStyle;
    g.NodeFilter = {
      SHOW_ELEMENT: 1,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
    };
    g.IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'node' },
      configurable: true,
    });

    container = doc.createElement('div');
    doc.body.appendChild(container);
  });

  afterEach(() => {
    const g = globalThis as Record<string, unknown>;
    g.window = prevWindow;
    g.document = prevDocument;
    g.Node = prevNode;
    g.EventTarget = prevEventTarget;
    g.Element = prevElement;
    g.HTMLElement = prevHTMLElement;
    g.getComputedStyle = prevGetComputedStyle;
    g.NodeFilter = prevNodeFilter;
    g.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNavigator,
        configurable: true,
      });
    }
  });

  it('re-renders only the active assistant row, executes 0 .find() scans, and renders Settings 0 times when closed', () => {
    const { shell } = build200MessageFixture();
    const pendingFrames: (() => void)[] = [];
    let nextRafId = 1;
    const rafMap = new Map<number, () => void>();

    const scheduleFrame = (cb: () => void) => {
      const id = nextRafId++;
      rafMap.set(id, cb);
      pendingFrames.push(cb);
      return id;
    };
    const cancelFrame = (id: number) => {
      rafMap.delete(id);
    };
    const flushFrame = () => {
      const entries = [...rafMap.entries()];
      rafMap.clear();
      for (const [, cb] of entries) cb();
    };

    let settingsRenderCount = 0;
    let feedRenderCount = 0;
    const controlsRef = {
      pushEvent: (_token: string) => {},
      setPanelExternal: (_next?: BoardTab | 'settings') => {},
    };
    const pushEvent = (token: string) => controlsRef.pushEvent(token);
    const setPanelExternal = (next?: BoardTab | 'settings') =>
      controlsRef.setPanelExternal(next);

    const feedSpy = vi.spyOn(
      Feed as unknown as {
        type: (...args: unknown[]) => unknown;
      },
      'type',
    );
    const feedRowSpy = vi.spyOn(
      FeedRow as unknown as {
        type: (props: { message: ChatMessage }) => unknown;
      },
      'type',
    );
    const composerSpy = vi.spyOn(
      Composer as unknown as { type: (...args: unknown[]) => unknown },
      'type',
    );
    const boardSpy = vi.spyOn(
      Board as unknown as { type: (...args: unknown[]) => unknown },
      'type',
    );
    const miniAppSurfaceSpy = vi.spyOn(
      MiniAppSurface as unknown as { type: (...args: unknown[]) => unknown },
      'type',
    );

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <StreamingHarness
          shell={shell}
          scheduleFrame={scheduleFrame}
          cancelFrame={cancelFrame}
          onFeedRender={() => {
            feedRenderCount += 1;
          }}
          onSettingsRender={() => {
            settingsRenderCount += 1;
          }}
          controlsRef={controlsRef}
        />,
      );
    });

    expect(feedRenderCount).toBe(1);
    expect(feedSpy).toHaveBeenCalledTimes(1);
    expect(feedRowSpy).toHaveBeenCalledTimes(200);
    expect(composerSpy).toHaveBeenCalledTimes(1);
    expect(boardSpy).toHaveBeenCalled();
    expect(miniAppSurfaceSpy).toHaveBeenCalledTimes(1);
    expect(settingsRenderCount).toBe(0);

    feedSpy.mockClear();
    feedRowSpy.mockClear();
    composerSpy.mockClear();
    boardSpy.mockClear();
    miniAppSurfaceSpy.mockClear();

    // Spy on .find() on board collections and cards during streaming.
    const libraryFindSpy = vi.spyOn(shell.board.library, 'find');
    const miniappsFindSpy = vi.spyOn(shell.board.miniapps, 'find');
    const tasksFindSpy = vi.spyOn(shell.board.tasks, 'find');
    const cardsFindSpy = vi.spyOn(shell.cards, 'find');

    // Stream 300 tokens across 10 animation frames (30 tokens/frame).
    for (let frame = 0; frame < 10; frame++) {
      act(() => {
        for (let t = 0; t < 30; t++) {
          pushEvent(`tok-${frame * 30 + t} `);
        }
      });
      act(() => {
        flushFrame();
      });
    }

    // Feed updated once per animation frame (10 updates, not 300).
    expect(feedRenderCount).toBe(1 + 10);
    expect(feedSpy).toHaveBeenCalledTimes(10);
    // Only the active assistant row rendered (once per animation frame); 0 historical row renders.
    const renderedRowIds = feedRowSpy.mock.calls.map(
      (call) => call[0].message.id,
    );
    expect(renderedRowIds).toHaveLength(10);
    expect(renderedRowIds.every((id) => id === 'msg-active')).toBe(true);
    const historicalRowRenders = renderedRowIds.filter(
      (id) => id !== 'msg-active',
    ).length;
    expect(historicalRowRenders).toBe(0);
    // Memoized sibling panels executed 0 re-renders during streaming.
    expect(composerSpy).toHaveBeenCalledTimes(0);
    expect(boardSpy).toHaveBeenCalledTimes(0);
    expect(miniAppSurfaceSpy).toHaveBeenCalledTimes(0);
    // Hidden Settings mounted 0 times and rendered 0 times.
    expect(settingsRenderCount).toBe(0);
    // Zero linear .find() scans across all board collections and cards.
    expect(libraryFindSpy).toHaveBeenCalledTimes(0);
    expect(miniappsFindSpy).toHaveBeenCalledTimes(0);
    expect(tasksFindSpy).toHaveBeenCalledTimes(0);
    expect(cardsFindSpy).toHaveBeenCalledTimes(0);

    // Verify accumulated text rendered in the active row (CommonMark trims final paragraph whitespace).
    expect(container.textContent).toContain('tok-0 ');
    expect(container.textContent).toContain('tok-299');

    // Opening Settings mounts it once; closing unmounts it.
    act(() => {
      setPanelExternal('settings');
    });
    expect(settingsRenderCount).toBe(1);
    act(() => {
      setPanelExternal(undefined);
    });
    expect(settingsRenderCount).toBe(1);

    feedSpy.mockRestore();
    feedRowSpy.mockRestore();
    composerSpy.mockRestore();
    boardSpy.mockRestore();
    miniAppSurfaceSpy.mockRestore();
    act(() => {
      root.unmount();
    });
  });

  it('mounts the real exported App and prevents Composer, Board, MiniAppSurface, and historical FeedRow re-renders during streaming', async () => {
    const { shell } = build200MessageFixture();
    const targetApp = shell.board.miniapps[0];
    if (!targetApp) throw new Error('Expected at least one fixture miniapp');
    const appDetail = {
      source: { kind: 'miniapp' as const, appId: targetApp.id },
      sessionId: `${targetApp.id}-chat`,
      segmentId: `${targetApp.id}-seg-1`,
      status: { state: 'idle' as const, label: '我在' },
      messages: [
        {
          id: 'app-msg-0',
          kind: 'user' as const,
          text: '历史需求',
          attachments: [],
          folders: [],
          at: '2026-01-01T00:00:00Z',
        },
        {
          id: 'app-msg-active',
          kind: 'assistant' as const,
          phase: 'streaming' as const,
          text: '',
          artifacts: [],
          at: '2026-01-01T00:00:00Z',
        },
      ],
      plugins: [
        {
          id: targetApp.id,
          name: targetApp.name,
          own: true,
          active: true,
          selected: true,
        },
      ],
    };
    const shellWithDetail: ShellState = {
      ...shell,
      details: { [targetApp.id]: appDetail },
    };

    let nextRafId = 1;
    const rafMap = new Map<number, () => void>();
    const win = (globalThis as Record<string, unknown>).window as Record<
      string,
      unknown
    >;
    win.requestAnimationFrame = (cb: () => void) => {
      const id = nextRafId++;
      rafMap.set(id, cb);
      return id;
    };
    win.cancelAnimationFrame = (id: number) => {
      rafMap.delete(id);
    };
    const flushFrame = () => {
      const entries = [...rafMap.entries()];
      rafMap.clear();
      for (const [, cb] of entries) cb();
    };

    let sseListener: ((event: CoreEvent) => void) | undefined;
    const mockBridge = {
      getSnapshot: vi
        .fn()
        .mockResolvedValue({ cursor: '0', state: shellWithDetail }),
      subscribe: vi.fn(
        (_opts: unknown, listener: (event: CoreEvent) => void) => {
          sseListener = listener;
          return () => {
            sseListener = undefined;
          };
        },
      ),
      searchHistory: vi.fn().mockResolvedValue([]),
      openMiniApp: vi.fn().mockResolvedValue(undefined),
      getMiniAppDetail: vi.fn().mockResolvedValue(appDetail),
    } as unknown as BunnyBridge;
    win.tinyBunny = mockBridge;

    const feedSpy = vi.spyOn(
      Feed as unknown as {
        type: (...args: unknown[]) => unknown;
      },
      'type',
    );
    const feedRowSpy = vi.spyOn(
      FeedRow as unknown as {
        type: (props: { message: ChatMessage }) => unknown;
      },
      'type',
    );
    const composerSpy = vi.spyOn(
      Composer as unknown as { type: (...args: unknown[]) => unknown },
      'type',
    );
    const tasksScreenSpy = vi.spyOn(
      TasksScreen as unknown as { type: (...args: unknown[]) => unknown },
      'type',
    );
    const miniAppSurfaceSpy = vi.spyOn(
      MiniAppSurface as unknown as { type: (...args: unknown[]) => unknown },
      'type',
    );

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sseListener).toBeDefined();

    // Open Tasks screen via the real header button in App.
    const openTasksBtn = findElements(
      container,
      (el) =>
        el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '任务',
    )[0];
    expect(openTasksBtn).toBeDefined();
    act(() => {
      openTasksBtn?.click();
    });

    // Confirm TasksScreen is mounted and Settings is NOT mounted.
    expect(tasksScreenSpy).toHaveBeenCalled();
    expect(container.textContent).not.toContain('本地生效 · 无遥测');

    feedRowSpy.mockClear();
    composerSpy.mockClear();
    tasksScreenSpy.mockClear();
    miniAppSurfaceSpy.mockClear();

    const libraryFindSpy = vi.spyOn(shellWithDetail.board.library, 'find');
    const miniappsFindSpy = vi.spyOn(shellWithDetail.board.miniapps, 'find');
    const tasksFindSpy = vi.spyOn(shellWithDetail.board.tasks, 'find');
    const cardsFindSpy = vi.spyOn(shellWithDetail.cards, 'find');

    // Stream 300 tokens across 10 animation frames into Bunny chat while Board is open.
    for (let frame = 0; frame < 10; frame++) {
      act(() => {
        for (let t = 0; t < 30; t++) {
          sseListener?.({
            type: 'message.delta',
            cursor: `b-${frame * 30 + t}`,
            at: '2026-01-01T00:00:01Z',
            source: { kind: 'bunny' },
            segmentId: 'seg-1',
            messageId: 'msg-active',
            text: `tok-${frame * 30 + t} `,
          });
        }
      });
      act(() => {
        flushFrame();
      });
    }

    const bunnyRenderedRowIds = feedRowSpy.mock.calls.map(
      (call) => call[0].message.id,
    );
    expect(bunnyRenderedRowIds).toHaveLength(10);
    expect(bunnyRenderedRowIds.every((id) => id === 'msg-active')).toBe(true);
    expect(composerSpy).toHaveBeenCalledTimes(0);
    expect(tasksScreenSpy).toHaveBeenCalledTimes(0);
    expect(libraryFindSpy).toHaveBeenCalledTimes(0);
    expect(miniappsFindSpy).toHaveBeenCalledTimes(0);
    expect(tasksFindSpy).toHaveBeenCalledTimes(0);
    expect(cardsFindSpy).toHaveBeenCalledTimes(0);

    // Switch to MiniApp desk view (mounts MiniAppSurface) via the real header button.
    const miniappsNavBtn = findElements(
      container,
      (el) =>
        el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '小程序',
    )[0];
    expect(miniappsNavBtn).toBeDefined();
    act(() => {
      miniappsNavBtn?.click();
    });
    const openAppBtn = findElements(
      container,
      (el) =>
        el.tagName === 'BUTTON' && el.textContent.includes(targetApp.name),
    )[0];
    expect(openAppBtn).toBeDefined();
    await act(async () => {
      openAppBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(miniAppSurfaceSpy).toHaveBeenCalled();
    feedRowSpy.mockClear();
    composerSpy.mockClear();
    miniAppSurfaceSpy.mockClear();

    // Stream 300 tokens across 10 animation frames into MiniApp chat while MiniAppSurface is open.
    for (let frame = 0; frame < 10; frame++) {
      act(() => {
        for (let t = 0; t < 30; t++) {
          sseListener?.({
            type: 'message.delta',
            cursor: `m-${frame * 30 + t}`,
            at: '2026-01-01T00:00:02Z',
            source: { kind: 'miniapp', appId: targetApp.id },
            segmentId: appDetail.segmentId,
            messageId: 'app-msg-active',
            text: `app-tok-${frame * 30 + t} `,
          });
        }
      });
      act(() => {
        flushFrame();
      });
    }

    const appRenderedRowIds = feedRowSpy.mock.calls.map(
      (call) => call[0].message.id,
    );
    expect(appRenderedRowIds).toHaveLength(10);
    expect(appRenderedRowIds.every((id) => id === 'app-msg-active')).toBe(true);
    expect(composerSpy).toHaveBeenCalledTimes(0);
    expect(miniAppSurfaceSpy).toHaveBeenCalledTimes(0);

    feedSpy.mockRestore();
    feedRowSpy.mockRestore();
    composerSpy.mockRestore();
    tasksScreenSpy.mockRestore();
    miniAppSurfaceSpy.mockRestore();
    act(() => {
      root.unmount();
    });
  });

  it('clears pending delta batch before overwriting liveShell during turn-over failure recovery', async () => {
    const initialShell: ShellState = {
      ...mockShell,
      bunny: {
        ...mockShell.bunny,
        segmentId: 'seg-1',
        messages: [
          {
            id: 'msg-1',
            kind: 'assistant',
            phase: 'streaming',
            text: 'Base ',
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
    const recoveredShell: ShellState = {
      ...initialShell,
      bunny: {
        ...initialShell.bunny,
        messages: [
          {
            id: 'msg-1',
            kind: 'assistant',
            phase: 'streaming',
            text: 'Base UNIQUE_CHUNK',
            artifacts: [],
            at: '2026-01-01T00:00:00Z',
          },
        ],
      },
    };

    let nextRafId = 1;
    const rafMap = new Map<number, () => void>();
    const win = (globalThis as Record<string, unknown>).window as Record<
      string,
      unknown
    >;
    win.requestAnimationFrame = (cb: () => void) => {
      const id = nextRafId++;
      rafMap.set(id, cb);
      return id;
    };
    win.cancelAnimationFrame = (id: number) => {
      rafMap.delete(id);
    };
    const flushFrame = () => {
      const entries = [...rafMap.entries()];
      rafMap.clear();
      for (const [, cb] of entries) cb();
    };

    let sseListener: ((event: CoreEvent) => void) | undefined;
    const getSnapshot = vi
      .fn()
      .mockResolvedValueOnce({ cursor: '0', state: initialShell })
      .mockResolvedValueOnce({ cursor: '1', state: recoveredShell });

    const mockBridge = {
      getSnapshot,
      subscribe: vi.fn(
        (_opts: unknown, listener: (event: CoreEvent) => void) => {
          sseListener = listener;
          return () => {
            sseListener = undefined;
          };
        },
      ),
      searchHistory: vi.fn().mockResolvedValue([]),
      realtime: {
        subscribeQueue: vi.fn(() => () => {}),
        listQueue: vi.fn().mockResolvedValue({
          conversationId: 'bunny',
          revision: '0',
          messages: [],
        }),
        prepareTurnOver: vi.fn().mockResolvedValue({
          conversationId: 'bunny',
          segmentId: 'seg-1',
          confirmationId: 'conf-1',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        turnOver: vi.fn().mockRejectedValue(new Error('timeout')),
      },
    } as unknown as BunnyBridge;
    win.tinyBunny = mockBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Trigger prepareTurnOver via Composer "更多对话操作" menu -> "翻篇，开始新一段"
    const moreBtn = findElements(
      container,
      (el) =>
        el.tagName === 'BUTTON' &&
        el.getAttribute('data-testid') === 'composer-more-btn',
    )[0];
    expect(moreBtn).toBeDefined();
    await act(async () => {
      moreBtn?.dispatchEvent({
        type: 'pointerdown',
        bubbles: true,
        button: 0,
        ctrlKey: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const turnOverBtn = findElements(
      container,
      (el) => el.getAttribute('data-testid') === 'composer-action-turnover',
    )[0];
    expect(turnOverBtn).toBeDefined();
    await act(async () => {
      turnOverBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Enqueue a pending delta with the same segmentId right before turn-over fails and recovers via snapshot.
    act(() => {
      sseListener?.({
        type: 'message.delta',
        cursor: '1',
        at: '2026-01-01T00:00:01Z',
        source: { kind: 'bunny' },
        segmentId: 'seg-1',
        messageId: 'msg-1',
        text: 'UNIQUE_CHUNK',
      });
    });

    const confirmBtn = findElements(
      container,
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('确认翻篇'),
    )[0];
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Flush any pending rAFs after snapshot recovery: the stale delta must NOT be appended a second time.
    act(() => {
      flushFrame();
    });

    const occurrences = container.textContent.split('UNIQUE_CHUNK').length - 1;
    expect(occurrences).toBe(1);

    act(() => {
      root.unmount();
    });
  });

  it('preserves archive toast when segment.changed clears messages before turnOver resolves', async () => {
    const initialShell: ShellState = {
      ...mockShell,
      bunny: {
        ...mockShell.bunny,
        segmentId: 'seg-1',
        messages: [
          {
            id: 'msg-1',
            kind: 'user',
            text: '需要归档的消息',
            attachments: [],
            folders: [],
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

    let sseListener: ((event: CoreEvent) => void) | undefined;
    const mockBridge = {
      getSnapshot: vi
        .fn()
        .mockResolvedValue({ cursor: '0', state: initialShell }),
      subscribe: vi.fn(
        (_opts: unknown, listener: (event: CoreEvent) => void) => {
          sseListener = listener;
          return () => {
            sseListener = undefined;
          };
        },
      ),
      searchHistory: vi.fn().mockResolvedValue([]),
      realtime: {
        subscribeQueue: vi.fn(() => () => {}),
        listQueue: vi.fn().mockResolvedValue({
          conversationId: 'bunny',
          revision: '0',
          messages: [],
        }),
        prepareTurnOver: vi.fn().mockResolvedValue({
          conversationId: 'bunny',
          segmentId: 'seg-1',
          confirmationId: 'conf-race',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        turnOver: vi.fn().mockImplementation(async () => {
          // Simulate segment.changed arriving and clearing messages before turnOver resolves.
          sseListener?.({
            type: 'segment.changed',
            cursor: '2',
            at: '2026-01-01T00:00:02Z',
            source: { kind: 'bunny' },
            segmentId: 'seg-2',
            previousSegmentId: 'seg-1',
            reason: 'manual',
          });
          return {
            status: 'turned-over',
            conversationId: 'bunny',
            previousSegmentId: 'seg-1',
            segmentId: 'seg-2',
          };
        }),
      },
    } as unknown as BunnyBridge;
    const win = (globalThis as Record<string, unknown>).window as Record<
      string,
      unknown
    >;
    win.tinyBunny = mockBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const moreBtn = findElements(
      container,
      (el) =>
        el.tagName === 'BUTTON' &&
        el.getAttribute('data-testid') === 'composer-more-btn',
    )[0];
    expect(moreBtn).toBeDefined();
    await act(async () => {
      moreBtn?.dispatchEvent({
        type: 'pointerdown',
        bubbles: true,
        button: 0,
        ctrlKey: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const turnOverBtn = findElements(
      container,
      (el) => el.getAttribute('data-testid') === 'composer-action-turnover',
    )[0];
    expect(turnOverBtn).toBeDefined();
    await act(async () => {
      turnOverBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const confirmBtn = findElements(
      container,
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('确认翻篇'),
    )[0];
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain(
      '已归档原话和最终答复，翻到新的一页',
    );

    act(() => {
      root.unmount();
    });
  });
});
