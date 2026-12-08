import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { authorizeToolCall } from '../../src/main/pi-security'
import type { ActionReview } from '../../src/main/action-reviewer'

const scope = { workingDir: path.join(os.homedir(), 'Documents', 'project') }
const hookWrite = { path: '.git/hooks/pre-commit', content: '#!/bin/sh\nnpm test' }

describe('auto tier routes would-be prompts through the reviewer', () => {
  it('reviewer allow → runs without asking the user', async () => {
    const onConfirmation = vi.fn(async () => false)
    const review: ActionReview = vi.fn(async () => ({ kind: 'allow' as const, reason: '用户要求加钩子' }))
    const verdict = await authorizeToolCall('write', hookWrite, { conversationId: 'r1', scope, onConfirmation, review })
    expect(verdict).toBeUndefined()
    expect(onConfirmation).not.toHaveBeenCalled()
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'write', args: hookWrite, concern: expect.stringContaining('受保护位置') }),
      undefined
    )
  })

  it('reviewer block → the reason goes back to the model, the user is not interrupted', async () => {
    const onConfirmation = vi.fn(async () => true)
    const review: ActionReview = async () => ({ kind: 'block', reason: '用户没提过改钩子' })
    const verdict = await authorizeToolCall('write', hookWrite, { conversationId: 'r2', scope, onConfirmation, review })
    expect(verdict?.block).toBe(true)
    expect(verdict?.reason).toContain('用户没提过改钩子')
    expect(onConfirmation).not.toHaveBeenCalled()
  })

  it('reviewer unsure/unavailable → falls back to asking the user', async () => {
    const onConfirmation = vi.fn(async () => true)
    const review: ActionReview = async () => ({ kind: 'ask', reason: '自动审核不可用' })
    const verdict = await authorizeToolCall('write', hookWrite, { conversationId: 'r3', scope, onConfirmation, review })
    expect(verdict).toBeUndefined()
    expect(onConfirmation).toHaveBeenCalledTimes(1)
  })

  it('never sees calls the classifier already settles: safe reads and hard denials', async () => {
    const review: ActionReview = vi.fn(async () => ({ kind: 'allow' as const, reason: '' }))
    expect(await authorizeToolCall('read', { path: 'src/index.ts' }, { conversationId: 'r4', scope, review })).toBeUndefined()
    const denied = await authorizeToolCall('read', { path: path.join(os.homedir(), '.ssh', 'id_rsa') }, { conversationId: 'r4', scope, review })
    expect(denied?.block).toBe(true)
    expect(review).not.toHaveBeenCalled()
  })

  it('is not consulted outside the auto tier', async () => {
    const review: ActionReview = vi.fn(async () => ({ kind: 'allow' as const, reason: '' }))
    const onConfirmation = vi.fn(async () => true)
    // 受保护位置带 alwaysConfirm：完全允许档也照问用户，且不经审查员
    await authorizeToolCall('write', hookWrite, { conversationId: 'r5', scope, onConfirmation, review, tier: 'full' })
    expect(review).not.toHaveBeenCalled()
    expect(onConfirmation).toHaveBeenCalledTimes(1)
  })
})
