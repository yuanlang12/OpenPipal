import { describe, expect, it } from 'vitest'
import {
  buildMcpAppCsp,
  isAllowedCspSource,
  normalizeMcpAppCsp,
  normalizeMcpAppPermissions
} from '../../src/shared/mcp-app-csp'

describe('MCP Apps 安全白名单', () => {
  it('没声明时就是规范的最严默认：不联网、不嵌页面、不加载外部资源', () => {
    expect(buildMcpAppCsp(undefined)).toBe([
      "default-src 'none'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "connect-src 'none'",
      "img-src 'self' data:",
      "font-src 'self'",
      "media-src 'self' data:",
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'none'",
    ].join('; '))
  })

  it('表单提交永远出不去：声明了什么来源都不放开 form-action', () => {
    const csp = buildMcpAppCsp({ connectDomains: ['https://api.example.com'], resourceDomains: ['https://cdn.example.com'], frameDomains: ['https://x.example.com'], baseUriDomains: ['https://x.example.com'] })
    expect(csp.split('; ').filter(d => d.startsWith('form-action'))).toEqual(["form-action 'none'"])
  })

  it('声明的来源进到对应指令里（嵌云端网站靠 frameDomains）', () => {
    const csp = buildMcpAppCsp({
      connectDomains: ['https://api.example.com', 'wss://live.example.com'],
      resourceDomains: ['https://cdn.example.com'],
      frameDomains: ['https://*.example.com'],
    })
    expect(csp).toContain("connect-src 'self' https://api.example.com wss://live.example.com")
    expect(csp).toContain("script-src 'self' 'unsafe-inline' https://cdn.example.com")
    expect(csp).toContain('frame-src https://*.example.com')
  })

  it('一条来源不能夹带新指令或放宽策略', () => {
    for (const bad of [
      "https://evil.com; script-src *",
      "https://evil.com 'unsafe-eval'",
      '*',
      'https://*',
      "'self'",
      'data:',
      'javascript:alert(1)',
      'https://a.com/path',
      'http://plain.example.com',
      'ws://evil.example.com',
      'https://a.com:99999',
    ]) {
      expect(isAllowedCspSource(bad), bad).toBe(false)
    }
    expect(normalizeMcpAppCsp({ connectDomains: ["https://evil.com; script-src *"] })).toBeUndefined()
    expect(buildMcpAppCsp({ frameDomains: ["https://evil.com; script-src *"] })).toContain("frame-src 'none'")
  })

  it('本机开发服务器允许明文，别的主机不行', () => {
    expect(isAllowedCspSource('http://localhost:5173')).toBe(true)
    expect(isAllowedCspSource('ws://127.0.0.1:8080')).toBe(true)
    expect(isAllowedCspSource('http://*.localhost')).toBe(false)
  })

  it('设备权限：规范的对象写法和早期的数组写法都认，未知名字丢掉', () => {
    expect(normalizeMcpAppPermissions({ camera: {}, clipboardWrite: {}, telepathy: {} })).toEqual(['camera', 'clipboard-write'])
    expect(normalizeMcpAppPermissions(['microphone', 'allow-same-origin'])).toEqual(['microphone'])
    expect(normalizeMcpAppPermissions(undefined)).toBeUndefined()
  })
})
