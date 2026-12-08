import { useState, useEffect, useCallback } from 'react'
import { Eye, EyeOff, Check, AlertCircle, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toDisplayError, renderDisplayError, type DisplayError } from '../utils/mainError'
import { DEFAULT_CLOUD_ALLOWED_SITES, normalizeCloudSite } from '../../../shared/cloud-site-contract'
import { Button, IconButton, PageHeader } from './ui'
import { Notice, SettingGroup, SettingRow } from './settingsControls'

type ConnectionStatus = 'idle' | 'testing' | 'success' | 'error'

// v1 只有 E2B。留成清单是为了阿里云等下一家进来时不用改结构。
const PROVIDERS: { key: 'e2b'; nameKey: string }[] = [
  { key: 'e2b', nameKey: 'settings.cloudComputer.providers.e2b' }
]

const seconds = (ms: number): string => (ms / 1000).toFixed(1)

// 与主进程 CLOUD_COMPUTER_IDLE_MINUTES 同一组档位；上限 60 是 E2B 免费档单次最长 1 小时
const IDLE_MINUTES = [5, 10, 15, 30, 60]

export function CloudComputerSettings() {
  const { t } = useTranslation()
  // 输入框永远从空开始：主进程只下发掩码。空串 = 保留已保存的值（与搜索服务同一约定）。
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [configured, setConfigured] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('idle')
  const [connectionFailure, setConnectionFailure] = useState<DisplayError>({ key: 'settings.cloudComputer.errors.connectionFailed' })
  const [timing, setTiming] = useState<{ boot: string; shot: string } | null>(null)
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saved'>('idle')
  const [idleMinutes, setIdleMinutes] = useState(10)
  const [network, setNetwork] = useState<'limited' | 'open'>('limited')
  const [sites, setSites] = useState<string[]>(DEFAULT_CLOUD_ALLOWED_SITES)
  const [siteDraft, setSiteDraft] = useState('')
  const [siteError, setSiteError] = useState<'invalid' | 'duplicate' | null>(null)

  const loadCurrentConfig = useCallback(async () => {
    const cfg = await window.api.getCloudComputerConfig?.()
    if (!cfg) return
    setConfigured(!!cfg.configured)
    if (cfg.idleMinutes) setIdleMinutes(cfg.idleMinutes)
    if (cfg.network) setNetwork(cfg.network)
    if (cfg.allowedSites) setSites(cfg.allowedSites)
  }, [])

  // 上网名单同休眠档位：改了就存。已经开着的云电脑在下一轮开工前换上新名单
  const handleNetworkChange = async (value: 'limited' | 'open'): Promise<void> => {
    setNetwork(value)
    await window.api.saveCloudComputerConfig?.({ provider: 'e2b', network: value })
  }

  const saveSites = async (next: string[]): Promise<void> => {
    setSites(next)
    await window.api.saveCloudComputerConfig?.({ provider: 'e2b', allowedSites: next })
  }

  const handleAddSite = async (): Promise<void> => {
    const site = normalizeCloudSite(siteDraft)
    if (!site) return setSiteError('invalid')
    if (sites.includes(site)) return setSiteError('duplicate')
    setSiteDraft('')
    setSiteError(null)
    await saveSites([...sites, site])
  }

  const isDefaultList = sites.length === DEFAULT_CLOUD_ALLOWED_SITES.length && sites.every((site, i) => site === DEFAULT_CLOUD_ALLOWED_SITES[i])

  // 档位选了就存，不用再点保存；只带档位 = key 原样保留
  const handleIdleChange = async (minutes: number): Promise<void> => {
    setIdleMinutes(minutes)
    await window.api.saveCloudComputerConfig?.({ provider: 'e2b', idleMinutes: minutes })
  }

  useEffect(() => {
    loadCurrentConfig()
  }, [loadCurrentConfig])

  const handleTest = async (): Promise<void> => {
    setConnectionStatus('testing')
    const result = await window.api.testCloudComputerConnection?.(apiKey.trim() || undefined)
    if (!result) {
      setConnectionStatus('error')
      setConnectionFailure({ key: 'settings.cloudComputer.errors.testUnsupported' })
      return
    }
    if (result.ok && result.bootMs !== undefined && result.screenshotMs !== undefined) {
      // 耗时是这次测试的实测数字，留在界面上直到下一次操作，不自动消失
      setTiming({ boot: seconds(result.bootMs), shot: seconds(result.screenshotMs) })
      setConnectionStatus('success')
    } else {
      setConnectionStatus('error')
      setConnectionFailure(toDisplayError(result, 'settings.cloudComputer.errors.connectionFailed'))
    }
  }

  const handleSave = async (): Promise<void> => {
    const result = await window.api.saveCloudComputerConfig?.({ provider: 'e2b', apiKey: apiKey.trim() })
    if (result && result.ok === false) {
      setConnectionStatus('error')
      setConnectionFailure(toDisplayError(result, 'settings.cloudComputer.errors.connectionFailed'))
      return
    }
    setApiKey('')
    setSaveStatus('saved')
    setTimeout(() => setSaveStatus('idle'), 2000)
    await loadCurrentConfig()
  }

  const handleClear = async (): Promise<void> => {
    const result = await window.api.clearCloudComputerConfig?.()
    if (result && result.ok === false) {
      setConnectionStatus('error')
      setConnectionFailure(toDisplayError(result, 'settings.cloudComputer.errors.connectionFailed'))
      return
    }
    setApiKey('')
    setConnectionStatus('idle')
    await loadCurrentConfig()
  }

  return (
    <div data-testid="cloud-computer-settings">
      <PageHeader title={t('settings.cloudComputer.title')} subtitle={t('settings.cloudComputer.description')} />

      <div className="space-y-6">
        {/* 是否已配置 */}
        <Notice
          tone={configured ? 'neutral' : 'warning'}
          icon={configured ? <Check /> : <AlertCircle />}
          data-testid="cloud-computer-source"
          data-source={configured ? 'custom' : 'missing'}
        >
          {configured ? t('settings.cloudComputer.source.configured') : t('settings.cloudComputer.source.missing')}
        </Notice>

        {/* 账号：服务商 + Key，测试 / 保存 / 删除 Key */}
        <div>
          <SettingGroup>
            {/* 服务商（v1 只有 E2B） */}
            <SettingRow label={t('settings.cloudComputer.providerLabel')}>
              <select
                defaultValue="e2b"
                className="op-input w-auto max-w-full"
                data-testid="cloud-computer-provider-select"
              >
                {PROVIDERS.map((p) => (
                  <option key={p.key} value={p.key}>
                    {t(p.nameKey)}
                  </option>
                ))}
              </select>
            </SettingRow>

            {/* API Key */}
            <SettingRow stacked label={t('settings.cloudComputer.apiKeyLabel')} description={t('settings.cloudComputer.apiKeyHint')}>
              <div className="relative">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value)
                    // 上一次的测试结果说的是上一个 key，改了就撤掉，免得旧结论挂在新 key 旁边
                    setConnectionStatus((s) => (s === 'testing' ? s : 'idle'))
                  }}
                  placeholder={configured
                    ? t('settings.cloudComputer.apiKeyKeepPlaceholder')
                    : t('settings.cloudComputer.apiKeyPlaceholder')}
                  className="op-input pr-9 font-mono"
                  data-testid="cloud-computer-apikey-input"
                />
                <IconButton
                  size="sm"
                  onClick={() => setShowKey((v) => !v)}
                  label={showKey ? t('settings.cloudComputer.hideApiKey') : t('settings.cloudComputer.showApiKey')}
                  icon={showKey ? <EyeOff /> : <Eye />}
                  className="absolute right-1 top-1/2 -translate-y-1/2"
                />
              </div>
            </SettingRow>
          </SettingGroup>

          {/* 测试连接 + 删除 Key + 保存：主操作在右 */}
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            {connectionStatus === 'success' && timing && (
              <span className="mr-auto flex items-center gap-1 text-sw-sm text-success" data-testid="cloud-computer-test-success">
                <Check className="h-3.5 w-3.5" /> {t('settings.cloudComputer.status.connectionSuccess', timing)}
              </span>
            )}
            {connectionStatus === 'error' && (
              <span className="mr-auto flex min-w-0 flex-1 basis-60 items-start gap-1 break-words text-sw-sm text-danger" title={renderDisplayError(t, connectionFailure)} data-testid="cloud-computer-test-error">
                <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" /> {renderDisplayError(t, connectionFailure)}
              </span>
            )}
            <Button
              onClick={handleTest}
              disabled={connectionStatus === 'testing' || (!apiKey.trim() && !configured)}
              loading={connectionStatus === 'testing'}
              data-testid="cloud-computer-test-btn"
            >
              {connectionStatus === 'testing' ? t('settings.cloudComputer.actions.testing') : t('settings.cloudComputer.actions.testConnection')}
            </Button>
            {configured && (
              <Button onClick={handleClear} data-testid="cloud-computer-clear-btn">
                {t('settings.cloudComputer.actions.clear')}
              </Button>
            )}
            <Button
              variant="primary"
              onClick={handleSave}
              disabled={!apiKey.trim()}
              data-testid="cloud-computer-save-btn"
            >
              {saveStatus === 'saved' ? t('settings.cloudComputer.actions.saved') : t('settings.cloudComputer.actions.save')}
            </Button>
          </div>
          <p className="mt-2 text-sw-sm text-ink-tertiary">
            {t('settings.cloudComputer.testHint')}
          </p>
        </div>

        {/* 用法：闲置休眠 + 能上哪些网站（改了就存） */}
        <SettingGroup>
          {/* 闲置自动休眠 */}
          <SettingRow label={t('settings.cloudComputer.idleLabel')} description={t('settings.cloudComputer.idleHint')}>
            <select
              value={idleMinutes}
              onChange={(e) => handleIdleChange(Number(e.target.value))}
              className="op-input w-auto max-w-full"
              data-testid="cloud-computer-idle-select"
            >
              {IDLE_MINUTES.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {t('settings.cloudComputer.idleOption', { minutes })}
                </option>
              ))}
            </select>
          </SettingRow>

          {/* 能上哪些网站 */}
          <div data-testid="cloud-computer-network">
            <SettingRow
              label={t('settings.cloudComputer.network.label')}
              description={network === 'limited' ? t('settings.cloudComputer.network.limitedHint') : t('settings.cloudComputer.network.openHint')}
            >
              <select
                value={network}
                onChange={(e) => handleNetworkChange(e.target.value as 'limited' | 'open')}
                className="op-input w-auto max-w-full"
                data-testid="cloud-computer-network-select"
              >
                <option value="limited">{t('settings.cloudComputer.network.limited')}</option>
                <option value="open">{t('settings.cloudComputer.network.open')}</option>
              </select>
            </SettingRow>

            {network === 'limited' && (
              <div className="px-4 pb-3">
                <div className="divide-y divide-border-light overflow-hidden rounded-md border border-border" data-testid="cloud-computer-site-list">
                  {sites.length === 0 && (
                    <div className="px-3 py-2 text-sw-sm text-warning">
                      {t('settings.cloudComputer.network.empty')}
                    </div>
                  )}
                  {sites.map((site) => (
                    <div key={site} className="flex items-center gap-2 py-1 pl-3 pr-1" data-testid="cloud-computer-site">
                      <span className="min-w-0 flex-1 truncate font-mono text-sw-sm text-ink-primary">{site}</span>
                      <IconButton
                        size="sm"
                        onClick={() => saveSites(sites.filter((s) => s !== site))}
                        label={t('settings.cloudComputer.network.remove', { site })}
                        icon={<X />}
                        data-testid="cloud-computer-site-remove"
                      />
                    </div>
                  ))}
                  <div className="flex items-center gap-2 p-1 pl-1.5">
                    <input
                      value={siteDraft}
                      onChange={(e) => { setSiteDraft(e.target.value); setSiteError(null) }}
                      onKeyDown={(e) => { if (e.key === 'Enter') void handleAddSite() }}
                      placeholder={t('settings.cloudComputer.network.addPlaceholder')}
                      className="op-input op-input-sm min-w-0 flex-1 border-transparent bg-transparent font-mono"
                      data-testid="cloud-computer-site-input"
                    />
                    <Button
                      size="sm"
                      onClick={() => { void handleAddSite() }}
                      disabled={!siteDraft.trim()}
                      data-testid="cloud-computer-site-add"
                    >
                      {t('settings.cloudComputer.network.add')}
                    </Button>
                  </div>
                </div>
                {siteError && (
                  <p className="mt-1.5 text-sw-sm text-danger" data-testid="cloud-computer-site-error">
                    {t(`settings.cloudComputer.network.${siteError}`)}
                  </p>
                )}
                {!isDefaultList && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="-ml-2.5 mt-1"
                    onClick={() => { setSiteError(null); void saveSites([...DEFAULT_CLOUD_ALLOWED_SITES]) }}
                    data-testid="cloud-computer-site-reset"
                  >
                    {t('settings.cloudComputer.network.reset')}
                  </Button>
                )}
              </div>
            )}
          </div>
        </SettingGroup>

        <p className="text-sw-sm text-ink-tertiary">
          {t('settings.cloudComputer.savedHint')}
        </p>
      </div>
    </div>
  )
}
