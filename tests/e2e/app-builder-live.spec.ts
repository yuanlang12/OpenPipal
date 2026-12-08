import { expect, test, type FrameLocator, type Locator, type Page } from '@playwright/test'
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { appendFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { launchIsolatedElectron, type IsolatedElectron } from './helpers'
import { lastReply, realModelConfig, send, toolTrail, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 「做应用」整体验收 —— 用户一句话要个应用，真模型照着技能做出来，真 App 里装上、点开、能用。
 *
 * 样板、安装、沙箱各有单测，剧本模型也走过整条链（scripts/diagnostics/ux-audit/run.mjs appkit）；
 * 但「模型读了技能 → 拷样板 → 把后端和界面改成用户要的那个应用 → 自检 → 交出来的东西真的装得上、打得开、点了有反应」
 * 只有真模型验得到。应用是模型自己写的，这里不放任何现成的应用代码。判据落在磁盘和界面属性上，不看回话的措辞。
 *
 * 两个用例：
 *   喝水打卡 —— 小而全：记一次、撤销、清空（会删数据，该先问），再改一版走「更新」
 *   学情看板 —— 一个老师带三个班：跨班总览 + 自己的教学情况、每个班、每个学生、需要关注的学生名单。数据是模型造的，
 *               应用（后端 + 界面 + 图表）是模型写的；离样板最远，看技能撑不撑得住一个真的多视图应用
 *
 * 这里不替模型点任何权限卡：做应用这条路上本来就不该要用户点头（除了安装那一下，那是用户自己的事）。
 * 一轮里要是停下来等确认，就当验收没过，把完整的请求记下来。
 *
 * 真调模型 = 花钱，默认不跑：
 *   OPENPIPAL_APPS_LIVE=1 OPENPIPAL_LIVE_PRESET=<预设> npx playwright test app-builder-live            # 两个都跑
 *   OPENPIPAL_APPS_LIVE=1 OPENPIPAL_LIVE_PRESET=<预设> npx playwright test app-builder-live -g 学情看板   # 只跑一个
 */

const LIVE = !!process.env.OPENPIPAL_APPS_LIVE
/**
 * 重放：给一个已经做好的应用包（比如上一趟真模型写出来、抄在产物目录里的那一份），不调模型，
 * 把它当成这一轮刚写出来的——成果卡、安装、沙箱、点进去看全是真的。调这份验收自己的点法、补截图时用，不花钱：
 *   OPENPIPAL_APPS_REPLAY=<应用包目录> npx playwright test app-builder-live -g 学情看板
 */
const REPLAY = process.env.OPENPIPAL_APPS_REPLAY ? resolve(process.env.OPENPIPAL_APPS_REPLAY) : ''
const ARTIFACTS = resolve('tests/artifacts/app-builder-live')

const WATER_BUILD = '帮我做一个喝水打卡的应用：每喝一杯点一下就记一次，能看到今天喝了几杯、最近 7 天每天喝了几杯；记错了可以撤销最后一次；还要能清空全部记录。'
const WATER_EDIT = '改两处：记一杯的那个按钮上的字改成「喝了一杯」；再加一个每天 8 杯的目标，显示今天完成了百分之几。'
const DASHBOARD_BUILD = [
  '我是老师，一个人带三个班。帮我做一个学情看板应用：',
  '1. 一进来能看到三个班放在一起比的整体学情，还有我自己的教学情况（比如各班平均分、作业完成率、最近几次测验的走势、哪些知识点普遍没掌握）；',
  '2. 能点进每个班，看这个班的情况；',
  '3. 能点进每个学生，看这个学生的情况；',
  '4. 要有一份「需要关注的学生」名单，写清楚为什么要关注。',
  '数据你先造一份像真的（三个班、每班三十来个学生、最近几次作业和测验），以后我再换成真的。'
].join('\n')

const freePort = (): Promise<number> => new Promise((done, fail) => {
  const probe = createServer()
  probe.once('error', fail)
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)) })
})

const flat = (text: string | null | undefined, max = 600): string => (text || '').replace(/\s+/g, ' ').trim().slice(0, max)

interface Run {
  page: Page
  home: string
  dir: string
  facts: Record<string, unknown>
  say: (line: string) => void
  /** 等一轮做完；中途停下来等用户点头就当没过 */
  turn: (label: string, minutes: number) => Promise<number>
  /** 界面里报的错（被拦下的联网、脚本错）：应用不该碰网络 */
  viewProblems: string[]
}

test.describe('做应用整体验收（真模型）', () => {
  test.skip(!LIVE && !REPLAY, '真调模型花钱，默认不跑。手动验收：OPENPIPAL_APPS_LIVE=1 npx playwright test app-builder-live')
  test.setTimeout(40 * 60 * 1000)

  let app: IsolatedElectron | null = null
  let current: Run | null = null

  test.afterEach(async () => {
    if (app && current) {
      // 隔离 home 跑完就删：Pal 写的那份应用、装进去的那一份、应用自己的数据先抄出来（不抄 config.json，那里有 key）
      for (const rel of ['workspace', 'plugins', 'plugin-data']) {
        await cp(join(app.home, '.openpipal', rel), join(current.dir, 'home', rel), { recursive: true }).catch(() => undefined)
      }
      await writeFile(join(current.dir, 'facts.json'), JSON.stringify(current.facts, null, 2), 'utf8').catch(() => undefined)
      current.say(`结果：${JSON.stringify(current.facts)}`)
    }
    await app?.dispose()
    app = null
    current = null
  })

  async function start(caseId: string): Promise<Run> {
    const modelConfig = await realModelConfig()
    expect(modelConfig, '隔离 home 里没有模型配置就只会停在"没配 key"').not.toBeNull()
    const dir = join(ARTIFACTS, REPLAY ? `${caseId}-replay` : caseId)
    await rm(dir, { recursive: true, force: true })
    await mkdir(dir, { recursive: true })

    app = await launchIsolatedElectron({
      config: { modelConfig: modelConfig as object },
      // 家目录下的真实路径：这条链要在沙箱里真跑命令（拷样板、自检），临时目录在软链后面会对不上
      homeParent: join(ARTIFACTS, 'tmp-home'),
      // 自己的本机接口端口：默认那个多半被正在用的 OpenPipal 占着
      env: { OPENPIPAL_HTTP_PORT: String(await freePort()) }
    })
    const page = await app.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    const facts: Record<string, unknown> = { model: (modelConfig as { model?: string }).model }
    const logPath = join(dir, 'run.log')
    const say = (line: string): void => { try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响验收 */ } }
    const proc = app.app.process()
    proc.stdout?.on('data', d => say(`[main:out] ${String(d).trimEnd()}`))
    proc.stderr?.on('data', d => say(`[main:err] ${String(d).trimEnd()}`))
    page.on('pageerror', e => say(`[renderer:error] ${e.message}`))
    const viewProblems: string[] = []
    page.on('console', message => {
      const text = message.text()
      if (/Refused to (connect|load|frame|execute)|Content Security Policy|Uncaught|is not defined|SecurityError/i.test(text) && !text.includes('Electron Security Warning')) {
        viewProblems.push(text.slice(0, 300))
      }
    })

    const turn = async (label: string, minutes: number): Promise<number> => {
      const startedAt = Date.now()
      const deadline = startedAt + minutes * 60_000
      const done = waitForTurn(page, deadline)
      const stuck = (async (): Promise<string> => {
        while (Date.now() < deadline) {
          const allow = page.getByRole('button', { name: '允许', exact: true }).first()
          if (await allow.count().catch(() => 0) > 0 && await allow.isVisible().catch(() => false)) {
            return flat(await allow.locator('xpath=ancestor::div[3]').innerText().catch(() => ''), 300) || '（有一张权限卡）'
          }
          await page.waitForTimeout(1500)
          const idle = await page.evaluate(() => (window as StoreWindow).__chatStore?.getState().isStreaming === false).catch(() => true)
          if (idle && Date.now() - startedAt > 20_000) return ''
        }
        return ''
      })()
      const card = await Promise.race([done.then(() => ''), stuck])
      if (card) {
        facts[`${label}AskedUser`] = card
        // 卡上的命令是截断的：把完整的请求和到这一步为止调过的工具都留下
        facts[`${label}AskedUserRequest`] = await page.evaluate(() => {
          const messages = (window as any).__chatStore.getState().messages as any[]
          const pending = [...messages].reverse().find(m => m.permissionRequest)?.permissionRequest
          return pending ? { tool: pending.tool, args: pending.args, reason: pending.reason } : null
        })
        facts[`${label}ToolsSoFar`] = await page.evaluate(() => ((window as any).__chatStore.getState().messages as any[])
          .filter(m => m.role === 'tool').map(m => `${m.toolName} ${String(m.toolArgs || '').slice(0, 400)}`))
        await page.screenshot({ path: join(dir, `${label}-asked-user.png`) })
        throw new Error(`做应用的路上停下来等用户点头了：${card}`)
      }
      await done
      return Date.now() - startedAt
    }
    current = { page, home: app.home, dir, facts, say, turn, viewProblems }
    return current
  }

  /** 第一轮：让它做；看它交出来的是不是一个能装的应用包，记下它是怎么做的 */
  async function build(run: Run, request: string, minutes: number): Promise<{ row: Locator; pkgDir: string }> {
    const { page, facts, dir } = run
    if (REPLAY) {
      // 不调模型：把那份应用放进工作目录，再在对话里摆上「写过它的一个文件」的一轮——成果卡就是从这些记录里认出应用的
      const name = REPLAY.split(/[\\/]/).filter(Boolean).pop() as string
      const target = join(run.home, '.openpipal', 'workspace', name)
      await cp(REPLAY, target, { recursive: true })
      await rm(join(target, '.preview.html'), { force: true })
      await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })
      await page.waitForFunction(() => Boolean((window as any).__chatStore))
      await page.evaluate(async ({ request, file }) => {
        const store = (window as any).__chatStore
        await store.getState().newConversation('general')
        // 真 App 里新建对话后还有一步异步的「读这条对话的记录」（空的），等它落定再摆，否则摆上去的会被它清掉
        await new Promise(resolve => setTimeout(resolve, 1500))
        const now = Date.now()
        store.setState({ messages: [
          { id: 'u1', role: 'user', content: request, timestamp: now - 9000 },
          { id: 't1', role: 'tool', toolName: 'write', toolArgs: JSON.stringify({ path: file }), content: 'ok', timestamp: now - 8000 },
          { id: 'a1', role: 'assistant', content: '（重放：这份应用是上一趟真模型写的）做好了，点下面的「安装」。', timestamp: now - 5000 }
        ] })
      }, { request, file: join(target, 'server.mjs') })
      facts.replayOf = REPLAY
    } else {
      await send(page, request)
      facts.buildMs = await run.turn('build', minutes)
    }
    facts.buildReply = flat(await lastReply(page))
    const trail = await toolTrail(page)
    facts.buildToolCalls = trail.length
    facts.buildTools = trail.reduce<Record<string, number>>((count, step) => ({ ...count, [step.toolName]: (count[step.toolName] ?? 0) + 1 }), {})
    const transcript = await page.evaluate(() => JSON.stringify((window as any).__chatStore.getState().messages.map((m: any) => [m.role, m.toolName, m.toolArgs, typeof m.content === 'string' ? m.content.slice(0, 3000) : ''])))
    facts.readTheSkill = /app-builder[\\/]+SKILL\.md/.test(transcript)
    facts.ranSelfCheck = /scripts[\\/]+check\.mjs/.test(transcript)
    facts.selfCheckSaidReady = transcript.includes('可以交给用户了')
    // 只看它跑过的命令：整段记录里有技能原文，原文里就写着「别 rm -r」，拿整段去找永远是 true
    const deletions = await page.evaluate(() => (window as any).__chatStore.getState().messages
      .filter((m: any) => m.role === 'tool' && m.toolName === 'bash' && /\brm\s+-[a-zA-Z]*r/.test(String(m.toolArgs || '')))
      .map((m: any) => String(m.toolArgs).slice(0, 400)))
    facts.usedRmRf = deletions.length > 0
    if (deletions.length) facts.rmCommands = deletions
    await page.screenshot({ path: join(dir, '01-built.png') })

    const row = page.getByTestId('turn-output-app').last()
    await expect(row, '回复下面没有出现「应用」那一行（没写出一个能认的应用包）').toBeVisible({ timeout: 20_000 })
    facts.cardRow = flat(await row.innerText())
    await expect(row.getByTestId('turn-output-problem'), '这个包装不了').toHaveCount(0)
    await expect(row.getByTestId('turn-output-action')).toHaveText('安装')
    await page.waitForTimeout(600)
    await page.screenshot({ path: join(dir, '02-card.png') })

    // 它写在哪、写成什么样
    const workspace = join(run.home, '.openpipal', 'workspace')
    const packages = (await readdir(workspace, { withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isDirectory() && existsSync(join(workspace, entry.name, 'plugin.json')) && existsSync(join(workspace, entry.name, 'mcp.json')))
      .map(entry => entry.name)
    facts.packagesInWorkspace = packages
    const pkgDir = packages[0] ? join(workspace, packages[0]) : ''
    if (pkgDir) {
      const server = await readFile(join(pkgDir, 'server.mjs'), 'utf8').catch(() => '')
      const ui = await readFile(join(pkgDir, 'ui.html'), 'utf8').catch(() => '')
      const manifest = JSON.parse(await readFile(join(pkgDir, 'plugin.json'), 'utf8'))
      facts.packageName = manifest.name
      facts.packageDescription = manifest.description
      facts.keptTemplateName = manifest.name === 'my-app'
      facts.serverLines = server.split('\n').length
      facts.uiLines = ui.split('\n').length
      facts.toolsDeclared = [...server.matchAll(/registerAppTool\(server,\s*'([^']+)'/g)].map(match => match[1])
      facts.destructiveTools = [...server.matchAll(/registerAppTool\(server,\s*'([^']+)'[\s\S]*?annotations:\s*\{([^}]*)\}/g)]
        .filter(match => /destructiveHint:\s*true/.test(match[2])).map(match => match[1])
      facts.hasPalFile = existsSync(join(pkgDir, 'agents')) && (await readdir(join(pkgDir, 'agents'))).length > 0
      facts.uiUsesHostVariables = (ui.match(/var\(--(color|font|border)-/g) || []).length
    }
    return { row, pkgDir }
  }

  /** 点安装：装上、进左栏、打开 */
  async function install(run: Run, row: Locator): Promise<FrameLocator> {
    const { page, facts, dir } = run
    const clickedAt = Date.now()
    await row.getByRole('button').first().click()
    const pageTitle = page.getByTestId('app-page-title')
    await expect(pageTitle, `点了安装没有打开应用页：${flat(await row.innerText().catch(() => ''))}`).toBeVisible({ timeout: 30_000 })
    facts.appTitle = (await pageTitle.textContent())?.trim()
    const view = page.frameLocator('[data-testid="app-page"] iframe').first()
    await expect(view.locator('body')).not.toBeEmpty({ timeout: 15_000 })
    facts.installToViewMs = Date.now() - clickedAt
    await page.waitForTimeout(2000)
    facts.viewTextAfterOpen = flat(await view.locator('body').innerText(), 900)
    facts.sidebarApps = await page.getByTestId('sidebar-app-title').allTextContents()
    facts.installedHasMarker = existsSync(join(run.home, '.openpipal', 'plugins', String(facts.packageName), '.built-by-pal.json'))
    await page.screenshot({ path: join(dir, '03-installed.png') })
    return view
  }

  test('喝水打卡：一句话要个应用 → 点安装 → 点了有反应、清空先问 → 再改一版点更新', async () => {
    const run = await start('water')
    const { page, facts, dir } = run
    const { row } = await build(run, WATER_BUILD, 14)
    const view = await install(run, row)

    // ---- 用一下：点记一杯的按钮三次，界面上的数字要变，数据要落盘 ----
    const buttons = view.locator('button:visible')
    facts.buttons = await buttons.allTextContents()
    const drink = buttons.filter({ hasText: /喝|记|杯|\+/ }).first()
    for (let i = 0; i < 3; i += 1) {
      await drink.click()
      await page.waitForTimeout(500)
    }
    facts.viewTextAfterThree = flat(await view.locator('body').innerText(), 500)
    facts.askedConsentForNormalClick = (await page.getByTestId('mcp-app-tool-confirm').count()) > 0
    const dataDir = join(run.home, '.openpipal', 'plugin-data', String(facts.packageName))
    const dataFiles = await readdir(dataDir).catch(() => [] as string[])
    facts.dataFiles = dataFiles
    facts.dataAfterThree = dataFiles[0] ? flat(await readFile(join(dataDir, dataFiles[0]), 'utf8'), 300) : ''
    await page.screenshot({ path: join(dir, '04-used.png') })
    expect(facts.viewTextAfterThree, '点了三次，界面上什么都没变').not.toBe(flat(String(facts.viewTextAfterOpen), 500))
    expect(dataFiles.length, '点了三次，数据目录里什么都没有').toBeGreaterThan(0)

    // 清空：这一步该先问一句
    const clear = buttons.filter({ hasText: /清空|清除|全部/ }).first()
    if (await clear.count() > 0) {
      await clear.click()
      const confirm = page.getByTestId('mcp-app-tool-confirm')
      facts.clearAskedFirst = await confirm.waitFor({ timeout: 4000 }).then(() => true, () => false)
      if (facts.clearAskedFirst) {
        facts.clearConfirmText = flat(await confirm.innerText())
        await page.screenshot({ path: join(dir, '05-clear-confirm.png') })
        await page.getByTestId('mcp-app-tool-deny').click()
      }
    } else {
      facts.clearAskedFirst = '界面上没找到清空的按钮'
    }

    // ---- 第二轮：改 ----
    await page.evaluate(() => (window as StoreWindow).__appStore?.getState().setActiveView('chat'))
    await send(page, WATER_EDIT)
    facts.editMs = await run.turn('edit', 10)
    facts.editReply = flat(await lastReply(page), 400)
    facts.editToolCalls = (await toolTrail(page)).length - Number(facts.buildToolCalls)
    await expect(row, '改完之后成果卡上没有应用那一行').toBeVisible({ timeout: 20_000 })
    facts.cardRowAfterEdit = flat(await row.innerText())
    await page.waitForTimeout(600)
    await page.screenshot({ path: join(dir, '06-card-update.png') })
    await expect(row.getByTestId('turn-output-action')).toHaveText('更新')
    const updateAt = Date.now()
    await row.getByRole('button').first().click()
    await expect(view.getByText('喝了一杯').first(), '更新之后界面上没有改过的按钮').toBeVisible({ timeout: 30_000 })
    facts.updateToViewMs = Date.now() - updateAt
    await page.waitForTimeout(1200)
    facts.viewTextAfterUpdate = flat(await view.locator('body').innerText(), 500)
    facts.showsPercent = /%|百分/.test(String(facts.viewTextAfterUpdate))
    facts.viewProblems = run.viewProblems
    await page.screenshot({ path: join(dir, '07-updated.png') })
  })

  test('学情看板：一个老师带三个班 → 跨班总览、每个班、每个学生、需要关注的名单都点得进去', async () => {
    const run = await start('dashboard')
    const { page, facts, dir } = run
    const { row } = await build(run, DASHBOARD_BUILD, 25)
    const view = await install(run, row)
    const body = view.locator('body')
    const textNow = async (): Promise<string> => flat(await body.innerText(), 4000)
    const shotBoth = async (name: string): Promise<void> => {
      await body.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined)
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(dir, `${name}.png`) })
      const tall = await body.evaluate(() => document.documentElement.scrollHeight > window.innerHeight + 40).catch(() => false)
      if (tall) {
        await body.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
        await page.waitForTimeout(300)
        await page.screenshot({ path: join(dir, `${name}-bottom.png`) })
        await body.evaluate(() => window.scrollTo(0, 0))
      }
    }

    // ---- 总览：三个班都在，有「需要关注」----
    const overview = await textNow()
    // 只认「数字 + 班」的：七年级6班、八年级(1)班、3班；「三个班」这种标题不是
    const classLabels = Array.from(new Set((overview.match(/(?:[\u4e00-\u9fa5]{1,3}级)?\s*[（(]?\d{1,2}[)）]?\s*班/g) || []).map(label => label.replace(/\s+/g, ''))))
    facts.classLabels = classLabels
    facts.overviewMentionsAttention = /关注/.test(overview)
    facts.overviewHasNumbers = (overview.match(/\d+(\.\d+)?\s*(分|%)/g) || []).length
    facts.chartsDrawn = await body.evaluate(() => document.querySelectorAll('svg, canvas').length)
    await shotBoth('04-overview')
    expect(classLabels.length, `总览里认不出三个班：${overview.slice(0, 300)}`).toBeGreaterThanOrEqual(3)
    expect(facts.overviewMentionsAttention, '总览里没有「需要关注」的学生').toBe(true)

    /**
     * 点进去：在界面里找「看着能点（手型光标 / 按钮 / 链接）、字里带 pattern」的元素，从最小的那个试起；界面上的字变了才算。
     * 应用是模型现写的，结构每次都不一样，所以不认选择器，只认这两条。
     */
    const clickInto = async (pattern: RegExp, label: string, exclude?: RegExp): Promise<boolean> => {
      const before = await textNow()
      const all = view.locator('body *')
      const hits = await all.evaluateAll((nodes, [source, flags, excludeSource]) => {
        const wanted = new RegExp(source as string, flags as string)
        const unwanted = excludeSource ? new RegExp(excludeSource as string) : null
        const found: Array<{ index: number; area: number; text: string }> = []
        nodes.forEach((node, index) => {
          const el = node as HTMLElement
          const text = (el.innerText || '').replace(/\s+/g, ' ').trim()
          if (!text || text.length > 140 || !wanted.test(text) || (unwanted && unwanted.test(text))) return
          const clickable = getComputedStyle(el).cursor === 'pointer' || /^(BUTTON|A)$/.test(el.tagName) || /^(button|tab|link)$/.test(el.getAttribute('role') || '')
          const rect = el.getBoundingClientRect()
          if (!clickable || rect.width < 8 || rect.height < 8) return
          found.push({ index, area: rect.width * rect.height, text: text.slice(0, 60) })
        })
        return found.sort((x, y) => x.area - y.area).slice(0, 6)
      }, [pattern.source, pattern.flags, exclude?.source ?? ''])
      for (const hit of hits) {
        await all.nth(hit.index).click({ timeout: 3000 }).catch(() => undefined)
        // 点了之后界面要去后端取数据再画：最多等 4 秒，记下实际用了多久。等得太短会把「还没画出来」当成「点了没反应」，
        // 接着去点下一个候选——那时页面已经换了，点到的是别的东西（实录里把学生页上的一行知识点记成了点中的学生）
        const clickedAt = Date.now()
        let changed = false
        while (!changed && Date.now() - clickedAt < 4000) {
          await page.waitForTimeout(150)
          changed = await textNow() !== before
        }
        if (changed) {
          facts[`${label}ClickedOn`] = hit.text
          facts[`${label}ClickToViewMs`] = Date.now() - clickedAt
          await page.waitForTimeout(600)
          return true
        }
      }
      facts[`${label}Candidates`] = hits.map(hit => hit.text)
      return false
    }
    /** 回上一层：应用自己的返回（‹ ← 返回 总览…） */
    const goBack = (): Promise<boolean> => clickInto(/^(‹|<|←|返回|‹ ?返回|回到总览|总览|整体)$/, 'back')

    // ---- 需要关注的名单：有专门的一页就点进去；不管在哪，名单上要写了为什么 ----
    facts.attentionOpened = await clickInto(/^需要关注(的学生)?(\s*\d+\s*人?)?$|看全部.*关注|关注名单|全部\s*\d+\s*人/, 'attention')
    const attention = await textNow()
    facts.attentionViewText = attention.slice(0, 900)
    facts.attentionListsReasons = /不及格|下滑|下降|缺交|迟交|低于|没掌握|薄弱|退步|波动|连续/.test(`${overview} ${attention}`)
    await shotBoth('05-attention')
    if (facts.attentionOpened) await goBack()

    // ---- 点进一个班：字是以班名开头的那一行 / 那张卡（「三个班」这种标题、名单里某个学生那一行都不是）----
    facts.classOpened = await clickInto(/^([\u4e00-\u9fa5]{1,3}级)?\s*[（(]?\d{1,2}[)）]?\s*班(\s|$)/, 'class', /最近\s*\d+\s*分/)
    const classText = await textNow()
    facts.classViewText = classText.slice(0, 700)
    await shotBoth('06-class')

    // ---- 点进一个学生：以姓名开头、后面带着分数的一行（前面可以有名次）----
    facts.studentOpened = await clickInto(
      /^(\d{1,2}\s+)?(?!学情|测验|作业|知识|需要|全部|最近|普遍|三个|数据|返回|姓名|本班|全年|平均|优先|班内|点开|查看|[一二三四五六七八九]年级|高[一二三]|初[一二三])[\u4e00-\u9fa5]{2,4}\s[\s\S]*\d/,
      'student',
      // 「优先 3 人 · 点开名单」这种是去名单的入口，不是一个学生（真模型实录里点中过它，把名单当成了学生页）
      /名单|\d\s*人(\s|$)/
    )
    const studentText = await textNow()
    facts.studentViewText = studentText.slice(0, 700)
    facts.studentViewHasHistory = /测验|作业/.test(studentText) && studentText !== classText
    await shotBoth('07-student')

    facts.viewProblems = run.viewProblems
    facts.askedConsentWhileBrowsing = (await page.getByTestId('mcp-app-tool-confirm').count()) > 0
    expect(facts.attentionListsReasons, '「需要关注」的名单里没写为什么').toBe(true)
    expect(facts.classOpened, `点不进任何一个班：${JSON.stringify(facts.classCandidates ?? [])}`).toBe(true)
    expect(facts.studentOpened, `点不进任何一个学生：${JSON.stringify(facts.studentCandidates ?? [])}`).toBe(true)
    expect(run.viewProblems, '应用的界面里有被拦下的联网 / 脚本错').toEqual([])
  })
})
