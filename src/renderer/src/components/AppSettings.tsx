import { useState, useEffect, useRef } from 'react'
import { useAppStore, ThemeMode } from '../stores/appStore'
import { useTranslation } from 'react-i18next'
import type { AppSettingsState } from '../../../shared/app-following-contract'
import { Button, PageHeader } from './ui'
import { Segmented, SettingGroup, SettingRow, Switch } from './settingsControls'

const THEME_OPTIONS: { value: ThemeMode; labelKey: string }[] = [
  { value: 'system', labelKey: 'settings.apps.theme.system' },
  { value: 'light', labelKey: 'settings.apps.theme.light' },
  { value: 'dark', labelKey: 'settings.apps.theme.dark' },
]

export function AppSettings() {
  const { t } = useTranslation()
  const { theme, setTheme } = useAppStore()
  const [followingEnabled, setFollowingEnabled] = useState(true)
  const [detected, setDetected] = useState<string[]>([])
  // 键 → 显示名（Windows：WINWORD → Microsoft Word）；没有条目就显示键
  const [labels, setLabels] = useState<Record<string, string>>({})
  const [disabled, setDisabled] = useState<string[]>([])
  const [browsers, setBrowsers] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [followingError, setFollowingError] = useState<'load' | 'save' | null>(null)
  // configured = 用户选的；effective = 没选时 App 实际用的（显示出来，用户才知道"默认"到底是哪）
  const [workingDir, setWorkingDirState] = useState<{ configured: string | null; effective: string }>({ configured: null, effective: '' })
  const [workingDirError, setWorkingDirError] = useState<string | null>(null)
  const loadWorkingDir = (): void => {
    window.api.getDefaultWorkingDir?.().then((value: { configured: string | null; effective: string } | null) => { if (value) setWorkingDirState(value) }).catch(() => {})
  }
  const settingsEpoch = useRef(0)

  useEffect(() => {
    const epoch = ++settingsEpoch.current
    setLoading(true)
    setFollowingError(null)
    window.api.getAppSettings()
      .then((data: AppSettingsState) => {
        if (settingsEpoch.current !== epoch) return
        setFollowingEnabled(data.enabled)
        setDetected(data.detected)
        setLabels(data.labels ?? {})
        setDisabled(data.disabled)
        setBrowsers(data.browsers)
      })
      .catch(() => {
        if (settingsEpoch.current === epoch) setFollowingError('load')
      })
      .finally(() => {
        if (settingsEpoch.current === epoch) setLoading(false)
      })
    loadWorkingDir()
    return () => {
      // Invalidate both the initial load and any later save that may still be
      // settling. A save owns a newer epoch, so conditioning this on the load
      // epoch would let its completion update an already-unmounted component.
      settingsEpoch.current += 1
    }
  }, [])

  const handleSelectDir = async () => {
    const dir = await window.api.selectDirectory?.()
    if (!dir) return
    // 先问能不能用，再落盘。反过来会得到"显示成功、一动手全拒"——
    // 安全层对白名单外的路径是硬拒（没有弹窗也没有会话放行），UI 必须当场说清楚。
    const result = await window.api.setWorkingDir?.(dir)
    if (result && !result.ok) {
      setWorkingDirError(
        t(`settings.apps.workingDirectory.rejected.${result.code || 'unknown'}`, {
          path: result.resolved || dir,
          defaultValue: result.error || ''
        })
      )
      return
    }
    setWorkingDirError(null)
    loadWorkingDir()
  }

  const handleResetDir = async () => {
    await window.api.resetWorkingDir?.()
    setWorkingDirError(null)
    loadWorkingDir()
  }

  const toggleApp = async (app: string) => {
    if (loading || saving) return
    const previousDisabled = disabled
    const newDisabled = disabled.includes(app)
      ? disabled.filter(a => a !== app)
      : [...disabled, app]
    const epoch = ++settingsEpoch.current
    setDisabled(newDisabled)
    setFollowingError(null)
    setSaving(true)
    try {
      await window.api.setDisabledApps(newDisabled)
    } catch {
      if (settingsEpoch.current === epoch) {
        setDisabled(previousDisabled)
        setFollowingError('save')
      }
    } finally {
      if (settingsEpoch.current === epoch) setSaving(false)
    }
  }

  const toggleFollowing = async () => {
    if (loading || saving) return
    const previousEnabled = followingEnabled
    const nextEnabled = !followingEnabled
    const epoch = ++settingsEpoch.current
    setFollowingEnabled(nextEnabled)
    setFollowingError(null)
    setSaving(true)
    try {
      await window.api.setAppFollowingEnabled(nextEnabled)
    } catch {
      if (settingsEpoch.current === epoch) {
        setFollowingEnabled(previousEnabled)
        setFollowingError('save')
      }
    } finally {
      if (settingsEpoch.current === epoch) setSaving(false)
    }
  }

  const normalApps = detected.filter(a => !browsers.includes(a))

  return (
    <div>
      <PageHeader title={t('settings.tabs.apps')} />

      <div className="space-y-6">
        {/* 主题 */}
        <SettingGroup title={t('settings.apps.appearance')}>
          <SettingRow label={t('settings.appearance.theme.title')}>
            <Segmented
              data-testid="theme-switcher"
              value={theme}
              onChange={setTheme}
              options={THEME_OPTIONS.map(opt => ({ value: opt.value, label: t(opt.labelKey) }))}
            />
          </SettingRow>
        </SettingGroup>

        {/* 工作目录 */}
        <SettingGroup title={t('settings.apps.workingDirectory.title')}>
          <SettingRow stacked description={t('settings.apps.workingDirectory.description')}>
            <div className="flex flex-wrap items-center gap-2">
              <div
                className="op-input flex min-w-0 flex-1 basis-48 items-center truncate bg-surface-secondary text-ink-secondary"
                data-testid="default-working-dir"
                title={workingDir.configured ?? workingDir.effective}
              >
                <span className="truncate">{workingDir.configured ?? workingDir.effective}</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button onClick={handleSelectDir}>
                  {t('settings.apps.workingDirectory.choose')}
                </Button>
                {workingDir.configured && (
                  <Button
                    onClick={handleResetDir}
                    data-testid="default-working-dir-reset"
                  >
                    {t('settings.apps.workingDirectory.reset')}
                  </Button>
                )}
              </div>
            </div>
            {!workingDir.configured && (
              <p className="mt-2 text-sw-sm text-ink-tertiary">{t('settings.apps.workingDirectory.unsetHint')}</p>
            )}
            {workingDirError && (
              <p role="alert" data-testid="working-dir-error" className="mt-2 break-words text-sw-sm text-danger">
                {workingDirError}
              </p>
            )}
          </SettingRow>
        </SettingGroup>

        {/* 应用跟随 */}
        <SettingGroup title={t('settings.apps.following.title')} footer={t('settings.apps.following.description')}>
          <SettingRow
            label={t('settings.apps.following.master.title')}
            description={t(`settings.apps.following.master.${followingEnabled ? 'on' : 'off'}`)}
          >
            <Switch
              checked={followingEnabled}
              onChange={() => { void toggleFollowing() }}
              disabled={loading || saving}
              label={t('settings.apps.following.master.toggleAria')}
              data-testid="app-following-master-toggle"
            />
          </SettingRow>
          {normalApps.length === 0 ? (
            <SettingRow description={t('settings.apps.following.empty')} />
          ) : (
            normalApps.map(app => (
              <SettingRow
                key={app}
                label={<span title={labels[app] ? app : undefined}>{labels[app] ?? app}</span>}
              >
                <Switch
                  checked={!disabled.includes(app)}
                  onChange={() => { void toggleApp(app) }}
                  disabled={loading || !followingEnabled || saving}
                  label={t('settings.apps.following.toggleAria', { app: labels[app] ?? app })}
                />
              </SettingRow>
            ))
          )}
        </SettingGroup>

        {followingError && (
          <p role="alert" className="break-words text-sw-sm text-danger">
            {t(`settings.apps.following.errors.${followingError}`)}
          </p>
        )}

        {/* 浏览器 */}
        {browsers.length > 0 && (
          <SettingGroup title={t('settings.apps.browsers.title')}>
            <SettingRow stacked description={t('settings.apps.browsers.description')}>
              <div className="flex flex-wrap gap-1.5">
                {browsers.map(b => (
                  <span key={b} className="rounded-full border border-border bg-surface-secondary px-2 py-0.5 text-sw-xs text-ink-secondary">
                    {b}
                  </span>
                ))}
              </div>
            </SettingRow>
          </SettingGroup>
        )}

        {(loading || saving) && (
          <p className="text-sw-sm text-ink-tertiary">
            {t(loading ? 'settings.apps.loading' : 'settings.apps.saving')}
          </p>
        )}
      </div>
    </div>
  )
}
