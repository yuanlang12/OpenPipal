/**
 * 组建项目（设计稿 §7；所有者 2026-12-01：项目里没有成员和组长，一个项目就是一个 AI）：
 *   - foundTeam：不再造组长 Pal，只建一个章程空着的「新项目」；主对话的提示词据此先聊清楚这个项目
 *   - 项目对话里 manage_team 只有 show / rename / set_charter；只给主人在场的桌面 / 远程面，任务里没有
 *   - 普通对话里同名工具只有「组建」：名字 + 章程，不建 Pal
 *   - 项目对话里的 subagent 和普通对话一样选档位；新的内置档位 verifier 会补种到老安装里
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'openpipal-team-founding-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
const DATA = join(HOME, '.openpipal')
const convs = vi.hoisted(() => new Map<string, Record<string, unknown>>())
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => HOME } }))
vi.mock('../../src/main/mcp-manager', () => ({ listMcpSkillDirs: () => [], getMcpToolIndex: () => '', hasVisibleMcpServer: () => false }))
vi.mock('../../src/main/conversation-service', () => ({ peekConversation: (id: string) => convs.get(id) ?? null, listConversationsCached: () => [], updateConversationConfig: async () => true }))

const EXISTING = 'pal-old-0000-4000-8000-000000000001'
mkdirSync(join(DATA, 'agents', EXISTING), { recursive: true })
writeFileSync(join(DATA, 'agents', EXISTING, 'meta.json'), JSON.stringify({ id: EXISTING, name: '出题 Pal', icon: '📝', description: '出题', createdAt: 1, updatedAt: 1 }), 'utf8')
writeFileSync(join(DATA, 'agents', EXISTING, 'agent.md'), '# 出题 Pal\n', 'utf8')

const store = await import('../../src/main/team-store')
const tools = await import('../../src/main/openpipal-product-tools')
const subagents = await import('../../src/main/subagent-manager')
afterAll(() => rmSync(HOME, { recursive: true, force: true }))

const agentIds = (): string[] => readdirSync(join(DATA, 'agents')).sort()
const teamToolsFor = (opts: { teamId: string; conversationId?: string; source?: 'desktop' | 'remote' | 'scheduler' | 'acp' }) =>
  tools.buildOpenPipalProductTools(opts.source ?? 'desktop', async () => null, { systemPrompt: '', teamId: opts.teamId, conversationId: opts.conversationId ?? 'conv-1' } as never)
const manageTeamFor = (opts: { teamId: string; conversationId?: string; source?: 'desktop' | 'remote' | 'scheduler' | 'acp' }) =>
  teamToolsFor(opts).find(t => t.name === 'manage_team')
const run = async (tool: any, params: Record<string, unknown>): Promise<string> => {
  const result = await tool.execute('call', params)
  return (result as { content: Array<{ text: string }> }).content[0].text
}

describe('组建项目', () => {
  it('foundTeam：不建 Pal；叫「新项目」、章程为空、team.md 里没有 lead / members；主对话先聊清楚这个项目', () => {
    const before = agentIds()
    const team = store.foundTeam()
    expect(agentIds()).toEqual(before)
    expect(team.name).toBe('新项目')
    expect(team.charter).toBe('')
    expect(team).not.toHaveProperty('lead')
    expect(readFileSync(join(team.dir, 'team.md'), 'utf8')).not.toMatch(/^(lead|members):/m)
    const scope = store.resolveTeamScope(team.id)!
    expect(store.isTeamBlank(scope)).toBe(true)
    // 主对话：空项目也照主对话的规矩走——带着活来的，在这里做还是开任务由它自己判
    const coordinator = store.buildTeamPromptLayer(scope, 'coordinator')
    expect(coordinator).toContain('项目刚建好，章程还是空的')
    expect(coordinator).toContain('在这里直接做，或者用 `team_thread` 的 start 开成任务')
    expect(coordinator).not.toContain('别在这条主对话里自己把活做掉')
    expect(store.foundTeam({ name: ' 物理教研 ', charter: '教案按新课标写。' })).toMatchObject({ name: '物理教研', charter: '教案按新课标写。' })
    expect(agentIds()).toEqual(before)
  })

  it('manage_team：项目对话（任务除外）在桌面 / 远程面才有，只有看、改名、写章程；普通对话里只有「组建」；scheduler 面都没有', () => {
    const team = store.foundTeam()
    const actionsOf = (tool: any): string => JSON.stringify(tool.parameters)
    const inTopic = manageTeamFor({ teamId: team.id })!
    expect(inTopic).toBeDefined()
    for (const action of ['show', 'rename', 'set_charter']) expect(actionsOf(inTopic)).toContain(action)
    for (const gone of ['create_member', 'add_member', 'remove_member', 'set_lead', 'look', 'pal_id']) expect(actionsOf(inTopic)).not.toContain(gone)
    expect(manageTeamFor({ teamId: team.id, source: 'remote' })).toBeDefined()
    expect(manageTeamFor({ teamId: team.id, source: 'scheduler' })).toBeUndefined()
    // 主对话里有（主人在场时）；任务里没有——任务里的章程不能在没人看的时候漂
    convs.set('main-1', { id: 'main-1', teamId: team.id, config: { teamMain: true } })
    convs.set('task-1', { id: 'task-1', teamId: team.id, config: { teamThread: { parent: 'main-1' } } })
    expect(manageTeamFor({ teamId: team.id, conversationId: 'main-1' })).toBeDefined()
    expect(manageTeamFor({ teamId: team.id, conversationId: 'task-1' })).toBeUndefined()
    // 普通对话里同名工具只有「组建」一个动作；scheduler 面连这个也没有
    const plain = tools.buildOpenPipalProductTools('desktop', async () => null, { systemPrompt: '', conversationId: 'conv-1' } as never)
    const plainTool = plain.find(t => t.name === 'manage_team')!
    expect(actionsOf(plainTool)).toContain('found')
    expect(actionsOf(plainTool)).not.toContain('set_charter')
    const headless = tools.buildOpenPipalProductTools('scheduler', async () => null, { systemPrompt: '', conversationId: 'conv-1' } as never)
    expect(headless.find(t => t.name === 'manage_team')).toBeUndefined()
  })

  it('普通对话里组建：名字 + 章程，不建 Pal，参数里没有成员；结果带 foundedTeam 给卡片', async () => {
    const plain = tools.buildOpenPipalProductTools('desktop', async () => null, { systemPrompt: '', conversationId: 'conv-2' } as never)
    const tool = plain.find(t => t.name === 'manage_team')! as any
    const schema = JSON.stringify(tool.parameters)
    expect(schema).not.toContain('members')
    expect(schema).not.toContain('pals')
    const before = agentIds()
    const result = await tool.execute('call', { action: 'found', name: '小镇项目', charter: '先策划后开发。' })
    expect(agentIds()).toEqual(before)
    const founded = result.details.args.foundedTeam
    expect(founded).toEqual({ id: founded.id, name: '小镇项目' })
    const team = store.readTeam(founded.id)!
    expect(team.name).toBe('小镇项目')
    expect(team.charter).toContain('先策划后开发')
    expect(result.content[0].text).toContain('项目「小镇项目」已建好')
    expect(store.isTeamBlank(store.resolveTeamScope(team.id)!)).toBe(false)
    expect(await run(tool, { action: 'found', name: ' ' })).toContain('请给项目名')
  })

  it('普通对话里组建时带上主人要做的事：卡片拿到 firstTask（点「开始做」不用再说一遍）；没说就没有', async () => {
    const plain = tools.buildOpenPipalProductTools('desktop', async () => null, { systemPrompt: '', conversationId: 'conv-4' } as never)
    const tool = plain.find(t => t.name === 'manage_team')! as any
    const withTask = await tool.execute('call', { action: 'found', name: '带活的组', first_task: ' 做一款 5×5 的小镇游戏 ' })
    expect(withTask.details.args.foundedTeam.firstTask).toBe('做一款 5×5 的小镇游戏')
    expect(withTask.content[0].text).toContain('开始做')
    // 带着活来却没写章程：章程至少写上目标，主对话不会把它当成空项目
    expect(store.readTeam(withTask.details.args.foundedTeam.id)!.charter).toContain('做一款 5×5 的小镇游戏')
    const bare = await tool.execute('call', { action: 'found', name: '只建不做的组' })
    expect(bare.details.args.foundedTeam.firstTask).toBeUndefined()
  })

  it('共享文件夹的产物清单：子目录里的也列、跳过 node_modules 和点文件、按时间筛、路径出不了团队目录', () => {
    const team = store.foundTeam({ name: '产物组' })
    const shared = store.readTeam(team.id)!.sharedDir
    mkdirSync(join(shared, 'game', 'art'), { recursive: true })
    mkdirSync(join(shared, 'node_modules', 'x'), { recursive: true })
    writeFileSync(join(shared, 'game', 'index.html'), '<html></html>')
    writeFileSync(join(shared, 'game', 'art', 'farm.svg'), '<svg/>')
    writeFileSync(join(shared, 'node_modules', 'x', 'index.js'), '')
    writeFileSync(join(shared, '.hidden'), '')
    expect(store.listTeamOutputs(team.id).map(f => f.rel)).toEqual(['game/art/farm.svg', 'game/index.html'])
    expect(store.getTeamDetail(team.id)!.sharedFiles).toEqual(['game/art/farm.svg', 'game/index.html'])
    expect(store.listTeamOutputs(team.id, Date.now() + 60_000)).toEqual([])
    // 一轮一个时间窗：截止时刻之前没改过的不算这一轮的；带绝对路径和网页标题（成果卡拿标题当名字）
    expect(store.listTeamOutputs(team.id, 0, Date.now() - 60_000)).toEqual([])
    writeFileSync(join(shared, 'game', 'index.html'), '<html><head><title> 麦田小镇 </title></head></html>')
    expect(store.listTeamOutputs(team.id).find(f => f.rel === 'game/index.html')).toMatchObject({ path: join(shared, 'game', 'index.html'), title: '麦田小镇' })
    // 「作品」页：只列成果（网页入口，名字用标题），零件和过程文件不列
    writeFileSync(join(shared, 'ACCEPTANCE.md'), '# 完成标准')
    expect(store.listTeamDeliverables().filter(item => item.workspaceName === '产物组')).toMatchObject([{ name: '麦田小镇', path: join(shared, 'game', 'index.html'), ext: 'html', scope: 'team' }])
    expect(store.resolveTeamPath(team.id, 'shared/game/index.html')).toBe(join(shared, 'game', 'index.html'))
    expect(store.resolveTeamPath(team.id, '../../config.json')).toBeNull()
    expect(store.resolveTeamPath(team.id, 'shared/nope.html')).toBeNull()
  })

  it('边聊边落：改名、写章程、看现状；名单那些动作不认；改名不碰任何 Pal', async () => {
    const team = store.foundTeam()
    const tool = manageTeamFor({ teamId: team.id })!
    const before = agentIds()
    expect(await run(tool, { action: 'rename', name: '物理教研组' })).toContain('项目已改名为「物理教研组」')
    expect(store.readTeam(team.id)!.name).toBe('物理教研组')
    expect(await run(tool, { action: 'rename', name: ' ' })).toContain('请给项目名')

    await run(tool, { action: 'set_charter', charter: '教案按新课标写。\n练习题先出后审。' })
    expect(store.readTeam(team.id)!.charter).toBe('教案按新课标写。\n练习题先出后审。')
    expect(store.readTeam(team.id)!.handoffBudget).toBe(store.DEFAULT_HANDOFF_BUDGET)

    for (const action of ['create_member', 'add_member', 'remove_member', 'set_lead']) {
      expect(await run(tool, { action, name: '批改 Pal', persona: '批作业', pal_id: EXISTING })).toContain(`未知 action: ${action}`)
    }
    expect(agentIds()).toEqual(before)

    const shown = await run(tool, { action: 'show' })
    expect(shown).toContain('项目「物理教研组」')
    expect(shown).toContain('教案按新课标写。')
    expect(shown).not.toContain('成员')
    expect(store.isTeamBlank(store.resolveTeamScope(team.id)!)).toBe(false)
  })

  it('项目对话里的 subagent 和普通对话一样选档位（verifier 补种进老安装）；主对话也有 subagent（2026-12-05 起）', () => {
    // 老安装：台账里已经记着别的内置档位，verifier 是这一版新加的
    mkdirSync(join(DATA, 'subagents'), { recursive: true })
    writeFileSync(join(DATA, 'subagents', '.seeded'), 'advisor.md\nartifact-reviewer.md\nexecutor.md\nexplorer.md\nresearcher.md\nthinker.md\n', 'utf8')
    subagents.initSubagents()
    expect(existsSync(join(DATA, 'subagents', 'verifier.md'))).toBe(true)
    expect(readFileSync(join(DATA, 'subagents', '.seeded'), 'utf8')).toContain('verifier.md')
    const verifier = subagents.getSubagentProfile('verifier')!
    expect(verifier.tools).toEqual(['render_artifact', 'read', 'bash'])
    expect(verifier.maxTurns).toBe(30)
    expect(verifier.systemPrompt).toContain('只验，不改')

    const team = store.foundTeam()
    convs.set('task-2', { id: 'task-2', teamId: team.id, config: { teamThread: { parent: 'main-2' } } })
    const subagent = teamToolsFor({ teamId: team.id, conversationId: 'task-2' }).find(t => t.name === 'subagent')!
    const schema = subagent.parameters as unknown as { properties: Record<string, unknown>; required?: string[] }
    expect(schema.properties.pal).toBeUndefined()
    expect(schema.required).toContain('profile')
    expect(subagent.description).toContain('verifier: 项目里的独立验收帮手')
    expect(subagent.description).toContain(`这条对话一轮最多请 ${store.DEFAULT_HANDOFF_BUDGET} 次子 agent`)
    // 项目专用的档位不混进普通对话：别的 Pal 看不到它，也请不动它
    // （这份安装里只剩 verifier 这一个档位，所以普通对话里连 subagent 都没有）
    expect(teamToolsFor({ conversationId: 'plain-verifier' }).some(t => t.name === 'subagent')).toBe(false)
    expect(subagents.listSubagentProfiles().map(p => p.name)).not.toContain('verifier')
    expect(subagents.listSubagentProfiles(true).map(p => p.name)).toContain('verifier')
    // 主对话自己也做活：有 team_thread，也有 subagent（同一份档位和预算）
    convs.set('main-2', { id: 'main-2', teamId: team.id, config: { teamMain: true } })
    const mainTools = teamToolsFor({ teamId: team.id, conversationId: 'main-2' })
    expect(mainTools.map(t => t.name)).toContain('team_thread')
    expect(mainTools.find(t => t.name === 'subagent')?.description).toContain(`这条对话一轮最多请 ${store.DEFAULT_HANDOFF_BUDGET} 次子 agent`)
    // 项目里的对话不给跨会话工具（以前由 Pal 跑、本来就拿不到）
    expect(mainTools.map(t => t.name)).not.toContain('conversations')
  })

  it('updateTeamMd 保留没动的声明（handoff-budget，老团队的 lead / members）', () => {
    const team = store.foundTeam()
    writeFileSync(join(team.dir, 'team.md'), ['---', 'name: 保留', `lead: ${EXISTING}`, `members: ${EXISTING}`, 'tier: auto', 'handoff-budget: off', '---', ''].join('\n'), 'utf8')
    store.updateTeamMd(team.id, { charter: '章程' })
    const after = store.readTeam(team.id)!
    expect(after.handoffBudget).toBe('off')
    expect(after.charter).toBe('章程')
    expect(after.name).toBe('保留')
    expect(after.teamMd).toContain(`lead: ${EXISTING}`)
  })
})
