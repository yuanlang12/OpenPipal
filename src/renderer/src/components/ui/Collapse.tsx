import { useEffect, useState, type ReactNode } from 'react'

/**
 * 带过渡的收展：高度从 0 平滑到内容高度（样式在 .op-collapse）。
 * 以前展开收起都是「一下子出现 / 一下子消失」，下面的内容跟着跳一截。
 *
 * 收起后内容从 DOM 里卸掉（等过渡走完再卸），不留一堆看不见却还在更新的节点。
 */
export function Collapse({ open, children, className = '' }: { open: boolean; children: ReactNode; className?: string }) {
  // mounted：内容在不在 DOM 里；shown：是不是展开态（比 mounted 晚一帧，过渡才有起点）
  const [mounted, setMounted] = useState(open)
  const [shown, setShown] = useState(open)

  useEffect(() => {
    if (open) {
      setMounted(true)
      const frame = requestAnimationFrame(() => setShown(true))
      return () => cancelAnimationFrame(frame)
    }
    setShown(false)
    const timer = setTimeout(() => setMounted(false), 240)
    return () => clearTimeout(timer)
  }, [open])

  if (!mounted) return null
  return (
    <div className={`op-collapse ${className}`} data-open={shown ? 'true' : 'false'}>
      <div>{children}</div>
    </div>
  )
}
