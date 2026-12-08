import {
  callMcpToolStructuredFromBoundServer,
  extractTextFromContentBlocks,
  getBoundMcpToolAnnotations,
  getMcpServerFailure,
  isMcpInitializing,
  isMcpToolFromBoundServer,
  listMcpApps,
  listMcpToolsFromBoundServer,
  readMcpResourceFromBoundServer,
  resolveMcpAppEntry,
  type McpAppSummary,
  type McpCallProgress
} from './mcp-manager'
import { getMcpAppPinStates, getPinnedMcpApps, rememberPinnedMcpApps, type McpAppPinState } from './mcp-app-pins'
import { classifyToolRisk, requestUserConfirmation } from './pi-security'

/**
 * 应用的界面调它自己那台 server 的工具，什么时候要先问用户一句：只有工具自述会删除 / 覆盖数据（destructiveHint）的才问。
 * 左栏整页打开的、对话里的应用卡都是这一条。
 *
 * 以前凡不是只读的都问——在待办应用里加一条待办都要点同意（2026-11-26 所有者指出）。那条规矩是给「AI 发起的调用」定的：
 * AI 可能被网页里藏的话带偏，所以它要改东西得人点头。界面里的按钮是人点的，工具是这个应用自己的，
 * 宿主替它转一下并没有多给它任何本事（那台 server 本来就能做这件事）。
 * 业界做法同此：Claude 的文档写明界面调自己 server 的工具时用户看不到确认；MCP Apps 规范对这一步没有要求确认；
 * destructiveHint 的用途（OpenAI 文档）正是「让宿主知道先要明确同意」。
 *
 * 留着的一点风险（所有者 2026-11-26 知情后定的，与 Claude 一致）：对话里的应用卡是 AI 带着它选的参数打开的，
 * 如果某个应用的界面一打开就照参数去改东西，AI 等于借它绕过了「改东西要点头」。挡这种事要靠应用自己
 * 给会删数据的工具标 destructiveHint——标了的照问。
 */
function viewCallMustAsk(annotations: { destructiveHint?: boolean } | undefined): boolean {
  return annotations?.destructiveHint === true
}

export interface McpAppToolCallRequest {
  serverName: string
  /** Opaque identity of the exact connection that produced this App view. */
  serverBinding: string
  toolName: string
  args: Record<string, unknown>
  conversationId?: string
  /**
   * 不在对话里的界面(左栏整页打开的应用)没有权限卡可弹:要确认的调用先回 needsConfirmation,
   * 宿主在界面外面问过用户后带 true 再调一次。只对没有 conversationId 的调用生效。
   */
  userConfirmed?: boolean
}

export interface McpAppToolCallResult {
  ok: boolean
  result?: string
  content?: any[]
  structuredContent?: any
  /** 工具自己报的失败(MCP 结果里的 isError),界面按工具结果处理,不当成桥断了 */
  isError?: boolean
  /** 要用户点头才能执行,宿主问过后带 userConfirmed 重调 */
  needsConfirmation?: boolean
  /** 工具自述会删除或覆盖数据(整页应用里只有这种才问,每次都问) */
  destructive?: boolean
  /** 这一步是做什么(工具自己的说明,第一行):确认框里给人看的,比工具名好懂 */
  action?: string
  error?: string
}

/**
 * Authorize and execute one reverse tools/call from a sandboxed MCP App.
 * The iframe is untrusted: every call is rebound to its source server and
 * independently classified, even if the App's parent tool was already approved.
 */
export async function callMcpToolFromApp(
  request: McpAppToolCallRequest,
  hooks: { signal?: AbortSignal; onProgress?: (progress: McpCallProgress) => void } = {}
): Promise<McpAppToolCallResult> {
  const { serverName, serverBinding, toolName, args, conversationId, userConfirmed } = request
  if (
    typeof serverName !== 'string'
    || typeof serverBinding !== 'string'
    || serverBinding.length === 0
    || serverBinding.length > 128
    || typeof toolName !== 'string'
    || !args
    || typeof args !== 'object'
    || Array.isArray(args)
  ) {
    return { ok: false, error: 'MCP App 工具调用参数无效' }
  }

  if (!isMcpToolFromBoundServer(serverBinding, serverName, toolName, conversationId)) {
    return { ok: false, error: `工具 "${toolName}" 不属于 server "${serverName}",跨 server 调用被拒绝` }
  }

  const annotations = getBoundMcpToolAnnotations(serverBinding, serverName, toolName, conversationId)
  const risk = classifyToolRisk(toolName, args, {
    origin: 'mcp',
    ...(annotations ? { mcpAnnotations: annotations } : {})
  })
  if (risk.level === 'risky') {
    return { ok: false, error: `工具 "${toolName}" 被安全策略阻止: ${risk.reason}` }
  }
  if (risk.level === 'needs_confirmation' && !conversationId) {
    if (viewCallMustAsk(annotations) && userConfirmed !== true) {
      const action = listMcpToolsFromBoundServer(serverBinding, serverName)
        ?.find(tool => tool.name === toolName)?.description.split('\n')[0].trim().slice(0, 160)
      return {
        ok: false,
        needsConfirmation: true,
        error: risk.reason,
        destructive: true,
        ...(action ? { action } : {})
      }
    }
  } else if (risk.level === 'needs_confirmation' && viewCallMustAsk(annotations)) {
    // 对话里的应用卡：会删数据的走这条对话的权限卡
    const approved = await requestUserConfirmation(
      toolName,
      args,
      risk.reason,
      conversationId,
      undefined,
      { namespace: `mcp:${serverName}:${serverBinding}`, argumentScoped: true }
    )
    if (!approved) {
      // 这句话应用多半原样摆给用户看：说人话，不带工具名
      return { ok: false, error: '已取消' }
    }
  }

  try {
    // This sink resolves by opaque connection identity again after any async
    // confirmation. A same-name replacement receives a new binding and cannot
    // inherit either the permission namespace or this view's capability.
    const structured = await callMcpToolStructuredFromBoundServer(
      serverBinding,
      serverName,
      toolName,
      args,
      conversationId,
      hooks
    )
    if (!structured) return { ok: false, error: `工具 "${toolName}" 在确认后不再可用` }
    return {
      ok: true,
      content: structured.content,
      structuredContent: structured.structuredContent,
      ...(structured.isError ? { isError: true } : {}),
      result: extractTextFromContentBlocks(structured.content)
    }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}

function isValidBinding(serverName: unknown, serverBinding: unknown): boolean {
  return typeof serverName === 'string'
    && typeof serverBinding === 'string'
    && serverBinding.length > 0
    && serverBinding.length <= 128
}

/** 界面里的 resources/read:只能读自己那台 server,uri 只是 server 自己的命名空间,不碰本机文件 */
export async function readMcpResourceFromApp(request: {
  serverName: string
  serverBinding: string
  uri: string
  conversationId?: string
}): Promise<{ ok: boolean; contents?: any[]; error?: string }> {
  const { serverName, serverBinding, uri, conversationId } = request
  if (!isValidBinding(serverName, serverBinding) || typeof uri !== 'string' || !uri || uri.length > 2048) {
    return { ok: false, error: 'MCP App 资源读取参数无效' }
  }
  try {
    const result = await readMcpResourceFromBoundServer(serverBinding, serverName, uri, conversationId)
    return result ? { ok: true, contents: result.contents } : { ok: false, error: `server "${serverName}" 已断开` }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}

/** 界面里的 tools/list:同一台 server 上界面能调的工具 */
export function listMcpToolsFromApp(request: {
  serverName: string
  serverBinding: string
  conversationId?: string
}): { ok: boolean; tools?: any[]; error?: string } {
  const { serverName, serverBinding, conversationId } = request
  if (!isValidBinding(serverName, serverBinding)) return { ok: false, error: 'MCP App 工具列表参数无效' }
  const tools = listMcpToolsFromBoundServer(serverBinding, serverName, conversationId)
  return tools ? { ok: true, tools } : { ok: false, error: `server "${serverName}" 已断开` }
}

/** 界面要打开的外链:只放 http(s),其余(file:、自定义协议、javascript:)一律拒 */
export function isOpenableAppLink(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 4096) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export interface McpAppListItem extends McpAppSummary, McpAppPinState {
  /** ready = 连着;connecting = 启动时还没轮到它连;offline = 钉过,但它的 server 现在没连上(停了 / 删了 / 这个工具没了) */
  status: 'ready' | 'connecting' | 'offline'
  /** offline 时 server 报的原因(有才带) */
  problem?: string
}

/**
 * 「应用」列表:连着的全部 + 钉住但此刻没连上的(靠钉住时留的底稿画出来)。
 * 左栏一开窗就照这份摆,不等 server 一台台连上来。
 */
export function listMcpAppsForUi(): McpAppListItem[] {
  const connected = listMcpApps()
  rememberPinnedMcpApps(connected)
  const states = getMcpAppPinStates()
  const items: McpAppListItem[] = connected.map(app => ({ ...app, ...(states[app.id] ?? { pinned: false, opens: 0 }), status: 'ready' }))
  const seen = new Set(connected.map(app => app.id))
  const starting = isMcpInitializing()
  for (const pin of getPinnedMcpApps()) {
    if (seen.has(pin.id)) continue
    const cut = pin.id.lastIndexOf('::')
    const serverName = pin.serverName || pin.id.slice(0, Math.max(0, cut))
    const toolName = pin.toolName || pin.id.slice(cut + 2)
    const problem = getMcpServerFailure(serverName)
    items.push({
      id: pin.id,
      serverName,
      toolName,
      title: pin.title || toolName,
      description: '',
      entry: true,
      ...(pin.icon ? { icon: pin.icon } : {}),
      serverBinding: '',
      ...(states[pin.id] ?? { pinned: true, opens: 0 }),
      status: starting && !problem ? 'connecting' : 'offline',
      ...(problem ? { problem } : {})
    })
  }
  return items
}

/** 整页打开一个应用要的那层壳:界面的 HTML 和它的安全声明。拿它不用调工具,立刻就有 */
export interface McpAppShell {
  html: string
  resourceUri: string
  serverName: string
  serverBinding: string
  toolName: string
  title: string
  args: Record<string, unknown>
  permissions: string[]
  csp: Record<string, unknown> | null
}

export interface McpAppPrepareResult {
  ok: boolean
  shell?: McpAppShell
  /** 打开它要执行的入口工具需要用户点头:宿主先问,问过再调 openMcpAppEntry(…, true) */
  needsConfirmation?: boolean
  reason?: string
  error?: string
}

/**
 * 整页打开应用的第一步:只取壳,不调工具。
 * 界面的 HTML 连接时就拉好了,所以这一步是即时的——宿主先把界面挂出来,入口工具同时在后面跑,
 * 结果到了再按规范推给界面(tool-input → tool-result)。慢的 server 上用户先看到的是应用自己的加载态,不是宿主的一行「正在打开」。
 */
export function prepareMcpAppEntry(id: string): McpAppPrepareResult {
  if (typeof id !== 'string' || !id) return { ok: false, error: '应用标识无效' }
  const entry = resolveMcpAppEntry(id)
  if (!entry) return { ok: false, error: '这个应用现在没连上，或者它不支持直接打开' }
  const risk = classifyToolRisk(entry.toolName, {}, {
    origin: 'mcp',
    ...(entry.annotations ? { mcpAnnotations: entry.annotations } : {})
  })
  if (risk.level === 'risky') return { ok: false, error: `被安全策略阻止: ${risk.reason}` }
  return {
    ok: true,
    shell: {
      html: entry.html,
      resourceUri: entry.resourceUri,
      serverName: entry.serverName,
      serverBinding: entry.serverBinding,
      toolName: entry.toolName,
      title: entry.title,
      args: {},
      permissions: entry.permissions || [],
      csp: (entry.csp as Record<string, unknown> | undefined) || null
    },
    ...(risk.level === 'needs_confirmation' && viewCallMustAsk(entry.annotations) ? { needsConfirmation: true, reason: risk.reason } : {})
  }
}

export interface McpAppOpenResult {
  ok: boolean
  content?: any[]
  structuredContent?: any
  isError?: boolean
  needsConfirmation?: boolean
  /** 壳是上一条连接的(server 在这期间重连过):宿主重新取壳再开 */
  stale?: boolean
  error?: string
}

/**
 * 第二步:不经 AI,用空参数调应用声明的入口工具(规范要求入口工具接受 `{}`)。
 * 风险分级照旧:硬拒的打不开,要确认的没带 userConfirmed 就回 needsConfirmation。
 */
export async function openMcpAppEntry(id: string, serverBinding: string, userConfirmed = false): Promise<McpAppOpenResult> {
  if (typeof id !== 'string' || !id) return { ok: false, error: '应用标识无效' }
  const entry = resolveMcpAppEntry(id)
  if (!entry) return { ok: false, error: '这个应用刚刚断开了' }
  if (entry.serverBinding !== serverBinding) return { ok: false, stale: true, error: '这个应用的服务重新连接过' }
  const args: Record<string, unknown> = {}
  const risk = classifyToolRisk(entry.toolName, args, {
    origin: 'mcp',
    ...(entry.annotations ? { mcpAnnotations: entry.annotations } : {})
  })
  if (risk.level === 'risky') return { ok: false, error: `被安全策略阻止: ${risk.reason}` }
  if (risk.level === 'needs_confirmation' && viewCallMustAsk(entry.annotations) && !userConfirmed) {
    return { ok: false, needsConfirmation: true, error: risk.reason }
  }
  try {
    const result = await callMcpToolStructuredFromBoundServer(entry.serverBinding, entry.serverName, entry.toolName, args)
    if (!result) return { ok: false, error: '这个应用刚刚断开了' }
    return {
      ok: true,
      content: result.content,
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      ...(result.isError ? { isError: true } : {})
    }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}
