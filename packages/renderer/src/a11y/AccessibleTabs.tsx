import { useId, useRef, type ReactNode } from 'react'
import { hasModifierKeys } from './focus'

export interface AccessibleTabItem<T extends string> {
  readonly id: T
  readonly label: ReactNode
  readonly disabled?: boolean
}

export interface AccessibleTabsProps<T extends string> {
  readonly tabs: readonly AccessibleTabItem<T>[]
  readonly value: T
  readonly onChange: (next: T) => void
  readonly ariaLabel: string
  readonly idPrefix?: string
  readonly className?: string
  readonly tabClassName?: string
}

export function getTabElementId(prefix: string, tabId: string): string {
  return `${prefix}-tab-${tabId}`
}

export function getTabPanelElementId(prefix: string, tabId: string): string {
  return `${prefix}-panel-${tabId}`
}

/**
 * WAI-ARIA tablist with roving tabIndex and ArrowLeft/ArrowRight/Home/End
 * keyboard navigation. Never sets invalid `aria-pressed` on `role="tab"`.
 */
export function AccessibleTabs<T extends string>({
  tabs,
  value,
  onChange,
  ariaLabel,
  idPrefix,
  className,
  tabClassName,
}: AccessibleTabsProps<T>) {
  const autoId = useId()
  const prefix = idPrefix ?? autoId
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({})

  const enabledTabs = tabs.filter(t => !t.disabled)

  function moveFocusTo(targetId: T) {
    onChange(targetId)
    tabRefs.current[targetId]?.focus()
  }

  return (
    <div role="tablist" aria-label={ariaLabel} className={className}>
      {tabs.map(item => {
        const selected = item.id === value
        return (
          <button
            key={item.id}
            ref={el => {
              tabRefs.current[item.id] = el
            }}
            id={getTabElementId(prefix, item.id)}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={getTabPanelElementId(prefix, item.id)}
            tabIndex={selected ? 0 : -1}
            disabled={item.disabled}
            className={tabClassName}
            onClick={() => onChange(item.id)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || hasModifierKeys(event)) return
              if (enabledTabs.length <= 1) return
              const currentIdx = enabledTabs.findIndex(t => t.id === item.id)
              if (currentIdx === -1) return

              let nextIdx: number | null = null
              if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                nextIdx = (currentIdx + 1) % enabledTabs.length
              } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                nextIdx = (currentIdx - 1 + enabledTabs.length) % enabledTabs.length
              } else if (event.key === 'Home') {
                nextIdx = 0
              } else if (event.key === 'End') {
                nextIdx = enabledTabs.length - 1
              }

              if (nextIdx !== null) {
                event.preventDefault()
                const target = enabledTabs[nextIdx]
                if (target) moveFocusTo(target.id)
              }
            }}
          >
            {item.label}
          </button>
        )
      })}
    </div>
  )
}

export interface AccessibleTabPanelProps {
  readonly idPrefix: string
  readonly tabId: string
  readonly active: boolean
  readonly className?: string
  readonly children: ReactNode
}

export function AccessibleTabPanel({
  idPrefix,
  tabId,
  active,
  className,
  children,
}: AccessibleTabPanelProps) {
  if (!active) return null
  return (
    <div
      id={getTabPanelElementId(idPrefix, tabId)}
      role="tabpanel"
      aria-labelledby={getTabElementId(idPrefix, tabId)}
      className={className}
    >
      {children}
    </div>
  )
}
