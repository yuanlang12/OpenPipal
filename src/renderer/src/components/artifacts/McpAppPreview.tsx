import { useEffect, useMemo, useRef, useState, useCallback, type MutableRefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldAlert, Mic, Camera, MapPin, Clipboard, Maximize, Minimize, Volume2, Pin, PinOff, PanelTop } from 'lucide-react'
import { buildMcpAppCsp, normalizeMcpAppCsp } from '../../../../shared/mcp-app-csp'
import { useChatStore } from '../../stores/chatStore'
import { useAppStore } from '../../stores/appStore'
import { useAppsStore } from '../../stores/appsStore'
import { AppIcon } from '../AppIcon'
import { reportPageAppContext } from '../../stores/pageAppContext'
import { buildMcpAppHostStyleVariables, currentMcpAppTheme } from '../../utils/mcpAppHostStyles'

/**
 * MCP Apps Extension 渲染器 — 把 server 返回的 HTML 在沙盒 iframe 中显示,
 * 通过 postMessage 实现 ui/initialize 握手 + tools/call 反向代理。
 *
 * 已实现(规范 2026-01-26,外加草案里的 download-file / request-teardown):
 *  - ui/initialize 握手 + tool-input / tool-result 推送(整页打开时壳先挂出来,结果后到)
 *  - hostContext 带这个 App 的设计 token(76 个标准样式变量),主题 / 尺寸变了发 host-context-changed
 *  - tools/call、tools/list、resources/read 反向代理(只认产生界面的那台 server)
 *  - ui/open-link、ui/message(发进当前对话)、ui/update-model-context(下一轮带给 AI)、ui/download-file
 *  - ui/resource-teardown(整页的应用关掉前先打招呼、等它答复)、ui/notifications/request-teardown(界面自己要关)
 *  - 按资源声明的 csp 生成 CSP;permissions 申请与用户确认 → iframe allow 属性
 *
 * 未实现:sampling/createMessage、界面自己注册的工具(app tools)、pip 显示方式、tool-input-partial;
 *        对话里的卡片被卸载时来不及走 teardown(React 卸载是同步的)
 *
 * 协议参考: docs/claude/mcp-apps-protocol.md
 */

interface McpAppPayload {
  html: string
  resourceUri: string
  serverName: string
  /** Host-only opaque identity; not injected into the sandboxed iframe. */
  serverBinding: string
  toolName: string
  /** 给人看的应用名(整页打开时主进程带过来;对话里的卡片没有,从应用列表里找) */
  title?: string
  conversationId?: string
  args: Record<string, unknown>
  /** 旧版字符串结果(向后兼容) */
  result?: string
  /** ContentBlock 数组 — image/text/resource。push 到 iframe 时进 params.content */
  contentBlocks?: any[]
  /** typed 结构化数据 — push 到 iframe 时进 params.structuredContent。Budget/Map 等主要用 */
  structuredContent?: any
  permissions?: string[]
  csp?: Record<string, unknown> | null
}

/** 宿主支持的协议版本;界面报的版本不在其中时回最新的 */
const SUPPORTED_PROTOCOL_VERSIONS = ['2026-01-26', '2025-11-21']

/** 授权过的能力 → 规范里 hostCapabilities.sandbox.permissions 的对象形状 */
const SPEC_PERMISSION_KEYS: Record<string, string> = {
  camera: 'camera', microphone: 'microphone', geolocation: 'geolocation', 'clipboard-write': 'clipboardWrite'
}

/** 界面往对话里发消息的最小间隔:防止一个界面自己连发、替用户刷出一串 AI 回复 */
const APP_MESSAGE_MIN_INTERVAL_MS = 2000

interface McpAppPreviewProps {
  /** 直接传 McpAppPayload 对象(主路径,避免 stringify→parse 双跳) */
  payload?: McpAppPayload | null
  /** 兼容路径:JSON-serialized payload。Artifact 面板的持久化场景用(content 字段是字符串) */
  content?: string
}

/** 后到的工具结果(整页打开:壳先挂出来,入口工具同时在跑)。null = 这次不推了(没开成 / 已取消) */
export type McpAppLateResult = { content?: any[]; structuredContent?: any; isError?: boolean } | null

export interface McpAppPreviewHandle {
  /** 关掉前打招呼:发 ui/resource-teardown,等界面答复(最多等一小会儿),之后才能卸载 */
  teardown: () => Promise<void>
}

/** 等界面答复 teardown 的上限:规范只说「应当等」,没给时限;界面卡住也不能拦着用户关 */
const TEARDOWN_WAIT_MS = 600
/**
 * 对话里的应用卡：界面握手完多久再推结果。有的应用在收到 tool-input 后要先做一步异步准备（官方示例 say-server 的
 * 语音界面要先建好播放队列），而对话里的卡是工具跑完才画的，参数和结果同时在手，不隔一下它就来不及。
 * 整页打开的应用不等这一下（见 settleMs）：那里入口工具和界面是同时起的，结果本来就晚到；
 * 等了的话每个应用每次打开都白慢 350 毫秒（2026-11-26 实测：握手完 146ms，数据 507ms 才到）。
 */
const RESULT_SETTLE_MS = 350

/** MCP Apps 协议的 JSON-RPC 方法名 — 散落字面量集中到一处避免拼错 */
const MCP_METHODS = {
  UI_INITIALIZE: 'ui/initialize',
  UI_INITIALIZED: 'ui/notifications/initialized',
  TOOL_INPUT: 'ui/notifications/tool-input',
  TOOL_RESULT: 'ui/notifications/tool-result',
  SIZE_CHANGED: 'ui/notifications/size-changed',
  REQUEST_DISPLAY_MODE: 'ui/request-display-mode',
  UPDATE_MODEL_CONTEXT: 'ui/update-model-context',
  HOST_CONTEXT_CHANGED: 'ui/notifications/host-context-changed',
  RESOURCE_TEARDOWN: 'ui/resource-teardown',
  REQUEST_TEARDOWN: 'ui/notifications/request-teardown',
  MESSAGE: 'ui/message',
  OPEN_LINK: 'ui/open-link',
  DOWNLOAD_FILE: 'ui/download-file',
  TOOLS_CALL: 'tools/call',
  TOOLS_LIST: 'tools/list',
  RESOURCES_READ: 'resources/read',
} as const

// 与 main/mcp-app-permissions.ts 的 ALLOWED_CAPABILITIES 保持一致 — 任何不在此列的请求会被忽略
const KNOWN_CAPS = new Set([
  'microphone', 'camera', 'geolocation',
  'clipboard-read', 'clipboard-write',
  'fullscreen', 'autoplay'
])

const CAP_ICONS: Record<string, typeof Mic> = {
  'microphone': Mic,
  'camera': Camera,
  'geolocation': MapPin,
  'clipboard-read': Clipboard,
  'clipboard-write': Clipboard,
  'fullscreen': Maximize,
  'autoplay': Volume2,
}

function isMcpAppPayload(value: unknown): value is McpAppPayload {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<McpAppPayload>
  return typeof candidate.html === 'string'
    && typeof candidate.serverName === 'string'
    && typeof candidate.serverBinding === 'string'
    && candidate.serverBinding.length > 0
    && candidate.serverBinding.length <= 128
    && typeof candidate.toolName === 'string'
    && typeof candidate.resourceUri === 'string'
    && !!candidate.args
    && typeof candidate.args === 'object'
    && !Array.isArray(candidate.args)
}

function parsePayload(content: string): McpAppPayload | null {
  try {
    const parsed = JSON.parse(content)
    return isMcpAppPayload(parsed) ? parsed : null
  } catch {
    return null
  }
}

function injectBootstrap(html: string, initData: Omit<McpAppPayload, 'html'>): string {
  const initJson = JSON.stringify({
    toolName: initData.toolName,
    serverName: initData.serverName,
    resourceUri: initData.resourceUri,
    args: initData.args,
    result: initData.result
  }).replace(/</g, '\\u003c')

  const bootstrap = `<script>(function(){
    var data = ${initJson};
    window.__mcpApp = data;
    try {
      window.localStorage.length;
    } catch (_) {
      try {
        var store = {};
        Object.defineProperty(window, 'localStorage', {
          configurable: true,
          value: {
            getItem: function(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
            setItem: function(k, v) { store[k] = String(v); },
            removeItem: function(k) { delete store[k]; },
            clear: function() { store = {}; },
            key: function(i) { return Object.keys(store)[i] || null; },
            get length() { return Object.keys(store).length; }
          }
        });
      } catch (_) {}
    }
    window.addEventListener('message', function(ev){
      var m = ev.data;
      if (!m || typeof m !== 'object' || m.method !== 'ui/initialize' || m.id === undefined) return;
      parent.postMessage({ jsonrpc: '2.0', id: m.id, result: { capabilities: { toolCalls: true } } }, '*');
    });
    try { window.dispatchEvent(new CustomEvent('mcp:update', { detail: data })); } catch(_){}
  })();</script>`

  // CSP 必须在任何脚本之前生效:放在 bootstrap 前面,只能比 server 声明的更严
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${buildMcpAppCsp(initData.csp).replace(/"/g, '&quot;')}">`
  // 没有 <head> 时插在 <html> / doctype 之后:插到 doctype 前面会让整页掉进怪异模式
  for (const anchor of [/<head(?:\s[^>]*)?>/i, /<html(?:\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    if (anchor.test(html)) return html.replace(anchor, m => m + cspMeta + bootstrap)
  }
  return cspMeta + bootstrap + html
}

/**
 * 权限确认门 — 列出 App 申请的能力,用户点 "允许" 才把 iframe 渲出来,
 * 决策按 server 维度持久化(下次同 server 的 App 不再问)
 */
function PermissionGate({
  serverName, requested, onApprove, onSkip
}: {
  serverName: string
  requested: string[]
  onApprove: () => void
  onSkip: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex-1 flex items-center justify-center p-3 sm:p-6">
      <div className="w-full min-w-0 max-w-md rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/50 dark:bg-amber-900/10 p-4 sm:p-5 space-y-3">
        <div className="flex items-start gap-3">
          <ShieldAlert className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
          <div className="min-w-0 space-y-1">
            <h3 className="text-sw-base font-semibold text-amber-700 dark:text-amber-300">
              {t('artifacts.mcpApp.permission.title')}
            </h3>
            <p className="break-words text-sw-xs text-amber-700/70 dark:text-amber-400/80">
              {t('artifacts.mcpApp.permission.descriptionBefore')}{' '}
              <code className="break-all px-1 rounded bg-amber-100 dark:bg-amber-900/40 font-mono">{serverName}</code>{' '}
              {t('artifacts.mcpApp.permission.descriptionAfter')}
            </p>
          </div>
        </div>

        <ul className="space-y-1.5 sm:pl-8">
          {requested.map(cap => {
            const Icon = CAP_ICONS[cap]
            if (!Icon) return null
            return (
              <li key={cap} className="flex min-w-0 items-start gap-2 text-sw-sm text-amber-700 dark:text-amber-200">
                <Icon className="mt-0.5 w-3.5 h-3.5 shrink-0 opacity-70" />
                <span className="min-w-0 break-words">
                  <span className="font-medium">{t(`artifacts.mcpApp.capabilities.${cap}.label`)}</span>{' '}
                  <span className="text-amber-600/70 dark:text-amber-400/70 text-sw-xs">— {t(`artifacts.mcpApp.capabilities.${cap}.rationale`)}</span>
                </span>
              </li>
            )
          })}
        </ul>

        <p className="sm:pl-8 text-sw-xs text-amber-700/60 dark:text-amber-400/70 leading-relaxed">
          {t('artifacts.mcpApp.permission.persistenceHint')}
        </p>

        <div className="flex flex-col gap-2 pt-1 sm:flex-row">
          <button
            type="button"
            onClick={onApprove}
            className="flex-1 px-3 py-1.5 text-sw-sm font-medium rounded-md bg-brand-500 hover:bg-brand-600 text-ink-on-accent transition-colors"
          >
            {t('artifacts.mcpApp.permission.allow')}
          </button>
          <button
            type="button"
            onClick={onSkip}
            className="flex-1 px-3 py-1.5 text-sw-sm font-medium rounded-md border border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300 hover:bg-amber-100/50 dark:hover:bg-amber-900/30 transition-colors"
          >
            {t('artifacts.mcpApp.permission.deny')}
          </button>
        </div>
      </div>
    </div>
  )
}

export function McpAppPreview({
  payload: payloadProp, content, autoSize = true, chrome = 'card', pendingResult, visible = true, controlRef, onRequestClose
}: McpAppPreviewProps & {
  autoSize?: boolean
  /** card = 对话里 / 右侧面板的卡片（带标题栏）；page = 左栏整页打开，标题栏由整页自己画 */
  chrome?: 'card' | 'page'
  /** 整页：入口工具的结果，到了再推给界面。每次打开给一个新的，之后不要换 */
  pendingResult?: Promise<McpAppLateResult>
  /** 整页：这一页此刻是不是摆在用户面前（留在后台的页不替它发消息、不收它报的状态） */
  visible?: boolean
  /** 整页：宿主关掉这一页前用它打招呼 */
  controlRef?: MutableRefObject<McpAppPreviewHandle | null>
  /** 界面自己说要关 */
  onRequestClose?: () => void
}) {
  const { t } = useTranslation()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const isPage = chrome === 'page'
  // 这几样会变，但变了不该重挂消息监听（那会把握手状态清掉）：放 ref 里读最新的
  const pendingResultRef = useRef(pendingResult)
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const onRequestCloseRef = useRef(onRequestClose)
  onRequestCloseRef.current = onRequestClose
  /** 界面发过 initialized 之后才为真：规范不许宿主在那之前给界面发任何东西 */
  const viewReadyRef = useRef(false)
  // 整页打开的应用要做一件自述会删除 / 覆盖数据的事：先问一句，确认框画在 iframe 外面（界面本身不可信，不能让它自己画）。
  // 别的操作不问——按钮是人自己点的，工具是这个应用自己的（主进程 mcp-app-tool-call.ts 的 userOpenedAppMustAsk）
  const [toolConfirm, setToolConfirm] = useState<{ toolName: string; action: string; resolve: (approved: boolean) => void } | null>(null)
  const [displayMode, setDisplayMode] = useState<'inline' | 'fullscreen'>('inline')
  const displayModeRef = useRef<'inline' | 'fullscreen'>('inline')
  // 优先用对象 prop;回退到字符串 prop(artifact 面板路径)再 parse
  const payload = useMemo(
    () => {
      const candidate = payloadProp ?? (content ? parsePayload(content) : null)
      return isMcpAppPayload(candidate) ? candidate : null
    },
    [payloadProp, content]
  )
  const isFullscreen = displayMode === 'fullscreen'
  const appId = payload ? `${payload.serverName}::${payload.toolName}` : ''
  const appInfo = useAppsStore(s => s.apps.find(a => a.id === appId))
  // 挂靠的窄窗口里没有左栏，应用列表可能还没人拉过：卡片要靠它认出自己是哪个应用（名字、图标）
  useEffect(() => { if (!useAppsStore.getState().loaded) void useAppsStore.getState().load() }, [])
  const appEntry = appInfo?.entry ? appInfo : undefined
  const appTitle = appInfo?.title || payload?.title || payload?.toolName || ''

  useEffect(() => {
    displayModeRef.current = displayMode
  }, [displayMode])

  const getContainerDimensions = useCallback((): { width: number; maxHeight?: number; height?: number } => {
    const frame = iframeRef.current
    // 整页：界面就是这块固定大小的区域，宽高都报死的（规范的 fixed 尺寸）
    if (isPage) return { width: Math.max(1, frame?.clientWidth || 0), height: Math.max(1, frame?.clientHeight || 0) }
    if (displayModeRef.current === 'fullscreen') {
      return {
        width: Math.max(320, window.innerWidth),
        maxHeight: Math.max(320, window.innerHeight - 28)
      }
    }
    const iframe = iframeRef.current
    return {
      width: iframe?.parentElement?.clientWidth || iframe?.clientWidth || 400,
      maxHeight: 600
    }
  }, [isPage])

  /** 给界面的显示方式：整页的应用永远是 fullscreen（入口规范：所有入口都按 fullscreen 开） */
  const hostDisplayMode = useCallback((): 'inline' | 'fullscreen' => (isPage ? 'fullscreen' : displayModeRef.current), [isPage])

  const notifyHostContextChanged = useCallback((): void => {
    const iframe = iframeRef.current
    iframe?.contentWindow?.postMessage({
      jsonrpc: '2.0',
      method: MCP_METHODS.HOST_CONTEXT_CHANGED,
      params: {
        displayMode: hostDisplayMode(),
        containerDimensions: getContainerDimensions()
      }
    }, '*')
  }, [getContainerDimensions, hostDisplayMode])

  const setHostDisplayMode = useCallback((nextMode: 'inline' | 'fullscreen'): void => {
    displayModeRef.current = nextMode
    setDisplayMode(nextMode)
    notifyHostContextChanged()
  }, [notifyHostContextChanged])

  // SDK 会发 ui/notifications/size-changed,用它来动态调整 iframe 大小,避免大量空白
  const [iframeSize, setIframeSize] = useState<{ width?: number; height?: number }>({})

  // 权限状态机:loading → gate(需用户确认) → ready(可渲染 iframe)
  const [permState, setPermState] = useState<'loading' | 'gate' | 'ready'>('loading')
  // 当前已授权能力(经 main 持久化校验后过滤过的合法值)
  const [grantedCaps, setGrantedCaps] = useState<string[]>([])
  // 握手回复里要报已授权能力;放 ref 里,授权变化不必重挂消息监听
  const grantedCapsRef = useRef<string[]>([])
  grantedCapsRef.current = grantedCaps
  // App 请求里 KNOWN_CAPS 之外的(忽略,只用 known 的做 gate)
  const requestedKnown = useMemo(() => {
    if (!payload?.permissions) return []
    return payload.permissions.filter(p => KNOWN_CAPS.has(p))
  }, [payload])

  // 加载已有授权,决定是否需要弹 gate
  useEffect(() => {
    if (!payload) { setPermState('ready'); return }
    if (requestedKnown.length === 0) { setPermState('ready'); setGrantedCaps([]); return }

    let cancelled = false
    setPermState('loading')
    const api = (window as any).api
    const fetchPerms = api?.getMcpAppPerms
      ? api.getMcpAppPerms(payload.serverName, payload.serverBinding, payload.conversationId)
      : Promise.resolve([])
    fetchPerms.then((existing: string[]) => {
      if (cancelled) return
      const have = new Set(existing || [])
      const missing = requestedKnown.filter(p => !have.has(p))
      setGrantedCaps(Array.from(have).filter(p => requestedKnown.includes(p)))
      setPermState(missing.length > 0 ? 'gate' : 'ready')
    }).catch(() => { if (!cancelled) setPermState('ready') })
    return () => { cancelled = true }
  }, [payload, requestedKnown])

  const srcDoc = useMemo(() => {
    if (!payload) return ''
    return injectBootstrap(payload.html, payload)
  }, [payload])

  const handleApprove = useCallback(async () => {
    if (!payload) return
    const api = (window as any).api
    if (typeof api?.approveMcpAppPerms === 'function') {
      const updated = await api.approveMcpAppPerms(payload.serverName, payload.serverBinding, requestedKnown, payload.conversationId)
      setGrantedCaps((updated || []).filter((p: string) => requestedKnown.includes(p)))
    } else {
      setGrantedCaps(requestedKnown)
    }
    setPermState('ready')
  }, [payload, requestedKnown])

  const handleSkip = useCallback(() => {
    setGrantedCaps([])
    setPermState('ready')
  }, [])

  // 主题 / 字号缩放变了、界面那块区域的大小变了：告诉界面，它才能跟着换色、重排（规范的 host-context-changed）
  useEffect(() => {
    const post = (params: Record<string, unknown>): void => {
      if (!viewReadyRef.current) return
      iframeRef.current?.contentWindow?.postMessage({ jsonrpc: '2.0', method: MCP_METHODS.HOST_CONTEXT_CHANGED, params }, '*')
    }
    let themeFrame = 0
    let lastLook = ''
    // 主题、强调色、字号缩放都落在根元素的 class / style / data-* 上；算出来的值没变就不发
    const themeObserver = new MutationObserver(() => {
      cancelAnimationFrame(themeFrame)
      themeFrame = requestAnimationFrame(() => {
        const look = { theme: currentMcpAppTheme(), styles: { variables: buildMcpAppHostStyleVariables() } }
        const key = JSON.stringify(look)
        if (lastLook && key !== lastLook) post(look)
        lastLook = key
      })
    })
    lastLook = JSON.stringify({ theme: currentMcpAppTheme(), styles: { variables: buildMcpAppHostStyleVariables() } })
    themeObserver.observe(document.documentElement, { attributes: true })
    let sizeFrame = 0
    let lastSize = ''
    const sizeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(sizeFrame)
      sizeFrame = requestAnimationFrame(() => {
        const frame = iframeRef.current
        // 藏到后台时宽高是 0：不报，回到前台时尺寸没变也就不用报
        if (!frame || frame.clientWidth === 0) return
        const dims = getContainerDimensions()
        const key = JSON.stringify(dims)
        if (key === lastSize) return
        const first = lastSize === ''
        lastSize = key
        if (!first) post({ containerDimensions: dims })
      })
    })
    const frame = iframeRef.current
    if (frame) sizeObserver.observe(isPage ? frame : frame.parentElement ?? frame)
    return () => {
      cancelAnimationFrame(themeFrame)
      cancelAnimationFrame(sizeFrame)
      themeObserver.disconnect()
      sizeObserver.disconnect()
    }
  // iframe 要等权限那一关过了（permState === 'ready'）才在：那时重挂一次
  }, [getContainerDimensions, isPage, permState])

  // postMessage 桥 — 实现 MCP Apps 协议(基于 @modelcontextprotocol/ext-apps@0.4.0)
  // 关键流程:
  //  1. iframe 加载完用 SDK 发 ui/initialize 请求 → host 响应 hostInfo + hostContext
  //  2. iframe 发 ui/notifications/initialized 通知
  //  3. host 主动推 ui/notifications/tool-result(包含 structuredContent)→ iframe 的 ontoolresult 触发渲染
  //  4. iframe 反向 tools/call → host 代理到同 server(三道安全门)
  useEffect(() => {
    if (!payload) return
    const appPayload = payload
    const pageAppId = `${appPayload.serverName}::${appPayload.toolName}`
    viewReadyRef.current = false
    let disposed = false
    let toolResultSent = false
    let pendingAppCalls = 0
    // 整页打开：壳先挂出来，入口工具的结果后到
    const late = pendingResultRef.current
    // 整页打开（结果后到）不用隔那一下；界面要是一收到 tool-input 就自己调起工具来，pushToolResult 照样会等它调完
    const settleMs = late ? 0 : RESULT_SETTLE_MS
    let lateResult: McpAppLateResult = null
    let resultReady = !late
    let initializedAt = 0
    // 宿主发给界面、等它答复的请求（目前只有 teardown）
    const hostRequests = new Map<string, () => void>()
    let hostRequestSeq = 0
    // 确认框一次只问一件：界面同时发来几个要确认的调用时排队问，不然后一个会把前一个顶掉、前一个永远等不到答复。
    // 每次都问，不记「以后都允许」——会问的只有删除 / 覆盖数据这一类
    let confirmQueue: Promise<unknown> = Promise.resolve()
    // 正开着的那个确认框：这一页被卸载时当成「不允许」收掉
    let settleOpenConfirm: ((approved: boolean) => void) | null = null
    const askToolConfirm = (toolName: string, action: string): Promise<boolean> => {
      const next = confirmQueue.then(async () => {
        if (disposed) return false
        const approved = await new Promise<boolean>(resolve => {
          settleOpenConfirm = resolve
          setToolConfirm({ toolName, action, resolve })
        })
        settleOpenConfirm = null
        setToolConfirm(null)
        return approved
      })
      confirmQueue = next.catch(() => undefined)
      return next
    }
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    let maxTimer: ReturnType<typeof setTimeout> | null = null
    let lastAppMessageAt = 0
    const api = (window as any).api
    // 界面发起、还没回来的工具调用：界面的请求号 → 我们给这次调用的号。
    // 界面要了进度（_meta.progressToken）就把 server 报的进度按它的令牌转回去；界面取消就把调用掐掉、不再回它
    const inflight = new Map<string, { callId: string; progressToken?: string | number; cancelled?: boolean }>()
    const stopProgress = typeof api?.onMcpAppCallProgress === 'function'
      ? api.onMcpAppCallProgress((callId: string, progress: { progress: number; total?: number; message?: string }) => {
        inflight.forEach(call => {
          if (call.callId !== callId || call.progressToken === undefined || call.cancelled) return
          iframeRef.current?.contentWindow?.postMessage({
            jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: call.progressToken, ...progress }
          }, '*')
        })
      })
      : undefined
    const reply = (id: unknown, result: Record<string, unknown>): void => {
      iframeRef.current?.contentWindow?.postMessage({ jsonrpc: '2.0', id, result }, '*')
    }
    const replyError = (id: unknown, code: number, message: string): void => {
      iframeRef.current?.contentWindow?.postMessage({ jsonrpc: '2.0', id, error: { code, message } }, '*')
    }

    const clearSettleTimer = (): void => {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
    }

    const clearMaxTimer = (): void => {
      if (maxTimer) {
        clearTimeout(maxTimer)
        maxTimer = null
      }
    }

    const pushToolInput = (): void => {
      // 关键:say-server 这类双向流式 App 的 view 在 app.ontoolinput 回调里才初始化 audio context
      // 等服务端流。漏推这条 → audioContextRef 永不被设 → 点 play 静默 3s 超时返回。
      // 单向 App (qr / budget) 不依赖 ontoolinput 也能跑,所以之前没暴露问题。
      const iframe = iframeRef.current
      iframe?.contentWindow?.postMessage({
        jsonrpc: '2.0',
        method: MCP_METHODS.TOOL_INPUT,
        params: {
          arguments: appPayload.args
        }
      }, '*')
    }

    function scheduleToolResult(delayMs: number): void {
      if (toolResultSent) return
      clearSettleTimer()
      settleTimer = setTimeout(() => pushToolResult(false), delayMs)
    }

    function pushToolResult(force = false): void {
      if (toolResultSent || !resultReady) return
      if (!force && pendingAppCalls > 0) {
        scheduleToolResult(120)
        return
      }
      toolResultSent = true
      clearSettleTimer()
      clearMaxTimer()
      const iframe = iframeRef.current
      // 同时推 content + structuredContent — SDK 的 ontoolresult 回调能拿到完整 MCP tool result
      const source = lateResult ?? { content: appPayload.contentBlocks, structuredContent: appPayload.structuredContent }
      const content = (source.content && source.content.length > 0)
        ? source.content
        : (appPayload.result ? [{ type: 'text', text: appPayload.result }] : [])
      const params: Record<string, any> = { content }
      if (source.structuredContent !== undefined) {
        params.structuredContent = source.structuredContent
      }
      if (lateResult?.isError) params.isError = true
      iframe?.contentWindow?.postMessage({
        jsonrpc: '2.0',
        method: MCP_METHODS.TOOL_RESULT,
        params
      }, '*')
    }

    late?.then(result => {
      if (disposed || !result) return
      lateResult = result
      resultReady = true
      if (initializedAt) scheduleToolResult(Math.max(0, settleMs - (Date.now() - initializedAt)))
    }).catch(() => undefined)

    if (controlRef) {
      controlRef.current = {
        teardown: () => new Promise<void>(resolve => {
          const target = iframeRef.current?.contentWindow
          if (!viewReadyRef.current || !target) { resolve(); return }
          const id = `host-${++hostRequestSeq}`
          const done = (): void => { clearTimeout(timer); hostRequests.delete(id); resolve() }
          const timer = setTimeout(done, TEARDOWN_WAIT_MS)
          hostRequests.set(id, done)
          target.postMessage({ jsonrpc: '2.0', id, method: MCP_METHODS.RESOURCE_TEARDOWN, params: {} }, '*')
        })
      }
    }

    const onMsg = async (e: MessageEvent): Promise<void> => {
      const iframe = iframeRef.current
      if (!iframe || e.source !== iframe.contentWindow) return
      const m = e.data
      if (!m || typeof m !== 'object') return

      // 界面对宿主请求的答复
      if (m.id !== undefined && m.method === undefined) {
        hostRequests.get(String(m.id))?.()
        return
      }

      // ui/initialize — iframe 用 SDK 发的握手请求
      // 精简响应:只填 SDK 必需字段(zod schema 通过),可选字段全省略,避免校验失败
      if (m.method === MCP_METHODS.UI_INITIALIZE && m.id !== undefined) {
        const requested = m.params?.protocolVersion
        // 发消息、报状态要有一条对话接着：对话里的卡片接它自己那条，整页的应用接「当前这条」
        const canReachChat = !!appPayload.conversationId || isPage
        const sandboxPermissions = Object.fromEntries(
          grantedCapsRef.current.filter(c => SPEC_PERMISSION_KEYS[c]).map(c => [SPEC_PERMISSION_KEYS[c], {}])
        )
        const approvedCsp = normalizeMcpAppCsp(appPayload.csp)
        reply(m.id, {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
          hostInfo: { name: 'OpenPipal', version: '1.0.0' },
          hostCapabilities: {
            openLinks: {},
            downloadFile: {},
            serverTools: {},
            serverResources: {},
            logging: {},
            sandbox: {
              ...(Object.keys(sandboxPermissions).length ? { permissions: sandboxPermissions } : {}),
              ...(approvedCsp ? { csp: approvedCsp } : {})
            },
            ...(canReachChat ? {
              updateModelContext: { text: {}, structuredContent: {} },
              message: { text: {} }
            } : {})
          },
          hostContext: {
            toolInfo: { tool: { name: appPayload.toolName, inputSchema: { type: 'object' } } },
            theme: currentMcpAppTheme(),
            styles: { variables: buildMcpAppHostStyleVariables() },
            displayMode: hostDisplayMode(),
            availableDisplayModes: isPage ? ['fullscreen'] : ['inline', 'fullscreen'],
            containerDimensions: getContainerDimensions(),
            locale: navigator.language,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            platform: 'desktop',
            userAgent: 'OpenPipal',
            deviceCapabilities: { touch: navigator.maxTouchPoints > 0, hover: window.matchMedia('(hover: hover)').matches }
          }
        })
        return
      }

      // iframe 完成初始化通知 → 顺序推 tool-input(让 view 知道调用上下文 + 启动流式 init)
      // → 然后推 tool-result(投递实际结果)。这两条对单向 App 等价于"双发同一信息",
      // 但对 say 这类需 ontoolinput 触发 audio context 创建的双向 App 是必需的
      if (m.method === MCP_METHODS.UI_INITIALIZED) {
        viewReadyRef.current = true
        initializedAt = Date.now()
        pushToolInput()
        // Some Apps do async setup inside ontoolinput before they can safely
        // consume the final result. Say's TTS view, for example, must create a
        // queue and enqueue text before tool-result closes the stream.
        scheduleToolResult(settleMs)
        maxTimer = setTimeout(() => pushToolResult(true), 1800)
        return
      }

      // 反向 tools/call — iframe 借 host 代理调同 server 工具
      if (m.method === MCP_METHODS.TOOLS_CALL && m.id !== undefined) {
        const params = m.params || {}
        const toolName = typeof params.name === 'string' ? params.name : ''
        const args = (params.arguments && typeof params.arguments === 'object') ? params.arguments : {}
        if (typeof api?.callMcpFromApp !== 'function') {
          iframe.contentWindow?.postMessage({
            jsonrpc: '2.0', id: m.id,
            error: { code: -32603, message: 'Bridge unavailable' }
          }, '*')
          return
        }
        pendingAppCalls++
        const call: { callId: string; progressToken?: string | number; cancelled?: boolean } = {
          callId: crypto.randomUUID(),
          ...(typeof params._meta?.progressToken === 'string' || typeof params._meta?.progressToken === 'number'
            ? { progressToken: params._meta.progressToken } : {})
        }
        inflight.set(String(m.id), call)
        try {
          let res = await api.callMcpFromApp(
            appPayload.serverName,
            appPayload.serverBinding,
            toolName,
            args,
            appPayload.conversationId,
            undefined,
            call.callId
          )
          if (res?.needsConfirmation && !appPayload.conversationId) {
            const approved = await askToolConfirm(toolName, typeof res.action === 'string' ? res.action : '')
            res = approved
              ? await api.callMcpFromApp(appPayload.serverName, appPayload.serverBinding, toolName, args, undefined, true, call.callId)
              // 这句话应用多半原样摆给用户看：说人话，不带工具名
              : { ok: false, error: '已取消' }
          }
          // 界面已经取消了这次调用：按协议不再回它
          if (call.cancelled) return
          if (res?.ok) {
            // 把 content + structuredContent 双轨完整推回,让 SDK 的 callServerTool 解析两者
            const result: Record<string, any> = {
              content: res.content || (res.result ? [{ type: 'text', text: res.result }] : [])
            }
            if (res.structuredContent !== undefined) result.structuredContent = res.structuredContent
            if (res.isError) result.isError = true
            iframe.contentWindow?.postMessage({
              jsonrpc: '2.0', id: m.id, result
            }, '*')
          } else {
            iframe.contentWindow?.postMessage({
              jsonrpc: '2.0', id: m.id,
              error: { code: -32000, message: res?.error || 'call failed' }
            }, '*')
          }
        } catch (err: any) {
          if (!call.cancelled) {
            iframe.contentWindow?.postMessage({
              jsonrpc: '2.0', id: m.id,
              error: { code: -32603, message: err?.message || 'bridge error' }
            }, '*')
          }
        } finally {
          inflight.delete(String(m.id))
          pendingAppCalls = Math.max(0, pendingAppCalls - 1)
          scheduleToolResult(120)
        }
        return
      }

      // 界面取消了它发起的一次调用（比如应用里的「停止」）：把 server 那头也掐掉
      if (m.method === 'notifications/cancelled') {
        const call = inflight.get(String(m.params?.requestId))
        if (call) {
          call.cancelled = true
          api?.cancelMcpAppCall?.(call.callId)
        }
        return
      }

      if (m.method === MCP_METHODS.REQUEST_DISPLAY_MODE && m.id !== undefined) {
        // 整页的应用已经占满主区，没有别的显示方式可换
        if (isPage) { reply(m.id, { mode: 'fullscreen' }); return }
        const requestedMode = m.params?.mode === 'fullscreen' ? 'fullscreen' : 'inline'
        const nextMode = requestedMode
        displayModeRef.current = nextMode
        setDisplayMode(nextMode)
        iframe.contentWindow?.postMessage({
          jsonrpc: '2.0',
          id: m.id,
          result: { mode: nextMode }
        }, '*')
        notifyHostContextChanged()
        return
      }

      // 应用报"我现在什么状态":存到主进程,下一句用户消息时随运行时上下文带给 AI(只带最新一份)
      if (m.method === MCP_METHODS.UPDATE_MODEL_CONTEXT && m.id !== undefined) {
        if (isPage) {
          const res = await reportPageAppContext(pageAppId, {
            serverName: appPayload.serverName, serverBinding: appPayload.serverBinding, toolName: appPayload.toolName,
            content: m.params?.content, structuredContent: m.params?.structuredContent
          })
          reply(m.id, res?.isError ? { isError: true } : {})
          return
        }
        if (!appPayload.conversationId || typeof api?.updateMcpAppModelContext !== 'function') {
          reply(m.id, { isError: true })
          return
        }
        const res = await api.updateMcpAppModelContext(
          appPayload.serverName, appPayload.serverBinding, appPayload.toolName, appPayload.conversationId,
          m.params?.content, m.params?.structuredContent
        ).catch(() => ({ isError: true }))
        reply(m.id, res?.isError ? { isError: true } : {})
        return
      }

      // 应用替用户在对话里说一句:只在用户正操作这个界面时收(焦点在 iframe 上),并限频
      if (m.method === MCP_METHODS.MESSAGE && m.id !== undefined) {
        // 规范正文写的是一个内容块，SDK 的类型是数组：两种都认
        const raw = m.params?.content
        const blocks: any[] = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : []
        const text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
        const chat = useChatStore.getState()
        const now = Date.now()
        const userIsHere = isPage
          ? visibleRef.current
          : !!appPayload.conversationId && chat.activeConversationId === appPayload.conversationId
        if (!text || !userIsHere || document.activeElement !== iframe || now - lastAppMessageAt < APP_MESSAGE_MIN_INTERVAL_MS) {
          reply(m.id, { isError: true })
          return
        }
        lastAppMessageAt = now
        const role = useAppStore.getState().currentRole?.name || 'general'
        if (isPage) {
          // 整页的应用不属于哪条对话：缺省发进当前这条，声明 target:"new" 的另开一条（入口规范的 openai/message）。
          // 发出去就切到对话——留在应用里的话，用户点了按钮却看不到任何反应
          const wantsNew = m.params?._meta?.['openai/message']?.target === 'new'
          useAppStore.getState().setActiveView('chat')
          if (wantsNew) {
            await chat.newConversation(role)
            void useChatStore.getState().sendMessage(text, role)
          } else if (chat.isStreaming) chat.enqueuePending(text)
          else void chat.sendMessage(text, role)
          reply(m.id, {})
          return
        }
        if (chat.isStreaming) chat.enqueuePending(text)
        else void chat.sendMessage(text, role)
        reply(m.id, {})
        return
      }

      if (m.method === MCP_METHODS.OPEN_LINK && m.id !== undefined) {
        const res = typeof api?.openMcpAppLink === 'function'
          ? await api.openMcpAppLink(String(m.params?.url ?? '')).catch(() => ({ isError: true }))
          : { isError: true }
        reply(m.id, res?.isError ? { isError: true } : {})
        return
      }

      if (m.method === MCP_METHODS.DOWNLOAD_FILE && m.id !== undefined) {
        const res = typeof api?.downloadMcpAppFile === 'function'
          ? await api.downloadMcpAppFile(appPayload.serverName, appPayload.serverBinding, m.params?.contents, appPayload.conversationId)
            .catch(() => ({ isError: true }))
          : { isError: true }
        reply(m.id, res?.isError ? { isError: true } : {})
        return
      }

      if (m.method === MCP_METHODS.RESOURCES_READ && m.id !== undefined) {
        if (typeof api?.readMcpResourceFromApp !== 'function') { replyError(m.id, -32601, 'resources/read unavailable'); return }
        const res = await api.readMcpResourceFromApp(
          appPayload.serverName, appPayload.serverBinding, String(m.params?.uri ?? ''), appPayload.conversationId
        ).catch((err: any) => ({ ok: false, error: err?.message }))
        if (res?.ok) reply(m.id, { contents: res.contents || [] })
        else replyError(m.id, -32000, res?.error || 'resources/read failed')
        return
      }

      if (m.method === MCP_METHODS.TOOLS_LIST && m.id !== undefined) {
        if (typeof api?.listMcpToolsFromApp !== 'function') { replyError(m.id, -32601, 'tools/list unavailable'); return }
        const res = await api.listMcpToolsFromApp(appPayload.serverName, appPayload.serverBinding, appPayload.conversationId)
          .catch((err: any) => ({ ok: false, error: err?.message }))
        if (res?.ok) reply(m.id, { tools: res.tools || [] })
        else replyError(m.id, -32000, res?.error || 'tools/list failed')
        return
      }

      if (m.method === 'ping' && m.id !== undefined) {
        reply(m.id, {})
        return
      }

      // 应用的日志:只进开发者控制台,不打扰用户
      if (m.method === 'notifications/message') {
        console.debug(`[MCP App ${appPayload.serverName}/${appPayload.toolName}]`, m.params?.level, m.params?.data)
        return
      }

      // ui/notifications/size-changed — SDK 用 ResizeObserver 测 documentElement 大小后发的
      // 拿到后把 iframe 收缩到内容大小,避免固定高度造成大量空白
      if (m.method === MCP_METHODS.SIZE_CHANGED) {
        const w = m.params?.width
        const h = m.params?.height
        const nextW = typeof w === 'number' && w > 0 ? w : undefined
        const nextH = typeof h === 'number' && h > 0 ? h : undefined
        // 同尺寸不重设 state,防止 ResizeObserver 高频抖动 → 多余 re-render
        setIframeSize(prev => (prev.width === nextW && prev.height === nextH) ? prev : { width: nextW, height: nextH })
        return
      }
      // 界面自己说「我可以关了」(草案):交给外面决定怎么关(整页的应用会先走 teardown 再收起)
      if (m.method === MCP_METHODS.REQUEST_TEARDOWN) {
        onRequestCloseRef.current?.()
        return
      }
      // 其它通知 — 暂忽略
      if (m.id === undefined) return

      // 没实现的请求(sampling/createMessage 等)一律明确回「没有这个方法」:不回的话界面会一直等
      if (typeof m.method === 'string') replyError(m.id, -32601, `Method not implemented: ${m.method}`)
    }
    window.addEventListener('message', onMsg)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isPage || event.key !== 'Escape' || displayModeRef.current !== 'fullscreen') return
      setHostDisplayMode('inline')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      disposed = true
      viewReadyRef.current = false
      // 这一页没了：它还没回来的调用没人等了，掐掉（比如背后一个 Pal 正干到一半）
      inflight.forEach(call => { call.cancelled = true; api?.cancelMcpAppCall?.(call.callId) })
      stopProgress?.()
      settleOpenConfirm?.(false)
      if (controlRef) controlRef.current = null
      hostRequests.forEach(done => done())
      clearSettleTimer()
      clearMaxTimer()
      window.removeEventListener('message', onMsg)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [payload, getContainerDimensions, notifyHostContextChanged, setHostDisplayMode, hostDisplayMode, isPage, controlRef])

  if (!payload) {
    return (
      <div className="flex-1 flex items-center justify-center text-surface-400 text-sw-sm">
        {t('artifacts.mcpApp.invalidPayload')}
      </div>
    )
  }

  // iframe allow 属性 — 只放已授权的合法能力,顺序无关,;空值时省略整个属性
  // 注意:必须在 mount 前确定,iframe 一旦渲染再修改 allow 不会重新协商权限
  const allowAttr = grantedCaps.length > 0 ? grantedCaps.join('; ') : undefined
  const frameHeight = isFullscreen
    ? 'calc(100vh - 28px)'
    : iframeSize.height ? `${Math.min(iframeSize.height, 600)}px` : '360px'

  return (
    <div className={
      isFullscreen
        ? 'fixed inset-0 z-[9999] flex flex-col min-h-0 bg-white dark:bg-surface-0'
        : 'relative flex-1 flex flex-col min-h-0 bg-white dark:bg-surface-0'
    }>
      {chrome === 'card' && <div className="shrink-0 h-7 px-3 flex items-center text-sw-xs text-surface-400 border-b border-surface-100 bg-surface-50 dark:bg-surface-50/50 gap-2">
        {appInfo ? (
          // 认得出是哪个应用：和左栏、整页同一个图标同一个名字
          <>
            <AppIcon app={appInfo} />
            <span className="shrink-0 font-medium text-ink-secondary">{appInfo.title}</span>
            <span className="min-w-0 flex-1 truncate">{appInfo.pluginName || payload.serverName}</span>
          </>
        ) : (
          <>
            <span className="shrink-0">{t('artifacts.mcpApp.title')}</span>
            <span className="shrink-0 text-surface-300">·</span>
            <span className="min-w-0 flex-1 truncate">{payload.serverName} / {payload.toolName}</span>
          </>
        )}
        {grantedCaps.length > 0 && (
          <>
            <span className="shrink-0 text-surface-300">·</span>
            <span
              className="shrink-0 text-brand-500"
              title={t('artifacts.mcpApp.grantedTitle', { capabilities: grantedCaps.join(', ') })}
            >
              {t('artifacts.mcpApp.permissionCount', { count: grantedCaps.length })}
            </span>
          </>
        )}
        <button
          type="button"
          onClick={() => setHostDisplayMode(isFullscreen ? 'inline' : 'fullscreen')}
          className="ml-auto shrink-0 inline-flex h-5 w-5 items-center justify-center rounded text-surface-400 hover:text-surface-700 hover:bg-surface-100 transition-colors"
          title={isFullscreen ? t('artifacts.mcpApp.exitFullscreen') : t('artifacts.mcpApp.enterFullscreen')}
          aria-label={isFullscreen ? t('artifacts.mcpApp.exitFullscreen') : t('artifacts.mcpApp.enterFullscreen')}
        >
          {isFullscreen ? <Minimize className="w-3.5 h-3.5" /> : <Maximize className="w-3.5 h-3.5" />}
        </button>
        {appEntry && !isFullscreen && (
          <>
            <button
              type="button"
              data-testid="mcp-app-open-page"
              onClick={() => useAppStore.getState().openAppPage(appEntry.id)}
              className="shrink-0 inline-flex h-5 w-5 items-center justify-center rounded text-surface-400 hover:text-surface-700 hover:bg-surface-100 transition-colors"
              title={t('artifacts.mcpApp.openPage')}
              aria-label={t('artifacts.mcpApp.openPage')}
            >
              <PanelTop className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="mcp-app-pin"
              onClick={() => { void useAppsStore.getState().setPinned(appEntry.id, !appEntry.pinned) }}
              className="shrink-0 inline-flex h-5 w-5 items-center justify-center rounded text-surface-400 hover:text-surface-700 hover:bg-surface-100 transition-colors"
              title={t(appEntry.pinned ? 'artifacts.mcpApp.unpin' : 'artifacts.mcpApp.pin')}
              aria-label={t(appEntry.pinned ? 'artifacts.mcpApp.unpin' : 'artifacts.mcpApp.pin')}
            >
              {appEntry.pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
            </button>
          </>
        )}
      </div>}

      {permState === 'loading' ? (
        <div className="flex-1 flex items-center justify-center text-surface-400 text-sw-sm">
          {t('artifacts.mcpApp.loadingPermissions')}
        </div>
      ) : permState === 'gate' ? (
        <PermissionGate
          serverName={payload.serverName}
          requested={requestedKnown}
          onApprove={handleApprove}
          onSkip={handleSkip}
        />
      ) : (
        // autoSize=true(inline 场景):iframe 永远 100% 宽(等于聊天气泡宽度),高度跟随 SDK 报告自适应。
        // 不用 SDK 的宽度建议——很多 server 假设桌面宽度(600px+),OpenPipal 侧栏才 400px,
        // 强制 iframe 100% 宽逼 server 内部走响应式布局,避免横向裁剪。
        // 高度方向:用 SDK 的 height 上限收缩,首屏给个合理 360px(够看 QR / 一行文字)
        <iframe
          ref={iframeRef}
          title={`mcp-app-${payload.toolName}`}
          srcDoc={srcDoc}
          // allow-forms：<form> 的 submit 事件（回车提交）是最常见的写法，不放开的话浏览器在事件触发前就拦掉，
          // 界面上点「添加」什么都不发生（2026-11-26 样板应用实撞）。真的提交被 CSP 的 form-action 'none' 拦住
          sandbox="allow-scripts allow-forms"
          allow={allowAttr}
          className={autoSize && !isFullscreen ? 'w-full border-0 bg-white block' : 'flex-1 w-full border-0 bg-white'}
          style={autoSize || isFullscreen ? {
            height: frameHeight,
            transition: isFullscreen ? undefined : 'height 0.2s'
          } : undefined}
        />
      )}
      {toolConfirm && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-surface-0/80 backdrop-blur-sm p-4" data-testid="mcp-app-tool-confirm">
          <div className="w-full max-w-sm rounded-xl border border-border bg-surface-0 p-4 space-y-3 shadow-lg">
            <p className="text-sw-base font-medium text-ink-primary break-words">{t('artifacts.mcpApp.toolConfirmTitle', { app: appTitle })}</p>
            <p className="text-sw-sm text-ink-secondary break-words">
              {/* 有说明就只摆说明：工具名（clear_done 这种）是给程序看的，用户看了也不知道是什么 */}
              {toolConfirm.action || toolConfirm.toolName}
            </p>
            <p className="text-sw-sm text-danger break-words">{t('artifacts.mcpApp.toolConfirmDestructive')}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="op-btn op-btn-secondary op-btn-sm" data-testid="mcp-app-tool-deny" onClick={() => toolConfirm.resolve(false)}>{t('artifacts.mcpApp.toolConfirmDeny')}</button>
              <button type="button" className="op-btn op-btn-danger op-btn-sm" data-testid="mcp-app-tool-allow" onClick={() => toolConfirm.resolve(true)}>{t('artifacts.mcpApp.toolConfirmAllow')}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
