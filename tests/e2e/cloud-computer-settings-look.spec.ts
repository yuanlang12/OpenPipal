import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'

/**
 * 设置页「云电脑」观感截图 + 错误 key 的真链路（真 Electron，隔离 HOME，不碰本机配置）。
 * 「测试连接」会真的请求 E2B：用一个必然无效的 key，验证主进程懒加载 SDK → 请求 → 报「Key 不对」这一路是通的。
 * 不开机、不花钱，但要起真窗口、要联网，默认不跑：
 *   OPENPIPAL_CLOUD_COMPUTER_LOOK=1 npx playwright test cloud-computer-settings-look
 * 产物在 tests/artifacts/cloud-computer-settings/
 */
const ON = !!process.env.OPENPIPAL_CLOUD_COMPUTER_LOOK
const ARTIFACTS = 'tests/artifacts/cloud-computer-settings'

test.describe('设置页 · 云电脑', () => {
  test.skip(!ON, '要起真窗口并联网，默认不跑。OPENPIPAL_CLOUD_COMPUTER_LOOK=1 npx playwright test cloud-computer-settings-look')
  test.setTimeout(3 * 60 * 1000)

  test('未配置 → 错误 key 测试 → 保存后', async () => {
    mkdirSync(ARTIFACTS, { recursive: true })
    const { app, dispose } = await launchIsolatedElectron({ env: { OPENPIPAL_HTTP_PORT: '3142' } })
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })
      await page.getByRole('button', { name: '设置' }).first().click()
      await page.getByRole('button', { name: '云电脑' }).first().click()

      const panel = page.getByTestId('cloud-computer-settings')
      await panel.waitFor({ state: 'visible', timeout: 10_000 })
      await expect(page.getByTestId('cloud-computer-source')).toHaveAttribute('data-source', 'missing')
      await expect(page.getByTestId('cloud-computer-test-btn')).toBeDisabled()
      await page.waitForTimeout(400)
      await page.screenshot({ path: join(ARTIFACTS, '01-empty.png') })

      await page.getByTestId('cloud-computer-apikey-input').fill('e2b_0000000000000000000000000000000000000000')
      await page.getByTestId('cloud-computer-test-btn').click()
      const error = page.getByTestId('cloud-computer-test-error')
      await error.waitFor({ state: 'visible', timeout: 90_000 })
      console.log(`[云电脑] 错误 key 的提示：${await error.innerText()}`)
      await expect(error).toContainText('Key 不对')
      await page.screenshot({ path: join(ARTIFACTS, '02-bad-key.png') })

      await page.getByTestId('cloud-computer-save-btn').click()
      await expect(page.getByTestId('cloud-computer-source')).toHaveAttribute('data-source', 'custom')
      await expect(page.getByTestId('cloud-computer-apikey-input')).toHaveValue('')
      await expect(page.getByTestId('cloud-computer-clear-btn')).toBeVisible()
      await page.waitForTimeout(400)
      await page.screenshot({ path: join(ARTIFACTS, '03-saved.png') })

      // 休眠档位：默认 10 分钟，选了就存，切走再回来还是新选的
      const idle = page.getByTestId('cloud-computer-idle-select')
      await expect(idle).toHaveValue('10')
      await idle.selectOption('30')
      await page.getByRole('button', { name: '搜索' }).first().click()
      await page.getByRole('button', { name: '云电脑' }).first().click()
      await expect(page.getByTestId('cloud-computer-idle-select')).toHaveValue('30')
      await expect(page.getByTestId('cloud-computer-source')).toHaveAttribute('data-source', 'custom')
    } finally {
      await dispose()
    }
  })
})
