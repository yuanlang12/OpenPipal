import { useState, useEffect, memo } from 'react'
import { RefreshCw, Shield, Check, X, FileText, FileCode, FileSpreadsheet, FileImage, ChevronDown, Bot, Brain, CircleAlert } from 'lucide-react'
import { Markdown } from './shared/Markdown'
import { ChatMessage, FileAttachmentData } from '../types'
import { isTeamFoundedMessage, isThreadStartedMessage } from '../chat/groupTurns'
import { fmtSize } from '../utils/format'
import { ScreenshotCard } from './messages/ScreenshotCard'
import { SearchResultCard } from './messages/SearchResultCard'
import { DocumentCard } from './messages/DocumentCard'
import { ToolCallCard } from './messages/ToolCallCard'
import { McpAppPreview } from './artifacts/McpAppPreview'
import { BashOutputCard } from './messages/BashOutputCard'
import { FileResultCard } from './messages/FileResultCard'
import { CodeExecutionCard } from './messages/CodeExecutionCard'
import { SubagentCard } from './messages/SubagentCard'
import { TeamFoundedCard } from './messages/TeamFoundedCard'
import { HookNoticeRow } from './messages/HookNoticeRow'
import { ReviewNoticeRow } from './messages/ReviewNoticeRow'
import { MemoryNoticeRow } from './messages/MemoryNoticeRow'
import { EditableUserMessage, renderUserContent } from './messages/UserMessage'
import { ThinkingStream } from './ThinkingStream'
import { CopyButton } from './messages/shared/CopyButton'
import { VoiceReplayButton } from './messages/shared/VoiceReplayButton'
import { PasteButton } from './messages/shared/PasteButton'
import { useChatStore } from '../stores/chatStore'
import { toolLabel } from '../chat/toolPhrases'
import { getMessageKind, isRenderableToolMessage } from '../chat/messages'
import { permissionArgEntries } from '../chat/needsYou'
import { processRowLabelCls, processRowPreviewCls, processRowStaticCls } from './messages/shared/processRow'
import { useTranslation } from 'react-i18next'
import { formatMessageContentForDisplay, injectNoticeContentForDisplay } from '../chat/messageDisplay'
import { parsePeerMessage } from '../../../shared/peer-message-contract'
import { parseAutomationTrigger, parseThreadBrief } from '../../../shared/team-thread'
import { ThreadReportCards, ThreadStartedCard } from './messages/ThreadReportCards'

interface MessageBubbleProps {
  message: ChatMessage
  appName?: string
  roleIcon?: string
  onRegenerate?: () => void
  onEditAndResend?: (messageId: string, newContent: string) => void
  onSaveAsAgent?: () => void
  /** 本消息是否为"当前正在流式输出的最后一条 assistant 消息"——由 ChatPanel 统一算好传入
   *  (而非本组件各自订阅 store),否则任意新消息追加都会让全部历史消息重渲染,见下方 memo comparator 注释。 */
  isLastStreaming?: boolean
  /** 本条渲染在 ProcessGroup 展开区里(过程栏)—— 去掉页脚操作行/时间戳:整轮耗时已经写在
   *  分割线上,过程里只留内容本身,一列到底全部左对齐。复制/重新生成属于台面上的结论。 */
  inProcess?: boolean
  /** 气泡下面的一行小标签（只给第一条用户消息：会话简报——任务类型 / 项目名 / 来源资料），不进气泡 */
  footer?: React.ReactNode
}

export function formatMessageTime(timestamp: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
  }).format(timestamp)
}

// React.memo 显式 comparator —— 为什么不能只靠默认浅比较 + 稳定 message 引用:
// chatStore 的 normalizeChatMessages()(sendMessage/insertVoiceMessages/steer 等多处调用)对整个
// messages 数组做 .map(withMessageMeta),withMessageMeta 内部 `{...message, ...}` 是无条件 shallow
// spread——哪怕这条消息的内容完全没变,也会拿到一个新的顶层对象引用。也就是说"发一条新消息"这种最高频操作,
// 会让历史里每一条消息的 message prop 引用全部失效,单纯 React.memo(默认浅比较)完全挡不住。
// 于是显式逐字段比较 MessageBubble 本体 + 内部各 Card 子组件(ScreenshotCard/SearchResultCard/
// DocumentCard/ToolCallCard/BashOutputCard/FileResultCard/CodeExecutionCard/SubagentCard/
// McpAppPreview/EditableUserMessage)实际读取用于渲染的所有字段。
// 嵌套字段(images/fileAttachments/askOptions/askFields/permissionRequest/mcpAppPayload)按引用比较
// 即可——withMessageMeta 只 shallow spread 顶层,从不重建这些嵌套引用,真正变化时上游会给出新引用。
// 刻意不比较的字段:imagesDroppedFromPayload / messageVersion / voiceItemId / voiceFinal。
// artifactRef 会被 ToolCallCard 用于识别无法恢复的旧版问卷，因此必须参与渲染比较。
const MESSAGE_RENDER_FIELDS: (keyof ChatMessage)[] = [
  'id', 'role', 'content', 'messageKind', 'messageSubtype',
  'syntheticErrorOffset',
  'screenshot', 'screenshotRef', 'images', 'searchResults', 'timestamp',
  'toolName', 'questionsV2Version', 'toolArgs', 'askQuestion', 'askOptions', 'askFields',
  'thinkingContent', 'visualizerHtml', 'visualizerHeight',
  'mcpAppPayload', 'mcpAppRef', 'artifactRef', 'permissionRequest', 'permissionStatus',
  'fileAttachments', 'audioPath'
]

function messagesRenderEqual(a: ChatMessage, b: ChatMessage): boolean {
  if (a === b) return true
  for (const field of MESSAGE_RENDER_FIELDS) {
    if (a[field] !== b[field]) return false
  }
  return true
}

function messageBubblePropsEqual(prev: MessageBubbleProps, next: MessageBubbleProps): boolean {
  return (
    prev.appName === next.appName &&
    prev.roleIcon === next.roleIcon &&
    prev.onRegenerate === next.onRegenerate &&
    prev.onEditAndResend === next.onEditAndResend &&
    prev.onSaveAsAgent === next.onSaveAsAgent &&
    prev.isLastStreaming === next.isLastStreaming &&
    prev.inProcess === next.inProcess &&
    prev.footer === next.footer &&
    messagesRenderEqual(prev.message, next.message)
  )
}


// MCP App 成品消息 — 单独消息,只渲染 iframe,放在权限确认之后,作为该轮工具调用的视觉收官
// payload 可能已卸载到附件 sidecar(只剩 mcpAppRef)——挂载时按 ref 懒加载
function McpAppRenderMessage({ message }: { message: ChatMessage }) {
  const cid = useChatStore(s => s.activeConversationId)
  const [lazyPayload, setLazyPayload] = useState<ChatMessage['mcpAppPayload'] | null>(null)
  useEffect(() => {
    if (message.mcpAppPayload || !message.mcpAppRef || !cid) return
    let cancelled = false
    ;(window.api as any).loadConvAttachment?.(cid, message.mcpAppRef)
      ?.then((data: string | null) => {
        if (cancelled || !data) return
        try { setLazyPayload(JSON.parse(data)) } catch { /* 附件损坏则不渲染 */ }
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [message.mcpAppPayload, message.mcpAppRef, cid])

  const payload = message.mcpAppPayload || lazyPayload
  if (!payload) return null
  return (
    <div className="flex justify-start mb-msg animate-fade-in">
      <div className="max-w-msg w-full">
        <div className="rounded-lg overflow-hidden border border-surface-200 bg-white dark:bg-surface-0 w-full">
          <McpAppPreview key={message.id} autoSize payload={payload} />
        </div>
      </div>
    </div>
  )
}

/**
 * 一条权限请求在对话记录里留下的那一行（过程清单里）：允许了 / 拒绝了 / 没处理，问的是什么。
 * 等你点头的那张卡不在这里——它在输入框上方（components/needs-you/），处理完才在这儿留一行。
 * 「没有处理」= 记录里状态还是 pending，但已经没人在等它了（上次停止 / 重启前没答完），不再摆按钮。
 */
function PermissionRecordRow({ message }: { message: ChatMessage }) {
  const { t } = useTranslation()
  const request = message.permissionRequest!
  const status = message.permissionStatus || 'pending'
  const detail = permissionArgEntries(request.args)[0]?.value
  return (
    <div className={processRowStaticCls} data-testid="permission-card" data-status={status}>
      {status === 'approved'
        ? <Check className="w-3.5 h-3.5 text-success shrink-0" strokeWidth={1.75} />
        : status === 'denied'
          ? <X className="w-3.5 h-3.5 text-ink-tertiary shrink-0" strokeWidth={1.75} />
          : <Shield className="w-3.5 h-3.5 text-ink-tertiary shrink-0" strokeWidth={1.75} />}
      <span className={`${processRowLabelCls} shrink-0`}>
        {status === 'approved' ? t('chat.permission.approved') : status === 'denied' ? t('chat.permission.denied') : t('chat.permission.unanswered')}
      </span>
      <span className={processRowPreviewCls} title={request.reason}>
        {toolLabel(request.tool, t)}{detail ? ` · ${detail}` : ''}
      </span>
    </div>
  )
}

// 根据文件类型选择图标
function getFileIcon(fileType: string) {
  const imageTypes = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'svg', 'webp']
  const codeTypes = ['js', 'ts', 'jsx', 'tsx', 'html', 'css', 'json', 'xml', 'md', 'txt', 'py', 'java', 'c', 'cpp', 'go', 'rs', 'rb', 'php']
  const sheetTypes = ['csv', 'xls', 'xlsx']

  if (imageTypes.includes(fileType)) return <FileImage className="w-4 h-4" />
  if (codeTypes.includes(fileType)) return <FileCode className="w-4 h-4" />
  if (sheetTypes.includes(fileType)) return <FileSpreadsheet className="w-4 h-4" />
  return <FileText className="w-4 h-4" />
}

// 文件附件卡片组件
function FileAttachmentCard({ file, isUser }: { file: FileAttachmentData; isUser: boolean }) {
  return (
    <div className={`flex items-center gap-2 px-3 py-2 rounded-lg border ${
      isUser
        ? 'bg-surface-0 border-border text-ink-primary'
        : 'bg-surface-50 dark:bg-surface-50/50 border-surface-200 text-surface-700'
    }`}>
      {getFileIcon(file.fileType)}
      <div className="flex-1 min-w-0">
        <p className={`text-chat-label font-medium truncate ${isUser ? 'text-ink-primary' : 'text-surface-700'}`}>
          {file.fileName}
        </p>
        <p className={`text-chat-small ${isUser ? 'text-ink-tertiary' : 'text-surface-400'}`}>
          {fmtSize(file.sizeBytes)} • {file.fileType}
        </p>
      </div>
    </div>
  )
}

// 折叠式思考内容组件
/**
 * 旧数据回放用的思考折叠行 —— assistant 消息自带 thinkingContent 的那种形态。
 * 现在的流式协议把 thinking 落成独立消息,由过程栏的 ThinkGroup 渲染;这里**没有 live 态**
 * (它曾经有一整套扫光/定格逻辑,但走不到,已删)。要改进行中的思考 UI 请去 ProcessGroup。
 */
function ThinkingCollapsible({ content }: { content: string }) {
  const { t } = useTranslation()
  // 思考内容量大,默认折叠成一行,点开才看全文
  const [expanded, setExpanded] = useState(false)
  const isExpanded = expanded

  return (
    <div className="group/think mb-2">
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-1.5 text-chat-small font-medium text-surface-300 uppercase tracking-wider hover:text-surface-400 transition-colors"
        aria-expanded={isExpanded}
      >
        {/* 展开控件一律排在文字**后面**,隐身时也不占位,左边界因此恒定。 */}
        <Brain className="w-3 h-3 shrink-0" strokeWidth={1.75} />
        <span>{t('chat.message.thoughtProcess')}</span>
        <ChevronDown
          className={`w-3 h-3 shrink-0 transition duration-200 ${isExpanded ? 'rotate-180' : ''} opacity-0 group-hover/think:opacity-100 group-has-[:focus-visible]/think:opacity-100`}
        />
      </button>
      {isExpanded && (
        /* D 第二批:thinking 内部展开容器也去外框,改成左 border 浅竖线(与过程栏嵌套竖轨同款);
           限高裁切处上下渐隐 —— 让"还有更多、不是断了"这件事自己说清楚 */
        <div className="mt-1 ml-1.5 pl-3 border-l border-border animate-fade-in">
          <ThinkingStream content={content} maxHeightClass="max-h-[200px]" />
        </div>
      )}
    </div>
  )
}

/**
 * 应用重启后的耐久恢复状态属于 OpenPipal 产品层，不是模型回答。
 * 独立成系统提示卡，刻意不提供复制/重新生成/保存 Agent 等回答操作。
 */
function RuntimeInterruptedNotice() {
  const { t } = useTranslation()
  return (
    <div className="flex justify-start mb-msg animate-fade-in">
      <div
        className="max-w-msg w-full rounded-lg border border-amber-200/70 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/20 px-3.5 py-3"
        data-testid="runtime-interrupted-notice"
        role="status"
      >
        <div className="flex items-start gap-2.5">
          <CircleAlert className="w-4 h-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.8} />
          <div className="min-w-0">
            <p className="text-chat-label font-medium text-amber-800 dark:text-amber-200">
              {t('chat.message.runtimeInterruptedTitle')}
            </p>
            <p className="mt-1 text-chat-meta leading-relaxed text-amber-950/75 dark:text-amber-100/80">
              {t('chat.message.runtimeInterruptedBody')}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

function MessageBubbleComponent({ message, appName, onRegenerate, onEditAndResend, onSaveAsAgent, isLastStreaming = false, inProcess = false, footer }: MessageBubbleProps) {
  const { t, i18n } = useTranslation()
  const messageKind = getMessageKind(message)
  const isUser = message.role === 'user'
  const isTool = messageKind === 'tool'
  const displayContent = formatMessageContentForDisplay(message, t)

  // Phase B 流式协议:streaming 中的最后一条 assistant 消息,文本尾部追加光标。
  // isLastStreaming 由 ChatPanel 统一算好作为 prop 传入,本组件不再自己订阅 isStreaming/messages
  // (原实现每条消息各自订阅 store,导致任意新消息追加时全部历史消息都被迫重渲染,memo 形同虚设)。

  // 任务触发产生的"系统内部消息"（含 task prompt + webhook body）——UI 层不渲染
  // 用户看到的应该是 Agent 的回复（下一条 assistant 消息），就像收到了一条通知。
  // 团队主对话里带「[自动化 · 名字]」头的那种不在这里：getMessageKind 把它归成用户消息，下面标来源画出来
  if (messageKind === 'task-trigger') {
    return null
  }

  if (message.messageSubtype === 'runtime-interrupted') {
    return <RuntimeInterruptedNotice />
  }

  // Phase E:tool 消息不再 reserve avatar space(整体 timeline 化,无头像)
  const withAvatar = (card: React.ReactNode) => (
    <div className="flex justify-start">
      <div className="flex-1 min-w-0">{card}</div>
    </div>
  )

  if (isTool && !isRenderableToolMessage(message)) return null
  if (isTool && (message.screenshot || message.screenshotRef)) return withAvatar(<ScreenshotCard message={message} />)
  if (isTool && message.searchResults) return withAvatar(<SearchResultCard message={message} />)
  if (isTool && message.toolName === 'generate_document') return withAvatar(<DocumentCard message={message} appName={appName} />)
  // Pi 内置工具：bash / powershell（仅 Windows）终端输出
  if (isTool && (message.toolName === 'bash' || message.toolName === 'powershell')) return withAvatar(<BashOutputCard message={message} />)
  // 沙箱代码执行
  if (isTool && message.toolName === 'execute_code') return withAvatar(<CodeExecutionCard message={message} />)
  // Pi 内置工具：文件操作
  if (isTool && (message.toolName === 'read' || message.toolName === 'write' || message.toolName === 'edit')) {
    return withAvatar(<FileResultCard message={message} />)
  }
  // MCP App inline 渲染消息 — 单独的"成品展示"消息,只画 iframe,无工具按钮 / 参数 / 输出
  // 由 chatStore 在收到 mcp_app_inline 事件时 push 到 messages 末尾,确保位于权限确认消息之后
  if (isTool && message.toolName === 'mcp_app_render' && (message.mcpAppPayload || message.mcpAppRef)) {
    return withAvatar(<McpAppRenderMessage message={message} />)
  }
  // subagent 工具：折叠态卡片，完整 child history 走 Workspace 侧栏 'subagent-history' artifact
  if (isTool && message.toolName === 'subagent') return withAvatar(<SubagentCard message={message} />)
  // 普通对话里组建了团队：给一张「开始第一条话题」的卡（话题只能由人开）
  if (isTool && isTeamFoundedMessage(message)) return withAvatar(<TeamFoundedCard message={message} />)
  if (isTool && isThreadStartedMessage(message)) return withAvatar(<ThreadStartedCard message={message} />)
  if (isTool && message.toolName) return withAvatar(<ToolCallCard message={message} isLastStreaming={isLastStreaming} />)

  // 权限请求：对话流里只留处理完的记录行。还在等你点头的那张卡由输入框上方的「需要你」负责（ChatPanel 不会把它交到这里）
  if (messageKind === 'permission_request' && message.permissionRequest) {
    return <PermissionRecordRow message={message} />
  }

  // 注:messageKind === 'thinking' 不在这里处理 —— thinking 一律由过程栏的
  // ThinkGroup 渲染(classifyRaw 把它归 process,buildProcessRenderItems 再折成一组)。

  // 消息插队 turn 边界通知:左对齐细灰字一行
  // Phase E:无 avatar 后,缩进 pl-3 即可贴左,跟其他 timeline 节点对齐
  if (messageKind === 'inject-notice') {
    // 胶囊提醒（居中、长期可见、不算对话历史）：规则带"查看 / 撤销"且状态渲染时算；记忆只展示
    if (message.messageSubtype === 'hook' && message.hookNotice) {
      return <HookNoticeRow message={message} />
    }
    if (message.messageSubtype === 'review') {
      return <ReviewNoticeRow message={message} />
    }
    if (message.messageSubtype === 'memory' && message.memoryNotice) {
      return <MemoryNoticeRow message={message} />
    }
    return (
      <div className="flex justify-start mb-msg animate-fade-in pl-3">
        <div
          className="text-chat-meta text-ink-tertiary italic"
          data-testid="inject-notice"
          data-subtype={message.messageSubtype || ''}
        >
          {injectNoticeContentForDisplay(message, t)}
        </div>
      </div>
    )
  }

  // 团队主对话里任务发回的汇报：记录里是一条用户消息（组长要读），但不是主人打的字——画成汇报卡，靠左
  if (isUser && message.messageKind === 'thread-report') {
    return (
      <div className="flex justify-start mb-msg animate-fade-in" data-testid="thread-report-message">
        <ThreadReportCards content={message.content} />
      </div>
    )
  }

  // Phase E 修正:最终输出 = 纯 inline 文本流(无 timeline 竖线)。
  // Timeline 只属于"过程性消息"(thinking/tool/search/code),最终 assistant 文本不属于。
  // 这是 Codex 的核心视觉协议:过程 vs 最终结果二分。
  // 用户消息靠右(左右布局),浅 parchment 气泡 + 圆角,无头无像;
  // assistant = 裸文本靠左填满列,跟过程内容同栏。
  const bubble = (
      <div className={`group ${
        isUser
          ? 'relative max-w-msg-user rounded-xl sw-chat-user-bubble bg-surface-100 text-ink-primary'
          : 'max-w-msg w-full text-ink-primary'
      }`}>
        {/* Images */}
        {(message.images?.length || message.screenshot) && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {(message.images || (message.screenshot ? [message.screenshot] : [])).map((img, i) => (
              <img key={i} src={`data:image/jpeg;base64,${img}`} alt={t('chat.message.imageAlt', { index: i + 1 })}
                className={`rounded-md max-h-32 w-auto ${isUser ? 'opacity-90' : 'border border-surface-100'}`} />
            ))}
          </div>
        )}

        {/* File Attachments */}
        {message.fileAttachments && message.fileAttachments.length > 0 && (
          <div className="mb-2 space-y-1.5">
            {message.fileAttachments.map((file, index) => (
              <FileAttachmentCard key={index} file={file} isUser={isUser} />
            ))}
          </div>
        )}

        {/* Thinking content (折叠式) — 仅在 assistant 消息自带 thinking 且不是独立 thinking 消息时显示 */}
        {!isUser && messageKind === 'assistant' && message.thinkingContent && (
          <ThinkingCollapsible content={message.thinkingContent} />
        )}

        {/* 别的对话发来的：来源小字 */}
        {isUser && message.messageKind === 'peer-message' && (
          <div className="mb-1 text-sw-xs text-surface-400" data-testid="peer-message-from">
            {t('chat.message.fromPeer', { from: parsePeerMessage(message.content)?.from ?? '' })}
          </div>
        )}
        {/* 项目任务里主对话交来的话：同样标来源，也不给"编辑重发"（不是主人打的字） */}
        {isUser && message.messageKind === 'thread-brief' && (
          <div className="mb-1 text-sw-xs text-surface-400" data-testid="thread-message-from">
            {t('chat.message.fromLead', { title: parseThreadBrief(message.content)?.title ?? '' })}
          </div>
        )}
        {/* 团队主对话里自动化到点发来的：标上是哪条自动化，同样不给"编辑重发"（别处的 task-trigger 在上面就不画了） */}
        {isUser && message.messageKind === 'task-trigger' && (
          <div className="mb-1 text-sw-xs text-surface-400" data-testid="automation-message-from">
            {t('chat.message.fromAutomation', { name: parseAutomationTrigger(message.content)?.name ?? '' })}
          </div>
        )}
        {/* Content */}
        {isUser ? (
          onEditAndResend && message.messageKind !== 'thread-brief' && message.messageKind !== 'task-trigger' ? (
            <EditableUserMessage message={message} displayContent={displayContent} onEditAndResend={onEditAndResend} />
          ) : message.messageKind === 'task-trigger' ? (
            <AutomationPrompt title={t('chat.message.automationPromptToggle')}>{renderUserContent(displayContent, t)}</AutomationPrompt>
          ) : (
            <p className="text-chat whitespace-pre-wrap leading-relaxed">{renderUserContent(displayContent, t)}</p>
          )
        ) : (
          <div className={`prose-light sw-chat-prose ${isLastStreaming ? 'op-streaming' : ''}`}>
            <Markdown content={displayContent} />
          </div>
        )}

        {/* 回答下面的一行：复制 / 重新生成 / 时间。最新一条回答常显，更早的指过去才出（见 global.css .op-msg-foot）。
            过程栏里的中间叙述不带这一行。用户消息不占这一行：时间指过去时出现在气泡左边，回听按钮留在气泡里。 */}
        {!inProcess && isUser && (
          <>
            <span className="op-msg-time-aside text-chat-small text-ink-tertiary" data-testid="message-time">
              {formatMessageTime(message.timestamp, i18n.resolvedLanguage || i18n.language)}
            </span>
            {message.audioPath && (
              <div className="flex justify-end mt-1.5">
                <VoiceReplayButton audioPath={message.audioPath} />
              </div>
            )}
          </>
        )}
        {!inProcess && !isUser && (
        <div
          className="op-msg-foot flex items-start gap-1.5 mt-1.5 justify-between"
          data-quiet={onRegenerate || isLastStreaming ? undefined : 'true'}
        >
          {message.content && (
            <div className="min-w-0 flex-1 flex flex-wrap items-center gap-x-0.5 gap-y-1">
              <CopyButton text={displayContent} />
              {message.audioPath && <VoiceReplayButton audioPath={message.audioPath} />}
              {appName && <PasteButton text={displayContent} appName={appName} />}
              {onRegenerate && (
                <button onClick={onRegenerate}
                  className="flex items-center gap-1 text-chat-meta text-surface-400 hover:text-brand-600 dark:hover:text-brand-400 transition-colors px-1.5 py-0.5 rounded hover:bg-brand-50 dark:hover:bg-brand-900/30">
                  <RefreshCw className="w-3 h-3" />
                  <span>{t('chat.message.regenerate')}</span>
                </button>
              )}
              {onSaveAsAgent && (
                <button onClick={onSaveAsAgent}
                  className="flex items-center gap-1 text-chat-meta text-surface-400 hover:text-brand-600 dark:hover:text-brand-400 transition-colors px-1.5 py-0.5 rounded hover:bg-brand-50 dark:hover:bg-brand-900/30">
                  <Bot className="w-3 h-3" />
                  <span>{t('chat.message.saveAsAgent')}</span>
                </button>
              )}
            </div>
          )}
          <span className="shrink-0 self-end text-chat-small text-ink-tertiary" data-testid="message-time">
            {formatMessageTime(message.timestamp, i18n.resolvedLanguage || i18n.language)}
          </span>
        </div>
        )}
      </div>
  )
  return (
    <div className={`flex ${isUser ? 'justify-end' : 'justify-start'} mb-msg animate-fade-in`}>
      {footer ? <div className="flex flex-col items-end min-w-0 max-w-full">{bubble}{footer}</div> : bubble}
    </div>
  )
}

// 长对话性能:历史消息不随任一条消息变化而整体重渲染,见上方 messageBubblePropsEqual 注释。
/**
 * 自动化到点发来的那段提示词：每次都是同一段话，主对话里只露两行，点一下看全文、再点收回去。
 * 不落任何状态——展开只是这一次看的事。
 */
function AutomationPrompt({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open} title={title} data-testid="automation-message-body" className="block w-full text-left">
      <p className={`text-chat whitespace-pre-wrap leading-relaxed ${open ? '' : 'line-clamp-2'}`}>{children}</p>
    </button>
  )
}

export const MessageBubble = memo(MessageBubbleComponent, messageBubblePropsEqual)
