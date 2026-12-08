/**
 * 应用的后端：一个标准的 MCP server（stdio）。界面要的数据、能做的操作，都是这里的工具。
 * 用的是官方库（vendor/ 里那份随样板带着，不用联网装）。
 *
 * 照着改的地方：① APP（名字）和 ICON（图标）② 数据怎么存 ③ 工具。界面在 ui.html。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer, StdioServerTransport, registerAppResource, registerAppTool, RESOURCE_MIME_TYPE, z } from './vendor/mcp-server.mjs'
import { appIcon } from './vendor/app-icon.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

// ① 应用是谁。name 和 plugin.json、mcp.json 里的保持一致（小写字母、数字、短横线）
const APP = { name: 'my-app', title: '我的清单', version: '0.1.0' }
// 图标：一个线条图形（没有底），只有最关键的那一两笔带色，所有应用一个样式。hue 是那一笔的色：ink red blue amber slate teal sage plum rose。
// 图形二选一——glyph 用现成的（名字见技能说明），或者自己画：24×24 的格子、四周留 3，只写几何（path / circle / rect / line…），
// 别写颜色、线宽、文字，那些是统一给的。draw 是墨色的主体，accent 是带色的那一笔。
// 例（记账）：{ hue: 'amber', draw: '<circle cx="12" cy="12" r="8.5"/>', accent: '<path d="M12 7v10M9.5 9.5h4a1.5 1.5 0 0 1 0 3h-3a1.5 1.5 0 0 0 0 3h4"/>' }
const ICON = { hue: 'teal', glyph: 'list' }
const VIEW_URI = `ui://${APP.name}/main.html`

// ② 数据：存在宿主给这个应用的数据目录里（应用更新后还在）。能写的只有这个目录。
// 每次调用都从文件读、改完就存——后端随时可能被宿主关掉再起，只放在内存里的东西会丢
const DATA_FILE = join(process.env.APP_DATA_DIR || join(HERE, '.data'), 'data.json')
const DATA_VERSION = 1
function load() {
  let text
  try { text = readFileSync(DATA_FILE, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { version: DATA_VERSION, nextId: 1, items: [] } // 还没存过
    throw error
  }
  const state = JSON.parse(text)
  // 以后改了数据的形状：DATA_VERSION 加一，在这里把旧数据补成新的（if (state.version < 2) { … }）。用户更新应用后旧数据还在
  state.version = DATA_VERSION
  return state
}
function save(state) {
  mkdirSync(dirname(DATA_FILE), { recursive: true })
  // 先写到临时文件、再改名顶替：写到一半断了，原来那份还是完整的
  writeFileSync(`${DATA_FILE}.tmp`, JSON.stringify(state, null, 2))
  renameSync(`${DATA_FILE}.tmp`, DATA_FILE)
}
// 应用自己的 Pal（可选）：包里有 agents/<名字>.md 就有，没有就是 null——有没有全看那个文件在不在，这里不用改。
// 不用自己接模型、不用 key：宿主把怎么找到它交过来（OPENPIPAL_PAL_CLIENT）
const palClient = process.env.OPENPIPAL_PAL_CLIENT ? await import(process.env.OPENPIPAL_PAL_CLIENT).catch(() => null) : null
const hasPal = Boolean(palClient?.palAvailable())

// 每个工具都回同一种结果：一句给 AI 看的话（content）+ 界面拿去画的数据（structuredContent）
function result(state) {
  const open = state.items.filter(item => !item.done)
  return {
    content: [{ type: 'text', text: `共 ${state.items.length} 项，${open.length} 项没做完${open.length ? '：' + open.map(item => item.text).join('、') : ''}` }],
    structuredContent: { items: state.items, hasPal }
  }
}

const server = new McpServer({
  name: APP.name,
  title: APP.title,
  version: APP.version,
  icons: appIcon(ICON)
})

// 界面：ui.html 加上界面用的官方库（应用的界面不能引外面的脚本，所以整段内联进去）
registerAppResource(server, APP.title, VIEW_URI, { description: `${APP.title}的界面` }, async () => ({
  contents: [{
    uri: VIEW_URI,
    mimeType: RESOURCE_MIME_TYPE,
    text: readFileSync(join(HERE, 'ui.html'), 'utf8')
      .replace('<!--MCP_APP_SDK-->', () => `<script>${readFileSync(join(HERE, 'vendor', 'mcp-app.js'), 'utf8')}</script>`),
    _meta: { ui: { prefersBorder: false } }
  }]
}))

// ③ 工具
// 入口：打开应用。`openai/ui` 那一行让它能钉到左栏、不经 AI 直接点开——所以参数必须都是可选的
registerAppTool(server, 'open', {
  title: APP.title,
  description: `打开${APP.title}，看都有什么、哪些没做完`,
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri: VIEW_URI }, 'openai/ui': { entrypoints: [{ type: 'global' }] } }
}, async () => result(load()))

// 界面和 AI 都能用的操作：用户在界面上点、或者在对话里说「把这件事加进清单」都走它
registerAppTool(server, 'add_item', {
  description: `往${APP.title}里加一项`,
  inputSchema: z.object({ text: z.string().min(1).max(200).describe('这一项的内容') }),
  annotations: { readOnlyHint: false, destructiveHint: false },
  _meta: { ui: { resourceUri: VIEW_URI } }
}, async ({ text }) => {
  const state = load()
  state.items.push({ id: state.nextId++, text, done: false })
  save(state)
  return result(state)
})

// 只给界面用的操作（visibility: ['app']）：AI 看不到它，不占它的工具表
registerAppTool(server, 'set_done', {
  description: '勾掉 / 取消勾掉一项',
  inputSchema: z.object({ id: z.number(), done: z.boolean() }),
  annotations: { readOnlyHint: false, destructiveHint: false },
  _meta: { ui: { resourceUri: VIEW_URI, visibility: ['app'] } }
}, async ({ id, done }) => {
  const state = load()
  const item = state.items.find(entry => entry.id === id)
  if (item) item.done = done
  save(state)
  return result(state)
})

// 会删除 / 覆盖数据的操作必须标 destructiveHint: true——宿主会在执行前问用户一句。其余操作不问
registerAppTool(server, 'clear_done', {
  description: '把做完的都删掉',
  annotations: { readOnlyHint: false, destructiveHint: true },
  _meta: { ui: { resourceUri: VIEW_URI, visibility: ['app'] } }
}, async () => {
  const state = load()
  state.items = state.items.filter(item => !item.done)
  save(state)
  return result(state)
})

// 把活交给应用自己的 Pal（包里有 agents/<名字>.md 时才有这个工具，界面上那个按钮也才出现）。
// Pal 说的话用进度通知一段段送回界面；用户点停下时 signal 会断。它自己不改数据，所以标只读
let pal = null
if (hasPal) registerAppTool(server, 'ask_pal', {
  description: '让这个应用的 Pal 看着现在的清单帮个忙',
  inputSchema: z.object({ request: z.string().min(1).max(2000) }),
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri: VIEW_URI, visibility: ['app'] } }
}, async ({ request }, ctx) => {
  pal ||= await palClient.connectPal()
  const token = ctx.mcpReq._meta?.progressToken
  let sent = 0
  const open = load().items.filter(item => !item.done).map(item => `- ${item.text}`).join('\n') || '（都做完了）'
  const { text } = await pal.prompt(`${request}\n\n现在没做完的：\n${open}`, {
    signal: ctx.mcpReq.signal,
    onText: chunk => {
      if (token !== undefined) void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: ++sent, message: chunk } })
    }
  })
  return { content: [{ type: 'text', text }] }
})

await server.connect(new StdioServerTransport())
// 宿主断开（关掉、更新这个应用）时跟着退，不留一个没人管的进程
process.stdin.on('close', () => process.exit(0))
