import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'
import { lastReply, realModelConfig, send, toolTrail, waitForTurn } from './live-helpers'

/**
 * 技能索引真模型检查：索引是「一行一个技能 + 每个根目录一行 location」，模型要自己把 <name> 换成技能名去读。
 * 查两件事：路径拼得对不对（读到的是不是那份 SKILL.md、有没有读空）；该读的那几份有没有读（含"先读哪份"的前置）。
 * 每题只让它读、不让它做，一题几次调用。
 *   先 npx electron-vite build（跑的是 out/ 里的构建），再
 *   OPENPIPAL_SKILL_INDEX_LIVE=1 [OPENPIPAL_LIVE_PRESET=v4.1-flash] npx playwright test skill-index-live --workers=3 --reporter=list
 * 记录：tests/artifacts/skill-index-live/<题>.json（读了哪些技能、哪些工具结果像是没读到、最后一句回复）。
 */
const ON = !!process.env.OPENPIPAL_SKILL_INDEX_LIVE
const OUT = 'tests/artifacts/skill-index-live'
const ONLY_READ = '先别动手做：按你的技能目录，把动手前该读的技能文件都读了，然后告诉我读了哪几份。'
const CASES = [
  { id: 'trifold', ask: `我想做一张三折页宣传册。${ONLY_READ}`, expect: ['trifold-brochure', 'doc-design'] },
  { id: 'research', ask: `帮我调研 2026 年国内新能源车的月销量排名，写成研究报告。${ONLY_READ}`, expect: ['web-research'] },
  { id: 'town', ask: `我要做一个能在浏览器里走动的 3D 小镇。${ONLY_READ}`, expect: ['web-game'] }
]

test.describe('技能索引（真模型）', () => {
  test.skip(!ON, '真模型，默认不跑。OPENPIPAL_SKILL_INDEX_LIVE=1 npx playwright test skill-index-live --workers=3')
  for (const [index, item] of CASES.entries()) {
    test(item.id, async () => {
      test.setTimeout(240_000)
      const modelConfig = await realModelConfig()
      test.skip(!modelConfig, '没有可用的模型配置')
      const electron = await launchIsolatedElectron({
        config: { modelConfig: modelConfig as object, autoMemoryEnabled: false },
        env: { OPENPIPAL_HTTP_PORT: String(3190 + index) }
      })
      try {
        const page = await electron.app.firstWindow()
        await page.waitForLoadState('domcontentloaded')
        await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
        await send(page, item.ask)
        await waitForTurn(page, Date.now() + 180_000)
        const trail = await toolTrail(page)
        // read 一份 SKILL.md，结果开头就是它的 frontmatter
        const read = trail.flatMap(step => /^---\s*\nname:\s*"?([a-z0-9-]+)/.exec(step.content)?.[1] ?? [])
        const missed = trail.filter(step => /ENOENT|no such file|不存在|not found/i.test(step.content)).map(step => `${step.toolName}: ${step.content.slice(0, 160)}`)
        mkdirSync(OUT, { recursive: true })
        writeFileSync(join(OUT, `${item.id}.json`), JSON.stringify({ ask: item.ask, expect: item.expect, read, missed, tools: trail.map(step => step.toolName), reply: await lastReply(page) }, null, 2))
        expect(missed, '按索引拼出来的路径都读得到').toEqual([])
        for (const name of item.expect) expect(read, `读了 ${name}`).toContain(name)
      } finally {
        await electron.dispose().catch(() => undefined)
      }
    })
  }
})
