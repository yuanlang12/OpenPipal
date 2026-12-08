/**
 * 「应用」这个身份：插件里的 MCP server（应用的后端）来找这个 App 要 Pal 时，它是谁、能做什么。
 *
 * 应用后端走的是标准 ACP：它起我们随包带的适配器（openpipal-acp），适配器再走本机的 HTTP 接口。
 * 适配器平时用的那把本机口令能做的事太多——列出并读走所有对话、用任何 Pal、还能替用户回答授权。
 * 所以应用拿不到那一把，拿到的是只属于它那个插件的一把：
 *   - 只能用插件自己带的 Pal（plugin-pals.ts），只看得到、动得了自己建的对话；
 *   - 路由按名单放行，名单外一律不通（回答授权、读别人的对话、往会话里挂 MCP server、目标、事件流都不在名单里）；
 *   - 工作目录是那个 Pal 自己的目录，应用指定不了。
 * Pal 要用户点头时由这个 App 自己在应用页上问（ipc-handlers 的 sendInlinePermissionRequest），不经应用的手。
 *
 * 口令只在内存里：App 重启就换，随 server 启动时的环境变量交给它。
 */
import { randomBytes, timingSafeEqual } from 'crypto'
import type { IncomingHttpHeaders } from 'http'
import type { ConversationConfig } from './conversation-store'
import { resolveAcpAdapterLaunch, resolvePalClientUrl } from './acp-adapter-launch'
import { listPluginPals } from './plugin-pals'

export interface AppScope {
  /** 插件名：应用的 Pal、对话都按它归属 */
  plugin: string
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const tokens = new Map<string, string>()

/** 这个插件的钥匙。进程活着期间不变（server 重连还是这一把） */
export function appTokenFor(plugin: string): string {
  let token = tokens.get(plugin)
  if (!token) tokens.set(plugin, token = randomBytes(32).toString('base64url'))
  return token
}

const first = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value)

/** 请求带的是不是某个应用的钥匙。和本机口令走同样的请求头（适配器不用改），先认应用的 */
export function appScopeFromHeaders(headers: IncomingHttpHeaders): AppScope | undefined {
  const supplied = first(headers['x-openpipal-acp-token']) ?? first(headers['x-openpipal-local-token'])
    ?? first(headers.authorization)?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1]
  if (!supplied || !TOKEN_PATTERN.test(supplied) || tokens.size === 0) return undefined
  const given = Buffer.from(supplied)
  let match: string | undefined
  // 每一把都比一遍，不提前跳出：耗时不随「第几把对上」变化
  tokens.forEach((token, plugin) => {
    const expected = Buffer.from(token)
    if (expected.length === given.length && timingSafeEqual(expected, given)) match = plugin
  })
  return match ? { plugin: match } : undefined
}

const CONVERSATION_ROUTE = /^\/api\/conversations\/([^/]+)(?:\/(messages|thinking))?$/

/**
 * 应用能走的路由。默认关：不在这里的一律 403。带对话 id 的那几条另外还要过「这条对话是不是它的」
 * （appConversationRoute 给出 id，调用方去查）。
 */
export function isAppRouteAllowed(method: string | undefined, pathname: string): boolean {
  const verb = method || 'GET'
  if (pathname === '/api/agents/list' || pathname === '/api/skills') return verb === 'GET'
  if (pathname === '/api/conversations') return verb === 'GET' || verb === 'POST'
  if (pathname === '/chat/stream') return verb === 'POST'
  const match = pathname.match(CONVERSATION_ROUTE)
  if (!match) return false
  if (!match[2]) return verb === 'GET' || verb === 'PATCH' || verb === 'DELETE'
  if (match[2] === 'messages') return verb === 'GET'
  return verb === 'GET' || verb === 'POST'
}

/** 路由里的对话 id（有的话）：应用只能碰自己的那几条 */
export function appConversationRoute(pathname: string): string | undefined {
  const id = pathname.match(CONVERSATION_ROUTE)?.[1]
  if (!id) return undefined
  try { return decodeURIComponent(id) } catch { return undefined }
}

export function appOwnsConversation(config: ConversationConfig | undefined, scope: AppScope): boolean {
  return !!config?.app && config.app.plugin === scope.plugin
}

/** 这个应用能用的 Pal：就是它那个插件自带的 */
export function appPalIds(scope: AppScope): string[] {
  return listPluginPals(scope.plugin).map(pal => pal.id)
}

// 对话 → 插件。授权框要知道「这条对话是哪个应用的」，而那一刻来不及去盘上查
const owners = new Map<string, string>()

export function noteAppConversation(conversationId: string, plugin: string): void {
  owners.set(conversationId, plugin)
}

export function appOwnerOfConversation(conversationId: string | undefined): string | undefined {
  return conversationId ? owners.get(conversationId) : undefined
}

export function forgetAppConversation(conversationId: string): void {
  owners.delete(conversationId)
}

/** 本机 HTTP 接口的端口（和 http-server.ts 的 PORT 同一个算法；隔离实例用环境变量换端口） */
function localHttpPort(): number {
  return Number(process.env.OPENPIPAL_HTTP_PORT) || 3031
}

/**
 * 插件的 server 启动时多拿到的几个环境变量——只有插件带了 Pal 才给，没带的一个都没有。
 * 应用后端照着它起适配器、说 ACP，就能用自己的 Pal：
 *   OPENPIPAL_ACP_COMMAND  怎么起适配器（JSON：command / args / env）
 *   OPENPIPAL_ACP_TOKEN    这个应用的钥匙（适配器自己会读）
 *   OPENPIPAL_BASE_URL     本机接口地址（适配器自己会读）
 *   OPENPIPAL_APP_PALS     能用的 Pal（JSON：[{ id, name, description }]）
 *   OPENPIPAL_PAL_CLIENT   随包带的薄壳（connectPal / listPals）的地址，`await import()` 它就能用；不想用的自己说 ACP
 */
export function appServerEnv(plugin: string): Record<string, string> {
  const pals = listPluginPals(plugin)
  if (pals.length === 0) return {}
  const launch = resolveAcpAdapterLaunch()
  if (!launch) {
    console.warn(`[Apps] ${plugin} 带了 Pal，但这个版本没带 ACP 适配器，应用用不了它的 Pal`)
    return {}
  }
  return {
    OPENPIPAL_ACP_COMMAND: JSON.stringify(launch),
    OPENPIPAL_ACP_TOKEN: appTokenFor(plugin),
    OPENPIPAL_BASE_URL: `http://127.0.0.1:${localHttpPort()}`,
    OPENPIPAL_APP_PALS: JSON.stringify(pals.map(({ id, name, description }) => ({ id, name, description }))),
    ...(resolvePalClientUrl() ? { OPENPIPAL_PAL_CLIENT: resolvePalClientUrl()! } : {})
  }
}
