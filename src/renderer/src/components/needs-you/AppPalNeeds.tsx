import { useTranslation } from 'react-i18next'
import { useAppsStore } from '../../stores/appsStore'
import { offersSessionAllow } from '../../chat/needsYou'
import { PermissionCard } from './PermissionCard'

/**
 * 应用自己的 Pal 停下来等你点头。这张卡由这个 App 画（和对话里那张是同一张），不由应用画，也不交给应用回答——
 * 应用不能自己批准自己的 Pal。给了 plugin 就只摆那个插件的（应用页里用）；不给就摆全部（对话页里用：
 * 人不在应用页上时，至少在这里看得到有东西在等）。一次摆一件，其余的记个数。
 */
export function AppPalNeeds({ plugin }: { plugin?: string }) {
  const { t } = useTranslation()
  const requests = useAppsStore(s => s.palRequests)
  const apps = useAppsStore(s => s.apps)
  const respond = useAppsStore(s => s.respondPalRequest)
  const mine = plugin ? requests.filter(r => r.plugin === plugin) : requests
  const current = mine[0]
  if (!current) return null
  const appTitle = apps.find(a => a.pluginName === current.plugin)?.title || current.plugin
  return (
    <div data-testid="app-pal-needs" data-plugin={current.plugin} aria-live="polite">
      <PermissionCard
        key={current.requestId}
        request={current}
        who={t('artifacts.mcpApp.palOf', { app: appTitle })}
        more={mine.length > 1 ? t('chat.needsYou.more', { count: mine.length - 1 }) : undefined}
        sessionAllow={offersSessionAllow(current)}
        onRespond={(approved, forSession) => respond(current.requestId, approved, forSession)}
      />
    </div>
  )
}
