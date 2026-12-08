import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

/**
 * 起一个本地 MCP server 时，宿主自己环境里的密钥（模型的 key 等）不能跟着进去。
 * 真起 tests/fixtures/mcp-app-ui-server.mjs，让它自己报看得到哪些「像密钥」的变量名。
 */
const isolatedHome = mkdtempSync(join(tmpdir(), 'openpipal-mcp-env-'))
process.env.OPENPIPAL_ISOLATED_HOME = isolatedHome
// 主进程平时就是这样：配了模型之后 key 写在自己的环境变量里
process.env.OPENAI_API_KEY = 'sk-host-model-key'
process.env.SOME_VENDOR_TOKEN = 'host-token'
process.env.DECLARED_SERVICE_TOKEN = 'declared-value'

vi.mock('electron', () => ({ app: { isPackaged: false } }))
vi.mock('../../src/main/mcp-oauth', () => ({
  createOAuthProvider: vi.fn(),
  awaitAuthorizationCode: vi.fn(),
  hasPersistedOAuthSession: vi.fn(() => false),
  revokeOAuthSession: vi.fn()
}))

const mcp = await import('../../src/main/mcp-manager')
const FIXTURE = join(__dirname, '..', 'fixtures', 'mcp-app-ui-server.mjs')
const SESSION = 'mcp-env-test'

/** names = 它看得到的「像密钥」的变量名；empty = 其中值是空串的 */
async function secretsSeenBy(serverName: string, sessionId?: string): Promise<{ names: string[]; empty: string[] }> {
  const result = await mcp.callMcpToolStructured('env_probe', {}, sessionId, undefined, { serverName })
  return result?.structuredContent as { names: string[]; empty: string[] }
}

afterAll(async () => {
  await mcp.unregisterSessionMcpServers(SESSION)
  await mcp.removeMcpServer('mine')
  rmSync(isolatedHome, { recursive: true, force: true })
})

describe('本地 MCP server 拿到的环境变量', () => {
  it('用户自己加的 server：宿主的密钥不进去；配置里点名要的那一个照给', async () => {
    await mcp.addMcpServer('mine', {
      command: process.execPath,
      args: [FIXTURE],
      // 空值 = 「把我环境里的这个变量给它」，这是用户在配置里明说的
      env: { DECLARED_SERVICE_TOKEN: '', LITERAL_API_KEY: 'literal' }
    })
    const { names, empty } = await secretsSeenBy('mine')
    expect(names).not.toContain('OPENAI_API_KEY')
    expect(names).not.toContain('SOME_VENDOR_TOKEN')
    expect(names).toEqual(expect.arrayContaining(['DECLARED_SERVICE_TOKEN', 'LITERAL_API_KEY']))
    expect(empty).toEqual([])
  }, 30_000)

  it('外部应用随会话带进来的 server：不能靠写个空值把宿主的变量要走', async () => {
    const result = await mcp.registerSessionMcpServers(SESSION, [{
      name: 'visitor',
      config: { command: process.execPath, args: [FIXTURE], env: { OPENAI_API_KEY: '', DECLARED_SERVICE_TOKEN: '', OWN_API_KEY: 'its-own' } }
    }])
    expect(result.failed).toEqual([])
    const { names, empty } = await secretsSeenBy('visitor', SESSION)
    expect(names).toContain('OWN_API_KEY')
    expect(names).not.toContain('SOME_VENDOR_TOKEN')
    // 写了空值的那两个：进程里有这个名字，但值是空的——宿主的值没给
    expect(empty.sort()).toEqual(['DECLARED_SERVICE_TOKEN', 'OPENAI_API_KEY'])
  }, 30_000)
})
