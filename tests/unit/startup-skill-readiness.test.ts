import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initializeOptionalStartupCapability } from '../../src/main/startup-capability-readiness'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('first-chat skill readiness contract', () => {
  it('finishes skill and subagent initialization before any chat can start', () => {
    // 窗口现在先于初始化创建（启动快一倍），所以「先初始化再建窗」不再是守这条的办法。
    // 守的办法换成启动门：发消息、跑工具这些调用要等「全门」开了才放行，而全门排在技能 / 子 Agent 初始化之后。
    const source = fs.readFileSync(path.resolve('src/main/index.ts'), 'utf8')
    const readiness = source.indexOf('await Promise.all([')
    const skills = source.indexOf("initializeOptionalStartupCapability('技能', preloadSkillEngine, initSkills)", readiness)
    const subagents = source.indexOf("initializeOptionalStartupCapability('子 Agent ', preloadSubagentEngine, initSubagents)", readiness)
    const fullGate = source.indexOf("openStartupGate('full')")
    expect(readiness).toBeGreaterThan(-1)
    expect(skills).toBeGreaterThan(readiness)
    expect(subagents).toBeGreaterThan(skills)
    expect(fullGate).toBeGreaterThan(subagents)
    // 全门只在这一处开；数据门（首屏只读数据）开得早，但它不放行任何会开跑对话的通道
    expect(source.match(/openStartupGate\('full'\)/g)).toHaveLength(1)
    const gate = fs.readFileSync(path.resolve('src/main/startup-gate.ts'), 'utf8')
    const earlyLists = gate.slice(gate.indexOf('const EARLY_CHANNELS'), gate.indexOf('export type StartupGate'))
    for (const channel of ['chat:send', 'chat:steer', 'skills:list', 'realtime:start', 'conv:create', 'conv:append-messages']) {
      expect(earlyLists, `${channel} 不能在门开之前放行`).not.toContain(`'${channel}'`)
    }
  })

  it('contains a rejected preload without running its init or blocking the other capability', async () => {
    const preloadFailure = new Error('dynamic import failed')
    const failedPreload = vi.fn(async () => { throw preloadFailure })
    const failedInit = vi.fn()
    const healthyPreload = vi.fn(async () => undefined)
    const healthyInit = vi.fn()
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})

    await Promise.all([
      initializeOptionalStartupCapability('技能', failedPreload, failedInit),
      initializeOptionalStartupCapability('子 Agent ', healthyPreload, healthyInit)
    ])

    expect(failedPreload).toHaveBeenCalledOnce()
    expect(failedInit).not.toHaveBeenCalled()
    expect(healthyPreload).toHaveBeenCalledOnce()
    expect(healthyInit).toHaveBeenCalledOnce()
    expect(diagnostic).toHaveBeenCalledOnce()
    expect(diagnostic).toHaveBeenCalledWith(
      '[Startup] 技能初始化失败，将以降级能力继续启动:',
      preloadFailure
    )
  })
})
