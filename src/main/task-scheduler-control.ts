import type { Task, TaskTrigger } from './task-store'

export interface TaskSchedulerControl {
  schedule(task: Task): void
  unschedule(taskId: string): void
  reschedule(taskId: string): void
  /** 按触发配置试算下一次运行时间；cron / 固定时间写错会抛错。manage_task 写任务文件前拿它校验 */
  nextRun(trigger: TaskTrigger): number | undefined
}

let control: TaskSchedulerControl | null = null

export function registerTaskSchedulerControl(next: TaskSchedulerControl): void {
  control = next
}

export function getTaskSchedulerControl(): TaskSchedulerControl {
  if (!control) {
    throw new Error('任务调度器尚未初始化')
  }
  return control
}
