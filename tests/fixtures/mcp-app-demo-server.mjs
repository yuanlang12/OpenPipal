/**
 * 验收用的示例应用「待办看板」：一个按规范写的带界面的 MCP server（stdio）。
 * 真机验收（scripts/diagnostics/ux-audit/run.mjs apps）拿它走完整条链路；也可以当「怎么写一个应用」的最小样板看。
 *
 * 它用到的规范点：
 * - open_board 声明了导航入口（`_meta["openai/ui"].entrypoints: [{type:"global"}]`），能钉到左栏、不经 AI 直接打开；参数全可选
 * - board_add / board_toggle 只给界面调（visibility: ["app"]），模型看不到；board_clear_done 会删数据，自己标了 destructiveHint
 * - board_plan 把活交给这个应用自己的 Pal（装成插件、旁边有 agents/<名字>.md 时才有），Pal 的话用进度通知一段段送回界面
 * - 图标在 serverInfo.icons 里（内嵌图片）
 * - 界面不带任何 SDK，裸 postMessage JSON-RPC：握手 → 用宿主给的样式变量上色 → 收 tool-input / tool-result →
 *   反向调工具 → 报状态给 AI（ui/update-model-context）→ 替用户发一句（ui/message）→ 开链接 → 收尾（ui/resource-teardown）
 *
 * DEMO_OPEN_DELAY_MS：入口工具故意慢多少毫秒（看「界面先出来、数据后到」）。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const UI_URI = 'ui://todo-board/board'
const OPEN_DELAY_MS = Number(process.env.DEMO_OPEN_DELAY_MS || 0)

// 应用自己的 Pal：装成插件（旁边放 agents/<名字>.md）并且跑在 OpenPipal 里时，宿主会把薄壳的地址交过来。
// 没有就是 null——这个 server 照样能当普通的带界面的 MCP server 用，只是「让 Pal 排」那个按钮说一句用不了
const palClient = process.env.OPENPIPAL_PAL_CLIENT ? await import(process.env.OPENPIPAL_PAL_CLIENT).catch(() => null) : null
let palSession = null

// 照图标规范画的（和「做应用」样板的 appIcon({ hue: 'sage', glyph: 'check' }) 是同一张）
const ICON_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" data-op-icon=\"1\"><style>.b{stroke:#2B2B27}.a{stroke:#6F864F}.l{fill:#6F864F}@media (prefers-color-scheme:dark){.b{stroke:#E6EAED}.a{stroke:#A8BB87}.l{fill:#A8BB87}}</style><g fill=\"none\" stroke-width=\"1.5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><g class=\"b\"><circle cx=\"12\" cy=\"12\" r=\"8.5\"/></g><g class=\"a\"><path d=\"M8.2 12.3l2.7 2.7 5-5.3\"/></g></g></svg>"
const ICON = `data:image/svg+xml;base64,${Buffer.from(ICON_SVG).toString('base64')}`

let nextId = 4
const tasks = [
  { id: 1, text: '整理第三季度的数据', done: true },
  { id: 2, text: '写周报', done: false },
  { id: 3, text: '约下周的评审', done: false }
]
const snapshot = () => ({ tasks: tasks.map(t => ({ ...t })) })
const reply = () => ({
  content: [{ type: 'text', text: `共 ${tasks.length} 项，${tasks.filter(t => !t.done).length} 项没做完` }],
  structuredContent: snapshot()
})

const VIEW = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>待办看板</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px 32px; font-family: var(--font-sans, system-ui, sans-serif); font-size: var(--font-text-md-size, 14px);
    line-height: var(--font-text-md-line-height, 1.5); color: var(--color-text-primary, #1b2429); background: var(--color-background-primary, #fff); }
  main { max-width: 640px; margin: 0 auto; }
  h1 { margin: 0 0 4px; font-size: var(--font-heading-lg-size, 20px); font-weight: var(--font-weight-semibold, 600); }
  .sub { margin-bottom: 16px; color: var(--color-text-secondary, #5b6670); font-size: var(--font-text-sm-size, 12px); }
  .row { display: flex; gap: 8px; margin-bottom: 16px; }
  input[type=text], button { height: 32px; padding: 0 12px; border: 1px solid var(--color-border-primary, #c9ced2);
    border-radius: var(--border-radius-md, 8px); color: inherit; font: inherit; }
  input[type=text] { flex: 1; min-width: 0; background: var(--color-background-secondary, #f6f7f8); }
  input[type=text]:focus { outline: 2px solid var(--color-ring-primary, #1b2429); outline-offset: 1px; }
  button { background: var(--color-background-secondary, #f6f7f8); cursor: pointer; white-space: nowrap; }
  button.primary { background: var(--color-background-inverse, #1b2429); color: var(--color-text-inverse, #fff); border-color: transparent; }
  ul { list-style: none; margin: 0; padding: 0; border: 1px solid var(--color-border-secondary, #e3e6e8); border-radius: var(--border-radius-lg, 12px); overflow: hidden; }
  li { display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 0 12px; border-top: 1px solid var(--color-border-tertiary, #eef0f1); }
  li:first-child { border-top: 0; }
  li.done span { color: var(--color-text-tertiary, #8a949c); text-decoration: line-through; }
  li.ghost::after { content: ''; height: 10px; width: 40%; border-radius: var(--border-radius-xs, 4px); background: var(--color-background-tertiary, #eceef0); }
  .plan { margin-top: 16px; padding: 12px; white-space: pre-wrap; border: 1px solid var(--color-border-secondary, #e3e6e8);
    border-radius: var(--border-radius-lg, 12px); background: var(--color-background-secondary, #f6f7f8); }
  .foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 16px; color: var(--color-text-tertiary, #8a949c); font-size: var(--font-text-sm-size, 12px); }
</style></head><body><main>
<h1>待办看板</h1><div class="sub" id="sub">正在读取…</div>
<div class="row"><input id="text" type="text" placeholder="加一件要做的事" /><button id="add" class="primary">添加</button></div>
<ul id="list"><li class="ghost"></li><li class="ghost"></li><li class="ghost"></li></ul>
<div class="foot"><button id="plan">让 Pal 排个先后</button><button id="stop" hidden>停下</button><button id="ask">让 AI 帮我排个先后</button><button id="clear">清掉做完的</button><button id="docs">打开说明</button><span id="note"></span></div>
<div id="plan-out" class="plan" hidden></div>
</main><script>
var seq = 0, pending = {}, bootId = Math.random().toString(36).slice(2);
window.__bootId = bootId;
function send(msg) { parent.postMessage(Object.assign({ jsonrpc: '2.0' }, msg), '*'); }
function request(method, params) { return new Promise(function (resolve) { var id = ++seq; pending[id] = resolve; send({ id: id, method: method, params: params }); }); }
function paint(context) {
  var vars = context && context.styles && context.styles.variables;
  if (vars) Object.keys(vars).forEach(function (name) { if (vars[name]) document.documentElement.style.setProperty(name, vars[name]); });
  if (context && context.theme) document.documentElement.dataset.theme = context.theme;
}
function render(tasks) {
  var list = document.getElementById('list');
  list.innerHTML = '';
  tasks.forEach(function (task) {
    var li = document.createElement('li');
    if (task.done) li.className = 'done';
    var box = document.createElement('input'); box.type = 'checkbox'; box.checked = task.done;
    box.onchange = function () { call('board_toggle', { id: task.id }); };
    var label = document.createElement('span'); label.textContent = task.text;
    li.appendChild(box); li.appendChild(label); list.appendChild(li);
  });
  var open = tasks.filter(function (t) { return !t.done; });
  document.getElementById('sub').textContent = '共 ' + tasks.length + ' 项，' + open.length + ' 项没做完';
  // 让 AI 知道看板现在什么样：用户接着去对话里问「先做哪件」时它答得上
  request('ui/update-model-context', { content: [{ type: 'text', text: '待办看板里没做完的：' + (open.map(function (t) { return t.text; }).join('、') || '（都做完了）') }] });
}
async function call(name, args) {
  var res = await request('tools/call', { name: name, arguments: args });
  if (res.result && res.result.structuredContent) render(res.result.structuredContent.tasks);
  else document.getElementById('note').textContent = (res.error && res.error.message) || '没改成';
}
addEventListener('message', function (event) {
  var m = event.data;
  if (!m || typeof m !== 'object') return;
  if (m.id !== undefined && !m.method) { if (pending[m.id]) { pending[m.id](m); delete pending[m.id]; } return; }
  if (m.method === 'ui/notifications/tool-result' && m.params && m.params.structuredContent) render(m.params.structuredContent.tasks);
  else if (m.method === 'notifications/progress' && planning && m.params.progressToken === planning.token) {
    // Pal 说的话一段段到：我们在调用时带了进度令牌，宿主就把 server 报的进度转过来
    document.getElementById('plan-out').textContent += m.params.message || '';
  }
  else if (m.method === 'ui/notifications/host-context-changed') paint(m.params);
  else if (m.method === 'ui/resource-teardown') send({ id: m.id, result: {} });
});
document.getElementById('add').onclick = function () {
  var input = document.getElementById('text');
  var text = input.value.trim();
  if (!text) return;
  input.value = '';
  call('board_add', { text: text });
};
document.getElementById('text').onkeydown = function (e) { if (e.key === 'Enter') document.getElementById('add').click(); };
document.getElementById('ask').onclick = function () { request('ui/message', { role: 'user', content: [{ type: 'text', text: '看板里没做完的这几件，帮我排个先后' }] }); };
document.getElementById('clear').onclick = function () { call('board_clear_done', {}); };
var planning = null;
document.getElementById('plan').onclick = async function () {
  if (planning) return;
  var out = document.getElementById('plan-out'), stop = document.getElementById('stop');
  out.hidden = false; out.textContent = ''; stop.hidden = false;
  var id = ++seq;
  planning = { id: id, token: 'plan-' + id };
  var done = new Promise(function (resolve) { pending[id] = resolve; });
  send({ id: id, method: 'tools/call', params: { name: 'board_plan', arguments: {}, _meta: { progressToken: planning.token } } });
  var res = await done;
  planning = null; stop.hidden = true;
  if (res.result && res.result.content && res.result.content[0]) out.textContent = res.result.content[0].text || out.textContent;
  else if (res.error) out.textContent += ' （没做完：' + res.error.message + '）';
  if (res.result && res.result.structuredContent) out.dataset.stats = JSON.stringify(res.result.structuredContent.stats || {});
  out.dataset.done = 'true';
};
document.getElementById('stop').onclick = function () {
  if (!planning) return;
  // 取消这次调用：宿主把 server 那头掐掉，按协议不再回这个请求，所以这里自己收尾
  send({ method: 'notifications/cancelled', params: { requestId: planning.id, reason: '用户点了停下' } });
  if (pending[planning.id]) { pending[planning.id]({ error: { message: '已停下' } }); delete pending[planning.id]; }
};
document.getElementById('docs').onclick = function () { request('ui/open-link', { url: 'https://modelcontextprotocol.io/extensions/apps/overview' }); };
(async function () {
  var init = await request('ui/initialize', { appInfo: { name: 'todo-board', version: '1.0.0' }, appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] }, protocolVersion: '2026-01-26' });
  if (init.result) paint(init.result.hostContext);
  send({ method: 'ui/notifications/initialized' });
  // 内容多高告诉宿主：在对话里时卡片跟着内容长，不留空白也不裁掉
  new ResizeObserver(function () {
    send({ method: 'ui/notifications/size-changed', params: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight } });
  }).observe(document.documentElement);
})();
</script></body></html>`

const server = new McpServer({ name: 'todo-board', version: '1.0.0', icons: [{ src: ICON, mimeType: 'image/svg+xml' }] })

server.registerResource('board', UI_URI, { mimeType: 'text/html;profile=mcp-app' }, async () => ({
  contents: [{ uri: UI_URI, mimeType: 'text/html;profile=mcp-app', text: VIEW, _meta: { ui: { prefersBorder: false } } }]
}))

server.registerTool('open_board', {
  title: '待办看板',
  description: '打开待办看板，看要做的事、勾掉做完的',
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri: UI_URI }, 'openai/ui': { entrypoints: [{ type: 'global' }] } }
}, async () => {
  if (OPEN_DELAY_MS > 0) await new Promise(resolve => setTimeout(resolve, OPEN_DELAY_MS))
  return reply()
})

server.registerTool('board_add', {
  description: '往看板里加一项（只给界面调）',
  inputSchema: { text: z.string().min(1).max(200) },
  annotations: { readOnlyHint: false, destructiveHint: false },
  _meta: { ui: { resourceUri: UI_URI, visibility: ['app'] } }
}, async ({ text }) => {
  tasks.push({ id: nextId++, text, done: false })
  return reply()
})

server.registerTool('board_toggle', {
  description: '勾掉 / 取消勾掉一项（只给界面调）',
  inputSchema: { id: z.number() },
  annotations: { readOnlyHint: false, destructiveHint: false },
  _meta: { ui: { resourceUri: UI_URI, visibility: ['app'] } }
}, async ({ id }) => {
  const task = tasks.find(t => t.id === id)
  if (task) task.done = !task.done
  return reply()
})

// 会删数据的工具要自己说明（destructiveHint）：宿主据此在执行前问用户一句。加一项、勾一项不用问——
// 那是用户自己在这个应用里点的，改的也是这个应用自己的数据
server.registerTool('board_clear_done', {
  description: '把做完的都清掉（只给界面调）',
  annotations: { readOnlyHint: false, destructiveHint: true },
  _meta: { ui: { resourceUri: UI_URI, visibility: ['app'] } }
}, async () => {
  for (let i = tasks.length - 1; i >= 0; i -= 1) if (tasks[i].done) tasks.splice(i, 1)
  return reply()
})

// 界面上的「让 Pal 排个先后」：把没做完的事交给这个应用自己的 Pal，它说的话用进度通知一段段送回界面。
// 自己不改数据，所以标成只读——点它不用确认；Pal 自己要做需要点头的事时，由 OpenPipal 在应用页上问用户
server.registerTool('board_plan', {
  description: '让看板的 Pal 把没做完的事排个先后（只给界面调）',
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri: UI_URI, visibility: ['app'] } }
// 没有参数的工具，SDK 只给回调一个参数（就是 extra）；有参数时才是 (args, extra)
}, async (extra) => {
  if (!palClient?.palAvailable()) {
    return { content: [{ type: 'text', text: '这个应用现在用不了 Pal（要装成带 agents/ 的插件，并在 OpenPipal 里运行）。' }], isError: true }
  }
  const open = tasks.filter(t => !t.done).map(t => t.text)
  palSession ||= await palClient.connectPal()
  const token = extra?._meta?.progressToken
  let sent = 0
  // 验收用的计数：Pal 的话分几段到的、第一段和最后一段各在第几毫秒（看是不是真的一段段到）
  const startedAt = Date.now()
  const stats = { chunks: 0, firstMs: null, lastMs: null }
  const { text } = await palSession.prompt(`把这几件没做完的事排个先后，每件一行，各说一句理由：\n- ${open.join('\n- ')}`, {
    signal: extra?.signal,
    onText: chunk => {
      stats.chunks += 1
      stats.lastMs = Date.now() - startedAt
      stats.firstMs ??= stats.lastMs
      if (token !== undefined) void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++sent, message: chunk } })
    }
  })
  return { content: [{ type: 'text', text }], structuredContent: { plan: text, stats: { ...stats, askedForProgress: token !== undefined } } }
})

await server.connect(new StdioServerTransport())
