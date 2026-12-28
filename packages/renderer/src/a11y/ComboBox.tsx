import { useId } from 'react'

export function getComboBoxOptionId(listboxId: string, optionKey: string): string {
  const safeKey = optionKey.replace(/[^a-zA-Z0-9_-]/gu, '_')
  return `${listboxId}-opt-${safeKey}`
}

export interface UseComboBoxOptions {
  readonly open: boolean
  readonly activeOptionKey?: string
}

export interface UseComboBoxResult {
  readonly listboxId: string
  readonly activeDescendantId?: string
  readonly inputProps: {
    readonly role: 'combobox'
    readonly 'aria-autocomplete': 'list'
    readonly 'aria-expanded': boolean
    readonly 'aria-controls': string
    readonly 'aria-activedescendant'?: string
  }
}

/**
 * Shared WAI-ARIA combobox helper for composer inputs + roving option listboxes
 * (WCAG 2.2 SC 4.1.2 & SC 2.1.1).
 */
export function useComboBox({ open, activeOptionKey }: UseComboBoxOptions): UseComboBoxResult {
  const listboxId = useId()
  const activeDescendantId =
    open && activeOptionKey ? getComboBoxOptionId(listboxId, activeOptionKey) : undefined

  return {
    listboxId,
    activeDescendantId,
    inputProps: {
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': open,
      'aria-controls': listboxId,
      ...(activeDescendantId ? { 'aria-activedescendant': activeDescendantId } : {}),
    },
  }
}
