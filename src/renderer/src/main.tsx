/**
 * 渲染层入口——故意只有这么一点。
 *
 * 它做两件事：把全局样式带进首屏（index.html 里那层启动外壳靠这些样式出画），
 * 然后等第一帧画出来，再去加载真正的应用（bootstrap.tsx 和它后面那几兆脚本）。
 *
 * 为什么要拆：模块脚本一就绪就执行，而应用那几兆脚本求值要占住主线程一百多毫秒，
 * 第一帧会被它一起拖后（2026-11-18 实测：页面开始加载后 164ms 才出第一帧，其中 134ms 在求值脚本）。
 * 拆开之后第一帧只等 HTML + 样式，窗口能早露面一百来毫秒，露面时就是和真界面同版面的外壳。
 */
import './styles/openpipal-ds.css'
import './styles/glass.css'
import './styles/tokens.css'
import './styles/global.css'
import './styles/shimmer.css'

performance.mark('op:stub')

// 首屏要的两份数据现在就去要，不等应用脚本（取用见 lib/bootData.ts）。只在桌面主窗口做：
// 插件页 / 远程页此刻还没有 window.api（由应用脚本里的 shim 安装），演示小窗用不着这两份。
// 整段包在 try 里：这只是「提前要」，出任何岔子都不能挡住下面加载应用——应用自己会再要一次。
try {
  const bootRoot = document.documentElement.classList
  const bridge = (window as unknown as { api?: { getAllRoles?: () => unknown; listConversations?: () => unknown } }).api
  if (bridge?.getAllRoles && bridge.listConversations && bootRoot.contains('op-booting') && !bootRoot.contains('op-boot-web')) {
    // Promise.resolve().then 包一层：不管对面返回的是 Promise 还是现成的值、是返回还是当场抛错，这里拿到的都是 Promise
    const roles = Promise.resolve().then(() => bridge.getAllRoles!())
    const conversations = Promise.resolve().then(() => bridge.listConversations!())
    // 失败由取用方处理（它会退回再发一次）；这里只是不让「没人接的失败」变成未处理的拒绝
    roles.catch(() => undefined)
    conversations.catch(() => undefined)
    ;(window as unknown as { __openpipalBoot?: object }).__openpipalBoot = { roles, conversations }
  }
} catch {
  // 提前要不成就算了
}

let started = false
const start = (): void => {
  if (started) return
  started = true
  void import('./bootstrap')
}

// 等这一帧（启动外壳）交出去再开始。窗口还没露面时 requestAnimationFrame 不一定走，留一个定时兜底
requestAnimationFrame(() => setTimeout(start, 0))
setTimeout(start, 80)
