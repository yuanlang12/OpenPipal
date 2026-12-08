import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { AppWindow, Pin, PinOff } from 'lucide-react'
import { ItemIcon } from '../icon-mark/ItemIcon'
import { LIST_CARD, LIST_ROW } from '../SkillsHub'
import { Button, EmptyState } from '../ui'
import { useAppStore } from '../../stores/appStore'
import { useAppsStore, type McpAppItem } from '../../stores/appsStore'

/**
 * 插件页「应用」：所有带界面的 MCP 工具。声明了入口的能直接打开、能钉到左栏；
 * 没声明的只能在对话里让 AI 用（规范里入口是 server 自己声明的，宿主不替它开）。
 */
export function AppsList() {
  const { t } = useTranslation()
  const apps = useAppsStore(s => s.apps)
  const loaded = useAppsStore(s => s.loaded)
  const load = useAppsStore(s => s.load)
  const setPinned = useAppsStore(s => s.setPinned)
  const openAppPage = useAppStore(s => s.openAppPage)
  useEffect(() => { void load() }, [load])

  if (loaded && apps.length === 0) {
    return <EmptyState icon={<AppWindow />} title={t('toolsHub.apps.empty')} hint={t('toolsHub.apps.emptyHint')} />
  }
  const openable = apps.filter(a => a.entry)
  const chatOnly = apps.filter(a => !a.entry)

  const row = (app: McpAppItem) => (
    <div key={app.id} className={`flex items-center gap-3 px-4 py-3 ${LIST_ROW}`} data-testid="apps-row" data-app-id={app.id}>
      <ItemIcon icon={app.icon} seed={app.title} name={app.title} dim={app.status !== 'ready'} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`truncate text-sw-base font-medium ${app.status === 'ready' ? 'text-ink-primary' : 'text-ink-tertiary'}`}>{app.title}</span>
          <span className="truncate text-sw-sm text-ink-tertiary">{app.pluginName || app.serverName}</span>
          {app.status === 'offline' && <span className="sw-badge shrink-0">{t('toolsHub.all.notConnected')}</span>}
        </div>
        {app.description && <p className="mt-0.5 truncate text-sw-sm text-ink-tertiary">{app.description}</p>}
      </div>
      {app.entry && (
        <div className="flex shrink-0 items-center gap-1">
          <Button size="sm" variant="ghost" icon={app.pinned ? <PinOff /> : <Pin />} onClick={() => { void setPinned(app.id, !app.pinned) }} data-testid="apps-pin">
            {t(app.pinned ? 'artifacts.mcpApp.unpin' : 'artifacts.mcpApp.pin')}
          </Button>
          <Button size="sm" disabled={app.status === 'offline'} onClick={() => openAppPage(app.id)} data-testid="apps-open">{t('toolsHub.apps.open')}</Button>
        </div>
      )}
    </div>
  )

  return (
    <div className="space-y-5">
      {openable.length > 0 && <div className={LIST_CARD}>{openable.map(row)}</div>}
      {chatOnly.length > 0 && (
        <section className="space-y-2">
          <div className="px-1">
            <h2 className="text-sw-base font-medium text-ink-secondary">{t('toolsHub.apps.chatOnlyTitle')}</h2>
            <p className="mt-0.5 text-sw-sm text-ink-tertiary">{t('toolsHub.apps.chatOnlyHint')}</p>
          </div>
          <div className={LIST_CARD}>{chatOnly.map(row)}</div>
        </section>
      )}
    </div>
  )
}
