import { useCallback, useRef } from 'react';
import {
  type ScrollToBottomOptions,
  useStickToBottom,
} from 'use-stick-to-bottom';

export interface ChatStickToBottomHandle {
  readonly scrollRef: (node: HTMLElement | null) => void;
  readonly contentRef: (node: HTMLElement | null) => void;
  readonly getScrollElement: () => HTMLElement | null;
  readonly isAtBottom: boolean;
  readonly escapedFromLock: boolean;
  readonly scrollToBottom: (options?: ScrollToBottomOptions) => void;
  readonly stopScroll: () => void;
}

function hasFullStickToBottomDom(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof ResizeObserver !== 'undefined' &&
    typeof getComputedStyle === 'function'
  );
}

/**
 * Wraps `use-stick-to-bottom` so the chat feed smoothly tracks streaming output
 * while letting users scroll up freely without being yanked back.
 * Falls back cleanly in minimal test DOMs where `ResizeObserver`/`getComputedStyle`
 * are absent.
 */
export function useChatStickToBottom(): ChatStickToBottomHandle {
  const fullDom = hasFullStickToBottomDom();
  const stick = useStickToBottom({
    initial: 'instant',
    resize: 'smooth',
  });
  const scrollElRef = useRef<HTMLElement | null>(null);
  const contentElRef = useRef<HTMLElement | null>(null);

  const setScrollRef = useCallback(
    (node: HTMLElement | null) => {
      scrollElRef.current = node;
      if (fullDom) {
        stick.scrollRef(node);
      }
    },
    [fullDom, stick.scrollRef],
  );

  const setContentRef = useCallback(
    (node: HTMLElement | null) => {
      contentElRef.current = node;
      if (fullDom) {
        stick.contentRef(node);
      }
    },
    [fullDom, stick.contentRef],
  );

  const getScrollElement = useCallback(() => scrollElRef.current, []);

  const scrollToBottom = useCallback(
    (options?: ScrollToBottomOptions) => {
      if (fullDom) {
        void stick.scrollToBottom(options);
        return;
      }
      const el = scrollElRef.current;
      if (el && typeof el.scrollTo === 'function') {
        el.scrollTo(0, el.scrollHeight);
      }
    },
    [fullDom, stick.scrollToBottom],
  );

  return {
    scrollRef: setScrollRef,
    contentRef: setContentRef,
    getScrollElement,
    isAtBottom: fullDom ? stick.isAtBottom : true,
    escapedFromLock: fullDom ? stick.escapedFromLock : false,
    scrollToBottom,
    stopScroll: stick.stopScroll,
  };
}
