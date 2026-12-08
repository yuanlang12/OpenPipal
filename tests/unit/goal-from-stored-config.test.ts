/**
 * 这一轮追不追目标，以盘上的会话为准（agent-overrides.resolveAgentOverrides）。
 *
 * 目标只由主进程写（/goal 定、每次检查后记进度）。桌面端随消息带来的是界面手里那份配置，里面没有它的最新值：
 * 2026-11-21 真机实测，/goal 之后发消息，目标检查一次都没发生（界面那份配置里根本没有目标）；
 * 反过来，追完的目标在界面那份里还是「没追完」，下一句又会从头追一遍。
 * HOME 劫持模式同 model-pin-at-first-run.test.ts。
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-goal-stored-'))
process.env.HOME = TMP
process.env.OPENPIPAL_ISOLATED_HOME = TMP
const DATA_DIR = '.openpipal'
fs.mkdirSync(path.join(TMP, DATA_DIR), { recursive: true })
fs.writeFileSync(path.join(TMP, DATA_DIR, 'config.json'), JSON.stringify({ activePresetId: 'preset_a', modelPresets: [{ id: 'preset_a', name: 'A' }] }))

const service = await import('../../src/main/conversation-service')
const { setConversationGoal, clearConversationGoal, buildConversationGoal } = await import('../../src/main/conversation-goal')
const { resolveAgentOverrides } = await import('../../src/main/agent-overrides')

describe('这一轮追不追目标', () => {
  it('刚定的目标：界面那份配置里还没有，照样追', async () => {
    const conv = await service.createConversation('general', '定目标')
    await setConversationGoal(conv.id, '三份材料都做完')
    const overrides = resolveAgentOverrides({ conversationId: conv.id, conversationConfig: {} })
    expect(overrides?.goal?.text).toBe('三份材料都做完')
    expect(overrides?.goal?.status).toBe('active')
    // 界面一份配置都没带（别的入口）也一样
    expect(resolveAgentOverrides({ conversationId: conv.id })?.goal?.text).toBe('三份材料都做完')
  })

  it('追完的目标：界面那份还写着没追完，不再追一遍', async () => {
    const conv = await service.createConversation('general', '追完了')
    const stale = buildConversationGoal('三份材料都做完')
    await service.mutateConversationConfig(conv.id, config => ({ ...config, goal: { ...stale, status: 'done', turnsUsed: 2 } }))
    const overrides = resolveAgentOverrides({ conversationId: conv.id, conversationConfig: { goal: stale } })
    expect(overrides?.goal?.status).toBe('done')
    expect(overrides?.goal?.turnsUsed).toBe(2)
  })

  it('清掉的目标：界面那份还留着，也不追', async () => {
    const conv = await service.createConversation('general', '清掉了')
    await setConversationGoal(conv.id, '三份材料都做完')
    await clearConversationGoal(conv.id)
    const overrides = resolveAgentOverrides({ conversationId: conv.id, conversationConfig: { goal: buildConversationGoal('三份材料都做完') } })
    expect(overrides?.goal).toBeUndefined()
  })

  it('上限改成 3 之前定下的目标（盘上写着 8）：按现在的上限追；本来就更小的不动', async () => {
    const conv = await service.createConversation('general', '旧目标')
    await service.mutateConversationConfig(conv.id, config => ({ ...config, goal: { ...buildConversationGoal('三份材料都做完'), maxTurns: 8 } }))
    expect(resolveAgentOverrides({ conversationId: conv.id })?.goal?.maxTurns).toBe(3)
    await service.mutateConversationConfig(conv.id, config => ({ ...config, goal: { ...buildConversationGoal('三份材料都做完'), maxTurns: 2 } }))
    expect(resolveAgentOverrides({ conversationId: conv.id })?.goal?.maxTurns).toBe(2)
  })

  it('盘上还没有这条会话（没有会话记录的入口）：用随消息带来的那份', () => {
    const passed = buildConversationGoal('只在这一轮里的目标')
    expect(resolveAgentOverrides({ conversationId: 'not-on-disk-yet', conversationConfig: { goal: passed } })?.goal?.text).toBe('只在这一轮里的目标')
  })
})
