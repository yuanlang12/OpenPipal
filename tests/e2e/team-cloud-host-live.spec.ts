import { chromium, expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'

/**
 * 项目（代码里叫 team）搬上云、再搬回来（src/main/cloud-team-host.ts + team-transfer.ts，设计稿 §12 第 3 段第 3 步）。
 *
 * 本机起真 App，临时 HOME 里只放一个指向本机 App 配置的链接——E2B 的 key 由 App 自己读，脚本不打开它，App 里也不改设置。
 * 不调模型（云上没配模型，只验数据和门）。会开一台云电脑（免费档），默认不跑：
 *   OPENPIPAL_CLOUD_HOST_LIVE=1 npx playwright test team-cloud-host-live     （先 npx electron-vite build）
 *
 * 走的是：本机有一个项目（章程、记忆、资料、主对话里两句话；2026-12-01 起项目里没有 Pal）→ 搬上云（本机那份停下）→ 经公开地址（真 https）输口令，
 * 项目、对话、资料都在 → 在云上加一份资料、往主对话里记一句 → 浏览器打开看得到 → 搬回本机：云上加的都回来了、本机恢复、机器删掉。
 */
const ON = process.env.OPENPIPAL_CLOUD_HOST_LIVE === '1'
const TEAM = 'a7a7a7a7-0000-4000-8000-0000000000c1'
const ARTIFACTS = 'tests/artifacts/team-cloud-host-live'

type Api = { api: {
  moveTeamToCloud(id: string): Promise<{ ok: true; url: string; passcode: string } | { ok: false; error: string }>
  moveTeamBack(id: string): Promise<{ ok: true; conversations: number; tasks: number; addedAgents: string[] } | { ok: false; error: string }>
  stopTeamCloudHost(id: string): Promise<{ ok: boolean; error?: string }>
  getTeamCloudHost(id: string): Promise<{ machineId: string } | null>
  ensureTeamMain(id: string): Promise<{ ok: true; conversationId: string } | { ok: false; error: string }>
  appendMessages(id: string, messages: unknown[]): Promise<{ ok: boolean }>
  getConversationMessages(id: string): Promise<Array<{ content: string }>>
  getTeam(id: string): Promise<{ status?: string } | null>
  listTeams(): Promise<Array<{ id: string; status?: string; cloud?: { url: string; ready: boolean } | 'moving' }>>
  listTeamLibrary(id: string): Promise<Array<{ name: string }>>
} }

test.describe('项目搬上云、再搬回来', () => {
  test.skip(!ON, '会开一台云电脑，默认不跑。OPENPIPAL_CLOUD_HOST_LIVE=1 npx playwright test team-cloud-host-live')
  test.setTimeout(30 * 60 * 1000)

  test('搬上去 → 云上能用、能改 → 搬回来', async () => {
    mkdirSync(ARTIFACTS, { recursive: true })
    const { app, home, dispose } = await launchIsolatedElectron({ linkRealConfig: true, env: { OPENPIPAL_HTTP_PORT: '3151' } })
    const steps: string[] = []
    const started = Date.now()
    const at = (): string => `${((Date.now() - started) / 1000).toFixed(0)}s`
    app.process().stdout?.on('data', (chunk: Buffer) => {
      for (const line of String(chunk).split('\n')) if (line.includes('[cloud-host]')) steps.push(`${at()} ${line.trim()}`)
    })
    const report: Record<string, unknown> = { steps }
    const browser = await chromium.launch()
    let page: Awaited<ReturnType<typeof app.firstWindow>> | undefined
    const ipc = <T,>(fn: keyof Api['api'], ...args: unknown[]): Promise<T> =>
      page!.evaluate(([name, list]) => ((window as unknown as Api).api as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name as string](...(list as unknown[])), [fn, args] as const) as Promise<T>
    try {
      page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })

      // ── 本机的项目（直接写盘）+ 主对话里两句话 ──
      const data = join(home, '.openpipal')
      const teamDir = join(data, 'teams', TEAM)
      for (const sub of ['shared', 'memory', 'library']) mkdirSync(join(teamDir, sub), { recursive: true })
      writeFileSync(join(teamDir, 'team.md'), `---\nname: 读书会运营\ntier: auto\n---\n\n我们负责学校读书会的宣传。\n`)
      writeFileSync(join(teamDir, 'memory', '海报尺寸.md'), '---\ndescription: 海报做成横版\ntype: convention\n---\n\n横版 16:9。\n')
      writeFileSync(join(teamDir, 'library', '读书会章程.md'), '# 读书会章程\n\n每周五晚七点。\n')
      await page.reload()
      await page.locator('textarea').first().waitFor({ state: 'visible', timeout: 60_000 })
      const main = await ipc<{ ok: true; conversationId: string }>('ensureTeamMain', TEAM)
      expect(main.ok).toBe(true)
      const mainId = main.conversationId
      expect(await ipc('appendMessages', mainId, [
        { id: 'm1', role: 'user', content: '下周五的海报做一张。', timestamp: Date.now() },
        { id: 'm2', role: 'assistant', content: '好，开成一条任务去做。', timestamp: Date.now() }
      ])).toEqual({ ok: true })

      // ── 搬上云 ──
      const moved = await ipc<{ ok: true; url: string; passcode: string } | { ok: false; error: string }>('moveTeamToCloud', TEAM)
      report.moved = moved.ok ? { ok: true, url: moved.url, seconds: at() } : moved
      expect(moved.ok, JSON.stringify(moved)).toBe(true)
      if (!moved.ok) return
      const { url, passcode } = moved
      report.machineId = (await ipc<{ machineId: string } | null>('getTeamCloudHost', TEAM))?.machineId
      // 本机这份停着：项目列表里标着在云端电脑上，往主对话说话被拒（teamHaltReason）
      expect((await ipc<Array<{ id: string; cloud?: unknown }>>('listTeams')).find(team => team.id === TEAM)?.cloud).toEqual({ url, ready: true })

      // ── 云上（真 https）：项目、对话、资料都在 ──
      const call = async (path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> => {
        const res = await fetch(`${url}${path}`, init)
        const raw = await res.text()
        let body: unknown = raw
        try { body = JSON.parse(raw) } catch { /* 不是 JSON */ }
        return { status: res.status, body }
      }
      const json = { 'Content-Type': 'application/json' }
      const login = await call('/remote/login', { method: 'POST', headers: json, body: JSON.stringify({ passcode }) })
      expect(login.status).toBe(200)
      const auth = { 'x-openpipal-remote-token': login.body.token as string }
      const teams = (await call('/api/teams', { headers: auth })).body as Array<{ id: string; name: string; status?: string }>
      expect(teams.find(team => team.id === TEAM)).toMatchObject({ name: '读书会运营' })
      expect(teams.find(team => team.id === TEAM)?.status, '云上那份是开着的').toBeUndefined()
      const messages = (await call(`/api/conversations/${mainId}/messages`, { headers: auth })).body as Array<{ content: string }>
      expect(messages.map(m => m.content)).toEqual(['下周五的海报做一张。', '好，开成一条任务去做。'])
      const library = (await call(`/api/teams/${TEAM}/library`, { headers: auth })).body as Array<{ name: string }>
      expect(library.map(item => item.name)).toEqual(['读书会章程.md'])
      const detail = (await call(`/api/teams/${TEAM}`, { headers: auth })).body as { memories: Array<{ name: string }> }
      expect(detail.memories.map(m => m.name)).toEqual(['海报尺寸'])

      // ── 在云上改点东西：加一份资料、主对话里记一句 ──
      const added = await call(`/api/teams/${TEAM}/library`, { method: 'PUT', headers: { ...auth, ...json }, body: JSON.stringify({ name: '云上加的.md', data: Buffer.from('# 云上加的\n').toString('base64') }) })
      expect(added.body).toMatchObject({ added: ['云上加的.md'] })
      const appended = await call(`/api/conversations/${mainId}/messages`, { method: 'POST', headers: { ...auth, ...json }, body: JSON.stringify({ messages: [{ id: 'm3', role: 'user', content: '在手机上补一句：用横版。', timestamp: Date.now() }] }) })
      expect(appended.status).toBe(200)

      // ── 浏览器经 https 打开：输口令，项目在侧栏里，主对话里三句都在 ──
      const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, locale: 'zh-CN' })
      const web = await context.newPage()
      const errors: string[] = []
      web.on('pageerror', error => errors.push(error.message))
      await web.goto(`${url}/`)
      await web.getByTestId('remote-sign-in-passcode').fill(passcode)
      await web.getByTestId('remote-sign-in-submit').click()
      const teamRow = web.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
      await expect(teamRow).toContainText('读书会运营', { timeout: 60_000 })
      await teamRow.getByTestId('team-toggle').click()
      await expect(web.getByTestId('chat-scroll')).toContainText('在手机上补一句：用横版。', { timeout: 30_000 })
      await web.screenshot({ path: `${ARTIFACTS}/01-cloud-team-https.png` })
      report.pageErrors = errors
      expect(errors).toEqual([])

      // ── 搬回本机 ──
      const back = await ipc<{ ok: true; conversations: number } | { ok: false; error: string }>('moveTeamBack', TEAM)
      report.back = { ...back, seconds: at() }
      expect(back.ok, JSON.stringify(back)).toBe(true)
      expect(await ipc('getTeamCloudHost', TEAM)).toBeNull()
      const local = (await ipc<Array<{ id: string; status?: string; cloud?: unknown }>>('listTeams')).find(team => team.id === TEAM)
      expect(local?.status, '本机恢复').toBeUndefined()
      expect(local?.cloud).toBeUndefined()
      expect((await ipc<Array<{ name: string }>>('listTeamLibrary', TEAM)).map(item => item.name).sort()).toEqual(['云上加的.md', '读书会章程.md'])
      expect((await ipc<Array<{ content: string }>>('getConversationMessages', mainId)).map(m => m.content)).toEqual(['下周五的海报做一张。', '好，开成一条任务去做。', '在手机上补一句：用横版。'])
      expect(readFileSync(join(teamDir, 'memory', '海报尺寸.md'), 'utf8')).toContain('横版 16:9')
      expect(existsSync(join(data, 'tmp')) ? readdirSync(join(data, 'tmp')).filter(name => name.startsWith('team-unpack-')) : []).toEqual([])
      // 机器真的没了
      await expect.poll(async () => (await fetch(`${url}/health`).catch(() => null))?.status ?? 0, { timeout: 60_000 }).toBe(502)
      // 本机窗口里看得到搬回来的主对话
      await page.reload()
      const deskRow = page.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
      await deskRow.getByTestId('team-toggle').click()
      await expect(page.getByTestId('chat-scroll')).toContainText('在手机上补一句：用横版。', { timeout: 30_000 })
      await page.screenshot({ path: `${ARTIFACTS}/02-back-on-mac.png` })
    } finally {
      // 中途失败也别留机器
      const left = await page?.evaluate(id => (window as unknown as Api).api.getTeamCloudHost(id), TEAM).catch(() => null)
      if (left) report.cleanup = await page?.evaluate(id => (window as unknown as Api).api.stopTeamCloudHost(id), TEAM).catch(error => ({ ok: false, error: String(error) }))
      report.totalSeconds = Math.round((Date.now() - started) / 1000)
      writeFileSync(`${ARTIFACTS}/report.json`, JSON.stringify(report, null, 2))
      await browser.close()
      await dispose()
    }
  })
})
