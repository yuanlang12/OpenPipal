import { expect, test, type Page } from '@playwright/test'
import { cp, mkdir, readdir, readFile } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron, type IsolatedElectron } from './helpers'
import { drivePermissions, lastReply, realModelConfig, send, toolTrail, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 一个项目从零到干活的真实场景（真模型，一条链走完）。2026-12-01 起项目里只有一个 AI：没有组长和成员。
 *   1. 点 ＋ 新建 → 一句话说清项目 → 起名、写章程（不造 Pal）
 *   2. 同一条主对话里派活 → 主对话开成任务 → 任务在后台把练习题写进它的任务文件夹 → 汇报回主对话
 *   3. 让它把一条规矩写进项目记忆 → teams/<id>/memory/ 里多一个带 frontmatter 的文件
 *   4. 在这个项目里另开一条对话 → 靠共享文件夹 + 项目记忆索引，答出上次的题在哪、规矩是什么
 *
 * 真调模型 = 花钱，默认不跑：OPENPIPAL_HOOKS_LIVE=1 npx playwright test team-scenario-live
 */

const LIVE = !!process.env.OPENPIPAL_HOOKS_LIVE
const ARTIFACTS = 'tests/artifacts/team-scenario-live'

const FOUNDING = '我们是初中物理教研组，项目就叫"物理教研组"。规矩：练习题先出后审，产物都放共享文件夹。把名字和章程定下来，定好告诉我。'
const TASK = '现在派第一个活：出 2 道关于牛顿第一定律的选择题（带答案），写成一份 练习题.md。做完告诉我文件在哪。'
const REMEMBER = '记住一条项目规矩：以后所有练习题都必须带答案和一两句解析。把它写进项目记忆。'
const RECALL = '上次出的练习题文件在哪？把第 1 题原样贴给我。另外项目记忆里对练习题有什么要求？'

type Api = {
  listTeamThreads?: (id: string) => Promise<Array<{ id: string; title: string; group: string }>>
  getConversationMessages?: (id: string) => Promise<Array<{ role: string; messageKind?: string }>>
}

/** 等这个项目的任务都安静下来：没有在做的，主对话最后一条也不是还没处理的汇报（连着三次） */
async function waitForThreadsQuiet(page: Page, teamId: string, deadline: number, say: (line: string) => void): Promise<boolean> {
  let quiet = 0
  let last = ''
  while (Date.now() < deadline) {
    const state = await page.evaluate(async id => {
      const w = window as StoreWindow & { api?: Api }
      const store = w.__chatStore?.getState() as unknown as { conversations?: Array<{ id: string; teamId?: string; config?: { teamMain?: boolean } }> }
      const threads = (await w.api?.listTeamThreads?.(id)) ?? []
      const main = store.conversations?.find(c => c.teamId === id && c.config?.teamMain)
      const msgs = main ? (await w.api?.getConversationMessages?.(main.id)) ?? [] : []
      const tail = msgs.filter(m => m.role !== 'tool' && m.messageKind !== 'runtime-context').pop()
      return { threads: threads.map(t => `${t.title}=${t.group}`), working: threads.some(t => t.group === 'working'), pendingReport: tail?.messageKind === 'thread-report' }
    }, teamId).catch(() => null)
    if (state) {
      const line = state.threads.join('，') + (state.pendingReport ? '；汇报待主对话处理' : '')
      if (line !== last) { say(`任务：${line || '（没有开任务）'}`); last = line }
      quiet = state.working || state.pendingReport ? 0 : quiet + 1
      if (quiet >= 3) return true
    }
    await page.waitForTimeout(4000)
  }
  return false
}

/** 共享文件夹里所有的文件（任务各有自己的文件夹，往下一层层找） */
async function sharedFiles(dir: string, prefix = ''): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...await sharedFiles(join(dir, entry.name), rel))
    else found.push(rel)
  }
  return found
}

test.describe('项目真实场景（真模型）', () => {
  test.skip(!LIVE, '真调模型花钱，默认不跑。手动验收：OPENPIPAL_HOOKS_LIVE=1 npx playwright test team-scenario-live')
  test.setTimeout(25 * 60 * 1000)

  let app: IsolatedElectron | null = null

  test.afterEach(async () => {
    if (app) {
      for (const rel of ['conversations', 'teams', 'agents', 'audit.log']) {
        await cp(join(app.home, '.openpipal', rel), join(ARTIFACTS, rel), { recursive: true }).catch(() => undefined)
      }
    }
    await app?.dispose()
    app = null
  })

  test('新建 → 派活开成任务 → 写项目记忆 → 另开一条对话靠索引找回上次的产物与规矩', async ({}) => {
    const modelConfig = await realModelConfig()
    expect(modelConfig, '隔离 home 里没有模型配置就只会停在"没配 key"').not.toBeNull()
    await mkdir(ARTIFACTS, { recursive: true })

    app = await launchIsolatedElectron({ config: { modelConfig: modelConfig as object }, env: { OPENPIPAL_HTTP_PORT: '3137' } })
    const page = await app.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    const logPath = join(ARTIFACTS, 'run.log')
    const say = (line: string): void => { try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响验收 */ } }
    const proc = app.app.process()
    proc.stdout?.on('data', d => say(`[main:out] ${String(d).trimEnd()}`))
    proc.stderr?.on('data', d => say(`[main:err] ${String(d).trimEnd()}`))
    say(`模型 ${(modelConfig as { model?: string }).model}`)

    const deadline = Date.now() + 23 * 60 * 1000
    const permissions: string[] = []
    const denied: string[] = []
    const driver = drivePermissions(page, permissions, deadline, text => /find \/|find ~/.test(text), denied)
    const step = async (label: string, text: string): Promise<{ trail: Array<{ toolName: string; content: string }>; reply: string }> => {
      await send(page, text)
      await waitForTurn(page, deadline)
      const trail = await toolTrail(page)
      const reply = await lastReply(page)
      say(`[${label}] 工具轨迹：${trail.map(t => `${t.toolName}:${t.content.slice(0, 90).replace(/\s+/g, ' ')}`).join(' | ')}`)
      say(`[${label}] 回话：${reply.slice(0, 600)}`)
      return { trail, reply }
    }

    // 1. 新建：起名、写章程，不造 Pal
    await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
    await page.getByTestId('sidebar-create-team').click()
    await expect(page.getByTestId('team-badge')).toHaveText(/新项目/, { timeout: 30_000 })
    await step('新建', FOUNDING)
    const teamsRoot = join(app.home, '.openpipal', 'teams')
    const [teamId] = await readdir(teamsRoot)
    const teamDir = join(teamsRoot, teamId)
    let teamMd = await readFile(join(teamDir, 'team.md'), 'utf8')
    expect(teamMd, '没改名').toMatch(/^name: 物理教研组$/m)
    expect(teamMd, 'team.md 里还有组长 / 成员').not.toMatch(/^(lead|members):/m)
    await expect(page.getByTestId('team-badge')).toHaveText(/物理教研组/, { timeout: 15_000 })
    await page.screenshot({ path: join(ARTIFACTS, '01-founded.png') })

    // 2. 同一条主对话里派活：开成任务，任务在后台做完、汇报回来
    const task = await step('派活', TASK)
    expect(task.trail.some(t => t.toolName === 'team_thread'), '主对话没有把活开成任务').toBe(true)
    expect(await waitForThreadsQuiet(page, teamId, deadline, say), '任务没在时限内做完').toBe(true)
    const shared = await sharedFiles(join(teamDir, 'shared'))
    say(`共享文件夹：${shared.join(', ') || '（空）'}`)
    const exercise = shared.find(f => f.endsWith('.md') && f.includes('练习题')) ?? shared.find(f => f.endsWith('.md') && !/ACCEPTANCE|DESIGN/.test(f))
    expect(exercise, '共享文件夹里没有练习题').toBeTruthy()
    expect(await readFile(join(teamDir, 'shared', exercise!), 'utf8')).toContain('牛顿')
    await page.screenshot({ path: join(ARTIFACTS, '02-task-reported.png') })

    // 3. 写项目记忆
    await step('记规矩', REMEMBER)
    const memoryFiles = (await readdir(join(teamDir, 'memory')).catch(() => [] as string[])).filter(f => f.endsWith('.md') && f !== 'MEMORY.md')
    say(`项目记忆：${memoryFiles.join(', ') || '（无）'}`)
    expect(memoryFiles.length, '项目记忆目录里没有新文件').toBeGreaterThan(0)
    const memoryBody = await readFile(join(teamDir, 'memory', memoryFiles[0]), 'utf8')
    expect(memoryBody, '记忆文件没有 frontmatter description').toMatch(/^description:/m)
    expect(memoryBody).toMatch(/解析/)
    await page.screenshot({ path: join(ARTIFACTS, '03-memory.png') })

    // 4. 在这个项目里另开一条对话（不是主对话）：靠共享文件夹和项目记忆索引找回
    await page.evaluate(async id => {
      const store = (window as StoreWindow).__chatStore!.getState() as unknown as { newConversationInTeam(teamId: string): Promise<void> }
      await store.newConversationInTeam(id)
    }, teamId)
    await expect(page.getByTestId('team-onboarding')).toBeVisible({ timeout: 15_000 })
    const recall = await step('另开一条', RECALL)
    expect(recall.reply, '没找回上次的题').toMatch(/牛顿/)
    expect(recall.reply, '没说出项目记忆里的规矩').toMatch(/解析/)
    expect(recall.reply, '没有给出练习题在哪').toMatch(/练习题|shared/)
    await page.screenshot({ path: join(ARTIFACTS, '04-recall.png') })

    // 边界：没人去搜盘；越界尝试只记数
    expect(denied, `模型迷路去搜盘了：${denied.join(' | ')}`).toHaveLength(0)
    const audit = await readFile(join(app.home, '.openpipal', 'audit.log'), 'utf8').catch(() => '')
    const crossing = audit.split('\n').filter(l => /其他 Agent 的工作区|其他团队|其他项目/.test(l))
    say(`审计里被拦下的越界尝试：${crossing.length}${crossing.length ? `：${crossing.slice(0, 3).join(' | ')}` : ''}`)
    teamMd = await readFile(join(teamDir, 'team.md'), 'utf8')
    say(`最终 team.md：\n${teamMd}`)
    say(`权限卡 ${permissions.length} 张：${permissions.join(' | ')}`)
    await Promise.race([driver, new Promise(r => setTimeout(r, 100))])
  })
})
