import { useState, useEffect, useCallback, useRef } from 'react'
import { Eye, EyeOff, Check, AlertCircle, Play, Loader2 } from 'lucide-react'
import { AudioEngine } from '../services/audio-engine'
import { useTranslation } from 'react-i18next'
import { toDisplayError, renderDisplayError, type DisplayError } from '../utils/mainError'
import { Button, IconButton, PageHeader } from './ui'
import { SettingGroup, SettingRow } from './settingsControls'
import { OPTIONAL_VOICE_PRESETS } from '../../../shared/optional-voice-presets'

// 音色清单 + 风格描述。gaOnly = 仅 gpt-realtime(GA)支持(preview 模型选了会被拒)。
const VOICE_META: Record<string, { label: string; descriptionKey: string; gaOnly?: boolean }> = {
  alloy:   { label: 'Alloy',   descriptionKey: 'settings.voice.voices.alloy' },
  echo:    { label: 'Echo',    descriptionKey: 'settings.voice.voices.echo' },
  shimmer: { label: 'Shimmer', descriptionKey: 'settings.voice.voices.shimmer' },
  ash:     { label: 'Ash',     descriptionKey: 'settings.voice.voices.ash' },
  ballad:  { label: 'Ballad',  descriptionKey: 'settings.voice.voices.ballad' },
  coral:   { label: 'Coral',   descriptionKey: 'settings.voice.voices.coral' },
  sage:    { label: 'Sage',    descriptionKey: 'settings.voice.voices.sage' },
  verse:   { label: 'Verse',   descriptionKey: 'settings.voice.voices.verse' },
  marin:   { label: 'Marin',   descriptionKey: 'settings.voice.voices.marin', gaOnly: true },
  cedar:   { label: 'Cedar',   descriptionKey: 'settings.voice.voices.cedar', gaOnly: true },
  // 豆包全双工 S2S-Omni 音色(仅 4 个 jupiter 音色)
  zh_female_vv_jupiter_bigtts:     { label: 'vivi',  descriptionKey: 'settings.voice.voices.vivi' },
  zh_female_xiaohe_jupiter_bigtts: { label: '小何',  descriptionKey: 'settings.voice.voices.xiaohe' },
  zh_male_yunzhou_jupiter_bigtts:  { label: '云舟',  descriptionKey: 'settings.voice.voices.yunzhou' },
  zh_male_xiaotian_jupiter_bigtts: { label: '小天',  descriptionKey: 'settings.voice.voices.xiaotian' }
}
// 全量渲染顺序(alloy 默认在前);marin/cedar 也列出,带「需 gpt-realtime」标注
const VOICE_LIST = ['alloy', 'echo', 'shimmer', 'ash', 'ballad', 'coral', 'sage', 'verse', 'marin', 'cedar']
const DOUBAO_VOICE_LIST = [
  'zh_female_vv_jupiter_bigtts',
  'zh_female_xiaohe_jupiter_bigtts',
  'zh_male_yunzhou_jupiter_bigtts',
  'zh_male_xiaotian_jupiter_bigtts'
]

interface VoiceConfig {
  provider: string
  baseUrl: string
  apiKey: string
  model: string
  deployment?: string
  apiVersion?: string
  voice?: string
}

type ConnectionStatus = 'idle' | 'testing' | 'success' | 'error'

// Provider 预设（默认 URL / placeholder）
const PROVIDER_PRESETS: Record<
  string,
  { nameKey: string; baseUrl: string; modelPlaceholder: string; voices: string[] }
> = {
  openai: {
    nameKey: 'settings.voice.providers.openai',
    baseUrl: 'https://api.openai.com/v1/realtime',
    modelPlaceholder: 'gpt-4o-realtime-preview-2024-12-17',
    voices: ['alloy', 'echo', 'shimmer', 'ash', 'coral', 'sage', 'verse', 'ballad']
  },
  azure: {
    nameKey: 'settings.voice.providers.azure',
    baseUrl: 'https://<resource>.openai.azure.com',
    modelPlaceholder: 'gpt-realtime-2',
    voices: ['alloy', 'echo', 'shimmer', 'ash', 'coral', 'sage', 'verse', 'ballad', 'marin', 'cedar']
  },
  doubao: {
    nameKey: 'settings.voice.providers.doubao',
    baseUrl: 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue',
    modelPlaceholder: '1.2.6.0',
    voices: DOUBAO_VOICE_LIST
  },
}

type PreviewError =
  | { kind: 'realtimeOnly'; label: string; detail: DisplayError }
  | { kind: 'generic'; detail: DisplayError }

export function VoiceSettings() {
  const { t, i18n } = useTranslation()
  const [provider, setProvider] = useState('openai')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [model, setModel] = useState('')
  const [deployment, setDeployment] = useState('')
  const [apiVersion, setApiVersion] = useState('2025-04-01-preview')
  const [voice, setVoice] = useState('alloy')
  const [showKey, setShowKey] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('idle')
  const [connectionFailure, setConnectionFailure] = useState<DisplayError>({ key: 'settings.voice.errors.connectionFailed' })
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saved'>('idle')
  // 音色试听
  const [previewing, setPreviewing] = useState<string | null>(null)  // 正在试听的音色
  const [previewError, setPreviewError] = useState<PreviewError | null>(null)
  const engineRef = useRef<AudioEngine | null>(null)

  const loadCurrentConfig = useCallback(async () => {
    const cfg = await window.api.getVoiceConfig?.()
    if (!cfg) return
    setProvider(cfg.provider || 'openai')
    setBaseUrl(cfg.baseUrl || '')
    setApiKey(cfg.apiKey || '')
    setModel(cfg.model || '')
    setDeployment(cfg.deployment || '')
    setApiVersion(cfg.apiVersion || '2025-04-01-preview')
    setVoice(cfg.voice || 'alloy')
  }, [])

  useEffect(() => {
    loadCurrentConfig()
  }, [loadCurrentConfig])

  // 试听音频流:main 把 response.audio.delta 推过来,喂给 AudioEngine 播放
  useEffect(() => {
    const off = window.api.onVoicePreviewAudio?.((b64: string) => {
      if (!engineRef.current) engineRef.current = new AudioEngine()
      engineRef.current.playAudio(b64)
    })
    return () => {
      off?.()
      window.api.stopVoicePreview?.()
      engineRef.current?.destroy()
      engineRef.current = null
    }
  }, [])

  const handlePreview = async (v: string): Promise<void> => {
    setPreviewError(null)
    // 停掉上一段试听(切换音色时)
    window.api.stopVoicePreview?.()
    engineRef.current?.flushPlayback()
    if (!engineRef.current) engineRef.current = new AudioEngine()
    setPreviewing(v)
    // 用当前表单配置 + 指定 voice 试听(不改已保存的选择)
    const r = await window.api.previewVoice?.({ ...buildConfig(), voice: v }, v)
    setPreviewing(null)
    if (r && !r.ok) {
      const meta = VOICE_META[v]
      setPreviewError(
        meta?.gaOnly
          ? { kind: 'realtimeOnly', label: meta.label, detail: toDisplayError(r, 'settings.voice.errors.previewFailed') }
          : { kind: 'generic', detail: toDisplayError(r, 'settings.voice.errors.previewFailed') }
      )
    }
  }

  const handleProviderChange = (p: string): void => {
    setProvider(p)
    const preset = PROVIDER_PRESETS[p] || OPTIONAL_VOICE_PRESETS[p]
    // 切换 provider = 换服务 = 换端点, 重置为目标默认端点(跨服务 URL 不通用)
    if (preset) setBaseUrl(preset.baseUrl)
    // 重置音色到目标 provider 合法的默认值(如从 OpenAI 'alloy' 切豆包 → 回退到豆包音色, 防 InvalidSpeaker)
    const list = p === 'doubao' ? DOUBAO_VOICE_LIST : VOICE_LIST
    if (!list.includes(voice)) setVoice(list[0])
    setConnectionStatus('idle')
  }

  const buildConfig = (): VoiceConfig => ({
    provider,
    baseUrl: baseUrl.trim(),
    apiKey: apiKey.trim(),
    model: model.trim(),
    deployment: deployment.trim() || undefined,
    apiVersion: provider === 'azure' ? apiVersion.trim() : undefined,
    voice
  })

  const handleTest = async (): Promise<void> => {
    setConnectionStatus('testing')
    setConnectionFailure({ key: 'settings.voice.errors.connectionFailed' })
    const result = await window.api.testVoiceConnection?.(buildConfig())
    if (!result) {
      setConnectionStatus('error')
      setConnectionFailure({ key: 'settings.voice.errors.testUnsupported' })
      return
    }
    if (result.ok) {
      setConnectionStatus('success')
      setTimeout(() => setConnectionStatus((s) => (s === 'success' ? 'idle' : s)), 3000)
    } else {
      setConnectionStatus('error')
      setConnectionFailure(toDisplayError(result, 'settings.voice.errors.connectionFailed'))
    }
  }

  const handleSave = async (): Promise<void> => {
    await window.api.saveVoiceConfig?.(buildConfig())
    setSaveStatus('saved')
    setTimeout(() => setSaveStatus('idle'), 2000)
  }

  // 默认之外的服务（见 shared/optional-voice-presets.ts）：模型固定、没有可选音色 → 只留地址和 Key
  const optionalPreset = OPTIONAL_VOICE_PRESETS[provider]
  const isKeyOnly = !!optionalPreset
  const preset = PROVIDER_PRESETS[provider] || optionalPreset || PROVIDER_PRESETS.openai
  const isDoubao = provider === 'doubao'
  const lang = (i18n.resolvedLanguage || i18n.language).startsWith('en') ? 'en' : 'zh'
  // 豆包只展示其 4 个音色; OpenAI/Azure 沿用全量列表(含 gaOnly marin/cedar)
  const voiceList = isDoubao ? DOUBAO_VOICE_LIST : VOICE_LIST

  const keyPlaceholder = provider === 'azure'
    ? t('settings.voice.azureKeyPlaceholder')
    : isDoubao
      ? t('settings.voice.doubaoKeyPlaceholder')
      : optionalPreset
        ? optionalPreset.keyPlaceholder[lang]
        : 'sk-...'

  return (
    <div data-testid="voice-settings">
      <PageHeader title={t('settings.voice.title')} subtitle={t('settings.voice.description')} />

      <div className="space-y-6">
        {/* 连接：服务商 / 地址 / Key / 模型 */}
        <SettingGroup>
          <SettingRow label={t('settings.voice.providerLabel')}>
            <select
              value={provider}
              onChange={(e) => handleProviderChange(e.target.value)}
              className="op-input w-auto max-w-full"
              data-testid="voice-provider-select"
            >
              {Object.entries(PROVIDER_PRESETS).map(([key, p]) => (
                <option key={key} value={key}>
                  {t(p.nameKey)}
                </option>
              ))}
              {Object.entries(OPTIONAL_VOICE_PRESETS).map(([key, p]) => (
                <option key={key} value={key}>
                  {p.name[lang]}
                </option>
              ))}
            </select>
          </SettingRow>

          {/* Endpoint URL */}
          <SettingRow
            stacked
            label={provider === 'azure' ? t('settings.voice.azureEndpointLabel') : t('settings.voice.apiUrlLabel')}
            description={provider === 'azure' ? t('settings.voice.azureEndpointHelp') : undefined}
          >
            <input
              type="text"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={preset.baseUrl}
              className="op-input font-mono"
              data-testid="voice-baseurl-input"
            />
          </SettingRow>

          {/* API Key */}
          <SettingRow stacked label={t('settings.voice.apiKeyLabel')}>
            <div className="relative">
              <input
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={keyPlaceholder}
                className="op-input pr-9 font-mono"
                data-testid="voice-apikey-input"
              />
              <IconButton
                size="sm"
                onClick={() => setShowKey((v) => !v)}
                label={showKey ? t('settings.voice.hideApiKey') : t('settings.voice.showApiKey')}
                icon={showKey ? <EyeOff /> : <Eye />}
                className="absolute right-1 top-1/2 -translate-y-1/2"
              />
            </div>
          </SettingRow>

          {/* App ID（豆包全双工握手需 X-Api-App-Id + X-Api-Key 两者；复用 deployment 字段承载） */}
          {isDoubao && (
            <SettingRow stacked label={t('settings.voice.appIdLabel')}>
              <input
                type="text"
                value={deployment}
                onChange={(e) => setDeployment(e.target.value)}
                placeholder={t('settings.voice.appIdPlaceholder')}
                className="op-input font-mono"
                data-testid="voice-appid-input"
              />
            </SettingRow>
          )}

          {/* Model / Deployment —— 豆包 model 固定 1.2.6.0, 不展示 */}
          {!isDoubao && !isKeyOnly && (
            <SettingRow stacked label={provider === 'azure' ? t('settings.voice.azureModelLabel') : t('settings.voice.modelLabel')}>
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={preset.modelPlaceholder}
                className="op-input font-mono"
                data-testid="voice-model-input"
              />
            </SettingRow>
          )}
          {!isDoubao && !isKeyOnly && provider === 'azure' && (
            <SettingRow stacked label={t('settings.voice.deploymentLabel')}>
              <input
                type="text"
                value={deployment}
                onChange={(e) => setDeployment(e.target.value)}
                placeholder={t('settings.voice.deploymentPlaceholder')}
                className="op-input font-mono"
                data-testid="voice-deployment-input"
              />
            </SettingRow>
          )}

          {/* api-version (Azure only) */}
          {provider === 'azure' && (
            <SettingRow stacked label={t('settings.voice.apiVersionLabel')}>
              <input
                type="text"
                value={apiVersion}
                onChange={(e) => setApiVersion(e.target.value)}
                placeholder="2025-04-01-preview"
                className="op-input font-mono"
                data-testid="voice-apiversion-input"
              />
            </SettingRow>
          )}
        </SettingGroup>

        {/* Voice 风格 —— 卡片网格 + 逐个试听 */}
        {!isKeyOnly && (
          <SettingGroup
            plain
            title={<>{t('settings.voice.style.label')} <span className="font-normal">{t('settings.voice.style.hint')}</span></>}
          >
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(180px,100%),1fr))] gap-2" data-testid="voice-card-grid">
              {voiceList.map((v) => {
                const meta = VOICE_META[v]
                const selected = voice === v
                const isPreviewing = previewing === v
                // 豆包试听走的是 OpenAI provider 接口, 暂不支持 → 禁用, 直接通话即可听
                const canPreview = !!apiKey && !!baseUrl && !previewing && !isDoubao
                return (
                  <div
                    key={v}
                    data-testid={`voice-card-${v}`}
                    data-selected={selected}
                    className={`flex items-center gap-2 rounded-lg border bg-surface-primary px-3 py-2.5 transition-colors duration-fast ease-smooth ${
                      selected
                        ? 'border-brand-500'
                        : 'border-border hover:border-border-heavy'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setVoice(v)}
                      className="min-w-0 flex-1 rounded-sm text-left focus-visible:outline-none focus-visible:shadow-[var(--op-focus-ring)]"
                      data-testid={`voice-select-${v}`}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="min-w-0 break-words text-sw-base font-medium text-ink-primary">
                          {meta.label}
                        </span>
                        {selected && <Check className="h-3.5 w-3.5 shrink-0 text-brand-500" />}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-start gap-1">
                        <span className="min-w-0 break-words text-sw-sm text-ink-secondary">
                          {t(meta.descriptionKey)}
                        </span>
                        {meta.gaOnly && (
                          <span className="shrink-0 rounded-sm bg-warning-bg px-1 py-0.5 text-sw-xs text-warning">
                            {t('settings.voice.style.realtimeRequired')}
                          </span>
                        )}
                      </div>
                    </button>
                    <IconButton
                      onClick={() => handlePreview(v)}
                      disabled={!canPreview}
                      label={canPreview
                        ? t('settings.voice.style.preview')
                        : isDoubao
                          ? t('settings.voice.style.previewDoubaoUnavailable')
                          : t('settings.voice.style.previewNeedsCredentials')}
                      icon={isPreviewing ? <Loader2 className="animate-spin" /> : <Play />}
                      data-testid={`voice-preview-${v}`}
                    />
                  </div>
                )
              })}
            </div>
            {previewError && (
              <p className="mt-2 flex items-start gap-1 text-sw-sm text-danger" data-testid="voice-preview-error">
                <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 break-words">
                  {previewError.kind === 'realtimeOnly'
                    ? t('settings.voice.errors.previewRealtimeOnly', {
                        label: previewError.label,
                        error: renderDisplayError(t, previewError.detail),
                      })
                    : renderDisplayError(t, previewError.detail)}
                </span>
              </p>
            )}
          </SettingGroup>
        )}

        {/* 测试连接 + 保存：主操作在右 */}
        <div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {connectionStatus === 'success' && (
              <span className="mr-auto flex items-center gap-1 text-sw-sm text-success">
                <Check className="h-3.5 w-3.5" /> {t('settings.voice.status.connectionSuccess')}
              </span>
            )}
            {connectionStatus === 'error' && (
              <span className="mr-auto flex min-w-0 flex-1 basis-60 items-start gap-1 break-words text-sw-sm text-danger" title={renderDisplayError(t, connectionFailure)}>
                <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" /> {renderDisplayError(t, connectionFailure)}
              </span>
            )}
            <Button
              onClick={handleTest}
              disabled={connectionStatus === 'testing' || !apiKey || !baseUrl}
              loading={connectionStatus === 'testing'}
              data-testid="voice-test-btn"
            >
              {connectionStatus === 'testing' ? t('settings.voice.actions.testing') : t('settings.voice.actions.testConnection')}
            </Button>
            <Button
              variant="primary"
              onClick={handleSave}
              disabled={!apiKey || !baseUrl}
              data-testid="voice-save-btn"
            >
              {saveStatus === 'saved' ? t('settings.voice.actions.saved') : t('settings.voice.actions.save')}
            </Button>
          </div>
          <p className="mt-3 text-sw-sm text-ink-tertiary">
            {t('settings.voice.savedHint')}
          </p>
        </div>
      </div>
    </div>
  )
}
