import { useEffect, useLayoutEffect, useCallback, useState, useMemo, useRef } from 'react'
import { PanelLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useAppStore } from './stores/appStore'
import { useChatStore } from './stores/chatStore'
import { useWorkspaceStore, SOURCES_TAB_ID } from './stores/workspaceStore'
import { useSourcesStore } from './stores/sourcesStore'
import { useTargetStatus } from './hooks/useTargetStatus'
import { useRealtimeVoice } from './hooks/useRealtimeVoice'
import { useArtifactWorkspaceBridge } from './hooks/useArtifactWorkspaceBridge'
import { useThemeStore } from './stores/themeStore'
import { resolveVariant } from './lib/theme'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { WindowControls } from './components/WindowControls'
import { BrowserTopBar } from './components/BrowserTopBar'
import { ChatPanel } from './components/ChatPanel'
import { FileDropHighlight } from './components/shared/FileDrop'
import { InputBar } from './components/InputBar'
import { SelfCheckPreview } from './components/SelfCheckPreview'
// 语音 UI 已改为输入框内联控件（VoiceCallInline）。
import { ToolsHub } from './components/ToolsHub'
import { SettingsPanel } from './components/SettingsPanel'
import { AgentsPanel } from './components/AgentsPanel'
import { TasksPanel } from './components/TasksPanel'
import { OutputCenterPanel } from './components/OutputCenterPanel'
import { AppPagesHost } from './components/AppPage'
import { AppPalNeeds } from './components/needs-you/AppPalNeeds'
import { WelcomePage } from './components/WelcomePage'
import { AgentWorkspaceInspector } from './components/AgentWorkspaceInspector'
import { TeamInspector } from './components/TeamInspector'
import { TeamOverview } from './components/TeamOverview'
import { TeamHaltBar } from './components/TeamHaltBar'
import { teamHaltOf, useAgentStore } from './stores/agentStore'
import { NeedsYouDock } from './components/needs-you/NeedsYouDock'
import { GoalStrip } from './components/GoalStrip'
import { PlanStrip } from './components/PlanStrip'
import { WorkspacePanel } from './components/workspace/WorkspacePanel'
import { WORKSPACE_TOOL_KEYS } from './components/workspace/LaunchMenu'
import { OnboardingOverlay } from './components/OnboardingOverlay'
import { WhatsNewDialog } from './components/WhatsNewDialog'
import type { UpdateNotice } from '../../shared/update-contract'
import { IconButton } from './components/ui'

/** 窗口窄于这个宽度时只摆一栏：对话，或者用户点开的那一个面板（见 workspaceStore.narrow） */
const NARROW_LAYOUT_BELOW = 760

export default function App() {
  const { t } = useTranslation()
  const status = useTargetStatus()
  const { initialized, currentRole, activeView, workspacePanelOpen } = useAppStore()
  const { convLoading, isStreaming, setupListeners, messages, activeWorkspaceId, activeTeamId, activeChannel } = useChatStore()
  const { setCurrentRoleName, setActiveView } = useAppStore()
  const { newConversation } = useChatStore()

  const voice = useRealtimeVoice()
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [dreamStatus, setDreamStatus] = useState<{ detail?: string } | null>(null)
  // 输入框那一坨(自检预览 + 输入框 + dream 状态)的实测高度。消息列表要留出
  // 同样的底部内边距,才能「滚到玻璃底下」而不是被挡住最后一条。
  const chatDockRef = useRef<HTMLDivElement>(null)
  // 窗口窄到 420px 以下时**默认**收起侧栏(用户随时可再展开):那时 240px 侧栏会把
  // 内容列压到 ~160px,输入框工具栏塞不下就会被裁。48px 收起态刚好还回可用宽度。
  // 注意适用范围:挂靠态根本不渲染侧栏(见下面 !status.connected 的门),所以这条
  // 只管「用户手动把独立窗口拖窄」。420 是这个场景的实测拐点,不是挂靠宽度常量 ——
  // 别把它和 window-tracker 的 AI_WINDOW_WIDTH=400 当成同一个数。
  const [narrowViewport, setNarrowViewport] = useState(false)
  // 浏览器模式（插件 iframe）走精简布局：顶栏切换智能体 + 历史浮层，隐藏桌面侧栏
  const isBrowser = (window as any).__OPENPIPAL_ENV__ === 'browser'

  // Preflow 已移入 WelcomePage — 因为 WelcomePage 里的角色图标才是用户真正的"角色选择"动作

  // 「有新版本」：主进程后台查到了就推过来，设置入口上亮一个点（Sidebar / SettingsPanel 读 store）
  useEffect(() => {
    const setPending = useAppStore.getState().setPendingUpdate
    void window.api.getUpdateNotice?.().then((notice: UpdateNotice | undefined) => setPending(notice?.latest ?? null)).catch(() => undefined)
    return window.api.onUpdateNotice?.((notice: UpdateNotice | undefined) => setPending(notice?.latest ?? null))
  }, [])

  const theme = useAppStore(s => s.theme)
  useEffect(() => {
    // appStore.theme ('system'|'light'|'dark') → themeStore.variant ('light'|'dark')
    // themeStore.setVariant 内部会调 applyTheme,自动管理 .dark class + CSS variables
    // 顺带告诉主进程：Windows/Linux 的窗口是不透明的，底色要跟主题走（macOS 透明窗，主进程会忽略）
    const applyVariant = (variant: 'light' | 'dark'): void => {
      useThemeStore.getState().setVariant(variant)
      void window.api.setWindowBackground?.(variant)?.catch?.(() => undefined)
    }
    applyVariant(resolveVariant(theme))
    if (theme === 'system') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      const handler = (e: MediaQueryListEvent) => {
        applyVariant(e.matches ? 'dark' : 'light')
      }
      mq.addEventListener('change', handler)
      return () => mq.removeEventListener('change', handler)
    }
  }, [theme])

  // 启动只载会话列表、停在欢迎页（不自动续最近会话）。角色表和会话列表互不依赖，两路一起发，不排队
  useEffect(() => {
    void useAppStore.getState().init()
    void useChatStore.getState().initConversations()
  }, [])
  // 两路数据到齐 = 真界面可以接替 index.html 里那层启动外壳了。外壳和真界面同位置同底色，
  // 在同一帧里一撤一上（useLayoutEffect 赶在出画之前），看上去只是内容填了进来。
  const shellReady = initialized && !convLoading
  useLayoutEffect(() => {
    if (!shellReady) return
    document.getElementById('boot-shell')?.remove()
    document.documentElement.classList.remove('op-booting')
    performance.mark('op:shell')
  }, [shellReady])
  // 侧栏这次收起是不是窗口变窄时自动拨的（而不是用户自己点的）
  const sidebarAutoCollapsed = useRef(false)
  const sidebarCollapsedRef = useRef(sidebarCollapsed)
  sidebarCollapsedRef.current = sidebarCollapsed
  useEffect(() => {
    // 窄到挂靠宽度以下时**默认**收起,但只是把开关拨过去 —— 用户随时能再展开。
    // 之前是直接 disabled + 强制 collapsed,等于在 410px 手动宽度下把历史记录、
    // 搜索、会话列表全部锁死且无法覆盖;自动行为该是便利,不该是锁。
    // 自动收起的,窗口变宽之后自动展开回来:以前只收不放,从挂靠(400 宽)回到独立窗口后
    // 侧栏一直是 48px 的图标条,每次都得手动点开(2026-11-18 真机截图)。用户自己收起的不动。
    let narrow = false
    const sync = (): void => {
      // 放不下「对话 + 旁边的面板」并排的宽度：面板不自动弹、点开时占满整栏（规矩见 workspaceStore.narrow）
      useWorkspaceStore.getState().setNarrow(window.innerWidth < NARROW_LAYOUT_BELOW)
      const next = window.innerWidth < 420
      if (next === narrow) return
      narrow = next
      setNarrowViewport(next)
      if (next) {
        if (!sidebarCollapsedRef.current) { sidebarAutoCollapsed.current = true; setSidebarCollapsed(true) }
      } else if (sidebarAutoCollapsed.current) {
        sidebarAutoCollapsed.current = false
        setSidebarCollapsed(false)
      }
    }
    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [])
  // 只在「输入区这一坨挂载/卸载」时重挂 observer,不跟着每条消息重建 —— 尺寸变化
  // 本来就由 ResizeObserver 自己报,把 messages.length 放进 deps 只会白拆白建。
  // 空着的对话摆欢迎页；Pal 的对话和项目的对话（2026-12-01 起不挂 Pal）有自己的空状态，照样是对话页
  const chatViewMounted = activeView === 'chat' && !(messages.length === 0 && !isStreaming && !activeWorkspaceId && !activeTeamId)
  useEffect(() => {
    const node = chatDockRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    // 直接写 CSS 变量,不走 React state:它唯一的消费者就是这个变量(ChatPanel 的
    // 滚动内边距和保护渐变都从 CSS 读)。走 state 会让输入框每次换行、自检预览
    // 挂载/卸载都触发整棵树重渲染 —— 包括把整条消息列表重新 map 一遍。
    const host = node.closest('.op-chat-view') as HTMLElement | null
    if (!host) return
    const sync = (entry?: ResizeObserverEntry): void => {
      const next = Math.ceil(entry?.borderBoxSize?.[0]?.blockSize ?? node.getBoundingClientRect().height)
      if (next <= 0) return
      // 输入区变高（输入框上方出现「需要你」卡、输入换行、自检预览挂上）时，消息列的底部留白跟着变大。
      // 原本贴着底在看最新内容的，变高之后还得贴着底——否则最后几行正好被新出现的那张卡挡住。
      const scroller = host.querySelector<HTMLElement>('[data-testid="chat-scroll"]')
      const pinned = !!scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60
      host.style.setProperty('--op-dock-h', `${next}px`)
      if (pinned && scroller) scroller.scrollTop = scroller.scrollHeight
    }
    sync()
    const observer = new ResizeObserver(entries => sync(entries[0]))
    observer.observe(node)
    return () => observer.disconnect()
  }, [chatViewMounted])
  // "正看着的角色"跟着活跃会话走：切会话 / 新建 / 首条消息钉住角色，这里同步到 appStore.currentRole；
  // 没有活跃会话时不动（欢迎页点头像的选择留在 appStore 里，首条消息 ensureConversation 才落成会话事实）
  // 依赖里带 activeConversationId：换到另一条同角色的会话时 role 字符串不变，但欢迎页的待定选择要被那条会话的角色盖掉
  const activeConversationId = useChatStore(s => s.activeConversationId)
  // 团队设置页只在"正看着这个团队的对话"时开着：换了对话就关
  const teamSettingsOpen = useAppStore(s => s.activeView === 'chat' && !!activeTeamId && s.teamSettingsFor === activeTeamId)
  // 团队停着（暂停 / 归档）：不收新消息，输入框换成一条说明 + 「继续 / 恢复」
  const teamHalt = useAgentStore(s => (activeTeamId ? teamHaltOf(s.teams.find(team => team.id === activeTeamId)) : undefined))
  useEffect(() => { useAppStore.getState().setTeamSettingsFor(null) }, [activeConversationId])
  const activeRoleName = useChatStore(s => s.conversations.find(c => c.id === s.activeConversationId)?.role)
  useEffect(() => { if (activeRoleName) setCurrentRoleName(activeRoleName) }, [activeConversationId, activeRoleName, setCurrentRoleName])
  useEffect(() => setupListeners(), [setupListeners])
  useArtifactWorkspaceBridge()
  useEffect(() => {
    const cleanup = (window.api as any).onDreamStatus?.((data: { status: string; detail?: string }) => {
      if (data.status === 'started') setDreamStatus({ detail: data.detail })
      else setDreamStatus(null)
    })
    return cleanup
  }, [])

  const roleName = currentRole?.name || 'general'
  const handleNew = useCallback(async () => {
    // 所见即所得：与 Sidebar 新建入口一致，固定 general（欢迎页可切换角色）
    await newConversation('general')
    setActiveView('chat')
  }, [newConversation, setActiveView])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'n' || e.key === 'l')) {
        e.preventDefault()
        handleNew()
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key === 'b') {
        e.preventDefault()
        setSidebarCollapsed(v => !v)
      }
      // 侧边面板「+」菜单里那几样的快捷键（⇧⌘ + 字母，菜单里标着）；只在对话页有面板
      const tool = (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey ? WORKSPACE_TOOL_KEYS[e.code] : undefined
      if (tool && useAppStore.getState().activeView === 'chat') {
        e.preventDefault()
        useWorkspaceStore.getState().openTool(tool)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleNew])

  useEffect(() => {
    const handler = (e: Event) => {
      const { action, text } = (e as CustomEvent).detail
      if (!text) return
      const prompt = action === 'translate'
        ? `请翻译以下内容：\n\n${text}`
        : `请解释以下内容：\n\n${text}`
      useChatStore.getState().sendMessage(prompt, roleName)
    }
    window.addEventListener('openpipal-context-action', handler)
    return () => window.removeEventListener('openpipal-context-action', handler)
  }, [roleName])

  const handleHangup = useCallback(() => {
    // P3a 起，voice transcripts 已实时进入 chat 消息流（chatStore.upsertVoiceMessage）
    // 这里只需停掉 session；不再需要 insertVoiceMessages 批量写入
    voice.stopSession()
  }, [voice.stopSession])

  const previewOpen = useWorkspaceStore(s => s.open)

  // Cave 模式 / 沉浸式学习布局 —— 由角色的 layout.json 驱动
  // - triggerOn === 'always': 切到该角色立即生效
  // - triggerOn === 'hasSources': 资料区有 source 才切
  const layoutManifest = currentRole?.layoutManifest
  const sourcesCount = useSourcesStore(s => s.sources.length)
  const studyModeActive = activeView === 'chat'
    && layoutManifest?.preferredLayout === 'study'
    && (layoutManifest?.triggerOn === 'always'
        || (layoutManifest?.triggerOn === 'hasSources' && sourcesCount > 0))
  const chatSidebarWidth = layoutManifest?.chatSidebarWidth ?? 380
  const layoutTransitionMs = layoutManifest?.transitionMs ?? 500

  // 进入 Cave 模式时自动聚焦 Sources tab(只在 transition,不抢用户手动切的 tab)
  useEffect(() => {
    if (studyModeActive) {
      const current = useWorkspaceStore.getState().activeTabId
      if (current === '') {
        useWorkspaceStore.getState().focusTab(SOURCES_TAB_ID)
      }
    }
  }, [studyModeActive])

  // learner 角色挂载时拉一次 sources(让 layout 触发 / SourcesPanel 渲染都有数据)
  useEffect(() => {
    if (currentRole?.name === 'learner') {
      useSourcesStore.getState().refresh()
    }
  }, [currentRole?.name])

  // questions_v2 作为 artifact 走 useArtifactWorkspaceBridge，这里不需要单独处理

  // 窄窗只摆一栏：对话，或者用户点开的那一个（右侧面板 > 文件 > 左侧信息栏，同时开着几个时关掉上面的露出下面的）
  const narrowLayout = useWorkspaceStore(s => s.narrow)
  const narrowInspectorOpen = useWorkspaceStore(s => s.narrowInspectorOpen)
  const inspectorWanted = activeView === 'chat' && !!(activeTeamId || activeWorkspaceId) && (narrowLayout ? narrowInspectorOpen : workspacePanelOpen)
  const panelWanted = activeView === 'chat' && !studyModeActive && previewOpen
  const takeover: 'panel' | 'inspector' | null = !narrowLayout || activeView !== 'chat' ? null
    : panelWanted ? 'panel' : inspectorWanted ? 'inspector' : null
  const closeInspector = (): void => {
    if (narrowLayout) useWorkspaceStore.getState().setNarrowInspectorOpen(false)
    else useAppStore.getState().setWorkspacePanelOpen(false)
  }

  // 数据没到齐之前什么都不画：屏幕上是 index.html 里那层启动外壳（见上面的 shellReady）
  if (!shellReady) return null

  return (
    <div className="op-app-shell relative h-screen flex flex-col">
      {/* 顶部标题栏：macOS 拖拽区 + 角色切换 + 状态。
          ⚠️ 必须留在文档流里(relative,不能 absolute/fixed):Chromium 只从**常规流**
          元素上收集 -webkit-app-region: drag,脱流元素一律不计入窗口拖拽区。
          写成 absolute 会让整条标题栏拖不动窗口(实测 static 能拖、absolute/fixed 都不能)。
          标题栏方向没有 pass-behind(探出会被外层 overflow:hidden 裁掉,已移除);
          可执行的不变量在 tests/e2e/liquid-glass-shell.spec.ts。 */}
      <div className="op-titlebar op-glass-chrome relative z-30 h-10 shrink-0 flex items-center" style={{ WebkitAppRegion: 'drag' } as any}>
        {isBrowser ? (
          <BrowserTopBar />
        ) : (
          <>
            {/* 最左边一格:macOS 上是系统的红绿灯(原生按钮压在页面上面,这里只留位),
                紧跟着侧栏开关;别的平台没有红绿灯,开关贴左。留多少位见 glass.css 的 .op-titlebar-lead。 */}
            <div className="op-titlebar-lead">
              {!status.connected && (
                <IconButton
                  onClick={() => { sidebarAutoCollapsed.current = false; setSidebarCollapsed(v => !v) }}
                  data-testid="sidebar-toggle"
                  style={{ WebkitAppRegion: 'no-drag' } as any}
                  label={t(sidebarCollapsed || narrowViewport
                    ? 'shell.navigation.expandSidebar'
                    : 'shell.navigation.collapseSidebar')}
                  icon={<PanelLeft strokeWidth={1.75} />}
                />
              )}
            </div>
            <StatusBar
              status={status}
              onClear={handleNew}
            />
            {/* Windows 才渲染：自绘 — / ×（macOS 是系统的红绿灯，在最左边，这里返回 null） */}
            <WindowControls />
          </>
        )}
      </div>

      {/* 语音通话改为输入框内联控件（VoiceCallInline），不再用顶部长条 */}

      {/* 主体：Sidebar + [Agent Workspace Inspector] + 内容区 + 右侧 WorkspacePanel
          挂靠模式（status.connected === true，窗口宽 400px 跟随前台应用）下隐藏 Sidebar，
          只显示当前最近一次会话；脱离挂靠后 Sidebar 自动恢复 */}
      {/* 标题栏回到文档流后,这里不再需要 pt-10 补位 —— 它本来就是给脱流标题栏让位的 */}
      <div className="op-app-body flex-1 flex overflow-hidden">
        {!status.connected && !isBrowser && (
          <Sidebar collapsed={sidebarCollapsed} />
        )}

        {/* Agent Workspace 信息检视器 — 仅 chat view + activeWorkspaceId + 用户开启时显示；
            项目对话在同一个位置换成项目总览（主对话 / 任务 / 资料库 / 自动化） */}
        {inspectorWanted && (!narrowLayout || takeover === 'inspector') && (
          <div className={narrowLayout ? 'flex-1 min-w-0 flex flex-col' : 'w-[260px] shrink-0 flex flex-col'} data-testid="inspector-column">
            {activeTeamId ? (
              <TeamOverview
                teamId={activeTeamId}
                channel={activeChannel}
                onOpenSettings={() => useAppStore.getState().setTeamSettingsFor(teamSettingsOpen ? null : activeTeamId)}
                onClose={closeInspector}
              />
            ) : (
              <AgentWorkspaceInspector
                workspaceId={activeWorkspaceId!}
                onClose={closeInspector}
              />
            )}
          </div>
        )}

        {/* Cave 模式：Visualizer 升主舞台（在中列之前渲染，让 chat 缩成右栏） */}
        {studyModeActive && <WorkspacePanel layoutMode="study" />}

        {/* 中列：主内容（chat / welcome / agents / tools / tasks / settings）
            study 模式下变成固定宽度右栏，chat 缩成阅读伴侣 */}
        <div
          className={[
            'op-content-column relative flex flex-col min-w-0 min-h-0',
            studyModeActive ? 'shrink-0' : 'flex-1',
            // 窄窗里用户点开了旁边的面板：对话这一栏让位（藏起来，不卸载——正在跑的那一轮不受影响），关掉面板就回来
            takeover ? 'hidden' : ''
          ].join(' ')}
          style={{
            width: studyModeActive ? chatSidebarWidth : undefined,
            transition: `width ${layoutTransitionMs}ms ease-out`
          }}
        >
          {/* 往窗口里拖文件时这一列亮一圈：欢迎页与对话页同一层提示，松手落在哪都进输入框 */}
          {activeView === 'chat' && !teamSettingsOpen && <FileDropHighlight />}
          {/* 项目设置：盖在对话这一列上的一整页（章程 / 模型 / 记忆 / 规则 / 共享文件），总览那一列留着；点「完成」或总览里任何一行回到对话 */}
          {teamSettingsOpen && (
            <TeamInspector teamId={activeTeamId!} channel={activeChannel} onClose={() => useAppStore.getState().setTeamSettingsFor(null)} />
          )}
          {activeView === 'chat' && !teamSettingsOpen && (
            messages.length === 0 && !isStreaming && !activeWorkspaceId && !activeTeamId ? (
              <WelcomePage
                onStartVoice={voice.sessionState === 'idle' && !isStreaming ? voice.startSession : undefined}
                voiceAvailable={voice.voiceAvailable}
                voiceSessionState={voice.sessionState}
                voiceDuration={voice.duration}
                voiceIsAISpeaking={voice.isAISpeaking}
                voiceInputLevel={voice.inputLevel}
                onHangupVoice={handleHangup}
              />
            ) : (
              <div
                className="op-chat-view relative flex-1 flex flex-col min-w-0 min-h-0"
              >
                <ChatPanel appName={status.connected ? status.appName : undefined} />
                {/* 保护渐变：画布在输入框底下化开,文字溶进玻璃而不是被一条硬边裁断 */}
                <div aria-hidden className="op-glass-veil" />
                {/* 输入区悬浮在消息列表之上；列表的底部内边距由 --op-dock-h 反向撑开 */}
                <div ref={chatDockRef} className="op-chat-dock absolute inset-x-0 bottom-0 z-20">
                  {/* 自检实时画面：钉在输入框上方的固定槽（对标官方 Claude Design），自管显隐 */}
                  <SelfCheckPreview />
                  {/* 计划：这一轮在跑时 AI 列的那几步做到哪了，一行，点开看整份；做完回到那一轮的过程里 */}
                  <PlanStrip />
                  {/* 目标（/goal）：整条对话的事，一行，摆在输入框上方；没定目标时不占位 */}
                  <GoalStrip />
                  {/* 「需要你」：AI 停下来等人的时候（要你点头 / 选一个 / 填几项 / 答几道题）都是这同一张卡，
                      钉在输入框正上方；没有要你处理的事时它不占位。输入框一直在，随时可以用自己的话回答 */}
                  <NeedsYouDock />
                  {/* 应用的 Pal 在等你点头：人在对话页时也得看得到（它自己的落点在应用页底部） */}
                  <div className="px-5 empty:hidden"><div className="mx-auto max-w-[880px] pt-2 empty:hidden"><AppPalNeeds /></div></div>
                  {teamHalt && activeTeamId && <TeamHaltBar teamId={activeTeamId} halt={teamHalt} />}
                  {!teamHalt && (
                    <InputBar
                      onStartVoice={voice.sessionState === 'idle' && !isStreaming ? voice.startSession : undefined}
                      voiceAvailable={voice.voiceAvailable}
                      voiceSessionState={voice.sessionState}
                      voiceDuration={voice.duration}
                      voiceIsAISpeaking={voice.isAISpeaking}
                      voiceInputLevel={voice.inputLevel}
                      onHangupVoice={handleHangup}
                    />
                  )}
                  {dreamStatus && (
                    <div className="px-4 pb-1.5 text-sw-xs text-surface-400 flex items-center gap-2 animate-pulse">
                      <span className="w-1.5 h-1.5 rounded-full bg-brand-400 animate-pulse" />
                      {dreamStatus.detail || t('shell.app.organizingMemory')}
                    </div>
                  )}
                </div>
              </div>
            )
          )}
          {activeView === 'agents' && <AgentsPanel />}
          {activeView === 'tools' && <ToolsHub />}
          {activeView === 'tasks' && <TasksPanel />}
          {activeView === 'artifacts' && <OutputCenterPanel />}
          {activeView === 'settings' && <SettingsPanel />}
          {/* 开着的应用页一直挂着（不在面前时只是藏起来），切回来不用重新加载 */}
          <AppPagesHost />
        </div>

        {/* Questions v2 现在作为 WorkspacePanel 的 tab 渲染（useEffect 同步 open/close）*/}

        {/* 右列：侧边面板 —— 一条标签栏，成品 / 成果 / 文件 / 浏览器 / 资料都是其中一页
            study 模式下不再渲染右侧 sidebar 版（主舞台已在中列左侧渲染） */}
        {panelWanted && (!narrowLayout || takeover === 'panel') && <WorkspacePanel layoutMode="sidebar" fill={narrowLayout} />}
      </div>

      {/* 浮层 */}
      <OnboardingOverlay />
      <WhatsNewDialog />
    </div>
  )
}

