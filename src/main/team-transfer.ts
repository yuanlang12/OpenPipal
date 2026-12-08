/**
 * 一个团队的数据打成一个包 / 从包里放回来（团队搬上云、搬回本机用；设计稿 §12 第 3 段第 3 步）。
 *
 * 包里的路径都相对数据根，只有这几类：
 *   teams/<团队>/**                    团队目录：章程、记忆、规则、共享文件夹（任务成果都在这里）、资料库
 *   agents/<Pal>/**                    只有老团队有：team.md 里还写着的组长和成员（2026-12-01 起项目里没有成员，新项目一个都不带）。
 *                                      搬上去是复制；搬回来只补本机没有的（同一个 Pal 可能还在别处用，不覆盖）
 *   conversations/<会话>.json          这个团队的对话（主对话、任务、老话题），一律写成单个 JSON（见 packTeamData）
 *   conversations/artifacts/<会话>/**  这些对话的附件和作品
 *   outputs/<会话>/**                  这些对话的产物
 *   tasks/<自动化>.json                绑这个团队的自动化
 *
 * 放回来时包是外面来的：先只看目录，有链接 / 特殊文件 / 名单外的路径一律不收；解到临时目录后
 * 再核一遍对话和自动化确实属于这个团队，才挪进数据根。被替换的旧东西进系统废纸篓（调用方给 trash）。
 * 不碰 electron：本机和云上的 App 用同一份。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { parseFrontmatter } from '../shared/frontmatter'
import { isSafeConversationStorageId as isSafeId } from './attachment-store'
import { systemTarPath } from './zip-archive'

const run = promisify(execFile)
const TEAM_ID = /^[\w-]+$/

/**
 * 打一个 tar.gz 拿回内容：args 是 `-C <目录> <路径…>`。用系统自带的那个 tar（不吃 PATH 上的同名程序）；
 * COPYFILE_DISABLE：macOS 的 tar 别把扩展属性打成 ._ 文件带过去。
 */
export async function tarGz(args: string[]): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), 'openpipal-tgz-'))
  try {
    const target = join(dir, 'out.tgz')
    await run(systemTarPath(), ['-czf', target, ...args], { env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 16 * 1024 * 1024 })
    return readFileSync(target)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 一个目录里的 <id>.json，解析好的（坏的、名字不像 id 的不算） */
function jsonRecords(dir: string): Array<{ id: string; record: Record<string, unknown> }> {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap(name => {
    const id = name.slice(0, -5)
    if (!name.endsWith('.json') || !isSafeId(id)) return []
    try {
      const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      return record && typeof record === 'object' ? [{ id, record: record as Record<string, unknown> }] : []
    } catch {
      return []
    }
  })
}

/** 老团队 team.md 里还写着的组长和成员（不走 team-store：这里要能对着任意数据根用；新项目没有这两行，就是空的） */
function teamMembers(teamDir: string): string[] {
  const md = existsSync(join(teamDir, 'team.md')) ? readFileSync(join(teamDir, 'team.md'), 'utf8') : ''
  const { lead = '', members = '' } = parseFrontmatter(md).frontmatter
  return Array.from(new Set([lead, ...members.split(',')].map(id => id.trim()).filter(isSafeId)))
}

/**
 * 这个团队的文件在数据根下的哪些位置（相对路径；只列存在的）。对话本身不在这里：
 * 新对话存在会话日志里、老对话是单个 JSON，两种都由调用方读成对话对象交给 packTeamData，统一写成 JSON 进包。
 */
export function collectTeamDataPaths(dataRoot: string, teamId: string, conversationIds: string[]): string[] {
  if (!TEAM_ID.test(teamId)) throw new Error('项目 id 不对')
  const teamDir = join(dataRoot, 'teams', teamId)
  if (!existsSync(join(teamDir, 'team.md'))) throw new Error('项目不存在')
  const paths = [
    `teams/${teamId}`,
    ...teamMembers(teamDir).map(id => `agents/${id}`),
    ...conversationIds.filter(isSafeId).flatMap(id => [`conversations/artifacts/${id}`, `outputs/${id}`]),
    ...jsonRecords(join(dataRoot, 'tasks')).filter(({ record }) => record.teamId === teamId).map(({ id }) => `tasks/${id}.json`)
  ]
  return paths.filter(rel => existsSync(join(dataRoot, rel)))
}

/**
 * 打包（tar.gz，系统自带的 tar：macOS 和云上的 Ubuntu 都有）。conversations 是这个团队的对话（完整对象，含消息），
 * 每条写成 conversations/<id>.json——对方不管用哪种存法，都按老格式读得出来（同 id 时老格式优先）。
 */
export async function packTeamData(dataRoot: string, teamId: string, conversations: Array<{ id: string; teamId?: string }>): Promise<Buffer> {
  const own = conversations.filter(conversation => conversation.teamId === teamId && isSafeId(conversation.id))
  const paths = collectTeamDataPaths(dataRoot, teamId, own.map(conversation => conversation.id))
  const dir = mkdtempSync(join(tmpdir(), 'openpipal-team-pack-'))
  try {
    mkdirSync(join(dir, 'conversations'))
    for (const conversation of own) writeFileSync(join(dir, 'conversations', `${conversation.id}.json`), JSON.stringify(conversation))
    return await tarGz([...taskRepoCopies(dataRoot, teamId).flatMap(rel => ['--exclude', rel]), '-C', dir, 'conversations', '-C', dataRoot, ...paths])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * 项目文件夹里任务的仓库副本（.git/objects/info/alternates 指着本机源仓库的绝对路径，对象借那边的读）：不进包——到了别的机器上用不了，还带着整份依赖。
 * 这里只用来少打包，信这个文件不会多放行什么
 */
function taskRepoCopies(dataRoot: string, teamId: string): string[] {
  const found: string[] = []
  const walk = (rel: string, depth: number): void => {
    let entries: string[]
    try { entries = readdirSync(join(dataRoot, rel)) } catch { return }
    for (const name of entries) {
      const child = `${rel}/${name}`
      try {
        if (!statSync(join(dataRoot, child)).isDirectory()) continue
        if (statSync(join(dataRoot, child, '.git', 'objects', 'info', 'alternates')).isFile()) { found.push(child); continue }
      } catch { /* 没有 .git：接着往下找 */ }
      if (depth < 4 && name !== 'node_modules') walk(child, depth + 1)
    }
  }
  walk(`teams/${teamId}`, 0)
  return found
}

/** 包里允许出现的路径（相对数据根） */
export function isAllowedTeamDataPath(rel: string, teamId: string): boolean {
  if (rel === './' || rel === '.') return true // 包的根（别的 tar 打法会带这一项）
  const path = rel.replace(/^\.\//, '').replace(/\/$/, '')
  if (!path || path.startsWith('/') || path.split('/').some(part => part === '..' || part === '.' || part === '')) return false
  const parts = path.split('/')
  const [top, second, third] = parts
  if (top === 'teams') return parts.length === 1 || second === teamId
  if (top === 'agents') return parts.length === 1 || isSafeId(second)
  if (top === 'outputs') return parts.length === 1 || isSafeId(second)
  if (top === 'tasks') return parts.length === 1 || (parts.length === 2 && second.endsWith('.json') && isSafeId(second.slice(0, -5)))
  if (top === 'conversations') {
    if (parts.length === 1) return true
    if (second === 'artifacts') return parts.length === 2 || isSafeId(third)
    return parts.length === 2 && second.endsWith('.json') && isSafeId(second.slice(0, -5))
  }
  return false
}

export interface UnpackResult {
  conversations: number
  tasks: number
  /** 本机原来没有、这次补上的成员 */
  addedAgents: string[]
}

/**
 * 把包放回数据根：团队目录、对话（连附件 / 产物）、自动化用包里的替换本机的（旧的进废纸篓）；成员只补本机没有的。
 * 包里有名单外的路径、链接或特殊文件、不属于这个团队的对话 / 自动化，整包不收。
 */
export async function unpackTeamData(dataRoot: string, teamId: string, bundle: Buffer, trash: (path: string) => Promise<void>): Promise<UnpackResult> {
  if (!TEAM_ID.test(teamId)) throw new Error('项目 id 不对')
  // 解在数据根自己的 tmp/ 里：最后一步是 rename，跨分区会失败
  mkdirSync(join(dataRoot, 'tmp'), { recursive: true })
  const dir = mkdtempSync(join(dataRoot, 'tmp', 'team-unpack-'))
  try {
    const archive = join(dir, 'team.tgz')
    writeFileSync(archive, bundle)
    // 先看目录：每一项只能是普通文件或文件夹，路径在名单里
    const tar = systemTarPath()
    const [{ stdout: verbose }, { stdout: names }] = await Promise.all([
      run(tar, ['-tvzf', archive], { maxBuffer: 64 * 1024 * 1024 }),
      run(tar, ['-tzf', archive], { maxBuffer: 64 * 1024 * 1024 })
    ])
    // Windows 自带的 tar 每行以 \r\n 结尾
    const kinds = verbose.split(/\r?\n/).filter(Boolean).map(line => line[0])
    const entries = names.split(/\r?\n/).filter(Boolean)
    if (kinds.length !== entries.length) throw new Error('包的目录读不清楚，不收')
    entries.forEach((entry, index) => {
      if (kinds[index] !== '-' && kinds[index] !== 'd') throw new Error(`包里有链接或特殊文件：${entry}`)
      if (!isAllowedTeamDataPath(entry, teamId)) throw new Error(`包里有不该有的路径：${entry}`)
    })
    const staged = join(dir, 'root')
    mkdirSync(staged)
    await run(tar, ['-xzf', archive, '-C', staged])
    // 解出来再核一遍：没有链接（目录项按 lstat 报，不顺着链接走）；对话和自动化确实是这个团队的
    const odd = readdirSync(staged, { recursive: true, withFileTypes: true }).find(entry => !entry.isFile() && !entry.isDirectory())
    if (odd) throw new Error(`包里有链接或特殊文件：${join(odd.parentPath, odd.name).slice(staged.length + 1)}`)
    if (!existsSync(join(staged, 'teams', teamId, 'team.md'))) throw new Error('包里没有这个项目')
    const conversationRecords = jsonRecords(join(staged, 'conversations'))
    const foreign = conversationRecords.find(({ record }) => record.teamId !== teamId)
    if (foreign) throw new Error(`包里有不属于这个项目的对话：${foreign.id}`)
    const taskRecords = jsonRecords(join(staged, 'tasks'))
    const foreignTask = taskRecords.find(({ record }) => record.teamId !== teamId)
    if (foreignTask) throw new Error(`包里有不属于这个项目的自动化：${foreignTask.id}`)
    const conversations = conversationRecords.map(({ id }) => id)
    const tasks = taskRecords.map(({ id }) => id)

    // 挪进数据根：同名的旧东西先进废纸篓
    const replace = async (rel: string): Promise<void> => {
      const target = join(dataRoot, rel)
      if (existsSync(target)) await trash(target)
      mkdirSync(dirname(target), { recursive: true })
      renameSync(join(staged, rel), target)
    }
    await replace(`teams/${teamId}`)
    for (const id of conversations) {
      await replace(`conversations/${id}.json`)
      for (const rel of [`conversations/artifacts/${id}`, `outputs/${id}`]) if (existsSync(join(staged, rel))) await replace(rel)
    }
    for (const id of tasks) await replace(`tasks/${id}.json`)
    const addedAgents: string[] = []
    const agentsDir = join(staged, 'agents')
    for (const id of existsSync(agentsDir) ? readdirSync(agentsDir) : []) {
      if (existsSync(join(dataRoot, 'agents', id))) continue
      mkdirSync(join(dataRoot, 'agents'), { recursive: true })
      renameSync(join(agentsDir, id), join(dataRoot, 'agents', id))
      addedAgents.push(id)
    }
    return { conversations: conversations.length, tasks: tasks.length, addedAgents }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---- App 里用的两头（本机和云上的 App 一样）：读对话要过会话服务，所以按需加载，上面的纯函数照样能单测 ----

/** 把这个团队打成包：对话从会话服务里读（新旧两种存法都在里面），文件从数据根取 */
export async function exportTeamBundle(teamId: string): Promise<Buffer> {
  const { listConversations, getConversation } = await import('./conversation-service')
  const { getDataRoot } = await import('./data-root')
  const ids = (await listConversations()).filter(summary => summary.teamId === teamId).map(summary => summary.id)
  const conversations = (await Promise.all(ids.map(id => getConversation(id)))).filter((conversation): conversation is NonNullable<typeof conversation> => !!conversation)
  return packTeamData(getDataRoot(), teamId, conversations)
}

/** 放回来，然后让 App 看见：刷新对话列表、重排这个团队的自动化、通知界面 */
export async function importTeamBundle(teamId: string, bundle: Buffer, trash: (path: string) => Promise<void>): Promise<UnpackResult> {
  const { getDataRoot } = await import('./data-root')
  const result = await unpackTeamData(getDataRoot(), teamId, bundle, trash)
  const { listConversations } = await import('./conversation-service')
  await listConversations()
  const { listTasks } = await import('./task-store')
  const { scheduleTask } = await import('./scheduler')
  for (const task of listTasks({ teamId })) scheduleTask(task)
  const { notifyTeamChanged } = await import('./team-store')
  notifyTeamChanged(teamId)
  return result
}
