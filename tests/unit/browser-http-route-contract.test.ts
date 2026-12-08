import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isBrowserRouteAllowed, isPublicRendererPath, isRemoteRouteAllowed } from '../../src/main/local-http-auth'
import { isTeamRoutePath } from '../../src/main/http-team-routes'

interface BrowserFetchRoute {
  method: string
  pathname: string
  template: string
}

function browserFetchRoutes(source: string): BrowserFetchRoute[] {
  return source.split('fetch(').flatMap((segment) => {
    const url = segment.match(/^`\$\{API_BASE\}([^`]*)`/)
    if (!url) return []
    const method = segment.match(/method:\s*'([A-Z]+)'/)?.[1] || 'GET'
    const representative = url[1].replace(/\$\{[^}]*\}/g, 'sample')
    const pathname = new URL(representative, 'http://openpipal.local').pathname
    return [{ method, pathname, template: url[1] }]
  })
}

describe('browser HTTP client authorization contract', () => {
  const source = readFileSync(resolve('src/renderer/src/web-api-shim.ts'), 'utf8')
  const httpSource = readFileSync(resolve('src/main/http-server.ts'), 'utf8')
  const browserControlSource = readFileSync(resolve('src/main/browser-control.ts'), 'utf8')
  const extensionPageSource = readFileSync(resolve('src/main/extension-page.ts'), 'utf8')
  const gallerySource = readFileSync(resolve('src/renderer/src/components/artifacts/DesignSystemGallery.tsx'), 'utf8')
  const filesSource = readFileSync(resolve('src/renderer/src/components/artifacts/DesignSystemFiles.tsx'), 'utf8')
  const chatStoreSource = readFileSync(resolve('src/renderer/src/stores/chatStore.ts'), 'utf8')
  const routes = browserFetchRoutes(source)

  it('allowlists every dynamic route still called by the browser shim', () => {
    expect(routes.length).toBeGreaterThan(20)
    for (const route of routes) {
      if (REMOTE_PAGE_ONLY.has(`${route.method} ${route.pathname}`)) continue
      expect(
        isBrowserRouteAllowed(route.method, route.pathname),
        `${route.method} ${route.template} must be browser-allowlisted or replaced by an explicit stub`,
      ).toBe(true)
    }
  })

  // 只有远程访问页（顶层打开的那一种）才调的两条：插件那把口令照旧进不去，远程那道门放行（退出在验令牌之前就处理掉了）
  const REMOTE_PAGE_ONLY = new Set(['POST /api/chat/transcript-ack'])
  it('keeps remote-page-only routes out of the extension scope and inside the remote one', () => {
    const routeKeys = new Set(routes.map(route => `${route.method} ${route.pathname}`))
    for (const key of REMOTE_PAGE_ONLY) {
      expect(routeKeys, key).toContain(key)
      const [method, pathname] = key.split(' ')
      expect(isBrowserRouteAllowed(method, pathname), key).toBe(false)
    }
    expect(isRemoteRouteAllowed('POST', '/api/chat/transcript-ack', false)).toBe(true)
    // 只给插件的那几条，对外端口不开
    for (const [method, pathname] of [['POST', '/context'], ['POST', '/extension/register'], ['GET', '/settings/apps']] as const) {
      expect(isBrowserRouteAllowed(method, pathname)).toBe(true)
      expect(isRemoteRouteAllowed(method, pathname, false)).toBe(false)
    }
  })

  it('keeps native configuration, arbitrary local paths, and ACP MCP out of browser fetches', () => {
    const routeKeys = new Set(routes.map(route => `${route.method} ${route.pathname}`))
    expect(routeKeys).not.toContain('POST /api/config/model')
    expect(routeKeys).not.toContain('POST /api/config/model/test')
    expect(routeKeys).not.toContain('POST /api/config/clear-model')
    expect(routeKeys).not.toContain('POST /api/assets/upload-to-category')
    expect(routeKeys).not.toContain('POST /api/assets/delete')
    expect(routeKeys).not.toContain('POST /api/artifact/export-zip')
    expect([...routeKeys].some(route => route.includes('/api/acp/'))).toBe(false)

    expect(source).toContain("browserUnsupported('runtimeChrome.browserShim.features.saveModel')")
    expect(source).toContain("browserUnsupported('runtimeChrome.browserShim.features.testModel')")
    expect(source).toContain("browserUnsupported('runtimeChrome.browserShim.features.importLocalAsset')")
    expect(source).toContain("browserUnsupported('runtimeChrome.browserShim.features.deleteLocalAsset')")
    expect(source).toContain("browserUnsupported('runtimeChrome.browserShim.features.exportLocalDirectory')")
  })

  it('keeps first-turn role and configuration on the authenticated browser path', () => {
    expect(source).toContain('async updateConversationRole(conversationId: string, role: string)')
    expect(source).toContain('body: JSON.stringify({ role })')
    expect(source).toContain('conversationConfig?: any, conversationId?: string')
    expect(source).toContain('conversationConfig,\n          context: browserContext')
    expect(httpSource).toContain('await updateConversationRole(id, body.role)')
    expect(httpSource).toContain('await updateConversationConfig(conversationId, body.conversationConfig)')
    expect(chatStoreSource).toContain('const persisted = await window.api.updateConversationConfig(id, merged)')
    expect(chatStoreSource).toContain("assertPersistenceSucceeded(persisted, 'persist first-turn conversation config')")
    expect(chatStoreSource).toContain("if (!ok) throw new Error('Failed to persist first-turn conversation role')")
  })

  it('binds browser artifact loads to the active conversation instead of trusting a raw path', () => {
    expect(source).toContain('body: JSON.stringify({ ref, conversationId })')
    expect(httpSource).toContain('loadArtifact(body.ref, body.conversationId)')
    expect(httpSource).toContain("throw new Error('conversationId 必填')")
  })

  it('keeps the public installation guide path-free and CORS origin-bound', () => {
    expect(httpSource).not.toContain("Access-Control-Allow-Origin', '*")
    expect(httpSource).not.toContain('Documents/code/ClassIn')
    expect(extensionPageSource).not.toContain('EXTENSION_PATH_PLACEHOLDER')
    expect(extensionPageSource).toContain('openpipal-extension')
    expect(httpSource).toContain('getExtensionPageHtml(getLocaleState().locale)')
  })

  it('keeps user design-system files behind a process-lifetime read capability', () => {
    expect(isPublicRendererPath('GET', '/design-systems/demo/index.html')).toBe(false)
    expect(source).toContain('/api/assets/design-system-capability')
    expect(gallerySource).not.toContain("const BASE = 'http://127.0.0.1:3031/design-systems'")
    expect(filesSource).not.toContain("const BASE = 'http://127.0.0.1:3031/design-systems'")
    expect(gallerySource).toContain('getDesignSystemResourceBaseUrl')
    expect(filesSource).toContain('getDesignSystemResourceBaseUrl')
  })

  it('authenticates browser-control before adopting a command socket', () => {
    const connection = browserControlSource.slice(browserControlSource.indexOf("wss.on('connection'"))
    const authentication = connection.indexOf("msg.type !== 'register' || !auth.isBrowserTokenValid(msg.token)")
    const adoption = connection.indexOf('extSocket = ws')
    expect(connection).toContain('isStrictLoopbackHost(req.headers.host, getPort())')
    expect(connection).toContain('auth.isBoundExtensionOrigin(origin)')
    expect(authentication).toBeGreaterThan(-1)
    expect(adoption).toBeGreaterThan(authentication)
  })

  it('团队的路由不在浏览器插件那把口令的范围里（默认关；http-server 进团队路由前还会再判一次 principal）', () => {
    for (const [method, pathname] of [
      ['GET', '/api/teams'], ['POST', '/api/teams'], ['GET', '/api/teams/t1'], ['DELETE', '/api/teams/t1'],
      ['PUT', '/api/teams/t1/team-md'], ['POST', '/api/teams/t1/status'], ['POST', '/api/teams/t1/main'], ['GET', '/api/teams/t1/threads'],
      ['PUT', '/api/teams/t1/library'], ['DELETE', '/api/teams/t1/memory/x'], ['POST', '/api/team-threads/c1/resolve'],
      ['POST', '/api/usage/by-conversation'], ['GET', '/api/tasks'], ['POST', '/api/tasks'], ['GET', '/api/events']
    ] as const) {
      expect(isBrowserRouteAllowed(method, pathname), `${method} ${pathname}`).toBe(false)
      expect(isTeamRoutePath(pathname), pathname).toBe(true)
    }
    const server = readFileSync('src/main/http-server.ts', 'utf8')
    const gate = server.indexOf('if (isTeamRoutePath(pathname)) {')
    expect(gate).toBeGreaterThan(-1)
    // 只放本机原生口令和远程主人（远程那一路在更前面单独过 remote-access 的门），插件口令进不来
    expect(server.slice(gate, gate + 200)).toContain("if (principal !== 'native' && principal !== 'remote') {")
    // 别的路径不归团队路由管
    for (const pathname of ['/api/conversations', '/api/teamsx', '/api/agents', '/chat/stream']) expect(isTeamRoutePath(pathname), pathname).toBe(false)
  })
})
