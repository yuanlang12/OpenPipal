#!/usr/bin/env node
/**
 * 交给用户之前，自己先把应用起一遍：照宿主会做的那几步问它（握手 → 工具表 → 界面 → 入口工具），
 * 把会让它「装上了却打不开」的问题提前找出来。
 *
 *   node <本技能目录>/scripts/check.mjs <应用文件夹>
 *   node <本技能目录>/scripts/check.mjs <应用文件夹> --call <工具名> '<参数 JSON>'   # 再调几个工具，把它们回的数据打出来看
 *                                                                               # （长的只打开头，完整的存进系统临时目录、路径打出来）
 *   node <本技能目录>/scripts/check.mjs <应用文件夹> --data <数据文件>               # 拿一份你写好的数据当应用已有的数据来查
 *
 * 只用 Node 自带的模块。数据写在系统临时目录里，不动应用真正的数据，也不在工作目录里留东西。
 * 退出码 0 = 没有会卡住的问题（可能有「留意」）；1 = 有，得先改。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import vm from 'node:vm'
import { dataFileFromArgv, isEntry, readPackage, startBackend, toolCallsFromArgv, uiOf } from './backend.mjs'

const dir = resolve(process.argv[2] || '.')
const problems = []
const warnings = []
const passed = []
const ok = text => passed.push(text)
const bad = text => problems.push(text)
const warn = text => warnings.push(text)

function finish() {
  for (const line of passed) console.log(`✓ ${line}`)
  for (const line of warnings) console.log(`! 留意：${line}`)
  for (const line of problems) console.log(`✗ ${line}`)
  console.log(problems.length ? `\n有 ${problems.length} 处要先改。` : '\n可以交给用户了：在回复里说一声，请他点成果卡上的「安装」（改过之后是「更新」）。')
  process.exit(problems.length ? 1 : 0)
}

// ---- 1. 包的形状 ----
let pkg
let extraCalls
let dataFile
try {
  pkg = readPackage(dir)
  extraCalls = toolCallsFromArgv(process.argv.slice(3), 'call')
  dataFile = dataFileFromArgv(process.argv.slice(3))
} catch (error) {
  bad(error.message)
  finish()
}
const { manifest, serverName, server, script } = pkg
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(manifest.name || '')) bad(`plugin.json 的 name「${manifest.name}」不合规：只能用小写字母、数字、短横线`)
if (manifest.name === 'my-app') warn('包名还是样板的 my-app，换成这个应用自己的名字（plugin.json、server.mjs 里的 APP.name、ui.html 里 new App 的 name）')
if (!manifest.description) warn('plugin.json 没写 description：安装前用户看到的就是这句话')
if (existsSync(join(dir, 'hooks'))) warn('包里有 hooks/：不会被装进去（规则要在对话里定）')
if (server.type !== 'stdio' || server.command !== 'node') bad(`mcp.json 里 ${serverName} 要写成 "type": "stdio", "command": "node"`)
ok(`包的形状对：${manifest.name}，后端 ${relative(dir, script)}`)

// ---- 2. 起后端，照宿主的问法问它 ----
let backend
try {
  backend = await startBackend(dir, pkg, dataFile)
} catch (error) {
  bad(error.message)
  finish()
}
const { init, request } = backend
try {
  ok(`后端起得来（${backend.startedMs} 毫秒），应用叫「${init.serverInfo?.title || init.serverInfo?.name}」${init.serverInfo?.icons?.length ? '，有自己的图标' : ''}`)
  if (!init.serverInfo?.icons?.length) warn('没有图标：左栏会用名字的第一个字代替。用样板的 appIcon({ hue, glyph }) 给它一个')
  else {
    // 图标要照规范画（色块 + 白色线条图形）：appIcon 画出来的带着 data-op-icon 这个记号
    const src = String(init.serverInfo.icons[0]?.src || '')
    const svg = src.startsWith('data:image/svg+xml;base64,') ? Buffer.from(src.slice(26), 'base64').toString('utf8') : ''
    if (!svg.includes('data-op-icon')) warn('图标不是用 appIcon 画的：和别的应用摆在一起会不是一个样式。改成 icons: appIcon({ hue, glyph })（或 draw 自己画图形）')
    if (manifest.name !== 'my-app' && readFileSync(script, 'utf8').includes("hue: 'teal', glyph: 'list'")) warn('图标还是样板的那个（teal + list）：换成贴合这个应用的色和图形')
  }

  const { tools } = await request('tools/list')
  const entries = tools.filter(isEntry)
  if (entries.length === 0) bad('没有入口工具：要有一个工具同时带 _meta.ui.resourceUri 和 _meta["openai/ui"].entrypoints: [{ type: "global" }]，否则进不了左栏')
  if (entries.length > 1) warn(`有 ${entries.length} 个入口工具（${entries.map(tool => tool.name).join('、')}），左栏会各出一个；一般一个就够`)
  for (const tool of tools) {
    const hint = tool.annotations || {}
    if (hint.readOnlyHint !== true && hint.destructiveHint === undefined) warn(`工具 ${tool.name} 会改东西却没写 destructiveHint：会删除 / 覆盖数据写 true（宿主会先问用户），不会写 false`)
    if (hint.destructiveHint !== true && /delete|remove|clear|reset|wipe|purge|import|replace|删|清空|清掉|重置|覆盖|导入|替换/i.test(`${tool.name} ${tool.description || ''}`)) {
      warn(`工具 ${tool.name} 看着会删除 / 覆盖数据，但没标 destructiveHint: true`)
    }
    if (!tool.description) warn(`工具 ${tool.name} 没有 description`)
  }
  ok(`工具 ${tools.length} 个：${tools.map(tool => tool.name).join('、')}`)

  const viewsChecked = new Set()
  for (const entry of entries) {
    if ((entry.inputSchema?.required || []).length > 0) bad(`入口工具 ${entry.name} 有必填参数（${entry.inputSchema.required.join('、')}）：从左栏打开时不带参数，必填的都要改成可选`)
    const opened = await request('tools/call', { name: entry.name, arguments: {} }).catch(error => ({ isError: true, content: [{ text: error.message }] }))
    if (opened.isError) bad(`不带参数调入口工具 ${entry.name} 报错：${opened.content?.[0]?.text || '（没有说明）'}`)
    else if (opened.structuredContent === undefined) warn(`入口工具 ${entry.name} 没有回 structuredContent：界面打开时拿不到数据`)
    else {
      const size = JSON.stringify(opened.structuredContent).length
      ok(`不带参数打开得了：${JSON.stringify(opened.structuredContent).slice(0, 160)}${size > 160 ? `…（共 ${Math.max(1, Math.round(size / 1024))} KB）` : ''}`)
      if (size > 300 * 1024) warn(`入口工具一次回了 ${Math.round(size / 1024)} KB 数据：打开会慢，AI 在对话里调它时这些也全进它的上下文。入口只回总览要用的，明细按需另给工具`)
    }
    // 同一个界面只查一遍
    if (viewsChecked.has(uiOf(entry))) continue
    viewsChecked.add(uiOf(entry))
    const resource = await request('resources/read', { uri: uiOf(entry) })
    const content = resource.contents?.[0]
    const html = content?.text || ''
    const own = html.replace(/var McpApps=[\s\S]*?<\/script>/, '')
    if (content?.mimeType !== 'text/html;profile=mcp-app') bad(`界面的类型要是 text/html;profile=mcp-app，现在是 ${content?.mimeType}`)
    if (html.includes('<!--MCP_APP_SDK-->')) bad('界面里那行 <!--MCP_APP_SDK--> 没被换成库：server.mjs 里读 ui.html 的地方被改坏了')
    const external = [...own.matchAll(/<(?:script|link|img|iframe|audio|video|source)\b[^>]*\b(?:src|href)\s*=\s*["']?(https?:)?\/\/[^"'\s>]+/gi)].map(match => match[0].slice(0, 80))
    if (external.length) bad(`界面引了外面的资源，会被拦下（脚本、样式、图片都要内联在界面里）：${external[0]}`)
    if (/\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|EventSource\s*\(/.test(own)) {
      bad('界面里有联网的代码：你做的应用不联网，请求会被拦下。数据走后端的工具；要网上的信息让应用的 Pal 去查')
    }
    if (Object.keys(content?._meta?.ui?.csp || {}).length) warn('界面资源上声明了 csp 域名：对你做的应用不算数（应用不联网），删掉免得误会')
    if (/\b(localStorage|sessionStorage|document\.cookie|indexedDB)\b/.test(own)) {
      bad('界面里用了 localStorage / cookie 这类浏览器存储：应用的界面里用不了（会直接报错）。要存的东西调后端的工具存')
    }
    if (/\b(alert|confirm|prompt)\s*\(/.test(own)) warn('界面里用了 alert / confirm / prompt：在应用里不会弹出来，改成界面里自己的提示')
    // 界面里自己写的脚本有没有语法错（只编译，不运行）：这是「装上了一片空白」最常见的原因
    let scripts = 0
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      // 外链的、库本身、type=module 的不查（module 里的 import 在应用的界面里本来也用不了）
      if (/\bsrc\s*=|\btype\s*=\s*["']?module/.test(match[1]) || match[2].includes('var McpApps=')) continue
      scripts += 1
      try { new vm.Script(match[2]) } catch (error) {
        if (error instanceof SyntaxError) bad(`界面里的脚本有语法错：${error.message}`)
      }
    }
    ok(`界面读得到（${Math.round(html.length / 1024)} KB，自己写的脚本 ${scripts} 段）`)
  }
  if (backend.noise.length) bad(`后端往标准输出写了不是协议的东西（调试信息要用 console.error）：${backend.noise[0]}`)

  // ---- 3. 点名要看的工具：调一下，把回的数据打出来 ----
  for (const call of extraCalls) {
    const result = await request('tools/call', { name: call.name, arguments: call.args }).catch(error => ({ isError: true, content: [{ text: error.message }] }))
    const shown = result.isError ? `报错：${result.content?.[0]?.text || '（没有说明）'}` : JSON.stringify(result.structuredContent ?? result.content, null, 1)
    let more = ''
    if (shown.length > 2500) {
      // 长的只打开头，完整的存一份（系统临时目录，同名覆盖、不用收拾）：要细看就读那个文件，不用另写脚本起后端
      const full = join(tmpdir(), 'app-check-out', `${manifest.name}-${call.name}.json`)
      mkdirSync(join(tmpdir(), 'app-check-out'), { recursive: true })
      writeFileSync(full, JSON.stringify(result.structuredContent ?? result.content, null, 1))
      more = `\n…（共 ${shown.length} 字，只显示开头。完整的在 ${full}）`
    }
    console.log(`\n── ${call.name} ${JSON.stringify(call.args)} ──\n${shown.slice(0, 2500)}${more}`)
    if (result.isError) bad(`调 ${call.name} 报错：${result.content?.[0]?.text || '（没有说明）'}`)
  }
  if (extraCalls.length) console.log('')
} catch (error) {
  bad(`${error.message}${backend.stderr() ? `\n  后端自己报的：${backend.stderr()}` : ''}`)
} finally {
  backend.stop()
}
finish()
