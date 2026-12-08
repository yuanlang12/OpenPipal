/**
 * 目标（/goal）那一行摆不摆、处在哪一步（chat/goal.ts）。
 */
import { describe, expect, it } from 'vitest'
import { goalPhase, isCheckingGoal, isGoalShown, parseGoal, type ConversationGoalView } from '../../src/renderer/src/chat/goal'
import type { ChatMessage } from '../../src/renderer/src/types'

const goal = (extra: Partial<ConversationGoalView> = {}): ConversationGoalView => ({
  text: '三份材料都做完', maxTurns: 8, turnsUsed: 0, status: 'active', createdAt: 1000, ...extra
})
const user = (timestamp: number): ChatMessage => ({ id: `u${timestamp}`, role: 'user', content: '…', timestamp } as ChatMessage)
const ai = (timestamp: number): ChatMessage => ({ id: `a${timestamp}`, role: 'assistant', content: '…', timestamp } as ChatMessage)

describe('目标处在哪一步', () => {
  it('定了还没检查出没达成 → set；检查没过接着做 → continuing', () => {
    expect(goalPhase(goal())).toBe('set')
    expect(goalPhase(goal({ turnsUsed: 2, lastCheck: { ok: false, reason: '还差网页版', timestamp: 2000 } }))).toBe('continuing')
  })

  it('达成 → reached；到上限 → stopped', () => {
    expect(goalPhase(goal({ status: 'done', lastCheck: { ok: true, reason: '都在', timestamp: 2000 } }))).toBe('reached')
    expect(goalPhase(goal({ status: 'exceeded', turnsUsed: 3 }))).toBe('stopped')
  })

  it('检查这一步自己出了问题而停下：不是达成', () => {
    expect(goalPhase(goal({ status: 'done', lastCheck: { ok: true, reason: 'checker error: 503', fallback: true, timestamp: 2000 } }))).toBe('unchecked')
  })
})

describe('那一行摆不摆', () => {
  it('没有目标不摆；还在追的一直摆着，不管后面说了多少句', () => {
    expect(isGoalShown(null, [])).toBe(false)
    expect(isGoalShown(undefined, [user(5000)])).toBe(false)
    expect(isGoalShown(goal(), [user(500), ai(600), user(5000)])).toBe(true)
  })

  it('追完的摆到主人发下一句话为止', () => {
    const done = goal({ status: 'done', endedAt: 3000, lastCheck: { ok: true, reason: '都在', timestamp: 2900 } })
    expect(isGoalShown(done, [user(1500), ai(2800)])).toBe(true)
    expect(isGoalShown(done, [user(1500), ai(2800), user(3500)])).toBe(false)
    expect(isGoalShown(done, [user(1500), ai(2800), user(3500), ai(3600)])).toBe(false)
  })

  it('到上限停下来之前没有新的检查：认 endedAt，不认上一次检查的时间', () => {
    // 上一次检查在 2000；之后接着做的那一轮里主人插了一句（2500）；3000 到上限停下
    const stopped = goal({ status: 'exceeded', turnsUsed: 3, endedAt: 3000, lastCheck: { ok: false, reason: '还差', timestamp: 2000 } })
    expect(isGoalShown(stopped, [user(1500), user(2500), ai(2900)])).toBe(true)
  })

  it('旧记录没有 endedAt：退回上一次检查的时间，再退回定目标的时间', () => {
    const old = goal({ status: 'done', lastCheck: { ok: true, reason: '都在', timestamp: 2000 } })
    expect(isGoalShown(old, [user(1500)])).toBe(true)
    expect(isGoalShown(old, [user(2500)])).toBe(false)
    expect(isGoalShown(goal({ status: 'exceeded' }), [user(500)])).toBe(true)
    expect(isGoalShown(goal({ status: 'exceeded' }), [user(1500)])).toBe(false)
  })
})

describe('此刻是不是正在检查目标', () => {
  it('还在追、AI 刚说完一段、这段话之后还没出过结论 → 在检查', () => {
    expect(isCheckingGoal(goal(), ai(2000))).toBe(true)
    expect(isCheckingGoal(goal({ turnsUsed: 1, lastCheck: { ok: false, reason: '还差', timestamp: 1500 } }), ai(2000))).toBe(true)
  })

  it('结论出来了（接着做的第一句还没到）→ 不算在检查', () => {
    expect(isCheckingGoal(goal({ turnsUsed: 1, lastCheck: { ok: false, reason: '还差', timestamp: 2500 } }), ai(2000))).toBe(false)
  })

  it('没有目标 / 已经不追了 / 最后一条不是 AI 说的话 → 不算', () => {
    expect(isCheckingGoal(undefined, ai(2000))).toBe(false)
    expect(isCheckingGoal(goal({ status: 'done' }), ai(2000))).toBe(false)
    expect(isCheckingGoal(goal(), user(2000))).toBe(false)
    expect(isCheckingGoal(goal(), { ...ai(2000), toolName: 'write' } as ChatMessage)).toBe(false)
    expect(isCheckingGoal(goal(), undefined)).toBe(false)
  })
})

describe('主进程推来的目标', () => {
  it('JSON 字符串 → 目标；不是目标的形状 → null', () => {
    expect(parseGoal(JSON.stringify(goal()))?.text).toBe('三份材料都做完')
    expect(parseGoal('')).toBeNull()
    expect(parseGoal('{"todos":[]}')).toBeNull()
    expect(parseGoal('not json')).toBeNull()
  })
})
