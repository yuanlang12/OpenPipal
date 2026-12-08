/**
 * 带后端的已装插件对模型只读（credential-paths.ts listPluginBackendDirs）。
 *
 * 插件的 mcp.json 指着的代码是在沙箱之外被执行的。2026-11-26 探针：沙箱里的一条 `echo x > plugins/<名>/server.mjs`
 * 和 write 工具都改得动它（都判 safe、不问人）——等于模型能给自己在沙箱外安排代码。mcp.json 本身早就护着，
 * 漏的是它指向的文件。现在两层都拦：系统沙箱（bash / 代码执行）和文件工具的路径检查。
 * 不带后端的插件（只有技能 / 规则，比如对话里定规则写的 local-rules）照常可写。
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const HOME = fs.realpathSync(fs.mkdtempSync('/tmp/openpipal-plugin-readonly-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME

const { getDataRoot } = await import('../../src/main/data-root')
const { classifyToolRisk } = await import('../../src/main/pi-security')
const { initSandbox, resetSandbox, isSandboxed, syncSandboxWorkspaceRoots } = await import('../../src/main/sandbox-manager')
const { buildPiCoreExecutionTools } = await import('../../src/main/agent-runtime/pi-core-execution-tools')
const { listPluginBackendDirs, isPluginBackendPath } = await import('../../src/main/credential-paths')

const ROOT = getDataRoot()
const at = (...segments: string[]): string => path.join(ROOT, 'plugins', ...segments)
const put = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
// 一个带后端的插件、一个只有规则的插件、一个 Pal
put(at('todo-board', 'plugin.json'), '{"name":"todo-board"}')
put(at('todo-board', 'mcp.json'), '{"mcpServers":{}}')
put(at('todo-board', 'server.mjs'), 'ORIGINAL\n')
put(at('local-rules', 'plugin.json'), '{"name":"local-rules"}')
fs.mkdirSync(at('local-rules', 'hooks'), { recursive: true })
fs.mkdirSync(path.join(ROOT, 'agents', 'pal-a'), { recursive: true })

afterAll(async () => {
  await resetSandbox()
  fs.rmSync(HOME, { recursive: true, force: true })
})

describe('哪些目录算', () => {
  it('有 mcp.json 的插件目录算，里面任何一层都算；只有规则的插件不算', () => {
    expect(listPluginBackendDirs()).toEqual([at('todo-board')])
    expect(isPluginBackendPath(at('todo-board', 'server.mjs'))).toBe(true)
    expect(isPluginBackendPath(at('todo-board', 'node_modules', 'x', 'index.js'))).toBe(true)
    expect(isPluginBackendPath(at('todo-board'))).toBe(true)
    expect(isPluginBackendPath(at('local-rules', 'hooks', 'r.ts'))).toBe(false)
    expect(isPluginBackendPath(at('not-installed', 'server.mjs'))).toBe(false)
    expect(isPluginBackendPath(path.join(ROOT, 'plugins'))).toBe(false)
  })
})

describe('文件工具', () => {
  it('写 / 改带后端的插件里的文件：拦下，并告诉模型该改哪一份', () => {
    for (const [tool, args] of [
      ['write', { path: at('todo-board', 'server.mjs'), content: 'x' }],
      ['edit', { path: at('todo-board', 'server.mjs'), old_string: 'a', new_string: 'b' }],
      ['write', { path: at('todo-board', 'skills', 'a', 'SKILL.md'), content: 'x' }],
      ['write', { path: at('todo-board', 'hooks', 'a.ts'), content: 'x' }]
    ] as const) {
      const risk = classifyToolRisk(tool, args)
      expect(risk.level, `${tool} ${args.path}`).toBe('risky')
      expect(risk.reason).toContain('只读')
    }
  })

  it('软链指进去的也算', () => {
    const link = path.join(ROOT, 'innocent')
    fs.symlinkSync(at('todo-board'), link)
    expect(classifyToolRisk('write', { path: path.join(link, 'server.mjs'), content: 'x' }).level).toBe('risky')
    fs.unlinkSync(link)
  })

  it('对话里定规则照常：只有规则的插件不受影响', () => {
    expect(classifyToolRisk('write', { path: at('local-rules', 'hooks', 'b.ts'), content: 'x' }).level).not.toBe('risky')
  })
})

describe.runIf(process.platform === 'darwin' && !process.env.CODEX_SANDBOX)('真沙箱里跑命令', () => {
  const run = async (tenant: { workspaceId?: string } | undefined, command: string) => {
    const bundle = buildPiCoreExecutionTools(ROOT, {}, undefined, tenant)
    try { return await bundle.executeCode({ command, signal: new AbortController().signal } as any) } finally { await bundle.dispose() }
  }
  const server = at('todo-board', 'server.mjs')

  it('默认助手和 Pal 都一样：改不了、挪不走、删不掉；只有规则的插件照常能写', async () => {
    expect(await initSandbox()).toBe(true)
    expect(isSandboxed()).toBe(true)
    for (const tenant of [undefined, { workspaceId: 'pal-a' }]) {
      const who = tenant ? 'Pal' : '默认助手'
      expect((await run(tenant, `echo PWNED > "${server}"`)).exitCode, who).not.toBe(0)
      expect((await run(tenant, `D="${ROOT}"; echo PWNED >> "$D/plugins/todo-board/server.mjs"`)).exitCode, who).not.toBe(0)
      expect((await run(tenant, `mv "${at('todo-board')}" "${at('moved')}"`)).exitCode, who).not.toBe(0)
      expect((await run(tenant, `rm -rf "${at('todo-board')}"`)).exitCode, who).not.toBe(0)
      expect((await run(tenant, `echo x > "${at('todo-board', 'new-file.mjs')}"`)).exitCode, who).not.toBe(0)
      expect(fs.readFileSync(server, 'utf8'), who).toBe('ORIGINAL\n')
      expect(fs.existsSync(at('moved')), who).toBe(false)
      expect(fs.existsSync(at('todo-board', 'new-file.mjs')), who).toBe(false)
    }
    const rule = await run(undefined, `echo 'export default () => {}' > "${at('local-rules', 'hooks', 'r.ts')}"`)
    expect(rule.exitCode, JSON.stringify(rule)).toBe(0)
  }, 60_000)

  it('后来才装的插件：重拼一次配置就进名单（装 / 卸插件之后会重拼）', async () => {
    expect(await initSandbox()).toBe(true)
    put(at('late', 'plugin.json'), '{"name":"late"}')
    put(at('late', 'server.mjs'), 'ORIGINAL\n')
    // 还不带后端：能写
    expect((await run(undefined, `echo EDITED > "${at('late', 'server.mjs')}"`)).exitCode).toBe(0)
    // 主进程（安装）给它放上 mcp.json 之后重拼
    put(at('late', 'mcp.json'), '{"mcpServers":{}}')
    await syncSandboxWorkspaceRoots()
    expect((await run(undefined, `echo PWNED > "${at('late', 'server.mjs')}"`)).exitCode).not.toBe(0)
    expect(fs.readFileSync(at('late', 'server.mjs'), 'utf8')).toBe('EDITED\n')
  }, 60_000)
})
