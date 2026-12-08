import { useState, useEffect, useMemo, useCallback, useRef, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Search, ArrowLeft, FileText, Code, ExternalLink, FolderOpen, File, Image, Download, X, GitBranch, Trash2 } from 'lucide-react'
import { Markdown } from './shared/Markdown'
import { Button, EmptyState, IconButton } from './ui'
import { toDisplayError, type DisplayError } from '../utils/mainError'
import { ItemIcon } from './icon-mark/ItemIcon'
import { BUILTIN_SKILL_ICONS } from '../../../shared/icon-mark-builtins'

/** 技能来源 —— main 侧 skills:list / skills:get-details 新增字段，标记 optional 以兼容尚未补齐该字段的返回值 */
type SkillSource = 'builtin' | 'user' | 'plugin' | 'mcp'

export interface SkillMeta { name: string; description: string; category?: string; dir: string; builtIn: boolean; enabled: boolean; mcpServer?: string; pluginName?: string; source?: SkillSource }

interface SkillFileNode {
  path: string
  name: string
  size: number
  content?: string
  isBinary?: boolean
}

interface SkillDetails {
  name: string
  description: string
  dir: string
  builtIn: boolean
  enabled: boolean
  mcpServer?: string
  pluginName?: string
  source?: SkillSource
  files: SkillFileNode[]
}

/** 技能来源判定 —— 优先用 source 字段，缺失时（如 getSkillDetails 尚未补齐）退回旧启发式 */
function skillOrigin(s: { source?: SkillSource; builtIn?: boolean; mcpServer?: string; pluginName?: string }): SkillSource {
  if (s.source) return s.source
  if (s.builtIn) return 'builtin'
  if (s.pluginName) return 'plugin'
  if (s.mcpServer) return 'mcp'
  return 'user'
}

// ======== 导入技能 ========

type ImportSourcePayload = { type: 'folder'; path: string } | { type: 'github'; url: string }
type ImportConflict = 'none' | 'user' | 'builtin' | 'plugin' | 'mcp'
interface ImportCandidate { name: string; description: string; conflict: ImportConflict }
type ImportScanResult =
  | { ok: true; scanId: string; candidates: ImportCandidate[] }
  | { ok: false; error: string }
type ImportApplyResult =
  | { ok: true; installed: string[]; skipped: string[] }
  | { ok: false; error: string }

function isMarkdownFile(filename: string): boolean {
  return filename.endsWith('.md') || filename.endsWith('.txt')
}

// 把 flat 文件列表按目录分组
function groupFilesByDir(files: SkillFileNode[]): { dir: string; files: SkillFileNode[] }[] {
  const groups = new Map<string, SkillFileNode[]>()
  for (const f of files) {
    const slash = f.path.lastIndexOf('/')
    const dir = slash >= 0 ? f.path.slice(0, slash) : ''
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir)!.push(f)
  }
  // 根目录在最前，其余按目录名排序
  const sorted = Array.from(groups.entries()).sort((a, b) => {
    if (a[0] === '') return -1
    if (b[0] === '') return 1
    return a[0].localeCompare(b[0])
  })
  return sorted.map(([dir, files]) => ({ dir, files }))
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// ======== 插件页几个标签共用的小部件 ========

/** 列表的一个样：一张描边卡片，行与行之间一条细线，悬停整行垫底色（插件 / 技能 / 工具 / 规则四个标签同一个样） */
export const LIST_CARD = 'op-card overflow-hidden divide-y divide-border'
export const LIST_ROW = 'transition-colors hover:bg-[var(--sw-list-hover)]'

/** 开关：样式是 openpipal-ds.css 里现成的 .sw-toggle（32×18），这里只补上 switch 语义和键盘聚焦环 */
export function Switch({ checked, label, onClick, disabled }: {
  checked: boolean
  label: string
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`sw-toggle ${checked ? 'on' : ''} shrink-0 focus-visible:outline-none focus-visible:[box-shadow:var(--op-focus-ring)] disabled:cursor-not-allowed disabled:opacity-50`}
    />
  )
}

/** 行内二次确认：一句问话 + 删除（红）+ 取消。删除按钮紧挨着问话（测试按这个顺序找它） */
export function ConfirmDelete({ prompt, confirmLabel, onConfirm, onCancel }: {
  prompt: string
  confirmLabel: string
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex shrink-0 items-center gap-1.5" onClick={e => e.stopPropagation()}>
      <span className="text-sw-sm text-ink-secondary">{prompt}</span>
      <Button size="sm" variant="danger" onClick={onConfirm}>{confirmLabel}</Button>
      <Button size="sm" variant="ghost" onClick={onCancel}>{t('common.actions.cancel')}</Button>
    </div>
  )
}

/** 技能的来源标签：内置 / 插件 · X / MCP · X / 自定义 */
function OriginBadge({ origin, pluginName, mcpServer, pluginTitle, mcpTitle }: {
  origin: SkillSource
  pluginName?: string
  mcpServer?: string
  pluginTitle: string
  mcpTitle: string
}) {
  const { t } = useTranslation()
  if (origin === 'builtin') return <span className="sw-badge">{t('toolsHub.badges.builtIn')}</span>
  if (origin === 'plugin') return <span className="sw-badge inline-block min-w-0 max-w-full truncate" title={pluginTitle}>{t('toolsHub.badges.pluginWithName', { name: pluginName })}</span>
  if (origin === 'mcp') return <span className="sw-badge inline-block min-w-0 max-w-full truncate" title={mcpTitle}>{t('toolsHub.badges.mcpWithName', { name: mcpServer })}</span>
  return <span className="sw-badge">{t('toolsHub.badges.custom')}</span>
}

// ======== 主组件 ========

export function SkillsHub() {
  const { t } = useTranslation()
  const [skills, setSkills] = useState<SkillMeta[]>([])
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [selectedSkill, setSelectedSkill] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(false)
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ key?: string; values?: Record<string, unknown>; raw?: string; kind: 'success' | 'error' } | null>(null)
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flashFeedback = useCallback((message: { key?: string; values?: Record<string, unknown>; raw?: string }, kind: 'success' | 'error' = 'success') => {
    setFeedback({ ...message, kind })
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current)
    feedbackTimerRef.current = setTimeout(() => setFeedback(null), 3000)
  }, [])
  useEffect(() => () => { if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current) }, [])

  const refreshSkills = useCallback(async () => {
    const list: SkillMeta[] = await window.api.listSkills()
    setSkills(list)
  }, [])

  useEffect(() => { refreshSkills().then(() => setLoading(false)).catch(() => setLoading(false)) }, [refreshSkills])

  const toggleSkill = async (name: string, currentEnabled: boolean) => {
    await window.api.setSkillDisabled(name, currentEnabled)
    await refreshSkills()
  }

  const handleDelete = useCallback(async (name: string): Promise<{ ok: boolean; error?: string }> => {
    const res = await window.api.deleteSkill(name)
    setConfirmDeleteName(null)
    if (res.ok) {
      await refreshSkills()
      flashFeedback({ key: 'toolsHub.skills.deleted', values: { name } })
    } else {
      flashFeedback(toDisplayError(res, 'toolsHub.skills.deleteFailed'), 'error')
    }
    return res
  }, [refreshSkills, flashFeedback])

  const handleImported = useCallback(async (installed: string[], skipped: string[]) => {
    setShowImport(false)
    await refreshSkills()
    flashFeedback({
      key: skipped.length > 0 ? 'toolsHub.skills.importedWithSkipped' : 'toolsHub.skills.imported',
      values: { installedCount: installed.length, skippedCount: skipped.length },
    })
  }, [refreshSkills, flashFeedback])

  const filtered = useMemo(() =>
    skills.filter(s => s.name.toLowerCase().includes(search.toLowerCase()) || s.description.toLowerCase().includes(search.toLowerCase())),
    [skills, search]
  )

  // 详情视图
  if (selectedSkill) {
    return <SkillDetailView name={selectedSkill} onBack={() => setSelectedSkill(null)} onToggle={toggleSkill} onDelete={handleDelete} />
  }

  // 列表视图
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-tertiary" />
          <input type="text" placeholder={t('toolsHub.skills.searchPlaceholder')} aria-label={t('toolsHub.skills.searchLabel')} value={search} onChange={e => setSearch(e.target.value)}
            className="op-input pl-8" />
        </div>
        <Button icon={<Download />} onClick={() => setShowImport(true)}>
          {t('toolsHub.skills.import')}
        </Button>
      </div>

      {feedback && (
        <div role="status" className={`op-enter break-words rounded-md px-3 py-2 text-sw-sm ${feedback.kind === 'error' ? 'bg-danger-bg text-danger' : 'bg-success-bg text-success'}`}>
          {feedback.raw || (feedback.key ? t(feedback.key, feedback.values) : '')}
        </div>
      )}

      <p className="text-sw-xs text-ink-tertiary">
        {t('toolsHub.skills.totalCount', { count: skills.length })}
        <span className="mx-2">·</span>
        {t('toolsHub.skills.enabledCount', { count: skills.filter(s => s.enabled).length })}
      </p>

      {loading ? (
        <p className="py-16 text-center text-sw-base text-ink-tertiary">{t('common.status.loading')}</p>
      ) : filtered.length === 0 ? (
        <EmptyState icon={<Search />} title={t('toolsHub.skills.noMatches')} />
      ) : (
        <div className={LIST_CARD}>
          {filtered.map(skill => {
            const origin = skillOrigin(skill)
            return (
            <div key={skill.name} className={`group flex items-center gap-3 px-4 py-2.5 ${LIST_ROW}`}>
              <ItemIcon {...(origin === 'builtin' ? BUILTIN_SKILL_ICONS[skill.name] : {})} seed={`skill:${skill.name}`} name={skill.name} dim={!skill.enabled} />
              <button type="button" onClick={() => setSelectedSkill(skill.name)} className="min-w-0 flex-1 rounded-sm text-left focus-visible:outline-none focus-visible:[box-shadow:var(--op-focus-ring)]">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-sw-base font-medium text-ink-primary" title={skill.name}>{skill.name}</span>
                  <OriginBadge
                    origin={origin}
                    pluginName={skill.pluginName}
                    mcpServer={skill.mcpServer}
                    pluginTitle={t('toolsHub.skills.pluginOriginTitle', { name: skill.pluginName })}
                    mcpTitle={t('toolsHub.skills.mcpOriginTitle', { name: skill.mcpServer })}
                  />
                </span>
                {skill.description && <span className="mt-0.5 block truncate text-sw-sm text-ink-secondary" title={skill.description}>{skill.description}</span>}
              </button>
              {origin === 'user' && (
                confirmDeleteName === skill.name ? (
                  <ConfirmDelete
                    prompt={t('common.confirmDelete')}
                    confirmLabel={t('common.actions.delete')}
                    onConfirm={() => { void handleDelete(skill.name) }}
                    onCancel={() => setConfirmDeleteName(null)}
                  />
                ) : (
                  <IconButton
                    size="sm"
                    icon={<Trash2 />}
                    label={t('toolsHub.skills.deleteNamed', { name: skill.name })}
                    onClick={(e) => { e.stopPropagation(); setConfirmDeleteName(skill.name); setTimeout(() => setConfirmDeleteName(n => n === skill.name ? null : n), 4000) }}
                  />
                )
              )}
              <Switch
                checked={skill.enabled}
                label={t('toolsHub.skills.toggleNamed', { name: skill.name })}
                onClick={(e) => { e.stopPropagation(); toggleSkill(skill.name, skill.enabled) }}
              />
            </div>
            )
          })}
        </div>
      )}

      <p className="text-sw-xs leading-relaxed text-ink-tertiary">
        {t('toolsHub.skills.infoPrefix')} <code className="break-all rounded-xs bg-surface-secondary px-1 py-0.5 font-mono text-ink-secondary">~/.openpipal/skills/</code> {t('toolsHub.skills.infoSuffix')}
      </p>

      {showImport && <ImportSkillsModal onClose={() => setShowImport(false)} onImported={handleImported} />}
    </div>
  )
}

// ======== 导入技能弹层 ========

function ImportSkillsModal({ onClose, onImported }: {
  onClose: () => void
  onImported: (installed: string[], skipped: string[]) => void
}) {
  const { t } = useTranslation()
  const [step, setStep] = useState<'source' | 'candidates'>('source')
  const [githubMode, setGithubMode] = useState(false)
  const [githubUrl, setGithubUrl] = useState('')
  const [scanning, setScanning] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<DisplayError | null>(null)
  const [scanId, setScanId] = useState<string | null>(null)
  const [candidates, setCandidates] = useState<ImportCandidate[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const runScan = useCallback(async (source: ImportSourcePayload) => {
    setScanning(true)
    setError(null)
    try {
      const res: ImportScanResult = await window.api.importScanSkills(source)
      if (res.ok) {
        setScanId(res.scanId)
        setCandidates(res.candidates)
        setSelected(new Set(res.candidates.filter(c => c.conflict !== 'builtin').map(c => c.name)))
        setStep('candidates')
      } else {
        setError(toDisplayError(res, 'toolsHub.skills.scanFailed'))
      }
    } catch (e) {
      setError(e instanceof Error ? { raw: e.message } : { key: 'toolsHub.skills.scanFailed' })
    } finally {
      setScanning(false)
    }
  }, [])

  const handlePickFolder = useCallback(async () => {
    const path = await window.api.selectDirectory()
    if (!path) return
    await runScan({ type: 'folder', path })
  }, [runScan])

  const handleGithubConfirm = useCallback(async () => {
    const url = githubUrl.trim()
    if (!url) return
    await runScan({ type: 'github', url })
  }, [githubUrl, runScan])

  const toggle = useCallback((name: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }, [])

  const handleApply = useCallback(async () => {
    if (!scanId) return
    const names = candidates.filter(c => selected.has(c.name)).map(c => c.name)
    if (names.length === 0) return
    const overwrite = candidates.some(c => selected.has(c.name) && c.conflict === 'user')
    setApplying(true)
    setError(null)
    try {
      const res: ImportApplyResult = await window.api.importApplySkills({ scanId, names, overwrite })
      if (res.ok) {
        onImported(res.installed, res.skipped)
      } else {
        setError(toDisplayError(res, 'toolsHub.skills.importFailed'))
      }
    } catch (e) {
      setError(e instanceof Error ? { raw: e.message } : { key: 'toolsHub.skills.importFailed' })
    } finally {
      setApplying(false)
    }
  }, [scanId, candidates, selected, onImported])

  const busy = scanning || applying

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-surface-overlay p-4" onClick={() => !busy && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby="import-skills-title" className="op-pop flex max-h-[80vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-border bg-surface-primary shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h3 id="import-skills-title" className="text-sw-base font-semibold text-ink-primary">
            {step === 'source' ? t('toolsHub.skills.import') : t('toolsHub.skills.selectToImport')}
          </h3>
          <IconButton icon={<X />} label={t('common.actions.close')} onClick={onClose} disabled={busy} />
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-3">
          {step === 'source' ? (
            <div className="space-y-2">
              <Button size="lg" icon={<FolderOpen />} onClick={handlePickFolder} disabled={busy} className="w-full justify-start">
                {t('toolsHub.skills.fromLocalFolder')}
              </Button>

              {!githubMode ? (
                <Button size="lg" icon={<GitBranch />} onClick={() => setGithubMode(true)} disabled={busy} className="w-full justify-start">
                  {t('toolsHub.skills.fromGithub')}
                </Button>
              ) : (
                <div className="op-card space-y-2 p-3">
                  <input value={githubUrl} onChange={e => setGithubUrl(e.target.value)} disabled={busy} autoFocus
                    placeholder="https://github.com/anthropics/skills"
                    className="op-input" />
                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" onClick={() => { setGithubMode(false); setGithubUrl('') }} disabled={busy}>
                      {t('common.actions.cancel')}
                    </Button>
                    <Button variant="primary" onClick={handleGithubConfirm} disabled={busy || !githubUrl.trim()}>
                      {scanning ? t('toolsHub.skills.scanning') : t('common.actions.confirm')}
                    </Button>
                  </div>
                </div>
              )}

              {scanning && !githubMode && <p className="text-sw-sm text-ink-tertiary">{t('toolsHub.skills.scanning')}</p>}
              {error && <p role="alert" className="whitespace-pre-wrap break-words text-sw-sm leading-relaxed text-danger">{error.raw || (error.key ? t(error.key, error.values) : '')}</p>}
            </div>
          ) : (
            <div className="space-y-2">
              {candidates.length === 0 ? (
                <p className="py-6 text-center text-sw-sm text-ink-tertiary">{t('toolsHub.skills.noImportCandidates')}</p>
              ) : candidates.map(c => {
                const disabled = c.conflict === 'builtin'
                return (
                  <label key={c.name}
                    className={`flex items-start gap-2.5 rounded-md border border-border p-2.5 transition-colors ${disabled ? 'opacity-50' : 'cursor-pointer hover:bg-[var(--sw-list-hover)]'}`}>
                    <input type="checkbox" checked={selected.has(c.name)} disabled={disabled} onChange={() => toggle(c.name)}
                      className="sw-checkbox mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 break-all text-sw-base font-medium text-ink-primary">{c.name}</span>
                        {c.conflict === 'builtin' && <span className="text-sw-xs text-ink-tertiary">{t('toolsHub.skills.conflicts.builtIn')}</span>}
                        {c.conflict === 'user' && <span className="text-sw-xs text-warning">{t('toolsHub.skills.conflicts.user')}</span>}
                        {c.conflict === 'plugin' && <span className="text-sw-xs text-warning">{t('toolsHub.skills.conflicts.plugin')}</span>}
                        {c.conflict === 'mcp' && <span className="text-sw-xs text-ink-tertiary">{t('toolsHub.skills.conflicts.mcp')}</span>}
                      </div>
                      {c.description && <p className="mt-0.5 line-clamp-2 text-sw-sm text-ink-secondary">{c.description}</p>}
                    </div>
                  </label>
                )
              })}
              {error && <p role="alert" className="whitespace-pre-wrap break-words text-sw-sm leading-relaxed text-danger">{error.raw || (error.key ? t(error.key, error.values) : '')}</p>}
            </div>
          )}
        </div>

        {step === 'candidates' && (
          <div className="flex shrink-0 items-center gap-2 border-t border-border px-4 py-3">
            <Button onClick={() => { setStep('source'); setError(null) }} disabled={applying}>
              {t('common.actions.back')}
            </Button>
            <Button variant="primary" onClick={handleApply} disabled={applying || selected.size === 0} className="flex-1">
              {applying ? t('toolsHub.skills.importing') : t('toolsHub.skills.importSelected', { count: selected.size })}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

// ======== 详情视图 ========

function SkillDetailView({ name, onBack, onToggle, onDelete }: {
  name: string
  onBack: () => void
  onToggle: (name: string, enabled: boolean) => Promise<void>
  onDelete: (name: string) => Promise<{ ok: boolean; error?: string }>
}) {
  const { t } = useTranslation()
  const [details, setDetails] = useState<SkillDetails | null>(null)
  const [loading, setLoading] = useState(true)
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  useEffect(() => {
    setLoading(true)
    setSelectedFile(null)
    window.api.getSkillDetails?.(name)
      .then((d: SkillDetails | null) => {
        setDetails(d)
        // 默认选中 SKILL.md
        if (d?.files.some(f => f.path === 'SKILL.md')) setSelectedFile('SKILL.md')
        setLoading(false)
      })
      .catch(() => setLoading(false))
  }, [name])

  const handleToggle = useCallback(async () => {
    if (!details) return
    await onToggle(details.name, details.enabled)
    // 刷新 enabled 状态
    const updated = await window.api.getSkillDetails?.(name)
    if (updated) setDetails(updated)
  }, [details, name, onToggle])

  const handleReveal = useCallback(async () => {
    if (!details?.dir) return
    await window.api.revealFile?.(details.dir)
  }, [details])

  const handleDeleteClick = useCallback(async () => {
    if (!details) return
    const res = await onDelete(details.name)
    if (res.ok) onBack()
    else setConfirmDelete(false)
  }, [details, onDelete, onBack])

  if (loading) return <p className="py-16 text-center text-sw-base text-ink-tertiary">{t('common.status.loading')}</p>
  if (!details) return <EmptyState title={t('toolsHub.skills.notFound')} />

  const groups = groupFilesByDir(details.files)
  const selectedNode = details.files.find(f => f.path === selectedFile)
  const origin = skillOrigin(details)

  return (
    <div className="space-y-3">
      {/* 头部：返回 + 技能名 + 开关 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <IconButton icon={<ArrowLeft />} label={t('toolsHub.skills.backToList')} onClick={onBack} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate text-sw-lg font-semibold text-ink-primary" title={details.name}>{details.name}</h3>
            <OriginBadge
              origin={origin}
              pluginName={details.pluginName}
              mcpServer={details.mcpServer}
              pluginTitle={t('toolsHub.skills.providedByPlugin', { name: details.pluginName })}
              mcpTitle={t('toolsHub.skills.providedByMcp', { name: details.mcpServer })}
            />
          </div>
          <p className="mt-0.5 line-clamp-2 text-sw-sm text-ink-secondary">{details.description}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {origin === 'user' && (
            confirmDelete ? (
              <ConfirmDelete
                prompt={t('common.confirmDelete')}
                confirmLabel={t('common.actions.delete')}
                onConfirm={() => { void handleDeleteClick() }}
                onCancel={() => setConfirmDelete(false)}
              />
            ) : (
              <IconButton
                icon={<Trash2 />}
                label={t('toolsHub.skills.deleteNamed', { name: details.name })}
                onClick={() => { setConfirmDelete(true); setTimeout(() => setConfirmDelete(false), 4000) }}
              />
            )
          )}
          <IconButton icon={<ExternalLink />} label={t('toolsHub.skills.openInFinder')} onClick={() => { void handleReveal() }} />
          <span className="ml-1 inline-flex">
            <Switch
              checked={details.enabled}
              label={t('toolsHub.skills.toggleNamed', { name: details.name })}
              onClick={() => { void handleToggle() }}
            />
          </span>
        </div>
      </div>

      {/* 文件树 */}
      <div className="op-card overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2">
          <span className="shrink-0 text-sw-xs font-medium text-ink-secondary">
            {t('toolsHub.skills.fileCount', { count: details.files.length })}
          </span>
          <span className="min-w-0 truncate font-mono text-sw-xs text-ink-tertiary" title={details.dir}>
            {details.dir?.replace(/^.*\/(resources|\.openpipal)\//, '$1/')}
          </span>
        </div>
        <div className="max-h-64 overflow-y-auto py-1">
          {groups.map(({ dir, files }) => (
            <div key={dir || '__root'}>
              {dir && (
                <div className="flex items-center gap-1.5 px-4 pb-1 pt-2 text-sw-xs font-medium text-ink-tertiary">
                  <FolderOpen className="h-3.5 w-3.5" />
                  {dir}/
                </div>
              )}
              {files.map(f => (
                <button type="button" key={f.path} onClick={() => setSelectedFile(f.path)}
                  aria-current={selectedFile === f.path ? 'true' : undefined}
                  className={`flex min-h-row w-full items-center gap-2 px-4 text-left text-sw-sm transition-colors focus-visible:outline-none focus-visible:[box-shadow:inset_0_0_0_2px_var(--sw-border-focus)] ${
                    dir ? 'pl-8' : ''
                  } ${
                    selectedFile === f.path
                      ? 'bg-[var(--sw-list-active)] text-ink-primary'
                      : 'text-ink-secondary hover:bg-[var(--sw-list-hover)]'
                  }`}>
                  {f.isBinary
                    ? <Image className="h-3.5 w-3.5 shrink-0 text-ink-tertiary" />
                    : isMarkdownFile(f.name)
                      ? <FileText className="h-3.5 w-3.5 shrink-0 text-ink-tertiary" />
                      : <Code className="h-3.5 w-3.5 shrink-0 text-ink-tertiary" />
                  }
                  <span className="flex-1 truncate font-mono">{f.name}</span>
                  <span className="shrink-0 text-sw-xs text-ink-tertiary">{formatSize(f.size)}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>

      {/* 文件内容预览 */}
      <div className="op-card overflow-hidden">
        {selectedNode ? (
          <>
            <div className="flex items-center gap-1.5 border-b border-border px-4 py-2">
              <File className="h-3.5 w-3.5 shrink-0 text-ink-tertiary" />
              <span className="min-w-0 flex-1 truncate font-mono text-sw-xs text-ink-secondary" title={selectedNode.path}>{selectedNode.path}</span>
            </div>
            <div className="max-h-[50vh] overflow-y-auto p-4">
              {selectedNode.isBinary ? (
                <p className="text-sw-sm italic text-ink-tertiary">{t('toolsHub.skills.binaryFile', { size: formatSize(selectedNode.size) })}</p>
              ) : isMarkdownFile(selectedNode.name) ? (
                <div className="prose-light text-sw-sm [&_h1]:text-sw-base [&_h2]:text-sw-base [&_h3]:text-sw-sm [&_p]:text-sw-sm">
                  <Markdown content={selectedNode.content || ''} />
                </div>
              ) : (
                <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-sw-xs leading-relaxed text-ink-secondary">
                  <code>{selectedNode.content || ''}</code>
                </pre>
              )}
            </div>
          </>
        ) : (
          <p className="py-8 text-center text-sw-sm text-ink-tertiary">
            {t('toolsHub.skills.selectFileHint')}
          </p>
        )}
      </div>
    </div>
  )
}
