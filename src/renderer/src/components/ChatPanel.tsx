import { useRef, useEffect, useCallback, useState, useMemo } from 'react'
import { MessageBubble } from './MessageBubble'
import { StreamingArea } from './StreamingArea'
import { TurnOutputsCard, type OutputPreview } from './messages/TurnOutputsCard'
import { ThreadLiveBlock } from './messages/ThreadLiveBlock'
import { useTeamThreads } from '../stores/teamThreadsStore'
import { isPreviewAnchor, outputFilesFromMessages, turnFileWindow } from '../chat/turnOutputs'
import { useArtifactStore } from '../stores/artifactStore'
import { referencedMaterialIds } from './artifacts/dcRuntime'
import { useConversationWorkingDir } from '../hooks/useConversationWorkingDir'
import { useAppStore } from '../stores/appStore'
import { useChatStore } from '../stores/chatStore'
import { useAgentStore, type TeamSummary } from '../stores/agentStore'
import { ArrowDown, Bot, Focus } from 'lucide-react'
import { TeamAvatar, WorkspaceAvatar } from './agent-mark'
import { countDialogueMessages, isRegeneratableAssistantMessage } from '../chat/messages'
import { groupTurns } from '../chat/groupTurns'
import { isShownInNeedsYouDock, pendingAskMessage } from '../chat/needsYou'
import { ProcessGroup } from './ProcessGroup'
import { useTranslation } from 'react-i18next'

interface ChatPanelProps {
  appName?: string
}

/** 「对话较长」的提示：上下文用到预算的这个比例、或者已经压缩过一次，才提 */
const LONG_CONVERSATION_USAGE = 0.8
/** 没有用量数据时的兜底：用户自己发了这么多条 */
const LONG_CONVERSATION_TURNS = 30

/** 零步骤分割线用的空步骤数组 —— 提到模块级是为了 ProcessGroup 的 memo 比较器:
 *  每次渲染现造一个 [] 虽然长度相等也能过比较,但共用一个引用能直接走引用相等的快路径。 */
const NO_PROCESS_STEPS: never[] = []
/** 能在磁盘上改文件、又不在对话记录里留下路径的工具 */
const SHELL_TOOLS = new Set(['bash', 'powershell', 'execute_code'])
const NO_OUTPUT_FILES: never[] = []

const AGENT_CREATING_STEPS = [
  { key: 'chat.panel.creating.readingConversation', delay: 0 },
  { key: 'chat.panel.creating.analyzingRole', delay: 2000 },
  { key: 'chat.panel.creating.extractingKnowledge', delay: 5000 },
  { key: 'chat.panel.creating.generatingPersona', delay: 8000 },
]

function AgentCreatingProgress() {
  const { t } = useTranslation()
  const [step, setStep] = useState(0)
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    const interval = setInterval(() => setElapsed(e => e + 1), 1000)
    return () => clearInterval(interval)
  }, [])

  useEffect(() => {
    const timers = AGENT_CREATING_STEPS.slice(1).map((s, i) =>
      setTimeout(() => setStep(i + 1), s.delay)
    )
    return () => timers.forEach(clearTimeout)
  }, [])

  const currentStep = AGENT_CREATING_STEPS[step]

  return (
    <div className="flex justify-center my-3 animate-fade-in">
      <div className="flex flex-col items-center gap-2 px-5 py-3 rounded-xl bg-brand-50/80 dark:bg-brand-900/20 border border-brand-200/60 dark:border-brand-700">
        <div className="flex items-center gap-2 text-brand-600 dark:text-brand-400 text-sw-sm font-medium">
          <div className="w-3.5 h-3.5 border-2 border-brand-300 border-t-brand-600 rounded-full animate-spin" />
          {currentStep ? t(currentStep.key) : null}
        </div>
        <div className="flex items-center gap-3 text-sw-xs text-brand-400 dark:text-brand-500">
          <span>{t('chat.panel.elapsedSeconds', { count: elapsed })}</span>
          <div className="flex gap-1">
            {AGENT_CREATING_STEPS.map((_, i) => (
              <div key={i} className={`w-1.5 h-1.5 rounded-full transition-colors ${i <= step ? 'bg-brand-500' : 'bg-brand-200 dark:bg-brand-700'}`} />
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function isNearBottom(el: HTMLElement, threshold = 60): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold
}

/**
 * 项目对话还空着时的那一屏：项目头像 + 名字 + 一句话（项目里只有一个 AI，没有成员可摆）。
 * 主对话说"这里怎么用"；项目还是空的（章程一个字都没写）时换成"先说说它是做什么的"。
 * 章程只在项目详情里有、列表里没有，所以这一屏出现时现读一次；项目一有变动（列表重拉，比如刚写了章程）跟着重读。
 * 带频道的老项目不判空（频道各有章程，详情里只有项目那一份）。
 */
function TeamOnboarding({ teamId, channel, team, isMain }: { teamId: string; channel?: string | null; team?: TeamSummary; isMain: boolean }) {
  const { t } = useTranslation()
  const [blank, setBlank] = useState(false)
  useEffect(() => {
    setBlank(false)
    if (!isMain || channel || !window.api.getTeam) return
    let cancelled = false
    window.api.getTeam(teamId)
      .then((detail: { charter?: string } | null) => { if (!cancelled) setBlank(!!detail && !detail.charter?.trim()) })
      .catch(() => { /* 读不到就按不是空的说 */ })
    return () => { cancelled = true }
  }, [teamId, channel, isMain, team])
  return (
    <div className="flex flex-col items-center justify-center h-full px-4 pb-4 max-w-lg mx-auto" data-testid="team-onboarding">
      <TeamAvatar teamId={teamId} size={56} className="mb-3" />
      <p className="font-display text-sw-lg font-bold text-surface-700 tracking-tight mb-1">
        {team?.name ?? t('shell.history.deletedTeam')}{channel ? ` › ${channel}` : ''}
      </p>
      <p className="text-sw-sm text-surface-400 mb-2 max-w-sm text-center leading-relaxed" data-testid="team-onboarding-hint" data-blank={blank ? 'true' : 'false'}>
        {!isMain ? t('chat.team.ready') : blank ? t('chat.team.founding') : t('teamOverview.mainHint')}
      </p>
    </div>
  )
}

export function ChatPanel({ appName }: ChatPanelProps) {
  const { t } = useTranslation()
  const { currentRole } = useAppStore()
  // 离散 selector(不再整 store 解构)—— ChatPanel 只在这些低频字段变化时重渲染,
  // 流式 token 写的是 liveStreamStore,与本组件解耦,不会触发整页重渲染。
  const messages = useChatStore(s => s.messages)
  const isStreaming = useChatStore(s => s.isStreaming)
  // 只取"当前会话通没通"这一个布尔,一轮里只翻一次,不会随 token 抖动
  const modelResponded = useChatStore(s => !!s.modelRespondedConvIds[s.activeConversationId || ''])
  const regenerate = useChatStore(s => s.regenerate)
  const editAndResend = useChatStore(s => s.editAndResend)
  const activeConversationId = useChatStore(s => s.activeConversationId)
  const activeWorkspaceId = useChatStore(s => s.activeWorkspaceId)
  const activeTeamId = useChatStore(s => s.activeTeamId)
  const activeChannel = useChatStore(s => s.activeChannel)
  // 项目（shared/team-thread.ts）：任务的成果卡只列它自己的文件夹；主对话的只列它自己做的（不在任何任务文件夹里的），只开了任务的轮次没有卡
  const activeConvConfig = useChatStore(s => s.conversations.find(c => c.id === s.activeConversationId)?.config)
  const isTeamMain = !!activeConvConfig?.teamMain
  const threadFolder: string | undefined = activeConvConfig?.teamThread?.folder
  const isTeamThread = !!activeConvConfig?.teamThread
  const activeTitle = useChatStore(s => s.conversations.find(c => c.id === s.activeConversationId)?.title)
  // 这条对话是一条正在无人值守地跑的任务时，它的现场（走到哪一步）由主进程给，对话记录要等这一轮跑完才有
  const teamThreads = useTeamThreads(activeTeamId, activeChannel)
  const liveThread = useMemo(() => teamThreads.find(x => x.id === activeConversationId && x.live), [teamThreads, activeConversationId])
  const teams = useAgentStore(s => s.teams)
  const activeTeam = useMemo(() => teams.find(x => x.id === activeTeamId), [teams, activeTeamId])
  const focusStream = useAppStore(s => s.focusStream)
  const toggleFocusStream = useAppStore(s => s.toggleFocusStream)
  const workspaces = useAgentStore(s => s.workspaces)
  const activeWorkspace = useMemo(
    () => workspaces.find(w => w.id === activeWorkspaceId),
    [workspaces, activeWorkspaceId]
  )
  const loadWorkspaces = useAgentStore(s => s.loadWorkspaces)
  const { createFromConversation, creating: creatingAgent } = useAgentStore()
  const [savedAgentName, setSavedAgentName] = useState<string | null>(null)

  // 加载 Agent 模板（只在首次）
  useEffect(() => { loadWorkspaces() }, [])

  const handleSaveAsAgent = useCallback(async () => {
    if (!activeConversationId || creatingAgent) return
    try {
      const workspace = await createFromConversation(activeConversationId)
      setSavedAgentName(workspace.meta.name)
      setTimeout(() => setSavedAgentName(null), 4000)
    } catch (err) {
      console.error('[ChatPanel] 保存 Agent 失败:', err)
    }
  }, [activeConversationId, creatingAgent, createFromConversation])
  const onRegenerate = regenerate
  const onEditAndResend = editAndResend
  const messageCount = useMemo(() => countDialogueMessages(messages), [messages])
  // 「对话较长，建议新建」：看的是上下文真的快满了没有（用量圆环同一份数据），不是消息条数。
  // 以前数消息条数（过程里每一步都算一条）：一件三十多步的任务做完，只问了一句话就被提示「对话较长」
  // （2026-11-18 真机截图）。任务越长这个提示越没道理。
  const contextUsage = useChatStore(s => s.activeConversationId ? s.contextUsage[s.activeConversationId] : undefined)
  const conversationIsLong = useMemo(() => {
    if (contextUsage && contextUsage.budget > 0) return contextUsage.compacted || contextUsage.promptTokens >= contextUsage.budget * LONG_CONVERSATION_USAGE
    return messages.filter(m => m.role === 'user' && (!m.messageKind || m.messageKind === 'user')).length > LONG_CONVERSATION_TURNS
  }, [contextUsage, messages])
  // 最后一条消息的 id —— 传给 MessageBubble 判断"是否是当前流式输出的最后一条 assistant 消息"
  // (原来每条 MessageBubble 各自订阅 store 算这个,导致任意新消息追加时全部历史消息重渲染;
  // 现在在此单点算好,作为稳定 prop 逐条传入,未命中的消息拿到的始终是同一个 false)。
  const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : null
  const scrollRef = useRef<HTMLDivElement>(null)
  const userScrolledUp = useRef(false)
  const [detached, setDetached] = useState(false) // 用户上滑脱离贴底 → 显示"跳到最新"提示

  const handleScroll = useCallback(() => {
    if (scrollRef.current) {
      const up = !isNearBottom(scrollRef.current)
      userScrolledUp.current = up
      setDetached(up)
    }
  }, [])

  const jumpToBottom = useCallback(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    userScrolledUp.current = false
    setDetached(false)
  }, [])

  // 会话切换 → 回到底部 + 复位（新会话总是看最新）
  useEffect(() => {
    userScrolledUp.current = false
    setDetached(false)
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [activeConversationId])

  // 消息变化（含流式追加工具卡 / 消息）→ **仅当用户没上滑时**才贴底：尊重用户上滑查看历史，
  // 不再每次追加就把用户拽回底部（原实现在这里 reset userScrolledUp + 强制贴底，导致生成中无法上滑）。
  useEffect(() => {
    if (!userScrolledUp.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [messages])

  // 流式滚动跟随已迁入 <StreamingArea>(它订阅 liveStreamStore,随 token 重渲染),
  // ChatPanel 不再因流式内容变化而跑这个 effect。


  // 还在等人点头的权限请求（到达时登记、应答 / 中止 / 轮次结束时摘掉）。记录里状态还是 pending、
  // 却不在册的，是上次没等到回答就结束的旧请求：不再留在台面上要人点，折进过程清单留一行
  const livePermissions = useChatStore(s => s.inlinePermissionRequests)
  const isLivePermission = useCallback((requestId: string) => livePermissions.has(requestId), [livePermissions])

  // 按 turn 分组 + 找最后一条可重新生成的 assistant 消息 —— 两者都只依赖 messages 身份。
  // 用 useMemo 锁在"提交边界"(messages 变化时)重算,不再随流式 token 每次渲染重跑
  // O(messages) 的分组/扫描(这是消除卡顿的派生侧关键点)。
  const { turns, lastAssistantId } = useMemo(() => {
    let lastAssistantIdx = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      // 只在最后一个用户回合里找可重新生成的回答。系统恢复提示不是 AI 回答，
      // 若当前回合只有这条提示，不能把上一轮的回答错误地挂上“重新生成”。
      if (messages[i].role === 'user' && messages[i].messageKind !== 'runtime-context') break
      if (isRegeneratableAssistantMessage(messages[i])) {
        lastAssistantIdx = i
        break
      }
    }
    return {
      turns: groupTurns(messages, { streamingLastTurn: isStreaming, isLivePermission }),
      lastAssistantId: lastAssistantIdx >= 0 ? messages[lastAssistantIdx]?.id ?? null : null
    }
  }, [messages, isStreaming, isLivePermission])
  // 还没回答的那条提问（带选项 / 表单）：它由输入框上方的「需要你」卡负责，对话流里不再画一遍
  const pendingAskId = useMemo(() => pendingAskMessage(messages)?.id ?? null, [messages])

  // 轮尾「成果」卡用：每一轮从对话记录里看得出来的文件（生成 / 导出 / 写下的，含帮手写的），
  // 和这一轮在磁盘上动文件的时间窗。和 turns 同一个提交边界重算
  // 成果卡拿工作目录把「相对路径写下的文件」补成完整路径。项目对话（按共享文件夹另算）和云端电脑（文件不在本机）不给
  const workingDir = useConversationWorkingDir()
  const outputBaseDir = workingDir.cloud || workingDir.team ? undefined : workingDir.dir
  // 被某一页引用的场景文件是那一页的零件，不单独算一件成果（成果卡只摆要打开来看的那一件）
  const materialIds = referencedMaterialIds(useArtifactStore(state => state.artifacts))
  const turnOutputs = useMemo(() => new Map(turns.map(turn => {
    const messages = [...turn.processMsgs, ...turn.deliverables, ...turn.finalMsgs]
    // 这一轮做出来的预览：同一件改过几次只算一件（按最后一次的标题）。做完后和文件成果摆在同一张成果卡里
    const previews = new Map<string, OutputPreview>()
    for (const message of turn.deliverables) {
      const ref = message.artifactRef
      if (isPreviewAnchor(message) && ref && !message.toolIsError && !materialIds.has(ref.id)) previews.set(ref.id, { id: ref.id, type: ref.type, title: ref.title })
    }
    // 这一轮跑过命令：文件可能是命令行改的，对话记录里没有点名的路径——成果卡要到工作目录里再找一遍 Pal 做的应用。
    // 没跑过命令的轮次不找（长对话一屏几十张卡，每张都去扫一遍工作目录不值）
    const ranCommands = messages.some(message => message.role === 'tool' && SHELL_TOOLS.has(message.toolName ?? ''))
    return [turn.id, { files: outputFilesFromMessages(messages, outputBaseDir), window: turnFileWindow(turn.userMsg?.timestamp ?? 0, messages), previews: Array.from(previews.values()), ranCommands }]
  })), [turns, outputBaseDir, materialIds])

  // 长会话渲染窗口化：打开/切换会话只挂载最近 TURN_WINDOW_STEP 轮，更早的点按钮再挂
  // （水合大头——IPC 与 JSON 体积——已由附件 sidecar 化解决，这里只治首帧 mount 数量）。
  // 展开时按 scrollHeight 差值补偿 scrollTop，避免内容前插导致视口跳动。
  const TURN_WINDOW_STEP = 30
  const [turnWindow, setTurnWindow] = useState(TURN_WINDOW_STEP)
  useEffect(() => { setTurnWindow(TURN_WINDOW_STEP) }, [activeConversationId])
  const hiddenTurnCount = Math.max(0, turns.length - turnWindow)
  const visibleTurns = hiddenTurnCount > 0 ? turns.slice(hiddenTurnCount) : turns
  const handleLoadEarlierTurns = useCallback(() => {
    const el = scrollRef.current
    const prevHeight = el?.scrollHeight ?? 0
    setTurnWindow(w => w + TURN_WINDOW_STEP)
    requestAnimationFrame(() => {
      if (el) el.scrollTop += el.scrollHeight - prevHeight
    })
  }, [])

  const conversationConfig = useChatStore(s => s.conversationConfig)
  // 会话简报：跟在第一条用户消息下面的一行小标签（只显示值：原型 / 项目名 / 资料名）。
  // 用 useMemo 钉住元素引用——MessageBubble 的 memo 按 footer 引用比较，每帧新建会让第一条消息随每个流式 chunk 重渲
  const firstUserMessageId = useChatStore(s => s.messages.find(m => m.role === 'user')?.id)
  const briefFooter = useMemo(() => {
    const cfg = conversationConfig
    if (!cfg) return null
    const brief = cfg.roleBrief && Object.values(cfg.roleBrief).find(b => b && Object.keys(b).length > 0)
    const chips = [
      ...(cfg.projectName ? [`📁 ${cfg.projectName}`] : []),
      ...(brief ? Object.values(brief).map(v => Array.isArray(v) ? v.join(', ') : String(v)).filter(Boolean) : []),
      ...(cfg.initialAssets || []).map((a: any) => `${a.sourceType === 'figma' ? '🎨' : a.sourceType === 'codebase' ? '📁' : '📎'} ${a.fileName}`)
    ]
    if (chips.length === 0) return null
    return (
      <div className="mt-1 flex flex-wrap justify-end gap-1" data-testid="brief-chips" title={t('chat.panel.briefTitle')}>
        {chips.map((chip, i) => (
          <span key={i} className="px-1.5 py-0.5 rounded text-sw-xs leading-4 bg-brand-50 text-brand-600 dark:bg-brand-900/30 dark:text-brand-400">{chip}</span>
        ))}
      </div>
    )
  }, [conversationConfig, t])

  return (
    <div className="op-chat-panel relative flex-1 min-h-0">
    {/* 团队话题徽标：左上角一枚，告诉你这条话题跑在哪个团队 / 频道里 */}
    {activeTeamId && (
      <div
        className="absolute top-2 left-3 z-20 flex items-center gap-1.5 px-2 py-1 rounded-full bg-surface-0/80 dark:bg-surface-50/80 border border-surface-100 text-sw-xs text-surface-500 backdrop-blur"
        data-testid="team-badge"
      >
        <TeamAvatar teamId={activeTeamId} size={14} />
        {isTeamThread ? (
          <>
            {/* 任务里：团队名是回主对话的门，后面跟这条任务的名字 */}
            <button
              onClick={() => void useChatStore.getState().openTeamMain(activeTeamId, activeChannel ?? undefined)}
              title={t('teamOverview.back')}
              data-testid="thread-back"
              className="truncate max-w-[140px] hover:text-brand-600 dark:hover:text-brand-400 transition-colors"
            >
              {activeTeam?.name ?? t('shell.history.deletedTeam')}{activeChannel ? ` › ${activeChannel}` : ''}
            </button>
            <span className="text-surface-300">›</span>
            <span className="truncate max-w-[220px] text-surface-700" data-testid="thread-title">{activeTitle}</span>
          </>
        ) : (
          <span className="truncate max-w-[220px]">{activeTeam?.name ?? t('shell.history.deletedTeam')}{activeChannel ? ` › ${activeChannel}` : ''}</span>
        )}
      </div>
    )}
    {/* Focus 模式开关:低调常在,右上角。开启后已完成的 turn 只留 user/过程摘要条/最终回答。 */}
    <button
      onClick={toggleFocusStream}
      data-testid="focus-stream-toggle"
      title={focusStream ? t('chat.panel.focusEnabledTitle') : t('chat.panel.focusDisabledTitle')}
      aria-pressed={focusStream}
      className={`absolute top-2 right-2 z-20 p-1.5 rounded-lg transition-colors ${
        focusStream
          ? 'text-brand-600 dark:text-brand-400 bg-brand-50 dark:bg-brand-900/30'
          : 'text-surface-300 hover:text-surface-500 hover:bg-surface-50'
      }`}
    >
      <Focus className="w-3.5 h-3.5" />
    </button>
    {/* 向下滚进输入框底下 —— 这一半 pass-behind 是真的(输入框和消息列在同一个
        未被裁剪的层里)。向上钻标题栏那一半做不到:.op-app-body 和 .op-app-shell
        都是 overflow:hidden,绝对定位后代探出去的部分会被裁掉,实测标题栏那条带
        在「有内容滚到底下」和「没有」两种状态下像素完全一致。曾经写过 -top-10,
        那是个看不见的假探出,只会误导后来的人。标题栏的通透感由窗口 vibrancy 提供。 */}
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      data-testid="chat-scroll"
      className="absolute inset-0 overflow-y-auto overflow-x-hidden px-5 [&>*]:max-w-[880px] [&>*]:mx-auto"
      style={{
        // 顶边渐隐：左上的团队徽标 / 右上的专注开关浮在消息上面，内容滚到它们底下时淡出去，
        // 不再和徽标的字叠在一起（2026-11-12 截图：徽标压在一行标题上）。静止时第一条消息在渐隐带以下
        // 团队话题：徽标那一条（30px）整条让出来，再用 16px 淡入；普通对话只有右上角一个小开关，轻轻淡一下就够
        paddingTop: activeTeamId ? '52px' : '20px',
        maskImage: `linear-gradient(to bottom, transparent ${activeTeamId ? 30 : 0}px, #000 ${activeTeamId ? 46 : 16}px)`,
        WebkitMaskImage: `linear-gradient(to bottom, transparent ${activeTeamId ? 30 : 0}px, #000 ${activeTeamId ? 46 : 16}px)`,
        paddingBottom: 'calc(var(--op-dock-h) + var(--op-dock-gap))',
        scrollPaddingBottom: 'calc(var(--op-dock-h) + var(--op-dock-gap))',
      }}
    >
      {messages.length === 0 && !isStreaming && activeTeamId && !liveThread && (
        <TeamOnboarding teamId={activeTeamId} channel={activeChannel} team={activeTeam} isMain={isTeamMain} />
      )}
      {messages.length === 0 && !isStreaming && activeWorkspace && !activeTeamId && (
        <div className="flex flex-col items-center justify-center h-full px-4 pb-4 max-w-lg mx-auto" data-testid="agent-onboarding">
          <WorkspaceAvatar workspaceId={activeWorkspace.id} size={56} className="text-5xl mb-3" />
          <p className="font-display text-sw-lg font-bold text-surface-700 tracking-tight mb-1">
            {activeWorkspace.name}
          </p>
          <p className="text-sw-base text-surface-400 text-center leading-relaxed mb-4">
            {activeWorkspace.description}
          </p>
          <p className="text-sw-sm text-surface-400 mb-2">{t('chat.panel.agentReady')}</p>
        </div>
      )}


      {hiddenTurnCount > 0 && (
        <div className="flex justify-center mb-3">
          <button
            onClick={handleLoadEarlierTurns}
            data-testid="load-earlier-turns"
            className="px-3 py-1 rounded-full text-chat-meta text-ink-secondary border border-border hover:bg-surface-50 transition-colors"
          >
            {t('chat.panel.loadEarlierTurns', {
              loadCount: Math.min(TURN_WINDOW_STEP, hiddenTurnCount),
              remainingCount: hiddenTurnCount,
            })}
          </button>
        </div>
      )}
      {visibleTurns.map((turn, turnIdx) => {
        const isLastTurn = turnIdx === visibleTurns.length - 1
        const turnActive = isStreaming && isLastTurn
        // 单一过程段(文字模式)沿用「整轮耗时」(用户发送→最终回答);
        // 多过程段(语音流交错)各段用自身消息时间跨度,更贴合那次工具调用本身
        // 一轮至多一个过程段(groupTurns 的结构不变量),所以耗时锚点无条件传下去。
        const processSegCount = turn.segments.filter(s => s.kind === 'process').length
        // 整轮终点 = 本轮最后一条产出的时间戳。**三桶都要看**:只看 finalMsgs 会把
        // "以图收尾"算短,只看 final + 交付物会把"以工具收尾"算短(轮次里若有一条更早的
        // 语音/通知当 final,终点就被钉在那条上,40 秒的轮次写成 11 秒),甚至能算出
        // 早于起点的终点、被 Math.max(0, …) 夹成 0。
        const turnEndTs = Math.max(
          turn.finalMsgs[turn.finalMsgs.length - 1]?.timestamp ?? 0,
          turn.deliverables[turn.deliverables.length - 1]?.timestamp ?? 0,
          turn.processMsgs[turn.processMsgs.length - 1]?.timestamp ?? 0
        ) || undefined
        // 一步过程都没有的轮次照样收口:模型直接作答、只出了一件成品、或者 prompt 发出去
        // AI 服务就报错 —— 只要 AI 开过口就画线,线上是耗时读数、线下是内容。
        // **正在跑的轮次也画**:流式区那个带边框的"努力思考中…"气泡已经删了,这条扫光的
        // 「处理中 N 秒」就是从按下回车到第一步落地之间唯一的反馈,不能等到有产出才出现。
        // 已完成又什么都没回来的空转轮次不画 —— 那才是无中生有。
        const bareDivider = processSegCount === 0 && (turn.hasAiOutput || turnActive)
        // 按下回车了,但模型一个事件都还没吐 —— 这一行写「等待模型响应 N 秒」。
        // 等待与生成仍是两个状态，但秒数从 0 连续可见，首字节到达时不会凭空跳数。
        // hasAiOutput 是第二重保险:本轮已经落下过消息(重开会话续流、注入历史)时,
        // 模型显然早就开过口了,不该因为内存里的标志位是初值就退回"连接中"。
        const awaitingModel = turnActive && !modelResponded && !turn.hasAiOutput
        const turnInterrupted = turn.finalMsgs.some(
          message => message.messageSubtype === 'runtime-interrupted'
        )
        // 这一轮正卡在「等你点头」上：状态行如实写「等你确认」，不再扫光装作还在处理
        // 做完的一轮：成果（预览 + 文件）都收在回答下面那一张成果卡里；执行中预览一做出来就摆在原地，能马上点开看
        const outputsCardShown = !turnActive && !!turn.userMsg && turn.hasAiOutput
        const awaitingUser = turnActive && turn.finalMsgs.some(
          message => !!message.permissionRequest && isShownInNeedsYouDock(message, isLivePermission, pendingAskId)
        )
        return (
          <div key={turn.id}>
            {/* 用户消息(turn 开头) */}
            {turn.userMsg && (
              <MessageBubble
                message={turn.userMsg}
                appName={appName}
                roleIcon={currentRole?.icon}
                onEditAndResend={!isStreaming ? onEditAndResend : undefined}
                footer={turn.userMsg.id === firstUserMessageId ? briefFooter : undefined}
              />
            )}
            {bareDivider && (
              <ProcessGroup
                messages={NO_PROCESS_STEPS}
                isActive={turnActive}
                roleIcon={currentRole?.icon}
                turnStartTs={turn.agentStartTs ?? turn.userMsg?.timestamp}
                turnEndTs={turnEndTs}
                awaitingModel={awaitingModel}
                awaitingUser={awaitingUser}
                interrupted={turnInterrupted}
              />
            )}
            {/* 按真实顺序渲染片段:每轮 process 段收敛为一条计时分割线,final 独立显示。
                focus 开 = 已完成 turn 默认折叠(台面只留结论);focus 关 = defaultExpanded 铺开全部步骤。
                等你处理的 ask/permission 恒为 final 段(不会被折进过程),画在输入框上方的「需要你」卡里。 */}
            {turn.segments.map((seg, segIdx) => {
              if (seg.kind === 'process') {
                return (
                  <ProcessGroup
                    key={seg.id}
                    messages={seg.messages}
                    /* 一轮至多一个过程段,它就是这一轮的过程本身 —— 轮子在跑它就在跑。
                       曾经写作 turnActive && isLastSeg("过程段是不是最后一段"),那是
                       过程会被切成多段时代的写法;现在成品/结论排在过程段之后是常态,
                       再用"最后一段"判定会让执行中的分割线退回完成态的灰字加箭头。 */
                    isActive={turnActive}
                    roleIcon={currentRole?.icon}
                    turnStartTs={turn.agentStartTs ?? turn.userMsg?.timestamp}
                    turnEndTs={turnEndTs}
                    defaultExpanded={!focusStream && !turnActive}
                    awaitingModel={awaitingModel}
                    awaitingUser={awaitingUser}
                    interrupted={turnInterrupted}
                  />
                )
              }
              const msg = seg.message
              // 成品卡:留在消息流的真实位置(模型说"在上面"就得真在上面),不带
              // 复制/重新生成那套结论专属操作 —— 它是产出物,不是这一轮的回答。
              if (seg.kind === 'deliverable') {
                // 预览的锚点：这一轮做完后进成果卡（见 outputsCardShown），不在原地再摆一遍
                if (outputsCardShown && isPreviewAnchor(msg)) return null
                return (
                  <MessageBubble
                    key={seg.id}
                    message={msg}
                    appName={appName}
                    roleIcon={currentRole?.icon}
                  />
                )
              }
              // 等你处理的那一件（要点头的请求 / 没回答的提问）在输入框上方的卡里，这里不重复
              if (isShownInNeedsYouDock(msg, isLivePermission, pendingAskId)) return null
              return (
                <MessageBubble
                  key={seg.id}
                  message={msg}
                  appName={appName}
                  roleIcon={currentRole?.icon}
                  onRegenerate={msg.id === lastAssistantId && !isStreaming ? onRegenerate : undefined}
                  onEditAndResend={msg.role === 'user' && !isStreaming ? onEditAndResend : undefined}
                  onSaveAsAgent={msg.id === lastAssistantId && !isStreaming && messageCount >= 4 && activeConversationId && !creatingAgent ? handleSaveAsAgent : undefined}
                  isLastStreaming={isStreaming && msg.role !== 'user' && msg.id === lastMessageId}
                />
              )
            })}
            {/* 轮尾「成果」：这一轮跑完后，把要打开来看的东西摆出来，其余文件收起（现算，不进对话记录）。
                项目对话看两样：这一轮的工具调用（含帮手卡里的）点名写过的文件——后面的轮次再改它也还在这张卡上；
                和这一轮（主人发话到这一轮最后一条消息）期间共享文件夹里改过的文件——AI 常用命令行建文件，只看工具调用会漏。
                第二样只认时间：同一个团队的两个话题同时在跑，会混进对方那段时间写的文件，这个余量接受 */}
            {outputsCardShown && turn.userMsg && (
              <TurnOutputsCard
                previews={turnOutputs.get(turn.id)?.previews}
                within={threadFolder}
                outsideTasks={isTeamMain}
                key={`${activeConversationId}:${turn.id}:${isLastTurn ? messages.length : 0}`}
                teamId={activeTeamId}
                since={turnOutputs.get(turn.id)?.window.since ?? turn.userMsg.timestamp}
                until={turnOutputs.get(turn.id)?.window.until ?? turn.userMsg.timestamp}
                fromMessages={turnOutputs.get(turn.id)?.files ?? NO_OUTPUT_FILES}
                replyText={typeof turn.conclusion?.content === 'string' ? turn.conclusion.content : ''}
                scrollIntoView={isLastTurn}
                workDir={turnOutputs.get(turn.id)?.ranCommands ? outputBaseDir : undefined}
              />
            )}
          </div>
        )
      })}

      {/* 项目任务正在无人值守地跑：主对话交来的话 + 走到哪一步 + 停下（跑完后由对话记录接上） */}
      {liveThread && !isStreaming && <ThreadLiveBlock thread={liveThread} />}

      {/* 保存 Agent 成功提示 */}
      {savedAgentName && (
        <div className="flex justify-center my-3 animate-fade-in">
          <div className="flex items-center gap-2 px-4 py-2 rounded-full bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-700 text-emerald-600 dark:text-emerald-400 text-sw-sm font-medium">
            <Bot className="w-3.5 h-3.5" />
            {t('chat.panel.savedAgent', { name: savedAgentName })}
          </div>
        </div>
      )}

      {/* 正在分析对话创建 Agent 的加载状态 */}
      {creatingAgent && <AgentCreatingProgress />}

      {/* 对话过长提示 */}
      {conversationIsLong && !isStreaming && messages.length > 0 && (
        <div className="flex justify-center my-3" data-testid="long-conversation-hint">
          <p className="text-sw-xs text-ink-tertiary text-center">
            {t('chat.panel.longConversation')}
          </p>
        </div>
      )}

      {/* 流式区(隔离叶子):工具指示 / 流式预览 / 流式文字 / 思考点。
          订阅 liveStreamStore,每个 token 只重渲染此组件,不牵动上面的消息列表。 */}
      <StreamingArea scrollRef={scrollRef} userScrolledUp={userScrolledUp} />
    </div>
    {/* 回到最新：用户上滑脱离贴底时浮现。一枚靠右的圆钮（消息类应用的惯例位置），不再是横在正中的一条——
        那条会压住回复下面的「复制 / 重新生成」（2026-11-13 窄窗截图）。生成中带一个绿点；文字放在提示里 */}
    {detached && (
      <div className="pointer-events-none absolute inset-x-0 z-30 px-5" style={{ bottom: 'calc(var(--op-dock-h) + var(--op-dock-gap))' }}>
        <div className="mx-auto flex max-w-[880px] justify-end">
          <button
            onClick={jumpToBottom}
            data-testid="jump-to-latest"
            title={isStreaming ? t('chat.panel.generatingLatest') : t('chat.panel.backLatest')}
            aria-label={isStreaming ? t('chat.panel.generatingLatest') : t('chat.panel.backLatest')}
            className="op-glass op-glass-edge pointer-events-auto relative flex h-8 w-8 items-center justify-center rounded-full text-ink-secondary hover:text-ink-primary active:translate-y-[0.5px] transition-all"
          >
            <ArrowDown className="h-4 w-4" strokeWidth={2} />
            {isStreaming && <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-success animate-pulse" />}
          </button>
        </div>
      </div>
    )}
    </div>
  )
}
