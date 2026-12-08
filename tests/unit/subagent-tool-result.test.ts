/**
 * subagent 工具交回给主 agent 的那段文字：子 agent 中途停下（撞轮数上限、模型服务断了）时，
 * 以前只回它最后半句话，原因只进 details——主 agent 看不到，就把"接下来我写第二部分…"当成完整回报收了。
 * 现在停下的事实与原因写在最前面；正常做完的照旧原样回。跨轮回放读 details.subagent.finalText，那里也要带上。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'openpipal-subagent-result-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
afterAll(() => rmSync(HOME, { recursive: true, force: true }))

const state = vi.hoisted(() => ({ result: null as any, scope: null as any, runs: [] as any[] }))
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => HOME } }))
vi.mock('../../src/main/mcp-manager', () => ({ listMcpSkillDirs: () => [], getMcpToolIndex: () => '', hasVisibleMcpServer: () => false }))
vi.mock('../../src/main/conversation-service', () => ({ peekConversation: () => null, listConversationsCached: () => [], updateConversationConfig: async () => true }))
vi.mock('../../src/main/subagent-runner', () => ({ runChildAgent: async (options: unknown) => { state.runs.push(options); return state.result } }))
vi.mock('../../src/main/subagent-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/subagent-manager')>()),
  listSubagentProfiles: () => [{ name: 'explorer' }, { name: 'verifier' }],
  describeAvailableProfiles: () => '- explorer'
}))
vi.mock('../../src/main/team-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/team-store')>()),
  resolveTeamScope: () => state.scope
}))

const tools = await import('../../src/main/openpipal-product-tools')
const { formatSubagentMaxTurnsNotice } = await import('../../src/shared/runtime-notice')

const childResult = (over: Record<string, unknown>) => ({
  messages: [], finalText: '', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 3 },
  modelId: 'm', profileName: 'explorer', stopReason: 'stop', errorMessage: undefined, ...over
})
type ToolOut = { content: Array<{ text: string }>; details: { subagent: { finalText: string; errorMessage?: string; status: string } }; isError?: boolean }

async function callSubagent(params: Record<string, unknown>, team = false): Promise<ToolOut> {
  const built = tools.buildOpenPipalProductTools('scheduler', async () => null, {
    systemPrompt: '', conversationId: 'conv-1', ...(team ? { teamId: 'team-1', channel: '批改', workingDir: '/teams/team-1/shared/做海报-ab12' } : {})
  } as never)
  const subagent = built.find(t => t.name === 'subagent')!
  return await subagent.execute('call', params as never, undefined as never, undefined as never) as unknown as ToolOut
}

describe('独立验收一轮最多几次', () => {
  const teamTool = (handoffBudget: number | 'off') => {
    state.scope = { teamId: 'team-1', name: '教研组', handoffBudget }
    state.result = childResult({ finalText: '全部通过' })
    state.runs.length = 0
    const subagent = tools.buildOpenPipalProductTools('scheduler', async () => null, { systemPrompt: '', conversationId: 'conv-cap', teamId: 'team-1' } as never).find(t => t.name === 'subagent')!
    return async (profile: string) => await subagent.execute('call', { profile, task: '验' } as never, undefined as never, undefined as never) as unknown as ToolOut
  }

  it('第 4 次不再跑，告诉它如实收尾；别的档位不受影响', async () => {
    const call = teamTool(16)
    for (let i = 1; i <= tools.VERIFIER_MAX_PER_TURN; i++) expect((await call('verifier')).isError).toBe(false)
    const refused = await call('verifier')
    expect(refused.isError).toBe(true)
    expect(refused.content[0].text).toContain('到上限了。现在收尾')
    expect(state.runs).toHaveLength(tools.VERIFIER_MAX_PER_TURN)
    expect((await call('explorer')).isError).toBe(false)
  })

  it('handoff-budget: off 连这道上限一起关', async () => {
    const call = teamTool('off')
    for (let i = 0; i <= tools.VERIFIER_MAX_PER_TURN; i++) expect((await call('verifier')).isError).toBe(false)
  })
})

describe('subagent 交回的文字', () => {
  beforeEach(() => {
    state.scope = { teamId: 'team-1', name: '教研组', handoffBudget: 6 }
  })

  it('子 agent 撞到轮数上限：先说没做完、为什么，再给它停下前那半句', async () => {
    state.result = childResult({ finalText: '接下来我写第二部分…', errorMessage: formatSubagentMaxTurnsNotice(60), stopReason: 'aborted' })
    const out = await callSubagent({ profile: 'explorer', task: '调研' })
    const text = out.content[0].text
    expect(text.startsWith('【子 agent 没做完就停了：用满了 60 轮上限】')).toBe(true)
    expect(text).toContain('只是半截，不是完整回报')
    expect(text.endsWith('接下来我写第二部分…')).toBe(true)
    expect(out.isError).toBe(true)
    // 跨轮回放读的这份也带着说明；原始错误照旧留给卡片
    expect(out.details.subagent.finalText).toBe(text)
    expect(out.details.subagent.errorMessage).toBe(formatSubagentMaxTurnsNotice(60))
    expect(out.details.subagent.status).toBe('error')
  })

  it('项目对话里子 agent 的模型服务断了：原因照原文写出来，这一轮还能请几次跟在最后', async () => {
    state.result = childResult({ finalText: '', errorMessage: 'Connection error.' })
    const out = await callSubagent({ profile: 'explorer', task: '出 3 道题' }, true)
    const text = out.content[0].text
    expect(text.startsWith('【子 agent 没做完就停了：Connection error.】')).toBe(true)
    expect(text).toContain('(子 agent 无输出)')
    expect(text.endsWith('（这一轮还能再请 5 次子 agent）')).toBe(true)
    expect(out.details.subagent.finalText).not.toContain('还能再请')
  })

  it('正常做完：原样回报，不加任何说明；项目对话里请的帮手带着项目的范围（teamId / 频道 / 父级的工作目录）起跑', async () => {
    state.result = childResult({ finalText: '三道题已写进 shared/题目.md' })
    state.runs.length = 0
    const out = await callSubagent({ profile: 'explorer', task: '出 3 道题' }, true)
    expect(state.runs[0]).toMatchObject({ profile: 'explorer', teamId: 'team-1', channel: '批改', conversationId: 'conv-1', workingDir: '/teams/team-1/shared/做海报-ab12' })
    expect(state.runs[0]).not.toHaveProperty('pal')
    expect(out.content[0].text).toBe('三道题已写进 shared/题目.md\n\n（这一轮还能再请 5 次子 agent）')
    expect(out.details.subagent.finalText).toBe('三道题已写进 shared/题目.md')
    expect(out.isError).toBe(false)

    state.result = childResult({ finalText: '找到了 4 处调用' })
    const plain = await callSubagent({ profile: 'explorer', task: '调研' })
    expect(plain.content[0].text).toBe('找到了 4 处调用')
    expect(plain.content[0].text).not.toContain('没做完')
  })

  it('项目对话里和普通对话一样选档位（没有 pal）；一轮请满 handoff-budget 就拒，说清先汇总；off 就不限', async () => {
    state.result = childResult({ finalText: '好了' })
    const build = () => tools.buildOpenPipalProductTools('scheduler', async () => null, { systemPrompt: '', conversationId: 'conv-1', teamId: 'team-1' } as never)
      .find(t => t.name === 'subagent')!
    const subagent = build()
    const schema = subagent.parameters as unknown as { properties: Record<string, unknown>; required?: string[] }
    expect(schema.properties.pal).toBeUndefined()
    expect(schema.required).toContain('profile')
    expect(subagent.description).toContain('explorer')
    expect(subagent.description).toContain('这条对话一轮最多请 6 次子 agent')
    const call = async (tool: typeof subagent): Promise<ToolOut> =>
      await tool.execute('call', { profile: 'explorer', task: 't' } as never, undefined as never, undefined as never) as unknown as ToolOut
    for (let i = 0; i < 6; i++) expect((await call(subagent)).isError).toBe(false)
    const refused = await call(subagent)
    expect(refused.isError).toBe(true)
    expect(refused.content[0].text).toContain('这一轮已经请了 6 次子 agent，到上限了')
    expect(refused.content[0].text).toContain('先把已有结果汇总回复')
    // 下一轮（工具重新装配）重新计数；handoff-budget: off 就不限、也不报次数
    expect((await call(build())).isError).toBe(false)
    state.scope = { ...state.scope, handoffBudget: 'off' }
    const unlimited = build()
    expect(unlimited.description).not.toContain('最多请')
    expect((await call(unlimited)).content[0].text).toBe('好了')
  })
})
