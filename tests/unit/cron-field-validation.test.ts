import { describe, expect, it } from 'vitest'
import { computeNextCronTime } from '../../src/main/scheduler'

describe('cron field validation', () => {
  // 步长为 0 曾让解析循环永不结束；任务文件先落盘再调度，于是每次启动都卡死主进程
  it.each(['*/0 * * * *', '*/x * * * *', '5-1 * * * *', '0-99 * * * *', '0 0-30/0 * * *'])(
    'rejects %s instead of looping',
    (expr) => {
      expect(() => computeNextCronTime(expr)).toThrow()
    }
  )

  it('still accepts ordinary step and range forms', () => {
    const after = new Date(2026, 0, 1, 10, 7)
    expect(computeNextCronTime('*/15 * * * *', after).getMinutes()).toBe(15)
    expect(computeNextCronTime('0 9-17/4 * * 1-5', after).getHours()).toBe(13)
  })
})
