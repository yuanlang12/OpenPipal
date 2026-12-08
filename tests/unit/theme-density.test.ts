import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CHAT_DENSITY_TOKENS,
  DEFAULT_THEME,
  parseThemeString,
  serializeTheme,
} from '../../src/renderer/src/lib/theme'

function asThemeString(value: unknown): string {
  return `openpipal-theme-v1:${JSON.stringify(value)}`
}

describe('theme chat density', () => {
  it('migrates existing v1 themes to the comfortable reading default', () => {
    const legacy = { ...DEFAULT_THEME }
    delete (legacy as Partial<typeof DEFAULT_THEME>).chatDensity

    expect(parseThemeString(asThemeString(legacy))?.chatDensity).toBe('comfortable')
  })

  it('keeps an explicitly selected density through export and import', () => {
    const theme = { ...DEFAULT_THEME, chatDensity: 'relaxed' as const }

    expect(parseThemeString(serializeTheme(theme))?.chatDensity).toBe('relaxed')
  })

  it('rejects an explicit invalid density instead of silently changing the preference', () => {
    const invalid = { ...DEFAULT_THEME, chatDensity: 'oversized' }

    expect(parseThemeString(asThemeString(invalid))).toBeNull()
  })

  it('keeps non-canvas content aligned with the 14 / 15 / 16px chat body choices', () => {
    expect(14 * CHAT_DENSITY_TOKENS.compact.contentScale).toBeCloseTo(14)
    expect(14 * CHAT_DENSITY_TOKENS.comfortable.contentScale).toBeCloseTo(15)
    expect(14 * CHAT_DENSITY_TOKENS.relaxed.contentScale).toBeCloseTo(16)
  })

  // 字号种类要少（所有者 2026-11-14：多了页面显得散）：全 App 的文字只用 tokens.css 那一把尺子
  it('keeps every text size on the one type scale: chat aliases it, and no hard-coded sizes remain', () => {
    const tokensCss = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tokens.css'), 'utf8')
    const globalCss = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/global.css'), 'utf8')

    expect(tokensCss).toContain('--sw-text-base:     calc(var(--sw-text-base-base) * var(--sw-ui-text-scale));')
    // 对话区不另起一组字号
    for (const [name, size] of [['text', 'base'], ['reasoning', 'sm'], ['label', 'sm'], ['meta', 'sm'], ['small', 'xs']]) {
      expect(tokensCss).toMatch(new RegExp(`--sw-chat-${name}:\\s+var\\(--sw-text-${size}\\);`))
    }
    expect(globalCss).toContain('font-size: calc(16px * var(--sw-ui-zoom));')
    // 逐个像素值的覆盖表拆掉了；只留 8px（缩略图角上的"×"，不是文字）
    expect(globalCss).toContain(":root [class~='text-[8px]'] { font-size: calc(8px * var(--sw-ui-text-scale)); }")
    expect(globalCss).not.toContain("text-[12px]")

    // 组件里不再写死像素字号，也不用 Tailwind 默认的小字号类（大字号类只用来定 emoji / 图标的大小）
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) { walk(full); continue }
        if (!/\.tsx?$/.test(entry.name)) continue
        const source = readFileSync(full, 'utf8')
        const hits = source.match(/(?<![\w-])text-\[(?!8px\])\d+(?:\.\d+)?px\]|(?<![\w\-:/.])text-(?:xs|sm|base|lg|xl)(?![\w-])/g)
        if (hits) offenders.push(`${full}: ${Array.from(new Set(hits)).join(' ')}`)
      }
    }
    walk(resolve(process.cwd(), 'src/renderer/src'))
    expect(offenders).toEqual([])
  })
})
