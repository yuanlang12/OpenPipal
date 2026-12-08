/**
 * 全局唯一的一条 rAF —— 不是每个头像一条。
 *
 * 五道省法，都不减效果、只是不做无用功：
 *   1. 静态实例根本不注册（sample 是纯函数，一帧就够）；
 *   2. 窗口不可见（document.hidden）整条循环停；
 *   3. 滚出视口的实例由调用方退订（IntersectionObserver 在组件里）；
 *   4. 一个订阅者都没有时循环自己停，有人订阅再启动；
 *   5. 两次变化之间调用方退订、到点再订（engine.nextMotionAt）——待机的小头像只有眨眼那 0.17 秒在订阅。
 */

export type Tick = (t: number) => void

const subscribers = new Set<Tick>()
let raf = 0
/**
 * 时间轴的零点：页面起来那一刻，之后不再动。
 * 以前每次循环重新启动都把零点挪到「现在」，于是组件早先记下的 since（切状态的时刻）会比新的 t 还大，
 * 过渡动画卡在起点不走。现在订阅者随时退订再订（见 AgentMark：待机时只在眨眼那一下订阅），零点必须恒定。
 */
const origin = typeof performance === 'undefined' ? 0 : performance.now()

function loop(now: number): void {
  raf = requestAnimationFrame(loop)
  if (document.hidden) return
  const t = (now - origin) / 1000
  subscribers.forEach((fn) => fn(t))
}

function start(): void {
  if (raf) return
  raf = requestAnimationFrame(loop)
}

function stop(): void {
  if (!raf) return
  cancelAnimationFrame(raf)
  raf = 0
}

export function subscribe(fn: Tick): () => void {
  subscribers.add(fn)
  start()
  return () => {
    subscribers.delete(fn)
    if (subscribers.size === 0) stop()
  }
}

/** 当前时间轴上的秒数 —— 组件切状态时用它记 since，和 sample 收到的 t 同一基准。 */
export const now = (): number => (performance.now() - origin) / 1000

/** 用户明确要求减少动效时，整套退化成一张静止帧。 */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false
  if (document.documentElement.dataset.swReducedMotion === 'always') return true
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}
