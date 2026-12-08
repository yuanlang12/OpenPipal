/**
 * 目标（/goal）在对话里的位置：输入框上方的一行。
 *
 * 目标是整条对话的事，不属于哪一轮——所以它不在某一轮的过程里（计划在那儿），而是和「需要你」的卡一样钉在输入框上方。
 * 一行：目标是什么 + 现在怎样（接着做了几次 / 达成了 / 没达成先停了）。点开看检查的人最后怎么说，点同一行收回去；右边的 × 清除目标。
 * 以前它是右边面板里的一个标签页：一定目标面板就弹出来，窄窗里则要自己去点开才知道接着做到第几次了。
 *
 * 这一行不转圈、不报秒数——「正在做什么」只有过程行那一个出处。摆不摆、处在哪一步的规则在 chat/goal.ts。
 */
import { useState } from 'react'
import { ChevronRight, CircleAlert, CircleCheck, Target, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useChatStore } from '../stores/chatStore'
import { goalPhase, isGoalShown } from '../chat/goal'
import { Collapse, IconButton } from './ui'

export function GoalStrip() {
  const { t } = useTranslation()
  const conversationId = useChatStore(s => s.activeConversationId)
  const goal = useChatStore(s => s.conversationConfig?.goal)
  const messages = useChatStore(s => s.messages)
  const [open, setOpen] = useState(false)

  if (!conversationId || !isGoalShown(goal, messages)) return null
  const phase = goalPhase(goal)
  const Icon = phase === 'reached' ? CircleCheck : phase === 'stopped' || phase === 'unchecked' ? CircleAlert : Target
  const meta = phase === 'set' ? '' : t(`chat.goal.meta.${phase}`, { count: goal.turnsUsed })
  // 检查的人说了什么。检查这一步自己出问题时，那句话是程序的报错，不是给人看的结论
  const verdict = phase !== 'unchecked' && goal.lastCheck?.reason?.trim()

  return (
    // 和输入框同一栏宽（消息列 880 居中、左右 20），与「需要你」的卡同一套外边距
    <div className="px-5 pt-2" data-testid="goal-dock">
      <section className="op-goal op-enter mx-auto max-w-[880px]" data-status={phase} data-testid="goal-strip" aria-label={t('chat.goal.label')}>
        <div className="op-goal-row">
          <button type="button" className="op-goal-toggle group/goal" aria-expanded={open} onClick={() => setOpen(v => !v)} data-testid="goal-strip-toggle">
            <Icon className="op-goal-icon" strokeWidth={1.75} aria-hidden />
            <span className="op-goal-label">{t('chat.goal.label')}</span>
            <span className={`op-goal-text ${open ? 'whitespace-pre-wrap break-words' : 'truncate'}`} data-testid="goal-strip-text">{goal.text}</span>
            {meta && <span className="op-goal-meta" data-testid="goal-strip-meta">{meta}</span>}
            {/* 展开着箭头常显（它就是「收起」），收着时指过去才出现——和过程那一行同一条规矩 */}
            <ChevronRight
              aria-hidden
              className={`op-goal-chevron ${open ? 'rotate-90' : 'opacity-0 group-hover/goal:opacity-100 group-focus-visible/goal:opacity-100'}`}
            />
          </button>
          <IconButton
            size="sm"
            label={t('chat.goal.clear')}
            icon={<X />}
            onClick={() => (window.api as any).clearGoal?.(conversationId)}
            data-testid="goal-strip-clear"
          />
        </div>
        <Collapse open={open}>
          <div className="op-goal-detail" data-testid="goal-strip-detail">
            {verdict && <p><span className="op-goal-detail-label">{t('chat.goal.lastCheck')}</span>{verdict}</p>}
            <p>{t(`chat.goal.hint.${phase}`, { count: goal.turnsUsed, max: goal.maxTurns })}</p>
          </div>
        </Collapse>
      </section>
    </div>
  )
}
