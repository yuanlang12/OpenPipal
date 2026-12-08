import { useState, useEffect, useCallback } from 'react'
import { Eye, EyeOff, Check, AlertCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toDisplayError, renderDisplayError, type DisplayError } from '../utils/mainError'
import { Button, IconButton, PageHeader } from './ui'
import { Notice, SettingGroup, SettingRow } from './settingsControls'

type ConnectionStatus = 'idle' | 'testing' | 'success' | 'error'

// v1 只有 Tavily。留成清单是为了下一个服务商进来时不用改结构。
const PROVIDERS: { key: 'tavily'; nameKey: string }[] = [
  { key: 'tavily', nameKey: 'settings.search.providers.tavily' }
]

export function SearchSettings() {
  const { t } = useTranslation()
  // 输入框永远从空开始:主进程只下发掩码,回填掩码等于把「••••••」当成真 key 提交。
  // 空串 = 保留已保存的值(与模型/服务商编辑同一约定)。
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [builtin, setBuiltin] = useState(false)
  const [configured, setConfigured] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('idle')
  const [connectionFailure, setConnectionFailure] = useState<DisplayError>({ key: 'settings.search.errors.connectionFailed' })
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saved'>('idle')

  const loadCurrentConfig = useCallback(async () => {
    const cfg = await window.api.getSearchConfig?.()
    if (!cfg) return
    setBuiltin(!!cfg.builtin)
    setConfigured(!!cfg.configured)
  }, [])

  useEffect(() => {
    loadCurrentConfig()
  }, [loadCurrentConfig])

  // 已保存了自己的 key(生效配置有 key 且不是内置回退)
  const isCustom = configured && !builtin

  const handleTest = async (): Promise<void> => {
    setConnectionStatus('testing')
    const result = await window.api.testSearchConnection?.(apiKey.trim() || undefined)
    if (!result) {
      setConnectionStatus('error')
      setConnectionFailure({ key: 'settings.search.errors.testUnsupported' })
      return
    }
    if (result.ok) {
      setConnectionStatus('success')
      setTimeout(() => setConnectionStatus((s) => (s === 'success' ? 'idle' : s)), 3000)
    } else {
      setConnectionStatus('error')
      setConnectionFailure(toDisplayError(result, 'settings.search.errors.connectionFailed'))
    }
  }

  const handleSave = async (): Promise<void> => {
    const result = await window.api.saveSearchConfig?.({ provider: 'tavily', apiKey: apiKey.trim() })
    if (result && result.ok === false) {
      setConnectionStatus('error')
      setConnectionFailure(toDisplayError(result, 'settings.search.errors.connectionFailed'))
      return
    }
    setApiKey('')
    setSaveStatus('saved')
    setTimeout(() => setSaveStatus('idle'), 2000)
    await loadCurrentConfig()
  }

  const handleRestoreBuiltin = async (): Promise<void> => {
    const result = await window.api.clearSearchConfig?.()
    if (result && result.ok === false) {
      setConnectionStatus('error')
      setConnectionFailure(toDisplayError(result, 'settings.search.errors.connectionFailed'))
      return
    }
    setApiKey('')
    setConnectionStatus('idle')
    await loadCurrentConfig()
  }

  return (
    <div data-testid="search-settings">
      <PageHeader title={t('settings.search.title')} subtitle={t('settings.search.description')} />

      <div className="space-y-6">
        {/* 当前生效来源 */}
        <Notice
          tone={configured ? 'neutral' : 'warning'}
          icon={configured ? <Check /> : <AlertCircle />}
          data-testid="search-source"
          data-source={configured ? (builtin ? 'builtin' : 'custom') : 'missing'}
        >
          {configured
            ? builtin
              ? t('settings.search.source.builtin')
              : t('settings.search.source.custom')
            : t('settings.search.source.missing')}
        </Notice>

        <div>
          <SettingGroup>
            {/* Provider 选择（v1 只有 Tavily） */}
            <SettingRow label={t('settings.search.providerLabel')}>
              <select
                defaultValue="tavily"
                className="op-input w-auto max-w-full"
                data-testid="search-provider-select"
              >
                {PROVIDERS.map((p) => (
                  <option key={p.key} value={p.key}>
                    {t(p.nameKey)}
                  </option>
                ))}
              </select>
            </SettingRow>

            {/* API Key */}
            <SettingRow stacked label={t('settings.search.apiKeyLabel')} description={t('settings.search.apiKeyHint')}>
              <div className="relative">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={isCustom
                    ? t('settings.search.apiKeyKeepPlaceholder')
                    : t('settings.search.apiKeyPlaceholder')}
                  className="op-input pr-9 font-mono"
                  data-testid="search-apikey-input"
                />
                <IconButton
                  size="sm"
                  onClick={() => setShowKey((v) => !v)}
                  label={showKey ? t('settings.search.hideApiKey') : t('settings.search.showApiKey')}
                  icon={showKey ? <EyeOff /> : <Eye />}
                  className="absolute right-1 top-1/2 -translate-y-1/2"
                />
              </div>
            </SettingRow>
          </SettingGroup>

          {/* 测试连接 + 恢复内置 + 保存：主操作在右 */}
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            {connectionStatus === 'success' && (
              <span className="mr-auto flex items-center gap-1 text-sw-sm text-success">
                <Check className="h-3.5 w-3.5" /> {t('settings.search.status.connectionSuccess')}
              </span>
            )}
            {connectionStatus === 'error' && (
              <span className="mr-auto flex min-w-0 flex-1 basis-60 items-start gap-1 break-words text-sw-sm text-danger" title={renderDisplayError(t, connectionFailure)}>
                <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" /> {renderDisplayError(t, connectionFailure)}
              </span>
            )}
            <Button
              onClick={handleTest}
              disabled={connectionStatus === 'testing' || (!apiKey.trim() && !configured)}
              loading={connectionStatus === 'testing'}
              data-testid="search-test-btn"
            >
              {connectionStatus === 'testing' ? t('settings.search.actions.testing') : t('settings.search.actions.testConnection')}
            </Button>
            {isCustom && (
              <Button onClick={handleRestoreBuiltin} data-testid="search-restore-btn">
                {t('settings.search.actions.restoreBuiltin')}
              </Button>
            )}
            <Button
              variant="primary"
              onClick={handleSave}
              disabled={!apiKey.trim()}
              data-testid="search-save-btn"
            >
              {saveStatus === 'saved' ? t('settings.search.actions.saved') : t('settings.search.actions.save')}
            </Button>
          </div>
        </div>

        <p className="text-sw-sm text-ink-tertiary">
          {t('settings.search.savedHint')}
        </p>
      </div>
    </div>
  )
}
