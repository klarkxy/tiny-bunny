import type {
  Board as BoardData,
  LibraryItem,
  MiniApp,
  Settings,
  Task,
} from '@tiny-bunny/shared-contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkFeaturesDirectory,
  scanRendererUiHygiene,
} from '../../../../scripts/check-renderer-ui-hygiene.mjs';
import { Composer, Feed } from '../Chat';
import { Button } from '../components/ui/button';
import { ChatHeader, deriveBunnyMood } from '../features/chat/ChatHeader';
import {
  DispatchNoteCard,
  resolveArtifactFileBadge,
} from '../features/chat/DispatchNoteCard';
import {
  DeliverablesView,
  matchesDrawerCategory,
} from '../features/drawer/DeliverablesView';
import { SettingsAccountSection } from '../features/settings/SettingsAccountSection';
import { SettingsFoldersSection } from '../features/settings/SettingsFoldersSection';
import { SettingsLookSection } from '../features/settings/SettingsLookSection';
import { MotionRoot } from '../lib/motion';

class FakeNode {
  private _nodeType: number;
  nodeName: string;
  private _parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(nodeType: number, nodeName: string, doc: FakeDocument) {
    this._nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = doc;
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
      (c): c is FakeElement => c instanceof FakeElement,
    );
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this._parentNode) return null;
    const idx = this._parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this._parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  getRootNode(): FakeDocument {
    return this.ownerDocument;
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
  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(value: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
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
    target?: unknown;
    currentTarget?: unknown;
    defaultPrevented?: boolean;
    preventDefault?: () => void;
    stopPropagation?: () => void;
  }): boolean {
    let stopped = false;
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
    let node: FakeNode | null = this;
    while (node && !stopped) {
      const set = node.listeners.get(evt.type);
      if (set) {
        evt.currentTarget = node;
        for (const listener of [...set]) listener(evt);
      }
      if (!evt.bubbles) break;
      node = node.parentNode;
    }
    return !evt.defaultPrevented;
  }
}

class FakeText extends FakeNode {
  private _value: string;
  constructor(value: string, doc: FakeDocument) {
    super(3, '#text', doc);
    this._value = value;
  }
  get nodeValue(): string {
    return this._value;
  }
  set nodeValue(v: string) {
    this._value = String(v);
  }
  get data(): string {
    return this._value;
  }
  set data(v: string) {
    this._value = String(v);
  }
  override get textContent(): string {
    return this._value;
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
    getPropertyValue(name: string) {
      return typeof this[name] === 'string' ? this[name] : '';
    },
    removeProperty(name: string) {
      delete this[name];
    },
  };
  private _value = '';
  type = '';
  checked = false;
  disabled = false;
  hidden = false;
  tabIndex = 0;

  constructor(
    tag: string,
    doc: FakeDocument,
    ns = 'http://www.w3.org/1999/xhtml',
  ) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns;
  }
  get localName(): string {
    return this.tagName.toLowerCase();
  }
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v);
  }
  get id(): string {
    return this.attributes.get('id') ?? '';
  }
  set id(v: string) {
    this.attributes.set('id', String(v));
  }
  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(v: string) {
    this.attributes.set('class', String(v));
  }
  setAttribute(name: string, value: string): void {
    const s = String(value);
    this.attributes.set(name, s);
    if (name === 'disabled') this.disabled = true;
    if (name === 'hidden') this.hidden = true;
    if (name === 'type') this.type = s;
  }
  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
    if (name === 'hidden') this.hidden = false;
  }
  click(): void {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', bubbles: true });
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  blur(): void {}
  scrollIntoView(): void {}
  hasPointerCapture(): boolean {
    return false;
  }
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  getBoundingClientRect() {
    return {
      top: 0,
      left: 0,
      right: 120,
      bottom: 32,
      width: 120,
      height: 32,
      x: 0,
      y: 0,
      toJSON() {
        return this;
      },
    };
  }
  closest(selector: string): FakeElement | null {
    const tag = selector.trim().toUpperCase();
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.tagName === tag) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(): FakeElement | null {
    return null;
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
}

class FakeDocument extends FakeNode {
  defaultView: Record<string, unknown>;
  documentElement: FakeElement;
  head: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;

  constructor(win: Record<string, unknown>) {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new FakeElement('html', this);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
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
    const t = new FakeText(text, this);
    t.nodeType = 8;
    t.nodeName = '#comment';
    return t;
  }
  createDocumentFragment(): FakeNode {
    return new FakeNode(11, '#document-fragment', this);
  }
  getElementById(id: string): FakeElement | null {
    return findAll(this.documentElement, (el) => el.id === id)[0] ?? null;
  }
  querySelector(): FakeElement | null {
    return null;
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
}

function findAll(
  root: FakeNode,
  predicate: (el: FakeElement) => boolean,
): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (n: FakeNode) => {
    for (const child of n.childNodes) {
      if (child instanceof FakeElement) {
        if (predicate(child)) out.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

function must<T>(v: T | undefined | null, label: string): T {
  if (v === undefined || v === null) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return v;
}

function setInputValue(input: FakeElement, nextValue: string): void {
  const desc = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(input),
    'value',
  );
  if (desc?.set) {
    desc.set.call(input, nextValue);
  } else {
    input.value = nextValue;
  }
  input.dispatchEvent({ type: 'input', bubbles: true });
  input.dispatchEvent({ type: 'change', bubbles: true });
}

const SAMPLE_SETTINGS: Settings = {
  models: {
    roles: {
      bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
      worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
      planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
      detail: { inheritWorker: true },
    },
    providers: [
      {
        id: 'minimax',
        name: 'MiniMax',
        keyConfigured: true,
        models: ['MiniMax-M2.7', 'MiniMax-M2.5'],
      },
    ],
  },
  preferences: {
    theme: 'light',
    keepInTray: true,
    history: { searchable: true, content: 'user-and-final' },
    telemetry: false,
  },
  files: {
    folders: [
      {
        folder: { id: 'folder-abc12345', name: 'tiny-bunny', kind: 'folder' },
        access: 'read',
        grantedAt: '2026-12-31T10:00:00.000Z',
      },
    ],
    confirmOriginalChanges: true,
    isolateRepositories: true,
  },
  connections: [],
};

describe('WP-UI-3: Visual System, Tokens, Unified shadcn Controls, Dispatch Sticky Note & Drawer Grid', () => {
  let savedGlobals: Record<string, unknown>;
  let doc: FakeDocument;
  let container: FakeElement;

  beforeEach(() => {
    const g = globalThis as Record<string, unknown>;
    savedGlobals = {
      window: g.window,
      document: g.document,
      navigator: g.navigator,
      Node: g.Node,
      EventTarget: g.EventTarget,
      Element: g.Element,
      HTMLElement: g.HTMLElement,
      HTMLSelectElement: g.HTMLSelectElement,
      HTMLIFrameElement: g.HTMLIFrameElement,
      getComputedStyle: g.getComputedStyle,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    };

    const computedStyle = () => ({
      display: 'block',
      visibility: 'visible',
      getPropertyValue: () => '',
    });

    const win: Record<string, unknown> = {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: computedStyle,
      matchMedia: () => ({
        matches: false,
        media: '',
        addEventListener() {},
        removeEventListener() {},
      }),
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: () => {},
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
    g.HTMLSelectElement = undefined;
    g.HTMLIFrameElement = win.HTMLIFrameElement;
    g.getComputedStyle = computedStyle;
    g.requestAnimationFrame = win.requestAnimationFrame;
    g.cancelAnimationFrame = win.cancelAnimationFrame;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'node', platform: 'Win32' },
      configurable: true,
    });

    container = doc.createElement('div');
    doc.body.appendChild(container);
  });

  afterEach(() => {
    const g = globalThis as Record<string, unknown>;
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (k === 'navigator') {
        if (v !== undefined) {
          Object.defineProperty(globalThis, 'navigator', {
            value: v,
            configurable: true,
          });
        }
      } else {
        g[k] = v;
      }
    }
  });

  it('renders DispatchNoteCard in active progress state and flips cleanly to delivered artifact card with Open and Drawer actions', () => {
    const activeTask: Task = {
      id: 'task-note-1',
      title: '整理 Q4 用户访谈纪要',
      label: '归纳第 3 / 5 份访谈',
      state: 'running',
      updatedAt: '2026-12-31T14:02:00.000Z',
      progress: { done: 3, total: 5, unit: '份' },
      childSessions: [
        {
          sessionId: 'cs-1',
          title: '转写 5 份录音',
          state: 'completed',
          updatedAt: '2026-12-31T13:58:00.000Z',
          readOnly: true,
        },
        {
          sessionId: 'cs-2',
          title: '归纳每份访谈',
          state: 'running',
          updatedAt: '2026-12-31T14:01:00.000Z',
          readOnly: true,
        },
        {
          sessionId: 'cs-3',
          title: '汇总定价相关看法',
          state: 'queued',
          updatedAt: '2026-12-31T14:01:00.000Z',
          readOnly: true,
        },
      ],
      artifacts: [],
    };

    const deliveredItem: LibraryItem = {
      id: 'lib-notes-md',
      kind: 'document',
      title: '访谈纪要 · 定价看法汇总.md',
      summary: '5 份访谈 · 2,340 字',
      source: { kind: 'bunny' },
      createdAt: '2026-12-31T14:05:00.000Z',
      fileStatus: 'available',
    };
    const completedTask: Task = {
      ...activeTask,
      state: 'completed',
      label: '已完成',
      artifacts: [
        {
          id: deliveredItem.id,
          title: deliveredItem.title,
          kind: 'document',
          fileStatus: 'available',
        },
      ],
    };

    const libraryById = new Map<string, LibraryItem>([
      [deliveredItem.id, deliveredItem],
    ]);
    const miniappsById = new Map<string, MiniApp>();
    const onSelectTask = vi.fn();
    const onOpenArtifact = vi.fn();
    const onOpenDrawer = vi.fn();

    const root = createRoot(container as unknown as Element);

    // 1. Active sticky note view
    act(() => {
      root.render(
        <DispatchNoteCard
          task={activeTask}
          libraryById={libraryById}
          miniappsById={miniappsById}
          onSelectTask={onSelectTask}
          onOpenArtifact={onOpenArtifact}
          onOpenDrawer={onOpenDrawer}
        />,
      );
    });

    const activeCard = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'dispatch-note-card',
      )[0],
      'activeCard',
    );
    expect(activeCard.getAttribute('data-note-mode')).toBe('progress');
    expect(activeCard.className).toContain('tb-note');
    expect(activeCard.className).not.toContain('delivered');

    const stepNodes = findAll(
      activeCard,
      (el) => el.tagName === 'LI' && el.hasAttribute('data-step-state'),
    );
    expect(stepNodes.map((n) => n.getAttribute('data-step-state'))).toEqual([
      'done',
      'now',
      'pending',
    ]);

    const detailBtn = must(
      findAll(
        activeCard,
        (el) => el.getAttribute('data-testid') === 'dispatch-note-detail',
      )[0],
      'detailBtn',
    );
    act(() => detailBtn.click());
    expect(onSelectTask).toHaveBeenCalledWith(activeTask);

    // 2. Delivered artifact card + flip toggle
    act(() => {
      root.render(
        <DispatchNoteCard
          task={completedTask}
          libraryById={libraryById}
          miniappsById={miniappsById}
          onSelectTask={onSelectTask}
          onOpenArtifact={onOpenArtifact}
          onOpenDrawer={onOpenDrawer}
        />,
      );
    });

    const deliveredCard = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'dispatch-note-card',
      )[0],
      'deliveredCard',
    );
    expect(deliveredCard.getAttribute('data-note-mode')).toBe('delivered');
    expect(deliveredCard.className).toContain('delivered');
    expect(deliveredCard.textContent).toContain('已交付');
    expect(deliveredCard.textContent).toContain('MD');
    expect(deliveredCard.textContent).toContain('访谈纪要 · 定价看法汇总.md');

    const openBtn = must(
      findAll(
        deliveredCard,
        (el) => el.getAttribute('data-testid') === 'dispatch-note-open',
      )[0],
      'openBtn',
    );
    act(() => openBtn.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('lib-notes-md', 'system');

    const drawerBtn = must(
      findAll(
        deliveredCard,
        (el) => el.getAttribute('data-testid') === 'dispatch-note-drawer',
      )[0],
      'drawerBtn',
    );
    act(() => drawerBtn.click());
    expect(onOpenDrawer).toHaveBeenCalledTimes(1);

    // Flip back to progress steps and back to delivered
    const flipBtn = must(
      findAll(
        deliveredCard,
        (el) => el.getAttribute('data-testid') === 'dispatch-note-flip',
      )[0],
      'flipBtn',
    );
    act(() => flipBtn.click());
    const flippedCard = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'dispatch-note-card',
      )[0],
      'flippedCard',
    );
    expect(flippedCard.getAttribute('data-note-mode')).toBe('progress');

    // Also verify Feed renders DispatchNoteCard for kind='progress'
    act(() => {
      root.render(
        <Feed
          detail={false}
          messages={[
            {
              id: 'msg-prog-1',
              kind: 'progress',
              taskId: completedTask.id,
              at: '2026-12-31T14:05:00.000Z',
            },
          ]}
          enter={() => {}}
          answers={{}}
          board={{
            tasks: [completedTask],
            library: [deliveredItem],
            miniapps: [],
          }}
          cards={[]}
          onOpenArtifact={onOpenArtifact}
          onOpenDrawer={onOpenDrawer}
        />,
      );
    });
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'dispatch-note-card',
      ),
    ).toHaveLength(1);

    act(() => root.unmount());
  });

  it('renders Drawer DeliverablesView with search, category filter chips, 2-column grid, and Collapsible evidence', () => {
    const board: BoardData = {
      tasks: [],
      miniapps: [],
      library: [
        {
          id: 'd-1',
          kind: 'document',
          title: '向量数据库价格对比.md',
          summary: '三家定价方案对比',
          source: { kind: 'bunny' },
          createdAt: '2026-12-31T10:00:00.000Z',
        },
        {
          id: 'd-2',
          kind: 'file',
          title: '发票核对结果.xlsx',
          summary: 'Q4 报销单核对表',
          source: { kind: 'bunny' },
          createdAt: '2026-12-31T11:00:00.000Z',
        },
        {
          id: 'd-3',
          kind: 'file',
          title: '登录页改动.diff',
          summary: '重构登录页表单代码改动',
          source: { kind: 'bunny' },
          createdAt: '2026-12-31T12:00:00.000Z',
        },
        {
          id: 'e-1',
          kind: 'file',
          role: 'evidence',
          title: '回归测试日志.txt',
          summary: '全量通过',
          source: { kind: 'bunny' },
          createdAt: '2026-12-31T12:05:00.000Z',
        },
      ],
    };

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <DeliverablesView
          board={board}
          enter={() => {}}
          onOpenArtifact={() => {}}
          onTellBunny={() => {}}
          onOpenHistory={() => {}}
          onClose={() => {}}
        />,
      );
    });

    // Zero raw <details> elements in Drawer
    expect(findAll(container, (el) => el.tagName === 'DETAILS')).toHaveLength(
      0,
    );

    const grid = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'drawer-deliverables-grid',
      )[0],
      'grid',
    );
    expect(grid.className).toContain('tb-drawer-grid');
    expect(
      findAll(
        grid,
        (el) => el.getAttribute('data-testid') === 'drawer-deliverable-card',
      ),
    ).toHaveLength(3);

    // Filter by category: 代码改动
    const codeChip = must(
      findAll(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '代码改动',
      )[0],
      'codeChip',
    );
    act(() => codeChip.click());
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'drawer-deliverable-card',
      ).map((el) => el.getAttribute('data-library-id')),
    ).toEqual(['d-3']);

    // Reset to 全部 and filter via search input
    const allChip = must(
      findAll(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '全部',
      )[0],
      'allChip',
    );
    act(() => allChip.click());

    const searchInput = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'drawer-search-input',
      )[0],
      'searchInput',
    );
    act(() => setInputValue(searchInput, '发票'));
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'drawer-deliverable-card',
      ).map((el) => el.getAttribute('data-library-id')),
    ).toEqual(['d-2']);

    act(() => root.unmount());
  });

  it('distinguishes background work and failures while prioritizing pending decisions', () => {
    expect(deriveBunnyMood({ state: 'background', label: '后台运行' })).toBe(
      'background',
    );
    expect(deriveBunnyMood({ state: 'failed', label: '执行失败' })).toBe(
      'failed',
    );
    expect(deriveBunnyMood({ state: 'failed', label: '执行失败' }, true)).toBe(
      'waiting',
    );
    expect(deriveBunnyMood({ state: 'stopped', label: '已停止' })).toBe('idle');
  });

  it('renders ChatHeader BunnyAvatar mood states, Composer neutral disabled send button, and unified shadcn Button/Select/Segmented controls', () => {
    const onUpdatePreferences = vi.fn();
    const root = createRoot(container as unknown as Element);

    // 1. ChatHeader mood transitions & absence of pink .pill
    act(() => {
      root.render(
        <ChatHeader
          status={{ state: 'working', label: '后台在整理访谈纪要' }}
          hasPendingDecision={false}
          route={{ kind: 'chat' }}
          activeTaskCount={2}
          activePlugins={[]}
          onExitMiniApp={() => {}}
          onTogglePlugin={() => {}}
          onOpenMiniAppPreview={() => {}}
          onToggleTasks={() => {}}
          onToggleMiniAppList={() => {}}
          onOpenDrawer={() => {}}
          onOpenHistory={() => {}}
          onOpenPalette={() => {}}
          onOpenSettings={() => {}}
        />,
      );
    });
    const busyAvatar = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'bunny-avatar',
      )[0],
      'busyAvatar',
    );
    expect(busyAvatar.getAttribute('data-mood')).toBe('busy');
    expect(
      findAll(container, (el) => el.className.includes('pill')),
    ).toHaveLength(0);

    act(() => {
      root.render(
        <ChatHeader
          status={{ state: 'idle', label: '有一件事等你决定' }}
          hasPendingDecision
          route={{ kind: 'chat' }}
          activeTaskCount={1}
          activePlugins={[]}
          onExitMiniApp={() => {}}
          onTogglePlugin={() => {}}
          onOpenMiniAppPreview={() => {}}
          onToggleTasks={() => {}}
          onToggleMiniAppList={() => {}}
          onOpenDrawer={() => {}}
          onOpenHistory={() => {}}
          onOpenPalette={() => {}}
          onOpenSettings={() => {}}
        />,
      );
    });
    const waitingAvatar = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'bunny-avatar',
      )[0],
      'waitingAvatar',
    );
    expect(waitingAvatar.getAttribute('data-mood')).toBe('waiting');

    // 2. Composer disabled send button uses .tb-send-btn and enables with draft
    act(() => {
      root.render(
        <MotionRoot>
          <Composer value="" change={() => {}} send={() => {}} detail={false} />
        </MotionRoot>,
      );
    });
    const sendDisabled = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'composer-send-btn',
      )[0],
      'sendDisabled',
    );
    expect(sendDisabled.disabled).toBe(true);
    expect(sendDisabled.className).toContain('tb-send-btn');

    // 3. Unified Button semantic variants + SettingsLookSection segmented theme + SettingsAccountSection shadcn Select (zero native <select>)
    act(() => {
      root.render(
        <div>
          <Button variant="primary">主操作</Button>
          <Button variant="secondary">次操作</Button>
          <Button variant="ghost">幽灵</Button>
          <Button variant="destructive">删除</Button>
          <SettingsLookSection
            visible
            theme="light"
            settings={SAMPLE_SETTINGS}
            onUpdatePreferences={onUpdatePreferences}
          />
          <SettingsAccountSection visible settings={SAMPLE_SETTINGS} />
          <SettingsFoldersSection
            folders={SAMPLE_SETTINGS.files.folders}
            onChooseAndGrantFolder={async () => {}}
            onRevokeFolder={async () => {}}
          />
        </div>,
      );
    });

    // Zero native <select> elements anywhere in Settings sections
    expect(findAll(container, (el) => el.tagName === 'SELECT')).toHaveLength(0);
    // 4 role models rendered as shadcn Select comboboxes
    expect(
      findAll(container, (el) => el.getAttribute('role') === 'combobox'),
    ).toHaveLength(4);

    // Segmented theme control triggers dark theme update
    const darkThemeBtn = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'theme-option-dark',
      )[0],
      'darkThemeBtn',
    );
    act(() => darkThemeBtn.click());
    expect(onUpdatePreferences).toHaveBeenCalledWith({ theme: 'dark' });

    act(() => root.unmount());
  });

  it('enforces the WP-UI-3 lint gate: catches raw <button>, <select>, <details>, style={{, and hardcoded px tokens while keeping features/ clean', () => {
    const dirtySource = `
      // Comment mentioning <button> and style={{ color: 'red' }} should be ignored
      export function BadFeature() {
        return (
          <div style={{ marginTop: 8 }} className="rounded-[9px] text-[11px]">
            <button type="button">Raw</button>
            <select><option>A</option></select>
            <details><summary>More</summary></details>
          </div>
        );
      }
    `;
    const violations = scanRendererUiHygiene(dirtySource, 'BadFeature.tsx');
    const ruleIds = violations.map((v) => v.ruleId);
    expect(ruleIds).toContain('no-raw-button');
    expect(ruleIds).toContain('no-raw-select');
    expect(ruleIds).toContain('no-raw-details');
    expect(ruleIds).toContain('no-inline-style');
    expect(ruleIds).toContain('no-hardcoded-px-tokens');
    expect(violations.every((v) => v.line >= 5)).toBe(true);

    // Live packages/renderer/src/features/ directory must have 0 hygiene violations!
    expect(checkFeaturesDirectory()).toEqual([]);

    // Regression: comment-like sequences inside string literals (`//`, `/*`) must NOT mask violations!
    const stringLiteralBypassSource = `
      export function Sneaky() {
        const sep = 'a//b'; return <div style={{ marginTop: 4 }} />;
      }
      export function SneakyGlob() {
        const glob = 'src/**/*';
        return <div className="rounded-[9px]" />;
      }
      /** trailing jsdoc */
    `;
    const bypassViolations = scanRendererUiHygiene(
      stringLiteralBypassSource,
      'Sneaky.tsx',
    );
    const bypassRuleIds = bypassViolations.map((v) => v.ruleId);
    expect(bypassRuleIds).toContain('no-inline-style');
    expect(bypassRuleIds).toContain('no-hardcoded-px-tokens');
  });

  it('fixes Margo review regressions: file badge parsing, drawer category classification (summary keywords & image), and highlight clear on unavailable cards', () => {
    // 1. Version numbers & URLs must not be mistaken for file extensions
    expect(resolveArtifactFileBadge('竞品分析 v2.1', 'document')).toBe('DOC');
    expect(resolveArtifactFileBadge('https://example.com', 'link')).toBe(
      'LINK',
    );
    expect(resolveArtifactFileBadge('访谈词云草图', 'image', 'png')).toBe(
      'PNG',
    );
    expect(resolveArtifactFileBadge('访谈词云草图', 'image')).toBe('IMG');

    // 2. Summary containing "代码改动" must NOT hide a markdown document from "文档" filter; images appear under "文件"
    const docWithCodeSummary: LibraryItem = {
      id: 'lib-doc-code-summary',
      kind: 'document',
      title: '访谈纪要.md',
      summary: '来自 修复登录页代码改动',
      source: { kind: 'bunny' },
      createdAt: '2026-12-31T10:00:00.000Z',
    };
    const imgItem: LibraryItem = {
      id: 'lib-img-1',
      kind: 'image',
      title: '访谈词云草图.png',
      summary: '来自 整理访谈纪要',
      source: { kind: 'bunny' },
      createdAt: '2026-12-31T10:05:00.000Z',
    };
    expect(matchesDrawerCategory(docWithCodeSummary, 'doc')).toBe(true);
    expect(matchesDrawerCategory(docWithCodeSummary, 'code')).toBe(false);
    expect(matchesDrawerCategory(imgItem, 'file')).toBe(true);

    // 3. Unavailable highlighted card still clears highlight via "交给 Bunny"
    const onClearHighlight = vi.fn();
    const missingItem: LibraryItem = {
      id: 'lib-missing-1',
      kind: 'file',
      title: '已移动报告.pdf',
      summary: '摘要',
      fileStatus: 'missing',
      source: { kind: 'bunny' },
      createdAt: '2026-12-31T11:00:00.000Z',
    };
    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <DeliverablesView
          board={{ tasks: [], miniapps: [], library: [missingItem] }}
          highlightedLibraryId={missingItem.id}
          onClearHighlightedLibraryId={onClearHighlight}
          enter={() => {}}
          onTellBunny={() => {}}
          onOpenHistory={() => {}}
          onClose={() => {}}
        />,
      );
    });
    const tellBtn = must(
      findAll(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.getAttribute('aria-label') === '将「已移动报告.pdf」交给 Bunny',
      )[0],
      'tellBtn',
    );
    act(() => tellBtn.click());
    expect(onClearHighlight).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });
});
