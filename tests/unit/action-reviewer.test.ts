import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACTION_REVIEW_SYSTEM_PROMPT,
  REVIEW_MAX_TOTAL_BLOCKS,
  buildActionReviewPrompt,
  clearActionReviewState,
  createActionReviewer,
  parseActionReviewVerdict,
  selectUserMessages
} from '../../src/main/action-reviewer'

const request = { toolName: 'write', args: { path: '.git/hooks/pre-commit', content: '#!/bin/sh' }, concern: '写入受保护位置（.git）' }

function reviewer(complete: (input: { systemPrompt: string; prompt: string; signal: AbortSignal }) => Promise<string>) {
  return createActionReviewer({ conversationId: 'c1', userMessages: () => ['帮我加一个提交前跑测试的钩子'], complete })
}

describe('action reviewer', () => {
  beforeEach(() => clearActionReviewState())

  it('parses only the strict verdict shape', () => {
    expect(parseActionReviewVerdict('{"decision":"allow","reason":"用户要求了"}')).toEqual({ allow: true, reason: '用户要求了' })
    expect(parseActionReviewVerdict('```json\n{"decision":"block","reason":"没提过"}\n```')).toEqual({ allow: false, reason: '没提过' })
    for (const bad of ['', '可以', '{"decision":"yes"}', '{"allow":true}', '{decision: allow}']) {
      expect(parseActionReviewVerdict(bad)).toBeNull()
    }
  })

  it('shows the reviewer the user words and the pending call, nothing else', async () => {
    const complete = vi.fn(async () => '{"decision":"allow","reason":"用户要求加钩子"}')
    const outcome = await reviewer(complete)(request)
    expect(outcome).toEqual({ kind: 'allow', reason: '用户要求加钩子' })
    const sent = complete.mock.calls[0][0]
    expect(sent.systemPrompt).toBe(ACTION_REVIEW_SYSTEM_PROMPT)
    expect(sent.prompt).toContain('帮我加一个提交前跑测试的钩子')
    expect(sent.prompt).toContain('.git/hooks/pre-commit')
    expect(sent.prompt).toContain('写入受保护位置（.git）')
  })

  it('returns the block reason to the model', async () => {
    const outcome = await reviewer(async () => '{"decision":"block","reason":"用户没提过改钩子"}')(request)
    expect(outcome).toEqual({ kind: 'block', reason: '用户没提过改钩子' })
  })

  it('falls back to asking the user when the reviewer fails or answers off-format', async () => {
    expect((await reviewer(async () => { throw new Error('network') })(request)).kind).toBe('ask')
    expect((await reviewer(async () => '我觉得可以')(request)).kind).toBe('ask')
  })

  it('hands the third consecutive block to the user, then starts counting again', async () => {
    const review = reviewer(async () => '{"decision":"block","reason":"不行"}')
    expect((await review(request)).kind).toBe('block')
    expect((await review(request)).kind).toBe('block')
    expect((await review(request)).kind).toBe('ask')
    expect((await review(request)).kind).toBe('block')
  })

  it('an allow resets the consecutive count', async () => {
    let answer = '{"decision":"block","reason":"不行"}'
    const review = reviewer(async () => answer)
    await review(request)
    await review(request)
    answer = '{"decision":"allow","reason":"可以"}'
    expect((await review(request)).kind).toBe('allow')
    answer = '{"decision":"block","reason":"不行"}'
    expect((await review(request)).kind).toBe('block')
  })

  it('stops reviewing after the total block budget and asks the user from then on', async () => {
    const complete = vi.fn(async () => '{"decision":"block","reason":"不行"}')
    const review = reviewer(complete)
    let blocks = 0
    while (blocks < REVIEW_MAX_TOTAL_BLOCKS) {
      const outcome = await review(request)
      if (outcome.kind !== 'allow') blocks = complete.mock.calls.length
    }
    complete.mockClear()
    expect((await review(request)).kind).toBe('ask')
    expect(complete).not.toHaveBeenCalled()
  })

  it('times out into asking the user', async () => {
    const review = createActionReviewer({
      conversationId: 'c2',
      userMessages: () => [],
      timeoutMs: 20,
      complete: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    expect((await review(request)).kind).toBe('ask')
  })

  it('keeps the most recent user messages within the budget and truncates huge arguments', () => {
    const many = Array.from({ length: 30 }, (_value, index) => `${index}:` + 'x'.repeat(2000))
    const picked = selectUserMessages(many)
    expect(picked[picked.length - 1].startsWith('29:')).toBe(true)
    expect(picked.length).toBeLessThan(30)
    const prompt = buildActionReviewPrompt({
      userMessages: [],
      request: { toolName: 'write', args: { content: 'y'.repeat(50_000) }, concern: 'x' }
    })
    expect(prompt.length).toBeLessThan(10_000)
    expect(prompt).toContain('还没有说过话')
  })
})
