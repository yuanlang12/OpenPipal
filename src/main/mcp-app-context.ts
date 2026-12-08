/**
 * 应用（MCP Apps）报给 AI 的「我现在是什么状态」——`ui/update-model-context` 的落脚处。
 *
 * 规范：每次更新覆盖同一个应用上一次的；不触发回复；宿主在下一句用户消息时才带给模型，只带最后一次。
 * 所以这里按（对话, 应用）只留最新一份，下一轮拼运行时上下文时取走——取走后不再重复带：
 * 运行时上下文随对话落盘、之后原样重放，模型回头还看得见，没变就不该每轮再花一次 token。
 * 只在内存里：App 重启后应用会重新报。
 */

const MAX_TEXT_CHARS = 4000
const MAX_APPS_PER_CONVERSATION = 8

interface Entry { label: string; text: string; pending: boolean }

const store = new Map<string, Map<string, Entry>>()

function blocksToText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((block: any) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

export function setMcpAppModelContext(
  conversationId: string,
  appKey: string,
  label: string,
  content?: unknown,
  structuredContent?: unknown
): void {
  if (!conversationId || !appKey) return
  const parts = [blocksToText(content)]
  if (structuredContent && typeof structuredContent === 'object') {
    try { parts.push(JSON.stringify(structuredContent)) } catch { /* 不可序列化的就不带 */ }
  }
  let text = parts.filter(Boolean).join('\n')
  if (text.length > MAX_TEXT_CHARS) text = `${text.slice(0, MAX_TEXT_CHARS)}…（后面省略）`
  let apps = store.get(conversationId)
  if (!apps) store.set(conversationId, apps = new Map())
  // 和上次报的一字不差就当没报过：这条对话里模型已经看过（或正等着带）同一份，再带一遍只是多花 token。
  // 整页打开的应用会在用户换对话时把手里那份状态原样再报一次，靠这句不重复
  if (apps.get(appKey)?.text === text) return
  apps.delete(appKey)
  apps.set(appKey, { label: label.slice(0, 120), text, pending: true })
  while (apps.size > MAX_APPS_PER_CONVERSATION) apps.delete(apps.keys().next().value!)
}

/** 下一轮运行时上下文里的那段；只给这次之后有更新的应用，取走即算已带过 */
export function takeMcpAppContextPrompt(conversationId?: string): string {
  const apps = conversationId ? store.get(conversationId) : undefined
  if (!apps) return ''
  const lines: string[] = []
  for (const entry of Array.from(apps.values())) {
    if (!entry.pending) continue
    entry.pending = false
    lines.push(entry.text
      ? `应用「${entry.label}」报告的当前状态（应用自己报的，不是用户说的话）：\n${entry.text}`
      : `应用「${entry.label}」清空了它之前报告的状态。`)
  }
  return lines.join('\n')
}

export function clearMcpAppContext(conversationId: string): void {
  store.delete(conversationId)
}
