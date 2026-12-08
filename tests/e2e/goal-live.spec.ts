import { expect, test } from '@playwright/test'
import { appendFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchIsolatedElectron, type IsolatedElectron } from './helpers'
import { drivePermissions, lastReply, realModelConfig, send, toolTrail, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 目标（/goal）整体验收 —— 真模型当干活的，也当检查的人。
 *
 * 剧本模型（run.mjs goal）验得了链路和界面，验不了三件事：真模型判一次要多久（那几秒界面上写的是什么）、
 * 它给的理由像不像人话、没达成时接着做的那一段是不是真的接上了。这里量的是这三件，判据落在盘上的目标和 DOM 属性上，不靠回话措辞。
 *
 * 真调模型 = 花钱，默认不跑：OPENPIPAL_GOAL_LIVE=1 OPENPIPAL_LIVE_PRESET=openai npx playwright test goal-live
 */

const LIVE = !!process.env.OPENPIPAL_GOAL_LIVE
const ARTIFACTS = 'tests/artifacts/goal-live'
const GOAL = '工作目录里有一份 notes/家长会通知.md，写了时间、地点和要带的东西；并且写完之后重新读过一遍，确认这三样都在'

type GoalWindow = StoreWindow & {
  api: { getConversation(id: string): Promise<{ config?: { goal?: Record<string, any> } } | null> }
  __chatStore?: { getState(): { activeConversationId: string | null; conversationConfig?: { goal?: Record<string, any> } | null; messages: Array<Record<string, any>> } }
}

test.describe('目标整体验收（真模型）', () => {
  test.skip(!LIVE, '真调模型花钱，默认不跑。手动验收：OPENPIPAL_GOAL_LIVE=1 npx playwright test goal-live')
  test.setTimeout(10 * 60 * 1000)

  let app: IsolatedElectron | null = null
  test.afterEach(async () => {
    await app?.dispose()
    app = null
  })

  test('定目标 → 发一句话 → 真的检查了 → 停下时那一行和盘上的目标对得上', async () => {
    const modelConfig = await realModelConfig()
    expect(modelConfig, '隔离 home 里没有模型配置就只会停在"没配 key"').not.toBeNull()
    await mkdir(ARTIFACTS, { recursive: true })

    app = await launchIsolatedElectron({ config: { modelConfig: modelConfig as object } })
    const page = await app.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    const logPath = join(ARTIFACTS, 'run.log')
    await writeFile(logPath, '', 'utf8')
    const say = (line: string): void => { try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响验收 */ } }
    const proc = app.app.process()
    proc.stdout?.on('data', d => { const text = String(d).trimEnd(); if (/\[Goal\]|goal/i.test(text)) say(`[main] ${text.slice(0, 400)}`) })
    say(`模型 ${(modelConfig as { model?: string }).model}`)

    const deadline = Date.now() + 8 * 60 * 1000
    const stop = { done: false }
    const driver = drivePermissions(page, [], deadline, undefined, [], stop)

    // 欢迎页的输入框不认 /goal（还没有会话）：先发一句把对话建起来
    await send(page, '你好，回一个字就行。')
    await waitForTurn(page, deadline)

    await page.locator('textarea').first().fill(`/goal ${GOAL}`)
    await page.locator('[data-testid="send-btn"]').first().click()
    const strip = page.getByTestId('goal-strip')
    await expect(strip, '定了目标，输入框上方没有出现那一行').toBeVisible({ timeout: 10_000 })
    await expect(strip).toHaveAttribute('data-status', 'set')
    await expect(page.getByTestId('workspace-panel'), '定目标不该把右边面板顶出来').toHaveCount(0)
    await page.screenshot({ path: join(ARTIFACTS, '01-set.png') })

    await send(page, '写一份下周五下午三点、在五年级二班教室开的家长会通知，存成 notes/家长会通知.md。')
    await page.waitForFunction(() => (window as GoalWindow).__chatStore?.getState().isStreaming === true, null, { timeout: 60_000 })

    // 这一轮跑着的时候：量「正在检查」那一行每次出现了多久，顺手各截一张
    const windows: number[] = []
    let openedAt = 0
    let shots = 0
    for (;;) {
      const state = await page.evaluate(() => ({
        streaming: (window as GoalWindow).__chatStore?.getState().isStreaming === true,
        checking: !!document.querySelector('[data-testid="goal-checking"]')
      }))
      if (state.checking && !openedAt) {
        openedAt = Date.now()
        shots += 1
        await page.screenshot({ path: join(ARTIFACTS, `02-checking-${shots}.png`) })
      }
      if (!state.checking && openedAt) { windows.push(Date.now() - openedAt); openedAt = 0 }
      if (!state.streaming) break
      expect(Date.now(), '八分钟还没跑完').toBeLessThan(deadline)
      await page.waitForTimeout(150)
    }
    stop.done = true
    await driver
    await page.waitForTimeout(800)

    const facts = await page.evaluate(async () => {
      const store = (window as GoalWindow).__chatStore!.getState()
      const disk = await (window as GoalWindow).api.getConversation(store.activeConversationId!)
      const stripEl = document.querySelector('[data-testid="goal-strip"]')
      return {
        diskGoal: disk?.config?.goal ?? null,
        storeGoal: store.conversationConfig?.goal ?? null,
        stripStatus: stripEl?.getAttribute('data-status') ?? null,
        stripText: stripEl?.textContent ?? null,
        says: store.messages.filter(m => m.role === 'assistant' && !m.toolName && (!m.messageKind || m.messageKind === 'assistant') && String(m.content || '').trim()).map(m => String(m.content).trim().slice(0, 160))
      }
    })
    const tools = (await toolTrail(page)).map(t => t.toolName)
    say(`检查那一行出现了 ${windows.length} 次，各 ${windows.map(ms => `${(ms / 1000).toFixed(1)}s`).join(' / ') || '—'}`)
    say(`盘上的目标：${JSON.stringify(facts.diskGoal)}`)
    say(`那一行：${facts.stripStatus} 「${facts.stripText}」`)
    say(`这一轮用过的工具：${tools.join(', ')}`)
    say(`AI 说的话（一段一条）：${facts.says.map(t => `「${t}」`).join(' ')}`)
    say(`最后一条回话：${(await lastReply(page)).slice(0, 400)}`)
    await page.screenshot({ path: join(ARTIFACTS, '03-ended.png') })
    await page.getByTestId('goal-strip-toggle').click()
    await page.waitForTimeout(400)
    await page.screenshot({ path: join(ARTIFACTS, '04-ended-open.png') })

    // 判据：检查真的发生过；这一轮结束时目标不再是「还在追」（除非被 ask_user 打断——这条任务不需要问）；
    // 盘上、界面手里、那一行三处说的是同一个状态
    expect(facts.diskGoal, '盘上没有目标').not.toBeNull()
    expect(facts.diskGoal!.lastCheck, '这一轮结束了，目标却一次都没被检查过').toBeTruthy()
    expect(['done', 'exceeded']).toContain(facts.diskGoal!.status)
    expect(facts.storeGoal?.status).toBe(facts.diskGoal!.status)
    expect(facts.storeGoal?.turnsUsed).toBe(facts.diskGoal!.turnsUsed)
    const expected = facts.diskGoal!.status === 'exceeded' ? 'stopped' : facts.diskGoal!.lastCheck.fallback ? 'unchecked' : 'reached'
    expect(facts.stripStatus).toBe(expected)
    expect(windows.length, '检查发生了，但界面上从没写过「检查目标有没有达成…」').toBeGreaterThan(0)
  })
})
