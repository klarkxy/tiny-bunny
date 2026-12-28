import { createContext, useContext, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { hasModifierKeys } from './focus'

interface RadioGroupContextValue {
  readonly value: string
  readonly disabled: boolean
  readonly onChange: (next: string) => void
  readonly onKeyMove: (currentValue: string, key: string) => boolean
}

const RadioGroupContext = createContext<RadioGroupContextValue | null>(null)

export interface AccessibleRadioGroupProps<T extends string> {
  readonly value: T
  readonly onChange: (next: T) => void
  readonly ariaLabel: string
  readonly disabled?: boolean
  readonly className?: string
  readonly children: ReactNode
}

/**
 * Unified WAI-ARIA `radiogroup` with roving `tabIndex` and arrow-key
 * navigation (`ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`/`Home`/`End`).
 * Supports radios distributed across nested sections (such as `<details>`).
 */
export function AccessibleRadioGroup<T extends string>({
  value,
  onChange,
  ariaLabel,
  disabled = false,
  className,
  children,
}: AccessibleRadioGroupProps<T>) {
  const groupRef = useRef<HTMLDivElement>(null)

  function getVisibleRadios(): HTMLButtonElement[] {
    const root = groupRef.current
    if (!root) return []
    return Array.from(root.querySelectorAll<HTMLButtonElement>('[role="radio"]')).filter(el => {
      if (el.disabled) return false
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0
    })
  }

  function onKeyMove(currentValue: string, key: string): boolean {
    const radios = getVisibleRadios()
    if (radios.length <= 1) return false
    const currentIdx = radios.findIndex(el => el.dataset.radioValue === currentValue)
    if (currentIdx === -1) return false

    let nextIdx: number | null = null
    if (key === 'ArrowDown' || key === 'ArrowRight') {
      nextIdx = (currentIdx + 1) % radios.length
    } else if (key === 'ArrowUp' || key === 'ArrowLeft') {
      nextIdx = (currentIdx - 1 + radios.length) % radios.length
    } else if (key === 'Home') {
      nextIdx = 0
    } else if (key === 'End') {
      nextIdx = radios.length - 1
    }

    if (nextIdx === null) return false
    const target = radios[nextIdx]
    const nextVal = target?.dataset.radioValue as T | undefined
    if (!target || !nextVal) return false
    target.focus()
    if (!disabled) {
      onChange(nextVal)
    }
    return true
  }

  return (
    <RadioGroupContext.Provider
      value={{
        value,
        disabled,
        onChange: next => onChange(next as T),
        onKeyMove,
      }}
    >
      <div ref={groupRef} role="radiogroup" aria-label={ariaLabel} className={className}>
        {children}
      </div>
    </RadioGroupContext.Provider>
  )
}

export interface AccessibleRadioProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'role' | 'aria-checked' | 'value'> {
  readonly value: string
  readonly isFallbackTabStop?: boolean
  readonly children: ReactNode
}

export function AccessibleRadio({
  value,
  isFallbackTabStop = false,
  disabled,
  onClick,
  onKeyDown,
  children,
  ...rest
}: AccessibleRadioProps) {
  const ctx = useContext(RadioGroupContext)
  if (!ctx) {
    throw new Error('AccessibleRadio must be rendered inside AccessibleRadioGroup')
  }
  const checked = ctx.value === value
  const isDisabled = Boolean(disabled || ctx.disabled)

  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      data-radio-value={value}
      tabIndex={checked || isFallbackTabStop ? 0 : -1}
      disabled={isDisabled}
      onClick={event => {
        onClick?.(event)
        if (!event.defaultPrevented && !isDisabled) {
          ctx.onChange(value)
        }
      }}
      onKeyDown={event => {
        onKeyDown?.(event)
        if (event.defaultPrevented || event.nativeEvent.isComposing || hasModifierKeys(event)) {
          return
        }
        if (ctx.onKeyMove(value, event.key)) {
          event.preventDefault()
        }
      }}
      {...rest}
    >
      {children}
    </button>
  )
}
