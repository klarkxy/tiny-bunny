import type {
  Board as BoardData,
  BoardTab,
  BunnyBridge,
  ChatMessage,
  CliBridgesBridge,
  CliSessionDiff,
  HistoryEntry,
  HistoryEntryContext,
  HistorySearchPage,
  ShellState,
} from '@tiny-bunny/shared-contract';
import { mockSettings, mockShell } from '@tiny-bunny/shared-contract/mock-data';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  historyMatchSnippet,
  historySearchTerms,
} from '../features/drawer/history-types';
import { App } from '../main';
import { Board } from '../Panels';

class FakeNode {
  nodeType: number;
  nodeName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument.body || cur === this.ownerDocument)
        return true;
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
  style: Record<string, string> = {};
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  open = false;
  scrollHeight = 1200;
  scrollTo = vi.fn();
  focusSpy = vi.fn();
  scrollIntoViewSpy = vi.fn();
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(
    tagName: string,
    doc: FakeDocument,
    ns = 'http://www.w3.org/1999/xhtml',
  ) {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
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

  get tabIndex(): number {
    const raw = this.attributes.get('tabindex');
    return raw !== undefined ? Number(raw) : -1;
  }
  set tabIndex(v: number) {
    this.attributes.set('tabindex', String(v));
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
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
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

  dispatchEvent(event: {
    type: string;
    bubbles?: boolean;
    key?: string;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
    target?: unknown;
    currentTarget?: unknown;
    defaultPrevented?: boolean;
    preventDefault?: () => void;
    stopPropagation?: () => void;
  }): boolean {
    let stopped = false;
    const evt = {
      ...event,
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
    this.focus();
    this.dispatchEvent({ type: 'click', bubbles: true });
  }

  keyDown(
    key: string,
    mods: {
      altKey?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
    } = {},
  ): void {
    this.dispatchEvent({ type: 'keydown', bubbles: true, key, ...mods });
  }

  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  focus(options?: { preventScroll?: boolean }): void {
    this.ownerDocument.activeElement = this;
    this.focusSpy(options);
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  scrollIntoView(options?: unknown): void {
    this.scrollIntoViewSpy(options);
  }

  querySelector(selector: string): FakeElement | null {
    const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)="(.+)"\]$/u);
    if (attrMatch) {
      const attr = attrMatch[1];
      const rawExpected = attrMatch[2];
      if (!attr || rawExpected === undefined) return null;
      const expected = rawExpected.replace(/\\(["\\])/gu, '$1');
      return (
        findElements(this, (el) => el.getAttribute(attr) === expected)[0] ??
        null
      );
    }
    return null;
  }
}

class FakeDocument extends FakeNode {
  defaultView: Record<string, unknown>;
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(win: Record<string, unknown>) {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  getElementById(id: string): FakeElement | null {
    return (
      findElements(this.body, (el) => el.getAttribute('id') === id)[0] ?? null
    );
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

function createBoardFixture(): BoardData {
  return {
    miniapps: [
      {
        id: 'app-editor',
        name: '文档编辑器',
        purpose: '编辑和润色文档',
        category: 'tool',
        state: 'running',
      },
    ],
    library: [
      {
        id: 'lib-doc-1',
        kind: 'document',
        title: '季度复盘报告',
        summary: 'Q4 复盘总结',
        source: { kind: 'bunny' },
        createdAt: '2026-01-01T10:00:00Z',
        spaceId: 'space-a',
        spaceName: '研发空间',
        appId: 'app-editor',
      },
      {
        id: 'lib-link-2',
        kind: 'link',
        title: '发布清单链接',
        summary: '上线检查链接',
        source: { kind: 'bunny' },
        createdAt: '2026-01-01T11:00:00Z',
        spaceId: 'space-b',
        spaceName: '产品空间',
      },
      {
        id: 'lib-file-3',
        kind: 'file',
        title: '架构图.pdf',
        summary: '系统拓扑文件',
        source: { kind: 'bunny' },
        createdAt: '2026-01-01T12:00:00Z',
        spaceId: 'space-a',
        spaceName: '研发空间',
      },
    ],
    tasks: [
      {
        id: 'task-1',
        title: '重构看板无障碍能力',
        label: '正在处理焦点恢复与实时播报',
        state: 'running',
        updatedAt: '2026-01-01T10:30:00Z',
        spaceId: 'space-a',
        spaceName: '研发空间',
        sessionId: 'session:1234567890abcdef',
        childSessions: [
          {
            sessionId: 'session:fedcba0987654321',
            title: '子代理 A',
            state: 'running',
            updatedAt: '2026-01-01T10:31:00Z',
            readOnly: true,
          },
        ],
        artifacts: [
          {
            id: 'lib-doc-1',
            title: '季度复盘报告',
            kind: 'document',
            appId: 'app-editor',
          },
          { id: 'lib-link-2', title: '发布清单链接', kind: 'link' },
          { id: 'lib-file-3', title: '架构图.pdf', kind: 'file' },
        ],
      },
      {
        id: 'task-2',
        title: '同步产品文档',
        label: '等待确认',
        state: 'waiting',
        updatedAt: '2026-01-01T11:00:00Z',
        spaceId: 'space-b',
        spaceName: '产品空间',
        artifacts: [],
      },
    ],
  };
}

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function flushRafQueue(queue: Array<() => void>): void {
  while (queue.length > 0) {
    const cb = queue.shift();
    cb?.();
  }
}

function TabsBoardHarness({ board }: { readonly board: BoardData }) {
  const [tab, setTab] = useState<BoardTab>('tasks');
  return (
    <Board
      tab={tab}
      show={(next) => {
        if (next) setTab(next);
      }}
      enter={() => {}}
      history={[]}
      board={board}
      pendingCards={[]}
      selectedTaskId={null}
      onSelectTask={() => {}}
    />
  );
}

function FilterChipBoardHarness({ board }: { readonly board: BoardData }) {
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  return (
    <Board
      tab="tasks"
      show={() => {}}
      enter={() => {}}
      history={[]}
      onQueryHistory={() => {}}
      historyPage={{ items: [], totalMatched: 0, hasMore: false }}
      board={board}
      pendingCards={[]}
      selectedTaskId={selectedTaskId}
      onSelectTask={setSelectedTaskId}
    />
  );
}

function FocusRestoreBoardHarness({
  initialBoard,
  historyPage,
  historyContext,
  enterMock,
  onRegisterSetBoard,
}: {
  readonly initialBoard: BoardData;
  readonly historyPage: HistorySearchPage;
  readonly historyContext: HistoryEntryContext;
  readonly enterMock: (app?: BoardData['miniapps'][number]) => void;
  readonly onRegisterSetBoard: (setter: (next: BoardData) => void) => void;
}) {
  const [boardState, setBoardState] = useState<BoardData>(initialBoard);
  const [tab, setTab] = useState<BoardTab>('tasks');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  onRegisterSetBoard(setBoardState);
  return (
    <Board
      tab={tab}
      show={(next) => {
        if (next) setTab(next);
      }}
      enter={enterMock}
      history={[]}
      onQueryHistory={() => {}}
      historyPage={historyPage}
      onLocateHistory={async () => ({
        status: 'ok',
        context: historyContext,
      })}
      onJumpToHistory={() => ({ mode: 'archived-segment' })}
      onTellBunny={() => {}}
      board={boardState}
      pendingCards={[]}
      selectedTaskId={selectedTaskId}
      onSelectTask={setSelectedTaskId}
    />
  );
}

describe('Accessible UI primitives for Board, Task Detail, Artifact Catalog, Pure History, and Chat', () => {
  let prevWindow: unknown;
  let prevDocument: unknown;
  let prevNavigator: unknown;
  let prevHTMLElement: unknown;
  let prevActEnv: unknown;
  let doc: FakeDocument;
  let container: FakeElement;
  let rafQueue: Array<() => void>;

  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    prevDocument = (globalThis as Record<string, unknown>).document;
    prevNavigator = (globalThis as Record<string, unknown>).navigator;
    prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
    prevActEnv = (globalThis as Record<string, unknown>)
      .IS_REACT_ACT_ENVIRONMENT;
    rafQueue = [];

    const win: Record<string, unknown> = {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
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
    (globalThis as Record<string, unknown>).window = win;
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).HTMLElement = FakeElement;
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
    (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
      prevActEnv;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNavigator,
        configurable: true,
      });
    }
  });

  it('implements Board category tabs with ARIA tablist/tabpanel semantics, roving tabIndex, no aria-pressed, and Arrow/Home/End navigation', () => {
    const board = createBoardFixture();

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(<TabsBoardHarness board={board} />);
    });

    const tablist = must(
      findElements(container, (el) => el.getAttribute('role') === 'tablist')[0],
      'tablist',
    );
    expect(tablist.getAttribute('aria-label')).toBe('看板分类');

    const tabs = findElements(
      container,
      (el) => el.getAttribute('role') === 'tab',
    );
    expect(tabs).toHaveLength(3);
    const tab0 = must(tabs[0], 'tab0');
    const tab1 = must(tabs[1], 'tab1');
    const tab2 = must(tabs[2], 'tab2');
    const tabpanel = must(
      findElements(
        container,
        (el) => el.getAttribute('role') === 'tabpanel',
      )[0],
      'tabpanel',
    );
    const panelId = tabpanel.getAttribute('id');
    expect(panelId).toBeTruthy();

    // No aria-pressed on role="tab" buttons; active tab has tabIndex=0 and aria-selected=true.
    for (const t of tabs) {
      expect(t.hasAttribute('aria-pressed')).toBe(false);
      expect(t.getAttribute('aria-controls')).toBe(panelId);
    }
    expect(tab0.getAttribute('aria-selected')).toBe('true');
    expect(tab0.getAttribute('tabindex')).toBe('0');
    expect(tab1.getAttribute('aria-selected')).toBe('false');
    expect(tab1.getAttribute('tabindex')).toBe('-1');
    expect(tabpanel.getAttribute('aria-labelledby')).toBe(
      tab0.getAttribute('id'),
    );

    // ArrowRight moves to Library and transfers focus.
    act(() => {
      tab0.keyDown('ArrowRight');
    });
    expect(tab1.getAttribute('aria-selected')).toBe('true');
    expect(tab1.getAttribute('tabindex')).toBe('0');
    expect(tab0.getAttribute('tabindex')).toBe('-1');
    expect(doc.activeElement).toBe(tab1);
    expect(tabpanel.getAttribute('aria-labelledby')).toBe(
      tab1.getAttribute('id'),
    );

    // End moves to Miniapps.
    act(() => {
      tab1.keyDown('End');
    });
    expect(tab2.getAttribute('aria-selected')).toBe('true');
    expect(doc.activeElement).toBe(tab2);

    // ArrowRight wraps around to Tasks.
    act(() => {
      tab2.keyDown('ArrowRight');
    });
    expect(tab0.getAttribute('aria-selected')).toBe('true');
    expect(doc.activeElement).toBe(tab0);

    // ArrowLeft wraps around to Miniapps.
    act(() => {
      tab0.keyDown('ArrowLeft');
    });
    expect(tab2.getAttribute('aria-selected')).toBe('true');
    expect(doc.activeElement).toBe(tab2);

    // Home moves back to Tasks.
    act(() => {
      tab2.keyDown('Home');
    });
    expect(tab0.getAttribute('aria-selected')).toBe('true');
    expect(doc.activeElement).toBe(tab0);

    // Modified keystrokes (Ctrl+ArrowRight) are ignored.
    act(() => {
      tab0.keyDown('ArrowRight', { ctrlKey: true });
    });
    expect(tab0.getAttribute('aria-selected')).toBe('true');

    act(() => {
      root.unmount();
    });
  });

  it('renders FilterChipGroup with aria-pressed and non-color selected cues across Board space filters, Task Detail child sessions, and Pure History semantic groups', () => {
    const board = createBoardFixture();

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(<FilterChipBoardHarness board={board} />);
    });

    // Space filter group
    const spaceGroup = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'FIELDSET' &&
          el.getAttribute('aria-label') === '按空间筛选',
      )[0],
      'spaceGroup',
    );
    const spaceButtons = findElements(
      spaceGroup,
      (el) => el.tagName === 'BUTTON',
    );
    expect(spaceButtons).toHaveLength(3);
    const spaceBtn0 = must(spaceButtons[0], 'spaceBtn0');
    const spaceBtn1 = must(spaceButtons[1], 'spaceBtn1');
    expect(spaceBtn0.getAttribute('aria-pressed')).toBe('true');
    expect(findElements(spaceBtn0, (el) => el.tagName === 'SVG')).toHaveLength(
      1,
    );
    expect(spaceBtn1.getAttribute('aria-pressed')).toBe('false');
    expect(findElements(spaceBtn1, (el) => el.tagName === 'SVG')).toHaveLength(
      0,
    );

    act(() => {
      spaceBtn1.click();
    });
    expect(spaceBtn0.getAttribute('aria-pressed')).toBe('false');
    expect(spaceBtn1.getAttribute('aria-pressed')).toBe('true');
    expect(findElements(spaceBtn1, (el) => el.tagName === 'SVG')).toHaveLength(
      1,
    );

    // Enter Pure History view to verify semantic filter groups
    const openHistoryBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('历史'),
      )[0],
      'openHistoryBtn',
    );
    act(() => {
      openHistoryBtn.click();
    });

    // Pure History semantic filter groups
    const scopeGroup = findElements(
      container,
      (el) =>
        el.tagName === 'FIELDSET' &&
        el.getAttribute('aria-label') === '按来源筛选',
    )[0];
    const artifactGroup = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'FIELDSET' &&
          el.getAttribute('aria-label') === '按产物筛选',
      )[0],
      'artifactGroup',
    );
    const projectGroup = findElements(
      container,
      (el) =>
        el.tagName === 'FIELDSET' &&
        el.getAttribute('aria-label') === '按项目范围筛选',
    )[0];
    expect(scopeGroup).toBeDefined();
    expect(artifactGroup).toBeDefined();
    expect(projectGroup).toBeDefined();

    const artifactToggle = must(
      findElements(artifactGroup, (el) => el.tagName === 'BUTTON')[0],
      'artifactToggle',
    );
    expect(artifactToggle.getAttribute('aria-pressed')).toBe('false');
    act(() => {
      artifactToggle.click();
    });
    expect(artifactToggle.getAttribute('aria-pressed')).toBe('true');

    // Return to Tasks list before entering Task Detail
    const backFromHistoryBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.getAttribute('aria-label') === '返回抽屉',
      )[0],
      'backFromHistoryBtn',
    );
    act(() => {
      backFromHistoryBtn.click();
    });

    // Enter Task Detail and verify child-session FilterChipGroup
    const firstTaskRow = must(
      findElements(
        container,
        (el) => el.getAttribute('data-task-id') === 'task-1',
      )[0],
      'firstTaskRow',
    );
    act(() => {
      firstTaskRow.click();
    });

    const childGroup = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'FIELDSET' &&
          el.getAttribute('aria-label') === '执行子会话（只读）',
      )[0],
      'childGroup',
    );
    const sessionButtons = findElements(
      childGroup,
      (el) => el.tagName === 'BUTTON',
    );
    expect(sessionButtons).toHaveLength(2);
    const sessionBtn0 = must(sessionButtons[0], 'sessionBtn0');
    const sessionBtn1 = must(sessionButtons[1], 'sessionBtn1');
    expect(sessionBtn0.getAttribute('aria-pressed')).toBe('true');
    expect(sessionBtn1.getAttribute('aria-pressed')).toBe('false');

    act(() => {
      sessionBtn1.click();
    });
    expect(sessionBtn0.getAttribute('aria-pressed')).toBe('false');
    expect(sessionBtn1.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      root.unmount();
    });
  });

  it('uses semantic headings, keyboard-scrollable diff patches, mounted LiveStatusRegion updates, and item-scoped aria-labels in Task Detail and Artifact Catalog', async () => {
    const board = createBoardFixture();
    let resolveMessages: ((msgs: readonly ChatMessage[]) => void) | undefined;
    const readMessages = vi.fn(
      () =>
        new Promise<readonly ChatMessage[]>((resolve) => {
          resolveMessages = resolve;
        }),
    );

    let rejectDiff = false;
    const mockDiff: CliSessionDiff = {
      truncated: false,
      files: [
        {
          relativePath: 'packages/renderer/src/Panels.tsx',
          kind: 'modified',
          additions: 12,
          deletions: 4,
          patch: '@@ -1,2 +1,2 @@\n-old\n+new',
          truncated: false,
        },
      ],
    };
    const cliBridges = {
      getSessionDiff: vi.fn(async () => {
        if (rejectDiff) throw new Error('读取差异失败');
        return mockDiff;
      }),
    } as unknown as CliBridgesBridge;

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <Board
          tab="tasks"
          show={() => {}}
          enter={() => {}}
          history={[]}
          board={board}
          pendingCards={[]}
          selectedTaskId="task-1"
          onSelectTask={() => {}}
          onReadTaskMessages={readMessages}
          onOpenArtifact={() => {}}
          onTellBunny={() => {}}
          cliBridges={cliBridges}
        />,
      );
    });

    // Semantic headings (h2 for title, h3 for 5 section cards)
    const h2s = findElements(container, (el) => el.tagName === 'H2');
    expect(h2s).toHaveLength(1);
    expect(must(h2s[0], 'h2').textContent).toContain('重构看板无障碍能力');
    const h3s = findElements(container, (el) => el.tagName === 'H3');
    expect(h3s.map((h) => h.textContent.trim())).toEqual([
      '现在做到哪了',
      '需要我决定什么',
      '改了什么（文件变更）',
      '成果与后续施工',
      '告诉 Bunny',
    ]);

    // Mounted LiveStatusRegion for loading state
    const statusRegions = findElements(
      container,
      (el) => el.getAttribute('role') === 'status',
    );
    const alertRegions = findElements(
      container,
      (el) => el.getAttribute('role') === 'alert',
    );
    expect(statusRegions.length).toBeGreaterThanOrEqual(2);
    expect(alertRegions.length).toBeGreaterThanOrEqual(2);
    expect(
      statusRegions.some((el) => el.textContent.includes('正在读取任务记录…')),
    ).toBe(true);

    // Resolve messages with empty array -> same mounted live region updates to empty message
    await act(async () => {
      must(resolveMessages, 'resolveMessages')([]);
      await Promise.resolve();
    });
    expect(
      statusRegions.some((el) =>
        el.textContent.includes('暂无可回看的对话摘要'),
      ),
    ).toBe(true);

    // Trigger diff error -> mounted role="alert" updates in place
    rejectDiff = true;
    const diffBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('查看任务变更'),
      )[0],
      'diffBtn',
    );
    await act(async () => {
      diffBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      alertRegions.some((el) => el.textContent.includes('读取差异失败')),
    ).toBe(true);

    // Retry diff successfully -> renders keyboard-scrollable diff-patch control
    rejectDiff = false;
    const retryBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '重试',
      )[0],
      'retryBtn',
    );
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const diffPatch = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'TEXTAREA' &&
          el.getAttribute('class') === 'diff-patch',
      )[0],
      'diffPatch',
    );
    expect(diffPatch.hasAttribute('readonly')).toBe(true);
    expect(diffPatch.getAttribute('aria-label')).toBe(
      'packages/renderer/src/Panels.tsx 文件差异',
    );
    expect(diffPatch.value).toContain('+new');

    // Deliverable repeated action buttons have item-scoped aria-labels
    const openLinkBtn = findElements(
      container,
      (el) =>
        el.tagName === 'BUTTON' &&
        el.getAttribute('aria-label') === '打开链接「发布清单链接」',
    )[0];
    const openFileBtn = findElements(
      container,
      (el) =>
        el.tagName === 'BUTTON' &&
        el.getAttribute('aria-label') === '打开文件「架构图.pdf」',
    )[0];
    const tellBunnyBtn = findElements(
      container,
      (el) =>
        el.tagName === 'BUTTON' &&
        el.getAttribute('aria-label') === '将「季度复盘报告」交给 Bunny',
    )[0];
    expect(openLinkBtn).toBeDefined();
    expect(openFileBtn).toBeDefined();
    expect(tellBunnyBtn).toBeDefined();

    // Switch to Artifact Catalog and check item-scoped aria-labels
    act(() => {
      root.render(
        <Board
          tab="library"
          show={() => {}}
          enter={() => {}}
          history={[]}
          board={board}
          pendingCards={[]}
          selectedTaskId={null}
          onSelectTask={() => {}}
          onOpenArtifact={() => {}}
          onTellBunny={() => {}}
        />,
      );
    });
    expect(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.getAttribute('aria-label') === '打开链接「发布清单链接」',
      ),
    ).toHaveLength(1);
    expect(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.getAttribute('aria-label') === '打开文件「架构图.pdf」',
      ),
    ).toHaveLength(1);
    expect(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.getAttribute('aria-label') === '将「架构图.pdf」交给 Bunny',
      ),
    ).toHaveLength(1);

    act(() => {
      root.unmount();
    });
  });

  it('transfers and restores focus for Task Detail enter/exit, deleted-task fallback, archivedSegmentView, and Library artifact highlight', async () => {
    const initialBoard = createBoardFixture();
    const historyEntry: HistoryEntry = {
      id: 'hist-1',
      segmentId: 'seg-archived',
      source: { kind: 'bunny' },
      role: 'assistant',
      phase: 'final',
      text: '这是归档分段里的关键讨论记录',
      at: '2026-01-01T09:00:00Z',
      artifacts: [{ id: 'lib-file-3', title: '架构图.pdf' }],
    };
    const historyContext: HistoryEntryContext = {
      entry: historyEntry,
      before: [],
      after: [],
      location: {
        entryId: historyEntry.id,
        segmentId: historyEntry.segmentId,
        source: historyEntry.source,
        at: historyEntry.at,
      },
    };
    const historyPage: HistorySearchPage = {
      items: [historyEntry],
      totalMatched: 1,
      hasMore: false,
    };

    const enterMock = vi.fn<(app?: BoardData['miniapps'][number]) => void>();
    let setBoardExternal: ((next: BoardData) => void) | undefined;

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <FocusRestoreBoardHarness
          initialBoard={initialBoard}
          historyPage={historyPage}
          historyContext={historyContext}
          enterMock={enterMock}
          onRegisterSetBoard={(setter) => {
            setBoardExternal = setter;
          }}
        />,
      );
    });

    // 1. Task Detail enter -> focuses h2; exit -> restores focus to originating task row
    const taskRow = must(
      findElements(
        container,
        (el) => el.getAttribute('data-task-id') === 'task-1',
      )[0],
      'taskRow',
    );
    act(() => {
      taskRow.click();
    });
    const detailHeading = must(
      findElements(container, (el) => el.tagName === 'H2')[0],
      'detailHeading',
    );
    expect(doc.activeElement).toBe(detailHeading);

    const backBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.className.includes('back'),
      )[0],
      'backBtn',
    );
    act(() => {
      backBtn.click();
    });
    const restoredTaskRow = must(
      findElements(
        container,
        (el) => el.getAttribute('data-task-id') === 'task-1',
      )[0],
      'restoredTaskRow',
    );
    expect(doc.activeElement).toBe(restoredTaskRow);

    // 2. Task Detail exit when originating task was removed by live refresh -> falls back to Board aside
    act(() => {
      restoredTaskRow.click();
    });
    act(() => {
      must(
        setBoardExternal,
        'setBoardExternal',
      )({
        ...initialBoard,
        tasks: initialBoard.tasks.filter((t) => t.id !== 'task-1'),
      });
    });
    const boardAside = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'ASIDE' && el.getAttribute('aria-label') === '看板',
      )[0],
      'boardAside',
    );
    expect(doc.activeElement).toBe(boardAside);

    // 3. Open Pure History view and verify disclosure (aria-expanded + aria-controls) + archivedSegmentView focus & restore
    const openHistoryBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('历史'),
      )[0],
      'openHistoryBtn',
    );
    act(() => {
      openHistoryBtn.click();
    });
    const historyRowBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.hasAttribute('aria-expanded'),
      )[0],
      'historyRowBtn',
    );
    expect(historyRowBtn.getAttribute('aria-expanded')).toBe('false');
    expect(historyRowBtn.getAttribute('aria-controls')).toBeNull();

    await act(async () => {
      historyRowBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(historyRowBtn.getAttribute('aria-expanded')).toBe('true');
    const controlsId = must(
      historyRowBtn.getAttribute('aria-controls'),
      'controlsId',
    );
    expect(controlsId).toBe('history-context-hist-1');
    expect(doc.getElementById(controlsId)).not.toBeNull();

    const jumpBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.getAttribute('aria-label') ?? '').startsWith('定位原轮次：'),
      )[0],
      'jumpBtn',
    );
    const quoteBtn = findElements(
      container,
      (el) =>
        el.tagName === 'BUTTON' &&
        (el.getAttribute('aria-label') ?? '').startsWith('引用到输入框：'),
    )[0];
    expect(quoteBtn).toBeDefined();

    act(() => {
      jumpBtn.click();
    });
    const archivedHeading = must(
      findElements(
        container,
        (el) => el.tagName === 'H3' && el.textContent.includes('只读归档分段'),
      )[0],
      'archivedHeading',
    );
    expect(doc.activeElement).toBe(archivedHeading);

    const returnListBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '返回列表',
      )[0],
      'returnListBtn',
    );
    act(() => {
      returnListBtn.click();
    });
    expect(doc.activeElement).toBe(jumpBtn);

    // 3b. Re-open archivedSegmentView and click "前往当前新分段" -> must NOT steal focus from enter(...) target
    const navTarget = doc.createElement('div');
    navTarget.setAttribute('tabindex', '-1');
    doc.body.appendChild(navTarget);
    enterMock.mockImplementationOnce(() => {
      navTarget.focus();
    });
    act(() => {
      jumpBtn.click();
    });
    const archivedHeadingAgain = must(
      findElements(
        container,
        (el) => el.tagName === 'H3' && el.textContent.includes('只读归档分段'),
      )[0],
      'archivedHeadingAgain',
    );
    expect(doc.activeElement).toBe(archivedHeadingAgain);

    const goCurrentSegmentBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.getAttribute('aria-label') ?? '').startsWith('前往当前新分段：'),
      )[0],
      'goCurrentSegmentBtn',
    );
    act(() => {
      goCurrentSegmentBtn.click();
    });
    expect(enterMock).toHaveBeenCalledWith(undefined);
    expect(doc.activeElement).toBe(navTarget);

    // 4. Library artifact highlight from Pure History scrolls and focuses target artifact
    const viewArtifactBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.textContent.includes('查看成果「架构图.pdf」'),
      )[0],
      'viewArtifactBtn',
    );
    act(() => {
      viewArtifactBtn.click();
    });
    act(() => {
      flushRafQueue(rafQueue);
    });
    const highlightedSummary = must(
      findElements(
        container,
        (el) => el.getAttribute('data-library-id') === 'lib-file-3',
      )[0],
      'highlightedSummary',
    );
    expect(highlightedSummary.scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    expect(highlightedSummary.focusSpy).toHaveBeenCalledTimes(1);
    expect(highlightedSummary.focusSpy).toHaveBeenCalledWith({
      preventScroll: true,
    });
    expect(doc.activeElement).toBe(highlightedSummary);

    // Subsequent board.library refresh must not steal focus back to the highlighted artifact
    const otherControl = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.getAttribute('role') === 'tab',
      )[0],
      'otherControl',
    );
    act(() => {
      otherControl.focus();
    });
    expect(doc.activeElement).toBe(otherControl);
    act(() => {
      must(
        setBoardExternal,
        'setBoardExternal',
      )({
        ...initialBoard,
        library: [
          ...initialBoard.library,
          {
            id: 'lib-file-new',
            kind: 'file',
            title: '新产出文件.md',
            summary: '后台新产出文件',
            source: { kind: 'bunny' },
            spaceId: 'space-a',
            spaceName: '研发空间',
            createdAt: '2026-01-01T12:15:00Z',
          },
        ],
      });
    });
    act(() => {
      flushRafQueue(rafQueue);
    });
    expect(doc.activeElement).toBe(otherControl);
    expect(highlightedSummary.focusSpy).toHaveBeenCalledTimes(1);
    expect(highlightedSummary.scrollIntoViewSpy).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it('centers history snippets on literal folded hits and preserves original wording', () => {
    const text = `${'前'.repeat(200)}ﬃＡ+B${'后'.repeat(200)}`;
    expect(historyMatchSnippet(text, historySearchTerms('文件，a+b'))).toEqual({
      before: `…${'前'.repeat(47)}ﬃ`,
      hit: 'Ａ+B',
      after: `${'后'.repeat(72)}…`,
    });
    expect(historyMatchSnippet('什么？', historySearchTerms('?'))?.hit).toBe(
      '？',
    );
    const before = `🐰${'前'.repeat(47)}`;
    const after = `${'后'.repeat(71)}🐰`;
    expect(historyMatchSnippet(`${before}词${after}`, ['词'])).toEqual({
      before,
      hit: '词',
      after,
    });
    expect(historyMatchSnippet(text, historySearchTerms(''))).toBeNull();
    expect(
      historyMatchSnippet(text, historySearchTerms('artifact-only')),
    ).toBeNull();
  });

  it('preserves history author through paging and moves keyboard focus to the active chat turn', async () => {
    const activeMsg: ChatMessage = {
      id: 'msg-target-42',
      kind: 'assistant',
      phase: 'final',
      text: '这是目标轮次的答复内容',
      artifacts: [],
      at: '2026-01-01T10:00:00Z',
    };
    const shell: ShellState = {
      ...mockShell,
      bunny: {
        ...mockShell.bunny,
        segmentId: 'seg-active',
        messages: [
          {
            id: 'msg-user-1',
            kind: 'user',
            text: '请帮我查一下',
            attachments: [],
            folders: [],
            at: '2026-01-01T09:59:00Z',
          },
          activeMsg,
        ],
      },
      board: createBoardFixture(),
      cards: [],
      settings: mockSettings,
    };
    const entry: HistoryEntry = {
      id: 'hist-seg-active-msg-target-42',
      segmentId: 'seg-active',
      source: { kind: 'bunny' },
      role: 'assistant',
      phase: 'final',
      text: activeMsg.text,
      at: activeMsg.at,
      artifacts: [],
    };
    const ctx: HistoryEntryContext = {
      entry,
      before: [],
      after: [],
      location: {
        entryId: entry.id,
        segmentId: 'seg-active',
        source: { kind: 'bunny' },
        at: entry.at,
      },
    };

    const win = (globalThis as Record<string, unknown>).window as Record<
      string,
      unknown
    >;
    const queryHistory = vi.fn().mockResolvedValue({
      items: [entry],
      totalMatched: 2,
      hasMore: true,
      nextCursor: 'older',
    });
    win.tinyBunny = {
      getSnapshot: vi.fn().mockResolvedValue({ cursor: '0', state: shell }),
      subscribe: vi.fn(() => () => {}),
      searchHistory: vi.fn().mockResolvedValue([]),
      queryHistory,
      locateHistoryEntry: vi.fn().mockResolvedValue(ctx),
    } as unknown as BunnyBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // User and assistant message elements have tabIndex=-1
    const userBubble = must(
      findElements(
        container,
        (el) => el.getAttribute('data-message-id') === 'msg-user-1',
      )[0],
      'userBubble',
    );
    const assistantReply = must(
      findElements(
        container,
        (el) => el.getAttribute('data-message-id') === 'msg-target-42',
      )[0],
      'assistantReply',
    );
    expect(userBubble.getAttribute('tabindex')).toBe('-1');
    expect(assistantReply.getAttribute('tabindex')).toBe('-1');

    // Open Tasks -> Drawer -> History (WP-UI-2 IA: History lives in Drawer)
    const openTasksBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '任务',
      )[0],
      'openTasksBtn',
    );
    await act(async () => {
      openTasksBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const goDrawerBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('去抽屉查看成果'),
      )[0],
      'goDrawerBtn',
    );
    await act(async () => {
      goDrawerBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const openHistoryBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.getAttribute('data-testid') === 'drawer-open-history-btn',
      )[0],
      'openHistoryBtn',
    );
    await act(async () => {
      openHistoryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const historyAside = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'ASIDE' &&
          el.getAttribute('data-testid') === 'drawer-history-view',
      )[0],
      'historyAside',
    );

    const authors = must(
      findElements(
        historyAside,
        (el) => el.getAttribute('aria-label') === '按作者筛选',
      )[0],
      'authors',
    );
    const buttons = findElements(authors, (el) => el.tagName === 'BUTTON');
    const mine = must(buttons[0], 'mine');
    const answers = must(buttons[1], 'answers');
    const initialOptions = queryHistory.mock.lastCall?.[1];
    await act(async () => mine.click());
    expect(mine.getAttribute('aria-pressed')).toBe('true');
    expect(queryHistory).toHaveBeenLastCalledWith('', {
      ...initialOptions,
      role: 'user',
    });
    await act(async () => answers.click());
    expect(mine.getAttribute('aria-pressed')).toBe('false');
    expect(answers.getAttribute('aria-pressed')).toBe('true');
    const more = must(
      findElements(
        historyAside,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('加载更多'),
      )[0],
      'more',
    );
    await act(async () => more.click());
    expect(queryHistory).toHaveBeenLastCalledWith('', {
      ...initialOptions,
      role: 'assistant',
      cursor: 'older',
    });
    await act(async () => answers.click());
    expect(queryHistory).toHaveBeenLastCalledWith('', initialOptions);

    const historyRowBtn = must(
      findElements(
        historyAside,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.hasAttribute('aria-expanded') &&
          el.textContent.includes(entry.text),
      )[0],
      'historyRowBtn',
    );
    await act(async () => {
      historyRowBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const jumpBtn = must(
      findElements(
        historyAside,
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.getAttribute('aria-label') ?? '').startsWith('定位原轮次：'),
      )[0],
      'jumpBtn',
    );
    act(() => {
      jumpBtn.click();
    });
    act(() => {
      flushRafQueue(rafQueue);
    });

    expect(assistantReply.scrollIntoViewSpy).toHaveBeenCalledWith({
      block: 'center',
      behavior: 'smooth',
    });
    expect(assistantReply.focusSpy).toHaveBeenCalledWith({
      preventScroll: true,
    });
    expect(doc.activeElement).toBe(assistantReply);

    act(() => {
      root.unmount();
    });
  });
});
