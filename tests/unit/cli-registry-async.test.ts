import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 命令行工具名单的异步探测（cli-registry.loadClisAsync）。
 *
 * 同步那条路（execFileSync 串行探 20+ 个命令）会把窗口冻住两秒；所有产品入口现在都走异步。
 * 这里钉四件事：不碰同步探测、同一时刻只探一轮、探完就缓存、名单作废后旧结果不写回。
 * 不真去探测本机：child_process 整个换成假的。
 */
const dataRoot = mkdtempSync(join(tmpdir(), 'openpipal-cli-registry-'))
const calls: string[] = []
/** 假的探测结果：命令名 → 在不在（which 成功 / 失败）；可以被用例换掉 */
let installed = new Set<string>(['git', 'node'])
/** 让探测停在半路，由用例决定什么时候放行 */
let hold: Promise<void> | null = null

vi.mock('../../src/main/data-root', () => ({
  dataPath: (name: string) => join(dataRoot, name),
  getDataRoot: () => dataRoot,
}))

vi.mock('child_process', () => ({
  execFileSync: () => { throw new Error('同步探测不该被调用：它会冻住主线程') },
  execFile: (file: string, args: string[], _options: unknown, callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void) => {
    const run = async (): Promise<void> => {
      if (hold) await hold
      calls.push(`${file} ${args.join(' ')}`)
      if (file === 'which' || file === 'where') {
        if (installed.has(args[0])) callback(null, { stdout: `/usr/bin/${args[0]}\n`, stderr: '' })
        else callback(new Error('not found'))
        return
      }
      callback(null, { stdout: `${file} 1.2.3\nsecond line\n`, stderr: '' })
    }
    void run()
  },
}))

async function loadRegistry() {
  vi.resetModules()
  return import('../../src/main/cli-registry')
}

describe('cli-registry 异步探测', () => {
  beforeEach(() => {
    calls.length = 0
    installed = new Set(['git', 'node'])
    hold = null
  })
  afterAll(() => rmSync(dataRoot, { recursive: true, force: true }))

  it('探出装了哪些、版本取第一行；探完缓存，再问不重探；同步读名单也拿到缓存', async () => {
    const registry = await loadRegistry()
    const first = await registry.loadClisAsync()
    expect(first.filter((cli) => cli.installed).map((cli) => cli.command).sort()).toEqual(['git', 'node'])
    expect(first.find((cli) => cli.command === 'git')?.version).toBe('git 1.2.3')
    const probes = calls.length

    expect(await registry.loadClisAsync()).toBe(first)
    await registry.warmCliCache()
    expect(calls.length).toBe(probes)
    // 提示词装配走的是同步读：缓存在，就不会掉进 execFileSync（那个假的会直接抛错）
    expect(registry.getAvailableClis()).toBe(first)
    expect(registry.formatCliPrompt()).toContain('`git`')
  })

  it('同一时刻只探一轮：探测还在路上时再问，等的是同一次', async () => {
    const registry = await loadRegistry()
    let release!: () => void
    hold = new Promise<void>((resolve) => { release = resolve })
    const a = registry.loadClisAsync()
    const b = registry.loadClisAsync()
    const warm = registry.warmCliCache()
    release()
    const [listA, listB] = await Promise.all([a, b, warm])
    expect(listA).toBe(listB)
    // 每个命令只被 which 过一次
    const lookups = calls.filter((call) => call.startsWith('which ') || call.startsWith('where '))
    expect(new Set(lookups).size).toBe(lookups.length)
  })

  it('名单作废后（增删自定义工具 / 手动刷新），还在路上的旧探测结果不写回缓存', async () => {
    const registry = await loadRegistry()
    let release!: () => void
    hold = new Promise<void>((resolve) => { release = resolve })
    const stale = registry.loadClisAsync()

    // 旧探测卡着的时候用户加了一个工具，并且这时它确实装上了
    installed = new Set(['git', 'node', 'mytool'])
    registry.addUserCliTool({ name: 'My Tool', command: 'mytool', description: '自己加的', category: 'dev' })
    release()

    const fresh = await registry.refreshClis()
    expect(fresh.find((cli) => cli.command === 'mytool')).toMatchObject({ installed: true, builtIn: false })
    // 旧的那次等到的也是新名单，而不是把不含 mytool 的旧结果塞回缓存
    expect((await stale).some((cli) => cli.command === 'mytool')).toBe(true)
    expect((await registry.loadClisAsync()).some((cli) => cli.command === 'mytool')).toBe(true)
  })

  it('非法命令名不探测、不执行', async () => {
    const registry = await loadRegistry()
    expect(() => registry.addUserCliTool({ name: 'x', command: 'rm -rf /', description: 'x' })).toThrow()
    await registry.loadClisAsync()
    expect(calls.some((call) => call.includes('rm -rf'))).toBe(false)
  })
})
