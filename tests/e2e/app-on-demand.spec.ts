import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { electronExecutablePath } from './helpers'

/**
 * Pal 做的应用，后端按需起停 —— 真 App、真沙箱、不调模型。
 *
 * 装三个应用（「做应用」技能的样板改个名字），关掉 App 再开：
 *   开窗时一个后端进程都不起，三个应用照样在左栏；点开一个才起它那一个，数据还在；闲够了它自己关。
 * 判据是系统里的进程（pgrep）和界面上的字，不看日志。连接管理自己的规矩在 built-apps.test.ts（真沙箱单测）。
 */

const ARTIFACTS = resolve('tests/artifacts/app-on-demand')
const TEMPLATE = resolve('resources/skills/app-builder/template')
/** 闲多久就关：真 App 是 5 分钟，验收缩到 4 秒 */
const IDLE_MS = 4000
/**
 * 验打包产物：OPENPIPAL_E2E_APP=dist/mac-arm64/OpenPipal.app npx playwright test app-on-demand
 * 起的是那份打好的 App（自带运行时、代码在 asar 里），启动目录用 /——和从访达点开一样。不设就是源码构建（out/）。
 */
const PACKAGED_APP = process.env.OPENPIPAL_E2E_APP ? resolve(process.env.OPENPIPAL_E2E_APP) : ''
const APPS = [
  { name: 'ledger', title: '记账本' },
  { name: 'water', title: '喝水打卡' },
  { name: 'reading', title: '读书清单' }
]

const freePort = (): Promise<number> => new Promise((done, fail) => {
  const probe = createServer()
  probe.once('error', fail)
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)) })
})

test.describe('应用后端按需起停（真 App）', () => {
  test.skip(process.platform !== 'darwin', '要系统沙箱，只在 macOS 上跑')
  test.setTimeout(3 * 60 * 1000)

  let app: ElectronApplication | null = null
  let home = ''

  test.afterEach(async () => {
    await app?.close().catch(() => undefined)
    app = null
    if (home) await rm(home, { recursive: true, force: true })
  })

  test('重开 App 不起任何应用后端；点开哪个起哪个，数据还在；闲了自己关', async () => {
    await rm(ARTIFACTS, { recursive: true, force: true })
    // 家目录下的真实路径：后端要在沙箱里跑，临时目录在软链后面会对不上
    await mkdir(join(ARTIFACTS, 'tmp-home'), { recursive: true })
    home = await realpath(await mkdtemp(join(ARTIFACTS, 'tmp-home', 'openpipal-e2e-')))
    const dataRoot = join(home, '.openpipal')
    await mkdir(dataRoot, { recursive: true })
    await writeFile(join(dataRoot, 'config.json'), JSON.stringify({ configVersion: 2, onboardingCompleted: true, appFollowingEnabled: false }, null, 2), 'utf8')
    for (const { name, title } of APPS) {
      const dir = join(dataRoot, 'workspace', name)
      await cp(TEMPLATE, dir, { recursive: true })
      await writeFile(join(dir, 'plugin.json'), JSON.stringify({ ...JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8')), name }, null, 2), 'utf8')
      const server = await readFile(join(dir, 'server.mjs'), 'utf8')
      expect(server).toContain(`name: 'my-app', title: '我的清单'`)
      await writeFile(join(dir, 'server.mjs'), server.replace(`name: 'my-app', title: '我的清单'`, `name: '${name}', title: '${title}'`), 'utf8')
    }

    const facts: Record<string, unknown> = { idleMs: IDLE_MS, apps: APPS.length, build: PACKAGED_APP || 'out/（源码构建）' }
    const port = await freePort()
    const log = join(ARTIFACTS, 'run.log')
    const launch = async (label: string): Promise<{ page: Page; launchedAt: number }> => {
      const launchedAt = Date.now()
      app = await electron.launch({
        executablePath: PACKAGED_APP ? join(PACKAGED_APP, 'Contents', 'MacOS', 'OpenPipal') : electronExecutablePath(),
        args: PACKAGED_APP ? [] : [process.cwd()],
        ...(PACKAGED_APP ? { cwd: '/' } : {}),
        env: {
          ...process.env,
          HOME: home,
          OPENPIPAL_ISOLATED_HOME: home,
          OPENPIPAL_DISABLE_APP_TRACKING: '1',
          OPENPIPAL_HTTP_PORT: String(port),
          OPENPIPAL_APP_IDLE_MS: String(IDLE_MS)
        }
      })
      const proc = app.process()
      proc.stdout?.on('data', d => { try { appendFileSync(log, `[${label}] ${String(d).trimEnd()}\n`) } catch { /* 记不下不影响验收 */ } })
      proc.stderr?.on('data', d => { try { appendFileSync(log, `[${label}:err] ${String(d).trimEnd()}\n`) } catch { /* 同上 */ } })
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      return { page, launchedAt }
    }
    /** 此刻在跑的应用后端（命令行里带着已装目录的进程） */
    const backends = (): string[] => {
      try { return execFileSync('pgrep', ['-fl', join(dataRoot, 'plugins') + '/'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean) } catch { return [] }
    }
    const viewOf = (page: Page) => page.frameLocator('[data-testid="app-page"] iframe').first()
    // 左栏按用得多少排，先后不定：只比有哪几个
    const titles = APPS.map(entry => entry.title).sort()
    const sidebarTitles = async (page: Page): Promise<string[]> => (await page.getByTestId('sidebar-app-title').allTextContents()).map(text => text.trim()).sort()

    // ---- 第一次开：装三个（装是用户点的那条路，这里直接走它背后的那一步），在第一个里记一笔 ----
    const first = await launch('first')
    await first.page.waitForFunction(() => Boolean((window as any).api?.installBuiltApp), undefined, { timeout: 60_000 })
    for (const { name } of APPS) {
      const result = await first.page.evaluate(dir => (window as any).api.installBuiltApp(dir), join(dataRoot, 'workspace', name))
      expect(result, `${name} 没装上`).toMatchObject({ ok: true, appIds: [`${name}:app::open`] })
    }
    await expect.poll(() => sidebarTitles(first.page), { timeout: 15_000 }).toEqual(titles)
    await first.page.getByTestId('sidebar-app-title').filter({ hasText: APPS[0].title }).click()
    await expect(viewOf(first.page).locator('#summary')).not.toHaveText('正在读取…', { timeout: 15_000 })
    await viewOf(first.page).locator('#text').fill('买菜 36 元')
    await viewOf(first.page).locator('#add-form button[type="submit"]').click()
    await expect(viewOf(first.page).locator('#list')).toContainText('买菜 36 元')
    // 装的时候各真连过一遍（验它起得来）；没人用，闲够了全都自己关
    await expect.poll(() => backends().length, { timeout: IDLE_MS + 15_000, message: '闲下来之后后端没有关' }).toBe(0)
    await app!.close()
    app = null

    // ---- 重开：一个后端都不起，应用都在左栏 ----
    const second = await launch('second')
    const { page } = second
    await expect.poll(() => sidebarTitles(page), { timeout: 60_000 }).toEqual(titles)
    facts.launchToSidebarAppsMs = Date.now() - second.launchedAt
    // 多等一会儿再数：不是「还没来得及起」
    await page.waitForTimeout(3000)
    facts.backendsAfterRelaunch = backends()
    expect(backends(), '重开之后有应用后端被拉起来了').toEqual([])
    await page.screenshot({ path: join(ARTIFACTS, '01-relaunched-sidebar.png') })

    // ---- 点开第一个：只起它那一个，上次记的那一笔还在 ----
    const clickedAt = Date.now()
    await page.getByTestId('sidebar-app-title').filter({ hasText: APPS[0].title }).click()
    await expect(viewOf(page).locator('#list')).toContainText('买菜 36 元', { timeout: 15_000 })
    facts.clickToDataMs = Date.now() - clickedAt
    const running = backends()
    facts.backendsAfterOpen = running.length
    expect(running, `点开一个应用后在跑的后端：${running.join(' | ')}`).toHaveLength(1)
    expect(running[0]).toContain(join(dataRoot, 'plugins', APPS[0].name))
    await page.screenshot({ path: join(ARTIFACTS, '02-opened.png') })

    // ---- 闲了自己关；页面还开着，再点一下照常用（又起来了）----
    await expect.poll(() => backends().length, { timeout: IDLE_MS + 15_000, message: '闲下来之后后端没有关' }).toBe(0)
    const againAt = Date.now()
    await viewOf(page).locator('#text').fill('地铁 4 元')
    await viewOf(page).locator('#add-form button[type="submit"]').click()
    await expect(viewOf(page).locator('#list')).toContainText('地铁 4 元', { timeout: 15_000 })
    facts.clickAfterIdleToDataMs = Date.now() - againAt
    expect(backends()).toHaveLength(1)
    await page.screenshot({ path: join(ARTIFACTS, '03-used-after-idle.png') })

    await writeFile(join(ARTIFACTS, 'facts.json'), JSON.stringify(facts, null, 2), 'utf8')
  })
})
