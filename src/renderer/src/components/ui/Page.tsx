import type { ReactNode } from 'react'

/**
 * 一级页面的骨架：同一个页头（标题 + 一句说明 + 右侧主操作）、同一个内容宽度（最宽 960，居中）。
 * 我的 Pal / 插件 / 自动化 / 作品 / 设置都用它——以前四个页面是四种页头、三种内容宽度。
 *
 * - toolbar：页头下面、内容上面的一条（搜索框、标签页）。内容往上滚时它贴在顶上不走（.op-page-toolbar），
 *   列表再长也随时能换标签、改搜索词；
 * - wide：内容不限 960（左右分栏的页面，如设置）。
 */
export interface PageProps {
  title: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
  toolbar?: ReactNode
  wide?: boolean
  children: ReactNode
  className?: string
  'data-testid'?: string
}

export function Page({ title, subtitle, actions, toolbar, wide = false, children, className = '', ...rest }: PageProps) {
  return (
    <div className={`op-page ${className}`} data-testid={rest['data-testid']}>
      <div className="op-page-inner" style={wide ? { maxWidth: 'none' } : undefined}>
        <PageHeader title={title} subtitle={subtitle} actions={actions} />
        {toolbar && <div className="op-page-toolbar">{toolbar}</div>}
        {children}
      </div>
    </div>
  )
}

export function PageHeader({ title, subtitle, actions }: Pick<PageProps, 'title' | 'subtitle' | 'actions'>) {
  return (
    <header className="op-page-header">
      <div className="min-w-0">
        <h1 className="op-page-title">{title}</h1>
        {subtitle && <p className="op-page-subtitle">{subtitle}</p>}
      </div>
      {actions && <div className="op-page-actions">{actions}</div>}
    </header>
  )
}

/** 空状态：一个图标、一句话、（可选）一句说明和一个动作。 */
export function EmptyState({ icon, title, hint, action }: { icon?: ReactNode; title: ReactNode; hint?: ReactNode; action?: ReactNode }) {
  return (
    <div className="op-empty">
      {icon}
      <p className="op-empty-title">{title}</p>
      {hint && <p className="op-empty-hint">{hint}</p>}
      {action}
    </div>
  )
}
