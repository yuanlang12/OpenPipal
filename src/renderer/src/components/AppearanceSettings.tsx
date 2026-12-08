/**
 * AppearanceSettings — 外观设置(对照 Codex codex-theme-v1 协议)
 *
 * 提供:主题模式切换 / 强调色 / 背景 / 前景 / 对比度 / 字体 / 半透明侧边栏 /
 *      Diff 颜色 / UI 字号 / 减少动效 / 复制主题字符串 / 导入主题字符串 / 重置默认
 *
 * 常用的（语言、主题、字号、阅读密度、动效）摆在上面；配色种子、字体、主题字符串
 * 是少数人才动的，收进默认折起的「自定义配色」——能力一项不少，只是不再一进来就铺满一屏。
 */
import { useState, useRef } from 'react'
import { Copy, Check, RotateCcw, AlertCircle, ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useAppStore, ThemeMode } from '../stores/appStore'
import { useThemeStore } from '../stores/themeStore'
import { DEFAULT_THEME, CHAT_DENSITY_TOKENS } from '../lib/theme'
import type { ChatDensity, OpenPipalThemeVariant, ThemeVariantKey } from '../types/theme'
import type { LocalePreference } from '../../../shared/i18n/contract'
import { resolveSystemLocale } from '../../../shared/i18n/contract'
import { getBrowserPreferredLanguages } from '../i18n'
import { AnchoredMenu } from './shared/AnchoredMenu'
import { useLocale } from '../i18n/LocaleProvider'
import { Button, Collapse, PageHeader } from './ui'
import { Segmented, SettingGroup, SettingRow, Switch } from './settingsControls'

const THEME_MODE_OPTIONS: { value: ThemeMode; labelKey: string }[] = [
  { value: 'light', labelKey: 'settings.appearance.theme.modes.light' },
  { value: 'dark', labelKey: 'settings.appearance.theme.modes.dark' },
  { value: 'system', labelKey: 'settings.appearance.theme.modes.system' },
]

const UI_FONT_PRESETS = [
  'DM Sans',
  'Inter',
  'PingFang SC',
  '-apple-system',
  'Helvetica Neue',
  'SF Pro Text',
  '方正悠宋',
]

const MONO_FONT_PRESETS = [
  'SF Mono',
  'JetBrains Mono',
  'Fira Code',
  'Menlo',
  'Cascadia Code',
  'Consolas',
]

const REDUCED_MOTION_OPTIONS: { value: 'system' | 'always' | 'never'; labelKey: string }[] = [
  { value: 'system', labelKey: 'settings.appearance.reducedMotion.options.system' },
  { value: 'always', labelKey: 'settings.appearance.reducedMotion.options.always' },
  { value: 'never', labelKey: 'settings.appearance.reducedMotion.options.never' },
]

const CHAT_DENSITY_OPTIONS: { value: ChatDensity; key: 'compact' | 'comfortable' | 'relaxed' }[] = [
  { value: 'compact', key: 'compact' },
  { value: 'comfortable', key: 'comfortable' },
  { value: 'relaxed', key: 'relaxed' },
]

export function AppearanceSettings() {
  const { t } = useTranslation()
  const appTheme = useAppStore(s => s.theme)
  const setAppTheme = useAppStore(s => s.setTheme)
  const theme = useThemeStore(s => s.theme)
  const variant = useThemeStore(s => s.variant)
  const updateVariant = useThemeStore(s => s.updateVariant)
  const setUiZoom = useThemeStore(s => s.setUiZoom)
  const setChatDensity = useThemeStore(s => s.setChatDensity)
  const setReducedMotion = useThemeStore(s => s.setReducedMotion)
  const resetToDefault = useThemeStore(s => s.resetToDefault)
  const importFromString = useThemeStore(s => s.importFromString)
  const exportToString = useThemeStore(s => s.exportToString)

  const [importText, setImportText] = useState('')
  const [importError, setImportError] = useState<string | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'copied'>('idle')
  // 「自定义配色」每次进来都是折起的，不记住
  const [customOpen, setCustomOpen] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(exportToString())
      setCopyState('copied')
      setTimeout(() => setCopyState('idle'), 1500)
    } catch {
      setCopyState('idle')
    }
  }

  const handleImport = () => {
    if (!importText.trim()) {
      setImportError(t('settings.appearance.themeString.pasteRequired'))
      return
    }
    const ok = importFromString(importText.trim())
    if (ok) {
      setImportText('')
      setImportError(null)
    } else {
      setImportError(t('settings.appearance.themeString.invalid'))
    }
  }

  const handleReset = () => {
    if (window.confirm(t('settings.appearance.themeString.resetConfirm'))) {
      resetToDefault()
      setImportText('')
      setImportError(null)
    }
  }

  return (
    <div>
      <PageHeader title={t('settings.appearance.title')} />

      <div className="space-y-6">
        <SettingGroup>
          <LanguageSettings />

          {/* 主题模式 */}
          <SettingRow
            label={t('settings.appearance.theme.title')}
            description={
              <>
                {t('settings.appearance.theme.description')}
                <span className="mt-0.5 block text-ink-tertiary">
                  {t('settings.appearance.theme.effective', {
                    theme: t(`settings.appearance.theme.effectiveValues.${variant}`),
                  })}
                </span>
              </>
            }
          >
            <Segmented
              value={appTheme}
              onChange={setAppTheme}
              options={THEME_MODE_OPTIONS.map(opt => ({ value: opt.value, label: t(opt.labelKey) }))}
            />
          </SettingRow>

          {/* 全局偏好 */}
          <SettingRow
            label={t('settings.appearance.uiScale.title')}
            description={t('settings.appearance.uiScale.description')}
          >
            <input
              data-testid="ui-font-scale"
              type="range"
              min={0.8}
              max={1.5}
              step={0.05}
              value={theme.uiZoom}
              onChange={(e) => setUiZoom(parseFloat(e.target.value))}
              className="w-36 accent-brand-500"
            />
            <span className="min-w-20 shrink-0 whitespace-nowrap text-right text-sw-sm tabular-nums text-ink-secondary">
              {Math.round(14 * theme.uiZoom * CHAT_DENSITY_TOKENS[theme.chatDensity].contentScale)}px · {Math.round(theme.uiZoom * 100)}%
            </span>
          </SettingRow>

          <SettingRow
            stacked
            label={t('settings.appearance.readingDensity.title')}
            description={t('settings.appearance.readingDensity.description')}
          >
            <Segmented
              radio
              fill
              ariaLabel={t('settings.appearance.readingDensity.ariaLabel')}
              value={theme.chatDensity}
              onChange={setChatDensity}
              options={CHAT_DENSITY_OPTIONS.map(opt => ({
                value: opt.value,
                testId: `chat-density-${opt.value}`,
                label: t(`settings.appearance.readingDensity.options.${opt.key}.label`),
                description: t(`settings.appearance.readingDensity.options.${opt.key}.description`),
              }))}
            />
          </SettingRow>

          <SettingRow
            label={t('settings.appearance.reducedMotion.title')}
            description={t('settings.appearance.reducedMotion.description')}
          >
            <Segmented
              value={theme.reducedMotion}
              onChange={setReducedMotion}
              options={REDUCED_MOTION_OPTIONS.map(opt => ({ value: opt.value, label: t(opt.labelKey) }))}
            />
          </SettingRow>
        </SettingGroup>

        {/* 自定义配色：配色种子 / 字体 / 主题字符串，默认折起 */}
        <SettingGroup>
          <button
            type="button"
            onClick={() => setCustomOpen(o => !o)}
            aria-expanded={customOpen}
            data-testid="appearance-custom-colors-toggle"
            className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-fast ease-smooth hover:bg-[var(--sw-list-hover)] focus-visible:outline-none focus-visible:bg-[var(--sw-list-hover)]"
          >
            <span className="min-w-0 flex-1">
              <span className="block text-sw-base text-ink-primary">{t('settings.appearance.customColors.title')}</span>
              <span className="mt-0.5 block text-sw-sm text-ink-secondary">{t('settings.appearance.customColors.description')}</span>
            </span>
            <ChevronRight
              className={`h-4 w-4 shrink-0 text-ink-tertiary transition-transform duration-fast ease-smooth ${customOpen ? 'rotate-90' : ''}`}
            />
          </button>
        </SettingGroup>

        <Collapse open={customOpen}>
          <div className="space-y-6">
            {/* 浅色主题配色 */}
            <VariantSection
              title={t('settings.appearance.variants.lightTitle')}
              variantKey="light"
              variant={theme.light}
              onUpdate={(patch) => updateVariant('light', patch)}
            />

            {/* 深色主题配色 */}
            <VariantSection
              title={t('settings.appearance.variants.darkTitle')}
              variantKey="dark"
              variant={theme.dark}
              onUpdate={(patch) => updateVariant('dark', patch)}
            />

            {/* 主题字符串导入导出 */}
            <SettingGroup title={t('settings.appearance.themeString.title')}>
              <SettingRow stacked description={t('settings.appearance.themeString.description')}>
                <textarea
                  value={importText}
                  onChange={(e) => {
                    setImportText(e.target.value)
                    if (importError) setImportError(null)
                  }}
                  placeholder={t('settings.appearance.themeString.placeholder')}
                  rows={3}
                  className="op-input resize-none font-mono text-sw-sm"
                />
                {importError && (
                  <p className="mt-1.5 flex items-center gap-1 text-sw-sm text-danger">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" /> {importError}
                  </p>
                )}
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    onClick={handleCopy}
                    icon={copyState === 'copied' ? <Check className="text-success" /> : <Copy />}
                  >
                    {copyState === 'copied' ? (
                      <span className="text-success">{t('settings.appearance.themeString.copied')}</span>
                    ) : (
                      t('settings.appearance.themeString.copyCurrent')
                    )}
                  </Button>
                  <Button size="sm" onClick={handleReset} icon={<RotateCcw />}>
                    {t('settings.appearance.themeString.resetDefault')}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    className="ml-auto"
                    onClick={handleImport}
                    disabled={!importText.trim()}
                  >
                    {t('settings.appearance.themeString.import')}
                  </Button>
                </div>
              </SettingRow>
            </SettingGroup>
          </div>
        </Collapse>
      </div>
    </div>
  )
}

/* ════════════════════════════════════════════════════════
 * 子组件
 * ════════════════════════════════════════════════════════ */

const LOCALE_OPTIONS: { value: LocalePreference; labelKey: string }[] = [
  { value: 'system', labelKey: 'settings.language.options.system' },
  { value: 'zh-CN', labelKey: 'settings.language.options.zhCN' },
  { value: 'en', labelKey: 'settings.language.options.english' },
]

function LanguageSettings(): JSX.Element {
  const { t } = useTranslation()
  const {
    preference,
    locale,
    pendingPreference,
    setLocalePreference,
  } = useLocale()
  const systemLocale = resolveSystemLocale(getBrowserPreferredLanguages())
  const localeLabel = (value: 'zh-CN' | 'en'): string => value === 'zh-CN'
    ? t('settings.language.options.zhCN')
    : t('settings.language.options.english')

  return (
    <SettingRow
      label={t('settings.language.title')}
      description={
        <>
          {t('settings.language.description')}
          <span className="mt-0.5 block text-ink-tertiary" aria-live="polite">
            {t('settings.language.systemDetected', { locale: localeLabel(systemLocale) })}
            {' · '}
            {t('settings.language.effectiveLocale', { locale: localeLabel(locale) })}
            {' · '}
            {t('settings.language.appliesImmediately')}
          </span>
        </>
      }
    >
      <select
        value={pendingPreference ?? preference}
        onChange={(event) => {
          void setLocalePreference(event.target.value as LocalePreference)
        }}
        aria-label={t('settings.language.preferenceLabel')}
        aria-busy={pendingPreference !== null}
        className="op-input w-auto max-w-full"
      >
        {LOCALE_OPTIONS.map(option => (
          <option key={option.value} value={option.value}>
            {t(option.labelKey)}
          </option>
        ))}
      </select>
    </SettingRow>
  )
}

function VariantSection({
  title,
  variantKey,
  variant,
  onUpdate,
}: {
  title: string
  variantKey: ThemeVariantKey
  variant: OpenPipalThemeVariant
  onUpdate: (patch: Partial<OpenPipalThemeVariant>) => void
}) {
  const { t } = useTranslation()
  const activeVariant = useThemeStore(s => s.variant)
  const isActive = activeVariant === variantKey

  const handleResetVariant = () => {
    onUpdate(DEFAULT_THEME[variantKey])
  }

  return (
    <SettingGroup
      title={
        <span className="flex items-center gap-2">
          {title}
          {isActive && (
            <span className="rounded-full bg-[var(--sw-list-active)] px-1.5 py-0.5 text-sw-xs font-medium text-ink-secondary">
              {t('settings.appearance.variants.current')}
            </span>
          )}
        </span>
      }
      actions={
        <Button variant="ghost" size="sm" onClick={handleResetVariant}>
          {t('settings.appearance.variants.resetPreset')}
        </Button>
      }
    >
      <ColorRow
        label={t('settings.appearance.variants.accent')}
        value={variant.accent}
        onChange={(v) => onUpdate({ accent: v })}
      />
      <ColorRow
        label={t('settings.appearance.variants.background')}
        value={variant.surface}
        onChange={(v) => onUpdate({ surface: v })}
      />
      <ColorRow
        label={t('settings.appearance.variants.foreground')}
        value={variant.ink}
        onChange={(v) => onUpdate({ ink: v })}
      />

      <SettingRow label={t('settings.appearance.variants.contrast')}>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={variant.contrast}
          onChange={(e) => onUpdate({ contrast: parseInt(e.target.value, 10) })}
          className="w-36 accent-brand-500"
        />
        <span className="min-w-10 shrink-0 whitespace-nowrap text-right text-sw-sm tabular-nums text-ink-secondary">
          {variant.contrast}
        </span>
      </SettingRow>

      <SettingRow label={t('settings.appearance.variants.uiFont')}>
        <FontInput
          value={variant.fonts.ui}
          presets={UI_FONT_PRESETS}
          onChange={(v) => onUpdate({ fonts: { ...variant.fonts, ui: v } })}
        />
      </SettingRow>

      <SettingRow label={t('settings.appearance.variants.monoFont')}>
        <FontInput
          value={variant.fonts.mono}
          presets={MONO_FONT_PRESETS}
          onChange={(v) => onUpdate({ fonts: { ...variant.fonts, mono: v } })}
        />
      </SettingRow>

      <SettingRow label={t('settings.appearance.variants.translucentSidebar')}>
        <Switch
          checked={!variant.sidebarOpaque}
          onChange={(v) => onUpdate({ sidebarOpaque: !v })}
          label={t('settings.appearance.variants.translucentSidebar')}
        />
      </SettingRow>

      <SettingRow label={t('settings.appearance.variants.diffColors')}>
        <ColorSwatch
          value={variant.semantic.diffAdded ?? DEFAULT_THEME[variantKey].semantic.diffAdded ?? '#04B84C'}
          onChange={(v) =>
            onUpdate({ semantic: { ...variant.semantic, diffAdded: v } })
          }
        />
        <ColorSwatch
          value={variant.semantic.diffRemoved ?? DEFAULT_THEME[variantKey].semantic.diffRemoved ?? '#FA423E'}
          onChange={(v) =>
            onUpdate({ semantic: { ...variant.semantic, diffRemoved: v } })
          }
        />
      </SettingRow>
    </SettingGroup>
  )
}

function ColorRow({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (hex: string) => void
}) {
  return (
    <SettingRow label={label}>
      <ColorSwatch value={value} onChange={onChange} />
      <input
        type="text"
        value={value.toUpperCase()}
        onChange={(e) => {
          const v = e.target.value
          if (/^#[0-9a-fA-F]{0,8}$/.test(v)) onChange(v)
        }}
        maxLength={9}
        className="op-input op-input-sm w-24 font-mono uppercase"
      />
    </SettingRow>
  )
}

function ColorSwatch({
  value,
  onChange,
}: {
  value: string
  onChange: (hex: string) => void
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLInputElement>(null)
  return (
    <div className="relative shrink-0">
      {/* 色块的颜色就是用户选的值（数据），不是界面配色 */}
      <button
        type="button"
        onClick={() => ref.current?.click()}
        className="block h-7 w-7 rounded-md border border-border-heavy focus-visible:outline-none focus-visible:shadow-[var(--op-focus-ring)]"
        style={{ backgroundColor: value }}
        aria-label={t('settings.appearance.variants.selectColorAriaLabel')}
      />
      <input
        ref={ref}
        type="color"
        value={value}
        onChange={(e) => onChange(e.target.value.toUpperCase())}
        className="pointer-events-none absolute inset-0 opacity-0"
      />
    </div>
  )
}

function FontInput({
  value,
  presets,
  onChange,
}: {
  value: string
  presets: string[]
  onChange: (v: string) => void
}) {
  const [showDropdown, setShowDropdown] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <div className="w-48 max-w-full">
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setShowDropdown(true)}
        // Esc 关掉后输入框仍持有焦点，onFocus 不会二次触发——不补这个就再也点不开了
        onClick={() => setShowDropdown(true)}
        data-testid="font-input"
        aria-haspopup="listbox"
        aria-expanded={showDropdown}
        className="op-input op-input-sm"
        style={{ fontFamily: `"${value}", system-ui, sans-serif` }}
      />
      {/* 外观页在设置面板的 overflow-y-auto 里，absolute 浮层滚到下半屏会被裁掉；
          与模型页共用同一个锚定浮层，点外面 / Esc / 上下键也一并由它管 */}
      {showDropdown && (
        <AnchoredMenu
          anchorRef={inputRef}
          open
          onClose={() => setShowDropdown(false)}
          testId="font-suggestions"
        >
          {presets.map((p) => (
            <button
              key={p}
              type="button"
              role="option"
              data-menu-item
              aria-selected={p === value}
              onClick={() => {
                onChange(p)
                setShowDropdown(false)
              }}
              className="w-full px-3 py-1.5 text-left text-sw-sm text-ink-secondary hover:bg-[var(--sw-list-hover)] hover:text-ink-primary"
              style={{ fontFamily: `"${p}", system-ui, sans-serif` }}
            >
              {p}
            </button>
          ))}
        </AnchoredMenu>
      )}
    </div>
  )
}
