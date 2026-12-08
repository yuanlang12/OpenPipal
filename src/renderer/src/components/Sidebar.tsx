import { memo, useState, useMemo, useCallback, useRef, useEffect } from 'react'
import type { TFunction, i18n as I18n } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Plus, Search, X, Trash2, Puzzle, Clock, Settings, ChevronRight, Bot, FolderOutput, Pause, Cloud } from 'lucide-react'
import { useChatStore, ConversationSummary } from '../stores/chatStore'
import { useAgentStore, type TeamSummary } from '../stores/agentStore'
import { useAppStore, ActiveView } from '../stores/appStore'
import { useAppsStore, orderPinnedApps, SIDEBAR_APP_LIMIT } from '../stores/appsStore'
import { AppIcon } from './AppIcon'
import { useConversationGroups, type TeamThreadGroup } from '../hooks/useConversationGroups'
import { useTeamThreadsStore } from '../stores/teamThreadsStore'
import { getConversationDisplayTitle } from '../utils/conversationDisplayTitle'
import { getConversationTimeDescriptor } from '../../../shared/i18n/resources'
import { ConvStatusDot } from './shared/ConvStatusDot'
import { ConversationAvatar } from './shared/ConversationAvatar'
import { OpenPipalLogo } from './shared/OpenPipalLogo'
import { TeamAvatar } from './agent-mark'

/** 左栏「项目」分组里的一行：有对话的项目带 threads；只建了还没对话的项目也列出来（＋ 得有地方点） */
interface TeamRow {
  id: string
  team?: TeamSummary
  threads?: TeamThreadGroup
}

interface SidebarProps { collapsed: boolean }

export function Sidebar({ collapsed }: SidebarProps) {
  const { t } = useTranslation()
  const activeView = useAppStore(s => s.activeView)
  const setActiveView = useAppStore(s => s.setActiveView)
  // 逐项订阅，不整仓解构：整仓订阅时对话仓库里任何一个字段变了（一轮对话里要变几十次）侧栏都要整个重画，
  // 历史有几百条时每次都是几十毫秒。每一行自己的「在不在生成」由行组件自己订（见 ConversationRow）。
  const activeConversationId = useChatStore(s => s.activeConversationId)
  const activeTeamId = useChatStore(s => s.activeTeamId)
  const activeChannel = useChatStore(s => s.activeChannel)
  const newConversation = useChatStore(s => s.newConversation)
  const openTeamMain = useChatStore(s => s.openTeamMain)
  const loadWorkspaces = useAgentStore(s => s.loadWorkspaces)
  const teams = useAgentStore(s => s.teams)
  const loadTeams = useAgentStore(s => s.loadTeams)
  const teamMap = useMemo(() => new Map(teams.map(team => [team.id, team])), [teams])
  // 团队行的展开状态：没手动点过的，含当前会话的那个团队自动展开，其余收起；搜索时全部展开
  const [teamOpen, setTeamOpen] = useState<Record<string, boolean>>({})
  // 「项目」分组常在（所有者定的）：还没项目时是一行空态，分组标题旁的 ＋ 直接新建——
  // 不弹窗：主进程建好项目目录（叫「新项目」），这里打开它的主对话，名字和章程在主对话里聊出来
  const foundTeam = useAgentStore(s => s.foundTeam)
  const [founding, setFounding] = useState(false)
  // 确保侧边栏打开时就加载 workspaces 与团队（AgentsPanel 可能还没打开过）
  useEffect(() => { loadWorkspaces(); loadTeams() }, [])

  const navTo = (view: ActiveView) => setActiveView(view)
  // 有新版本还没看过时，点「设置」直接停在「关于」——那一行就是下载入口
  const pendingUpdate = useAppStore(s => s.pendingUpdate)
  const openSettingsEntry = (): void => {
    if (pendingUpdate) useAppStore.getState().openSettings('about')
    else navTo('settings')
  }

  // 钉住的应用：最常用的 5 个直接摆，其余收进「更多」。列表里带着没连上的（靠钉住时留的名字和图标画），
  // 所以一开窗就摆齐，不等服务一台台连上来；连接状态变了由 appsStore 自己重拉
  const apps = useAppsStore(s => s.apps)
  const loadApps = useAppsStore(s => s.load)
  const activeAppId = useAppStore(s => s.activeAppId)
  const openAppPage = useAppStore(s => s.openAppPage)
  useEffect(() => { void loadApps() }, [loadApps])
  const pinnedApps = useMemo(() => orderPinnedApps(apps), [apps])
  const [appsExpanded, setAppsExpanded] = useState(false)

  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const debounceRef = useRef<ReturnType<typeof setTimeout>>()

  const handleSearch = useCallback((value: string) => {
    setSearchQuery(value)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => setDebouncedQuery(value), 300)
  }, [])

  useEffect(() => () => { if (debounceRef.current) clearTimeout(debounceRef.current) }, [])

  const handleNew = useCallback(async () => {
    // 所见即所得：新建对话与 WelcomePage 复位后的通用头像页一致，固定 general——
    // 继承全局 currentRole 曾导致默认会话串成 design 人格（欢迎页可切换角色）
    await newConversation('general')
    navTo('chat')
  }, [newConversation])

  const { teams: teamThreads, groups: groupedConversations, external: acpConversations } = useConversationGroups(debouncedQuery)
  // 团队分组：有话题的按最近活动在前；还没话题的团队排后面（搜索时只列命中的话题所在团队）
  const teamRows = useMemo<TeamRow[]>(() => {
    const rows: TeamRow[] = teamThreads.map(g => ({ id: g.teamId, team: teamMap.get(g.teamId), threads: g }))
    if (!debouncedQuery) {
      for (const team of teams) if (!rows.some(r => r.id === team.id)) rows.push({ id: team.id, team })
      // 归档的团队从左栏收起（在「我的 Pal」里还在，能恢复）；搜索时命中的对话照列，不然就找不到了
      return rows.filter(r => r.team?.status !== 'archived')
    }
    return rows
  }, [teamThreads, teams, teamMap, debouncedQuery])

  const archivedTeams = useMemo(() => teams.filter(team => team.status === 'archived').length, [teams])

  const openMain = useCallback(async (teamId: string, channel?: string) => {
    await openTeamMain(teamId, channel)
    navTo('chat')
  }, [openTeamMain])
  // 左栏的团队状态点要知道每个团队有没有任务在等你 / 在做：团队名单一变就把各团队（各频道）的任务列表拉一遍，之后由主进程的通知保持新鲜
  const loadTeamThreads = useTeamThreadsStore(s => s.load)
  useEffect(() => {
    for (const team of teams) {
      if (team.channels.length === 0) void loadTeamThreads(team.id)
      else for (const channel of team.channels) void loadTeamThreads(team.id, channel)
    }
  }, [teams, loadTeamThreads])

  const startFounding = useCallback(async () => {
    if (founding) return
    setFounding(true)
    try {
      const team = await foundTeam()
      await openTeamMain(team.id)
      navTo('chat')
    } finally {
      setFounding(false)
    }
  }, [founding, foundTeam, openTeamMain])

  // ACP 外部会话默认折叠；搜索时自动展开（有匹配却藏着会让人以为搜不到），
  // 清空搜索后回到用户手动设定的状态而不是无条件收起
  const [acpOpen, setAcpOpen] = useState(false)
  const manualAcpOpen = useRef(false)
  useEffect(() => { setAcpOpen(debouncedQuery ? true : manualAcpOpen.current) }, [debouncedQuery])
  const toggleAcp = useCallback(() => {
    setAcpOpen(v => { manualAcpOpen.current = !v; return !v })
  }, [])

  // 三级层次（所有者 2026-09-16 按参考图重定：分组标题是「标签」，条目是「内容」，两者不能长得像）：
  //   分组标题与上面的导航项（我的 Pal / 自动化 / 作品）同一级：sw-base / 中等字重 / 400（浅一档，衬出下面深色的条目），上方留大空 →
  //   子分组（频道）11px / 300 紧贴条目 → 条目 sw-sm / 700 常规字重。三层各差一档字号，任何两层放一起都分得出谁是谁。
  //   单对话不再按日期分小组（所有者 2026-09-16 去掉的）：按最近更新排一列，时间悬停才出。
  // 条目本身见文件末尾的 ConversationRow。
  const renderConvRow = (conv: ConversationSummary, opts: { inTeam?: boolean } = {}) => (
    <ConversationRow
      key={conv.id}
      conv={conv}
      active={conv.id === activeConversationId && activeView === 'chat'}
      current={conv.id === activeConversationId}
      inTeam={opts.inTeam}
    />
  )

  // 单对话一次只挂最近的一批，滚到底再接着挂：历史几百条时全挂上去，光这一列就是上万个节点，
  // 启动要多画一百来毫秒（2026-11-18 实测 300 条）。搜索时命中的全列出来——那本来就没几条。
  const ownConversations = useMemo(() => groupedConversations.flatMap(g => g.items), [groupedConversations])
  const [rowLimit, setRowLimit] = useState(CONVERSATION_PAGE)
  useEffect(() => { setRowLimit(CONVERSATION_PAGE) }, [debouncedQuery])
  const listRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)
  const hasMoreRows = ownConversations.length > rowLimit
  useEffect(() => {
    const sentinel = moreRef.current
    if (!sentinel || !hasMoreRows || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setRowLimit(limit => limit + CONVERSATION_PAGE)
    }, { root: listRef.current, rootMargin: '240px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasMoreRows, rowLimit])

  // 团队新形态（shared/team-thread.ts）：一个团队一个入口——点团队就进它的主对话，任务不在左栏列，住在对话旁边的总览里。
  // 有频道的团队点开是频道，每个频道各有一条主对话。搜索时照旧把命中的团队对话（主对话 / 任务 / 老话题）列在团队下面。
  const renderChannelRow = (teamId: string, channel: string) => {
    const active = activeTeamId === teamId && activeChannel === channel && activeView === 'chat'
    return (
      <button
        key={`chan:${channel}`}
        onClick={() => { void openMain(teamId, channel) }}
        data-testid="sidebar-channel" data-channel={channel} data-active={active ? 'true' : 'false'}
        className={`w-full flex items-center gap-2 px-3 py-2 rounded-md mb-0.5 text-left transition-colors ${
          active ? 'bg-sidebar-active text-surface-800' : 'text-surface-700 hover:bg-sidebar-hover'}`}
      >
        <span className="text-sw-base truncate flex-1">{channel}</span>
        <TeamStatusDot teamId={teamId} channel={channel} />
      </button>
    )
  }

  const renderTeam = ({ id, team, threads }: TeamRow) => {
    const lanes = debouncedQuery ? threads?.channels ?? [] : []
    const hasChannels = !!team && team.channels.length > 0
    const isActiveTeam = activeTeamId === id && activeView === 'chat'
    const open = !!debouncedQuery || (hasChannels && (teamOpen[id] ?? isActiveTeam))
    const name = team?.name ?? t('shell.history.deletedTeam')
    // 没有频道的团队：这一行就是主对话的入口，在里面（主对话或它的任务）时整行选中；有频道的收起时才选中
    const teamActive = isActiveTeam && !open
    return (
      <div key={id} className="mb-1" data-testid="sidebar-team" data-team-id={id} data-open={open ? 'true' : 'false'} data-active={teamActive ? 'true' : 'false'}>
        <div className={`group/team relative flex items-center rounded-md transition-colors hover:bg-sidebar-hover ${teamActive ? 'bg-sidebar-active' : ''}`}>
          <button
            onClick={() => { if (hasChannels) setTeamOpen(s => ({ ...s, [id]: !open })); else void openMain(id) }}
            aria-expanded={hasChannels ? open : undefined}
            data-testid="team-toggle"
            className="w-full min-w-0 flex items-center gap-2 px-3 py-2 text-left text-surface-700"
          >
            {/* 项目行只画项目自己的头像，和对话行的头像同一个 16px（所有者 2026-09-16：两种行的头像不能两个尺寸） */}
            <TeamAvatar teamId={id} size={16} className="shrink-0" />
            <span className="text-sw-base truncate flex-1" data-testid="team-name">{name}</span>
            {/* 状态只在一处亮（所有者 2026-09-18）：有频道且展开时看各频道行，否则看团队行。红点 = 有任务在等你；转圈 = 有任务在做 */}
            {team?.cloud
              ? <Cloud role="img" aria-label={t('teamOverview.halt.cloud')} className="shrink-0 h-3.5 w-3.5 text-brand-500" strokeWidth={1.75} data-testid="team-status-dot" data-status="cloud"><title>{t('teamOverview.halt.cloud')}</title></Cloud>
              : team?.status === 'paused'
              ? <Pause role="img" aria-label={t('teamOverview.halt.paused')} className="shrink-0 h-3 w-3 text-surface-300" data-testid="team-status-dot" data-status="paused"><title>{t('teamOverview.halt.paused')}</title></Pause>
              : !(hasChannels && open) && <TeamStatusDot teamId={id} />}
          </button>
        </div>
        {open && (
          <div className="pl-5" data-testid="team-threads">
            {!debouncedQuery && (team?.channels ?? []).map(channel => renderChannelRow(id, channel))}
            {lanes.map(lane => (
              <div key={lane.channel ?? '__root'}>
                {lane.channel && <div className="px-3 pt-2.5 pb-1 text-sw-sm text-surface-300 truncate">{lane.channel}</div>}
                {lane.items.map(conv => renderConvRow(conv, { inTeam: true }))}
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  // 导航行和下面的对话行同一个高度（36）、同一种选中态（垫一层底、字变深），不另起一套颜色
  const navItemClass = (view: ActiveView) =>
    `w-full h-9 flex items-center gap-2.5 px-3 rounded-md text-sw-base transition-colors ${
      activeView === view
        ? 'bg-sidebar-active text-ink-primary font-medium'
        : 'text-ink-secondary hover:text-ink-primary hover:bg-sidebar-hover'
    }`

  if (collapsed) {
    const iconBtn = (view: ActiveView) =>
      `w-8 h-8 flex items-center justify-center rounded-md transition-colors ${
        activeView === view
          ? 'bg-sidebar-active text-ink-primary'
          : 'text-ink-tertiary hover:text-ink-primary hover:bg-sidebar-hover'
      }`
    return (
      <div data-testid="sidebar" className="op-sidebar w-12 flex flex-col items-center py-3 gap-1 border-r border-sidebar-border shrink-0">
        <OpenPipalLogo variant="mark" size={22} className="mb-1" />
        <button
          onClick={handleNew}
          title={t('shell.navigation.newConversation')}
          aria-label={t('shell.navigation.newConversation')}
          className="op-btn op-btn-primary w-8 px-0"
        >
          <Plus />
        </button>
        {/* 收起态的导航跟着「新建」走,和展开态顺序一致;弹性留白放在导航之后,
            只把「设置」压到底部。原来 flex-1 在导航之前,收起后整组图标掉到最下面,
            和展开态对不上。 */}
        <button onClick={() => navTo('agents')} className={iconBtn('agents')} title={t('shell.navigation.myAgents')}><Bot className="w-4 h-4" /></button>
        <button onClick={() => navTo('tools')} className={iconBtn('tools')} title={t('shell.navigation.plugins')}><Puzzle className="w-4 h-4" /></button>
        <button onClick={() => navTo('tasks')} className={iconBtn('tasks')} title={t('shell.navigation.tasks')}><Clock className="w-4 h-4" /></button>
        <button onClick={() => navTo('artifacts')} className={iconBtn('artifacts')} title={t('shell.navigation.artifacts')}><FolderOutput className="w-4 h-4" /></button>
        {/* 收起态只摆最常用的那几个，「更多」要展开侧栏看 */}
        {pinnedApps.length > 0 && <div className="my-1 w-5 h-px bg-sidebar-border" />}
        {pinnedApps.slice(0, SIDEBAR_APP_LIMIT).map(app => (
          <button
            key={app.id}
            onClick={() => openAppPage(app.id)}
            title={app.title}
            aria-label={app.title}
            data-testid="sidebar-app"
            className={`w-8 h-8 flex items-center justify-center rounded-md transition-colors ${
              activeView === 'app' && activeAppId === app.id ? 'bg-sidebar-active text-ink-primary' : 'text-ink-tertiary hover:text-ink-primary hover:bg-sidebar-hover'}`}
          >
            <AppIcon app={app} className={app.status === 'offline' ? 'opacity-50' : ''} />
          </button>
        ))}
        <div className="flex-1" />
        <div className="my-1.5 w-5 h-px bg-sidebar-border" />
        <button
          onClick={openSettingsEntry}
          className={`relative ${iconBtn('settings')}`}
          title={pendingUpdate ? `${t('shell.navigation.settings')} · ${t('shell.navigation.updateAvailable')}` : t('shell.navigation.settings')}
          data-testid="sidebar-settings"
        >
          <Settings className="w-4 h-4" />
          {pendingUpdate && <span data-testid="update-dot" className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-clay" />}
        </button>
      </div>
    )
  }

  return (
    <div data-testid="sidebar" className="op-sidebar w-60 flex flex-col border-r border-sidebar-border shrink-0">
      {/* Logo */}
      <div className="flex items-center justify-between px-4 pt-4 pb-3">
        <OpenPipalLogo size={24} />
      </div>

      {/* 新建 */}
      <div className="px-3 pb-3">
        <button onClick={handleNew} className="op-btn op-btn-primary w-full">
          <Plus />
          {t('shell.navigation.newConversation')}
        </button>
      </div>

      {/* 导航 */}
      <nav className="px-2 space-y-0.5 pb-2">
        <button onClick={() => navTo('agents')} className={navItemClass('agents')}>
          <Bot className="w-4 h-4 shrink-0" strokeWidth={1.75} /> {t('shell.navigation.myAgents')}
        </button>
        <button onClick={() => navTo('tools')} className={navItemClass('tools')}>
          <Puzzle className="w-4 h-4 shrink-0" strokeWidth={1.75} /> {t('shell.navigation.plugins')}
        </button>
        <button onClick={() => navTo('tasks')} className={navItemClass('tasks')}>
          <Clock className="w-4 h-4 shrink-0" strokeWidth={1.75} /> {t('shell.navigation.tasks')}
        </button>
        <button onClick={() => navTo('artifacts')} className={navItemClass('artifacts')}>
          <FolderOutput className="w-4 h-4 shrink-0" strokeWidth={1.75} /> {t('shell.navigation.artifacts')}
        </button>
      </nav>

      {/* 钉住的应用：和上面的导航项同一种行；没钉过就整组不出现 */}
      {pinnedApps.length > 0 && (
        <div className="px-2 pb-2" data-testid="sidebar-apps">
          <div className="px-3 pt-1.5 pb-1 text-sw-base font-medium text-surface-400">{t('shell.navigation.apps')}</div>
          {(appsExpanded ? pinnedApps : pinnedApps.slice(0, SIDEBAR_APP_LIMIT)).map(app => {
            const active = activeView === 'app' && activeAppId === app.id
            return (
              <button
                key={app.id}
                onClick={() => openAppPage(app.id)}
                title={app.description || app.title}
                data-testid="sidebar-app" data-app-id={app.id} data-active={active ? 'true' : 'false'} data-status={app.status}
                className={`w-full h-9 flex items-center gap-2.5 px-3 rounded-md text-sw-base transition-colors ${
                  active ? 'bg-sidebar-active text-ink-primary font-medium' : 'text-ink-secondary hover:text-ink-primary hover:bg-sidebar-hover'}`}
              >
                <AppIcon app={app} className={app.status === 'offline' ? 'opacity-50' : ''} />
                <span data-testid="sidebar-app-title" className={`truncate ${app.status === 'offline' ? 'text-ink-tertiary' : ''}`}>{app.title}</span>
              </button>
            )
          })}
          {pinnedApps.length > SIDEBAR_APP_LIMIT && (
            <button
              onClick={() => setAppsExpanded(v => !v)}
              aria-expanded={appsExpanded}
              data-testid="sidebar-apps-more"
              className="w-full h-8 flex items-center gap-1 px-3 rounded-md text-sw-sm text-surface-400 hover:text-surface-600 hover:bg-sidebar-hover transition-colors"
            >
              <ChevronRight className={`w-3 h-3 transition-transform ${appsExpanded ? 'rotate-90' : ''}`} />
              {appsExpanded ? t('shell.navigation.appsLess') : t('shell.navigation.appsMore', { count: pinnedApps.length - SIDEBAR_APP_LIMIT })}
            </button>
          )}
        </div>
      )}

      {/* 历史：搜索框自己就说明了下面是什么，不再单放一行「历史记录」小字 */}
      <div className="px-3 pt-1 pb-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-ink-tertiary" strokeWidth={1.75} />
          <input
            type="text" value={searchQuery} onChange={e => handleSearch(e.target.value)}
            placeholder={t('shell.history.searchPlaceholder')}
            aria-label={t('shell.history.title')}
            className="op-input op-input-sm pl-8 pr-7"
          />
          {searchQuery && (
            <button
              onClick={() => { setSearchQuery(''); setDebouncedQuery('') }}
              aria-label={t('shell.history.clearSearch')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-tertiary hover:text-ink-primary transition-colors"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* 左边线统一：导航项、分组标题、团队行、对话行都是 px-2 + px-3 = 20px 起（所有者 2026-09-16：以前行是 px-2.5，比标题偏左 2px） */}
      <div ref={listRef} className="flex-1 overflow-y-auto px-2">
        {/* 团队分组常在：标题旁的 ＋ 建团队；一组一组可折叠，有频道再分一层。搜索时没命中的团队不列 */}
        {(!debouncedQuery || teamRows.length > 0) && (
          <div className="mb-1" data-testid="sidebar-teams">
            <div className="group/teams flex items-center gap-1 px-3 pt-2.5 pb-1.5">
              <span className="flex-1 text-sw-base font-medium text-surface-400">{t('shell.history.teams')}</span>
              <button
                onClick={() => { void startFounding() }}
                disabled={founding}
                title={t('shell.history.createTeam')}
                aria-label={t('shell.history.createTeam')}
                data-testid="sidebar-create-team"
                className="p-0.5 rounded text-surface-300 hover:text-surface-600 hover:bg-surface-100 transition-colors disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
            {teamRows.length === 0 && archivedTeams === 0 ? (
              <p className="px-3 py-1 text-sw-sm text-surface-300" data-testid="sidebar-teams-empty">{t('shell.history.noTeams')}</p>
            ) : teamRows.map(renderTeam)}
            {/* 归档的团队不在这里列：留一行说有几个，点了去「我的 Pal」找回来 */}
            {!debouncedQuery && archivedTeams > 0 && (
              <button onClick={() => navTo('agents')} data-testid="sidebar-archived-teams" className="w-full px-3 py-1.5 rounded-md text-left text-sw-sm text-surface-300 hover:text-surface-500 hover:bg-sidebar-hover transition-colors">
                {t('teamOverview.halt.archivedTeams', { count: archivedTeams })}
              </button>
            )}
          </div>
        )}
        {groupedConversations.length === 0 && acpConversations.length === 0 ? (
          <div className="text-center py-8">
            <p className="text-sw-sm text-surface-300">
              {t(debouncedQuery ? 'shell.history.noMatches' : 'shell.history.noConversations')}
            </p>
          </div>
        ) : (
          <>
            {/* 单对话在团队下面按最近更新排一列，不分日期小组 */}
            {groupedConversations.length > 0 && (
              <div className="px-3 pt-5 pb-1" data-testid="sidebar-conversations-header">
                <span className="text-sw-base font-medium text-surface-400">{t('shell.history.conversations')}</span>
              </div>
            )}
            {(hasMoreRows ? ownConversations.slice(0, rowLimit) : ownConversations).map(conv => renderConvRow(conv))}
            {hasMoreRows && <div ref={moreRef} className="h-px" aria-hidden data-testid="sidebar-more-rows" />}
            {acpConversations.length > 0 && (
              <div className="mb-1">
                <button
                  onClick={toggleAcp}
                  className="w-full flex items-center gap-1 px-2 pt-2.5 pb-1 text-surface-300 hover:text-surface-500 transition-colors"
                >
                  <ChevronRight className={`w-3 h-3 transition-transform ${acpOpen ? 'rotate-90' : ''}`} />
                  <span className="text-sw-xs font-medium tracking-wider">
                    {t('shell.history.acpSessions', { count: acpConversations.length })}
                  </span>
                </button>
                {acpOpen && acpConversations.map(conv => renderConvRow(conv))}
              </div>
            )}
          </>
        )}
      </div>

      {/* 设置 */}
      <div className="p-2 mt-auto border-t border-sidebar-border">
        <button onClick={openSettingsEntry} className={navItemClass('settings')} data-testid="sidebar-settings">
          <Settings className="w-4 h-4 shrink-0" strokeWidth={1.75} /> {t('shell.navigation.settings')}
          {pendingUpdate && (
            <span data-testid="update-dot" className="ml-auto flex shrink-0 items-center gap-1.5 text-sw-sm font-normal text-ink-tertiary">
              <span className="h-1.5 w-1.5 rounded-full bg-clay" />
              {t('shell.navigation.updateAvailable')}
            </span>
          )}
        </button>
      </div>
    </div>
  )
}

/** 单对话一批挂多少行（滚到底再挂下一批） */
const CONVERSATION_PAGE = 60

function formatConversationTime(timestamp: number, t: TFunction, i18n: I18n): string {
  const descriptor = getConversationTimeDescriptor(timestamp)
  if (descriptor.kind === 'relative') {
    return 'count' in descriptor
      ? t(descriptor.key, { count: descriptor.count })
      : t(descriptor.key)
  }
  return new Intl.DateTimeFormat(i18n.resolvedLanguage === 'en' ? 'en' : 'zh-CN', {
    month: 'short',
    day: 'numeric',
  }).format(new Date(descriptor.timestamp))
}

interface ConversationRowProps {
  conv: ConversationSummary
  /** 选中态：正看着这条对话（在对话页） */
  active: boolean
  /** 这条就是当前会话（即使人在别的页）——它的头像会眨眼 */
  current: boolean
  inTeam?: boolean
}

/**
 * 左栏的一行对话。只留一行标题；时间和删除悬停才出，绝对定位盖在行尾、垫一层行底色、左侧一小段渐变收边——
 * 标题铺满整行，悬停时控件从底色里浮出来盖住标题尾巴（以前透明地占着行尾的宽度，标题明明有地方也被省略）。
 * 项目下的对话不画头像：项目里只有一个 AI，头像只会重复项目行那一个；单对话的头像是「哪个 Pal」，得留。
 *
 * 行是独立的记忆化组件：自己订「这条在不在生成」，别的行变了它不重画；列表每次刷新给的都是新对象，
 * 所以按用到的字段比（见 sameRow），不按引用比。
 */
const ConversationRow = memo(function ConversationRow({ conv, active, current, inTeam }: ConversationRowProps) {
  const { t, i18n } = useTranslation()
  const status = useChatStore(s => !s.streamingConvIds[conv.id]
    ? 'idle' as const
    : conv.id === s.activeConversationId && s.isThinking ? 'thinking' as const : 'generating' as const)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const confirmTimer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => { if (confirmTimer.current) clearTimeout(confirmTimer.current) }, [])
  return (
    <button
      onClick={() => { useAppStore.getState().setActiveView('chat'); void useChatStore.getState().switchConversation(conv.id) }}
      className={`group relative w-full h-9 text-left px-3 rounded-md mb-0.5 transition-colors ${
        active ? 'bg-sidebar-active text-ink-primary' : 'text-ink-primary hover:bg-sidebar-hover'
      }`}
    >
      <div className="flex items-center gap-2">
        {!inTeam && (
          <span className="shrink-0 flex items-center">
            <ConversationAvatar
              workspaceId={conv.workspaceId}
              role={conv.role}
              status={status}
              animated={current}
              size={16}
              className="text-sw-sm"
            />
          </span>
        )}
        <span className="text-sw-base truncate flex-1" data-testid="conv-title">{getConversationDisplayTitle(conv, t)}</span>
        <ConvStatusDot id={conv.id} />
      </div>
      <div className="absolute inset-y-0 right-0 flex items-stretch rounded-r-md opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
        <span className={`w-5 bg-gradient-to-r from-transparent ${active ? 'to-sidebar-active' : 'to-sidebar-hover'}`} />
        <span className={`flex items-center gap-1.5 pr-2 ${active ? 'bg-sidebar-active' : 'bg-sidebar-hover'}`}>
          <span className="text-sw-xs text-surface-300 shrink-0">{formatConversationTime(conv.updatedAt, t, i18n)}</span>
          {confirmingDelete ? (
            <span onClick={(e) => { e.stopPropagation(); void useChatStore.getState().deleteConversation(conv.id); setConfirmingDelete(false) }}
              className="text-sw-xs text-red-500 px-1 cursor-pointer">{t('shell.history.confirmDelete')}</span>
          ) : (
            <Trash2 className="w-3 h-3 text-surface-300 hover:text-red-400 cursor-pointer"
              aria-label={t('shell.history.deleteConversation')}
              onClick={(e) => {
                e.stopPropagation()
                setConfirmingDelete(true)
                confirmTimer.current = setTimeout(() => setConfirmingDelete(false), 3000)
              }} />
          )}
        </span>
      </div>
    </button>
  )
}, sameRow)

function sameRow(prev: ConversationRowProps, next: ConversationRowProps): boolean {
  const a = prev.conv
  const b = next.conv
  return prev.active === next.active && prev.current === next.current && prev.inTeam === next.inTeam
    && a.id === b.id && a.title === b.title && a.role === b.role && a.workspaceId === b.workspaceId
    && a.agentId === b.agentId && a.updatedAt === b.updatedAt && a.messageCount === b.messageCount
}

/**
 * 团队（或它的一个频道）在左栏的状态点：有任务在等你 / 有对话跑完没看 → 红点；否则有任务在做 / 主对话在出字 → 转圈。
 * 不给 channel 时看整个团队（各频道都算）。
 */
function TeamStatusDot({ teamId, channel }: { teamId: string; channel?: string }) {
  const { t } = useTranslation()
  const waiting = useTeamThreadsStore(s => Object.entries(s.threads).some(([key, list]) => inScope(key, teamId, channel) && list.some(x => x.group === 'waiting')))
  const working = useTeamThreadsStore(s => Object.entries(s.threads).some(([key, list]) => inScope(key, teamId, channel) && list.some(x => x.group === 'working')))
  const unread = useChatStore(s => s.conversations.some(c => c.teamId === teamId && (channel === undefined || c.channel === channel) && !!s.unreadDoneConvIds[c.id]))
  const streaming = useChatStore(s => s.conversations.some(c => c.teamId === teamId && (channel === undefined || c.channel === channel) && !!s.streamingConvIds[c.id]))
  if (waiting || unread) {
    const label = t('shell.history.status.needsAttention')
    return <span role="img" aria-label={label} title={label} className="shrink-0 w-2 h-2 rounded-full bg-red-500" data-testid="team-status-dot" data-status="attention" />
  }
  if (working || streaming) {
    const label = t('shell.history.status.generating')
    return <span role="img" aria-label={label} title={label} className="shrink-0 w-3 h-3 rounded-full border-2 border-brand-400 border-t-transparent animate-spin" data-testid="team-status-dot" data-status="working" />
  }
  return null
}

function inScope(key: string, teamId: string, channel?: string): boolean {
  const [id, chan] = key.split('\n')
  return id === teamId && (channel === undefined || chan === channel)
}

