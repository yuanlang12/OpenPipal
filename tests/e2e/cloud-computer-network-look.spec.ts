import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'

/**
 * 云电脑上网名单的观感截图 + 设置页真链路（真 Electron，隔离 HOME，不开机、不联网）：
 * - 设置 → 云电脑：默认名单、加一个认不出的（报错）、加一个好的（进名单、落盘、出现「恢复默认」）、
 *   删一个、恢复默认、切到不限制（名单收起）再切回来。
 * - 对话里 AI 申请上网时的那张卡：卡是主进程发来的，这里直接放一张进消息列表看观感，
 *   并确认没有「本次会话允许此类操作」（主进程那侧也不认，单测锁着）。
 *   OPENPIPAL_CLOUD_COMPUTER_LOOK=1 npx playwright test cloud-computer-network-look
 * 产物在 tests/artifacts/cloud-computer-network-look/
 */
const ON = !!process.env.OPENPIPAL_CLOUD_COMPUTER_LOOK
const ARTIFACTS = 'tests/artifacts/cloud-computer-network-look'

type LookWindow = Window & {
  __chatStore?: { setState(s: unknown): void; getState(): { newConversation(role: string): Promise<void> } }
  __appStore?: { getState(): { openSettings(tab: string): void; setActiveView(view: string): void } }
}

test.describe('云电脑 · 上网名单', () => {
  test.skip(!ON, '要起真窗口，默认不跑。OPENPIPAL_CLOUD_COMPUTER_LOOK=1 npx playwright test cloud-computer-network-look')
  test.setTimeout(3 * 60 * 1000)

  test('设置页名单增删 / 恢复默认 / 不限制；申请上网的卡片', async () => {
    mkdirSync(ARTIFACTS, { recursive: true })
    const { app, dispose } = await launchIsolatedElectron({
      config: {
        modelConfig: { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-look', apiFormat: 'openai', model: 'look-model' }
      },
      env: { OPENPIPAL_HTTP_PORT: '3146' }
    })
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })
      const saved = () => page.evaluate(async () => {
        const cfg = await window.api.getCloudComputerConfig!()
        return { network: cfg.network, allowedSites: cfg.allowedSites }
      })

      // 设置 → 云电脑
      await page.evaluate(() => { (window as LookWindow).__appStore!.getState().openSettings('cloudComputer') })
      const section = page.getByTestId('cloud-computer-network')
      await section.scrollIntoViewIfNeeded()
      const rows = page.getByTestId('cloud-computer-site')
      await expect(rows).toHaveCount(7)
      await expect(page.getByTestId('cloud-computer-site-reset')).toHaveCount(0)
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, '01-default-list.png') })

      // 认不出的：不进名单，给一句人话
      const input = page.getByTestId('cloud-computer-site-input')
      await input.fill('*.com')
      await page.getByTestId('cloud-computer-site-add').click()
      await expect(page.getByTestId('cloud-computer-site-error')).toBeVisible()
      await expect(rows).toHaveCount(7)
      await page.screenshot({ path: join(ARTIFACTS, '02-invalid.png') })

      // 好的：写成网址也认，收成域名；回车就加；落盘
      await input.fill('https://Docs.Python.org/3/')
      await input.press('Enter')
      await expect(rows).toHaveCount(8)
      await expect(rows.last()).toContainText('docs.python.org')
      await expect(page.getByTestId('cloud-computer-site-error')).toHaveCount(0)
      expect((await saved()).allowedSites).toContain('docs.python.org')
      await expect(page.getByTestId('cloud-computer-site-reset')).toBeVisible()
      await page.waitForTimeout(200)
      await page.screenshot({ path: join(ARTIFACTS, '03-added.png') })

      // 删一个，再恢复默认
      await rows.first().hover()
      await rows.first().getByTestId('cloud-computer-site-remove').click()
      await expect(rows).toHaveCount(7)
      expect((await saved()).allowedSites).not.toContain('pypi.org')
      await page.getByTestId('cloud-computer-site-reset').click()
      await expect(rows).toHaveCount(7)
      expect((await saved()).allowedSites?.[0]).toBe('pypi.org')

      // 不限制：名单收起，只留一句说明；切回来名单还在
      await page.getByTestId('cloud-computer-network-select').selectOption('open')
      await expect(page.getByTestId('cloud-computer-site-list')).toHaveCount(0)
      expect((await saved()).network).toBe('open')
      await page.waitForTimeout(200)
      await page.screenshot({ path: join(ARTIFACTS, '04-open.png') })
      await page.getByTestId('cloud-computer-network-select').selectOption('limited')
      await expect(rows).toHaveCount(7)
      expect((await saved()).network).toBe('limited')

      // 申请上网的卡片
      await page.keyboard.press('Escape')
      await page.evaluate(async () => {
        const w = window as LookWindow
        w.__appStore!.getState().setActiveView('chat')
        const store = w.__chatStore!
        await store.getState().newConversation('general')
        store.setState({
          messages: [
            { id: 'm1', role: 'user', content: '在云电脑上把 asyncio 的例子跑通', timestamp: Date.now() },
            { id: 'm2', role: 'assistant', content: '我先去查一下官方文档里的写法。', timestamp: Date.now() },
            {
              id: 'perm-look', role: 'assistant', messageKind: 'permission_request', content: '请求执行操作：request_site_access',
              permissionStatus: 'pending', timestamp: Date.now(),
              permissionRequest: {
                requestId: 'look-1', tool: 'request_site_access', risk: 'needs_confirmation',
                args: { site: 'docs.python.org', reason: '查 asyncio 的官方用法说明' },
                reason: '云电脑要访问 docs.python.org：查 asyncio 的官方用法说明'
              }
            }
          ]
        })
      })
      const allow = page.getByRole('button', { name: '允许', exact: true })
      await allow.waitFor({ state: 'visible', timeout: 10_000 })
      await expect(page.getByText('本次会话允许此类操作')).toHaveCount(0)
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(ARTIFACTS, '05-request-card.png') })
    } finally {
      await dispose()
    }
  })
})
