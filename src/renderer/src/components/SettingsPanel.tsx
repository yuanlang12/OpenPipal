import { useEffect, useRef, useState } from 'react'
import { Cpu, Mic, Monitor, Brain, Info, Palette, Search, Plug, Cloud } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ModelSettings } from './ModelSettings'
import { VoiceSettings } from './VoiceSettings'
import { SearchSettings } from './SearchSettings'
import { CloudComputerSettings } from './CloudComputerSettings'
import { AppSettings } from './AppSettings'
import { AcpConnections } from './AcpConnections'
import { MemorySettings } from './MemorySettings'
import { AboutSection } from './AboutSection'
import { AppearanceSettings } from './AppearanceSettings'
import { useAppStore, type SettingsTab } from '../stores/appStore'


const TABS: { key: SettingsTab; icon: React.ReactNode }[] = [
  { key: 'appearance', icon: <Palette className="w-4 h-4 shrink-0" /> },
  { key: 'model', icon: <Cpu className="w-4 h-4 shrink-0" /> },
  { key: 'voice', icon: <Mic className="w-4 h-4 shrink-0" /> },
  { key: 'search', icon: <Search className="w-4 h-4 shrink-0" /> },
  { key: 'cloudComputer', icon: <Cloud className="w-4 h-4 shrink-0" /> },
  { key: 'apps', icon: <Monitor className="w-4 h-4 shrink-0" /> },
  { key: 'connections', icon: <Plug className="w-4 h-4 shrink-0" /> },
  { key: 'memory', icon: <Brain className="w-4 h-4 shrink-0" /> },
  { key: 'about', icon: <Info className="w-4 h-4 shrink-0" /> },
]

/** 右栏内容至少要有这么宽才并排放左栏；再窄，左栏收成顶上一排可横滑的标签 */
const MIN_CONTENT_WIDTH = 520
const NAV_WIDTH = 200

/** 模型页自己是左右两栏、两栏各自滚动，要占满整个高度；其余标签整页一起滚 */
const FILL_TABS = new Set<SettingsTab>(['model'])

export function SettingsPanel() {
  const { t } = useTranslation()
  const requestedTab = useAppStore(s => s.settingsTab)
  const clearSettingsTab = useAppStore(s => s.clearSettingsTab)
  const pendingUpdate = useAppStore(s => s.pendingUpdate)
  const [activeTab, setActiveTab] = useState<SettingsTab>(requestedTab ?? 'appearance')
  // 别处点「去设置」请求了某个标签：停过去，再把请求清掉，免得下次打开设置还跳到那儿
  useEffect(() => {
    if (!requestedTab) return
    setActiveTab(requestedTab)
    clearSettingsTab()
  }, [requestedTab, clearSettingsTab])

  const rootRef = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width ?? 0
      setNarrow(w > 0 && w < NAV_WIDTH + MIN_CONTENT_WIDTH)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 窄窗横排标签：从别处跳进来的标签可能在屏幕外，把它滚进来
  const activeTabRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (narrow) activeTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [narrow, activeTab])

  const fill = FILL_TABS.has(activeTab)

  const tabButton = (tab: (typeof TABS)[number]) => {
    const active = activeTab === tab.key
    return (
      <button
        key={tab.key}
        ref={active ? activeTabRef : undefined}
        type="button"
        onClick={() => setActiveTab(tab.key)}
        aria-current={active ? 'page' : undefined}
        className={`flex h-8 shrink-0 items-center gap-2.5 rounded-md px-2.5 text-sw-base transition-colors duration-fast ease-smooth focus-visible:outline-none focus-visible:shadow-[var(--op-focus-ring)] ${
          narrow ? 'whitespace-nowrap' : 'w-full text-left'
        } ${
          active
            ? 'bg-[var(--sw-list-active)] text-ink-primary'
            : 'text-ink-secondary hover:bg-[var(--sw-list-hover)] hover:text-ink-primary'
        }`}
      >
        {tab.icon}
        <span className={narrow ? '' : 'min-w-0 truncate'}>{t(`settings.tabs.${tab.key}`)}</span>
        {tab.key === 'about' && pendingUpdate && <span data-testid="settings-about-dot" className={`h-1.5 w-1.5 shrink-0 rounded-full bg-clay ${narrow ? '' : 'ml-auto'}`} />}
      </button>
    )
  }

  return (
    <div ref={rootRef} className={`flex h-full min-h-0 ${narrow ? 'flex-col' : ''}`}>
      {narrow ? (
        <nav
          aria-label={t('settings.title')}
          className="flex shrink-0 gap-1 overflow-x-auto border-b border-border-light px-3 py-2 [scrollbar-width:none]"
        >
          {TABS.map(tabButton)}
        </nav>
      ) : (
        <nav
          aria-label={t('settings.title')}
          className="flex shrink-0 flex-col overflow-y-auto border-r border-border-light px-3 py-5"
          style={{ width: NAV_WIDTH }}
        >
          <h2 className="op-section-label mb-2 px-2.5">{t('settings.title')}</h2>
          <div className="space-y-0.5">{TABS.map(tabButton)}</div>
        </nav>
      )}

      {/* 右栏：自己滚动；内容最宽 720，页头和其它一级页面同一个样子 */}
      <div className={`op-page min-w-0 ${fill ? 'overflow-hidden' : ''}`}>
        <div className={`op-page-inner ${fill ? 'flex h-full flex-col pb-5' : ''}`} style={{ maxWidth: 720 }}>
          {activeTab === 'appearance' && <AppearanceSettings />}
          {activeTab === 'model' && <ModelSettings />}
          {activeTab === 'voice' && <VoiceSettings />}
          {activeTab === 'search' && <SearchSettings />}
          {activeTab === 'cloudComputer' && <CloudComputerSettings />}
          {activeTab === 'apps' && <AppSettings />}
          {activeTab === 'connections' && <AcpConnections />}
          {activeTab === 'memory' && <MemorySettings />}
          {activeTab === 'about' && <AboutSection />}
        </div>
      </div>
    </div>
  )
}
