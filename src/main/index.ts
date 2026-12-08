// ⚠️ 必须是第一个 import：ESM 的 import 是提升的，写在别的 import 之后再调用函数就晚了
// （那时其它模块的顶层代码早已跑完）。这里靠"副作用 import + 模块求值即安装"抢在最前面，
// 启动阶段的日志才进得了文件——而启动阶段恰恰最容易出事。
import './main-log'
import './env'
// 启动门同样要抢在所有通道注册之前（模块求值即安装，见 startup-gate.ts）
import { isStartupGateOpen, openStartupGate, whenFirstScreenServed } from './startup-gate'
import { markStartup, formatStartupTimeline } from './startup-timeline'
import { app, BrowserWindow, Tray, Menu, nativeImage, nativeTheme, shell, ipcMain, screen, powerSaveBlocker } from 'electron'
import { loadConfig, saveConfig } from './config-manager'
import { join } from 'path'
import { mkdirSync } from 'fs'
import { homedir } from 'os'
import { is } from '@electron-toolkit/utils'
import { startTracking, stopTracking, onStatusChange, onAppChanged, refreshBrowserNotificationLocale } from './window-tracker'
import { registerIpcHandlers, sendInlinePermissionRequest, resolveInlinePermission } from './ipc-handlers'
import { initMcpServers, shutdownMcp, onMcpServersUpdated, setPluginServerEnvProvider, setPluginServerLauncher } from './mcp-manager'
import { builtAppLaunch } from './built-apps'
import { appServerEnv } from './app-principal'
import { syncPluginPals } from './plugin-pals'
import { shutdownOAuth } from './mcp-oauth'
import { initSkills, reloadSkills, preloadSkillEngine } from './skill-manager'
import { initSubagents, preloadSubagentEngine } from './subagent-manager'
import { initializeOptionalStartupCapability } from './startup-capability-readiness'
import { initRoles, getAllRoles, RoleConfig, getDisabledApps, getDetectedApps, getDetectedAppLabels, isAppFollowingEnabled, setAppFollowingEnabled, setDisabledApps } from './role-manager'
import { migrateLegacyTemplates, migrateTemplatesIntoPals } from './agent-template-manager'
import { migrateLegacyWorkspaces, ensureAgentOutputsDirs } from './agent-workspace-store'
import { gcArtifactDebris } from './artifact-store'
import { BROWSER_APPS } from './app-detector'
import { startHttpServer, setInlinePermissionResolver } from './http-server'
import { initSandbox, resetSandbox } from './sandbox-manager'
import { applyLoginShellPath } from './login-shell-path'
import { initializeSecurityStorage, setConversationTeamResolver, setInlinePermissionSender, setTaskFolderResolver } from './pi-security'
import { initMemoryExtractor, drainPendingExtraction } from './memory-extractor'
import { initMemoryDreamer, setDreamStatusCallback } from './memory-dreamer'
import { migrateJsonlToMarkdown, ensureMemoryDir, getGlobalMemoryDir } from './memory-store'
import { initScheduler, shutdownScheduler } from './scheduler'
import { getLocaleState, onLocaleChanged, refreshSystemLocale } from './locale-manager'
import { changeMainLocale, initializeMainI18n, tMain } from './main-i18n'
import { createLatestLocaleApplier } from './locale-apply-queue'
import { DATA_DIR_NAME, dataPath, getOpenPipalHome } from './data-root'
import { safeExternalHttpUrl } from './external-navigation-policy'
import { drainConversationService, initializeConversationService, peekConversation } from './conversation-service'
import { setConversationActivityListener } from './conversation-execution-coordinator'
import { shutdownDurableVoiceSession } from './durable-voice-session'
import { platformWindowOptions, trayIconFile } from './platform-window'

// Release/real-device QA must never borrow the operator's real OpenPipal data.
// Release/real-device QA must never borrow the operator's real OpenPipal data.
//
// 隔离必须是**完整**的,不能只覆盖 dataPath 一条路:仓库里有一大批模块直接调
// os.homedir()（pi-security 的文件访问白名单根、sandbox-manager 的沙箱根、
// openpipal-execution-env 的 `~` 展开、memory-dreamer、ipc-handlers 等）。
// 只改写 app.setPath('home') 对它们无效 —— Electron 的 app.getPath('home') 和
// Node 的 os.homedir() 是两条独立的解析路径。
//
// 所以这里直接把 process.env.HOME 设成隔离根:POSIX 上 os.homedir() 优先读 $HOME,
// 一次赋值就让**所有** homedir 消费者落到同一个根。
// 之前的写法是要求调用方自己保证 HOME 与本变量一致、不一致就抛错;那把「保持同步」
// 的责任推给了人,而人只要漏设一个,QA agent 就能读写操作者的真实 home 且毫无提示。
// 确定性归代码:能由程序保证的一致性,不要做成人肉契约。
const isolatedHome = process.env.OPENPIPAL_ISOLATED_HOME?.trim()
if (isolatedHome) {
  // 解析与校验只有一处实现:data-root 的 getOpenPipalHome()
  const resolvedIsolatedHome = getOpenPipalHome()
  const isolatedUserData = join(resolvedIsolatedHome, DATA_DIR_NAME, 'electron-user-data')
  mkdirSync(isolatedUserData, { recursive: true })
  // 必须先于任何 os.homedir() 消费者求值 —— 本文件是主进程入口,且 env/main-log
  // 之外的模块都在其后 import。
  process.env.HOME = resolvedIsolatedHome
  // Windows 的 os.homedir() 读 USERPROFILE 不读 HOME；两个都设，下面的 fail-closed 断言才成立
  if (process.platform === 'win32') process.env.USERPROFILE = resolvedIsolatedHome
  app.setPath('home', resolvedIsolatedHome)
  app.setPath('userData', isolatedUserData)
  if (homedir() !== resolvedIsolatedHome) {
    // fail closed:平台不认 $HOME 时宁可不启动,也不要跑在半隔离状态下
    throw new Error(
      `OPENPIPAL_ISOLATED_HOME could not be enforced: os.homedir()=${homedir()} != ${resolvedIsolatedHome}`
    )
  }
  console.log(`[QA] isolated OpenPipal home: ${resolvedIsolatedHome}`)
}

markStartup('imports-done')

let mainWindow: BrowserWindow | null = null
/** 窗口已创建但第一帧还没画好、尚未露面（见 createWindow 的 reveal） */
let windowRevealPending = false
let tray: Tray | null = null
let isQuitting = false  // 真正退出 flag（区分"关窗"和"Cmd+Q"）
let quitCleanupStarted = false
let quitCleanupFinished = false
let refreshTrayMenu: (() => void) | null = null  // createTray 会往这里写引用,供 applyAlwaysOnTop 刷新 checkbox
let disposeLocaleListener: (() => void) | null = null
const applyLocaleState = createLatestLocaleApplier<ReturnType<typeof getLocaleState>>({
  apply: async (state) => changeMainLocale(state.locale),
  publish: (state) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('locale:changed', state)
    }
    tray?.setToolTip(tMain('shell.tray.tooltip'))
    refreshTrayMenu?.()
    refreshBrowserNotificationLocale(state.locale)
  },
  onError: (error) => console.warn('[Locale] failed to update native UI:', error)
})

/**
 * 按 enabled 应用窗口置顶状态。true=screen-saver 层级覆盖全屏 app,false=普通窗口。
 * 同时把状态写入 config.json 以便下次启动还原。由 tray 菜单 / Settings / 启动时调用。
 */
function applyAlwaysOnTop(enabled: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (enabled) {
    mainWindow.setAlwaysOnTop(true, 'screen-saver')
  } else {
    mainWindow.setAlwaysOnTop(false)
  }
  const cfg = loadConfig()
  if (cfg.alwaysOnTop !== enabled) {
    cfg.alwaysOnTop = enabled
    saveConfig(cfg)
  }
  refreshTrayMenu?.()
}

// 暴露给 IPC handlers / renderer 用的 getter / setter
export function isAlwaysOnTopEnabled(): boolean {
  return mainWindow?.isAlwaysOnTop() ?? false
}
export function setAlwaysOnTopEnabled(enabled: boolean): void {
  applyAlwaysOnTop(enabled)
}

// 诊断开关（默认关，零成本）：OPENPIPAL_TRACE_IPC=1 启用 IPC 通道级追踪。
// 主线程冻结时，日志里最后一条没有 [IPC<<] 配对的 [IPC>>] 就是挂起的通道——
// esbuild 打包冻死实案中 6 秒内锁定 artifact:load-compiled（见 debugging-discipline.md）。
if (process.env.OPENPIPAL_TRACE_IPC === '1') {
  const origHandle = ipcMain.handle.bind(ipcMain)
  ;(ipcMain as any).handle = (channel: string, fn: (...args: any[]) => any) =>
    origHandle(channel, async (...args: any[]) => {
      console.log(`[IPC>>] ${channel}`)
      try { return await fn(...args) } finally { console.log(`[IPC<<] ${channel}`) }
    })
  const origOn = ipcMain.on.bind(ipcMain)
  ;(ipcMain as any).on = (channel: string, fn: (...args: any[]) => any) =>
    origOn(channel, (...args: any[]) => {
      console.log(`[IPC-on>>] ${channel}`)
      try { return fn(...args) } finally { console.log(`[IPC-on<<] ${channel}`) }
    })
}

// IPC 只注册一次，通过 getter 获取当前窗口
registerIpcHandlers(() => mainWindow)

// 初始化记忆系统 + 全局工作目录
ensureMemoryDir(getGlobalMemoryDir())
// 全局工作目录，加上提示词和技能会让模型往里写的那几处。先建好：有 Pal / 团队身份的命令在数据目录第一层建不出新条目
// （系统沙箱对它们只放行已有的各个目录，见 pi-security.ts tenantAllowWrite），不建的话新装的机器上 Pal 第一次往产物目录写就被拦
for (const name of ['workspace', 'outputs', 'skills', 'design-systems']) mkdirSync(dataPath(name), { recursive: true })
initMemoryExtractor()
initMemoryDreamer()
// evolver-agent 静态 import 会把 pi-agent-core + createCodingTools 全链拉进 entry chunk,
// 动态加载:seed(拷贝 bundled 目录)仍在启动即完成,只是不占首屏解析
void import('./evolver-agent').then((m) => m.initEvolver()).catch((e) => console.warn('[Evolver] init 失败:', e?.message))

// CLI 探测缓存的预热挪到了 app.whenReady 里、登录 shell 的 PATH 补齐之后：
// 在这里（模块求值期）就探的话，双击图标启动时 PATH 还只有 launchd 那四项，
// node / npm / gh 全被探成「没装」，这份错的名单会一直缓存着写进系统提示词。

// 一次性迁移旧 JSONL 记忆
try {
  const { hasRole, role } = initRoles()
  if (hasRole && role) {
    const { migrated } = migrateJsonlToMarkdown(role.name)
    if (migrated > 0) console.log(`[Memory] 已迁移 ${migrated} 条旧记忆`)
  }
} catch { /* 迁移失败不影响启动 */ }

// 角色相关 IPC——只剩列表：没有"当前角色"了，角色是每条对话自己的（统一身份第 4 段）
ipcMain.handle('role:get-all', () => getAllRoles())
// 设置相关 IPC
ipcMain.handle('settings:get-apps', () => ({
  enabled: isAppFollowingEnabled(),
  detected: getDetectedApps(),
  disabled: getDisabledApps(),
  browsers: Array.from(BROWSER_APPS),
  // Windows 的键是 exe 名（WINWORD），给人看的名字另存一份；macOS 上键就是名字，这里是空表
  labels: getDetectedAppLabels()
}))
ipcMain.handle('settings:set-disabled-apps', (_event, apps: string[]) => {
  if (!Array.isArray(apps) || !apps.every(appName => typeof appName === 'string')) {
    throw new TypeError('Disabled apps must be an array of strings')
  }
  setDisabledApps(apps)
  return { ok: true }
})
ipcMain.handle('settings:set-app-following-enabled', (_event, enabled: boolean) => {
  if (typeof enabled !== 'boolean') throw new TypeError('App following enabled must be a boolean')
  setAppFollowingEnabled(enabled)
  return { ok: true, enabled }
})

// 本地 STT（whisper.cpp）IPC — Phase 3/4
ipcMain.handle('stt:check', async () => {
  const { checkSTT } = await import('./whisper-stt')
  return checkSTT()
})
ipcMain.handle('stt:transcribe', async (_e, wavBytes: ArrayBuffer) => {
  const { transcribeWav } = await import('./whisper-stt')
  return transcribeWav(wavBytes)
})

// Presenter Window IPC — Phase 6c（renderer × 按钮 / Esc 关闭）
import('./presenter-window').then(({ registerPresenterIpc }) => registerPresenterIpc())
markStartup('entry-body-done')

/**
 * 真机验收脚本用：OPENPIPAL_QA_WINDOW_BOUNDS="x,y,宽,高" 指定窗口初始位置和大小，并且出现时不抢焦点。
 * 脚本一轮要起几十次 App，每次都铺满主屏、抢到最前，会打断正在这台机器上干活的人。
 * 没设这个变量（所有正式启动）时返回 null，行为不变。
 */
function qaWindowBounds(): { x: number; y: number; width: number; height: number } | null {
  const raw = process.env.OPENPIPAL_QA_WINDOW_BOUNDS?.trim()
  if (!raw) return null
  const [x, y, width, height] = raw.split(',').map((part) => Number(part))
  if (![x, y, width, height].every((value) => Number.isFinite(value)) || width < 64 || height < 64) return null
  return { x, y, width, height }
}

/**
 * 把主窗口叫回眼前（托盘、Dock 图标）。缩进 Dock / 任务栏的先还原：macOS 的黄色按钮、Windows 的「—」都点得到，
 * 只 show() 的话 Windows 上它还是缩着的。
 */
function revealMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function createWindow(): void {
  // 启动默认铺满工作区(用户要求)。窗口跟随/orb 模式接管后会按各自逻辑 setBounds,
  // 这里只决定"没有跟随目标时"的初始形态。用 workArea 而非 bounds:避开菜单栏/Dock。
  const qaBounds = qaWindowBounds()
  const workArea = qaBounds ?? screen.getPrimaryDisplay().workArea
  mainWindow = new BrowserWindow({
    x: workArea.x,
    y: workArea.y,
    width: workArea.width,
    height: workArea.height,
    // 先不显示：页面画出第一帧（index.html 里那层与真界面同位置的外壳）再露面。
    // 以前建窗即显示，用户先看到一块空的毛玻璃铺满屏幕，约 0.3s 后才有内容（2026-11-18 录屏实测）。
    show: false,
    // Orb 模式需要 setBounds(72×72)，最小尺寸必须 ≤ 72 否则 macOS 会拒绝并把窗口卡在 480×400
    minWidth: 64,
    minHeight: 64,
    // 没有系统标题栏：标题栏是页面自己画的（App.tsx 的 .op-titlebar）。窗口按钮随平台走——
    // macOS 是系统的红绿灯，Windows / Linux 由渲染层自绘（都在下方 platformWindowOptions 里）。
    // 一块浮着的玻璃必须有影子,否则它只是「贴」在桌面上。
    // 之前关掉是为了 orb 模式(72px 圆球外面套一圈方影子很难看),
    // 而 orb 已在 window-tracker 里彻底移除,可以开回来。
    hasShadow: true,
    alwaysOnTop: false,
    skipTaskbar: false,
    // 窗口按钮 / 透明 / 毛玻璃 / 底色随平台走：macOS 红绿灯 + 透明 + vibrancy，其他平台无边框 + 不透明主题底色（见 platform-window.ts）。
    // 建窗时只能按系统深浅猜，渲染层主题定下来后会经 window:set-background 对齐。
    ...platformWindowOptions(process.platform, nativeTheme.shouldUseDarkColors),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // 启用 <webview> 标签：PreviewTab 用它替代 iframe，绕开 X-Frame-Options 限制
      // 让 YouTube/B站/X 等带反内嵌策略的站点在 OpenPipal 内可正常浏览
      webviewTag: true,
      // 语言跟着窗口一起送过去（preload 的 getLocaleState 第一次直接用它）：首屏不为这一问等 IPC 往返
      additionalArguments: [`--openpipal-locale=${encodeURIComponent(JSON.stringify(getLocaleState()))}`]
    }
  })

  // 第一帧画好就露面；万一页面迟迟不出画（渲染进程卡死 / 崩了），1.5 秒后照样露面，不能让人点了图标什么都看不到
  const createdWindow = mainWindow
  let revealed = false
  windowRevealPending = true
  const reveal = (): void => {
    if (revealed || createdWindow.isDestroyed()) return
    revealed = true
    windowRevealPending = false
    clearTimeout(revealFallback)
    markStartup('window-shown')
    if (qaBounds) createdWindow.showInactive()
    else createdWindow.show()
  }
  const revealFallback = setTimeout(reveal, 1500)
  mainWindow.once('ready-to-show', () => {
    markStartup('window-first-frame')
    reveal()
  })
  mainWindow.webContents.once('did-finish-load', () => {
    markStartup('window-loaded')
    console.log(`[Startup] ${formatStartupTimeline()}`)
  })

  // visibleOnFullScreen 常开会给窗口挂 FullScreenAuxiliary 行为，代价是 app 永远无法
  // 成为前台应用（菜单栏永远显示别人的名字）。对照实验隔离出它是唯一致因（transparent 无罪）。
  // 默认关；挂靠目标真全屏时由 window-tracker.applyFullscreenAux 动态开。
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false })
  // 置顶行为由用户配置 — 默认关,用户按需在 tray 菜单或 Settings 里开。
  // 开启后用 'screen-saver' 层级穿透 ClassIn maximize / macOS 全屏 Space(但不压系统模态)
  applyAlwaysOnTop(loadConfig().alwaysOnTop === true)

  // 关闭按钮 → 隐藏窗口（后台常驻）；真退出走 Cmd+Q / Tray 菜单 (isQuitting=true)
  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    const externalUrl = safeExternalHttpUrl(details.url)
    if (externalUrl) void shell.openExternal(externalUrl)
    return { action: 'deny' }
  })

  // The main renderer owns a preload bridge, so page/user-initiated top-frame
  // navigation must never replace it with Markdown- or page-controlled content.
  // Programmatic loadURL/loadFile calls do not emit will-navigate.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault()
    const externalUrl = safeExternalHttpUrl(url)
    if (externalUrl) void shell.openExternal(externalUrl)
  })

  // 捕获渲染进程的 console 输出到主进程日志
  mainWindow.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
    if (level === 'warning' || level === 'error') {
      console.log(`[Renderer ${level === 'error' ? 'ERROR' : 'WARN'}] ${message} (${sourceId}:${lineNumber})`)
    }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
    // 控制台不再每次自动弹（所有者 2026-09-16）：渲染层的报错本来就转发进主进程日志（上面的 console-message），
    // 要看面板就 OPENPIPAL_DEVTOOLS=1 npm run dev，或在窗口里按 Cmd+Option+I
    if (process.env['OPENPIPAL_DEVTOOLS'] === '1') mainWindow.webContents.openDevTools({ mode: 'detach' })
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  // 启动时窗口先于初始化创建：跟随、权限、状态推送这些接线等初始化跑完再做（whenReady 里统一调）。
  // 之后再建窗（点 Dock 图标 / 托盘把关掉的窗口叫回来）时初始化早已完成，当场接线。
  if (isStartupGateOpen()) wireWindow()
}

/** 把窗口接到主进程的各条推送上。依赖角色、会话库等已初始化，所以启动时排在初始化之后。 */
function wireWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return

  onStatusChange((status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('target:status', status)
      console.log(`[main] IPC target:status sent: isFullscreen=${status.isFullscreen}, connected=${status.connected}`)
    }
  })

  onAppChanged((appName, config) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('target:app-changed', appName, config.displayName)
    }
  })

  // MCP server 渐进就绪推送：窗口解锁后连接在后台并行进行，每个 server 连接完成(成败都算)推一次最新列表
  onMcpServersUpdated((status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('mcp:servers-updated', status)
    }
  })

  startTracking(mainWindow)

  // 有任何一轮在跑（对话、团队任务、自动化）就不让电脑因为闲置自己睡着；都停了就放开。屏幕照常可以熄，合盖照常会睡
  let awakeId: number | null = null
  setConversationActivityListener(running => {
    if (running && awakeId === null) awakeId = powerSaveBlocker.start('prevent-app-suspension')
    else if (!running && awakeId !== null) { powerSaveBlocker.stop(awakeId); awakeId = null }
  })

  // 设置内联权限发送器（会话流模式）
  setInlinePermissionSender(sendInlinePermissionRequest, () => mainWindow)
  // 同频道话题的产物目录互通：安全员按会话 id 反查团队（设计稿 §4.1）
  setConversationTeamResolver((conversationId) => peekConversation(conversationId)?.teamId)
  setTaskFolderResolver((conversationId) => peekConversation(conversationId)?.config?.teamThread?.folder)
  // 浏览器 POST /api/permission 的回传走桌面同一个 resolver
  setInlinePermissionResolver(resolveInlinePermission)

  // Dreamer 状态通知 → renderer
  setDreamStatusCallback((status, detail) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dream:status', { status, detail })
    }
  })
}

app.whenReady().then(async () => {
  markStartup('app-ready')
  // 双击图标启动时 PATH 只有 launchd 那四项，编码助手的 bash 与 stdio MCP 都会找不到
  // node / npm / npx —— 详见 login-shell-path.ts。**不 await**：探针要起一个登录 shell
  // （本机空载 0.78s，机器忙时可能走到第二档，最坏十几秒），拖首屏不值得。
  // 它领先整条启动链，两个消费方都在其后：MCP 在下面显式等它，bash 工具还要等
  // 窗口 + 用户发话 + 模型回合，比这久得多。
  const loginShellPathReady = applyLoginShellPath().then((report) => {
    if (report.applied) console.log(`[PATH] 补上登录 shell 的目录 ${report.added.length} 个`)
    return report
  }).catch(() => ({ applied: false, added: [] }))
  // 升级后立即修复历史 audit.log 的文件权限；不等待下一次工具调用。
  // 失败时保持 fail-closed 的写入行为，并避免读取或打印日志内容。
  if (!initializeSecurityStorage()) {
    console.warn('[Security] audit.log 权限初始化失败；审计写入将保持安全失败')
  }

  // 在任何窗口或原生菜单出现前锁定首屏语言，避免英文系统先闪中文再切换。
  const initialLocale = getLocaleState()
  await initializeMainI18n(initialLocale.locale)
  markStartup('i18n-ready')
  disposeLocaleListener = onLocaleChanged((state) => {
    void applyLocaleState(state)
  })
  app.on('browser-window-focus', () => { refreshSystemLocale() })

  // 窗口先建：它加载自己那几兆脚本要 0.2～0.3s，这段时间主进程正好把下面的初始化跑完。
  // 渲染层在这期间发来的调用由启动门拦在门口（startup-gate.ts），初始化完再放行。
  createWindow()
  markStartup('window-created')

  // 路径迁移（幂等）：必须在 initRoles 之前，顺序很重要 —
  //   1. 先把 agents/*.json（旧 templates）搬到 agent-templates/，腾出 agents/ 目录
  //   2. 再把 workspaces/ 搬到 agents/（现在目录已清空）
  //   3. 最后把 agent-templates/*.json 并入 agents/<id>/（统一身份第 5 段：模板就是 Pal）
  migrateLegacyTemplates()
  migrateLegacyWorkspaces()
  migrateTemplatesIntoPals()
  ensureAgentOutputsDirs()
  // 一次性清扫 artifact 磁盘垃圾：ephemeral 过程物 sidecar（todos-*/questions-*/goal-*.json，
  // 改为不落盘之前的历史遗留）+ 孪生 .txt 副本（缺 language 误落盘，与强类型文件字节相同）
  try {
    const gc = gcArtifactDebris()
    if (gc.removedEphemeral > 0 || gc.removedTwins > 0) {
      console.log(`[Artifact] 启动 GC：清理 ephemeral sidecar ${gc.removedEphemeral} 个，孪生 .txt ${gc.removedTwins} 个`)
    }
  } catch (err: any) {
    console.warn('[Artifact] 启动 GC 失败:', err?.message)
  }

  initRoles()
  markStartup('roles-ready')
  // 会话库和下面那条「PATH → 沙箱 → 技能」的链互不依赖，先起着，两路并行。
  // 它一就绪就开「数据门」：首屏要的角色表、会话列表这时就能给渲染层了，不用等沙箱。
  // 新会话默认进入 Pi JSONL；已有 JSON 会话继续原地读取，不做启动时批量改写。
  // 出现兼容问题时可用 OPENPIPAL_SESSION_STORE=legacy-json 整体回退新建路径。
  const conversationsReady = initializeConversationService({
    newSessionStorage: process.env.OPENPIPAL_SESSION_STORE?.trim().toLowerCase() === 'legacy-json'
      ? 'legacy-json'
      : 'pi-jsonl-v4'
  }).then(() => {
    markStartup('conversations-ready')
    openStartupGate('data')
  })
  // 沙箱用随包的 ripgrep（sandbox-manager.ts resolveBundledRipgrep），不再依赖 PATH 里有 rg；
  // 只有随包那份缺失才退回 PATH（`/opt/homebrew/bin/rg`，不在 launchd 那份里），找不到就整段
  // 降级成应用层安全模型。等 PATH 探针这一下是给这条退路留的：2026-08-25 实测双击启动的时间线，
  // 沙箱 0.386s 就跑完了，而 PATH 探针 0.554s 才回来 —— 不等，退路等于被无声地关掉。
  // 但也不能无限等：探针最坏要走到第二档，把首屏卡住十几秒比沙箱降级更糟，所以封顶 2s
  // （超时就维持今天的行为，不会更坏）。
  await Promise.race([loginShellPathReady, new Promise((r) => setTimeout(r, 2000))])
  markStartup('shell-path-ready')
  // 命令行工具名单的预热排在 PATH 补齐之后（否则双击启动时 node / npm / gh 全被探成没装）。
  // 探针超时也照样预热：那时 PATH 没补上，名单和以前一样，不会更坏。
  void loginShellPathReady
    .then(() => import('./cli-registry'))
    .then((m) => m.warmCliCache())
    .catch((e) => console.warn('[CLI] 预热失败:', e?.message))
  // 沙箱这一步加载模块要同步占住主线程近百毫秒：排在首屏数据送出去之后（最多等 400ms），
  // 免得渲染层来要角色表 / 会话列表时正好撞上、白等。第一秒里没人急着跑命令。
  await whenFirstScreenServed(400)
  markStartup('first-screen-served')
  await initSandbox() // OS 级沙箱（失败时 graceful fallback）——本地快，且 _enabled 门闩要求先于任何 bash 执行
  markStartup('sandbox-ready')
  // 技能/子 Agent 是首轮 prompt 的能力边界，必须先完成默认禁用配置迁移与扫描。
  // 若不等它就放行对话，极快的首轮对话会把“配置尚不存在”误当成全部启用——所以排在开「全门」之前
  // （窗口这时已经出来了，但发消息、跑工具这些调用还在启动门口等着，见 startup-gate.ts）。
  // 每类能力内部保持 preload → init；两类互不牵连地并行收敛。
  // 即使动态导入拒绝，另一类仍会就绪，并且最终会继续开门。
  await Promise.all([
    initializeOptionalStartupCapability('技能', preloadSkillEngine, initSkills),
    initializeOptionalStartupCapability('子 Agent ', preloadSubagentEngine, initSubagents)
  ])
  markStartup('skills-ready')
  await conversationsReady
  // 初始化到齐：给窗口接线、开门放行渲染层排队的其余调用
  wireWindow()
  createTray()
  openStartupGate('full')
  markStartup('gate-open')

  // MCP 连接 / HTTP server / 调度器不阻塞首屏，放后台跑。基础技能目录已在上方就绪；
  // MCP server 连接完成后再把其 suggested skills 合并进现有目录。
  void (async () => {
    // stdio MCP server 的命令常写成 `npx`，PATH 没补齐就直接连不上
    await loginShellPathReady
    // 启动头一两秒就退出时，退出清理可能已经跑完：这时再起 server / HTTP / 调度器就没人收了
    if (isQuitting) return
    // 本机接口先起，再连 MCP：以前排在 MCP 之后，自带的 server 里有一台慢，接口就跟着晚好几秒才有。
    // 另一个原因：应用的 server 启动时要知道「这个 App 的接口到底起没起来」——端口被另一个实例占着时
    // （第二个实例、别的程序），把地址和钥匙交给应用，它找到的就是别人。起不来就不交，应用那头只是用不了 Pal
    const httpServer = startHttpServer()
    const httpListening = await new Promise<boolean>((resolve) => {
      httpServer.once('listening', () => resolve(true))
      httpServer.once('error', () => resolve(false))
    })
    if (isQuitting) return
    setPluginServerEnvProvider((plugin) => (httpListening ? appServerEnv(plugin) : {}))
    // Pal 做的应用：后端包进沙箱、用自带的运行时起（别的插件原样）
    setPluginServerLauncher(builtAppLaunch)
    // 插件自带的 Pal 先落成目录：插件的 server 启动时要知道自己有没有 Pal 可用
    try { syncPluginPals() } catch (err) { console.warn('[Plugins] 插件自带的 Pal 对齐失败:', err) }
    await initMcpServers()
    if (isQuitting) return
    // MCP server 可能提供 suggested skills(resources 里的 skill:// URI),
    // 连接完成后重新扫描让它们并入 piSkills
    reloadSkills()
    initScheduler(() => mainWindow)
    // 团队任务：上次退出时没跑完的、汇报没送到主对话的，补记一笔（只记不跑）
    void import('./team-threads').then(({ recoverTeamThreads }) => recoverTeamThreads()).catch((err) => console.warn('[TeamThread] 启动补记失败:', err?.message))
  })().catch((err) => {
    console.error('[Startup] 后台初始化链失败:', err)
  })

  app.on('activate', () => {
    refreshSystemLocale()
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    } else if (mainWindow && !mainWindow.isVisible() && !windowRevealPending) {
      // 首帧还没画好的那一瞬间不抢着显示（会露出空窗口），等它自己露面
      revealMainWindow()
    }
  })
})

// macOS: 关窗只是隐藏，保持 app 常驻以便调度器继续跑 + Tray 可见
// 其他平台: 关窗仍然退出（Windows/Linux 通常期望这种行为）
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    isQuitting = true
    app.quit()
  }
})

// 真正退出时清理（Cmd+Q / Tray 菜单 / app.quit()）
app.on('before-quit', (e) => {
  if (quitCleanupFinished) return
  e.preventDefault()
  isQuitting = true
  if (quitCleanupStarted) return
  quitCleanupStarted = true

  void (async () => {
    console.log('[App] 开始退出清理...')
    disposeLocaleListener?.()
    disposeLocaleListener = null
    stopTracking()
    shutdownScheduler()
    // 先停语音输入与工具流，再等待 renderer 把最后一段逐字稿写入会话。
    // 这一步必须在会话 store drain 之前，否则退出时最后一句可能只留在内存。
    await shutdownDurableVoiceSession().catch((error) => {
      console.warn('[Voice] 退出前收口失败:', error)
    })
    // 会话追加写先于 MCP/沙箱退出完成；设置上限避免损坏磁盘或网络盘让应用永远退不掉。
    let drainTimer: NodeJS.Timeout | undefined
    await Promise.race([
      drainConversationService(),
      new Promise<void>((resolve) => {
        drainTimer = setTimeout(() => {
          console.warn('[Conversation] 退出前等待落盘超过 5 秒，继续其余清理')
          resolve()
        }, 5_000)
      })
    ]).catch((error) => console.warn('[Conversation] 退出落盘失败:', error))
    if (drainTimer) clearTimeout(drainTimer)
    // 正在写的记忆给它几秒收尾（写文件、修日期、重建索引）；只等不催，到点就继续退出
    await drainPendingExtraction(5_000).catch(() => undefined)
    await shutdownMcp()
    shutdownOAuth()
    await resetSandbox()
    quitCleanupFinished = true
    console.log('[App] 清理完成，退出')
    app.quit()
  })()
})

function createTray(): void {
  // 官方 mark 的 template 版（纯黑+透明,文件名 Template 结尾 → 自动适配菜单栏深浅色）
  // 重新生成: node scripts/render-tray-icon.cjs
  // Windows 用彩色 .ico（模板反色只有 macOS 做）——文件名由 platform-window.ts 决定
  const iconFile = trayIconFile()
  const iconPath = app.isPackaged
    ? join(process.resourcesPath, 'tray', iconFile)
    : join(__dirname, '../../resources/tray', iconFile)
  const icon = nativeImage.createFromPath(iconPath)
  // 图缺失时回落到旧的文字符号,保证 Tray 永远可见可点
  tray = new Tray(icon)
  if (icon.isEmpty()) tray.setTitle('◉')
  tray.setToolTip(tMain('shell.tray.tooltip'))

  const updateMenu = (): void => {
    // 当前置顶状态(screen-saver 层级 = true,normal 层级 = false)
    const isOnTop = mainWindow?.isAlwaysOnTop() ?? false
    const contextMenu = Menu.buildFromTemplate([
      {
        label: tMain('shell.tray.showMainWindow'),
        click: () => {
          if (!mainWindow || mainWindow.isDestroyed()) createWindow()
          else revealMainWindow()
        }
      },
      { type: 'separator' },
      {
        // 置顶开关(持久化到 config.alwaysOnTop)
        // 关 = 普通窗口层级,截图工具可自由选区;开 = screen-saver 覆盖 ClassIn 全屏
        label: tMain('shell.tray.alwaysOnTop'),
        type: 'checkbox',
        checked: isOnTop,
        click: () => applyAlwaysOnTop(!isOnTop)
      },
      { type: 'separator' },
      {
        label: tMain('shell.tray.runningInBackground'),
        enabled: false
      },
      { type: 'separator' },
      {
        label: tMain('shell.tray.quit'),
        click: () => {
          isQuitting = true
          app.quit()
        }
      }
    ])
    tray?.setContextMenu(contextMenu)
  }

  // 左键点击 → 显示/聚焦主窗口（macOS 习惯）
  tray.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
    } else if (mainWindow.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide()
    } else {
      revealMainWindow()
    }
  })

  updateMenu()
  refreshTrayMenu = updateMenu  // 让 applyAlwaysOnTop 能触发菜单刷新
}
