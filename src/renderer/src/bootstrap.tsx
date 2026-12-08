import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { PresenterView } from './components/PresenterView'
import { installWebApiShim, readRemoteToken } from './web-api-shim'
import { RemoteSignIn } from './components/RemoteSignIn'
import { initThemeOnLoad } from './stores/themeStore'
import { detectRendererPlatform, platformClassName } from './lib/platform'
import {
  getBrowserPreferredLanguages,
  initializeRendererI18n,
  resolveInitialLocaleState,
} from './i18n'
import { LocaleProvider } from './i18n/LocaleProvider'
import { resolveSystemLocale, type SupportedLocale } from '../../shared/i18n/contract'
import { fatalStartupText } from './i18n/fatalStartup'

// 启动时间线（渲染层这一半）：真机脚本读 performance 的 mark，和主进程 startup-timeline 那张表对着看。
// 这一行执行到时，应用的全部模块都已求值完（import 是提升的）。
performance.mark('op:entry')

// 环境检测：浏览器中没有 Electron preload bridge，安装 Web API shim
if (!window.api) {
  installWebApiShim()
}

// 平台类名挂在 <html> 上：Windows 专属样式（方角壳、自绘窗口按钮）据此出现；插件里是 platform-web
document.documentElement.classList.add(platformClassName(detectRendererPlatform()))

// 启动时立即应用主题(避免 :root 未注入 CSS variables 时的闪烁)
initThemeOnLoad()

// URL 查询参数分流：?view=presenter → PresenterView（独立小窗口），否则主 App
// 不用多入口/多 html，完全复用一套 Vite 配置（遵循"不重复造轮子"）
const params = new URLSearchParams(window.location.search)
const view = params.get('view')
let fatalLocale: SupportedLocale = resolveSystemLocale(getBrowserPreferredLanguages())

async function bootstrap(): Promise<void> {
  // 远程访问页还没进门：只摆输口令那一页，一个接口都不调（调了也是 401）
  const needsRemoteSignIn = (window as any).__OPENPIPAL_ENV__ === 'remote' && !readRemoteToken()
  let initialLocaleState = await resolveInitialLocaleState(needsRemoteSignIn ? undefined : {
    getLocaleState: window.api.getLocaleState,
  })
  fatalLocale = initialLocaleState.locale
  try {
    await initializeRendererI18n(initialLocaleState.locale)
  } catch (error) {
    // Bundled Simplified Chinese is the authoritative last-resort catalogue.
    // A locale bootstrap failure must not leave the application root blank.
    console.error('[Locale] renderer initialization failed, using bundled fallback:', error)
    initialLocaleState = { preference: 'system', locale: 'zh-CN' }
    await initializeRendererI18n('zh-CN')
  }

  performance.mark('op:i18n-ready')
  // 启动外壳只给主界面用（由 App 在数据到齐时原位接替）；口令页、演示小窗不是那个版面，直接撤掉
  if (needsRemoteSignIn || view === 'presenter') removeBootShell()
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <LocaleProvider initialState={initialLocaleState}>
        {needsRemoteSignIn ? <RemoteSignIn /> : view === 'presenter' ? <PresenterView /> : <App />}
      </LocaleProvider>
    </React.StrictMode>
  )
}

function removeBootShell(): void {
  document.getElementById('boot-shell')?.remove()
  document.documentElement.classList.remove('op-booting')
}

void bootstrap().catch((error) => {
  console.error('[Startup] renderer bootstrap failed:', error)
  removeBootShell()
  const root = document.getElementById('root')
  document.documentElement.lang = fatalLocale
  document.documentElement.dir = 'ltr'
  if (root) root.textContent = fatalStartupText(fatalLocale)
})
