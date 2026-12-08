import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Search } from 'lucide-react'
import { EmptyState } from '../ui'
import { useAppStore, type ToolsHubTab } from '../../stores/appStore'
import { useAppsStore, type McpAppItem } from '../../stores/appsStore'
import { useHookStore } from '../../stores/hookStore'
import { resolveCliToolDisplay } from '../../i18n/cliToolDisplay'
import { LOCAL_RULES_PLUGIN } from '../../../../shared/hook-contract'
import type { IconGlyph, IconHue } from '../../../../shared/icon-mark'
import { BUILTIN_CLI_ICONS, BUILTIN_SKILL_ICONS } from '../../../../shared/icon-mark-builtins'
import { ItemIcon } from '../icon-mark/ItemIcon'

/**
 * 插件页「全部」下面的清单：你添加的在最上面，随 App 自带的按类型一组一组摆出来（不再收在折叠里）。
 * 两栏、不描边的行：左边一个图标（规范见 shared/icon-mark.ts）、名字、一行说明，右边一点状态。
 * 只是把各类型现有的清单换个看法——数据还是各自原来的接口，管理（添加、授权、删除）还在各自的筛选里，
 * 点一行就跳到它那一类。插件包自己的那几行（开关、删除）由调用方传进来，因为它们的管理就在「全部」里。
 */

type Kind = 'app' | 'skill' | 'tool' | 'rule'

interface Row {
  key: string
  kind: Kind
  name: string
  description?: string
  /** 行尾那点灰字：几个工具、版本号、没装、关着 */
  status?: string
  off?: boolean
  builtIn: boolean
  /** 是应用的话带着它：画它自己的图标 */
  app?: McpAppItem
  /** 官方给它配的图形；没配的画名字的第一个字 */
  glyph?: IconGlyph
  hue?: IconHue
}

const KIND_TARGET: Record<Kind, ToolsHubTab> = { app: 'apps', skill: 'skills', tool: 'tools', rule: 'rules' }
const BUILT_IN_ORDER: Kind[] = ['app', 'tool', 'skill']

/** 两栏：按容器宽度自己排列数（960 宽两栏、挂靠 400 一栏），不跟视口断点走——左栏开合时内容宽度会变 */
const HUB_GRID = 'grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-x-10'

/**
 * 清单里的一行：图标（见 ItemIcon）、名字、一行说明、行尾一点状态。
 * 给了 onClick 整行就是一个按钮；没给（行里自己带着开关、删除）就只是一行。
 */
export function HubRow({ kind, name, nameTitle, seed, icon, glyph, hue, kinds = [], detail, detailTitle, warning, off, trailing, onClick }: {
  kind: string
  name: string
  nameTitle?: string
  /** 散列颜色用的那个不变的 id（和各分页里同一样东西用的一致，见 ItemIcon） */
  seed: string
  icon?: string
  glyph?: IconGlyph
  hue?: IconHue
  /** 名字后面那几个灰字：它是应用、技能、工具还是规则 */
  kinds?: string[]
  detail?: string
  detailTitle?: string
  /** 要留意的事（装进来时跳过了什么）：说明下面另起一行，不顶掉说明 */
  warning?: string
  off?: boolean
  trailing?: ReactNode
  onClick?: () => void
}) {
  const body = (
    <>
      <ItemIcon icon={icon} glyph={glyph} hue={hue} seed={seed} name={name} size={32} dim={off} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className={`truncate text-sw-base font-medium ${off ? 'text-ink-tertiary' : 'text-ink-primary'}`} title={nameTitle ?? name} data-testid="hub-row-name">{name}</span>
          {kinds.map(label => <span key={label} className="shrink-0 text-sw-sm text-ink-tertiary" data-testid="hub-row-kind">{label}</span>)}
        </span>
        {detail && <span className="mt-0.5 block truncate text-sw-sm text-ink-secondary" title={detailTitle ?? detail}>{detail}</span>}
        {warning && <span className="mt-0.5 block truncate text-sw-sm text-warning" title={warning} data-testid="hub-row-warning">{warning}</span>}
      </span>
      {trailing}
    </>
  )
  const shape = '-mx-3 flex min-w-0 items-center gap-3 rounded-lg px-3 py-3 text-left'
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      data-testid="hub-row" data-kind={kind}
      className={`${shape} transition-colors hover:bg-[var(--sw-list-hover)] focus-visible:outline-none focus-visible:[box-shadow:var(--op-focus-ring)]`}
    >
      {body}
    </button>
  ) : (
    <div data-testid="hub-row" data-kind={kind} className={shape}>{body}</div>
  )
}

export function HubItemsList({ bundles, query = '' }: {
  /** 插件包的那几行；text 是拿来搜索的那几个字 */
  bundles: Array<{ key: string; text: string; node: ReactNode }>
  query?: string
}) {
  const { t } = useTranslation()
  const setTab = useAppStore(s => s.setToolsHubTab)
  const apps = useAppsStore(s => s.apps)
  const loadApps = useAppsStore(s => s.load)
  const rules = useHookStore(s => s.entries)
  const refreshRules = useHookStore(s => s.refresh)
  const [servers, setServers] = useState<any[]>([])
  const [clis, setClis] = useState<any[]>([])
  const [skills, setSkills] = useState<any[]>([])
  // 三份清单回来的快慢不一样（命令行工具要挨个问版本）：等齐了一起摆，不然后到的那一组会把下面的往下顶
  const [ready, setReady] = useState(false)

  useEffect(() => {
    void loadApps()
    void refreshRules()
    void Promise.allSettled([
      window.api.listMcpServers?.().then((list: any) => setServers(Array.isArray(list) ? list : [])),
      (window.api as any).listCliTools?.().then((list: any) => setClis(Array.isArray(list) ? list : [])),
      window.api.listSkills?.().then((list: any) => setSkills(Array.isArray(list) ? list : []))
    ]).then(() => setReady(true))
    const unsub = (window.api as any).onMcpServersUpdated?.((status: any[]) => setServers(Array.isArray(status) ? status : []))
    return () => { if (typeof unsub === 'function') unsub() }
  }, [loadApps, refreshRules])

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    for (const s of servers) {
      if (s.pluginName) continue // 插件包里的，算在那个包上（插件服务器的 pluginName 不在 listMcpServers 的类型里，但运行时带着）
      const status = s.connected ? t('toolsHub.all.toolCount', { count: s.toolCount }) : t('toolsHub.all.notConnected')
      // 这台服务器带着应用：一个应用一张，用应用自己的名字和图标（和左栏、「应用」里是同一个叫法）
      const serverApps = s.connected ? apps.filter(a => a.serverName === s.name && a.status === 'ready') : []
      for (const app of serverApps) {
        out.push({ key: `app:${app.id}`, kind: 'app', name: app.title, description: app.description, status: s.name, builtIn: !!s.builtIn, app })
      }
      if (serverApps.length === 0) {
        out.push({ key: `server:${s.name}`, kind: 'tool', name: s.name, status, off: !s.connected, builtIn: !!s.builtIn, ...(s.icon ? { app: { title: s.name, icon: s.icon } as McpAppItem } : {}) })
      }
    }
    for (const c of clis) {
      // 自带的那批命令行工具，名字和说明跟着界面语言走
      const display = resolveCliToolDisplay(c, key => t(key))
      const missing = c.installed === false
      out.push({
        key: `cli:${c.command}`, kind: 'tool', name: display.name || c.command, description: display.description,
        // 各家 --version 打出来的是一整句（「git version 2.54.0 (Apple Git-1…」）：行尾只留版本号
        status: missing ? t('toolsHub.all.notInstalled') : String(c.version ?? '').match(/\d+(?:\.\d+)+/)?.[0],
        builtIn: !!c.builtIn, off: missing, ...BUILTIN_CLI_ICONS[c.command]
      })
    }
    for (const sk of skills) {
      const origin = sk.source || (sk.builtIn ? 'builtin' : sk.pluginName ? 'plugin' : sk.mcpServer ? 'mcp' : 'user')
      if (origin === 'plugin' || origin === 'mcp') continue // 跟着插件包 / 服务器走
      const off = sk.enabled === false
      out.push({ key: `skill:${sk.name}`, kind: 'skill', name: sk.name, description: sk.description, status: off ? t('toolsHub.all.turnedOff') : undefined, builtIn: origin === 'builtin', off, ...(origin === 'builtin' ? BUILTIN_SKILL_ICONS[sk.name] : {}) })
    }
    for (const r of rules) {
      if (r.source.kind === 'plugin' && r.source.id !== LOCAL_RULES_PLUGIN) continue
      const off = r.status === 'off'
      out.push({ key: `rule:${r.id}`, kind: 'rule', name: r.description || r.file.split(/[\\/]/).pop() || r.id, status: off ? t('toolsHub.all.turnedOff') : undefined, builtIn: false, off, glyph: 'shield' })
    }
    // 能用的排前面，没装 / 关着的排后面；同一档里按名字
    return out.sort((a, b) => Number(!!a.off) - Number(!!b.off) || a.name.localeCompare(b.name))
  }, [servers, clis, skills, rules, apps, t])

  const q = query.trim().toLowerCase()
  const matches = (text: string): boolean => !q || text.toLowerCase().includes(q)
  const shown = rows.filter(r => matches(`${r.name} ${r.description ?? ''}`))
  const shownBundles = bundles.filter(b => matches(b.text))
  const mine = shown.filter(r => !r.builtIn)
  const builtInSections = BUILT_IN_ORDER
    .map(kind => ({ kind, rows: shown.filter(r => r.builtIn && r.kind === kind) }))
    .filter(section => section.rows.length > 0)
  const mineCount = shownBundles.length + mine.length

  const renderRow = (row: Row, showKind: boolean) => (
    <HubRow
      key={row.key}
      kind={row.kind}
      name={row.name}
      seed={row.app ? row.app.title : row.key}
      icon={row.app?.icon}
      glyph={row.glyph}
      hue={row.hue}
      kinds={showKind ? [t(`toolsHub.all.kind.${row.kind}`)] : []}
      detail={row.description}
      off={row.off}
      trailing={row.status && <span className="max-w-[40%] shrink-0 truncate text-sw-sm text-ink-tertiary" title={row.status}>{row.status}</span>}
      onClick={() => setTab(KIND_TARGET[row.kind])}
    />
  )
  const heading = (title: string, count: number) => (
    <h2 className="mb-1 flex items-baseline gap-2 text-sw-lg font-semibold text-ink-primary">
      {title}
      <span className="text-sw-sm font-normal text-ink-tertiary">{count}</span>
    </h2>
  )

  if (!ready) return <p className="py-10 text-center text-sw-sm text-ink-tertiary" data-testid="hub-loading">{t('common.status.loading')}</p>
  if (q && mineCount === 0 && builtInSections.length === 0) {
    return (
      <div data-testid="hub-items">
        <EmptyState icon={<Search />} title={t('toolsHub.all.searchEmpty')} />
      </div>
    )
  }

  return (
    <div className="space-y-8" data-testid="hub-items">
      {/* 搜索时没有自己的东西命中，这一组整个不出现；没在搜索时空着也留着，说清楚从哪加 */}
      {(mineCount > 0 || !q) && (
        <section data-testid="hub-section" data-section="mine">
          {heading(t('toolsHub.all.mine'), mineCount)}
          {mineCount === 0 ? (
            <p className="text-sw-sm text-ink-tertiary">{t('toolsHub.all.empty')}</p>
          ) : (
            <div className={HUB_GRID}>
              {shownBundles.map(b => <div key={b.key} className="contents">{b.node}</div>)}
              {mine.map(row => renderRow(row, true))}
            </div>
          )}
        </section>
      )}
      {builtInSections.map(section => (
        <section key={section.kind} data-testid="hub-section" data-section={`builtin:${section.kind}`}>
          {heading(t(`toolsHub.all.builtIn.${section.kind}`), section.rows.length)}
          <div className={HUB_GRID}>{section.rows.map(row => renderRow(row, false))}</div>
        </section>
      ))}
    </div>
  )
}
