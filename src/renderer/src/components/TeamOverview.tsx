/**
 * TeamOverview —— 项目的总览（左栏与对话之间那一列）：主对话一行，下面是任务，按"哪些在等你"分四组；另两页是资料库和自动化。
 * 三栏的读法和邮件一样：左栏挑项目 → 这里挑主对话 / 某条任务 → 右边是那条对话本身。
 *
 * 这里什么都不存：任务列表和状态由主进程算好（teamThreadsStore，team:changed 一来就重拉），
 * 资料库是两样：主人自己放进来的资料（项目目录的 library/，在这里加和拿掉）和共享文件夹里现在有的成果（和对话里的成果卡同一套挑法）；
 * 自动化是绑在这个项目上的定时任务；
 * 用量按对话从用量流水里现算（每条任务花了多少放在行的悬停提示里，合计在任务列表底下一行，点开分出主对话 / 任务 / 各模型）。形状见 shared/team-thread.ts。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronRight, Clock, Folder, MessagesSquare, Plus, RotateCcw, Settings2, Square, Trash2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useAgentStore, teamHaltOf } from '../stores/agentStore'
import { useAppStore } from '../stores/appStore'
import { useChatStore } from '../stores/chatStore'
import { useTeamThreads, useTeamThreadsStore, type TeamThreadInfo } from '../stores/teamThreadsStore'
import { deliverableKindOf, pickTurnOutputs, type Deliverable, type OutputFile } from '../../../shared/turn-outputs'
import type { ThreadGroup, ThreadLive } from '../../../shared/team-thread'
import { toolLabel } from '../chat/toolPhrases'
import { openOutputFile } from '../utils/openInWorkspace'
import { fmtSize } from '../utils/format'
import type { Task } from '../types'
import { taskTriggerLabel } from './TasksPanel'
import { TeamAvatar } from './agent-mark'
import { ConvStatusDot } from './shared/ConvStatusDot'
import { KIND_ICON } from './messages/TurnOutputsCard'

const GROUP_ORDER: ThreadGroup[] = ['waiting', 'review', 'working', 'resolved']

type ModelUsage = { model: string; tokens: number; builtin?: boolean }
type ConversationUsage = { tokens: number; cost: number; calls: number; models?: ModelUsage[] }
/**
 * 用量只摆 token 数（写法同输入框上的用量卡），不摆钱数：App 记下的花费按模型目录的单价算，
 * 自定义端点的单价是占位值，和账单对不上（见 tests/e2e/bench-cost.ts）——宁可不显示，也不显示一个可能不对的钱数。
 */
const tokensText = (n: number): string => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n))

/** 正在做的那一步，一句话：工具的叫法 + 文件名 */
export function liveStepText(live: ThreadLive, t: TFunction): string {
  if (!live.startedAt) return t('teamOverview.queued')
  const step = [...live.steps].reverse().find(item => item.tool)
  if (!step?.tool) return t('teamOverview.starting')
  const file = step.path?.split(/[\\/]/).pop()
  return [t('teamOverview.steps', { count: live.count }), toolLabel(step.tool, t), file].filter(Boolean).join(' · ')
}

function StatusGlyph({ group }: { group: ThreadGroup }) {
  const { t } = useTranslation()
  const label = t(`teamOverview.groups.${group}`)
  if (group === 'waiting') return <span role="img" aria-label={label} title={label} className="shrink-0 h-2 w-2 rounded-full bg-red-500" />
  if (group === 'working') return <span role="img" aria-label={label} title={label} className="shrink-0 h-3 w-3 rounded-full border-2 border-brand-400 border-t-transparent animate-spin" />
  if (group === 'review') return <span role="img" aria-label={label} title={label} className="shrink-0 h-2 w-2 rounded-full bg-brand-500" />
  return <Check role="img" aria-label={label} className="shrink-0 h-3 w-3 text-surface-300" />
}

interface TeamOverviewProps {
  teamId: string
  channel?: string | null
  onClose?: () => void
  onOpenSettings?: () => void
}

export function TeamOverview({ teamId, channel, onClose, onOpenSettings }: TeamOverviewProps) {
  const { t } = useTranslation()
  const teams = useAgentStore(s => s.teams)
  const team = useMemo(() => teams.find(x => x.id === teamId), [teams, teamId])
  const halt = teamHaltOf(team)
  const threads = useTeamThreads(teamId, channel)
  const loadThreads = useTeamThreadsStore(s => s.load)
  const activeConversationId = useChatStore(s => s.activeConversationId)
  const mainId = useChatStore(s => s.conversations.find(c => c.teamId === teamId && (c.channel ?? null) === (channel ?? null) && c.config?.teamMain)?.id)
  const switchConversation = useChatStore(s => s.switchConversation)
  const openTeamMain = useChatStore(s => s.openTeamMain)
  const [tab, setTab] = useState<'tasks' | 'library' | 'automations'>('tasks')
  const [showResolved, setShowResolved] = useState(false)
  const settingsOpen = useAppStore(s => s.teamSettingsFor === teamId)

  useEffect(() => { void loadThreads(teamId, channel) }, [teamId, channel, loadThreads])

  // 用量：任务的状态一变（做完一条、开了一条）就重算一遍；正在跑的那条的数字不追着刷
  const [usage, setUsage] = useState<Record<string, ConversationUsage>>({})
  const usageStamp = `${mainId ?? ''}|${threads.map(x => `${x.id}:${x.group}`).join('|')}`
  useEffect(() => {
    const ids = [...(mainId ? [mainId] : []), ...threads.map(x => x.id)]
    if (ids.length === 0 || !window.api.getUsageByConversation) { setUsage({}); return }
    let cancelled = false
    window.api.getUsageByConversation(ids)
      .then((result: Record<string, ConversationUsage>) => { if (!cancelled) setUsage(result ?? {}) })
      .catch(() => { /* 查不到就不显示 */ })
    return () => { cancelled = true }
  }, [usageStamp]) // eslint-disable-line react-hooks/exhaustive-deps
  const totalTokens = Object.values(usage).reduce((sum, item) => sum + item.tokens, 0)
  // 合计那一行点开看的三样：主对话里协调用了多少、任务一共多少、各模型各多少（内置的并成一行，名字不露）
  const [showUsage, setShowUsage] = useState(false)
  const mainTokens = mainId ? usage[mainId]?.tokens ?? 0 : 0
  const usageByModel = useMemo<ModelUsage[]>(() => {
    const rows = new Map<string, ModelUsage>()
    for (const item of Object.values(usage)) {
      for (const entry of item.models ?? []) {
        const key = entry.builtin ? '\u0000builtin' : entry.model
        const row = rows.get(key)
        if (row) row.tokens += entry.tokens
        else rows.set(key, { ...entry })
      }
    }
    return Array.from(rows.values()).sort((a, b) => b.tokens - a.tokens)
  }, [usage])

  const grouped = useMemo(() => {
    const map: Record<ThreadGroup, TeamThreadInfo[]> = { waiting: [], review: [], working: [], resolved: [] }
    for (const thread of threads) map[thread.group].push(thread)
    return map
  }, [threads])

  const open = (id: string): void => {
    useAppStore.getState().setTeamSettingsFor(null)
    useAppStore.getState().setActiveView('chat')
    if (id !== activeConversationId) void switchConversation(id)
  }

  /** 行的悬停提示：这条任务用了多少（它请的帮手、验收判定都算在内）；还没记到用量就不提示 */
  const spent = (thread: TeamThreadInfo): string | undefined => {
    const tokens = usage[thread.id]?.tokens ?? 0
    return tokens > 0 ? t('teamOverview.threadUsage', { tokens: tokensText(tokens) }) : undefined
  }

  /** 改代码的任务多一行：能不能直接合进主人的仓库 · 没提交的 · 和哪条任务撞 · 分支（主进程试合并的结论，界面只翻成人话；列窄，要紧的放前面） */
  const codeLine = (thread: TeamThreadInfo): string => {
    const { branch, merge } = thread.code!
    if (!merge) return branch
    const title = (id: string): string => threads.find(x => x.id === id)?.title ?? id.slice(0, 8)
    return [
      merge.state === 'conflict' ? t('teamOverview.code.conflict', { count: merge.files?.length ?? 0 }) : t(`teamOverview.code.${merge.state}`),
      ...(merge.uncommitted ? [t('teamOverview.code.uncommitted', { count: merge.uncommitted })] : []),
      ...(merge.clashes ?? []).map(clash => t('teamOverview.code.clash', { title: title(clash.threadId) })),
      branch
    ].join(' · ')
  }

  const renderThread = (thread: TeamThreadInfo) => {
    const active = thread.id === activeConversationId
    const secondary = thread.ask ? t('teamOverview.asking', { tool: toolLabel(thread.ask, t) })
      : thread.live ? liveStepText(thread.live, t) : thread.legacy ? t('teamOverview.legacy') : thread.note
    // 行尾一个槽：平时是状态，悬停 / 键盘聚焦时原地换成这条任务此刻能做的那一个动作（停下 / 标完成 / 重新打开）。
    // 不用"浮一层盖住"的做法：列表的悬停底色是半透明的，盖不住下面的状态点
    const action = thread.legacy ? null
      : thread.group === 'working' ? { testId: 'team-thread-stop', label: t('teamOverview.stop'), icon: <Square className="h-3 w-3" />, tone: 'hover:text-red-500', run: () => void window.api.stopTeamThread?.(thread.id) }
      : thread.group === 'resolved' ? { testId: 'team-thread-reopen', label: t('teamOverview.reopen'), icon: <RotateCcw className="h-3 w-3" />, tone: 'hover:text-surface-700', run: () => void window.api.resolveTeamThread?.(thread.id, false) }
      : { testId: 'team-thread-resolve', label: t('teamOverview.resolve'), icon: <Check className="h-3.5 w-3.5" />, tone: 'hover:text-brand-600', run: () => void window.api.resolveTeamThread?.(thread.id, true) }
    return (
      <div
        key={thread.id}
        className={`group flex items-start rounded-md mb-0.5 transition-colors ${active ? 'bg-sidebar-active' : 'hover:bg-sidebar-hover'}`}
        data-testid="team-thread-row" data-thread-id={thread.id} data-group={thread.group} data-active={active ? 'true' : 'false'}
      >
        <button onClick={() => open(thread.id)} title={spent(thread)} className="min-w-0 flex-1 text-left pl-2.5 py-2">
          <span className="block truncate text-sw-base text-surface-700" data-testid="team-thread-title">{thread.title}</span>
          {secondary && <span className="block truncate text-sw-xs text-surface-400" data-testid="team-thread-note">{secondary}</span>}
          {thread.code && <span className={`block truncate text-sw-xs ${thread.code.merge?.state === 'conflict' || thread.code.merge?.clashes?.length ? 'text-amber-600' : 'text-surface-400'}`} title={codeLine(thread)} data-testid="team-thread-code">{codeLine(thread)}</span>}
        </button>
        <span className="relative shrink-0 w-8 h-9 flex items-center justify-center">
          {/* 动作钮平时透明地叠在状态上：鼠标悬停这一行、或键盘走到它身上才显出来，同时状态让位 */}
          {action && (
            <button onClick={action.run} title={action.label} aria-label={action.label} data-testid={action.testId}
              className={`peer absolute inset-0 m-auto h-6 w-6 flex items-center justify-center rounded text-surface-400 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-surface-100 ${action.tone}`}>
              {action.icon}
            </button>
          )}
          <span className={`pointer-events-none flex ${action ? 'group-hover:opacity-0 peer-focus-visible:opacity-0' : ''}`}><StatusGlyph group={thread.group} /></span>
        </span>
      </div>
    )
  }

  const tabClass = (on: boolean): string =>
    `px-2 py-1 rounded-md text-sw-sm transition-colors ${on ? 'bg-surface-100 text-surface-700 font-medium' : 'text-surface-400 hover:text-surface-600'}`

  return (
    <div className="h-full flex flex-col bg-surface-0 dark:bg-surface-50 border-r border-surface-100" data-testid="team-overview">
      <div className="shrink-0 flex items-center gap-2 px-3 py-2.5">
        <TeamAvatar teamId={teamId} size={22} className="shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-sw-base font-semibold text-surface-700 truncate" data-testid="team-overview-name">
            {team?.name ?? t('shell.history.deletedTeam')}{channel ? <span className="text-surface-400 font-normal"> › {channel}</span> : null}
          </p>
          {/* 名字下面一行只在项目停着时出现：暂停 / 归档 / 在云端电脑上 */}
          {halt && (
            <p className="text-sw-xs text-surface-400 truncate" data-testid="team-overview-summary">{t(`teamOverview.halt.${halt}`)}</p>
          )}
        </div>
        {onOpenSettings && (
          <button onClick={onOpenSettings} aria-pressed={settingsOpen} className={`p-1.5 rounded hover:bg-surface-100 transition-colors ${settingsOpen ? 'bg-surface-100' : ''}`} title={t('teamOverview.settings')} aria-label={t('teamOverview.settings')} data-testid="team-overview-settings">
            <Settings2 className="w-3.5 h-3.5 text-surface-400" />
          </button>
        )}
        {onClose && (
          <button onClick={onClose} className="p-1.5 rounded hover:bg-surface-100 transition-colors" title={t('teamOverview.close')} aria-label={t('teamOverview.close')}>
            <X className="w-3.5 h-3.5 text-surface-400" />
          </button>
        )}
      </div>

      {/* 主对话：永远第一行 */}
      <div className="shrink-0 px-2">
        <button
          onClick={() => { useAppStore.getState().setTeamSettingsFor(null); useAppStore.getState().setActiveView('chat'); void openTeamMain(teamId, channel ?? undefined) }}
          data-testid="team-overview-main" data-active={mainId && mainId === activeConversationId ? 'true' : 'false'}
          className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-left transition-colors ${
            mainId && mainId === activeConversationId ? 'bg-sidebar-active' : 'hover:bg-sidebar-hover'}`}
        >
          <MessagesSquare className="h-4 w-4 shrink-0 text-surface-500" strokeWidth={1.75} />
          <span className="flex-1 truncate text-sw-base text-surface-700">{t('teamOverview.main')}</span>
          {mainId && <ConvStatusDot id={mainId} />}
        </button>
      </div>

      <div className="shrink-0 flex items-center gap-1 px-3 pt-3 pb-1" role="tablist">
        <button role="tab" aria-selected={tab === 'tasks'} onClick={() => setTab('tasks')} className={tabClass(tab === 'tasks')} data-testid="team-overview-tab-tasks">
          {t('teamOverview.tasks')}{threads.length > 0 ? ` ${threads.filter(x => x.group !== 'resolved').length}` : ''}
        </button>
        <button role="tab" aria-selected={tab === 'library'} onClick={() => setTab('library')} className={tabClass(tab === 'library')} data-testid="team-overview-tab-library">
          {t('teamOverview.library')}
        </button>
        <button role="tab" aria-selected={tab === 'automations'} onClick={() => setTab('automations')} className={tabClass(tab === 'automations')} data-testid="team-overview-tab-automations">
          {t('teamOverview.automations')}
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
        {tab === 'tasks' ? (
          threads.length === 0 ? (
            <p className="px-2.5 py-3 text-sw-sm leading-relaxed text-surface-400" data-testid="team-overview-empty">{t('teamOverview.empty')}</p>
          ) : <>{GROUP_ORDER.map(group => {
            const items = grouped[group]
            if (items.length === 0) return null
            const collapsible = group === 'resolved'
            const expanded = !collapsible || showResolved
            return (
              <div key={group} data-testid="team-thread-group" data-group={group}>
                <button
                  onClick={collapsible ? () => setShowResolved(v => !v) : undefined}
                  aria-expanded={collapsible ? expanded : undefined}
                  className={`w-full flex items-center gap-1 px-2.5 pt-3 pb-1 text-sw-xs text-surface-400 ${collapsible ? 'hover:text-surface-600' : 'cursor-default'}`}
                >
                  <span className="font-medium">{t(`teamOverview.groups.${group}`)}</span>
                  <span>{items.length}</span>
                  {collapsible && <ChevronRight className={`h-3 w-3 transition-transform duration-200 ${expanded ? 'rotate-90' : ''}`} />}
                </button>
                {expanded && items.map(renderThread)}
              </div>
            )
          })}
          {totalTokens > 0 && (
            <div className="px-2.5 pt-4 text-sw-xs text-surface-300">
              <button onClick={() => setShowUsage(v => !v)} aria-expanded={showUsage} data-testid="team-overview-usage" className="flex items-center gap-1 hover:text-surface-500 transition-colors">
                <span>{t('teamOverview.usageTotal', { tokens: tokensText(totalTokens) })}</span>
                <ChevronRight className={`h-3 w-3 shrink-0 transition-transform duration-200 ${showUsage ? 'rotate-90' : ''}`} />
              </button>
              {showUsage && (
                <dl className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 text-surface-400" data-testid="team-overview-usage-detail">
                  <dt>{t('teamOverview.usageLead')}</dt><dd className="text-right tabular-nums">{tokensText(mainTokens)}</dd>
                  <dt>{t('teamOverview.usageTasks')}</dt><dd className="text-right tabular-nums">{tokensText(totalTokens - mainTokens)}</dd>
                  {usageByModel.length > 0 && <dt className="col-span-2 pt-1.5 text-surface-300">{t('teamOverview.usageByModel')}</dt>}
                  {usageByModel.map(entry => [
                    <dt key={`${entry.model}-name`} className="truncate" title={entry.builtin ? undefined : entry.model}>{entry.builtin ? t('chat.modelControl.builtinModel') : entry.model}</dt>,
                    <dd key={`${entry.model}-tokens`} className="text-right tabular-nums">{tokensText(entry.tokens)}</dd>
                  ])}
                </dl>
              )}
            </div>
          )}
          </>
        ) : tab === 'library' ? (
          <TeamLibrary teamId={teamId} threads={threads} />
        ) : (
          <TeamAutomations teamId={teamId} channel={channel} />
        )}
      </div>
    </div>
  )
}

interface LibraryItem { name: string; path: string; dir: boolean; size: number; files: number; mtime: number }
type LibraryFailure = { name: string; reason: 'too-big' | 'unsupported' | 'failed' }
const dragHasFiles = (e: React.DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files')

/**
 * 资料库，两段：
 *   你放的资料 —— 主人自己加的文件 / 文件夹（项目目录的 library/，是副本，AI 只读）。点「添加」挑，或直接拖进这一列；悬停一行能拿掉（进废纸篓）
 *   任务做的   —— 共享文件夹里现在有的成果（挑法同对话里的成果卡），标上是哪条任务做的
 * 什么都不存：两段都是每次从磁盘现读的（任务状态一变、项目目录一动就重读）。
 */
function TeamLibrary({ teamId, threads }: { teamId: string; threads: TeamThreadInfo[] }) {
  const { t } = useTranslation()
  const [files, setFiles] = useState<OutputFile[] | null>(null)
  // 没有这条通道（浏览器插件里）就只有「任务做的」那一段，和以前一样
  const canAdd = !!window.api.addToTeamLibrary
  // 文件夹要本机路径：拿不到本机路径的（网页）只能挑文件上传，没有「添加文件夹」
  const canAddFolder = canAdd && !!window.api.getPathForFile
  const [added, setAdded] = useState<LibraryItem[] | null>(canAdd ? null : [])
  const [busy, setBusy] = useState(false)
  const [failures, setFailures] = useState<LibraryFailure[]>([])
  const [confirming, setConfirming] = useState<string | null>(null)
  const [dropping, setDropping] = useState(false)
  const dragDepth = useRef(0)
  // 任务状态一变（做完一条）就重看一遍
  const stamp = threads.map(x => `${x.id}:${x.group}`).join('|')
  useEffect(() => {
    let cancelled = false
    window.api.listTeamOutputs?.(teamId)
      .then((list: OutputFile[]) => { if (!cancelled) setFiles(list ?? []) })
      .catch(() => { if (!cancelled) setFiles([]) })
    return () => { cancelled = true }
  }, [teamId, stamp])
  const loadAdded = useCallback((): void => {
    void window.api.listTeamLibrary?.(teamId)
      .then((list: LibraryItem[]) => setAdded(list ?? []))
      .catch(() => setAdded([]))
  }, [teamId])
  useEffect(() => {
    if (!canAdd) return
    loadAdded()
    return window.api.onTeamChanged?.((id: string) => { if (id === teamId) loadAdded() })
  }, [teamId, canAdd, loadAdded])

  const add = async (options: { paths?: string[]; pick?: 'files' | 'folders' }): Promise<void> => {
    setBusy(true)
    setFailures([])
    try {
      const result = await window.api.addToTeamLibrary(teamId, options)
      setFailures(result?.failed ?? [])
      loadAdded()
    } catch {
      /* 主进程那头出错：列表没变，照原样 */
    } finally {
      setBusy(false)
    }
  }
  const remove = async (name: string): Promise<void> => {
    setConfirming(null)
    await window.api.removeFromTeamLibrary?.(teamId, name)
    loadAdded()
  }
  // 拖进这一列 = 放进资料库。进出和悬停都不往上冒：整窗的"拖进输入框"提示（shared/FileDrop）在鼠标到这一列时自己灭掉；
  // 松手那一下照常往上冒，它看到已经被接走就只收尾、不再往输入框里放
  const dropProps = canAdd ? {
    onDragEnter: (e: React.DragEvent) => { if (!dragHasFiles(e)) return; e.preventDefault(); e.stopPropagation(); dragDepth.current++; setDropping(true) },
    onDragOver: (e: React.DragEvent) => { if (!dragHasFiles(e)) return; e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy' },
    onDragLeave: (e: React.DragEvent) => { if (!dragHasFiles(e)) return; e.stopPropagation(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDropping(false) },
    onDrop: (e: React.DragEvent) => {
      if (!dragHasFiles(e)) return
      e.preventDefault()
      dragDepth.current = 0
      setDropping(false)
      const paths = Array.from(e.dataTransfer.files).map(file => window.api.getPathForFile?.(file) as string | undefined).filter((path): path is string => !!path)
      if (paths.length > 0) void add({ paths })
    }
  } : {}

  const deliverables = useMemo<Deliverable[]>(() => pickTurnOutputs(files ?? []).deliverables, [files])
  const taskOf = (rel: string): string | undefined => {
    const top = rel.split('/')[0]
    return threads.find(x => x.folder && x.folder.split(/[\\/]/).pop() === top)?.title
  }
  const loaded = files !== null && added !== null
  const nothing = loaded && added.length === 0 && deliverables.length === 0
  const groupHeader = (label: string, count: number) => (
    <p className="flex items-center gap-1 px-2.5 pt-3 pb-1 text-sw-xs text-surface-400"><span className="font-medium">{label}</span><span>{count}</span></p>
  )
  return (
    <div className="relative min-h-full pt-1" data-testid="team-library" {...dropProps}>
      {nothing && <p className="px-2.5 py-3 text-sw-sm leading-relaxed text-surface-400" data-testid="team-library-empty">{t('teamOverview.libraryEmpty')}</p>}
      {canAdd && loaded && !nothing && groupHeader(t('teamOverview.libraryAdded'), added.length)}
      {(added ?? []).map(item => {
        const { icon: Icon, tint } = item.dir ? { icon: Folder, tint: 'text-surface-500' } : KIND_ICON[deliverableKindOf(item.name) ?? 'text']
        return (
          <div key={item.name} className="group rounded-md mb-0.5 hover:bg-sidebar-hover transition-colors" data-testid="team-library-added" data-name={item.name}>
            <div className="flex items-start">
              <button
                onClick={() => { if (item.dir) void window.api.openTeamFile?.(teamId, `library/${item.name}`); else openOutputFile(item.path, item.name) }}
                title={item.name}
                className="min-w-0 flex-1 text-left pl-2.5 py-2 flex items-start gap-2"
              >
                <Icon className={`mt-[2px] h-4 w-4 shrink-0 ${tint}`} strokeWidth={1.75} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sw-base text-surface-700">{item.name}</span>
                  <span className="block truncate text-sw-xs text-surface-400">{item.dir ? t('teamOverview.libraryFolder', { count: item.files }) : fmtSize(item.size)}</span>
                </span>
              </button>
              <span className="shrink-0 w-8 h-9 flex items-center justify-center">
                <button onClick={() => setConfirming(confirming === item.name ? null : item.name)} title={t('teamOverview.libraryRemove')} aria-label={t('teamOverview.libraryRemove')} data-testid="team-library-remove"
                  className="h-6 w-6 flex items-center justify-center rounded text-surface-400 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-surface-100 hover:text-red-500">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </span>
            </div>
            {confirming === item.name && (
              <div className="flex items-center gap-3 pl-[34px] pr-2.5 pb-2 text-sw-xs" data-testid="team-library-remove-confirm">
                <span className="text-surface-500">{t('teamOverview.libraryRemoveConfirm')}</span>
                <button onClick={() => { void remove(item.name) }} className="text-red-500 hover:text-red-600" data-testid="team-library-remove-yes">{t('teamOverview.libraryRemoveYes')}</button>
                <button onClick={() => setConfirming(null)} className="text-surface-400 hover:text-surface-600">{t('teamInspector.actions.cancel')}</button>
              </div>
            )}
          </div>
        )
      })}
      {canAdd && loaded && (
        <div className="flex items-center gap-2 px-2.5 py-2 text-sw-sm text-brand-500" data-testid="team-library-add">
          <Plus className="h-4 w-4 shrink-0" strokeWidth={1.75} />
          {busy ? <span className="text-surface-400">{t('teamOverview.libraryAdding')}</span> : (
            <>
              <button onClick={() => { void add({ pick: 'files' }) }} className="hover:text-brand-600" data-testid="team-library-add-files">{t('teamOverview.libraryAddFiles')}</button>
              {canAddFolder && (
                <>
                  <span className="text-surface-300" aria-hidden>·</span>
                  <button onClick={() => { void add({ pick: 'folders' }) }} className="hover:text-brand-600" data-testid="team-library-add-folder">{t('teamOverview.libraryAddFolder')}</button>
                </>
              )}
            </>
          )}
        </div>
      )}
      {failures.map(item => (
        <p key={item.name} role="status" className="px-2.5 pb-1 text-sw-xs leading-relaxed text-red-500" data-testid="team-library-failed">{t(`teamOverview.libraryFailed.${item.reason}`, { name: item.name })}</p>
      ))}
      {deliverables.length > 0 && canAdd && groupHeader(t('teamOverview.libraryMade'), deliverables.length)}
      {deliverables.map(item => {
        const { icon: Icon, tint } = KIND_ICON[item.kind]
        const from = taskOf(item.file.rel)
        return (
          <button
            key={item.file.path ?? item.file.rel}
            onClick={() => { if (item.file.path) openOutputFile(item.file.path, item.name) }}
            title={item.file.rel}
            data-testid="team-library-item"
            className="w-full flex items-start gap-2 px-2.5 py-2 rounded-md text-left hover:bg-sidebar-hover transition-colors"
          >
            <Icon className={`mt-[2px] h-4 w-4 shrink-0 ${tint}`} strokeWidth={1.75} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sw-base text-surface-700">{item.name}</span>
              <span className="block truncate text-sw-xs text-surface-400">
                {[t(`chat.outputs.kind.${item.kind}`), from].filter(Boolean).join(' · ')}
              </span>
            </span>
          </button>
        )
      })}
      {dropping && (
        <div aria-hidden data-testid="team-library-drop" className="pointer-events-none absolute inset-1 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-brand-400 bg-brand-50/60 dark:bg-brand-900/20">
          <span className="px-3 py-1.5 rounded-full bg-surface-0/90 dark:bg-surface-50/90 text-sw-sm text-brand-600 dark:text-brand-400 shadow-sm">{t('teamOverview.libraryDrop')}</span>
        </div>
      )}
    </div>
  )
}

/** 自动化：绑在这个项目（频道）上的定时任务。到点发进主对话、在那里分流（主对话里也能用 manage_task 建）；管理（改、停、删）在「自动化」页 */
function TeamAutomations({ teamId, channel }: { teamId: string; channel?: string | null }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage || i18n.language
  const [tasks, setTasks] = useState<Task[] | null>(null)
  const [adding, setAdding] = useState(false)
  const load = (): void => {
    void (window.api.listTasks?.() ?? Promise.resolve([]))
      .then((list: Task[]) => setTasks((list ?? []).filter(task => task.teamId === teamId && (task.channel ?? null) === (channel ?? null))))
      .catch(() => setTasks([]))
  }
  useEffect(load, [teamId, channel]) // eslint-disable-line react-hooks/exhaustive-deps
  // 复盘是一条定时任务模板，不是新机制（设计稿 §6）：每周一 09:00 让主对话修剪项目记忆、把共享文件夹里值得记的写下来
  const retroName = t('teamInspector.retro.name')
  const addRetro = async (): Promise<void> => {
    setAdding(true)
    try {
      await window.api.createTask?.({
        name: retroName,
        enabled: true,
        teamId,
        ...(channel ? { channel } : {}),
        trigger: { type: 'schedule', schedule: { type: 'fixed', time: '09:00', days: ['mon'] } },
        prompt: t('teamInspector.retro.prompt'),
        conversationMode: 'per-run',
        smartSilence: true
      })
      load()
    } finally {
      setAdding(false)
    }
  }
  if (!tasks) return null
  return (
    <div className="pt-1" data-testid="team-automations">
      {tasks.length === 0 && (
        <p className="px-2.5 py-3 text-sw-sm leading-relaxed text-surface-400" data-testid="team-automations-empty">{t('teamOverview.automationsEmpty')}</p>
      )}
      {tasks.map(task => (
        <button
          key={task.id}
          onClick={() => useAppStore.getState().setActiveView('tasks')}
          data-testid="team-automation-item"
          className="w-full flex items-start gap-2 px-2.5 py-2 rounded-md text-left hover:bg-sidebar-hover transition-colors"
        >
          <Clock className={`mt-[2px] h-4 w-4 shrink-0 ${task.enabled ? 'text-surface-500' : 'text-surface-300'}`} strokeWidth={1.75} />
          <span className="min-w-0 flex-1">
            <span className={`block truncate text-sw-base ${task.enabled ? 'text-surface-700' : 'text-surface-400'}`}>{task.name}</span>
            <span className="block truncate text-sw-xs text-surface-400">
              {task.enabled ? taskTriggerLabel(task, t, locale) : t('teamOverview.automationPaused')}
            </span>
          </span>
        </button>
      ))}
      {!tasks.some(task => task.name === retroName) && (
        <button
          onClick={() => { void addRetro() }}
          disabled={adding}
          data-testid="team-add-retro"
          className="mt-1 w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-left text-sw-sm text-brand-500 hover:bg-sidebar-hover hover:text-brand-600 disabled:opacity-50 transition-colors"
        >
          <Plus className="h-4 w-4 shrink-0" strokeWidth={1.75} />{t('teamInspector.actions.addRetro')}
        </button>
      )}
    </div>
  )
}
