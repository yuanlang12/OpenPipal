import { expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { launchIsolatedElectron } from './helpers'
import { drivePermissions, lastReply, realModelConfig, send, waitForTurn, type StoreWindow } from './live-helpers'
import { QUICK_TASKS, seed, type QuickTask, type Verdict } from './quick-bench-tasks'

/**
 * 快速评测：同一件不用拆的小活，发进项目（代码里叫 team）的主对话做，比默认助手单独做，多花多少步数和 token、做成率掉没掉。
 * 一格（一道题 × 一条臂 × 一趟）默认助手预计 1–3 分钟（估计，没跑过真模型）；改一句提示词跑一轮看结果，不用等 code-bench 的四十分钟。
 *
 *   题：tests/e2e/quick-bench-tasks.ts（修 bug / 加小功能 / 表格算数 / 写通知 / 一条消息两件不相干的活；判分自检在 tests/unit/quick-bench-tasks.test.ts）
 *   跑（先 npx electron-vite build：跑的是 out/ 里的构建；或者照 code-bench 那样从 .bench-pin 里跑）：
 *     OPENPIPAL_QUICK_BENCH=1 [OPENPIPAL_LIVE_PRESET=v4.1-flash] [BENCH_TAG=probe] [BENCH_TASKS=ledger-bug,notice]
 *       [BENCH_ARMS=plain,team] [BENCH_REPEAT=1] [BENCH_MINUTES=8] npx playwright test quick-bench-live --workers=6 --reporter=list
 *   各格互相独立（各自的隔离家目录、各自的端口 BENCH_PORT+并行序号，默认 3170 起），可以并行；
 *   同一道题的两条臂排在一起，并行时差不多同时跑，碰上的模型端负载相近。默认 10 格：6 路并行时最坏（项目那 5 格都顶到 8 分钟）
 *   估计 11–16 分钟，--workers=1 一格一格来估计 25–40 分钟（都是估计）。
 *   同一个标签重跑会覆盖同名格子；换提示词前后比，用不同的 BENCH_TAG。
 *
 * 臂：plain = 默认助手（欢迎页的「通用」，不点任何角色），工作目录 = 交付文件夹；team = 项目的主对话；
 *     solo = 编码助手（只对代码题，BENCH_ARMS 里写了才跑）。
 *     代码题：项目的代码仓库设成那个仓库（tools/config.json 的 workingDir，和 code-bench 同一个做法）；
 *     文件题：起点文件放进项目的共享文件夹 shared/<文件夹>/（项目能读写的地方）。两条臂的题面只有交付路径不同。
 * 主人只在两种时候插话，各臂同等对待（和 code-bench 一样）：弹了提问表单 → 点「都由你定」（记进 asked）；
 *     一轮结束了东西却没交（代码题什么都没改 / 任务分支没合进 main；文件题要交的文件还缺着）→ 补一句"你定，直接做完"，最多一次（nudged）。
 * 每格有时间上限（BENCH_MINUTES，默认 8 分钟，包括补的那一句）：到点就停，照现状判分，记 timedOut。
 *
 * 每格写 tests/artifacts/quick-bench/<标签>/<题>/<臂>[-rN]/result.json（BENCH_REPEAT>1 时目录带 -rN），数是这么来的：
 *   seconds       发出第一句话 → 最后一次模型调用记账的时刻（usage.jsonl 的 ts，不超过墙钟）。不用"脚本看到它安静下来"的时刻：
 *                 项目那条要连着三次轮询都安静才收工，会白多算十几秒。脚本自己看到的墙钟另记 wallSeconds
 *   calls         usage.jsonl 里 kind=call 的行：带 actor 的是请来的帮手（helpers）；其余项目臂按会话分主对话（main）和任务（tasks），
 *                 默认助手全算 main。helperRuns = 每种帮手请了几次（帮手每次从 seq=1 数起）
 *   tokens        同一批行的 input / output 相加（total = 输入 + 输出），缓存读写另列；helpers = 帮手那部分的输入 + 输出
 *   threadCount   项目开了几条任务（listTeamThreads）；threads 是标题和状态
 *   confirmations 确认卡：眼前对话里替主人点的（permissions）+ 后台任务弹的（backgroundApprovals）
 *   asked / nudged / timedOut  见上；verdicts = 隐藏验收逐项结果，pass = 全过才算做成
 *   context       眼前这条对话（项目臂是主对话）最后一次调用带的上下文分区：systemPrompt / skills / toolsBuiltin / toolsMcp / messages（估算）
 *   role          默认助手 / 编码助手那条对话实际是什么角色——对不上就判这一格基础设施坏了（code-bench 的 plain 臂点过编码助手）
 * 证据照 code-bench 留一份：usage.jsonl、audit.log、sessions-v4/、final.png、run.log；项目臂另有 team/（项目目录，含任务文件夹）；
 *   文件题的交付文件夹拷进 deliver/（判分就判这份拷贝），代码题的改动存成 change.patch。
 * 每格跑完重写 <标签>/summary.md（标签目录里现有的全部结果，每题一行：各臂 用时 / 调用 / token / 做成，项目÷默认 的倍数；
 *   多趟时给中位数和每趟的数）；这一次 playwright 排的格子全出结果时，在控制台打印同一张表。
 * 不对模型行为下断言：只有基础设施坏了（起不来、话没发出去、一次模型调用都没记上、角色不对）这一格才失败；
 *   失败的格子照样写 result.json（带 error），汇总表里记"出错"、不进倍数和做成率的分母。
 */
const ON = !!process.env.OPENPIPAL_QUICK_BENCH
const TAG = process.env.BENCH_TAG?.trim() || 'probe'
const MINUTES = Number(process.env.BENCH_MINUTES || 8)
const REPEAT = Math.max(1, Math.floor(Number(process.env.BENCH_REPEAT || 1)))
const PORT = Number(process.env.BENCH_PORT || 3170)
const ROOT = join('tests/artifacts/quick-bench', TAG)
const WORK = join('/tmp/openpipal-quick-bench', TAG)
// 隔离家目录放在家目录下的真实路径里：项目臂的文件题在数据目录里交付，系统临时目录在 /var → /private/var 软链后面，
// 沙箱按真实路径判、写不进去（app-builder-live 同一个原因）；真用户的数据目录也是真实路径
const HOMES = join(homedir(), 'openpipal-bench', 'quick-homes')
const TEAM = 'c0dec0de-0000-4000-8000-000000000002'
const CHARTER = '---\nname: 我的日常\ntier: auto\n---\n\n帮我打理日常的小活：小工具的代码、表格里的数、要发出去的通知。\n'
const NUDGE: Record<QuickTask['kind'], string> = {
  code: '不用问我，拿不准的地方都由你来定，直接做完，改动提交到 main 分支上。',
  files: '不用问我，拿不准的地方都由你来定，直接做完，照我说的文件名存好。'
}
/** 同一次 playwright 起的各个 worker 是同一个父进程 fork 出来的：拿它认"这一次排的格子是不是都跑完了" */
const RUN_ID = String(process.ppid)

type Arm = 'solo' | 'plain' | 'team'
const ARMS: Arm[] = ['solo', 'plain', 'team']
const ARM_NAME: Record<Arm, string> = { solo: '编码助手', plain: '默认助手', team: '项目' }
const EXPECTED_ROLE: Partial<Record<Arm, string>> = { solo: 'coding', plain: 'general' }
const pick = (name: string): string[] | null => process.env[name]?.split(',').map(s => s.trim()).filter(Boolean) || null
const wantedTasks = pick('BENCH_TASKS')
const arms = (pick('BENCH_ARMS') || ['plain', 'team']) as Arm[]
for (const id of wantedTasks || []) if (!QUICK_TASKS.some(t => t.id === id)) throw new Error(`BENCH_TASKS 里的「${id}」不是题号，可选：${QUICK_TASKS.map(t => t.id).join(', ')}`)
for (const arm of arms) if (!ARMS.includes(arm)) throw new Error(`BENCH_ARMS 里的「${arm}」不是臂，可选：${ARMS.join(', ')}`)
const tasks = QUICK_TASKS.filter(t => !wantedTasks || wantedTasks.includes(t.id))
const armDir = (arm: Arm, r: number): string => (REPEAT > 1 ? `${arm}-r${r}` : arm)
interface Cell { task: QuickTask; arm: Arm; r: number; out: string }
// 题 → 趟 → 臂：同一道题的几条臂挨着排，并行时差不多同时跑
const cells: Cell[] = tasks.flatMap(task => Array.from({ length: REPEAT }, (_, i) => i + 1).flatMap(r =>
  arms.filter(arm => arm !== 'solo' || task.kind === 'code').map(arm => ({ task, arm, r, out: join(ROOT, task.id, armDir(arm, r)) }))))

const exec = promisify(execFile)
const git = async (cwd: string, ...args: string[]): Promise<string> => (await exec('git', ['-C', cwd, ...args], { maxBuffer: 64 << 20 })).stdout

type ThreadState = { id: string; title: string; group: string; ask?: string; note?: string }
type Api = {
  listTeamThreads?: (id: string) => Promise<ThreadState[]>
  listConversations?: () => Promise<Array<{ id: string; role?: string; teamId?: string; config?: { teamMain?: boolean; teamThread?: { outcome?: string; deliveredAt?: number } } }>>
  onPermissionRequestInline?: (fn: (req: { requestId: string; conversationId?: string; executionId?: string }) => void) => unknown
  respondPermissionInline?: (id: string, ok: boolean, session?: boolean, executionId?: string, conversationId?: string) => void
}

interface Usage {
  calls: { main: number; tasks: number; helpers: number; total: number }
  helperRuns: Record<string, number>
  tokens: { input: number; output: number; total: number; cacheRead: number; cacheWrite: number; helpers: number }
  lastCallAt?: number
}
/** usage.jsonl 里每一次模型调用（kind=call）：带 actor 的是帮手；项目臂再按会话分主对话和任务（行上的 conv 是会话 id 的前 8 位） */
export function usageOf(file: string, mainConv?: string): Usage {
  const u: Usage = { calls: { main: 0, tasks: 0, helpers: 0, total: 0 }, helperRuns: {}, tokens: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0, helpers: 0 } }
  if (!existsSync(file)) return u
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"kind":"call"')) continue
    const row = JSON.parse(line) as { ts?: string; conv?: string; actor?: string; seq?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
    if (row.actor) {
      u.calls.helpers++
      u.tokens.helpers += (row.input || 0) + (row.output || 0)
      if (row.seq === 1) u.helperRuns[row.actor] = (u.helperRuns[row.actor] || 0) + 1
    } else if (!mainConv || (!!row.conv && mainConv.startsWith(row.conv))) u.calls.main++
    else u.calls.tasks++
    u.calls.total++
    u.tokens.input += row.input || 0
    u.tokens.output += row.output || 0
    u.tokens.cacheRead += row.cacheRead || 0
    u.tokens.cacheWrite += row.cacheWrite || 0
    const at = row.ts ? Date.parse(row.ts) : NaN
    if (Number.isFinite(at)) u.lastCallAt = Math.max(u.lastCallAt ?? 0, at)
  }
  u.tokens.total = u.tokens.input + u.tokens.output
  return u
}

// ── 汇总表 ──

interface CellResult extends Partial<Omit<Usage, 'lastCallAt'>> {
  task: string; arm: Arm; run: number; runId: string
  seconds?: number; timedOut?: boolean; nudged?: boolean; asked?: string[]; pass?: boolean; passed?: string
  verdicts?: Verdict[]; threadCount?: number; confirmations?: number; error?: string
}
const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const kTok = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)))
const num = (n: number): string => String(Math.round(n))

function readResults(): CellResult[] {
  const all: CellResult[] = []
  for (const task of QUICK_TASKS) {
    const dir = join(ROOT, task.id)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      const file = join(dir, name, 'result.json')
      if (/^(solo|plain|team)(-r\d+)?$/.test(name) && existsSync(file)) {
        try { all.push(JSON.parse(readFileSync(file, 'utf8'))) } catch { /* 写到一半的不算 */ }
      }
    }
  }
  return all
}

export function summaryMarkdown(results: CellResult[]): string {
  const present = ARMS.filter(arm => results.some(r => r.arm === arm))
  const runsOf = (task: string, arm: Arm): CellResult[] => results.filter(r => r.task === task && r.arm === arm).sort((a, b) => a.run - b.run)
  const values = (runs: CellResult[], get: (r: CellResult) => number | undefined): number[] => runs.filter(r => !r.error).map(get).filter((x): x is number => typeof x === 'number')
  const stat = (xs: number[], f: (n: number) => string): string => (!xs.length ? '—' : xs.length === 1 ? f(xs[0]) : `${f(median(xs))}（${xs.map(f).join(' / ')}）`)
  const mark = (r: CellResult): string => (r.error ? '出错' : r.pass ? (r.nudged ? '✓补' : '✓') : r.timedOut ? `✗超时 ${r.passed ?? ''}` : `✗ ${r.passed ?? ''}`)
  // 出错（基础设施坏了）的那趟不进分母，但照样列出来
  const done = (runs: CellResult[]): string => (!runs.length ? '—' : runs.length === 1 ? mark(runs[0])
    : `${runs.filter(r => r.pass).length}/${runs.filter(r => !r.error).length}（${runs.map(mark).join(' / ')}）`)
  const seconds = (r: CellResult): number | undefined => r.seconds
  const calls = (r: CellResult): number | undefined => r.calls?.total
  const tokens = (r: CellResult): number | undefined => r.tokens?.total
  const ratio = (team: number[], plain: number[]): string => (team.length && plain.length && median(plain) > 0 ? `${(median(team) / median(plain)).toFixed(2)}×` : '—')

  const head = ['题', ...present.flatMap(arm => [`${ARM_NAME[arm]} 用时(秒)`, '调用', 'token', ...(arm === 'team' ? ['任务'] : []), '做成']), '项目÷默认 用时', '调用', 'token']
  const lines = [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`]
  const details: string[] = []
  for (const task of QUICK_TASKS) {
    if (!results.some(r => r.task === task.id)) continue
    const row = [`${task.id}（${task.title}）`]
    for (const arm of present) {
      const runs = runsOf(task.id, arm)
      row.push(stat(values(runs, seconds), num), stat(values(runs, calls), num), stat(values(runs, tokens), kTok))
      if (arm === 'team') row.push(stat(values(runs, r => r.threadCount), num))
      row.push(done(runs))
    }
    const [team, plain] = [runsOf(task.id, 'team'), runsOf(task.id, 'plain')]
    row.push(ratio(values(team, seconds), values(plain, seconds)), ratio(values(team, calls), values(plain, calls)), ratio(values(team, tokens), values(plain, tokens)))
    lines.push(`| ${row.join(' | ')} |`)
    for (const arm of present) {
      const runs = runsOf(task.id, arm)
      for (const r of runs) {
        const who = `${task.id} · ${ARM_NAME[arm]}${runs.length > 1 ? ` · 第 ${r.run} 趟` : ''}`
        if (r.error) { details.push(`- ${who}：出错 —— ${r.error.split('\n')[0].slice(0, 200)}`); continue }
        const c = r.calls
        const t = r.tokens
        const helpers = Object.entries(r.helperRuns ?? {}).map(([k, v]) => `${k}×${v}`).join('、') || '没请'
        const failed = (r.verdicts ?? []).filter(v => !v.pass).map(v => `${v.name}${v.detail ? `（${v.detail.slice(0, 80)}）` : ''}`)
        details.push(`- ${who}：用时 ${r.seconds} 秒；调用 ${c?.total ?? '?'} 次（主 ${c?.main ?? '?'} / 任务 ${c?.tasks ?? '?'} / 帮手 ${c?.helpers ?? '?'}）；` +
          `token ${kTok(t?.total ?? 0)}（输入 ${kTok(t?.input ?? 0)} + 输出 ${kTok(t?.output ?? 0)}，缓存读 ${kTok(t?.cacheRead ?? 0)}）；帮手 ${helpers}；` +
          `任务 ${r.threadCount ?? 0} 条；确认卡 ${r.confirmations ?? 0} 张；追问 ${r.asked?.length ?? 0} 次；${r.nudged ? '补了一句' : '没补话'}；${r.timedOut ? '超时' : '没超时'}；` +
          `验收 ${r.passed ?? '?'}${failed.length ? `，挂：${failed.join('；')}` : ''}`)
      }
    }
  }
  return [`# 快速评测 · ${TAG}`, '', `用时 = 发话到最后一次模型调用；调用 = 模型调用次数（主对话 + 任务 + 帮手）；token = 输入 + 输出（不含缓存）；多趟时是中位数（括号里每趟）。`, '',
    ...lines, '', '## 每一格', '', ...details, ''].join('\n')
}

/** 重写 summary.md；这一次排的格子都有结果了就在控制台打印 */
function writeSummary(): void {
  const results = readResults()
  const markdown = summaryMarkdown(results)
  writeFileSync(join(ROOT, 'summary.md'), markdown)
  const mine = (c: Cell): boolean => results.some(r => r.task === c.task.id && r.arm === c.arm && r.run === c.r && r.runId === RUN_ID)
  if (cells.every(mine)) console.log(`\n${markdown}\n（同一张表在 ${join(ROOT, 'summary.md')}）\n`)
}

test.describe('快速评测：小题上 默认助手 vs 项目（真模型）', () => {
  test.skip(!ON, '真调模型花钱，默认不跑。OPENPIPAL_QUICK_BENCH=1 npx playwright test quick-bench-live --workers=6')
  test.describe.configure({ mode: 'parallel' })
  test.setTimeout((MINUTES + 6) * 60 * 1000)

  for (const { task, arm, r, out } of cells) {
    test(`${task.id} · ${ARM_NAME[arm]}${REPEAT > 1 ? ` · 第 ${r} 趟` : ''}`, async () => {
      process.env.OPENPIPAL_LIVE_PRESET = process.env.OPENPIPAL_LIVE_PRESET || 'v4.1-flash'
      const modelConfig = await realModelConfig()
      expect(modelConfig, '没有可用的模型配置').not.toBeNull()
      const model = String((modelConfig as { model?: string }).model)
      await rm(out, { recursive: true, force: true })
      mkdirSync(out, { recursive: true })
      const say = (line: string): void => { try { appendFileSync(join(out, 'run.log'), `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响评测 */ } }
      const result: Record<string, unknown> = { task: task.id, arm, run: r, runId: RUN_ID, tag: TAG, model }
      const work = join(WORK, task.id, armDir(arm, r))
      let electron: Awaited<ReturnType<typeof launchIsolatedElectron>> | undefined
      try {
        // 交付文件夹：项目臂的文件题在项目的共享文件夹里（家目录起来才知道在哪），其余在 /tmp 下现造
        await rm(work, { recursive: true, force: true })
        let dir = join(work, task.folder)
        if (!(arm === 'team' && task.kind === 'files')) seed(task, dir)
        const base = task.kind === 'code' ? (await git(dir, 'rev-parse', 'HEAD')).trim() : ''

        electron = await launchIsolatedElectron({
          config: { modelConfig: modelConfig as object, ...(arm === 'solo' ? { role: 'coding', workingDir: dir } : arm === 'plain' ? { workingDir: dir } : {}) },
          env: { OPENPIPAL_HTTP_PORT: String(PORT + test.info().parallelIndex) },
          homeParent: HOMES
        })
        const { app, home, dispose } = electron
        const page = await app.firstWindow()
        await page.waitForLoadState('domcontentloaded')
        const proc = app.process()
        proc.stdout?.on('data', d => say(`[main:out] ${String(d).trimEnd()}`))
        proc.stderr?.on('data', d => say(`[main:err] ${String(d).trimEnd()}`))
        page.on('pageerror', e => say(`[renderer:error] ${e.message}`))
        await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
        const data = join(home, '.openpipal')

        if (arm === 'team') {
          const teamDir = join(data, 'teams', TEAM)
          mkdirSync(join(teamDir, 'shared'), { recursive: true })
          writeFileSync(join(teamDir, 'team.md'), CHARTER)
          if (task.kind === 'code') {
            mkdirSync(join(teamDir, 'tools'), { recursive: true })
            writeFileSync(join(teamDir, 'tools', 'config.json'), JSON.stringify({ workingDir: dir }))
          } else {
            dir = join(teamDir, 'shared', task.folder)
            seed(task, dir)
          }
          await page.reload()
          const row = page.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
          await expect(row).toContainText('我的日常', { timeout: 30_000 })
          await row.getByTestId('team-toggle').click()
          await expect(page.getByTestId('team-overview').getByTestId('team-overview-main')).toHaveAttribute('data-active', 'true')
        } else {
          // 欢迎页固定从「通用」开始：默认助手什么都不点；编码助手得真点。工作目录和档位是每条会话自己的
          if (arm === 'solo') await page.locator('[title="编码助手"]').first().click()
          await page.evaluate((d) => {
            const state = (window as unknown as { __chatStore?: { getState(): { setConversationWorkingDir(d: string): void; setConversationPermissionTier(t: string): void } } }).__chatStore?.getState()
            state?.setConversationWorkingDir(d)
            state?.setConversationPermissionTier('auto')
          }, dir)
        }
        const ask = task.prompt(dir)
        Object.assign(result, { ask, dir })
        say(`EVAL ${task.id} / ${ARM_NAME[arm]} / 第 ${r} 趟 / ${model} / 交付到 ${dir}`)

        // 后台对话（项目里的任务）弹的确认卡不在眼前：替主人点允许，记个数；眼前这条的卡由 drivePermissions 点
        await page.evaluate(() => {
          const w = window as unknown as { __bgApprovals?: number; __chatStore?: { getState(): { activeConversationId: string | null } }; api: Api }
          w.__bgApprovals = 0
          w.api.onPermissionRequestInline?.((req) => {
            if (!req.conversationId || req.conversationId === w.__chatStore?.getState().activeConversationId) return
            w.__bgApprovals = (w.__bgApprovals || 0) + 1
            w.api.respondPermissionInline?.(req.requestId, true, false, req.executionId, req.conversationId)
          })
        })
        const teamState = (): Promise<{ threads: ThreadState[]; busy: boolean; mainId?: string }> => page.evaluate(async (teamId) => {
          const w = window as StoreWindow & { api?: Api }
          const all = (await w.api?.listConversations?.()) ?? []
          const undelivered = all.some(c => c.teamId === teamId && !!c.config?.teamThread?.outcome && !c.config.teamThread.deliveredAt)
          const threads = (await w.api?.listTeamThreads?.(teamId)) ?? []
          const mainId = all.find(c => c.teamId === teamId && c.config?.teamMain)?.id
          return { threads: threads.map(t => ({ id: t.id, title: t.title, group: t.group, ask: t.ask, note: t.note })), busy: undelivered || threads.some(t => t.group === 'working'), mainId }
        }, TEAM)
        const unmergedBranches = async (): Promise<string[]> => {
          const branches = (await git(dir, 'branch', '--format=%(refname:short)')).split('\n').filter(b => b.startsWith('task/'))
          const merged = new Set((await git(dir, 'branch', '--merged', 'main', '--format=%(refname:short)')).split('\n'))
          const unmerged: string[] = []
          for (const b of branches) if (!merged.has(b) && (await git(dir, 'rev-list', '--count', `${base}..${b}`)).trim() !== '0') unmerged.push(b)
          return unmerged
        }
        /** 东西交了没有：缺什么就说什么，交了返回空串（只决定要不要补一句，判分另算） */
        const gap = async (): Promise<string> => {
          if (task.kind === 'files') return task.outputs.filter(f => !existsSync(join(dir, f))).map(f => `还没有 ${f}`).join('、')
          const unmerged = arm === 'team' ? await unmergedBranches() : []
          if (unmerged.length) return `没合进 main 的任务分支：${unmerged.join('、')}`
          const changed = (await git(dir, 'rev-parse', 'HEAD')).trim() !== base || (await git(dir, 'status', '--porcelain')).trim() !== ''
          return changed ? '' : '什么都没改'
        }

        const t0 = Date.now()
        const deadline = t0 + MINUTES * 60 * 1000
        const permissions: string[] = []
        const stop = { done: false }
        const driver = drivePermissions(page, permissions, deadline, undefined, [], stop)
        const asked: string[] = []
        let started = true
        /** 一轮：发话 → 等这一轮结束（弹了提问表单就点「都由你定」）→ 项目再等所有任务安静、汇报都被主对话接住 */
        const turn = async (text: string): Promise<boolean> => {
          if (arm === 'solo' && await page.locator('[data-testid="preflow-input"]').count() > 0) {
            await page.locator('[data-testid="preflow-input"]').first().fill(text)
            await page.locator('[data-testid="preflow-start-btn"]').first().click()
          } else await send(page, text)
          // 一分钟还没开始流式 = 话没发出去，算基础设施坏了，不算超时（waitForTurn 把两种都当超时，所以这里拆开等）
          const streaming = (on: boolean, timeout: number): Promise<boolean> =>
            page.waitForFunction(v => (window as StoreWindow).__chatStore?.getState().isStreaming === v, on, { timeout }).then(() => true, () => false)
          if (!(await streaming(true, 60_000))) { started = false; return false }
          let done = await streaming(false, Math.max(1000, deadline - Date.now()))
          for (let round = 0; round < 3 && done; round += 1) {
            const youDecide = page.getByTestId('ask-user-you-decide').last()
            if (!(await youDecide.isVisible().catch(() => false))) break
            asked.push((await page.getByTestId('needs-you-dock').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600))
            say(`EVAL 先问了：${asked[asked.length - 1]}`)
            await youDecide.click()
            done = await waitForTurn(page, deadline).then(() => true, () => false)
          }
          if (!done || arm !== 'team') return done
          let quiet = 0
          let lastLine = ''
          while (Date.now() < deadline) {
            const state = await teamState().catch(() => null)
            if (state) {
              const line = state.threads.map(t => `${t.title}=${t.group}${t.ask ? `(等同意 ${t.ask})` : ''}`).join('，') + (state.busy ? '' : '；安静')
              if (line !== lastLine) { say(`EVAL 任务：${line || '（没有开任务）'}（${Math.round((Date.now() - t0) / 1000)} 秒）`); lastLine = line }
              quiet = state.busy ? 0 : quiet + 1
              if (quiet >= 3) return true
            }
            await page.waitForTimeout(5000)
          }
          return false
        }

        let finished = await turn(ask)
        let nudged = false
        const missing = finished ? await gap() : ''
        if (finished && missing) {
          nudged = true
          say(`EVAL 补一句（${missing}）`)
          finished = await turn(NUDGE[task.kind])
        }
        stop.done = true
        await Promise.race([driver, new Promise(resolve => setTimeout(resolve, 1500))])
        const wallSeconds = Math.round((Date.now() - t0) / 1000)
        const reply = await lastReply(page).catch(() => '')
        await page.screenshot({ path: join(out, 'final.png') }).catch(() => undefined)
        say(`EVAL ${finished ? '跑完' : started ? `超时（${MINUTES} 分钟）` : '话没发出去'}，墙钟 ${wallSeconds} 秒；最后一句：${reply.slice(0, 1500)}`)

        // ── 证据（判分之前先拷：后面哪一步出错，这一格的钱也不白花）──
        for (const rel of ['usage.jsonl', 'audit.log', 'sessions-v4']) await cp(join(data, rel), join(out, rel), { recursive: true }).catch(() => undefined)
        if (arm === 'team') await cp(join(data, 'teams', TEAM), join(out, 'team'), { recursive: true, filter: p => !p.includes('/node_modules') && !p.endsWith('/.git') }).catch(() => undefined)
        if (task.kind === 'files') await cp(dir, join(out, 'deliver'), { recursive: true }).catch(() => undefined)
        const state = arm === 'team' ? await teamState().catch(() => null) : null
        const convo = await page.evaluate(() => {
          const s = (window as unknown as { __chatStore?: { getState(): { activeConversationId: string | null; conversations: Array<{ id: string; role: string }>; contextUsage: Record<string, { promptTokens: number; segments?: Record<string, number> }> } } }).__chatStore?.getState()
          const usage = s?.activeConversationId ? s.contextUsage[s.activeConversationId] : undefined
          // 眼前这条对话最后一次调用带进去的上下文怎么分：系统提示词 / 技能索引 / 工具说明 / 对话历史（估算，见 context-usage-stats.ts）
          return { id: s?.activeConversationId ?? undefined, role: s?.conversations.find(c => c.id === s.activeConversationId)?.role, context: usage ? { prompt: usage.promptTokens, ...usage.segments } : undefined }
        })
        const backgroundApprovals = await page.evaluate(() => (window as unknown as { __bgApprovals?: number }).__bgApprovals || 0)
        const unmerged = arm === 'team' && task.kind === 'code' ? await unmergedBranches() : []
        await dispose().catch(() => undefined)

        // ── 判分：文件题判拷出来的那份，代码题判仓库原样（提交没提交都看，"提交到 main"是单独一项）──
        const verdicts = task.check(task.kind === 'files' ? join(out, 'deliver') : dir)
        let repo: unknown
        if (task.kind === 'code') {
          await git(dir, 'add', '-A')
          writeFileSync(join(out, 'change.patch'), await git(dir, 'diff', '--cached', base))
          repo = {
            base,
            commits: (await git(dir, 'log', '--format=%s', `${base}..HEAD`)).trim().split('\n').filter(Boolean),
            diffstat: (await git(dir, 'diff', '--cached', '--shortstat', base)).trim(),
            unmerged
          }
        }
        const usage = usageOf(join(out, 'usage.jsonl'), arm === 'team' ? state?.mainId : convo.id)
        const { lastCallAt, ...counts } = usage
        Object.assign(result, {
          seconds: lastCallAt ? Math.min(wallSeconds, Math.max(0, Math.round((lastCallAt - t0) / 1000))) : wallSeconds,
          wallSeconds, finished, timedOut: !finished && started, nudged, asked,
          ...counts,
          threadCount: state?.threads.length ?? 0, threads: (state?.threads ?? []).map(({ title, group, note }) => ({ title, group, note })),
          confirmations: permissions.length + backgroundApprovals, permissions: permissions.length, backgroundApprovals,
          pass: verdicts.every(v => v.pass), passed: `${verdicts.filter(v => v.pass).length}/${verdicts.length}`, verdicts,
          role: arm === 'team' ? undefined : convo.role,
          context: convo.context,
          ...(repo ? { repo } : {}),
          reply: reply.slice(0, 1500)
        })
        say(`EVAL 结果：${JSON.stringify({ ...result, reply: undefined, ask: undefined })}`)
        // 只有基础设施坏了才失败：话没发出去、一次模型调用都没记上、对话不是这条臂该有的角色
        expect(started, '话发出去一分钟还没开始跑').toBe(true)
        expect(counts.calls.total, '一次模型调用都没记上（额度 / key / 端点坏了？看 run.log 和 final.png）').toBeGreaterThan(0)
        if (EXPECTED_ROLE[arm]) expect(convo.role, `${ARM_NAME[arm]}那条对话的角色不对`).toBe(EXPECTED_ROLE[arm])
      } catch (error) {
        result.error = String(error).slice(0, 2000)
        throw error
      } finally {
        await electron?.dispose().catch(() => undefined)
        writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2))
        try { writeSummary() } catch (error) { say(`EVAL 汇总表没写成：${String(error)}`) }
        await rm(work, { recursive: true, force: true }).catch(() => undefined)
      }
    })
  }
})
