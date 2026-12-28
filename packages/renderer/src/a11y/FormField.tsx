import { useId, type ReactNode } from 'react'

export interface FormFieldControlProps {
  readonly id: string
  readonly 'aria-describedby'?: string
  readonly 'aria-invalid'?: true
}

export interface FormFieldProps {
  readonly label: string
  readonly hiddenLabel?: boolean
  readonly hint?: string
  readonly error?: string | null
  readonly className?: string
  readonly labelClassName?: string
  readonly children: (props: FormFieldControlProps) => ReactNode
}

/**
 * Binds a persistent `<label htmlFor>`, optional visible format hint via
 * `aria-describedby`, and `aria-invalid` error message (WCAG 2.2 SC 3.3.1 & 3.3.2).
 */
export function FormField({
  label,
  hiddenLabel = false,
  hint,
  error,
  className,
  labelClassName,
  children,
}: FormFieldProps) {
  const id = useId()
  const hintId = `${id}-hint`
  const errorId = `${id}-error`

  const describedByParts: string[] = []
  if (hint) describedByParts.push(hintId)
  if (error) describedByParts.push(errorId)

  const controlProps: FormFieldControlProps = {
    id,
    ...(describedByParts.length > 0 ? { 'aria-describedby': describedByParts.join(' ') } : {}),
    ...(error ? { 'aria-invalid': true } : {}),
  }

  return (
    <div className={className ? `form-field ${className}` : 'form-field'}>
      <label
        htmlFor={id}
        className={hiddenLabel ? 'sr-only' : labelClassName}
        style={hiddenLabel ? undefined : { minHeight: 'auto', marginTop: 0 }}
      >
        {label}
      </label>
      {children(controlProps)}
      {hint && (
        <small id={hintId} className="form-field-hint">
          {hint}
        </small>
      )}
      {error && (
        <small id={errorId} className="form-field-error" role="alert">
          {error}
        </small>
      )}
    </div>
  )
}
