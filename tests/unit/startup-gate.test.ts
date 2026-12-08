import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 启动门：窗口先于初始化创建，渲染层早到的调用在门口排队，初始化完再按到达顺序放行。
 * 这里钉三件事：分档（首屏数据早放、其余等全部就绪）、次序、以及「门开之后零等待」。
 */
const handlers = new Map<string, (...args: any[]) => unknown>()
const listeners = new Map<string, (...args: any[]) => void>()

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: any[]) => unknown) => { handlers.set(channel, listener) },
    on: (channel: string, listener: (...args: any[]) => void) => { listeners.set(channel, listener) }
  }
}))

async function loadGate() {
  vi.resetModules()
  handlers.clear()
  listeners.clear()
  // 假的 ipcMain 在几次重载之间是同一个对象：每次先换回未包装的原样，否则上一个用例装的门会叠在外面
  const { ipcMain } = await import('electron')
  ipcMain.handle = ((channel: string, listener: (...args: any[]) => unknown) => { handlers.set(channel, listener) }) as typeof ipcMain.handle
  ipcMain.on = ((channel: string, listener: (...args: any[]) => void) => { listeners.set(channel, listener); return ipcMain }) as typeof ipcMain.on
  const gate = await import('../../src/main/startup-gate')
  return { gate, ipcMain }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('startup gate', () => {
  beforeEach(() => { vi.useRealTimers() })

  it('holds first-screen data calls until the data gate opens, everything else until the full gate opens', async () => {
    const { gate, ipcMain } = await loadGate()
    const calls: string[] = []
    ipcMain.handle('locale:get-state', () => { calls.push('locale'); return 'zh-CN' })
    ipcMain.handle('conv:list', () => { calls.push('conv:list'); return ['c1'] })
    ipcMain.handle('skills:list', () => { calls.push('skills:list'); return ['s1'] })

    // 首帧之前就要的那几个不过门
    expect(handlers.get('locale:get-state')!({})).toBe('zh-CN')

    const list = handlers.get('conv:list')!({}) as Promise<unknown>
    const skills = handlers.get('skills:list')!({}) as Promise<unknown>
    await settle()
    expect(calls).toEqual(['locale'])

    gate.openStartupGate('data')
    expect(await list).toEqual(['c1'])
    await settle()
    expect(calls).toEqual(['locale', 'conv:list'])
    expect(gate.isStartupGateOpen()).toBe(false)

    gate.openStartupGate('full')
    expect(await skills).toEqual(['s1'])
    expect(gate.isStartupGateOpen()).toBe(true)
  })

  it('opening the full gate also opens the data gate, and queued one-way messages replay in arrival order', async () => {
    const { gate, ipcMain } = await loadGate()
    const seen: string[] = []
    ipcMain.on('chat:send', (_event: unknown, text: string) => { seen.push(text) })
    ipcMain.handle('agents:list', () => 'agents')

    listeners.get('chat:send')!({}, '第一句')
    listeners.get('chat:send')!({}, '第二句')
    const agents = handlers.get('agents:list')!({}) as Promise<unknown>
    await settle()
    expect(seen).toEqual([])

    gate.openStartupGate('full')
    expect(await agents).toBe('agents')
    await settle()
    expect(seen).toEqual(['第一句', '第二句'])

    // 门开之后同步直达，不再绕一圈 Promise
    listeners.get('chat:send')!({}, '第三句')
    expect(seen).toEqual(['第一句', '第二句', '第三句'])
    expect(handlers.get('agents:list')!({})).toBe('agents')
  })

  it('reports first screen served once both first-screen calls have answered, or after the timeout', async () => {
    const { gate, ipcMain } = await loadGate()
    ipcMain.handle('role:get-all', () => 'roles')
    ipcMain.handle('conv:list', async () => 'list')
    gate.openStartupGate('data')

    let served = false
    void gate.whenFirstScreenServed(10_000).then(() => { served = true })
    await handlers.get('role:get-all')!({})
    await settle()
    expect(served).toBe(false)
    await handlers.get('conv:list')!({})
    await settle()
    expect(served).toBe(true)

    // 渲染层一直没来要（比如窗口加载失败）：不能让后面的初始化永远等下去
    const fresh = await loadGate()
    const started = Date.now()
    await fresh.gate.whenFirstScreenServed(30)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('a failing handler still surfaces its error to the caller after the gate opens', async () => {
    const { gate, ipcMain } = await loadGate()
    ipcMain.handle('conv:list', () => { throw new Error('列不出来') })
    const pending = handlers.get('conv:list')!({}) as Promise<unknown>
    gate.openStartupGate('data')
    await expect(pending).rejects.toThrow('列不出来')
  })
})
