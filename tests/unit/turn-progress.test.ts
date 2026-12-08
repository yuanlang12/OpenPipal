/**
 * 一轮里「做到哪了」的现算规则（chat/turnProgress.ts）。
 *
 * 所有者 2026-11-18：「AI 越来越擅长做长程任务，给用户看的更不应该是全面的细节」。
 * 这里钉住的是「执行中摆出来的东西不随任务变长而变多」这件事的三个零件：
 *   计划（AI 自己列的那几步）、最近几步 + 前面的收成一句统计、太长的计划只摆一个窗口。
 */
import { describe, expect, it } from 'vitest'
import { currentTurnPlan, digestSteps, isPlanUpdate, latestPlan, messagesOfItem, planFocus, planItemsOf, planWindow, splitRecent } from '../../src/renderer/src/chat/turnProgress'
import { buildProcessRenderItems } from '../../src/renderer/src/chat/processRender'
import type { ChatMessage } from '../../src/renderer/src/types'

let seq = 0
const tool = (toolName: string, extra: Partial<ChatMessage> = {}): ChatMessage => {
  seq += 1
  return { id: `t${seq}`, role: 'tool', messageKind: 'tool', toolName, content: `${toolName} ok`, timestamp: seq * 100, ...extra } as ChatMessage
}
const say = (content: string): ChatMessage => {
  seq += 1
  return { id: `a${seq}`, role: 'assistant', messageKind: 'assistant', content, timestamp: seq * 100 } as ChatMessage
}
const todos = (statuses: string[], extra: Partial<ChatMessage> = {}): ChatMessage => tool('update_todos', {
  toolArgs: JSON.stringify({ todos: statuses.map((status, index) => ({ content: `第 ${index + 1} 件事`, status })) }),
  content: '任务清单已更新',
  ...extra
})

describe('计划：AI 自己列的那几步', () => {
  it('最后一次更新说了算（工具每次发的是完整清单）', () => {
    const plan = latestPlan([todos(['in_progress', 'pending', 'pending']), tool('read'), todos(['completed', 'in_progress', 'pending'])])
    expect(plan).toMatchObject({ done: 1, total: 3, complete: false })
    expect(plan?.items.map(item => item.status)).toEqual(['completed', 'in_progress', 'pending'])
  })

  it('这一轮没列过计划 → 没有计划这一块', () => {
    expect(latestPlan([tool('read'), tool('bash')])).toBeNull()
  })

  it('全部做完才算完成；清空的计划不算完成', () => {
    expect(latestPlan([todos(['completed', 'completed'])])?.complete).toBe(true)
    expect(latestPlan([todos([], { content: '任务清单已清空。' })])).toMatchObject({ total: 0, complete: false })
  })

  it('旧记录没存参数时，从结果文字里的 ☑ ◐ ☐ 读出来；参数存在模型那一份里也认', () => {
    const fromText = tool('update_todos', { content: '任务清单已更新（1/3 完成）：\n☑ 读数据\n◐ 写报告\n☐ 做网页' })
    expect(planItemsOf(fromText)).toEqual([
      { content: '读数据', status: 'completed' }, { content: '写报告', status: 'in_progress' }, { content: '做网页', status: 'pending' }
    ])
    const fromModelArgs = tool('update_todos', { content: '', modelToolArgs: JSON.stringify({ todos: [{ content: '读数据', status: 'completed' }] }) })
    expect(planItemsOf(fromModelArgs)).toEqual([{ content: '读数据', status: 'completed' }])
  })

  it('结果还没回来（工具在跑）时不知道计划是什么：沿用上一次的，不当成清空', () => {
    const running = tool('update_todos', { content: '' })
    expect(planItemsOf(running)).toBeNull()
    expect(latestPlan([todos(['in_progress', 'pending']), running])).toMatchObject({ total: 2 })
  })

  it('不认识的状态按没开始算，空的一项丢掉；别的工具不是计划更新', () => {
    const odd = tool('update_todos', { toolArgs: JSON.stringify({ todos: [{ content: 'A', status: 'weird' }, { content: '  ', status: 'pending' }] }) })
    expect(planItemsOf(odd)).toEqual([{ content: 'A', status: 'pending' }])
    expect(isPlanUpdate(tool('read'))).toBe(false)
    expect(planItemsOf(tool('read'))).toBeNull()
  })
})

describe('计划太长：只摆正在做的那一步前后几项', () => {
  const plan = (statuses: string[]) => latestPlan([todos(statuses)])!

  it('不超过 6 项就全摆', () => {
    expect(planWindow(plan(['completed', 'in_progress', 'pending']))).toMatchObject({ doneHidden: 0, restHidden: 0 })
  })

  it('12 项做到第 6 项：前面留刚做完的一项，其余做完的收成一个数，后面没摆下的也收成一个数', () => {
    const statuses = [...Array(5).fill('completed'), 'in_progress', ...Array(6).fill('pending')]
    const window = planWindow(plan(statuses))
    expect(window.shown).toHaveLength(6)
    expect(window.shown[0]).toMatchObject({ content: '第 5 件事', status: 'completed' })
    expect(window.shown[1]).toMatchObject({ content: '第 6 件事', status: 'in_progress' })
    expect(window.doneHidden).toBe(4)
    expect(window.restHidden).toBe(2)
    expect(window.doneHidden + window.shown.length + window.restHidden).toBe(12)
  })

  it('快做完时窗口贴着末尾，不会露出一截空的', () => {
    const statuses = [...Array(10).fill('completed'), 'in_progress', 'pending']
    const window = planWindow(plan(statuses))
    expect(window.shown).toHaveLength(6)
    expect(window.restHidden).toBe(0)
    expect(window.doneHidden).toBe(6)
  })
})

describe('一截过程「做了些什么」', () => {
  it('按种类数：翻文件、搜网页、跑命令（含没成功的）、写改的文件（按路径去重）、交给帮手', () => {
    const digest = digestSteps([
      tool('read', { toolArgs: JSON.stringify({ path: 'a.md' }) }), tool('ls'), tool('grep'), tool('find'),
      tool('web_search'),
      tool('bash'), tool('bash', { content: 'boom\n[exit code: 2]' }),
      tool('write', { toolArgs: JSON.stringify({ path: 'out/报告.md' }) }),
      tool('edit', { toolArgs: JSON.stringify({ path: 'out/报告.md' }) }),
      tool('edit', { toolArgs: JSON.stringify({ path: 'out/网页.html' }) }),
      tool('subagent'),
      tool('generate_document')
    ])
    expect(digest).toEqual({ steps: 12, lookups: 4, searches: 1, commands: 2, commandsFailed: 1, filesChanged: 2, handoffs: 1 })
  })

  it('思考、交代的话、更新计划都不算一步', () => {
    const thinking = { id: 'th', role: 'assistant', messageKind: 'thinking', content: '', thinkingContent: '想一想', timestamp: 1 } as ChatMessage
    expect(digestSteps([thinking, say('先看看目录'), todos(['in_progress']), tool('ls')]).steps).toBe(1)
  })

  it('写失败的那次不算改了文件', () => {
    expect(digestSteps([tool('write', { toolArgs: JSON.stringify({ path: 'x.md' }), toolIsError: true })]).filesChanged).toBe(0)
  })
})

describe('执行中只摆最近几行', () => {
  const rows = (count: number) => buildProcessRenderItems(Array.from({ length: count }, (_, i) => say(`第 ${i + 1} 句`)))

  it('行数不随步数变多：做了 5 行和做了 200 行，摆出来的都是最近 4 行', () => {
    for (const count of [6, 40, 200]) {
      const { earlier, recent } = splitRecent(rows(count), 4)
      expect(recent).toHaveLength(4)
      expect(earlier).toHaveLength(count - 4)
      expect(messagesOfItem(recent[3])[0].content).toBe(`第 ${count} 句`)
    }
  })

  it('只多出一行时不收：「前面 1 步」换不来什么，还多一次点击', () => {
    expect(splitRecent(rows(5), 4)).toMatchObject({ earlier: [], recent: { length: 5 } })
    expect(splitRecent(rows(3), 4).earlier).toHaveLength(0)
  })

  it('聚合行按一行算，里面装着的几步都算进「前面 N 步」的统计', () => {
    const items = buildProcessRenderItems([
      tool('read'), tool('ls'), tool('grep'),           // 一行：探索
      tool('bash'), tool('bash'),                        // 一行：命令
      say('写报告'), say('做网页'), say('导出'), say('复查'), say('收尾')
    ])
    const { earlier, recent } = splitRecent(items, 4)
    expect(recent).toHaveLength(4)
    expect(digestSteps(earlier.flatMap(messagesOfItem))).toMatchObject({ steps: 5, lookups: 3, commands: 2 })
  })
})

describe('输入框上方的计划条：正在跑的这一轮', () => {
  const user = (content: string): ChatMessage => ({ id: `u${content}`, role: 'user', content, timestamp: 1 }) as ChatMessage

  it('只认最后一条用户消息之后的计划：上一轮的计划不会挂到新一轮上', () => {
    const lastTurnOnly = [user('一'), todos(['completed', 'completed']), say('好了'), user('二'), tool('read')]
    expect(currentTurnPlan(lastTurnOnly)).toBeNull()
    const plan = currentTurnPlan([...lastTurnOnly, todos(['completed', 'in_progress', 'pending'])])
    expect(plan).toMatchObject({ done: 1, total: 3 })
  })

  it('一行里写「正在做的那一项」：标着进行中的；没有就第一项没做完的；全做完 → null', () => {
    expect(planFocus(latestPlan([todos(['completed', 'in_progress', 'pending'])])!)?.content).toBe('第 2 件事')
    expect(planFocus(latestPlan([todos(['completed', 'pending', 'pending'])])!)?.content).toBe('第 2 件事')
    expect(planFocus(latestPlan([todos(['completed', 'completed'])])!)).toBeNull()
  })
})
