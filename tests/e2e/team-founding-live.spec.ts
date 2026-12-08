import { expect, test } from '@playwright/test'
import { cp, mkdir, readdir, readFile } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron, type IsolatedElectron } from './helpers'
import { drivePermissions, lastReply, realModelConfig, send, toolTrail, waitForTurn } from './live-helpers'

/**
 * 新建项目 = 在它的主对话里聊（真模型）：点 ＋ → 空项目的主对话先请主人说说它是做什么的 →
 * 说清这个项目做什么、有什么规矩 → AI 用 manage_team 起名、写章程——一句话过去，team.md 里就该有东西。
 * 2026-12-01 起项目里只有一个 AI：没有组长和成员，新建项目不造任何 Pal。
 * 验：项目名不再是「新项目」、章程非空、team.md 里没有组长 / 成员、agents/ 下没多出 Pal、左栏项目行显示新名字。
 *
 * 真调模型 = 花钱，默认不跑：OPENPIPAL_HOOKS_LIVE=1 npx playwright test team-founding-live
 */

const LIVE = !!process.env.OPENPIPAL_HOOKS_LIVE
const ARTIFACTS = 'tests/artifacts/team-founding-live'
const REQUEST = '我们是初中物理教研组，项目就叫"物理教研组"。规矩：练习题先出后审，产物都放共享文件夹。请把名字和章程定下来，定好告诉我。'
const PLAIN_REQUEST = '帮我建一个项目来做一款小镇经营游戏。先把项目建好，暂时不要开始做。'

/** agents/ 下有几个 Pal（新建项目不该多出来） */
async function palCount(home: string): Promise<number> {
  return (await readdir(join(home, '.openpipal', 'agents'), { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).length
}

test.describe('新建项目（真模型）', () => {
  test.skip(!LIVE, '真调模型花钱，默认不跑。手动验收：OPENPIPAL_HOOKS_LIVE=1 npx playwright test team-founding-live')
  test.setTimeout(12 * 60 * 1000)

  let app: IsolatedElectron | null = null

  test.afterEach(async () => {
    if (app) {
      for (const rel of ['conversations', 'teams', 'agents']) {
        await cp(join(app.home, '.openpipal', rel), join(ARTIFACTS, rel), { recursive: true }).catch(() => undefined)
      }
    }
    await app?.dispose()
    app = null
  })

  test('点 ＋ → 一句话说清项目 → 起名、写章程，不造 Pal', async ({}) => {
    const modelConfig = await realModelConfig()
    expect(modelConfig, '隔离 home 里没有模型配置就只会停在"没配 key"').not.toBeNull()
    await mkdir(ARTIFACTS, { recursive: true })

    app = await launchIsolatedElectron({ config: { modelConfig: modelConfig as object }, env: { OPENPIPAL_HTTP_PORT: '3136' } })
    const page = await app.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    const logPath = join(ARTIFACTS, 'run.log')
    const say = (line: string): void => { try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响验收 */ } }
    const proc = app.app.process()
    const mainLog: string[] = []
    proc.stdout?.on('data', d => { const line = String(d).trimEnd(); mainLog.push(line); say(`[main:out] ${line}`) })
    proc.stderr?.on('data', d => { const line = String(d).trimEnd(); mainLog.push(line); say(`[main:err] ${line}`) })
    say(`模型 ${(modelConfig as { model?: string }).model}`)

    const deadline = Date.now() + 10 * 60 * 1000
    const permissions: string[] = []
    const driver = drivePermissions(page, permissions, deadline)
    const palsBefore = await palCount(app.home)

    // 左栏「项目」标题旁的 ＋：不弹窗，直接进新项目的主对话；章程是空的，空状态先请主人说说它是做什么的
    await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
    await page.getByTestId('sidebar-create-team').click()
    await expect(page.getByTestId('team-dialog')).toHaveCount(0)
    await expect(page.getByTestId('team-badge')).toHaveText(/新项目/, { timeout: 30_000 })
    await expect(page.getByTestId('team-onboarding-hint')).toHaveAttribute('data-blank', 'true')
    await page.screenshot({ path: join(ARTIFACTS, '01-founding-empty.png') })

    await send(page, REQUEST)
    await waitForTurn(page, deadline)
    const trail = await toolTrail(page)
    const reply = await lastReply(page)
    say(`工具轨迹：${trail.map(t => `${t.toolName}:${t.content.slice(0, 100).replace(/\s+/g, ' ')}`).join(' | ')}`)
    say(`回话：${reply.slice(0, 500)}`)
    await page.screenshot({ path: join(ARTIFACTS, '02-after-founding.png') })

    // 磁盘上的事实：team.md 改了名、有章程、没有组长 / 成员；agents/ 下没多出 Pal
    const teamsRoot = join(app.home, '.openpipal', 'teams')
    const [teamId] = await readdir(teamsRoot)
    const teamMd = await readFile(join(teamsRoot, teamId, 'team.md'), 'utf8')
    say(`team.md：\n${teamMd}`)
    expect(trail.some(t => t.toolName === 'manage_team'), '没有用 manage_team').toBe(true)
    expect(teamMd, '项目还叫「新项目」——没改名').toMatch(/^name: 物理教研组$/m)
    expect(teamMd, 'team.md 里还有组长').not.toMatch(/^lead:/m)
    expect(teamMd, 'team.md 里还有成员').not.toMatch(/^members:/m)
    const charter = teamMd.split(/^---$/m).slice(2).join('').trim()
    expect(charter.length, '章程是空的').toBeGreaterThan(10)
    expect(await palCount(app.home), '新建项目造出了 Pal').toBe(palsBefore)
    // 左栏项目行显示新名字（跑完自动刷新）
    await expect(page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"]').first()).toContainText('物理教研组', { timeout: 15_000 })
    await expect(page.getByTestId('team-badge')).toHaveText(/物理教研组/)

    // 跑完的自动整理落项目记忆。整理引擎看的是请求里的历史（上一轮的回话 + 这一轮的问），第二轮起才有 ≥2 条，
    // 所以再聊一句让它跑起来；模型决定记不记，只硬断言"跑了、走的项目路径、没写进任何 Pal 的私人记忆"
    await send(page, '就这样定了。再记一条项目规矩：以后练习题都必须带答案和一两句解析。')
    await waitForTurn(page, deadline)
    say(`第二轮回话：${(await lastReply(page)).slice(0, 300)}`)
    const dreamDeadline = Date.now() + 90_000
    while (Date.now() < dreamDeadline && !mainLog.some(l => l.includes('[AgentDreamer]'))) await new Promise(r => setTimeout(r, 1000))
    const dreamLines = mainLog.filter(l => l.includes('[AgentDreamer]'))
    say(`整理引擎：${dreamLines.join(' | ') || '（90 秒内没跑完）'}`)
    expect(dreamLines.length, '跑完后整理引擎没有跑').toBeGreaterThan(0)
    expect(dreamLines[0], '整理引擎没走项目路径').toMatch(/团队|项目/)
    const teamMemories = (await readdir(join(teamsRoot, teamId, 'memory')).catch(() => [] as string[])).filter(f => f.endsWith('.md') && f !== 'MEMORY.md')
    say(`项目记忆：${teamMemories.join(', ') || '（无）'}`)
    expect(await palCount(app.home), '整理引擎造出了 Pal 目录').toBe(palsBefore)
    // 引擎真写了才有胶囊（AI 自己用 write 记的那条不算引擎的）
    if (dreamLines.some(l => /\d+ memories/.test(l))) await expect(page.getByTestId('team-memory-notice')).toBeVisible({ timeout: 10_000 })
    await page.screenshot({ path: join(ARTIFACTS, '03-after-dreaming.png') })

    say(`权限卡 ${permissions.length} 张：${permissions.join(' | ')}`)
    await Promise.race([driver, new Promise(r => setTimeout(r, 100))])
  })

  test('普通对话里说"建个项目" → AI 一次建好 → 点卡片进项目的主对话', async ({}) => {
    const modelConfig = await realModelConfig()
    expect(modelConfig, '隔离 home 里没有模型配置就只会停在"没配 key"').not.toBeNull()
    await mkdir(ARTIFACTS, { recursive: true })

    app = await launchIsolatedElectron({ config: { modelConfig: modelConfig as object }, env: { OPENPIPAL_HTTP_PORT: '3136' } })
    const page = await app.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    const logPath = join(ARTIFACTS, 'run.log')
    const say = (line: string): void => { try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响验收 */ } }
    say(`[普通对话] 模型 ${(modelConfig as { model?: string }).model}`)
    const deadline = Date.now() + 8 * 60 * 1000
    const permissions: string[] = []
    const driver = drivePermissions(page, permissions, deadline)
    const palsBefore = await palCount(app.home)

    // 不点 ＋，直接在启动后的普通对话里说
    await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
    await send(page, PLAIN_REQUEST)
    await waitForTurn(page, deadline)
    const trail = await toolTrail(page)
    say(`[普通对话] 工具轨迹：${trail.map(t => `${t.toolName}:${t.content.slice(0, 100).replace(/\s+/g, ' ')}`).join(' | ') || '（没有调用工具）'}`)
    say(`[普通对话] 回话：${(await lastReply(page)).slice(0, 500)}`)
    expect(trail.some(t => t.toolName === 'manage_team'), 'AI 没有用 manage_team 建项目').toBe(true)

    // 磁盘：一个项目，名字不是占位名，没有组长 / 成员，也没造 Pal
    const teamsRoot = join(app.home, '.openpipal', 'teams')
    const teamIds = await readdir(teamsRoot)
    expect(teamIds, '应该只建一个项目').toHaveLength(1)
    const teamMd = await readFile(join(teamsRoot, teamIds[0], 'team.md'), 'utf8')
    say(`[普通对话] team.md：\n${teamMd}`)
    const name = teamMd.match(/^name: (.+)$/m)?.[1] ?? ''
    expect(name).not.toBe('新项目')
    expect(teamMd).not.toMatch(/^(lead|members):/m)
    expect(await palCount(app.home), '建项目造出了 Pal').toBe(palsBefore)

    // 对话里有卡、左栏有项目；这条对话本身还是普通对话（没有项目徽标）
    await expect(page.getByTestId('team-founded-card')).toContainText(name)
    await expect(page.getByTestId('sidebar-teams').locator('[data-testid="sidebar-team"]').first()).toContainText(name, { timeout: 15_000 })
    await expect(page.getByTestId('team-badge')).toHaveCount(0)
    await page.screenshot({ path: join(ARTIFACTS, '04-plain-chat-founded.png') })

    // 点卡片 → 进项目的主对话（章程写没写由模型定，空状态的那一句记下来，不硬断言）
    await page.getByTestId('team-founded-open').click()
    await expect(page.getByTestId('team-badge')).toHaveText(new RegExp(name), { timeout: 30_000 })
    await expect(page.getByTestId('team-onboarding')).toBeVisible()
    say(`[普通对话] 主对话的空状态：blank=${await page.getByTestId('team-onboarding-hint').getAttribute('data-blank')}`)
    await page.screenshot({ path: join(ARTIFACTS, '05-first-thread.png') })
    await Promise.race([driver, new Promise(r => setTimeout(r, 100))])
  })
})
