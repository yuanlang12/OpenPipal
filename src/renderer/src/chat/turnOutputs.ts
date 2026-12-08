import type { ChatMessage } from '../types'
import type { OutputFile } from '../../../shared/turn-outputs'
import { toolArgsFilePath } from './messages'
import { stripDcSuffix } from '../utils/format'

function parseArgs(raw: string | undefined): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}

/** 文件系统的修改时间和消息时间戳不完全对齐：时间窗两头各放 2 秒（验收卡关看"这一轮起点"也留同样的余量） */
const CLOCK_SLACK_MS = 2000

/** 交接卡（subagent 工具消息）的 toolArgs 里存着成员的整段记录（见 SubagentCard）：Pi 格式的消息 */
interface MemberMessage {
  role?: string
  content?: unknown
  toolCallId?: string
  isError?: boolean
  timestamp?: number
}

function memberMessagesOf(message: ChatMessage): MemberMessage[] {
  if (message.toolName !== 'subagent') return []
  const list = parseArgs(message.toolArgs)?.messages
  return Array.isArray(list) ? list.filter((m): m is MemberMessage => Boolean(m) && typeof m === 'object') : []
}

/** 成员在交接里用 write / edit 写下的文件（失败的那次不算） */
function memberWrites(messages: MemberMessage[], fallbackTimestamp: number): Array<{ path: string; timestamp: number }> {
  const failed = new Set(messages.filter(m => m.role === 'toolResult' && m.isError && m.toolCallId).map(m => m.toolCallId))
  const out: Array<{ path: string; timestamp: number }> = []
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue
    for (const block of m.content as Array<Record<string, any>>) {
      if (block?.type !== 'toolCall' || (block.name !== 'write' && block.name !== 'edit') || failed.has(block.id)) continue
      const path = block.arguments?.path ?? block.arguments?.file_path
      if (typeof path === 'string') out.push({ path, timestamp: typeof m.timestamp === 'number' ? m.timestamp : fallbackTimestamp })
    }
  }
  return out
}

const isAbsolutePath = (path: string): boolean => path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)

/** 相对路径接到工作目录后面（`./a/b.md`、`a/b.md` 都认；`../` 往上跳的不认——跳出工作目录就不知道落在哪了） */
function resolveAgainst(baseDir: string, path: string): string | undefined {
  const tail = path.replace(/^\.[\\/]/, '')
  if (!tail || tail.startsWith('..') || tail.startsWith('~')) return undefined
  const separator = baseDir.includes('\\') && !baseDir.includes('/') ? '\\' : '/'
  return `${baseDir.replace(/[\\/]+$/, '')}${separator}${tail}`
}

/**
 * 这一轮从对话记录里看得出来的文件：生成 / 导出的文档，write / edit 写下的文件，
 * 以及交接卡里成员用 write / edit 写下的文件。
 * 已经自己摆在台面上的成品卡（预览、可视化）不在这里重复。失败的那次调用不算。
 *
 * 路径：绝对路径直接认。相对路径要知道落在哪才认——给了 baseDir（这条对话的工作目录，工具就是在那里跑的）
 * 就接上去；没给就不认。以前一律不认相对路径：模型说「写好了，放在 周报.md」，回复下面却没有成果卡
 * （2026-11-18 实测），而写相对路径恰恰是有工作目录时最常见的写法。团队话题不给 baseDir：成员各有各的目录。
 */
export function outputFilesFromMessages(messages: ChatMessage[], baseDir?: string): OutputFile[] {
  const byPath = new Map<string, OutputFile>()
  const add = (raw: string | undefined, mtime: number, extra: Partial<OutputFile> = {}): void => {
    if (!raw) return
    const path = isAbsolutePath(raw) ? raw : baseDir ? resolveAgainst(baseDir, raw) : undefined
    if (path) byPath.set(path, { rel: path, path, mtime, ...extra })
  }
  for (const message of messages) {
    if (message.role !== 'tool' || message.artifactRef) continue
    // 交接本身报错（被停、超轮次）时成员可能已经写了东西：看成员自己那次调用成没成
    if (message.toolName === 'subagent') {
      for (const write of memberWrites(memberMessagesOf(message), message.timestamp)) add(write.path, write.timestamp)
      continue
    }
    if (message.toolIsError) continue
    if (message.toolName === 'generate_document' || message.toolName === 'export_artifact') {
      const args = parseArgs(message.toolArgs)
      add(typeof args?.filePath === 'string' ? args.filePath : undefined, message.timestamp, {
        ...(typeof args?.fileSize === 'number' && args.fileSize ? { size: args.fileSize } : {}),
        // 导出的 mp4 / pdf 沿用那一页的标题，页的标题常带 .dc.html——不去掉就会出现「xx.dc.html · 视频」这样的一行
        ...(typeof args?.title === 'string' && args.title ? { title: stripDcSuffix(args.title) } : {})
      })
    } else if (message.toolName === 'write' || message.toolName === 'edit') {
      add(toolArgsFilePath(message.toolArgs) || undefined, message.timestamp)
    }
  }
  return Array.from(byPath.values())
}

/**
 * 这一轮在磁盘上动文件的时间窗：主人发话起，到这一轮自己的最后一条消息止（交接卡里成员的消息也算）。
 * 终点不取"下一次发话"——最后一轮没有下一次，等于开到现在；中间的轮次在两次发话之间，同团队别的话题也可能跑过好几轮。
 * 工具消息的时间戳是开跑的时刻，所以靠的是"收尾那条回复在所有工具跑完之后"；一轮停在工具上（被停 / 出错）时，
 * 最后那个工具跑着的时候写的文件可能落在窗外，write / edit 写的还能靠路径找回来（outputFilesFromMessages）。
 */
export function turnFileWindow(userTimestamp: number, messages: ChatMessage[]): { since: number; until: number } {
  let end = userTimestamp
  for (const message of messages) {
    if (message.timestamp > end) end = message.timestamp
    for (const member of memberMessagesOf(message)) if (typeof member.timestamp === 'number' && member.timestamp > end) end = member.timestamp
  }
  return { since: userTimestamp - CLOCK_SLACK_MS, until: end + CLOCK_SLACK_MS }
}

/** AI 做出来的一件预览（对话记录里的锚点：artifactRef） */
export interface OutputPreview { id: string; type: string; title: string }

/** 这条消息是 AI 做出来的一件预览的锚点（网页 / 文档 / 图…，点了在工作区里打开） */
export const isPreviewAnchor = (message: { toolName?: string; artifactRef?: { id: string } }): boolean =>
  message.toolName === 'create_artifact' && !!message.artifactRef?.id

/**
 * 整条对话的成果（侧边面板「成果」那一页）：和每一轮轮尾的成果卡同一套规则，只是把所有轮次合起来。
 * 预览同一件改过几次只算一件（按最后一次的标题），新做的排前面；文件交给 pickTurnOutputs 去分成品 / 其他。
 */
export function conversationOutputs(messages: ChatMessage[], baseDir?: string): { previews: OutputPreview[]; files: OutputFile[]; replyText: string } {
  const previews = new Map<string, OutputPreview>()
  for (const message of messages) {
    const ref = message.artifactRef
    if (isPreviewAnchor(message) && ref && !message.toolIsError) {
      previews.delete(ref.id)
      previews.set(ref.id, { id: ref.id, type: ref.type, title: ref.title })
    }
  }
  const replyText = messages
    .filter(message => message.role === 'assistant' && typeof message.content === 'string')
    .map(message => message.content as string)
    .join('\n')
  return { previews: Array.from(previews.values()).reverse(), files: outputFilesFromMessages(messages, baseDir), replyText }
}
