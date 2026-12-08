import { test, expect, type Page } from '@playwright/test'
import { CHAT_MOCK_API, CHAT_MOCK_CONVERSATION, emitMain, sentTexts } from './chat-mock'
import { bootstrapChat } from './helpers'

/**
 * 对话里的 MCP 应用：宿主按 ext-apps 2026-01-26 规范回应界面的每种请求。
 * 界面是自己写的最小页面（裸 postMessage JSON-RPC，不带官方 SDK），每个按钮发一种请求、把回复写进 #log；
 * 主进程那头是假的，只记下被调了什么。
 */

const EXTRA_API = `
Object.assign(window.api, {
  // 假的主进程：stream_words 这个工具会先报三次进度再给结果；slow_job 一直不回，直到被取消
  onMcpAppCallProgress: (cb) => { window.__progressCb = cb; return () => {}; },
  cancelMcpAppCall: (callId) => { window.__mockCalls.push({ method: 'cancelMcpAppCall', args: [callId] }); },
  callMcpFromApp: async (...args) => {
    window.__mockCalls.push({ method: 'callMcpFromApp', args });
    if (args[2] === 'stream_words') {
      for (const word of ['先做', '周报，', '再约评审']) {
        await new Promise(r => setTimeout(r, 120));
        window.__progressCb(args[6], { progress: 1, message: word });
      }
      return { ok: true, content: [{ type: 'text', text: '先做周报，再约评审' }] };
    }
    if (args[2] === 'slow_job') { await new Promise(r => setTimeout(r, 4000)); return { ok: true, content: [{ type: 'text', text: 'too late' }] }; }
    return { ok: true, content: [{ type: 'text', text: 'pong' }], structuredContent: { n: 1 } };
  },
  listMcpToolsFromApp: async (...args) => { window.__mockCalls.push({ method: 'listMcpToolsFromApp', args }); return { ok: true, tools: [{ name: 'refresh', description: '', inputSchema: { type: 'object' } }] } },
  readMcpResourceFromApp: async (...args) => { window.__mockCalls.push({ method: 'readMcpResourceFromApp', args }); return { ok: true, contents: [{ uri: args[2], text: 'resource-body' }] } },
  openMcpAppLink: async (...args) => { window.__mockCalls.push({ method: 'openMcpAppLink', args }); return {} },
  updateMcpAppModelContext: async (...args) => { window.__mockCalls.push({ method: 'updateMcpAppModelContext', args }); return {} },
  downloadMcpAppFile: async (...args) => { window.__mockCalls.push({ method: 'downloadMcpAppFile', args }); return {} },
});
`

const VIEW_HTML = `<!doctype html><html><head><title>fixture view</title></head><body>
<pre id="caps"></pre><pre id="log"></pre><pre id="csp"></pre>
<button id="link">link</button><button id="msg">msg</button><button id="ctx">ctx</button>
<button id="call">call</button><button id="list">list</button><button id="read">read</button>
<button id="stream">stream</button><button id="slow">slow</button><button id="cancel">cancel</button><pre id="words"></pre>
<script>
var seq = 0, pending = {};
function req(method, params) {
  return new Promise(function (resolve) { var id = ++seq; pending[id] = resolve; parent.postMessage({ jsonrpc: '2.0', id: id, method: method, params: params }, '*'); });
}
function log(k, v) { document.getElementById('log').textContent += k + '=' + JSON.stringify(v) + '\\n'; }
addEventListener('message', function (e) {
  var m = e.data;
  if (m && m.id && pending[m.id]) { pending[m.id](m); delete pending[m.id]; }
  else if (m && m.method === 'ui/notifications/tool-result') log('tool-result', m.params.structuredContent);
  else if (m && m.method === 'notifications/progress') document.getElementById('words').textContent += '[' + m.params.progressToken + ':' + m.params.message + ']';
});
document.addEventListener('securitypolicyviolation', function (e) { document.getElementById('csp').textContent += e.violatedDirective + ' '; });
(async function () {
  var init = await req('ui/initialize', { appInfo: { name: 'fixture', version: '1' }, appCapabilities: {}, protocolVersion: '2026-01-26' });
  document.getElementById('caps').textContent = JSON.stringify(init.result);
  parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
  fetch('https://undeclared.example.org/x').catch(function () {});
})();
document.getElementById('link').onclick = async function () { log('link', (await req('ui/open-link', { url: 'https://example.com/docs' })).result); };
document.getElementById('msg').onclick = async function () { log('msg', (await req('ui/message', { role: 'user', content: [{ type: 'text', text: '帮我把第三季度那列也加上' }] })).result); };
document.getElementById('ctx').onclick = async function () { log('ctx', (await req('ui/update-model-context', { content: [{ type: 'text', text: '选中了 Q2' }], structuredContent: { quarter: 2 } })).result); };
document.getElementById('call').onclick = async function () { log('call', (await req('tools/call', { name: 'refresh', arguments: { x: 1 } })).result); };
document.getElementById('stream').onclick = async function () { log('stream', (await req('tools/call', { name: 'stream_words', arguments: {}, _meta: { progressToken: 'tok-1' } })).result.content[0].text); };
var slowId = 0;
document.getElementById('slow').onclick = function () { slowId = ++seq; pending[slowId] = function (m) { log('slow-reply', m.result || m.error); }; parent.postMessage({ jsonrpc: '2.0', id: slowId, method: 'tools/call', params: { name: 'slow_job', arguments: {} } }, '*'); };
document.getElementById('cancel').onclick = function () { parent.postMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: slowId } }, '*'); log('cancelled', slowId); };
document.getElementById('list').onclick = async function () { log('list', (await req('tools/list', {})).result); };
document.getElementById('read').onclick = async function () { log('read', (await req('resources/read', { uri: 'ui://fixture/data' })).result); };
</script></body></html>`

async function openWithApp(page: Page, conversationId = CHAT_MOCK_CONVERSATION): Promise<void> {
  await page.addInitScript({ content: CHAT_MOCK_API })
  await page.addInitScript({ content: EXTRA_API })
  await page.goto('/')
  await page.waitForSelector('#root > *', { state: 'attached' })
  await bootstrapChat(page, {
    role: 'general',
    messages: [{ id: 'u1', role: 'user', content: '做个季度报表', timestamp: Date.now() - 5_000 }]
  })
  await emitMain(page, 'mcp-app-inline', CHAT_MOCK_CONVERSATION, {
    messageId: 'm1',
    payload: {
      html: VIEW_HTML,
      resourceUri: 'ui://fixture/view',
      serverName: 'fixture',
      serverBinding: 'binding-1',
      toolName: 'show_report',
      conversationId,
      args: { quarter: 2 },
      contentBlocks: [{ type: 'text', text: 'ok' }],
      structuredContent: { rows: 3 },
      permissions: [],
      csp: { connectDomains: ['https://api.example.com'] }
    }
  })
}

const calls = (page: Page, method: string): Promise<unknown[][]> =>
  page.evaluate((m) => (window as any).__mockCalls.filter((c: any) => c.method === m).map((c: any) => c.args), method)

test.describe('对话里的 MCP 应用（宿主一侧）', () => {
  test('握手报出宿主能做的事，按声明的白名单拦住没声明的网络请求', async ({ page }) => {
    await openWithApp(page)
    const view = page.frameLocator('iframe[title="mcp-app-show_report"]')
    await expect(view.locator('#caps')).toContainText('"openLinks"')
    const caps = JSON.parse(await view.locator('#caps').textContent() || '{}')
    expect(caps.protocolVersion).toBe('2026-01-26')
    expect(Object.keys(caps.hostCapabilities).sort()).toEqual(
      ['downloadFile', 'logging', 'message', 'openLinks', 'sandbox', 'serverResources', 'serverTools', 'updateModelContext']
    )
    expect(caps.hostCapabilities.sandbox.csp).toEqual({ connectDomains: ['https://api.example.com'] })
    expect(caps.hostContext.platform).toBe('desktop')
    await expect(view.locator('#log')).toContainText('tool-result={"rows":3}')
    await expect(view.locator('#csp')).toContainText('connect-src')
  })

  test('界面的各类请求都转给主进程，带着产生界面的那台 server', async ({ page }) => {
    await openWithApp(page)
    const view = page.frameLocator('iframe[title="mcp-app-show_report"]')
    await expect(view.locator('#caps')).toContainText('openLinks')

    await view.locator('#link').click()
    await expect(view.locator('#log')).toContainText('link={}')
    expect(await calls(page, 'openMcpAppLink')).toEqual([['https://example.com/docs']])

    await view.locator('#ctx').click()
    await expect(view.locator('#log')).toContainText('ctx={}')
    expect(await calls(page, 'updateMcpAppModelContext')).toEqual([[
      'fixture', 'binding-1', 'show_report', CHAT_MOCK_CONVERSATION,
      [{ type: 'text', text: '选中了 Q2' }], { quarter: 2 }
    ]])

    await view.locator('#call').click()
    await expect(view.locator('#log')).toContainText('call={"content":[{"type":"text","text":"pong"}],"structuredContent":{"n":1}}')
    expect((await calls(page, 'callMcpFromApp'))[0].slice(0, 4)).toEqual(['fixture', 'binding-1', 'refresh', { x: 1 }])

    await view.locator('#list').click()
    await expect(view.locator('#log')).toContainText('list={"tools":[{"name":"refresh"')

    await view.locator('#read').click()
    await expect(view.locator('#log')).toContainText('resource-body')
    expect((await calls(page, 'readMcpResourceFromApp'))[0].slice(0, 3)).toEqual(['fixture', 'binding-1', 'ui://fixture/data'])
  })

  test('界面要了进度：server 报一次就转给它一次（应用靠这个一段段出字）；没要的不发', async ({ page }) => {
    await openWithApp(page)
    const view = page.frameLocator('iframe[title="mcp-app-show_report"]')
    await expect(view.locator('#caps')).toContainText('openLinks')
    await view.locator('#stream').click()
    // 进度一条条到，带的是界面自己给的令牌
    await expect(view.locator('#words')).toHaveText('[tok-1:先做][tok-1:周报，][tok-1:再约评审]')
    await expect(view.locator('#log')).toContainText('stream="先做周报，再约评审"')
  })

  test('界面取消它发起的调用：主进程那头被掐掉，之后不再回它', async ({ page }) => {
    await openWithApp(page)
    const view = page.frameLocator('iframe[title="mcp-app-show_report"]')
    await expect(view.locator('#caps')).toContainText('openLinks')
    await view.locator('#slow').click()
    await expect.poll(async () => (await calls(page, 'callMcpFromApp')).filter(c => c[2] === 'slow_job').length).toBe(1)
    await view.locator('#cancel').click()
    const callId = (await calls(page, 'callMcpFromApp')).find(c => c[2] === 'slow_job')![6]
    await expect.poll(() => calls(page, 'cancelMcpAppCall')).toEqual([[callId]])
    // 假主进程 4 秒后还是回了结果：界面不该收到
    await page.waitForTimeout(4500)
    await expect(view.locator('#log')).not.toContainText('slow-reply')
  })

  test('用户点了界面里的按钮，界面替他在当前对话说一句，AI 接着回', async ({ page }) => {
    await openWithApp(page)
    const view = page.frameLocator('iframe[title="mcp-app-show_report"]')
    await expect(view.locator('#caps')).toContainText('openLinks')
    await view.locator('#msg').click()
    await expect(view.locator('#log')).toContainText('msg={}')
    await expect(page.getByText('帮我把第三季度那列也加上')).toBeVisible()
    expect((await sentTexts(page)).some(t => t.includes('帮我把第三季度那列也加上'))).toBe(true)
  })

  test('不是当前对话里的界面，发消息被拒', async ({ page }) => {
    await openWithApp(page, 'some-other-conversation')
    const view = page.frameLocator('iframe[title="mcp-app-show_report"]')
    await expect(view.locator('#caps')).toContainText('openLinks')
    await view.locator('#msg').click()
    await expect(view.locator('#log')).toContainText('msg={"isError":true}')
    expect((await sentTexts(page)).some(t => t.includes('第三季度'))).toBe(false)
  })
})
