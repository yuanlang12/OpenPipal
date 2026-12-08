/**
 * ThreadLiveBlock —— 一条项目任务正在无人值守地跑（或排着队）时，任务对话底部的现场：
 * 主对话这一次交来的话（这一轮跑完才落盘，所以先在这里摆出来）+ 它边做边说的话和每一步 + 停下。
 * 跑完后这一块消失，完整的过程和汇报由对话记录接上（主进程发 conv:peer-turn，对话重载）。
 * 数据是主进程给的（teamThreadsStore），这里不存任何东西。
 */
import { useState } from 'react'
import { Square } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { TeamThreadInfo } from '../../stores/teamThreadsStore'
import { subagentName, toolLabel } from '../../chat/toolPhrases'

/** 默认摆出来的最近几条；更早的收在一行里，点了才展开 */
const SHOWN = 10

export function ThreadLiveBlock({ thread }: { thread: TeamThreadInfo }) {
  const { t } = useTranslation()
  const [showAll, setShowAll] = useState(false)
  const live = thread.live
  if (!live) return null
  const hidden = showAll ? 0 : Math.max(0, live.steps.length - SHOWN)
  const steps = live.steps.slice(hidden)
  return (
    <div data-testid="thread-live">
      {/* 断线后自动接着跑的那一轮：主对话没有交来新的话（上一次交来的已经在记录里），只摆过程 */}
      {live.brief && (
        <div className="mb-msg flex justify-end">
          <div className="max-w-msg-user rounded-xl sw-chat-user-bubble bg-surface-100 text-ink-primary">
            <div className="mb-1 text-chat-small text-ink-tertiary">{t('chat.message.fromLead', { title: thread.title })}</div>
            <p className="text-chat whitespace-pre-wrap leading-relaxed">{live.brief}</p>
          </div>
        </div>
      )}
      <div className="mb-msg">
        <div className="flex items-center gap-2 text-chat-meta text-ink-tertiary">
          <span className="h-3 w-3 shrink-0 rounded-full border-2 border-brand-400 border-t-transparent animate-spin" />
          <span data-testid="thread-live-status">
            {live.startedAt ? t('teamOverview.running') : t('teamOverview.queuedBanner')}
            {live.startedAt && live.count > 0 ? ` · ${t('teamOverview.steps', { count: live.count })}` : ''}
          </span>
          <button
            onClick={() => void window.api.stopTeamThread?.(thread.id)}
            data-testid="thread-live-stop"
            className="ml-auto flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-chat-meta text-ink-secondary hover:border-red-300 hover:text-red-500 transition-colors"
          >
            <Square className="h-2.5 w-2.5" />{t('teamOverview.stop')}
          </button>
        </div>
        {live.steps.length > 0 && (
          <div className="mt-1.5 ml-1.5 border-l border-border pl-3" data-testid="thread-live-steps">
            {hidden > 0 && (
              <button onClick={() => setShowAll(true)} className="py-0.5 text-chat-meta text-ink-tertiary hover:text-ink-secondary transition-colors" data-testid="thread-live-earlier">
                {t('teamOverview.earlier', { count: hidden })}
              </button>
            )}
            {steps.map((step, index) => {
              const last = index === steps.length - 1
              // 它说的话：正文的字，收成几行；一步工具：一行小字——工具的叫法 · 文件名（是请来的帮手在做时，前面写帮手的名字）
              return step.text !== undefined ? (
                <p key={index} className="py-1 text-chat-meta leading-relaxed text-ink-secondary whitespace-pre-wrap line-clamp-4" data-step="text">{step.text.trim()}</p>
              ) : (
                <div key={index} className={`truncate py-0.5 text-chat-meta ${last ? 'text-ink-secondary' : 'text-ink-tertiary'}`} data-step="tool">
                  {[step.actor && subagentName(step.actor, t), toolLabel(step.tool ?? '', t), step.path?.split(/[\\/]/).pop()].filter(Boolean).join(' · ')}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
