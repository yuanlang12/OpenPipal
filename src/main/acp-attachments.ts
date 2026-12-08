/**
 * ACP 这条路上的图片与文件，进出两个方向。
 *
 * 进：适配器把客户端发来的图片（纯 base64，与桌面端粘贴图片同形）、二进制附件、本机文件路径
 *     挂在最新那条 user 消息上。这里把附件落到本会话 uploads/，换成桌面端同款的
 *     images / imagePaths / fileAttachments——之后的模型载荷、落盘、跨轮回放都走现成管道。
 * 出：AI 交付的文件（与桌面端「产物」区块同一口径：generate_document / export_artifact 带
 *     filePath 的结果，见 workspaceEntries.ts）读出字节随事件带给适配器。客户端将来可能在云上，
 *     不能指望它按路径来读，所以默认把内容装进消息；超过上限只给路径。
 */
import fs from 'fs'
import path from 'path'
import type { AgentEvent } from './agent-runtime/events'
import { MIME_BY_EXT, persistChatFiles, persistChatImages } from './chat-uploads'
import { classifyToolRisk } from './pi-security'

/** 单个文件随消息发出的上限（原始字节）。适配器收文件用同一个数（openpipal-acp/src/prompt-content.ts）。 */
export const ACP_INLINE_FILE_MAX_BYTES = 10 * 1024 * 1024

const DELIVERABLE_TOOLS = new Set(['generate_document', 'export_artifact'])

const DELIVERABLE_MIME: Record<string, string> = {
  ...MIME_BY_EXT,
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.html': 'text/html',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.json': 'application/json',
}

export interface AcpUserAttachments {
  images?: string[]
  imagePaths?: string[]
  fileAttachments?: { fileName: string; fileType: string; path: string; sizeBytes: number }[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * 原地改写 ACP 最新那条 user 消息：`files` 落盘后并入 fileAttachments 并删掉（字节不进模型载荷），
 * 图片另存一份到 uploads/。返回要随 user 消息落盘的字段（跨轮回放靠它们）。
 */
export function acceptAcpUserAttachments(message: Record<string, any>, conversationId: string): AcpUserAttachments {
  const images = Array.isArray(message.images)
    ? message.images.filter((image: unknown): image is string => typeof image === 'string' && image.length > 0)
    : []
  const files = Array.isArray(message.files)
    ? message.files.filter((file: unknown): file is { name: string; data: string } =>
      isRecord(file) && typeof file.name === 'string' && typeof file.data === 'string')
    : []
  const linked = Array.isArray(message.fileAttachments)
    ? message.fileAttachments.filter((file: unknown): file is { fileName: string; path: string; sizeBytes: number } =>
      isRecord(file) && typeof file.fileName === 'string' && typeof file.path === 'string' && typeof file.sizeBytes === 'number')
    : []
  delete message.files

  const fileAttachments = [...linked, ...persistChatFiles(conversationId, files)]
    .map(file => ({ ...file, fileType: path.extname(file.fileName).slice(1).toLowerCase() || 'file' }))
  const imagePaths = persistChatImages(conversationId, images)

  message.images = images.length ? images : undefined
  message.imagePaths = imagePaths.length ? imagePaths : undefined
  message.fileAttachments = fileAttachments.length ? fileAttachments : undefined
  return {
    ...(images.length ? { images } : {}),
    ...(imagePaths.length ? { imagePaths } : {}),
    ...(fileAttachments.length ? { fileAttachments } : {}),
  }
}

export interface AcpOutgoingFile {
  name: string
  path?: string
  sizeBytes?: number
  mimeType?: string
  /** base64；没有它就说明没随消息带上，原因看 omitted */
  data?: string
  omitted?: 'too-large' | 'unavailable' | 'blocked'
}

/**
 * AI 交付的文件 → 随 SSE 事件带给适配器的那份；不是交付文件的事件返回 null。
 * workingDir 传本会话的工作目录：AI 在客户端项目里生成的文件要按那个目录判能不能读。
 */
export function acpFileForEvent(event: AgentEvent, workingDir?: string): AcpOutgoingFile | null {
  if (event.type !== 'tool_end' || !DELIVERABLE_TOOLS.has(event.name) || event.isError) return null
  let args: Record<string, unknown>
  try {
    args = JSON.parse(event.mcpArgs || '')
  } catch {
    return null
  }
  const filePath = args?.filePath
  // generate_document 的 Markdown 模式后面紧跟一条 artifact 事件，正文由那条带出去
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || typeof args.content === 'string') return null
  const name = typeof args.fileName === 'string' ? args.fileName : path.basename(filePath)

  let sizeBytes: number
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return { name, path: filePath, omitted: 'unavailable' }
    sizeBytes = stat.size
  } catch {
    // 不在这台电脑上（比如开着云电脑时写在云上）。路径本来就在工具结果里，照说
    return { name, path: filePath, omitted: 'unavailable' }
  }
  // 只发 AI 自己就读得到的文件：凭据目录、系统目录、允许范围以外照样挡住（同一道硬边界）
  if (classifyToolRisk('read', { path: filePath }, { workingDir }).level === 'risky') return { name, omitted: 'blocked' }
  const mimeType = DELIVERABLE_MIME[path.extname(filePath).toLowerCase()]
  if (sizeBytes > ACP_INLINE_FILE_MAX_BYTES) return { name, path: filePath, sizeBytes, mimeType, omitted: 'too-large' }
  try {
    return { name, path: filePath, sizeBytes, mimeType, data: fs.readFileSync(filePath).toString('base64') }
  } catch {
    return { name, path: filePath, omitted: 'unavailable' }
  }
}
