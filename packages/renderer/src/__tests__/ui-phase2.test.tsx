import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BunnyBridge,
  CliAccountBridge,
  CliProviderView,
  CliSecurityBridge,
  CliSlashCommand,
  InlineCard,
  MiniApp,
  QueuedMessage,
  ShellState,
  Task,
} from '@tiny-bunny/shared-contract';
import { mockSettings, mockShell } from '@tiny-bunny/shared-contract/mock-data';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer, FeedRow } from '../Chat';
import { CliAccountPanel } from '../CliAccountPanel';
import { CliSecurityPanel } from '../CliSecurityPanel';
import {
  AgentConfirmationCard,
  AgentPlanCard,
  AgentQueueBar,
  AgentReasoning,
  AgentToolCard,
  parseAssistantReasoning,
  TextShimmer,
} from '../components/agent';
import { CommandPalette } from '../components/CommandPalette';
import { ConfirmAlertDialog } from '../components/ConfirmAlertDialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  PortalContainerProvider,
} from '../components/ui';
import { LOCAL_BTW_COMMAND, mergeLocalSlashCommands } from '../lib/btw';
import { MotionRoot } from '../lib/motion';
import { App } from '../main';
import { Board } from '../Panels';

class Phase2Node {
  static readonly ELEMENT_NODE = 1;
  static readonly TEXT_NODE = 3;
  static readonly COMMENT_NODE = 8;
  static readonly DOCUMENT_NODE = 9;
  static readonly DOCUMENT_FRAGMENT_NODE = 11;

  private _nodeType: number;
  nodeName: string;
  private _parentNode: Phase2Node | null = null;
  childNodes: Phase2Node[] = [];
  ownerDocument: Phase2Document;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(nodeType: number, nodeName: string, doc: Phase2Document) {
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

  get parentNode(): Phase2Node | null {
    return this._parentNode;
  }

  set parentNode(v: Phase2Node | null) {
    this._parentNode = v;
  }

  get parentElement(): Phase2Element | null {
    return this._parentNode instanceof Phase2Element ? this._parentNode : null;
  }

  get children(): Phase2Element[] {
    return this.childNodes.filter(
      (child): child is Phase2Element => child instanceof Phase2Element,
    );
  }

  get firstElementChild(): Phase2Element | null {
    return this.children[0] ?? null;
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
    cancelable?: boolean;
    key?: string;
    code?: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    button?: number;
    pointerType?: string;
    target?: unknown;
    currentTarget?: unknown;
    defaultPrevented?: boolean;
    preventDefault?: () => void;
    stopPropagation?: () => void;
    composedPath?: () => unknown[];
  }): boolean {
    let stopped = false;
    const path: unknown[] = [];
    let walkNode: Phase2Node | null = this;
    while (walkNode) {
      path.push(walkNode);
      walkNode = walkNode.parentNode;
    }
    if (this.ownerDocument?.defaultView) {
      path.push(this.ownerDocument.defaultView);
    }

    const evt = {
      ...event,
      type: event.type,
      bubbles: Boolean(event.bubbles),
      cancelable: Boolean(event.cancelable),
      key: event.key,
      code: event.code,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      button: event.button,
      pointerType: event.pointerType,
      target: event.target ?? this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
      composedPath() {
        return path;
      },
    };

    let node: Phase2Node | null = this;
    while (node && !stopped) {
      const set = node.listeners.get(evt.type);
      if (set) {
        evt.currentTarget = node;
        for (const listener of [...set]) {
          listener(evt);
        }
      }
      if (!evt.bubbles) break;
      node = node.parentNode;
    }

    if (evt.bubbles && !stopped && this.ownerDocument?.defaultView) {
      const winListeners = (
        this.ownerDocument.defaultView as {
          _listeners?: Map<string, Set<(event: unknown) => void>>;
        }
      )._listeners?.get(evt.type);
      if (winListeners) {
        evt.currentTarget = this.ownerDocument.defaultView;
        for (const listener of [...winListeners]) {
          listener(evt);
        }
      }
    }

    return !evt.defaultPrevented;
  }

  get isConnected(): boolean {
    let cur: Phase2Node | null = this;
    while (cur) {
      if (cur === this.ownerDocument.body || cur === this.ownerDocument) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  get firstChild(): Phase2Node | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): Phase2Node | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): Phase2Node | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): Phase2Node | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  get nextElementSibling(): Phase2Element | null {
    let cur = this.nextSibling;
    while (cur) {
      if (cur instanceof Phase2Element) return cur;
      cur = cur.nextSibling;
    }
    return null;
  }

  get previousElementSibling(): Phase2Element | null {
    let cur = this.previousSibling;
    while (cur) {
      if (cur instanceof Phase2Element) return cur;
      cur = cur.previousSibling;
    }
    return null;
  }

  getRootNode(): Phase2Node {
    let cur: Phase2Node = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur;
  }

  appendChild<T extends Phase2Node>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends Phase2Node>(child: T, ref: Phase2Node | null): T {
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

  removeChild<T extends Phase2Node>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  contains(node: Phase2Node | null): boolean {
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
    if (value) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }
}

class Phase2Text extends Phase2Node {
  private _data: string;
  constructor(data: string, doc: Phase2Document) {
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

function matchesSingleSelector(
  el: Phase2Element,
  rawSelector: string,
): boolean {
  const selector = rawSelector.trim();
  if (!selector) return false;
  if (selector === '*') return true;

  // Handle simple `:not(...)` suffix (e.g. `[cmdk-item=""]:not([aria-disabled="true"])`).
  const notMatch = /^([^:]*):not\(([^)]+)\)$/u.exec(selector);
  if (notMatch) {
    const base = notMatch[1]?.trim() ?? '';
    const inner = notMatch[2]?.trim() ?? '';
    if (base && !matchesSingleSelector(el, base)) return false;
    return !matchesSingleSelector(el, inner);
  }

  if (selector === ':disabled') {
    return el.disabled || el.hasAttribute('disabled');
  }

  let rest = selector;
  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/u.exec(rest);
  if (tagMatch?.[1]) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rest = rest.slice(tagMatch[1].length);
  }

  while (rest.length > 0) {
    if (rest.startsWith('.')) {
      const m = /^\.([a-zA-Z0-9_-]+)/u.exec(rest);
      if (!m?.[1]) return false;
      const classes = el.className.split(/\s+/u).filter(Boolean);
      if (!classes.includes(m[1])) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest.startsWith('#')) {
      const m = /^#([a-zA-Z0-9_-]+)/u.exec(rest);
      if (!m?.[1]) return false;
      if (el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest.startsWith('[')) {
      const m = /^\[([a-zA-Z0-9_:-]+)(?:="([^"]*)")?\]/u.exec(rest);
      if (!m?.[1]) return false;
      const attrName = m[1];
      const expected = m[2];
      if (expected === undefined) {
        if (!el.hasAttribute(attrName)) return false;
      } else if (el.getAttribute(attrName) !== expected) {
        return false;
      }
      rest = rest.slice(m[0].length);
      continue;
    }
    return false;
  }

  return true;
}

function matchesSelector(el: Phase2Element, selector: string): boolean {
  const parts = selector
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.some((part) => {
    const childCombinator = part.split('>').map((s) => s.trim());
    if (childCombinator.length === 2) {
      const parentSel = childCombinator[0] ?? '';
      const childSel = childCombinator[1] ?? '';
      return (
        matchesSingleSelector(el, childSel) &&
        Boolean(
          el.parentElement &&
            matchesSingleSelector(el.parentElement, parentSel),
        )
      );
    }
    return matchesSingleSelector(el, part);
  });
}

class Phase2Element extends Phase2Node {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, string> & {
    setProperty: (prop: string, value: string) => void;
    getPropertyValue: (prop: string) => string;
    removeProperty: (prop: string) => void;
  };
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  private _open = false;
  type = '';

  get open(): boolean {
    return this._open;
  }

  set open(next: boolean) {
    const prev = this._open;
    this._open = Boolean(next);
    if (this.tagName === 'DETAILS' && prev !== this._open) {
      queueMicrotask(() => {
        this.dispatchEvent({ type: 'toggle', bubbles: false });
      });
    }
  }
  name = '';
  form: Phase2Element | null = null;
  offsetParent: Phase2Element | null = null;
  offsetHeight = 40;
  offsetWidth = 320;
  clientHeight = 400;
  scrollHeight = 800;
  scrollTop = 0;
  selected = false;
  selectedIndex = 0;
  focusSpy = vi.fn();
  scrollIntoViewSpy = vi.fn();

  get localName(): string {
    return this.tagName.toLowerCase();
  }

  override get firstElementChild(): Phase2Element | null {
    return this.children[0] ?? null;
  }

  override get nextElementSibling(): Phase2Element | null {
    return super.nextElementSibling;
  }

  get options(): Phase2Element[] {
    return findElements(this, (el) => el.tagName === 'OPTION');
  }

  getElementsByTagName(tag: string): Phase2Element[] {
    const upper = tag.toUpperCase();
    return findElements(this, (el) => upper === '*' || el.tagName === upper);
  }

  constructor(
    tagName: string,
    doc: Phase2Document,
    ns = 'http://www.w3.org/1999/xhtml',
  ) {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
    const store: Record<string, string> = {};
    this.style = Object.assign(store, {
      setProperty(prop: string, val: string) {
        store[prop] = val;
      },
      getPropertyValue(prop: string) {
        return store[prop] ?? '';
      },
      removeProperty(prop: string) {
        delete store[prop];
      },
    });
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
    if (raw !== undefined) return Number(raw);
    if (
      this.tagName === 'BUTTON' ||
      this.tagName === 'INPUT' ||
      this.tagName === 'TEXTAREA' ||
      this.tagName === 'SELECT' ||
      this.tagName === 'A'
    ) {
      return 0;
    }
    return -1;
  }
  set tabIndex(v: number) {
    this.attributes.set('tabindex', String(v));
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
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'disabled') this.disabled = true;
    if (name === 'hidden') this.hidden = true;
    if (name === 'type') this.type = str;
    if (name === 'name') this.name = str;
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

  matches(selector: string): boolean {
    return matchesSelector(this, selector);
  }

  closest(selector: string): Phase2Element | null {
    let cur: Phase2Element | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): Phase2Element | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): Phase2Element[] {
    return findElements(this, (el) => el.matches(selector));
  }

  getBoundingClientRect() {
    return {
      top: 0,
      left: 0,
      bottom: this.offsetHeight,
      right: this.offsetWidth,
      width: this.offsetWidth,
      height: this.offsetHeight,
      x: 0,
      y: 0,
      toJSON() {
        return this;
      },
    };
  }

  checkVisibility(): boolean {
    return !this.hidden && this.style.display !== 'none';
  }

  click(): void {
    if (this.disabled) return;
    this.focus();
    this.dispatchEvent({ type: 'pointerdown', bubbles: true, button: 0 });
    this.dispatchEvent({ type: 'mousedown', bubbles: true, button: 0 });
    this.dispatchEvent({ type: 'click', bubbles: true, button: 0 });
  }

  keyDown(
    key: string,
    mods: {
      ctrlKey?: boolean;
      metaKey?: boolean;
      altKey?: boolean;
      shiftKey?: boolean;
    } = {},
  ): void {
    this.dispatchEvent({
      type: 'keydown',
      bubbles: true,
      cancelable: true,
      key,
      ...mods,
    });
  }

  focus(options?: { preventScroll?: boolean }): void {
    this.ownerDocument.activeElement = this;
    this.focusSpy(options);
    this.dispatchEvent({ type: 'focusin', bubbles: true });
    this.dispatchEvent({ type: 'focus', bubbles: false });
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    this.dispatchEvent({ type: 'focusout', bubbles: true });
    this.dispatchEvent({ type: 'blur', bubbles: false });
  }

  scrollIntoView(options?: unknown): void {
    this.scrollIntoViewSpy(options);
  }

  insertAdjacentElement(
    position: 'beforebegin' | 'afterbegin' | 'beforeend' | 'afterend',
    element: Phase2Element,
  ): Phase2Element | null {
    switch (position) {
      case 'beforebegin':
        return this.parentNode
          ? this.parentNode.insertBefore(element, this)
          : null;
      case 'afterbegin':
        return this.insertBefore(element, this.firstChild);
      case 'beforeend':
        return this.appendChild(element);
      case 'afterend':
        return this.parentNode
          ? this.parentNode.insertBefore(element, this.nextSibling)
          : null;
    }
  }
}

class Phase2Document extends Phase2Node {
  defaultView: Record<string, unknown>;
  documentElement: Phase2Element;
  head: Phase2Element;
  body: Phase2Element;
  activeElement: Phase2Element | null = null;

  constructor(win: Record<string, unknown>) {
    super(9, '#document', null as unknown as Phase2Document);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new Phase2Element('html', this);
    this.head = new Phase2Element('head', this);
    this.body = new Phase2Element('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  getElementById(id: string): Phase2Element | null {
    return findElements(this.documentElement, (el) => el.id === id)[0] ?? null;
  }

  querySelector(selector: string): Phase2Element | null {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): Phase2Element[] {
    return this.documentElement.querySelectorAll(selector);
  }

  createElement(tag: string): Phase2Element {
    return new Phase2Element(tag, this);
  }

  createElementNS(ns: string, tag: string): Phase2Element {
    return new Phase2Element(tag, this, ns);
  }

  createTextNode(text: string): Phase2Text {
    return new Phase2Text(text, this);
  }

  createComment(text: string): Phase2Text {
    const node = new Phase2Text(text, this);
    node.nodeType = 8;
    node.nodeName = '#comment';
    return node;
  }

  createDocumentFragment(): Phase2Node {
    const frag = new Phase2Node(11, '#document-fragment', this);
    return frag;
  }

  createTreeWalker(
    root: Phase2Node,
    _whatToShow: number,
    filter?: { acceptNode?: (node: Phase2Element) => number },
  ) {
    const elements = findElements(root, () => true);
    let idx = -1;
    let current: Phase2Element | null = null;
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

function findElements(
  root: Phase2Node,
  predicate: (el: Phase2Element) => boolean,
): Phase2Element[] {
  const results: Phase2Element[] = [];
  const walk = (node: Phase2Node) => {
    for (const child of node.childNodes) {
      if (child instanceof Phase2Element) {
        if (predicate(child)) results.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return results;
}

function setInputValue(input: Phase2Element, nextValue: string): void {
  input.value = nextValue;
  input.setAttribute('value', nextValue);
  input.dispatchEvent({ type: 'input', bubbles: true, target: input });
  input.dispatchEvent({ type: 'change', bubbles: true, target: input });
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

class MockMutationObserver {
  observe() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function AsyncConfirmHarness({
  portalLayer,
  onConfirm,
  onError,
}: {
  readonly portalLayer: HTMLElement;
  readonly onConfirm: () => Promise<void>;
  readonly onError?: (error: unknown) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <PortalContainerProvider container={portalLayer} isDeskMode>
      <ConfirmAlertDialog
        open={open}
        onOpenChange={setOpen}
        title="确认执行异步删除？"
        description="即使调用方未传 busy，也应防止重复提交。"
        confirmLabel="确认执行"
        onConfirm={onConfirm}
        onError={onError}
      />
    </PortalContainerProvider>
  );
}

function DialogHarness({
  portalLayer,
  onConfirm,
  busy = false,
}: {
  readonly portalLayer: HTMLElement;
  readonly onConfirm: () => void;
  readonly busy?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <PortalContainerProvider container={portalLayer} isDeskMode>
      <button
        type="button"
        data-trigger="open-confirm"
        onClick={() => setOpen(true)}
      >
        删除项目
      </button>
      <button type="button" data-trigger="outside-focusable">
        弹窗外部按钮
      </button>
      <ConfirmAlertDialog
        open={open}
        onOpenChange={setOpen}
        title="确认删除模型来源？"
        description="删除后本地配置将立即移除。"
        confirmLabel="确认删除"
        destructive
        busy={busy}
        onConfirm={onConfirm}
      />
      <Popover open>
        <PopoverTrigger asChild>
          <button type="button">插件</button>
        </PopoverTrigger>
        <PopoverContent>
          <span>临时插件弹层内容</span>
        </PopoverContent>
      </Popover>
      <DropdownMenu open>
        <DropdownMenuTrigger asChild>
          <button type="button">停止</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuGroup>
            <DropdownMenuItem>停当前</DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </PortalContainerProvider>
  );
}

function PaletteHarness({
  portalLayer,
  commands,
  miniapps,
  onExecSlash,
  onPrefillSlash,
  onOpenBoard,
  onOpenHistory,
  onChangeTheme,
  onEnterMiniApp,
}: {
  readonly portalLayer: HTMLElement;
  readonly commands: readonly CliSlashCommand[];
  readonly miniapps: readonly MiniApp[];
  readonly onExecSlash: (cmd: CliSlashCommand, args: string) => void;
  readonly onPrefillSlash: (draft: string) => void;
  readonly onOpenBoard: (tab: 'tasks' | 'library' | 'miniapps') => void;
  readonly onOpenHistory: () => void;
  readonly onChangeTheme: (theme: 'light' | 'dark' | 'system') => void;
  readonly onEnterMiniApp: (app: MiniApp) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <PortalContainerProvider container={portalLayer} isDeskMode>
      <CommandPalette
        open={open}
        onOpenChange={setOpen}
        slashCommands={commands}
        miniapps={miniapps}
        activeTheme="light"
        onExecuteSlashCommand={onExecSlash}
        onPrefillSlashCommand={onPrefillSlash}
        onNavigateChat={() => {}}
        onOpenBoard={onOpenBoard}
        onOpenHistory={onOpenHistory}
        onOpenUsage={() => {}}
        onOpenSettings={() => {}}
        onEnterMiniApp={onEnterMiniApp}
        onChangeTheme={onChangeTheme}
      />
    </PortalContainerProvider>
  );
}

describe('UI Phase 2: shadcn/ui Radix primitives, WebContentsView-safe portals, Agentic blocks, and Ctrl+K Command Palette', () => {
  let prevWindow: unknown;
  let prevDocument: unknown;
  let prevNavigator: unknown;
  let prevNode: unknown;
  let prevEventTarget: unknown;
  let prevElement: unknown;
  let prevHTMLElement: unknown;
  let prevSVGElement: unknown;
  let prevNodeFilter: unknown;
  let prevResizeObserver: unknown;
  let prevMutationObserver: unknown;
  let prevGetComputedStyle: unknown;
  let prevRaf: unknown;
  let prevCancelRaf: unknown;
  let prevCustomElements: unknown;
  let prevActEnv: unknown;
  let doc: Phase2Document;
  let win: Record<string, unknown> & {
    _listeners: Map<string, Set<(event: unknown) => void>>;
    dispatchWindowKeyDown: (
      key: string,
      mods?: {
        ctrlKey?: boolean;
        metaKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
      },
    ) => void;
  };
  let container: Phase2Element;

  beforeEach(() => {
    const g = globalThis as Record<string, unknown>;
    prevWindow = g.window;
    prevDocument = g.document;
    prevNavigator = g.navigator;
    prevNode = g.Node;
    prevEventTarget = g.EventTarget;
    prevElement = g.Element;
    prevHTMLElement = g.HTMLElement;
    prevSVGElement = g.SVGElement;
    prevNodeFilter = g.NodeFilter;
    prevResizeObserver = g.ResizeObserver;
    prevMutationObserver = g.MutationObserver;
    prevGetComputedStyle = g.getComputedStyle;
    prevRaf = g.requestAnimationFrame;
    prevCancelRaf = g.cancelAnimationFrame;
    prevCustomElements = g.customElements;
    prevActEnv = g.IS_REACT_ACT_ENVIRONMENT;

    const winListeners = new Map<string, Set<(event: unknown) => void>>();
    const computedStyle = (el: unknown) => {
      const target = el as Phase2Element | undefined;
      return {
        display: target?.hidden ? 'none' : 'block',
        visibility: 'visible',
        overflow: 'visible',
        position: 'static',
        transform: 'none',
        animationName: 'none',
        transitionDuration: '0s',
        animationDuration: '0s',
        getPropertyValue: (prop: string) => target?.style[prop] ?? '',
      };
    };

    class FakeSelectElement extends Phase2Element {}
    Object.defineProperty(FakeSelectElement.prototype, 'value', {
      configurable: true,
      get(this: Phase2Element & { _selectVal?: string }) {
        return this._selectVal ?? '';
      },
      set(this: Phase2Element & { _selectVal?: string }, next: string) {
        this._selectVal = String(next);
      },
    });
    class FakeInputElement extends Phase2Element {}
    class FakeIFrameElement extends Phase2Element {}

    win = {
      _listeners: winListeners,
      setTimeout,
      clearTimeout,
      addEventListener(type: string, listener: (event: unknown) => void) {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: (event: unknown) => void) {
        winListeners.get(type)?.delete(listener);
      },
      dispatchWindowKeyDown(key, mods = {}) {
        const evt = {
          type: 'keydown',
          key,
          ctrlKey: Boolean(mods.ctrlKey),
          metaKey: Boolean(mods.metaKey),
          altKey: Boolean(mods.altKey),
          shiftKey: Boolean(mods.shiftKey),
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        const set = winListeners.get('keydown');
        if (set) {
          for (const listener of [...set]) {
            listener(evt);
          }
        }
      },
      getComputedStyle: computedStyle,
      matchMedia: () => ({
        matches: false,
        media: '(prefers-color-scheme: dark)',
        addEventListener() {},
        removeEventListener() {},
      }),
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: () => {},
      ResizeObserver: MockResizeObserver,
      MutationObserver: MockMutationObserver,
      Node: Phase2Node,
      Element: Phase2Element,
      HTMLElement: Phase2Element,
      SVGElement: Phase2Element,
      HTMLSelectElement: FakeSelectElement,
      HTMLInputElement: FakeInputElement,
      HTMLIFrameElement: FakeIFrameElement,
    };

    class FakeDocumentFragment extends Phase2Node {
      constructor() {
        super(11, '#document-fragment', doc);
      }
    }
    win.DocumentFragment = FakeDocumentFragment;
    g.DocumentFragment = FakeDocumentFragment;
    doc = new Phase2Document(win);
    win.document = doc;
    win.window = win;

    g.window = win;
    g.document = doc;
    g.Node = Phase2Node;
    g.EventTarget = Phase2Node;
    g.Element = Phase2Element;
    g.HTMLElement = Phase2Element;
    g.SVGElement = Phase2Element;
    g.NodeFilter = {
      SHOW_ELEMENT: 1,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
    };
    g.ResizeObserver = MockResizeObserver;
    g.MutationObserver = MockMutationObserver;
    g.getComputedStyle = computedStyle;
    g.requestAnimationFrame = win.requestAnimationFrame;
    g.cancelAnimationFrame = win.cancelAnimationFrame;
    g.customElements = undefined;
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
    g.SVGElement = prevSVGElement;
    g.NodeFilter = prevNodeFilter;
    g.ResizeObserver = prevResizeObserver;
    g.MutationObserver = prevMutationObserver;
    g.getComputedStyle = prevGetComputedStyle;
    g.requestAnimationFrame = prevRaf;
    g.cancelAnimationFrame = prevCancelRaf;
    g.customElements = prevCustomElements;
    g.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNavigator,
        configurable: true,
      });
    }
  });

  it('mounts WebContentsView-safe desk-rail portal layer, Radix plugin Popover, and portaled Radix stop DropdownMenu', async () => {
    const sampleApp: MiniApp = {
      id: 'portal-app',
      name: 'Portal App',
      purpose: 'Verify desk portal',
      category: 'tool',
      state: 'running',
    };
    const appShell: ShellState = {
      ...mockShell,
      board: { tasks: [], library: [], miniapps: [sampleApp] },
      details: {
        [sampleApp.id]: {
          source: { kind: 'miniapp', appId: sampleApp.id },
          sessionId: 'portal-app-chat',
          segmentId: 'portal-app-1',
          status: { state: 'idle', label: '我在' },
          messages: [],
          plugins: [
            {
              id: sampleApp.id,
              name: sampleApp.name,
              own: true,
              active: true,
              selected: true,
            },
          ],
        },
      },
      settings: mockSettings,
    };

    const g = globalThis as Record<string, unknown>;
    const win = g.window as Record<string, unknown>;
    win.tinyBunny = {
      getSnapshot: vi
        .fn()
        .mockResolvedValue({ cursor: 'ev-1', state: appShell }),
      subscribe: vi.fn(() => () => {}),
      searchHistory: vi.fn().mockResolvedValue([]),
      openMiniApp: vi.fn().mockResolvedValue(undefined),
      getMiniAppDetail: vi
        .fn()
        .mockResolvedValue(appShell.details[sampleApp.id]),
    } as unknown as BunnyBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const mainEl = must(
      findElements(container, (el) => el.tagName === 'MAIN')[0],
      'mainEl',
    );
    const portalLayer = must(
      findElements(container, (el) =>
        el.className.includes('tb-portal-layer'),
      )[0],
      'portalLayer',
    );
    expect(portalLayer.parentNode).toBe(mainEl);
    expect(portalLayer.getAttribute('data-portal-scope')).toBe('main');

    // Navigate to MiniApps list and enter the MiniApp desk view.
    const miniAppsBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '小程序',
      )[0],
      'miniAppsBtn',
    );
    act(() => {
      miniAppsBtn.click();
    });
    const appRowBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes(sampleApp.name),
      )[0],
      'appRowBtn',
    );
    await act(async () => {
      appRowBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mainEl.className).toContain('desk');
    expect(portalLayer.getAttribute('data-portal-scope')).toBe('desk-rail');
    // Legacy <details className="plugins"> must not exist; plugins trigger is a Radix Popover button.
    expect(
      findElements(
        container,
        (el) => el.tagName === 'DETAILS' && el.className.includes('plugins'),
      ),
    ).toHaveLength(0);
    const pluginsBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.getAttribute('aria-label') === '临时插件',
      )[0],
      'pluginsBtn',
    );
    expect(pluginsBtn.getAttribute('aria-haspopup')).toBe('dialog');

    // Verify Composer renders its multi-stop menu via Radix DropdownMenu portaled into
    // `.tb-portal-layer` (rather than an inline footer menu).
    const composerHost = doc.createElement('div');
    doc.body.appendChild(composerHost);
    const composerRoot = createRoot(composerHost as unknown as Element);
    act(() => {
      composerRoot.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
            isDeskMode
          >
            <Composer
              value=""
              change={() => {}}
              send={() => {}}
              flip={() => {}}
              detail={false}
              busy
              runningTasks={[
                {
                  id: 't-1',
                  title: '后台任务',
                  label: '执行中',
                  state: 'running',
                  updatedAt: '2026-01-01T00:00:00Z',
                  artifacts: [],
                },
              ]}
              onStopCurrent={() => {}}
              onStopTask={() => {}}
              onStopAll={() => {}}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
    });

    const stopTrigger = must(
      findElements(
        composerHost,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.className.includes('stop-trigger') &&
          el.getAttribute('aria-haspopup') === 'menu',
      )[0],
      'stopTrigger',
    );
    await act(async () => {
      stopTrigger.dispatchEvent({
        type: 'pointerdown',
        bubbles: true,
        button: 0,
        ctrlKey: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const stopMenu = findElements(
      portalLayer,
      (el) => el.getAttribute('role') === 'menu',
    )[0];
    expect(stopMenu).toBeDefined();
    expect(portalLayer.contains(stopMenu ?? null)).toBe(true);
    expect(stopMenu?.textContent).toContain('停当前');
    expect(stopMenu?.textContent).toContain('全部停');
    expect(composerHost.textContent).not.toContain('全部停');

    await act(async () => {
      composerRoot.unmount();
      root.unmount();
      await Promise.resolve();
    });
  });

  it('portals ConfirmAlertDialog, Popover, and DropdownMenu into the desk-mode rail container with focus trap, Esc dismiss, and confirm action', async () => {
    const portalLayer = doc.createElement('div');
    portalLayer.className = 'tb-portal-layer';
    doc.body.appendChild(portalLayer);

    const onConfirm = vi.fn();

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <DialogHarness
          portalLayer={portalLayer as unknown as HTMLElement}
          onConfirm={onConfirm}
        />,
      );
    });

    // Popover and DropdownMenu content are strictly portaled inside portalLayer (safe from WebContentsView).
    expect(portalLayer.textContent).toContain('临时插件弹层内容');
    expect(portalLayer.textContent).toContain('停当前');
    expect(container.textContent).not.toContain('临时插件弹层内容');

    // Open ConfirmAlertDialog.
    const openBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('data-trigger') === 'open-confirm',
      )[0],
      'openBtn',
    );
    act(() => {
      openBtn.click();
    });

    const alertDialog = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'alertDialog',
    );
    expect(portalLayer.contains(alertDialog)).toBe(true);
    expect(alertDialog.getAttribute('data-portal-scoped')).toBe('true');
    expect(alertDialog.getAttribute('data-desk-rail')).toBe('true');
    expect(alertDialog.className).toContain('absolute');
    expect(alertDialog.className).not.toContain('fixed');
    expect(alertDialog.textContent).toContain('确认删除模型来源？');
    // Focus moved inside the alert dialog (focus trap engaged).
    expect(doc.activeElement && alertDialog.contains(doc.activeElement)).toBe(
      true,
    );

    // Attempting to move focus to an element outside the modal dialog must be
    // trapped back inside the AlertDialog via Radix FocusScope's document focusin listener.
    const outsideBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('data-trigger') === 'outside-focusable',
      )[0],
      'outsideBtn',
    );
    act(() => {
      outsideBtn.focus();
    });
    expect(doc.activeElement && alertDialog.contains(doc.activeElement)).toBe(
      true,
    );

    // Escape dismisses without triggering onConfirm.
    act(() => {
      doc.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
    });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      ),
    ).toHaveLength(0);

    // Re-open, switch busy=true via prop -> Escape must NOT dismiss while mutation is in flight.
    act(() => {
      openBtn.click();
    });
    act(() => {
      root.render(
        <DialogHarness
          portalLayer={portalLayer as unknown as HTMLElement}
          onConfirm={onConfirm}
          busy
        />,
      );
    });
    act(() => {
      doc.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
    });
    expect(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      ),
    ).toHaveLength(1);

    // Clear busy via prop and click confirm action -> invokes onConfirm and closes dialog.
    act(() => {
      root.render(
        <DialogHarness
          portalLayer={portalLayer as unknown as HTMLElement}
          onConfirm={onConfirm}
          busy={false}
        />,
      );
    });
    const confirmBtn = must(
      findElements(
        portalLayer,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '确认删除',
      )[0],
      'confirmBtn',
    );
    act(() => {
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      ),
    ).toHaveLength(0);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      root.unmount();
    });
    await act(async () => {
      await Promise.resolve();
    });
  });

  it('consolidates CLI panel delete confirmations onto ConfirmAlertDialog (CliAccountPanel provider delete)', async () => {
    const portalLayer = doc.createElement('div');
    doc.body.appendChild(portalLayer);

    const sampleProvider: CliProviderView = {
      id: 'custom-openai',
      name: 'OpenRouter 端点',
      protocol: 'openai-completions',
      baseUrl: 'https://openrouter.ai/api/v1',
      enabled: true,
      keyConfigured: true,
      revision: 'rev-1',
      models: [{ id: 'anthropic/claude-3.5' }],
    };

    const deleteProvider = vi.fn().mockResolvedValue(undefined);
    const cliAccount = {
      getStatus: vi.fn().mockResolvedValue({
        minimax: {
          modelSource: 'api_key',
          apiKeyConfigured: false,
          apiKeySource: 'none',
          oauth: { state: 'signed-out' },
        },
        codex: { state: 'signed-out' },
      }),
      listProviderPresets: vi.fn().mockResolvedValue([]),
      listProviders: vi.fn().mockResolvedValue([sampleProvider]),
      listModels: vi.fn().mockResolvedValue([]),
      getAdvisor: vi.fn().mockResolvedValue({ enabled: false }),
      deleteProvider,
    } as unknown as CliAccountBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <CliAccountPanel cliAccount={cliAccount} visible />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const deleteBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '删除',
      )[0],
      'deleteBtn',
    );
    act(() => {
      deleteBtn.click();
    });

    const dialog = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'providerDeleteDialog',
    );
    expect(dialog.textContent).toContain('OpenRouter 端点');

    const confirmBtn = must(
      findElements(
        dialog,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '确认删除',
      )[0],
      'providerConfirmBtn',
    );
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteProvider).toHaveBeenCalledWith('custom-openai', 'rev-1');

    act(() => {
      root.unmount();
    });
  });

  it('renders AgentReasoning, AgentToolCard, AgentQueueBar, AgentConfirmationCard, AgentPlanCard, and TextShimmer cleanly', async () => {
    // 1. parseAssistantReasoning unit coverage
    expect(parseAssistantReasoning('普通答复', false)).toEqual({
      reasoning: null,
      reasoningStreaming: false,
      content: '普通答复',
    });
    expect(
      parseAssistantReasoning('<think>先检查依赖</think>\n最终结果', false),
    ).toEqual({
      reasoning: '先检查依赖',
      reasoningStreaming: false,
      content: '最终结果',
    });
    expect(parseAssistantReasoning('<thinking>正在推理步骤', true)).toEqual({
      reasoning: '正在推理步骤',
      reasoningStreaming: true,
      content: '',
    });

    const onEdit = vi.fn().mockResolvedValue(true);
    const onReorder = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const onResolve = vi.fn();
    const onSelectTask = vi.fn();

    const sampleQueue: readonly QueuedMessage[] = [
      {
        id: 'q-1',
        text: '先跑 lint',
        attachments: [],
        folders: [],
        enqueuedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'q-2',
        text: '再跑 typecheck',
        attachments: [],
        folders: [],
        enqueuedAt: '2026-01-01T00:00:01Z',
      },
    ];

    const permissionCard: InlineCard = {
      id: 'card-perm-1',
      kind: 'permission',
      state: 'pending',
      source: { kind: 'bunny' },
      requester: 'Worker',
      target: 'packages/renderer',
      action: '写入组件文件',
      reason: '需要更新 UI 原语',
      items: ['src/components/ui/button.tsx', 'src/components/ui/dialog.tsx'],
      at: '2026-01-01T00:00:00Z',
    };

    const sampleTask: Task = {
      id: 'task-plan-1',
      title: '落地 UI Phase 2',
      label: '正在验证组件与无障碍焦点',
      state: 'running',
      progress: { done: 3, total: 5, unit: '项' },
      updatedAt: '2026-01-01T00:00:00Z',
      spaceName: '前端工作区',
      artifacts: [{ id: 'art-1', title: '组件清单.md' }],
      childSessions: [
        {
          sessionId: 'session:1111111111111111',
          title: '搭建 Radix 原语',
          state: 'completed',
          updatedAt: '2026-01-01T00:00:00Z',
          readOnly: true,
        },
        {
          sessionId: 'session:2222222222222222',
          title: '集成 CommandPalette',
          state: 'running',
          updatedAt: '2026-01-01T00:00:01Z',
          readOnly: true,
        },
      ],
    };

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <MotionRoot>
          <TextShimmer>微光状态文案</TextShimmer>
          <AgentReasoning content="正在分析调用栈…" isStreaming />
          <FeedRow
            message={{
              id: 'm-think',
              kind: 'assistant',
              phase: 'final',
              text: '<think>核对 token 映射</think>已完成主题映射。',
              artifacts: [],
              at: '2026-01-01T00:00:00Z',
            }}
            detail={false}
            enter={() => {}}
            libraryById={new Map()}
            miniappsById={new Map()}
            tasksById={new Map()}
            cardsById={new Map()}
          />
          <AgentToolCard
            name="read_file"
            status="running"
            summary="读取 packages/renderer/src/style.css"
            input='{"path":"src/style.css"}'
            output="ok"
            defaultOpen
          />
          <AgentQueueBar
            queue={sampleQueue}
            busy
            deliveryMode="steer"
            onEditQueued={onEdit}
            onReorderQueued={onReorder}
            onDeleteQueued={onDelete}
          />
          <AgentConfirmationCard
            card={permissionCard}
            resolve={onResolve}
            allowAlwaysSupported
          />
          <AgentPlanCard
            task={sampleTask}
            onSelect={onSelectTask}
            defaultStepsOpen
          />
        </MotionRoot>,
      );
    });

    // TextShimmer & AgentReasoning
    expect(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'text-shimmer',
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain('正在分析调用栈…');
    expect(container.textContent).toContain('已完成主题映射。');

    // AgentToolCard
    const toolCard = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'agent-tool-card',
      )[0],
      'toolCard',
    );
    expect(toolCard.getAttribute('data-status')).toBe('running');
    expect(toolCard.textContent).toContain('read_file');
    expect(toolCard.textContent).toContain('运行中');
    expect(toolCard.textContent).toContain('{"path":"src/style.css"}');

    // AgentQueueBar expand, reorder, delete
    expect(container.textContent).toContain('排队中（2）');
    expect(container.textContent).toContain('插话模式');
    const queueToggle = must(
      findElements(container, (el) =>
        el.className.includes('queue-strip-toggle'),
      )[0],
      'queueToggle',
    );
    act(() => {
      queueToggle.click();
    });
    expect(container.textContent).toContain('先跑 lint');
    expect(container.textContent).toContain('再跑 typecheck');

    const moveDownBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '下移排队消息',
      )[0],
      'moveDownBtn',
    );
    await act(async () => {
      moveDownBtn.click();
      await Promise.resolve();
    });
    expect(onReorder).toHaveBeenCalledWith(['q-2', 'q-1']);

    const delQueueBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '删除排队消息',
      )[0],
      'delQueueBtn',
    );
    await act(async () => {
      delQueueBtn.click();
      await Promise.resolve();
    });
    expect(onDelete).toHaveBeenCalledWith('q-1');

    // AgentConfirmationCard shows elevated risk, items, and resolves allowAlways
    const confCard = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'agent-confirmation-card',
      )[0],
      'confCard',
    );
    expect(confCard.getAttribute('data-risk')).toBe('elevated');
    expect(confCard.textContent).toContain('敏感操作');
    expect(confCard.textContent).toContain('src/components/ui/button.tsx');

    const allowAlwaysBtn = must(
      findElements(
        confCard,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '始终允许',
      )[0],
      'allowAlwaysBtn',
    );
    act(() => {
      allowAlwaysBtn.click();
    });
    expect(onResolve).toHaveBeenCalledWith('已设为始终允许', {
      kind: 'permission',
      reply: 'allow-once',
      decision: 'allowAlways',
    });

    // AgentPlanCard displays progress, steps, and opens task detail on click
    const planCard = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'agent-plan-card',
      )[0],
      'planCard',
    );
    expect(planCard.textContent).toContain('落地 UI Phase 2');
    expect(planCard.textContent).toContain('3 / 5 项');
    expect(planCard.textContent).toContain('搭建 Radix 原语');
    expect(planCard.textContent).toContain('集成 CommandPalette');
    const planSteps = findElements(
      planCard,
      (el) => el.getAttribute('data-slot') === 'agent-plan-step',
    );
    expect(planSteps.map((s) => s.getAttribute('data-step-status'))).toEqual([
      'completed',
      'running',
    ]);

    const planTriggerBtn = must(
      findElements(planCard, (el) => el.tagName === 'BUTTON')[0],
      'planTriggerBtn',
    );
    act(() => {
      planTriggerBtn.click();
    });
    expect(onSelectTask).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it('toggles CommandPalette via Ctrl+K/Cmd+K in desk rail, filters with cmdk keyboard navigation, and preserves local:btw vs skill:btw scoping', () => {
    const portalLayer = doc.createElement('div');
    portalLayer.className = 'tb-portal-layer';
    doc.body.appendChild(portalLayer);

    const coreCommands: readonly CliSlashCommand[] = [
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
        description: '查看实时 Token 用量',
        availability: 'available',
      },
    ];
    const skillBtw: CliSlashCommand = {
      id: 'skill:btw',
      name: 'btw',
      aliases: [],
      source: 'skill',
      description: '运行自定义技能 btw',
      availability: 'available',
    };
    const miniapps: readonly MiniApp[] = [
      {
        id: 'repo-xray',
        name: 'Repo X-Ray',
        purpose: '代码仓结构透视',
        category: 'tool',
        state: 'stopped',
      },
    ];

    const onExecSlash = vi.fn();
    const onPrefillSlash = vi.fn();
    const onOpenBoard = vi.fn();
    const onOpenHistory = vi.fn();
    const onChangeTheme = vi.fn();
    const onEnterMiniApp = vi.fn();

    const defaultCommands = mergeLocalSlashCommands(coreCommands, true);
    expect(defaultCommands.some((c) => c.id === LOCAL_BTW_COMMAND.id)).toBe(
      true,
    );

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <PaletteHarness
          portalLayer={portalLayer as unknown as HTMLElement}
          commands={defaultCommands}
          miniapps={miniapps}
          onExecSlash={onExecSlash}
          onPrefillSlash={onPrefillSlash}
          onOpenBoard={onOpenBoard}
          onOpenHistory={onOpenHistory}
          onChangeTheme={onChangeTheme}
          onEnterMiniApp={onEnterMiniApp}
        />,
      );
    });

    // Initially closed
    expect(
      findElements(portalLayer, (el) => el.getAttribute('role') === 'dialog'),
    ).toHaveLength(0);

    // Ctrl+K opens CommandPalette inside desk-safe portalLayer
    act(() => {
      win.dispatchWindowKeyDown('k', { ctrlKey: true });
    });
    const dialog = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'dialog',
      )[0],
      'commandDialog',
    );
    expect(dialog.getAttribute('data-portal-scoped')).toBe('true');
    expect(dialog.getAttribute('data-desk-rail')).toBe('true');
    expect(dialog.className).toContain('absolute');

    // Type "btw" into CommandInput -> cmdk filters to /btw (local:btw)
    const input = must(
      findElements(dialog, (el) => el.hasAttribute('cmdk-input'))[0],
      'cmdkInput',
    );
    act(() => {
      setInputValue(input, 'btw');
    });

    const visibleItems = findElements(dialog, (el) =>
      el.hasAttribute('cmdk-item'),
    );
    expect(visibleItems).toHaveLength(1);
    expect(visibleItems[0]?.getAttribute('data-command-id')).toBe('local:btw');

    // Press Enter on cmdk root -> prefills "/btw " without calling executeCommand
    const cmdkRoot = must(
      findElements(dialog, (el) => el.hasAttribute('cmdk-root'))[0],
      'cmdkRoot',
    );
    act(() => {
      cmdkRoot.keyDown('Enter');
    });
    expect(onPrefillSlash).toHaveBeenCalledWith('/btw ');
    expect(onExecSlash).not.toHaveBeenCalled();
    // Palette closes after selection
    expect(
      findElements(portalLayer, (el) => el.getAttribute('role') === 'dialog'),
    ).toHaveLength(0);

    // Re-open with Cmd+K, filter for dark theme ("夜梅") and select -> calls onChangeTheme('dark')
    act(() => {
      win.dispatchWindowKeyDown('k', { metaKey: true });
    });
    const dialog2 = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'dialog',
      )[0],
      'commandDialog2',
    );
    const input2 = must(
      findElements(dialog2, (el) => el.hasAttribute('cmdk-input'))[0],
      'cmdkInput2',
    );
    act(() => {
      setInputValue(input2, '夜梅');
    });
    const themeItem = must(
      findElements(
        dialog2,
        (el) => el.hasAttribute('cmdk-item') && el.textContent.includes('夜梅'),
      )[0],
      'themeItem',
    );
    act(() => {
      themeItem.click();
    });
    expect(onChangeTheme).toHaveBeenCalledWith('dark');

    // Now test PR #70 skill:btw preservation: catalog with user skill:btw must NOT hijack to local:btw
    onPrefillSlash.mockClear();
    onExecSlash.mockClear();
    const skillCommands = mergeLocalSlashCommands(
      [...coreCommands, skillBtw],
      true,
    );
    expect(skillCommands.some((c) => c.id === 'local:btw')).toBe(false);

    act(() => {
      root.render(
        <PaletteHarness
          portalLayer={portalLayer as unknown as HTMLElement}
          commands={skillCommands}
          miniapps={miniapps}
          onExecSlash={onExecSlash}
          onPrefillSlash={onPrefillSlash}
          onOpenBoard={onOpenBoard}
          onOpenHistory={onOpenHistory}
          onChangeTheme={onChangeTheme}
          onEnterMiniApp={onEnterMiniApp}
        />,
      );
    });
    act(() => {
      win.dispatchWindowKeyDown('k', { ctrlKey: true });
    });
    const dialog3 = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'dialog',
      )[0],
      'commandDialog3',
    );
    const input3 = must(
      findElements(dialog3, (el) => el.hasAttribute('cmdk-input'))[0],
      'cmdkInput3',
    );
    act(() => {
      setInputValue(input3, 'btw');
    });
    const skillBtwItem = must(
      findElements(
        dialog3,
        (el) => el.getAttribute('data-command-id') === 'skill:btw',
      )[0],
      'skillBtwItem',
    );
    act(() => {
      skillBtwItem.click();
    });
    expect(onPrefillSlash).not.toHaveBeenCalled();
    expect(onExecSlash).toHaveBeenCalledWith(skillBtw, '');

    act(() => {
      root.unmount();
    });
  });

  it('anchors parseAssistantReasoning to leading tags so inline backticks and fenced code blocks are never corrupted', () => {
    const inlineMention =
      '在解析模型输出时，可以用 `<think>` 或 `<thinking>` 包裹思考内容。';
    expect(parseAssistantReasoning(inlineMention, false)).toEqual({
      reasoning: null,
      reasoningStreaming: false,
      content: inlineMention,
    });

    const fencedCode = [
      '下面是一段示例代码：',
      '```ts',
      'const re = /<think>(.*?)<\\/think>/s;',
      'const sample = "<thinking>demo</thinking>";',
      '```',
    ].join('\n');
    expect(parseAssistantReasoning(fencedCode, false)).toEqual({
      reasoning: null,
      reasoningStreaming: false,
      content: fencedCode,
    });

    // Leading whitespace and case-insensitive leading tag still extract cleanly.
    expect(
      parseAssistantReasoning(
        '  \n<THINK>先检查配置</THINK>\n保留正文 `<think>` 示例',
        false,
      ),
    ).toEqual({
      reasoning: '先检查配置',
      reasoningStreaming: false,
      content: '保留正文 `<think>` 示例',
    });

    // Closing tag whitespace (`</think >`) matches Core parser & preserves 4-space code indentation.
    expect(
      parseAssistantReasoning(
        '<think>分析缩进</think  >\n\n    const indentedCode = 42;\n    return indentedCode;',
        false,
      ),
    ).toEqual({
      reasoning: '分析缩进',
      reasoningStreaming: false,
      content: '    const indentedCode = 42;\n    return indentedCode;',
    });

    // Completed message with an unclosed `<think>` tag falls back to visible content instead of hiding it.
    const unclosedFinal = '<think>未闭合的最终回复内容';
    expect(parseAssistantReasoning(unclosedFinal, false)).toEqual({
      reasoning: null,
      reasoningStreaming: false,
      content: unclosedFinal,
    });
  });

  it('opens Board History details once (no duplicate toggle query), keeps focus when exiting Task Detail, and does not re-open on normal remount', async () => {
    const onQueryHistory = vi.fn();
    const onConsumeOpenHistory = vi.fn();
    const taskItem: Task = {
      id: 'task-1',
      title: '演示任务',
      label: '进行中',
      state: 'running',
      updatedAt: '2026-01-01T00:00:00Z',
      artifacts: [],
    };
    const sampleBoard = { tasks: [taskItem], library: [], miniapps: [] };

    const root = createRoot(container as unknown as Element);
    // Start inside Task Detail view, then exit to History via openHistorySeq=1:
    // search input must win final focus over useViewFocusRestore.
    act(() => {
      root.render(
        <MotionRoot>
          <Board
            tab="tasks"
            show={() => {}}
            enter={() => {}}
            history={[]}
            board={sampleBoard}
            pendingCards={[]}
            selectedTaskId="task-1"
            onSelectTask={() => {}}
            onQueryHistory={onQueryHistory}
            openHistorySeq={0}
            onConsumeOpenHistory={onConsumeOpenHistory}
          />
        </MotionRoot>,
      );
    });
    await act(async () => {
      root.render(
        <MotionRoot>
          <Board
            tab="tasks"
            show={() => {}}
            enter={() => {}}
            history={[]}
            board={sampleBoard}
            pendingCards={[]}
            selectedTaskId={null}
            onSelectTask={() => {}}
            onQueryHistory={onQueryHistory}
            openHistorySeq={1}
            onConsumeOpenHistory={onConsumeOpenHistory}
          />
        </MotionRoot>,
      );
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
    const searchInput = must(
      findElements(
        historyAside,
        (el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'search',
      )[0],
      'historySearchInput',
    );
    expect(doc.activeElement).toBe(searchInput);
    expect(onQueryHistory).toHaveBeenCalledTimes(1);
    expect(onConsumeOpenHistory).toHaveBeenCalledWith(1);

    // Unmount (Board closed) and remount with consumed seq=0 (normal Tasks tab open):
    // History view must not automatically open.
    act(() => {
      root.unmount();
    });
    const root2 = createRoot(container as unknown as Element);
    await act(async () => {
      root2.render(
        <MotionRoot>
          <Board
            tab="tasks"
            show={() => {}}
            enter={() => {}}
            history={[]}
            board={sampleBoard}
            pendingCards={[]}
            selectedTaskId={null}
            onSelectTask={() => {}}
            onQueryHistory={onQueryHistory}
            openHistorySeq={0}
            onConsumeOpenHistory={onConsumeOpenHistory}
          />
        </MotionRoot>,
      );
      await Promise.resolve();
    });
    expect(
      findElements(
        container,
        (el) =>
          el.tagName === 'ASIDE' &&
          el.getAttribute('data-testid') === 'drawer-history-view',
      ),
    ).toHaveLength(0);

    act(() => {
      root2.unmount();
    });
  });

  it('guards ConfirmAlertDialog against rapid double-clicks and Escape while an async onConfirm Promise is pending (even without external busy prop)', async () => {
    const portalLayer = doc.createElement('div');
    doc.body.appendChild(portalLayer);

    let resolveConfirm: (() => void) | undefined;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve;
        }),
    );

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <AsyncConfirmHarness
          portalLayer={portalLayer as unknown as HTMLElement}
          onConfirm={onConfirm}
        />,
      );
    });

    const confirmBtn = must(
      findElements(
        portalLayer,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '确认执行',
      )[0],
      'asyncConfirmBtn',
    );

    // Rapid same-tick double click before React even commits internalBusy=true.
    act(() => {
      confirmBtn.click();
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.textContent.trim()).toBe('处理中…');

    // Escape must be blocked while async confirm is still pending.
    act(() => {
      doc.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
    });
    expect(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      ),
    ).toHaveLength(1);

    // Settle the async Promise -> unlocks buttons and allows Escape dismiss.
    await act(async () => {
      resolveConfirm?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(confirmBtn.disabled).toBe(false);
    expect(confirmBtn.textContent.trim()).toBe('确认执行');

    act(() => {
      doc.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
    });
    expect(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      ),
    ).toHaveLength(0);

    act(() => {
      root.unmount();
    });

    // Rejecting async onConfirm must surface inline error + call onError (never silently swallow).
    const onError = vi.fn();
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const failingConfirm = vi
      .fn()
      .mockRejectedValue(new Error('删除失败：权限不足'));
    const root2 = createRoot(container as unknown as Element);
    try {
      act(() => {
        root2.render(
          <AsyncConfirmHarness
            portalLayer={portalLayer as unknown as HTMLElement}
            onConfirm={failingConfirm}
            onError={onError}
          />,
        );
      });
      const failConfirmBtn = must(
        findElements(
          portalLayer,
          (el) =>
            el.tagName === 'BUTTON' && el.textContent.trim() === '确认执行',
        )[0],
        'failConfirmBtn',
      );
      await act(async () => {
        failConfirmBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      const errorAlert = must(
        findElements(
          portalLayer,
          (el) => el.getAttribute('role') === 'alert',
        )[0],
        'confirmErrorAlert',
      );
      expect(errorAlert.textContent).toContain('删除失败：权限不足');
      expect(failConfirmBtn.disabled).toBe(false);
    } finally {
      consoleErrorSpy.mockRestore();
      act(() => {
        root2.unmount();
      });
    }
  });

  it('keeps AgentPlanCard progress honest, preserves full target/path visibility in Confirmation & Tool cards, and includes scope/short-id in CliSecurityPanel dialogs', async () => {
    const portalLayer = doc.createElement('div');
    doc.body.appendChild(portalLayer);

    // 1. AgentPlanCard with completed childSessions but NO task.progress must NOT render a fake 100% progress bar.
    const noProgressTask: Task = {
      id: 'task-no-progress',
      title: '无显式进度任务',
      label: '仍在运行',
      state: 'running',
      updatedAt: '2026-01-01T00:00:00Z',
      artifacts: [],
      childSessions: [
        {
          sessionId: 'child-1',
          title: '子步骤一',
          state: 'completed',
          updatedAt: '2026-01-01T00:00:00Z',
          readOnly: true,
        },
      ],
    };
    const longTarget =
      'bash -lc "rm -rf /workspace/very/deeply/nested/build/output/directory/that/must/never/be/ellipsized"';
    const longPath =
      'packages/renderer/src/components/agent/very/long/nested/path/file-without-patch.tsx';

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <AgentPlanCard task={noProgressTask} onSelect={() => {}} />
            <AgentConfirmationCard
              card={{
                id: 'perm-long',
                kind: 'permission',
                state: 'pending',
                source: { kind: 'bunny' },
                requester: 'Worker',
                target: longTarget,
                action: '执行终端命令',
                items: [longPath],
                at: '2026-01-01T00:00:00Z',
              }}
              resolve={() => {}}
            />
            <AgentToolCard name={longPath} status="completed" wrapName />
          </PortalContainerProvider>
        </MotionRoot>,
      );
    });

    // No <progress> bar synthesized from child sessions; stable outer <div> + detail <button>.
    const planRoot = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'agent-plan-card',
      )[0],
      'planRoot',
    );
    expect(planRoot.tagName).toBe('DIV');
    expect(
      findElements(planRoot, (el) => el.tagName === 'PROGRESS'),
    ).toHaveLength(0);
    expect(planRoot.textContent).toContain('进行中');

    // Removing childSessions keeps the exact same outer DIV node (no focus loss).
    act(() => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <AgentPlanCard
              task={{ ...noProgressTask, childSessions: [] }}
              onSelect={() => {}}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
    });
    const planRootAfter = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'agent-plan-card',
      )[0],
      'planRootAfter',
    );
    expect(planRootAfter).toBe(planRoot);

    // Re-render Confirmation & Tool cards + CliSecurityPanel to verify full text & scope identifiers.
    const cliSecurity = {
      getPermissionMode: vi.fn().mockResolvedValue({
        mode: 'default',
        scope: 'global',
      }),
      listRules: vi.fn().mockResolvedValue({
        rules: [
          {
            id: 'rule-folder-1',
            effect: 'allow',
            source: 'user',
            editable: true,
            target: {
              kind: 'folder',
              toolName: 'edit',
              folderId: 'folder-abc123999',
            },
          },
        ],
        revision: 'r1',
      }),
      getSandbox: vi.fn().mockResolvedValue({
        platform: 'win32',
        enabled: true,
        supported: true,
        degraded: false,
        violations: [],
      }),
      changeRule: vi.fn().mockResolvedValue({
        rules: [],
        revision: 'r2',
      }),
    } as unknown as CliSecurityBridge;

    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <AgentConfirmationCard
              card={{
                id: 'perm-long',
                kind: 'permission',
                state: 'pending',
                source: { kind: 'bunny' },
                requester: 'Worker',
                target: longTarget,
                action: '执行终端命令',
                items: [longPath],
                at: '2026-01-01T00:00:00Z',
              }}
              resolve={() => {}}
            />
            <AgentToolCard name={longPath} status="completed" wrapName />
            <CliSecurityPanel
              cliSecurity={cliSecurity}
              visible
              authorizedFolders={[
                {
                  folder: {
                    kind: 'folder',
                    id: 'folder-abc123999',
                    name: 'project-docs',
                  },
                  access: 'read',
                  grantedAt: '2026-01-01T00:00:00Z',
                },
              ]}
              onUpdateFolderAccess={vi.fn().mockResolvedValue(true)}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const targetBox = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'agent-confirmation-target',
      )[0],
      'targetBox',
    );
    expect(targetBox.className).toContain('break-all');
    expect(targetBox.className).not.toContain('truncate');
    expect(targetBox.textContent).toBe(longTarget);

    const toolCard = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'agent-tool-card',
      )[0],
      'patchlessToolCard',
    );
    expect(toolCard.textContent).toContain(longPath);
    expect(
      findElements(
        toolCard,
        (el) =>
          el.className.includes('break-all') && el.textContent === longPath,
      ),
    ).toHaveLength(1);

    // Trigger rule delete dialog -> must show rule source AND folder scope with short ID.
    const ruleDeleteBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('删除'),
      )[0],
      'ruleDeleteBtn',
    );
    act(() => {
      ruleDeleteBtn.click();
    });
    const ruleDialog = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'ruleDialog',
    );
    expect(ruleDialog.textContent).toContain('用户规则');
    expect(ruleDialog.textContent).toContain('@project-docs (#abc123)');

    act(() => {
      doc.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
    });

    // Trigger folder upgrade dialog -> must include short folder ID (#abc123).
    const upgradeBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('升级为读写'),
      )[0],
      'upgradeBtn',
    );
    act(() => {
      upgradeBtn.click();
    });
    const upgradeDialog = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'upgradeDialog',
    );
    expect(upgradeDialog.textContent).toContain('@project-docs (#abc123)');

    act(() => {
      root.unmount();
    });
  });

  it('preserves unsent composer drafts on CommandPalette slash actions and switches inline MiniApp desk layout to expanded when opening Usage drawer', async () => {
    const setLayoutMode = vi.fn();
    const executeCommand = vi.fn().mockResolvedValue({
      status: 'open-panel',
      panel: 'usage',
    });
    const openMiniApp = vi.fn().mockResolvedValue(undefined);
    const snapshotState: ShellState = {
      mode: { kind: 'bunny' },
      bunny: {
        source: { kind: 'bunny' },
        segmentId: 'seg-1',
        messages: [],
        status: { state: 'idle', label: '就绪' },
      },
      board: {
        tasks: [],
        library: [],
        miniapps: [
          {
            id: 'repo-xray',
            name: 'Repo X-Ray',
            purpose: '代码仓透视',
            category: 'tool',
            state: 'running',
          },
        ],
      },
      details: {
        'repo-xray': {
          source: { kind: 'miniapp', appId: 'repo-xray' },
          sessionId: 'session-app-1',
          segmentId: 'seg-app-1',
          messages: [],
          status: { state: 'idle', label: '就绪' },
          draft: '',
          plugins: [],
        },
      },
      cards: [],
      notices: [],
      settings: {
        models: {
          roles: {
            bunny: { providerId: '', modelId: '' },
            planner: { providerId: '', modelId: '' },
            worker: { providerId: '', modelId: '' },
            detail: { inheritWorker: true },
          },
          providers: [],
        },
        preferences: {
          theme: 'light',
          keepInTray: false,
          history: { searchable: true, content: 'user-and-final' },
          telemetry: false,
        },
        files: {
          folders: [],
          confirmOriginalChanges: true,
          isolateRepositories: true,
        },
        connections: [],
      },
    };

    const bridge = {
      getSnapshot: vi
        .fn()
        .mockResolvedValue({ cursor: 0, state: snapshotState }),
      subscribe: vi.fn().mockReturnValue(() => {}),
      searchHistory: vi.fn().mockResolvedValue([]),
      openMiniApp,
      getMiniAppDetail: vi
        .fn()
        .mockResolvedValue(snapshotState.details['repo-xray']),
      listMiniApps: vi.fn().mockResolvedValue(snapshotState.board.miniapps),
      getSettings: vi.fn().mockResolvedValue(snapshotState.settings),
      updateSettings: vi.fn().mockResolvedValue(snapshotState.settings),
      cliChat: {
        listCommands: vi.fn().mockResolvedValue([
          {
            id: 'builtin:usage',
            name: 'usage',
            aliases: [],
            source: 'builtin',
            description: '查看用量统计',
            availability: 'available',
          },
        ]),
        executeCommand,
        getUsage: vi.fn().mockResolvedValue({
          scope: 'conversation',
          totals: {
            inputTokens: 100,
            outputTokens: 50,
            totalTokens: 150,
            costUsd: 0.01,
          },
          byModel: [],
        }),
      },
    } as unknown as BunnyBridge;

    win.tinyBunny = bridge;
    win.tinyBunnyShell = {
      setLayoutMode,
      resolveDroppedFiles: vi.fn().mockResolvedValue([]),
    };

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Type an unsent draft into Composer.
    const textarea = must(
      findElements(container, (el) => el.tagName === 'TEXTAREA')[0],
      'composerTextarea',
    );
    act(() => {
      setInputValue(textarea, '我写了一半的重要草稿');
    });
    expect(textarea.value).toBe('我写了一半的重要草稿');

    // 2. Open CommandPalette (Ctrl+K) and enter MiniApp Repo X-Ray -> layout switches to 'desk'.
    act(() => {
      win.dispatchWindowKeyDown('k', { ctrlKey: true });
    });
    const palette1 = must(
      findElements(container, (el) => el.getAttribute('role') === 'dialog')[0],
      'palette1',
    );
    const miniAppItem = must(
      findElements(
        palette1,
        (el) =>
          el.hasAttribute('cmdk-item') && el.textContent.includes('Repo X-Ray'),
      )[0],
      'miniAppItem',
    );
    await act(async () => {
      miniAppItem.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setLayoutMode).toHaveBeenLastCalledWith('desk');

    // Type a draft inside the MiniApp composer too.
    const appTextarea = must(
      findElements(container, (el) => el.tagName === 'TEXTAREA')[0],
      'appTextarea',
    );
    act(() => {
      setInputValue(appTextarea, '小程序里的未发送草稿');
    });

    // 3. Execute `/usage` from CommandPalette while inside inline MiniApp:
    //    - Must NOT clear the unsent draft!
    //    - Must switch layout mode from 'desk' to 'expanded' so WebContentsView does not cover the Usage drawer!
    act(() => {
      win.dispatchWindowKeyDown('k', { ctrlKey: true });
    });
    const palette2 = must(
      findElements(container, (el) => el.getAttribute('role') === 'dialog')[0],
      'palette2',
    );
    const usageSlashItem = must(
      findElements(
        palette2,
        (el) => el.getAttribute('data-command-id') === 'builtin:usage',
      )[0],
      'usageSlashItem',
    );
    await act(async () => {
      usageSlashItem.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(setLayoutMode).toHaveBeenLastCalledWith('expanded');
    const mainEl = must(
      findElements(container, (el) => el.tagName === 'MAIN')[0],
      'mainEl',
    );
    expect(mainEl.className).toContain('expanded');
    expect(mainEl.className).not.toContain('desk');
    expect(appTextarea.value).toBe('小程序里的未发送草稿');

    // 4. Prefilling `/btw` from CommandPalette when an unsent draft exists must ask before replacing!
    act(() => {
      win.dispatchWindowKeyDown('k', { ctrlKey: true });
    });
    const palette3 = must(
      findElements(container, (el) => el.getAttribute('role') === 'dialog')[0],
      'palette3',
    );
    const btwItem = must(
      findElements(
        palette3,
        (el) => el.getAttribute('data-command-id') === 'local:btw',
      )[0],
      'btwItem',
    );
    act(() => {
      btwItem.click();
    });
    const replaceDialog = must(
      findElements(
        container,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'replaceDialog',
    );
    expect(replaceDialog.textContent).toContain('替换当前未发送草稿？');
    expect(replaceDialog.textContent).toContain('小程序里的未发送草稿');
    // Cancelling keeps the unsent draft untouched!
    const keepDraftBtn = must(
      findElements(
        replaceDialog,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.trim() === '保留原草稿',
      )[0],
      'keepDraftBtn',
    );
    act(() => {
      keepDraftBtn.click();
    });
    expect(appTextarea.value).toBe('小程序里的未发送草稿');

    // 5. Switching theme from CommandPalette must send ONLY writable `theme` and `keepInTray`
    //    (never read-only `telemetry` or `history` which Core rejects with 400 FORBIDDEN_SETTING_OVERRIDE).
    act(() => {
      win.dispatchWindowKeyDown('k', { ctrlKey: true });
    });
    const palette4 = must(
      findElements(container, (el) => el.getAttribute('role') === 'dialog')[0],
      'palette4',
    );
    const darkThemeItem = must(
      findElements(
        palette4,
        (el) =>
          el.hasAttribute('cmdk-item') &&
          el.textContent.includes('切换主题：夜梅'),
      )[0],
      'darkThemeItem',
    );
    await act(async () => {
      darkThemeItem.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const updateSettingsMock = bridge.updateSettings as ReturnType<
      typeof vi.fn
    >;
    expect(updateSettingsMock).toHaveBeenCalledTimes(1);
    const sentChange = updateSettingsMock.mock.calls[0]?.[0] as {
      kind: string;
      preferences: Record<string, unknown>;
    };
    expect(sentChange).toEqual({
      kind: 'preferences',
      preferences: { theme: 'dark', keepInTray: false },
    });
    expect(Object.keys(sentChange.preferences).sort()).toEqual([
      'keepInTray',
      'theme',
    ]);

    // 6. Re-open Usage drawer (confirming 'expanded'), then launch MiniApp from CommandPalette:
    //    must close Usage drawer and genuinely transition 'expanded' -> 'desk'.
    act(() => {
      win.dispatchWindowKeyDown('k', { ctrlKey: true });
    });
    const paletteUsage = must(
      findElements(container, (el) => el.getAttribute('role') === 'dialog')[0],
      'paletteUsage',
    );
    const usageNavItem = must(
      findElements(
        paletteUsage,
        (el) =>
          el.hasAttribute('cmdk-item') && el.textContent.includes('用量统计'),
      )[0],
      'usageNavItem',
    );
    await act(async () => {
      usageNavItem.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setLayoutMode).toHaveBeenLastCalledWith('expanded');

    act(() => {
      win.dispatchWindowKeyDown('k', { ctrlKey: true });
    });
    const palette5 = must(
      findElements(container, (el) => el.getAttribute('role') === 'dialog')[0],
      'palette5',
    );
    const miniAppItem2 = must(
      findElements(
        palette5,
        (el) =>
          el.hasAttribute('cmdk-item') && el.textContent.includes('Repo X-Ray'),
      )[0],
      'miniAppItem2',
    );
    await act(async () => {
      miniAppItem2.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setLayoutMode).toHaveBeenLastCalledWith('desk');

    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      root.unmount();
    });
    delete win.tinyBunny;
    delete win.tinyBunnyShell;
  });

  it('provides accessible labels, error linkage, and keyboard-scrollable regions in AgentConfirmationCard and AgentToolCard', async () => {
    const resolveCard = vi.fn();
    const permissionCard: InlineCard = {
      id: 'perm-scroll-1',
      kind: 'permission',
      state: 'pending',
      at: '10:00',
      source: { kind: 'worker', taskId: 'task-1' },
      requester: 'Shell',
      action: '执行命令',
      target: 'npm run build --filter @tiny-bunny/renderer '.repeat(8),
      items: ['packages/renderer/src/a.ts', 'packages/renderer/src/b.ts'],
      reason: '需要构建渲染层产物',
    };
    const questionCard: InlineCard = {
      id: 'q-a11y-1',
      kind: 'question',
      state: 'pending',
      at: '10:01',
      source: { kind: 'worker', taskId: 'task-1' },
      requester: '助手',
      action: '补充信息',
      target: '确认参数',
      questions: [
        {
          id: 'branch',
          kind: 'text',
          prompt: '目标分支名',
          placeholder: 'main',
          required: true,
        },
        {
          id: 'checks',
          kind: 'multiple',
          prompt: '需要执行的检查',
          required: true,
          options: [
            { id: 'lint', label: 'Lint' },
            { id: 'test', label: 'Test' },
          ],
        },
      ],
    };

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <MotionRoot>
          <AgentConfirmationCard card={permissionCard} resolve={resolveCard} />
          <AgentConfirmationCard card={questionCard} resolve={resolveCard} />
          <AgentToolCard
            name="read_file"
            status="running"
            defaultOpen
            input={'{"path":"packages/renderer/src/App.tsx"}'}
            output={'line 1\nline 2\nline 3'}
          />
          <AgentPlanCard
            title="构建检查"
            state="running"
            defaultStepsOpen
            steps={[
              { id: 's1', title: '运行单测', status: 'running' },
              { id: 's2', title: '取消旧任务', status: 'cancelling' },
            ]}
          />
        </MotionRoot>,
      );
    });

    // 1. AgentConfirmationCard scrollable target & items
    const targetRegion = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'agent-confirmation-target',
      )[0],
      'targetRegion',
    );
    expect(targetRegion.getAttribute('tabindex')).toBe('0');
    expect(targetRegion.getAttribute('role')).toBe('region');
    expect(targetRegion.getAttribute('aria-label')).toBeTruthy();

    const itemsRegion = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'agent-confirmation-items',
      )[0],
      'itemsRegion',
    );
    expect(itemsRegion.tagName).toBe('UL');
    expect(itemsRegion.getAttribute('tabindex')).toBe('0');
    expect(itemsRegion.getAttribute('role')).toBeNull();
    expect(itemsRegion.getAttribute('aria-label')).toBeTruthy();

    // 2. AgentConfirmationCard text input aria-labelledby -> legend
    const textInput = must(
      findElements(
        container,
        (el) => el.tagName === 'INPUT' && el.getAttribute('name') === 'branch',
      )[0],
      'textInput',
    );
    const labelledById = textInput.getAttribute('aria-labelledby');
    expect(labelledById).toBeTruthy();
    const legend = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'LEGEND' && el.getAttribute('id') === labelledById,
      )[0],
      'legend',
    );
    expect(legend.textContent).toContain('目标分支名');

    // 3. Submitting with empty required multi-select links fieldset -> alert and moves focus
    const form = must(
      findElements(container, (el) => el.tagName === 'FORM')[0],
      'questionForm',
    );
    const OriginalFormData = globalThis.FormData;
    class FakeFormData {
      private entries = new Map<string, string[]>();
      constructor(formEl?: unknown) {
        if (formEl && typeof formEl === 'object' && 'childNodes' in formEl) {
          for (const input of findElements(
            formEl as Phase2Element,
            (el) => el.tagName === 'INPUT',
          )) {
            const name = input.getAttribute('name');
            if (!name) continue;
            const type = input.getAttribute('type');
            if ((type === 'checkbox' || type === 'radio') && !input.checked)
              continue;
            const existing = this.entries.get(name) ?? [];
            existing.push(input.value);
            this.entries.set(name, existing);
          }
        }
      }
      has(name: string): boolean {
        return this.entries.has(name);
      }
      get(name: string): string | null {
        return this.entries.get(name)?.[0] ?? null;
      }
      getAll(name: string): string[] {
        return this.entries.get(name) ?? [];
      }
    }
    globalThis.FormData = FakeFormData as unknown as typeof FormData;
    try {
      act(() => {
        form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
    } finally {
      globalThis.FormData = OriginalFormData;
    }
    const alertEl = must(
      findElements(container, (el) => el.getAttribute('role') === 'alert')[0],
      'validationAlert',
    );
    const alertId = alertEl.getAttribute('id');
    expect(alertId).toBeTruthy();
    expect(alertEl.textContent).toContain('需要执行的检查');

    const invalidFieldset = must(
      findElements(
        form,
        (el) =>
          el.tagName === 'FIELDSET' &&
          el.getAttribute('aria-invalid') === 'true',
      )[0],
      'invalidFieldset',
    );
    expect(invalidFieldset.getAttribute('aria-describedby')).toBe(alertId);
    expect(doc.activeElement).toBe(invalidFieldset);

    // 4. AgentToolCard scrollable input/output <pre> regions
    const preRegions = findElements(container, (el) => el.tagName === 'PRE');
    expect(preRegions).toHaveLength(2);
    for (const pre of preRegions) {
      expect(pre.getAttribute('tabindex')).toBe('0');
      expect(pre.getAttribute('role')).toBe('region');
      expect(pre.getAttribute('aria-label')).toBeTruthy();
    }

    // 5. AgentToolCard & AgentPlanCard spinners are gated with motion-safe:animate-spin
    const spinnerSvgs = findElements(container, (el) => {
      const cls = el.getAttribute('class') ?? '';
      return cls.includes('animate-spin');
    });
    expect(spinnerSvgs.length).toBeGreaterThanOrEqual(3);
    for (const svg of spinnerSvgs) {
      const classes = (svg.getAttribute('class') ?? '').split(/\s+/);
      expect(classes).toContain('motion-safe:animate-spin');
      expect(classes).not.toContain('animate-spin');
    }

    // 6. style.css has prefers-reduced-motion: reduce rule disabling .animate-spin
    const testDir = dirname(fileURLToPath(import.meta.url));
    const styleCss = readFileSync(resolve(testDir, '../style.css'), 'utf8');
    expect(styleCss).toMatch(
      /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{[\s\S]*?\.animate-spin\s*\{[\s\S]*?animation:\s*none/,
    );

    act(() => {
      root.unmount();
    });
  });

  it('restores keyboard focus in AgentQueueBar on Escape, Cancel, Save, and Delete and marks action icons aria-hidden', async () => {
    const initialQueue: QueuedMessage[] = [
      {
        id: 'q-1',
        text: '第一条排队消息',
        enqueuedAt: '10:00',
        attachments: [],
        folders: [],
      },
      {
        id: 'q-2',
        text: '第二条排队消息',
        enqueuedAt: '10:01',
        attachments: [],
        folders: [],
      },
    ];

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(<QueueFocusHarness initialQueue={initialQueue} />);
    });

    const toggleBtn = must(
      findElements(
        container,
        (el) =>
          el.getAttribute('class')?.includes('queue-strip-toggle') ?? false,
      )[0],
      'queueToggleBtn',
    );
    act(() => {
      toggleBtn.click();
    });

    // Decorative icons inside queue-actions must have aria-hidden="true"
    const actionIcons = findElements(
      container,
      (el) =>
        el.tagName === 'SVG' &&
        el.parentElement?.parentElement
          ?.getAttribute('class')
          ?.includes('queue-actions') === true,
    );
    expect(actionIcons.length).toBeGreaterThanOrEqual(4);
    for (const icon of actionIcons) {
      expect(icon.getAttribute('aria-hidden')).toBe('true');
    }

    // 1. Enter edit mode on first item, press Escape -> focus returns to its Edit button
    const getEditButtons = () =>
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.getAttribute('aria-label') === '编辑排队消息',
      );
    act(() => {
      getEditButtons()[0]?.click();
    });
    const editTextarea = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'TEXTAREA' &&
          el.getAttribute('aria-label') === '编辑排队消息',
      )[0],
      'editTextarea',
    );
    expect(doc.activeElement?.getAttribute('aria-label')).toBe('编辑排队消息');
    expect(doc.activeElement === editTextarea).toBe(true);
    act(() => {
      editTextarea.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
    });
    expect(doc.activeElement?.getAttribute('aria-label')).toBe('编辑排队消息');
    expect(doc.activeElement === getEditButtons()[0]).toBe(true);

    // 2. Enter edit mode, click Cancel -> focus returns to its Edit button
    act(() => {
      getEditButtons()[0]?.click();
    });
    const cancelBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '取消',
      )[0],
      'cancelBtn',
    );
    act(() => {
      cancelBtn.click();
    });
    expect(doc.activeElement?.getAttribute('aria-label')).toBe('编辑排队消息');
    expect(doc.activeElement === getEditButtons()[0]).toBe(true);

    // 3. Enter edit mode, click Save -> focus returns to its Edit button
    act(() => {
      getEditButtons()[0]?.click();
    });
    const saveBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '保存',
      )[0],
      'saveBtn',
    );
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(doc.activeElement?.getAttribute('aria-label')).toBe('编辑排队消息');
    expect(doc.activeElement === getEditButtons()[0]).toBe(true);

    // 4. Delete first item -> focus moves to remaining item's delete button (never body or exiting node)
    const getDeleteButtons = () =>
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          el.getAttribute('aria-label') === '删除排队消息',
      );
    const firstDeleteBtn = must(getDeleteButtons()[0], 'firstDeleteBtn');
    const secondDeleteBtn = must(getDeleteButtons()[1], 'secondDeleteBtn');
    await act(async () => {
      firstDeleteBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect({
      tag: doc.activeElement?.tagName,
      slot: doc.activeElement?.getAttribute('data-slot'),
      label: doc.activeElement?.getAttribute('aria-label'),
      secondConnected: secondDeleteBtn.isConnected,
      secondDisabled: secondDeleteBtn.disabled,
    }).toEqual({
      tag: 'BUTTON',
      slot: 'button',
      label: '删除排队消息',
      secondConnected: true,
      secondDisabled: false,
    });
    expect(doc.activeElement === secondDeleteBtn).toBe(true);

    // 5. Delete last item -> queue empties, focus moves to fallback composer textarea (never body)
    const fallbackTextarea = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'TEXTAREA' &&
          el.getAttribute('aria-label') === '输入消息',
      )[0],
      'fallbackTextarea',
    );
    await act(async () => {
      secondDeleteBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(doc.activeElement?.getAttribute('aria-label')).toBe('输入消息');
    expect(doc.activeElement === fallbackTextarea).toBe(true);

    act(() => {
      root.unmount();
    });
  });

  it('exposes active theme via aria-current="true" and .sr-only text in CommandPalette without aria-checked', () => {
    const portalLayer = doc.createElement('div');
    doc.body.appendChild(portalLayer);
    const root = createRoot(container as unknown as Element);

    act(() => {
      root.render(
        <MotionRoot>
          <CommandPalette
            open
            onOpenChange={() => {}}
            slashCommands={[]}
            miniapps={[]}
            container={portalLayer as unknown as HTMLElement}
            activeTheme="dark"
            onChangeTheme={() => {}}
            onNavigateChat={() => {}}
            onOpenBoard={() => {}}
            onOpenSettings={() => {}}
            onOpenHistory={() => {}}
            onOpenUsage={() => {}}
            onEnterMiniApp={() => {}}
          />
        </MotionRoot>,
      );
    });

    const themeItems = findElements(
      portalLayer,
      (el) =>
        el.hasAttribute('cmdk-item') && el.textContent.includes('切换主题：'),
    );
    expect(themeItems).toHaveLength(3);

    const darkItem = must(
      themeItems.find((el) => el.textContent.includes('切换主题：夜梅')),
      'darkItem',
    );
    const lightItem = must(
      themeItems.find((el) => el.textContent.includes('切换主题：暖白')),
      'lightItem',
    );

    expect(darkItem.getAttribute('aria-current')).toBe('true');
    expect(darkItem.getAttribute('aria-checked')).toBeNull();
    const srOnly = must(
      findElements(darkItem, (el) =>
        (el.getAttribute('class') ?? '').split(/\s+/).includes('sr-only'),
      )[0],
      'srOnlyThemeStatus',
    );
    expect(srOnly.textContent).toBe('当前主题');

    expect(lightItem.getAttribute('aria-current')).toBeNull();
    expect(lightItem.getAttribute('aria-checked')).toBeNull();

    act(() => {
      root.unmount();
    });
    portalLayer.parentNode?.removeChild(portalLayer);
  });
});

function QueueFocusHarness({
  initialQueue,
}: {
  readonly initialQueue: readonly QueuedMessage[];
}) {
  const [items, setItems] = useState<QueuedMessage[]>([...initialQueue]);
  const fallbackRef = useRef<HTMLTextAreaElement>(null);
  return (
    <MotionRoot>
      <AgentQueueBar
        queue={items}
        onEditQueued={async (id, text) => {
          setItems((prev) =>
            prev.map((entry) => (entry.id === id ? { ...entry, text } : entry)),
          );
          return true;
        }}
        onReorderQueued={async () => {}}
        onDeleteQueued={async (id) => {
          setItems((prev) => prev.filter((entry) => entry.id !== id));
        }}
        fallbackFocusRef={fallbackRef}
      />
      <textarea ref={fallbackRef} aria-label="输入消息" />
    </MotionRoot>
  );
}
