/**
 * 云电脑执行环境的真机验收：用设置页里保存的 E2B key 真开一台云电脑，让 Pi 的
 * write / edit / read / bash 跑在上面，再验超时、长输出落临时文件、非零退出码。
 *
 * 会开机、花一点点额度（一次约 1 分钟，按官方单价约 $0.003），默认跳过：
 *   OPENPIPAL_CLOUD_LIVE=1 E2B_API_KEY=… npx vitest run tests/unit/cloud-computer-env.acceptance.test.ts
 * 测试脚本不读 App 的配置文件（所有者 2026-09-28 定的）：key 只从 E2B_API_KEY 来，所有者自己跑时给。
 * 平时的真机验收走 App 本身（App 读自己的配置、模型在对话里用云电脑）。云电脑无论成败都在最后删掉。
 */
import { describe, expect, it } from 'vitest'
import { Sandbox } from '@e2b/desktop'
import fs from 'node:fs'
import { createEnvEditTool, createEnvReadTool, createEnvShellTool, createEnvWriteTool } from '../../src/main/coding-agent-tools'
import { processPiCoreReadImage } from '../../src/main/agent-runtime/pi-core-read-image'
import { CloudExecutionEnv, e2bMachine } from '../../src/main/cloud-computer-env'

const ENABLED = process.env.OPENPIPAL_CLOUD_LIVE === '1'

const POLICY = {
  defaultTimeoutSeconds: 120,
  maxTimeoutSeconds: 600,
  maxCaptureBytesPerStream: 128 * 1024,
  maxTotalOutputBytes: 8 * 1024 * 1024
}

function savedE2BKey(): string | undefined {
  return process.env.E2B_API_KEY || undefined
}

function text(result: { content: unknown }): string {
  return JSON.stringify(result.content)
}

describe.skipIf(!ENABLED)('云电脑执行环境 · 真机', () => {
  it('文件与命令都落在云端', async () => {
    const apiKey = savedE2BKey()
    expect(apiKey, '没给 E2B_API_KEY').toBeTruthy()

    const timings: Record<string, number> = {}
    const timed = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
      const start = Date.now()
      const value = await run()
      timings[label] = Date.now() - start
      return value
    }

    const sandbox = await timed('开机', () => Sandbox.create({ apiKey: apiKey!, timeoutMs: 4 * 60_000 }))
    try {
      const env = new CloudExecutionEnv(e2bMachine(sandbox), POLICY)
      const options = { expandHomeInEnv: true }
      expect(env.cwd).toBe('/home/user')

      // 写 → 改 → 读：中文内容原样往返
      await timed('write', () => createEnvWriteTool(env, options).execute('w', { path: 'demo/hello.py', content: 'print("你好")\n' }))
      await timed('edit', () => createEnvEditTool(env, options).execute('e', { path: 'demo/hello.py', edits: [{ oldText: '你好', newText: '你好，云电脑' }] }))
      const read = await timed('read', () => createEnvReadTool(env, processPiCoreReadImage, options).execute('r', { path: 'demo/hello.py' }))
      expect(text(read)).toContain('你好，云电脑')

      // bash：在云端跑刚写的脚本；确认执行的是云端机器，不是本机
      const run = await timed('bash', () => createEnvShellTool(env).execute('b', { command: 'python3 demo/hello.py && uname -s && pwd', timeout: 60 }))
      const runText = text(run)
      expect(runText).toContain('你好，云电脑')
      expect(runText).toContain('Linux')
      expect(runText).toContain('/home/user')

      // 非零退出码照实返回
      const failed = await env.exec('ls /definitely-missing')
      expect(failed.ok && failed.value.exitCode).not.toBe(0)

      // 超时：1 秒后杀掉 sleep 30
      const timeout = await timed('超时命令', () => env.exec('sleep 30', { timeout: 1 }))
      expect(!timeout.ok && timeout.error.code).toBe('timeout')

      // 长输出：超过 bash 工具的截断线时，完整输出存进本机临时目录（云电脑模式下这个路径留在本机那一半）
      const long = await timed('长输出', () => createEnvShellTool(env).execute('l', { command: 'seq 1 20000', timeout: 60 }))
      const fullOutputPath = (long.details as { fullOutputPath?: string } | undefined)?.fullOutputPath
      expect(fullOutputPath).toMatch(/pi-bash-[0-9a-f]+\.log$/)
      expect(fs.readFileSync(fullOutputPath!, 'utf8').trimEnd().split('\n')).toHaveLength(20000)

      // 路径解析与列目录
      expect(await env.canonicalPath('demo/hello.py')).toEqual({ ok: true, value: '/home/user/demo/hello.py' })
      const listed = await env.listDir('demo')
      expect(listed.ok && listed.value.map(entry => entry.name)).toEqual(['hello.py'])

      console.log(`[云电脑] 耗时（毫秒）：${Object.entries(timings).map(([k, v]) => `${k} ${v}`).join('，')}`)
    } finally {
      await sandbox.kill().catch(() => undefined)
    }
  }, 4 * 60 * 1000)
})
