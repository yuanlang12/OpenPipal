/**
 * 插件带来的 Pal（应用自己的 Pal）。
 *
 * 插件包里的 `agents/<名字>.md`（开头 name / description，正文是人设——Claude Code 插件的写法）在这里落成一个普通的 Pal：
 * 目录还是 `agents/<id>/`，于是人设、技能、工具配置、工作目录、安全边界全是现成的那一套，一行不用另写。
 * 和「我的 Pal」只差三点：
 *   - id 是定死的（`plugin-<插件名>-<文件名>`），meta 里记着它属于哪个插件，不进 Pal 列表和各处选择器；
 *   - 人设以插件里的文件为准，每次插件变动（启动 / 安装 / 开关 / 卸载）对齐一次；插件卸了它跟着删；
 *   - 权限上只会比普通 Pal 少：文件里声明不了权限档位，能用的 MCP 工具只有它那个插件自己的 server，技能只有那个插件自己的。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { join, sep } from 'path'
import { parseFrontmatter } from '../shared/frontmatter'
import {
  createWorkspace, deleteWorkspace, getWorkspaceDir, getWorkspacesRootDir, readWorkspaceMeta, writeAgentMd,
  type WorkspaceMeta
} from './agent-workspace-store'
import { listScannedPlugins, type ScannedPlugin } from './plugin-manager'

export interface PluginPal {
  id: string
  plugin: string
  name: string
  description: string
}

/** 插件名里可以有点号，Pal 的 id 不行（它是目录名，也拼进各种路径） */
export function pluginPalId(plugin: string, agentFile: string): string {
  return `plugin-${plugin.replace(/\./g, '_')}-${agentFile}`
}

interface Wanted extends PluginPal {
  agentMd: string
  mcpServers: string[]
}

const nameOfFile = (file: string): string => file.slice(file.lastIndexOf(sep) + 1, -3)

function readWanted(plugin: ScannedPlugin): Wanted[] {
  const out: Wanted[] = []
  for (const file of plugin.agentFiles) {
    let raw: string
    try { raw = readFileSync(file, 'utf-8') } catch { continue }
    const { frontmatter, body } = parseFrontmatter(raw)
    const fileName = nameOfFile(file)
    const name = (frontmatter.name || fileName).trim().slice(0, 60)
    // 技能只给它那个插件自己的：文件里点了名的取交集，没点名就是全部
    const named = (frontmatter.skills || '').replace(/[[\]]/g, '').split(',').map(s => s.trim()).filter(Boolean)
    const skills = named.length ? plugin.info.skillNames.filter(s => named.includes(s)) : plugin.info.skillNames
    // 这份 frontmatter 是我们自己生成的：插件文件里的权限档位之类一概不带过来。
    // 自动记忆默认关（应用里点一下按钮就是一轮，每轮再抽一次记忆是白花钱），文件里写 memory: on 才开
    const head = [
      ...(skills.length ? [`skills: ${skills.join(', ')}`] : []),
      ...(/^(on|true)$/i.test(frontmatter.memory || '') ? [] : ['memory: off'])
    ]
    const persona = body.trim() || `# ${name}`
    out.push({
      id: pluginPalId(plugin.info.name, fileName),
      plugin: plugin.info.name,
      name,
      description: (frontmatter.description || '').trim().slice(0, 300),
      agentMd: `${head.length ? `---\n${head.join('\n')}\n---\n\n` : ''}${persona}\n`,
      // 白名单是空数组时意思是「全部允许」，所以插件没有 server 时放一个谁也对不上的名字
      mcpServers: plugin.info.mcpServerNames.length
        ? plugin.info.mcpServerNames.map(server => `${plugin.info.name}:${server}`)
        : [`${plugin.info.name}:`]
    })
  }
  return out
}

function wantedPals(): { wanted: Wanted[]; installed: Set<string>; enabled: Set<string> } {
  const wanted: Wanted[] = []
  const installed = new Set<string>()
  const enabled = new Set<string>()
  for (const plugin of listScannedPlugins()) {
    if (plugin.info.invalid) continue
    installed.add(plugin.info.name)
    if (!plugin.info.enabled) continue
    enabled.add(plugin.info.name)
    wanted.push(...readWanted(plugin))
  }
  return { wanted, installed, enabled }
}

function writeIfChanged(path: string, content: string): boolean {
  try { if (readFileSync(path, 'utf-8') === content) return false } catch { /* 还没有这个文件 */ }
  writeFileSync(path, content)
  return true
}

/** 把插件里的 Pal 文件对齐成 Pal 目录。插件每次变动后调一次；没有插件带 Pal 时什么都不做 */
export function syncPluginPals(): void {
  const { wanted, installed, enabled } = wantedPals()
  const keep = new Set<string>()
  for (const pal of wanted) {
    let meta = readWorkspaceMeta(pal.id)
    if (meta && meta.plugin !== pal.plugin) {
      // 同名目录是用户自己的 Pal：不碰
      console.warn(`[Plugins] ${pal.plugin} 的 Pal「${pal.name}」没装上：${pal.id} 已经被别的 Pal 占用`)
      continue
    }
    try {
      if (!meta) meta = createWorkspace({ id: pal.id, name: pal.name, icon: '🤖', description: pal.description, plugin: pal.plugin })
      keep.add(pal.id)
      const dir = getWorkspaceDir(pal.id)
      if (meta.name !== pal.name || meta.description !== pal.description) {
        const next: WorkspaceMeta = { ...meta, name: pal.name, description: pal.description, updatedAt: Date.now() }
        writeFileSync(join(dir, 'meta.json'), JSON.stringify(next, null, 2))
      }
      let current = ''
      try { current = readFileSync(join(dir, 'agent.md'), 'utf-8') } catch { /* 新建的还没有 */ }
      if (current !== pal.agentMd) writeAgentMd(pal.id, pal.agentMd)
      writeIfChanged(join(dir, 'tools', 'config.json'), JSON.stringify({ workingDir: join(dir, 'workspace'), mcpServers: pal.mcpServers }, null, 2))
    } catch (error) {
      console.warn(`[Plugins] ${pal.plugin} 的 Pal「${pal.name}」没装上:`, error)
    }
  }
  // 插件卸了、或者插件还在但那份文件删了：Pal 跟着删。插件只是被停用的留着（再启用时它的工作目录还在）
  const root = getWorkspacesRootDir()
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('plugin-') || keep.has(entry.name)) continue
    const owner = readWorkspaceMeta(entry.name)?.plugin
    if (!owner) continue
    if (!installed.has(owner) || enabled.has(owner)) deleteWorkspace(entry.name)
  }
}

/** 已启用的插件带来的 Pal；给了插件名就只要那一个插件的。只认已经落成目录的（syncPluginPals 跑过） */
export function listPluginPals(plugin?: string): PluginPal[] {
  return wantedPals().wanted
    .filter(pal => (!plugin || pal.plugin === plugin) && readWorkspaceMeta(pal.id)?.plugin === pal.plugin)
    .map(({ id, plugin: owner, name, description }) => ({ id, plugin: owner, name, description }))
}
