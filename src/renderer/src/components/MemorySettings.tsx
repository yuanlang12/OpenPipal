/**
 * MemorySettings — 全局记忆管理面板
 * 设置页的"记忆"tab，展示/管理 ~/.openpipal/memory/global/ 下的记忆文件。
 */

import { useState, useEffect, useCallback } from 'react'
import { Trash2, RefreshCw, ChevronRight, FolderOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { formatLocaleDate, formatRelativeTime } from '../i18n/formatters'
import { Button, Collapse, EmptyState, IconButton, PageHeader } from './ui'
import { Notice, SettingGroup, SettingRow, Switch } from './settingsControls'

interface MemoryHeader {
  filename: string
  filePath: string
  mtimeMs: number
  name: string | null
  description: string | null
  type: string | undefined
}

interface MemoryFile {
  name: string
  description: string
  type: string
  scope: string
  content: string
  filename: string
  created: string
  updated: string
}

// 类型标签走语义色：用户=信息、反馈=提醒、项目=成功；引用和认不出的类型用中性底
const NEUTRAL_TYPE_COLOR = 'bg-[var(--sw-list-active)] text-ink-secondary'
const TYPE_LABELS: Record<string, { labelKey: string; color: string }> = {
  user: { labelKey: 'settings.memory.types.user', color: 'bg-info-bg text-info' },
  feedback: { labelKey: 'settings.memory.types.feedback', color: 'bg-warning-bg text-warning' },
  project: { labelKey: 'settings.memory.types.project', color: 'bg-success-bg text-success' },
  reference: { labelKey: 'settings.memory.types.reference', color: NEUTRAL_TYPE_COLOR },
}

type DreamResult =
  | { kind: 'applied'; count: number; summary: string }
  | { kind: 'clean' }
  | { kind: 'error' }

export function MemorySettings() {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage || i18n.language
  const [memories, setMemories] = useState<MemoryHeader[]>([])
  const [archived, setArchived] = useState<MemoryHeader[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [expandedFile, setExpandedFile] = useState<string | null>(null)
  const [expandedContent, setExpandedContent] = useState<MemoryFile | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [autoEnabled, setAutoEnabled] = useState(true)
  const [globalDir, setGlobalDir] = useState('')
  const [dreaming, setDreaming] = useState(false)
  const [dreamResult, setDreamResult] = useState<DreamResult | null>(null)
  const [loading, setLoading] = useState(true)

  const loadMemories = useCallback(async () => {
    setLoading(true)
    try {
      const [list, config, arch] = await Promise.all([
        window.api.listGlobalMemories(),
        window.api.getMemoryConfig(),
        window.api.listArchivedMemories?.() ?? []
      ])
      setMemories(list || [])
      setArchived(arch || [])
      setAutoEnabled(config.autoMemoryEnabled)
      setGlobalDir(config.globalDir)
    } catch (err) {
      console.warn('[MemorySettings] 加载失败:', err)
    }
    setLoading(false)
  }, [])

  useEffect(() => { loadMemories() }, [loadMemories])

  const handleExpand = useCallback(async (header: MemoryHeader) => {
    if (expandedFile === header.filePath) {
      setExpandedFile(null)
      setExpandedContent(null)
      return
    }
    setExpandedFile(header.filePath)
    try {
      const mem = await window.api.readMemory(header.filePath)
      setExpandedContent(mem)
    } catch {
      setExpandedContent(null)
    }
  }, [expandedFile])

  const handleDelete = useCallback(async (filePath: string) => {
    await window.api.deleteMemory(filePath)
    setConfirmDelete(null)
    setExpandedFile(null)
    setExpandedContent(null)
    loadMemories()
  }, [loadMemories])

  const handleRestore = useCallback(async (filePath: string) => {
    await window.api.restoreMemory?.(filePath)
    loadMemories()
  }, [loadMemories])

  const handleToggleAuto = useCallback(async () => {
    const newVal = !autoEnabled
    setAutoEnabled(newVal)
    await window.api.setMemoryConfig(newVal)
  }, [autoEnabled])

  const handleDream = useCallback(async () => {
    setDreaming(true)
    setDreamResult(null)
    try {
      const result = await window.api.forceDream()
      setDreamResult(
        result.actionsApplied > 0
          ? { kind: 'applied', count: result.actionsApplied, summary: result.summary }
          : { kind: 'clean' }
      )
      loadMemories()
    } catch {
      setDreamResult({ kind: 'error' })
    }
    setDreaming(false)
  }, [loadMemories])

  return (
    <div>
      <PageHeader title={t('settings.memory.title')} />

      <div className="space-y-6">
        {/* 自动记忆开关 */}
        <SettingGroup>
          <SettingRow label={t('settings.memory.auto.title')} description={t('settings.memory.auto.description')}>
            <Switch
              role="switch"
              checked={autoEnabled}
              onChange={() => { void handleToggleAuto() }}
              label={t('settings.memory.auto.title')}
            />
          </SettingRow>
        </SettingGroup>

        {/* 记忆列表 */}
        <SettingGroup
          plain
          title={t('settings.memory.globalCount', { count: memories.length })}
          actions={
            <Button
              variant="ghost"
              size="sm"
              onClick={handleDream}
              disabled={dreaming}
              icon={<RefreshCw className={dreaming ? 'animate-spin' : ''} />}
            >
              {dreaming ? t('settings.memory.dream.organizing') : t('settings.memory.dream.organizeNow')}
            </Button>
          }
        >
          {/* Dream 结果提示 */}
          {dreamResult && (
            <Notice tone={dreamResult.kind === 'error' ? 'danger' : 'info'} className="op-enter mb-3">
              {dreamResult.kind === 'applied'
                ? t('settings.memory.dream.applied', {
                    count: dreamResult.count,
                    summary: dreamResult.summary,
                  })
                : dreamResult.kind === 'clean'
                  ? t('settings.memory.dream.clean')
                  : t('settings.memory.dream.error')}
            </Notice>
          )}

          {loading ? (
            <div className="op-card py-8 text-center text-sw-sm text-ink-tertiary">{t('settings.memory.loading')}</div>
          ) : memories.length === 0 ? (
            <div className="op-card">
              <EmptyState
                title={t('settings.memory.empty.title')}
                hint={t('settings.memory.empty.description')}
              />
            </div>
          ) : (
            <div className="op-card divide-y divide-border-light overflow-hidden">
              {memories.map(mem => {
                const isExpanded = expandedFile === mem.filePath
                const typeInfo = TYPE_LABELS[mem.type || '']
                const typeLabel = typeInfo ? t(typeInfo.labelKey) : mem.type || '?'
                const typeColor = typeInfo?.color || NEUTRAL_TYPE_COLOR

                return (
                  <div key={mem.filePath}>
                    <div className="group flex items-center gap-1 pr-2 transition-colors duration-fast ease-smooth hover:bg-[var(--sw-list-hover)]">
                      <button
                        type="button"
                        onClick={() => handleExpand(mem)}
                        aria-expanded={isExpanded}
                        className="min-w-0 flex-1 py-3 pl-4 pr-1 text-left focus-visible:outline-none focus-visible:shadow-[var(--op-focus-ring)]"
                      >
                        <div className="flex items-center gap-2">
                          <ChevronRight
                            className={`h-3.5 w-3.5 shrink-0 text-ink-tertiary transition-transform duration-fast ease-smooth ${isExpanded ? 'rotate-90' : ''}`}
                          />
                          <span className="min-w-0 flex-1 truncate text-sw-base text-ink-primary">
                            {mem.name || mem.filename}
                          </span>
                          <span className={`shrink-0 rounded-sm px-1.5 py-0.5 text-sw-xs font-medium ${typeColor}`}>
                            {typeLabel}
                          </span>
                          <span className="shrink-0 whitespace-nowrap text-right text-sw-sm text-ink-tertiary">
                            {formatRelativeTime(mem.mtimeMs, locale)}
                          </span>
                        </div>
                        {mem.description && (
                          <p className="mt-0.5 truncate pl-[22px] text-sw-sm text-ink-secondary">
                            {mem.description}
                          </p>
                        )}
                      </button>
                      {/* 删除：悬停才出；第一下变成「确认」，3 秒不点自己退回去 */}
                      <div className="shrink-0 opacity-0 transition-opacity duration-fast group-hover:opacity-100 focus-within:opacity-100">
                        {confirmDelete === mem.filePath ? (
                          <Button
                            variant="danger"
                            size="sm"
                            onClick={() => handleDelete(mem.filePath)}
                          >
                            {t('settings.memory.confirmDelete')}
                          </Button>
                        ) : (
                          <IconButton
                            size="sm"
                            label={t('common.actions.delete')}
                            icon={<Trash2 />}
                            onClick={() => {
                              setConfirmDelete(mem.filePath)
                              setTimeout(() => setConfirmDelete(null), 3000)
                            }}
                          />
                        )}
                      </div>
                    </div>

                    {/* 展开内容 */}
                    {isExpanded && expandedContent && (
                      <div className="op-enter border-t border-border-light bg-surface-secondary px-4 py-3">
                        <pre className="whitespace-pre-wrap font-sans text-sw-sm leading-relaxed text-ink-primary">
                          {expandedContent.content}
                        </pre>
                        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sw-xs text-ink-tertiary">
                          <span>{t('settings.memory.created', {
                            date: formatLocaleDate(expandedContent.created, locale),
                          })}</span>
                          <span>{t('settings.memory.updated', {
                            date: formatLocaleDate(expandedContent.updated, locale),
                          })}</span>
                          <span>{expandedContent.filename}</span>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </SettingGroup>

        {/* 已归档记忆 */}
        {archived.length > 0 && (
          <SettingGroup>
            <button
              type="button"
              onClick={() => setShowArchived(v => !v)}
              aria-expanded={showArchived}
              className="w-full px-4 py-3 text-left transition-colors duration-fast ease-smooth hover:bg-[var(--sw-list-hover)] focus-visible:outline-none focus-visible:bg-[var(--sw-list-hover)]"
            >
              <div className="flex items-center gap-2">
                <ChevronRight
                  className={`h-3.5 w-3.5 shrink-0 text-ink-tertiary transition-transform duration-fast ease-smooth ${showArchived ? 'rotate-90' : ''}`}
                />
                <span className="text-sw-base text-ink-primary">
                  {t('settings.memory.archived.count', { count: archived.length })}
                </span>
              </div>
              <p className="mt-0.5 pl-[22px] text-sw-sm text-ink-secondary">
                {t('settings.memory.archived.description')}
              </p>
            </button>

            <Collapse open={showArchived}>
              <div className="divide-y divide-border-light border-t border-border-light">
                {archived.map(mem => {
                  const typeInfo = TYPE_LABELS[mem.type || '']
                  const typeLabel = typeInfo ? t(typeInfo.labelKey) : mem.type || '?'
                  const typeColor = typeInfo?.color || NEUTRAL_TYPE_COLOR
                  return (
                    <div key={mem.filePath} className="flex items-center gap-2 py-2 pl-4 pr-2">
                      <span className="min-w-0 flex-1 truncate text-sw-base text-ink-secondary">
                        {mem.name || mem.filename}
                      </span>
                      <span className={`shrink-0 rounded-sm px-1.5 py-0.5 text-sw-xs font-medium ${typeColor}`}>
                        {typeLabel}
                      </span>
                      <span className="shrink-0 whitespace-nowrap text-right text-sw-sm text-ink-tertiary">
                        {formatRelativeTime(mem.mtimeMs, locale)}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => handleRestore(mem.filePath)}
                      >
                        {t('settings.memory.archived.restore')}
                      </Button>
                    </div>
                  )
                })}
              </div>
            </Collapse>
          </SettingGroup>
        )}

        {/* 存储路径 */}
        {globalDir && (
          <div className="flex items-center gap-1.5 text-sw-sm text-ink-tertiary">
            <FolderOpen className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate font-mono">{globalDir.replace(/^\/Users\/[^/]+/, '~')}</span>
          </div>
        )}
      </div>
    </div>
  )
}
