import { useEffect, useRef, useState } from 'react'
import { X, Plus, FileText, Palette, Globe, BookOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useWorkspaceStore, SOURCES_TAB_ID, WorkspaceTab, WorkspaceTabKind } from '../../stores/workspaceStore'
import { useSourcesStore } from '../../stores/sourcesStore'
import { IconButton } from '../ui'
import { WorkspaceTabHost } from './WorkspaceTabHost'
import { ResizeHandle } from './ResizeHandle'
import { LaunchMenu, WORKSPACE_TOOLS } from './LaunchMenu'
import { workspaceTabTitle } from './workspaceLabels'

function iconFor(kind: WorkspaceTabKind) {
  switch (kind) {
    case 'artifact': return Palette
    case 'preview': return Globe
    case 'outputs': return WORKSPACE_TOOLS[0].icon
    case 'files': return WORKSPACE_TOOLS[1].icon
    case 'sources': return WORKSPACE_TOOLS[3].icon
    default: return FileText
  }
}

function TabPill({
  active,
  Icon,
  title,
  closeLabel,
  onClick,
  onClose
}: {
  active: boolean
  Icon: React.ComponentType<any>
  title: string
  closeLabel: string
  onClick: () => void
  onClose?: (e: React.MouseEvent) => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="workspace-tab"
      aria-selected={active}
      className={[
        'group relative flex items-center gap-1.5 px-2 h-7 rounded-md cursor-pointer select-none',
        'text-sw-sm border transition-colors max-w-[180px] shrink-0',
        active
          ? 'bg-surface-0 dark:bg-surface-50 border-surface-200 text-ink-primary'
          : 'bg-transparent border-transparent text-ink-secondary hover:bg-surface-50 dark:hover:bg-surface-50/50 hover:text-ink-primary'
      ].join(' ')}
      title={title}
    >
      <Icon size={14} strokeWidth={1.75} className="shrink-0 opacity-80" />
      <span className="truncate">{title}</span>
      {onClose && (
        <span
          role="button"
          aria-label={closeLabel}
          data-testid="workspace-tab-close"
          onClick={onClose}
          className={`ml-0.5 shrink-0 hover:bg-surface-200 dark:hover:bg-surface-100 rounded p-0.5 transition-opacity flex items-center ${active ? 'opacity-60 hover:opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
        >
          <X size={11} />
        </span>
      )}
    </button>
  )
}

/** 标签栏上的「+」：点开那张菜单。菜单贴着按钮往下弹，右边放不下就往左对齐 */
function AddTabButton() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [alignRight, setAlignRight] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey) }
  }, [open])
  return (
    <div ref={wrapRef} className="relative shrink-0">
      <IconButton
        size="sm"
        label={t('shell.workspace.addTab')}
        icon={<Plus strokeWidth={1.75} />}
        active={open}
        data-testid="workspace-add-btn"
        onClick={(e) => {
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
          setAlignRight(rect.left + 232 > window.innerWidth)
          setOpen(v => !v)
        }}
      />
      {open && (
        <div className={`absolute top-full mt-1 z-50 ${alignRight ? 'right-0' : 'left-0'}`}>
          <LaunchMenu variant="popover" onPicked={() => setOpen(false)} />
        </div>
      )}
    </div>
  )
}

/**
 * 侧边面板 —— 一条标签栏：AI 做出来的成品、用户从「+」开的成果 / 文件 / 浏览器 / 资料，都是其中一页。
 * 一页都没开时，面板中间摆「+」那张菜单（WorkspaceTabHost）。
 *
 * 两种 layoutMode：
 *   - 'sidebar'（默认）：右侧固定宽度栏，左边缘 ResizeHandle 拖宽，header 右侧有关闭按钮
 *   - 'study'（Cave 模式 / 沉浸式学习）：升主舞台，flex-1 占主区，无 resize、无关闭按钮；
 *     标签栏最前面多一页常驻的资料区
 */
interface Props {
  layoutMode?: 'sidebar' | 'study'
  /** 窄窗：占满整栏（对话那一栏已经让位），不带拖宽把手。见 workspaceStore.narrow */
  fill?: boolean
}

export function WorkspacePanel({ layoutMode = 'sidebar', fill = false }: Props) {
  const { t } = useTranslation()
  const width = useWorkspaceStore(s => s.width)
  const setWidth = useWorkspaceStore(s => s.setWidth)
  const setOpen = useWorkspaceStore(s => s.setOpen)
  const tabs = useWorkspaceStore(s => s.tabs)
  const activeTabId = useWorkspaceStore(s => s.activeTabId)
  const focusTab = useWorkspaceStore(s => s.focusTab)
  const closeTab = useWorkspaceStore(s => s.closeTab)
  const sourcesCount = useSourcesStore(s => s.sources.length)

  const isStudy = layoutMode === 'study'
  // study 模式下展示 Sources pinned tab 入口（其他模式即使有 sources 也不在 header 露出）
  const showSourcesPin = isStudy

  return (
    <div
      className={[
        'relative flex flex-col bg-surface-0 dark:bg-surface-50',
        isStudy
          ? 'flex-1 min-w-0 border-r border-surface-100'
          : fill ? 'flex-1 min-w-0' : 'shrink-0 border-l border-surface-100'
      ].join(' ')}
      style={isStudy || fill ? undefined : { width }}
      data-testid="workspace-panel"
      data-fill={fill || undefined}
    >
      {/* Resize handle 仅 sidebar 模式有 —— study 模式由 chat 侧栏决定宽度；窄窗占满整栏时也没有可拖的边 */}
      {!isStudy && !fill && (
        <ResizeHandle side="left" getWidth={() => useWorkspaceStore.getState().width} setWidth={setWidth} />
      )}

      {/* 单行 header：[资料（仅学习模式）][标签…][+] ……… [×（仅侧栏模式）]
          标签多了横向滚动；「+」和 × 不跟着滚（菜单不能被滚动区裁掉） */}
      <div className={[
        'shrink-0 flex items-center gap-1 border-b border-surface-100',
        isStudy ? 'h-12 px-5' : 'h-10 pl-2 pr-1.5'
      ].join(' ')}>
        <div className="min-w-0 flex items-center gap-1 overflow-x-auto scrollbar-thin" data-testid="workspace-tab-strip">
          {showSourcesPin && (
            <TabPill
              active={activeTabId === SOURCES_TAB_ID}
              Icon={BookOpen}
              title={sourcesCount > 0 ? t('shell.workspace.sourcesWithCount', { count: sourcesCount }) : t('shell.workspace.sources')}
              closeLabel={t('shell.workspace.closeTab')}
              onClick={() => focusTab(SOURCES_TAB_ID)}
            />
          )}
          {tabs.map((tab: WorkspaceTab) => (
            <TabPill
              key={tab.id}
              active={tab.id === activeTabId}
              Icon={iconFor(tab.kind)}
              title={workspaceTabTitle(tab, t)}
              closeLabel={t('shell.workspace.closeTab')}
              onClick={() => focusTab(tab.id)}
              onClose={(e) => { e.stopPropagation(); closeTab(tab.id) }}
            />
          ))}
        </div>
        <AddTabButton />

        {/* 关闭按钮仅 sidebar 模式 —— study 模式不允许关闭主舞台 */}
        {!isStudy && (
          <IconButton
            size="sm"
            className="ml-auto"
            label={t('shell.workspace.collapsePanel')}
            icon={<X strokeWidth={1.75} />}
            onClick={() => setOpen(false)}
          />
        )}
      </div>

      <WorkspaceTabHost />
    </div>
  )
}
