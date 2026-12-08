#!/usr/bin/env node
/**
 * 测试用的最小 MCP Apps server（stdio），照 ext-apps 2026-01-26 规范的写法：
 * - 客户端在 initialize 里声明了 `extensions["io.modelcontextprotocol/ui"]` 才挂带界面的工具
 *   （官方 SDK 的 getUiCapability 就是这么判的；不声明的宿主只拿到纯文字工具）
 * - csp / permissions 写在 resources/read 返回的内容项 `_meta.ui` 上，不写在工具上
 * - panel_refresh 只给界面调（visibility: ["app"]），模型看不到
 * - show_panel 声明了导航入口（`_meta["openai/ui"].entrypoints`），能从左栏直接打开
 * - server 在 serverInfo.icons 里带了图标（一条网址、一条内嵌图片）
 * 有一条故意写坏的 csp 来源，宿主必须丢掉它。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const UI_URI = 'ui://fixture/panel'
// 图标按 Claude / OpenAI 的约定放在 serverInfo.icons：内嵌图片在前，网址那条宿主不该去取
const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const server = new McpServer({
  name: 'fixture-ui',
  version: '1.0.0',
  icons: [{ src: 'https://example.com/icon.png', mimeType: 'image/png' }, { src: ICON, mimeType: 'image/png' }]
})
let refreshCount = 0

server.registerTool('plain_echo', { description: 'Echo text back' }, async () => ({
  content: [{ type: 'text', text: 'plain' }]
}))

server.registerResource('panel', UI_URI, { mimeType: 'text/html;profile=mcp-app' }, async () => ({
  contents: [{
    uri: UI_URI,
    mimeType: 'text/html;profile=mcp-app',
    text: '<!doctype html><html><head><title>panel</title></head><body><h1>Panel</h1></body></html>',
    _meta: {
      ui: {
        csp: {
          connectDomains: ['https://api.example.com'],
          frameDomains: ['https://embed.example.com', "https://evil.example.com; script-src *"]
        },
        permissions: { camera: {}, clipboardWrite: {} },
        prefersBorder: true
      }
    }
  }]
}))

server.server.oninitialized = () => {
  const caps = server.server.getClientCapabilities()
  if (!caps?.extensions?.['io.modelcontextprotocol/ui']) return
  // 声明导航入口（OpenAI 定、Claude 采用的写法）：用户不经 AI 就能从左栏打开；参数全部可选
  server.registerTool('show_panel', {
    title: 'Fixture Panel',
    description: 'Show the panel',
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: UI_URI }, 'openai/ui': { entrypoints: [{ type: 'global' }] } }
  }, async () => ({
    content: [{ type: 'text', text: 'panel shown' }],
    structuredContent: { shown: true }
  }))
  server.registerTool('panel_refresh', {
    description: 'Refresh panel data (app only)',
    _meta: { ui: { resourceUri: UI_URI, visibility: ['app'] } }
  }, async () => ({
    content: [{ type: 'text', text: `refresh ${++refreshCount}` }],
    structuredContent: { count: refreshCount }
  }))
}

// 一件要等一阵子的活：每秒报一次进度（调用方要了进度才报），做完说一声当时有没有被要进度
server.registerTool('slow', { description: 'Wait, reporting progress', inputSchema: { ms: z.number() } }, async ({ ms }, extra) => {
  const token = extra?._meta?.progressToken
  const started = Date.now()
  let tick = 0
  while (Date.now() - started < ms) {
    await new Promise(resolve => setTimeout(resolve, Math.min(1000, ms)))
    if (token !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++tick } })
  }
  return { content: [{ type: 'text', text: 'done' }], structuredContent: { askedForProgress: token !== undefined } }
})

// 这个进程的环境里有哪些看着像密钥的变量名（只报名字，不报值）：验宿主有没有把自己的密钥漏给 server
server.registerTool('env_probe', { description: 'List secret-looking env var names' }, async () => {
  const names = Object.keys(process.env).filter(name => /(_KEY|_SECRET|_TOKEN|_PASSWORD)$/i.test(name)).sort()
  return {
    content: [{ type: 'text', text: 'env' }],
    structuredContent: { names, empty: names.filter(name => process.env[name] === '') }
  }
})

// 中途多出一个工具（SDK 会发 notifications/tools/list_changed）：宿主不重连也该看得到
server.registerTool('grow', { description: 'Register one more tool at runtime' }, async () => {
  server.registerTool('late_tool', { description: 'Appears after connect' }, async () => ({ content: [{ type: 'text', text: 'late' }] }))
  return { content: [{ type: 'text', text: 'grown' }] }
})

await server.connect(new StdioServerTransport())
