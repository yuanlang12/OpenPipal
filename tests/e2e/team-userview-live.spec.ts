import { expect, test } from '@playwright/test'
import { appendFileSync, readFileSync } from 'node:fs'
import { cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { launchIsolatedElectron, type IsolatedElectron } from './helpers'
import { drivePermissions, lastReply, realModelConfig, send, type StoreWindow } from './live-helpers'

/**
 * 用户视角验收：像主人那样一句话说"建个团队做项目"，全程每 20 秒截一张图，
 * 看的是**屏幕上有什么**——执行过程看不看得见、中途有没有停、做完后产物在哪儿能点开。
 * 不断言模型措辞，只留证据（截图 + 每一轮的消息清单）给人看。
 *
 *   OPENPIPAL_USERVIEW_LIVE=1 npx playwright test team-userview-live --workers=1
 */
const LIVE = !!process.env.OPENPIPAL_USERVIEW_LIVE
const OUT = process.env.USERVIEW_OUT || 'tests/artifacts/team-bench/userview'
// 复现主人遇到的问题时换成他的原话：USERVIEW_SENTENCE_FILE=<文本文件>，证据另放 USERVIEW_OUT
const SENTENCE_FILE = process.env.USERVIEW_SENTENCE_FILE
const ONE_SENTENCE = SENTENCE_FILE ? readFileSync(SENTENCE_FILE, 'utf8').trim() : '帮我建一个团队，做一款原创的单机网页小游戏《麦田小镇》：玩家在 5×5 的地块上盖农田、民居、商店、伐木场，每天结算资源，有随机事件、胜利和失败条件，建筑用自己画的图形不用 emoji，刷新后进度还在。'

test.describe('团队 · 用户视角验收（真模型）', () => {
  test.skip(!LIVE, '真调模型花钱，默认不跑')
  test.setTimeout(40 * 60 * 1000)
  let app: IsolatedElectron | null = null
  test.afterEach(async () => { await app?.dispose(); app = null })

  test('一句话建团队做项目：过程看得见吗、会不会停、产物在哪', async () => {
    const modelConfig = await realModelConfig()
    expect(modelConfig).not.toBeNull()
    await rm(OUT, { recursive: true, force: true })
    await mkdir(OUT, { recursive: true })
    const say = (line: string): void => appendFileSync(join(OUT, 'run.log'), `${new Date().toISOString()} ${line}\n`)

    app = await launchIsolatedElectron({ config: { modelConfig: modelConfig as object }, env: { OPENPIPAL_HTTP_PORT: '3139' } })
    const page = await app.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    page.on('pageerror', e => say(`[renderer:error] ${e.message}`))
    app.app.process().stderr?.on('data', d => say(`[main:err] ${String(d).trimEnd().slice(0, 600)}`))
    // 主进程标准输出只留传输与交接的几类行（StreamProbe / Subagent / Team），别的太吵
    app.app.process().stdout?.on('data', d => { for (const line of String(d).split('\n')) if (/\[(StreamProbe|Subagent|Team|Workspace)\]/.test(line)) say(`[main:out] ${line.slice(0, 400)}`) })
    await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })

    const snapshot = (): Promise<{ streaming: boolean; rows: string[] }> => page.evaluate(() => {
      const state = (window as StoreWindow).__chatStore?.getState()
      const msgs = (state?.messages || []) as Array<{ role: string; content: unknown; toolName?: string; messageSubtype?: string; messageKind?: string }>
      return {
        streaming: !!state?.isStreaming,
        rows: msgs.map(m => `${m.role}${m.toolName ? `:${m.toolName}` : ''}${m.messageSubtype ? `[${m.messageSubtype}]` : ''}${m.messageKind ? `{${m.messageKind}}` : ''} ${(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).replace(/\s+/g, ' ').slice(0, 160)}`)
      }
    })
    let shot = 0
    /** 发一句话，等它停；期间每 20 秒截图。返回这一轮结束的方式 */
    const pills = new Set<string>()
    const turn = async (label: string, text: string, minutes: number, before?: () => Promise<void>, skipSend = false): Promise<void> => {
      const deadline = Date.now() + minutes * 60 * 1000
      const stop = { done: false }
      const permissions: string[] = []
      const driver = drivePermissions(page, permissions, deadline, undefined, [], stop)
      await before?.()
      if (!skipSend) await send(page, text)
      const t0 = Date.now()
      await page.waitForFunction(() => (window as StoreWindow).__chatStore?.getState().isStreaming === true, null, { timeout: 60_000 }).catch(() => say(`EVAL [${label}] 60 秒内没开始`))
      let lastShot = 0
      while (Date.now() < deadline) {
        const snap = await snapshot()
        if (!snap.streaming) break
        // 转圈胶囊上写的字：交接时应当是「谁 正在做 · 在干什么」
        const pill = await page.locator('[data-testid="handoff-live"], [data-testid="tool-live"]').first().innerText({ timeout: 500 }).catch(() => '')
        if (pill && !pills.has(pill)) { pills.add(pill); say(`EVAL [${label}] 胶囊：${pill}`) }
        if (Date.now() - lastShot > 20_000) {
          lastShot = Date.now()
          const name = `${label}-${String(++shot).padStart(2, '0')}-${Math.round((Date.now() - t0) / 1000)}s.png`
          await page.screenshot({ path: join(OUT, name) }).catch(() => undefined)
          say(`EVAL [${label}] 截图 ${name}；消息 ${snap.rows.length} 条，最后一条：${snap.rows.at(-1) || ''}`)
        }
        await page.waitForTimeout(2000)
      }
      stop.done = true
      await Promise.race([driver, new Promise(r => setTimeout(r, 1500))])
      const end = await snapshot()
      await page.screenshot({ path: join(OUT, `${label}-end.png`) }).catch(() => undefined)
      say(`EVAL [${label}] ${end.streaming ? '到点还在跑' : '停了'}，用时 ${Math.round((Date.now() - t0) / 1000)} 秒，确认弹窗 ${permissions.length} 次`)
      for (const row of end.rows) say(`EVAL [${label}]   ${row}`)
      say(`EVAL [${label}] 回话：${(await lastReply(page).catch(() => '')).slice(0, 3000)}`)
    }

    // 1) 普通对话里一句话：建团队 + 做项目
    await turn('1-ask', ONE_SENTENCE, 20)
    const card = page.getByTestId('team-founded-open')
    const hasCard = await card.count() > 0
    say(`EVAL 团队卡片：${hasCard ? '有' : '没有'}`)

    // 2) 主人顺着卡片点进去——项目要求有没有跟过来？
    if (hasCard) {
      const cardLabel = (await card.innerText()).trim()
      say(`EVAL 卡片按钮：「${cardLabel}」`)
      // 3) 点「开始做」应当带着刚才那句话进团队话题直接开工；老按钮（开始第一条话题）才需要再说一遍
      await turn('3-start', '开始做吧', 25, async () => { await card.click() }, cardLabel.includes('开始做'))
      // 组长先反问的话，主人会回一句"你定，直接做"——USERVIEW_FOLLOWUP 给了就再走一轮
      if (process.env.USERVIEW_FOLLOWUP) await turn('4-followup', process.env.USERVIEW_FOLLOWUP, 30)
      await expect(page.getByTestId('turn-outputs-card').last()).toBeVisible({ timeout: 15_000 })
      say(`EVAL 产物卡：${(await page.getByTestId('turn-outputs-card').last().innerText()).replace(/\s+/g, ' ').slice(0, 600)}`)
    }

    // 4) 做完后产物在哪：作品页、文件面板各截一张
    await page.evaluate(() => (window as StoreWindow).__appStore?.getState().setActiveView('artifacts')).catch(() => undefined)
    await page.waitForTimeout(2000)
    await page.screenshot({ path: join(OUT, '4-artifacts-view.png') })
    say(`EVAL 作品页文字：${(await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600)}`)

    const dataRoot = join(app.home, '.openpipal')
    for (const rel of ['teams', 'usage.jsonl']) await cp(join(dataRoot, rel), join(OUT, rel), { recursive: true, filter: src => !src.includes('node_modules') }).catch(() => undefined)
  })
})
