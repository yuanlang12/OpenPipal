/**
 * TasksPanel — 主导航的"任务"面板
 *
 * 展示所有任务（全局 + workspace），统一入口创建/编辑。
 * 取代旧的 ScheduledTasksPanel。
 */

import { useEffect, useMemo, useState } from 'react'
import { Plus, Clock, Play, Pause, Edit2, Trash2, CheckCircle, AlertCircle, Moon, Zap } from 'lucide-react'
import { Button, EmptyState, IconButton, Page } from './ui'
import type { Task } from '../types'
import { useTaskStore } from '../stores/taskStore'
import { useAgentStore } from '../stores/agentStore'
import { TaskEditor } from './TaskEditor'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { formatLocaleDate, getCalendarTimeParts } from '../i18n/formatters'

const WEEKDAY_KEYS: Record<string, string> = {
  mon: 'tasks.weekdays.mon',
  tue: 'tasks.weekdays.tue',
  wed: 'tasks.weekdays.wed',
  thu: 'tasks.weekdays.thu',
  fri: 'tasks.weekdays.fri',
  sat: 'tasks.weekdays.sat',
  sun: 'tasks.weekdays.sun',
}
const WORKDAY_IDS = ['mon', 'tue', 'wed', 'thu', 'fri'] as const

export function isExactWorkdaySet(days: readonly unknown[]): boolean {
  const normalized = new Set(days.flatMap(day => (
    typeof day === 'string' ? [day.toLowerCase()] : []
  )))
  return normalized.size === WORKDAY_IDS.length && WORKDAY_IDS.every(day => normalized.has(day))
}

export function taskTriggerLabel(task: Task, t: TFunction, locale: string): string {
  if (task.trigger.type === 'webhook') return t('tasks.trigger.webhook')
  if (task.trigger.type === 'gate') return t('tasks.trigger.gate')
  const s = task.trigger.schedule
  if (s.type === 'fixed') {
    const days: readonly unknown[] = Array.isArray(s.days) ? s.days : []
    if (days.length === 0) return t('tasks.trigger.dailyAt', { time: s.time })
    if (isExactWorkdaySet(days)) return t('tasks.trigger.weekdaysAt', { time: s.time })
    const labels = days.flatMap(day => {
      if (typeof day !== 'string') return []
      const key = WEEKDAY_KEYS[day.toLowerCase()]
      return [key ? t(key) : day]
    }).join('/')
    return t('tasks.trigger.selectedDaysAt', { days: labels, time: s.time })
  }
  if (s.type === 'interval') {
    const minutes = new Intl.NumberFormat(locale).format(Math.round((s.intervalMs || 60000) / 60000))
    return t('tasks.trigger.intervalMinutes', { minutes })
  }
  return t('tasks.trigger.cron', { cron: s.cron })
}

function statusBadge(task: Task, t: TFunction): JSX.Element | null {
  if (!task.lastResult) return null
  if (task.lastResult.status === 'success') {
    return <CheckCircle role="img" aria-label={t('tasks.status.success')} className="h-3.5 w-3.5 shrink-0 text-success" />
  }
  return <AlertCircle role="img" aria-label={t('tasks.status.error')} className="h-3.5 w-3.5 shrink-0 text-danger" />
}

export function TasksPanel() {
  const { t: translate, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage || i18n.language
  const { tasks, loading, loadTasks, createTask, updateTask, deleteTask, toggleTask, triggerNow, patchTask } = useTaskStore()
  const { workspaces, teams, loadWorkspaces, loadTeams } = useAgentStore()

  const [editing, setEditing] = useState<Task | null>(null)
  const [showCreate, setShowCreate] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null)
  const [triggeringId, setTriggeringId] = useState<string | null>(null)

  const handleTrigger = async (id: string): Promise<void> => {
    if (triggeringId) return
    setTriggeringId(id)
    const result = await triggerNow(id)
    setTimeout(() => setTriggeringId(null), 1500)
    if (!result.ok && result.error) {
      console.warn(`[Task] 立即触发: ${result.error}`)
    }
  }

  const formatAuditTime = (ts: number): string => {
    const parts = getCalendarTimeParts(ts, locale)
    if (parts.kind === 'today') return parts.time
    if (parts.kind === 'yesterday') return translate('tasks.time.yesterday', { time: parts.time })
    return parts.dateTime
  }

  useEffect(() => {
    loadTasks()
    loadWorkspaces()
    loadTeams()

    // 订阅任务执行事件，实时更新 UI
    if (!window.api?.onTaskExecuted) return
    const unsub = window.api.onTaskExecuted((taskId: string, result: any, silent?: boolean) => {
      if (silent) {
        // 静默触发：silentLog 变了，全量刷新
        loadTasks()
      } else {
        patchTask(taskId, { lastResult: result, lastRun: result.timestamp })
      }
    })
    return unsub
  }, [])

  const workspaceNameMap = useMemo(() => {
    const m = new Map<string, string>()
    for (const w of workspaces) m.set(w.id, w.name)
    return m
  }, [workspaces])


  const teamNameMap = useMemo(() => new Map(teams.map(x => [x.id, x.name])), [teams])

  const scopeLabel = (t: Task): string => {
    if (t.teamId) return `👥 ${teamNameMap.get(t.teamId) || t.teamId.slice(0, 8)}${t.channel ? ` › ${t.channel}` : ''}`
    if (t.workspaceId) return `🤖 ${workspaceNameMap.get(t.workspaceId) || t.workspaceId.slice(0,8)}`
    return `🌐 ${translate('tasks.scope.global')}`
  }

  const handleCreate = async (data: Omit<Task, 'id' | 'createdAt' | 'updatedAt'>): Promise<void> => {
    await createTask(data)
    setShowCreate(false)
  }

  const handleUpdate = async (data: Omit<Task, 'id' | 'createdAt' | 'updatedAt'>): Promise<void> => {
    if (!editing) return
    await updateTask(editing.id, data)
    setEditing(null)
  }

  const handleDelete = async (id: string): Promise<void> => {
    await deleteTask(id)
    setEditing(null)
    setConfirmDeleteId(null)
  }

  return (
    <>
      <Page
        className="[&_.op-page-header]:flex-wrap"
        title={translate('tasks.title')}
        subtitle={translate('tasks.subtitle')}
        actions={(
          <Button variant="primary" icon={<Plus />} onClick={() => setShowCreate(true)}>
            {translate('tasks.actions.create')}
          </Button>
        )}
      >
        {loading ? (
          <p className="py-16 text-center text-sw-base text-ink-tertiary">{translate('tasks.loading')}</p>
        ) : tasks.length === 0 ? (
          <EmptyState
            icon={<Clock />}
            title={translate('tasks.empty.title')}
            action={<Button onClick={() => setShowCreate(true)}>{translate('tasks.empty.action')}</Button>}
          />
        ) : (
          <ul className="op-card divide-y divide-border overflow-hidden">
            {tasks.map(t => (
              <li key={t.id}>
              <div className="group flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-[var(--sw-list-hover)]">
                <IconButton
                  icon={t.enabled ? <Play className="fill-current" /> : <Pause className="fill-current" />}
                  label={t.enabled ? translate('tasks.actions.pause') : translate('tasks.actions.enable')}
                  active={t.enabled}
                  onClick={() => toggleTask(t.id, !t.enabled)}
                  className={t.enabled ? 'text-ink-primary' : ''}
                />

                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    {/* 名字最多两行：挂靠 400 宽时右边要给悬停按钮留位置，一行只放得下四五个字 */}
                    <p className={`min-w-0 line-clamp-2 break-words text-sw-base font-medium ${t.enabled ? 'text-ink-primary' : 'text-ink-secondary'}`} title={t.name}>
                      {t.name}
                    </p>
                    {statusBadge(t, translate)}
                    {t.silentLog && t.silentLog.length > 0 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          setExpandedLogId(prev => prev === t.id ? null : t.id)
                        }}
                        title={translate('tasks.silent.historyTitle', {
                          count: t.silentLog.length,
                          action: expandedLogId === t.id
                            ? translate('tasks.silent.collapse')
                            : translate('tasks.silent.viewHistory'),
                        })}
                        aria-expanded={expandedLogId === t.id}
                        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-info-bg px-1.5 text-sw-xs leading-5 text-info transition-shadow hover:[box-shadow:inset_0_0_0_1px_var(--sw-info)] aria-expanded:[box-shadow:inset_0_0_0_1px_var(--sw-info)] focus-visible:outline-none focus-visible:[box-shadow:var(--op-focus-ring)]"
                      >
                        <Moon className="h-3 w-3" /> {t.silentLog.length}
                      </button>
                    )}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sw-sm text-ink-tertiary">
                    <span>{scopeLabel(t)}</span>
                    <span aria-hidden>·</span>
                    <span>{taskTriggerLabel(t, translate, locale)}</span>
                    {t.nextRun && t.enabled && (
                      <>
                        <span aria-hidden>·</span>
                        <span>{translate('tasks.nextRun', {
                          date: formatLocaleDate(t.nextRun, locale, {
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          }),
                        })}</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                  <IconButton
                    size="sm"
                    icon={<Zap className={triggeringId === t.id ? 'fill-current animate-pulse' : ''} />}
                    label={!t.enabled
                      ? translate('tasks.actions.disabled')
                      : triggeringId === t.id
                        ? translate('tasks.actions.running')
                        : translate('tasks.actions.runNow')}
                    onClick={() => handleTrigger(t.id)}
                    disabled={!t.enabled || triggeringId === t.id}
                  />
                  <IconButton size="sm" icon={<Edit2 />} label={translate('tasks.actions.edit')} onClick={() => setEditing(t)} />
                  {confirmDeleteId === t.id ? (
                    <Button size="sm" variant="danger" onClick={() => handleDelete(t.id)}>
                      {translate('tasks.actions.confirmDelete')}
                    </Button>
                  ) : (
                    <IconButton size="sm" icon={<Trash2 />} label={translate('tasks.actions.delete')} onClick={() => setConfirmDeleteId(t.id)} />
                  )}
                </div>
              </div>
              {/* 静默审计日志展开面板 */}
              {expandedLogId === t.id && t.silentLog && t.silentLog.length > 0 && (
                <div className="op-enter mb-3 ml-14 mr-4 overflow-hidden rounded-md border border-border bg-surface-secondary">
                  <div className="flex items-start gap-1.5 border-b border-border px-3 py-1.5 text-sw-xs text-ink-secondary">
                    <Moon className="mt-0.5 h-3 w-3 shrink-0 text-info" />
                    <span className="min-w-0 break-words">
                      {translate('tasks.silent.header', { count: t.silentLog.length })}
                    </span>
                  </div>
                  <div className="max-h-48 divide-y divide-border overflow-y-auto">
                    {[...t.silentLog].reverse().map((entry, i) => (
                      <div key={i} className="flex items-start gap-2 px-3 py-1.5 text-sw-xs">
                        <span className="shrink-0 font-mono text-ink-tertiary">{formatAuditTime(entry.timestamp)}</span>
                        {entry.source && (
                          <span className="shrink-0 font-medium text-info">[{entry.source}]</span>
                        )}
                        <span className="min-w-0 break-words text-ink-secondary" title={entry.reason}>{entry.reason}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              </li>
            ))}
          </ul>
        )}
      </Page>

      {/* 创建/编辑 Modal */}
      {showCreate && (
        <TaskEditor
          workspaces={workspaces}
          onSave={handleCreate}
          onCancel={() => setShowCreate(false)}
        />
      )}
      {editing && (
        <TaskEditor
          task={editing}
          workspaces={workspaces}
          onSave={handleUpdate}
          onCancel={() => setEditing(null)}
          onDelete={() => handleDelete(editing.id)}
        />
      )}
    </>
  )
}
