/**
 * Pal 做的应用（「做应用」技能的产物）：一个放在 Pal 工作目录里的插件包，由用户在成果卡上点「安装」装进来。
 *
 * 和别处装来的插件有三处不一样，都由装进来那一份里的记号文件（BUILT_APP_MARKER）决定——文件在就生效：
 *  1. 后端关在系统沙箱里跑：别的数据读不到，只能写它自己的数据目录（sandbox-manager.ts appServerFilesystem）
 *  2. `node` 用这个 App 自带的运行时，用户不用另装 Node
 *  3. 包里的 hooks/ 不装：规则以应用权限在主进程里执行，不能跟着一个应用混进来
 * 记号由安装写进已装目录，那里对模型只读（credential-paths.ts listPluginBackendDirs），所以模型去不掉它。
 *
 * 安装只由用户点：这个文件里没有任何给模型调的入口。模型能做的是把包写在自己的工作目录里。
 */
import { createHash, randomUUID } from 'crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import {
  BUILT_APP_MARKER,
  getPluginDataDir,
  getPluginsRootDir,
  listPlugins,
  parsePluginManifest,
  parsePluginMcp,
  readBuiltAppMarker,
  type BuiltAppMarker
} from './plugin-manager'
import { getMcpServerStatus, listMcpApps, reloadPluginMcpServers, type McpServerConfig } from './mcp-manager'
import { setMcpAppPinned } from './mcp-app-pins'
import { syncPluginPals } from './plugin-pals'
import { reloadSkills } from './skill-manager'
import { isSandboxed, syncSandboxWorkspaceRoots, wrapAppServerCommand } from './sandbox-manager'
import { osSandboxAvailableOnPlatform } from './security-paths'
import { LOCAL_RULES_PLUGIN } from '../shared/hook-contract'

export interface BuiltAppPackage {
  /** 包在 Pal 工作目录里的位置 */
  dir: string
  /** plugin.json 的 name（装进来后的插件名） */
  name: string
  /** 摆给用户看的那句话：plugin.json 的 description，没有就用 name */
  label: string
  /** new = 还没装；changed = 装过，之后 Pal 又改了；installed = 装着的就是这一份 */
  state: 'new' | 'changed' | 'installed'
  /** 装不了的原因（说人话）；有它就不给装 */
  problem?: string
  /** 这台电脑上没有系统沙箱（Windows）：装之前要让用户知道它的后端不受限 */
  unsandboxed?: boolean
}

const MAX_FILES = 2000
const MAX_BYTES = 50 * 1024 * 1024
/** 往上找包的根最多走几层（写下的文件可能在 agents/、vendor/ 这类子目录里） */
const MAX_CLIMB = 4

const isInside = (child: string, parent: string): boolean => {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 从一个写下的文件往上找它所在的应用包（同时有 plugin.json 和 mcp.json 的目录）；已装目录里的不算 */
export function findAppPackageDir(filePath: string): string | null {
  if (typeof filePath !== 'string' || !isAbsolute(filePath)) return null
  let dir = resolve(filePath)
  for (let i = 0; i <= MAX_CLIMB; i += 1) {
    if (existsSync(join(dir, 'plugin.json')) && existsSync(join(dir, 'mcp.json'))) {
      return isInside(dir, getPluginsRootDir()) ? null : dir
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

/**
 * 包里会被装进来的文件（相对路径，已排序）。不装的：点开头的（.data、.git…）、顶层的 hooks/、软链。
 * 软链不装：它可以指到包外面任何地方；真要用的文件拷进包里。
 */
function packageFiles(dir: string): string[] {
  const out: string[] = []
  let bytes = 0
  const walk = (current: string, rel: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || (rel === '' && entry.name === 'hooks')) continue
      const abs = join(current, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      const stat = lstatSync(abs)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) { walk(abs, childRel); continue }
      if (!stat.isFile()) continue
      bytes += stat.size
      out.push(childRel)
      if (out.length > MAX_FILES || bytes > MAX_BYTES) throw new Error('这个应用的文件太多或太大（上限 2000 个、50 MB）')
    }
  }
  walk(dir, '')
  return out.sort()
}

// 成果卡每摆一次就要问一遍「装的还是不是这一份」：文件没动过（大小、改动时间都一样）就不重新读内容算
const fingerprints = new Map<string, { stamp: string; fingerprint: string }>()

function fingerprintOf(dir: string, files: string[]): string {
  const stamp = files.map(rel => { const stat = lstatSync(join(dir, rel)); return `${rel}:${stat.size}:${stat.mtimeMs}` }).join('|')
  const cached = fingerprints.get(dir)
  if (cached?.stamp === stamp) return cached.fingerprint
  const hash = createHash('sha256')
  for (const rel of files) hash.update(rel).update('\0').update(readFileSync(join(dir, rel))).update('\0')
  const fingerprint = hash.digest('hex')
  fingerprints.set(dir, { stamp, fingerprint })
  return fingerprint
}

/** 看一个包能不能装、装没装过。只读文件，不运行包里的任何东西 */
export function inspectAppPackage(dir: string): BuiltAppPackage {
  const fallbackName = dir.split(sep).pop() || dir
  const bad = (problem: string, name = fallbackName, label = name): BuiltAppPackage => ({ dir, name, label, state: 'new', problem })
  let manifestRaw: string
  let mcpRaw: string
  try {
    if (lstatSync(dir).isSymbolicLink() || isInside(realpathSync(dir), realpathSync(getPluginsRootDir()))) return bad('这个文件夹不是 Pal 工作目录里的应用')
  } catch { /* 插件目录还不存在：没有已装的东西，接着看 */ }
  try {
    manifestRaw = readFileSync(join(dir, 'plugin.json'), 'utf-8')
    mcpRaw = readFileSync(join(dir, 'mcp.json'), 'utf-8')
  } catch {
    return bad('缺 plugin.json 或 mcp.json')
  }
  const parsed = parsePluginManifest(manifestRaw)
  if (!parsed.manifest) return bad(`plugin.json 不对：${parsed.invalid || '格式有误'}`)
  const name = parsed.manifest.name
  const label = parsed.manifest.description?.trim() || name
  const fail = (problem: string): BuiltAppPackage => bad(problem, name, label)

  if (name === LOCAL_RULES_PLUGIN) return fail(`名字 ${name} 是留给规则用的，换一个`)
  const mcp = parsePluginMcp(mcpRaw, dir, name)
  if (mcp.servers.length === 0) return fail(`mcp.json 里没有能用的后端${mcp.warnings[0] ? `：${mcp.warnings[0]}` : ''}`)
  for (const server of mcp.servers) {
    if (server.config.command !== 'node') return fail('后端要用 node 启动（mcp.json 里 command 写 node）')
    const script = (server.config.args || [])[0]
    if (!script || !isInside(script, dir) || !existsSync(script)) return fail('mcp.json 指的后端文件不在这个文件夹里')
  }

  let files: string[]
  try { files = packageFiles(dir) } catch (error) { return fail(error instanceof Error ? error.message : String(error)) }
  const fingerprint = fingerprintOf(dir, files)

  const installedDir = join(getPluginsRootDir(), name)
  let marker: BuiltAppMarker | null = null
  if (existsSync(installedDir)) {
    marker = readBuiltAppMarker(installedDir)
    // 同名的已经有主了：别处装来的插件，或者 Pal 在另一个文件夹里做的应用——都不让这一份顶掉
    if (!marker) return fail(`已经装着一个叫 ${name} 的插件，这个应用要换个名字`)
    if (resolve(marker.source) !== resolve(dir)) return fail(`已经装着一个叫 ${name} 的应用（来自另一个文件夹），这个要换个名字`)
  } else if (listPlugins().some(plugin => plugin.name === name)) {
    return fail(`已经装着一个叫 ${name} 的插件，这个应用要换个名字`)
  }
  return {
    dir,
    name,
    label,
    state: !marker ? 'new' : marker.fingerprint === fingerprint ? 'installed' : 'changed',
    ...(isSandboxed() || osSandboxAvailableOnPlatform() ? {} : { unsandboxed: true })
  }
}

/** 工作目录下最多看多少个子文件夹（工作目录可能是用户的「文稿」） */
const MAX_SCANNED_DIRS = 300

/**
 * 一轮里动过的应用包（同一个包只出一次）。两条线索：
 *  - 这一轮用 write / edit 点名写过的文件（paths）往上找；
 *  - 工作目录下第一层的应用包里，有文件是在这一轮的时间窗里改的（scan）——模型常用命令行改文件
 *    （`python3 - <<EOF`、`cat >>`、`sed -i`），只看工具点名的路径会漏：2026-11-26 真模型实录，改界面的十几步全走的命令行。
 *    漏了的后果是成果卡上没有这一行，用户点不到「更新」。
 */
export function inspectAppPackagesFor(paths: unknown, scan?: unknown): BuiltAppPackage[] {
  const dirs = new Set<string>()
  for (const path of Array.isArray(paths) ? paths.slice(0, 500) : []) {
    const dir = typeof path === 'string' ? findAppPackageDir(path) : null
    if (dir) dirs.add(dir)
  }
  const { root, since, until } = (scan && typeof scan === 'object' ? scan : {}) as { root?: unknown; since?: unknown; until?: unknown }
  if (typeof root === 'string' && isAbsolute(root) && typeof since === 'number' && typeof until === 'number' && !isInside(resolve(root), getPluginsRootDir())) {
    let entries: string[] = []
    try {
      entries = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).slice(0, MAX_SCANNED_DIRS).map(entry => entry.name)
    } catch { /* 工作目录读不了：只剩工具点名的那些 */ }
    for (const name of entries) {
      const dir = join(resolve(root), name)
      if (dirs.has(dir) || !existsSync(join(dir, 'plugin.json')) || !existsSync(join(dir, 'mcp.json'))) continue
      try {
        if (packageFiles(dir).some(rel => { const at = lstatSync(join(dir, rel)).mtimeMs; return at >= since && at <= until })) dirs.add(dir)
      } catch { /* 太大 / 读不了：不算 */ }
    }
  }
  return Array.from(dirs).map(inspectAppPackage)
}

export type BuiltAppInstallResult =
  | { ok: true; name: string; appIds: string[]; problem?: string }
  | { ok: false; error: string }

/**
 * 把 Pal 工作目录里的应用包装进来（或用它更新已装的那一份），连上它的后端。只由用户在成果卡上点了才调。
 * 第一次装顺手钉到左栏——用户刚让 Pal 做的东西，装完应当就在眼前。
 */
export async function installBuiltApp(dir: unknown): Promise<BuiltAppInstallResult> {
  if (typeof dir !== 'string' || !isAbsolute(dir)) return { ok: false, error: '应用的位置不对' }
  const pkg = inspectAppPackage(resolve(dir))
  if (pkg.problem) return { ok: false, error: pkg.problem }
  const root = getPluginsRootDir()
  const target = join(root, pkg.name)
  // 先拷到旁边一个点开头的临时目录（扫描插件时会跳过），拷完整了再换上去：不留下装了一半的应用
  const staging = join(root, `.installing-${pkg.name}-${randomUUID()}`)
  try {
    const files = packageFiles(pkg.dir)
    for (const rel of files) {
      const to = join(staging, rel)
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(join(pkg.dir, rel), to)
    }
    const marker: BuiltAppMarker = { source: pkg.dir, fingerprint: fingerprintOf(pkg.dir, files), installedAt: Date.now() }
    writeFileSync(join(staging, BUILT_APP_MARKER), JSON.stringify(marker, null, 2) + '\n', 'utf-8')
    rmSync(target, { recursive: true, force: true })
    renameSync(staging, target)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    return { ok: false, error: `没装上：${error instanceof Error ? error.message : String(error)}` }
  }
  mkdirSync(getPluginDataDir(pkg.name), { recursive: true })

  reloadSkills()
  try { syncPluginPals() } catch (error) { console.warn('[BuiltApps] 应用自带的 Pal 对齐失败:', error) }
  // 新装的目录要进沙箱的只读名单（名单是拼配置那一刻列的）
  await syncSandboxWorkspaceRoots()
  await reloadPluginMcpServers(pkg.name)

  // 能直接点开的那些（声明了导航入口的）
  const apps = listMcpApps().filter(app => app.pluginName === pkg.name && app.entry)
  if (pkg.state === 'new') for (const app of apps) setMcpAppPinned(app.id, true)
  console.log(`[BuiltApps] ${pkg.state === 'new' ? '已安装' : '已更新'} ${pkg.name}（来自 ${pkg.dir}）`)
  if (apps.length > 0) return { ok: true, name: pkg.name, appIds: apps.map(app => app.id) }
  // 装上了但打不开：后端没起来（把它自己报的错带回去，Pal 好照着改），或者没有声明入口
  const failure = getMcpServerStatus().find(server => server.pluginName === pkg.name && !server.connected)?.error
  return {
    ok: true,
    name: pkg.name,
    appIds: [],
    problem: failure ? `装上了，但它的后端没起来：${failure.slice(0, 400)}` : '装上了，但它没有能从左栏打开的界面（入口工具要声明导航入口）'
  }
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * 插件的后端实际怎么起。不是 Pal 做的：原样。是 Pal 做的：`node` 换成自带的运行时，整条命令包进沙箱。
 * 沙箱该有却没起来就抛错（这个应用开不了，界面上能看到原因）——不让 Pal 写的代码裸跑。
 * 没有系统沙箱的平台（Windows）照普通插件那样起：那里所有插件都是这样，装之前已经跟用户说过。
 */
export async function builtAppLaunch(pluginName: string, config: McpServerConfig): Promise<McpServerConfig> {
  const pluginRoot = join(getPluginsRootDir(), pluginName)
  if (!config.command || !existsSync(join(pluginRoot, BUILT_APP_MARKER))) return config
  const bundled = config.command === 'node'
  const runtime = bundled ? process.execPath : config.command
  const env = { ...(config.env || {}), ...(bundled && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
  const pluginData = getPluginDataDir(pluginName)
  mkdirSync(pluginData, { recursive: true })
  if (!isSandboxed()) {
    if (osSandboxAvailableOnPlatform()) throw new Error('系统沙箱没有启用，Pal 做的应用不能运行')
    return { ...config, command: runtime, env }
  }
  // exec：让后端顶替掉外面那层 shell，断开连接时杀掉的就是它本身，不留孤儿进程
  const inner = `exec ${[runtime, ...(config.args || [])].map(shellQuote).join(' ')}`
  const wrapped = await wrapAppServerCommand(inner, realpathSync(pluginRoot), realpathSync(pluginData))
  return { ...config, command: '/bin/bash', args: ['-c', wrapped], env }
}
