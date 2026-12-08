/**
 * 把这个 App 的设计 token 报给 MCP 应用（规范 hostContext.styles.variables 的 76 个标准变量）。
 *
 * 应用拿到后用同一套名字（`--color-background-primary`、`--font-text-md-size`…）上色排字，
 * 于是它在这里看起来像这个 App 的一部分，深浅色、字号缩放、圆角都跟着走，而不是一块外来的网页。
 *
 * 我们的 token 是层层 `var()` / `color-mix()` 引用，另一份文档（iframe）里解不开，
 * 所以借一个看不见的探针元素让浏览器算成最终值再发过去。只在握手和主题变化时算一次。
 */

type Kind = 'color' | 'size' | 'radius' | 'shadow' | 'font' | 'raw'

const STATES = ['info', 'danger', 'success', 'warning'] as const

function colorMap(): Record<string, string> {
  const map: Record<string, string> = {
    '--color-background-primary': 'var(--sw-bg-primary)',
    '--color-background-secondary': 'var(--sw-bg-secondary)',
    '--color-background-tertiary': 'var(--sw-bg-tertiary)',
    '--color-background-inverse': 'var(--sw-fg-primary)',
    '--color-background-ghost': 'transparent',
    '--color-background-disabled': 'var(--sw-bg-tertiary)',
    '--color-text-primary': 'var(--sw-fg-primary)',
    '--color-text-secondary': 'var(--sw-fg-secondary)',
    '--color-text-tertiary': 'var(--sw-fg-tertiary)',
    '--color-text-inverse': 'var(--sw-bg-primary)',
    '--color-text-ghost': 'var(--sw-fg-tertiary)',
    '--color-text-disabled': 'var(--sw-fg-disabled)',
    '--color-border-primary': 'var(--sw-border-heavy)',
    '--color-border-secondary': 'var(--sw-border)',
    '--color-border-tertiary': 'var(--sw-border-light)',
    '--color-border-inverse': 'var(--sw-bg-primary)',
    '--color-border-ghost': 'transparent',
    '--color-border-disabled': 'var(--sw-border-light)',
    '--color-ring-primary': 'var(--sw-border-focus)',
    '--color-ring-secondary': 'var(--sw-border-heavy)',
    '--color-ring-inverse': 'var(--sw-bg-primary)'
  }
  for (const state of STATES) {
    map[`--color-background-${state}`] = `var(--sw-${state}-bg)`
    map[`--color-text-${state}`] = `var(--sw-${state})`
    map[`--color-border-${state}`] = `var(--sw-${state})`
    map[`--color-ring-${state}`] = `var(--sw-${state})`
  }
  return map
}

// 字号只有我们那一把尺子：正文四档原样对上；标题七档落在同一把尺子上（24 没有这一档，并到 28）
const SIZES: Record<string, string> = {
  '--font-text-xs-size': 'var(--sw-text-xs)',
  '--font-text-sm-size': 'var(--sw-text-sm)',
  '--font-text-md-size': 'var(--sw-text-base)',
  '--font-text-lg-size': 'var(--sw-text-lg)',
  '--font-heading-xs-size': 'var(--sw-text-sm)',
  '--font-heading-sm-size': 'var(--sw-text-base)',
  '--font-heading-md-size': 'var(--sw-text-lg)',
  '--font-heading-lg-size': 'var(--sw-text-xl)',
  '--font-heading-xl-size': 'var(--sw-text-2xl)',
  '--font-heading-2xl-size': 'var(--sw-text-2xl)',
  '--font-heading-3xl-size': 'var(--sw-text-3xl)'
}

const RAW: Record<string, string> = {
  '--font-weight-normal': '400',
  '--font-weight-medium': '500',
  '--font-weight-semibold': '600',
  '--font-weight-bold': '700',
  '--font-text-xs-line-height': '1.375',
  '--font-text-sm-line-height': '1.375',
  '--font-text-md-line-height': '1.5',
  '--font-text-lg-line-height': '1.5',
  '--font-heading-xs-line-height': '1.25',
  '--font-heading-sm-line-height': '1.25',
  '--font-heading-md-line-height': '1.25',
  '--font-heading-lg-line-height': '1.25',
  '--font-heading-xl-line-height': '1.25',
  '--font-heading-2xl-line-height': '1.25',
  '--font-heading-3xl-line-height': '1.25',
  '--border-radius-full': '9999px',
  '--border-width-regular': '1px'
}

const RADII: Record<string, string> = {
  '--border-radius-xs': 'var(--sw-radius-xs)',
  '--border-radius-sm': 'var(--sw-radius-sm)',
  '--border-radius-md': 'var(--sw-radius-md)',
  '--border-radius-lg': 'var(--sw-radius-lg)',
  '--border-radius-xl': 'var(--sw-radius-xl)'
}

const SHADOWS: Record<string, string> = {
  '--shadow-hairline': '0 0 0 1px var(--sw-border)',
  '--shadow-sm': 'var(--sw-shadow-sm)',
  '--shadow-md': 'var(--sw-shadow-md)',
  '--shadow-lg': 'var(--sw-shadow-lg)'
}

const FONTS: Record<string, string> = {
  '--font-sans': 'var(--sw-font-ui)',
  '--font-mono': 'var(--sw-font-mono)'
}

const PROBE_PROP: Record<Exclude<Kind, 'raw'>, 'color' | 'fontSize' | 'borderTopLeftRadius' | 'boxShadow' | 'fontFamily'> = {
  color: 'color',
  size: 'fontSize',
  radius: 'borderTopLeftRadius',
  shadow: 'boxShadow',
  font: 'fontFamily'
}

let cached: { key: string; variables: Record<string, string> } | null = null

/**
 * 现在这套主题下，76 个标准变量各是什么值。
 * 主题、强调色、字号缩放都落在根元素的属性上：属性没变就用上次算好的（一条对话里可能有好几张应用卡，各自握手时都要这份）
 */
export function buildMcpAppHostStyleVariables(): Record<string, string> {
  const root = document.documentElement
  const key = Array.from(root.attributes, attr => `${attr.name}=${attr.value}`).join('|')
  if (cached?.key === key) return cached.variables
  const variables = computeVariables()
  cached = { key, variables }
  return variables
}

function computeVariables(): Record<string, string> {
  const probe = document.createElement('div')
  probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;width:0;height:0'
  document.body.appendChild(probe)
  const out: Record<string, string> = { ...RAW }
  const resolve = (kind: Exclude<Kind, 'raw'>, entries: Record<string, string>): void => {
    const prop = PROBE_PROP[kind]
    for (const [name, value] of Object.entries(entries)) {
      probe.style[prop] = ''
      probe.style[prop] = value
      const computed = getComputedStyle(probe)[prop]
      if (computed) out[name] = computed
    }
    probe.style[prop] = ''
  }
  try {
    resolve('color', colorMap())
    resolve('size', SIZES)
    resolve('radius', RADII)
    resolve('shadow', SHADOWS)
    resolve('font', FONTS)
  } finally {
    probe.remove()
  }
  return out
}

export function currentMcpAppTheme(): 'light' | 'dark' {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}
