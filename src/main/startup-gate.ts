/**
 * 启动门：窗口先出来，主进程的初始化（登录 shell 的 PATH、沙箱、技能、会话库）在它加载的同时跑完。
 *
 * 以前的顺序是「全部初始化完 → 才建窗口」。2026-11-18 实测（真实 zsh 配置 + 300 条历史对话）：
 * 进程出生 0.34s 时 Electron 就绪，窗口却要到 0.97s 才创建——中间 0.6s 用户只看到 Dock 图标在跳，
 * 而这段时间渲染层本来可以用来加载自己那 3MB 脚本。
 *
 * 先建窗的代价是渲染层的调用可能早于初始化到达。这里在门口拦住：门没开之前到达的调用排队等，
 * 开了再按到达顺序放行。所以每个处理函数看到的永远是**它依赖的那部分已经初始化完**的主进程
 * ——不需要到每个处理函数里去加判断。门开之后只剩一次布尔判断，没有额外开销。
 *
 * 门分两道，按「这个调用依赖什么」分：
 *   - data：首屏要的只读数据（角色表、会话列表、头像、模型名…）。只依赖配置文件、角色表和会话库，
 *     这些在建窗后几十毫秒内就绪，所以界面的内容能紧跟着脚本加载完就填上。
 *   - full：其余一切（发消息、跑工具、技能、设置的写入…）。要等沙箱和技能扫描，而沙箱又要等
 *     登录 shell 的 PATH（本机 0.2～0.5s，最坏封顶 2s）——让首屏等这个不值得。
 * 新加的通道默认归 full（最保守）；只有确认「首屏要用、且只读、且不依赖沙箱 / 技能」才加进 DATA_CHANNELS。
 *
 * 永久架构（不是拐杖）：这是并发下的次序保证，模型再强也替代不了。
 */
import { ipcMain } from 'electron'

/** 首帧之前渲染层就要用、且只读配置文件 / 只动窗口本身的通道：不过门 */
const EARLY_CHANNELS = new Set<string>([
  'locale:get-state',
  'window:set-background',
  'window:minimize',
  'window:hide'
])

/** 首屏要的只读数据：只依赖配置、角色表、会话库（见文件头） */
const DATA_CHANNELS = new Set<string>([
  'role:get-all',
  'agents:list',
  'mark:get',
  'workspace:list',
  'workspace:list-teams',
  'conv:list',
  'config:get-model-full',
  'config:available-models',
  'config:get-default-working-dir',
  'config:has-key',
  'chat:get-role-preflow',
  'onboarding:status',
  'realtime:config'
])

/** 界面能不能画出来就看这两个：角色表和会话列表（App.tsx 的 shellReady） */
const FIRST_SCREEN_CHANNELS = ['role:get-all', 'conv:list']
const firstScreenPending = new Set(FIRST_SCREEN_CHANNELS)
let firstScreenDone!: () => void
const firstScreenServed = new Promise<void>((resolve) => { firstScreenDone = resolve })

/**
 * 首屏那两个调用都答完了（或等够了 timeoutMs）。
 * 给「占主线程的初始化」排队用：沙箱那一步加载模块要同步占住主线程近百毫秒，如果正好撞上
 * 渲染层来要首屏数据，界面就白等这一百毫秒。让它排在首屏数据送出去之后——谁也不急着在第一秒里跑命令。
 */
export function whenFirstScreenServed(timeoutMs: number): Promise<void> {
  return Promise.race([firstScreenServed, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])
}

function noteServed(channel: string): void {
  if (firstScreenPending.delete(channel) && firstScreenPending.size === 0) firstScreenDone()
}

export type StartupGate = 'data' | 'full'

interface Gate { opened: boolean; ready: Promise<void>; open: () => void }

function makeGate(): Gate {
  let open!: () => void
  const ready = new Promise<void>((resolve) => { open = resolve })
  const gate: Gate = { opened: false, ready, open: () => { gate.opened = true; open() } }
  return gate
}

const gates: Record<StartupGate, Gate> = { data: makeGate(), full: makeGate() }

function gateOf(channel: string): Gate | null {
  if (EARLY_CHANNELS.has(channel)) return null
  return DATA_CHANNELS.has(channel) ? gates.data : gates.full
}

/**
 * 模块求值即安装：ESM 的 import 是提升的，别的模块若在顶层注册通道，会早于入口文件的函数体。
 * 所以和 main-log 一样靠「副作用 import 排在最前」抢位，不暴露一个要人记得调用的函数。
 */
function installStartupGate(): void {
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = ((channel: string, listener: (...args: any[]) => unknown) => {
    const gate = gateOf(channel)
    const run = FIRST_SCREEN_CHANNELS.includes(channel)
      ? async (...args: any[]) => { try { return await listener(...args) } finally { noteServed(channel) } }
      : listener
    return handle(channel, gate
      ? (...args: any[]) => (gate.opened ? run(...args) : gate.ready.then(() => run(...args)))
      : run)
  }) as typeof ipcMain.handle

  const on = ipcMain.on.bind(ipcMain)
  ipcMain.on = ((channel: string, listener: (...args: any[]) => void) => {
    const gate = gateOf(channel)
    return on(channel, gate
      ? (...args: any[]) => {
          if (gate.opened) listener(...args)
          else void gate.ready.then(() => listener(...args))
        }
      : listener)
  }) as typeof ipcMain.on
}

installStartupGate()

/** 开门。开 full 的同时也开 data（full 就绪意味着一切就绪）；重复调用无害。 */
export function openStartupGate(which: StartupGate): void {
  if (!gates.data.opened) gates.data.open()
  if (which === 'full' && !gates.full.opened) gates.full.open()
}

/** 全部初始化是否已完成（之后再建窗口可以当场接线） */
export function isStartupGateOpen(): boolean {
  return gates.full.opened
}
