/**
 * 图标规范（src/shared/icon-mark.ts）：色值和 token 对得上、官方图形自己守规矩、随 App 自带的工具和技能一个不漏、
 * 样板里带的那份是源码打出来的；自己画的图形不合规矩时说得出哪里不对。
 * 外加 MCP server 给网址图标时的取法（src/main/mcp-icons.ts）：哪些网址肯去取、取一次存本机。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { ICON_GLYPHS, ICON_GLYPH_IDS, ICON_HUES, ICON_HUE_HEX, ICON_HUE_HEX_DARK, appIcon, checkIconDrawing, iconHueFor, iconMarkSvg, isIconGlyph, isIconHue } from '../../src/shared/icon-mark'
import { BUILTIN_CLI_ICONS, BUILTIN_SKILL_ICONS } from '../../src/shared/icon-mark-builtins'

const ROOT = path.join(__dirname, '..', '..')
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-icon-mark-'))
process.env.OPENPIPAL_ISOLATED_HOME = isolatedHome
afterAll(() => fs.rmSync(isolatedHome, { recursive: true, force: true }))
vi.mock('electron', () => ({ app: { isPackaged: false } }))

describe('图标规范', () => {
  it('带色那一笔的色值就是 tokens.css 里的 --sw-mark-*：浅色一套、深色一套', () => {
    const tokens = fs.readFileSync(path.join(ROOT, 'src/renderer/src/styles/tokens.css'), 'utf8')
    // 同一个变量在文件里出现两次：头一次是浅色的，第二次是 .dark 里的
    const valueOf = (name: string, nth: number): string => {
      const found = Array.from(tokens.matchAll(new RegExp(`--${name}:\\s*([^;]+);`, 'g'))).map(m => m[1].trim())
      const raw = found[Math.min(nth, found.length - 1)] ?? ''
      const ref = raw.match(/^var\(--([\w-]+)\)$/)
      return ref ? valueOf(ref[1], 0) : raw
    }
    for (const hue of ICON_HUES) {
      expect(ICON_HUE_HEX[hue].toUpperCase(), hue).toBe(valueOf(`sw-mark-${hue}`, 0).toUpperCase())
      expect(ICON_HUE_HEX_DARK[hue].toUpperCase(), `${hue}（深色）`).toBe(valueOf(`sw-mark-${hue}`, 1).toUpperCase())
    }
  })

  it('官方图形都守自己定的规矩（只有几何，不带颜色线型），每一个都有带色的那一笔', () => {
    for (const id of ICON_GLYPH_IDS) {
      const [base, accent] = ICON_GLYPHS[id]
      if (base) expect(checkIconDrawing(base), id).toBeNull()
      expect(checkIconDrawing(accent, 'accent'), id).toBeNull()
    }
  })

  it('随 App 自带的命令行工具和技能，每一个都配了图标', () => {
    const commands = Array.from(fs.readFileSync(path.join(ROOT, 'src/main/cli-registry.ts'), 'utf8').matchAll(/\{ name: '[^']+', command: '([^']+)'/g)).map(m => m[1])
    expect(commands.length).toBeGreaterThan(10)
    expect(commands.filter(command => !BUILTIN_CLI_ICONS[command])).toEqual([])
    const skills = fs.readdirSync(path.join(ROOT, 'resources/skills'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
    expect(skills.filter(name => !BUILTIN_SKILL_ICONS[name])).toEqual([])
    for (const icon of [...Object.values(BUILTIN_CLI_ICONS), ...Object.values(BUILTIN_SKILL_ICONS)]) {
      expect(isIconGlyph(icon.glyph), icon.glyph).toBe(true)
      expect(isIconHue(icon.hue), icon.hue).toBe(true)
    }
  })

  it('没指定色的按 id 散列：同一个 id 每次一样', () => {
    expect(iconHueFor('skill:weekly-report')).toBe(iconHueFor('skill:weekly-report'))
    expect(new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'].map(iconHueFor)).size).toBeGreaterThan(3)
  })

  it('appIcon 给出 MCP 标准的 icons：一张内嵌 SVG，带着「照规范画的」记号', () => {
    const [icon] = appIcon({ hue: 'teal', glyph: 'list' })
    expect(icon.mimeType).toBe('image/svg+xml')
    const svg = Buffer.from(icon.src.replace('data:image/svg+xml;base64,', ''), 'base64').toString('utf8')
    expect(svg).toContain('data-op-icon="1"')
    // 没有底（透明）：除了图形那一层什么都不画；主体是墨色，只有那一笔带色；图里带着深色那一套
    expect(svg).not.toMatch(/<rect|<path class="e"|fill="url/)
    expect(svg).toContain('.b{stroke:#2B2B27}')
    expect(svg).toContain(`.a{stroke:${ICON_HUE_HEX.teal}}`)
    expect(svg).toContain(`.a{stroke:${ICON_HUE_HEX_DARK.teal}}`)
    expect(svg).toContain(`<g class="b">${ICON_GLYPHS.list[0]}</g><g class="a">${ICON_GLYPHS.list[1]}</g>`)
    const own = iconMarkSvg({ hue: 'rose', draw: '<circle cx="12" cy="12" r="8.5"/>', accent: '<path d="M5 12h14M12 5v14"/>' })
    expect(own).toContain('<g class="b"><circle cx="12" cy="12" r="8.5"/></g><g class="a"><path d="M5 12h14M12 5v14"/></g>')
    // 只给带色的那一笔也行
    expect(iconMarkSvg({ hue: 'rose', accent: '<path d="M5 12h14"/>' })).toContain('<g class="b"></g><g class="a"><path d="M5 12h14"/></g>')
    // 没有图形的画名字第一个字
    expect(iconMarkSvg({ hue: 'blue', letter: 'weekly' })).toContain('>W</text>')
  })

  it('自己画的图形不合规矩：说得出哪里不对，不画', () => {
    expect(checkIconDrawing('<path d="M5 12h14" stroke="red"/>')).toContain('stroke')
    expect(checkIconDrawing('<path d="M5 12h14" style="fill:red"/>')).toContain('style')
    expect(checkIconDrawing('<script>alert(1)</script>')).toContain('<script>')
    expect(checkIconDrawing('<image href="https://x.example/a.png"/>')).toContain('<image>')
    expect(checkIconDrawing('<path d="M5 12h14" onload="x()"/>')).toContain('onload')
    expect(checkIconDrawing('<text>A</text>')).toContain('<text>')
    expect(checkIconDrawing('<path d="M5 12h14"/>你好')).toBeTruthy()
    expect(checkIconDrawing(`<path d="${'M1 1'.repeat(1000)}"/>`)).toContain('太长')
    // 标签没写完整：后端照样起得来，但那张图解析不了——所以在这里就拦下
    expect(checkIconDrawing('<path d="M5 12h14">')).toContain('没有收尾')
    expect(checkIconDrawing('<path d="M5 12h14"/></g>')).toContain('对不上')
    expect(checkIconDrawing('<g><path d="M5 12h14"/>')).toContain('<g> 没有收尾')
    expect(checkIconDrawing("<path d='M5 12h14'/>")).toContain('没写完整')
    expect(checkIconDrawing('<path d="M5 12h14"')).toContain('没写完整')
    expect(checkIconDrawing('<g transform="rotate(45 12 12)"><path d="M5 12h14"/></g>')).toBeNull()
    expect(() => iconMarkSvg({ hue: 'teal', glyph: 'nope' as any })).toThrow(/glyph/)
    expect(() => iconMarkSvg({ hue: 'gold' as any, glyph: 'list' })).toThrow(/hue/)
    expect(() => appIcon({ hue: 'teal', draw: '<path d="M5 12h14" fill="#000"/>' })).toThrow(/fill/)
    expect(() => appIcon({ hue: 'teal', draw: '<path d="M5 12h14"/>', accent: '<path d="M5 12h14" stroke="#f00"/>' })).toThrow(/accent 里不要写 stroke/)
  })

  it('样板里带的 vendor/app-icon.mjs 就是源码打出来的那份（改了规范要重跑 scripts/build-app-icon.mjs）', async () => {
    const { buildAppIcon, APP_ICON_OUT } = await import(pathToFileURL(path.join(ROOT, 'scripts/build-app-icon.mjs')).href)
    expect(fs.readFileSync(APP_ICON_OUT, 'utf8')).toBe(await buildAppIcon())
  })
})

describe('MCP server 给的图标是网址时', () => {
  it('只取 https 的；远程 server 的图标得和它同一家；本机 server 不限', async () => {
    const { remoteIconCandidate } = await import('../../src/main/mcp-icons')
    const icons = [{ src: 'https://static.figma.com/icon.png' }]
    // 同一家 = server 那台主机或它的子域名；兄弟域名不算（末两段一样的话 a.github.io 和 b.github.io 也成一家了）
    expect(remoteIconCandidate([{ src: 'https://mcp.figma.com/icon.png' }], 'https://mcp.figma.com/mcp')).toBe('https://mcp.figma.com/icon.png')
    expect(remoteIconCandidate([{ src: 'https://cdn.mcp.figma.com/icon.png' }], 'https://mcp.figma.com/mcp')).toBe('https://cdn.mcp.figma.com/icon.png')
    expect(remoteIconCandidate(icons, 'https://mcp.figma.com/mcp')).toBeUndefined()
    expect(remoteIconCandidate([{ src: 'https://victim.github.io/x.png' }], 'https://evil.github.io/mcp')).toBeUndefined()
    expect(remoteIconCandidate(icons, 'https://mcp.example.com/mcp')).toBeUndefined()
    expect(remoteIconCandidate(icons)).toBe('https://static.figma.com/icon.png')
    // 本机起的 server 也不许指到内网、本机去
    for (const src of ['https://192.168.1.1/a.png', 'https://localhost:8443/a.png', 'https://[::1]/a.png', 'https://router/a.png', 'https://nas.local/a.png', 'https://2130706433/a.png']) {
      expect(remoteIconCandidate([{ src }]), src).toBeUndefined()
    }
    expect(remoteIconCandidate([{ src: 'http://static.figma.com/icon.png' }])).toBeUndefined()
    expect(remoteIconCandidate([{ src: 'file:///tmp/icon.png' }])).toBeUndefined()
    expect(remoteIconCandidate([{ src: 'https://10.0.0.8/icon.png' }], 'https://mcp.figma.com/mcp')).toBeUndefined()
    expect(remoteIconCandidate([{ src: 'https://a.com/dark.png', theme: 'dark' }, { src: 'https://a.com/light.png' }])).toBe('https://a.com/light.png')
    expect(remoteIconCandidate(undefined)).toBeUndefined()
  })

  it('取一次存本机：第二次不再联网；取不到的也记着，不反复去撞', async () => {
    const { fetchRemoteIcon } = await import('../../src/main/mcp-icons')
    const png = Buffer.from('iVBORw0KGgo=', 'base64')
    const fetcher = vi.fn(async () => ({ contentType: 'image/png', bytes: png }))
    const first = await fetchRemoteIcon('https://a.example/icon.png', fetcher)
    expect(first).toBe(`data:image/png;base64,${png.toString('base64')}`)
    expect(await fetchRemoteIcon('https://a.example/icon.png', fetcher)).toBe(first)
    expect(fetcher).toHaveBeenCalledTimes(1)

    const broken = vi.fn(async () => null)
    expect(await fetchRemoteIcon('https://a.example/missing.png', broken)).toBeUndefined()
    expect(await fetchRemoteIcon('https://a.example/missing.png', broken)).toBeUndefined()
    expect(broken).toHaveBeenCalledTimes(1)
    // 记的「没取到」一天后过期，再去试一次
    expect(await fetchRemoteIcon('https://a.example/missing.png', broken, Date.now() + 25 * 3600_000)).toBeUndefined()
    expect(broken).toHaveBeenCalledTimes(2)

    // 不是图片的不收
    const html = vi.fn(async () => ({ contentType: 'text/html', bytes: Buffer.from('<html>') }))
    expect(await fetchRemoteIcon('https://a.example/page', html)).toBeUndefined()
  })
})
