/**
 * 中文标点旁边的 **加粗** 补认。
 * CommonMark 规定结束的 ** 前面若是标点、后面又紧跟文字，就不算结束符——英文里没问题（标点后有空格），
 * 中文里天天撞上：「**验收说明：**谜题逻辑已通过」「**http://127.0.0.1:4173/**。使用…」会把两对星号原样露在正文里
 * （2026-11-12 团队话题的最终汇报实录）。解析完以后扫一遍：还以文字形态留着的成对 **，按"开头后面不是空白、
 * 结尾前面不是空白"补成加粗。行内代码 / 代码块是别的节点类型，碰不到。
 */
interface MdNode { type: string; value?: string; url?: string; children?: MdNode[] }

/**
 * 裸网址后面紧跟星号或中文标点时，GFM 的自动链接会一路吃到下一个空白——「http://127.0.0.1:4173/**。使用」整段成了链接，
 * 点开是个坏地址。在第一个 ** 或中文句读处截断，后半截还给正文。只动"文字就是网址"的自动链接，手写的 [文字](地址) 不碰。
 */
const AUTOLINK_STOP = /\*\*|[，。；！？、）】》」』]/
function trimAutolinks(children: MdNode[]): MdNode[] {
  return children.flatMap(node => {
    const label = node.type === 'link' && node.children?.length === 1 && node.children[0].type === 'text' ? node.children[0].value ?? '' : ''
    const cut = /^(https?:\/\/|www\.)/i.test(label) ? label.search(AUTOLINK_STOP) : -1
    if (cut <= 0) return [node]
    const kept = label.slice(0, cut)
    return [
      { ...node, url: /^www\./i.test(kept) ? `http://${kept}` : kept, children: [{ type: 'text', value: kept }] },
      { type: 'text', value: label.slice(cut) }
    ]
  })
}

const isSpace = (ch: string | undefined): boolean => ch === undefined || /\s/.test(ch)

function fixChildren(children: MdNode[]): MdNode[] {
  const out: MdNode[] = []
  let strong: MdNode[] | null = null
  const sink = (): MdNode[] => strong ?? out
  const pushText = (value: string): void => {
    if (!value) return
    const target = sink()
    const last = target[target.length - 1]
    if (last?.type === 'text') last.value = (last.value ?? '') + value
    else target.push({ type: 'text', value })
  }
  children.forEach((node, index) => {
    if (node.type !== 'text' || !node.value?.includes('**')) { sink().push(node); return }
    const value = node.value
    let from = 0
    for (let at = value.indexOf('**'); at !== -1; at = value.indexOf('**', from)) {
      pushText(value.slice(from, at))
      from = at + 2
      const next = from < value.length ? value[from] : (index + 1 < children.length ? 'x' : undefined)
      const prev = at > 0 ? value[at - 1] : (sink().length > 0 ? 'x' : undefined)
      if (!strong && !isSpace(next)) strong = []
      else if (strong && strong.length > 0 && !isSpace(prev)) { out.push({ type: 'strong', children: strong }); strong = null }
      else pushText('**')
    }
    pushText(value.slice(from))
  })
  // 没等到结尾的开头：原样放回去
  if (strong) {
    const dangling: MdNode[] = strong
    strong = null
    pushText('**')
    for (const node of dangling) { if (node.type === 'text') pushText(node.value ?? ''); else out.push(node) }
  }
  return out
}

function walk(node: MdNode): void {
  if (!node.children || node.type === 'code' || node.type === 'inlineCode') return
  for (const child of node.children) walk(child)
  if (node.children.some(child => child.type === 'link')) node.children = trimAutolinks(node.children)
  if (node.children.some(child => child.type === 'text' && child.value?.includes('**'))) node.children = fixChildren(node.children)
}

export function remarkCjkStrong() {
  return (tree: unknown): void => walk(tree as MdNode)
}
