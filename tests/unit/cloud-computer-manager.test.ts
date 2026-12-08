/**
 * 云电脑归属、开关机与回收的契约锁（假 SDK，不联网）：
 * ① 团队话题用团队那台，别的对话一台一个
 * ② 第一次开机时就定好「超时 = 休眠」、倒计时 = 设置里的闲置时长；登记下来，重启后叫醒同一台
 * ②' 上网名单：开机时带上；叫醒登记的那台时按现在的重设；设置改了、用户批了网站，下一次用之前换上；
 *     选了不限制就不带、并把旧限制撤掉；批过的网站只记在这台机器名下，换机器时带过去
 * ③ 原来那台没了就换一台新的，并如实报 replaced
 * ④ 有活就拨倒计时（节流）；长命令先拨到命令时限
 * ⑤ 机器在云端已休眠：确认是休眠才叫醒重做一次；不是休眠就原样报错，不重做
 * ⑥ 删对话 / 删团队时删机器；没删成的记下来，下次有机会再删
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-cloud-manager-'))
process.env.OPENPIPAL_ISOLATED_HOME = TMP
const DATA = path.join(TMP, '.openpipal')
const CONFIG_PATH = path.join(DATA, 'config.json')
const REGISTRY_PATH = path.join(DATA, 'cloud-computers.json')
fs.mkdirSync(DATA, { recursive: true })

function named(name: string, message = name): Error {
  const error = new Error(message)
  error.name = name
  return error
}

type FakeSandbox = ReturnType<typeof fakeSandbox>
function fakeSandbox(id: string) {
  return {
    sandboxId: id,
    setTimeout: vi.fn(async (_ms: number) => undefined),
    updateNetwork: vi.fn(async (_network: unknown) => undefined),
    files: { read: vi.fn(async (_path: string, _opts?: unknown) => 'content') },
    commands: {
      run: vi.fn(async (_command: string, _opts?: unknown) => ({ wait: async () => ({ exitCode: 0 }), kill: async () => true }))
    }
  }
}

const connected: FakeSandbox[] = []
const sdk = vi.hoisted(() => ({
  create: vi.fn(),
  connect: vi.fn(),
  kill: vi.fn(),
  getInfo: vi.fn(),
  pause: vi.fn()
}))

vi.mock('@e2b/desktop', () => ({
  Sandbox: { create: sdk.create, connect: sdk.connect, kill: sdk.kill, getInfo: sdk.getInfo, pause: sdk.pause }
}))

const manager = await import('../../src/main/cloud-computer-manager')
const { DEFAULT_CLOUD_ALLOWED_SITES } = await import('../../src/shared/cloud-site-contract')
const LIMITED = { allowOut: DEFAULT_CLOUD_ALLOWED_SITES, denyOut: ['0.0.0.0/0'] }
const conversation = { kind: 'conversation' as const, id: 'conv-1' }

function writeConfig(cloudComputerConfig?: Record<string, unknown>): void {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ configVersion: 2, ...(cloudComputerConfig ? { cloudComputerConfig } : {}) }, null, 2))
}

function registry(): Record<string, { machineId: string; pendingDelete?: boolean; allowedSites?: string[] }> {
  return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf-8')).machines
}

let created: FakeSandbox[] = []

beforeEach(() => {
  writeConfig({ provider: 'e2b', apiKey: 'e2b_test', idleMinutes: 10 })
  fs.rmSync(REGISTRY_PATH, { force: true })
  manager.forgetLiveCloudComputers()
  created = []
  sdk.create.mockReset().mockImplementation(async () => {
    const sandbox = fakeSandbox(`sbx-${created.length + 1}`)
    created.push(sandbox)
    return sandbox
  })
  connected.length = 0
  sdk.connect.mockReset().mockImplementation(async (id: string) => {
    const sandbox = fakeSandbox(id)
    connected.push(sandbox)
    return sandbox
  })
  sdk.kill.mockReset().mockResolvedValue(true)
  sdk.getInfo.mockReset().mockResolvedValue({ state: 'running' })
  sdk.pause.mockReset().mockResolvedValue(true)
})

describe('归属', () => {
  it('团队话题用团队那台，别的对话一台一个', () => {
    expect(manager.cloudComputerOwner('conv-1', 'team-9')).toEqual({ kind: 'team', id: 'team-9' })
    expect(manager.cloudComputerOwner('conv-1')).toEqual({ kind: 'conversation', id: 'conv-1' })
  })
})

describe('开机与叫醒', () => {
  it('第一次开机：超时 = 休眠，倒计时 = 闲置时长；登记下来', async () => {
    const opened = await manager.openCloudComputer(conversation)
    expect(opened.status).toBe('created')
    expect(sdk.create).toHaveBeenCalledWith({
      apiKey: 'e2b_test',
      timeoutMs: 10 * 60_000,
      lifecycle: { onTimeout: 'pause', autoResume: false },
      network: LIMITED
    })
    expect(registry()['conversation:conv-1'].machineId).toBe('sbx-1')
  })

  it('同一归属同时开两次只开一台；再开还是那台', async () => {
    const [a, b] = await Promise.all([manager.openCloudComputer(conversation), manager.openCloudComputer(conversation)])
    expect(a.machineId).toBe(b.machineId)
    await manager.openCloudComputer(conversation)
    expect(sdk.create).toHaveBeenCalledTimes(1)
  })

  it('App 重启后叫醒登记的那台，不开新的', async () => {
    await manager.openCloudComputer(conversation)
    manager.forgetLiveCloudComputers()
    const opened = await manager.openCloudComputer(conversation)
    expect(opened).toMatchObject({ status: 'resumed', machineId: 'sbx-1' })
    expect(sdk.connect).toHaveBeenCalledWith('sbx-1', { apiKey: 'e2b_test', timeoutMs: 10 * 60_000 })
    expect(sdk.create).toHaveBeenCalledTimes(1)
    // 这台可能开于名单改动之前：叫醒后按现在的名单重设
    expect(connected[0].updateNetwork).toHaveBeenCalledWith(LIMITED)
  })

  it('原来那台没了：换一台新的，报 replaced，登记改成新的', async () => {
    await manager.openCloudComputer(conversation)
    manager.forgetLiveCloudComputers()
    sdk.connect.mockRejectedValueOnce(named('SandboxNotFoundError'))
    const opened = await manager.openCloudComputer(conversation)
    expect(opened).toMatchObject({ status: 'replaced', machineId: 'sbx-2' })
    expect(registry()['conversation:conv-1'].machineId).toBe('sbx-2')
  })

  it('叫醒时别的错误（断网等）原样抛出，不偷偷换机器', async () => {
    await manager.openCloudComputer(conversation)
    manager.forgetLiveCloudComputers()
    sdk.connect.mockRejectedValueOnce(new Error('network down'))
    await expect(manager.openCloudComputer(conversation)).rejects.toThrow('network down')
    expect(sdk.create).toHaveBeenCalledTimes(1)
  })

  it('没配 key：说清楚去哪里配', async () => {
    writeConfig()
    await expect(manager.openCloudComputer(conversation)).rejects.toThrow('设置 → 云电脑')
  })

  it('只有触发开机的那一次报 created，之后每轮都是 resumed', async () => {
    expect((await manager.openCloudComputer(conversation)).status).toBe('created')
    expect((await manager.openCloudComputer(conversation)).status).toBe('resumed')
  })

  it('闲置时长跟设置走', async () => {
    writeConfig({ provider: 'e2b', apiKey: 'e2b_test', idleMinutes: 30 })
    await manager.openCloudComputer(conversation)
    expect(sdk.create.mock.calls[0][0].timeoutMs).toBe(30 * 60_000)
  })
})

describe('休眠倒计时', () => {
  it('短时间内的连续操作只拨一次；长命令先拨到命令时限', async () => {
    const { machine } = await manager.openCloudComputer(conversation)
    const sandbox = created[0]
    await machine.readText('/home/user/a')
    await machine.readText('/home/user/b')
    expect(sandbox.setTimeout).not.toHaveBeenCalled()

    const running = await machine.start('make', { cwd: '/home/user', timeoutMs: 20 * 60_000, onStdout: () => {}, onStderr: () => {} })
    expect(sandbox.setTimeout).toHaveBeenLastCalledWith(20 * 60_000)
    await running.wait()
  })
})

describe('机器在云端已休眠', () => {
  it('确认是休眠：叫醒后重做一次', async () => {
    const { machine } = await manager.openCloudComputer(conversation)
    created[0].files.read.mockRejectedValueOnce(named('TimeoutError', 'The sandbox was not found'))
    sdk.getInfo.mockResolvedValueOnce({ state: 'paused' })
    const woken = fakeSandbox('sbx-1')
    woken.files.read.mockResolvedValue('after wake')
    sdk.connect.mockResolvedValueOnce(woken)
    expect(await machine.readText('/home/user/a')).toBe('after wake')
    expect(sdk.connect).toHaveBeenCalledWith('sbx-1', { apiKey: 'e2b_test', timeoutMs: 10 * 60_000 })
  })

  it('命令撞上休眠也叫醒再开', async () => {
    const { machine } = await manager.openCloudComputer(conversation)
    created[0].commands.run.mockRejectedValueOnce(named('SandboxNotFoundError', 'Sandbox is probably not running anymore'))
    sdk.getInfo.mockResolvedValueOnce({ state: 'paused' })
    const running = await machine.start('ls', { cwd: '/home/user', timeoutMs: 1000, onStdout: () => {}, onStderr: () => {} })
    expect(await running.wait()).toEqual({ exitCode: 0 })
    expect(sdk.connect).toHaveBeenCalledTimes(1)
  })

  it('不是休眠（比如请求真的超时）：原样报错，不重做', async () => {
    const { machine } = await manager.openCloudComputer(conversation)
    created[0].files.read.mockRejectedValueOnce(named('TimeoutError', 'request timed out'))
    sdk.getInfo.mockResolvedValueOnce({ state: 'running' })
    await expect(machine.readText('/home/user/a')).rejects.toThrow('request timed out')
    expect(created[0].files.read).toHaveBeenCalledTimes(1)
    expect(sdk.connect).not.toHaveBeenCalled()
  })
})

describe('回收', () => {
  it('删对话：删掉那台并去掉登记', async () => {
    await manager.openCloudComputer(conversation)
    await manager.releaseCloudComputer(conversation)
    expect(sdk.kill).toHaveBeenCalledWith('sbx-1', { apiKey: 'e2b_test' })
    expect(registry()['conversation:conv-1']).toBeUndefined()
  })

  it('从没用过云电脑：什么都不做', async () => {
    await manager.releaseCloudComputer(conversation)
    expect(sdk.kill).not.toHaveBeenCalled()
    expect(fs.existsSync(REGISTRY_PATH)).toBe(false)
  })

  it('机器已经不在了：直接去掉登记', async () => {
    await manager.openCloudComputer(conversation)
    sdk.kill.mockRejectedValueOnce(named('NotFoundError'))
    await manager.releaseCloudComputer(conversation)
    expect(registry()['conversation:conv-1']).toBeUndefined()
  })

  it('没删成（断网）：记下来，下次开任何一台时再删', async () => {
    await manager.openCloudComputer(conversation)
    sdk.kill.mockRejectedValueOnce(new Error('network down'))
    await manager.releaseCloudComputer(conversation)
    expect(registry()['conversation:conv-1'].pendingDelete).toBe(true)

    await manager.openCloudComputer({ kind: 'team', id: 'team-9' })
    await vi.waitFor(() => expect(registry()['conversation:conv-1']).toBeUndefined())
    expect(sdk.kill).toHaveBeenLastCalledWith('sbx-1', { apiKey: 'e2b_test' })
  })

  it('等着被删的那台不会被叫醒复用', async () => {
    await manager.openCloudComputer(conversation)
    sdk.kill.mockRejectedValue(new Error('network down'))
    await manager.releaseCloudComputer(conversation)
    const opened = await manager.openCloudComputer(conversation)
    expect(opened.machineId).not.toBe('sbx-1')
    expect(sdk.connect).not.toHaveBeenCalled()
  })
})

describe('输入框开关用到的', () => {
  it('状态现查服务商：还没机器 / 开机中 / 运行中 / 已休眠', async () => {
    expect(await manager.cloudComputerState(conversation)).toBe('none')
    let finishBoot!: (value: unknown) => void
    sdk.create.mockImplementationOnce(() => new Promise(resolve => { finishBoot = resolve }))
    const opening = manager.openCloudComputer(conversation)
    expect(await manager.cloudComputerState(conversation)).toBe('booting')
    finishBoot(fakeSandbox('sbx-1'))
    await opening
    expect(await manager.cloudComputerState(conversation)).toBe('running')
    sdk.getInfo.mockResolvedValueOnce({ state: 'paused' })
    expect(await manager.cloudComputerState(conversation)).toBe('paused')
    sdk.getInfo.mockRejectedValueOnce(named('NotFoundError'))
    expect(await manager.cloudComputerState(conversation)).toBe('none')
  })

  it('关掉开关：让它马上休眠；从没开过就什么都不做', async () => {
    await manager.sleepCloudComputer(conversation)
    expect(sdk.pause).not.toHaveBeenCalled()
    await manager.openCloudComputer(conversation)
    await manager.sleepCloudComputer(conversation)
    expect(sdk.pause).toHaveBeenCalledWith('sbx-1', { apiKey: 'e2b_test' })
  })

  it('休眠之后接着用：撞上休眠自动叫醒', async () => {
    const { machine } = await manager.openCloudComputer(conversation)
    await manager.sleepCloudComputer(conversation)
    created[0].files.read.mockRejectedValueOnce(named('TimeoutError', 'The sandbox was not found'))
    sdk.getInfo.mockResolvedValueOnce({ state: 'paused' })
    await machine.readText('/home/user/a')
    expect(sdk.connect).toHaveBeenCalledTimes(1)
  })
})

describe('上网名单', () => {
  const allowed = (sandbox: FakeSandbox) => (sandbox.updateNetwork.mock.calls.at(-1)?.[0] as { allowOut?: string[] } | undefined)?.allowOut

  it('设置里选了不限制：开机不带规矩；叫醒旧机器时把原来的限制撤掉', async () => {
    writeConfig({ provider: 'e2b', apiKey: 'e2b_test', network: 'open' })
    await manager.openCloudComputer(conversation)
    expect(sdk.create.mock.calls[0][0]).not.toHaveProperty('network')
    manager.forgetLiveCloudComputers()
    await manager.openCloudComputer(conversation)
    expect(connected[0].updateNetwork).toHaveBeenCalledWith({})
    expect(manager.cloudComputerSites(conversation)).toBeNull()
  })

  it('用户批了一个网站：记在这台机器名下，马上换上新名单', async () => {
    await manager.openCloudComputer(conversation)
    const sites = await manager.allowCloudComputerSite(conversation, 'https://Example.com/docs')
    expect(sites).toEqual([...DEFAULT_CLOUD_ALLOWED_SITES, 'example.com'])
    expect(registry()['conversation:conv-1'].allowedSites).toEqual(['example.com'])
    expect(sdk.connect).toHaveBeenCalledTimes(1)
    expect(allowed(connected[0])).toEqual([...DEFAULT_CLOUD_ALLOWED_SITES, 'example.com'])
    // 只跟着这台机器，不进设置里的名单，也不影响别的对话那台
    expect(manager.cloudComputerSites({ kind: 'conversation', id: 'conv-2' })).toEqual(DEFAULT_CLOUD_ALLOWED_SITES)
  })

  it('认不出的网站不记', async () => {
    await manager.openCloudComputer(conversation)
    await expect(manager.allowCloudComputerSite(conversation, '*.com')).rejects.toThrow('不是有效的网站')
    expect(registry()['conversation:conv-1'].allowedSites).toBeUndefined()
  })

  it('设置里的名单改了：下一轮用之前换上；没改就不多跑一趟', async () => {
    await manager.openCloudComputer(conversation)
    await manager.openCloudComputer(conversation)
    expect(sdk.connect).not.toHaveBeenCalled()
    writeConfig({ provider: 'e2b', apiKey: 'e2b_test', allowedSites: ['pypi.org'] })
    await manager.openCloudComputer(conversation)
    expect(allowed(connected[0])).toEqual(['pypi.org'])
  })

  it('原来那台没了：新开的那台带着批过的网站开机', async () => {
    await manager.openCloudComputer(conversation)
    await manager.allowCloudComputerSite(conversation, 'example.com')
    manager.forgetLiveCloudComputers()
    sdk.connect.mockRejectedValueOnce(named('SandboxNotFoundError'))
    await manager.openCloudComputer(conversation)
    expect(sdk.create.mock.calls[1][0].network.allowOut).toContain('example.com')
    expect(registry()['conversation:conv-1']).toMatchObject({ machineId: 'sbx-2', allowedSites: ['example.com'] })
  })
})

const tools = await import('../../src/main/agent-runtime/pi-core-execution-tools')

describe('AI 手里的上网申请工具', () => {
  const open = () => tools.openCloudExecutionTools({ conversationId: 'conv-1', workingDir: TMP })

  it('只放名单时才有；名单写在工具说明里，不进系统提示词', async () => {
    const { bundle } = await open()
    const tool = bundle.tools.find(t => t.name === 'request_site_access')
    expect(tool?.description).toContain(DEFAULT_CLOUD_ALLOWED_SITES.join(', '))
    await bundle.dispose()

    writeConfig({ provider: 'e2b', apiKey: 'e2b_test', network: 'open' })
    const openBundle = (await open()).bundle
    expect(openBundle.tools.some(t => t.name === 'request_site_access')).toBe(false)
    await openBundle.dispose()
  })

  it('用户点了允许之后跑到这里：记下并生效，告诉 AI 现在的名单', async () => {
    const { bundle } = await open()
    const tool = bundle.tools.find(t => t.name === 'request_site_access')!
    const result = await tool.execute('call-1', { site: 'example.com', reason: '查文档' }, undefined, undefined, bundle.toolContext)
    expect(JSON.stringify(result.content)).toContain('example.com')
    expect(registry()['conversation:conv-1'].allowedSites).toEqual(['example.com'])
    await bundle.dispose()
  })
})
