import { iconHueFor, type IconGlyph, type IconHue } from '../../../../shared/icon-mark'
import { IconMark } from './IconMark'

export type ItemStatus = 'ok' | 'warn' | 'error' | 'off'
const STATUS_COLOR: Record<ItemStatus, string> = { ok: 'bg-success', warn: 'bg-warning', error: 'bg-danger', off: 'bg-surface-300' }

/**
 * 列表里一样东西（应用、工具、技能、规则）的图标。三种来历，按这个次序：
 * 它自己声明的图片（MCP 的 icons）→ 官方给它配的图形 → 名字的第一个字。后两种色没指定就按 seed 散列——
 * 同一样东西在哪个列表里都用同一个 seed（应用用名字，其余用「类型:id」），颜色才对得上。
 * `status` 在图标右下角点一个状态点（连上了 / 要处理 / 出错 / 关着），不另占一列。
 */
export function ItemIcon({ icon, glyph, hue, seed, name, size = 28, dim = false, status }: {
  icon?: string
  glyph?: IconGlyph
  hue?: IconHue
  seed: string
  name: string
  size?: number
  dim?: boolean
  status?: ItemStatus
}): React.JSX.Element {
  const fade = dim ? 'opacity-50' : ''
  const picture = icon
    ? <img src={icon} alt="" draggable={false} width={size} height={size} className={`op-icon shrink-0 rounded-md object-contain ${fade}`} />
    : <IconMark glyph={glyph} hue={hue ?? iconHueFor(seed)} letter={name} size={size} className={fade} />
  if (!status) return picture
  return (
    <span className="relative shrink-0" style={{ width: size, height: size }}>
      {picture}
      <span aria-hidden className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--sw-bg-elevated)] ${STATUS_COLOR[status]}`} data-testid="item-status" data-status={status} />
    </span>
  )
}
