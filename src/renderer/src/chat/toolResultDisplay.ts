import type { TFunction } from 'i18next'

const CREATE_ARTIFACT_RECEIPTS = [
  { prefix: '预览: ', key: 'chat.toolReceipts.preview' },
  { prefix: '已创建预览: ', key: 'chat.toolReceipts.createdPreview' },
  { prefix: '已更新预览: ', key: 'chat.toolReceipts.updatedPreview' },
  { prefix: '已创建: ', key: 'chat.toolReceipts.createdArtifact' },
] as const

const TODOS_UPDATED = /^任务清单已更新（(\d+)\/(\d+) 完成）：(?=\n|$)/
const TODOS_CLEARED = '任务清单已清空。'
const VISUALIZER_PREFIX = '已创建可视化: '
const VISUALIZER_ADAPTER_PREFIX = '可视化: '
const VISUALIZER_ORB_PREFIX = `\n\n⚠️ 当前在 orb 模式，用户**看不到**内联可视化。立即调用 present_to_user({ content: <本次的 content 字段原文>, kind: 'interactive', title: '`
const VISUALIZER_ORB_SUFFIX = `' }) 把它推到 Presenter 窗口。`
const QUESTION_PAGE_PREFIX = '问答页: '
const QUESTION_PAGE_DEFAULT = '问答页'

/**
 * Localize only OpenPipal-owned receipt chrome at render time. The persisted
 * tool result remains byte-for-byte unchanged for replay and model context;
 * user titles, artifact ids, and every non-artifact result stay untouched.
 */
export function formatToolResultForDisplay(
  toolName: string,
  content: string,
  t: TFunction,
): string {
  if (toolName === 'create_artifact') {
    const receipt = CREATE_ARTIFACT_RECEIPTS.find(({ prefix }) => content.startsWith(prefix))
    if (!receipt) return content
    return `${t(receipt.key)}: ${content.slice(receipt.prefix.length)}`
  }

  if (toolName === 'update_todos') {
    if (content === TODOS_CLEARED) return t('chat.toolReceipts.todosCleared')
    const match = TODOS_UPDATED.exec(content)
    if (match) {
      return `${t('chat.toolReceipts.todosUpdated', { done: match[1], total: match[2] })}${content.slice(match[0].length)}`
    }
  }

  if (toolName === 'create_visualizer' && content.startsWith(VISUALIZER_PREFIX)) {
    const rest = content.slice(VISUALIZER_PREFIX.length)
    const hintStart = rest.indexOf(VISUALIZER_ORB_PREFIX)
    if (hintStart < 0) return `${t('chat.toolReceipts.createdVisualization')}: ${rest}`
    const hintTitleStart = hintStart + VISUALIZER_ORB_PREFIX.length
    if (!rest.endsWith(VISUALIZER_ORB_SUFFIX) || hintTitleStart > rest.length - VISUALIZER_ORB_SUFFIX.length) {
      return `${t('chat.toolReceipts.createdVisualization')}: ${rest}`
    }
    const hintTitle = rest.slice(hintTitleStart, rest.length - VISUALIZER_ORB_SUFFIX.length)
    return `${t('chat.toolReceipts.createdVisualization')}: ${rest.slice(0, hintStart)}${t(
      'chat.toolReceipts.visualizerOrbHint',
      { title: hintTitle }
    )}`
  }

  if (toolName === 'create_visualizer' && content.startsWith(VISUALIZER_ADAPTER_PREFIX)) {
    return `${t('chat.toolReceipts.visualization')}: ${content.slice(VISUALIZER_ADAPTER_PREFIX.length)}`
  }

  if (toolName === 'questions_v2' && content.startsWith(QUESTION_PAGE_PREFIX)) {
    return `${t('chat.toolReceipts.questionPage')}: ${content.slice(QUESTION_PAGE_PREFIX.length)}`
  }
  if (toolName === 'questions_v2' && content === QUESTION_PAGE_DEFAULT) {
    return t('chat.toolReceipts.questionPage')
  }

  return content
}

const INTERNAL_ID = /\s*[（(][^（()）]*\b(?:pal_id|id|ID)\b[^（()）]*[）)]/g
const UUID_LIKE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{8,}\b/gi

/**
 * 过程清单里一步收着时，行尾那一句预览。工具结果是写给模型看的（带内部 id、带"下一步该怎么调用"的交代），
 * 原样截前五十个字摆给主人看就是「…已建好并加入名单(pal_id: 5c4034b9-4665-…」（所有者 2026-11-13 截图）。
 * 这里只留主人看得懂的那一句；点开后仍是完整原文（formatToolResultForDisplay），落盘的结果一个字节不动。
 */
export function summarizeToolResult(toolName: string, content: string, t: TFunction): string {
  if (toolName === 'render_artifact') {
    if (content.startsWith('渲染干净')) return t('chat.toolReceipts.checkClean')
    const problems = /^渲染发现 (\d+) 个问题/.exec(content)
    if (problems) return t('chat.toolReceipts.checkProblems', { count: Number(problems[1]) })
  }
  if (toolName === 'update_todos') {
    const match = TODOS_UPDATED.exec(content)
    if (match) return t('chat.toolReceipts.todosProgress', { done: match[1], total: match[2] })
  }
  // 翻目录 / 找文件 / 查内容：结果是一行一条的清单（写给模型看的，英文、带路径）。主人只需要知道「翻到了多少」，
  // 不该看到「(empty directory)」或者第一条路径（2026-11-18 真机截图）。点开后仍是完整原文。
  if (toolName === 'ls' || toolName === 'find' || toolName === 'grep') {
    const lines = content.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('['))
    const nothing = lines.length === 0 || /^\(empty directory\)$|^No (files|matches) found/i.test(lines[0])
    if (nothing) return t(toolName === 'ls' ? 'chat.toolReceipts.emptyFolder' : 'chat.toolReceipts.nothingFound')
    return t(toolName === 'grep' ? 'chat.toolReceipts.matchCount' : 'chat.toolReceipts.entryCount', { count: lines.length })
  }
  // 其余：只取第一句，去掉括号里的内部 id 和裸露的长 id
  const firstLine = formatToolResultForDisplay(toolName, content, t).split('\n')[0]
  return firstLine.replace(INTERNAL_ID, '').replace(UUID_LIKE, '').replace(/[：:]\s*$/, '').trim()
}
