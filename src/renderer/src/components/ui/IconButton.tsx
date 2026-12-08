import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

/**
 * 图标按钮：只有图标、没有文字的动作（工具栏开关、行尾操作）。样式在 .op-icon-btn。
 * 必须给 label——它既是悬停提示，也是读屏软件念的名字。
 * active = 它控制的东西正开着（面板开关）：垫一层底，不换颜色。
 */
export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  label: string
  icon: ReactNode
  size?: 'sm' | 'md'
  active?: boolean
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, size = 'md', active, className = '', type = 'button', ...rest },
  ref
) {
  return (
    <button
      ref={ref}
      type={type}
      title={label}
      aria-label={label}
      aria-pressed={active === undefined ? undefined : active}
      className={`op-icon-btn ${size === 'sm' ? 'op-icon-btn-sm' : ''} ${className}`}
      {...rest}
    >
      {icon}
    </button>
  )
})
