import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * usage-log 在模块加载时就把 getDataRoot() 固化成常量——隔离必须发生在 import 之前。
 * 用 OPENPIPAL_ISOLATED_HOME 指向临时目录（data-root 的 QA 隔离通道）。
 */
const isolated = mkdtempSync(join(tmpdir(), 'openpipal-usage-today-'))
process.env.OPENPIPAL_ISOLATED_HOME = isolated

const { appendUsageRecord, readTodayUsageByModel, readUsageByConversation } = await import('../../src/main/usage-log')

function todayIso(): string {
  return new Date().toISOString()
}
function yesterdayIso(): string {
  return new Date(Date.now() - 26 * 3600 * 1000).toISOString()
}

describe('readTodayUsageByModel（用量卡"今日"分区）', () => {
  const logDir = join(isolated, '.openpipal')
  const logPath = join(logDir, 'usage.jsonl')
  beforeEach(() => {
    mkdirSync(logDir, { recursive: true })
  })
  afterEach(() => {
    rmSync(isolated, { recursive: true, force: true })
  })

  it('只聚合今日 call 记录，按模型累计 prompt/output/cacheRead/calls/cost', async () => {
    const today = todayIso()
    // 行序必须与真实日志一致（appendUsageRecord 严格追加，ts 单调递增）：
    // 读侧倒着扫、遇到第一条昨日记录即停，乱序的夹层 fixture 测不出真实行为。
    writeFileSync(logPath, [
      // 昨日与 turn/runtime_turn 记录不进聚合
      JSON.stringify({ ts: yesterdayIso(), kind: 'call', model: 'glm-5.3', prompt: 9999, output: 0, cacheRead: 0, cacheWrite: 0 }),
      // 缺 ts 的旧行跳过
      JSON.stringify({ kind: 'call', model: 'glm-5.3', prompt: 7777, output: 0, cacheRead: 0, cacheWrite: 0 }),
      JSON.stringify({ ts: today, kind: 'call', model: 'glm-5.3', prompt: 1000, output: 100, cacheRead: 800, cacheWrite: 200, cost: 0.01 }),
      JSON.stringify({ ts: today, kind: 'call', model: 'glm-5.3', prompt: 3000, output: 200, cacheRead: 2800, cacheWrite: 200, cost: 0.02 }),
      JSON.stringify({ ts: today, kind: 'call', model: 'ds-flash', prompt: 500, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0 }),
      JSON.stringify({ ts: today, kind: 'turn', model: 'glm-5.3', calls: 2, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, hit: 0 }),
      ''
    ].join('\n'))
    // 让下一次 append 的字节水位重新 stat（文件被测试改写过）
    const rows = await readTodayUsageByModel()
    expect(rows).toHaveLength(2)
    // 按 prompt 降序
    expect(rows[0].model).toBe('glm-5.3')
    expect(rows[0]).toMatchObject({ prompt: 4000, output: 300, cacheRead: 3600, calls: 2, cost: 0.03 })
    expect(rows[1]).toMatchObject({ model: 'ds-flash', prompt: 500, calls: 1, cost: 0 })
  })

  it('appendUsageRecord 写出的行可被聚合（cost 透传、ts 由落盘层统一补）', async () => {
    appendUsageRecord({
      kind: 'call', conv: 'abcdefgh', model: 'qwen3.7-plus', seq: 1,
      input: 10, cacheRead: 20, cacheWrite: 30, output: 40, prompt: 60, hit: 33,
      trailTok: 0, trailMsgs: 0, histMsgs: 1, compacted: false,
      cost: 0.005
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    const rows = await readTodayUsageByModel()
    const row = rows.find(r => r.model === 'qwen3.7-plus')
    expect(row).toMatchObject({ prompt: 60, output: 40, cacheRead: 20, calls: 1, cost: 0.005 })
  })

  it('日志缺失时按空处理（卡片少一栏不报错）', async () => {
    rmSync(logPath, { force: true })
    const rows = await readTodayUsageByModel()
    expect(rows).toEqual([])
  })

  it('按对话汇总：负责人、成员、判定器的调用都算在这条任务名下；别的对话和非 call 行不算', async () => {
    const taskA = 'aaaaaaaa-1111-4111-8111-111111111111'
    const taskB = 'bbbbbbbb-2222-4222-8222-222222222222'
    const ts = todayIso()
    writeFileSync(logPath, [
      JSON.stringify({ ts, kind: 'call', conv: 'aaaaaaaa', model: 'm', prompt: 1000, output: 200, cost: 0.10 }),
      JSON.stringify({ ts, kind: 'call', conv: 'aaaaaaaa', model: 'm', prompt: 500, output: 50, cost: 0.05, actor: '验收员' }),
      JSON.stringify({ ts, kind: 'call', purpose: 'judge', gate: 'acceptance', conv: 'aaaaaaaa', model: 'm', cost: 0.01 }),
      JSON.stringify({ ts, kind: 'turn', conv: 'aaaaaaaa', model: 'm', calls: 2 }),
      JSON.stringify({ ts, kind: 'call', conv: 'cccccccc', model: 'm', cost: 9 }),
      '不是 JSON 的一行 "conv":"aaaaaaaa"',
      ''
    ].join('\n'))
    // 上一代流水里的也算
    writeFileSync(logPath + '.1', JSON.stringify({ ts: yesterdayIso(), kind: 'call', conv: 'aaaaaaaa', model: 'm', cost: 0.2 }) + '\n')
    const usage = await readUsageByConversation([taskA, taskB])
    expect(usage[taskA].calls).toBe(4)
    expect(usage[taskA].cost).toBeCloseTo(0.36)
    expect(usage[taskA].tokens).toBe(1750)
    expect(usage[taskA].models).toEqual([{ model: 'm', tokens: 1750 }])
    expect(usage[taskB]).toEqual({ tokens: 0, cost: 0, calls: 0, models: [] })
    expect(await readUsageByConversation([])).toEqual({})
  })

  it('按对话再按模型分：多的在前；内置服务商的模型并成一行「内置模型」，真名不出去', async () => {
    const task = 'dddddddd-1111-4111-8111-111111111111'
    const ts = todayIso()
    writeFileSync(logPath, [
      JSON.stringify({ ts, kind: 'call', conv: 'dddddddd', model: 'secret-builtin-a', prompt: 300, output: 100 }),
      JSON.stringify({ ts, kind: 'call', conv: 'dddddddd', model: 'my-own-model', prompt: 900, output: 100 }),
      JSON.stringify({ ts, kind: 'call', conv: 'dddddddd', model: 'secret-builtin-b', prompt: 150, output: 50, actor: '验收员' }),
      JSON.stringify({ ts, kind: 'call', purpose: 'judge', conv: 'dddddddd', model: 'my-own-model', cost: 0.01 }),
      ''
    ].join('\n'))
    const builtin = new Set(['secret-builtin-a', 'secret-builtin-b'])
    const usage = await readUsageByConversation([task], builtin)
    expect(usage[task].tokens).toBe(1600)
    expect(usage[task].models).toEqual([
      { model: 'my-own-model', tokens: 1000 },
      { model: '内置模型', tokens: 600, builtin: true }
    ])
    expect(JSON.stringify(usage)).not.toContain('secret-builtin')
    // 不给名单（没有内置服务商）：照真名分
    expect((await readUsageByConversation([task]))[task].models.map(item => item.model)).toEqual(['my-own-model', 'secret-builtin-a', 'secret-builtin-b'])
  })

  it('今日用量：内置服务商的模型同样并成「内置模型」一行、带 builtin 位', async () => {
    const ts = todayIso()
    writeFileSync(logPath, [
      JSON.stringify({ ts, kind: 'call', model: 'secret-builtin-a', prompt: 1000, output: 10, cacheRead: 0, cost: 0.01 }),
      JSON.stringify({ ts, kind: 'call', model: 'secret-builtin-b', prompt: 500, output: 10, cacheRead: 100, cost: 0.02 }),
      JSON.stringify({ ts, kind: 'call', model: 'my-own-model', prompt: 200, output: 10, cacheRead: 0 }),
      ''
    ].join('\n'))
    const rows = await readTodayUsageByModel(new Set(['secret-builtin-a', 'secret-builtin-b']))
    expect(rows).toEqual([
      { model: '内置模型', builtin: true, prompt: 1500, output: 20, cacheRead: 100, calls: 2, cost: 0.03 },
      { model: 'my-own-model', prompt: 200, output: 10, cacheRead: 0, calls: 1, cost: 0 }
    ])
  })
})
