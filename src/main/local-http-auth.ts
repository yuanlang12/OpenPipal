import { randomBytes, timingSafeEqual } from 'crypto'
import type { IncomingHttpHeaders } from 'http'
import { parseDesignSystemStaticCapabilityPath } from './design-system-resource'

export const NATIVE_AUTH_HEADER = 'x-openpipal-local-token'
export const LEGACY_ACP_AUTH_HEADER = 'x-openpipal-acp-token'
export const BROWSER_AUTH_HEADER = 'x-openpipal-browser-token'

/**
 * native = 本机适配器；browser = 本机浏览器插件；remote = 主人经远程访问的对外端口进来（remote-access.ts）；
 * app = 某个插件里的应用后端，只能用它自己的 Pal、碰自己的对话（app-principal.ts）
 */
export type LocalHttpPrincipal = 'native' | 'browser' | 'remote' | 'app'

export interface LocalHttpAuthentication {
  ok: true
  principal: LocalHttpPrincipal
}

export interface LocalHttpAuthenticationFailure {
  ok: false
  status: 401 | 403
  error: string
}

export type LocalHttpAuthenticationResult = LocalHttpAuthentication | LocalHttpAuthenticationFailure

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const EXTENSION_ORIGIN_PATTERN = /^chrome-extension:\/\/[a-p]{32}$/

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function tokenEquals(supplied: string | undefined, expected: string): boolean {
  if (!supplied || !TOKEN_PATTERN.test(supplied) || !TOKEN_PATTERN.test(expected)) return false
  const a = Buffer.from(supplied)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function bearerToken(value: string | undefined): string | undefined {
  const match = value?.match(/^Bearer ([A-Za-z0-9_-]+)$/)
  return match?.[1]
}

/** Reject DNS rebinding and requests sent to a stale/wrong OpenPipal port. */
export function isStrictLoopbackHost(host: string | string[] | undefined, actualPort: number): boolean {
  const value = firstHeader(host)?.toLowerCase()
  if (!value || !Number.isInteger(actualPort) || actualPort < 1 || actualPort > 65_535) return false
  return value === `localhost:${actualPort}` || value === `127.0.0.1:${actualPort}`
}

export function isExactChromeExtensionOrigin(origin: string | string[] | undefined): origin is string {
  return typeof origin === 'string' && EXTENSION_ORIGIN_PATTERN.test(origin)
}

export function isWebhookSecretValid(configured: string | undefined, supplied: string | undefined): boolean {
  if (!configured || !supplied) return false
  const a = Buffer.from(configured)
  const b = Buffer.from(supplied)
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * Browser authority is intentionally process-scoped and narrower than native
 * authority. The first exact Chrome extension origin to bootstrap a session is
 * pinned until the desktop process restarts. This blocks arbitrary web pages;
 * a malicious locally-installed extension or local process remains outside the
 * v1 threat boundary and should be addressed with native messaging/pairing.
 */
export class LocalHttpAuthBoundary {
  private readonly browserToken: string
  private readonly processNonce: string
  private boundExtensionOrigin: string | null = null

  constructor(
    private readonly nativeToken: string,
    browserToken: string = randomBytes(32).toString('base64url'),
  ) {
    if (!TOKEN_PATTERN.test(nativeToken) || !TOKEN_PATTERN.test(browserToken)) {
      throw new Error('Local HTTP authorization token is invalid')
    }
    this.browserToken = browserToken
    // Public liveness marker only: it lets the extension discard a token from
    // a prior desktop process without ever exposing that token through /health.
    this.processNonce = randomBytes(32).toString('base64url')
  }

  bindExtensionSession(origin: string | string[] | undefined): { ok: true; token: string; origin: string } | LocalHttpAuthenticationFailure {
    if (!isExactChromeExtensionOrigin(origin)) {
      return { ok: false, status: 403, error: 'Exact Chrome extension origin required' }
    }
    if (this.boundExtensionOrigin && this.boundExtensionOrigin !== origin) {
      return { ok: false, status: 403, error: 'A different browser extension is already bound' }
    }
    this.boundExtensionOrigin = origin
    return { ok: true, token: this.browserToken, origin }
  }

  getBoundExtensionOrigin(): string | null {
    return this.boundExtensionOrigin
  }

  getProcessNonce(): string {
    return this.processNonce
  }

  isBoundExtensionOrigin(origin: string | string[] | undefined): origin is string {
    return typeof origin === 'string' && origin === this.boundExtensionOrigin
  }

  isBrowserTokenValid(value: string | string[] | undefined): boolean {
    return tokenEquals(firstHeader(value), this.browserToken)
  }

  authenticate(headers: IncomingHttpHeaders): LocalHttpAuthenticationResult {
    const legacy = firstHeader(headers[LEGACY_ACP_AUTH_HEADER])
    const native = firstHeader(headers[NATIVE_AUTH_HEADER])
    const bearer = bearerToken(firstHeader(headers.authorization))
    const suppliedNative = legacy ?? native ?? bearer
    if (suppliedNative !== undefined) {
      return tokenEquals(suppliedNative, this.nativeToken)
        ? { ok: true, principal: 'native' }
        : { ok: false, status: 403, error: 'Invalid local authorization token' }
    }

    const suppliedBrowser = headers[BROWSER_AUTH_HEADER]
    if (suppliedBrowser !== undefined) {
      return this.isBrowserTokenValid(suppliedBrowser)
        ? { ok: true, principal: 'browser' }
        : { ok: false, status: 401, error: 'Invalid browser authorization token' }
    }

    return { ok: false, status: 401, error: 'Local authorization required' }
  }
}

/**
 * 网页那一侧的固定路由，每条写明谁能走：extension = 只有浏览器插件；both = 插件和远程页（主人经对外端口进来，remote-access.ts）都能。
 * 两边都是"默认关"：不在这张表里的谁都不能走；新加一条时要想清楚它该不该开在对外端口上，不写 both 就只给插件。
 */
const BROWSER_EXACT_ROUTES = new Map<string, 'extension' | 'both'>([
  ['POST /extension/register', 'extension'],
  ['POST /context', 'extension'],
  ['GET /settings/apps', 'extension'],
  ['POST /settings/disabled-apps', 'extension'],
  ['POST /settings/app-following', 'extension'],
  ['POST /chat/stream', 'both'],
  ['POST /api/permission', 'both'],
  ['GET /role/all', 'both'],
  ['GET /api/agents/list', 'both'],
  ['GET /api/config/model', 'both'],
  ['GET /api/config/providers', 'both'],
  ['GET /api/config/has-key', 'both'],
  ['GET /api/config/is-custom', 'both'],
  ['GET /api/locale', 'both'],
  ['PUT /api/locale', 'both'],
  ['GET /api/conversations', 'both'],
  ['POST /api/conversations', 'both'],
  ['GET /api/memory/archived', 'both'],
  ['POST /api/memory/restore', 'both'],
  ['GET /api/assets/list-tree', 'both'],
  ['GET /api/assets/list-design-systems', 'both'],
  ['GET /api/assets/design-system-resource', 'both'],
  ['GET /api/assets/design-system-capability', 'both'],
  ['POST /api/artifact/save', 'both'],
  ['POST /api/artifact/load', 'both'],
  ['POST /api/artifact/load-compiled', 'both'],
  ['GET /api/workspace/list-output-history', 'both'],
  ['POST /api/artifact/export-dc', 'both'],
  ['POST /api/artifact/export-pdf', 'both'],
  ['POST /api/openpipal/complete', 'both'],
  // 统一身份：浏览器顶栏的选择器要这一份列表（只读）
  ['GET /api/agents', 'both'],
])

/** 带参数的那几条（对话、消息、预设流程、设计系统清单、作品历史）：插件和远程页都能走 */
function isSharedDynamicRoute(verb: string, pathname: string): boolean {
  if (/^\/api\/conversations\/[^/]+$/.test(pathname)) {
    return verb === 'GET' || verb === 'PATCH' || verb === 'DELETE'
  }
  if (/^\/api\/conversations\/[^/]+\/messages$/.test(pathname)) {
    return verb === 'GET' || verb === 'POST' || verb === 'PUT'
  }
  if (pathname === '/api/chat/role-preflow') return verb === 'GET'
  if (pathname === '/api/assets/design-system-manifest') return verb === 'GET'
  if (pathname === '/api/assets/compiled-ds-manifest') return verb === 'GET'
  if (pathname === '/api/artifact/list-history') return verb === 'GET'
  return false
}

/** Browser scope is allowlisted. New dynamic routes therefore default closed. */
export function isBrowserRouteAllowed(method: string | undefined, pathname: string): boolean {
  const verb = method || 'GET'
  return BROWSER_EXACT_ROUTES.has(`${verb} ${pathname}`) || isSharedDynamicRoute(verb, pathname)
}

/**
 * 远程主人能走的路由：上表里标了 both 的、带参数的那几条、团队接口（`isTeamRoute` 由调用方用 http-team-routes 的
 * isTeamRoutePath 判好传进来），外加远程页回"这一轮存好了"。同样默认关。
 */
export function isRemoteRouteAllowed(method: string | undefined, pathname: string, isTeamRoute: boolean): boolean {
  if (isTeamRoute) return true
  const verb = method || 'GET'
  if (verb === 'POST' && pathname === '/api/chat/transcript-ack') return true
  return BROWSER_EXACT_ROUTES.get(`${verb} ${pathname}`) === 'both' || isSharedDynamicRoute(verb, pathname)
}

export function isPublicRendererPath(method: string | undefined, pathname: string): boolean {
  if (method !== 'GET') return false
  if (pathname === '/extension') return true
  if (parseDesignSystemStaticCapabilityPath(pathname)) return true
  if (pathname === '/') return true
  if (/^\/assets\/[A-Za-z0-9._/-]+$/.test(pathname) && !pathname.includes('..')) return true
  return /^\/(?:favicon|icon)(?:-[A-Za-z0-9._-]+)?\.(?:ico|png|svg)$/.test(pathname)
}

/**
 * After a desktop restart the extension still holds the prior process token.
 * Allow only a preflight/auth-failure response for known browser routes while
 * no origin is bound, so the client can observe 401 and bootstrap a new token.
 * This grants no route access and stops applying as soon as an origin is bound.
 */
export function canUseUnboundExtensionCors(
  boundOrigin: string | null,
  origin: string | string[] | undefined,
  method: string | undefined,
  pathname: string,
): boolean {
  if (boundOrigin !== null || !isExactChromeExtensionOrigin(origin)) return false
  if (method === 'GET' && pathname === '/health') return true
  if (method === 'POST' && pathname === '/extension/session') return true
  return isBrowserRouteAllowed(method, pathname)
}
