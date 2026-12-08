/**
 * 图标（Icon Mark）—— 应用、工具、技能、规则的图标，和 Pal 头像同一路做法：全代码，没有一张位图。
 *
 * 一个图标 = 一个线条图形，**没有底**（透明），图形里**只有最关键的那一两笔带色**，其余是墨色。
 * （2026-11-26 所有者连退三版：「平涂色块 + 白线」质感差 →「彩色立体底」太重 →「白底」也不要——
 *   定下来的是：不要底；只有核心的图形带颜色，也少带全色，带色的是其中最核心的那部分线条或元素。）
 * 色九个，就是头像那九个（MARK_HUES，色值和 token 对齐）。图形画在 24×24 的格子上（四周留 3），只有线、圆头圆角，
 * 分两层写：`base` 墨色的主体、`accent` 带色的那一笔。颜色、线型由外面那层统一给，图形只写几何。
 * 没指定过的东西按 id 散列出一个色（同一样东西每次一样），认不出图形就用那个色画名字的第一个字。
 *
 * 深浅色：图标是一张图片，里面带着两套色（`prefers-color-scheme`）；界面给这张图片设 `color-scheme`（.op-icon），
 * 它就跟着 App 的主题走——实测 Chromium 里 <img> 的 SVG 看的是这个元素的 color-scheme。Pal 做的应用的图标是同一张，也跟着换。
 *
 * 三处在用同一份（同一个 iconMarkSvg，画出来一模一样）：
 *   - 渲染层 `components/icon-mark/IconMark.tsx`：把这张 SVG 当图片画
 *   - 「做应用」技能的样板：`vendor/app-icon.mjs` 是这份文件打出来的（scripts/build-app-icon.mjs），
 *     Pal 写 `appIcon({ hue, glyph })` 或自己画（`draw` + `accent`），得到 MCP 标准的 `icons`（内嵌 SVG）
 *   - 随 App 自带的工具和技能：`shared/icon-mark-builtins.ts` 给每一个指定图形
 */
import { MARK_HUES, type MarkHue } from './agent-mark-catalog'

export const ICON_HUES = MARK_HUES
export type IconHue = MarkHue

/** 带色那一笔的色值：浅色、深色各一套，和 tokens.css 的 --sw-mark-* 对齐（单测锁着）。图标是一张图片，图片里读不到 CSS 变量 */
export const ICON_HUE_HEX: Record<IconHue, string> = {
  ink: '#171714', red: '#C1543C', blue: '#4A72A8', amber: '#B8873F', slate: '#5B6B78',
  teal: '#3E7A75', sage: '#6F864F', plum: '#7A5273', rose: '#C4739A',
}
export const ICON_HUE_HEX_DARK: Record<IconHue, string> = {
  ink: '#F2F6F9', red: '#E08265', blue: '#7FA8DC', amber: '#DDB165', slate: '#93A5B2',
  teal: '#6FB3AC', sage: '#A8BB87', plum: '#B48EAE', rose: '#E0A0BE',
}

/** 图标就是那 24×24 的格子，没有外框；线宽 1.5——画到 32px 是 2px 的线，画到 20px 是 1.25px */
export const ICON_VIEW = 24
const STROKE_WIDTH = 1.5

const p = (d: string): string => `<path d="${d}"/>`
const c = (cx: number, cy: number, r: number): string => `<circle cx="${cx}" cy="${cy}" r="${r}"/>`

/**
 * 官方图形：[墨色的主体, 带色的那一笔]。24×24 格、四周留 3（图标没有外框，这圈空就是它和旁边东西的间距）。
 * 带色的是这个图形里「最是它」的那一笔（钟的指针、信封的封口、图表的柱子）；只有一笔的图形整个带色。
 * 加一个图形：在这里加一条，跑 `node scripts/build-app-icon.mjs --sheet` 更新样板里那份，再看一眼图样（tests/artifacts/ux-audit/icon-mark/sheet.html）。
 */
export const ICON_GLYPHS = {
  // 清单、记录
  list: [p('M9.5 7H19M9.5 12H19M9.5 17H19'), c(5.2, 7, 0.9) + c(5.2, 12, 0.9) + c(5.2, 17, 0.9)],
  check: [c(12, 12, 8.5), p('M8.2 12.3l2.7 2.7 5-5.3')],
  calendar: [p('M4.5 6h15v14h-15zM4.5 10.5h15'), p('M8.5 3.5v4M15.5 3.5v4')],
  clock: [c(12, 12, 8.5), p('M12 7.5V12l3 2')],
  bookmark: [p('M7 4h10v16l-5-4-5 4z'), p('M10 8.5h4')],
  heart: ['', p('M12 19.5S4 14.5 4 9.3A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 8 2.3c0 5.2-8 10.2-8 10.2z')],
  star: ['', p('M12 4l2.4 5 5.6.7-4.1 3.8 1.1 5.5-5-2.8-5 2.8 1.1-5.5L4 9.7 9.6 9z')],
  wallet: [p('M4 7.5h14.5a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18zM4 7.5V6a1.5 1.5 0 0 1 1.5-1.5H16'), c(15.8, 13.5, 1.1)],
  chart: [p('M4 20h16'), p('M7 16v-4M12 16V7M17 16v-6')],
  timer: [c(12, 13.5, 7) + p('M9.5 3.5h5'), p('M12 10v3.5l2.2 1.5')],
  // 文档
  doc: [p('M6 3.5h8l4 4v13H6zM14 3.5v4h4'), p('M9 12.5h6M9 16.5h6')],
  pages: [p('M9 3.5h7l4 4V17H9zM16 3.5v4h4M5 7.5v13h10'), p('M12 10.5h5M12 13.5h5')],
  pencil: [p('M5 15.5L16.5 4a2.1 2.1 0 0 1 3 3L8 18.5M14.5 6l3 3'), p('M5 15.5L4 20l4-1.5z')],
  table: [p('M4 5h16v14H4zM4 14.5h16M10 5v14'), p('M4 10h16')],
  slides: [p('M3 4.5h18M5 4.5v9.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V4.5M12 15v3M8.5 21l3.5-3 3.5 3'), p('M8.8 11.5l2.3-2.4 1.9 1.8 2.3-2.5')],
  stage: [p('M4 5h16v11H4zM8 20h8'), p('M10.5 8.2v4.6l3.8-2.3z')],
  book: [p('M4 5.5c2.5-1 5.5-1 8 .5 2.5-1.5 5.5-1.5 8-.5v13c-2.5-1-5.5-1-8 .5-2.5-1.5-5.5-1.5-8-.5z'), p('M12 6v13')],
  mail: [p('M3.5 6h17v12h-17z'), p('M3.5 7l8.5 6.5L20.5 7')],
  megaphone: [p('M4 10h4l8-4.5v13L8 14H4zM8 14v5h2.5v-3.6'), p('M19 9.5a3.5 3.5 0 0 1 0 5')],
  brochure: [p('M4 6l5.3-2 5.4 2L20 4v14l-5.3 2-5.4-2L4 20z'), p('M9.3 4v14M14.7 6v14')],
  // 设计
  layout: [p('M4 5h16v14H4z'), p('M4 9.5h16M9.5 9.5V19')],
  frame: [p('M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3'), p('M9 9l6 6M15 9l-6 6')],
  swatches: [c(9, 9, 5) + c(15, 9, 5), c(12, 14.5, 5)],
  shapes: [c(7.5, 16.5, 3.5) + '<rect x="13" y="13" width="7" height="7" rx="1"/>', p('M12 3.5l4 7H8z')],
  gem: [p('M6 4h12l3 5-9 11L3 9z'), p('M3 9h18M9 4l3 5 3-5')],
  phone: [p('M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 16 21H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3z'), p('M10.5 17.5h3')],
  window: [p('M4 5h16v14H4zM4 9.5h16'), c(7, 7.2, 0.8) + c(9.8, 7.2, 0.8) + p('M8 13.5h5')],
  blocks: [p('M4 13h7v7H4zM13 13h7v7h-7z'), p('M8.5 4h7v7h-7z')],
  motion: [p('M3 19.5h18'), p('M3 11c3-8 6-8 9 0s6 8 9 0')],
  cube: [p('M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z'), p('M4.2 7.5L12 12l7.8-4.5M12 12v9')],
  gamepad: [p('M6.5 8h11a4.5 4.5 0 0 1 0 9h-11a4.5 4.5 0 0 1 0-9z'), p('M8 11v3M6.5 12.5h3') + c(15.5, 11.5, 0.8) + c(17.3, 13.5, 0.8)],
  image: [p('M4 5h16v14H4z'), p('M4 16l4.5-4 4 3.5 3-2.5 4.5 4') + c(9, 9.5, 1.5)],
  film: [p('M4 5h16v14H4zM8 5v14M16 5v14'), p('M4 9.5h4M4 14.5h4M16 9.5h4M16 14.5h4')],
  // 开发
  terminal: [p('M12.5 17h6.5'), p('M5 8l4 4-4 4')],
  code: [p('M8 7.5L3.5 12 8 16.5M16 7.5l4.5 4.5-4.5 4.5'), p('M13.6 5.5l-3.2 13')],
  braces: [p('M9 4c-2 0-3 1-3 3v2c0 1.5-.8 3-2 3 1.2 0 2 1.5 2 3v2c0 2 1 3 3 3M15 4c2 0 3 1 3 3v2c0 1.5.8 3 2 3-1.2 0-2 1.5-2 3v2c0 2-1 3-3 3'), c(12, 12, 1.1)],
  branch: [c(7, 6, 2.2) + c(7, 18, 2.2) + p('M7 8.2v7.6'), c(17, 8, 2.2) + p('M17 10.2V11a4 4 0 0 1-4 4H7')],
  merge: [c(6, 6, 2.2) + c(6, 18, 2.2) + p('M6 8.2v7.6'), c(18, 18, 2.2) + p('M18 15.8V10a4 4 0 0 0-4-4h-3M13 3.5L10.5 6 13 8.5')],
  hexagon: [p('M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z'), c(12, 12, 2.8)],
  package: [p('M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9zM4.2 7.5L12 12l7.8-4.5M12 12v9'), p('M8 5.3l7.8 4.5')],
  layers: [p('M4 12l8 4 8-4M4 16l8 4 8-4'), p('M12 4l8 4-8 4-8-4z')],
  container: [p('M3 8h18v10H3z'), p('M7.5 11v4M12 11v4M16.5 11v4')],
  bolt: ['', p('M13 3L5 13.5h6L10 21l8-10.5h-6z')],
  download: [p('M5 20h14'), p('M12 4v11M7.5 11l4.5 4.5 4.5-4.5')],
  upload: [p('M5 20h14'), p('M12 15V4M7.5 8.5L12 4l4.5 4.5')],
  plug: [p('M6.5 8h11v3a5.5 5.5 0 0 1-11 0zM12 16.5V21'), p('M9 3v5M15 3v5')],
  chip: [p('M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4'), p('M10.3 10.3h3.4v3.4h-3.4z')],
  grid: [p('M4 4h6.5v6.5H4zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z'), p('M13.5 4H20v6.5h-6.5z')],
  // 联网、服务
  link: [p('M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'), p('M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1')],
  globe: [c(12, 12, 9) + p('M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18'), p('M3 12h18')],
  cloud: ['', p('M7 18.5a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 10.5a4 4 0 0 1-.5 8z')],
  server: [p('M4 5h16v6H4zM4 13h16v6H4z'), c(7.5, 8, 0.9) + c(7.5, 16, 0.9)],
  database: [p('M4 6.5v11c0 1.7 3.6 3 8 3s8-1.3 8-3v-11M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3'), p('M4 6.5c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z')],
  triangle: ['', p('M12 4.5l9 15H3z')],
  chat: [p('M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z'), p('M8 9.5h8M8 12.7h5')],
  bell: [p('M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z'), p('M10 20.5a2.2 2.2 0 0 0 4 0')],
  search: [c(11, 11, 6.5), p('M16 16l4.5 4.5')],
  // 其他
  spark: [p('M18.5 3.5v3M17 5h3'), p('M11 6c.7 4.7 2.3 6.3 7 7-4.7.7-6.3 2.3-7 7-.7-4.7-2.3-6.3-7-7 4.7-.7 6.3-2.3 7-7z')],
  shield: [p('M12 3l7.5 3v6c0 4.5-3.2 7.6-7.5 9-4.3-1.4-7.5-4.5-7.5-9V6z'), p('M9 12l2.2 2.2L15 10.5')],
  atom: ['<ellipse cx="12" cy="12" rx="9.5" ry="3.8" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="9.5" ry="3.8" transform="rotate(-60 12 12)"/>', c(12, 12, 1.5)],
  user: [p('M4.5 20a7.5 7.5 0 0 1 15 0'), c(12, 8.5, 3.8)],
  home: [p('M4 11l8-7 8 7v9H4z'), p('M9.5 20v-6h5v6')],
  music: [p('M10 17.5V6l9.5-2v11.5'), c(7.5, 17.5, 2.5) + c(17, 15.5, 2.5)],
} as const satisfies Record<string, readonly [string, string]>
export type IconGlyph = keyof typeof ICON_GLYPHS
export const ICON_GLYPH_IDS = Object.keys(ICON_GLYPHS) as IconGlyph[]

export const isIconGlyph = (v: unknown): v is IconGlyph => typeof v === 'string' && Object.prototype.hasOwnProperty.call(ICON_GLYPHS, v)
export const isIconHue = (v: unknown): v is IconHue => typeof v === 'string' && (ICON_HUES as readonly string[]).includes(v)

/** 没指定色的东西按 id 散列一个：同一样东西每次一样 */
export function iconHueFor(seed: string): IconHue {
  let hash = 0
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  return ICON_HUES[hash % ICON_HUES.length]
}

const DRAW_TAGS = new Set(['path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon', 'g'])
const DRAW_ATTRS = new Set(['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'points', 'transform', 'opacity'])
const MAX_DRAW_CHARS = 2400

/**
 * 自己画的图形（`draw` 或 `accent`）合不合规矩：不合返回一句怎么改，合就返回 null。
 * 只收几何（路径、圆、矩形、线），不收颜色、样式、文字、脚本、外链——颜色和线型是外面那层统一给的，
 * 这样画出来的每个图标才是一家的。
 */
export function checkIconDrawing(draw: unknown, field = 'draw'): string | null {
  if (typeof draw !== 'string' || !draw.trim()) return `${field} 要是一段 SVG 图形，比如 '<path d="M5 12h14"/>'`
  if (draw.length > MAX_DRAW_CHARS) return `${field} 太长了（${draw.length} 个字符，最多 ${MAX_DRAW_CHARS}）：图标要简单，三五笔就够`
  // eslint-disable-next-line no-control-regex
  if (/[^\x20-\x7e\n]/.test(draw) || /<!|<\?|&/.test(draw)) return `${field} 里只能有 SVG 图形标签（不要文字、注释、实体）`
  for (const match of Array.from(draw.matchAll(/<\/?\s*([^\s/>]+)/g))) {
    if (!DRAW_TAGS.has(match[1])) return `${field} 里不能用 <${match[1]}>：只收 ${Array.from(DRAW_TAGS).join(' / ')}`
  }
  for (const match of Array.from(draw.matchAll(/\s([^\s=<>/"']+)\s*=/g))) {
    if (!DRAW_ATTRS.has(match[1])) return `${field} 里不要写 ${match[1]}：颜色、线宽、线型是统一给的，图形只写几何（${Array.from(DRAW_ATTRS).slice(0, 8).join('、')}…）`
  }
  // 标签要写完整、成对：少一个斜杠整张图就解析不了，界面上是一个裂开的图片，而后端照样起得来
  const TAG = /<(\/?)([a-z]+)((?:\s+[a-zA-Z0-9]+="[^"<>]*")*)\s*(\/?)>/g
  if (draw.replace(TAG, '').trim()) return `${field} 里有没写完整的标签（或夹了文字）：每个标签写成 <path d="…"/> 这样，属性值用双引号、结尾带 />`
  const open: string[] = []
  for (const [, closing, name, attrs, selfClosed] of Array.from(draw.matchAll(TAG))) {
    if (!closing) { if (!selfClosed) open.push(name); continue }
    if (attrs || selfClosed || open.pop() !== name) return `${field} 里的 </${name}> 对不上前面的开头`
  }
  if (open.length) return `${field} 里的 <${open[open.length - 1]}> 没有收尾：写成 <${open[open.length - 1]} …/>`
  return null
}

export interface IconMarkSpec {
  /** 带色那一笔的色：九个里挑一个 */
  hue: IconHue
  /** 官方图形的名字 */
  glyph?: IconGlyph
  /** 或者自己画：24×24 格子上的 SVG 图形，只写几何。`draw` 是墨色的主体 */
  draw?: string
  /** 自己画时带色的那一笔（图形里最关键的一两笔）；和 `draw` 至少给一个 */
  accent?: string
  /** 都没有时画一个字（名字的第一个字） */
  letter?: string
}

const escapeText = (text: string): string => text.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`)

/** 一个图标的完整 SVG。`data-op-icon` 标明它是照这套规范画的 */
export function iconMarkSvg(spec: IconMarkSpec): string {
  if (!isIconHue(spec.hue)) throw new Error(`图标的 hue「${String(spec.hue)}」不认识：从 ${ICON_HUES.join(' / ')} 里挑`)
  let front: string
  if (spec.draw !== undefined || spec.accent !== undefined) {
    for (const field of ['draw', 'accent'] as const) {
      const problem = spec[field] === undefined ? null : checkIconDrawing(spec[field], field)
      if (problem) throw new Error(problem)
    }
    front = `<g class="b">${spec.draw ?? ''}</g><g class="a">${spec.accent ?? ''}</g>`
  } else if (spec.glyph !== undefined || spec.letter === undefined) {
    if (!isIconGlyph(spec.glyph)) throw new Error(`图标的 glyph「${String(spec.glyph)}」不认识：从这些里挑（或者用 draw / accent 自己画）——${ICON_GLYPH_IDS.join(' ')}`)
    const [base, accent] = ICON_GLYPHS[spec.glyph]
    front = `<g class="b">${base}</g><g class="a">${accent}</g>`
  } else {
    front = ''
  }
  const layer = front
    ? `<g fill="none" stroke-width="${STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round">${front}</g>`
    : `<text class="l" x="12" y="12.4" text-anchor="middle" dominant-baseline="central" font-family="-apple-system,BlinkMacSystemFont,'PingFang SC','Segoe UI','Microsoft YaHei',sans-serif" font-size="17" font-weight="600">${escapeText(Array.from((spec.letter ?? '').trim())[0]?.toUpperCase() || '·')}</text>`
  const light = ICON_HUE_HEX[spec.hue]
  const dark = ICON_HUE_HEX_DARK[spec.hue]
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ICON_VIEW} ${ICON_VIEW}" data-op-icon="1">`
    + `<style>.b{stroke:#2B2B27}.a{stroke:${light}}.l{fill:${light}}`
    + `@media (prefers-color-scheme:dark){.b{stroke:#E6EAED}.a{stroke:${dark}}.l{fill:${dark}}}</style>`
    + `${layer}</svg>`
}

/** 界面里画它用的图片地址（<img src>）。名字的第一个字可能是中文，所以不走 base64 */
export function iconMarkDataUri(spec: IconMarkSpec): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(iconMarkSvg(spec))}`
}

/** MCP 标准的 `icons`（一张内嵌 SVG）：直接写进 server 的 `icons` 字段。只收 glyph 或 draw / accent——应用得有个正经图形 */
export function appIcon(spec: Pick<IconMarkSpec, 'hue' | 'glyph' | 'draw' | 'accent'>): Array<{ src: string; mimeType: string; sizes: string[] }> {
  const svg = iconMarkSvg({ hue: spec.hue, glyph: spec.glyph, draw: spec.draw, accent: spec.accent })
  return [{ src: `data:image/svg+xml;base64,${btoa(svg)}`, mimeType: 'image/svg+xml', sizes: ['any'] }]
}
