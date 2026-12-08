import type { ChatMessage } from '../../types'
import type { TFunction } from 'i18next'

type LocalizedWorkspaceLabel = {
  labelKey?: string
  labelParams?: Record<string, string | number>
}

export type ConversationSourceEntry = LocalizedWorkspaceLabel & {
  id: string
  kind: 'file' | 'image' | 'url'
  name: string
  timestamp: number
  path?: string
  url?: string
  /** 会话 artifacts 目录下的相对上传路径（如 uploads/pasted-*.png） */
  imagePath?: string
  /** 旧消息/落盘失败时的内联兜底；常规路径优先按 imagePath 懒读取 */
  imageData?: string
}

type AttachmentLike = {
  path?: unknown
  url?: unknown
  fileName?: unknown
  name?: unknown
}

function basename(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).pop() || value
}

/**
 * 会话来源只认用户明确提供的材料：上传文件、拖放/粘贴图片，以及旧版消息里的链接附件。
 * Agent 截图、工具读写、技能和历史产物不算输入来源，避免把过程痕迹误当成用户材料。
 */
export function collectConversationSources(messages: ChatMessage[]): ConversationSourceEntry[] {
  const seen = new Set<string>()
  const entries: ConversationSourceEntry[] = []
  let imageIndex = 0

  for (const message of messages) {
    if (message.role !== 'user' || message.messageKind === 'task-trigger') continue
    const timestamp = message.timestamp || 0
    const legacyMessage = message as ChatMessage & { attachments?: AttachmentLike[] }
    const attachments: AttachmentLike[] | undefined = message.fileAttachments || legacyMessage.attachments

    if (Array.isArray(attachments)) {
      for (let attachmentIndex = 0; attachmentIndex < attachments.length; attachmentIndex += 1) {
        const attachment = attachments[attachmentIndex]
        const path = typeof attachment?.path === 'string' ? attachment.path : undefined
        const url = typeof attachment?.url === 'string' ? attachment.url : undefined
        const name = String(attachment?.fileName || attachment?.name || basename(path || url || ''))
        const key = `attachment:${path || url || `${message.id}:${attachmentIndex}`}`
        if (seen.has(key)) continue
        seen.add(key)
        entries.push({
          id: key,
          kind: url && !path ? 'url' : 'file',
          name,
          ...(!name ? { labelKey: 'shell.workspace.fallback.untitledFile' } : {}),
          timestamp,
          path,
          url
        })
      }
    }

    const paths = Array.isArray(message.imagePaths) ? message.imagePaths : []
    const images = Array.isArray(message.images) ? message.images : []
    const imageCount = Math.max(paths.length, images.length)
    for (let i = 0; i < imageCount; i++) {
      const imagePath = paths[i]
      const imageData = images[i]
      if (!imagePath && !imageData) continue
      imageIndex += 1
      const key = `image:${imagePath || imageData}`
      if (seen.has(key)) continue
      seen.add(key)
      entries.push({
        id: key,
        kind: 'image',
        name: '',
        labelKey: 'shell.workspace.fallback.image',
        labelParams: { count: imageIndex },
        timestamp,
        imagePath,
        imageData
      })
    }
  }

  return entries
}

/** Resolve only OpenPipal-owned fallbacks; user, Agent, file, and artifact titles remain byte-for-byte unchanged. */
export function resolveWorkspaceEntryLabel(
  entry: Pick<LocalizedWorkspaceLabel, 'labelKey' | 'labelParams'> & { name?: string; title?: string },
  t: TFunction
): string {
  const raw = entry.name ?? entry.title ?? ''
  return raw || (entry.labelKey ? t(entry.labelKey, entry.labelParams) : '')
}
