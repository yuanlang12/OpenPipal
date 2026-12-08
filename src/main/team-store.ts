/**
 * Team Store —— 团队（界面和提示词里叫「项目」）= 一个 AI 围着一个真实项目干活的地方（设计稿 docs/claude/team-collaboration-design.md §2–§5、§11）。
 * 所有者 2026-12-01 定：项目里没有成员和组长——同一个 AI 在主对话里协调、在每条任务里自己把活做完；不同性质的活开不同的项目。
 *
 * 目录（文件式，有即开启；没有 teams/ 时所有团队代码路径都走不到）：
 *   ~/.openpipal/teams/<id>/
 *     team.md            frontmatter 声明：name / tier / approvers / handoff-budget / thread-model / thread-effort；正文 = 章程（人写）
 *                        老团队里的 lead / members 两行照留不删，读的时候不认
 *     memory/            团队记忆：一事一文件 + MEMORY.md 索引（只把索引进提示词，正文按需 read）
 *     rules/             团队规则（hook 文件，第 3 段接入）
 *     tools/config.json  团队工具边界（与 Pal 同形 AgentToolsConfig：workingDir / mcpServers / disabledTools）
 *     shared/            共享文件夹；没配 workingDir 时就是默认工作目录
 *     mark.json          团队自己的 mark（agent-mark-store 的 'team' 作用域）
 *     channels/<name>/   可选。同一套布局的子集；缺哪个文件就继承团队的（§2.1：频道只收窄不放宽）
 *
 * 团队不是安全边界的替代：所有对话都跑在这台 Mac 上、用这台 Mac 的权限。边界是天花板（tier）+ 规则 + 审批；
 * 团队对话只看得到自己团队的目录（见 pi-security 租户规则）。
 */

import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, type Dirent } from 'fs'
import { cp } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'path'
import { randomUUID } from 'crypto'
import { pickTurnOutputs } from '../shared/turn-outputs'
import { MAX_PARALLEL_THREADS } from '../shared/team-thread'
import { dataPath } from './data-root'
import { parseFrontmatter } from '../shared/frontmatter'
import { readCloudHosts, stopTeamCloudHost, teamCloudState } from './cloud-hosts-store'
import type { AgentToolsConfig } from './agent-workspace-store'

export type TeamTier = 'readonly' | 'auto' | 'full'
const TIER_ORDER: TeamTier[] = ['readonly', 'auto', 'full']
/** 任务的思考深度（team.md `thread-effort`）：off = 不思考，其余是档位 */
export type ThreadEffort = 'off' | 'low' | 'medium' | 'high' | 'max'
const THREAD_EFFORTS: ThreadEffort[] = ['off', 'low', 'medium', 'high', 'max']
const DEFAULT_TIER: TeamTier = 'auto'
/**
 * 团队对话里一轮最多请几次帮手（subagent）（§8 拐杖；team.md `handoff-budget: off` 关掉）。字段名是交接给成员那时候起的，没改。
 * 6 → 16（2026-11-13）："评审做法 → 制作 → 验收 → 返工 → 再验收"一圈就要五次，6 次只够做两版——
 * 实测 sol 团队正好用完 6 / 6 停手，验收员点出的"最简陋三处"一处都没来得及改。它防的是卡住乱派，不该卡住正常的打磨。
 */
export const DEFAULT_HANDOFF_BUDGET = 16
/**
 * 两份 MCP 白名单求交为空时的占位：空数组在 mcp-manager 里表示"全部允许"，
 * 交集为空必须表达成"一个都不许"，所以放一个任何服务器名都撞不上的名字。
 */
export const NO_MCP_SERVERS_SENTINEL = '__openpipal_no_mcp_server__'

// ---- 变更通知：团队目录一动（team.md / 记忆），订阅方（IPC → 左栏、团队面板）当场刷新，不用等话题跑完 ----

type TeamListener = (teamId: string) => void
const teamListeners = new Set<TeamListener>()

export function onTeamChanged(listener: TeamListener): () => void {
  teamListeners.add(listener)
  return () => { teamListeners.delete(listener) }
}

/** 同一个同步段里的多次写（整理引擎一次落三条记忆）合成一次通知：订阅方每次都是整份重拉 */
const pendingTeamChanges = new Set<string>()
function emitTeamChanged(teamId: string): void {
  if (pendingTeamChanges.size === 0) queueMicrotask(flushTeamChanges)
  pendingTeamChanges.add(teamId)
}
/** 团队里别处的状态变了（任务开了 / 做完了 / 标了完成）：同一条通知，订阅方照样整份重拉 */
export function notifyTeamChanged(teamId: string): void {
  emitTeamChanged(teamId)
}
function flushTeamChanges(): void {
  const ids = Array.from(pendingTeamChanges)
  pendingTeamChanges.clear()
  for (const teamId of ids) {
    teamListeners.forEach((listener) => {
      try { listener(teamId) } catch (err) { console.warn('[Team] 变更通知失败:', (err as Error)?.message) }
    })
  }
}

/**
 * 团队停着（所有者 2026-11-15，对照 Claude Projects 的 Pause / Archive，都是整个团队一级的）：
 *   paused   主人按了暂停——正在跑的全停，不开新任务、自动化不触发、不收新消息，直到点「继续」
 *   archived 收起来了——同样什么都不跑，另外不在左栏列（「我的 Pal」里还在，可以恢复）
 * 写在 team.md 的 status 里；没写 = 正常。
 */
export type TeamStatus = 'paused' | 'archived'
const TEAM_STATUSES: TeamStatus[] = ['paused', 'archived']

export interface TeamSummary {
  id: string
  name: string
  tier: TeamTier
  status?: TeamStatus
  /** 搬到了云端电脑上（cloud-hosts-store）：在就停着；'moving' = 正在搬 */
  cloud?: { url: string; ready: boolean } | 'moving'
  channels: string[]
  createdAt: number
  updatedAt: number
}

export interface Team extends TeamSummary {
  /** team.md 原文（frontmatter + 章程），给面板编辑用 */
  teamMd: string
  /** 章程正文（不含 frontmatter） */
  charter: string
  approvers: string[]
  handoffBudget: number | 'off'
  /** 主对话开出来的任务用哪个模型（预设 id）；没写 = 跟主对话一样 */
  threadModel?: string
  /** 任务的思考深度；没写 = 跟主对话一样 */
  threadEffort?: ThreadEffort
  toolsConfig: AgentToolsConfig
  dir: string
  sharedDir: string
  memoryIndex: string
}

/** 一条话题实际生效的团队层：团队 ∩ 频道（频道只收窄） */
export interface TeamScope {
  teamId: string
  channel?: string
  name: string
  tier: TeamTier
  approvers: string[]
  handoffBudget: number | 'off'
  /** 任务的模型与思考深度：只读团队的 team.md（频道里不另写） */
  threadModel?: string
  threadEffort?: ThreadEffort
  workingDir: string
  sharedDir: string
  charters: Array<{ label: string; body: string }>
  memoryIndexes: Array<{ label: string; dir: string; index: string }>
  /** 团队记忆落这里：有频道写频道的，没有写团队的（§6） */
  memoryWriteDir: string
  /** 主人放进资料库的东西（第一层的名字，文件夹带 /）；资料库是空的就没有这一项 */
  library?: { dir: string; names: string[] }
  toolsConfig: AgentToolsConfig
  rulesDirs: string[]
}

const TEAMS_DIR = dataPath('teams')
const ID_RE = /^[\w-]+$/

export function getTeamsRootDir(): string {
  return TEAMS_DIR
}

export function getTeamDir(id: string): string {
  if (!ID_RE.test(id)) throw new Error(`Invalid team id: ${id}`)
  return join(TEAMS_DIR, id)
}

/** 这个 id 是不是一个团队——只看 teams/<id>/team.md 在不在 */
export function isTeamId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id) && existsSync(join(TEAMS_DIR, id, 'team.md'))
}

function isChannelName(name: unknown): name is string {
  return typeof name === 'string' && /^[^/\\.\s][^/\\]{0,63}$/.test(name)
}

// ---- 声明解析 ----

interface Declarations {
  name?: string
  tier?: TeamTier
  approvers?: string[]
  handoffBudget?: number | 'off'
  threadModel?: string
  threadEffort?: ThreadEffort
  status?: TeamStatus
}

function splitList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  return value.split(',').map(s => s.trim()).filter(Boolean)
}

/**
 * frontmatter → 声明；认不出的值一律当没写（与 agent-registry 的 policiesFromFrontmatter 同一态度）。
 * 老团队的 lead / members 不在这里：项目里没有成员和组长了（所有者 2026-12-01），那两行留在文件里、不读
 */
export function declarationsFromFrontmatter(frontmatter: Record<string, string>): Declarations {
  const tierRaw = frontmatter.tier?.trim().toLowerCase()
  const budgetRaw = frontmatter['handoff-budget']?.trim().toLowerCase()
  let handoffBudget: number | 'off' | undefined
  if (budgetRaw === 'off') handoffBudget = 'off'
  else if (budgetRaw) {
    const n = parseInt(budgetRaw, 10)
    if (Number.isFinite(n) && n > 0) handoffBudget = n
  }
  const effortRaw = frontmatter['thread-effort']?.trim().toLowerCase()
  const statusRaw = frontmatter.status?.trim().toLowerCase()
  return {
    ...(statusRaw && (TEAM_STATUSES as string[]).includes(statusRaw) ? { status: statusRaw as TeamStatus } : {}),
    ...(frontmatter.name?.trim() ? { name: frontmatter.name.trim() } : {}),
    ...(tierRaw && (TIER_ORDER as string[]).includes(tierRaw) ? { tier: tierRaw as TeamTier } : {}),
    ...(frontmatter.approvers !== undefined ? { approvers: splitList(frontmatter.approvers) } : {}),
    ...(handoffBudget !== undefined ? { handoffBudget } : {}),
    // 预设被删了的 thread-model 照样读进来：开任务时查不到就当没写（startThread）
    ...(frontmatter['thread-model']?.trim() ? { threadModel: frontmatter['thread-model'].trim() } : {}),
    ...(effortRaw && (THREAD_EFFORTS as string[]).includes(effortRaw) ? { threadEffort: effortRaw as ThreadEffort } : {})
  }
}

function readMd(file: string): { frontmatter: Record<string, string>; body: string; raw: string } | null {
  try {
    const raw = readFileSync(file, 'utf-8')
    return { ...parseFrontmatter(raw), raw }
  } catch {
    return null
  }
}

function readToolsConfigAt(dir: string): AgentToolsConfig | undefined {
  const file = join(dir, 'tools', 'config.json')
  if (!existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'))
    return parsed && typeof parsed === 'object' ? parsed as AgentToolsConfig : undefined
  } catch (err: any) {
    console.warn(`[Team] tools/config.json 解析失败 (${dir}): ${err.message}`)
    return undefined
  }
}

/**
 * 记忆索引在读的时候从文件现算（一事一文件的 frontmatter：description / type），不依赖 MEMORY.md——
 * AI 用 write 工具直接往 memory/ 里放文件，没有任何一处会替它更新 MEMORY.md；现算永远是真的。
 * MEMORY.md 仍由 rebuildTeamMemoryIndex 写一份给人看（Finder 里翻）。
 */
function memoryIndexLines(memoryDir: string): string[] {
  const lines: string[] = []
  for (const f of listFilesAt(memoryDir, n => n.endsWith('.md') && n !== 'MEMORY.md')) {
    try {
      const { frontmatter } = parseFrontmatter(readFileSync(join(memoryDir, f), 'utf-8'))
      const name = f.replace(/\.md$/, '')
      const desc = frontmatter.description?.trim() || name
      const type = frontmatter.type?.trim()
      lines.push(`- [${name}](${f})${type ? ` (${type})` : ''} -- ${desc}`)
    } catch { /* 读不了的文件不进索引 */ }
  }
  return lines
}

function readMemoryIndexAt(dir: string): string {
  return memoryIndexLines(join(dir, 'memory')).join('\n')
}

function statTimes(dir: string): { createdAt: number; updatedAt: number } {
  try {
    const teamMd = statSync(join(dir, 'team.md'))
    const root = statSync(dir)
    return { createdAt: Math.round(root.birthtimeMs || root.ctimeMs), updatedAt: Math.round(teamMd.mtimeMs) }
  } catch {
    const now = Date.now()
    return { createdAt: now, updatedAt: now }
  }
}

// ---- 求交（只收窄不放宽） ----

export function intersectTier(a: TeamTier | undefined, b: TeamTier | undefined): TeamTier {
  const ia = TIER_ORDER.indexOf(a ?? DEFAULT_TIER)
  const ib = TIER_ORDER.indexOf(b ?? DEFAULT_TIER)
  return TIER_ORDER[Math.min(ia < 0 ? 1 : ia, ib < 0 ? 1 : ib)]
}

/**
 * 窄的一方（频道的、Pal 自己的）∩ 边界：禁用工具取并集；MCP 白名单两边都写了取交集（交集为空 = 一个都不许），
 * 只有一边写了就用那一边；工作目录一律用边界的（团队的），边界没写才用窄的一方自己的。
 */
export function intersectToolsConfig(
  narrow: AgentToolsConfig | undefined,
  boundary: AgentToolsConfig | undefined
): AgentToolsConfig {
  const disabled = Array.from(new Set([...(narrow?.disabledTools ?? []), ...(boundary?.disabledTools ?? [])]))
  const a = narrow?.mcpServers ?? []
  const b = boundary?.mcpServers ?? []
  let mcpServers: string[] | undefined
  if (a.length && b.length) {
    const inter = a.filter(s => b.includes(s))
    mcpServers = inter.length ? inter : [NO_MCP_SERVERS_SENTINEL]
  } else if (a.length || b.length) {
    mcpServers = a.length ? a.slice() : b.slice()
  }
  const workingDir = boundary?.workingDir || narrow?.workingDir
  return {
    ...(workingDir ? { workingDir } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(disabled.length ? { disabledTools: disabled } : {})
  }
}

// ---- 读 ----

export function listChannels(teamId: string): string[] {
  const dir = join(getTeamDir(teamId), 'channels')
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isDirectory() && isChannelName(e.name))
      .map(e => e.name)
      .sort()
  } catch {
    return []
  }
}

export function readTeam(id: string): Team | null {
  if (!ID_RE.test(id)) return null
  const dir = join(TEAMS_DIR, id)
  const md = readMd(join(dir, 'team.md'))
  if (!md) return null
  const decl = declarationsFromFrontmatter(md.frontmatter)
  const times = statTimes(dir)
  const sharedDir = join(dir, 'shared')
  return {
    id,
    name: decl.name || id.slice(0, 8),
    tier: decl.tier ?? DEFAULT_TIER,
    ...(decl.status ? { status: decl.status } : {}),
    channels: listChannels(id),
    createdAt: times.createdAt,
    updatedAt: times.updatedAt,
    teamMd: md.raw,
    charter: md.body.trim(),
    approvers: decl.approvers ?? [],
    handoffBudget: decl.handoffBudget ?? DEFAULT_HANDOFF_BUDGET,
    ...(decl.threadModel ? { threadModel: decl.threadModel } : {}),
    ...(decl.threadEffort ? { threadEffort: decl.threadEffort } : {}),
    toolsConfig: readToolsConfigAt(dir) ?? {},
    dir,
    sharedDir,
    memoryIndex: readMemoryIndexAt(dir)
  }
}

export function listTeams(): TeamSummary[] {
  if (!existsSync(TEAMS_DIR)) return []
  const out: TeamSummary[] = []
  const hosts = readCloudHosts()
  for (const entry of readdirSync(TEAMS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ID_RE.test(entry.name)) continue
    const team = readTeam(entry.name)
    if (!team) continue
    const cloud = teamCloudState(team.id, hosts)
    out.push({
      id: team.id, name: team.name, tier: team.tier,
      ...(team.status ? { status: team.status } : {}),
      ...(cloud ? { cloud } : {}),
      channels: team.channels, createdAt: team.createdAt, updatedAt: team.updatedAt
    })
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * 一条话题实际生效的团队层。频道存在就叠上去：tier / approvers / 工具边界只收窄，
 * 章程与记忆索引按"团队 → 频道"顺序拼接（Claude Tag 的 scope 链：窄的补充宽的，不替换）。
 * 团队或频道不存在返回 null（调用方决定报错还是回落）。
 */
export function resolveTeamScope(teamId: string, channel?: string): TeamScope | null {
  const team = readTeam(teamId)
  if (!team) return null
  let tier = team.tier
  let approvers = team.approvers
  let toolsConfig = team.toolsConfig
  let workingDir = team.toolsConfig.workingDir || team.sharedDir
  let sharedDir = team.sharedDir
  let memoryWriteDir = join(team.dir, 'memory')
  const charters = team.charter ? [{ label: team.name, body: team.charter }] : []
  const memoryIndexes = team.memoryIndex ? [{ label: team.name, dir: join(team.dir, 'memory'), index: team.memoryIndex }] : []
  const rulesDirs = [join(team.dir, 'rules')]
  const libraryNames = libraryEntries(teamId).map(entry => entry.isDirectory() ? `${entry.name}/` : entry.name)

  if (channel !== undefined) {
    if (!isChannelName(channel)) return null
    const cdir = join(team.dir, 'channels', channel)
    if (!existsSync(cdir)) return null
    const md = readMd(join(cdir, 'team.md'))
    const decl = md ? declarationsFromFrontmatter(md.frontmatter) : {}
    tier = intersectTier(team.tier, decl.tier)
    if (decl.approvers?.length) approvers = decl.approvers
    const channelTools = readToolsConfigAt(cdir)
    if (channelTools) toolsConfig = intersectToolsConfig(channelTools, team.toolsConfig)
    const channelShared = join(cdir, 'shared')
    if (existsSync(channelShared)) sharedDir = channelShared
    workingDir = channelTools?.workingDir || (existsSync(channelShared) ? channelShared : workingDir)
    memoryWriteDir = join(cdir, 'memory')
    const channelLabel = `${team.name} › ${decl.name || channel}`
    if (md?.body.trim()) charters.push({ label: channelLabel, body: md.body.trim() })
    const idx = readMemoryIndexAt(cdir)
    if (idx) memoryIndexes.push({ label: channelLabel, dir: join(cdir, 'memory'), index: idx })
    rulesDirs.push(join(cdir, 'rules'))
  }

  return {
    teamId,
    ...(channel !== undefined ? { channel } : {}),
    name: team.name,
    tier,
    approvers,
    handoffBudget: team.handoffBudget,
    ...(team.threadModel ? { threadModel: team.threadModel } : {}),
    ...(team.threadEffort ? { threadEffort: team.threadEffort } : {}),
    workingDir,
    sharedDir,
    charters,
    memoryIndexes,
    memoryWriteDir,
    ...(libraryNames.length ? { library: { dir: libraryDirOf(teamId), names: libraryNames } } : {}),
    toolsConfig,
    rulesDirs
  }
}

/** 给检视面板看的全貌：记忆正文、规则 / 共享文件名。所见即磁盘（团队级自动化由 IPC 层从 task-store 拼上） */
export interface TeamDetail extends Team {
  memories: Array<{ name: string; content: string }>
  rules: string[]
  sharedFiles: string[]
  /** 项目的代码仓库：工具边界里的 workingDir 是一个 git 仓库的根时才有；branch = 主人那份现在在哪条分支（不在分支上就是提交号前 7 位） */
  repo?: { dir: string; branch?: string }
}

/** 一个仓库现在检出在哪：只读 .git/HEAD 这个纯文本，不跑 git（仓库配置能让 git 顺带执行命令） */
function repoBranch(dir: string): string | undefined {
  try {
    const head = readFileSync(join(dir, '.git', 'HEAD'), 'utf-8').trim()
    return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : head.slice(0, 7) || undefined
  } catch { return undefined }
}

function listFilesAt(dir: string, filter: (name: string) => boolean = () => true): string[] {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isFile() && !e.name.startsWith('.') && filter(e.name))
      .map(e => e.name)
      .sort()
  } catch {
    return []
  }
}

/** 一个 memory/ 目录里的条目（不含 MEMORY.md 索引）：面板展示与整理引擎判断 update / create 都读这份 */
export function readTeamMemoryEntries(memoryDir: string): Array<{ name: string; content: string }> {
  return listFilesAt(memoryDir, n => n.endsWith('.md') && n !== 'MEMORY.md').map(name => {
    try { return { name: name.replace(/\.md$/, ''), content: readFileSync(join(memoryDir, name), 'utf-8') } } catch { return { name, content: '' } }
  })
}

export function getTeamDetail(id: string): TeamDetail | null {
  const team = readTeam(id)
  if (!team) return null
  return {
    ...team,
    memories: readTeamMemoryEntries(join(team.dir, 'memory')),
    rules: listFilesAt(join(team.dir, 'rules'), n => /\.(ts|js|mjs|cjs)(\.off)?$/.test(n)),
    sharedFiles: listTeamOutputs(id).slice(0, 100).map(file => file.rel),
    ...(team.toolsConfig.workingDir && isRepoRoot(team.toolsConfig.workingDir) ? { repo: { dir: team.toolsConfig.workingDir, branch: repoBranch(team.toolsConfig.workingDir) } } : {})
  }
}

const isRepoRoot = (dir: string): boolean => { try { return lstatSync(join(dir, '.git')).isDirectory() } catch { return false } }

/**
 * 项目的代码仓库 = 工具边界（tools/config.json）里的 workingDir，不另加字段：设了，主对话在仓库里看代码，任务各自建副本（team-repo.ts）；
 * null 清掉，回到共享文件夹。只有人在设置里能改；合不合格（能不能当工作目录、是不是仓库根）由入口先判
 */
export function setTeamWorkingDir(id: string, dir: string | null): void {
  const team = readTeam(id)
  if (!team) throw new Error('项目不存在')
  const { workingDir: _previous, ...rest } = team.toolsConfig
  ensureDir(join(team.dir, 'tools'))
  writeFileSync(join(team.dir, 'tools', 'config.json'), `${JSON.stringify(dir ? { ...rest, workingDir: dir } : rest, null, 2)}\n`, 'utf-8')
  console.log(`[Team] ${team.name} 的代码仓库: ${dir ?? '（不用了）'}`)
  emitTeamChanged(id)
}

export interface TeamOutput { rel: string; size: number; mtime: number; path: string; title?: string }
const TEAM_OUTPUTS_MAX = 300

/** 网页的 <title>（只读开头一小段）；成果卡拿它当名字——"梵高的小镇"比"index.html"好认 */
function htmlTitle(file: string): string | undefined {
  try {
    const fd = openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(4096)
      const head = buffer.toString('utf-8', 0, readSync(fd, buffer, 0, buffer.length, 0))
      return head.match(/<title[^>]*>([^<]{1,80})<\/title>/i)?.[1].trim() || undefined
    } finally { closeSync(fd) }
  } catch { return undefined }
}

/**
 * 共享文件夹里的文件（含子目录；跳过 node_modules 与点开头的），带大小和修改时间。
 * sinceMs / untilMs 给了就只留那段时间里改过的——对话里每一轮的成果卡用（窗口怎么定见 renderer chat/turnOutputs.ts）。
 * within：这条话题是主对话开出来的任务时，只列它自己的任务文件夹（同时在做的别的任务不混进来）。
 * paths：这一轮的工具调用点名写过的文件（绝对路径），不管修改时间都列上，只要文件还在——后面的轮次又改过它，
 * 它也还是这一轮的成果。不在共享文件夹里的，rel 就是绝对路径。
 * outside：主对话用——项目里各任务的文件夹（team-threads taskFoldersOf）。给了就只认共享文件夹里、不在这些文件夹里的：
 * 同时在跑的任务往自己文件夹里写的东西不算主对话的；代码仓库（带 .git 的文件夹，比如主对话克隆下来的）也不走——那是源码，
 * 主对话改代码不出成果卡、不过收尾检查（和编码助手一致）；点名的文件在共享文件夹外面的（主人仓库里改的代码、项目记忆）同样不列。
 * 做活的 AI 爱往 shared/项目名/ 下面放，只列顶层等于看不见。
 */
/** 任务的仓库副本：App 用 git clone --shared 建的，对象借主人的仓库读（team-repo.ts） */
const isRepoCopy = (dir: string): boolean => existsSync(join(dir, '.git', 'objects', 'info', 'alternates'))
const isInside = (dir: string, path: string): boolean => {
  const rel = relative(dir, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}
export function listTeamOutputs(id: string, sinceMs = 0, untilMs = Infinity, paths: readonly string[] = [], within?: string, outside?: readonly string[]): TeamOutput[] {
  const root = readTeam(id)?.sharedDir
  if (!root || !existsSync(root)) return []
  const skipped = (full: string): boolean => !!outside && (outside.some(dir => full === dir || isInside(dir, full)) || existsSync(join(full, '.git')))
  // 点名的文件：往上找到共享文件夹为止，路上哪一层被跳过（任务文件夹、代码仓库）它就不算
  const skippedFile = (full: string): boolean => {
    if (!isInside(root, full)) return true
    for (let dir = dirname(full); isInside(root, dir); dir = dirname(dir)) if (skipped(dir)) return true
    return false
  }
  // within：只看共享文件夹下的这一个子文件夹（一条任务自己的文件夹）；不在共享文件夹里的一律当没给
  const inside = within ? relative(root, within) : ''
  const start = inside && !inside.startsWith('..') && !isAbsolute(inside) ? join(root, inside) : root
  const out: TeamOutput[] = []
  const entryOf = (full: string, size: number, mtime: number): TeamOutput => {
    const rel = relative(root, full)
    const title = /\.html?$/i.test(full) ? htmlTitle(full) : undefined
    // 共享文件夹里的一律用 /：界面按 / 分层，Windows 上也一样
    return { rel: rel.startsWith('..') || isAbsolute(rel) ? full : rel.split(sep).join('/'), size, mtime, path: full, ...(title ? { title } : {}) }
  }
  const walk = (dir: string, depth: number): void => {
    let entries: Dirent[]
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (out.length >= TEAM_OUTPUTS_MAX) return
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      // 任务的仓库副本整个不走：那是源码，不是成果；工具点名写过的文件照样由 paths 带进来
      if (entry.isDirectory()) { if (depth < 6 && !isRepoCopy(full) && !skipped(full)) walk(full, depth + 1); continue }
      if (!entry.isFile()) continue
      try {
        const info = statSync(full)
        if (info.mtimeMs < sinceMs || info.mtimeMs >= untilMs) continue
        out.push(entryOf(full, info.size, info.mtimeMs))
      } catch { /* 刚被删掉的文件不列 */ }
    }
  }
  walk(start, 0)
  const listed = new Set(out.map(file => file.path))
  for (const full of paths) {
    if (listed.has(full) || !isAbsolute(full)) continue
    if (outside && skippedFile(full)) continue
    try {
      const info = statSync(full)
      if (info.isFile()) { out.push(entryOf(full, info.size, info.mtimeMs)); listed.add(full) }
    } catch { /* 已经删掉了：不列 */ }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

/**
 * 「作品」页用：各团队共享文件夹里的成果（哪些算成果和对话里的成果卡同一套规则），过程文件不列。
 * 团队做出来的东西以前只在话题里看得到，「作品」页是空的（2026-11-12 截图）。
 */
export function listTeamDeliverables(): Array<{ name: string; path: string; size: number; updatedAt: number; ext: string; scope: 'team'; workspaceName: string }> {
  return listTeams().flatMap(team => pickTurnOutputs(listTeamOutputs(team.id)).deliverables.map(item => ({
    name: item.name,
    path: item.file.path!,
    size: item.file.size ?? 0,
    updatedAt: item.file.mtime ?? 0,
    ext: (item.file.rel.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase(),
    scope: 'team' as const,
    workspaceName: team.name
  })))
}

/** 团队目录里的一个文件或文件夹的绝对路径；出了团队目录或不存在返回 null（给"用系统程序打开"用） */
export function resolveTeamPath(id: string, relPath: string): string | null {
  const dir = getTeamDir(id)
  if (!existsSync(join(dir, 'team.md'))) return null
  const target = join(dir, relPath)
  const rel = relative(dir, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !existsSync(target)) return null
  return target
}

const TEAM_FILE_PREVIEW_MAX = 200 * 1024

/** 面板预览团队目录里的一个文件：只认团队目录内的普通文件，超 200KB 截断（不给渲染层任意路径读的口子） */
export function readTeamFile(id: string, relPath: string): string | null {
  const dir = getTeamDir(id)
  if (!existsSync(join(dir, 'team.md'))) return null
  const target = join(dir, relPath)
  const rel = relative(dir, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  try {
    const info = statSync(target)
    if (!info.isFile()) return null
    const content = readFileSync(target, 'utf-8')
    return content.length > TEAM_FILE_PREVIEW_MAX ? content.slice(0, TEAM_FILE_PREVIEW_MAX) + '\n…（已截断）' : content
  } catch {
    return null
  }
}

// ---- 写 ----

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

export function renderTeamMd(decl: { name: string; tier?: TeamTier; approvers?: string[] }, charter = ''): string {
  const lines = [
    '---',
    `name: ${decl.name}`,
    `tier: ${decl.tier ?? DEFAULT_TIER}`,
    ...(decl.approvers?.length ? [`approvers: ${decl.approvers.join(', ')}`] : []),
    '---',
    ''
  ]
  return lines.join('\n') + (charter ? charter.trim() + '\n' : '')
}

export function createTeam(data: { name: string; tier?: TeamTier; charter?: string }): Team {
  const name = data.name?.trim()
  if (!name) throw new Error('项目要有名字')
  const id = randomUUID()
  const dir = getTeamDir(id)
  ensureDir(join(dir, 'memory'))
  ensureDir(join(dir, 'shared'))
  ensureDir(join(dir, 'rules'))
  writeFileSync(join(dir, 'team.md'), renderTeamMd({ name, tier: data.tier }, data.charter), 'utf-8')
  console.log(`[Team] 创建: ${name} (${id.slice(0, 8)})`)
  const team = readTeam(id)
  if (!team) throw new Error('项目写入后读不回来')
  emitTeamChanged(id)
  return team
}

export function writeTeamMd(id: string, content: string): void {
  const dir = getTeamDir(id)
  if (!existsSync(join(dir, 'team.md'))) throw new Error(`项目不存在: ${id}`)
  writeFileSync(join(dir, 'team.md'), content, 'utf-8')
  emitTeamChanged(id)
}

// ---- 组建（所有者 2026-09-14 定的：不要弹窗和确认）----

const FOUNDING_TEAM_NAME = '新项目'

/**
 * 组建一个项目（所有者 2026-12-01：不再造组长 Pal，项目里只有一个 AI）。
 *   - 什么都不给（左栏 ＋）：叫「新项目」、章程空着，主人在主对话里聊的过程中用 manage_team 改名、写章程。
 *   - 给了名字 / 章程（普通对话里的 manage_team found）：一次建齐。
 */
export function foundTeam(data: { name?: string; charter?: string } = {}): Team {
  return createTeam({ name: data.name?.trim() || FOUNDING_TEAM_NAME, charter: data.charter })
}

/** 项目还是空的：章程一个字都没写（主对话的提示词与空状态据此换话） */
export function isTeamBlank(scope: Pick<TeamScope, 'charters'>): boolean {
  return scope.charters.every(c => !c.body.trim())
}

export interface TeamMdPatch {
  name?: string
  tier?: TeamTier
  approvers?: string[]
  charter?: string
  /** null = 恢复正常（删掉这一条） */
  status?: TeamStatus | null
}

/** 改 team.md：只动给了的字段，其余 frontmatter（handoff-budget 之类，老团队的 lead / members）原样保留 */
export function updateTeamMd(id: string, patch: TeamMdPatch): Team {
  const team = readTeam(id)
  if (!team) throw new Error(`项目不存在: ${id}`)
  const { frontmatter, body } = parseFrontmatter(team.teamMd)
  const next: Record<string, string> = { ...frontmatter }
  if (patch.name !== undefined) {
    const name = patch.name.trim()
    if (!name) throw new Error('项目名字不能为空')
    next.name = name
  }
  if (patch.tier !== undefined) next.tier = patch.tier
  if (patch.approvers !== undefined) next.approvers = patch.approvers.join(', ')
  if (patch.status) next.status = patch.status
  else if (patch.status === null) delete next.status
  const charter = (patch.charter !== undefined ? patch.charter : body).trim()
  const fm = Object.entries(next).map(([k, v]) => `${k}: ${v}`).join('\n')
  writeTeamMd(id, `---\n${fm}\n---\n\n${charter}${charter ? '\n' : ''}`)
  return readTeam(id)!
}

/**
 * 这个团队现在停着吗（暂停 / 归档）：停着就返回一句给人看的话——各入口（开任务、发跟进、发消息、自动化）拿它当拒绝的理由；没停返回 null。
 * 每一轮都要问一次，所以只读 team.md 的声明，不走 readTeam（那个还要读记忆索引和工具配置）。
 */
export function teamHaltReason(teamId: string | undefined): string | null {
  if (!teamId || !ID_RE.test(teamId)) return null
  const md = readMd(join(TEAMS_DIR, teamId, 'team.md'))
  const decl = md ? declarationsFromFrontmatter(md.frontmatter) : null
  const name = decl?.name || teamId.slice(0, 8)
  // 在云端电脑上（或正在搬）：本机这份一律停着——不看 status，谁把 team.md 的 status 清掉了也一样（要回来走「搬回本机」）
  if (teamCloudState(teamId)) return `项目「${name}」在云端电脑上跑，本机这份停着；要在这台电脑上用，先搬回本机。`
  if (!decl?.status) return null
  return decl.status === 'archived' ? `项目「${name}」已归档，恢复后才能继续。` : `项目「${name}」已暂停，点「继续」后才能接着做。`
}

/** 暂停 / 归档 / 恢复（null）。只改声明；把正在跑的停下来由调用方做（team-threads.stopTeamWork） */
export function setTeamStatus(id: string, status: TeamStatus | null): Team {
  const team = updateTeamMd(id, { status })
  console.log(`[Team] ${status === 'paused' ? '暂停' : status === 'archived' ? '归档' : '恢复'}: ${team.name} (${id.slice(0, 8)})`)
  return team
}

/**
 * 删项目。任务的仓库副本在项目文件夹里：先把副本里没提交的改动在各自的分支上提交成快照、带回主人的仓库，项目文件夹再整个进废纸篓
 * （被忽略的构建产物之类也找得回来）。分支一条不删。
 * trash 由入口给（Electron 的 shell.trashItem，这里不碰 electron）；没给（测试、老调用）时照旧直接删。
 */
export async function deleteTeam(id: string, trash?: (path: string) => Promise<void>): Promise<boolean> {
  const dir = getTeamDir(id)
  if (!existsSync(dir)) return false
  await (await import('./team-repo')).keepTaskRepoWork(id)
  if (trash) await trash(dir)
  else rmSync(dir, { recursive: true, force: true })
  console.log(`[Team] 删除: ${id.slice(0, 8)}`)
  emitTeamChanged(id)
  // 团队共用的那台云电脑一起删掉；后台做，没用过云电脑时只读一下登记文件就返回
  void import('./cloud-computer-manager')
    .then(m => m.releaseCloudComputer({ kind: 'team', id }))
    .catch((error: unknown) => console.warn('[cloud-computer] 回收团队的云电脑失败:', error))
  // 搬到云端电脑上的那台也删掉（连同本机记着的口令）
  void stopTeamCloudHost(id).catch((error: unknown) => console.warn('[cloud-host] 删团队时删云端电脑失败:', error))
  return true
}

/** 写团队记忆：一事一文件，落频道 / 团队的 memory/，并重建 MEMORY.md 索引（与 Pal 记忆同一种格式） */
export function writeTeamMemory(scope: Pick<TeamScope, 'memoryWriteDir' | 'teamId'>, fileName: string, content: string): string {
  const dir = scope.memoryWriteDir
  ensureDir(dir)
  const safe = fileName.replace(/[^\w一-鿿.-]+/g, '-').replace(/^-+|-+$/g, '') || 'note'
  const file = join(dir, safe.endsWith('.md') ? safe : `${safe}.md`)
  writeFileSync(file, content, 'utf-8')
  rebuildTeamMemoryIndex(dir)
  emitTeamChanged(scope.teamId)
  return file
}

export function rebuildTeamMemoryIndex(dir: string): void {
  if (!existsSync(dir)) return
  writeFileSync(join(dir, 'MEMORY.md'), memoryIndexLines(dir).join('\n') + '\n', 'utf-8')
}

// ---- 资料库：主人自己放进来的资料（teams/<id>/library/，有这个文件夹才有这回事） ----

/**
 * 对照 Claude Projects 的 Library（文档原文："the files and folders you added and the files that threads produced"）：
 * 任务做出来的那一半是 shared/ 里的成果（listTeamOutputs），这里是主人自己加的那一半。
 * 放进来的是副本——主人之后在原处改了不会跟过来，要再加一次并选「替换」；隐藏文件、node_modules、符号链接不收。
 * 单独一个文件夹、不放进 shared/：成果卡和「作品」页按 shared/ 扫，放进去会被当成团队做出来的；
 * 团队目录里 AI 只能写 memory/ 与 shared/（pi-security teamWritableRelative），放这里对它天然只读。
 */
export interface LibraryItem { name: string; path: string; dir: boolean; size: number; files: number; mtime: number }
export type LibraryConflictChoice = 'replace' | 'keep' | 'skip'
export interface LibraryAddResult {
  added: string[]
  skipped: string[]
  failed: Array<{ name: string; reason: 'too-big' | 'unsupported' | 'failed' }>
}
/** 一次最多加多少（同 Claude Projects 的上传上限）。拦的是手滑把整个「文稿」拖进来 */
export const LIBRARY_LIMITS = { files: 1000, bytes: 2 * 1024 ** 3 }

const libraryDirOf = (id: string): string => join(getTeamDir(id), 'library')
const libraryKeeps = (name: string): boolean => !name.startsWith('.') && name !== 'node_modules'

/** 资料库第一层有什么（只读目录，不量大小——每一轮拼提示词都要问一次） */
function libraryEntries(id: string): Dirent[] {
  try {
    return readdirSync(libraryDirOf(id), { withFileTypes: true })
      .filter(entry => libraryKeeps(entry.name) && (entry.isFile() || entry.isDirectory()))
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

/** 一个文件 / 文件夹里要收的东西有多少；超过 limit 就不再往下数（只为判"太大"） */
function measureTree(path: string, limit: { files: number; bytes: number }): { files: number; bytes: number } {
  const total = { files: 0, bytes: 0 }
  const walk = (target: string): void => {
    if (total.files > limit.files || total.bytes > limit.bytes) return
    let info
    try { info = lstatSync(target) } catch { return }
    if (info.isFile()) { total.files++; total.bytes += info.size; return }
    if (!info.isDirectory()) return
    let names: string[]
    try { names = readdirSync(target) } catch { return }
    for (const name of names) if (libraryKeeps(name)) walk(join(target, name))
  }
  walk(path)
  return total
}

/** 给界面列：主人放进来的每一项（文件夹算一项，带里面的文件数和合计大小） */
export function listTeamLibrary(id: string): LibraryItem[] {
  if (!isTeamId(id)) return []
  return libraryEntries(id).map(entry => {
    const path = join(libraryDirOf(id), entry.name)
    const { files, bytes } = measureTree(path, { files: Infinity, bytes: Infinity })
    let mtime = 0
    try { mtime = statSync(path).mtimeMs } catch { /* 刚被删掉：照列，下一次重拉就没了 */ }
    return { name: entry.name, path, dir: entry.isDirectory(), size: bytes, files, mtime }
  })
}

const realPathOf = (path: string): string => { try { return realpathSync.native(path) } catch { return path } }

/** 「x.pdf」已经有了、主人选两份都留：照访达的叫法排到「x 2.pdf」 */
function freeLibraryName(dir: string, name: string, isDir: boolean): string {
  const dot = isDir ? -1 : name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  for (let n = 2; ; n++) {
    const candidate = `${stem} ${n}${ext}`
    if (!existsSync(join(dir, candidate))) return candidate
  }
}

/**
 * 把主人挑的文件 / 文件夹复制进资料库。重名时怎么办问 onConflict（界面上是一个系统对话框：替换 / 两份都留 / 跳过）；
 * 被替换掉的那份走 trash（进系统废纸篓，不直接删）。trash 和 onConflict 由调用方给，这里不碰 electron。
 */
export async function addToTeamLibrary(
  id: string,
  sources: readonly string[],
  hooks: { onConflict: (name: string) => Promise<LibraryConflictChoice>; trash: (path: string) => Promise<void>; limits?: { files: number; bytes: number } }
): Promise<LibraryAddResult> {
  const result: LibraryAddResult = { added: [], skipped: [], failed: [] }
  if (!isTeamId(id)) return result
  const dir = libraryDirOf(id)
  const limits = hooks.limits ?? LIBRARY_LIMITS
  const total = { files: 0, bytes: 0 }
  for (const source of sources) {
    const name = basename(source)
    let info
    try { info = lstatSync(source) } catch { result.failed.push({ name, reason: 'failed' }); continue }
    // 资料库里的东西再拖回资料库：不收（不然"替换"会先把源头扔进废纸篓）。按真实路径比——选择框给的路径和这里拼的可能差一层符号链接或大小写
    const inLibrary = relative(realPathOf(dir), realPathOf(source))
    const fromLibrary = !inLibrary.startsWith('..') && !isAbsolute(inLibrary)
    if (!libraryKeeps(name) || fromLibrary || (!info.isFile() && !info.isDirectory())) { result.failed.push({ name, reason: 'unsupported' }); continue }
    const size = measureTree(source, limits)
    if (total.files + size.files > limits.files || total.bytes + size.bytes > limits.bytes) { result.failed.push({ name, reason: 'too-big' }); continue }
    let target = join(dir, name)
    try {
      if (existsSync(target)) {
        const choice = await hooks.onConflict(name)
        if (choice === 'skip') { result.skipped.push(name); continue }
        if (choice === 'replace') await hooks.trash(target)
        else target = join(dir, freeLibraryName(dir, name, info.isDirectory()))
      }
      ensureDir(dir)
      await cp(source, target, {
        recursive: true,
        filter: path => path === source || (libraryKeeps(basename(path)) && !lstatSync(path).isSymbolicLink())
      })
      total.files += size.files
      total.bytes += size.bytes
      result.added.push(basename(target))
    } catch (err) {
      console.warn(`[Team] 往资料库加「${name}」失败:`, (err as Error)?.message)
      result.failed.push({ name, reason: 'failed' })
    }
  }
  if (result.added.length) emitTeamChanged(id)
  return result
}

/** 从资料库拿掉一项（只认第一层的名字）：进系统废纸篓 */
export async function removeFromTeamLibrary(id: string, name: string, trash: (path: string) => Promise<void>): Promise<boolean> {
  if (!isTeamId(id) || !name || name !== basename(name) || !libraryKeeps(name)) return false
  const target = join(libraryDirOf(id), name)
  if (!existsSync(target)) return false
  await trash(target)
  emitTeamChanged(id)
  return true
}

// ---- 人在团队设置里改 / 删团队记忆（对照 Claude Projects："Read, edit, and delete the files in Project settings > Memory"） ----

/** 只认 memory/ 里已有的条目：新记忆由 AI 写（或跟它说"记一下"），这里不新建 */
function teamMemoryFile(id: string, name: string): string | null {
  if (!isTeamId(id)) return null
  const dir = join(getTeamDir(id), 'memory')
  return readTeamMemoryEntries(dir).some(entry => entry.name === name) ? join(dir, `${name}.md`) : null
}

/** 原样写回（frontmatter 也是主人看着改的），索引跟着重建 */
export function saveTeamMemoryEntry(id: string, name: string, content: string): boolean {
  const file = teamMemoryFile(id, name)
  if (!file) return false
  writeFileSync(file, content, 'utf-8')
  rebuildTeamMemoryIndex(join(getTeamDir(id), 'memory'))
  emitTeamChanged(id)
  return true
}

/** 删一条：文件进系统废纸篓，索引跟着重建 */
export async function removeTeamMemoryEntry(id: string, name: string, trash: (path: string) => Promise<void>): Promise<boolean> {
  const file = teamMemoryFile(id, name)
  if (!file) return false
  await trash(file)
  rebuildTeamMemoryIndex(join(getTeamDir(id), 'memory'))
  emitTeamChanged(id)
  return true
}

// ---- 提示词：项目层 ----

/** 频道最近话题的一行（Tier-1 索引：只有标题、时间、产物目录；别的话题的对话记录读不到） */
export interface RecentThread {
  title: string
  updatedAt: number
  outputsDir: string
}

// 三种对话（主对话 / 任务 / 老话题）共用的「做活的人」那几句。所有者 2026-12-05：硬规矩只为安全、边界、成本，外加对所有活都成立的诚实判据；
// "这类活要走哪几步"不写，把事实给模型让它判（design-philosophy.md「硬规则只为安全、边界、成本」）。这里不出现具体活的名字和步骤数，
// tests/unit/team-store.test.ts 有钉子。以前按一道网页小游戏评测题攒的那套（必写完成标准和做法说明、必请验收帮手、照"最简陋的三处"再打磨、
// 至少看两三轮）删了；做网页 / 游戏的手艺在对口技能里（resources/skills/web-game、frontend-design），按需读
const RETRY_LINE = '同一个办法失败两次就别再硬试——换一条路：下载不了就换来源或自己写，某个工具不行就换工具。只有每条路都走不通、或者缺的是只有主人能给的东西（账号、素材、决定），才停下来如实回报卡在哪。每轮请帮手（`subagent`）的次数有上限，工具结果里会告诉你还剩几次。'

/**
 * where：成品放哪（「成果」卡列的就是那里这一轮的东西）；standardIn：可选的 ACCEPTANCE.md 写在哪（收尾检查按同一个位置找，见 team-acceptance.ts）
 * 独立验收的事实出处：arXiv 2610.28667（新上下文的验收比作者自己的测试多抓 11 个错、少抓 1 个）、11-13 游戏题（只交验收帮手验 87.0 对单 AI 78.1）；
 * 代价同一篇论文里每单元中位 12.6 万 token。一轮 3 次是 openpipal-product-tools.ts 的 VERIFIER_MAX_PER_TURN
 */
const workerLines = (where: string, standardIn: string): string[] => [
  '主人要的是结果：按他的原话定高度，他说的每一点都要有着落；做不到或这一版不做的，明说，不悄悄缩小范围。',
  '说"做完了"要有依据：能跑的东西（代码、网页、算出来的数）要真跑过、真打开用过，把看到的结果写进回复；没验的就写没验。',
  // 2026-12-05 两趟真模型：这里原来还有「收尾有检查、没依据会被打回」「改之前先跑一遍留底、改完比前后两份」两句，主对话改代码时光验证就多出 15 次上下的测试运行，
  // token 是默认助手单干的 1.2–1.4 倍、隐藏测试没多过一条。打回时卡关自己会说差什么，不用事先吓它；怎么比是做的人的事
  '怎么验、验多重由你定，事实是：验证也花主人的时间和额度。有尺子的活（有测试、类型检查、数对得上）以尺子为准，量过、对得上就够。没有尺子的（看起来 / 用起来怎么样），做的人看不出自己的盲点——可以用 `subagent`（`profile` 填 `verifier`）请验收帮手：全新上下文，只看成品和主人的原话，会真点真按；评测里它比作者自查多找出问题，代价是每次多几分钟、几万 token 以上；一轮最多请三次，工具结果里会说还剩几次。档位里没有 verifier 时，自己换个角度从头验，并写明「没有独立验收」。',
  '验收帮手每次都是全新上下文，不知道上一轮验过什么：复验时在 `task` 里写清哪些已通过且没再动（带上当时的结论）、这次改了什么。',
  RETRY_LINE,
  `交付的事实：主人看到的是你最后的回复，和回复下面自动列出的「成果」卡——${where}这一轮的成品，点一下用系统默认方式打开（网页是直接双击打开的，没有本地服务、不保证联网；入口页的 \`<title>\` 就是卡上的名字）。回复里讲清做成了什么、依据、没做的，不贴文件清单和本机路径。`,
  '技能清单里有对口的，动手前先读。',
  `活大到一两句话说不清"做到什么算完"时，可以把完成标准写进${standardIn}的 \`ACCEPTANCE.md\`——收尾检查和验收帮手会拿它和主人的原话一起当尺子；主人在它第一行写了「免验收」就不检查。`
]

/** 主对话：每件事自己判在这里做还是开成任务（shared/team-thread.ts）；任务也是你自己做 */
const COORDINATOR_LINES = [
  '这里是项目的主对话：主人把所有事都发到这里，你对每件事的结果负责。',
  `每件事两种做法，由你判断：在这里直接做，或者用 \`team_thread\` 的 start 开成任务。事实是：任务是一条单独的后台对话，由你自己从头做到尾，看不到这条主对话（背景全靠 \`brief\`），有自己的文件夹；几条任务可以同时进行（最多 ${MAX_PARALLEL_THREADS} 条同时跑，多的排队）；开一条要重新读一遍背景，做完汇报会自动发回这里。在这里做，主人就在这里等着，过程也留在这条对话的上下文里。`,
  '一件紧密的活、主人在等着，一般在这里做最省；几块互不依赖、能同时做的，很长、主人不必守着的，要和主人手上的东西隔开的，开任务才划算。主人说"这件开任务""就在这里做""先给我看怎么分"，照他的；他说以后都这样，就记进项目记忆。',
  '对已有任务的补充或返工，用 send 发到那条任务，别另开。`brief` 要写全：主人的原话、要交什么、依据（文件路径与事实）、哪些必须先问主人。',
  '开了任务，就用一两句话告诉主人开了哪几条，然后结束这一轮——不用等，同一件事也别在这里再做一遍。任务做完，汇报会自动发回这里。',
  '收到任务汇报时，拿主人要的东西当尺子：够了，就用几句话把结果告诉主人（做成了什么、哪些没做）——成果他在任务里点得开，不用贴路径；还差的，用 send 发回那条任务说清差什么；卡在只有主人能给的东西上（账号、素材、决定），就问主人，他答了再用 send 转给那条任务。',
  '想知道任务做到哪了用 list，要看某条具体做了什么用 read。主人说某条可以了，用 resolve 把它标成已完成。',
  '主人要定期重复做的事（"每周一早上…""每天下班前…"），用 `manage_task` 的 create 建成项目的自动化（它归项目，不归这条对话）；到点时它的消息发到这条主对话、第一行是「[自动化 · 名字]」——那不是主人在说话，照平常一样处理。',
  '改代码：在这里改 = 直接改主人的工作区（他没提交的改动就在旁边），只改被要求的地方——已有测试的期望值是定下来的约定，不为了通过去改它，也不写只认某条测试的特判；开任务（`repo` 填仓库文件夹）= 任务在自己的副本和分支上改，碰不到主人的仓库，可以同时开几条，做完告诉主人改在哪条分支。主人给的是网址，就先克隆到共享文件夹。',
  // 2026-12-05 出过事：主对话让任务"在副本里把分支合到 main"，任务用 update-ref 挪了主人的 main（设计稿 §14）。现在任务够不着主人的仓库，合并归主对话
  '合并、推送都要主人点头（开头就说过"做完提交到 main"也算）。点了头就由你在主人的仓库里用普通的 `git merge` 合那条任务分支：合之前先看主人的工作区有没有没提交、又会被这次合并碰到的改动，有就先问他。不要让任务去合，也不要用 `update-ref`、`branch -f` 挪分支。',
  '项目自己的事（改名、改章程）在主人跟你聊的时候用 `manage_team`（任务汇报触发的那一轮没有这个工具）。',
  ...workerLines('共享文件夹里（在这里做的活，一件放一个子文件夹）', '那件活的子文件夹')
]

const OWNER_INTRO_LINE = '这条任务是在项目的主对话里开出来的，交给你在这里负责到底。主人把事情发在主对话那边；你在这里看不到主对话，主人也不在这里盯着，要用的背景都在开任务时交来的那段话里。'
const OWNER_ABSENT_LINE = '主人不在这条任务里：方向上的取舍按交来的话和你的最佳判断走，不要停下来等；只有缺的是只有主人能给的东西（账号、素材、必须他拍板的决定），才照交来的话里说的格式停下来回报。'

/** 主对话开出来的一条任务：从头做到尾，做完汇报发回主对话 */
const OWNER_LINES = [OWNER_INTRO_LINE, OWNER_ABSENT_LINE, ...workerLines('任务文件夹里', '任务文件夹')]

/** 改代码仓库的任务多带的几句。和编程 Pal 的规矩同一个意思（roles/coding-role.ts），编程 Pal 自己不动；只有任务带着仓库副本时才出现 */
const repoLines = (repo: { dir: string; branch: string }): string[] => [
  `这条任务是改代码：交付物是分支 ${repo.branch} 上的提交，不是一段说明。只在你的仓库副本 ${repo.dir} 里改和提交，不切到别的分支。`,
  '副本是一个独立的仓库，主人的分支在这里够不着，也推不过去；你的分支每轮跑完由 App 带回主人的仓库。主人要把改动合到 main 或推送出去，就在汇报里写明，由主对话在主人的仓库里合。',
  '动手前先按仓库自己的规矩来（AGENTS.md / CLAUDE.md，没有就看 package.json 的脚本和旁边的同类代码），并把测试和类型检查先跑一遍，失败清单存进任务文件夹；改完再跑，比两份清单的差集，不抽样。',
  '只改被要求的地方。不为了让测试通过去改已有测试的期望值，也不写只认某条测试的特判；做不出通用解就说做不出。',
  '没实际跑过的不写"已验证"。汇报里写清分支、改了哪些文件、前后测试结果、没做的。'
]

/** 老形态的话题（人直接在团队下开的，2026-11-14 之前的主要入口）：主人在场，活同样自己做到底 */
const TOPIC_LINES = [
  '这条话题是主人直接在项目里开的，他在这里跟你聊：活由你自己从头做到尾。',
  '主人在 App 里跟你聊的时候，项目自己的事（改名、改章程）用 `manage_team`；定时跑的话题里没有这个工具。',
  '主人只在两处参与：开头——只有真正该他拍板的方向性取舍才问，一次问完，问不出就按你的最佳判断走；结尾——把成品、逐条验收结果和"这一版没做的"一起交给他验收。中间不要停下来等他，也不要拿范围问题去让他替你缩小工作量。',
  ...workerLines('共享文件夹里', '共享文件夹')
]

/** 提示词里最多点名多少项资料，多的只报总数（要看全自己 ls） */
const LIBRARY_PROMPT_NAMES = 30

/**
 * 项目层提示词：团队对话里跟在默认助手的提示词后面（agent-overrides）。§6 顺序：项目章程 → 频道章程 → 项目记忆索引 → 频道记忆索引。
 * 三种对话，都是同一个 AI（所有者 2026-12-01：项目里没有成员和组长），共用「做活的人」那几句（workerLines）：
 *   coordinator  主对话：每件事自己判在这里做还是开成任务；处理汇报、合并
 *   owner        主对话开出来的任务：把一件活从头做到尾
 *   topic        老形态的话题（人直接在团队下开的）：主人在场，同样自己做到底
 * 只放每次都需要的：章程全文、记忆索引；正文靠 read 按需取。
 */
export function buildTeamPromptLayer(
  scope: TeamScope,
  role: 'coordinator' | 'owner' | 'topic',
  extras: { recentThreads?: RecentThread[]; repo?: { dir: string; branch: string } } = {}
): string {
  const title = scope.channel ? `${scope.name} › ${scope.channel}` : scope.name
  const lines: string[] = [`## 你所在的项目：${title}`]
  if (role === 'coordinator') {
    // 空项目也照主对话的规矩走：只多一段"先把项目聊清楚"
    if (isTeamBlank(scope)) {
      lines.push('项目刚建好，章程还是空的。主人还没说要做什么时，先跟他聊清楚：这个项目是做什么的、东西放在哪、有什么规矩；聊清楚一段就用 `manage_team` 落一段——起名字（rename）、写章程（set_charter），不用等最后一起写。')
    }
    lines.push(...COORDINATOR_LINES)
  } else if (role === 'owner') {
    lines.push(...OWNER_LINES, ...(extras.repo ? repoLines(extras.repo) : []))
  } else {
    lines.push(...TOPIC_LINES)
  }
  lines.push('', '### 工作目录', `项目共用 ${scope.workingDir}；共享文件夹 ${scope.sharedDir}。项目的章程、规则、工具边界只有人在 App 里能改；${extras.repo ? `你的仓库副本是 ${extras.repo.dir}；除了它，你` : '你'}只能写项目的 memory/ 与 shared/。`)
  // 主人放进资料库的东西：只给在哪、叫什么，内容用到时自己去读（资料库是空的就没有这一行）
  if (scope.library?.names.length) {
    const { dir, names } = scope.library
    const shown = names.slice(0, LIBRARY_PROMPT_NAMES).join('、')
    const more = names.length > LIBRARY_PROMPT_NAMES ? ` 等 ${names.length} 项` : ''
    lines.push(`主人放进资料库的参考资料在 ${dir}/（只读）：${shown}${more}。做活用得上时再 read / ls，不用通读；要在它上面改，先复制到你能写的地方。`)
  }
  for (const c of scope.charters) lines.push('', `### 章程：${c.label}`, c.body)
  for (const m of scope.memoryIndexes) {
    lines.push('', `### 项目记忆索引：${m.label}`, `需要细节时 read ${m.dir}/ 下对应文件：`, m.index)
  }
  // 项目记忆怎么写（§6 的卫生规则）：用现成的 write 工具落一事一文件，索引读的时候现算，不用它维护 MEMORY.md
  lines.push(
    '',
    '### 项目记忆怎么写',
    `值得整个项目记住的事（决定 / 约定 / 踩过的坑 / 外部资料）用 write 写成 ${scope.memoryWriteDir}/<一事一名>.md：`,
    '开头 frontmatter 三行 description（一句话）/ type（decision | convention | gotcha | reference）/ modified（今天日期），正文写清是什么、为什么。',
    '先看上面的索引：已有条目就改它，不另开；被纠正过的事把纠正本身记下；代码、git、本话题里已经记着的过程不记；这里项目里的每条对话都看得到，关于某个人的私事不进。'
  )
  if (extras.recentThreads?.length) {
    lines.push('', '### 频道最近话题', '只列标题与产物目录；别的话题的对话记录读不到，产物目录可以 read / ls：')
    for (const th of extras.recentThreads) {
      lines.push(`- ${th.title}（${new Date(th.updatedAt).toISOString().slice(0, 10)}）产物：${th.outputsDir}/`)
    }
  }
  return lines.join('\n')
}
