import { useEffect, useRef, useState } from 'react'
import { RefreshCw, ExternalLink, ArrowLeft, ArrowRight, Globe } from 'lucide-react'
import { useTranslation } from 'react-i18next'

interface PreviewTabProps {
  url?: string
  srcdoc?: string
  title?: string
}

/** 地址栏里输的东西 → 要打开的网址；不像网址的返回 null（不替用户去搜） */
export function addressToUrl(input: string): string | null {
  const value = input.trim()
  if (!value || /\s/.test(value)) return null
  if (/^https?:\/\//i.test(value)) return value
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[^:/]+:\d+(\/|$)/.test(value)) return null
  return /^(localhost|[^/]+\.[^/]+|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/.*)?$/i.test(value) ? `${/^localhost|^\d/.test(value) ? 'http' : 'https'}://${value}` : null
}

/**
 * 通用预览 tab。
 *
 * 双轨渲染：
 *   - url（外部网页）→ Electron <webview>。独立 Chromium 进程，绕开 iframe 受
 *     X-Frame-Options 限制，支持 YouTube/B站/X 等反内嵌站点。
 *   - srcdoc（直接喂 HTML 字符串）→ 仍用 iframe + srcDoc。AI 自家产生的轻量
 *     内容用 iframe 沙盒更合适，不需要 webview 的重武器。sandbox 绝不能加
 *     allow-same-origin：srcdoc 帧加了它就与宿主同源，帧内脚本可经 parent
 *     摸到 preload 暴露的 window.api。
 *
 * webview 共享 partition='persist:openpipal-browser' → 多个 tab 共用 cookie/登录态。
 * 多 tab 并存时，每个实例独立挂载，display 切换不卸载保留状态。
 *
 * url 和 srcdoc 都没有 = 用户从「+」开的一页空白浏览器：地址栏可以输网址（只认 http / https，
 * 没写协议的补 https://）。网页模式下地址栏同样能改，回车就跳过去。
 */
export function PreviewTab({ url: givenUrl, srcdoc, title }: PreviewTabProps) {
  const { t } = useTranslation()
  const [reloadKey, setReloadKey] = useState(0)
  const [loading, setLoading] = useState(false)
  const [canBack, setCanBack] = useState(false)
  const [canForward, setCanForward] = useState(false)
  // 空白浏览器里第一次输的网址（之后的跳转交给 webview 自己）
  const [typedUrl, setTypedUrl] = useState<string | undefined>(undefined)
  const url = givenUrl || typedUrl
  const [currentUrl, setCurrentUrl] = useState(url)
  const [address, setAddress] = useState<string | null>(null)
  const webviewRef = useRef<any>(null)

  const isWebView = !!url && !srcdoc
  const isBlank = !url && !srcdoc
  const navigate = (): void => {
    const next = addressToUrl(address ?? '')
    if (!next) return
    setAddress(null)
    if (isWebView && webviewRef.current?.loadURL) void webviewRef.current.loadURL(next).catch(() => undefined)
    else { setTypedUrl(next); setCurrentUrl(next) }
  }

  useEffect(() => {
    if (!isWebView) return
    const wv = webviewRef.current
    if (!wv) return

    const onStart = (): void => setLoading(true)
    const onStop = (): void => {
      setLoading(false)
      try {
        setCanBack(wv.canGoBack?.() ?? false)
        setCanForward(wv.canGoForward?.() ?? false)
        setCurrentUrl(wv.getURL?.() || url)
      } catch { /* ignore */ }
    }
    const onFail = (e: any): void => {
      setLoading(false)
      // -3 = ABORTED（用户取消导航），不算真错误
      if (e?.errorCode !== -3) console.warn('[PreviewTab] webview 加载失败:', e?.errorCode, e?.errorDescription)
    }

    wv.addEventListener('did-start-loading', onStart)
    wv.addEventListener('did-stop-loading', onStop)
    wv.addEventListener('did-fail-load', onFail)
    return () => {
      wv.removeEventListener('did-start-loading', onStart)
      wv.removeEventListener('did-stop-loading', onStop)
      wv.removeEventListener('did-fail-load', onFail)
    }
  }, [isWebView, reloadKey, url])

  const handleReload = (): void => {
    if (isWebView && webviewRef.current?.reload) webviewRef.current.reload()
    else setReloadKey(k => k + 1)
  }
  const handleBack = (): void => { if (canBack) webviewRef.current?.goBack?.() }
  const handleForward = (): void => { if (canForward) webviewRef.current?.goForward?.() }
  const handleOpen = (): void => {
    const target = currentUrl || url
    if (!target) return
    // 本机的网页成果：交给系统默认程序的是文件路径，不是 file:// 地址
    const local = /^file:\/\//i.test(target)
    let path = target
    if (local) { try { path = decodeURIComponent(target.replace(/^file:\/\//i, '').replace(/[?#].*$/, '')) } catch { path = target.replace(/^file:\/\//i, '') } }
    ;(window as any).api?.openFile?.(path)
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="h-8 shrink-0 flex items-center gap-1 px-2 border-b border-surface-100 bg-surface-0 dark:bg-surface-50">
        {isWebView && (
          <>
            <button onClick={handleBack} disabled={!canBack} className="h-6 w-6 flex items-center justify-center rounded text-surface-500 hover:bg-surface-100 disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent" title={t('shell.workspace.preview.back')}>
              <ArrowLeft size={12} />
            </button>
            <button onClick={handleForward} disabled={!canForward} className="h-6 w-6 flex items-center justify-center rounded text-surface-500 hover:bg-surface-100 disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent" title={t('shell.workspace.preview.forward')}>
              <ArrowRight size={12} />
            </button>
          </>
        )}
        {isWebView || isBlank ? (
          <input
            value={address ?? (currentUrl || '')}
            onChange={(e) => setAddress(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => setAddress(null)}
            onKeyDown={(e) => { if (e.key === 'Enter') navigate(); if (e.key === 'Escape') { setAddress(null); e.currentTarget.blur() } }}
            placeholder={t('shell.workspace.preview.addressPlaceholder')}
            autoFocus={isBlank}
            spellCheck={false}
            data-testid="workspace-browser-address"
            className="min-w-0 flex-1 h-6 px-2 rounded-md bg-transparent text-sw-sm text-ink-secondary placeholder:text-ink-tertiary hover:bg-surface-50 focus:bg-surface-50 focus:text-ink-primary focus:outline-none"
            title={currentUrl || title}
          />
        ) : (
          <span className="text-sw-sm text-surface-600 truncate flex-1 px-1" title={currentUrl || title}>
            {loading ? t('shell.workspace.preview.loading') : (title || currentUrl || `(${t('shell.workspace.preview.fallback')})`)}
          </span>
        )}
        <button onClick={handleReload} className="h-6 px-1.5 rounded flex items-center gap-1 text-sw-xs text-surface-500 hover:bg-surface-100" title={t('shell.workspace.preview.reload')}>
          <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
        </button>
        {(currentUrl || url) && (
          <button onClick={handleOpen} className="h-6 px-1.5 rounded flex items-center gap-1 text-sw-xs text-surface-500 hover:bg-surface-100" title={t('shell.workspace.preview.openExternal')}>
            <ExternalLink size={11} />
          </button>
        )}
      </div>
      {isBlank ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 text-ink-tertiary" data-testid="workspace-browser-blank">
          <Globe className="h-7 w-7 opacity-70" strokeWidth={1.5} />
          <p className="text-sw-sm">{t('shell.workspace.preview.blankHint')}</p>
        </div>
      ) : isWebView ? (
        <webview
          ref={webviewRef}
          key={reloadKey}
          src={url}
          // 本机的网页成果单独一个不落盘的会话：它是 AI 写的文件，不该带着你在内置浏览器里登录过的网站身份
          partition={/^file:/i.test(url || '') ? 'openpipal-local-preview' : 'persist:openpipal-browser'}
          className="flex-1 w-full bg-surface-0"
          style={{ display: 'flex' }}
          {...({ allowpopups: 'true' } as any)}
        />
      ) : (
        <iframe
          key={reloadKey}
          src={url}
          srcDoc={srcdoc}
          className="flex-1 w-full border-0 bg-surface-0"
          title={title || t('shell.workspace.preview.fallback')}
          sandbox="allow-scripts allow-forms"
        />
      )}
    </div>
  )
}
