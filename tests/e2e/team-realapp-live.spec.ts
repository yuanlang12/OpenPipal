import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { cp, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { drivePermissions, realModelConfig, send, type StoreWindow } from './live-helpers'

/**
 * 在**装机包 + 主人的真实数据**上替主人操作一遍团队流程（主人点头后才跑；会在真实数据里新建一个团队和两条对话）。
 * 隔离环境里复现不出来的问题（2026-11-12 的工具参数流中途卡死）只能在这儿抓现场。
 * 只留证据：主进程的传输 / 交接日志行、聊天区截图（裁掉左栏——那里是主人的对话标题）。
 *
 *   OPENPIPAL_REALAPP=1 REALAPP_SENTENCE_FILE=<文本> [REALAPP_FOLLOWUP=<一句话>] npx playwright test team-realapp-live --workers=1
 * 跑之前主人要先退出 App（单实例）。跑完窗口留着不关，主人接着用。
 */
const LIVE = !!process.env.OPENPIPAL_REALAPP
// REALAPP_ISOLATED=1：同一个装机包，但用一次性的空数据目录（主人的 App 开着也能跑，不动他的数据）——验的是"这个包"，不是"他的环境"
const ISOLATED = !!process.env.REALAPP_ISOLATED
const OUT = process.env.REALAPP_OUT || (ISOLATED ? 'tests/artifacts/team-bench/packaged' : 'tests/artifacts/team-bench/realapp')
const DATA_DIR = '.openpipal'
// 默认驱动装在「应用程序」里的那个；REALAPP_APP 可以指到刚打好还没装的包（主人的 App 开着、装不了时先验它）
const APP = process.env.REALAPP_APP || '/Applications/OpenPipal.app/Contents/MacOS/OpenPipal'
const FOLLOWUP = process.env.REALAPP_FOLLOWUP || '这些都由你来定，按你的建议直接开始做。'
// 真机上不无脑点允许：这些形状的命令一律拒绝并记下来
const DANGEROUS = /rm\s+-rf\s+[~/]|sudo\s|\bfind\s+\/(\s|$)|curl[^|]*\|\s*(ba)?sh|mkfs|diskutil\s+erase/

test.describe('团队 · 装机包真机操作（真模型，主人的真实数据）', () => {
  test.skip(!LIVE, '会动主人的真实数据，主人点头才跑')
  test.setTimeout(75 * 60 * 1000)

  test('替主人发话：建团队 → 开始做 → 答复反问，全程留现场', async () => {
    const sentence = readFileSync(process.env.REALAPP_SENTENCE_FILE!, 'utf8').trim()
    await mkdir(OUT, { recursive: true })
    const say = (line: string): void => appendFileSync(join(OUT, 'run.log'), `${new Date().toISOString()} ${line}\n`)

    let env = { ...process.env } as Record<string, string>
    if (ISOLATED) {
      const home = mkdtempSync(join(tmpdir(), 'openpipal-packaged-'))
      mkdirSync(join(home, DATA_DIR), { recursive: true })
      const modelConfig = await realModelConfig()
      expect(modelConfig, '没有可用的模型配置').not.toBeNull()
      writeFileSync(join(home, DATA_DIR, 'config.json'), JSON.stringify({ configVersion: 2, onboardingCompleted: true, appFollowingEnabled: false, modelConfig }, null, 2), 'utf8')
      env = { ...env, HOME: home, OPENPIPAL_ISOLATED_HOME: home, OPENPIPAL_DISABLE_APP_TRACKING: '1', OPENPIPAL_HTTP_PORT: '3143' }
    }
    const app: ElectronApplication = await electron.launch({ executablePath: APP, env })
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    const keep = /\[(StreamProbe|Subagent|Team|Workspace)\]/
    for (const stream of [app.process().stdout, app.process().stderr]) {
      stream?.on('data', d => { for (const line of String(d).split('\n')) if (keep.test(line)) say(`[main] ${line.slice(line.search(keep), line.search(keep) + 420)}`) })
    }
    page.on('pageerror', e => say(`[renderer:error] ${e.message}`))
    await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 90_000 })
    say('EVAL 装机包已起，开始操作')

    const clip = async (name: string): Promise<void> => {
      const size = page.viewportSize() || await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
      const left = ISOLATED ? 0 : Math.min(260, Math.floor(size.width / 3))
      await page.screenshot({ path: join(OUT, name), clip: { x: left, y: 0, width: size.width - left, height: size.height } }).catch(() => undefined)
    }
    const state = (): Promise<{ streaming: boolean; rows: string[] }> => page.evaluate(() => {
      const store = (window as StoreWindow).__chatStore?.getState()
      const msgs = (store?.messages || []) as Array<{ role: string; content: unknown; toolName?: string; messageSubtype?: string; toolArgs?: string }>
      return {
        streaming: !!store?.isStreaming,
        rows: msgs.filter(m => m.role !== 'user' || true).map(m => {
          let extra = ''
          if (m.toolName === 'subagent') { try { const a = JSON.parse(m.toolArgs || '{}'); extra = ` → ${a.profile || ''} ${a.errorMessage ? `出错：${String(a.errorMessage).slice(0, 160)}` : `${a.usage?.turns ?? '?'} 轮`}` } catch { /* 忽略 */ } }
          return `${m.role}${m.toolName ? `:${m.toolName}` : ''}${m.messageSubtype ? `[${m.messageSubtype}]` : ''}${extra} ${(typeof m.content === 'string' ? m.content : '').replace(/\s+/g, ' ').slice(0, 120)}`
        })
      }
    })
    let shot = 0
    const pills = new Set<string>()
    const denied: string[] = []
    const turn = async (label: string, start: () => Promise<void>, minutes: number): Promise<void> => {
      const deadline = Date.now() + minutes * 60 * 1000
      const stop = { done: false }
      const allowed: string[] = []
      const driver = drivePermissions(page, allowed, deadline, text => DANGEROUS.test(text), denied, stop)
      await start()
      const t0 = Date.now()
      await page.waitForFunction(() => (window as StoreWindow).__chatStore?.getState().isStreaming === true, null, { timeout: 60_000 }).catch(() => say(`EVAL [${label}] 60 秒内没开始`))
      let lastShot = 0
      while (Date.now() < deadline) {
        if (!(await state()).streaming) break
        const pill = await page.locator('[data-testid="handoff-live"], [data-testid="tool-live"]').first().innerText({ timeout: 500 }).catch(() => '')
        if (pill && !pills.has(pill)) { pills.add(pill); say(`EVAL [${label}] 胶囊：${pill}`) }
        if (Date.now() - lastShot > 20_000) { lastShot = Date.now(); await clip(`${label}-${String(++shot).padStart(3, '0')}-${Math.round((Date.now() - t0) / 1000)}s.png`) }
        await page.waitForTimeout(2000)
      }
      stop.done = true
      await Promise.race([driver, new Promise(r => setTimeout(r, 1500))])
      const end = await state()
      await clip(`${label}-end.png`)
      say(`EVAL [${label}] ${end.streaming ? '到点还在跑' : '停了'}，用时 ${Math.round((Date.now() - t0) / 1000)} 秒；点了允许 ${allowed.length} 次，拒绝 ${denied.length} 次`)
      for (const row of end.rows) say(`EVAL [${label}]   ${row}`)
    }

    // 1) 新建普通对话，发主人的原话
    await page.getByRole('button', { name: '新建对话' }).first().click()
    await page.waitForTimeout(1500)
    await turn('1-ask', () => send(page, sentence), 10)
    const card = page.getByTestId('team-founded-open').last()
    await expect(card, 'AI 没有给出建团队的卡片').toBeVisible({ timeout: 15_000 })
    say(`EVAL 卡片按钮：「${(await card.innerText()).trim()}」`)

    // 2) 点卡片进团队话题（「开始做」会自己把原话发出去；老按钮就手动发）
    const autoStart = (await card.innerText()).includes('开始做')
    await turn('2-start', async () => { await card.click(); if (!autoStart) { await page.waitForTimeout(2000); await send(page, sentence) } }, 40)

    // 3) 组长反问而没开工（没有任何交接）就回一句"你来定"，最多两次
    //    反问有两种形态：一句话（输入框还在，回 FOLLOWUP），或一张提问表单（输入框被表单顶掉，得把必选项选上再点提交）
    const answer = async (): Promise<void> => {
      const submit = page.getByRole('button', { name: '提交', exact: true })
      if (await submit.count() > 0 && await submit.first().isVisible().catch(() => false)) {
        const selects = page.locator('select')
        const picked: string[] = []
        for (let s = 0; s < await selects.count(); s++) {
          const options = await selects.nth(s).locator('option').allInnerTexts()
          if (options.length > 1) { await selects.nth(s).selectOption({ index: 1 }); picked.push(options[1]) }
        }
        say(`EVAL 提问表单：${await selects.count()} 个下拉，各选了第一个选项（${picked.join(' / ')}），自由填写项留空`)
        await submit.first().click()
        return
      }
      await send(page, FOLLOWUP)
    }
    for (let i = 0; i < 3; i++) {
      const rows = (await state()).rows
      if (rows.some(row => row.includes(':subagent'))) break
      await turn(`3-followup-${i + 1}`, answer, 40)
    }
    const outputs = page.getByTestId('turn-outputs-card').last()
    say(`EVAL 产物卡：${await outputs.count() > 0 ? (await outputs.innerText()).replace(/\s+/g, ' ').slice(0, 700) : '没有出现'}`)
    // 隔离模式下把团队目录留下来（成品 + 章程），事后能真打开验
    if (ISOLATED && env.HOME) await cp(join(env.HOME, DATA_DIR, 'teams'), join(OUT, 'teams'), { recursive: true, filter: src => !src.includes('node_modules') }).catch(() => undefined)
    say('EVAL 操作结束，窗口留给主人')
    // 不 app.close()：窗口留着，主人接着看 / 接着用。测试进程退出不带走 App。
  })
})
