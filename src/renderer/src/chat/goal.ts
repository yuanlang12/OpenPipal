/**
 * 目标（/goal）在对话里摆不摆、处在哪一步（纯函数，单测 tests/unit/goal-strip.test.ts）。规范见 docs/claude/design-system.md §5。
 *
 * 目标是会话配置里的一个键，只由主进程写（定 / 清 / 每次检查后记进度）；界面手里的是一份镜像
 * （chatStore.conversationConfig.goal，主进程每次改完推过来），只用来画输入框上方那一行，不回写。
 */
import type { ChatMessage } from '../types'

export interface ConversationGoalView {
  text: string
  maxTurns: number
  /** 检查没过、自己接着做了几次 */
  turnsUsed: number
  status: 'active' | 'paused' | 'done' | 'exceeded'
  createdAt: number
  /** 不再追的那一刻（达成 / 停了）。旧记录没有 */
  endedAt?: number
  lastCheck?: { ok: boolean; reason: string; fallback?: boolean; timestamp: number }
}

/** 主进程推来的目标（JSON 字符串）。不是目标的形状 → null */
export function parseGoal(content: unknown): ConversationGoalView | null {
  try {
    const parsed = typeof content === 'string' ? JSON.parse(content) : content
    return parsed && typeof parsed === 'object' && typeof (parsed as ConversationGoalView).text === 'string' ? parsed as ConversationGoalView : null
  } catch {
    return null
  }
}

/**
 * 目标此刻处在哪一步：
 *   set        定了，还没检查出「没达成」过
 *   continuing 检查过、没达成，正在（或将要）接着做
 *   reached    检查的结论是达成了
 *   unchecked  停了，但不是因为达成——检查这一步自己出了问题（模型没回 / 回的不是结论），没法判断
 *   stopped    接着做了几次还是没达成，先停了
 */
export type GoalPhase = 'set' | 'continuing' | 'reached' | 'unchecked' | 'stopped'

export function goalPhase(goal: ConversationGoalView): GoalPhase {
  if (goal.status === 'exceeded') return 'stopped'
  if (goal.status === 'done') return goal.lastCheck?.fallback ? 'unchecked' : 'reached'
  return goal.turnsUsed > 0 ? 'continuing' : 'set'
}

/**
 * 此刻是不是正在检查目标：还在追、清单最后一条是 AI 刚说完的一段话、而这段话之后还没有出过检查结论。
 * 检查要花一次模型往返（几秒），这段时间清单末尾那一行写「检查目标有没有达成…」而不是笼统的「生成中…」。
 */
export function isCheckingGoal(goal: ConversationGoalView | null | undefined, lastMessage: ChatMessage | undefined): boolean {
  if (!goal || goal.status !== 'active' || !lastMessage) return false
  if (lastMessage.role !== 'assistant' || lastMessage.toolName || !(lastMessage.content || '').trim()) return false
  return (goal.lastCheck?.timestamp ?? 0) < (lastMessage.timestamp ?? 0)
}

/**
 * 摆不摆：还在追的一直摆着；追完的（达成 / 停了）摆到主人发下一句话为止——
 * 结果要让人看见，但它说的是上一件事，新的一句开始后就该让位。
 */
export function isGoalShown(goal: ConversationGoalView | null | undefined, messages: ChatMessage[]): goal is ConversationGoalView {
  if (!goal) return false
  if (goal.status !== 'done' && goal.status !== 'exceeded') return true
  const endedAt = goal.endedAt ?? goal.lastCheck?.timestamp ?? goal.createdAt
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'user') return (message.timestamp ?? 0) <= endedAt
  }
  return true
}
