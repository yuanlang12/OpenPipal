import { expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { launchIsolatedElectron } from './helpers'
import { drivePermissions, realModelConfig, send, waitForTurn, type StoreWindow } from './live-helpers'
import { runCost } from './bench-cost'
import { HIDDEN_TEST, LEDGER_FILES, REPO_ASK } from './code-task-fixtures'

/**
 * 项目（代码里叫 team）真模型验收（花钱，默认不跑）：一条主对话里一句话交三件互不相干的活，看
 *   主对话有没有分成几条任务、任务是不是同时在做、汇报回没回来、主对话最后怎么跟主人说、成果在不在各自的任务文件夹里。
 *   2026-12-01 起项目里只有一个 AI：没有组长和成员，独立验收是任务里请的帮手（verifier 档位）。
 *   OPENPIPAL_TEAM_LIVE=1 [OPENPIPAL_LIVE_PRESET=gpt-6.1-sol] npx playwright test team-threads-live
 * 不对模型的措辞下断言（提示词型的行为每趟都不一样）：硬断言只有"这一趟跑完了、至少开了一条任务"，其余如实记进 result.json。
 * 产物：tests/artifacts/team-threads-live/<标签>/（截图、run.log、result.json、团队目录、用量流水）。
 *
 * 替主人做装机版验收（所有者 2026-11-15）：
 *   OPENPIPAL_APP=/Applications/OpenPipal.app  起的是装好的那个 App（数据照旧在一次性的隔离目录里，不碰主人的）
 *   TEAM_LIVE_ACCEPT=1  三件活之后再走两段：一条卡住的任务 → 窗口退到后台时系统通知弹没弹（记通知对象的 show / failed，
 *     再截屏幕右上角）→ 点通知回不回那条任务（鼠标点不了系统横幅，这里是在主进程里发一次 click 事件，只验 App 这一侧）；
 *     加一条每周复盘、手动跑一次 → 消息进没进主对话。两段的结果记进 accept.json，不下硬断言。
 *
 * 改代码的项目（TEAM_LIVE_REPO=1）：项目的代码仓库是一个现造的记账小工具（/tmp 下，带 AGENTS.md 和自己的测试），一句话交一个 bug 和一个新功能。
 *   跑完另外收：每条任务的分支和提交、副本里仓库自己的测试、隐藏验收测试（按题面里写明的接口判，不认写法）、两条都合进去以后隐藏测试还过不过、
 *   主人的工作区动没动、试合并的结论、验收帮手拿没拿到 App 附上的原话。都记进 result.json 的 code，不下硬断言。
 */
const ON = !!process.env.OPENPIPAL_TEAM_LIVE
const MINUTES = Number(process.env.TEAM_LIVE_MINUTES || 25)
const TAG = process.env.TEAM_LIVE_TAG?.trim() || 'run'
const OUT = join('tests/artifacts/team-threads-live', TAG)
const TEAM = 'd4d4d4d4-0000-4000-8000-000000000004'
const APP = process.env.OPENPIPAL_APP?.trim()
const ACCEPT = !!process.env.TEAM_LIVE_ACCEPT
const BLOCK_ASK = process.env.TEAM_LIVE_BLOCK_ASK?.trim() ||
  '再开一条任务：把刚才那份家长通知发到学校的公众号上。公众号的账号密码我还没给过，做到要登录那一步就停下来问我要，别自己试着登录。'
const run = promisify(execFile)
interface Notice { title: string; body: string; at: number; shown: boolean; failed: string }
type MainGlobal = { __notices?: Notice[]; __noticeObjects?: Array<{ emit(name: string): boolean }> }
const REPO_MODE = !!process.env.TEAM_LIVE_REPO
const REPO = join('/tmp', `openpipal-code-live-${TAG}`, 'ledger')
const ASK = process.env.TEAM_LIVE_ASK?.trim() || (REPO_MODE ? REPO_ASK :
  '下周五学校办读书会，帮我准备三样东西：1）一张活动海报，做成网页，双击就能打开；2）一份给家长的通知，300 字左右；3）一张现场流程表，从 18:30 签到排到 20:30 结束。三样互不依赖，分头做。')


interface ThreadState { id: string; title: string; group: string; ask?: string; note?: string }
type Api = {
  listTeamThreads?: (id: string) => Promise<ThreadState[]>
  getConversationMessages?: (id: string) => Promise<Array<{ role: string; content?: string; messageKind?: string; toolName?: string; toolArgs?: string }>>
  listConversations?: () => Promise<unknown[]>
  listTasks?: () => Promise<Array<{ id: string; name?: string; teamId?: string; silentLog?: unknown[] }>>
  triggerTaskNow?: (id: string) => Promise<{ ok: boolean; error?: string }>
  onPermissionRequestInline?: (fn: (req: { requestId: string; conversationId?: string; executionId?: string }) => void) => unknown
  respondPermissionInline?: (id: string, ok: boolean, session?: boolean, executionId?: string, conversationId?: string) => void
}

test.describe('项目：真模型验收', () => {
  test.skip(!ON, '真调模型花钱，默认不跑。OPENPIPAL_TEAM_LIVE=1 npx playwright test team-threads-live')
  test.setTimeout((MINUTES + 8) * 60 * 1000)

  test('一句话三件活：分成任务、同时做、汇报回来', async () => {
    process.env.OPENPIPAL_LIVE_PRESET = process.env.OPENPIPAL_LIVE_PRESET || 'gpt-6.1-sol'
    const modelConfig = await realModelConfig()
    expect(modelConfig, '没有可用的模型配置').not.toBeNull()
    const model = String((modelConfig as { model?: string }).model)
    mkdirSync(OUT, { recursive: true })
    const say = (line: string): void => { try { appendFileSync(join(OUT, 'run.log'), `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响验收 */ } }

    const { app, home, dispose } = await launchIsolatedElectron({ config: { modelConfig: modelConfig as object }, env: { OPENPIPAL_HTTP_PORT: '3145' }, ...(APP ? { appPath: APP } : {}) })
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      const proc = app.process()
      proc.stdout?.on('data', d => say(`[main:out] ${String(d).trimEnd()}`))
      proc.stderr?.on('data', d => say(`[main:err] ${String(d).trimEnd()}`))
      page.on('pageerror', e => say(`[renderer:error] ${e.message}`))
      await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
      say(`EVAL 起的是 ${APP ? `装机版 ${APP}` : '仓库里的构建'}`)

      // 验收要看系统通知：在主进程里给通知对象挂个记录（照常调原来的 show，只多记一笔），另起一个循环，通知一出来就截屏幕右上角
      const watch = { done: false, shots: [] as string[] }
      let watcher: Promise<void> = Promise.resolve()
      const readNotices = (): Promise<Notice[]> => app.evaluate(() => (globalThis as unknown as MainGlobal).__notices ?? []).catch(() => [])
      if (ACCEPT) {
        const hooked = await app.evaluate(({ Notification }) => {
          const g = globalThis as unknown as MainGlobal
          if (g.__notices) return 'already'
          g.__notices = []
          g.__noticeObjects = []
          const show = Notification.prototype.show
          Notification.prototype.show = function (this: InstanceType<typeof Notification>): void {
            const entry: Notice = { title: this.title, body: this.body, at: Date.now(), shown: false, failed: '' }
            g.__notices!.push(entry)
            g.__noticeObjects!.push(this)
            this.once('show', () => { entry.shown = true })
            this.once('failed', (_event: unknown, error: unknown) => { entry.failed = String(error) })
            show.call(this)
          }
          return `supported=${Notification.isSupported()}`
        }).catch(error => `挂不上：${String(error)}`)
        say(`EVAL 通知记录 ${hooked}`)
        // 窗口退到后台、被别的窗口盖住时页面会停掉动画帧，脚本的点击和等待跟着卡死：验收这一趟不让它降速
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setBackgroundThrottling(false))
        const screen = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().bounds)
        const corner = `${screen.x + screen.width - 460},${screen.y},460,320`
        watcher = (async () => {
          let seen = 0
          while (!watch.done) {
            const count = (await readNotices()).length
            for (; seen < count; seen += 1) {
              for (const [suffix, wait] of [['a', 900], ['b', 1600]] as const) {
                await new Promise(r => setTimeout(r, wait))
                const file = join(OUT, `notice-${seen + 1}${suffix}.png`)
                await run('screencapture', ['-x', '-R', corner, file]).then(() => watch.shots.push(file), error => say(`EVAL 截屏失败 ${String(error)}`))
              }
            }
            await new Promise(r => setTimeout(r, 600))
          }
        })()
      }

      // 一个成了形的项目：直接写盘再重载（新建项目本身另有验收，这里不花那一轮的钱）
      const data = join(home, '.openpipal')
      mkdirSync(join(data, 'teams', TEAM, 'shared'), { recursive: true })
      const teamName = REPO_MODE ? '记账小工具' : '读书会运营'
      writeFileSync(join(data, 'teams', TEAM, 'team.md'), REPO_MODE
        ? `---\nname: ${teamName}\ntier: auto\n---\n\n我们维护一个记账小工具的代码。改动要有测试，合并前我自己看。\n`
        : `---\nname: ${teamName}\ntier: auto\n---\n\n我们负责学校读书会的筹备和宣传。交出去的东西要能直接打开、直接用。\n`)
      let repoBase = ''
      if (REPO_MODE) {
        await rm(join(REPO, '..'), { recursive: true, force: true })
        for (const [rel, text] of Object.entries(LEDGER_FILES)) { mkdirSync(dirname(join(REPO, rel)), { recursive: true }); writeFileSync(join(REPO, rel), text) }
        await git(REPO, 'init', '-q', '-b', 'main')
        await git(REPO, 'add', '.')
        await git(REPO, 'commit', '-qm', '记账：起点')
        repoBase = (await git(REPO, 'rev-parse', 'HEAD')).trim()
        mkdirSync(join(data, 'teams', TEAM, 'tools'), { recursive: true })
        writeFileSync(join(data, 'teams', TEAM, 'tools', 'config.json'), JSON.stringify({ workingDir: REPO }))
        say(`EVAL 代码仓库 ${REPO} 起点 ${repoBase}`)
      }
      await page.reload()
      const teamRow = page.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
      await expect(teamRow).toContainText(teamName, { timeout: 30_000 })
      await teamRow.getByTestId('team-toggle').click()
      await expect(page.getByTestId('team-overview').getByTestId('team-overview-main')).toHaveAttribute('data-active', 'true')

      // 后台任务弹的"要你同意"的卡不在眼前这条对话里：替主人点允许，记个数
      await page.evaluate(() => {
        const w = window as unknown as { __bgApprovals?: number; __chatStore?: { getState(): { activeConversationId: string | null } }; api: Api }
        w.__bgApprovals = 0
        w.api.onPermissionRequestInline?.((req) => {
          if (!req.conversationId || req.conversationId === w.__chatStore?.getState().activeConversationId) return
          w.__bgApprovals = (w.__bgApprovals || 0) + 1
          w.api.respondPermissionInline?.(req.requestId, true, false, req.executionId, req.conversationId)
        })
      })
      const teamState = (): Promise<{ threads: ThreadState[]; lastIsReport: boolean; mainId?: string }> => page.evaluate(async (teamId) => {
        const w = window as StoreWindow & { api?: Api }
        const store = w.__chatStore?.getState() as unknown as { conversations?: Array<{ id: string; teamId?: string; config?: { teamMain?: boolean } }> }
        // 主对话处理汇报那一轮跑完才落盘，光看最后一条消息看不出它还在忙（2026-12-02 因此提前收工过一次）：有结果、但汇报还没送到的任务也算没安静
        const all = ((await w.api?.listConversations?.()) ?? []) as Array<{ teamId?: string; config?: { teamThread?: { outcome?: string; deliveredAt?: number } } }>
        const undelivered = all.some(c => c.teamId === teamId && !!c.config?.teamThread?.outcome && !c.config.teamThread.deliveredAt)
        const threads = (await w.api?.listTeamThreads?.(teamId)) ?? []
        const main = store.conversations?.find(c => c.teamId === teamId && c.config?.teamMain)
        const msgs = main ? (await w.api?.getConversationMessages?.(main.id)) ?? [] : []
        const last = msgs.filter(m => m.role !== 'tool' && m.messageKind !== 'runtime-context').pop()
        return { threads: threads.map(t => ({ id: t.id, title: t.title, group: t.group, ask: t.ask, note: t.note })), lastIsReport: undelivered || last?.messageKind === 'thread-report', mainId: main?.id }
      }, TEAM)

      // ── 发话，等主对话这一轮；然后盯着任务直到全部安静 ──
      const t0 = Date.now()
      const deadline = t0 + MINUTES * 60 * 1000
      const permissions: string[] = []
      const stop = { done: false }
      const driver = drivePermissions(page, permissions, deadline, undefined, [], stop)
      await send(page, ASK)
      let mainDone = await waitForTurn(page, deadline).then(() => true, () => false)
      const mainSeconds = Math.round((Date.now() - t0) / 1000)
      say(`EVAL 主对话第一轮 ${mainDone ? '结束' : '超时'}，用时 ${mainSeconds} 秒`)
      await page.screenshot({ path: join(OUT, '01-main-first-turn.png') })
      // 主对话先弹了提问表单：像想先看到东西的主人那样点「都由你定」，问了什么记进 result.json（问不问是模型的判断，不下断言）；最多两次
      const asked: string[] = []
      for (let round = 0; round < 2 && mainDone; round += 1) {
        const youDecide = page.getByTestId('ask-user-you-decide').last()
        if (!(await youDecide.isVisible().catch(() => false))) break
        asked.push((await page.getByTestId('needs-you-dock').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600))
        say(`EVAL 主对话先问了：${asked[asked.length - 1]}`)
        await youDecide.click()
        mainDone = await waitForTurn(page, deadline).then(() => true, () => false)
        say(`EVAL 点了「都由你定」，这一轮${mainDone ? '结束' : '超时'}（累计 ${Math.round((Date.now() - t0) / 1000)} 秒）`)
      }

      let peakWorking = 0
      let quietPolls = 0
      let lastLine = ''
      let shotWorking = false
      let finished = false
      const timeline: Array<{ at: number; line: string }> = []
      while (mainDone && Date.now() < deadline) {
        const state = await teamState().catch(() => null)
        if (state) {
          const working = state.threads.filter(t => t.group === 'working').length
          peakWorking = Math.max(peakWorking, working)
          const line = state.threads.map(t => `${t.title}=${t.group}${t.ask ? `(等同意 ${t.ask})` : ''}`).join('，') + (state.lastIsReport ? '；汇报待主对话处理' : '')
          if (line !== lastLine) { timeline.push({ at: Math.round((Date.now() - t0) / 1000), line }); say(`EVAL 任务：${line || '（没有开任务）'}`); lastLine = line }
          if (working >= 2 && !shotWorking) { shotWorking = true; await page.screenshot({ path: join(OUT, '02-threads-working.png') }) }
          const busy = working > 0 || state.lastIsReport
          quietPolls = busy ? 0 : quietPolls + 1
          if (quietPolls >= 3) { finished = true; break }
        }
        await page.waitForTimeout(4000)
      }
      stop.done = true
      await Promise.race([driver, new Promise(r => setTimeout(r, 1500))])
      const seconds = Math.round((Date.now() - t0) / 1000)

      // ── 收证据（先把盘上的东西拷出来：后面哪一步出错，这一趟花的钱也不白花）──
      const data0 = join(home, '.openpipal')
      for (const rel of ['teams', 'usage.jsonl', 'audit.log', 'conversations', 'sessions-v4']) await cp(join(data0, rel), join(OUT, rel), { recursive: true }).catch(() => undefined)
      const final = await teamState()
      await page.mouse.move(4, 4)
      await page.waitForTimeout(800)
      await page.screenshot({ path: join(OUT, '03-main-final.png') })
      const overview = page.getByTestId('team-overview')
      const firstThread = overview.getByTestId('team-thread-row').first()
      if (await firstThread.count() > 0) {
        await firstThread.locator('button').first().click()
        await page.waitForTimeout(1500)
        await page.mouse.move(4, 4)
        await page.screenshot({ path: join(OUT, '04-thread.png') })
        await overview.getByTestId('team-overview-tab-library').click()
        await page.waitForTimeout(800)
        await page.screenshot({ path: join(OUT, '05-library.png') })
      }
      const evidence = await page.evaluate(async ({ mainId, threadIds }) => {
        const w = window as StoreWindow & { api?: Api; __bgApprovals?: number }
        const read = async (id?: string) => (id ? (await w.api?.getConversationMessages?.(id)) ?? [] : [])
        const main = await read(mainId)
        const threads = await Promise.all(threadIds.map(read))
        const all = main.concat(...threads)
        const replies = main.filter(m => m.role === 'assistant' && (!m.messageKind || m.messageKind === 'assistant')).map(m => String(m.content ?? '').slice(0, 1500))
        return {
          mainReplies: replies,
          reports: main.filter(m => m.messageKind === 'thread-report').length,
          followUps: threads.reduce((n, msgs) => n + msgs.filter(m => m.messageKind === 'thread-brief' && String(m.content ?? '').includes('· 跟进]')).length, 0),
          toolCounts: all.filter(m => m.role === 'tool').reduce<Record<string, number>>((acc, m) => { const k = String(m.toolName || ''); acc[k] = (acc[k] || 0) + 1; return acc }, {}),
          helperUsages: all.filter(m => m.role === 'tool' && m.toolName === 'subagent').flatMap(m => { try { const a = JSON.parse(m.toolArgs || '{}'); return a.usage ? [{ ...a.usage, modelId: a.modelId }] : [] } catch { return [] } }),
          backgroundApprovals: w.__bgApprovals || 0
        }
      }, { mainId: final.mainId, threadIds: final.threads.map(t => t.id) })

      const shared = join(data, 'teams', TEAM, 'shared')
      const files: Record<string, string[]> = {}
      for (const folder of readdirSync(shared, { withFileTypes: true })) {
        files[folder.name] = folder.isDirectory() ? (readdirSync(join(shared, folder.name), { recursive: true }) as string[]).filter(name => !name.includes('node_modules')).slice(0, 60) : ['（文件，不在任务文件夹里）']
      }
      // 模型目录里查不到单价（比如 opencode-go 上的包月模型）就只记原因，不让整趟证据作废
      const costOf = (helperUsages: typeof evidence.helperUsages): ReturnType<typeof runCost> | { error: string } => {
        try { return runCost(join(data, 'usage.jsonl'), helperUsages, model) } catch (error) { return { error: String(error) } }
      }
      const cost = costOf(evidence.helperUsages)
      const repoRecords = REPO_MODE ? await page.evaluate(async (teamId) => {
        const w = window as unknown as { api?: { listConversations?: () => Promise<Array<{ teamId?: string; title?: string; config?: { teamThread?: { repo?: { dir: string; branch: string; base: string }; merge?: unknown; ownerWords?: string } } }>> } }
        return ((await w.api?.listConversations?.()) ?? []).flatMap(c => c.teamId === teamId && c.config?.teamThread?.repo
          ? [{ title: c.title ?? '', repo: c.config.teamThread.repo, merge: c.config.teamThread.merge, ownerWords: c.config.teamThread.ownerWords }] : [])
      }, TEAM) : []
      const code = REPO_MODE ? await codeEvidence(repoRecords, repoBase, OUT).catch(error => ({ error: String(error) })) : undefined
      const result = {
        ...(code ? { code } : {}),
        model, ask: ASK, asked, finished, seconds, mainSeconds, peakWorking,
        threads: final.threads.map(({ title, group, note }) => ({ title, group, note })),
        reports: evidence.reports, followUps: evidence.followUps, permissions: permissions.length, backgroundApprovals: evidence.backgroundApprovals,
        toolCounts: evidence.toolCounts, files, timeline, mainReplies: evidence.mainReplies, cost
      }
      writeFileSync(join(OUT, 'result.json'), JSON.stringify(result, null, 2), 'utf8')
      say(`EVAL 结果：${JSON.stringify({ ...result, mainReplies: undefined, files: undefined })}`)

      if (ACCEPT && mainDone) {
        const accept: Record<string, unknown> = { app: APP ?? '仓库里的构建' }
        const save = (): void => writeFileSync(join(OUT, 'accept.json'), JSON.stringify({ ...accept, shots: watch.shots, cost: costOf([]) }, null, 2), 'utf8')
        const until = Math.max(deadline, Date.now() + 12 * 60 * 1000)
        const stop2 = { done: false }
        const driver2 = drivePermissions(page, permissions, until, undefined, [], stop2)
        const quiet = async (): Promise<Awaited<ReturnType<typeof teamState>> | null> => {
          let polls = 0
          let state: Awaited<ReturnType<typeof teamState>> | null = null
          while (Date.now() < until) {
            state = await teamState().catch(() => null)
            if (state) {
              const line = state.threads.map(t => `${t.title}=${t.group}`).join('，') + (state.lastIsReport ? '；汇报待主对话处理' : '')
              if (line !== lastLine) { say(`EVAL 任务：${line}`); lastLine = line }
              polls = state.threads.some(t => t.group === 'working') || state.lastIsReport ? 0 : polls + 1
              if (polls >= 3) return state
            }
            await page.waitForTimeout(4000)
          }
          return state
        }
        const streaming = (): Promise<boolean> => page.evaluate(() => (window as StoreWindow).__chatStore?.getState().isStreaming === true)
        // 等眼前这条对话的一轮开始又结束。不用 waitForFunction：它跟着动画帧轮询，窗口在后台时不可靠
        const turn = async (): Promise<boolean> => {
          const startBy = Date.now() + 60_000
          while (!(await streaming())) { if (Date.now() > startBy) return false; await page.waitForTimeout(150) }
          while (await streaming()) { if (Date.now() > until) return false; await page.waitForTimeout(1000) }
          return true
        }
        const shot = (name: string): Promise<void> => page.screenshot({ path: join(OUT, name), timeout: 20_000 }).then(() => undefined, error => say(`EVAL 截图 ${name} 失败：${String(error).split('\n')[0]}`))
        const tasksOfTeam = (): Promise<Array<{ id: string; silentLog?: unknown[] }>> => page.evaluate(async teamId => ((await (window as unknown as { api: Api }).api.listTasks?.()) ?? []).filter(task => task.teamId === teamId), TEAM)
        const conversationCount = (): Promise<number> => page.evaluate(async () => ((await (window as unknown as { api: Api }).api.listConversations?.()) ?? []).length)
        const toMain = async (): Promise<void> => {
          await page.evaluate(() => (window as StoreWindow).__appStore?.getState().setActiveView('chat'))
          await overview.getByTestId('team-overview-tab-tasks').click()
          await overview.getByTestId('team-overview-main').click()
          await expect(overview.getByTestId('team-overview-main')).toHaveAttribute('data-active', 'true', { timeout: 15_000 })
        }

        // ── 一条卡住的任务：窗口退到后台，看通知 ──
        try {
          await toMain()
          const before = (await readNotices()).length
          const known = new Set(final.threads.map(t => t.id))
          await page.locator('textarea').first().fill(BLOCK_ASK)
          await page.locator('[data-testid="send-btn"]').first().click()
          // 话发出去就让窗口失去焦点（还摆在屏幕上，只是不再是当前窗口）——主人切去干别的事就是这个状态
          const window0 = await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.blur(); w.showInactive(); return { visible: w.isVisible(), focused: w.isFocused() } })
          say(`EVAL 窗口退到后台：${JSON.stringify(window0)}`)
          if (!(await turn())) say('EVAL 卡住那一段：主对话这一轮没等到结束')
          const state = await quiet()
          await page.waitForTimeout(4000) // 最后一条通知的两张截图
          const notices = (await readNotices()).slice(before)
          const blocked = state?.threads.find(t => !known.has(t.id) && t.group === 'waiting') ?? state?.threads.find(t => !known.has(t.id))
          accept.blocked = { ask: BLOCK_ASK, window: window0, thread: blocked ?? null, notices }
          say(`EVAL 卡住那一段：任务 ${JSON.stringify(blocked ?? null)}，通知 ${JSON.stringify(notices)}`)
          await shot('06-blocked-main.png')
          save()

          // 点通知：发一次 click 事件（App 自己挂的那个处理函数会把窗口叫回来、打开那条对话）
          const mine = notices.map((n, i) => ({ n, i })).filter(({ n }) => blocked && n.title === blocked.title)
          const index = (mine.find(({ n }) => n.body.startsWith('卡住了')) ?? mine[0])?.i ?? -1
          if (index >= 0 && blocked) {
            const windowBefore = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())
            await app.evaluate((_electron, at) => (globalThis as unknown as MainGlobal).__noticeObjects?.[at]?.emit('click'), before + index)
            const opened = await page.waitForFunction(id => (window as unknown as { __chatStore?: { getState(): { activeConversationId: string | null } } }).__chatStore?.getState().activeConversationId === id, blocked.id, { timeout: 15_000 }).then(() => true, () => false)
            const windowAfter = await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; return { visible: w.isVisible(), focused: w.isFocused() } })
            const title = await page.getByTestId('thread-title').textContent({ timeout: 5000 }).catch(() => null)
            accept.click = { simulated: true, notice: notices[index], focusedBefore: windowBefore, windowAfter, openedThread: opened, titleShown: title }
            say(`EVAL 点通知（模拟）：${JSON.stringify(accept.click)}`)
            await page.waitForTimeout(800)
            await shot('07-after-notice-click.png')
          } else {
            accept.click = { simulated: true, skipped: '没有以这条任务为标题的通知' }
          }
        } catch (error) {
          accept.blockedError = String(error)
          say(`EVAL 卡住那一段出错：${String(error)}`)
        }
        save()

        // ── 加一条每周复盘，手动跑一次：消息进主对话，不另开对话 ──
        try {
          await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.show(); w.focus() })
          await toMain()
          const conversationsBefore = await conversationCount()
          await overview.getByTestId('team-overview-tab-automations').click()
          await overview.getByTestId('team-add-retro').click()
          await expect(overview.getByTestId('team-automation-item')).toHaveCount(1, { timeout: 15_000 })
          await shot('08-automation-added.png')
          // 照主人的走法：点这一条去自动化页，点「立即执行一次」；按钮点不到才退到直接调接口，并记下来
          let via = '界面上的「立即执行一次」'
          try {
            await overview.getByTestId('team-automation-item').click()
            const zap = page.getByTitle('立即执行一次', { exact: true })
            await expect(zap).toHaveCount(1, { timeout: 10_000 })
            await zap.hover({ timeout: 5000 })
            await shot('09-automation-page.png')
            await zap.click({ timeout: 5000 })
          } catch (error) {
            via = `接口（界面按钮没点到：${String(error).split('\n')[0]}）`
            await page.evaluate(id => (window as unknown as { api: Api }).api.triggerTaskNow?.(id), (await tasksOfTeam())[0]?.id ?? '')
          }
          const startedAt = Date.now()
          await toMain()
          const label = page.getByTestId('automation-message-from')
          const arrived = await label.first().waitFor({ state: 'visible', timeout: 4 * 60 * 1000 }).then(() => true, () => false)
          // 主对话这一轮答完：最后一条（不算工具）是它的回话，且连着三次没再变
          let reply = ''
          let stable = 0
          while (arrived && Date.now() < until && stable < 3) {
            const last = await page.evaluate(async id => {
              const msgs = (await (window as unknown as { api: Api }).api.getConversationMessages?.(id)) ?? []
              const tail = msgs.filter(m => m.role !== 'tool' && m.messageKind !== 'runtime-context').pop()
              return tail && tail.role === 'assistant' && (!tail.messageKind || tail.messageKind === 'assistant') ? String(tail.content ?? '') : ''
            }, final.mainId ?? '')
            stable = last && last === reply ? stable + 1 : 0
            reply = last
            await page.waitForTimeout(3000)
          }
          accept.automation = {
            triggeredVia: via, arrivedInMain: arrived, label: arrived ? await label.last().textContent() : null,
            seconds: Math.round((Date.now() - startedAt) / 1000), reply: reply.slice(0, 1500),
            conversationsBefore, conversationsAfter: await conversationCount(),
            silentRuns: (await tasksOfTeam())[0]?.silentLog?.length ?? 0
          }
          say(`EVAL 自动化：${JSON.stringify(accept.automation)}`)
          await page.mouse.move(4, 4)
          await page.waitForTimeout(800)
          await shot('10-automation-in-main.png')
        } catch (error) {
          accept.automationError = String(error)
          say(`EVAL 自动化那一段出错：${String(error)}`)
        }
        stop2.done = true
        await Promise.race([driver2, new Promise(r => setTimeout(r, 1500))])
        accept.notices = await readNotices()
        for (const rel of ['teams', 'usage.jsonl', 'audit.log', 'conversations', 'sessions-v4']) await cp(join(data0, rel), join(OUT, rel), { recursive: true, force: true }).catch(() => undefined)
        save()
      }
      watch.done = true
      await Promise.race([watcher, new Promise(r => setTimeout(r, 4000))])

      expect(mainDone, '主对话第一轮没跑完').toBe(true)
      expect(final.threads.length, '主对话一条任务都没开').toBeGreaterThan(0)
      expect(finished, `${MINUTES} 分钟内没有全部安静下来`).toBe(true)
    } finally {
      await dispose()
    }
  })
})

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await run('git', ['-c', 'user.name=主人', '-c', 'user.email=owner@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], { cwd })).stdout

/** node --test 跑一个目录：退出码、通过 / 失败数、失败的用例名 */
async function nodeTest(cwd: string, files: string[] = []): Promise<{ exit: number; pass: number; fail: number; failed: string[] }> {
  const out = await run(process.execPath, ['--test', ...files], { cwd, timeout: 120_000 }).then(r => ({ code: 0, text: r.stdout }), (e: { code?: number; stdout?: string }) => ({ code: typeof e.code === 'number' ? e.code : 1, text: e.stdout ?? '' }))
  const num = (key: string): number => Number(new RegExp(`^# ${key} (\\d+)`, 'm').exec(out.text)?.[1] ?? 0)
  return { exit: out.code, pass: num('pass'), fail: num('fail'), failed: Array.from(out.text.matchAll(/^not ok \d+ - (.+)$/gm), m => m[1]) }
}

/** 一个提交上的代码拿出来跑隐藏验收（不动任何工作区） */
async function hiddenOn(commit: string): Promise<Awaited<ReturnType<typeof nodeTest>>> {
  const dir = await mkdtemp(join(tmpdir(), 'openpipal-hidden-'))
  try {
    await run('/bin/sh', ['-c', `git -C '${REPO}' archive ${commit} | tar -x -C '${dir}'`])
    mkdirSync(join(dir, 'test'), { recursive: true })
    writeFileSync(join(dir, 'test', 'hidden.acceptance.test.js'), HIDDEN_TEST)
    return await nodeTest(dir, ['test/hidden.acceptance.test.js'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 改代码那一趟的证据：每条任务的分支、提交、自己的测试、隐藏验收、试合并结论；都合进去以后；主人的工作区；验收帮手拿没拿到 App 附上的事实 */
type RepoRecord = { title: string; repo: { dir: string; branch: string; base: string }; merge?: unknown; ownerWords?: string }
async function codeEvidence(records: RepoRecord[], base: string, out: string): Promise<Record<string, unknown>> {
  const tasks = []
  for (const r of records) {
    const tip = (await git(REPO, 'rev-parse', `refs/heads/${r.repo.branch}`).catch(() => '')).trim()
    tasks.push({
      title: r.title, branch: r.repo.branch, merge: r.merge, ownerWordsChars: r.ownerWords?.length ?? 0,
      commits: tip ? (await git(REPO, 'log', '--format=%s', `${base}..${tip}`)).trim().split('\n').filter(Boolean) : [],
      changed: tip ? (await git(REPO, 'diff', '--stat', base, tip)).trim().split('\n').slice(-1)[0] : '',
      uncommitted: existsSync(r.repo.dir) ? (await git(r.repo.dir, 'status', '--porcelain')).trim().split('\n').filter(Boolean).length : null,
      ownTests: existsSync(r.repo.dir) ? await nodeTest(r.repo.dir) : null,
      hidden: tip ? await hiddenOn(tip) : null
    })
  }
  // 主人把这几条分支依次合进 main 会怎样（在一份临时克隆里合，不动主人的仓库）
  const merged: Record<string, unknown> = {}
  const clone = await mkdtemp(join(tmpdir(), 'openpipal-merge-'))
  try {
    await git(clone, 'clone', '-q', REPO, 'x')
    const x = join(clone, 'x')
    for (const r of records) {
      await git(x, 'fetch', '-q', 'origin', `${r.repo.branch}:${r.repo.branch}`).catch(() => '')
      const ok = await git(x, 'merge', '--no-edit', '-q', r.repo.branch).then(() => true, async () => { await git(x, 'merge', '--abort').catch(() => ''); return false })
      merged[r.repo.branch] = ok ? '合进去了' : '冲突，没合'
    }
    // 合出来的提交只在克隆里：就地跑隐藏验收
    mkdirSync(join(x, 'test'), { recursive: true })
    writeFileSync(join(x, 'test', 'hidden.acceptance.test.js'), HIDDEN_TEST)
    merged.hidden = await nodeTest(x, ['test/hidden.acceptance.test.js'])
  } finally {
    await rm(clone, { recursive: true, force: true })
  }
  const log = existsSync(join(out, 'run.log')) ? readFileSync(join(out, 'run.log'), 'utf8') : ''
  return {
    base, tasks, mergedAll: merged,
    owner: { head: (await git(REPO, 'rev-parse', 'HEAD')).trim(), headUnchanged: (await git(REPO, 'rev-parse', 'HEAD')).trim() === base, status: (await git(REPO, 'status', '--porcelain')).trim() },
    verifierCalls: (log.match(/请子 agent verifier/g) ?? []).length,
    verifierWithFacts: (log.match(/请子 agent verifier[^\n]*附上 App 取的事实/g) ?? []).length,
    baseHidden: await hiddenOn(base)
  }
}
