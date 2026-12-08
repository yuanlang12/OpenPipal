import { test, expect, type Page } from '@playwright/test'
import { CHAT_MOCK_API, sentTexts } from './chat-mock'
import { bootstrapChat } from './helpers'

/**
 * 「应用」进主导航：钉住的按打开次数排，最常用的 5 个直接摆，其余收进「更多」；
 * 点开在主区整页显示（不经 AI，用空参数调入口工具）；插件页「全部」把装的东西混在一张表、「应用」列出能直接打开的。
 * 主进程是假的：apps 列表、壳、入口工具的结果、钉住都由这里给。
 */

const VIEW_HTML = `<!doctype html><html><head><title>v</title></head><body><h1 id="hello">Hello from app</h1>
<input id="draft" /><button id="msg">msg</button><button id="msgnew">msgnew</button><button id="ctx">ctx</button><button id="bye">bye</button><button id="write">write</button>
<pre id="caps"></pre><pre id="log"></pre>
<script>
var seq = 0, pending = {};
function req(method, params) { return new Promise(function (r) { var id = ++seq; pending[id] = r; parent.postMessage({ jsonrpc: '2.0', id: id, method: method, params: params }, '*'); }); }
function log(k, v) { document.getElementById('log').textContent += k + '=' + JSON.stringify(v) + '\\n'; }
addEventListener('message', function (e) {
  var m = e.data;
  if (!m) return;
  if (m.id !== undefined && !m.method && pending[m.id]) { pending[m.id](m); delete pending[m.id]; }
  else if (m.method === 'ui/notifications/tool-input') log('tool-input', m.params.arguments);
  else if (m.method === 'ui/notifications/tool-result') log('tool-result', m.params.structuredContent);
  else if (m.method === 'ui/notifications/host-context-changed') log('ctx-changed', Object.keys(m.params).sort());
  else if (m.method === 'ui/resource-teardown') {
    // 关掉前宿主打的招呼：先留个记号（经宿主转给主进程），再答复
    parent.postMessage({ jsonrpc: '2.0', id: 'bye-' + Date.now(), method: 'tools/call', params: { name: 'saved_before_close', arguments: {} } }, '*');
    parent.postMessage({ jsonrpc: '2.0', id: m.id, result: {} }, '*');
  }
});
(async function () {
  var init = await req('ui/initialize', { appInfo: { name: 'v', version: '1' }, appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] }, protocolVersion: '2026-01-26' });
  document.getElementById('caps').textContent = JSON.stringify(init.result);
  document.body.style.background = init.result.hostContext.styles.variables['--color-background-primary'];
  parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
})();
document.getElementById('msg').onclick = async function () { log('msg', (await req('ui/message', { role: 'user', content: [{ type: 'text', text: '把这张表的结论讲给我听' }] })).result); };
document.getElementById('msgnew').onclick = async function () { log('msgnew', (await req('ui/message', { role: 'user', content: { type: 'text', text: '另开一条聊这个' }, _meta: { 'openai/message': { target: 'new' } } })).result); };
document.getElementById('ctx').onclick = async function () { log('ctx', (await req('ui/update-model-context', { content: [{ type: 'text', text: '选中了第 3 行' }] })).result); };
document.getElementById('write').onclick = async function () { var r = await req('tools/call', { name: 'write_it', arguments: {} }); log('write', r.result ? 'ok' : r.error.message); };
document.getElementById('bye').onclick = function () { parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/request-teardown' }, '*'); };
</script></body></html>`

// 1×1 的 PNG：应用自己声明的图标
const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const app = (n: number, opens: number, extra: Record<string, unknown> = {}) => ({
  id: `srv${n}::open_${n}`, serverName: `srv${n}`, toolName: `open_${n}`, title: `应用${n}`, description: `第 ${n} 个`,
  entry: true, pinned: true, pinnedAt: 1000 + n, opens, status: 'ready', serverBinding: `b-srv${n}`, ...extra
})

const NAV_API = (apps: unknown[], openDelayMs = 0) => `
window.__apps = ${JSON.stringify(apps)};
Object.assign(window.api, {
  listMcpApps: async () => window.__apps,
  setMcpAppPinned: async (id, pinned) => { window.__mockCalls.push({ method: 'setMcpAppPinned', args: [id, pinned] }); window.__apps = window.__apps.map(a => a.id === id ? Object.assign({}, a, { pinned: pinned }) : a); return { ok: true }; },
  noteMcpAppVisited: async (id) => { window.__mockCalls.push({ method: 'noteMcpAppVisited', args: [id] }); },
  prepareMcpApp: async (id) => {
    window.__mockCalls.push({ method: 'prepareMcpApp', args: [id] });
    var a = window.__apps.find(x => x.id === id);
    if (!a || a.status !== 'ready') return { ok: false, error: '这个应用现在没连上，或者它不支持直接打开' };
    return Object.assign({ ok: true, shell: { html: ${JSON.stringify(VIEW_HTML)}, resourceUri: 'ui://x', serverName: a.serverName, serverBinding: a.serverBinding, toolName: a.toolName, title: a.title, args: {}, permissions: [], csp: null } },
      id === 'srv9::needs_ok' ? { needsConfirmation: true, reason: '会改动数据' } : {});
  },
  openMcpApp: async (id, binding, confirmed) => {
    window.__mockCalls.push({ method: 'openMcpApp', args: [id, binding, confirmed] });
    await new Promise(r => setTimeout(r, ${openDelayMs}));
    return { ok: true, content: [{ type: 'text', text: 'opened' }], structuredContent: { opened: id } };
  },
  callMcpFromApp: async (...args) => {
    window.__mockCalls.push({ method: 'callMcpFromApp', args });
    // 自述会删数据的工具：没带「用户点过头」主进程就先要确认（别的不问——那是主进程判的，见单测）
    if (args[2] === 'write_it' && args[5] !== true) return { ok: false, needsConfirmation: true, destructive: true, error: 'MCP 工具自述可能删除或覆盖数据', action: '清空这张表' };
    return { ok: true, content: [] };
  },
  updateMcpAppModelContext: async (...args) => { window.__mockCalls.push({ method: 'updateMcpAppModelContext', args }); return {} },
  onMcpServersUpdated: (cb) => { window.__serversUpdated = cb; return () => {}; },
  // 应用自己的 Pal 要用户点头：主进程发来的事件，回答走平常那条权限应答
  onMcpAppPalPermission: (cb) => { window.__palPermission = cb; return () => {}; },
  respondPermissionInline: (...args) => { window.__mockCalls.push({ method: 'respondPermissionInline', args }); },
  listMcpServers: async () => [{ name: 'srv1', config: { command: 'node' }, connected: true, toolCount: 2, builtIn: false }, { name: 'weather', config: { command: 'node' }, connected: true, toolCount: 1, builtIn: false }, { name: 'deepwiki', config: { url: 'https://x' }, connected: true, toolCount: 3, builtIn: true }],
  listCliTools: async () => [],
  listSkills: async () => [{ name: 'my-skill', description: '我写的', dir: '/u/my-skill', builtIn: false, enabled: true, source: 'user' }, { name: 'pdf', description: '自带', dir: '/b/pdf', builtIn: true, enabled: true, source: 'builtin' }],
  listPlugins: async () => [{ name: 'notes-pack', dir: '/p/notes-pack', enabled: true, skillNames: ['a', 'b'], mcpServerNames: ['notes'], hookNames: [], warnings: [] }],
  listHooks: async () => [],
});
`

async function boot(page: Page, apps: unknown[], openDelayMs = 0): Promise<void> {
  await page.setViewportSize({ width: 1100, height: 760 })
  await page.addInitScript({ content: CHAT_MOCK_API })
  await page.addInitScript({ content: NAV_API(apps, openDelayMs) })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
  await bootstrapChat(page, { role: 'general', messages: [{ id: 'u1', role: 'user', content: '你好', timestamp: Date.now() - 5_000 }] })
}

const calls = (page: Page, method: string): Promise<unknown[][]> =>
  page.evaluate((m) => (window as any).__mockCalls.filter((c: any) => c.method === m).map((c: any) => c.args), method)

const sidebarApp = (page: Page, id: string) => page.locator(`[data-testid="sidebar-app"][data-app-id="${id}"]`)
const viewOf = (page: Page, n: number) => page.frameLocator(`[data-app-id="srv${n}::open_${n}"] iframe`)

test.describe('应用进主导航', () => {
  test('钉住的按打开次数排，前 5 个直接摆，其余在「更多」里', async ({ page }) => {
    const apps = [app(1, 1), app(2, 9), app(3, 4), app(4, 0), app(5, 7), app(6, 2), app(7, 3),
      app(8, 50, { pinned: false }), app(10, 99, { entry: false })]
    await boot(page, apps)
    const rows = page.getByTestId('sidebar-apps').getByTestId('sidebar-app-title')
    await expect(rows).toHaveText(['应用2', '应用5', '应用3', '应用7', '应用6'])
    await page.getByTestId('sidebar-apps-more').click()
    await expect(rows).toHaveText(['应用2', '应用5', '应用3', '应用7', '应用6', '应用1', '应用4'])
  })

  test('没钉住任何应用时左栏没有这一组', async ({ page }) => {
    await boot(page, [app(1, 3, { pinned: false })])
    await expect(page.getByTestId('sidebar')).toBeVisible()
    await expect(page.getByTestId('sidebar-apps')).toHaveCount(0)
  })

  test('应用自己声明了图标就用它的，没声明的用名字的第一个字', async ({ page }) => {
    await boot(page, [app(1, 3, { icon: ICON }), app(2, 1, { title: 'kanban' })])
    await expect(sidebarApp(page, 'srv1::open_1').locator('img')).toHaveAttribute('src', ICON)
    await expect(sidebarApp(page, 'srv2::open_2').locator('img')).toHaveAttribute('data-icon-letter', 'K')
  })

  test('点左栏的应用：主区整页打开，按整页的规格握手，拿到这个 App 的配色', async ({ page }) => {
    await boot(page, [app(1, 3)])
    await sidebarApp(page, 'srv1::open_1').click()
    await expect(page.getByTestId('app-page-title')).toHaveText('应用1')
    const view = viewOf(page, 1)
    await expect(view.locator('#hello')).toHaveText('Hello from app')
    await expect(view.locator('#log')).toContainText('tool-result={"opened":"srv1::open_1"}')
    const init = JSON.parse(await view.locator('#caps').textContent() || '{}')
    // 整页的应用能把话发进当前对话、能报状态；显示方式只有 fullscreen，尺寸是定死的
    expect(Object.keys(init.hostCapabilities)).toEqual(expect.arrayContaining(['message', 'updateModelContext', 'openLinks', 'serverTools']))
    expect(init.hostContext.displayMode).toBe('fullscreen')
    expect(init.hostContext.availableDisplayModes).toEqual(['fullscreen'])
    expect(init.hostContext.containerDimensions.height).toBeGreaterThan(400)
    expect(init.hostContext.containerDimensions.width).toBeGreaterThan(600)
    // 76 个标准样式变量都有值，而且是算好的最终值（另一份文档里解不开 var()）
    const vars = init.hostContext.styles.variables
    expect(Object.keys(vars)).toHaveLength(76)
    for (const [name, value] of Object.entries(vars)) expect(String(value), name).not.toMatch(/^$|var\(/)
    // 和这个 App 自己的正文字号是同一个值（跟着界面字号缩放走）
    const hostBase = await page.evaluate(() => {
      const probe = document.body.appendChild(Object.assign(document.createElement('span'), { className: 'text-sw-base' }))
      const size = getComputedStyle(probe).fontSize
      probe.remove()
      return size
    })
    expect(vars['--font-text-md-size']).toBe(hostBase)
    expect(await calls(page, 'openMcpApp')).toEqual([['srv1::open_1', 'b-srv1', false]])
    expect(await calls(page, 'noteMcpAppVisited')).toEqual([['srv1::open_1']])

    await page.getByTestId('app-page-pin').click()
    await expect(page.getByTestId('sidebar-apps')).toHaveCount(0)
  })

  test('服务慢也先把界面摆出来：入口工具还在跑，界面已经在了，结果后到', async ({ page }) => {
    await boot(page, [app(1, 3)], 1500)
    await sidebarApp(page, 'srv1::open_1').click()
    const view = viewOf(page, 1)
    await expect(view.locator('#log')).toContainText('tool-input={}', { timeout: 1000 })
    await expect(view.locator('#log')).not.toContainText('tool-result')
    await expect(view.locator('#log')).toContainText('tool-result={"opened":"srv1::open_1"}')
  })

  test('切走再回来还是刚才那样：不重新加载、不重新调入口工具', async ({ page }) => {
    await boot(page, [app(1, 3)])
    await sidebarApp(page, 'srv1::open_1').click()
    const view = viewOf(page, 1)
    await view.locator('#draft').fill('填了一半的表单')
    await page.evaluate(() => (window as any).__appStore.getState().setActiveView('chat'))
    await expect(page.getByTestId('app-page')).toBeHidden()
    await sidebarApp(page, 'srv1::open_1').click()
    await expect(view.locator('#draft')).toHaveValue('填了一半的表单')
    expect(await calls(page, 'openMcpApp')).toHaveLength(1)
    // 走进去两次，「最常用」记两次
    expect(await calls(page, 'noteMcpAppVisited')).toHaveLength(2)
  })

  test('只留最近用的 3 个；多出来的那个关掉前先打招呼，界面答复了才关', async ({ page }) => {
    await boot(page, [app(1, 1), app(2, 1), app(3, 1), app(4, 1)])
    for (const n of [1, 2, 3]) {
      await sidebarApp(page, `srv${n}::open_${n}`).click()
      await expect(viewOf(page, n).locator('#log')).toContainText('tool-result')
    }
    await expect(page.getByTestId('app-page')).toHaveCount(3)
    await sidebarApp(page, 'srv4::open_4').click()
    await expect(page.getByTestId('app-page')).toHaveCount(3)
    await expect(page.locator('[data-testid="app-page"][data-app-id="srv1::open_1"]')).toHaveCount(0)
    expect((await calls(page, 'callMcpFromApp')).map(c => c.slice(0, 3))).toEqual([['srv1', 'b-srv1', 'saved_before_close']])
  })

  test('界面里的按钮替用户发一句：进当前对话并切过去；声明另开一条的就新建', async ({ page }) => {
    await boot(page, [app(1, 3)])
    await sidebarApp(page, 'srv1::open_1').click()
    const view = viewOf(page, 1)
    await expect(view.locator('#log')).toContainText('tool-result')
    await view.locator('#msg').click()
    await expect(page.getByText('把这张表的结论讲给我听')).toBeVisible()
    expect((await sentTexts(page)).some(t => t.includes('把这张表的结论讲给我听'))).toBe(true)
    expect(await page.evaluate(() => (window as any).__appStore.getState().activeView)).toBe('chat')
  })

  test('应用报的状态进当前这条对话；刚离开应用就换对话，新的那条也拿到', async ({ page }) => {
    await boot(page, [app(1, 3)])
    const first = await page.evaluate(() => (window as any).__chatStore.getState().activeConversationId)
    await sidebarApp(page, 'srv1::open_1').click()
    const view = viewOf(page, 1)
    await expect(view.locator('#log')).toContainText('tool-result')
    await view.locator('#ctx').click()
    await expect(view.locator('#log')).toContainText('ctx={}')
    expect(await calls(page, 'updateMcpAppModelContext')).toEqual([['srv1', 'b-srv1', 'open_1', first, [{ type: 'text', text: '选中了第 3 行' }], undefined]])
    await page.evaluate(() => {
      (window as any).__appStore.getState().setActiveView('chat')
      ;(window as any).__chatStore.setState({ activeConversationId: 'conv-next' })
    })
    await expect.poll(async () => (await calls(page, 'updateMcpAppModelContext')).map(c => c[3])).toEqual([first, 'conv-next'])
  })

  test('应用要删数据时宿主先问（说人话），每次都问；点了继续才执行', async ({ page }) => {
    await boot(page, [app(1, 3)])
    await sidebarApp(page, 'srv1::open_1').click()
    const view = viewOf(page, 1)
    await expect(view.locator('#log')).toContainText('tool-result')
    await view.locator('#write').click()
    const confirm = page.getByTestId('mcp-app-tool-confirm')
    await expect(confirm).toContainText('「应用1」要删除或覆盖数据')
    await expect(confirm).toContainText('清空这张表')
    await expect(confirm).not.toContainText('MCP')
    // 没有「以后都允许」这一档
    await expect(confirm.getByRole('button')).toHaveCount(2)
    await page.getByTestId('mcp-app-tool-allow').click()
    await expect(view.locator('#log')).toContainText('write="ok"')
    // 再来一次：还问；这次取消，工具不执行
    await view.locator('#write').click()
    await expect(confirm).toBeVisible()
    await page.getByTestId('mcp-app-tool-deny').click()
    await expect(view.locator('#log')).toContainText('已取消')
    // 第一次：先不带点头问一遍 → 点了继续后带上再调；第二次：问了被取消，没有第二次调用
    expect((await calls(page, 'callMcpFromApp')).map(c => c[5])).toEqual([undefined, true, undefined])
  })

  test('应用自己的 Pal 要你点头：确认卡由这个 App 画在应用页上，写明是谁的 Pal；点了才回主进程', async ({ page }) => {
    await boot(page, [app(1, 3, { pluginName: 'todo-board' })])
    await sidebarApp(page, 'srv1::open_1').click()
    await expect(viewOf(page, 1).locator('#log')).toContainText('tool-result')
    await page.evaluate(() => (window as any).__palPermission({
      requestId: 'req-1', tool: 'bash', args: { command: 'rm -rf ./tmp-build' }, risk: 'needs_confirmation',
      reason: '删除整个文件夹', conversationId: 'conv-app', executionId: 'exec-1', plugin: 'todo-board'
    }))
    const card = page.locator('[data-testid="app-page"] [data-testid="app-pal-needs"]')
    await expect(card).toContainText('「应用1」的 Pal')
    await expect(card).toContainText('rm -rf ./tmp-build')
    // 卡在应用界面外面：界面里（iframe）找不到它
    await expect(viewOf(page, 1).getByText('rm -rf ./tmp-build')).toHaveCount(0)
    expect(await calls(page, 'respondPermissionInline')).toEqual([])
    await card.getByTestId('needs-you-allow').click()
    expect(await calls(page, 'respondPermissionInline')).toEqual([['req-1', true, undefined, 'exec-1', 'conv-app']])
    await expect(card).toHaveCount(0)

    // 人在对话页时也看得到（不然 Pal 在那头干等）；拒绝同样回主进程
    await page.evaluate(() => {
      (window as any).__appStore.getState().setActiveView('chat')
      ;(window as any).__palPermission({
        requestId: 'req-2', tool: 'bash', args: { command: 'ls' }, risk: 'needs_confirmation',
        reason: '执行命令', conversationId: 'conv-app', executionId: 'exec-2', plugin: 'todo-board'
      })
    })
    const inChat = page.locator('[data-testid="app-pal-needs"]:visible')
    await expect(inChat).toContainText('「应用1」的 Pal')
    await inChat.getByTestId('needs-you-deny').click()
    expect((await calls(page, 'respondPermissionInline'))[1]).toEqual(['req-2', false, undefined, 'exec-2', 'conv-app'])
  })

  test('界面自己说要关：页面收起，回到对话', async ({ page }) => {
    await boot(page, [app(1, 3)])
    await sidebarApp(page, 'srv1::open_1').click()
    const view = viewOf(page, 1)
    await expect(view.locator('#log')).toContainText('tool-result')
    await view.locator('#bye').click()
    await expect(page.getByTestId('app-page')).toHaveCount(0)
    expect(await page.evaluate(() => (window as any).__appStore.getState().activeView)).toBe('chat')
  })

  test('打开要先执行一步需确认的操作：先问，点了继续才开', async ({ page }) => {
    await boot(page, [{ ...app(9, 1), id: 'srv9::needs_ok', toolName: 'needs_ok', title: '要确认的' }])
    await sidebarApp(page, 'srv9::needs_ok').click()
    // 只有入口工具自述会删数据才有这一问；说的是人话，不是主进程给的那句原因
    await expect(page.getByText('打开「要确认的」会先删除或覆盖一些数据')).toBeVisible()
    await expect(page.getByText('会改动数据')).toHaveCount(0)
    expect(await calls(page, 'openMcpApp')).toEqual([])
    await page.getByTestId('app-page-confirm').click()
    await expect(page.frameLocator('[data-app-id="srv9::needs_ok"] iframe').locator('#hello')).toBeVisible()
    expect(await calls(page, 'openMcpApp')).toEqual([['srv9::needs_ok', 'b-srv9', true]])
  })

  test('钉住的应用一开窗就在左栏（服务还没连上也在）；连上后等着的那一页自己打开', async ({ page }) => {
    await boot(page, [app(1, 3, { status: 'connecting', serverBinding: '' }), app(2, 1, { status: 'offline', serverBinding: '', problem: 'spawn ENOENT' })])
    await expect(page.getByTestId('sidebar-apps').getByTestId('sidebar-app-title')).toHaveText(['应用1', '应用2'])
    await sidebarApp(page, 'srv1::open_1').click()
    await expect(page.getByTestId('app-page-waiting')).toBeVisible()
    await page.evaluate(() => {
      const w = window as any
      w.__apps = w.__apps.map((a: any) => a.id === 'srv1::open_1' ? { ...a, status: 'ready', serverBinding: 'b-srv1' } : a)
      w.__serversUpdated?.([])
    })
    await expect(viewOf(page, 1).locator('#hello')).toBeVisible()

    // 连不上的：说清楚是服务没连上，带上原因，能去「工具」里处理
    await sidebarApp(page, 'srv2::open_2').click()
    const offline = page.locator('[data-testid="app-page"][data-app-id="srv2::open_2"]')
    await expect(offline.getByText('这个应用的服务没连上')).toBeVisible()
    await offline.getByTestId('app-page-pin').click()
    await expect(sidebarApp(page, 'srv2::open_2')).toHaveCount(0)
  })
})

test.describe('插件页按类型筛选', () => {
  test('「全部」是一份两栏清单：你添加的在上，随 App 自带的按类型摆在下面（不用点开）', async ({ page }) => {
    await boot(page, [app(1, 3)])
    await page.getByRole('button', { name: '插件' }).first().click()
    await expect(page.getByRole('tab', { name: '全部', exact: true })).toHaveAttribute('aria-selected', 'true')
    const list = page.getByTestId('hub-items')
    // 装进来的一包东西按「给了你什么」叫：这一包有工具和技能，没有「插件包」这个说法
    await expect(list.locator('[data-kind="bundle"]')).toContainText('notes-pack')
    await expect(list.locator('[data-kind="bundle"]').getByTestId('hub-row-kind')).toHaveText(['工具', '技能'])
    await expect(list.locator('[data-kind="bundle"]')).toContainText('1 个工具 · 2 个技能')
    await expect(list).not.toContainText('插件包')
    await expect(list).not.toContainText('MCP server')
    // 你添加的那一组里只有自己的东西（一包插件 + 应用 + 工具 + 技能）；自带的直接摆在下面各自那一组，不用点开
    const mine = list.locator('[data-section="mine"]')
    await expect(mine.locator('[data-kind="app"]')).toContainText('srv1')
    await expect(mine.locator('[data-kind="tool"]')).toContainText('weather')
    await expect(mine.locator('[data-kind="skill"]')).toContainText('my-skill')
    await expect(mine.getByTestId('hub-row')).toHaveCount(4)
    await expect(mine.getByText('pdf', { exact: true })).toHaveCount(0)
    await expect(list.locator('[data-section="builtin:skill"]').getByText('pdf', { exact: true })).toBeVisible()
    await expect(list.locator('[data-section="builtin:tool"]').getByText('deepwiki')).toBeVisible()
    await expect(page.getByTestId('hub-builtin-toggle')).toHaveCount(0)

    // 搜索：只留命中的，两组一起筛
    await page.getByTestId('hub-search').fill('pdf')
    await expect(list.getByTestId('hub-row')).toHaveCount(1)
    await expect(list.locator('[data-section="mine"]')).toHaveCount(0)
    await page.getByTestId('hub-search').fill('没有这个东西')
    await expect(list.getByText('没有找到匹配的')).toBeVisible()
    await page.getByTestId('hub-search').fill('')

    // 安装平时收成一个按钮，点了才展开
    await expect(page.getByTestId('hub-install')).toHaveCount(0)
    await page.getByTestId('hub-install-toggle').click()
    await expect(page.getByTestId('hub-install')).toBeVisible()
  })

  test('装进来的这一包就是一个应用时：这一行叫应用的名字、标「应用」，说它自带什么', async ({ page }) => {
    await boot(page, [app(1, 3, { title: '待办看板', serverName: 'todo-board:board', pluginName: 'todo-board' })])
    await page.evaluate(() => {
      (window as any).api.listPlugins = async () => [{
        name: 'todo-board', dir: '/p/todo-board', version: '1.0.0', enabled: true,
        skillNames: [], mcpServerNames: ['board'], hookNames: [], agentNames: ['planner'], warnings: []
      }]
    })
    await page.getByRole('button', { name: '插件' }).first().click()
    const row = page.getByTestId('hub-items').locator('[data-kind="bundle"]')
    await expect(row.getByTestId('hub-row-name')).toHaveText('待办看板')
    await expect(row.getByTestId('hub-row-kind')).toHaveText(['应用'])
    // 包名和版本收在名字的悬停提示里
    await expect(row.getByTestId('hub-row-name')).toHaveAttribute('title', 'todo-board · 1.0.0')
    await expect(row).toContainText('自带 1 个 Pal')
    await expect(row).not.toContainText('MCP')
    await expect(row).not.toContainText('插件包')
  })

  test('「应用」里能直接打开的有打开和钉住，没声明入口的单列', async ({ page }) => {
    await boot(page, [app(1, 3, { pinned: false }), app(10, 0, { entry: false, pinned: false, title: '对话里才有' })])
    await page.getByRole('button', { name: '插件' }).first().click()
    await page.getByRole('tab', { name: '应用', exact: true }).click()
    await expect(page.getByText('只能在对话里用')).toBeVisible()
    await page.getByTestId('apps-pin').click()
    await expect(page.getByTestId('sidebar-apps').getByTestId('sidebar-app-title')).toHaveText(['应用1'])
    await page.getByTestId('apps-open').click()
    await expect(page.getByTestId('app-page-title')).toHaveText('应用1')
  })
})

test.describe('Pal 做的应用出现在成果卡上', () => {
  const DIR = '/work/ledger'
  // 这一轮 Pal 写了应用包里的两个文件，另外写了一份说明
  const turn = (now: number) => [
    { id: 'u1', role: 'user', content: '帮我做一个记账的应用', timestamp: now - 9000 },
    { id: 't1', role: 'tool', toolName: 'write', toolArgs: JSON.stringify({ path: `${DIR}/server.mjs` }), content: 'ok', timestamp: now - 8000 },
    { id: 't2', role: 'tool', toolName: 'edit', toolArgs: JSON.stringify({ path: `${DIR}/ui.html` }), content: 'ok', timestamp: now - 7000 },
    { id: 't3', role: 'tool', toolName: 'write', toolArgs: JSON.stringify({ path: '/work/怎么用.md' }), content: 'ok', timestamp: now - 6000 },
    { id: 'a1', role: 'assistant', content: '做好了，点下面的「安装」。', timestamp: now - 5000 }
  ]
  const BUILT_API = (pkg: Record<string, unknown>, installResult: Record<string, unknown>) => `
window.__pkg = ${JSON.stringify(pkg)};
Object.assign(window.api, {
  inspectBuiltApps: async (paths) => { window.__mockCalls.push({ method: 'inspectBuiltApps', args: [paths] }); return paths.some(p => p.startsWith('${DIR}/')) ? [window.__pkg] : []; },
  installBuiltApp: async (dir) => {
    window.__mockCalls.push({ method: 'installBuiltApp', args: [dir] });
    var result = ${JSON.stringify(installResult)};
    if (result.ok && !result.problem) {
      window.__pkg = Object.assign({}, window.__pkg, { state: 'installed' });
      window.__apps = [${JSON.stringify(app(1, 0, { id: 'ledger:app::open', serverName: 'ledger:app', toolName: 'open', title: '记账本', pluginName: 'ledger' }))}];
    }
    return result;
  }
});`
  const bootBuilt = async (page: Page, pkg: Record<string, unknown>, installResult: Record<string, unknown>, apps: unknown[] = []): Promise<void> => {
    await page.setViewportSize({ width: 1100, height: 760 })
    await page.addInitScript({ content: CHAT_MOCK_API })
    await page.addInitScript({ content: NAV_API(apps) })
    await page.addInitScript({ content: BUILT_API(pkg, installResult) })
    await page.goto('/')
    await page.waitForSelector('#root > *', { state: 'attached' })
    await bootstrapChat(page, { role: 'general', messages: turn(Date.now()) as any })
  }
  const row = (page: Page) => page.getByTestId('turn-output-app')

  test('没装：一行「应用」，零件不各自算成果；点「安装」装上、进左栏、打开', async ({ page }) => {
    await bootBuilt(page, { dir: DIR, name: 'ledger', label: '记账本：记每天的收支', state: 'new' }, { ok: true, name: 'ledger', appIds: ['ledger:app::open'] })
    await expect(row(page)).toHaveCount(1)
    await expect(row(page)).toContainText('记账本：记每天的收支')
    await expect(row(page)).toContainText('应用 · 还没装')
    await expect(row(page).getByTestId('turn-output-action')).toHaveText('安装')
    // 应用里的 ui.html 不是一个「网页」成果；包外面那份说明照常算
    await expect(page.locator('[data-testid="turn-output-deliverable"][data-kind="web"]')).toHaveCount(0)
    await expect(page.getByTestId('turn-output-deliverable')).toContainText(['怎么用.md'])

    await row(page).getByRole('button').first().click()
    expect(await calls(page, 'installBuiltApp')).toEqual([[DIR]])
    await expect(page.getByTestId('app-page-title')).toHaveText('记账本')
    await expect(sidebarApp(page, 'ledger:app::open')).toBeVisible()
    // 回到对话：这一行成了「打开」，名字换成应用自己的
    await page.evaluate(() => (window as any).__appStore.getState().setActiveView('chat'))
    await expect(row(page).getByTestId('turn-output-action')).toHaveText('打开')
    await expect(row(page)).toContainText('记账本')
    await expect(row(page)).toContainText('已装好')
  })

  test('Pal 改过：按钮是「更新」', async ({ page }) => {
    await bootBuilt(page, { dir: DIR, name: 'ledger', label: '记账本', state: 'changed' }, { ok: true, name: 'ledger', appIds: ['ledger:app::open'] },
      [app(1, 0, { id: 'ledger:app::open', serverName: 'ledger:app', toolName: 'open', title: '记账本', pluginName: 'ledger' })])
    await expect(row(page).getByTestId('turn-output-action')).toHaveText('更新')
    await expect(row(page)).toContainText('Pal 改过了')
  })

  test('装不了：说原因，没有按钮；装上了但后端没起来：原因摆出来，留着「再装一次」', async ({ page }) => {
    await bootBuilt(page, { dir: DIR, name: 'ledger', label: '记账本', state: 'new', problem: '已经装着一个叫 ledger 的插件，这个应用要换个名字' }, { ok: false, error: 'x' })
    await expect(row(page).getByTestId('turn-output-problem')).toHaveText('已经装着一个叫 ledger 的插件，这个应用要换个名字')
    await expect(row(page).getByTestId('turn-output-action')).toHaveCount(0)
  })

  test('装上了但后端没起来：把它报的错摆出来', async ({ page }) => {
    await bootBuilt(page, { dir: DIR, name: 'ledger', label: '记账本', state: 'new' }, { ok: true, name: 'ledger', appIds: [], problem: '装上了，但它的后端没起来：SyntaxError: Unexpected token' })
    await row(page).getByRole('button').first().click()
    await expect(row(page).getByTestId('turn-output-problem')).toContainText('SyntaxError')
    await expect(page.getByTestId('app-page')).toHaveCount(0)
  })
})
