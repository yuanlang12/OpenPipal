import { useEffect, useState, RefObject, MutableRefObject } from 'react'
import { useChatStore } from '../stores/chatStore'
import { useLiveStreamStore } from '../stores/liveStreamStore'
import { useAppStore } from '../stores/appStore'
import { StreamingText } from './StreamingText'
import { StreamingInlinePreview } from './StreamingInlinePreview'
import { stripDcSuffix } from '../utils/format'

import { toolLabel, toolOngoing } from '../chat/toolPhrases'
import { isCheckingGoal } from '../chat/goal'
import { formatProcessDuration } from './ProcessGroup'
import { useTranslation } from 'react-i18next'

interface StreamingAreaProps {
  scrollRef: RefObject<HTMLDivElement>
  userScrolledUp: MutableRefObject<boolean>
}

/**
 * 流式区(隔离叶子)—— 这是整套架构修复的核心:
 * 它是 *唯一* 订阅 liveStreamStore 的组件,所以每个 token 的高频更新只重渲染本组件,
 * 不再牵动 ChatPanel / 消息列表 / groupTurns。流式滚动跟随也从 ChatPanel 迁到这里
 * (依赖 liveStreamStore 字段),让"内容增长→贴底"的 effect 也只在本叶子里跑。
 *
 * 渲染逻辑与样式与原 ChatPanel 末尾的四个分支逐字一致(工具指示 / 流式预览 /
 * 流式文字 / 思考点),保证用户侧零视觉变化。
 */
export function StreamingArea({ scrollRef, userScrolledUp }: StreamingAreaProps) {
  const { t, i18n } = useTranslation()
  const isStreaming = useChatStore((s) => s.isStreaming)
  // 模型还没开口的那段等待由分割线的「连接模型…」承担,这里只管**步骤之间**的空档
  const modelResponded = useChatStore((s) => !!s.modelRespondedConvIds[s.activeConversationId || ''])
  const roleIcon = useAppStore((s) => s.currentRole?.icon)
  const text = useLiveStreamStore((s) => s.text)
  const toolStatus = useLiveStreamStore((s) => s.toolStatus)
  const toolStreamingTitle = useLiveStreamStore((s) => s.toolStreamingTitle)
  const toolStreamingPath = useLiveStreamStore((s) => s.toolStreamingPath)
  const toolProgressChars = useLiveStreamStore((s) => s.toolProgressChars)
  const handoff = useLiveStreamStore((s) => s.handoff)
  // 过程清单的最后一行是不是一条「还在想」的思考（清单里那一行自己在扫光写着「思考中」）
  const thinkingRowLive = useChatStore((s) => {
    const last = s.messages[s.messages.length - 1]
    return last?.messageKind === 'thinking' && last.thinkingMs === undefined
  })
  // 定了目标（/goal）的对话：一段话说完后要先检查目标有没有达成，这几秒末尾那一行如实写在检查
  const checkingGoal = useChatStore((s) => isCheckingGoal(s.conversationConfig?.goal, s.messages[s.messages.length - 1]))
  // 正卡在「等你点头」上：输入框上方挂着要你确认的卡，这时候 AI 什么都没在做——
  // 清单末尾那行「正在…」和三个跳动的点让位，状态只有一个出处（过程行写着「等你确认」）
  const awaitingUser = useChatStore((s) => {
    if (s.inlinePermissionRequests.size === 0) return false
    return s.messages.some(m => !!m.permissionRequest && (m.permissionStatus ?? 'pending') === 'pending' && s.inlinePermissionRequests.has(m.permissionRequest.requestId))
  })
  // 交接进行中：用时每秒走一格（只在有交接时起这个定时器）
  const [nowTs, setNowTs] = useState(() => Date.now())
  useEffect(() => {
    if (!handoff) return
    setNowTs(Date.now())
    const timer = setInterval(() => setNowTs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [handoff?.startedAt])

  // 流式滚动跟随:内容增长且用户没有上滑时保持贴底。
  // 原本在 ChatPanel(依赖 streamingContent/toolStatus/... 整页随 token 重渲染),
  // 现在只随本叶子重渲染,不再拖动消息列表。
  useEffect(() => {
    if (!userScrolledUp.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [text, toolStatus, toolProgressChars, toolStreamingTitle, handoff, scrollRef, userScrolledUp])

  if (!isStreaming) return null

  return (
    <>
      {/* 交接进行中：谁在做、用了多久、最近几步。成员一干几分钟，只写一句"正在做"等于看不见过程 */}
      {toolStatus && handoff && (
        <div className="mb-3 flex items-start gap-2 animate-fade-in" data-testid="handoff-live">
          <div className="mt-[3px] w-3 h-3 border-[1.5px] border-surface-200 border-t-brand-500 rounded-full animate-spin shrink-0" />
          <div className="min-w-0 text-chat-meta">
            <div className="text-ink-secondary">
              <span className="font-medium text-ink-primary">{handoff.who}</span>
              <span className="op-shimmer-text"> {t('chat.subagent.workingSuffix')}</span>
              <span className="text-ink-tertiary"> · {formatProcessDuration(nowTs - handoff.startedAt, i18n.resolvedLanguage || i18n.language, t)}</span>
            </div>
            {handoff.steps.length > 0 && (
              <div className="mt-1 pl-3 border-l border-border space-y-0.5 text-ink-tertiary">
                {handoff.steps.map((step, index) => (
                  <div key={index} className={`truncate ${index === handoff.steps.length - 1 ? 'text-ink-secondary' : ''}`} data-testid="handoff-live-step">
                    {toolLabel(step.tool, t)}{step.file ? ` · ${step.file}` : ''}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 清单末尾的「正在做」那一行：三个点 + 在做什么。工具在跑和步骤之间的空档是同一行、同一个样，
          只是字不同——以前一个是转圈、一个是三个点，同一个位置两种长相。 */}
      {toolStatus && !handoff && !awaitingUser && (
        <LiveRow testId="tool-live">
          {stripDcSuffix(toolStreamingTitle || '') ||
            (toolStreamingPath
              ? `${trimEllipsis(toolOngoing(toolStatus, t))} · ${toolStreamingPath.split('/').pop()}`
              : toolOngoing(toolStatus, t))}
        </LiveRow>
      )}

      {/* Streaming visualizer inline preview — 仅在流式生成阶段显示，生成完成后彻底消失 */}
      <StreamingInlinePreview hasAvatar={!!roleIcon} />

      {/* Streaming text — 对齐完成态:无 avatar、无气泡、纯文本填满列(消除流式→完成的宽度/样式跳变) */}
      {text && !toolStatus && (
        <div className="flex justify-start mb-msg animate-fade-in">
          <div className="w-full text-ink-primary">
            <StreamingText content={text} />
          </div>
        </div>
      )}

      {/* 步骤之间的空档标记 —— 上一步做完了、下一步还没吐出第一个字节的那几秒。
          没有它,台面最后一行是一张做完的工具卡,看上去就像执行中断了(用户实锤 2026-08-18)。
          刻意**不带边框、不带底色**:上一版是个方框气泡,读起来像一个独立控件浮在流里;
          现在它就是过程清单末尾又长出来的一行,和上面的元信息同一号字。
          两个门:有正文在流 / 有工具在跑 —— 任一为真都让位(那时台面已经在动了)。
          曾经还有第三个门 isThinking("过程栏里已经写着思考中,别说两遍"),已经去掉:
          那行字只在过程组**展开**时才存在,用户一旦手动收起,它就成了一个看不见的让位理由,
          于是长思考期间台面上除了分割线的秒数什么都没有 —— 正是删掉方框气泡后要补的那个洞。 */}
      {/* 第三个门（2026-11-18 加回，条件比以前精确）：清单最后一行正是一条还在想的思考时让位——
          那一行自己写着「思考中」并在扫光，再在它正下方喊一句「生成中」就是同一件事说两遍。
          以前去掉这个门是因为清单可能被手动收起；现在执行中的清单没有收起的入口，恒为展开。 */}
      {modelResponded && !text && !toolStatus && !thinkingRowLive && !awaitingUser && (
        <LiveRow testId={checkingGoal ? 'goal-checking' : undefined}>{t(checkingGoal ? 'chat.goal.checking' : 'chat.process.working')}</LiveRow>
      )}
    </>
  )
}

/** 省略号结尾的进行时短语后面还要接文件名时，去掉省略号（「写入中... · 周报.md」读着别扭） */
function trimEllipsis(phrase: string): string {
  return phrase.replace(/[.…。\s]+$/, '')
}

/** 清单末尾「正在做」的一行：不带边框、不带底色，和上面的过程行同一号字。 */
function LiveRow({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <div className="flex items-center gap-2 min-w-0 mb-msg text-chat-meta text-ink-tertiary animate-fade-in" data-testid={testId}>
      <div className="flex gap-1 shrink-0" aria-hidden>
        <div className="w-1 h-1 bg-success rounded-full animate-pulse-soft" />
        <div className="w-1 h-1 bg-success rounded-full animate-pulse-soft" style={{ animationDelay: '0.2s' }} />
        <div className="w-1 h-1 bg-success rounded-full animate-pulse-soft" style={{ animationDelay: '0.4s' }} />
      </div>
      <span className="op-shimmer-text min-w-0 break-words">{children}</span>
    </div>
  )
}
