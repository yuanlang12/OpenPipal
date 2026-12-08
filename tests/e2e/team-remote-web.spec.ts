import { chromium, expect, test } from '@playwright/test'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'
import { buildRemoteAccessFile } from '../../src/main/remote-access'

/**
 * 远程访问（src/main/remote-access.ts，设计稿 §12 第 3 段第 2 步）：App 另开一个对外端口，交口令才进得去；
 * 进去之后是桌面那套完整界面，在浏览器里用项目。
 * 真 Electron、真运行时；模型是本机一个照剧本回话的假服务，不花钱。要起真窗口，默认不跑：
 *   OPENPIPAL_TEAM_REMOTE=1 npx playwright test team-remote-web     （先 npx electron-vite build）
 *
 * 走的是：裸请求验门（没令牌 401、本机口令在对外端口不算数、口令错了 401、连错要等、只给名单里的路由、本机端口照旧）
 * → 普通浏览器打开对外地址：先是输口令那一页 → 输错 → 输对 → 进到有侧栏的完整界面 → 点项目进主对话、说一句
 * → 主对话开的任务出现在总览、汇报回到主对话 → 本机端口打开的是"没开远程访问" → 退出后回到输口令那一页。
 */
const ON = !!process.env.OPENPIPAL_TEAM_REMOTE
const LOCAL_PORT = 3148
const REMOTE_PORT = 3149
const LOCAL = `http://127.0.0.1:${LOCAL_PORT}`
const REMOTE = `http://127.0.0.1:${REMOTE_PORT}`
const PASSCODE = '7K2M-QX9D-4TRB-HN3W'
const ARTIFACTS = 'tests/artifacts/team-remote-web'
const MODEL = 'team-remote-model'
const TEAM = 'a7a7a7a7-0000-4000-8000-000000000017'

type Msg = { role: string; content?: unknown; tool_calls?: unknown[] }
const textOf = (m: Msg): string => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p?.text ?? '').join('') : ''

function script(messages: Msg[]): { text: string } | { tool: string; args: Record<string, unknown> } {
  const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(textOf).join('\n')
  let start = 0
  messages.forEach((m, i) => { if (m.role === 'assistant' && !(m.tool_calls?.length)) start = i + 1 })
  const turn = messages.slice(start)
  const said = turn.filter(m => m.role === 'user').map(textOf).join('\n')
  const tools = turn.filter(m => m.role === 'tool').length
  // 认得出是哪一种对话的那一句：主进程 team-store buildTeamPromptLayer 里的原话（2026-12-01 起项目里没有组长和成员）
  if (system.includes('这里是项目的主对话')) {
    if (said.includes('[任务汇报')) return { text: '海报做好了，在共享文件夹里。' }
    if (tools === 0) return { tool: 'team_thread', args: { action: 'start', title: '做读书会海报', brief: '主人原话：做一张读书会的海报。' } }
    return { text: '开了一条任务。' }
  }
  if (system.includes('这条任务是在项目的主对话里开出来的')) return { text: '海报做好了，横版 16:9。' }
  return { text: '好的' }
}

function startModel(): Promise<Server> {
  let n = 0
  const server = createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] })); return }
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: Msg[]; stream?: boolean }
      const step = script(body.messages ?? [])
      n += 1
      const base = { id: `chatcmpl-${n}`, object: 'chat.completion.chunk', created: 1, model: MODEL }
      const delta = 'text' in step
        ? { role: 'assistant', content: step.text }
        : { role: 'assistant', tool_calls: [{ index: 0, id: `call_${n}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
      const finish = 'text' in step ? 'stop' : 'tool_calls'
      const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
      if (!body.stream) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: delta, finish_reason: finish }], usage })); return }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      const chunks = [{ ...base, choices: [{ index: 0, delta, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] }, { ...base, choices: [], usage }]
      res.end(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n')
    })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)))
}

/** fetch 不让改 Host；公开地址转进来时 Host 是别的名字，这里用 http.request 照样发一个 */
function getWithHost(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers: { Host: host } }, res => { res.resume(); resolve(res.statusCode ?? 0) })
    req.on('error', reject)
    req.end()
  })
}

test.describe('远程访问：交口令才进得去，进去是完整的项目界面', () => {
  test.skip(!ON, '要起真窗口，默认不跑。OPENPIPAL_TEAM_REMOTE=1 npx playwright test team-remote-web')
  test.setTimeout(4 * 60 * 1000)

  test('门、输口令、在浏览器里用项目', async () => {
    mkdirSync(ARTIFACTS, { recursive: true })
    const model = await startModel()
    const address = model.address()
    if (!address || typeof address === 'string') throw new Error('假模型服务没起来')
    const modelConfig = { provider: 'custom', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'sk-team-remote', apiFormat: 'openai', model: MODEL }
    const { app, home, dispose } = await launchIsolatedElectron({
      config: {
        autoMemoryEnabled: false, role: 'general', modelConfig,
        modelProviders: [{ id: 'team-remote', name: 'Team remote', ...modelConfig }],
        modelPresets: [{ id: MODEL, name: 'Team remote', providerId: 'team-remote', config: modelConfig }],
        activePresetId: MODEL
      },
      env: { OPENPIPAL_HTTP_PORT: String(LOCAL_PORT) },
      // 装机的那一方做的事：写口令的散列（App 只在启动时读一次）
      beforeLaunch: async home => writeFileSync(join(home, '.openpipal', 'remote-access.json'), await buildRemoteAccessFile(PASSCODE, REMOTE_PORT), { mode: 0o600 })
    })
    const browser = await chromium.launch()
    const pageErrors: string[] = []
    const consoleLines: string[] = []
    try {
      const desk = await app.firstWindow()
      await desk.waitForLoadState('domcontentloaded')
      await expect(desk.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })

      // ── 一个成了形的项目（直接写盘；项目里没有 Pal）──
      const data = join(home, '.openpipal')
      const teamDir = join(data, 'teams', TEAM)
      for (const sub of ['shared', 'memory', 'library']) mkdirSync(join(teamDir, sub), { recursive: true })
      writeFileSync(join(teamDir, 'team.md'), `---\nname: 读书会运营\ntier: auto\n---\n\n我们负责学校读书会的宣传。\n`)
      writeFileSync(join(teamDir, 'library', '读书会章程.md'), '# 读书会章程\n\n每周五晚七点。\n')

      // ── 门：裸请求 ──
      const tokenFile = join(data, 'acp-mcp.token')
      await expect.poll(async () => existsSync(tokenFile) && (await fetch(`${REMOTE}/health`).then(res => res.ok, () => false)), { timeout: 30_000 }).toBe(true)
      const nativeToken = readFileSync(tokenFile, 'utf8').trim()
      const call = async (base: string, method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; body: any }> => {
        const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
        const raw = await res.text()
        let parsed: unknown = raw
        try { parsed = JSON.parse(raw) } catch { /* 不是 JSON 就原样 */ }
        return { status: res.status, body: parsed }
      }
      expect((await call(REMOTE, 'GET', '/health')).body).toMatchObject({ status: 'ok', remote: true })
      // 公开地址转进来时 Host 不是本机：对外端口照收，本机端口照拒
      expect(await getWithHost(`${REMOTE}/health`, `${REMOTE_PORT}-sandbox.e2b.app`)).toBe(200)
      expect(await getWithHost(`${LOCAL}/health`, `${LOCAL_PORT}-sandbox.e2b.app`)).toBe(421)
      // 界面本身（静态文件）不要口令，接口都要
      expect((await call(REMOTE, 'GET', '/')).status).toBe(200)
      expect((await call(REMOTE, 'GET', '/api/teams')).status).toBe(401)
      // 本机原生口令、插件口令在对外端口一律不算数
      expect((await call(REMOTE, 'GET', '/api/teams', { 'x-openpipal-local-token': nativeToken })).status).toBe(401)
      expect((await call(REMOTE, 'GET', '/api/teams', { Authorization: `Bearer ${nativeToken}` })).status).toBe(401)
      expect((await call(REMOTE, 'POST', '/extension/session', { Origin: `chrome-extension://${'a'.repeat(32)}` })).status).toBe(403)
      expect((await call(REMOTE, 'OPTIONS', '/api/teams', { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' })).status).toBe(403)
      expect((await call(REMOTE, 'POST', '/webhook/task/x', {}, {})).status).toBe(403)
      // 口令错了 401
      expect((await call(REMOTE, 'POST', '/remote/login', {}, { passcode: 'WRONG-WRONG' })).status).toBe(401)
      // 口令对了换一把令牌（大小写、空格随意）
      const login = await call(REMOTE, 'POST', '/remote/login', {}, { passcode: PASSCODE.toLowerCase().replace(/-/g, ' ') })
      expect(login.status).toBe(200)
      const remoteToken = login.body.token as string
      const auth = { 'x-openpipal-remote-token': remoteToken }
      // 名单里的：项目、对话；名单外的：编辑器适配器那几条
      expect((await call(REMOTE, 'GET', '/api/teams', auth)).body).toEqual((await call(LOCAL, 'GET', '/api/teams', { 'x-openpipal-local-token': nativeToken })).body)
      expect((await call(REMOTE, 'GET', '/api/conversations', auth)).status).toBe(200)
      expect((await call(REMOTE, 'GET', '/api/acp/events', auth)).status).toBe(403)
      expect((await call(REMOTE, 'GET', '/api/skills', auth)).status).toBe(403)
      // 远程令牌拿到本机端口也不算数（两道门各管各的）
      expect((await call(LOCAL, 'GET', '/api/teams', auth)).status).toBe(401)
      // 本机端口没有输口令这一说
      expect((await call(LOCAL, 'POST', '/remote/login', {}, { passcode: PASSCODE })).status).toBe(401)
      // 认不出的令牌一律 401
      expect((await call(REMOTE, 'GET', '/api/teams', { 'x-openpipal-remote-token': 'x'.repeat(43) })).status).toBe(401)

      // ── 普通浏览器打开对外地址 ──
      const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, locale: 'zh-CN' })
      const page = await context.newPage()
      page.on('pageerror', error => pageErrors.push(error.message))
      page.on('console', message => { if (message.type() === 'error' || message.type() === 'warning') consoleLines.push(`${message.type()}: ${message.text().slice(0, 300)}`) })
      page.on('framenavigated', frame => { if (frame === page.mainFrame()) consoleLines.push(`navigated: ${frame.url()}`) })
      page.on('response', res => { if (res.status() >= 400) consoleLines.push(`http ${res.status()} ${res.request().method()} ${res.url().replace(REMOTE, '')}`) })
      await page.goto(`${REMOTE}/`)
      await expect(page.getByTestId('remote-sign-in')).toBeVisible({ timeout: 30_000 })
      await page.screenshot({ path: `${ARTIFACTS}/01-sign-in.png` })
      await page.getByTestId('remote-sign-in-passcode').fill('WRONG-WRONG')
      await page.getByTestId('remote-sign-in-submit').click()
      await expect(page.getByTestId('remote-sign-in-error')).toHaveText('口令不对')
      await page.screenshot({ path: `${ARTIFACTS}/02-sign-in-wrong.png` })
      await page.getByTestId('remote-sign-in-passcode').fill(PASSCODE)
      await page.getByTestId('remote-sign-in-submit').click()

      // 进来了：有侧栏的完整界面，项目在侧栏里
      const teamRow = page.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
      await expect(teamRow).toContainText('读书会运营', { timeout: 30_000 })
      await page.screenshot({ path: `${ARTIFACTS}/03-signed-in.png` })

      // 点项目进主对话，说一句：主对话开任务 → 总览里出现 → 汇报回到主对话
      await teamRow.getByTestId('team-toggle').click()
      // 主对话开好了再打字（欢迎页换成对话页时输入框会重建）
      await expect(teamRow).toHaveAttribute('data-active', 'true', { timeout: 30_000 })
      await expect(page.getByTestId('team-overview')).toBeVisible({ timeout: 30_000 })
      await page.locator('textarea').last().fill('做一张读书会的海报。')
      await page.getByTestId('send-btn').click()
      const overview = page.getByTestId('team-overview')
      await expect(overview.locator('[data-testid="team-thread-row"]', { hasText: '做读书会海报' })).toBeVisible({ timeout: 90_000 })
      await expect(page.getByTestId('chat-scroll')).toContainText('海报做好了，在共享文件夹里', { timeout: 90_000 })
      await page.screenshot({ path: `${ARTIFACTS}/04-team-main.png` })
      await page.waitForTimeout(4000)
      await page.screenshot({ path: `${ARTIFACTS}/04b-team-main-later.png` })
      await desk.screenshot({ path: `${ARTIFACTS}/04c-desk-before-reload.png` })
      // 桌面窗口那边看到的是同一条主对话
      await desk.reload()
      const deskRow = desk.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
      await deskRow.getByTestId('team-toggle').click()
      await expect(desk.getByTestId('chat-scroll')).toContainText('做一张读书会的海报', { timeout: 30_000 })
      await expect(desk.getByTestId('chat-scroll')).toContainText('海报做好了，在共享文件夹里')
      // 顺序：主人那句 → 主对话开任务 → 任务汇报后的回复（网页存好这一轮之前，后台的汇报轮次不许先落盘）
      for (const view of [page, desk]) {
        const text = await view.getByTestId('chat-scroll').innerText()
        const order = ['做一张读书会的海报', '开了一条任务', '海报做好了，在共享文件夹里'].map(part => text.indexOf(part))
        expect(order, `主对话里的先后顺序（${view === page ? '网页' : '桌面窗口'}）`).toEqual([...order].sort((a, b) => a - b))
      }

      // 资料库：网页上用浏览器自己的选文件框传一份上去（重名两份都留）；没有「添加文件夹」
      await overview.getByTestId('team-overview-tab-library').click()
      const added = overview.getByTestId('team-library-added')
      await expect(added).toHaveCount(1)
      await expect(overview.getByTestId('team-library-add-folder')).toHaveCount(0)
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), overview.getByTestId('team-library-add-files').click()])
      await chooser.setFiles([
        { name: '活动预算.md', mimeType: 'text/markdown', buffer: Buffer.from('# 活动预算\n\n海报 200 元。\n') },
        { name: '读书会章程.md', mimeType: 'text/markdown', buffer: Buffer.from('# 新版章程\n') }
      ])
      await expect(added).toHaveCount(3)
      expect(readFileSync(join(teamDir, 'library', '活动预算.md'), 'utf8')).toContain('海报 200 元')
      expect(readFileSync(join(teamDir, 'library', '读书会章程 2.md'), 'utf8')).toContain('新版章程')
      await page.screenshot({ path: `${ARTIFACTS}/04d-library-uploaded.png` })

      // 本机端口直接在浏览器里打开：说清楚这里没开远程访问
      const localPage = await context.newPage()
      await localPage.goto(`${LOCAL}/`)
      await expect(localPage.getByTestId('remote-sign-in-unavailable')).toBeVisible({ timeout: 30_000 })
      await localPage.screenshot({ path: `${ARTIFACTS}/05-local-port.png` })

      // 存着的令牌不算数了（App 重启过、过期）：第一个请求被拒，丢掉令牌，回到输口令那一页
      await page.evaluate(() => localStorage.setItem('openpipal.remote.token', 'x'.repeat(43)))
      await page.reload()
      await expect(page.getByTestId('remote-sign-in')).toBeVisible({ timeout: 30_000 })

      expect(pageErrors, '页面上不该有未捕获的错误').toEqual([])
    } finally {
      if (consoleLines.length) console.log('[remote page]\n' + consoleLines.join('\n'))
      await browser.close()
      await dispose()
      model.close()
    }
  })
})
