import type {
  BunnyBridge,
  ChatMessage,
  CliExtensionsBridge,
  HistoryEntry,
  RetainedWorktreeRecord,
  Settings,
  ShellState,
  SwarmMemberRecord,
  SwarmSnapshot,
  SwarmSummary,
} from '@tiny-bunny/shared-contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { Feed } from '../Chat';
import { PortalContainerProvider } from '../components/ui/portal-container';
import { WorkersConfigPanel } from '../components/WorkersConfigPanel';
import { HistorySearchView } from '../features/drawer/HistorySearchView';
import { RetainedWorktreesSection } from '../features/settings/RetainedWorktreesSection';
import { SwarmDetailView } from '../features/swarm/SwarmDetailView';
import { MotionRoot } from '../lib/motion';
import { TasksScreen } from '../screens/TasksScreen';
import * as appStores from '../stores';
import { createNavigationStore, getActiveAppId } from '../stores';

// Lightweight synthetic DOM compatible with Radix Portal / DropdownMenu / AlertDialog / Select.
class TestNode {
  private _nodeType: number;
  nodeName: string;
  private _parentNode: TestNode | null = null;
  childNodes: TestNode[] = [];
  ownerDocument: TestDocument;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(nodeType: number, nodeName: string, doc: TestDocument) {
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
  get parentNode(): TestNode | null {
    return this._parentNode;
  }
  set parentNode(v: TestNode | null) {
    this._parentNode = v;
  }
  get parentElement(): TestElement | null {
    return this._parentNode instanceof TestElement ? this._parentNode : null;
  }
  get children(): TestElement[] {
    return this.childNodes.filter(
      (c): c is TestElement => c instanceof TestElement,
    );
  }
  get firstChild(): TestNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): TestNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): TestNode | null {
    if (!this._parentNode) return null;
    const idx = this._parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this._parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get isConnected(): boolean {
    let cur: TestNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  getRootNode(): TestDocument {
    return this.ownerDocument;
  }
  appendChild<T extends TestNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends TestNode>(child: T, ref: TestNode | null): T {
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
  removeChild<T extends TestNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  contains(node: TestNode | null): boolean {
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
    button?: number;
    ctrlKey?: boolean;
    key?: string;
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
    let node: TestNode | null = this;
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

class TestText extends TestNode {
  private _value: string;
  constructor(value: string, doc: TestDocument) {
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

class TestElement extends TestNode {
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
  private _value = '';
  checked = false;
  disabled = false;
  hidden = false;
  tabIndex = 0;

  constructor(
    tag: string,
    doc: TestDocument,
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
  get options(): TestElement[] {
    return findAll(this, (el) => el.tagName === 'OPTION');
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
  get firstElementChild(): TestElement | null {
    return this.children[0] ?? null;
  }
  get nextElementSibling(): TestElement | null {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    const idx = siblings.indexOf(this);
    return idx >= 0 ? (siblings[idx + 1] ?? null) : null;
  }
  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.attributes) {
      if (k.startsWith('data-')) {
        out[
          k.slice(5).replace(/-([a-z])/gu, (_, c: string) => c.toUpperCase())
        ] = v;
      }
    }
    return out;
  }
  setAttribute(name: string, value: string): void {
    const s = String(value);
    this.attributes.set(name, s);
    if (name === 'disabled') this.disabled = true;
    if (name === 'hidden') this.hidden = true;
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
  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
    if (name === 'hidden') this.hidden = false;
  }
  click(): void {
    this.dispatchEvent({ type: 'click', bubbles: true });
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
  querySelectorAll(): TestElement[] {
    return [];
  }
  querySelector(): TestElement | null {
    return null;
  }
  closest(selector: string): TestElement | null {
    const tag = selector.trim().toUpperCase();
    let cur: TestElement | null = this;
    while (cur) {
      if (cur.tagName === tag) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  insertAdjacentElement(
    pos: 'beforebegin' | 'afterbegin' | 'beforeend' | 'afterend',
    el: TestElement,
  ): TestElement {
    if (pos === 'afterbegin') this.insertBefore(el, this.firstChild);
    else if (pos === 'beforeend') this.appendChild(el);
    else if (pos === 'beforebegin' && this.parentNode) {
      this.parentNode.insertBefore(el, this);
    } else if (pos === 'afterend' && this.parentNode) {
      this.parentNode.insertBefore(el, this.nextSibling);
    }
    return el;
  }
  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

class TestDocument extends TestNode {
  defaultView: Record<string, unknown>;
  documentElement: TestElement;
  head: TestElement;
  body: TestElement;
  activeElement: TestElement | null = null;

  constructor(win: Record<string, unknown>) {
    super(9, '#document', null as unknown as TestDocument);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new TestElement('html', this);
    this.head = new TestElement('head', this);
    this.body = new TestElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }
  getElementById(id: string): TestElement | null {
    return findAll(this.documentElement, (el) => el.id === id)[0] ?? null;
  }
  getElementsByTagName(tag: string): TestElement[] {
    const target = tag.toUpperCase();
    return findAll(this.documentElement, (el) => el.tagName === target);
  }
  createElement(tag: string): TestElement {
    return new TestElement(tag, this);
  }
  createElementNS(ns: string, tag: string): TestElement {
    return new TestElement(tag, this, ns);
  }
  createTextNode(text: string): TestText {
    return new TestText(text, this);
  }
  createComment(text: string): TestText {
    const t = new TestText(text, this);
    t.nodeType = 8;
    t.nodeName = '#comment';
    return t;
  }
  createDocumentFragment(): TestNode {
    return new TestNode(11, '#document-fragment', this);
  }
  querySelectorAll(): TestElement[] {
    return [];
  }
  querySelector(): TestElement | null {
    return null;
  }
  createTreeWalker(root: TestNode) {
    const items = findAll(root, () => true);
    let idx = -1;
    let cur: TestElement | null = null;
    return {
      get currentNode() {
        return cur;
      },
      nextNode() {
        idx += 1;
        cur = items[idx] ?? null;
        return cur;
      },
    };
  }
}

function findAll(
  root: TestNode,
  predicate: (el: TestElement) => boolean,
): TestElement[] {
  const out: TestElement[] = [];
  const walk = (n: TestNode) => {
    for (const child of n.childNodes) {
      if (child instanceof TestElement) {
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

const BASE_SETTINGS: Settings = {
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
    folders: [],
    confirmOriginalChanges: true,
    isolateRepositories: true,
  },
  connections: [],
};

function makeMember(
  overrides: Partial<SwarmMemberRecord> = {},
): SwarmMemberRecord {
  return {
    id: 'mem-worker-1',
    swarmId: 'sw-1',
    name: 'worker-1',
    role: 'worker',
    brief: '改登录页样式与表单',
    state: 'working',
    profileId: 'builtin:worker',
    backendKind: 'builtin',
    access: 'read-write',
    workspaceKind: 'share',
    workspaceLifecycle: 'active',
    stopReason: null,
    branch: 'worker/sw-1/worker-1',
    worktreePath: '/tmp/wt/worker-1',
    generation: 1,
    createdAt: '2026-12-31T10:00:00.000Z',
    updatedAt: '2026-12-31T10:01:00.000Z',
    ...overrides,
  };
}

function makeSwarmSnapshot(): SwarmSnapshot {
  const coord = makeMember({
    id: 'mem-coord',
    name: 'coordinator',
    role: 'coordinator',
    brief: '统筹分工',
    state: 'waiting',
    workspaceKind: 'inherit',
    branch: undefined,
    worktreePath: undefined,
  });
  const dev = makeMember();
  return {
    swarm: {
      id: 'sw-1',
      title: '重构登录页',
      goal: '把登录表单换成新样式',
      mode: 'team',
      status: 'active',
      sourceConversationId: 'bunny',
      rootWorkspacePath: 'H:\\Temp\\demo-repo',
      coordinatorMemberId: coord.id,
      createdAt: '2026-12-31T10:00:00.000Z',
      updatedAt: '2026-12-31T10:02:00.000Z',
    },
    members: [coord, dev],
    messages: [],
    decisions: [],
    memberCounts: {
      total: 2,
      pending: 0,
      working: 1,
      waiting: 1,
      stopped: 0,
      killed: 0,
    },
    pendingDecisions: 0,
    lastSeq: 0,
  };
}

function makeSwarmSummary(snap: SwarmSnapshot): SwarmSummary {
  return {
    ...snap.swarm,
    memberCounts: snap.memberCounts,
    pendingDecisions: snap.pendingDecisions,
    lastSeq: snap.lastSeq,
    members: snap.members,
  };
}

describe('WP-UI-2: Information Architecture, Settings Navigation, WP-C10/C11, WP-E4, WP-E2', () => {
  let savedGlobals: Record<string, unknown>;
  let doc: TestDocument;
  let container: TestElement;
  let win: Record<string, unknown>;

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
      DocumentFragment: g.DocumentFragment,
      NodeFilter: g.NodeFilter,
      getComputedStyle: g.getComputedStyle,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    };

    const computedStyle = () => ({
      display: 'block',
      visibility: 'visible',
      position: 'static',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      paddingRight: '0px',
      marginRight: '0px',
      getPropertyValue: () => '',
    });

    win = {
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
      Node: TestNode,
      Element: TestElement,
      HTMLElement: TestElement,
      HTMLSelectElement: TestElement,
      HTMLIFrameElement: class HTMLIFrameElement extends TestElement {},
    };
    doc = new TestDocument(win);
    win.document = doc;
    win.window = win;

    class FakeDocFragment extends TestNode {
      constructor() {
        super(11, '#document-fragment', doc);
      }
    }
    win.DocumentFragment = FakeDocFragment;

    g.window = win;
    g.document = doc;
    g.Node = TestNode;
    g.EventTarget = TestNode;
    g.Element = TestElement;
    g.HTMLElement = TestElement;
    g.HTMLSelectElement = TestElement;
    g.HTMLIFrameElement = win.HTMLIFrameElement;
    g.DocumentFragment = FakeDocFragment;
    g.getComputedStyle = computedStyle;
    g.requestAnimationFrame = win.requestAnimationFrame;
    g.cancelAnimationFrame = win.cancelAnimationFrame;
    g.NodeFilter = {
      SHOW_ELEMENT: 1,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
    };
    g.IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'node', platform: 'Win32' },
      configurable: true,
    });

    container = doc.createElement('div');
    doc.body.appendChild(container);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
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

  it('implements WP-UI-2 topbar IA, 5-section left-nav Settings (centralized Planner, unified CliExtensionsPanel, embedded Usage), and E4 Pure History hide dialog', async () => {
    const histEntry: HistoryEntry = {
      id: 'hist-seg1-u1',
      at: '2026-12-31T10:00:00.000Z',
      role: 'user',
      entryKind: 'user',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      text: '帮我调研一下新版定价策略',
      artifacts: [],
    };
    const deleteHistoryEntry = vi.fn().mockResolvedValue({ deleted: 1 });
    const listInstalledPlugins = vi.fn().mockResolvedValue([]);
    const getUsage = vi.fn().mockResolvedValue({
      scope: 'conversation',
      totals: {
        inputTokens: 1200,
        outputTokens: 600,
        totalTokens: 1800,
        costUsd: 0.02,
      },
      byModel: [],
    });

    const shell: ShellState = {
      mode: { kind: 'bunny' },
      bunny: {
        source: { kind: 'bunny' },
        conversationId: 'bunny',
        segmentId: 'seg-1',
        status: { state: 'idle', label: '我在' },
        messages: [],
      },
      board: {
        tasks: [
          {
            id: 't-1',
            title: '整理访谈纪要',
            label: '进行中',
            state: 'running',
            updatedAt: '2026-12-31T10:05:00.000Z',
            artifacts: [],
          },
        ],
        library: [],
        miniapps: [
          {
            id: 'kanban',
            name: '看板',
            purpose: '卡片式待办',
            category: 'tool',
            state: 'stopped',
          },
        ],
      },
      details: {},
      cards: [],
      notices: [],
      settings: BASE_SETTINGS,
    };

    const snap = makeSwarmSnapshot();
    const swarmSummary = makeSwarmSummary(snap);

    const bridge = {
      getSnapshot: vi.fn().mockResolvedValue({ cursor: 'ev-1', state: shell }),
      subscribe: vi.fn(() => () => {}),
      searchHistory: vi.fn().mockResolvedValue([histEntry]),
      queryHistory: vi.fn().mockResolvedValue({
        items: [histEntry],
        hasMore: false,
        totalMatched: 1,
      }),
      deleteHistoryEntry,
      listSwarms: vi.fn().mockResolvedValue([swarmSummary]),
      getSwarm: vi.fn().mockResolvedValue(snap),
      listWorkerProfiles: vi.fn().mockResolvedValue({
        profiles: [],
        routingMode: 'auto',
      }),
      getWorkerOccupancy: vi.fn().mockResolvedValue({
        buckets: [],
        updatedAt: '2026-12-31T10:00:00.000Z',
      }),
      getWorkerConcurrency: vi.fn().mockResolvedValue({
        globalMaxConcurrent: 4,
        backendLimits: {},
        adapterLimits: {},
        providerAuthLimits: {},
        modelLimits: {},
        profileLimits: {},
        externalPoolLimits: {},
        workspaceWriteLimit: 1,
      }),
      listWorkerAdapters: vi.fn().mockResolvedValue([]),
      listRetainedWorktrees: vi.fn().mockResolvedValue([]),
      cliExtensions: {
        listMcpServers: vi.fn().mockResolvedValue([]),
        getSessionMcp: vi.fn().mockResolvedValue({ kind: 'inherit' }),
        listInstalledPlugins,
        listMarketplacePlugins: vi.fn().mockResolvedValue([]),
        listLocalPlugins: vi.fn().mockResolvedValue([]),
        listSkills: vi.fn().mockResolvedValue([]),
      } as unknown as CliExtensionsBridge,
      cliChat: {
        listCommands: vi.fn().mockResolvedValue(
          ['compact', 'new', 'new-bunny', 'usage'].map((name) => {
            const source = name === 'new-bunny' ? 'bunny' : 'builtin';
            return {
              id: `${source}:${name}`,
              name,
              aliases: name === 'new' ? ['clear'] : [],
              source,
              availability: 'available',
              description: name,
            };
          }),
        ),
        getUsage,
      },
      realtime: {
        listQueue: vi.fn().mockResolvedValue({
          conversationId: 'bunny',
          revision: '0',
          messages: [],
        }),
        subscribeQueue: vi.fn(() => () => {}),
        prepareTurnOver: vi.fn().mockResolvedValue({
          conversationId: 'bunny',
          segmentId: 'seg-1',
          confirmationId: 'conf-bunny-1',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        turnOver: vi.fn().mockResolvedValue({
          status: 'turned-over',
          previousSegmentId: 'seg-1',
          segmentId: 'seg-2',
        }),
        compactConversation: vi.fn().mockResolvedValue({
          status: 'not-needed',
        }),
      },
    } as unknown as BunnyBridge;

    win.tinyBunny = bridge;

    const stores = appStores.createAppStores();
    const createStores = vi
      .spyOn(appStores, 'createAppStores')
      .mockReturnValueOnce(stores);
    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    createStores.mockRestore();

    await act(async () => stores.conversation.setDraft('bunny', '/'));
    const options = findAll(
      container,
      (el) => el.getAttribute('role') === 'option',
    );
    expect(options.map((el) => el.textContent).join(' ')).toContain('/usage');
    expect(options.map((el) => el.textContent).join(' ')).not.toMatch(
      /\/(compact|new|clear)/,
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    await act(async () => {
      stores.conversation.setDraft('bunny', '');
      stores.navigation.setOverlay('palette');
    });
    const palette = must(
      findAll(container, (el) => el.getAttribute('role') === 'dialog')[0],
      'palette',
    );
    expect(palette.textContent).toContain('/usage');
    expect(palette.textContent).not.toMatch(/压缩|翻篇|\/(compact|new|clear)/);
    await act(async () => stores.navigation.setOverlay(null));

    // 1. Topbar has ONLY 任务, 小程序, and ⋯ 更多 (no old 展开看板 / 蜂群协同 / 设置 top-level buttons).
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'nav-tasks',
      ),
    ).toHaveLength(1);
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'nav-miniapp',
      ),
    ).toHaveLength(1);
    expect(
      findAll(container, (el) => el.getAttribute('data-testid') === 'nav-more'),
    ).toHaveLength(1);
    expect(
      findAll(container, (el) => el.getAttribute('aria-label') === '展开看板'),
    ).toHaveLength(0);
    expect(
      findAll(container, (el) => el.getAttribute('aria-label') === '蜂群协同'),
    ).toHaveLength(0);

    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'composer-more-btn',
      ),
    ).toHaveLength(0);
    const modelButton = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'composer-model-btn',
      )[0],
      'composer model settings',
    );
    expect(modelButton.getAttribute('aria-label')).toBe('选择模型');
    expect(modelButton.getAttribute('title')).toBe('选择模型');
    await act(async () => {
      modelButton.click();
    });
    expect(stores.navigation.getState().route).toMatchObject({
      kind: 'settings',
      section: 'account',
    });
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'settings-section-account',
      ),
    ).toHaveLength(1);
    await act(async () => stores.navigation.closePanel());

    const historyButton = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'composer-history-btn',
      )[0],
      'composer history',
    );
    expect(historyButton.getAttribute('aria-label')).toBe('找以前的对话');
    await act(async () => {
      historyButton.click();
    });
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'drawer-history-view',
      ),
    ).toHaveLength(1);
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'history-hide-hist-seg1-u1',
      ),
    ).toHaveLength(1);

    // 2. Click 任务 -> shows both regular task AND swarm task; click swarm -> 3 tabs only (NO 工作器与并发 tab).
    const tasksBtn = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'nav-tasks',
      )[0],
      'tasksBtn',
    );
    await act(async () => {
      tasksBtn.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('整理访谈纪要');
    expect(container.textContent).toContain('重构登录页');

    const swarmRow = must(
      findAll(
        container,
        (el) => el.getAttribute('data-swarm-row-id') === 'sw-1',
      )[0],
      'swarmRow',
    );
    await act(async () => {
      swarmRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const swarmTabButtons = findAll(
      container,
      (el) => el.getAttribute('role') === 'tab',
    );
    expect(swarmTabButtons.map((b) => b.textContent)).toHaveLength(3);
    expect(container.textContent).not.toContain('工作器与并发');

    // 3. Open ⋯ 更多 -> 找以前的对话 -> WP-E4 hide entry with ConfirmAlertDialog
    const moreNavBtn = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'nav-more',
      )[0],
      'moreNavBtn',
    );
    await act(async () => {
      moreNavBtn.dispatchEvent({
        type: 'pointerdown',
        bubbles: true,
        button: 0,
        ctrlKey: false,
      });
      await Promise.resolve();
    });
    const historyMenuItem = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'menu-history',
      )[0],
      'historyMenuItem',
    );
    await act(async () => {
      historyMenuItem.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const hideBtn = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'history-hide-hist-seg1-u1',
      )[0],
      'hideBtn',
    );
    await act(async () => {
      hideBtn.click();
      await Promise.resolve();
    });
    const hideDialog = must(
      findAll(container, (el) => el.getAttribute('role') === 'alertdialog')[0],
      'hideDialog',
    );
    expect(hideDialog.textContent).toContain(
      '原始运行记录仍保留在本地运行时数据中',
    );
    const confirmHideBtn = must(
      findAll(
        hideDialog,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '确认隐藏',
      )[0],
      'confirmHideBtn',
    );
    await act(async () => {
      confirmHideBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteHistoryEntry).toHaveBeenCalledWith('hist-seg1-u1');

    // 4. Open ⋯ 更多 -> 设置 -> verify all 5 left-nav sections
    await act(async () => {
      moreNavBtn.dispatchEvent({
        type: 'pointerdown',
        bubbles: true,
        button: 0,
        ctrlKey: false,
      });
      await Promise.resolve();
    });
    const settingsMenuItem = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'menu-settings',
      )[0],
      'settingsMenuItem',
    );
    await act(async () => {
      settingsMenuItem.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Account section centralizes ALL 4 role models including Planner.
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-role-model') === 'planner',
      ),
    ).toHaveLength(1);
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-role-model') === 'bunny',
      ),
    ).toHaveLength(1);
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-role-model') === 'worker',
      ),
    ).toHaveLength(1);
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-role-model') === 'detail',
      ),
    ).toHaveLength(1);

    // Apps section mounts ONE unified CliExtensionsPanel with sub-tabs sharing one data load.
    const appsNav = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'settings-nav-apps',
      )[0],
      'appsNav',
    );
    await act(async () => {
      appsNav.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'extensions-apps-tabs',
      ),
    ).toHaveLength(1);
    expect(listInstalledPlugins).toHaveBeenCalledTimes(1);

    // Look section embeds Usage stats directly.
    const lookNav = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'settings-nav-look',
      )[0],
      'lookNav',
    );
    await act(async () => {
      lookNav.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'usage-stats-section',
      ),
    ).toHaveLength(1);
    expect(getUsage).toHaveBeenCalledTimes(1);

    // Advanced section hosts WorkersConfigPanel (only mount in app).
    const advancedNav = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'settings-nav-advanced',
      )[0],
      'advancedNav',
    );
    await act(async () => {
      advancedNav.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'advanced-tab-workers',
      ),
    ).toHaveLength(1);

    act(() => {
      root.unmount();
    });
  });

  it('wires WP-C10 member stop, confirmed kill, finishSwarm, and distinct Swarm report reflow notice in Feed', async () => {
    const snap = makeSwarmSnapshot();
    const stopSwarmMember = vi
      .fn()
      .mockResolvedValue(makeMember({ state: 'stopped' }));
    const coordMember = must(snap.members[0], 'coordMember');
    const killSwarmMember = vi.fn().mockResolvedValue({
      ...snap,
      members: [coordMember, makeMember({ state: 'killed' })],
    });
    const finishSwarm = vi.fn().mockResolvedValue({
      ...snap,
      swarm: { ...snap.swarm, status: 'completed' },
    });

    const bridge = {
      listSwarms: vi.fn().mockResolvedValue([makeSwarmSummary(snap)]),
      getSwarm: vi.fn().mockResolvedValue(snap),
      listWorkerProfiles: vi.fn().mockResolvedValue({
        profiles: [],
        routingMode: 'auto',
      }),
      stopSwarmMember,
      killSwarmMember,
      finishSwarm,
    } as unknown as BunnyBridge;

    const portalLayer = doc.createElement('div');
    container.appendChild(portalLayer);
    const host = doc.createElement('div');
    container.appendChild(host);

    const root = createRoot(host as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <SwarmDetailView
              bridge={bridge}
              swarms={[makeSwarmSummary(snap)]}
              initialSwarmId="sw-1"
              onSwarmsUpdated={() => {}}
              onClose={() => {}}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Coordinator must NOT expose kill button; worker-1 exposes both stop and kill.
    expect(
      findAll(
        host,
        (el) =>
          el.getAttribute('data-testid') === 'swarm-member-kill-mem-coord',
      ),
    ).toHaveLength(0);

    const stopBtn = must(
      findAll(
        host,
        (el) =>
          el.getAttribute('data-testid') === 'swarm-member-stop-mem-worker-1',
      )[0],
      'stopBtn',
    );
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    expect(stopSwarmMember).toHaveBeenCalledWith('sw-1', 'mem-worker-1');

    // Kill button requires ConfirmAlertDialog confirmation!
    const killBtn = must(
      findAll(
        host,
        (el) =>
          el.getAttribute('data-testid') === 'swarm-member-kill-mem-worker-1',
      )[0],
      'killBtn',
    );
    await act(async () => {
      killBtn.click();
      await Promise.resolve();
    });
    expect(killSwarmMember).not.toHaveBeenCalled();

    const killDialog = must(
      findAll(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'killDialog',
    );
    const confirmKillBtn = must(
      findAll(
        killDialog,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '确认终止',
      )[0],
      'confirmKillBtn',
    );
    await act(async () => {
      confirmKillBtn.click();
      await Promise.resolve();
    });
    expect(killSwarmMember).toHaveBeenCalledWith('sw-1', 'mem-worker-1');

    // Finish Swarm button calls finishSwarm.
    const finishBtn = must(
      findAll(
        host,
        (el) => el.getAttribute('data-testid') === 'swarm-finish-btn',
      )[0],
      'finishBtn',
    );
    await act(async () => {
      finishBtn.click();
      await Promise.resolve();
    });
    expect(finishSwarm).toHaveBeenCalledWith('sw-1');

    // Distinct Swarm completion reflow notice in Feed (NOT .reply assistant bubble).
    const swarmNotice: ChatMessage = {
      id: 'msg-swarm-sw-1',
      kind: 'notice',
      tone: 'info',
      reportKind: 'swarm',
      text: 'Team Swarm 已完成：登录页重构完成。',
      at: '2026-12-31T10:15:00.000Z',
    };
    const feedHost = doc.createElement('div');
    container.appendChild(feedHost);
    const feedRoot = createRoot(feedHost as unknown as Element);
    act(() => {
      feedRoot.render(
        <Feed
          detail={false}
          messages={[swarmNotice]}
          enter={() => {}}
          answers={{}}
          board={{ tasks: [], library: [], miniapps: [] }}
          cards={[]}
        />,
      );
    });
    const reportCard = must(
      findAll(
        feedHost,
        (el) => el.getAttribute('data-testid') === 'swarm-report-notice',
      )[0],
      'reportCard',
    );
    expect(reportCard.getAttribute('data-report-kind')).toBe('swarm');
    expect(reportCard.textContent).toContain('蜂群协作汇报');
    expect(reportCard.textContent).toContain('Team Swarm 已完成');
    expect(
      findAll(feedHost, (el) => el.className.includes('reply')),
    ).toHaveLength(0);

    act(() => {
      feedRoot.unmount();
      root.unmount();
    });
  });

  it('wires WP-C11 Retained Worktrees list with safety badges and force-cleanup ConfirmAlertDialog inside WorkersConfigPanel', async () => {
    const cleanWt: RetainedWorktreeRecord = {
      id: 'wt-clean',
      swarmId: 'sw-1',
      swarmTitle: '蜂群 A',
      memberId: 'mem-1',
      memberName: 'clean-dev',
      sourceWorkspacePath: '/repo',
      worktreePath: '/wt/clean-dev',
      branch: 'worker/sw-1/clean-dev',
      reason: 'member-killed',
      retainedAt: '2026-12-31T10:00:00.000Z',
      existsOnDisk: true,
      hasActiveOwner: false,
      dirty: false,
      unmergedCommits: 0,
      inspectionFailed: false,
    };
    const dirtyWt: RetainedWorktreeRecord = {
      id: 'wt-dirty',
      swarmId: 'sw-2',
      swarmTitle: '蜂群 B',
      memberId: 'mem-2',
      memberName: 'dirty-dev',
      sourceWorkspacePath: '/repo',
      worktreePath: '/wt/dirty-dev',
      branch: 'worker/sw-2/dirty-dev',
      reason: 'swarm-deleted',
      retainedAt: '2026-12-31T10:05:00.000Z',
      existsOnDisk: true,
      hasActiveOwner: false,
      dirty: true,
      unmergedCommits: 2,
      inspectionFailed: false,
      diffStat: '3 files changed, 42 insertions(+)',
    };
    const activeWt: RetainedWorktreeRecord = {
      id: 'wt-active',
      swarmId: 'sw-3',
      swarmTitle: '蜂群 C',
      memberId: 'mem-3',
      memberName: 'busy-dev',
      sourceWorkspacePath: '/repo',
      worktreePath: '/wt/busy-dev',
      branch: 'worker/sw-3/busy-dev',
      reason: 'unconfirmed-exit',
      retainedAt: '2026-12-31T10:06:00.000Z',
      existsOnDisk: true,
      hasActiveOwner: true,
      dirty: false,
      unmergedCommits: 0,
      inspectionFailed: false,
    };

    const cleanupRetainedWorktree = vi.fn().mockResolvedValue({
      id: 'wt-clean',
      worktreePath: '/wt/clean-dev',
      cleaned: true,
      forced: false,
    });

    const workersBridge = {
      listWorkerProfiles: vi.fn().mockResolvedValue({
        profiles: [],
        routingMode: 'auto',
      }),
      getWorkerOccupancy: vi.fn().mockResolvedValue({
        buckets: [],
        updatedAt: '2026-12-31T10:00:00.000Z',
      }),
      getWorkerConcurrency: vi.fn().mockResolvedValue({
        globalMaxConcurrent: 4,
        backendLimits: {},
        adapterLimits: {},
        providerAuthLimits: {},
        modelLimits: {},
        profileLimits: {},
        externalPoolLimits: {},
        workspaceWriteLimit: 1,
      }),
      listWorkerAdapters: vi.fn().mockResolvedValue([]),
      listRetainedWorktrees: vi
        .fn()
        .mockResolvedValue([cleanWt, dirtyWt, activeWt]),
      cleanupRetainedWorktree,
    };

    const portalLayer = doc.createElement('div');
    container.appendChild(portalLayer);
    const host = doc.createElement('div');
    container.appendChild(host);

    const root = createRoot(host as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <WorkersConfigPanel bridge={workersBridge} visible />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const section = must(
      findAll(
        host,
        (el) => el.getAttribute('data-testid') === 'retained-worktrees-section',
      )[0],
      'retainedSection',
    );
    expect(section.textContent).toContain('可安全清理');
    expect(section.textContent).toContain('有未提交修改');
    expect(section.textContent).toContain('2 个未合并提交');
    expect(section.textContent).toContain('活跃占用中');

    // Active owner cleanup button is disabled.
    const activeCleanupBtn = must(
      findAll(
        section,
        (el) => el.getAttribute('data-testid') === 'cleanup-worktree-wt-active',
      )[0],
      'activeCleanupBtn',
    );
    expect(activeCleanupBtn.disabled).toBe(true);

    // Clean worktree cleans up directly with force: false.
    const cleanCleanupBtn = must(
      findAll(
        section,
        (el) => el.getAttribute('data-testid') === 'cleanup-worktree-wt-clean',
      )[0],
      'cleanCleanupBtn',
    );
    await act(async () => {
      cleanCleanupBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cleanupRetainedWorktree).toHaveBeenCalledWith('wt-clean', {
      force: false,
    });

    // Dirty/unmerged worktree requires ConfirmAlertDialog before calling force: true!
    cleanupRetainedWorktree.mockClear();
    const dirtyCleanupBtn = must(
      findAll(
        section,
        (el) => el.getAttribute('data-testid') === 'cleanup-worktree-wt-dirty',
      )[0],
      'dirtyCleanupBtn',
    );
    await act(async () => {
      dirtyCleanupBtn.click();
      await Promise.resolve();
    });
    expect(cleanupRetainedWorktree).not.toHaveBeenCalled();

    const forceDialog = must(
      findAll(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'forceDialog',
    );
    const confirmForceBtn = must(
      findAll(
        forceDialog,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.textContent.includes('强制清理（不可恢复）'),
      )[0],
      'confirmForceBtn',
    );
    await act(async () => {
      confirmForceBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cleanupRetainedWorktree).toHaveBeenCalledWith('wt-dirty', {
      force: true,
    });

    act(() => {
      root.unmount();
    });
  });

  it('uses strictly two-step prepareTurnOver + turnOver for MiniApp conversations (WP-E2)', async () => {
    const prepareTurnOver = vi.fn().mockResolvedValue({
      conversationId: 'miniapp:kanban',
      segmentId: 'kanban-seg-1',
      confirmationId: 'conf-kanban-1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const turnOver = vi.fn().mockResolvedValue({
      status: 'turned-over',
      previousSegmentId: 'kanban-seg-1',
      segmentId: 'kanban-seg-2',
    });

    const kanbanApp = {
      id: 'kanban',
      name: '看板',
      purpose: '待办看板',
      category: 'tool' as const,
      state: 'running' as const,
    };
    const kanbanDetail = {
      source: { kind: 'miniapp' as const, appId: 'kanban' },
      conversationId: 'miniapp:kanban',
      sessionId: 'kanban-session',
      segmentId: 'kanban-seg-1',
      status: { state: 'idle' as const, label: '我在' },
      messages: [],
      plugins: [
        { ...kanbanApp, own: true, active: true, selected: true },
        {
          id: 'notes',
          name: '笔记',
          own: false,
          active: false,
          selected: false,
        },
      ],
    };
    const shell: ShellState = {
      mode: { kind: 'bunny' },
      bunny: {
        source: { kind: 'bunny' },
        conversationId: 'bunny',
        segmentId: 'seg-1',
        status: { state: 'idle', label: '我在' },
        messages: [],
      },
      board: { tasks: [], library: [], miniapps: [kanbanApp] },
      details: { kanban: kanbanDetail },
      cards: [],
      notices: [],
      settings: BASE_SETTINGS,
    };

    win.tinyBunny = {
      getSnapshot: vi.fn().mockResolvedValue({ cursor: 'ev-1', state: shell }),
      subscribe: vi.fn(() => () => {}),
      searchHistory: vi.fn().mockResolvedValue([]),
      openMiniApp: vi.fn().mockResolvedValue(undefined),
      getMiniAppDetail: vi.fn().mockResolvedValue(kanbanDetail),
      updateMiniAppPlugins: vi.fn().mockResolvedValue(undefined),
      realtime: {
        listQueue: vi.fn().mockResolvedValue({
          conversationId: 'miniapp:kanban',
          revision: '0',
          messages: [],
        }),
        subscribeQueue: vi.fn(() => () => {}),
        prepareTurnOver,
        turnOver,
      },
    } as unknown as BunnyBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open MiniApp list and enter kanban.
    const miniAppNav = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'nav-miniapp',
      )[0],
      'miniAppNav',
    );
    await act(async () => {
      miniAppNav.click();
      await Promise.resolve();
    });
    const kanbanRow = must(
      findAll(
        container,
        (el) => el.getAttribute('data-miniapp-id') === 'kanban',
      )[0],
      'kanbanRow',
    );
    await act(async () => {
      kanbanRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const plugins = must(
      findAll(
        container,
        (el) => el.getAttribute('aria-label') === '临时插件',
      )[0],
      'plugins',
    );
    await act(async () => plugins.click());
    const applyButton = () =>
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'apply-plugin-changes',
      )[0];
    expect(applyButton()).toBeUndefined();
    const toggle = must(
      findAll(
        container,
        (el) => el.getAttribute('aria-label') === '切换插件 笔记',
      )[0],
      'plugin switch',
    );
    await act(async () => toggle.click());
    expect(applyButton()?.textContent).toBe('应用插件更改');
    await act(async () => toggle.click());
    expect(applyButton()).toBeUndefined();
    await act(async () => toggle.click());
    expect(prepareTurnOver).not.toHaveBeenCalled();
    await act(async () => must(applyButton(), 'apply changes').click());
    expect(prepareTurnOver).toHaveBeenCalledWith('miniapp:kanban');
    expect(turnOver).not.toHaveBeenCalled();
    expect(container.textContent).toContain('应用插件更改会开始新对话');
    expect(container.textContent).toContain('找以前的对话');
    expect(container.textContent).not.toMatch(/翻篇|压缩/);
    const cancel = must(
      findAll(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent === '取消',
      )[0],
      'cancel plugin changes',
    );
    await act(async () => cancel.click());
    expect(turnOver).not.toHaveBeenCalled();
    await act(async () => plugins.click());
    await act(async () => must(applyButton(), 'retry apply').click());
    expect(prepareTurnOver).toHaveBeenCalledTimes(2);

    const confirmBtn = must(
      findAll(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('确认开始新对话'),
      )[0],
      'confirmBtn',
    );
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('已应用插件更改并开始新对话');
    expect(turnOver).toHaveBeenCalledTimes(1);
    expect(turnOver).toHaveBeenCalledWith('miniapp:kanban', {
      confirmationId: 'conf-kanban-1',
    });

    act(() => {
      root.unmount();
    });
  });

  it('fixes Margo P2 regressions: Settings preserves MiniApp returnAppId across section switches, TasksScreen restores focus when selected task disappears, RetainedWorktrees disables sibling buttons while busy, and HistorySearchView prunes hidden neighbors from open context', async () => {
    // 1. Settings section switching preserves returnAppId from MiniApp
    const nav = createNavigationStore();
    nav.openMiniApp('notes');
    nav.openUsageDrawer();
    expect(nav.getState().route).toEqual({
      kind: 'settings',
      section: 'look',
      returnAppId: 'notes',
    });
    expect(getActiveAppId(nav.getState().route)).toBe('notes');

    nav.openSettings('account');
    expect(nav.getState().route).toEqual({
      kind: 'settings',
      section: 'account',
      returnAppId: 'notes',
    });
    expect(getActiveAppId(nav.getState().route)).toBe('notes');

    nav.openSettings('advanced', { advancedTab: 'workers' });
    expect(nav.getState().route).toEqual({
      kind: 'settings',
      section: 'advanced',
      advancedTab: 'workers',
      returnAppId: 'notes',
    });
    nav.closePanel();
    expect(nav.getState().route).toEqual({
      kind: 'miniapp',
      appId: 'notes',
      preview: false,
    });

    // 2. TasksScreen restores focus to task list <aside> when selected task is removed
    const taskBoard = {
      tasks: [
        {
          id: 'task-vanish',
          title: '临时任务',
          label: '进行中',
          state: 'running' as const,
          updatedAt: '2026-12-31T10:00:00.000Z',
          artifacts: [],
        },
      ],
      library: [],
      miniapps: [],
    };
    const tasksHost = doc.createElement('div');
    container.appendChild(tasksHost);
    const tasksRoot = createRoot(tasksHost as unknown as Element);
    act(() => {
      tasksRoot.render(
        <TasksScreen
          board={taskBoard}
          pendingCards={[]}
          swarms={[]}
          selectedTaskId="task-vanish"
          isSwarmView={false}
          enter={() => {}}
          onSelectTask={() => {}}
          onOpenSwarm={() => {}}
          onBackToTasksList={() => {}}
          onOpenDrawer={() => {}}
          onOpenWorkersSettings={() => {}}
          onSwarmsUpdated={() => {}}
          onClose={() => {}}
        />,
      );
    });
    act(() => {
      tasksRoot.render(
        <TasksScreen
          board={{ tasks: [], library: [], miniapps: [] }}
          pendingCards={[]}
          swarms={[]}
          selectedTaskId="task-vanish"
          isSwarmView={false}
          enter={() => {}}
          onSelectTask={() => {}}
          onOpenSwarm={() => {}}
          onBackToTasksList={() => {}}
          onOpenDrawer={() => {}}
          onOpenWorkersSettings={() => {}}
          onSwarmsUpdated={() => {}}
          onClose={() => {}}
        />,
      );
    });
    const tasksListAside = must(
      findAll(
        tasksHost,
        (el) => el.getAttribute('data-testid') === 'tasks-list-view',
      )[0],
      'tasksListAside',
    );
    expect(doc.activeElement).toBe(tasksListAside);

    // 3. RetainedWorktreesSection disables sibling row buttons while one cleanup is in-flight
    let resolveCleanup!: (v: {
      id: string;
      worktreePath: string;
      cleaned: boolean;
      forced: boolean;
    }) => void;
    const wtA: RetainedWorktreeRecord = {
      id: 'wt-a',
      swarmId: 'sw-1',
      swarmTitle: '蜂群 A',
      memberId: 'm-a',
      memberName: 'dev-a',
      sourceWorkspacePath: '/repo',
      worktreePath: '/wt/a',
      branch: 'worker/a',
      reason: 'member-killed',
      retainedAt: '2026-12-31T10:00:00.000Z',
      existsOnDisk: true,
      hasActiveOwner: false,
      dirty: false,
      unmergedCommits: 0,
      inspectionFailed: false,
    };
    const wtB: RetainedWorktreeRecord = {
      ...wtA,
      id: 'wt-b',
      memberId: 'm-b',
      memberName: 'dev-b',
      worktreePath: '/wt/b',
      branch: 'worker/b',
    };
    const wtHost = doc.createElement('div');
    container.appendChild(wtHost);
    const wtRoot = createRoot(wtHost as unknown as Element);
    await act(async () => {
      wtRoot.render(
        <RetainedWorktreesSection
          bridge={{
            listRetainedWorktrees: vi.fn().mockResolvedValue([wtA, wtB]),
            cleanupRetainedWorktree: vi.fn(
              () =>
                new Promise<{
                  id: string;
                  worktreePath: string;
                  cleaned: boolean;
                  forced: boolean;
                }>((res) => {
                  resolveCleanup = res;
                }),
            ),
          }}
          visible
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const btnA = must(
      findAll(
        wtHost,
        (el) => el.getAttribute('data-testid') === 'cleanup-worktree-wt-a',
      )[0],
      'btnA',
    );
    const btnB = must(
      findAll(
        wtHost,
        (el) => el.getAttribute('data-testid') === 'cleanup-worktree-wt-b',
      )[0],
      'btnB',
    );
    act(() => {
      btnA.click();
    });
    expect(btnA.disabled).toBe(true);
    expect(btnB.disabled).toBe(true);
    await act(async () => {
      resolveCleanup({
        id: 'wt-a',
        worktreePath: '/wt/a',
        cleaned: true,
        forced: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // 4. HistorySearchView prunes hidden entry A from open neighbor context B
    const entryA: HistoryEntry = {
      id: 'hist-a',
      at: '2026-12-31T10:00:00.000Z',
      role: 'user',
      entryKind: 'user',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      text: 'SECRET_ENTRY_A',
      artifacts: [],
    };
    const entryB: HistoryEntry = {
      id: 'hist-b',
      at: '2026-12-31T10:01:00.000Z',
      role: 'assistant',
      phase: 'final',
      entryKind: 'reply',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      text: 'NEIGHBOR_ENTRY_B',
      artifacts: [],
    };
    const portalLayer = doc.createElement('div');
    container.appendChild(portalLayer);
    const histHost = doc.createElement('div');
    container.appendChild(histHost);
    const histRoot = createRoot(histHost as unknown as Element);
    await act(async () => {
      histRoot.render(
        <PortalContainerProvider
          container={portalLayer as unknown as HTMLElement}
        >
          <HistorySearchView
            board={{ tasks: [], library: [], miniapps: [] }}
            history={[]}
            historyPage={{
              items: [entryA, entryB],
              hasMore: false,
              totalMatched: 2,
            }}
            enter={() => {}}
            onQueryHistory={() => {}}
            onLocateHistory={vi.fn().mockResolvedValue({
              status: 'ok',
              context: {
                entry: entryB,
                before: [entryA],
                after: [],
                location: {
                  entryId: entryB.id,
                  source: { kind: 'bunny' },
                  segmentId: 'seg-1',
                },
              },
            })}
            onDeleteHistoryEntry={vi.fn().mockResolvedValue(true)}
            onBack={() => {}}
            onClose={() => {}}
          />
        </PortalContainerProvider>,
      );
      await Promise.resolve();
    });
    const entryBBtn = must(
      findAll(
        histHost,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.textContent.includes('NEIGHBOR_ENTRY_B'),
      )[0],
      'entryBBtn',
    );
    await act(async () => {
      entryBBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const ctxPanel = must(
      findAll(histHost, (el) => el.id === 'history-context-hist-b')[0],
      'ctxPanel',
    );
    expect(ctxPanel.textContent).toContain('SECRET_ENTRY_A');

    const hideABtn = must(
      findAll(
        histHost,
        (el) => el.getAttribute('data-testid') === 'history-hide-hist-a',
      )[0],
      'hideABtn',
    );
    await act(async () => {
      hideABtn.click();
      await Promise.resolve();
    });
    const confirmHide = must(
      findAll(
        portalLayer,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '确认隐藏',
      )[0],
      'confirmHide',
    );
    await act(async () => {
      confirmHide.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctxPanel.textContent).not.toContain('SECRET_ENTRY_A');

    act(() => {
      histRoot.unmount();
      wtRoot.unmount();
      tasksRoot.unmount();
    });
  });
});
