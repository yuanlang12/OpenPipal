/**
 * 把一个应用的后端起起来、照宿主的问法跟它说话（check.mjs 和 preview.mjs 共用）。只用 Node 自带的模块。
 * 数据写在系统临时目录里的一个新文件夹，不动应用真正的数据，也不在工作目录里留东西。
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'

/** 读包的两份清单，找出后端怎么起。有问题就抛错（message 是给人看的一句话） */
export function readPackage(dir) {
  const readJson = name => {
    try { return JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch (error) { throw new Error(`${name} 读不了：${error.message}`) }
  }
  const manifest = readJson('plugin.json')
  const mcp = readJson('mcp.json')
  const servers = Object.entries(mcp.mcpServers || {})
  if (servers.length === 0) throw new Error('mcp.json 里没有后端')
  const [serverName, server] = servers[0]
  const args = (server.args || []).map(value => String(value).split('${PLUGIN_ROOT}').join(dir))
  const script = args[0]
  if (!script || !existsSync(script) || isAbsolute(relative(dir, script)) || relative(dir, script).startsWith('..')) {
    throw new Error('mcp.json 指的后端文件不在这个文件夹里（args 第一项写 ${PLUGIN_ROOT}/server.mjs 这样）')
  }
  return { manifest, serverName, server, args, script }
}

/** 命令行里的 `--名字 工具 '参数 JSON'`（可以写多次）→ [{ name, args }] */
export function toolCallsFromArgv(argv, flag) {
  const calls = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== `--${flag}`) continue
    const name = argv[i + 1]
    if (!name || name.startsWith('--')) throw new Error(`--${flag} 后面要跟工具名`)
    let args = {}
    const raw = argv[i + 2]
    if (raw && !raw.startsWith('--')) {
      try { args = JSON.parse(raw) } catch { throw new Error(`--${flag} ${name} 的参数不是合法的 JSON：${raw}`) }
      i += 1
    }
    calls.push({ name, args })
    i += 1
  }
  return calls
}

/** 命令行里的 `--data <文件>`：一份事先写好的数据，起后端之前放进它的数据目录（叫 data.json） */
export function dataFileFromArgv(argv) {
  const at = argv.indexOf('--data')
  if (at < 0) return undefined
  const file = argv[at + 1]
  if (!file || !existsSync(file)) throw new Error(`--data 后面要跟一个存在的文件：${file || '（没给）'}`)
  return file
}

/** 起后端并握手。返回 { init, request, stop, stderr() }。dataFile：先放进数据目录的那份数据 */
export async function startBackend(dir, pkg = readPackage(dir), dataFile) {
  const dataDir = mkdtempSync(join(tmpdir(), 'app-check-'))
  if (dataFile) copyFileSync(dataFile, join(dataDir, 'data.json'))
  const env = { ...process.env }
  for (const [key, value] of Object.entries(pkg.server.env || {})) {
    env[key] = String(value).split('${PLUGIN_ROOT}').join(dir).split('${PLUGIN_DATA}').join(dataDir)
  }
  const startedAt = Date.now()
  const child = spawn('node', pkg.args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  const noise = []
  child.stderr.on('data', chunk => { stderr += chunk })
  const waiting = new Map()
  let buffer = ''
  child.stdout.on('data', chunk => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { noise.push(line.slice(0, 120)); continue }
      if (message.id !== undefined && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id) }
    }
  })
  let seq = 0
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const request = (method, params = {}) => new Promise((done, fail) => {
    const id = ++seq
    const timer = setTimeout(() => { waiting.delete(id); fail(new Error(`${method} 等了 10 秒没回`)) }, 10_000)
    waiting.set(id, message => { clearTimeout(timer); message.error ? fail(new Error(`${method}：${message.error.message}`)) : done(message.result) })
    send({ id, method, params })
  })
  const exited = new Promise(done => child.once('exit', code => done(code)))
  const stop = () => { try { child.kill() } catch { /* 已经退了 */ } rmSync(dataDir, { recursive: true, force: true }) }
  // Node 报错是先说哪一行、什么错，后面才是调用栈：取开头几行
  const stderrHead = () => stderr.trim().split('\n').filter(line => !/^\s+at /.test(line)).slice(0, 8).join('\n  ')
  try {
    const init = await Promise.race([
      request('initialize', {
        protocolVersion: '2025-11-25',
        clientInfo: { name: 'app-check', version: '1' },
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } }
      }),
      exited.then(code => { throw new Error(`后端一启动就退出了（退出码 ${code}）`) })
    ])
    send({ method: 'notifications/initialized' })
    return { init, request, stop, stderr: stderrHead, noise, startedMs: Date.now() - startedAt }
  } catch (error) {
    stop()
    throw new Error(`${error.message}${stderr.trim() ? `\n  后端自己报的：${stderrHead()}` : ''}`)
  }
}

export const uiOf = tool => tool._meta?.ui?.resourceUri
export const isEntry = tool => Boolean(uiOf(tool)) && (tool._meta?.['openai/ui']?.entrypoints || []).some(entry => entry?.type === 'global')
