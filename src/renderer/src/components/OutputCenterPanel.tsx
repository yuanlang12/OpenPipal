import { FileText, FolderOutput, Globe, Image as ImageIcon, Loader2, Palette, RefreshCw, Search } from 'lucide-react'
import { EmptyState, IconButton, Page } from './ui'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAppStore } from '../stores/appStore'
import { useChatStore } from '../stores/chatStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { useTranslation } from 'react-i18next'
import { formatByteSize, formatRecentTimestamp } from '../i18n/formatters'
import { openOutputFile } from '../utils/openInWorkspace'

type ArtifactHistoryEntry = {
  id: string
  type: string
  title: string
  conversationId: string
  conversationTitle: string
  updatedAt: number
  thumbnail?: string
}

type FileHistoryEntry = {
  name: string
  path: string
  size: number
  updatedAt: number
  ext: string
  /** team = 团队共享文件夹里的成果，workspaceName 是团队名 */
  scope: 'global' | 'agent' | 'team'
  workspaceId?: string
  workspaceName?: string
}

type LibraryEntry =
  | ({ kind: 'artifact' } & ArtifactHistoryEntry)
  | ({ kind: 'file' } & FileHistoryEntry)

function iconForFile(entry: FileHistoryEntry) {
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(entry.ext)) return ImageIcon
  if (['html', 'htm'].includes(entry.ext)) return Globe
  return FileText
}

/**
 * 全局作品：只在用户主动打开时读跨会话历史。
 * 它与会话右侧的“输出”完全分开，避免当前任务被其他 Agent 的文件污染。
 */
export function OutputCenterPanel() {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage || i18n.language
  const [artifacts, setArtifacts] = useState<ArtifactHistoryEntry[]>([])
  const [files, setFiles] = useState<FileHistoryEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')

  const refresh = useCallback(async () => {
    setLoading(true)
    const api = window.api
    try {
      const [artifactResult, fileResult] = await Promise.all([
        api?.listArtifactHistory?.(undefined, 200),
        api?.listOutputHistory?.()
      ])
      setArtifacts(Array.isArray(artifactResult) ? artifactResult : [])
      setFiles(Array.isArray(fileResult) ? fileResult : [])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const entries = useMemo<LibraryEntry[]>(() => {
    const keyword = query.trim().toLowerCase()
    const merged: LibraryEntry[] = [
      ...artifacts.map(item => ({ ...item, kind: 'artifact' as const })),
      ...files.map(item => ({ ...item, kind: 'file' as const }))
    ].sort((a, b) => b.updatedAt - a.updatedAt)
    if (!keyword) return merged
    return merged.filter(entry => {
      const haystack = entry.kind === 'artifact'
        ? `${entry.title} ${entry.conversationTitle}`
        : `${entry.name} ${entry.workspaceName || ''} ${t(`outputCenter.scope.${entry.scope}`)}`
      return haystack.toLowerCase().includes(keyword)
    })
  }, [artifacts, files, query, i18n.resolvedLanguage, i18n.language, t])

  const openEntry = async (entry: LibraryEntry): Promise<void> => {
    if (entry.kind === 'file') {
      // 团队的成果里有网页 / 演示这类工作区看不了的：照成果卡的规矩开（看不了的交给系统默认程序），不离开这一页
      if (entry.scope === 'team' && !/\.(md|markdown|txt|pdf|png|jpe?g|gif|webp|svg|csv|json)$/i.test(entry.path)) { openOutputFile(entry.path); return }
      useAppStore.getState().setActiveView('chat')
      useWorkspaceStore.getState().openTab({ kind: 'file', title: entry.name, filePath: entry.path })
      return
    }
    await useChatStore.getState().switchConversation(entry.conversationId)
    useAppStore.getState().setActiveView('chat')
    useWorkspaceStore.getState().openTab({
      kind: 'artifact',
      title: entry.title || t('outputCenter.fallback.untitled'),
      artifactId: entry.id
    })
  }

  return (
    <Page
      data-testid="output-center"
      title={t('outputCenter.title')}
      subtitle={t('outputCenter.description')}
      actions={(
        <IconButton
          icon={<RefreshCw className={loading ? 'animate-spin' : ''} />}
          label={t('outputCenter.refresh')}
          onClick={() => { void refresh() }}
        />
      )}
      toolbar={(
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-tertiary" />
          <input
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={t('outputCenter.searchPlaceholder')}
            aria-label={t('outputCenter.searchPlaceholder')}
            data-testid="output-center-search"
            className="op-input pl-8"
          />
        </div>
      )}
    >
      {loading && entries.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-14 text-sw-sm text-ink-tertiary"><Loader2 className="h-4 w-4 animate-spin" />{t('outputCenter.loading')}</div>
      ) : entries.length === 0 ? (
        <EmptyState icon={query ? <Search /> : <FolderOutput />} title={query ? t('outputCenter.empty.search') : t('outputCenter.empty.default')} />
      ) : (
        <div className="op-card divide-y divide-border overflow-hidden">
          {entries.map(entry => {
            const Icon = entry.kind === 'artifact' ? Palette : iconForFile(entry)
            const title = entry.kind === 'artifact' ? entry.title || t('outputCenter.fallback.untitled') : entry.name
            const subtitle = entry.kind === 'artifact'
              ? entry.conversationTitle || t('outputCenter.fallback.originalConversation')
              : entry.scope === 'agent'
                ? `${entry.workspaceName || t('outputCenter.fallback.agent')} · ${formatByteSize(entry.size, locale)}`
                : entry.scope === 'team'
                  ? `${t('outputCenter.scope.team')} · ${entry.workspaceName || ''} · ${formatByteSize(entry.size, locale)}`
                  : `${t('outputCenter.scope.global')} · ${formatByteSize(entry.size, locale)}`
            return (
              <button
                type="button"
                key={entry.kind === 'artifact' ? `artifact:${entry.id}` : `file:${entry.path}`}
                onClick={() => { void openEntry(entry) }}
                data-testid="output-center-item"
                className="group flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-[var(--sw-list-hover)] focus-visible:outline-none focus-visible:[box-shadow:inset_0_0_0_2px_var(--sw-border-focus)]"
                title={title}
              >
                {entry.kind === 'artifact' && entry.thumbnail ? (
                  <img src={entry.thumbnail} alt="" className="h-8 w-12 shrink-0 rounded-md border border-border object-cover" draggable={false} />
                ) : (
                  <div className="flex h-8 w-12 shrink-0 items-center justify-center rounded-md bg-surface-secondary">
                    <Icon className="h-4 w-4 text-ink-tertiary transition-colors group-hover:text-ink-secondary" />
                  </div>
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sw-base font-medium text-ink-primary">{title}</span>
                  <span className="mt-0.5 block truncate text-sw-sm text-ink-secondary">{subtitle}</span>
                </span>
                <span className="shrink-0 text-sw-xs text-ink-tertiary">{formatRecentTimestamp(entry.updatedAt, locale)}</span>
              </button>
            )
          })}
        </div>
      )}
    </Page>
  )
}
