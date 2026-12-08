/**
 * ACP prompt 内容块 → 发给桌面端的一条用户消息。
 *
 * 握手时声明了 image + embeddedContext，客户端可以发：文字、图片、文件链接、内嵌资源（文本或二进制）。
 * 没声明的类型（音频、自定义块）按协议回 -32602，不再悄悄丢掉。
 * 客户端将来可能在云上：它给的路径未必在这台电脑上，所以文件链接先看本机有没有。
 */

import { statSync, type Stats } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as v1 from '@agentclientprotocol/sdk'

/** 单个文件随消息收发的上限（原始字节）。桌面端发文件用同一个数（src/main/acp-attachments.ts）。 */
export const MAX_INLINE_FILE_BYTES = 10 * 1024 * 1024

/** 模型认得的图片格式；别的图片（heic、svg…）当普通附件存盘，交给工具处理 */
const MODEL_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export interface DesktopUserMessage {
  text: string
  /** 纯 base64，与桌面端粘贴图片同一形状 */
  images: string[]
  /** 二进制附件，桌面端落到本会话 uploads/ 再告诉模型路径 */
  files: { name: string; data: string }[]
  /** 本机上已有的文件，直接告诉模型路径 */
  fileAttachments: { fileName: string; path: string; sizeBytes: number }[]
}

export function formatBytes(bytes: number): string {
  // toFixed(1) 后去掉多余的 .0：上限写成「10 MB」而不是「10.0 MB」
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function nameFromUri(uri: string | undefined, fallback: string): string {
  if (!uri) return fallback
  try {
    return decodeURIComponent(basename(new URL(uri).pathname)) || fallback
  } catch {
    return basename(uri) || fallback
  }
}

function localPath(uri: string): string | null {
  try {
    return uri.startsWith('file:') ? fileURLToPath(uri) : null
  } catch {
    return null
  }
}

export function toDesktopUserMessage(blocks: ReadonlyArray<{ type: string; [key: string]: any }>): DesktopUserMessage {
  const text: string[] = []
  const message: DesktopUserMessage = { text: '', images: [], files: [], fileAttachments: [] }

  const addBinary = (name: string, mimeType: string | undefined, data: string): void => {
    const size = Buffer.byteLength(data, 'base64')
    if (size > MAX_INLINE_FILE_BYTES) {
      text.push(`[附件「${name}」有 ${formatBytes(size)}，超过 ${formatBytes(MAX_INLINE_FILE_BYTES)} 的上限，没有收到]`)
    } else if (mimeType && MODEL_IMAGE_TYPES.has(mimeType)) {
      message.images.push(data)
    } else {
      message.files.push({ name, data })
    }
  }

  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text) text.push(block.text)
        break
      case 'image':
        addBinary(nameFromUri(block.uri, 'image'), block.mimeType, block.data || '')
        break
      case 'resource': {
        const resource = block.resource || {}
        if (typeof resource.text === 'string') {
          text.push(`\n\n[Embedded resource: ${resource.uri}]\n${resource.text}`)
        } else if (typeof resource.blob === 'string') {
          addBinary(nameFromUri(resource.uri, 'attachment'), resource.mimeType, resource.blob)
        }
        break
      }
      case 'resource_link': {
        const path = localPath(block.uri)
        if (!path) {
          text.push(`[Resource: ${block.name || block.uri}](${block.uri})`)
          break
        }
        let stat: Stats | undefined
        try { stat = statSync(path) } catch { /* 不在这台电脑上 */ }
        if (stat?.isFile()) {
          message.fileAttachments.push({ fileName: block.name || basename(path), path, sizeBytes: stat.size })
        } else if (stat) {
          text.push(`[Resource: ${block.name || path}](${block.uri})`)
        } else {
          text.push(`[对方给了文件「${block.name || path}」的路径，但这台电脑上没有这个文件：${path}]`)
        }
        break
      }
      default:
        throw new v1.RequestError(-32602, `OpenPipal 不接收 ${block.type} 类型的内容（支持文字、图片和文件）`)
    }
  }

  message.text = text.join('\n')
  return message
}
