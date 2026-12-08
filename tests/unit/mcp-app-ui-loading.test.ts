import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// 真起一个 stdio MCP Apps server（tests/fixtures/mcp-app-ui-server.mjs），走 mcp-manager 的真实连接路径
const isolatedHome = mkdtempSync(join(tmpdir(), 'openpipal-mcp-app-ui-'))
process.env.OPENPIPAL_ISOLATED_HOME = isolatedHome

vi.mock('electron', () => ({ app: { isPackaged: false } }))
vi.mock('../../src/main/mcp-oauth', () => ({
  createOAuthProvider: vi.fn(),
  awaitAuthorizationCode: vi.fn(),
  hasPersistedOAuthSession: vi.fn(() => false),
  revokeOAuthSession: vi.fn()
}))

const mcp = await import('../../src/main/mcp-manager')
const { listMcpAppsForUi, openMcpAppEntry, prepareMcpAppEntry } = await import('../../src/main/mcp-app-tool-call')
const pins = await import('../../src/main/mcp-app-pins')
const SESSION = 'mcp-app-ui-test'
const FIXTURE = join(__dirname, '..', 'fixtures', 'mcp-app-ui-server.mjs')

afterAll(async () => {
  await mcp.unregisterSessionMcpServers(SESSION)
  rmSync(isolatedHome, { recursive: true, force: true })
})

describe('连上一个带界面的 MCP server', () => {
  it('声明支持 MCP Apps 后，server 才给带界面的工具；安全声明从资源上读并清洗', async () => {
    const result = await mcp.registerSessionMcpServers(SESSION, [
      { name: 'fixture', config: { command: process.execPath, args: [FIXTURE] } }
    ])
    expect(result.failed).toEqual([])

    const ui = mcp.getMcpToolUi('show_panel', SESSION)
    expect(ui?.html).toContain('<h1>Panel</h1>')
    expect(ui?.resourceUri).toBe('ui://fixture/panel')
    // 写坏的那条来源被丢掉，其余原样
    expect(ui?.csp).toEqual({
      connectDomains: ['https://api.example.com'],
      frameDomains: ['https://embed.example.com']
    })
    expect(ui?.permissions).toEqual(['camera', 'clipboard-write'])
  }, 30_000)

  it('只给界面调的工具：模型看不到，界面能列、能调', async () => {
    expect(mcp.resolveMcpToolServerIdentity('panel_refresh', SESSION, { modelVisibleOnly: true })).toBeNull()
    const ui = mcp.getMcpToolUi('show_panel', SESSION)!

    const tools = mcp.listMcpToolsFromBoundServer(ui.serverBinding, 'fixture', SESSION)
    expect(tools?.map(t => t.name).sort()).toEqual(['env_probe', 'grow', 'panel_refresh', 'plain_echo', 'show_panel', 'slow'])

    const called = await mcp.callMcpToolStructuredFromBoundServer(ui.serverBinding, 'fixture', 'panel_refresh', {}, SESSION)
    expect(called?.structuredContent).toEqual({ count: 1 })

    const read = await mcp.readMcpResourceFromBoundServer(ui.serverBinding, 'fixture', 'ui://fixture/panel', SESSION)
    expect(read?.contents[0]?.text).toContain('Panel')
  }, 30_000)

  it('AI 发起的调用也向 server 要进度：还在报进度的长活不会在 60 秒被掐掉', async () => {
    // 等法本身（报进度就续时）是 SDK 的；这里钉住「我们要了进度」这一步——没要的话 server 不会报，60 秒必超时
    // （2026-11-25 一次性探针：65 秒的工具，改前第 60 秒报 -32001，改后做完）
    const viaModel = await mcp.callMcpToolStructured('slow', { ms: 20 }, SESSION)
    expect(viaModel?.structuredContent).toEqual({ askedForProgress: true })
    const ui = mcp.getMcpToolUi('show_panel', SESSION)!
    const viaApp = await mcp.callMcpToolStructuredFromBoundServer(ui.serverBinding, 'fixture', 'slow', { ms: 20 }, SESSION)
    expect(viaApp?.structuredContent).toEqual({ askedForProgress: true })
  }, 30_000)

  it('界面发起的调用：server 报的进度一条条转出来；界面取消，调用马上停', async () => {
    const ui = mcp.getMcpToolUi('show_panel', SESSION)!
    const seen: number[] = []
    const done = await mcp.callMcpToolStructuredFromBoundServer(ui.serverBinding, 'fixture', 'slow', { ms: 2200 }, SESSION, {
      onProgress: p => { seen.push(p.progress) }
    })
    expect(done?.structuredContent).toEqual({ askedForProgress: true })
    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(seen[0]).toBe(1)

    const controller = new AbortController()
    const started = Date.now()
    const pending = mcp.callMcpToolStructuredFromBoundServer(ui.serverBinding, 'fixture', 'slow', { ms: 30_000 }, SESSION, { signal: controller.signal })
    setTimeout(() => controller.abort(), 300)
    await expect(pending).rejects.toBeTruthy()
    expect(Date.now() - started).toBeLessThan(5000)
  }, 30_000)

  it('server 中途多了工具：不用重连就看得到，连接身份不变', async () => {
    const ui = mcp.getMcpToolUi('show_panel', SESSION)!
    await mcp.callMcpToolStructuredFromBoundServer(ui.serverBinding, 'fixture', 'grow', {}, SESSION)
    await vi.waitFor(() => {
      expect(mcp.listMcpToolsFromBoundServer(ui.serverBinding, 'fixture', SESSION)?.map(t => t.name)).toContain('late_tool')
    }, { timeout: 5000, interval: 100 })
    // 原来那张界面还认得（同一条连接），带界面的工具也还在
    expect(mcp.getMcpToolUi('show_panel', SESSION)?.serverBinding).toBe(ui.serverBinding)
  }, 30_000)

  it('换了连接（或别的会话）就认不出这个界面了', async () => {
    const ui = mcp.getMcpToolUi('show_panel', SESSION)!
    expect(mcp.listMcpToolsFromBoundServer('stale-binding', 'fixture', SESSION)).toBeNull()
    expect(mcp.listMcpToolsFromBoundServer(ui.serverBinding, 'fixture', 'other-session')).toBeNull()
    expect(await mcp.readMcpResourceFromBoundServer(ui.serverBinding, 'fixture', 'ui://fixture/panel', 'other-session')).toBeNull()
  })
})

describe('从左栏直接打开应用', () => {
  it('认得出导航入口：声明了 global 的才算；只给界面调的工具不算', () => {
    expect(mcp.getMcpToolUi('show_panel', SESSION)?.entry).toBe(true)
    expect(mcp.getMcpToolUi('panel_refresh', SESSION)?.entry).toBeUndefined()
  })

  it('会话临时注入的 server 不进左栏', () => {
    // 这里的 fixture 是通过 ACP 会话注入的，全局列表里不该有它——左栏只放全局装好的应用
    expect(mcp.listMcpApps().some(a => a.serverName === 'fixture')).toBe(false)
    expect(mcp.resolveMcpAppEntry('fixture::show_panel')).toBeNull()
  })

  it('钉住、打开次数落在一个文件里，按 id 认', () => {
    pins.resetMcpAppPinsCacheForTests()
    pins.setMcpAppPinned('srv::a', true)
    pins.setMcpAppPinned('srv::b', true)
    pins.recordMcpAppOpen('srv::b')
    pins.recordMcpAppOpen('srv::b')
    pins.setMcpAppPinned('srv::a', false)
    pins.resetMcpAppPinsCacheForTests()
    const states = pins.getMcpAppPinStates()
    expect(states['srv::a']).toBeUndefined()
    expect(states['srv::b']).toMatchObject({ pinned: true, opens: 2 })
  })

  it('不存在的应用打不开，给一句人话', async () => {
    const res = prepareMcpAppEntry('nope::nothing')
    expect(res.ok).toBe(false)
    expect(res.error).toContain('没连上')
  })

  it('图标只收内嵌图片：网址、太大的、不是图片的都不要；深浅两套取浅色', () => {
    const png = 'data:image/png;base64,AAAA'
    expect(mcp.pickInlineIcon([{ src: 'https://example.com/a.png' }, { src: png }])).toBe(png)
    expect(mcp.pickInlineIcon([{ src: 'data:text/html;base64,AAAA' }])).toBeUndefined()
    expect(mcp.pickInlineIcon([{ src: `data:image/png;base64,${'A'.repeat(60_000)}` }])).toBeUndefined()
    expect(mcp.pickInlineIcon([{ src: 'data:image/png;base64,DARK', theme: 'dark' }, { src: png, theme: 'light' }])).toBe(png)
    expect(mcp.pickInlineIcon(undefined)).toBeUndefined()
  })

  it('装成全局 server：进应用列表（带名字和图标），先取壳、再调入口工具', async () => {
    await mcp.addMcpServer('panel-app', { command: process.execPath, args: [FIXTURE] })
    const app = mcp.listMcpApps().find(a => a.id === 'panel-app::show_panel')!
    expect(app).toMatchObject({ title: 'Fixture Panel', entry: true, serverName: 'panel-app' })
    expect(app.icon).toMatch(/^data:image\/png;base64,/)
    // 只给界面调、又没声明入口的工具不是「应用」
    expect(mcp.listMcpApps().some(a => a.toolName === 'panel_refresh')).toBe(false)

    const prepared = prepareMcpAppEntry(app.id)
    expect(prepared.ok).toBe(true)
    expect(prepared.shell?.html).toContain('<h1>Panel</h1>')
    expect(prepared.shell?.serverBinding).toBe(app.serverBinding)

    const opened = await openMcpAppEntry(app.id, app.serverBinding, true)
    expect(opened).toMatchObject({ ok: true, structuredContent: { shown: true } })
    // 壳是上一条连接的：不调工具，让宿主重新取壳
    expect(await openMcpAppEntry(app.id, 'an-older-connection', true)).toMatchObject({ ok: false, stale: true })
  }, 30_000)

  it('钉住的应用，服务断了也还在列表里（靠钉住时留的名字和图标），标成没连上', async () => {
    const id = 'panel-app::show_panel'
    pins.setMcpAppPinned(id, true)
    expect(listMcpAppsForUi().find(a => a.id === id)).toMatchObject({ status: 'ready', pinned: true })
    pins.recordMcpAppOpen(id)

    await mcp.removeMcpServer('panel-app')
    pins.resetMcpAppPinsCacheForTests()
    const ghost = listMcpAppsForUi().find(a => a.id === id)!
    expect(ghost).toMatchObject({ status: 'offline', title: 'Fixture Panel', serverName: 'panel-app', toolName: 'show_panel', pinned: true, entry: true, opens: 1 })
    expect(ghost.icon).toMatch(/^data:image\/png;base64,/)
    expect(prepareMcpAppEntry(id).ok).toBe(false)

    pins.setMcpAppPinned(id, false)
    expect(listMcpAppsForUi().some(a => a.id === id)).toBe(false)
  }, 30_000)
})
