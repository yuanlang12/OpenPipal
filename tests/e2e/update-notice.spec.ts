import { test, expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { CHAT_MOCK_API } from './chat-mock'
import { launchIsolatedElectron } from './helpers'

const SHOTS = 'tests/artifacts/update-notice'

/**
 * 「有新版本」提醒 E2E
 *
 * 以前只在打开「设置 → 关于」时查，装着旧版的人不去翻那一页就永远不知道有新版（所有者 2026-12-08）。
 * 现在主进程后台一天最多查一次，查到了「设置」上亮一个点。这里验用户看得见的：
 * 点亮在哪、点了去哪、看过之后灭不灭、能不能关；没有新版本时什么都不多出来。
 */
const PENDING = `
window.__autoCheck = [];
window.api.getUpdateNotice = async () => ({ latest: '1.4.0', auto: true });
window.api.onUpdateNotice = (cb) => { window.__pushUpdateNotice = cb; return () => {}; };
window.api.setAutoUpdateCheck = async (enabled) => { window.__autoCheck.push(enabled); return { latest: null, auto: enabled }; };
window.api.checkForUpdate = async () => ({ status: 'update-available', current: '1.3.0', latest: '1.4.0' });
`

async function boot(page: Page, extra = PENDING): Promise<void> {
  await page.addInitScript({ content: CHAT_MOCK_API + extra })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
}

test.describe('有新版本 · 宽窗', () => {
  test.use({ viewport: { width: 1100, height: 760 } })

  test('「设置」上亮一个点、写着有新版本；点了直接到「关于」，看过之后点灭掉；自动检查能关', async ({ page }) => {
    await boot(page)
    const entry = page.getByTestId('sidebar-settings')
    await expect(entry.getByTestId('update-dot')).toContainText('有新版本')
    await page.screenshot({ path: `${SHOTS}/sidebar.png` })

    await entry.click()
    await expect(page.getByRole('link', { name: '有新版本 1.4.0，点击下载' })).toBeVisible()
    await expect(page.getByTestId('settings-about-dot')).toBeVisible()
    await page.screenshot({ path: `${SHOTS}/about.png` })

    // 主进程在「关于」现查之后会推一次「已经看过了」
    await page.evaluate(() => (window as any).__pushUpdateNotice({ latest: null, auto: true }))
    await expect(page.getByTestId('update-dot')).toHaveCount(0)
    await expect(page.getByTestId('settings-about-dot')).toHaveCount(0)

    const toggle = page.getByTestId('auto-update-check')
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(await page.evaluate(() => (window as any).__autoCheck)).toEqual([false])
    await page.screenshot({ path: `${SHOTS}/about-off.png` })
  })

  test('没有新版本：入口上什么都不多；后台查到了再推过来才亮', async ({ page }) => {
    await boot(page, PENDING + `window.api.getUpdateNotice = async () => ({ latest: null, auto: true });`)
    await expect(page.getByTestId('sidebar-settings')).toBeVisible()
    await page.waitForTimeout(400)
    await expect(page.getByTestId('update-dot')).toHaveCount(0)
    await page.evaluate(() => (window as any).__pushUpdateNotice({ latest: '1.4.0', auto: true }))
    await expect(page.getByTestId('update-dot')).toBeVisible()
  })

  test('左栏收成图标条：点亮在齿轮右上角', async ({ page }) => {
    await boot(page)
    await page.evaluate(() => (window as any).__appStore.getState().setTheme('dark'))
    await page.getByTestId('sidebar-toggle').click()
    const entry = page.getByTestId('sidebar-settings')
    await expect(entry.getByTestId('update-dot')).toBeVisible()
    await expect(entry).not.toContainText('有新版本')
    await page.screenshot({ path: `${SHOTS}/sidebar-collapsed-dark-pending.png` })
  })
})

const freePort = (): Promise<number> => new Promise((done, fail) => {
  const probe = createServer()
  probe.once('error', fail)
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)) })
})

test.describe('有新版本 · 真 App', () => {
  test.setTimeout(90_000)

  test('配置里记着查到过的新版本：开窗就亮；关掉自动检查真的写进配置；隔离实例不往外查', async () => {
    const { app, home, dispose } = await launchIsolatedElectron({
      config: { updateNotice: { latest: '99.0.0' } },
      env: { OPENPIPAL_HTTP_PORT: String(await freePort()) }
    })
    try {
      const page = await app.firstWindow()
      await page.waitForFunction(() => !!(window as any).__chatStore, undefined, { timeout: 30_000 })
      expect(await page.evaluate(() => (window as any).api.getUpdateNotice())).toEqual({ latest: '99.0.0', auto: true })
      await expect(page.getByTestId('sidebar-settings').getByTestId('update-dot')).toBeVisible()
      await page.screenshot({ path: `${SHOTS}/real-app.png` })

      expect(await page.evaluate(() => (window as any).api.setAutoUpdateCheck(false))).toEqual({ latest: '99.0.0', auto: false })
      const config = JSON.parse(await readFile(join(home, '.openpipal', 'config.json'), 'utf8'))
      expect(config.updateNotice).toEqual({ latest: '99.0.0', auto: false })
      // 隔离实例没有后台检查：checkedAt 一直没被写过
      expect(config.updateNotice.checkedAt).toBeUndefined()
    } finally {
      await dispose()
    }
  })
})
