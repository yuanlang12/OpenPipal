/**
 * 项目对话的交付卡关（team-acceptance.ts）：文件式开关 + 只在这一轮自己动过文件、出过成品时生效。
 * 2026-12-05 起判据只有一条：主人原话里的每一点，要么有真跑过的依据，要么明说没验 / 没做；ACCEPTANCE.md 可选，验收帮手不是必须的。
 * 主对话也过，成品只认不在任何任务文件夹（和代码仓库）里的。
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'openpipal-team-acceptance-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => HOME } }))
vi.mock('../../src/main/mcp-manager', () => ({ listMcpSkillDirs: () => [], getMcpToolIndex: () => '', hasVisibleMcpServer: () => false }))
vi.mock('../../src/main/conversation-service', () => ({ peekConversation: () => null, listConversationsCached: () => [], updateConversationConfig: async () => true }))

const store = await import('../../src/main/team-store')
const { ACCEPTANCE_FILE, buildAcceptanceHint, teamAcceptanceGoal } = await import('../../src/main/team-acceptance')
afterAll(() => rmSync(HOME, { recursive: true, force: true }))

const TURN_START = Date.now()
const touch = (file: string, at: number): void => utimesSync(file, at / 1000, at / 1000)
/** 这一轮调过的工具 */
const turn = (tools: string[], extra: { topicStartedAt?: number } = {}) => ({ startedAt: TURN_START, toolCalls: tools.map(toolName => ({ toolName })), ...extra })
const WROTE = turn(['write'])

describe('团队话题的交付卡关', () => {
  it('出了成品、没写 ACCEPTANCE.md：照样检查，但只拿主人原话对依据——不因为没写标准打回，也不要求必须是验收帮手验的', () => {
    const team = store.foundTeam({ name: '没标准的组' })
    const shared = store.readTeam(team.id)!.sharedDir
    writeFileSync(join(shared, 'index.html'), '<html></html>')
    const goal = teamAcceptanceGoal(team.id, { ...WROTE, ownerWords: '做一个能记分的打地鼠，手机上也能玩' })!
    expect(goal.status).toBe('active')
    expect(goal.maxTurns).toBe(3)
    expect(goal.text).toContain('主人的原话')
    expect(goal.text).toContain('做一个能记分的打地鼠，手机上也能玩')
    expect(goal.text).toContain('要么有真跑过 / 真打开用过的依据')
    expect(goal.text).toContain('要么明说这一点没验 / 没做')
    expect(goal.text).toContain('比原话少做的部分')
    expect(goal.text).not.toContain('还没有 ACCEPTANCE.md')
    expect(goal.text).not.toContain('5–9')
    expect(goal.text).not.toContain('不是作者的验收帮手')
    expect(goal.text).not.toMatch(/\n完成标准（/)
    // 评测对照用的总开关：关掉后同样的情形不卡（跑"团队不带卡关"那一组）
    process.env.OPENPIPAL_TEAM_ACCEPTANCE = 'off'
    try { expect(teamAcceptanceGoal(team.id, WROTE)).toBeUndefined() } finally { delete process.env.OPENPIPAL_TEAM_ACCEPTANCE }
  })

  it('只写了笔记 / 清单这类不算成品：不卡；主人在第一行写「免验收」：不卡', () => {
    const notes = store.foundTeam({ name: '只记笔记的组' })
    writeFileSync(join(store.readTeam(notes.id)!.sharedDir, 'notes.md'), '# 会议记录')
    expect(teamAcceptanceGoal(notes.id, WROTE)).toBeUndefined()
    const optOut = store.foundTeam({ name: '不要验收的组' })
    const shared = store.readTeam(optOut.id)!.sharedDir
    writeFileSync(join(shared, ACCEPTANCE_FILE), '免验收\n这个团队只做草稿')
    writeFileSync(join(shared, 'index.html'), '<html></html>')
    expect(teamAcceptanceGoal(optOut.id, WROTE)).toBeUndefined()
    expect(teamAcceptanceGoal(optOut.id, turn(['create_artifact']))).toBeUndefined()
  })

  it('有标准但这一轮没出成品（只写了标准本身、或成品是以前的）：不卡', () => {
    const team = store.foundTeam({ name: '只定标准的组' })
    const shared = store.readTeam(team.id)!.sharedDir
    writeFileSync(join(shared, ACCEPTANCE_FILE), '1. 能开始游戏\n2. 刷新后进度还在')
    mkdirSync(join(shared, 'game'))
    writeFileSync(join(shared, 'game', 'index.html'), '<html></html>')
    touch(join(shared, 'game', 'index.html'), TURN_START - 3_600_000)
    // 验收员的截图（qa-*.png）是过程文件，不算成品
    writeFileSync(join(shared, 'qa-start.png'), 'png')
    expect(teamAcceptanceGoal(team.id, WROTE)).toBeUndefined()
  })

  it('有标准 + 这一轮动过共享文件夹里的成品：给出只活这一轮的目标，标准原文在里面', () => {
    const team = store.foundTeam({ name: '做游戏的组' })
    const shared = store.readTeam(team.id)!.sharedDir
    writeFileSync(join(shared, ACCEPTANCE_FILE), '1. 能开始游戏\n2. 刷新后进度还在')
    writeFileSync(join(shared, 'index.html'), '<html></html>')
    const goal = teamAcceptanceGoal(team.id, turn(['bash'], { topicStartedAt: TURN_START - 60_000 }))!
    expect(goal.status).toBe('active')
    expect(goal.turnsUsed).toBe(0)
    expect(goal.text).toContain(`完成标准（${ACCEPTANCE_FILE}）`)
    expect(goal.text).toContain('刷新后进度还在')
    expect(goal.text).toContain('只按主人的原话判')
    expect(goal.text).not.toContain('不是作者的验收帮手')
  })

  it('成品直接出在对话里（预览 / 文档 / 导出）也算出过成品；调失败的不算', () => {
    const team = store.foundTeam({ name: '出预览的组' })
    writeFileSync(join(store.readTeam(team.id)!.sharedDir, ACCEPTANCE_FILE), '1. 首屏有开始按钮')
    expect(teamAcceptanceGoal(team.id, WROTE)).toBeUndefined()
    expect(teamAcceptanceGoal(team.id, turn(['create_artifact']))?.status).toBe('active')
    expect(teamAcceptanceGoal(team.id, turn(['export_artifact']))?.status).toBe('active')
    expect(teamAcceptanceGoal(team.id, { startedAt: TURN_START, toolCalls: [{ toolName: 'export_artifact', isError: true }] })).toBeUndefined()
  })

  it('这一轮自己没动过文件（纯问答 / 只读）：同团队别的话题这时写出了成品，也不卡这一轮', () => {
    // 话题 A 在答一个问题，话题 B 同时往共享文件夹写了一个网页
    const team = store.foundTeam({ name: '两个话题一起跑的组' })
    const shared = store.readTeam(team.id)!.sharedDir
    writeFileSync(join(shared, ACCEPTANCE_FILE), '1. 能开始游戏')
    writeFileSync(join(shared, 'index.html'), '<html></html>')
    expect(teamAcceptanceGoal(team.id, turn([]))).toBeUndefined()
    expect(teamAcceptanceGoal(team.id, turn(['read', 'web_search', 'render_artifact']))).toBeUndefined()
    // 请子代理也算动过文件（它可能在里面写）
    expect(teamAcceptanceGoal(team.id, turn(['subagent']))?.status).toBe('active')
  })

  it('别的话题留下的完成标准不拿来当这一轮的标准：比这条话题还早写的那份当作不存在', () => {
    const team = store.foundTeam({ name: '先做游戏后写报告的组' })
    const shared = store.readTeam(team.id)!.sharedDir
    const topicTwoStartedAt = TURN_START - 60_000
    // 话题 1（做游戏）留下的标准，写在话题 2 开始之前
    writeFileSync(join(shared, ACCEPTANCE_FILE), '1. 能开始游戏\n2. 刷新后进度还在')
    touch(join(shared, ACCEPTANCE_FILE), topicTwoStartedAt - 3_600_000)
    writeFileSync(join(shared, '竞品调研.pdf'), 'pdf')
    const goal = teamAcceptanceGoal(team.id, turn(['write'], { topicStartedAt: topicTwoStartedAt }))!
    expect(goal.status).toBe('active')
    expect(goal.text).not.toContain('刷新后进度还在')
    expect(goal.text).not.toMatch(/\n完成标准（/)
    // 话题 2 自己重写过之后（修改时间在话题开始之后），就照它验
    touch(join(shared, ACCEPTANCE_FILE), topicTwoStartedAt + 1000)
    expect(teamAcceptanceGoal(team.id, turn(['write'], { topicStartedAt: topicTwoStartedAt }))!.text).toContain('刷新后进度还在')
  })

  it('打回的话只说差哪几点、怎么补、补不了怎么收场；不指挥去请验收帮手', () => {
    const hint = buildAcceptanceHint({ text: 'x', maxTurns: 3, turnsUsed: 1, status: 'active', createdAt: 0 }, { ok: false, reason: '第 2 点没有刷新后的依据' })
    expect(hint).toContain('第 2 点没有刷新后的依据')
    expect(hint).toContain('第 1/3 次提醒')
    expect(hint).toContain('真跑一遍、真打开用一遍')
    expect(hint).toContain('之前已经验过、之后没再改的，把当时的结果原样引出来')
    expect(hint).toContain('如实说清楚就可以收尾')
    expect(hint).not.toContain('verifier')
    expect(hint).not.toContain('subagent')
    expect(hint).not.toContain('验收帮手')
  })

  it('主对话：成品只认共享文件夹里、不在任务文件夹和代码仓库里的；完成标准按那件活的子文件夹找', () => {
    const team = store.foundTeam({ name: '主对话自己做活的项目' })
    const shared = store.readTeam(team.id)!.sharedDir
    const taskA = join(shared, '海报-aaaa')
    const repo = join(shared, 'site')
    mkdirSync(taskA)
    mkdirSync(join(repo, '.git'), { recursive: true })
    // 同时在跑的任务往自己的文件夹里写了成品；主对话克隆下来的仓库里也有网页——都不是主对话这一轮的成品
    writeFileSync(join(taskA, 'index.html'), '<title>任务做的海报</title>')
    writeFileSync(join(repo, 'index.html'), '<title>仓库里的页面</title>')
    const main = (tools: string[]) => ({ ...turn(tools), taskFolders: [taskA], ownerWords: '顺手做一张签到表' })
    expect(teamAcceptanceGoal(team.id, main(['write', 'bash']))).toBeUndefined()
    // 主对话只开了任务（team_thread 不是落文件的工具）：不卡
    expect(teamAcceptanceGoal(team.id, main(['team_thread']))).toBeUndefined()
    // 主对话自己在一件活的子文件夹里出了成品：卡，原话在目标里，提醒交给任务的那部分不算
    mkdirSync(join(shared, '签到表'))
    writeFileSync(join(shared, '签到表', 'index.html'), '<title>签到表</title>')
    const goal = teamAcceptanceGoal(team.id, main(['write']))!
    expect(goal.status).toBe('active')
    expect(goal.text).toContain('顺手做一张签到表')
    expect(goal.text).toContain('交给任务去做的那部分不算这一轮的')
    expect(goal.text).not.toMatch(/\n完成标准（/)
    // 那件活的子文件夹里写了完成标准：拿来一起当尺子；任务文件夹里的标准不算主对话的
    writeFileSync(join(taskA, ACCEPTANCE_FILE), '1. 海报是竖版')
    writeFileSync(join(shared, '签到表', ACCEPTANCE_FILE), '1. 三列：姓名、班级、签到时间')
    const withStandard = teamAcceptanceGoal(team.id, main(['write']))!
    expect(withStandard.text).toContain(`完成标准（签到表/${ACCEPTANCE_FILE}）`)
    expect(withStandard.text).toContain('姓名、班级、签到时间')
    expect(withStandard.text).not.toContain('海报是竖版')
    // 主人在那件活的标准第一行写了「免验收」：不卡
    writeFileSync(join(shared, '签到表', ACCEPTANCE_FILE), '免验收\n1. 三列')
    expect(teamAcceptanceGoal(team.id, main(['write']))).toBeUndefined()
  })
})
