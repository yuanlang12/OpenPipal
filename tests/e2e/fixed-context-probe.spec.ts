import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'
import { send, type StoreWindow } from './live-helpers'

/**
 * 固定开销探针：说一句"hi"，把 OpenPipal 发给模型的请求原样记下来（系统提示词多大、带了哪些工具、工具说明多大）。
 * 模型是本机一个只回"ok"的假端点，不花钱、不出网。和别家（Pi、opencode）用同一个假端点、同一句话量，才能比。
 *   OPENPIPAL_FIXED_CONTEXT=1 npx playwright test fixed-context-probe --workers=1
 * 记录：tests/artifacts/fixed-context/openpipal-<臂>.jsonl（一行一个请求：url / method / body），用 scripts/diagnostics/fixed-context-measure.mjs 读。
 * 臂：general = 欢迎页不点任何角色的默认助手；coding = 编码助手；team = 项目的主对话。
 */
const ON = !!process.env.OPENPIPAL_FIXED_CONTEXT
const OUT = 'tests/artifacts/fixed-context'
const MODEL = 'mock-model'
const TEAM = 'c0dec0de-0000-4000-8000-000000000003'

test.describe('固定开销探针（假模型）', () => {
  test.skip(!ON, '要起真窗口，默认不跑。OPENPIPAL_FIXED_CONTEXT=1 npx playwright test fixed-context-probe --workers=1')
  for (const arm of ['general', 'coding', 'team'] as const) {
    test(`说一句 hi · ${arm}`, async () => {
      mkdirSync(OUT, { recursive: true })
      const file = join(OUT, `openpipal-${arm}.jsonl`)
      rmSync(file, { force: true })
      const server = createServer((req, res) => {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          appendFileSync(file, JSON.stringify({ url: req.url, method: req.method, body }) + '\n')
          if (req.method !== 'POST') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] })); return }
          const base = { id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 1, model: MODEL }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
          res.end('data: [DONE]\n\n')
        })
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address() as { port: number }
      const modelConfig = { provider: 'custom', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'sk-mock', apiFormat: 'openai', model: MODEL }
      const electron = await launchIsolatedElectron({
        config: {
          autoMemoryEnabled: false, modelConfig, ...(arm === 'coding' ? { role: 'coding' } : {}),
          modelProviders: [{ id: 'mock', name: 'Mock', ...modelConfig }],
          modelPresets: [{ id: MODEL, name: 'Mock', providerId: 'mock', config: modelConfig }]
        }
      })
      try {
        const { app, home } = electron
        const page = await app.firstWindow()
        await page.waitForLoadState('domcontentloaded')
        await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
        if (arm === 'team') {
          const teamDir = join(home, '.openpipal', 'teams', TEAM)
          mkdirSync(join(teamDir, 'shared'), { recursive: true })
          writeFileSync(join(teamDir, 'team.md'), '---\nname: 我的日常\ntier: auto\n---\n\n帮我打理日常的小活。\n')
          await page.reload()
          const row = page.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
          await expect(row).toContainText('我的日常', { timeout: 30_000 })
          await row.getByTestId('team-toggle').click()
          await expect(page.getByTestId('team-overview').getByTestId('team-overview-main')).toHaveAttribute('data-active', 'true')
        } else if (arm === 'coding') await page.locator('[title="编码助手"]').first().click()
        if (arm === 'coding' && await page.locator('[data-testid="preflow-input"]').count() > 0) {
          await page.locator('[data-testid="preflow-input"]').first().fill('hi')
          await page.locator('[data-testid="preflow-start-btn"]').first().click()
        } else await send(page, 'hi')
        await page.waitForFunction(() => (window as StoreWindow).__chatStore?.getState().isStreaming === true, null, { timeout: 60_000 })
        await page.waitForFunction(() => (window as StoreWindow).__chatStore?.getState().isStreaming === false, null, { timeout: 60_000 })
        // 标题之类顺手的请求晚一点才发
        await page.waitForTimeout(4000)
      } finally {
        await electron.dispose().catch(() => undefined)
        server.close()
      }
    })
  }
})
