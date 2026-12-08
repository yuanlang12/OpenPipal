/**
 * render_artifact 截图前的等待：页面一安静就往下走，最多等上限（以前固定干等 5 秒）。
 * 这里测宿主这一侧的判定与上限；页面里的探针（SETTLE_PROBE_JS）要真浏览器才跑得起来，单测只验它能被解析。
 */
import { describe, expect, it } from 'vitest'
import { SETTLE_PROBE_JS, armPageSettle, pageBusyReason, waitForPageSettle, type PageSettleState } from '../../src/main/page-settle'

const quiet: PageSettleState = { ready: true, quietMs: 1000, timerInMs: -1, fontsLoading: false }

/** 假页面：state 调用按次序回 states（用完停在最后一个），记下 paint 有没有被调 */
function fakePage(states: Array<PageSettleState | 'hang'>) {
  let calls = 0
  let painted = 0
  return {
    painted: () => painted,
    target: {
      executeJavaScript(code: string): Promise<unknown> {
        if (code.includes('.paint()')) { painted++; return Promise.resolve(true) }
        const next = states[Math.min(calls++, states.length - 1)]
        return next === 'hang' ? new Promise(() => undefined) : Promise.resolve(next)
      }
    }
  }
}

describe('pageBusyReason', () => {
  it('一样一样看：没加载完 / 有请求 / 上限内有计时器 / 字体 / DOM 还在变', () => {
    expect(pageBusyReason(null, 0, 5000)).toBe('页面没回话')
    expect(pageBusyReason({ ...quiet, ready: false }, 0, 5000)).toContain('没加载完')
    expect(pageBusyReason(quiet, 2, 5000)).toContain('2 个请求')
    expect(pageBusyReason({ ...quiet, timerInMs: 1500 }, 0, 5000)).toContain('计时器')
    expect(pageBusyReason({ ...quiet, fontsLoading: true }, 0, 5000)).toContain('字体')
    expect(pageBusyReason({ ...quiet, quietMs: 100 }, 0, 5000)).toContain('还在变')
    // 时间线画布在：结构每帧都变是动画在播，不等它安静；别的几条照旧要等
    expect(pageBusyReason({ ...quiet, quietMs: 0, timeline: true }, 0, 5000)).toBe('')
    expect(pageBusyReason({ ...quiet, quietMs: 0, timeline: true, fontsLoading: true }, 0, 5000)).toContain('字体')
    expect(pageBusyReason({ ...quiet, quietMs: 0, timeline: true }, 1, 5000)).toContain('1 个请求')
    expect(pageBusyReason(quiet, 0, 5000)).toBe('')
  })

  it('上限之后才到点的计时器不等', () => {
    expect(pageBusyReason({ ...quiet, timerInMs: 4000 }, 0, 300)).toBe('')
  })
})

describe('waitForPageSettle', () => {
  it('静态页：马上安静，画一帧就走', async () => {
    const page = fakePage([quiet])
    const result = await waitForPageSettle(page.target)
    expect(result.settled).toBe(true)
    expect(result.waitedMs).toBeLessThan(200)
    expect(page.painted()).toBe(1)
  })

  it('启动后过一会儿才挂内容（计时器没到点）：等它到点、DOM 安静了再走', async () => {
    const pending = { ...quiet, timerInMs: 100 }
    const page = fakePage([pending, pending, pending, { ...quiet, quietMs: 0 }, quiet])
    const result = await waitForPageSettle(page.target)
    expect(result.settled).toBe(true)
    expect(result.waitedMs).toBeGreaterThanOrEqual(150)
  })

  it('还有请求在路上（CDN 脚本没下完）：等请求回来', async () => {
    const page = fakePage([quiet])
    const until = Date.now() + 200
    const result = await waitForPageSettle(page.target, { inflightRequests: () => (Date.now() < until ? 1 : 0) })
    expect(result.settled).toBe(true)
    expect(result.waitedMs).toBeGreaterThanOrEqual(190)
  })

  it('一直安静不下来：到上限就走，并说出最后还在忙什么', async () => {
    const page = fakePage([{ ...quiet, quietMs: 0 }])
    const result = await waitForPageSettle(page.target, { capMs: 300 })
    expect(result.settled).toBe(false)
    expect(result.busy).toContain('还在变')
    expect(result.waitedMs).toBeGreaterThanOrEqual(295)
    expect(result.waitedMs).toBeLessThan(450)
    expect(page.painted()).toBe(0)
  })

  it('页面卡死、问话不回：照样到上限就走', async () => {
    const page = fakePage(['hang'])
    const result = await waitForPageSettle(page.target, { capMs: 300 })
    expect(result.settled).toBe(false)
    expect(result.waitedMs).toBeLessThan(450)
  })
})

describe('armPageSettle', () => {
  it('先落到空白页再附加调试器、在页面脚本之前装探针；请求按 requestId 进出计数；detach 只做一次', async () => {
    const commands: Array<{ method: string; params?: Record<string, unknown> }> = []
    const order: string[] = []
    let listener: ((event: unknown, method: string, params: any) => void) | null = null
    let attached = false
    let detaches = 0
    const armed = await armPageSettle({
      loadURL: async (url) => { order.push(`load ${url}`) },
      debugger: {
        attach: () => { attached = true; order.push('attach') },
        isAttached: () => attached,
        detach: () => { attached = false; detaches++ },
        sendCommand: async (method, params) => { commands.push({ method, params }) },
        on: (_event, fn) => { listener = fn },
        removeListener: () => { listener = null }
      }
    })
    expect(armed).not.toBeNull()
    // 新窗口没导航过时调试器命令不回（Electron 实测），所以空白页必须在附加之前
    expect(order).toEqual(['load about:blank', 'attach'])
    expect(commands.map(c => c.method)).toEqual(['Network.enable', 'Page.enable', 'Page.addScriptToEvaluateOnNewDocument'])
    expect(commands[2].params?.source).toBe(SETTLE_PROBE_JS)
    listener!(null, 'Network.requestWillBeSent', { requestId: 'a' })
    listener!(null, 'Network.requestWillBeSent', { requestId: 'b' })
    listener!(null, 'Network.requestWillBeSent', { requestId: 'a' }) // 重定向沿用同一个 id
    expect(armed!.inflightRequests()).toBe(2)
    listener!(null, 'Network.loadingFinished', { requestId: 'a' })
    listener!(null, 'Network.loadingFailed', { requestId: 'b' })
    expect(armed!.inflightRequests()).toBe(0)
    armed!.detach()
    armed!.detach()
    expect(detaches).toBe(1)
    expect(listener).toBeNull()
  })

  it('附加失败（比如已经有人附加了）返回 null，调用方照样能等', async () => {
    const armed = await armPageSettle({
      loadURL: async () => undefined,
      debugger: {
        attach: () => { throw new Error('Another debugger is already attached') },
        isAttached: () => false,
        detach: () => undefined,
        sendCommand: async () => undefined,
        on: () => undefined,
        removeListener: () => undefined
      }
    })
    expect(armed).toBeNull()
  })

  it('命令一直不回：2 秒后当附加失败，并把调试器摘掉，不把自检挂住', async () => {
    let attached = false
    const started = Date.now()
    const armed = await armPageSettle({
      loadURL: async () => undefined,
      debugger: {
        attach: () => { attached = true },
        isAttached: () => attached,
        detach: () => { attached = false },
        sendCommand: () => new Promise(() => undefined),
        on: () => undefined,
        removeListener: () => undefined
      }
    })
    expect(armed).toBeNull()
    expect(attached).toBe(false)
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('探针是一段能解析的脚本', () => {
    expect(() => new Function(SETTLE_PROBE_JS)).not.toThrow()
  })
})
