import { useEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { getFocusableElements, useEscapeKey, useFocusRestore } from './focus'

export interface InlineConfirmProps {
  readonly label: string
  readonly open?: boolean
  readonly onCancel?: () => void
  readonly className?: string
  readonly style?: CSSProperties
  readonly returnFocusRef?: RefObject<HTMLElement | null>
  readonly autoFocusFirst?: boolean
  readonly role?: 'region' | 'group'
  readonly children: ReactNode
}

/**
 * Accessible inline panel, editor, or confirmation swap wrapper.
 * Moves focus into the inline container on mount, supports Escape dismissal,
 * and restores focus to the triggering element on close (WCAG 2.2 SC 2.4.3).
 */
export function InlineConfirm({
  label,
  open = true,
  onCancel,
  className,
  style,
  returnFocusRef,
  autoFocusFirst = true,
  role = 'region',
  children,
}: InlineConfirmProps) {
  const containerRef = useRef<HTMLDivElement>(null)

  useFocusRestore(open, returnFocusRef)
  useEscapeKey(Boolean(open && onCancel), containerRef, () => {
    onCancel?.()
  })

  useEffect(() => {
    if (!open || !autoFocusFirst) return
    const container = containerRef.current
    if (!container) return
    if (container.contains(document.activeElement)) return
    const focusables = getFocusableElements(container)
    if (focusables[0]) {
      focusables[0].focus()
    } else {
      container.focus()
    }
  }, [open, autoFocusFirst])

  if (!open) return null

  return (
    <div
      ref={containerRef}
      role={role}
      aria-label={label}
      className={className}
      style={style}
      tabIndex={-1}
    >
      {children}
    </div>
  )
}
