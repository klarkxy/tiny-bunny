import {
  AnimatePresence,
  domAnimation,
  domLayout,
  type FeatureBundle,
  LazyMotion,
  MotionConfig,
  m,
  type Transition,
} from 'motion/react';
import type { ReactNode } from 'react';
import { cn } from './utils';

export const MOTION_SPRING_PILL: Transition = {
  type: 'spring',
  stiffness: 460,
  damping: 34,
  mass: 0.78,
};

export const MOTION_EASE_OUT: Transition = {
  duration: 0.17,
  ease: [0.22, 1, 0.36, 1],
};

export const MOTION_CARD_TRANSITION: Transition = {
  duration: 0.18,
  ease: [0.22, 1, 0.36, 1],
};

const INSTANT_TRANSITION: Transition = {
  duration: 0,
};

export const MOTION_CARD_INITIAL = { opacity: 0, y: 7, scale: 0.99 } as const;
export const MOTION_CARD_ANIMATE = { opacity: 1, y: 0, scale: 1 } as const;
export const MOTION_CARD_EXIT = { opacity: 0, y: -4, scale: 0.99 } as const;

export const MOTION_PANEL_INITIAL = { opacity: 0, y: 5 } as const;
export const MOTION_PANEL_ANIMATE = { opacity: 1, y: 0 } as const;
export const MOTION_PANEL_EXIT = { opacity: 0, y: 3 } as const;

export const MOTION_FLOAT_INITIAL = { opacity: 0, y: 8, scale: 0.96 } as const;
export const MOTION_FLOAT_ANIMATE = { opacity: 1, y: 0, scale: 1 } as const;
export const MOTION_FLOAT_EXIT = { opacity: 0, y: 6, scale: 0.96 } as const;

export function hasMotionDomGlobals(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof HTMLElement !== 'undefined' &&
    typeof Element !== 'undefined'
  );
}

export function resolveTransition(transition: Transition): Transition {
  return hasMotionDomGlobals() ? transition : INSTANT_TRANSITION;
}

/**
 * In real Electron/Chromium DOMs, `domLayout` (`domAnimation` + `layout` without drag/pan)
 * powers smooth shared-element `layoutId` spring indicators. In minimal headless DOM shims
 * lacking `getComputedStyle`/`getBoundingClientRect`, fall back to `domAnimation` so
 * `<LazyMotion strict>` stays crash-free.
 */
function resolveMotionFeatures(): FeatureBundle {
  const hasLayoutDomApis =
    hasMotionDomGlobals() &&
    typeof window.getComputedStyle === 'function' &&
    typeof document !== 'undefined' &&
    typeof document.body?.getBoundingClientRect === 'function';
  return hasLayoutDomApis ? domLayout : domAnimation;
}

export function MotionRoot({ children }: { readonly children: ReactNode }) {
  return (
    <LazyMotion features={resolveMotionFeatures()} strict>
      <MotionConfig
        reducedMotion="user"
        transition={hasMotionDomGlobals() ? undefined : INSTANT_TRANSITION}
      >
        {children}
      </MotionConfig>
    </LazyMotion>
  );
}

export function MotionPresence({
  children,
  initial = false,
  mode,
}: {
  readonly children: ReactNode;
  readonly initial?: boolean;
  readonly mode?: 'sync' | 'wait' | 'popLayout';
}) {
  if (!hasMotionDomGlobals()) {
    return <>{children}</>;
  }
  return (
    <AnimatePresence initial={initial} mode={mode}>
      {children}
    </AnimatePresence>
  );
}

export function MotionTabPill({
  layoutId,
  className,
}: {
  readonly layoutId: string;
  readonly className?: string;
}) {
  return (
    <m.span
      layoutId={layoutId}
      className={cn('motion-tab-pill', className)}
      transition={resolveTransition(MOTION_SPRING_PILL)}
      aria-hidden="true"
    />
  );
}

export function MotionSwitchPill({
  layoutId,
  className,
}: {
  readonly layoutId: string;
  readonly className?: string;
}) {
  return (
    <m.span
      layoutId={layoutId}
      className={cn('motion-switch-pill', className)}
      transition={resolveTransition(MOTION_SPRING_PILL)}
      aria-hidden="true"
    />
  );
}
