import { test, expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { CHAT_MOCK_API } from './chat-mock'
import { launchIsolatedElectron } from './helpers'

const ARTIFACTS_DIR = 'tests/artifacts/whats-new'

/**
 * 「这次更新了什么」E2E
 *
 * 盯四件事：主进程说该摆才摆（老的 mock 只回 completed:true，一律不弹——否则会挡住别的用例）；
 * 关掉就记成看过；四张核心功能的图自己会往下放、人翻过就不抢；
 * 挂靠 400 宽和深色不塌。截图进 tests/artifacts/whats-new/ 供目视验收。
 */
const DUE = `
window.__whatsNewSeen = 0;
window.api.getOnboardingStatus = async () => ({ completed: true, whatsNew: true });
window.api.markWhatsNewSeen = async () => { window.__whatsNewSeen += 1; return { ok: true }; };
`

async function boot(page: Page, extra = DUE): Promise<void> {
  await page.addInitScript({ content: CHAT_MOCK_API + extra })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
}

const HIGHLIGHT_TITLES = [
  '应用：一句话要个小工具',
  '项目：长期的事有个家',
  '云端电脑：活在云上跑，不占你这台',
  '新界面：过程收起来，成果摆出来',
]

test.describe('更新说明 · 宽窗', () => {
  test.use({ viewport: { width: 1280, height: 860 } })

  test('装上新版第一次打开：摆出来，核心功能四张图，其余分「新功能」「修复问题」两栏', async ({ page }) => {
    await boot(page)
    const dialog = page.getByTestId('whats-new')
    await expect(dialog).toBeVisible({ timeout: 5000 })
    const title = page.getByTestId('whats-new-highlight-title')
    await expect(title).toHaveText(HIGHLIGHT_TITLES[0])
    await page.waitForTimeout(600)
    await page.screenshot({ path: `${ARTIFACTS_DIR}/wide-1-apps.png` })

    for (let i = 1; i < HIGHLIGHT_TITLES.length; i++) {
      await page.getByTestId(`whats-new-dot-${i}`).click()
      await expect(title).toHaveText(HIGHLIGHT_TITLES[i])
      await page.waitForTimeout(900)
      await page.screenshot({ path: `${ARTIFACTS_DIR}/wide-${i + 1}.png` })
    }
    await expect(page.getByTestId('whats-new-next')).toBeDisabled()

    await expect(page.getByTestId('whats-new-list-success').locator('li')).toHaveCount(9)
    await expect(page.getByTestId('whats-new-list-info').locator('li')).toHaveCount(9)
    // 文案都翻出来了，没有哪条露着 key
    await expect(dialog).not.toContainText('whatsNew.')

    await page.getByTestId('whats-new-list-info').scrollIntoViewIfNeeded()
    await page.waitForTimeout(200)
    await page.screenshot({ path: `${ARTIFACTS_DIR}/wide-lists.png` })

    await page.getByTestId('whats-new-done').click()
    await expect(dialog).toHaveCount(0)
    expect(await page.evaluate(() => (window as any).__whatsNewSeen)).toBe(1)
  })

  test('图自己会往下放；人翻过之后不再自己换', async ({ page }) => {
    await boot(page)
    const title = page.getByTestId('whats-new-highlight-title')
    await expect(title).toHaveText(HIGHLIGHT_TITLES[0])
    await expect(title).toHaveText(HIGHLIGHT_TITLES[1], { timeout: 6000 })
    await page.getByTestId('whats-new-dot-0').click()
    await expect(title).toHaveText(HIGHLIGHT_TITLES[0])
    await page.waitForTimeout(5000)
    await expect(title).toHaveText(HIGHLIGHT_TITLES[0])
  })

  test('Esc / × / 点外面都算看过；主进程没说该摆就不摆', async ({ page }) => {
    await boot(page)
    await expect(page.getByTestId('whats-new')).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('whats-new')).toHaveCount(0)
    expect(await page.evaluate(() => (window as any).__whatsNewSeen)).toBe(1)

    // 设置 → 关于里那个入口发的事件：随时重看
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('openpipal:show-whats-new')))
    await expect(page.getByTestId('whats-new')).toBeVisible()
    await page.getByTestId('whats-new-close').click()
    await expect(page.getByTestId('whats-new')).toHaveCount(0)

    await page.evaluate(() => window.dispatchEvent(new CustomEvent('openpipal:show-whats-new')))
    await page.getByTestId('whats-new').click({ position: { x: 8, y: 8 } })
    await expect(page.getByTestId('whats-new')).toHaveCount(0)

    // 其余几百条用例的 mock 只回 completed:true：不能弹出来挡路
    await boot(page, `window.api.getOnboardingStatus = async () => ({ completed: true });`)
    await page.waitForTimeout(600)
    await expect(page.getByTestId('whats-new')).toHaveCount(0)
  })
})

test.describe('更新说明 · 挂靠 400 宽与深色', () => {
  test.use({ viewport: { width: 400, height: 720 } })

  test('窄窗不横向溢出，「知道了」一直点得到；深色可读', async ({ page }) => {
    await boot(page)
    const dialog = page.getByTestId('whats-new')
    await expect(dialog).toBeVisible({ timeout: 5000 })
    await page.waitForTimeout(600)
    await page.screenshot({ path: `${ARTIFACTS_DIR}/narrow-1.png` })

    const overflow = await page.evaluate(() => {
      const card = document.querySelector('[data-testid="whats-new"] [role="dialog"]') as HTMLElement
      const body = card.children[1] as HTMLElement
      return { card: card.getBoundingClientRect().right - window.innerWidth, sideways: body.scrollWidth - body.clientWidth }
    })
    expect(overflow.card).toBeLessThanOrEqual(0)
    expect(overflow.sideways).toBeLessThanOrEqual(0)
    await page.getByTestId('whats-new-done').click({ trial: true })

    await page.evaluate(() => (window as any).__appStore.getState().setTheme('dark'))
    await page.getByTestId('whats-new-dot-2').click()
    await page.waitForTimeout(900)
    await page.screenshot({ path: `${ARTIFACTS_DIR}/narrow-3-dark.png` })
    await page.getByTestId('whats-new-list-success').scrollIntoViewIfNeeded()
    await page.waitForTimeout(200)
    await page.screenshot({ path: `${ARTIFACTS_DIR}/narrow-lists-dark.png` })
  })
})

const freePort = (): Promise<number> => new Promise((done, fail) => {
  const probe = createServer()
  probe.once('error', fail)
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)) })
})

test.describe('更新说明 · 真 App', () => {
  test.setTimeout(90_000)

  test('测试用的隔离实例开窗不弹；从「重看」入口打开，点「知道了」真的写进配置', async () => {
    const { app, home, dispose } = await launchIsolatedElectron({ env: { OPENPIPAL_HTTP_PORT: String(await freePort()) } })
    try {
      const page = await app.firstWindow()
      await page.waitForFunction(() => !!(window as any).__chatStore, undefined, { timeout: 30_000 })
      // 隔离实例：主进程说不用摆（否则几十个只写了「引导已完成」的脚本一开窗就被挡住）
      expect(await page.evaluate(() => (window as any).api.getOnboardingStatus())).toEqual({ completed: true, whatsNew: false })
      await expect(page.getByTestId('whats-new')).toHaveCount(0)

      await page.evaluate(() => window.dispatchEvent(new CustomEvent('openpipal:show-whats-new')))
      await expect(page.getByTestId('whats-new')).toBeVisible()
      await page.waitForTimeout(600)
      await page.screenshot({ path: `${ARTIFACTS_DIR}/real-app.png` })
      await page.getByTestId('whats-new-done').click()
      await expect(page.getByTestId('whats-new')).toHaveCount(0)

      const config = JSON.parse(await readFile(join(home, '.openpipal', 'config.json'), 'utf8'))
      expect(config.whatsNewSeen).toBe('1.3.0')
      expect(config.onboardingCompleted).toBe(true)
    } finally {
      await dispose()
    }
  })
})
