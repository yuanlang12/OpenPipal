/**
 * 团队设置里「云端电脑」那一段（主进程 cloud-team-host.ts；设计稿 §12 第 3 段第 3 步）：
 *   没搬：挑云端电脑上用的模型（只列自己配了 key 的，内置的带不过去）→「搬到云端电脑」，两分钟左右，过程一步一句
 *   搬了：地址（能打开、能复制）和口令（能复制）→「搬回本机」（就地确认一次）
 *   上次没搬完（机器开了、没起来）：一句说明 +「删掉那台云端电脑」
 * 在不在云端电脑上看团队列表里主进程算好的 team.cloud；口令只在这一段要的时候问主进程拿。这里什么都不存。
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Cloud, Loader2 } from 'lucide-react'
import { useAgentStore } from '../stores/agentStore'
import { SETTINGS_BUTTON, SETTINGS_CANCEL, SETTINGS_SELECT, SETTINGS_TEXT_BUTTON } from './teamSettingsStyles'

interface ModelChoice { id: string; name: string; builtin?: boolean }

export function TeamCloudRows({ teamId, models }: { teamId: string; models: ModelChoice[] }) {
  const { t } = useTranslation()
  const cloud = useAgentStore(s => s.teams.find(team => team.id === teamId)?.cloud)
  const ready = !!cloud && cloud !== 'moving' && cloud.ready
  const [passcode, setPasscode] = useState<string | null>(null)
  const [hasKey, setHasKey] = useState<boolean | null>(null)
  const [modelId, setModelId] = useState('')
  const [step, setStep] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmBack, setConfirmBack] = useState(false)
  const [copied, setCopied] = useState<'address' | 'passcode' | null>(null)
  const own = models.filter(m => !m.builtin)

  useEffect(() => {
    window.api.getCloudComputerConfig?.().then((config: { configured?: boolean } | null) => setHasKey(!!config?.configured)).catch(() => setHasKey(false))
  }, [])
  // 只在"搬好了"这一刻变化时问一次口令（团队列表每次重读都是新对象，不跟着它）
  useEffect(() => {
    if (!ready) { setPasscode(null); return }
    window.api.getTeamCloudHost?.(teamId).then((record: { passcode: string } | null) => setPasscode(record?.passcode ?? null)).catch(() => setPasscode(null))
  }, [teamId, ready])
  useEffect(() => window.api.onTeamCloudProgress?.((id: string, next: string) => { if (id === teamId) setStep(next) }), [teamId])

  const run = async (first: string, action: () => Promise<{ ok: boolean; error?: string }>): Promise<void> => {
    setError(null)
    setConfirmBack(false)
    setStep(first)
    try {
      const result = await action()
      if (!result.ok) setError(result.error || '')
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setStep(null)
      await useAgentStore.getState().refreshTeams()
    }
  }
  const copy = (what: 'address' | 'passcode', text: string): void => {
    void navigator.clipboard?.writeText(text).then(() => { setCopied(what); setTimeout(() => setCopied(null), 1500) })
  }
  const failed = error && <p className="px-4 py-2.5 text-sw-sm text-red-500" role="status" data-testid="team-cloud-error">{t('teamInspector.cloud.failed', { error })}</p>

  // 正在搬：这一段自己点的看它报的步骤；重新打开设置页时只知道"正在搬"
  if (step || cloud === 'moving') {
    const shown = step ?? 'pack'
    return (
      <div className="flex items-center gap-2.5 px-4 py-3 text-sw-base text-surface-600" data-testid="team-cloud-progress" data-step={shown}>
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-surface-400" />
        <span>{t(`teamInspector.cloud.steps.${shown}`, { defaultValue: shown })}</span>
      </div>
    )
  }

  if (cloud && !ready) {
    return (
      <>
        <div className="flex items-center gap-3 px-4 py-2.5" data-testid="team-cloud-unfinished">
          <p className="min-w-0 flex-1 text-sw-sm text-surface-500">{t('teamInspector.cloud.unfinished')}</p>
          <button onClick={() => { void run('discard', () => window.api.stopTeamCloudHost(teamId)) }} className={SETTINGS_BUTTON} data-testid="team-cloud-discard">{t('teamInspector.cloud.discard')}</button>
        </div>
        {failed}
      </>
    )
  }

  if (cloud) {
    return (
      <>
        <div className="flex items-center gap-2.5 px-4 py-2.5" data-testid="team-cloud-running">
          <Cloud className="h-4 w-4 shrink-0 text-brand-500" strokeWidth={1.75} />
          <span className="flex-1 text-sw-base text-surface-700">{t('teamOverview.halt.cloud')}</span>
        </div>
        {([['address', cloud.url], ['passcode', passcode]] as const).map(([what, value]) => value && (
          <div key={what} className="flex items-center gap-3 px-4 py-2.5" data-testid={`team-cloud-${what}`}>
            <span className="w-12 shrink-0 text-sw-sm text-surface-400">{t(`teamInspector.cloud.${what}`)}</span>
            {what === 'address'
              ? <a href={value} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-sw-base text-brand-500 hover:text-brand-600">{value}</a>
              : <span className="min-w-0 flex-1 truncate font-mono text-sw-base text-surface-700">{value}</span>}
            <button onClick={() => copy(what, value)} className={SETTINGS_TEXT_BUTTON} data-testid={`team-cloud-copy-${what}`}>
              {t(copied === what ? 'common.actions.copied' : 'common.actions.copy')}
            </button>
          </div>
        ))}
        <p className="px-4 py-2.5 text-sw-sm text-surface-400">{t('teamInspector.cloud.addressHint')}</p>
        <div className="flex items-center gap-3 px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <p className="text-sw-base text-surface-700">{t('teamInspector.cloud.back')}</p>
            <p className="text-sw-sm text-surface-400">{t(confirmBack ? 'teamInspector.cloud.backConfirm' : 'teamInspector.cloud.backHint')}</p>
          </div>
          {confirmBack ? (
            <span className="flex shrink-0 items-center gap-3">
              <button onClick={() => setConfirmBack(false)} className={SETTINGS_CANCEL}>{t('teamInspector.actions.cancel')}</button>
              <button onClick={() => { void run('back', () => window.api.moveTeamBack(teamId)) }} className={SETTINGS_BUTTON} data-testid="team-cloud-back-yes">{t('teamInspector.cloud.back')}</button>
            </span>
          ) : (
            <button onClick={() => setConfirmBack(true)} className={SETTINGS_BUTTON} data-testid="team-cloud-back">{t('teamInspector.cloud.back')}</button>
          )}
        </div>
        {failed}
      </>
    )
  }

  return (
    <>
      <p className="px-4 py-2.5 text-sw-sm text-surface-500">{t('teamInspector.cloud.explain')}</p>
      {hasKey === false ? (
        <p className="px-4 py-2.5 text-sw-sm text-surface-400" data-testid="team-cloud-need-key">{t('teamInspector.cloud.needKey')}</p>
      ) : own.length === 0 ? (
        <p className="px-4 py-2.5 text-sw-sm text-surface-400" data-testid="team-cloud-no-model">{t('teamInspector.cloud.noModel')}</p>
      ) : (
        <>
          <label className="flex items-center gap-3 px-4 py-2.5">
            <span className="flex-1 truncate text-sw-base text-surface-700">{t('teamInspector.cloud.model')}</span>
            <select value={modelId} onChange={e => setModelId(e.target.value)} data-testid="team-cloud-model" className={SETTINGS_SELECT}>
              <option value="">{t('teamInspector.cloud.pickModel')}</option>
              {own.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </label>
          <div className="flex items-center gap-3 px-4 py-2.5">
            <p className="min-w-0 flex-1 text-sw-sm text-surface-400">{t('teamInspector.cloud.moveHint')}</p>
            <button onClick={() => { void run('pack', () => window.api.moveTeamToCloud(teamId, { modelPresetId: modelId })) }}
              disabled={!modelId || hasKey !== true} className={SETTINGS_BUTTON} data-testid="team-cloud-move">{t('teamInspector.cloud.move')}</button>
          </div>
        </>
      )}
      {failed}
    </>
  )
}
