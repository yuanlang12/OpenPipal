/**
 * ThreadReportCards —— 项目主对话里，任务发回来的汇报：一条任务一张卡（标题 · 结果，正文收成几行，点开看全），
 * 右边一个「打开任务」。它在记录里是一条用户消息（主对话里的 AI 要读它），但不是主人打的字，所以不画成主人的气泡。
 */
import { useMemo, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { parseThreadReports, type StartedThread } from '../../../../shared/team-thread'
import type { ChatMessage } from '../../types'
import { useAppStore } from '../../stores/appStore'
import { useChatStore } from '../../stores/chatStore'
import { useTeamThreads } from '../../stores/teamThreadsStore'
import { liveStepText } from '../TeamOverview'

const openThread = (id: string): void => {
  useAppStore.getState().setActiveView('chat')
  void useChatStore.getState().switchConversation(id)
}

const OUTCOME_TONE: Record<string, string> = {
  做完了: 'bg-brand-50 text-brand-600 dark:bg-brand-900/30 dark:text-brand-400',
  '卡住了，等主人': 'bg-red-50 text-red-600 dark:bg-red-900/20 dark:text-red-400',
  出错停了: 'bg-red-50 text-red-600 dark:bg-red-900/20 dark:text-red-400'
}

export function ThreadReportCards({ content }: { content: string }) {
  const { t } = useTranslation()
  const reports = parseThreadReports(content)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const conversations = useChatStore(s => s.conversations)
  const exists = useMemo(() => new Set(conversations.map(c => c.id)), [conversations])
  if (reports.length === 0) return <p className="text-chat whitespace-pre-wrap leading-relaxed">{content}</p>
  return (
    <div className="w-full max-w-msg space-y-2" data-testid="thread-reports">
      {reports.map(report => {
        const expanded = !!open[report.threadId]
        return (
          <div key={report.threadId} className="rounded-xl border border-border bg-surface-50 dark:bg-surface-50/60 px-3 py-2.5" data-testid="thread-report" data-thread-id={report.threadId}>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setOpen(s => ({ ...s, [report.threadId]: !expanded }))}
                aria-expanded={expanded}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <ChevronRight className={`h-3 w-3 shrink-0 text-ink-tertiary transition-transform duration-200 ${expanded ? 'rotate-90' : ''}`} />
                <span className="truncate text-chat font-medium text-ink-primary">{report.title}</span>
              </button>
              <span className={`shrink-0 rounded-full px-2 py-0.5 text-chat-small ${OUTCOME_TONE[report.outcomeLabel] ?? 'bg-surface-100 text-ink-secondary'}`}>{report.outcomeLabel}</span>
              {exists.has(report.threadId) && (
                <button
                  onClick={() => openThread(report.threadId)}
                  data-testid="thread-report-open"
                  className="shrink-0 rounded-full bg-surface-100 px-3 py-1 text-chat-meta font-medium text-brand-600 hover:bg-brand-500 hover:text-white dark:bg-surface-100/60 dark:text-brand-400 transition-colors"
                >
                  {t('teamOverview.openThread')}
                </button>
              )}
            </div>
            {/* 卡住的任务：那个给代码认的标记不上屏，右上角已经写了"卡住了" */}
            <p className={`mt-1.5 whitespace-pre-wrap text-chat-meta leading-relaxed text-ink-secondary ${expanded ? '' : 'line-clamp-3'}`}>{report.text.replace(/^BLOCKED:\s*/i, '')}</p>
          </div>
        )
      })}
    </div>
  )
}

/**
 * ThreadStartedCard —— 项目主对话里，开出一条任务的那一步：一张能点开的任务卡（任务名 + 现在什么状态）。
 * 状态读总览同一份数据（teamThreadsStore），所以任务做着做着这张卡上的字也跟着变；任务删了就只剩名字、不能点。
 */
export function ThreadStartedCard({ message }: { message: ChatMessage }) {
  const { t } = useTranslation()
  const teamId = useChatStore(s => s.activeTeamId)
  const channel = useChatStore(s => s.activeChannel)
  const threads = useTeamThreads(teamId, channel)
  let started: StartedThread | null = null
  try { started = JSON.parse(message.toolArgs || '{}').startedThread ?? null } catch { started = null }
  if (!started?.id) return null
  const info = threads.find(x => x.id === started!.id)
  const status = info ? (info.live ? liveStepText(info.live, t) : t(`teamOverview.groups.${info.group}`)) : ''
  return (
    <button
      onClick={info ? () => openThread(started!.id) : undefined}
      disabled={!info}
      data-testid="thread-started" data-thread-id={started.id} data-group={info?.group}
      className="group/started my-1 w-full max-w-msg flex items-center gap-3 rounded-xl border border-border bg-surface-50 dark:bg-surface-50/60 px-3 py-2.5 text-left enabled:hover:bg-surface-100/70 transition-colors"
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-chat font-medium text-ink-primary">{started.title}</span>
        {status && <span className="block truncate text-chat-meta text-ink-tertiary" data-testid="thread-started-status">{status}</span>}
      </span>
      {info?.group === 'working' && <span className="shrink-0 h-3 w-3 rounded-full border-2 border-brand-400 border-t-transparent animate-spin" />}
      {info && (
        <span className="shrink-0 rounded-full bg-surface-100 px-3 py-1 text-chat-meta font-medium text-brand-600 group-hover/started:bg-brand-500 group-hover/started:text-white dark:bg-surface-100/60 dark:text-brand-400 transition-colors">
          {t('teamOverview.openThread')}
        </span>
      )}
    </button>
  )
}

