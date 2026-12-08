import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync, readdirSync } from 'fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { homedir } from 'os'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import { createOAuthProvider, awaitAuthorizationCode, hasPersistedOAuthSession, revokeOAuthSession } from './mcp-oauth'
import { dataPath } from './data-root'
import { getUserMcpConfigPath } from './credential-paths'
import { getSanitizedEnv } from './sandbox-manager'
import { describeMcpToolAnnotations, pickMcpToolAnnotations, type McpToolAnnotations } from './mcp-tool-annotations'
import { normalizeMcpAppCsp, normalizeMcpAppPermissions, type McpAppCsp } from '../shared/mcp-app-csp'
import { fetchRemoteIcon, pickInlineIcon, remoteIconCandidate } from './mcp-icons'
export { pickInlineIcon }

/**
 * MCP server 配置 — 二选一:
 * - stdio (本地子进程): 必填 command,可选 args / env
 * - remote (HTTP streamable): 必填 url,可选 headers(支持 ${ENV_VAR} 替换)
 *   可选 oauth=true → 走完整 OAuth 2.1 + PKCE 流程,token 持久化在 ~/.openpipal/oauth/
 */
export interface McpServerConfig {
  // Stdio transport
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** 子进程工作目录(目前仅插件 stdio server 使用,规范要求默认插件根) */
  cwd?: string
  // Remote HTTP transport
  url?: string
  headers?: Record<string, string>
  oauth?: boolean
}

export interface McpServerStatus {
  name: string
  config: McpServerConfig
  connected: boolean
  toolCount: number
  builtIn: boolean
  error?: string
  /** OAuth 状态(仅当 config.oauth=true 时有意义) */
  oauthState?: 'authorized' | 'needs-auth'
  /** 由 Agent Plugins 插件提供时为插件名——UI 不给删除入口(生命周期随插件) */
  pluginName?: string
  /** server 自己声明的图标（内嵌图片）；没有的界面照图标规范现画 */
  icon?: string
}

/**
 * MCP Apps Extension 中 server 在 tool 的 `_meta.ui` 里声明交互式 UI:
 * - resourceUri: 指向 ui:// 资源,包含可在 iframe 渲染的 HTML
 * - visibility: 谁能调这个工具(model / app)
 * permissions / csp 按规范写在 resources/read 返回的内容项 `_meta.ui` 上(老 server 写在工具上的也认)。
 * 详细协议见 docs/claude/mcp-apps-protocol.md
 */
interface McpToolUiMeta {
  resourceUri: string
  html: string  // 预拉取的 ui:// 资源内容
  permissions?: string[]
  csp?: McpAppCsp
  visibility?: string[]
  /** 声明了导航入口(`_meta["openai/ui"].entrypoints` 含 global):不用 AI 调用,用户能从左栏直接打开 */
  entry?: boolean
}

const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui'
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'

/**
 * 所有连接都声明支持 MCP Apps:按官方 SDK 写的 server 只有看到这条才挂带界面的工具。
 * server 中途增减了工具(`notifications/tools/list_changed`,比如登录后才给的工具、边改边看的应用)
 * 不用重连:SDK 收到通知后自己重新列一遍,这里把那台连接的工具表(含界面资源)换成新的。
 * 连接身份不变,开着的应用页照常用。
 */
function createMcpClient(name: string): Client {
  const client: Client = new Client(
    { name, version: '1.0.0' },
    {
      capabilities: { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
      listChanged: {
        tools: {
          onChanged: (error, tools) => {
            if (error || !tools) return
            void refreshServerTools(client, tools)
          }
        }
      }
    }
  )
  return client
}

async function refreshServerTools(client: Client, tools: any[]): Promise<void> {
  // 还在连的那一刻(工具表还没登记)不用管:连接流程自己会列一遍
  const before = servers.find(s => s.client === client)
  if (!before) return
  try {
    const toolInfos = await loadToolInfos(client, tools, before.name, await isOfflineView(before.pluginName))
    const server = servers.find(s => s.client === client)
    if (!server) return
    server.tools = toolInfos
    saveOnDemandCache(server)
    console.log(`[MCP] ${server.name} 的工具变了,现在是: ${toolInfos.map(t => t.name).join(', ')}`)
    notifyMcpServersUpdated()
  } catch (err) {
    console.warn(`[MCP] ${before.name} 工具表刷新失败,沿用原来的:`, err)
  }
}

type ResourceContentItem = { uri?: string; mimeType?: string; text?: unknown; blob?: unknown; _meta?: any }

/** 取 UI 资源的 HTML 与内容项上的 `_meta.ui`(规范要求 text 或 base64 blob 二选一) */
function pickUiResource(contents: unknown): { html: string; meta?: Record<string, unknown> } | null {
  const items = (Array.isArray(contents) ? contents : []) as ResourceContentItem[]
  const html = items.map((c) => typeof c.text === 'string'
    ? c.text
    : typeof c.blob === 'string' ? Buffer.from(c.blob, 'base64').toString('utf8') : '').join('')
  if (!html) return null
  const meta = items.find((c) => c._meta?.ui && typeof c._meta.ui === 'object')?._meta.ui
  return { html, meta }
}

/**
 * 导航入口(`_meta["openai/ui"].entrypoints`,OpenAI 定、Claude 采用)。规范里有 global / thread / file 三种,
 * 这里只认 global(主导航里整页打开);另两种接的时候在这一处加。
 */
function hasGlobalEntrypoint(meta: any): boolean {
  const entrypoints = meta?.['openai/ui']?.entrypoints
  return Array.isArray(entrypoints) && entrypoints.some((e: any) => e?.type === 'global')
}

/** tools/list → McpToolInfo,带界面的工具顺手把 UI 资源拉下来(同一资源只拉一次) */
/**
 * Pal 做的应用，界面一律不联网：它在资源上声明的联网名单（csp）不认，按最严的那份默认策略来。
 * 后端关在沙箱里上不了外网，界面要是能照自己的声明往外连，沙箱那一半就白关了——
 * 应用里的数据能经界面发出去，而域名是模型写的、没人看过。要查网上的东西，走应用自己的 Pal。
 */
async function isOfflineView(pluginName: string | undefined): Promise<boolean> {
  return !!pluginName && (await import('./plugin-manager')).isBuiltAppPlugin(pluginName)
}

async function loadToolInfos(client: Client, tools: any[], logLabel: string, offlineView = false): Promise<McpToolInfo[]> {
  const resources = new Map<string, Promise<{ html: string; meta?: Record<string, unknown> } | null>>()
  const toolInfos: McpToolInfo[] = []
  for (const t of tools) {
    const title = typeof t.title === 'string' ? t.title : typeof t.annotations?.title === 'string' ? t.annotations.title : ''
    const icon = pickInlineIcon(t.icons)
    const info: McpToolInfo = {
      name: t.name,
      ...(title ? { title: title.slice(0, 120) } : {}),
      ...(icon ? { icon } : {}),
      description: t.description || '',
      inputSchema: (t.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} },
      annotations: pickMcpToolAnnotations(t.annotations)
    }
    const meta = t._meta
    const uiMeta = meta?.ui && typeof meta.ui === 'object' ? meta.ui : undefined
    // 规范的嵌套写法优先;`ui/resourceUri` 是已废弃的扁平写法,宿主仍须兼容
    const resourceUri = typeof uiMeta?.resourceUri === 'string' ? uiMeta.resourceUri
      : typeof meta?.['ui/resourceUri'] === 'string' ? meta['ui/resourceUri'] : ''
    const visibility = Array.isArray(uiMeta?.visibility)
      ? uiMeta.visibility.filter((v: unknown) => v === 'model' || v === 'app')
      : undefined
    if (resourceUri) {
      if (!resources.has(resourceUri)) {
        resources.set(resourceUri, client.readResource({ uri: resourceUri }).then(r => pickUiResource(r.contents)))
      }
      try {
        const resource = await resources.get(resourceUri)!
        if (resource) {
          info.ui = {
            resourceUri,
            html: resource.html,
            permissions: normalizeMcpAppPermissions(resource.meta?.permissions ?? uiMeta?.permissions),
            csp: offlineView ? undefined : normalizeMcpAppCsp(resource.meta?.csp ?? uiMeta?.csp),
            visibility,
            // 声明了 global 入口、资源是 ui:// 就算。入口是用户自己点开的,所以不看 visibility
            // (OpenAI 规范原文:作为入口打开时忽略 visibility;Claude 更严,要求模型也能调——取宽的那个)
            ...(hasGlobalEntrypoint(meta) && resourceUri.startsWith('ui://') ? { entry: true } : {})
          }
        }
      } catch (err) {
        console.warn(`[MCP] ${logLabel}.${t.name} UI resource 拉取失败:`, err)
      }
    } else if (visibility) {
      info.ui = { resourceUri: '', html: '', visibility }
    }
    toolInfos.push(info)
  }
  return toolInfos
}

interface McpToolInfo {
  name: string
  /** 给人看的名字(MCP 的 tool.title);左栏和插件页用,没有就用 name */
  title?: string
  /** 工具自己声明的图标(内嵌图片);应用图标先用它,没有再用 server 的 */
  icon?: string
  description: string
  inputSchema: Record<string, unknown>
  ui?: McpToolUiMeta
  /** 服务器在 tools/list 里自述的副作用形状；风险分级与 tools.describe 都用它 */
  annotations?: McpToolAnnotations
}

interface ConnectedServer {
  /** Opaque per-connection identity. Reconnect/replacement always gets a new value. */
  connectionId: string
  name: string
  config: McpServerConfig
  builtIn: boolean
  /** 按需起停的后端（onDemand）此刻没在跑时是 null；其余 server 一直有。要用连接走 withClient，别直接拿 */
  client: Client | null
  transport: Transport | null
  tools: McpToolInfo[]
  /** server 自己声明的图标（连上时取一次：后端没在跑时左栏也要画得出来） */
  serverIcon?: string
  /** 按需起停：Pal 做的应用的后端。开窗不起，用到才起，闲了就关（见 withClient / wakeServer） */
  onDemand?: { cacheFile: string; waking: Promise<Client> | null; busy: number; idleTimer: ReturnType<typeof setTimeout> | null }
  /**
   * 仅当该 server 由 ACP client 通过 session/new.mcpServers 临时注入时填充。
   * 全局 server（mcp-servers.json / 用户配置）此字段为 undefined。
   * consumer 函数传入相同 sessionId 才能看到这些 server——桌面端正常路径
   * 不传 sessionId，因此对 ACP 注入完全无感（默认可选 opt-in）。
   */
  sessionId?: string
  /** 由 Agent Plugins 插件提供时为插件名 */
  pluginName?: string
}

const servers: ConnectedServer[] = []

/** 同名工具的归属次序:自带的 → 用户加的 → 插件带的 → 某条会话临时注入的 */
function serverRank(server: ConnectedServer): number {
  return server.sessionId ? 3 : server.builtIn ? 0 : server.pluginName ? 2 : 1
}
const failedServers: { name: string; config: McpServerConfig; builtIn: boolean; error: string; pluginName?: string }[] = []

/** 该 server 在给定 sessionId 上下文下是否可见。全局 server 永远可见。 */
function isVisible(server: ConnectedServer, sessionId?: string): boolean {
  if (!server.sessionId) return true
  return sessionId !== undefined && server.sessionId === sessionId
}

/** 全局 + 当前 session 的 server 视图（保持插入顺序）。 */
function visibleServers(sessionId?: string): ConnectedServer[] {
  return servers.filter(s => isVisible(s, sessionId))
}

/**
 * Final MCP resolution scope. Discovery is not an authorization boundary, so
 * every describe/UI/call path must apply this scope again immediately before
 * selecting a connected server.
 */
export interface McpToolAccessScope {
  /** Empty/undefined preserves the historical "all visible servers" behavior. */
  serverFilter?: readonly string[]
  /** Exact server selected from tools.search(); avoids first-match ambiguity. */
  serverName?: string
  /** Exact connected-server identity; reconnects/replacements never retain it. */
  serverBinding?: string
  /** Hide tools whose MCP Apps visibility is app-only. */
  modelVisibleOnly?: boolean
}

function isModelVisibleTool(tool: McpToolInfo): boolean {
  const visibility = tool.ui?.visibility || []
  return !visibility.includes('app') || visibility.includes('model')
}

function scopedVisibleServers(
  sessionId?: string,
  scope: McpToolAccessScope = {}
): ConnectedServer[] {
  const allowed = scope.serverFilter && scope.serverFilter.length > 0
    ? new Set(scope.serverFilter)
    : null
  return visibleServers(sessionId).filter((server) => (
    (!allowed || allowed.has(server.name))
    && (!scope.serverName || server.name === scope.serverName)
    && (!scope.serverBinding || server.connectionId === scope.serverBinding)
  ))
}

function resolveMcpTool(
  toolName: string,
  sessionId?: string,
  scope: McpToolAccessScope = {}
): { server: ConnectedServer; tool: McpToolInfo } | null {
  for (const server of scopedVisibleServers(sessionId, scope)) {
    const tool = server.tools.find((candidate) => candidate.name === toolName)
    if (!tool) continue
    if (scope.modelVisibleOnly && !isModelVisibleTool(tool)) continue
    return { server, tool }
  }
  return null
}

export interface McpToolServerIdentity {
  serverName: string
  serverBinding: string
  /** 该工具的注解（有才带）——授权前就在手上，不用再查一次 */
  annotations?: McpToolAnnotations
}

/** Resolve the exact connected-server identity used before authorization. */
export function resolveMcpToolServerIdentity(
  toolName: string,
  sessionId?: string,
  scope: McpToolAccessScope = {}
): McpToolServerIdentity | null {
  const resolved = resolveMcpTool(toolName, sessionId, scope)
  return resolved ? {
    serverName: resolved.server.name,
    serverBinding: resolved.server.connectionId,
    ...(resolved.tool.annotations ? { annotations: resolved.tool.annotations } : {})
  } : null
}

/** Backward-compatible name projection for non-capability callers. */
export function resolveMcpToolServerName(
  toolName: string,
  sessionId?: string,
  scope: McpToolAccessScope = {}
): string | null {
  return resolveMcpToolServerIdentity(toolName, sessionId, scope)?.serverName || null
}

function loadConfig(): Record<string, McpServerConfig> {
  const configPath = app.isPackaged
    ? join(process.resourcesPath, 'mcp-servers.json')
    : join(__dirname, '../../mcp-servers.json')
  try {
    return JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch {
    return {}
  }
}

function resolveEnv(env: Record<string, string>): Record<string, string> {
  const resolved: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    // 空值时从 process.env 读取（.env 文件已通过 dotenv 加载）
    resolved[key] = value || process.env[key] || ''
  }
  return resolved
}

/**
 * 解析 headers 里的 ${VAR} 占位符为 process.env.VAR。
 * 例:{ Authorization: "Bearer ${GITHUB_PAT}" } → { Authorization: "Bearer <实际值>" }
 * 未定义的环境变量替换为空字符串。
 */
function resolveHeaders(headers: Record<string, string>): Record<string, string> {
  const resolved: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    resolved[key] = value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/gi, (_, name) => process.env[name] || '')
  }
  return resolved
}

function isRemoteConfig(config: McpServerConfig): boolean {
  return typeof config.url === 'string' && config.url.length > 0
}

function isOAuthConfig(config: McpServerConfig): boolean {
  return isRemoteConfig(config) && config.oauth === true
}

/**
 * 构造 transport。
 * @param config server 配置
 * @param serverName OAuth 模式下必填,用于绑定持久化 session 文件
 * @param allowOAuthRedirect true=允许打开外部浏览器(用户主动 Connect 时);false=禁止(启动期)
 */
/**
 * hostSecrets = 这份配置是不是用户自己写的（自带的、用户在「工具」里加的）。是的话配置里点名的环境变量 / `${VAR}`
 * 可以取宿主的值——那是用户明说要给的；插件带来的、外部应用随会话带来的不行，写什么就是什么。
 */
function createTransport(
  config: McpServerConfig,
  serverName?: string,
  allowOAuthRedirect = false,
  hostSecrets = true,
  /** 宿主额外交给这个进程的环境变量（插件带了 Pal 时：怎么找到这个 App、用哪把钥匙） */
  extraEnv: Record<string, string> = {}
): Transport {
  if (isRemoteConfig(config)) {
    const headers = hostSecrets ? resolveHeaders(config.headers || {}) : { ...(config.headers || {}) }
    const opts: any = {}
    if (Object.keys(headers).length > 0) opts.requestInit = { headers }
    if (isOAuthConfig(config)) {
      if (!serverName) throw new Error('OAuth transport 需要 serverName 用于持久化 session')
      opts.authProvider = createOAuthProvider(serverName, { allowRedirect: allowOAuthRedirect })
    }
    return new StreamableHTTPClientTransport(new URL(config.url!), opts)
  }
  // Stdio fallback。子进程拿到的是滤掉密钥的环境（PATH、HOME、代理这些照给）：主进程自己的环境里有模型的 key
  // （setApiKeyEnv 写进去的）和开发时 dotenv 读进来的口令，原样继承等于把它们交给每一个装进来的 server
  // （2026-11-25 探针：fixture server 里读得到 OPENAI_API_KEY）。server 要用的密钥在配置的 env 里点名。
  const resolvedEnv = hostSecrets ? resolveEnv(config.env || {}) : { ...(config.env || {}) }
  return new StdioClientTransport({
    command: config.command!,
    args: config.args || [],
    env: { ...getSanitizedEnv(), ...resolvedEnv, ...extraEnv } as Record<string, string>,
    ...(config.cwd ? { cwd: config.cwd } : {})
  })
}

function loadUserConfig(): Record<string, McpServerConfig> {
  const p = getUserMcpConfigPath()
  if (!existsSync(p)) return {}
  try { return JSON.parse(readFileSync(p, 'utf-8')) } catch { return {} }
}

function saveUserConfig(config: Record<string, McpServerConfig>): void {
  const dir = dirname(getUserMcpConfigPath())
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(getUserMcpConfigPath(), JSON.stringify(config, null, 2), 'utf-8')
}

async function connectServer(
  name: string,
  serverConfig: McpServerConfig,
  builtIn: boolean,
  opts: { allowOAuthRedirect?: boolean; pluginName?: string } = {}
): Promise<void> {
  // OAuth server 启动期一律 short-circuit —— 连接需要读 token(safeStorage 同步解密钥匙串)，
  // 钥匙串弹授权框会把主线程锁死(实案：整 App 冻结)。钥匙串只允许在用户主动点
  // "授权/连接"(allowOAuthRedirect=true，用户在场、弹框是预期交互)时被访问。
  if (isOAuthConfig(serverConfig) && !opts.allowOAuthRedirect) {
    const hasSaved = hasPersistedOAuthSession(name)
    failedServers.push({
      name, config: serverConfig, builtIn,
      error: hasSaved
        ? '已保存授权会话——在 Tools Hub 点 "授权/连接" 恢复(启动期不自动访问钥匙串)'
        : '需要 OAuth 授权(在 Tools Hub 点 "授权" 完成)'
    })
    console.log(`[MCP] ${name} 跳过自动连接 — ${hasSaved ? '已有会话,等用户主动连接' : '等待用户 OAuth 授权'}`)
    return
  }
  try {
    const { client, transport, tools: toolInfos } = await openConnection(name, serverConfig, opts)
    const kind = isRemoteConfig(serverConfig) ? 'remote' : 'stdio'
    const cacheFile = await onDemandCacheFile(opts.pluginName)
    const server: ConnectedServer = {
      connectionId: randomUUID(), name, config: serverConfig, builtIn, client, transport, tools: toolInfos, pluginName: opts.pluginName,
      serverIcon: pickInlineIcon((client.getServerVersion() as any)?.icons),
      ...(cacheFile ? { onDemand: { cacheFile, waking: null, busy: 0, idleTimer: null } } : {})
    }
    servers.push(server)
    adoptRemoteIcon(server, (client.getServerVersion() as any)?.icons)
    // 启动时三批是同时连的,先连上的先进数组;而同名工具是「先匹配到谁算谁」——
    // 所以按来源排回原来的次序(排序是稳定的,同一来源内还是先连上的在前)
    servers.sort((a, b) => serverRank(a) - serverRank(b))
    const uiCount = toolInfos.filter(t => t.ui?.resourceUri).length
    const uiSuffix = uiCount > 0 ? ` (${uiCount} 个带 UI)` : ''
    console.log(`[MCP] ${name} 已连接 (${kind})${uiSuffix}，工具: ${toolInfos.map((t) => t.name).join(', ')}`)
    if (server.onDemand) {
      // 按需起停的：把工具表和界面存下来（下次开窗不用起它），没人用就关
      watchOnDemandClient(server, client)
      saveOnDemandCache(server)
      armIdle(server)
    }
    // server 可能额外提供 skill:// resources,同步到磁盘供 skill-manager 加载
    await syncMcpSkillsToDisk(name, client)
  } catch (err) {
    // OAuth 启动期 redirect 被禁(OAUTH_NON_INTERACTIVE)→ 标记 needs-auth,不当作硬错
    if (isOAuthConfig(serverConfig) && String(err).includes('OAUTH_NON_INTERACTIVE')) {
      failedServers.push({ name, config: serverConfig, builtIn, error: '需要重新授权(token 失效)' })
      console.log(`[MCP] ${name} OAuth token 已失效,等待用户重新授权`)
      return
    }
    console.error(`[MCP] ${name} 连接失败:`, err)
    failedServers.push({ name, config: serverConfig, builtIn, error: String(err), pluginName: opts.pluginName })
  }
}

/** 起一条连接并把工具表（含界面资源）拉下来。没成就把起了一半的进程关掉再抛 */
async function openConnection(
  name: string,
  serverConfig: McpServerConfig,
  opts: { allowOAuthRedirect?: boolean; pluginName?: string; timeoutMs?: number } = {}
): Promise<{ client: Client; transport: Transport; tools: McpToolInfo[] }> {
  const client = createMcpClient(`openpipal-${name}`)
  // 插件的 server 实际怎么起（Pal 做的应用要包进沙箱、换成自带的运行时）；起不了就抛错
  const launchConfig = opts.pluginName && pluginServerLauncher ? await pluginServerLauncher(opts.pluginName, serverConfig) : serverConfig
  const transport = createTransport(
    launchConfig, name, opts.allowOAuthRedirect === true, !opts.pluginName,
    opts.pluginName && pluginServerEnv ? pluginServerEnv(opts.pluginName) : {}
  )
  const request = opts.timeoutMs ? { timeout: opts.timeoutMs } : undefined
  connectingTransports.add(transport)
  try {
    await client.connect(transport, request)
    const { tools } = await client.listTools(undefined, request)
    return { client, transport, tools: await loadToolInfos(client, tools, name, await isOfflineView(opts.pluginName)) }
  } catch (err) {
    void client.close().catch(() => undefined)
    throw err
  } finally {
    connectingTransports.delete(transport)
  }
}

// ---- 按需起停（Pal 做的应用的后端）----
//
// 一个应用一个后端进程是本地 MCP 的通行做法，重的是「装了就一直开着」：一份样板后端常驻约 25 MB（2026-11-26 实测），
// 装二十个就是五百兆。所以这类后端开窗不起：工具表、界面、图标用上次连上时存下的那份（应用照常出现在左栏、AI 照常看得到它的工具），
// 界面或 AI 真的调到它才起（约 0.1–0.3 秒），闲够 ON_DEMAND_IDLE_MS 没人调就关。进程自己退了（崩了）下次用到再起。
// 前提是后端不在内存里留状态——「做应用」的样板和技能就是这么写的。别处装来的 server 没有这个约定，照旧常驻。
// 连接身份（connectionId）跨起停不变：包没换，开着的应用页不用作废；更新 / 重装走 reloadPluginMcpServers，那里才换。

const ON_DEMAND_CACHE = '.app-cache.json'
const ON_DEMAND_IDLE_MS = Number(process.env.OPENPIPAL_APP_IDLE_MS) || 5 * 60_000

type OnDemandCacheEntry = { tools: McpToolInfo[]; views: Record<string, string>; serverIcon?: string }
type OnDemandCacheFile = { host: string; servers: Record<string, OnDemandCacheEntry> }

/** 这个插件的后端是不是按需起停的；是就返回它的缓存文件（放在已装目录里：更新时整个目录换掉，缓存跟着作废；那里模型改不了） */
async function onDemandCacheFile(pluginName: string | undefined): Promise<string | null> {
  if (!pluginName) return null
  const plugins = await import('./plugin-manager')
  return plugins.isBuiltAppPlugin(pluginName) ? join(plugins.getPluginsRootDir(), pluginName, ON_DEMAND_CACHE) : null
}

/** 缓存只认同一版 App 写的：工具表的形状是这份代码定的，App 升级后头一次开窗各连一遍重新存 */
function readOnDemandCacheFile(file: string): OnDemandCacheFile {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'))
    if (parsed?.host === hostVersion() && parsed.servers && typeof parsed.servers === 'object') return parsed
  } catch { /* 没有 / 读不了：当没存过 */ }
  return { host: hostVersion(), servers: {} }
}

function hostVersion(): string {
  try { return app.getVersion() } catch { return 'dev' }
}

function saveOnDemandCache(server: ConnectedServer): void {
  if (!server.onDemand) return
  // 同一张界面常被好几个工具引用（六百来 KB）：界面单存一份，工具上只留地址
  const views: Record<string, string> = {}
  const tools = server.tools.map(tool => {
    if (!tool.ui?.html) return tool
    views[tool.ui.resourceUri] = tool.ui.html
    return { ...tool, ui: { ...tool.ui, html: '' } }
  })
  const entry: OnDemandCacheEntry = { tools, views, ...(server.serverIcon ? { serverIcon: server.serverIcon } : {}) }
  try {
    const file = readOnDemandCacheFile(server.onDemand.cacheFile)
    if (JSON.stringify(file.servers[server.name]) === JSON.stringify(entry)) return
    file.servers[server.name] = entry
    writeFileSync(`${server.onDemand.cacheFile}.tmp`, JSON.stringify(file), 'utf-8')
    renameSync(`${server.onDemand.cacheFile}.tmp`, server.onDemand.cacheFile)
  } catch (err) {
    // 存不下只是下次开窗要真连一遍，不影响现在用
    console.warn(`[MCP] ${server.name} 的工具表没存下来:`, err)
  }
}

/** 开窗时：有存下的工具表就直接登记，不起进程。没有（刚升级 App、缓存坏了）返回 false，调用方照常去连 */
function registerDormantServer(name: string, config: McpServerConfig, pluginName: string, cacheFile: string): boolean {
  const cached = readOnDemandCacheFile(cacheFile).servers[name]
  if (!cached || !Array.isArray(cached.tools)) return false
  const tools = cached.tools.map(tool => tool.ui?.resourceUri && cached.views?.[tool.ui.resourceUri]
    ? { ...tool, ui: { ...tool.ui, html: cached.views[tool.ui.resourceUri] } }
    : tool)
  servers.push({
    connectionId: randomUUID(), name, config, builtIn: false, client: null, transport: null, tools, pluginName,
    ...(cached.serverIcon ? { serverIcon: cached.serverIcon } : {}),
    onDemand: { cacheFile, waking: null, busy: 0, idleTimer: null }
  })
  servers.sort((a, b) => serverRank(a) - serverRank(b))
  console.log(`[MCP] ${name} 已登记（用到才起），工具: ${tools.map(t => t.name).join(', ')}`)
  return true
}

/** 进程自己退了（崩了、被杀了）：记成没在跑，下次用到再起。我们自己关的那次先把 client 清掉了，不会进这里 */
function watchOnDemandClient(server: ConnectedServer, client: Client): void {
  client.onclose = () => {
    if (server.client !== client) return
    server.client = null
    server.transport = null
    console.warn(`[MCP] ${server.name} 的后端退出了，下次用到再起`)
  }
}

function wakeServer(server: ConnectedServer): Promise<Client> {
  const state = server.onDemand!
  state.waking ??= (async () => {
    const startedAt = Date.now()
    const live = await openConnection(server.name, server.config, { pluginName: server.pluginName, timeoutMs: MCP_CONNECT_TIMEOUT_MS })
    if (!servers.includes(server)) {
      // 起的这一会儿里它被更新 / 卸载了：这条连接没人要
      void live.client.close().catch(() => undefined)
      throw new Error('这个应用刚被更新或卸载了，重新打开一次')
    }
    server.client = live.client
    server.transport = live.transport
    server.tools = live.tools
    server.serverIcon = pickInlineIcon((live.client.getServerVersion() as any)?.icons)
    watchOnDemandClient(server, live.client)
    saveOnDemandCache(server)
    console.log(`[MCP] ${server.name} 用到了，后端已起（${Date.now() - startedAt} 毫秒）`)
    return live.client
  })().finally(() => { state.waking = null })
  return state.waking
}

function armIdle(server: ConnectedServer): void {
  const state = server.onDemand!
  if (state.idleTimer) clearTimeout(state.idleTimer)
  state.idleTimer = setTimeout(() => {
    state.idleTimer = null
    const client = server.client
    if (state.busy > 0 || !client) return
    server.client = null
    server.transport = null
    console.log(`[MCP] ${server.name} 闲了 ${Math.round(ON_DEMAND_IDLE_MS / 1000)} 秒，后端先关掉，用到再起`)
    void client.close().catch(() => undefined)
  }, ON_DEMAND_IDLE_MS)
  // 不为了这只表拦着 App 退出
  state.idleTimer.unref?.()
}

/**
 * 用一台 server 的连接干一件事。按需起停的：没在跑就先起，干活期间不关，干完重新计闲。
 * 所有要和 server 说话的地方都走这里——直接拿 server.client 会在它睡着时扑空。
 */
async function withClient<T>(server: ConnectedServer, run: (client: Client) => Promise<T>): Promise<T> {
  const state = server.onDemand
  if (!state) return run(server.client!)
  state.busy += 1
  if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null }
  try {
    let client = server.client
    if (!client) {
      try { client = await wakeServer(server) } catch (err) {
        throw new Error(`这个应用的后端没起来：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return await run(client)
  } finally {
    state.busy -= 1
    if (state.busy === 0 && servers.includes(server)) armIdle(server)
  }
}

/** 把一台 server 从手里放掉时关它的连接（没在跑的按需后端没有连接可关） */
async function closeServer(server: ConnectedServer): Promise<void> {
  if (server.onDemand?.idleTimer) { clearTimeout(server.onDemand.idleTimer); server.onDemand.idleTimer = null }
  const client = server.client
  server.client = null
  server.transport = null
  try { await client?.close() } catch { /* 已经断了 */ }
}

// 正在连、还没进 servers 的连接。stdio server 一 connect 进程就已经起来了，退出时这些也得关——
// 不然 App 走了它们还留在后台（2026-11-21 装机版实撞：启动头两秒就退出，留下 `npm exec mcp-deepwiki` 孤儿进程）。
const connectingTransports = new Set<Transport>()
// shutdownMcp 每跑一次 +1：正在分批连接的 initMcpServers 据此收手，不再起下一批
let shutdownCount = 0

const MCP_CONNECT_TIMEOUT_MS = 8000

// 插件的 server 启动时宿主多给的环境变量由启动代码塞进来（app-principal.ts 的 appServerEnv）：
// 这里不直接引它，免得连接管理拖上 Pal / 插件 / 适配器那一串
let pluginServerEnv: ((pluginName: string) => Record<string, string>) | null = null

export function setPluginServerEnvProvider(provider: (pluginName: string) => Record<string, string>): void {
  pluginServerEnv = provider
}

// 同一种接缝：插件的 server 起之前，让启动代码有机会改它的启动方式（built-apps.ts 的 builtAppLaunch）
let pluginServerLauncher: ((pluginName: string, config: McpServerConfig) => Promise<McpServerConfig>) | null = null

export function setPluginServerLauncher(launcher: (pluginName: string, config: McpServerConfig) => Promise<McpServerConfig>): void {
  pluginServerLauncher = launcher
}

type McpServersUpdatedCallback = (status: McpServerStatus[]) => void
let mcpServersUpdatedCallback: McpServersUpdatedCallback | null = null

/**
 * 注册"MCP server 状态变化"回调——每个 server 连接完成(成败都算)后触发一次，
 * 供 index.ts 转发给 renderer(渐进就绪推送)。仿照 window-tracker 的 onStatusChange 模式。
 */
export function onMcpServersUpdated(callback: McpServersUpdatedCallback): void {
  mcpServersUpdatedCallback = callback
}

function notifyMcpServersUpdated(): void {
  mcpServersUpdatedCallback?.(getMcpServerStatus())
}

/**
 * server 的图标给的是网址（没给内嵌图片）时：连上后在后台取一次、存在本机，取到了再推一次列表。
 * 不挡连接——图标晚一点出来没关系，界面先照图标规范现画一个。
 * Pal 做的应用不取：它们关在沙箱里不联网，图标网址是模型写的，替它去取等于给它开了一条往外带数据的路。
 */
function adoptRemoteIcon(server: ConnectedServer, icons: unknown): void {
  if (server.serverIcon || server.sessionId) return
  const url = remoteIconCandidate(icons, isRemoteConfig(server.config) ? server.config.url : undefined)
  if (!url) return
  void (async () => {
    if (server.pluginName && (await import('./plugin-manager')).isBuiltAppPlugin(server.pluginName)) return
    const icon = await fetchRemoteIcon(url)
    if (!icon || !servers.includes(server)) return
    server.serverIcon = icon
    notifyMcpServersUpdated()
  })().catch(() => undefined)
}

/**
 * 给单个 connectServer 调用包一层超时——防止某个 server 卡死拖慢启动/并行批次。
 * connectServer 自身从不 reject(内部已 try/catch 兜底)，这里 catch 到的只会是超时，
 * 按现有失败路径记录日志，不向上抛穿。
 */
async function connectServerWithTimeout(
  name: string,
  serverConfig: McpServerConfig,
  builtIn: boolean,
  opts: { pluginName?: string } = {}
): Promise<void> {
  try {
    await Promise.race([
      connectServer(name, serverConfig, builtIn, opts),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`连接超时(${MCP_CONNECT_TIMEOUT_MS}ms)`)), MCP_CONNECT_TIMEOUT_MS)
      )
    ])
  } catch (err) {
    console.error(`[MCP] ${name} 连接超时:`, err)
    failedServers.push({ name, config: serverConfig, builtIn, error: String(err), pluginName: opts.pluginName })
  } finally {
    notifyMcpServersUpdated()
  }
}

/**
 * 用户主动触发 OAuth 授权流程 — 打开浏览器,等回调,把 server 转为已连接状态。
 * 调用约定:UI 确保该 server 已存在配置(在 mcp-servers.json 中)。
 */
export async function authorizeMcpServer(name: string): Promise<{ ok: boolean; error?: string }> {
  // 找到该 server 的配置 — 既可能在已连接,也可能在 failed,也可能两边都有
  const builtInConfig = loadConfig()
  const userConfig = loadUserConfig()
  const config = userConfig[name] || builtInConfig[name]
  const builtIn = name in builtInConfig
  if (!config) return { ok: false, error: `server "${name}" 配置不存在` }
  if (!isOAuthConfig(config)) return { ok: false, error: `server "${name}" 未启用 OAuth(config.oauth ≠ true)` }

  // 把任何残留的失败/连接状态清掉,准备重连
  const fidx = failedServers.findIndex(f => f.name === name)
  if (fidx !== -1) failedServers.splice(fidx, 1)
  const sidx = servers.findIndex(s => s.name === name)
  if (sidx !== -1) {
    await closeServer(servers[sidx])
    servers.splice(sidx, 1)
  }

  // 触发交互式 connect — SDK 会:
  //  1. 调 provider.redirectToAuthorization → 打开浏览器(allowRedirect=true)
  //  2. 抛 UnauthorizedError
  // 我们捕获后等回调 code,调 transport.finishAuth(code),再次 connect
  let client: Client | null = null
  let transport: ReturnType<typeof createTransport> | null = null
  try {
    client = createMcpClient(`openpipal-${name}`)
    transport = createTransport(config, name, true)
    try {
      await client.connect(transport)
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) throw err
      // 浏览器已打开,等用户授权完成
      const code = await awaitAuthorizationCode()
      // SDK 在 transport 上挂载了 finishAuth 方法
      await (transport as any).finishAuth(code)
      // 重建 client + transport,带新 token 重连
      try { await client.close() } catch {}
      client = createMcpClient(`openpipal-${name}`)
      transport = createTransport(config, name, true)
      await client.connect(transport)
    }

    // 连接成功 — 完成 tool listing + skill 同步,登记到 servers
    const { tools } = await client.listTools()
    const toolInfos = await loadToolInfos(client, tools, name)
    const server: ConnectedServer = { connectionId: randomUUID(), name, config, builtIn, client, transport, tools: toolInfos, serverIcon: pickInlineIcon((client.getServerVersion() as any)?.icons) }
    servers.push(server)
    adoptRemoteIcon(server, (client.getServerVersion() as any)?.icons)
    console.log(`[MCP] ${name} OAuth 授权完成,工具: ${tools.map(t => t.name).join(', ')}`)
    await syncMcpSkillsToDisk(name, client)
    return { ok: true }
  } catch (err) {
    if (client) { try { await client.close() } catch {} }
    const msg = String(err)
    failedServers.push({ name, config, builtIn, error: msg })
    return { ok: false, error: msg }
  }
}

/** 撤销某 server 的 OAuth 授权 — 删 token + 清连接状态 */
export async function revokeMcpServerAuth(name: string): Promise<void> {
  const sidx = servers.findIndex(s => s.name === name)
  if (sidx !== -1) {
    await closeServer(servers[sidx])
    servers.splice(sidx, 1)
  }
  const fidx = failedServers.findIndex(f => f.name === name)
  if (fidx !== -1) failedServers.splice(fidx, 1)
  revokeOAuthSession(name)
  // 不重连 — 用户下次主动 authorize 时再走完整流程
  failedServers.push({ name, config: loadUserConfig()[name] || loadConfig()[name] || {}, builtIn: name in loadConfig(), error: '已撤销授权' })
}

// ---- Suggested Skills from MCP server ----
// 约定:server 暴露 uri 以 skill:// 开头的 resource,内容为 SKILL.md(YAML frontmatter + Markdown)
// 写入 ~/.openpipal/skills/_mcp/<serverName>/<skillName>/SKILL.md,由 skill-manager 统一扫描

function getMcpSkillsRootDir(): string {
  return dataPath('skills', '_mcp')
}

function isSafeMcpSkillPathSegment(segment: string): boolean {
  return segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !segment.includes('/')
    && !segment.includes('\\')
    && !segment.includes('\0')
}

function getMcpServerSkillsDir(serverName: string): string | null {
  if (!isSafeMcpSkillPathSegment(serverName)) return null
  return join(getMcpSkillsRootDir(), serverName)
}

/**
 * Resolve a server-provided skill:// URI to its only permitted write target.
 * Decode before validating so encoded dot segments and separators cannot turn
 * into traversal after a later URL/filesystem interpretation.
 */
export function resolveMcpSkillResourceTarget(serverName: string, uri: string): string | null {
  const serverDir = getMcpServerSkillsDir(serverName)
  if (!serverDir || !uri.startsWith('skill://')) return null

  const rawSegments = uri.slice('skill://'.length).split('/')
  if (rawSegments.length === 0 || rawSegments.some((segment) => segment.length === 0)) return null

  let segments: string[]
  try {
    segments = rawSegments.map((segment) => decodeURIComponent(segment))
  } catch {
    return null
  }
  if (segments.some((segment) => !isSafeMcpSkillPathSegment(segment))) return null
  if (segments.length === 1) segments.push('SKILL.md')

  const targetPath = resolve(serverDir, ...segments)
  const relativeTarget = relative(serverDir, targetPath)
  if (
    relativeTarget.length === 0
    || isAbsolute(relativeTarget)
    || relativeTarget === '..'
    || relativeTarget.startsWith(`..${sep}`)
  ) return null
  return targetPath
}

/** 列出所有 MCP 提供的 skill 目录,供 skill-manager 注入 loadSkills() 的 skillPaths */
export function listMcpSkillDirs(): string[] {
  const root = getMcpSkillsRootDir()
  if (!existsSync(root)) return []
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(root, e.name))
  } catch {
    return []
  }
}

async function syncMcpSkillsToDisk(serverName: string, client: Client): Promise<void> {
  const serverDir = getMcpServerSkillsDir(serverName)
  if (!serverDir) {
    console.warn(`[MCP] ${serverName} 的名称不能安全映射为 suggested skill 目录,跳过同步`)
    return
  }
  // 每次同步前清空该 server 的 skill 目录,避免残留已下线的 skill
  if (existsSync(serverDir)) {
    try { rmSync(serverDir, { recursive: true, force: true }) } catch {}
  }

  let resources: { uri: string; mimeType?: string; name?: string }[] = []
  try {
    const res = await client.listResources()
    resources = (res.resources || []) as typeof resources
  } catch {
    // server 不支持 resources/list — 这是可选能力,静默跳过
    return
  }

  const skillResources = resources.filter((r) => r.uri?.startsWith('skill://'))
  if (skillResources.length === 0) return

  let writtenCount = 0
  for (const r of skillResources) {
    const targetPath = resolveMcpSkillResourceTarget(serverName, r.uri)
    if (!targetPath) {
      console.warn(`[MCP] ${serverName} 拒绝不安全的 skill resource URI: ${r.uri}`)
      continue
    }

    try {
      const read = await client.readResource({ uri: r.uri })
      const content = (read.contents || [])
        .filter((c): c is { type?: string; text: string; uri: string; mimeType?: string } => typeof (c as { text?: unknown }).text === 'string')
        .map((c) => c.text)
        .join('')
      if (!content) continue

      mkdirSync(dirname(targetPath), { recursive: true })
      writeFileSync(targetPath, content, 'utf-8')
      writtenCount++
    } catch (err) {
      console.warn(`[MCP] ${serverName} 读取 skill resource ${r.uri} 失败:`, err)
    }
  }

  if (writtenCount > 0) {
    console.log(`[MCP] ${serverName} 同步 ${writtenCount} 个 suggested skill 到 ${serverDir}`)
  }
}

let initRunning = 0

export async function initMcpServers(): Promise<void> {
  initRunning += 1
  try {
    await connectConfiguredServers()
  } finally {
    initRunning -= 1
    // 最后一台连完时上面的标记还亮着:再报一次,界面才知道「还在连」已经结束
    notifyMcpServersUpdated()
  }
}

/**
 * 三批 server（自带的、用户加的、插件带的）同时连，谁先连上谁先能用。
 * 以前是一批连完才起下一批：自带那批里只要有一台慢（最长等满 8 秒超时），用户自己加的 server 和钉在左栏的应用
 * 就得跟着干等（2026-11-25 真机量到：用户加的本地 server 自己 1 秒内能连上，却在开窗 7.1 秒后才可用）。
 * 同名的归属不变：自带的占了名字，用户加的同名那条不连；数组里的先后也不变（见 serverRank）。
 */
async function connectConfiguredServers(): Promise<void> {
  const startedAt = shutdownCount
  const tasks: Promise<void>[] = []
  // 这一轮已经有主的名字（含这一轮之前就在的：先 add 了一台、init 才跑到）
  const taken = new Set<string>([...servers.map(s => s.name), ...failedServers.map(f => f.name)])

  // 内置 servers（来自 app bundle 的 mcp-servers.json）
  for (const [name, serverConfig] of Object.entries(loadConfig())) {
    taken.add(name)
    // stdio server 如果声明了 env 但全部值都空,跳过(防止无凭证连接失败刷屏)
    // remote server 的凭证在 headers 里走 ${VAR} 占位符,空值由 server 侧返回 401 处理
    if (!isRemoteConfig(serverConfig)) {
      const resolvedEnv = resolveEnv(serverConfig.env || {})
      const envVals = Object.values(resolvedEnv)
      if (envVals.length > 0 && envVals.every((v) => !v)) {
        console.log(`[MCP] 跳过 ${name}: 未配置凭证，请在 .env 中设置`)
        failedServers.push({ name, config: serverConfig, builtIn: true, error: '未配置凭证' })
        notifyMcpServersUpdated()
        continue
      }
    }
    tasks.push(connectServerWithTimeout(name, serverConfig, true))
  }

  // 用户添加的 servers（来自数据目录的 mcp-servers.json）
  for (const [name, serverConfig] of Object.entries(loadUserConfig())) {
    if (taken.has(name)) continue
    taken.add(name)
    tasks.push(connectServerWithTimeout(name, serverConfig, false))
  }

  // Agent Plugins 插件声明的 servers(mcp.json)——名字自带 `<plugin>:` 前缀,天然与上两批隔离;
  // 单个 server 失败不影响其他组件(规范失败边界),生命周期随插件启停/卸载走 reloadMcpServers
  const { getPluginMcpServers } = await import('./plugin-manager')
  if (shutdownCount === startedAt) {
    for (const entry of getPluginMcpServers()) {
      if (taken.has(entry.name)) continue
      taken.add(entry.name)
      tasks.push((async () => {
        // Pal 做的应用：有上次存下的工具表就只登记、不起进程（用到才起）；没有才真连一遍
        const cacheFile = await onDemandCacheFile(entry.pluginName)
        if (cacheFile && shutdownCount === startedAt && registerDormantServer(entry.name, entry.config, entry.pluginName, cacheFile)) {
          notifyMcpServersUpdated()
          return
        }
        await connectServerWithTimeout(entry.name, entry.config, false, { pluginName: entry.pluginName })
      })())
    }
  }
  await Promise.allSettled(tasks)
}

// 递归解析 $ref 并清除 LLM API 不支持的 JSON Schema 关键字
function resolveRefs(schema: Record<string, unknown>): Record<string, unknown> {
  // 先提取顶层 $defs
  const defs = (schema['$defs'] || schema['definitions']) as Record<string, unknown> | undefined
  return _resolve(schema, defs || {})
}

function _resolve(node: unknown, defs: Record<string, unknown>, expanding: ReadonlySet<string> = new Set()): any {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((item) => _resolve(item, defs, expanding))

  const obj = node as Record<string, unknown>

  // 解析 $ref
  if (typeof obj['$ref'] === 'string') {
    const ref = obj['$ref'] as string
    const refName = ref.replace('#/$defs/', '').replace('#/definitions/', '')
    const resolved = defs[refName]
    // 自引用的 schema（树形结构很常见）展开不完——再次遇到正在展开的 ref 时给宽松类型，否则栈溢出
    if (expanding.has(refName)) return { type: 'object', description: `(recursive ref: ${refName})` }
    if (resolved && typeof resolved === 'object') {
      return _resolve({ ...(resolved as Record<string, unknown>) }, defs, new Set(expanding).add(refName))
    }
    // 无法解析的 $ref，替换为宽松类型
    return { type: 'string', description: `(ref: ${refName})` }
  }

  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    // 跳过 LLM API 不支持的关键字
    if (key === '$defs' || key === 'definitions' || key === '$schema') continue
    cleaned[key] = _resolve(value, defs, expanding)
  }
  return cleaned
}

export function getMcpTools(
  sessionId?: string,
  scope: McpToolAccessScope = {}
): { name: string; description: string; parameters: Record<string, unknown> }[] {
  const result: { name: string; description: string; parameters: Record<string, unknown> }[] = []
  for (const server of scopedVisibleServers(sessionId, scope)) {
    for (const tool of server.tools) {
      if (scope.modelVisibleOnly && !isModelVisibleTool(tool)) continue
      result.push({
        name: tool.name,
        description: tool.description,
        parameters: resolveRefs(tool.inputSchema)
      })
    }
  }
  return result
}

/** 从 MCP ContentBlock 数组里把所有 text block 拼成字符串 — 跨多处复用 */
export function extractTextFromContentBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  const texts: string[] = []
  for (const item of blocks) {
    if (item?.type === 'text' && typeof item.text === 'string') texts.push(item.text)
  }
  return texts.join('\n')
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  const error = new Error(
    typeof signal.reason === 'string' && signal.reason.length > 0
      ? signal.reason
      : 'Operation aborted'
  )
  error.name = 'AbortError'
  return error
}

function throwIfSignalAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal)
}

/** MCP 工具结果里的一张图片（ContentBlock type:"image"）：base64 数据 + MIME 类型 */
export interface McpToolImage {
  mimeType: string
  data: string
}

/**
 * 调用 MCP 工具，返回结果里的文字。
 *
 * 传了 `imagesOut` 时，结果里的图片块按原顺序放进去交给调用方（由它决定给不给模型看），
 * 返回的文字里不再含图片：工具只回图片时返回空串，而不是把 base64 整段当文字倒出来。
 * 不传时行为不变。
 */
export async function callMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  sessionId?: string,
  signal?: AbortSignal,
  scope: McpToolAccessScope = {},
  imagesOut?: McpToolImage[]
): Promise<string> {
  throwIfSignalAborted(signal)
  const resolved = resolveMcpTool(toolName, sessionId, scope)
  if (!resolved) return `工具 ${toolName} 未找到`

  throwIfSignalAborted(signal)
  const result = await withClient(resolved.server, client => client.callTool(
    { name: toolName, arguments: args },
    undefined,
    longCallOptions(signal)
  ))
  throwIfSignalAborted(signal)
  const blocks: any[] = Array.isArray(result.content) ? result.content : []
  const isImage = (block: any): boolean => block?.type === 'image' && typeof block.data === 'string'
  if (!imagesOut || !blocks.some(isImage)) {
    return extractTextFromContentBlocks(result.content) || JSON.stringify(result.content)
  }
  for (const block of blocks.filter(isImage)) {
    imagesOut.push({ mimeType: typeof block.mimeType === 'string' ? block.mimeType : '', data: block.data })
  }
  const rest = blocks.filter(block => !isImage(block))
  return extractTextFromContentBlocks(rest) || (rest.length > 0 ? JSON.stringify(rest) : '')
}

/**
 * 结构化版本 — 同时返回 MCP tool result 的 content(ContentBlock 数组,人/图)
 * 和 structuredContent(typed object,程序读)。MCP Apps 协议把这两个字段都传给
 * iframe 的 ui/notifications/tool-result,Budget Allocator 等应用主要用 structuredContent。
 */
export async function callMcpToolStructured(
  toolName: string,
  args: Record<string, unknown>,
  sessionId?: string,
  signal?: AbortSignal,
  scope: McpToolAccessScope = {}
): Promise<{ content: any[]; structuredContent?: any } | null> {
  throwIfSignalAborted(signal)
  const resolved = resolveMcpTool(toolName, sessionId, scope)
  if (!resolved) return null
  throwIfSignalAborted(signal)
  const result = await withClient(resolved.server, client => client.callTool(
    { name: toolName, arguments: args },
    undefined,
    longCallOptions(signal)
  )) as any
  throwIfSignalAborted(signal)
  return {
    content: Array.isArray(result.content) ? result.content : [],
    structuredContent: result.structuredContent
  }
}

function resolveBoundMcpServer(
  serverBinding: string,
  serverName: string,
  sessionId?: string
): ConnectedServer | null {
  return servers.find(server => (
    server.connectionId === serverBinding
    && server.name === serverName
    && isVisible(server, sessionId)
  )) || null
}

/** Whether an opaque connection identity is currently visible in one session view. */
export function isMcpServerBindingVisible(
  serverBinding: string,
  serverName: string,
  sessionId?: string
): boolean {
  return !!resolveBoundMcpServer(serverBinding, serverName, sessionId)
}

/**
 * Check membership against the exact connection that produced an MCP App
 * view. Server names are not identities: different sessions may use the same
 * name, and reconnecting a server must not inherit an earlier view's grant.
 */
export function isMcpToolFromBoundServer(
  serverBinding: string,
  serverName: string,
  toolName: string,
  sessionId?: string
): boolean {
  const server = resolveBoundMcpServer(serverBinding, serverName, sessionId)
  return !!server?.tools.some(tool => tool.name === toolName)
}

/** 精确绑定的那台 server 上该工具的注解（MCP Apps 反向调用授权前用） */
export function getBoundMcpToolAnnotations(
  serverBinding: string,
  serverName: string,
  toolName: string,
  sessionId?: string
): McpToolAnnotations | undefined {
  const server = resolveBoundMcpServer(serverBinding, serverName, sessionId)
  return server?.tools.find(tool => tool.name === toolName)?.annotations
}

/**
 * Exact-bound structured sink for MCP Apps reverse calls. The lookup and call
 * use one ConnectedServer object, so global/session same-name servers and a
 * replacement connection cannot be selected by a fresh name-only search.
 */
export async function callMcpToolStructuredFromBoundServer(
  serverBinding: string,
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
  sessionId?: string,
  /** 界面要了进度就把 server 报的进度转给它;界面取消(或页面关了)就把这次调用掐掉 */
  hooks: { signal?: AbortSignal; onProgress?: (progress: McpCallProgress) => void } = {}
): Promise<{ content: any[]; structuredContent?: any; isError?: boolean } | null> {
  const server = resolveBoundMcpServer(serverBinding, serverName, sessionId)
  if (!server?.tools.some(tool => tool.name === toolName)) return null
  // 界面上的按钮可能触发几分钟的活(比如背后是一个 Pal)
  const result = await withClient(server, client => client.callTool(
    { name: toolName, arguments: args }, undefined, longCallOptions(hooks.signal, hooks.onProgress)
  )) as any
  return {
    content: Array.isArray(result.content) ? result.content : [],
    structuredContent: result.structuredContent,
    ...(result.isError === true ? { isError: true } : {})
  }
}

const MCP_CALL_MAX_TOTAL_MS = 15 * 60_000

/**
 * 工具调用等多久:server 只要还在报进度(notifications/progress)就继续等,静默超过 SDK 默认的 60 秒才算超时,
 * 总时长封顶 15 分钟。AI 发起的和界面发起的同一个等法——以前 AI 发起的不要进度,
 * 任何超过 60 秒的工具都必定超时(2026-11-25 探针:65 秒的工具在第 60 秒报 -32001 Request timed out)。
 * 不报进度的 server 行为不变,仍是 60 秒。
 */
function longCallOptions(signal?: AbortSignal, onProgress?: (progress: McpCallProgress) => void): {
  signal?: AbortSignal; onprogress: (progress: McpCallProgress) => void; resetTimeoutOnProgress: true; maxTotalTimeout: number
} {
  return {
    ...(signal ? { signal } : {}),
    onprogress: progress => { onProgress?.(progress) },
    resetTimeoutOnProgress: true,
    maxTotalTimeout: MCP_CALL_MAX_TOTAL_MS
  }
}

/** server 报的一次进度(MCP 的 notifications/progress):做到哪了、总共多少、一句说明(应用常用它一段段送文字) */
export interface McpCallProgress { progress: number; total?: number; message?: string }

export interface McpAppSummary {
  /** `<server>::<tool>`:跨重连稳定(连接身份每次都换),钉住、计次都按它 */
  id: string
  serverName: string
  toolName: string
  title: string
  description: string
  /** 能不能不经 AI 直接打开(声明了导航入口) */
  entry: boolean
  /** 内嵌图标(data: URI):工具声明的优先,其次 server 的;都没有界面自己画一个字块 */
  icon?: string
  /** 此刻那条连接的身份:server 重连后会变,界面据此知道手里那一页已经过期 */
  serverBinding: string
  pluginName?: string
}

export function mcpAppId(serverName: string, toolName: string): string {
  return `${serverName}::${toolName}`
}

/** 已连上的(全局)server 里所有带界面的工具:模型能调的,或声明了入口的;会话临时注入的 server 不算 */
export function listMcpApps(): McpAppSummary[] {
  const apps: McpAppSummary[] = []
  for (const server of servers) {
    if (server.sessionId) continue
    for (const tool of server.tools) {
      if (!tool.ui?.resourceUri || !tool.ui.html || !(isModelVisibleTool(tool) || tool.ui.entry)) continue
      const icon = tool.icon || server.serverIcon
      apps.push({
        id: mcpAppId(server.name, tool.name),
        serverName: server.name,
        toolName: tool.name,
        title: tool.title || tool.name,
        description: tool.description,
        entry: tool.ui.entry === true,
        ...(icon ? { icon } : {}),
        serverBinding: server.connectionId,
        ...(server.pluginName ? { pluginName: server.pluginName } : {})
      })
    }
  }
  return apps
}

/** 启动 / 重载时那几批连接还没跑完:此刻没连上的 server 是「还在连」,不是「连不上」 */
export function isMcpInitializing(): boolean {
  return initRunning > 0
}

/** 某台(全局)server 没连上的原因;连着或压根没配置都返回 undefined */
export function getMcpServerFailure(name: string): string | undefined {
  return failedServers.find(f => f.name === name)?.error
}

/** 按 id 找到此刻那台连接和工具的界面声明(只认声明了入口的) */
export function resolveMcpAppEntry(id: string): (McpToolUiMeta & {
  serverName: string; serverBinding: string; toolName: string; title: string; annotations?: McpToolAnnotations
}) | null {
  for (const server of servers) {
    if (server.sessionId) continue
    for (const tool of server.tools) {
      if (mcpAppId(server.name, tool.name) !== id || !tool.ui?.entry || !tool.ui.html) continue
      return {
        ...tool.ui,
        serverName: server.name,
        serverBinding: server.connectionId,
        toolName: tool.name,
        title: tool.title || tool.name,
        ...(tool.annotations ? { annotations: tool.annotations } : {})
      }
    }
  }
  return null
}

/** 界面里的 resources/read:只读产生这个界面的那台 server */
export async function readMcpResourceFromBoundServer(
  serverBinding: string,
  serverName: string,
  uri: string,
  sessionId?: string
): Promise<{ contents: any[] } | null> {
  const server = resolveBoundMcpServer(serverBinding, serverName, sessionId)
  if (!server) return null
  const result = await withClient(server, client => client.readResource({ uri }))
  return { contents: Array.isArray(result.contents) ? result.contents : [] }
}

/** 界面里的 tools/list:同一台 server 上界面能调的工具(visibility 含 app,缺省两边都能调) */
export function listMcpToolsFromBoundServer(
  serverBinding: string,
  serverName: string,
  sessionId?: string
): Array<{ name: string; description: string; inputSchema: Record<string, unknown>; annotations?: McpToolAnnotations }> | null {
  const server = resolveBoundMcpServer(serverBinding, serverName, sessionId)
  if (!server) return null
  return server.tools
    .filter(tool => !tool.ui?.visibility?.length || tool.ui.visibility.includes('app'))
    .map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.annotations ? { annotations: tool.annotations } : {})
    }))
}

export function isMcpTool(name: string, sessionId?: string): boolean {
  return visibleServers(sessionId).some((s) => s.tools.some((t) => t.name === name))
}

/** 返回某个 MCP 工具的 UI metadata(若声明了 MCP Apps Extension)。pi-mcp-bridge 用于在 call 后触发 artifact 创建 */
export function getMcpToolUi(
  toolName: string,
  sessionId?: string,
  scope: McpToolAccessScope = {}
): (McpToolUiMeta & { serverName: string; serverBinding: string; toolName: string }) | null {
  const resolved = resolveMcpTool(toolName, sessionId, scope)
  if (resolved?.tool.ui?.resourceUri && resolved.tool.ui.html) {
    return {
      ...resolved.tool.ui,
      serverName: resolved.server.name,
      serverBinding: resolved.server.connectionId,
      toolName
    }
  }
  return null
}

// ---- ToolSearch: 渐进式工具披露 ----

interface McpToolMatch {
  name: string
  server: string
  description: string
  inputSchema: Record<string, unknown>
}

/**
 * 关键词搜索可用的 MCP 工具。
 * 匹配工具名（权重 3）、server 名（权重 2）、描述（权重 1）。
 */
export function searchMcpTools(query: string, maxResults = 5, serverFilter?: string[], skipSchema = false, sessionId?: string): McpToolMatch[] {
  const filteredServers = scopedVisibleServers(sessionId, {
    serverFilter,
    modelVisibleOnly: true
  })
  const buildMatch = (s: ConnectedServer, t: ConnectedServer['tools'][0]): McpToolMatch => ({
    name: t.name, server: s.name, description: t.description,
    inputSchema: skipSchema ? {} : resolveRefs(t.inputSchema)
  })

  const keywords = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (keywords.length === 0) {
    const all: McpToolMatch[] = []
    for (const s of filteredServers) {
      for (const t of s.tools) {
        if (!isModelVisibleTool(t)) continue
        all.push(buildMatch(s, t))
      }
    }
    return all.slice(0, maxResults)
  }

  const scored: { tool: McpToolMatch; score: number }[] = []
  for (const s of filteredServers) {
    for (const t of s.tools) {
      if (!isModelVisibleTool(t)) continue
      const nameLower = t.name.toLowerCase()
      const descLower = (t.description || '').toLowerCase()
      const serverLower = s.name.toLowerCase()
      let score = 0
      for (const kw of keywords) {
        if (nameLower.includes(kw)) score += 3
        if (serverLower.includes(kw)) score += 2
        if (descLower.includes(kw)) score += 1
      }
      if (score > 0) scored.push({ tool: buildMatch(s, t), score })
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults)
    .map(s => s.tool)
}

/**
 * 格式化单个 MCP 工具的 schema 为 TypeScript 风格描述。
 * 用于 mcp_execute 沙箱内的 tools.describe() 返回值。
 */
export function describeMcpTool(
  toolName: string,
  sessionId?: string,
  scope: McpToolAccessScope = {}
): string | null {
  const resolved = resolveMcpTool(toolName, sessionId, scope)
  if (resolved) {
    const { server, tool } = resolved

    const schema = resolveRefs(tool.inputSchema)
    const props = (schema.properties || {}) as Record<string, any>
    const required = new Set((schema.required as string[]) || [])

    const params = Object.entries(props).map(([name, prop]) => {
      const type = prop.type || 'any'
      const req = required.has(name) ? '' : '?'
      const desc = prop.description ? ` // ${prop.description}` : ''
      return `  ${name}${req}: ${type}${desc}`
    }).join('\n')

    const sideEffects = describeMcpToolAnnotations(tool.annotations)
    return [
      `${tool.name} (${server.name})`,
      tool.description,
      ...(sideEffects ? [sideEffects] : []),
      '',
      `参数:`,
      params || '  (无参数)',
    ].join('\n')
  }
  return null
}

/**
 * 生成 MCP 工具索引（用于 system prompt 注入）。
 * 紧凑格式：按 server 分组，只列工具名，不含 schema。
 */
/**
 * 本会话是否真的挂载了某个 MCP 服务。
 * 用于「只有工具在场时才把相关凭据/标识写进系统提示词」—— 见 openpipal-prompt-core
 * 里的 ClassIn UID 注入:光看环境变量有没有值是不够的,那会让完全无关的会话
 * 也拿到用户标识。
 */
export function hasVisibleMcpServer(name: string, sessionId?: string): boolean {
  const target = name.trim().toLowerCase()
  if (!target) return false
  return visibleServers(sessionId).some(s => s.name.trim().toLowerCase() === target)
}

export function getMcpToolIndex(sessionId?: string): string {
  const visible = visibleServers(sessionId)
  if (visible.length === 0) return ''
  const lines = visible.map(s => {
    const toolNames = s.tools.map(t => t.name).join(', ')
    const scope = s.sessionId ? ' (本会话)' : ''
    return `- **${s.name}**${scope}: ${toolNames}`
  })
  return `\n\n## MCP 工具\n\n已连接的外部工具服务：\n${lines.join('\n')}\n\n使用 mcp_execute 工具，编写 JavaScript 代码调用外部工具。API: tools.search(query), tools.describe(name), tools.call(name, args)（同步调用，不需要 await）。用 console.log 输出。`
}

export function getMcpServerStatus(): McpServerStatus[] {
  const result: McpServerStatus[] = []
  for (const s of servers) {
    const status: McpServerStatus = {
      name: s.name, config: s.config, connected: true, toolCount: s.tools.length, builtIn: s.builtIn, pluginName: s.pluginName,
      ...(s.serverIcon ? { icon: s.serverIcon } : {})
    }
    if (isOAuthConfig(s.config)) status.oauthState = 'authorized'
    result.push(status)
  }
  for (const f of failedServers) {
    const status: McpServerStatus = {
      name: f.name, config: f.config, connected: false, toolCount: 0, builtIn: f.builtIn, error: f.error, pluginName: f.pluginName
    }
    // 文件级判断，不解密——状态广播每次连接变化都会跑，绝不能反复撞钥匙串
    if (isOAuthConfig(f.config)) status.oauthState = hasPersistedOAuthSession(f.name) ? 'authorized' : 'needs-auth'
    result.push(status)
  }
  return result
}

export async function addMcpServer(name: string, config: McpServerConfig): Promise<void> {
  const userConfig = loadUserConfig()
  userConfig[name] = config
  saveUserConfig(userConfig)
  // 移除旧的失败记录（如果存在），重新连接
  const fidx = failedServers.findIndex(f => f.name === name)
  if (fidx !== -1) failedServers.splice(fidx, 1)
  const sidx = servers.findIndex(s => s.name === name)
  if (sidx !== -1) {
    await closeServer(servers[sidx])
    servers.splice(sidx, 1)
  }
  await connectServer(name, config, false)
}

export async function removeMcpServer(name: string): Promise<void> {
  const userConfig = loadUserConfig()
  delete userConfig[name]
  saveUserConfig(userConfig)
  const idx = servers.findIndex(s => s.name === name)
  if (idx !== -1) {
    await closeServer(servers[idx])
    servers.splice(idx, 1)
  }
  const fidx = failedServers.findIndex(f => f.name === name)
  if (fidx !== -1) failedServers.splice(fidx, 1)
  // 清掉该 server 同步过的 suggested skills
  const serverSkillDir = getMcpServerSkillsDir(name)
  if (serverSkillDir && existsSync(serverSkillDir)) {
    try { rmSync(serverSkillDir, { recursive: true, force: true }) } catch {}
  }
}

export async function reloadMcpServers(): Promise<void> {
  for (const s of servers) await closeServer(s)
  servers.length = 0
  failedServers.length = 0
  await initMcpServers()
}

/**
 * 只重连一个插件的 server（装 / 更新 Pal 做的应用时用）。
 * 不走 reloadMcpServers：那是全部断开重连，别的应用开着的页面会跟着重开一遍。
 */
export async function reloadPluginMcpServers(pluginName: string): Promise<void> {
  for (let i = servers.length - 1; i >= 0; i -= 1) {
    if (servers[i].pluginName !== pluginName) continue
    const [gone] = servers.splice(i, 1)
    // 不等它退干净再连新的：有的后端收到断开不会自己退，要等两秒才被杀掉（实测更新一次白等 2.3 秒）
    void closeServer(gone)
  }
  for (let i = failedServers.length - 1; i >= 0; i -= 1) {
    if (failedServers[i].pluginName === pluginName) failedServers.splice(i, 1)
  }
  const { getPluginMcpServers } = await import('./plugin-manager')
  await Promise.all(getPluginMcpServers()
    .filter(entry => entry.pluginName === pluginName)
    .map(entry => connectServerWithTimeout(entry.name, entry.config, false, { pluginName: entry.pluginName })))
  notifyMcpServersUpdated()
}

export async function testMcpConnection(config: McpServerConfig): Promise<{ ok: boolean; toolCount?: number; error?: string }> {
  let client: Client | null = null
  try {
    client = createMcpClient('openpipal-test')
    const transport = createTransport(config)
    await client.connect(transport)
    const { tools } = await client.listTools()
    await client.close()
    return { ok: true, toolCount: tools.length }
  } catch (err) {
    if (client) { try { await client.close() } catch {} }
    return { ok: false, error: String(err) }
  }
}

export async function shutdownMcp(): Promise<void> {
  shutdownCount += 1
  await Promise.allSettled(Array.from(connectingTransports, async (transport) => transport.close()))
  for (const server of servers) {
    await closeServer(server)
  }
  servers.length = 0
}

// ============================================================================
// Session-scoped MCP（ACP session/new.mcpServers 注入用）
// ============================================================================
//
// 这些 API 让外部 ACP client（Zed / Claude Code / etc）通过 ACP 标准字段
// `NewSessionRequest.mcpServers` 把临时 MCP server 注入到 OpenPipal。
// 与全局 server 完全隔离：consumer 函数不传 sessionId 就看不到这些 server，
// 因此桌面端正常路径 + 其他 ACP session 都不会被污染。
//
// 生命周期：openpipal-acp 在 newSession 时调 registerSessionMcpServers，
// 在 ACP 进程退出时调 unregisterSessionMcpServers 清理。

export interface SessionMcpRegistration {
  /** 用户可读的 server 名（来自 ACP McpServer.name） */
  name: string
  config: McpServerConfig
}

export interface SessionMcpResult {
  registered: { name: string; toolCount: number }[]
  failed: { name: string; error: string }[]
}

/**
 * 注册一组 session 范围的 MCP server 并连接它们。
 *
 * 同 sessionId 多次调用 → 增量追加（不会清掉前一次注册的 server）。
 * 同 sessionId 内 name 冲突 → 先关旧的再连新的（让 client 覆盖式更新成为可能）。
 *
 * 返回的 failed 列表包含连接失败的 server。不抛错——单个 server 失败不应让
 * 整个 ACP session 创建失败。
 */
export async function registerSessionMcpServers(
  sessionId: string,
  registrations: SessionMcpRegistration[]
): Promise<SessionMcpResult> {
  const result: SessionMcpResult = { registered: [], failed: [] }

  for (const { name, config } of registrations) {
    // 同 sessionId 内重名 → 关旧的
    const existingIdx = servers.findIndex(s => s.sessionId === sessionId && s.name === name)
    if (existingIdx !== -1) {
      await closeServer(servers[existingIdx])
      servers.splice(existingIdx, 1)
    }

    try {
      const client = createMcpClient(`openpipal-acp-${sessionId}-${name}`)
      const transport = createTransport(config, name, false, false)
      await client.connect(transport)
      const { tools } = await client.listTools()

      const toolInfos = await loadToolInfos(client, tools, `acp/${name}`)

      servers.push({ connectionId: randomUUID(), name, config, builtIn: false, client, transport, tools: toolInfos, sessionId, serverIcon: pickInlineIcon((client.getServerVersion() as any)?.icons) })
      const kind = isRemoteConfig(config) ? 'remote' : 'stdio'
      console.log(`[MCP/acp] session=${sessionId} server="${name}" 已连接 (${kind})，工具: ${toolInfos.map(t => t.name).join(', ')}`)
      result.registered.push({ name, toolCount: toolInfos.length })
    } catch (err) {
      const msg = String(err)
      console.error(`[MCP/acp] session=${sessionId} server="${name}" 连接失败:`, msg)
      result.failed.push({ name, error: msg })
    }
  }

  return result
}

/** 某 sessionId 下已连上的注入 server（设置页「外部连接」只读展示用）。 */
export function listSessionMcpServers(sessionId: string): { name: string; toolCount: number }[] {
  return servers
    .filter(s => s.sessionId === sessionId)
    .map(s => ({ name: s.name, toolCount: s.tools.length }))
}

/** 注销并关闭某 sessionId 下所有 server。ACP 进程退出 / session 显式结束时调。 */
export async function unregisterSessionMcpServers(sessionId: string): Promise<void> {
  const toClose: ConnectedServer[] = []
  for (let i = servers.length - 1; i >= 0; i--) {
    if (servers[i].sessionId === sessionId) {
      toClose.push(servers[i])
      servers.splice(i, 1)
    }
  }
  for (const s of toClose) {
    await closeServer(s)
  }
  if (toClose.length > 0) {
    console.log(`[MCP/acp] session=${sessionId} 已注销 ${toClose.length} 个 server`)
  }
}
