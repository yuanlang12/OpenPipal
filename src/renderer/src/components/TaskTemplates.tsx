/**
 * TaskTemplates — 任务模板库（Codex 风格网格）
 *
 * 8 个预置模板，点击后填充到 TaskEditor 的 name/prompt 字段。
 */

import type { TFunction } from 'i18next'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { IconButton } from './ui'

export interface TaskTemplate {
  id: BuiltinTaskTemplateId
  icon: string
  name: string
  description: string
  prompt: string
}

const BUILTIN_TEMPLATE_DEFINITIONS = [
  { id: 'dailyBugScan', icon: '🐞' },
  { id: 'weeklyReleaseNotes', icon: '📖' },
  { id: 'yesterdayGitStandup', icon: '💬' },
  { id: 'ciFailureDiagnosis', icon: '🎯' },
  { id: 'miniGameBuilder', icon: '🎮' },
  { id: 'skillGrowthAdvice', icon: '🧠' },
  { id: 'weeklyWorkSummary', icon: '📝' },
  { id: 'performanceComparison', icon: '📊' },
] as const

export type BuiltinTaskTemplateId = (typeof BUILTIN_TEMPLATE_DEFINITIONS)[number]['id']

/** Build the product-owned templates in the active UI locale at render time. */
export function getBuiltinTaskTemplates(t: TFunction): TaskTemplate[] {
  return BUILTIN_TEMPLATE_DEFINITIONS.map(({ id, icon }) => ({
    id,
    icon,
    name: t(`tasks.templates.items.${id}.name`),
    description: t(`tasks.templates.items.${id}.description`),
    prompt: t(`tasks.templates.items.${id}.prompt`),
  }))
}

interface Props {
  onPick: (tpl: TaskTemplate) => void
  onClose: () => void
}

export function TaskTemplates({ onPick, onClose }: Props) {
  const { t } = useTranslation()
  const templates = getBuiltinTaskTemplates(t)

  return (
    <div
      className="op-enter absolute inset-0 z-20 flex flex-col rounded-xl bg-surface-primary"
      onClick={e => e.stopPropagation()}
      role="dialog"
      aria-modal="true"
      aria-label={t('tasks.templates.title')}
    >
      <div className="flex shrink-0 items-center gap-2 px-5 pb-3 pt-5">
        <span className="flex-1 text-sw-lg font-semibold text-ink-primary">
          {t('tasks.templates.title')}
        </span>
        <IconButton icon={<X />} label={t('common.actions.close')} onClick={onClose} />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {templates.map(tpl => (
            <button
              type="button"
              key={tpl.id}
              onClick={() => onPick(tpl)}
              className="op-card op-card-pad min-w-0 text-left transition-colors hover:bg-[var(--sw-list-hover)] focus-visible:outline-none focus-visible:[box-shadow:var(--op-focus-ring)]"
            >
              <div className="mb-2 text-sw-lg leading-none" aria-hidden="true">{tpl.icon}</div>
              <div className="mb-1 break-words text-sw-base font-medium text-ink-primary">
                {tpl.name}
              </div>
              <div className="line-clamp-3 break-words text-sw-sm leading-relaxed text-ink-secondary">
                {tpl.description}
              </div>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
