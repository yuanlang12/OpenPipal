import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../src/renderer/src/types'
import { createRendererI18n } from '../../src/renderer/src/i18n'
import {
  collectConversationSources,
  resolveWorkspaceEntryLabel,
} from '../../src/renderer/src/components/workspace/workspaceEntries'

function userMessage(patch: Partial<ChatMessage>): ChatMessage {
  return {
    id: `user-${Math.random()}`,
    role: 'user',
    content: '',
    timestamp: 100,
    ...patch
  }
}

describe('workspace conversation entries', () => {
  it('来源只收集用户上传文件和粘贴图，不混入 Agent 截图或工具轨迹', async () => {
    const sources = collectConversationSources([
      userMessage({
        fileAttachments: [{ fileName: '作业.pdf', fileType: 'pdf', sizeBytes: 12, path: '/tmp/uploads/作业.pdf' }],
        imagePaths: ['uploads/pasted-homework.png'],
        images: ['image-data']
      }),
      {
        id: 'tool-shot', role: 'tool', content: '', toolName: 'capture_screenshot',
        screenshot: 'agent-screenshot', timestamp: 101
      },
      userMessage({
        imagePaths: ['uploads/pasted-homework.png'],
        images: ['image-data'],
        timestamp: 102
      }),
      userMessage({ messageKind: 'task-trigger', fileAttachments: [{ fileName: 'hidden.csv', fileType: 'csv', sizeBytes: 1, path: '/tmp/hidden.csv' }] })
    ])

    expect(sources).toEqual([
      expect.objectContaining({ kind: 'file', name: '作业.pdf', path: '/tmp/uploads/作业.pdf' }),
      expect.objectContaining({ kind: 'image', name: '', labelKey: 'shell.workspace.fallback.image', imagePath: 'uploads/pasted-homework.png', imageData: 'image-data' })
    ])

    const zh = await createRendererI18n('zh-CN')
    const en = await createRendererI18n('en')
    expect(resolveWorkspaceEntryLabel(sources[0], zh.getFixedT('zh-CN'))).toBe('作业.pdf')
    expect(resolveWorkspaceEntryLabel(sources[0], en.getFixedT('en'))).toBe('作业.pdf')
    expect(resolveWorkspaceEntryLabel(sources[1], zh.getFixedT('zh-CN'))).toBe('图片 1')
    expect(resolveWorkspaceEntryLabel(sources[1], en.getFixedT('en'))).toBe('Image 1')
  })

  it('未命名来源的身份不随语言变化', async () => {
    const messages = [userMessage({ id: 'stable-message', fileAttachments: [{} as any] })]
    const first = collectConversationSources(messages)[0]
    const second = collectConversationSources(messages)[0]
    const zh = await createRendererI18n('zh-CN')
    const en = await createRendererI18n('en')

    expect(first.id).toBe('attachment:stable-message:0')
    expect(second.id).toBe(first.id)
    expect(resolveWorkspaceEntryLabel(first, zh.getFixedT('zh-CN'))).toBe('未命名文件')
    expect(resolveWorkspaceEntryLabel(first, en.getFixedT('en'))).toBe('Untitled file')
  })
})
