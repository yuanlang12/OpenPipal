import type { ReactNode } from 'react'

/**
 * 「需要你」卡的外形：AI 停下来等人的时候，输入框正上方出现的那一张卡。全 App 只有这一种
 * （样式在 styles/components.css 的 .op-needs，规范见 docs/claude/design-system.md §5）。
 *
 *   头部：图标 + 一句话说清要你决定什么（+ 一行说明）+ 右边的小字（还有几件）
 *   内容：要执行的东西 / 选项 / 要填的几项（问卷只在这里留一行入口，题在面板里整页填）
 *   底部：actions = 主操作那一组，靠右、永远排在一起；lead = 次要的（都由你定 / 本次对话都允许）或一句提示，靠左。
 *         窄窗放不下时是 actions 整组换到下一行，不会把「允许」单独挤下去
 *
 * tone：warning = 要你点头的动作；danger = 不可逆的动作；neutral = 提问。只换图标那一小块的颜色，卡本身不变色。
 */
export type NeedsTone = 'neutral' | 'warning' | 'danger'

interface NeedsCardProps {
  /** permission / choice / form / questions —— 写进 data-kind，验收脚本和测试用它认卡 */
  kind: string
  tone?: NeedsTone
  icon: ReactNode
  title: string
  description?: ReactNode
  meta?: ReactNode
  /** 底部靠左：次要动作，或一句提示 */
  lead?: ReactNode
  /** 底部靠右：主操作那一组（主操作放最后） */
  actions?: ReactNode
  children?: ReactNode
}

export function NeedsCard({ kind, tone = 'neutral', icon, title, description, meta, lead, actions, children }: NeedsCardProps) {
  return (
    <section className="op-needs op-enter" data-tone={tone} data-kind={kind} data-testid="needs-you-card" aria-label={title}>
      <header className="op-needs-head">
        <span className="op-needs-icon" aria-hidden>{icon}</span>
        <div className="op-needs-heading">
          <h3 className="op-needs-title">{title}</h3>
          {description ? <p className="op-needs-desc">{description}</p> : null}
        </div>
        {meta ? <span className="op-needs-meta" data-testid="needs-you-meta">{meta}</span> : null}
      </header>
      {children ? <div className="op-needs-body">{children}</div> : null}
      {lead || actions ? (
        <footer className="op-needs-foot">
          {lead ? <div className="op-needs-foot-lead">{lead}</div> : null}
          {actions ? <div className="op-needs-foot-actions">{actions}</div> : null}
        </footer>
      ) : null}
    </section>
  )
}
