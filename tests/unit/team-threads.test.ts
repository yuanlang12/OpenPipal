/**
 * 团队（项目）新形态（shared/team-thread.ts + main/team-threads.ts）：一条主对话，把活开成任务，任务在后台跑、做完汇报发回主对话。
 * 所有者 2026-12-01：项目里没有成员和组长——主对话和每条任务都是同一个 AI（默认助手 + 项目层），开任务不再点名谁来做。
 *   - 主对话一队一条；标记只有主进程能写
 *   - 主对话有 team_thread、没有 subagent；任务对话反过来；老话题不变
 *   - start：任务有自己的文件夹、无人值守；做完 → 记结果 → 汇报进主对话、主对话跑一轮
 *   - 卡住（BLOCKED:）/ 出错 各归各组；失败的任务也留得下开任务时交来的话
 *   - 同时跑的任务有上限；汇报 → 主对话 → 再派活 这条链没有主人发话时转不过 MAX_AUTO_TURNS 轮
 *   - 完成标准卡关、成果列表只认任务自己的文件夹
 *   - 主人直接在任务里说完一轮、App 退出时没送到的汇报：只记一笔进主对话，不让主对话跑一轮
 *   - 给界面的总览列表：任务 + 老话题，不含主对话；正在跑的任务带现场（走到哪一步），主人能停下它
 *   - 要主人出面时发系统通知：卡住 / 出错 / 停在权限卡上发在任务上，主对话处理完汇报的话发在主对话上
 *   - 项目的自动化：主对话里 manage_task 建出来的归项目；到点发进主对话（不另开对话），照常分流
 *   - 项目暂停 / 归档：正在跑和排着队的都停下，不开新任务、不发跟进、自动化不触发；这时到的汇报只记进主对话；恢复后照常
 * 假 Runtime，不花钱；搭法照 conversation-peer.test.ts。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'openpipal-team-threads-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
const DATA = join(HOME, '.openpipal')
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => HOME }, BrowserWindow: class BrowserWindow {} }))
// 定时任务那条路（scheduler）自己取运行时：也给它这个假的
vi.mock('../../src/main/agent-runtime', async importOriginal => ({ ...(await importOriginal<object>()), getAgentRuntime: async () => fakeRuntime }))
vi.mock('../../src/main/mcp-manager', () => ({ listMcpSkillDirs: () => [], getMcpToolIndex: () => '', hasVisibleMcpServer: () => false }))
// 任务请的验收帮手：不真跑子 agent，只记下它拿到的委派说明
const childTasks: string[] = []
vi.mock('../../src/main/subagent-runner', () => ({
  runChildAgent: async (o: { task: string; profile: string }) => {
    childTasks.push(o.task)
    return { messages: [], finalText: '全部通过', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, modelId: 'fake', profileName: o.profile }
  }
}))

type Last = { content: string; messageKind?: string }
interface Run {
  conversationId: string; source: string; last: Last; systemPrompt: string; workingDir?: string; toolArgsSeen: Array<string | undefined>
  /** 这一轮实际拿到的模型与思考设置（运行时按它们选模型、定档位） */
  model: { modelPresetId?: string; thinkingEnabled?: boolean; thinkingLevel?: string }
  /** 这一轮带着的历史（每条消息的正文，含最后一条） */
  said: string[]
}
const runs: Run[] = []
/** 任务那一轮说什么 / 主对话收到汇报那一轮做什么；抛错 = 这一轮失败 */
let onThread: (run: Run) => Promise<string> = async () => '做完了：成果在任务文件夹里。'
let onReport: (run: Run) => Promise<string> = async () => '收到汇报，已告诉主人。'
/** 任务那一轮在出回复之前先吐的事件（工具调用） */
let threadEvents: Array<Record<string, unknown>> = []
/** 自动化到点、主对话里那一轮：说什么、先吐什么事件 */
let onAutomation: (run: Run) => Promise<string> = async () => '自动化跑完了。'
let automationEvents: Array<Record<string, unknown>> = []
/** 主对话处理汇报那一轮在出回复之前先吐的事件 */
let reportEvents: Array<Record<string, unknown>> = []
const isAutomation = (run: Run): boolean => run.last.content.startsWith('[自动化 · ')
/** 主对话处理汇报的那一轮：送汇报的，或它断了之后 App 让它接着做的那一轮 */
const isReportRun = (run: Run): boolean => run.last.messageKind === 'thread-report' ||
  (run.last.messageKind === 'task-trigger' && run.last.content.startsWith('[OpenPipal 自动续跑]') && run.systemPrompt.includes('这里是项目的主对话'))
const fakeRuntime = {
  async *agentChat(history: Last[], _signal: AbortSignal, source: string, overrides?: { conversationId?: string; systemPrompt?: string; workingDir?: string; modelPresetId?: string; thinkingEnabled?: boolean; thinkingLevel?: string }) {
    const run: Run = {
      conversationId: overrides?.conversationId ?? '', source, last: history[history.length - 1], systemPrompt: overrides?.systemPrompt ?? '', workingDir: overrides?.workingDir,
      toolArgsSeen: (history as Array<Last & { role?: string; toolArgs?: string }>).filter(m => m.role === 'tool').map(m => m.toolArgs),
      model: { modelPresetId: overrides?.modelPresetId, thinkingEnabled: overrides?.thinkingEnabled, thinkingLevel: overrides?.thinkingLevel },
      said: history.map(m => m.content)
    }
    runs.push(run)
    try {
      if (isAutomation(run)) for (const event of automationEvents) yield event
      else if (isReportRun(run)) for (const event of reportEvents) yield event
      else for (const event of threadEvents) yield event
      const reply = isAutomation(run) ? await onAutomation(run) : isReportRun(run) ? await onReport(run) : await onThread(run)
      yield { type: 'text', content: reply }
      yield { type: 'text_flush' }
    } catch (err) {
      yield { type: 'error', content: (err as Error).message }
    }
  }
}

const pal = (id: string, name: string): void => {
  const dir = join(DATA, 'agents', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id, name, icon: '🤖', description: `${name}的介绍`, createdAt: 1, updatedAt: 1 }), 'utf8')
  writeFileSync(join(dir, 'agent.md'), `# ${name}人设\n`, 'utf8')
}
// 老团队名单里的 Pal：项目对话不再由它们跑，它们自己原样留着
const LEAD = 'pal-lead-0000-4000-8000-000000000001'
pal(LEAD, '组长 Pal')

const conv = await import('../../src/main/conversation-service')
const peer = await import('../../src/main/conversation-peer')
const store = await import('../../src/main/team-store')
const threads = await import('../../src/main/team-threads')
const tools = await import('../../src/main/openpipal-product-tools')
const acceptance = await import('../../src/main/team-acceptance')
const contract = await import('../../src/shared/team-thread')
const coordinator = await import('../../src/main/conversation-execution-coordinator')
const configManager = await import('../../src/main/config-manager')
const taskStore = await import('../../src/main/task-store')
const scheduler = await import('../../src/main/scheduler')
const { COMMON_TOOLS, GENERAL_SYSTEM_PROMPT } = await import('../../src/main/role-manager')
const { classifyToolRisk } = await import('../../src/main/pi-security')
// 内置档位种进隔离的数据目录（任务里的 subagent 要有档位才出现，verifier 是独立验收用的那个）
;(await import('../../src/main/subagent-manager')).initSubagents()
peer.setPeerRuntime(async () => fakeRuntime as never)
afterAll(() => { scheduler.shutdownScheduler(); rmSync(HOME, { recursive: true, force: true }) })

const waitFor = async (check: () => boolean | Promise<boolean>, ms = 4000): Promise<void> => {
  const until = Date.now() + ms
  while (Date.now() < until) { if (await check()) return; await new Promise(r => setTimeout(r, 15)) }
  throw new Error('等超时')
}
// 读列表用的那份缓存（比单条会话的缓存晚一拍更新）：等它到位，列表和单条看到的才一致
const record = (id: string) => conv.listConversationsCached().find(c => c.id === id)?.config?.teamThread
const toolNames = (conversationId: string, teamId: string, source: 'desktop' | 'scheduler' = 'desktop'): string[] =>
  tools.buildOpenPipalProductTools(source, async () => null, { systemPrompt: '', conversationId, teamId } as never).map(t => t.name)
const text = async (tool: { execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }> }> }, params: Record<string, unknown>): Promise<string> =>
  (await tool.execute('call', params)).content[0].text

async function newTeam(name: string): Promise<{ teamId: string; mainId: string; shared: string }> {
  const team = store.createTeam({ name, charter: '东西要能直接打开。' })
  const main = await threads.ensureTeamMain(team.id)
  if (!main.ok) throw new Error(main.error)
  return { teamId: team.id, mainId: main.conversationId, shared: join(team.dir, 'shared') }
}

beforeEach(() => {
  runs.length = 0
  onThread = async () => '做完了：成果在任务文件夹里。'
  onReport = async () => '收到汇报，已告诉主人。'
  threadEvents = []
  onAutomation = async () => '自动化跑完了。'
  automationEvents = []
  reportEvents = []
  threads.resetTeamThreadsForTest()
  threads.setReportRetryDelayForTest(20)
  threads.setThreadRetryDelayForTest(20)
  threads.setThreadNotifier(null)
})

describe('主对话', () => {
  it('一队一条：同时来两次只建一条，不带 Pal（默认助手跑）；标记渲染层改不掉', async () => {
    const team = store.createTeam({ name: '一队一条' })
    const [a, b] = await Promise.all([threads.ensureTeamMain(team.id), threads.ensureTeamMain(team.id)])
    expect(a.ok && b.ok && a.conversationId === b.conversationId).toBe(true)
    const mainId = (a as { conversationId: string }).conversationId
    const main = await conv.getConversation(mainId)
    expect(main?.workspaceId).toBeUndefined()
    expect(main?.role).toBe('general')
    expect(main?.config?.teamMain).toBe(true)
    expect(threads.isTeamMain(mainId)).toBe(true)
    // 渲染层整份发来的配置里没有这个键：盘上的不动
    await conv.updateConversationConfig(mainId, { thinkingEnabled: false })
    expect((await conv.getConversation(mainId))?.config?.teamMain).toBe(true)
    expect((await threads.ensureTeamMain('no-such-team')).ok).toBe(false)
  })

  it('工具面：主对话有 team_thread 也有 subagent；任务和老话题有 subagent 没有 team_thread；manage_team 任务里没有；三处登记齐', async () => {
    const { teamId, mainId } = await newTeam('工具面')
    const started = await threads.startThread({ mainId, title: '做海报', brief: '给周五活动做一张海报' })
    expect(started.ok).toBe(true)
    const threadId = (started as { threadId: string }).threadId
    // 渲染层开老话题时带来的 Pal 不落到对话上
    const legacy = await conv.createConversation('design', '老话题', LEAD, LEAD, 'desktop', { teamId })
    expect(legacy).toMatchObject({ role: 'general', agent: 'general' })
    expect(legacy.workspaceId).toBeUndefined()

    expect(toolNames(mainId, teamId)).toContain('team_thread')
    expect(toolNames(mainId, teamId)).toContain('subagent') // 2026-12-05 起主对话自己也做活，要独立验收时自己请
    expect(toolNames(mainId, teamId)).toContain('manage_team')
    expect(toolNames(mainId, teamId, 'scheduler')).toContain('team_thread') // 汇报触发的那一轮也要能派活
    expect(toolNames(mainId, teamId, 'scheduler')).not.toContain('manage_team')
    expect(toolNames(threadId, teamId)).toContain('subagent')
    expect(toolNames(threadId, teamId)).not.toContain('team_thread')
    expect(toolNames(threadId, teamId)).not.toContain('manage_team')
    expect(toolNames(legacy.id, teamId)).toContain('subagent')
    expect(toolNames(legacy.id, teamId)).not.toContain('team_thread')
    expect(toolNames(legacy.id, teamId)).toContain('manage_team')

    for (const name of ['team_thread', 'manage_team', 'subagent']) expect(COMMON_TOOLS).toContain(name)
    expect(classifyToolRisk('team_thread', { action: 'start' }).level).toBe('safe')
    expect(classifyToolRisk('manage_team', { action: 'set_charter' }).level).toBe('safe')
    await waitFor(() => record(threadId)?.outcome === 'reported')
  })
})

describe('开任务 → 汇报', () => {
  it('任务以默认助手跑（不带 Pal）、有自己的文件夹、无人值守；做完记结果，汇报进主对话、主对话跑一轮', async () => {
    const { mainId, shared } = await newTeam('开任务')
    onThread = async () => '海报做好了，放在任务文件夹的 poster.html。\n这一版没做：竖版。'
    const started = await threads.startThread({ mainId, title: '做海报', brief: '给周五活动做一张海报' })
    if (!started.ok) throw new Error(started.error)
    expect(Object.keys(started).sort()).toEqual(['folder', 'ok', 'threadId'])
    expect(started.folder.startsWith(shared)).toBe(true)
    expect(existsSync(started.folder)).toBe(true)

    await waitFor(() => runs.some(r => r.last.messageKind === 'thread-report'))
    const threadRun = runs.find(r => r.conversationId === started.threadId)!
    expect(threadRun.source).toBe('scheduler')
    expect(threadRun.last.messageKind).toBe('thread-brief')
    expect(threadRun.last.content).toContain('[主对话交来的任务 · 做海报]')
    expect(threadRun.last.content).toContain('发回主对话的汇报')
    expect(threadRun.last.content).not.toContain('组长')
    expect(threadRun.last.content).toContain('给周五活动做一张海报')
    expect(threadRun.last.content).toContain(started.folder)
    // 它就在自己的任务文件夹里干活（相对路径、命令行默认都落这里）；主对话仍在共享文件夹
    expect(threadRun.workingDir).toBe(started.folder)
    // 跑它的是默认助手，拿的是"任务"那一层
    expect(threadRun.systemPrompt.startsWith(GENERAL_SYSTEM_PROMPT)).toBe(true)
    expect(threadRun.systemPrompt).toContain('这条任务是在项目的主对话里开出来的')
    expect(threadRun.systemPrompt).not.toContain('这里是项目的主对话')
    expect(threadRun.systemPrompt).not.toContain('人设')

    const thread = await conv.getConversation(started.threadId)
    expect(thread?.workspaceId).toBeUndefined()
    expect(thread?.config?.teamThread).toMatchObject({ parent: mainId, folder: started.folder, outcome: 'reported', note: '海报做好了，放在任务文件夹的 poster.html。' })

    const reportRun = runs.find(r => r.last.messageKind === 'thread-report')!
    expect(reportRun.conversationId).toBe(mainId)
    expect(reportRun.last.content).toContain(`[任务汇报 · 做海报 · 做完了 · 任务 id ${started.threadId}]`)
    expect(reportRun.last.content).toContain('这一版没做：竖版。')
    expect(reportRun.systemPrompt).toContain('这里是项目的主对话')
    expect(reportRun.systemPrompt).not.toContain('# 组长 Pal人设')
    expect(reportRun.workingDir).toBe(shared)

    await waitFor(async () => (await conv.getConversationMessages(mainId)).some(m => m.role === 'assistant'))
    const stored = await conv.getConversationMessages(mainId)
    expect(stored.find(m => m.messageKind === 'thread-report')?.content).toContain('海报做好了')
    expect(stored.find(m => m.role === 'assistant')?.content).toBe('收到汇报，已告诉主人。')

    expect(threads.listThreads(mainId)).toEqual([expect.objectContaining({ id: started.threadId, title: '做海报', group: 'review' })])
    expect(threads.listThreads(mainId)[0]).not.toHaveProperty('runner')
    expect(await threads.resolveThread(started.threadId)).toBe(true)
    expect(threads.listThreads(mainId)[0].group).toBe('resolved')
  })

  it('任务都是同一个 AI 自己另开一条来做；不是主对话、别人的任务都拒', async () => {
    const { teamId, mainId } = await newTeam('边界')
    const own = await threads.startThread({ mainId, title: '查资料', brief: '查一下新课标' })
    if (!own.ok) throw new Error(own.error)
    expect((await conv.getConversation(own.threadId))?.workspaceId).toBeUndefined()

    const legacy = await conv.createConversation('general', '老话题', undefined, undefined, 'desktop', { teamId })
    expect((await threads.startThread({ mainId: legacy.id, title: 'x', brief: 'y' })).ok).toBe(false)
    expect((await threads.startThread({ mainId: own.threadId, title: 'x', brief: 'y' })).ok).toBe(false) // 任务不能再开任务

    const other = await newTeam('另一队')
    expect((await threads.sendToThread({ mainId: other.mainId, threadId: own.threadId, text: '改一下' })).ok).toBe(false)
    expect((await threads.readThread(other.mainId, own.threadId)).ok).toBe(false)
    await waitFor(() => record(own.threadId)?.outcome === 'reported')
  })

  it('卡住和出错各归各组；出错的任务里留得下开任务时交来的话，和一条桌面同款的出错记录', async () => {
    const { mainId } = await newTeam('卡住')
    onThread = async run => {
      if (run.last.content.includes('要账号')) return 'BLOCKED: 需要公众号的登录账号\n其余都准备好了。'
      throw new Error('模型服务断了')
    }
    const blocked = await threads.startThread({ mainId, title: '发推文', brief: '要账号才能发' })
    const failed = await threads.startThread({ mainId, title: '剪视频', brief: '把录像剪成 30 秒' })
    if (!blocked.ok || !failed.ok) throw new Error('没开成')
    await waitFor(() => !!record(blocked.threadId)?.outcome && !!record(failed.threadId)?.outcome)

    expect(record(blocked.threadId)).toMatchObject({ outcome: 'blocked', note: '需要公众号的登录账号' })
    expect(record(failed.threadId)).toMatchObject({ outcome: 'failed', note: '模型服务断了' })
    const groups = Object.fromEntries(threads.listThreads(mainId).map(t => [t.title, t.group]))
    expect(groups).toEqual({ 发推文: 'waiting', 剪视频: 'waiting' })
    // 一步都没做成就断了：交来的话补记进去，后面跟一条出错（中文写的原因认不出是临时故障，不自动接着跑）
    const failedMessages = await conv.getConversationMessages(failed.threadId)
    expect(failedMessages.map(m => m.messageKind)).toEqual(['thread-brief', 'incomplete'])
    expect(failedMessages[1]).toMatchObject({ messageSubtype: 'stream-error', content: '[Error] 模型服务断了', syntheticErrorOffset: 0 })
    expect(runs.filter(r => r.conversationId === failed.threadId)).toHaveLength(1)

    await waitFor(() => runs.filter(r => r.last.messageKind === 'thread-report').map(r => r.last.content).join('\n').includes('剪视频'))
    const reports = runs.filter(r => r.last.messageKind === 'thread-report').map(r => r.last.content).join('\n')
    expect(reports).toContain('发推文 · 卡住了，等主人')
    expect(reports).toContain('剪视频 · 出错停了')
    expect(reports).toContain('任务没做完就停了：模型服务断了')
  })

  it('send：跟进进同一条任务，开跑时清掉上一轮的结果、重新打开', async () => {
    const { mainId } = await newTeam('跟进')
    const started = await threads.startThread({ mainId, title: '做海报', brief: '第一版' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    await threads.resolveThread(started.threadId)

    let release: () => void = () => {}
    onThread = () => new Promise(resolve => { release = () => resolve('标题已改大。') })
    const sent = await threads.sendToThread({ mainId, threadId: started.threadId, text: '标题再大一点' })
    expect(sent).toMatchObject({ ok: true, title: '做海报' })
    await waitFor(() => runs.some(r => r.last.content.includes('[主对话交来的任务 · 做海报 · 跟进]')))
    expect(record(started.threadId)?.outcome).toBeUndefined()
    expect(record(started.threadId)?.resolvedAt).toBeUndefined()
    expect(threads.listThreads(mainId)[0].group).toBe('working')
    release()
    await waitFor(() => record(started.threadId)?.note === '标题已改大。')
    expect((await conv.getConversationMessages(started.threadId)).filter(m => m.messageKind === 'thread-brief')).toHaveLength(2)
  })
})

describe('边界', () => {
  it(`同时跑的任务不超过 ${threads.MAX_PARALLEL_THREADS} 条，其余排队；都做完后汇报一条不丢`, async () => {
    const { mainId } = await newTeam('并行')
    let running = 0
    let peak = 0
    const releases: Array<() => void> = []
    onThread = () => new Promise(resolve => {
      running += 1; peak = Math.max(peak, running)
      releases.push(() => { running -= 1; resolve('做完了。') })
    })
    const started = await Promise.all(['一', '二', '三', '四', '五'].map(n => threads.startThread({ mainId, title: `任务${n}`, brief: n })))
    expect(started.every(s => s.ok)).toBe(true)
    await waitFor(() => releases.length === threads.MAX_PARALLEL_THREADS)
    await new Promise(r => setTimeout(r, 60))
    expect(releases.length).toBe(threads.MAX_PARALLEL_THREADS) // 第四、五条还没开跑
    expect(threads.listThreads(mainId).every(t => t.group === 'working')).toBe(true) // 排着队的也算进行中

    while (threads.listThreads(mainId).some(t => t.group === 'working')) {
      releases.shift()?.()
      await new Promise(r => setTimeout(r, 15))
    }
    expect(peak).toBe(threads.MAX_PARALLEL_THREADS)
    await waitFor(() => ['一', '二', '三', '四', '五'].every(n => runs.some(r => r.last.messageKind === 'thread-report' && r.last.content.includes(`任务${n} ·`))))
    // 主对话忙的时候到的汇报并进同一条：汇报轮数不多于任务数
    expect(runs.filter(r => r.last.messageKind === 'thread-report').length).toBeLessThanOrEqual(5)
  })

  it(`汇报 → 主对话 → 再派活：没有主人发话时转不过 ${threads.MAX_AUTO_TURNS} 轮；主人一发话就清零`, async () => {
    const { mainId, teamId } = await newTeam('连转')
    const started = await threads.startThread({ mainId, title: '改稿', brief: '第一稿' })
    if (!started.ok) throw new Error(started.error)
    const refusals: string[] = []
    // 主对话每收到一次汇报就把任务退回去一次
    onReport = async () => {
      const sent = await threads.sendToThread({ mainId, threadId: started.threadId, text: '再改' })
      if (!sent.ok) refusals.push(sent.error)
      return sent.ok ? '退回去了' : '停下来告诉主人'
    }
    await waitFor(() => refusals.length > 0, 8000)
    expect(refusals[0]).toContain(`连着触发了 ${threads.MAX_AUTO_TURNS} 轮`)
    expect(runs.filter(r => r.last.messageKind === 'thread-report')).toHaveLength(threads.MAX_AUTO_TURNS + 1)
    await new Promise(r => setTimeout(r, 80))
    expect(runs.filter(r => r.last.messageKind === 'thread-report')).toHaveLength(threads.MAX_AUTO_TURNS + 1) // 链断了

    // 主人发话（桌面这一轮装配工具时记一笔）→ 又能派活
    onReport = async () => '好的'
    toolNames(mainId, teamId)
    expect((await threads.sendToThread({ mainId, threadId: started.threadId, text: '主人说再改一版' })).ok).toBe(true)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
  })

  it('team_thread 工具：start / list / read / resolve 的文案；没有 pal、说明里没有名单', async () => {
    const { mainId, teamId } = await newTeam('工具文案')
    const tool = tools.buildOpenPipalProductTools('desktop', async () => null, { systemPrompt: '', conversationId: mainId, teamId } as never).find(t => t.name === 'team_thread')!
    expect(tool.description).toContain('你在一条单独的任务对话里把它做完')
    expect(tool.description).not.toContain('pal')
    expect(tool.description).not.toContain('成员')
    expect(JSON.stringify(tool.parameters)).not.toContain('"pal"')
    expect(await text(tool, { action: 'list' })).toBe('还没有开过任务。')
    const startedResult = await (tool as unknown as { execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; details: { args?: { startedThread?: Record<string, string> } } }> })
      .execute('call', { action: 'start', title: '做海报', brief: '一张海报' })
    const startedText = startedResult.content[0].text
    expect(startedText).toContain('已开任务「做海报」（任务 id ')
    // 界面据此在主对话里画一张能点开的任务卡
    expect(startedResult.details.args?.startedThread).toEqual({ id: startedResult.details.args?.startedThread?.id, title: '做海报' })
    expect(startedText).toContain(`任务 id ${startedResult.details.args?.startedThread?.id}`)
    expect(startedText).toContain('不用等')
    const threadId = /任务 id ([0-9a-f-]+)/.exec(startedText)![1]
    await waitFor(() => record(threadId)?.outcome === 'reported')
    expect(await text(tool, { action: 'list' })).toContain(`${threadId} · 做海报 · 可以验收 · 做完了：成果在任务文件夹里。`)
    expect(await text(tool, { action: 'read', thread_id: threadId })).toContain('[主对话] [主对话交来的任务 · 做海报]')
    expect(await text(tool, { action: 'resolve', thread_id: threadId })).toBe('已标成已完成。')
    expect(await text(tool, { action: 'resolve', thread_id: 'nope' })).toContain('没有这条任务')
    expect(await text(tool, { action: 'start', title: '', brief: '' })).toContain('没开成')
  })

  it('完成标准卡关只认任务自己的文件夹：别的任务的成品和标准不算它的', async () => {
    const { teamId, shared } = await newTeam('卡关')
    const mine = join(shared, '我的任务-aaaa')
    const theirs = join(shared, '别人的任务-bbbb')
    mkdirSync(mine, { recursive: true }); mkdirSync(theirs, { recursive: true })
    writeFileSync(join(theirs, 'index.html'), '<title>别人的</title>')
    writeFileSync(join(theirs, 'ACCEPTANCE.md'), '1. 别人的标准')
    const turn = { startedAt: Date.now() - 1000, toolCalls: [{ toolName: 'write' }], folder: mine }
    expect(acceptance.teamAcceptanceGoal(teamId, turn)).toBeUndefined() // 自己的文件夹里没出成品：不卡
    writeFileSync(join(mine, 'index.html'), '<title>我的</title>')
    // 自己的文件夹里出了成品、没写标准：照样检查，别人的标准不拿来用
    expect(acceptance.teamAcceptanceGoal(teamId, turn)?.text).not.toContain('别人的标准')
    writeFileSync(join(mine, 'ACCEPTANCE.md'), '1. 我的标准')
    const goal = acceptance.teamAcceptanceGoal(teamId, turn)
    expect(goal?.text).toContain('我的标准')
    expect(goal?.text).not.toContain('别人的标准')
  })

  it('老记录里的 light: true（2026-12-05 前开的「小活」）：当普通任务——拿同一层话、出了成品照样检查；start 不再写它', async () => {
    const { mainId, teamId } = await newTeam('老记录')
    const tool = tools.buildOpenPipalProductTools('desktop', async () => null, { systemPrompt: '', conversationId: mainId, teamId } as never).find(t => t.name === 'team_thread')!
    expect(JSON.stringify(tool.parameters)).not.toContain('light')
    const idOf = (started: string): string => /任务 id ([0-9a-f-]+)/.exec(started)![1]
    // 老模型照旧填了 light：参数表里没有它，执行时也不读
    const id = idOf(await text(tool, { action: 'start', title: '家长通知', brief: '300 字通知', light: true }))
    await waitFor(() => record(id)?.outcome === 'reported')
    expect(record(id)).not.toHaveProperty('light')
    // 老记录里留着的 light: true
    await conv.mutateConversationConfig(id, c => ({ ...c, teamThread: { ...c.teamThread!, light: true } as never }))
    await waitFor(() => (record(id) as { light?: boolean } | undefined)?.light === true)
    await text(tool, { action: 'send', thread_id: id, message: '落款加上日期' })
    await waitFor(() => runs.filter(r => r.conversationId === id).length === 2 && record(id)?.outcome === 'reported')
    const prompt = runs.filter(r => r.conversationId === id)[1].systemPrompt
    expect(prompt).toContain('这条任务是在项目的主对话里开出来的')
    expect(prompt).toContain('`profile` 填 `verifier`')
    expect(prompt).not.toContain('小活')
    // 主对话那边也不再有「小活」这个选项
    expect(runs.find(r => r.conversationId === mainId)!.systemPrompt).not.toContain('小活')
    // 出了成品：照样检查（老的 light 不再是逃生口）
    writeFileSync(join(record(id)!.folder!, 'index.html'), '<title>成品</title>')
    expect(acceptance.teamAcceptanceGoal(teamId, { startedAt: Date.now() - 1000, toolCalls: [{ toolName: 'write' }], folder: record(id)!.folder })?.status).toBe('active')
  })
})

describe('任务用什么模型', () => {
  const provider = (id: string, builtin = false) => ({ id, name: builtin ? '内置服务' : 'api.example.com', provider: 'custom', baseUrl: `https://${id}.example/v1`, apiKey: `key-${id}`, ...(builtin ? { builtin: true } : {}) })
  const preset = (id: string, name: string, providerId: string, model: string) => ({ id, name, providerId, config: { provider: 'custom', baseUrl: `https://${providerId}.example/v1`, apiKey: `key-${providerId}`, model } })
  // 内置服务的真名（secret-model-x）是红线：不能出现在工具说明和报错里
  const PRESETS = {
    configVersion: 2,
    modelProviders: [provider('builtin', true), provider('mine')],
    modelPresets: [preset('preset-builtin', 'secret-model-x (内置)', 'builtin', 'secret-model-x'), preset('preset-big', '大模型', 'mine', 'big-1'), preset('preset-small', '小模型', 'mine', 'small-1')]
  }
  beforeEach(() => configManager.saveConfig(PRESETS as never))
  afterAll(() => configManager.saveConfig({} as never))

  const runOf = (id: string): Run => runs.find(r => r.conversationId === id)!
  /** 把 team.md 里任务的模型 / 思考深度换成这几行（其余声明不动） */
  const declare = (teamId: string, lines: string): void => {
    const md = store.readTeam(teamId)!.teamMd.replace(/\nthread-[^\n]*/g, '')
    store.writeTeamMd(teamId, md.replace('tier: auto', `tier: auto${lines ? `\n${lines}` : ''}`))
  }
  const start = async (mainId: string, model?: string): Promise<string> => {
    const started = await threads.startThread({ mainId, title: '做海报', brief: '一张海报', ...(model ? { model } : {}) })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    return started.threadId
  }
  const teamThreadTool = (mainId: string, teamId: string) =>
    tools.buildOpenPipalProductTools('desktop', async () => null, { systemPrompt: '', conversationId: mainId, teamId } as never).find(t => t.name === 'team_thread')!

  it('默认跟主对话：主对话钉住的模型和思考深度带进任务（落盘，也真到了这一轮的运行参数里）；主对话什么都没钉就留空', async () => {
    const bare = await newTeam('什么都没钉')
    expect(runOf(await start(bare.mainId)).model).toEqual({ modelPresetId: undefined, thinkingEnabled: undefined, thinkingLevel: undefined })

    const { mainId } = await newTeam('跟主对话')
    await conv.updateConversationConfig(mainId, { modelPresetId: 'preset-big', thinkingEnabled: true, thinkingLevel: 'high' })
    const id = await start(mainId)
    expect(runOf(id).model).toEqual({ modelPresetId: 'preset-big', thinkingEnabled: true, thinkingLevel: 'high' })
    expect((await conv.getConversation(id))?.config).toMatchObject({ modelPresetId: 'preset-big', thinkingEnabled: true, thinkingLevel: 'high' })
  })

  it('团队给任务定的盖过主对话的；thread-effort: off 是关掉思考；定的模型被删了就退回主对话的', async () => {
    const { mainId, teamId } = await newTeam('团队定的')
    await conv.updateConversationConfig(mainId, { modelPresetId: 'preset-big', thinkingEnabled: true, thinkingLevel: 'high' })
    declare(teamId, 'thread-model: preset-small\nthread-effort: off')
    expect(runOf(await start(mainId)).model).toEqual({ modelPresetId: 'preset-small', thinkingEnabled: false, thinkingLevel: undefined })

    declare(teamId, 'thread-effort: medium')
    expect(runOf(await start(mainId)).model).toEqual({ modelPresetId: 'preset-big', thinkingEnabled: true, thinkingLevel: 'medium' })

    declare(teamId, 'thread-model: preset-gone')
    expect(runOf(await start(mainId)).model).toEqual({ modelPresetId: 'preset-big', thinkingEnabled: true, thinkingLevel: 'high' })
  })

  it('开任务时给一条任务点名模型：按名字或 id，盖过团队定的；内置的叫「内置模型」；认不出的拒、不开任务，报错里列能用的名字、不露内置的真名', async () => {
    const { mainId, teamId } = await newTeam('点名模型')
    declare(teamId, 'thread-model: preset-big')
    const tool = teamThreadTool(mainId, teamId)
    expect(tool.description).toContain('能用的模型：内置模型、大模型、小模型')
    expect(tool.description).not.toContain('secret-model-x')
    const idOf = (started: string): string => /任务 id ([0-9a-f-]+)/.exec(started)![1]

    const small = idOf(await text(tool, { action: 'start', title: '通知', brief: '300 字通知', model: '小模型' }))
    const builtin = idOf(await text(tool, { action: 'start', title: '海报', brief: '一张海报', model: '内置模型' }))
    const byId = idOf(await text(tool, { action: 'start', title: '选题', brief: '十条选题', model: 'preset-small' }))
    await waitFor(() => [small, builtin, byId].every(id => record(id)?.outcome === 'reported'))
    expect(runOf(small).model.modelPresetId).toBe('preset-small')
    expect(runOf(builtin).model.modelPresetId).toBe('preset-builtin')
    expect(runOf(byId).model.modelPresetId).toBe('preset-small')

    for (const wrong of ['gpt-9', 'secret-model-x']) {
      const refused = await text(tool, { action: 'start', title: '不该开', brief: 'x', model: wrong })
      expect(refused).toContain(`没开成：没有叫「${wrong}」的模型。能用的：内置模型、大模型、小模型`)
      expect(refused.replace(`「${wrong}」`, '')).not.toContain('secret-model-x')
    }
    expect(threads.listThreads(mainId)).toHaveLength(3) // 拒掉的两次没开出任务
  })

  it('只有一个模型时说明里不提；内置的不止一个时叫不出区别，只认 id', async () => {
    const { mainId, teamId } = await newTeam('一个模型')
    configManager.saveConfig({ ...PRESETS, modelPresets: [PRESETS.modelPresets[1]] } as never)
    expect(teamThreadTool(mainId, teamId).description).not.toContain('能用的模型')

    configManager.saveConfig({ ...PRESETS, modelPresets: [PRESETS.modelPresets[0], preset('preset-builtin-2', 'secret-model-y (内置)', 'builtin', 'secret-model-y'), PRESETS.modelPresets[1]] } as never)
    expect(threads.threadModelChoices()).toEqual([{ id: 'preset-builtin' }, { id: 'preset-builtin-2' }, { id: 'preset-big', name: '大模型' }])
    const tool = teamThreadTool(mainId, teamId)
    expect(tool.description).toContain('能用的模型：大模型')
    expect(tool.description).not.toContain('secret-model')
    expect(await text(tool, { action: 'start', title: 'x', brief: 'y', model: '内置模型' })).toContain('没开成')
    expect(runOf(await start(mainId, 'preset-builtin-2')).model.modelPresetId).toBe('preset-builtin-2')
  })
})

describe('只记一笔，不让主对话跑一轮', () => {
  it('主人直接在任务里说完一轮：任务结果更新，主对话多一条记录，主对话没有被叫起来；不是任务就什么都不做', async () => {
    const { mainId } = await newTeam('主人接手')
    const started = await threads.startThread({ mainId, title: '做海报', brief: '第一版' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(async () => (await conv.getConversationMessages(mainId)).some(m => m.role === 'assistant'))
    const reportRunsBefore = runs.filter(r => r.last.messageKind === 'thread-report').length
    const mainCountBefore = (await conv.getConversationMessages(mainId)).length

    await threads.noteOwnerTurn(started.threadId, '按你说的把标题改成了红色。')
    expect(record(started.threadId)).toMatchObject({ outcome: 'reported', note: '按你说的把标题改成了红色。' })
    expect(record(started.threadId)?.deliveredAt).toBeGreaterThan(0)
    const mainMessages = await conv.getConversationMessages(mainId)
    expect(mainMessages).toHaveLength(mainCountBefore + 1)
    const note = mainMessages[mainMessages.length - 1]
    expect(note.messageKind).toBe('thread-report')
    expect(note.content).toContain('按你说的把标题改成了红色。')
    expect(note.content).toContain('主人刚才直接在任务里处理')
    expect(contract.parseThreadReports(note.content)).toEqual([{ threadId: started.threadId, title: '做海报', outcomeLabel: '做完了', text: '按你说的把标题改成了红色。' }])
    await new Promise(r => setTimeout(r, 60))
    expect(runs.filter(r => r.last.messageKind === 'thread-report')).toHaveLength(reportRunsBefore)

    await threads.noteOwnerTurn(mainId, '这不是任务') // 主对话不是任务
    expect((await conv.getConversationMessages(mainId))).toHaveLength(mainCountBefore + 1)
  })

  it('主对话正在跑的时候不插进去：等它这一轮结束再记', async () => {
    const { mainId } = await newTeam('等一等')
    const started = await threads.startThread({ mainId, title: '查资料', brief: '查新课标' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(async () => (await conv.getConversationMessages(mainId)).some(m => m.role === 'assistant'))
    const before = (await conv.getConversationMessages(mainId)).length
    const lease = await coordinator.acquireConversationExecution({ conversationId: mainId, owner: { entrypoint: 'desktop', ownerId: 'test' }, policy: 'wait' })
    const noting = threads.noteOwnerTurn(started.threadId, '补了两条出处。')
    await new Promise(r => setTimeout(r, 80))
    expect((await conv.getConversationMessages(mainId))).toHaveLength(before)
    lease.release()
    await noting
    expect((await conv.getConversationMessages(mainId))).toHaveLength(before + 1)
  })

  it('主对话处理汇报的那一轮没跑成：再试两次，都不成才把汇报照样记进主对话', async () => {
    const { mainId } = await newTeam('主对话失败')
    onReport = async () => { throw new Error('主对话这边模型断了') }
    const started = await threads.startThread({ mainId, title: '做海报', brief: '第一版' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => !!record(started.threadId)?.deliveredAt)
    expect(runs.filter(r => r.conversationId === mainId)).toHaveLength(3)
    const stored = await conv.getConversationMessages(mainId)
    expect(stored.map(m => m.messageKind)).toEqual(['thread-report'])
    expect(stored[0].content).toContain('做完了：成果在任务文件夹里。')
  })

  it('网络断了一下（2026-12-05 真模型对照实撞 ECONNRESET）：隔一会儿重跑，主对话照常回话，汇报只记一份', async () => {
    const { mainId } = await newTeam('断一下')
    let calls = 0
    onReport = async () => { calls += 1; if (calls === 1) throw new Error('Connection error.: ECONNRESET'); return '海报做好了，我看过了。' }
    const started = await threads.startThread({ mainId, title: '做海报', brief: '第一版' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => !!record(started.threadId)?.deliveredAt)
    expect(calls).toBe(2)
    const stored = await conv.getConversationMessages(mainId)
    expect(stored.map(m => m.messageKind ?? m.role)).toEqual(['thread-report', 'assistant'])
    expect(stored[1].content).toContain('海报做好了，我看过了。')
  })

  it('App 重启后：没跑完的任务记成没跑完，没送到的汇报补记；送到过的不重复；全程不调模型', async () => {
    const { mainId, teamId } = await newTeam('重启')
    // 手工摆出"上次退出时"的三种任务：跑到一半、做完但汇报没送到、已经送到
    const mk = async (title: string, patch: Record<string, unknown>, reply?: string): Promise<string> => {
      const c = await conv.createConversation('general', title, undefined, undefined, 'scheduler', { teamId })
      await conv.mutateConversationConfig(c.id, config => ({ ...config, teamThread: { parent: mainId, ...patch } }))
      if (reply) await conv.appendMessages(c.id, [{ id: `a-${c.id}`, role: 'assistant', content: reply, timestamp: 2 }])
      return c.id
    }
    const half = await mk('跑到一半', {})
    const undelivered = await mk('没送到', { outcome: 'reported', note: '海报做好了', reportedAt: 5 }, '海报做好了，在 poster.html。')
    const delivered = await mk('送到过', { outcome: 'reported', note: '旧的', reportedAt: 5, deliveredAt: 6 }, '旧的汇报')
    runs.length = 0

    await threads.recoverTeamThreads()
    expect(runs).toHaveLength(0)
    expect(record(half)).toMatchObject({ outcome: 'failed', note: '上次退出 App 时这一轮还没跑完' })
    expect(record(half)?.deliveredAt).toBeGreaterThan(0)
    expect(record(undelivered)?.deliveredAt).toBeGreaterThan(0)
    expect(record(delivered)?.deliveredAt).toBe(6)
    const stored = await conv.getConversationMessages(mainId)
    expect(stored).toHaveLength(1)
    expect(stored[0].content).toContain('跑到一半 · 出错停了')
    expect(stored[0].content).toContain('没送到 · 做完了')
    expect(stored[0].content).toContain('海报做好了，在 poster.html。')
    expect(stored[0].content).not.toContain('旧的汇报')
    expect(stored[0].content).toContain('上次退出 App 时还没送到')

    await threads.recoverTeamThreads() // 再来一次：没有新东西
    expect((await conv.getConversationMessages(mainId))).toHaveLength(1)
  })
})

describe('断网那一轮不作废（2026-12-05 对照第一题：任务干了 14 分钟、改了 17 个文件，撞上 ECONNRESET，记录里什么都没留下）', () => {
  /** 任务那一轮做了几步：说了一段、读了一个文件、写了一个文件、又说了一段，正要改文件时断线（改文件那一步没有结果） */
  const halfDone = (): Array<Record<string, unknown>> => [
    { type: 'text', content: '先读一下需求。' }, { type: 'text_flush' },
    { type: 'tool_start', name: 'read', toolCallId: 'r1' },
    { type: 'tool_end', name: 'read', toolCallId: 'r1', mcpResult: '需求：做一张海报', modelToolArgs: '{"path":"需求.md"}' },
    { type: 'tool_start', name: 'write', toolCallId: 'w1' },
    { type: 'tool_end', name: 'write', toolCallId: 'w1', mcpResult: '已写入 poster.html', modelToolArgs: '{"path":"poster.html"}' },
    { type: 'text', content: '初稿好了，再改一下标题。' }, { type: 'text_flush' },
    { type: 'tool_start', name: 'edit', toolCallId: 'e1' }
  ]

  it('做过的落盘：交来的话、有结果的工具调用、说完的话都在；半截的那一步不留；中断标成桌面同款的出错气泡；接着跑的那一轮回放看得到做过的、看不到出错气泡', async () => {
    const { mainId } = await newTeam('断网')
    let calls = 0
    threadEvents = halfDone()
    onThread = async () => {
      calls += 1
      if (calls === 1) { threadEvents = []; throw new Error('read ECONNRESET') }
      return '做完了：海报在任务文件夹的 poster.html。'
    }
    const started = await threads.startThread({ mainId, title: '做海报', brief: '给周五活动做一张海报' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => !!record(started.threadId)?.outcome)

    const stored = await conv.getConversationMessages(started.threadId)
    const first = stored.slice(0, 6)
    expect(first.map(m => m.messageKind ?? m.role)).toEqual(['thread-brief', 'assistant', 'tool', 'tool', 'assistant', 'incomplete'])
    expect(first[0].content).toContain('给周五活动做一张海报')
    expect(first[1].content).toBe('先读一下需求。')
    expect(first.slice(2, 4).map(m => [m.toolName, m.toolCallId, m.content])).toEqual([['read', 'r1', '需求：做一张海报'], ['write', 'w1', '已写入 poster.html']])
    expect(first[4].content).toBe('初稿好了，再改一下标题。')
    // 和桌面入口出错时落的那条一样：incomplete / stream-error，[Error] 前缀从 syntheticErrorOffset 开始
    expect(first[5]).toMatchObject({ role: 'assistant', messageKind: 'incomplete', messageSubtype: 'stream-error', content: '[Error] read ECONNRESET', syntheticErrorOffset: 0 })
    expect(stored.some(m => m.toolName === 'edit')).toBe(false)
    // 回放给模型的：每条工具都有结果，出错气泡不进
    const replay = (await conv.getConversationMessagesSerialized(started.threadId)).filter(conv.shouldReplayStoredMessage)
    expect(replay.filter(m => m.role === 'tool').every(m => !!m.content && !!m.toolCallId)).toBe(true)
    expect(replay.some(m => m.messageKind === 'incomplete')).toBe(false)

    // 自动接着跑：那一轮带着做过的部分，最后一条是 App 补的一句事实（隐藏的系统消息，不是主对话交来的）
    expect(record(started.threadId)).toMatchObject({ outcome: 'reported', note: '做完了：海报在任务文件夹的 poster.html。' })
    const resumed = runs.filter(r => r.conversationId === started.threadId)
    expect(resumed).toHaveLength(2)
    expect(resumed[1].said).toEqual(expect.arrayContaining(['先读一下需求。', '需求：做一张海报', '已写入 poster.html', '初稿好了，再改一下标题。']))
    expect(resumed[1].said.join('\n')).not.toContain('[Error]')
    expect(resumed[1].toolArgsSeen).toEqual(['{"path":"需求.md"}', '{"path":"poster.html"}'])
    expect(resumed[1].last.messageKind).toBe('task-trigger')
    expect(resumed[1].last.content).toContain('中断')
    // 交来的话只有一份；汇报只发一次，是做完了
    expect(stored.filter(m => m.messageKind === 'thread-brief')).toHaveLength(1)
    await waitFor(() => runs.some(r => r.last.messageKind === 'thread-report'))
    const reports = runs.filter(r => r.last.messageKind === 'thread-report')
    expect(reports).toHaveLength(1)
    expect(reports[0].last.content).toContain('做海报 · 做完了')
  })

  it('等着接着跑的时候：总览里算进行中、行上写着在等什么，不显示出错；现场先撤掉，接着跑时只摆过程（没有交来的新话）', async () => {
    const { mainId, teamId } = await newTeam('等重试')
    threads.setThreadRetryDelayForTest(400)
    let calls = 0
    let release: () => void = () => {}
    threadEvents = halfDone()
    onThread = async () => {
      calls += 1
      if (calls === 1) { threadEvents = [{ type: 'tool_start', name: 'edit', toolCallId: 'e2' }]; throw new Error('Connection error.') }
      return new Promise(resolve => { release = () => resolve('做完了。') })
    }
    const turns: Array<[string, string]> = []
    const offTurns = peer.onPeerTurn((id, from) => turns.push([id, from]))
    const started = await threads.startThread({ mainId, title: '做海报', brief: '给周五活动做一张海报' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => !!record(started.threadId)?.note?.includes('自动接着做'))
    // 叫界面重载这条任务（看得到落了盘的那部分）；带着"在等着接着跑"的来源，界面据此不点亮未读
    await waitFor(() => turns.some(([id]) => id === started.threadId))
    expect(turns.filter(([id]) => id === started.threadId)).toEqual([[started.threadId, contract.THREAD_RETRY_WAIT_FROM]])
    offTurns()
    const waitingInfo = threads.listTeamThreads(teamId)[0]
    expect(waitingInfo).toMatchObject({ group: 'working', note: '连不上模型服务，1 分钟后自动接着做（第 1 次，最多 2 次）' })
    expect(waitingInfo.live).toBeUndefined()
    expect(record(started.threadId)?.outcome).toBeUndefined()
    expect(runs.some(r => r.last.messageKind === 'thread-report')).toBe(false)

    await waitFor(() => calls === 2 && threads.listTeamThreads(teamId)[0].live?.count === 1)
    const resumedInfo = threads.listTeamThreads(teamId)[0]
    expect(resumedInfo.group).toBe('working')
    expect(resumedInfo.live).toMatchObject({ brief: '', steps: [{ tool: 'edit' }] })
    expect(record(started.threadId)?.note).toBeUndefined()
    release()
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    expect(threads.listTeamThreads(teamId)[0].group).toBe('review')
  })

  it('一直连不上：隔 1 份、2 份时间各接着跑一次，都不成才标成出错、归到等你处理、汇报一次；做过的都在记录里，交来的话只有一份', async () => {
    const { mainId, teamId } = await newTeam('一直断')
    const notices: Array<{ conversationId: string; body: string }> = []
    threads.setThreadNotifier(notice => { notices.push(notice) })
    const at: number[] = []
    threadEvents = halfDone()
    onThread = async () => {
      at.push(Date.now())
      // 第二次又多做了一步才断；第三次一步都没做成
      threadEvents = at.length === 1 ? [{ type: 'tool_end', name: 'edit', toolCallId: 'e3', mcpResult: '标题已改', modelToolArgs: '{"path":"poster.html"}' }] : []
      throw new Error('read ECONNRESET')
    }
    const started = await threads.startThread({ mainId, title: '做海报', brief: '给周五活动做一张海报' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'failed')
    expect(at).toHaveLength(3)
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(20)
    expect(at[2] - at[1]).toBeGreaterThanOrEqual(40)
    expect(record(started.threadId)).toMatchObject({ outcome: 'failed', note: 'read ECONNRESET' })
    expect(threads.listTeamThreads(teamId)[0].group).toBe('waiting')
    expect(notices.filter(n => n.conversationId === started.threadId).map(n => n.body)).toEqual(['出错停了：read ECONNRESET'])

    const stored = await conv.getConversationMessages(started.threadId)
    expect(stored.map(m => m.messageKind ?? m.role)).toEqual(['thread-brief', 'assistant', 'tool', 'tool', 'assistant', 'incomplete', 'task-trigger', 'tool', 'incomplete'])
    expect(stored[6].content).toContain('[OpenPipal 自动续跑]')
    expect(stored[7]).toMatchObject({ toolName: 'edit', content: '标题已改' })
    // 第三次一步都没做成：那一句没落盘，也不再补记交来的话
    const thread = runs.filter(r => r.conversationId === started.threadId)
    expect(thread[2].last).toMatchObject({ messageKind: 'task-trigger' })
    expect(thread[2].toolArgsSeen).toEqual(['{"path":"需求.md"}', '{"path":"poster.html"}', '{"path":"poster.html"}'])

    await waitFor(() => runs.some(r => r.last.messageKind === 'thread-report'))
    const reports = runs.filter(r => r.last.messageKind === 'thread-report')
    expect(reports).toHaveLength(1)
    expect(reports[0].last.content).toContain('做海报 · 出错停了')
    expect(reports[0].last.content).toContain('任务没做完就停了：read ECONNRESET')
  })

  it('一开始就连不上（一步都没做成）：接着跑时原样再发交来的话；做成了的话记录里只有一份交来的话，没有出错记录', async () => {
    const { mainId } = await newTeam('一开始就断')
    let calls = 0
    onThread = async () => { calls += 1; if (calls === 1) throw new Error('503 Service Unavailable'); return '做完了。' }
    const started = await threads.startThread({ mainId, title: '做海报', brief: '给周五活动做一张海报' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    const thread = runs.filter(r => r.conversationId === started.threadId)
    expect(thread.map(r => r.last.messageKind)).toEqual(['thread-brief', 'thread-brief'])
    expect(thread[1].last.content).toBe(thread[0].last.content)
    expect((await conv.getConversationMessages(started.threadId)).map(m => m.messageKind ?? m.role)).toEqual(['thread-brief', 'assistant'])
  })

  it('不自动接着跑的：额度 / 鉴权类错误、认不出的错误（做过的照样落盘）；主人在等的时候停下、项目暂停、主人自己接手', async () => {
    // 额度用完：做过的落盘、标出错，只跑一次
    const quota = await newTeam('额度')
    threadEvents = halfDone()
    onThread = async () => { threadEvents = []; throw new Error('402 Insufficient Balance') }
    const q = await threads.startThread({ mainId: quota.mainId, title: '做海报', brief: '一张海报' })
    if (!q.ok) throw new Error(q.error)
    await waitFor(() => record(q.threadId)?.outcome === 'failed')
    expect(runs.filter(r => r.conversationId === q.threadId)).toHaveLength(1)
    const quotaStored = await conv.getConversationMessages(q.threadId)
    expect(quotaStored.map(m => m.messageKind ?? m.role)).toEqual(['thread-brief', 'assistant', 'tool', 'tool', 'assistant', 'incomplete'])
    expect(quotaStored[5].content).toBe('[Error] 402 Insufficient Balance')

    threads.setThreadRetryDelayForTest(400)
    const waitForRetry = async (threadId: string): Promise<void> => waitFor(() => !!record(threadId)?.note?.includes('自动接着做'))
    // 在等的时候主人点了停下
    const stopTeam = await newTeam('等的时候停下')
    onThread = async () => { throw new Error('read ECONNRESET') }
    const s = await threads.startThread({ mainId: stopTeam.mainId, title: '剪视频', brief: '剪成 30 秒' })
    if (!s.ok) throw new Error(s.error)
    await waitForRetry(s.threadId)
    expect(threads.stopThread(s.threadId)).toBe(true)
    await waitFor(() => record(s.threadId)?.outcome === 'failed')
    expect(record(s.threadId)).toMatchObject({ note: '这一轮被停下了' })
    expect(record(s.threadId)?.deliveredAt).toBeGreaterThan(0)

    // 在等的时候项目暂停了
    const pauseTeam = await newTeam('等的时候暂停')
    const p = await threads.startThread({ mainId: pauseTeam.mainId, title: '剪视频', brief: '剪成 30 秒' })
    if (!p.ok) throw new Error(p.error)
    await waitForRetry(p.threadId)
    store.setTeamStatus(pauseTeam.teamId, 'paused')
    expect(threads.stopTeamWork(pauseTeam.teamId)).toBe(1)
    await waitFor(() => record(p.threadId)?.outcome === 'failed')
    expect(record(p.threadId)).toMatchObject({ note: '项目暂停时停下了' })
    store.setTeamStatus(pauseTeam.teamId, null)

    // 在等的时候主人自己在任务里说了话（桌面入口那一轮落了盘）：不替他接着跑
    const ownerTeam = await newTeam('等的时候主人接手')
    const o = await threads.startThread({ mainId: ownerTeam.mainId, title: '剪视频', brief: '剪成 30 秒' })
    if (!o.ok) throw new Error(o.error)
    await waitForRetry(o.threadId)
    await conv.appendMessages(o.threadId, [{ id: `owner-${o.threadId}`, role: 'user', content: '我来看看', timestamp: Date.now(), messageKind: 'user' }])
    await waitFor(() => record(o.threadId)?.outcome === 'failed')
    expect(record(o.threadId)).toMatchObject({ note: '这一轮被停下了' })

    await new Promise(r => setTimeout(r, 500))
    for (const id of [s.threadId, p.threadId, o.threadId]) expect(runs.filter(r => r.conversationId === id)).toHaveLength(1)
    // 人在场的三种不惊动主对话；额度那条是普通的出错，照常汇报
    for (const id of [stopTeam.mainId, pauseTeam.mainId, ownerTeam.mainId]) expect(runs.filter(r => r.conversationId === id)).toHaveLength(0)
    expect(runs.filter(r => r.conversationId === quota.mainId).map(r => r.last.content).join('')).toContain('做海报 · 出错停了')
  })

  it('在等的时候主对话发来跟进：不再单独接着跑，由跟进那一轮带着做过的接着做、汇报一次', async () => {
    const { mainId } = await newTeam('等的时候跟进')
    threads.setThreadRetryDelayForTest(400)
    let calls = 0
    threadEvents = halfDone()
    onThread = async () => { calls += 1; threadEvents = []; if (calls === 1) throw new Error('read ECONNRESET'); return '做完了，标题也改大了。' }
    const started = await threads.startThread({ mainId, title: '做海报', brief: '给周五活动做一张海报' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => !!record(started.threadId)?.note?.includes('自动接着做'))
    expect((await threads.sendToThread({ mainId, threadId: started.threadId, text: '标题再大一点' })).ok).toBe(true)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    await new Promise(r => setTimeout(r, 500))
    const thread = runs.filter(r => r.conversationId === started.threadId)
    expect(thread).toHaveLength(2)
    expect(thread[1].last.content).toContain('[主对话交来的任务 · 做海报 · 跟进]')
    expect(thread[1].said).toEqual(expect.arrayContaining(['需求：做一张海报', '已写入 poster.html']))
    expect(runs.filter(r => r.last.messageKind === 'thread-report')).toHaveLength(1)
  })

  it('主对话处理汇报那一轮做了几步才断：汇报连同做过的落盘、只记一份；接着跑只补一句事实，主对话照常回话；那句不算主人的原话', async () => {
    const { mainId } = await newTeam('主对话断在半路')
    let calls = 0
    reportEvents = [{ type: 'tool_end', name: 'bash', toolCallId: 'm1', mcpResult: '合并好了' }]
    onReport = async () => { calls += 1; reportEvents = []; if (calls === 1) throw new Error('Connection error.'); return '海报做好了，分支也合进去了。' }
    const started = await threads.startThread({ mainId, title: '做海报', brief: '第一版' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(async () => (await conv.getConversationMessages(mainId)).some(m => m.role === 'assistant' && m.messageKind !== 'incomplete'))
    expect(calls).toBe(2)
    const stored = await conv.getConversationMessages(mainId)
    expect(stored.map(m => m.messageKind ?? m.role)).toEqual(['thread-report', 'tool', 'incomplete', 'task-trigger', 'assistant'])
    expect(stored[1]).toMatchObject({ toolName: 'bash', content: '合并好了' })
    expect(stored[3].content).toContain('[OpenPipal 自动续跑]')
    expect(record(started.threadId)?.deliveredAt).toBeGreaterThan(0)
    const mainRuns = runs.filter(r => r.conversationId === mainId)
    expect(mainRuns.map(r => r.last.messageKind)).toEqual(['thread-report', 'task-trigger'])
    expect(mainRuns[1].said).toContain('合并好了')

    // 运行时每轮开跑时把历史交给 noteOwnerWords：那句续跑提示不进主人的原话，自动化发来的照旧算
    threads.noteOwnerWords(mainId, [
      { role: 'user', content: '做一张海报', messageKind: 'user' },
      { role: 'user', content: stored[3].content, messageKind: 'task-trigger' },
      { role: 'user', content: '[自动化 · 周报]\n每周一汇总', messageKind: 'task-trigger' }
    ])
    expect(threads.ownerWordsOf(mainId)).toBe('做一张海报\n\n---\n\n[自动化 · 周报]\n每周一汇总')
  })

  it('主对话处理汇报那一轮做了几步才断、接着跑也都不成：汇报只有一份（不再补记），主对话停在那等主人', async () => {
    const { mainId } = await newTeam('主对话一直断')
    reportEvents = [{ type: 'tool_end', name: 'bash', toolCallId: 'm2', mcpResult: '看过了分支' }]
    onReport = async () => { reportEvents = []; throw new Error('Connection error.') }
    const started = await threads.startThread({ mainId, title: '做海报', brief: '第一版' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => runs.filter(r => r.conversationId === mainId).length === 3)
    await new Promise(r => setTimeout(r, 150))
    const stored = await conv.getConversationMessages(mainId)
    expect(stored.filter(m => m.messageKind === 'thread-report')).toHaveLength(1)
    expect(stored.map(m => m.messageKind ?? m.role)).toEqual(['thread-report', 'tool', 'incomplete'])
    expect(record(started.threadId)?.deliveredAt).toBeGreaterThan(0)
  })

  it('什么算临时故障：断线 / 超时 / 5xx / 限流 / 模型长时间没响应算；额度、余额、鉴权、认不出的不算', () => {
    for (const error of ['read ECONNRESET', 'Connection error.', 'fetch failed', 'Request timed out.', '503 Service Unavailable', '502 Bad Gateway', '429 Too Many Requests', 'socket hang up', 'openpipal:model-stall:300']) {
      expect(threads.isTransientModelFailure(error), error).toBe(true)
    }
    for (const error of ['402 Insufficient Balance', '401 Unauthorized', '403 Forbidden', 'insufficient_quota', 'You exceeded your current quota, please check your plan and billing details.', '余额不足', '模型服务断了', '会话上下文已达模型窗口上限，且当前历史已无可压缩空间。']) {
      expect(threads.isTransientModelFailure(error), error).toBe(false)
    }
  })
})

describe('给界面的', () => {
  it('总览列表：任务带文件夹和状态，老话题算已完成，不含主对话', async () => {
    const { mainId, teamId } = await newTeam('总览')
    const started = await threads.startThread({ mainId, title: '做海报', brief: '第一版' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    const legacy = await conv.createConversation('general', '以前的话题', undefined, undefined, 'desktop', { teamId })
    const list = threads.listTeamThreads(teamId)
    expect(list.map(t => t.id).sort()).toEqual([started.threadId, legacy.id].sort())
    expect(list.find(t => t.id === started.threadId)).toMatchObject({ title: '做海报', group: 'review', folder: started.folder })
    expect(list.find(t => t.id === started.threadId)).not.toHaveProperty('runnerId')
    expect(list.find(t => t.id === legacy.id)).toMatchObject({ title: '以前的话题', group: 'resolved', legacy: true })
    expect(threads.listTeamThreads(teamId, '没有的频道')).toEqual([])
  })

  it('成果列表可以只看任务自己的文件夹；给的文件夹不在共享文件夹里就当没给', async () => {
    const { teamId, shared } = await newTeam('成果')
    mkdirSync(join(shared, 'a任务-1111'), { recursive: true }); mkdirSync(join(shared, 'b任务-2222'), { recursive: true })
    writeFileSync(join(shared, 'a任务-1111', 'index.html'), '<title>甲</title>')
    writeFileSync(join(shared, 'b任务-2222', 'index.html'), '<title>乙</title>')
    expect(store.listTeamOutputs(teamId).map(o => o.rel)).toEqual(['a任务-1111/index.html', 'b任务-2222/index.html'])
    expect(store.listTeamOutputs(teamId, 0, Infinity, [], join(shared, 'a任务-1111')).map(o => o.rel)).toEqual(['a任务-1111/index.html'])
    expect(store.listTeamOutputs(teamId, 0, Infinity, [], join(HOME, '别处')).map(o => o.rel)).toHaveLength(2)
  })

  it('消息的拆法：交来的话只显示正文；汇报按任务拆开、不带给主对话看的那句说明；2026-12-01 之前的老消息照样拆得开', () => {
    const brief = contract.composeThreadBrief('做海报', '给周五活动做一张海报\n要竖版', '/x/shared/做海报-ab12')
    expect(brief.startsWith('[主对话交来的任务 · 做海报]')).toBe(true)
    expect(contract.parseThreadBrief(brief)).toEqual({ title: '做海报', body: '给周五活动做一张海报\n要竖版' })
    expect(contract.parseThreadBrief(contract.composeThreadFollowUp('做海报', '标题再大一点'))).toEqual({ title: '做海报 · 跟进', body: '标题再大一点' })
    expect(contract.parseThreadBrief('普通的话')).toBeNull()
    // 老任务里那条「组长交来的任务」
    expect(contract.parseThreadBrief('[组长交来的任务 · 做海报]\n第一版\n（这条任务由你负责到底，主人不在这里盯着。）')).toEqual({ title: '做海报', body: '第一版' })

    const reports = contract.composeThreadReports([
      { threadId: 't-1', title: '做海报', outcome: 'reported', text: '做好了\n\n没做：竖版' },
      { threadId: 't-2', title: '发推文', outcome: 'blocked', text: 'BLOCKED: 要账号' }
    ])
    expect(reports).toContain('[任务汇报 · 做海报 · 做完了 · 任务 id t-1]')
    expect(contract.parseThreadReports(reports)).toEqual([
      { threadId: 't-1', title: '做海报', outcomeLabel: '做完了', text: '做好了\n\n没做：竖版' },
      { threadId: 't-2', title: '发推文', outcomeLabel: '卡住了，等主人', text: 'BLOCKED: 要账号' }
    ])
    // 老汇报：标题和结果之间夹着成员名，尾巴是老措辞——成员名丢掉、尾巴照样不进正文
    const old = '[任务汇报 · 做海报 · 主刀 Pal · 做完了 · 任务 id t-9]\n做好了\n\n（以上是团队暂停期间到的任务结果，记在这里；主人让团队继续之后发话时一并考虑。）'
    expect(contract.parseThreadReports(old)).toEqual([{ threadId: 't-9', title: '做海报', outcomeLabel: '做完了', text: '做好了' }])
    expect(contract.parseThreadReply('  \nblocked: 要公众号账号\n其余好了')).toEqual({ outcome: 'blocked', note: '要公众号账号' })
    expect(contract.parseThreadReply('## 做完了\n细节…')).toEqual({ outcome: 'reported', note: '做完了' })
    // 这一行进任务列表和系统通知，都不渲染 Markdown：加粗、行内代码的记号不留
    expect(contract.parseThreadReply('**流程表做完了**，在 `流程表.md` 里。')).toEqual({ outcome: 'reported', note: '流程表做完了，在 流程表.md 里。' })
    expect(contract.threadGroup({}, false)).toBe('waiting')
    expect(contract.threadGroup({ outcome: 'reported', resolvedAt: 1 }, true)).toBe('working')
    // 汇报过了、一周没动静 → 已完成；差一点不到一周、卡住的、出错的、正在跑的都不收
    const WEEK = contract.THREAD_IDLE_RESOLVE_MS
    const now = 10 * WEEK
    expect(contract.threadGroup({ outcome: 'reported' }, false, false, now - WEEK - 1, now)).toBe('resolved')
    expect(contract.threadGroup({ outcome: 'reported' }, false, false, now - WEEK + 1000, now)).toBe('review')
    expect(contract.threadGroup({ outcome: 'reported' }, false)).toBe('review')
    expect(contract.threadGroup({ outcome: 'blocked' }, false, false, now - 5 * WEEK, now)).toBe('waiting')
    expect(contract.threadGroup({ outcome: 'failed' }, false, false, now - 5 * WEEK, now)).toBe('waiting')
    expect(contract.threadGroup({ outcome: 'reported' }, true, false, now - 5 * WEEK, now)).toBe('working')
  })

  it('汇报过了一周没动静：自动归到已完成（现算，不落盘）；卡住的不收；点重新打开就回到可以验收', async () => {
    const { mainId, teamId } = await newTeam('一周没动静')
    onThread = async run => run.last.content.includes('要账号') ? 'BLOCKED: 需要公众号的登录账号' : '做完了：成果在任务文件夹里。'
    const done = await threads.startThread({ mainId, title: '做海报', brief: '第一版' })
    const blocked = await threads.startThread({ mainId, title: '发通知', brief: '要账号才能发' })
    if (!done.ok || !blocked.ok) throw new Error('没开成')
    await waitFor(() => !!record(done.threadId)?.deliveredAt && !!record(blocked.threadId)?.deliveredAt)
    const groupOf = (id: string) => threads.listTeamThreads(teamId).find(t => t.id === id)?.group
    expect(groupOf(done.threadId)).toBe('review')
    const realNow = Date.now
    const later = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + contract.THREAD_IDLE_RESOLVE_MS + 3600_000)
    try {
      expect(groupOf(done.threadId)).toBe('resolved')
      expect(groupOf(blocked.threadId)).toBe('waiting')
      expect(record(done.threadId)?.resolvedAt).toBeUndefined()
      // 主对话用 team_thread list 看到的也是这个状态
      const tool = tools.buildOpenPipalProductTools('desktop', async () => null, { systemPrompt: '', conversationId: mainId, teamId } as never).find(t => t.name === 'team_thread')!
      expect(await text(tool, { action: 'list' })).toContain('做海报 · 已完成')
      // 重新打开 = 这条对话有了变动：回到可以验收，不用另记一笔
      expect(await threads.resolveThread(done.threadId, false)).toBe(true)
      expect(groupOf(done.threadId)).toBe('review')
    } finally {
      later.mockRestore()
    }
  })
})

describe('正在跑的任务', () => {
  it('现场：交来的话、走了几步、最近几步（带文件和是哪个帮手在做）；跑完就没有了', async () => {
    const { mainId, teamId } = await newTeam('现场')
    threadEvents = [
      { type: 'text', content: '先看一下' }, { type: 'text', content: '现有的素材。' }, { type: 'text_flush' },
      { type: 'tool_start', name: 'read', toolCallId: 'a' },
      { type: 'tool_start', name: 'write', toolCallId: 'b' },
      { type: 'tool_progress', name: 'write', path: '/x/shared/poster.html' },
      { type: 'tool_start', name: 'subagent', toolCallId: 'c' },
      { type: 'tool_progress', name: 'subagent', actor: 'verifier', childTool: 'render_artifact' }
    ]
    let release: () => void = () => {}
    onThread = () => new Promise(resolve => { release = () => resolve('做完了。') })
    const started = await threads.startThread({ mainId, title: '做海报', brief: '给周五活动做一张海报' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => threads.listTeamThreads(teamId)[0]?.live?.count === 3)
    const info = threads.listTeamThreads(teamId)[0]
    expect(info.group).toBe('working')
    expect(info.live).toMatchObject({
      brief: '给周五活动做一张海报', count: 3,
      // 它边做边说的话并成一条，排在它之后做的那一步前面
      steps: [{ text: '先看一下现有的素材。' }, { tool: 'read' }, { tool: 'write', path: '/x/shared/poster.html' }, { tool: 'render_artifact', actor: 'verifier' }]
    })
    expect(info.live?.startedAt).toBeGreaterThan(0)
    release()
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    expect(threads.listTeamThreads(teamId)[0].live).toBeUndefined()
  })

  it('主人停下它：落到「等你处理」，不惊动主对话；没在跑的任务停不了', async () => {
    const { mainId, teamId } = await newTeam('停下')
    let release: () => void = () => {}
    onThread = () => new Promise(resolve => { release = () => resolve('这句不该被当成汇报') })
    const started = await threads.startThread({ mainId, title: '剪视频', brief: '剪成 30 秒' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => runs.some(r => r.conversationId === started.threadId))
    // 跑到一半停在一张要主人同意的卡上：归到「等你处理」，带上是哪个工具
    threads.setThreadPermissionProbe(id => (id === started.threadId ? 'bash' : undefined))
    expect(threads.listTeamThreads(teamId)[0]).toMatchObject({ group: 'waiting', ask: 'bash' })
    threads.setThreadPermissionProbe(() => undefined)
    expect(threads.listTeamThreads(teamId)[0].group).toBe('working')
    expect(threads.stopThread(started.threadId)).toBe(true)
    release()
    await waitFor(() => record(started.threadId)?.outcome === 'failed')
    expect(record(started.threadId)).toMatchObject({ outcome: 'failed', note: '这一轮被停下了' })
    expect(record(started.threadId)?.deliveredAt).toBeGreaterThan(0)
    expect(threads.listTeamThreads(teamId)[0].group).toBe('waiting')
    await new Promise(r => setTimeout(r, 60))
    expect(runs.some(r => r.last.messageKind === 'thread-report')).toBe(false)
    expect(await conv.getConversationMessages(mainId)).toHaveLength(0)
    expect(threads.stopThread(started.threadId)).toBe(false)
  })

  it('任务里请的验收帮手：卡片数据（过程、用量）落进任务记录，下一轮回放给模型的仍是它当初的入参', async () => {
    const { mainId } = await newTeam('帮手卡')
    const modelArgs = JSON.stringify({ profile: 'verifier', task: '验一下海报' })
    const cardArgs = JSON.stringify({ profile: 'verifier', usage: { input: 10, output: 20, cacheRead: 300, cacheWrite: 40, turns: 3 }, modelId: 'm' })
    threadEvents = [{ type: 'tool_end', name: 'subagent', toolCallId: 'h1', mcpResult: '逐条通过', modelToolArgs: modelArgs, mcpArgs: cardArgs }]
    const started = await threads.startThread({ mainId, title: '做海报', brief: '第一版' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    const stored = (await conv.getConversationMessages(started.threadId)).find(m => m.role === 'tool')!
    expect(stored).toMatchObject({ toolName: 'subagent', content: '逐条通过', toolArgs: cardArgs, modelToolArgs: modelArgs })

    threadEvents = []
    await threads.sendToThread({ mainId, threadId: started.threadId, text: '再改一版' })
    await waitFor(() => runs.filter(r => r.conversationId === started.threadId).length === 2)
    expect(runs.filter(r => r.conversationId === started.threadId)[1].toolArgsSeen).toEqual([modelArgs])
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
  })
})

describe('要主人出面时发系统通知', () => {
  it('卡住 / 出错发在任务上，主对话处理完汇报说的话发在主对话上（标题是项目名）；正文压成一行、超过 100 字截断；通知发不出去不耽误汇报', async () => {
    const { mainId } = await newTeam('通知队')
    const notices: Array<{ conversationId: string; title: string; body: string }> = []
    threads.setThreadNotifier(notice => { notices.push(notice) })
    const ofMain = (): typeof notices => notices.filter(n => n.conversationId === mainId)
    onThread = async run => {
      if (run.last.content.includes('要账号')) return 'BLOCKED: 需要公众号的   登录账号\n其余都准备好了。'
      if (run.last.content.includes('会断')) throw new Error('模型服务断了')
      return '做完了：海报在任务文件夹里。'
    }
    onReport = async () => `海报的事有结果了 ${'长'.repeat(150)}\n第二行不进通知。`

    const blocked = await threads.startThread({ mainId, title: '发推文', brief: '要账号才能发' })
    if (!blocked.ok) throw new Error(blocked.error)
    await waitFor(() => ofMain().length === 1)
    // 按对话找，不按先后：前一条用例里还没跑完的汇报可能晚到，先落进这里的记录
    expect(notices.find(n => n.conversationId === blocked.threadId)).toEqual({ conversationId: blocked.threadId, title: '发推文', body: '卡住了，需要你：需要公众号的 登录账号' })
    expect(ofMain()[0].title).toBe('通知队')
    expect(ofMain()[0].body).toBe(`${`海报的事有结果了 ${'长'.repeat(150)}`.slice(0, 100)}…`)

    const failed = await threads.startThread({ mainId, title: '剪视频', brief: '这条会断' })
    if (!failed.ok) throw new Error(failed.error)
    await waitFor(() => ofMain().length === 2)
    expect(notices.find(n => n.conversationId === failed.threadId)).toMatchObject({ title: '剪视频', body: '出错停了：模型服务断了' })

    // 做完了的任务自己不发：等主对话看过汇报，由主对话那句话去通知
    const done = await threads.startThread({ mainId, title: '做海报', brief: '一张海报' })
    if (!done.ok) throw new Error(done.error)
    await waitFor(() => ofMain().length === 3)
    expect(notices.some(n => n.conversationId === done.threadId)).toBe(false)

    threads.setThreadNotifier(() => { throw new Error('通知中心不可用') })
    const again = await threads.startThread({ mainId, title: '再发一条', brief: '要账号才能发' })
    if (!again.ok) throw new Error(again.error)
    await waitFor(() => !!record(again.threadId)?.deliveredAt)
    expect(record(again.threadId)).toMatchObject({ outcome: 'blocked' })
  })

  it('任务停在权限卡上：同一张卡只发一次，换一张再发；不是任务的对话不发', async () => {
    const { mainId } = await newTeam('等同意队')
    const notices: Array<{ conversationId: string; title: string; body: string }> = []
    threads.setThreadNotifier(notice => { notices.push(notice) })
    let release = (): void => {}
    onThread = () => new Promise(resolve => { release = () => resolve('做完了。') })
    const started = await threads.startThread({ mainId, title: '剪视频', brief: '剪成 30 秒' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => runs.some(r => r.conversationId === started.threadId))

    threads.noteThreadPermissionChanged(started.threadId, { id: 'req-1', tool: 'bash' })
    threads.noteThreadPermissionChanged(started.threadId, { id: 'req-1', tool: 'bash' })
    threads.noteThreadPermissionChanged(started.threadId) // 这张卡有了结果：不发
    threads.noteThreadPermissionChanged(started.threadId, { id: 'req-2', tool: 'browser_click' })
    threads.noteThreadPermissionChanged(started.threadId, { id: 'req-3', tool: 'manage_team' })
    threads.noteThreadPermissionChanged(mainId, { id: 'req-4', tool: 'bash' })
    expect(notices).toEqual([
      { conversationId: started.threadId, title: '剪视频', body: '等你同意：运行一条命令' },
      { conversationId: started.threadId, title: '剪视频', body: '等你同意：在浏览器里操作' },
      { conversationId: started.threadId, title: '剪视频', body: '等你同意：用 manage_team' }
    ])
    release()
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
  })
})

describe('项目的自动化', () => {
  const manageTask = (conversationId: string, teamId: string) =>
    tools.buildOpenPipalProductTools('desktop', async () => null, { systemPrompt: '', conversationId, teamId } as never).find(t => t.name === 'manage_task')!
  const weekly = { action: 'create', name: '每周复盘', prompt: '复盘这一周', trigger_type: 'fixed', time: '09:00', days: ['mon'] }

  it('主对话里建出来的归项目、不归这条对话；list 只看这个项目的；任务对话里建的不归项目', async () => {
    const { mainId, teamId } = await newTeam('周报队')
    const other = await newTeam('别的队')
    const inMain = manageTask(mainId, teamId)
    expect(await text(inMain, { action: 'list' })).toBe('项目「周报队」还没有自动化。')
    const created = await text(inMain, weekly)
    expect(created).toContain('已创建项目「周报队」的自动化「每周复盘」')
    expect(created).toContain('它归这个项目，不归这条对话')
    expect(created).toContain('触发时它的消息会发到这条主对话')
    const [task] = taskStore.listTasks({ teamId })
    expect(task).toMatchObject({ name: '每周复盘', teamId, enabled: true })
    expect(task.workspaceId).toBeUndefined()
    expect(await text(inMain, { action: 'list' })).toContain('项目「周报队」共 1 个自动化')
    expect(await text(manageTask(other.mainId, other.teamId), { action: 'list' })).toBe('项目「别的队」还没有自动化。')

    const started = await threads.startThread({ mainId, title: '做海报', brief: '一张海报' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    expect(await text(manageTask(started.threadId, teamId), { ...weekly, name: '任务里自己的提醒' })).not.toContain('自动化「')
    expect(taskStore.listTasks({ teamId }).map(t => t.name)).toEqual(['每周复盘'])
  })

  it('到点：消息进主对话、第一行标上是哪条自动化，带着主对话的历史当协调者跑；不另开对话；项目没了就报错不跑', async () => {
    const { mainId, teamId } = await newTeam('到点队')
    await conv.appendMessages(mainId, [
      { id: 'u1', role: 'user', content: '以后每周一提醒我复盘', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: '好，建好了。', timestamp: 2 }
    ] as never)
    const before = conv.listConversationsCached().length
    const task = taskStore.createTask({ name: '每周复盘', enabled: true, role: 'general', teamId, trigger: { type: 'webhook', secret: 's' }, prompt: '复盘这一周', conversationMode: 'per-run', smartSilence: false } as never)
    onAutomation = async () => '这周做完了三件事。'
    await scheduler.executeTask(task.id)

    const run = runs.find(isAutomation)!
    expect(run.conversationId).toBe(mainId)
    expect(run.said).toEqual(['以后每周一提醒我复盘', '好，建好了。', '[自动化 · 每周复盘]\n复盘这一周'])
    expect(run.systemPrompt).toContain('这里是项目的主对话')
    const stored = (await conv.getConversationMessages(mainId)).slice(2)
    expect(stored.map(m => [m.role, m.messageKind, m.content])).toEqual([
      ['user', 'task-trigger', '[自动化 · 每周复盘]\n复盘这一周'],
      ['assistant', 'assistant', '这周做完了三件事。']
    ])
    expect(contract.parseAutomationTrigger(stored[0].content)).toEqual({ name: '每周复盘', body: '复盘这一周' })
    expect(conv.listConversationsCached()).toHaveLength(before)
    expect(taskStore.getTask(task.id)?.lastResult).toMatchObject({ status: 'success', message: '这周做完了三件事。' })

    const orphan = taskStore.createTask({ name: '没人管的', enabled: true, role: 'general', teamId: 'no-such-team', trigger: { type: 'webhook', secret: 's' }, prompt: '跑一下', conversationMode: 'per-run' } as never)
    await scheduler.executeTask(orphan.id)
    expect(runs.filter(isAutomation)).toHaveLength(1)
    expect(taskStore.getTask(orphan.id)?.lastResult).toMatchObject({ status: 'error' })
    expect(taskStore.getTask(orphan.id)?.lastResult?.message).toContain('不存在')
    expect(taskStore.getTask(orphan.id)?.lastResult?.message).not.toContain('成员')
  })

  it('主对话判断不用打扰（NO_REPLY）：主对话里什么都不留；但这一轮开了任务就照常落盘', async () => {
    const { mainId, teamId } = await newTeam('免打扰队')
    const task = taskStore.createTask({ name: '盯一下', enabled: true, role: 'general', teamId, trigger: { type: 'webhook', secret: 's' }, prompt: '看看有没有新进展', conversationMode: 'per-run' } as never)
    onAutomation = async () => 'NO_REPLY: 这周没有新进展'
    await scheduler.executeTask(task.id)
    expect(runs.find(isAutomation)?.conversationId).toBe(mainId)
    expect(await conv.getConversationMessages(mainId)).toHaveLength(0)
    expect((await conv.getConversation(mainId))?.config?.teamMain).toBe(true) // 静默不删主对话

    automationEvents = [{ type: 'tool_end', name: 'team_thread', toolCallId: 't1', mcpResult: '已开任务「查进展」', modelToolArgs: '{"action":"start"}' }]
    await scheduler.executeTask(task.id)
    const stored = await conv.getConversationMessages(mainId)
    expect(stored.map(m => m.messageKind ?? m.role)).toContain('task-trigger')
    expect(stored.some(m => m.role === 'tool' && m.toolName === 'team_thread')).toBe(true)
    // 任务卡留下，「NO_REPLY: …」那句不进对话（装机版验收时它原样露给了主人）
    expect(stored.filter(m => m.role === 'assistant')).toHaveLength(0)
  })
})

describe('删团队', () => {
  it('绑在它上面的自动化一起删、表也停掉；别的团队和不归团队的自动化不动', async () => {
    const gone = await newTeam('要删的队')
    const kept = await newTeam('留着的队')
    const base = { enabled: true, trigger: { type: 'schedule' as const, schedule: { type: 'fixed' as const, time: '09:00', days: ['mon'] } }, prompt: '复盘', conversationMode: 'per-run' as const }
    const a = taskStore.createTask({ ...base, name: '每周复盘', teamId: gone.teamId })
    const b = taskStore.createTask({ ...base, name: '周五汇总', teamId: gone.teamId, enabled: false })
    const other = taskStore.createTask({ ...base, name: '别队的复盘', teamId: kept.teamId })
    const own = taskStore.createTask({ ...base, name: '我自己的提醒' })
    scheduler.scheduleTask(a)
    expect(await store.deleteTeam(gone.teamId)).toBe(true)
    expect(scheduler.removeTeamTasks(gone.teamId)).toBe(2)
    expect(taskStore.getTask(a.id)).toBeNull()
    expect(taskStore.getTask(b.id)).toBeNull()
    expect(taskStore.getTask(other.id)?.name).toBe('别队的复盘')
    expect(taskStore.getTask(own.id)?.name).toBe('我自己的提醒')
    expect(scheduler.removeTeamTasks(gone.teamId)).toBe(0)
    taskStore.deleteTask(other.id); taskStore.deleteTask(own.id)
  })
})

describe('项目暂停 / 归档', () => {
  it('状态写在 team.md 的 status 里：列表带得出来，改别的声明不丢它，恢复就删掉这一条；认不出的值当没写', async () => {
    const { teamId } = await newTeam('状态队')
    expect(store.listTeams().find(t => t.id === teamId)?.status).toBeUndefined()
    expect(store.teamHaltReason(teamId)).toBeNull()

    store.setTeamStatus(teamId, 'paused')
    expect(store.readTeam(teamId)?.teamMd).toContain('status: paused')
    expect(store.listTeams().find(t => t.id === teamId)?.status).toBe('paused')
    expect(store.teamHaltReason(teamId)).toBe('项目「状态队」已暂停，点「继续」后才能接着做。')
    store.updateTeamMd(teamId, { name: '状态队改名' })
    expect(store.readTeam(teamId)?.status).toBe('paused')

    store.setTeamStatus(teamId, 'archived')
    expect(store.teamHaltReason(teamId)).toBe('项目「状态队改名」已归档，恢复后才能继续。')
    store.setTeamStatus(teamId, null)
    expect(store.readTeam(teamId)?.teamMd).not.toContain('status:')
    expect(store.teamHaltReason(teamId)).toBeNull()

    store.writeTeamMd(teamId, store.readTeam(teamId)!.teamMd.replace('---\n\n', 'status: napping\n---\n\n'))
    expect(store.readTeam(teamId)?.status).toBeUndefined()
    expect(store.teamHaltReason(teamId)).toBeNull()
    expect(store.teamHaltReason('no-such-team')).toBeNull()
  })

  it('在云端电脑上（或正在搬）：本机这份一律停着，不看 status——谁把 status 清掉了也一样；团队列表带着这一项', async () => {
    const { teamId } = await newTeam('云端队')
    const hosts = await import('../../src/main/cloud-hosts-store')
    hosts.setTeamMoving(teamId, true)
    expect(store.listTeams().find(t => t.id === teamId)?.cloud).toBe('moving')
    expect(store.teamHaltReason(teamId)).toContain('在云端电脑上跑')
    hosts.setTeamMoving(teamId, false)
    hosts.updateCloudHost(teamId, () => ({ machineId: 'm1', host: '3032-m1.e2b.app', passcode: 'P', ready: true }))
    store.setTeamStatus(teamId, null)
    expect(store.teamHaltReason(teamId)).toBe('项目「云端队」在云端电脑上跑，本机这份停着；要在这台电脑上用，先搬回本机。')
    expect(store.listTeams().find(t => t.id === teamId)?.cloud).toEqual({ url: 'https://3032-m1.e2b.app', ready: true })
    hosts.updateCloudHost(teamId, () => undefined)
    expect(store.teamHaltReason(teamId)).toBeNull()
    expect(store.listTeams().find(t => t.id === teamId)?.cloud).toBeUndefined()
  })

  it('按下暂停：正在跑的任务和排着队的跟进都停下，落到「等你处理」，不惊动主对话；不能再开任务、发跟进；恢复后照常', async () => {
    const { mainId, teamId } = await newTeam('暂停队')
    const releases: Array<() => void> = []
    onThread = () => new Promise(resolve => { releases.push(() => resolve('这句不该被当成汇报')) })
    const started = await threads.startThread({ mainId, title: '剪视频', brief: '剪成 30 秒' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => runs.some(r => r.conversationId === started.threadId))
    // 同一条任务后面又排了一条跟进：停的时候两轮都得停（stopThread 只认最新排进来的那一轮）
    expect((await threads.sendToThread({ mainId, threadId: started.threadId, text: '再加个片尾' })).ok).toBe(true)

    store.setTeamStatus(teamId, 'paused')
    expect(threads.stopTeamWork(teamId)).toBe(1)
    releases.forEach(release => release())
    await waitFor(() => record(started.threadId)?.outcome === 'failed' && threads.listTeamThreads(teamId)[0].group === 'waiting')
    expect(record(started.threadId)).toMatchObject({ outcome: 'failed', note: '项目暂停时停下了' })
    await new Promise(r => setTimeout(r, 80))
    expect(runs.filter(r => r.conversationId === started.threadId)).toHaveLength(1) // 排着的那条跟进没有开跑
    expect(runs.some(r => r.last.messageKind === 'thread-report')).toBe(false)
    expect(await conv.getConversationMessages(mainId)).toHaveLength(0)

    const refused = await threads.startThread({ mainId, title: '做海报', brief: '一张海报' })
    expect(refused).toEqual({ ok: false, error: '项目「暂停队」已暂停，点「继续」后才能接着做。' })
    expect(await threads.sendToThread({ mainId, threadId: started.threadId, text: '继续剪' })).toMatchObject({ ok: false, error: expect.stringContaining('已暂停') })
    expect(threads.stopTeamWork(teamId)).toBe(0)

    store.setTeamStatus(teamId, null)
    onThread = async () => '做完了：视频在任务文件夹里。'
    expect((await threads.sendToThread({ mainId, threadId: started.threadId, text: '继续剪' })).ok).toBe(true)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    await waitFor(() => runs.some(r => r.last.messageKind === 'thread-report'))
  })

  it('暂停期间到的汇报只记进主对话，不让主对话跑一轮；别的对话发来的、排队排到的无人值守回合也不跑', async () => {
    const { mainId, teamId } = await newTeam('记一笔队')
    let release: () => void = () => {}
    onThread = () => new Promise(resolve => { release = () => resolve('做完了：海报在任务文件夹里。') })
    const started = await threads.startThread({ mainId, title: '做海报', brief: '一张海报' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => runs.some(r => r.conversationId === started.threadId))
    // 只改声明、不去停（任务恰好在按下暂停的同时做完，就是这个情形）
    store.setTeamStatus(teamId, 'paused')
    release()
    await waitFor(async () => (await conv.getConversationMessages(mainId)).length === 1)
    const [noted] = await conv.getConversationMessages(mainId)
    expect(noted.messageKind).toBe('thread-report')
    expect(noted.content).toContain('做完了：海报在任务文件夹里。')
    expect(noted.content).toContain('项目暂停期间到的任务结果')
    expect(record(started.threadId)).toMatchObject({ outcome: 'reported' })
    await waitFor(() => !!record(started.threadId)?.deliveredAt)
    expect(runs.some(r => r.last.messageKind === 'thread-report')).toBe(false)

    const before = runs.length
    const direct = await peer.runHeadlessTurn({ conversationId: mainId, content: '有人吗', messageKind: 'peer', ownerId: 'peer:x', timeoutMs: 5000, timeoutMessage: '超时', failureCode: 'X' })
    expect(direct).toEqual({ ok: false, error: '项目「记一笔队」已暂停，点「继续」后才能接着做。', aborted: false })
    expect(runs).toHaveLength(before)
  })

  it('项目的自动化：停着时到点不跑、不记成出错，定时的照排下一次；归档同样；恢复后照常跑', async () => {
    const { mainId, teamId } = await newTeam('自动化停着队')
    const task = taskStore.createTask({ name: '每周复盘', enabled: true, role: 'general', teamId, trigger: { type: 'schedule', schedule: { type: 'fixed', time: '09:00', days: ['mon'] } }, prompt: '复盘这一周', conversationMode: 'per-run', smartSilence: false } as never)
    for (const status of ['paused', 'archived'] as const) {
      store.setTeamStatus(teamId, status)
      await scheduler.executeTask(task.id)
      expect(runs.filter(isAutomation)).toHaveLength(0)
      expect(taskStore.getTask(task.id)?.lastResult).toBeUndefined()
      expect(taskStore.getTask(task.id)?.nextRun).toBeGreaterThan(Date.now())
    }
    expect(await conv.getConversationMessages(mainId)).toHaveLength(0)

    store.setTeamStatus(teamId, null)
    await scheduler.executeTask(task.id)
    expect(runs.filter(isAutomation)).toHaveLength(1)
    expect(taskStore.getTask(task.id)?.lastResult).toMatchObject({ status: 'success' })
    scheduler.unscheduleTask(task.id)
  })

  it('主对话里的那一轮也停得下来：stopTeamWork 中止它，执行权照常放开', async () => {
    const { mainId, teamId } = await newTeam('主对话停下队')
    let release: () => void = () => {}
    onThread = () => new Promise(resolve => { release = () => resolve('主对话还在说') })
    const turn = peer.runHeadlessTurn({ conversationId: mainId, content: '排一下下周的活', messageKind: 'peer', ownerId: 'peer:x', timeoutMs: 5000, timeoutMessage: '超时', failureCode: 'X' })
    await waitFor(() => runs.some(r => r.conversationId === mainId))
    store.setTeamStatus(teamId, 'paused')
    expect(threads.stopTeamWork(teamId)).toBe(1)
    release()
    expect(await turn).toMatchObject({ ok: false, aborted: true })
    expect(coordinator.getConversationExecution(mainId)).toBeUndefined()
    expect(await conv.getConversationMessages(mainId)).toHaveLength(0)
  })
})

describe('主人的原话进验收', () => {
  const said = (content: string, messageKind?: string) => ({ role: 'user', content, ...(messageKind ? { messageKind } : {}) })
  const peekTeam = (id: string) => conv.listConversationsCached().find(c => c.id === id)?.teamId

  it('开任务时代码从主对话取主人的原话存进任务记录：不含任务汇报和隐藏上下文；不是主对话的不记', async () => {
    const { mainId, teamId } = await newTeam('原话')
    threads.noteOwnerWords(mainId, [
      // 真实落盘的主人消息带 messageKind 'user'（2026-12-05 真模型那趟就是漏在这：只认没标种类的，一句都没记上）
      said('做一个记账网页，要能导出 CSV，金额保留两位小数', 'user'),
      { role: 'assistant', content: '好的，我先问几个问题', messageKind: 'assistant' },
      said('[任务汇报] 第一版做好了', 'thread-report'),
      said('当前时间 …', 'runtime-context'),
      said('[自动化 · 周报] 每周一汇总上周开销', 'task-trigger'),
      said('对，另外要有暗色模式')
    ])
    const started = await threads.startThread({ mainId, title: '记账网页', brief: '做一个记账网页' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    const ask = record(started.threadId)?.ownerWords ?? ''
    expect(ask).toContain('导出 CSV')
    expect(ask).toContain('暗色模式')
    expect(ask).toContain('每周一汇总上周开销')
    expect(ask.indexOf('导出 CSV')).toBeLessThan(ask.indexOf('暗色模式'))
    expect(ask).not.toContain('第一版做好了')
    expect(ask).not.toContain('当前时间')

    // 任务对话、别的项目的主对话开跑时记下的话，不会串进这个项目开的任务
    threads.noteOwnerWords(started.threadId, [said('我是任务里的话')])
    const other = await newTeam('原话-别的项目')
    threads.noteOwnerWords(other.mainId, [said('别的项目的事')])
    const second = await threads.startThread({ mainId, title: '记账网页二', brief: '再做一个' })
    if (!second.ok) throw new Error(second.error)
    await waitFor(() => record(second.threadId)?.outcome === 'reported')
    expect(record(second.threadId)?.ownerWords).toBe(ask)
    expect(peekTeam(second.threadId)).toBe(teamId)
  })

  it('跟进时并进主人新说的话，不重复；开跑清结果时原话留着', async () => {
    const { mainId } = await newTeam('原话跟进')
    threads.noteOwnerWords(mainId, [said('做一张活动海报，标题写「秋游」')])
    const started = await threads.startThread({ mainId, title: '海报', brief: '做海报' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    threads.noteOwnerWords(mainId, [said('做一张活动海报，标题写「秋游」'), said('日期改成 10 月 12 日')])
    await threads.sendToThread({ mainId, threadId: started.threadId, text: '日期改成 10 月 12 日' })
    await waitFor(() => runs.filter(r => r.conversationId === started.threadId).length === 2 && record(started.threadId)?.outcome === 'reported')
    const ask = record(started.threadId)?.ownerWords ?? ''
    expect(ask.match(/秋游/g)).toHaveLength(1)
    expect(ask).toContain('10 月 12 日')
  })

  it('任务请验收帮手：委派说明后面由代码接上原话和对原话的规矩；改代码的任务再接上分支和起点；请别的帮手不接', async () => {
    const { mainId, teamId } = await newTeam('原话验收')
    threads.noteOwnerWords(mainId, [said('导出要支持 Excel')])
    const started = await threads.startThread({ mainId, title: '导出', brief: '做导出' })
    if (!started.ok) throw new Error(started.error)
    await waitFor(() => record(started.threadId)?.outcome === 'reported')
    const subagent = tools.buildOpenPipalProductTools('scheduler', async () => null, { systemPrompt: '', conversationId: started.threadId, teamId } as never).find(t => t.name === 'subagent')!
    childTasks.length = 0
    await text(subagent as never, { profile: 'verifier', task: '验 ACCEPTANCE.md 第 1–5 条' })
    expect(childTasks[0]).toMatch(/^验 ACCEPTANCE\.md 第 1–5 条/)
    expect(childTasks[0]).toContain('导出要支持 Excel')
    expect(childTasks[0]).toContain('标准漏了')
    expect(childTasks[0]).not.toContain('这是改代码的任务')

    // 改代码的任务（记录里有 repo）：分支和起点一起给
    await conv.mutateConversationConfig(started.threadId, c => ({ ...c, teamThread: { ...c.teamThread!, repo: { root: '/r', dir: '/r-copy', branch: 'task/abcd1234', base: 'f'.repeat(40) } } }))
    childTasks.length = 0
    await text(subagent as never, { profile: 'verifier', task: '验' })
    expect(childTasks[0]).toContain('task/abcd1234')
    expect(childTasks[0]).toContain(`git -C /r-copy diff ${'f'.repeat(40)}`)

    // 不是验收帮手 / 不是任务：原样
    const profiles = (await import('../../src/main/subagent-manager')).listSubagentProfiles(true).map(p => p.name).filter(n => n !== 'verifier')
    if (profiles[0]) {
      childTasks.length = 0
      await text(subagent as never, { profile: profiles[0], task: '查资料' })
      expect(childTasks[0]).toBe('查资料')
    }
    // 主对话自己请验收帮手：也接上原话（主对话没有仓库副本，不接分支）；没有标准时以原话为准
    const mainFacts = threads.verifierFacts(mainId)
    expect(mainFacts).toContain('导出要支持 Excel')
    expect(mainFacts).toContain('这次没有 ACCEPTANCE.md 时')
    expect(mainFacts).not.toContain('这是改代码的任务')
    // 人直接在项目里开的老话题：开跑时记下的主人原话同样接上
    const legacy = await conv.createConversation('general', '老话题', undefined, undefined, 'desktop', { teamId })
    threads.noteOwnerWords(legacy.id, [said('海报改成竖版')])
    expect(threads.verifierFacts(legacy.id)).toContain('海报改成竖版')
    // 不是项目对话：不记、原样
    const plain = await conv.createConversation('general', '普通对话')
    threads.noteOwnerWords(plain.id, [said('不相干的话')])
    expect(threads.verifierFacts(plain.id)).toBe('')
  })
})
