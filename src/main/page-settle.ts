/**
 * render_artifact 截图前等页面就绪。以前每次干等 5 秒（等 CDN 上的 React 下完、启动、画出首帧）：
 * 一轮团队评测调 26 次就是 130 秒纯等待，最快的一次也要 5.3 秒。现在页面一安静就截，5 秒仍是上限。
 *
 * "安静" = 下面几条同时成立：
 *   - 文档加载完（readyState complete）
 *   - 没有在途的网络请求（CDP Network 计数：脚本、样式、字体、图片、fetch / XHR、动态 import 都算）
 *   - 没有在上限之前会到点的 setTimeout（启动脚本"过一会儿再把内容挂上去"、加载页转场——等它跑完）
 *   - 字体不在加载中
 *   - DOM 结构 300ms 没变（React 挂载、内容注入都改结构；只改属性的动画不算）
 *     例外：页面上已经有时间线画布（动画运行时的 Stage，认 data-openpipal-video-duration-secs）就不看这一条——
 *     动画默认在播，播放条上的时间和画面每帧都在改结构，永远等不到安静；画布在说明运行时已经挂上了。
 *     2026-11-12 ~ 11-22 的日志里 43 次自检有 30 次是这样等满 5 秒的。
 * 然后再等两帧，确认至少画过一次。
 *
 * 计时器与 DOM 变化要从文档一开始就记（页面自己的启动脚本在 load 之前就排好了计时器），所以探针经
 * CDP 的 Page.addScriptToEvaluateOnNewDocument 在页面脚本之前装上。调试器附加失败时探针退到 load 之后
 * 才装：看不到之前排的计时器，也数不了请求，只剩 DOM 安静这一条，上限照旧兜底。
 * 永远安静不下来的页面（setTimeout 驱动的游戏循环、轮播、常连的请求）等满上限，和以前一样。
 */

export const SETTLE_CAP_MS = 5000
const QUIET_MS = 300
const POLL_MS = 50
const COMMAND_TIMEOUT_MS = 2000

/** 页面里的探针：包一层 setTimeout / clearTimeout 记下还没到点的计时器，MutationObserver 记 DOM 结构最后一次变化 */
export const SETTLE_PROBE_JS = `(function () {
  if (window.__openpipalSettle) return
  var last = Date.now(), due = new Map(), st = window.setTimeout, ct = window.clearTimeout
  function touch() { last = Date.now() }
  try { new MutationObserver(touch).observe(document, { childList: true, subtree: true, characterData: true }) } catch (e) {}
  window.setTimeout = function (fn, ms) {
    var delay = Number(ms) || 0
    if (typeof fn !== 'function' || delay > ${SETTLE_CAP_MS}) return st.apply(window, arguments)
    var args = Array.prototype.slice.call(arguments, 2), id
    id = st.call(window, function () { due.delete(id); touch(); return fn.apply(this, args) }, delay)
    due.set(id, Date.now() + delay)
    return id
  }
  window.clearTimeout = function (id) { due.delete(id); return ct.apply(window, arguments) }
  window.__openpipalSettle = {
    state: function () {
      var now = Date.now(), soonest = -1
      due.forEach(function (at) { var left = Math.max(0, at - now); if (soonest < 0 || left < soonest) soonest = left })
      return { ready: document.readyState === 'complete', quietMs: now - last, timerInMs: soonest, fontsLoading: !!(document.fonts && document.fonts.status === 'loading'), timeline: !!document.querySelector('[data-openpipal-video-duration-secs]') }
    },
    paint: function () {
      return new Promise(function (done) {
        var fallback = st.call(window, done, 200) // 隐藏窗口里 rAF 偶尔不回调
        requestAnimationFrame(function () { requestAnimationFrame(function () { ct.call(window, fallback); done() }) })
      })
    }
  }
})()`

export interface PageSettleState {
  ready: boolean
  quietMs: number
  /** 最近一个还没到点的计时器还有多久；没有是 -1 */
  timerInMs: number
  fontsLoading: boolean
  /** 页面上有时间线画布：结构每帧都在变是动画在播，不算没就绪 */
  timeline?: boolean
}

/** 页面还在忙什么；空串 = 安静了。只进日志 */
export function pageBusyReason(state: PageSettleState | null, inflightRequests: number, remainingMs: number): string {
  if (!state) return '页面没回话'
  if (!state.ready) return '文档还没加载完'
  if (inflightRequests > 0) return `还有 ${inflightRequests} 个请求没回来`
  if (state.timerInMs >= 0 && state.timerInMs < remainingMs) return `有个计时器 ${state.timerInMs}ms 后到点`
  if (state.fontsLoading) return '字体还在加载'
  if (!state.timeline && state.quietMs < QUIET_MS) return '页面结构还在变'
  return ''
}

export interface SettleTarget {
  executeJavaScript(code: string): Promise<unknown>
}

export interface PageSettleResult {
  settled: boolean
  waitedMs: number
  /** 到上限时最后一次看到的忙碌原因 */
  busy: string
}

export async function waitForPageSettle(
  target: SettleTarget,
  options: { capMs?: number; inflightRequests?: () => number } = {}
): Promise<PageSettleResult> {
  const cap = options.capMs ?? SETTLE_CAP_MS
  const start = Date.now()
  const remaining = (): number => Math.max(0, cap - (Date.now() - start))
  // 页面主线程被占住时 executeJavaScript 一直不回来：每次问话都受剩余时间约束
  const ask = (code: string): Promise<unknown> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), remaining())
    target.executeJavaScript(code).then(resolve, () => resolve(null)).finally(() => clearTimeout(timer))
  })
  let busy = ''
  while (remaining() > 0) {
    const state = await ask(`(${SETTLE_PROBE_JS}, window.__openpipalSettle.state())`) as PageSettleState | null
    busy = pageBusyReason(state, options.inflightRequests?.() ?? 0, remaining())
    if (!busy) {
      await ask('window.__openpipalSettle.paint()')
      return { settled: true, waitedMs: Date.now() - start, busy }
    }
    await new Promise((r) => setTimeout(r, Math.min(POLL_MS, remaining())))
  }
  return { settled: false, waitedMs: Date.now() - start, busy }
}

/** webContents.debugger 用到的那几样；单测不需要它 */
interface DebuggerLike {
  attach(protocolVersion?: string): void
  isAttached(): boolean
  detach(): void
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>
  on(event: 'message', listener: (event: unknown, method: string, params: any) => void): unknown
  removeListener(event: 'message', listener: (event: unknown, method: string, params: any) => void): unknown
}

export interface ArmedPageSettle {
  inflightRequests(): number
  /** 可重复调；之后别的代码要自己附加调试器（整页截图）前必须先调 */
  detach(): void
}

/** 加载页面之前调：经调试器在页面脚本之前装探针、开始数在途请求。附加失败返回 null，照样能等（见文件头） */
export async function armPageSettle(contents: { debugger: DebuggerLike; loadURL(url: string): Promise<unknown> }): Promise<ArmedPageSettle | null> {
  const dbg = contents.debugger
  const inflight = new Set<string>()
  const onMessage = (_event: unknown, method: string, params: any): void => {
    if (method === 'Network.requestWillBeSent') inflight.add(params?.requestId)
    else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') inflight.delete(params?.requestId)
  }
  let detached = false
  const detach = (): void => {
    if (detached) return
    detached = true
    dbg.removeListener('message', onMessage)
    try { if (dbg.isAttached()) dbg.detach() } catch { /* 窗口已销毁 */ }
  }
  // 命令不回就当附加失败：宁可少两样信号，也不能把整次自检挂住
  const send = (method: string, params?: Record<string, unknown>): Promise<unknown> => Promise.race([
    dbg.sendCommand(method, params),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${method} 没有回应`)), COMMAND_TIMEOUT_MS))
  ])
  try {
    // 新窗口一次都没导航过时，调试器命令永远不回（2026-11-13 Electron 实测：Network.enable 挂住、
    // 只 attach 不发命令则没事）。先落到空白页再附加
    await contents.loadURL('about:blank')
    dbg.attach('1.3')
    dbg.on('message', onMessage)
    await send('Network.enable')
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: SETTLE_PROBE_JS })
  } catch {
    detach()
    return null
  }
  return { inflightRequests: () => inflight.size, detach }
}
