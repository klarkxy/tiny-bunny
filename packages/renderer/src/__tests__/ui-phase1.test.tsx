import type {
  BunnyBridge,
  CliBtwResult,
  CliChatBridge,
  CliSlashCommand,
  CliUsageSummary,
  QueuedMessage,
  ShellState,
} from '@tiny-bunny/shared-contract';
import { mockSettings, mockShell } from '@tiny-bunny/shared-contract/mock-data';
import { AnimatePresence, MotionConfigContext, m, motion } from 'motion/react';
import { act, Component, type ReactNode, useContext, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessibleTabs } from '../AccessiblePrimitives';
import { Composer } from '../Chat';
import { CliChatDrawer } from '../CliChatPanels';
import { AnimatedNumber } from '../components/AnimatedNumber';
import { BtwCard, type BtwCardState } from '../components/BtwCard';
import { MarkdownReply } from '../components/MarkdownReply';
import {
  emitToastNotification,
  TOASTER_OFFSET,
  ToasterHost,
} from '../components/ToasterHost';
import {
  classifyBtwScopeTransition,
  executeBtwFlow,
  isLocalBtwCommand,
  LOCAL_BTW_COMMAND,
  mergeLocalSlashCommands,
} from '../lib/btw';
import { MotionRoot } from '../lib/motion';
import {
  clearOfflineCodeCaches,
  createOfflineCodePlugin,
  getOfflineCodeCacheStats,
  offlineCodePlugin,
} from '../lib/shiki-code-plugin';
import { useChatStickToBottom } from '../lib/use-chat-scroll';
import { cn } from '../lib/utils';
import { App } from '../main';

class TestNode {
  nodeType: number;
  nodeName: string;
  parentNode: TestNode | null = null;
  childNodes: TestNode[] = [];
  ownerDocument: TestDocument;

  constructor(nodeType: number, nodeName: string, doc: TestDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = doc;
  }

  get parentElement(): TestElement | null {
    return this.parentNode instanceof TestElement ? this.parentNode : null;
  }

  get isConnected(): boolean {
    let cur: TestNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument.body || cur === this.ownerDocument) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  get firstChild(): TestNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): TestNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): TestNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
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

class TestText extends TestNode {
  private _data: string;
  constructor(data: string, doc: TestDocument) {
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

class TestElement extends TestNode {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, string> & {
    setProperty?: (prop: string, value: string) => void;
    removeProperty?: (prop: string) => void;
  };
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  scrollTop = 0;
  scrollHeight = 1200;
  clientHeight = 400;
  offsetHeight = 44;
  listeners = new Map<string, Set<(event: unknown) => void>>();
  scrollTo = vi.fn((_x: number, y: number) => {
    this.scrollTop = y;
  });

  constructor(
    tagName: string,
    doc: TestDocument,
    ns = 'http://www.w3.org/1999/xhtml',
  ) {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
    const styleStore: Record<string, string> = {};
    this.style = Object.assign(styleStore, {
      setProperty(prop: string, val: string) {
        styleStore[prop] = val;
      },
      removeProperty(prop: string) {
        delete styleStore[prop];
      },
    });
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(v: string) {
    this.attributes.set('class', String(v));
  }

  get dataset(): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of this.attributes.entries()) {
      if (k.startsWith('data-')) {
        const camel = k
          .slice(5)
          .replace(/-([a-z])/gu, (_, ch: string) => ch.toUpperCase());
        out[camel] = v;
      }
    }
    return out;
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

  getBoundingClientRect() {
    return {
      top: 0,
      left: 0,
      bottom: this.offsetHeight,
      right: 320,
      width: 320,
      height: this.offsetHeight,
      x: 0,
      y: 0,
      toJSON() {
        return this;
      },
    };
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
    deltaY?: number;
  }): boolean {
    let stopped = false;
    const evt: {
      type: string;
      bubbles?: boolean;
      target: unknown;
      currentTarget?: unknown;
      deltaY?: number;
      defaultPrevented: boolean;
      preventDefault: () => void;
      stopPropagation: () => void;
    } = {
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
    let node: TestNode | null = this;
    while (node && !stopped) {
      if (node instanceof TestElement || node instanceof TestDocument) {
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

  contains(node: TestNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  blur(): void {}
  scrollIntoView(): void {}
  querySelector(selector: string): TestElement | null {
    const attrMatch = /^\[([^=\]]+)="([^"]*)"\]$/u.exec(selector.trim());
    if (attrMatch) {
      const attrName = attrMatch[1];
      const attrVal = attrMatch[2];
      if (attrName !== undefined && attrVal !== undefined) {
        return (
          findElements(
            this,
            (el) => el.getAttribute(attrName) === attrVal,
          )[0] ?? null
        );
      }
    }
    return null;
  }
}

class TestDocument extends TestNode {
  defaultView: Record<string, unknown>;
  documentElement: TestElement;
  head: TestElement;
  body: TestElement;
  hidden = false;
  activeElement: TestElement | null = null;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(win: Record<string, unknown>) {
    super(9, '#document', null as unknown as TestDocument);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new TestElement('html', this);
    this.head = new TestElement('head', this);
    this.body = new TestElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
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
    const node = new TestText(text, this);
    node.nodeType = 8;
    node.nodeName = '#comment';
    return node;
  }
  getElementsByTagName(tag: string): TestElement[] {
    const upper = tag.toUpperCase();
    return findElements(this.documentElement, (el) => el.tagName === upper);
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
  root: TestNode,
  predicate: (el: TestElement) => boolean,
): TestElement[] {
  const results: TestElement[] = [];
  const walk = (node: TestNode) => {
    for (const child of node.childNodes) {
      if (child instanceof TestElement) {
        if (predicate(child)) results.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return results;
}

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  callback: ResizeObserverCallback;
  observed: Element[] = [];

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.observed.push(target);
  }

  unobserve(target: Element): void {
    this.observed = this.observed.filter((el) => el !== target);
  }

  disconnect(): void {
    this.observed = [];
  }

  trigger(height: number): void {
    const target = this.observed[0];
    if (!target) return;
    this.callback(
      [
        {
          target,
          contentRect: {
            width: 400,
            height,
            top: 0,
            left: 0,
            bottom: height,
            right: 400,
            x: 0,
            y: 0,
            toJSON() {
              return this;
            },
          },
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        } as unknown as ResizeObserverEntry,
      ],
      this as unknown as ResizeObserver,
    );
  }
}

class ErrorCatcher extends Component<
  { readonly children: ReactNode; readonly onError: (err: Error) => void },
  { readonly hasError: boolean }
> {
  override state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  override componentDidCatch(error: Error) {
    this.props.onError(error);
  }
  override render() {
    return this.state.hasError ? null : this.props.children;
  }
}

function ReplyHarness({
  tick,
  markdown,
}: {
  readonly tick: number;
  readonly markdown: string;
}) {
  return (
    <div data-tick={tick}>
      <MarkdownReply text={markdown} streaming={false} />
    </div>
  );
}

function ScrollHarness() {
  const chatScroll = useChatStickToBottom();
  return (
    <div>
      <div className="feed" ref={chatScroll.scrollRef}>
        <div className="feed-content" ref={chatScroll.contentRef}>
          <p>流式内容</p>
        </div>
      </div>
      {!chatScroll.isAtBottom && (
        <button
          type="button"
          className="jump-to-bottom"
          onClick={() => chatScroll.scrollToBottom('instant')}
        >
          回到底部
        </button>
      )}
    </div>
  );
}

function MotionProbe({
  onObserved,
}: {
  readonly onObserved: (value: string | undefined) => void;
}) {
  const cfg = useContext(MotionConfigContext);
  onObserved(cfg.reducedMotion);
  return <m.div data-probe="ok">Motion OK</m.div>;
}

function MotionUiHarness({
  sampleBtw,
  sampleQueue,
}: {
  readonly sampleBtw: BtwCardState;
  readonly sampleQueue: readonly QueuedMessage[];
}) {
  const [tab, setTab] = useState<'tasks' | 'library'>('tasks');
  const [mode, setMode] = useState<'steer' | 'enqueue'>('enqueue');
  const [showBtw, setShowBtw] = useState(true);
  return (
    <MotionRoot>
      <AccessibleTabs
        items={[
          { value: 'tasks', label: '任务' },
          { value: 'library', label: '抽屉' },
        ]}
        value={tab}
        onChange={setTab}
        label="测试标签"
        idPrefix="test-tabs"
      />
      <AnimatePresence>
        {showBtw && (
          <BtwCard
            key={sampleBtw.id}
            card={sampleBtw}
            onDismiss={() => setShowBtw(false)}
          />
        )}
      </AnimatePresence>
      <Composer
        value=""
        change={() => {}}
        send={() => {}}
        flip={() => {}}
        detail={false}
        busy
        deliveryMode={mode}
        onDeliveryModeChange={setMode}
        queue={sampleQueue}
      />
    </MotionRoot>
  );
}

describe('UI Phase 0 + Phase 1: Tailwind v4, Streamdown pure-JS Shiki, Stick-to-Bottom, Sonner, Motion, NumberFlow', () => {
  let prevWindow: unknown;
  let prevDocument: unknown;
  let prevNavigator: unknown;
  let prevHTMLElement: unknown;
  let prevElement: unknown;
  let prevSVGElement: unknown;
  let prevResizeObserver: unknown;
  let prevGetComputedStyle: unknown;
  let prevCustomElements: unknown;
  let prevRaf: unknown;
  let prevCancelRaf: unknown;
  let prevActEnv: unknown;
  let doc: TestDocument;
  let container: TestElement;
  let rafQueue: Array<(ts: number) => void>;

  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    prevDocument = (globalThis as Record<string, unknown>).document;
    prevNavigator = (globalThis as Record<string, unknown>).navigator;
    prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
    prevElement = (globalThis as Record<string, unknown>).Element;
    prevSVGElement = (globalThis as Record<string, unknown>).SVGElement;
    prevResizeObserver = (globalThis as Record<string, unknown>).ResizeObserver;
    prevGetComputedStyle = (globalThis as Record<string, unknown>)
      .getComputedStyle;
    prevCustomElements = (globalThis as Record<string, unknown>).customElements;
    prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
    prevCancelRaf = (globalThis as Record<string, unknown>)
      .cancelAnimationFrame;
    prevActEnv = (globalThis as Record<string, unknown>)
      .IS_REACT_ACT_ENVIRONMENT;

    MockResizeObserver.instances = [];
    rafQueue = [];

    const requestAnimFrame = (cb: (ts: number) => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    const cancelAnimFrame = () => {};

    const computedStyle = (el: unknown) => {
      const testEl = el as TestElement | undefined;
      return {
        overflow: testEl?.className.includes('feed') ? 'auto' : 'visible',
        scrollBehavior: 'auto',
        direction: 'ltr',
        position: 'static',
        transform: 'none',
        getPropertyValue: () => '',
      };
    };

    const win: Record<string, unknown> = {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: computedStyle,
      matchMedia: () => ({
        matches: false,
        media: '(prefers-color-scheme: dark)',
        addEventListener() {},
        removeEventListener() {},
      }),
      getSelection: () => null,
      requestAnimationFrame: requestAnimFrame,
      cancelAnimationFrame: cancelAnimFrame,
      ResizeObserver: MockResizeObserver,
      Node: TestNode,
      Element: TestElement,
      HTMLElement: TestElement,
      SVGElement: TestElement,
      HTMLIFrameElement: class HTMLIFrameElement extends TestElement {},
    };
    doc = new TestDocument(win);
    win.document = doc;
    win.window = win;
    (globalThis as Record<string, unknown>).window = win;
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).HTMLElement = TestElement;
    (globalThis as Record<string, unknown>).Element = TestElement;
    (globalThis as Record<string, unknown>).SVGElement = TestElement;
    (globalThis as Record<string, unknown>).ResizeObserver = MockResizeObserver;
    (globalThis as Record<string, unknown>).getComputedStyle = computedStyle;
    (globalThis as Record<string, unknown>).requestAnimationFrame =
      requestAnimFrame;
    (globalThis as Record<string, unknown>).cancelAnimationFrame =
      cancelAnimFrame;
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
    (globalThis as Record<string, unknown>).Element = prevElement;
    (globalThis as Record<string, unknown>).SVGElement = prevSVGElement;
    (globalThis as Record<string, unknown>).ResizeObserver = prevResizeObserver;
    (globalThis as Record<string, unknown>).getComputedStyle =
      prevGetComputedStyle;
    (globalThis as Record<string, unknown>).customElements = prevCustomElements;
    (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf;
    (globalThis as Record<string, unknown>).cancelAnimationFrame =
      prevCancelRaf;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
      prevActEnv;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNavigator,
        configurable: true,
      });
    }
  });

  it('provides Phase 0 cn utility and applies theme data-theme attribute on rendered App shell', async () => {
    expect(cn('px-2 py-1', 'px-4', false && 'hidden', 'bg-background')).toBe(
      'py-1 px-4 bg-background',
    );
    expect(cn('text-sm', undefined, null, 'font-medium')).toBe(
      'text-sm font-medium',
    );

    const darkShell: ShellState = {
      ...mockShell,
      settings: {
        ...mockSettings,
        preferences: { ...mockSettings.preferences, theme: 'dark' },
      },
    };
    const win = (globalThis as Record<string, unknown>).window as Record<
      string,
      unknown
    >;
    win.tinyBunny = {
      getSnapshot: vi
        .fn()
        .mockResolvedValue({ cursor: 'ev-1', state: darkShell }),
      subscribe: vi.fn(() => () => {}),
      searchHistory: vi.fn().mockResolvedValue([]),
    } as unknown as BunnyBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const mainEl = findElements(container, (el) => el.tagName === 'MAIN')[0];
    expect(mainEl).toBeDefined();
    expect(mainEl?.getAttribute('data-theme')).toBe('dark');

    act(() => {
      root.unmount();
    });
  });

  it('highlights code offline with pure-JS Shiki regex engine and renders Streamdown CJK + code blocks with memoization', async () => {
    const plugin = createOfflineCodePlugin();
    expect(plugin.supportsLanguage('typescript')).toBe(true);
    expect(plugin.supportsLanguage('ts')).toBe(true);
    expect(plugin.supportsLanguage('python')).toBe(true);
    expect(offlineCodePlugin.getThemes()).toEqual([
      'github-light',
      'github-dark',
    ]);

    const sampleCode =
      'const greeting: string = "你好 Bunny";\nconsole.log(greeting);';
    const highlighted = await new Promise<
      Parameters<NonNullable<Parameters<typeof plugin.highlight>[1]>>[0]
    >((resolveHighlight) => {
      const immediate = plugin.highlight(
        {
          code: sampleCode,
          language: 'ts',
          themes: ['github-light', 'github-dark'],
        },
        (result) => resolveHighlight(result),
      );
      if (immediate) resolveHighlight(immediate);
    });

    expect(highlighted.tokens.length).toBe(2);
    const flatText = highlighted.tokens
      .map((line) => line.map((tok) => tok.content).join(''))
      .join('\n');
    expect(flatText).toBe(sampleCode);
    // Dual-theme CSS variable tokens are produced by Shiki JS regex engine.
    const hasSyntaxColor = highlighted.tokens.some((line) =>
      line.some((tok) => Boolean(tok.color || tok.htmlStyle)),
    );
    expect(hasSyntaxColor).toBe(true);

    // Second call hits LRU cache synchronously.
    const cached = plugin.highlight({
      code: sampleCode,
      language: 'ts',
      themes: ['github-light', 'github-dark'],
    });
    expect(cached).not.toBeNull();

    // Render MarkdownReply with CJK emphasis adjacent to Chinese punctuation + fenced code block.
    const md =
      '这是**重要提醒**（请先核对目录），以及代码示例：\n\n```ts\nconst ok = true;\n```';
    const markdownReplySpy = vi.spyOn(
      MarkdownReply as unknown as {
        type: (props: { text: string; streaming?: boolean }) => unknown;
      },
      'type',
    );

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<ReplyHarness tick={1} markdown={md} />);
      await Promise.resolve();
    });

    const strongEls = findElements(
      container,
      (el) =>
        el.tagName === 'STRONG' ||
        el.getAttribute('data-streamdown') === 'strong',
    );
    expect(strongEls.some((el) => el.textContent === '重要提醒')).toBe(true);
    expect(container.textContent).toContain('请先核对目录');
    expect(container.textContent).toContain('const ok = true;');
    const codeBlocks = findElements(
      container,
      (el) => el.getAttribute('data-streamdown') === 'code-block',
    );
    expect(codeBlocks.length).toBeGreaterThanOrEqual(1);

    // Parent re-render with unchanged props must NOT re-render memoized MarkdownReply.
    expect(markdownReplySpy).toHaveBeenCalledTimes(1);
    act(() => {
      root.render(<ReplyHarness tick={2} markdown={md} />);
    });
    expect(markdownReplySpy).toHaveBeenCalledTimes(1);
    markdownReplySpy.mockRestore();

    act(() => {
      root.unmount();
    });
  });

  it('detaches stick-to-bottom when user scrolls up during streaming and re-engages via Jump-to-Bottom', async () => {
    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(<ScrollHarness />);
    });

    const feedEl = findElements(container, (el) =>
      el.className.includes('feed'),
    )[0];
    expect(feedEl).toBeDefined();
    if (!feedEl) throw new Error('feed element missing');

    // Initially locked to bottom -> jump button hidden.
    expect(
      findElements(container, (el) => el.className.includes('jump-to-bottom')),
    ).toHaveLength(0);

    // Simulate scrollable overflow and user wheeling upward.
    feedEl.scrollHeight = 1400;
    feedEl.clientHeight = 400;
    feedEl.scrollTop = 999;

    act(() => {
      feedEl.dispatchEvent({
        type: 'wheel',
        deltaY: -120,
        target: feedEl,
        bubbles: true,
      });
    });

    // After wheeling up, scroll detaches and Jump-to-Bottom appears.
    const jumpButtons = findElements(container, (el) =>
      el.className.includes('jump-to-bottom'),
    );
    expect(jumpButtons).toHaveLength(1);

    // Growing content height while detached must NOT yank scrollTop back to bottom.
    const contentObserver = MockResizeObserver.instances.find((inst) =>
      inst.observed.some((target) =>
        (target as unknown as TestElement).className.includes('feed-content'),
      ),
    );
    expect(contentObserver).toBeDefined();
    feedEl.scrollTop = 420;
    feedEl.scrollHeight = 1800;
    act(() => {
      contentObserver?.trigger(1800);
      while (rafQueue.length > 0) {
        rafQueue.shift()?.(performance.now());
      }
    });
    expect(feedEl.scrollTop).toBe(420);

    // Clicking Jump-to-Bottom re-locks and scrolls to bottom.
    const jumpBtn = jumpButtons[0];
    if (!jumpBtn) throw new Error('jump button missing');
    await act(async () => {
      jumpBtn.click();
      for (let step = 0; step < 3; step++) {
        while (rafQueue.length > 0) {
          rafQueue.shift()?.(performance.now());
        }
        await Promise.resolve();
      }
    });
    expect(feedEl.scrollTop).toBeGreaterThanOrEqual(1399);
    expect(
      findElements(container, (el) => el.className.includes('jump-to-bottom')),
    ).toHaveLength(0);

    act(() => {
      root.unmount();
    });
  });

  it('anchors Sonner Toaster inside .tb-toaster-layer with rail bounds, narrow-viewport visibility, dark theme, and distinct a11y live output', async () => {
    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(<ToasterHost theme="dark" announcement="无障碍朗读通知" />);
    });

    await act(async () => {
      emitToastNotification('视觉 Toast 通知');
      await new Promise<void>((resolveTimer) => {
        setTimeout(resolveTimer, 10);
      });
    });

    const layer = findElements(container, (el) =>
      el.className.includes('tb-toaster-layer'),
    )[0];
    expect(layer).toBeDefined();
    if (!layer) throw new Error('toaster layer missing');

    // Enforce strict parent-child containment inside .tb-toaster-layer.
    const toasterList = findElements(
      layer,
      (el) => el.getAttribute('data-sonner-toaster') === 'true',
    )[0];
    expect(toasterList).toBeDefined();
    expect(toasterList ? layer.contains(toasterList) : false).toBe(true);
    expect(toasterList?.getAttribute('data-y-position')).toBe('bottom');
    expect(toasterList?.getAttribute('data-x-position')).toBe('left');
    expect(toasterList?.getAttribute('data-sonner-theme')).toBe('dark');
    expect(toasterList?.style.position).toBe('absolute');
    expect(toasterList?.style.maxWidth).toBe('calc(100% - 24px)');
    expect(TOASTER_OFFSET).toEqual({ bottom: 88, left: 12 });
    // Verify Sonner <ol> itself renders the emitted toast independently of <output>.
    expect(toasterList?.textContent).toContain('视觉 Toast 通知');
    expect(toasterList?.textContent).not.toContain('无障碍朗读通知');

    const liveOutput = findElements(layer, (el) => el.tagName === 'OUTPUT')[0];
    expect(liveOutput).toBeDefined();
    expect(liveOutput ? layer.contains(liveOutput) : false).toBe(true);
    expect(liveOutput?.getAttribute('aria-live')).toBe('polite');
    expect(liveOutput?.textContent).toBe('无障碍朗读通知');

    // Verify real App mounts ToasterHost at <main> level (outside <section className="chat">)
    // across narrow, expanded, and desk layout modes.
    const appShell: ShellState = {
      ...mockShell,
      board: {
        tasks: [],
        library: [],
        miniapps: [
          {
            id: 'toast-app',
            name: 'Toast App',
            purpose: 'Demo',
            category: 'tool',
            state: 'running',
          },
        ],
      },
      settings: mockSettings,
    };
    const win = (globalThis as Record<string, unknown>).window as Record<
      string,
      unknown
    >;
    win.tinyBunny = {
      getSnapshot: vi
        .fn()
        .mockResolvedValue({ cursor: 'ev-1', state: appShell }),
      subscribe: vi.fn(() => () => {}),
      searchHistory: vi.fn().mockResolvedValue([]),
      openMiniApp: vi.fn().mockResolvedValue(undefined),
      getMiniAppDetail: vi.fn().mockResolvedValue({
        source: { kind: 'miniapp', appId: 'toast-app' },
        sessionId: 'toast-app-chat',
        segmentId: 'toast-app-1',
        status: { state: 'idle', label: '我在' },
        messages: [],
        plugins: [],
      }),
    } as unknown as BunnyBridge;

    const appContainer = doc.createElement('div');
    doc.body.appendChild(appContainer);
    const appRoot = createRoot(appContainer as unknown as Element);
    await act(async () => {
      appRoot.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const mainEl = findElements(appContainer, (el) => el.tagName === 'MAIN')[0];
    const chatSection = findElements(
      appContainer,
      (el) => el.tagName === 'SECTION' && el.className.includes('chat'),
    )[0];
    const appToasterLayer = findElements(appContainer, (el) =>
      el.className.includes('tb-toaster-layer'),
    )[0];
    expect(mainEl).toBeDefined();
    expect(appToasterLayer).toBeDefined();
    expect(appToasterLayer?.parentNode).toBe(mainEl);
    expect(
      chatSection && appToasterLayer
        ? chatSection.contains(appToasterLayer)
        : true,
    ).toBe(false);

    // Expanding tasks screen sets `expanded` class on <main> while keeping ToasterHost direct child.
    const openTasksBtn = findElements(
      appContainer,
      (el) =>
        el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '任务',
    )[0];
    act(() => {
      openTasksBtn?.click();
    });
    expect(mainEl?.className).toContain('expanded');
    expect(appToasterLayer?.parentNode).toBe(mainEl);

    // Entering a MiniApp transitions <main> into `desk` mode while keeping ToasterHost
    // mounted at <main> level (outside <section className="chat">).
    const miniAppsNavBtn = findElements(
      appContainer,
      (el) =>
        el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '小程序',
    )[0];
    act(() => {
      miniAppsNavBtn?.click();
    });
    const openToastAppBtn = findElements(
      appContainer,
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Toast App'),
    )[0];
    await act(async () => {
      openToastAppBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mainEl?.className).toContain('desk');
    expect(appToasterLayer?.parentNode).toBe(mainEl);
    expect(
      chatSection && appToasterLayer
        ? chatSection.contains(appToasterLayer)
        : true,
    ).toBe(false);

    act(() => {
      appRoot.unmount();
      root.unmount();
    });
  });

  it('enforces LazyMotion strict + MotionConfig reducedMotion="user", layoutId pills, and AnimatePresence cards', () => {
    let observedReducedMotion: string | undefined;

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <MotionRoot>
          <MotionProbe
            onObserved={(value) => {
              observedReducedMotion = value;
            }}
          />
        </MotionRoot>,
      );
    });
    expect(observedReducedMotion).toBe('user');
    expect(container.textContent).toContain('Motion OK');

    // Verify strict LazyMotion rejects full `motion.div` inside MotionRoot.
    let caughtError: Error | null = null;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    act(() => {
      root.render(
        <MotionRoot>
          <ErrorCatcher
            onError={(err) => {
              caughtError = err;
            }}
          >
            <motion.div>Should fail strict mode</motion.div>
          </ErrorCatcher>
        </MotionRoot>,
      );
    });
    errorSpy.mockRestore();
    expect(caughtError).not.toBeNull();

    // Verify layoutId spring pills on AccessibleTabs & Composer delivery-switch + BtwCard.
    const sampleQueue: readonly QueuedMessage[] = [
      {
        id: 'q-1',
        text: '等下顺便检查打包体积',
        attachments: [],
        folders: [],
        enqueuedAt: '2026-01-01T00:00:00Z',
      },
    ];
    const sampleBtw: BtwCardState = {
      id: 'btw-1',
      question: '当前主题变量名是什么？',
      state: 'finished',
      text: '主色变量为 **`--rose`**。',
    };

    act(() => {
      root.render(
        <MotionUiHarness sampleBtw={sampleBtw} sampleQueue={sampleQueue} />,
      );
    });

    expect(
      findElements(container, (el) => el.className.includes('motion-tab-pill')),
    ).toHaveLength(1);
    expect(
      findElements(container, (el) =>
        el.className.includes('motion-switch-pill'),
      ),
    ).toHaveLength(1);
    expect(container.textContent).toContain('排队中（1）');
    expect(container.textContent).toContain('主色变量为');
    expect(container.textContent).toContain('--rose');

    // Switch delivery mode to steer and verify pill remains single active indicator.
    const steerBtn = findElements(
      container,
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '插话',
    )[0];
    expect(steerBtn).toBeDefined();
    act(() => {
      steerBtn?.click();
    });
    expect(steerBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(
      findElements(container, (el) =>
        el.className.includes('motion-switch-pill'),
      ),
    ).toHaveLength(1);

    act(() => {
      root.unmount();
    });
  });

  it('integrates @number-flow/react for AnimatedNumber and CliChatDrawer usage stats', async () => {
    const root = createRoot(container as unknown as Element);

    // 1. Without customElements -> deterministic formatted fallback.
    (globalThis as Record<string, unknown>).customElements = undefined;
    act(() => {
      root.render(<AnimatedNumber value={12345} suffix=" tokens" />);
    });
    expect(container.textContent).toBe('12,345 tokens');

    // 2. With customElements available -> mounts <number-flow-react> custom element
    //    carrying serialized NumberFlow `data` JSON (value + formatted string), not fallback <span>.
    (globalThis as Record<string, unknown>).customElements = {
      get: () => undefined,
      define: () => {},
    };
    act(() => {
      root.render(<AnimatedNumber value={9876} />);
    });
    const nfEl = findElements(
      container,
      (el) => el.tagName === 'NUMBER-FLOW-REACT',
    )[0];
    expect(nfEl).toBeDefined();
    const rawData = nfEl?.getAttribute('data') ?? '';
    const parsedData = JSON.parse(rawData) as {
      value?: number;
      valueAsString?: string;
    };
    expect(parsedData.value).toBe(9876);
    expect(parsedData.valueAsString).toBe('9,876');

    // 3. CliChatDrawer usage panel renders token counts cleanly without fabricating $0.
    (globalThis as Record<string, unknown>).customElements = undefined;
    const mockUsage: CliUsageSummary = {
      totals: {
        inputTokens: 4200,
        outputTokens: 1380,
        cacheReadTokens: 512,
      },
      outputTokensPerSecond: 48.6,
      byModel: [
        {
          providerId: 'minimax',
          modelId: 'MiniMax-M2',
          inputTokens: 4200,
          outputTokens: 1380,
          costUsd: 0.0125,
        },
      ],
    };
    const mockCliChat = {
      getUsage: vi.fn().mockResolvedValue(mockUsage),
    } as unknown as CliChatBridge;

    await act(async () => {
      root.render(
        <CliChatDrawer
          tab="usage"
          onClose={() => {}}
          conversationId="bunny"
          cliChat={mockCliChat}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('4,200');
    expect(container.textContent).toContain('1,380');
    expect(container.textContent).toContain('48.6 / 秒');
    expect(container.textContent).toContain('未知');
    expect(container.textContent).toContain('$0.0125');

    act(() => {
      root.unmount();
    });
  });

  it('bounds offline Shiki prefixSnapshots & oversized caches and rejects prototype property names', async () => {
    clearOfflineCodeCaches();

    // Prototype property names must never resolve as supported languages.
    expect(offlineCodePlugin.supportsLanguage('constructor')).toBe(false);
    expect(offlineCodePlugin.supportsLanguage('__proto__')).toBe(false);
    expect(offlineCodePlugin.supportsLanguage('toString')).toBe(false);
    expect(offlineCodePlugin.supportsLanguage('hasOwnProperty')).toBe(false);
    expect(offlineCodePlugin.supportsLanguage('ts')).toBe(true);

    const runHighlight = (
      code: string,
      isIncomplete: boolean,
      language = 'typescript',
    ) =>
      new Promise<number>((resolveCount) => {
        const sync = offlineCodePlugin.highlight(
          {
            code,
            language,
            themes: ['github-light', 'github-dark'],
            isIncomplete,
          },
          (res) => resolveCount(res.tokens.length),
        );
        if (sync) resolveCount(sync.tokens.length);
      });

    // 1. Streaming multi-line block retains a prefix snapshot while incomplete...
    await runHighlight('const a = 1;\nconst b = 2;\nconst c', true);
    expect(getOfflineCodeCacheStats().prefixSnapshotEntries).toBe(1);

    // ...and releases that prefix snapshot once the block completes.
    await runHighlight('const a = 1;\nconst b = 2;\nconst c = 3;', false);
    expect(getOfflineCodeCacheStats().prefixSnapshotEntries).toBe(0);

    // 2. Direct completed multi-line highlight never leaks prefix snapshots.
    await runHighlight('const x = 10;\nconst y = 20;\nexport { x, y };', false);
    expect(getOfflineCodeCacheStats().prefixSnapshotEntries).toBe(0);

    // 3. Many distinct incomplete blocks stay within global prefix snapshot caps.
    for (let i = 0; i < 24; i++) {
      await runHighlight(`const v${i} = ${i};\nconst next${i}`, true);
    }
    const statsAfterBurst = getOfflineCodeCacheStats();
    expect(statsAfterBurst.prefixSnapshotEntries).toBeLessThanOrEqual(
      statsAfterBurst.maxPrefixSnapshotEntries,
    );
    expect(statsAfterBurst.prefixSnapshotCost).toBeLessThanOrEqual(
      statsAfterBurst.maxPrefixSnapshotCost,
    );

    // 4. Oversized completed block exceeding MAX_CACHE_COST is highlighted without being cached.
    clearOfflineCodeCaches();
    const hugeBlock = 'x\n'.repeat(105_000);
    const hugeLines = await runHighlight(hugeBlock, false, 'text');
    expect(hugeLines).toBeGreaterThan(100_000);
    expect(getOfflineCodeCacheStats().tokenEntries).toBe(0);
    expect(getOfflineCodeCacheStats().tokenCost).toBe(0);
  });

  it('registers local /btw when absent from Core catalog while preserving user skill:btw without hijacking', () => {
    const coreCatalog: readonly CliSlashCommand[] = [
      {
        id: 'builtin:compact',
        name: 'compact',
        aliases: [],
        source: 'builtin',
        description: '压缩当前上下文',
        availability: 'available',
      },
      {
        id: 'builtin:usage',
        name: 'usage',
        aliases: ['cost'],
        source: 'builtin',
        description: '查看用量',
        availability: 'available',
      },
    ];
    const skillBtw: CliSlashCommand = {
      id: 'skill:btw',
      name: 'btw',
      aliases: [],
      source: 'skill',
      description: '运行自定义技能 /btw',
      availability: 'available',
    };

    // Default Core catalog -> local:btw is merged and identified as local.
    const mergedDefault = mergeLocalSlashCommands(coreCatalog, true);
    const localBtw = mergedDefault.find((cmd) => cmd.id === 'local:btw');
    expect(localBtw).toEqual(LOCAL_BTW_COMMAND);
    expect(localBtw ? isLocalBtwCommand(localBtw) : false).toBe(true);
    expect(mergeLocalSlashCommands(coreCatalog, false)).toEqual(coreCatalog);

    // Catalog containing user skill:btw -> NOT overridden, NOT identified as local /btw.
    const mergedWithSkill = mergeLocalSlashCommands(
      [...coreCatalog, skillBtw],
      true,
    );
    expect(mergedWithSkill.some((cmd) => cmd.id === 'local:btw')).toBe(false);
    expect(mergedWithSkill.some((cmd) => cmd.id === 'skill:btw')).toBe(true);
    expect(isLocalBtwCommand(skillBtw)).toBe(false);

    // Verify Composer slash menu prefill vs direct execution:
    // - Clicking local:btw prefills "/btw "
    // - Clicking skill:btw calls onExecuteSlashCommand(skillBtw, '') without prefilling
    const root = createRoot(container as unknown as Element);
    const onChangeDefault = vi.fn();
    const onExecDefault = vi.fn();
    act(() => {
      root.render(
        <MotionRoot>
          <Composer
            value="/b"
            change={onChangeDefault}
            send={() => {}}
            flip={() => {}}
            detail={false}
            slashCommands={mergedDefault}
            onExecuteSlashCommand={onExecDefault}
          />
        </MotionRoot>,
      );
    });
    const localOpt = findElements(
      container,
      (el) =>
        el.getAttribute('role') === 'option' && el.textContent.includes('/btw'),
    )[0];
    expect(localOpt).toBeDefined();
    act(() => {
      localOpt?.dispatchEvent({
        type: 'mousedown',
        bubbles: true,
        target: localOpt,
      });
    });
    expect(onChangeDefault).toHaveBeenCalledWith('/btw ');
    expect(onExecDefault).not.toHaveBeenCalled();

    const onChangeSkill = vi.fn();
    const onExecSkill = vi.fn();
    act(() => {
      root.render(
        <MotionRoot>
          <Composer
            value="/b"
            change={onChangeSkill}
            send={() => {}}
            flip={() => {}}
            detail={false}
            slashCommands={mergedWithSkill}
            onExecuteSlashCommand={onExecSkill}
          />
        </MotionRoot>,
      );
    });
    const skillOpt = findElements(
      container,
      (el) =>
        el.getAttribute('role') === 'option' && el.textContent.includes('/btw'),
    )[0];
    expect(skillOpt).toBeDefined();
    act(() => {
      skillOpt?.dispatchEvent({
        type: 'mousedown',
        bubbles: true,
        target: skillOpt,
      });
    });
    expect(onChangeSkill).not.toHaveBeenCalled();
    expect(onExecSkill).toHaveBeenCalledWith(skillBtw, '');

    act(() => {
      root.unmount();
    });
  });

  it('recovers >30s /btw timeouts idempotently with same requestId and ignores stale segment/rejection updates', async () => {
    const instantSleep = () => Promise.resolve();

    // 1. >30s timeout on initial askBtw -> reconciles with the EXACT SAME requestId
    //    and polls getBtw until finished without restoring draft or showing error toast.
    const askBtwMock = vi
      .fn<CliChatBridge['askBtw']>()
      .mockRejectedValueOnce(
        new Error('Core request timed out: POST /v1/cli-chat/bunny/btw'),
      )
      .mockResolvedValueOnce({
        id: 'btw-42',
        state: 'running',
      });
    const getBtwMock = vi
      .fn<CliChatBridge['getBtw']>()
      .mockResolvedValueOnce({
        id: 'btw-42',
        state: 'running',
      })
      .mockResolvedValueOnce({
        id: 'btw-42',
        state: 'finished',
        text: '延迟 45 秒后的答案',
      });

    const cardUpdates: (BtwCardState | null)[] = [];
    const onRestoreDraft = vi.fn();
    const onNotify = vi.fn();
    const keptRetryIds: string[] = [];
    const clearedRetry = vi.fn();

    await executeBtwFlow({
      cliChat: { askBtw: askBtwMock, getBtw: getBtwMock },
      conversationId: 'bunny',
      question: '总结当前上下文',
      requestId: 'req-stable-1',
      isCurrent: () => true,
      onUpdate: (card) => cardUpdates.push(card),
      onRestoreDraft,
      onNotify,
      onKeepRetryRequestId: (id) => keptRetryIds.push(id),
      onClearRetryRequestId: clearedRetry,
      sleep: instantSleep,
    });

    expect(askBtwMock).toHaveBeenCalledTimes(2);
    expect(askBtwMock).toHaveBeenNthCalledWith(1, 'bunny', {
      text: '总结当前上下文',
      requestId: 'req-stable-1',
    });
    expect(askBtwMock).toHaveBeenNthCalledWith(2, 'bunny', {
      text: '总结当前上下文',
      requestId: 'req-stable-1',
    });
    expect(getBtwMock).toHaveBeenCalledTimes(2);
    expect(keptRetryIds).toEqual(['req-stable-1', 'req-stable-1']);
    expect(clearedRetry).toHaveBeenCalledTimes(1);
    expect(onRestoreDraft).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();
    expect(cardUpdates.at(-1)).toEqual({
      id: 'btw-42',
      clientKey: 'req-stable-1',
      question: '总结当前上下文',
      state: 'finished',
      text: '延迟 45 秒后的答案',
    });

    // 1b. Connection drop (ECONNRESET / socket hang up) must NOT auto-resend askBtw;
    //     it keeps requestId for optional manual retry and notifies uncertain outcome.
    const dropAskBtw = vi
      .fn<CliChatBridge['askBtw']>()
      .mockRejectedValueOnce(new Error('socket hang up'));
    const dropKeptRetry: string[] = [];
    const dropClearedRetry = vi.fn();
    const dropRestore = vi.fn();
    const dropNotify = vi.fn();

    await executeBtwFlow({
      cliChat: {
        askBtw: dropAskBtw,
        getBtw: vi.fn<CliChatBridge['getBtw']>(),
      },
      conversationId: 'bunny',
      question: '核对连接中断行为',
      requestId: 'req-drop-1',
      isCurrent: () => true,
      onUpdate: () => {},
      onRestoreDraft: dropRestore,
      onNotify: dropNotify,
      onKeepRetryRequestId: (id) => dropKeptRetry.push(id),
      onClearRetryRequestId: dropClearedRetry,
      sleep: instantSleep,
    });

    expect(dropAskBtw).toHaveBeenCalledTimes(1);
    expect(dropKeptRetry).toEqual(['req-drop-1']);
    expect(dropClearedRetry).not.toHaveBeenCalled();
    expect(dropRestore).toHaveBeenCalledTimes(1);
    expect(dropNotify).toHaveBeenCalledWith(
      expect.stringContaining('连接中断'),
    );

    // 1c. Poll timeout while server stays `running` must NOT clear retry requestId.
    const pollTimeoutAsk = vi.fn<CliChatBridge['askBtw']>().mockResolvedValue({
      id: 'btw-slow',
      state: 'running',
    });
    const pollTimeoutGet = vi.fn<CliChatBridge['getBtw']>().mockResolvedValue({
      id: 'btw-slow',
      state: 'running',
    });
    const slowKept: string[] = [];
    const slowCleared = vi.fn();

    await executeBtwFlow({
      cliChat: { askBtw: pollTimeoutAsk, getBtw: pollTimeoutGet },
      conversationId: 'bunny',
      question: '超长旁问',
      requestId: 'req-slow-1',
      isCurrent: () => true,
      onUpdate: () => {},
      onRestoreDraft: vi.fn(),
      onNotify: vi.fn(),
      onKeepRetryRequestId: (id) => slowKept.push(id),
      onClearRetryRequestId: slowCleared,
      sleep: instantSleep,
      maxPollAttempts: 2,
    });

    expect(slowKept).toEqual(['req-slow-1']);
    expect(slowCleared).not.toHaveBeenCalled();

    // 1d. Segment scope classification: initial hydration ('' -> id) binds in-place,
    //     while actual segment flip (id1 -> id2) or conversation switch resets.
    expect(
      classifyBtwScopeTransition(
        { conversationKey: 'app:notes', segmentId: '' },
        { conversationKey: 'app:notes', segmentId: 'seg-1' },
      ),
    ).toBe('bind-initial-segment');
    expect(
      classifyBtwScopeTransition(
        { conversationKey: 'app:notes', segmentId: 'seg-1' },
        { conversationKey: 'app:notes', segmentId: 'seg-2' },
      ),
    ).toBe('reset');
    expect(
      classifyBtwScopeTransition(
        { conversationKey: 'app:notes', segmentId: 'seg-1' },
        { conversationKey: 'bunny', segmentId: 'seg-1' },
      ),
    ).toBe('reset');

    // 2. Stale rejection after segment flip ("翻篇") must NOT restore draft, clear new card, or notify.
    let activeSegment = 'seg-1';
    let rejectInFlight: ((err: Error) => void) | undefined;
    const staleAskBtw = vi.fn<CliChatBridge['askBtw']>(
      () =>
        new Promise<CliBtwResult>((_resolve, reject) => {
          rejectInFlight = reject;
        }),
    );
    const staleUpdates: (BtwCardState | null)[] = [];
    const staleRestore = vi.fn();
    const staleNotify = vi.fn();

    const pendingRejectionFlow = executeBtwFlow({
      cliChat: {
        askBtw: staleAskBtw,
        getBtw: vi.fn<CliChatBridge['getBtw']>(),
      },
      conversationId: 'bunny',
      question: '旧段问题',
      requestId: 'req-stale-reject',
      isCurrent: () => activeSegment === 'seg-1',
      onUpdate: (card) => staleUpdates.push(card),
      onRestoreDraft: staleRestore,
      onNotify: staleNotify,
      sleep: instantSleep,
    });

    // Optimistic running card shown while still on seg-1.
    expect(staleUpdates).toHaveLength(1);
    // User flips segment ("翻篇") before request rejects.
    activeSegment = 'seg-2';
    rejectInFlight?.(new Error('后端返回 503'));
    await pendingRejectionFlow;

    expect(staleUpdates).toHaveLength(1);
    expect(staleRestore).not.toHaveBeenCalled();
    expect(staleNotify).not.toHaveBeenCalled();

    // 3. Stale success after segment flip ("翻篇") must also be ignored.
    let activeSeg2 = 'seg-10';
    let resolveInFlight: ((res: CliBtwResult) => void) | undefined;
    const staleSuccessAskBtw = vi.fn<CliChatBridge['askBtw']>(
      () =>
        new Promise<CliBtwResult>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    const staleSuccessUpdates: (BtwCardState | null)[] = [];

    const pendingSuccessFlow = executeBtwFlow({
      cliChat: {
        askBtw: staleSuccessAskBtw,
        getBtw: vi.fn<CliChatBridge['getBtw']>(),
      },
      conversationId: 'bunny',
      question: '翻篇前的问题',
      requestId: 'req-stale-ok',
      isCurrent: () => activeSeg2 === 'seg-10',
      onUpdate: (card) => staleSuccessUpdates.push(card),
      onRestoreDraft: vi.fn(),
      onNotify: vi.fn(),
      sleep: instantSleep,
    });

    expect(staleSuccessUpdates).toHaveLength(1);
    activeSeg2 = 'seg-11';
    resolveInFlight?.({
      id: 'btw-old',
      state: 'finished',
      text: '迟到的旧段回复',
    });
    await pendingSuccessFlow;
    expect(staleSuccessUpdates).toHaveLength(1);
  });
});
