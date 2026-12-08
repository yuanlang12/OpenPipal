/**
 * MCP Apps 的安全白名单（CSP）与设备权限：从 server 声明里取合法值、拼成 iframe 用的 CSP。
 *
 * 规范（ext-apps 2026-01-26）：csp / permissions 写在 `resources/read` 返回的内容项 `_meta.ui` 上；
 * 没声明就用最严的默认值，宿主只能更严、不能放进没声明的来源。这里是永久安全机制，不是拐杖。
 * main 读声明时用 normalize*，渲染层拼 srcdoc 时再用 buildMcpAppCsp——拼之前每个来源都再校验一遍，
 * 落盘的对话记录被改过也拼不出放宽的策略。
 */

export interface McpAppCsp {
  connectDomains?: string[]
  resourceDomains?: string[]
  frameDomains?: string[]
  baseUriDomains?: string[]
}

const CSP_KEYS = ['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains'] as const
const MAX_DOMAINS_PER_KEY = 32

/**
 * 只认 `scheme://host[:port]`，host 可带一个前导 `*.` 通配。http / ws 只放本机（开发服务器），
 * 其余必须加密。空白、引号、分号等一律拒——这些字符能把一条来源变成新的 CSP 指令。
 */
export function isAllowedCspSource(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 253) return false
  const m = /^(https|wss|http|ws):\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::(\d{1,5}))?$/i.exec(value)
  if (!m) return false
  const [, scheme, wildcard, host, port] = m
  if (port && Number(port) > 65535) return false
  if (scheme === 'http' || scheme === 'ws') {
    return !wildcard && (host === 'localhost' || host === '127.0.0.1')
  }
  return true
}

export function normalizeMcpAppCsp(raw: unknown): McpAppCsp | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: McpAppCsp = {}
  for (const key of CSP_KEYS) {
    const list = (raw as Record<string, unknown>)[key]
    if (!Array.isArray(list)) continue
    const valid = Array.from(new Set(list.filter(isAllowedCspSource))).slice(0, MAX_DOMAINS_PER_KEY)
    if (valid.length > 0) out[key] = valid
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 规范的对象形状 `{ camera: {}, clipboardWrite: {} }` 与我们早期的数组形状都认，统一成 iframe allow 用的名字 */
const PERMISSION_NAMES: Record<string, string> = {
  camera: 'camera',
  microphone: 'microphone',
  geolocation: 'geolocation',
  clipboardWrite: 'clipboard-write',
  'clipboard-write': 'clipboard-write',
  'clipboard-read': 'clipboard-read',
  fullscreen: 'fullscreen',
  autoplay: 'autoplay',
}

export function normalizeMcpAppPermissions(raw: unknown): string[] | undefined {
  const names = Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === 'string')
    : raw && typeof raw === 'object'
      ? Object.entries(raw as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null && v !== false).map(([k]) => k)
      : []
  const out = Array.from(new Set(names.map(n => PERMISSION_NAMES[n]).filter(Boolean)))
  return out.length > 0 ? out : undefined
}

/** 规范给的 CSP 拼法；没声明的类别回到默认（不联网、不嵌页面、不加载外部资源）。 */
export function buildMcpAppCsp(raw: unknown): string {
  const csp = normalizeMcpAppCsp(raw) || {}
  const res = (csp.resourceDomains || []).join(' ')
  const join = (...parts: string[]): string => parts.filter(Boolean).join(' ')
  return [
    "default-src 'none'",
    `script-src ${join("'self'", "'unsafe-inline'", res)}`,
    `style-src ${join("'self'", "'unsafe-inline'", res)}`,
    `connect-src ${csp.connectDomains?.length ? join("'self'", csp.connectDomains.join(' ')) : "'none'"}`,
    `img-src ${join("'self'", 'data:', res)}`,
    `font-src ${join("'self'", res)}`,
    `media-src ${join("'self'", 'data:', res)}`,
    `frame-src ${csp.frameDomains?.length ? csp.frameDomains.join(' ') : "'none'"}`,
    "object-src 'none'",
    `base-uri ${csp.baseUriDomains?.length ? csp.baseUriDomains.join(' ') : "'self'"}`,
    // 表单只许触发脚本里的 submit 处理，不许真的提交出去：iframe 放开了 allow-forms（见 McpAppPreview），
    // 这条不拦的话一个表单就能把数据 POST 到任意网站、顺带把这一帧带走。default-src 管不到 form-action，要单写
    "form-action 'none'",
  ].join('; ')
}
