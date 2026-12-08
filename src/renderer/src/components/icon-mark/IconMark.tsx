import { memo, useMemo } from 'react'
import { iconMarkDataUri, type IconGlyph, type IconHue } from '../../../../shared/icon-mark'

/**
 * 图标：一个线条图形、没有底，只有最关键的那一两笔带色（规范在 shared/icon-mark.ts，这里只是把那张 SVG 当图片画）。
 * 和 Pal 做的应用自己带的图标是同一个函数画的，摆在一起一个样。
 * 没有图形的（用户自己加的、认不出是什么的）用那个色画名字的第一个字。
 * `op-icon` 这个类让图片里的深浅两套色跟着 App 的主题走（components.css）。
 */
export const IconMark = memo(function IconMark({ glyph, hue, letter, size = 32, className = '' }: {
  glyph?: IconGlyph
  hue: IconHue
  /** 没有图形时画的那个字（给整个名字就行，取第一个字） */
  letter?: string
  size?: number
  className?: string
}): React.JSX.Element {
  const shown = glyph ? undefined : Array.from((letter ?? '').trim())[0]?.toUpperCase() || '·'
  const src = useMemo(() => iconMarkDataUri(glyph ? { hue, glyph } : { hue, letter: shown }), [glyph, hue, shown])
  return <img src={src} alt="" draggable={false} width={size} height={size} data-icon-letter={shown} className={`op-icon shrink-0 ${className}`} />
})
