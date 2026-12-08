import { expect, test } from '@playwright/test'
import { cp, mkdir, readdir, stat } from 'node:fs/promises'
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron, type IsolatedElectron } from './helpers'
import { drivePermissions, lastReply, realModelConfig, send, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 团队能不能扛下一个完整项目（真模型，一条链走完，像主人那样只说三句话）：
 *   1. 普通对话里说"建个团队" → AI 一次建齐（策划 / 开发 / 美术 / 测试）
 *   2. 点卡片进团队话题 → 把项目一次交代清楚 → 组长自己拆活、交接、回收、汇报
 *   3. 主人试玩后提一条返工 + 一个新功能 → 看团队怎么接着上一轮的东西改
 *
 * 这是一次评测，不是回归：硬断言只有"跑完了、交付物在"。每轮用时、交接给了谁、带去什么、带回什么都记进 run.log，
 * 团队目录 / 成员目录 / 会话记录 / 用量整份拷进 tests/artifacts/team-project-live/，交付物的质量由人（或另起的检查）看。
 *
 * 真调模型、一趟几十分钟，默认不跑：OPENPIPAL_PROJECT_LIVE=1 npx playwright test team-project-live
 */

const LIVE = !!process.env.OPENPIPAL_PROJECT_LIVE
const ARTIFACTS = 'tests/artifacts/team-project-live'

const FOUNDING = '帮我建一个团队，做一款原创的网页小游戏。要四个角色：策划、开发、美术、测试。先把团队建好、分好工，暂时不要开始做。'
const PROJECT = [
  '开始做项目：一款原创的单机网页小游戏《麦田小镇》，经营一个小镇。',
  '交付物都放团队共享文件夹的 game/ 下：',
  '- game/index.html：双击就能玩，不联网、不依赖任何外部文件以外的东西（可以拆成 game/ 下的 css / js 文件）',
  '- game/design.md：策划案（玩法循环、数值表、胜负条件）',
  '- game/test-report.md：测试报告（测了什么、怎么测的、发现了什么、哪些修了哪些没修）',
  '玩法要求：',
  '1. 网格地图上盖建筑，至少 4 种（比如民居、农田、商店、伐木场），各有造价和每天的产出 / 消耗',
  '2. 资源至少 3 种（金币、粮食、人口等），点「下一天」结算；粮食不够人口会减少',
  '3. 至少 3 个随机事件（丰收、火灾之类），会真的改变资源',
  '4. 能存档 / 读档（刷新页面后进度还在）',
  '5. 有明确的胜利和失败条件，达成时有提示，可以重新开始',
  '6. 画面要像个小镇：建筑用自己画的图形（SVG 或 CSS），不要用 emoji 当建筑，不要只是文字表格',
  '质量要求：测试要真的把游戏逻辑跑起来验（不是只读代码），发现的问题交回去修掉再验。全部做完后告诉我：文件清单、怎么玩、还有哪些已知问题。'
].join('\n')
const REWORK = '我试玩了一下，提两点：1）加一个功能：点已经盖好的建筑可以拆除，返还一半造价；2）测试报告里没修的问题都修掉。改完让测试再验一遍，然后告诉我改了哪些文件、测试结论是什么。'

interface ToolRow { toolName: string; args: string; content: string }

test.describe('团队扛项目（真模型）', () => {
  test.skip(!LIVE, '真调模型、一趟几十分钟，默认不跑。手动：OPENPIPAL_PROJECT_LIVE=1 npx playwright test team-project-live')
  test.setTimeout(100 * 60 * 1000)

  let app: IsolatedElectron | null = null
  let outDir = ARTIFACTS

  test.afterEach(async () => {
    if (app) {
      for (const rel of ['conversations', 'teams', 'agents', 'sessions-v4', 'outputs', 'audit.log', 'usage.jsonl']) {
        await cp(join(app.home, '.openpipal', rel), join(outDir, rel), { recursive: true }).catch(() => undefined)
      }
    }
    await app?.dispose()
    app = null
  })

  test('建团队 → 交代项目 → 提返工：组长自己拆活、交接、回收', async ({}) => {
    const modelConfig = await realModelConfig()
    expect(modelConfig, '隔离 home 里没有模型配置就只会停在"没配 key"').not.toBeNull()
    await mkdir(ARTIFACTS, { recursive: true })

    app = await launchIsolatedElectron({ config: { modelConfig: modelConfig as object }, env: { OPENPIPAL_HTTP_PORT: '3138' } })
    const page = await app.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    const logPath = join(ARTIFACTS, 'run.log')
    const say = (line: string): void => { try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响评测 */ } }
    const proc = app.app.process()
    proc.stdout?.on('data', d => say(`[main:out] ${String(d).trimEnd()}`))
    proc.stderr?.on('data', d => say(`[main:err] ${String(d).trimEnd()}`))
    page.on('pageerror', e => say(`[renderer:error] ${e.message}`))
    say(`EVAL 模型 ${(modelConfig as { model?: string }).model}`)

    const toolRows = (): Promise<ToolRow[]> => page.evaluate(() => {
      const msgs = ((window as StoreWindow).__chatStore?.getState().messages || []) as Array<{ role: string; content: unknown; toolName?: string; toolArgs?: string }>
      return msgs.filter(m => m.role === 'tool').map(m => ({
        toolName: String(m.toolName || ''),
        args: String(m.toolArgs || '').slice(0, 1500),
        content: (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).slice(0, 1500)
      }))
    })
    const permissions: string[] = []
    /** 发一句、等这一轮跑完，把这一轮新增的工具调用与回话记下来 */
    const turn = async (label: string, text: string, minutes: number): Promise<ToolRow[]> => {
      const before = (await toolRows()).length
      const deadline = Date.now() + minutes * 60 * 1000
      const stop = { done: false }
      const driver = drivePermissions(page, permissions, deadline, undefined, [], stop)
      const t0 = Date.now()
      await send(page, text)
      await waitForTurn(page, deadline)
      stop.done = true
      await Promise.race([driver, new Promise(r => setTimeout(r, 1500))])
      const rows = (await toolRows()).slice(before)
      say(`EVAL [${label}] 用时 ${Math.round((Date.now() - t0) / 1000)} 秒，工具调用 ${rows.length} 次：${Object.entries(rows.reduce<Record<string, number>>((acc, r) => { acc[r.toolName] = (acc[r.toolName] || 0) + 1; return acc }, {})).map(([k, v]) => `${k}×${v}`).join(' ')}`)
      rows.filter(r => r.toolName === 'subagent' || r.toolName === 'manage_team').forEach((r, i) => {
        say(`EVAL [${label}] ${r.toolName} #${i + 1} 入参：${r.args.replace(/\s+/g, ' ')}`)
        say(`EVAL [${label}] ${r.toolName} #${i + 1} 结果：${r.content.replace(/\s+/g, ' ')}`)
      })
      say(`EVAL [${label}] 回话：${(await lastReply(page)).slice(0, 3000)}`)
      await page.screenshot({ path: join(ARTIFACTS, `${label}.png`) })
      return rows
    }

    // 1. 普通对话里建团队
    await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
    const founding = await turn('1-founding', FOUNDING, 8)
    expect(founding.some(r => r.toolName === 'manage_team'), 'AI 没有用 manage_team 组建').toBe(true)
    await page.getByTestId('team-founded-open').click()
    await expect(page.getByTestId('team-onboarding')).toBeVisible({ timeout: 30_000 })

    // 2. 交代项目
    const teamsRoot = join(app.home, '.openpipal', 'teams')
    const [teamId] = await readdir(teamsRoot)
    const gameDir = join(teamsRoot, teamId, 'shared', 'game')
    const listGame = async (): Promise<string> => {
      if (!existsSync(gameDir)) return '（game/ 不存在）'
      const names = await readdir(gameDir, { recursive: true })
      const rows = await Promise.all(names.map(async n => { const s = await stat(join(gameDir, n)); return s.isFile() ? `${n}(${s.size})` : '' }))
      return rows.filter(Boolean).join(' ') || '（空）'
    }
    const project = await turn('2-project', PROJECT, 50)
    say(`EVAL [2-project] game/ 文件：${await listGame()}`)
    say(`EVAL [2-project] 交接 ${project.filter(r => r.toolName === 'subagent').length} 次`)
    await cp(gameDir, join(ARTIFACTS, 'game-after-project'), { recursive: true }).catch(() => undefined)
    expect(existsSync(join(gameDir, 'index.html')), '项目一轮跑完，game/index.html 不在').toBe(true)

    // 3. 返工 + 新功能
    const rework = await turn('3-rework', REWORK, 35)
    say(`EVAL [3-rework] game/ 文件：${await listGame()}`)
    say(`EVAL [3-rework] 交接 ${rework.filter(r => r.toolName === 'subagent').length} 次`)
    await cp(gameDir, join(ARTIFACTS, 'game-after-rework'), { recursive: true }).catch(() => undefined)
    say(`EVAL 权限卡 ${permissions.length} 张：${permissions.slice(0, 20).join(' | ')}`)
  })

  /**
   * 对照：同一个模型、同一份要求，不建团队，单个 AI 在普通对话里直接做。两份产物用同一套检查比，差值才是团队这层的贡献。
   * 只跑这一条：OPENPIPAL_PROJECT_LIVE=1 npx playwright test team-project-live -g 对照
   */
  test('对照：单个 AI 在普通对话里做同一个项目', async ({}) => {
    const modelConfig = await realModelConfig()
    expect(modelConfig).not.toBeNull()
    outDir = join(ARTIFACTS, 'solo')
    await mkdir(outDir, { recursive: true })

    app = await launchIsolatedElectron({ config: { modelConfig: modelConfig as object }, env: { OPENPIPAL_HTTP_PORT: '3138' } })
    const page = await app.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    const logPath = join(outDir, 'run.log')
    const say = (line: string): void => { try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响评测 */ } }
    const proc = app.app.process()
    proc.stdout?.on('data', d => say(`[main:out] ${String(d).trimEnd()}`))
    proc.stderr?.on('data', d => say(`[main:err] ${String(d).trimEnd()}`))
    say(`EVAL 模型 ${(modelConfig as { model?: string }).model}`)

    const toolNames = (): Promise<string[]> => page.evaluate(() =>
      (((window as StoreWindow).__chatStore?.getState().messages || []) as Array<{ role: string; toolName?: string }>).filter(m => m.role === 'tool').map(m => String(m.toolName || '')))
    const permissions: string[] = []
    const turn = async (label: string, text: string, minutes: number): Promise<void> => {
      const before = (await toolNames()).length
      const deadline = Date.now() + minutes * 60 * 1000
      const stop = { done: false }
      const driver = drivePermissions(page, permissions, deadline, undefined, [], stop)
      const t0 = Date.now()
      await send(page, text)
      await waitForTurn(page, deadline)
      stop.done = true
      await Promise.race([driver, new Promise(r => setTimeout(r, 1500))])
      const names = (await toolNames()).slice(before)
      say(`EVAL [${label}] 用时 ${Math.round((Date.now() - t0) / 1000)} 秒，工具调用 ${names.length} 次：${Object.entries(names.reduce<Record<string, number>>((acc, n) => { acc[n] = (acc[n] || 0) + 1; return acc }, {})).map(([k, v]) => `${k}×${v}`).join(' ')}`)
      say(`EVAL [${label}] 回话：${(await lastReply(page)).slice(0, 3000)}`)
      await page.screenshot({ path: join(outDir, `${label}.png`) })
    }
    /** 单 AI 没有团队共享文件夹：交付物放它自己的工作目录，跑完在隔离 home 里找 game/index.html */
    const findGameDir = async (): Promise<string | null> => {
      const root = join(app!.home, '.openpipal')
      const hit = (await readdir(root, { recursive: true })).find(n => n.endsWith(join('game', 'index.html')) && !n.includes('node_modules'))
      return hit ? join(root, hit, '..') : null
    }

    await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
    await turn('2-project', PROJECT.replace('交付物都放团队共享文件夹的 game/ 下', '交付物都放当前工作目录的 game/ 下'), 50)
    const afterProject = await findGameDir()
    say(`EVAL [2-project] game 目录：${afterProject ?? '（没找到）'}`)
    expect(afterProject, '项目一轮跑完，没找到 game/index.html').not.toBeNull()
    await cp(afterProject!, join(outDir, 'game-after-project'), { recursive: true })

    await turn('3-rework', REWORK, 35)
    const afterRework = await findGameDir()
    if (afterRework) await cp(afterRework, join(outDir, 'game-after-rework'), { recursive: true })
    say(`EVAL 权限卡 ${permissions.length} 张：${permissions.slice(0, 20).join(' | ')}`)
  })
})
