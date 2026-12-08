/**
 * TeamInspector — 项目设置页：盖在对话那一列上的一整页（总览那一列留着），从总览右上的齿轮进，点「完成」回对话。
 *
 * 所见即磁盘——team.md（声明 + 章程）、频道、memory/、rules/、shared/，从上到下一段一组；
 * 记忆、规则、共享文件点一行就地展开看内容。章程在这里改（只有人能改；AI 只能写 memory/ 与 shared/，见 pi-security 的团队写边界）。
 * 项目记忆是 AI 做任务时自己记的，主人点开一条能改（原文整份）能删（进废纸篓）——对照 Claude Projects 的 Project settings > Memory。
 * 自动化不在这里：它是"项目在做的事"，列在总览的「自动化」页。
 */
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, ExternalLink } from 'lucide-react'
import { Markdown } from './shared/Markdown'
import { MarkStudioAffordance, TeamAvatar, useAgentMarkStudio } from './agent-mark'
import { parseFrontmatter } from '../../../shared/frontmatter'
import { useChatStore } from '../stores/chatStore'
import { useAgentStore, type TeamStatus } from '../stores/agentStore'
import { displayModelEntryName, displayModelGroupLabel } from '../utils/modelDisplay'
import { TeamCloudRows } from './TeamCloudHost'
import { SETTINGS_BUTTON, SETTINGS_CANCEL, SETTINGS_SELECT, SETTINGS_TEXT_BUTTON } from './teamSettingsStyles'

interface TeamDetail {
  id: string
  name: string
  tier: string
  status?: TeamStatus
  channels: string[]
  teamMd: string
  charter: string
  dir: string
  sharedDir: string
  memories: Array<{ name: string; content: string }>
  rules: string[]
  sharedFiles: string[]
  /** 项目的代码仓库（tools/config.json 的 workingDir 是个 git 仓库时）：在哪、主人那份当前在哪条分支 */
  repo?: { dir: string; branch?: string }
}

const DECLARATION_LABEL_KEYS: Record<string, string> = {
  tier: 'teamInspector.declarations.tier',
  'handoff-budget': 'teamInspector.declarations.handoffBudget'
}

/**
 * 章程那一段的声明列表里不列的：名字在页头，任务的模型和思考深度在「模型」那一段，暂停 / 归档在最底下那一段；
 * 老团队 team.md 里还留着的组长 / 成员两行也不列——2026-12-01 起项目里只有一个 AI，这两行谁都不读了
 */
const HIDDEN_DECLARATIONS = ['name', 'thread-model', 'thread-effort', 'status', 'lead', 'members']
/** 任务的思考深度能选的档（team.md 里手写了 max 也认，见下面的 effortOptions） */
const THREAD_EFFORTS = ['off', 'low', 'medium', 'high']

const TEXT_EXT = /\.(md|txt|json|ts|js|mjs|cjs|yml|yaml|csv|html|css|py|sh)(\.off)?$/i

function splitFrontmatter(content: string): { declarations: Array<[string, string]>; body: string } {
  const { frontmatter, body } = parseFrontmatter(content)
  return { declarations: Object.entries(frontmatter).map(([k, v]) => [k, String(v)]), body }
}

/** 改 team.md 里的一条声明，别的行原样不动；value 为 null 就把这一条删掉 */
function setDeclaration(md: string, key: string, value: string | null): string {
  const lines = md.split('\n')
  const end = lines[0]?.trim() === '---' ? lines.findIndex((line, i) => i > 0 && line.trim() === '---') : -1
  if (end === -1) return value === null ? md : `---\n${key}: ${value}\n---\n\n${md}`
  const at = lines.findIndex((line, i) => i > 0 && i < end && new RegExp(`^${key}\\s*:`).test(line))
  if (value === null) { if (at !== -1) lines.splice(at, 1) }
  else if (at !== -1) lines[at] = `${key}: ${value}`
  else lines.splice(end, 0, `${key}: ${value}`)
  return lines.join('\n')
}

export function TeamInspector({ teamId, channel, onClose }: { teamId: string; channel?: string | null; onClose?: () => void }) {
  const { t } = useTranslation()
  const [team, setTeam] = useState<TeamDetail | null>(null)
  const [loading, setLoading] = useState(true)
  /** 展开着的行：memory:<名字> / file:<相对路径> */
  const [expanded, setExpanded] = useState<string | null>(null)
  const [fileContent, setFileContent] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  /** 正在改的那条团队记忆（原文整份，含开头的声明）；正在等确认删除的那条 */
  const [memoryEdit, setMemoryEdit] = useState<{ name: string; text: string } | null>(null)
  const [memoryDeleting, setMemoryDeleting] = useState<string | null>(null)
  const [repoError, setRepoError] = useState<string | null>(null)
  /** 手上有没存的字（章程或某条记忆）：这时磁盘变了也不重读，免得把正在打的字冲掉 */
  const drafting = editing || memoryEdit !== null
  /** 「任务用的模型」的选项：和输入框模型列表同一个出口（内置的只给"内置模型"） */
  const [models, setModels] = useState<Array<{ id: string; name: string; builtin?: boolean; providerName?: string }>>([])
  const { openMarkStudio, markStudio } = useAgentMarkStudio()
  /** 在云端电脑上跑：本机这份停着，暂停 / 归档那一段不摆（要回来走「搬回本机」） */
  const onCloud = useAgentStore(s => !!s.teams.find(x => x.id === teamId)?.cloud)

  useEffect(() => {
    window.api.getAvailableModels?.().then((ms: typeof models) => { if (Array.isArray(ms)) setModels(ms) }).catch(() => {})
  }, [])

  const load = useCallback(async () => {
    try {
      setTeam((await window.api.getTeam?.(teamId)) ?? null)
    } catch {
      setTeam(null)
    } finally {
      setLoading(false)
    }
  }, [teamId])

  useEffect(() => {
    setLoading(true)
    setExpanded(null)
    setEditing(false)
    setMemoryEdit(null)
    setMemoryDeleting(null)
    void load()
  }, [teamId, load])
  // 这一页是磁盘的镜子：主进程一说"这个项目的目录变了"（改名 / 写章程、项目记忆落盘）就重读，
  // 对话跑完再兜底读一遍（AI 用 write 直接放进 shared/ 的文件没有变更事件）；正在改章程时不打断
  const streaming = useChatStore(s => s.isStreaming)
  useEffect(() => {
    if (!streaming && !drafting) void load()
  }, [streaming]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => window.api.onTeamChanged?.((id: string) => {
    if (id === teamId && !drafting) void load()
  }), [teamId, drafting, load])

  const expandedFile = expanded?.startsWith('file:') ? expanded.slice(5) : null
  useEffect(() => {
    if (!expandedFile || !TEXT_EXT.test(expandedFile)) { setFileContent(null); return }
    let cancelled = false
    setFileContent(null)
    window.api.readTeamFile?.(teamId, expandedFile)
      .then((content: string | null) => { if (!cancelled) setFileContent(content) })
      .catch(() => { if (!cancelled) setFileContent(null) })
    return () => { cancelled = true }
  }, [expandedFile, teamId])

  const startEdit = (): void => { setDraft(team?.teamMd ?? ''); setEditing(true) }
  const save = async (): Promise<void> => {
    if (!team) return
    setSaving(true)
    try {
      await window.api.writeTeamMd?.(team.id, draft)
      setEditing(false)
      await load()
    } finally {
      setSaving(false)
    }
  }
  /** 「模型」那一段：只改 team.md 里的这一条声明，选「跟主对话一样」就删掉它 */
  const saveDeclaration = async (key: string, value: string | null): Promise<void> => {
    if (!team) return
    setSaving(true)
    try {
      await window.api.writeTeamMd?.(team.id, setDeclaration(team.teamMd, key, value))
      await load()
    } finally {
      setSaving(false)
    }
  }

  /** 选 / 换 / 不用代码仓库：选的时候主进程弹系统的文件夹选择框，不合格的回原因 */
  const setRepo = async (action: 'pick' | 'clear'): Promise<void> => {
    if (!team) return
    setSaving(true)
    setRepoError(null)
    try {
      const result = await window.api.setTeamRepo?.(team.id, action)
      if (result && !result.ok) setRepoError(result.error)
      else await load()
    } finally {
      setSaving(false)
    }
  }

  /** 改一条团队记忆：原文整份写回，主进程重建索引 */
  const saveMemory = async (): Promise<void> => {
    if (!team || !memoryEdit) return
    setSaving(true)
    try {
      await window.api.saveTeamMemory?.(team.id, memoryEdit.name, memoryEdit.text)
      setMemoryEdit(null)
      await load()
    } finally {
      setSaving(false)
    }
  }
  /** 删一条团队记忆：文件进系统废纸篓 */
  const removeMemory = async (name: string): Promise<void> => {
    if (!team) return
    setSaving(true)
    try {
      await window.api.removeTeamMemory?.(team.id, name)
      setMemoryDeleting(null)
      setExpanded(null)
      await load()
    } finally {
      setSaving(false)
    }
  }

  /** 暂停 / 归档 / 恢复（null）：主进程改 team.md 的 status，并把正在跑的停下；这一页随 team:changed 重读 */
  const setStatus = async (status: TeamStatus | null): Promise<void> => {
    if (!team) return
    setSaving(true)
    try {
      await useAgentStore.getState().setTeamStatus(team.id, status)
      await load()
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return <div className="h-full flex items-center justify-center text-sw-sm text-surface-400">{t('teamInspector.loading')}</div>
  }
  if (!team) {
    return <div className="h-full flex items-center justify-center text-sw-sm text-surface-400">{t('teamInspector.loadError')}</div>
  }

  const charterLines = team.charter.split('\n').length
  const { declarations, body } = splitFrontmatter(team.teamMd)
  const shownDeclarations = declarations.filter(([key]) => !HIDDEN_DECLARATIONS.includes(key))
  // 任务的模型 / 思考深度：team.md 里没写、写的预设已经删了、写了认不出的档位，都显示成「跟主对话一样」
  const declared = Object.fromEntries(declarations)
  const threadModel = models.some(m => m.id === declared['thread-model']) ? declared['thread-model'] : ''
  const effortRaw = (declared['thread-effort'] ?? '').toLowerCase()
  const effortOptions = effortRaw === 'max' ? [...THREAD_EFFORTS, 'max'] : THREAD_EFFORTS
  const threadEffort = effortOptions.includes(effortRaw) ? effortRaw : ''
  const modelGroups = Array.from(new Set(models.map(m => m.providerName || '')))
  // 两个下拉一样宽，左边缘对齐；模型名太长时收起状态里截掉，展开看得全

  // 一段一组：小标题 + 一块圆角的行列表（行与行之间一条细线）+ 可选的一行说明
  const section = (label: string, children: React.ReactNode, action?: React.ReactNode, footer?: string) => (
    <section className="mb-7">
      <div className="mb-1.5 flex items-center px-1">
        <h2 className="flex-1 text-sw-sm font-medium text-surface-400">{label}</h2>
        {action}
      </div>
      <div className="rounded-lg border border-surface-100 bg-surface-0 dark:bg-surface-50 divide-y divide-surface-100">{children}</div>
      {footer && <p className="mt-1.5 px-1 text-sw-sm text-surface-400">{footer}</p>}
    </section>
  )
  const emptyRow = (text: string) => <p className="px-4 py-3 text-sw-sm text-surface-300">{text}</p>
  /** 点一行就地展开看内容；再点收起 */
  const disclosure = (key: string, label: string, content: () => React.ReactNode) => {
    const open = expanded === key
    return (
      <div key={key}>
        <button
          onClick={() => { setExpanded(open ? null : key); setMemoryEdit(null); setMemoryDeleting(null) }}
          aria-expanded={open}
          data-testid="team-settings-row"
          className="w-full flex items-center gap-2 px-4 py-2.5 text-left text-sw-base text-surface-700 hover:bg-surface-50 transition-colors"
        >
          <span className="flex-1 truncate">{label}</span>
          <ChevronRight className={`h-3.5 w-3.5 shrink-0 text-surface-300 transition-transform duration-200 ${open ? 'rotate-90' : ''}`} />
        </button>
        {open && <div className="px-4 pb-3 pt-1" data-testid="team-settings-row-content">{content()}</div>}
      </div>
    )
  }
  const fileBody = (name: string): React.ReactNode =>
    !TEXT_EXT.test(name)
      ? <p className="text-sw-sm text-surface-300">{t('teamInspector.notText')}</p>
      : name.endsWith('.md')
        ? <div className="prose-light text-sw-sm [&_p]:text-sw-sm"><Markdown content={fileContent ?? ''} /></div>
        : <pre className="text-sw-xs font-mono text-surface-600 whitespace-pre-wrap break-words">{fileContent ?? ''}</pre>
  // 没有这条通道（浏览器插件里）就只能看
  const canEditMemory = !!window.api.saveTeamMemory

  return (
    <div className="flex flex-col h-full" data-testid="team-inspector">
      {/* 头部：团队 mark（可捏）+ 名字 + 在访达里看 + 完成 */}
      <div className="shrink-0 pt-6 px-8 pb-4 border-b border-surface-100 flex items-center gap-3">
        <span className="relative grid h-10 w-10 place-items-center shrink-0">
          <TeamAvatar teamId={team.id} size={34} />
          <MarkStudioAffordance size={16} label={t('teamInspector.actions.markEntry')} onClick={() => openMarkStudio({ scope: 'team', roleName: team.id, displayName: team.name })} />
        </span>
        <div className="flex-1 min-w-0">
          <h1 className="text-sw-xl font-bold text-surface-700 tracking-tight truncate" data-testid="team-inspector-name">
            {team.name}{channel ? <span className="text-surface-400 font-normal"> › {channel}</span> : null}
          </h1>
          <p className="text-sw-base text-surface-400 mt-0.5 truncate" title={team.dir}>{t('teamOverview.settings')}</p>
        </div>
        <button onClick={() => { void window.api.revealFile?.(`${team.dir}/team.md`) }} className="p-2 rounded-md hover:bg-surface-100 transition-colors" title={t('teamInspector.actions.revealInFinder')} aria-label={t('teamInspector.actions.revealInFinder')}>
          <ExternalLink className="w-4 h-4 text-surface-400" />
        </button>
        {onClose && (
          <button onClick={onClose} data-testid="team-settings-done" className="px-4 py-2 rounded-md bg-brand-500 text-ink-on-accent font-medium text-sw-base shadow-sm hover:bg-brand-600 transition-colors">
            {t('teamOverview.done')}
          </button>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-8 py-6">
        <div className="max-w-2xl">
          {section(t('teamInspector.charter'), (
            <div className="px-4 py-3" data-testid="team-inspector-team-md">
              {editing ? (
                <textarea
                  value={draft}
                  onChange={e => setDraft(e.target.value)}
                  data-testid="team-md-editor"
                  className="w-full h-72 rounded-md border border-surface-200 bg-surface-0 p-2 text-sw-sm font-mono text-surface-700 outline-none focus:border-brand-300"
                />
              ) : (
                <>
                  {/* 声明照人话写：权限写档位的名字；原文在「编辑」里 */}
                  {shownDeclarations.length > 0 && (
                    <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sw-sm" data-testid="team-md-declarations">
                      {shownDeclarations.map(([key, value]) => {
                        const label = DECLARATION_LABEL_KEYS[key] ? t(DECLARATION_LABEL_KEYS[key]) : key
                        const shown = key === 'tier' ? t(`chat.permissionTier.tiers.${value}.label`, { defaultValue: value })
                          : key === 'handoff-budget' && value === 'off' ? t('teamInspector.declarations.unlimited')
                          : value
                        return [
                          <dt key={`${key}-k`} className="text-surface-400 whitespace-nowrap">{label}</dt>,
                          <dd key={`${key}-v`} className="text-surface-600 break-words">{shown}</dd>
                        ]
                      })}
                    </dl>
                  )}
                  {charterLines > 200 && (
                    <p className="mb-2 text-sw-sm text-amber-600" data-testid="team-charter-long">{t('teamInspector.charterLong', { count: charterLines })}</p>
                  )}
                  <div className="prose-light text-sw-base [&_h1]:text-sw-base [&_h2]:text-sw-base [&_h3]:text-sw-base [&_p]:text-sw-base">
                    <Markdown content={body} />
                  </div>
                </>
              )}
            </div>
          ), editing ? (
            <span className="flex items-center gap-3">
              <button onClick={() => setEditing(false)} className={SETTINGS_CANCEL}>{t('teamInspector.actions.cancel')}</button>
              <button onClick={() => { void save() }} disabled={saving} data-testid="team-md-save" className={SETTINGS_TEXT_BUTTON}>{t('teamInspector.actions.save')}</button>
            </span>
          ) : (
            <button onClick={startEdit} data-testid="team-md-edit" className={SETTINGS_TEXT_BUTTON}>{t('teamInspector.actions.edit')}</button>
          ))}

          {/* 代码仓库：选了以后，任务各在仓库的一份副本和分支上改（main/team-repo.ts）；路径就是项目工具边界里的 workingDir */}
          {section(t('teamInspector.sections.repo'), (
            <>
              <div className="flex items-center gap-3 px-4 py-2.5" data-testid="team-repo-row">
                {team.repo ? (
                  <div className="flex-1 min-w-0" title={team.repo.dir}>
                    <p className="truncate text-sw-base text-surface-700" data-testid="team-repo-name">
                      {team.repo.dir.split(/[\\/]/).filter(Boolean).pop()}
                      {team.repo.branch && <span className="text-surface-400"> · {team.repo.branch}</span>}
                    </p>
                    <p className="truncate text-sw-sm text-surface-400">{team.repo.dir}</p>
                  </div>
                ) : (
                  <span className="flex-1 text-sw-base text-surface-300">{t('teamInspector.repo.none')}</span>
                )}
                {window.api.setTeamRepo && (
                  <span className="flex shrink-0 items-center gap-3">
                    {team.repo && <button onClick={() => { void setRepo('clear') }} disabled={saving} data-testid="team-repo-clear" className={SETTINGS_CANCEL}>{t('teamInspector.repo.clear')}</button>}
                    <button onClick={() => { void setRepo('pick') }} disabled={saving} data-testid="team-repo-pick" className={SETTINGS_TEXT_BUTTON}>{t(team.repo ? 'teamInspector.repo.change' : 'teamInspector.repo.pick')}</button>
                  </span>
                )}
              </div>
              {repoError && <p className="px-4 py-2.5 text-sw-sm text-red-500" data-testid="team-repo-error">{repoError}</p>}
            </>
          ), undefined, t('teamInspector.repo.hint'))}

          {/* 主对话开出来的任务用什么模型、想多深：写进 team.md 的 thread-model / thread-effort；改章程原文时先别动这里（保存会互相盖掉） */}
          {section(t('teamInspector.sections.model'), (
            <>
              <label className="flex items-center gap-3 px-4 py-2.5">
                <span className="flex-1 truncate text-sw-base text-surface-700">{t('teamInspector.model.threadModel')}</span>
                <select value={threadModel} onChange={e => { void saveDeclaration('thread-model', e.target.value || null) }} disabled={saving || editing} data-testid="team-thread-model" className={SETTINGS_SELECT}>
                  <option value="">{t('teamInspector.model.sameAsMain')}</option>
                  {modelGroups.map(group => (
                    <optgroup key={group || '__ungrouped__'} label={displayModelGroupLabel(group, models.find(m => (m.providerName || '') === group)?.builtin, t)}>
                      {models.filter(m => (m.providerName || '') === group).map(m => <option key={m.id} value={m.id}>{displayModelEntryName(m, t)}</option>)}
                    </optgroup>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-3 px-4 py-2.5">
                <span className="flex-1 truncate text-sw-base text-surface-700">{t('teamInspector.model.threadEffort')}</span>
                <select value={threadEffort} onChange={e => { void saveDeclaration('thread-effort', e.target.value || null) }} disabled={saving || editing} data-testid="team-thread-effort" className={SETTINGS_SELECT}>
                  <option value="">{t('teamInspector.model.sameAsMain')}</option>
                  {effortOptions.map(level => <option key={level} value={level}>{t(level === 'off' ? 'chat.modelControl.states.off' : `chat.modelControl.levels.${level}`)}</option>)}
                </select>
              </label>
            </>
          ), undefined, t('teamInspector.model.hint'))}

          {team.channels.length > 0 && section(t('teamInspector.sections.channels'), team.channels.map(name => (
            <div key={name} className="flex items-center gap-2 px-4 py-2.5 text-sw-base text-surface-700">
              <span className="truncate flex-1">{name}</span>
              {name === channel && <span className="text-sw-sm text-surface-400">{t('teamInspector.current')}</span>}
            </div>
          )))}

          {section(t('teamInspector.sections.memory'), team.memories.length === 0 ? emptyRow(t('teamInspector.empty.memory')) : team.memories.map(m =>
            disclosure(`memory:${m.name}`, `${m.name}.md`, () => memoryEdit?.name === m.name ? (
              <>
                <textarea
                  value={memoryEdit.text}
                  onChange={e => setMemoryEdit({ name: m.name, text: e.target.value })}
                  data-testid="team-memory-editor"
                  className="w-full h-48 rounded-md border border-surface-200 bg-surface-0 p-2 text-sw-sm font-mono text-surface-700 outline-none focus:border-brand-300"
                />
                <div className="mt-2 flex items-center justify-end gap-3">
                  <button onClick={() => setMemoryEdit(null)} className={SETTINGS_CANCEL}>{t('teamInspector.actions.cancel')}</button>
                  <button onClick={() => { void saveMemory() }} disabled={saving} data-testid="team-memory-save" className={SETTINGS_TEXT_BUTTON}>{t('teamInspector.actions.save')}</button>
                </div>
              </>
            ) : (
              <>
                <div className="prose-light text-sw-sm [&_p]:text-sw-sm"><Markdown content={splitFrontmatter(m.content).body} /></div>
                {canEditMemory && (memoryDeleting === m.name ? (
                  <div className="mt-2 flex items-center justify-end gap-3 text-sw-sm" data-testid="team-memory-delete-confirm">
                    <span className="text-surface-500">{t('teamInspector.memory.deleteConfirm')}</span>
                    <button onClick={() => { void removeMemory(m.name) }} disabled={saving} data-testid="team-memory-delete-yes" className="text-red-500 hover:text-red-600 disabled:opacity-50">{t('teamInspector.actions.delete')}</button>
                    <button onClick={() => setMemoryDeleting(null)} className="text-surface-400 hover:text-surface-600">{t('teamInspector.actions.cancel')}</button>
                  </div>
                ) : (
                  <div className="mt-2 flex items-center justify-end gap-3">
                    <button onClick={() => setMemoryDeleting(m.name)} data-testid="team-memory-delete" className="text-sw-sm text-surface-400 hover:text-red-500">{t('teamInspector.actions.delete')}</button>
                    <button onClick={() => setMemoryEdit({ name: m.name, text: m.content })} data-testid="team-memory-edit" className={SETTINGS_TEXT_BUTTON}>{t('teamInspector.actions.edit')}</button>
                  </div>
                ))}
              </>
            ))), undefined, canEditMemory && team.memories.length > 0 ? t('teamInspector.memory.hint') : undefined)}

          {section(t('teamInspector.sections.rules'), team.rules.length === 0 ? emptyRow(t('teamInspector.empty.rules')) : team.rules.map(name =>
            disclosure(`file:rules/${name}`, name, () => fileBody(name))))}

          {section(t('teamInspector.sections.shared'), team.sharedFiles.length === 0 ? emptyRow(t('teamInspector.empty.shared')) : team.sharedFiles.map(name =>
            disclosure(`file:shared/${name}`, name, () => fileBody(name))))}

          {/* 搬到云端电脑上跑 / 搬回本机（TeamCloudHost.tsx）；频道页不摆——搬的是整个团队；网页里（已经在云端电脑上）没有这条通道 */}
          {!channel && !!window.api.moveTeamToCloud && section(t('teamInspector.sections.cloud'), <TeamCloudRows teamId={team.id} models={models} />)}

          {/* 整个团队的总闸：暂停（全停、不收消息，点继续恢复）和归档（另外从左栏收起）。改的是 team.md 的 status */}
          {!onCloud && section(t('teamInspector.sections.halt'), (
            <>
              {([
                ['paused', 'pause', team.status === 'paused' ? t('teamOverview.halt.resume') : t('teamInspector.halt.pauseAction'), team.status === 'archived'],
                ['archived', 'archive', team.status === 'archived' ? t('teamOverview.halt.restore') : t('teamInspector.halt.archiveAction'), false]
              ] as const).map(([status, key, action, off]) => (
                <div key={status} className="flex items-center gap-3 px-4 py-2.5" data-testid={`team-halt-${key}`} data-on={team.status === status ? 'true' : 'false'}>
                  <div className="min-w-0 flex-1">
                    <p className="text-sw-base text-surface-700">
                      {t(`teamInspector.halt.${key}`)}
                      {team.status === status && <span className="ml-2 text-sw-xs px-1.5 py-0.5 rounded bg-surface-100 text-surface-500">{t(`teamOverview.halt.${status}`)}</span>}
                    </p>
                    <p className="text-sw-sm text-surface-400">{t(`teamInspector.halt.${key}Hint`)}</p>
                  </div>
                  <button
                    onClick={() => { void setStatus(team.status === status ? null : status) }}
                    disabled={saving || off}
                    data-testid={`team-halt-${key}-toggle`}
                    className={SETTINGS_BUTTON}
                  >
                    {action}
                  </button>
                </div>
              ))}
            </>
          ))}
        </div>
      </div>
      {markStudio}
    </div>
  )
}
