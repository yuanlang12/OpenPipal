import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Pin, PinOff, RotateCw, X } from 'lucide-react'
import { APP_KEEP_ALIVE, useAppStore } from '../stores/appStore'
import { useAppsStore } from '../stores/appsStore'
import { dropPageAppContext } from '../stores/pageAppContext'
import { McpAppPreview, type McpAppLateResult, type McpAppPreviewHandle } from './artifacts/McpAppPreview'
import { AppIcon } from './AppIcon'
import { AppPalNeeds } from './needs-you/AppPalNeeds'
import { Button, EmptyState, IconButton } from './ui'

type OpenState =
  | { kind: 'idle' }
  | { kind: 'waiting' }
  | { kind: 'confirm'; reason: string }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; shell: any; pending: Promise<McpAppLateResult>; run: number }

/**
 * 主区里开着的应用页。开过没关的都留着（藏起来而已），所以从对话切过去、再切回来，应用还是刚才那样，不重新加载。
 * 留几个见 APP_KEEP_ALIVE；多出来的由那一页自己先打招呼再关。
 */
export function AppPagesHost() {
  const alive = useAppStore(s => s.aliveAppIds)
  const activeView = useAppStore(s => s.activeView)
  const activeAppId = useAppStore(s => s.activeAppId)
  // 应用列表和「应用的 Pal 在等你点头」的订阅都挂在第一次拉列表上：挂靠的窄窗口里没有左栏，由这里兜底拉一次
  useEffect(() => { void useAppsStore.getState().load() }, [])
  return (
    <>
      {alive.map((id, index) => (
        <AppPage key={id} appId={id} visible={activeView === 'app' && activeAppId === id} evict={index >= APP_KEEP_ALIVE} />
      ))}
    </>
  )
}

/**
 * 整页打开一个应用：不经 AI，用空参数调它声明的入口工具，界面铺满主区。
 * 渲染与对话里的卡片是同一个 McpAppPreview（只是不画卡片那条标题栏）。
 *
 * 界面的壳是连接时就拉好的，所以先把它挂出来、入口工具同时在后面跑：慢的服务上用户先看到的是应用自己的加载态。
 * 这里没有对话：应用要执行需确认的操作时，确认框由宿主画在界面外面。
 */
function AppPage({ appId, visible, evict }: { appId: string; visible: boolean; evict: boolean }) {
  const { t } = useTranslation()
  const app = useAppsStore(s => s.apps.find(a => a.id === appId))
  const loadApps = useAppsStore(s => s.load)
  const setPinned = useAppsStore(s => s.setPinned)
  const closeAppPage = useAppStore(s => s.closeAppPage)
  const [state, setState] = useState<OpenState>({ kind: 'idle' })
  const control = useRef<McpAppPreviewHandle | null>(null)
  // 每开一次 +1：上一次还没回来的异步结果回来时对不上号，就不再动界面
  const run = useRef(0)
  const status = app?.status
  const liveBinding = app?.status === 'ready' ? app.serverBinding : ''

  const start = useCallback(async (userConfirmed: boolean) => {
    const mine = ++run.current
    const api = window.api as any
    const fail = (message: string): void => { if (run.current === mine) setState({ kind: 'error', message }) }
    const prepared = await api.prepareMcpApp?.(appId).catch((err: any) => ({ ok: false, error: String(err?.message || err) }))
    if (run.current !== mine) return
    if (!prepared?.ok || !prepared.shell) {
      // 启动时服务还在一台台连：等它连上自己再开，不报错
      if (useAppsStore.getState().apps.find(a => a.id === appId)?.status === 'connecting') setState({ kind: 'waiting' })
      else fail(prepared?.error || '')
      return
    }
    if (prepared.needsConfirmation && !userConfirmed) {
      setState({ kind: 'confirm', reason: prepared.reason || '' })
      return
    }
    const shell = prepared.shell
    const pending: Promise<McpAppLateResult> = api.openMcpApp(appId, shell.serverBinding, userConfirmed)
      .catch((err: any) => ({ ok: false, error: String(err?.message || err) }))
      .then((res: any) => {
        if (run.current !== mine) return null
        if (res?.ok) return { content: res.content, structuredContent: res.structuredContent, isError: res.isError }
        if (res?.stale) void start(userConfirmed)
        else if (res?.needsConfirmation) setState({ kind: 'confirm', reason: res.error || '' })
        else fail(res?.error || '')
        return null
      })
    setState({ kind: 'ready', shell, pending, run: mine })
  }, [appId])

  useEffect(() => {
    void loadApps()
    void start(false)
    return () => {
      run.current += 1
      dropPageAppContext(appId)
    }
  }, [appId, loadApps, start])

  // 服务连上了 / 重连了（连接身份变了）：等着的、报错的那一页自己再开一次；开着的那一页手里是上一条连接，也重开。
  // 只在身份「变」的那一下动一次——按「对不上就重开」写的话，列表晚到一步就会一直重开
  const stateRef = useRef(state)
  stateRef.current = state
  const seenBinding = useRef(liveBinding)
  useEffect(() => {
    const before = seenBinding.current
    seenBinding.current = liveBinding
    if (!liveBinding || before === liveBinding) return
    const now = stateRef.current
    if (now.kind === 'waiting' || now.kind === 'error' || (now.kind === 'ready' && now.shell.serverBinding !== liveBinding)) void start(false)
  }, [liveBinding, start])
  useEffect(() => {
    if (state.kind === 'waiting' && status === 'offline') setState({ kind: 'error', message: app?.problem || '' })
  }, [state.kind, status, app?.problem])

  /** 关掉界面前先打招呼（规范的 ui/resource-teardown），等它答复或超时 */
  const farewell = useCallback(async () => { await control.current?.teardown() }, [])
  const reopen = useCallback(async () => { await farewell(); void start(false) }, [farewell, start])
  const close = useCallback(async () => { await farewell(); closeAppPage(appId) }, [farewell, closeAppPage, appId])
  useEffect(() => { if (evict) void close() }, [evict, close])

  const title = app?.title || (state.kind === 'ready' ? state.shell.title : '') || appId.split('::').pop() || ''
  const offline = status === 'offline'

  return (
    <div
      className={visible ? 'relative flex-1 min-w-0 min-h-0 flex flex-col bg-surface-0' : 'hidden'}
      data-testid="app-page" data-app-id={appId} data-visible={visible ? 'true' : 'false'}
    >
      <header className="shrink-0 h-10 px-4 flex items-center gap-2 border-b border-border">
        <AppIcon app={{ title, icon: app?.icon }} />
        <h1 className="min-w-0 truncate text-sw-base font-medium text-ink-primary" data-testid="app-page-title">{title}</h1>
        {app && <span className="min-w-0 truncate text-sw-sm text-ink-tertiary">{app.pluginName || app.serverName}</span>}
        <div className="ml-auto flex items-center gap-1">
          {app?.entry && (
            <Button
              size="sm"
              variant="ghost"
              data-testid="app-page-pin"
              icon={app.pinned ? <PinOff /> : <Pin />}
              onClick={() => { void setPinned(app.id, !app.pinned) }}
            >
              {t(app.pinned ? 'artifacts.mcpApp.unpin' : 'artifacts.mcpApp.pin')}
            </Button>
          )}
          <IconButton size="sm" label={t('artifacts.mcpApp.reopen')} icon={<RotateCw />} onClick={() => { void reopen() }} data-testid="app-page-reopen" />
          <IconButton size="sm" label={t('artifacts.mcpApp.close')} icon={<X />} onClick={() => { void close() }} data-testid="app-page-close" />
        </div>
      </header>

      {state.kind === 'waiting' && (
        <div className="flex-1 flex items-center justify-center text-sw-sm text-ink-tertiary" data-testid="app-page-waiting">
          {t('artifacts.mcpApp.connecting')}
        </div>
      )}
      {state.kind === 'error' && (
        <div className="flex-1 flex items-center justify-center">
          <EmptyState
            title={t(offline ? 'artifacts.mcpApp.offline' : 'artifacts.mcpApp.openFailed')}
            hint={offline ? (app?.problem || t('artifacts.mcpApp.offlineHint')) : state.message}
            action={(
              <div className="flex gap-2">
                <Button size="sm" onClick={() => useAppStore.getState().openToolsHub('tools')}>{t('artifacts.mcpApp.manageServer')}</Button>
                <Button size="sm" variant="primary" data-testid="app-page-retry" onClick={() => { void start(false) }}>{t('artifacts.mcpApp.reopen')}</Button>
              </div>
            )}
          />
        </div>
      )}
      {state.kind === 'confirm' && (
        <div className="flex-1 flex items-center justify-center">
          <EmptyState
            title={t('artifacts.mcpApp.openConfirmTitle', { title })}
            hint={t('artifacts.mcpApp.toolConfirmDestructive')}
            action={(
              <div className="flex gap-2">
                <Button size="sm" onClick={() => closeAppPage(appId)}>{t('common.actions.cancel')}</Button>
                <Button size="sm" variant="primary" data-testid="app-page-confirm" onClick={() => { void start(true) }}>
                  {t('artifacts.mcpApp.openConfirmAllow')}
                </Button>
              </div>
            )}
          />
        </div>
      )}
      {/* 这个应用的 Pal 等你点头：钉在页面底部，由这个 App 画在应用界面外面 */}
      {app?.pluginName && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center px-5 pb-5">
          <div className="pointer-events-auto w-full max-w-[640px]"><AppPalNeeds plugin={app.pluginName} /></div>
        </div>
      )}
      {state.kind === 'ready' && (
        <div className="flex-1 min-h-0 flex flex-col">
          <McpAppPreview
            key={state.run}
            payload={state.shell}
            pendingResult={state.pending}
            chrome="page"
            autoSize={false}
            visible={visible}
            controlRef={control}
            onRequestClose={() => { void close() }}
          />
        </div>
      )}
    </div>
  )
}
