import { _electron as electron, test, type Page } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronExecutablePath } from './helpers'
import { drivePermissions, lastReply, send, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 探针：App 本体（Linux 版）能不能直接在云电脑的桌面里跑（设计稿 team-collaboration-design.md §12 第 2a 段）。
 *
 * 这不是一条有固定剧本的用例，是一条"经 App 遥控云电脑"的通道：本机起真 App（临时 HOME，只放一个指向本机 App 配置的链接——
 * 读配置的是 App 自己，脚本不打开它，云电脑的 key 就这样用上），打开一条开着云电脑的对话，然后从一个目录里一条一条取指令
 * （cmd-1.txt、cmd-2.txt…）发给模型，把这一轮所有工具结果原样写回 out-N.json。操作的人看了结果再写下一条。
 * 写一条内容是 quit 的指令、或 8 分钟没有新指令，就收尾：删对话（云电脑跟着删掉）、关 App、删临时 HOME。
 *
 * 会开一台云电脑、花模型额度，默认不跑：
 *   OPENPIPAL_CLOUD_LINUX_PROBE=1 OPENPIPAL_PROBE_DIR=<指令目录> npx playwright test cloud-linux-app-probe-live
 */
const ON = process.env.OPENPIPAL_CLOUD_LINUX_PROBE === '1'
const DIR = process.env.OPENPIPAL_PROBE_DIR || ''
const IDLE_MS = 8 * 60_000

type ProbeWindow = StoreWindow & { api: { deleteConversation(id: string): Promise<unknown>; getTodayUsage?: () => Promise<unknown> } }

async function tools(page: Page): Promise<Array<{ toolName: string; content: string }>> {
  return page.evaluate(() => ((window as StoreWindow).__chatStore?.getState().messages || [])
    .filter(m => m.role === 'tool')
    .map(m => ({ toolName: String(m.toolName || ''), content: (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).slice(0, 30_000) })))
}

test.describe('探针：Linux 版 App 在云电脑里跑', () => {
  test.skip(!ON || !DIR, '会开云电脑、花模型额度，默认不跑。')
  test.setTimeout(58 * 60 * 1000)

  test('经 App 遥控云电脑，一条一条执行指令目录里的指令', async () => {
    mkdirSync(DIR, { recursive: true })
    const home = await mkdtemp(join(tmpdir(), 'openpipal-cloud-probe-'))
    await mkdir(join(home, '.openpipal'), { recursive: true })
    await symlink(join(homedir(), '.openpipal', 'config.json'), join(home, '.openpipal', 'config.json'))
    const app = await electron.launch({
      executablePath: electronExecutablePath(),
      args: [process.cwd()],
      env: { ...process.env, HOME: home, OPENPIPAL_ISOLATED_HOME: home, OPENPIPAL_DISABLE_APP_TRACKING: '1', OPENPIPAL_HTTP_PORT: '3146' }
    })
    const permissions: string[] = []
    let cid = ''
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })
      const toggle = page.getByTestId('cloud-computer-toggle')
      await toggle.click()
      await page.waitForTimeout(800)
      const on = await toggle.getAttribute('data-on')
      const needsSetup = await page.getByTestId('cloud-computer-setup-hint').count()
      writeFileSync(join(DIR, 'ready.json'), JSON.stringify({ on, needsSetup }, null, 2))
      if (on !== 'true' || needsSetup > 0) return

      for (let n = 1; ; n++) {
        const file = join(DIR, `cmd-${n}.txt`)
        const until = Date.now() + IDLE_MS
        while (!existsSync(file) && Date.now() < until) await page.waitForTimeout(500)
        if (!existsSync(file)) break
        const text = readFileSync(file, 'utf8').trim()
        if (text === 'quit') break
        const before = (await tools(page)).length
        const started = Date.now()
        const deadline = started + 12 * 60_000
        const stop = { done: false }
        void drivePermissions(page, permissions, deadline, undefined, [], stop)
        let error = ''
        try {
          await send(page, text)
          await waitForTurn(page, deadline)
        } catch (err) {
          error = (err as Error).message
        }
        stop.done = true
        cid = await page.evaluate(() => (window as unknown as { __chatStore: { getState(): { activeConversationId: string | null } } }).__chatStore.getState().activeConversationId || '')
        writeFileSync(join(DIR, `out-${n}.json`), JSON.stringify({
          ms: Date.now() - started, error, reply: await lastReply(page).catch(() => ''), tools: (await tools(page)).slice(before), permissions
        }, null, 2))
      }
      const usage = await page.evaluate(() => (window as unknown as ProbeWindow).api.getTodayUsage?.()).catch(() => null)
      writeFileSync(join(DIR, 'usage.json'), JSON.stringify(usage, null, 2))
    } finally {
      if (cid) {
        // 让 App 自己把这条对话连同云电脑删掉，别留一台机器在账上
        const page = app.windows()[0]
        await page?.evaluate(async (id) => { await (window as unknown as ProbeWindow).api.deleteConversation(id) }, cid).catch(() => undefined)
        const registry = join(home, '.openpipal', 'cloud-computers.json')
        let left: unknown = 'unknown'
        for (let i = 0; i < 20; i++) {
          left = existsSync(registry) ? JSON.parse(readFileSync(registry, 'utf-8')).machines?.[`conversation:${cid}`] : undefined
          if (!left) break
          await page?.waitForTimeout(2000).catch(() => undefined)
        }
        writeFileSync(join(DIR, 'cleanup.json'), JSON.stringify({ machineLeft: left ?? null }, null, 2))
      }
      await app.close().catch(() => undefined)
      await rm(home, { recursive: true, force: true })
      writeFileSync(join(DIR, 'done.txt'), 'done')
    }
  })
})
