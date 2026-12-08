/**
 * TaskEditor — Codex 风格的任务编辑器
 *
 * 设计：
 * - 顶部：标题输入 + "使用模板" 按钮
 * - 主区：prompt textarea（占主要空间）
 * - 底部：pill 按钮（作用域 / 时间 / 会话模式）
 *
 * 支持创建/编辑全局任务或 workspace 任务。
 */

import { useState } from 'react'
import type { TFunction } from 'i18next'
import { X, FolderOpen, Clock, MessageSquare, BookOpen, Webhook, Copy, Check, Moon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { Task, TaskTrigger, ScheduleConfig } from '../types'
import type { WorkspaceSummary } from '../stores/agentStore'
import { TaskTemplates } from './TaskTemplates'
import { WorkspaceAvatar } from './agent-mark'
import { Button, IconButton } from './ui'

/** 底部几个选项（作用域 / 时间 / 会话方式）弹出的小菜单：从按钮上方出现，浮在上面所以带阴影 */
const MENU = 'op-pop absolute bottom-full left-0 z-10 mb-1 rounded-lg border border-border bg-surface-primary shadow-md'
const MENU_ITEM = 'w-full px-3 py-2 text-left text-sw-sm transition-colors hover:bg-[var(--sw-list-hover)]'
const MENU_ITEM_ON = 'bg-[var(--sw-list-active)] text-ink-primary'
const FIELD_LABEL = 'mb-1 block text-sw-xs font-medium text-ink-secondary'

/** Pal 的身份一律走头像组件（捏过就是 Mark，没捏过是它的 emoji），不拼成字符串——拼了就又回到"这里更新了那里没有" */
const palLabel = (ws: WorkspaceSummary): React.ReactNode => (
  <><span className="mr-1.5 inline-flex align-middle"><WorkspaceAvatar workspaceId={ws.id} size={14} /></span>{ws.name}</>
)

interface Props {
  task?: Task
  /** 预填：workspace 内创建任务时锁死 workspaceId */
  lockedWorkspaceId?: string
  /** 可选的 workspace 列表（用于全局模式下切换作用域） */
  workspaces?: WorkspaceSummary[]
  /** 可选的 agent 模板列表 */
  onSave: (data: Omit<Task, 'id' | 'createdAt' | 'updatedAt'>) => void
  onCancel: () => void
  onDelete?: () => void
}

type ScheduleMode = 'daily' | 'weekdays' | 'weekly' | 'interval' | 'cron'

const WEEKDAY_KEYS: Record<string, string> = {
  mon: 'tasks.weekdays.mon',
  tue: 'tasks.weekdays.tue',
  wed: 'tasks.weekdays.wed',
  thu: 'tasks.weekdays.thu',
  fri: 'tasks.weekdays.fri',
  sat: 'tasks.weekdays.sat',
  sun: 'tasks.weekdays.sun',
}

const SCHEDULE_MODE_KEYS: Record<ScheduleMode, string> = {
  daily: 'tasks.editor.schedule.modes.daily',
  weekdays: 'tasks.editor.schedule.modes.weekdays',
  weekly: 'tasks.editor.schedule.modes.weekly',
  interval: 'tasks.editor.schedule.modes.interval',
  cron: 'tasks.editor.schedule.modes.cron',
}

function translatedWeekday(day: string, t: TFunction): string {
  const key = WEEKDAY_KEYS[day]
  return key ? t(key) : day
}

function scheduleFromConfig(cfg?: ScheduleConfig): ScheduleMode {
  if (!cfg) return 'daily'
  if (cfg.type === 'cron') return 'cron'
  if (cfg.type === 'interval') return 'interval'
  // fixed
  const days = cfg.days || []
  if (days.length === 0) return 'daily'
  if (days.length === 5 && ['mon','tue','wed','thu','fri'].every(d => days.includes(d))) return 'weekdays'
  return 'weekly'
}

type TriggerKind = 'schedule' | 'webhook'

export function TaskEditor({ task, lockedWorkspaceId, workspaces = [], onSave, onCancel, onDelete }: Props) {
  const { t } = useTranslation()
  const existingSchedule = task?.trigger.type === 'schedule' ? task.trigger.schedule : undefined
  const existingWebhookSecret = task?.trigger.type === 'webhook' ? task.trigger.secret : undefined

  const [name, setName] = useState(task?.name || '')
  const [prompt, setPrompt] = useState(task?.prompt || '')
  const [workspaceId, setWorkspaceId] = useState<string | undefined>(lockedWorkspaceId || task?.workspaceId)
  const [convMode, setConvMode] = useState<'persistent' | 'per-run'>(task?.conversationMode || 'per-run')

  const [triggerKind, setTriggerKind] = useState<TriggerKind>(task?.trigger.type === 'webhook' ? 'webhook' : 'schedule')
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>(scheduleFromConfig(existingSchedule))
  const [time, setTime] = useState(existingSchedule?.time || '09:00')
  const [weekday, setWeekday] = useState(existingSchedule?.days?.[0] || 'mon')
  const [intervalMin, setIntervalMin] = useState(existingSchedule?.intervalMs ? Math.round(existingSchedule.intervalMs / 60000) : 30)
  const [cron, setCron] = useState(existingSchedule?.cron || '0 9 * * *')
  const [webhookSecret, setWebhookSecret] = useState(existingWebhookSecret || '')
  const [copiedWebhook, setCopiedWebhook] = useState(false)
  // 智能免打扰：undefined/true = 开启，false = 关闭
  const [smartSilence, setSmartSilence] = useState<boolean>(task?.smartSilence !== false)

  const [showScopeMenu, setShowScopeMenu] = useState(false)
  const [showScheduleMenu, setShowScheduleMenu] = useState(false)
  const [showConvMenu, setShowConvMenu] = useState(false)
  const [showTemplates, setShowTemplates] = useState(false)

  const buildTrigger = (): TaskTrigger => {
    if (triggerKind === 'webhook') {
      return { type: 'webhook', secret: webhookSecret.trim() || undefined }
    }
    const schedule: ScheduleConfig = scheduleMode === 'cron'
      ? { type: 'cron', cron }
      : scheduleMode === 'interval'
      ? { type: 'interval', intervalMs: intervalMin * 60000 }
      : scheduleMode === 'daily'
      ? { type: 'fixed', time }
      : scheduleMode === 'weekdays'
      ? { type: 'fixed', time, days: ['mon','tue','wed','thu','fri'] }
      : { type: 'fixed', time, days: [weekday] }
    return { type: 'schedule', schedule }
  }

  const webhookUrl = task?.id ? `http://localhost:3031/webhook/task/${task.id}` : ''

  const copyWebhookCurl = async (): Promise<void> => {
    if (!webhookUrl || !webhookSecret.trim()) return
    const curl = `curl -X POST -H 'X-OpenPipal-Secret: ${webhookSecret.trim()}' '${webhookUrl}'`
    await navigator.clipboard.writeText(curl)
    setCopiedWebhook(true)
    setTimeout(() => setCopiedWebhook(false), 2000)
  }

  const handleSave = (): void => {
    if (!name.trim() || !prompt.trim()) return
    if (triggerKind === 'webhook' && !webhookSecret.trim()) return
    onSave({
      name: name.trim(),
      enabled: task?.enabled ?? true,
      workspaceId: workspaceId || undefined,
      trigger: buildTrigger(),
      prompt: prompt.trim(),
      conversationMode: convMode,
      smartSilence,  // 开启时存 true、关闭时存 false（都显式写入）
      boundConversationId: task?.boundConversationId,
      silentLog: task?.silentLog,
      lastRun: task?.lastRun,
      lastResult: task?.lastResult,
      nextRun: undefined
    })
  }

  const scheduleLabel = (): string => {
    switch (scheduleMode) {
      case 'daily': return t('tasks.trigger.dailyAt', { time })
      case 'weekdays': return t('tasks.trigger.weekdaysAt', { time })
      case 'weekly': return t('tasks.editor.schedule.weeklyAt', {
        day: translatedWeekday(weekday, t),
        time,
      })
      case 'interval': return t('tasks.trigger.intervalMinutes', { minutes: intervalMin })
      case 'cron': return t('tasks.trigger.cron', { cron })
    }
  }

  const scopeLabel = (): React.ReactNode => {
    if (lockedWorkspaceId) {
      const ws = workspaces.find(w => w.id === lockedWorkspaceId)
      return ws ? palLabel(ws) : t('tasks.editor.scope.currentAgent')
    }
    if (workspaceId) {
      const ws = workspaces.find(w => w.id === workspaceId)
      return ws ? palLabel(ws) : 'Workspace'
    }
    return t('tasks.editor.scope.selectAgent')
  }

  const convModeLabel = (): string =>
    convMode === 'persistent'
      ? t('tasks.editor.conversation.persistentShort')
      : t('tasks.editor.conversation.perRunShort')

  const applyTemplate = (tpl: { name: string; prompt: string }): void => {
    setName(tpl.name)
    setPrompt(tpl.prompt)
    setShowTemplates(false)
  }

  const canSave = name.trim() && prompt.trim() && (triggerKind !== 'webhook' || webhookSecret.trim())

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4" onClick={onCancel}>
      <div
        className="op-pop relative flex max-h-[85vh] w-full max-w-[640px] flex-col overflow-hidden rounded-xl border border-border bg-surface-primary shadow-xl"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={task ? t('tasks.editor.editTitle') : t('tasks.editor.createTitle')}
      >
        {/* 顶部：标题 + 模板入口 + 关闭 */}
        <div className="flex shrink-0 items-center gap-2 px-5 pb-3 pt-5">
          <input
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder={t('tasks.editor.namePlaceholder')}
            className="min-w-0 flex-1 bg-transparent text-sw-lg font-semibold text-ink-primary outline-none placeholder:text-ink-tertiary"
          />
          <Button size="sm" icon={<BookOpen />} onClick={() => setShowTemplates(true)}>
            {t('tasks.editor.useTemplate')}
          </Button>
          <IconButton icon={<X />} label={t('common.actions.close')} onClick={onCancel} />
        </div>

        {/* 主区：prompt textarea */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-2">
          <textarea
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            placeholder={t('tasks.editor.promptPlaceholder')}
            className="h-72 w-full resize-none bg-transparent text-sw-base leading-relaxed text-ink-primary outline-none placeholder:text-ink-tertiary"
          />
        </div>

        {/* 底部：选项 + 操作。窄窗时选项一行、操作一行；菜单在窄窗时贴着选项行的左边出，不被裁 */}
        <div className="flex shrink-0 flex-col gap-3 border-t border-border px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative flex min-w-0 flex-wrap items-center gap-2 sm:flex-1">
            {/* 作用域 */}
            {!lockedWorkspaceId && (
              <div className="sm:relative">
                <Button
                  size="sm"
                  icon={<FolderOpen />}
                  aria-expanded={showScopeMenu}
                  onClick={() => { setShowScopeMenu(v => !v); setShowScheduleMenu(false); setShowConvMenu(false) }}
                >
                  {scopeLabel()}
                </Button>
                {showScopeMenu && (
                  <ScopeMenu
                    workspaces={workspaces}
                    selectedWs={workspaceId}
                    onPickGlobal={() => { setWorkspaceId(undefined); setShowScopeMenu(false) }}
                    onPickWs={(id) => { setWorkspaceId(id); setShowScopeMenu(false) }}
                  />
                )}
              </div>
            )}
            {lockedWorkspaceId && (
              <div className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2.5 text-sw-sm text-ink-tertiary">
                <FolderOpen className="h-3.5 w-3.5" /> {scopeLabel()}
              </div>
            )}

            {/* 触发 — 定时 / Webhook */}
            <div className="sm:relative">
              <Button
                size="sm"
                icon={triggerKind === 'webhook' ? <Webhook /> : <Clock />}
                aria-expanded={showScheduleMenu}
                onClick={() => { setShowScheduleMenu(v => !v); setShowScopeMenu(false); setShowConvMenu(false) }}
              >
                {triggerKind === 'webhook'
                  ? <>{t('tasks.trigger.webhook')}{webhookSecret ? ' 🔒' : ''}</>
                  : scheduleLabel()}
              </Button>
              {showScheduleMenu && (
                <TriggerMenu
                  kind={triggerKind} setKind={setTriggerKind}
                  mode={scheduleMode} setMode={setScheduleMode}
                  time={time} setTime={setTime}
                  weekday={weekday} setWeekday={setWeekday}
                  intervalMin={intervalMin} setIntervalMin={setIntervalMin}
                  cron={cron} setCron={setCron}
                  webhookSecret={webhookSecret} setWebhookSecret={setWebhookSecret}
                  webhookUrl={webhookUrl}
                  copyWebhookCurl={copyWebhookCurl}
                  copiedWebhook={copiedWebhook}
                  onClose={() => setShowScheduleMenu(false)}
                />
              )}
            </div>

            {/* 会话方式 */}
            <div className="sm:relative">
              <Button
                size="sm"
                icon={<MessageSquare />}
                aria-expanded={showConvMenu}
                onClick={() => { setShowConvMenu(v => !v); setShowScopeMenu(false); setShowScheduleMenu(false) }}
              >
                {convModeLabel()}
              </Button>
              {showConvMenu && (
                <div className={`${MENU} w-56 py-1`}>
                  {(['per-run', 'persistent'] as const).map(m => (
                    <button
                      type="button"
                      key={m}
                      onClick={() => { setConvMode(m); setShowConvMenu(false) }}
                      className={`${MENU_ITEM} ${convMode === m ? MENU_ITEM_ON : 'text-ink-secondary'}`}
                    >
                      <div className="font-medium">
                        {m === 'per-run'
                          ? t('tasks.editor.conversation.perRunTitle')
                          : t('tasks.editor.conversation.persistentTitle')}
                      </div>
                      <div className="mt-0.5 text-sw-xs text-ink-tertiary">
                        {m === 'per-run'
                          ? t('tasks.editor.conversation.perRunDescription')
                          : t('tasks.editor.conversation.persistentDescription')}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 智能免打扰：开着是普通样子，关了划掉变浅 */}
            <Button
              size="sm"
              icon={<Moon />}
              aria-pressed={smartSilence}
              onClick={() => setSmartSilence(v => !v)}
              title={smartSilence
                ? t('tasks.editor.smartSilence.enabledTitle')
                : t('tasks.editor.smartSilence.disabledTitle')
              }
              className={smartSilence ? '' : 'text-ink-tertiary line-through'}
            >
              {smartSilence
                ? t('tasks.editor.smartSilence.enabledLabel')
                : t('tasks.editor.smartSilence.disabledLabel')}
            </Button>
          </div>

          {/* 操作按钮：主操作在右 */}
          <div className="flex shrink-0 items-center justify-end gap-2">
            {task && onDelete && (
              <Button variant="ghost" onClick={onDelete} className="text-danger hover:text-danger">
                {t('tasks.actions.delete')}
              </Button>
            )}
            <Button variant="ghost" onClick={onCancel}>
              {t('common.actions.cancel')}
            </Button>
            <Button variant="primary" onClick={handleSave} disabled={!canSave}>
              {task ? t('common.actions.save') : t('tasks.actions.create')}
            </Button>
          </div>
        </div>

        {/* 模板选择弹窗 */}
        {showTemplates && (
          <TaskTemplates
            onPick={applyTemplate}
            onClose={() => setShowTemplates(false)}
          />
        )}
      </div>
    </div>
  )
}

// ---- 子组件：作用域选择菜单 ----

function ScopeMenu({
  workspaces, selectedWs,
  onPickGlobal, onPickWs
}: {
  workspaces: WorkspaceSummary[]
  selectedWs?: string
  onPickGlobal: () => void
  onPickWs: (id: string) => void
}) {
  const { t } = useTranslation()

  return (
    <div className={`${MENU} max-h-72 w-60 overflow-y-auto py-1`}>
      <button
        type="button"
        onClick={onPickGlobal}
        className={`${MENU_ITEM} ${!selectedWs ? MENU_ITEM_ON : 'text-ink-secondary'}`}
      >
        <div className="font-medium">🌐 {t('tasks.editor.scope.globalCurrentRole')}</div>
      </button>
      {workspaces.length > 0 && (
        <>
          <div className="px-3 pb-1 pt-2 text-sw-xs text-ink-tertiary">
            {t('tasks.editor.scope.workspaceAgents')}
          </div>
          {workspaces.map(w => (
            <button
              type="button"
              key={w.id}
              onClick={() => onPickWs(w.id)}
              className={`${MENU_ITEM} ${selectedWs === w.id ? MENU_ITEM_ON : 'text-ink-secondary'}`}
            >
              {palLabel(w)}
            </button>
          ))}
        </>
      )}
    </div>
  )
}

// ---- 子组件：时间配置菜单 ----

function TriggerMenu({
  kind, setKind,
  mode, setMode, time, setTime, weekday, setWeekday,
  intervalMin, setIntervalMin, cron, setCron,
  webhookSecret, setWebhookSecret, webhookUrl, copyWebhookCurl, copiedWebhook,
  onClose
}: {
  kind: TriggerKind; setKind: (k: TriggerKind) => void
  mode: ScheduleMode; setMode: (m: ScheduleMode) => void
  time: string; setTime: (v: string) => void
  weekday: string; setWeekday: (v: string) => void
  intervalMin: number; setIntervalMin: (v: number) => void
  cron: string; setCron: (v: string) => void
  webhookSecret: string; setWebhookSecret: (v: string) => void
  webhookUrl: string
  copyWebhookCurl: () => Promise<void>
  copiedWebhook: boolean
  onClose: () => void
}) {
  const { t } = useTranslation()

  return (
    <div className={`${MENU} w-80 p-3`}>
      {/* 触发类型切换：定时 / Webhook */}
      <div className="mb-3 flex gap-1 rounded-md bg-surface-secondary p-0.5">
        <Button size="sm" variant={kind === 'schedule' ? 'secondary' : 'ghost'} aria-pressed={kind === 'schedule'} icon={<Clock />} onClick={() => setKind('schedule')} className="flex-1">
          {t('tasks.editor.trigger.schedule')}
        </Button>
        <Button size="sm" variant={kind === 'webhook' ? 'secondary' : 'ghost'} aria-pressed={kind === 'webhook'} icon={<Webhook />} onClick={() => setKind('webhook')} className="flex-1">
          {t('tasks.trigger.webhook')}
        </Button>
      </div>

      {/* Webhook 配置 */}
      {kind === 'webhook' && (
        <div className="space-y-3">
          {webhookUrl ? (
            <>
              <div>
                <label className={FIELD_LABEL}>{t('tasks.editor.trigger.webhookUrlLabel')}</label>
                <div className="flex items-center gap-1">
                  <input readOnly value={webhookUrl}
                    className="op-input op-input-sm min-w-0 flex-1 bg-surface-secondary font-mono text-ink-secondary" />
                  <IconButton
                    size="sm"
                    icon={copiedWebhook ? <Check className="text-success" /> : <Copy />}
                    label={t('tasks.editor.trigger.copyCurl')}
                    onClick={() => { void copyWebhookCurl() }}
                  />
                </div>
              </div>
              <div>
                <label className={FIELD_LABEL}>{t('tasks.editor.trigger.secretLabel')}</label>
                <input value={webhookSecret} onChange={e => setWebhookSecret(e.target.value)}
                  placeholder={t('tasks.editor.trigger.secretPlaceholder')}
                  className="op-input op-input-sm" />
              </div>
            </>
          ) : (
            <p className="py-4 text-center text-sw-sm text-ink-tertiary">
              {t('tasks.editor.trigger.webhookPending')}
            </p>
          )}
        </div>
      )}

      {/* 定时配置 */}
      {kind === 'schedule' && <>
      <div className="mb-3 flex flex-wrap gap-1">
        {(Object.keys(SCHEDULE_MODE_KEYS) as ScheduleMode[]).map(m => (
          <Button key={m} size="sm" variant={mode === m ? 'secondary' : 'ghost'} aria-pressed={mode === m} onClick={() => setMode(m)}>
            {t(SCHEDULE_MODE_KEYS[m])}
          </Button>
        ))}
      </div>

      {(mode === 'daily' || mode === 'weekdays') && (
        <div>
          <label className={FIELD_LABEL}>{t('tasks.editor.schedule.time')}</label>
          <input type="time" value={time} onChange={e => setTime(e.target.value)}
            className="op-input op-input-sm" />
        </div>
      )}
      {mode === 'weekly' && (
        <div className="space-y-3">
          <div>
            <label className={FIELD_LABEL}>{t('tasks.editor.schedule.weekday')}</label>
            <div className="flex flex-wrap gap-1">
              {['mon','tue','wed','thu','fri','sat','sun'].map(d => (
                <Button
                  key={d}
                  size="sm"
                  variant={weekday === d ? 'secondary' : 'ghost'}
                  aria-pressed={weekday === d}
                  onClick={() => setWeekday(d)}
                  className="w-8 px-0"
                >{translatedWeekday(d, t)}</Button>
              ))}
            </div>
          </div>
          <div>
            <label className={FIELD_LABEL}>{t('tasks.editor.schedule.time')}</label>
            <input type="time" value={time} onChange={e => setTime(e.target.value)}
              className="op-input op-input-sm" />
          </div>
        </div>
      )}
      {mode === 'interval' && (
        <div className="flex items-center gap-2">
          <span className="text-sw-sm text-ink-secondary">{t('tasks.editor.schedule.intervalPrefix')}</span>
          <input type="number" min={1} value={intervalMin} onChange={e => setIntervalMin(Number(e.target.value))}
            className="op-input op-input-sm w-20" />
          <span className="text-sw-sm text-ink-secondary">{t('tasks.editor.schedule.intervalSuffix')}</span>
        </div>
      )}
      {mode === 'cron' && (
        <div>
          <label className={FIELD_LABEL}>{t('tasks.editor.schedule.cronLabel')}</label>
          <input value={cron} onChange={e => setCron(e.target.value)} placeholder="0 9 * * 1-5"
            className="op-input op-input-sm font-mono" />
        </div>
      )}
      </>}

      <div className="mt-3 flex justify-end">
        <Button size="sm" onClick={onClose}>
          {t('common.actions.confirm')}
        </Button>
      </div>
    </div>
  )
}
