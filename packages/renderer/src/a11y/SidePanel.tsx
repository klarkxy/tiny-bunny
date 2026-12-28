import { useEffect, useRef, type ReactNode, type RefObject } from 'react'
import { getFocusableElements, useEscapeKey, useFocusRestore } from './focus'

export interface SidePanelProps {
  readonly label: string
  readonly open?: boolean
  readonly onClose?: () => void
  readonly className?: string
  readonly returnFocusRef?: RefObject<HTMLElement | null>
  readonly children: ReactNode
}

/**
 * Named `<aside>` landmark with focus entry on open, Escape dismissal,
 * and focus restoration to the opener across desktop and narrow (`<= 756px`)
 * viewports (WCAG 2.2 SC 2.4.3 & SC 1.3.1).
 */
export function SidePanel({
  label,
  open = true,
  onClose,
  className,
  returnFocusRef,
  children,
}: SidePanelProps) {
  const asideRef = useRef<HTMLElement>(null)
  const wasOpenRef = useRef(false)

  useFocusRestore(open, returnFocusRef)
  useEscapeKey(Boolean(open && onClose), asideRef, () => {
    onClose?.()
  })

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true
      window.requestAnimationFrame(() => {
        const container = asideRef.current
        if (!container) return
        if (container.contains(document.activeElement)) return
        const focusables = getFocusableElements(container)
        if (focusables[0]) {
          focusables[0].focus()
        } else {
          container.focus()
        }
      })
    } else if (!open) {
      wasOpenRef.current = false
    }
  }, [open])

  return (
    <aside
      ref={asideRef}
      aria-label={label}
      className={className}
      hidden={!open}
      tabIndex={-1}
    >
      {children}
    </aside>
  )
}
