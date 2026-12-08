/**
 * 启动时间线：每个阶段记一笔「距进程出生多少毫秒」。
 *
 * 永久诊断，不是拐杖：启动变慢时先看这张表，不靠猜（2026-11-18 第一次量：窗口要等登录 shell
 * 探针、沙箱、技能扫描、会话库全部就绪才创建，这一段在真实环境里占了启动的一大半）。
 * 只记不改行为；同名阶段只认第一次。读法：
 *   - 主进程日志里 `[Startup]` 那一行（窗口首次出画后打一次）
 *   - 真机脚本：`app.evaluate(() => globalThis.__openpipalStartup)`
 */
const born = typeof process.getCreationTime === 'function' ? process.getCreationTime() ?? Date.now() : Date.now()
const marks: Record<string, number> = {}

export function markStartup(name: string): void {
  if (!(name in marks)) marks[name] = Math.round(Date.now() - born)
}

export function startupTimeline(): Record<string, number> {
  return { ...marks }
}

export function formatStartupTimeline(): string {
  return Object.entries(marks).map(([name, ms]) => `${name} ${ms}`).join(' · ')
}

;(globalThis as { __openpipalStartup?: Record<string, number> }).__openpipalStartup = marks
markStartup('bundle-start')
