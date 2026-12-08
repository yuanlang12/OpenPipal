import { Bot, PanelLeft, PanelRight } from 'lucide-react'
import { TargetAppStatus } from '../types'
import { useChatStore } from '../stores/chatStore'
import { countDialogueMessages } from '../chat/messages'
import { useAgentStore } from '../stores/agentStore'
import { useAppStore } from '../stores/appStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getConversationDisplayTitle } from '../utils/conversationDisplayTitle'
import { IconButton } from './ui'

interface StatusBarProps {
  status: TargetAppStatus
  onClear: () => void
}

export function StatusBar({ status }: StatusBarProps) {
  const { t } = useTranslation()
  const isStreaming = useChatStore(s => s.isStreaming)
  const messageCount = useChatStore(s => countDialogueMessages(s.messages))
  const activeConversationId = useChatStore(s => s.activeConversationId)
  const activeWorkspaceId = useChatStore(s => s.activeWorkspaceId)
  const { createFromConversation, creating: creatingAgent } = useAgentStore()
  const activeView = useAppStore(s => s.activeView)
  const workspacePanelOpen = useAppStore(s => s.workspacePanelOpen)
  const previewOpen = useWorkspaceStore(s => s.open)
  const previewTabsCount = useWorkspaceStore(s => s.tabs.length)
  // 窄窗里左侧信息栏不认那个持久化的开关（默认开，会一进来就把对话盖住），用这一次窄窗里的临时状态
  const narrowLayout = useWorkspaceStore(s => s.narrow)
  const narrowInspectorOpen = useWorkspaceStore(s => s.narrowInspectorOpen)
  const inspectorOpen = narrowLayout ? narrowInspectorOpen : workspacePanelOpen
  const isBrowser = (window as any).__OPENPIPAL_ENV__ === 'browser'
  const [saved, setSaved] = useState(false)
  // 标题栏中间写「我现在在哪条对话里」：以前这里是空的，侧栏一收起（或者侧栏里那条滚出去了）就不知道在看哪条
  const activeConversation = useChatStore(s => s.conversations.find(c => c.id === s.activeConversationId))
  const conversationTitle = activeView === 'chat' && activeConversation && messageCount > 0
    ? getConversationDisplayTitle(activeConversation, t)
    : ''

  const handleSave = useCallback(async () => {
    if (!activeConversationId || creatingAgent) return
    try {
      await createFromConversation(activeConversationId)
      setSaved(true)
      setTimeout(() => setSaved(false), 3000)
    } catch (err) {
      console.error('[StatusBar] Failed to save Agent:', err)
    }
  }, [activeConversationId, creatingAgent, createFromConversation])

  const showSaveButton = activeView === 'chat' && !isStreaming && messageCount >= 4 && activeConversationId

  return (
    <div className="flex items-center flex-1 px-3">
      <div className="flex-1 min-w-0 flex items-center justify-center gap-3">
        {conversationTitle && !status.connected && (
          <span className="min-w-0 max-w-[60%] truncate text-sw-sm text-ink-secondary" data-testid="titlebar-conversation-title">
            {conversationTitle}
          </span>
        )}
        {!isBrowser && status.connected && status.appName && (
          <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-brand-50 dark:bg-brand-900/30 border border-brand-100 dark:border-brand-800">
            <div className="w-1.5 h-1.5 rounded-full bg-brand-500" />
            <span className="text-sw-xs font-medium text-brand-700 dark:text-brand-300">{status.appName}</span>
          </div>
        )}
      </div>

      {/* 右侧：保存为 Agent + 面板开关 */}
      {showSaveButton && (
        <button
          onClick={handleSave}
          disabled={creatingAgent}
          title={t('shell.statusBar.saveAsAgent')}
          className="shrink-0 flex items-center gap-1 px-2 py-1 rounded-md text-sw-xs text-surface-400 hover:text-brand-600 dark:hover:text-brand-400 hover:bg-brand-50 dark:hover:bg-brand-900/20 transition-colors disabled:opacity-50"
          style={{ WebkitAppRegion: 'no-drag' } as any}
        >
          {saved ? (
            <span className="text-emerald-500">{t('shell.statusBar.saved')}</span>
          ) : creatingAgent ? (
            <div
              className="w-3 h-3 border-2 border-brand-300 border-t-brand-600 rounded-full animate-spin"
              role="status"
              aria-label={t('shell.statusBar.savingAgent')}
            />
          ) : (
            <>
              <Bot className="w-3 h-3" />
              <span>{t('shell.statusBar.saveAsAgent')}</span>
            </>
          )}
        </button>
      )}

      {/* 右侧面板开关：同一个图标按钮部件，开着的垫一层底 */}
      <div className="shrink-0 flex items-center gap-0.5 ml-1" style={{ WebkitAppRegion: 'no-drag' } as any}>
        {/* Agent Inspector 开关 — 仅 chat view + 是 Agent 会话时显示 */}
        {activeView === 'chat' && activeWorkspaceId && (
          <IconButton
            onClick={() => narrowLayout
              ? useWorkspaceStore.getState().setNarrowInspectorOpen(!inspectorOpen)
              : useAppStore.getState().setWorkspacePanelOpen(!inspectorOpen)}
            active={inspectorOpen}
            label={t(inspectorOpen ? 'shell.statusBar.collapseAgentInfo' : 'shell.statusBar.expandAgentInfo')}
            icon={<PanelLeft strokeWidth={1.75} />}
          />
        )}

        {/* 侧边面板开关 —— 成品、成果、文件、浏览器、资料都在这一块里；开着几页就标个数 */}
        <button
          type="button"
          data-testid="titlebar-panel-toggle"
          onClick={() => useWorkspaceStore.getState().setOpen(!previewOpen)}
          aria-pressed={previewOpen}
          aria-label={t(previewOpen ? 'shell.statusBar.collapseSummary' : 'shell.statusBar.expandSummary')}
          title={t(previewOpen ? 'shell.statusBar.collapseSummary' : 'shell.statusBar.expandSummary')}
          className={`op-icon-btn ${previewTabsCount > 0 ? 'w-auto gap-1 px-1.5' : ''}`}
        >
          <PanelRight strokeWidth={1.75} />
          {previewTabsCount > 0 && (
            <span className="text-sw-xs leading-none font-medium">{previewTabsCount}</span>
          )}
        </button>
      </div>
    </div>
  )
}
