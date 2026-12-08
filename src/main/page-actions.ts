/**
 * render_artifact 的「上手用一遍」：页面渲染出来后、截图之前，按顺序做几步真实操作（点、输入、按键、等、取值、刷新）。
 * 给验收用——网页 / 小游戏"能不能玩"只在点过之后才知道，光看首屏和 console 看不出来
 * （2026-11-12：团队每次都如实汇报"没法开浏览器实测"，然后宣布完成）。
 *
 * 点击和按键走 sendInputEvent（可信事件，和真人操作同一条路），不是在页面里 dispatchEvent。
 * 每一步回一行结果；某一步失败不中断后面的——验收要的是一份完整的"哪步通、哪步不通"。
 */

/** 只用到 webContents 的这几样；单测里塞个假的就行 */
export interface PageActionTarget {
  executeJavaScript(code: string): Promise<unknown>
  sendInputEvent(event: Record<string, unknown>): void
  insertText(text: string): Promise<void>
  reload(): void
  once(event: 'did-finish-load', listener: () => void): unknown
}

export type PageAction =
  | { do: 'click'; selector: string }
  | { do: 'type'; text: string; selector?: string }
  | { do: 'press'; key: string }
  | { do: 'hold'; key: string; ms: number }
  | { do: 'wait'; ms: number }
  | { do: 'eval'; js: string }
  | { do: 'reload' }

export const PAGE_ACTIONS_MAX = 30
const EVAL_RESULT_MAX = 600
const WAIT_MAX_MS = 10_000
/** 刷新后最多等这么久再做下一步（以前是固定干等这么久） */
const RELOAD_SETTLE_MS = 1500

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** 元素中心点（视口坐标）；不在视口里先滚进来。找不到 / 不可见返回原因 */
function locate(selector: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return { error: '找不到元素' }
    el.scrollIntoView({ block: 'center', inline: 'center' })
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return { error: '元素不可见（宽或高为 0）' }
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2)
    const top = document.elementFromPoint(x, y)
    const covered = top && top !== el && !el.contains(top) && !top.contains(el)
    return { x, y, covered: covered ? (top.tagName.toLowerCase() + (top.id ? '#' + top.id : '')) : '' }
  })()`
}

/** settle：刷新后等页面重新就绪（render_artifact 传 page-settle 的 waitForPageSettle，参数是上限毫秒）；不传就干等上限 */
export async function runPageActions(
  target: PageActionTarget,
  actions: PageAction[],
  settle?: (capMs: number) => Promise<unknown>
): Promise<string[]> {
  const lines: string[] = []
  const todo = actions.slice(0, PAGE_ACTIONS_MAX)
  for (let index = 0; index < todo.length; index++) {
    const action = todo[index]
    const label = `${index + 1}. ${action.do}`
    try {
      if (action.do === 'click') {
        const at = await target.executeJavaScript(locate(action.selector)) as { x?: number; y?: number; covered?: string; error?: string }
        if (at.error || at.x === undefined || at.y === undefined) { lines.push(`${label} ${action.selector} ✗ ${at.error || '定位失败'}`); continue }
        target.sendInputEvent({ type: 'mouseMove', x: at.x, y: at.y })
        target.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button: 'left', clickCount: 1 })
        target.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button: 'left', clickCount: 1 })
        await sleep(250)
        lines.push(`${label} ${action.selector} ✓${at.covered ? `（注意：点击位置被 ${at.covered} 盖住，点到的是它）` : ''}`)
      } else if (action.do === 'type') {
        if (action.selector) {
          const focused = await target.executeJavaScript(`(() => { const el = document.querySelector(${JSON.stringify(action.selector)}); if (!el) return false; el.focus(); return true })()`)
          if (!focused) { lines.push(`${label} ${action.selector} ✗ 找不到元素`); continue }
        }
        await target.insertText(String(action.text))
        await sleep(100)
        lines.push(`${label} ✓ 输入了 ${String(action.text).length} 个字`)
      } else if (action.do === 'press') {
        const key = String(action.key)
        target.sendInputEvent({ type: 'keyDown', keyCode: key })
        if (key.length === 1) target.sendInputEvent({ type: 'char', keyCode: key })
        target.sendInputEvent({ type: 'keyUp', keyCode: key })
        await sleep(150)
        lines.push(`${label} ${key} ✓`)
      } else if (action.do === 'hold') {
        // 按住一段时间再松开：靠按住方向键走路的游戏，短按一下角色几乎不动（2026-11-13 验收员实测 21 次短按 W 走不到画架）。
        // 真按住时系统会连发 keydown，这里照做——只发一次的话，按"每次 keydown 走一步"写的页面只会动一步
        const key = String(action.key)
        const ms = Math.max(0, Math.min(WAIT_MAX_MS, Number(action.ms) || 0))
        target.sendInputEvent({ type: 'keyDown', keyCode: key })
        for (let held = 0; held < ms; held += 50) {
          await sleep(50)
          target.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers: ['isAutoRepeat'] })
        }
        target.sendInputEvent({ type: 'keyUp', keyCode: key })
        await sleep(100)
        lines.push(`${label} ${key} ${ms}ms ✓`)
      } else if (action.do === 'wait') {
        const ms = Math.max(0, Math.min(WAIT_MAX_MS, Number(action.ms) || 0))
        await sleep(ms)
        lines.push(`${label} ${ms}ms ✓`)
      } else if (action.do === 'eval') {
        const value = await target.executeJavaScript(`(async () => { const v = await (${action.js}); return typeof v === 'string' ? v : JSON.stringify(v) })()`)
        const text = String(value ?? 'undefined')
        lines.push(`${label} → ${text.length > EVAL_RESULT_MAX ? `${text.slice(0, EVAL_RESULT_MAX)}…（共 ${text.length} 字）` : text}`)
      } else if (action.do === 'reload') {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 15_000)
          target.once('did-finish-load', () => { clearTimeout(timer); resolve() })
          target.reload()
        })
        await (settle ? settle(RELOAD_SETTLE_MS) : sleep(RELOAD_SETTLE_MS))
        lines.push(`${label} ✓ 页面已刷新`)
      } else {
        lines.push(`${label} ✗ 不认识的操作`)
      }
    } catch (error) {
      lines.push(`${label} ✗ ${String(error instanceof Error ? error.message : error).slice(0, 200)}`)
    }
  }
  if (actions.length > PAGE_ACTIONS_MAX) lines.push(`（只做了前 ${PAGE_ACTIONS_MAX} 步，后面 ${actions.length - PAGE_ACTIONS_MAX} 步没做——拆成几次调用）`)
  return lines
}
