import { describe, expect, it } from 'vitest'
import { pendingBelongsTo, type PendingMessage } from '../../src/renderer/src/stores/chatStore'

const pending = (conversationId?: string): PendingMessage => ({ id: 'p', content: '追问', createdAt: 1, conversationId })

// 追问队列是全局一份：不按会话认领的话，在 A 里排的追问会显示在 B 里、并在 B 的一轮结束时被自动发进 B
describe('queued follow-ups stay with the conversation they were typed in', () => {
  it('belongs only to its own conversation', () => {
    expect(pendingBelongsTo(pending('a'), 'a')).toBe(true)
    expect(pendingBelongsTo(pending('a'), 'b')).toBe(false)
    expect(pendingBelongsTo(pending('a'), null)).toBe(false)
  })

  it('a message with no recorded conversation is not stranded', () => {
    expect(pendingBelongsTo(pending(undefined), 'b')).toBe(true)
  })
})
