import { Shield, ShieldAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { PermissionRequestData } from '../../types'
import { toolLabel } from '../../chat/toolPhrases'
import { permissionArgEntries, permissionSeverity } from '../../chat/needsYou'
import { Button } from '../ui'
import { NeedsCard } from './NeedsCard'

/**
 * 要你点头的一件事：说清要做什么、为什么问，要执行的内容放在一块安静的灰底里。
 * 对话里的 AI 和应用自己的 Pal 用的是同一张卡——谁在问写在 `who` 里（对话里不用写，就是眼前这位）。
 */
export function PermissionCard({ request, who, more, sessionAllow, onRespond }: {
  request: PermissionRequestData
  /** 是谁要做这件事（应用的 Pal 才写：「待办看板」的 Pal） */
  who?: string
  more?: string
  /** 给不给「本次对话都允许」 */
  sessionAllow?: boolean
  onRespond: (approved: boolean, forSession?: boolean) => void
}) {
  const { t } = useTranslation()
  const severity = permissionSeverity(request)
  const args = permissionArgEntries(request.args)
  const title = severity === 'danger'
    ? t('chat.permission.highRiskConfirmation')
    : severity === 'delete' ? t('chat.permission.deleteConfirmation') : t('chat.permission.confirmation')

  return (
    <NeedsCard
      kind="permission"
      tone={severity === 'danger' ? 'danger' : 'warning'}
      icon={severity === 'danger' ? <ShieldAlert strokeWidth={1.75} /> : <Shield strokeWidth={1.75} />}
      title={title}
      description={who ? `${who} · ${request.reason}` : request.reason}
      meta={more}
      // 「本次对话都允许」是次一级的动作，靠左；后备通道没有这一档
      lead={sessionAllow ? (
        <Button variant="ghost" data-testid="needs-you-allow-session" onClick={() => onRespond(true, true)}>
          {t('chat.permission.allowForSession')}
        </Button>
      ) : undefined}
      actions={(
        <>
          <Button data-testid="needs-you-deny" onClick={() => onRespond(false)}>{t('chat.permission.deny')}</Button>
          {/* 会删东西 / 不可逆的那种，主操作是红的 */}
          <Button variant={severity === 'normal' ? 'primary' : 'danger'} data-testid="needs-you-allow" onClick={() => onRespond(true)}>
            {t('chat.permission.allow')}
          </Button>
        </>
      )}
    >
      <div className="op-needs-quote" data-testid="needs-you-detail">
        <div className="text-ink-tertiary">{toolLabel(request.tool, t)}</div>
        {args.map(({ key, value }) => (
          <div key={key} className="mt-1 flex gap-1.5">
            <span className="shrink-0 text-ink-tertiary">{key}:</span>
            <span className="min-w-0 whitespace-pre-wrap font-mono text-ink-primary [overflow-wrap:anywhere]">{value}</span>
          </div>
        ))}
      </div>
    </NeedsCard>
  )
}
