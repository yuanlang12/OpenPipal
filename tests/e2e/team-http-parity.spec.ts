import { expect, test } from '@playwright/test'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'
import { createTeamApi } from '../../src/renderer/src/web-team-api'

/**
 * 团队的网络接口（src/main/http-team-routes.ts）和桌面窗口用的那一套是不是一回事。
 * 真 Electron、真运行时、真文件；模型是本机一个照剧本回话的假服务，不花钱。要起真窗口，默认不跑：
 *   OPENPIPAL_TEAM_HTTP=1 npx playwright test team-http-parity     （先 npx electron-vite build）
 *
 * 走的是：窗口里（IPC）让主对话开一条任务、任务卡住 → 同一份数据分别从 IPC 和 HTTP 读，逐项比对一字不差
 * → HTTP 这边做动作（标完成、暂停、改记忆、传资料、加自动化…），再从 IPC 那边看是不是真的变了
 * → 事件流收得到"项目有变动""某条对话在后台跑完一轮" → 经 HTTP 在卡住的任务里说一句，任务的结果更新、主对话记一笔、没有再跑一轮
 * → 没口令 401、浏览器插件的口令 403。
 * HTTP 这一头分两层验：裸请求（路由本身），和客户端那一半 src/renderer/src/web-team-api.ts（照桌面 preload 的名字调，结果和 IPC 一字不差）。
 */
const ON = !!process.env.OPENPIPAL_TEAM_HTTP
const PORT = 3147
const BASE = `http://127.0.0.1:${PORT}`
const MODEL = 'team-http-model'
const TEAM = 'a7a7a7a7-0000-4000-8000-000000000007'
/** 认得出是哪一种对话的那一句（主进程 team-store buildTeamPromptLayer 里的原话；2026-12-01 起项目里没有组长和成员） */
const MAIN_MARK = '这里是项目的主对话'
const TASK_MARK = '这条任务是在项目的主对话里开出来的'

type Msg = { role: string; content?: unknown; tool_calls?: unknown[] }
const textOf = (m: Msg): string => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p?.text ?? '').join('') : ''

function script(messages: Msg[]): { text: string } | { tool: string; args: Record<string, unknown> } {
  const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(textOf).join('\n')
  let start = 0
  messages.forEach((m, i) => { if (m.role === 'assistant' && !(m.tool_calls?.length)) start = i + 1 })
  const turn = messages.slice(start)
  const said = turn.filter(m => m.role === 'user').map(textOf).join('\n')
  const tools = turn.filter(m => m.role === 'tool').length
  if (system.includes(MAIN_MARK)) {
    if (said.includes('[任务汇报')) return { text: '公众号那条卡住了：需要你给一下登录账号。' }
    if (tools === 0) return { tool: 'team_thread', args: { action: 'start', title: '公众号发通知', brief: '主人原话：把读书会的通知发到公众号。' } }
    return { text: '开了一条任务。' }
  }
  if (system.includes(TASK_MARK)) {
    return { text: said.includes('主对话交来的任务') ? 'BLOCKED: 需要公众号的登录账号\n文案已经写好。' : '收到账号，通知已经发出去了。' }
  }
  return { text: '好的' }
}

function startModel(mainCalls: { count: number }): Promise<Server> {
  let n = 0
  const server = createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] })); return }
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: Msg[]; stream?: boolean }
      const messages = body.messages ?? []
      if (messages.filter(m => m.role === 'system' || m.role === 'developer').map(textOf).join('\n').includes(MAIN_MARK)) mainCalls.count += 1
      const step = script(messages)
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

test.describe('项目的网络接口：和桌面窗口那一套一字不差', () => {
  test.skip(!ON, '要起真窗口，默认不跑。OPENPIPAL_TEAM_HTTP=1 npx playwright test team-http-parity')
  test.setTimeout(4 * 60 * 1000)

  test('读、动作、事件流、在任务里说话、口令', async () => {
    const mainCalls = { count: 0 }
    const model = await startModel(mainCalls)
    const address = model.address()
    if (!address || typeof address === 'string') throw new Error('假模型服务没起来')
    const modelConfig = { provider: 'custom', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'sk-team-http', apiFormat: 'openai', model: MODEL }
    const { app, home, dispose } = await launchIsolatedElectron({
      config: {
        autoMemoryEnabled: false, role: 'general', modelConfig,
        modelProviders: [{ id: 'team-http', name: 'Team http', ...modelConfig }],
        modelPresets: [{ id: MODEL, name: 'Team http', providerId: 'team-http', config: modelConfig }],
        activePresetId: MODEL
      },
      env: { OPENPIPAL_HTTP_PORT: String(PORT) }
    })
    const events: Array<Record<string, unknown>> = []
    const stream = new AbortController()
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await expect(page.getByTestId('sidebar-create-team')).toBeVisible({ timeout: 60_000 })

      // ── 一个成了形的项目：章程、一条记忆、一份资料（直接写盘，然后重载界面）──
      const data = join(home, '.openpipal')
      const teamDir = join(data, 'teams', TEAM)
      for (const sub of ['shared', 'memory', 'library']) mkdirSync(join(teamDir, sub), { recursive: true })
      writeFileSync(join(teamDir, 'team.md'), `---\nname: 读书会运营\ntier: auto\n---\n\n我们负责学校读书会的宣传。\n`)
      writeFileSync(join(teamDir, 'memory', '海报尺寸.md'), '---\ndescription: 海报做成横版\ntype: convention\n---\n\n横版 16:9。\n')
      writeFileSync(join(teamDir, 'library', '读书会章程.md'), '# 读书会章程\n\n每周五晚七点。\n')
      await page.reload()
      const teamRow = page.getByTestId('sidebar-teams').locator(`[data-testid="sidebar-team"][data-team-id="${TEAM}"]`)
      await expect(teamRow).toContainText('读书会运营', { timeout: 30_000 })

      // 废纸篓换成假的（主进程里）：进了真的废纸篓会留在这台电脑上
      type Stubs = { __trashed: string[] }
      await app.evaluate(({ shell }) => {
        const stubs = globalThis as unknown as Stubs
        stubs.__trashed = []
        const node = process as unknown as { getBuiltinModule(name: string): { rmSync(target: string, options: object): void } }
        shell.trashItem = async (target: string) => { stubs.__trashed.push(target); node.getBuiltinModule('fs').rmSync(target, { recursive: true, force: true }) }
      })

      // ── HTTP 这一头：本机原生口令（隔离目录里 App 自己生成的那份）──
      const tokenFile = join(data, 'acp-mcp.token')
      await expect.poll(async () => existsSync(tokenFile) && (await fetch(`${BASE}/health`).then(res => res.ok, () => false)), { timeout: 30_000 }).toBe(true)
      const token = readFileSync(tokenFile, 'utf8').trim()
      const http = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { 'x-openpipal-local-token': token }): Promise<{ status: number; body: unknown }> => {
        const res = await fetch(`${BASE}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
        const raw = await res.text()
        let parsed: unknown = raw
        try { parsed = JSON.parse(raw) } catch { /* 不是 JSON 就原样 */ }
        return { status: res.status, body: parsed }
      }
      const ipc = <T,>(fn: string, ...args: unknown[]): Promise<T> =>
        page.evaluate(([name, list]) => (window as unknown as { api: Record<string, (...a: unknown[]) => Promise<unknown>> }).api[name as string](...(list as unknown[])), [fn, args] as const) as Promise<T>
      const same = async (label: string, viaIpc: unknown, path: string, method = 'GET', body?: unknown): Promise<unknown> => {
        const viaHttp = await http(method, path, body)
        expect(viaHttp.status, `${label}：HTTP 状态`).toBe(200)
        expect(viaHttp.body, `${label}：HTTP 和 IPC 给的不一样`).toEqual(JSON.parse(JSON.stringify(viaIpc ?? null)))
        return viaHttp.body
      }

      // 客户端那一半：给它一个带口令的 fetch；先订上两种事件
      const client = createTeamApi({ base: BASE, reconnectMs: 200, fetch: (input, init) => fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), 'x-openpipal-local-token': token } }) })
      const heard = { team: [] as string[], peer: [] as string[] }
      const offTeam = client.onTeamChanged(id => heard.team.push(id))
      const offPeer = client.onPeerTurn(id => heard.peer.push(id))
      const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null))

      // 事件流先接上
      const eventStream = await fetch(`${BASE}/api/events`, { headers: { 'x-openpipal-local-token': token }, signal: stream.signal })
      expect(eventStream.status).toBe(200)
      void (async () => {
        const decoder = new TextDecoder()
        let buffer = ''
        try {
          for await (const chunk of eventStream.body as unknown as AsyncIterable<Uint8Array>) {
            buffer += decoder.decode(chunk, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop() ?? ''
            for (const line of lines) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)))
          }
        } catch { /* 测试收尾时主动断开 */ }
      })()
      const sawEvent = (match: Record<string, unknown>): boolean => events.some(event => Object.entries(match).every(([key, value]) => event[key] === value))
      await expect.poll(() => sawEvent({ type: 'hello' })).toBe(true)

      // ── 主对话：HTTP 建（没有就建），IPC 再要一次是同一条 ──
      const viaHttpMain = await http('POST', `/api/teams/${TEAM}/main`, {})
      const main = await ipc<{ ok: true; conversationId: string }>('ensureTeamMain', TEAM)
      expect(viaHttpMain.body).toEqual(main)
      const mainId = main.conversationId

      // ── 窗口里说一句：主对话开一条任务，任务卡在账号上，汇报回主对话 ──
      await page.reload()
      await teamRow.getByTestId('team-toggle').click()
      await page.locator('textarea').last().fill('把读书会的通知发到公众号。')
      await page.getByTestId('send-btn').click()
      const overview = page.getByTestId('team-overview')
      const row = overview.locator('[data-testid="team-thread-row"]', { hasText: '公众号发通知' })
      await expect(row).toHaveAttribute('data-group', 'waiting', { timeout: 90_000 })
      await expect(page.getByTestId('chat-scroll')).toContainText('需要你给一下登录账号', { timeout: 60_000 })
      const threadId = (await row.getAttribute('data-thread-id'))!
      // 任务在后台跑完、主对话处理完汇报：事件流里两样都有
      expect(sawEvent({ type: 'team-changed', teamId: TEAM })).toBe(true)
      expect(sawEvent({ type: 'peer-turn', conversationId: mainId })).toBe(true)

      // ── 读：同一份数据，IPC 和 HTTP 逐项比对 ──
      await same('列项目', await ipc('listTeams'), '/api/teams')
      await same('项目全貌', await ipc('getTeam', TEAM), `/api/teams/${TEAM}`)
      const threads = await same('任务列表', await ipc('listTeamThreads', TEAM), `/api/teams/${TEAM}/threads`) as Array<{ id: string; group: string; note?: string }>
      expect(threads).toEqual([expect.objectContaining({ id: threadId, group: 'waiting', note: '需要公众号的登录账号' })])
      await same('共享文件夹', await ipc('listTeamOutputs', TEAM), `/api/teams/${TEAM}/outputs`, 'POST', {})
      await same('资料库', await ipc('listTeamLibrary', TEAM), `/api/teams/${TEAM}/library`)
      expect((await http('GET', `/api/teams/${TEAM}/file?rel=${encodeURIComponent('memory/海报尺寸.md')}`)).body).toEqual({ content: await ipc('readTeamFile', TEAM, 'memory/海报尺寸.md') })
      await same('按对话的用量', await ipc('getUsageByConversation', [mainId, threadId]), '/api/usage/by-conversation', 'POST', { ids: [mainId, threadId] })
      expect((await http('GET', '/api/teams/no-such-team')).status).toBe(404)

      // ── 同样的读，换成客户端那一半来调（方法名和参数照桌面 preload）──
      expect(await client.listTeams()).toEqual(plain(await ipc('listTeams')))
      expect(await client.getTeam(TEAM)).toEqual(plain(await ipc('getTeam', TEAM)))
      expect(await client.listTeamThreads(TEAM)).toEqual(plain(await ipc('listTeamThreads', TEAM)))
      expect(await client.listTeamOutputs(TEAM)).toEqual(plain(await ipc('listTeamOutputs', TEAM)))
      expect(await client.listTeamLibrary(TEAM)).toEqual(plain(await ipc('listTeamLibrary', TEAM)))
      expect(await client.readTeamFile(TEAM, 'memory/海报尺寸.md')).toEqual(await ipc('readTeamFile', TEAM, 'memory/海报尺寸.md'))
      expect(await client.getUsageByConversation([mainId, threadId])).toEqual(plain(await ipc('getUsageByConversation', [mainId, threadId])))
      expect(await client.ensureTeamMain(TEAM)).toEqual(main)
      await expect(client.getTeam('no-such-team')).rejects.toThrow(/(团队|项目)不存在/)
      // 它订的两种事件也都到了
      expect(heard.team).toContain(TEAM)
      expect(heard.peer).toContain(mainId)

      // ── 动作：HTTP 做，IPC 那边看是不是真的变了 ──
      const before = events.length
      expect(await client.resolveTeamThread(threadId)).toEqual({ ok: true })
      await expect.poll(async () => (await ipc<Array<{ group: string }>>('listTeamThreads', TEAM))[0].group).toBe('resolved')
      // 窗口自己也跟着变了（它听的是同一个 team:changed）：那一行收进了「已完成」
      await expect(overview.locator('[data-testid="team-thread-group"][data-group="resolved"]')).toContainText('已完成1')
      await expect.poll(() => events.slice(before).some(event => event.type === 'team-changed')).toBe(true)
      await client.resolveTeamThread(threadId, false)
      await expect.poll(async () => (await ipc<Array<{ group: string }>>('listTeamThreads', TEAM))[0].group).toBe('waiting')

      // 改一条记忆、删一条记忆
      expect(await client.saveTeamMemory(TEAM, '海报尺寸', '---\ndescription: 海报做成竖版\n---\n\n竖版 3:4。\n')).toEqual({ ok: true })
      expect(readFileSync(join(teamDir, 'memory', '海报尺寸.md'), 'utf8')).toContain('竖版 3:4')
      expect((await ipc<{ memories: Array<{ name: string; content: string }> }>('getTeam', TEAM)).memories[0].content).toContain('竖版 3:4')
      expect((await http('PUT', `/api/teams/${TEAM}/memory/${encodeURIComponent('没有这条')}`, { content: 'x' })).body).toEqual({ ok: false })
      expect(await client.removeTeamMemory(TEAM, '海报尺寸')).toEqual({ ok: true })
      expect((await ipc<{ memories: unknown[] }>('getTeam', TEAM)).memories).toEqual([])

      // 传一份资料进资料库（重名默认两份都留）、再拿掉
      const upload = { name: '读书会章程.md', data: Buffer.from('# 新版章程\n').toString('base64') }
      expect(await client.uploadToTeamLibrary(TEAM, upload)).toEqual({ added: ['读书会章程 2.md'], skipped: [], failed: [] })
      expect(await client.uploadToTeamLibrary(TEAM, upload, 'skip')).toEqual({ added: [], skipped: ['读书会章程.md'], failed: [] })
      expect((await http('PUT', `/api/teams/${TEAM}/library`, { ...upload, name: '../../team.md' })).body).toEqual({ added: ['team.md'], skipped: [], failed: [] }) // 只认文件名，爬不出资料库
      expect(readdirSync(join(teamDir, 'library')).sort()).toEqual(['team.md', '读书会章程 2.md', '读书会章程.md'])
      expect(readFileSync(join(teamDir, 'team.md'), 'utf8')).toContain('name: 读书会运营')
      expect((await ipc<Array<{ name: string }>>('listTeamLibrary', TEAM)).map(item => item.name).sort()).toEqual(['team.md', '读书会章程 2.md', '读书会章程.md'])
      expect(await client.removeFromTeamLibrary(TEAM, '读书会章程 2.md')).toEqual({ ok: true })
      expect((await http('DELETE', `/api/teams/${TEAM}/library/${encodeURIComponent('team.md')}`)).body).toEqual({ ok: true })
      expect(readdirSync(join(teamDir, 'library'))).toEqual(['读书会章程.md'])

      // 加一条自动化：归这个项目，窗口那边列得出来
      const retro = { name: '每周复盘', enabled: true, teamId: TEAM, trigger: { type: 'schedule', schedule: { type: 'fixed', time: '09:00', days: ['mon'] } }, prompt: '复盘这一周', conversationMode: 'per-run' }
      const created = await client.createTeamTask(retro) as { id: string; teamId: string }
      expect(created).toMatchObject({ name: '每周复盘', teamId: TEAM })
      expect((await http('POST', '/api/tasks', { ...retro, teamId: 'no-such-team' })).status).toBe(400)
      const allTasks = await ipc<Array<{ id: string; teamId?: string }>>('listTasks')
      expect(await client.listTeamTasks(TEAM)).toEqual(plain(allTasks.filter(task => task.teamId === TEAM)))
      expect(allTasks.map(task => task.id)).toContain(created.id)

      // 改 team.md
      const teamMd = (await ipc<{ teamMd: string }>('getTeam', TEAM)).teamMd
      expect((await http('PUT', `/api/teams/${TEAM}/team-md`, { content: teamMd.replace('宣传。', '宣传。东西要能直接打开。') })).body).toEqual({ ok: true })
      expect((await ipc<{ charter: string }>('getTeam', TEAM)).charter).toContain('东西要能直接打开')

      // 暂停：窗口那边看得到；HTTP 这边往主对话发话被挡回来，说的是同一句
      expect(await client.setTeamStatus(TEAM, 'paused')).toEqual({ ok: true, stopped: 0 })
      expect((await ipc<{ status?: string }>('getTeam', TEAM)).status).toBe('paused')
      await expect(page.getByTestId('team-halt-bar')).toHaveAttribute('data-status', 'paused')
      const refused = await http('POST', '/chat/stream', { conversationId: mainId, source: 'acp', messages: [{ role: 'user', content: '在吗' }] })
      expect(refused.status).toBe(409)
      expect(JSON.stringify(refused.body)).toContain('已暂停')
      expect(await client.setTeamStatus(TEAM, null)).toEqual({ ok: true, stopped: 0 })
      await expect(page.getByTestId('team-halt-bar')).toHaveCount(0)

      // ── 经 HTTP 在卡住的任务里说一句：任务的结果更新、主对话记一笔、没有再跑一轮 ──
      const mainBefore = mainCalls.count
      const spoken = await fetch(`${BASE}/chat/stream`, {
        method: 'POST', headers: { 'x-openpipal-local-token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: threadId, source: 'acp', messages: [{ role: 'user', content: '账号是 reading-club，已经登好了。' }] })
      })
      expect(spoken.status).toBe(200)
      const sse = await spoken.text()
      expect(sse).toContain('通知已经发出去了')
      expect(sse).toContain('"type":"done"')
      await expect.poll(async () => (await ipc<Array<{ group: string; note?: string }>>('listTeamThreads', TEAM))[0], { timeout: 20_000 })
        .toMatchObject({ group: 'review', note: '收到账号，通知已经发出去了。' })
      type Stored = { role: string; content: string; messageKind?: string }
      await expect.poll(async () => (await ipc<Stored[]>('getConversationMessages', mainId)).filter(m => m.messageKind === 'thread-report').length, { timeout: 20_000 }).toBe(2)
      await page.waitForTimeout(1500)
      expect(mainCalls.count, '人直接在任务里说话，主对话不该再跑一轮').toBe(mainBefore)

      // ── 口令：没有 401；浏览器插件那把（允许名单里没有团队路由）403 ──
      expect((await http('GET', '/api/teams', undefined, {})).status).toBe(401)
      const session = await fetch(`${BASE}/extension/session`, { method: 'POST', headers: { Origin: `chrome-extension://${'a'.repeat(32)}` } })
      expect(session.status).toBe(200)
      const browserToken = (await session.json() as { token: string }).token
      for (const [method, path] of [['GET', '/api/teams'], ['GET', `/api/teams/${TEAM}`], ['DELETE', `/api/teams/${TEAM}`], ['GET', '/api/events'], ['GET', `/api/tasks?teamId=${TEAM}`]] as const) {
        expect((await http(method, path, undefined, { 'x-openpipal-browser-token': browserToken, Origin: `chrome-extension://${'a'.repeat(32)}` })).status, `${method} ${path}`).toBe(403)
      }

      // 删项目：它的自动化一起没了
      offTeam()
      offPeer()
      expect(await client.deleteTeam(TEAM)).toEqual({ ok: true })
      expect((await ipc<Array<{ id: string }>>('listTasks')).map(task => task.id)).not.toContain(created.id)
      expect((await ipc<Array<{ id: string }>>('listTeams')).map(team => team.id)).not.toContain(TEAM)
    } finally {
      stream.abort()
      await dispose()
      model.close()
    }
  })
})
