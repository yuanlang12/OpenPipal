/**
 * 项目交付卡关在 pi-core runtime 里的那一段：判定器看到什么、每次判定记不记账、打回几次就停；
 * 哪种对话过这道检查（老话题、任务、主对话；老记录里的 light: true 不再是逃生口）。
 * 真跑 runtime 循环（faux 模型 + 真 team-store / team-acceptance / team-threads），不花钱；搭法照 pi-core-runtime-lifecycle.test.ts。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'openpipal-team-acceptance-runtime-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME

const state = vi.hoisted(() => ({
  model: undefined as any,
  models: undefined as any,
  usageRecords: [] as any[],
  tools: [] as any[],
  /** 不给就走真的 checkGoal（真的 compactTranscript + runtime 自己的判定器调用） */
  checkGoal: undefined as undefined | ((options: any) => Promise<any>),
  checkGoalCalls: 0,
  topicStartedAt: 0,
  /** 这一轮跑的那条对话的 config（主对话 / 任务）；不给就是人直接开的老话题 */
  config: undefined as any,
  /** 项目里的对话（主对话据此找各任务的文件夹） */
  conversations: [] as any[],
  /** 运行时每轮交给 team-threads 记主人原话的那一下 */
  ownerWords: [] as Array<{ id: string; history: Array<{ content: string }> }>
}))

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => HOME } }))
vi.mock('../../src/main/mcp-manager', () => ({ listMcpSkillDirs: () => [], getMcpToolIndex: () => '', hasVisibleMcpServer: () => false }))
vi.mock('../../src/main/conversation-service', () => ({
  peekConversation: () => ({ createdAt: state.topicStartedAt, teamId: 'any', config: state.config }),
  listConversationsCached: () => state.conversations,
  updateConversationConfig: async () => true
}))
vi.mock('../../src/main/agent-overrides', () => ({ resolveExecutionRoleName: () => 'general' }))
vi.mock('../../src/main/config-manager', () => ({
  adaptModelRequestPayload: (payload: unknown) => payload,
  buildModelFromConfig: () => state.model,
  getWorkingDir: () => '/tmp',
  resolveAuxThinkingLevel: () => 'off',
  resolveThinkingOffLevel: () => 'off',
  resolveConversationModelConfig: () => ({
    source: 'global',
    config: { provider: 'faux', baseUrl: 'http://localhost:0', apiKey: 'test', model: 'faux-1', supportsThinking: false }
  }),
  supportsEffortDial: () => false,
  withSessionStreamOptions: (stream: unknown) => stream
}))
vi.mock('../../src/main/agent-runtime/pi-core-models', () => ({ createOpenPipalPiCoreModels: () => state.models }))
vi.mock('../../src/main/agent-runtime/pi-core-tool-bridge', () => ({
  buildPiCoreAgentTools: () => ({ tools: state.tools, toolContext: {}, askUserResolver: {}, dispose: async () => {} })
}))
vi.mock('../../src/main/goal-checker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/goal-checker')>()
  return {
    ...actual,
    checkGoal: (options: any) => {
      state.checkGoalCalls += 1
      return state.checkGoal ? state.checkGoal(options) : actual.checkGoal(options)
    }
  }
})
vi.mock('../../src/main/agent-runtime/openpipal-prompt-core', () => ({
  buildOpenPipalRuntimeContext: () => '',
  prepareOpenPipalSystemPrompt: (_source: unknown, overrides?: { roleName?: string }) => ({ skillContext: { roleName: overrides?.roleName }, render: () => 'system' }),
  resolveOpenPipalWorkingDirectory: () => ({ workingDir: '/tmp', disabledTools: [] })
}))
vi.mock('../../src/main/agent-runtime/pi-core-skills', () => ({ loadPiCoreSkillCatalog: async () => ({ skills: [], promptSection: '' }) }))
vi.mock('../../src/main/history-compactor', () => ({
  compactHistoryForModel: async (history: unknown[]) => history,
  getContextBudget: () => ({ contextWindow: 128_000, budget: 100_000 }),
  recordMeasuredPromptTokens: () => {}
}))
vi.mock('../../src/main/usage-log', () => ({ appendUsageRecord: (record: unknown) => state.usageRecords.push(record) }))
vi.mock('../../src/main/prompt-cache-fifo', () => ({ resolveCacheRetentionForModel: () => undefined }))
vi.mock('../../src/main/team-threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/team-threads')>()
  return {
    ...actual,
    noteOwnerWords: (id: string, history: Array<{ role: string; content: string }>) => {
      state.ownerWords.push({ id, history })
      actual.noteOwnerWords(id, history)
    }
  }
})

const store = await import('../../src/main/team-store')
const { ACCEPTANCE_FILE, ACCEPTANCE_MAX_TURNS } = await import('../../src/main/team-acceptance')
const { createPiCoreAgentRuntime } = await import('../../src/main/agent-runtime/pi-core-runtime')
afterAll(() => rmSync(HOME, { recursive: true, force: true }))

const team = store.foundTeam({ name: '做小游戏的组' })
const shared = store.readTeam(team.id)!.sharedDir

/** 验收员的逐条报告：九条，三千来字（截在 800 字时判定器只看得到前两条） */
const REPORT = Array.from({ length: 9 }, (_, i) =>
  `第 ${i + 1} 条：通过。证据：用 render_artifact 点了开始按钮、按方向键走了十步，截图里角色位置从 (0,0) 变到 (10,0)，计分板从 0 变到 ${i + 3}。${'细节记录'.repeat(70)}`
).join('\n')

/** 交接给成员：成员往共享文件夹写了成品，交回验收报告 */
const handoffTool = {
  name: 'subagent',
  label: 'subagent',
  description: 'subagent',
  parameters: Type.Object({}),
  executionMode: 'sequential',
  async execute() {
    writeFileSync(join(shared, 'index.html'), '<title>小游戏</title>')
    return { content: [{ type: 'text', text: REPORT }], details: {} }
  }
}

async function runTeamTurn(said = '做一个能玩的小游戏', teamId = team.id): Promise<any[]> {
  const events: any[] = []
  for await (const event of createPiCoreAgentRuntime().agentChat(
    [{ role: 'user', content: said }],
    undefined,
    'desktop',
    { systemPrompt: 'system', conversationId: 'conv-team-acceptance', teamId }
  )) events.push(event)
  return events
}

describe('团队交付卡关：runtime 里的判定与续跑', () => {
  let faux: ReturnType<typeof fauxProvider>

  beforeEach(() => {
    faux = fauxProvider()
    const models = createModels()
    models.setProvider(faux.provider)
    state.model = faux.getModel()
    state.models = models
    state.usageRecords = []
    state.tools = [handoffTool]
    state.checkGoal = undefined
    state.checkGoalCalls = 0
    state.topicStartedAt = Date.now() - 60_000
    state.config = undefined
    state.conversations = []
    writeFileSync(join(shared, ACCEPTANCE_FILE), Array.from({ length: 9 }, (_, i) => `${i + 1}. 第 ${i + 1} 项能真点真按`).join('\n'))
  })

  /** 判定器看到的全文；它说 ok */
  const judgeSees = (seen: { prompt: string }) => (context: any) => {
    seen.prompt = context.messages.map((m: any) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
    return fauxAssistantMessage('{"ok": true, "reason": "每一点都有依据"}')
  }
  /** 请个帮手往指定位置写成品（subagent 算落文件的工具；用它而不是 write，是因为这里没有审批回调，write 会被当成主人拒绝） */
  const writeTool = (file: string, content = '<title>成品</title>') => ({
    name: 'subagent', label: 'subagent', description: 'subagent', parameters: Type.Object({}), executionMode: 'sequential',
    async execute() { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, content); return { content: [{ type: 'text', text: `写好了 ${file}` }], details: {} } }
  })

  it('验收员三千字的九条报告整段进了判定器的提示词；这次判定记了一行账（用量、结论、理由、用时）', async () => {
    let judgePrompt = ''
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('subagent', {}, { id: 'handoff-1' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('小游戏做好了，验收员九条都通过。'),
      (context) => {
        judgePrompt = context.messages.map((m: any) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
        return fauxAssistantMessage('{"ok": true, "reason": "九条都有验收员的证据"}')
      }
    ])

    const events = await runTeamTurn()

    expect(events.filter(event => event.type === 'error')).toEqual([])
    expect(REPORT.length).toBeGreaterThan(3000)
    expect(judgePrompt).toContain(REPORT)
    expect(judgePrompt).toContain('[toolResult:subagent]')
    expect(judgePrompt).toContain('第 9 项能真点真按')
    // 老话题：这一轮开跑时记下的主人原话进目标（一轮做得长也不会掉出判定器的窗口）
    expect(judgePrompt).toContain('主人的原话')
    expect(judgePrompt).toContain('做一个能玩的小游戏')
    const judged = state.usageRecords.filter(record => record.purpose === 'judge')
    expect(judged).toHaveLength(1)
    expect(judged[0]).toMatchObject({ kind: 'call', gate: 'acceptance', model: 'faux-1', verdict: 'ok', reason: '九条都有验收员的证据' })
    expect(judged[0].prompt).toBeGreaterThan(0)
    expect(judged[0].output).toBeGreaterThan(0)
    expect(judged[0].durationMs).toBeGreaterThanOrEqual(0)
    // 卡关只活在这一轮里，不进 /goal 的界面
    expect(events.some(event => event.type === 'goal_update')).toBe(false)
  })

  it(`判定器一直打回：续跑 ${ACCEPTANCE_MAX_TURNS} 次就停，不再判、不再跑`, async () => {
    state.checkGoal = async () => ({ ok: false, reason: '第 2 条没有刷新后的证据' })
    const continuationPrompts: string[] = []
    const continuation = (context: any) => {
      const last = context.messages[context.messages.length - 1]
      continuationPrompts.push(typeof last.content === 'string' ? last.content : JSON.stringify(last.content))
      return fauxAssistantMessage('补了证据')
    }
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('subagent', {}, { id: 'handoff-1' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('做好了'),
      continuation, continuation, continuation,
      fauxAssistantMessage('must-not-run')
    ])

    const events = await runTeamTurn()

    expect(events.filter(event => event.type === 'error')).toEqual([])
    expect(state.checkGoalCalls).toBe(ACCEPTANCE_MAX_TURNS)
    expect(continuationPrompts).toHaveLength(ACCEPTANCE_MAX_TURNS)
    expect(continuationPrompts[ACCEPTANCE_MAX_TURNS - 1]).toContain(`第 ${ACCEPTANCE_MAX_TURNS}/${ACCEPTANCE_MAX_TURNS} 次提醒`)
    expect(faux.getPendingResponseCount()).toBe(1)
    expect(state.usageRecords.filter(record => record.purpose === 'judge').map(record => record.verdict)).toEqual(['blocked', 'blocked', 'blocked'])
  })

  it('项目对话每轮开跑时把带着当前这句话的历史交给 team-threads 记主人原话（是不是主对话由它判）', async () => {
    state.ownerWords = []
    faux.setResponses([fauxAssistantMessage('好的')])
    await runTeamTurn()
    expect(state.ownerWords).toHaveLength(1)
    expect(state.ownerWords[0].id).toBe('conv-team-acceptance')
    expect(state.ownerWords[0].history.map(m => m.content)).toContain('做一个能玩的小游戏')
  })

  it('这一轮只问答、没动文件：共享文件夹里同时冒出成品也不判', async () => {
    state.tools = []
    writeFileSync(join(shared, 'index.html'), '<title>别的话题刚写的</title>')
    faux.setResponses([fauxAssistantMessage('这个问题的答案是 42。')])

    await runTeamTurn()

    expect(state.checkGoalCalls).toBe(0)
    expect(state.usageRecords.filter(record => record.purpose === 'judge')).toEqual([])
  })

  it('出了成品、没写 ACCEPTANCE.md：照样判，但目标里不再要求先补标准、也不要求一定是验收帮手验的', async () => {
    rmSync(join(shared, ACCEPTANCE_FILE))
    const seen = { prompt: '' }
    state.tools = [writeTool(join(shared, '签到表', 'index.html'))]
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('subagent', {}, { id: 'w-1' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('签到表做好了：打开 index.html 填了一行，能保存。'),
      judgeSees(seen)
    ])
    const events = await runTeamTurn('做一张读书会签到表')
    expect(events.filter(event => event.type === 'error')).toEqual([])
    expect(state.checkGoalCalls).toBe(1)
    expect(seen.prompt).toContain('做一张读书会签到表')
    expect(seen.prompt).not.toContain('还没有 ACCEPTANCE.md')
    expect(seen.prompt).not.toContain('不是作者的验收帮手')
    expect(state.usageRecords.filter(record => record.purpose === 'judge').map(record => record.verdict)).toEqual(['ok'])
  })

  it('主对话自己出了成品：也过这道检查，原话取自主对话这一轮记下的；任务文件夹里同时写出的东西不算主对话的', async () => {
    // 单独一个项目：前面几条往共享文件夹根上写的成品还在 2 秒余量里，会算到主对话头上
    const mainTeam = store.foundTeam({ name: '主对话自己做活的项目' })
    const shared = store.readTeam(mainTeam.id)!.sharedDir
    const taskFolder = join(shared, '海报-1234')
    state.config = { teamMain: true }
    state.conversations = [{ id: 'task-1', teamId: mainTeam.id, config: { teamThread: { parent: 'conv-team-acceptance', folder: taskFolder } } }]
    // ① 主对话这一轮动过文件，但成品只出现在任务文件夹里（同时在跑的任务写的）：不判
    state.tools = [writeTool(join(taskFolder, 'index.html'))]
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('subagent', {}, { id: 'w-1' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('好的')
    ])
    await runTeamTurn('海报那条任务进展如何', mainTeam.id)
    expect(existsSync(join(taskFolder, 'index.html'))).toBe(true)
    expect(state.checkGoalCalls).toBe(0)
    // ② 主对话自己在共享文件夹里做了一件：判，判定器拿到主人在主对话里的原话
    const seen = { prompt: '' }
    state.tools = [writeTool(join(shared, '签到表', 'index.html'))]
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('subagent', {}, { id: 'w-2' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('签到表做好了。'),
      judgeSees(seen)
    ])
    await runTeamTurn('顺手做一张签到表', mainTeam.id)
    expect(state.checkGoalCalls).toBe(1)
    expect(seen.prompt).toContain('交给任务去做的那部分不算这一轮的')
    expect(seen.prompt).toContain('顺手做一张签到表')
  })

  it('老记录里还带 light: true 的任务：不崩、照普通任务过检查', async () => {
    const folder = join(shared, '通知-5678')
    state.config = { teamThread: { parent: 'main-x', folder, light: true, ownerWords: '写一份 300 字的家长通知，网页版' } }
    const seen = { prompt: '' }
    state.tools = [writeTool(join(folder, 'index.html'))]
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('subagent', {}, { id: 'w-1' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('通知写好了。'),
      judgeSees(seen)
    ])
    const events = await runTeamTurn('[主对话交来的任务 · 家长通知]')
    expect(events.filter(event => event.type === 'error')).toEqual([])
    expect(existsSync(join(folder, 'index.html'))).toBe(true)
    expect(state.checkGoalCalls).toBe(1)
    expect(seen.prompt).toContain('写一份 300 字的家长通知，网页版')
  })
})
