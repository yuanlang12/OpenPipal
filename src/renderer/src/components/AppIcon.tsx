import { iconHueFor } from '../../../shared/icon-mark'
import { IconMark } from './icon-mark/IconMark'

/**
 * 应用的图标：它自己声明了就用它的（MCP 的 `icons`）；没声明就照图标规范现画一个——按名字散列一个色、画名字的第一个字。
 * 左栏收起后只剩图标，五个应用要一眼分得开，所以不能都用同一个通用图标。
 */
export function AppIcon({ app, className = '' }: { app: { title: string; icon?: string }; className?: string }) {
  if (app.icon) {
    return <img src={app.icon} alt="" draggable={false} className={`op-icon h-4 w-4 shrink-0 object-contain ${className}`} />
  }
  return <IconMark hue={iconHueFor(app.title)} letter={app.title} size={16} className={className} />
}
