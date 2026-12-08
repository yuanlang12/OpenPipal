import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'

const isolatedHome = mkdtempSync(join(tmpdir(), 'openpipal-mcp-shutdown-'))
process.env.OPENPIPAL_ISOLATED_HOME = isolatedHome

const sdk = vi.hoisted(() => ({
  transports: [] as Array<{ close: ReturnType<typeof vi.fn> }>,
  failConnect: [] as Array<(error: Error) => void>
}))

vi.mock('electron', () => ({
  app: { isPackaged: false }
}))

vi.mock('../../src/main/mcp-oauth', () => ({
  createOAuthProvider: vi.fn(),
  awaitAuthorizationCode: vi.fn(),
  hasPersistedOAuthSession: vi.fn(() => false),
  revokeOAuthSession: vi.fn()
}))

// connect 一直挂着：模拟 `npx …` 进程已经起来、握手还没回来的那几秒
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class MockMcpClient {
    connect = vi.fn(() => new Promise<void>((_, reject) => sdk.failConnect.push(reject)))
    listTools = vi.fn(async () => ({ tools: [] }))
    getServerVersion = vi.fn(() => undefined)
    close = vi.fn(async () => undefined)
  }
}))

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class MockStdioTransport {
    close = vi.fn(async () => undefined)
    constructor() {
      sdk.transports.push(this)
    }
  }
}))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class MockHttpTransport {}
}))

const { getUserMcpConfigPath } = await import('../../src/main/credential-paths')
const { initMcpServers, shutdownMcp } = await import('../../src/main/mcp-manager')

afterAll(() => {
  rmSync(isolatedHome, { recursive: true, force: true })
})

describe('退出时 MCP server 的收口', () => {
  it('连到一半的 server 也被关掉，后面几批不再起', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mkdirSync(dirname(getUserMcpConfigPath()), { recursive: true })
    writeFileSync(getUserMcpConfigPath(), JSON.stringify({ late: { command: 'npx', args: ['late-server'] } }))

    const starting = initMcpServers()
    const builtInCount = sdk.transports.length
    expect(builtInCount).toBeGreaterThan(0) // 内置那批的进程已经起了，但还没连上

    await shutdownMcp()
    for (const transport of sdk.transports) expect(transport.close).toHaveBeenCalledTimes(1)

    for (const fail of sdk.failConnect) fail(new Error('transport closed'))
    await starting
    expect(sdk.transports).toHaveLength(builtInCount) // 用户配置里的 late 没有被拉起
  })
})
