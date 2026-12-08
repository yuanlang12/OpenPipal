import { describe, it, expect } from 'vitest'
import {
  OPAQUE_WINDOW_BACKGROUND,
  TRAFFIC_LIGHT_POSITION,
  WINDOW_BACKGROUND_DARK,
  WINDOW_BACKGROUND_LIGHT,
  platformWindowOptions,
  trayIconFile,
  windowBackgroundColor
} from '../../src/main/platform-window'

describe('platformWindowOptions', () => {
  it('macOS：透明 + under-window vibrancy，底色全透明，与系统深浅无关', () => {
    for (const prefersDark of [false, true]) {
      const o = platformWindowOptions('darwin', prefersDark)
      expect(o.transparent).toBe(true)
      expect(o.vibrancy).toBe('under-window')
      expect(o.visualEffectState).toBe('active')
      expect(o.backgroundColor).toBe('#00000000')
    }
  })

  it('macOS：系统红绿灯（titleBarStyle hidden + 自定义位置），绿色按钮是铺满 / 还原而不是系统全屏', () => {
    const o = platformWindowOptions('darwin')
    // 位置只有 titleBarStyle 这条路认；frame:false + setWindowButtonVisibility(true) 会停在系统默认位置（2026-11-18 真机探针）
    expect(o.titleBarStyle).toBe('hidden')
    expect('frame' in o).toBe(false)
    expect(o.trafficLightPosition).toEqual(TRAFFIC_LIGHT_POSITION)
    expect(o.fullscreenable).toBe(false)
    // 标题栏高 40、按钮直径 14：y=13 上下居中；渲染层给它留的空位是 82px（glass.css 的 .op-titlebar-lead）
    expect(TRAFFIC_LIGHT_POSITION).toEqual({ x: 14, y: 13 })
  })

  it('Windows / Linux：仍是无边框（按钮由渲染层自绘），不带任何红绿灯字段', () => {
    for (const platform of ['win32', 'linux'] as const) {
      const o = platformWindowOptions(platform)
      expect(o.frame).toBe(false)
      expect('titleBarStyle' in o).toBe(false)
      expect('trafficLightPosition' in o).toBe(false)
      expect('fullscreenable' in o).toBe(false)
    }
  })

  it('Windows / Linux：不透明主题底色，不传任何 vibrancy 字段', () => {
    for (const platform of ['win32', 'linux'] as const) {
      const light = platformWindowOptions(platform, false)
      expect(light.transparent).toBe(false)
      expect(light.backgroundColor).toBe(WINDOW_BACKGROUND_LIGHT)
      expect('vibrancy' in light).toBe(false)
      expect('visualEffectState' in light).toBe(false)
      expect(platformWindowOptions(platform, true).backgroundColor).toBe(WINDOW_BACKGROUND_DARK)
    }
  })

  it('底色是渲染层 DEFAULT_THEME 的 surface 种子（浅 #FFFFFF / 深 #161D22），六位十六进制', () => {
    expect(windowBackgroundColor('light')).toBe('#FFFFFF')
    expect(windowBackgroundColor('dark')).toBe('#161D22')
    for (const color of [WINDOW_BACKGROUND_LIGHT, WINDOW_BACKGROUND_DARK]) {
      expect(color).toMatch(/^#[0-9a-fA-F]{6}$/)
    }
    // 历史名字仍然等于浅色底，老调用方不受影响
    expect(OPAQUE_WINDOW_BACKGROUND).toBe(WINDOW_BACKGROUND_LIGHT)
  })

  it('不传系统深浅时按浅色（历史行为）', () => {
    expect(platformWindowOptions('win32').backgroundColor).toBe(WINDOW_BACKGROUND_LIGHT)
  })

  it('托盘图标：macOS 用 Template 图，其他平台用彩色 .ico', () => {
    expect(trayIconFile('darwin')).toBe('openpipalTemplate.png')
    expect(trayIconFile('win32')).toBe('openpipal.ico')
    expect(trayIconFile('linux')).toBe('openpipal.ico')
  })
})
