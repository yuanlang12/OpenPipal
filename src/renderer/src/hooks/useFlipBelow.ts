import { useLayoutEffect, useState, type RefObject } from 'react'

/**
 * 默认往上弹的菜单：上面放不下就改成往下。
 *
 * 「放不下」= 菜单上沿伸到了会裁它的祖先（滚动区、overflow:hidden 的外壳）外面。那一截看不见，也滚不到
 * （往上超出滚动区的内容没有滚动条可达），里面的选项就点不了——设计助手开始页输入卡离页面顶很近，
 * 「+」菜单的头两项就这样被标题栏盖住过（2026-11-18 所有者截图）。往下超出则没事：超出的部分会把页面撑长。
 *
 * 用法：const below = useFlipBelow(menuRef, open)，为真时把 `bottom-full mb-1` 换成 `top-full mt-1`。
 * 在浏览器画出来之前量（useLayoutEffect），不会先闪一下再跳。
 */
export function useFlipBelow(menuRef: RefObject<HTMLElement>, open: boolean): boolean {
  const [below, setBelow] = useState(false)
  useLayoutEffect(() => {
    if (!open) { setBelow(false); return }
    const menu = menuRef.current
    if (!menu) return
    // 最靠下的那条「裁切线」：所有会裁内容的祖先里，上沿最低的那个
    let ceiling = 0
    for (let node = menu.parentElement; node; node = node.parentElement) {
      if (getComputedStyle(node).overflowY !== 'visible') ceiling = Math.max(ceiling, node.getBoundingClientRect().top)
    }
    if (menu.getBoundingClientRect().top < ceiling) setBelow(true)
  }, [open, menuRef])
  return below
}
