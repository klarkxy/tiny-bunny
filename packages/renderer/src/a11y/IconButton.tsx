import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react'

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  readonly label: string
  readonly icon: ReactNode
  readonly ref?: Ref<HTMLButtonElement>
}

/**
 * Icon-only button requiring a non-empty accessible name (`aria-label`)
 * and marking the decorative icon `aria-hidden="true"`.
 */
export function IconButton({
  label,
  icon,
  title,
  type = 'button',
  ref,
  children,
  ...rest
}: IconButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={title ?? label}
      {...rest}
    >
      <span aria-hidden="true" className="inline-flex items-center justify-center">
        {icon}
      </span>
      {children}
    </button>
  )
}
