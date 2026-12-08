/**
 * TeamHaltBar —— 团队停着时顶替输入框的那一条：说清现在是什么状态，给出能做的事。
 *   暂停 / 归档：「继续 / 恢复」（状态写在 team.md 里，team-store 的 TeamStatus）
 *   在云端电脑上（或正在搬）：本机这份停着、没有「继续」（不然两边各跑一份）；给「打开」云端那份，
 *   「搬回本机」去团队设置里做（那里有确认）。在不在云端电脑上是主进程算好放在团队列表里的（team.cloud）
 * 停着的团队不收新消息（主进程 teamHaltReason 同样会拒），所以这里不摆一个发不出去的输入框。这里什么都不存。
 */
import { useState } from 'react'
import { Archive, Cloud, Pause } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useAgentStore, type TeamHalt } from '../stores/agentStore'
import { useAppStore } from '../stores/appStore'

const PRIMARY = 'shrink-0 px-3.5 py-1.5 rounded-md bg-brand-500 text-ink-on-accent text-sw-sm font-medium shadow-sm hover:bg-brand-600 disabled:opacity-50 transition-colors'

export function TeamHaltBar({ teamId, halt }: { teamId: string; halt: TeamHalt }) {
  const { t } = useTranslation()
  const setTeamStatus = useAgentStore(s => s.setTeamStatus)
  const cloud = useAgentStore(s => s.teams.find(team => team.id === teamId)?.cloud)
  const [busy, setBusy] = useState(false)
  const resume = async (): Promise<void> => {
    setBusy(true)
    try { await setTeamStatus(teamId, null) } finally { setBusy(false) }
  }

  const Icon = halt === 'cloud' ? Cloud : halt === 'archived' ? Archive : Pause
  const text = halt === 'cloud'
    ? t(cloud === 'moving' ? 'teamOverview.halt.cloudMoving' : 'teamOverview.halt.cloudBar')
    : t(halt === 'archived' ? 'teamOverview.halt.archivedBar' : 'teamOverview.halt.pausedBar')
  const actions = halt === 'cloud'
    ? cloud && cloud !== 'moving' && (
      <>
        <button onClick={() => useAppStore.getState().setTeamSettingsFor(teamId)} data-testid="team-halt-cloud-back"
          className="shrink-0 px-3 py-1.5 rounded-md text-sw-sm text-surface-600 hover:bg-surface-100 transition-colors">
          {t('teamInspector.cloud.back')}
        </button>
        <a href={cloud.url} target="_blank" rel="noreferrer" data-testid="team-halt-cloud-open" className={PRIMARY}>{t('teamOverview.halt.cloudOpen')}</a>
      </>
    )
    : (
      <button onClick={() => { void resume() }} disabled={busy} data-testid="team-halt-resume" className={PRIMARY}>
        {t(halt === 'archived' ? 'teamOverview.halt.restore' : 'teamOverview.halt.resume')}
      </button>
    )
  return (
    <div className="op-composer-dock px-5 pt-2 pb-4">
      <div className="op-composer op-glass op-glass-edge max-w-[880px] mx-auto relative z-10 flex items-center gap-3 px-4 py-3" data-testid="team-halt-bar" data-status={halt}>
        <Icon className={`h-4 w-4 shrink-0 ${halt === 'cloud' ? 'text-brand-500' : 'text-surface-400'}`} strokeWidth={1.75} />
        <p className="min-w-0 flex-1 text-sw-base text-surface-600">{text}</p>
        {actions}
      </div>
    </div>
  )
}
