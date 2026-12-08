import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'

/**
 * 项目（代码里叫 team）整条链路（真 Electron、真运行时、真文件；模型是本机一个照剧本回话的假服务，不花钱）。
 * 2026-12-01 起项目里只有一个 AI：主对话里协调、每条任务自己做完，独立验收是任务里请的帮手（verifier 档位），没有组长和成员。
 * 要起真窗口，默认不跑：
 *   OPENPIPAL_TEAM_LOOK=1 npx playwright test team-threads-realapp
 *   加 OPENPIPAL_APP=/Applications/OpenPipal.app 就是拿装好的那个 App 走同一遍（数据照旧在隔离目录里）；截图另放 -packaged 目录
 * 走的是：主人在主对话里说一句 → 主对话用 team_thread 开两条任务 → 任务在后台各自跑（一条写出成品、请验收帮手验过，一条卡在账号上）
 * → 出了成品的那条收尾时过交付检查：判定器拿到的是主人的原话（没写 ACCEPTANCE.md 也照样判，不因为没写标准打回）
 * → 汇报回主对话、主对话跑一轮（只开了任务的那几轮主对话里没有成果卡）→ 主人直接在卡住的任务里给账号 → 任务做完，主对话只记一笔、没有再跑一轮
 * → 主人在主对话里顺手要一件小东西 → 主对话自己做掉，过同一道交付检查，这一轮下面摆出只列它自己成品的成果卡
 * → 项目的自动化到点：消息进主对话、主对话当场答，不另开对话
 * 开头先往资料库里放资料（系统的选择框、重名对话框、废纸篓在主进程里换成假的，文件是真的复制）：做任务的那条在提示词里看得到、真的读得到；
 * 项目设置里改一条、删一条项目记忆，磁盘上跟着变
 * → 又派两条活，做到一半按下「暂停项目」：全停、输入框换成「继续」；继续 → 归档（左栏收起）→ 从「我的 Pal」找回来恢复。
 * 截图在 tests/artifacts/team-threads-realapp/。
 */
const ON = !!process.env.OPENPIPAL_TEAM_LOOK
const APP = process.env.OPENPIPAL_APP?.trim()
const ARTIFACTS = APP ? 'tests/artifacts/team-threads-realapp-packaged' : 'tests/artifacts/team-threads-realapp'
const MODEL = 'team-script-model'
const TEAM = 'd4d4d4d4-0000-4000-8000-000000000004'
/** 认得出是哪一种对话的那一句（主进程 team-store buildTeamPromptLayer、resources/subagents/verifier.md 里的原话） */
const MAIN_MARK = '这里是项目的主对话'
const TASK_MARK = '这条任务是在项目的主对话里开出来的'
const HELPER_MARK = '你是 OpenPipal 的「验收帮手」'
/** 交付检查的判定器（goal-checker.ts GOAL_CHECKER_SYSTEM_PROMPT 的开头） */
const JUDGE_MARK = 'goal completion judge'
/** 主对话自己做的那件小活 */
const SMALL_JOB = '顺手做一张读书会签到表，三列：姓名、班级、签到时间。'

type Msg = { role: string; content?: unknown; tool_calls?: unknown[] }
const textOf = (m: Msg): string => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p?.text ?? '').join('') : ''

/** 照剧本回话：看系统提示认出是主对话、任务还是任务里请来的验收帮手，看这一轮已经调过几次工具决定下一步 */
function script(messages: Msg[]): { text: string } | { tool: string; args: Record<string, unknown> } {
  const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(textOf).join('\n')
  // 这一轮 = 上一条"不带工具调用的助手回复"之后的所有消息
  let start = 0
  messages.forEach((m, i) => { if (m.role === 'assistant' && !(m.tool_calls?.length)) start = i + 1 })
  const turn = messages.slice(start)
  const said = turn.filter(m => m.role === 'user').map(textOf).join('\n')
  const tools = turn.filter(m => m.role === 'tool').length

  // 交付检查的判定器：照实判过
  if (system.includes(JUDGE_MARK)) return { text: '{"ok": true, "reason": "主人要的每一点回复里都有依据"}' }
  // 先认帮手：任务自己的提示词里也提到"验收帮手"，只有帮手的提示词里是"你是 OpenPipal 的「验收帮手」"
  if (system.includes(HELPER_MARK)) return { text: '1. 双击 index.html 能打开：通过。打开就是读书会海报，标题、时间、地点都在。\n阻断问题：无。' }
  if (system.includes(MAIN_MARK)) {
    // 自动化到点发来的（不是主人说的话）：几句话能答的当场答
    if (said.includes('[自动化 · ')) return { text: '本周复盘：海报做好了，公众号的通知也发出去了。下周还没有排活动。' }
    // 顺手的小东西：主对话自己在共享文件夹里做掉（一件放一个子文件夹），不开任务。
    // 排在汇报前面：主人在任务里解卡后那条汇报只记进主对话、没跑一轮，会和这句落在同一轮里
    if (said.includes(SMALL_JOB)) {
      const shared = /；共享文件夹 (\S+?)。/.exec(system)?.[1] ?? ''
      if (tools === 0) return { tool: 'write', args: { path: join(shared, '签到表', 'index.html'), content: '<!doctype html><title>读书会签到表</title><table><tr><th>姓名</th><th>班级</th><th>签到时间</th></tr></table>' } }
      return { text: '签到表做好了，在共享文件夹的「签到表」里，双击 index.html 就能打开：三列姓名、班级、签到时间都在（写完读回来核对过表头）。没验：打印效果。' }
    }
    if (said.includes('[任务汇报')) {
      return { text: said.includes('卡住了') ? '海报做好了，在「周五活动海报」这条任务里可以打开。\n\n公众号那条卡住了：需要你给一下公众号的登录账号。' : '都做完了。' }
    }
    if (tools === 0) return { tool: 'team_thread', args: { action: 'start', title: '周五活动海报', brief: '主人原话：做一张周五读书会的海报。要交：一张双击就能打开的网页海报。' } }
    if (tools === 1) return { tool: 'team_thread', args: { action: 'start', title: '公众号发通知', brief: '主人原话：把读书会的通知发到公众号。要交：发出去的通知。' } }
    return { text: '开了两条任务：周五活动海报、公众号发通知。做完会回来汇报。' }
  }
  if (system.includes(TASK_MARK)) {
    const folder = /任务文件夹 (\S+?)——/.exec(messages.filter(m => m.role === 'user').map(textOf).join('\n'))?.[1] ?? ''
    if (said.includes('主对话交来的任务 · 周五活动海报')) {
      // 资料库里有东西（提示词里写着在哪）：先把主人放的那份章程读一遍，再动手
      const library = LIBRARY_LINE.exec(system)?.[1]
      const steps = [
        ...(library ? [{ tool: 'read', args: { path: join(library, '读书会章程.md') } }] : []),
        { tool: 'write', args: { path: join(folder, 'index.html'), content: '<!doctype html><title>周五读书会海报</title><h1>周五读书会</h1><p>晚七点，图书馆二楼。</p>' } },
        // 清掉自己任务文件夹里的草稿：rm -rf 在自己的任务文件夹里不弹确认卡（所有者 2026-12-05 定）。这里没人点卡，弹了这一步就卡死
        { tool: 'bash', args: { command: `cd "${folder}" && mkdir -p 草稿 && echo x > 草稿/a.txt && rm -rf 草稿 && echo 清掉了` } },
        // 成品出来后请验收帮手独立验一遍（项目里没有验收员成员了，是任务里临时请的帮手）
        // 没写 ACCEPTANCE.md：帮手以 App 附上的主人原话为准
        { tool: 'subagent', args: { profile: 'verifier', task: `成品在 ${folder}，入口 index.html，没写 ACCEPTANCE.md，按主人的原话验。` } }
      ]
      return steps[tools] ?? { text: '海报做好了，放在任务文件夹的 index.html，双击就能打开。验收帮手验过：能打开，标题和时间地点都在。\n这一版没做：竖版。' }
    }
    if (said.includes('主对话交来的任务 · 公众号发通知')) return { text: 'BLOCKED: 需要公众号的登录账号\n通知的文案已经写好，就差登录后发出去。' }
    return { text: '收到账号，通知已经发出去了。' }
  }
  return { text: '好的' }
}

/** 这个进程此刻有没有向 macOS 登记"别因为闲置睡着"（pmset 列的是系统自己的记录） */
function keepsAwake(pid: number): boolean {
  return execFileSync('pmset', ['-g', 'assertions'], { encoding: 'utf8' })
    .split('\n').some(line => line.includes(`pid ${pid}(`) && /NoIdleSleep|PreventUserIdleSystemSleep/.test(line))
}

/** 团队层提示词里讲资料库的那一行（team-store buildTeamPromptLayer） */
const LIBRARY_LINE = /主人放进资料库的参考资料在 (\S+?)\/（只读）：([^。]+)。/
type LogEntry = { main: boolean; task: boolean; helper: boolean; judge: boolean; said: string; library?: string; toolResults: string[] }

function startScriptedModel(log: LogEntry[]): Promise<Server> {
  let n = 0
  const server = createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] })); return }
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: Msg[]; stream?: boolean }
      const messages = body.messages ?? []
      const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(textOf).join('\n')
      const step = script(messages)
      log.push({
        main: system.includes(MAIN_MARK),
        task: system.includes(TASK_MARK),
        helper: system.includes(HELPER_MARK),
        judge: system.includes(JUDGE_MARK),
        said: messages.filter(m => m.role === 'user').map(textOf).slice(-1)[0] ?? '',
        library: LIBRARY_LINE.exec(system)?.[2],
        toolResults: messages.filter(m => m.role === 'tool').map(textOf)
      })
      n += 1
      const id = `chatcmpl-team-${n}`
      const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL }
      const delta = 'text' in step
        ? { role: 'assistant', content: step.text }
        : { role: 'assistant', tool_calls: [{ index: 0, id: `call_${n}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
      const finish = 'text' in step ? 'stop' : 'tool_calls'
      // 任务的回话慢一点：让「进行中」和现场在界面上停得住
      const wait = system.includes(TASK_MARK) && !system.includes(HELPER_MARK) ? 1800 : 150
      setTimeout(() => {
        if (!body.stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ id, object: 'chat.completion', model: MODEL, choices: [{ index: 0, message: delta, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
        const chunks = [
          { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
          { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }
        ]
        res.end(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n')
      }, wait)
    })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)))
}

test.describe('项目：真窗口整条链路', () => {
  test.skip(!ON, '要起真窗口，默认不跑。OPENPIPAL_TEAM_LOOK=1 npx playwright test team-threads-realapp')
  test.setTimeout(6 * 60 * 1000)

  test('主对话开两条任务 → 后台各自跑 → 汇报回来 → 主人直接在任务里解卡', async () => {
    mkdirSync(ARTIFACTS, { recursive: true })
    const log: LogEntry[] = []
    const server = await startScriptedModel(log)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('假模型服务没起来')
    const modelConfig = { provider: 'custom', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'sk-team-script', apiFormat: 'openai', model: MODEL }
    const { app, home, dispose } = await launchIsolatedElectron({
      config: {
        autoMemoryEnabled: false, role: 'general', modelConfig,
        modelProviders: [{ id: 'team-script', name: 'Team script', ...modelConfig }],
        modelPresets: [{ id: 'team-script-model', name: 'Team script', providerId: 'team-script', config: modelConfig }],
        activePresetId: 'team-script-model'
      },
      env: { OPENPIPAL_HTTP_PORT: '3144' },
      ...(APP ? { appPath: APP } : {})
    })
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })

      // ── 一个成了形的项目：章程不空（直接写盘，然后重载界面）。项目里没有 Pal ──
      const data = join(home, '.openpipal')
      mkdirSync(join(data, 'teams', TEAM, 'shared'), { recursive: true })
      writeFileSync(join(data, 'teams', TEAM, 'team.md'), `---\nname: 读书会运营\ntier: auto\n---\n\n我们负责学校读书会的宣传。东西要能直接打开。\n`)
      await page.reload()
      await page.setViewportSize({ width: 1280, height: 820 }).catch(() => undefined)
      const teamRow = page.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
      await expect(teamRow).toContainText('读书会运营', { timeout: 30_000 })

      // ── 进主对话，说一句 ──
      await teamRow.getByTestId('team-toggle').click()
      const overview = page.getByTestId('team-overview')
      await expect(overview.getByTestId('team-overview-main')).toHaveAttribute('data-active', 'true')
      await expect(overview.getByTestId('team-overview-empty')).toBeVisible()
      // 主对话还空着：项目头像 + 名字 + 一句怎么用；章程不空，所以不是"先说说它是做什么的"那一句
      await expect(page.getByTestId('team-onboarding-hint')).toHaveAttribute('data-blank', 'false')
      await expect(page.getByTestId('team-onboarding-hint')).toHaveText('说说这个项目要做什么。能当场做的直接做，适合分开做的活会开成任务，做完回来汇报。')
      await page.screenshot({ path: `${ARTIFACTS}/01-main-empty.png` })

      // ── 资料库：主人自己放资料。系统的选择框 / 重名对话框 / 废纸篓换成假的（主进程里），复制、列出、拿掉走的都是真的 ──
      const source = join(home, '主人的文稿')
      const trashDir = join(home, '假废纸篓')
      mkdirSync(join(source, '往期海报', 'node_modules'), { recursive: true })
      mkdirSync(trashDir)
      writeFileSync(join(source, '读书会章程.md'), '# 读书会章程\n\n每周五晚七点，图书馆二楼。海报不用红色。\n')
      writeFileSync(join(source, '往期海报', '三月.html'), '<title>三月读书会</title>')
      writeFileSync(join(source, '往期海报', '.DS_Store'), 'x')
      writeFileSync(join(source, '往期海报', 'node_modules', 'x.js'), 'x')
      type MainStubs = { __pick: string[]; __conflict: number; __asked: string[]; __trashed: string[] }
      await app.evaluate(({ dialog, shell }, dir) => {
        const node = process as unknown as { getBuiltinModule(name: string): { renameSync(from: string, to: string): void; join(...parts: string[]): string } }
        const stubs = globalThis as unknown as MainStubs
        Object.assign(stubs, { __pick: [], __conflict: 2, __asked: [], __trashed: [] })
        dialog.showOpenDialog = (async () => ({ canceled: stubs.__pick.length === 0, filePaths: stubs.__pick })) as unknown as typeof dialog.showOpenDialog
        dialog.showMessageBox = (async (...args: unknown[]) => {
          stubs.__asked.push((args[args.length - 1] as { message: string }).message)
          return { response: stubs.__conflict, checkboxChecked: false }
        }) as unknown as typeof dialog.showMessageBox
        shell.trashItem = async (target: string) => {
          stubs.__trashed.push(target)
          node.getBuiltinModule('fs').renameSync(target, node.getBuiltinModule('path').join(dir, String(stubs.__trashed.length)))
        }
      }, trashDir)
      const pick = (paths: string[], conflict = 2): Promise<void> => app.evaluate((_electron, next) => {
        Object.assign(globalThis as unknown as MainStubs, { __pick: next.paths, __conflict: next.conflict })
      }, { paths, conflict })
      const libraryDir = join(data, 'teams', TEAM, 'library')
      await overview.getByTestId('team-overview-tab-library').click()
      await expect(overview.getByTestId('team-library-empty')).toBeVisible()
      const added = overview.getByTestId('team-library-added')
      await pick([join(source, '读书会章程.md')])
      await overview.getByTestId('team-library-add-files').click()
      await expect(added).toHaveCount(1)
      await pick([join(source, '往期海报')])
      await overview.getByTestId('team-library-add-folder').click()
      await expect(added).toHaveCount(2)
      await expect(added.filter({ hasText: '往期海报' })).toContainText('文件夹 · 1 个文件') // 隐藏文件和 node_modules 没收
      expect(readdirSync(libraryDir).sort()).toEqual(['往期海报', '读书会章程.md'])
      expect(readdirSync(join(libraryDir, '往期海报'))).toEqual(['三月.html'])
      // 同一份再加一次：问重名（这里答"两份都留"）→ 多出「读书会章程 2.md」；再拿掉它，进（假的）废纸篓
      await pick([join(source, '读书会章程.md')], 1)
      await overview.getByTestId('team-library-add-files').click()
      await expect(added).toHaveCount(3)
      expect(await app.evaluate(() => (globalThis as unknown as MainStubs).__asked)).toEqual(['资料库里已经有「读书会章程.md」'])
      const copy = added.filter({ hasText: '读书会章程 2.md' })
      await copy.hover()
      await copy.getByTestId('team-library-remove').click()
      await copy.getByTestId('team-library-remove-yes').click()
      await expect(added).toHaveCount(2)
      expect(await app.evaluate(() => (globalThis as unknown as MainStubs).__trashed)).toEqual([join(libraryDir, '读书会章程 2.md')])
      expect(readdirSync(libraryDir).sort()).toEqual(['往期海报', '读书会章程.md'])
      expect(readdirSync(join(data, 'teams', TEAM, 'shared'))).toEqual([]) // 没混进共享文件夹
      await page.mouse.move(4, 4)
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${ARTIFACTS}/01a-library-added.png` })
      await overview.getByTestId('team-overview-tab-tasks').click()

      await page.locator('textarea').last().fill('周五有读书会：做一张海报，再把通知发到公众号。')
      await page.getByTestId('send-btn').click()

      // 主对话开了两条任务就收工；任务在后台跑——总览里先是「进行中」
      const scroll = page.getByTestId('chat-scroll')
      await expect(scroll).toContainText('开了两条任务', { timeout: 60_000 })
      await expect(page.getByTestId('thread-started')).toHaveCount(2) // 开任务的那两步是能点开的任务卡（任务名 + 状态，没有谁在做）
      const rows = overview.getByTestId('team-thread-row')
      await expect(rows).toHaveCount(2, { timeout: 30_000 })
      await expect(overview.locator('[data-testid="team-thread-row"][data-group="working"]').first()).toBeVisible({ timeout: 15_000 })
      await page.screenshot({ path: `${ARTIFACTS}/02-threads-working.png` })
      // 有任务在跑：App 向系统登记了"别因为闲置睡着"（问的是 macOS 自己的记录，不是 App 的说法）
      if (process.platform === 'darwin') expect(keepsAwake(app.process().pid!)).toBe(true)

      // ── 做完：一条可以验收，一条等你处理；汇报回到主对话，主对话说了结果 ──
      const poster = overview.locator('[data-testid="team-thread-row"]', { hasText: '周五活动海报' })
      const notice = overview.locator('[data-testid="team-thread-row"]', { hasText: '公众号发通知' })
      await expect(poster).toHaveAttribute('data-group', 'review', { timeout: 90_000 })
      await expect(notice).toHaveAttribute('data-group', 'waiting', { timeout: 90_000 })
      await expect(notice.getByTestId('team-thread-note')).toHaveText('需要公众号的登录账号')
      await expect(page.getByTestId('thread-report')).toHaveCount(2, { timeout: 90_000 })
      await expect(scroll).toContainText('需要你给一下公众号的登录账号', { timeout: 60_000 })
      await expect(teamRow.getByTestId('team-status-dot')).toHaveAttribute('data-status', 'attention')
      await page.mouse.move(4, 4)
      await page.waitForTimeout(500)
      // 汇报卡上不再写是谁做的，也不出现组长 / 成员的说法
      await expect(page.getByTestId('thread-reports').filter({ hasText: /组长|成员/ })).toHaveCount(0)
      // 主对话这几轮只开了任务、收了汇报：没有成果卡（任务文件夹里的成品是任务的，不算主对话的）
      await expect(page.getByTestId('turn-outputs-card')).toHaveCount(0)
      await page.screenshot({ path: `${ARTIFACTS}/03-main-reports.png` })

      // 资料库：主对话和任务在提示词里都看得到放了什么；做海报的那条任务真的把章程读出来了（过的是真的读写边界）
      const teamCalls = log.filter(entry => entry.main || (entry.task && !entry.helper))
      expect(teamCalls.some(entry => entry.main) && teamCalls.some(entry => entry.task)).toBe(true)
      for (const entry of teamCalls) expect(entry.library?.split('、').sort()).toEqual(['往期海报/', '读书会章程.md'].sort())
      expect(log.some(entry => entry.task && entry.toolResults.some(result => result.includes('海报不用红色')))).toBe(true)
      // 验收帮手真的被请到了（跑的是 verifier 档位自己的提示词），委派说明后面接着 App 从主对话原样取的主人原话
      expect(log.some(entry => entry.helper)).toBe(true)
      const helperAsk = log.find(entry => entry.helper)?.said ?? ''
      expect(helperAsk).toContain('主人的原话')
      expect(helperAsk).toContain('周五有读书会：做一张海报，再把通知发到公众号。')
      expect(helperAsk).toContain('这次没有 ACCEPTANCE.md 时')
      // 交付检查：出了成品的海报任务收尾时判了一次；没写 ACCEPTANCE.md 也照样判，判据是主人的原话，不要求补标准
      // （只看判定器拿到的目标那一段，后面附的对话记录里本来就有原话）
      const goalOf = (entry: LogEntry): string => entry.said.split('RECENT CONVERSATION:')[0]
      const judged = log.filter(entry => entry.judge)
      expect(judged).toHaveLength(1)
      expect(goalOf(judged[0])).toContain('主人的原话')
      expect(goalOf(judged[0])).toContain('周五有读书会：做一张海报，再把通知发到公众号。')
      expect(goalOf(judged[0])).not.toContain('ACCEPTANCE.md）：')
      expect(goalOf(judged[0])).not.toContain('交给任务去做的那部分')

      // 成品真的写进了这条任务自己的文件夹；另一条任务的文件夹里没有它
      const shared = join(data, 'teams', TEAM, 'shared')
      const folders = readdirSync(shared)
      const posterDir = folders.find(name => name.startsWith('周五活动海报-'))!
      expect(existsSync(join(shared, posterDir, 'index.html'))).toBe(true)
      // 草稿真删掉了，而且没弹确认卡（弹了的话这条任务停在卡上、走不到请验收帮手那一步）
      expect(existsSync(join(shared, posterDir, '草稿'))).toBe(false)
      expect(log.some(entry => entry.task && entry.toolResults.some(result => result.includes('清掉了')))).toBe(true)
      expect(readdirSync(join(shared, folders.find(name => name.startsWith('公众号发通知-'))!))).toEqual([])

      // ── 打开做完的任务：主对话交来的话、过程、汇报、只属于它的成果卡 ──
      await poster.locator('button').first().click()
      await expect(page.getByTestId('thread-title')).toHaveText('周五活动海报')
      await expect(page.getByTestId('thread-message-from')).toHaveText('主对话交来的任务 · 周五活动海报')
      await expect(scroll).toContainText('海报做好了')
      // 过程点开：请验收帮手的那一步写的是「验收帮手」，不是档位名 verifier
      await page.getByTestId('process-group-toggle').first().click()
      const helperCard = page.getByTestId('subagent-card-header').filter({ has: page.getByTestId('subagent-card-name') })
      await expect(helperCard.first()).toHaveAttribute('data-profile', 'verifier')
      await expect(helperCard.first().getByTestId('subagent-card-name')).toHaveText('验收帮手')
      await expect(scroll).not.toContainText('verifier')
      await helperCard.first().scrollIntoViewIfNeeded()
      await page.mouse.move(4, 4)
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${ARTIFACTS}/04a-thread-helper.png` })
      const card = page.getByTestId('turn-outputs-card')
      await expect(card.getByTestId('turn-output-deliverable')).toHaveCount(1)
      await expect(card).toContainText('周五读书会海报')
      // 点「打开」：网页成果在右边的工作区里就地打开（不是丢给系统浏览器），页面真的加载出来了
      await card.getByTestId('turn-output-deliverable').locator('button').first().click()
      const guest = page.locator('webview[src^="file://"]')
      await expect(guest).toHaveCount(1, { timeout: 15_000 })
      await expect.poll(() => guest.evaluate((el: unknown) => { try { return (el as { getTitle(): string }).getTitle() } catch { return '' } }), { timeout: 20_000 }).toBe('周五读书会海报')
      expect(await guest.evaluate((el: unknown) => (el as { executeJavaScript(code: string): Promise<string> }).executeJavaScript('document.querySelector("h1").textContent'))).toBe('周五读书会')
      await page.mouse.move(4, 4)
      await page.waitForTimeout(500)
      await page.screenshot({ path: `${ARTIFACTS}/04-thread-done.png` })

      // 资料库里也有它：和主人放的资料分两段摆
      await overview.getByTestId('team-overview-tab-library').click()
      await expect(overview.getByTestId('team-library-item')).toHaveCount(1)
      await expect(overview.getByTestId('team-library-item')).toContainText('周五读书会海报')
      await expect(overview.getByTestId('team-library-added')).toHaveCount(2)
      await page.screenshot({ path: `${ARTIFACTS}/05-library.png` })
      await overview.getByTestId('team-overview-tab-tasks').click()

      // ── 主人直接在卡住的任务里给账号：任务做完；主对话只记一笔，没有再跑一轮 ──
      const mainCallsBefore = log.filter(entry => entry.main).length
      await notice.locator('button').first().click()
      await expect(page.getByTestId('thread-title')).toHaveText('公众号发通知')
      await page.locator('textarea').last().fill('账号是 reading-club，密码我已经在浏览器里登好了。')
      await page.getByTestId('send-btn').click()
      await expect(scroll).toContainText('通知已经发出去了', { timeout: 60_000 })
      await expect(notice).toHaveAttribute('data-group', 'review', { timeout: 30_000 })
      await expect(teamRow.getByTestId('team-status-dot')).toHaveCount(0)
      await page.mouse.move(4, 4)
      await page.waitForTimeout(500)
      await page.screenshot({ path: `${ARTIFACTS}/06-thread-unblocked.png` })

      await page.getByTestId('thread-back').click()
      await expect(page.getByTestId('thread-report')).toHaveCount(3, { timeout: 30_000 })
      await expect(page.getByTestId('thread-report').last()).toContainText('通知已经发出去了')
      await page.waitForTimeout(1500)
      expect(log.filter(entry => entry.main).length).toBe(mainCallsBefore)
      // 解卡的那一轮没出成品：不判
      expect(log.filter(entry => entry.judge)).toHaveLength(1)

      // ── 主人在主对话里顺手要一件小东西：主对话自己做掉，过同一道交付检查，这一轮下面摆出它自己的成果卡 ──
      await page.locator('textarea').last().fill(SMALL_JOB)
      await page.getByTestId('send-btn').click()
      await expect(scroll).toContainText('签到表做好了', { timeout: 60_000 })
      const mainCard = page.getByTestId('turn-outputs-card')
      await expect(mainCard).toHaveCount(1, { timeout: 30_000 })
      await expect(mainCard.getByTestId('turn-output-deliverable')).toHaveCount(1)
      await expect(mainCard).toContainText('读书会签到表')
      await expect(mainCard).not.toContainText('周五读书会海报') // 任务的成品不混进主对话的卡
      expect(existsSync(join(data, 'teams', TEAM, 'shared', '签到表', 'index.html'))).toBe(true)
      // 没开任务：共享文件夹里只多了「签到表」这一件，没有新的任务文件夹
      expect(readdirSync(join(data, 'teams', TEAM, 'shared')).filter(name => name.includes('签到表'))).toEqual(['签到表'])
      await expect.poll(() => log.filter(entry => entry.judge).length, { timeout: 15_000 }).toBe(2)
      const mainJudge = log.filter(entry => entry.judge)[1]
      expect(goalOf(mainJudge)).toContain(SMALL_JOB)
      expect(goalOf(mainJudge)).toContain('交给任务去做的那部分不算这一轮的')
      await mainCard.scrollIntoViewIfNeeded()
      await page.mouse.move(4, 4)
      await page.waitForTimeout(500)
      await page.screenshot({ path: `${ARTIFACTS}/06a-main-own-output.png` })

      // 都停下来了：那条登记撤掉了，电脑可以照常睡
      if (process.platform === 'darwin') await expect.poll(() => keepsAwake(app.process().pid!), { timeout: 15_000 }).toBe(false)

      // 标完成
      await poster.hover()
      await poster.getByTestId('team-thread-resolve').click()
      await expect(overview.locator('[data-testid="team-thread-group"][data-group="resolved"]')).toContainText('已完成1')
      await page.mouse.move(4, 4)
      await page.waitForTimeout(500)
      await page.screenshot({ path: `${ARTIFACTS}/07-main-final.png` })

      // 用量：真的用量流水里按对话汇总出来的（照剧本回话的服务每次报 20 token），合计在任务列表底下
      await expect(overview.getByTestId('team-overview-usage')).toContainText('token', { timeout: 15_000 })
      await expect(notice.locator('button').first()).toHaveAttribute('title', /用量 .+ token/) // 海报那条已标完成、收在「已完成」里

      // 自动化：一开始是空的；加一条每周复盘（走真的定时任务存储），列出来、绑在这个项目上
      await overview.getByTestId('team-overview-tab-automations').click()
      await expect(overview.getByTestId('team-automations-empty')).toBeVisible()
      await overview.getByTestId('team-add-retro').click()
      await expect(overview.getByTestId('team-automation-item')).toHaveCount(1)
      await expect(overview.getByTestId('team-automation-item')).toContainText('每周复盘')
      await expect(overview.getByTestId('team-add-retro')).toHaveCount(0)
      await page.mouse.move(4, 4)
      await page.screenshot({ path: `${ARTIFACTS}/08-automations.png` })

      // 项目设置：一整页盖在对话那一列上，总览留着；读的是真的项目目录；没有成员那一段；点「完成」回到对话
      await overview.getByTestId('team-overview-settings').click()
      const settings = page.getByTestId('team-inspector')
      await expect(settings.getByTestId('team-inspector-name')).toBeVisible()
      await expect(settings.getByTestId('team-inspector-team-md')).toContainText('我们负责学校读书会的宣传')
      await expect(settings.getByTestId('team-inspector-member')).toHaveCount(0)
      await expect(settings).not.toContainText('成员')
      await expect(overview).toBeVisible()
      await page.mouse.move(4, 4)
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${ARTIFACTS}/09-team-settings.png` })

      // 项目记忆：做任务时记下的两条（直接写盘，当它是 AI 写的），主人在这里改一条、删一条，磁盘和索引跟着变
      const memoryDir = join(data, 'teams', TEAM, 'memory')
      mkdirSync(memoryDir, { recursive: true })
      writeFileSync(join(memoryDir, '海报尺寸.md'), '---\ndescription: 海报做成横版\ntype: convention\n---\n\n横版 16:9。\n')
      writeFileSync(join(memoryDir, '旧的发布时间.md'), '---\ndescription: 周四发通知\ntype: decision\n---\n\n已经改到周三了。\n')
      await settings.getByTestId('team-settings-done').click()
      await overview.getByTestId('team-overview-settings').click()
      await settings.getByText('海报尺寸.md').click()
      const memoryRow = settings.getByTestId('team-settings-row-content')
      await expect(memoryRow).toContainText('横版 16:9')
      await memoryRow.getByTestId('team-memory-edit').click()
      await memoryRow.getByTestId('team-memory-editor').fill('---\ndescription: 海报做成竖版\ntype: convention\n---\n\n竖版 3:4，手机上好看。\n')
      await memoryRow.scrollIntoViewIfNeeded()
      await page.mouse.move(4, 4)
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${ARTIFACTS}/09a-team-memory-edit.png` })
      await memoryRow.getByTestId('team-memory-save').click()
      await expect(memoryRow).toContainText('竖版 3:4，手机上好看。')
      expect(readFileSync(join(memoryDir, '海报尺寸.md'), 'utf8')).toContain('竖版 3:4')
      expect(readFileSync(join(memoryDir, 'MEMORY.md'), 'utf8')).toContain('海报做成竖版')
      await settings.getByText('旧的发布时间.md').click()
      await memoryRow.getByTestId('team-memory-delete').click()
      await memoryRow.getByTestId('team-memory-delete-yes').click()
      await expect(settings.getByText('旧的发布时间.md')).toHaveCount(0)
      expect(readdirSync(memoryDir).sort()).toEqual(['MEMORY.md', '海报尺寸.md'])
      expect(readFileSync(join(memoryDir, 'MEMORY.md'), 'utf8')).not.toContain('周四发通知')
      expect(await app.evaluate(() => (globalThis as unknown as MainStubs).__trashed.length)).toBe(2)

      await settings.getByTestId('team-settings-done').click()
      await expect(settings).toHaveCount(0)
      await expect(scroll).toBeVisible()

      // ── 自动化到点（这里手动触发刚加的那条）：消息进主对话、标上是哪条自动化，主对话当场答；没有另开对话 ──
      type Api = { listTasks(): Promise<Array<{ id: string; teamId?: string }>>; triggerTaskNow(id: string): Promise<{ ok: boolean; error?: string }>; listConversations(): Promise<unknown[]> }
      const conversationsBefore = await page.evaluate(() => (window as unknown as { api: Api }).api.listConversations().then(list => list.length))
      const retroId = await page.evaluate(async teamId => (await (window as unknown as { api: Api }).api.listTasks()).find(task => task.teamId === teamId)?.id, TEAM)
      expect(retroId).toBeTruthy()
      expect((await page.evaluate(id => (window as unknown as { api: Api }).api.triggerTaskNow(id!), retroId)).ok).toBe(true)
      await expect(page.getByTestId('automation-message-from')).toHaveText('自动化 · 每周复盘', { timeout: 60_000 })
      await expect(scroll).toContainText('本周复盘：海报做好了')
      expect(await page.evaluate(() => (window as unknown as { api: Api }).api.listConversations().then(list => list.length))).toBe(conversationsBefore)
      // 那段提示词每次都一样：只露两行，点一下看全文
      const promptBody = page.getByTestId('automation-message-body')
      await expect(promptBody).toHaveAttribute('aria-expanded', 'false')
      const clampedHeight = (await promptBody.boundingBox())!.height
      await page.mouse.move(4, 4)
      await page.waitForTimeout(500)
      await page.screenshot({ path: `${ARTIFACTS}/10-automation-in-main.png` })
      await promptBody.click()
      await expect(promptBody).toHaveAttribute('aria-expanded', 'true')
      expect((await promptBody.boundingBox())!.height).toBeGreaterThan(clampedHeight)
      await promptBody.click()

      // ── 暂停项目：又派了两条活，海报那条做到一半时按下暂停 → 全停、落到「等你处理」，主对话没有再跑；输入框换成「继续」 ──
      await overview.getByTestId('team-overview-tab-tasks').click()
      await page.locator('textarea').last().fill('再来一轮：海报和通知各做一份。')
      await page.getByTestId('send-btn').click()
      const poster2 = overview.locator('[data-testid="team-thread-row"][data-group="working"]', { hasText: '周五活动海报' })
      await expect(poster2).toHaveCount(1, { timeout: 30_000 })
      await overview.getByTestId('team-overview-settings').click()
      await settings.getByTestId('team-halt-pause-toggle').click()
      await expect(settings.getByTestId('team-halt-pause')).toHaveAttribute('data-on', 'true')
      // 按下之后才数：通知那条任务可能赶在暂停前一刻汇报过，主对话那一轮已经算在里面
      await page.waitForTimeout(400)
      const mainCallsAtPause = log.filter(entry => entry.main).length
      await settings.getByTestId('team-halt-pause').scrollIntoViewIfNeeded()
      await page.mouse.move(4, 4)
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${ARTIFACTS}/11-team-paused-settings.png` })
      await settings.getByTestId('team-settings-done').click()
      const haltBar = page.getByTestId('team-halt-bar')
      await expect(haltBar).toHaveAttribute('data-status', 'paused')
      await expect(page.locator('textarea')).toHaveCount(0)
      await expect(overview.locator('[data-testid="team-thread-row"][data-group="waiting"]', { hasText: '项目暂停时停下了' }).first()).toBeVisible({ timeout: 30_000 })
      await expect(overview.locator('[data-testid="team-thread-row"][data-group="working"]')).toHaveCount(0)
      await expect(overview.getByTestId('team-overview-summary')).toContainText('已暂停')
      await expect(teamRow.getByTestId('team-status-dot')).toHaveAttribute('data-status', 'paused')
      // 停着的时候自动化手动也跑不了
      const refused = await page.evaluate(id => (window as unknown as { api: Api }).api.triggerTaskNow(id!), retroId)
      expect(refused.ok).toBe(false)
      expect(refused.error).toContain('已暂停')
      await page.waitForTimeout(2500)
      expect(log.filter(entry => entry.main).length).toBe(mainCallsAtPause)
      await page.mouse.move(4, 4)
      await page.screenshot({ path: `${ARTIFACTS}/12-team-paused.png` })

      // ── 继续：输入框回来 ──
      await page.getByTestId('team-halt-resume').click()
      await expect(haltBar).toHaveCount(0)
      await expect(page.locator('textarea').last()).toBeVisible()
      // 名字下面那一行只在停着时出现：继续之后就没了
      await expect(overview.getByTestId('team-overview-summary')).toHaveCount(0)

      // ── 归档：左栏收起；在「我的 Pal」里还在，打开后点「恢复」回到左栏 ──
      await overview.getByTestId('team-overview-settings').click()
      await settings.getByTestId('team-halt-archive-toggle').click()
      await expect(page.getByTestId('sidebar-teams').locator(`[data-team-id="${TEAM}"]`)).toHaveCount(0)
      await expect(page.getByTestId('sidebar-archived-teams')).toHaveText('已归档 1')
      await settings.getByTestId('team-settings-done').click()
      await expect(haltBar).toHaveAttribute('data-status', 'archived')
      await page.mouse.move(4, 4)
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${ARTIFACTS}/13-team-archived.png` })
      await page.getByTestId('sidebar-archived-teams').click()
      const archivedRow = page.locator('[data-testid="agent-row"][data-agent-kind="team"]', { hasText: '读书会运营' })
      await expect(archivedRow).toContainText('已归档')
      await archivedRow.hover()
      await page.screenshot({ path: `${ARTIFACTS}/14-archived-in-pals.png` })
      await archivedRow.getByRole('button', { name: '进主对话' }).click()
      await expect(haltBar).toHaveAttribute('data-status', 'archived')
      await page.getByTestId('team-halt-resume').click()
      await expect(haltBar).toHaveCount(0)
      await expect(teamRow).toContainText('读书会运营')
      await expect(page.getByTestId('sidebar-archived-teams')).toHaveCount(0)
      await expect(page.locator('textarea').last()).toBeVisible()
    } finally {
      await dispose()
      server.close()
    }
  })

  // 2026-12-05 对照第一题：任务干了 14 分钟撞上连不上模型服务，整轮作废、AI 不记得做过什么。
  // 这里让假服务在任务做完第一步之后掐断连接 20 秒（运行时自己的重连 1 秒后再撞一次就放弃，这一轮就失败了），
  // App 隔 1 分钟（正式的节奏，没有改小的开关）自动接着跑：第一步不重做，接着写完。
  test('任务做到一半连不上模型服务：做过的留在记录里、标出中断；等一会儿自动接着做完，不重做已经做过的', async () => {
    test.setTimeout(4 * 60 * 1000)
    const DROP_TASK = '断线海报'
    const DROP_TEAM = 'e5e5e5e5-0000-4000-8000-000000000005'
    const log: Array<{ main: boolean; task: boolean; users: string[]; toolResults: string[]; dropped: boolean }> = []
    let dropUntil = 0
    const server = createServer((req, res) => {
      if (req.method !== 'POST') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] })); return }
      let raw = ''
      req.on('data', chunk => { raw += chunk })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { messages?: Msg[]; stream?: boolean }
        const messages = body.messages ?? []
        const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(textOf).join('\n')
        let start = 0
        messages.forEach((m, i) => { if (m.role === 'assistant' && !(m.tool_calls?.length)) start = i + 1 })
        const turn = messages.slice(start)
        const said = turn.filter(m => m.role === 'user').map(textOf).join('\n')
        const tools = turn.filter(m => m.role === 'tool').length
        const task = system.includes(TASK_MARK) && !system.includes(HELPER_MARK)
        let step: { text: string } | { tool: string; args: Record<string, unknown> }
        if (system.includes(JUDGE_MARK)) step = { text: '{"ok": true, "reason": "成品在，回复里有依据"}' }
        else if (system.includes(MAIN_MARK)) {
          step = said.includes('[任务汇报') ? { text: '海报做好了，在「断线海报」这条任务里。' }
            : tools === 0 ? { tool: 'team_thread', args: { action: 'start', title: DROP_TASK, brief: '主人原话：做一张海报。要交：任务文件夹里的 index.html。' } }
            : { text: '开了一条任务：断线海报。' }
        } else if (task) {
          const folder = /任务文件夹 (\S+?)——/.exec(messages.filter(m => m.role === 'user').map(textOf).join('\n'))?.[1] ?? ''
          // 第一步追加写一行：重做了的话文件里会有两行
          step = tools === 0 ? { tool: 'bash', args: { command: `cd "${folder}" && echo 第一步 >> step1.txt && echo 写好了第一步` } }
            : tools === 1 ? { tool: 'write', args: { path: join(folder, 'index.html'), content: '<!doctype html><title>断线海报</title><h1>断线海报</h1>' } }
            : { text: '海报做好了，放在任务文件夹的 index.html，双击就能打开。第一步写的 step1.txt 也在。' }
          // 做完第一步、要第二步的那一刻开始掐断连接
          if (tools === 1 && dropUntil === 0) dropUntil = Date.now() + 20_000
        } else step = { text: '好的' }
        const dropped = task && Date.now() < dropUntil
        log.push({ main: system.includes(MAIN_MARK), task, users: messages.filter(m => m.role === 'user').map(textOf), toolResults: messages.filter(m => m.role === 'tool').map(textOf), dropped })
        if (dropped) { req.socket.destroy(); return }
        const id = `chatcmpl-drop-${log.length}`
        const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL }
        const delta = 'text' in step
          ? { role: 'assistant', content: step.text }
          : { role: 'assistant', tool_calls: [{ index: 0, id: `call_${log.length}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
        const finish = 'text' in step ? 'stop' : 'tool_calls'
        // 任务回话慢一点：接着跑的那一轮的现场在界面上停得住
        setTimeout(() => {
          if (!body.stream) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ id, object: 'chat.completion', model: MODEL, choices: [{ index: 0, message: delta, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
          const chunks = [
            { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
            { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }
          ]
          res.end(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n')
        }, task ? 2500 : 150)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('假模型服务没起来')
    const modelConfig = { provider: 'custom', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'sk-team-script', apiFormat: 'openai', model: MODEL }
    const { app, home, dispose } = await launchIsolatedElectron({
      config: {
        autoMemoryEnabled: false, role: 'general', modelConfig,
        modelProviders: [{ id: 'team-script', name: 'Team script', ...modelConfig }],
        modelPresets: [{ id: 'team-script-model', name: 'Team script', providerId: 'team-script', config: modelConfig }],
        activePresetId: 'team-script-model'
      },
      env: { OPENPIPAL_HTTP_PORT: '3145' },
      ...(APP ? { appPath: APP } : {})
    })
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
      const data = join(home, '.openpipal')
      mkdirSync(join(data, 'teams', DROP_TEAM, 'shared'), { recursive: true })
      writeFileSync(join(data, 'teams', DROP_TEAM, 'team.md'), `---\nname: 断线测试\ntier: auto\n---\n\n做宣传物料。\n`)
      await page.reload()
      await page.setViewportSize({ width: 1280, height: 820 }).catch(() => undefined)
      const teamRow = page.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${DROP_TEAM}"]`)
      await expect(teamRow).toContainText('断线测试', { timeout: 30_000 })
      await teamRow.getByTestId('team-toggle').click()
      const overview = page.getByTestId('team-overview')
      await expect(overview.getByTestId('team-overview-main')).toHaveAttribute('data-active', 'true')
      await expect(page.getByTestId('team-onboarding-hint')).toBeVisible()
      await page.locator('textarea').last().fill('做一张海报。')
      await page.getByTestId('send-btn').click()
      const scroll = page.getByTestId('chat-scroll')
      await expect(scroll).toContainText('开了一条任务', { timeout: 60_000 })

      // ── 断了：任务行仍是进行中，写着在等什么（不是「出错」）──
      const row = overview.locator('[data-testid="team-thread-row"]', { hasText: DROP_TASK })
      await expect(row.getByTestId('team-thread-note')).toHaveText('连不上模型服务，1 分钟后自动接着做（第 1 次，最多 2 次）', { timeout: 60_000 })
      await expect(row).toHaveAttribute('data-group', 'working')
      // 左栏项目那一行是转圈（在做），不是"要你看看"的红点：这会儿不用主人做什么
      await expect(teamRow.getByTestId('team-status-dot')).toHaveAttribute('data-status', 'working')
      expect(log.some(entry => entry.dropped)).toBe(true)
      await page.mouse.move(4, 4)
      await page.screenshot({ path: `${ARTIFACTS}/20-drop-retry-waiting.png` })

      // ── 点开任务：做过的那一步在记录里，下面一条和桌面同款的出错；现场那一块不在（这会儿没在跑）──
      await row.locator('button').first().click()
      await expect(page.getByTestId('thread-title')).toHaveText(DROP_TASK)
      await expect(page.getByTestId('thread-message-from')).toHaveCount(1)
      await expect(scroll).toContainText('[错误]', { timeout: 15_000 })
      await expect(page.getByTestId('thread-live')).toHaveCount(0)
      await page.mouse.move(4, 4)
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${ARTIFACTS}/21-drop-thread-interrupted.png` })

      // ── 一分钟后自动接着跑：现场只摆过程，不再摆一遍主对话交来的话 ──
      const liveBlock = page.getByTestId('thread-live')
      await expect(liveBlock).toBeVisible({ timeout: 100_000 })
      await expect(liveBlock.getByText('主对话交来的任务')).toHaveCount(0)
      await page.screenshot({ path: `${ARTIFACTS}/22-drop-thread-resumed-live.png` })

      // ── 做完：最后的回复在、出错那条还留着（看得出中断过）；可以验收；汇报回主对话一次 ──
      await expect(scroll).toContainText('海报做好了，放在任务文件夹的 index.html', { timeout: 60_000 })
      await expect(row).toHaveAttribute('data-group', 'review', { timeout: 30_000 })
      await expect(scroll).toContainText('[错误]')
      await expect(page.getByTestId('thread-message-from')).toHaveCount(1) // 交来的话只有一份
      await page.mouse.move(4, 4)
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${ARTIFACTS}/23-drop-thread-done.png` })

      // 接着跑的那一轮：带着第一步的结果、最后一句是 App 补的那句事实；第一步没重做（文件里只有一行）
      const resumed = log.find(entry => entry.task && !entry.dropped && entry.users.some(text => text.includes('[OpenPipal 自动续跑]')))
      expect(resumed).toBeDefined()
      // 最后一条 user 是运行时每轮附上的快照，它前面那条才是这一轮交来的话
      const asked = resumed!.users.filter(text => !text.startsWith('<runtime-context>'))
      expect(asked[asked.length - 1]).toContain('[OpenPipal 自动续跑]')
      expect(resumed!.toolResults.some(result => result.includes('写好了第一步'))).toBe(true)
      expect(resumed!.users.filter(text => text.includes('主对话交来的任务 · 断线海报'))).toHaveLength(1)
      const shared = join(data, 'teams', DROP_TEAM, 'shared')
      const folder = readdirSync(shared).find(name => name.startsWith(`${DROP_TASK}-`))!
      expect(readFileSync(join(shared, folder, 'step1.txt'), 'utf8')).toBe('第一步\n')
      expect(existsSync(join(shared, folder, 'index.html'))).toBe(true)

      await page.getByTestId('thread-back').click()
      await expect(page.getByTestId('thread-report')).toHaveCount(1, { timeout: 30_000 })
      await expect(page.getByTestId('thread-report')).toContainText('做完了')
      await page.mouse.move(4, 4)
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${ARTIFACTS}/24-drop-main-report.png` })
    } finally {
      await dispose()
      server.close()
    }
  })
})
