import type {
  BunnyBridge,
  CoreEvent,
  ExternalWorkerProbePublic,
  ShellState,
  SwarmDecisionRecord,
  SwarmMemberRecord,
  SwarmMessage,
  SwarmSnapshot,
  SwarmSummary,
  Task,
  WorkerConcurrencyConfig,
  WorkerOccupancySnapshot,
  WorkerProfilesResponse,
} from '@tiny-bunny/shared-contract';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPlanCard } from '../components/agent/AgentPlanCard';
import { SwarmPanel } from '../components/SwarmPanel';
import { SwarmStrip } from '../components/SwarmStrip';
import { PortalContainerProvider } from '../components/ui';
import { WorkersConfigPanel } from '../components/WorkersConfigPanel';
import { MotionRoot } from '../lib/motion';
import { App } from '../main';
import { TASK_STATE_LABELS } from '../Panels';
import { applyCoreEvent } from '../streaming-events';

class TestNode {
  static readonly ELEMENT_NODE = 1;
  static readonly TEXT_NODE = 3;
  static readonly COMMENT_NODE = 8;
  static readonly DOCUMENT_NODE = 9;
  static readonly DOCUMENT_FRAGMENT_NODE = 11;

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
    return this.parentNode instanceof TestElement ? this.parentNode : null;
  }
  get children(): TestElement[] {
    return this.childNodes.filter(
      (child): child is TestElement => child instanceof TestElement,
    );
  }
  get firstElementChild(): TestElement | null {
    return this.children[0] ?? null;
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
  get previousSibling(): TestNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get nextElementSibling(): TestElement | null {
    let cur = this.nextSibling;
    while (cur) {
      if (cur instanceof TestElement) return cur;
      cur = cur.nextSibling;
    }
    return null;
  }
  get previousElementSibling(): TestElement | null {
    let cur = this.previousSibling;
    while (cur) {
      if (cur instanceof TestElement) return cur;
      cur = cur.previousSibling;
    }
    return null;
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
  getRootNode(): TestNode {
    let cur: TestNode = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur;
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
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    button?: number;
    target?: unknown;
    currentTarget?: unknown;
  }): boolean {
    let stopped = false;
    const path: unknown[] = [];
    let walk: TestNode | null = this;
    while (walk) {
      path.push(walk);
      walk = walk.parentNode;
    }
    if (this.ownerDocument?.defaultView) {
      path.push(this.ownerDocument.defaultView);
    }
    const evt = {
      ...event,
      type: event.type,
      bubbles: Boolean(event.bubbles),
      cancelable: Boolean(event.cancelable),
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
    let node: TestNode | null = this;
    while (node && !stopped) {
      const set = node.listeners.get(evt.type);
      if (set) {
        evt.currentTarget = node;
        for (const fn of [...set]) fn(evt);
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
        for (const fn of [...winListeners]) fn(evt);
      }
    }
    return !evt.defaultPrevented;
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
  remove(): void {
    this.parentNode?.removeChild(this);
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

function matchesSingle(el: TestElement, raw: string): boolean {
  const sel = raw.trim();
  if (!sel) return false;
  if (sel === '*') return true;
  const notMatch = /^([^:]*):not\(([^)]+)\)$/u.exec(sel);
  if (notMatch) {
    const base = notMatch[1]?.trim() ?? '';
    const inner = notMatch[2]?.trim() ?? '';
    if (base && !matchesSingle(el, base)) return false;
    return !matchesSingle(el, inner);
  }
  if (sel === ':disabled') return el.disabled || el.hasAttribute('disabled');
  let rest = sel;
  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/u.exec(rest);
  if (tagMatch?.[1]) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rest = rest.slice(tagMatch[1].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith('.')) {
      const m = /^\.([a-zA-Z0-9_-]+)/u.exec(rest);
      if (!m?.[1]) return false;
      if (!el.className.split(/\s+/u).includes(m[1])) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest.startsWith('#')) {
      const m = /^#([a-zA-Z0-9_-]+)/u.exec(rest);
      if (!m?.[1] || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest.startsWith('[')) {
      const m = /^\[([a-zA-Z0-9_:-]+)(?:="([^"]*)")?\]/u.exec(rest);
      if (!m?.[1]) return false;
      if (m[2] === undefined) {
        if (!el.hasAttribute(m[1])) return false;
      } else if (el.getAttribute(m[1]) !== m[2]) {
        return false;
      }
      rest = rest.slice(m[0].length);
      continue;
    }
    return false;
  }
  return true;
}

function matchesSelector(el: TestElement, selector: string): boolean {
  return selector
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((part) => {
      const childParts = part.split('>').map((s) => s.trim());
      if (childParts.length === 2) {
        return (
          matchesSingle(el, childParts[1] ?? '') &&
          Boolean(
            el.parentElement &&
              matchesSingle(el.parentElement, childParts[0] ?? ''),
          )
        );
      }
      return matchesSingle(el, part);
    });
}

class TestElement extends TestNode {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, string> & {
    setProperty: (p: string, v: string) => void;
    getPropertyValue: (p: string) => string;
    removeProperty: (p: string) => void;
  };
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  open = false;
  type = '';
  name = '';
  offsetHeight = 40;
  offsetWidth = 320;
  clientHeight = 400;
  scrollHeight = 800;
  scrollTop = 0;

  override get firstElementChild(): TestElement | null {
    return this.children[0] ?? null;
  }
  override get nextElementSibling(): TestElement | null {
    return super.nextElementSibling;
  }

  constructor(
    tagName: string,
    doc: TestDocument,
    ns = 'http://www.w3.org/1999/xhtml',
  ) {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
    const store: Record<string, string> = {};
    this.style = Object.assign(store, {
      setProperty(p: string, v: string) {
        store[p] = v;
      },
      getPropertyValue(p: string) {
        return store[p] ?? '';
      },
      removeProperty(p: string) {
        delete store[p];
      },
    });
  }
  get localName(): string {
    return this.tagName.toLowerCase();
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
    return ['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'A'].includes(this.tagName)
      ? 0
      : -1;
  }
  set tabIndex(v: number) {
    this.attributes.set('tabindex', String(v));
  }
  get options(): TestElement[] {
    return findElements(this, (el) => el.tagName === 'OPTION');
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
  closest(selector: string): TestElement | null {
    let cur: TestElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(selector: string): TestElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): TestElement[] {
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
  hasPointerCapture(): boolean {
    return false;
  }
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  click(): void {
    if (this.disabled) return;
    this.focus();
    this.dispatchEvent({
      type: 'pointerdown',
      bubbles: true,
      button: 0,
      ctrlKey: false,
    });
    this.dispatchEvent({
      type: 'mousedown',
      bubbles: true,
      button: 0,
      ctrlKey: false,
    });
    this.dispatchEvent({
      type: 'click',
      bubbles: true,
      button: 0,
      ctrlKey: false,
    });
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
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
  scrollIntoView(): void {}
  insertAdjacentElement(
    position: 'beforebegin' | 'afterbegin' | 'beforeend' | 'afterend',
    element: TestElement,
  ): TestElement | null {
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
    return findElements(this.documentElement, (el) => el.id === id)[0] ?? null;
  }
  querySelector(selector: string): TestElement | null {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string): TestElement[] {
    return this.documentElement.querySelectorAll(selector);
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
  createDocumentFragment(): TestNode {
    return new TestNode(11, '#document-fragment', this);
  }
  createTreeWalker(
    root: TestNode,
    _whatToShow: number,
    filter?: { acceptNode?: (node: TestElement) => number },
  ) {
    const elements = findElements(root, () => true);
    let idx = -1;
    let current: TestElement | null = null;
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

function setInputValue(input: TestElement, nextValue: string): void {
  input.value = nextValue;
  input.setAttribute('value', nextValue);
  input.dispatchEvent({ type: 'input', bubbles: true, target: input });
  input.dispatchEvent({ type: 'change', bubbles: true, target: input });
}

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function createDeferred<T>() {
  let resolveFn: ((value: T) => void) | undefined;
  let rejectFn: ((reason?: unknown) => void) | undefined;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return {
    promise,
    resolve(value: T) {
      resolveFn?.(value);
    },
    reject(reason?: unknown) {
      rejectFn?.(reason);
    },
  };
}

function makeSampleMember(
  overrides: Partial<SwarmMemberRecord> = {},
): SwarmMemberRecord {
  return {
    id: 'mem-worker-1',
    swarmId: 'sw-alpha',
    name: 'worker-1',
    role: 'worker',
    brief: 'Implement M-S3 UI',
    profileId: 'gemini-acp-pro',
    resolvedModel: 'acp:gemini:gemini-2.5-pro',
    backendKind: 'external-acp',
    access: 'read-write',
    workspaceKind: 'share',
    branch:
      'swarm/sw-alpha/worker-1-very-long-branch-suffix-verify-no-truncation',
    worktreePath:
      'H:\\Worktrees\\swarm-alpha\\nested\\worker-1-complete-tail-segment-visible',
    workspaceLifecycle: 'active',
    state: 'pending',
    stopReason: null,
    generation: 1,
    queuePosition: 2,
    blockedBy: ['adapter:acp:gemini', 'provider:gemini:local-cli-session'],
    createdAt: '2026-04-12T10:00:00.000Z',
    updatedAt: '2026-04-12T10:01:00.000Z',
    ...overrides,
  };
}

function makeSampleDecision(
  overrides: Partial<SwarmDecisionRecord> = {},
): SwarmDecisionRecord {
  return {
    id: 'dec-1',
    swarmId: 'sw-alpha',
    memberId: 'mem-worker-1',
    memberName: 'worker-1',
    swarmMeta: {
      swarmId: 'sw-alpha',
      memberId: 'mem-worker-1',
      memberName: 'worker-1',
    },
    requestId: 'req-1',
    toolName: 'bash',
    action: '执行测试命令',
    target:
      'pnpm --filter @tiny-bunny/renderer test -- --reporter=verbose packages/renderer/src/__tests__/swarm-ui-tail-visible.test.tsx',
    reason: '需要验证前端组件无回归',
    items: [
      'packages/renderer/src/components/SwarmPanel.tsx#full-tail-check',
      'packages/renderer/src/components/WorkersConfigPanel.tsx#full-tail-check',
    ],
    state: 'pending',
    createdAt: '2026-04-12T10:02:00.000Z',
    updatedAt: '2026-04-12T10:02:00.000Z',
    ...overrides,
  };
}

function makeSampleMessage(
  overrides: Partial<SwarmMessage> = {},
): SwarmMessage {
  return {
    id: 'msg-1',
    swarmId: 'sw-alpha',
    seq: 1,
    author: 'coordinator',
    authorMemberId: 'mem-coord',
    authorType: 'member',
    kind: 'post',
    mentions: ['worker-1'],
    body: '@worker-1 请优先检查 **SwarmDecisionInbox** 目标展示。',
    createdAt: '2026-04-12T10:01:30.000Z',
    ...overrides,
  };
}

function makeSampleSummary(
  overrides: Partial<SwarmSummary> = {},
): SwarmSummary {
  const member = makeSampleMember();
  return {
    id: 'sw-alpha',
    mode: 'team',
    title: 'M-S3 集成蜂群',
    goal: '完成 Swarm v2 与 8 维并发面板集成',
    status: 'active',
    coordinatorMemberId: 'mem-coord',
    sourceConversationId: 'bunny',
    rootWorkspacePath: 'H:\\Code\\tiny-bunny',
    createdAt: '2026-04-12T10:00:00.000Z',
    updatedAt: '2026-04-12T10:02:00.000Z',
    memberCounts: {
      total: 2,
      pending: 1,
      working: 1,
      waiting: 0,
      stopped: 0,
      killed: 0,
    },
    pendingDecisions: 1,
    lastSeq: 1,
    members: [member],
    ...overrides,
  };
}

function makeSampleSnapshot(
  overrides: Partial<SwarmSnapshot> = {},
): SwarmSnapshot {
  const summary = makeSampleSummary();
  return {
    swarm: summary,
    members: [makeSampleMember()],
    messages: [makeSampleMessage()],
    decisions: [makeSampleDecision()],
    memberCounts: summary.memberCounts,
    pendingDecisions: summary.pendingDecisions,
    lastSeq: summary.lastSeq,
    ...overrides,
  };
}

function makeSampleProfilesResponse(): WorkerProfilesResponse {
  return {
    routingPolicy: {
      mode: 'profiles-only',
      autoFallback: false,
      allowCostTierUpgradeOnFallback: false,
    },
    profiles: [
      {
        id: 'builtin:worker',
        name: 'Worker (内置)',
        enabled: true,
        builtinDefault: true,
        roleHint: 'worker',
        costTier: 'medium',
        target: {
          kind: 'builtin',
          providerId: 'minimax',
          modelId: 'MiniMax-M2.5',
        },
      },
      {
        id: 'gemini-acp-pro',
        name: 'Gemini ACP 专员',
        enabled: true,
        roleHint: 'verifier',
        costTier: 'high',
        target: {
          kind: 'external',
          backendId: 'acp:gemini',
          authMode: 'local-cli-session',
          model: { modelId: 'gemini-2.5-pro' },
          access: 'read',
          sandboxMode: 'read-only',
          approvalPolicy: 'host-interactive',
        },
      },
    ],
    customProfiles: [
      {
        id: 'gemini-acp-pro',
        name: 'Gemini ACP 专员',
        enabled: true,
        roleHint: 'verifier',
        costTier: 'high',
        target: {
          kind: 'external',
          backendId: 'acp:gemini',
          authMode: 'local-cli-session',
          model: { modelId: 'gemini-2.5-pro' },
          access: 'read',
          sandboxMode: 'read-only',
          approvalPolicy: 'host-interactive',
        },
      },
    ],
  };
}

function makeSampleOccupancy(): WorkerOccupancySnapshot {
  return {
    updatedAt: '2026-04-12T10:02:00.000Z',
    globalActive: 2,
    globalMirroredActive: 1,
    globalLimit: 4,
    queuedCount: 1,
    waitingCount: 1,
    buckets: [
      {
        bucketKey: 'global',
        dimension: 'global',
        limit: 4,
        active: 2,
        mirroredActive: 1,
        queued: 1,
      },
      {
        bucketKey: 'backend:external-acp',
        dimension: 'backend',
        limit: 2,
        active: 2,
        mirroredActive: 0,
        queued: 1,
      },
      {
        bucketKey: 'adapter:acp:gemini',
        dimension: 'adapter',
        limit: 2,
        active: 2,
        mirroredActive: 0,
        queued: 1,
        cooldownUntil: '2026-04-12T10:03:00.000Z',
      },
      {
        bucketKey: 'provider:gemini:local-cli-session',
        dimension: 'provider',
        limit: 2,
        active: 1,
        mirroredActive: 0,
        queued: 0,
      },
      {
        bucketKey: 'model:gemini/gemini-2.5-pro',
        dimension: 'model',
        limit: 2,
        active: 1,
        mirroredActive: 0,
        queued: 0,
      },
      {
        bucketKey: 'profile:gemini-acp-pro',
        dimension: 'profile',
        limit: 2,
        active: 1,
        mirroredActive: 0,
        queued: 0,
      },
      {
        bucketKey: 'external-pool',
        dimension: 'external-pool',
        limit: 4,
        active: 2,
        mirroredActive: 0,
        queued: 0,
      },
      {
        bucketKey: 'workspace:h:\\code\\tiny-bunny',
        dimension: 'workspace',
        limit: 1,
        active: 1,
        mirroredActive: 0,
        queued: 0,
      },
    ],
  };
}

function makeSampleConcurrency(): WorkerConcurrencyConfig {
  return {
    globalMaxConcurrent: 4,
    backendLimits: { builtin: 4, 'external-acp': 2 },
    adapterLimits: { 'acp:gemini': 2 },
    providerAuthLimits: { '*:local-cli-session': 2 },
    modelLimits: {},
    profileLimits: {},
    externalPoolMaxProcesses: 4,
    externalPoolIdleTtlMs: 300_000,
  };
}

function makeSampleAdapters(): readonly ExternalWorkerProbePublic[] {
  return [
    {
      backendId: 'acp:gemini',
      available: true,
      healthy: true,
      version: '0.8.2',
      authStatus: 'ready',
      supportsDynamicModel: true,
      supportsEffort: true,
      checkedAt: '2026-04-12T10:02:00.000Z',
    },
    {
      backendId: 'native:codex-app-server',
      available: false,
      healthy: false,
      authStatus: 'unauthenticated',
      supportsDynamicModel: false,
      supportsEffort: false,
      reason: 'Binary not found in PATH',
      checkedAt: '2026-04-12T10:02:00.000Z',
    },
  ];
}

function StatefulSwarmHarness({
  initialSwarms,
  initialSwarmId,
  bridge,
  portalLayer,
  subscribeSwarmEvents,
  onSwarmsUpdated,
  onRefreshSwarmList,
}: {
  readonly initialSwarms: readonly SwarmSummary[];
  readonly initialSwarmId: string;
  readonly bridge: BunnyBridge;
  readonly portalLayer: TestElement;
  readonly subscribeSwarmEvents: (cb: (ev: CoreEvent) => void) => () => void;
  readonly onSwarmsUpdated: (next: readonly SwarmSummary[]) => void;
  readonly onRefreshSwarmList: () => Promise<void>;
}) {
  const [swarmsState, setSwarmsState] =
    useState<readonly SwarmSummary[]>(initialSwarms);
  return (
    <MotionRoot>
      <PortalContainerProvider
        container={portalLayer as unknown as HTMLElement}
      >
        <SwarmPanel
          bridge={bridge}
          swarms={swarmsState}
          initialSwarmId={initialSwarmId}
          initialTab="members"
          subscribeSwarmEvents={subscribeSwarmEvents as never}
          onSwarmsUpdated={(next) => {
            onSwarmsUpdated(next);
            setSwarmsState(next);
          }}
          onRefreshSwarmList={onRefreshSwarmList}
          onClose={() => {}}
        />
      </PortalContainerProvider>
    </MotionRoot>
  );
}

describe('M-S3 Swarm v2 & 8-Dim Concurrency Observability UI', () => {
  let prevWindow: unknown;
  let prevDocument: unknown;
  let prevNode: unknown;
  let prevDocumentFragment: unknown;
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

  let doc: TestDocument;
  let win: Record<string, unknown> & {
    _listeners: Map<string, Set<(event: unknown) => void>>;
    dispatchWindowKeyDown: (
      key: string,
      mods?: { ctrlKey?: boolean; metaKey?: boolean },
    ) => void;
    tinyBunny?: BunnyBridge;
    tinyBunnyShell?: {
      setLayoutMode: (mode: 'narrow' | 'expanded' | 'desk') => void;
      resolveDroppedFiles: (files: readonly File[]) => Promise<readonly []>;
    };
  };
  let container: TestElement;
  let portalLayer: TestElement;

  beforeEach(() => {
    const g = globalThis as Record<string, unknown>;
    prevWindow = g.window;
    prevDocument = g.document;
    prevNode = g.Node;
    prevDocumentFragment = g.DocumentFragment;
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

    class FakeSelectElement extends TestElement {
      private _selectedVal = '';
      get selectValue(): string {
        return this._selectedVal;
      }
    }
    Object.defineProperty(FakeSelectElement.prototype, 'value', {
      configurable: true,
      get(this: TestElement) {
        return this.attributes.get('value') ?? '';
      },
      set(this: TestElement, v: string) {
        this.attributes.set('value', String(v));
      },
    });
    class FakeInputElement extends TestElement {}
    class FakeIFrameElement extends TestElement {}

    const listeners = new Map<string, Set<(event: unknown) => void>>();
    win = {
      _listeners: listeners,
      addEventListener(type: string, fn: (event: unknown) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (event: unknown) => void) {
        listeners.get(type)?.delete(fn);
      },
      dispatchWindowKeyDown(
        key: string,
        mods: { ctrlKey?: boolean; metaKey?: boolean } = {},
      ) {
        const evt = {
          type: 'keydown',
          key,
          ctrlKey: Boolean(mods.ctrlKey),
          metaKey: Boolean(mods.metaKey),
          altKey: false,
          shiftKey: false,
          isComposing: false,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        for (const fn of [...(listeners.get('keydown') ?? [])]) fn(evt);
      },
      setTimeout: (fn: (...args: unknown[]) => void, ms?: number) =>
        globalThis.setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout> | undefined) =>
        globalThis.clearTimeout(id),
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: () => {},
      matchMedia: () => ({
        matches: false,
        media: '(prefers-color-scheme: dark)',
        addEventListener() {},
        removeEventListener() {},
      }),
      getComputedStyle: (el: unknown) => {
        const target = el as TestElement | undefined;
        return {
          getPropertyValue: (prop: string) => target?.style[prop] ?? '',
          display: target?.hidden ? 'none' : 'block',
          visibility: 'visible',
          overflow: 'visible',
          position: 'static',
          transform: 'none',
          animationName: 'none',
          transitionDuration: '0s',
          animationDuration: '0s',
          pointerEvents: 'auto',
        };
      },
      Node: TestNode,
      Element: TestElement,
      HTMLElement: TestElement,
      SVGElement: TestElement,
      HTMLSelectElement: FakeSelectElement,
      HTMLInputElement: FakeInputElement,
      HTMLIFrameElement: FakeIFrameElement,
      NodeFilter: {
        SHOW_ELEMENT: 1,
        FILTER_ACCEPT: 1,
        FILTER_REJECT: 2,
        FILTER_SKIP: 3,
      },
    };
    win.window = win;
    win.self = win;
    win.top = win;
    doc = new TestDocument(win);
    win.document = doc;

    class BoundDocumentFragment extends TestNode {
      constructor() {
        super(11, '#document-fragment', doc);
      }
    }
    win.DocumentFragment = BoundDocumentFragment;

    container = doc.createElement('div');
    portalLayer = doc.createElement('div');
    doc.body.appendChild(container);
    doc.body.appendChild(portalLayer);

    g.window = win;
    g.document = doc;
    g.Node = TestNode;
    g.DocumentFragment = BoundDocumentFragment;
    g.EventTarget = TestNode;
    g.Element = TestElement;
    g.HTMLElement = TestElement;
    g.SVGElement = TestElement;
    g.NodeFilter = win.NodeFilter;
    g.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    g.MutationObserver = class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    };
    g.getComputedStyle = win.getComputedStyle;
    g.requestAnimationFrame = win.requestAnimationFrame;
    g.cancelAnimationFrame = win.cancelAnimationFrame;
    g.customElements = undefined;
    g.IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    const g = globalThis as Record<string, unknown>;
    g.window = prevWindow;
    g.document = prevDocument;
    g.Node = prevNode;
    g.DocumentFragment = prevDocumentFragment;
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
  });

  it('renders SwarmStrip only when active Swarms or pending decisions exist and routes one-click jumps', () => {
    const onOpenSwarm = vi.fn();
    const root = createRoot(container as unknown as Element);

    // Idle state -> nothing rendered
    act(() => {
      root.render(
        <MotionRoot>
          <SwarmStrip swarms={[]} onOpenSwarm={onOpenSwarm} />
        </MotionRoot>,
      );
    });
    expect(container.querySelector('[data-slot="swarm-strip"]')).toBeNull();

    // Active swarm + pending decision -> shows counters & jumps
    const summary = makeSampleSummary({
      pendingDecisions: 2,
      memberCounts: {
        total: 4,
        working: 2,
        pending: 1,
        waiting: 1,
        stopped: 0,
        killed: 0,
      },
    });
    act(() => {
      root.render(
        <MotionRoot>
          <SwarmStrip swarms={[summary]} onOpenSwarm={onOpenSwarm} />
        </MotionRoot>,
      );
    });

    const strip = must(
      container.querySelector('[data-slot="swarm-strip"]'),
      'swarmStrip',
    );
    expect(strip.textContent).toContain('蜂群 1');
    expect(strip.textContent).toContain('2 运行');
    expect(strip.textContent).toContain('1 排队');
    expect(strip.textContent).toContain('1 等待');
    expect(strip.textContent).toContain('待审批 2');

    const decisionBtn = must(
      strip.querySelector('[data-swarm-action="open-decisions"]'),
      'decisionBtn',
    );
    act(() => {
      decisionBtn.click();
    });
    expect(onOpenSwarm).toHaveBeenCalledWith({
      swarmId: 'sw-alpha',
      tab: 'decisions',
    });

    act(() => root.unmount());
  });

  it('renders SwarmPanel roster badges, monotonic board timeline + post, SwarmDecisionInbox (allow-once/deny only, full target), and Stop/Delete ConfirmAlertDialog', async () => {
    const snapshot = makeSampleSnapshot();
    const summary = makeSampleSummary();
    const postSwarmMessage = vi.fn().mockResolvedValue(
      makeSampleMessage({
        id: 'msg-2',
        seq: 2,
        author: 'user',
        authorType: 'user',
        mentions: ['coordinator'],
        body: '@coordinator 请先跑验证',
      }),
    );
    const replySwarmDecision = vi
      .fn()
      .mockResolvedValue(
        makeSampleDecision({ state: 'answered', reply: 'allow-once' }),
      );
    const stopSwarm = vi.fn().mockResolvedValue({
      ...snapshot,
      swarm: { ...snapshot.swarm, status: 'stopped' },
    });
    const deleteSwarm = vi.fn().mockResolvedValue({
      deleted: true,
      swarmId: 'sw-alpha',
      retainedWorktrees: ['H:\\Worktrees\\swarm-alpha\\worker-1'],
    });

    const bridge = {
      listSwarms: vi.fn().mockResolvedValue([summary]),
      getSwarm: vi.fn().mockResolvedValue(snapshot),
      listSwarmMessages: vi.fn().mockResolvedValue(snapshot.messages),
      postSwarmMessage,
      listSwarmDecisions: vi.fn().mockResolvedValue(snapshot.decisions),
      replySwarmDecision,
      stopSwarm,
      deleteSwarm,
      listWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
    } as unknown as BunnyBridge;

    const onNotify = vi.fn();
    const onSwarmsUpdated = vi.fn();
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <SwarmPanel
              bridge={bridge}
              swarms={[summary]}
              initialSwarmId="sw-alpha"
              initialTab="members"
              onSwarmsUpdated={onSwarmsUpdated}
              onClose={() => {}}
              onNotify={onNotify}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Member roster: resolvedModel, backendKind, access, full worktree branch/path, queuePosition & blockedBy
    const roster = must(
      container.querySelector('[data-slot="swarm-member-roster"]'),
      'roster',
    );
    expect(roster.textContent).toContain('@worker-1');
    expect(roster.textContent).toContain('外部 ACP');
    expect(roster.textContent).toContain('读写');
    expect(roster.textContent).toContain('acp:gemini:gemini-2.5-pro');
    expect(roster.textContent).toContain(
      'swarm/sw-alpha/worker-1-very-long-branch-suffix-verify-no-truncation',
    );
    expect(roster.textContent).toContain(
      'worker-1-complete-tail-segment-visible',
    );
    expect(roster.textContent).toContain('队列位次 #2');
    expect(roster.textContent).toContain('adapter:acp:gemini');
    expect(roster.textContent).toContain('provider:gemini:local-cli-session');

    // 2. Board Timeline & human post
    const boardTab = must(
      findElements(
        container,
        (el) =>
          el.getAttribute('role') === 'tab' &&
          el.textContent.includes('留言板'),
      )[0],
      'boardTab',
    );
    await act(async () => {
      boardTab.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const timeline = must(
      container.querySelector('[data-slot="swarm-board-timeline"]'),
      'timeline',
    );
    expect(timeline.textContent).toContain('#1');
    expect(timeline.textContent).toContain('@worker-1');

    const composerArea = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '发送蜂群指导消息',
      )[0],
      'composerArea',
    );
    act(() => {
      setInputValue(composerArea, '@coordinator 请先跑验证');
    });
    const sendBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('发送到留言板'),
      )[0],
      'sendBtn',
    );
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
    });
    expect(postSwarmMessage).toHaveBeenCalledWith(
      'sw-alpha',
      '@coordinator 请先跑验证',
    );

    // 3. SwarmDecisionInbox: scoped to swarmId/memberId/memberName, full unwrapped target & items, strictly allow-once | deny (no allowAlways!)
    const decisionsTab = must(
      findElements(
        container,
        (el) =>
          el.getAttribute('role') === 'tab' &&
          el.textContent.includes('待审批'),
      )[0],
      'decisionsTab',
    );
    await act(async () => {
      decisionsTab.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const inbox = must(
      container.querySelector('[data-slot="swarm-decision-inbox"]'),
      'decisionInbox',
    );
    expect(inbox.textContent).toContain('sw-alpha');
    expect(inbox.textContent).toContain('mem-worker-1');
    expect(inbox.textContent).toContain('@worker-1');
    expect(inbox.textContent).toContain('swarm-ui-tail-visible.test.tsx');
    expect(inbox.textContent).toContain(
      'WorkersConfigPanel.tsx#full-tail-check',
    );
    expect(inbox.textContent).not.toContain('始终允许');

    const allowOnceBtn = must(
      findElements(
        inbox,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('仅允许这次'),
      )[0],
      'allowOnceBtn',
    );
    await act(async () => {
      allowOnceBtn.click();
      await Promise.resolve();
    });
    expect(replySwarmDecision).toHaveBeenCalledWith(
      'sw-alpha',
      'dec-1',
      'allow-once',
    );

    // 4. Stop & Delete ConfirmAlertDialog (dirty-worktree awareness!)
    const stopBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('停止蜂群'),
      )[0],
      'stopBtn',
    );
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    expect(stopSwarm).toHaveBeenCalledWith('sw-alpha');

    const deleteBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '删除蜂群',
      )[0],
      'deleteBtn',
    );
    act(() => {
      deleteBtn.click();
    });
    const alertDialog = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'deleteAlertDialog',
    );
    expect(alertDialog.textContent).toContain('Worktree 安全保护');
    expect(alertDialog.textContent).toContain(
      'worker-1-complete-tail-segment-visible',
    );

    const confirmDeleteBtn = must(
      findElements(
        alertDialog,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('确认删除'),
      )[0],
      'confirmDeleteBtn',
    );
    await act(async () => {
      confirmDeleteBtn.click();
      await Promise.resolve();
    });
    expect(deleteSwarm).toHaveBeenCalledWith('sw-alpha', { force: false });
    expect(onNotify).toHaveBeenCalledWith(
      expect.stringContaining('安全保留 1 个'),
    );

    act(() => root.unmount());
  });

  it('guards SwarmPanel against out-of-order async responses via monotonic requestSeq', async () => {
    const swarmA = makeSampleSummary({ id: 'sw-a', title: 'Swarm A' });
    const swarmB = makeSampleSummary({ id: 'sw-b', title: 'Swarm B' });
    const deferredA = createDeferred<SwarmSnapshot>();
    const deferredB = createDeferred<SwarmSnapshot>();

    const bridge = {
      listSwarms: vi.fn().mockResolvedValue([swarmA, swarmB]),
      getSwarm: vi.fn((id: string) =>
        id === 'sw-a' ? deferredA.promise : deferredB.promise,
      ),
      listWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
    } as unknown as BunnyBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <SwarmPanel
              bridge={bridge}
              swarms={[swarmA, swarmB]}
              initialSwarmId="sw-a"
              initialTab="members"
              onSwarmsUpdated={() => {}}
              onClose={() => {}}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
    });

    // Rapidly switch from Swarm A -> Swarm B while Swarm A is still pending!
    const btnB = must(
      container.querySelector('[data-swarm-id="sw-b"]'),
      'swarmBButton',
    );
    act(() => {
      btnB.click();
    });

    // Swarm B resolves FIRST with fresh data
    await act(async () => {
      deferredB.resolve(
        makeSampleSnapshot({
          swarm: swarmB,
          members: [
            makeSampleMember({
              id: 'mem-b',
              swarmId: 'sw-b',
              name: 'fresh-member-b',
            }),
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('@fresh-member-b');

    // Now Swarm A's stale response arrives LATE -> MUST NOT overwrite Swarm B!
    await act(async () => {
      deferredA.resolve(
        makeSampleSnapshot({
          swarm: swarmA,
          members: [
            makeSampleMember({
              id: 'mem-a',
              swarmId: 'sw-a',
              name: 'stale-member-a',
            }),
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('@fresh-member-b');
    expect(container.textContent).not.toContain('@stale-member-a');

    act(() => root.unmount());
  });

  it('renders WorkersConfigPanel 8-dim occupancy watermarks, sends clean concurrency payload, handles profile CRUD & sanitized adapters', async () => {
    const updateWorkerConcurrency = vi.fn().mockResolvedValue({
      ...makeSampleConcurrency(),
      globalMaxConcurrent: 8,
    });
    const updateWorkerProfiles = vi.fn().mockImplementation(async (input) => ({
      ...makeSampleProfilesResponse(),
      ...(input.customProfiles ? { customProfiles: input.customProfiles } : {}),
      ...(input.routingPolicy ? { routingPolicy: input.routingPolicy } : {}),
    }));

    const bridge = {
      listWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
      updateWorkerProfiles,
      getWorkerOccupancy: vi.fn().mockResolvedValue(makeSampleOccupancy()),
      getWorkerConcurrency: vi.fn().mockResolvedValue(makeSampleConcurrency()),
      updateWorkerConcurrency,
      listWorkerAdapters: vi.fn().mockResolvedValue(makeSampleAdapters()),
    };

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <WorkersConfigPanel bridge={bridge} visible />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. All 8 concurrency dimensions & live buckets rendered
    for (const dim of [
      'global',
      'backend',
      'adapter',
      'provider',
      'model',
      'profile',
      'external-pool',
      'workspace',
    ]) {
      expect(
        container.querySelector(`[data-concurrency-dim="${dim}"]`),
      ).not.toBeNull();
    }
    expect(container.textContent).toContain('adapter:acp:gemini');
    expect(container.textContent).toContain('workspace:h:\\code\\tiny-bunny');

    // 2. Update globalMaxConcurrent -> strictly writable concurrency fields ONLY!
    const globalInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '全局并发上限',
      )[0],
      'globalMaxInput',
    );
    act(() => {
      setInputValue(globalInput, '8');
    });
    const saveConcBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('保存并发上限'),
      )[0],
      'saveConcBtn',
    );
    await act(async () => {
      saveConcBtn.click();
      await Promise.resolve();
    });
    expect(updateWorkerConcurrency).toHaveBeenCalledTimes(1);
    const sentPayload = updateWorkerConcurrency.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(sentPayload.globalMaxConcurrent).toBe(8);
    expect('routingPolicy' in sentPayload).toBe(false);
    expect('customProfiles' in sentPayload).toBe(false);

    // 3. Sanitized external adapter probes shown without expecting resolvedExecutable
    const adaptersSection = must(
      container.querySelector('[data-section="external-adapters"]'),
      'adaptersSection',
    );
    expect(adaptersSection.textContent).toContain('acp:gemini');
    expect(adaptersSection.textContent).toContain('v0.8.2');
    expect(adaptersSection.textContent).toContain('Binary not found in PATH');
    expect(adaptersSection.textContent).not.toContain('resolvedExecutable');

    // 4. Custom profile deletion guarded by ConfirmAlertDialog
    const deleteProfileBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '删除 Gemini ACP 专员',
      )[0],
      'deleteProfileBtn',
    );
    act(() => {
      deleteProfileBtn.click();
    });
    const confirmDialog = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'deleteProfileDialog',
    );
    const confirmBtn = must(
      findElements(
        confirmDialog,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('确认删除'),
      )[0],
      'confirmProfileDeleteBtn',
    );
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
    });
    expect(updateWorkerProfiles).toHaveBeenCalledWith({ customProfiles: [] });

    act(() => root.unmount());
  });

  it('promotes cancelling task state label and safely handles WorkerCoreEvent & SwarmCoreEvent in applyCoreEvent', () => {
    expect(TASK_STATE_LABELS.cancelling).toBe('正在停止…');

    const cancellingTask: Task = {
      id: 'task-c1',
      title: '后台分析任务',
      label: '正在停止…',
      state: 'cancelling',
      updatedAt: '2026-04-12T10:00:00.000Z',
      artifacts: [],
      canStop: false,
    };

    const root = createRoot(container as unknown as Element);
    act(() => {
      root.render(
        <MotionRoot>
          <AgentPlanCard task={cancellingTask} />
        </MotionRoot>,
      );
    });
    expect(container.textContent).toContain('正在停止…');
    expect(
      container
        .querySelector('[data-slot="agent-plan-card"]')
        ?.getAttribute('data-state'),
    ).toBe('cancelling');
    act(() => root.unmount());

    const baseShell: ShellState = {
      mode: { kind: 'bunny' },
      bunny: {
        source: { kind: 'bunny' },
        segmentId: 'bunny-1',
        status: { state: 'idle', label: '我在' },
        messages: [],
      },
      board: { tasks: [], library: [], miniapps: [] },
      details: {},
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
      },
    };

    const workerEv: CoreEvent = {
      type: 'worker.occupancy.changed',
      cursor: 'ev-10',
      at: '2026-04-12T10:00:00.000Z',
      occupancy: makeSampleOccupancy(),
    };
    const swarmEv: CoreEvent = {
      type: 'swarm.message.posted',
      cursor: 'ev-11',
      at: '2026-04-12T10:00:01.000Z',
      message: makeSampleMessage(),
    };
    expect(applyCoreEvent(baseShell, workerEv)).toBe(baseShell);
    expect(applyCoreEvent(baseShell, swarmEv)).toBe(baseShell);
  });

  it('exits inline MiniApp desk layout (hides WebContentsView) when jumping to Swarm via CommandPalette and restores desk on close', async () => {
    const setLayoutMode = vi.fn();
    const summary = makeSampleSummary();
    const snapshot = makeSampleSnapshot();
    const snapshotState: ShellState = {
      mode: { kind: 'bunny' },
      bunny: {
        source: { kind: 'bunny' },
        segmentId: 'seg-1',
        messages: [],
        status: { state: 'idle', label: '我在' },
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
          status: { state: 'idle', label: '我在' },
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
        .mockResolvedValue({ cursor: 'ev-1', state: snapshotState }),
      subscribe: vi.fn().mockReturnValue(() => {}),
      searchHistory: vi.fn().mockResolvedValue([]),
      openMiniApp: vi.fn().mockResolvedValue(undefined),
      getMiniAppDetail: vi
        .fn()
        .mockResolvedValue(snapshotState.details['repo-xray']),
      listMiniApps: vi.fn().mockResolvedValue(snapshotState.board.miniapps),
      getSettings: vi.fn().mockResolvedValue(snapshotState.settings),
      updateSettings: vi.fn().mockResolvedValue(snapshotState.settings),
      listSwarms: vi.fn().mockResolvedValue([summary]),
      getSwarm: vi.fn().mockResolvedValue(snapshot),
      listWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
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

    // 1. Open Ctrl+K CommandPalette -> enter MiniApp Repo X-Ray -> layout becomes 'desk'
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
    expect(container.querySelector('main')?.className).toContain('desk');

    // 2. Open Ctrl+K CommandPalette -> jump to '蜂群协同' -> MUST exit 'desk' to 'expanded'!
    act(() => {
      win.dispatchWindowKeyDown('k', { ctrlKey: true });
    });
    const palette2 = must(
      findElements(container, (el) => el.getAttribute('role') === 'dialog')[0],
      'palette2',
    );
    const swarmNavItem = must(
      findElements(
        palette2,
        (el) =>
          el.hasAttribute('cmdk-item') && el.textContent.includes('蜂群协同'),
      )[0],
      'swarmNavItem',
    );
    await act(async () => {
      swarmNavItem.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setLayoutMode).toHaveBeenLastCalledWith('expanded');
    expect(container.querySelector('main')?.className).toContain('expanded');
    expect(container.querySelector('main')?.className).not.toContain('desk');
    expect(container.querySelector('[data-slot="swarm-panel"]')).not.toBeNull();

    // 3. Close SwarmPanel -> cleanly restores MiniApp 'desk' layout!
    const closeSwarmBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '关闭蜂群面板',
      )[0],
      'closeSwarmBtn',
    );
    await act(async () => {
      closeSwarmBtn.click();
      await Promise.resolve();
    });
    expect(setLayoutMode).toHaveBeenLastCalledWith('desk');
    expect(container.querySelector('main')?.className).toContain('desk');

    act(() => root.unmount());
  });

  it('guards WorkersConfigPanel against out-of-order occupancy & adapter probe responses via requestSeq', async () => {
    const occ1 = createDeferred<WorkerOccupancySnapshot>();
    const occ2 = createDeferred<WorkerOccupancySnapshot>();
    const adapters1 = createDeferred<readonly ExternalWorkerProbePublic[]>();
    const adapters2 = createDeferred<readonly ExternalWorkerProbePublic[]>();
    let occCalls = 0;
    let adapterCalls = 0;

    const bridge = {
      listWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
      getWorkerConcurrency: vi.fn().mockResolvedValue(makeSampleConcurrency()),
      getWorkerOccupancy: vi.fn(() => {
        occCalls += 1;
        return occCalls === 1 ? occ1.promise : occ2.promise;
      }),
      listWorkerAdapters: vi.fn(() => {
        adapterCalls += 1;
        return adapterCalls === 1 ? adapters1.promise : adapters2.promise;
      }),
    };

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <WorkersConfigPanel bridge={bridge} visible />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
    });

    // Trigger a second refresh while the first occupancy & adapter requests are still pending!
    const refreshBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('刷新'),
      )[0],
      'refreshBtn',
    );
    act(() => {
      refreshBtn.click();
    });

    // Second (newer) responses resolve FIRST
    await act(async () => {
      occ2.resolve({
        ...makeSampleOccupancy(),
        globalActive: 3,
        globalLimit: 8,
        buckets: [
          {
            bucketKey: 'profile:fresh-bucket',
            dimension: 'profile',
            limit: 8,
            active: 3,
            mirroredActive: 0,
            queued: 0,
          },
        ],
      });
      adapters2.resolve([
        {
          backendId: 'native:claude-sdk',
          available: true,
          healthy: true,
          version: '2.0.0-fresh',
          authStatus: 'ready',
          supportsDynamicModel: true,
          supportsEffort: true,
          checkedAt: '2026-04-12T10:05:00.000Z',
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('profile:fresh-bucket');
    expect(container.textContent).toContain('2.0.0-fresh');

    // First (stale) responses resolve LATE -> MUST be ignored!
    await act(async () => {
      occ1.resolve({
        ...makeSampleOccupancy(),
        buckets: [
          {
            bucketKey: 'profile:stale-bucket',
            dimension: 'profile',
            limit: 1,
            active: 1,
            mirroredActive: 0,
            queued: 0,
          },
        ],
      });
      adapters1.resolve([
        {
          backendId: 'native:codex-app-server',
          available: false,
          healthy: false,
          version: '0.0.1-stale',
          authStatus: 'unknown',
          supportsDynamicModel: false,
          supportsEffort: false,
          checkedAt: '2026-04-12T10:00:00.000Z',
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('profile:fresh-bucket');
    expect(container.textContent).not.toContain('profile:stale-bucket');
    expect(container.textContent).toContain('2.0.0-fresh');
    expect(container.textContent).not.toContain('0.0.1-stale');

    act(() => root.unmount());
  });

  it('launches Swarm from SwarmPanel Start Form strictly using enabled WorkerProfiles (zero hardcoded fake models)', async () => {
    const startSwarm = vi.fn().mockResolvedValue(
      makeSampleSnapshot({
        swarm: makeSampleSummary({
          id: 'sw-launched',
          title: '新蜂群',
          goal: '审查 PR #75',
        }),
      }),
    );
    const bridge = {
      listSwarms: vi.fn().mockResolvedValue([]),
      startSwarm,
      getSwarm: vi.fn().mockResolvedValue(makeSampleSnapshot()),
      listWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
    } as unknown as BunnyBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <SwarmPanel
              bridge={bridge}
              swarms={[]}
              onSwarmsUpdated={() => {}}
              onClose={() => {}}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const openFormBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('发起蜂群'),
      )[0],
      'openStartFormBtn',
    );
    await act(async () => {
      openFormBtn.click();
      await Promise.resolve();
    });

    const profileSelect = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '选择工作器配置档',
      )[0],
      'profileSelect',
    );
    expect(profileSelect.getAttribute('role')).toBe('combobox');
    await act(async () => {
      profileSelect.dispatchEvent({
        type: 'pointerdown',
        bubbles: true,
        button: 0,
        ctrlKey: false,
        pointerType: 'mouse',
      } as unknown as Parameters<typeof profileSelect.dispatchEvent>[0]);
      await Promise.resolve();
      await Promise.resolve();
    });
    const optionTexts = findElements(
      doc.body,
      (el) => el.getAttribute('role') === 'option',
    ).map((opt) => opt.textContent);
    expect(optionTexts.some((t) => t.includes('Worker (内置)'))).toBe(true);
    expect(optionTexts.some((t) => t.includes('Gemini ACP 专员'))).toBe(true);
    expect(optionTexts).toHaveLength(2);
    // Close dropdown before submitting
    await act(async () => {
      profileSelect.dispatchEvent({
        type: 'keydown',
        bubbles: true,
        key: 'Escape',
      });
      await Promise.resolve();
    });

    const goalInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '蜂群任务目标',
      )[0],
      'goalInput',
    );
    act(() => {
      setInputValue(goalInput, '审查 PR #75');
    });

    const submitBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('立即启动'),
      )[0],
      'launchSubmitBtn',
    );
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
    });

    expect(startSwarm).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'team',
        goal: '审查 PR #75',
        profileId: 'builtin:worker',
        access: 'read-write',
        workspace: 'share',
      }),
    );

    // P1 #2 regression: newly launched Swarm must remain selected & visible immediately
    // even if parent `swarms` prop has not re-fetched yet (and must not wipe snapshot!).
    expect(container.textContent).toContain('新蜂群');
    expect(container.textContent).toContain('审查 PR #75');
    expect(bridge.getSwarm).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it('delivers same-tick SwarmCoreEvent bursts losslessly and coalesces /v1/swarms refreshes (P1 #1 + P2 #5)', async () => {
    vi.useFakeTimers();
    try {
      let sseCallback: ((ev: CoreEvent) => void) | undefined;
      const summary = makeSampleSummary({
        id: 'sw-burst',
        title: '突发事件蜂群',
      });
      const snap = makeSampleSnapshot({
        swarm: summary,
        members: [
          makeSampleMember({
            id: 'mem-1',
            swarmId: 'sw-burst',
            name: 'worker-1',
            state: 'working',
          }),
        ],
        messages: [],
        decisions: [],
      });
      const listSwarms = vi.fn().mockResolvedValue([summary]);
      const snapshotState: ShellState = {
        mode: { kind: 'bunny' },
        bunny: {
          source: { kind: 'bunny' },
          segmentId: 'seg-1',
          messages: [],
          status: { state: 'idle', label: '我在' },
        },
        board: { tasks: [], library: [], miniapps: [] },
        details: {},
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
          .mockResolvedValue({ cursor: 'ev-1', state: snapshotState }),
        subscribe: vi.fn((_opts, cb: (ev: CoreEvent) => void) => {
          sseCallback = cb;
          return () => {};
        }),
        searchHistory: vi.fn().mockResolvedValue([]),
        getSettings: vi.fn().mockResolvedValue(snapshotState.settings),
        updateSettings: vi.fn().mockResolvedValue(snapshotState.settings),
        listSwarms,
        getSwarm: vi.fn().mockResolvedValue(snap),
        listSwarmMessages: vi.fn().mockResolvedValue([]),
        listSwarmDecisions: vi.fn().mockResolvedValue([]),
        listWorkerProfiles: vi
          .fn()
          .mockResolvedValue(makeSampleProfilesResponse()),
      } as unknown as BunnyBridge;

      win.tinyBunny = bridge;
      win.tinyBunnyShell = {
        setLayoutMode: vi.fn(),
        resolveDroppedFiles: vi.fn().mockResolvedValue([]),
      };

      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(<App />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Open Swarm detail via Tasks nav -> swarm row (WP-UI-2 IA: Swarm lives inside Tasks)
      const tasksNavBtn = must(
        findElements(
          container,
          (el) => el.getAttribute('aria-label') === '任务',
        )[0],
        'tasksNavBtn',
      );
      await act(async () => {
        tasksNavBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const swarmRowBtn = must(
        findElements(
          container,
          (el) => el.getAttribute('data-swarm-row-id') === 'sw-burst',
        )[0],
        'swarmRowBtn',
      );
      await act(async () => {
        swarmRowBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const listCallsBeforeBurst = listSwarms.mock.calls.length;

      // Emit a 3-event burst synchronously in the same tick: message + member update + decision!
      act(() => {
        sseCallback?.({
          type: 'swarm.message.posted',
          cursor: 'ev-100',
          at: '2026-04-12T10:05:00.000Z',
          message: makeSampleMessage({
            id: 'msg-burst-1',
            swarmId: 'sw-burst',
            seq: 1,
            body: 'BURST_MSG_ONE',
          }),
        });
        sseCallback?.({
          type: 'swarm.member.updated',
          cursor: 'ev-101',
          at: '2026-04-12T10:05:00.100Z',
          member: makeSampleMember({
            id: 'mem-1',
            swarmId: 'sw-burst',
            name: 'worker-1',
            state: 'waiting',
          }),
        });
        sseCallback?.({
          type: 'swarm.decision.created',
          cursor: 'ev-102',
          at: '2026-04-12T10:05:00.200Z',
          decision: makeSampleDecision({
            id: 'dec-burst-1',
            swarmId: 'sw-burst',
            target: 'BURST_DECISION_TARGET',
          }),
        });
      });

      // Debounced listSwarms has NOT flooded immediately (0 immediate calls during burst),
      // and advancing past 200ms coalesces all 3 events into exactly 1 refresh!
      expect(listSwarms.mock.calls.length).toBe(listCallsBeforeBurst);
      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
      });
      expect(listSwarms.mock.calls.length).toBe(listCallsBeforeBurst + 1);

      // Member state updated from burst
      expect(
        container
          .querySelector('[data-member-id="mem-1"]')
          ?.getAttribute('data-member-state'),
      ).toBe('waiting');

      // Switch to Board tab -> BURST_MSG_ONE was NOT dropped!
      const boardTab = must(
        findElements(
          container,
          (el) =>
            el.getAttribute('role') === 'tab' &&
            el.textContent.includes('留言板'),
        )[0],
        'boardTab',
      );
      act(() => {
        boardTab.click();
      });
      expect(container.textContent).toContain('BURST_MSG_ONE');

      // Switch to Decisions tab -> BURST_DECISION_TARGET was NOT dropped!
      const decisionsTab = must(
        findElements(
          container,
          (el) =>
            el.getAttribute('role') === 'tab' &&
            el.textContent.includes('待审批'),
        )[0],
        'decisionsTab',
      );
      act(() => {
        decisionsTab.click();
      });
      expect(container.textContent).toContain('BURST_DECISION_TARGET');

      // P2 #5 regression: while SwarmPanel is mounted on 'decisions', repeated Ctrl+K
      // jump to '工作器与 8 维并发' switches tab reliably even after manual switching!
      act(() => {
        win.dispatchWindowKeyDown('k', { ctrlKey: true });
      });
      const palette = must(
        findElements(
          container,
          (el) => el.getAttribute('role') === 'dialog',
        )[0],
        'paletteWorkers',
      );
      const workersItem = must(
        findElements(
          palette,
          (el) =>
            el.hasAttribute('cmdk-item') &&
            el.textContent.includes('工作器与 8 维并发'),
        )[0],
        'workersItem',
      );
      act(() => {
        workersItem.click();
      });
      expect(
        container.querySelector('[data-slot="workers-config-panel"]'),
      ).not.toBeNull();

      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults new builtin custom profiles to api-key, preserves unedited fields on edit, hides expired cooldowns, and rolls back routing policy on error (P1 #3 + P2 #6)', async () => {
    const richExistingProfile: WorkerProfilesResponse['customProfiles'][number] =
      {
        id: 'custom-rich-ext',
        name: '原始高级配置',
        enabled: true,
        roleHint: 'verifier',
        costTier: 'high',
        strengths: ['deep-audit', 'security'],
        fallbackProfileIds: ['builtin:worker'],
        budgetCapUsdPerTask: 3.5,
        target: {
          kind: 'external',
          backendId: 'native:claude-sdk',
          authMode: 'api-key',
          model: {
            providerId: 'anthropic',
            modelId: 'claude-sonnet-4',
            variant: 'thinking',
            effort: 'high',
          },
          access: 'read',
          sandboxMode: 'read-only',
          approvalPolicy: 'host-interactive',
          extraArgs: ['--strict-mode'],
        },
      };

    const updateWorkerProfiles = vi
      .fn()
      .mockImplementationOnce(async (input) => ({
        ...makeSampleProfilesResponse(),
        customProfiles: input.customProfiles,
      }))
      .mockImplementationOnce(async (input) => ({
        ...makeSampleProfilesResponse(),
        customProfiles: input.customProfiles,
      }))
      .mockRejectedValueOnce(new Error('routing policy rejected'));

    const bridge = {
      listWorkerProfiles: vi.fn().mockResolvedValue({
        ...makeSampleProfilesResponse(),
        customProfiles: [richExistingProfile],
      }),
      updateWorkerProfiles,
      getWorkerOccupancy: vi.fn().mockResolvedValue({
        ...makeSampleOccupancy(),
        buckets: [
          {
            bucketKey: 'adapter:acp:expired',
            dimension: 'adapter',
            limit: 2,
            active: 0,
            mirroredActive: 0,
            queued: 0,
            cooldownUntil: '2020-01-01T00:00:00.000Z',
          },
        ],
      }),
      getWorkerConcurrency: vi.fn().mockResolvedValue(makeSampleConcurrency()),
      updateWorkerConcurrency: vi
        .fn()
        .mockResolvedValue(makeSampleConcurrency()),
      listWorkerAdapters: vi.fn().mockResolvedValue(makeSampleAdapters()),
    };

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <WorkersConfigPanel bridge={bridge} visible />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // P2 #6 / P3 #9: Expired cooldown timestamp must NOT render any cooldown text or badge
    const expiredBucket = must(
      container.querySelector('[data-bucket-key="adapter:acp:expired"]'),
      'expiredBucket',
    );
    expect(expiredBucket.textContent).not.toContain('冷却');

    // P1 #3a: Creating a new builtin custom profile defaults authMode to 'api-key' (not local-cli-session!)
    const newProfileBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('新建配置档'),
      )[0],
      'newProfileBtn',
    );
    act(() => {
      newProfileBtn.click();
    });
    const idInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '配置档 ID',
      )[0],
      'idInput',
    );
    const nameInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '配置档名称',
      )[0],
      'nameInput',
    );
    const providerInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === 'Provider ID',
      )[0],
      'providerInput',
    );
    const modelInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === 'Model ID',
      )[0],
      'modelInput',
    );
    act(() => {
      setInputValue(idInput, 'builtin-fast');
      setInputValue(nameInput, '内置极速');
      setInputValue(providerInput, 'minimax');
      setInputValue(modelInput, 'MiniMax-M2.5');
    });
    const saveProfileBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('保存配置档'),
      )[0],
      'saveProfileBtn',
    );
    await act(async () => {
      saveProfileBtn.click();
      await Promise.resolve();
    });
    const createdList = updateWorkerProfiles.mock.calls[0]?.[0]
      ?.customProfiles as WorkerProfilesResponse['customProfiles'];
    const createdBuiltin = createdList.find((p) => p.id === 'builtin-fast');
    expect(createdBuiltin?.target.kind).toBe('builtin');
    expect(createdBuiltin?.target.authMode).toBe('api-key');

    // P1 #3b: Editing richExistingProfile preserves strengths, fallbackProfileIds, budgetCapUsdPerTask, extraArgs, model.variant & model.effort!
    const editBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '编辑 原始高级配置',
      )[0],
      'editRichBtn',
    );
    act(() => {
      editBtn.click();
    });
    const editNameInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '配置档名称',
      )[0],
      'editNameInput',
    );
    act(() => {
      setInputValue(editNameInput, '重命名后的高级配置');
    });
    const saveEditBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('保存配置档'),
      )[0],
      'saveEditBtn',
    );
    await act(async () => {
      saveEditBtn.click();
      await Promise.resolve();
    });
    const editedList = updateWorkerProfiles.mock.calls[1]?.[0]
      ?.customProfiles as WorkerProfilesResponse['customProfiles'];
    const editedProfile = editedList.find((p) => p.id === 'custom-rich-ext');
    expect(editedProfile?.name).toBe('重命名后的高级配置');
    expect(editedProfile?.strengths).toEqual(['deep-audit', 'security']);
    expect(editedProfile?.fallbackProfileIds).toEqual(['builtin:worker']);
    expect(editedProfile?.budgetCapUsdPerTask).toBe(3.5);
    expect(editedProfile?.target.kind).toBe('external');
    if (editedProfile?.target.kind === 'external') {
      expect(editedProfile.target.extraArgs).toEqual(['--strict-mode']);
      expect(editedProfile.target.model?.variant).toBe('thinking');
      expect(editedProfile.target.model?.effort).toBe('high');
    }

    // P2 #6: Routing policy toggle rolls back on updateWorkerProfiles rejection
    const autoFallbackSwitch = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '自动回退',
      )[0],
      'autoFallbackSwitch',
    );
    expect(autoFallbackSwitch.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      autoFallbackSwitch.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(autoFallbackSwitch.getAttribute('aria-checked')).toBe('false');

    act(() => root.unmount());
  });

  it('locks save/create/routing controls after initial load failure so persisted Core config is never wiped, and unlocks cleanly after refresh (P1 #1)', async () => {
    const updateWorkerConcurrency = vi
      .fn()
      .mockResolvedValue(makeSampleConcurrency());
    const updateWorkerProfiles = vi
      .fn()
      .mockResolvedValue(makeSampleProfilesResponse());
    const listWorkerProfiles = vi
      .fn()
      .mockRejectedValueOnce(new Error('profiles load failed'))
      .mockResolvedValueOnce(makeSampleProfilesResponse());
    const getWorkerConcurrency = vi
      .fn()
      .mockRejectedValueOnce(new Error('concurrency load failed'))
      .mockResolvedValueOnce(makeSampleConcurrency());

    const bridge = {
      listWorkerProfiles,
      updateWorkerProfiles,
      getWorkerOccupancy: vi.fn().mockResolvedValue(makeSampleOccupancy()),
      getWorkerConcurrency,
      updateWorkerConcurrency,
      listWorkerAdapters: vi.fn().mockResolvedValue(makeSampleAdapters()),
    };

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <WorkersConfigPanel bridge={bridge} visible />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Explicit load-required prompts rendered for both concurrency and profiles
    expect(
      container.querySelector('[data-slot="concurrency-load-required"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-slot="profiles-load-required"]'),
    ).not.toBeNull();

    const saveConcBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('保存并发上限'),
      )[0],
      'saveConcBtnLocked',
    );
    const newProfileBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('新建配置档'),
      )[0],
      'newProfileBtnLocked',
    );
    const routingTrigger = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '路由策略模式',
      )[0],
      'routingTriggerLocked',
    );
    const autoFallbackSwitch = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '自动回退',
      )[0],
      'autoFallbackLocked',
    );

    expect(saveConcBtn.disabled).toBe(true);
    expect(newProfileBtn.disabled).toBe(true);
    expect(
      routingTrigger.disabled || routingTrigger.hasAttribute('disabled'),
    ).toBe(true);
    expect(
      autoFallbackSwitch.disabled ||
        autoFallbackSwitch.hasAttribute('disabled'),
    ).toBe(true);

    // Clicking locked controls MUST NOT send any PUT wiping Core state
    await act(async () => {
      saveConcBtn.click();
      newProfileBtn.click();
      autoFallbackSwitch.click();
      await Promise.resolve();
    });
    expect(updateWorkerConcurrency).not.toHaveBeenCalled();
    expect(updateWorkerProfiles).not.toHaveBeenCalled();

    // Retry via Refresh -> succeeds and unlocks controls while preserving loaded limits
    const refreshBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('刷新'),
      )[0],
      'refreshBtnAfterFail',
    );
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-slot="concurrency-load-required"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-slot="profiles-load-required"]'),
    ).toBeNull();
    expect(saveConcBtn.disabled).toBe(false);
    expect(newProfileBtn.disabled).toBe(false);
    expect(autoFallbackSwitch.disabled).toBe(false);

    await act(async () => {
      saveConcBtn.click();
      await Promise.resolve();
    });
    expect(updateWorkerConcurrency).toHaveBeenCalledWith(
      expect.objectContaining({
        globalMaxConcurrent: 4,
        backendLimits: { builtin: 4, 'external-acp': 2 },
        adapterLimits: { 'acp:gemini': 2 },
      }),
    );

    act(() => root.unmount());
  });

  it('preserves dirty concurrency draft across refresh and enforces client-side custom profile validation (P2 #6)', async () => {
    const getWorkerConcurrency = vi
      .fn()
      .mockResolvedValueOnce(makeSampleConcurrency())
      .mockResolvedValueOnce(makeSampleConcurrency())
      .mockResolvedValueOnce({
        ...makeSampleConcurrency(),
        globalMaxConcurrent: 6,
      });
    const getWorkerOccupancy = vi
      .fn()
      .mockResolvedValueOnce(makeSampleOccupancy())
      .mockResolvedValueOnce({
        ...makeSampleOccupancy(),
        globalActive: 3,
      })
      .mockResolvedValue(makeSampleOccupancy());
    const updateWorkerConcurrency = vi.fn().mockResolvedValue({
      ...makeSampleConcurrency(),
      globalMaxConcurrent: 12,
    });
    const updateWorkerProfiles = vi
      .fn()
      .mockResolvedValue(makeSampleProfilesResponse());

    const bridge = {
      listWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
      updateWorkerProfiles,
      getWorkerOccupancy,
      getWorkerConcurrency,
      updateWorkerConcurrency,
      listWorkerAdapters: vi.fn().mockResolvedValue(makeSampleAdapters()),
    };

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <WorkersConfigPanel bridge={bridge} visible />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Edit globalMaxDraft (marks concurrency dirty)
    const globalInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '全局并发上限',
      )[0],
      'globalInputDirty',
    );
    act(() => {
      setInputValue(globalInput, '12');
    });

    // Click Refresh -> occupancy updates, unsaved draft '12' stays intact!
    const refreshBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('刷新'),
      )[0],
      'refreshDirtyBtn',
    );
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(globalInput.value).toBe('12');

    // Save clears dirty flag -> subsequent Refresh hydrates server value (6)
    const saveConcBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('保存并发上限'),
      )[0],
      'saveDirtyConcBtn',
    );
    await act(async () => {
      saveConcBtn.click();
      await Promise.resolve();
    });
    expect(updateWorkerConcurrency).toHaveBeenCalledWith(
      expect.objectContaining({ globalMaxConcurrent: 12 }),
    );
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(globalInput.value).toBe('6');

    // 2. Client-side validation rejects reserved built-in ID, invalid ID syntax, name > 80, description > 280
    const newProfileBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('新建配置档'),
      )[0],
      'newProfileValidationBtn',
    );
    act(() => {
      newProfileBtn.click();
    });
    const idInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '配置档 ID',
      )[0],
      'valIdInput',
    );
    const nameInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '配置档名称',
      )[0],
      'valNameInput',
    );
    const descInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '配置档描述',
      )[0],
      'valDescInput',
    );
    const providerInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === 'Provider ID',
      )[0],
      'valProviderInput',
    );
    const modelInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === 'Model ID',
      )[0],
      'valModelInput',
    );
    const saveProfileBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('保存配置档'),
      )[0],
      'valSaveProfileBtn',
    );

    act(() => {
      setInputValue(providerInput, 'minimax');
      setInputValue(modelInput, 'MiniMax-M2.5');
    });

    // Reserved built-in ID
    act(() => {
      setInputValue(idInput, 'builtin:worker');
      setInputValue(nameInput, '冒充内置');
    });
    await act(async () => {
      saveProfileBtn.click();
      await Promise.resolve();
    });
    expect(updateWorkerProfiles).not.toHaveBeenCalled();
    expect(container.textContent).toContain('内置保留配置档 ID');

    // Invalid ID syntax
    act(() => {
      setInputValue(idInput, 'bad/id!');
      setInputValue(nameInput, '非法ID');
    });
    await act(async () => {
      saveProfileBtn.click();
      await Promise.resolve();
    });
    expect(updateWorkerProfiles).not.toHaveBeenCalled();
    expect(container.textContent).toContain('长度 1–64');

    // Name > 80 chars
    act(() => {
      setInputValue(idInput, 'valid-profile-id');
      setInputValue(nameInput, 'a'.repeat(81));
    });
    await act(async () => {
      saveProfileBtn.click();
      await Promise.resolve();
    });
    expect(updateWorkerProfiles).not.toHaveBeenCalled();
    expect(container.textContent).toContain('不能超过 80 个字符');

    // Description > 280 chars
    act(() => {
      setInputValue(nameInput, '合法名称');
      setInputValue(descInput, 'd'.repeat(281));
    });
    await act(async () => {
      saveProfileBtn.click();
      await Promise.resolve();
    });
    expect(updateWorkerProfiles).not.toHaveBeenCalled();
    expect(container.textContent).toContain('不能超过 280 个字符');

    act(() => root.unmount());
  });

  it('rejects invalid backendLimits/adapterLimits keys client-side and strips legacy keys on hydrate (WP-G)', async () => {
    const updateWorkerConcurrency = vi.fn().mockResolvedValue({
      ...makeSampleConcurrency(),
      globalMaxConcurrent: 6,
    });
    const bridge = {
      listWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
      updateWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
      getWorkerOccupancy: vi.fn().mockResolvedValue(makeSampleOccupancy()),
      getWorkerConcurrency: vi.fn().mockResolvedValue({
        ...makeSampleConcurrency(),
        backendLimits: { builtin: 4, 'external-acp': 2, 'external-cli': 2 },
        adapterLimits: { 'acp:gemini': 2, 'acp:claude': 2 },
      }),
      updateWorkerConcurrency,
      listWorkerAdapters: vi.fn().mockResolvedValue(makeSampleAdapters()),
    };

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <WorkersConfigPanel bridge={bridge} visible />
          </PortalContainerProvider>
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open fine-grained bucket caps collapsible
    const capsToggle = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.textContent ?? '').includes('细粒度分桶上限'),
      )[0],
      'capsToggle',
    );
    act(() => {
      capsToggle.click();
    });

    // Attempt to add removed backend key 'external-cli' under default category 'backendLimits'
    const capKeyInput = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '分桶键名',
      )[0],
      'capKeyInput',
    );
    const setCapBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && (el.textContent ?? '').trim() === '设置',
      )[0],
      'setCapBtn',
    );
    act(() => {
      setInputValue(capKeyInput, 'external-cli');
    });
    act(() => {
      setCapBtn.click();
    });
    expect(container.textContent).toContain('无效的后端分桶键「external-cli」');
    expect(container.textContent).toContain(
      'builtin、external-acp、external-native',
    );

    // Saving concurrency still succeeds without sending legacy/invalid keys!
    const saveConcBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && (el.textContent ?? '').includes('保存'),
      )[0],
      'saveConcBtn',
    );
    await act(async () => {
      saveConcBtn.click();
      await Promise.resolve();
    });
    expect(updateWorkerConcurrency).toHaveBeenCalledWith(
      expect.objectContaining({
        backendLimits: { builtin: 4, 'external-acp': 2 },
        adapterLimits: { 'acp:gemini': 2 },
      }),
    );

    act(() => root.unmount());
  });

  it('guards same-swarmId double-refresh out-of-order responses, clears snapshot immediately on switch, and avoids post-delete 404 re-select (P2 #2/#3/#4 + P3 #9)', async () => {
    const swarmA = makeSampleSummary({ id: 'sw-a', title: 'Swarm A' });
    const swarmB = makeSampleSummary({ id: 'sw-b', title: 'Swarm B' });
    const deferredA1 = createDeferred<SwarmSnapshot>();
    const deferredA2 = createDeferred<SwarmSnapshot>();
    const deferredA3 = createDeferred<SwarmSnapshot>();
    const deferredB1 = createDeferred<SwarmSnapshot>();
    let aCalls = 0;

    let sseListener: ((ev: CoreEvent) => void) | undefined;
    const subscribeSwarmEvents = vi.fn((cb: (ev: CoreEvent) => void) => {
      sseListener = cb;
      return () => {
        sseListener = undefined;
      };
    });

    const getSwarm = vi.fn((id: string) => {
      if (id === 'sw-a') {
        aCalls += 1;
        if (aCalls === 1) return deferredA1.promise;
        if (aCalls === 2) return deferredA2.promise;
        return deferredA3.promise;
      }
      return deferredB1.promise;
    });
    const deleteSwarm = vi.fn().mockResolvedValue({
      deleted: true,
      swarmId: 'sw-a',
      retainedWorktrees: [],
    });

    const bridge = {
      listSwarms: vi.fn().mockResolvedValue([swarmA, swarmB]),
      getSwarm,
      listSwarmMessages: vi.fn().mockResolvedValue([]),
      listSwarmDecisions: vi.fn().mockResolvedValue([]),
      deleteSwarm,
      listWorkerProfiles: vi
        .fn()
        .mockResolvedValue(makeSampleProfilesResponse()),
    } as unknown as BunnyBridge;

    const onSwarmsUpdated = vi.fn();
    let refreshSwarmListShouldFail = false;
    const onRefreshSwarmList = vi.fn(async () => {
      if (refreshSwarmListShouldFail) {
        throw new Error('list refresh failed');
      }
    });

    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <StatefulSwarmHarness
          initialSwarms={[swarmA, swarmB]}
          initialSwarmId="sw-a"
          bridge={bridge}
          portalLayer={portalLayer}
          subscribeSwarmEvents={subscribeSwarmEvents}
          onSwarmsUpdated={onSwarmsUpdated}
          onRefreshSwarmList={onRefreshSwarmList}
        />,
      );
      await Promise.resolve();
    });

    // Trigger a second refresh on the SAME swarmId ('sw-a') while first GET is still pending
    const refreshBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '刷新蜂群列表',
      )[0],
      'swarmRefreshBtn',
    );
    act(() => {
      refreshBtn.click();
    });
    expect(aCalls).toBe(2);

    // Second (newer) GET for 'sw-a' resolves FIRST
    await act(async () => {
      deferredA2.resolve(
        makeSampleSnapshot({
          swarm: swarmA,
          members: [
            makeSampleMember({
              id: 'mem-a-new',
              swarmId: 'sw-a',
              name: 'newer-refresh-member',
            }),
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('@newer-refresh-member');

    // First (stale) GET for 'sw-a' resolves LATE -> MUST NOT overwrite newer snapshot!
    await act(async () => {
      deferredA1.resolve(
        makeSampleSnapshot({
          swarm: swarmA,
          members: [
            makeSampleMember({
              id: 'mem-a-old',
              swarmId: 'sw-a',
              name: 'older-stale-member',
            }),
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('@newer-refresh-member');
    expect(container.textContent).not.toContain('@older-stale-member');

    // Trigger a 3rd in-flight refresh on FIRST swarm ('sw-a') AND verify propagated list refresh error surfaces panelError
    refreshSwarmListShouldFail = true;
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(aCalls).toBe(3);
    expect(container.textContent).toContain('list refresh failed');
    refreshSwarmListShouldFail = false;

    // Delete the FIRST swarm ('sw-a') while deferredA3 is still in-flight!
    // Stateful parent drops 'sw-a' immediately, advances cleanly to 'sw-b' with zero re-selection 404 on 'sw-a',
    // and rejecting the invalidated in-flight deferredA3 does NOT overwrite panelError or restore 'sw-a'.
    const aCallsBeforeDelete = getSwarm.mock.calls.filter(
      (call) => call[0] === 'sw-a',
    ).length;
    const deleteBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '删除蜂群',
      )[0],
      'deleteSwarmABtn',
    );
    act(() => {
      deleteBtn.click();
    });
    const dialog = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'deleteSwarmADialog',
    );
    const confirmDelete = must(
      findElements(
        dialog,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('确认删除'),
      )[0],
      'confirmDeleteSwarmA',
    );
    await act(async () => {
      confirmDelete.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSwarmsUpdated).toHaveBeenCalledWith([swarmB]);
    expect(container.textContent).not.toContain('@newer-refresh-member');
    const aCallsAfterDelete = getSwarm.mock.calls.filter(
      (call) => call[0] === 'sw-a',
    ).length;
    expect(aCallsAfterDelete).toBe(aCallsBeforeDelete);

    // Late 404 rejection of invalidated in-flight getSwarm('sw-a') MUST be ignored
    await act(async () => {
      deferredA3.reject(new Error('404 swarm sw-a deleted'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('404 swarm sw-a deleted');

    // An SSE member update arriving while initial GET for 'sw-b' is in-flight MUST NOT cancel initial GET!
    act(() => {
      sseListener?.({
        type: 'swarm.member.updated',
        cursor: 'ev-200',
        at: '2026-04-12T10:10:00.000Z',
        member: makeSampleMember({
          id: 'mem-b-1',
          swarmId: 'sw-b',
          name: 'member-b-sse',
        }),
      });
    });
    await act(async () => {
      deferredB1.resolve(
        makeSampleSnapshot({
          swarm: swarmB,
          members: [
            makeSampleMember({
              id: 'mem-b-1',
              swarmId: 'sw-b',
              name: 'member-b-loaded',
            }),
          ],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('@member-b-loaded');

    act(() => root.unmount());
  });

  it('enforces SwarmPanel WCAG 2.2 a11y: dialog body slot, focus restore, semantic h2->h3->h4 outline, quick-mention focus, and persistent live regions', async () => {
    const summary = makeSampleSummary({
      id: 'sw-a11y',
      title: '无障碍验收蜂群',
      members: [],
    });
    const shareMember = makeSampleMember({
      id: 'mem-a11y-1',
      swarmId: 'sw-a11y',
      name: 'reviewer',
      role: 'worker',
      workspaceKind: 'share',
      branch: 'swarm/a11y-reviewer',
      worktreePath: '/tmp/wt/reviewer',
    });
    const snapshot = makeSampleSnapshot({
      swarm: summary,
      members: [shareMember],
      messages: [],
      decisions: [],
    });

    let resolveDetail: ((value: SwarmSnapshot) => void) | null = null;
    const getSwarm = vi.fn(
      () =>
        new Promise<SwarmSnapshot>((resolve) => {
          resolveDetail = resolve;
        }),
    );
    const listWorkerProfiles = vi.fn(async () => makeSampleProfilesResponse());
    const startSwarm = vi.fn(async () => snapshot);
    const deleteSwarm = vi.fn(async () => ({
      deleted: true,
      retainedWorktrees: [],
    }));
    const postSwarmMessage = vi.fn(async () => ({
      id: 'msg-1',
      swarmId: 'sw-a11y',
      seq: 1,
      author: 'user',
      authorType: 'user' as const,
      kind: 'user' as const,
      body: '@reviewer hi',
      mentions: ['reviewer'],
      createdAt: '2026-04-12T10:15:00.000Z',
    }));

    const bridge = {
      listSwarms: vi.fn(async () => [summary]),
      getSwarm,
      listWorkerProfiles,
      startSwarm,
      deleteSwarm,
      postSwarmMessage,
      listSwarmMessages: vi.fn(async () => []),
      listSwarmDecisions: vi.fn(async () => []),
    } as unknown as BunnyBridge;

    const portalLayer = doc.createElement('div');
    doc.body.appendChild(portalLayer);
    const root = createRoot(container as unknown as Element);

    act(() => {
      root.render(
        <MotionRoot>
          <PortalContainerProvider
            container={portalLayer as unknown as HTMLElement}
          >
            <SwarmPanel
              bridge={bridge}
              swarms={[summary]}
              initialSwarmId="sw-a11y"
              onSwarmsUpdated={() => undefined}
              onClose={() => undefined}
            />
          </PortalContainerProvider>
        </MotionRoot>,
      );
    });

    // Persistent assertive error region & polite member loading region are mounted before completion
    const alertRegion = findElements(
      container,
      (el) =>
        el.getAttribute('role') === 'alert' &&
        el.getAttribute('aria-live') === 'assertive',
    )[0];
    expect(alertRegion).toBeDefined();
    expect(alertRegion?.textContent.trim()).toBe('');

    const politeLoadingRegion = findElements(
      container,
      (el) =>
        el.getAttribute('role') === 'status' &&
        el.getAttribute('aria-live') === 'polite',
    )[0];
    expect(politeLoadingRegion).toBeDefined();
    expect(politeLoadingRegion?.textContent).toContain('正在加载成员名册');

    // Resolve detail and verify semantic heading outline: h2 -> h3 -> h4
    await act(async () => {
      resolveDetail?.(snapshot);
      await Promise.resolve();
      await Promise.resolve();
    });

    const h2s = findElements(container, (el) => el.tagName === 'H2');
    const h3s = findElements(container, (el) => el.tagName === 'H3');
    const h4s = findElements(container, (el) => el.tagName === 'H4');
    expect(h2s.length).toBe(1);
    expect(h2s[0]?.textContent).toContain('无障碍验收蜂群');
    expect(h3s.some((el) => el.textContent.includes('无障碍验收蜂群'))).toBe(
      true,
    );
    expect(h4s.some((el) => el.textContent.includes('@reviewer'))).toBe(true);

    // Inline Start Swarm form focus entry and focus restoration to trigger button
    const startBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('发起蜂群'),
      )[0],
      'startSwarmBtn',
    );
    await act(async () => {
      startBtn.click();
      await Promise.resolve();
    });
    const startFormHeading = findElements(
      container,
      (el) => el.tagName === 'H3' && el.textContent.includes('发起新蜂群'),
    )[0];
    expect(startFormHeading).toBeDefined();
    const goalTextarea = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'TEXTAREA' &&
          el.getAttribute('aria-label') === '蜂群任务目标',
      )[0],
      'goalTextarea',
    );
    expect(doc.activeElement).toBe(goalTextarea);

    const cancelStartBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '取消',
      )[0],
      'cancelStartBtn',
    );
    act(() => {
      cancelStartBtn.click();
    });
    expect(doc.activeElement).toBe(startBtn);

    // Quick-mention button inserts mention AND focuses board composer textarea
    const boardTab = must(
      findElements(
        container,
        (el) =>
          el.getAttribute('role') === 'tab' &&
          el.textContent.includes('留言板'),
      )[0],
      'boardTab',
    );
    act(() => {
      boardTab.dispatchEvent({ type: 'mousedown', button: 0, bubbles: true });
      boardTab.click();
    });
    const mentionBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.trim() === '@reviewer',
      )[0],
      'mentionReviewerBtn',
    );
    const boardComposer = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'TEXTAREA' &&
          el.getAttribute('aria-label') === '发送蜂群指导消息',
      )[0],
      'boardComposer',
    );
    act(() => {
      mentionBtn.click();
    });
    expect(boardComposer.value).toContain('@reviewer');
    expect(doc.activeElement).toBe(boardComposer);

    // Delete swarm ConfirmAlertDialog keeps AlertDialogDescription plain text & renders checkbox in body slot
    const deleteBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('aria-label') === '删除蜂群',
      )[0],
      'deleteSwarmBtn',
    );
    act(() => {
      deleteBtn.click();
    });
    const dialog = must(
      findElements(
        portalLayer,
        (el) => el.getAttribute('role') === 'alertdialog',
      )[0],
      'deleteDialog',
    );
    const dialogDesc = must(
      findElements(
        dialog,
        (el) => el.getAttribute('data-slot') === 'alert-dialog-description',
      )[0],
      'dialogDesc',
    );
    const dialogBody = must(
      findElements(
        dialog,
        (el) => el.getAttribute('data-slot') === 'confirm-alert-dialog-body',
      )[0],
      'dialogBody',
    );
    expect(
      findElements(dialogDesc, (el) => el.tagName === 'INPUT').length,
    ).toBe(0);
    expect(
      findElements(dialogDesc, (el) => el.tagName === 'LABEL').length,
    ).toBe(0);
    const forceCheckbox = findElements(
      dialogBody,
      (el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'checkbox',
    )[0];
    expect(forceCheckbox).toBeDefined();

    act(() => root.unmount());
    portalLayer.parentNode?.removeChild(portalLayer);
  });

  it('enforces WorkersConfigPanel WCAG 2.2 a11y: h3 headings, OccupancyProgressBar ARIA, 24px chip targets, editor focus restore, and persistent live regions', async () => {
    const customProfile = makeSampleProfilesResponse().customProfiles[0];
    let resolveAdapters: ((value: ExternalWorkerProbePublic[]) => void) | null =
      null;
    const bridge = {
      listWorkerProfiles: vi.fn(async () => makeSampleProfilesResponse()),
      updateWorkerProfiles: vi.fn(async () => makeSampleProfilesResponse()),
      getWorkerOccupancy: vi.fn(async () => makeSampleOccupancy()),
      getWorkerConcurrency: vi.fn(async () => makeSampleConcurrency()),
      updateWorkerConcurrency: vi.fn(async () => makeSampleConcurrency()),
      listWorkerAdapters: vi.fn(
        () =>
          new Promise<ExternalWorkerProbePublic[]>((resolve) => {
            resolveAdapters = resolve;
          }),
      ),
      listRetainedWorktrees: vi.fn(async () => []),
      cleanupRetainedWorktree: vi.fn(async () => ({ cleaned: true })),
    } as unknown as BunnyBridge;

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <MotionRoot>
          <WorkersConfigPanel bridge={bridge} visible />
        </MotionRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Zero skipped h4 headings in WorkersConfigPanel & RetainedWorktreesSection; all 4 sections use h3
    expect(findElements(container, (el) => el.tagName === 'H4').length).toBe(0);
    const h3Texts = findElements(container, (el) => el.tagName === 'H3').map(
      (el) => el.textContent,
    );
    expect(h3Texts.some((t) => t.includes('8 维并发水位与配额'))).toBe(true);
    expect(h3Texts.some((t) => t.includes('工作器配置档'))).toBe(true);
    expect(h3Texts.some((t) => t.includes('外部适配器探测'))).toBe(true);
    expect(h3Texts.some((t) => t.includes('保留的独立工作树'))).toBe(true);

    // Persistent assertive error region & polite adapter probing region
    expect(
      findElements(
        container,
        (el) =>
          el.getAttribute('role') === 'alert' &&
          el.getAttribute('aria-live') === 'assertive',
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      findElements(
        container,
        (el) =>
          el.getAttribute('role') === 'status' &&
          el.getAttribute('aria-live') === 'polite' &&
          el.textContent.includes('正在探测本机已安装的外部 ACP / CLI 适配器'),
      ).length,
    ).toBe(1);

    await act(async () => {
      resolveAdapters?.([]);
      await Promise.resolve();
    });

    // Both global and per-bucket occupancy bars use OccupancyProgressBar with ARIA attributes & progress-track border
    const progressbars = findElements(
      container,
      (el) => el.getAttribute('role') === 'progressbar',
    );
    expect(progressbars.length).toBe(1 + makeSampleOccupancy().buckets.length);
    for (const bar of progressbars) {
      expect(bar.getAttribute('aria-label')).toBeTruthy();
      expect(bar.getAttribute('aria-valuemin')).toBe('0');
      expect(Number(bar.getAttribute('aria-valuemax'))).toBeGreaterThan(0);
      expect(bar.getAttribute('aria-valuenow')).not.toBeNull();
      expect(bar.className).toContain('border-progress-track');
    }

    // Open fine-grained bucket caps and check >= 24x24px remove button classes + gap-1.5 spacing
    const capsToggle = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('细粒度分桶上限'),
      )[0],
      'capsToggle',
    );
    act(() => {
      capsToggle.click();
    });
    const removeCapBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.getAttribute('aria-label') ?? '').startsWith('移除上限 '),
      )[0],
      'removeCapBtn',
    );
    expect(removeCapBtn.className).toContain('min-h-[24px]');
    expect(removeCapBtn.className).toContain('min-w-[24px]');

    // Worker Profile editor focus entry & restoration for Create (ID input) and Edit (Display Name input)
    const newProfileBtn = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'BUTTON' && el.textContent.includes('新建配置档'),
      )[0],
      'newProfileBtn',
    );
    act(() => {
      newProfileBtn.click();
    });
    const idInput = must(
      findElements(
        container,
        (el) =>
          el.tagName === 'INPUT' &&
          el.getAttribute('aria-label') === '配置档 ID',
      )[0],
      'profileIdInput',
    );
    expect(doc.activeElement).toBe(idInput);

    const cancelEditorBtn = must(
      findElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '取消',
      )[0],
      'cancelEditorBtn',
    );
    act(() => {
      cancelEditorBtn.click();
    });
    expect(doc.activeElement).toBe(newProfileBtn);

    if (customProfile) {
      const editBtn = must(
        findElements(
          container,
          (el) =>
            el.tagName === 'BUTTON' &&
            el.getAttribute('aria-label') === `编辑 ${customProfile.name}`,
        )[0],
        'editProfileBtn',
      );
      act(() => {
        editBtn.click();
      });
      const nameInput = must(
        findElements(
          container,
          (el) =>
            el.tagName === 'INPUT' &&
            el.getAttribute('aria-label') === '配置档名称',
        )[0],
        'profileNameInput',
      );
      expect(doc.activeElement).toBe(nameInput);

      const cancelEditBtn = must(
        findElements(
          container,
          (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '取消',
        )[0],
        'cancelEditBtn',
      );
      act(() => {
        cancelEditBtn.click();
      });
      expect(doc.activeElement).toBe(editBtn);
    }

    act(() => root.unmount());
  });

  it('mounts persistent debounced LiveStatusRegion in SwarmStrip and restores focus when opening/closing SwarmDetailView in App', async () => {
    vi.useFakeTimers();
    try {
      const root = createRoot(container as unknown as Element);
      act(() => {
        root.render(
          <MotionRoot>
            <SwarmStrip swarms={[]} onOpenSwarm={() => undefined} />
          </MotionRoot>,
        );
      });

      // Live region is mounted even before any active swarm exists
      const liveRegion = must(
        findElements(
          container,
          (el) =>
            el.getAttribute('role') === 'status' &&
            el.getAttribute('aria-live') === 'polite',
        )[0],
        'swarmStripLiveRegion',
      );
      expect(liveRegion.textContent.trim()).toBe('');

      // Rapid updates debounce for 1000ms
      const tick1 = makeSampleSummary({
        memberCounts: {
          total: 2,
          working: 1,
          pending: 1,
          waiting: 0,
          stopped: 0,
          killed: 0,
        },
      });
      const tick2 = makeSampleSummary({
        memberCounts: {
          total: 2,
          working: 2,
          pending: 0,
          waiting: 0,
          stopped: 0,
          killed: 0,
        },
      });
      act(() => {
        root.render(
          <MotionRoot>
            <SwarmStrip swarms={[tick1]} onOpenSwarm={() => undefined} />
          </MotionRoot>,
        );
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(liveRegion.textContent.trim()).toBe('');

      act(() => {
        root.render(
          <MotionRoot>
            <SwarmStrip swarms={[tick2]} onOpenSwarm={() => undefined} />
          </MotionRoot>,
        );
      });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(liveRegion.textContent).toContain('活跃蜂群 1 个，2 运行');

      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }

    // Verify App-level SwarmDetailView open/close focus restoration via SwarmStrip trigger
    const activeSummary = makeSampleSummary({
      id: 'sw-focus',
      title: '焦点恢复蜂群',
    });
    const shell: ShellState = {
      mode: { kind: 'bunny' },
      bunny: {
        source: { kind: 'bunny' },
        segmentId: 'bunny-1',
        status: { state: 'idle', label: '我在' },
        messages: [],
      },
      board: { tasks: [], library: [], miniapps: [] },
      details: {},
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
      },
    };
    const bridge = {
      getSnapshot: vi.fn(async () => ({ cursor: 'ev-1', state: shell })),
      subscribe: vi.fn(() => () => undefined),
      listSwarms: vi.fn(async () => [activeSummary]),
      getSwarm: vi.fn(async () => makeSampleSnapshot({ swarm: activeSummary })),
      listWorkerProfiles: vi.fn(async () => makeSampleProfilesResponse()),
      getWorkerOccupancy: vi.fn(async () => makeSampleOccupancy()),
      listSwarmMessages: vi.fn(async () => []),
      listSwarmDecisions: vi.fn(async () => []),
    } as unknown as BunnyBridge;

    (
      globalThis as unknown as { window: { tinyBunny?: BunnyBridge } }
    ).window.tinyBunny = bridge;

    const appRoot = createRoot(container as unknown as Element);
    await act(async () => {
      appRoot.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const openPanelBtn = must(
      findElements(
        container,
        (el) => el.getAttribute('data-swarm-action') === 'open-panel',
      )[0],
      'swarmStripOpenPanelBtn',
    );
    await act(async () => {
      openPanelBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const swarmPanel = must(
      findElements(
        container,
        (el) => el.getAttribute('data-slot') === 'swarm-panel',
      )[0],
      'swarmPanelInApp',
    );
    const panelH2 = must(
      findElements(swarmPanel, (el) => el.tagName === 'H2')[0],
      'swarmPanelH2',
    );
    expect(doc.activeElement).toBe(panelH2);

    const closeBtn = must(
      findElements(
        swarmPanel,
        (el) => el.getAttribute('aria-label') === '关闭蜂群面板',
      )[0],
      'closeSwarmPanelBtn',
    );
    act(() => {
      closeBtn.click();
    });
    expect(doc.activeElement).toBe(openPanelBtn);

    act(() => appRoot.unmount());
  });
});
