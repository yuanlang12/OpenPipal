import { expect, test } from '@playwright/test'
import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron, type IsolatedElectron } from './helpers'
import { drivePermissions, lastReply, realModelConfig, send, waitForTurn, type StoreWindow } from './live-helpers'
import { runCost, type TokenUsage } from './bench-cost'

/**
 * 团队评测跑题器：同一个模型、同一道题、同一句话，分别让「单个 AI」和「团队」做，收产物、记用时和花费。
 * 判分不在这里（见 scripts/bench/）——这一步只负责把活跑完、把证据留全。
 *
 *   题库：node scripts/bench/build-tasks.mjs <题库目录>   → tests/artifacts/team-bench/tasks.json
 *   跑：  OPENPIPAL_BENCH=1 [BENCH_TASKS=id1,id2] [BENCH_CONFIGS=solo,team] npx playwright test team-bench-live --workers=1
 *
 * 预算（BENCH_BUDGET，默认 17 美元）：每趟跑完把花费记进 ledger.json，累计到线后面的用例直接跳过。
 * 单趟限时（BENCH_MINUTES，默认 25）：到点没跑完就按超时记，已有的产物照收。
 * 模型默认钉在 gpt-6.1-terra；换模型（阶梯线）：BENCH_MODEL=<模型名>，产物按模型名另放子目录。
 * 取配置时优先用主人存好的同名预设（思考开关等跟主人平时用的一样）；没有预设才只换模型名——那样思考是关的，run.log 里会写明。
 */

const LIVE = !!process.env.OPENPIPAL_BENCH
const ROOT = 'tests/artifacts/team-bench'
// 模型钉死：不跟着主人在 App 里切的默认模型走（2026-11-12 撞上过：主人切到 sol，这里就悄悄跑成了 sol）
const MODEL = process.env.BENCH_MODEL?.trim() || 'gpt-6.1-terra'
const TAG = process.env.BENCH_TAG?.trim() || MODEL.replace(/^gpt-[\d.]+-/, '')
const BUDGET = Number(process.env.BENCH_BUDGET || 17)
const MINUTES = Number(process.env.BENCH_MINUTES || 25)
const LEDGER = join(ROOT, 'ledger.json')
const DELIVER = '交付要求：所有成品都放到当前工作目录的 deliverable/ 文件夹里（题目里写了路径的，按 deliverable/ 下的相对路径放；网页入口文件叫 index.html；成品要能离线打开，需要的库下载到成品文件夹里一起交付）。做完告诉我文件清单和已知问题。'

interface BenchTask { id: string; category: string; brief: string; source: string; prompt: string }
/** solo = 单 AI；solo-check = 单 AI + 同样的「先写完成标准、交付前逐条实测」要求（区分"团队"和"验收这套做法"各自的功劳）；team = 团队；
 *  team-nogate = 团队，但关掉代码里的验收卡关（OPENPIPAL_TEAM_ACCEPTANCE=off，提示词不变）——看这道闸自己拦下了多少 */
type Config = 'solo' | 'solo-check' | 'team' | 'team-nogate'
const CONFIG_NAME: Record<Config, string> = { solo: '单 AI', 'solo-check': '单 AI + 完成标准自检', team: '团队', 'team-nogate': '团队（不带验收卡关）' }
const isTeam = (config: Config): boolean => config === 'team' || config === 'team-nogate'
// 两个模型可以各开一个进程同时跑：端口错开（BENCH_PORT）；台账是读-改-写，撞上的窗口只有几毫秒
const PORT = process.env.BENCH_PORT?.trim() || '3139'
const SELF_CHECK = '动手前先把"做到什么算完成"写成 5–9 条能检查的条目，存到 deliverable/ACCEPTANCE.md（每条写清怎么验）。交付前逐条实测——网页 / 游戏用 render_artifact 的 actions 真点真按一遍；哪条没验、没达到，如实告诉我。'
interface Ledger { spent: number; runs: Array<{ task: string; config: Config; tag: string; cost: number; seconds: number; finished: boolean }> }

const tasksPath = join(ROOT, 'tasks.json')
const allTasks: BenchTask[] = existsSync(tasksPath) ? JSON.parse(readFileSync(tasksPath, 'utf8')) : []
const pick = (name: string): string[] | null => process.env[name]?.split(',').map(s => s.trim()).filter(Boolean) || null
const tasks = allTasks.filter(task => !pick('BENCH_TASKS') || pick('BENCH_TASKS')!.includes(task.id))
const configs = (pick('BENCH_CONFIGS') || ['solo', 'team']) as Config[]
const readLedger = (): Ledger => existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')) : { spent: 0, runs: [] }

test.describe('团队评测（真模型）', () => {
  test.skip(!LIVE, '真调模型花钱，默认不跑。手动：OPENPIPAL_BENCH=1 npx playwright test team-bench-live --workers=1')
  test.setTimeout((MINUTES + 12) * 60 * 1000)

  let app: IsolatedElectron | null = null
  test.afterEach(async () => { await app?.dispose(); app = null })

  for (const task of tasks) {
    for (const config of configs) {
      test(`${task.id} · ${CONFIG_NAME[config]}`, async () => {
        const ledger = readLedger()
        test.skip(ledger.spent >= BUDGET, `预算到线：已花 $${ledger.spent.toFixed(2)} ≥ $${BUDGET}`)
        const done = ledger.runs.some(r => r.task === task.id && r.config === config && r.tag === TAG && r.finished)
        test.skip(done && !process.env.BENCH_RERUN, '这一格已经跑完（要重跑加 BENCH_RERUN=1）')

        // 同名预设优先：只换模型名会把思考开关丢掉（2026-11-12 撞上过，terra 那两趟是不思考跑的）
        process.env.OPENPIPAL_LIVE_PRESET = MODEL
        delete process.env.OPENPIPAL_LIVE_MODEL
        let viaPreset = true
        let modelConfig = await realModelConfig().catch(() => null)
        if (!modelConfig) {
          viaPreset = false
          delete process.env.OPENPIPAL_LIVE_PRESET
          process.env.OPENPIPAL_LIVE_MODEL = MODEL
          modelConfig = await realModelConfig()
        }
        expect(modelConfig, '隔离 home 里没有模型配置就只会停在"没配 key"').not.toBeNull()
        const model = String((modelConfig as { model?: string }).model)
        const outDir = join(ROOT, TAG, task.id, config)
        await rm(outDir, { recursive: true, force: true })
        await mkdir(outDir, { recursive: true })
        const say = (line: string): void => { try { appendFileSync(join(outDir, 'run.log'), `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响评测 */ } }

        app = await launchIsolatedElectron({ config: { modelConfig: modelConfig as object }, env: { OPENPIPAL_HTTP_PORT: PORT, ...(config === 'team-nogate' ? { OPENPIPAL_TEAM_ACCEPTANCE: 'off' } : {}) } })
        const page = await app.app.firstWindow()
        await page.waitForLoadState('domcontentloaded')
        const proc = app.app.process()
        proc.stdout?.on('data', d => say(`[main:out] ${String(d).trimEnd()}`))
        proc.stderr?.on('data', d => say(`[main:err] ${String(d).trimEnd()}`))
        page.on('pageerror', e => say(`[renderer:error] ${e.message}`))
        say(`EVAL ${task.id} / ${config} / ${model} / ${viaPreset ? '主人的预设' : '只换了模型名（思考关）'} / supportsThinking=${String((modelConfig as { supportsThinking?: boolean }).supportsThinking)}`)
        expect(model, '跑的不是指定的模型').toBe(MODEL)

        /** 这条对话里的工具调用：名字 + 交接 / 子代理自带的合计用量（工具结果的 details.args → toolArgs） */
        const toolRows = (): Promise<Array<{ toolName: string; who?: string; usage?: Partial<TokenUsage> & { modelId?: string; turns?: number } }>> => page.evaluate(async () => {
          type Row = { role: string; toolName?: string; toolArgs?: string }
          const w = window as StoreWindow & { api?: { listTeamThreads?: (id: string) => Promise<Array<{ id: string }>>; getConversationMessages?: (id: string) => Promise<Row[]> } }
          const store = w.__chatStore?.getState() as unknown as { messages?: Row[]; activeTeamId?: string | null }
          let msgs = (store?.messages || []) as Row[]
          // 项目里活在主对话开出来的任务里做，请来的帮手（子代理）的用量记在任务对话的工具结果上，一并收过来
          if (store?.activeTeamId && w.api?.listTeamThreads && w.api.getConversationMessages) {
            for (const thread of await w.api.listTeamThreads(store.activeTeamId)) msgs = msgs.concat(await w.api.getConversationMessages(thread.id))
          }
          return msgs.filter(m => m.role === 'tool').map(m => {
            let args: { profile?: string; modelId?: string; usage?: Record<string, number> } = {}
            try { args = JSON.parse(m.toolArgs || '{}') } catch { /* 入参不是 JSON 的工具不关心 */ }
            return { toolName: String(m.toolName || ''), who: args.profile, usage: args.usage ? { ...args.usage, modelId: args.modelId } : undefined }
          })
        })
        const permissions: string[] = []
        /** 团队这一刻的样子：各任务在哪一组、主对话最后一条是不是还没人接的汇报 */
        const teamState = (): Promise<{ threads: Array<{ title: string; group: string; ask?: string }>; lastIsReport: boolean }> => page.evaluate(async () => {
          type Msg = { role: string; messageKind?: string }
          const w = window as StoreWindow & { api?: { listTeamThreads?: (id: string) => Promise<Array<{ title: string; group: string; ask?: string }>>; getConversationMessages?: (id: string) => Promise<Msg[]> } }
          const store = w.__chatStore?.getState() as unknown as { activeTeamId?: string | null; conversations?: Array<{ id: string; teamId?: string; config?: { teamMain?: boolean } }> }
          const teamId = store?.activeTeamId
          if (!teamId || !w.api?.listTeamThreads) return { threads: [], lastIsReport: false }
          const threads = (await w.api.listTeamThreads(teamId)).map(t => ({ title: t.title, group: t.group, ...(t.ask ? { ask: t.ask } : {}) }))
          const main = store.conversations?.find(c => c.teamId === teamId && c.config?.teamMain)
          const msgs = main && w.api.getConversationMessages ? await w.api.getConversationMessages(main.id) : []
          const last = msgs.filter(m => m.role !== 'tool' && m.messageKind !== 'runtime-context').pop()
          return { threads, lastIsReport: last?.messageKind === 'thread-report' }
        })
        const waitTeamQuiet = async (deadline: number): Promise<boolean> => {
          let quietPolls = 0
          let lastLine = ''
          while (Date.now() < deadline) {
            const state = await teamState().catch(() => null)
            if (state) {
              const line = state.threads.map(t => `${t.title}=${t.group}${t.ask ? `(等同意 ${t.ask})` : ''}`).join('，') + (state.lastIsReport ? '；汇报待主对话处理' : '')
              if (line !== lastLine) { say(`EVAL 任务：${line || '（没有开任务）'}`); lastLine = line }
              const busy = state.threads.some(t => t.group === 'working') || state.lastIsReport
              quietPolls = busy ? 0 : quietPolls + 1
              if (quietPolls >= 3) return true
            }
            await page.waitForTimeout(4000)
          }
          return false
        }
        const turn = async (label: string, text: string, minutes: number): Promise<boolean> => {
          const deadline = Date.now() + minutes * 60 * 1000
          const stop = { done: false }
          const driver = drivePermissions(page, permissions, deadline, undefined, [], stop)
          // 上一轮它弹了提问表单（输入框被顶掉）：点「都由你定」，等于主人回一句"你定"
          const youDecide = page.getByTestId('ask-user-you-decide').last()
          if (await youDecide.count() > 0 && await youDecide.isVisible().catch(() => false)) await youDecide.click()
          else await send(page, text)
          let finished = await waitForTurn(page, deadline).then(() => true, () => false)
          // 项目里主对话这一轮开完任务就结束了，活在后台做——等到没有任务在做、每条汇报后面都有主对话的回话
          if (finished && isTeam(config) && label !== 'founding') finished = await waitTeamQuiet(deadline)
          stop.done = true
          await Promise.race([driver, new Promise(r => setTimeout(r, 1500))])
          say(`EVAL [${label}] ${finished ? '跑完' : `超时（${minutes} 分钟）`}；回话：${(await lastReply(page).catch(() => '')).slice(0, 2000)}`)
          await page.screenshot({ path: join(outDir, `${label}.png`) }).catch(() => undefined)
          return finished
        }

        await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
        // 后台任务弹的"要你同意"的卡不在眼前这条对话里，上面那个点卡片的循环够不着：直接替主人点允许（和前台的卡同等对待），记个数
        await page.evaluate(() => {
          const w = window as unknown as { __bgApprovals?: number; __chatStore?: { getState(): { activeConversationId: string | null } }; api: { onPermissionRequestInline?: (fn: (req: { requestId: string; conversationId?: string; executionId?: string }) => void) => unknown; respondPermissionInline?: (id: string, ok: boolean, session?: boolean, executionId?: string, conversationId?: string) => void } }
          w.__bgApprovals = 0
          w.api.onPermissionRequestInline?.((req) => {
            if (!req.conversationId || req.conversationId === w.__chatStore?.getState().activeConversationId) return
            w.__bgApprovals = (w.__bgApprovals || 0) + 1
            w.api.respondPermissionInline?.(req.requestId, true, false, req.executionId, req.conversationId)
          })
        })
        const t0 = Date.now()
        let founded = true
        if (isTeam(config)) {
          // 团队这一格多说一句：建团队。角色让 AI 自己定——主人平时也不会替它想好分工
          founded = await turn('founding', '帮我建一个团队，先只把团队建好，要做的事我进团队话题再说。', 6)
          const card = page.getByTestId('team-founded-open')
          if (founded && await card.count() > 0) {
            await card.click()
            await expect(page.getByTestId('team-onboarding')).toBeVisible({ timeout: 30_000 })
          } else {
            founded = false
            say('EVAL 团队没建起来，这一格作废')
          }
        }
        let finished = founded && await turn('task', `${task.prompt}\n\n${DELIVER}${config === 'solo-check' ? `\n\n${SELF_CHECK}` : ''}`, MINUTES)
        // 它停下来反问（提问卡 / 一句确认）而没开工时，主人会回一句"你定"。只补这一轮，两种配置同等对待
        const hasDeliverable = async (): Promise<boolean> => (await readdir(join(app!.home, '.openpipal'), { recursive: true })).some(name => /(^|\/)deliverable\//.test(name) && !name.includes('node_modules'))
        let nudged = false
        if (finished && !(await hasDeliverable())) {
          nudged = true
          finished = await turn('task-nudge', '不用问我，拿不准的地方都由你来定，直接做完并交付。', MINUTES)
        }
        const seconds = Math.round((Date.now() - t0) / 1000)

        // 产物：隔离 home 里找 deliverable/（团队在共享文件夹，单 AI 在它的工作目录）
        const dataRoot = join(app.home, '.openpipal')
        const hit = (await readdir(dataRoot, { recursive: true })).find(name => /(^|\/)deliverable$/.test(name) && !name.includes('node_modules'))
        if (hit) await cp(join(dataRoot, hit), join(outDir, 'deliverable'), { recursive: true })
        for (const rel of ['teams', 'usage.jsonl', 'audit.log']) await cp(join(dataRoot, rel), join(outDir, rel), { recursive: true }).catch(() => undefined)

        const rows = await toolRows()
        const cost = runCost(join(dataRoot, 'usage.jsonl'), rows.flatMap(r => r.usage ? [r.usage] : []), model)
        const toolCounts = rows.reduce<Record<string, number>>((acc, r) => { acc[r.toolName] = (acc[r.toolName] || 0) + 1; return acc }, {})
        const result = {
          task: task.id, category: task.category, source: task.source, config, tag: TAG, model,
          finished, nudged, seconds, deliverableFound: !!hit,
          handoffs: rows.filter(r => r.toolName === 'subagent').map(r => ({ who: r.who, turns: r.usage?.turns })),
          toolCounts, permissions: permissions.length, cost,
          ...(isTeam(config) ? { threads: (await teamState().catch(() => ({ threads: [] }))).threads, backgroundApprovals: await page.evaluate(() => (window as unknown as { __bgApprovals?: number }).__bgApprovals || 0) } : {})
        }
        writeFileSync(join(outDir, 'result.json'), JSON.stringify(result, null, 2), 'utf8')
        say(`EVAL 结果：${JSON.stringify(result)}`)

        const next = readLedger()
        next.runs = next.runs.filter(r => !(r.task === task.id && r.config === config && r.tag === TAG))
        next.runs.push({ task: task.id, config, tag: TAG, cost: cost.total, seconds, finished })
        next.spent = next.runs.reduce((sum, r) => sum + r.cost, 0)
        writeFileSync(LEDGER, JSON.stringify(next, null, 2), 'utf8')
        expect(founded, '团队没建起来').toBe(true)
      })
    }
  }
})
