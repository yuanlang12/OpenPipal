/**
 * 一轮里「做到哪了」的现算规则（纯函数，单测 tests/unit/turn-progress.test.ts）。规范见 docs/claude/design-system.md §5。
 *
 * AI 做的事越来越长（几十步、几百步），对话里就不能一步一行地往下铺。给人看的分三层：
 *   1. 计划：AI 自己列的那几步（update_todos），做到第几步——这是「阶段」级的进度。
 *      执行中它钉在输入框上方（PlanStrip，所有者 2026-11-24：在对话流里会被滚走、不好翻找），做完回到这一轮的过程里；
 *   2. 最近几步 + 前面的收成一个数（带一句「做了些什么」的统计）——这是「动作」级的进度；
 *   3. 逐步的清单：点开才有。
 * 执行中摆的行数不随任务变长而变多。这里只管怎么算，怎么画在 ProcessGroup。
 */
import type { ChatMessage } from '../types'
import { getMessageKind } from './messages'
import { commandFailed, exploreKind, fileEditPath, isCommandStep, type ProcessRenderItem } from './processRender'

export type PlanStatus = 'pending' | 'in_progress' | 'completed'
export interface PlanItem { content: string; status: PlanStatus }
export interface TurnPlan {
  items: PlanItem[]
  done: number
  total: number
  /** 全部做完（空计划不算做完——那是清空） */
  complete: boolean
}

/** 这条消息是 AI 在更新它的计划（update_todos）。它不算一步「做了什么」，只驱动计划那一块。 */
export function isPlanUpdate(message: ChatMessage): boolean {
  return getMessageKind(message) === 'tool' && message.toolName === 'update_todos'
}

const STATUSES = new Set<PlanStatus>(['pending', 'in_progress', 'completed'])
const GLYPH: Record<string, PlanStatus> = { '☑': 'completed', '◐': 'in_progress', '☐': 'pending' }

/**
 * 一条 update_todos 消息里的整份计划。工具每次发的是完整清单（全量替换），所以一条就够。
 * 先读工具参数（结构化）；旧记录没存参数时，从结果文字里那几行 ☑ ◐ ☐ 解析（那是我们自己的工具写的格式）。
 */
export function planItemsOf(message: ChatMessage): PlanItem[] | null {
  if (!isPlanUpdate(message)) return null
  for (const raw of [message.toolArgs, message.modelToolArgs]) {
    if (!raw) continue
    try {
      const todos = JSON.parse(raw)?.todos
      if (!Array.isArray(todos)) continue
      const items = todos
        .map((todo: any): PlanItem => ({ content: String(todo?.content ?? '').trim(), status: STATUSES.has(todo?.status) ? todo.status : 'pending' }))
        .filter(item => item.content)
      if (items.length > 0 || todos.length === 0) return items
    } catch { /* 参数不是 JSON：看下一个来源，最后走文字解析 */ }
  }
  const items: PlanItem[] = []
  for (const line of (message.content || '').split('\n')) {
    const status = GLYPH[line.trim().charAt(0)]
    const content = line.trim().slice(1).trim()
    if (status && content) items.push({ content, status })
  }
  // 结果还没回来（工具还在跑）时既没有参数也没有文字：不知道，不是「清空」
  return items.length > 0 || /已清空/.test(message.content || '') ? items : null
}

/** 这一轮此刻的计划：最后一次 update_todos 说了算。这一轮没列过计划 → null。 */
export function latestPlan(messages: ChatMessage[]): TurnPlan | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const items = planItemsOf(messages[index])
    if (!items) continue
    const done = items.filter(item => item.status === 'completed').length
    return { items, done, total: items.length, complete: items.length > 0 && done === items.length }
  }
  return null
}

/** 正在跑的这一轮（最后一条用户消息之后）的计划；没列过 → null */
export function currentTurnPlan(messages: ChatMessage[]): TurnPlan | null {
  let start = messages.length
  while (start > 0 && messages[start - 1].role !== 'user') start -= 1
  return latestPlan(messages.slice(start))
}

/** 计划里「现在在做的」那一项：标着进行中的，没有就第一项没做完的；全做完 → null */
export function planFocus(plan: TurnPlan): PlanItem | null {
  return plan.items.find(item => item.status === 'in_progress') ?? plan.items.find(item => item.status !== 'completed') ?? null
}

export interface PlanWindow {
  /** 前面已经做完、收起来不摆的有几项 */
  doneHidden: number
  shown: PlanItem[]
  /** 后面还没开始、收起来不摆的有几项 */
  restHidden: number
}

/**
 * 计划太长时只摆一个窗口：正在做的那一步前后各留一点，其余的收成两个数。
 * 不超过 max 项就全摆。窗口围着「正在做的那一步」（没有就围着第一项没做完的）。
 */
export function planWindow(plan: TurnPlan, max = 6): PlanWindow {
  if (plan.items.length <= max) return { doneHidden: 0, shown: plan.items, restHidden: 0 }
  const current = Math.max(0, plan.items.findIndex(item => item.status !== 'completed'))
  // 当前这一步前面留 1 项（刚做完的那项），后面把剩下的名额用掉
  const start = Math.max(0, Math.min(current - 1, plan.items.length - max))
  const shown = plan.items.slice(start, start + max)
  return {
    doneHidden: plan.items.slice(0, start).filter(item => item.status === 'completed').length,
    shown,
    restHidden: plan.items.length - start - shown.length
  }
}

export interface StepDigest {
  /** 一共做了几步（工具调用；思考、交代的话、计划更新不算） */
  steps: number
  /** 翻文件 / 目录（读、列、找、查）的次数 */
  lookups: number
  /** 搜网页 / 读网页的次数 */
  searches: number
  commands: number
  commandsFailed: number
  /** 写过、改过的文件有几个（按路径去重） */
  filesChanged: number
  /** 交给帮手 / 成员的次数 */
  handoffs: number
}

/** 一段过程「做了些什么」的统计：给收起来的那一截一个有内容的说法，而不是只有一个步数。 */
export function digestSteps(messages: ChatMessage[]): StepDigest {
  const digest: StepDigest = { steps: 0, lookups: 0, searches: 0, commands: 0, commandsFailed: 0, filesChanged: 0, handoffs: 0 }
  const changed = new Set<string>()
  for (const message of messages) {
    if (getMessageKind(message) !== 'tool' || isPlanUpdate(message)) continue
    digest.steps += 1
    const explore = exploreKind(message)
    if (explore === 'file') digest.lookups += 1
    else if (explore === 'search') digest.searches += 1
    else if (isCommandStep(message)) {
      digest.commands += 1
      if (commandFailed(message)) digest.commandsFailed += 1
    } else if (message.toolName === 'subagent') digest.handoffs += 1
    const path = fileEditPath(message)
    if (path && !message.toolIsError) changed.add(path)
  }
  digest.filesChanged = changed.size
  return digest
}

/** 一个渲染项里装着的消息（聚合行是好几条） */
export function messagesOfItem(item: ProcessRenderItem): ChatMessage[] {
  return item.kind === 'single' ? [item.m] : item.items
}

export interface RecentSplit {
  /** 收起来的前面那一截（按原顺序） */
  earlier: ProcessRenderItem[]
  /** 摆出来的最近几行 */
  recent: ProcessRenderItem[]
}

/**
 * 执行中只摆最近 keep 行，前面的收起来。行数不够 keep + 1 时不收——
 * 「前面 1 步」换来的是多一行、少一行，没省下什么，还多了一次点击。
 */
export function splitRecent(items: ProcessRenderItem[], keep = 4): RecentSplit {
  if (items.length <= keep + 1) return { earlier: [], recent: items }
  return { earlier: items.slice(0, items.length - keep), recent: items.slice(-keep) }
}
