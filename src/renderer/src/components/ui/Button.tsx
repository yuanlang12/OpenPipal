import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

/**
 * 按钮。样式在 styles/components.css 的 .op-btn（规范见 docs/claude/design-system.md）。
 *
 * - primary：这一屏最主要的那个动作，一屏最多一个；
 * - secondary：描边，和 primary 并排的次要动作、独立出现的普通动作；
 * - ghost：无底，工具栏里和行内的动作；
 * - danger：删除这类不可撤销的确认。
 */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
export type ButtonSize = 'sm' | 'md' | 'lg'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  /** 文字前面的图标（16px；sm 14px） */
  icon?: ReactNode
  /** 正在处理：转圈并禁用，文字保留——宽度不跳 */
  loading?: boolean
}

// 类名必须整串写在源码里：部件层在 @layer components 里，Tailwind 只保留它在源码中扫到的类，
// 拼出来的名字（`op-btn-${variant}`）扫不到，对应的样式会整段被丢掉——描边 / 无底 / 红色按钮就没有样式了。
const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: 'op-btn-primary',
  secondary: 'op-btn-secondary',
  ghost: 'op-btn-ghost',
  danger: 'op-btn-danger',
}
const SIZE_CLASS: Record<ButtonSize, string> = { sm: 'op-btn-sm', md: '', lg: 'op-btn-lg' }

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, loading = false, disabled, className = '', children, type = 'button', ...rest },
  ref
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      data-loading={loading || undefined}
      className={`op-btn ${VARIANT_CLASS[variant]} ${SIZE_CLASS[size]} ${className}`}
      {...rest}
    >
      {loading ? <Spinner /> : icon}
      {children}
    </button>
  )
})

/** 行内的小转圈：跟着文字颜色走 */
export function Spinner({ className = '' }: { className?: string }) {
  return <span aria-hidden className={`inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-[1.5px] border-current border-t-transparent opacity-70 ${className}`} />
}
