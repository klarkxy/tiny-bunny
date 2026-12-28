import { useEffect, useRef, type RefObject } from 'react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function isElementVisible(el: HTMLElement): boolean {
  if (el.hidden) return false
  if (el.getAttribute('aria-hidden') === 'true') return false
  const style = window.getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  return el.getClientRects().length > 0
}

export function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return []
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  return candidates.filter(el => isElementVisible(el))
}

export function focusElementSafely(target: HTMLElement | null | undefined): boolean {
  if (!target || !target.isConnected) return false
  if (!isElementVisible(target)) return false
  try {
    target.focus({ preventScroll: false })
  } catch {
    target.focus()
  }
  return document.activeElement === target
}

export function hasModifierKeys(event: KeyboardEvent | React.KeyboardEvent): boolean {
  return event.ctrlKey || event.metaKey || event.altKey
}

/**
 * Saves the previously focused element when `active` becomes true and restores
 * focus to it (or a fallback ref) when `active` becomes false or on unmount.
 * Uses requestAnimationFrame so narrow-viewport CSS transitions (e.g. `.chat`
 * returning from `display: none` at `<= 756px`) have settled before focusing.
 */
export function useFocusRestore(
  active: boolean,
  fallbackRef?: RefObject<HTMLElement | null>,
): void {
  const openerRef = useRef<HTMLElement | null>(null)
  const wasActiveRef = useRef(false)
  const restoreRafRef = useRef<number | null>(null)

  const cancelPendingRestore = () => {
    if (restoreRafRef.current !== null) {
      window.cancelAnimationFrame(restoreRafRef.current)
      restoreRafRef.current = null
    }
  }

  useEffect(() => {
    if (active) {
      cancelPendingRestore()
      if (!wasActiveRef.current) {
        const current = document.activeElement
        openerRef.current = current instanceof HTMLElement ? current : null
        wasActiveRef.current = true
      }
      return
    }

    if (wasActiveRef.current) {
      cancelPendingRestore()
      wasActiveRef.current = false
      const target = openerRef.current
      openerRef.current = null
      restoreRafRef.current = window.requestAnimationFrame(() => {
        restoreRafRef.current = null
        if (!focusElementSafely(target)) {
          focusElementSafely(fallbackRef?.current)
        }
      })
    }
  }, [active, fallbackRef])

  useEffect(() => {
    // Cancel a pending unmount restore if React StrictMode synchronously remounts.
    cancelPendingRestore()
    return () => {
      if (!wasActiveRef.current) return
      cancelPendingRestore()
      restoreRafRef.current = window.requestAnimationFrame(() => {
        restoreRafRef.current = null
        if (!wasActiveRef.current) return
        wasActiveRef.current = false
        const target = openerRef.current
        openerRef.current = null
        if (!focusElementSafely(target)) {
          focusElementSafely(fallbackRef?.current)
        }
      })
    }
  }, [fallbackRef])
}

/**
 * Bubble-phase Escape handler scoped to `containerRef`.
 * Ignores events with modifier keys or active IME composition.
 */
export function useEscapeKey(
  active: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onEscape: () => void,
): void {
  const onEscapeRef = useRef(onEscape)
  onEscapeRef.current = onEscape

  useEffect(() => {
    if (!active) return
    const container = containerRef.current
    if (!container) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || hasModifierKeys(event)) return
      if (event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      onEscapeRef.current()
    }
    container.addEventListener('keydown', handleKeyDown)
    return () => {
      container.removeEventListener('keydown', handleKeyDown)
    }
  }, [active, containerRef])
}

/**
 * Traps Tab / Shift+Tab focus within `containerRef` while `active` is true.
 */
export function useFocusTrap(
  active: boolean,
  containerRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!active) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || hasModifierKeys(event)) return
      const container = containerRef.current
      if (!container) return
      const focusables = getFocusableElements(container)
      if (focusables.length === 0) {
        event.preventDefault()
        container.focus()
        return
      }
      const first = focusables[0]!
      const last = focusables[focusables.length - 1]!
      const current = document.activeElement
      if (event.shiftKey) {
        if (current === first || !container.contains(current)) {
          event.preventDefault()
          last.focus()
        }
      } else if (current === last || !container.contains(current)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [active, containerRef])
}
