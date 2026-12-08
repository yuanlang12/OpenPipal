import { test, expect, _electron as electron, type Page } from '@playwright/test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { electronExecutablePath } from './helpers'
import { drivePermissions, realModelConfig, send, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 工具卡三处显示的真机真模型验收（2026-11-06）：
 * - 命令卡片里不再出现 `[31m` 这类颜色码残渣；
 * - 待办内容写着「失败」但工具成功时，不再被标红叉；
 * - 改文件卡片能展开看到红绿改动行，重开 App 后仍在。
 * 会花一点模型额度，默认跳过：
 *   OPENPIPAL_TOOLCARD_LIVE=1 OPENPIPAL_LIVE_PRESET=openai npx playwright test tool-card-ui-live
 * 截图落在 tests/artifacts/tool-card-ui-live/（OPENPIPAL_TOOLCARD_OUT 可改）。
 */
const ON = process.env.OPENPIPAL_TOOLCARD_LIVE === '1'
const OUT = process.env.OPENPIPAL_TOOLCARD_OUT || join(process.cwd(), 'tests', 'artifacts', 'tool-card-ui-live')
const HOME = join(OUT, 'home')
const WORK = join(HOME, 'work')

type W = StoreWindow & { __chatStore?: { getState(): { setConversationWorkingDir(d: string): void; setConversationPermissionTier(t: string): void } } }

async function launch(tag: string) {
  const app = await electron.launch({
    executablePath: electronExecutablePath(),
    args: [process.cwd()],
    env: { ...process.env, HOME, OPENPIPAL_ISOLATED_HOME: HOME, OPENPIPAL_DISABLE_APP_TRACKING: '1', OPENPIPAL_HTTP_PORT: '3138' } as Record<string, string>,
    recordVideo: { dir: join(OUT, `video-${tag}`), size: { width: 1280, height: 800 } }
  })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.setViewportSize({ width: 1280, height: 800 }).catch(() => undefined)
  return { app, page }
}

async function expandAll(page: Page): Promise<void> {
  const toggles = page.locator('button[data-testid="process-group-toggle"][aria-expanded="false"]')
  for (let i = 0; i < 20 && await toggles.count() > 0; i++) {
    await toggles.first().click().catch(() => undefined)
    await page.waitForTimeout(250)
  }
}

async function openEditCard(page: Page): Promise<void> {
  // 同一文件连续 write + edit 会先聚合成「notes.txt ×2」一行，点开才看到逐次的卡片
  const group = page.locator('[data-testid="file-edit-group"] > button', { hasText: 'notes.txt' })
  if (await group.count() > 0) {
    await group.last().click()
    await page.waitForTimeout(300)
  }
  await page.locator('button', { hasText: 'notes.txt' }).filter({ hasText: '编辑' }).last().click()
  await page.waitForTimeout(300)
}

async function checkCards(page: Page, tag: string): Promise<void> {
  await expandAll(page)
  await openEditCard(page)
  await page.locator('pre', { hasText: 'TWO' }).last().scrollIntoViewIfNeeded().catch(() => undefined)
  await page.screenshot({ path: join(OUT, `${tag}-edit-diff.png`) })
  await page.locator('text=Update Todos').first().scrollIntoViewIfNeeded().catch(() => undefined)
  await page.screenshot({ path: join(OUT, `${tag}-todo.png`) })
  await page.locator('pre', { hasText: 'plain' }).first().scrollIntoViewIfNeeded().catch(() => undefined)
  await page.screenshot({ path: join(OUT, `${tag}-bash.png`) })

  const body = await page.locator('body').innerText()
  const facts = {
    // 用户消息和命令行里本来就写着 \033[31m；看的是命令「输出」那一行是否连续干净
    cleanOutputLine: body.includes('✖ red plain'),
    redCrosses: await page.locator('.text-danger').count(),
    greenTWO: await page.locator('pre .text-emerald-400', { hasText: 'TWO' }).count(),
    redTwo: await page.locator('pre .text-red-400', { hasText: 'two' }).count()
  }
  await writeFile(join(OUT, `${tag}-facts.json`), JSON.stringify(facts, null, 2), 'utf8')
  expect(facts.cleanOutputLine, '命令输出里不该夹着颜色码残渣').toBe(true)
  expect(facts.redCrosses, '没有工具真的失败，就不该出现红叉').toBe(0)
  expect(facts.greenTWO, '展开的改动里有绿色新增行').toBeGreaterThan(0)
  expect(facts.redTwo, '展开的改动里有红色删除行').toBeGreaterThan(0)
}

test.describe('工具卡显示（真模型）', () => {
  test.skip(!ON, '设 OPENPIPAL_TOOLCARD_LIVE=1 才跑')

  test('颜色码、误标红叉、改动对比；重开 App 后仍正确', async () => {
    test.setTimeout(600_000)
    const modelConfig = await realModelConfig()
    test.skip(!modelConfig, '没有可用的真模型配置')
    await rm(HOME, { recursive: true, force: true })
    await mkdir(join(HOME, '.openpipal'), { recursive: true })
    await mkdir(WORK, { recursive: true })
    await writeFile(join(HOME, '.openpipal', 'config.json'),
      JSON.stringify({ configVersion: 2, onboardingCompleted: true, appFollowingEnabled: false, modelConfig }), 'utf8')

    const first = await launch('first')
    const log: string[] = []
    const stop = { done: false }
    try {
      await first.page.evaluate((dir) => {
        const st = (window as unknown as W).__chatStore!.getState()
        st.setConversationWorkingDir(dir)
        st.setConversationPermissionTier('full')
      }, WORK)
      void drivePermissions(first.page, log, Date.now() + 500_000, undefined, [], stop)
      const turns = [
        "用 bash 原样运行这条命令，不要改：printf '\\033[31m✖ red\\033[0m plain\\n'。然后用一句话告诉我输出。",
        '用 update_todos 建一个待办清单，只有一条：「记录测试失败基线」，状态是进行中。不用做别的。',
        '先用 write 在当前目录建 notes.txt，内容三行：one、two、three；再用 edit 把 two 改成 TWO。完成后只回一句话。'
      ]
      for (const turn of turns) {
        await send(first.page, turn)
        await waitForTurn(first.page, Date.now() + 150_000)
      }
      await checkCards(first.page, '1-first-run')
    } finally {
      stop.done = true
      await first.app.close().catch(() => undefined)
    }

    const second = await launch('reopen')
    try {
      await second.page.locator('[data-testid="conv-title"]').first().click()
      await second.page.waitForTimeout(1000)
      await checkCards(second.page, '2-after-restart')
    } finally {
      await second.app.close().catch(() => undefined)
      await rm(HOME, { recursive: true, force: true })
    }
  })
})
