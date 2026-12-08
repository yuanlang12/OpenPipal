import { useMemo } from 'react'
import { FolderOpen, Globe, Package, Paperclip, type LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../../stores/chatStore'
import { useWorkspaceStore, type WorkspaceTool } from '../../stores/workspaceStore'
import { detectRendererPlatform } from '../../lib/platform'
import { collectConversationSources } from './workspaceEntries'

/**
 * 侧边面板里能开的几样（对标 Claude Code 侧边面板的那张菜单）。「+」点开是它，面板一页都没开时摆的也是它。
 * 快捷键是 ⇧⌘ + 字母（Windows 上 Ctrl+Shift），App.tsx 按 WORKSPACE_TOOL_KEYS 接。
 */
export const WORKSPACE_TOOLS: ReadonlyArray<{ tool: WorkspaceTool; icon: LucideIcon; key: string }> = [
  { tool: 'outputs', icon: Package, key: 'O' },
  { tool: 'files', icon: FolderOpen, key: 'F' },
  { tool: 'browser', icon: Globe, key: 'B' },
  { tool: 'sources', icon: Paperclip, key: 'M' }
]

/** KeyboardEvent.code → 要开的那一样（按物理键认，不受输入法和大小写影响） */
export const WORKSPACE_TOOL_KEYS: Record<string, WorkspaceTool> = Object.fromEntries(
  WORKSPACE_TOOLS.map(({ tool, key }) => [`Key${key}`, tool])
)

function shortcutLabel(key: string): string {
  return detectRendererPlatform() === 'darwin' ? `⇧⌘${key}` : `Ctrl+Shift+${key}`
}

/**
 * popover：「+」下面弹出来的那张；inline：面板空着时摆在正中间（行更高、字大一档）。
 * 资料只在这条对话真有用户给的材料时出现。
 */
export function LaunchMenu({ variant, onPicked }: { variant: 'popover' | 'inline'; onPicked?: () => void }) {
  const { t } = useTranslation()
  const messages = useChatStore(s => s.messages)
  const hasSources = useMemo(() => collectConversationSources(messages).length > 0, [messages])
  const items = WORKSPACE_TOOLS.filter(item => item.tool !== 'sources' || hasSources)
  const inline = variant === 'inline'

  return (
    <div
      role="menu"
      data-testid={inline ? 'workspace-launch-empty' : 'workspace-launch-menu'}
      className={inline ? 'w-full max-w-[280px] flex flex-col gap-0.5' : 'op-menu op-pop w-56 p-1.5 flex flex-col gap-0.5'}
    >
      {items.map(({ tool, icon: Icon, key }) => (
        <button
          key={tool}
          role="menuitem"
          type="button"
          data-testid={`workspace-launch-${tool}`}
          onClick={() => { useWorkspaceStore.getState().openTool(tool); onPicked?.() }}
          className={[
            'w-full flex items-center gap-2.5 px-2.5 rounded-md text-left text-ink-primary transition-colors',
            'hover:bg-surface-100 dark:hover:bg-surface-100/60 focus-visible:outline-none focus-visible:bg-surface-100',
            inline ? 'h-10 text-sw-lg' : 'h-9 text-sw-base'
          ].join(' ')}
        >
          <Icon className={`shrink-0 text-ink-secondary ${inline ? 'h-[18px] w-[18px]' : 'h-4 w-4'}`} strokeWidth={1.75} />
          <span className="flex-1 truncate">{t(`shell.workspace.launcher.${tool}`)}</span>
          <span className="shrink-0 text-sw-xs text-ink-tertiary tabular-nums">{shortcutLabel(key)}</span>
        </button>
      ))}
    </div>
  )
}
