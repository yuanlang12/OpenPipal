import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { FolderOpen, Folder, ChevronRight, ChevronDown, FileText, FileSpreadsheet, FilePieChart, Image as ImageIcon, FileCode2, FileJson, RefreshCw } from 'lucide-react'
import { useWorkspaceStore } from '../../../stores/workspaceStore'
import { useConversationWorkingDir } from '../../../hooks/useConversationWorkingDir'
import { IconButton, EmptyState } from '../../ui'

interface TreeNode {
  name: string
  path: string
  kind: 'file' | 'folder'
  size?: number
  mtime?: number
  ext?: string
  children?: TreeNode[]
  truncated?: boolean
}

function iconForExt(ext?: string) {
  if (!ext) return FileText
  if (['md', 'txt'].includes(ext)) return FileText
  if (['csv', 'xlsx', 'xls'].includes(ext)) return FileSpreadsheet
  if (['pptx', 'ppt', 'key'].includes(ext)) return FilePieChart
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return ImageIcon
  if (['json'].includes(ext)) return FileJson
  if (['js', 'ts', 'jsx', 'tsx', 'py', 'html', 'css', 'sh'].includes(ext)) return FileCode2
  return FileText
}

function fmtSize(b?: number) {
  if (b == null) return ''
  if (b < 1024) return `${b}B`
  if (b < 1048576) return `${(b / 1024).toFixed(1)}KB`
  return `${(b / 1048576).toFixed(1)}MB`
}

function countFiles(node: TreeNode): number {
  if (node.kind === 'file') return 1
  return (node.children || []).reduce((sum, c) => sum + countFiles(c), 0)
}

/**
 * 单个节点递归渲染 —— folder 可展开/折叠，file 点击打开预览 tab。
 */
function TreeRow({
  node,
  depth,
  expandedPaths,
  toggle,
  t,
}: {
  node: TreeNode
  depth: number
  expandedPaths: Set<string>
  toggle: (path: string) => void
  t: TFunction
}) {
  if (node.kind === 'folder') {
    const expanded = expandedPaths.has(node.path)
    const Chevron = expanded ? ChevronDown : ChevronRight
    const children = node.children || []
    const childCount = children.length
    const displayName = node.name
    return (
      <>
        <button
          onClick={() => toggle(node.path)}
          className="w-full flex items-center gap-1 py-1 text-left text-sw-sm text-ink-primary hover:bg-surface-100 dark:hover:bg-surface-100/50 transition-colors group"
          style={{ paddingLeft: `${8 + depth * 12}px`, paddingRight: 8 }}
          title={`${node.path}  ·  ${t('shell.workspace.files.folderItems', { count: childCount })}`}
        >
          <Chevron size={11} className="shrink-0 opacity-60" />
          <Folder size={13} className="shrink-0 text-surface-400 group-hover:text-brand-500 transition-colors" />
          <span className="truncate flex-1">{displayName}</span>
          {childCount > 0 && (
            <span className="text-sw-xs text-surface-400 shrink-0">{childCount}</span>
          )}
        </button>
        {expanded && children.map(c => (
          <TreeRow key={c.path} node={c} depth={depth + 1} expandedPaths={expandedPaths} toggle={toggle} t={t} />
        ))}
      </>
    )
  }
  // file
  if (node.truncated) {
    return (
      <div
        className="py-1 text-sw-xs text-surface-400 italic"
        style={{ paddingLeft: `${8 + depth * 12 + 12}px` }}
      >
        {t('shell.workspace.files.truncated')}
      </div>
    )
  }
  const Icon = iconForExt(node.ext)
  return (
    <button
      onClick={() => useWorkspaceStore.getState().openTab({
        kind: 'file',
        title: node.name,
        filePath: node.path
      })}
      className="w-full flex items-center gap-1.5 py-1 text-left text-sw-sm text-ink-primary hover:bg-surface-100 dark:hover:bg-surface-100/50 transition-colors group"
      style={{ paddingLeft: `${8 + depth * 12 + 12}px`, paddingRight: 8 }}
      title={`${node.path}\n${fmtSize(node.size)}`}
    >
      <Icon size={13} className="shrink-0 text-surface-400 group-hover:text-brand-500 transition-colors" />
      <span className="truncate flex-1">{node.name}</span>
    </button>
  )
}

/**
 * 「文件」页：这条对话的工作目录（AI 在哪干活就看哪）。和输入框上方那条目录栏是同一个目录。
 * 顶层直接列出来，子目录点了再展开；点文件在面板里开一页预览。目录有变化主进程会推过来，自己刷新。
 * 以前这里是一块独立的面板，看的是 Pal 的配置文件夹 / 全局记忆，不是干活的地方（2026-11-24 合并进标签页）。
 */
export function FilesTab() {
  const { t } = useTranslation()
  const { dir, cloud } = useConversationWorkingDir()

  const [tree, setTree] = useState<TreeNode | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set())
  const shownDir = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!dir || cloud) return
    let cancelled = false
    const dirKey = `dir:${dir}`
    const api = (window as any).api
    async function load() {
      setLoading(true)
      try {
        const result: { tree?: TreeNode; error?: string } | null = await api?.getDirTree?.(dir)
        if (cancelled) return
        setTree(result?.tree ?? null)
        setError(result?.error ?? null)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    // 换了目录才清空重来；点刷新 / 目录变化推过来时保留展开的文件夹
    if (shownDir.current !== dir) {
      shownDir.current = dir
      setTree(null)
      setExpandedPaths(new Set())
    }
    load()
    // 主进程 fs.watch 推送：目录变化即时刷新；fs.watch 有平台性怪癖，留一个低频兜底轮询
    api?.watchWorkspaceStart?.(dirKey)
    const unsubscribe = api?.onWorkspaceChanged?.((changed: string) => {
      if (changed === dirKey) load()
    })
    const timer = setInterval(load, 60000)
    return () => {
      cancelled = true
      clearInterval(timer)
      unsubscribe?.()
      api?.watchWorkspaceStop?.(dirKey)
    }
  }, [dir, cloud, reloadTick])

  const toggle = useCallback((p: string) => {
    setExpandedPaths(prev => {
      const next = new Set(prev)
      if (next.has(p)) next.delete(p); else next.add(p)
      return next
    })
  }, [])

  const totalFiles = useMemo(() => tree ? countFiles(tree) : 0, [tree])

  if (cloud) {
    return <EmptyState icon={<FolderOpen strokeWidth={1.5} />} title={t('shell.workspace.files.cloudTitle')} hint={t('shell.workspace.files.cloudHint')} />
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="workspace-files">
      <div className="h-9 shrink-0 flex items-center gap-1.5 pl-3 pr-1.5 border-b border-surface-100">
        <FolderOpen size={14} strokeWidth={1.75} className="shrink-0 text-ink-tertiary" />
        <span className="min-w-0 truncate text-sw-sm font-medium text-ink-secondary" title={dir}>{dir?.split(/[\\/]/).filter(Boolean).pop() ?? ''}</span>
        {totalFiles > 0 && <span className="shrink-0 text-sw-xs text-ink-tertiary tabular-nums">{totalFiles}</span>}
        <span className="ml-auto" />
        {dir && (
          <IconButton size="sm" label={t('shell.workspace.filePreview.revealInFinder')} icon={<FolderOpen strokeWidth={1.75} />} onClick={() => void (window as any).api?.revealFile?.(dir)} />
        )}
        <IconButton size="sm" label={t('shell.workspace.files.refresh')} icon={<RefreshCw strokeWidth={1.75} className={loading ? 'animate-spin' : ''} />} onClick={() => setReloadTick(n => n + 1)} />
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin py-1">
        {!dir || (loading && !tree) ? (
          <div className="px-3 py-2 text-sw-xs text-ink-tertiary">{t('shell.workspace.files.loading')}</div>
        ) : error ? (
          <EmptyState title={t('shell.workspace.files.cannotList')} hint={t('shell.workspace.files.cannotListHint')} />
        ) : !tree || (tree.children || []).length === 0 ? (
          <EmptyState title={t('shell.workspace.files.emptyDir')} hint={t('shell.workspace.files.emptyDirHint')} />
        ) : (
          (tree.children || []).map(c => (
            <TreeRow key={c.path} node={c} depth={0} expandedPaths={expandedPaths} toggle={toggle} t={t} />
          ))
        )}
      </div>
    </div>
  )
}
