import { expect, test, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'

/**
 * 输入框的云电脑开关（第 2c 段）：观感截图 + 两条真链路（真 Electron，隔离 HOME，不碰本机配置）。
 * - 真链路：没配 key 点它 → 弹提示 → 「去设置」直达云电脑那一页；填一个必然无效的 key 再点 → 主进程真去开机、
 *   被 E2B 拒掉 → 按钮上显示「没连上」。不开机、不花钱，但要联网。
 * - 开机中 / 运行中 / 已休眠 / 团队云电脑这几种样子要一台真机器才会出现，这里在主进程把查状态的那两个接口
 *   换成假的，只为截图看观感；真机器的状态流转在真机验收里测。
 *   OPENPIPAL_CLOUD_COMPUTER_LOOK=1 npx playwright test cloud-computer-toggle-look
 * 产物在 tests/artifacts/cloud-computer-toggle/
 */
const ON = !!process.env.OPENPIPAL_CLOUD_COMPUTER_LOOK
const ARTIFACTS = 'tests/artifacts/cloud-computer-toggle'

type ChatStoreWindow = Window & {
  __chatStore?: { setState(s: unknown): void; getState(): { newConversation(role: string): Promise<void>; activeConversationId: string | null } }
  __appStore?: { getState(): { setActiveView(view: string): void } }
}

async function toolbarHeights(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const bar = document.querySelector('[data-testid="inputbar-plus-btn"]')?.parentElement
    return Array.from(bar?.querySelectorAll('button') || []).map(b => `${(b.getAttribute('data-testid') || b.getAttribute('title') || b.textContent || '').trim().slice(0, 24)}=${Math.round(b.getBoundingClientRect().height * 10) / 10}`)
  })
}

/** 一轮开始又结束：开关在一轮跑完时会现查一次状态。两次改动要分开渲染，挤在一帧里 React 会合并成没变 */
async function flipStreaming(page: Page): Promise<void> {
  await page.evaluate(() => { (window as ChatStoreWindow).__chatStore!.setState({ isStreaming: true }) })
  await page.waitForTimeout(150)
  await page.evaluate(() => { (window as ChatStoreWindow).__chatStore!.setState({ isStreaming: false }) })
}

test.describe('输入框 · 云电脑开关', () => {
  test.skip(!ON, '要起真窗口并联网，默认不跑。OPENPIPAL_CLOUD_COMPUTER_LOOK=1 npx playwright test cloud-computer-toggle-look')
  test.setTimeout(3 * 60 * 1000)

  test('没配 key → 去设置；无效 key → 没连上；开机中 / 运行中 / 已休眠 / 团队', async () => {
    mkdirSync(ARTIFACTS, { recursive: true })
    const { app, dispose } = await launchIsolatedElectron({
      config: {
        modelConfig: {
          provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-look', apiFormat: 'openai', model: 'look-model',
          supportsThinking: true, supportsEffortDial: true, thinkingLevels: ['low', 'medium', 'high', 'max']
        }
      },
      env: { OPENPIPAL_HTTP_PORT: '3143' }
    })
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })
      await page.evaluate(async () => {
        const store = (window as ChatStoreWindow).__chatStore!
        await store.getState().newConversation('general')
        store.setState({ messages: [{ id: 'm1', role: 'user', content: '帮我在云电脑上跑一下测试', timestamp: Date.now() }, { id: 'm2', role: 'assistant', content: '好的，打开输入框下面的云朵就能在云电脑上跑。', timestamp: Date.now() }] })
      })
      const toggle = page.getByTestId('cloud-computer-toggle')
      await toggle.waitFor({ state: 'visible', timeout: 30_000 })
      await expect(toggle).toHaveAttribute('data-on', 'false')
      await page.waitForTimeout(500)
      await page.screenshot({ path: join(ARTIFACTS, '01-off.png') })
      let heights = await toolbarHeights(page)
      console.log(`[云电脑开关] 关着时工具栏按钮高度 ${heights.join('  ')}`)
      for (const h of heights) expect(h, heights.join('  ')).toMatch(/=32$/)

      // 真链路 ①：没配 key
      await toggle.click()
      await page.getByTestId('cloud-computer-setup-hint').waitFor({ state: 'visible', timeout: 5000 })
      await expect(toggle).toHaveAttribute('data-on', 'false')
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, '02-not-configured.png') })
      await page.getByTestId('cloud-computer-go-settings').click()
      await page.getByTestId('cloud-computer-settings').waitFor({ state: 'visible', timeout: 10_000 })
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, '03-go-settings.png') })

      // 真链路 ②：无效 key，主进程真去开机、被拒
      await page.evaluate(async () => {
        await window.api.saveCloudComputerConfig({ provider: 'e2b', apiKey: 'e2b_0000000000000000000000000000000000000000' })
        ;(window as ChatStoreWindow).__appStore!.getState().setActiveView('chat')
      })
      await toggle.waitFor({ state: 'visible', timeout: 10_000 })
      await toggle.click()
      await expect(toggle).toHaveAttribute('data-on', 'true')
      await expect(toggle).toHaveAttribute('data-machine', 'error', { timeout: 90_000 })
      console.log(`[云电脑开关] 无效 key 时按钮上的说明：${await toggle.getAttribute('title')}`)
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, '04-bad-key.png') })
      await toggle.click()
      await expect(toggle).toHaveAttribute('data-on', 'false')

      // 观感：把查状态 / 开机两个接口换成假的，逐个摆出几种样子
      await app.evaluate(({ ipcMain }) => {
        const g = globalThis as unknown as { __cloudState: string; __cloudOpenRelease?: () => void }
        g.__cloudState = 'booting'
        ipcMain.removeHandler('conv:cloud-computer-status')
        ipcMain.removeHandler('conv:cloud-computer-open')
        ipcMain.handle('conv:cloud-computer-status', () => ({ ok: true, state: g.__cloudState }))
        ipcMain.handle('conv:cloud-computer-open', () => new Promise(resolve => {
          g.__cloudOpenRelease = () => { g.__cloudState = 'running'; resolve({ ok: true, state: 'running' }) }
        }))
      })
      await toggle.click()
      await expect(toggle).toHaveAttribute('data-machine', 'booting')
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, '05-booting.png') })

      await app.evaluate(() => { (globalThis as unknown as { __cloudOpenRelease: () => void }).__cloudOpenRelease() })
      await expect(toggle).toHaveAttribute('data-machine', 'running')
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, '06-running.png') })
      heights = await toolbarHeights(page)
      console.log(`[云电脑开关] 开着时工具栏按钮高度 ${heights.join('  ')}`)
      for (const h of heights) expect(h, heights.join('  ')).toMatch(/=32$/)

      // 已休眠：一轮跑完时开关会现查一次，这里拨一下 isStreaming 触发
      await app.evaluate(() => { (globalThis as unknown as { __cloudState: string }).__cloudState = 'paused' })
      await flipStreaming(page)
      await expect(toggle).toHaveAttribute('data-machine', 'paused')
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, '07-paused.png') })

      await app.evaluate(() => { (globalThis as unknown as { __cloudState: string }).__cloudState = 'running' })
      await page.evaluate(() => { (window as ChatStoreWindow).__chatStore!.setState({ activeTeamId: 'team-look' }) })
      await flipStreaming(page)
      await expect(toggle).toContainText('团队云电脑')
      await expect(toggle).toHaveAttribute('data-machine', 'running')
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, '08-team-running.png') })
      await page.locator('.op-composer-dock').screenshot({ path: join(ARTIFACTS, '09-team-closeup.png') }).catch(() => undefined)

      await page.emulateMedia({ colorScheme: 'dark' })
      await page.waitForTimeout(600)
      await page.screenshot({ path: join(ARTIFACTS, '10-team-running-dark.png') })
    } finally {
      await dispose()
    }
  })
})
