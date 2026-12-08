import { useEffect, useMemo, useState } from 'react'
import { ChevronRight, ListChecks } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../stores/chatStore'
import { currentTurnPlan, planFocus } from '../chat/turnProgress'
import { PlanItems } from './ProcessGroup'
import { Collapse } from './ui'

/**
 * 计划（AI 自己列的那几步，update_todos）在执行中的位置：输入框上方的一行。
 *
 * 以前它在这一轮过程的最上面，任务一长就被滚上去，想看「做到哪了」得往回翻（所有者 2026-11-24）。
 * 现在执行中钉在这里：收着是一行「计划 · 正在做的那一步 · 2/5」，点开是整份清单，再点收回；
 * 这一轮做完它就走，计划回到那一轮的过程里（ProcessGroup 的 PlanBlock）。
 * 和目标那一行同一个样（op-goal）：不等人处理，所以只描边、不带阴影。展开 / 收起只记在内存里，换对话恢复成收着。
 */
export function PlanStrip() {
  const { t } = useTranslation()
  const conversationId = useChatStore(s => s.activeConversationId)
  const isStreaming = useChatStore(s => s.isStreaming)
  const messages = useChatStore(s => s.messages)
  const plan = useMemo(() => (isStreaming ? currentTurnPlan(messages) : null), [isStreaming, messages])
  const [open, setOpen] = useState(false)
  useEffect(() => { setOpen(false) }, [conversationId])

  if (!plan || plan.total === 0) return null
  const focus = planFocus(plan)

  return (
    // 和输入框同一栏宽（消息列 880 居中、左右 20），与目标那一行、「需要你」的卡同一套外边距
    <div className="px-5 pt-2" data-testid="plan-dock">
      <section
        className="op-goal op-enter mx-auto max-w-[880px]"
        data-testid="plan-strip"
        data-done={plan.done}
        data-total={plan.total}
        aria-label={t('chat.process.plan.title')}
      >
        <div className="op-goal-row">
          <button type="button" className="op-goal-toggle group/plan" aria-expanded={open} onClick={() => setOpen(v => !v)} data-testid="plan-strip-toggle">
            <ListChecks className="op-goal-icon" strokeWidth={1.75} aria-hidden />
            <span className="op-goal-label">{t('chat.process.plan.title')}</span>
            <span className="op-goal-text truncate" data-testid="plan-strip-text">
              {focus ? focus.content : t('chat.process.plan.allDone', { count: plan.total })}
            </span>
            <span className="op-goal-meta" data-testid="plan-strip-meta">{plan.done}/{plan.total}</span>
            {/* 展开着箭头常显（它就是「收起」），收着时指过去才出现——和目标那一行同一条规矩 */}
            <ChevronRight
              aria-hidden
              className={`op-goal-chevron ${open ? 'rotate-90' : 'opacity-0 group-hover/plan:opacity-100 group-focus-visible/plan:opacity-100'}`}
            />
          </button>
        </div>
        <Collapse open={open}>
          {/* 清单很长时在这一块里滚，不把输入框往下顶出窗口 */}
          <div className="max-h-[40vh] overflow-y-auto pl-[30px] pr-3 pb-2.5 space-y-1" data-testid="plan-strip-list">
            <PlanItems items={plan.items} live />
          </div>
        </Collapse>
      </section>
    </div>
  )
}
