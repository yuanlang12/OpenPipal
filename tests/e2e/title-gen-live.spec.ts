import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronExecutablePath } from './helpers'
import { realModelConfig, send, waitForTurn } from './live-helpers'

/**
 * 标题生成真模型验收：推理模型（OpenAI gpt-5.x / 6.x）的对话也要能生成 AI 标题。
 * 2026-11-06 之前，辅助路径给这些模型带了 temperature，被 400 拒掉，标题每轮都退回截断的首句。
 * 会花一点模型额度，默认跳过：
 *   OPENPIPAL_TITLE_LIVE=1 OPENPIPAL_LIVE_PRESET=openai npx playwright test title-gen-live
 * 截图和主进程日志落在 tests/artifacts/title-gen-live/。
 */
const ON = process.env.OPENPIPAL_TITLE_LIVE === '1'
const OUT = join(process.cwd(), 'tests', 'artifacts', 'title-gen-live')

test.describe('标题生成（真模型）', () => {
  test.skip(!ON, '设 OPENPIPAL_TITLE_LIVE=1 才跑')

  test('推理模型的对话生成 AI 标题，不再退回截断首句', async () => {
    test.setTimeout(240_000)
    const modelConfig = await realModelConfig()
    test.skip(!modelConfig, '没有可用的真模型配置')
    await mkdir(OUT, { recursive: true })
    const home = await mkdtemp(join(tmpdir(), 'openpipal-title-'))
    await mkdir(join(home, '.openpipal'), { recursive: true })
    await writeFile(
      join(home, '.openpipal', 'config.json'),
      JSON.stringify({ configVersion: 2, onboardingCompleted: true, appFollowingEnabled: false, modelConfig }),
      'utf8'
    )
    const app = await electron.launch({
      executablePath: electronExecutablePath(),
      args: [process.cwd()],
      env: {
        ...process.env,
        HOME: home,
        OPENPIPAL_ISOLATED_HOME: home,
        OPENPIPAL_DISABLE_APP_TRACKING: '1',
        OPENPIPAL_HTTP_PORT: '3137'
      } as Record<string, string>
    })
    const log: string[] = []
    app.process().stdout?.on('data', d => log.push(String(d)))
    app.process().stderr?.on('data', d => log.push(String(d)))
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      const question = '我下周想带爸妈去杭州玩三天，他们膝盖不太好，帮我列三条不累的行程要点就行。'
      const truncated = question.substring(0, 30) + '...'
      await send(page, question)
      await waitForTurn(page, Date.now() + 150_000)

      const row = page.locator('[data-testid="conv-title"]').first()
      // 侧栏先显示占位「新对话」，首轮存盘后变成截断首句，标题生成回来再换成 AI 标题——等到占位消失再判
      await expect.poll(async () => (await row.textContent())?.trim() ?? '', { timeout: 90_000 })
        .not.toMatch(/^(新对话|New chat)?$/)
      const titleText = async (): Promise<string> => (await row.textContent())?.trim() ?? ''
      // 截断首句可能先到一步，再给 AI 标题 30 秒
      await expect.poll(titleText, { timeout: 30_000 }).not.toBe(truncated).catch(() => undefined)
      const title = await titleText()
      await page.screenshot({ path: join(OUT, 'title-after-fix.png') })
      await writeFile(join(OUT, 'title.txt'), `${title}\n`, 'utf8')

      const joined = log.join('')
      await writeFile(join(OUT, 'titlegen-log-lines.txt'), joined.split('\n').filter(l => l.includes('[TitleGen]')).join('\n') + '\n', 'utf8')
      expect(joined).not.toContain('AI 标题生成失败')
      expect(title.length).toBeGreaterThanOrEqual(2)
      expect(title.length).toBeLessThanOrEqual(30)
      expect(title.endsWith('...')).toBe(false)
    } finally {
      const pid = app.process().pid
      await app.close().catch(() => undefined)
      if (pid) {
        try { process.kill(pid, 0); process.kill(pid) } catch { /* 已经退了 */ }
      }
      await rm(home, { recursive: true, force: true })
    }
  })
})
