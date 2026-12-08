/**
 * 「需要你」的现算规则（chat/needsYou.ts）与它和对话流的分工（chat/groupTurns.ts）。
 *
 * AI 停下来等人的几种时刻都由输入框上方的同一张卡呈现；这里钉住三件事：
 *   1. 该摆的一定摆出来：还在等的权限请求、没回答的提问、待答 / 生成中的一组题；
 *   2. 不该摆的不摆：已经有结论的、后面已有用户消息的、以及「记录里还是 pending 但已经没人在等」的旧请求——
 *      后者以前会在对话流里永远留着一张按了也没用的确认卡；
 *   3. 卡和对话流不重复也不漏：摆在卡里的不在流里画，流里留下的是处理完的记录。
 */
import { describe, expect, it } from 'vitest'
import { collectNeedsYou, isShownInNeedsYouDock, offersSessionAllow, pendingAskMessage, permissionArgEntries, permissionSeverity } from '../../src/renderer/src/chat/needsYou'
import { groupTurns } from '../../src/renderer/src/chat/groupTurns'
import type { ChatMessage } from '../../src/renderer/src/types'

let seq = 0
const msg = (partial: Partial<ChatMessage> & { role: ChatMessage['role'] }): ChatMessage => {
  seq += 1
  return { id: partial.id || `m${seq}`, content: '', timestamp: seq * 100, ...partial } as ChatMessage
}
const user = (content: string): ChatMessage => msg({ role: 'user', content, messageKind: 'user' })
const answer = (content: string): ChatMessage => msg({ role: 'assistant', content, messageKind: 'assistant' })
const permission = (requestId: string, status: 'pending' | 'approved' | 'denied', reason = '执行命令'): ChatMessage => msg({
  role: 'assistant', content: '请求执行操作', messageKind: 'permission_request', permissionStatus: status,
  permissionRequest: { requestId, tool: 'bash', args: { command: 'ls' }, risk: 'needs_confirmation', reason }
})
const choice = (question: string): ChatMessage => msg({
  role: 'assistant', content: question, askQuestion: question, messageKind: 'ask_user',
  askOptions: [{ label: '方案 A', value: 'a' }, { label: '方案 B', value: 'b' }]
})
const form = (question: string): ChatMessage => msg({
  role: 'assistant', content: question, askQuestion: question, messageKind: 'ask_user',
  askFields: [{ label: '年级', required: true }, { label: '课时' }]
})
const plainQuestion = (question: string): ChatMessage => msg({ role: 'assistant', content: question, askQuestion: question, messageKind: 'ask_user' })

const live = (...ids: string[]) => (requestId: string): boolean => ids.includes(requestId)
const none = (): boolean => false

describe('collectNeedsYou：现在等你处理的是哪一件', () => {
  it('还在等的权限请求摆出来；已有结论的、已经没人在等的旧请求不摆', () => {
    const messages = [user('清理一下'), permission('r-old', 'pending'), permission('r-done', 'approved'), permission('r-live', 'pending')]
    const requests = collectNeedsYou({ messages, isLivePermission: live('r-live', 'r-done') })
    expect(requests.map(r => r.key)).toEqual(['permission:r-live'])
    expect(requests[0]).toMatchObject({ kind: 'permission', via: 'inline' })
  })

  it('几个请求同时在等：按到达顺序排，卡一次摆第一件', () => {
    const messages = [user('批量处理'), permission('r1', 'pending'), permission('r2', 'pending')]
    expect(collectNeedsYou({ messages, isLivePermission: live('r1', 'r2') }).map(r => r.key)).toEqual(['permission:r1', 'permission:r2'])
  })

  it('没有内联通道时走后备通道的请求也进同一张卡（应答走另一条路，via 标出来）', () => {
    const modal = { requestId: 'm1', tool: 'bash', args: {}, risk: 'needs_confirmation', reason: '执行命令' }
    expect(collectNeedsYou({ messages: [], isLivePermission: none, modalPermission: modal })).toEqual([
      { kind: 'permission', key: 'permission:m1', request: modal, via: 'modal' }
    ])
  })

  it('带选项的提问 → choice；带要填的几项 → form；只有一句问话的不进卡（那就是一条普通回答）', () => {
    expect(collectNeedsYou({ messages: [user('做个课件'), choice('用哪种？')], isLivePermission: none })[0]).toMatchObject({ kind: 'choice', question: '用哪种？' })
    expect(collectNeedsYou({ messages: [user('做个课件'), form('补充几项')], isLivePermission: none })[0]).toMatchObject({ kind: 'form', question: '补充几项' })
    expect(collectNeedsYou({ messages: [user('做个课件'), plainQuestion('想做成什么样？')], isLivePermission: none })).toEqual([])
  })

  it('后面只要有用户消息，就算回答过了：不管点的是选项还是自己打的字', () => {
    const messages = [user('做个课件'), choice('用哪种？'), user('都不要，先给我看大纲')]
    expect(pendingAskMessage(messages)).toBeNull()
    expect(collectNeedsYou({ messages, isLivePermission: none })).toEqual([])
  })

  it('一组题：生成中的优先（题目还在到），否则是待答的那一组', () => {
    const pending = { artifactId: 'questions-1', title: '几个问题', questions: [{ id: 'q1' }] }
    expect(collectNeedsYou({ messages: [], isLivePermission: none, pendingQuestions: pending })).toEqual([
      { kind: 'questions', key: 'questions:questions-1', title: '几个问题', questions: pending.questions, streaming: false }
    ])
    const streaming = collectNeedsYou({ messages: [], isLivePermission: none, pendingQuestions: pending, streamingQuestions: { title: '新的一组', questions: [] } })
    expect(streaming).toHaveLength(1)
    expect(streaming[0]).toMatchObject({ kind: 'questions', streaming: true, title: '新的一组' })
  })

  it('权限排在提问前面：那时 AI 正卡在半路上等着', () => {
    const messages = [user('做个课件'), choice('用哪种？'), permission('r1', 'pending')]
    expect(collectNeedsYou({ messages, isLivePermission: live('r1') }).map(r => r.kind)).toEqual(['permission', 'choice'])
  })
})

describe('卡和对话流的分工', () => {
  it('摆在卡里的不在流里画；流里留下的是处理完的记录', () => {
    const pendingPermission = permission('r-live', 'pending')
    const resolved = permission('r-done', 'approved')
    const ask = choice('用哪种？')
    expect(isShownInNeedsYouDock(pendingPermission, live('r-live'), null)).toBe(true)
    expect(isShownInNeedsYouDock(resolved, live('r-live', 'r-done'), null)).toBe(false)
    expect(isShownInNeedsYouDock(ask, none, ask.id)).toBe(true)
    expect(isShownInNeedsYouDock(ask, none, null)).toBe(false)
    expect(isShownInNeedsYouDock(answer('好了'), none, ask.id)).toBe(false)
  })

  it('已经没人在等的旧请求不留在台面上：折进过程清单（不给判断时照旧算待处理）', () => {
    const messages = [user('清理一下'), permission('r-old', 'pending'), answer('先停在这里')]
    const strict = groupTurns(messages, { isLivePermission: none })[0]
    expect(strict.finalMsgs.map(m => m.content)).toEqual(['先停在这里'])
    expect(strict.processMsgs.some(m => m.permissionRequest?.requestId === 'r-old')).toBe(true)
    // 旧调用方 / 纯函数单测不传这个判断：pending 仍然留在台面上
    const legacy = groupTurns(messages)[0]
    expect(legacy.finalMsgs.some(m => m.permissionRequest?.requestId === 'r-old')).toBe(true)
  })

  it('还在等的请求恒为台面段（由卡负责画），不会被折进过程里看不见', () => {
    const messages = [user('清理一下'), permission('r-live', 'pending')]
    const turn = groupTurns(messages, { streamingLastTurn: true, isLivePermission: live('r-live') })[0]
    expect(turn.finalMsgs.map(m => m.permissionRequest?.requestId)).toEqual(['r-live'])
    expect(turn.processMsgs).toHaveLength(0)
  })

  it('问答卡的锚点（问过你一组题）留在台面上的真实位置，不把 AI 发问前说的那句话埋进过程', () => {
    const anchor = msg({
      role: 'tool', content: '问答页: 几个问题', toolName: 'questions_v2', messageKind: 'tool', questionsV2Version: 1,
      artifactRef: { id: 'questions-1', type: 'questions', title: '几个问题', path: '' }
    })
    // 真机上的记录是 [那句话, 一条永远没有内容的 questions_v2 工具痕迹, 锚点]：痕迹不算过程步骤
    const trace = msg({ role: 'tool', content: '', toolName: 'questions_v2', messageKind: 'tool' })
    const turn = groupTurns([user('设计首页'), answer('开始之前，有几件事想先听听你的想法。'), trace, anchor])[0]
    expect(turn.processMsgs).toHaveLength(0)
    expect(turn.segments.map(s => s.kind)).toEqual(['final', 'deliverable'])
    expect(turn.conclusion?.content).toBe('开始之前，有几件事想先听听你的想法。')
  })
})

describe('权限请求怎么说给人听', () => {
  const request = (reason: string, tool = 'bash') => ({ requestId: 'r', tool, args: {}, risk: 'needs_confirmation', reason })

  it('三档：不可逆 / 越权是 danger，会删文件是 delete，其余 normal', () => {
    expect(permissionSeverity(request('危险操作：会覆盖系统文件'))).toBe('danger')
    expect(permissionSeverity(request('删除文件：./tmp/old'))).toBe('delete')
    expect(permissionSeverity(request('执行命令'))).toBe('normal')
  })

  it('「本次对话都允许」只给普通请求：会删东西的每次都问，云电脑上网一个网站问一次', () => {
    expect(offersSessionAllow(request('执行命令'))).toBe(true)
    expect(offersSessionAllow(request('删除文件：./tmp/old'))).toBe(false)
    expect(offersSessionAllow(request('危险操作'))).toBe(false)
    expect(offersSessionAllow(request('访问 example.com', 'request_site_access'))).toBe(false)
  })

  it('参数：空值不列，普通项最多 120 个字，对象显示成 JSON 而不是 [object Object]', () => {
    const entries = permissionArgEntries({ path: 'x'.repeat(200), empty: null, missing: undefined, options: { force: true }, count: 3 })
    expect(entries.map(e => e.key)).toEqual(['path', 'options', 'count'])
    expect(entries[0].value).toHaveLength(121)
    expect(entries[0].value.endsWith('…')).toBe(true)
    expect(entries[1].value).toBe('{"force":true}')
    expect(entries[2].value).toBe('3')
  })

  // 2026-12-08 实案：触发确认的 rm 在一条长命令的末尾，卡片只露开头 120 个字，点头的人看不到它
  it('参数：要执行的命令 / 代码整条给，换行原样留着', () => {
    const command = `cd work && python3 - <<'EOF'\n${'print(1)\n'.repeat(40)}EOF\nD=demo.json; rm -f $D`
    const [entry] = permissionArgEntries({ command })
    expect(entry.value).toBe(command)
    expect(entry.value.endsWith('rm -f $D')).toBe(true)
    expect(permissionArgEntries({ code: 'y'.repeat(5000) })[0].value).toHaveLength(4001)
  })
})
