import { expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { launchIsolatedElectron } from './helpers'
import { drivePermissions, lastReply, realModelConfig, send, waitForTurn, type StoreWindow } from './live-helpers'

/**
 * 中型开发题：同一个模型、同一道题、同一句话，分别让「编码助手」（单 AI）和「项目」（主对话拆任务、各任务在仓库副本的分支上改）做，
 * 跑完立刻判分（scripts/bench/code-judge.mjs：隐藏测试里的新功能用例、隐藏回归、两边 tsc、全量单测少过几条）。
 *
 *   题：scripts/bench/code-tasks.json（本仓库历史上的真功能提交，题面写明隐藏测试碰到的接口，不给实现）
 *   起点快照与判分自检：~/openpipal-bench/code/<题>/（base 是起点、ref 是参考答案；判分前先 code-judge.mjs --selfcheck）
 *   跑：OPENPIPAL_CODE_BENCH=1 [OPENPIPAL_LIVE_PRESET=v4.1-flash] [BENCH_TASKS=id1,id2] [BENCH_ARMS=solo,team] [BENCH_TAG=probe]
 *       npx playwright test code-bench-live --workers=1
 *
 * 两条臂说的是同一句话（题面 + 接口约定 + "做完提交到 main"）。项目那条臂里，"提交到 main" 就是主人事先点了头的合并。
 * 主人只在两种时候插话，两条臂同等对待：弹了提问表单 → 点「都由你定」；一轮结束了却什么都没改 / 任务分支没合进 main → 说一句"你定，直接做完"，最多一次。
 * 做完的仓库放在 /tmp/openpipal-code-bench/<标签>/<题>/<臂>/openpipal，判完分就删；改动另存一份补丁进产物目录。
 * 不对模型的行为下断言：结果全记进 tests/artifacts/code-bench/<标签>/<题>/<臂>/result.json。
 */
const ON = !!process.env.OPENPIPAL_CODE_BENCH
const TAG = process.env.BENCH_TAG?.trim() || 'probe'
const MINUTES = Number(process.env.BENCH_MINUTES || 60)
const PORT = process.env.BENCH_PORT?.trim() || '3147'
const ROOT = join('tests/artifacts/code-bench', TAG)
const WORK = join('/tmp/openpipal-code-bench', TAG)
const BENCH = join(homedir(), 'openpipal-bench', 'code')
const TEAM = 'c0dec0de-0000-4000-8000-000000000001'
const FINISH = '做完把改动提交到 main 分支上（不用推送）。最后告诉我改了哪些文件、跑了哪些测试。'
const NUDGE = '不用问我，拿不准的地方都由你来定，直接做完，改动提交到 main 分支上。'

// plain = 默认助手（不带编码助手的角色）在同一个仓库里单独做：用来分开「项目多花的」和「不是编码助手多花的」
type Arm = 'solo' | 'plain' | 'team'
const ARM_NAME: Record<Arm, string> = { solo: '编码助手', plain: '默认助手', team: '项目' }
interface CodeTask { id: string; commit: string; title: string; prompt: string; interface: string }
const pick = (name: string): string[] | null => process.env[name]?.split(',').map(s => s.trim()).filter(Boolean) || null
const allTasks: CodeTask[] = JSON.parse(readFileSync('scripts/bench/code-tasks.json', 'utf8'))
const tasks = allTasks.filter(t => !pick('BENCH_TASKS') || pick('BENCH_TASKS')!.includes(t.id))
const arms = (pick('BENCH_ARMS') || ['solo', 'team']) as Arm[]
const run = promisify(execFile)
const git = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', ['-C', cwd, ...args], { maxBuffer: 64 << 20 })).stdout

type ThreadState = { id: string; title: string; group: string; ask?: string; note?: string; code?: unknown }
type Api = {
  listTeamThreads?: (id: string) => Promise<ThreadState[]>
  getConversationMessages?: (id: string) => Promise<Array<{ role: string; content?: string; messageKind?: string; toolName?: string }>>
  listConversations?: () => Promise<Array<{ teamId?: string; config?: { teamMain?: boolean; teamThread?: { outcome?: string; deliveredAt?: number } } }>>
  onPermissionRequestInline?: (fn: (req: { requestId: string; conversationId?: string; executionId?: string }) => void) => unknown
  respondPermissionInline?: (id: string, ok: boolean, session?: boolean, executionId?: string, conversationId?: string) => void
}

/** usage.jsonl 里每一次模型调用的 token：对话自己的算 main，请来的帮手（行上带 actor）算 helpers。这个模型在 Pi 目录里没有单价，只记 token */
function tokensOf(file: string): Record<string, number> {
  const sum = { mainCalls: 0, helperCalls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  if (!existsSync(file)) return sum
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"kind":"call"')) continue
    const row = JSON.parse(line) as { actor?: string; input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
    if (row.actor) sum.helperCalls++; else sum.mainCalls++
    sum.input += row.input || 0; sum.output += row.output || 0; sum.cacheRead += row.cacheRead || 0; sum.cacheWrite += row.cacheWrite || 0
  }
  return sum
}

test.describe('中型开发题：编码助手 vs 项目（真模型）', () => {
  test.skip(!ON, '真调模型花钱，默认不跑。OPENPIPAL_CODE_BENCH=1 npx playwright test code-bench-live --workers=1')
  test.setTimeout((MINUTES + 20) * 60 * 1000)

  for (const task of tasks) {
    for (const arm of arms) {
      test(`${task.id} · ${ARM_NAME[arm]}`, async () => {
        process.env.OPENPIPAL_LIVE_PRESET = process.env.OPENPIPAL_LIVE_PRESET || 'v4.1-flash'
        const modelConfig = await realModelConfig()
        expect(modelConfig, '没有可用的模型配置').not.toBeNull()
        const model = String((modelConfig as { model?: string }).model)
        const out = join(ROOT, task.id, arm)
        await rm(out, { recursive: true, force: true })
        mkdirSync(out, { recursive: true })
        const say = (line: string): void => { try { appendFileSync(join(out, 'run.log'), `${new Date().toISOString()} ${line}\n`) } catch { /* 记不下不影响评测 */ } }

        // 仓库：起点快照的 APFS 克隆（依赖一起带上，秒级），配上主人的 git 身份
        const repo = join(WORK, task.id, arm, 'openpipal')
        await rm(join(WORK, task.id, arm), { recursive: true, force: true })
        mkdirSync(join(WORK, task.id, arm), { recursive: true })
        await run('cp', ['-c', '-R', join(BENCH, task.id, 'base'), repo])
        await git(repo, 'config', 'user.name', '主人')
        await git(repo, 'config', 'user.email', 'owner@example.invalid')
        const base = (await git(repo, 'rev-parse', 'HEAD')).trim()
        const ask = `${task.prompt}\n\n${task.interface}\n\n${FINISH}`
        say(`EVAL ${task.id} / ${ARM_NAME[arm]} / ${model} / 仓库 ${repo} 起点 ${base}`)

        const { app, home, dispose } = await launchIsolatedElectron({
          config: { modelConfig: modelConfig as object, ...(arm === 'solo' ? { role: 'coding', workingDir: repo } : arm === 'plain' ? { workingDir: repo } : {}) },
          env: { OPENPIPAL_HTTP_PORT: PORT }
        })
        try {
          const page = await app.firstWindow()
          await page.waitForLoadState('domcontentloaded')
          const proc = app.process()
          proc.stdout?.on('data', d => say(`[main:out] ${String(d).trimEnd()}`))
          proc.stderr?.on('data', d => say(`[main:err] ${String(d).trimEnd()}`))
          page.on('pageerror', e => say(`[renderer:error] ${e.message}`))
          await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })
          const data = join(home, '.openpipal')

          if (arm === 'team') {
            mkdirSync(join(data, 'teams', TEAM, 'tools'), { recursive: true })
            mkdirSync(join(data, 'teams', TEAM, 'shared'), { recursive: true })
            writeFileSync(join(data, 'teams', TEAM, 'team.md'), '---\nname: OpenPipal 开发\ntier: auto\n---\n\n我们维护 OpenPipal 这个仓库的代码。\n')
            writeFileSync(join(data, 'teams', TEAM, 'tools', 'config.json'), JSON.stringify({ workingDir: repo }))
            await page.reload()
            const row = page.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
            await expect(row).toContainText('OpenPipal 开发', { timeout: 30_000 })
            await row.getByTestId('team-toggle').click()
            await expect(page.getByTestId('team-overview').getByTestId('team-overview-main')).toHaveAttribute('data-active', 'true')
          } else {
            // 欢迎页固定从「通用」开始，得真点编码助手；工作目录和档位是每条会话自己的
            await page.locator('[title="编码助手"]').first().click()
            await page.evaluate((dir) => {
              const state = (window as unknown as { __chatStore?: { getState(): { setConversationWorkingDir(d: string): void; setConversationPermissionTier(t: string): void } } }).__chatStore?.getState()
              state?.setConversationWorkingDir(dir)
              state?.setConversationPermissionTier('auto')
            }, repo)
          }

          // 后台对话（项目里的任务）弹的"要你同意"的卡不在眼前：替主人点允许，记个数；眼前这条的卡由 drivePermissions 点
          await page.evaluate(() => {
            const w = window as unknown as { __bgApprovals?: number; __chatStore?: { getState(): { activeConversationId: string | null } }; api: Api }
            w.__bgApprovals = 0
            w.api.onPermissionRequestInline?.((req) => {
              if (!req.conversationId || req.conversationId === w.__chatStore?.getState().activeConversationId) return
              w.__bgApprovals = (w.__bgApprovals || 0) + 1
              w.api.respondPermissionInline?.(req.requestId, true, false, req.executionId, req.conversationId)
            })
          })
          const teamState = (): Promise<{ threads: ThreadState[]; busy: boolean }> => page.evaluate(async (teamId) => {
            const w = window as StoreWindow & { api?: Api }
            const all = (await w.api?.listConversations?.()) ?? []
            const undelivered = all.some(c => c.teamId === teamId && !!c.config?.teamThread?.outcome && !c.config.teamThread.deliveredAt)
            const threads = (await w.api?.listTeamThreads?.(teamId)) ?? []
            // 只看"有没有任务在做、有没有汇报还没送到"：主对话处理汇报那一轮跑完才落盘、那之前汇报一直算没送到。
            // 不再看"主对话最后一条是不是汇报"——那一轮重试几次都没跑成时汇报会直接记进主对话、等主人发话，按它算会一直等到超时（2026-12-05 第一趟实撞）
            return { threads: threads.map(t => ({ id: t.id, title: t.title, group: t.group, ask: t.ask, note: t.note, code: t.code })), busy: undelivered || threads.some(t => t.group === 'working') }
          }, TEAM)
          const unmergedBranches = async (): Promise<string[]> => {
            const branches = (await git(repo, 'branch', '--format=%(refname:short)')).split('\n').filter(b => b.startsWith('task/'))
            const merged = new Set((await git(repo, 'branch', '--merged', 'main', '--format=%(refname:short)')).split('\n'))
            const unmerged: string[] = []
            for (const b of branches) if (!merged.has(b) && (await git(repo, 'rev-list', '--count', `${base}..${b}`)).trim() !== '0') unmerged.push(b)
            return unmerged
          }
          const changed = async (): Promise<boolean> => (await git(repo, 'rev-parse', 'HEAD')).trim() !== base || (await git(repo, 'status', '--porcelain')).trim() !== ''

          const t0 = Date.now()
          const deadline = t0 + MINUTES * 60 * 1000
          const permissions: string[] = []
          const stop = { done: false }
          const driver = drivePermissions(page, permissions, deadline, undefined, [], stop)
          const asked: string[] = []
          /** 一轮：发话（或点「都由你定」）→ 等这一轮结束 → 项目再等所有任务安静、汇报都被主对话接住 */
          const turn = async (text: string | null): Promise<boolean> => {
            if (text) {
              if (arm !== 'team' && await page.locator('[data-testid="preflow-input"]').count() > 0) {
                await page.locator('[data-testid="preflow-input"]').first().fill(text)
                await page.locator('[data-testid="preflow-start-btn"]').first().click()
              } else await send(page, text)
            }
            let done = await waitForTurn(page, deadline).then(() => true, () => false)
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
          const unmerged0 = arm === 'team' ? await unmergedBranches() : []
          if (finished && (!(await changed()) || unmerged0.length)) {
            nudged = true
            say(`EVAL 补一句（${unmerged0.length ? `没合进 main 的任务分支：${unmerged0.join('、')}` : '什么都没改'}）`)
            finished = await turn(NUDGE)
          }
          stop.done = true
          await Promise.race([driver, new Promise(r => setTimeout(r, 1500))])
          const seconds = Math.round((Date.now() - t0) / 1000)
          const reply = await lastReply(page).catch(() => '')
          await page.screenshot({ path: join(out, 'final.png') }).catch(() => undefined)
          say(`EVAL ${finished ? '跑完' : `超时（${MINUTES} 分钟）`}，用时 ${seconds} 秒；最后一句：${reply.slice(0, 1500)}`)

          // ── 证据（判分之前先拷：判分出错，这一趟的钱也不白花）──
          for (const rel of ['usage.jsonl', 'audit.log', 'sessions-v4']) await cp(join(data, rel), join(out, rel), { recursive: true }).catch(() => undefined)
          if (arm === 'team') await cp(join(data, 'teams', TEAM), join(out, 'team'), { recursive: true, filter: p => !p.includes('/node_modules') && !p.endsWith('/.git') }).catch(() => undefined)
          const threads = arm === 'team' ? (await teamState().catch(() => ({ threads: [] as ThreadState[] }))).threads : []
          const unmerged = arm === 'team' ? await unmergedBranches() : []
          await git(repo, 'add', '-A')
          writeFileSync(join(out, 'change.patch'), await git(repo, 'diff', '--cached', base))
          const commits = (await git(repo, 'log', '--format=%s', `${base}..HEAD`)).trim().split('\n').filter(Boolean)
          const diffstat = (await git(repo, 'diff', '--cached', '--shortstat', base)).trim()
          const backgroundApprovals = await page.evaluate(() => (window as unknown as { __bgApprovals?: number }).__bgApprovals || 0)
          await dispose().catch(() => undefined)

          // ── 判分：仓库原样（提交没提交都算）；项目还有没合进 main 的任务分支时，另判一份"替主人合进去"的，分清是没合还是没做对 ──
          const judge = async (dir: string, to: string): Promise<unknown> => {
            await run(process.execPath, ['scripts/bench/code-judge.mjs', task.id, dir, to], { maxBuffer: 64 << 20, timeout: 30 * 60_000 })
            return JSON.parse(readFileSync(join(to, 'judge.json'), 'utf8'))
          }
          const verdict = await judge(repo, join(out, 'judge')).catch(error => ({ error: String(error).slice(0, 2000) }))
          let ifMerged: unknown
          if (unmerged.length) {
            const merged = join(WORK, task.id, arm, 'merged')
            await run('cp', ['-c', '-R', repo, merged])
            await git(merged, '-c', 'user.name=评测', '-c', 'user.email=bench@example.invalid', 'commit', '-qm', '评测：主人工作区里没提交的', '--allow-empty')
            const conflicts: string[] = []
            for (const b of unmerged) {
              await git(merged, '-c', 'user.name=评测', '-c', 'user.email=bench@example.invalid', 'merge', '--no-edit', '-q', b)
                .catch(async () => { conflicts.push(b); await git(merged, 'merge', '--abort').catch(() => '') })
            }
            ifMerged = { conflicts, verdict: await judge(merged, join(out, 'judge-merged')).catch(error => ({ error: String(error).slice(0, 2000) })) }
          }

          const result = {
            task: task.id, arm, tag: TAG, model, finished, nudged, seconds, asked,
            repo: { base, commits, diffstat, unmerged },
            threads, permissions: permissions.length, backgroundApprovals,
            tokens: tokensOf(join(out, 'usage.jsonl')),
            judge: verdict, ...(ifMerged ? { judgeIfMerged: ifMerged } : {})
          }
          writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2))
          say(`EVAL 结果：${JSON.stringify(result)}`)
        } finally {
          await dispose().catch(() => undefined)
          await rm(join(WORK, task.id, arm), { recursive: true, force: true }).catch(() => undefined)
        }
      })
    }
  }
})
