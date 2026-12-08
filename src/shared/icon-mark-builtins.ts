/**
 * 随 App 自带的工具和技能各用哪个图标——官方配的，一样一个图形、一个色。
 * 加了新的自带技能 / 命令行工具要来这里补一条（单测 icon-mark 对着 resources/skills 和 cli-registry 查漏）；
 * 漏了也画得出来：按名字散列一个色、画名字的第一个字。
 */
import type { IconGlyph, IconHue } from './icon-mark'

export interface BuiltinIcon { glyph: IconGlyph; hue: IconHue }

/** 键是命令（cli-registry 里的 command） */
export const BUILTIN_CLI_ICONS: Record<string, BuiltinIcon> = {
  gh: { glyph: 'merge', hue: 'ink' },
  node: { glyph: 'hexagon', hue: 'sage' },
  npm: { glyph: 'package', hue: 'plum' },
  pnpm: { glyph: 'layers', hue: 'amber' },
  bun: { glyph: 'bolt', hue: 'rose' },
  python3: { glyph: 'code', hue: 'blue' },
  pip3: { glyph: 'download', hue: 'slate' },
  git: { glyph: 'branch', hue: 'red' },
  docker: { glyph: 'container', hue: 'teal' },
  'lark-cli': { glyph: 'chat', hue: 'blue' },
  dingtalk: { glyph: 'bell', hue: 'plum' },
  vercel: { glyph: 'triangle', hue: 'ink' },
  netlify: { glyph: 'globe', hue: 'teal' },
  aws: { glyph: 'cloud', hue: 'amber' },
  gcloud: { glyph: 'server', hue: 'red' },
  az: { glyph: 'grid', hue: 'blue' },
  supabase: { glyph: 'database', hue: 'sage' },
  wrangler: { glyph: 'upload', hue: 'rose' },
  curl: { glyph: 'link', hue: 'slate' },
  jq: { glyph: 'braces', hue: 'sage' },
  ffmpeg: { glyph: 'film', hue: 'plum' },
  convert: { glyph: 'image', hue: 'teal' },
  ollama: { glyph: 'chip', hue: 'ink' },
}

/** 键是技能名（resources/skills 下的目录名） */
export const BUILTIN_SKILL_ICONS: Record<string, BuiltinIcon> = {
  'animation-basics': { glyph: 'motion', hue: 'rose' },
  'app-builder': { glyph: 'window', hue: 'blue' },
  'curriculum-info-tech-primary': { glyph: 'book', hue: 'teal' },
  'curriculum-physics-junior': { glyph: 'atom', hue: 'plum' },
  'dc-authoring': { glyph: 'blocks', hue: 'amber' },
  'deck-stage': { glyph: 'stage', hue: 'red' },
  'design-system-authoring': { glyph: 'shapes', hue: 'sage' },
  'design-tokens': { glyph: 'swatches', hue: 'rose' },
  doc: { glyph: 'pencil', hue: 'blue' },
  'doc-design': { glyph: 'doc', hue: 'slate' },
  flier: { glyph: 'megaphone', hue: 'amber' },
  'frontend-design': { glyph: 'layout', hue: 'teal' },
  'hi-fi-design': { glyph: 'gem', hue: 'plum' },
  'hook-creator': { glyph: 'shield', hue: 'sage' },
  'html-email': { glyph: 'mail', hue: 'red' },
  'interactive-prototype': { glyph: 'phone', hue: 'ink' },
  pdf: { glyph: 'pages', hue: 'red' },
  'skill-creator': { glyph: 'spark', hue: 'amber' },
  slides: { glyph: 'slides', hue: 'rose' },
  spreadsheet: { glyph: 'table', hue: 'sage' },
  'three-d-object': { glyph: 'cube', hue: 'blue' },
  'tool-installer': { glyph: 'plug', hue: 'slate' },
  'trifold-brochure': { glyph: 'brochure', hue: 'teal' },
  'web-game': { glyph: 'gamepad', hue: 'plum' },
  'web-research': { glyph: 'search', hue: 'blue' },
  wireframe: { glyph: 'frame', hue: 'slate' },
}
