#!/usr/bin/env node
/**
 * 装之前先看一眼界面：把应用的界面连同真数据做成一个能单独打开的网页，交给 render_artifact 截图、点一点。
 *
 *   node <本技能目录>/scripts/preview.mjs <应用文件夹> [--data <数据文件>] [--seed <工具> '<参数 JSON>']... [--call <工具> '<参数 JSON>']...
 *
 * 它把后端起起来，不带参数调入口工具拿到打开时的数据，再把你点名的调用（--call）各调一遍、把结果录下来；
 * 生成的预览页里，官方库的 App 换成一个替身：打开时给界面的是真数据，界面调工具时回的是录下来的那一份。
 *   --data  一份你写好的数据文件，当成应用已有的数据（放进它数据目录的 data.json）——想看「用了一个月之后的样子」用它，
 *           不用为了造数据去改应用、也不用把应用拷出去
 *   --seed  先调这些把数据准备好（比如先加三条记录），不录——想看「有数据时的样子」用它
 *   --call  界面上点了会发生的调用：点班级 = get_class {"classId":"c1"}，就把这一条录上；同一条写几次 = 连点几次各回什么
 * 没录的调用在预览里会失败，页面底部有一条提示告诉你缺哪条。
 *
 * 预览页写在应用文件夹里的 .preview.html（点开头的文件不会被装进去，不用删）。它是浅色、不带宿主的主题变量，
 * 看的是版式和数据对不对；真正的样子以装上之后为准。
 */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dataFileFromArgv, isEntry, readPackage, startBackend, toolCallsFromArgv, uiOf } from './backend.mjs'

const dir = resolve(process.argv[2] || '.')
/** 出了问题：说清楚再退。抛出去而不是当场退——后端要先停掉（finally），不然留一个没人管的进程 */
class Stop extends Error {}
const fail = message => { throw new Stop(message) }
const quit = message => { console.error(`✗ ${message}`); process.exit(1) }

/** 参数的键排好序再拼：{a,b} 和 {b,a} 是同一次调用 */
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
    : JSON.stringify(value ?? null)
const keyOf = (name, args) => `${name} ${stable(args ?? {})}`

let pkg, seeds, calls, dataFile
try {
  pkg = readPackage(dir)
  seeds = toolCallsFromArgv(process.argv.slice(3), 'seed')
  calls = toolCallsFromArgv(process.argv.slice(3), 'call')
  dataFile = dataFileFromArgv(process.argv.slice(3))
} catch (error) { quit(error.message) }

let backend
try { backend = await startBackend(dir, pkg, dataFile) } catch (error) { quit(error.message) }
let failure = ''
const { request } = backend
const callTool = (name, args) => request('tools/call', { name, arguments: args }).catch(error => ({ isError: true, content: [{ type: 'text', text: error.message }] }))

try {
  const { tools } = await request('tools/list')
  const entry = tools.find(isEntry)
  if (!entry) fail('没有入口工具（先跑 check.mjs 看缺什么）')
  for (const seed of seeds) {
    const result = await callTool(seed.name, seed.args)
    if (result.isError) fail(`--seed ${seed.name} 报错：${result.content?.[0]?.text || ''}`)
  }
  const resource = await request('resources/read', { uri: uiOf(entry) })
  const html = resource.contents?.[0]?.text || ''
  const sdkAt = html.indexOf('var McpApps=')
  const sdkEnd = sdkAt >= 0 ? html.indexOf('</script>', sdkAt) : -1
  if (sdkEnd < 0) fail('界面里没有找到官方库（server.mjs 里把 <!--MCP_APP_SDK--> 换成库的那一步被改掉了？）')

  const opened = await callTool(entry.name, {})
  if (opened.isError) fail(`不带参数调入口工具 ${entry.name} 报错：${opened.content?.[0]?.text || ''}`)
  // 界面自己再调一次入口工具（刷新、回到总览）是常事：不带参数的那一次不用点名，直接算录了
  const recorded = { [keyOf(entry.name, {})]: [opened] }
  for (const call of calls) {
    const result = await callTool(call.name, call.args)
    ;(recorded[keyOf(call.name, call.args)] ||= []).push(result)
    if (result.isError) console.log(`! ${call.name} ${JSON.stringify(call.args)} 回的是报错：${result.content?.[0]?.text || ''}（照样录进去了）`)
  }

  // 替身：接口和官方库的 App 对得上（常用的那些），打开时把入口工具的真结果送给界面，调工具时按录下来的回
  const stub = `<script>
(function () {
  var P = ${JSON.stringify({ opened, recorded }).replace(/</g, '\\u003c')};
  var stable = function (v) { return Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + stable(v[k]) }).join(',') + '}' : JSON.stringify(v === undefined ? null : v) };
  var missing = [];
  function note(line) {
    if (missing.indexOf(line) >= 0) return;
    missing.push(line);
    var bar = document.getElementById('__preview_note') || document.body.appendChild(Object.assign(document.createElement('pre'), { id: '__preview_note' }));
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;margin:0;padding:8px 12px;background:#fff3cd;color:#5c4400;font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;z-index:99999;border-top:1px solid #e0c36a';
    bar.textContent = '预览里没有录这些调用（重新生成预览时加上）：\\n' + missing.join('\\n');
  }
  function App(info) { this.info = info }
  App.prototype.connect = function () {
    var self = this;
    // 真宿主是握完手才把打开时的参数和数据送过来：处理函数要在 connect 之前挂好
    setTimeout(function () { if (self.ontoolinput) self.ontoolinput({ arguments: {} }); if (self.ontoolresult) self.ontoolresult(P.opened) }, 20);
    return Promise.resolve();
  };
  App.prototype.getHostContext = function () { return { theme: 'light', displayMode: 'fullscreen', availableDisplayModes: ['fullscreen'], styles: { variables: {} } } };
  App.prototype.getHostCapabilities = function () { return { serverTools: {}, openLinks: {}, message: {}, updateModelContext: {} } };
  App.prototype.callServerTool = function (params) {
    var queue = P.recorded[params.name + ' ' + stable(params.arguments || {})];
    if (!queue) {
      var line = "--call " + params.name + " '" + JSON.stringify(params.arguments || {}) + "'";
      note(line);
      return Promise.reject(new Error('预览里没有录这次调用：' + line));
    }
    var result = queue.length > 1 ? queue.shift() : queue[0];
    return new Promise(function (resolve) { setTimeout(function () { resolve(JSON.parse(JSON.stringify(result))) }, 30) });
  };
  ['updateModelContext', 'sendMessage', 'openLink', 'downloadFile', 'sendLog', 'sendSizeChanged', 'close', 'requestTeardown'].forEach(function (name) {
    App.prototype[name] = function () { return Promise.resolve({}) };
  });
  App.prototype.requestDisplayMode = function (params) { return Promise.resolve({ mode: params && params.mode || 'fullscreen' }) };
  App.prototype.addEventListener = App.prototype.removeEventListener = function () {};
  McpApps = Object.assign({}, McpApps, { App: App });
})();
</script>`
  const out = join(dir, '.preview.html')
  writeFileSync(out, html.slice(0, sdkEnd + '</script>'.length) + stub + html.slice(sdkEnd + '</script>'.length), 'utf8')
  console.log(`预览页：${out}`)
  console.log(`打开时的数据：${JSON.stringify(opened.structuredContent ?? opened.content).slice(0, 200)}`)
  console.log(calls.length ? `录了 ${calls.length} 次调用：${calls.map(call => `${call.name} ${JSON.stringify(call.args)}`).join('；')}` : '没有录别的调用：界面上点了会调工具的地方，在预览里会失败（要看就加 --call）')
  console.log('看图：render_artifact({ path: 上面这个路径 })；要点一点就带 actions，比如 [{ "do": "click", "selector": "#某个按钮" }]')
} catch (error) {
  failure = error instanceof Stop ? error.message : `${error.message}${backend.stderr() ? `\n  后端自己报的：${backend.stderr()}` : ''}`
} finally {
  backend.stop()
}
if (failure) quit(failure)
