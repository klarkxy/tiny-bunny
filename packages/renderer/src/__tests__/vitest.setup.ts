// Prime `react-dom` (`canUseDOM`, `isInputEventSupported`) and `@radix-ui/utils`
// (`canUseDOM`) plus standard DOM node constants before test files import them
// in Vitest's Node environment, where each suite installs its own DOM harness
// inside `beforeEach()`.
const g = globalThis as Record<string, unknown>;

if (typeof g.Node === 'undefined') {
  const DomNode = Object.assign(function DomNode() {}, {
    ELEMENT_NODE: 1,
    TEXT_NODE: 3,
    COMMENT_NODE: 8,
    DOCUMENT_NODE: 9,
    DOCUMENT_FRAGMENT_NODE: 11,
  });
  g.Node = DomNode;
}

if (typeof g.DocumentFragment === 'undefined') {
  class NodeDocumentFragment {
    nodeType = 11;
    nodeName = '#document-fragment';
    childNodes: unknown[] = [];
    appendChild<T>(child: T): T {
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T>(child: T): T {
      this.childNodes.push(child);
      return child;
    }
    removeChild<T>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      return child;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
  }
  g.DocumentFragment = NodeDocumentFragment;
}

if (typeof g.MutationObserver === 'undefined') {
  class NoopMutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  g.MutationObserver = NoopMutationObserver;
}

const prevWindow = g.window;
const prevDocument = g.document;

if (!prevWindow) {
  const stubDoc = {
    oninput: null,
    onchange: null,
    createElement: () => ({
      style: {},
      setAttribute: () => {},
      removeAttribute: () => {},
    }),
    documentElement: { style: {} },
    getElementById: () => null,
  };
  const stubWin: Record<string, unknown> = {
    document: stubDoc,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  stubWin.window = stubWin;
  stubWin.self = stubWin;
  stubWin.top = stubWin;
  g.document = stubDoc;
  g.window = stubWin;
}

await import('react-dom');
await import('radix-ui');

if (!prevWindow) {
  g.window = prevWindow;
  g.document = prevDocument;
}

export {};
