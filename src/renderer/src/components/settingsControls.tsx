import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react'

/**
 * 设置页各标签共用的几样东西，同一种控件在整个设置页只有一个样子：
 *
 * - SettingGroup：一组相关设置——上面一个小标题，下面一张卡片，行与行之间一根细线；
 * - SettingRow：一行——左边名字和一句说明，右边控件；放不下时控件自动掉到下一行；
 * - Field：表单里的一个输入项（名字在上、输入框在下），给已经在卡片里的表单用；
 * - Switch：立即生效的开关；
 * - Segmented：两三个选项里选一个（主题、动效、接口格式……）；
 * - Notice：一条状态提示（已配置 / 还没配置 / 等你确认）。
 *
 * 值全部来自 token 和 op-* 类（规范见 docs/claude/design-system.md），深浅色、字号缩放自动跟随。
 */

const FOCUS_RING = 'focus-visible:outline-none focus-visible:shadow-[var(--op-focus-ring)]'

export interface SettingGroupProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title?: ReactNode
  /** 标题右边的动作（小按钮） */
  actions?: ReactNode
  /** 卡片下面的一句补充说明 */
  footer?: ReactNode
  /** 不套卡片：内容自己就是一组卡片（如音色网格） */
  plain?: boolean
}

export function SettingGroup({ title, actions, footer, plain = false, children, className = '', ...rest }: SettingGroupProps) {
  return (
    <section className={`min-w-0 ${className}`} {...rest}>
      {(title || actions) && (
        <div className={`mb-2 flex items-center justify-between gap-3 px-1 ${actions ? 'min-h-7' : ''}`}>
          {title ? <h2 className="op-section-label min-w-0 break-words">{title}</h2> : <span />}
          {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        </div>
      )}
      {plain ? children : <div className="op-card divide-y divide-border-light overflow-hidden">{children}</div>}
      {footer && <div className="mt-2 px-1 text-sw-sm text-ink-tertiary break-words">{footer}</div>}
    </section>
  )
}

export interface SettingRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  label?: ReactNode
  description?: ReactNode
  /** 控件放在名字下面、占满整行（长输入框、列表、多行文本） */
  stacked?: boolean
}

/**
 * 宽的时候左右两栏；名字一栏至少 192px，剩下的地方放不下控件时，控件整体换到下一行。
 * 挂靠 400 宽时开关仍在右边，下拉框 / 分段选择自然变成「名字在上、控件在下」，不用另写断点。
 */
export function SettingRow({ label, description, stacked = false, children, className = '', ...rest }: SettingRowProps) {
  const text = (label || description) ? (
    <div className="min-w-0 flex-1 basis-48">
      {label && <div className="text-sw-base text-ink-primary break-words">{label}</div>}
      {description && <div className={`${label ? 'mt-0.5' : ''} text-sw-sm text-ink-secondary break-words`}>{description}</div>}
    </div>
  ) : null

  if (stacked) {
    return (
      <div className={`px-4 py-3 ${className}`} {...rest}>
        {text}
        {children && <div className={text ? 'mt-2.5' : ''}>{children}</div>}
      </div>
    )
  }
  return (
    <div className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 px-4 py-3 ${className}`} {...rest}>
      {text}
      {children && <div className="flex min-w-0 max-w-full items-center gap-2">{children}</div>}
    </div>
  )
}

/** 表单里的一项：名字在上、控件在下、提示在最下。给已经身处卡片里的表单（模型页）用。 */
export function Field({ label, hint, children, className = '' }: { label?: ReactNode; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={`min-w-0 ${className}`}>
      {label && <div className="mb-1.5 text-sw-sm font-medium text-ink-secondary">{label}</div>}
      {children}
      {hint && <div className="mt-1.5 text-sw-sm text-ink-tertiary break-words">{hint}</div>}
    </div>
  )
}

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'children'> {
  checked: boolean
  onChange: (next: boolean) => void
  /** 读屏念的名字 */
  label: string
}

/**
 * 开关：拨了就生效。role="switch" 时用 aria-checked，否则沿用 aria-pressed——
 * 各处原来用哪种就还用哪种，测试和读屏的读法都不变。
 */
export function Switch({ checked, onChange, label, role, className = '', ...rest }: SwitchProps) {
  const isSwitchRole = role === 'switch'
  return (
    <button
      type="button"
      role={role}
      aria-label={label}
      aria-checked={isSwitchRole ? checked : undefined}
      aria-pressed={isSwitchRole ? undefined : checked}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors duration-fast ease-smooth disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING} ${
        checked ? 'bg-brand-500' : 'bg-surface-200'
      } ${className}`}
      {...rest}
    >
      <span
        aria-hidden
        // 开着时轨道是强调色（深色主题下是浅的），圆钮跟着换成强调色上的字色，才看得清
        className={`absolute left-0.5 h-4 w-4 rounded-full shadow-sm transition-transform duration-fast ease-smooth ${
          checked ? 'translate-x-4 bg-[var(--sw-fg-on-accent)]' : 'translate-x-0 bg-[var(--sw-stone-0)]'
        }`}
      />
    </button>
  )
}

export interface SegmentedOption<T extends string> {
  value: T
  label: ReactNode
  /** 选项下面的一行小字（阅读密度的「14px 正文 · 12px 间距」） */
  description?: ReactNode
  testId?: string
}

/**
 * 分段选择：和输入框同高（32）、同描边；选中的那段垫一层和设置左栏选中行一样的底。
 * radio=true 时按单选组读（radiogroup / radio + aria-checked），否则是一排带 aria-pressed 的按钮。
 * 每段一样宽；窄的时候一起收窄、字在段内折行，不把整排撑出卡片。
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  radio = false,
  ariaLabel,
  fill = false,
  className = '',
  'data-testid': testId,
}: {
  value: T
  options: SegmentedOption<T>[]
  onChange: (value: T) => void
  radio?: boolean
  ariaLabel?: string
  /** 占满一整行（默认按内容宽） */
  fill?: boolean
  className?: string
  'data-testid'?: string
}) {
  return (
    <div
      role={radio ? 'radiogroup' : undefined}
      aria-label={ariaLabel}
      data-testid={testId}
      // 网格的每一列一样宽（= 最宽那一段），放不下时一起收窄、字在段内折行
      className={`${fill ? 'grid w-full' : 'inline-grid'} max-w-full grid-flow-col auto-cols-fr gap-px rounded-md border border-border-heavy bg-surface-primary p-px ${className}`}
    >
      {options.map(opt => {
        const selected = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role={radio ? 'radio' : undefined}
            aria-checked={radio ? selected : undefined}
            aria-pressed={radio ? undefined : selected}
            data-testid={opt.testId}
            onClick={() => onChange(opt.value)}
            className={`min-w-0 rounded-sm px-3 transition-colors duration-fast ease-smooth ${FOCUS_RING} ${
              opt.description ? 'py-1.5 text-left' : 'min-h-7 py-1 text-center'
            } ${
              selected
                ? 'bg-[var(--sw-list-active)] text-ink-primary'
                : 'text-ink-secondary hover:bg-[var(--sw-list-hover)] hover:text-ink-primary'
            }`}
          >
            <span className="block text-sw-sm font-medium leading-tight break-words">{opt.label}</span>
            {opt.description && (
              <span className="mt-0.5 block text-sw-xs text-ink-tertiary break-words">{opt.description}</span>
            )}
          </button>
        )
      })}
    </div>
  )
}

export type NoticeTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info'

const NOTICE_TONE: Record<NoticeTone, { box: string; icon: string }> = {
  neutral: { box: 'bg-surface-secondary', icon: 'text-ink-tertiary' },
  success: { box: 'bg-success-bg', icon: 'text-success' },
  warning: { box: 'bg-warning-bg', icon: 'text-warning' },
  danger: { box: 'bg-danger-bg', icon: 'text-danger' },
  info: { box: 'bg-info-bg', icon: 'text-info' },
}

/** 一条状态提示：底色说明轻重，字一律用正文色（彩色底上的彩色字读不清） */
export function Notice({ tone = 'neutral', icon, children, className = '', ...rest }: HTMLAttributes<HTMLDivElement> & { tone?: NoticeTone; icon?: ReactNode }) {
  const style = NOTICE_TONE[tone]
  return (
    <div className={`flex items-start gap-2 rounded-md px-3 py-2.5 text-sw-sm text-ink-primary ${style.box} ${className}`} {...rest}>
      {icon && <span className={`mt-0.5 flex shrink-0 [&>svg]:h-3.5 [&>svg]:w-3.5 ${style.icon}`}>{icon}</span>}
      <div className="min-w-0 flex-1 break-words">{children}</div>
    </div>
  )
}
