import { useEffect, useMemo, useState } from 'react'
import { Plus, Trash2, Copy, Search, FolderPlus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useAgentStore, teamHaltOf, type TeamSummary, type WorkspaceSummary } from '../stores/agentStore'
import { useChatStore } from '../stores/chatStore'
import { useAppStore } from '../stores/appStore'
import { useAgentMarkStudio, MarkStudioAffordance, TeamAvatar, WorkspaceAvatar } from './agent-mark'
import { AgentAvatar } from './shared/AgentAvatar'
import { resolveRoleMark } from './shared/RoleAvatar'
import { DEFAULT_AGENT_ID } from '../../../shared/agent-identity'
import { Button, EmptyState, IconButton, Page } from './ui'
import { builtinDisplayName } from '../../../shared/i18n/resources'
import { startConversationWith } from '../utils/startConversationWith'
import type { AgentSummary } from '../types'

/** 「创建」去的是通用助手：在那里聊完点"保存为 Pal"就是新建的路 */
const CREATE_ROLE = DEFAULT_AGENT_ID

/** 一行的检索面：名字 + 介绍（内置的介绍是 tagline） */
interface Searchable { name: string; description?: string }

/**
 * 我的 Pals —— 一份列表按分类分组（顶部只有一个搜索框 + 分组标题），每行：头像 · 名字 · 一句描述 · 悬停出「试一下」。
 * 只有两种：内置和 Pal（模板已并入 Pal，改人设去 Pal 面板里的 agent.md）。
 * 「OpenPipal 官方」是来源分组（出厂自带的几个，和 Pal 是同一种东西，只是不能改、不能删）。行上不打任何标签——名字本身够清楚；
 * 我的 Pal 按 meta.json 的 category 分组，没分类的落在最后。搜索框对名字和介绍做包含匹配。
 */
export function AgentsPanel() {
  const { t: translate } = useTranslation()
  const { workspaces, teams, loading, loadWorkspaces, loadTeams, deleteWorkspace, deleteTeam, foundTeam } = useAgentStore()
  const { setActiveView } = useAppStore()
  const agents = useAppStore(s => s.agents)
  const loadAgents = useAppStore(s => s.loadAgents)
  const { openMarkStudio, markStudio } = useAgentMarkStudio()

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  useEffect(() => { loadWorkspaces(); loadTeams(); void loadAgents() }, [])
  const builtins = useMemo(() => agents.filter(a => a.kind === 'builtin'), [agents])
  const builtinName = (agent: AgentSummary): string => builtinDisplayName(translate, agent.id, agent.name)
  const builtinTagline = (agent: AgentSummary): string | undefined => {
    const text = translate(`roles.${agent.id}.tagline`, { defaultValue: '' })
    return text || undefined
  }
  /** 分类的显示名：内置键有译文，用户自己的词原样显示 */
  const categoryLabel = (value: string): string => translate(`agents.category.${value}`, { defaultValue: value })

  // 分组顺序：内置的分类按内置顺序在前，我的 Pal 里才有的分类按出现顺序在后
  const categories = useMemo(() => {
    const seen: string[] = []
    for (const value of [...builtins.map(a => a.category), ...workspaces.map(w => w.category)]) {
      if (value && !seen.includes(value)) seen.push(value)
    }
    return seen
  }, [builtins, workspaces])
  const q = query.trim().toLowerCase()
  const matches = (row: Searchable): boolean =>
    !q || row.name.toLowerCase().includes(q) || (row.description || '').toLowerCase().includes(q)

  // 内置的不能改、不能删；想在它基础上改就复制一份成自己的 Pal（人设 + 它声明的行为 + 点名它的专属技能）
  const handleCopyBuiltin = async (agent: AgentSummary) => {
    const created = await window.api.copyBuiltinAsPal?.(agent.id)
    if (created) { await loadWorkspaces(); await loadAgents() }
  }

  const handleCreate = async () => {
    const { newConversation } = useChatStore.getState()
    await newConversation(CREATE_ROLE)
    setActiveView('chat')
  }
  const armDelete = (id: string): void => {
    setConfirmDeleteId(id)
    setTimeout(() => setConfirmDeleteId(current => (current === id ? null : current)), 3000)
  }

  const hasMine = workspaces.length > 0

  const openThread = async (team: TeamSummary): Promise<void> => {
    await useChatStore.getState().openTeamMain(team.id)
    setActiveView('chat')
  }
  // 新建项目不弹窗：建好项目目录就进它的主对话，名字和章程在主对话里聊出来
  const startFounding = async (): Promise<void> => {
    const team = await foundTeam()
    await useChatStore.getState().openTeamMain(team.id)
    setActiveView('chat')
  }

  // ---- 行 ----
  const builtinRow = (agent: AgentSummary) => (
    <AgentRow
      key={`builtin:${agent.id}`}
      name={builtinName(agent)}
      description={builtinTagline(agent)}
      kind="builtin"
      avatar={(
        <span className="relative grid h-9 w-9 place-items-center">
          <AgentAvatar agent={agent} size={34} />
          <MarkStudioAffordance size={16} label={translate('agentMark.entry')} onClick={() => openMarkStudio({ roleName: agent.id, displayName: builtinName(agent), initial: resolveRoleMark({ name: agent.id, mark: agent.mark }) })} />
        </span>
      )}
      confirming={false}
      onTry={() => { void startConversationWith(agent) }}
      onCopy={() => { void handleCopyBuiltin(agent) }}
    />
  )
  const workspaceRow = (w: WorkspaceSummary) => (
    <AgentRow
      key={`ws:${w.id}`}
      name={w.name}
      description={w.description}
      meta={workspaceMeta(w, translate)}
      avatar={(
        <span className="relative grid h-9 w-9 place-items-center">
          <WorkspaceAvatar workspaceId={w.id} size={34} />
          <MarkStudioAffordance size={16} label={translate('agentMark.entry')} onClick={() => openMarkStudio({ scope: 'agent', roleName: w.id, displayName: w.name })} />
        </span>
      )}
      confirming={confirmDeleteId === w.id}
      onTry={() => { void startConversationWith({ id: w.id, kind: 'pal', name: w.name }) }}
      onDelete={() => { deleteWorkspace(w.id); setConfirmDeleteId(null) }}
      onArmDelete={() => armDelete(w.id)}
    />
  )
  // 项目一行：头像 + 名字；有频道、停着（暂停 / 归档 / 在云端电脑上）才多一行小字
  const teamRow = (team: TeamSummary) => {
    const halt = teamHaltOf(team)
    const meta = [
      ...(team.channels.length ? [translate('agents.metrics.channels', { count: team.channels.length })] : []),
      ...(halt ? [translate(`teamOverview.halt.${halt}`)] : [])
    ].join(' · ')
    return (
      <AgentRow
        key={`team:${team.id}`}
        name={team.name}
        meta={meta || undefined}
        kind="team"
        tryLabel={translate('agents.actions.openThread')}
        avatar={(
          <span className="relative grid h-9 w-9 place-items-center">
            <TeamAvatar teamId={team.id} size={34} />
            <MarkStudioAffordance size={16} label={translate('agentMark.entry')} onClick={() => openMarkStudio({ scope: 'team', roleName: team.id, displayName: team.name })} />
          </span>
        )}
        confirming={confirmDeleteId === team.id}
        onTry={() => { void openThread(team) }}
        onDelete={() => { void deleteTeam(team.id); setConfirmDeleteId(null) }}
        onArmDelete={() => armDelete(team.id)}
      />
    )
  }
  // ---- 分组 ----
  // 内置：按来源一组（像市场里的"官方出品"）；我的 Pal 按分类分组，没分类的落最后；项目在最后一组
  const shownBuiltins = builtins.filter(a => matches({ name: builtinName(a), description: builtinTagline(a) }))
  const shownWorkspaces = workspaces.filter(w => matches(w))
  const sections: Array<{ key: string; label: string; rows: React.ReactNode[] }> = []
  if (shownBuiltins.length) sections.push({ key: 'builtin', label: translate('agents.sections.builtin'), rows: shownBuiltins.map(builtinRow) })
  const groups = new Map<string, React.ReactNode[]>()
  for (const w of shownWorkspaces) {
    const key = w.category || ''
    groups.set(key, [...(groups.get(key) ?? []), workspaceRow(w)])
  }
  const categorised = categories.filter(c => groups.has(c))
  for (const c of categorised) sections.push({ key: `category:${c}`, label: categoryLabel(c), rows: groups.get(c)! })
  if (groups.has('')) sections.push({ key: 'mine', label: translate(categorised.length ? 'agents.sections.other' : 'agents.sections.mine'), rows: groups.get('')! })
  const shownTeams = teams.filter(team => matches({ name: team.name }))
  if (shownTeams.length) sections.push({ key: 'teams', label: translate('agents.sections.teams'), rows: shownTeams.map(teamRow) })

  return (
    <>
      <Page
        // 窄窗（挂靠 400）时右上的两个按钮换到说明下面一行，不挤标题
        className="[&_.op-page-header]:flex-wrap"
        title={translate('agents.title')}
        // 译文可能很长（或是一整串没空格的词），说明要能在窄窗里折行
        subtitle={<span className="break-words">{translate('agents.description')}</span>}
        actions={(
          <>
            <Button icon={<FolderPlus />} onClick={() => { void startFounding() }} data-testid="teams-create">
              {translate('agents.actions.createTeam')}
            </Button>
            <Button variant="primary" icon={<Plus />} onClick={handleCreate} data-testid="agents-create">
              {translate('agents.actions.create')}
            </Button>
          </>
        )}
        toolbar={(
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-tertiary" />
            <input
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={translate('agents.search.placeholder')}
              aria-label={translate('agents.search.placeholder')}
              data-testid="agents-search"
              className="op-input pl-8"
            />
          </div>
        )}
      >
        {loading ? (
          <p className="py-16 text-center text-sw-base text-ink-tertiary">{translate('agents.loading')}</p>
        ) : (
          <>
            {sections.map(section => (
              <section key={section.key} className="mb-6" data-testid={section.key === 'builtin' ? 'agents-builtin' : 'agents-section'} data-section={section.key}>
                <h2 className="op-section-label mb-1">{section.label}</h2>
                <ul className="grid grid-cols-1 gap-x-8 lg:grid-cols-2" data-testid={section.key === 'builtin' ? undefined : 'agents-list'}>
                  {section.rows}
                </ul>
              </section>
            ))}
            {/* 空态：还没有自己的 Pal（没在搜索）→ 引导去创建；否则是"搜索下没有" */}
            {!hasMine && !q ? (
              <section>
                <h2 className="op-section-label mb-1">{translate('agents.sections.mine')}</h2>
                <div data-testid="agents-mine-empty">
                  <EmptyState
                    title={translate('agents.empty.title')}
                    hint={<>{translate('agents.empty.fromConversation')}<br />{translate('agents.empty.capabilities')}</>}
                    action={<Button onClick={handleCreate}>{translate('agents.actions.create')}</Button>}
                  />
                </div>
              </section>
            ) : sections.length === 0 ? (
              <div data-testid="agents-search-empty">
                <EmptyState icon={<Search />} title={translate('agents.search.empty')} />
              </div>
            ) : null}
          </>
        )}
      </Page>
      {markStudio}
    </>
  )
}

function workspaceMeta(w: WorkspaceSummary, translate: TFunction): string | undefined {
  const parts: string[] = []
  if (w.memoryCount > 0) parts.push(translate('agents.metrics.memories', { count: w.memoryCount }))
  if (w.taskCount > 0) parts.push(translate('agents.metrics.tasks', { count: w.taskCount }))
  return parts.length ? parts.join(' · ') : undefined
}

// ---- 一行一个 Pal ----

function AgentRow({ name, description, meta, kind = 'pal', tryLabel, avatar, confirming, onTry, onCopy, onDelete, onArmDelete }: {
  name: string
  description?: string
  /** 第二行灰字：记忆条数、自动化个数或模板的工作目录 */
  meta?: string
  kind?: 'builtin' | 'pal' | 'team'
  /** 悬停按钮的文字；默认"试一下"，项目是"进主对话" */
  tryLabel?: string
  avatar: React.ReactNode
  confirming: boolean
  onTry: () => void
  /** 内置：复制成自己的 Pal */
  onCopy?: () => void
  /** 没有 = 不可删（内置） */
  onDelete?: () => void
  onArmDelete?: () => void
}) {
  const { t: translate } = useTranslation()
  return (
    <li className="group -mx-2 flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-[var(--sw-list-hover)]" data-testid="agent-row" data-agent-kind={kind}>
      <span className="shrink-0">{avatar}</span>
      <div className="min-w-0 flex-1">
        <h3 className="truncate text-sw-base font-medium text-ink-primary">{name}</h3>
        {description && <p className="truncate text-sw-sm text-ink-secondary" title={description}>{description}</p>}
        {meta && <p className="truncate text-sw-xs text-ink-tertiary">{meta}</p>}
      </div>
      {/* 整行的动作都藏在悬停里（试一下也是）：列表安静，鼠标到哪一行哪一行亮 */}
      <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
        {onCopy && (
          <IconButton
            size="sm"
            icon={<Copy />}
            label={translate('agents.actions.copyAsPalNamed', { name })}
            onClick={onCopy}
            data-testid="agent-copy"
          />
        )}
        {!onDelete ? null : confirming ? (
          <Button size="sm" variant="danger" onClick={onDelete} aria-label={translate('agents.actions.confirmDeleteNamed', { name })}>
            {translate('agents.actions.confirmDelete')}
          </Button>
        ) : (
          <IconButton size="sm" icon={<Trash2 />} label={translate('agents.actions.deleteNamed', { name })} onClick={onArmDelete} />
        )}
        <Button size="sm" onClick={onTry} data-testid="agent-try">
          {tryLabel ?? translate('agents.actions.tryIt')}
        </Button>
      </div>
    </li>
  )
}
