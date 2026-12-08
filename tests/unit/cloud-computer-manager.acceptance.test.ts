/**
 * 云电脑开关机与回收的真机验收：用设置页里保存的 E2B key，走一遍
 * 开机 → 写文件 → 云端到点自动休眠 → 拿旧连接接着读（自动叫醒）→ 模拟 App 重启再开（还是那台，文件还在）→ 删对话时删机器。
 *
 * 会开机、花一点点额度（一次约 1 分钟），默认跳过：
 *   OPENPIPAL_CLOUD_LIVE=1 E2B_API_KEY=… npx vitest run tests/unit/cloud-computer-manager.acceptance.test.ts
 * 测试脚本不读 App 的配置文件（所有者 2026-09-28 定的）：key 只从 E2B_API_KEY 来，所有者自己跑时给，
 * 只写进本测试的临时目录。平时的真机验收走 App 本身（App 读自己的配置、模型在对话里用云电脑）。
 * 云电脑无论成败都在最后删掉。
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Sandbox } from '@e2b/desktop'

const ENABLED = process.env.OPENPIPAL_CLOUD_LIVE === '1'

function savedE2BKey(): string | undefined {
  return process.env.E2B_API_KEY || undefined
}

describe.skipIf(!ENABLED)('云电脑开关机与回收 · 真机', () => {
  it('休眠 → 叫醒 → 重启后还是那台 → 删对话时删掉', async () => {
    const apiKey = savedE2BKey()
    expect(apiKey, '没给 E2B_API_KEY').toBeTruthy()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-cloud-live-'))
    fs.mkdirSync(path.join(home, '.openpipal'), { recursive: true })
    fs.writeFileSync(
      path.join(home, '.openpipal', 'config.json'),
      JSON.stringify({ configVersion: 2, cloudComputerConfig: { provider: 'e2b', apiKey, idleMinutes: 5 } }),
      { mode: 0o600 }
    )
    process.env.OPENPIPAL_ISOLATED_HOME = home
    const manager = await import('../../src/main/cloud-computer-manager')
    const owner = { kind: 'conversation' as const, id: 'live-acceptance' }
    const timings: Record<string, number> = {}
    let machineId: string | undefined

    try {
      let start = Date.now()
      const first = await manager.openCloudComputer(owner)
      timings['开机'] = Date.now() - start
      machineId = first.machineId
      expect(first.status).toBe('created')
      await first.machine.write('/home/user/marker.txt', 'still-here')

      // 模拟闲置到点：把云端倒计时缩到 15 秒，等它按开机时定好的规则自己休眠
      await Sandbox.setTimeout(machineId, 15_000, { apiKey })
      start = Date.now()
      let state = ''
      for (let i = 0; i < 24 && state !== 'paused'; i++) {
        await new Promise(resolve => setTimeout(resolve, 5_000))
        state = (await Sandbox.getInfo(machineId, { apiKey })).state
      }
      expect(state).toBe('paused')
      timings['等到自动休眠'] = Date.now() - start

      // 手里的连接已经过期：照常读，应当自动叫醒并读到原来的文件
      start = Date.now()
      expect(await first.machine.readText('/home/user/marker.txt')).toBe('still-here')
      timings['撞上休眠后叫醒并读完'] = Date.now() - start
      expect((await Sandbox.getInfo(machineId, { apiKey })).state).toBe('running')

      // 模拟 App 重启：内存里的连接丢掉，再开还是登记的那台
      manager.forgetLiveCloudComputers()
      start = Date.now()
      const again = await manager.openCloudComputer(owner)
      timings['重启后再开'] = Date.now() - start
      expect(again).toMatchObject({ status: 'resumed', machineId })
      expect(await again.machine.readText('/home/user/marker.txt')).toBe('still-here')

      // 删对话：机器删掉，登记去掉
      await manager.releaseCloudComputer(owner)
      const registry = JSON.parse(fs.readFileSync(path.join(home, '.openpipal', 'cloud-computers.json'), 'utf-8'))
      expect(registry.machines['conversation:live-acceptance']).toBeUndefined()
      await expect(Sandbox.getInfo(machineId, { apiKey })).rejects.toThrow()
      machineId = undefined

      console.log(`[云电脑] 耗时（毫秒）：${Object.entries(timings).map(([k, v]) => `${k} ${v}`).join('，')}`)
    } finally {
      if (machineId) await Sandbox.kill(machineId, { apiKey }).catch(() => undefined)
      fs.rmSync(home, { recursive: true, force: true })
    }
  }, 5 * 60 * 1000)
})
