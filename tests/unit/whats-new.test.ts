/**
 * 「这次更新了什么」只对用过上一版的人摆一次（shared/whats-new.ts）。
 */
import { describe, expect, it } from 'vitest'
import { WHATS_NEW_ID, whatsNewDue } from '../../src/shared/whats-new'
import { EN_MESSAGES, ZH_CN_MESSAGES } from '../../src/shared/i18n/resources'

describe('要不要摆「这次更新了什么」', () => {
  it('老用户装上新版：没看过这一批就摆', () => {
    expect(whatsNewDue({ onboardingCompleted: true, isolated: false })).toBe(true)
    expect(whatsNewDue({ onboardingCompleted: true, seen: '1.2.0', isolated: false })).toBe(true)
  })

  it('看过这一批就不再摆', () => {
    expect(whatsNewDue({ onboardingCompleted: true, seen: WHATS_NEW_ID, isolated: false })).toBe(false)
  })

  it('新用户（首启引导还没走完）不摆——先看引导', () => {
    expect(whatsNewDue({ onboardingCompleted: false, isolated: false })).toBe(false)
  })

  it('测试 / 诊断用的隔离实例不摆——几十个脚本只写了「引导已完成」，弹出来会挡住它们要点的东西', () => {
    expect(whatsNewDue({ onboardingCompleted: true, isolated: true })).toBe(false)
  })
})

describe('更新说明的文案', () => {
  const keys = (node: unknown, prefix = ''): string[] =>
    node && typeof node === 'object'
      ? Object.entries(node).flatMap(([key, value]) => keys(value, prefix ? `${prefix}.${key}` : key))
      : [prefix]

  it('中英两份的条目一一对应', () => {
    expect(keys(EN_MESSAGES.whatsNew)).toEqual(keys(ZH_CN_MESSAGES.whatsNew))
  })

  it('不提公开版里没有的东西', () => {
    const text = JSON.stringify([ZH_CN_MESSAGES.whatsNew, EN_MESSAGES.whatsNew])
    expect(text).not.toMatch(/MOSS|设计助手|设计 Pal|视频|design|video/i)
  })
})
