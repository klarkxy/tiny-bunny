import type {
  Board as BoardData,
  CliAccountBridge,
  CliExtensionsBridge,
  CliSecurityBridge,
  RetainedWorktreeRecord,
  Settings,
  SwarmDecisionRecord,
  SwarmMemberRecord,
  SwarmRecord,
  SwarmSnapshot,
  SwarmSummary,
  Task,
  WorkerConcurrencyConfig,
  WorkerOccupancySnapshot,
  WorkerProfilesResponse,
} from '@tiny-bunny/shared-contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkFeaturesDirectory } from '../../../../scripts/check-renderer-ui-hygiene.mjs';
import { Feed } from '../Chat';
import { CliExtensionsPanel } from '../CliExtensionsPanel';
import { CliSecurityPanel } from '../CliSecurityPanel';
import { PortalContainerProvider } from '../components/ui/portal-container';
import { WorkersConfigPanel } from '../components/WorkersConfigPanel';
import { ChatHeader } from '../features/chat/ChatHeader';
import { RetainedWorktreesSection } from '../features/settings/RetainedWorktreesSection';
import { SettingsAccountSection } from '../features/settings/SettingsAccountSection';
import { SwarmDecisionsTab } from '../features/swarm/SwarmDecisionsTab';
import { SwarmDetailView } from '../features/swarm/SwarmDetailView';
import { SwarmMembersTab } from '../features/swarm/SwarmMembersTab';
import { TaskDetailView } from '../features/tasks/TaskDetailView';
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
  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  get nextElementSibling(): FakeElement | null {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    const idx = siblings.indexOf(this);
    return idx >= 0 ? (siblings[idx + 1] ?? null) : null;
  }
  getElementsByTagName(tag: string): FakeElement[] {
    const upper = tag.toUpperCase();
    return findAll(this, (el) => upper === '*' || el.tagName === upper);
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
  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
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
  matches(selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed === ':focus') return this.ownerDocument.activeElement === this;
    return this.tagName === trimmed.toUpperCase();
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
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/u.exec(selector.trim());
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const child of n.childNodes) {
        if (child instanceof FakeElement) {
          if (attrMatch) {
            const [, attrName, attrVal] = attrMatch;
            if (
              attrName &&
              (attrVal === undefined
                ? child.hasAttribute(attrName)
                : child.getAttribute(attrName) === attrVal)
            ) {
              out.push(child);
            }
          } else if (child.tagName === selector.trim().toUpperCase()) {
            out.push(child);
          }
          walk(child);
        }
      }
    };
    walk(this);
    return out;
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
  createComment(text: string): FakeNode {
    return new FakeNode(8, text, this);
  }
  createDocumentFragment(): FakeNode {
    return new FakeNode(11, '#document-fragment', this);
  }
  createTreeWalker(
    root: FakeNode,
    _whatToShow?: number,
    filter?: { acceptNode?: (node: FakeElement) => number },
  ) {
    const elements = findAll(root, () => true);
    let idx = -1;
    let current: FakeElement | null = null;
    return {
      get currentNode() {
        return current;
      },
      nextNode() {
        while (idx + 1 < elements.length) {
          idx += 1;
          const candidate = elements[idx];
          if (!candidate) continue;
          if (!filter?.acceptNode || filter.acceptNode(candidate) === 1) {
            current = candidate;
            return candidate;
          }
        }
        return null;
      },
    };
  }
}

function findAll(
  root: FakeNode,
  predicate: (el: FakeElement) => boolean,
): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeNode) => {
    for (const child of node.childNodes) {
      if (child instanceof FakeElement) {
        if (predicate(child)) out.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

function must<T>(val: T | null | undefined, label: string): T {
  if (val == null) throw new Error(`Expected element: ${label}`);
  return val;
}

const EMPTY_BOARD: BoardData = { tasks: [], library: [], miniapps: [] };

const UNCONFIGURED_SETTINGS: Settings = {
  models: {
    roles: {
      bunny: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
      planner: { providerId: 'minimax', modelId: 'MiniMax-M2.7' },
      worker: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
      detail: { inheritWorker: true },
    },
    providers: [
      {
        id: 'minimax',
        name: 'MiniMax',
        keyConfigured: false,
        models: [],
      },
    ],
  },
  connections: [],
  files: {
    folders: [],
    confirmOriginalChanges: true,
    isolateRepositories: true,
  },
  preferences: {
    theme: 'light',
    keepInTray: true,
    history: { searchable: true, content: 'user-and-final' },
    telemetry: false,
  },
};

describe('WP-UI-4: Human Copy Glossary, First-Launch Onboarding, Technical Detail Disclosure, WP-E6 Path Masking & OS Shortcuts', () => {
  let doc: FakeDocument;
  let container: FakeElement;
  let portalLayer: FakeElement;
  let savedGlobals: Record<string, unknown> = {};
  let clipboardWriteText: ReturnType<typeof vi.fn>;

  const installFakeDom = (platform = 'Win32') => {
    clipboardWriteText = vi.fn().mockResolvedValue(undefined);
    const computedStyle = () => ({
      display: 'block',
      visibility: 'visible',
      getPropertyValue: () => '',
    });
    const FakeIframe = class HTMLIFrameElement extends FakeElement {};
    const FakeNodeFilter = {
      SHOW_ELEMENT: 1,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
    };
    const FakeResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    const win: Record<string, unknown> = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      getComputedStyle: computedStyle,
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: () => {},
      matchMedia: () => ({
        matches: false,
        media: '',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
      Node: FakeNode,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLIFrameElement: FakeIframe,
      NodeFilter: FakeNodeFilter,
      ResizeObserver: FakeResizeObserver,
    };
    doc = new FakeDocument(win);
    doc.activeElement = doc.body;
    win.document = doc;
    win.window = win;
    container = doc.createElement('div');
    portalLayer = doc.createElement('div');
    doc.body.appendChild(container);
    doc.body.appendChild(portalLayer);

    const g = globalThis as Record<string, unknown>;
    g.window = win;
    g.document = doc;
    g.Node = FakeNode;
    g.EventTarget = FakeNode;
    g.Element = FakeElement;
    g.HTMLElement = FakeElement;
    g.HTMLSelectElement = undefined;
    g.HTMLIFrameElement = FakeIframe;
    g.NodeFilter = FakeNodeFilter;
    g.ResizeObserver = FakeResizeObserver;
    g.getComputedStyle = computedStyle;
    g.requestAnimationFrame = win.requestAnimationFrame;
    g.cancelAnimationFrame = win.cancelAnimationFrame;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        platform,
        userAgent:
          platform === 'MacIntel'
            ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
            : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        clipboard: { writeText: clipboardWriteText },
      },
      configurable: true,
      writable: true,
    });
  };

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
      NodeFilter: g.NodeFilter,
      ResizeObserver: g.ResizeObserver,
      getComputedStyle: g.getComputedStyle,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    };
    installFakeDom('Win32');
  });

  afterEach(() => {
    const g = globalThis as Record<string, unknown>;
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (k === 'navigator') {
        if (v !== undefined) {
          Object.defineProperty(globalThis, 'navigator', {
            value: v,
            configurable: true,
            writable: true,
          });
        }
      } else {
        g[k] = v;
      }
    }
  });

  it('provides OS-aware shortcuts via platform.ts and never renders ⌘ on Windows/Linux', async () => {
    const { isMacPlatform, formatShortcut } = await import('../lib/platform');
    expect(isMacPlatform({ platform: 'Win32' })).toBe(false);
    expect(isMacPlatform({ platform: 'Linux x86_64' })).toBe(false);
    expect(isMacPlatform({ platform: 'MacIntel' })).toBe(true);
    expect(formatShortcut('K', { isMac: false })).toBe('Ctrl+K');
    expect(formatShortcut('K', { isMac: true })).toBe('⌘K');

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <PortalContainerProvider
          container={portalLayer as unknown as HTMLElement}
        >
          <ChatHeader
            status={{ state: 'idle', label: '随时可以开始' }}
            route={{ kind: 'chat' }}
            activeTaskCount={0}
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
          />
        </PortalContainerProvider>,
      );
    });
    const moreBtn = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'nav-more',
      )[0],
      'nav-more',
    );
    await act(async () => {
      moreBtn.dispatchEvent({
        type: 'pointerdown',
        bubbles: true,
        button: 0,
        ctrlKey: false,
        pointerType: 'mouse',
      } as unknown as Parameters<typeof moreBtn.dispatchEvent>[0]);
      await Promise.resolve();
    });
    expect(doc.body.textContent).toContain('Ctrl+K');
    expect(doc.body.textContent).not.toContain('⌘');
    await act(async () => {
      root.unmount();
      await new Promise((r) => setTimeout(r, 0));
    });

    // Switch to macOS
    installFakeDom('MacIntel');
    const macRoot = createRoot(container as unknown as Element);
    act(() => {
      macRoot.render(
        <PortalContainerProvider
          container={portalLayer as unknown as HTMLElement}
        >
          <ChatHeader
            status={{ state: 'idle', label: '随时可以开始' }}
            route={{ kind: 'chat' }}
            activeTaskCount={0}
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
          />
        </PortalContainerProvider>,
      );
    });
    const macMoreBtn = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'nav-more',
      )[0],
      'mac nav-more',
    );
    await act(async () => {
      macMoreBtn.dispatchEvent({
        type: 'pointerdown',
        bubbles: true,
        button: 0,
        ctrlKey: false,
        pointerType: 'mouse',
      } as unknown as Parameters<typeof macMoreBtn.dispatchEvent>[0]);
      await Promise.resolve();
    });
    expect(doc.body.textContent).toContain('⌘K');

    await act(async () => {
      macRoot.unmount();
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  it('sanitizes Electron IPC error noise and maps builtin/worktree helpers in lib/copy.ts', async () => {
    const {
      formatUserFacingError,
      formatRuntimeErrorDetail,
      formatRelativeWorktreeDisplay,
      formatBuiltinProfileLabel,
      SERVICE_NAME,
    } = await import('../lib/copy');

    expect(SERVICE_NAME).toBe('后台服务');
    expect(formatBuiltinProfileLabel('builtin:bunny')).toBe('Bunny');
    expect(formatBuiltinProfileLabel('builtin:worker')).toBe('后台助手');
    expect(formatBuiltinProfileLabel('builtin:planner')).toBe('规划助手');
    expect(formatBuiltinProfileLabel('builtin:detail')).toBe('小程序助手');

    const cleanedIpc = formatUserFacingError(
      new Error(
        "Error invoking remote method 'tiny-bunny:cli-account:list-provider-presets': CoreHttpError: Live runtime is unavailable; switch out of offline mode to manage CLI account and model providers.",
      ),
      '读取失败',
    );
    expect(cleanedIpc).not.toContain('Error invoking remote method');
    expect(cleanedIpc).not.toContain('CoreHttpError');
    expect(cleanedIpc).not.toContain('tiny-bunny:');

    const cleanedChinese = formatUserFacingError(
      new Error(
        "Error invoking remote method 'tiny-bunny:cli-extensions:plugins:list-installed': CoreHttpError: 实时运行时当前不可用，请先配置模型来源或启动运行时。",
      ),
      '读取失败',
    );
    expect(cleanedChinese).not.toContain('Error invoking remote method');
    expect(cleanedChinese).not.toContain('CoreHttpError');

    const relWin = formatRelativeWorktreeDisplay(
      'C:\\Users\\alice\\AppData\\Local\\tiny-bunny-worktrees\\sw-1\\login-ui-3f2a9c',
    );
    expect(relWin).not.toContain('C:\\Users\\alice');
    expect(relWin).toContain('login-ui-3f2a9c');

    const relPosix = formatRelativeWorktreeDisplay('/tmp/wt/worker-1');
    expect(relPosix).not.toContain('/tmp/wt');
    expect(relPosix).toBe('worker-1');

    // Real worker runtime errors preserve upstream cause while stripping transport prefixes
    const workerErr = formatRuntimeErrorDetail(
      new Error('Error: fetch failed: ECONNREFUSED 127.0.0.1:11434'),
    );
    expect(workerErr).toContain('ECONNREFUSED');
    expect(workerErr).not.toContain('后台服务');
  });

  it('renders First-Launch Welcome Card when unconfigured and calm empty state with suggestion chips when ready', () => {
    const onOpenAccountSettings = vi.fn();
    const onSelectSuggestion = vi.fn();
    const root = createRoot(container as unknown as Element);

    act(() => {
      root.render(
        <Feed
          detail={false}
          messages={[]}
          enter={() => {}}
          answers={{}}
          board={EMPTY_BOARD}
          cards={[]}
          firstLaunchUnconfigured
          onOpenAccountSettings={onOpenAccountSettings}
          onSelectSuggestion={onSelectSuggestion}
        />,
      );
    });

    expect(container.textContent).toContain('先给 Bunny 接上一个模型');
    expect(container.textContent).toContain('账号和密钥只保存在这台电脑上');
    expect(container.textContent).toContain('登录 MiniMax 账号');
    expect(container.textContent).toContain('我有 API 密钥');
    expect(container.textContent).toContain('添加其他模型来源');

    const loginChoice = must(
      findAll(
        container,
        (el) => el.getAttribute('data-testid') === 'first-launch-login',
      )[0],
      'first-launch-login',
    );
    act(() => {
      loginChoice.click();
    });
    expect(onOpenAccountSettings).toHaveBeenCalledTimes(1);

    // When configured, shows warm empty state + suggestion chips that fill composer
    act(() => {
      root.render(
        <Feed
          detail={false}
          messages={[]}
          enter={() => {}}
          answers={{}}
          board={EMPTY_BOARD}
          cards={[]}
          firstLaunchUnconfigured={false}
          onOpenAccountSettings={onOpenAccountSettings}
          onSelectSuggestion={onSelectSuggestion}
        />,
      );
    });

    expect(container.textContent).toContain('新的一页');
    expect(container.textContent).not.toContain('先给 Bunny 接上一个模型');
    const suggestBtns = findAll(
      container,
      (el) =>
        el.getAttribute('data-testid')?.startsWith('empty-suggest-') === true,
    );
    expect(suggestBtns.length).toBeGreaterThanOrEqual(3);
    act(() => {
      suggestBtns[0]?.click();
    });
    expect(onSelectSuggestion).toHaveBeenCalledTimes(1);
    expect(typeof onSelectSuggestion.mock.calls[0]?.[0]).toBe('string');

    act(() => root.unmount());
  });

  it('shows calm guidance in SettingsAccountSection on fresh install with ZERO red error banners', async () => {
    const offlineAccountBridge = {
      getStatus: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'tiny-bunny:cli-account:status': CoreHttpError: Live runtime is unavailable; switch out of offline mode to manage CLI account and model providers.",
          ),
        ),
      listProviderPresets: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'tiny-bunny:cli-account:list-provider-presets': CoreHttpError: Live runtime is unavailable; switch out of offline mode to manage CLI account and model providers.",
          ),
        ),
      listProviders: vi.fn().mockResolvedValue([]),
      listModels: vi.fn().mockResolvedValue([]),
      getAdvisor: vi.fn().mockResolvedValue({ enabled: false }),
    } as unknown as CliAccountBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <SettingsAccountSection
              visible
              settings={UNCONFIGURED_SETTINGS}
              cliAccount={offlineAccountBridge}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain(
      '接上任意一个模型来源后，就能在这里给不同角色分配模型。',
    );
    expect(container.textContent).not.toContain('当前模型不可用或来源已移除');
    expect(container.textContent).not.toContain('Error invoking remote method');
    expect(container.textContent).not.toContain('CoreHttpError');
    const redBanners = findAll(
      container,
      (el) => el.getAttribute('data-tone') === 'error',
    );
    expect(redBanners.length).toBe(0);

    act(() => root.unmount());
  });

  it('tucks technical identifiers into "详细信息" Collapsible and masks full worktreePath (WP-E6) with copy button', async () => {
    const fullWorktreePath =
      'C:\\Users\\alice\\AppData\\Local\\tiny-bunny-worktrees\\sw-alpha\\login-ui-3f2a9c';
    const member: SwarmMemberRecord = {
      id: 'mem-worker-1',
      swarmId: 'sw-alpha',
      name: 'page-helper',
      role: 'worker',
      brief: '改登录页样式与表单',
      profileId: 'builtin:worker',
      backendKind: 'external-acp',
      resolvedModel: 'acp:gemini:gemini-2.5-pro',
      access: 'read-write',
      workspaceKind: 'share',
      workspaceLifecycle: 'active',
      branch: 'worker/sw-alpha/login-ui-3f2a9c',
      worktreePath: fullWorktreePath,
      state: 'pending',
      stopReason: null,
      generation: 1,
      queuePosition: 2,
      blockedBy: ['adapter:acp:gemini', 'provider:gemini:local-cli-session'],
      createdAt: '2026-12-31T10:00:00.000Z',
      updatedAt: '2026-12-31T10:05:00.000Z',
    };
    const swarm: SwarmRecord = {
      id: 'sw-alpha',
      title: '重构登录页',
      goal: '把登录表单换成新样式',
      mode: 'team',
      status: 'active',
      sourceConversationId: 'bunny',
      rootWorkspacePath: 'C:\\Users\\alice\\Projects\\my-app',
      createdAt: '2026-12-31T10:00:00.000Z',
      updatedAt: '2026-12-31T10:05:00.000Z',
    };
    const onNotify = vi.fn();

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <MotionRoot>
          <SwarmMembersTab
            activeSwarm={swarm}
            members={[member]}
            loadingDetail={false}
            busyMemberId={null}
            canStopMember
            canKillMember
            onStopMember={() => {}}
            onRequestKillMember={() => {}}
            onNotify={onNotify}
          />
        </MotionRoot>,
      );
    });

    // Primary view: human labels, branch visible, NO raw full host path, NO raw technical IDs exposed before expanding!
    expect(container.textContent).toContain('@page-helper');
    expect(container.textContent).toContain('外部助手');
    expect(container.textContent).not.toContain('外部 ACP');
    expect(container.textContent).toContain('worker/sw-alpha/login-ui-3f2a9c');
    expect(container.textContent).not.toContain(fullWorktreePath);
    expect(container.textContent).not.toContain('C:\\Users\\alice');
    expect(container.textContent).not.toContain('mem-worker-1');
    expect(container.textContent).not.toContain('builtin:worker');
    expect(container.textContent).not.toContain('adapter:acp:gemini');
    expect(container.textContent).not.toContain('acp:gemini:gemini-2.5-pro');

    // Copy full path button copies the real worktreePath and emits toast feedback
    const copyBtn = must(
      findAll(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('复制完整路径'),
      )[0],
      'copy-worktree-path-btn',
    );
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });
    expect(clipboardWriteText).toHaveBeenCalledWith(fullWorktreePath);
    expect(onNotify).toHaveBeenCalledWith('已复制完整路径');

    // Expanding "详细信息" reveals technical identifiers (still NEVER raw full host worktreePath)
    const detailsBtn = must(
      findAll(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('详细信息'),
      )[0],
      'member-details-trigger',
    );
    act(() => {
      detailsBtn.click();
    });
    expect(container.textContent).toContain('mem-worker-1');
    expect(container.textContent).toContain('builtin:worker');
    expect(container.textContent).toContain('external-acp');
    expect(container.textContent).toContain('acp:gemini:gemini-2.5-pro');
    expect(container.textContent).toContain('adapter:acp:gemini');
    expect(container.textContent).not.toContain(fullWorktreePath);

    // Check RetainedWorktreesSection WP-E6 masking & copy button
    const wtRecord: RetainedWorktreeRecord = {
      id: 'wt-priv-1',
      swarmId: 'sw-alpha',
      swarmTitle: '重构登录页',
      memberId: 'mem-worker-1',
      memberName: 'page-helper',
      sourceWorkspacePath: 'C:\\Users\\alice\\Projects\\my-app',
      worktreePath: fullWorktreePath,
      branch: 'worker/sw-alpha/login-ui-3f2a9c',
      reason: 'member-killed',
      retainedAt: '2026-12-31T10:05:00.000Z',
      existsOnDisk: true,
      hasActiveOwner: false,
      dirty: true,
      unmergedCommits: 1,
      inspectionFailed: false,
    };
    const wtHost = doc.createElement('div');
    container.appendChild(wtHost);
    const wtRoot = createRoot(wtHost as unknown as Element);
    await act(async () => {
      wtRoot.render(
        <PortalContainerProvider
          container={portalLayer as unknown as HTMLElement}
        >
          <RetainedWorktreesSection
            visible
            bridge={{
              listRetainedWorktrees: vi.fn().mockResolvedValue([wtRecord]),
              cleanupRetainedWorktree: vi.fn().mockResolvedValue({
                id: 'wt-priv-1',
                worktreePath: fullWorktreePath,
                cleaned: true,
                forced: true,
              }),
            }}
            onNotify={onNotify}
          />
        </PortalContainerProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(wtHost.textContent).toContain('worker/sw-alpha/login-ui-3f2a9c');
    expect(wtHost.textContent).not.toContain(fullWorktreePath);
    expect(wtHost.textContent).not.toContain('C:\\Users\\alice');
    const wtCopyBtn = must(
      findAll(
        wtHost,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('复制完整路径'),
      )[0],
      'retained-wt-copy-btn',
    );
    clipboardWriteText.mockClear();
    await act(async () => {
      wtCopyBtn.click();
      await Promise.resolve();
    });
    expect(clipboardWriteText).toHaveBeenCalledWith(fullWorktreePath);

    // Check SwarmDecisionsTab & TaskDetailView "详细信息" Collapsible
    // Also verifies risk classification still marks write/exec toolName as elevated ("敏感操作")
    const decision: SwarmDecisionRecord = {
      id: 'dec-1',
      swarmId: 'sw-alpha',
      memberId: 'mem-worker-1',
      memberName: 'page-helper',
      requestId: 'req-dec-1',
      toolName: 'write_file',
      action: 'edit',
      target: 'src/pages/Login.tsx',
      reason: '',
      state: 'pending',
      swarmMeta: {
        swarmId: 'sw-alpha',
        memberId: 'mem-worker-1',
        memberName: 'page-helper',
      },
      createdAt: '2026-12-31T10:05:00.000Z',
      updatedAt: '2026-12-31T10:05:00.000Z',
    };
    const decHost = doc.createElement('div');
    container.appendChild(decHost);
    const decRoot = createRoot(decHost as unknown as Element);
    act(() => {
      decRoot.render(
        <MotionRoot>
          <SwarmDecisionsTab
            activeSwarm={swarm}
            pendingDecisions={[decision]}
            resolvedDecisions={[]}
            resolvingDecisionId={null}
            canRefresh={false}
            onRefresh={() => {}}
            onResolve={() => {}}
          />
        </MotionRoot>,
      );
    });
    expect(decHost.textContent).toContain('敏感操作');
    expect(decHost.querySelector('[data-risk="elevated"]')).not.toBeNull();
    expect(decHost.textContent).not.toContain('sw-alpha');
    expect(decHost.textContent).not.toContain('mem-worker-1');
    const decDetailsBtn = must(
      findAll(
        decHost,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('详细信息'),
      )[0],
      'decision-details-trigger',
    );
    act(() => {
      decDetailsBtn.click();
    });
    expect(decHost.textContent).toContain('sw-alpha');
    expect(decHost.textContent).toContain('mem-worker-1');

    const sampleTask: Task = {
      id: 'task_01HZX3K9Q2',
      title: '整理 Q4 用户访谈纪要',
      label: '正在归纳第 3 / 5 份访谈',
      state: 'running',
      updatedAt: '2026-12-31T10:05:00.000Z',
      sessionId: 'sess_987654',
      artifacts: [],
      canStop: true,
    };
    const taskHost = doc.createElement('div');
    container.appendChild(taskHost);
    const taskRoot = createRoot(taskHost as unknown as Element);
    act(() => {
      taskRoot.render(
        <TaskDetailView
          task={sampleTask}
          board={EMPTY_BOARD}
          pendingCards={[]}
          enter={() => {}}
          onBack={() => {}}
          onClose={() => {}}
        />,
      );
    });
    expect(taskHost.textContent).not.toContain('task_01HZX3K9Q2');
    const taskDetailsBtn = must(
      findAll(
        taskHost,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('详细信息'),
      )[0],
      'task-details-trigger',
    );
    act(() => {
      taskDetailsBtn.click();
    });
    expect(taskHost.textContent).toContain('task_01HZX3K9Q2');

    // Check SwarmDetailView does not leak raw worktreePath in delete dialog
    const swarmSnap: SwarmSnapshot = {
      swarm,
      members: [member],
      messages: [],
      decisions: [],
      memberCounts: {
        total: 1,
        pending: 1,
        working: 0,
        waiting: 0,
        stopped: 0,
        killed: 0,
      },
      pendingDecisions: 0,
      lastSeq: 0,
    };
    const swarmSummary: SwarmSummary = {
      ...swarm,
      memberCounts: swarmSnap.memberCounts,
      pendingDecisions: 0,
      lastSeq: 0,
      members: [member],
    };
    const swarmHost = doc.createElement('div');
    container.appendChild(swarmHost);
    const swarmRoot = createRoot(swarmHost as unknown as Element);
    await act(async () => {
      swarmRoot.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <SwarmDetailView
              bridge={
                {
                  listSwarms: vi.fn().mockResolvedValue([swarmSummary]),
                  getSwarm: vi.fn().mockResolvedValue(swarmSnap),
                  deleteSwarm: vi.fn(),
                } as never
              }
              swarms={[swarmSummary]}
              initialSwarmId="sw-alpha"
              onSwarmsUpdated={() => {}}
              onClose={() => {}}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(swarmHost.textContent).not.toContain(fullWorktreePath);
    expect(swarmHost.textContent).not.toContain('C:\\Users\\alice\\Projects');

    // Open Delete Swarm dialog and verify portal content also masks raw worktreePath
    const deleteSwarmBtn = must(
      findAll(
        swarmHost,
        (el) => el.getAttribute('aria-label') === '删除蜂群',
      )[0],
      'delete-swarm-btn',
    );
    await act(async () => {
      deleteSwarmBtn.click();
      await Promise.resolve();
    });
    const deleteDialog = must(
      findAll(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'delete-swarm-alertdialog',
    );
    expect(deleteDialog.textContent).toContain(
      'worker/sw-alpha/login-ui-3f2a9c',
    );
    expect(deleteDialog.textContent).not.toContain(fullWorktreePath);
    expect(deleteDialog.textContent).not.toContain('C:\\Users\\alice');

    act(() => {
      root.unmount();
      wtRoot.unmount();
      decRoot.unmount();
      taskRoot.unmount();
      swarmRoot.unmount();
    });
  });

  it('uses plain-language concurrency controls and collapses raw buckets under "按模型、按来源细调"', async () => {
    const profilesResp: WorkerProfilesResponse = {
      profiles: [
        {
          id: 'builtin:worker',
          name: '后台助手',
          enabled: true,
          builtinDefault: true,
          roleHint: 'worker',
          costTier: 'medium',
          target: {
            kind: 'builtin',
            providerId: 'minimax',
            modelId: 'MiniMax-M2.5',
            authMode: 'api-key',
          },
        },
      ],
      customProfiles: [],
      routingPolicy: { mode: 'profiles-only', autoFallback: false },
    };
    const occupancy: WorkerOccupancySnapshot = {
      globalActive: 1,
      globalMirroredActive: 0,
      globalLimit: 4,
      queuedCount: 0,
      waitingCount: 0,
      updatedAt: '2026-12-31T10:00:00.000Z',
      buckets: [
        {
          bucketKey: 'adapter:acp:gemini',
          dimension: 'adapter',
          active: 1,
          mirroredActive: 0,
          limit: 2,
          queued: 0,
        },
      ],
    };
    const concurrency: WorkerConcurrencyConfig = {
      globalMaxConcurrent: 4,
      externalPoolMaxProcesses: 2,
      externalPoolIdleTtlMs: 300_000,
      backendLimits: { 'external-acp': 2 },
      adapterLimits: {},
      providerAuthLimits: {},
      modelLimits: { 'minimax/MiniMax-M2.5': 3 },
      profileLimits: {},
    };

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <WorkersConfigPanel
              visible
              bridge={{
                listWorkerProfiles: vi.fn().mockResolvedValue(profilesResp),
                getWorkerOccupancy: vi.fn().mockResolvedValue(occupancy),
                getWorkerConcurrency: vi.fn().mockResolvedValue(concurrency),
                listWorkerAdapters: vi.fn().mockResolvedValue([]),
              }}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('同时运行');
    expect(container.textContent).toContain('最多同时运行的任务');
    expect(container.textContent).toContain('外部助手最多同时运行');
    expect(container.textContent).toContain('按模型、按来源细调');
    expect(container.textContent).not.toContain('8 维并发');
    expect(container.textContent).not.toContain('外部 ACP');
    // Raw bucket keys & raw builtin:worker ID collapsed by default
    expect(container.textContent).not.toContain('adapter:acp:gemini');
    expect(container.textContent).not.toContain('builtin:worker');

    const fineTuneTrigger = must(
      findAll(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.textContent.includes('按模型、按来源细调'),
      )[0],
      'fine-tune-trigger',
    );
    act(() => {
      fineTuneTrigger.click();
    });
    expect(container.textContent).toContain('adapter:acp:gemini');
    expect(container.textContent).toContain('每个模型最多同时运行');

    act(() => root.unmount());
  });

  it('uses "外部工具" in primary tab and avoids red raw IPC dumps in CliExtensionsPanel when offline', async () => {
    const offlineExtBridge = {
      listMcpServers: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'tiny-bunny:cli-extensions:mcp:list': CoreHttpError: 实时运行时当前不可用，请先配置模型来源或启动运行时。",
          ),
        ),
      listInstalledPlugins: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'tiny-bunny:cli-extensions:plugins:list-installed': CoreHttpError: 实时运行时当前不可用，请先配置模型来源或启动运行时。",
          ),
        ),
      listMarketplaces: vi.fn().mockResolvedValue([]),
      listMarketplacePlugins: vi.fn().mockResolvedValue([]),
      listSkills: vi.fn().mockResolvedValue([]),
    } as unknown as CliExtensionsBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <CliExtensionsPanel
              cliExtensions={offlineExtBridge}
              visible
              mode="apps"
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('外部工具');
    expect(container.textContent).not.toContain('外部工具·MCP');
    expect(container.textContent).not.toContain('Error invoking remote method');
    expect(container.textContent).not.toContain('CoreHttpError');
    expect(
      container.querySelector('[data-testid="extensions-offline-hint"]'),
    ).not.toBeNull();
    const redBanners = findAll(
      container,
      (el) => el.getAttribute('data-tone') === 'error',
    );
    expect(redBanners.length).toBe(0);

    // CliSecurityPanel also renders calm offline info instead of permanent loading
    const offlineSecBridge = {
      getPermissionMode: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'tiny-bunny:cli-security:mode:get': CoreHttpError: Live runtime is unavailable",
          ),
        ),
      listRules: vi.fn().mockRejectedValue(new Error('RUNTIME_UNAVAILABLE')),
      getSandbox: vi.fn().mockRejectedValue(new Error('RUNTIME_UNAVAILABLE')),
    } as unknown as CliSecurityBridge;
    const secHost = doc.createElement('div');
    container.appendChild(secHost);
    const secRoot = createRoot(secHost as unknown as Element);
    await act(async () => {
      secRoot.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <CliSecurityPanel
              cliSecurity={offlineSecBridge}
              visible
              authorizedFolders={[]}
              showFolders={false}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      secHost.querySelector('[data-testid="security-offline-hint"]'),
    ).not.toBeNull();
    expect(secHost.textContent).not.toContain('正在读取权限模式…');
    expect(
      findAll(secHost, (el) => el.getAttribute('data-tone') === 'error').length,
    ).toBe(0);

    act(() => {
      root.unmount();
      secRoot.unmount();
    });
  });

  it('maintains zero WP-UI-3 UI hygiene violations across packages/renderer/src/features/', () => {
    const violations = checkFeaturesDirectory();
    expect(violations).toEqual([]);
  });
});
