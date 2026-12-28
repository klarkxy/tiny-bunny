import { useEffect, useId, useRef, type ReactNode } from 'react'
import { hasModifierKeys } from './focus'

export interface ActionMenuProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly triggerLabel: ReactNode
  readonly triggerTitle?: string
  readonly triggerAriaLabel?: string
  readonly triggerClassName?: string
  readonly menuClassName?: string
  readonly menuAriaLabel: string
  readonly wrapperClassName?: string
  readonly children: ReactNode
}

/**
 * WAI-ARIA menu button pattern: focus entry on open, roving ArrowUp/ArrowDown/
 * Home/End navigation, Escape and outside-click dismissal, and focus return
 * to the trigger button (WCAG 2.2 SC 2.1.1, SC 4.1.2, SC 2.4.3).
 */
export function ActionMenu({
  open,
  onOpenChange,
  triggerLabel,
  triggerTitle,
  triggerAriaLabel,
  triggerClassName,
  menuClassName,
  menuAriaLabel,
  wrapperClassName,
  children,
}: ActionMenuProps) {
  const menuId = useId()
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const focusTargetRef = useRef<'first' | 'last'>('first')
  const wasOpenRef = useRef(false)

  function getMenuItems(): HTMLButtonElement[] {
    const menu = menuRef.current
    if (!menu) return []
    return Array.from(
      menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'),
    )
  }

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true
      const items = getMenuItems()
      const target =
        focusTargetRef.current === 'last' ? items[items.length - 1] : items[0]
      target?.focus()
      focusTargetRef.current = 'first'
      return
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false
      triggerRef.current?.focus()
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        onOpenChange(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || hasModifierKeys(event)) return
      if (event.defaultPrevented) return
      const wrap = wrapRef.current
      if (!wrap) return
      const targetNode = event.target instanceof Node ? event.target : null
      const activeNode = document.activeElement instanceof Node ? document.activeElement : null
      if (
        (targetNode && wrap.contains(targetNode)) ||
        (activeNode && wrap.contains(activeNode))
      ) {
        event.preventDefault()
        onOpenChange(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onOpenChange])

  return (
    <div className={wrapperClassName} ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        title={triggerTitle}
        aria-label={triggerAriaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          focusTargetRef.current = 'first'
          onOpenChange(!open)
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || hasModifierKeys(event)) return
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            focusTargetRef.current = 'first'
            if (!open) onOpenChange(true)
            else getMenuItems()[0]?.focus()
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            focusTargetRef.current = 'last'
            if (!open) onOpenChange(true)
            else {
              const items = getMenuItems()
              items[items.length - 1]?.focus()
            }
          }
        }}
      >
        {triggerLabel}
      </button>
      {open && (
        <div
          id={menuId}
          ref={menuRef}
          className={menuClassName}
          role="menu"
          aria-label={menuAriaLabel}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || hasModifierKeys(event)) return
            const items = getMenuItems()
            if (items.length === 0) return
            const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement)

            if (event.key === 'ArrowDown') {
              event.preventDefault()
              const next = currentIdx === -1 ? 0 : (currentIdx + 1) % items.length
              items[next]?.focus()
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              const next =
                currentIdx === -1 ? items.length - 1 : (currentIdx - 1 + items.length) % items.length
              items[next]?.focus()
            } else if (event.key === 'Home') {
              event.preventDefault()
              items[0]?.focus()
            } else if (event.key === 'End') {
              event.preventDefault()
              items[items.length - 1]?.focus()
            } else if (event.key === 'Tab') {
              onOpenChange(false)
            }
          }}
        >
          {children}
        </div>
      )}
    </div>
  )
}

export interface ActionMenuGroupProps {
  readonly label: string
  readonly className?: string
  readonly labelClassName?: string
  readonly children: ReactNode
}

export function ActionMenuGroup({
  label,
  className,
  labelClassName,
  children,
}: ActionMenuGroupProps) {
  const labelId = useId()
  return (
    <div role="group" aria-labelledby={labelId} className={className}>
      <span id={labelId} role="presentation" className={labelClassName}>
        {label}
      </span>
      {children}
    </div>
  )
}
