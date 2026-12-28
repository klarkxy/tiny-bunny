import type { ReactNode } from 'react'

export interface LiveRegionProps {
  readonly politeness?: 'polite' | 'assertive'
  readonly role?: 'status' | 'alert' | 'log'
  readonly atomic?: boolean
  readonly visuallyHidden?: boolean
  readonly className?: string
  readonly as?: 'div' | 'output' | 'span'
  readonly children?: ReactNode
}

/**
 * Persistently mounted live region. Always stays in the DOM so assistive
 * technologies reliably announce dynamic text updates (WCAG 2.2 SC 4.1.3).
 */
export function LiveRegion({
  politeness = 'polite',
  role = politeness === 'assertive' ? 'alert' : 'status',
  atomic = true,
  visuallyHidden = false,
  className,
  as = 'div',
  children,
}: LiveRegionProps) {
  const hasContent = children !== null && children !== undefined && children !== false && children !== ''
  const resolvedClassName = visuallyHidden
    ? ['sr-only', className].filter(Boolean).join(' ')
    : hasContent
      ? className
      : ['sr-only', className].filter(Boolean).join(' ')

  if (as === 'output') {
    return (
      <output
        role={role}
        aria-live={politeness}
        aria-atomic={atomic}
        className={resolvedClassName || undefined}
      >
        {children}
      </output>
    )
  }

  if (as === 'span') {
    return (
      <span
        role={role}
        aria-live={politeness}
        aria-atomic={atomic}
        className={resolvedClassName || undefined}
      >
        {children}
      </span>
    )
  }

  return (
    <div
      role={role}
      aria-live={politeness}
      aria-atomic={atomic}
      className={resolvedClassName || undefined}
    >
      {children}
    </div>
  )
}
